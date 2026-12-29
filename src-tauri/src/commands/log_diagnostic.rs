// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! 前端诊断日志桥（审计 30 项 ②-1）与近期脱敏诊断日志读取。
//!
//! TS 侧 `lib/reasoning-replay-debug.ts` 与 `lib/agent/runner.ts` 在每 agent
//! 工具轮次 `invoke("log_diagnostic")`，把 reasoning 回放日志桥接进 Rust 侧
//! 日志文件。用 `log::debug!` 而非 `println!`/`log::info!`：默认 release 构建
//! 的 debug 级被过滤，避免「每个 agent 轮次写一条」的刷屏问题（②-1 防刷屏
//! 要求；排查时打开 debug 级日志即可恢复完整桥接）。

use serde::Serialize;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::SystemTime;
use tauri::Manager;

const DEFAULT_LOG_MAX_LINES: usize = 120;
const MIN_LOG_MAX_LINES: usize = 1;
const MAX_LOG_MAX_LINES: usize = 500;
const MAX_LOG_TAIL_READ_BYTES: u64 = 256 * 1024;
const MAX_LOG_OUTPUT_BYTES: usize = 64 * 1024;

/// 近期诊断日志与崩溃摘要响应（所有文本字段均已完成凭据脱敏）。
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RecentDiagnosticLogsResponse {
    pub app_version: String,
    pub os: String,
    pub arch: String,
    pub recent_panics: Vec<String>,
    pub log_lines: Vec<String>,
}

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

fn truncate_utf8_prefix(input: &str, max_bytes: usize) -> String {
    if input.len() <= max_bytes {
        return input.to_string();
    }
    let mut end = max_bytes;
    while end > 0 && !input.is_char_boundary(end) {
        end -= 1;
    }
    input[..end].to_string()
}

fn find_most_recent_log_file(log_dir: &Path) -> Option<PathBuf> {
    let entries = std::fs::read_dir(log_dir).ok()?;
    let mut newest: Option<(SystemTime, PathBuf)> = None;
    for entry in entries.flatten() {
        let path = entry.path();
        let is_log = path
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("log"));
        if !is_log {
            continue;
        }
        let Ok(meta) = std::fs::symlink_metadata(&path) else {
            continue;
        };
        if !meta.file_type().is_file() {
            continue;
        }
        let modified = meta.modified().unwrap_or(SystemTime::UNIX_EPOCH);
        let should_replace = match &newest {
            None => true,
            Some((best_time, best_path)) => {
                modified > *best_time || (modified == *best_time && path > *best_path)
            }
        };
        if should_replace {
            newest = Some((modified, path));
        }
    }
    newest.map(|(_, path)| path)
}

fn read_bounded_tail_text(path: &Path) -> Option<String> {
    let mut file = std::fs::File::open(path).ok()?;
    let len = file.metadata().ok()?.len();
    let sought = len > MAX_LOG_TAIL_READ_BYTES;
    if sought {
        let offset = len.saturating_sub(MAX_LOG_TAIL_READ_BYTES);
        file.seek(SeekFrom::Start(offset)).ok()?;
    }
    let mut buf = Vec::new();
    file.take(MAX_LOG_TAIL_READ_BYTES)
        .read_to_end(&mut buf)
        .ok()?;
    let first_nl = sought
        .then(|| buf.iter().position(|&b| b == b'\n'))
        .flatten();
    let slice = match first_nl {
        Some(pos) => &buf[pos + 1..],
        None => buf.as_slice(),
    };
    Some(String::from_utf8_lossy(slice).into_owned())
}

fn cap_output_lines(redacted_lines: Vec<String>, max_bytes: usize) -> Vec<String> {
    let mut kept = Vec::new();
    let mut total_bytes: usize = 0;
    for line in redacted_lines.into_iter().rev() {
        if total_bytes.saturating_add(line.len()) <= max_bytes {
            total_bytes += line.len();
            kept.push(line);
        } else {
            if kept.is_empty() && max_bytes > 0 {
                kept.push(truncate_utf8_prefix(&line, max_bytes));
            }
            break;
        }
    }
    kept.reverse();
    kept
}

