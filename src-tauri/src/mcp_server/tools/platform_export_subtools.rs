// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! #131 多平台发布体检（`ops.read` 子动作）与受控批量术语替换（`ops.export_book` 子动作）。
//!
//! 架构红线：
//! - 零新增顶层 MCP 工具、零新增 Tauri 命令、零新依赖（保持 54 顶层 / 28 特权工具硬锁）；
//! - `export_platform_preflight` 严格只读，零写盘；
//! - `batch_replace_preview` / `batch_replace_apply` 100% 复用 `crate::batch_replace`，
//!   强制先 preview 签发一次性 `confirmToken` + `AgentGate` 鉴权 + 200 文件上限 + 失败全量回滚；
//! - `build_ops_export_book_tool()` 以 `default_action = Some("export_book")` 包装
//!   `steward_ops_nav::OpsExportBookTool`，100% 向下兼容既有无 `action` 调用，并保留
//!   `additionalProperties: false`。

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use crate::agent_gate::GateActor;
use crate::batch_replace::{
    self, ApplyReport, BatchReplaceError, FileDiff, GateCheck, ReplaceRule, MAX_FILES_PER_BATCH,
};
use crate::mcp_server::registry::{McpTool, ToolError};
use crate::mcp_server::session::SessionScope;
use crate::mcp_server::writes::sha256_hex;

use super::consolidated::{ConsolidatedTool, SubAction};
use super::shared::{
    normalize_strict_object_args, optional_bool, optional_enum_str, optional_int_in_range,
    validate_ascii_id, validate_multiline_no_nul, validate_single_line_str, ToolContext,
    ToolFuture,
};
use super::steward_ops_nav::OpsExportBookTool;

const PLATFORM_PROFILES: [&str; 5] = ["print", "fanqie", "qidian", "zongheng", "weread"];
const MAX_REPLACE_TERM_CHARS: usize = 500;
const MAX_REL_PATH_CHARS: usize = 512;
const PREVIEW_TOKEN_TTL_SECS: u64 = 600;
const MAX_PREVIEW_TOKENS: usize = 128;
const MAX_PREFLIGHT_SCAN_DEPTH: usize = 8;
const MAX_PREFLIGHT_SCAN_FILES: usize = 20_000;

static PREVIEW_TOKEN_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, PartialEq, Eq)]
struct PreviewTokenRecord {
    canonical_root: String,
    normalized_files: Vec<String>,
    rule: ReplaceRule,
    file_hashes: BTreeMap<PathBuf, String>,
    created_at: Instant,
}

static PREVIEW_TOKEN_STORE: OnceLock<Mutex<HashMap<String, PreviewTokenRecord>>> = OnceLock::new();

fn preview_token_store() -> &'static Mutex<HashMap<String, PreviewTokenRecord>> {
    PREVIEW_TOKEN_STORE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn normalize_root_key(root: &Path) -> String {
    std::fs::canonicalize(root)
        .unwrap_or_else(|_| root.to_path_buf())
        .to_string_lossy()
        .replace('\\', "/")
}

fn compute_target_file_hashes(
    project_root: &Path,
    normalized_files: &[String],
) -> Result<BTreeMap<PathBuf, String>, ToolError> {
    let mut file_hashes = BTreeMap::new();
    for rel in normalized_files {
        let abs_path = project_root.join(rel.replace('/', std::path::MAIN_SEPARATOR_STR));
        crate::agent_gate_policy::assert_no_symlink_in_ancestors(project_root, &abs_path)
            .map_err(ToolError::invalid_params)?;
        if crate::agent_gate_policy::is_symlink_or_reparse_point(&abs_path) {
            return Err(ToolError::invalid_params(format!(
                "ops.batch_replace_preview: 拒绝读取符号链接或重解析点 `{rel}`"
            )));
        }
        let bytes = std::fs::read(&abs_path).map_err(|e| {
            ToolError::internal(format!("ops.batch_replace_preview: 读取 `{rel}` 失败: {e}"))
        })?;
        file_hashes.insert(abs_path, sha256_hex(&bytes));
    }
    Ok(file_hashes)
}

fn issue_preview_token(
    root: &Path,
    normalized_files: &[String],
    rule: &ReplaceRule,
    diffs: &[FileDiff],
    file_hashes: BTreeMap<PathBuf, String>,
) -> String {
    let canonical_root = normalize_root_key(root);
    let seq = PREVIEW_TOKEN_SEQ.fetch_add(1, Ordering::Relaxed);
    let hashes_digest = file_hashes
        .iter()
        .map(|(p, h)| format!("{}={h}", p.to_string_lossy()))
        .collect::<Vec<_>>()
        .join("\n");
    let digest_seed = format!(
        "{canonical_root}|{}|{}|{}|{}|{seq}|{}|{hashes_digest}",
        normalized_files.join("\n"),
        rule.find,
        rule.replace,
        rule.case_sensitive,
        diffs.iter().map(|d| d.replacements).sum::<u32>()
    );
    let token = format!("brp_{}", &sha256_hex(digest_seed.as_bytes())[..32]);

    let now = Instant::now();
    let ttl = Duration::from_secs(PREVIEW_TOKEN_TTL_SECS);
    let mut store = preview_token_store()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    store.retain(|_, rec| now.duration_since(rec.created_at) <= ttl);
    if store.len() >= MAX_PREVIEW_TOKENS {
        if let Some(oldest_key) = store
            .iter()
            .min_by_key(|(_, rec)| rec.created_at)
            .map(|(k, _)| k.clone())
        {
            store.remove(&oldest_key);
        }
    }
    store.insert(
        token.clone(),
        PreviewTokenRecord {
            canonical_root,
            normalized_files: normalized_files.to_vec(),
            rule: rule.clone(),
            file_hashes,
            created_at: now,
        },
    );
    token
}

