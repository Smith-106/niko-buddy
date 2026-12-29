// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! 项目知识库检索与公网搜索/阅读零 LLM 只读 MCP 工具（5 项）：
//! - `knowledge.search`：混合检索项目知识库（`QM/` 优先、兼容 `wiki/` 全文关键词 + LanceDB 语义向量 + 知识图谱关联 + `sources/`）
//! - `knowledge.list`：列出项目知识库目录结构与 `QM/index.md`（兼容 `wiki/index.md`）摘要
//! - `knowledge.read`：沙盒只读读取 `QM/`（兼容 `wiki/`）、`sources/` 或 `purpose.md`
//! - `web.search`：调用用户在「设置 → 网页搜索」配置的搜索引擎（Tavily / SerpApi / SearXNG）
//! - `web.read_page`：经 Rust SSRF 校验读取公网网页正文
//!
//! 安全边界：
//! - 全部 5 项均声明 `SessionScope::Read`，零写盘、零删除，对全部 4 档 `ToolProfile` 开放（含 `[RO]` Reviewer）；
//! - `knowledge.*` 严格校验相对路径沙盒（拒绝 `..`、绝对路径、盘符、`.git`、控制字符及越界目录）；
//! - `web.read_page` 在 MCP 边界先经 `commands::web_fetch::validate_public_web_url` 预检拦截内网/回环/元数据 SSRF。

use serde_json::{json, Value};

use crate::commands::web_fetch::validate_public_web_url;
use crate::mcp_server::registry::{McpTool, ToolError};
use crate::mcp_server::state_bridge::StateQuery;

use super::shared::*;

const MAX_KB_QUERY_CHARS: usize = 500;
const MAX_KB_PATH_CHARS: usize = 260;
const MAX_KB_READ_OFFSET: u64 = 1_000_000;
const MIN_KB_READ_CHARS: u64 = 200;
const MAX_KB_READ_CHARS: u64 = 30_000;
const MAX_KB_LIST_LIMIT: u64 = 200;
const MAX_KB_SEARCH_TOP_K: u64 = 20;

const MAX_WEB_QUERY_CHARS: usize = 500;
const MAX_WEB_URL_CHARS: usize = 2_048;
const MAX_WEB_RESULTS: u64 = 10;
const MIN_WEB_READ_CHARS: u64 = 200;
const MAX_WEB_READ_CHARS: u64 = 20_000;

fn normalize_and_validate_kb_path(
    raw: &str,
    tool: &str,
    field: &str,
    allow_directory_prefix: bool,
) -> Result<String, ToolError> {
    let trimmed = validate_single_line_str(raw, tool, field, 1, MAX_KB_PATH_CHARS)?.trim();
    if trimmed.starts_with('/') || trimmed.starts_with('\\') {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `{field}` 必须是项目内相对路径，禁止绝对路径"
        )));
    }
    let normalized = trimmed
        .replace('\\', "/")
        .trim_start_matches("./")
        .to_string();
    let normalized = if allow_directory_prefix {
        normalized.trim_end_matches('/').to_string()
    } else {
        normalized
    };
    if normalized.is_empty() {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `{field}` 不能为空路径"
        )));
    }
    let bytes = normalized.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `{field}` 禁止包含盘符绝对路径"
        )));
    }
    if !allow_directory_prefix && normalized.ends_with('/') {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `{field}` 必须指向文件而非目录"
        )));
    }
    for seg in normalized.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." {
            return Err(ToolError::invalid_params(format!(
                "{tool}: `{field}` 包含非法路径段 `{seg}`"
            )));
        }
        if seg
            .trim_end_matches(['.', ' '])
            .eq_ignore_ascii_case(".git")
        {
            return Err(ToolError::invalid_params(format!(
                "{tool}: `{field}` 禁止访问 `.git` 目录"
            )));
        }
    }
    let allowed = if allow_directory_prefix {
        normalized == "QM"
            || normalized.starts_with("QM/")
            || normalized == "wiki"
            || normalized.starts_with("wiki/")
            || normalized == "sources"
            || normalized.starts_with("sources/")
            || normalized == "purpose.md"
    } else {
        normalized.starts_with("QM/")
            || normalized.starts_with("wiki/")
            || normalized.starts_with("sources/")
            || normalized == "purpose.md"
    };
    if !allowed {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `{field}` 仅允许访问 `QM/`、`wiki/`、`sources/` 或 `purpose.md`"
        )));
    }
    Ok(normalized)
}

