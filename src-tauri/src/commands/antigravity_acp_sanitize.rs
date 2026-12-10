// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

//! Log redaction, bounded stdio line readers, and payload sanitization helpers
//! for `antigravity_acp` (extracted cleanly from `antigravity_acp.rs` in Wave 4 Phase B).

use serde_json::Value;
use tokio::io::{AsyncBufRead, AsyncBufReadExt};

use super::antigravity_acp_types::{
    StderrRing, MAX_CONTEXT_TITLE_CHARS, MAX_OVERSIZED_LINE_PREVIEW_BYTES,
};

/// Redact case-insensitive `Bearer <token>` values to `Bearer [REDACTED]` while preserving
/// surrounding punctuation and JSON delimiters. Idempotent on already-redacted text.
pub(crate) fn redact_bearer_tokens(input: &str) -> String {
    let bytes = input.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len);
    let mut i = 0;

    while i < len {
        if i + 6 <= len && bytes[i..i + 6].eq_ignore_ascii_case(b"bearer") {
            let prev_ok = i == 0 || {
                let prev = bytes[i - 1];
                !(prev.is_ascii_alphanumeric() || prev == b'_')
            };
            if prev_ok {
                let mut ws_end = i + 6;
                while ws_end < len && matches!(bytes[ws_end], b' ' | b'\t') {
                    ws_end += 1;
                }
                if ws_end > i + 6 && ws_end < len {
                    if input[ws_end..].starts_with("[REDACTED]") {
                        out.push_str("Bearer [REDACTED]");
                        i = ws_end + "[REDACTED]".len();
                        continue;
                    }
                    let rest = &input[ws_end..];
                    let mut tok_len = 0;
                    for ch in rest.chars() {
                        if ch.is_whitespace()
                            || ch.is_control()
                            || matches!(
                                ch,
                                '"' | '\'' | '`' | ',' | ';' | '}' | ']' | ')' | '>' | '<' | '\\'
                            )
                        {
                            break;
                        }
                        tok_len += ch.len_utf8();
                    }
                    if tok_len > 0 {
                        out.push_str("Bearer [REDACTED]");
                        i = ws_end + tok_len;
                        continue;
                    }
                }
            }
        }

        let Some(ch) = input[i..].chars().next() else {
            break;
        };
        out.push(ch);
        i += ch.len_utf8();
    }

    out
}

/// Redact `Authorization: Basic <token>` / `authorization=Basic <token>` patterns (case-insensitive, idempotent).
pub(crate) fn redact_basic_auth_tokens(input: &str) -> String {
    let bytes = input.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len);
    let mut i = 0;

    while i < len {
        if i + 13 <= len && bytes[i..i + 13].eq_ignore_ascii_case(b"authorization") {
            let prev_ok = i == 0 || {
                let prev = bytes[i - 1];
                !(prev.is_ascii_alphanumeric() || prev == b'_')
            };
            if prev_ok {
                let mut p = i + 13;
                while p < len && matches!(bytes[p], b' ' | b'\t') {
                    p += 1;
                }
                if p < len && matches!(bytes[p], b':' | b'=') {
                    p += 1;
                    while p < len && matches!(bytes[p], b' ' | b'\t' | b'"' | b'\'') {
                        p += 1;
                    }
                    if p + 5 <= len && bytes[p..p + 5].eq_ignore_ascii_case(b"basic") {
                        let mut ws_end = p + 5;
                        while ws_end < len && matches!(bytes[ws_end], b' ' | b'\t') {
                            ws_end += 1;
                        }
                        if ws_end > p + 5 && ws_end < len {
                            if input[ws_end..].starts_with("[REDACTED]") {
                                out.push_str(&input[i..p]);
                                out.push_str("Basic [REDACTED]");
                                i = ws_end + "[REDACTED]".len();
                                continue;
                            }
                            let rest = &input[ws_end..];
                            let mut tok_len = 0;
                            for ch in rest.chars() {
                                if ch.is_whitespace()
                                    || ch.is_control()
                                    || matches!(
                                        ch,
                                        '"' | '\''
                                            | '`'
                                            | ','
                                            | ';'
                                            | '}'
                                            | ']'
                                            | ')'
                                            | '>'
                                            | '<'
                                            | '\\'
                                    )
                                {
                                    break;
                                }
                                tok_len += ch.len_utf8();
                            }
                            if tok_len > 0 {
                                out.push_str(&input[i..p]);
                                out.push_str("Basic [REDACTED]");
                                i = ws_end + tok_len;
                                continue;
                            }
                        }
                    }
                }
            }
        }

        let Some(ch) = input[i..].chars().next() else {
            break;
        };
        out.push(ch);
        i += ch.len_utf8();
    }

    out
}

