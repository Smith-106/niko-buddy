// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! 批量事务型冷启动导入工具（`bulk.seed_planning_graph`、`chapter.batch_import_verified`）。
//!
//! 安全不变量：
//! - `bulk.seed_planning_graph`：归属 `SessionScope::Project`，对 `ToolProfile::Reviewer` 严格隐藏；
//!   仅写入规划期数据（大纲/角色/世界/实体/伏笔/支线/场景节拍/时间线/角色状态），单次上限 2 MiB。
//! - `chapter.batch_import_verified`：归属 `SessionScope::Full`，对 `ToolProfile::Reviewer` 与
//!   `ToolProfile::Architect` 严格隐藏；写前/写后强制落不可关闭 append-only 审计日志（C-008），
//!   单次上限与 MCP HTTP 传输上限（`MAX_BODY_BYTES = 4 MiB`）保持一致。

use serde_json::{json, Value};

use crate::mcp_server::registry::{McpTool, ToolError};
use crate::mcp_server::session::SessionScope;
use crate::mcp_server::state_bridge::StateQuery;

use super::formal_commit::append_formal_commit_audit;
use super::shared::{
    normalize_strict_lease_object_args, optional_bool, with_lease_schema_properties, ToolContext,
    ToolFuture, PLANNING_FORESHADOWING_STATUSES, PLANNING_MAX_CHAPTER_NUM, PLANNING_MAX_VOLUME_NUM,
    PLANNING_SUBPLOT_STATUSES, PLANNING_WORLD_LAYERS,
};

const BULK_FORESHADOWING_HORIZONS: [&str; 4] = ["micro", "arc", "volume", "epic"];
const BULK_SCENE_FUNCTIONS: [&str; 7] = [
    "hook",
    "escalation",
    "turning",
    "payoff",
    "foreshadow",
    "transition",
    "cliffhanger",
];
const BULK_CHRONICLE_IMPORTANCE: [&str; 3] = ["minor", "major", "turning_point"];

const MAX_BULK_SEED_BYTES: usize = 2 * 1024 * 1024;
/// Aligns with `crate::mcp_server::MAX_BODY_BYTES` (4 MiB) so payloads never exceed HTTP transport limit (#164.7c).
const MAX_BATCH_IMPORT_BYTES: usize = crate::mcp_server::MAX_BODY_BYTES;
const MAX_BATCH_CHAPTERS: usize = 100;

const BULK_SEED_FIELDS: &[&str] = &[
    "dryRun",
    "characters",
    "entities",
    "outlines",
    "worldSections",
    "foreshadowing",
    "subplots",
    "sceneBeats",
    "storylines",
    "chronicle",
    "characterStates",
];

fn validate_optional_object_array(
    obj: &serde_json::Map<String, Value>,
    tool: &str,
    field: &str,
    max_items: usize,
) -> Result<(), ToolError> {
    let Some(raw) = obj.get(field) else {
        return Ok(());
    };
    let arr = raw
        .as_array()
        .ok_or_else(|| ToolError::invalid_params(format!("{tool}: `{field}` 必须是对象数组")))?;
    if arr.len() > max_items {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `{field}` 最多允许 {max_items} 条"
        )));
    }
    for (idx, item) in arr.iter().enumerate() {
        if !item.is_object() {
            return Err(ToolError::invalid_params(format!(
                "{tool}: `{field}[{idx}]` 必须是对象"
            )));
        }
    }
    Ok(())
}

fn relationship_item_schema() -> Value {
    json!({
        "type": "object",
        "required": ["target", "relation"],
        "properties": {
            "target": { "type": "string", "minLength": 1, "maxLength": 80 },
            "relation": { "type": "string", "minLength": 1, "maxLength": 32 },
            "note": { "type": "string", "maxLength": 160 }
        },
        "additionalProperties": false
    })
}