fn take_and_validate_preview_token(
    token: &str,
    root: &Path,
    normalized_files: &[String],
    rule: &ReplaceRule,
) -> Result<PreviewTokenRecord, ToolError> {
    let canonical_root = normalize_root_key(root);
    let now = Instant::now();
    let ttl = Duration::from_secs(PREVIEW_TOKEN_TTL_SECS);
    let mut store = preview_token_store()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    store.retain(|_, rec| now.duration_since(rec.created_at) <= ttl);
    let Some(rec) = store.get(token) else {
        return Err(ToolError::invalid_params(
            "ops.batch_replace_apply: 无效或已过期的 `confirmToken`，必须先执行 batch_replace_preview 获取有效令牌",
        ));
    };
    if rec.canonical_root != canonical_root
        || rec.normalized_files != normalized_files
        || rec.rule != *rule
    {
        return Err(ToolError::invalid_params(
            "ops.batch_replace_apply: `confirmToken` 与当前项目、文件清单或替换规则不匹配，请重新执行 batch_replace_preview",
        ));
    }
    store.remove(token).ok_or_else(|| {
        ToolError::invalid_params(
            "ops.batch_replace_apply: 无效或已过期的 `confirmToken`，必须先执行 batch_replace_preview 获取有效令牌",
        )
    })
}

fn validate_rel_target_path(raw: &str, tool: &str) -> Result<String, ToolError> {
    let trimmed = validate_single_line_str(raw, tool, "files[]", 1, MAX_REL_PATH_CHARS)?
        .trim()
        .replace('\\', "/");
    let stripped = trimmed.trim_start_matches("./");
    if stripped.is_empty()
        || stripped.starts_with('/')
        || stripped.ends_with('/')
        || stripped.contains(':')
        || stripped
            .split('/')
            .any(|seg| seg.is_empty() || seg == "." || seg == "..")
    {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `files` 中路径 `{raw}` 必须是项目内安全相对路径（禁止绝对路径、盘符或 `..`）"
        )));
    }
    Ok(stripped.to_string())
}

fn parse_replace_inputs(
    normalized: &Value,
    tool: &str,
) -> Result<(Vec<String>, ReplaceRule), ToolError> {
    let files_arr = normalized
        .get("files")
        .and_then(Value::as_array)
        .ok_or_else(|| ToolError::invalid_params(format!("{tool}: 缺少必填数组 `files`")))?;
    if files_arr.is_empty() {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `files` 至少需要 1 个项目相对路径"
        )));
    }
    if files_arr.len() > MAX_FILES_PER_BATCH {
        return Err(ToolError::invalid_params(format!(
            "{tool}: `files` 数量 {} 超过单批硬上限 {}",
            files_arr.len(),
            MAX_FILES_PER_BATCH
        )));
    }
    let mut files = Vec::with_capacity(files_arr.len());
    for item in files_arr {
        let Some(s) = item.as_str() else {
            return Err(ToolError::invalid_params(format!(
                "{tool}: `files` 元素必须为字符串"
            )));
        };
        files.push(validate_rel_target_path(s, tool)?);
    }

    let find_raw = normalized
        .get("find")
        .and_then(Value::as_str)
        .ok_or_else(|| ToolError::invalid_params(format!("{tool}: 缺少必填字符串 `find`")))?;
    let find = validate_multiline_no_nul(find_raw, tool, "find", 1, MAX_REPLACE_TERM_CHARS)?;

    let replace_raw = normalized
        .get("replace")
        .and_then(Value::as_str)
        .ok_or_else(|| ToolError::invalid_params(format!("{tool}: 缺少必填字符串 `replace`")))?;
    let replace =
        validate_multiline_no_nul(replace_raw, tool, "replace", 0, MAX_REPLACE_TERM_CHARS)?;
    let case_sensitive = optional_bool(normalized, tool, "caseSensitive")?.unwrap_or(false);

    Ok((
        files,
        ReplaceRule {
            find: find.to_string(),
            replace: replace.to_string(),
            case_sensitive,
        },
    ))
}

