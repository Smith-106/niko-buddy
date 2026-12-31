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

type ResolvedInlineVault = (
    reqwest::Url,
    Vec<(String, String)>,
    Vec<Zeroizing<String>>,
    Vec<String>,
);

pub(super) struct PreparedVaultAuth {
    pub(super) plaintext_loopback: bool,
    pub(super) injected_url_secrets: Vec<Zeroizing<String>>,
    pub(super) injected_query_param_names: Vec<String>,
}

/// Strictly resolves a `vault_auth` descriptor into a `(header_name, header_value)` pair.
///
/// Fail-closed invariants:
/// 1. Only `llm-key:*` vault keys without control chars/whitespace/path separators are permitted.
/// 2. Only explicit auth header names (`VAULT_AUTH_ALLOWED_HEADERS`) are accepted.
/// 3. Optional `value_prefix` must be <= 32 bytes and contain no `\r`/`\n`/control characters.
/// 4. Missing/empty vault entries or invalid header characters fail without leaking plaintext.
#[cfg(test)]
pub(crate) fn resolve_vault_auth_header(
    auth: &SafeHttpVaultAuth,
) -> Result<(String, String), String> {
    let (header_name, header_value, _secret) = resolve_vault_auth_header_with_secret(auth)?;
    Ok((header_name, header_value))
}

fn resolve_vault_auth_header_with_secret(
    auth: &SafeHttpVaultAuth,
) -> Result<(String, String, Zeroizing<String>), String> {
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
    Ok((normalized_header, header_value, Zeroizing::new(secret)))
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

#[cfg(test)]
pub(super) fn resolve_header_value_vault_refs(
    header_name: &str,
    raw_val: &str,
) -> Result<Zeroizing<String>, String> {
    let (resolved, _secret) = resolve_header_value_vault_refs_with_secret(header_name, raw_val)?;
    Ok(resolved)
}

fn resolve_header_value_vault_refs_with_secret(
    header_name: &str,
    raw_val: &str,
) -> Result<(Zeroizing<String>, Option<Zeroizing<String>>), String> {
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
        let secret_copy = Zeroizing::new(secret.as_str().to_string());
        return Ok((secret, Some(secret_copy)));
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
        return Ok((resolved, Some(secret)));
    }
    Ok((Zeroizing::new(raw_val.to_string()), None))
}

