//! 有界文件任务状态机。结果保存在原生端，事件仅作为实时通知。
use serde::Serialize;
use serde_json::Value;
use std::collections::HashMap;
use std::net::{Shutdown, TcpStream};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

const TERMINAL_TTL: Duration = Duration::from_secs(600);
const START_TIMEOUT: Duration = Duration::from_secs(60);
const STALL_TIMEOUT: Duration = Duration::from_secs(120);
const CANCEL_TOMBSTONE_TTL: Duration = Duration::from_secs(120);
const MAX_CANCEL_TOMBSTONES: usize = 1024;
const MAX_IDENTIFIER_BYTES: usize = 256;
const MAX_ACTIVE_WORKERS: usize = 8;
const INITIAL_HOST_WORKERS: usize = 2;
const MAX_HOST_WORKERS: usize = 4;
const PROGRESS_INTERVAL: Duration = Duration::from_millis(100);

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TaskSnapshot {
    pub transfer_id: String,
    pub id: String,
    pub generation: u64,
    pub revision: u64,
    pub status: String,
    pub current: u64,
    pub total: Option<u64>,
    pub progress: f64,
    pub phase: String,
    pub file_name: String,
    pub scanned_entries: u64,
    pub message: String,
    pub error: Option<Value>,
    pub result: Option<Value>,
}
impl TaskSnapshot {
    pub fn terminal(&self) -> bool {
        matches!(
            self.status.as_str(),
            "succeeded" | "partial" | "failed" | "cancelled"
        )
    }

    /// 调用方先按窗口读取快照；重试还须绑定已结束任务的原连接及其代次。
    pub fn allows_retry_for(&self, connection_id: &str, generation: u64) -> bool {
        self.terminal() && self.id == connection_id && self.generation == generation
    }
}

struct WorkerRecord {
    socket: Option<TcpStream>,
    committing: bool,
}
struct Record {
    snapshot: TaskSnapshot,
    /// 排队取消可先发布终态，但协调器退出前仍须保留任务 ID，防止迟到闭包复用它。
    finalized: bool,
    owner: String,
    host: String,
    cancel: bool,
    updated: Instant,
    emitted: Option<Instant>,
    file: String,
    workers: HashMap<String, WorkerRecord>,
    legacy_commit_shield: bool,
}
#[derive(Default)]
struct Inner {
    records: HashMap<String, Record>,
    cancel_tombstones: HashMap<(String, String), Instant>,
    cancel_overflowed_at: Option<Instant>,
    next_worker_order: u64,
    active: usize,
    hosts: HashMap<String, usize>,
    host_limits: HashMap<String, usize>,
    waiting_workers: HashMap<(String, String), (String, u64)>,
}
#[derive(Default)]
pub(crate) struct TransferTasks {
    inner: Mutex<Inner>,
    wake: Condvar,
}
impl TransferTasks {
    fn valid_identifier(value: &str) -> bool {
        !value.is_empty() && value.len() <= MAX_IDENTIFIER_BYTES
    }

