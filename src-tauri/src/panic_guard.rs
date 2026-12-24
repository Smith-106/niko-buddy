//! Panic-to-error boundary for Tauri commands.
//!
//! Third-party parsers (pdf-extract / lopdf, calamine, …) are
//! known to panic on malformed input instead of returning Err. Under
//! `panic = "abort"` that kills the whole app; even with `panic =
//! "unwind"`, letting a panic propagate through the `extern "C"` Tauri
//! command boundary is UB. These helpers catch panics at the command
//! boundary and convert them into a Tauri Err the frontend can display.

use std::any::Any;
use std::backtrace::Backtrace;
use std::collections::VecDeque;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::{Mutex, Once, OnceLock};

const MAX_RECENT_PANICS: usize = 32;
const MAX_BACKTRACE_BYTES: usize = 4096;

static PANIC_HOOK_ONCE: Once = Once::new();
static RECENT_PANICS: OnceLock<Mutex<VecDeque<String>>> = OnceLock::new();

fn recent_panics_store() -> &'static Mutex<VecDeque<String>> {
    RECENT_PANICS.get_or_init(|| Mutex::new(VecDeque::with_capacity(MAX_RECENT_PANICS)))
}

fn truncate_utf8_bytes(input: &str, max_bytes: usize) -> String {
    if input.len() <= max_bytes {
        return input.to_string();
    }
    let mut end = max_bytes;
    while end > 0 && !input.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}...(truncated)", &input[..end])
}

fn record_panic_summary(summary: String) {
    let mut guard = crate::err_ctx::lock_recover(recent_panics_store());
    if guard.len() >= MAX_RECENT_PANICS {
        guard.pop_front();
    }
    guard.push_back(summary);
}

/// Returns recent panic summaries recorded by the global panic hook or command guards.
pub fn recent_panic_summaries() -> Vec<String> {
    let guard = crate::err_ctx::lock_recover(recent_panics_store());
    guard.iter().cloned().collect()
}

fn extract_panic_payload(payload: &(dyn Any + Send)) -> String {
    if let Some(s) = payload.downcast_ref::<String>() {
        s.clone()
    } else if let Some(s) = payload.downcast_ref::<&str>() {
        (*s).to_string()
    } else {
        "(non-string panic payload)".to_string()
    }
}

fn format_panic_location(location: Option<&std::panic::Location<'_>>) -> String {
    location
        .map(|loc| format!("{}:{}:{}", loc.file(), loc.line(), loc.column()))
        .unwrap_or_else(|| "<unknown>".to_string())
}

/// Installs an idempotent global panic hook that logs redacted panic details +
/// bounded backtrace via `log::error!` and chains the previous panic hook.
pub fn install_global_panic_hook() {
    PANIC_HOOK_ONCE.call_once(|| {
        let prev_hook = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            let raw_msg = extract_panic_payload(info.payload());
            let safe_msg = crate::commands::antigravity_acp::redact_sensitive_text(&raw_msg);
            let location = format_panic_location(info.location());
            let bt_raw = Backtrace::force_capture().to_string();
            let bt_safe = crate::commands::antigravity_acp::redact_sensitive_text(&bt_raw);
            let bt_bounded = truncate_utf8_bytes(&bt_safe, MAX_BACKTRACE_BYTES);
            let summary = format!("[panic_hook] panic at {location}: {safe_msg}");
            record_panic_summary(summary.clone());
            log::error!("{summary}\n{bt_bounded}");
            prev_hook(info);
        }));
    });
}

/// Run a synchronous command body, converting any panic into an Err.
pub fn run_guarded<T, F>(label: &str, f: F) -> Result<T, String>
where
    F: FnOnce() -> Result<T, String>,
{
    #[cfg(test)]
    crate::tauri_test_harness::ensure_test_logger();
    match catch_unwind(AssertUnwindSafe(f)) {
        Ok(r) => r,
        Err(payload) => Err(report(label, payload)),
    }
}

