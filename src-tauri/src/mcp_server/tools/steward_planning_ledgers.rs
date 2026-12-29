// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

//! Issue #69：规划域长篇台账补录 MCP 工具（`planning.upsert_emotional_arc`、`planning.upsert_resource_ledger`）。
//!
//! 均属 `SessionScope::Project` 常规写入，与 `planning.upsert_character_state` 同级；
//! 复用前端 `steward-planning-write` 桥接管线，落盘时标记 `source: "mcp"`。

use serde_json::{json, Value};

use crate::mcp_server::registry::{McpTool, ToolError};
use crate::mcp_server::session::SessionScope;
use crate::mcp_server::state_bridge::StateQuery;

use super::shared::*;

const MAX_BATCH_ITEMS: usize = 100;
const MAX_SHORT_TEXT: usize = 200;
const MAX_LONG_TEXT: usize = 2_000;
const TRANSFER_KINDS: [&str; 4] = ["stock", "gain", "loss", "transfer"];

fn validate_optional_finite_number(
    obj: &Value,
    tool: &str,
    field: &str,
) -> Result<Option<f64>, ToolError> {
    match obj.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => match v.as_f64() {
            Some(n) if n.is_finite() => Ok(Some(n)),
            _ => Err(ToolError::invalid_params(format!(
                "{tool}: `{field}` 必须是有限数字"
            ))),
        },
    }
}

fn validate_emotional_beat_object(
    obj: &Value,
    tool: &str,
    prefix: &str,
) -> Result<Value, ToolError> {
    let map = normalize_strict_object_args(
        obj,
        tool,
        &[
            "character",
            "chapterNumber",
            "emotion",
            "intensity",
            "trigger",
            "notes",
        ],
        &["character", "chapterNumber", "emotion"],
    )?;
    let v = Value::Object(map);
    let character = require_non_empty_string_max(&v, tool, "character", MAX_SHORT_TEXT)?;
    let ch = optional_int_in_range(&v, tool, "chapterNumber", 1, PLANNING_MAX_CHAPTER_NUM)?
        .ok_or_else(|| {
            ToolError::invalid_params(format!("{tool}: {prefix} 缺少 `chapterNumber`"))
        })?;
    let emotion = require_non_empty_string_max(&v, tool, "emotion", MAX_SHORT_TEXT)?;
    let mut out = json!({
        "character": character,
        "chapterNumber": ch,
        "emotion": emotion,
    });
    if let Some(intensity) = validate_optional_finite_number(&v, tool, "intensity")? {
        if !(0.0..=1.0).contains(&intensity) {
            return Err(ToolError::invalid_params(format!(
                "{tool}: {prefix}.intensity 必须在 0.0..=1.0 范围内"
            )));
        }
        out["intensity"] = json!(intensity);
    }
    if let Some(trigger) = optional_string_max(&v, tool, "trigger", MAX_LONG_TEXT)? {
        out["trigger"] = json!(trigger);
    }
    if let Some(notes) = optional_string_max(&v, tool, "notes", MAX_LONG_TEXT)? {
        out["notes"] = json!(notes);
    }
    Ok(out)
}

/// `planning.upsert_emotional_arc` —— 增量补录/更新角色情感弧线节拍（`.novel/emotional-arcs.json`）。
pub struct PlanningUpsertEmotionalArcTool;

