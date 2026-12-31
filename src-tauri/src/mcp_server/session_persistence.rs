// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! 本地回环 MCP 会话元数据零密文持久化（Issue #54）。
//!
//! ## 安全不变量
//! - 仅持久化非敏感会话元数据与签发 Token 的 64 位 SHA-256 摘要（`token_fingerprint`），
//!   **绝不落盘任何明文 Bearer Token**；
//! - 重启回水时强制比对当前生效 Bearer Token 的 SHA-256 指纹：Token 一旦轮换或吊销，
//!   旧会话元数据自动失效、绝不复活；
//! - 回水时强制校验 D1 `ToolProfile` 权限上限，并将权限域收敛至当前服务端 `granted_scope`；
//! - 拒绝符号链接/重解析点，落盘统一走 `write_atomic_physical_bytes`。

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

use axum::http::{HeaderMap, StatusCode};
use axum::response::IntoResponse;
use serde_json::json;

use crate::err_ctx::lock_recover;

use super::auth::ProfileTokens;
#[cfg(test)]
use super::http_guards::resolve_mcp_session_context_with_options;
use super::http_guards::{
    audit_user_agent, detect_tool_naming_style, rejected_bearer_fingerprint, McpSessionOutcome,
    EXTERNAL_GLOBAL_BUCKET,
};
#[cfg(test)]
use super::protocol::JsonRpcRequest;
use super::session::{
    evict_expired_locked, now_ms, SessionInfo, SessionRegistry, SessionScope, SessionTable,
    ToolExposureMode, ToolNamingStyle, ToolProfile, ValidateSessionOutcome, MAX_SESSIONS,
    SESSION_IDLE_TTL_MS,
};
use super::trusted_workspaces::TrustedWorkspacesStore;
use super::writes::sha256_hex;
use super::ServerState;