    pub fn register(
        &self,
        owner: &str,
        id: &str,
        connection: &str,
        generation: u64,
        host: &str,
    ) -> Result<TaskSnapshot, String> {
        if !Self::valid_identifier(owner) || !Self::valid_identifier(id) {
            return Err("任务标识无效".into());
        }
        let mut inner = self.inner.lock().map_err(|_| "任务状态锁已损坏")?;
        Self::prune(&mut inner);
        if inner
            .cancel_tombstones
            .contains_key(&(owner.to_owned(), id.to_owned()))
        {
            return Err("传输已取消".into());
        }
        if inner.records.contains_key(id) {
            return Err("任务标识已经使用，不能重复执行".into());
        }
        if inner.cancel_overflowed_at.is_some() {
            return Err("文件任务取消记录已满，请稍后重试".into());
        }
        if inner
            .records
            .values()
            .filter(|r| r.snapshot.status == "queued")
            .count()
            >= 64
        {
            return Err("文件任务等待队列已满".into());
        }
        let snapshot = TaskSnapshot {
            transfer_id: id.into(),
            id: connection.into(),
            generation,
            revision: 1,
            status: "queued".into(),
            current: 0,
            total: None,
            progress: 0.0,
            phase: String::new(),
            file_name: String::new(),
            scanned_entries: 0,
            message: "等待执行".into(),
            error: None,
            result: None,
        };
        inner.records.insert(
            id.into(),
            Record {
                snapshot: snapshot.clone(),
                finalized: false,
                owner: owner.into(),
                host: host.into(),
                cancel: false,
                updated: Instant::now(),
                emitted: None,
                file: String::new(),
                workers: HashMap::new(),
                legacy_commit_shield: false,
            },
        );
        Ok(snapshot)
    }
    fn bump_revision(row: &mut Record) {
        row.snapshot.revision = row.snapshot.revision.saturating_add(1);
    }
    fn prune(inner: &mut Inner) {
        inner
            .cancel_tombstones
            .retain(|_, cancelled_at| cancelled_at.elapsed() < CANCEL_TOMBSTONE_TTL);
        if inner
            .cancel_overflowed_at
            .is_some_and(|at| at.elapsed() >= CANCEL_TOMBSTONE_TTL)
        {
            inner.cancel_overflowed_at = None;
        }
        inner.records.retain(|_, r| {
            !r.finalized
                || !r.workers.is_empty()
                || !r.snapshot.terminal()
                || r.updated.elapsed() < TERMINAL_TTL
        });
        while inner
            .records
            .values()
            .filter(|r| r.snapshot.terminal())
            .count()
            > 512
        {
            let oldest = inner
                .records
                .iter()
                .filter(|(_, r)| r.finalized && r.snapshot.terminal() && r.workers.is_empty())
                .min_by_key(|(_, r)| r.updated)
                .map(|(id, _)| id.clone());
            if let Some(id) = oldest {
                inner.records.remove(&id);
            } else {
                break;
            }
        }
    }
    /// 为旧的单文件/删除执行者申请唯一名额。
    pub fn acquire(self: &Arc<Self>, id: &str) -> Result<TaskLease, String> {
        self.acquire_inner(id, "", true)
    }

    /// 为父任务的一个独立 worker 申请数据名额；父协调者自身无需持有名额。
    ///
    /// `worker_id` 在同一父任务内必须唯一；等待主机容量时不占用全局容量。
    pub fn acquire_worker(
        self: &Arc<Self>,
        id: &str,
        worker_id: &str,
    ) -> Result<TaskLease, String> {
        if !Self::valid_identifier(worker_id) {
            return Err("工作线程标识无效".into());
        }
        self.acquire_inner(id, worker_id, false)
    }

    /// 预取是可选工作；名额繁忙时立即返回，避免扫描者持有名额形成循环等待。
    pub fn try_acquire_worker(
        self: &Arc<Self>,
        id: &str,
        worker_id: &str,
    ) -> Result<TaskLease, String> {
        if !Self::valid_identifier(worker_id) {
            return Err("工作线程标识无效".into());
        }
        let mut inner = self.inner.lock().map_err(|_| "任务状态锁已损坏")?;
        let row = inner.records.get(id).ok_or("任务不存在")?;
        if row.cancel || row.snapshot.terminal() || row.workers.contains_key(worker_id) {
            return Err("预取任务已取消或重复".into());
        }
        let host = row.host.clone();
        let limit = inner
            .host_limits
            .get(&host)
            .copied()
            .unwrap_or(INITIAL_HOST_WORKERS);
        if inner.active >= MAX_ACTIVE_WORKERS
            || inner.hosts.get(&host).copied().unwrap_or(0) >= limit
            || inner
                .waiting_workers
                .values()
                .any(|(waiting, _)| waiting == &host)
        {
            return Err("预取名额繁忙".into());
        }
        inner.active += 1;
        *inner.hosts.entry(host.clone()).or_default() += 1;
        inner.records.get_mut(id).unwrap().workers.insert(
            worker_id.into(),
            WorkerRecord {
                socket: None,
                committing: false,
            },
        );
        Ok(TaskLease {
            tasks: self.clone(),
            host,
            task_id: id.into(),
            worker_id: worker_id.into(),
        })
    }

