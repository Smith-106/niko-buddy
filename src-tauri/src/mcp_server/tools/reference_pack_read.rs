//! 离线参考知识包零 LLM 只读 MCP 工具（2 项：`reference.inspect_pack`、`reference.search_pack`）。
//!
//! 安全边界：
//! - 全员声明 `SessionScope::Read`，零正文/记忆/磁盘写入，对全部 4 档 `ToolProfile` 开放；
//! - 严格拒绝 `..`、`.git`、控制字符及非 `.sqlite`/`.sqlite3`/`.db` 扩展名；
//! - 严格执行 K-11 隔离：拒绝 `tech` / `blocked` 分区，仅放行 `craft` / `lore` / `stem_ref`；
//! - 复用前端 `createMainControlReferenceTools` 单一真源实现（自动探测 + Rust SQLite FTS5 + `assertNoTechLeak`）。

use serde_json::{json, Value};

use crate::mcp_server::registry::{McpTool, ToolError};
use crate::mcp_server::state_bridge::StateQuery;

use super::shared::*;

const ALLOWED_REFERENCE_COLLECTIONS: [&str; 3] = ["craft", "lore", "stem_ref"];
const MAX_PACK_PATH_LEN: usize = 512;
const MAX_QUERY_LEN: usize = 500;

fn validate_optional_pack_path(args: &Value, tool: &str) -> Result<Option<String>, ToolError> {
    let Some(raw_val) = args.get("packPath") else {
        return Ok(None);
    };
    if raw_val.is_null() {
        return Ok(None);
    }
    let raw = raw_val
        .as_str()
        .ok_or_else(|| ToolError::invalid_params(format!("{tool}: `packPath` 必须是字符串")))?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.chars().count() > MAX_PACK_PATH_LEN {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `packPath` 超过 {MAX_PACK_PATH_LEN} 字符上限"
        )));
    }
    if trimmed.chars().any(char::is_control) {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `packPath` 禁止包含控制字符"
        )));
    }
    let normalized = trimmed.replace('\\', "/");
    for seg in normalized.split('/') {
        if seg == ".." {
            return Err(ToolError::invalid_params(format!(
                "{tool}: `packPath` 禁止包含 `..` 路径遍历段"
            )));
        }
        if seg
            .trim_end_matches(['.', ' '])
            .eq_ignore_ascii_case(".git")
        {
            return Err(ToolError::invalid_params(format!(
                "{tool}: `packPath` 禁止包含 `.git` 目录段"
            )));
        }
    }
    let lower = normalized.to_ascii_lowercase();
    if !(lower.ends_with(".sqlite") || lower.ends_with(".sqlite3") || lower.ends_with(".db")) {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `packPath` 仅允许 `.sqlite`/`.sqlite3`/`.db` 文件"
        )));
    }
    Ok(Some(normalized))
}

fn validate_optional_collections(
    args: &Value,
    tool: &str,
) -> Result<Option<Vec<String>>, ToolError> {
    let Some(raw_val) = args.get("collections") else {
        return Ok(None);
    };
    if raw_val.is_null() {
        return Ok(None);
    }
    let arr = raw_val.as_array().ok_or_else(|| {
        ToolError::invalid_params(format!("{tool}: `collections` 必须是字符串数组"))
    })?;
    if arr.len() > 6 {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `collections` 最多包含 6 项"
        )));
    }
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let s = item.as_str().ok_or_else(|| {
            ToolError::invalid_params(format!("{tool}: `collections` 元素必须是字符串"))
        })?;
        let clean = s.trim().to_ascii_lowercase();
        if clean == "tech" || clean == "blocked" {
            return Err(ToolError::invalid_params(format!(
                "{tool}: K-11 安全拦截：禁止检索受限分区 `{clean}`（请使用 `craft`/`lore`/`stem_ref`）"
            )));
        }
        if !ALLOWED_REFERENCE_COLLECTIONS.contains(&clean.as_str()) {
            return Err(ToolError::invalid_params(format!(
                "{tool}: `collections` 仅支持 craft / lore / stem_ref，收到 `{s}`"
            )));
        }
        if !out.contains(&clean) {
            out.push(clean);
        }
    }
    if out.is_empty() {
        Ok(None)
    } else {
        Ok(Some(out))
    }
}