fn map_batch_replace_error(err: BatchReplaceError) -> ToolError {
    match err {
        BatchReplaceError::InvalidRule(m) | BatchReplaceError::InvalidTarget(m) => {
            ToolError::invalid_params(m)
        }
        BatchReplaceError::TooManyFiles(n) => ToolError::invalid_params(format!(
            "BATCH_REPLACE_TOO_MANY_FILES: {n} exceeds {MAX_FILES_PER_BATCH}"
        )),
        BatchReplaceError::GateRejected(m) => ToolError::permission(m),
        BatchReplaceError::Io(m) | BatchReplaceError::RolledBack(m) => ToolError::internal(m),
    }
}

// ── 1. 只读多平台发布体检（挂载至 ops.read）────────────────────────────────

fn parse_chapter_frontmatter(raw: &str) -> (Option<u32>, String, &str) {
    let cleaned = raw.strip_prefix('\u{FEFF}').unwrap_or(raw);
    let Some(rest) = cleaned
        .strip_prefix("---\r\n")
        .or_else(|| cleaned.strip_prefix("---\n"))
    else {
        return (None, "final".to_string(), cleaned);
    };
    let end_idx = rest.find("\n---").or_else(|| rest.find("\r\n---"));
    let Some(idx) = end_idx else {
        return (None, "final".to_string(), cleaned);
    };
    let header = &rest[..idx];
    let after = &rest[idx..];
    let body = after
        .split_once('\n')
        .and_then(|(_, tail)| tail.split_once('\n').map(|(_, b)| b))
        .unwrap_or("");

    let mut chapter_num: Option<u32> = None;
    let mut status = "final".to_string();
    for line in header.lines() {
        let trimmed = line.trim();
        if let Some(val) = trimmed.strip_prefix("chapter_number:") {
            let digits = val.trim().trim_matches('"').trim_matches('\'');
            if let Ok(n) = digits.parse::<u32>() {
                if n >= 1 {
                    chapter_num = Some(n);
                }
            }
        } else if let Some(val) = trimmed.strip_prefix("chapter_status:") {
            let s = val.trim().trim_matches('"').trim_matches('\'').to_string();
            if !s.is_empty() {
                status = s;
            }
        }
    }
    (chapter_num, status, body)
}

fn extract_chapter_number_from_name(file_name: &str) -> Option<u32> {
    let mut current = String::new();
    for ch in file_name.chars() {
        if ch.is_ascii_digit() {
            current.push(ch);
        } else if !current.is_empty() {
            break;
        }
    }
    current.parse::<u32>().ok().filter(|&n| n >= 1)
}

fn count_platform_artifacts(body: &str) -> (u32, u32, u32, u32) {
    let html_comments = body.matches("<!--").count() as u32;
    let wikilinks = body.matches("[[").count() as u32;
    let zero_width = body
        .chars()
        .filter(|c| matches!(c, '\u{200B}'..='\u{200D}' | '\u{2060}' | '\u{FEFF}'))
        .count() as u32;
    let markdown = body
        .lines()
        .filter(|line| {
            let t = line.trim_start();
            t.starts_with('#') || t.starts_with("```") || t.starts_with("> ")
        })
        .count() as u32
        + body.matches("**").count() as u32;
    (html_comments, wikilinks, markdown, zero_width)
}

fn collect_chapter_md_files(
    dir: &Path,
    depth: usize,
    out: &mut Vec<PathBuf>,
) -> Result<(), String> {
    if depth > MAX_PREFLIGHT_SCAN_DEPTH || out.len() >= MAX_PREFLIGHT_SCAN_FILES {
        return Ok(());
    }
    let entries = match std::fs::read_dir(dir) {
        Ok(rd) => rd,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(format!("读取章节目录失败: {e}")),
    };
    for entry in entries.flatten() {
        if out.len() >= MAX_PREFLIGHT_SCAN_FILES {
            break;
        }
        let path = entry.path();
        if crate::agent_gate_policy::is_symlink_or_reparse_point(&path) {
            continue;
        }
        if path.is_dir() {
            if depth < MAX_PREFLIGHT_SCAN_DEPTH {
                collect_chapter_md_files(&path, depth + 1, out)?;
            }
        } else if path
            .extension()
            .and_then(|s| s.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("md"))
        {
            out.push(path);
        }
    }
    Ok(())
}

