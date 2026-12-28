//! 总管家域 6 & 7（运维视图、沙箱导出与安全应用内导航）零 LLM MCP 工具（8 项：6 只读 + 2 受控动作）。
//!
//! 严格排除所有 `hard_confirm` 破坏性运维（`restore_backup`、`clean_orphan_cache`、
//! `restore_trash_domain`、`update_model_route`、`toggle_mcp_server`、`delegate_antigravity_subagent`）。
//! `ui.navigate` 与 `ops.export_book` 均声明 `SessionScope::Project` 并对 `Reviewer` 物理隔离。

use serde_json::{json, Value};

use crate::mcp_server::registry::{McpTool, ToolError};
use crate::mcp_server::session::SessionScope;
use crate::mcp_server::state_bridge::StateQuery;

use super::shared::*;

const EXPORT_FORMATS: [&str; 4] = ["markdown", "txt", "docx", "epub"];
const EXPORT_MODES: [&str; 2] = ["all", "range"];
const NAVIGATE_ACTIONS: [&str; 2] = ["open_view", "open_file"];
const SETTINGS_CATEGORIES: [&str; 18] = [
    "llm",
    "rerank",
    "embedding",
    "network",
    "interface",
    "novel",
    "usage-guide",
    "maintenance",
    "data-management",
    "feedback",
    "contact-support",
    "changelog",
    "skill-library",
    "mcp",
    "external-control",
    "multimodal",
    "web-search",
    "output",
];
const STEWARD_DOMAINS: [&str; 8] = [
    "writing",
    "navigation",
    "planning",
    "world",
    "character",
    "review",
    "creative",
    "ops",
];
const MAX_SHORT: usize = 200;

fn validate_safe_project_rel_path(raw: &str, tool: &str, field: &str) -> Result<String, ToolError> {
    let normalized = validate_single_line_str(raw, tool, field, 1, 512)?
        .trim()
        .replace('\\', "/");
    let stripped = normalized.trim_start_matches("./");
    if stripped.is_empty()
        || stripped.starts_with('/')
        || stripped.ends_with('/')
        || stripped.contains(':')
        || stripped
            .split('/')
            .any(|seg| seg.is_empty() || seg == "." || seg == "..")
    {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `{field}` 必须是项目内安全相对文件路径（禁止绝对路径、盘符、UNC 或 `..`）"
        )));
    }
    Ok(stripped.to_string())
}

fn bridge_call<'a>(
    ctx: &'a ToolContext,
    query: StateQuery,
) -> ToolFuture<'a, Result<Value, ToolError>> {
    Box::pin(async move { ctx.bridge_query(query).await })
}

// ── 1. ops.workbench_overview (Read) ────────────────────────────────────────

pub struct OpsWorkbenchOverviewTool;

impl McpTool for OpsWorkbenchOverviewTool {
    fn name(&self) -> &'static str {
        "ops.workbench_overview"
    }

    fn description(&self) -> &'static str {
        "[Deprecated: prefer ops.status_dashboard] Zero-LLM read-only: inspect workbench progress overview (active project, chapters, drafts, session status, and steward jobs)."
    }

    fn input_schema(&self) -> Value {
        json!({ "type": "object", "properties": {}, "additionalProperties": false })
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        let tool = self.name();
        if let Err(e) = normalize_strict_object_args(args, tool, &[], &[]) {
            return Box::pin(async move { Err(e) });
        }
        bridge_call(
            ctx,
            StateQuery::new("steward-ops-read")
                .with_params(json!({ "action": "inspect_workbench_overview" })),
        )
    }
}

// ── 2. ops.status_dashboard (Read) ──────────────────────────────────────────

pub struct OpsStatusDashboardTool;

