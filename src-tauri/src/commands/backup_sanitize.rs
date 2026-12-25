// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! Backup credential sanitization helpers (P0-1).
//!
//! Strips API keys, secrets, passwords, passphrases, auth/access/bearer tokens,
//! `enc::v1::` / `enc::v2::` ciphertexts, `vault::` pointer references, and local
//! device-fingerprint entries before packing `global/app-state.json` or
//! `global/local-storage.json` into a portable backup archive.

use std::collections::BTreeMap;
use std::fs;
use std::io::{Read, Write};
use std::path::Path;

use sha2::{Digest, Sha256};
use zip::write::SimpleFileOptions;
use zip::ZipWriter;

use crate::err_ctx::{DynWriteSeek, ResultCtxExt};

fn split_ident_words(key: &str) -> Vec<String> {
    let mut words = Vec::new();
    let mut cur = String::new();
    let mut prev_was_lower_or_digit = false;
    for ch in key.chars() {
        if !ch.is_ascii_alphanumeric() {
            if !cur.is_empty() {
                words.push(cur.to_ascii_lowercase());
                cur.clear();
            }
            prev_was_lower_or_digit = false;
            continue;
        }
        if ch.is_ascii_uppercase() && prev_was_lower_or_digit && !cur.is_empty() {
            words.push(cur.to_ascii_lowercase());
            cur.clear();
        }
        prev_was_lower_or_digit = ch.is_ascii_lowercase() || ch.is_ascii_digit();
        cur.push(ch);
    }
    if !cur.is_empty() {
        words.push(cur.to_ascii_lowercase());
    }
    words
}

/// Returns `true` when an object key names a credential/secret field that must never leave the device in a backup.
/// Preserves non-secret telemetry/config counters such as `maxTokens` or `tokenCount`.
pub fn is_sensitive_backup_key(key: &str) -> bool {
    let lower = key.trim().to_ascii_lowercase();
    if lower == "niko_buddy_fallback_fingerprint"
        || lower == "niko_buddy_install_salt_v2"
        || lower == "proxyconfig"
        || lower == "proxy_config"
        || lower == "authorization"
    {
        return true;
    }
    if lower.contains("apikey")
        || lower.contains("api_key")
        || lower.contains("api-key")
        || lower.contains("secret")
        || lower.contains("password")
        || lower.contains("passphrase")
        || lower.contains("bearer")
    {
        return true;
    }
    let words = split_ident_words(key.trim());
    if words.last().map(String::as_str) == Some("token") {
        return true;
    }
    words.iter().any(|w| w == "tokens")
        && words.iter().any(|w| {
            matches!(
                w.as_str(),
                "auth" | "access" | "refresh" | "session" | "bearer"
            )
        })
}

fn is_known_raw_secret_pattern(trimmed: &str) -> bool {
    if trimmed.len() < 16 {
        return false;
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("bearer ") && trimmed.len() >= 20 {
        return true;
    }
    if trimmed.contains("-----BEGIN ") && trimmed.contains("PRIVATE KEY-----") {
        return true;
    }
    // OpenAI / Anthropic / DeepSeek / Moonshot style `sk-...` tokens (no whitespace)
    if (trimmed.starts_with("sk-")
        || trimmed.starts_with("sk-ant-")
        || trimmed.starts_with("sk-proj-"))
        && trimmed.len() >= 20
        && !trimmed.chars().any(char::is_whitespace)
    {
        return true;
    }
    // Google AI / Gemini API keys (`AIza...`, 39 chars)
    if trimmed.starts_with("AIza")
        && trimmed.len() >= 35
        && trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        return true;
    }
    // GitHub / Slack / AWS well-known secret prefixes
    if (trimmed.starts_with("ghp_")
        || trimmed.starts_with("gho_")
        || trimmed.starts_with("ghu_")
        || trimmed.starts_with("ghs_")
        || trimmed.starts_with("ghr_")
        || trimmed.starts_with("github_pat_")
        || trimmed.starts_with("xoxb-")
        || trimmed.starts_with("xoxp-")
        || trimmed.starts_with("xoxa-")
        || trimmed.starts_with("xoxr-"))
        && trimmed.len() >= 20
        && !trimmed.chars().any(char::is_whitespace)
    {
        return true;
    }
    if trimmed.starts_with("AKIA")
        && trimmed.len() == 20
        && trimmed
            .chars()
            .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit())
    {
        return true;
    }
    // Compact 3-segment JWT (`eyJ... . eyJ... . ...`)
    if trimmed.starts_with("eyJ") && !trimmed.chars().any(char::is_whitespace) {
        let mut parts = trimmed.split('.');
        if let (Some(h), Some(p), Some(s), None) =
            (parts.next(), parts.next(), parts.next(), parts.next())
        {
            if h.len() >= 8 && p.len() >= 8 && s.len() >= 8 {
                return true;
            }
        }
    }
    false
}

