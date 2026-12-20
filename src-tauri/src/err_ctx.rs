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
    /// 映射为 `format!("{prefix}{sep}{e}")`（用于中文 `：` 或自定义分隔符）。
    fn ctx_sep(self, prefix: &str, sep: &str) -> Result<T, String>;
    /// 映射为 `format!("{prefix} {}: {e}", path.display())`。
    fn ctx_path(self, prefix: &str, path: &Path) -> Result<T, String>;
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
    fn ctx_sep(self, prefix: &str, sep: &str) -> Result<T, String> {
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
}

impl<T> OptionCtxExt<T> for Option<T> {
    #[inline]
    fn ok_or_msg(self, msg: &str) -> Result<T, String> {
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
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::sync::Arc;

    #[test]
    fn result_ctx_ext_preserves_ok_and_formats_errors() {
        let ok: Result<i32, &str> = Ok(42);
        assert_eq!(ok.ctx("prefix"), Ok(42));
        let ok: Result<i32, &str> = Ok(42);
        assert_eq!(ok.ctx_sep("prefix", "："), Ok(42));
        let path = PathBuf::from("demo.txt");
        let ok: Result<i32, &str> = Ok(42);
        assert_eq!(ok.ctx_path("read", &path), Ok(42));
        let ok: Result<i32, &str> = Ok(42);
        assert_eq!(ok.ctx_str(), Ok(42));

        let err: Result<i32, &str> = Err("boom");
        assert_eq!(err.ctx("op failed"), Err("op failed: boom".to_string()));
        let err: Result<i32, &str> = Err("boom");
        assert_eq!(
            err.ctx_sep("操作失败", "："),
            Err("操作失败：boom".to_string())
        );
        let err: Result<i32, &str> = Err("boom");
        assert_eq!(
            err.ctx_path("open", &path),
            Err("open demo.txt: boom".to_string())
        );
        let err: Result<i32, &str> = Err("boom");
        assert_eq!(err.ctx_str(), Err("boom".to_string()));
    }

    #[test]
    fn option_ctx_ext_handles_some_and_none() {
        assert_eq!(Some(7).ok_or_msg("missing"), Ok(7));
        let none: Option<i32> = None;
        assert_eq!(none.ok_or_msg("missing"), Err("missing".to_string()));
    }

    #[test]
    fn lock_helpers_cover_unpoisoned_and_poisoned_states() {
        let mutex = Arc::new(Mutex::new(10));
        assert_eq!(*lock_recover(&mutex), 10);
        let m_clone = Arc::clone(&mutex);
        let _ = std::panic::catch_unwind(move || {
            let mut g = lock_recover(&m_clone);
            *g = 20;
            panic!("poison mutex");
        });
        assert_eq!(*lock_recover(&mutex), 20);

        let rw = Arc::new(RwLock::new(30));
        assert_eq!(*rwlock_read_recover(&rw), 30);
        *rwlock_write_recover(&rw) = 31;
        assert_eq!(*rwlock_read_recover(&rw), 31);
        let rw_clone = Arc::clone(&rw);
        let _ = std::panic::catch_unwind(move || {
            let mut g = rwlock_write_recover(&rw_clone);
            *g = 40;
            panic!("poison rwlock");
        });
        assert_eq!(*rwlock_read_recover(&rw), 40);
        *rwlock_write_recover(&rw) = 41;
        assert_eq!(*rwlock_read_recover(&rw), 41);
    }
}
