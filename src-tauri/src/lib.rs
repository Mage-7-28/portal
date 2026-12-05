//! Portal Tauri 应用入口和本地文件系统命令。
//!
//! 本模块组装插件、原生菜单和 SSH 状态，并提供本地路径检查、
//! 平台识别及菜单状态同步能力。远程操作由 [`ssh`] 模块负责。

mod archive_transfer;
mod connection_profiles;
mod directory_requests;
mod local_transfer;
mod remote_policy;
mod scan_budget;
mod sftp_commit;
mod ssh;
mod terminal_flow;
mod transfer_connect;
mod transfer_tasks;
mod transfer_validation;
mod window_menu;
mod workspace_preferences;

use aes_gcm::{
    aead::{Aead, KeyInit},
    Aes256Gcm, Nonce,
};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use rand::RngCore;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use tauri::{Emitter, Manager};

static EXIT_PREPARED: AtomicBool = AtomicBool::new(false);

const CREDENTIAL_KEY_BYTES: usize = 32;
const CREDENTIAL_NONCE_BYTES: usize = 12;
const CREDENTIAL_VERSION: &str = "v1";

// 密钥首次创建可能同时被多个启动解密请求触发；进程级锁配合 create_new
// 保证不会互相覆盖，也不会在异常退出时静默替换历史密钥。
static CREDENTIAL_KEY_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

/// 请求 Tauri 退出当前应用。
///
/// # Arguments
///
/// * `app` - 当前 Tauri 应用句柄。
///
/// # Returns
///
/// 工作窗口完成未保存确认和任务清理后，退出请求交给 Tauri 事件循环处理。
#[tauri::command]
fn exit_application(app: tauri::AppHandle) -> Result<(), String> {
    if app
        .webview_windows()
        .keys()
        .any(|label| label.starts_with("PortalWorkspace-"))
    {
        return Err("请先完成工作窗口的未保存确认和关闭清理".into());
    }
    EXIT_PREPARED.store(true, Ordering::Release);
    app.exit(0);
    Ok(())
}

/// 同步原生菜单中“显示隐藏文件”的勾选状态。
///
/// # Arguments
///
/// * `app` - 当前 Tauri 应用句柄。
/// * `show_hidden_files` - 是否勾选“显示隐藏文件”菜单项。
///
/// # Returns
///
/// 菜单项更新成功时返回 `Ok(())`。
///
/// # Errors
///
/// 当应用菜单、显示子菜单或目标菜单项不存在，或菜单状态更新失败时返回错误。
#[tauri::command]
fn set_show_hidden_files_menu_checked(
    app: tauri::AppHandle,
    show_hidden_files: bool,
) -> Result<(), String> {
    #[cfg(desktop)]
    {
        let menu = app.menu().ok_or_else(|| "应用菜单尚未初始化".to_string())?;
        let view_menu = menu
            .get("view")
            .and_then(|item| item.as_submenu().cloned())
            .ok_or_else(|| "未找到显示菜单".to_string())?;
        let hidden_files_item = view_menu
            .get("show-hidden-files")
            .and_then(|item| item.as_check_menuitem().cloned())
            .ok_or_else(|| "未找到显示隐藏文件菜单项".to_string())?;
        hidden_files_item
            .set_checked(show_hidden_files)
            .map_err(|error| error.to_string())?;
    }

    #[cfg(not(desktop))]
    {
        let _ = (app, show_hidden_files);
    }

    Ok(())
}

/// 拖放路径检查后返回给前端的本地条目。
#[derive(serde::Serialize)]
struct LocalPathEntry {
    /// 规范化前由调用方提供的本地路径。
    path: String,
    /// 是否为目录。
    #[serde(rename = "isDirectory")]
    is_directory: bool,
}

/// 获取当前用户主目录，兼容 Windows、macOS 和 Linux。
///
/// # Returns
///
/// 返回当前用户主目录的跨平台绝对路径。
///
/// # Errors
///
/// 当操作系统无法解析当前用户主目录时返回错误。
#[tauri::command]
fn get_home_dir() -> Result<String, String> {
    dirs::home_dir()
        .map(|path| path.to_string_lossy().to_string())
        .ok_or_else(|| "Failed to get home directory".to_string())
}

