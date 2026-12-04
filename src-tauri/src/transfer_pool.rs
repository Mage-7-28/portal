//! 文件任务独占的 SSH 会话。调度名额由任务状态机负责，空闲资源按身份隔离。
use super::{
    authenticate, host_key_info, same_connection_configuration, verify_host_key, SshConnection,
    SshError, SshState, DEFAULT_TIMEOUT_MS, KEEPALIVE_INTERVAL_SECS,
};
use crate::sftp_commit::PosixRenameClient;
use ssh2::{Session, Sftp};
use std::io::ErrorKind;
use std::net::{Shutdown, SocketAddr, TcpStream};
use std::path::Path;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const IDLE_TTL: Duration = Duration::from_secs(60);
const MAX_IDLE_TOTAL: usize = 8;
const MAX_IDLE_PER_HOST: usize = 4;
const REUSE_PROBE_TIMEOUT_MS: u32 = 2_000;
const OPTIONAL_WORKER_STARTUP_TIMEOUT: Duration = Duration::from_secs(2);

pub(super) struct IdleTransferSession {
    connection: SshConnection,
    generation: u64,
    host: String,
    endpoint: SocketAddr,
    worker_id: String,
    session: Arc<Mutex<Session>>,
    sftp: Option<Arc<Sftp>>,
    rename_client: Arc<Mutex<Option<PosixRenameClient>>>,
    socket: TcpStream,
    last_used: Instant,
}
impl IdleTransferSession {
    pub(super) fn connection_id(&self) -> &str {
        &self.connection.id
    }
    pub(super) fn is_fresh(&self) -> bool {
        self.last_used.elapsed() < IDLE_TTL
    }
    fn matches(
        &self,
        connection: &SshConnection,
        generation: u64,
        endpoint: SocketAddr,
        worker_id: &str,
    ) -> bool {
        self.endpoint == endpoint
            && self.worker_id == worker_id
            && same_pool_identity(&self.connection, self.generation, connection, generation)
    }

    fn resources_are_exclusive(&self) -> bool {
        Arc::strong_count(&self.session) == 1
            && self
                .sftp
                .as_ref()
                .is_none_or(|sftp| Arc::strong_count(sftp) == 1)
            && Arc::strong_count(&self.rename_client) == 1
    }
}
pub(super) struct TransferSessionLease {
    state: SshState,
    entry: Option<IdleTransferSession>,
    reusable: bool,
    task_id: String,
    worker_id: String,
}
pub(super) fn server_key(endpoint: SocketAddr) -> String {
    match endpoint {
        SocketAddr::V6(address) => match address.ip().to_ipv4_mapped() {
            Some(ip) => ip.to_string(),
            None if address.scope_id() == 0 => address.ip().to_string(),
            None => format!("{}%{}", address.ip(), address.scope_id()),
        },
        SocketAddr::V4(address) => address.ip().to_string(),
    }
}

fn same_pool_identity(
    idle: &SshConnection,
    idle_generation: u64,
    requested: &SshConnection,
    generation: u64,
) -> bool {
    idle.id == requested.id
        && idle_generation == generation
        && same_connection_configuration(idle, requested)
}

fn idle_capacity_available<'a>(hosts: impl Iterator<Item = &'a str>, host: &str) -> bool {
    let mut total = 0;
    let mut same_host = 0;
    for idle_host in hosts {
        total += 1;
        if idle_host == host {
            same_host += 1;
        }
    }
    total < MAX_IDLE_TOTAL && same_host < MAX_IDLE_PER_HOST
}

/// 在连接失效流程的代次锁下，同时读取任务代次和已验证对端。
fn capture_checkout_endpoint(
    state: &SshState,
    connection_id: &str,
    task_id: &str,
) -> Result<(u64, SocketAddr), SshError> {
    let generations = state.connection_generations.lock().unwrap();
    let endpoints = state.connection_endpoints.lock().unwrap();
    let generation = state
        .tasks
        .generation(task_id)
        .ok_or(SshError::TransferCancelled)?;
    if generations.get(connection_id).copied().unwrap_or(0) != generation
        || state.tasks.cancelled(task_id)
    {
        return Err(SshError::TransferCancelled);
    }
    let endpoint = endpoints
        .get(connection_id)
        .copied()
        .ok_or(SshError::ConnectionNotFound)?;
    Ok((generation, endpoint))
}

