//! 拆书分析与风格学习零 LLM MCP 工具（Issue #59，4 项：2 只读 + 2 常规写入）。
//!
//! 严格零内部 API LLM 调用，严禁暴露给只读 `ToolProfile::Reviewer` 写口：
//! 1. `creative.read_book_analysis_chapters` (Read)
//! 2. `creative.compare_book_analyses` (Read)
//! 3. `creative.import_book_analysis_artifacts` (Project, hidden from Reviewer)
//! 4. `creative.upsert_writing_style_preset` (Project, hidden from Reviewer)

use serde_json::{json, Value};

use crate::mcp_server::registry::{McpTool, ToolError};
use crate::mcp_server::session::SessionScope;
use crate::mcp_server::state_bridge::StateQuery;

use super::shared::*;

const MAX_SHORT: usize = 200;

fn bridge_call<'a>(
    ctx: &'a ToolContext,
    query: StateQuery,
) -> ToolFuture<'a, Result<Value, ToolError>> {
    Box::pin(async move { ctx.bridge_query(query).await })
}

fn validate_safe_book_id(raw: &str, tool: &str, field: &str) -> Result<String, ToolError> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.chars().count() > 120
        || trimmed == "."
        || trimmed == ".."
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains("..")
        || trimmed.contains('\0')
    {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `{field}` 仅允许单层安全标识（禁止路径分隔符、空字符或 `..`）"
        )));
    }
    Ok(trimmed.to_string())
}

// ── 1. creative.read_book_analysis_chapters (Read) ──────────────────────────

pub struct CreativeReadBookAnalysisChaptersTool;

impl McpTool for CreativeReadBookAnalysisChaptersTool {
    fn name(&self) -> &'static str {
        "creative.read_book_analysis_chapters"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM read-only: read paginated split chapters of an analyzed reference book with optional deterministic micro-rhythm & 24D style metrics."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "bookId": { "type": "string", "minLength": 1, "maxLength": 120 },
                "startChapter": { "type": "integer", "minimum": 1, "maximum": PLANNING_MAX_CHAPTER_NUM },
                "endChapter": { "type": "integer", "minimum": 1, "maximum": PLANNING_MAX_CHAPTER_NUM },
                "includeMetrics": { "type": "boolean" },
                "maxCharsPerChapter": { "type": "integer", "minimum": 200, "maximum": 24000 }
            },
            "required": ["bookId"],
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
                "bookId",
                "startChapter",
                "endChapter",
                "includeMetrics",
                "maxCharsPerChapter",
            ],
            &["bookId"],
        ) {
            Ok(m) => Value::Object(m),
            Err(e) => return Box::pin(async move { Err(e) }),
        };

        let build = (|| -> Result<Value, ToolError> {
            let book_raw =
                validate_optional_non_empty_text(&normalized, tool, "bookId", 120, true)?
                    .ok_or_else(|| {
                        ToolError::invalid_params(format!("{tool}: 需要非空 `bookId`"))
                    })?;
            let book_id = validate_safe_book_id(&book_raw, tool, "bookId")?;
            let start = optional_int_in_range(
                &normalized,
                tool,
                "startChapter",
                1,
                PLANNING_MAX_CHAPTER_NUM,
            )?;
            let end = optional_int_in_range(
                &normalized,
                tool,
                "endChapter",
                1,
                PLANNING_MAX_CHAPTER_NUM,
            )?;
            if let (Some(s), Some(e)) = (start, end) {
                if e < s {
                    return Err(ToolError::invalid_params(format!(
                        "{tool}: `endChapter` 不得小于 `startChapter`"
                    )));
                }
            }
            let mut params = json!({
                "action": "read_book_analysis_chapters",
                "bookId": book_id,
            });
            if let Some(s) = start {
                params["startChapter"] = json!(s);
            }
            if let Some(e) = end {
                params["endChapter"] = json!(e);
            }
            if let Some(inc) = optional_bool(&normalized, tool, "includeMetrics")? {
                params["includeMetrics"] = json!(inc);
            }
            if let Some(max_c) =
                optional_int_in_range(&normalized, tool, "maxCharsPerChapter", 200, 24_000)?
            {
                params["maxCharsPerChapter"] = json!(max_c);
            }
            Ok(params)
        })();

        match build {
            Ok(params) => bridge_call(
                ctx,
                StateQuery::new("steward-creative-read").with_params(params),
            ),
            Err(e) => Box::pin(async move { Err(e) }),
        }
    }
}

