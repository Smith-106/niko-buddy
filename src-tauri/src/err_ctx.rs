//! 零闭包错误上下文与 Poison-safe 锁恢复辅助工具。
//!
//! 用于收敛高频机械化的 `.map_err(|e| format!(...))`、`.ok_or_else(|| ...)`
//! 与 `.lock().unwrap_or_else(|e| e.into_inner())` 闭包，减少冗余 LLVM 函数
//! 实例并保持原有错误文本完全一致。

use std::fmt::Display;
use std::path::Path;
use std::sync::{Mutex, MutexGuard, RwLock, RwLockReadGuard, RwLockWriteGuard};

/// 为 `Result<T, E: Display>` 提供零闭包字符串错误上下文扩展方法。
pub(crate) trait ResultCtxExt<T> {
    /// 映射为 `format!("{prefix}: {e}")`。
    fn ctx(self, prefix: &str) -> Result<T, String>;
    /// 映射为 `format!("{prefix}: {e}")`（支持动态 `format_args!` 零闭包前缀）。
    fn ctx_fmt(self, prefix: std::fmt::Arguments<'_>) -> Result<T, String>;
    /// 映射为 `format!("{prefix}{sep}{e}")`（用于中文 `：` 或自定义分隔符）。
    fn ctx_sep(self, prefix: &str, sep: &str) -> Result<T, String>;
    /// 映射为 `format!("{prefix}{sep}{e}")`（支持动态 `format_args!` 零闭包前缀）。
    fn ctx_sep_fmt(self, prefix: std::fmt::Arguments<'_>, sep: &str) -> Result<T, String>;
    /// 映射为 `format!("{prefix} {}: {e}", path.display())`。
    fn ctx_path(self, prefix: &str, path: &Path) -> Result<T, String>;
    /// 映射为 `format!("{prefix} '{item}': {e}")`。
    fn ctx_quoted(self, prefix: &str, item: &str) -> Result<T, String>;
    /// 映射为 `format!("{prefix} '{}': {e}", path.display())`。
    fn ctx_quoted_path(self, prefix: &str, path: &Path) -> Result<T, String>;
    /// 映射为 `e.to_string()`。
    fn ctx_str(self) -> Result<T, String>;
}

impl<T, E: Display> ResultCtxExt<T> for Result<T, E> {
    #[inline]
    fn ctx(self, prefix: &str) -> Result<T, String> {
        match self {
            Ok(v) => Ok(v),
            Err(e) => Err(format!("{prefix}: {e}")),
        }
    }

    #[inline]
    fn ctx_fmt(self, prefix: std::fmt::Arguments<'_>) -> Result<T, String> {
        match self {
            Ok(v) => Ok(v),
            Err(e) => Err(format!("{prefix}: {e}")),
        }
    }

    #[inline]
    fn ctx_sep(self, prefix: &str, sep: &str) -> Result<T, String> {
        match self {
            Ok(v) => Ok(v),
            Err(e) => Err(format!("{prefix}{sep}{e}")),
        }
    }

    #[inline]
    fn ctx_sep_fmt(self, prefix: std::fmt::Arguments<'_>, sep: &str) -> Result<T, String> {
        match self {
            Ok(v) => Ok(v),
            Err(e) => Err(format!("{prefix}{sep}{e}")),
        }
    }

    #[inline]
    fn ctx_path(self, prefix: &str, path: &Path) -> Result<T, String> {
        match self {
            Ok(v) => Ok(v),
            Err(e) => Err(format!("{prefix} {}: {e}", path.display())),
        }
    }

    #[inline]
    fn ctx_quoted(self, prefix: &str, item: &str) -> Result<T, String> {
        match self {
            Ok(v) => Ok(v),
            Err(e) => Err(format!("{prefix} '{item}': {e}")),
        }
    }

    #[inline]
    fn ctx_quoted_path(self, prefix: &str, path: &Path) -> Result<T, String> {
        match self {
            Ok(v) => Ok(v),
            Err(e) => Err(format!("{prefix} '{}': {e}", path.display())),
        }
    }

    #[inline]
    fn ctx_str(self) -> Result<T, String> {
        match self {
            Ok(v) => Ok(v),
            Err(e) => Err(e.to_string()),
        }
    }
}

/// 为 `Option<T>` 提供零闭包字符串错误转换。
pub(crate) trait OptionCtxExt<T> {
    /// 将 `None` 转换为 `Err(msg.to_string())`。
    fn ok_or_msg(self, msg: &str) -> Result<T, String>;
    /// 将 `None` 转换为 `Err(msg.to_string())`（支持动态 `format_args!` 零闭包消息）。
    fn ok_or_fmt(self, msg: std::fmt::Arguments<'_>) -> Result<T, String>;
}

impl<T> OptionCtxExt<T> for Option<T> {
    #[inline]
    fn ok_or_msg(self, msg: &str) -> Result<T, String> {
        match self {
            Some(v) => Ok(v),
            None => Err(msg.to_string()),
        }
    }

    #[inline]
    fn ok_or_fmt(self, msg: std::fmt::Arguments<'_>) -> Result<T, String> {
        match self {
            Some(v) => Ok(v),
            None => Err(msg.to_string()),
        }
    }
}

/// Poison-safe 获取 `Mutex` 锁。
#[inline]
pub(crate) fn lock_recover<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    match mutex.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    }
}

/// Poison-safe 获取 `RwLock` 读锁。
#[inline]
pub(crate) fn rwlock_read_recover<T>(lock: &RwLock<T>) -> RwLockReadGuard<'_, T> {
    match lock.read() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    }
}

/// Poison-safe 获取 `RwLock` 写锁。
#[inline]
pub(crate) fn rwlock_write_recover<T>(lock: &RwLock<T>) -> RwLockWriteGuard<'_, T> {
    match lock.write() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    }
}

#[cfg(test)]
#[path = "err_ctx_tests.rs"]
mod tests;
