// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

//! Log redaction, bounded stdio line readers, and payload sanitization helpers
//! for `antigravity_acp` (extracted cleanly from `antigravity_acp.rs` in Wave 4 Phase B).

use std::borrow::Cow;

use serde_json::Value;
use tokio::io::{AsyncBufRead, AsyncBufReadExt};

use super::antigravity_acp_types::{
    StderrRing, MAX_CONTEXT_TITLE_CHARS, MAX_OVERSIZED_LINE_PREVIEW_BYTES,
};

fn contains_ascii_ignore_case(haystack: &[u8], needle_lower: &[u8]) -> bool {
    let nlen = needle_lower.len();
    if nlen == 0 {
        return true;
    }
    if haystack.len() < nlen {
        return false;
    }
    let first = needle_lower[0];
    let limit = haystack.len() - nlen;
    let mut i = 0;
    while i <= limit {
        if haystack[i].to_ascii_lowercase() == first
            && haystack[i..i + nlen].eq_ignore_ascii_case(needle_lower)
        {
            return true;
        }
        i += 1;
    }
    false
}

/// Zero-alloc fast-path Bearer token redaction returning `Cow::Borrowed` when clean.
pub(crate) fn redact_bearer_tokens_cow(input: &str) -> Cow<'_, str> {
    let bytes = input.as_bytes();
    let len = bytes.len();
    if len < 8 || !contains_ascii_ignore_case(bytes, b"bearer") {
        return Cow::Borrowed(input);
    }

    let mut out: Option<String> = None;
    let mut last_copied = 0usize;
    let mut i = 0usize;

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
                        let end = ws_end + "[REDACTED]".len();
                        if &input[i..end] != "Bearer [REDACTED]" {
                            let buf = out.get_or_insert_with(|| String::with_capacity(len));
                            buf.push_str(&input[last_copied..i]);
                            buf.push_str("Bearer [REDACTED]");
                            last_copied = end;
                        }
                        i = end;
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
                        let buf = out.get_or_insert_with(|| String::with_capacity(len));
                        buf.push_str(&input[last_copied..i]);
                        buf.push_str("Bearer [REDACTED]");
                        i = ws_end + tok_len;
                        last_copied = i;
                        continue;
                    }
                }
            }
        }

        let Some(ch) = input[i..].chars().next() else {
            break;
        };
        i += ch.len_utf8();
    }

    match out {
        Some(mut buf) => {
            buf.push_str(&input[last_copied..]);
            Cow::Owned(buf)
        }
        None => Cow::Borrowed(input),
    }
}

/// Redact case-insensitive `Bearer <token>` values to `Bearer [REDACTED]` while preserving
/// surrounding punctuation and JSON delimiters. Idempotent on already-redacted text.
#[cfg(test)]
pub(crate) fn redact_bearer_tokens(input: &str) -> String {
    redact_bearer_tokens_cow(input).into_owned()
}

/// Zero-alloc fast-path Basic auth redaction returning `Cow::Borrowed` when clean.
pub(crate) fn redact_basic_auth_tokens_cow(input: &str) -> Cow<'_, str> {
    let bytes = input.as_bytes();
    let len = bytes.len();
    if len < 21 || !contains_ascii_ignore_case(bytes, b"authorization") {
        return Cow::Borrowed(input);
    }

    let mut out: Option<String> = None;
    let mut last_copied = 0usize;
    let mut i = 0usize;

    while i < len {
        let matched_len =
            if i + 19 <= len && bytes[i..i + 19].eq_ignore_ascii_case(b"proxy-authorization") {
                Some(19)
            } else if i + 13 <= len && bytes[i..i + 13].eq_ignore_ascii_case(b"authorization") {
                Some(13)
            } else {
                None
            };
        if let Some(header_len) = matched_len {
            let prev_ok = i == 0 || {
                let prev = bytes[i - 1];
                !(prev.is_ascii_alphanumeric() || prev == b'_')
            };
            if prev_ok {
                let mut p = i + header_len;
                while p < len && matches!(bytes[p], b' ' | b'\t' | b'"' | b'\'') {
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
                                let end = ws_end + "[REDACTED]".len();
                                if &input[p..end] != "Basic [REDACTED]" {
                                    let buf = out.get_or_insert_with(|| String::with_capacity(len));
                                    buf.push_str(&input[last_copied..p]);
                                    buf.push_str("Basic [REDACTED]");
                                    last_copied = end;
                                }
                                i = end;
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
                                let buf = out.get_or_insert_with(|| String::with_capacity(len));
                                buf.push_str(&input[last_copied..p]);
                                buf.push_str("Basic [REDACTED]");
                                i = ws_end + tok_len;
                                last_copied = i;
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
        i += ch.len_utf8();
    }

    match out {
        Some(mut buf) => {
            buf.push_str(&input[last_copied..]);
            Cow::Owned(buf)
        }
        None => Cow::Borrowed(input),
    }
}

fn is_api_key_body_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.')
}

fn redact_provider_api_keys_cow(input: &str) -> Cow<'_, str> {
    if input.len() < 11
        || !(input.contains("sk-")
            || input.contains("AIza")
            || input.contains("gh")
            || input.contains("ya29."))
    {
        return Cow::Borrowed(input);
    }
    const PREFIXES: &[(&str, usize)] = &[
        ("sk-ant-", 8),
        ("sk-", 8),
        ("AIza", 16),
        ("ya29.", 12),
        ("ghp_", 16),
        ("gho_", 16),
        ("ghu_", 16),
        ("ghs_", 16),
        ("ghr_", 16),
    ];
    let bytes = input.as_bytes();
    let mut out: Option<String> = None;
    let mut last_copied = 0usize;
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
            let buf = out.get_or_insert_with(|| String::with_capacity(input.len()));
            buf.push_str(&input[last_copied..i]);
            buf.push_str("[REDACTED]");
            i = end;
            last_copied = end;
        } else {
            let ch = input[i..].chars().next().unwrap();
            i += ch.len_utf8();
        }
    }
    match out {
        Some(mut buf) => {
            buf.push_str(&input[last_copied..]);
            Cow::Owned(buf)
        }
        None => Cow::Borrowed(input),
    }
}

