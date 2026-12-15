//! Bearer token 鉴权（4 档 per-profile 独立令牌，D1/D3）。
//!
//! 四条设计约束：
//!
//! 1. **OS 凭据库是唯一权威真源，绝不落盘到 `app-state.json` 或应用数据区**。
//!    4 个 profile 令牌分别存入既有 `credential_vault`（Windows Credential Manager /
//!    macOS Keychain / Linux Secret Service）下受 WebView 禁止访问的保留前缀
//!    `mcp-server:bearer-token:<profile>`；`app-state.json` 虽会对 API key 等敏感字段做本地
//!    AES-256-GCM 加密（`enc::v1::`），但控制面凭据不得落入应用配置目录或数据区。
//!    唯一的受控落盘副本是用户显式触发（或首次遗留迁移 / Token 轮换同步）写入且经
//!    当前用户 ACL（`0600` / 当前用户 SID）保护的 `~/.gemini/config/mcp_config.json`，
//!    用于外部 Antigravity IDE MCP 客户端携带对应 profile 令牌鉴权（见 `antigravity_config.rs`）。
//! 2. **4 档独立令牌与遗留键彻底退役（D3）**。`writer-sub` / `reviewer` / `architect` /
//!    `full-legacy` 各自持有独立 244-bit CSPRNG 令牌；旧共享键 `mcp-server:bearer-token`
//!    绝不复用作 `full-legacy`，升级检测到遗留键时生成 4 枚全新独立令牌后删除遗留键。
//! 3. **全量定长比对（无短路侧信道）**。`authenticate_authorization` 每次都对全部 4 个
//!    profile 令牌做定长比对且绝不因提前命中而短路；空预期令牌或重复命中一律 fail-closed。
//! 4. **轮换即吊销**。`rotate_profile_tokens` 原子生成并写入 4 枚新令牌后旧令牌立即失效，
//!    不需要额外的黑名单——因为服务端每次请求都拿当前 `ProfileTokens` 比对。

use crate::credential_vault::{vault_delete_secret, vault_get_secret, vault_put_secret};

use super::session::ToolProfile;

/// 已退役的遗留单 token 逻辑键（升级迁移时自动删除，绝不复用作 `full-legacy`）。
pub const LEGACY_TOKEN_VAULT_KEY: &str = "mcp-server:bearer-token";

/// 兼容常量别名，指向已退役的遗留单 token 键。
pub const TOKEN_VAULT_KEY: &str = LEGACY_TOKEN_VAULT_KEY;

/// 各 `ToolProfile` 独立 Bearer token 在 OS 凭据库中的逻辑键（均位于 `mcp-server:` 保留命名空间内）。
pub const WRITER_SUB_TOKEN_VAULT_KEY: &str = "mcp-server:bearer-token:writer-sub";
pub const REVIEWER_TOKEN_VAULT_KEY: &str = "mcp-server:bearer-token:reviewer";
pub const ARCHITECT_TOKEN_VAULT_KEY: &str = "mcp-server:bearer-token:architect";
pub const FULL_LEGACY_TOKEN_VAULT_KEY: &str = "mcp-server:bearer-token:full-legacy";

/// 返回指定 `ToolProfile` 对应的 OS 凭据库逻辑键。
pub fn vault_key_for_profile(profile: ToolProfile) -> &'static str {
    match profile {
        ToolProfile::WriterSub => WRITER_SUB_TOKEN_VAULT_KEY,
        ToolProfile::Reviewer => REVIEWER_TOKEN_VAULT_KEY,
        ToolProfile::Architect => ARCHITECT_TOKEN_VAULT_KEY,
        ToolProfile::FullLegacy => FULL_LEGACY_TOKEN_VAULT_KEY,
    }
}

/// 4 档 per-profile MCP Bearer token 集合。
///
/// 安全不变量：
/// - 刻意不派生 `Serialize`，防止意外返回给 WebView；
/// - 手动实现 `Debug` 脱敏全部 4 个字段，防止日志泄漏任何明文 token。
#[derive(Clone, PartialEq, Eq)]
pub struct ProfileTokens {
    pub writer_sub: String,
    pub reviewer: String,
    pub architect: String,
    pub full_legacy: String,
}

