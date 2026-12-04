//! 远程终端的尺寸、输入顺序和输出背压状态；不负责线程同步或 IPC。

use std::collections::VecDeque;

/// 未确认输出达到此字节数时暂停读取。
pub const OUTPUT_HIGH_WATERMARK: usize = 256 * 1024;
/// 暂停后，未确认输出降至此字节数或以下时恢复读取。
pub const OUTPUT_LOW_WATERMARK: usize = 64 * 1024;

/// 将终端尺寸限制到 PTY 支持的范围；零值使用默认尺寸。
pub fn normalize_dimensions(columns: u32, rows: u32) -> (u32, u32) {
    let columns = if columns == 0 { 100 } else { columns.min(4096) };
    let rows = if rows == 0 { 30 } else { rows.min(2048) };
    (columns, rows)
}

/// 解码一次输出，替换确定无效的字节，最多保留三个尚不完整的 UTF-8 尾字节。
///
/// ANSI 字节保持原序；流结束时由调用方将残留尾字节按有损 UTF-8 输出。
pub fn decode_output(pending: &mut Vec<u8>, bytes: &[u8]) -> String {
    pending.extend_from_slice(bytes);
    let mut text = String::with_capacity(pending.len());
    let mut consumed = 0;
    while consumed < pending.len() {
        match std::str::from_utf8(&pending[consumed..]) {
            Ok(valid) => {
                text.push_str(valid);
                consumed = pending.len();
            }
            Err(error) => {
                let end = consumed + error.valid_up_to();
                text.push_str(&String::from_utf8_lossy(&pending[consumed..end]));
                consumed = end;
                if let Some(invalid_length) = error.error_len() {
                    text.push('\u{fffd}');
                    consumed += invalid_length;
                } else {
                    break;
                }
            }
        }
    }
    pending.drain(..consumed);
    text
}

/// libssh2 的尺寸控制请求在 EAGAIN 后必须使用原参数继续完成。
#[derive(Default)]
pub struct PendingResize {
    pending: Option<(u32, u32)>,
}

impl PendingResize {
    pub fn next(&mut self, requested: (u32, u32)) -> (u32, u32) {
        *self.pending.get_or_insert(requested)
    }

    pub fn complete(&mut self) {
        self.pending = None;
    }
}

/// 单个终端的累计输出确认状态。
///
/// 调用方需使用同一把锁保护本状态及条件变量；ACK 和取消后通知等待的读取线程。
#[derive(Default)]
pub struct OutputFlow {
    pending: VecDeque<(u64, usize)>,
    outstanding_bytes: usize,
    last_sent: u64,
    paused: bool,
    cancelled: bool,
}

impl OutputFlow {
    /// 为一次发送分配从 1 开始的序号并记录未确认的 UTF-8 字节数。
    ///
    /// 取消或计数溢出时返回 `None`，且不修改状态。退出和错误包可使用零字节。
    pub fn record_sent(&mut self, bytes: usize) -> Option<u64> {
        if self.cancelled {
            return None;
        }
        let sequence = self.last_sent.checked_add(1)?;
        let outstanding = self.outstanding_bytes.checked_add(bytes)?;
        self.last_sent = sequence;
        self.outstanding_bytes = outstanding;
        self.pending.push_back((sequence, bytes));
        if outstanding >= OUTPUT_HIGH_WATERMARK {
            self.paused = true;
        }
        Some(sequence)
    }

    /// 确认不大于最后发送序号的所有输出；旧 ACK 与重复 ACK 保持幂等。
    ///
    /// 返回 `false` 表示 ACK 超过已发送范围，状态不会发生变化。
    pub fn acknowledge(&mut self, sequence: u64) -> bool {
        if sequence > self.last_sent {
            return false;
        }
        while self
            .pending
            .front()
            .is_some_and(|(sent, _)| *sent <= sequence)
        {
            if let Some((_, bytes)) = self.pending.pop_front() {
                self.outstanding_bytes -= bytes;
            }
        }
        if self.outstanding_bytes <= OUTPUT_LOW_WATERMARK {
            self.paused = false;
        }
        true
    }

    /// 是否应在下一次读取前等待；取消后返回 `false` 以允许线程退出。
    pub fn should_wait(&self) -> bool {
        self.paused && !self.cancelled
    }

    /// 取消读取；调用方还需通知条件变量，唤醒已等待的线程。
    pub fn cancel(&mut self) {
        self.cancelled = true;
        self.paused = false;
    }

    /// 当前终端读取是否已取消。
    pub fn is_cancelled(&self) -> bool {
        self.cancelled
    }
}

/// 验证单个终端输入命令的连续序号；调用方需在写入过程使用同一把锁。
#[derive(Default)]
pub struct InputSequence {
    last_accepted: u64,
}

impl InputSequence {
    /// 仅接受从 1 开始严格连续的序号，错误序号不会改变当前状态。
    pub fn accept(&mut self, sequence: u64) -> bool {
        if self.last_accepted.checked_add(1) != Some(sequence) {
            return false;
        }
        self.last_accepted = sequence;
        true
    }
}
