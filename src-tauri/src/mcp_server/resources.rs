// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! 只读 MCP Resources（4 URI）与动态 Prompts（1 模板）协议处理器（Issue #178.3）。
//!
//! 严格安全不变量：
//! - 绝不新增顶层 `tools/list` 工具（MCP 54 顶层 / 28 特权门禁锁保持不变）；
//! - 全部 4 个 URI（`novel://project/status`、`novel://outline`、`novel://chapter/{n}`、`novel://canon/summary`）
//!   与 1 个动态 Prompt 模板（`novel_chapter_brief`）均严格只读、零写盘副作用；
//! - 仅接受精确白名单 `novel://` URI，拒绝任意路径穿越（`..`/`%2e`）、其他协议（`file://`/`http://`）与越界章号；
//! - 复用 `ToolContext::bridge_query` + `state_bridge_direct_read`（严格校验会话项目绑定、`trusted_workspaces`、`fs_scope` 与符号链接边界）；
//! - `notifications/resources/updated` 明确 DEFER，本模块不声明也不发送任何订阅/推送通知。

use std::sync::Arc;

use serde_json::{json, Value};

use super::protocol::{
    error_response, ok_response, INTERNAL_ERROR, INVALID_PARAMS, PERMISSION_DENIED,
};
use super::session::{SessionScope, ToolProfile};
use super::state_bridge::StateQuery;
use super::tools::ToolContext;
use super::ServerState;

pub const RESOURCE_URI_STATUS: &str = "novel://project/status";
pub const RESOURCE_URI_OUTLINE: &str = "novel://outline";
pub const RESOURCE_URI_CHAPTER_TEMPLATE: &str = "novel://chapter/{n}";
pub const RESOURCE_URI_CANON_SUMMARY: &str = "novel://canon/summary";
pub const PROMPT_NAME_CHAPTER_BRIEF: &str = "novel_chapter_brief";

/// MCP 规范定义的资源不存在错误码（JSON-RPC 服务端保留区）。
pub const RESOURCE_NOT_FOUND: i64 = -32002;

const MAX_CHAPTER_NUMBER: u64 = 100_000;
const CANON_SUMMARY_LIMIT: usize = 50;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum NovelResourceUri {
    ProjectStatus,
    Outline,
    Chapter(u64),
    CanonSummary,
}

/// 严格解析并校验只读 `novel://` 资源 URI（拒绝路径穿越、控制字符、查询串、非 `novel://` 协议与非法章号）。
pub(crate) fn parse_resource_uri(raw: &str) -> Result<NovelResourceUri, String> {
    if raw.is_empty() || raw != raw.trim() {
        return Err("resource uri must be a non-empty trimmed string".to_string());
    }
    if raw.chars().any(char::is_control) {
        return Err("resource uri contains forbidden control characters".to_string());
    }
    let lower = raw.to_ascii_lowercase();
    if raw.contains("..")
        || raw.contains('\\')
        || raw.contains('?')
        || raw.contains('#')
        || lower.contains("%2e")
        || lower.contains("%2f")
        || lower.contains("%5c")
    {
        return Err(format!("disallowed path or query syntax in uri: {raw}"));
    }
    if !raw.starts_with("novel://") {
        return Err(format!(
            "unsupported uri scheme (only novel:// is allowed): {raw}"
        ));
    }
    match raw {
        RESOURCE_URI_STATUS => Ok(NovelResourceUri::ProjectStatus),
        RESOURCE_URI_OUTLINE => Ok(NovelResourceUri::Outline),
        RESOURCE_URI_CANON_SUMMARY => Ok(NovelResourceUri::CanonSummary),
        _ => {
            if let Some(chapter_seg) = raw.strip_prefix("novel://chapter/") {
                if chapter_seg.is_empty() || !chapter_seg.bytes().all(|b| b.is_ascii_digit()) {
                    return Err(format!(
                        "invalid chapter uri `{raw}`: chapter number must be a positive integer (e.g. novel://chapter/1)"
                    ));
                }
                let num = chapter_seg
                    .parse::<u64>()
                    .map_err(|_| format!("chapter number overflow in uri: {raw}"))?;
                if !(1..=MAX_CHAPTER_NUMBER).contains(&num) {
                    return Err(format!(
                        "chapter number out of range (1..={MAX_CHAPTER_NUMBER}): {num}"
                    ));
                }
                Ok(NovelResourceUri::Chapter(num))
            } else {
                Err(format!(
                    "unknown or out-of-scope resource uri `{raw}` (allowed: {RESOURCE_URI_STATUS}, {RESOURCE_URI_OUTLINE}, {RESOURCE_URI_CHAPTER_TEMPLATE}, {RESOURCE_URI_CANON_SUMMARY})"
                ))
            }
        }
    }
}