fn bulk_seed_entity_and_world_schemas() -> (Value, Value, Value, Value) {
    let characters = json!({
        "type": "array",
        "maxItems": 200,
        "description": "Character cards (fields match character.upsert: name, role, desire, flaw, summary?, aliases?, relationships?)",
        "items": {
            "type": "object",
            "properties": {
                "name": { "type": "string", "minLength": 1, "maxLength": 80 },
                "role": { "type": "string", "enum": ["protagonist", "antagonist", "supporting"] },
                "desire": { "type": "string" },
                "flaw": { "type": "string" },
                "summary": { "type": "string", "maxLength": 4000 },
                "aliases": { "type": "array", "maxItems": 20, "items": { "type": "string", "minLength": 1, "maxLength": 64 } },
                "relationships": { "type": "array", "maxItems": 64, "items": relationship_item_schema() }
            },
            "additionalProperties": false
        }
    });
    let entities = json!({
        "type": "array",
        "maxItems": 200,
        "description": "Non-character wiki entities (fields match entity.upsert: entityType, name, summary, aliases?, details?, relationships?)",
        "items": {
            "type": "object",
            "properties": {
                "entityType": { "type": "string", "enum": ["location", "organization", "faction", "item", "event", "concept"] },
                "name": { "type": "string", "minLength": 1, "maxLength": 80 },
                "summary": { "type": "string", "minLength": 1, "maxLength": 4000 },
                "aliases": { "type": "array", "maxItems": 20, "items": { "type": "string", "minLength": 1, "maxLength": 64 } },
                "details": { "type": "array", "maxItems": 40, "items": { "type": "string", "minLength": 1, "maxLength": 500 } },
                "relationships": { "type": "array", "maxItems": 64, "items": relationship_item_schema() }
            },
            "additionalProperties": false
        }
    });
    let outlines = json!({
        "type": "array",
        "maxItems": 200,
        "description": "Advisory outline entries (not written directly by bulk_seed; returns a warning directing callers to use outline.write for version-checked outline persistence).",
        "items": {
            "type": "object",
            "properties": {
                "filename": { "type": "string", "minLength": 1, "maxLength": 200 },
                "title": { "type": "string", "minLength": 1, "maxLength": 200 },
                "volumeNumber": { "type": "integer", "minimum": 1, "maximum": PLANNING_MAX_VOLUME_NUM },
                "content": { "type": "string" }
            },
            "additionalProperties": true
        }
    });
    let world_sections = json!({
        "type": "array",
        "maxItems": 200,
        "description": "World blueprint sections (fields match world.upsert_section: worldType?, layer?, items?, mode?, realityPolicy?, axiomsStructured?, powerSystems?, locations?, planes?)",
        "items": {
            "type": "object",
            "properties": {
                "worldType": { "type": "string" },
                "layer": { "type": "string", "enum": PLANNING_WORLD_LAYERS },
                "items": { "type": "array", "items": { "type": "string" } },
                "mode": { "type": "string", "enum": ["merge"] },
                "realityPolicy": { "type": "object" },
                "axiomsStructured": { "type": "array", "items": { "type": "object" } },
                "powerSystems": { "type": "array", "items": { "type": "object" } },
                "locations": { "type": "array", "items": { "type": "object" } },
                "planes": { "type": "array", "items": { "type": "object" } }
            },
            "additionalProperties": false
        }
    });
    (characters, entities, outlines, world_sections)
}

