// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! Backup credential sanitization helpers (P0-1).
//!
//! Strips API keys, secrets, passwords, passphrases, auth/access/bearer tokens,
//! legacy `enc::v1::` ciphertexts, `vault::` pointer references, and local
//! device-fingerprint entries before packing `global/app-state.json` or
//! `global/local-storage.json` into a portable backup archive.

use std::fs;
use std::io::Write;
use std::path::Path;

use zip::write::SimpleFileOptions;
use zip::ZipWriter;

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
    if lower == "niko_buddy_fallback_fingerprint" {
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
        && words
            .iter()
            .any(|w| matches!(w.as_str(), "auth" | "access" | "refresh" | "session" | "bearer"))
}

fn is_sensitive_string_value(raw: &str) -> bool {
    let trimmed = raw.trim();
    trimmed.starts_with("enc::v1::") || trimmed.starts_with("vault::")
}

/// Recursively strips credential fields and encrypted/vault reference strings from a JSON value.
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
pub fn write_sanitized_global_entries<W: Write + std::io::Seek>(
    zip: &mut ZipWriter<W>,
    opts: SimpleFileOptions,
    app_state_path: &Path,
    local_storage_data: &serde_json::Value,
    file_count: &mut usize,
    warnings: &mut Vec<String>,
) -> Result<(), String> {
    zip.start_file("global/app-state.json", opts)
        .map_err(|e| format!("创建 app-state zip 条目失败: {e}"))?;
    if app_state_path.exists() {
        let state_bytes =
            fs::read(app_state_path).map_err(|e| format!("读取 app-state.json 失败: {e}"))?;
        match serde_json::from_slice::<serde_json::Value>(&state_bytes) {
            Ok(mut state_val) => {
                sanitize_backup_json(&mut state_val);
                let sanitized_bytes = serde_json::to_vec_pretty(&state_val)
                    .map_err(|e| format!("序列化脱敏 app-state 失败: {e}"))?;
                zip.write_all(&sanitized_bytes)
                    .map_err(|e| format!("写入 app-state 到 zip 失败: {e}"))?;
                *file_count += 1;
            }
            Err(e) => {
                zip.write_all(b"{}")
                    .map_err(|we| format!("写入空 app-state 失败: {we}"))?;
                warnings.push(format!(
                    "app-state.json 解析失败，已写入空对象以防明文凭据泄漏: {e}"
                ));
            }
        }
    } else {
        zip.write_all(b"{}")
            .map_err(|e| format!("写入空 app-state 失败: {e}"))?;
        warnings.push("app-state.json 不存在，已写入空对象".into());
    }

    zip.start_file("global/local-storage.json", opts)
        .map_err(|e| format!("创建 local-storage zip 条目失败: {e}"))?;
    let mut sanitized_ls = local_storage_data.clone();
    sanitize_local_storage_value(&mut sanitized_ls);
    let ls_json = serde_json::to_string_pretty(&sanitized_ls)
        .map_err(|e| format!("序列化 localStorage 失败: {e}"))?;
    zip.write_all(ls_json.as_bytes())
        .map_err(|e| format!("写入 local-storage 到 zip 失败: {e}"))?;
    *file_count += 1;
    Ok(())
}