fn validate_optional_kb_prefix(args: &Value, tool: &str) -> Result<Option<String>, ToolError> {
    match args.get("pathPrefix") {
        None | Some(Value::Null) => Ok(None),
        Some(v) => {
            let raw = v.as_str().ok_or_else(|| {
                ToolError::invalid_params(format!("{tool}: `pathPrefix` 必须是字符串"))
            })?;
            if raw.trim().is_empty() {
                return Ok(None);
            }
            normalize_and_validate_kb_path(raw, tool, "pathPrefix", true).map(Some)
        }
    }
}

fn bridge_call<'a>(
    ctx: &'a ToolContext,
    query: StateQuery,
) -> ToolFuture<'a, Result<Value, ToolError>> {
    Box::pin(async move { ctx.bridge_query(query).await })
}

// ── 1. knowledge.search (Read) ──────────────────────────────────────────────

pub struct KnowledgeSearchTool;

impl McpTool for KnowledgeSearchTool {
    fn name(&self) -> &'static str {
        "knowledge.search"
    }

    fn description(&self) -> &'static str {
        "Search project KB (QM/ preferred, legacy wiki/, LanceDB/KG/sources). Use knowledge.list/read via tools.invoke if needed."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "query": { "type": "string" },
                "topK": { "type": "integer", "minimum": 1, "maximum": 20 },
                "pathPrefix": { "type": "string" },
                "includeVector": { "type": "boolean" },
                "includeRelated": { "type": "boolean" }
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
            &[
                "query",
                "topK",
                "pathPrefix",
                "includeVector",
                "includeRelated",
            ],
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
        let query = match validate_single_line_str(query_raw, tool, "query", 1, MAX_KB_QUERY_CHARS)
        {
            Ok(q) => q.trim().to_string(),
            Err(e) => return Box::pin(async move { Err(e) }),
        };
        let top_k = match optional_int_in_range(args, tool, "topK", 1, MAX_KB_SEARCH_TOP_K) {
            Ok(v) => v,
            Err(e) => return Box::pin(async move { Err(e) }),
        };
        let path_prefix = match validate_optional_kb_prefix(args, tool) {
            Ok(v) => v,
            Err(e) => return Box::pin(async move { Err(e) }),
        };
        let include_vector = match optional_bool(args, tool, "includeVector") {
            Ok(v) => v,
            Err(e) => return Box::pin(async move { Err(e) }),
        };
        let include_related = match optional_bool(args, tool, "includeRelated") {
            Ok(v) => v,
            Err(e) => return Box::pin(async move { Err(e) }),
        };

        let mut params = serde_json::Map::new();
        params.insert("query".to_string(), Value::String(query));
        if let Some(k) = top_k {
            params.insert("topK".to_string(), json!(k));
        }
        if let Some(prefix) = path_prefix {
            params.insert("pathPrefix".to_string(), Value::String(prefix));
        }
        if let Some(vec_flag) = include_vector {
            params.insert("includeVector".to_string(), Value::Bool(vec_flag));
        }
        if let Some(rel_flag) = include_related {
            params.insert("includeRelated".to_string(), Value::Bool(rel_flag));
        }
        bridge_call(
            ctx,
            StateQuery::new("knowledge-search").with_params(Value::Object(params)),
        )
    }
}