impl std::fmt::Debug for ProfileTokens {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ProfileTokens")
            .field("writer_sub", &"<redacted>")
            .field("reviewer", &"<redacted>")
            .field("architect", &"<redacted>")
            .field("full_legacy", &"<redacted>")
            .finish()
    }
}

impl ProfileTokens {
    /// 读取指定 `ToolProfile` 对应的 Bearer token 明文引用。
    pub fn token_for(&self, profile: ToolProfile) -> &str {
        match profile {
            ToolProfile::WriterSub => &self.writer_sub,
            ToolProfile::Reviewer => &self.reviewer,
            ToolProfile::Architect => &self.architect,
            ToolProfile::FullLegacy => &self.full_legacy,
        }
    }

    /// 按固定规范顺序（`writer-sub`, `reviewer`, `architect`, `full-legacy`）枚举全部 4 个条目。
    pub fn entries(&self) -> [(ToolProfile, &str); 4] {
        [
            (ToolProfile::WriterSub, self.writer_sub.as_str()),
            (ToolProfile::Reviewer, self.reviewer.as_str()),
            (ToolProfile::Architect, self.architect.as_str()),
            (ToolProfile::FullLegacy, self.full_legacy.as_str()),
        ]
    }

    /// 转为可选槽位视图（供 `build_profile_token_statuses` 复用）。
    pub fn to_slots(&self) -> ProfileTokenSlots {
        ProfileTokenSlots {
            writer_sub: (!self.writer_sub.trim().is_empty()).then(|| self.writer_sub.clone()),
            reviewer: (!self.reviewer.trim().is_empty()).then(|| self.reviewer.clone()),
            architect: (!self.architect.trim().is_empty()).then(|| self.architect.clone()),
            full_legacy: (!self.full_legacy.trim().is_empty()).then(|| self.full_legacy.clone()),
        }
    }

    /// fail-closed 校验全部 4 个 token 均非空且两两互异（错误信息绝不泄露明文）。
    pub fn validate(&self) -> Result<(), String> {
        let entries = self.entries();
        for (profile, raw) in entries {
            if raw.trim().is_empty() {
                return Err(format!(
                    "[mcp_server] refusing to start without a bearer token for profile `{}`",
                    profile.as_str()
                ));
            }
        }
        for i in 0..entries.len() {
            for j in (i + 1)..entries.len() {
                if tokens_match(entries[i].1, entries[j].1)
                    || tokens_match(entries[i].1.trim(), entries[j].1.trim())
                {
                    return Err(
                        "[mcp_server] duplicate bearer tokens across MCP profiles are forbidden"
                            .to_string(),
                    );
                }
            }
        }
        Ok(())
    }

    /// 计算全部 4 档 token 的规范域分离 SHA-256 十六进制联合指纹（固定顺序，任一档变动即变化）。
    pub fn combined_fingerprint(&self) -> String {
        let mut payload = Vec::new();
        payload.extend_from_slice(b"niko-buddy:mcp-profile-tokens:v1");
        for (profile, token) in self.entries() {
            payload.push(0);
            payload.extend_from_slice(profile.as_str().as_bytes());
            payload.push(b'=');
            payload.extend_from_slice(&(token.len() as u64).to_be_bytes());
            payload.push(b':');
            payload.extend_from_slice(token.as_bytes());
        }
        super::writes::sha256_hex(&payload)
    }
}

/// 凭据库中 4 档 token 的只读快照（未配置时各槽位可为 `None`；手动脱敏 `Debug`）。
#[derive(Clone, Default, PartialEq, Eq)]
pub struct ProfileTokenSlots {
    pub writer_sub: Option<String>,
    pub reviewer: Option<String>,
    pub architect: Option<String>,
    pub full_legacy: Option<String>,
}