fn is_api_key_body_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-')
}

fn redact_provider_api_keys(input: &str) -> String {
    const PREFIXES: &[(&str, usize)] = &[
        ("sk-ant-", 8),
        ("sk-", 8),
        ("AIza", 16),
        ("ghp_", 16),
        ("gho_", 16),
        ("ghu_", 16),
        ("ghs_", 16),
        ("ghr_", 16),
    ];
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0usize;
    while i < bytes.len() {
        let prev_boundary = i == 0 || !is_api_key_body_byte(bytes[i - 1]);
        let mut matched_end: Option<usize> = None;
        if prev_boundary {
            for &(prefix, min_tail) in PREFIXES {
                if bytes[i..].starts_with(prefix.as_bytes()) {
                    let mut end = i + prefix.len();
                    while end < bytes.len() && is_api_key_body_byte(bytes[end]) {
                        end += 1;
                    }
                    if end - (i + prefix.len()) >= min_tail {
                        matched_end = Some(end);
                        break;
                    }
                }
            }
        }
        if let Some(end) = matched_end {
            out.push_str("[REDACTED]");
            i = end;
        } else {
            let ch = input[i..].chars().next().unwrap();
            out.push(ch);
            i += ch.len_utf8();
        }
    }
    out
}

fn redact_embedded_url_userinfo(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(pos) = rest.find("://") {
        let after_scheme = &rest[pos + 3..];
        let end = after_scheme
            .find(|c: char| {
                c.is_whitespace() || matches!(c, '/' | '?' | '#' | '"' | '\'' | ')' | ']')
            })
            .unwrap_or(after_scheme.len());
        let authority = &after_scheme[..end];
        if let Some(at_pos) = authority.rfind('@') {
            out.push_str(&rest[..pos + 3]);
            out.push_str("***@");
            out.push_str(&authority[at_pos + 1..]);
            rest = &after_scheme[end..];
        } else {
            out.push_str(&rest[..pos + 3 + end]);
            rest = &after_scheme[end..];
        }
    }
    out.push_str(rest);
    out
}

/// Redact sensitive credential patterns (`Bearer <token>`, `Authorization: Basic <token>`,
/// provider API key prefixes, and embedded URL userinfo credentials).
pub(crate) fn redact_sensitive_text(input: &str) -> String {
    let bearer_redacted = redact_bearer_tokens(input);
    let basic_redacted = redact_basic_auth_tokens(&bearer_redacted);
    let key_redacted = redact_provider_api_keys(&basic_redacted);
    redact_embedded_url_userinfo(&key_redacted)
}

