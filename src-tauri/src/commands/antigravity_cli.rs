// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

//! Official Antigravity CLI (`agy`) read-only binary detection.
//!
//! Compliance boundary (Google Antigravity Additional Terms §6, updated 2026-11-30 & FAQ):
//! - Running the unmodified official `agy` harness via supported interfaces
//!   (third-party UI ACP, tool/subagent invocation, headless `agy -p`, or official
//!   MCP/plugins) is permitted, and violations only affect Antigravity access
//!   (with an appeal path, without impacting the broader Google Account).
//! - However, §6(b) strictly prohibits repurposing the Antigravity harness as a
//!   raw model proxy or generic inference backend for an external agent loop
//!   (alongside OAuth extraction and multi-user pooling). Accordingly, the legacy
//!   `antigravity_cli_spawn` and `antigravity_cli_kill` text-completion proxy
//!   wrapper commands remain permanently retired.
//! - Supported, compliant integrations live in:
//!   1. `commands/antigravity_acp.rs` — official interactive ACP v1 panel (`agy acp`),
//!   2. `commands/antigravity_subagent.rs` — controlled unmodified `agy -p` headless
//!      subagent tool delegation (never a raw model proxy),
//!   3. `mcp_server/` — loopback Streamable HTTP MCP server connected from official
//!      Antigravity App / CLI / IDE, and
//!   4. Official Google Gemini API key / Vertex AI for internal automated pipelines.

use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::Serialize;
use tokio::process::Command;

use super::cli_resolver::{child_path_env, find_cli_command};
use super::local_cli_config::apply_local_cli_environment;

const VERSION_TIMEOUT_SECS: u64 = 5;
const ACP_HELP_TIMEOUT_SECS: u64 = 5;

#[derive(Debug, Clone, Serialize)]
pub struct DetectResult {
    pub installed: bool,
    pub version: Option<String>,
    pub path: Option<String>,
    /// Retained as `None` for wire compatibility with existing settings status pills.
    pub fallback_path: Option<String>,
    pub model: Option<String>,
    pub error: Option<String>,
    /// True when the official `agy` binary is detected and ready for `agy acp`.
    pub acp_supported: bool,
}

pub(crate) fn suppress_windows_console(_cmd: &mut Command) {
    #[cfg(windows)]
    {
        #[allow(unused_imports)]
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        _cmd.creation_flags(CREATE_NO_WINDOW);
    }
}

/// Resolve the official `agy` binary inside a user home directory
/// (`~/.gemini/antigravity/bin/agy[.exe]`), matching Google Antigravity's
/// default installer layout when GUI apps don't inherit shell PATH.
pub(crate) fn find_agy_in_home(home: &Path) -> Option<PathBuf> {
    let bin_dir = home.join(".gemini").join("antigravity").join("bin");
    #[cfg(windows)]
    let candidates = ["agy.exe", "agy.cmd", "agy"];
    #[cfg(not(windows))]
    let candidates = ["agy"];

    for name in candidates {
        let candidate = bin_dir.join(name);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

fn user_home_dir() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        std::env::var_os("USERPROFILE")
            .or_else(|| std::env::var_os("HOME"))
            .map(PathBuf::from)
    }
    #[cfg(not(windows))]
    {
        std::env::var_os("HOME").map(PathBuf::from)
    }
}

/// Locate the official Google Antigravity CLI binary (`agy`).
/// Never falls back to legacy `antigravity` wrappers or `gemini` CLI.
pub(crate) async fn find_agy_command() -> Result<PathBuf, String> {
    if let Ok(path) = find_cli_command("agy", &["agy.exe", "agy.cmd"]).await {
        return Ok(path);
    }
    if let Some(home) = user_home_dir() {
        if let Some(path) = find_agy_in_home(&home) {
            return Ok(path);
        }
    }
    Err(
        "Official Antigravity CLI (`agy`) not found on PATH or in ~/.gemini/antigravity/bin"
            .to_string(),
    )
}

async fn probe_agy_version(path: &Path) -> Result<Option<String>, String> {
    let mut cmd = Command::new(path);
    suppress_windows_console(&mut cmd);
    apply_local_cli_environment(&mut cmd);
    if let Some(path_env) = child_path_env().await {
        cmd.env("PATH", path_env);
    }
    cmd.arg("--version")
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    let output =
        tokio::time::timeout(Duration::from_secs(VERSION_TIMEOUT_SECS), cmd.output()).await;
    match output {
        Ok(Ok(out)) if out.status.success() => {
            let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
            let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
            let first_line = if !stdout.is_empty() {
                stdout.lines().next().unwrap_or("agy").trim().to_string()
            } else if !stderr.is_empty() {
                stderr.lines().next().unwrap_or("agy").trim().to_string()
            } else {
                "agy".to_string()
            };
            Ok(Some(first_line))
        }
        Ok(Ok(out)) => Err(format!("`agy --version` exited with {}", out.status)),
        Ok(Err(e)) => Err(format!("Failed to spawn `agy`: {e}")),
        Err(_) => Err(format!(
            "`agy --version` timed out after {VERSION_TIMEOUT_SECS}s"
        )),
    }
}

