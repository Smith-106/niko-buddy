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

fn parse_log_level(level: Option<&str>) -> log::Level {
    let Some(raw) = level.map(str::trim) else {
        return log::Level::Debug;
    };
    if raw.eq_ignore_ascii_case("error") {
        log::Level::Error
    } else if raw.eq_ignore_ascii_case("warn") || raw.eq_ignore_ascii_case("warning") {
        log::Level::Warn
    } else if raw.eq_ignore_ascii_case("info") {
        log::Level::Info
    } else {
        log::Level::Debug
    }
}

async fn log_diagnostic_with_filter<F>(message: String, level: Option<String>, is_level_enabled: F)
where
    F: FnOnce(log::Level) -> bool,
{
    let parsed_level = parse_log_level(level.as_deref());
    if !is_level_enabled(parsed_level) {
        return;
    }
    let _ = crate::panic_guard::run_guarded_async("log_diagnostic", async move {
        if crate::app_lock::require_unlocked_async().await.is_err() {
            return Ok(());
        }
        let _ = tokio::task::spawn_blocking(move || {
            let _ = crate::panic_guard::run_guarded("log_diagnostic", || {
                let safe = super::antigravity_acp::redact_sensitive_text(&message);
                match parsed_level {
                    log::Level::Error => log::error!("[diagnostic] {safe}"),
                    log::Level::Warn => log::warn!("[diagnostic] {safe}"),
                    log::Level::Info => log::info!("[diagnostic] {safe}"),
                    log::Level::Debug | log::Level::Trace => log::debug!("[diagnostic] {safe}"),
                }
                #[cfg(test)]
                TEST_LOGGED_COUNT.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                Ok(())
            });
        })
        .await;
        Ok(())
    })
    .await;
}

/// 桥接前端诊断消息到 tauri-plugin-log。
/// 默认 `debug` 级防刷屏；前端严重告警/错误可显式传 `level: Some("warn" | "error" | "info")` 落盘。
#[tauri::command]
pub async fn log_diagnostic(message: String, level: Option<String>) {
    let _ = crate::panic_guard::run_guarded_async("log_diagnostic", async move {
        log_diagnostic_with_filter(message, level, |lvl| {
            #[cfg(not(test))]
            {
                log::log_enabled!(lvl)
            }
            #[cfg(test)]
            {
                let _ = lvl;
                true
            }
        })
        .await;
        Ok(())
    })
    .await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::Ordering;

    #[tokio::test]
    async fn log_diagnostic_noops_when_app_locked_and_logs_when_unlocked() {
        let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
        let before = TEST_LOGGED_COUNT.load(Ordering::SeqCst);
        log_diagnostic("locked message".into(), None).await;
        assert_eq!(TEST_LOGGED_COUNT.load(Ordering::SeqCst), before);

        crate::app_lock::__set_unlocked_for_test(true);
        log_diagnostic("unlocked message".into(), None).await;
        log_diagnostic("warn message".into(), Some("warn".into())).await;
        log_diagnostic("error message".into(), Some("error".into())).await;
        assert_eq!(TEST_LOGGED_COUNT.load(Ordering::SeqCst), before + 3);
    }

    #[tokio::test]
    async fn log_diagnostic_short_circuits_when_level_disabled() {
        let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
        crate::app_lock::__set_unlocked_for_test(true);
        let before = TEST_LOGGED_COUNT.load(Ordering::SeqCst);

        // release 下默认过滤 debug，应在脱敏与 spawn_blocking 之前直接短路跳过。
        log_diagnostic_with_filter("noisy debug".into(), None, |lvl| lvl <= log::Level::Info).await;
        assert_eq!(TEST_LOGGED_COUNT.load(Ordering::SeqCst), before);

        log_diagnostic_with_filter("important warn".into(), Some("warn".into()), |lvl| {
            lvl <= log::Level::Info
        })
        .await;
        assert_eq!(TEST_LOGGED_COUNT.load(Ordering::SeqCst), before + 1);
    }
}

#[cfg(test)]
#[path = "log_diagnostic_w3c7_tests.rs"]
mod w3c7_tests;