impl McpTool for OpsStatusDashboardTool {
    fn name(&self) -> &'static str {
        "ops.status_dashboard"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM read-only: inspect project health dashboard (chapters, character states, foreshadowing, snapshots, and export readiness)."
    }

    fn input_schema(&self) -> Value {
        json!({ "type": "object", "properties": {}, "additionalProperties": false })
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        let tool = self.name();
        if let Err(e) = normalize_strict_object_args(args, tool, &[], &[]) {
            return Box::pin(async move { Err(e) });
        }
        bridge_call(
            ctx,
            StateQuery::new("steward-ops-read")
                .with_params(json!({ "action": "inspect_status_dashboard" })),
        )
    }
}

// ── 3. ops.export_readiness (Read) ──────────────────────────────────────────

pub struct OpsExportReadinessTool;

impl McpTool for OpsExportReadinessTool {
    fn name(&self) -> &'static str {
        "ops.export_readiness"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM read-only: run pre-export readiness check (chapter count, total chars, gaps, and draft warnings)."
    }

    fn input_schema(&self) -> Value {
        json!({ "type": "object", "properties": {}, "additionalProperties": false })
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        let tool = self.name();
        if let Err(e) = normalize_strict_object_args(args, tool, &[], &[]) {
            return Box::pin(async move { Err(e) });
        }
        bridge_call(
            ctx,
            StateQuery::new("steward-ops-read")
                .with_params(json!({ "action": "inspect_export_readiness" })),
        )
    }
}

// ── 4. ops.diagnostics (Read) ───────────────────────────────────────────────

pub struct OpsDiagnosticsTool;

impl McpTool for OpsDiagnosticsTool {
    fn name(&self) -> &'static str {
        "ops.diagnostics"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM read-only: capture a redacted diagnostic snapshot (all secrets/tokens/API keys stripped via redactSecretFields)."
    }

    fn input_schema(&self) -> Value {
        json!({ "type": "object", "properties": {}, "additionalProperties": false })
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        let tool = self.name();
        if let Err(e) = normalize_strict_object_args(args, tool, &[], &[]) {
            return Box::pin(async move { Err(e) });
        }
        bridge_call(
            ctx,
            StateQuery::new("steward-ops-read").with_params(json!({ "action": "run_diagnostics" })),
        )
    }
}

// ── 5. ops.list_backups (Read) ──────────────────────────────────────────────

pub struct OpsListBackupsTool;

impl McpTool for OpsListBackupsTool {
    fn name(&self) -> &'static str {
        "ops.list_backups"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM read-only: list project backup archives (restoring backups remains UI manual-confirm only)."
    }

    fn input_schema(&self) -> Value {
        json!({ "type": "object", "properties": {}, "additionalProperties": false })
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        let tool = self.name();
        if let Err(e) = normalize_strict_object_args(args, tool, &[], &[]) {
            return Box::pin(async move { Err(e) });
        }
        bridge_call(
            ctx,
            StateQuery::new("steward-ops-read").with_params(json!({ "action": "list_backups" })),
        )
    }
}

// ── 5b. ops.create_backup (Project) ─────────────────────────────────────────

pub struct OpsCreateBackupTool;

impl McpTool for OpsCreateBackupTool {
    fn name(&self) -> &'static str {
        "ops.create_backup"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM project backup: create a timestamped project zip archive in backups/auto via canon_auto_backup (requires Project scope; restoring backups remains UI manual-confirm only)."
    }

    fn required_scope(&self) -> SessionScope {
        SessionScope::Project
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "reason": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": 200,
                    "description": "Optional short label explaining why this backup was taken (e.g. 'arc-2-milestone')"
                }
            },
            "additionalProperties": false
        })
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        let tool = self.name();
        let normalized = match normalize_strict_object_args(args, tool, &["reason"], &[]) {
            Ok(m) => m,
            Err(e) => return Box::pin(async move { Err(e) }),
        };
        let mut params = serde_json::Map::new();
        params.insert("action".into(), json!("create_backup"));
        if let Some(v) = normalized.get("reason") {
            let Some(s) = v.as_str() else {
                return Box::pin(async move {
                    Err(ToolError::invalid_params(
                        "ops.create_backup: `reason` 必须是字符串",
                    ))
                });
            };
            let trimmed = s.trim();
            if trimmed.is_empty()
                || trimmed.chars().count() > 200
                || trimmed.chars().any(|c| c.is_control())
            {
                return Box::pin(async move {
                    Err(ToolError::invalid_params(
                        "ops.create_backup: `reason` 必须为 1..=200 字符的无控制字符非空字符串",
                    ))
                });
            }
            params.insert("reason".into(), json!(trimmed));
        }
        bridge_call(
            ctx,
            StateQuery::new("steward-ops-write").with_params(Value::Object(params)),
        )
    }
}

