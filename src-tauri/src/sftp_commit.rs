//! 通过独立的 SFTP 通道执行有明确结果的 OpenSSH 原子重命名。

use std::fmt;
use std::io::{self, Read, Write};
use std::path::Path;

const MAX_PACKET_SIZE: usize = 64 * 1024;
const MAX_PAYLOAD_SIZE: usize = MAX_PACKET_SIZE - 4;
const POSIX_RENAME: &[u8] = b"posix-rename@openssh.com";
const REQUEST_ID: u32 = 1;
const INIT: [u8; 9] = [0, 0, 0, 5, 1, 0, 0, 0, 3];

/// 提交失败的类别；结果未知时不得自动重试或删除目标。
#[derive(Debug)]
pub(crate) enum CommitError {
    Unsupported,
    Protocol(String),
    Io(String),
    Cancelled,
    OutcomeUnknown(String),
    Rejected { code: u32, message: String },
}

impl fmt::Display for CommitError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Unsupported => write!(formatter, "服务器不支持所需的原子重命名扩展"),
            Self::Protocol(message) => write!(formatter, "SFTP 协议错误：{message}"),
            Self::Io(message) => write!(formatter, "SFTP 通信失败：{message}"),
            Self::Cancelled => write!(formatter, "操作已取消或超时"),
            Self::OutcomeUnknown(message) => write!(formatter, "提交结果未知：{message}"),
            Self::Rejected { code, message } => {
                write!(formatter, "服务器拒绝提交（状态 {code}）：{message}")
            }
        }
    }
}

impl std::error::Error for CommitError {}

/// 在独立 SFTP 通道上调用 `posix-rename@openssh.com`，不通过 shell 或 unlink。
///
/// 调用方必须在请求前自行验证两个绝对 POSIX 路径及其父目录的类型和符号链接
/// 边界；操作授权由服务端决定。这里的词法检查不能消除远端并发替换目录的风险。
/// 内容传输应继续使用独立的 `ssh2::Sftp` 通道。
///
/// `cancelled` 应同时检查取消和调用方的截止时间。检查发生在每次阻塞操作
/// 之前，但阻塞操作本身仍由现有 SSH 会话超时限制，不能中途被该闭包打断。
/// VERSION 扩展确认后先做最后的提交前取消检查，再调用一次 `begin_commit`。
/// 该闭包应原子地确认未取消并进入提交状态；返回错误时不发送 EXTENDED。
/// 一旦开始发送提交请求，通信、取消或协议错误均返回 `OutcomeUnknown`；
/// 调用方不得据此自动重试或移除目标。临时文件只按本次创建的随机名称尽力
/// 清理，父目录类型和符号链接边界无法核验时放弃。
pub(crate) fn posix_rename(
    session: &ssh2::Session,
    source: &Path,
    target: &Path,
    cancelled: impl Fn() -> bool,
    begin_commit: impl Fn() -> Result<(), CommitError>,
) -> Result<(), CommitError> {
    // 无效路径在创建任何网络通道前即被拒绝。
    prepare_commit_with_id(source, target, REQUEST_ID)?;
    let mut client = PosixRenameClient::open(session, &cancelled)?;
    client.rename(source, target, cancelled, begin_commit)
}

/// 独占 SSH worker 会话上的持久原子重命名通道；不得跨独立会话复用。
///
/// 出现结果未知的请求后通道会被标记失效，调用方不得复用或重试该请求。
pub(crate) struct PosixRenameClient {
    inner: PersistentCommit<ssh2::Channel>,
}

impl PosixRenameClient {
    /// 创建并协商一次独立 SFTP 通道，不影响同一 session 的数据 SFTP 子会话。
    pub fn open(
        session: &ssh2::Session,
        cancelled: impl Fn() -> bool,
    ) -> Result<Self, CommitError> {
        check_cancelled(&cancelled)?;
        let mut channel = session.channel_session().map_err(|error| {
            if cancelled() {
                CommitError::Cancelled
            } else {
                CommitError::Io(error.to_string())
            }
        })?;
        check_cancelled(&cancelled)?;
        channel.subsystem("sftp").map_err(|error| {
            if cancelled() {
                CommitError::Cancelled
            } else {
                CommitError::Io(error.to_string())
            }
        })?;
        Ok(Self {
            inner: PersistentCommit::open(channel, &cancelled)?,
        })
    }

    /// 仅当调用方成功进入 worker 提交保护后才发送 EXTENDED 请求。
    pub fn rename(
        &mut self,
        source: &Path,
        target: &Path,
        cancelled: impl Fn() -> bool,
        begin_commit: impl Fn() -> Result<(), CommitError>,
    ) -> Result<(), CommitError> {
        self.inner.rename(source, target, &cancelled, begin_commit)
    }
}