/// 校验拖放到窗口的本地路径，拒绝符号链接和特殊文件。
///
/// # Arguments
///
/// * `paths` - 拖放事件提供的本地文件或目录路径数组。
///
/// # Returns
///
/// 返回通过校验的路径条目数组，并标注每个条目是否为目录。
///
/// # Errors
///
/// 当路径无法读取、是符号链接或属于不支持的特殊文件类型时返回错误。
#[tauri::command]
fn inspect_local_paths(paths: Vec<String>) -> Result<Vec<LocalPathEntry>, String> {
    paths
        .into_iter()
        .map(|path| {
            let metadata = std::fs::symlink_metadata(&path)
                .map_err(|error| format!("无法读取本地路径“{path}”: {error}"))?;
            let file_type = metadata.file_type();
            if file_type.is_symlink() {
                return Err(format!("不支持拖拽符号链接: {path}"));
            }
            if !metadata.is_file() && !metadata.is_dir() {
                return Err(format!("不支持的本地项目类型: {path}"));
            }
            Ok(LocalPathEntry {
                path,
                is_directory: metadata.is_dir(),
            })
        })
        .collect()
}

/// 返回当前运行环境的操作系统标识。
///
/// # Returns
///
/// 返回 Rust 编译目标对应的操作系统名称，例如 `windows`、`macos` 或 `linux`。
#[tauri::command]
fn get_platform() -> String {
    std::env::consts::OS.to_string()
}

/// 使用应用本地密钥加密密码；密钥仅保存在应用数据目录，不通过前端 IPC 暴露。
#[tauri::command]
fn encrypt_password(app: tauri::AppHandle, password: String) -> Result<String, String> {
    let key_path = credential_key_path(&app)?;
    let key = load_or_create_key(&key_path)?;
    let cipher = Aes256Gcm::new_from_slice(&key).map_err(|error| error.to_string())?;
    let mut nonce_bytes = [0u8; CREDENTIAL_NONCE_BYTES];
    rand::thread_rng().fill_bytes(&mut nonce_bytes);
    let ciphertext = cipher
        .encrypt(Nonce::from_slice(&nonce_bytes), password.as_bytes())
        .map_err(|_| "密码加密失败".to_string())?;
    Ok(format!(
        "{CREDENTIAL_VERSION}:{}:{}",
        BASE64.encode(nonce_bytes),
        BASE64.encode(ciphertext)
    ))
}

/// 使用应用本地密钥解密持久化密码。
#[tauri::command]
fn decrypt_password(app: tauri::AppHandle, encrypted: String) -> Result<String, String> {
    let parts: Vec<_> = encrypted.split(':').collect();
    let (nonce_text, ciphertext_text) = match parts.as_slice() {
        // 兼容早期版本写入的 `nonce:ciphertext` 格式。
        [nonce, ciphertext] => (*nonce, *ciphertext),
        [version, nonce, ciphertext] if *version == CREDENTIAL_VERSION => (*nonce, *ciphertext),
        _ => return Err("密码密文格式无效".to_string()),
    };
    let nonce = BASE64
        .decode(nonce_text)
        .map_err(|_| "密码密文格式无效".to_string())?;
    let ciphertext = BASE64
        .decode(ciphertext_text)
        .map_err(|_| "密码密文格式无效".to_string())?;
    if nonce.len() != CREDENTIAL_NONCE_BYTES || ciphertext.len() < 16 {
        return Err("密码密文格式无效".to_string());
    }
    let key_path = credential_key_path(&app)?;
    // 解密绝不能因为密钥丢失而创建新密钥，否则所有历史密文会永久失效。
    let key = load_existing_key(&key_path)?;
    let cipher = Aes256Gcm::new_from_slice(&key).map_err(|error| error.to_string())?;
    let plaintext = cipher
        .decrypt(Nonce::from_slice(&nonce), ciphertext.as_ref())
        .map_err(|_| "密码解密失败".to_string())?;
    String::from_utf8(plaintext).map_err(|_| "密码编码无效".to_string())
}

/// 返回应用级凭据密钥路径。
fn credential_key_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_config_dir()
        .map(|path| path.join("credential.key"))
        .map_err(|error| format!("获取凭据密钥路径失败: {error}"))
}

/// 读取已存在的凭据密钥，并在 Unix 平台收紧文件权限。
fn load_existing_key(path: &Path) -> Result<Vec<u8>, String> {
    let key = fs::read(path).map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            "凭据密钥不存在，请重新保存连接密码".to_string()
        } else {
            format!("读取凭据密钥失败: {error}")
        }
    })?;
    validate_credential_key(&key)?;
    secure_key_permissions(path)?;
    Ok(key)
}

