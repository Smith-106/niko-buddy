// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

//! Core DTOs, constants, guards, slot-session state, and event targets for
//! `antigravity_acp` (extracted cleanly from `antigravity_acp.rs` in Wave 4 Phase B).

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Emitter};
use tokio::io::AsyncWrite;
use tokio::process::Child;
use tokio::sync::{oneshot, Mutex};

use super::antigravity_acp_resilience::{
    AcpSlotPool, ResumableSlotMetadata, SlotConnectionContainer,
};
use crate::mcp_server::session::SessionScope;
use crate::mcp_server::{LocalMcpBinding, ToolProfile};

pub(crate) const INITIALIZE_TIMEOUT_SECS: u64 = 20;
pub(crate) const AUTHENTICATE_TIMEOUT_SECS: u64 = 180;
pub(crate) const SESSION_OP_TIMEOUT_SECS: u64 = 30;
pub(crate) const PROMPT_TIMEOUT_SECS: u64 = 600;
pub(crate) const MAX_PERMISSION_TIMEOUT_SECS: u64 = 600;
pub(crate) const MAX_ACP_STDOUT_LINE_BYTES: usize = 16 * 1024 * 1024;
pub(crate) const MAX_OVERSIZED_LINE_PREVIEW_BYTES: usize = 512;
pub(crate) const MAX_STDERR_LINE_BYTES: usize = 64 * 1024;
pub(crate) const STDERR_RING_CAPACITY: usize = 30;
pub(crate) const MAX_PROMPT_TEXT_BYTES: usize = 200_000;
pub(crate) const MAX_CONTEXT_TEXT_BYTES: usize = 200_000;
pub(crate) const MAX_CONTEXT_TITLE_CHARS: usize = 256;
pub(crate) const MAX_PERMISSION_LOCATIONS: usize = 32;
pub(crate) const MAX_RAW_INPUT_SUMMARY_CHARS: usize = 600;

pub const DEFAULT_ACP_SLOT: &str = "writer";

/// Canonical multi-role ACP session slot over a single interactive `agy acp` connection.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AcpRoleSlot {
    #[default]
    Writer,
    Reviewer,
    Architect,
}

impl AcpRoleSlot {
    pub const ALL: [AcpRoleSlot; 3] = [Self::Writer, Self::Reviewer, Self::Architect];

