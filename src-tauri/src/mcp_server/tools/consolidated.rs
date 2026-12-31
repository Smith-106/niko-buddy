// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! Phase 3/4（Epic #115/#149/#151/#154）MCP 工具分域参数化收敛分发器：54 项注册工具，复用精确 Schema 与兼容别名（`consolidated_aliases.rs`）。
#[path = "consolidated_aliases.rs"]
mod aliases;
#[path = "consolidated_schema.rs"]
mod schema;
use serde_json::{json, Map, Value};
use std::sync::{Arc, OnceLock};

use crate::mcp_server::registry::{McpTool, ToolError};
use crate::mcp_server::session::SessionScope;

pub(super) use super::consolidated_builders::*;
pub(super) use aliases::register_legacy_aliases;
use schema::merge_property_schema;

use super::schema_validation::{
    may_contain_canonical_alias_key, normalize_canonical_param_aliases,
    validate_arguments_against_schema_with_prefix,
};
use super::shared::{ToolContext, ToolFuture};

pub(crate) struct SubAction {
    pub action: &'static str,
    pub fixed_inner_action: Option<&'static str>,
    pub tool: Arc<dyn McpTool>,
}

impl SubAction {
    pub(super) fn new(action: &'static str, tool: Arc<dyn McpTool>) -> Self {
        Self {
            action,
            fixed_inner_action: None,
            tool,
        }
    }

    pub(super) fn with_inner_action(
        action: &'static str,
        fixed_inner_action: &'static str,
        tool: Arc<dyn McpTool>,
    ) -> Self {
        Self {
            action,
            fixed_inner_action: Some(fixed_inner_action),
            tool,
        }
    }
}

/// 分域参数化收敛工具：外层按 `action` 枚举路由，内层委托既有子 `McpTool` 做完整校验与执行。
pub(crate) struct ConsolidatedTool {
    name: &'static str,
    description: &'static str,
    required_scope: SessionScope,
    default_action: Option<&'static str>,
    actions: Vec<SubAction>,
    cached_schema: OnceLock<Value>,
}