fn has_encrypted_vault_prefix(raw: &str) -> bool {
    if raw.starts_with("vault::") {
        return true;
    }
    if let Some(rest) = raw.strip_prefix("enc::v") {
        let digits_len = rest.bytes().take_while(|b| b.is_ascii_digit()).count();
        return digits_len > 0 && rest[digits_len..].starts_with("::");
    }
    false
}

fn contains_enc_version_marker(lower: &str) -> bool {
    let mut cursor = 0usize;
    while let Some(rel) = lower[cursor..].find("enc::v") {
        let after = &lower[cursor + rel + 6..];
        let digits_len = after.bytes().take_while(|b| b.is_ascii_digit()).count();
        if digits_len > 0 && after[digits_len..].starts_with("::") {
            return true;
        }
        cursor += rel + 6;
    }
    false
}

fn is_sensitive_string_value(raw: &str) -> bool {
    let trimmed = raw.trim();
    has_encrypted_vault_prefix(trimmed) || is_known_raw_secret_pattern(trimmed)
}

/// Strips embedded URL credentials (`scheme://user:pass@host` or `scheme://token@host`)
/// within the authority component only, leaving query/path `@` and plain emails untouched.
pub fn strip_url_userinfo(raw: &str) -> Option<String> {
    if !raw.contains("://") || !raw.contains('@') {
        return None;
    }
    let bytes = raw.as_bytes();
    let mut out = String::with_capacity(raw.len());
    let mut cursor = 0usize;
    let mut changed = false;

    while let Some(rel) = raw[cursor..].find("://") {
        let auth_start = cursor + rel + 3;
        let mut auth_end = auth_start;
        while auth_end < bytes.len()
            && !matches!(
                bytes[auth_end],
                b'/' | b'?' | b'#' | b' ' | b'\t' | b'\r' | b'\n' | b'"' | b'\''
            )
        {
            auth_end += 1;
        }
        let authority = &raw[auth_start..auth_end];
        if let Some(at_rel) = authority.rfind('@') {
            out.push_str(&raw[cursor..auth_start]);
            cursor = auth_start + at_rel + 1;
            changed = true;
        } else {
            out.push_str(&raw[cursor..auth_end]);
            cursor = auth_end;
        }
    }

    if !changed {
        return None;
    }
    out.push_str(&raw[cursor..]);
    Some(out)
}

fn contains_potential_raw_secret_or_userinfo(text: &str) -> bool {
    if strip_url_userinfo(text).is_some() {
        return true;
    }
    let lower = text.to_ascii_lowercase();
    if contains_enc_version_marker(&lower) {
        return true;
    }
    const MARKERS: [&str; 20] = [
        "enc::v1::",
        "enc::v2::",
        "enc::v3::",
        "vault::",
        "private key-----",
        "proxyconfig",
        "proxy_config",
        "authorization",
        "apikey",
        "api_key",
        "api-key",
        "passphrase",
        "password",
        "bearer ",
        "sk-ant-",
        "sk-proj-",
        "github_pat_",
        "ghp_",
        "aiza",
        "akia",
    ];
    if MARKERS.iter().any(|m| lower.contains(m)) {
        return true;
    }
    text.split(|c: char| !c.is_ascii_alphanumeric() && c != '-' && c != '_' && c != '.')
        .any(is_known_raw_secret_pattern)
}