/// UTF-8 char-safe truncation guaranteed to return `<= max_chars` Unicode scalar values.
pub(crate) fn truncate_chars(s: &str, max_chars: usize) -> String {
    if s.chars().count() <= max_chars {
        return s.to_string();
    }
    if max_chars <= 3 {
        return s.chars().take(max_chars).collect();
    }
    let mut out: String = s.chars().take(max_chars - 3).collect();
    out.push_str("...");
    out
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum BoundedLineOutcome {
    Line(String),
    Oversized { bytes: usize, preview: String },
    Eof,
}

fn append_preview_bytes(preview: &mut Vec<u8>, src: &[u8]) {
    if preview.len() >= MAX_OVERSIZED_LINE_PREVIEW_BYTES {
        return;
    }
    let remaining = MAX_OVERSIZED_LINE_PREVIEW_BYTES - preview.len();
    preview.extend_from_slice(&src[..src.len().min(remaining)]);
}

/// Read one `\n`-delimited ACP stdout frame with a hard memory ceiling (`max_bytes`).
///
/// - Never uses unbounded `read_line` / `.lines()`.
/// - Decodes with `String::from_utf8_lossy` so malformed UTF-8 never crashes the demux loop.
/// - On lines exceeding `max_bytes`, drops the full buffer immediately and keeps draining until
///   `\n` or EOF so the next JSON-RPC line remains cleanly framed.
pub(crate) async fn read_bounded_stdout_line<R: AsyncBufRead + Unpin>(
    reader: &mut R,
    max_bytes: usize,
) -> std::io::Result<BoundedLineOutcome> {
    let mut buf: Vec<u8> = Vec::new();
    let mut preview_buf: Vec<u8> = Vec::new();
    let mut total_bytes: usize = 0;
    let mut oversized = false;
    let mut saw_any_byte = false;

    loop {
        let available = match reader.fill_buf().await {
            Ok(b) => b,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        };
        if available.is_empty() {
            if !saw_any_byte {
                return Ok(BoundedLineOutcome::Eof);
            }
            break;
        }
        saw_any_byte = true;

        if let Some(newline_pos) = available.iter().position(|&b| b == b'\n') {
            let mut line_chunk = &available[..newline_pos];
            if line_chunk.ends_with(b"\r") {
                line_chunk = &line_chunk[..line_chunk.len() - 1];
            } else if newline_pos == 0 && !oversized && buf.last() == Some(&b'\r') {
                buf.pop();
                total_bytes = total_bytes.saturating_sub(1);
            }

            if !oversized {
                if buf.len().saturating_add(line_chunk.len()) <= max_bytes {
                    buf.extend_from_slice(line_chunk);
                    total_bytes = total_bytes.saturating_add(line_chunk.len());
                } else {
                    append_preview_bytes(&mut preview_buf, &buf);
                    append_preview_bytes(&mut preview_buf, line_chunk);
                    buf = Vec::new();
                    oversized = true;
                    total_bytes = total_bytes.saturating_add(line_chunk.len());
                }
            } else {
                append_preview_bytes(&mut preview_buf, line_chunk);
                total_bytes = total_bytes.saturating_add(line_chunk.len());
            }

            reader.consume(newline_pos + 1);
            break;
        }

        let chunk_len = available.len();
        if !oversized {
            if buf.len().saturating_add(chunk_len) <= max_bytes {
                buf.extend_from_slice(available);
                total_bytes = total_bytes.saturating_add(chunk_len);
            } else {
                append_preview_bytes(&mut preview_buf, &buf);
                append_preview_bytes(&mut preview_buf, available);
                buf = Vec::new();
                oversized = true;
                total_bytes = total_bytes.saturating_add(chunk_len);
            }
        } else {
            append_preview_bytes(&mut preview_buf, available);
            total_bytes = total_bytes.saturating_add(chunk_len);
        }
        reader.consume(chunk_len);
    }

    if oversized {
        let preview = truncate_chars(&String::from_utf8_lossy(&preview_buf), 256);
        Ok(BoundedLineOutcome::Oversized {
            bytes: total_bytes,
            preview,
        })
    } else {
        Ok(BoundedLineOutcome::Line(
            String::from_utf8_lossy(&buf).into_owned(),
        ))
    }
}

/// Read a single `\n`-delimited line keeping at most `max_bytes` in memory.
/// Overflow bytes are drained until `\n` or EOF and `" ...[truncated]"` is appended.
pub(crate) async fn read_bounded_line<R: AsyncBufRead + Unpin>(
    reader: &mut R,
    max_bytes: usize,
) -> std::io::Result<Option<String>> {
    let mut buf: Vec<u8> = Vec::new();
    let mut truncated = false;
    let mut saw_any_byte = false;

    loop {
        let available = match reader.fill_buf().await {
            Ok(b) => b,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        };
        if available.is_empty() {
            if !saw_any_byte {
                return Ok(None);
            }
            break;
        }
        saw_any_byte = true;

        if let Some(newline_pos) = available.iter().position(|&b| b == b'\n') {
            let mut line_chunk = &available[..newline_pos];
            if line_chunk.ends_with(b"\r") {
                line_chunk = &line_chunk[..line_chunk.len() - 1];
            } else if newline_pos == 0 && !truncated && buf.last() == Some(&b'\r') {
                buf.pop();
            }
            if !truncated {
                let remaining = max_bytes.saturating_sub(buf.len());
                if line_chunk.len() <= remaining {
                    buf.extend_from_slice(line_chunk);
                } else {
                    buf.extend_from_slice(&line_chunk[..remaining]);
                    truncated = true;
                }
            }
            reader.consume(newline_pos + 1);
            break;
        }

        let chunk_len = available.len();
        if !truncated {
            let remaining = max_bytes.saturating_sub(buf.len());
            if chunk_len <= remaining {
                buf.extend_from_slice(available);
            } else {
                buf.extend_from_slice(&available[..remaining]);
                truncated = true;
            }
        }
        reader.consume(chunk_len);
    }

    let mut text = String::from_utf8_lossy(&buf).into_owned();
    if truncated {
        text.push_str(" ...[truncated]");
    }
    Ok(Some(text))
}

pub(crate) async fn append_stderr_tail(base_err: String, stderr_ring: &StderrRing) -> String {
    let tail_lines: Vec<String> = {
        let ring = stderr_ring.lock().await;
        if ring.is_empty() {
            return base_err;
        }
        let skip = ring.len().saturating_sub(8);
        ring.iter().skip(skip).cloned().collect()
    };
    format!("{base_err}\n[agy stderr]:\n{}", tail_lines.join("\n"))
}

/// Sanitize `context_title`: replace `\r`, `\n`, and other control chars, collapse whitespace,
/// and cap at [`MAX_CONTEXT_TITLE_CHARS`] chars.
pub(crate) fn sanitize_context_title(raw: Option<&str>) -> String {
    let Some(title) = raw else {
        return "Current editor document".to_string();
    };
    let cleaned: String = title
        .chars()
        .map(|c| {
            if c == '\r' || c == '\n' || c.is_control() {
                ' '
            } else {
                c
            }
        })
        .collect();
    let collapsed = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    let capped: String = collapsed.chars().take(MAX_CONTEXT_TITLE_CHARS).collect();
    let trimmed = capped.trim();
    if trimmed.is_empty() {
        "Current editor document".to_string()
    } else {
        trimmed.to_string()
    }
}

fn is_sensitive_header_name(name: &str) -> bool {
    let lower = name.trim().to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "authorization" | "proxy-authorization" | "x-api-key"
    )
}