/// 读取或并发安全地创建应用级 256 位凭据密钥，并确保父目录存在。
fn load_or_create_key(path: &Path) -> Result<Vec<u8>, String> {
    let lock = CREDENTIAL_KEY_LOCK.get_or_init(|| Mutex::new(()));
    let _guard = lock.lock().map_err(|_| "凭据密钥锁已损坏".to_string())?;

    match fs::read(path) {
        Ok(key) => {
            validate_credential_key(&key)?;
            secure_key_permissions(path)?;
            return Ok(key);
        }
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
            return Err(format!("读取凭据密钥失败: {error}"));
        }
        Err(_) => {}
    }

    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| format!("创建凭据目录失败: {error}"))?;
    }
    let mut key = vec![0u8; CREDENTIAL_KEY_BYTES];
    rand::thread_rng().fill_bytes(&mut key);

    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    match options.open(path) {
        Ok(mut file) => {
            if let Err(error) = file.write_all(&key).and_then(|_| file.sync_all()) {
                let _ = fs::remove_file(path);
                return Err(format!("写入凭据密钥失败: {error}"));
            }
            secure_key_permissions(path)?;
            Ok(key)
        }
        // 其他进程可能刚刚创建成功；读取其完整密钥，绝不覆盖。
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => load_existing_key(path),
        Err(error) => Err(format!("创建凭据密钥失败: {error}")),
    }
}

/// 校验凭据密钥长度。
fn validate_credential_key(key: &[u8]) -> Result<(), String> {
    if key.len() == CREDENTIAL_KEY_BYTES {
        Ok(())
    } else {
        Err("凭据密钥长度无效".to_string())
    }
}

/// 将凭据密钥文件权限限制为仅当前用户可读写。
#[cfg(unix)]
fn secure_key_permissions(path: &Path) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    let mut permissions = fs::metadata(path)
        .map_err(|error| format!("读取凭据密钥权限失败: {error}"))?
        .permissions();
    permissions.set_mode(0o600);
    fs::set_permissions(path, permissions).map_err(|error| format!("设置凭据密钥权限失败: {error}"))
}

#[cfg(not(unix))]
fn secure_key_permissions(_path: &Path) -> Result<(), String> {
    Ok(())
}