/// #200.13: 供 `core_log_plugin_builder().format(...)` 全局落盘日志复用的轻量凭据脱敏入口。
pub(crate) fn redact_sensitive_text(input: &str) -> String {
    super::antigravity_acp::redact_sensitive_text(input)
}

fn read_redacted_log_tail(log_dir: &Path, max_lines: usize) -> Vec<String> {
    if max_lines == 0 {
        return Vec::new();
    }
    let Some(newest_path) = find_most_recent_log_file(log_dir) else {
        return Vec::new();
    };
    let Some(text) = read_bounded_tail_text(&newest_path) else {
        return Vec::new();
    };
    let all_lines: Vec<&str> = text.lines().collect();
    let start = all_lines.len().saturating_sub(max_lines);
    let redacted: Vec<String> = all_lines[start..]
        .iter()
        .map(|line| super::antigravity_acp::redact_sensitive_text(line))
        .collect();
    cap_output_lines(redacted, MAX_LOG_OUTPUT_BYTES)
}

/// 读取应用近期已脱敏诊断日志尾部与进程内 panic 摘要。
#[tauri::command]
pub async fn get_recent_diagnostic_logs<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    max_lines: Option<usize>,
) -> Result<RecentDiagnosticLogsResponse, String> {
    crate::panic_guard::run_guarded_async("get_recent_diagnostic_logs", async move {
        crate::app_lock::require_unlocked_async().await?;
        let limit = max_lines
            .unwrap_or(DEFAULT_LOG_MAX_LINES)
            .clamp(MIN_LOG_MAX_LINES, MAX_LOG_MAX_LINES);
        let log_dir = app.path().app_log_dir().ok();
        crate::panic_guard::run_guarded_blocking("get_recent_diagnostic_logs", move || {
            let log_lines = log_dir
                .as_deref()
                .map(|dir| read_redacted_log_tail(dir, limit))
                .unwrap_or_default();
            Ok(RecentDiagnosticLogsResponse {
                app_version: env!("CARGO_PKG_VERSION").to_string(),
                os: std::env::consts::OS.to_string(),
                arch: std::env::consts::ARCH.to_string(),
                recent_panics: crate::panic_guard::recent_panic_summaries(),
                log_lines,
            })
        })
        .await
    })
    .await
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

    struct TempLogDirGuard(PathBuf);

    impl TempLogDirGuard {
        fn new(label: &str) -> Self {
            let path = std::env::temp_dir()
                .join(format!("niko-log-diag-{label}-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&path).expect("create temp log dir");
            Self(path)
        }
    }

    impl Drop for TempLogDirGuard {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn read_redacted_log_tail_handles_missing_and_empty_dirs() {
        let missing_name = format!("niko-log-diag-missing-{}", uuid::Uuid::new_v4());
        let missing = std::env::temp_dir().join(missing_name);
        assert!(read_redacted_log_tail(&missing, 50).is_empty());

        let dir = TempLogDirGuard::new("empty");
        std::fs::write(dir.0.join("ignore.txt"), "not a log\n").expect("write txt");
        std::fs::create_dir_all(dir.0.join("nested.log")).expect("create dir named .log");
        assert!(read_redacted_log_tail(&dir.0, 50).is_empty());
        assert!(read_redacted_log_tail(&dir.0, 0).is_empty());
    }

    #[test]
    fn read_redacted_log_tail_selects_most_recent_regular_log_file() {
        let dir = TempLogDirGuard::new("recent");
        let older_path = dir.0.join("older.log");
        let newer_path = dir.0.join("newer.log");
        let txt_path = dir.0.join("latest.txt");

        std::fs::write(&older_path, "old-line\n").expect("write older log");
        std::fs::write(&newer_path, "new-line-1\nnew-line-2\n").expect("write newer log");
        std::fs::write(&txt_path, "txt-line\n").expect("write txt");

        let now = SystemTime::now();
        let older_file = std::fs::File::options()
            .write(true)
            .open(&older_path)
            .expect("open older log");
        older_file
            .set_modified(now - std::time::Duration::from_secs(120))
            .expect("set older mtime");

        let newer_file = std::fs::File::options()
            .write(true)
            .open(&newer_path)
            .expect("open newer log");
        newer_file
            .set_modified(now - std::time::Duration::from_secs(10))
            .expect("set newer mtime");

        // Best-effort symlink exclusion check (Windows non-admin may deny symlink privilege).
        let link_path = dir.0.join("zz-link.log");
        #[cfg(unix)]
        let _ = std::os::unix::fs::symlink(&older_path, &link_path);
        #[cfg(windows)]
        let _ = std::os::windows::fs::symlink_file(&older_path, &link_path);

        let lines = read_redacted_log_tail(&dir.0, 10);
        assert_eq!(
            lines,
            vec!["new-line-1".to_string(), "new-line-2".to_string()]
        );
    }

    #[test]
    fn read_redacted_log_tail_bounds_lines_and_redacts_secrets() {
        let dir = TempLogDirGuard::new("redact");
        let log_path = dir.0.join("app.log");
        let content = [
            "line-1 plain",
            "line-2 plain",
            "line-3 plain",
            "line-4 Authorization: Bearer super-secret-bearer-token",
            "line-5 leaked key sk-ant-1234567890abcdef in trace",
        ]
        .join("\n");
        std::fs::write(&log_path, content).expect("write log");

        let lines = read_redacted_log_tail(&dir.0, 2);
        assert_eq!(lines.len(), 2);
        assert!(lines[0].contains("line-4"));
        assert!(!lines[0].contains("super-secret-bearer-token"));
        assert!(lines[0].contains("[REDACTED]"));
        assert!(lines[1].contains("line-5"));
        assert!(!lines[1].contains("sk-ant-1234567890abcdef"));
        assert!(lines[1].contains("[REDACTED]"));
    }

    #[test]
    fn read_redacted_log_tail_caps_output_to_64kib_and_reads_bounded_tail() {
        let dir = TempLogDirGuard::new("cap");
        let log_path = dir.0.join("giant.log");
        let mut content = String::with_capacity(320 * 1024);
        let payload = "x".repeat(1000);
        for i in 0..320 {
            content.push_str(&format!("entry-{i:04}-{payload}\n"));
        }
        std::fs::write(&log_path, &content).expect("write giant log");

        let lines = read_redacted_log_tail(&dir.0, 500);
        let total_bytes: usize = lines.iter().map(String::len).sum();
        assert!(!lines.is_empty());
        assert!(total_bytes <= MAX_LOG_OUTPUT_BYTES, "bytes={total_bytes}");
        assert!(
            lines.last().is_some_and(|l| l.starts_with("entry-0319-")),
            "must preserve newest tail line"
        );

        // Single oversized line (>64 KiB) is UTF-8 safely truncated to <= 64 KiB.
        let huge_dir = TempLogDirGuard::new("single-huge");
        let huge_line = "中".repeat(30_000); // 90,000 bytes
        std::fs::write(huge_dir.0.join("single.log"), &huge_line).expect("write single huge");
        let huge_out = read_redacted_log_tail(&huge_dir.0, 10);
        assert_eq!(huge_out.len(), 1);
        assert!(huge_out[0].len() <= MAX_LOG_OUTPUT_BYTES);
    }

    #[test]
    fn get_recent_diagnostic_logs_rejects_when_locked_and_succeeds_when_unlocked() {
        let _serial = crate::tauri_test_harness::global_test_serial();
        let (app, _win) = crate::tauri_test_harness::build_mock_app(|b| b);
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("build current-thread runtime");
        let handle = app.handle().clone();
        rt.block_on(async move {
            let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
            let locked_err = get_recent_diagnostic_logs(handle.clone(), Some(50))
                .await
                .expect_err("locked app must reject get_recent_diagnostic_logs");
            assert!(locked_err.contains("[app_lock]"), "got: {locked_err}");

            crate::app_lock::__set_unlocked_for_test(true);
            let resp = get_recent_diagnostic_logs(handle.clone(), Some(0))
                .await
                .expect("unlocked app should return diagnostics");
            assert_eq!(resp.app_version, env!("CARGO_PKG_VERSION"));
            assert_eq!(resp.os, std::env::consts::OS);
            assert_eq!(resp.arch, std::env::consts::ARCH);
            assert!(resp.log_lines.len() <= MIN_LOG_MAX_LINES);
        });
    }
}

#[cfg(test)]
#[path = "log_diagnostic_w3c7_tests.rs"]
mod w3c7_tests;