    /// Strict fail-closed parser: accepts ONLY exact lowercase `"writer"`, `"reviewer"`, `"architect"`.
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "writer" => Some(Self::Writer),
            "reviewer" => Some(Self::Reviewer),
            "architect" => Some(Self::Architect),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Writer => "writer",
            Self::Reviewer => "reviewer",
            Self::Architect => "architect",
        }
    }

    pub fn default_profile(self) -> ToolProfile {
        match self {
            Self::Writer => ToolProfile::WriterSub,
            Self::Reviewer => ToolProfile::Reviewer,
            Self::Architect => ToolProfile::Architect,
        }
    }

    pub fn is_read_only(self) -> bool {
        matches!(self, Self::Reviewer)
    }

    /// Effective MCP scope after intersecting the server's binding scope with slot isolation.
    /// `Reviewer` retains `SessionScope::Read` under `Read` and caps higher scopes at `Project`.
    pub fn effective_scope(self, binding_scope: SessionScope) -> SessionScope {
        match (self, binding_scope) {
            (Self::Reviewer, SessionScope::Read) => SessionScope::Read,
            (Self::Reviewer, _) => SessionScope::Project,
            (Self::Writer | Self::Architect, scope) => scope,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpAuthMethod {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpPermissionOption {
    pub option_id: String,
    pub name: String,
    #[serde(default)]
    pub kind: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpPendingPermission {
    pub request_id: String,
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub slot: Option<String>,
    pub title: String,
    pub options: Vec<AcpPermissionOption>,
    #[serde(default)]
    pub tool_kind: Option<String>,
    #[serde(default)]
    pub locations: Vec<String>,
    #[serde(default)]
    pub raw_input_summary: Option<String>,
    #[serde(default)]
    pub raw_params: Value,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpSlotStatusSnapshot {
    pub slot: String,
    pub session_id: String,
    pub cwd: String,
    pub config_options: Vec<Value>,
    pub pending_permissions: Vec<AcpPendingPermission>,
    pub attached_local_mcp: bool,
    pub local_mcp_scope: Option<String>,
    pub effective_mcp_scope: Option<String>,
    pub local_mcp_profile: Option<String>,
    pub read_only: bool,
    pub in_flight_prompt: bool,
    pub local_mcp_stale: bool,
    pub local_mcp_stale_reason: Option<String>,
    pub parent_code_repo_warning: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub additional_dirs: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpStatusSnapshot {
    pub connected: bool,
    pub binary_path: Option<String>,
    pub agent_name: Option<String>,
    pub agent_version: Option<String>,
    pub protocol_version: Option<u64>,
    pub auth_methods: Vec<AcpAuthMethod>,
    pub active_slot: String,
    pub slots: HashMap<String, AcpSlotStatusSnapshot>,
    pub active_session_id: Option<String>,
    pub cwd: Option<String>,
    pub config_options: Vec<Value>,
    pub pending_permissions: Vec<AcpPendingPermission>,
    pub http_mcp_enabled: bool,
    pub attached_local_mcp: bool,
    pub local_mcp_scope: Option<String>,
    #[serde(rename = "localMcpProfile")]
    pub local_mcp_profile: Option<String>,
    pub in_flight_prompt: bool,
    #[serde(rename = "supportsHttpMcp", skip_serializing_if = "Option::is_none")]
    pub supports_http_mcp: Option<bool>,
    #[serde(
        rename = "supportsLoadSession",
        skip_serializing_if = "Option::is_none"
    )]
    pub supports_load_session: Option<bool>,
    #[serde(
        rename = "supportsImagePrompt",
        skip_serializing_if = "Option::is_none"
    )]
    pub supports_image_prompt: Option<bool>,
    #[serde(
        rename = "supportsListSessions",
        skip_serializing_if = "Option::is_none"
    )]
    pub supports_list_sessions: Option<bool>,
    #[serde(
        rename = "supportsForkSession",
        skip_serializing_if = "Option::is_none"
    )]
    pub supports_fork_session: Option<bool>,
    #[serde(
        rename = "supportsAdditionalDirectories",
        skip_serializing_if = "Option::is_none"
    )]
    pub supports_additional_directories: Option<bool>,
    #[serde(
        rename = "additionalDirs",
        default,
        skip_serializing_if = "Vec::is_empty"
    )]
    pub additional_dirs: Vec<String>,
    #[serde(
        rename = "selectedAgent",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub selected_agent: Option<String>,
    #[serde(rename = "sandbox", default)]
    pub sandbox: bool,
    #[serde(
        rename = "currentMode",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub current_mode: Option<String>,
    #[serde(rename = "localMcpStale")]
    pub local_mcp_stale: bool,
    #[serde(rename = "localMcpStaleReason")]
    pub local_mcp_stale_reason: Option<String>,
    #[serde(rename = "parentCodeRepoWarning")]
    pub parent_code_repo_warning: Option<String>,
    #[serde(
        rename = "resumableSlots",
        default,
        skip_serializing_if = "HashMap::is_empty"
    )]
    pub resumable_slots: HashMap<String, ResumableSlotMetadata>,
}