fn prepare_commit_with_id(
    source: &Path,
    target: &Path,
    request_id: u32,
) -> Result<Vec<u8>, CommitError> {
    let source = posix_path_bytes(source)?;
    let target = posix_path_bytes(target)?;
    // 类型、请求 ID、扩展名及两个路径各自的长度字段均计入 payload。
    let payload_len = 1_usize
        .checked_add(4)
        .and_then(|n| n.checked_add(4 + POSIX_RENAME.len()))
        .and_then(|n| n.checked_add(4))
        .and_then(|n| n.checked_add(source.len()))
        .and_then(|n| n.checked_add(4))
        .and_then(|n| n.checked_add(target.len()))
        .ok_or_else(|| protocol("重命名请求长度溢出"))?;
    if payload_len > MAX_PAYLOAD_SIZE {
        return Err(protocol("重命名请求超过 64 KiB"));
    }
    let mut request = Vec::with_capacity(payload_len + 4);
    request.extend_from_slice(&(payload_len as u32).to_be_bytes());
    request.push(200); // SSH_FXP_EXTENDED
    request.extend_from_slice(&request_id.to_be_bytes());
    append_string(&mut request, POSIX_RENAME);
    append_string(&mut request, source);
    append_string(&mut request, target);
    Ok(request)
}

fn append_string(packet: &mut Vec<u8>, value: &[u8]) {
    packet.extend_from_slice(&(value.len() as u32).to_be_bytes());
    packet.extend_from_slice(value);
}

fn posix_path_bytes(path: &Path) -> Result<&[u8], CommitError> {
    #[cfg(unix)]
    let bytes = {
        use std::os::unix::ffi::OsStrExt;
        path.as_os_str().as_bytes()
    };
    #[cfg(not(unix))]
    let bytes = path
        .to_str()
        .ok_or_else(|| protocol("远端路径无法表示为 UTF-8"))?
        .as_bytes();

    if !bytes.starts_with(b"/")
        || bytes.contains(&0)
        || bytes[1..]
            .split(|byte| *byte == b'/')
            .any(|part| part.is_empty() || part == b"." || part == b"..")
    {
        return Err(protocol("远端路径必须是规范的绝对 POSIX 文件路径"));
    }
    Ok(bytes)
}

struct PersistentCommit<T> {
    transport: T,
    next_id: Option<u32>,
    usable: bool,
}

impl<T: Read + Write> PersistentCommit<T> {
    fn open(mut transport: T, cancelled: &impl Fn() -> bool) -> Result<Self, CommitError> {
        let mut init_attempted = false;
        write_all_checked(&mut transport, &INIT, cancelled, &mut init_attempted)?;
        let version = read_packet(&mut transport, cancelled)?;
        parse_version(&version)?;
        Ok(Self {
            transport,
            next_id: Some(REQUEST_ID),
            usable: true,
        })
    }

    fn rename(
        &mut self,
        source: &Path,
        target: &Path,
        cancelled: &impl Fn() -> bool,
        begin_commit: impl Fn() -> Result<(), CommitError>,
    ) -> Result<(), CommitError> {
        if !self.usable {
            return Err(protocol("重命名通道已失效"));
        }
        let request_id = self
            .next_id
            .ok_or_else(|| protocol("重命名请求 ID 已耗尽"))?;
        let request = prepare_commit_with_id(source, target, request_id)?;
        check_cancelled(cancelled)?;
        begin_commit()?;
        let mut attempted = false;
        let result = (|| {
            write_all_checked(&mut self.transport, &request, cancelled, &mut attempted)?;
            let response = read_packet(&mut self.transport, cancelled)?;
            parse_status(&response, request_id)
        })();
        if attempted {
            self.next_id = request_id.checked_add(1);
        }
        match result {
            Err(error)
                if attempted
                    && !matches!(
                        error,
                        CommitError::Unsupported | CommitError::Rejected { .. }
                    ) =>
            {
                self.usable = false;
                Err(CommitError::OutcomeUnknown(error.to_string()))
            }
            other => other,
        }
    }
}

fn check_cancelled(cancelled: &impl Fn() -> bool) -> Result<(), CommitError> {
    if cancelled() {
        Err(CommitError::Cancelled)
    } else {
        Ok(())
    }
}