fn resource_templates_payload() -> Value {
    json!([
        {
            "uriTemplate": RESOURCE_URI_CHAPTER_TEMPLATE,
            "name": "Formal Chapter",
            "description": "Read-only formal chapter markdown by 1-based positive integer chapter number n.",
            "mimeType": "text/markdown"
        }
    ])
}

/// 处理 `resources/list`：暴露 4 个严格只读 `novel://` 资源（零写盘、不新增任何 tool）。
pub fn handle_resources_list(id: Value) -> Value {
    ok_response(
        id,
        json!({
            "resources": [
                {
                    "uri": RESOURCE_URI_STATUS,
                    "name": "Project Status",
                    "description": "Read-only novel project status (.novel/status.json) and chapter/draft/snapshot counts.",
                    "mimeType": "application/json"
                },
                {
                    "uri": RESOURCE_URI_OUTLINE,
                    "name": "Novel Outline",
                    "description": "Read-only novel outline overview from QM/outlines/ (legacy wiki/outlines/).",
                    "mimeType": "application/json"
                },
                {
                    "uri": RESOURCE_URI_CHAPTER_TEMPLATE,
                    "name": "Formal Chapter",
                    "description": "Read-only formal chapter markdown template; read with a 1-based positive integer (e.g. novel://chapter/1).",
                    "mimeType": "text/markdown"
                },
                {
                    "uri": RESOURCE_URI_CANON_SUMMARY,
                    "name": "Canon Summary",
                    "description": "Read-only summary of established canon facts, entities, and knowledge entries.",
                    "mimeType": "application/json"
                }
            ],
            "resourceTemplates": resource_templates_payload()
        }),
    )
}

/// 处理 `resources/templates/list`：暴露标准 MCP URI 模板列表（`novel://chapter/{n}`）。
pub fn handle_resources_templates_list(id: Value) -> Value {
    ok_response(
        id,
        json!({
            "resourceTemplates": resource_templates_payload()
        }),
    )
}

fn build_read_only_request_ctx(
    state: &ServerState,
    caller: SessionScope,
    profile: ToolProfile,
    session_id: Option<&str>,
) -> ToolContext {
    state.ctx.for_caller_with_request_context(
        caller,
        profile,
        session_id.map(str::to_string),
        Some(Arc::clone(&state.sessions)),
        Some(Arc::clone(&state.trusted_workspaces)),
    )
}

fn map_read_error_code(message: &str) -> i64 {
    if message.contains("受信任工作区") || message.contains("工作区白名单") {
        PERMISSION_DENIED
    } else if message.contains("找不到章节")
        || message.contains("章节序号越界")
        || message.contains("没有正式章节")
    {
        RESOURCE_NOT_FOUND
    } else {
        INTERNAL_ERROR
    }
}

async fn read_project_status_value(ctx: &ToolContext) -> Result<Value, String> {
    ctx.bridge_query(StateQuery::new("project-state"))
        .await
        .map_err(|e| e.message)
}

async fn read_outline_value(ctx: &ToolContext) -> Result<Value, String> {
    ctx.bridge_query(
        StateQuery::new("outline-read")
            .with_params(json!({ "includeSummaryOnly": false, "limit": 50 })),
    )
    .await
    .map_err(|e| e.message)
}

async fn read_chapter_markdown(ctx: &ToolContext, chapter_num: u64) -> Result<String, String> {
    let query = StateQuery::new("chapter-read")
        .with_params(json!({ "chapterNumber": chapter_num, "offset": 0, "limit": 2000 }));
    let val = match ctx.bridge_query(query.clone()).await {
        Ok(v) => v,
        Err(e) => {
            let bound = ctx
                .session_id()
                .zip(ctx.sessions())
                .and_then(|(sid, s)| s.bound_project_of(sid));
            if let Some(root) = bound {
                if let Some(Err(direct_err)) =
                    super::state_bridge_direct_read::try_native_direct_read_with_trusted(
                        Some(&root),
                        &query,
                        ctx.trusted_workspaces().map(Arc::as_ref),
                    )
                {
                    return Err(direct_err);
                }
            }
            return Err(e.message);
        }
    };
    if let Some(content) = val.get("content").and_then(Value::as_str) {
        return Ok(content.to_string());
    }
    serde_json::to_string_pretty(&val).map_err(|e| e.to_string())
}