fn contains_ascii_word(haystack: &str, word: &str) -> bool {
    let bytes = haystack.as_bytes();
    let wlen = word.len();
    let mut start = 0;
    while let Some(rel) = haystack[start..].find(word) {
        let pos = start + rel;
        let before_ok = pos == 0 || !bytes[pos - 1].is_ascii_alphanumeric();
        let after_pos = pos + wlen;
        let after_ok = after_pos >= bytes.len() || !bytes[after_pos].is_ascii_alphanumeric();
        if before_ok && after_ok {
            return true;
        }
        start = pos + 1;
    }
    false
}

/// Evaluate the read-only `agy acp --help` probe output to determine whether the
/// installed `agy` binary actually exposes the official `acp` subcommand.
pub(crate) fn parse_acp_help_supported(success: bool, stdout: &str, stderr: &str) -> bool {
    if !success {
        return false;
    }
    let combined = format!("{stdout}\n{stderr}").to_ascii_lowercase();
    if combined.trim().is_empty() {
        return false;
    }
    for unsupported_marker in [
        "unknown command",
        "unknown subcommand",
        "unrecognized command",
        "unrecognized subcommand",
        "invalid command",
        "invalid subcommand",
        "not a valid command",
    ] {
        if combined.contains(unsupported_marker) {
            return false;
        }
    }
    contains_ascii_word(&combined, "acp")
        || combined.contains("agent client protocol")
        || combined.contains("process-per-session")
}

fn first_diagnostic_line(stdout: &str, stderr: &str) -> Option<String> {
    let raw = stderr
        .lines()
        .chain(stdout.lines())
        .map(str::trim)
        .find(|line| !line.is_empty())?;
    let mut summary: String = raw.chars().take(160).collect();
    if raw.chars().count() > 160 {
        summary.push_str("...");
    }
    Some(summary)
}

/// Evaluate `agy acp --help` execution output and return `(acp_supported, diagnostic_error)`.
pub(crate) fn evaluate_acp_probe_output(
    success: bool,
    status_desc: &str,
    stdout: &str,
    stderr: &str,
) -> (bool, Option<String>) {
    if parse_acp_help_supported(success, stdout, stderr) {
        return (true, None);
    }
    if !success {
        let msg = match first_diagnostic_line(stdout, stderr) {
            Some(detail) => format!("`agy acp --help` exited with {status_desc}: {detail}"),
            None => format!("`agy acp --help` exited with {status_desc}"),
        };
        return (false, Some(msg));
    }
    if stdout.trim().is_empty() && stderr.trim().is_empty() {
        return (
            false,
            Some("`agy acp --help` produced empty output".to_string()),
        );
    }
    let msg = match first_diagnostic_line(stdout, stderr) {
        Some(detail) => {
            format!("`agy acp --help` did not advertise official ACP support ({detail})")
        }
        None => "`agy acp --help` did not advertise official ACP support".to_string(),
    };
    (false, Some(msg))
}

fn classify_acp_probe_result(
    result: Result<std::io::Result<std::process::Output>, tokio::time::error::Elapsed>,
    timeout: Duration,
) -> (bool, Option<String>) {
    match result {
        Ok(Ok(out)) => {
            let stdout = String::from_utf8_lossy(&out.stdout);
            let stderr = String::from_utf8_lossy(&out.stderr);
            evaluate_acp_probe_output(
                out.status.success(),
                &out.status.to_string(),
                &stdout,
                &stderr,
            )
        }
        Ok(Err(e)) => (
            false,
            Some(format!("Failed to spawn `agy acp --help`: {e}")),
        ),
        Err(_) => (
            false,
            Some(format!(
                "`agy acp --help` timed out after {}s",
                timeout.as_secs()
            )),
        ),
    }
}

async fn probe_agy_acp_supported_with_timeout(
    path: &Path,
    timeout: Duration,
) -> (bool, Option<String>) {
    let mut cmd = Command::new(path);
    suppress_windows_console(&mut cmd);
    apply_local_cli_environment(&mut cmd);
    if let Some(path_env) = child_path_env().await {
        cmd.env("PATH", path_env);
    }
    cmd.kill_on_drop(true);
    let output = tokio::time::timeout(timeout, cmd.args(["acp", "--help"]).output()).await;
    classify_acp_probe_result(output, timeout)
}

async fn probe_agy_acp_supported(path: &Path) -> (bool, Option<String>) {
    probe_agy_acp_supported_with_timeout(path, Duration::from_secs(ACP_HELP_TIMEOUT_SECS)).await
}

pub async fn do_antigravity_cli_detect() -> Result<DetectResult, String> {
    let path = match find_agy_command().await {
        Ok(p) => p,
        Err(error) => {
            return Ok(DetectResult {
                installed: false,
                version: None,
                path: None,
                fallback_path: None,
                model: None,
                error: Some(error),
                acp_supported: false,
            });
        }
    };

    let path_str = path.to_string_lossy().to_string();
    match probe_agy_version(&path).await {
        Ok(version) => {
            let (acp_supported, acp_error) = probe_agy_acp_supported(&path).await;
            Ok(DetectResult {
                installed: true,
                version,
                path: Some(path_str),
                fallback_path: None,
                model: None,
                error: acp_error,
                acp_supported,
            })
        }
        Err(err) => Ok(DetectResult {
            installed: false,
            version: None,
            path: Some(path_str),
            fallback_path: None,
            model: None,
            error: Some(err),
            acp_supported: false,
        }),
    }
}