pub(crate) fn run_platform_preflight_on_disk(
    project_root: &Path,
    platform: &str,
    daily_release_chapters: u32,
    warning_threshold_days: u32,
) -> Result<Value, String> {
    let chapters_dir = project_root.join("wiki").join("chapters");
    crate::agent_gate_policy::assert_no_symlink_in_ancestors(project_root, &chapters_dir)?;
    if crate::agent_gate_policy::is_symlink_or_reparse_point(&chapters_dir) {
        return Err(format!(
            "安全拒绝：章节目录不允许为符号链接或重解析点: {}",
            chapters_dir.display()
        ));
    }
    let mut files = Vec::new();
    collect_chapter_md_files(&chapters_dir, 0, &mut files)?;
    files.sort();

    let mut num_counts: BTreeMap<u32, u32> = BTreeMap::new();
    let mut final_count = 0u32;
    let mut draft_count = 0u32;
    let mut unnumbered_count = 0u32;
    let mut total_words = 0u64;
    let mut html_comments = 0u32;
    let mut wikilinks = 0u32;
    let mut markdown_tokens = 0u32;
    let mut zero_width_chars = 0u32;

    for path in files {
        let raw = std::fs::read_to_string(&path)
            .map_err(|e| format!("读取章节 {} 失败: {e}", path.display()))?;
        let (fm_num, status, body) = parse_chapter_frontmatter(&raw);
        if status == "archived" {
            continue;
        }
        let is_final = status == "final" || status == "done";
        if is_final {
            final_count += 1;
        } else {
            draft_count += 1;
            continue;
        }
        let file_name = path.file_name().and_then(|s| s.to_str()).unwrap_or("");
        match fm_num.or_else(|| extract_chapter_number_from_name(file_name)) {
            Some(n) => *num_counts.entry(n).or_insert(0) += 1,
            None => unnumbered_count += 1,
        }
        total_words += body
            .chars()
            .filter(|c| !c.is_whitespace() && *c != '\u{3000}')
            .count() as u64;
        let (hc, wl, md, zw) = count_platform_artifacts(body);
        html_comments += hc;
        wikilinks += wl;
        markdown_tokens += md;
        zero_width_chars += zw;
    }

    let mut missing_chapters = Vec::new();
    let mut duplicate_chapters = Vec::new();
    if let (Some(&first), Some(&last)) = (num_counts.keys().next(), num_counts.keys().next_back()) {
        for n in first..=last {
            match num_counts.get(&n).copied().unwrap_or(0) {
                0 => missing_chapters.push(n),
                c if c > 1 => duplicate_chapters.push(n),
                _ => {}
            }
        }
    }

    let is_contiguous =
        missing_chapters.is_empty() && duplicate_chapters.is_empty() && unnumbered_count == 0;
    let daily = daily_release_chapters.max(1);
    let warn_days = warning_threshold_days.max(3);
    let runway_days = ((final_count as f64 / daily as f64) * 10.0).floor() / 10.0;
    let runway_level = if final_count == 0 || runway_days < 3.0 {
        "critical"
    } else if runway_days < warn_days as f64 {
        "warning"
    } else {
        "healthy"
    };
    let shortfall_chapters = (warn_days * daily).saturating_sub(final_count);
    let total_artifacts = html_comments + wikilinks + markdown_tokens + zero_width_chars;

    Ok(json!({
        "platform": platform,
        "readOnly": true,
        "ready": final_count > 0 && is_contiguous,
        "chapters": {
            "finalCount": final_count,
            "draftCount": draft_count,
            "totalWords": total_words
        },
        "numberingAudit": {
            "isContiguous": is_contiguous,
            "missingChapters": missing_chapters,
            "duplicateChapters": duplicate_chapters,
            "unnumberedCount": unnumbered_count
        },
        "artifacts": {
            "htmlComments": html_comments,
            "wikilinks": wikilinks,
            "markdownTokens": markdown_tokens,
            "zeroWidthChars": zero_width_chars,
            "totalDetected": total_artifacts
        },
        "bufferRunway": {
            "bufferedChapters": final_count,
            "dailyReleaseChapters": daily,
            "warningThresholdDays": warn_days,
            "runwayDays": runway_days,
            "level": runway_level,
            "shortfallChapters": shortfall_chapters
        }
    }))
}

pub struct OpsExportPlatformPreflightTool;

impl McpTool for OpsExportPlatformPreflightTool {
    fn name(&self) -> &'static str {
        "ops.export_platform_preflight"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM read-only platform publish preflight: inspect chapter numbering gaps, markup/comment artifacts, and buffer runway days without mutating disk."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "platform": { "type": "string", "enum": PLATFORM_PROFILES },
                "dailyReleaseChapters": { "type": "integer", "minimum": 1, "maximum": 20 },
                "warningThresholdDays": { "type": "integer", "minimum": 1, "maximum": 90 }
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
        let parsed = (|| -> Result<(&'static str, u32, u32), ToolError> {
            let normalized = Value::Object(normalize_strict_object_args(
                args,
                tool,
                &["platform", "dailyReleaseChapters", "warningThresholdDays"],
                &[],
            )?);
            let platform = optional_enum_str(&normalized, tool, "platform", &PLATFORM_PROFILES)?
                .unwrap_or("zongheng");
            let daily = optional_int_in_range(&normalized, tool, "dailyReleaseChapters", 1, 20)?
                .unwrap_or(2) as u32;
            let warn = optional_int_in_range(&normalized, tool, "warningThresholdDays", 1, 90)?
                .unwrap_or(7) as u32;
            Ok((platform, daily, warn))
        })();

        Box::pin(async move {
            let (platform, daily, warn) = parsed?;
            let project_path = ctx.project_path().await?;
            tokio::task::spawn_blocking(move || {
                run_platform_preflight_on_disk(Path::new(&project_path), platform, daily, warn)
            })
            .await
            .map_err(|e| {
                ToolError::internal(format!("export_platform_preflight 后台任务失败: {e}"))
            })?
            .map_err(ToolError::internal)
        })
    }
}