fn bulk_seed_narrative_ledger_schemas() -> (Value, Value, Value) {
    let foreshadowing = json!({
        "type": "array",
        "maxItems": 200,
        "description": "Foreshadowing tracker items (fields match foreshadowing.upsert; uses `name` and `horizon`, does NOT accept `importance`).",
        "items": {
            "type": "object",
            "properties": {
                "id": { "type": "string", "minLength": 1, "maxLength": 128 },
                "name": { "type": "string", "minLength": 1, "maxLength": 200 },
                "description": { "type": "string", "maxLength": 2000 },
                "status": { "type": "string", "enum": PLANNING_FORESHADOWING_STATUSES },
                "plantedChapter": { "type": "integer", "minimum": 1, "maximum": PLANNING_MAX_CHAPTER_NUM },
                "advancedChapters": { "type": "array", "maxItems": 200, "items": { "type": "integer", "minimum": 1, "maximum": PLANNING_MAX_CHAPTER_NUM } },
                "resolvedChapter": { "type": "integer", "minimum": 1, "maximum": PLANNING_MAX_CHAPTER_NUM },
                "relatedCharacters": { "type": "array", "maxItems": 100, "items": { "type": "string", "minLength": 1, "maxLength": 128 } },
                "relatedEvents": { "type": "array", "maxItems": 100, "items": { "type": "string", "minLength": 1, "maxLength": 200 } },
                "notes": { "type": "string", "maxLength": 2000 },
                "horizon": { "type": "string", "enum": BULK_FORESHADOWING_HORIZONS },
                "targetVolume": { "type": "integer", "minimum": 1, "maximum": 10000 },
                "targetPayoffRange": { "type": "array", "minItems": 2, "maxItems": 2, "items": { "type": "integer", "minimum": 1, "maximum": PLANNING_MAX_CHAPTER_NUM } },
                "nextTouchChapter": { "type": "integer", "minimum": 1, "maximum": PLANNING_MAX_CHAPTER_NUM }
            },
            "additionalProperties": false
        }
    });
    let subplots = json!({
        "type": "array",
        "maxItems": 200,
        "description": "Subplot board items (fields match subplot.upsert: id?, title, status?, startChapter?, resolvedChapter?, lastSeenChapter?, targetResolutionChapter?, abandoned?, relatedCharacters?, summary?, progressEntry?, progress?, notes?)",
        "items": {
            "type": "object",
            "properties": {
                "id": { "type": "string", "minLength": 1, "maxLength": 128 },
                "title": { "type": "string", "minLength": 1, "maxLength": 200 },
                "status": { "type": "string", "enum": PLANNING_SUBPLOT_STATUSES },
                "startChapter": { "type": "integer", "minimum": 1, "maximum": PLANNING_MAX_CHAPTER_NUM },
                "resolvedChapter": { "type": "integer", "minimum": 1, "maximum": PLANNING_MAX_CHAPTER_NUM },
                "lastSeenChapter": { "type": "integer", "minimum": 1, "maximum": PLANNING_MAX_CHAPTER_NUM },
                "targetResolutionChapter": { "type": "integer", "minimum": 1, "maximum": PLANNING_MAX_CHAPTER_NUM },
                "abandoned": { "type": "boolean" },
                "relatedCharacters": { "type": "array", "maxItems": 100, "items": { "type": "string", "minLength": 1, "maxLength": 128 } },
                "summary": { "type": "string", "maxLength": 2000 },
                "progressEntry": { "type": "string", "minLength": 1, "maxLength": 1000 },
                "progress": { "type": "array", "maxItems": 200, "items": { "type": "string", "minLength": 1, "maxLength": 1000 } },
                "notes": { "type": "string", "maxLength": 2000 }
            },
            "additionalProperties": false
        }
    });
    let storylines = json!({
        "type": "array",
        "maxItems": 200,
        "description": "Storyline lanes (fields match planning.upsert_storyline: requires `id` or `title` — uses `title`, NOT `name`).",
        "items": {
            "type": "object",
            "properties": {
                "id": { "type": "string" },
                "title": { "type": "string" },
                "status": { "type": "string", "enum": PLANNING_SUBPLOT_STATUSES },
                "startChapter": { "type": "integer", "minimum": 1, "maximum": PLANNING_MAX_CHAPTER_NUM },
                "targetResolutionChapter": { "type": "integer", "minimum": 1, "maximum": PLANNING_MAX_CHAPTER_NUM },
                "resolvedChapter": { "type": "integer", "minimum": 1, "maximum": PLANNING_MAX_CHAPTER_NUM },
                "lastSeenChapter": { "type": "integer", "minimum": 1, "maximum": PLANNING_MAX_CHAPTER_NUM },
                "relatedCharacters": { "type": "array", "items": { "type": "string" } },
                "summary": { "type": "string" },
                "progressNote": { "type": "string" },
                "notes": { "type": "string" },
                "abandoned": { "type": "boolean" }
            },
            "additionalProperties": false
        }
    });
    (foreshadowing, subplots, storylines)
}