/// Fail-closed JSON sanitizer for project/canon backup entries.
/// Preserves original bytes verbatim when valid JSON already contains zero secrets.
pub fn sanitize_backup_json_bytes_preserving_clean(
    raw: &[u8],
    label: &str,
    strict_json: bool,
) -> Result<Vec<u8>, String> {
    let cap = super::backup::MAX_SANITIZED_PROJECT_JSON_BYTES;
    if (raw.len() as u64) > cap {
        return Err(format!(
            "安全拦截：配置文件 \"{label}\" 超过脱敏体积上限 (> {cap} 字节)，拒绝未脱敏写入"
        ));
    }
    match serde_json::from_slice::<serde_json::Value>(raw) {
        Ok(mut parsed) => {
            let original = parsed.clone();
            sanitize_backup_json(&mut parsed);
            if parsed == original {
                Ok(raw.to_vec())
            } else {
                serde_json::to_vec_pretty(&parsed)
                    .ctx_fmt(format_args!("序列化脱敏配置失败 {label}"))
            }
        }
        Err(err) => {
            if strict_json {
                return Err(format!(
                    "安全拦截：配置文件 \"{label}\" JSON 解析失败，拒绝未脱敏写入: {err}"
                ));
            }
            let text = std::str::from_utf8(raw).ctx_fmt(format_args!(
                "安全拦截：非 JSON 文件 \"{label}\" 非有效 UTF-8，拒绝未脱敏写入"
            ))?;
            if contains_potential_raw_secret_or_userinfo(text) {
                return Err(format!(
                    "安全拦截：非 JSON 文件 \"{label}\" 含疑似凭据或 URL 鉴权信息，拒绝未脱敏写入"
                ));
            }
            Ok(raw.to_vec())
        }
    }
}

/// Fail-closed JSONL line-by-line sanitizer for `.niko-buddy/*.jsonl` / `.novel/**/*.jsonl`.
pub fn sanitize_backup_jsonl_bytes(raw: &[u8], label: &str) -> Result<Vec<u8>, String> {
    let cap = super::backup::MAX_SANITIZED_PROJECT_JSON_BYTES;
    if (raw.len() as u64) > cap {
        return Err(format!(
            "安全拦截：JSONL 文件 \"{label}\" 超过脱敏体积上限 (> {cap} 字节)，拒绝未脱敏写入"
        ));
    }
    let text = std::str::from_utf8(raw).ctx_fmt(format_args!(
        "安全拦截：JSONL 文件 \"{label}\" 非有效 UTF-8，拒绝未脱敏写入"
    ))?;
    let trailing_newline = text.ends_with('\n');
    let mut changed = false;
    let mut out_lines: Vec<String> = Vec::new();
    for (idx, line) in text.lines().enumerate() {
        if line.trim().is_empty() {
            out_lines.push(String::new());
            continue;
        }
        let mut val = serde_json::from_str::<serde_json::Value>(line).ctx_fmt(format_args!(
            "安全拦截：JSONL 文件 \"{label}\" 第 {} 行 JSON 解析失败，拒绝未脱敏写入",
            idx + 1
        ))?;
        let orig = val.clone();
        sanitize_backup_json(&mut val);
        if val == orig {
            out_lines.push(line.to_string());
        } else {
            changed = true;
            let s = serde_json::to_string(&val)
                .ctx_fmt(format_args!("序列化脱敏 JSONL 失败 {label}"))?;
            out_lines.push(s);
        }
    }
    if !changed {
        return Ok(raw.to_vec());
    }
    let mut joined = out_lines.join("\n");
    if trailing_newline {
        joined.push('\n');
    }
    Ok(joined.into_bytes())
}

