// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

//! Official Google Antigravity Agent Client Protocol (ACP v1) stdio client.
//!
//! Architecture & Google Terms of Service compliance invariants (§6, updated 2026-11-30):
//! 1. Launches ONLY the unmodified official `agy` binary with `["acp"]`
//!    (and `--process-per-session` only when attaching a local HTTP MCP server),
//!    as explicitly permitted for third-party UI wrappers under §6 and documented
//!    at https://antigravity.google/docs/ide/extensions/acp.
//! 2. NEVER passes `--dangerously-skip-permissions` or `--override_user_agent_name`.
//! 3. ALWAYS advertises honest `clientInfo` (`name: "niko-buddy"`,
//!    `version: env!("CARGO_PKG_VERSION")`) — never spoofs Zed, JetBrains, Xcode,
//!    or Android Studio.
//! 4. NEVER reads, extracts, stores, or proxies Google OAuth tokens, NEVER acts as
//!    a raw model proxy for an external agent loop (§6(b)), and NEVER pools/resells
//!    individual entitlements (§6(c)); authentication is handled natively by `agy acp`.
//! 5. NEVER auto-approves `session/request_permission` — every permission prompt is
//!    forwarded to the user UI and waits for explicit Allow / Deny or Cancel.
//! 6. Owns a Windows JobObject (`ProcessTree`) and shuts down cleanly on
//!    `RunEvent::Exit`, leaving zero orphan child processes.

use std::collections::{HashMap, HashSet, VecDeque};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, State};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::{oneshot, Mutex};

use super::antigravity_acp_resilience::{
    clear_slot_exit_guard as clear_exit_guard,
    clear_slot_exit_guard_if_epoch as clear_exit_guard_if_epoch, AcpSlotPool, LogicalConnectConfig,
    ResumableSlotMetadata, SlotConnectionContainer, SlotRuntime,
};
use super::antigravity_cli::find_agy_command;
use super::cli_resolver::child_path_env;
use super::local_cli_config::{apply_local_cli_environment, ensure_cli_workspace_dir};
use super::process_tree::{self, ProcessTree};
use crate::mcp_server::session::SessionScope;
use crate::mcp_server::{LocalMcpBinding, McpServerHandle, ToolProfile};

const INITIALIZE_TIMEOUT_SECS: u64 = 20;
const AUTHENTICATE_TIMEOUT_SECS: u64 = 180;
const SESSION_OP_TIMEOUT_SECS: u64 = 30;
const PROMPT_TIMEOUT_SECS: u64 = 600;
const MAX_ACP_STDOUT_LINE_BYTES: usize = 16 * 1024 * 1024;
const MAX_OVERSIZED_LINE_PREVIEW_BYTES: usize = 512;
const MAX_STDERR_LINE_BYTES: usize = 64 * 1024;
const STDERR_RING_CAPACITY: usize = 30;
const MAX_PROMPT_TEXT_BYTES: usize = 200_000;
const MAX_CONTEXT_TEXT_BYTES: usize = 200_000;
const MAX_CONTEXT_TITLE_CHARS: usize = 256;
const MAX_PERMISSION_LOCATIONS: usize = 32;
const MAX_RAW_INPUT_SUMMARY_CHARS: usize = 600;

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
    /// `Reviewer` is hard-locked to `SessionScope::Read` regardless of server scope.
    pub fn effective_scope(self, binding_scope: SessionScope) -> SessionScope {
        match self {
            Self::Reviewer => SessionScope::Read,
            Self::Writer | Self::Architect => binding_scope,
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
            local_mcp_stale: false,
            local_mcp_stale_reason: None,
            parent_code_repo_warning: None,
            resumable_slots: HashMap::new(),
        }
    }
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
    pub raw_result: Value,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpPromptResult {
    pub stop_reason: Option<String>,
    pub usage: Option<Value>,
    pub raw_result: Value,
}

struct PendingPermissionEntry {
    rpc_id: Value,
    info: AcpPendingPermission,
}

type PendingRpcMap = Arc<Mutex<HashMap<String, oneshot::Sender<Result<Value, AcpRpcError>>>>>;
type PendingPermissionMap = Arc<Mutex<HashMap<String, PendingPermissionEntry>>>;
type StderrRing = Arc<Mutex<VecDeque<String>>>;

struct InFlightPromptGuard {
    flag: Arc<AtomicBool>,
}

impl InFlightPromptGuard {
    fn try_acquire(flag: Arc<AtomicBool>) -> Result<Self, String> {
        flag.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .map(|_| Self { flag })
            .map_err(|_| {
                "An ACP prompt is already in flight; wait for completion or cancel it first"
                    .to_string()
            })
    }
}

impl Drop for InFlightPromptGuard {
    fn drop(&mut self) {
        self.flag.store(false, Ordering::Release);
    }
}

type ResettingSlotsSet = Arc<std::sync::Mutex<HashSet<AcpRoleSlot>>>;

struct SlotResetGuard {
    resetting_slots: ResettingSlotsSet,
    slot: AcpRoleSlot,
}

impl SlotResetGuard {
    fn is_resetting(resetting_slots: &ResettingSlotsSet, slot: AcpRoleSlot) -> bool {
        let guard = match resetting_slots.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        guard.contains(&slot)
    }

    fn try_acquire(resetting_slots: ResettingSlotsSet, slot: AcpRoleSlot) -> Result<Self, String> {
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
struct AcpSlotSession {
    slot: AcpRoleSlot,
    session_id: String,
    cwd: String,
    config_options: Vec<Value>,
    attached_local_mcp: bool,
    local_mcp_scope: Option<String>,
    effective_mcp_scope: Option<String>,
    local_mcp_profile: Option<String>,
    attached_mcp_binding: Option<LocalMcpBinding>,
    parent_code_repo_warning: Option<String>,
    in_flight_prompt: Arc<AtomicBool>,
}

type AcpStdinWriter = Arc<Mutex<Box<dyn AsyncWrite + Send + Unpin>>>;

struct ActiveAcpConnection {
    epoch: u64,
    child: Option<Child>,
    stdin: AcpStdinWriter,
    next_id: AtomicU64,
    pending_rpc: PendingRpcMap,
    pending_permissions: PendingPermissionMap,
    binary_path: String,
    agent_name: Option<String>,
    agent_version: Option<String>,
    protocol_version: Option<u64>,
    auth_methods: Vec<AcpAuthMethod>,
    slots: HashMap<AcpRoleSlot, AcpSlotSession>,
    active_slot: AcpRoleSlot,
    resetting_slots: ResettingSlotsSet,
    connect_cwd: Option<String>,
    connect_parent_code_repo_warning: Option<String>,
    http_mcp_enabled: bool,
    supports_http_mcp: Option<bool>,
    supports_load_session: Option<bool>,
    stderr_ring: StderrRing,
}

impl ActiveAcpConnection {
    fn find_slot_by_session_id(&self, session_id: &str) -> Option<&AcpSlotSession> {
        self.slots.values().find(|s| s.session_id == session_id)
    }

    fn find_slot_mut_by_session_id(&mut self, session_id: &str) -> Option<&mut AcpSlotSession> {
        self.slots.values_mut().find(|s| s.session_id == session_id)
    }

    fn live_session_ids(&self) -> HashSet<String> {
        self.slots.values().map(|s| s.session_id.clone()).collect()
    }
}

#[derive(Clone)]
enum AcpEventTarget {
    App(AppHandle),
    #[cfg(test)]
    TestSink(Arc<std::sync::Mutex<Vec<Value>>>),
}

impl AcpEventTarget {
    fn emit(&self, payload: Value) {
        match self {
            Self::App(app) => emit_acp_event(app, payload),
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
    fn into_string(self) -> String {
        format!("[ACP {}] {}", self.code, self.message)
    }
}

/// Shared managed state holding per-`AcpRoleSlot` isolated `agy acp` process containers.
#[derive(Default)]
pub struct AntigravityAcpState {
    pool: AcpSlotPool<ActiveAcpConnection>,
}

impl AntigravityAcpState {
    fn slot_container(
        &self,
        slot: AcpRoleSlot,
    ) -> &Arc<SlotConnectionContainer<ActiveAcpConnection>> {
        self.pool.container(slot)
    }

    fn all_containers(&self) -> [&Arc<SlotConnectionContainer<ActiveAcpConnection>>; 3] {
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

fn suppress_windows_console(_cmd: &mut Command) {
    #[cfg(windows)]
    {
        #[allow(unused_imports)]
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        _cmd.creation_flags(CREATE_NO_WINDOW);
    }
}

/// Build arguments for official `agy acp`.
/// Strictly omits `--dangerously-skip-permissions` and `--override_user_agent_name`.
pub(crate) fn build_acp_args(enable_http_mcp: bool) -> Vec<String> {
    let mut args = vec!["acp".to_string()];
    if enable_http_mcp {
        // Per https://antigravity.google/docs/ide/extensions/acp#flags:
        // `--process-per-session` is required when the editor configures HTTP MCP servers.
        args.push("--process-per-session".to_string());
    }
    args
}

/// Build the official ACP v1 `initialize` request payload with honest `clientInfo`.
pub(crate) fn build_initialize_params() -> Value {
    json!({
        "protocolVersion": 1,
        "clientInfo": {
            "name": "niko-buddy",
            "version": env!("CARGO_PKG_VERSION"),
        },
        "clientCapabilities": {}
    })
}

/// Build the ACP v1 `session/request_permission` client response payload.
pub(crate) fn build_permission_response_result(option_id: Option<&str>) -> Value {
    match option_id.map(str::trim).filter(|s| !s.is_empty()) {
        Some(id) => json!({
            "outcome": {
                "outcome": "selected",
                "optionId": id,
            }
        }),
        None => json!({
            "outcome": {
                "outcome": "cancelled",
            }
        }),
    }
}

/// Ensure `127.0.0.1`, `localhost`, and `::1` are all present in `NO_PROXY` / `no_proxy`
/// without duplicates so loopback MCP requests never get hijacked by a system HTTP proxy.
pub(crate) fn merge_loopback_no_proxy(existing: Option<&str>) -> String {
    let mut entries: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    if let Some(raw) = existing {
        for part in raw.split(',') {
            let trimmed = part.trim();
            if trimmed.is_empty() {
                continue;
            }
            let key = trimmed.to_ascii_lowercase();
            if seen.insert(key) {
                entries.push(trimmed.to_string());
            }
        }
    }

    for required in ["127.0.0.1", "localhost", "::1"] {
        if seen.insert(required.to_string()) {
            entries.push(required.to_string());
        }
    }

    entries.join(",")
}

/// Fail-closed spawn CWD resolver: only accepts an existing absolute directory,
/// otherwise falls back to the dedicated app-owned CLI workspace directory.
fn resolve_spawn_cwd(cwd: Option<&str>) -> Result<PathBuf, String> {
    if let Some(trimmed) = cwd.map(str::trim).filter(|s| !s.is_empty()) {
        let path = Path::new(trimmed);
        if path.is_absolute() && path.is_dir() {
            return Ok(path.to_path_buf());
        }
    }
    ensure_cli_workspace_dir()
}

/// Redact case-insensitive `Bearer <token>` values to `Bearer [REDACTED]` while preserving
/// surrounding punctuation and JSON delimiters. Idempotent on already-redacted text.
pub(crate) fn redact_bearer_tokens(input: &str) -> String {
    let bytes = input.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len);
    let mut i = 0;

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
                        out.push_str("Bearer [REDACTED]");
                        i = ws_end + "[REDACTED]".len();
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
                        out.push_str("Bearer [REDACTED]");
                        i = ws_end + tok_len;
                        continue;
                    }
                }
            }
        }

        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }

    out
}

/// Redact `Authorization: Basic <token>` / `authorization=Basic <token>` patterns (case-insensitive, idempotent).
fn redact_basic_auth_tokens(input: &str) -> String {
    let bytes = input.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len);
    let mut i = 0;

    while i < len {
        if i + 13 <= len && bytes[i..i + 13].eq_ignore_ascii_case(b"authorization") {
            let prev_ok = i == 0 || {
                let prev = bytes[i - 1];
                !(prev.is_ascii_alphanumeric() || prev == b'_')
            };
            if prev_ok {
                let mut p = i + 13;
                while p < len && matches!(bytes[p], b' ' | b'\t') {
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
                                out.push_str(&input[i..p]);
                                out.push_str("Basic [REDACTED]");
                                i = ws_end + "[REDACTED]".len();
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
                                out.push_str(&input[i..p]);
                                out.push_str("Basic [REDACTED]");
                                i = ws_end + tok_len;
                                continue;
                            }
                        }
                    }
                }
            }
        }

        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }

    out
}

/// Redact sensitive credential patterns (`Bearer <token>` and `Authorization: Basic <token>`).
pub(crate) fn redact_sensitive_text(input: &str) -> String {
    let bearer_redacted = redact_bearer_tokens(input);
    redact_basic_auth_tokens(&bearer_redacted)
}

