// MIT License - Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

//! Rust 真实 `serde_json::to_value` 序列化键 ↔ `src/lib/tauri-ipc-contracts.generated.ts` 契约对账单测。
//!
//! 防止 `#[serde(flatten)]`、`#[serde(rename_all)]`、`#[serde(skip_serializing_if)]` 等属性
//! 导致 Rust 实际线协议 JSON 键与前端生成类型（或手写 wrapper）静默脱节。

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

use serde::Serialize;

use crate::mcp_server::antigravity_config::AntigravityMcpConfigInspection;
use crate::mcp_server::auth_diagnostics::{
    McpAuthDiagnosticEvent, McpAuthDiagnosticsSnapshot, McpClearBackoffResult,
};
use crate::mcp_server::autostart_prefs::McpAutostartConfigDto;
use crate::mcp_server::commands::McpTokenRotateResult;
use crate::mcp_server::handle::{AntigravityMcpConfigWriteResult, McpServerStatus, McpTokenStatus};
use crate::mcp_server::project_mcp_config::{
    ProjectAntigravityMcpConfigWriteResult, ProjectClientMcpConfigWriteResult,
};
use crate::mcp_server::session::{
    SessionInfo, SessionScope, ToolExposureMode, ToolNamingStyle, ToolProfile,
};

#[derive(Debug, Default)]
struct TsInterfaceSpec {
    extends: Vec<String>,
    own_fields: BTreeMap<String, bool>, // field_name -> is_optional
}

fn parse_generated_ts_interfaces(ts_source: &str) -> BTreeMap<String, TsInterfaceSpec> {
    let mut map = BTreeMap::new();
    let lines: Vec<&str> = ts_source.lines().collect();
    let mut i = 0usize;
    while i < lines.len() {
        let trimmed = lines[i].trim();
        if let Some(rest) = trimmed.strip_prefix("export interface ") {
            if let Some(brace_pos) = rest.find('{') {
                let header = rest[..brace_pos].trim();
                let (name, extends) = if let Some((lhs, rhs)) = header.split_once(" extends ") {
                    let parents = rhs
                        .split(',')
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty())
                        .collect();
                    (lhs.trim().to_string(), parents)
                } else {
                    (header.to_string(), Vec::new())
                };
                let mut own_fields = BTreeMap::new();
                i += 1;
                while i < lines.len() {
                    let body_line = lines[i].trim();
                    if body_line == "}" {
                        break;
                    }
                    if let Some((raw_key, _raw_ty)) = body_line.split_once(':') {
                        let key_part = raw_key.trim();
                        let (key_no_opt, optional) = match key_part.strip_suffix('?') {
                            Some(k) => (k.trim(), true),
                            None => (key_part, false),
                        };
                        let clean_key = key_no_opt.trim_matches('"').trim_matches('\'');
                        if !clean_key.is_empty() {
                            own_fields.insert(clean_key.to_string(), optional);
                        }
                    }
                    i += 1;
                }
                map.insert(
                    name,
                    TsInterfaceSpec {
                        extends,
                        own_fields,
                    },
                );
            }
        }
        i += 1;
    }
    map
}

fn resolve_effective_fields(
    interfaces: &BTreeMap<String, TsInterfaceSpec>,
    name: &str,
    visited: &mut BTreeSet<String>,
) -> BTreeMap<String, bool> {
    if !visited.insert(name.to_string()) {
        return BTreeMap::new();
    }
    let Some(spec) = interfaces.get(name) else {
        panic!("TS interface `{name}` not found in tauri-ipc-contracts.generated.ts");
    };
    let mut out = BTreeMap::new();
    for parent in &spec.extends {
        for (k, opt) in resolve_effective_fields(interfaces, parent, visited) {
            out.insert(k, opt);
        }
    }
    for (k, opt) in &spec.own_fields {
        out.insert(k.clone(), *opt);
    }
    out
}

fn assert_wire_parity<T: Serialize>(
    interfaces: &BTreeMap<String, TsInterfaceSpec>,
    ts_name: &str,
    value: &T,
    label: &str,
) {
    let json_val =
        serde_json::to_value(value).unwrap_or_else(|e| panic!("failed to serialize {label}: {e}"));
    let obj = json_val
        .as_object()
        .unwrap_or_else(|| panic!("{label} did not serialize to a JSON object: {json_val}"));
    let wire_keys: BTreeSet<String> = obj.keys().cloned().collect();
    let ts_fields = resolve_effective_fields(interfaces, ts_name, &mut BTreeSet::new());

    // 1. Rust 真实输出的每一个顶层 JSON 键都必须在 TS 契约里声明
    let undocumented: Vec<&String> = wire_keys
        .iter()
        .filter(|k| !ts_fields.contains_key(*k))
        .collect();
    assert!(
        undocumented.is_empty(),
        "[{label} -> {ts_name}] Rust emitted undeclared JSON keys: {undocumented:?} (wire={wire_keys:?}, ts={:?})",
        ts_fields.keys().collect::<Vec<_>>()
    );

    // 2. TS 契约中的每一个必填键都必须真实出现在 Rust 序列化输出中
    let missing_required: Vec<&String> = ts_fields
        .iter()
        .filter(|(_, is_opt)| !**is_opt)
        .map(|(k, _)| k)
        .filter(|k| !wire_keys.contains(*k))
        .collect();
    assert!(
        missing_required.is_empty(),
        "[{label} -> {ts_name}] TS requires keys missing from Rust JSON wire output: {missing_required:?} (wire={wire_keys:?})"
    );
}

