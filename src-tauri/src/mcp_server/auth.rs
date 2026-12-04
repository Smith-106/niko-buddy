//! Bearer token 鉴权。
//!
//! 三条设计约束：
//!
//! 1. **token 只进 OS 凭据库，绝不落盘到 `app-state.json` 或任何配置文件**。
//!    它落在既有 `credential_vault`（Windows Credential Manager / macOS Keychain /
//!    Linux Secret Service）里；`app-state.json` 虽会对 API key 等敏感字段做本地
//!    AES-256-GCM 加密（`enc::v1::`），但整体仍是本地 JSON 配置文件，且控制面
//!    凭据不得落入配置目录或数据区——按方案 C-009「凭据不出应用边界」必须严格
//!    隔离在 OS 凭据库内。
//! 2. **比对用定长比较**。token 是本机回环上唯一的一道门，逐字节提前返回会给出
//!    计时侧信道；虽然攻击面很小，但没有理由留这个洞。
//! 3. **轮换即吊销**。`rotate_token` 换新值后旧 token 立即失效，不需要额外的
//!    黑名单——因为服务端每次请求都拿「当前 token」比对，而不是缓存历史。

use crate::credential_vault::{vault_get_secret, vault_put_secret};

/// token 在凭据库里的逻辑键。
pub const TOKEN_VAULT_KEY: &str = "mcp-server:bearer-token";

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

/// 串行化 token 读取/生成/轮换操作，防止并发调用各自生成不同 token 造成覆盖竞态。
static TOKEN_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn ensure_token_with<G, P>(get: G, put: P) -> Result<String, String>
where
    G: FnOnce(String) -> Result<Option<String>, String>,
    P: FnOnce(String, String) -> Result<String, String>,
{
    let _guard = TOKEN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    match get(TOKEN_VAULT_KEY.to_string())? {
        Some(existing) if !existing.is_empty() => Ok(existing),
        _ => {
            let token = generate_token();
            let _ = put(TOKEN_VAULT_KEY.to_string(), token.clone())?;
            Ok(token)
        }
    }
}

fn rotate_token_with<P>(put: P) -> Result<String, String>
where
    P: FnOnce(String, String) -> Result<String, String>,
{
    let _guard = TOKEN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let token = generate_token();
    let _ = put(TOKEN_VAULT_KEY.to_string(), token.clone())?;
    Ok(token)
}

fn read_token_locked_with<G>(get: G) -> Result<Option<String>, String>
where
    G: FnOnce(String) -> Result<Option<String>, String>,
{
    let _guard = TOKEN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    get(TOKEN_VAULT_KEY.to_string())
}

/// 读取现有 token；不存在则生成并写入凭据库。
///
/// 凭据库不可用时返回 `Err`——上层据此把「外部控制」降级为不可用，
/// **不得**退化成"没有 token 也放行"。
pub fn ensure_token() -> Result<String, String> {
    ensure_token_with(vault_get_secret, vault_put_secret)
}

/// 在 `TOKEN_LOCK` 保护下读取当前 token（供状态查询与轮换严格串行）。
pub fn read_token_locked() -> Result<Option<String>, String> {
    read_token_locked_with(vault_get_secret)
}

/// 轮换 token：生成新值写入凭据库，返回新值。旧值立即失效。
pub fn rotate_token() -> Result<String, String> {
    rotate_token_with(vault_put_secret)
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
        use std::sync::{Arc, Barrier, Mutex};
        let store = Arc::new(Mutex::new(None::<String>));
        let put_count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let barrier = Arc::new(Barrier::new(4));

        let mut handles = Vec::new();
        for _ in 0..4 {
            let store_c = Arc::clone(&store);
            let count_c = Arc::clone(&put_count);
            let barrier_c = Arc::clone(&barrier);
            handles.push(std::thread::spawn(move || {
                barrier_c.wait();
                ensure_token_with(
                    |_| Ok(store_c.lock().unwrap().clone()),
                    |_, v| {
                        std::thread::sleep(std::time::Duration::from_millis(15));
                        count_c.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        *store_c.lock().unwrap() = Some(v);
                        Ok(String::new())
                    },
                )
                .unwrap()
            }));
        }

        let results: Vec<String> = handles.into_iter().map(|h| h.join().unwrap()).collect();
        assert_eq!(put_count.load(std::sync::atomic::Ordering::SeqCst), 1);
        for tok in &results {
            assert_eq!(tok, &results[0]);
        }

        let rotated = rotate_token_with(|_, v| {
            *store.lock().unwrap() = Some(v);
            Ok(String::new())
        })
        .unwrap();
        assert_ne!(rotated, results[0]);
        let snapshot = read_token_locked_with(|_| Ok(store.lock().unwrap().clone())).unwrap();
        assert_eq!(snapshot.as_deref(), Some(rotated.as_str()));
    }
}