/// UTF-8 char-safe truncation guaranteed to return `<= max_chars` Unicode scalar values.
fn truncate_chars(s: &str, max_chars: usize) -> String {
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
enum BoundedLineOutcome {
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
async fn read_bounded_stdout_line<R: AsyncBufRead + Unpin>(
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
async fn read_bounded_line<R: AsyncBufRead + Unpin>(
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

async fn append_stderr_tail(base_err: String, stderr_ring: &StderrRing) -> String {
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
        Value::String(s) => Value::String(redact_sensitive_text(&s)),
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
            Some("tool_call" | "tool_call_update" | "config_option_update")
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

/// Check whether an incoming `config_option_update` session id matches the active session.
/// An update carrying an explicit `sessionId` MUST NOT match when active session is `None`.
pub(crate) fn config_update_session_matches(
    event_session_id: Option<&str>,
    active_session_id: Option<&str>,
) -> bool {
    match (event_session_id, active_session_id) {
        (Some(es), Some(asid)) => es == asid,
        (Some(_), None) => false,
        (None, _) => true,
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct ParsedAgentCapabilities {
    pub supports_http_mcp: Option<bool>,
    pub supports_load_session: Option<bool>,
}

/// Parse `agentCapabilities` / `agent_capabilities` from ACP `initialize` result.
///
/// Guardrail G-A3:
/// - When `agentCapabilities` / `agent_capabilities` object is present, return
///   `Some(http == Some(true))` and `Some(load_session == Some(true))`.
/// - When `agentCapabilities` is completely absent (minimal legacy/mock fixture), leave both `None`.
pub(crate) fn parse_agent_capabilities(init_res: &Value) -> ParsedAgentCapabilities {
    let Some(caps) = init_res
        .get("agentCapabilities")
        .or_else(|| init_res.get("agent_capabilities"))
        .and_then(Value::as_object)
    else {
        return ParsedAgentCapabilities {
            supports_http_mcp: None,
            supports_load_session: None,
        };
    };

    let http = caps
        .get("mcpCapabilities")
        .or_else(|| caps.get("mcp_capabilities"))
        .and_then(Value::as_object)
        .and_then(|mcp| mcp.get("http"))
        .and_then(Value::as_bool);
    let load_session = caps
        .get("loadSession")
        .or_else(|| caps.get("load_session"))
        .and_then(Value::as_bool);

    ParsedAgentCapabilities {
        supports_http_mcp: Some(http == Some(true)),
        supports_load_session: Some(load_session == Some(true)),
    }
}

/// Pure staleness detector comparing the MCP server binding attached at `session/new` time
/// against the currently running MCP server binding.
///
/// Guardrail G-A3 exact priority order:
/// 1. `attached == None` -> `(false, None)`
/// 2. `current == None` -> `(true, Some("mcp_server_stopped"))`
/// 3. `c.port != a.port` -> `(true, Some("port_changed"))`
/// 4. `c.token_fingerprint != a.token_fingerprint` -> `(true, Some("token_rotated"))`
/// 5. `c.scope != a.scope` -> `(true, Some("scope_changed"))`
/// 6. `c.generation != a.generation` -> `(true, Some("server_restarted"))`
/// 7. otherwise -> `(false, None)`
pub(crate) fn compute_local_mcp_staleness(
    attached: Option<&LocalMcpBinding>,
    current: Option<&LocalMcpBinding>,
) -> (bool, Option<&'static str>) {
    let Some(a) = attached else {
        return (false, None);
    };
    let Some(c) = current else {
        return (true, Some("mcp_server_stopped"));
    };
    if c.port != a.port {
        return (true, Some("port_changed"));
    }
    if c.token_fingerprint != a.token_fingerprint {
        return (true, Some("token_rotated"));
    }
    if c.scope != a.scope {
        return (true, Some("scope_changed"));
    }
    if c.generation != a.generation {
        return (true, Some("server_restarted"));
    }
    (false, None)
}

pub(crate) fn parse_prompt_result(raw_result: Value) -> AcpPromptResult {
    let sanitized = sanitize_session_raw_result(raw_result);
    let stop_reason = sanitized
        .get("stopReason")
        .or_else(|| sanitized.get("stop_reason"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    let usage = sanitized.get("usage").filter(|v| !v.is_null()).cloned();
    AcpPromptResult {
        stop_reason,
        usage,
        raw_result: sanitized,
    }
}

/// Strip Windows verbatim prefix (`\\?\` / `\\?\UNC\`) for clean user-facing path display.
pub(crate) fn clean_display_path(path: &Path) -> String {
    let raw = path.to_string_lossy();
    if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{unc}");
    }
    if let Some(stripped) = raw.strip_prefix(r"\\?\") {
        return stripped.to_string();
    }
    raw.into_owned()
}

const MAX_PARENT_CODE_REPO_DEPTH: usize = 16;

/// Walk strictly ABOVE `cwd` (never flagging `cwd` itself) up to 16 ancestor directories
/// to detect code-repository pollution markers (`.git` dir/file, `AGENTS.md`, `GEMINI.md`).
///
/// Computed and cached at `connect` / `new_session` time so `antigravity_acp_status` stays O(1).
pub(crate) fn detect_parent_code_repo_warning(cwd: &Path) -> Option<String> {
    let resolved = std::fs::canonicalize(cwd).unwrap_or_else(|_| cwd.to_path_buf());
    let mut hits: Vec<String> = Vec::new();
    let mut current = resolved.parent();

    for _ in 0..MAX_PARENT_CODE_REPO_DEPTH {
        let Some(dir) = current else {
            break;
        };
        let mut markers: Vec<&'static str> = Vec::new();
        if std::fs::symlink_metadata(dir.join(".git"))
            .is_ok_and(|meta| meta.is_dir() || meta.is_file())
        {
            markers.push(".git");
        }
        if std::fs::symlink_metadata(dir.join("AGENTS.md")).is_ok_and(|meta| meta.is_file()) {
            markers.push("AGENTS.md");
        }
        if std::fs::symlink_metadata(dir.join("GEMINI.md")).is_ok_and(|meta| meta.is_file()) {
            markers.push("GEMINI.md");
        }
        if !markers.is_empty() {
            hits.push(format!(
                "{} ({})",
                clean_display_path(dir),
                markers.join(", ")
            ));
        }
        current = dir.parent();
    }

    if hits.is_empty() {
        None
    } else {
        Some(format!(
            "Detected parent code-repository marker(s) above the novel workspace: {}. Antigravity may inherit ancestor code rules or Git context; consider moving the novel folder outside code repositories.",
            hits.join("; ")
        ))
    }
}

/// Validate optional ACP `mcp_profile` argument (`None => WriterSub`; empty/unknown => `Err`).
pub(crate) fn resolve_acp_mcp_profile(raw: Option<&str>) -> Result<ToolProfile, String> {
    match raw {
        None => Ok(ToolProfile::WriterSub),
        Some(value) => ToolProfile::parse(value).ok_or_else(|| {
            format!(
                "Invalid ACP mcpProfile `{value}` (expected writer-sub, reviewer, architect, or full-legacy)"
            )
        }),
    }
}

/// Strictly resolve optional ACP `slot` argument (`None => fallback`; invalid => fail-closed `Err`).
pub(crate) fn resolve_acp_slot(
    raw: Option<&str>,
    fallback: AcpRoleSlot,
) -> Result<AcpRoleSlot, String> {
    match raw {
        None => Ok(fallback),
        Some(value) => AcpRoleSlot::parse(value).ok_or_else(|| {
            format!("Invalid ACP slot `{value}` (expected writer, reviewer, or architect)")
        }),
    }
}

/// Strictly resolve the MCP `ToolProfile` allowed for a given `AcpRoleSlot`.
/// - `Reviewer` is hard-locked to `ToolProfile::Reviewer` (fail-closed on any write/unknown profile).
/// - `Architect` accepts ONLY `None | Some("architect")` returning `ToolProfile::Architect`.
/// - `Writer` delegates to `resolve_acp_mcp_profile` for 100% single-slot backward compatibility.
pub(crate) fn resolve_slot_mcp_profile(
    slot: AcpRoleSlot,
    requested_profile: Option<&str>,
) -> Result<ToolProfile, String> {
    match slot {
        AcpRoleSlot::Reviewer => match requested_profile {
            None | Some("reviewer") => Ok(slot.default_profile()),
            Some(other) => Err(format!(
                "ACP slot `reviewer` is read-only and hard-locked to `reviewer` profile (rejected `{other}`)"
            )),
        },
        AcpRoleSlot::Architect => match requested_profile {
            None | Some("architect") => Ok(slot.default_profile()),
            Some(other) => Err(format!(
                "ACP slot `architect` only allows `architect` profile (rejected `{other}`)"
            )),
        },
        AcpRoleSlot::Writer => resolve_acp_mcp_profile(requested_profile),
    }
}

fn resolve_slot_for_session_in_pool(
    slots: &HashMap<AcpRoleSlot, AcpSlotSession>,
    active_slot: AcpRoleSlot,
    session_id: Option<&str>,
) -> Option<AcpRoleSlot> {
    match session_id.map(str::trim).filter(|s| !s.is_empty()) {
        Some(sid) => slots.values().find(|s| s.session_id == sid).map(|s| s.slot),
        None => slots.get(&active_slot).map(|s| s.slot),
    }
}

fn apply_config_options_update_to_slots(
    slots: &mut HashMap<AcpRoleSlot, AcpSlotSession>,
    active_slot: AcpRoleSlot,
    evt_sid: Option<&str>,
    opts: Vec<Value>,
) -> bool {
    match evt_sid.map(str::trim).filter(|s| !s.is_empty()) {
        Some(sid) => {
            if let Some(slot_sess) = slots
                .values_mut()
                .find(|s| config_update_session_matches(Some(sid), Some(s.session_id.as_str())))
            {
                slot_sess.config_options = opts;
                true
            } else {
                // Strict `(Some(_), None) => false`: unmapped sessionId must never leak into another slot.
                config_update_session_matches(Some(sid), None)
            }
        }
        None => {
            if let Some(active_sess) = slots.get_mut(&active_slot) {
                if config_update_session_matches(None, Some(active_sess.session_id.as_str())) {
                    active_sess.config_options = opts;
                    return true;
                }
            }
            false
        }
    }
}

fn resolve_live_slot_for_command<'a>(
    slots: &'a HashMap<AcpRoleSlot, AcpSlotSession>,
    active_slot: AcpRoleSlot,
    sid: &str,
    requested_slot: Option<&str>,
) -> Result<&'a AcpSlotSession, String> {
    if let Some(raw_slot) = requested_slot {
        let target_slot = resolve_acp_slot(Some(raw_slot), active_slot)?;
        let slot_sess = slots
            .get(&target_slot)
            .ok_or_else(|| format!("ACP slot `{}` has no active session", target_slot.as_str()))?;
        if slot_sess.session_id != sid {
            return Err(format!(
                "ACP session `{sid}` does not match slot `{}` active session `{}`",
                target_slot.as_str(),
                slot_sess.session_id
            ));
        }
        Ok(slot_sess)
    } else if let Some(active_sess) = slots.get(&active_slot).filter(|s| s.session_id == sid) {
        Ok(active_sess)
    } else if let Some(found) = slots.values().find(|s| s.session_id == sid) {
        Ok(found)
    } else {
        Err(format!("ACP session `{sid}` is not an active slot session"))
    }
}

pub(crate) struct LocalMcpAttachmentPlan {
    pub mcp_servers: Vec<Value>,
    pub attached_local_mcp: bool,
    pub local_mcp_scope: Option<String>,
    pub local_mcp_profile: Option<String>,
    pub local_mcp_skip_reason: Option<String>,
    pub attached_mcp_binding: Option<LocalMcpBinding>,
}

pub(crate) fn plan_local_mcp_attachment(
    attach_local_mcp: Option<bool>,
    http_mcp_enabled: bool,
    supports_http_mcp: Option<bool>,
    running_info: Option<(u16, String, LocalMcpBinding)>,
    mcp_profile: ToolProfile,
) -> LocalMcpAttachmentPlan {
    if attach_local_mcp != Some(true) {
        return LocalMcpAttachmentPlan {
            mcp_servers: Vec::new(),
            attached_local_mcp: false,
            local_mcp_scope: None,
            local_mcp_profile: None,
            local_mcp_skip_reason: None,
            attached_mcp_binding: None,
        };
    }
    if !http_mcp_enabled {
        return LocalMcpAttachmentPlan {
            mcp_servers: Vec::new(),
            attached_local_mcp: false,
            local_mcp_scope: None,
            local_mcp_profile: None,
            local_mcp_skip_reason: Some("http_mcp_disabled".to_string()),
            attached_mcp_binding: None,
        };
    }
    if supports_http_mcp == Some(false) {
        return LocalMcpAttachmentPlan {
            mcp_servers: Vec::new(),
            attached_local_mcp: false,
            local_mcp_scope: None,
            local_mcp_profile: None,
            local_mcp_skip_reason: Some("agent_unsupported".to_string()),
            attached_mcp_binding: None,
        };
    }
    match running_info {
        Some((port, token, binding)) => {
            let scope = binding.scope;
            let profile_id = mcp_profile.as_str();
            LocalMcpAttachmentPlan {
                mcp_servers: vec![json!({
                    "type": "http",
                    "name": "niko-buddy",
                    "url": format!("http://127.0.0.1:{port}/mcp?profile={profile_id}"),
                    "headers": [
                        { "name": "Authorization", "value": format!("Bearer {token}") },
                        { "name": "X-Niko-Profile", "value": profile_id }
                    ]
                })],
                attached_local_mcp: true,
                local_mcp_scope: Some(scope.as_str().to_string()),
                local_mcp_profile: Some(profile_id.to_string()),
                local_mcp_skip_reason: None,
                attached_mcp_binding: Some(binding),
            }
        }
        None => LocalMcpAttachmentPlan {
            mcp_servers: Vec::new(),
            attached_local_mcp: false,
            local_mcp_scope: None,
            local_mcp_profile: None,
            local_mcp_skip_reason: Some("mcp_server_not_running".to_string()),
            attached_mcp_binding: None,
        },
    }
}

fn validate_prompt_inputs(
    session_id: &str,
    text: &str,
    context_text: Option<&str>,
) -> Result<(String, String), String> {
    if text.len() > MAX_PROMPT_TEXT_BYTES {
        return Err(format!(
            "Prompt text exceeds maximum size of {MAX_PROMPT_TEXT_BYTES} bytes"
        ));
    }
    let prompt_text = text.trim().to_string();
    if prompt_text.is_empty() {
        return Err("Prompt text cannot be empty".to_string());
    }
    if let Some(ctx) = context_text {
        if ctx.len() > MAX_CONTEXT_TEXT_BYTES {
            return Err(format!(
                "Attached context exceeds maximum size of {MAX_CONTEXT_TEXT_BYTES} bytes"
            ));
        }
    }
    let sid = session_id.trim().to_string();
    if sid.is_empty() {
        return Err("ACP sessionId cannot be empty".to_string());
    }
    Ok((sid, prompt_text))
}

async fn rollback_permission_if_epoch(
    conn_epoch: &AtomicU64,
    pending_perms: &PendingPermissionMap,
    my_epoch: u64,
    req_key: String,
    entry: PendingPermissionEntry,
) {
    if conn_epoch.load(Ordering::Acquire) == my_epoch {
        pending_perms.lock().await.insert(req_key, entry);
    }
}

/// Parse incoming `session/request_permission` params into a normalized UI struct.
pub(crate) fn parse_permission_request(request_id: String, params: &Value) -> AcpPendingPermission {
    // Sanitize FIRST so title, raw_input_summary, and raw_params all derive from the redacted view
    // and secrets (Basic auth, accessToken, x-api-key, secret, mcpServers) can never leak.
    let sanitized = sanitize_session_raw_result(params.clone());
    let session_id = sanitized
        .get("sessionId")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let tool_call = sanitized.get("toolCall");
    let title = redact_sensitive_text(
        sanitized
            .get("title")
            .and_then(Value::as_str)
            .or_else(|| {
                tool_call
                    .and_then(|tc| tc.get("title"))
                    .and_then(Value::as_str)
            })
            .unwrap_or("Antigravity requests permission"),
    );

    let tool_kind = tool_call
        .and_then(|tc| tc.get("kind"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);

    let mut locations = Vec::new();
    let raw_locations = tool_call
        .and_then(|tc| tc.get("locations"))
        .and_then(Value::as_array)
        .filter(|arr| !arr.is_empty())
        .or_else(|| sanitized.get("locations").and_then(Value::as_array));
    if let Some(arr) = raw_locations {
        for loc in arr {
            if locations.len() >= MAX_PERMISSION_LOCATIONS {
                break;
            }
            match loc {
                Value::String(s) => {
                    let trimmed = s.trim();
                    if !trimmed.is_empty() {
                        locations.push(trimmed.to_string());
                    }
                }
                Value::Object(obj) => {
                    if let Some(path) = obj
                        .get("path")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        let line = obj.get("line").and_then(|v| {
                            v.as_u64()
                                .or_else(|| v.as_i64().and_then(|n| u64::try_from(n).ok()))
                        });
                        match line {
                            Some(line_no) => locations.push(format!("{path}:{line_no}")),
                            None => locations.push(path.to_string()),
                        }
                    }
                }
                _ => {}
            }
        }
    }

    let raw_input_summary = tool_call
        .and_then(|tc| tc.get("rawInput"))
        .filter(|v| !v.is_null())
        .and_then(|v| {
            let serialized = match v {
                Value::String(s) => s.clone(),
                other => serde_json::to_string(other).ok()?,
            };
            if serialized.trim().is_empty() {
                return None;
            }
            let redacted = redact_sensitive_text(&serialized);
            Some(truncate_chars(&redacted, MAX_RAW_INPUT_SUMMARY_CHARS))
        });

    let mut options = Vec::new();
    if let Some(arr) = sanitized.get("options").and_then(Value::as_array) {
        for opt in arr {
            let opt_id = opt
                .get("optionId")
                .or_else(|| opt.get("id"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            if let Some(option_id) = opt_id {
                let name = opt
                    .get("name")
                    .or_else(|| opt.get("label"))
                    .and_then(Value::as_str)
                    .unwrap_or(option_id)
                    .to_string();
                let kind = opt.get("kind").and_then(Value::as_str).map(String::from);
                options.push(AcpPermissionOption {
                    option_id: option_id.to_string(),
                    name,
                    kind,
                });
            }
        }
    }

    AcpPendingPermission {
        request_id,
        session_id,
        slot: None,
        title,
        options,
        tool_kind,
        locations,
        raw_input_summary,
        raw_params: sanitized,
    }
}

fn rpc_id_key(id: &Value) -> String {
    match id {
        Value::Number(n) => n.to_string(),
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

async fn write_jsonrpc_line_to<W: AsyncWrite + Unpin>(
    writer: &Arc<Mutex<W>>,
    payload: &Value,
) -> Result<(), String> {
    let mut line = serde_json::to_string(payload)
        .map_err(|e| format!("Failed to serialize ACP JSON-RPC payload: {e}"))?;
    line.push('\n');
    let mut guard = writer.lock().await;
    guard
        .write_all(line.as_bytes())
        .await
        .map_err(|e| format!("Failed to write to agy acp stdin: {e}"))?;
    guard
        .flush()
        .await
        .map_err(|e| format!("Failed to flush agy acp stdin: {e}"))?;
    Ok(())
}

async fn write_jsonrpc_line(stdin: &AcpStdinWriter, payload: &Value) -> Result<(), String> {
    write_jsonrpc_line_to(stdin, payload).await
}

/// Drain all pending permission requests and send JSON-RPC cancelled responses to `writer`.
/// Returns drained request IDs so callers can emit `permission_resolved` to the WebView.
async fn drain_pending_permissions<W: AsyncWrite + Unpin>(
    pending_permissions: &PendingPermissionMap,
    writer: &Arc<Mutex<W>>,
) -> Vec<String> {
    let drained: Vec<(String, PendingPermissionEntry)> =
        pending_permissions.lock().await.drain().collect();
    let mut drained_ids = Vec::with_capacity(drained.len());
    for (req_key, entry) in drained {
        let reply = json!({
            "jsonrpc": "2.0",
            "id": entry.rpc_id,
            "result": build_permission_response_result(None),
        });
        let _ = write_jsonrpc_line_to(writer, &reply).await;
        drained_ids.push(req_key);
    }
    drained_ids
}

/// Drain any stale pending permission requests whose `session_id` does not match `keep_session_id`.
#[cfg_attr(not(test), allow(dead_code))]
async fn drain_stale_session_permissions<W: AsyncWrite + Unpin>(
    pending_permissions: &PendingPermissionMap,
    writer: &Arc<Mutex<W>>,
    keep_session_id: &str,
) -> Vec<String> {
    let drained: Vec<(String, PendingPermissionEntry)> = {
        let mut map = pending_permissions.lock().await;
        let stale_keys: Vec<String> = map
            .iter()
            .filter(|(_, entry)| entry.info.session_id != keep_session_id)
            .map(|(k, _)| k.clone())
            .collect();
        stale_keys
            .into_iter()
            .filter_map(|k| map.remove(&k).map(|e| (k, e)))
            .collect()
    };
    let mut drained_ids = Vec::with_capacity(drained.len());
    for (req_key, entry) in drained {
        let reply = json!({
            "jsonrpc": "2.0",
            "id": entry.rpc_id,
            "result": build_permission_response_result(None),
        });
        let _ = write_jsonrpc_line_to(writer, &reply).await;
        drained_ids.push(req_key);
    }
    drained_ids
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct DrainedPermission {
    request_id: String,
    session_id: String,
    slot: Option<String>,
}

async fn cancel_and_collect_drained_permissions<W: AsyncWrite + Unpin>(
    drained: Vec<(String, PendingPermissionEntry)>,
    writer: &Arc<Mutex<W>>,
) -> Vec<DrainedPermission> {
    let mut items = Vec::with_capacity(drained.len());
    for (req_key, entry) in drained {
        let reply = json!({
            "jsonrpc": "2.0",
            "id": entry.rpc_id,
            "result": build_permission_response_result(None),
        });
        let _ = write_jsonrpc_line_to(writer, &reply).await;
        items.push(DrainedPermission {
            request_id: req_key,
            session_id: entry.info.session_id,
            slot: entry.info.slot,
        });
    }
    items
}

/// Drain pending permission requests belonging ONLY to `target_session_id`
/// and send JSON-RPC cancelled responses to `writer`, leaving all other live slots untouched.
async fn drain_session_permissions<W: AsyncWrite + Unpin>(
    pending_permissions: &PendingPermissionMap,
    writer: &Arc<Mutex<W>>,
    target_session_id: &str,
) -> Vec<DrainedPermission> {
    let drained: Vec<(String, PendingPermissionEntry)> = {
        let mut map = pending_permissions.lock().await;
        let matching_keys: Vec<String> = map
            .iter()
            .filter(|(_, entry)| entry.info.session_id == target_session_id)
            .map(|(k, _)| k.clone())
            .collect();
        matching_keys
            .into_iter()
            .filter_map(|k| map.remove(&k).map(|e| (k, e)))
            .collect()
    };
    cancel_and_collect_drained_permissions(drained, writer).await
}

/// Drain pending permission requests whose `session_id` is NOT present in `live_session_ids`
/// and send JSON-RPC cancelled responses to `writer`, leaving all live slot sessions untouched.
async fn drain_unmapped_session_permissions<W: AsyncWrite + Unpin>(
    pending_permissions: &PendingPermissionMap,
    writer: &Arc<Mutex<W>>,
    live_session_ids: &HashSet<String>,
) -> Vec<DrainedPermission> {
    let drained: Vec<(String, PendingPermissionEntry)> = {
        let mut map = pending_permissions.lock().await;
        let stale_keys: Vec<String> = map
            .iter()
            .filter(|(_, entry)| !live_session_ids.contains(&entry.info.session_id))
            .map(|(k, _)| k.clone())
            .collect();
        stale_keys
            .into_iter()
            .filter_map(|k| map.remove(&k).map(|e| (k, e)))
            .collect()
    };
    cancel_and_collect_drained_permissions(drained, writer).await
}

fn build_permission_resolved_event(
    request_id: &str,
    option_id: Option<&str>,
    session_id: Option<&str>,
    slot: Option<&str>,
) -> Value {
    let mut event = json!({
        "kind": "permission_resolved",
        "requestId": request_id,
        "optionId": option_id,
    });
    if let Some(obj) = event.as_object_mut() {
        if let Some(sid) = session_id.map(str::trim).filter(|s| !s.is_empty()) {
            obj.insert("sessionId".to_string(), Value::String(sid.to_string()));
        }
        if let Some(slot_name) = slot.map(str::trim).filter(|s| !s.is_empty()) {
            obj.insert("slot".to_string(), Value::String(slot_name.to_string()));
        }
    }
    event
}

type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Sink abstraction for the stdout JSON-RPC demultiplexer, enabling deterministic
/// `tokio::io::duplex` async E2E testing without a live Tauri `AppHandle`.
trait DemuxSessionSink: Send + Sync {
    fn is_epoch_active(&self) -> bool;
    fn resolve_rpc_response<'a>(
        &'a self,
        key: String,
        result: Result<Value, AcpRpcError>,
    ) -> BoxFuture<'a, ()>;
    fn write_client_reply<'a>(&'a self, payload: Value) -> BoxFuture<'a, ()>;
    fn insert_pending_permission<'a>(
        &'a self,
        req_key: String,
        entry: PendingPermissionEntry,
    ) -> BoxFuture<'a, ()>;
    fn update_config_options<'a>(
        &'a self,
        evt_sid: Option<String>,
        opts: Vec<Value>,
    ) -> BoxFuture<'a, ()>;
    fn resolve_slot_for_session<'a>(
        &'a self,
        _session_id: Option<&'a str>,
    ) -> BoxFuture<'a, Option<String>> {
        Box::pin(async { None })
    }
    fn emit_event(&self, payload: Value);
    fn on_loop_exit<'a>(&'a self) -> BoxFuture<'a, ()>;
}

/// Core ACP stdout JSON-RPC demultiplexer loop.
///
/// Safety properties:
/// - Enforces a top-of-loop (and post-read / pre-emit) epoch fence so stale connections exit immediately.
/// - Reads lines with a bounded `fill_buf()`/`consume()` reader capped at `max_line_bytes` (16 MiB in prod).
/// - Emits a redacted `protocol_warning` on oversized lines and stays cleanly framed for subsequent lines.
/// - Applies targeted redaction to `tool_call`/`tool_call_update` payloads while leaving prose untouched.
async fn run_stdout_demux_loop<R, S>(mut reader: R, sink: S, max_line_bytes: usize)
where
    R: AsyncBufRead + Unpin,
    S: DemuxSessionSink,
{
    loop {
        if !sink.is_epoch_active() {
            break;
        }
        let outcome = match read_bounded_stdout_line(&mut reader, max_line_bytes).await {
            Ok(o) => o,
            Err(e) => {
                log::debug!("[antigravity-acp stdout read error] {e}");
                break;
            }
        };
        if !sink.is_epoch_active() {
            break;
        }

        let line = match outcome {
            BoundedLineOutcome::Eof => break,
            BoundedLineOutcome::Oversized { bytes, preview } => {
                let redacted_preview = redact_sensitive_text(&preview);
                log::warn!(
                    "[antigravity-acp] dropped oversized stdout line ({bytes} bytes > {max_line_bytes} bytes)"
                );
                sink.emit_event(json!({
                    "kind": "protocol_warning",
                    "code": "oversized_stdout_line",
                    "bytes": bytes,
                    "limitBytes": max_line_bytes,
                    "preview": redacted_preview,
                    "message": format!(
                        "Dropped oversized ACP stdout line ({bytes} bytes exceeds {max_line_bytes}-byte limit)"
                    ),
                }));
                continue;
            }
            BoundedLineOutcome::Line(l) => l,
        };

        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(msg) = serde_json::from_str::<Value>(trimmed) else {
            let redacted_preview = truncate_chars(&redact_sensitive_text(trimmed), 512);
            log::debug!("[antigravity-acp non-json stdout] {redacted_preview}");
            continue;
        };

        let has_method = msg.get("method").and_then(Value::as_str).is_some();
        let id_opt = msg.get("id").filter(|v| !v.is_null()).cloned();

        if !has_method {
            // Incoming JSON-RPC response to a client request.
            if let Some(id_val) = id_opt {
                let key = rpc_id_key(&id_val);
                if let Some(rpc_err) = extract_rpc_error(&msg) {
                    sink.resolve_rpc_response(key, Err(rpc_err)).await;
                } else {
                    let res = msg.get("result").cloned().unwrap_or(Value::Null);
                    sink.resolve_rpc_response(key, Ok(res)).await;
                }
            }
            continue;
        }

        let method = msg
            .get("method")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let params = msg.get("params").cloned().unwrap_or(Value::Null);

        if let Some(id_val) = id_opt {
            // Incoming JSON-RPC request from Agent -> Client.
            if method == "session/request_permission" {
                if !sink.is_epoch_active() {
                    let reply = json!({
                        "jsonrpc": "2.0",
                        "id": id_val,
                        "result": build_permission_response_result(None),
                    });
                    sink.write_client_reply(reply).await;
                    break;
                }
                let req_key = rpc_id_key(&id_val);
                let mut info = parse_permission_request(req_key.clone(), &params);
                let perm_sid =
                    (!info.session_id.trim().is_empty()).then_some(info.session_id.trim());
                let resolved_slot = sink.resolve_slot_for_session(perm_sid).await;
                info.slot = resolved_slot.clone();
                if !sink.is_epoch_active() {
                    let reply = json!({
                        "jsonrpc": "2.0",
                        "id": id_val,
                        "result": build_permission_response_result(None),
                    });
                    sink.write_client_reply(reply).await;
                    break;
                }
                sink.insert_pending_permission(
                    req_key,
                    PendingPermissionEntry {
                        rpc_id: id_val,
                        info: info.clone(),
                    },
                )
                .await;
                if sink.is_epoch_active() {
                    let mut event = json!({
                        "kind": "permission_request",
                        "permission": info,
                    });
                    if let Some(slot_name) = resolved_slot {
                        if let Some(obj) = event.as_object_mut() {
                            obj.insert("slot".to_string(), Value::String(slot_name));
                        }
                    }
                    sink.emit_event(event);
                }
            } else {
                // Unsupported client-side method: respond cleanly with JSON-RPC MethodNotFound.
                let err_reply = json!({
                    "jsonrpc": "2.0",
                    "id": id_val,
                    "error": {
                        "code": -32601,
                        "message": format!("Client does not implement `{method}`"),
                    }
                });
                sink.write_client_reply(err_reply).await;
            }
        } else if method == "session/update" {
            if !sink.is_epoch_active() {
                break;
            }
            let sanitized_params = sanitize_session_update_params(params);
            let evt_sid = sanitized_params
                .get("sessionId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from);
            // Sync cached configOptions if the server pushes a `config_option_update`
            // using the already-sanitized payload so secrets never enter cached state.
            if let Some(opts) = sanitized_params
                .get("update")
                .and_then(|u| u.get("configOptions"))
                .and_then(Value::as_array)
            {
                sink.update_config_options(evt_sid.clone(), opts.clone())
                    .await;
            }
            let resolved_slot = sink.resolve_slot_for_session(evt_sid.as_deref()).await;
            if sink.is_epoch_active() {
                let mut event = json!({
                    "kind": "session_update",
                    "params": sanitized_params,
                });
                if let Some(slot_name) = resolved_slot {
                    if let Some(obj) = event.as_object_mut() {
                        obj.insert("slot".to_string(), Value::String(slot_name));
                    }
                }
                sink.emit_event(event);
            }
        }
    }

    sink.on_loop_exit().await;
}

struct ProductionDemuxSink {
    my_slot: AcpRoleSlot,
    my_epoch: u64,
    conn_epoch: Arc<AtomicU64>,
    pending_rpc: PendingRpcMap,
    pending_permissions: PendingPermissionMap,
    stdin: AcpStdinWriter,
    conn: Arc<Mutex<Option<ActiveAcpConnection>>>,
    exit_guard: Arc<std::sync::Mutex<Option<(u64, ProcessTree)>>>,
    runtime: Arc<SlotRuntime>,
    event_target: AcpEventTarget,
}

impl DemuxSessionSink for ProductionDemuxSink {
    fn is_epoch_active(&self) -> bool {
        self.conn_epoch.load(Ordering::Acquire) == self.my_epoch
    }

    fn resolve_rpc_response<'a>(
        &'a self,
        key: String,
        result: Result<Value, AcpRpcError>,
    ) -> BoxFuture<'a, ()> {
        Box::pin(async move {
            if let Some(tx) = self.pending_rpc.lock().await.remove(&key) {
                let _ = tx.send(result);
            }
        })
    }

    fn write_client_reply<'a>(&'a self, payload: Value) -> BoxFuture<'a, ()> {
        Box::pin(async move {
            let _ = write_jsonrpc_line(&self.stdin, &payload).await;
        })
    }

    fn insert_pending_permission<'a>(
        &'a self,
        req_key: String,
        entry: PendingPermissionEntry,
    ) -> BoxFuture<'a, ()> {
        Box::pin(async move {
            self.pending_permissions.lock().await.insert(req_key, entry);
        })
    }

    fn update_config_options<'a>(
        &'a self,
        evt_sid: Option<String>,
        opts: Vec<Value>,
    ) -> BoxFuture<'a, ()> {
        Box::pin(async move {
            if let Some(active) = self.conn.lock().await.as_mut() {
                if active.epoch == self.my_epoch {
                    apply_config_options_update_to_slots(
                        &mut active.slots,
                        self.my_slot,
                        evt_sid.as_deref(),
                        opts,
                    );
                }
            }
        })
    }

    fn resolve_slot_for_session<'a>(
        &'a self,
        session_id: Option<&'a str>,
    ) -> BoxFuture<'a, Option<String>> {
        Box::pin(async move {
            let guard = self.conn.lock().await;
            let active = guard.as_ref()?;
            if active.epoch != self.my_epoch {
                return None;
            }
            resolve_slot_for_session_in_pool(&active.slots, self.my_slot, session_id)
                .map(|slot| slot.as_str().to_string())
        })
    }

    fn emit_event(&self, payload: Value) {
        self.event_target.emit(payload);
    }

    fn on_loop_exit<'a>(&'a self) -> BoxFuture<'a, ()> {
        Box::pin(async move {
            // EOF or epoch fence exit: fail ONLY this connection's waiters and clear ONLY this slot.
            let waiters: Vec<_> = self.pending_rpc.lock().await.drain().collect();
            for (_, tx) in waiters {
                let _ = tx.send(Err(AcpRpcError {
                    code: -32098,
                    message: "agy acp exited unexpectedly".to_string(),
                }));
            }
            self.pending_permissions.lock().await.clear();

            let mut conn_guard = self.conn.lock().await;
            if self.is_epoch_active()
                && conn_guard
                    .as_ref()
                    .is_some_and(|c| c.epoch == self.my_epoch)
            {
                let taken = conn_guard.take();
                drop(conn_guard);
                let resumable_meta = taken.and_then(|active| {
                    active
                        .slots
                        .get(&self.my_slot)
                        .map(|sess| ResumableSlotMetadata {
                            slot: self.my_slot.as_str().to_string(),
                            session_id: sess.session_id.clone(),
                            cwd: sess.cwd.clone(),
                            attach_local_mcp: sess.attached_local_mcp,
                            mcp_profile: sess.local_mcp_profile.clone(),
                        })
                });
                if let Some(meta) = resumable_meta.as_ref() {
                    self.runtime.set_resumable(meta.clone());
                } else {
                    self.runtime.clear_resumable();
                }
                self.runtime.set_last_exit_reason(Some("eof".to_string()));
                clear_exit_guard_if_epoch(&self.exit_guard, self.my_epoch);
                let mut evt = json!({
                    "kind": "disconnected",
                    "slot": self.my_slot.as_str(),
                    "reason": "eof",
                });
                if let Some(meta) = resumable_meta {
                    if let Some(obj) = evt.as_object_mut() {
                        obj.insert(
                            "resumableSessionId".to_string(),
                            Value::String(meta.session_id),
                        );
                        obj.insert("cwd".to_string(), Value::String(meta.cwd));
                    }
                }
                self.event_target.emit(evt);
            } else {
                drop(conn_guard);
                clear_exit_guard_if_epoch(&self.exit_guard, self.my_epoch);
            }
        })
    }
}

async fn send_rpc_request(
    stdin: &AcpStdinWriter,
    pending_rpc: &PendingRpcMap,
    id: u64,
    method: &str,
    params: Value,
    timeout: Duration,
) -> Result<Value, AcpRpcError> {
    let key = id.to_string();
    let (tx, rx) = oneshot::channel();
    pending_rpc.lock().await.insert(key.clone(), tx);

    let req = json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": method,
        "params": params,
    });
    if let Err(err) = write_jsonrpc_line(stdin, &req).await {
        pending_rpc.lock().await.remove(&key);
        return Err(AcpRpcError {
            code: -32099,
            message: err,
        });
    }

    match tokio::time::timeout(timeout, rx).await {
        Ok(Ok(result)) => result,
        Ok(Err(_)) => Err(AcpRpcError {
            code: -32098,
            message: format!("ACP connection closed while awaiting `{method}` response"),
        }),
        Err(_) => {
            pending_rpc.lock().await.remove(&key);
            Err(AcpRpcError {
                code: -32097,
                message: format!("ACP `{method}` timed out after {}s", timeout.as_secs()),
            })
        }
    }
}

fn emit_acp_event(app: &AppHandle, payload: Value) {
    let _ = app.emit("antigravity-acp:event", payload);
}

fn build_slot_status_snapshot(
    slot_sess: &AcpSlotSession,
    all_pending: &[AcpPendingPermission],
    current_mcp_binding: Option<&LocalMcpBinding>,
) -> AcpSlotStatusSnapshot {
    let slot_name = slot_sess.slot.as_str().to_string();
    let pending_permissions: Vec<AcpPendingPermission> = all_pending
        .iter()
        .filter(|perm| perm.session_id == slot_sess.session_id)
        .cloned()
        .map(|mut perm| {
            if perm.slot.is_none() {
                perm.slot = Some(slot_name.clone());
            }
            perm
        })
        .collect();
    let (local_mcp_stale, local_mcp_stale_reason) =
        compute_local_mcp_staleness(slot_sess.attached_mcp_binding.as_ref(), current_mcp_binding);
    AcpSlotStatusSnapshot {
        slot: slot_name,
        session_id: slot_sess.session_id.clone(),
        cwd: slot_sess.cwd.clone(),
        config_options: slot_sess.config_options.clone(),
        pending_permissions,
        attached_local_mcp: slot_sess.attached_local_mcp,
        local_mcp_scope: slot_sess.local_mcp_scope.clone(),
        effective_mcp_scope: slot_sess.effective_mcp_scope.clone(),
        local_mcp_profile: slot_sess.local_mcp_profile.clone(),
        read_only: slot_sess.slot.is_read_only(),
        in_flight_prompt: slot_sess.in_flight_prompt.load(Ordering::Acquire),
        local_mcp_stale,
        local_mcp_stale_reason: local_mcp_stale_reason.map(String::from),
        parent_code_repo_warning: slot_sess.parent_code_repo_warning.clone(),
    }
}

fn project_pool_status_snapshot(
    base: AcpStatusSnapshot,
    slots: &HashMap<AcpRoleSlot, AcpSlotSession>,
    active_slot: AcpRoleSlot,
    connect_cwd: Option<&str>,
    connect_parent_code_repo_warning: Option<&str>,
    all_pending: &[AcpPendingPermission],
    current_mcp_binding: Option<&LocalMcpBinding>,
) -> AcpStatusSnapshot {
    let mut slot_snapshots: HashMap<String, AcpSlotStatusSnapshot> =
        HashMap::with_capacity(slots.len());
    for slot_key in AcpRoleSlot::ALL {
        if let Some(slot_sess) = slots.get(&slot_key) {
            slot_snapshots.insert(
                slot_key.as_str().to_string(),
                build_slot_status_snapshot(slot_sess, all_pending, current_mcp_binding),
            );
        }
    }

    let active_slot_str = active_slot.as_str().to_string();
    let active_snap = slot_snapshots.get(&active_slot_str).cloned();

    let (
        active_session_id,
        cwd,
        config_options,
        pending_permissions,
        attached_local_mcp,
        local_mcp_scope,
        local_mcp_profile,
        in_flight_prompt,
        local_mcp_stale,
        local_mcp_stale_reason,
        parent_code_repo_warning,
    ) = match active_snap {
        Some(s) => (
            Some(s.session_id),
            Some(s.cwd),
            s.config_options,
            s.pending_permissions,
            s.attached_local_mcp,
            s.local_mcp_scope,
            s.local_mcp_profile,
            s.in_flight_prompt,
            s.local_mcp_stale,
            s.local_mcp_stale_reason,
            s.parent_code_repo_warning,
        ),
        None => (
            None,
            connect_cwd.map(String::from),
            Vec::new(),
            Vec::new(),
            false,
            None,
            None,
            false,
            false,
            None,
            connect_parent_code_repo_warning.map(String::from),
        ),
    };

    AcpStatusSnapshot {
        active_slot: active_slot_str,
        slots: slot_snapshots,
        active_session_id,
        cwd,
        config_options,
        pending_permissions,
        attached_local_mcp,
        local_mcp_scope,
        local_mcp_profile,
        in_flight_prompt,
        local_mcp_stale,
        local_mcp_stale_reason,
        parent_code_repo_warning,
        ..base
    }
}

async fn status_snapshot_from_state(
    state: &AntigravityAcpState,
    current_mcp_binding: Option<&LocalMcpBinding>,
) -> AcpStatusSnapshot {
    let active_slot = state.active_slot();
    let logical = state.pool.logical_connect_config();

    struct ConnMeta {
        binary_path: String,
        agent_name: Option<String>,
        agent_version: Option<String>,
        protocol_version: Option<u64>,
        auth_methods: Vec<AcpAuthMethod>,
        http_mcp_enabled: bool,
        supports_http_mcp: Option<bool>,
        supports_load_session: Option<bool>,
        connect_cwd: Option<String>,
        connect_parent_code_repo_warning: Option<String>,
    }

    let mut conn_metas: HashMap<AcpRoleSlot, ConnMeta> = HashMap::new();
    let mut all_slots: HashMap<AcpRoleSlot, AcpSlotSession> = HashMap::new();
    let mut all_pending: Vec<AcpPendingPermission> = Vec::new();
    let mut resumable_slots: HashMap<String, ResumableSlotMetadata> = HashMap::new();

    for slot in AcpRoleSlot::ALL {
        let container = state.slot_container(slot);
        let resumable = container.runtime.get_resumable();

        let (meta_opt, slot_sessions, slot_pending) = {
            let guard = container.conn.lock().await;
            if let Some(c) = guard.as_ref() {
                let pending: Vec<AcpPendingPermission> = c
                    .pending_permissions
                    .lock()
                    .await
                    .values()
                    .map(|entry| entry.info.clone())
                    .collect();
                let meta = ConnMeta {
                    binary_path: c.binary_path.clone(),
                    agent_name: c.agent_name.clone(),
                    agent_version: c.agent_version.clone(),
                    protocol_version: c.protocol_version,
                    auth_methods: c.auth_methods.clone(),
                    http_mcp_enabled: c.http_mcp_enabled,
                    supports_http_mcp: c.supports_http_mcp,
                    supports_load_session: c.supports_load_session,
                    connect_cwd: c.connect_cwd.clone(),
                    connect_parent_code_repo_warning: c.connect_parent_code_repo_warning.clone(),
                };
                let sessions: Vec<(AcpRoleSlot, AcpSlotSession)> =
                    c.slots.iter().map(|(k, v)| (*k, v.clone())).collect();
                (Some(meta), sessions, pending)
            } else {
                (None, Vec::new(), Vec::new())
            }
        };

        if let Some(meta) = meta_opt {
            conn_metas.insert(slot, meta);
        }
        for (s_key, s_val) in slot_sessions {
            all_slots.insert(s_key, s_val);
        }
        all_pending.extend(slot_pending);
        if let Some(res_meta) = resumable {
            if !all_slots.contains_key(&slot) {
                resumable_slots.insert(slot.as_str().to_string(), res_meta);
            }
        }
    }

    if conn_metas.is_empty() {
        return AcpStatusSnapshot {
            active_slot: active_slot.as_str().to_string(),
            resumable_slots,
            ..Default::default()
        };
    }

    let primary = conn_metas
        .get(&active_slot)
        .or_else(|| AcpRoleSlot::ALL.iter().find_map(|s| conn_metas.get(s)))
        .expect("non-empty conn_metas has primary entry");

    let connect_cwd = primary
        .connect_cwd
        .clone()
        .or_else(|| logical.as_ref().and_then(|cfg| cfg.connect_cwd.clone()));
    let connect_warn = primary
        .connect_parent_code_repo_warning
        .clone()
        .or_else(|| {
            logical
                .as_ref()
                .and_then(|cfg| cfg.connect_parent_code_repo_warning.clone())
        });

    let base = AcpStatusSnapshot {
        connected: true,
        binary_path: Some(primary.binary_path.clone()),
        agent_name: primary.agent_name.clone(),
        agent_version: primary.agent_version.clone(),
        protocol_version: primary.protocol_version,
        auth_methods: primary.auth_methods.clone(),
        http_mcp_enabled: primary.http_mcp_enabled,
        supports_http_mcp: primary.supports_http_mcp,
        supports_load_session: primary.supports_load_session,
        ..Default::default()
    };

    let mut snap = project_pool_status_snapshot(
        base,
        &all_slots,
        active_slot,
        connect_cwd.as_deref(),
        connect_warn.as_deref(),
        &all_pending,
        current_mcp_binding,
    );
    snap.resumable_slots = resumable_slots;
    snap
}

