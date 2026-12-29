// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

//! MCP 运行期原地 Token 热切换覆盖层、吊销摘要校验与通道密钥——自 `mcp_server/mod.rs` 拆分。

use super::http_guards::VerifiedAuth;
use super::{antigravity_config, auth, clipper_auth, session, ServerState};

/// 运行中原地 Token 热切换覆盖层（受 `RwLock` 守护，避免轮换时重启服务端与清空活跃会话表），
/// 并承载 Web Clipper 专属最小权限令牌与浏览器扩展白名单（G-23）。
pub(super) struct LiveTokenOverlay {
    pub(super) current: Option<auth::ProfileTokens>,
    pub(super) previous: Option<(auth::ProfileTokens, std::time::Instant)>,
    /// 最近轮换/吊销的旧令牌 SHA-256 摘要（仅存不可逆哈希，供 401 诊断区分 `TOKEN_REVOKED` 与 `TOKEN_MISMATCH`；上限 32 条）。
    pub(super) revoked_token_digests: Vec<[u8; 32]>,
    pub(super) clipper: Option<clipper_auth::ClipperLiveAuth>,
    pub(super) granted_scope_override: Option<session::SessionScope>,
}

const MAX_REVOKED_TOKEN_DIGESTS: usize = 32;

fn push_revoked_profile_token_digests(buf: &mut Vec<[u8; 32]>, tokens: &auth::ProfileTokens) {
    use sha2::{Digest, Sha256};
    for (_, raw) in tokens.entries() {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let digest: [u8; 32] = Sha256::digest(trimmed.as_bytes()).into();
        if !buf.iter().any(|existing| existing == &digest) {
            if buf.len() >= MAX_REVOKED_TOKEN_DIGESTS {
                buf.remove(0);
            }
            buf.push(digest);
        }
    }
}

/// 生成进程内 256-bit 随机通道鉴权密钥（仅驻留 Rust 内存，绝不落盘、绝不透传 WebView）。
pub(super) fn generate_embedded_channel_secret() -> String {
    format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    )
}

impl ServerState {
    /// 读取当前生效的 4 档 per-profile Bearer Token（原地热切换后立即反映新值）。
    pub(super) fn current_tokens(&self) -> auth::ProfileTokens {
        let guard = self.live_tokens.read().unwrap_or_else(|e| e.into_inner());
        if let Some(ref overlay) = *guard {
            if let Some(ref current) = overlay.current {
                return current.clone();
            }
        }
        self.tokens.clone()
    }

    /// 校验 `/mcp` 请求的 Authorization Bearer 头（仅接受 4 档 MCP profile 令牌与未过期宽限令牌；
    /// 绝不接受 Web Clipper 专属令牌）。
    pub(in crate::mcp_server) fn authenticate_bearer(
        &self,
        auth_header: Option<&str>,
        now: std::time::Instant,
    ) -> Option<VerifiedAuth> {
        let guard = self.live_tokens.read().unwrap_or_else(|e| e.into_inner());
        let (current, previous) = match *guard {
            Some(ref overlay) => (
                overlay.current.as_ref().unwrap_or(&self.tokens),
                overlay.previous.as_ref().or(self.previous_tokens.as_ref()),
            ),
            None => (&self.tokens, self.previous_tokens.as_ref()),
        };
        if let Some(token_profile) = auth::authenticate_authorization(auth_header, current) {
            return Some(VerifiedAuth {
                token_profile,
                used_grace_token: false,
                grace_remaining_secs: None,
            });
        }
        if let Some((prev_tokens, expires_at)) = previous {
            if now < *expires_at {
                if let Some(token_profile) =
                    auth::authenticate_authorization(auth_header, prev_tokens)
                {
                    let remaining = expires_at.saturating_duration_since(now).as_secs().max(1);
                    return Some(VerifiedAuth {
                        token_profile,
                        used_grace_token: true,
                        grace_remaining_secs: Some(remaining),
                    });
                }
            }
        }
        None
    }

