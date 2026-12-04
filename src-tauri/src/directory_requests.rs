//! 目录请求的有界登记与取消状态，供调用方在实际工作前后配对使用。

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

const MAX_REQUESTS: usize = 128;
const MAX_IDENTIFIER_BYTES: usize = 256;
const TOMBSTONE_TTL: Duration = Duration::from_secs(60);

struct Entry {
    owner: String,
    connection: String,
    request_id: String,
    status: EntryStatus,
}

enum EntryStatus {
    Active(Arc<AtomicBool>),
    Tombstone(Instant),
}

#[derive(Default)]
struct RequestState {
    entries: Vec<Entry>,
}

impl RequestState {
    fn remove_expired_tombstones(&mut self, now: Instant) {
        self.entries.retain(|entry| match &entry.status {
            EntryStatus::Active(_) => true,
            EntryStatus::Tombstone(cancelled_at) => {
                now.saturating_duration_since(*cancelled_at) < TOMBSTONE_TTL
            }
        });
    }

    // 保持插入顺序，以便时间戳相同时也能确定最早的墓碑。
    fn make_room(&mut self) -> bool {
        if self.entries.len() < MAX_REQUESTS {
            return true;
        }
        let oldest = self
            .entries
            .iter()
            .enumerate()
            .filter_map(|(index, entry)| match &entry.status {
                EntryStatus::Tombstone(cancelled_at) => Some((*cancelled_at, index)),
                EntryStatus::Active(_) => None,
            })
            .min()
            .map(|(_, index)| index);
        if let Some(index) = oldest {
            self.entries.remove(index);
            true
        } else {
            false
        }
    }
}

/// 按窗口和请求标识登记活动请求，或为提前到达的取消保留短期墓碑。
///
/// 活动请求与墓碑合计最多 128 条；满载时仅可回收墓碑。调用方负责
/// 在工作结束或不再启动工作时调用 [`Self::finish`]，包括已取消的请求。
#[derive(Default)]
pub(crate) struct DirectoryRequests {
    state: Mutex<RequestState>,
}

impl DirectoryRequests {
    fn lock(&self) -> MutexGuard<'_, RequestState> {
        // 即使持锁线程异常退出，仍允许其他线程取消和清理已登记请求。
        self.state.lock().unwrap_or_else(|error| error.into_inner())
    }

    fn valid_id(value: &str) -> bool {
        !value.is_empty() && value.len() <= MAX_IDENTIFIER_BYTES
    }

    /// 登记目录请求并返回取消标记；存在同连接墓碑时标记立即为 `true`。
    ///
    /// 返回的标记可使用 `Ordering::Acquire` 读取。登记不会取消其他请求；
    /// 活动请求必须一直保留到调用方完成清理。同窗口内重复使用活动请求
    /// 标识、跨连接使用已登记标识、标识不合法或容量被活动请求占满时
    /// 返回错误。
    pub(crate) fn begin(
        &self,
        owner: &str,
        connection: &str,
        request_id: &str,
    ) -> Result<Arc<AtomicBool>, String> {
        if !Self::valid_id(owner) || !Self::valid_id(connection) || !Self::valid_id(request_id) {
            return Err("目录请求的窗口、连接和请求标识必须为 1 至 256 字节".into());
        }

        let mut state = self.lock();
        state.remove_expired_tombstones(Instant::now());
        let index = state
            .entries
            .iter()
            .position(|entry| entry.owner == owner && entry.request_id == request_id);
        let already_cancelled = match index {
            Some(index) => {
                let entry = &state.entries[index];
                if entry.connection != connection {
                    return Err("目录请求标识已绑定其他连接".into());
                }
                match entry.status {
                    EntryStatus::Active(_) => return Err("目录请求标识正在使用".into()),
                    EntryStatus::Tombstone(_) => true,
                }
            }
            None => {
                if !state.make_room() {
                    return Err("目录请求登记数量已达上限".into());
                }
                false
            }
        };

        let cancellation = Arc::new(AtomicBool::new(already_cancelled));
        let entry = Entry {
            owner: owner.to_owned(),
            connection: connection.to_owned(),
            request_id: request_id.to_owned(),
            status: EntryStatus::Active(Arc::clone(&cancellation)),
        };
        if let Some(index) = index {
            state.entries[index] = entry;
        } else {
            state.entries.push(entry);
        }
        Ok(cancellation)
    }

    /// 取消活动请求，或为尚未登记的请求创建 60 秒墓碑。
    ///
    /// 已成功取消或保留墓碑时返回 `true`；标识不合法、连接不匹配或
    /// 容量全被活动请求占用而无法保留墓碑时返回 `false`。重复取消
    /// 会刷新同连接墓碑的有效期。
    pub(crate) fn cancel(&self, owner: &str, connection: &str, request_id: &str) -> bool {
        if !Self::valid_id(owner) || !Self::valid_id(connection) || !Self::valid_id(request_id) {
            return false;
        }

        let mut state = self.lock();
        let now = Instant::now();
        state.remove_expired_tombstones(now);
        if let Some(index) = state
            .entries
            .iter()
            .position(|entry| entry.owner == owner && entry.request_id == request_id)
        {
            let entry = &mut state.entries[index];
            if entry.connection != connection {
                return false;
            }
            match &mut entry.status {
                EntryStatus::Active(cancellation) => {
                    cancellation.store(true, Ordering::Release);
                    return true;
                }
                EntryStatus::Tombstone(cancelled_at) => *cancelled_at = now,
            }
            // 刷新墓碑的时间和顺序，避免同一时刻的重复取消被当成最旧记录。
            let entry = state.entries.remove(index);
            state.entries.push(entry);
            return true;
        }

        if !state.make_room() {
            return false;
        }
        state.entries.push(Entry {
            owner: owner.to_owned(),
            connection: connection.to_owned(),
            request_id: request_id.to_owned(),
            status: EntryStatus::Tombstone(now),
        });
        true
    }

    /// 仅当标记与登记时返回的是同一个 `Arc` 才释放活动请求。
    ///
    /// 调用方应在 `run_blocking` 完成后以及未启动工作等退出路径调用；
    /// 过期工作或错误窗口的完成通知不会删除新请求或未过期的取消墓碑。
    pub(crate) fn finish(&self, owner: &str, request_id: &str, cancellation: &Arc<AtomicBool>) {
        if !Self::valid_id(owner) || !Self::valid_id(request_id) {
            return;
        }

        let mut state = self.lock();
        state.remove_expired_tombstones(Instant::now());
        if let Some(index) = state.entries.iter().position(|entry| {
            entry.owner == owner
                && entry.request_id == request_id
                && matches!(&entry.status, EntryStatus::Active(current) if Arc::ptr_eq(current, cancellation))
        }) {
            state.entries.remove(index);
        }
    }

    /// 取消符合两个可选条件的活动请求；`None` 表示该条件不限制。
    ///
    /// 此方法不为未知请求创建墓碑，也不会删除尚未过期的现有墓碑。
    pub(crate) fn cancel_matching(&self, owner: Option<&str>, connection: Option<&str>) {
        let mut state = self.lock();
        state.remove_expired_tombstones(Instant::now());
        for entry in &state.entries {
            if owner.is_none_or(|value| value == entry.owner)
                && connection.is_none_or(|value| value == entry.connection)
            {
                if let EntryStatus::Active(cancellation) = &entry.status {
                    cancellation.store(true, Ordering::Release);
                }
            }
        }
    }
}
