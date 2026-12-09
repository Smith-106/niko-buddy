// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! 前端诊断日志桥（审计 30 项 ②-1）。
//!
//! TS 侧 `lib/reasoning-replay-debug.ts` 与 `lib/agent/runner.ts` 在每 agent
//! 工具轮次 `invoke("log_diagnostic")`，把 reasoning 回放日志桥接进 Rust 侧
//! 日志文件。用 `log::debug!` 而非 `println!`/`log::info!`：默认 release 构建
//! 的 debug 级被过滤，避免「每个 agent 轮次写一条」的刷屏问题（②-1 防刷屏
//! 要求；排查时打开 debug 级日志即可恢复完整桥接）。

#[cfg(test)]
static TEST_LOGGED_COUNT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

/// 桥接前端诊断消息到 tauri-plugin-log。
/// 默认 `debug` 级防刷屏；前端严重告警/错误可显式传 `level: Some("warn" | "error" | "info")` 落盘。
#[tauri::command]
pub fn log_diagnostic(message: String, level: Option<String>) {
    let _ = crate::panic_guard::run_guarded("log_diagnostic", || {
        if crate::app_lock::require_unlocked().is_err() {
            return Ok(());
        }
        let safe = super::antigravity_acp::redact_sensitive_text(&message);
        match level
            .as_deref()
            .map(str::trim)
            .map(str::to_ascii_lowercase)
            .as_deref()
        {
            Some("error") => log::error!("[diagnostic] {safe}"),
            Some("warn") | Some("warning") => log::warn!("[diagnostic] {safe}"),
            Some("info") => log::info!("[diagnostic] {safe}"),
            _ => log::debug!("[diagnostic] {safe}"),
        }
        #[cfg(test)]
        TEST_LOGGED_COUNT.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        Ok(())
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::Ordering;

    #[test]
    fn log_diagnostic_noops_when_app_locked_and_logs_when_unlocked() {
        let _locked = crate::app_lock::TestLockedAppGuard::locked_sync();
        let before = TEST_LOGGED_COUNT.load(Ordering::SeqCst);
        log_diagnostic("locked message".into(), None);
        assert_eq!(TEST_LOGGED_COUNT.load(Ordering::SeqCst), before);

        crate::app_lock::__set_unlocked_for_test(true);
        log_diagnostic("unlocked message".into(), None);
        log_diagnostic("warn message".into(), Some("warn".into()));
        log_diagnostic("error message".into(), Some("error".into()));
        assert_eq!(TEST_LOGGED_COUNT.load(Ordering::SeqCst), before + 3);
    }
}
