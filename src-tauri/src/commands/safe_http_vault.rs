// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! Strict vault credential injection helpers for `safe_http`.
//!
//! Resolves explicit `vault_auth` descriptors and inline `vault::llm-key:*` header/query
//! tokens inside Rust using `Zeroizing<String>` buffers, refusing plaintext non-loopback
//! HTTP and redacting injected query secrets from emitted `final_url` metadata.

use zeroize::Zeroizing;

use crate::err_ctx::{OptionCtxExt, ResultCtxExt};

use super::{is_loopback_http_hostname, SafeHttpVaultAuth};

pub(super) const MAX_VAULT_AUTH_PREFIX_LEN: usize = 32;
pub(super) const VAULT_TOKEN_PREFIX: &str = "vault::";
pub(super) const VAULT_AUTH_ALLOWED_HEADERS: &[&str] = &[
    "authorization",
    "x-api-key",
    "api-key",
    "x-goog-api-key",
    "x-auth-token",
];

type ResolvedInlineVault = (reqwest::Url, Vec<(String, String)>, Vec<Zeroizing<String>>);

pub(super) struct PreparedVaultAuth {
    pub(super) plaintext_loopback: bool,
    pub(super) injected_url_secrets: Vec<Zeroizing<String>>,
}

/// Strictly resolves a `vault_auth` descriptor into a `(header_name, header_value)` pair.
///
/// Fail-closed invariants:
/// 1. Only `llm-key:*` vault keys without control chars/whitespace/path separators are permitted.
/// 2. Only explicit auth header names (`VAULT_AUTH_ALLOWED_HEADERS`) are accepted.
/// 3. Optional `value_prefix` must be <= 32 bytes and contain no `\r`/`\n`/control characters.
/// 4. Missing/empty vault entries or invalid header characters fail without leaking plaintext.
pub(crate) fn resolve_vault_auth_header(
    auth: &SafeHttpVaultAuth,
) -> Result<(String, String), String> {
    let key = auth.vault_key.as_str();
    if !key.starts_with("llm-key:")
        || key.len() <= "llm-key:".len()
        || key.chars().any(|c| c.is_control() || c.is_whitespace())
        || key.contains('/')
        || key.contains('\\')
    {
        return Err(
            "[SEC-VAULT-AUTH] Rejected unauthorized or malformed vault_key (only 'llm-key:*' is allowed)."
                .to_string(),
        );
    }
    crate::credential_vault::validate_webview_vault_key(key)?;

    let normalized_header = auth.header_name.trim().to_ascii_lowercase();
    if !VAULT_AUTH_ALLOWED_HEADERS.contains(&normalized_header.as_str()) {
        let safe_name: String = auth
            .header_name
            .trim()
            .chars()
            .filter(|c| !c.is_control())
            .take(64)
            .collect();
        return Err(format!(
            "[SEC-VAULT-AUTH] Header '{safe_name}' is not allowed for vault_auth injection."
        ));
    }

    let prefix = match auth.value_prefix.as_deref() {
        Some(p) => {
            if p.len() > MAX_VAULT_AUTH_PREFIX_LEN
                || p.chars().any(|c| c == '\r' || c == '\n' || c.is_control())
            {
                return Err(
                    "[SEC-VAULT-AUTH] Invalid value_prefix (must be <= 32 bytes without control characters)."
                        .to_string(),
                );
            }
            p
        }
        None => "",
    };

    let secret = crate::credential_vault::vault_get_secret(key.to_string())
        .ctx("[SEC-VAULT-AUTH] Failed to read vault credential")?
        .filter(|s| !s.is_empty())
        .ok_or_fmt(format_args!(
            "[SEC-VAULT-AUTH] Vault credential '{key}' is missing or empty."
        ))?;
    if secret
        .chars()
        .any(|c| c == '\r' || c == '\n' || c.is_control())
    {
        return Err(
            "[SEC-VAULT-AUTH] Vault credential contains invalid header control characters."
                .to_string(),
        );
    }

    let header_value = format!("{prefix}{secret}");
    if reqwest::header::HeaderValue::from_str(&header_value).is_err() {
        return Err(
            "[SEC-VAULT-AUTH] Resolved vault credential cannot be encoded as a valid HTTP header value."
                .to_string(),
        );
    }
    Ok((normalized_header, header_value))
}