pub const MCP_SESSIONS_FILENAME: &str = "mcp-sessions.json";

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedSessionRecord {
    id: String,
    scope: SessionScope,
    profile: ToolProfile,
    token_profile: ToolProfile,
    token_fingerprint: String,
    #[serde(default)]
    tool_naming: ToolNamingStyle,
    #[serde(default)]
    exposure_mode: ToolExposureMode,
    connected_at: u64,
    last_call_at: u64,
    calls: u64,
    #[serde(default)]
    full_granted: bool,
    #[serde(default)]
    auto_granted: bool,
    #[serde(default)]
    client_name: Option<String>,
    #[serde(default)]
    client_version: Option<String>,
    #[serde(default)]
    bound_project_path: Option<String>,
    #[serde(default)]
    project_generation: u64,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedSessionsEnvelope {
    version: u32,
    sessions: Vec<PersistedSessionRecord>,
    /// #138.P2a: 跨重启持久化已吊销会话墓碑，防止旧 `DELETE /mcp` 会话复活。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    revoked_ids: Vec<String>,
}

const REHYDRATE_EVICT_MIN_IDLE_MS: u64 = 60_000;
const MAX_PERSISTED_REVOKED_IDS: usize = 512;

#[derive(Debug, Clone)]
struct TokenFingerprints {
    writer_sub: String,
    reviewer: String,
    architect: String,
    full_legacy: String,
}

impl TokenFingerprints {
    fn from_tokens(tokens: &ProfileTokens) -> Self {
        Self {
            writer_sub: sha256_hex(tokens.writer_sub.as_bytes()),
            reviewer: sha256_hex(tokens.reviewer.as_bytes()),
            architect: sha256_hex(tokens.architect.as_bytes()),
            full_legacy: sha256_hex(tokens.full_legacy.as_bytes()),
        }
    }

    fn get(&self, profile: ToolProfile) -> &str {
        match profile {
            ToolProfile::WriterSub => &self.writer_sub,
            ToolProfile::Reviewer => &self.reviewer,
            ToolProfile::Architect => &self.architect,
            ToolProfile::FullLegacy => &self.full_legacy,
        }
    }
}

/// 进程内零密文会话持久化句柄。
pub(crate) struct SessionPersistence {
    app_data_dir: PathBuf,
    fingerprints: Mutex<TokenFingerprints>,
    /// #202.4: 串行化落盘锁 + 已提交单调快照序号，防止并发乱序旧快照覆写磁盘新态。
    write_seq_lock: Mutex<u64>,
}

/// 将持久化会话的权限域与当前服务端 `granted_scope` 取安全下界（能力交集）：
/// - `Read < {Settings, Project} < Auto < Full`，`Settings` 与 `Project` 互不蕴含，交集退回 `Read`；
/// - 保证重启后旧 `Read` 会话绝不会在 `Auto`/`Full` 服务端下提权，也不会越过当前服务端授权上限。
fn clamp_restored_scope(persisted: SessionScope, granted: SessionScope) -> SessionScope {
    match (persisted, granted) {
        (SessionScope::Read, _) | (_, SessionScope::Read) => SessionScope::Read,
        (SessionScope::Full, other) | (other, SessionScope::Full) => other,
        (SessionScope::Auto, other) | (other, SessionScope::Auto) => other,
        (SessionScope::Settings, SessionScope::Settings) => SessionScope::Settings,
        (SessionScope::Project, SessionScope::Project) => SessionScope::Project,
        (SessionScope::Settings, SessionScope::Project)
        | (SessionScope::Project, SessionScope::Settings) => SessionScope::Read,
    }
}

/// 回水时按 `TrustedWorkspacesStore` 重新校验历史 `bound_project_path`；
/// 若白名单不可用、路径已撤销信任或校验失败，一律 fail-closed 清空并记录告警。
fn validate_restored_bound_project_path(
    session_id: &str,
    bound_project_path: Option<String>,
    trusted: Option<&TrustedWorkspacesStore>,
) -> Option<String> {
    let raw_path = bound_project_path?;
    let trimmed = raw_path.trim();
    if trimmed.is_empty() {
        return None;
    }
    let short_id = &session_id[..session_id.len().min(8)];
    let Some(store) = trusted else {
        log::warn!(
            "[mcp_server] clearing persisted bound_project_path for session {short_id}: trusted workspaces store unavailable"
        );
        return None;
    };
    match store.is_path_trusted_or_child(Path::new(trimmed)) {
        Ok(true) => Some(raw_path),
        Ok(false) => {
            log::warn!(
                "[mcp_server] clearing persisted bound_project_path for session {short_id}: path is no longer in trusted workspaces"
            );
            None
        }
        Err(err) => {
            log::warn!(
                "[mcp_server] clearing persisted bound_project_path for session {short_id}: trusted workspace validation failed ({err})"
            );
            None
        }
    }
}

impl SessionPersistence {
    pub(crate) fn new(app_data_dir: PathBuf, tokens: &ProfileTokens) -> Self {
        Self {
            app_data_dir,
            fingerprints: Mutex::new(TokenFingerprints::from_tokens(tokens)),
            write_seq_lock: Mutex::new(0),
        }
    }

    pub(crate) fn update_tokens(&self, tokens: &ProfileTokens) {
        let mut guard = lock_recover(&self.fingerprints);
        *guard = TokenFingerprints::from_tokens(tokens);
    }

    fn file_path(&self) -> PathBuf {
        self.app_data_dir.join(MCP_SESSIONS_FILENAME)
    }

    /// 启动时从 `app_data_dir/mcp-sessions.json` 安全回水仍有效且与当前 Token 匹配的会话。
    #[cfg(test)]
    pub(crate) fn load_valid_sessions(
        &self,
        granted_scope: SessionScope,
        now_ms: u64,
    ) -> HashMap<String, SessionInfo> {
        self.load_valid_sessions_and_revoked(granted_scope, now_ms)
            .0
    }

    pub(crate) fn load_valid_sessions_and_revoked(
        &self,
        granted_scope: SessionScope,
        now_ms: u64,
    ) -> (HashMap<String, SessionInfo>, HashSet<String>) {
        let trusted_config_path = self.app_data_dir.join("trusted-workspaces.json");
        let trusted_store = match TrustedWorkspacesStore::load_or_new_with_protected_dirs(
            trusted_config_path,
            vec![self.app_data_dir.clone()],
        ) {
            Ok(store) => Some(store),
            Err(err) => {
                log::warn!(
                    "[mcp_server] failed to load trusted workspaces while restoring persisted sessions (fail-closed, clearing bound_project_path): {err}"
                );
                None
            }
        };
        self.load_valid_sessions_with_trusted(granted_scope, now_ms, trusted_store.as_ref())
    }

    fn load_valid_sessions_with_trusted(
        &self,
        granted_scope: SessionScope,
        now_ms: u64,
        trusted: Option<&TrustedWorkspacesStore>,
    ) -> (HashMap<String, SessionInfo>, HashSet<String>) {
        let path = self.file_path();
        if crate::agent_gate_policy::assert_no_symlink_or_reparse_in_scope(
            &path,
            Some(&self.app_data_dir),
        )
        .is_err()
        {
            return (HashMap::new(), HashSet::new());
        }
        let Ok(meta) = std::fs::symlink_metadata(&path) else {
            return (HashMap::new(), HashSet::new());
        };
        if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta) || !meta.is_file()
        {
            return (HashMap::new(), HashSet::new());
        }
        let Ok(raw) = std::fs::read_to_string(&path) else {
            return (HashMap::new(), HashSet::new());
        };
        let Ok(envelope) = serde_json::from_str::<PersistedSessionsEnvelope>(&raw) else {
            return (HashMap::new(), HashSet::new());
        };
        if envelope.version != 1 {
            return (HashMap::new(), HashSet::new());
        }
        let revoked_ids: HashSet<String> = envelope
            .revoked_ids
            .into_iter()
            .filter(|id| uuid::Uuid::parse_str(id).is_ok())
            .take(MAX_PERSISTED_REVOKED_IDS)
            .collect();
        let fps = lock_recover(&self.fingerprints).clone();
        let mut restored = HashMap::new();
        for rec in envelope.sessions {
            if restored.len() >= MAX_SESSIONS {
                break;
            }
            if rec.id.trim().is_empty()
                || uuid::Uuid::parse_str(&rec.id).is_err()
                || revoked_ids.contains(&rec.id)
            {
                continue;
            }
            if now_ms.saturating_sub(rec.last_call_at) >= SESSION_IDLE_TTL_MS {
                continue;
            }
            if rec.token_fingerprint != fps.get(rec.token_profile) {
                continue;
            }
            if rec
                .token_profile
                .permits_requested_profile(Some(rec.profile))
                .is_err()
            {
                continue;
            }
            let effective_scope = clamp_restored_scope(rec.scope, granted_scope);
            let effective_full = rec.full_granted && effective_scope == SessionScope::Full;
            let effective_auto = rec.auto_granted
                && matches!(effective_scope, SessionScope::Auto | SessionScope::Full);
            let bound_project_path =
                validate_restored_bound_project_path(&rec.id, rec.bound_project_path, trusted);
            let project_generation = if bound_project_path.is_some() {
                rec.project_generation
            } else {
                0
            };
            restored.insert(
                rec.id.clone(),
                SessionInfo {
                    id: rec.id,
                    scope: effective_scope,
                    profile: rec.profile,
                    token_profile: rec.token_profile,
                    tool_naming: rec.tool_naming,
                    exposure_mode: rec.exposure_mode,
                    connected_at: rec.connected_at,
                    last_call_at: rec.last_call_at,
                    calls: rec.calls,
                    full_granted: effective_full,
                    auto_granted: effective_auto,
                    client_name: rec.client_name,
                    client_version: rec.client_version,
                    bound_project_path,
                    project_generation,
                    verified_bound_key: None,
                    frontend_project_alias: None,
                },
            );
        }
        (restored, revoked_ids)
    }

    /// 串行原子落盘当前活跃会话的非敏感元数据快照（带单调序号去重：旧序号快照绝不覆写磁盘新态，#202.4）。
    #[cfg(test)]
    pub(crate) fn save_sessions_if_newer(&self, seq: u64, sessions: &[SessionInfo]) -> bool {
        self.save_sessions_and_revoked_if_newer(seq, sessions, &[])
    }

    pub(crate) fn save_sessions_and_revoked_if_newer(
        &self,
        seq: u64,
        sessions: &[SessionInfo],
        revoked_ids: &[String],
    ) -> bool {
        let mut last_seq = lock_recover(&self.write_seq_lock);
        if seq < *last_seq {
            return false;
        }
        match self.try_save_sessions(sessions, revoked_ids) {
            Ok(()) => {
                *last_seq = seq;
                true
            }
            Err(err) => {
                log::warn!("[mcp_server] persist mcp-sessions.json failed (non-fatal): {err}");
                false
            }
        }
    }

    fn try_save_sessions(
        &self,
        sessions: &[SessionInfo],
        revoked_ids: &[String],
    ) -> Result<(), String> {
        let dir: &Path = &self.app_data_dir;
        std::fs::create_dir_all(dir).map_err(|e| format!("create app data dir failed: {e}"))?;
        let path = self.file_path();
        crate::agent_gate_policy::assert_no_symlink_or_reparse_in_scope(&path, Some(dir))?;
        let fps = lock_recover(&self.fingerprints).clone();
        let records = sessions
            .iter()
            .take(MAX_SESSIONS)
            .map(|s| PersistedSessionRecord {
                id: s.id.clone(),
                scope: s.scope,
                profile: s.profile,
                token_profile: s.token_profile,
                token_fingerprint: fps.get(s.token_profile).to_string(),
                tool_naming: s.tool_naming,
                exposure_mode: s.exposure_mode,
                connected_at: s.connected_at,
                last_call_at: s.last_call_at,
                calls: s.calls,
                full_granted: s.full_granted,
                auto_granted: s.auto_granted,
                client_name: s.client_name.clone(),
                client_version: s.client_version.clone(),
                bound_project_path: s.bound_project_path.clone(),
                project_generation: s.project_generation,
            })
            .collect();
        let mut persisted_revoked: Vec<String> = revoked_ids
            .iter()
            .filter(|id| uuid::Uuid::parse_str(id).is_ok())
            .take(MAX_PERSISTED_REVOKED_IDS)
            .cloned()
            .collect();
        persisted_revoked.sort();
        persisted_revoked.dedup();
        let envelope = PersistedSessionsEnvelope {
            version: 1,
            sessions: records,
            revoked_ids: persisted_revoked,
        };
        let mut bytes = serde_json::to_vec_pretty(&envelope)
            .map_err(|e| format!("serialize mcp-sessions.json failed: {e}"))?;
        bytes.push(b'\n');
        crate::commands::fs::write_atomic_physical_bytes(&path, &bytes)
            .map_err(|e| format!("write mcp-sessions.json failed: {e}"))
    }
}