fn is_sensitive_json_key(key: &str) -> bool {
    let lower = key.trim().to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "authorization"
            | "proxy-authorization"
            | "token"
            | "access_token"
            | "accesstoken"
            | "refresh_token"
            | "refreshtoken"
            | "id_token"
            | "idtoken"
            | "client_secret"
            | "clientsecret"
            | "api_key"
            | "apikey"
            | "x-api-key"
            | "secret"
    )
}

fn redact_secret_field_value(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return raw.to_string();
    }
    if trimmed
        .as_bytes()
        .get(..7)
        .is_some_and(|b| b.eq_ignore_ascii_case(b"bearer "))
    {
        return "Bearer [REDACTED]".to_string();
    }
    if trimmed
        .as_bytes()
        .get(..6)
        .is_some_and(|b| b.eq_ignore_ascii_case(b"basic "))
    {
        return "Basic [REDACTED]".to_string();
    }
    "[REDACTED]".to_string()
}

/// Recursively strip `mcpServers` / `mcp_servers` and redact Bearer/Authorization/secret fields
/// before surfacing RPC payloads or tool updates to the WebView.
pub(crate) fn sanitize_rpc_payload(value: Value) -> Value {
    match value {
        Value::Object(map) => {
            let header_entry_sensitive = map
                .get("name")
                .and_then(Value::as_str)
                .is_some_and(is_sensitive_header_name);
            let mut out = serde_json::Map::with_capacity(map.len());
            for (k, v) in map {
                if k == "mcpServers" || k == "mcp_servers" {
                    continue;
                }
                if header_entry_sensitive && k == "value" {
                    match v {
                        Value::String(s) => {
                            out.insert(k, Value::String(redact_secret_field_value(&s)));
                        }
                        other => {
                            out.insert(k, sanitize_rpc_payload(other));
                        }
                    }
                    continue;
                }
                if is_sensitive_json_key(&k) {
                    match v {
                        Value::String(s) => {
                            out.insert(k, Value::String(redact_secret_field_value(&s)));
                        }
                        other => {
                            out.insert(k, sanitize_rpc_payload(other));
                        }
                    }
                    continue;
                }
                out.insert(k, sanitize_rpc_payload(v));
            }
            Value::Object(out)
        }
        Value::Array(arr) => Value::Array(arr.into_iter().map(sanitize_rpc_payload).collect()),
        Value::String(s) => Value::String(redact_sensitive_text(&s)),
        other => other,
    }
}

/// Recursively strip `mcpServers` / `mcp_servers` and redact Bearer tokens before
/// surfacing `session/new` raw results to the WebView.
pub(crate) fn sanitize_session_raw_result(value: Value) -> Value {
    sanitize_rpc_payload(value)
}

/// Targeted redaction for `session/update` notifications:
/// - Redacts Bearer / Authorization / secret payloads inside `tool_call`, `tool_call_update`,
///   and `config_option_update` (or any update carrying `configOptions`).
/// - Leaves `agent_message_chunk` and `agent_thought_chunk` literary prose completely unmodified.
pub(crate) fn sanitize_session_update_params(mut params: Value) -> Value {
    let should_sanitize = params.get("update").is_some_and(|u| {
        let kind = u
            .get("sessionUpdate")
            .or_else(|| u.get("session_update"))
            .or_else(|| u.get("type"))
            .and_then(Value::as_str);
        matches!(
            kind,
            Some("tool_call" | "tool_call_update" | "config_option_update")
        ) || u.get("configOptions").is_some()
    });

    if !should_sanitize {
        return params;
    }

    if let Some(update) = params.get_mut("update") {
        let taken = std::mem::take(update);
        *update = sanitize_rpc_payload(taken);
    }
    params
}