/// Reads a project JSON/JSONL file with strict size cap, sanitizes fail-closed, writes to zip, and records SHA-256.
#[allow(clippy::too_many_arguments)]
pub(crate) fn write_sanitized_project_entry_to_zip(
    zip: &mut ZipWriter<DynWriteSeek<'_>>,
    opts: SimpleFileOptions,
    path: &Path,
    zip_name: &str,
    is_jsonl: bool,
    total_bytes: &mut u64,
    entry_hashes: &mut BTreeMap<String, String>,
) -> Result<(), String> {
    let cap = super::backup::MAX_SANITIZED_PROJECT_JSON_BYTES;
    let file = fs::File::open(path).ctx_path("打开文件失败", path)?;
    let mut raw = Vec::new();
    std::io::Read::take(std::io::BufReader::new(file), cap.saturating_add(1))
        .read_to_end(&mut raw)
        .ctx_path("读取配置文件失败", path)?;
    let sanitized = if is_jsonl {
        sanitize_backup_jsonl_bytes(&raw, zip_name)?
    } else {
        sanitize_backup_json_bytes_preserving_clean(&raw, zip_name, true)?
    };
    *total_bytes = total_bytes.saturating_add(sanitized.len() as u64);
    if *total_bytes > super::backup::MAX_BACKUP_TOTAL_BYTES {
        return Err(format!(
            "安全拦截：备份导出总大小超过安全上限 {}",
            super::backup::MAX_BACKUP_TOTAL_BYTES
        ));
    }
    zip.start_file(zip_name, opts)
        .ctx("创建 zip 文件条目失败")?;
    zip.write_all(&sanitized).ctx("写入脱敏 zip 条目失败")?;
    let digest = format!("{:x}", Sha256::digest(&sanitized));
    entry_hashes.insert(zip_name.to_string(), digest);
    Ok(())
}

/// Recursively strips credential fields, proxyConfig, URL userinfo, and encrypted/vault reference strings from a JSON value.
pub fn sanitize_backup_json(val: &mut serde_json::Value) {
    match val {
        serde_json::Value::Object(map) => {
            map.retain(|k, v| {
                if is_sensitive_backup_key(k) {
                    return false;
                }
                if let serde_json::Value::String(s) = v {
                    if is_sensitive_string_value(s) {
                        return false;
                    }
                }
                true
            });
            for v in map.values_mut() {
                sanitize_backup_json(v);
            }
        }
        serde_json::Value::Array(arr) => {
            arr.retain(|item| match item {
                serde_json::Value::String(s) => !is_sensitive_string_value(s),
                _ => true,
            });
            for item in arr.iter_mut() {
                sanitize_backup_json(item);
            }
        }
        serde_json::Value::String(s) => {
            let trimmed = s.trim();
            if (trimmed.starts_with('{') && trimmed.ends_with('}'))
                || (trimmed.starts_with('[') && trimmed.ends_with(']'))
            {
                if let Ok(mut parsed) = serde_json::from_str::<serde_json::Value>(trimmed) {
                    sanitize_backup_json(&mut parsed);
                    if let Ok(cleaned) = serde_json::to_string(&parsed) {
                        *s = cleaned;
                        return;
                    }
                }
            }
            if let Some(cleaned) = strip_url_userinfo(s) {
                *s = cleaned;
            }
        }
        _ => {}
    }
}

/// Sanitizes top-level keys and embedded JSON-stringified payloads inside `local_storage_data`.
pub fn sanitize_local_storage_value(val: &mut serde_json::Value) {
    sanitize_backup_json(val);
    if let serde_json::Value::Object(map) = val {
        for v in map.values_mut() {
            if let serde_json::Value::String(raw_str) = v {
                let trimmed = raw_str.trim();
                if (trimmed.starts_with('{') && trimmed.ends_with('}'))
                    || (trimmed.starts_with('[') && trimmed.ends_with(']'))
                {
                    if let Ok(mut parsed) = serde_json::from_str::<serde_json::Value>(trimmed) {
                        sanitize_backup_json(&mut parsed);
                        if let Ok(cleaned) = serde_json::to_string(&parsed) {
                            *raw_str = cleaned;
                        }
                    }
                }
            }
        }
    }
}

/// Writes sanitized `global/app-state.json` and `global/local-storage.json` into the backup zip archive.
#[cfg(test)]
pub fn write_sanitized_global_entries(
    zip: &mut ZipWriter<DynWriteSeek<'_>>,
    opts: SimpleFileOptions,
    app_state_path: &Path,
    local_storage_data: &serde_json::Value,
    file_count: &mut usize,
    warnings: &mut Vec<String>,
) -> Result<(), String> {
    let mut hashes = BTreeMap::new();
    write_sanitized_global_entries_with_hashes(
        zip,
        opts,
        app_state_path,
        local_storage_data,
        file_count,
        warnings,
        &mut hashes,
    )
}