// ── 2. knowledge.list (Read) ────────────────────────────────────────────────

pub struct KnowledgeListTool;

impl McpTool for KnowledgeListTool {
    fn name(&self) -> &'static str {
        "knowledge.list"
    }

    fn description(&self) -> &'static str {
        "List project knowledge base documents (QM/, legacy wiki/, sources/, purpose.md) and QM/index.md summary."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "pathPrefix": { "type": "string", "description": "Optional prefix inside QM/, legacy wiki/, or sources/." },
                "includeIndexSummary": { "type": "boolean", "description": "Include QM/index.md (legacy wiki/index.md) excerpt (default true)." },
                "limit": { "type": "integer", "minimum": 1, "maximum": 200, "description": "Max items (default 80)." }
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
        if let Err(e) = normalize_strict_object_args(
            args,
            tool,
            &["pathPrefix", "includeIndexSummary", "limit"],
            &[],
        ) {
            return Box::pin(async move { Err(e) });
        }
        let path_prefix = match validate_optional_kb_prefix(args, tool) {
            Ok(v) => v,
            Err(e) => return Box::pin(async move { Err(e) }),
        };
        let include_index = match optional_bool(args, tool, "includeIndexSummary") {
            Ok(v) => v,
            Err(e) => return Box::pin(async move { Err(e) }),
        };
        let limit = match optional_int_in_range(args, tool, "limit", 1, MAX_KB_LIST_LIMIT) {
            Ok(v) => v,
            Err(e) => return Box::pin(async move { Err(e) }),
        };

        let mut params = serde_json::Map::new();
        if let Some(prefix) = path_prefix {
            params.insert("pathPrefix".to_string(), Value::String(prefix));
        }
        if let Some(flag) = include_index {
            params.insert("includeIndexSummary".to_string(), Value::Bool(flag));
        }
        if let Some(l) = limit {
            params.insert("limit".to_string(), json!(l));
        }
        bridge_call(
            ctx,
            StateQuery::new("knowledge-list").with_params(Value::Object(params)),
        )
    }
}

// ── 3. knowledge.read (Read) ────────────────────────────────────────────────

pub struct KnowledgeReadTool;

impl McpTool for KnowledgeReadTool {
    fn name(&self) -> &'static str {
        "knowledge.read"
    }

    fn description(&self) -> &'static str {
        "Read project KB file (QM/, legacy wiki/, sources/, or purpose.md) with char paging."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "relativePath": { "type": "string" },
                "offset": { "type": "integer", "minimum": 0, "maximum": 1000000 },
                "maxChars": { "type": "integer", "minimum": 200, "maximum": 30000 }
            },
            "required": ["relativePath"],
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
            &["relativePath", "offset", "maxChars"],
            &["relativePath"],
        ) {
            return Box::pin(async move { Err(e) });
        }
        let path_raw = match args.get("relativePath").and_then(Value::as_str) {
            Some(s) => s,
            None => {
                return Box::pin(async move {
                    Err(ToolError::invalid_params(format!(
                        "{tool}: `relativePath` 必须是非空字符串"
                    )))
                });
            }
        };
        let relative_path =
            match normalize_and_validate_kb_path(path_raw, tool, "relativePath", false) {
                Ok(p) => p,
                Err(e) => return Box::pin(async move { Err(e) }),
            };
        let offset = match optional_int_in_range(args, tool, "offset", 0, MAX_KB_READ_OFFSET) {
            Ok(v) => v,
            Err(e) => return Box::pin(async move { Err(e) }),
        };
        let max_chars = match optional_int_in_range(
            args,
            tool,
            "maxChars",
            MIN_KB_READ_CHARS,
            MAX_KB_READ_CHARS,
        ) {
            Ok(v) => v,
            Err(e) => return Box::pin(async move { Err(e) }),
        };

        let mut params = serde_json::Map::new();
        params.insert("relativePath".to_string(), Value::String(relative_path));
        if let Some(o) = offset {
            params.insert("offset".to_string(), json!(o));
        }
        if let Some(m) = max_chars {
            params.insert("maxChars".to_string(), json!(m));
        }
        bridge_call(
            ctx,
            StateQuery::new("knowledge-read").with_params(Value::Object(params)),
        )
    }
}