fn extract_rpc_error(msg: &Value) -> Option<AcpRpcError> {
    let err = msg.get("error").filter(|v| !v.is_null())?;
    let code = err.get("code").and_then(Value::as_i64).unwrap_or(-32096);
    let message = redact_sensitive_text(
        err.get("message")
            .and_then(Value::as_str)
            .unwrap_or("Unknown ACP error"),
    );
    Some(AcpRpcError { code, message })
}

async fn disconnect_slot_container(
    container: &Arc<SlotConnectionContainer<ActiveAcpConnection>>,
    event_target: Option<&AcpEventTarget>,
    clear_resumable: bool,
) -> bool {
    container.bump_epoch();
    if clear_resumable {
        container.runtime.clear_resumable();
        container
            .runtime
            .set_last_exit_reason(Some("closed".to_string()));
    }
    let active_opt = container.conn.lock().await.take();

    if let Some(mut active) = active_opt {
        let _ = drain_pending_permissions(&active.pending_permissions, &active.stdin).await;
        let waiters: Vec<_> = active.pending_rpc.lock().await.drain().collect();
        for (_, tx) in waiters {
            let _ = tx.send(Err(AcpRpcError {
                code: -32098,
                message: "ACP session disconnected".to_string(),
            }));
        }
        clear_exit_guard_if_epoch(&container.exit_guard, active.epoch);
        if let Some(ref mut child) = active.child {
            let _ = child.start_kill();
        }
        if let Some(target) = event_target {
            target.emit(json!({
                "kind": "disconnected",
                "slot": container.slot.as_str(),
                "reason": "closed",
            }));
        }
        true
    } else {
        clear_exit_guard(&container.exit_guard);
        false
    }
}

async fn any_slot_connected(state: &AntigravityAcpState) -> bool {
    for container in state.all_containers() {
        if container.conn.lock().await.is_some() {
            return true;
        }
    }
    false
}

async fn disconnect_inner(
    state: &AntigravityAcpState,
    slot: Option<AcpRoleSlot>,
    event_target: Option<&AcpEventTarget>,
) {
    if let Some(target_slot) = slot {
        disconnect_slot_container(state.slot_container(target_slot), event_target, true).await;
        state.pool.refresh_cooldown.clear(target_slot);
        if !any_slot_connected(state).await {
            state.pool.set_logical_connect_config(None);
        }
        return;
    }

    state.pool.set_logical_connect_config(None);
    state.pool.refresh_cooldown.clear_all();
    state.set_active_slot(AcpRoleSlot::Writer);
    let mut any_closed = false;
    for container in state.all_containers() {
        if disconnect_slot_container(container, None, true).await {
            any_closed = true;
        }
    }
    if any_closed {
        if let Some(target) = event_target {
            target.emit(json!({ "kind": "disconnected", "reason": "closed" }));
        }
    }
}

type RunningConnectionFuture<'a> =
    Pin<Box<dyn Future<Output = Option<(u16, String, LocalMcpBinding)>> + Send + 'a>>;

trait McpAttachmentSource: Sync {
    fn running_binding_fingerprint<'a>(
        &'a self,
    ) -> Pin<Box<dyn Future<Output = Option<LocalMcpBinding>> + Send + 'a>>;

    fn running_connection_info_with_binding<'a>(&'a self) -> RunningConnectionFuture<'a>;
}

impl McpAttachmentSource for McpServerHandle {
    fn running_binding_fingerprint<'a>(
        &'a self,
    ) -> Pin<Box<dyn Future<Output = Option<LocalMcpBinding>> + Send + 'a>> {
        Box::pin(McpServerHandle::running_binding_fingerprint(self))
    }

    fn running_connection_info_with_binding<'a>(&'a self) -> RunningConnectionFuture<'a> {
        Box::pin(McpServerHandle::running_connection_info_with_binding(self))
    }
}

async fn spawn_and_initialize_slot_connection(
    app: &AppHandle,
    state: &AntigravityAcpState,
    target_slot: AcpRoleSlot,
    effective_cwd: &Path,
    http_mcp: bool,
) -> Result<(String, Option<String>), String> {
    let container = state.slot_container(target_slot);
    disconnect_slot_container(container, None, true).await;
    let my_epoch = container.bump_epoch();

    let bin = find_agy_command().await?;
    let bin_str = bin.to_string_lossy().to_string();
    let args = build_acp_args(http_mcp);
    let effective_cwd_str = effective_cwd.to_string_lossy().to_string();
    let warning_cwd = effective_cwd.to_path_buf();
    let parent_code_repo_warning =
        tokio::task::spawn_blocking(move || detect_parent_code_repo_warning(&warning_cwd))
            .await
            .unwrap_or(None);

    let mut cmd = Command::new(&bin);
    suppress_windows_console(&mut cmd);
    let env_info = apply_local_cli_environment(&mut cmd);
    // MUST run AFTER `apply_local_cli_environment` (which otherwise overwrites or clears NO_PROXY).
    if http_mcp {
        let merged_no_proxy = merge_loopback_no_proxy(env_info.no_proxy.as_deref());
        cmd.env("NO_PROXY", &merged_no_proxy);
        cmd.env("no_proxy", &merged_no_proxy);
    }
    if let Some(path_env) = child_path_env().await {
        cmd.env("PATH", path_env);
    }
    cmd.current_dir(effective_cwd);
    cmd.args(&args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to start official `agy acp`: {e}"))?;

    let exit_tree = child.id().and_then(process_tree::attach_pid);
    if !container.install_exit_guard_if_epoch(my_epoch, exit_tree) {
        let _ = child.start_kill();
        return Err("ACP connection superseded or cancelled".to_string());
    }

    let child_stdin = child
        .stdin
        .take()
        .ok_or_else(|| "Missing stdin handle on agy acp".to_string())?;
    let stdin: AcpStdinWriter = Arc::new(Mutex::new(Box::new(child_stdin)));
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "Missing stdout handle on agy acp".to_string())?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| "Missing stderr handle on agy acp".to_string())?;

    let pending_rpc: PendingRpcMap = Arc::new(Mutex::new(HashMap::new()));
    let pending_permissions: PendingPermissionMap = Arc::new(Mutex::new(HashMap::new()));
    let stderr_ring: StderrRing =
        Arc::new(Mutex::new(VecDeque::with_capacity(STDERR_RING_CAPACITY)));

    // Spawn bounded, epoch-fenced, Bearer-redacting stderr reader (diagnostics only).
    let stderr_app = app.clone();
    let stderr_ring_task = Arc::clone(&stderr_ring);
    let stderr_conn_epoch = Arc::clone(&container.conn_epoch);
    let stderr_slot_name = target_slot.as_str().to_string();
    tokio::spawn(async move {
        let mut reader = BufReader::new(stderr);
        while let Ok(Some(line)) = read_bounded_line(&mut reader, MAX_STDERR_LINE_BYTES).await {
            if stderr_conn_epoch.load(Ordering::Acquire) != my_epoch {
                break;
            }
            let trimmed = line.trim();
            if !trimmed.is_empty() {
                let redacted = redact_sensitive_text(trimmed);
                {
                    let mut ring = stderr_ring_task.lock().await;
                    if ring.len() >= STDERR_RING_CAPACITY {
                        ring.pop_front();
                    }
                    ring.push_back(redacted.clone());
                }
                log::debug!("[antigravity-acp stderr:{stderr_slot_name}] {redacted}");
                emit_acp_event(
                    &stderr_app,
                    json!({
                        "kind": "stderr",
                        "slot": stderr_slot_name,
                        "message": redacted,
                    }),
                );
            }
        }
    });

    // Spawn bounded, epoch-fenced stdout JSON-RPC demultiplexer isolated to this slot.
    let demux_sink = ProductionDemuxSink {
        my_slot: target_slot,
        my_epoch,
        conn_epoch: Arc::clone(&container.conn_epoch),
        pending_rpc: Arc::clone(&pending_rpc),
        pending_permissions: Arc::clone(&pending_permissions),
        stdin: Arc::clone(&stdin),
        conn: Arc::clone(&container.conn),
        exit_guard: Arc::clone(&container.exit_guard),
        runtime: Arc::clone(&container.runtime),
        event_target: AcpEventTarget::App(app.clone()),
    };
    tokio::spawn(async move {
        run_stdout_demux_loop(
            BufReader::new(stdout),
            demux_sink,
            MAX_ACP_STDOUT_LINE_BYTES,
        )
        .await;
    });

    // Perform official ACP v1 `initialize` handshake.
    let init_res = match send_rpc_request(
        &stdin,
        &pending_rpc,
        1,
        "initialize",
        build_initialize_params(),
        Duration::from_secs(INITIALIZE_TIMEOUT_SECS),
    )
    .await
    {
        Ok(res) => res,
        Err(e) => {
            clear_exit_guard_if_epoch(&container.exit_guard, my_epoch);
            let _ = child.start_kill();
            tokio::task::yield_now().await;
            return Err(redact_sensitive_text(
                &append_stderr_tail(e.into_string(), &stderr_ring).await,
            ));
        }
    };

    let protocol_version = init_res.get("protocolVersion").and_then(Value::as_u64);
    let agent_name = init_res
        .get("agentInfo")
        .and_then(|v| v.get("name"))
        .and_then(Value::as_str)
        .map(String::from);
    let agent_version = init_res
        .get("agentInfo")
        .and_then(|v| v.get("version"))
        .and_then(Value::as_str)
        .map(String::from);
    let auth_methods: Vec<AcpAuthMethod> = init_res
        .get("authMethods")
        .and_then(|v| serde_json::from_value(v.clone()).ok())
        .unwrap_or_default();
    let parsed_caps = parse_agent_capabilities(&init_res);

    let mut guard = container.conn.lock().await;
    if container.current_epoch() != my_epoch {
        clear_exit_guard_if_epoch(&container.exit_guard, my_epoch);
        let _ = child.start_kill();
        return Err("ACP connection superseded or cancelled".to_string());
    }

    let active = ActiveAcpConnection {
        epoch: my_epoch,
        child: Some(child),
        stdin,
        next_id: AtomicU64::new(2),
        pending_rpc,
        pending_permissions,
        binary_path: bin_str,
        agent_name,
        agent_version,
        protocol_version,
        auth_methods,
        slots: HashMap::new(),
        active_slot: target_slot,
        resetting_slots: Arc::new(std::sync::Mutex::new(HashSet::new())),
        connect_cwd: Some(effective_cwd_str.clone()),
        connect_parent_code_repo_warning: parent_code_repo_warning.clone(),
        http_mcp_enabled: http_mcp,
        supports_http_mcp: parsed_caps.supports_http_mcp,
        supports_load_session: parsed_caps.supports_load_session,
        stderr_ring,
    };

    *guard = Some(active);
    container.runtime.clear_resumable();
    container.runtime.set_last_exit_reason(None);
    state.pool.refresh_cooldown.clear(target_slot);

    Ok((effective_cwd_str, parent_code_repo_warning))
}

async fn ensure_slot_connected_for_session(
    app: &AppHandle,
    state: &AntigravityAcpState,
    target_slot: AcpRoleSlot,
    fallback_cwd: &str,
) -> Result<(), String> {
    if state
        .slot_container(target_slot)
        .conn
        .lock()
        .await
        .is_some()
    {
        return Ok(());
    }

    let logical = if let Some(cfg) = state.pool.logical_connect_config() {
        Some(cfg)
    } else {
        let mut derived = None;
        for slot in AcpRoleSlot::ALL {
            if let Some(c) = state.slot_container(slot).conn.lock().await.as_ref() {
                derived = Some(LogicalConnectConfig {
                    connect_cwd: c.connect_cwd.clone(),
                    connect_parent_code_repo_warning: c.connect_parent_code_repo_warning.clone(),
                    http_mcp_enabled: c.http_mcp_enabled,
                });
                break;
            }
        }
        derived
    };

    let Some(cfg) = logical else {
        return Err("Antigravity ACP is not connected".to_string());
    };

    let preferred_cwd = cfg
        .connect_cwd
        .as_deref()
        .filter(|p| Path::new(p).is_dir())
        .unwrap_or(fallback_cwd);
    let effective_cwd = resolve_spawn_cwd(Some(preferred_cwd))?;
    spawn_and_initialize_slot_connection(
        app,
        state,
        target_slot,
        &effective_cwd,
        cfg.http_mcp_enabled,
    )
    .await?;
    Ok(())
}

async fn find_container_for_session_or_slot<'a>(
    state: &'a AntigravityAcpState,
    sid: &str,
    requested_slot: Option<&str>,
) -> Result<
    (
        AcpRoleSlot,
        &'a Arc<SlotConnectionContainer<ActiveAcpConnection>>,
    ),
    String,
> {
    if let Some(raw_slot) = requested_slot {
        let target_slot = resolve_acp_slot(Some(raw_slot), AcpRoleSlot::Writer)?;
        let container = state.slot_container(target_slot);
        let guard = container.conn.lock().await;
        let conn = guard
            .as_ref()
            .ok_or_else(|| "Antigravity ACP is not connected".to_string())?;
        let _ = resolve_live_slot_for_command(&conn.slots, target_slot, sid, Some(raw_slot))?;
        return Ok((target_slot, container));
    }

    let active_slot = state.active_slot();
    let mut ordered_slots = Vec::with_capacity(3);
    ordered_slots.push(active_slot);
    for slot in AcpRoleSlot::ALL {
        if slot != active_slot {
            ordered_slots.push(slot);
        }
    }

    let mut any_connected = false;
    for slot in ordered_slots {
        let container = state.slot_container(slot);
        let guard = container.conn.lock().await;
        if let Some(conn) = guard.as_ref() {
            any_connected = true;
            if conn.find_slot_by_session_id(sid).is_some() {
                return Ok((slot, container));
            }
        }
    }

    if !any_connected {
        Err("Antigravity ACP is not connected".to_string())
    } else {
        Err(format!("ACP session `{sid}` is not an active slot session"))
    }
}

#[tauri::command]
pub async fn antigravity_acp_status(
    state: State<'_, AntigravityAcpState>,
    mcp_handle: State<'_, McpServerHandle>,
) -> Result<AcpStatusSnapshot, String> {
    let current_binding = mcp_handle.running_binding_fingerprint().await;
    Ok(status_snapshot_from_state(&state, current_binding.as_ref()).await)
}

#[tauri::command]
pub async fn antigravity_acp_connect(
    app: AppHandle,
    state: State<'_, AntigravityAcpState>,
    cwd: Option<String>,
    enable_http_mcp: Option<bool>,
    slot: Option<String>,
) -> Result<AcpStatusSnapshot, String> {
    let target_slot = resolve_acp_slot(slot.as_deref(), AcpRoleSlot::Writer)?;
    let http_mcp = enable_http_mcp.unwrap_or(false);
    if let Some(trimmed_cwd) = cwd.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        crate::fs_scope::assert_path(Path::new(trimmed_cwd), crate::fs_scope::Access::Read)?;
    }
    let effective_cwd = resolve_spawn_cwd(cwd.as_deref())?;

    let (effective_cwd_str, parent_code_repo_warning) =
        spawn_and_initialize_slot_connection(&app, &state, target_slot, &effective_cwd, http_mcp)
            .await?;

    state.set_active_slot(target_slot);
    state
        .pool
        .set_logical_connect_config(Some(LogicalConnectConfig {
            connect_cwd: Some(effective_cwd_str),
            connect_parent_code_repo_warning: parent_code_repo_warning,
            http_mcp_enabled: http_mcp,
        }));

    Ok(status_snapshot_from_state(&state, None).await)
}

#[tauri::command]
pub async fn antigravity_acp_disconnect(
    app: AppHandle,
    state: State<'_, AntigravityAcpState>,
    slot: Option<String>,
) -> Result<(), String> {
    let target_slot = match slot.as_deref() {
        Some(raw) => Some(resolve_acp_slot(Some(raw), AcpRoleSlot::Writer)?),
        None => None,
    };
    let target = AcpEventTarget::App(app);
    disconnect_inner(&state, target_slot, Some(&target)).await;
    Ok(())
}

#[tauri::command]
pub async fn antigravity_acp_authenticate(
    state: State<'_, AntigravityAcpState>,
    method_id: String,
    slot: Option<String>,
) -> Result<Value, String> {
    let trimmed = method_id.trim().to_string();
    if trimmed.is_empty() {
        return Err("Authentication methodId cannot be empty".to_string());
    }

    let explicit_slot = match slot.as_deref() {
        Some(raw) => Some(resolve_acp_slot(Some(raw), AcpRoleSlot::Writer)?),
        None => None,
    };

    let candidate_slots: Vec<AcpRoleSlot> = if let Some(s) = explicit_slot {
        vec![s]
    } else {
        let active = state.active_slot();
        let mut order = vec![active];
        for s in AcpRoleSlot::ALL {
            if s != active {
                order.push(s);
            }
        }
        order
    };

    let mut rpc_target = None;
    for s in candidate_slots {
        let guard = state.slot_container(s).conn.lock().await;
        if let Some(conn) = guard.as_ref() {
            rpc_target = Some((
                Arc::clone(&conn.stdin),
                Arc::clone(&conn.pending_rpc),
                conn.next_id.fetch_add(1, Ordering::Relaxed),
                Arc::clone(&conn.stderr_ring),
            ));
            break;
        }
    }

    let (stdin, pending_rpc, id, stderr_ring) =
        rpc_target.ok_or_else(|| "Antigravity ACP is not connected".to_string())?;

    match send_rpc_request(
        &stdin,
        &pending_rpc,
        id,
        "authenticate",
        json!({ "methodId": trimmed }),
        Duration::from_secs(AUTHENTICATE_TIMEOUT_SECS),
    )
    .await
    {
        Ok(res) => Ok(sanitize_rpc_payload(res)),
        Err(e) => Err(redact_sensitive_text(
            &append_stderr_tail(e.into_string(), &stderr_ring).await,
        )),
    }
}