// ── 2. creative.compare_book_analyses (Read) ────────────────────────────────

pub struct CreativeCompareBookAnalysesTool;

impl McpTool for CreativeCompareBookAnalysesTool {
    fn name(&self) -> &'static str {
        "creative.compare_book_analyses"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM read-only: compare 2-10 analyzed books across 24D style metrics and commercial story structure envelopes, optionally synthesizing a desensitized track style preset."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "bookIds": {
                    "type": "array",
                    "minItems": 2,
                    "maxItems": 10,
                    "items": { "type": "string", "minLength": 1, "maxLength": 120 }
                },
                "includeFusedPreset": { "type": "boolean" },
                "trackLabel": { "type": "string", "maxLength": 120 }
            },
            "required": ["bookIds"],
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
            &["bookIds", "includeFusedPreset", "trackLabel"],
            &["bookIds"],
        ) {
            Ok(m) => Value::Object(m),
            Err(e) => return Box::pin(async move { Err(e) }),
        };

        let build = (|| -> Result<Value, ToolError> {
            let raw_ids = normalized
                .get("bookIds")
                .ok_or_else(|| ToolError::invalid_params(format!("{tool}: 需要数组 `bookIds`")))?;
            let list = validate_planning_string_array(raw_ids, tool, "bookIds", 10, 120, true)?;
            if list.len() < 2 {
                return Err(ToolError::invalid_params(format!(
                    "{tool}: `bookIds` 至少需要 2 个合法作品 ID"
                )));
            }
            let mut safe_ids = Vec::with_capacity(list.len());
            for id in &list {
                safe_ids.push(validate_safe_book_id(id, tool, "bookIds")?);
            }
            let mut params = json!({
                "action": "compare_book_analyses",
                "bookIds": safe_ids,
            });
            if let Some(fused) = optional_bool(&normalized, tool, "includeFusedPreset")? {
                params["includeFusedPreset"] = json!(fused);
            }
            if let Some(label) =
                validate_optional_non_empty_text(&normalized, tool, "trackLabel", 120, true)?
            {
                params["trackLabel"] = json!(label);
            }
            Ok(params)
        })();

        match build {
            Ok(params) => bridge_call(
                ctx,
                StateQuery::new("steward-creative-read").with_params(params),
            ),
            Err(e) => Box::pin(async move { Err(e) }),
        }
    }
}

// ── 3. creative.import_book_analysis_artifacts (Project) ────────────────────

pub struct CreativeImportBookAnalysisArtifactsTool;