fn resolve_inline_vault_refs_in_headers_and_url(
    url: &reqwest::Url,
    headers: Vec<(String, String)>,
) -> Result<ResolvedInlineVault, String> {
    let mut resolved_secrets: Vec<Zeroizing<String>> = Vec::new();
    let mut injected_query_param_names: Vec<String> = Vec::new();
    let mut updated_headers = Vec::with_capacity(headers.len());
    for (name, val) in headers {
        if val.contains(VAULT_TOKEN_PREFIX) {
            let (resolved, raw_secret) = resolve_header_value_vault_refs_with_secret(&name, &val)?;
            if let Some(secret) = raw_secret {
                resolved_secrets.push(secret);
            }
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
                if !injected_query_param_names
                    .iter()
                    .any(|existing| existing == &k)
                {
                    injected_query_param_names.push(k);
                }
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
    Ok((
        updated_url,
        updated_headers,
        resolved_secrets,
        injected_query_param_names,
    ))
}

fn percent_encode_rfc3986(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len() * 3);
    for &b in raw.as_bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn replace_case_insensitive_percent_encoded(mut text: String, encoded: &str) -> String {
    if encoded.is_empty() {
        return text;
    }
    let lower_enc = encoded.to_ascii_lowercase();
    if lower_enc != encoded {
        text = text.replace(&lower_enc, "[REDACTED]");
    }
    text.replace(encoded, "[REDACTED]")
}

#[cfg(test)]
pub(super) fn redact_query_secrets_from_url(
    raw_url: &str,
    secrets: &[Zeroizing<String>],
) -> String {
    redact_query_secrets_from_url_with_params(raw_url, secrets, &[])
}

pub(super) fn redact_query_secrets_from_url_with_params(
    raw_url: &str,
    secrets: &[Zeroizing<String>],
    injected_param_names: &[String],
) -> String {
    if secrets.is_empty() && injected_param_names.is_empty() {
        return raw_url.to_string();
    }
    let mut out = if let Ok(mut parsed) = reqwest::Url::parse(raw_url) {
        if parsed.query().is_some() {
            let pairs: Vec<(String, String)> = parsed
                .query_pairs()
                .map(|(k, v)| (k.into_owned(), v.into_owned()))
                .collect();
            let mut rebuilt_parts: Vec<String> = Vec::with_capacity(pairs.len());
            for (k, v) in pairs {
                let enc_k: String = url::form_urlencoded::byte_serialize(k.as_bytes()).collect();
                let is_injected_param = injected_param_names.iter().any(|p| p == &k);
                let contains_secret = secrets
                    .iter()
                    .any(|s| !s.is_empty() && v.contains(s.as_str()));
                if is_injected_param {
                    rebuilt_parts.push(format!("{enc_k}=[REDACTED]"));
                } else if contains_secret {
                    let mut clean_v = v;
                    for s in secrets {
                        if !s.is_empty() {
                            clean_v = clean_v.replace(s.as_str(), "[REDACTED]");
                        }
                    }
                    let enc_v: String =
                        url::form_urlencoded::byte_serialize(clean_v.as_bytes()).collect();
                    rebuilt_parts.push(format!(
                        "{enc_k}={}",
                        enc_v.replace("%5BREDACTED%5D", "[REDACTED]")
                    ));
                } else {
                    let enc_v: String =
                        url::form_urlencoded::byte_serialize(v.as_bytes()).collect();
                    rebuilt_parts.push(format!("{enc_k}={enc_v}"));
                }
            }
            parsed.set_query(Some(&rebuilt_parts.join("&")));
        }
        parsed.to_string()
    } else {
        raw_url.to_string()
    };

    for secret in secrets {
        if secret.is_empty() {
            continue;
        }
        let form_encoded: String =
            url::form_urlencoded::byte_serialize(secret.as_bytes()).collect();
        let rfc3986_encoded = percent_encode_rfc3986(secret.as_str());
        let form_pct20 = form_encoded.replace('+', "%20");
        out = replace_case_insensitive_percent_encoded(out, &form_encoded);
        out = replace_case_insensitive_percent_encoded(out, &form_pct20);
        out = replace_case_insensitive_percent_encoded(out, &rfc3986_encoded);
        out = out.replace(secret.as_str(), "[REDACTED]");
    }
    out
}

/// Strips vault-injected or secret-bearing query parameters when a 3xx redirect crosses origins.
pub(super) fn strip_credential_query_params_on_cross_origin_redirect(
    next_url: &mut reqwest::Url,
    secrets: &[Zeroizing<String>],
    injected_param_names: &[String],
) {
    if (secrets.is_empty() && injected_param_names.is_empty()) || next_url.query().is_none() {
        return;
    }
    let pairs: Vec<(String, String)> = next_url
        .query_pairs()
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect();
    let kept: Vec<(String, String)> = pairs
        .into_iter()
        .filter(|(k, v)| {
            let is_injected = injected_param_names.iter().any(|p| p == k);
            let carries_secret = secrets
                .iter()
                .any(|s| !s.is_empty() && v.contains(s.as_str()));
            !is_injected && !carries_secret
        })
        .collect();
    if kept.is_empty() {
        next_url.set_query(None);
    } else {
        let mut ser = next_url.query_pairs_mut();
        ser.clear();
        for (k, v) in kept {
            ser.append_pair(&k, &v);
        }
    }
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
    let mut injected_query_param_names: Vec<String> = Vec::new();
    if has_inline_header_vault || has_inline_query_vault {
        let url_snapshot = current_url.clone();
        let headers_snapshot = std::mem::take(current_headers);
        let (resolved_url, resolved_headers, url_secrets, param_names) =
            crate::panic_guard::run_guarded_blocking("safe_http_inline_vault", move || {
                resolve_inline_vault_refs_in_headers_and_url(&url_snapshot, headers_snapshot)
            })
            .await?;
        *current_url = resolved_url;
        *current_headers = resolved_headers;
        injected_url_secrets = url_secrets;
        injected_query_param_names = param_names;
    }
    if let Some(auth) = vault_auth {
        let (hdr_name, hdr_val, raw_secret) =
            crate::panic_guard::run_guarded_blocking("safe_http_vault_auth", move || {
                resolve_vault_auth_header_with_secret(&auth)
            })
            .await?;
        injected_url_secrets.push(raw_secret);
        apply_vault_auth_header(current_headers, hdr_name, hdr_val);
    }
    Ok(PreparedVaultAuth {
        plaintext_loopback,
        injected_url_secrets,
        injected_query_param_names,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::sync::{Arc, Mutex};

    #[derive(Default)]
    struct UnitMemoryVault {
        entries: Mutex<HashMap<(String, String), String>>,
    }

    impl crate::credential_vault::VaultBackend for UnitMemoryVault {
        fn set(&self, service: &str, account: &str, secret: &str) -> Result<(), String> {
            let mut guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
            guard.insert(
                (service.to_string(), account.to_string()),
                secret.to_string(),
            );
            Ok(())
        }

        fn get(&self, service: &str, account: &str) -> Result<Option<String>, String> {
            let guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
            Ok(guard
                .get(&(service.to_string(), account.to_string()))
                .cloned())
        }

        fn delete(&self, service: &str, account: &str) -> Result<bool, String> {
            let mut guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
            Ok(guard
                .remove(&(service.to_string(), account.to_string()))
                .is_some())
        }
    }

    struct UnitVaultGuard;

    impl UnitVaultGuard {
        fn install() -> Self {
            crate::credential_vault::__set_test_backend(Some(Arc::new(UnitMemoryVault::default())));
            Self
        }
    }

    impl Drop for UnitVaultGuard {
        fn drop(&mut self) {
            crate::credential_vault::__set_test_backend(None);
        }
    }

    #[test]
    fn direct_resolve_inline_header_pushes_secret_and_redacts_percent_encoded_url() {
        let _vault_lock = crate::credential_vault::vault_test_serial();
        let _vault_guard = UnitVaultGuard::install();
        let key = format!("llm-key:unit-vault-{}", uuid::Uuid::new_v4().simple());
        let secret_val = "sk-ab+cd/ef=gh:ij%20kl";
        crate::credential_vault::vault_put_secret(key.clone(), secret_val.to_string())
            .expect("seed vault");

        let url = reqwest::Url::parse(&format!(
            "https://api.example.com/v1/models?key=vault::{key}&other=plain"
        ))
        .unwrap();
        let headers = vec![
            ("Authorization".to_string(), format!("Bearer vault::{key}")),
            ("X-Trace".to_string(), "ok".to_string()),
        ];

        let (resolved_url, resolved_headers, resolved_secrets, param_names) =
            resolve_inline_vault_refs_in_headers_and_url(&url, headers).expect("resolve inline");
        assert_eq!(param_names, vec!["key".to_string()]);
        // Both header and query resolved secrets are tracked (#202.15)
        assert!(
            resolved_secrets.len() >= 2,
            "both header and query secrets must be tracked"
        );
        assert!(resolved_headers
            .iter()
            .any(|(k, v)| k == "Authorization" && v == &format!("Bearer {secret_val}")));

        // URL now carries percent-encoded secret (%2B / %2F / %3D / %3A / %2520)
        assert!(
            resolved_url.as_str().contains("%2B") || resolved_url.as_str().contains("%2F"),
            "expected percent-encoded query secret in {}",
            resolved_url.as_str()
        );

        let redacted = redact_query_secrets_from_url_with_params(
            resolved_url.as_str(),
            &resolved_secrets,
            &param_names,
        );
        assert!(!redacted.contains("sk-ab"), "leaked secret in {redacted}");
        assert!(!redacted.contains("%2B"), "leaked encoded + in {redacted}");
        assert!(!redacted.contains("%2F"), "leaked encoded / in {redacted}");
        assert!(
            redacted.contains("key=[REDACTED]"),
            "expected redacted key param in {redacted}"
        );
        assert!(
            redacted.contains("other=plain"),
            "non-secret param should survive: {redacted}"
        );

        // Also test standalone redact_query_secrets_from_url without param_names (e.g. echoed header secret)
        let echoed_url = format!(
            "https://api.example.com/cb?echo={}",
            url::form_urlencoded::byte_serialize(secret_val.as_bytes()).collect::<String>()
        );
        let redacted_echo = redact_query_secrets_from_url(&echoed_url, &resolved_secrets);
        assert!(
            !redacted_echo.contains("sk-ab") && redacted_echo.contains("[REDACTED]"),
            "echoed percent-encoded header secret must be redacted: {redacted_echo}"
        );

        // Cross-origin 3xx redirect strips credential query params (#164.3)
        let mut redirect_url = resolved_url.clone();
        strip_credential_query_params_on_cross_origin_redirect(
            &mut redirect_url,
            &resolved_secrets,
            &param_names,
        );
        assert_eq!(
            redirect_url.as_str(),
            "https://api.example.com/v1/models?other=plain"
        );

        let _ = crate::credential_vault::vault_delete_secret(key);
    }

    #[test]
    fn direct_vault_auth_validation_rejects_unauthorized_keys_headers_and_multi_tokens() {
        let _vault_lock = crate::credential_vault::vault_test_serial();
        let _vault_guard = UnitVaultGuard::install();
        let key = format!("llm-key:unit-hdr-{}", uuid::Uuid::new_v4().simple());
        crate::credential_vault::vault_put_secret(key.clone(), "tok-123".to_string())
            .expect("seed vault");

        // Reject unauthorized header
        assert!(
            resolve_header_value_vault_refs("X-Evil-Header", &format!("vault::{key}")).is_err()
        );
        // Reject multiple vault:: tokens
        assert!(resolve_header_value_vault_refs(
            "Authorization",
            &format!("Bearer vault::{key} vault::{key}")
        )
        .is_err());
        // Reject non-llm-key prefix
        assert!(resolve_vault_auth_header(&SafeHttpVaultAuth {
            vault_key: "sync-token:abc".to_string(),
            header_name: "Authorization".to_string(),
            value_prefix: Some("Bearer ".to_string()),
        })
        .is_err());
        // Reject embedded vault:: inside query value
        let bad_url =
            reqwest::Url::parse(&format!("https://api.example.com/?q=prefix-vault::{key}"))
                .unwrap();
        assert!(resolve_inline_vault_refs_in_headers_and_url(&bad_url, vec![]).is_err());

        let _ = crate::credential_vault::vault_delete_secret(key);
    }
}
