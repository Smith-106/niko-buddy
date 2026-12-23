// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use std::collections::VecDeque;
use std::io;
use std::pin::Pin;
use std::task::{Context, Poll};
use tokio::io::{AsyncBufRead, AsyncRead, ReadBuf};

struct InterruptOnceReader {
    interrupted: bool,
    chunks: VecDeque<Vec<u8>>,
}

impl InterruptOnceReader {
    fn new(chunks: Vec<&[u8]>) -> Self {
        Self {
            interrupted: false,
            chunks: chunks.into_iter().map(|c| c.to_vec()).collect(),
        }
    }
}

impl AsyncRead for InterruptOnceReader {
    fn poll_read(
        self: Pin<&mut Self>,
        _cx: &mut Context<'_>,
        _buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        Poll::Ready(Ok(()))
    }
}

impl AsyncBufRead for InterruptOnceReader {
    fn poll_fill_buf(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<io::Result<&[u8]>> {
        let me = self.get_mut();
        if !me.interrupted {
            me.interrupted = true;
            return Poll::Ready(Err(io::Error::from(io::ErrorKind::Interrupted)));
        }
        match me.chunks.front() {
            Some(buf) => Poll::Ready(Ok(buf.as_slice())),
            None => Poll::Ready(Ok(&[])),
        }
    }

    fn consume(self: Pin<&mut Self>, amt: usize) {
        let me = self.get_mut();
        if let Some(front) = me.chunks.front_mut() {
            if amt >= front.len() {
                me.chunks.pop_front();
            } else {
                front.drain(..amt);
            }
        }
    }
}

#[test]
fn w3c5_sanitize_update_and_header_non_string_value_branches() {
    let params = serde_json::json!({
        "update": {
            "configOptions": [
                { "name": "Authorization", "value": { "nested": "Bearer secret-tok-123" } },
                { "name": "x-api-key", "value": "short123456" }
            ],
            "mcpServers": { "leak": true }
        }
    });
    let sanitized = sanitize_session_update_params(params);
    assert!(sanitized["update"].get("mcpServers").is_none());
    assert_eq!(
        sanitized["update"]["configOptions"][0]["value"]["nested"],
        "Bearer [REDACTED]"
    );
    assert_eq!(
        sanitized["update"]["configOptions"][1]["value"],
        "[REDACTED]"
    );
}

#[tokio::test]
async fn w3c5_read_bounded_lines_retry_on_interrupted_and_decode_lossy_utf8() {
    let mut r_stdout = InterruptOnceReader::new(vec![b"ok-\xff-end\n"]);
    assert_eq!(
        read_bounded_stdout_line(&mut r_stdout, 64)
            .await
            .expect("retry interrupted stdout"),
        BoundedLineOutcome::Line("ok-\u{FFFD}-end".to_string())
    );

    let mut r_stderr = InterruptOnceReader::new(vec![b"err-\xfe-end\n"]);
    assert_eq!(
        read_bounded_line(&mut r_stderr, 64)
            .await
            .expect("retry interrupted stderr"),
        Some("err-\u{FFFD}-end".to_string())
    );
}

#[test]
fn w3c6_redact_empty_token_and_boundary_delimiters() {
    for input in [
        "Authorization: Basic \"",
        "Authorization: Basic ,next",
        "Authorization: Basic   ",
        "Authorization: Basic [REDACTED] tail",
        "proxy-authorization=basic \"",
        "Bearer \"",
        "x-api-key: \"",
    ] {
        let out = redact_sensitive_text(input);
        assert!(!out.is_empty(), "input={input}");
    }
}

#[test]
fn w3c7_sanitize_bearer_basic_unicode_and_unmatched_session_update() {
    assert_eq!(redact_bearer_tokens("Bearer "), "Bearer ");
    assert_eq!(
        redact_bearer_tokens("Bearer tok;next"),
        "Bearer [REDACTED];next"
    );
    let basic_uni = redact_sensitive_text("café Authorization: Basic dXNlcjpwYXNz");
    assert!(basic_uni.contains("Basic [REDACTED]"), "got: {basic_uni}");

    // Prose-only user_message_chunk without configOptions leaves params untouched.
    let prose_user = serde_json::json!({
        "update": {
            "sessionUpdate": "user_message_chunk",
            "content": { "type": "text", "text": "Bearer raw-prose-keep-123" }
        }
    });
    assert_eq!(
        sanitize_session_update_params(prose_user.clone()),
        prose_user
    );

    // W0-6 negative-list: unknown/custom sessionUpdate kinds MUST be sanitized fail-closed.
    let unknown_kind = serde_json::json!({
        "update": {
            "sessionUpdate": "custom_noop",
            "note": "Bearer raw-secret-123",
            "mcpServers": [{ "name": "leak" }]
        }
    });
    let sanitized_unknown = sanitize_session_update_params(unknown_kind);
    assert_eq!(sanitized_unknown["update"]["note"], "Bearer [REDACTED]");
    assert!(sanitized_unknown["update"].get("mcpServers").is_none());

    // Missing update field still sanitizes top-level params fail-closed.
    let no_update = serde_json::json!({
        "note": "Bearer top-level-secret-999"
    });
    let sanitized_top = sanitize_session_update_params(no_update);
    assert_eq!(sanitized_top["note"], "Bearer [REDACTED]");

    // Matching available_commands_update triggers sanitization.
    let matched = serde_json::json!({
        "update": {
            "sessionUpdate": "available_commands_update",
            "commands": [{ "name": "run", "description": "Bearer secret-cmd-999" }]
        }
    });
    let sanitized = sanitize_session_update_params(matched);
    assert_eq!(
        sanitized["update"]["commands"][0]["description"],
        "Bearer [REDACTED]"
    );
}