impl McpTool for CreativeImportBookAnalysisArtifactsTool {
    fn name(&self) -> &'static str {
        "creative.import_book_analysis_artifacts"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM routine write: validate and atomically import external-agent book analysis artifacts (styleProfile, structureProfile, and/or characters) into book-analysis/<bookId>/. Hidden from Reviewer."
    }

    fn required_scope(&self) -> SessionScope {
        SessionScope::Project
    }

    fn input_schema(&self) -> Value {
        with_lease_schema_properties(json!({
            "type": "object",
            "properties": {
                "bookId": { "type": "string", "minLength": 1, "maxLength": 120 },
                "bookTitle": { "type": "string", "maxLength": 200 },
                "styleProfile": { "type": "object" },
                "structureProfile": { "type": "object" },
                "characters": { "type": "array", "maxItems": 50 }
            },
            "required": ["bookId"],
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
                "bookId",
                "bookTitle",
                "styleProfile",
                "structureProfile",
                "characters",
            ],
            &["bookId"],
        ) {
            Ok(m) => Value::Object(m),
            Err(e) => return Box::pin(async move { Err(e) }),
        };

        let build = (|| -> Result<Value, ToolError> {
            let book_raw =
                validate_optional_non_empty_text(&normalized, tool, "bookId", 120, true)?
                    .ok_or_else(|| {
                        ToolError::invalid_params(format!("{tool}: 需要非空 `bookId`"))
                    })?;
            let book_id = validate_safe_book_id(&book_raw, tool, "bookId")?;
            let mut params = json!({
                "action": "import_book_analysis_artifacts",
                "bookId": book_id,
            });
            if let Some(title) =
                validate_optional_non_empty_text(&normalized, tool, "bookTitle", MAX_SHORT, true)?
            {
                params["bookTitle"] = json!(title);
            }
            let mut has_artifact = false;
            if let Some(sp) = normalized.get("styleProfile") {
                if !sp.is_object() {
                    return Err(ToolError::invalid_params(format!(
                        "{tool}: `styleProfile` 必须是对象"
                    )));
                }
                params["styleProfile"] = sp.clone();
                has_artifact = true;
            }
            if let Some(stp) = normalized.get("structureProfile") {
                if !stp.is_object() {
                    return Err(ToolError::invalid_params(format!(
                        "{tool}: `structureProfile` 必须是对象"
                    )));
                }
                params["structureProfile"] = stp.clone();
                has_artifact = true;
            }
            if let Some(chars) = normalized.get("characters") {
                let arr = chars.as_array().ok_or_else(|| {
                    ToolError::invalid_params(format!("{tool}: `characters` 必须是数组"))
                })?;
                if arr.len() > 50 {
                    return Err(ToolError::invalid_params(format!(
                        "{tool}: `characters` 最多 50 项"
                    )));
                }
                if !arr.is_empty() {
                    params["characters"] = chars.clone();
                    has_artifact = true;
                }
            }
            if !has_artifact {
                return Err(ToolError::invalid_params(format!(
                    "{tool}: 至少需要提供 `styleProfile`、`structureProfile` 或非空 `characters` 之一"
                )));
            }
            forward_lease_fields(&normalized, &mut params);
            Ok(params)
        })();

        match build {
            Ok(params) => bridge_call(
                ctx,
                StateQuery::new("steward-creative-write").with_params(params),
            ),
            Err(e) => Box::pin(async move { Err(e) }),
        }
    }
}

// ── 4. creative.upsert_writing_style_preset (Project) ───────────────────────

pub struct CreativeUpsertWritingStylePresetTool;