    /// 计算当前生效服务令牌的 8 位 SHA-256 指纹前缀（供 401 诊断使用，绝不返回明文 Token）。
    pub(in crate::mcp_server) fn server_token_fingerprint_prefix(
        &self,
        profile: Option<session::ToolProfile>,
    ) -> String {
        let tokens = self.current_tokens();
        match profile {
            Some(p) => antigravity_config::token_fingerprint_prefix(tokens.token_for(p)),
            None => tokens.combined_fingerprint().chars().take(8).collect(),
        }
    }

    /// 常量时间检测被拒的 Bearer Token 是否命中已轮换/已吊销的旧令牌（用于在 401 响应中区分 `TOKEN_REVOKED` 与 `TOKEN_MISMATCH`）。
    pub(in crate::mcp_server) fn matches_revoked_token(&self, auth_header: Option<&str>) -> bool {
        use sha2::{Digest, Sha256};
        use subtle::ConstantTimeEq;

        let Some(provided) = auth::parse_bearer(auth_header) else {
            return false;
        };
        let provided_digest: [u8; 32] = Sha256::digest(provided.as_bytes()).into();
        let guard = self.live_tokens.read().unwrap_or_else(|e| e.into_inner());
        let mut matched = false;
        if let Some((ref prev_tokens, _)) = self.previous_tokens {
            if auth::authenticate_authorization(auth_header, prev_tokens).is_some() {
                matched = true;
            }
        }
        if let Some(ref overlay) = *guard {
            if let Some((ref prev_tokens, _)) = overlay.previous {
                if auth::authenticate_authorization(auth_header, prev_tokens).is_some() {
                    matched = true;
                }
            }
            for digest in &overlay.revoked_token_digests {
                if bool::from(provided_digest.ct_eq(digest)) {
                    matched = true;
                }
            }
        }
        matched
    }

    /// 读取当前生效的服务端权限域（原地热切换后立即反映新值）。
    pub(crate) fn current_granted_scope(&self) -> session::SessionScope {
        let guard = self.live_tokens.read().unwrap_or_else(|e| e.into_inner());
        if let Some(ref overlay) = *guard {
            if let Some(scope) = overlay.granted_scope_override {
                return scope;
            }
        }
        self.granted_scope
    }

    /// 运行中原地热切换服务端权限域（零停服、零断连，保留现有 Token 与 Clipper 覆盖状态）。
    pub(super) fn set_granted_scope_in_place(&self, next: session::SessionScope) {
        let mut guard = self.live_tokens.write().unwrap_or_else(|e| e.into_inner());
        match *guard {
            Some(ref mut overlay) => overlay.granted_scope_override = Some(next),
            None => {
                *guard = Some(LiveTokenOverlay {
                    current: None,
                    previous: None,
                    revoked_token_digests: Vec::new(),
                    clipper: None,
                    granted_scope_override: Some(next),
                });
            }
        }
    }

    /// 运行中原地热切换 MCP 4 档 Token 并开启平滑宽限窗（保留 Clipper 专属鉴权状态与权限域热覆写）。
    pub(super) fn rotate_tokens_in_place(&self, new_tokens: auth::ProfileTokens, grace_secs: u64) {
        self.sessions.update_token_fingerprints(&new_tokens);
        let mut guard = self.live_tokens.write().unwrap_or_else(|e| e.into_inner());
        let prev = match *guard {
            Some(ref overlay) => overlay
                .current
                .clone()
                .unwrap_or_else(|| self.tokens.clone()),
            None => self.tokens.clone(),
        };
        let mut revoked_digests = guard
            .as_mut()
            .map(|overlay| std::mem::take(&mut overlay.revoked_token_digests))
            .unwrap_or_default();
        push_revoked_profile_token_digests(&mut revoked_digests, &prev);
        let existing_clipper = guard.as_mut().and_then(|overlay| overlay.clipper.take());
        let existing_scope_override = guard
            .as_ref()
            .and_then(|overlay| overlay.granted_scope_override);
        let previous = (grace_secs > 0).then(|| {
            (
                prev,
                std::time::Instant::now() + std::time::Duration::from_secs(grace_secs),
            )
        });
        *guard = Some(LiveTokenOverlay {
            current: Some(new_tokens),
            previous,
            revoked_token_digests: revoked_digests,
            clipper: existing_clipper,
            granted_scope_override: existing_scope_override,
        });
    }