/// 只在候选会话完成只读往返后交付；失败或取消时先解除取消句柄。
fn checkout_cached_candidate_with(
    attach: impl FnOnce() -> Result<(), SshError>,
    cancelled: impl Fn() -> bool,
    roundtrip: impl FnOnce() -> bool,
    detach: impl FnOnce() -> bool,
) -> Result<bool, SshError> {
    attach()?;
    if !cancelled() && roundtrip() && !cancelled() {
        return Ok(true);
    }
    if detach() || cancelled() {
        Err(SshError::TransferCancelled)
    } else {
        Ok(false)
    }
}

/// 可选扩容的所有建连阶段共用截止时间，避免耗尽预算后把 0 传成无限等待。
fn checkout_timeout(deadline: Option<Instant>) -> Result<u32, SshError> {
    let Some(deadline) = deadline else {
        return Ok(DEFAULT_TIMEOUT_MS as u32);
    };
    let remaining = deadline
        .checked_duration_since(Instant::now())
        .filter(|remaining| !remaining.is_zero())
        .ok_or_else(|| SshError::ConnectionFailed("可选工作会话初始化已超时".into()))?;
    Ok(remaining.as_millis().clamp(1, DEFAULT_TIMEOUT_MS as u128) as u32)
}

/// 包含 SFTP 子会话关闭在内均使用指定短超时，退出时恢复文件传输超时。
fn with_session_timeout<T>(
    timeout: u32,
    mut set_timeout: impl FnMut(u32),
    probe: impl FnOnce() -> T,
) -> T {
    struct RestoreTimeout<F: FnMut(u32)>(F);
    impl<F: FnMut(u32)> Drop for RestoreTimeout<F> {
        fn drop(&mut self) {
            (self.0)(DEFAULT_TIMEOUT_MS as u32);
        }
    }

    set_timeout(timeout);
    let _restore = RestoreTimeout(set_timeout);
    probe()
}

struct CheckoutAttachment<'a> {
    state: &'a SshState,
    task_id: &'a str,
    worker_id: &'a str,
    attached: bool,
}

impl Drop for CheckoutAttachment<'_> {
    fn drop(&mut self) {
        if self.attached {
            self.state
                .tasks
                .detach_worker_socket(self.task_id, self.worker_id);
        }
    }
}

impl TransferSessionLease {
    pub(super) fn checkout(
        state: &SshState,
        connection: &SshConnection,
        task_id: &str,
    ) -> Result<Self, SshError> {
        Self::checkout_for(state, connection, task_id, "", None)
    }

    pub(super) fn checkout_worker(
        state: &SshState,
        connection: &SshConnection,
        task_id: &str,
        worker_id: &str,
    ) -> Result<Self, SshError> {
        Self::checkout_for(state, connection, task_id, worker_id, None)
    }

    /// 扩容失败可由原工作者接替；TCP、SSH 和 SFTP 初始化共用短预算。
    pub(super) fn checkout_optional_worker(
        state: &SshState,
        connection: &SshConnection,
        task_id: &str,
        worker_id: &str,
    ) -> Result<Self, SshError> {
        let deadline = Instant::now() + OPTIONAL_WORKER_STARTUP_TIMEOUT;
        let mut lease = Self::checkout_for(state, connection, task_id, worker_id, Some(deadline))?;
        let session = lease.session();
        let sftp = with_session_timeout(
            checkout_timeout(Some(deadline))?,
            |timeout| session.lock().unwrap().set_timeout(timeout),
            || lease.sftp(),
        )?;
        drop(sftp);
        Ok(lease)
    }