fn action_required_fields(sub_schema: &Value) -> Vec<String> {
    sub_schema
        .get("required")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .filter(|k| *k != "action")
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

fn example_value_for_prop(key: &str, prop: Option<&Value>) -> Value {
    if let Some(v) = prop.and_then(|p| p.get("enum")?.as_array()?.first()) {
        return v.clone();
    }
    let ty = match prop.and_then(|p| p.get("type")) {
        Some(Value::String(s)) => s.as_str(),
        Some(Value::Array(a)) => a
            .iter()
            .filter_map(Value::as_str)
            .find(|t| *t != "null")
            .unwrap_or("string"),
        _ => "string",
    };
    match ty {
        "integer" | "number" => json!(1),
        "boolean" => json!(true),
        "array" => json!([]),
        "object" => json!({}),
        _ => Value::String(format!("<{key}>")),
    }
}

fn build_action_example_value(sub_schema: &Value, action: &str, required: &[String]) -> Value {
    let mut obj = Map::new();
    obj.insert("action".to_string(), Value::String(action.to_string()));
    let props = sub_schema.get("properties").and_then(Value::as_object);
    for key in required {
        obj.insert(
            key.clone(),
            example_value_for_prop(key, props.and_then(|p| p.get(key))),
        );
    }
    Value::Object(obj)
}

fn enrich_action_invalid_params(mut err: ToolError, sub_schema: &Value, action: &str) -> ToolError {
    if err.code == crate::mcp_server::protocol::INVALID_PARAMS {
        let req = action_required_fields(sub_schema);
        let req_label = if req.is_empty() {
            "无".to_string()
        } else {
            req.join(", ")
        };
        let example = build_action_example_value(sub_schema, action, &req);
        let ex_str = serde_json::to_string(&example).unwrap_or_else(|_| example.to_string());
        err.message = format!(
            "{}。action `{action}` 必填字段: [{req_label}]；示例调用: {ex_str}",
            err.message
        );
    }
    err
}

impl ConsolidatedTool {
    pub(crate) fn new(
        name: &'static str,
        description: &'static str,
        required_scope: SessionScope,
        default_action: Option<&'static str>,
        actions: Vec<SubAction>,
    ) -> Self {
        debug_assert!(!actions.is_empty(), "{name}: actions must not be empty");
        if let Some(def) = default_action {
            debug_assert!(
                actions.iter().any(|a| a.action == def),
                "{name}: default_action `{def}` not in actions"
            );
        }
        for sub in &actions {
            debug_assert!(
                required_scope.satisfies(sub.tool.required_scope()),
                "{name}({}): outer scope {:?} does not satisfy inner scope {:?}",
                sub.action,
                required_scope,
                sub.tool.required_scope()
            );
        }
        Self {
            name,
            description,
            required_scope,
            default_action,
            actions,
            cached_schema: OnceLock::new(),
        }
    }

    fn build_merged_schema(&self) -> Value {
        let mut props = Map::new();
        let action_values: Vec<Value> = self
            .actions
            .iter()
            .map(|a| Value::String(a.action.to_string()))
            .collect();
        let req_summary = self.format_actions_with_required();
        let action_desc = match (self.default_action, req_summary.is_empty()) {
            (Some(def), false) => {
                format!("Action to execute (default: \"{def}\"). Required: {req_summary}")
            }
            (Some(def), true) => {
                format!("Action to execute (default: \"{def}\"); no action requires extra params")
            }
            (None, false) => format!("Action to execute. Required: {req_summary}"),
            (None, true) => "Action to execute; no action requires extra params".to_string(),
        };
        props.insert(
            "action".to_string(),
            json!({
                "type": "string",
                "enum": action_values,
                "description": action_desc,
            }),
        );

        for sub in &self.actions {
            let sub_schema = sub.tool.input_schema();
            let Some(sub_props) = sub_schema.get("properties").and_then(Value::as_object) else {
                continue;
            };
            for (k, v) in sub_props {
                // 冲突键（如 ProposalsResolveTool 自身的 `action`）已由外层枚举值展开。
                if k == "action" {
                    continue;
                }
                match props.get(k) {
                    None => {
                        props.insert(k.clone(), v.clone());
                    }
                    Some(existing) => {
                        let merged = merge_property_schema(existing, v);
                        props.insert(k.clone(), merged);
                    }
                }
            }
        }

        let mut schema = Map::new();
        schema.insert("type".to_string(), json!("object"));
        schema.insert("properties".to_string(), Value::Object(props));
        if self.default_action.is_none() {
            schema.insert("required".to_string(), json!(["action"]));
        }
        schema.insert("additionalProperties".to_string(), json!(false));
        Value::Object(schema)
    }

    fn format_actions_with_required(&self) -> String {
        self.actions
            .iter()
            .filter_map(|sub| {
                let req = action_required_fields(&sub.tool.input_schema());
                (!req.is_empty()).then(|| format!("{}({})", sub.action, req.join(",")))
            })
            .collect::<Vec<_>>()
            .join("; ")
    }

    fn format_all_actions_with_required(&self) -> String {
        self.actions
            .iter()
            .map(|sub| {
                let req = action_required_fields(&sub.tool.input_schema());
                if req.is_empty() {
                    format!("{}(-)", sub.action)
                } else {
                    format!("{}({})", sub.action, req.join(","))
                }
            })
            .collect::<Vec<_>>()
            .join("; ")
    }

    fn first_action_example_json(&self) -> String {
        let Some(first) = self.actions.first() else {
            return "{}".to_string();
        };
        let sub_schema = first.tool.input_schema();
        let req = action_required_fields(&sub_schema);
        let ex = build_action_example_value(&sub_schema, first.action, &req);
        serde_json::to_string(&ex).unwrap_or_else(|_| ex.to_string())
    }

    fn build_action_schema(&self, sub: &SubAction) -> Value {
        let sub_schema = sub.tool.input_schema();
        let mut props = Map::new();
        let action_desc = if self.default_action == Some(sub.action) {
            format!("Action to execute (pinned to default \"{}\")", sub.action)
        } else {
            format!("Action to execute (pinned to \"{}\")", sub.action)
        };
        props.insert(
            "action".to_string(),
            json!({
                "type": "string",
                "enum": [sub.action],
                "description": action_desc,
            }),
        );
        if let Some(sub_props) = sub_schema.get("properties").and_then(Value::as_object) {
            for (k, v) in sub_props {
                if k == "action" {
                    continue;
                }
                props.insert(k.clone(), v.clone());
            }
        }

        let mut required: Vec<Value> = Vec::new();
        if self.default_action != Some(sub.action) {
            required.push(Value::String("action".to_string()));
        }
        if let Some(sub_req) = sub_schema.get("required").and_then(Value::as_array) {
            for item in sub_req {
                if item.as_str() == Some("action") {
                    continue;
                }
                if !required.contains(item) {
                    required.push(item.clone());
                }
            }
        }

        let mut schema = Map::new();
        schema.insert("type".to_string(), json!("object"));
        schema.insert("properties".to_string(), Value::Object(props));
        if !required.is_empty() {
            schema.insert("required".to_string(), Value::Array(required));
        }
        schema.insert(
            "additionalProperties".to_string(),
            sub_schema
                .get("additionalProperties")
                .cloned()
                .unwrap_or(Value::Bool(false)),
        );
        Value::Object(schema)
    }
}

impl McpTool for ConsolidatedTool {
    fn name(&self) -> &'static str {
        self.name
    }

    fn description(&self) -> &'static str {
        self.description
    }

    fn input_schema(&self) -> Value {
        self.cached_schema
            .get_or_init(|| self.build_merged_schema())
            .clone()
    }

    fn required_scope(&self) -> SessionScope {
        self.required_scope
    }

    fn action_names(&self) -> Option<(Vec<&'static str>, Option<&'static str>)> {
        Some((
            self.actions.iter().map(|a| a.action).collect(),
            self.default_action,
        ))
    }

    fn describe_action(&self, action: &str) -> Option<Value> {
        let sub = self.actions.iter().find(|a| a.action == action)?;
        let available: Vec<&str> = self.actions.iter().map(|a| a.action).collect();
        let sub_schema = sub.tool.input_schema();
        let req = action_required_fields(&sub_schema);
        let example = build_action_example_value(&sub_schema, sub.action, &req);
        let mut out = json!({
            "action": sub.action,
            "description": sub.tool.description(),
            "inputSchema": self.build_action_schema(sub),
            "requiredFields": req,
            "exampleCall": example,
            "availableActions": available,
        });
        if let Some(def) = self.default_action {
            out["defaultAction"] = json!(def);
        }
        Some(out)
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        Box::pin(async move {
            let Some(map) = args.as_object() else {
                return Err(ToolError::invalid_params(format!(
                    "{}: `arguments` 必须是 JSON object",
                    self.name
                )));
            };

            let action_str: &str = match map.get("action") {
                None | Some(Value::Null) => match self.default_action {
                    Some(def) => def,
                    None => {
                        return Err(ToolError::invalid_params(format!(
                            "{}: 缺少必填参数 `action`（允许及必填字段: {}）。示例调用: {}",
                            self.name,
                            self.format_all_actions_with_required(),
                            self.first_action_example_json()
                        )));
                    }
                },
                Some(Value::String(s)) => s.as_str(),
                Some(other) => {
                    return Err(ToolError::invalid_params(format!(
                        "{}: `action` 必须是字符串，实际收到 {other}（允许及必填字段: {}）。示例调用: {}",
                        self.name,
                        self.format_all_actions_with_required(),
                        self.first_action_example_json()
                    )));
                }
            };

            let Some(sub) = self.actions.iter().find(|a| a.action == action_str) else {
                return Err(ToolError::invalid_params(format!(
                    "{}: 未知 action `{action_str}`（允许及必填字段: {}）。示例调用: {}",
                    self.name,
                    self.format_all_actions_with_required(),
                    self.first_action_example_json()
                )));
            };

            let mut sub_map = map.clone();
            sub_map.remove("action");
            if let Some(inner_action) = sub.fixed_inner_action {
                sub_map.insert(
                    "action".to_string(),
                    Value::String(inner_action.to_string()),
                );
            }
            let sub_args = Value::Object(sub_map);
            let sub_schema = sub.tool.input_schema();
            let normalized = if may_contain_canonical_alias_key(&sub_args) {
                normalize_canonical_param_aliases(&sub_schema, &sub_args)
            } else {
                sub_args
            };
            let display_name = ctx.caller_tool_naming.format_tool_name(self.name);
            let label = format!("{display_name}({})", sub.action);
            if let Err(err) =
                validate_arguments_against_schema_with_prefix(&label, &sub_schema, &normalized)
            {
                return Err(enrich_action_invalid_params(err, &sub_schema, sub.action));
            }
            sub.tool
                .call(ctx, &normalized)
                .await
                .map_err(|err| enrich_action_invalid_params(err, &sub_schema, sub.action))
        })
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use crate::mcp_server::session::{
        SessionScope, ToolExposureMode, ToolNamingStyle, ToolProfile,
    };
    use crate::mcp_server::tools::build_registry;

    const DELETED_GHOSTS: [&str; 20] = [
        "pipeline.run_chapter",
        "pipeline.status",
        "gate.run",
        "chapter.batch",
        "director.advance",
        "outline.generate",
        "export.run",
        "chapter.write_direct",
        "memory.write",
        "undo_last",
        "creative.inspect_hub",
        "creative.list_simulations",
        "creative.get_simulation_detail",
        "creative.upsert_simulation",
        "creative.inspect_style_engine",
        "creative.upsert_style_engine",
        "world.list_genres",
        "world.set_genre",
        "ops.status_dashboard",
        "context.inspect",
    ];

    #[test]
    fn phase3_registry_converges_to_51_tools_with_aliases_hidden_and_20_ghosts_deleted() {
        let reg = build_registry();
        assert_eq!(
            reg.len(),
            54,
            "Phase 4 硬指标：全量注册工具必须精确为 54 (<= 65)"
        );
        assert_eq!(reg.privileged_tools().len(), 28);

        // 全量 tools/list 严格等于 54，不暴露任何 legacy alias 或已删幽灵工具
        let full_list = reg.list_for_style_and_mode(
            SessionScope::Full,
            ToolProfile::FullLegacy,
            ToolNamingStyle::Dot,
            ToolExposureMode::Full,
        );
        let full_names: Vec<&str> = full_list["tools"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|v| v["name"].as_str())
            .collect();
        assert_eq!(full_names.len(), 54);

        // 20 个已删幽灵工具既不在注册表，也没有任何 legacy alias（点号或下划线均不可路由）
        for ghost in DELETED_GHOSTS {
            assert!(
                !full_names.contains(&ghost),
                "幽灵工具不得出现在 tools/list: {ghost}"
            );
            assert!(
                reg.resolve_call(ghost, &json!({})).is_none(),
                "幽灵工具不得有别名: {ghost}"
            );
            let wire = ghost.replace('.', "_");
            assert!(
                reg.resolve_call(&wire, &json!({})).is_none(),
                "幽灵工具下划线名不得有别名: {wire}"
            );
        }

        // 代表性 legacy aliases + 全部 14 项 Phase 4 折叠工具别名不出现在 tools/list，但 resolve_call 可无缝路由并补齐 action
        for (alias, expected_canonical, expected_action) in [
            ("app.ping", "app.info", "ping"),
            ("draft.list", "draft.read", "list"),
            ("chapter.list", "chapter.read", "list"),
            ("gate.check_mechanical", "gate.check", "mechanical"),
            ("foreshadowing.list", "planning.read", "foreshadowing_list"),
            ("audit.longform_health", "audit.read", "longform_health"),
            ("review.l9_diagnose", "review.audit_bundle", "l9_diagnose"),
            ("canon.facts_known_by", "canon.query", "facts_known_by"),
            ("audit.outline_drift", "audit.read", "outline_drift"),
            (
                "audit.setup_payoff_sufficiency",
                "audit.read",
                "setup_payoff_sufficiency",
            ),
            (
                "audit.commercial_conversion",
                "audit.read",
                "commercial_conversion",
            ),
            (
                "planning.reanchor_outline",
                "planning.upsert",
                "reanchor_outline",
            ),
            (
                "planning.link_causal_chain",
                "planning.upsert",
                "link_causal_chain",
            ),
            ("world.upsert_topology", "world.upsert", "topology"),
            ("gate.check_spatiotemporal", "gate.check", "spatiotemporal"),
            (
                "gate.check_compliance_and_originality",
                "gate.check",
                "compliance_and_originality",
            ),
            (
                "canon.detect_contradictions",
                "canon.query",
                "detect_contradictions",
            ),
            (
                "canon.auto_supersede_plan",
                "canon.write",
                "auto_supersede_plan",
            ),
            ("ops.pipeline_telemetry", "ops.read", "pipeline_telemetry"),
            ("ops.acquire_lease", "ops.lease", "acquire"),
            ("ops.renew_lease", "ops.lease", "renew"),
            ("ops.release_lease", "ops.lease", "release"),
            ("ops.list_leases", "ops.lease", "list"),
            (
                "review.scene_info_delta",
                "review.analyze",
                "scene_info_delta",
            ),
            (
                "editorial.batch_unit_status",
                "workflow.next",
                "batch_unit_status",
            ),
            (
                "editorial.batch_unit_action",
                "workflow.settle_arc",
                "batch_unit_action",
            ),
            ("audit.ledger_hygiene", "audit.read", "ledger_hygiene"),
            ("snapshot.validate", "snapshot.maintenance", "validate"),
            (
                "snapshot.repair_ledger_hygiene",
                "snapshot.maintenance",
                "repair_ledger_hygiene",
            ),
        ] {
            assert!(
                !full_names.contains(&alias),
                "legacy alias {alias} 不得出现在 tools/list"
            );
            let (tool, patched) = reg
                .resolve_call(alias, &json!({}))
                .expect("alias must resolve");
            assert_eq!(tool.name(), expected_canonical);
            let eff = patched.expect("legacy alias must patch default action");
            assert_eq!(eff["action"], json!(expected_action));
        }

        // Phase 4 3 项新增规范工具在 tools/list 直接可见
        for phase4_canonical in [
            "ops.lease",
            "editorial.list_annotations",
            "editorial.compile_patch_plan",
        ] {
            assert!(
                full_names.contains(&phase4_canonical),
                "Phase 4 规范工具必须注册: {phase4_canonical}"
            );
        }

        // `proposals.resolve` 保留入参 action 并自动加前缀 `proposal_`
        let (prop_tool, prop_patched) = reg
            .resolve_call(
                "proposals.resolve",
                &json!({ "action": "accept", "id": "p1" }),
            )
            .expect("proposals.resolve alias");
        assert_eq!(prop_tool.name(), "audit.resolve");
        let prop_eff = prop_patched.expect("proposals.resolve patched args");
        assert_eq!(prop_eff["action"], json!("proposal_accept"));
        assert_eq!(prop_eff["id"], json!("p1"));

        // 四档 Profile Full & Compact 工具数精确核对
        let count = |scope, profile, mode| {
            reg.list_for_style_and_mode(scope, profile, ToolNamingStyle::Dot, mode)["tools"]
                .as_array()
                .unwrap()
                .len()
        };
        for (scope, profile, mode, expected) in [
            (
                SessionScope::Full,
                ToolProfile::FullLegacy,
                ToolExposureMode::Full,
                54,
            ),
            (
                SessionScope::Full,
                ToolProfile::FullLegacy,
                ToolExposureMode::Compact,
                23,
            ),
            (
                SessionScope::Project,
                ToolProfile::WriterSub,
                ToolExposureMode::Full,
                47,
            ),
            (
                SessionScope::Full,
                ToolProfile::WriterSub,
                ToolExposureMode::Full,
                51,
            ),
            (
                SessionScope::Project,
                ToolProfile::WriterSub,
                ToolExposureMode::Compact,
                16,
            ),
            (
                SessionScope::Full,
                ToolProfile::WriterSub,
                ToolExposureMode::Compact,
                19,
            ),
            (
                SessionScope::Read,
                ToolProfile::Reviewer,
                ToolExposureMode::Full,
                26,
            ),
            (
                SessionScope::Project,
                ToolProfile::Reviewer,
                ToolExposureMode::Full,
                27,
            ),
            (
                SessionScope::Full,
                ToolProfile::Reviewer,
                ToolExposureMode::Full,
                27,
            ),
            (
                SessionScope::Project,
                ToolProfile::Reviewer,
                ToolExposureMode::Compact,
                12,
            ),
            (
                SessionScope::Project,
                ToolProfile::Architect,
                ToolExposureMode::Full,
                40,
            ),
            (
                SessionScope::Full,
                ToolProfile::Architect,
                ToolExposureMode::Full,
                42,
            ),
            (
                SessionScope::Project,
                ToolProfile::Architect,
                ToolExposureMode::Compact,
                15,
            ),
            (
                SessionScope::Full,
                ToolProfile::Architect,
                ToolExposureMode::Compact,
                17,
            ),
        ] {
            assert_eq!(
                count(scope, profile, mode),
                expected,
                "{scope:?}/{profile:?}/{mode:?}"
            );
        }
    }

    #[tokio::test]
    async fn issue_178_1_consolidated_schema_and_32602_include_action_required_fields_and_example()
    {
        let reg = build_registry();
        let ctx = crate::mcp_server::tools::ToolContext::for_test();

        // 1. Merged schema description of `action` lists per-action required fields
        let ops_lease = reg.resolve_tool("ops.lease").expect("ops.lease");
        let schema = ops_lease.input_schema();
        let action_desc = schema["properties"]["action"]["description"]
            .as_str()
            .expect("action description");
        assert!(
            action_desc.contains("Required:"),
            "action description must list required fields: {action_desc}"
        );
        assert!(
            action_desc.contains("acquire(")
                && action_desc.contains("renew(")
                && action_desc.contains("release("),
            "ops.lease action description must cover acquire/renew/release required fields: {action_desc}"
        );

        // 2. describe_action returns structured requiredFields & exampleCall
        let desc_acquire = ops_lease
            .describe_action("acquire")
            .expect("describe acquire");
        assert!(desc_acquire["requiredFields"].is_array());
        assert_eq!(desc_acquire["exampleCall"]["action"], json!("acquire"));
        let desc_renew = ops_lease.describe_action("renew").expect("describe renew");
        assert_eq!(desc_renew["exampleCall"]["action"], json!("renew"));
        let desc_list = ops_lease.describe_action("list").expect("describe list");
        assert_eq!(desc_list["exampleCall"]["action"], json!("list"));

        // 3. Missing action -> -32602 with allowed actions, required fields & example call
        let missing_err = ops_lease
            .call(&ctx, &json!({}))
            .await
            .expect_err("missing action must fail");
        assert_eq!(
            missing_err.code,
            crate::mcp_server::protocol::INVALID_PARAMS
        );
        assert!(missing_err.message.contains("示例调用:"));
        assert!(missing_err.message.contains("acquire("));
        assert!(
            missing_err.message.contains("list(-)"),
            "AXIS-B-02: call() error path must list zero-required action as action(-), got: {}",
            missing_err.message
        );

        // 4. Unknown action -> -32602 with allowed actions & example call
        let unknown_err = ops_lease
            .call(&ctx, &json!({ "action": "bogus" }))
            .await
            .expect_err("unknown action must fail");
        assert_eq!(
            unknown_err.code,
            crate::mcp_server::protocol::INVALID_PARAMS
        );
        assert!(unknown_err.message.contains("未知 action `bogus`"));
        assert!(unknown_err.message.contains("示例调用:"));
        assert!(
            unknown_err.message.contains("list(-)"),
            "AXIS-B-02: unknown action error path must include list(-), got: {}",
            unknown_err.message
        );

        // 5. Known action missing required parameter -> -32602 with current action's required fields & example
        let canon_query = reg.resolve_tool("canon.query").expect("canon.query");
        let facts_err = canon_query
            .call(&ctx, &json!({ "action": "facts_known_by" }))
            .await
            .expect_err("missing pov must fail");
        assert_eq!(facts_err.code, crate::mcp_server::protocol::INVALID_PARAMS);
        assert!(
            facts_err
                .message
                .contains("action `facts_known_by` 必填字段:"),
            "actual: {}",
            facts_err.message
        );
        assert!(
            facts_err.message.contains("pov"),
            "actual: {}",
            facts_err.message
        );
        assert!(
            facts_err.message.contains("示例调用:"),
            "actual: {}",
            facts_err.message
        );
        assert!(
            facts_err.message.contains("\"action\":\"facts_known_by\""),
            "actual: {}",
            facts_err.message
        );
    }

    #[tokio::test]
    async fn issue_210_1_gate_check_normalizes_chapter_string_to_int_chapter_number_and_content_alias(
    ) {
        let reg = crate::mcp_server::tools::build_registry();
        let gate_check = reg.resolve_tool("gate.check").expect("gate.check");
        let ctx = crate::mcp_server::ToolContext::for_test();

        // 1) gate.check(action: "secrecy_locks", chapter: "39") 经别名归一为 chapterNumber: 39，
        //    通过 schema 校验后因无桥接环境返回非 INVALID_PARAMS 错误。
        let secrecy_err = gate_check
            .call(&ctx, &json!({ "action": "secrecy_locks", "chapter": "39" }))
            .await
            .expect_err("no bridge in unit test ctx");
        assert_ne!(
            secrecy_err.code,
            crate::mcp_server::protocol::INVALID_PARAMS,
            "chapter=\"39\" must normalize to integer chapterNumber=39: {secrecy_err:?}"
        );

        // 2) gate.check(action: "mechanical", chapterNumber: 39) 通过参数校验并定位目标章
        let mech_ch_err = gate_check
            .call(
                &ctx,
                &json!({ "action": "mechanical", "chapterNumber": 39 }),
            )
            .await
            .expect_err("no bridge in unit test ctx");
        assert_ne!(
            mech_ch_err.code,
            crate::mcp_server::protocol::INVALID_PARAMS,
            "mechanical gate must accept chapterNumber=39: {mech_ch_err:?}"
        );

        // 3) gate.check(action: "mechanical", content: "正文内容") 经 text/content 别名归一通过校验
        let mech_content_err = gate_check
            .call(
                &ctx,
                &json!({ "action": "mechanical", "content": "正文内容" }),
            )
            .await
            .expect_err("no bridge in unit test ctx");
        assert_ne!(
            mech_content_err.code,
            crate::mcp_server::protocol::INVALID_PARAMS,
            "mechanical gate must accept content alias: {mech_content_err:?}"
        );

        // 4) pattern 校验在 schema 层拦截非法 draftId（含路径穿越字符）
        let bad_draft_err = gate_check
            .call(
                &ctx,
                &json!({ "action": "mechanical", "draftId": "../bad" }),
            )
            .await
            .expect_err("bad draftId pattern must fail");
        assert_eq!(
            bad_draft_err.code,
            crate::mcp_server::protocol::INVALID_PARAMS
        );
    }

    #[tokio::test]
    async fn issue_219_1_ops_read_job_status_routes_to_ops_job_status_without_adding_top_tool() {
        let reg = build_registry();
        assert_eq!(reg.len(), 54);
        assert_eq!(reg.privileged_tools().len(), 28);

        let ops_read = reg.resolve_tool("ops.read").expect("ops.read");
        let desc = ops_read
            .describe_action("job_status")
            .expect("ops.read must expose job_status sub-action");
        assert_eq!(desc["action"], json!("job_status"));
        let props = &desc["inputSchema"]["properties"];
        assert!(props.get("jobId").is_some());
        assert!(props.get("resume").is_some());
        assert!(props.get("projectPath").is_some());

        // Mock bridge verifies op == "ops.job_status" and params forwarding
        let bridge = crate::mcp_server::state_bridge::StateBridgeState::new();
        let bridge_clone = bridge.clone();
        let mut ctx = crate::mcp_server::tools::ToolContext::for_test();
        ctx.bridge = bridge;
        ctx.emit_event = Some(std::sync::Arc::new(move |_event, payload| {
            let id = payload["id"].as_str().unwrap().to_string();
            let echo = json!({
                "op": payload["op"],
                "params": payload["params"],
            });
            assert!(bridge_clone.resolve(
                &id,
                crate::mcp_server::state_bridge::BridgeOutcome {
                    ok: true,
                    value: Some(echo),
                    error: None,
                },
            ));
            Ok(())
        }));

        let out = ops_read
            .call(
                &ctx,
                &json!({
                    "action": "job_status",
                    "jobId": "job-accept-001",
                    "resume": true,
                    "projectPath": "C:/books/demo"
                }),
            )
            .await
            .expect("ops.read(job_status) ok");
        assert_eq!(out["op"], json!("ops.job_status"));
        assert_eq!(out["params"]["jobId"], json!("job-accept-001"));
        assert_eq!(out["params"]["resume"], json!(true));
        assert_eq!(out["params"]["projectPath"], json!("C:/books/demo"));

        // Invalid resume type rejected with -32602
        let bad = ops_read
            .call(&ctx, &json!({ "action": "job_status", "resume": "yes" }))
            .await
            .expect_err("non-bool resume must fail");
        assert_eq!(bad.code, crate::mcp_server::protocol::INVALID_PARAMS);
    }
}