impl Default for AcpStatusSnapshot {
    fn default() -> Self {
        Self {
            connected: false,
            binary_path: None,
            agent_name: None,
            agent_version: None,
            protocol_version: None,
            auth_methods: Vec::new(),
            active_slot: DEFAULT_ACP_SLOT.to_string(),
            slots: HashMap::new(),
            active_session_id: None,
            cwd: None,
            config_options: Vec::new(),
            pending_permissions: Vec::new(),
            http_mcp_enabled: false,
            attached_local_mcp: false,
            local_mcp_scope: None,
            local_mcp_profile: None,
            in_flight_prompt: false,
            supports_http_mcp: None,
            supports_load_session: None,
            supports_image_prompt: None,
            supports_list_sessions: None,
            supports_fork_session: None,
            supports_additional_directories: None,
            additional_dirs: Vec::new(),
            selected_agent: None,
            sandbox: false,
            current_mode: None,
            local_mcp_stale: false,
            local_mcp_stale_reason: None,
            parent_code_repo_warning: None,
            resumable_slots: HashMap::new(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpExtraMcpServerSpec {
    pub name: String,
    /// 对应「设置 → MCP」中的原始服务 ID，用于 Rust 侧从 OS 凭据库安全读取 `mcp:<server_id>` Bearer 凭据。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_id: Option<String>,
    /// `"http"` | `"sse"` | `"stdio"`
    pub transport: String,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub command: Option<String>,
    #[serde(default)]
    pub args: Option<Vec<String>>,
    #[serde(default)]
    pub env: Option<HashMap<String, String>>,
    /// Reviewer `[RO]` 槽位只允许透传声明为 `read_only = true` 的外部只读 MCP 服务。
    #[serde(default)]
    pub read_only: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpSessionResult {
    pub slot: String,
    pub session_id: String,
    pub cwd: String,
    pub config_options: Vec<Value>,
    pub attached_local_mcp: bool,
    pub local_mcp_scope: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effective_mcp_scope: Option<String>,
    #[serde(rename = "localMcpProfile")]
    pub local_mcp_profile: Option<String>,
    pub local_mcp_skip_reason: Option<String>,
    pub read_only: bool,
    #[serde(rename = "parentCodeRepoWarning")]
    pub parent_code_repo_warning: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attached_extra_mcp_names: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub additional_dirs: Vec<String>,
    pub raw_result: Value,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpPromptResult {
    pub stop_reason: Option<String>,
    pub usage: Option<Value>,
    pub raw_result: Value,
}

pub(crate) struct PendingPermissionEntry {
    pub(crate) rpc_id: Value,
    pub(crate) info: AcpPendingPermission,
}

pub(crate) type PendingRpcMap =
    Arc<Mutex<HashMap<String, oneshot::Sender<Result<Value, AcpRpcError>>>>>;
pub(crate) type PendingPermissionMap = Arc<Mutex<HashMap<String, PendingPermissionEntry>>>;
pub(crate) type StderrRing = Arc<Mutex<VecDeque<String>>>;

pub(crate) struct InFlightPromptGuard {
    flag: Arc<AtomicBool>,
    runtime: Option<Arc<super::antigravity_acp_resilience::SlotRuntime>>,
}

impl InFlightPromptGuard {
    pub(crate) fn try_acquire(flag: Arc<AtomicBool>) -> Result<Self, String> {
        flag.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .map(|_| Self {
                flag,
                runtime: None,
            })
            .map_err(|_| {
                "An ACP prompt is already in flight; wait for completion or cancel it first"
                    .to_string()
            })
    }

    pub(crate) fn with_permission_timeout(
        mut self,
        runtime: Arc<super::antigravity_acp_resilience::SlotRuntime>,
        timeout_secs: Option<u64>,
    ) -> Self {
        let clamped_ms = timeout_secs
            .filter(|&secs| secs > 0)
            .map(|secs| secs.min(MAX_PERMISSION_TIMEOUT_SECS).saturating_mul(1000))
            .unwrap_or(0);
        runtime.set_permission_timeout_ms(clamped_ms);
        self.runtime = Some(runtime);
        self
    }
}

impl Drop for InFlightPromptGuard {
    fn drop(&mut self) {
        if let Some(ref runtime) = self.runtime {
            runtime.set_permission_timeout_ms(0);
        }
        self.flag.store(false, Ordering::Release);
    }
}

pub(crate) type ResettingSlotsSet = Arc<std::sync::Mutex<HashSet<AcpRoleSlot>>>;

pub(crate) struct SlotResetGuard {
    resetting_slots: ResettingSlotsSet,
    slot: AcpRoleSlot,
}

impl SlotResetGuard {
    pub(crate) fn is_resetting(resetting_slots: &ResettingSlotsSet, slot: AcpRoleSlot) -> bool {
        let guard = match resetting_slots.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        guard.contains(&slot)
    }

    pub(crate) fn try_acquire(
        resetting_slots: ResettingSlotsSet,
        slot: AcpRoleSlot,
    ) -> Result<Self, String> {
        {
            let mut guard = match resetting_slots.lock() {
                Ok(g) => g,
                Err(poisoned) => poisoned.into_inner(),
            };
            if !guard.insert(slot) {
                return Err(format!(
                    "ACP slot `{}` is already resetting its session; wait for completion first",
                    slot.as_str()
                ));
            }
        }
        Ok(Self {
            resetting_slots,
            slot,
        })
    }
}

impl Drop for SlotResetGuard {
    fn drop(&mut self) {
        let mut guard = match self.resetting_slots.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        guard.remove(&self.slot);
    }
}

#[derive(Clone)]
pub(crate) struct AcpSlotSession {
    pub(crate) slot: AcpRoleSlot,
    pub(crate) session_id: String,
    pub(crate) cwd: String,
    pub(crate) config_options: Vec<Value>,
    pub(crate) attached_local_mcp: bool,
    pub(crate) local_mcp_scope: Option<String>,
    pub(crate) effective_mcp_scope: Option<String>,
    pub(crate) local_mcp_profile: Option<String>,
    pub(crate) allow_full_legacy: bool,
    pub(crate) attached_mcp_binding: Option<LocalMcpBinding>,
    pub(crate) parent_code_repo_warning: Option<String>,
    pub(crate) extra_mcp_servers: Vec<AcpExtraMcpServerSpec>,
    pub(crate) current_mode: Option<String>,
    pub(crate) additional_dirs: Vec<String>,
    pub(crate) in_flight_prompt: Arc<AtomicBool>,
}

pub(crate) type AcpStdinWriter = Arc<Mutex<Box<dyn AsyncWrite + Send + Unpin>>>;

pub(crate) struct ActiveAcpConnection {
    pub(crate) epoch: u64,
    pub(crate) child: Option<Child>,
    pub(crate) stdin: AcpStdinWriter,
    pub(crate) next_id: AtomicU64,
    pub(crate) pending_rpc: PendingRpcMap,
    pub(crate) pending_permissions: PendingPermissionMap,
    pub(crate) binary_path: String,
    pub(crate) agent_name: Option<String>,
    pub(crate) agent_version: Option<String>,
    pub(crate) protocol_version: Option<u64>,
    pub(crate) auth_methods: Vec<AcpAuthMethod>,
    pub(crate) slots: HashMap<AcpRoleSlot, AcpSlotSession>,
    pub(crate) active_slot: AcpRoleSlot,
    pub(crate) resetting_slots: ResettingSlotsSet,
    pub(crate) connect_cwd: Option<String>,
    pub(crate) connect_parent_code_repo_warning: Option<String>,
    pub(crate) http_mcp_enabled: bool,
    pub(crate) supports_http_mcp: Option<bool>,
    pub(crate) supports_load_session: Option<bool>,
    pub(crate) supports_close_session: Option<bool>,
    pub(crate) supports_image_prompt: Option<bool>,
    pub(crate) supports_list_sessions: Option<bool>,
    pub(crate) supports_fork_session: Option<bool>,
    pub(crate) supports_additional_directories: Option<bool>,
    pub(crate) additional_dirs: Vec<String>,
    pub(crate) selected_agent: Option<String>,
    pub(crate) sandbox: bool,
    pub(crate) stderr_ring: StderrRing,
}

impl ActiveAcpConnection {
    pub(crate) fn find_slot_by_session_id(&self, session_id: &str) -> Option<&AcpSlotSession> {
        self.slots.values().find(|s| s.session_id == session_id)
    }

    pub(crate) fn find_slot_mut_by_session_id(
        &mut self,
        session_id: &str,
    ) -> Option<&mut AcpSlotSession> {
        self.slots.values_mut().find(|s| s.session_id == session_id)
    }

    pub(crate) fn live_session_ids(&self) -> HashSet<String> {
        self.slots.values().map(|s| s.session_id.clone()).collect()
    }
}

pub(crate) fn emit_acp_event<R: tauri::Runtime>(app: &AppHandle<R>, payload: Value) {
    let _ = app.emit("antigravity-acp:event", payload);
}

#[derive(Clone)]
pub(crate) enum AcpEventTarget {
    Emitter(Arc<dyn Fn(Value) + Send + Sync>),
    #[cfg(test)]
    TestSink(Arc<std::sync::Mutex<Vec<Value>>>),
}

impl AcpEventTarget {
    pub(crate) fn from_app_handle<R: tauri::Runtime>(app: AppHandle<R>) -> Self {
        Self::Emitter(Arc::new(move |payload| emit_acp_event(&app, payload)))
    }

    pub(crate) fn emit(&self, payload: Value) {
        match self {
            Self::Emitter(emit_fn) => emit_fn(payload),
            #[cfg(test)]
            Self::TestSink(sink) => {
                let mut guard = match sink.lock() {
                    Ok(g) => g,
                    Err(poisoned) => poisoned.into_inner(),
                };
                guard.push(payload);
            }
        }
    }
}

#[derive(Debug, Clone)]
pub struct AcpRpcError {
    pub code: i64,
    pub message: String,
}

impl AcpRpcError {
    pub(crate) fn into_string(self) -> String {
        format!("[ACP {}] {}", self.code, self.message)
    }
}

/// Shared managed state holding per-`AcpRoleSlot` isolated `agy acp` process containers.
#[derive(Default)]
pub struct AntigravityAcpState {
    pub(crate) pool: AcpSlotPool<ActiveAcpConnection>,
}

impl AntigravityAcpState {
    pub(crate) fn slot_container(
        &self,
        slot: AcpRoleSlot,
    ) -> &Arc<SlotConnectionContainer<ActiveAcpConnection>> {
        self.pool.container(slot)
    }

    pub(crate) fn all_containers(&self) -> [&Arc<SlotConnectionContainer<ActiveAcpConnection>>; 3] {
        self.pool.all_containers()
    }

    pub(crate) fn active_slot(&self) -> AcpRoleSlot {
        self.pool.active_slot()
    }

    pub(crate) fn set_active_slot(&self, slot: AcpRoleSlot) {
        self.pool.set_active_slot(slot);
    }

    /// Synchronously terminate EVERY running `agy acp` slot process tree on app exit.
    pub fn stop_sync(&self) {
        self.pool.set_logical_connect_config(None);
        for container in self.pool.all_containers() {
            container.stop_sync_with(|active| {
                if let Some(ref mut child) = active.child {
                    let _ = child.start_kill();
                }
            });
        }
    }
}

impl Drop for AntigravityAcpState {
    fn drop(&mut self) {
        self.stop_sync();
    }
}

/// JSON field names whose values must be redacted in ACP logs and diagnostics.
pub(super) const SENSITIVE_JSON_KEYS: &[&str] = &[
    "authorization",
    "proxy-authorization",
    "token",
    "access_token",
    "accesstoken",
    "refresh_token",
    "refreshtoken",
    "id_token",
    "idtoken",
    "client_secret",
    "clientsecret",
    "api_key",
    "apikey",
    "api-key",
    "x-api-key",
    "x-goog-api-key",
    "x_goog_api_key",
    "x-auth-token",
    "x_auth_token",
    "x-niko-channel-secret",
    "x_niko_channel_secret",
    "secret",
    "cookie",
    "set-cookie",
    "set_cookie",
    "password",
    "passwd",
    "private_key",
    "privatekey",
    "auth_token",
    "authtoken",
    "csrf_token",
    "csrftoken",
];