impl SessionRegistry {
    /// 创建带零密文磁盘持久化的生产会话表，并自动回水未过期且匹配当前 Token 的活跃会话（Issue #54）。
    pub(crate) fn with_persistence(
        app_data_dir: PathBuf,
        tokens: &ProfileTokens,
        granted_scope: SessionScope,
    ) -> Self {
        let persistence = SessionPersistence::new(app_data_dir, tokens);
        let now = now_ms();
        let (restored, restored_revoked) =
            persistence.load_valid_sessions_and_revoked(granted_scope, now);
        let restored_count = restored.len();
        if restored_count > 0 {
            log::info!(
                "[mcp_server] restored {restored_count} persisted loopback session(s) across restart"
            );
        }
        Self {
            table: Mutex::new(SessionTable {
                entries: restored,
                full_leases: HashMap::new(),
                last_full_eviction_ms: Some(now),
                revoked_ids: restored_revoked,
                snapshot_seq: 0,
            }),
            persistence: Some(persistence),
            loopback_rehydrate: AtomicBool::new(true),
        }
    }

    /// 是否允许对携带当前有效 Bearer Token 与合法 UUID `Mcp-Session-Id` 的本地回环请求执行透明会话重水。
    pub fn allow_loopback_rehydrate(&self) -> bool {
        self.loopback_rehydrate.load(Ordering::Acquire)
    }