impl McpTool for PlanningUpsertEmotionalArcTool {
    fn name(&self) -> &'static str {
        "planning.upsert_emotional_arc"
    }

    fn description(&self) -> &'static str {
        "Project write: upsert one emotional arc beat (character + chapterNumber + emotion + optional intensity/trigger/notes) or a batch via `beats` into .novel/emotional-arcs.json. Automatically tags source='mcp' so subsequent projection rebuilds preserve the beats."
    }

    fn input_schema(&self) -> Value {
        let beat_schema = json!({
            "type": "object",
            "properties": {
                "character": { "type": "string", "minLength": 1, "maxLength": MAX_SHORT_TEXT },
                "chapterNumber": { "type": "integer", "minimum": 1, "maximum": PLANNING_MAX_CHAPTER_NUM },
                "emotion": { "type": "string", "minLength": 1, "maxLength": MAX_SHORT_TEXT },
                "intensity": { "type": "number", "minimum": 0.0, "maximum": 1.0 },
                "trigger": { "type": "string", "maxLength": MAX_LONG_TEXT },
                "notes": { "type": "string", "maxLength": MAX_LONG_TEXT }
            },
            "required": ["character", "chapterNumber", "emotion"],
            "additionalProperties": false
        });
        with_lease_schema_properties(json!({
            "type": "object",
            "properties": {
                "character": { "type": "string", "minLength": 1, "maxLength": MAX_SHORT_TEXT, "description": "Single-beat mode: canonical character name" },
                "chapterNumber": { "type": "integer", "minimum": 1, "maximum": PLANNING_MAX_CHAPTER_NUM, "description": "Single-beat mode: 1-based chapter number" },
                "emotion": { "type": "string", "minLength": 1, "maxLength": MAX_SHORT_TEXT, "description": "Single-beat mode: emotion label or arc shift" },
                "intensity": { "type": "number", "minimum": 0.0, "maximum": 1.0, "description": "Optional emotion intensity (0..1)" },
                "trigger": { "type": "string", "maxLength": MAX_LONG_TEXT, "description": "Optional trigger event" },
                "notes": { "type": "string", "maxLength": MAX_LONG_TEXT, "description": "Optional notes" },
                "beats": {
                    "type": "array",
                    "minItems": 1,
                    "maxItems": MAX_BATCH_ITEMS,
                    "items": beat_schema,
                    "description": "Batch mode: array of 1..=100 emotional beats"
                }
            },
            "additionalProperties": false
        }))
    }

    fn required_scope(&self) -> SessionScope {
        SessionScope::Project
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        let tool = self.name();
        let build = (|| -> Result<Value, ToolError> {
            let mut map = normalize_strict_lease_object_args(
                args,
                tool,
                &[
                    "character",
                    "chapterNumber",
                    "emotion",
                    "intensity",
                    "trigger",
                    "notes",
                    "beats",
                ],
                &[],
            )?;
            let lease_holder = map.remove("leaseHolder");
            let lease_etag = map.remove("leaseEtag");
            let normalized = Value::Object(map);
            let mut params = json!({ "action": "upsert_emotional_arc" });
            if let Some(v) = lease_holder {
                params["leaseHolder"] = v;
            }
            if let Some(v) = lease_etag {
                params["leaseEtag"] = v;
            }
            if let Some(beats_val) = normalized.get("beats") {
                let arr = beats_val.as_array().ok_or_else(|| {
                    ToolError::invalid_params(format!("{tool}: `beats` 必须是对象数组"))
                })?;
                if arr.is_empty() || arr.len() > MAX_BATCH_ITEMS {
                    return Err(ToolError::invalid_params(format!(
                        "{tool}: `beats` 数量须在 1..={MAX_BATCH_ITEMS} 之间"
                    )));
                }
                let mut validated = Vec::with_capacity(arr.len());
                for (idx, item) in arr.iter().enumerate() {
                    validated.push(validate_emotional_beat_object(
                        item,
                        tool,
                        &format!("beats[{idx}]"),
                    )?);
                }
                params["beats"] = Value::Array(validated);
            } else {
                let single = validate_emotional_beat_object(&normalized, tool, "beat")?;
                params["beats"] = Value::Array(vec![single]);
            }
            Ok(params)
        })();
        match build {
            Ok(params) => Box::pin(async move {
                ctx.bridge_query(StateQuery::new("steward-planning-write").with_params(params))
                    .await
            }),
            Err(e) => Box::pin(async move { Err(e) }),
        }
    }
}