async fn read_canon_summary_value(ctx: &ToolContext) -> Result<Value, String> {
    if let Some(canon_state) = ctx.canon_state.as_ref() {
        let bound_project = ctx
            .session_id()
            .zip(ctx.sessions())
            .and_then(|(sid, s)| s.bound_project_of(sid));
        if let Some(project_path) = bound_project {
            let filter = crate::canon::types_query::CanonEdgeFilter {
                limit: Some(CANON_SUMMARY_LIMIT),
                ..Default::default()
            };
            if let Ok(response) =
                crate::canon::commands_core::canon_query_impl(canon_state, project_path, filter)
                    .await
            {
                if let Ok(val) = serde_json::to_value(response) {
                    return Ok(json!({
                        "source": "canon_store",
                        "summary": val,
                    }));
                }
            }
        }
    }

    let kb = ctx
        .bridge_query(
            StateQuery::new("knowledge-list")
                .with_params(json!({ "limit": 60, "includeIndexSummary": true })),
        )
        .await
        .map_err(|e| e.message)?;
    let canon_entries: Vec<Value> = kb
        .get("items")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter(|item| {
                    let sec = item
                        .get("section")
                        .and_then(Value::as_str)
                        .unwrap_or_default();
                    matches!(
                        sec,
                        "entities"
                            | "characters"
                            | "world"
                            | "canon"
                            | "locations"
                            | "factions"
                            | "purpose"
                    )
                })
                .cloned()
                .collect()
        })
        .unwrap_or_default();
    Ok(json!({
        "source": "knowledge_direct_summary",
        "projectPath": kb.get("projectPath").cloned().unwrap_or(Value::Null),
        "indexSummary": kb.get("indexSummary").cloned().unwrap_or(Value::Null),
        "totalKnowledgeFiles": kb.get("totalFiles").cloned().unwrap_or(json!(0)),
        "totalCanonEntries": canon_entries.len(),
        "entries": canon_entries,
    }))
}

/// 处理 `resources/read`：严格校验只读 URI 白名单并返回标准 MCP `contents` 块（零写盘）。
pub async fn handle_resources_read(
    state: &ServerState,
    id: Value,
    params: Option<&Value>,
    caller: SessionScope,
    profile: ToolProfile,
    session_id: Option<&str>,
) -> Value {
    let Some(uri) = params.and_then(|p| p.get("uri")).and_then(Value::as_str) else {
        return error_response(
            Some(id),
            INVALID_PARAMS,
            "resources/read requires string params.uri",
        );
    };
    let parsed = match parse_resource_uri(uri) {
        Ok(u) => u,
        Err(msg) => return error_response(Some(id), INVALID_PARAMS, &msg),
    };
    let ctx = build_read_only_request_ctx(state, caller, profile, session_id);
    let read_res: Result<(&'static str, String), String> = match parsed {
        NovelResourceUri::ProjectStatus => read_project_status_value(&ctx).await.map(|v| {
            let text = serde_json::to_string(&v).unwrap_or_else(|_| v.to_string());
            ("application/json", text)
        }),
        NovelResourceUri::Outline => read_outline_value(&ctx).await.map(|v| {
            let text = serde_json::to_string(&v).unwrap_or_else(|_| v.to_string());
            ("application/json", text)
        }),
        NovelResourceUri::Chapter(n) => read_chapter_markdown(&ctx, n)
            .await
            .map(|md| ("text/markdown", md)),
        NovelResourceUri::CanonSummary => read_canon_summary_value(&ctx).await.map(|v| {
            let text = serde_json::to_string(&v).unwrap_or_else(|_| v.to_string());
            ("application/json", text)
        }),
    };
    match read_res {
        Ok((mime_type, text)) => ok_response(
            id,
            json!({
                "contents": [
                    {
                        "uri": uri,
                        "mimeType": mime_type,
                        "text": text
                    }
                ]
            }),
        ),
        Err(msg) => error_response(Some(id), map_read_error_code(&msg), &msg),
    }
}

/// 处理 `prompts/list`：暴露 1 个动态只读写作/审校简报模板（`novel_chapter_brief`）。
pub fn handle_prompts_list(id: Value) -> Value {
    ok_response(
        id,
        json!({
            "prompts": [
                {
                    "name": PROMPT_NAME_CHAPTER_BRIEF,
                    "description": "Assemble a read-only chapter drafting or review brief from project status, outline, and canon summary (zero disk writes).",
                    "arguments": [
                        {
                            "name": "chapterNumber",
                            "description": "Target 1-based positive integer chapter number (e.g. \"1\").",
                            "required": true
                        },
                        {
                            "name": "mode",
                            "description": "Optional brief focus: \"draft\" (default) or \"review\".",
                            "required": false
                        }
                    ]
                }
            ]
        }),
    )
}