fn sample_token_status(with_profiles: bool) -> McpTokenStatus {
    let profiles = if with_profiles {
        let mut map = BTreeMap::new();
        map.insert(
            "writer-sub".to_string(),
            McpTokenStatus {
                configured: true,
                prefix: "nbw_".to_string(),
                masked_preview: "nbw_****1234".to_string(),
                fingerprint: "abcd1234".to_string(),
                length: 48,
                profiles: None,
            },
        );
        Some(map)
    } else {
        None
    };
    McpTokenStatus {
        configured: true,
        prefix: "nbw_".to_string(),
        masked_preview: "nbw_****1234".to_string(),
        fingerprint: "abcd1234".to_string(),
        length: 48,
        profiles,
    }
}

fn sample_antigravity_write_result() -> AntigravityMcpConfigWriteResult {
    AntigravityMcpConfigWriteResult {
        config_path: "/tmp/mcp_config.json".to_string(),
        server_name: "niko-buddy-writer".to_string(),
        endpoint: "http://127.0.0.1:45871/mcp".to_string(),
        profile: "dual-writer-reviewer".to_string(),
        token_status: sample_token_status(false),
    }
}

#[test]
fn mcp_dtos_real_serde_json_keys_match_generated_ts_contracts() {
    let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
    let generated_ts_path = manifest_dir.join("../src/lib/tauri-ipc-contracts.generated.ts");
    let ts_source = std::fs::read_to_string(&generated_ts_path).unwrap_or_else(|e| {
        panic!(
            "failed to read generated TS contracts at {}: {e}",
            generated_ts_path.display()
        )
    });
    let interfaces = parse_generated_ts_interfaces(&ts_source);

    // 1. #[serde(flatten)] DTO: ProjectAntigravityMcpConfigWriteResult
    let project_write = ProjectAntigravityMcpConfigWriteResult {
        config: sample_antigravity_write_result(),
        project_path: "/tmp/book".to_string(),
        gitignore_path: "/tmp/book/.gitignore".to_string(),
        gitignore_updated: true,
        registered: true,
    };
    assert_wire_parity(
        &interfaces,
        "ProjectAntigravityMcpConfigWriteResult",
        &project_write,
        "ProjectAntigravityMcpConfigWriteResult",
    );
    let project_json = serde_json::to_value(&project_write).expect("serialize project_write");
    assert!(
        project_json.get("config").is_none(),
        "#[serde(flatten)] must not emit nested `config` key"
    );
    assert_eq!(project_json["profile"], "dual-writer-reviewer");

    // 2. #[serde(flatten)] DTO: McpTokenRotateResult (None & Some optional warning)
    let rotate_minimal = McpTokenRotateResult {
        token_status: sample_token_status(false),
        ide_config_synced: true,
        ide_sync_warning: None,
        grace_window_seconds: 60,
        synced_project_paths: vec![],
    };
    assert_wire_parity(
        &interfaces,
        "McpTokenRotateResult",
        &rotate_minimal,
        "McpTokenRotateResult(minimal)",
    );
    let rotate_full = McpTokenRotateResult {
        token_status: sample_token_status(true),
        ide_config_synced: false,
        ide_sync_warning: Some("warn".to_string()),
        grace_window_seconds: 60,
        synced_project_paths: vec!["/tmp/book".to_string()],
    };
    assert_wire_parity(
        &interfaces,
        "McpTokenRotateResult",
        &rotate_full,
        "McpTokenRotateResult(full)",
    );
    let rotate_json = serde_json::to_value(&rotate_minimal).expect("serialize rotate_minimal");
    assert!(
        rotate_json.get("tokenStatus").is_none() && rotate_json.get("token_status").is_none(),
        "#[serde(flatten)] must not emit nested `tokenStatus` key"
    );

    // 3. 其余核心外部控制 DTO 全量对账
    assert_wire_parity(
        &interfaces,
        "AntigravityMcpConfigWriteResult",
        &sample_antigravity_write_result(),
        "AntigravityMcpConfigWriteResult",
    );
    assert_wire_parity(
        &interfaces,
        "AntigravityMcpConfigInspection",
        &AntigravityMcpConfigInspection {
            exists: true,
            config_path: "/tmp/mcp_config.json".to_string(),
            has_single_entry: false,
            has_writer_entry: true,
            has_reviewer_entry: true,
            is_dual_profile: true,
            compact: Some(true),
        },
        "AntigravityMcpConfigInspection(some)",
    );
    assert_wire_parity(
        &interfaces,
        "AntigravityMcpConfigInspection",
        &AntigravityMcpConfigInspection {
            exists: false,
            config_path: "/tmp/mcp_config.json".to_string(),
            has_single_entry: false,
            has_writer_entry: false,
            has_reviewer_entry: false,
            is_dual_profile: false,
            compact: None,
        },
        "AntigravityMcpConfigInspection(none)",
    );
    assert_wire_parity(
        &interfaces,
        "ProjectClientMcpConfigWriteResult",
        &ProjectClientMcpConfigWriteResult {
            client: "claude-code".to_string(),
            config_path: "/tmp/book/.mcp.json".to_string(),
            project_path: "/tmp/book".to_string(),
            server_name: "niko-buddy-writer".to_string(),
            endpoint: "http://127.0.0.1:45871/mcp".to_string(),
            profile: "dual-writer-reviewer".to_string(),
            gitignore_path: "/tmp/book/.gitignore".to_string(),
            gitignore_updated: true,
            token_status: sample_token_status(false),
        },
        "ProjectClientMcpConfigWriteResult",
    );

    let session_info = SessionInfo {
        id: "sess-1".to_string(),
        scope: SessionScope::Project,
        profile: ToolProfile::WriterSub,
        token_profile: ToolProfile::WriterSub,
        tool_naming: ToolNamingStyle::Dot,
        exposure_mode: ToolExposureMode::Compact,
        connected_at: 1000,
        last_call_at: 2000,
        calls: 3,
        full_granted: false,
        auto_granted: false,
        client_name: Some("agy".to_string()),
        client_version: Some("1.0.0".to_string()),
        bound_project_path: Some("/tmp/book".to_string()),
        project_generation: 1,
        verified_bound_key: None,
        frontend_project_alias: None,
    };
    assert_wire_parity(&interfaces, "SessionInfo", &session_info, "SessionInfo");

    assert_wire_parity(
        &interfaces,
        "McpServerStatus",
        &McpServerStatus {
            running: true,
            port: Some(45871),
            tool_count: 10,
            tools: vec!["ops.status_dashboard"],
            scope: SessionScope::Project,
            sessions: vec![session_info],
            endpoint: "http://127.0.0.1:45871/mcp".to_string(),
        },
        "McpServerStatus",
    );
    assert_wire_parity(
        &interfaces,
        "McpTokenStatus",
        &sample_token_status(true),
        "McpTokenStatus(with profiles)",
    );
    assert_wire_parity(
        &interfaces,
        "McpTokenStatus",
        &sample_token_status(false),
        "McpTokenStatus(no profiles)",
    );
    assert_wire_parity(
        &interfaces,
        "McpAutostartConfigDto",
        &McpAutostartConfigDto {
            enabled: true,
            scope: "project".to_string(),
            allowed_scopes: vec!["read".to_string(), "project".to_string()],
            warning: Some("sample".to_string()),
        },
        "McpAutostartConfigDto(with warning)",
    );
    assert_wire_parity(
        &interfaces,
        "McpAutostartConfigDto",
        &McpAutostartConfigDto::default(),
        "McpAutostartConfigDto(default)",
    );
    let event = McpAuthDiagnosticEvent {
        timestamp: "2026-12-31T00:00:00Z".to_string(),
        status: 401,
        outcome: "invalid_token".to_string(),
        bucket: "127.0.0.1".to_string(),
        token_fingerprint: "abcd1234".to_string(),
        user_agent: "test".to_string(),
        retry_after_secs: 0,
    };
    assert_wire_parity(
        &interfaces,
        "McpAuthDiagnosticEvent",
        &event,
        "McpAuthDiagnosticEvent",
    );
    assert_wire_parity(
        &interfaces,
        "McpAuthDiagnosticsSnapshot",
        &McpAuthDiagnosticsSnapshot {
            active_backoff_buckets: 0,
            max_retry_after_secs: 0,
            active_session_count: 1,
            last_rejected_reason: None,
            events: vec![event],
        },
        "McpAuthDiagnosticsSnapshot",
    );
    assert_wire_parity(
        &interfaces,
        "McpClearBackoffResult",
        &McpClearBackoffResult {
            cleared_buckets: 0,
            cleared_events: 0,
        },
        "McpClearBackoffResult",
    );
}