    /// 显式开启/关闭本地回环会话重水（供测试与严格 404 模式切换）。
    pub fn set_loopback_rehydrate(&self, enabled: bool) {
        self.loopback_rehydrate.store(enabled, Ordering::Release);
    }

    /// Token 原地热切换时更新持久化层 Token 指纹并重写快照（旧 Token 指纹立即失效）。
    pub(crate) fn update_token_fingerprints(&self, tokens: &ProfileTokens) {
        if let Some(ref p) = self.persistence {
            p.update_tokens(tokens);
            self.persist_current_snapshot();
        }
    }

    pub(super) fn persist_snapshot(&self, seq: u64, snapshot: &[SessionInfo]) {
        if let Some(ref p) = self.persistence {
            let revoked: Vec<String> = {
                let guard = self.lock();
                guard.revoked_ids.iter().cloned().collect()
            };
            let _ = p.save_sessions_and_revoked_if_newer(seq, snapshot, &revoked);
        }
    }

    pub(super) fn persist_current_snapshot(&self) {
        if self.persistence.is_none() {
            return;
        }
        let (seq, snapshot) = {
            let mut guard = self.lock();
            Self::capture_snapshot_locked(&mut guard)
        };
        self.persist_snapshot(seq, &snapshot);
    }

    /// 为携带有效当前 Bearer Token 与合法 UUID `Mcp-Session-Id` 的本地回环请求执行重启后透明会话重水（Issue #54）。
    ///
    /// 安全不变量：
    /// - 非 UUID 格式 ID 或已被 `DELETE /mcp` 显式终止的 ID 一律拒绝（返回 `UnknownOrExpired`）；
    /// - 若该 ID 已存在于会话表中（例如跨 Token 探测他人会话），绝不覆写、维持 D2 反预言机返回 `UnknownOrExpired`；
    /// - 严格执行 D1 `caller_token_profile.permits_requested_profile` 上限校验。
    #[allow(clippy::too_many_arguments)]
    pub fn rehydrate_loopback_session(
        &self,
        id: &str,
        scope: SessionScope,
        profile: ToolProfile,
        caller_token_profile: ToolProfile,
        tool_naming: ToolNamingStyle,
        exposure_mode: ToolExposureMode,
    ) -> ValidateSessionOutcome {
        self.rehydrate_loopback_session_at(
            id,
            scope,
            profile,
            caller_token_profile,
            tool_naming,
            exposure_mode,
            now_ms(),
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn rehydrate_loopback_session_at(
        &self,
        id: &str,
        scope: SessionScope,
        profile: ToolProfile,
        caller_token_profile: ToolProfile,
        tool_naming: ToolNamingStyle,
        exposure_mode: ToolExposureMode,
        now: u64,
    ) -> ValidateSessionOutcome {
        if uuid::Uuid::parse_str(id).is_err() {
            return ValidateSessionOutcome::UnknownOrExpired;
        }
        if caller_token_profile
            .permits_requested_profile(Some(profile))
            .is_err()
        {
            return ValidateSessionOutcome::UnknownOrExpired;
        }
        let mut guard = self.lock();
        if guard.revoked_ids.contains(id) || guard.entries.contains_key(id) {
            return ValidateSessionOutcome::UnknownOrExpired;
        }
        evict_expired_locked(&mut guard.entries, now);
        guard.last_full_eviction_ms = Some(now);
        while guard.entries.len() >= MAX_SESSIONS {
            let oldest = guard
                .entries
                .iter()
                .min_by(|(ka, a), (kb, b)| {
                    a.last_call_at
                        .cmp(&b.last_call_at)
                        .then_with(|| a.connected_at.cmp(&b.connected_at))
                        .then_with(|| ka.cmp(kb))
                })
                .map(|(k, v)| (k.clone(), v.last_call_at));
            let Some((key, oldest_last_call)) = oldest else {
                break;
            };
            if now.saturating_sub(oldest_last_call) < REHYDRATE_EVICT_MIN_IDLE_MS {
                return ValidateSessionOutcome::UnknownOrExpired;
            }
            guard.entries.remove(&key);
            guard.full_leases.remove(&key);
        }
        guard.entries.insert(
            id.to_string(),
            SessionInfo {
                id: id.to_string(),
                scope,
                profile,
                token_profile: caller_token_profile,
                tool_naming,
                exposure_mode,
                connected_at: now,
                last_call_at: now,
                calls: 1,
                full_granted: false,
                auto_granted: false,
                client_name: None,
                client_version: None,
                bound_project_path: None,
                project_generation: 0,
                verified_bound_key: None,
                frontend_project_alias: None,
            },
        );
        let (seq, snapshot) = Self::capture_snapshot_locked(&mut guard);
        drop(guard);
        self.persist_snapshot(seq, &snapshot);
        ValidateSessionOutcome::Valid {
            scope,
            profile,
            tool_naming,
            exposure_mode,
        }
    }
}

/// 检查客户端是否显式要求严格 404 会话模式（`?strict_session=1` 或 `X-Niko-Strict-Session: 1|true`）。
pub(super) fn is_strict_session_requested(raw_query: Option<&str>, headers: &HeaderMap) -> bool {
    if let Some(val) = headers
        .get("x-niko-strict-session")
        .and_then(|v| v.to_str().ok())
    {
        if matches!(
            val.trim().to_ascii_lowercase().as_str(),
            "1" | "true" | "yes"
        ) {
            return true;
        }
    }
    if let Some(q) = raw_query {
        for pair in q.split('&') {
            if let Some((k, v)) = pair.split_once('=') {
                if k == "strict_session"
                    && matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes")
                {
                    return true;
                }
            }
        }
    }
    false
}

/// 解析 MCP 请求的会话上下文（测试兼容包装，委托至 [`resolve_mcp_session_context_with_options`]）。
#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub(super) fn resolve_mcp_session_context(
    state: &ServerState,
    headers: &HeaderMap,
    req: &JsonRpcRequest,
    caller_token_profile: ToolProfile,
    requested_profile: Option<ToolProfile>,
    requested_tool_naming: Option<ToolNamingStyle>,
    requested_exposure_mode: Option<ToolExposureMode>,
) -> McpSessionOutcome {
    resolve_mcp_session_context_with_options(
        state,
        headers,
        req,
        caller_token_profile,
        requested_profile,
        requested_tool_naming,
        requested_exposure_mode,
        false,
        false,
    )
}

/// 处理未知或过期会话：符合回环重水条件则透明恢复，否则记录 404 诊断并返回 `MCP_SESSION_NOT_FOUND`。
#[allow(clippy::too_many_arguments)]
pub(super) fn handle_unknown_or_expired_session(
    state: &ServerState,
    headers: &HeaderMap,
    id: &str,
    effective_profile: ToolProfile,
    caller_token_profile: ToolProfile,
    requested_tool_naming: Option<ToolNamingStyle>,
    requested_exposure_mode: Option<ToolExposureMode>,
    used_grace_token: bool,
    strict_session: bool,
) -> McpSessionOutcome {
    if !used_grace_token && !strict_session && state.sessions.allow_loopback_rehydrate() {
        let detected_naming = detect_tool_naming_style(requested_tool_naming, None, headers);
        let default_exposure = requested_exposure_mode.unwrap_or(ToolExposureMode::Full);
        if let ValidateSessionOutcome::Valid {
            scope,
            profile,
            tool_naming,
            exposure_mode,
        } = state.sessions.rehydrate_loopback_session(
            id,
            state.current_granted_scope(),
            effective_profile,
            caller_token_profile,
            detected_naming,
            default_exposure,
        ) {
            let short_id = &id[..id.len().min(8)];
            log::info!(
                "[mcp_server] rehydrated loopback session {short_id} (profile={}, scope={})",
                profile.as_str(),
                scope.as_str()
            );
            return McpSessionOutcome::Ready {
                issued_session_id: None,
                active_session_id: Some(id.to_string()),
                caller_scope: scope,
                caller_profile: profile,
                caller_tool_naming: requested_tool_naming.unwrap_or(tool_naming),
                caller_exposure_mode: requested_exposure_mode.unwrap_or(exposure_mode),
            };
        }
    }
    let ah = headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok());
    state.rate_limiter.record_auth_event(
        404,
        "session_not_found",
        EXTERNAL_GLOBAL_BUCKET,
        &rejected_bearer_fingerprint(ah),
        &audit_user_agent(headers),
        0,
    );
    McpSessionOutcome::Reject(
        (
            StatusCode::NOT_FOUND,
            axum::Json(json!({
                "code": "MCP_SESSION_NOT_FOUND",
                "reinitializeRequired": true,
                "error": "unknown or expired Mcp-Session-Id; call initialize again"
            })),
        )
            .into_response(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mcp_server::session::SessionRegistry;

    fn sample_tokens(tag: &str) -> ProfileTokens {
        ProfileTokens {
            writer_sub: format!("writer-secret-token-{tag}-0001"),
            reviewer: format!("reviewer-secret-token-{tag}-0002"),
            architect: format!("architect-secret-token-{tag}-0003"),
            full_legacy: format!("full-secret-token-{tag}-0004"),
        }
    }

    #[test]
    fn issue54_persisted_sessions_restore_on_same_token_never_leak_plaintext_and_invalidate_on_rotation(
    ) {
        let tmp = tempfile::tempdir().expect("tempdir");
        let dir = tmp.path().to_path_buf();
        let proj_tmp = tempfile::tempdir().expect("project tempdir");
        let proj_path = proj_tmp.path().to_string_lossy().to_string();
        let trusted = TrustedWorkspacesStore::load_or_new_with_protected_dirs(
            dir.join("trusted-workspaces.json"),
            vec![dir.clone()],
        )
        .expect("trusted store");
        trusted.add_root(&proj_path).expect("trust project dir");
        let tokens_v1 = sample_tokens("v1");

        // 1) Start registry with persistence, create session, bind project
        let reg1 = SessionRegistry::with_persistence(dir.clone(), &tokens_v1, SessionScope::Full);
        let sid = reg1.create_with_client_profile_token_naming_and_mode(
            SessionScope::Full,
            Some("agy".into()),
            Some("1.6.1".into()),
            ToolProfile::WriterSub,
            ToolProfile::WriterSub,
            ToolNamingStyle::Underscore,
            ToolExposureMode::Compact,
        );
        assert!(reg1.bind_project(&sid, &proj_path).is_some());

        // Verify persisted file NEVER contains any plaintext Bearer token
        let persisted_raw =
            std::fs::read_to_string(dir.join(MCP_SESSIONS_FILENAME)).expect("persisted file");
        assert!(!persisted_raw.contains(&tokens_v1.writer_sub));
        assert!(!persisted_raw.contains(&tokens_v1.reviewer));
        assert!(!persisted_raw.contains(&tokens_v1.architect));
        assert!(!persisted_raw.contains(&tokens_v1.full_legacy));
        assert!(persisted_raw.contains(&sid));

        // 2) Simulate restart with SAME valid token -> session seamlessly restored
        let reg2 = SessionRegistry::with_persistence(dir.clone(), &tokens_v1, SessionScope::Full);
        assert_eq!(reg2.len(), 1);
        assert_eq!(
            reg2.bound_project_of(&sid).as_deref(),
            Some(proj_path.as_str())
        );
        assert!(matches!(
            reg2.validate_and_touch(&sid, ToolProfile::WriterSub, Some(ToolProfile::WriterSub)),
            crate::mcp_server::session::ValidateSessionOutcome::Valid {
                scope: SessionScope::Full,
                profile: ToolProfile::WriterSub,
                tool_naming: ToolNamingStyle::Underscore,
                exposure_mode: ToolExposureMode::Compact,
            }
        ));

        // 3) Simulate restart with ROTATED token -> old session MUST NOT be restored
        let tokens_v2 = sample_tokens("v2");
        let reg3 = SessionRegistry::with_persistence(dir.clone(), &tokens_v2, SessionScope::Full);
        assert_eq!(reg3.len(), 0);
        assert_eq!(
            reg3.validate_and_touch(&sid, ToolProfile::WriterSub, None),
            crate::mcp_server::session::ValidateSessionOutcome::UnknownOrExpired
        );
    }

    #[test]
    fn issue193_persisted_session_clamps_scope_and_elevated_flags_on_restart() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let dir = tmp.path().to_path_buf();
        let tokens = sample_tokens("clamp");

        let reg_init = SessionRegistry::with_persistence(dir.clone(), &tokens, SessionScope::Full);
        let sid_read = reg_init.create_with_client_profile_token_naming_and_mode(
            SessionScope::Read,
            None,
            None,
            ToolProfile::WriterSub,
            ToolProfile::WriterSub,
            ToolNamingStyle::Dot,
            ToolExposureMode::Full,
        );
        let sid_settings = reg_init.create_with_client_profile_token_naming_and_mode(
            SessionScope::Settings,
            None,
            None,
            ToolProfile::WriterSub,
            ToolProfile::WriterSub,
            ToolNamingStyle::Dot,
            ToolExposureMode::Full,
        );
        let sid_auto = reg_init.create_with_client_profile_token_naming_and_mode(
            SessionScope::Auto,
            None,
            None,
            ToolProfile::WriterSub,
            ToolProfile::WriterSub,
            ToolNamingStyle::Dot,
            ToolExposureMode::Full,
        );
        let sid_full = reg_init.create_with_client_profile_token_naming_and_mode(
            SessionScope::Full,
            None,
            None,
            ToolProfile::WriterSub,
            ToolProfile::WriterSub,
            ToolNamingStyle::Dot,
            ToolExposureMode::Full,
        );

        // Even if persisted Read session carries tampered fullGranted/autoGranted flags, clamping must strip them.
        assert!(reg_init.grant_full(&sid_read));
        assert!(reg_init.grant_auto(&sid_read));
        assert!(reg_init.grant_auto(&sid_auto));
        assert!(reg_init.grant_full(&sid_full));
        assert!(reg_init.grant_auto(&sid_full));
        reg_init.persist_current_snapshot();

        // 1) Restart under Full server: Read stays Read (never escalates), Auto stays Auto, Full stays Full.
        let reg_full = SessionRegistry::with_persistence(dir.clone(), &tokens, SessionScope::Full);
        assert_eq!(reg_full.scope_of(&sid_read), Some(SessionScope::Read));
        assert_eq!(
            reg_full.effective_scope(&sid_read),
            Some(SessionScope::Read)
        );
        assert!(!reg_full.has_full(&sid_read));
        assert!(!reg_full.has_auto(&sid_read));

        assert_eq!(
            reg_full.scope_of(&sid_settings),
            Some(SessionScope::Settings)
        );
        assert_eq!(
            reg_full.effective_scope(&sid_settings),
            Some(SessionScope::Settings)
        );
        assert_eq!(reg_full.scope_of(&sid_auto), Some(SessionScope::Auto));
        assert!(reg_full.has_auto(&sid_auto));
        assert!(!reg_full.has_full(&sid_auto));

        assert_eq!(reg_full.scope_of(&sid_full), Some(SessionScope::Full));
        assert!(reg_full.has_full(&sid_full));
        assert!(reg_full.has_auto(&sid_full));

        // 2) Restart under Project server: Full & Auto clamp down to Project; disjoint Settings clamps to Read.
        let reg_proj =
            SessionRegistry::with_persistence(dir.clone(), &tokens, SessionScope::Project);
        assert_eq!(
            reg_proj.effective_scope(&sid_read),
            Some(SessionScope::Read)
        );
        assert_eq!(
            reg_proj.effective_scope(&sid_settings),
            Some(SessionScope::Read)
        );
        assert_eq!(
            reg_proj.effective_scope(&sid_auto),
            Some(SessionScope::Project)
        );
        assert!(!reg_proj.has_auto(&sid_auto));
        assert_eq!(
            reg_proj.effective_scope(&sid_full),
            Some(SessionScope::Project)
        );
        assert!(!reg_proj.has_full(&sid_full));
        assert!(!reg_proj.has_auto(&sid_full));

        // 3) Restart under Auto server: Full clamps to Auto (full_granted stripped, auto_granted preserved).
        let reg_auto = SessionRegistry::with_persistence(dir.clone(), &tokens, SessionScope::Auto);
        assert_eq!(
            reg_auto.effective_scope(&sid_read),
            Some(SessionScope::Read)
        );
        assert_eq!(
            reg_auto.effective_scope(&sid_full),
            Some(SessionScope::Auto)
        );
        assert!(!reg_auto.has_full(&sid_full));
        assert!(reg_auto.has_auto(&sid_full));
    }

    #[test]
    fn issue193_persisted_bound_project_path_revalidated_against_trusted_workspaces() {
        let tmp = tempfile::tempdir().expect("app_data tempdir");
        let dir = tmp.path().to_path_buf();
        let trusted_proj = tempfile::tempdir().expect("trusted project tempdir");
        let revoked_proj = tempfile::tempdir().expect("revoked project tempdir");
        let trusted_path = trusted_proj.path().to_string_lossy().to_string();
        let revoked_path = revoked_proj.path().to_string_lossy().to_string();
        let tokens = sample_tokens("trust");

        let trusted_cfg = dir.join("trusted-workspaces.json");
        let store = TrustedWorkspacesStore::load_or_new_with_protected_dirs(
            trusted_cfg.clone(),
            vec![dir.clone()],
        )
        .expect("trusted store");
        store.add_root(&trusted_path).expect("add trusted_path");
        store.add_root(&revoked_path).expect("add revoked_path");

        let reg1 = SessionRegistry::with_persistence(dir.clone(), &tokens, SessionScope::Project);
        let sid_kept = reg1.create_with_client_profile_token_naming_and_mode(
            SessionScope::Project,
            None,
            None,
            ToolProfile::WriterSub,
            ToolProfile::WriterSub,
            ToolNamingStyle::Dot,
            ToolExposureMode::Full,
        );
        let sid_revoked = reg1.create_with_client_profile_token_naming_and_mode(
            SessionScope::Project,
            None,
            None,
            ToolProfile::WriterSub,
            ToolProfile::WriterSub,
            ToolNamingStyle::Dot,
            ToolExposureMode::Full,
        );
        assert!(reg1.bind_project(&sid_kept, &trusted_path).is_some());
        assert!(reg1.bind_project(&sid_revoked, &revoked_path).is_some());

        // Revoke second workspace before restart
        store
            .remove_root(&revoked_path)
            .expect("remove revoked_path");

        let reg2 = SessionRegistry::with_persistence(dir.clone(), &tokens, SessionScope::Project);
        assert_eq!(
            reg2.bound_project_of(&sid_kept).as_deref(),
            Some(trusted_path.as_str())
        );
        assert_eq!(reg2.bound_project_of(&sid_revoked), None);

        // Corrupt trusted-workspaces.json -> fail-closed clears persisted bound_project_path
        std::fs::write(&trusted_cfg, "{invalid-json").expect("corrupt trusted store");
        let reg3 = SessionRegistry::with_persistence(dir.clone(), &tokens, SessionScope::Project);
        assert_eq!(reg3.len(), 2);
        assert_eq!(reg3.bound_project_of(&sid_kept), None);
        assert_eq!(reg3.bound_project_of(&sid_revoked), None);
    }

    #[test]
    fn issue54_loopback_rehydrate_respects_uuid_revoked_tombstone_and_cross_token_isolation() {
        let reg = SessionRegistry::new();
        reg.set_loopback_rehydrate(true);
        let valid_uuid = uuid::Uuid::new_v4().to_string();

        // Non-UUID is rejected
        assert_eq!(
            reg.rehydrate_loopback_session(
                "not-a-uuid",
                SessionScope::Project,
                ToolProfile::WriterSub,
                ToolProfile::WriterSub,
                ToolNamingStyle::Dot,
                ToolExposureMode::Full,
            ),
            crate::mcp_server::session::ValidateSessionOutcome::UnknownOrExpired
        );

        // Valid UUID with matching token profile rehydrates cleanly
        assert!(matches!(
            reg.rehydrate_loopback_session(
                &valid_uuid,
                SessionScope::Project,
                ToolProfile::WriterSub,
                ToolProfile::WriterSub,
                ToolNamingStyle::Underscore,
                ToolExposureMode::Full,
            ),
            crate::mcp_server::session::ValidateSessionOutcome::Valid {
                scope: SessionScope::Project,
                profile: ToolProfile::WriterSub,
                ..
            }
        ));

        // Cross-token attempt on existing session MUST NOT overwrite (D2 anti-oracle)
        assert_eq!(
            reg.rehydrate_loopback_session(
                &valid_uuid,
                SessionScope::Project,
                ToolProfile::Reviewer,
                ToolProfile::Reviewer,
                ToolNamingStyle::Dot,
                ToolExposureMode::Full,
            ),
            crate::mcp_server::session::ValidateSessionOutcome::UnknownOrExpired
        );

        // Explicit DELETE / remove adds tombstone -> NEVER rehydrated again
        assert!(reg.remove_for_token(&valid_uuid, ToolProfile::WriterSub));
        assert_eq!(
            reg.rehydrate_loopback_session(
                &valid_uuid,
                SessionScope::Project,
                ToolProfile::WriterSub,
                ToolProfile::WriterSub,
                ToolNamingStyle::Dot,
                ToolExposureMode::Full,
            ),
            crate::mcp_server::session::ValidateSessionOutcome::UnknownOrExpired
        );
    }

    #[test]
    fn issue202_4_stale_snapshot_cannot_overwrite_newer_and_sync_all_base_scopes_persists() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let dir = tmp.path().to_path_buf();
        let tokens = sample_tokens("seq202");

        // 1) Monotonic sequence rejects stale out-of-order snapshot
        let persistence = SessionPersistence::new(dir.clone(), &tokens);
        let reg = SessionRegistry::with_persistence(dir.clone(), &tokens, SessionScope::Full);
        let sid_a = reg.create_with_client_profile_token_naming_and_mode(
            SessionScope::Full,
            None,
            None,
            ToolProfile::WriterSub,
            ToolProfile::WriterSub,
            ToolNamingStyle::Dot,
            ToolExposureMode::Full,
        );
        let snap1 = reg.list();
        let sid_b = reg.create_with_client_profile_token_naming_and_mode(
            SessionScope::Full,
            None,
            None,
            ToolProfile::WriterSub,
            ToolProfile::WriterSub,
            ToolNamingStyle::Dot,
            ToolExposureMode::Full,
        );
        let snap2 = reg.list();

        assert!(persistence.save_sessions_if_newer(2, &snap2));
        assert!(
            !persistence.save_sessions_if_newer(1, &snap1),
            "older sequence must be dropped"
        );
        let reloaded_seq = persistence.load_valid_sessions(SessionScope::Full, now_ms());
        assert!(reloaded_seq.contains_key(&sid_a));
        assert!(reloaded_seq.contains_key(&sid_b));

        // 2) sync_all_base_scopes downgrade immediately persists stripped full/auto grants
        assert!(reg.grant_full(&sid_a));
        assert!(reg.grant_auto(&sid_a));
        reg.persist_current_snapshot();
        reg.sync_all_base_scopes(SessionScope::Read);

        let reg_after = SessionRegistry::with_persistence(dir, &tokens, SessionScope::Full);
        assert_eq!(reg_after.scope_of(&sid_a), Some(SessionScope::Read));
        assert!(!reg_after.has_full(&sid_a));
        assert!(!reg_after.has_auto(&sid_a));
    }
}