// ── 6. ops.export_book (Project) ────────────────────────────────────────────

pub struct OpsExportBookTool;

impl McpTool for OpsExportBookTool {
    fn name(&self) -> &'static str {
        "ops.export_book"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM sandboxed export: export book chapters to markdown/txt/docx/epub strictly inside the project's exports/ directory (never writes formal chapters or system dirs)."
    }

    fn required_scope(&self) -> SessionScope {
        SessionScope::Project
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "format": { "type": "string", "enum": EXPORT_FORMATS },
                "exportPath": { "type": "string" },
                "mode": { "type": "string", "enum": EXPORT_MODES },
                "startChapter": { "type": "integer", "minimum": 1, "maximum": PLANNING_MAX_CHAPTER_NUM },
                "endChapter": { "type": "integer", "minimum": 1, "maximum": PLANNING_MAX_CHAPTER_NUM },
                "includeDrafts": { "type": "boolean" },
                "title": { "type": "string" },
                "author": { "type": "string" }
            },
            "additionalProperties": false
        })
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        let tool = self.name();
        let normalized = match normalize_strict_object_args(
            args,
            tool,
            &[
                "format",
                "exportPath",
                "mode",
                "startChapter",
                "endChapter",
                "includeDrafts",
                "title",
                "author",
            ],
            &[],
        ) {
            Ok(m) => Value::Object(m),
            Err(e) => return Box::pin(async move { Err(e) }),
        };

        let build = (|| -> Result<Value, ToolError> {
            let mut params = json!({ "action": "export_book" });
            if let Some(fmt) = optional_enum_str(&normalized, tool, "format", &EXPORT_FORMATS)? {
                params["format"] = json!(fmt);
            }
            if let Some(mode) = optional_enum_str(&normalized, tool, "mode", &EXPORT_MODES)? {
                params["mode"] = json!(mode);
            }
            if let Some(raw_ep) =
                validate_optional_non_empty_text(&normalized, tool, "exportPath", 512, true)?
            {
                let safe_ep = validate_safe_project_rel_path(&raw_ep, tool, "exportPath")?;
                if !safe_ep.starts_with("exports/") || safe_ep.len() <= "exports/".len() {
                    return Err(ToolError::invalid_params(format!(
                        "{tool}: `exportPath` 必须位于项目 exports/ 沙箱目录内（例如 exports/book.md）"
                    )));
                }
                params["exportPath"] = json!(safe_ep);
            }
            for field in ["startChapter", "endChapter"] {
                if let Some(n) =
                    optional_int_in_range(&normalized, tool, field, 1, PLANNING_MAX_CHAPTER_NUM)?
                {
                    params[field] = json!(n);
                }
            }
            if let Some(inc) = optional_bool(&normalized, tool, "includeDrafts")? {
                params["includeDrafts"] = json!(inc);
            }
            for field in ["title", "author"] {
                if let Some(val) =
                    validate_optional_non_empty_text(&normalized, tool, field, MAX_SHORT, true)?
                {
                    params[field] = json!(val);
                }
            }
            Ok(params)
        })();

        match build {
            Ok(params) => bridge_call(
                ctx,
                StateQuery::new("steward-ops-write").with_params(params),
            ),
            Err(e) => Box::pin(async move { Err(e) }),
        }
    }
}

// ── 7. ui.list_views (Read) ─────────────────────────────────────────────────