    /// 停服/急停时立即清除宽限窗 Token（含 MCP 与 Clipper 宽限令牌）。
    pub(super) fn clear_grace_tokens(&self) {
        let mut guard = self.live_tokens.write().unwrap_or_else(|e| e.into_inner());
        if let Some(ref mut overlay) = *guard {
            if let Some((prev_tokens, _)) = overlay.previous.take() {
                push_revoked_profile_token_digests(
                    &mut overlay.revoked_token_digests,
                    &prev_tokens,
                );
            }
            if let Some(ref mut clipper) = overlay.clipper {
                clipper.clear_grace();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, RwLock};
    use std::time::{Duration, Instant};

    fn make_state() -> ServerState {
        ServerState {
            tokens: auth::ProfileTokens {
                writer_sub: "writer-v1".to_string(),
                reviewer: "reviewer-v1".to_string(),
                architect: "architect-v1".to_string(),
                full_legacy: "full-v1".to_string(),
            },
            previous_tokens: None,
            live_tokens: RwLock::new(None),
            embedded_channel_secret: generate_embedded_channel_secret(),
            port: 0,
            registry: Arc::new(crate::mcp_server::tools::build_registry()),
            ctx: Arc::new(crate::mcp_server::tools::ToolContext::for_test()),
            sessions: Arc::new(session::SessionRegistry::new()),
            trusted_workspaces: Arc::new(
                crate::mcp_server::trusted_workspaces::TrustedWorkspacesStore::in_memory(),
            ),
            granted_scope: session::SessionScope::Read,
            revoked: std::sync::atomic::AtomicBool::new(false),
            rate_limiter: crate::mcp_server::RateLimiter::default_policy(),
        }
    }

    #[test]
    fn token_rotation_grace_window_revocation_and_scope_override() {
        let state = make_state();
        let now = Instant::now();

        let v1_auth = state
            .authenticate_bearer(Some("Bearer writer-v1"), now)
            .expect("initial token authenticates");
        assert_eq!(v1_auth.token_profile, session::ToolProfile::WriterSub);
        assert!(!v1_auth.used_grace_token);
        assert!(!state.matches_revoked_token(Some("Bearer writer-v1")));
        assert_eq!(state.server_token_fingerprint_prefix(None).len(), 8);

        let v2 = auth::ProfileTokens {
            writer_sub: "writer-v2".to_string(),
            reviewer: "reviewer-v2".to_string(),
            architect: "architect-v2".to_string(),
            full_legacy: "full-v2".to_string(),
        };
        state.rotate_tokens_in_place(v2, 60);

        let v2_auth = state
            .authenticate_bearer(Some("Bearer writer-v2"), Instant::now())
            .expect("new token authenticates");
        assert!(!v2_auth.used_grace_token);

        let grace_auth = state
            .authenticate_bearer(Some("Bearer writer-v1"), Instant::now())
            .expect("old token authenticates during grace window");
        assert!(grace_auth.used_grace_token);
        assert!(grace_auth.grace_remaining_secs.is_some());

        // 宽限过期后拒绝，但可精确识别为 revoked。
        let after_grace = Instant::now() + Duration::from_secs(120);
        assert!(state
            .authenticate_bearer(Some("Bearer writer-v1"), after_grace)
            .is_none());
        assert!(state.matches_revoked_token(Some("Bearer writer-v1")));
        assert!(!state.matches_revoked_token(Some("Bearer unknown-token")));

        // 急停清宽限后立即失效。
        state.clear_grace_tokens();
        assert!(state
            .authenticate_bearer(Some("Bearer writer-v1"), Instant::now())
            .is_none());
        assert!(state.matches_revoked_token(Some("Bearer writer-v1")));

        // 原地权限域热切换。
        assert_eq!(state.current_granted_scope(), session::SessionScope::Read);
        state.set_granted_scope_in_place(session::SessionScope::Full);
        assert_eq!(state.current_granted_scope(), session::SessionScope::Full);
    }
}