fn parse_prompt_chapter_number(args: &serde_json::Map<String, Value>) -> Result<u64, String> {
    let Some(raw_val) = args.get("chapterNumber") else {
        return Err(
            "prompts/get(novel_chapter_brief): missing required argument `chapterNumber` (positive integer)"
                .to_string(),
        );
    };
    let parsed = match raw_val {
        Value::Number(n) => n.as_u64(),
        Value::String(s) => {
            let trimmed = s.trim();
            if !trimmed.is_empty() && trimmed.bytes().all(|b| b.is_ascii_digit()) {
                trimmed.parse::<u64>().ok()
            } else {
                None
            }
        }
        _ => None,
    };
    match parsed {
        Some(n) if (1..=MAX_CHAPTER_NUMBER).contains(&n) => Ok(n),
        _ => Err(format!(
            "prompts/get(novel_chapter_brief): `chapterNumber` must be an integer in 1..={MAX_CHAPTER_NUMBER}"
        )),
    }
}

/// 处理 `prompts/get`：动态拼装只读章节简报消息（零写盘，未绑定项目时安全降级）。
pub async fn handle_prompts_get(
    state: &ServerState,
    id: Value,
    params: Option<&Value>,
    caller: SessionScope,
    profile: ToolProfile,
    session_id: Option<&str>,
) -> Value {
    let Some(name) = params.and_then(|p| p.get("name")).and_then(Value::as_str) else {
        return error_response(
            Some(id),
            INVALID_PARAMS,
            "prompts/get requires string params.name",
        );
    };
    if name != PROMPT_NAME_CHAPTER_BRIEF {
        return error_response(
            Some(id),
            INVALID_PARAMS,
            &format!("unknown prompt `{name}` (available: {PROMPT_NAME_CHAPTER_BRIEF})"),
        );
    }
    let empty_map = serde_json::Map::new();
    let args = match params.and_then(|p| p.get("arguments")) {
        None | Some(Value::Null) => &empty_map,
        Some(Value::Object(m)) => m,
        Some(_) => {
            return error_response(
                Some(id),
                INVALID_PARAMS,
                "prompts/get params.arguments must be a JSON object",
            );
        }
    };
    let chapter_num = match parse_prompt_chapter_number(args) {
        Ok(n) => n,
        Err(msg) => return error_response(Some(id), INVALID_PARAMS, &msg),
    };
    let mode = match args.get("mode") {
        None | Some(Value::Null) => "draft",
        Some(Value::String(s)) if matches!(s.as_str(), "draft" | "review") => s.as_str(),
        Some(other) => {
            return error_response(
                Some(id),
                INVALID_PARAMS,
                &format!("prompts/get(novel_chapter_brief): invalid `mode` {other} (allowed: \"draft\" | \"review\")"),
            );
        }
    };

    let ctx = build_read_only_request_ctx(state, caller, profile, session_id);
    let status_snippet = match read_project_status_value(&ctx).await {
        Ok(v) => serde_json::to_string(&v).unwrap_or_else(|_| v.to_string()),
        Err(_) => "unavailable (bind or open a project first)".to_string(),
    };
    let outline_snippet = match read_outline_value(&ctx).await {
        Ok(v) => serde_json::to_string(&v).unwrap_or_else(|_| v.to_string()),
        Err(_) => "unavailable".to_string(),
    };
    let canon_snippet = match read_canon_summary_value(&ctx).await {
        Ok(v) => serde_json::to_string(&v).unwrap_or_else(|_| v.to_string()),
        Err(_) => "unavailable".to_string(),
    };

    let mode_guidance = if mode == "review" {
        "Audit in strict read-only mode (Consistency(P0) > Anti-AI(P1) > Quality(P2)). Never edit prose; persist verified verdicts via draft.record_review."
    } else {
        "Draft in Draft-first mode (Consistency(P0) > Anti-AI(P1) > Quality(P2)). Save only to .qm-drafts/ via chapter.write or draft.patch; hand off to niko-buddy-reviewer for review."
    };

    let text = format!(
        "# Niko Buddy Chapter {chapter_num} Brief (mode: {mode})\n\
        - Read-only URIs: `{RESOURCE_URI_STATUS}`, `{RESOURCE_URI_OUTLINE}`, `novel://chapter/{chapter_num}`, `{RESOURCE_URI_CANON_SUMMARY}`\n\
        - Policy: {mode_guidance}\n\n\
        ## Project Status\n{status_snippet}\n\n\
        ## Outline Summary\n{outline_snippet}\n\n\
        ## Canon Summary\n{canon_snippet}"
    );

    ok_response(
        id,
        json!({
            "description": format!("Dynamic read-only {mode} brief for chapter {chapter_num}"),
            "messages": [
                {
                    "role": "user",
                    "content": {
                        "type": "text",
                        "text": text
                    }
                }
            ]
        }),
    )
}