#[tauri::command]
pub async fn antigravity_cli_detect() -> Result<DetectResult, String> {
    crate::panic_guard::run_guarded_async("antigravity_cli_detect", async move {
        crate::app_lock::require_unlocked_async().await?;
        do_antigravity_cli_detect().await
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn find_agy_in_home_resolves_default_installer_location() {
        let dir =
            std::env::temp_dir().join(format!("niko-agy-detect-test-{}", uuid::Uuid::new_v4()));
        let bin_dir = dir.join(".gemini").join("antigravity").join("bin");
        std::fs::create_dir_all(&bin_dir).unwrap();
        #[cfg(windows)]
        let expected = bin_dir.join("agy.exe");
        #[cfg(not(windows))]
        let expected = bin_dir.join("agy");
        std::fs::write(&expected, b"stub").unwrap();

        let found = find_agy_in_home(&dir);
        assert_eq!(found.as_deref(), Some(expected.as_path()));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn find_agy_in_home_returns_none_when_missing() {
        let dir =
            std::env::temp_dir().join(format!("niko-agy-missing-test-{}", uuid::Uuid::new_v4()));
        assert!(find_agy_in_home(&dir).is_none());
    }

    #[test]
    fn parse_acp_help_supported_distinguishes_supported_and_unsupported_outputs() {
        assert!(parse_acp_help_supported(
            true,
            "Usage: agy acp [options]\n  --process-per-session  Run per session",
            ""
        ));
        assert!(parse_acp_help_supported(
            true,
            "",
            "Starts the Agent Client Protocol server over stdio"
        ));
        assert!(parse_acp_help_supported(
            true,
            "Options:\n  --process-per-session",
            ""
        ));

        assert!(!parse_acp_help_supported(false, "Usage: agy acp", ""));
        assert!(!parse_acp_help_supported(true, "", ""));
        assert!(!parse_acp_help_supported(true, "   \n\t ", ""));
        assert!(!parse_acp_help_supported(
            true,
            "Error: unknown command 'acp'",
            ""
        ));
        assert!(!parse_acp_help_supported(
            true,
            "",
            "unrecognized subcommand: acp"
        ));
        assert!(!parse_acp_help_supported(
            true,
            "Usage: agy [command]\nCommands:\n  login\n  status\n  pacp-helper",
            ""
        ));
    }

    #[test]
    fn def_w2_078_evaluate_acp_probe_output_preserves_diagnostics() {
        let (ok, err) = evaluate_acp_probe_output(
            true,
            "exit code: 0",
            "Usage: agy acp [options]\n  --process-per-session",
            "",
        );
        assert!(ok);
        assert!(err.is_none());

        let (ok, err) = evaluate_acp_probe_output(false, "exit code: 2", "", "unknown flag --help");
        assert!(!ok);
        let msg = err.expect("non-zero exit should report diagnostic error");
        assert!(msg.contains("exit code: 2"), "{msg}");
        assert!(msg.contains("unknown flag --help"), "{msg}");

        let (ok, err) = evaluate_acp_probe_output(true, "exit code: 0", "   \n", "");
        assert!(!ok);
        let msg = err.expect("empty output should report diagnostic error");
        assert!(msg.contains("empty output"), "{msg}");

        let (ok, err) =
            evaluate_acp_probe_output(true, "exit code: 0", "Error: unknown command 'acp'", "");
        assert!(!ok);
        let msg = err.expect("unsupported output should report diagnostic error");
        assert!(
            msg.contains("did not advertise official ACP support"),
            "{msg}"
        );
    }

    #[tokio::test]
    async fn def_w2_078_probe_acp_reports_spawn_error_and_timeout() {
        let missing_bin =
            std::env::temp_dir().join(format!("niko-missing-agy-{}", uuid::Uuid::new_v4()));
        let (supported, err) =
            probe_agy_acp_supported_with_timeout(&missing_bin, Duration::from_secs(2)).await;
        assert!(!supported);
        let spawn_msg = err.expect("spawn failure must carry diagnostic error");
        assert!(
            spawn_msg.contains("Failed to spawn `agy acp --help`"),
            "{spawn_msg}"
        );

        let elapsed = tokio::time::timeout(
            Duration::from_millis(1),
            std::future::pending::<std::io::Result<std::process::Output>>(),
        )
        .await;
        let (supported_to, timeout_err) =
            classify_acp_probe_result(elapsed, Duration::from_secs(10));
        assert!(!supported_to);
        let timeout_msg = timeout_err.expect("timeout must carry diagnostic error");
        assert!(timeout_msg.contains("timed out after 10s"), "{timeout_msg}");
    }
}