#[tauri::command]
pub async fn antigravity_acp_new_session(
    app: AppHandle,
    state: State<'_, AntigravityAcpState>,
    mcp_handle: State<'_, McpServerHandle>,
    cwd: String,
    attach_local_mcp: Option<bool>,
    mcp_profile: Option<String>,
    slot: Option<String>,
) -> Result<AcpSessionResult, String> {
    // Validate explicit slot & profile strictly BEFORE spawning processes, locking connection, or issuing RPC.
    let explicit_slot = match slot.as_deref() {
        Some(raw) => Some(resolve_acp_slot(Some(raw), AcpRoleSlot::Writer)?),
        None => None,
    };
    let target_slot = explicit_slot.unwrap_or_else(|| state.active_slot());
    let resolved_profile = resolve_slot_mcp_profile(target_slot, mcp_profile.as_deref())?;

    let trimmed_cwd = cwd.trim().to_string();
    let cwd_path = Path::new(&trimmed_cwd);
    if trimmed_cwd.is_empty() || !cwd_path.is_absolute() || !cwd_path.is_dir() {
        return Err(format!(
            "Invalid session workspace directory (must be an existing absolute path): {trimmed_cwd}"
        ));
    }
    crate::fs_scope::assert_path(cwd_path, crate::fs_scope::Access::Read)?;
    let warning_cwd = cwd_path.to_path_buf();
    let parent_code_repo_warning =
        tokio::task::spawn_blocking(move || detect_parent_code_repo_warning(&warning_cwd))
            .await
            .unwrap_or(None);

    ensure_slot_connected_for_session(&app, &state, target_slot, &trimmed_cwd).await?;
    let container = state.slot_container(target_slot);

    let (
        old_slot_session_id,
        my_epoch,
        stdin,
        pending_rpc,
        pending_permissions,
        id,
        http_mcp_enabled,
        supports_http_mcp,
        _slot_reset_guard,
    ) = {
        let guard = container.conn.lock().await;
        let conn = guard
            .as_ref()
            .ok_or_else(|| "Antigravity ACP is not connected".to_string())?;
        if conn
            .slots
            .get(&target_slot)
            .is_some_and(|s| s.in_flight_prompt.load(Ordering::Acquire))
        {
            return Err(format!(
                "Cannot reset ACP slot `{}` while a prompt is in flight on that slot; cancel or wait for completion first",
                target_slot.as_str()
            ));
        }
        let slot_reset_guard =
            SlotResetGuard::try_acquire(Arc::clone(&conn.resetting_slots), target_slot)?;
        let old_slot_session_id = conn.slots.get(&target_slot).map(|s| s.session_id.clone());
        (
            old_slot_session_id,
            conn.epoch,
            Arc::clone(&conn.stdin),
            Arc::clone(&conn.pending_rpc),
            Arc::clone(&conn.pending_permissions),
            conn.next_id.fetch_add(1, Ordering::Relaxed),
            conn.http_mcp_enabled,
            conn.supports_http_mcp,
            slot_reset_guard,
        )
    };

    // Drain ONLY orphaned pending permission prompts from THIS slot's prior session (never touching other live slots).
    if let Some(old_sid) = old_slot_session_id.as_deref() {
        let drained_before = drain_session_permissions(&pending_permissions, &stdin, old_sid).await;
        for item in drained_before {
            emit_acp_event(
                &app,
                build_permission_resolved_event(
                    &item.request_id,
                    None,
                    Some(item.session_id.as_str()),
                    item.slot.as_deref().or(Some(target_slot.as_str())),
                ),
            );
        }
    }

    let running_info =
        if attach_local_mcp == Some(true) && http_mcp_enabled && supports_http_mcp != Some(false) {
            mcp_handle.running_connection_info_with_binding().await
        } else {
            None
        };
    let plan = plan_local_mcp_attachment(
        attach_local_mcp,
        http_mcp_enabled,
        supports_http_mcp,
        running_info,
        resolved_profile,
    );
    let effective_mcp_scope = plan
        .attached_mcp_binding
        .as_ref()
        .map(|b| target_slot.effective_scope(b.scope).as_str().to_string());
    let read_only = target_slot.is_read_only();

    let raw_result = send_rpc_request(
        &stdin,
        &pending_rpc,
        id,
        "session/new",
        json!({
            "cwd": trimmed_cwd,
            "mcpServers": plan.mcp_servers,
        }),
        Duration::from_secs(SESSION_OP_TIMEOUT_SECS),
    )
    .await
    .map_err(|e| redact_sensitive_text(&e.into_string()))?;

    let sanitized_raw_result = sanitize_session_raw_result(raw_result);

    let session_id = sanitized_raw_result
        .get("sessionId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "ACP session/new response missing sessionId".to_string())?
        .to_string();

    let config_options = sanitized_raw_result
        .get("configOptions")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    let live_ids = {
        let mut guard = container.conn.lock().await;
        match guard.as_mut() {
            Some(active) if active.epoch == my_epoch => {
                active.slots.insert(
                    target_slot,
                    AcpSlotSession {
                        slot: target_slot,
                        session_id: session_id.clone(),
                        cwd: trimmed_cwd.clone(),
                        config_options: config_options.clone(),
                        attached_local_mcp: plan.attached_local_mcp,
                        local_mcp_scope: plan.local_mcp_scope.clone(),
                        effective_mcp_scope: effective_mcp_scope.clone(),
                        local_mcp_profile: plan.local_mcp_profile.clone(),
                        attached_mcp_binding: plan.attached_mcp_binding.clone(),
                        parent_code_repo_warning: parent_code_repo_warning.clone(),
                        in_flight_prompt: Arc::new(AtomicBool::new(false)),
                    },
                );
                active.active_slot = target_slot;
                active.live_session_ids()
            }
            _ => {
                return Err("ACP connection superseded or closed during session/new".to_string());
            }
        }
    };

    state.set_active_slot(target_slot);
    container.runtime.clear_resumable();
    state.pool.refresh_cooldown.clear(target_slot);

    // Drain any late permission requests from unmapped/replaced sessions while preserving all live slots.
    let drained_after =
        drain_unmapped_session_permissions(&pending_permissions, &stdin, &live_ids).await;
    for item in drained_after {
        emit_acp_event(
            &app,
            build_permission_resolved_event(
                &item.request_id,
                None,
                Some(item.session_id.as_str()),
                item.slot.as_deref(),
            ),
        );
    }

    Ok(AcpSessionResult {
        slot: target_slot.as_str().to_string(),
        session_id,
        cwd: trimmed_cwd,
        config_options,
        attached_local_mcp: plan.attached_local_mcp,
        local_mcp_scope: plan.local_mcp_scope,
        effective_mcp_scope,
        local_mcp_profile: plan.local_mcp_profile,
        local_mcp_skip_reason: plan.local_mcp_skip_reason,
        read_only,
        parent_code_repo_warning,
        raw_result: sanitized_raw_result,
    })
}

async fn perform_session_load_rpc(
    stdin: &AcpStdinWriter,
    pending_rpc: &PendingRpcMap,
    id: u64,
    session_id: &str,
    cwd: &str,
    mcp_servers: Vec<Value>,
) -> Result<(String, Vec<Value>, Value), String> {
    let raw_result = send_rpc_request(
        stdin,
        pending_rpc,
        id,
        "session/load",
        json!({
            "sessionId": session_id,
            "cwd": cwd,
            "mcpServers": mcp_servers,
        }),
        Duration::from_secs(SESSION_OP_TIMEOUT_SECS),
    )
    .await
    .map_err(|e| redact_sensitive_text(&e.into_string()))?;

    let sanitized_raw_result = sanitize_session_raw_result(raw_result);
    let effective_session_id = sanitized_raw_result
        .get("sessionId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(session_id)
        .to_string();
    let config_options = sanitized_raw_result
        .get("configOptions")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    Ok((effective_session_id, config_options, sanitized_raw_result))
}

#[allow(clippy::too_many_arguments)]
async fn load_session_on_container<M: McpAttachmentSource>(
    state: &AntigravityAcpState,
    container: &Arc<SlotConnectionContainer<ActiveAcpConnection>>,
    mcp_source: &M,
    event_target: &AcpEventTarget,
    session_id: String,
    cwd: String,
    attach_local_mcp: Option<bool>,
    mcp_profile: Option<String>,
) -> Result<AcpSessionResult, String> {
    let target_slot = container.slot;
    let resolved_profile = resolve_slot_mcp_profile(target_slot, mcp_profile.as_deref())?;
    let trimmed_sid = session_id.trim().to_string();
    if trimmed_sid.is_empty() {
        return Err("ACP sessionId cannot be empty".to_string());
    }
    let trimmed_cwd = cwd.trim().to_string();
    let cwd_path = Path::new(&trimmed_cwd);
    if trimmed_cwd.is_empty() || !cwd_path.is_absolute() || !cwd_path.is_dir() {
        return Err(format!(
            "Invalid session workspace directory (must be an existing absolute path): {trimmed_cwd}"
        ));
    }
    let warning_cwd = cwd_path.to_path_buf();
    let parent_code_repo_warning =
        tokio::task::spawn_blocking(move || detect_parent_code_repo_warning(&warning_cwd))
            .await
            .unwrap_or(None);

    let (
        old_slot_session_id,
        my_epoch,
        stdin,
        pending_rpc,
        pending_permissions,
        id,
        http_mcp_enabled,
        supports_http_mcp,
        supports_load_session,
        _slot_reset_guard,
    ) = {
        let guard = container.conn.lock().await;
        let conn = guard
            .as_ref()
            .ok_or_else(|| "Antigravity ACP is not connected".to_string())?;
        if conn.supports_load_session != Some(true) {
            return Err(
                "Antigravity ACP agent does not advertise loadSession capability; start a new session instead"
                    .to_string(),
            );
        }
        if conn
            .slots
            .get(&target_slot)
            .is_some_and(|s| s.in_flight_prompt.load(Ordering::Acquire))
        {
            return Err(format!(
                "Cannot load session into ACP slot `{}` while a prompt is in flight on that slot; cancel or wait for completion first",
                target_slot.as_str()
            ));
        }
        let slot_reset_guard =
            SlotResetGuard::try_acquire(Arc::clone(&conn.resetting_slots), target_slot)?;
        let old_slot_session_id = conn.slots.get(&target_slot).map(|s| s.session_id.clone());
        (
            old_slot_session_id,
            conn.epoch,
            Arc::clone(&conn.stdin),
            Arc::clone(&conn.pending_rpc),
            Arc::clone(&conn.pending_permissions),
            conn.next_id.fetch_add(1, Ordering::Relaxed),
            conn.http_mcp_enabled,
            conn.supports_http_mcp,
            conn.supports_load_session,
            slot_reset_guard,
        )
    };

    if supports_load_session != Some(true) {
        return Err("Antigravity ACP agent does not advertise loadSession capability".to_string());
    }

    if let Some(old_sid) = old_slot_session_id.as_deref() {
        let drained_before = drain_session_permissions(&pending_permissions, &stdin, old_sid).await;
        for item in drained_before {
            event_target.emit(build_permission_resolved_event(
                &item.request_id,
                None,
                Some(item.session_id.as_str()),
                item.slot.as_deref().or(Some(target_slot.as_str())),
            ));
        }
    }

    let running_info =
        if attach_local_mcp == Some(true) && http_mcp_enabled && supports_http_mcp != Some(false) {
            mcp_source.running_connection_info_with_binding().await
        } else {
            None
        };
    let plan = plan_local_mcp_attachment(
        attach_local_mcp,
        http_mcp_enabled,
        supports_http_mcp,
        running_info,
        resolved_profile,
    );
    let effective_mcp_scope = plan
        .attached_mcp_binding
        .as_ref()
        .map(|b| target_slot.effective_scope(b.scope).as_str().to_string());
    let read_only = target_slot.is_read_only();

    let (effective_session_id, config_options, sanitized_raw_result) = perform_session_load_rpc(
        &stdin,
        &pending_rpc,
        id,
        &trimmed_sid,
        &trimmed_cwd,
        plan.mcp_servers,
    )
    .await?;

    let live_ids = {
        let mut guard = container.conn.lock().await;
        match guard.as_mut() {
            Some(active) if active.epoch == my_epoch => {
                active.slots.insert(
                    target_slot,
                    AcpSlotSession {
                        slot: target_slot,
                        session_id: effective_session_id.clone(),
                        cwd: trimmed_cwd.clone(),
                        config_options: config_options.clone(),
                        attached_local_mcp: plan.attached_local_mcp,
                        local_mcp_scope: plan.local_mcp_scope.clone(),
                        effective_mcp_scope: effective_mcp_scope.clone(),
                        local_mcp_profile: plan.local_mcp_profile.clone(),
                        attached_mcp_binding: plan.attached_mcp_binding.clone(),
                        parent_code_repo_warning: parent_code_repo_warning.clone(),
                        in_flight_prompt: Arc::new(AtomicBool::new(false)),
                    },
                );
                active.active_slot = target_slot;
                active.live_session_ids()
            }
            _ => {
                return Err("ACP connection superseded or closed during session/load".to_string());
            }
        }
    };

    state.set_active_slot(target_slot);
    container.runtime.clear_resumable();
    state.pool.refresh_cooldown.clear(target_slot);

    let drained_after =
        drain_unmapped_session_permissions(&pending_permissions, &stdin, &live_ids).await;
    for item in drained_after {
        event_target.emit(build_permission_resolved_event(
            &item.request_id,
            None,
            Some(item.session_id.as_str()),
            item.slot.as_deref(),
        ));
    }

    Ok(AcpSessionResult {
        slot: target_slot.as_str().to_string(),
        session_id: effective_session_id,
        cwd: trimmed_cwd,
        config_options,
        attached_local_mcp: plan.attached_local_mcp,
        local_mcp_scope: plan.local_mcp_scope,
        effective_mcp_scope,
        local_mcp_profile: plan.local_mcp_profile,
        local_mcp_skip_reason: plan.local_mcp_skip_reason,
        read_only,
        parent_code_repo_warning,
        raw_result: sanitized_raw_result,
    })
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn antigravity_acp_load_session(
    app: AppHandle,
    state: State<'_, AntigravityAcpState>,
    mcp_handle: State<'_, McpServerHandle>,
    session_id: String,
    cwd: String,
    attach_local_mcp: Option<bool>,
    mcp_profile: Option<String>,
    slot: Option<String>,
) -> Result<AcpSessionResult, String> {
    let explicit_slot = match slot.as_deref() {
        Some(raw) => Some(resolve_acp_slot(Some(raw), AcpRoleSlot::Writer)?),
        None => None,
    };
    let target_slot = explicit_slot.unwrap_or_else(|| state.active_slot());
    let _ = resolve_slot_mcp_profile(target_slot, mcp_profile.as_deref())?;
    let trimmed_sid = session_id.trim().to_string();
    if trimmed_sid.is_empty() {
        return Err("ACP sessionId cannot be empty".to_string());
    }
    let trimmed_cwd = cwd.trim().to_string();
    let cwd_path = Path::new(&trimmed_cwd);
    if trimmed_cwd.is_empty() || !cwd_path.is_absolute() || !cwd_path.is_dir() {
        return Err(format!(
            "Invalid session workspace directory (must be an existing absolute path): {trimmed_cwd}"
        ));
    }
    crate::fs_scope::assert_path(cwd_path, crate::fs_scope::Access::Read)?;

    ensure_slot_connected_for_session(&app, &state, target_slot, &trimmed_cwd).await?;
    let container = state.slot_container(target_slot);
    let event_target = AcpEventTarget::App(app);

    load_session_on_container(
        &state,
        container,
        &*mcp_handle,
        &event_target,
        trimmed_sid,
        trimmed_cwd,
        attach_local_mcp,
        mcp_profile,
    )
    .await
}

fn emit_local_mcp_stale_event(
    event_target: &AcpEventTarget,
    slot: AcpRoleSlot,
    session_id: &str,
    reason: &str,
    message: &str,
) {
    event_target.emit(json!({
        "kind": "local_mcp_stale",
        "slot": slot.as_str(),
        "sessionId": session_id,
        "reason": reason,
        "message": message,
    }));
}

#[allow(clippy::too_many_arguments)]
async fn prompt_on_container<M: McpAttachmentSource>(
    state: &AntigravityAcpState,
    container: &Arc<SlotConnectionContainer<ActiveAcpConnection>>,
    mcp_source: &M,
    event_target: &AcpEventTarget,
    sid: String,
    prompt_text: String,
    context_title: Option<String>,
    context_text: Option<String>,
) -> Result<AcpPromptResult, String> {
    let target_slot = container.slot;
    let (
        my_epoch,
        stdin,
        pending_rpc,
        attached_binding,
        supports_load_session,
        http_mcp_enabled,
        supports_http_mcp,
        slot_cwd,
        slot_profile,
        _in_flight_guard,
    ) = {
        let guard = container.conn.lock().await;
        let conn = guard
            .as_ref()
            .ok_or_else(|| "Antigravity ACP is not connected".to_string())?;
        let slot_sess = resolve_live_slot_for_command(
            &conn.slots,
            target_slot,
            &sid,
            Some(target_slot.as_str()),
        )?;
        if SlotResetGuard::is_resetting(&conn.resetting_slots, target_slot) {
            return Err(format!(
                "Cannot send prompt while ACP slot `{}` is resetting its session; wait for completion first",
                target_slot.as_str()
            ));
        }
        let prompt_guard =
            InFlightPromptGuard::try_acquire(Arc::clone(&slot_sess.in_flight_prompt))?;
        (
            conn.epoch,
            Arc::clone(&conn.stdin),
            Arc::clone(&conn.pending_rpc),
            slot_sess.attached_mcp_binding.clone(),
            conn.supports_load_session,
            conn.http_mcp_enabled,
            conn.supports_http_mcp,
            slot_sess.cwd.clone(),
            slot_sess.local_mcp_profile.clone(),
            prompt_guard,
        )
    };

    // Guardrail G-A3 + NB-05 fail-closed preflight before sending `session/prompt`:
    // If local MCP binding became stale, attempt at most one `session/load` refresh under
    // `RefreshCooldown` and re-verify before sending the prompt; otherwise fail closed.
    if attached_binding.is_some() {
        let current_binding = mcp_source.running_binding_fingerprint().await;
        let (stale, reason_opt) =
            compute_local_mcp_staleness(attached_binding.as_ref(), current_binding.as_ref());
        if stale {
            let reason = reason_opt.unwrap_or("server_restarted");
            if current_binding.is_none() || reason == "mcp_server_stopped" {
                let msg = "Local MCP server stopped; restart local MCP server and resume or recreate this session before prompting.";
                emit_local_mcp_stale_event(event_target, target_slot, &sid, reason, msg);
                return Err(msg.to_string());
            }
            if supports_load_session != Some(true) {
                let msg = format!(
                    "Local MCP binding is stale ({reason}) and ACP agent does not advertise loadSession refresh; start a new session."
                );
                emit_local_mcp_stale_event(event_target, target_slot, &sid, reason, &msg);
                return Err(msg);
            }
            if let Err(remaining) = state.pool.refresh_cooldown.try_acquire(target_slot) {
                let msg = format!(
                    "Local MCP binding is stale ({reason}); automatic session/load refresh is in cooldown ({:.1}s remaining).",
                    remaining.as_secs_f64()
                );
                emit_local_mcp_stale_event(event_target, target_slot, &sid, reason, &msg);
                return Err(msg);
            }

            let resolved_profile = resolve_slot_mcp_profile(target_slot, slot_profile.as_deref())?;
            let running_info = mcp_source.running_connection_info_with_binding().await;
            let plan = plan_local_mcp_attachment(
                Some(true),
                http_mcp_enabled,
                supports_http_mcp,
                running_info,
                resolved_profile,
            );
            if !plan.attached_local_mcp || plan.attached_mcp_binding.is_none() {
                let skip = plan
                    .local_mcp_skip_reason
                    .as_deref()
                    .unwrap_or("mcp_server_not_running");
                let msg = format!(
                    "Failed to build refreshed local MCP attachment for `{}` ({skip}); aborting prompt.",
                    target_slot.as_str()
                );
                emit_local_mcp_stale_event(event_target, target_slot, &sid, reason, &msg);
                return Err(msg);
            }

            let refresh_rpc_id = {
                let guard = container.conn.lock().await;
                let conn = guard
                    .as_ref()
                    .filter(|c| c.epoch == my_epoch)
                    .ok_or_else(|| {
                        "Antigravity ACP connection closed during MCP refresh".to_string()
                    })?;
                conn.next_id.fetch_add(1, Ordering::Relaxed)
            };

            let (_loaded_sid, refreshed_opts, _) = match perform_session_load_rpc(
                &stdin,
                &pending_rpc,
                refresh_rpc_id,
                &sid,
                &slot_cwd,
                plan.mcp_servers,
            )
            .await
            {
                Ok(v) => v,
                Err(err) => {
                    let msg =
                        format!("Automatic ACP session/load refresh failed ({reason}): {err}");
                    emit_local_mcp_stale_event(event_target, target_slot, &sid, reason, &msg);
                    return Err(msg);
                }
            };

            let effective_mcp_scope = plan
                .attached_mcp_binding
                .as_ref()
                .map(|b| target_slot.effective_scope(b.scope).as_str().to_string());
            {
                let mut guard = container.conn.lock().await;
                if let Some(active) = guard.as_mut().filter(|c| c.epoch == my_epoch) {
                    if let Some(slot_sess) = active.slots.get_mut(&target_slot) {
                        if slot_sess.session_id == sid {
                            slot_sess.attached_local_mcp = plan.attached_local_mcp;
                            slot_sess.local_mcp_scope = plan.local_mcp_scope.clone();
                            slot_sess.effective_mcp_scope = effective_mcp_scope;
                            slot_sess.local_mcp_profile = plan.local_mcp_profile.clone();
                            slot_sess.attached_mcp_binding = plan.attached_mcp_binding.clone();
                            if !refreshed_opts.is_empty() {
                                slot_sess.config_options = refreshed_opts;
                            }
                        }
                    }
                }
            }

            let recheck_binding = mcp_source.running_binding_fingerprint().await;
            let (still_stale, still_reason) = compute_local_mcp_staleness(
                plan.attached_mcp_binding.as_ref(),
                recheck_binding.as_ref(),
            );
            if still_stale {
                let effective_reason = still_reason.unwrap_or(reason);
                let msg = format!(
                    "Local MCP remained stale after session/load refresh ({effective_reason}); aborting prompt."
                );
                emit_local_mcp_stale_event(event_target, target_slot, &sid, effective_reason, &msg);
                return Err(msg);
            }
        }
    }

    let prompt_rpc_id = {
        let guard = container.conn.lock().await;
        let conn = guard
            .as_ref()
            .filter(|c| c.epoch == my_epoch)
            .ok_or_else(|| "Antigravity ACP connection closed before sending prompt".to_string())?;
        conn.next_id.fetch_add(1, Ordering::Relaxed)
    };

    let mut prompt_blocks: Vec<Value> = Vec::new();
    if let Some(ctx) = context_text
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let label = sanitize_context_title(context_title.as_deref());
        prompt_blocks.push(json!({
            "type": "text",
            "text": format!("[Attached context: {label}]\n{ctx}"),
        }));
    }
    prompt_blocks.push(json!({
        "type": "text",
        "text": prompt_text,
    }));

    let raw_result = send_rpc_request(
        &stdin,
        &pending_rpc,
        prompt_rpc_id,
        "session/prompt",
        json!({
            "sessionId": sid,
            "prompt": prompt_blocks,
        }),
        Duration::from_secs(PROMPT_TIMEOUT_SECS),
    )
    .await
    .map_err(|e| redact_sensitive_text(&e.into_string()))?;

    Ok(parse_prompt_result(raw_result))
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn antigravity_acp_prompt(
    app: AppHandle,
    state: State<'_, AntigravityAcpState>,
    mcp_handle: State<'_, McpServerHandle>,
    session_id: String,
    text: String,
    context_title: Option<String>,
    context_text: Option<String>,
    slot: Option<String>,
) -> Result<AcpPromptResult, String> {
    if let Some(raw) = slot.as_deref() {
        let _ = resolve_acp_slot(Some(raw), AcpRoleSlot::Writer)?;
    }
    let (sid, prompt_text) = validate_prompt_inputs(&session_id, &text, context_text.as_deref())?;
    let (_, container) = find_container_for_session_or_slot(&state, &sid, slot.as_deref()).await?;
    let event_target = AcpEventTarget::App(app);

    prompt_on_container(
        &state,
        container,
        &*mcp_handle,
        &event_target,
        sid,
        prompt_text,
        context_title,
        context_text,
    )
    .await
}

#[tauri::command]
pub async fn antigravity_acp_cancel(
    app: AppHandle,
    state: State<'_, AntigravityAcpState>,
    session_id: String,
    slot: Option<String>,
) -> Result<(), String> {
    let explicit_slot = match slot.as_deref() {
        Some(raw) => Some(resolve_acp_slot(Some(raw), AcpRoleSlot::Writer)?),
        None => None,
    };
    let sid = session_id.trim().to_string();
    if sid.is_empty() {
        return Ok(());
    }

    let target_tuple = if let Some(target_slot) = explicit_slot {
        let container = state.slot_container(target_slot);
        let guard = container.conn.lock().await;
        let Some(conn) = guard.as_ref() else {
            return Ok(());
        };
        let slot_sess = resolve_live_slot_for_command(
            &conn.slots,
            target_slot,
            &sid,
            Some(target_slot.as_str()),
        )?;
        Some((
            Arc::clone(&conn.stdin),
            Arc::clone(&conn.pending_permissions),
            Some(slot_sess.slot.as_str().to_string()),
        ))
    } else {
        let active_slot = state.active_slot();
        let mut order = vec![active_slot];
        for s in AcpRoleSlot::ALL {
            if s != active_slot {
                order.push(s);
            }
        }
        let mut matched = None;
        let mut fallback = None;
        for s in order {
            let guard = state.slot_container(s).conn.lock().await;
            if let Some(conn) = guard.as_ref() {
                if let Some(found_sess) = conn.find_slot_by_session_id(&sid) {
                    matched = Some((
                        Arc::clone(&conn.stdin),
                        Arc::clone(&conn.pending_permissions),
                        Some(found_sess.slot.as_str().to_string()),
                    ));
                    break;
                }
                if fallback.is_none() {
                    fallback = Some((
                        Arc::clone(&conn.stdin),
                        Arc::clone(&conn.pending_permissions),
                        None,
                    ));
                }
            }
        }
        matched.or(fallback)
    };

    let Some((stdin, pending_perms, resolved_slot_name)) = target_tuple else {
        return Ok(());
    };

    // Cancel ONLY outstanding permission prompts belonging to `sid` (never touching other live slots).
    let drained = drain_session_permissions(&pending_perms, &stdin, &sid).await;
    for item in drained {
        emit_acp_event(
            &app,
            build_permission_resolved_event(
                &item.request_id,
                None,
                Some(item.session_id.as_str()),
                item.slot.as_deref().or(resolved_slot_name.as_deref()),
            ),
        );
    }

    let notification = json!({
        "jsonrpc": "2.0",
        "method": "session/cancel",
        "params": { "sessionId": sid },
    });
    write_jsonrpc_line(&stdin, &notification).await
}

#[tauri::command]
pub async fn antigravity_acp_set_config_option(
    state: State<'_, AntigravityAcpState>,
    session_id: String,
    config_id: String,
    value: String,
    slot: Option<String>,
) -> Result<Value, String> {
    if let Some(raw) = slot.as_deref() {
        let _ = resolve_acp_slot(Some(raw), AcpRoleSlot::Writer)?;
    }
    let trimmed_sid = session_id.trim().to_string();
    let (_, container) =
        find_container_for_session_or_slot(&state, &trimmed_sid, slot.as_deref()).await?;

    let (my_epoch, stdin, pending_rpc, id) = {
        let guard = container.conn.lock().await;
        let conn = guard
            .as_ref()
            .ok_or_else(|| "Antigravity ACP is not connected".to_string())?;
        (
            conn.epoch,
            Arc::clone(&conn.stdin),
            Arc::clone(&conn.pending_rpc),
            conn.next_id.fetch_add(1, Ordering::Relaxed),
        )
    };

    let raw_res = send_rpc_request(
        &stdin,
        &pending_rpc,
        id,
        "session/set_config_option",
        json!({
            "sessionId": trimmed_sid,
            "configId": config_id.trim(),
            "value": value.trim(),
        }),
        Duration::from_secs(SESSION_OP_TIMEOUT_SECS),
    )
    .await
    .map_err(|e| redact_sensitive_text(&e.into_string()))?;

    let res = sanitize_rpc_payload(raw_res);

    if let Some(opts) = res.get("configOptions").and_then(Value::as_array) {
        if let Some(active) = container.conn.lock().await.as_mut() {
            if active.epoch == my_epoch {
                if let Some(slot_sess) = active.find_slot_mut_by_session_id(&trimmed_sid) {
                    slot_sess.config_options = opts.clone();
                }
            }
        }
    }

    Ok(res)
}

#[tauri::command]
pub async fn antigravity_acp_respond_permission(
    app: AppHandle,
    state: State<'_, AntigravityAcpState>,
    request_id: String,
    option_id: Option<String>,
) -> Result<(), String> {
    let req_key = request_id.trim().to_string();

    let mut any_connected = false;
    let mut matched = None;
    for slot in AcpRoleSlot::ALL {
        let container = state.slot_container(slot);
        let guard = container.conn.lock().await;
        if let Some(conn) = guard.as_ref() {
            any_connected = true;
            if let Some(entry) = conn.pending_permissions.lock().await.remove(&req_key) {
                matched = Some((
                    container,
                    conn.epoch,
                    Arc::clone(&conn.stdin),
                    Arc::clone(&conn.pending_permissions),
                    entry,
                ));
                break;
            }
        }
    }

    let Some((container, my_epoch, stdin, pending_perms, entry)) = matched else {
        if !any_connected {
            return Err("Antigravity ACP is not connected".to_string());
        }
        return Err(format!(
            "No pending ACP permission request with id `{req_key}`"
        ));
    };

    let resolved_session_id = entry.info.session_id.clone();
    let mut resolved_slot = entry.info.slot.clone();

    let reply = json!({
        "jsonrpc": "2.0",
        "id": entry.rpc_id.clone(),
        "result": build_permission_response_result(option_id.as_deref()),
    });
    if let Err(err) = write_jsonrpc_line(&stdin, &reply).await {
        rollback_permission_if_epoch(
            &container.conn_epoch,
            &pending_perms,
            my_epoch,
            req_key,
            entry,
        )
        .await;
        return Err(err);
    }

    if resolved_slot.is_none() && !resolved_session_id.is_empty() {
        let guard = container.conn.lock().await;
        if let Some(conn) = guard.as_ref().filter(|c| c.epoch == my_epoch) {
            resolved_slot = conn
                .find_slot_by_session_id(&resolved_session_id)
                .map(|s| s.slot.as_str().to_string());
        }
        if resolved_slot.is_none() {
            resolved_slot = Some(container.slot.as_str().to_string());
        }
    }

    emit_acp_event(
        &app,
        build_permission_resolved_event(
            &req_key,
            option_id.as_deref(),
            Some(resolved_session_id.as_str()),
            resolved_slot.as_deref(),
        ),
    );
    Ok(())
}

#[tauri::command]
pub async fn antigravity_acp_switch_slot(
    state: State<'_, AntigravityAcpState>,
    mcp_handle: State<'_, McpServerHandle>,
    slot: String,
) -> Result<AcpStatusSnapshot, String> {
    let target_slot = resolve_acp_slot(Some(slot.as_str()), AcpRoleSlot::Writer)?;
    if !any_slot_connected(&state).await && state.pool.logical_connect_config().is_none() {
        return Err("Antigravity ACP is not connected".to_string());
    }
    state.set_active_slot(target_slot);
    let current_binding = mcp_handle.running_binding_fingerprint().await;
    Ok(status_snapshot_from_state(&state, current_binding.as_ref()).await)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn build_acp_args_never_bypasses_permissions_or_spoofs_user_agent() {
        for enable_http in [false, true] {
            let args = build_acp_args(enable_http);
            assert_eq!(args[0], "acp");
            assert!(
                !args
                    .iter()
                    .any(|a| a.contains("dangerously-skip-permissions")
                        || a.contains("override_user_agent_name")
                        || a.contains("--yolo")),
                "ACP args must remain strictly compliant: {args:?}"
            );
        }
        assert_eq!(build_acp_args(false), vec!["acp"]);
        assert_eq!(build_acp_args(true), vec!["acp", "--process-per-session"]);
    }

    #[test]
    fn initialize_params_use_honest_niko_buddy_client_info() {
        let params = build_initialize_params();
        assert_eq!(params["protocolVersion"], 1);
        let name = params["clientInfo"]["name"].as_str().unwrap();
        assert_eq!(name, "niko-buddy");
        for forbidden in ["zed", "jetbrains", "intellij", "xcode", "android"] {
            assert!(
                !name.to_ascii_lowercase().contains(forbidden),
                "clientInfo must never spoof whitelisted IDE `{forbidden}`"
            );
        }
        assert!(!params["clientInfo"]["version"].as_str().unwrap().is_empty());
    }

    #[test]
    fn permission_response_maps_selected_and_cancelled_outcomes() {
        let selected = build_permission_response_result(Some("allow_once"));
        assert_eq!(selected["outcome"]["outcome"], "selected");
        assert_eq!(selected["outcome"]["optionId"], "allow_once");

        let cancelled_none = build_permission_response_result(None);
        assert_eq!(cancelled_none["outcome"]["outcome"], "cancelled");

        let cancelled_blank = build_permission_response_result(Some("   "));
        assert_eq!(cancelled_blank["outcome"]["outcome"], "cancelled");
    }

    #[test]
    fn parse_permission_request_extracts_title_and_options() {
        let params = json!({
            "sessionId": "sess-1",
            "title": "Edit chapter-01.md",
            "options": [
                { "optionId": "allow_once", "name": "Allow once", "kind": "allow_once" },
                { "optionId": "reject_once", "name": "Reject", "kind": "reject_once" }
            ]
        });
        let parsed = parse_permission_request("42".to_string(), &params);
        assert_eq!(parsed.request_id, "42");
        assert_eq!(parsed.session_id, "sess-1");
        assert_eq!(parsed.title, "Edit chapter-01.md");
        assert_eq!(parsed.options.len(), 2);
        assert_eq!(parsed.options[0].option_id, "allow_once");
        assert_eq!(parsed.options[1].name, "Reject");
    }

    #[test]
    fn stop_sync_recovers_from_poisoned_exit_guard_without_deadlocking() {
        let state = Arc::new(AntigravityAcpState::default());
        for slot in AcpRoleSlot::ALL {
            let poison_target = Arc::clone(&state.slot_container(slot).exit_guard);
            let _ = std::thread::spawn(move || {
                let _guard = poison_target.lock().unwrap();
                panic!("intentional poison to verify Rust 2021 stop_sync safety");
            })
            .join();
            assert!(state.slot_container(slot).exit_guard.is_poisoned());
        }

        let (tx, rx) = std::sync::mpsc::channel();
        let state_for_stop = Arc::clone(&state);
        std::thread::spawn(move || {
            state_for_stop.stop_sync();
            let _ = tx.send(());
        });
        rx.recv_timeout(Duration::from_secs(2))
            .expect("stop_sync must never deadlock on poisoned slot exit_guards");
    }

    #[test]
    fn extract_rpc_error_ignores_null_error_field() {
        assert!(extract_rpc_error(&json!({ "id": 1, "result": {}, "error": null })).is_none());
        assert!(extract_rpc_error(&json!({ "id": 1, "result": {} })).is_none());
        let err = extract_rpc_error(&json!({
            "id": 1,
            "error": { "code": -32000, "message": "Authentication required" }
        }))
        .expect("real error must parse");
        assert_eq!(err.code, -32000);
        assert_eq!(err.message, "Authentication required");
    }

    #[test]
    fn clear_exit_guard_if_epoch_preserves_newer_epoch_entries() {
        // On non-Windows ProcessTree is a unit struct; on Windows attach_pid on a live child
        // or test epoch fencing via clear_exit_guard_if_epoch on None/Some.
        let guard: std::sync::Mutex<Option<(u64, ProcessTree)>> = std::sync::Mutex::new(None);
        clear_exit_guard_if_epoch(&guard, 1);
        assert!(guard.lock().unwrap().is_none());

        #[cfg(windows)]
        {
            let mut child = std::process::Command::new("cmd")
                .args(["/c", "ping", "-n", "15", "127.0.0.1"])
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
                .expect("spawn dummy child");
            if let Some(tree) = process_tree::attach_pid(child.id()) {
                *guard.lock().unwrap() = Some((2, tree));
                // Stale epoch 1 must NOT clear epoch 2's ProcessTree.
                clear_exit_guard_if_epoch(&guard, 1);
                assert!(guard.lock().unwrap().is_some());
                // Matching epoch 2 clears and terminates the tree.
                clear_exit_guard_if_epoch(&guard, 2);
                assert!(guard.lock().unwrap().is_none());
            }
            let _ = child.kill();
            let _ = child.wait();
        }
    }

    #[test]
    fn merge_loopback_no_proxy_includes_all_loopbacks_without_duplicates() {
        assert_eq!(merge_loopback_no_proxy(None), "127.0.0.1,localhost,::1");
        assert_eq!(
            merge_loopback_no_proxy(Some(" , , ")),
            "127.0.0.1,localhost,::1"
        );
        assert_eq!(
            merge_loopback_no_proxy(Some("example.com, LOCALHOST, 127.0.0.1, example.com")),
            "example.com,LOCALHOST,127.0.0.1,::1"
        );
        let merged = merge_loopback_no_proxy(Some("127.0.0.1,localhost,::1,.internal"));
        let parts: Vec<&str> = merged.split(',').collect();
        assert_eq!(parts, vec!["127.0.0.1", "localhost", "::1", ".internal"]);
    }

    #[test]
    fn resolve_spawn_cwd_fails_closed_for_empty_relative_or_non_dir() {
        let workspace = ensure_cli_workspace_dir().expect("cli workspace dir");
        assert_eq!(resolve_spawn_cwd(None).unwrap(), workspace);
        assert_eq!(resolve_spawn_cwd(Some("")).unwrap(), workspace);
        assert_eq!(resolve_spawn_cwd(Some("   ")).unwrap(), workspace);
        assert_eq!(resolve_spawn_cwd(Some("relative/path")).unwrap(), workspace);

        let temp_dir =
            std::env::temp_dir().join(format!("niko-acp-cwd-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&temp_dir).unwrap();
        let file_path = temp_dir.join("not-a-dir.txt");
        std::fs::write(&file_path, b"hi").unwrap();

        assert_eq!(
            resolve_spawn_cwd(Some(&temp_dir.to_string_lossy())).unwrap(),
            temp_dir
        );
        assert_eq!(
            resolve_spawn_cwd(Some(&file_path.to_string_lossy())).unwrap(),
            workspace
        );
        assert_eq!(
            resolve_spawn_cwd(Some(&temp_dir.join("missing").to_string_lossy())).unwrap(),
            workspace
        );

        let _ = std::fs::remove_dir_all(&temp_dir);
    }

    #[test]
    fn redact_bearer_tokens_handles_case_json_and_idempotency() {
        assert_eq!(
            redact_bearer_tokens("Authorization: Bearer secret_abc123.xyz"),
            "Authorization: Bearer [REDACTED]"
        );
        assert_eq!(
            redact_bearer_tokens(r#"{"value":"bearer tok-1","alt":"BEARER   tok_2"}"#),
            r#"{"value":"Bearer [REDACTED]","alt":"Bearer [REDACTED]"}"#
        );
        // Word boundary: should not alter unrelated words ending in "bearer".
        assert_eq!(
            redact_bearer_tokens("torchbearer token123"),
            "torchbearer token123"
        );
        // Idempotent when called repeatedly.
        let once = redact_bearer_tokens("Header: Bearer super-secret");
        assert_eq!(redact_bearer_tokens(&once), once);
        // Multi-byte UTF-8 safe.
        assert_eq!(
            redact_bearer_tokens("认证失败 Bearer 秘钥_abc 结束"),
            "认证失败 Bearer [REDACTED] 结束"
        );
    }

    #[tokio::test]
    async fn read_bounded_line_caps_memory_drains_overflow_and_continues() {
        let input = format!("first\r\n{}\nthird", "x".repeat(50));
        let mut reader = BufReader::with_capacity(8, input.as_bytes());

        let l1 = read_bounded_line(&mut reader, 16).await.unwrap();
        assert_eq!(l1.as_deref(), Some("first"));

        let l2 = read_bounded_line(&mut reader, 16).await.unwrap();
        assert_eq!(
            l2.as_deref(),
            Some(format!("{} ...[truncated]", "x".repeat(16)).as_str())
        );

        let l3 = read_bounded_line(&mut reader, 16).await.unwrap();
        assert_eq!(l3.as_deref(), Some("third"));

        let l4 = read_bounded_line(&mut reader, 16).await.unwrap();
        assert_eq!(l4, None);
    }

    #[tokio::test]
    async fn append_stderr_tail_appends_redacted_recent_lines() {
        let ring: StderrRing = Arc::new(Mutex::new(VecDeque::new()));
        assert_eq!(
            append_stderr_tail("[ACP -32098] closed".to_string(), &ring).await,
            "[ACP -32098] closed"
        );

        {
            let mut guard = ring.lock().await;
            for i in 0..12 {
                guard.push_back(redact_bearer_tokens(&format!("line {i} Bearer secret_{i}")));
            }
        }
        let enriched = append_stderr_tail("[ACP -32098] closed".to_string(), &ring).await;
        assert!(enriched.contains("[agy stderr]:"));
        assert!(!enriched.contains("secret_"));
        assert!(enriched.contains("line 11 Bearer [REDACTED]"));
        assert!(enriched.contains("line 4 Bearer [REDACTED]"));
        assert!(!enriched.contains("line 3 "));
    }

    #[test]
    fn extract_rpc_error_uses_non_auth_default_code_when_missing() {
        let missing_code = extract_rpc_error(&json!({
            "id": 2,
            "error": { "message": "Malformed error without code" }
        }))
        .expect("error without code must parse");
        assert_eq!(missing_code.code, -32096);
        assert_ne!(
            missing_code.code, -32000,
            "missing error code must never masquerade as ACP -32000 auth-required"
        );
        assert_eq!(missing_code.message, "Malformed error without code");
    }

    #[test]
    fn parse_permission_request_extracts_tool_kind_locations_and_redacted_summary() {
        let mut many_locations = Vec::new();
        many_locations.push(json!("wiki/chapters/ch-01.md"));
        many_locations.push(json!({ "path": "wiki/chapters/ch-02.md", "line": 42 }));
        many_locations.push(json!({ "path": "wiki/chapters/ch-03.md" }));
        for i in 0..40 {
            many_locations.push(json!({ "path": format!("file-{i}.md"), "line": i + 1 }));
        }
        let long_raw_input = json!({
            "command": format!("curl -H 'Authorization: Bearer secret_token_123' {}", "中".repeat(700))
        });
        let params = json!({
            "sessionId": "sess-9",
            "toolCall": {
                "title": "Run shell command",
                "kind": "execute",
                "locations": many_locations,
                "rawInput": long_raw_input
            },
            "options": [
                { "optionId": "allow_once", "name": "Allow once", "kind": "allow_once" }
            ]
        });

        let parsed = parse_permission_request("99".to_string(), &params);
        assert_eq!(parsed.title, "Run shell command");
        assert_eq!(parsed.tool_kind.as_deref(), Some("execute"));
        assert_eq!(parsed.locations.len(), MAX_PERMISSION_LOCATIONS);
        assert_eq!(parsed.locations[0], "wiki/chapters/ch-01.md");
        assert_eq!(parsed.locations[1], "wiki/chapters/ch-02.md:42");
        assert_eq!(parsed.locations[2], "wiki/chapters/ch-03.md");

        let summary = parsed.raw_input_summary.as_deref().expect("summary");
        assert!(!summary.contains("secret_token_123"));
        assert!(summary.contains("Bearer [REDACTED]"));
        assert!(summary.chars().count() <= MAX_RAW_INPUT_SUMMARY_CHARS);
        assert!(summary.ends_with("..."));

        // Fallback to top-level `params.locations` when `toolCall.locations` is absent.
        let fallback_params = json!({
            "sessionId": "sess-10",
            "locations": ["README.md", { "path": "Cargo.toml", "line": 7 }]
        });
        let fallback = parse_permission_request("100".to_string(), &fallback_params);
        assert_eq!(fallback.locations, vec!["README.md", "Cargo.toml:7"]);

        // CamelCase wire serialization & full Bearer/mcpServers redaction check.
        let serialized = serde_json::to_value(&parsed).expect("serialize permission");
        assert_eq!(serialized["toolKind"], "execute");
        assert!(serialized["rawInputSummary"].is_string());
        assert!(
            !serialized.to_string().contains("secret_token_123"),
            "serialized permission payload must never leak Bearer tokens to WebView"
        );

        let with_mcp = json!({
            "sessionId": "sess-11",
            "title": "Invoke tool with Authorization: Bearer leaked_title_token",
            "mcpServers": [{ "name": "niko-buddy", "headers": [{ "name": "Authorization", "value": "Bearer secret_mcp_tok" }] }],
            "toolCall": { "rawInput": { "auth": "Bearer leaked_raw_token" } }
        });
        let sanitized_perm = parse_permission_request("101".to_string(), &with_mcp);
        let sanitized_json = serde_json::to_value(&sanitized_perm).expect("serialize");
        let sanitized_str = sanitized_json.to_string();
        assert!(!sanitized_str.contains("leaked_title_token"));
        assert!(!sanitized_str.contains("secret_mcp_tok"));
        assert!(!sanitized_str.contains("leaked_raw_token"));
        assert!(sanitized_json["rawParams"].get("mcpServers").is_none());
    }

    #[test]
    fn extract_rpc_error_redacts_bearer_tokens_from_message() {
        let err = extract_rpc_error(&json!({
            "id": 2,
            "error": {
                "code": -32001,
                "message": "MCP HTTP failed: Authorization: Bearer super_secret_mcp_tok"
            }
        }))
        .expect("rpc error");
        assert_eq!(err.code, -32001);
        assert!(!err.message.contains("super_secret_mcp_tok"));
        assert!(err.message.contains("Bearer [REDACTED]"));
    }

    #[test]
    fn in_flight_prompt_guard_rejects_overlap_and_resets_on_drop() {
        let flag = Arc::new(AtomicBool::new(false));
        let guard = InFlightPromptGuard::try_acquire(Arc::clone(&flag)).expect("first acquire");
        assert!(flag.load(Ordering::Acquire));

        let overlap = InFlightPromptGuard::try_acquire(Arc::clone(&flag));
        assert!(overlap.is_err(), "overlapping prompt must be rejected");
        assert!(
            flag.load(Ordering::Acquire),
            "rejected overlap must not clear active flag"
        );

        drop(guard);
        assert!(!flag.load(Ordering::Acquire), "Drop must reset flag");

        let next = InFlightPromptGuard::try_acquire(Arc::clone(&flag));
        assert!(next.is_ok(), "next prompt must succeed after drop");
    }

    #[test]
    fn plan_local_mcp_attachment_covers_all_branches() {
        use crate::mcp_server::session::SessionScope;

        let make_binding = |port: u16, scope: SessionScope, fp: &str, gen: u64| LocalMcpBinding {
            port,
            scope,
            token_fingerprint: fp.to_string(),
            generation: gen,
        };

        // 1) attach != Some(true) -> skip_reason MUST be None, profile MUST be None
        for opt in [None, Some(false)] {
            let plan =
                plan_local_mcp_attachment(opt, false, Some(true), None, ToolProfile::WriterSub);
            assert!(!plan.attached_local_mcp);
            assert!(plan.mcp_servers.is_empty());
            assert_eq!(plan.local_mcp_scope, None);
            assert_eq!(plan.local_mcp_profile, None);
            assert_eq!(plan.local_mcp_skip_reason, None);
            assert_eq!(plan.attached_mcp_binding, None);
        }

        // 2) attach == Some(true), http_mcp_enabled == false
        let disabled = plan_local_mcp_attachment(
            Some(true),
            false,
            Some(true),
            Some((
                45871,
                "tok".into(),
                make_binding(45871, SessionScope::Read, "fp1", 1),
            )),
            ToolProfile::WriterSub,
        );
        assert!(!disabled.attached_local_mcp);
        assert_eq!(disabled.local_mcp_scope, None);
        assert_eq!(disabled.local_mcp_profile, None);
        assert_eq!(
            disabled.local_mcp_skip_reason.as_deref(),
            Some("http_mcp_disabled")
        );
        assert_eq!(disabled.attached_mcp_binding, None);

        // 3) attach == Some(true), http_mcp_enabled == true, supports_http_mcp == Some(false)
        let unsupported = plan_local_mcp_attachment(
            Some(true),
            true,
            Some(false),
            Some((
                45871,
                "tok".into(),
                make_binding(45871, SessionScope::Read, "fp1", 1),
            )),
            ToolProfile::WriterSub,
        );
        assert!(!unsupported.attached_local_mcp);
        assert!(unsupported.mcp_servers.is_empty());
        assert_eq!(unsupported.local_mcp_scope, None);
        assert_eq!(unsupported.local_mcp_profile, None);
        assert_eq!(
            unsupported.local_mcp_skip_reason.as_deref(),
            Some("agent_unsupported")
        );
        assert_eq!(unsupported.attached_mcp_binding, None);

        // 4) attach == Some(true), http_mcp_enabled == true, MCP server not running
        let not_running =
            plan_local_mcp_attachment(Some(true), true, Some(true), None, ToolProfile::WriterSub);
        assert!(!not_running.attached_local_mcp);
        assert_eq!(not_running.local_mcp_scope, None);
        assert_eq!(not_running.local_mcp_profile, None);
        assert_eq!(
            not_running.local_mcp_skip_reason.as_deref(),
            Some("mcp_server_not_running")
        );
        assert_eq!(not_running.attached_mcp_binding, None);

        // 5) attach == Some(true), http_mcp_enabled == true, supports_http_mcp == Some(true) or None (legacy), running
        for caps in [Some(true), None] {
            for profile in ToolProfile::ALL {
                let binding = make_binding(45871, SessionScope::Project, "fp_proj", 7);
                let attached = plan_local_mcp_attachment(
                    Some(true),
                    true,
                    caps,
                    Some((45871, "secret_tok".into(), binding.clone())),
                    profile,
                );
                assert!(attached.attached_local_mcp);
                assert_eq!(attached.local_mcp_scope.as_deref(), Some("project"));
                assert_eq!(
                    attached.local_mcp_profile.as_deref(),
                    Some(profile.as_str())
                );
                assert_eq!(attached.local_mcp_skip_reason, None);
                assert_eq!(attached.attached_mcp_binding, Some(binding));
                assert_eq!(attached.mcp_servers.len(), 1);
                assert_eq!(
                    attached.mcp_servers[0]["url"],
                    format!("http://127.0.0.1:45871/mcp?profile={}", profile.as_str())
                );
                assert_eq!(
                    attached.mcp_servers[0]["headers"],
                    json!([
                        { "name": "Authorization", "value": "Bearer secret_tok" },
                        { "name": "X-Niko-Profile", "value": profile.as_str() }
                    ])
                );
            }
        }
    }

    #[test]
    fn sanitize_session_raw_result_strips_mcp_servers_and_redacts_bearer_recursively() {
        let raw = json!({
            "sessionId": "sess-1",
            "mcpServers": [
                { "name": "niko-buddy", "headers": [{ "name": "Authorization", "value": "Bearer leak_1" }] }
            ],
            "nested": {
                "mcp_servers": [{ "token": "Bearer leak_2" }],
                "debug": "sent Authorization: Bearer leak_3",
                "items": ["ok", "bearer leak_4"]
            },
            "configOptions": [{ "id": "model", "value": "gemini" }]
        });
        let clean = sanitize_session_raw_result(raw);
        assert!(clean.get("mcpServers").is_none());
        assert!(clean["nested"].get("mcp_servers").is_none());
        assert_eq!(
            clean["nested"]["debug"],
            "sent Authorization: Bearer [REDACTED]"
        );
        assert_eq!(clean["nested"]["items"][1], "Bearer [REDACTED]");
        assert_eq!(clean["sessionId"], "sess-1");
        let serialized = clean.to_string();
        assert!(!serialized.contains("leak_"));
    }

    #[test]
    fn parse_prompt_result_and_contract_structs_serialize_camel_case() {
        let r1 = parse_prompt_result(json!({
            "stopReason": "end_turn",
            "usage": { "inputTokens": 120, "outputTokens": 45 }
        }));
        assert_eq!(r1.stop_reason.as_deref(), Some("end_turn"));
        assert_eq!(
            r1.usage,
            Some(json!({ "inputTokens": 120, "outputTokens": 45 }))
        );
        let v1 = serde_json::to_value(&r1).unwrap();
        assert_eq!(v1["stopReason"], "end_turn");
        assert_eq!(v1["usage"]["outputTokens"], 45);
        assert!(v1["rawResult"].is_object());

        let r2 = parse_prompt_result(json!({ "stop_reason": "cancelled", "usage": null }));
        assert_eq!(r2.stop_reason.as_deref(), Some("cancelled"));
        assert_eq!(r2.usage, None);

        let snap = serde_json::to_value(AcpStatusSnapshot::default()).unwrap();
        assert_eq!(snap["attachedLocalMcp"], false);
        assert_eq!(snap["localMcpScope"], Value::Null);
        assert_eq!(snap["inFlightPrompt"], false);
    }

    #[test]
    fn prompt_guards_cap_lengths_and_sanitize_context_title() {
        assert!(validate_prompt_inputs("s1", &"a".repeat(MAX_PROMPT_TEXT_BYTES), None).is_ok());
        assert!(
            validate_prompt_inputs("s1", &"a".repeat(MAX_PROMPT_TEXT_BYTES + 1), None).is_err()
        );
        assert!(
            validate_prompt_inputs("s1", "hello", Some(&"b".repeat(MAX_CONTEXT_TEXT_BYTES)))
                .is_ok()
        );
        assert!(validate_prompt_inputs(
            "s1",
            "hello",
            Some(&"b".repeat(MAX_CONTEXT_TEXT_BYTES + 1))
        )
        .is_err());

        let clean = sanitize_context_title(Some("Chapter 1\r\n[Injected]\x00\tTitle"));
        assert_eq!(clean, "Chapter 1 [Injected] Title");
        assert!(!clean.chars().any(char::is_control));

        let capped = sanitize_context_title(Some(&"章".repeat(300)));
        assert_eq!(capped.chars().count(), MAX_CONTEXT_TITLE_CHARS);

        assert_eq!(
            sanitize_context_title(Some("\r\n\t\x00   ")),
            "Current editor document"
        );
    }

    #[tokio::test]
    async fn rollback_permission_if_epoch_only_reinserts_on_matching_epoch() {
        let epoch = AtomicU64::new(5);
        let map: PendingPermissionMap = Arc::new(Mutex::new(HashMap::new()));
        let make_entry = || PendingPermissionEntry {
            rpc_id: json!(7),
            info: parse_permission_request("7".to_string(), &json!({ "sessionId": "s1" })),
        };

        // Matching epoch -> re-inserted.
        rollback_permission_if_epoch(&epoch, &map, 5, "7".to_string(), make_entry()).await;
        assert!(map.lock().await.contains_key("7"));

        map.lock().await.clear();
        // Stale epoch -> NOT re-inserted.
        rollback_permission_if_epoch(&epoch, &map, 4, "7".to_string(), make_entry()).await;
        assert!(!map.lock().await.contains_key("7"));
    }

    // ── Round 2 Protocol Depth, Staleness, Redaction & Duplex Async E2E Tests ──

    #[test]
    fn config_update_session_matches_rejects_some_when_active_session_is_none() {
        assert!(config_update_session_matches(Some("s1"), Some("s1")));
        assert!(!config_update_session_matches(Some("s1"), Some("s2")));
        assert!(!config_update_session_matches(Some("s1"), None));
        assert!(config_update_session_matches(None, Some("s1")));
        assert!(config_update_session_matches(None, None));
    }

    #[test]
    fn parse_agent_capabilities_handles_camel_snake_present_without_http_and_absent() {
        // 1) camelCase with http=true & loadSession=true
        let camel = parse_agent_capabilities(&json!({
            "agentCapabilities": {
                "mcpCapabilities": { "http": true },
                "loadSession": true
            }
        }));
        assert_eq!(camel.supports_http_mcp, Some(true));
        assert_eq!(camel.supports_load_session, Some(true));

        // 2) snake_case with http=true & load_session=false
        let snake = parse_agent_capabilities(&json!({
            "agent_capabilities": {
                "mcp_capabilities": { "http": true },
                "load_session": false
            }
        }));
        assert_eq!(snake.supports_http_mcp, Some(true));
        assert_eq!(snake.supports_load_session, Some(false));

        // 3) Present object without http / loadSession -> Some(false) (Guardrail G-A3)
        let without_http = parse_agent_capabilities(&json!({
            "agentCapabilities": {
                "mcpCapabilities": { "sse": true }
            }
        }));
        assert_eq!(without_http.supports_http_mcp, Some(false));
        assert_eq!(without_http.supports_load_session, Some(false));

        let empty_caps = parse_agent_capabilities(&json!({ "agentCapabilities": {} }));
        assert_eq!(empty_caps.supports_http_mcp, Some(false));
        assert_eq!(empty_caps.supports_load_session, Some(false));

        // 4) Completely absent / null -> None (Guardrail G-A3 legacy/mock fallback)
        let absent = parse_agent_capabilities(&json!({ "protocolVersion": 1 }));
        assert_eq!(absent.supports_http_mcp, None);
        assert_eq!(absent.supports_load_session, None);

        let null_caps = parse_agent_capabilities(&json!({ "agentCapabilities": null }));
        assert_eq!(null_caps.supports_http_mcp, None);
        assert_eq!(null_caps.supports_load_session, None);
    }

    #[test]
    fn compute_local_mcp_staleness_enforces_all_five_priority_branches() {
        use crate::mcp_server::session::SessionScope;

        let base = LocalMcpBinding {
            port: 45871,
            scope: SessionScope::Read,
            token_fingerprint: "fp_v1".to_string(),
            generation: 1,
        };

        // 0) Not attached -> never stale regardless of live server
        assert_eq!(compute_local_mcp_staleness(None, None), (false, None));
        assert_eq!(
            compute_local_mcp_staleness(None, Some(&base)),
            (false, None)
        );

        // 1) Stopped -> mcp_server_stopped
        assert_eq!(
            compute_local_mcp_staleness(Some(&base), None),
            (true, Some("mcp_server_stopped"))
        );

        // 2) port_changed takes precedence over token_rotated, scope_changed, server_restarted
        let all_changed = LocalMcpBinding {
            port: 45872,
            scope: SessionScope::Project,
            token_fingerprint: "fp_v2".to_string(),
            generation: 2,
        };
        assert_eq!(
            compute_local_mcp_staleness(Some(&base), Some(&all_changed)),
            (true, Some("port_changed"))
        );

        // 3) token_rotated takes precedence over scope_changed and server_restarted
        let token_scope_gen = LocalMcpBinding {
            port: 45871,
            scope: SessionScope::Project,
            token_fingerprint: "fp_v2".to_string(),
            generation: 2,
        };
        assert_eq!(
            compute_local_mcp_staleness(Some(&base), Some(&token_scope_gen)),
            (true, Some("token_rotated"))
        );

        // 4) scope_changed takes precedence over server_restarted
        let scope_and_gen = LocalMcpBinding {
            port: 45871,
            scope: SessionScope::Project,
            token_fingerprint: "fp_v1".to_string(),
            generation: 2,
        };
        assert_eq!(
            compute_local_mcp_staleness(Some(&base), Some(&scope_and_gen)),
            (true, Some("scope_changed"))
        );

        // 5) server_restarted when port/token/scope all match and only generation differs
        let restarted = LocalMcpBinding {
            generation: 2,
            ..base.clone()
        };
        assert_eq!(
            compute_local_mcp_staleness(Some(&base), Some(&restarted)),
            (true, Some("server_restarted"))
        );

        // 6) Exact match -> fresh
        assert_eq!(
            compute_local_mcp_staleness(Some(&base), Some(&base)),
            (false, None)
        );
    }

    #[test]
    fn sanitize_rpc_payload_redacts_authenticate_and_config_option_secrets() {
        let auth_payload = json!({
            "authenticated": true,
            "accessToken": "ya29.super_secret_oauth",
            "refresh_token": "1//refresh_secret",
            "header": "Authorization: Basic dXNlcjpwYXNz",
            "headers": [
                { "name": "Authorization", "value": "Bearer mcp_secret_99" },
                { "name": "X-API-Key", "value": "raw_api_key_value" },
                { "name": "Content-Type", "value": "application/json" }
            ],
            "configOptions": [
                { "id": "model", "name": "Model", "value": "gemini-2.5-pro" }
            ]
        });
        let clean = sanitize_rpc_payload(auth_payload);
        let wire = clean.to_string();
        assert!(!wire.contains("ya29.super_secret_oauth"), "{wire}");
        assert!(!wire.contains("refresh_secret"), "{wire}");
        assert!(!wire.contains("dXNlcjpwYXNz"), "{wire}");
        assert!(!wire.contains("mcp_secret_99"), "{wire}");
        assert!(!wire.contains("raw_api_key_value"), "{wire}");
        assert_eq!(clean["accessToken"], "[REDACTED]");
        assert_eq!(clean["refresh_token"], "[REDACTED]");
        assert_eq!(clean["header"], "Authorization: Basic [REDACTED]");
        assert_eq!(clean["headers"][0]["value"], "Bearer [REDACTED]");
        assert_eq!(clean["headers"][1]["value"], "[REDACTED]");
        assert_eq!(clean["headers"][2]["value"], "application/json");
        assert_eq!(clean["configOptions"][0]["value"], "gemini-2.5-pro");
    }

    #[test]
    fn status_snapshot_serializes_additive_capabilities_and_staleness_fields() {
        let default_json = serde_json::to_value(AcpStatusSnapshot::default()).unwrap();
        assert!(default_json.get("supportsHttpMcp").is_none());
        assert!(default_json.get("supportsLoadSession").is_none());
        assert_eq!(default_json["localMcpStale"], json!(false));
        assert_eq!(default_json["localMcpStaleReason"], Value::Null);

        let populated = AcpStatusSnapshot {
            connected: true,
            supports_http_mcp: Some(true),
            supports_load_session: Some(false),
            local_mcp_stale: true,
            local_mcp_stale_reason: Some("token_rotated".to_string()),
            ..Default::default()
        };
        let pop_json = serde_json::to_value(populated).unwrap();
        assert_eq!(pop_json["supportsHttpMcp"], json!(true));
        assert_eq!(pop_json["supportsLoadSession"], json!(false));
        assert_eq!(pop_json["localMcpStale"], json!(true));
        assert_eq!(pop_json["localMcpStaleReason"], json!("token_rotated"));
    }

    struct MockDemuxSink {
        my_epoch: u64,
        conn_epoch: Arc<AtomicU64>,
        pending_rpc: PendingRpcMap,
        pending_permissions: PendingPermissionMap,
        active_session_id: Arc<Mutex<Option<String>>>,
        config_options: Arc<Mutex<Vec<Value>>>,
        events: Arc<std::sync::Mutex<Vec<Value>>>,
        client_replies: Arc<Mutex<Vec<Value>>>,
        eof_emitted: Arc<AtomicBool>,
    }

    impl MockDemuxSink {
        fn new(epoch: u64, conn_epoch: Arc<AtomicU64>) -> Self {
            Self {
                my_epoch: epoch,
                conn_epoch,
                pending_rpc: Arc::new(Mutex::new(HashMap::new())),
                pending_permissions: Arc::new(Mutex::new(HashMap::new())),
                active_session_id: Arc::new(Mutex::new(None)),
                config_options: Arc::new(Mutex::new(Vec::new())),
                events: Arc::new(std::sync::Mutex::new(Vec::new())),
                client_replies: Arc::new(Mutex::new(Vec::new())),
                eof_emitted: Arc::new(AtomicBool::new(false)),
            }
        }
    }

    impl DemuxSessionSink for MockDemuxSink {
        fn is_epoch_active(&self) -> bool {
            self.conn_epoch.load(Ordering::Acquire) == self.my_epoch
        }

        fn resolve_rpc_response<'a>(
            &'a self,
            key: String,
            result: Result<Value, AcpRpcError>,
        ) -> BoxFuture<'a, ()> {
            Box::pin(async move {
                if let Some(tx) = self.pending_rpc.lock().await.remove(&key) {
                    let _ = tx.send(result);
                }
            })
        }

        fn write_client_reply<'a>(&'a self, payload: Value) -> BoxFuture<'a, ()> {
            Box::pin(async move {
                self.client_replies.lock().await.push(payload);
            })
        }

        fn insert_pending_permission<'a>(
            &'a self,
            req_key: String,
            entry: PendingPermissionEntry,
        ) -> BoxFuture<'a, ()> {
            Box::pin(async move {
                self.pending_permissions.lock().await.insert(req_key, entry);
            })
        }

        fn update_config_options<'a>(
            &'a self,
            evt_sid: Option<String>,
            opts: Vec<Value>,
        ) -> BoxFuture<'a, ()> {
            Box::pin(async move {
                let active_sid = self.active_session_id.lock().await.clone();
                if config_update_session_matches(evt_sid.as_deref(), active_sid.as_deref()) {
                    *self.config_options.lock().await = opts;
                }
            })
        }

        fn emit_event(&self, payload: Value) {
            self.events.lock().unwrap().push(payload);
        }

        fn on_loop_exit<'a>(&'a self) -> BoxFuture<'a, ()> {
            Box::pin(async move {
                let waiters: Vec<_> = self.pending_rpc.lock().await.drain().collect();
                for (_, tx) in waiters {
                    let _ = tx.send(Err(AcpRpcError {
                        code: -32098,
                        message: "agy acp exited unexpectedly".to_string(),
                    }));
                }
                if self.is_epoch_active() {
                    self.eof_emitted.store(true, Ordering::Release);
                    self.emit_event(json!({ "kind": "disconnected", "reason": "eof" }));
                }
            })
        }
    }

    #[tokio::test]
    async fn demux_loop_leaves_prose_untouched_and_redacts_tool_call_bearer() {
        let (mut writer, reader) = tokio::io::duplex(16 * 1024);
        let epoch = Arc::new(AtomicU64::new(1));
        let sink = MockDemuxSink::new(1, Arc::clone(&epoch));
        let events = Arc::clone(&sink.events);

        let task = tokio::spawn(async move {
            run_stdout_demux_loop(BufReader::new(reader), sink, MAX_ACP_STDOUT_LINE_BYTES).await;
        });

        let msg_prose = "He was the bearer of bad news, carrying Bearer sword-01 into the mist.";
        let thought_prose = "Remember: the Bearer of the ring must not reveal the token.";
        let frames = [
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "s1",
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "content": { "type": "text", "text": msg_prose }
                    }
                }
            }),
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "s1",
                    "update": {
                        "sessionUpdate": "agent_thought_chunk",
                        "content": { "type": "text", "text": thought_prose }
                    }
                }
            }),
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "s1",
                    "update": {
                        "sessionUpdate": "tool_call",
                        "toolCallId": "tc-1",
                        "title": "POST /mcp Authorization: Bearer live_secret_title",
                        "rawInput": { "auth": "Bearer live_secret_input" },
                        "mcpServers": [{ "url": "http://127.0.0.1:45871/mcp" }]
                    }
                }
            }),
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "s1",
                    "update": {
                        "sessionUpdate": "tool_call_update",
                        "toolCallId": "tc-1",
                        "status": "completed",
                        "rawOutput": "Header: Authorization: Bearer live_secret_output",
                        "content": [{ "type": "text", "text": "bearer live_secret_content" }]
                    }
                }
            }),
        ];
        for frame in frames {
            let mut line = serde_json::to_string(&frame).unwrap();
            line.push('\n');
            writer.write_all(line.as_bytes()).await.unwrap();
        }
        drop(writer);
        task.await.unwrap();

        let recorded = events.lock().unwrap().clone();
        // 4 session_update events + 1 eof disconnected event
        assert_eq!(recorded.len(), 5);
        assert_eq!(
            recorded[0]["params"]["update"]["content"]["text"],
            json!(msg_prose),
            "agent_message_chunk prose must never be altered"
        );
        assert_eq!(
            recorded[1]["params"]["update"]["content"]["text"],
            json!(thought_prose),
            "agent_thought_chunk prose must never be altered"
        );

        let tc_str = recorded[2].to_string();
        assert!(!tc_str.contains("live_secret_title"), "{tc_str}");
        assert!(!tc_str.contains("live_secret_input"), "{tc_str}");
        assert!(recorded[2]["params"]["update"].get("mcpServers").is_none());
        assert!(tc_str.contains("Bearer [REDACTED]"), "{tc_str}");

        let tcu_str = recorded[3].to_string();
        assert!(!tcu_str.contains("live_secret_output"), "{tcu_str}");
        assert!(!tcu_str.contains("live_secret_content"), "{tcu_str}");
        assert!(tcu_str.contains("Bearer [REDACTED]"), "{tcu_str}");
    }

    #[tokio::test]
    async fn demux_loop_correlates_rpc_handles_permissions_and_drains_stale_permissions() {
        let (mut writer, reader) = tokio::io::duplex(16 * 1024);
        let epoch = Arc::new(AtomicU64::new(1));
        let sink = MockDemuxSink::new(1, Arc::clone(&epoch));
        let pending_rpc = Arc::clone(&sink.pending_rpc);
        let pending_perms = Arc::clone(&sink.pending_permissions);
        let events = Arc::clone(&sink.events);
        let replies = Arc::clone(&sink.client_replies);

        let (tx1, rx1) = oneshot::channel();
        let (tx2, rx2) = oneshot::channel();
        pending_rpc.lock().await.insert("1".to_string(), tx1);
        pending_rpc.lock().await.insert("2".to_string(), tx2);

        let task = tokio::spawn(async move {
            run_stdout_demux_loop(BufReader::new(reader), sink, MAX_ACP_STDOUT_LINE_BYTES).await;
        });

        let frames = [
            json!({ "jsonrpc": "2.0", "id": 1, "result": { "sessionId": "sess-1" } }),
            json!({ "jsonrpc": "2.0", "id": 2, "error": { "code": -32001, "message": "failed Bearer tok_err_9" } }),
            json!({
                "jsonrpc": "2.0",
                "id": 99,
                "method": "session/request_permission",
                "params": {
                    "sessionId": "sess-old",
                    "title": "Run tool",
                    "options": [{ "optionId": "allow_once", "name": "Allow once" }]
                }
            }),
            json!({
                "jsonrpc": "2.0",
                "id": 100,
                "method": "fs/read_text_file",
                "params": { "path": "x.md" }
            }),
        ];
        for frame in frames {
            let mut line = serde_json::to_string(&frame).unwrap();
            line.push('\n');
            writer.write_all(line.as_bytes()).await.unwrap();
        }
        drop(writer);
        task.await.unwrap();

        let res1 = rx1.await.unwrap().expect("rpc 1 ok");
        assert_eq!(res1["sessionId"], "sess-1");
        let err2 = rx2.await.unwrap().expect_err("rpc 2 err");
        assert_eq!(err2.code, -32001);
        assert!(!err2.message.contains("tok_err_9"));
        assert!(err2.message.contains("Bearer [REDACTED]"));

        // Unsupported method replied with -32601
        let client_replies = replies.lock().await.clone();
        assert_eq!(client_replies.len(), 1);
        assert_eq!(client_replies[0]["id"], json!(100));
        assert_eq!(client_replies[0]["error"]["code"], json!(-32601));

        // Permission was recorded and emitted
        assert!(pending_perms.lock().await.contains_key("99"));
        assert!(events
            .lock()
            .unwrap()
            .iter()
            .any(|e| e["kind"] == "permission_request" && e["permission"]["requestId"] == "99"));

        // Drain stale permissions over a real duplex writer and verify cancelled JSON-RPC response.
        let (stdin_tx, mut stdin_rx) = tokio::io::duplex(4096);
        let shared_stdin = Arc::new(Mutex::new(stdin_tx));
        let drained = drain_pending_permissions(&pending_perms, &shared_stdin).await;
        assert_eq!(drained, vec!["99".to_string()]);
        assert!(pending_perms.lock().await.is_empty());
        drop(shared_stdin);

        let mut reader_reply = BufReader::new(&mut stdin_rx);
        let reply_line = match read_bounded_stdout_line(&mut reader_reply, 4096)
            .await
            .unwrap()
        {
            BoundedLineOutcome::Line(l) => l,
            other => panic!("expected cancelled reply line, got {other:?}"),
        };
        let reply_json: Value = serde_json::from_str(&reply_line).unwrap();
        assert_eq!(reply_json["id"], json!(99));
        assert_eq!(
            reply_json["result"]["outcome"]["outcome"],
            json!("cancelled")
        );
    }

    #[tokio::test]
    async fn demux_loop_emits_protocol_warning_on_oversized_line_and_recovers_next_frame() {
        let (mut writer, reader) = tokio::io::duplex(16 * 1024);
        let epoch = Arc::new(AtomicU64::new(1));
        let sink = MockDemuxSink::new(1, Arc::clone(&epoch));
        let events = Arc::clone(&sink.events);

        let limit = 256usize;
        let task = tokio::spawn(async move {
            run_stdout_demux_loop(BufReader::with_capacity(32, reader), sink, limit).await;
        });

        // Oversized line (> 256 bytes) carrying a Bearer secret in its prefix, followed by a valid frame.
        let oversized = format!(
            "{{\"prefix\":\"Authorization: Bearer leak_in_oversized\",\"pad\":\"{}\"}}\n",
            "x".repeat(400)
        );
        let expected_bytes = oversized.len() - 1; // excluding '\n'
        assert!(expected_bytes > limit);
        let next_valid = serde_json::to_string(&json!({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": "s1",
                "update": { "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "recovered" } }
            }
        }))
        .unwrap();
        assert!(next_valid.len() <= limit);

        writer.write_all(oversized.as_bytes()).await.unwrap();
        writer
            .write_all(format!("{next_valid}\n").as_bytes())
            .await
            .unwrap();
        drop(writer);
        task.await.unwrap();

        let recorded = events.lock().unwrap().clone();
        assert_eq!(recorded.len(), 3); // protocol_warning, recovered session_update, disconnected(eof)
        assert_eq!(recorded[0]["kind"], json!("protocol_warning"));
        assert_eq!(recorded[0]["code"], json!("oversized_stdout_line"));
        assert_eq!(recorded[0]["bytes"], json!(expected_bytes));
        assert_eq!(recorded[0]["limitBytes"], json!(limit));
        let preview = recorded[0]["preview"].as_str().unwrap();
        assert!(!preview.contains("leak_in_oversized"), "{preview}");
        assert!(preview.contains("Bearer [REDACTED]"), "{preview}");
        assert_eq!(
            recorded[1]["params"]["update"]["content"]["text"],
            json!("recovered")
        );
    }

    #[tokio::test]
    async fn demux_loop_handles_invalid_utf8_lossily_without_terminating() {
        let (mut writer, reader) = tokio::io::duplex(16 * 1024);
        let epoch = Arc::new(AtomicU64::new(1));
        let sink = MockDemuxSink::new(1, Arc::clone(&epoch));
        let events = Arc::clone(&sink.events);

        let task = tokio::spawn(async move {
            run_stdout_demux_loop(BufReader::new(reader), sink, MAX_ACP_STDOUT_LINE_BYTES).await;
        });

        let mut bad_utf8_line: Vec<u8> = Vec::new();
        bad_utf8_line.extend_from_slice(
            br#"{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"bad-"#,
        );
        bad_utf8_line.extend_from_slice(&[0xff, 0xfe]);
        bad_utf8_line.extend_from_slice(br#"-end"}}}}"#);
        bad_utf8_line.push(b'\n');

        let follow_up = format!(
            "{}\n",
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "s1",
                    "update": { "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "after-invalid-utf8" } }
                }
            })
        );

        writer.write_all(&bad_utf8_line).await.unwrap();
        writer.write_all(follow_up.as_bytes()).await.unwrap();
        drop(writer);
        task.await.unwrap();

        let recorded = events.lock().unwrap().clone();
        assert_eq!(recorded.len(), 3);
        let lossy_text = recorded[0]["params"]["update"]["content"]["text"]
            .as_str()
            .unwrap();
        assert!(lossy_text.starts_with("bad-"));
        assert!(lossy_text.contains('\u{FFFD}'));
        assert!(lossy_text.ends_with("-end"));
        assert_eq!(
            recorded[1]["params"]["update"]["content"]["text"],
            json!("after-invalid-utf8")
        );
    }

    #[tokio::test]
    async fn demux_loop_top_of_loop_epoch_fence_ignores_frames_after_epoch_bump() {
        let (mut writer, reader) = tokio::io::duplex(16 * 1024);
        let epoch = Arc::new(AtomicU64::new(1));
        let sink = MockDemuxSink::new(1, Arc::clone(&epoch));
        let events = Arc::clone(&sink.events);
        let eof_emitted = Arc::clone(&sink.eof_emitted);

        let task = tokio::spawn(async move {
            run_stdout_demux_loop(BufReader::new(reader), sink, MAX_ACP_STDOUT_LINE_BYTES).await;
        });

        // Bump epoch BEFORE writing frames.
        epoch.fetch_add(1, Ordering::AcqRel);
        let stale_frame = format!(
            "{}\n",
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "s1",
                    "update": { "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "should-be-dropped" } }
                }
            })
        );
        let _ = writer.write_all(stale_frame.as_bytes()).await;
        drop(writer);
        task.await.unwrap();

        assert!(
            events.lock().unwrap().is_empty(),
            "no events (including eof) may be emitted after epoch bump"
        );
        assert!(!eof_emitted.load(Ordering::Acquire));
    }

    #[tokio::test]
    async fn demux_loop_config_option_update_rejects_some_sid_when_active_is_none() {
        let (mut writer, reader) = tokio::io::duplex(16 * 1024);
        let epoch = Arc::new(AtomicU64::new(1));
        let sink = MockDemuxSink::new(1, Arc::clone(&epoch));
        let config_options = Arc::clone(&sink.config_options);

        let task = tokio::spawn(async move {
            run_stdout_demux_loop(BufReader::new(reader), sink, MAX_ACP_STDOUT_LINE_BYTES).await;
        });

        let update = format!(
            "{}\n",
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "s1",
                    "update": {
                        "sessionUpdate": "config_option_update",
                        "configOptions": [{ "id": "model", "value": "gemini" }]
                    }
                }
            })
        );
        writer.write_all(update.as_bytes()).await.unwrap();
        drop(writer);
        task.await.unwrap();

        assert!(
            config_options.lock().await.is_empty(),
            "config_option_update with sessionId=Some(\"s1\") must NOT populate config_options when active_session_id is None"
        );
    }

    #[test]
    fn sanitize_rpc_payload_handles_multibyte_utf8_sensitive_values_without_panicking() {
        let payload = json!({
            "secret": "中文测试",
            "token": "a中文",
            "authorization": "中文授权头内容",
            "headers": [
                { "name": "Authorization", "value": "中文凭据" },
                { "name": "X-API-Key", "value": "秘钥中文值" }
            ]
        });
        let clean = sanitize_rpc_payload(payload);
        assert_eq!(clean["secret"], "[REDACTED]");
        assert_eq!(clean["token"], "[REDACTED]");
        assert_eq!(clean["authorization"], "[REDACTED]");
        assert_eq!(clean["headers"][0]["value"], "[REDACTED]");
        assert_eq!(clean["headers"][1]["value"], "[REDACTED]");
        let wire = clean.to_string();
        assert!(!wire.contains("中文"), "{wire}");
        assert!(!wire.contains("秘钥"), "{wire}");
    }

    #[test]
    fn parse_permission_request_sanitizes_before_extracting_title_and_raw_input_summary() {
        let params = json!({
            "sessionId": "sess-sec",
            "title": "Run request Authorization: Basic dXNlcjpzZWNyZXQ=",
            "toolCall": {
                "title": "Fallback title",
                "kind": "execute",
                "rawInput": {
                    "header": "Authorization: Basic dXNlcjpzZWNyZXQ=",
                    "accessToken": "ya29.raw_input_access_secret",
                    "x-api-key": "raw_input_api_key_secret",
                    "secret": "中文机密值",
                    "safeArg": "chapter-01.md"
                }
            },
            "options": [
                { "optionId": "allow_once", "name": "Allow once", "kind": "allow_once" }
            ]
        });

        let parsed = parse_permission_request("201".to_string(), &params);
        assert_eq!(parsed.title, "Run request Authorization: Basic [REDACTED]");
        let summary = parsed.raw_input_summary.as_deref().expect("summary");
        assert!(summary.contains("chapter-01.md"), "{summary}");
        assert!(
            summary.contains("Authorization: Basic [REDACTED]"),
            "{summary}"
        );

        let serialized = serde_json::to_value(&parsed)
            .expect("serialize")
            .to_string();
        for leaked in [
            "dXNlcjpzZWNyZXQ=",
            "ya29.raw_input_access_secret",
            "raw_input_api_key_secret",
            "中文机密值",
        ] {
            assert!(
                !parsed.title.contains(leaked),
                "title leaked `{leaked}`: {}",
                parsed.title
            );
            assert!(
                !summary.contains(leaked),
                "rawInputSummary leaked `{leaked}`: {summary}"
            );
            assert!(
                !serialized.contains(leaked),
                "serialized permission leaked `{leaked}`: {serialized}"
            );
        }
    }

    #[tokio::test]
    async fn demux_loop_sanitizes_config_option_update_before_caching_and_emitting() {
        let (mut writer, reader) = tokio::io::duplex(16 * 1024);
        let epoch = Arc::new(AtomicU64::new(1));
        let sink = MockDemuxSink::new(1, Arc::clone(&epoch));
        *sink.active_session_id.lock().await = Some("s1".to_string());
        let config_options = Arc::clone(&sink.config_options);
        let events = Arc::clone(&sink.events);

        let task = tokio::spawn(async move {
            run_stdout_demux_loop(BufReader::new(reader), sink, MAX_ACP_STDOUT_LINE_BYTES).await;
        });

        let update = format!(
            "{}\n",
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "s1",
                    "update": {
                        "sessionUpdate": "config_option_update",
                        "configOptions": [
                            {
                                "id": "model",
                                "value": "gemini-2.5-pro",
                                "accessToken": "ya29.config_secret_tok",
                                "note": "Authorization: Bearer config_bearer_secret"
                            }
                        ]
                    }
                }
            })
        );
        writer.write_all(update.as_bytes()).await.unwrap();
        drop(writer);
        task.await.unwrap();

        let cached = config_options.lock().await.clone();
        assert_eq!(cached.len(), 1);
        assert_eq!(cached[0]["value"], json!("gemini-2.5-pro"));
        assert_eq!(cached[0]["accessToken"], json!("[REDACTED]"));
        assert_eq!(cached[0]["note"], json!("Authorization: Bearer [REDACTED]"));

        let cached_wire = json!(cached).to_string();
        assert!(!cached_wire.contains("config_secret_tok"), "{cached_wire}");
        assert!(
            !cached_wire.contains("config_bearer_secret"),
            "{cached_wire}"
        );

        let emitted = events.lock().unwrap().clone();
        let emitted_wire = emitted[0].to_string();
        assert!(
            !emitted_wire.contains("config_secret_tok"),
            "{emitted_wire}"
        );
        assert!(
            !emitted_wire.contains("config_bearer_secret"),
            "{emitted_wire}"
        );
    }

    #[tokio::test]
    async fn drain_stale_session_permissions_keeps_matching_session_and_cancels_stale() {
        let pending: PendingPermissionMap = Arc::new(Mutex::new(HashMap::new()));
        {
            let mut map = pending.lock().await;
            map.insert(
                "10".to_string(),
                PendingPermissionEntry {
                    rpc_id: json!(10),
                    info: parse_permission_request(
                        "10".to_string(),
                        &json!({ "sessionId": "sess-old", "title": "Old prompt" }),
                    ),
                },
            );
            map.insert(
                "20".to_string(),
                PendingPermissionEntry {
                    rpc_id: json!(20),
                    info: parse_permission_request(
                        "20".to_string(),
                        &json!({ "sessionId": "sess-keep", "title": "Active prompt" }),
                    ),
                },
            );
            map.insert(
                "30".to_string(),
                PendingPermissionEntry {
                    rpc_id: json!(30),
                    info: parse_permission_request(
                        "30".to_string(),
                        &json!({ "sessionId": "sess-other", "title": "Other stale prompt" }),
                    ),
                },
            );
        }

        let (stdin_tx, mut stdin_rx) = tokio::io::duplex(4096);
        let shared_stdin = Arc::new(Mutex::new(stdin_tx));
        let mut drained =
            drain_stale_session_permissions(&pending, &shared_stdin, "sess-keep").await;
        drained.sort();
        assert_eq!(drained, vec!["10".to_string(), "30".to_string()]);
        drop(shared_stdin);

        // Matching session entry MUST stay untouched in pending_permissions.
        {
            let remaining = pending.lock().await;
            assert_eq!(remaining.len(), 1);
            assert!(remaining.contains_key("20"));
            assert_eq!(remaining["20"].info.session_id, "sess-keep");
        }

        // Both stale entries received JSON-RPC cancelled replies.
        let mut reader = BufReader::new(&mut stdin_rx);
        let mut cancelled_ids: Vec<i64> = Vec::new();
        loop {
            match read_bounded_stdout_line(&mut reader, 4096).await.unwrap() {
                BoundedLineOutcome::Eof => break,
                BoundedLineOutcome::Line(line) => {
                    let v: Value = serde_json::from_str(&line).unwrap();
                    assert_eq!(v["result"]["outcome"]["outcome"], json!("cancelled"));
                    cancelled_ids.push(v["id"].as_i64().unwrap());
                }
                other => panic!("unexpected outcome: {other:?}"),
            }
        }
        cancelled_ids.sort();
        assert_eq!(cancelled_ids, vec![10, 30]);
    }

    #[test]
    fn resolve_acp_mcp_profile_defaults_to_writer_sub_and_rejects_invalid() {
        assert_eq!(resolve_acp_mcp_profile(None), Ok(ToolProfile::WriterSub));
        assert_eq!(
            resolve_acp_mcp_profile(Some("writer-sub")),
            Ok(ToolProfile::WriterSub)
        );
        assert_eq!(
            resolve_acp_mcp_profile(Some("reviewer")),
            Ok(ToolProfile::Reviewer)
        );
        assert_eq!(
            resolve_acp_mcp_profile(Some("architect")),
            Ok(ToolProfile::Architect)
        );
        assert_eq!(
            resolve_acp_mcp_profile(Some("full-legacy")),
            Ok(ToolProfile::FullLegacy)
        );
        for bad in ["", " ", "unknown", "WRITER-SUB", "writer_sub", "admin"] {
            assert!(
                resolve_acp_mcp_profile(Some(bad)).is_err(),
                "invalid mcpProfile `{bad}` must fail-closed"
            );
        }
    }

    #[test]
    fn status_and_session_structs_serialize_profile_and_parent_repo_warning() {
        let default_snap = serde_json::to_value(AcpStatusSnapshot::default()).unwrap();
        assert_eq!(default_snap["activeSlot"], json!("writer"));
        assert_eq!(default_snap["slots"], json!({}));
        assert_eq!(default_snap["localMcpProfile"], Value::Null);
        assert_eq!(default_snap["parentCodeRepoWarning"], Value::Null);

        let populated_snap = AcpStatusSnapshot {
            connected: true,
            local_mcp_profile: Some("writer-sub".to_string()),
            parent_code_repo_warning: Some("parent warning".to_string()),
            ..Default::default()
        };
        let snap_json = serde_json::to_value(populated_snap).unwrap();
        assert_eq!(snap_json["activeSlot"], json!("writer"));
        assert_eq!(snap_json["localMcpProfile"], json!("writer-sub"));
        assert_eq!(snap_json["parentCodeRepoWarning"], json!("parent warning"));

        let session_res = AcpSessionResult {
            slot: "reviewer".to_string(),
            session_id: "sess-1".to_string(),
            cwd: "/novel".to_string(),
            config_options: Vec::new(),
            attached_local_mcp: true,
            local_mcp_scope: Some("project".to_string()),
            effective_mcp_scope: Some("read".to_string()),
            local_mcp_profile: Some("reviewer".to_string()),
            local_mcp_skip_reason: None,
            read_only: true,
            parent_code_repo_warning: Some("repo above".to_string()),
            raw_result: json!({}),
        };
        let sess_json = serde_json::to_value(session_res).unwrap();
        assert_eq!(sess_json["slot"], json!("reviewer"));
        assert_eq!(sess_json["effectiveMcpScope"], json!("read"));
        assert_eq!(sess_json["readOnly"], json!(true));
        assert_eq!(sess_json["localMcpProfile"], json!("reviewer"));
        assert_eq!(sess_json["parentCodeRepoWarning"], json!("repo above"));

        let unattached_res = AcpSessionResult {
            slot: "writer".to_string(),
            session_id: "sess-2".to_string(),
            cwd: "/novel".to_string(),
            config_options: Vec::new(),
            attached_local_mcp: false,
            local_mcp_scope: None,
            effective_mcp_scope: None,
            local_mcp_profile: None,
            local_mcp_skip_reason: None,
            read_only: false,
            parent_code_repo_warning: None,
            raw_result: json!({}),
        };
        let unattached_json = serde_json::to_value(unattached_res).unwrap();
        assert!(unattached_json.get("effectiveMcpScope").is_none());
        assert_eq!(unattached_json["readOnly"], json!(false));
    }

    #[test]
    fn detect_parent_code_repo_warning_walks_strictly_above_cwd_and_strips_verbatim_prefix() {
        assert_eq!(
            clean_display_path(Path::new(r"\\?\C:\Users\niko\novel")),
            r"C:\Users\niko\novel"
        );
        assert_eq!(
            clean_display_path(Path::new(r"\\?\UNC\server\share\novel")),
            r"\\server\share\novel"
        );

        let root = std::env::temp_dir().join(format!(
            "niko-acp-parent-repo-test-{}",
            uuid::Uuid::new_v4()
        ));
        let clean_child = root.join("clean-novel");
        std::fs::create_dir_all(&clean_child).unwrap();
        // Markers inside `cwd` itself must NEVER be flagged as parent pollution.
        std::fs::create_dir_all(clean_child.join(".git")).unwrap();
        std::fs::write(clean_child.join("AGENTS.md"), "# Novel AGENTS").unwrap();
        std::fs::write(clean_child.join("GEMINI.md"), "# Novel GEMINI").unwrap();
        // Ensure temp dir itself isn't inside a code repo; if root's own ancestors are clean, clean_child returns None.
        let baseline_warning = detect_parent_code_repo_warning(&root);
        assert_eq!(
            detect_parent_code_repo_warning(&clean_child),
            baseline_warning,
            "markers inside cwd itself must NOT trigger parent warning"
        );

        // Parent with `.git` dir + `AGENTS.md` + `GEMINI.md` MUST be detected.
        let repo_parent = root.join("code-repo");
        let nested_novel = repo_parent.join("books").join("my-novel");
        std::fs::create_dir_all(&nested_novel).unwrap();
        std::fs::create_dir_all(repo_parent.join(".git")).unwrap();
        std::fs::write(repo_parent.join("AGENTS.md"), "# Code Repo").unwrap();
        std::fs::write(repo_parent.join("GEMINI.md"), "# Gemini Rules").unwrap();

        let warn = detect_parent_code_repo_warning(&nested_novel).expect("must detect parent repo");
        assert!(warn.contains(".git"), "{warn}");
        assert!(warn.contains("AGENTS.md"), "{warn}");
        assert!(warn.contains("GEMINI.md"), "{warn}");
        assert!(
            !warn.contains(r"\\?\"),
            "Windows verbatim prefix must be stripped cleanly: {warn}"
        );

        // Worktree-style `.git` file (not directory) MUST also be detected.
        let worktree_parent = root.join("worktree-repo");
        let wt_novel = worktree_parent.join("sub-novel");
        std::fs::create_dir_all(&wt_novel).unwrap();
        std::fs::write(worktree_parent.join(".git"), "gitdir: ../.git/worktrees/wt").unwrap();
        let wt_warn = detect_parent_code_repo_warning(&wt_novel).expect("must detect .git file");
        assert!(wt_warn.contains(".git"), "{wt_warn}");
        assert!(wt_warn.contains("worktree-repo"), "{wt_warn}");

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn resolve_acp_slot_and_profile_enforce_reviewer_read_only_lock() {
        assert_eq!(AcpRoleSlot::ALL.len(), 3);
        assert_eq!(AcpRoleSlot::default(), AcpRoleSlot::Writer);
        assert_eq!(AcpRoleSlot::Writer.as_str(), DEFAULT_ACP_SLOT);
        assert_eq!(AcpRoleSlot::parse("writer"), Some(AcpRoleSlot::Writer));
        assert_eq!(AcpRoleSlot::parse("reviewer"), Some(AcpRoleSlot::Reviewer));
        assert_eq!(
            AcpRoleSlot::parse("architect"),
            Some(AcpRoleSlot::Architect)
        );
        for bad in ["", " ", "WRITER", "Reviewer", " writer ", "editor", "admin"] {
            assert_eq!(
                AcpRoleSlot::parse(bad),
                None,
                "invalid slot `{bad}` must fail-closed"
            );
            assert!(
                resolve_acp_slot(Some(bad), AcpRoleSlot::Writer).is_err(),
                "resolve_acp_slot must reject `{bad}`"
            );
        }
        assert_eq!(
            resolve_acp_slot(None, AcpRoleSlot::Reviewer),
            Ok(AcpRoleSlot::Reviewer)
        );

        assert!(!AcpRoleSlot::Writer.is_read_only());
        assert!(AcpRoleSlot::Reviewer.is_read_only());
        assert!(!AcpRoleSlot::Architect.is_read_only());

        // Reviewer effective_scope MUST always clamp to Read, even under Project/Auto/Full.
        for scope in [
            SessionScope::Read,
            SessionScope::Settings,
            SessionScope::Project,
            SessionScope::Auto,
            SessionScope::Full,
        ] {
            assert_eq!(
                AcpRoleSlot::Reviewer.effective_scope(scope),
                SessionScope::Read
            );
            assert_eq!(AcpRoleSlot::Writer.effective_scope(scope), scope);
            assert_eq!(AcpRoleSlot::Architect.effective_scope(scope), scope);
        }

        // Reviewer slot MUST be hard-locked to ToolProfile::Reviewer.
        assert_eq!(
            resolve_slot_mcp_profile(AcpRoleSlot::Reviewer, None),
            Ok(ToolProfile::Reviewer)
        );
        assert_eq!(
            resolve_slot_mcp_profile(AcpRoleSlot::Reviewer, Some("reviewer")),
            Ok(ToolProfile::Reviewer)
        );
        for forbidden in [
            "writer-sub",
            "architect",
            "full-legacy",
            "",
            "REVIEWER",
            "unknown",
        ] {
            assert!(
                resolve_slot_mcp_profile(AcpRoleSlot::Reviewer, Some(forbidden)).is_err(),
                "reviewer slot must fail-closed on profile `{forbidden}`"
            );
        }

        // Architect slot accepts ONLY None | Some("architect").
        assert_eq!(
            resolve_slot_mcp_profile(AcpRoleSlot::Architect, None),
            Ok(ToolProfile::Architect)
        );
        assert_eq!(
            resolve_slot_mcp_profile(AcpRoleSlot::Architect, Some("architect")),
            Ok(ToolProfile::Architect)
        );
        for forbidden in ["writer-sub", "reviewer", "full-legacy", "", "ARCHITECT"] {
            assert!(
                resolve_slot_mcp_profile(AcpRoleSlot::Architect, Some(forbidden)).is_err(),
                "architect slot must reject `{forbidden}`"
            );
        }

        // Writer slot remains 100% backward-compatible with resolve_acp_mcp_profile.
        assert_eq!(
            resolve_slot_mcp_profile(AcpRoleSlot::Writer, None),
            Ok(ToolProfile::WriterSub)
        );
        for profile in ToolProfile::ALL {
            assert_eq!(
                resolve_slot_mcp_profile(AcpRoleSlot::Writer, Some(profile.as_str())),
                Ok(profile)
            );
        }
        assert!(resolve_slot_mcp_profile(AcpRoleSlot::Writer, Some("bogus")).is_err());

        // End-to-end attachment plan for Reviewer under a Project-scoped MCP server.
        let binding = LocalMcpBinding {
            port: 45871,
            scope: SessionScope::Project,
            token_fingerprint: "fp_reviewer".to_string(),
            generation: 3,
        };
        let rev_profile = resolve_slot_mcp_profile(AcpRoleSlot::Reviewer, None).unwrap();
        let plan = plan_local_mcp_attachment(
            Some(true),
            true,
            Some(true),
            Some((45871, "tok_secret".into(), binding.clone())),
            rev_profile,
        );
        assert!(plan.attached_local_mcp);
        assert_eq!(plan.local_mcp_profile.as_deref(), Some("reviewer"));
        assert_eq!(plan.local_mcp_scope.as_deref(), Some("project"));
        assert_eq!(
            plan.mcp_servers[0]["url"],
            "http://127.0.0.1:45871/mcp?profile=reviewer"
        );
        assert_eq!(
            plan.mcp_servers[0]["headers"][1],
            json!({ "name": "X-Niko-Profile", "value": "reviewer" })
        );
        let eff_scope = plan.attached_mcp_binding.as_ref().map(|b| {
            AcpRoleSlot::Reviewer
                .effective_scope(b.scope)
                .as_str()
                .to_string()
        });
        assert_eq!(eff_scope.as_deref(), Some("read"));
    }

    #[test]
    fn multi_slot_pool_coexistence_and_switch_slot_preserve_writer_and_reviewer_sessions() {
        let binding = LocalMcpBinding {
            port: 45871,
            scope: SessionScope::Project,
            token_fingerprint: "fp_live".to_string(),
            generation: 1,
        };
        let mut slots: HashMap<AcpRoleSlot, AcpSlotSession> = HashMap::new();
        slots.insert(
            AcpRoleSlot::Writer,
            AcpSlotSession {
                slot: AcpRoleSlot::Writer,
                session_id: "sess-writer".to_string(),
                cwd: "/novel".to_string(),
                config_options: vec![json!({ "id": "model", "currentValue": "gemini-2.5-pro" })],
                attached_local_mcp: true,
                local_mcp_scope: Some("project".to_string()),
                effective_mcp_scope: Some("project".to_string()),
                local_mcp_profile: Some("writer-sub".to_string()),
                attached_mcp_binding: Some(binding.clone()),
                parent_code_repo_warning: None,
                in_flight_prompt: Arc::new(AtomicBool::new(false)),
            },
        );
        slots.insert(
            AcpRoleSlot::Reviewer,
            AcpSlotSession {
                slot: AcpRoleSlot::Reviewer,
                session_id: "sess-reviewer".to_string(),
                cwd: "/novel".to_string(),
                config_options: vec![json!({ "id": "model", "currentValue": "gemini-2.5-flash" })],
                attached_local_mcp: true,
                local_mcp_scope: Some("project".to_string()),
                effective_mcp_scope: Some("read".to_string()),
                local_mcp_profile: Some("reviewer".to_string()),
                attached_mcp_binding: Some(binding.clone()),
                parent_code_repo_warning: Some("parent repo".to_string()),
                in_flight_prompt: Arc::new(AtomicBool::new(true)),
            },
        );

        let mut writer_perm = parse_permission_request(
            "10".to_string(),
            &json!({ "sessionId": "sess-writer", "title": "Write draft" }),
        );
        writer_perm.slot = Some("writer".to_string());
        let mut reviewer_perm = parse_permission_request(
            "20".to_string(),
            &json!({ "sessionId": "sess-reviewer", "title": "Inspect canon" }),
        );
        reviewer_perm.slot = Some("reviewer".to_string());
        let all_pending = vec![writer_perm, reviewer_perm];

        let base = AcpStatusSnapshot {
            connected: true,
            http_mcp_enabled: true,
            ..Default::default()
        };

        // Active = writer: top-level projects writer, slots retains BOTH writer and reviewer.
        let snap_writer = project_pool_status_snapshot(
            base.clone(),
            &slots,
            AcpRoleSlot::Writer,
            Some("/connect-cwd"),
            Some("connect warning"),
            &all_pending,
            Some(&binding),
        );
        assert_eq!(snap_writer.active_slot, "writer");
        assert_eq!(
            snap_writer.active_session_id.as_deref(),
            Some("sess-writer")
        );
        assert_eq!(snap_writer.local_mcp_profile.as_deref(), Some("writer-sub"));
        assert!(!snap_writer.in_flight_prompt);
        assert_eq!(
            snap_writer.config_options[0]["currentValue"],
            json!("gemini-2.5-pro")
        );
        assert_eq!(snap_writer.pending_permissions.len(), 1);
        assert_eq!(snap_writer.pending_permissions[0].request_id, "10");
        assert_eq!(snap_writer.slots.len(), 2);
        let rev_slot_snap = &snap_writer.slots["reviewer"];
        assert_eq!(rev_slot_snap.session_id, "sess-reviewer");
        assert!(rev_slot_snap.read_only);
        assert_eq!(rev_slot_snap.local_mcp_scope.as_deref(), Some("project"));
        assert_eq!(rev_slot_snap.effective_mcp_scope.as_deref(), Some("read"));
        assert_eq!(rev_slot_snap.local_mcp_profile.as_deref(), Some("reviewer"));
        assert!(rev_slot_snap.in_flight_prompt);
        assert_eq!(rev_slot_snap.pending_permissions.len(), 1);
        assert_eq!(rev_slot_snap.pending_permissions[0].request_id, "20");

        // Switch active slot to reviewer non-destructively: writer MUST remain completely preserved.
        let active_slot = resolve_acp_slot(Some("reviewer"), AcpRoleSlot::Writer).unwrap();
        let snap_reviewer = project_pool_status_snapshot(
            base.clone(),
            &slots,
            active_slot,
            Some("/connect-cwd"),
            Some("connect warning"),
            &all_pending,
            Some(&binding),
        );
        assert_eq!(snap_reviewer.active_slot, "reviewer");
        assert_eq!(
            snap_reviewer.active_session_id.as_deref(),
            Some("sess-reviewer")
        );
        assert_eq!(snap_reviewer.local_mcp_profile.as_deref(), Some("reviewer"));
        assert!(snap_reviewer.in_flight_prompt);
        assert_eq!(
            snap_reviewer.config_options[0]["currentValue"],
            json!("gemini-2.5-flash")
        );
        assert_eq!(snap_reviewer.pending_permissions.len(), 1);
        assert_eq!(snap_reviewer.pending_permissions[0].request_id, "20");
        assert_eq!(snap_reviewer.slots["writer"].session_id, "sess-writer");
        assert_eq!(
            snap_reviewer.slots["writer"].config_options[0]["currentValue"],
            json!("gemini-2.5-pro")
        );
        assert_eq!(snap_reviewer.slots["writer"].pending_permissions.len(), 1);

        // Switching to uninitialized architect slot falls back cwd & parent warning to connect defaults
        // without losing writer or reviewer sessions.
        let snap_arch = project_pool_status_snapshot(
            base,
            &slots,
            AcpRoleSlot::Architect,
            Some("/connect-cwd"),
            Some("connect warning"),
            &all_pending,
            Some(&binding),
        );
        assert_eq!(snap_arch.active_slot, "architect");
        assert_eq!(snap_arch.active_session_id, None);
        assert_eq!(snap_arch.cwd.as_deref(), Some("/connect-cwd"));
        assert_eq!(
            snap_arch.parent_code_repo_warning.as_deref(),
            Some("connect warning")
        );
        assert!(snap_arch.pending_permissions.is_empty());
        assert_eq!(snap_arch.slots.len(), 2);

        // Strict command slot resolution prevents cross-slot session mismatch.
        assert_eq!(
            resolve_live_slot_for_command(
                &slots,
                AcpRoleSlot::Writer,
                "sess-reviewer",
                Some("reviewer")
            )
            .unwrap()
            .slot,
            AcpRoleSlot::Reviewer
        );
        assert!(resolve_live_slot_for_command(
            &slots,
            AcpRoleSlot::Writer,
            "sess-writer",
            Some("reviewer")
        )
        .is_err());
        assert!(resolve_live_slot_for_command(
            &slots,
            AcpRoleSlot::Writer,
            "sess-writer",
            Some("architect")
        )
        .is_err());
        assert_eq!(
            resolve_live_slot_for_command(&slots, AcpRoleSlot::Writer, "sess-reviewer", None)
                .unwrap()
                .slot,
            AcpRoleSlot::Reviewer
        );
        assert!(
            resolve_live_slot_for_command(&slots, AcpRoleSlot::Writer, "sess-unknown", None)
                .is_err()
        );
    }

    #[tokio::test]
    async fn resetting_reviewer_slot_drains_only_reviewer_permissions_keeping_writer_intact() {
        let pending: PendingPermissionMap = Arc::new(Mutex::new(HashMap::new()));
        let make_entry = |id: i64, sid: &str, slot: &str, title: &str| {
            let mut info = parse_permission_request(
                id.to_string(),
                &json!({ "sessionId": sid, "title": title }),
            );
            info.slot = Some(slot.to_string());
            PendingPermissionEntry {
                rpc_id: json!(id),
                info,
            }
        };
        {
            let mut map = pending.lock().await;
            map.insert(
                "10".to_string(),
                make_entry(10, "sess-writer", "writer", "Writer draft"),
            );
            map.insert(
                "20".to_string(),
                make_entry(20, "sess-reviewer-1", "reviewer", "Reviewer read 1"),
            );
            map.insert(
                "21".to_string(),
                make_entry(21, "sess-reviewer-1", "reviewer", "Reviewer read 2"),
            );
            map.insert(
                "30".to_string(),
                make_entry(30, "sess-arch-old", "architect", "Stale architect"),
            );
        }

        // Writer has an active in-flight prompt guard that MUST remain unaffected.
        let writer_in_flight = Arc::new(AtomicBool::new(false));
        let _writer_guard = InFlightPromptGuard::try_acquire(Arc::clone(&writer_in_flight))
            .expect("writer guard must acquire");

        // Pre-RPC drain of old reviewer session cancels ONLY reviewer-1 permissions.
        let (stdin_tx, mut stdin_rx) = tokio::io::duplex(4096);
        let shared_stdin = Arc::new(Mutex::new(stdin_tx));
        let mut drained =
            drain_session_permissions(&pending, &shared_stdin, "sess-reviewer-1").await;
        drained.sort_by(|a, b| a.request_id.cmp(&b.request_id));
        assert_eq!(
            drained,
            vec![
                DrainedPermission {
                    request_id: "20".to_string(),
                    session_id: "sess-reviewer-1".to_string(),
                    slot: Some("reviewer".to_string()),
                },
                DrainedPermission {
                    request_id: "21".to_string(),
                    session_id: "sess-reviewer-1".to_string(),
                    slot: Some("reviewer".to_string()),
                },
            ]
        );
        drop(shared_stdin);

        let mut reader = BufReader::new(&mut stdin_rx);
        let mut cancelled_ids = Vec::new();
        loop {
            match read_bounded_stdout_line(&mut reader, 4096).await.unwrap() {
                BoundedLineOutcome::Eof => break,
                BoundedLineOutcome::Line(line) => {
                    let v: Value = serde_json::from_str(&line).unwrap();
                    assert_eq!(v["result"]["outcome"]["outcome"], json!("cancelled"));
                    cancelled_ids.push(v["id"].as_i64().unwrap());
                }
                other => panic!("unexpected outcome: {other:?}"),
            }
        }
        cancelled_ids.sort();
        assert_eq!(cancelled_ids, vec![20, 21]);

        // Writer's permission and in-flight guard remain completely intact.
        assert!(writer_in_flight.load(Ordering::Acquire));
        {
            let remaining = pending.lock().await;
            assert!(remaining.contains_key("10"));
            assert!(remaining.contains_key("30"));
            assert!(!remaining.contains_key("20"));
            assert!(!remaining.contains_key("21"));
        }

        // Post-RPC unmapped drain keeps all live slots (writer + new reviewer-2) and cancels late/unmapped ones.
        {
            let mut map = pending.lock().await;
            map.insert(
                "22".to_string(),
                make_entry(22, "sess-reviewer-1", "reviewer", "Late reviewer-1"),
            );
            map.insert(
                "23".to_string(),
                make_entry(23, "sess-reviewer-2", "reviewer", "Live reviewer-2"),
            );
        }
        let live_ids: HashSet<String> = ["sess-writer".to_string(), "sess-reviewer-2".to_string()]
            .into_iter()
            .collect();
        let (stdin_tx2, mut stdin_rx2) = tokio::io::duplex(4096);
        let shared_stdin2 = Arc::new(Mutex::new(stdin_tx2));
        let mut unmapped =
            drain_unmapped_session_permissions(&pending, &shared_stdin2, &live_ids).await;
        unmapped.sort_by(|a, b| a.request_id.cmp(&b.request_id));
        assert_eq!(
            unmapped
                .iter()
                .map(|d| (
                    d.request_id.as_str(),
                    d.session_id.as_str(),
                    d.slot.as_deref()
                ))
                .collect::<Vec<_>>(),
            vec![
                ("22", "sess-reviewer-1", Some("reviewer")),
                ("30", "sess-arch-old", Some("architect")),
            ]
        );
        drop(shared_stdin2);

        let mut reader2 = BufReader::new(&mut stdin_rx2);
        let mut unmapped_ids = Vec::new();
        loop {
            match read_bounded_stdout_line(&mut reader2, 4096).await.unwrap() {
                BoundedLineOutcome::Eof => break,
                BoundedLineOutcome::Line(line) => {
                    let v: Value = serde_json::from_str(&line).unwrap();
                    assert_eq!(v["result"]["outcome"]["outcome"], json!("cancelled"));
                    unmapped_ids.push(v["id"].as_i64().unwrap());
                }
                other => panic!("unexpected outcome: {other:?}"),
            }
        }
        unmapped_ids.sort();
        assert_eq!(unmapped_ids, vec![22, 30]);

        // Verify permission_resolved helper emits additive sessionId and slot.
        let resolved_evt = build_permission_resolved_event(
            &unmapped[0].request_id,
            None,
            Some(&unmapped[0].session_id),
            unmapped[0].slot.as_deref(),
        );
        assert_eq!(resolved_evt["kind"], json!("permission_resolved"));
        assert_eq!(resolved_evt["requestId"], json!("22"));
        assert_eq!(resolved_evt["optionId"], Value::Null);
        assert_eq!(resolved_evt["sessionId"], json!("sess-reviewer-1"));
        assert_eq!(resolved_evt["slot"], json!("reviewer"));

        // Full disconnect_inner path (`drain_pending_permissions`) still drains ALL remaining slots.
        let (stdin_tx3, mut stdin_rx3) = tokio::io::duplex(4096);
        let shared_stdin3 = Arc::new(Mutex::new(stdin_tx3));
        let mut all_drained = drain_pending_permissions(&pending, &shared_stdin3).await;
        all_drained.sort();
        assert_eq!(all_drained, vec!["10".to_string(), "23".to_string()]);
        assert!(pending.lock().await.is_empty());
        drop(shared_stdin3);

        let mut reader3 = BufReader::new(&mut stdin_rx3);
        let mut disconnect_ids = Vec::new();
        loop {
            match read_bounded_stdout_line(&mut reader3, 4096).await.unwrap() {
                BoundedLineOutcome::Eof => break,
                BoundedLineOutcome::Line(line) => {
                    let v: Value = serde_json::from_str(&line).unwrap();
                    assert_eq!(v["result"]["outcome"]["outcome"], json!("cancelled"));
                    disconnect_ids.push(v["id"].as_i64().unwrap());
                }
                other => panic!("unexpected outcome: {other:?}"),
            }
        }
        disconnect_ids.sort();
        assert_eq!(disconnect_ids, vec![10, 23]);
    }

    #[test]
    fn in_flight_prompt_guards_are_isolated_per_slot() {
        let writer_flag = Arc::new(AtomicBool::new(false));
        let reviewer_flag = Arc::new(AtomicBool::new(false));

        let writer_guard = InFlightPromptGuard::try_acquire(Arc::clone(&writer_flag))
            .expect("writer prompt must acquire");
        assert!(
            InFlightPromptGuard::try_acquire(Arc::clone(&writer_flag)).is_err(),
            "same slot must reject overlapping prompt"
        );

        // Reviewer slot acquires independently while writer is in flight.
        let reviewer_guard = InFlightPromptGuard::try_acquire(Arc::clone(&reviewer_flag))
            .expect("reviewer prompt must not contend with writer slot");
        assert!(
            InFlightPromptGuard::try_acquire(Arc::clone(&reviewer_flag)).is_err(),
            "reviewer slot must reject its own overlap"
        );
        assert!(writer_flag.load(Ordering::Acquire));
        assert!(reviewer_flag.load(Ordering::Acquire));

        // Dropping reviewer guard frees ONLY reviewer; writer remains locked.
        drop(reviewer_guard);
        assert!(!reviewer_flag.load(Ordering::Acquire));
        assert!(writer_flag.load(Ordering::Acquire));
        let reviewer_guard_2 = InFlightPromptGuard::try_acquire(Arc::clone(&reviewer_flag))
            .expect("reviewer must re-acquire immediately after drop");
        drop(reviewer_guard_2);

        // Dropping writer guard frees writer.
        drop(writer_guard);
        assert!(!writer_flag.load(Ordering::Acquire));
        assert!(InFlightPromptGuard::try_acquire(Arc::clone(&writer_flag)).is_ok());
    }

    #[tokio::test]
    async fn demux_loop_routes_config_updates_and_events_with_slot_and_enforces_epoch_and_strict_session_match(
    ) {
        struct MultiSlotMockDemuxSink {
            my_epoch: u64,
            conn_epoch: Arc<AtomicU64>,
            slots: Arc<Mutex<HashMap<AcpRoleSlot, AcpSlotSession>>>,
            active_slot: Arc<Mutex<AcpRoleSlot>>,
            pending_permissions: PendingPermissionMap,
            events: Arc<std::sync::Mutex<Vec<Value>>>,
            client_replies: Arc<Mutex<Vec<Value>>>,
        }

        impl DemuxSessionSink for MultiSlotMockDemuxSink {
            fn is_epoch_active(&self) -> bool {
                self.conn_epoch.load(Ordering::Acquire) == self.my_epoch
            }

            fn resolve_rpc_response<'a>(
                &'a self,
                _key: String,
                _result: Result<Value, AcpRpcError>,
            ) -> BoxFuture<'a, ()> {
                Box::pin(async {})
            }

            fn write_client_reply<'a>(&'a self, payload: Value) -> BoxFuture<'a, ()> {
                Box::pin(async move {
                    self.client_replies.lock().await.push(payload);
                })
            }

            fn insert_pending_permission<'a>(
                &'a self,
                req_key: String,
                entry: PendingPermissionEntry,
            ) -> BoxFuture<'a, ()> {
                Box::pin(async move {
                    self.pending_permissions.lock().await.insert(req_key, entry);
                })
            }

            fn update_config_options<'a>(
                &'a self,
                evt_sid: Option<String>,
                opts: Vec<Value>,
            ) -> BoxFuture<'a, ()> {
                Box::pin(async move {
                    let active_slot = *self.active_slot.lock().await;
                    let mut slots = self.slots.lock().await;
                    apply_config_options_update_to_slots(
                        &mut slots,
                        active_slot,
                        evt_sid.as_deref(),
                        opts,
                    );
                })
            }

            fn resolve_slot_for_session<'a>(
                &'a self,
                session_id: Option<&'a str>,
            ) -> BoxFuture<'a, Option<String>> {
                Box::pin(async move {
                    let active_slot = *self.active_slot.lock().await;
                    let slots = self.slots.lock().await;
                    resolve_slot_for_session_in_pool(&slots, active_slot, session_id)
                        .map(|s| s.as_str().to_string())
                })
            }

            fn emit_event(&self, payload: Value) {
                self.events.lock().unwrap().push(payload);
            }

            fn on_loop_exit<'a>(&'a self) -> BoxFuture<'a, ()> {
                Box::pin(async move {
                    if self.is_epoch_active() {
                        self.emit_event(json!({ "kind": "disconnected", "reason": "eof" }));
                    }
                })
            }
        }

        let make_slot = |slot: AcpRoleSlot, sid: &str| AcpSlotSession {
            slot,
            session_id: sid.to_string(),
            cwd: "/novel".to_string(),
            config_options: Vec::new(),
            attached_local_mcp: false,
            local_mcp_scope: None,
            effective_mcp_scope: None,
            local_mcp_profile: None,
            attached_mcp_binding: None,
            parent_code_repo_warning: None,
            in_flight_prompt: Arc::new(AtomicBool::new(false)),
        };

        // 1) Empty slots pool MUST reject `(Some(_), None)` config updates without leaking.
        let mut empty_slots = HashMap::new();
        assert!(!apply_config_options_update_to_slots(
            &mut empty_slots,
            AcpRoleSlot::Writer,
            Some("sess-ghost"),
            vec![json!({ "id": "model", "value": "gemini" })],
        ));
        assert!(empty_slots.is_empty());

        // 2) Active multi-slot routing over real duplex demux loop.
        let epoch = Arc::new(AtomicU64::new(1));
        let slots = Arc::new(Mutex::new(HashMap::from([
            (
                AcpRoleSlot::Writer,
                make_slot(AcpRoleSlot::Writer, "sess-writer"),
            ),
            (
                AcpRoleSlot::Reviewer,
                make_slot(AcpRoleSlot::Reviewer, "sess-reviewer"),
            ),
        ])));
        let active_slot = Arc::new(Mutex::new(AcpRoleSlot::Writer));
        let pending_perms: PendingPermissionMap = Arc::new(Mutex::new(HashMap::new()));
        let events = Arc::new(std::sync::Mutex::new(Vec::new()));
        let replies = Arc::new(Mutex::new(Vec::new()));

        let sink = MultiSlotMockDemuxSink {
            my_epoch: 1,
            conn_epoch: Arc::clone(&epoch),
            slots: Arc::clone(&slots),
            active_slot: Arc::clone(&active_slot),
            pending_permissions: Arc::clone(&pending_perms),
            events: Arc::clone(&events),
            client_replies: Arc::clone(&replies),
        };
        let (mut writer, reader) = tokio::io::duplex(16 * 1024);
        let task = tokio::spawn(async move {
            run_stdout_demux_loop(BufReader::new(reader), sink, MAX_ACP_STDOUT_LINE_BYTES).await;
        });

        let frames = [
            // Reviewer config update routes ONLY to reviewer slot.
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "sess-reviewer",
                    "update": {
                        "sessionUpdate": "config_option_update",
                        "configOptions": [{ "id": "model", "currentValue": "gemini-flash" }]
                    }
                }
            }),
            // Unmapped sessionId MUST NOT leak into writer or reviewer.
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "sess-unknown",
                    "update": {
                        "sessionUpdate": "config_option_update",
                        "configOptions": [{ "id": "model", "currentValue": "leaked-model" }]
                    }
                }
            }),
            // Session-less config update routes to active_slot (writer).
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "update": {
                        "sessionUpdate": "config_option_update",
                        "configOptions": [{ "id": "model", "currentValue": "gemini-pro" }]
                    }
                }
            }),
            // Permission request for reviewer carries slot == "reviewer".
            json!({
                "jsonrpc": "2.0",
                "id": 77,
                "method": "session/request_permission",
                "params": {
                    "sessionId": "sess-reviewer",
                    "title": "Read canon",
                    "options": [{ "optionId": "allow_once", "name": "Allow once" }]
                }
            }),
        ];
        for frame in frames {
            let mut line = serde_json::to_string(&frame).unwrap();
            line.push('\n');
            writer.write_all(line.as_bytes()).await.unwrap();
        }
        drop(writer);
        task.await.unwrap();

        {
            let guard = slots.lock().await;
            assert_eq!(
                guard[&AcpRoleSlot::Reviewer].config_options,
                vec![json!({ "id": "model", "currentValue": "gemini-flash" })]
            );
            assert_eq!(
                guard[&AcpRoleSlot::Writer].config_options,
                vec![json!({ "id": "model", "currentValue": "gemini-pro" })]
            );
        }
        {
            let perms = pending_perms.lock().await;
            assert_eq!(perms["77"].info.slot.as_deref(), Some("reviewer"));
        }
        {
            let evts = events.lock().unwrap();
            let rev_update = evts
                .iter()
                .find(|e| {
                    e["kind"] == "session_update"
                        && e["params"]["sessionId"] == json!("sess-reviewer")
                })
                .expect("reviewer session_update emitted");
            assert_eq!(rev_update["slot"], json!("reviewer"));

            let unknown_update = evts
                .iter()
                .find(|e| {
                    e["kind"] == "session_update"
                        && e["params"]["sessionId"] == json!("sess-unknown")
                })
                .expect("unknown session_update emitted");
            assert!(
                unknown_update.get("slot").is_none(),
                "unmapped session must not receive a guessed slot"
            );

            let perm_evt = evts
                .iter()
                .find(|e| e["kind"] == "permission_request")
                .expect("permission_request emitted");
            assert_eq!(perm_evt["slot"], json!("reviewer"));
            assert_eq!(perm_evt["permission"]["slot"], json!("reviewer"));
        }

        // 3) Stale epoch MUST drop frames & suppress all events/mutations.
        epoch.fetch_add(1, Ordering::AcqRel);
        let stale_events = Arc::new(std::sync::Mutex::new(Vec::new()));
        let stale_sink = MultiSlotMockDemuxSink {
            my_epoch: 1,
            conn_epoch: Arc::clone(&epoch),
            slots: Arc::clone(&slots),
            active_slot: Arc::clone(&active_slot),
            pending_permissions: Arc::clone(&pending_perms),
            events: Arc::clone(&stale_events),
            client_replies: Arc::clone(&replies),
        };
        let (mut stale_writer, stale_reader) = tokio::io::duplex(4096);
        let stale_task = tokio::spawn(async move {
            run_stdout_demux_loop(
                BufReader::new(stale_reader),
                stale_sink,
                MAX_ACP_STDOUT_LINE_BYTES,
            )
            .await;
        });
        let stale_frame = format!(
            "{}\n",
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "sess-writer",
                    "update": {
                        "sessionUpdate": "config_option_update",
                        "configOptions": [{ "id": "model", "currentValue": "stale-overwrite" }]
                    }
                }
            })
        );
        let _ = stale_writer.write_all(stale_frame.as_bytes()).await;
        drop(stale_writer);
        stale_task.await.unwrap();

        assert!(stale_events.lock().unwrap().is_empty());
        assert_eq!(
            slots.lock().await[&AcpRoleSlot::Writer].config_options,
            vec![json!({ "id": "model", "currentValue": "gemini-pro" })]
        );
    }

    #[test]
    fn poison_safe_exit_guard_recovers_from_poisoned_mutex_and_respects_epoch() {
        let guard: Arc<std::sync::Mutex<Option<(u64, ProcessTree)>>> =
            Arc::new(std::sync::Mutex::new(None));

        #[cfg(windows)]
        let mut maybe_child = {
            let child = std::process::Command::new("cmd")
                .args(["/c", "ping", "-n", "15", "127.0.0.1"])
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
                .expect("spawn dummy child");
            if let Some(tree) = process_tree::attach_pid(child.id()) {
                *guard.lock().unwrap() = Some((2, tree));
            }
            Some(child)
        };

        // Intentionally poison the mutex while it holds epoch 2's entry.
        let poison_clone = Arc::clone(&guard);
        let _ = std::thread::spawn(move || {
            let _held = poison_clone.lock().unwrap();
            panic!("intentional poison to test epoch-fenced recovery");
        })
        .join();
        assert!(guard.is_poisoned());

        // Stale epoch 1 MUST recover without panicking/deadlocking and MUST NOT clear epoch 2.
        clear_exit_guard_if_epoch(&guard, 1);
        #[cfg(windows)]
        {
            let inner = match guard.lock() {
                Ok(g) => g,
                Err(p) => p.into_inner(),
            };
            assert!(
                inner.as_ref().is_some_and(|(ep, _)| *ep == 2),
                "stale epoch must preserve newer epoch entry even when mutex is poisoned"
            );
        }

        // Matching epoch 2 MUST recover from poisoned mutex and clear the entry.
        clear_exit_guard_if_epoch(&guard, 2);
        {
            let inner = match guard.lock() {
                Ok(g) => g,
                Err(p) => p.into_inner(),
            };
            assert!(
                inner.is_none(),
                "matching epoch must clear exit_guard even when mutex is poisoned"
            );
        }

        #[cfg(windows)]
        if let Some(ref mut child) = maybe_child {
            let _ = child.kill();
            let _ = child.wait();
        }

        // `stop_sync` also recovers from poisoned `exit_guard`s and bumps `conn_epoch` on EVERY slot.
        let state = AntigravityAcpState::default();
        let before_epochs: Vec<(AcpRoleSlot, u64)> = AcpRoleSlot::ALL
            .into_iter()
            .map(|slot| (slot, state.slot_container(slot).current_epoch()))
            .collect();
        for slot in AcpRoleSlot::ALL {
            let state_guard = Arc::clone(&state.slot_container(slot).exit_guard);
            let _ = std::thread::spawn(move || {
                let _g = state_guard.lock().unwrap();
                panic!("poison slot exit_guard");
            })
            .join();
            assert!(state.slot_container(slot).exit_guard.is_poisoned());
        }
        state.stop_sync();
        for (slot, before_ep) in before_epochs {
            assert_eq!(
                state.slot_container(slot).current_epoch(),
                before_ep + 1,
                "stop_sync must bump epoch for slot {}",
                slot.as_str()
            );
        }
    }

    #[test]
    fn slot_reset_guard_blocks_same_slot_allows_parallel_slot_and_recovers_from_poison() {
        let resetting: ResettingSlotsSet = Arc::new(std::sync::Mutex::new(HashSet::new()));

        assert!(!SlotResetGuard::is_resetting(
            &resetting,
            AcpRoleSlot::Writer
        ));
        assert!(!SlotResetGuard::is_resetting(
            &resetting,
            AcpRoleSlot::Reviewer
        ));

        // Acquire on Writer marks Writer resetting and blocks concurrent acquire on Writer.
        let writer_guard = SlotResetGuard::try_acquire(Arc::clone(&resetting), AcpRoleSlot::Writer)
            .expect("initial writer acquire must succeed");
        assert!(SlotResetGuard::is_resetting(
            &resetting,
            AcpRoleSlot::Writer
        ));

        let dup_err = SlotResetGuard::try_acquire(Arc::clone(&resetting), AcpRoleSlot::Writer)
            .err()
            .expect("concurrent acquire on same slot must be rejected");
        assert!(
            dup_err.contains("writer") && dup_err.contains("resetting"),
            "unexpected error: {dup_err}"
        );

        // Parallel acquire on another slot (Reviewer) MUST succeed independently.
        let reviewer_guard =
            SlotResetGuard::try_acquire(Arc::clone(&resetting), AcpRoleSlot::Reviewer)
                .expect("parallel acquire on another slot must succeed");
        assert!(SlotResetGuard::is_resetting(
            &resetting,
            AcpRoleSlot::Reviewer
        ));

        // Dropping Writer releases only Writer while Reviewer remains resetting.
        drop(writer_guard);
        assert!(!SlotResetGuard::is_resetting(
            &resetting,
            AcpRoleSlot::Writer
        ));
        assert!(SlotResetGuard::is_resetting(
            &resetting,
            AcpRoleSlot::Reviewer
        ));

        // Intentionally poison the mutex while Reviewer is still held; drop & re-acquire MUST recover.
        let poison_clone = Arc::clone(&resetting);
        let _ = std::thread::spawn(move || {
            let _held = poison_clone.lock().unwrap();
            panic!("intentional poison to test poison-safe SlotResetGuard");
        })
        .join();
        assert!(resetting.is_poisoned());
        assert!(SlotResetGuard::is_resetting(
            &resetting,
            AcpRoleSlot::Reviewer
        ));

        drop(reviewer_guard);
        assert!(!SlotResetGuard::is_resetting(
            &resetting,
            AcpRoleSlot::Reviewer
        ));

        // Re-acquiring Reviewer after poisoned drop MUST succeed and release cleanly on drop.
        let reacquired = SlotResetGuard::try_acquire(Arc::clone(&resetting), AcpRoleSlot::Reviewer)
            .expect("re-acquire after poison-safe drop must succeed");
        assert!(SlotResetGuard::is_resetting(
            &resetting,
            AcpRoleSlot::Reviewer
        ));
        drop(reacquired);
        assert!(!SlotResetGuard::is_resetting(
            &resetting,
            AcpRoleSlot::Reviewer
        ));
    }

    struct MockMcpAttachmentSource {
        state: std::sync::Mutex<Option<(u16, String, LocalMcpBinding)>>,
        on_query_fingerprint: Option<Box<dyn Fn() + Send + Sync>>,
    }

    impl MockMcpAttachmentSource {
        fn with_running(port: u16, token: &str, binding: LocalMcpBinding) -> Self {
            Self {
                state: std::sync::Mutex::new(Some((port, token.to_string(), binding))),
                on_query_fingerprint: None,
            }
        }

        fn set(&self, next: Option<(u16, String, LocalMcpBinding)>) {
            *self.state.lock().unwrap() = next;
        }
    }

    impl McpAttachmentSource for MockMcpAttachmentSource {
        fn running_binding_fingerprint<'a>(
            &'a self,
        ) -> Pin<Box<dyn Future<Output = Option<LocalMcpBinding>> + Send + 'a>> {
            Box::pin(async move {
                if let Some(cb) = &self.on_query_fingerprint {
                    cb();
                }
                self.state
                    .lock()
                    .unwrap()
                    .as_ref()
                    .map(|(_, _, b)| b.clone())
            })
        }

        fn running_connection_info_with_binding<'a>(&'a self) -> RunningConnectionFuture<'a> {
            Box::pin(async move { self.state.lock().unwrap().clone() })
        }
    }

    async fn install_test_slot_connection(
        state: &AntigravityAcpState,
        slot: AcpRoleSlot,
        session_id: &str,
        cwd: &str,
        supports_load_session: Option<bool>,
        attached_binding: Option<LocalMcpBinding>,
        events: Arc<std::sync::Mutex<Vec<Value>>>,
    ) -> (
        tokio::io::DuplexStream,
        tokio::io::DuplexStream,
        tokio::task::JoinHandle<()>,
    ) {
        let container = state.slot_container(slot);
        let my_epoch = container.bump_epoch();
        let (stdin_tx, stdin_rx) = tokio::io::duplex(8192);
        let (stdout_tx, stdout_rx) = tokio::io::duplex(8192);
        let stdin_writer: AcpStdinWriter = Arc::new(Mutex::new(Box::new(stdin_tx)));
        let pending_rpc: PendingRpcMap = Arc::new(Mutex::new(HashMap::new()));
        let pending_permissions: PendingPermissionMap = Arc::new(Mutex::new(HashMap::new()));

        let mut slots = HashMap::new();
        slots.insert(
            slot,
            AcpSlotSession {
                slot,
                session_id: session_id.to_string(),
                cwd: cwd.to_string(),
                config_options: Vec::new(),
                attached_local_mcp: attached_binding.is_some(),
                local_mcp_scope: attached_binding
                    .as_ref()
                    .map(|b| b.scope.as_str().to_string()),
                effective_mcp_scope: attached_binding
                    .as_ref()
                    .map(|b| slot.effective_scope(b.scope).as_str().to_string()),
                local_mcp_profile: Some(slot.default_profile().as_str().to_string()),
                attached_mcp_binding: attached_binding,
                parent_code_repo_warning: None,
                in_flight_prompt: Arc::new(AtomicBool::new(false)),
            },
        );

        let conn = ActiveAcpConnection {
            epoch: my_epoch,
            child: None,
            stdin: Arc::clone(&stdin_writer),
            next_id: AtomicU64::new(10),
            pending_rpc: Arc::clone(&pending_rpc),
            pending_permissions: Arc::clone(&pending_permissions),
            binary_path: "agy".to_string(),
            agent_name: Some("Antigravity ACP".to_string()),
            agent_version: Some("1.6.0".to_string()),
            protocol_version: Some(1),
            auth_methods: Vec::new(),
            slots,
            active_slot: slot,
            resetting_slots: Arc::new(std::sync::Mutex::new(HashSet::new())),
            connect_cwd: Some(cwd.to_string()),
            connect_parent_code_repo_warning: None,
            http_mcp_enabled: true,
            supports_http_mcp: Some(true),
            supports_load_session,
            stderr_ring: Arc::new(Mutex::new(VecDeque::new())),
        };
        *container.conn.lock().await = Some(conn);

        let sink = ProductionDemuxSink {
            my_slot: slot,
            my_epoch,
            conn_epoch: Arc::clone(&container.conn_epoch),
            pending_rpc,
            pending_permissions,
            stdin: stdin_writer,
            conn: Arc::clone(&container.conn),
            exit_guard: Arc::clone(&container.exit_guard),
            runtime: Arc::clone(&container.runtime),
            event_target: AcpEventTarget::TestSink(events),
        };
        let task = tokio::spawn(async move {
            run_stdout_demux_loop(BufReader::new(stdout_rx), sink, MAX_ACP_STDOUT_LINE_BYTES).await;
        });
        (stdin_rx, stdout_tx, task)
    }

    #[tokio::test]
    async fn architect_crash_has_zero_cascade_on_writer_and_reviewer_slots() {
        let state = AntigravityAcpState::default();
        let events = Arc::new(std::sync::Mutex::new(Vec::new()));

        let (writer_in, _writer_out, writer_task) = install_test_slot_connection(
            &state,
            AcpRoleSlot::Writer,
            "sess-writer-1",
            "/novel",
            Some(true),
            None,
            Arc::clone(&events),
        )
        .await;
        let (arch_in, arch_out, arch_task) = install_test_slot_connection(
            &state,
            AcpRoleSlot::Architect,
            "sess-arch-1",
            "/novel",
            Some(true),
            None,
            Arc::clone(&events),
        )
        .await;
        let (rev_in, _rev_out, rev_task) = install_test_slot_connection(
            &state,
            AcpRoleSlot::Reviewer,
            "sess-rev-1",
            "/novel",
            Some(true),
            None,
            Arc::clone(&events),
        )
        .await;

        let writer_ep = state.slot_container(AcpRoleSlot::Writer).current_epoch();
        let rev_ep = state.slot_container(AcpRoleSlot::Reviewer).current_epoch();

        // Install an in-flight RPC waiter and pending permission on ALL THREE slots.
        let (tx_w, mut rx_w) = oneshot::channel();
        let (tx_a, rx_a) = oneshot::channel();
        let (tx_r, mut rx_r) = oneshot::channel();
        {
            let wc = state.slot_container(AcpRoleSlot::Writer).conn.lock().await;
            let conn = wc.as_ref().unwrap();
            conn.pending_rpc.lock().await.insert("1".to_string(), tx_w);
            conn.pending_permissions.lock().await.insert(
                "perm-w".to_string(),
                PendingPermissionEntry {
                    rpc_id: json!(11),
                    info: parse_permission_request(
                        "perm-w".to_string(),
                        &json!({ "sessionId": "sess-writer-1", "title": "Write" }),
                    ),
                },
            );
        }
        {
            let ac = state
                .slot_container(AcpRoleSlot::Architect)
                .conn
                .lock()
                .await;
            let conn = ac.as_ref().unwrap();
            conn.pending_rpc.lock().await.insert("2".to_string(), tx_a);
            conn.pending_permissions.lock().await.insert(
                "perm-a".to_string(),
                PendingPermissionEntry {
                    rpc_id: json!(22),
                    info: parse_permission_request(
                        "perm-a".to_string(),
                        &json!({ "sessionId": "sess-arch-1", "title": "Architect" }),
                    ),
                },
            );
        }
        {
            let rc = state
                .slot_container(AcpRoleSlot::Reviewer)
                .conn
                .lock()
                .await;
            let conn = rc.as_ref().unwrap();
            conn.pending_rpc.lock().await.insert("3".to_string(), tx_r);
            conn.pending_permissions.lock().await.insert(
                "perm-r".to_string(),
                PendingPermissionEntry {
                    rpc_id: json!(33),
                    info: parse_permission_request(
                        "perm-r".to_string(),
                        &json!({ "sessionId": "sess-rev-1", "title": "Review" }),
                    ),
                },
            );
        }

        // Crash ONLY Architect by closing its stdout stream!
        drop(arch_out);
        arch_task.await.unwrap();

        // Architect's RPC failed, Architect's conn is cleared, resumable metadata preserved, event emitted.
        let arch_rpc_res = rx_a.await.unwrap();
        assert_eq!(arch_rpc_res.unwrap_err().code, -32098);
        assert!(state
            .slot_container(AcpRoleSlot::Architect)
            .conn
            .lock()
            .await
            .is_none());
        let resumable = state
            .slot_container(AcpRoleSlot::Architect)
            .runtime
            .get_resumable()
            .expect("architect crash must preserve resumable metadata");
        assert_eq!(resumable.session_id, "sess-arch-1");
        assert_eq!(resumable.slot, "architect");

        let emitted = events.lock().unwrap().clone();
        assert_eq!(emitted.len(), 1);
        assert_eq!(emitted[0]["kind"], json!("disconnected"));
        assert_eq!(emitted[0]["slot"], json!("architect"));
        assert_eq!(emitted[0]["reason"], json!("eof"));
        assert_eq!(emitted[0]["resumableSessionId"], json!("sess-arch-1"));

        // Writer and Reviewer remain 100% live and unperturbed!
        assert_eq!(
            state.slot_container(AcpRoleSlot::Writer).current_epoch(),
            writer_ep
        );
        assert_eq!(
            state.slot_container(AcpRoleSlot::Reviewer).current_epoch(),
            rev_ep
        );
        assert!(
            rx_w.try_recv().is_err(),
            "writer RPC waiter must stay pending"
        );
        assert!(
            rx_r.try_recv().is_err(),
            "reviewer RPC waiter must stay pending"
        );
        {
            let wc = state.slot_container(AcpRoleSlot::Writer).conn.lock().await;
            let w_conn = wc.as_ref().expect("writer must stay connected");
            assert!(w_conn
                .pending_permissions
                .lock()
                .await
                .contains_key("perm-w"));
        }
        {
            let rc = state
                .slot_container(AcpRoleSlot::Reviewer)
                .conn
                .lock()
                .await;
            let r_conn = rc.as_ref().expect("reviewer must stay connected");
            assert!(r_conn
                .pending_permissions
                .lock()
                .await
                .contains_key("perm-r"));
        }

        let snap = status_snapshot_from_state(&state, None).await;
        assert!(snap.connected);
        assert!(snap.slots.contains_key("writer"));
        assert!(snap.slots.contains_key("reviewer"));
        assert!(!snap.slots.contains_key("architect"));
        assert_eq!(snap.resumable_slots["architect"].session_id, "sess-arch-1");

        // Clean shutdown
        drop(arch_in);
        state.stop_sync();
        drop(writer_in);
        drop(rev_in);
        writer_task.abort();
        rev_task.abort();
    }

    #[tokio::test]
    async fn stale_epoch_demux_exit_never_evicts_newer_slot_connection() {
        let state = AntigravityAcpState::default();
        let events = Arc::new(std::sync::Mutex::new(Vec::new()));
        let container = state.slot_container(AcpRoleSlot::Writer);

        let (_rx1, tx1, task1) = install_test_slot_connection(
            &state,
            AcpRoleSlot::Writer,
            "sess-old",
            "/novel",
            Some(true),
            None,
            Arc::clone(&events),
        )
        .await;
        // Reconnect Writer immediately -> bumps epoch to 2 and replaces container.conn!
        let (rx2, _tx2, task2) = install_test_slot_connection(
            &state,
            AcpRoleSlot::Writer,
            "sess-new",
            "/novel",
            Some(true),
            None,
            Arc::clone(&events),
        )
        .await;
        let new_epoch = container.current_epoch();

        // Stale epoch-1 stdout hits EOF.
        drop(tx1);
        task1.await.unwrap();

        // Epoch-2 connection and runtime MUST NOT be evicted, and NO disconnected event emitted.
        assert_eq!(container.current_epoch(), new_epoch);
        let guard = container.conn.lock().await;
        assert_eq!(
            guard
                .as_ref()
                .map(|c| c.slots[&AcpRoleSlot::Writer].session_id.as_str()),
            Some("sess-new")
        );
        assert!(events.lock().unwrap().is_empty());

        drop(guard);
        state.stop_sync();
        drop(rx2);
        task2.abort();
    }

    #[tokio::test]
    async fn explicit_slot_disconnect_leaves_other_slots_connected() {
        let state = AntigravityAcpState::default();
        let events = Arc::new(std::sync::Mutex::new(Vec::new()));

        let (_in_w, _out_w, task_w) = install_test_slot_connection(
            &state,
            AcpRoleSlot::Writer,
            "sess-w",
            "/novel",
            Some(true),
            None,
            Arc::clone(&events),
        )
        .await;
        let (_in_r, _out_r, task_r) = install_test_slot_connection(
            &state,
            AcpRoleSlot::Reviewer,
            "sess-r",
            "/novel",
            Some(true),
            None,
            Arc::clone(&events),
        )
        .await;

        let target = AcpEventTarget::TestSink(Arc::clone(&events));
        disconnect_inner(&state, Some(AcpRoleSlot::Reviewer), Some(&target)).await;

        assert!(state
            .slot_container(AcpRoleSlot::Reviewer)
            .conn
            .lock()
            .await
            .is_none());
        assert!(state
            .slot_container(AcpRoleSlot::Writer)
            .conn
            .lock()
            .await
            .is_some());
        let emitted = events.lock().unwrap().clone();
        assert_eq!(emitted.len(), 1);
        assert_eq!(emitted[0]["kind"], json!("disconnected"));
        assert_eq!(emitted[0]["slot"], json!("reviewer"));
        assert_eq!(emitted[0]["reason"], json!("closed"));

        state.stop_sync();
        task_w.abort();
        task_r.abort();
    }

    #[tokio::test]
    async fn load_session_requires_capability_enforces_profile_lock_and_sends_session_load_rpc() {
        let state = AntigravityAcpState::default();
        let events = Arc::new(std::sync::Mutex::new(Vec::new()));
        let event_target = AcpEventTarget::TestSink(Arc::clone(&events));

        let temp_dir = std::env::temp_dir().join(format!(
            "qmai-acp-load-test-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&temp_dir).unwrap();
        let cwd_str = temp_dir.to_string_lossy().to_string();

        let binding = LocalMcpBinding {
            port: 7400,
            scope: SessionScope::Project,
            token_fingerprint: "fp-1".to_string(),
            generation: 1,
        };
        let mcp = MockMcpAttachmentSource::with_running(7400, "secret-token-1", binding);

        // 1. Unsupported capability must fail closed cleanly before sending RPC.
        let (mut in_r, _out_r, task_r) = install_test_slot_connection(
            &state,
            AcpRoleSlot::Reviewer,
            "sess-old-r",
            &cwd_str,
            Some(false),
            None,
            Arc::clone(&events),
        )
        .await;
        let unsupported_err = load_session_on_container(
            &state,
            state.slot_container(AcpRoleSlot::Reviewer),
            &mcp,
            &event_target,
            "sess-resume-1".to_string(),
            cwd_str.clone(),
            Some(true),
            Some("reviewer".to_string()),
        )
        .await
        .expect_err("unsupported loadSession must fail closed");
        assert!(unsupported_err.contains("loadSession"));
        assert!(
            tokio::time::timeout(
                Duration::from_millis(20),
                tokio::io::AsyncReadExt::read(&mut in_r, &mut [0u8; 8])
            )
            .await
            .is_err(),
            "no RPC may be written when loadSession capability is absent"
        );
        task_r.abort();

        // 2. Hard-locked Reviewer profile rejects writer-sub before sending RPC.
        let (_in_r2, _out_r2, task_r2) = install_test_slot_connection(
            &state,
            AcpRoleSlot::Reviewer,
            "sess-old-r2",
            &cwd_str,
            Some(true),
            None,
            Arc::clone(&events),
        )
        .await;
        let lock_err = load_session_on_container(
            &state,
            state.slot_container(AcpRoleSlot::Reviewer),
            &mcp,
            &event_target,
            "sess-resume-2".to_string(),
            cwd_str.clone(),
            Some(true),
            Some("writer-sub".to_string()),
        )
        .await
        .expect_err("reviewer profile lock must fail closed");
        assert!(lock_err.contains("hard-locked"));
        task_r2.abort();

        // 3. Valid Architect resume sends exact `session/load` JSON-RPC frame and updates state.
        state
            .slot_container(AcpRoleSlot::Architect)
            .runtime
            .set_resumable(ResumableSlotMetadata {
                slot: "architect".to_string(),
                session_id: "sess-arch-resume".to_string(),
                cwd: cwd_str.clone(),
                attach_local_mcp: true,
                mcp_profile: Some("architect".to_string()),
            });
        let (in_a, mut out_a, task_a) = install_test_slot_connection(
            &state,
            AcpRoleSlot::Architect,
            "sess-arch-prev",
            &cwd_str,
            Some(true),
            None,
            Arc::clone(&events),
        )
        .await;
        let responder = tokio::spawn(async move {
            let mut reader = BufReader::new(in_a);
            let mut line = String::new();
            let mut handled = false;
            while reader.read_line(&mut line).await.unwrap_or(0) > 0 {
                let req: Value = serde_json::from_str(&line).unwrap();
                assert_eq!(req["method"], json!("session/load"));
                assert_eq!(req["params"]["sessionId"], json!("sess-arch-resume"));
                assert_eq!(req["params"]["cwd"], json!(cwd_str));
                let mcp_url = req["params"]["mcpServers"][0]["url"].as_str().unwrap();
                assert!(mcp_url.contains("profile=architect"));
                let resp = format!(
                    "{}\n",
                    json!({
                        "jsonrpc": "2.0",
                        "id": req["id"],
                        "result": {
                            "configOptions": [{ "id": "model", "currentValue": "gemini-3-pro", "options": [] }]
                        }
                    })
                );
                out_a.write_all(resp.as_bytes()).await.unwrap();
                out_a.flush().await.unwrap();
                handled = true;
                line.clear();
            }
            assert!(
                handled,
                "responder must observe session/load RPC before shutdown"
            );
        });

        let res = load_session_on_container(
            &state,
            state.slot_container(AcpRoleSlot::Architect),
            &mcp,
            &event_target,
            "sess-arch-resume".to_string(),
            temp_dir.to_string_lossy().to_string(),
            Some(true),
            Some("architect".to_string()),
        )
        .await
        .expect("session/load must succeed");

        assert_eq!(res.slot, "architect");
        assert_eq!(res.session_id, "sess-arch-resume");
        assert!(res.attached_local_mcp);
        assert!(state
            .slot_container(AcpRoleSlot::Architect)
            .runtime
            .get_resumable()
            .is_none());

        state.stop_sync();
        task_a.abort();
        let _ = task_a.await;
        responder.await.unwrap();
        let _ = std::fs::remove_dir_all(&temp_dir);
    }

    #[tokio::test]
    async fn prompt_preflight_refreshes_stale_mcp_once_enforces_cooldown_and_fails_closed() {
        let state = AntigravityAcpState::default();
        let events = Arc::new(std::sync::Mutex::new(Vec::new()));
        let event_target = AcpEventTarget::TestSink(Arc::clone(&events));

        let binding_v1 = LocalMcpBinding {
            port: 7401,
            scope: SessionScope::Project,
            token_fingerprint: "fp-v1".to_string(),
            generation: 1,
        };
        let binding_v2 = LocalMcpBinding {
            port: 7401,
            scope: SessionScope::Project,
            token_fingerprint: "fp-v2".to_string(),
            generation: 2,
        };
        let binding_v3 = LocalMcpBinding {
            port: 7401,
            scope: SessionScope::Project,
            token_fingerprint: "fp-v3".to_string(),
            generation: 3,
        };
        let mcp = Arc::new(MockMcpAttachmentSource::with_running(
            7401,
            "token-v2",
            binding_v2.clone(),
        ));

        let (in_w, mut out_w, task_w) = install_test_slot_connection(
            &state,
            AcpRoleSlot::Writer,
            "sess-preflight",
            "/novel",
            Some(true),
            Some(binding_v1),
            Arc::clone(&events),
        )
        .await;

        let seen_methods = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let seen_methods_task = Arc::clone(&seen_methods);
        let responder = tokio::spawn(async move {
            let mut reader = BufReader::new(in_w);
            let mut line = String::new();
            while reader.read_line(&mut line).await.unwrap_or(0) > 0 {
                let req: Value = serde_json::from_str(&line).unwrap();
                let method = req["method"].as_str().unwrap().to_string();
                seen_methods_task.lock().unwrap().push(method.clone());
                let result = if method == "session/load" {
                    assert!(req["params"]["mcpServers"][0]["headers"][0]["value"]
                        .as_str()
                        .unwrap()
                        .contains("token-v2"));
                    json!({})
                } else if method == "session/prompt" {
                    json!({ "stopReason": "end_turn" })
                } else {
                    json!({})
                };
                let resp = format!(
                    "{}\n",
                    json!({
                        "jsonrpc": "2.0",
                        "id": req["id"],
                        "result": result,
                    })
                );
                out_w.write_all(resp.as_bytes()).await.unwrap();
                out_w.flush().await.unwrap();
                line.clear();
            }
        });

        // Default `slot: None` locates Writer cleanly, detects staleness (v1 != v2), calls `session/load`, re-verifies, then calls `session/prompt`.
        let (resolved_slot, container) =
            find_container_for_session_or_slot(&state, "sess-preflight", None)
                .await
                .unwrap();
        assert_eq!(resolved_slot, AcpRoleSlot::Writer);

        let ok_res = prompt_on_container(
            &state,
            container,
            mcp.as_ref(),
            &event_target,
            "sess-preflight".to_string(),
            "Continue ch04".to_string(),
            None,
            None,
        )
        .await
        .expect("preflight refresh must allow subsequent prompt");
        assert_eq!(ok_res.stop_reason.as_deref(), Some("end_turn"));
        assert_eq!(
            *seen_methods.lock().unwrap(),
            vec!["session/load".to_string(), "session/prompt".to_string()]
        );

        // Rotate binding again immediately (within 10s RefreshCooldown) -> MUST fail closed with ZERO new RPCs!
        mcp.set(Some((7401, "token-v3".to_string(), binding_v3)));
        let cd_err = prompt_on_container(
            &state,
            container,
            mcp.as_ref(),
            &event_target,
            "sess-preflight".to_string(),
            "Retry immediately".to_string(),
            None,
            None,
        )
        .await
        .expect_err("cooldown must block immediate repeat refresh");
        assert!(cd_err.contains("cooldown"));
        assert_eq!(
            *seen_methods.lock().unwrap(),
            vec!["session/load".to_string(), "session/prompt".to_string()],
            "no RPC may be sent when RefreshCooldown blocks"
        );

        // Clear cooldown, stop MCP server -> MUST fail closed with ZERO RPCs!
        state.pool.refresh_cooldown.clear(AcpRoleSlot::Writer);
        mcp.set(None);
        let stopped_err = prompt_on_container(
            &state,
            container,
            mcp.as_ref(),
            &event_target,
            "sess-preflight".to_string(),
            "After MCP stopped".to_string(),
            None,
            None,
        )
        .await
        .expect_err("stopped MCP server must fail closed");
        assert!(stopped_err.contains("stopped"));
        assert_eq!(
            *seen_methods.lock().unwrap(),
            vec!["session/load".to_string(), "session/prompt".to_string()]
        );

        let emitted = events.lock().unwrap().clone();
        assert_eq!(emitted.len(), 2);
        assert_eq!(emitted[0]["kind"], json!("local_mcp_stale"));
        assert_eq!(emitted[0]["slot"], json!("writer"));
        assert_eq!(emitted[1]["kind"], json!("local_mcp_stale"));
        assert_eq!(emitted[1]["reason"], json!("mcp_server_stopped"));

        state.stop_sync();
        task_w.abort();
        responder.abort();
    }

    #[tokio::test]
    async fn prompt_preflight_aborts_if_binding_rotates_again_during_session_load() {
        struct RotatingRecheckMcp {
            calls: std::sync::atomic::AtomicUsize,
        }
        impl McpAttachmentSource for RotatingRecheckMcp {
            fn running_binding_fingerprint<'a>(
                &'a self,
            ) -> Pin<Box<dyn Future<Output = Option<LocalMcpBinding>> + Send + 'a>> {
                Box::pin(async move {
                    let n = self.calls.fetch_add(1, Ordering::AcqRel);
                    let gen_num = if n == 0 { 2 } else { 3 };
                    Some(LocalMcpBinding {
                        port: 7402,
                        scope: SessionScope::Project,
                        token_fingerprint: format!("fp-v{gen_num}"),
                        generation: gen_num,
                    })
                })
            }

            fn running_connection_info_with_binding<'a>(&'a self) -> RunningConnectionFuture<'a> {
                Box::pin(async move {
                    Some((
                        7402,
                        "token-v2".to_string(),
                        LocalMcpBinding {
                            port: 7402,
                            scope: SessionScope::Project,
                            token_fingerprint: "fp-v2".to_string(),
                            generation: 2,
                        },
                    ))
                })
            }
        }

        let state = AntigravityAcpState::default();
        let events = Arc::new(std::sync::Mutex::new(Vec::new()));
        let event_target = AcpEventTarget::TestSink(Arc::clone(&events));
        let mcp = RotatingRecheckMcp {
            calls: std::sync::atomic::AtomicUsize::new(0),
        };
        let binding_v1 = LocalMcpBinding {
            port: 7402,
            scope: SessionScope::Project,
            token_fingerprint: "fp-v1".to_string(),
            generation: 1,
        };
        let (in_w, mut out_w, task_w) = install_test_slot_connection(
            &state,
            AcpRoleSlot::Writer,
            "sess-recheck",
            "/novel",
            Some(true),
            Some(binding_v1),
            Arc::clone(&events),
        )
        .await;

        let seen_methods = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let seen_methods_task = Arc::clone(&seen_methods);
        let responder = tokio::spawn(async move {
            let mut reader = BufReader::new(in_w);
            let mut line = String::new();
            while reader.read_line(&mut line).await.unwrap_or(0) > 0 {
                let req: Value = serde_json::from_str(&line).unwrap();
                seen_methods_task
                    .lock()
                    .unwrap()
                    .push(req["method"].as_str().unwrap().to_string());
                let resp = format!(
                    "{}\n",
                    json!({ "jsonrpc": "2.0", "id": req["id"], "result": {} })
                );
                out_w.write_all(resp.as_bytes()).await.unwrap();
                out_w.flush().await.unwrap();
                line.clear();
            }
        });

        let err = prompt_on_container(
            &state,
            state.slot_container(AcpRoleSlot::Writer),
            &mcp,
            &event_target,
            "sess-recheck".to_string(),
            "Send despite drift".to_string(),
            None,
            None,
        )
        .await
        .expect_err("recheck drift after session/load must abort before session/prompt");
        assert!(err.contains("remained stale"));
        assert_eq!(
            *seen_methods.lock().unwrap(),
            vec!["session/load".to_string()]
        );
        let emitted = events.lock().unwrap().clone();
        assert_eq!(emitted.len(), 1);
        assert_eq!(emitted[0]["kind"], json!("local_mcp_stale"));

        state.stop_sync();
        task_w.abort();
        responder.abort();
    }
}