fn validate_resource_entry_object(
    obj: &Value,
    tool: &str,
    prefix: &str,
) -> Result<Value, ToolError> {
    let map = normalize_strict_object_args(
        obj,
        tool,
        &[
            "item",
            "currentHolder",
            "acquiredChapter",
            "transferredFrom",
            "unit",
            "currentBalance",
            "lastAuditedChapter",
            "canonicalKey",
            "aliases",
            "transfer",
        ],
        &["item"],
    )?;
    let v = Value::Object(map);
    let item = require_non_empty_string_max(&v, tool, "item", MAX_SHORT_TEXT)?;
    let mut out = json!({ "item": item });

    if let Some(holder) = optional_string_max(&v, tool, "currentHolder", MAX_SHORT_TEXT)? {
        out["currentHolder"] = json!(holder);
    }
    if let Some(acq) =
        optional_int_in_range(&v, tool, "acquiredChapter", 1, PLANNING_MAX_CHAPTER_NUM)?
    {
        out["acquiredChapter"] = json!(acq);
    }
    if let Some(from) = optional_string_max(&v, tool, "transferredFrom", MAX_SHORT_TEXT)? {
        out["transferredFrom"] = json!(from);
    }
    if let Some(unit) = optional_string_max(&v, tool, "unit", 64)? {
        out["unit"] = json!(unit);
    }
    if let Some(bal) = validate_optional_finite_number(&v, tool, "currentBalance")? {
        out["currentBalance"] = json!(bal);
    }
    if let Some(audited) =
        optional_int_in_range(&v, tool, "lastAuditedChapter", 1, PLANNING_MAX_CHAPTER_NUM)?
    {
        out["lastAuditedChapter"] = json!(audited);
    }
    if let Some(ckey) = optional_string_max(&v, tool, "canonicalKey", MAX_SHORT_TEXT)? {
        out["canonicalKey"] = json!(ckey);
    }
    if let Some(aliases) = optional_string_array(&v, tool, "aliases", 30, MAX_SHORT_TEXT)? {
        out["aliases"] = json!(aliases);
    }
    if let Some(tr_val) = v.get("transfer") {
        let tr_map = normalize_strict_object_args(
            tr_val,
            tool,
            &[
                "fromChapter",
                "fromHolder",
                "toHolder",
                "delta",
                "unit",
                "kind",
                "stockBalance",
                "evidence",
            ],
            &["fromChapter"],
        )?;
        let tv = Value::Object(tr_map);
        let from_ch = optional_int_in_range(&tv, tool, "fromChapter", 1, PLANNING_MAX_CHAPTER_NUM)?
            .ok_or_else(|| {
                ToolError::invalid_params(format!("{tool}: {prefix}.transfer 缺少 `fromChapter`"))
            })?;
        let mut tr_out = json!({ "fromChapter": from_ch });
        if let Some(fh) = optional_string_max(&tv, tool, "fromHolder", MAX_SHORT_TEXT)? {
            tr_out["fromHolder"] = json!(fh);
        }
        if let Some(th) = optional_string_max(&tv, tool, "toHolder", MAX_SHORT_TEXT)? {
            tr_out["toHolder"] = json!(th);
        }
        if let Some(delta) = validate_optional_finite_number(&tv, tool, "delta")? {
            tr_out["delta"] = json!(delta);
        }
        if let Some(u) = optional_string_max(&tv, tool, "unit", 64)? {
            tr_out["unit"] = json!(u);
        }
        if let Some(kind) = optional_enum(&tv, tool, "kind", &TRANSFER_KINDS)? {
            tr_out["kind"] = json!(kind);
        }
        if let Some(sb) = validate_optional_finite_number(&tv, tool, "stockBalance")? {
            tr_out["stockBalance"] = json!(sb);
        }
        if let Some(ev) = optional_string_max(&tv, tool, "evidence", MAX_LONG_TEXT)? {
            tr_out["evidence"] = json!(ev);
        }
        out["transfer"] = tr_out;
    }

    Ok(out)
}

/// `planning.upsert_resource_ledger` —— 增量补录/更新物品资源归属与数量台账（`.novel/resource-ledger.json`）。
pub struct PlanningUpsertResourceLedgerTool;