/// Run an async command body, converting any panic into an Err.
pub async fn run_guarded_async<T, Fut>(label: &str, fut: Fut) -> Result<T, String>
where
    Fut: std::future::Future<Output = Result<T, String>>,
{
    #[cfg(test)]
    crate::tauri_test_harness::ensure_test_logger();
    use futures::FutureExt;
    match AssertUnwindSafe(fut).catch_unwind().await {
        Ok(r) => r,
        Err(payload) => Err(report(label, payload)),
    }
}

fn format_blocking_join_err(label: &str, err: &dyn std::fmt::Display) -> String {
    format!("Task join error in {label}: {err}")
}

fn map_blocking_join_result<T, E: std::fmt::Display>(
    label: &str,
    res: Result<Result<T, String>, E>,
) -> Result<T, String> {
    match res {
        Ok(r) => r,
        Err(e) => Err(format_blocking_join_err(label, &e)),
    }
}

/// Run a blocking command body on Tauri's blocking pool with panic catching and unified join-error mapping.
pub async fn run_guarded_blocking<T, F>(label: &'static str, f: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    #[cfg(test)]
    crate::tauri_test_harness::ensure_test_logger();
    let res = tauri::async_runtime::spawn_blocking(move || run_guarded(label, f)).await;
    map_blocking_join_result(label, res)
}

/// Run a blocking scope-checked command body on Tauri's blocking pool (or inline during
/// unit tests when thread-local `fs_scope` overrides are active).
pub(crate) async fn run_scope_guarded_blocking<T, F>(label: &'static str, f: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    #[cfg(test)]
    if crate::fs_scope::has_test_scope_override() {
        let _ = label;
        return f();
    }
    run_guarded_blocking(label, f).await
}