fn resolve_vault_key_for_proxy(raw_key: &str) -> Result<Zeroizing<String>, String> {
    let key = raw_key
        .trim()
        .strip_prefix(VAULT_TOKEN_PREFIX)
        .unwrap_or_else(|| raw_key.trim());
    if !key.starts_with("llm-key:")
        || key.len() <= "llm-key:".len()
        || key.chars().any(|c| c.is_control() || c.is_whitespace())
        || key.contains('/')
        || key.contains('\\')
    {
        return Err(
            "[SEC-VAULT-AUTH] Rejected unauthorized or malformed vault_key (only 'llm-key:*' is allowed)."
                .to_string(),
        );
    }
    crate::credential_vault::validate_webview_vault_key(key)?;
    let secret = crate::credential_vault::vault_get_secret(key.to_string())
        .ctx("[SEC-VAULT-AUTH] Failed to read vault credential")?
        .filter(|s| !s.is_empty())
        .ok_or_fmt(format_args!(
            "[SEC-VAULT-AUTH] Vault credential '{key}' is missing or empty."
        ))?;
    if secret
        .chars()
        .any(|c| c == '\r' || c == '\n' || c.is_control())
    {
        return Err(
            "[SEC-VAULT-AUTH] Vault credential contains invalid header control characters."
                .to_string(),
        );
    }
    Ok(Zeroizing::new(secret))
}

pub(super) fn resolve_header_value_vault_refs(
    header_name: &str,
    raw_val: &str,
) -> Result<Zeroizing<String>, String> {
    let normalized_header = header_name.trim().to_ascii_lowercase();
    if !VAULT_AUTH_ALLOWED_HEADERS.contains(&normalized_header.as_str()) {
        let safe_name: String = header_name
            .trim()
            .chars()
            .filter(|c| !c.is_control())
            .take(64)
            .collect();
        return Err(format!(
            "[SEC-VAULT-AUTH] Header '{safe_name}' is not allowed for inline vault:: injection."
        ));
    }
    let trimmed = raw_val.trim();
    if let Some(rest) = trimmed.strip_prefix(VAULT_TOKEN_PREFIX) {
        let secret = resolve_vault_key_for_proxy(rest)?;
        if reqwest::header::HeaderValue::from_str(secret.as_str()).is_err() {
            return Err(
                "[SEC-VAULT-AUTH] Resolved vault credential cannot be encoded as a valid HTTP header value."
                    .to_string(),
            );
        }
        return Ok(secret);
    }
    if let Some(pos) = trimmed.find(VAULT_TOKEN_PREFIX) {
        let prefix = &trimmed[..pos];
        let token_tail = &trimmed[pos + VAULT_TOKEN_PREFIX.len()..];
        let key_end = token_tail
            .find(|c: char| c.is_whitespace() || c == ',' || c == ';')
            .unwrap_or(token_tail.len());
        let vault_key = &token_tail[..key_end];
        let suffix = &token_tail[key_end..];
        if prefix.len() > MAX_VAULT_AUTH_PREFIX_LEN
            || prefix
                .chars()
                .any(|c| c == '\r' || c == '\n' || c.is_control())
        {
            return Err(
                "[SEC-VAULT-AUTH] Invalid inline vault:: prefix (must be <= 32 bytes without control characters)."
                    .to_string(),
            );
        }
        let secret = resolve_vault_key_for_proxy(vault_key)?;
        let resolved = Zeroizing::new(format!("{prefix}{}{suffix}", secret.as_str()));
        if resolved.contains(VAULT_TOKEN_PREFIX) {
            return Err(
                "[SEC-VAULT-AUTH] Multiple vault:: tokens in a single header are not permitted."
                    .to_string(),
            );
        }
        if reqwest::header::HeaderValue::from_str(resolved.as_str()).is_err() {
            return Err(
                "[SEC-VAULT-AUTH] Resolved vault credential cannot be encoded as a valid HTTP header value."
                    .to_string(),
            );
        }
        return Ok(resolved);
    }
    Ok(Zeroizing::new(raw_val.to_string()))
}