fn bridge_call<'a>(
    ctx: &'a ToolContext,
    query: StateQuery,
) -> ToolFuture<'a, Result<Value, ToolError>> {
    Box::pin(async move { ctx.bridge_query(query).await })
}

// ── 1. reference.inspect_pack (Read) ────────────────────────────────────────

pub struct ReferenceInspectPackTool;

impl McpTool for ReferenceInspectPackTool {
    fn name(&self) -> &'static str {
        "reference.inspect_pack"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM read-only: inspect local offline SQLite FTS5 writing reference pack metadata and collection counts (craft / lore / stem_ref) with K-11 isolation."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "packPath": {
                    "type": "string",
                    "description": "Optional .sqlite/.sqlite3/.db path; omit to auto-discover workspace/app reference pack."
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
        if let Err(e) = normalize_strict_object_args(args, tool, &["packPath"], &[]) {
            return Box::pin(async move { Err(e) });
        }
        let pack_path = match validate_optional_pack_path(args, tool) {
            Ok(p) => p,
            Err(e) => return Box::pin(async move { Err(e) }),
        };
        let mut params = serde_json::Map::new();
        if let Some(p) = pack_path {
            params.insert("packPath".to_string(), Value::String(p));
        }
        bridge_call(
            ctx,
            StateQuery::new("reference-pack-inspect").with_params(Value::Object(params)),
        )
    }
}

// ── 2. reference.search_pack (Read) ─────────────────────────────────────────

pub struct ReferenceSearchPackTool;

impl McpTool for ReferenceSearchPackTool {
    fn name(&self) -> &'static str {
        "reference.search_pack"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM read-only: full-text search local offline SQLite FTS5 reference packs (writing craft, lore, stem_ref) with K-11 zero-tech isolation."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "query": {
                    "type": "string",
                    "description": "Search keywords or reference phrase (required, max 500 chars)."
                },
                "packPath": {
                    "type": "string",
                    "description": "Optional .sqlite/.sqlite3/.db path; omit to auto-discover workspace/app reference pack."
                },
                "collections": {
                    "type": "array",
                    "items": { "type": "string", "enum": ["craft", "lore", "stem_ref"] },
                    "description": "Optional collection filter (craft / lore / stem_ref)."
                },
                "limit": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 25,
                    "description": "Max hits to return (1-25, default 8)."
                }
            },
            "required": ["query"],
            "additionalProperties": false
        })
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        let tool = self.name();
        if let Err(e) = normalize_strict_object_args(
            args,
            tool,
            &["query", "packPath", "collections", "limit"],
            &["query"],
        ) {
            return Box::pin(async move { Err(e) });
        }
        let query_raw = match args.get("query").and_then(Value::as_str) {
            Some(s) => s,
            None => {
                return Box::pin(async move {
                    Err(ToolError::invalid_params(format!(
                        "{tool}: `query` 必须是非空字符串"
                    )))
                });
            }
        };
        let query = match validate_single_line_str(query_raw, tool, "query", 1, MAX_QUERY_LEN) {
            Ok(q) => q,
            Err(e) => return Box::pin(async move { Err(e) }),
        };
        let pack_path = match validate_optional_pack_path(args, tool) {
            Ok(p) => p,
            Err(e) => return Box::pin(async move { Err(e) }),
        };
        let collections = match validate_optional_collections(args, tool) {
            Ok(c) => c,
            Err(e) => return Box::pin(async move { Err(e) }),
        };
        let limit = match args.get("limit") {
            None | Some(Value::Null) => None,
            Some(v) => match v.as_i64() {
                Some(n) if (1..=25).contains(&n) => Some(n),
                _ => {
                    return Box::pin(async move {
                        Err(ToolError::invalid_params(format!(
                            "{tool}: `limit` 必须是 1..=25 之间的整数"
                        )))
                    });
                }
            },
        };

        let mut params = serde_json::Map::new();
        params.insert("query".to_string(), Value::String(query.to_string()));
        if let Some(p) = pack_path {
            params.insert("packPath".to_string(), Value::String(p));
        }
        if let Some(c) = collections {
            params.insert(
                "collections".to_string(),
                Value::Array(c.into_iter().map(Value::String).collect()),
            );
        }
        if let Some(l) = limit {
            params.insert("limit".to_string(), json!(l));
        }
        bridge_call(
            ctx,
            StateQuery::new("reference-pack-search").with_params(Value::Object(params)),
        )
    }
}