    fn acquire_inner(
        self: &Arc<Self>,
        id: &str,
        worker_id: &str,
        legacy: bool,
    ) -> Result<TaskLease, String> {
        let mut inner = self.inner.lock().map_err(|_| "任务状态锁已损坏")?;
        let key = (id.to_owned(), worker_id.to_owned());
        let row = inner.records.get(id).ok_or("任务不存在")?;
        if row.cancel || row.snapshot.terminal() {
            return Err("传输已取消".into());
        }
        if (legacy && row.snapshot.status != "queued")
            || row.workers.contains_key(worker_id)
            || inner.waiting_workers.contains_key(&key)
        {
            return Err("任务已开始或结束，不能重复执行".into());
        }
        let host = row.host.clone();
        inner.next_worker_order = inner.next_worker_order.saturating_add(1);
        let order = inner.next_worker_order;
        inner
            .waiting_workers
            .insert(key.clone(), (host.clone(), order));

        loop {
            let valid = inner.records.get(id).is_some_and(|row| {
                !row.cancel
                    && !row.snapshot.terminal()
                    && (!legacy || row.snapshot.status == "queued")
            });
            if !valid {
                inner.waiting_workers.remove(&key);
                self.wake.notify_all();
                return Err("传输已取消".into());
            }
            let earlier = inner
                .waiting_workers
                .values()
                .any(|(other_host, other_order)| other_host == &host && *other_order < order);
            let host_active = inner.hosts.get(&host).copied().unwrap_or(0);
            // 初始两条并发完成会话握手后可逐步扩展至四条；报告连接成功前不扩大。
            let host_limit = inner
                .host_limits
                .get(&host)
                .copied()
                .unwrap_or(INITIAL_HOST_WORKERS);
            if !earlier && inner.active < MAX_ACTIVE_WORKERS && host_active < host_limit {
                inner.waiting_workers.remove(&key);
                inner.active += 1;
                *inner.hosts.entry(host.clone()).or_default() += 1;
                let row = inner.records.get_mut(id).unwrap();
                row.workers.insert(
                    worker_id.to_owned(),
                    WorkerRecord {
                        socket: None,
                        committing: false,
                    },
                );
                if legacy {
                    row.snapshot.status = "starting".into();
                    Self::bump_revision(row);
                }
                row.updated = Instant::now();
                self.wake.notify_all();
                return Ok(TaskLease {
                    tasks: self.clone(),
                    host,
                    task_id: id.to_owned(),
                    worker_id: worker_id.to_owned(),
                });
            }
            inner = self.wake.wait(inner).map_err(|_| "任务状态锁已损坏")?;
        }
    }

    /// 成功建立独立会话后，逐步提高该物理对端的并发上限。
    pub fn worker_connected(&self, id: &str) {
        let mut inner = self.inner.lock().unwrap();
        if let Some(host) = inner.records.get(id).map(|row| row.host.clone()) {
            let limit = inner
                .host_limits
                .entry(host)
                .or_insert(INITIAL_HOST_WORKERS);
            *limit = (*limit + 1).min(MAX_HOST_WORKERS);
            self.wake.notify_all();
        }
    }
    pub fn snapshots(&self, owner: &str, ids: &[String]) -> Vec<TaskSnapshot> {
        let mut inner = self.inner.lock().unwrap();
        Self::prune(&mut inner);
        ids.iter()
            .take(68)
            .filter_map(|id| {
                inner
                    .records
                    .get(id)
                    .filter(|r| r.owner == owner)
                    .map(|r| r.snapshot.clone())
            })
            .collect()
    }
    pub fn owner(&self, id: &str) -> Option<String> {
        self.inner
            .lock()
            .unwrap()
            .records
            .get(id)
            .map(|r| r.owner.clone())
    }
    pub fn generation(&self, id: &str) -> Option<u64> {
        self.inner
            .lock()
            .unwrap()
            .records
            .get(id)
            .map(|r| r.snapshot.generation)
    }
    /// 为当前 worker 绑定 socket；取消或标识冲突时拒绝并中断新 socket。
    pub fn attach_worker_socket(&self, id: &str, worker_id: &str, socket: TcpStream) -> bool {
        let mut inner = self.inner.lock().unwrap();
        let Some(row) = inner.records.get_mut(id) else {
            let _ = socket.shutdown(Shutdown::Both);
            return false;
        };
        if row.cancel || row.snapshot.terminal() {
            let _ = socket.shutdown(Shutdown::Both);
            return false;
        }
        let Some(worker) = row.workers.get_mut(worker_id) else {
            let _ = socket.shutdown(Shutdown::Both);
            return false;
        };
        if worker.socket.is_some() {
            let _ = socket.shutdown(Shutdown::Both);
            return false;
        }
        worker.socket = Some(socket);
        true
    }