fn write_all_checked<T: Write>(
    transport: &mut T,
    mut bytes: &[u8],
    cancelled: &impl Fn() -> bool,
    attempted: &mut bool,
) -> Result<(), CommitError> {
    while !bytes.is_empty() {
        check_cancelled(cancelled)?;
        // 调用 write 后即使返回错误，也不能证明 libssh2 未发送请求字节。
        *attempted = true;
        match transport.write(bytes) {
            Ok(0) => {
                check_cancelled(cancelled)?;
                return Err(CommitError::Io("写入 SFTP 通道时连接关闭".to_string()));
            }
            Ok(written) => bytes = &bytes[written..],
            Err(error) => {
                check_cancelled(cancelled)?;
                return Err(CommitError::Io(error.to_string()));
            }
        }
    }
    Ok(())
}

fn read_exact_checked<T: Read>(
    transport: &mut T,
    mut bytes: &mut [u8],
    cancelled: &impl Fn() -> bool,
) -> Result<(), CommitError> {
    while !bytes.is_empty() {
        check_cancelled(cancelled)?;
        match transport.read(bytes) {
            Ok(0) => {
                check_cancelled(cancelled)?;
                return Err(CommitError::Io(
                    io::Error::from(io::ErrorKind::UnexpectedEof).to_string(),
                ));
            }
            Ok(read) => bytes = &mut bytes[read..],
            Err(error) => {
                check_cancelled(cancelled)?;
                return Err(CommitError::Io(error.to_string()));
            }
        }
    }
    Ok(())
}

fn read_packet<T: Read>(
    transport: &mut T,
    cancelled: &impl Fn() -> bool,
) -> Result<Vec<u8>, CommitError> {
    let mut length = [0_u8; 4];
    read_exact_checked(transport, &mut length, cancelled)?;
    let length = u32::from_be_bytes(length) as usize;
    if length == 0 || length > MAX_PAYLOAD_SIZE {
        return Err(protocol("SFTP 包长度无效或超过 64 KiB"));
    }
    let mut payload = vec![0; length];
    read_exact_checked(transport, &mut payload, cancelled)?;
    Ok(payload)
}

fn parse_version(payload: &[u8]) -> Result<(), CommitError> {
    let mut parser = Parser::new(payload);
    if parser.byte()? != 2 || parser.u32()? != 3 {
        return Err(protocol("服务器未返回 SFTP v3 VERSION"));
    }
    let mut found = None;
    while !parser.finished() {
        let name = parser.string()?;
        let value = parser.string()?;
        if name == POSIX_RENAME && found.replace(value).is_some() {
            return Err(protocol("服务器重复声明原子重命名扩展"));
        }
    }
    match found {
        Some(b"1") => Ok(()),
        _ => Err(CommitError::Unsupported),
    }
}

fn parse_status(payload: &[u8], request_id: u32) -> Result<(), CommitError> {
    let mut parser = Parser::new(payload);
    if parser.byte()? != 101 || parser.u32()? != request_id {
        return Err(protocol("SFTP 提交响应类型或请求 ID 不匹配"));
    }
    let code = parser.u32()?;
    let message = parser.string()?;
    let _language = parser.string()?;
    if !parser.finished() {
        return Err(protocol("SFTP 状态响应包含额外数据"));
    }
    match code {
        0 => Ok(()),
        8 => Err(CommitError::Unsupported),
        code @ 1..=5 => Err(CommitError::Rejected {
            code,
            message: String::from_utf8_lossy(message).into_owned(),
        }),
        // v3 的 6、7 是仅供客户端使用的连接错误，未知状态也不能证明提交失败。
        _ => Err(protocol("服务器返回无效的 SFTP v3 状态码")),
    }
}

fn protocol(message: &str) -> CommitError {
    CommitError::Protocol(message.to_string())
}

struct Parser<'a> {
    bytes: &'a [u8],
    offset: usize,
}

impl<'a> Parser<'a> {
    fn new(bytes: &'a [u8]) -> Self {
        Self { bytes, offset: 0 }
    }

    fn take(&mut self, length: usize) -> Result<&'a [u8], CommitError> {
        let end = self
            .offset
            .checked_add(length)
            .ok_or_else(|| protocol("SFTP 字段长度溢出"))?;
        let value = self
            .bytes
            .get(self.offset..end)
            .ok_or_else(|| protocol("SFTP 包字段不完整"))?;
        self.offset = end;
        Ok(value)
    }

    fn byte(&mut self) -> Result<u8, CommitError> {
        Ok(self.take(1)?[0])
    }

    fn u32(&mut self) -> Result<u32, CommitError> {
        let bytes = self.take(4)?;
        Ok(u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
    }

    fn string(&mut self) -> Result<&'a [u8], CommitError> {
        let length = self.u32()? as usize;
        self.take(length)
    }

    fn finished(&self) -> bool {
        self.offset == self.bytes.len()
    }
}