fn report(label: &str, payload: Box<dyn Any + Send>) -> String {
    let raw_msg = extract_panic_payload(payload.as_ref());
    let msg = crate::commands::antigravity_acp::redact_sensitive_text(&raw_msg);
    let summary = format!("[panic_guard] command '{label}' panicked: {msg}");
    record_panic_summary(summary.clone());
    log::error!("{summary}");
    format!("Internal error in {label}: {msg}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sync_catches_string_panic() {
        let result: Result<(), String> = run_guarded("test", || panic!("boom from String"));
        let err = result.expect_err("panic should produce Err");
        assert!(err.contains("boom from String"), "got: {err}");
        assert!(err.starts_with("Internal error in test"), "got: {err}");
    }

    #[test]
    fn sync_catches_panic_with_non_string_payload() {
        let result: Result<(), String> = run_guarded("test", || std::panic::panic_any(42_u32));
        let err = result.expect_err("panic should produce Err");
        assert!(err.contains("non-string panic payload"), "got: {err}");
    }

    #[test]
    fn sync_passes_through_err() {
        let result: Result<i32, String> = run_guarded("test", || Err("regular error".to_string()));
        assert_eq!(result.unwrap_err(), "regular error");
    }

    #[test]
    fn sync_passes_through_ok() {
        let result = run_guarded("test", || Ok::<_, String>(7));
        assert_eq!(result.unwrap(), 7);
    }

    #[tokio::test]
    async fn async_catches_panic() {
        let result: Result<(), String> = run_guarded_async("test", async {
            panic!("async boom");
        })
        .await;
        let err = result.expect_err("panic should produce Err");
        assert!(err.contains("async boom"), "got: {err}");
    }

    #[tokio::test]
    async fn async_catches_panic_after_await_point() {
        let result: Result<(), String> = run_guarded_async("test", async {
            tokio::task::yield_now().await;
            panic!("post-await boom");
        })
        .await;
        let err = result.expect_err("panic should produce Err");
        assert!(err.contains("post-await boom"), "got: {err}");
    }

    #[test]
    fn report_redacts_secrets_and_records_ring_buffer() {
        let result: Result<(), String> = run_guarded("secret_cmd", || {
            panic!(
                "failed with Authorization: Bearer super-secret-jwt and sk-ant-1234567890abcdef"
            );
        });
        let err = result.expect_err("panic should produce Err");
        assert!(!err.contains("super-secret-jwt"), "token leaked: {err}");
        assert!(
            !err.contains("sk-ant-1234567890abcdef"),
            "api key leaked: {err}"
        );
        let summaries = recent_panic_summaries();
        assert!(summaries
            .iter()
            .any(|s| s.contains("secret_cmd") && !s.contains("super-secret-jwt")));
    }

    #[test]
    fn ring_buffer_is_bounded_to_max_recent_panics() {
        for i in 0..(MAX_RECENT_PANICS + 10) {
            record_panic_summary(format!("synthetic panic #{i}"));
        }
        let summaries = recent_panic_summaries();
        assert!(summaries.len() <= MAX_RECENT_PANICS);
        assert!(summaries
            .last()
            .is_some_and(|s| s.contains("synthetic panic")));
    }

    #[test]
    fn truncate_utf8_respects_char_boundaries() {
        let s = "中文边界测试abcdef";
        let truncated = truncate_utf8_bytes(s, 7);
        assert!(truncated.ends_with("...(truncated)"));
        assert!(truncated.starts_with("中文"));
    }

    #[test]
    fn install_global_panic_hook_is_idempotent_and_captures_redacted_panics() {
        install_global_panic_hook();
        install_global_panic_hook();
        let _ = catch_unwind(AssertUnwindSafe(|| {
            panic!("hook-captured sk-proj-9876543210abcdef");
        }));
        let summaries = recent_panic_summaries();
        assert!(summaries.iter().any(|s| s.contains("[panic_hook]")
            && s.contains("hook-captured")
            && !s.contains("sk-proj-9876543210abcdef")));
    }

    #[test]
    fn force_capture_backtrace_is_active_and_hook_redacts_secrets() {
        let bt = Backtrace::force_capture();
        assert_ne!(bt.status(), std::backtrace::BacktraceStatus::Disabled);
        let bt_text = bt.to_string();
        assert!(
            !bt_text.trim().is_empty(),
            "forced backtrace must not be empty"
        );
        let bounded = truncate_utf8_bytes(
            &crate::commands::antigravity_acp::redact_sensitive_text(&bt_text),
            MAX_BACKTRACE_BYTES,
        );
        assert!(bounded.len() <= MAX_BACKTRACE_BYTES + "...(truncated)".len());

        install_global_panic_hook();
        let _ = catch_unwind(AssertUnwindSafe(|| {
            panic!("forced-hook Bearer secret-tok-xyz sk-ant-abcdef1234567890");
        }));
        let summaries = recent_panic_summaries();
        assert!(summaries.iter().any(|s| {
            s.contains("[panic_hook]")
                && s.contains("forced-hook")
                && !s.contains("secret-tok-xyz")
                && !s.contains("sk-ant-abcdef1234567890")
        }));
    }

    #[tokio::test]
    async fn blocking_handles_ok_err_and_panic_with_redaction() {
        assert_eq!(run_guarded_blocking("blk_ok", || Ok(11)).await, Ok(11));
        assert_eq!(
            run_guarded_blocking::<i32, _>("blk_err", || Err("bad".to_string())).await,
            Err("bad".to_string())
        );
        let err = run_guarded_blocking::<(), _>("blk_panic", || {
            panic!("boom with sk-proj-1234567890abcdef");
        })
        .await
        .expect_err("blocking panic must become Err");
        assert!(err.contains("Internal error in blk_panic"), "got: {err}");
        assert!(
            !err.contains("sk-proj-1234567890abcdef"),
            "secret leaked: {err}"
        );
    }

    #[tokio::test]
    async fn map_blocking_join_result_handles_aborted_task() {
        let handle = tokio::spawn(std::future::pending::<Result<i32, String>>());
        handle.abort();
        let join_res = handle.await;
        let err = map_blocking_join_result("aborted_cmd", join_res)
            .expect_err("aborted task should map to Err");
        assert!(err.contains("Task join error in aborted_cmd"), "got: {err}");
    }
}

#[cfg(test)]
#[path = "panic_guard_w3c5_tests.rs"]
mod w3c5_tests;