fn bulk_seed_beats_and_state_schemas() -> (Value, Value, Value) {
    let scene_beats = json!({
        "type": "array",
        "maxItems": 200,
        "description": "6-element scene beats (fields match planning.upsert_scene_beat; `chapterNumber` required).",
        "items": {
            "type": "object",
            "properties": {
                "chapterNumber": { "type": "integer", "minimum": 1, "maximum": PLANNING_MAX_CHAPTER_NUM },
                "volumeNumber": { "type": "integer", "minimum": 1, "maximum": PLANNING_MAX_VOLUME_NUM },
                "chapterTitle": { "type": "string" },
                "chapterGoal": { "type": "string" },
                "beatId": { "type": "string" },
                "title": { "type": "string" },
                "entryState": { "type": "string" },
                "goal": { "type": "string" },
                "keyChoice": { "type": "string" },
                "consequence": { "type": "string" },
                "exitState": { "type": "string" },
                "sceneFunction": { "type": "string", "enum": BULK_SCENE_FUNCTIONS },
                "pov": { "type": "string" },
                "characters": { "type": "array", "items": { "type": "string" } },
                "targetWords": { "type": "integer", "minimum": 1, "maximum": 50000 }
            },
            "additionalProperties": false
        }
    });
    let chronicle = json!({
        "type": "array",
        "maxItems": 200,
        "description": "Story chronicle timeline events (fields match planning.upsert_chronicle: chapterNumber, event, eventKey?, calendarLabel?, era?, importance?).",
        "items": {
            "type": "object",
            "properties": {
                "chapterNumber": { "type": "integer", "minimum": 1, "maximum": PLANNING_MAX_CHAPTER_NUM },
                "event": { "type": "string" },
                "eventKey": { "type": "string", "minLength": 1, "maxLength": 120 },
                "calendarLabel": { "type": "string" },
                "era": { "type": "string" },
                "importance": { "type": "string", "enum": BULK_CHRONICLE_IMPORTANCE }
            },
            "additionalProperties": false
        }
    });
    let character_states = json!({
        "type": "array",
        "maxItems": 200,
        "description": "Character state & ledger snapshots (fields match planning.upsert_character_state: characterName required).",
        "items": {
            "type": "object",
            "properties": {
                "characterName": { "type": "string" },
                "chapterNumber": { "type": "integer", "minimum": 1, "maximum": PLANNING_MAX_CHAPTER_NUM },
                "currentLocation": { "type": "string" },
                "status": { "type": "string" },
                "equipment": { "type": "array", "items": { "type": "string" } },
                "abilities": { "type": "array", "items": { "type": "string" } },
                "realm": { "type": "string" },
                "stage": { "type": "string" },
                "system": { "type": "string" },
                "bottleneck": { "type": "string" },
                "powerNote": { "type": "string" },
                "note": { "type": "string" },
                "itemName": { "type": "string" },
                "canonicalKey": { "type": "string", "minLength": 1, "maxLength": 120 },
                "itemBalance": { "type": "number" },
                "itemUnit": { "type": "string" },
                "isAlive": { "type": "boolean" },
                "deathChapter": { "type": "integer", "minimum": 1, "maximum": PLANNING_MAX_CHAPTER_NUM },
                "overwriteFuture": { "type": "boolean" },
                "pruneFutureAfterChapter": { "type": "integer", "minimum": 0, "maximum": PLANNING_MAX_CHAPTER_NUM }
            },
            "additionalProperties": false
        }
    });
    (scene_beats, chronicle, character_states)
}

/// `bulk.seed_planning_graph` —— 事务型冷启动批量写入规划图谱（支持 `dryRun` 预检与失败逆序回滚）。
pub struct BulkSeedPlanningGraphTool;