fn resolve_inline_vault_refs_in_headers_and_url(
    url: &reqwest::Url,
    headers: Vec<(String, String)>,
) -> Result<ResolvedInlineVault, String> {
    let mut resolved_secrets: Vec<Zeroizing<String>> = Vec::new();
    let mut updated_headers = Vec::with_capacity(headers.len());
    for (name, val) in headers {
        if val.contains(VAULT_TOKEN_PREFIX) {
            let resolved = resolve_header_value_vault_refs(&name, &val)?;
            updated_headers.push((name, resolved.as_str().to_string()));
        } else {
            updated_headers.push((name, val));
        }
    }
    let mut updated_url = url.clone();
    if url.query().is_some_and(|q| q.contains(VAULT_TOKEN_PREFIX)) {
        let pairs: Vec<(String, String)> = url
            .query_pairs()
            .map(|(k, v)| (k.into_owned(), v.into_owned()))
            .collect();
        let mut ser = updated_url.query_pairs_mut();
        ser.clear();
        for (k, v) in pairs {
            if let Some(rest) = v.strip_prefix(VAULT_TOKEN_PREFIX) {
                let secret = resolve_vault_key_for_proxy(rest)?;
                ser.append_pair(&k, secret.as_str());
                resolved_secrets.push(secret);
            } else if v.contains(VAULT_TOKEN_PREFIX) {
                return Err(
                    "[SEC-VAULT-AUTH] Embedded vault:: token inside query value must occupy the full parameter value."
                        .to_string(),
                );
            } else {
                ser.append_pair(&k, &v);
            }
        }
    }
    Ok((updated_url, updated_headers, resolved_secrets))
}

pub(super) fn redact_query_secrets_from_url(
    raw_url: &str,
    secrets: &[Zeroizing<String>],
) -> String {
    if secrets.is_empty() {
        return raw_url.to_string();
    }
    let mut out = raw_url.to_string();
    for secret in secrets {
        if !secret.is_empty() {
            out = out.replace(secret.as_str(), "[REDACTED]");
        }
    }
    out
}

fn apply_vault_auth_header(
    headers: &mut Vec<(String, String)>,
    header_name: String,
    header_value: String,
) {
    headers.retain(|(name, _)| !name.trim().eq_ignore_ascii_case(&header_name));
    headers.push((header_name, header_value));
}

pub(super) async fn prepare_request_vault_auth(
    vault_auth: Option<SafeHttpVaultAuth>,
    current_url: &mut reqwest::Url,
    current_headers: &mut Vec<(String, String)>,
) -> Result<PreparedVaultAuth, String> {
    let has_inline_header_vault = current_headers
        .iter()
        .any(|(_, v)| v.contains(VAULT_TOKEN_PREFIX));
    let has_inline_query_vault = current_url
        .query()
        .is_some_and(|q| q.contains(VAULT_TOKEN_PREFIX));
    let uses_any_vault = vault_auth.is_some() || has_inline_header_vault || has_inline_query_vault;
    let plaintext_loopback = if uses_any_vault {
        let is_https = current_url.scheme() == "https";
        let is_loopback = current_url
            .host_str()
            .is_some_and(is_loopback_http_hostname);
        if !is_https && !is_loopback {
            return Err(
                "[SEC-VAULT-AUTH] Refusing to send vault credentials over plaintext non-loopback HTTP (use https:// or a loopback host)."
                    .to_string(),
            );
        }
        !is_https
    } else {
        false
    };
    let mut injected_url_secrets: Vec<Zeroizing<String>> = Vec::new();
    if has_inline_header_vault || has_inline_query_vault {
        let url_snapshot = current_url.clone();
        let headers_snapshot = std::mem::take(current_headers);
        let (resolved_url, resolved_headers, url_secrets) =
            crate::panic_guard::run_guarded_blocking("safe_http_inline_vault", move || {
                resolve_inline_vault_refs_in_headers_and_url(&url_snapshot, headers_snapshot)
            })
            .await?;
        *current_url = resolved_url;
        *current_headers = resolved_headers;
        injected_url_secrets = url_secrets;
    }
    if let Some(auth) = vault_auth {
        let (hdr_name, hdr_val) =
            crate::panic_guard::run_guarded_blocking("safe_http_vault_auth", move || {
                resolve_vault_auth_header(&auth)
            })
            .await?;
        apply_vault_auth_header(current_headers, hdr_name, hdr_val);
    }
    Ok(PreparedVaultAuth {
        plaintext_loopback,
        injected_url_secrets,
    })
}
