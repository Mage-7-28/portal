//! 窗口隔离的原始 UTF-8 文档与安全保存；令牌只定位原生捕获的路径和基线。
use super::*;
use serde::Serialize;
use sha2::{Digest, Sha256};

const MAX_TEXT_BYTES: usize = 5 * 1024 * 1024;

#[derive(Clone)]
struct Baseline {
    bytes: Vec<u8>,
    digest: [u8; 32],
    stamp: UploadTargetStamp,
}
#[derive(Clone)]
struct Document {
    token: String,
    previous_token: Option<String>,
    owner: String,
    id: String,
    generation: u64,
    window_generation: u64,
    path: String,
    baseline: Baseline,
    original: Option<String>,
    saving: bool,
    conflict: bool,
    uncertain: Option<Vec<u8>>,
}
#[derive(Default)]
pub(super) struct Registry {
    documents: Mutex<HashMap<String, Document>>,
    openings: Mutex<HashMap<String, String>>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextDocument {
    version_token: String,
    raw_text: String,
    bom: bool,
    newline: String,
    path: String,
    generation: u64,
    conflict: bool,
    original: Option<String>,
    outcome_unknown: bool,
}
fn rejected(message: &str) -> SshError {
    SshError::FileOperationFailed(message.into())
}
fn token() -> String {
    format!(
        "{:032x}{:032x}",
        rand::random::<u128>(),
        rand::random::<u128>()
    )
}
/// 拒绝宽松解码和控制字符；BOM 单独记录，正文不作换行或格式归一化。
fn decode(bytes: &[u8]) -> Result<(&str, bool), SshError> {
    if bytes.len() > MAX_TEXT_BYTES {
        return Err(rejected("文件超过 5 MiB，请下载后编辑"));
    }
    let bom = bytes.starts_with(&[0xef, 0xbb, 0xbf]);
    let text = std::str::from_utf8(if bom { &bytes[3..] } else { bytes })
        .map_err(|_| rejected("文件不是严格 UTF-8，只能预览或下载"))?;
    if text
        .chars()
        .any(|c| c.is_control() && !matches!(c, '\r' | '\n' | '\t'))
    {
        return Err(rejected("文件包含二进制控制字符，只能预览或下载"));
    }
    if text
        .as_bytes()
        .iter()
        .enumerate()
        .any(|(index, byte)| *byte == b'\r' && text.as_bytes().get(index + 1) != Some(&b'\n'))
    {
        return Err(rejected(
            "文件含单独 CR 换行，当前仅支持 LF / CRLF，请下载后编辑",
        ));
    }
    Ok((text, bom))
}
impl Document {
    fn rotate_token(&mut self) {
        self.previous_token = Some(std::mem::replace(&mut self.token, token()));
    }
    fn prepare_save(
        &mut self,
        state: &SshState,
        owner: &str,
        version: &str,
        text: &str,
        overwrite: bool,
    ) -> Result<SaveRequest, SshError> {
        self.validate(state, owner, version)?;
        if self.saving {
            return Err(rejected("保存尚未完成"));
        }
        if self.uncertain.is_some() {
            return Err(rejected("上次保存结果待确认，请先检查远端，不能直接重试"));
        }
        if self.conflict && !overwrite {
            return Err(rejected("远端版本已变化，请明确选择覆盖或重新加载"));
        }
        let mut bytes = Vec::with_capacity(text.len() + 3);
        if self.baseline.bytes.starts_with(&[0xef, 0xbb, 0xbf]) {
            bytes.extend_from_slice(&[0xef, 0xbb, 0xbf]);
        }
        bytes.extend_from_slice(text.as_bytes());
        decode(&bytes)?;
        self.saving = true;
        Ok(SaveRequest {
            doc: self.clone(),
            bytes,
        })
    }
    fn view(&self) -> Result<TextDocument, SshError> {
        let (text, bom) = decode(&self.baseline.bytes)?;
        let crlf = text.matches("\r\n").count();
        let lf = text.matches('\n').count();
        let lone_cr = text.matches('\r').count() > crlf;
        Ok(TextDocument {
            version_token: self.token.clone(),
            raw_text: text.into(),
            bom,
            newline: if lone_cr || (crlf > 0 && crlf < lf) {
                "mixed"
            } else if crlf > 0 {
                "CRLF"
            } else {
                "LF"
            }
            .into(),
            path: self.path.clone(),
            generation: self.generation,
            conflict: self.conflict,
            original: self.original.clone(),
            outcome_unknown: self.uncertain.is_some(),
        })
    }
    fn validate(&self, state: &SshState, owner: &str, version: &str) -> Result<(), SshError> {
        if self.owner != owner || self.token != version {
            return Err(rejected("文档版本令牌无效或不属于当前窗口"));
        }
        if connection_generation(state, &self.id) != self.generation {
            return Err(SshError::ConnectionGenerationChanged);
        }
        if state.runtime_stop.load(Ordering::Acquire)
            || state
                .window_generations
                .lock()
                .unwrap()
                .get(owner)
                .copied()
                .unwrap_or(0)
                != self.window_generation
        {
            return Err(rejected("窗口正在关闭，文档不可保存"));
        }
        Ok(())
    }
}
impl Registry {
    pub(super) fn forget_connection(&self, id: &str) {
        self.documents.lock().unwrap().retain(|_, doc| doc.id != id);
    }
    pub(super) fn forget_window(&self, owner: &str) {
        self.documents.lock().unwrap().remove(owner);
        self.openings.lock().unwrap().remove(owner);
    }
}
fn read(
    sftp: &Sftp,
    path: &str,
    active: impl Fn() -> Result<(), SshError>,
) -> Result<Baseline, SshError> {
    active()?;
    RemoteMutationPolicy
        .validate_parent(sftp, Path::new(path))
        .map_err(SshError::FileOperationFailed)?;
    let stamp = UploadTargetStamp::from_stat(&sftp.lstat(Path::new(path))?).map_err(rejected)?;
    let mut file = sftp.open(Path::new(path))?;
    if UploadTargetStamp::from_stat(&file.stat()?).map_err(rejected)? != stamp {
        return Err(rejected("文件在打开期间发生变化，请重新读取"));
    }
    if file
        .stat()?
        .size
        .is_some_and(|size| size > MAX_TEXT_BYTES as u64)
    {
        return Err(rejected("文件超过 5 MiB，请下载后编辑"));
    }
    let mut bytes = Vec::new();
    let mut buffer = [0; 64 * 1024];
    loop {
        active()?;
        let count = file.read(&mut buffer)?;
        if count == 0 {
            break;
        }
        if bytes.len() + count > MAX_TEXT_BYTES {
            return Err(rejected("文件超过 5 MiB，请下载后编辑"));
        }
        bytes.extend_from_slice(&buffer[..count]);
    }
    active()?;
    if UploadTargetStamp::from_stat(&file.stat()?).map_err(rejected)? != stamp
        || UploadTargetStamp::from_stat(&sftp.lstat(Path::new(path))?).map_err(rejected)? != stamp
    {
        return Err(rejected("文件在读取期间发生变化，请重新读取"));
    }
    file.close()?;
    decode(&bytes)?;
    Ok(Baseline {
        digest: Sha256::digest(&bytes).into(),
        bytes,
        stamp,
    })
}
fn same(left: &Baseline, right: &Baseline) -> bool {
    left.digest == right.digest && left.stamp == right.stamp
}

#[tauri::command]
pub async fn open_remote_text(
    state: State<'_, SshState>,
    window: WebviewWindow,
    id: String,
    remote_path: String,
    expected_generation: u64,
) -> Result<TextDocument, SshError> {
    let state = state.inner().clone();
    let owner = window.label().to_string();
    let opening = token();
    {
        let docs = state.text_documents.documents.lock().unwrap();
        if docs.get(&owner).is_some_and(|doc| doc.saving) {
            return Err(rejected("请等待当前保存完成"));
        }
        state
            .text_documents
            .openings
            .lock()
            .unwrap()
            .insert(owner.clone(), opening.clone());
    }
    let window_generation = state
        .window_generations
        .lock()
        .unwrap()
        .get(&owner)
        .copied()
        .unwrap_or(0);
    let (connection, endpoint, lease) = {
        let generations = state.connection_generations.lock().unwrap();
        if generations.get(&id).copied().unwrap_or(0) != expected_generation {
            return Err(SshError::ConnectionGenerationChanged);
        }
        let connection = connection_info(&state, &id, true)?;
        let endpoint = *state
            .connection_endpoints
            .lock()
            .unwrap()
            .get(&id)
            .ok_or(SshError::ConnectionNotFound)?;
        let lease = state
            .preview_registry
            .begin(&owner, &id, &opening, expected_generation)?;
        (connection, endpoint, lease)
    };
    wait_for_preview_slot(&state, &lease, window_generation).await?;
    run_blocking_command(move || {
        let transport =
            open_preview_transport(&state, &lease, &connection, endpoint, window_generation)?;
        let sftp = transport.session.sftp()?;
        let baseline = read(&sftp, &remote_path, || {
            check_preview_active(&state, &lease, window_generation)
        })?;
        let doc = Document {
            token: token(),
            previous_token: None,
            owner: owner.clone(),
            id,
            generation: expected_generation,
            window_generation,
            path: remote_path,
            baseline,
            original: None,
            saving: false,
            conflict: false,
            uncertain: None,
        };
        let mut docs = state.text_documents.documents.lock().unwrap();
        if state.text_documents.openings.lock().unwrap().get(&owner) != Some(&opening)
            || docs.get(&owner).is_some_and(|doc| doc.saving)
        {
            return Err(rejected("文档读取已被替换"));
        }
        doc.validate(&state, &owner, &doc.token)?;
        let view = doc.view()?;
        docs.insert(owner, doc);
        Ok(view)
    })
    .await
}

#[tauri::command]
pub fn get_remote_text_state(
    state: State<'_, SshState>,
    window: WebviewWindow,
    version_token: String,
) -> Result<TextDocument, SshError> {
    let docs = state.text_documents.documents.lock().unwrap();
    let doc = docs
        .get(window.label())
        .ok_or_else(|| rejected("文档已失效，请保留本地内容并重新读取"))?;
    // 查询同样要求完整令牌；任务终态只传递新令牌，不把正文写入历史。
    if doc.token != version_token && doc.previous_token.as_deref() != Some(version_token.as_str()) {
        return Err(rejected("文档版本已经改变"));
    }
    doc.view()
}

/// 用户明确重新加载已经比较过的版本；下次保存仍会重新校验远端摘要。
#[tauri::command]
pub fn reload_remote_text(
    state: State<'_, SshState>,
    window: WebviewWindow,
    version_token: String,
) -> Result<TextDocument, SshError> {
    let mut docs = state.text_documents.documents.lock().unwrap();
    let doc = docs
        .get_mut(window.label())
        .ok_or_else(|| rejected("文档已失效"))?;
    doc.validate(&state, window.label(), &version_token)?;
    if doc.saving || doc.uncertain.is_some() {
        return Err(rejected("保存中或结果待确认，不能重新加载丢弃状态"));
    }
    doc.conflict = false;
    doc.original = None;
    doc.rotate_token();
    doc.view()
}

#[derive(Clone)]
pub(super) struct SaveRequest {
    doc: Document,
    bytes: Vec<u8>,
}
impl SaveRequest {
    pub(super) fn window_generation(&self) -> u64 {
        self.doc.window_generation
    }
}

#[tauri::command]
pub fn save_remote_text(
    state: State<'_, SshState>,
    window: WebviewWindow,
    version_token: String,
    text: String,
    overwrite: bool,
) -> Result<TaskSnapshot, SshError> {
    let owner = window.label();
    let request = {
        let mut docs = state.text_documents.documents.lock().unwrap();
        let doc = docs
            .get_mut(owner)
            .ok_or_else(|| rejected("文档已失效，请重新读取"))?;
        doc.prepare_save(&state, owner, &version_token, &text, overwrite)?
    };
    let expires_at = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
        + 30_000;
    let result = launch_file_task(
        &state,
        owner,
        request.doc.id.clone(),
        None,
        "save",
        request.doc.generation,
        expires_at,
        FileTaskOperation::Save(request),
    );
    if result.is_err() {
        if let Some(doc) = state
            .text_documents
            .documents
            .lock()
            .unwrap()
            .get_mut(owner)
        {
            doc.saving = false;
        }
    }
    result
}

fn conflict(state: &SshState, request: &SaveRequest, latest: Baseline, task: &str) -> SshError {
    let mut docs = state.text_documents.documents.lock().unwrap();
    if let Some(doc) = docs
        .get_mut(&request.doc.owner)
        .filter(|doc| doc.token == request.doc.token)
    {
        if doc.original.is_none() {
            doc.original = Some(decode(&request.doc.baseline.bytes).unwrap().0.into());
        }
        doc.baseline = latest;
        doc.conflict = true;
        doc.uncertain = None;
        doc.rotate_token();
        state.tasks.set_result(
            task,
            json!({"operation":"save", "editorStatus":"conflict", "versionToken":doc.token}),
        );
    }
    rejected("远端内容或元数据已变化，已保留当前目标；请比较后重新加载或明确覆盖")
}

pub(super) fn run(
    state: &SshState,
    connection: &SshConnection,
    lease: &mut TransferSessionLease,
    task: &str,
    request: &SaveRequest,
) -> Result<String, SshError> {
    let sftp = lease.sftp()?;
    let session = lease.session();
    let context = FileTransferContext {
        state,
        connection,
        sftp: &sftp,
        session: &session,
        transfer_id: task,
        overwrite: true,
        worker_id: None,
        buffer: None,
        rename_client: None,
        expected_source: None,
        local_cancellation: None,
    };
    let active = || {
        request
            .doc
            .validate(state, &request.doc.owner, &request.doc.token)?;
        if context.cancelled() {
            Err(SshError::TransferCancelled)
        } else {
            state.tasks.heartbeat(task);
            Ok(())
        }
    };
    let latest = read(&sftp, &request.doc.path, active)?;
    if !same(&latest, &request.doc.baseline) {
        return Err(conflict(state, request, latest, task));
    }
    if request.bytes == request.doc.baseline.bytes {
        if let Some(doc) = state
            .text_documents
            .documents
            .lock()
            .unwrap()
            .get_mut(&request.doc.owner)
            .filter(|doc| doc.token == request.doc.token)
        {
            doc.conflict = false;
            doc.original = None;
        }
        state.tasks.set_result(task, json!({"operation":"save", "editorStatus":"saved", "noOp":true, "versionToken":request.doc.token}));
        return Ok("内容未改变，未写入远端".into());
    }
    let path = Path::new(&request.doc.path);
    let temporary = path.with_file_name(format!(".portal-part-{:032x}", rand::random::<u128>()));
    let mut file = match sftp.open_mode(
        &temporary,
        ssh2::OpenFlags::WRITE | ssh2::OpenFlags::CREATE | ssh2::OpenFlags::EXCLUSIVE,
        0o600,
        ssh2::OpenType::File,
    ) {
        Ok(file) => file,
        Err(error) => {
            // 连接中断可能只丢失创建回执；清理本次随机路径，明确的服务端拒绝则不认领文件。
            if matches!(error.code(), ErrorCode::Session(_)) {
                cleanup_upload_temporary(&context, &RemoteMutationPolicy, &temporary);
            }
            return Err(error.into());
        }
    };
    let result = (|| {
        state
            .tasks
            .progress(task, 0, Some(request.bytes.len() as u64), &request.doc.path);
        for (index, chunk) in request.bytes.chunks(64 * 1024).enumerate() {
            active()?;
            file.write_all(chunk)?;
            state.tasks.progress(
                task,
                ((index * 64 * 1024) + chunk.len()) as u64,
                Some(request.bytes.len() as u64),
                &request.doc.path,
            );
        }
        file.close()?;
        sftp.setstat(
            &temporary,
            ssh2::FileStat {
                size: None,
                uid: None,
                gid: None,
                perm: Some(
                    validate_upload_target(Some(latest.stamp), Some(latest.stamp))
                        .map_err(rejected)?,
                ),
                atime: None,
                mtime: None,
            },
        )?;
        let session_guard = session.lock().map_err(|_| rejected("保存会话锁已损坏"))?;
        rename_remote_file(
            &sftp,
            &session_guard,
            &temporary,
            path,
            true,
            || context.cancelled(),
            || {
                // 扩展协商之后、发送重命名之前再读摘要，检测同大小同 mtime 的修改。
                let current = read(&sftp, &request.doc.path, active)
                    .map_err(|e| crate::sftp_commit::CommitError::Protocol(e.to_string()))?;
                if !same(&current, &request.doc.baseline) {
                    let error = conflict(state, request, current, task);
                    return Err(crate::sftp_commit::CommitError::Protocol(error.to_string()));
                }
                active().map_err(|_| crate::sftp_commit::CommitError::Cancelled)?;
                context
                    .begin_commit()
                    .map_err(|_| crate::sftp_commit::CommitError::Cancelled)
            },
        )
    })();
    drop(file);
    if result.is_err() {
        cleanup_upload_temporary(&context, &RemoteMutationPolicy, &temporary);
    }
    if let Err(error) = result {
        if matches!(error, SshError::CommitOutcomeUnknown(_)) {
            if let Some(doc) = state
                .text_documents
                .documents
                .lock()
                .unwrap()
                .get_mut(&request.doc.owner)
                .filter(|doc| doc.token == request.doc.token)
            {
                doc.uncertain = Some(request.bytes.clone());
            }
            state.tasks.set_result(task, json!({"operation":"save", "editorStatus":"unknown", "outcome":"unknown", "versionToken":request.doc.token}));
        }
        return Err(error);
    }
    // 提交已被服务端确认；后续读取失败也不能把已完成的保存当作可盲重试失败。
    let verified = read(&sftp, &request.doc.path, || Ok(()));
    let mut docs = state.text_documents.documents.lock().unwrap();
    let doc = docs
        .get_mut(&request.doc.owner)
        .filter(|doc| doc.token == request.doc.token)
        .ok_or_else(|| rejected("文档已失效"))?;
    match verified {
        Ok(current) if current.bytes == request.bytes => {
            doc.baseline = current;
            doc.original = None;
            doc.conflict = false;
            doc.rotate_token();
            state.tasks.set_result(
                task,
                json!({"operation":"save", "editorStatus":"saved", "versionToken":doc.token}),
            );
            Ok("保存成功".into())
        }
        _ => {
            doc.uncertain = Some(request.bytes.clone());
            state.tasks.set_result(task, json!({"operation":"save", "editorStatus":"unknown", "outcome":"unknown", "versionToken":doc.token}));
            Err(SshError::CommitOutcomeUnknown(
                "提交后内容尚未确认，请检查远端".into(),
            ))
        }
    }
}

pub(super) fn finish(state: &SshState, owner: &str) {
    if let Some(doc) = state
        .text_documents
        .documents
        .lock()
        .unwrap()
        .get_mut(owner)
    {
        doc.saving = false;
    }
}

#[tauri::command]
pub async fn reconcile_remote_text(
    state: State<'_, SshState>,
    window: WebviewWindow,
    version_token: String,
) -> Result<TextDocument, SshError> {
    let state = state.inner().clone();
    let owner = window.label().to_string();
    let doc = {
        let mut docs = state.text_documents.documents.lock().unwrap();
        let doc = docs.get_mut(&owner).ok_or_else(|| rejected("文档已失效"))?;
        doc.validate(&state, &owner, &version_token)?;
        if doc.saving {
            return Err(rejected("请等待保存完成"));
        }
        if doc.uncertain.is_none() {
            return doc.view();
        }
        doc.saving = true;
        doc.clone()
    };
    let result = open_remote_text_for_reconcile(state.clone(), doc.clone()).await;
    finish(&state, &owner);
    result
}
async fn open_remote_text_for_reconcile(
    state: SshState,
    doc: Document,
) -> Result<TextDocument, SshError> {
    let connection = connection_info(&state, &doc.id, true)?;
    let endpoint = *state
        .connection_endpoints
        .lock()
        .unwrap()
        .get(&doc.id)
        .ok_or(SshError::ConnectionNotFound)?;
    let lease = state
        .preview_registry
        .begin(&doc.owner, &doc.id, &token(), doc.generation)?;
    wait_for_preview_slot(&state, &lease, doc.window_generation).await?;
    run_blocking_command(move || {
        let transport =
            open_preview_transport(&state, &lease, &connection, endpoint, doc.window_generation)?;
        let current = read(&transport.session.sftp()?, &doc.path, || {
            check_preview_active(&state, &lease, doc.window_generation)
        })?;
        let mut docs = state.text_documents.documents.lock().unwrap();
        let current_doc = docs
            .get_mut(&doc.owner)
            .filter(|row| row.token == doc.token)
            .ok_or_else(|| rejected("文档已被替换"))?;
        if current_doc.original.is_none() {
            current_doc.original = Some(decode(&doc.baseline.bytes)?.0.into());
        }
        current_doc.conflict = doc.uncertain.as_ref() != Some(&current.bytes);
        if !current_doc.conflict {
            current_doc.original = None;
        }
        current_doc.baseline = current;
        current_doc.uncertain = None;
        current_doc.rotate_token();
        current_doc.view()
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn strict_utf8_binary_bom_and_newlines() {
        assert!(decode(&[0xff]).is_err());
        assert!(decode(b"text\0binary").is_err());
        assert!(decode(b"text\rnext").is_err());
        assert!(decode(&vec![b'a'; MAX_TEXT_BYTES + 1]).is_err());
        assert_eq!(
            decode(b"\xef\xbb\xbfhello\r\nworld\n").unwrap(),
            ("hello\r\nworld\n", true)
        );
        assert_eq!(decode(b"\xef\xbb\xbf").unwrap(), ("", true));
    }
    #[test]
    fn token_owner_generation_and_same_metadata_digest_change() {
        let state = SshState::default();
        let stamp = UploadTargetStamp::from_stat(&ssh2::FileStat {
            size: Some(1),
            uid: Some(1),
            gid: Some(1),
            perm: Some(0o100644),
            atime: None,
            mtime: Some(1),
        })
        .unwrap();
        let baseline = Baseline {
            bytes: b"a".to_vec(),
            digest: Sha256::digest(b"a").into(),
            stamp,
        };
        let mut doc = Document {
            token: token(),
            previous_token: None,
            owner: "one".into(),
            id: "id".into(),
            generation: 0,
            window_generation: 0,
            path: "/file".into(),
            baseline: baseline.clone(),
            saving: false,
            original: None,
            conflict: false,
            uncertain: None,
        };
        assert!(doc.validate(&state, "one", &doc.token).is_ok());
        assert!(doc.validate(&state, "two", &doc.token).is_err());
        assert!(doc.validate(&state, "one", "forged").is_err());
        assert_ne!(token(), token());
        doc.generation = 1;
        assert!(doc.validate(&state, "one", &doc.token).is_err());
        let changed = Baseline {
            bytes: b"b".to_vec(),
            digest: Sha256::digest(b"b").into(),
            stamp,
        };
        assert!(!same(&baseline, &changed));
        assert!(same(&baseline, &baseline));
    }
    #[test]
    fn repeated_conflicts_keep_editing_origin_and_advance_validation_baseline() {
        let state = SshState::default();
        let stamp = UploadTargetStamp::from_stat(&ssh2::FileStat {
            size: Some(1),
            uid: Some(1),
            gid: Some(1),
            perm: Some(0o100644),
            atime: None,
            mtime: Some(1),
        })
        .unwrap();
        let baseline = |bytes: &[u8]| Baseline {
            bytes: bytes.to_vec(),
            digest: Sha256::digest(bytes).into(),
            stamp,
        };
        let doc = Document {
            token: token(),
            previous_token: None,
            owner: "one".into(),
            id: "id".into(),
            generation: 0,
            window_generation: 0,
            path: "/file".into(),
            baseline: baseline(b"A"),
            original: None,
            saving: false,
            conflict: false,
            uncertain: None,
        };
        state
            .text_documents
            .documents
            .lock()
            .unwrap()
            .insert("one".into(), doc.clone());
        let mut request = SaveRequest {
            doc,
            bytes: b"local".to_vec(),
        };
        conflict(&state, &request, baseline(b"B"), "unused");
        request.doc = state.text_documents.documents.lock().unwrap()["one"].clone();
        assert_eq!(request.doc.original.as_deref(), Some("A"));
        assert_eq!(request.doc.baseline.bytes, b"B");
        conflict(&state, &request, baseline(b"C"), "unused");
        let mut docs = state.text_documents.documents.lock().unwrap();
        let doc = docs.get_mut("one").unwrap();
        assert_eq!(doc.original.as_deref(), Some("A"));
        assert!(same(&doc.baseline, &baseline(b"C")));
        let current = doc.token.clone();
        let overwrite = doc
            .prepare_save(&state, "one", &current, "local", true)
            .unwrap();
        assert!(same(&overwrite.doc.baseline, &baseline(b"C")));
        assert_eq!(overwrite.doc.original.as_deref(), Some("A"));
    }
    #[test]
    fn save_requires_current_conflict_version_and_blocks_unknown_retries() {
        let state = SshState::default();
        let stamp = UploadTargetStamp::from_stat(&ssh2::FileStat {
            size: Some(4),
            uid: Some(1),
            gid: Some(1),
            perm: Some(0o100644),
            atime: None,
            mtime: Some(1),
        })
        .unwrap();
        let mut doc = Document {
            token: token(),
            previous_token: None,
            owner: "one".into(),
            id: "id".into(),
            generation: 0,
            window_generation: 0,
            path: "/file".into(),
            baseline: Baseline {
                bytes: b"\xef\xbb\xbfa".to_vec(),
                digest: Sha256::digest(b"\xef\xbb\xbfa").into(),
                stamp,
            },
            original: None,
            saving: false,
            conflict: true,
            uncertain: None,
        };
        let old_token = doc.token.clone();
        assert!(doc
            .prepare_save(&state, "one", &old_token, "a", false)
            .is_err());
        doc.rotate_token();
        assert!(doc
            .prepare_save(&state, "one", &old_token, "a", true)
            .is_err());
        let current = doc.token.clone();
        let request = doc
            .prepare_save(&state, "one", &current, "a", true)
            .unwrap();
        assert_eq!(request.bytes, doc.baseline.bytes);
        assert_eq!(request.doc.path, "/file");
        assert!(doc
            .prepare_save(&state, "one", &current, "a", true)
            .is_err());
        doc.saving = false;
        doc.uncertain = Some(b"pending".to_vec());
        assert!(doc
            .prepare_save(&state, "one", &current, "a", true)
            .is_err());
        doc.uncertain = None;
        *state
            .window_generations
            .lock()
            .unwrap()
            .entry("one".into())
            .or_default() = 1;
        assert!(doc
            .prepare_save(&state, "one", &current, "a", true)
            .is_err());
    }
}
