//! SFTP 路径变更的目录类型与符号链接边界。
//!
//! 操作权限由服务端实际执行结果决定，不根据目录所有者或 rwx 权限位推断。
//! 此检查不替代目录句柄，无法消除检查后路径被其他客户端替换的竞态。

use ssh2::{FileStat, Sftp};
use std::path::Path;

pub(crate) struct RemoteMutationPolicy;

impl RemoteMutationPolicy {
    /// 逐级检查原始路径，不先通过 realpath 隐藏其中的符号链接。
    pub(crate) fn validate_directory(&self, sftp: &Sftp, path: &Path) -> Result<(), String> {
        let path = path.to_str().ok_or("远端变更路径必须是 UTF-8")?;
        let current = if path.starts_with('/') {
            String::new()
        } else {
            sftp.realpath(Path::new("."))
                .map_err(|error| format!("无法验证远端工作目录: {error}"))?
                .to_str()
                .ok_or("远端工作目录必须是 UTF-8")?
                .to_string()
        };
        let absolute = absolute_directory(path, &current)?;
        self.validate_components(&absolute, |component| {
            sftp.lstat(Path::new(component))
                .map_err(|error| format!("无法验证远端目录“{component}”: {error}"))
        })?;
        let canonical = sftp
            .realpath(Path::new(&absolute))
            .map_err(|error| format!("无法验证远端目录: {error}"))?;
        if canonical.to_str() != Some(absolute.as_str()) {
            return Err("远端目录在验证期间发生变化，已拒绝变更".to_string());
        }
        Ok(())
    }

    /// 文件的叶子由排他创建或重命名保护；这里校验所有父目录。
    pub(crate) fn validate_parent(&self, sftp: &Sftp, path: &Path) -> Result<(), String> {
        // 非 UTF-8 的 POSIX 叶子可原样删除，校验其可表示的父目录即可。
        #[cfg(unix)]
        if path.to_str().is_none() {
            let name = path.file_name().ok_or("请选择具体的远端项目")?;
            use std::os::unix::ffi::OsStrExt;
            if name.as_bytes().contains(&0) {
                return Err("远端项目名称不能包含 NUL".to_string());
            }
            let parent = path
                .parent()
                .filter(|parent| !parent.as_os_str().is_empty())
                .unwrap_or(Path::new("."));
            return self.validate_directory(sftp, parent);
        }
        let path = path.to_str().ok_or("远端变更路径必须是 UTF-8")?;
        let path = path.trim_end_matches('/');
        let (parent, name) = path.rsplit_once('/').unwrap_or((".", path));
        if name.is_empty() || name == "." || name == ".." || name.contains('\0') {
            return Err("请选择具体且不含链接或父目录跳转的远端项目".to_string());
        }
        self.validate_directory(
            sftp,
            Path::new(if parent.is_empty() { "/" } else { parent }),
        )
    }

    fn validate_components(
        &self,
        absolute: &str,
        mut stat: impl FnMut(&str) -> Result<FileStat, String>,
    ) -> Result<(), String> {
        let mut prefix = String::from("/");
        self.validate_stat(&stat(&prefix)?)?;
        for part in absolute.split('/').filter(|part| !part.is_empty()) {
            if prefix != "/" {
                prefix.push('/');
            }
            prefix.push_str(part);
            self.validate_stat(&stat(&prefix)?)?;
        }
        Ok(())
    }

    fn validate_stat(&self, stat: &FileStat) -> Result<(), String> {
        if !stat.is_dir() {
            return Err("远端变更路径包含链接、非目录或无法识别的目录类型".to_string());
        }
        Ok(())
    }
}

fn absolute_directory(path: &str, current: &str) -> Result<String, String> {
    let path = if path == "." { current } else { path };
    let full = if path.starts_with('/') {
        path.to_string()
    } else if current.starts_with('/') {
        format!("{current}/{path}")
    } else {
        return Err("远端缺少可信的 POSIX 绝对路径，已拒绝变更".to_string());
    };
    if full.contains(['\\', '\0']) || full.split('/').any(|part| matches!(part, "." | "..")) {
        return Err("远端变更路径包含不安全的分隔符或目录跳转".to_string());
    }
    Ok(format!(
        "/{}",
        full.split('/')
            .filter(|part| !part.is_empty())
            .collect::<Vec<_>>()
            .join("/")
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn directory(uid: Option<u32>, mode: Option<u32>) -> FileStat {
        FileStat {
            size: None,
            uid,
            gid: None,
            perm: mode,
            atime: None,
            mtime: None,
        }
    }

    #[test]
    fn accepts_directories_regardless_of_owner_or_write_permissions() {
        let policy = RemoteMutationPolicy;
        for uid in [None, Some(0), Some(1000), Some(2000)] {
            for mode in [0o40000, 0o40700, 0o40755, 0o40775, 0o40777, 0o41777] {
                assert!(policy.validate_stat(&directory(uid, Some(mode))).is_ok());
            }
        }
    }

    #[test]
    fn accepts_shared_directories_at_every_path_level() {
        let policy = RemoteMutationPolicy;
        assert!(policy
            .validate_components("/shared/nested", |path| Ok(match path {
                "/shared" => directory(Some(2000), Some(0o40777)),
                "/shared/nested" => directory(None, Some(0o40775)),
                _ => directory(Some(0), Some(0o40755)),
            }))
            .is_ok());
        assert!(policy
            .validate_stat(&directory(Some(0), Some(0o41777)))
            .is_ok());
    }

    #[test]
    fn rejects_links_non_directories_and_unknown_directory_types() {
        let policy = RemoteMutationPolicy;
        for mode in [Some(0o120777), Some(0o100666), Some(0o700), None] {
            assert!(policy.validate_stat(&directory(Some(1000), mode)).is_err());
        }
        for link in ["/", "/shared", "/shared/nested"] {
            assert!(policy
                .validate_components("/shared/nested", |path| Ok(directory(
                    None,
                    Some(if path == link { 0o120777 } else { 0o40777 }),
                )))
                .is_err());
        }
    }

    #[test]
    fn preserves_directory_lookup_errors_from_the_server() {
        let policy = RemoteMutationPolicy;
        let error = policy
            .validate_components("/shared", |_| Err("Permission denied".into()))
            .unwrap_err();
        assert_eq!(error, "Permission denied");
    }

    #[test]
    fn rejects_unsafe_paths() {
        assert_eq!(
            absolute_directory("child", "/home/user").unwrap(),
            "/home/user/child"
        );
        assert_eq!(absolute_directory(".", "/home/user").unwrap(), "/home/user");
        for path in ["../other", "/home/../other", "C:\\home", "/home\0bad"] {
            assert!(absolute_directory(path, "/home/user").is_err());
        }
    }
}