    fn checkout_for(
        state: &SshState,
        connection: &SshConnection,
        task_id: &str,
        worker_id: &str,
        startup_deadline: Option<Instant>,
    ) -> Result<Self, SshError> {
        let (generation, endpoint) = capture_checkout_endpoint(state, &connection.id, task_id)?;
        let host = server_key(endpoint);
        if state.tasks.cancelled_worker(task_id, worker_id) {
            return Err(SshError::TransferCancelled);
        }
        let mut attachment = CheckoutAttachment {
            state,
            task_id,
            worker_id,
            attached: false,
        };
        let candidate = {
            let mut pool = state.transfer_pool.lock().unwrap();
            pool.retain(IdleTransferSession::is_fresh);
            let found = pool
                .iter()
                .position(|entry| entry.matches(connection, generation, endpoint, worker_id));
            found.map(|index| pool.swap_remove(index))
        };
        let entry = match candidate {
            Some(entry) => {
                let reusable = checkout_cached_candidate_with(
                    || {
                        if !state.tasks.attach_worker_socket(
                            task_id,
                            worker_id,
                            entry.socket.try_clone()?,
                        ) {
                            return Err(SshError::TransferCancelled);
                        }
                        attachment.attached = true;
                        Ok(())
                    },
                    || state.tasks.cancelled_worker(task_id, worker_id),
                    || {
                        // libssh2 的阻塞 API 依靠非阻塞 socket 和自身超时等待。
                        if entry.socket.set_nonblocking(true).is_err() {
                            return false;
                        }
                        let Ok(session) = entry.session.lock() else {
                            return false;
                        };
                        let Ok(timeout) = checkout_timeout(startup_deadline) else {
                            return false;
                        };
                        with_session_timeout(
                            timeout.min(REUSE_PROBE_TIMEOUT_MS),
                            |timeout| session.set_timeout(timeout),
                            || match entry.sftp.as_ref() {
                                Some(sftp) => sftp.stat(Path::new(".")).is_ok(),
                                None => session
                                    .sftp()
                                    .and_then(|sftp| sftp.stat(Path::new(".")))
                                    .is_ok(),
                            },
                        )
                    },
                    || state.tasks.detach_worker_socket(task_id, worker_id),
                );
                match reusable {
                    Ok(true) => Some(entry),
                    result => {
                        attachment.attached = false;
                        // 失效会话的析构也可能执行协议关闭，先中断其独占 socket。
                        let _ = entry.socket.shutdown(Shutdown::Both);
                        drop(entry);
                        result?;
                        None
                    }
                }
            }
            None => None,
        };
        let entry = match entry {
            Some(entry) => entry,
            None => {
                let tcp = crate::transfer_connect::connect(
                    endpoint,
                    Duration::from_millis(checkout_timeout(startup_deadline)? as u64),
                    || state.tasks.cancelled_worker(task_id, worker_id),
                )
                .map_err(|error| {
                    if error.kind() == ErrorKind::Interrupted {
                        SshError::TransferCancelled
                    } else {
                        SshError::ConnectionFailed(error.to_string())
                    }
                })?;
                let socket = tcp.try_clone()?;
                if !state
                    .tasks
                    .attach_worker_socket(task_id, worker_id, socket.try_clone()?)
                {
                    return Err(SshError::TransferCancelled);
                }
                attachment.attached = true;
                if state.tasks.cancelled_worker(task_id, worker_id) {
                    return Err(SshError::TransferCancelled);
                }
                // API 仍使用阻塞模式；底层非阻塞以确保各平台应用 libssh2 超时。
                tcp.set_nonblocking(true)?;
                let mut session =
                    Session::new().map_err(|e| SshError::ConnectionFailed(e.to_string()))?;
                session.set_tcp_stream(tcp);
                session.set_timeout(checkout_timeout(startup_deadline)?);
                session
                    .handshake()
                    .map_err(|e| SshError::HandshakeFailed(e.to_string()))?;
                verify_host_key(connection, &host_key_info(&session)?)?;
                session.set_timeout(checkout_timeout(startup_deadline)?);
                authenticate(&session, connection)?;
                session.set_timeout(DEFAULT_TIMEOUT_MS as u32);
                session.set_keepalive(true, KEEPALIVE_INTERVAL_SECS);
                IdleTransferSession {
                    connection: connection.clone(),
                    generation,
                    host,
                    endpoint,
                    worker_id: worker_id.into(),
                    session: Arc::new(Mutex::new(session)),
                    sftp: None,
                    rename_client: Arc::new(Mutex::new(None)),
                    socket,
                    last_used: Instant::now(),
                }
            }
        };
        if state.tasks.cancelled_worker(task_id, worker_id) {
            let _ = entry.socket.shutdown(Shutdown::Both);
            return Err(SshError::TransferCancelled);
        }
        if state
            .connection_generations
            .lock()
            .unwrap()
            .get(&connection.id)
            .copied()
            .unwrap_or(0)
            != generation
        {
            let _ = entry.socket.shutdown(Shutdown::Both);
            return Err(SshError::TransferCancelled);
        }
        if state
            .connection_endpoints
            .lock()
            .unwrap()
            .get(&connection.id)
            .copied()
            != Some(endpoint)
        {
            let _ = entry.socket.shutdown(Shutdown::Both);
            return Err(SshError::TransferCancelled);
        }
        attachment.attached = false;
        state.tasks.worker_connected(task_id);
        Ok(Self {
            state: state.clone(),
            entry: Some(entry),
            reusable: false,
            task_id: task_id.into(),
            worker_id: worker_id.into(),
        })
    }
    pub(super) fn session(&self) -> Arc<Mutex<Session>> {
        self.entry.as_ref().unwrap().session.clone()
    }
    /// 只在独占会话首次使用时初始化 SFTP，之后跨同 worker 的文件复用。
    pub(super) fn sftp(&mut self) -> Result<Arc<Sftp>, SshError> {
        let entry = self.entry.as_mut().unwrap();
        if let Some(sftp) = &entry.sftp {
            return Ok(sftp.clone());
        }
        let session = entry
            .session
            .lock()
            .map_err(|_| SshError::SftpFailed("会话锁已损坏".into()))?;
        let sftp = Arc::new(
            session
                .sftp()
                .map_err(|error| SshError::SftpFailed(error.to_string()))?,
        );
        entry.sftp = Some(sftp.clone());
        Ok(sftp)
    }