fn redact_embedded_url_userinfo_cow(input: &str) -> Cow<'_, str> {
    if !input.contains("://") || !input.contains('@') {
        return Cow::Borrowed(input);
    }
    let mut out: Option<String> = None;
    let mut last_copied = 0usize;
    let mut scan_pos = 0usize;
    while let Some(rel_pos) = input[scan_pos..].find("://") {
        let scheme_end = scan_pos + rel_pos + 3;
        let after_scheme = &input[scheme_end..];
        let end = after_scheme
            .find(|c: char| {
                c.is_whitespace() || matches!(c, '/' | '?' | '#' | '"' | '\'' | ')' | ']')
            })
            .unwrap_or(after_scheme.len());
        let authority = &after_scheme[..end];
        if let Some(at_pos) = authority.rfind('@') {
            let buf = out.get_or_insert_with(|| String::with_capacity(input.len()));
            buf.push_str(&input[last_copied..scheme_end]);
            buf.push_str("***@");
            buf.push_str(&authority[at_pos + 1..]);
            last_copied = scheme_end + end;
        }
        scan_pos = scheme_end + end;
    }
    match out {
        Some(mut buf) => {
            buf.push_str(&input[last_copied..]);
            Cow::Owned(buf)
        }
        None => Cow::Borrowed(input),
    }
}

fn redact_x_api_key_header_cow(input: &str) -> Cow<'_, str> {
    let bytes = input.as_bytes();
    let len = bytes.len();
    if len < 11 {
        return Cow::Borrowed(input);
    }
    let mut out: Option<String> = None;
    let mut last_copied = 0usize;
    let mut i = 0usize;
    while i + 9 < len {
        if bytes[i..i + 9].eq_ignore_ascii_case(b"x-api-key")
            && (i == 0 || !bytes[i - 1].is_ascii_alphanumeric())
        {
            let mut sep = i + 9;
            while sep < len && matches!(bytes[sep], b' ' | b'\t' | b'"' | b'\'') {
                sep += 1;
            }
            if sep < len && matches!(bytes[sep], b':' | b'=') {
                let mut val_start = sep + 1;
                while val_start < len && matches!(bytes[val_start], b' ' | b'\t' | b'"' | b'\'') {
                    val_start += 1;
                }
                if val_start < len && !input[val_start..].starts_with("[REDACTED]") {
                    let mut tok_len = 0usize;
                    for ch in input[val_start..].chars() {
                        if ch.is_whitespace()
                            || ch.is_control()
                            || matches!(ch, '"' | '\'' | '`' | ',' | ';' | '}' | ']' | ')')
                        {
                            break;
                        }
                        tok_len += ch.len_utf8();
                    }
                    if tok_len >= 6 {
                        let buf = out.get_or_insert_with(|| String::with_capacity(len));
                        buf.push_str(&input[last_copied..val_start]);
                        buf.push_str("[REDACTED]");
                        i = val_start + tok_len;
                        last_copied = i;
                        continue;
                    }
                }
            }
        }
        let Some(ch) = input[i..].chars().next() else {
            break;
        };
        i += ch.len_utf8();
    }
    match out {
        Some(mut buf) => {
            buf.push_str(&input[last_copied..]);
            Cow::Owned(buf)
        }
        None => Cow::Borrowed(input),
    }
}