pub struct UiListViewsTool;

impl McpTool for UiListViewsTool {
    fn name(&self) -> &'static str {
        "ui.list_views"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM read-only: inspect the active in-app view, selected file, and catalog of safe navigable views (no UI mutation side effects)."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "domain": { "type": "string", "enum": STEWARD_DOMAINS }
            },
            "additionalProperties": false
        })
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        let tool = self.name();
        let normalized = match normalize_strict_object_args(args, tool, &["domain"], &[]) {
            Ok(m) => Value::Object(m),
            Err(e) => return Box::pin(async move { Err(e) }),
        };
        let mut params = json!({ "action": "list_views" });
        match optional_enum_str(&normalized, tool, "domain", &STEWARD_DOMAINS) {
            Ok(Some(dom)) => params["domain"] = json!(dom),
            Ok(None) => {}
            Err(e) => return Box::pin(async move { Err(e) }),
        }
        bridge_call(ctx, StateQuery::new("steward-ops-read").with_params(params))
    }
}

// ── 8. ui.navigate (Project) ────────────────────────────────────────────────

pub struct UiNavigateTool;

impl McpTool for UiNavigateTool {
    fn name(&self) -> &'static str {
        "ui.navigate"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM safe in-app navigation: switch the app to a whitelisted studio view (open_view) or focus a project file (open_file). Hidden from read-only Reviewer sessions."
    }

    fn required_scope(&self) -> SessionScope {
        SessionScope::Project
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "action": { "type": "string", "enum": NAVIGATE_ACTIONS },
                "view": { "type": "string" },
                "filePath": { "type": "string" },
                "settingsCategory": {
                    "type": "string",
                    "enum": SETTINGS_CATEGORIES,
                    "description": "Optional settings section to focus when action='open_view' and view='settings' (e.g. 'external-control', 'llm', 'interface', 'novel')."
                }
            },
            "required": ["action"],
            "additionalProperties": false
        })
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        let tool = self.name();
        let normalized = match normalize_strict_object_args(
            args,
            tool,
            &["action", "view", "filePath", "settingsCategory"],
            &["action"],
        ) {
            Ok(m) => Value::Object(m),
            Err(e) => return Box::pin(async move { Err(e) }),
        };

        let build = (|| -> Result<Value, ToolError> {
            let action = optional_enum_str(&normalized, tool, "action", &NAVIGATE_ACTIONS)?
                .ok_or_else(|| {
                    ToolError::invalid_params(format!("{tool}: 需要 action (open_view/open_file)"))
                })?;
            let mut params = json!({ "action": action });
            if action == "open_view" {
                let view =
                    validate_optional_non_empty_text(&normalized, tool, "view", MAX_SHORT, true)?
                        .ok_or_else(|| {
                        ToolError::invalid_params(format!(
                            "{tool}: action='open_view' 需要非空 `view`"
                        ))
                    })?;
                params["view"] = json!(view);
                if let Some(cat) =
                    optional_enum_str(&normalized, tool, "settingsCategory", &SETTINGS_CATEGORIES)?
                {
                    params["settingsCategory"] = json!(cat);
                }
            } else {
                let raw_fp =
                    validate_optional_non_empty_text(&normalized, tool, "filePath", 512, true)?
                        .ok_or_else(|| {
                            ToolError::invalid_params(format!(
                                "{tool}: action='open_file' 需要非空 `filePath`"
                            ))
                        })?;
                let safe_fp = validate_safe_project_rel_path(&raw_fp, tool, "filePath")?;
                params["filePath"] = json!(safe_fp);
            }
            Ok(params)
        })();

        match build {
            Ok(params) => bridge_call(
                ctx,
                StateQuery::new("steward-ui-navigate").with_params(params),
            ),
            Err(e) => Box::pin(async move { Err(e) }),
        }
    }
}

#[cfg(test)]
#[path = "steward_ops_nav_w3c7_tests.rs"]
mod w3c7_tests;
