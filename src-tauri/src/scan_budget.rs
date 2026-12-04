//! 单任务目录扫描的累计内存、工作量和时间预算。

use std::path::Path;
use std::time::{Duration, Instant};

const MAX_ENTRIES: usize = 100_000;
const MAX_PATH_BYTES: usize = 32 * 1024 * 1024;
const MAX_DEPTH: usize = 128;
const DEFAULT_TIMEOUT: Duration = Duration::from_secs(120);

/// 枚举条目之前检查，多个目录/工作者必须共享同一实例。
pub(crate) struct ScanBudget {
    started: Instant,
    entries: usize,
    path_bytes: usize,
    max_entries: usize,
    max_path_bytes: usize,
    max_depth: usize,
    timeout: Option<Duration>,
}

impl Default for ScanBudget {
    fn default() -> Self {
        Self::with_limits(
            MAX_ENTRIES,
            MAX_PATH_BYTES,
            MAX_DEPTH,
            Some(DEFAULT_TIMEOUT),
        )
    }
}

impl ScanBudget {
    /// 文件传输仅限制扫描资源，不对持续有进展的任务施加累计时限。
    pub(crate) fn for_transfer() -> Self {
        Self::with_limits(MAX_ENTRIES, MAX_PATH_BYTES, MAX_DEPTH, None)
    }

    fn with_limits(
        max_entries: usize,
        max_path_bytes: usize,
        max_depth: usize,
        timeout: Option<Duration>,
    ) -> Self {
        Self {
            started: Instant::now(),
            entries: 0,
            path_bytes: 0,
            max_entries,
            max_path_bytes,
            max_depth,
            timeout,
        }
    }

    pub(crate) fn check(&self) -> Result<(), String> {
        if self
            .timeout
            .is_some_and(|timeout| self.started.elapsed() >= timeout)
        {
            return Err("目录扫描超过120秒总时限，请缩小操作范围".to_string());
        }
        Ok(())
    }

    pub(crate) fn entries(&self) -> usize {
        self.entries
    }

    pub(crate) fn record(&mut self, path: &Path) -> Result<(), String> {
        self.check()?;
        let bytes = path.as_os_str().as_encoded_bytes().len();
        if self.entries >= self.max_entries
            || bytes > self.max_path_bytes.saturating_sub(self.path_bytes)
            || path.components().count() > self.max_depth
        {
            return Err("目录扫描超过条目、路径内存或深度预算，请缩小操作范围".to_string());
        }
        self.entries += 1;
        self.path_bytes += bytes;
        Ok(())
    }
}