impl std::fmt::Debug for ProfileTokenSlots {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ProfileTokenSlots")
            .field(
                "writer_sub",
                &self.writer_sub.as_ref().map(|_| "<redacted>"),
            )
            .field("reviewer", &self.reviewer.as_ref().map(|_| "<redacted>"))
            .field("architect", &self.architect.as_ref().map(|_| "<redacted>"))
            .field(
                "full_legacy",
                &self.full_legacy.as_ref().map(|_| "<redacted>"),
            )
            .finish()
    }
}

impl ProfileTokenSlots {
    pub fn token_for(&self, profile: ToolProfile) -> Option<&str> {
        match profile {
            ToolProfile::WriterSub => self.writer_sub.as_deref(),
            ToolProfile::Reviewer => self.reviewer.as_deref(),
            ToolProfile::Architect => self.architect.as_deref(),
            ToolProfile::FullLegacy => self.full_legacy.as_deref(),
        }
    }
}

/// 生成一个新的 bearer token（64 个十六进制字符）。
///
/// 熵来源：两次 `Uuid::new_v4()`，各 122 bit 随机，合计 244 bit。uuid v4 底层走
/// `getrandom`（CSPRNG），因此不需要为此单独引入 `rand`。
pub fn generate_token() -> String {
    format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    )
}

/// 从 `Authorization` 头里取出 bearer token 值。
///
/// 只接受 `Bearer <token>`（大小写不敏感的前缀），其它形式一律 `None`。
pub fn parse_bearer(header: Option<&str>) -> Option<&str> {
    let raw = header?;
    let (scheme, value) = raw.split_once(' ')?;
    if !scheme.eq_ignore_ascii_case("bearer") {
        return None;
    }
    let value = value.trim();
    if value.is_empty() {
        None
    } else {
        Some(value)
    }
}

/// 定长比较：不因首个不同字节提前返回。
pub fn tokens_match(provided: &str, expected: &str) -> bool {
    let a = provided.as_bytes();
    let b = expected.as_bytes();
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for i in 0..a.len() {
        diff |= a[i] ^ b[i];
    }
    diff == 0
}

/// 校验 `Authorization` 头是否通过。空白 `expected` 一律拒绝（fail-closed）。
pub fn verify_authorization(header: Option<&str>, expected: &str) -> bool {
    if expected.is_empty() {
        return false;
    }
    match parse_bearer(header) {
        Some(provided) => tokens_match(provided, expected),
        None => false,
    }
}

/// 校验 `Authorization` 头并返回命中的 `ToolProfile`（D1）。
///
/// 安全不变量：
/// - 始终定长比对全部 4 个 profile token（绝不因首个命中提前返回）；
/// - 空预期 token 视为不匹配（fail-closed）；
/// - 若超过 1 个 profile token 同时命中（配置异常/重复 token），强制 fail-closed 返回 `None`。
pub fn authenticate_authorization(
    header: Option<&str>,
    tokens: &ProfileTokens,
) -> Option<ToolProfile> {
    let provided = parse_bearer(header)?;
    let mut matched_profile: Option<ToolProfile> = None;
    let mut match_count: u8 = 0;

    for (profile, expected) in tokens.entries() {
        let is_non_empty = !expected.is_empty();
        let eq = tokens_match(provided, expected);
        if is_non_empty & eq {
            matched_profile = Some(profile);
            match_count = match_count.saturating_add(1);
        }
    }

    if match_count == 1 {
        matched_profile
    } else {
        None
    }
}

/// 串行化 token 读取/生成/轮换操作，防止并发调用各自生成不同 token 造成覆盖竞态。
static TOKEN_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn generate_distinct_profile_tokens(forbidden: Option<&str>) -> Result<ProfileTokens, String> {
    let mut generated: Vec<String> = Vec::with_capacity(4);
    for _ in 0..4 {
        let mut next = None;
        for _ in 0..8 {
            let candidate = generate_token();
            let hits_forbidden = forbidden.is_some_and(|f| tokens_match(&candidate, f));
            let hits_prev = generated.iter().any(|prev| tokens_match(&candidate, prev));
            if !hits_forbidden && !hits_prev {
                next = Some(candidate);
                break;
            }
        }
        let tok = next.ok_or_else(|| {
            "[mcp_server] failed to generate distinct profile bearer tokens".to_string()
        })?;
        generated.push(tok);
    }
    let tokens = ProfileTokens {
        writer_sub: generated[0].clone(),
        reviewer: generated[1].clone(),
        architect: generated[2].clone(),
        full_legacy: generated[3].clone(),
    };
    tokens.validate()?;
    Ok(tokens)
}