// ── 4. web.search (Read) ────────────────────────────────────────────────────

pub struct WebSearchTool;

impl McpTool for WebSearchTool {
    fn name(&self) -> &'static str {
        "web.search"
    }

    fn description(&self) -> &'static str {
        "Search live web via Settings Web Search provider (Tavily/SerpApi/SearXNG)."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "query": { "type": "string" },
                "maxResults": { "type": "integer", "minimum": 1, "maximum": 10 }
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
        if let Err(e) =
            normalize_strict_object_args(args, tool, &["query", "maxResults"], &["query"])
        {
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
        let query = match validate_single_line_str(query_raw, tool, "query", 1, MAX_WEB_QUERY_CHARS)
        {
            Ok(q) => q.trim().to_string(),
            Err(e) => return Box::pin(async move { Err(e) }),
        };
        let max_results = match optional_int_in_range(args, tool, "maxResults", 1, MAX_WEB_RESULTS)
        {
            Ok(v) => v,
            Err(e) => return Box::pin(async move { Err(e) }),
        };

        let mut params = serde_json::Map::new();
        params.insert("query".to_string(), Value::String(query));
        if let Some(m) = max_results {
            params.insert("maxResults".to_string(), json!(m));
        }
        bridge_call(
            ctx,
            StateQuery::new("web-search").with_params(Value::Object(params)),
        )
    }
}

// ── 5. web.read_page (Read) ─────────────────────────────────────────────────

pub struct WebReadPageTool;

impl McpTool for WebReadPageTool {
    fn name(&self) -> &'static str {
        "web.read_page"
    }

    fn description(&self) -> &'static str {
        "Read clean text of a public http/https webpage (SSRF-protected)."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "url": { "type": "string" },
                "maxChars": { "type": "integer", "minimum": 200, "maximum": 20000 }
            },
            "required": ["url"],
            "additionalProperties": false
        })
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        let tool = self.name();
        if let Err(e) = normalize_strict_object_args(args, tool, &["url", "maxChars"], &["url"]) {
            return Box::pin(async move { Err(e) });
        }
        let url_raw = match args.get("url").and_then(Value::as_str) {
            Some(s) => s,
            None => {
                return Box::pin(async move {
                    Err(ToolError::invalid_params(format!(
                        "{tool}: `url` 必须是非空字符串"
                    )))
                });
            }
        };
        let url_clean = match validate_single_line_str(url_raw, tool, "url", 1, MAX_WEB_URL_CHARS) {
            Ok(u) => u.trim(),
            Err(e) => return Box::pin(async move { Err(e) }),
        };
        let validated_url = match validate_public_web_url(url_clean) {
            Ok(parsed) => parsed.to_string(),
            Err(msg) => {
                return Box::pin(async move {
                    Err(ToolError::invalid_params(format!("{tool}: {msg}")))
                });
            }
        };
        let max_chars = match optional_int_in_range(
            args,
            tool,
            "maxChars",
            MIN_WEB_READ_CHARS,
            MAX_WEB_READ_CHARS,
        ) {
            Ok(v) => v,
            Err(e) => return Box::pin(async move { Err(e) }),
        };

        let mut params = serde_json::Map::new();
        params.insert("url".to_string(), Value::String(validated_url));
        if let Some(m) = max_chars {
            params.insert("maxChars".to_string(), json!(m));
        }
        bridge_call(
            ctx,
            StateQuery::new("web-read-page").with_params(Value::Object(params)),
        )
    }
}

#[cfg(test)]
#[path = "knowledge_web_tests.rs"]
mod tests;