impl McpTool for PlanningUpsertResourceLedgerTool {
    fn name(&self) -> &'static str {
        "planning.upsert_resource_ledger"
    }

    fn description(&self) -> &'static str {
        "Project write: upsert one item/resource ledger entry (item + currentHolder/acquiredChapter/unit/currentBalance/transfer) or a batch via `entries` into .novel/resource-ledger.json. Automatically tags source='mcp' so subsequent projection rebuilds preserve the entries."
    }

    fn input_schema(&self) -> Value {
        let transfer_schema = json!({
            "type": "object",
            "properties": {
                "fromChapter": { "type": "integer", "minimum": 1, "maximum": PLANNING_MAX_CHAPTER_NUM },
                "fromHolder": { "type": "string", "maxLength": MAX_SHORT_TEXT },
                "toHolder": { "type": "string", "maxLength": MAX_SHORT_TEXT },
                "delta": { "type": "number" },
                "unit": { "type": "string", "maxLength": 64 },
                "kind": { "type": "string", "enum": TRANSFER_KINDS },
                "stockBalance": { "type": "number" },
                "evidence": { "type": "string", "maxLength": MAX_LONG_TEXT }
            },
            "required": ["fromChapter"],
            "additionalProperties": false
        });
        let entry_schema = json!({
            "type": "object",
            "properties": {
                "item": { "type": "string", "minLength": 1, "maxLength": MAX_SHORT_TEXT },
                "currentHolder": { "type": "string", "maxLength": MAX_SHORT_TEXT },
                "acquiredChapter": { "type": "integer", "minimum": 1, "maximum": PLANNING_MAX_CHAPTER_NUM },
                "transferredFrom": { "type": "string", "maxLength": MAX_SHORT_TEXT },
                "unit": { "type": "string", "maxLength": 64 },
                "currentBalance": { "type": "number" },
                "lastAuditedChapter": { "type": "integer", "minimum": 1, "maximum": PLANNING_MAX_CHAPTER_NUM },
                "canonicalKey": { "type": "string", "maxLength": MAX_SHORT_TEXT },
                "aliases": { "type": "array", "maxItems": 30, "items": { "type": "string", "maxLength": MAX_SHORT_TEXT } },
                "transfer": transfer_schema
            },
            "required": ["item"],
            "additionalProperties": false
        });
        with_lease_schema_properties(json!({
            "type": "object",
            "properties": {
                "item": { "type": "string", "minLength": 1, "maxLength": MAX_SHORT_TEXT, "description": "Single-entry mode: canonical item/resource name" },
                "currentHolder": { "type": "string", "maxLength": MAX_SHORT_TEXT },
                "acquiredChapter": { "type": "integer", "minimum": 1, "maximum": PLANNING_MAX_CHAPTER_NUM },
                "transferredFrom": { "type": "string", "maxLength": MAX_SHORT_TEXT },
                "unit": { "type": "string", "maxLength": 64 },
                "currentBalance": { "type": "number" },
                "lastAuditedChapter": { "type": "integer", "minimum": 1, "maximum": PLANNING_MAX_CHAPTER_NUM },
                "canonicalKey": { "type": "string", "maxLength": MAX_SHORT_TEXT },
                "aliases": { "type": "array", "maxItems": 30, "items": { "type": "string", "maxLength": MAX_SHORT_TEXT } },
                "transfer": transfer_schema,
                "entries": {
                    "type": "array",
                    "minItems": 1,
                    "maxItems": MAX_BATCH_ITEMS,
                    "items": entry_schema,
                    "description": "Batch mode: array of 1..=100 resource entries"
                }
            },
            "additionalProperties": false
        }))
    }

    fn required_scope(&self) -> SessionScope {
        SessionScope::Project
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        let tool = self.name();
        let build = (|| -> Result<Value, ToolError> {
            let mut map = normalize_strict_lease_object_args(
                args,
                tool,
                &[
                    "item",
                    "currentHolder",
                    "acquiredChapter",
                    "transferredFrom",
                    "unit",
                    "currentBalance",
                    "lastAuditedChapter",
                    "canonicalKey",
                    "aliases",
                    "transfer",
                    "entries",
                ],
                &[],
            )?;
            let lease_holder = map.remove("leaseHolder");
            let lease_etag = map.remove("leaseEtag");
            let normalized = Value::Object(map);
            let mut params = json!({ "action": "upsert_resource_ledger" });
            if let Some(v) = lease_holder {
                params["leaseHolder"] = v;
            }
            if let Some(v) = lease_etag {
                params["leaseEtag"] = v;
            }
            if let Some(entries_val) = normalized.get("entries") {
                let arr = entries_val.as_array().ok_or_else(|| {
                    ToolError::invalid_params(format!("{tool}: `entries` 必须是对象数组"))
                })?;
                if arr.is_empty() || arr.len() > MAX_BATCH_ITEMS {
                    return Err(ToolError::invalid_params(format!(
                        "{tool}: `entries` 数量须在 1..={MAX_BATCH_ITEMS} 之间"
                    )));
                }
                let mut validated = Vec::with_capacity(arr.len());
                for (idx, item) in arr.iter().enumerate() {
                    validated.push(validate_resource_entry_object(
                        item,
                        tool,
                        &format!("entries[{idx}]"),
                    )?);
                }
                params["entries"] = Value::Array(validated);
            } else {
                let single = validate_resource_entry_object(&normalized, tool, "entry")?;
                params["entries"] = Value::Array(vec![single]);
            }
            Ok(params)
        })();
        match build {
            Ok(params) => Box::pin(async move {
                ctx.bridge_query(StateQuery::new("steward-planning-write").with_params(params))
                    .await
            }),
            Err(e) => Box::pin(async move { Err(e) }),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mcp_server::protocol::INVALID_PARAMS;
    use crate::mcp_server::state_bridge::{BridgeOutcome, StateBridgeState};
    use std::sync::Arc;

    fn mock_ctx() -> ToolContext {
        let bridge = StateBridgeState::new();
        let bridge_clone = bridge.clone();
        let mut ctx = ToolContext::for_test();
        ctx.bridge = bridge;
        ctx.emit_event = Some(Arc::new(move |_event, payload| {
            let id = payload["id"].as_str().expect("id").to_string();
            let outcome = BridgeOutcome {
                ok: true,
                value: Some(json!({
                    "op": payload["op"],
                    "params": payload["params"]
                })),
                error: None,
            };
            assert!(bridge_clone.resolve(&id, outcome));
            Ok(())
        }));
        ctx
    }

    #[tokio::test]
    async fn emotional_arc_tool_validates_and_forwards_single_and_batch() {
        let ctx = mock_ctx();
        assert_eq!(
            PlanningUpsertEmotionalArcTool.required_scope(),
            SessionScope::Project
        );
        for bad in [
            json!({}),
            json!({ "character": "周守业", "chapterNumber": 1, "emotion": "警觉", "intensity": 1.5 }),
            json!({ "beats": [] }),
        ] {
            let err = PlanningUpsertEmotionalArcTool
                .call(&ctx, &bad)
                .await
                .unwrap_err();
            assert_eq!(err.code, INVALID_PARAMS, "bad={bad}");
        }

        let res = PlanningUpsertEmotionalArcTool
            .call(
                &ctx,
                &json!({
                    "character": "周守业",
                    "chapterNumber": 5,
                    "emotion": "警觉",
                    "intensity": 0.75,
                    "trigger": "察觉账册异常"
                }),
            )
            .await
            .expect("ok");
        assert_eq!(res["op"], "steward-planning-write");
        assert_eq!(res["params"]["action"], "upsert_emotional_arc");
        assert_eq!(res["params"]["beats"][0]["character"], "周守业");
    }

    #[tokio::test]
    async fn resource_ledger_tool_validates_and_forwards_single_and_batch() {
        let ctx = mock_ctx();
        assert_eq!(
            PlanningUpsertResourceLedgerTool.required_scope(),
            SessionScope::Project
        );
        for bad in [
            json!({}),
            json!({ "entries": [] }),
            json!({ "item": "灵石", "transfer": { "fromChapter": 1, "kind": "invalid" } }),
        ] {
            let err = PlanningUpsertResourceLedgerTool
                .call(&ctx, &bad)
                .await
                .unwrap_err();
            assert_eq!(err.code, INVALID_PARAMS, "bad={bad}");
        }

        let res = PlanningUpsertResourceLedgerTool
            .call(
                &ctx,
                &json!({
                    "item": "下品灵石",
                    "currentHolder": "周守业",
                    "acquiredChapter": 3,
                    "unit": "枚",
                    "currentBalance": 120,
                    "transfer": {
                        "fromChapter": 3,
                        "fromHolder": "外门执事",
                        "toHolder": "周守业",
                        "delta": 120,
                        "kind": "gain"
                    }
                }),
            )
            .await
            .expect("ok");
        assert_eq!(res["op"], "steward-planning-write");
        assert_eq!(res["params"]["action"], "upsert_resource_ledger");
        assert_eq!(res["params"]["entries"][0]["item"], "下品灵石");
    }
}