/// 创建并运行 Tauri 应用，注册插件、菜单和全部 IPC 命令。
///
/// # Returns
///
/// 此函数持续运行 Tauri 事件循环，不返回应用运行结果。
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_store::Builder::new().build())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(ssh::SshState::default())
        .manage(window_menu::MenuWindowState::default())
        .invoke_handler(tauri::generate_handler![
            workspace_preferences::update_workspace_layout,
            workspace_preferences::write_store_preference,
            connection_profiles::list_connection_profiles,
            connection_profiles::save_connection_profile,
            connection_profiles::patch_connection_profile,
            connection_profiles::delete_connection_profile,
            exit_application,
            set_show_hidden_files_menu_checked,
            get_home_dir,
            inspect_local_paths,
            get_platform,
            encrypt_password,
            decrypt_password,
            ssh::test_sftp_connection,
            ssh::add_ssh_connection,
            ssh::set_ssh_host_key,
            ssh::list_ssh_connections,
            ssh::connect_ssh,
            ssh::disconnect_ssh,
            ssh::get_server_monitor_snapshot,
            ssh::check_ssh_connection,
            ssh::start_transfer,
            ssh::get_transfer_results,
            ssh::retry_transfer,
            ssh::list_sftp_directory,
            ssh::cancel_sftp_directory_request,
            ssh::get_sftp_directory_size,
            ssh::cancel_sftp_directory_size,
            ssh::remove_ssh_connection,
            ssh::remote_text::open_remote_text,
            ssh::remote_text::save_remote_text,
            ssh::remote_text::get_remote_text_state,
            ssh::remote_text::reload_remote_text,
            ssh::remote_text::reconcile_remote_text,
            ssh::get_sftp_file_content,
            ssh::cancel_sftp_preview,
            ssh::sftp_mkdir,
            ssh::sftp_delete,
            ssh::sftp_rename,
            ssh::get_sftp_user_home,
            ssh::open_ssh_terminal,
            ssh::write_ssh_terminal,
            ssh::resize_ssh_terminal,
            ssh::ack_ssh_terminal_output,
            ssh::close_ssh_terminal,
            ssh::get_transfer_statuses,
            ssh::cancel_transfer,
            ssh::cancel_window_file_tasks
        ])
        .on_window_event(|window, event| {
            let menu_state = window.state::<window_menu::MenuWindowState>();
            if matches!(event, tauri::WindowEvent::Focused(true)) {
                menu_state.focused(window.label());
            }
            if matches!(event, tauri::WindowEvent::Destroyed) {
                menu_state.destroyed(window.label());
                ssh::cleanup_window(&window.state::<ssh::SshState>(), window.label());
            }
        })
        .setup(|app| {
            // 设置AppHandle到SshState中
            let app_handle = app.app_handle();
            let state = app.state::<ssh::SshState>();
            *state.app_handle.lock().unwrap() = Some(app_handle.clone());
            ssh::start_background_maintenance(state.inner().clone());

            #[cfg(desktop)]
            {
                use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu};

                // 创建菜单项
                let update_item = MenuItem::with_id(app, "update", "更新", true, None::<&str>)?;
                let about_item = MenuItem::with_id(app, "about", "关于", true, None::<&str>)?;
                let separator = PredefinedMenuItem::separator(app)?;
                let quit_shortcut = if cfg!(target_os = "macos") {
                    "Cmd+Q"
                } else {
                    "Ctrl+Q"
                };
                let quit_item = MenuItem::with_id(app, "quit", "退出", true, Some(quit_shortcut))?;
                let download_path_item =
                    MenuItem::with_id(app, "download-path", "选择下载路径", true, None::<&str>)?;
                let show_download_path_item = MenuItem::with_id(
                    app,
                    "show-download-path",
                    "显示下载路径",
                    true,
                    None::<&str>,
                )?;
                let shortcuts_item =
                    MenuItem::with_id(app, "shortcuts", "快捷键", true, None::<&str>)?;
                let show_hidden_files_item = CheckMenuItem::with_id(
                    app,
                    "show-hidden-files",
                    "显示隐藏文件",
                    true,
                    false,
                    // CmdOrCtrl 在 macOS 对应 Command，在 Windows 和 Linux 对应 Ctrl。
                    Some("CmdOrCtrl+Shift+."),
                )?;

                // 创建子菜单
                let file_submenu = Submenu::new(app, "文件", true)?;
                file_submenu.append(&update_item)?;
                file_submenu.append(&about_item)?;
                file_submenu.append(&separator)?;
                file_submenu.append(&quit_item)?;

                // 创建编辑子菜单，使用原生菜单项
                let edit_submenu = Submenu::new(app, "编辑", true)?;
                edit_submenu.append(&PredefinedMenuItem::undo(app, None)?)?;
                edit_submenu.append(&PredefinedMenuItem::redo(app, None)?)?;
                edit_submenu.append(&separator)?;
                edit_submenu.append(&PredefinedMenuItem::copy(app, None)?)?;
                edit_submenu.append(&PredefinedMenuItem::paste(app, None)?)?;

                let view_submenu = Submenu::with_id(app, "view", "显示", true)?;
                view_submenu.append(&show_hidden_files_item)?;

                // macOS 菜单栏的顶层项目使用 Submenu，确保下载路径入口可见。
                let download_path_submenu = Submenu::new(app, "下载路径", true)?;
                download_path_submenu.append(&show_download_path_item)?;
                download_path_submenu.append(&download_path_item)?;

                let help_submenu = Submenu::new(app, "帮助", true)?;
                help_submenu.append(&shortcuts_item)?;

                // 创建主菜单
                let menu = Menu::new(app)?;
                menu.append(&file_submenu)?;
                menu.append(&edit_submenu)?;
                menu.append(&view_submenu)?;
                menu.append(&download_path_submenu)?;
                menu.append(&help_submenu)?;

                // 设置应用菜单
                app.set_menu(menu)?;

                // 绑定菜单事件
                app.on_menu_event(move |app, event| {
                    let dispatch_to_active = |name| {
                        if let Err(error) = app
                            .state::<window_menu::MenuWindowState>()
                            .dispatch(app, name)
                        {
                            eprintln!("分发窗口菜单操作失败：{error}");
                        }
                    };
                    match event.id().as_ref() {
                        "update" => dispatch_to_active("menu-update"),
                        "about" => dispatch_to_active("menu-about"),
                        "download-path" => dispatch_to_active("menu-download-path"),
                        "show-download-path" => dispatch_to_active("menu-show-download-path"),
                        "shortcuts" => dispatch_to_active("menu-shortcuts"),
                        "quit" => {
                            let _ = app.emit("menu-request-exit", ());
                        }
                        "show-hidden-files" => {
                            if let Ok(show_hidden_files) = show_hidden_files_item.is_checked() {
                                let _ = app.emit("menu-show-hidden-files", show_hidden_files);
                            }
                        }

                        _ => {}
                    }
                });
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            if let tauri::RunEvent::ExitRequested { ref api, .. } = event {
                // 系统退出也先进入前端确认流程，避免未保存的编辑内容被丢弃。
                if !EXIT_PREPARED.load(Ordering::Acquire) {
                    api.prevent_exit();
                    let _ = app.emit("menu-request-exit", ());
                    return;
                }
            }
            if matches!(event, tauri::RunEvent::Exit) {
                ssh::shutdown_background_tasks(&app.state::<ssh::SshState>());
            }
        });
}