// ── 2. 受控术语替换 preview / apply（挂载至 ops.export_book）────────────────

pub(crate) fn execute_batch_replace_preview(
    project_root: &Path,
    files: &[String],
    rule: &ReplaceRule,
) -> Result<Value, ToolError> {
    let diffs = batch_replace::batch_replace_preview(project_root, files, rule)
        .map_err(map_batch_replace_error)?;
    let file_hashes = compute_target_file_hashes(project_root, files)?;
    let confirm_token = issue_preview_token(project_root, files, rule, &diffs, file_hashes);
    let matched_files = diffs.iter().filter(|d| !d.is_unchanged()).count();
    let total_replacements: u32 = diffs.iter().map(|d| d.replacements).sum();
    Ok(json!({
        "dryRun": true,
        "confirmToken": confirm_token,
        "expiresInSec": PREVIEW_TOKEN_TTL_SECS,
        "scannedFiles": diffs.len(),
        "matchedFiles": matched_files,
        "totalReplacements": total_replacements,
        "diffs": diffs,
    }))
}

pub(crate) fn execute_batch_replace_apply_with_gate(
    project_root: &Path,
    files: &[String],
    rule: &ReplaceRule,
    confirm_token: &str,
    gate: Option<GateCheck<'_>>,
) -> Result<ApplyReport, ToolError> {
    let record = take_and_validate_preview_token(confirm_token, project_root, files, rule)?;
    batch_replace::batch_replace_apply_with_expected_hashes(
        project_root,
        files,
        rule,
        GateActor::Agent,
        gate,
        &record.file_hashes,
    )
    .map_err(map_batch_replace_error)
}

pub struct OpsBatchReplacePreviewTool;

impl McpTool for OpsBatchReplacePreviewTool {
    fn name(&self) -> &'static str {
        "ops.batch_replace_preview"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM dry-run batch literal replace preview via batch_replace.rs: scans up to 200 project-relative files with zero disk writes and issues a one-time confirmToken."
    }

    fn required_scope(&self) -> SessionScope {
        SessionScope::Project
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "files": {
                    "type": "array",
                    "items": { "type": "string", "minLength": 1, "maxLength": MAX_REL_PATH_CHARS },
                    "minItems": 1,
                    "maxItems": MAX_FILES_PER_BATCH
                },
                "find": { "type": "string", "minLength": 1, "maxLength": MAX_REPLACE_TERM_CHARS },
                "replace": { "type": "string", "maxLength": MAX_REPLACE_TERM_CHARS },
                "caseSensitive": { "type": "boolean" }
            },
            "required": ["files", "find", "replace"],
            "additionalProperties": false
        })
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        let tool = self.name();
        let parsed = (|| -> Result<(Vec<String>, ReplaceRule), ToolError> {
            let normalized = Value::Object(normalize_strict_object_args(
                args,
                tool,
                &["files", "find", "replace", "caseSensitive"],
                &["files", "find", "replace"],
            )?);
            parse_replace_inputs(&normalized, tool)
        })();

        Box::pin(async move {
            let (files, rule) = parsed?;
            let project_path = ctx.project_path().await?;
            tokio::task::spawn_blocking(move || {
                execute_batch_replace_preview(Path::new(&project_path), &files, &rule)
            })
            .await
            .map_err(|e| ToolError::internal(format!("batch_replace_preview 后台任务失败: {e}")))?
        })
    }
}

pub struct OpsBatchReplaceApplyTool;

impl McpTool for OpsBatchReplaceApplyTool {
    fn name(&self) -> &'static str {
        "ops.batch_replace_apply"
    }

    fn description(&self) -> &'static str {
        "Zero-LLM transactional batch literal replace apply via batch_replace.rs: requires confirmToken from batch_replace_preview, enforces AgentGate, 200-file cap, and atomic backup rollback."
    }

    fn required_scope(&self) -> SessionScope {
        SessionScope::Project
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "files": {
                    "type": "array",
                    "items": { "type": "string", "minLength": 1, "maxLength": MAX_REL_PATH_CHARS },
                    "minItems": 1,
                    "maxItems": MAX_FILES_PER_BATCH
                },
                "find": { "type": "string", "minLength": 1, "maxLength": MAX_REPLACE_TERM_CHARS },
                "replace": { "type": "string", "maxLength": MAX_REPLACE_TERM_CHARS },
                "caseSensitive": { "type": "boolean" },
                "confirmToken": { "type": "string", "minLength": 8, "maxLength": 128 }
            },
            "required": ["files", "find", "replace", "confirmToken"],
            "additionalProperties": false
        })
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        let tool = self.name();
        let parsed = (|| -> Result<(Vec<String>, ReplaceRule, String), ToolError> {
            let normalized = Value::Object(normalize_strict_object_args(
                args,
                tool,
                &["files", "find", "replace", "caseSensitive", "confirmToken"],
                &["files", "find", "replace", "confirmToken"],
            )?);
            let (files, rule) = parse_replace_inputs(&normalized, tool)?;
            let raw_token = normalized
                .get("confirmToken")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    ToolError::invalid_params(format!(
                        "{tool}: 缺少必填 `confirmToken`（请先执行 batch_replace_preview）"
                    ))
                })?;
            let token = validate_ascii_id(raw_token, tool, "confirmToken")?.to_string();
            Ok((files, rule, token))
        })();

        Box::pin(async move {
            let (files, rule, confirm_token) = parsed?;
            let project_path = ctx.project_path().await?;
            let report = tokio::task::spawn_blocking(move || {
                execute_batch_replace_apply_with_gate(
                    Path::new(&project_path),
                    &files,
                    &rule,
                    &confirm_token,
                    None,
                )
            })
            .await
            .map_err(|e| ToolError::internal(format!("batch_replace_apply 后台任务失败: {e}")))??;
            Ok(json!({
                "applied": report.applied,
                "drafts": report.drafts,
                "backupRoot": report.backup_root,
                "totalReplacements": report.total_replacements,
                "projectionStatusUpdated": report.projection_status_updated,
                "rollbackPerformed": report.rollback_performed,
            }))
        })
    }
}