    pub(super) fn rename_client(&self) -> Arc<Mutex<Option<PosixRenameClient>>> {
        self.entry.as_ref().unwrap().rename_client.clone()
    }
    pub(super) fn reuse_on_success(&mut self) {
        self.reusable = true;
    }
}
impl Drop for TransferSessionLease {
    fn drop(&mut self) {
        if let Some(mut entry) = self.entry.take() {
            let cancelled = self
                .state
                .tasks
                .detach_worker_socket(&self.task_id, &self.worker_id);
            let generations = self.state.connection_generations.lock().unwrap();
            let generation = generations.get(&entry.connection.id).copied().unwrap_or(0);
            let endpoint = self
                .state
                .connection_endpoints
                .lock()
                .unwrap()
                .get(&entry.connection.id)
                .copied();
            if self.reusable
                && !cancelled
                && generation == entry.generation
                && endpoint == Some(entry.endpoint)
                && entry.resources_are_exclusive()
                && !self.state.runtime_stop.load(Ordering::Acquire)
            {
                entry.last_used = Instant::now();
                let mut pool = self.state.transfer_pool.lock().unwrap();
                pool.retain(IdleTransferSession::is_fresh);
                let duplicate = pool.iter().any(|idle| {
                    idle.matches(
                        &entry.connection,
                        entry.generation,
                        entry.endpoint,
                        &entry.worker_id,
                    )
                });
                if !duplicate
                    && idle_capacity_available(
                        pool.iter().map(|idle| idle.host.as_str()),
                        &entry.host,
                    )
                {
                    pool.push(entry);
                    return;
                }
            }
            // 有外部引用或其他失效条件时不能交给下一个任务，及时中断残留引用。
            let _ = entry.socket.shutdown(Shutdown::Both);
        }
    }
}