/// Zero-alloc fast-path sensitive text redaction across Bearer, Basic auth, provider API keys,
/// x-api-key headers, and embedded URL userinfo credentials.
pub(crate) fn redact_sensitive_text_cow(input: &str) -> Cow<'_, str> {
    let mut current = redact_bearer_tokens_cow(input);
    let next = match redact_basic_auth_tokens_cow(current.as_ref()) {
        Cow::Borrowed(_) => None,
        Cow::Owned(o) => Some(o),
    };
    if let Some(o) = next {
        current = Cow::Owned(o);
    }
    let next = match redact_provider_api_keys_cow(current.as_ref()) {
        Cow::Borrowed(_) => None,
        Cow::Owned(o) => Some(o),
    };
    if let Some(o) = next {
        current = Cow::Owned(o);
    }
    let next = match redact_x_api_key_header_cow(current.as_ref()) {
        Cow::Borrowed(_) => None,
        Cow::Owned(o) => Some(o),
    };
    if let Some(o) = next {
        current = Cow::Owned(o);
    }
    let next = match redact_embedded_url_userinfo_cow(current.as_ref()) {
        Cow::Borrowed(_) => None,
        Cow::Owned(o) => Some(o),
    };
    if let Some(o) = next {
        current = Cow::Owned(o);
    }
    current
}

/// Redact sensitive credential patterns (`Bearer <token>`, `Authorization: Basic <token>`,
/// provider API key prefixes, and embedded URL userinfo credentials).
pub(crate) fn redact_sensitive_text(input: &str) -> String {
    redact_sensitive_text_cow(input).into_owned()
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
        Value::String(s) => match redact_sensitive_text_cow(&s) {
            Cow::Borrowed(_) => Value::String(s),
            Cow::Owned(redacted) => Value::String(redacted),
        },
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
            Some(
                "tool_call"
                    | "tool_call_update"
                    | "config_option_update"
                    | "plan"
                    | "current_mode_update"
                    | "available_commands_update"
            )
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

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn redact_basic_auth_handles_json_single_quoted_and_proxy_authorization() {
        let json_header = r#"{"Authorization": "Basic dXNlcjpwYXNz"}"#;
        assert_eq!(
            redact_basic_auth_tokens_cow(json_header).as_ref(),
            r#"{"Authorization": "Basic [REDACTED]"}"#
        );

        let single_quoted = "'Authorization': 'Basic dXNlcjpwYXNz'";
        assert_eq!(
            redact_basic_auth_tokens_cow(single_quoted).as_ref(),
            "'Authorization': 'Basic [REDACTED]'"
        );

        let proxy_json = r#"{"Proxy-Authorization": "Basic dXNlcjpwYXNz"}"#;
        assert_eq!(
            redact_basic_auth_tokens_cow(proxy_json).as_ref(),
            r#"{"Proxy-Authorization": "Basic [REDACTED]"}"#
        );

        // 幂等性与无害文本零分配快速路径。
        let already_redacted = r#"{"Proxy-Authorization": "Basic [REDACTED]"}"#;
        assert!(matches!(
            redact_basic_auth_tokens_cow(already_redacted),
            Cow::Borrowed(_)
        ));
        let prose = "The authorization policy was basic and clear.";
        assert!(matches!(
            redact_basic_auth_tokens_cow(prose),
            Cow::Borrowed(_)
        ));
    }

    #[test]
    fn sanitize_session_update_redacts_plan_and_mode_updates_without_touching_prose() {
        let plan_params = json!({
            "sessionId": "s-1",
            "update": {
                "sessionUpdate": "plan",
                "entries": [
                    { "content": "Call API with Bearer secret-token-12345678", "status": "in_progress" }
                ]
            }
        });
        let sanitized_plan = sanitize_session_update_params(plan_params);
        let entry_text = sanitized_plan["update"]["entries"][0]["content"]
            .as_str()
            .unwrap();
        assert!(entry_text.contains("Bearer [REDACTED]"));
        assert!(!entry_text.contains("secret-token-12345678"));

        let prose_params = json!({
            "sessionId": "s-1",
            "update": {
                "sessionUpdate": "agent_message_chunk",
                "content": { "type": "text", "text": "Bearer of the ancient sword stood tall." }
            }
        });
        let untouched = sanitize_session_update_params(prose_params.clone());
        assert_eq!(untouched, prose_params);
    }

    #[test]
    fn redact_x_api_key_handles_json_quoted_and_key_value_forms() {
        let json_header = r#"{"x-api-key": "my_secret_123456"}"#;
        assert_eq!(
            redact_sensitive_text_cow(json_header).as_ref(),
            r#"{"x-api-key": "[REDACTED]"}"#
        );

        let eq_quoted = r#"x-api-key="my_secret_123456""#;
        assert_eq!(
            redact_sensitive_text_cow(eq_quoted).as_ref(),
            r#"x-api-key="[REDACTED]""#
        );

        let single_quoted = "'X-API-Key': 'secret_value_98765'";
        assert_eq!(
            redact_sensitive_text_cow(single_quoted).as_ref(),
            "'X-API-Key': '[REDACTED]'"
        );

        let already_redacted = r#"{"x-api-key": "[REDACTED]"}"#;
        assert!(matches!(
            redact_x_api_key_header_cow(already_redacted),
            Cow::Borrowed(_)
        ));
    }
}