impl McpTool for CreativeUpsertWritingStylePresetTool {
    fn name(&self) -> &'static str {
        "creative.upsert_writing_style_preset"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM routine write: upsert a full writing style preset (constitution, voiceStyleGuide, dimensions24, samples) under project lock and optionally enable it. Hidden from Reviewer."
    }

    fn required_scope(&self) -> SessionScope {
        SessionScope::Project
    }

    fn input_schema(&self) -> Value {
        with_lease_schema_properties(json!({
            "type": "object",
            "properties": {
                "name": { "type": "string", "minLength": 1, "maxLength": 200 },
                "sourceBook": { "type": "string", "maxLength": 200 },
                "profile": { "type": "object" },
                "enable": { "type": "boolean" }
            },
            "required": ["name", "profile"],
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
            &["name", "sourceBook", "profile", "enable"],
            &["name", "profile"],
        ) {
            Ok(m) => Value::Object(m),
            Err(e) => return Box::pin(async move { Err(e) }),
        };

        let build = (|| -> Result<Value, ToolError> {
            let name =
                validate_optional_non_empty_text(&normalized, tool, "name", MAX_SHORT, true)?
                    .ok_or_else(|| ToolError::invalid_params(format!("{tool}: 需要非空 `name`")))?;
            let profile = normalized
                .get("profile")
                .filter(|v| v.is_object())
                .ok_or_else(|| ToolError::invalid_params(format!("{tool}: 需要对象 `profile`")))?;
            let mut params = json!({
                "action": "upsert_writing_style_preset",
                "name": name,
                "profile": profile.clone(),
            });
            if let Some(sb) =
                validate_optional_non_empty_text(&normalized, tool, "sourceBook", MAX_SHORT, true)?
            {
                params["sourceBook"] = json!(sb);
            }
            if let Some(en) = optional_bool(&normalized, tool, "enable")? {
                params["enable"] = json!(en);
            }
            forward_lease_fields(&normalized, &mut params);
            Ok(params)
        })();

        match build {
            Ok(params) => bridge_call(
                ctx,
                StateQuery::new("steward-creative-write").with_params(params),
            ),
            Err(e) => Box::pin(async move { Err(e) }),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mcp_server::protocol::INVALID_PARAMS;
    use crate::mcp_server::session::{SessionScope, ToolProfile};
    use crate::mcp_server::tools::build_registry;

    #[test]
    fn issue59_four_book_analysis_tools_enforce_scopes_and_reviewer_isolation() {
        let reg = build_registry();
        assert_eq!(
            reg.required_scope("creative.book_analysis_read"),
            Some(SessionScope::Read)
        );
        assert!(!reg
            .privileged_tools()
            .contains(&"creative.book_analysis_read"));
        for p in ToolProfile::ALL {
            assert!(
                p.allows("creative.book_analysis_read"),
                "{p:?} 必须允许只读工具 creative.book_analysis_read"
            );
        }
        assert_eq!(
            reg.required_scope("creative.book_analysis_write"),
            Some(SessionScope::Project)
        );
        assert!(reg
            .privileged_tools()
            .contains(&"creative.book_analysis_write"));
        assert!(ToolProfile::WriterSub.allows("creative.book_analysis_write"));
        assert!(ToolProfile::Architect.allows("creative.book_analysis_write"));
        assert!(ToolProfile::FullLegacy.allows("creative.book_analysis_write"));
        assert!(
            !ToolProfile::Reviewer.allows("creative.book_analysis_write"),
            "Reviewer 必须严格隔离拆书/风格写入工具 creative.book_analysis_write"
        );
        let (alts, msg) = ToolProfile::Reviewer.blocked_guidance("creative.book_analysis_write");
        assert!(!alts.is_empty());
        assert!(msg.contains("read-only"));
        for (alias, canonical) in [
            (
                "creative.read_book_analysis_chapters",
                "creative.book_analysis_read",
            ),
            (
                "creative.compare_book_analyses",
                "creative.book_analysis_read",
            ),
            (
                "creative.import_book_analysis_artifacts",
                "creative.book_analysis_write",
            ),
            (
                "creative.upsert_writing_style_preset",
                "creative.book_analysis_write",
            ),
        ] {
            assert_eq!(
                reg.resolve_call(alias, &json!({}))
                    .expect("legacy alias")
                    .0
                    .name(),
                canonical
            );
        }
    }

    #[tokio::test]
    async fn issue59_tools_reject_path_traversal_and_invalid_args_before_bridge() {
        let ctx = ToolContext::for_test();
        let err1 = CreativeReadBookAnalysisChaptersTool
            .call(&ctx, &json!({ "bookId": "../escape" }))
            .await
            .expect_err("应拒绝路径穿越 bookId");
        assert_eq!(err1.code, INVALID_PARAMS);

        let err2 = CreativeCompareBookAnalysesTool
            .call(&ctx, &json!({ "bookIds": ["only-one"] }))
            .await
            .expect_err("少于 2 本应拒绝");
        assert_eq!(err2.code, INVALID_PARAMS);

        let err3 = CreativeImportBookAnalysisArtifactsTool
            .call(&ctx, &json!({ "bookId": "book-1" }))
            .await
            .expect_err("未提供任何产物应拒绝");
        assert_eq!(err3.code, INVALID_PARAMS);

        let err4 = CreativeUpsertWritingStylePresetTool
            .call(&ctx, &json!({ "name": "风格", "profile": "not-obj" }))
            .await
            .expect_err("非对象 profile 应拒绝");
        assert_eq!(err4.code, INVALID_PARAMS);
    }
}

#[cfg(test)]
#[path = "steward_creative_book_analysis_cov_tests.rs"]
mod cov_tests;