fn ensure_profile_tokens_with<G, P, D>(
    mut get: G,
    mut put: P,
    mut delete: D,
) -> Result<(ProfileTokens, bool), String>
where
    G: FnMut(String) -> Result<Option<String>, String>,
    P: FnMut(String, String) -> Result<String, String>,
    D: FnMut(String) -> Result<bool, String>,
{
    let _guard = TOKEN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let legacy_opt = get(LEGACY_TOKEN_VAULT_KEY.to_string())?;
    let migrated_from_legacy = legacy_opt.is_some();
    let legacy_secret = legacy_opt
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let mut existing: [Option<String>; 4] = [None, None, None, None];
    for (idx, profile) in ToolProfile::ALL.iter().enumerate() {
        existing[idx] =
            get(vault_key_for_profile(*profile).to_string())?.filter(|s| !s.trim().is_empty());
    }

    // fail-closed：若已有 profile token 之间重复或与遗留共享 token 冲突，拒绝静默放行。
    for i in 0..4 {
        if let Some(ref tok) = existing[i] {
            if legacy_secret.is_some_and(|legacy| tokens_match(tok.trim(), legacy)) {
                return Err(
                    "[mcp_server] profile bearer token collides with retired legacy token; rotate tokens to recover"
                        .to_string(),
                );
            }
            for other in existing.iter().skip(i + 1).flatten() {
                if tokens_match(tok, other) || tokens_match(tok.trim(), other.trim()) {
                    return Err(
                        "[mcp_server] duplicate bearer tokens detected across MCP profiles; rotate tokens to recover"
                            .to_string(),
                    );
                }
            }
        }
    }

    let mut resolved: [String; 4] = [String::new(), String::new(), String::new(), String::new()];
    for (idx, profile) in ToolProfile::ALL.iter().enumerate() {
        if let Some(val) = existing[idx].take() {
            resolved[idx] = val;
            continue;
        }
        let mut next = None;
        for _ in 0..8 {
            let candidate = generate_token();
            let hits_legacy = legacy_secret.is_some_and(|legacy| tokens_match(&candidate, legacy));
            let hits_resolved = resolved[..idx]
                .iter()
                .any(|prev| tokens_match(&candidate, prev));
            let hits_existing = existing[(idx + 1)..]
                .iter()
                .flatten()
                .any(|prev| tokens_match(&candidate, prev));
            if !hits_legacy && !hits_resolved && !hits_existing {
                next = Some(candidate);
                break;
            }
        }
        let tok = next.ok_or_else(|| {
            "[mcp_server] failed to generate distinct profile bearer token".to_string()
        })?;
        let _ = put(vault_key_for_profile(*profile).to_string(), tok.clone())?;
        resolved[idx] = tok;
    }

    let [writer_sub, reviewer, architect, full_legacy] = resolved;
    let tokens = ProfileTokens {
        writer_sub,
        reviewer,
        architect,
        full_legacy,
    };
    tokens.validate()?;

    if migrated_from_legacy {
        let _ = delete(LEGACY_TOKEN_VAULT_KEY.to_string())?;
    }

    Ok((tokens, migrated_from_legacy))
}

fn rotate_profile_tokens_with<P, D>(mut put: P, mut delete: D) -> Result<ProfileTokens, String>
where
    P: FnMut(String, String) -> Result<String, String>,
    D: FnMut(String) -> Result<bool, String>,
{
    let _guard = TOKEN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let tokens = generate_distinct_profile_tokens(None)?;
    for (profile, tok) in tokens.entries() {
        let _ = put(vault_key_for_profile(profile).to_string(), tok.to_string())?;
    }
    // 轮换同时清理任何残留的遗留单 token 键。
    let _ = delete(LEGACY_TOKEN_VAULT_KEY.to_string());
    Ok(tokens)
}