/// Writes sanitized `global/app-state.json` and `global/local-storage.json` into the backup zip archive
/// and records their SHA-256 digests in `entry_hashes`.
pub fn write_sanitized_global_entries_with_hashes(
    zip: &mut ZipWriter<DynWriteSeek<'_>>,
    opts: SimpleFileOptions,
    app_state_path: &Path,
    local_storage_data: &serde_json::Value,
    file_count: &mut usize,
    warnings: &mut Vec<String>,
    entry_hashes: &mut BTreeMap<String, String>,
) -> Result<(), String> {
    let state_bytes_opt = match fs::File::open(app_state_path) {
        Ok(file) => {
            let mut raw = Vec::new();
            std::io::Read::take(
                std::io::BufReader::new(file),
                super::backup::MAX_BACKUP_METADATA_BYTES.saturating_add(1),
            )
            .read_to_end(&mut raw)
            .ctx_fmt(format_args!(
                "读取 app-state.json 失败 ({})",
                app_state_path.display()
            ))?;
            if (raw.len() as u64) > super::backup::MAX_BACKUP_METADATA_BYTES {
                return Err(format!(
                    "安全拦截：app-state.json 超过元数据大小上限 {} 字节",
                    super::backup::MAX_BACKUP_METADATA_BYTES
                ));
            }
            Some(raw)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => {
            return Err(format!(
                "读取 app-state.json 失败 ({}): {e}",
                app_state_path.display()
            ));
        }
    };
    zip.start_file("global/app-state.json", opts)
        .ctx("创建 app-state zip 条目失败")?;
    if let Some(state_bytes) = state_bytes_opt {
        match serde_json::from_slice::<serde_json::Value>(&state_bytes) {
            Ok(mut state_val) => {
                sanitize_backup_json(&mut state_val);
                let sanitized_bytes =
                    serde_json::to_vec_pretty(&state_val).ctx("序列化脱敏 app-state 失败")?;
                zip.write_all(&sanitized_bytes)
                    .ctx("写入 app-state 到 zip 失败")?;
                entry_hashes.insert(
                    "global/app-state.json".to_string(),
                    format!("{:x}", Sha256::digest(&sanitized_bytes)),
                );
                *file_count += 1;
            }
            Err(e) => {
                zip.write_all(b"{}").ctx("写入空 app-state 失败")?;
                entry_hashes.insert(
                    "global/app-state.json".to_string(),
                    format!("{:x}", Sha256::digest(b"{}")),
                );
                warnings.push(format!(
                    "app-state.json 解析失败，已写入空对象以防明文凭据泄漏: {e}"
                ));
            }
        }
    } else {
        zip.write_all(b"{}").ctx("写入空 app-state 失败")?;
        entry_hashes.insert(
            "global/app-state.json".to_string(),
            format!("{:x}", Sha256::digest(b"{}")),
        );
        warnings.push("app-state.json 不存在，已写入空对象".into());
    }

    zip.start_file("global/local-storage.json", opts)
        .ctx("创建 local-storage zip 条目失败")?;
    let mut sanitized_ls = local_storage_data.clone();
    sanitize_local_storage_value(&mut sanitized_ls);
    let ls_json = serde_json::to_string_pretty(&sanitized_ls).ctx("序列化 localStorage 失败")?;
    zip.write_all(ls_json.as_bytes())
        .ctx("写入 local-storage 到 zip 失败")?;
    entry_hashes.insert(
        "global/local-storage.json".to_string(),
        format!("{:x}", Sha256::digest(ls_json.as_bytes())),
    );
    *file_count += 1;
    Ok(())
}

#[cfg(test)]
#[path = "backup_sanitize_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "backup_sanitize_w3c2_tests.rs"]
mod w3c2_tests;

#[cfg(test)]
#[path = "backup_sanitize_w3c3_tests.rs"]
mod w3c3_tests;

#[cfg(test)]
#[path = "backup_sanitize_w3c5_tests.rs"]
mod w3c5_tests;
