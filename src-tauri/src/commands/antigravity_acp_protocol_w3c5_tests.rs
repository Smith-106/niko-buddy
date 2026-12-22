// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use std::pin::Pin;
use std::task::{Context, Poll};
use tokio::io::AsyncWrite;

struct FailingAsyncWrite;

impl AsyncWrite for FailingAsyncWrite {
    fn poll_write(
        self: Pin<&mut Self>,
        _cx: &mut Context<'_>,
        _buf: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        Poll::Ready(Err(std::io::Error::new(
            std::io::ErrorKind::BrokenPipe,
            "simulated write failure",
        )))
    }

    fn poll_flush(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Poll::Ready(Ok(()))
    }

    fn poll_shutdown(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Poll::Ready(Ok(()))
    }
}

#[test]
fn w3c5_detect_parent_code_repo_warning_nonexistent_and_markers() {
    let missing = std::env::temp_dir().join(format!(
        "nb-acp-proto-missing-{}",
        uuid::Uuid::new_v4().simple()
    ));
    assert!(detect_parent_code_repo_warning(&missing).is_none());

    let root = std::env::temp_dir().join(format!(
        "nb-acp-proto-w3c5-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    let nested = root.join("child").join("leaf");
    std::fs::create_dir_all(&nested).expect("mkdir nested");
    std::fs::create_dir_all(root.join(".git")).expect("mkdir .git");
    std::fs::write(root.join("AGENTS.md"), b"rules").expect("write AGENTS.md");
    std::fs::write(root.join("GEMINI.md"), b"rules").expect("write GEMINI.md");

    let warning = detect_parent_code_repo_warning(&nested).expect("parent markers detected");
    assert!(warning.contains(".git"), "got: {warning}");
    assert!(warning.contains("AGENTS.md"), "got: {warning}");
    assert!(warning.contains("GEMINI.md"), "got: {warning}");

    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn w3c5_parse_permission_request_edge_cases() {
    let params = serde_json::json!({
        "sessionId": "s-w3c5",
        "toolCall": {
            "title": "Run tool",
            "locations": [
                "   ",
                { "path": "/tmp/a.txt", "line": 12 },
                { "path": "/tmp/b.txt" },
                { "noPath": true },
                42
            ],
            "rawInput": { "cmd": "ls", "secret": "sk-1234567890abcdef" }
        },
        "options": [
            { "name": "missing id" },
            { "optionId": "allow_once", "name": "Allow once", "kind": "allow_once" }
        ]
    });
    let parsed = parse_permission_request("n:99".to_string(), &params);
    assert_eq!(parsed.locations, vec!["/tmp/a.txt:12", "/tmp/b.txt"]);
    assert_eq!(parsed.options.len(), 1);
    assert_eq!(parsed.options[0].option_id, "allow_once");
    assert!(parsed
        .raw_input_summary
        .unwrap_or_default()
        .contains("[REDACTED]"));
}

#[tokio::test]
async fn w3c5_write_jsonrpc_line_to_surfaces_io_error() {
    let writer = Arc::new(Mutex::new(FailingAsyncWrite));
    let err = write_jsonrpc_line_to(&writer, &serde_json::json!({"jsonrpc": "2.0"}))
        .await
        .expect_err("write failure must surface");
    assert!(err.contains("Failed to write"), "got: {err}");
}

#[tokio::test]
async fn w3c7_protocol_flush_error_raw_input_variants_and_resolve_cwd() {
    struct FlushFailWrite;
    impl AsyncWrite for FlushFailWrite {
        fn poll_write(
            self: Pin<&mut Self>,
            _cx: &mut Context<'_>,
            buf: &[u8],
        ) -> Poll<std::io::Result<usize>> {
            Poll::Ready(Ok(buf.len()))
        }
        fn poll_flush(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
            Poll::Ready(Err(std::io::Error::new(
                std::io::ErrorKind::BrokenPipe,
                "flush failed",
            )))
        }
        fn poll_shutdown(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
            Poll::Ready(Ok(()))
        }
    }

    let writer = Arc::new(Mutex::new(FlushFailWrite));
    let err = write_jsonrpc_line_to(&writer, &serde_json::json!({"jsonrpc": "2.0"}))
        .await
        .expect_err("flush failure must surface");
    assert!(err.contains("Failed to flush"), "got: {err}");

    let blank_raw = parse_permission_request(
        "s:1".to_string(),
        &serde_json::json!({ "toolCall": { "rawInput": "   " } }),
    );
    assert!(blank_raw.raw_input_summary.is_none());
    let str_raw = parse_permission_request(
        "s:2".to_string(),
        &serde_json::json!({ "toolCall": { "rawInput": "Bearer tok-w3c7" } }),
    );
    assert_eq!(
        str_raw.raw_input_summary.as_deref(),
        Some("Bearer [REDACTED]")
    );

    assert!(resolve_spawn_cwd(Some("relative/w3c7")).is_err());

    let dir = std::env::temp_dir().join(format!(
        "nb-acp-proto-w3c7-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).expect("mkdir");
    let f = dir.join("not-dir.txt");
    std::fs::write(&f, b"x").expect("write");
    assert!(resolve_spawn_cwd(Some(&f.to_string_lossy())).is_err());

    #[cfg(unix)]
    {
        let dangling = dir.join("dangling-link");
        std::os::unix::fs::symlink(dir.join("missing-target"), &dangling).expect("symlink");
        assert!(resolve_spawn_cwd(Some(&dangling.to_string_lossy())).is_err());
    }
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn w3c9_parse_agent_capabilities_session_capabilities_variants() {
    let v1 = parse_agent_capabilities(&serde_json::json!({
        "agentCapabilities": {
            "mcpCapabilities": { "http": true },
            "sessionCapabilities": { "load": {}, "close": {} }
        }
    }));
    assert_eq!(v1.supports_http_mcp, Some(true));
    assert_eq!(v1.supports_load_session, Some(true));
    assert_eq!(v1.supports_close_session, Some(true));

    let snake = parse_agent_capabilities(&serde_json::json!({
        "agent_capabilities": {
            "session_capabilities": { "load": true, "close": false }
        }
    }));
    assert_eq!(snake.supports_http_mcp, Some(false));
    assert_eq!(snake.supports_load_session, Some(true));
    assert_eq!(snake.supports_close_session, Some(false));

    let empty = parse_agent_capabilities(&serde_json::json!({}));
    assert_eq!(empty.supports_close_session, None);
}