    /// 归还会话前先移除对应取消句柄，避免迟到取消关闭其他任务复用的 socket。
    pub fn detach_worker_socket(&self, id: &str, worker_id: &str) -> bool {
        let mut inner = self.inner.lock().unwrap();
        if let Some(row) = inner.records.get_mut(id) {
            if let Some(worker) = row.workers.get_mut(worker_id) {
                worker.socket = None;
            }
            row.cancel || row.snapshot.terminal()
        } else {
            true
        }
    }
    pub fn running(&self, id: &str) {
        if let Some(row) = self.inner.lock().unwrap().records.get_mut(id) {
            if !row.snapshot.terminal() {
                if row.legacy_commit_shield {
                    row.legacy_commit_shield = false;
                    if let Some(worker) = row.workers.get_mut("") {
                        worker.committing = false;
                        if row.cancel {
                            if let Some(socket) = &worker.socket {
                                let _ = socket.shutdown(Shutdown::Both);
                            }
                        }
                    }
                }
                if row.snapshot.status != "running" {
                    Self::bump_revision(row);
                }
                row.snapshot.status = "running".into();
                row.updated = Instant::now();
            }
        }
    }
    /// 实际完成目录操作时刷新停滞时间；不会改变已取消或终态任务。
    pub fn heartbeat(&self, id: &str) {
        if let Some(row) = self.inner.lock().unwrap().records.get_mut(id) {
            if !row.cancel && !row.snapshot.terminal() {
                row.updated = Instant::now();
            }
        }
    }
    pub fn committing(&self, id: &str) -> Result<(), String> {
        let mut inner = self.inner.lock().unwrap();
        let row = inner.records.get_mut(id).ok_or("任务不存在")?;
        if row.cancel || row.snapshot.terminal() {
            return Err("传输已取消".into());
        }
        row.legacy_commit_shield = true;
        row.workers
            .entry("".into())
            .or_insert(WorkerRecord {
                socket: None,
                committing: false,
            })
            .committing = true;
        row.snapshot.status = "committing".into();
        row.updated = Instant::now();
        Self::bump_revision(row);
        Ok(())
    }

    /// 原子地检查父任务取消状态并保护此 worker 的提交，不影响其他 worker。
    pub fn begin_commit(&self, id: &str, worker_id: &str) -> Result<(), String> {
        let mut inner = self.inner.lock().unwrap();
        let row = inner.records.get_mut(id).ok_or("任务不存在")?;
        if row.cancel || row.snapshot.terminal() {
            return Err("传输已取消".into());
        }
        let worker = row.workers.get_mut(worker_id).ok_or("工作线程不存在")?;
        if worker.committing {
            return Err("工作线程正在提交".into());
        }
        worker.committing = true;
        row.updated = Instant::now();
        Self::bump_revision(row);
        Ok(())
    }

    /// 离开提交保护；若期间已取消，立即中断此 worker 的独占连接。
    pub fn end_commit(&self, id: &str, worker_id: &str) {
        let mut inner = self.inner.lock().unwrap();
        if let Some(row) = inner.records.get_mut(id) {
            if let Some(worker) = row.workers.get_mut(worker_id) {
                if worker.committing {
                    worker.committing = false;
                    if row.cancel {
                        if let Some(socket) = &worker.socket {
                            let _ = socket.shutdown(Shutdown::Both);
                        }
                    }
                    Self::bump_revision(row);
                }
            }
        }
    }

    /// 字节增长重置停滞计时；整个父任务的进度事件最多 10Hz。
    pub fn progress(&self, id: &str, current: u64, total: Option<u64>, file: &str) -> bool {
        self.progress_with_phase(id, current, total, file, "transferring")
    }