impl McpTool for BulkSeedPlanningGraphTool {
    fn name(&self) -> &'static str {
        "bulk.seed_planning_graph"
    }

    fn description(&self) -> &'static str {
        "Transactional bulk cold-start planning graph seeder (characters, entities, outlines, worldSections, foreshadowing, subplots, sceneBeats, storylines, chronicle, characterStates). Pre-validates all items before mutating, supports dryRun, and rolls back in reverse order on failure. Project scope (hidden from Reviewer)."
    }

    fn required_scope(&self) -> SessionScope {
        SessionScope::Project
    }

    fn input_schema(&self) -> Value {
        let (characters, entities, outlines, world_sections) = bulk_seed_entity_and_world_schemas();
        let (foreshadowing, subplots, storylines) = bulk_seed_narrative_ledger_schemas();
        let (scene_beats, chronicle, character_states) = bulk_seed_beats_and_state_schemas();
        with_lease_schema_properties(json!({
            "type": "object",
            "properties": {
                "dryRun": { "type": "boolean", "description": "Validate payload only without writing to disk (default: false)." },
                "characters": characters,
                "entities": entities,
                "outlines": outlines,
                "worldSections": world_sections,
                "foreshadowing": foreshadowing,
                "subplots": subplots,
                "sceneBeats": scene_beats,
                "storylines": storylines,
                "chronicle": chronicle,
                "characterStates": character_states,
                "leaseHolder": { "type": "string", "minLength": 1, "maxLength": 128, "description": "Optional resource lease holder ID for multi-agent write lock verification" },
                "leaseEtag": { "type": "string", "minLength": 1, "maxLength": 128, "description": "Optional resource lease ETag returned by ops.lease (acquire)" }
            },
            "additionalProperties": false
        }))
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        let tool = self.name();
        let normalized = match normalize_strict_lease_object_args(args, tool, BULK_SEED_FIELDS, &[])
        {
            Ok(m) => m,
            Err(e) => return Box::pin(async move { Err(e) }),
        };
        let validation = (|| -> Result<Value, ToolError> {
            let payload_val = Value::Object(normalized.clone());
            let byte_len = serde_json::to_vec(&payload_val)
                .map(|b| b.len())
                .unwrap_or(usize::MAX);
            if byte_len > MAX_BULK_SEED_BYTES {
                return Err(ToolError::invalid_params(format!(
                    "{tool}: 请求体超出 2 MiB 上限（{byte_len} bytes）"
                )));
            }
            let _ = optional_bool(&payload_val, tool, "dryRun")?;
            let mut total_items = 0usize;
            for field in &BULK_SEED_FIELDS[1..] {
                validate_optional_object_array(&normalized, tool, field, 200)?;
                if let Some(arr) = normalized.get(*field).and_then(Value::as_array) {
                    total_items += arr.len();
                }
            }
            if total_items == 0 {
                return Err(ToolError::invalid_params(format!(
                    "{tool}: 至少需要提供一个非空规划集合字段"
                )));
            }
            Ok(payload_val)
        })();

        match validation {
            Ok(params) => Box::pin(async move {
                ctx.bridge_query(StateQuery::new("bulk-seed-planning-graph").with_params(params))
                    .await
            }),
            Err(e) => Box::pin(async move { Err(e) }),
        }
    }
}

/// `chapter.batch_import_verified` —— Full 权限事务型批量导入已核验章节与可选快照（写前/写后强制审计）。
pub struct ChapterBatchImportVerifiedTool;

