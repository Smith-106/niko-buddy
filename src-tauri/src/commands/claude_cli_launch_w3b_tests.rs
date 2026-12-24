// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::tauri_test_harness::global_test_serial;

struct EnvRestoreGuard {
    key: &'static str,
    prev: Option<std::ffi::OsString>,
}

impl EnvRestoreGuard {
    fn new(key: &'static str) -> Self {
        Self {
            key,
            prev: std::env::var_os(key),
        }
    }
}

impl Drop for EnvRestoreGuard {
    fn drop(&mut self) {
        match &self.prev {
            Some(v) => std::env::set_var(self.key, v),
            None => std::env::remove_var(self.key),
        }
    }
}

#[test]
fn resolve_startup_output_timeout_secs_handles_env_variants() {
    let _serial = global_test_serial();
    let _restore = EnvRestoreGuard::new("QMAI_CLAUDE_STARTUP_TIMEOUT_SECS");

    std::env::remove_var("QMAI_CLAUDE_STARTUP_TIMEOUT_SECS");
    assert_eq!(resolve_startup_output_timeout_secs(), 30);

    std::env::set_var("QMAI_CLAUDE_STARTUP_TIMEOUT_SECS", "42");
    assert_eq!(resolve_startup_output_timeout_secs(), 42);

    std::env::set_var("QMAI_CLAUDE_STARTUP_TIMEOUT_SECS", " 2 ");
    assert_eq!(resolve_startup_output_timeout_secs(), 30);

    std::env::set_var("QMAI_CLAUDE_STARTUP_TIMEOUT_SECS", "not-a-number");
    assert_eq!(resolve_startup_output_timeout_secs(), 30);
}

#[test]
fn append_capped_line_and_cap_output_text_edge_cases() {
    let mut buf = "abcd".to_string();
    append_capped_line(&mut buf, "ignored", 4);
    assert_eq!(buf, "abcd");

    let mut mb = String::new();
    append_capped_line(&mut mb, "你好世界", 5);
    assert_eq!(mb, "你\n");

    // Empty / whitespace-only line triggers fallback loop in cap_output_text.
    let capped = cap_output_text(b"   \n", 10);
    assert_eq!(capped, "");
    let capped_zero = cap_output_text(b"hello", 0);
    assert_eq!(capped_zero, "");
    let capped_ws = cap_output_text(b"\n\n  ", 2);
    assert_eq!(capped_ws, "");
}

#[test]
fn format_diagnostics_and_temp_file_guard_errors() {
    let info = LocalCliConfigInfo { model: None };
    let ctx = format_launch_debug_context(
        Path::new("/fake/claude"),
        &[],
        &ClaudeCliInputMode::StreamJson,
        false,
        None,
        &info,
    );
    assert!(ctx.contains("cwd: <inherit>"));
    assert!(ctx.contains("local_config.model: <none>"));
    assert!(ctx.contains("args: <none>"));

    let unchanged = append_launch_debug_context("msg".to_string(), "   ");
    assert_eq!(unchanged, "msg");

    let io_err = std::io::Error::new(std::io::ErrorKind::BrokenPipe, "pipe broke");
    let msg = format_startup_io_failure_message("spawn", &io_err, Some(7), "  ", "stdout-info");
    assert!(msg.contains("code 7"));
    assert!(msg.contains("stdout-info"));

    // Nonexistent subdirectory in prefix forces std::fs::write error.
    let bad_prefix = format!("nb-missing-dir-{}/cfg", uuid::Uuid::new_v4().simple());
    let write_err = TempFileGuard::write_json(&bad_prefix, EMPTY_MCP_CONFIG_JSON).unwrap_err();
    assert!(write_err.contains("Failed to write temporary file"));
}

#[cfg(windows)]
#[test]
fn prefer_direct_claude_exe_passes_through_exe_path() {
    let exe = PathBuf::from(r"C:\tools\claude.exe");
    assert_eq!(prefer_direct_claude_exe(exe.clone()), exe);
}

#[test]
fn build_claude_cli_args_and_prepare_reject_invalid_inputs() {
    let err = build_claude_cli_args("sonnet", true, None, None, &ClaudeCliInputMode::StreamJson)
        .unwrap_err();
    assert!(err.contains("temporary MCP config file"));

    let err_prep =
        prepare_claude_cli_launch("--bad-model", true, None, &ClaudeCliInputMode::StreamJson)
            .unwrap_err();
    assert!(!err_prep.is_empty());
}

#[test]
fn g24_enforce_ipc_claude_isolation_always_forces_strict_flags() {
    // 无论前端传入 false 还是 true，IPC 隔离策略函数一律锁定为 true（禁止降级）。
    assert!(enforce_ipc_claude_isolation(false));
    assert!(enforce_ipc_claude_isolation(true));

    let enforced = enforce_ipc_claude_isolation(false);
    let launch =
        prepare_claude_cli_launch("sonnet", enforced, None, &ClaudeCliInputMode::StreamJson)
            .expect("enforced isolated launch config");

    assert_eq!(launch.temp_files.len(), 1);
    let mcp_cfg_path = launch.temp_files[0].path();
    let cfg_bytes = std::fs::read(mcp_cfg_path).expect("empty mcp config file exists");
    assert_eq!(cfg_bytes, EMPTY_MCP_CONFIG_JSON);

    assert!(launch.args.iter().any(|a| a == "--strict-mcp-config"));
    assert!(launch
        .args
        .windows(2)
        .any(|w| { w[0] == "--mcp-config" && w[1] == mcp_cfg_path.to_string_lossy() }));
    assert!(launch.args.iter().any(|a| a == "--disable-slash-commands"));
    assert!(launch
        .args
        .windows(2)
        .any(|w| w[0] == "--tools" && w[1].is_empty()));
    assert!(launch.args.iter().any(|a| a == "--no-session-persistence"));
    assert!(launch
        .args
        .windows(2)
        .any(|w| w[0] == "--prompt-suggestions" && w[1] == "false"));
}