    /// 扫描计数单独保存，避免状态补查把目录项目数误当成已传输字节。
    pub fn progress_with_phase(
        &self,
        id: &str,
        current: u64,
        total: Option<u64>,
        file: &str,
        phase: &str,
    ) -> bool {
        let mut inner = self.inner.lock().unwrap();
        let Some(row) = inner.records.get_mut(id) else {
            return false;
        };
        if row.snapshot.terminal() {
            return false;
        }
        let planning = matches!(phase, "scanning" | "preparing");
        let changed_phase = row.snapshot.phase != phase;
        let changed_file = row.file != file;
        let previous = if planning {
            row.snapshot.scanned_entries
        } else {
            row.snapshot.current
        };
        if changed_phase || changed_file || current != previous {
            row.updated = Instant::now();
        }
        row.file = file.into();
        row.snapshot.file_name = file.into();
        row.snapshot.phase = phase.into();
        row.snapshot.message.clear();
        if planning {
            row.snapshot.scanned_entries = current;
        }
        row.snapshot.current = if planning { 0 } else { current };
        row.snapshot.total = if planning { None } else { total };
        row.snapshot.progress = row
            .snapshot
            .total
            .filter(|v| *v > 0)
            .map(|v| (current as f64 / v as f64 * 100.0).min(99.9))
            .unwrap_or(0.0);
        if row.snapshot.status != "committing" {
            row.snapshot.status = if planning { "planning" } else { "running" }.into();
        }
        Self::bump_revision(row);
        let send = changed_phase
            || row
                .emitted
                .is_none_or(|last| last.elapsed() >= PROGRESS_INTERVAL);
        if send {
            row.emitted = Some(Instant::now());
        }
        send
    }
    pub fn cancelled(&self, id: &str) -> bool {
        self.inner
            .lock()
            .unwrap()
            .records
            .get(id)
            .is_none_or(|r| r.cancel && !r.legacy_commit_shield)
    }

    /// 只有正在提交的 worker 可暂时忽略父任务取消；其他 worker 仍立即停止。
    pub fn cancelled_worker(&self, id: &str, worker_id: &str) -> bool {
        self.inner.lock().unwrap().records.get(id).is_none_or(|r| {
            r.cancel
                && !r
                    .workers
                    .get(worker_id)
                    .is_some_and(|worker| worker.committing)
        })
    }
    fn cancel_row(row: &mut Record) {
        if row.snapshot.terminal() && row.workers.is_empty() {
            return;
        }
        if !row.cancel {
            row.cancel = true;
            Self::bump_revision(row);
        }
        // 只保护已进入原子提交的独占连接，不保护其他并行 worker。
        for worker in row.workers.values() {
            if !worker.committing {
                if let Some(socket) = &worker.socket {
                    let _ = socket.shutdown(Shutdown::Both);
                }
            }
        }
        // 尚未执行的任务没有临时资源，不必等待排在其他连接后面的协调器。
        if row.snapshot.status == "queued" && row.workers.is_empty() {
            row.snapshot.status = "cancelled".into();
            row.snapshot.message = "传输已取消".into();
            row.snapshot.error = Some(
                serde_json::json!({"code":"TransferCancelled","message":"传输已取消","scope":"transfer"}),
            );
            row.updated = Instant::now();
        }
    }
    pub fn cancel(&self, owner: &str, id: &str) -> Option<TaskSnapshot> {
        if !Self::valid_identifier(owner) || !Self::valid_identifier(id) {
            return None;
        }
        let mut inner = self.inner.lock().unwrap();
        if let Some(row) = inner.records.get_mut(id).filter(|r| r.owner == owner) {
            Self::cancel_row(row);
            self.wake.notify_all();
            return Some(row.snapshot.clone());
        }
        Self::prune(&mut inner);
        let now = Instant::now();
        let key = (owner.to_owned(), id.to_owned());
        if let Some(cancelled_at) = inner.cancel_tombstones.get_mut(&key) {
            *cancelled_at = now;
        } else if inner.cancel_tombstones.len() < MAX_CANCEL_TOMBSTONES {
            inner.cancel_tombstones.insert(key, now);
        } else {
            // 未能记录的取消也必须被保护；拒绝所有新登记直到其有效期结束。
            inner.cancel_overflowed_at = Some(now);
        }
        None
    }
    pub fn cancel_matching(&self, owner: Option<&str>, connection: Option<&str>) {
        for row in self.inner.lock().unwrap().records.values_mut() {
            if owner.is_none_or(|v| v == row.owner)
                && connection.is_none_or(|v| v == row.snapshot.id)
            {
                Self::cancel_row(row);
            }
        }
        self.wake.notify_all();
    }