/// 包装既有 `OpsExportBookTool` 为分域参数化分发器：
/// - `default_action = Some("export_book")` 100% 向下兼容既有无 `action` 调用；
/// - 合并 `input_schema` 显式保留 `additionalProperties: false`（满足 `steward_parity.rs:327`）；
/// - 挂入 `batch_replace_preview` / `batch_replace_apply` 子动作，零新增顶层工具。
pub(super) fn build_ops_export_book_tool() -> Arc<dyn McpTool> {
    Arc::new(ConsolidatedTool::new(
        "ops.export_book",
        "Zero-LLM sandboxed book export & transactional batch literal replace (action: export_book [default] | batch_replace_preview | batch_replace_apply).",
        SessionScope::Project,
        Some("export_book"),
        vec![
            SubAction::new("export_book", Arc::new(OpsExportBookTool)),
            SubAction::new(
                "batch_replace_preview",
                Arc::new(OpsBatchReplacePreviewTool),
            ),
            SubAction::new("batch_replace_apply", Arc::new(OpsBatchReplaceApplyTool)),
        ],
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mcp_server::protocol::{INVALID_PARAMS, PERMISSION_DENIED};
    use crate::mcp_server::state_bridge::BridgeOutcome;
    use crate::mcp_server::tools::build_registry;

    fn make_temp_project(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "nb-platform-export-{label}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(dir.join("wiki").join("chapters")).expect("mkdir chapters");
        dir
    }

    fn ctx_with_project_path(root: &Path) -> ToolContext {
        let root_str = root.to_string_lossy().to_string();
        let mut ctx = ToolContext::for_test();
        let bridge = ctx.bridge.clone();
        ctx.emit_event = Some(Arc::new(move |_event, payload| {
            let id = payload.get("id").and_then(Value::as_str).unwrap_or("");
            let op = payload.get("op").and_then(Value::as_str).unwrap_or("");
            let value = if op == "project" {
                json!({ "projectPath": root_str })
            } else {
                json!({ "ok": true, "op": op, "params": payload.get("params") })
            };
            bridge.resolve(
                id,
                BridgeOutcome {
                    ok: true,
                    value: Some(value),
                    error: None,
                },
            );
            Ok(())
        }));
        ctx
    }

    #[tokio::test]
    async fn registry_freezes_54_28_and_ops_export_book_keeps_backward_compat_and_strict_schema() {
        let reg = build_registry();
        assert_eq!(reg.len(), 54);
        assert_eq!(reg.privileged_tools().len(), 28);

        let tool = reg
            .resolve_tool("ops.export_book")
            .expect("ops.export_book");
        let schema = tool.input_schema();
        assert_eq!(schema["additionalProperties"], json!(false));
        assert!(schema.get("required").is_none());

        let root = make_temp_project("compat");
        let ctx = ctx_with_project_path(&root);

        // 无 action 调用默认走 export_book 向下兼容
        let res = tool
            .call(
                &ctx,
                &json!({ "format": "markdown", "mode": "all", "exportPath": "exports/book.md" }),
            )
            .await
            .expect("legacy ops.export_book call without action must succeed");
        assert_eq!(res["params"]["action"], json!("export_book"));
        assert_eq!(res["params"]["format"], json!("markdown"));

        // 非法 exportPath 仍被严格拦截
        let err = tool
            .call(&ctx, &json!({ "exportPath": "../escape.md" }))
            .await
            .expect_err("path traversal must fail");
        assert_eq!(err.code, INVALID_PARAMS);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn ops_read_export_platform_preflight_detects_gaps_artifacts_and_runway() {
        let root = make_temp_project("preflight");
        std::fs::write(
            root.join("wiki/chapters/ch01.md"),
            "---\nchapter_number: 1\nchapter_status: final\n---\n<!-- /beat 钩子 -->\n林渊手持**青霜剑**走入[[青云宗]]。\n",
        )
        .unwrap();
        std::fs::write(
            root.join("wiki/chapters/ch03.md"),
            "---\nchapter_number: 3\nchapter_status: final\n---\n第三章正文。\n",
        )
        .unwrap();
        std::fs::write(
            root.join("wiki/chapters/ch04.md"),
            "---\nchapter_number: 4\nchapter_status: draft\n---\n草稿不计入正式章。\n",
        )
        .unwrap();

        let reg = build_registry();
        let ops_read = reg.resolve_tool("ops.read").expect("ops.read");
        let ctx = ctx_with_project_path(&root);

        let out = ops_read
            .call(
                &ctx,
                &json!({
                    "action": "export_platform_preflight",
                    "platform": "zongheng",
                    "dailyReleaseChapters": 2,
                    "warningThresholdDays": 7
                }),
            )
            .await
            .expect("preflight must succeed");

        assert_eq!(out["platform"], json!("zongheng"));
        assert_eq!(out["readOnly"], json!(true));
        assert_eq!(out["ready"], json!(false));
        assert_eq!(out["chapters"]["finalCount"], json!(2));
        assert_eq!(out["chapters"]["draftCount"], json!(1));
        assert_eq!(out["numberingAudit"]["missingChapters"], json!([2]));
        assert!(out["artifacts"]["htmlComments"].as_u64().unwrap() >= 1);
        assert!(out["artifacts"]["wikilinks"].as_u64().unwrap() >= 1);
        assert_eq!(out["bufferRunway"]["level"], json!("critical"));

        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn batch_replace_requires_preview_enforces_gate_and_caps_200_files() {
        let root = make_temp_project("replace");
        let rel = "wiki/chapters/ch01.md".to_string();
        std::fs::write(root.join(&rel), "林舟拔出长剑，林舟转身离去。\n").unwrap();

        let reg = build_registry();
        let tool = reg
            .resolve_tool("ops.export_book")
            .expect("ops.export_book");
        let ctx = ctx_with_project_path(&root);

        // 1. 未经 preview 伪造 token -> INVALID_PARAMS 且原文件零改动
        let forged_err = tool
            .call(
                &ctx,
                &json!({
                    "action": "batch_replace_apply",
                    "files": [rel],
                    "find": "林舟",
                    "replace": "陆沉",
                    "confirmToken": "brp_00000000000000000000000000000000"
                }),
            )
            .await
            .expect_err("forged token must fail");
        assert_eq!(forged_err.code, INVALID_PARAMS);
        assert_eq!(
            std::fs::read_to_string(root.join(&rel)).unwrap(),
            "林舟拔出长剑，林舟转身离去。\n"
        );

        // 2. 超 200 文件上限直接拒绝
        let over_limit: Vec<String> = (0..=MAX_FILES_PER_BATCH)
            .map(|i| format!("wiki/chapters/c{i}.md"))
            .collect();
        let cap_err = tool
            .call(
                &ctx,
                &json!({
                    "action": "batch_replace_preview",
                    "files": over_limit,
                    "find": "林舟",
                    "replace": "陆沉"
                }),
            )
            .await
            .expect_err("over 200 files must fail");
        assert_eq!(cap_err.code, INVALID_PARAMS);

        // 3. 合法 preview 签发 confirmToken 且零写盘
        let preview = tool
            .call(
                &ctx,
                &json!({
                    "action": "batch_replace_preview",
                    "files": [rel],
                    "find": "林舟",
                    "replace": "陆沉"
                }),
            )
            .await
            .expect("preview must succeed");
        assert_eq!(preview["dryRun"], json!(true));
        assert_eq!(preview["totalReplacements"], json!(2));
        let token = preview["confirmToken"].as_str().expect("token").to_string();

        // 4. AgentGate 拒绝 -> PERMISSION_DENIED 且整批零副作用
        let deny_gate = |_p: &Path, _a: GateActor| -> Result<(), BatchReplaceError> {
            Err(BatchReplaceError::GateRejected("denied by policy".into()))
        };
        let rule = ReplaceRule {
            find: "林舟".to_string(),
            replace: "陆沉".to_string(),
            case_sensitive: false,
        };
        let gate_err = execute_batch_replace_apply_with_gate(
            &root,
            std::slice::from_ref(&rel),
            &rule,
            &token,
            Some(&deny_gate),
        )
        .expect_err("gate rejection must block apply");
        assert_eq!(gate_err.code, PERMISSION_DENIED);
        assert_eq!(
            std::fs::read_to_string(root.join(&rel)).unwrap(),
            "林舟拔出长剑，林舟转身离去。\n"
        );

        // 5. 原子一次性令牌在步骤 4 尝试后即被消费，重新 preview 后放行提交，且二次重放被拒绝
        let preview2 = tool
            .call(
                &ctx,
                &json!({
                    "action": "batch_replace_preview",
                    "files": [rel],
                    "find": "林舟",
                    "replace": "陆沉"
                }),
            )
            .await
            .expect("second preview must succeed");
        let token2 = preview2["confirmToken"]
            .as_str()
            .expect("token2")
            .to_string();
        let allow_gate = |_p: &Path, _a: GateActor| -> Result<(), BatchReplaceError> { Ok(()) };
        let report = execute_batch_replace_apply_with_gate(
            &root,
            std::slice::from_ref(&rel),
            &rule,
            &token2,
            Some(&allow_gate),
        )
        .expect("apply must succeed when gate allows");
        assert_eq!(report.total_replacements, 2);
        assert!(!report.backup_root.is_empty());
        assert_eq!(
            std::fs::read_to_string(root.join(&rel)).unwrap(),
            "陆沉拔出长剑，陆沉转身离去。\n"
        );

        let replay_err = execute_batch_replace_apply_with_gate(
            &root,
            std::slice::from_ref(&rel),
            &rule,
            &token2,
            Some(&allow_gate),
        )
        .expect_err("reused token must be rejected");
        assert_eq!(replay_err.code, INVALID_PARAMS);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn batch_replace_apply_rejects_concurrent_and_second_replay_of_same_token() {
        let root = make_temp_project("concurrent-replay");
        let rel = "wiki/chapters/ch01.md".to_string();
        std::fs::write(root.join(&rel), "甲甲\n").unwrap();

        let rule = ReplaceRule {
            find: "甲".to_string(),
            replace: "乙甲".to_string(),
            case_sensitive: false,
        };
        let preview = execute_batch_replace_preview(&root, std::slice::from_ref(&rel), &rule)
            .expect("preview must succeed");
        let token = preview["confirmToken"].as_str().expect("token").to_string();

        let barrier = Arc::new(std::sync::Barrier::new(2));
        let mut handles = Vec::new();
        for _ in 0..2 {
            let b = Arc::clone(&barrier);
            let root_c = root.clone();
            let rel_c = rel.clone();
            let rule_c = rule.clone();
            let token_c = token.clone();
            handles.push(std::thread::spawn(move || {
                b.wait();
                let allow_gate =
                    |_p: &Path, _a: GateActor| -> Result<(), BatchReplaceError> { Ok(()) };
                execute_batch_replace_apply_with_gate(
                    &root_c,
                    std::slice::from_ref(&rel_c),
                    &rule_c,
                    &token_c,
                    Some(&allow_gate),
                )
            }));
        }

        let mut ok_count = 0usize;
        let mut invalid_params_count = 0usize;
        for handle in handles {
            match handle.join().expect("thread join") {
                Ok(_) => ok_count += 1,
                Err(err) => {
                    assert_eq!(err.code, INVALID_PARAMS);
                    invalid_params_count += 1;
                }
            }
        }
        assert_eq!(
            ok_count, 1,
            "exactly one concurrent apply may consume confirmToken"
        );
        assert_eq!(
            invalid_params_count, 1,
            "concurrent replay must fail with INVALID_PARAMS"
        );
        // 若发生并发双执行，正文会变成 "乙乙甲乙乙甲\n"；单次执行必须精确为 "乙甲乙甲\n"
        assert_eq!(
            std::fs::read_to_string(root.join(&rel)).unwrap(),
            "乙甲乙甲\n"
        );

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn batch_replace_apply_fail_closed_when_disk_changes_after_preview() {
        let root = make_temp_project("sha-drift");
        let rel1 = "wiki/chapters/ch01.md".to_string();
        let rel2 = "wiki/chapters/ch02.md".to_string();
        std::fs::write(root.join(&rel1), "旧剑出鞘。\n").unwrap();
        std::fs::write(root.join(&rel2), "旧剑归鞘。\n").unwrap();

        let files = vec![rel1.clone(), rel2.clone()];
        let rule = ReplaceRule {
            find: "旧剑".to_string(),
            replace: "青霜剑".to_string(),
            case_sensitive: false,
        };
        let preview =
            execute_batch_replace_preview(&root, &files, &rule).expect("preview must succeed");
        let token = preview["confirmToken"].as_str().expect("token").to_string();

        // preview 后外部篡改 ch01 正文
        std::fs::write(root.join(&rel1), "旧剑出鞘（已被外部修改）。\n").unwrap();

        let allow_gate = |_p: &Path, _a: GateActor| -> Result<(), BatchReplaceError> { Ok(()) };
        let err =
            execute_batch_replace_apply_with_gate(&root, &files, &rule, &token, Some(&allow_gate))
                .expect_err("drifted file hash must fail-closed");
        assert_eq!(err.code, INVALID_PARAMS);
        assert!(
            err.message.contains("batch_replace_preview"),
            "msg={}",
            err.message
        );

        // 零部分落盘：ch01 与 ch02 均保持原样，且未创建 batch-replace 备份目录
        assert_eq!(
            std::fs::read_to_string(root.join(&rel1)).unwrap(),
            "旧剑出鞘（已被外部修改）。\n"
        );
        assert_eq!(
            std::fs::read_to_string(root.join(&rel2)).unwrap(),
            "旧剑归鞘。\n"
        );
        assert!(!root.join(".novel/drafts/batch-replace").exists());

        let _ = std::fs::remove_dir_all(&root);
    }
}