fn read_profile_tokens_locked_with<G>(mut get: G) -> Result<ProfileTokenSlots, String>
where
    G: FnMut(String) -> Result<Option<String>, String>,
{
    let _guard = TOKEN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut read_slot = |profile: ToolProfile| -> Result<Option<String>, String> {
        Ok(get(vault_key_for_profile(profile).to_string())?.filter(|s| !s.trim().is_empty()))
    };
    Ok(ProfileTokenSlots {
        writer_sub: read_slot(ToolProfile::WriterSub)?,
        reviewer: read_slot(ToolProfile::Reviewer)?,
        architect: read_slot(ToolProfile::Architect)?,
        full_legacy: read_slot(ToolProfile::FullLegacy)?,
    })
}

/// 读取现有 4 档 per-profile token；缺失的档位生成新 64-hex CSPRNG 值写入凭据库，
/// 若检测到遗留 `mcp-server:bearer-token` 则彻底删除（绝不复用作 `full-legacy`）并返回 `migrated_from_legacy = true`。
///
/// 凭据库不可用时返回 `Err`——上层据此把「外部控制」降级为不可用，
/// **不得**退化成"没有 token 也放行"。
pub fn ensure_profile_tokens() -> Result<(ProfileTokens, bool), String> {
    ensure_profile_tokens_with(vault_get_secret, vault_put_secret, vault_delete_secret)
}

/// 在 `TOKEN_LOCK` 保护下读取当前 4 档 token 快照（供脱敏状态查询与轮换严格串行）。
pub fn read_profile_tokens_locked() -> Result<ProfileTokenSlots, String> {
    read_profile_tokens_locked_with(vault_get_secret)
}