impl McpTool for ChapterBatchImportVerifiedTool {
    fn name(&self) -> &'static str {
        "chapter.batch_import_verified"
    }

    fn description(&self) -> &'static str {
        "Transactional batch import of pre-verified chapters with optional snapshot commits. Requires Full scope (hidden from Reviewer and Architect). Pre-validates chapter payloads, enforces append-only audit logs before and after writes, supports dryRun, and rolls back in reverse order on error."
    }

    fn required_scope(&self) -> SessionScope {
        SessionScope::Full
    }

    fn input_schema(&self) -> Value {
        with_lease_schema_properties(json!({
            "type": "object",
            "properties": {
                "dryRun": { "type": "boolean", "description": "Validate payload only without modifying formal chapters (default: false)." },
                "overwriteExisting": { "type": "boolean", "description": "Allow replacing existing chapters when true (default: false)." },
                "commitSnapshots": { "type": "boolean", "description": "Commit inline chapter snapshots via commitPreparedChapterIngest when provided (default: true)." },
                "chapters": {
                    "type": "array",
                    "minItems": 1,
                    "maxItems": MAX_BATCH_CHAPTERS,
                    "items": {
                        "type": "object",
                        "properties": {
                            "chapterNumber": { "type": "integer", "minimum": 1, "maximum": 10000 },
                            "title": { "type": "string", "minLength": 1, "maxLength": 200 },
                            "content": { "type": "string", "minLength": 1 },
                            "expectedSha256": { "type": "string" },
                            "snapshot": { "type": "object" }
                        },
                        "required": ["chapterNumber", "title", "content"],
                        "additionalProperties": false
                    }
                }
            },
            "required": ["chapters"],
            "additionalProperties": false
        }))
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        let tool = self.name();
        let normalized = match normalize_strict_lease_object_args(
            args,
            tool,
            &[
                "dryRun",
                "overwriteExisting",
                "commitSnapshots",
                "chapters",
                "leaseHolder",
                "leaseEtag",
            ],
            &["chapters"],
        ) {
            Ok(m) => m,
            Err(e) => return Box::pin(async move { Err(e) }),
        };
        let validation = (|| -> Result<(Value, bool, usize, String), ToolError> {
            let payload_val = Value::Object(normalized.clone());
            let encoded = serde_json::to_vec(&payload_val)
                .map_err(|e| ToolError::invalid_params(format!("{tool}: JSON 序列化失败: {e}")))?;
            if encoded.len() > MAX_BATCH_IMPORT_BYTES {
                return Err(ToolError::invalid_params(format!(
                    "{tool}: 请求体超出 4 MiB 上限（{} bytes）",
                    encoded.len()
                )));
            }
            let dry_run = optional_bool(&payload_val, tool, "dryRun")?.unwrap_or(false);
            let _ = optional_bool(&payload_val, tool, "overwriteExisting")?;
            let _ = optional_bool(&payload_val, tool, "commitSnapshots")?;
            let chapters = normalized
                .get("chapters")
                .and_then(Value::as_array)
                .ok_or_else(|| {
                    ToolError::invalid_params(format!("{tool}: `chapters` 必须是数组"))
                })?;
            if chapters.is_empty() || chapters.len() > MAX_BATCH_CHAPTERS {
                return Err(ToolError::invalid_params(format!(
                    "{tool}: `chapters` 数量必须在 1..={MAX_BATCH_CHAPTERS} 之间"
                )));
            }
            let mut seen = std::collections::HashSet::new();
            for (idx, item) in chapters.iter().enumerate() {
                let obj = item.as_object().ok_or_else(|| {
                    ToolError::invalid_params(format!("{tool}: `chapters[{idx}]` 必须是对象"))
                })?;
                let ch_num = obj
                    .get("chapterNumber")
                    .and_then(Value::as_u64)
                    .filter(|&n| (1..=10_000).contains(&n))
                    .ok_or_else(|| {
                        ToolError::invalid_params(format!(
                            "{tool}: `chapters[{idx}].chapterNumber` 必须是 1..=10000 的整数"
                        ))
                    })?;
                if !seen.insert(ch_num) {
                    return Err(ToolError::invalid_params(format!(
                        "{tool}: `chapters` 包含重复章号 {ch_num}"
                    )));
                }
                let title = obj
                    .get("title")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .unwrap_or("");
                if title.is_empty() || title.contains('\0') || title.chars().count() > 200 {
                    return Err(ToolError::invalid_params(format!(
                        "{tool}: `chapters[{idx}].title` 须为 1..=200 字符的非空字符串"
                    )));
                }
                let content = obj.get("content").and_then(Value::as_str).unwrap_or("");
                if content.trim().is_empty() || content.contains('\0') {
                    return Err(ToolError::invalid_params(format!(
                        "{tool}: `chapters[{idx}].content` 不可为空或含空字节"
                    )));
                }
            }
            let digest = crate::mcp_server::writes::sha256_hex(&encoded);
            Ok((payload_val, dry_run, chapters.len(), digest))
        })();

        match validation {
            Ok((params, dry_run, count, digest)) => Box::pin(async move {
                let label = format!("batch_import:{count}");
                if !dry_run {
                    let project_path = ctx.project_path().await?;
                    let intent_proj = project_path.clone();
                    let intent_label = label.clone();
                    let intent_digest = digest.clone();
                    tokio::task::spawn_blocking(move || {
                        append_formal_commit_audit(
                            &intent_proj,
                            "chapter.batch_import_verified",
                            "batch_import_intent",
                            &intent_label,
                            "none",
                            &intent_digest,
                        )
                    })
                    .await
                    .map_err(|e| {
                        ToolError::internal(format!("batch_import audit task failed: {e}"))
                    })??;
                    let res = ctx
                        .bridge_query(
                            StateQuery::new("chapter-batch-import-verified")
                                .with_params(params)
                                .with_timeout(
                                    crate::mcp_server::state_bridge::BATCH_COMMIT_TIMEOUT,
                                ),
                        )
                        .await;
                    let after_hash = match &res {
                        Ok(val) if val.get("ok").and_then(Value::as_bool) == Some(false) => {
                            format!("rollback:{digest}")
                        }
                        Ok(_) => format!("ok:{digest}"),
                        Err(_) => format!("err:{digest}"),
                    };
                    let result_proj = project_path;
                    let result_label = label;
                    let result_digest = digest;
                    let _ = tokio::task::spawn_blocking(move || {
                        append_formal_commit_audit(
                            &result_proj,
                            "chapter.batch_import_verified",
                            "batch_import_result",
                            &result_label,
                            &result_digest,
                            &after_hash,
                        )
                    })
                    .await;
                    res
                } else {
                    ctx.bridge_query(
                        StateQuery::new("chapter-batch-import-verified").with_params(params),
                    )
                    .await
                }
            }),
            Err(e) => Box::pin(async move { Err(e) }),
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use super::*;
    use crate::mcp_server::protocol::INVALID_PARAMS;
    use crate::mcp_server::session::ToolProfile;
    use crate::mcp_server::state_bridge::{BridgeOutcome, StateBridgeState};
    use crate::mcp_server::tools::build_registry;
    use crate::mcp_server::writes;

    fn ctx_with_bridge<F>(project_path: &str, handler: F) -> ToolContext
    where
        F: Fn(&Value) -> BridgeOutcome + Send + Sync + 'static,
    {
        let bridge = StateBridgeState::new();
        let bridge_clone = bridge.clone();
        let proj = project_path.to_string();
        let mut ctx = ToolContext::for_test();
        ctx.bridge = bridge;
        ctx.emit_event = Some(Arc::new(move |_event, payload| {
            let id = payload["id"].as_str().expect("id").to_string();
            let outcome = match payload["op"].as_str() {
                Some("bulk-seed-planning-graph") | Some("chapter-batch-import-verified") => {
                    handler(&payload)
                }
                _ => BridgeOutcome {
                    ok: true,
                    value: Some(json!({ "projectPath": proj })),
                    error: None,
                },
            };
            assert!(bridge_clone.resolve(&id, outcome));
            Ok(())
        }));
        ctx
    }

    #[tokio::test]
    async fn bulk_seed_planning_graph_validates_scope_args_and_dispatches() {
        let reg = build_registry();
        assert_eq!(
            reg.required_scope("planning.upsert"),
            Some(SessionScope::Project)
        );
        assert!(
            !ToolProfile::Reviewer.allows("planning.upsert"),
            "Reviewer must never see planning.upsert"
        );
        assert_eq!(
            reg.resolve_call("bulk.seed_planning_graph", &json!({}))
                .expect("legacy alias")
                .0
                .name(),
            "planning.upsert"
        );

        let proj = std::env::temp_dir().join(format!(
            "niko-buddy-bulk-seed-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&proj).expect("mkdir proj");
        let proj_str = proj.to_string_lossy().to_string();

        let seen = Arc::new(std::sync::Mutex::new(Vec::<Value>::new()));
        let seen_clone = Arc::clone(&seen);
        let ctx = ctx_with_bridge(&proj_str, move |payload| {
            assert_eq!(payload["op"], "bulk-seed-planning-graph");
            seen_clone.lock().unwrap().push(payload.clone());
            BridgeOutcome {
                ok: true,
                value: Some(json!({ "ok": true, "totalPlanned": 1 })),
                error: None,
            }
        });

        // Empty collections -> INVALID_PARAMS
        let err = BulkSeedPlanningGraphTool
            .call(&ctx, &json!({}))
            .await
            .expect_err("empty collections must fail");
        assert_eq!(err.code, INVALID_PARAMS);

        // Non-object array element -> INVALID_PARAMS
        let err2 = BulkSeedPlanningGraphTool
            .call(&ctx, &json!({ "characters": ["not-an-object"] }))
            .await
            .expect_err("non-object element must fail");
        assert_eq!(err2.code, INVALID_PARAMS);

        // dryRun + normal dispatch
        let dry = BulkSeedPlanningGraphTool
            .call(
                &ctx,
                &json!({ "dryRun": true, "characters": [{ "name": "林舟" }] }),
            )
            .await
            .expect("dryRun ok");
        assert_eq!(dry["ok"], true);
        let live = BulkSeedPlanningGraphTool
            .call(&ctx, &json!({ "characters": [{ "name": "林舟" }] }))
            .await
            .expect("live dispatch ok");
        assert_eq!(live["ok"], true);
        assert_eq!(seen.lock().unwrap().len(), 2);

        let _ = std::fs::remove_dir_all(&proj);
    }

    #[tokio::test]
    async fn chapter_batch_import_verified_enforces_full_scope_validation_and_audit() {
        let reg = build_registry();
        assert_eq!(
            reg.required_scope("chapter.commit_bundle"),
            Some(SessionScope::Full)
        );
        assert!(!ToolProfile::Reviewer.allows("chapter.commit_bundle"));
        assert!(!ToolProfile::Architect.allows("chapter.commit_bundle"));
        assert_eq!(
            reg.resolve_call("chapter.batch_import_verified", &json!({}))
                .expect("legacy alias")
                .0
                .name(),
            "chapter.commit_bundle"
        );

        let proj = std::env::temp_dir().join(format!(
            "niko-buddy-batch-import-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&proj).expect("mkdir proj");
        let proj_str = proj.to_string_lossy().to_string();

        let ctx = ctx_with_bridge(&proj_str, |payload| {
            assert_eq!(payload["op"], "chapter-batch-import-verified");
            BridgeOutcome {
                ok: true,
                value: Some(json!({ "importedChapters": [1] })),
                error: None,
            }
        });

        // Duplicate chapter number, empty title, empty content -> INVALID_PARAMS
        for bad in [
            json!({
                "chapters": [
                    { "chapterNumber": 1, "title": "A", "content": "text" },
                    { "chapterNumber": 1, "title": "B", "content": "text" }
                ]
            }),
            json!({ "chapters": [{ "chapterNumber": 1, "title": "  ", "content": "text" }] }),
            json!({ "chapters": [{ "chapterNumber": 1, "title": "A", "content": "   " }] }),
        ] {
            let err = ChapterBatchImportVerifiedTool
                .call(&ctx, &bad)
                .await
                .expect_err("expected INVALID_PARAMS");
            assert_eq!(err.code, INVALID_PARAMS, "bad={bad}");
        }

        // Non-dryRun writes intent + result audit lines
        let out = ChapterBatchImportVerifiedTool
            .call(
                &ctx,
                &json!({
                    "chapters": [{ "chapterNumber": 1, "title": "初见", "content": "第一章正文" }]
                }),
            )
            .await
            .expect("batch import ok");
        assert_eq!(out["importedChapters"], json!([1]));

        let audit_path = writes::external_audit_path(&proj).expect("audit path");
        let audit_raw = std::fs::read_to_string(&audit_path).expect("read audit log");
        assert!(audit_raw.contains("batch_import_intent"));
        assert!(audit_raw.contains("batch_import_result"));

        let _ = std::fs::remove_dir_all(&proj);
    }

    #[test]
    fn bulk_seed_schema_exposes_explicit_item_properties_for_all_10_collections() {
        let schema = BulkSeedPlanningGraphTool.input_schema();
        let props = schema["properties"].as_object().expect("properties");
        for collection in &BULK_SEED_FIELDS[1..] {
            let item_props = props[*collection]["items"]["properties"]
                .as_object()
                .unwrap_or_else(|| panic!("{collection} must expose explicit items.properties"));
            assert!(
                !item_props.is_empty(),
                "{collection} items.properties must not be empty"
            );
        }
        // Issue #149: storylines uses `title` (not `name`), foreshadowing rejects `importance`
        let storyline_props = props["storylines"]["items"]["properties"]
            .as_object()
            .unwrap();
        assert!(storyline_props.contains_key("title"));
        assert!(!storyline_props.contains_key("name"));
        let foreshadow_props = props["foreshadowing"]["items"]["properties"]
            .as_object()
            .unwrap();
        assert!(foreshadow_props.contains_key("name"));
        assert!(!foreshadow_props.contains_key("importance"));

        assert!(
            crate::mcp_server::tools::validate_arguments_against_schema(
                "bulk.seed_planning_graph",
                &schema,
                &json!({ "foreshadowing": [{ "name": "玉佩", "importance": "high" }] })
            )
            .is_err(),
            "foreshadowing must reject undeclared `importance` property"
        );
        assert!(
            crate::mcp_server::tools::validate_arguments_against_schema(
                "bulk.seed_planning_graph",
                &schema,
                &json!({ "storylines": [{ "name": "主线" }] })
            )
            .is_err(),
            "storylines must reject `name` and require `title`"
        );
        assert!(crate::mcp_server::tools::validate_arguments_against_schema(
            "bulk.seed_planning_graph",
            &schema,
            &json!({ "storylines": [{ "title": "主线", "status": "active" }] })
        )
        .is_ok());
    }
}