    /// 调用方先阻止新任务并取消匹配项；终态和全部 worker 资源释放后才允许关闭连接。
    pub fn wait_for_cleanup(&self, owner: Option<&str>, connection: Option<&str>) {
        let mut inner = self.inner.lock().unwrap();
        while inner.records.values().any(|row| {
            owner.is_none_or(|value| value == row.owner)
                && connection.is_none_or(|value| value == row.snapshot.id)
                && (!row.snapshot.terminal() || !row.workers.is_empty())
        }) {
            inner = self.wake.wait(inner).unwrap();
        }
    }
    /// 看门狗只中断独占文件任务的 socket，不中断浏览和终端连接。
    pub fn expire_stalled(&self) {
        let mut inner = self.inner.lock().unwrap();
        for row in inner.records.values_mut() {
            let limit = match row.snapshot.status.as_str() {
                "starting" => START_TIMEOUT,
                "planning" | "running" => STALL_TIMEOUT,
                _ => continue,
            };
            if !row.cancel && row.updated.elapsed() >= limit {
                row.snapshot.error = Some(
                    serde_json::json!({"code":"TaskStalled","message":"文件任务长时间没有进展","scope":"transfer"}),
                );
                Self::cancel_row(row);
            }
        }
        Self::prune(&mut inner);
        self.wake.notify_all();
    }

    /// 保存可恢复的聚合结果；终态一经发布不再改变。
    pub fn set_result(&self, id: &str, result: Value) -> bool {
        let mut inner = self.inner.lock().unwrap();
        let Some(row) = inner.records.get_mut(id) else {
            return false;
        };
        if row.snapshot.terminal() {
            return false;
        }
        row.snapshot.result = Some(result);
        Self::bump_revision(row);
        true
    }

    pub fn finish(&self, id: &str, result: Result<String, Value>) -> Option<TaskSnapshot> {
        let mut inner = self.inner.lock().unwrap();
        let row = inner.records.get_mut(id)?;
        if row.snapshot.terminal() {
            if !row.finalized {
                row.finalized = true;
                row.updated = Instant::now();
                self.wake.notify_all();
            }
            return Some(row.snapshot.clone());
        }
        row.finalized = true;
        match result {
            Ok(message) => {
                let partial = row.snapshot.result.as_ref().is_some_and(|result| {
                    ["failed", "unknown", "notStarted"]
                        .iter()
                        .any(|field| result.get(*field).and_then(Value::as_u64).unwrap_or(0) > 0)
                });
                row.snapshot.status = if partial { "partial" } else { "succeeded" }.into();
                row.snapshot.message = message;
                if !partial {
                    row.snapshot.progress = 100.0;
                }
                row.snapshot.error = None;
            }
            Err(error) => {
                let error = row.snapshot.error.take().unwrap_or(error);
                let cancelled =
                    error.get("code").and_then(Value::as_str) == Some("TransferCancelled");
                row.snapshot.status = if cancelled { "cancelled" } else { "failed" }.into();
                row.snapshot.message = error
                    .get("message")
                    .and_then(Value::as_str)
                    .unwrap_or(if cancelled {
                        "传输已取消"
                    } else {
                        "文件任务失败"
                    })
                    .into();
                row.snapshot.error = Some(error);
            }
        }
        row.updated = Instant::now();
        Self::bump_revision(row);
        self.wake.notify_all();
        Some(row.snapshot.clone())
    }
}
pub(crate) struct TaskLease {
    tasks: Arc<TransferTasks>,
    host: String,
    task_id: String,
    worker_id: String,
}
impl Drop for TaskLease {
    fn drop(&mut self) {
        let mut inner = self.tasks.inner.lock().unwrap();
        if let Some(row) = inner.records.get_mut(&self.task_id) {
            if let Some(worker) = row.workers.remove(&self.worker_id) {
                if let Some(socket) = worker.socket {
                    let _ = socket.shutdown(Shutdown::Both);
                }
            }
        }
        inner.active = inner.active.saturating_sub(1);
        if let Some(count) = inner.hosts.get_mut(&self.host) {
            *count = count.saturating_sub(1);
            if *count == 0 {
                inner.hosts.remove(&self.host);
                inner.host_limits.remove(&self.host);
            }
        }
        self.tasks.wake.notify_all();
    }
}