/// 原子轮换全部 4 档 token：生成 4 枚全新互异值写入凭据库，旧值立即失效。
pub fn rotate_profile_tokens() -> Result<ProfileTokens, String> {
    rotate_profile_tokens_with(vault_put_secret, vault_delete_secret)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generated_token_is_64_hex_chars() {
        let t = generate_token();
        assert_eq!(t.len(), 64, "两次 uuid v4 simple 拼起来应为 64 字符");
        assert!(t.chars().all(|c| c.is_ascii_hexdigit()));
    }

    #[test]
    fn generated_tokens_differ() {
        assert_ne!(generate_token(), generate_token());
    }

    #[test]
    fn parse_bearer_accepts_canonical_form() {
        assert_eq!(parse_bearer(Some("Bearer abc123")), Some("abc123"));
        assert_eq!(parse_bearer(Some("bearer abc123")), Some("abc123"));
        assert_eq!(parse_bearer(Some("BEARER  abc123 ")), Some("abc123"));
    }

    #[test]
    fn parse_bearer_rejects_other_schemes_and_junk() {
        assert_eq!(parse_bearer(Some("Basic abc")), None);
        assert_eq!(parse_bearer(Some("Bearer")), None);
        assert_eq!(parse_bearer(Some("Bearer ")), None);
        assert_eq!(parse_bearer(Some("abc123")), None);
        assert_eq!(parse_bearer(None), None);
    }

    #[test]
    fn tokens_match_is_exact() {
        assert!(tokens_match("abc", "abc"));
        assert!(!tokens_match("abc", "abd"));
        assert!(!tokens_match("abc", "abcd"));
        assert!(!tokens_match("", "abc"));
    }

    #[test]
    fn verify_rejects_empty_expected_token() {
        // fail-closed：没有配置 token 时不能变成"人人可进"。
        assert!(!verify_authorization(Some("Bearer anything"), ""));
    }

    #[test]
    fn verify_end_to_end() {
        let expected = generate_token();
        let header = format!("Bearer {expected}");
        assert!(verify_authorization(Some(&header), &expected));
        assert!(!verify_authorization(Some("Bearer deadbeef"), &expected));
        assert!(!verify_authorization(None, &expected));
    }

    #[test]
    fn token_lock_serializes_concurrent_ensure_rotate_and_read() {
        use std::collections::HashMap;
        use std::sync::{Arc, Barrier, Mutex};
        let store = Arc::new(Mutex::new(HashMap::<String, String>::new()));
        let put_count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let barrier = Arc::new(Barrier::new(4));

        let mut handles = Vec::new();
        for _ in 0..4 {
            let store_c = Arc::clone(&store);
            let count_c = Arc::clone(&put_count);
            let barrier_c = Arc::clone(&barrier);
            handles.push(std::thread::spawn(move || {
                barrier_c.wait();
                ensure_profile_tokens_with(
                    |k| Ok(store_c.lock().unwrap().get(&k).cloned()),
                    |k, v| {
                        std::thread::sleep(std::time::Duration::from_millis(5));
                        count_c.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        store_c.lock().unwrap().insert(k, v);
                        Ok(String::new())
                    },
                    |k| Ok(store_c.lock().unwrap().remove(&k).is_some()),
                )
                .unwrap()
            }));
        }

        let results: Vec<(ProfileTokens, bool)> =
            handles.into_iter().map(|h| h.join().unwrap()).collect();
        // 4 个并发线程只应写入 1 轮（共 4 个 profile 键），绝不重复覆盖。
        assert_eq!(put_count.load(std::sync::atomic::Ordering::SeqCst), 4);
        for (tokens, migrated) in &results {
            assert_eq!(tokens, &results[0].0);
            assert!(!migrated);
        }

        let rotated = rotate_profile_tokens_with(
            |k, v| {
                store.lock().unwrap().insert(k, v);
                Ok(String::new())
            },
            |k| Ok(store.lock().unwrap().remove(&k).is_some()),
        )
        .unwrap();
        assert_ne!(rotated.writer_sub, results[0].0.writer_sub);
        assert_ne!(rotated.reviewer, results[0].0.reviewer);
        assert_ne!(rotated.architect, results[0].0.architect);
        assert_ne!(rotated.full_legacy, results[0].0.full_legacy);

        let snapshot =
            read_profile_tokens_locked_with(|k| Ok(store.lock().unwrap().get(&k).cloned()))
                .unwrap();
        assert_eq!(
            snapshot.writer_sub.as_deref(),
            Some(rotated.writer_sub.as_str())
        );
        assert_eq!(
            snapshot.reviewer.as_deref(),
            Some(rotated.reviewer.as_str())
        );
        assert_eq!(
            snapshot.architect.as_deref(),
            Some(rotated.architect.as_str())
        );
        assert_eq!(
            snapshot.full_legacy.as_deref(),
            Some(rotated.full_legacy.as_str())
        );
    }

    #[test]
    fn ensure_profile_tokens_retires_legacy_key_without_reusing_as_full_legacy() {
        use std::cell::RefCell;
        use std::collections::{HashMap, HashSet};
        let store = RefCell::new(HashMap::<String, String>::new());
        let legacy_val = "legacy_shared_token_0123456789abcdef0123456789abcdef0123456789ab";
        store
            .borrow_mut()
            .insert(LEGACY_TOKEN_VAULT_KEY.to_string(), legacy_val.to_string());

        let (tokens, migrated) = ensure_profile_tokens_with(
            |k| Ok(store.borrow().get(&k).cloned()),
            |k, v| {
                store.borrow_mut().insert(k, v);
                Ok(String::new())
            },
            |k| Ok(store.borrow_mut().remove(&k).is_some()),
        )
        .expect("migration from legacy key should succeed");

        assert!(
            migrated,
            "first upgrade off legacy key must signal migration"
        );
        assert!(
            !store.borrow().contains_key(LEGACY_TOKEN_VAULT_KEY),
            "legacy shared key must be deleted after migration"
        );
        let mut seen = HashSet::new();
        for (profile, tok) in tokens.entries() {
            assert_eq!(tok.len(), 64, "{profile:?} token must be 64-hex CSPRNG");
            assert!(tok.chars().all(|c| c.is_ascii_hexdigit()));
            assert_ne!(
                tok, legacy_val,
                "{profile:?} must NEVER reuse retired legacy token"
            );
            assert!(seen.insert(tok), "all 4 profile tokens must be distinct");
            assert_eq!(
                store
                    .borrow()
                    .get(vault_key_for_profile(profile))
                    .map(String::as_str),
                Some(tok)
            );
        }

        // 第二次调用幂等返回同一组 4 档 token，且 migrated_from_legacy = false。
        let (again, migrated_again) = ensure_profile_tokens_with(
            |k| Ok(store.borrow().get(&k).cloned()),
            |k, v| {
                store.borrow_mut().insert(k, v);
                Ok(String::new())
            },
            |k| Ok(store.borrow_mut().remove(&k).is_some()),
        )
        .expect("idempotent ensure");
        assert!(!migrated_again);
        assert_eq!(again, tokens);
    }

    #[test]
    fn ensure_profile_tokens_fails_closed_on_duplicate_vault_tokens() {
        use std::cell::RefCell;
        use std::collections::HashMap;
        let store = RefCell::new(HashMap::<String, String>::new());
        let dup = generate_token();
        store
            .borrow_mut()
            .insert(WRITER_SUB_TOKEN_VAULT_KEY.to_string(), dup.clone());
        store
            .borrow_mut()
            .insert(REVIEWER_TOKEN_VAULT_KEY.to_string(), dup.clone());

        let err = ensure_profile_tokens_with(
            |k| Ok(store.borrow().get(&k).cloned()),
            |k, v| {
                store.borrow_mut().insert(k, v);
                Ok(String::new())
            },
            |k| Ok(store.borrow_mut().remove(&k).is_some()),
        )
        .expect_err("duplicate tokens in vault must fail closed");
        assert!(!err.contains(&dup), "error must never leak raw token");
    }

    #[test]
    fn authenticate_authorization_resolves_all_four_profiles_and_fails_closed_on_duplicates_or_empty(
    ) {
        let tokens = ProfileTokens {
            writer_sub: generate_token(),
            reviewer: generate_token(),
            architect: generate_token(),
            full_legacy: generate_token(),
        };

        for (profile, tok) in tokens.entries() {
            let hdr = format!("Bearer {tok}");
            assert_eq!(
                authenticate_authorization(Some(&hdr), &tokens),
                Some(profile)
            );
        }
        assert_eq!(
            authenticate_authorization(Some("Bearer wrong"), &tokens),
            None
        );
        assert_eq!(authenticate_authorization(None, &tokens), None);

        // 空 token 必须 fail-closed
        let empty = ProfileTokens {
            writer_sub: String::new(),
            reviewer: String::new(),
            architect: String::new(),
            full_legacy: String::new(),
        };
        assert_eq!(
            authenticate_authorization(Some("Bearer anything"), &empty),
            None
        );

        // 重复 token 必须 fail-closed 返回 None（绝不静默归属任一档位）
        let dup = generate_token();
        let collided = ProfileTokens {
            writer_sub: dup.clone(),
            reviewer: dup.clone(),
            architect: generate_token(),
            full_legacy: generate_token(),
        };
        assert!(collided.validate().is_err());
        assert_eq!(
            authenticate_authorization(Some(&format!("Bearer {dup}")), &collided),
            None
        );

        // Debug 输出不得泄露明文，combined_fingerprint 任一档变动即变化
        let dbg_str = format!("{tokens:?}");
        for (_, tok) in tokens.entries() {
            assert!(!dbg_str.contains(tok), "ProfileTokens Debug leaked token");
        }
        let fp1 = tokens.combined_fingerprint();
        assert_eq!(fp1.len(), 64);
        let mut modified = tokens.clone();
        modified.reviewer = generate_token();
        assert_ne!(fp1, modified.combined_fingerprint());
        // 交换两个档位的 token 也必须改变联合指纹（域分离顺序敏感）
        let mut swapped = tokens.clone();
        std::mem::swap(&mut swapped.writer_sub, &mut swapped.reviewer);
        assert_ne!(fp1, swapped.combined_fingerprint());
    }
}
