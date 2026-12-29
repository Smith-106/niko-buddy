// SPDX-License-Identifier: GPL-3.0-only

//! StateBridge 纯文件系统只读操作的 Rust 原生卸载与无头/重载弹性回退（Audit G-19）。
//!
//! 覆盖 4 个零 LLM / 零磁盘写的纯文件系统只读操作：
//! `chapter-list`、`chapter-read`、`project-state`、`outline-read`。
//! 全部路径均执行 fail-closed 安全校验（禁止控制字符、`..`、相对路径、敏感目录、符号链接/重解析点与越界逃逸），
//! 并在提供 `TrustedWorkspacesStore` 时强制校验工作区白名单与 fail-closed 锁闭态。

use std::cmp::Ordering;
use std::fs;
use std::io::{ErrorKind, Read};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::{json, Map, Value};

use crate::agent_gate_policy::{
    assert_no_symlink_in_ancestors, is_windows_reserved_device_name,
    metadata_is_symlink_or_reparse_point, strip_path_under_root,
};
use crate::err_ctx::{OptionCtxExt, ResultCtxExt};
use crate::mcp_server::protocol::INTERNAL_ERROR;
use crate::mcp_server::registry::ToolError;
use crate::mcp_server::state_bridge::{
    StateQuery, PROJECT_DRIFT_ERROR_PREFIX, STATE_BRIDGE_RELOAD_ERROR_PREFIX,
};
use crate::mcp_server::tools::ToolContext;
use crate::mcp_server::trusted_workspaces::{clean_existing_dir_forward, TrustedWorkspacesStore};

const DEFAULT_CHAPTER_LIMIT: u64 = 200;
const MAX_CHAPTER_LIMIT: u64 = 2_000;
const MAX_NATIVE_READ_FILE_BYTES: u64 = 16 * 1024 * 1024;
const MAX_OUTLINE_TREE_DEPTH: usize = 30;
const MAX_OUTLINE_TREE_NODES: usize = 20_000;
const MAX_DIRECT_OUTLINE_FILES: usize = 80;

const OUTLINE_READ_MAX_CHAPTER: u64 = 100_000;
const OUTLINE_READ_MAX_OFFSET: u64 = 10_000_000;
const OUTLINE_READ_MAX_VOLUME: u64 = 10_000;
const OUTLINE_READ_MAX_WINDOW: u64 = 10;
const OUTLINE_DEFAULT_PAGE_LIMIT: u64 = 50;
const OUTLINE_MAX_PAGE_LIMIT: u64 = 200;
const OUTLINE_DEFAULT_FILE_LIMIT: u64 = 16_000;
const OUTLINE_MAX_FILE_LIMIT: u64 = 50_000;
const OUTLINE_MAX_FILENAME_CHARS: usize = 128;
const OUTLINE_MODEL_SCHEMA_VERSION: u64 = 2;

const OUTLINE_READ_ALLOWED_KEYS: [&str; 7] = [
    "chapterNumber",
    "window",
    "volume",
    "filename",
    "includeSummaryOnly",
    "offset",
    "limit",
];

/// 原生只读卸载执行结果。
pub(crate) enum NativeReadOutcome {
    /// 已由 Rust 原生文件系统路径接管并产出最终结果。
    Handled(Result<Value, String>),
    /// 当前 op 或参数需交回 WebView 状态桥处理。
    PassToBridge,
}

/// 判定状态桥 `op` 是否支持 Rust 原生只读卸载。
pub(crate) fn supports_native_read_offload(op: &str) -> bool {
    matches!(
        op,
        "chapter-list" | "chapter-read" | "project-state" | "outline-read"
    )
}

/// 判定状态桥错误是否属于 WebView 不可用/重载/超时类可回退故障。
///
/// 严禁在项目漂移（`PROJECT_DRIFT_ERROR_PREFIX` / `SESSION_PROJECT_MISMATCH`）或正常业务错误上回退。
pub(crate) fn should_fallback_on_bridge_error(err: &str) -> bool {
    if err.starts_with(PROJECT_DRIFT_ERROR_PREFIX) || err.contains("SESSION_PROJECT_MISMATCH") {
        return false;
    }
    err.starts_with(STATE_BRIDGE_RELOAD_ERROR_PREFIX)
        || err.contains("状态桥不可用")
        || err.contains("状态桥事件发送失败")
        || err.contains("状态桥请求被丢弃")
        || err.contains("超时")
        || err.contains("应用句柄未就绪")
        || err.to_ascii_lowercase().contains("timeout")
}

/// 在阻塞线程池中执行纯文件系统只读查询（校验路径、信任工作区、防符号链接逃逸）。
pub(crate) async fn execute_native_read(
    project_path: &str,
    query: &StateQuery,
    trusted_workspaces: Option<Arc<TrustedWorkspacesStore>>,
) -> Result<Value, String> {
    let project_owned = project_path.to_string();
    let query_owned = query.clone();
    tokio::task::spawn_blocking(move || {
        execute_native_read_blocking(&project_owned, &query_owned, trusted_workspaces.as_deref())
    })
    .await
    .ctx_sep("原生只读任务执行异常", "：")?
}

/// 若 `query.op` 支持原生只读卸载则执行并返回 `Handled`，否则返回 `PassToBridge`。
pub(crate) async fn try_execute_native_read(
    project_path: &str,
    query: &StateQuery,
    trusted_workspaces: Option<Arc<TrustedWorkspacesStore>>,
) -> NativeReadOutcome {
    if !supports_native_read_offload(&query.op) {
        return NativeReadOutcome::PassToBridge;
    }
    NativeReadOutcome::Handled(execute_native_read(project_path, query, trusted_workspaces).await)
}

/// `ToolContext::bridge_query` 的无头与重载/超时回退入口。
pub(crate) async fn fallback_ctx(
    ctx: &ToolContext,
    query: &StateQuery,
    original_err: ToolError,
    check_bridge_error: bool,
) -> Result<Value, ToolError> {
    if check_bridge_error
        && (original_err.code != INTERNAL_ERROR
            || !should_fallback_on_bridge_error(&original_err.message))
    {
        return Err(original_err);
    }
    let Some(bound) = ctx
        .session_id
        .as_deref()
        .zip(ctx.sessions.as_deref())
        .and_then(|(sid, s)| s.bound_project_of(sid))
    else {
        return Err(original_err);
    };
    match try_execute_native_read(&bound, query, ctx.trusted_workspaces.clone()).await {
        NativeReadOutcome::Handled(res) => res.map_err(ToolError::internal),
        NativeReadOutcome::PassToBridge => Err(original_err),
    }
}

fn execute_native_read_blocking(
    project_path: &str,
    query: &StateQuery,
    trusted_workspaces: Option<&TrustedWorkspacesStore>,
) -> Result<Value, String> {
    let root = validate_and_resolve_project_root(project_path, trusted_workspaces)?;
    match query.op.as_str() {
        "chapter-list" => handle_chapter_list(&root),
        "chapter-read" => handle_chapter_read(&root, query),
        "project-state" => handle_project_state(&root),
        "outline-read" => handle_outline_read(&root, query),
        other => Err(format!("原生只读卸载不支持 op: {other}")),
    }
}

// ── 安全路径守卫与受控文件读取 ─────────────────────────────────────────────

struct VerifiedProjectRoot {
    canon_root: PathBuf,
    normalized_path: String,
}

fn validate_and_resolve_project_root(
    project_path: &str,
    trusted_workspaces: Option<&TrustedWorkspacesStore>,
) -> Result<VerifiedProjectRoot, String> {
    let normalized = clean_existing_dir_forward(project_path)?;
    if let Some(store) = trusted_workspaces {
        if !store.is_path_trusted_or_child(project_path)? {
            return Err(format!(
                "项目路径不在受信任工作区白名单内，拒绝本地原生读取：'{normalized}'"
            ));
        }
    }
    let canon_root =
        fs::canonicalize(Path::new(&normalized)).ctx_quoted("无法规范化项目目录", &normalized)?;
    Ok(VerifiedProjectRoot {
        canon_root,
        normalized_path: normalized.trim_end_matches('/').to_string(),
    })
}

fn inspect_contained_entry(
    canon_root: &Path,
    target: &Path,
    check_ancestors: bool,
    reject_symlink: bool,
) -> Result<Option<(fs::Metadata, PathBuf)>, String> {
    if check_ancestors {
        assert_no_symlink_in_ancestors(canon_root, target)?;
    }
    let meta = match fs::symlink_metadata(target) {
        Ok(meta) => meta,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("无法检查路径 '{}': {e}", target.display())),
    };
    if metadata_is_symlink_or_reparse_point(&meta) {
        if reject_symlink {
            return Err(format!("拒绝符号链接或重解析点：'{}'", target.display()));
        }
        return Ok(None);
    }
    let canon = fs::canonicalize(target).ctx_quoted_path("无法规范化路径", target)?;
    if strip_path_under_root(canon_root, &canon).is_none() {
        return Err(format!("路径越出项目根边界：'{}'", target.display()));
    }
    Ok(Some((meta, canon)))
}

fn verify_existing_contained_dir(canon_root: &Path, dir: &Path) -> Result<Option<PathBuf>, String> {
    let Some((meta, canon)) = inspect_contained_entry(canon_root, dir, true, true)? else {
        return Ok(None);
    };
    if !meta.is_dir() {
        return Err(format!("目标路径不是目录：'{}'", dir.display()));
    }
    Ok(Some(canon))
}

fn read_safe_contained_file(canon_root: &Path, target: &Path) -> Result<Option<String>, String> {
    let Some((meta, canon)) = inspect_contained_entry(canon_root, target, true, true)? else {
        return Ok(None);
    };
    if !meta.is_file() {
        return Err(format!("目标路径不是常规文件：'{}'", target.display()));
    }
    if meta.len() > MAX_NATIVE_READ_FILE_BYTES {
        return Err(format!("文件超过原生读取上限：'{}'", target.display()));
    }
    let file = fs::File::open(&canon).ctx_quoted_path("打开文件失败", target)?;
    if !file
        .metadata()
        .ctx_quoted_path("读取文件元数据失败", target)?
        .is_file()
    {
        return Err(format!("目标句柄不是常规文件：'{}'", target.display()));
    }
    let mut buf = Vec::new();
    file.take(MAX_NATIVE_READ_FILE_BYTES + 1)
        .read_to_end(&mut buf)
        .ctx_quoted_path("读取文件失败", target)?;
    if buf.len() as u64 > MAX_NATIVE_READ_FILE_BYTES {
        return Err(format!("文件超过原生读取上限：'{}'", target.display()));
    }
    match String::from_utf8(buf) {
        Ok(text) => Ok(Some(text)),
        Err(_) => Err(format!("文件不是合法 UTF-8 文本：'{}'", target.display())),
    }
}

fn resolve_scope_dir(canon_root: &Path, scope: &str) -> Result<Option<(PathBuf, String)>, String> {
    for prefix in ["QM", "wiki"] {
        let dir = canon_root.join(prefix).join(scope);
        if let Some(canon) = verify_existing_contained_dir(canon_root, &dir)? {
            return Ok(Some((canon, format!("{prefix}/{scope}"))));
        }
    }
    Ok(None)
}

// ── 1 & 2. chapter-list & chapter-read ──────────────────────────────────────

struct NativeChapterEntry {
    name: String,
    display_path: String,
    disk_path: PathBuf,
}

fn is_draft_chapter_file(name: &str) -> bool {
    let lower = name.to_lowercase();
    lower == "draft.md"
        || lower.ends_with("-draft.md")
        || lower.ends_with("-去ai味稿.md")
        || lower.ends_with(".draft.md")
        || lower.ends_with(".tmp")
}

fn chapter_order_key(name: &str) -> u128 {
    let Some(start) = name.bytes().position(|b| b.is_ascii_digit()) else {
        return u128::MAX;
    };
    let len = name.as_bytes()[start..]
        .iter()
        .take_while(|b| b.is_ascii_digit())
        .count();
    name[start..start + len]
        .parse::<u128>()
        .unwrap_or(u128::MAX)
}

fn compare_natural_ci(a: &str, b: &str) -> Ordering {
    let (a_low, b_low) = (a.to_lowercase(), b.to_lowercase());
    let (mut a_rest, mut b_rest) = (a_low.as_str(), b_low.as_str());
    while !a_rest.is_empty() && !b_rest.is_empty() {
        if a_rest.as_bytes()[0].is_ascii_digit() && b_rest.as_bytes()[0].is_ascii_digit() {
            let a_len = a_rest.bytes().take_while(u8::is_ascii_digit).count();
            let b_len = b_rest.bytes().take_while(u8::is_ascii_digit).count();
            let a_trim = a_rest[..a_len].trim_start_matches('0');
            let b_trim = b_rest[..b_len].trim_start_matches('0');
            let ord = a_trim
                .len()
                .cmp(&b_trim.len())
                .then_with(|| a_trim.cmp(b_trim));
            if ord != Ordering::Equal {
                return ord;
            }
            a_rest = &a_rest[a_len..];
            b_rest = &b_rest[b_len..];
        } else {
            let (mut ac, mut bc) = (a_rest.chars(), b_rest.chars());
            let ord = ac.next().cmp(&bc.next());
            if ord != Ordering::Equal {
                return ord;
            }
            a_rest = ac.as_str();
            b_rest = bc.as_str();
        }
    }
    a_rest.len().cmp(&b_rest.len()).then_with(|| a.cmp(b))
}

fn list_chapters_native(
    root: &VerifiedProjectRoot,
) -> Result<(Option<PathBuf>, Vec<NativeChapterEntry>), String> {
    let Some((canon_dir, rel_prefix)) = resolve_scope_dir(&root.canon_root, "chapters")? else {
        return Ok((None, Vec::new()));
    };
    let read_dir = fs::read_dir(&canon_dir).ctx_quoted_path("读取章节目录失败", &canon_dir)?;
    let mut entries = Vec::new();
    for entry_res in read_dir {
        let entry = match entry_res {
            Ok(entry) => entry,
            Err(e) if e.kind() == ErrorKind::NotFound => continue,
            Err(e) => return Err(format!("遍历章节目录项失败 '{}': {e}", canon_dir.display())),
        };
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with('.')
            || !name.to_ascii_lowercase().ends_with(".md")
            || is_draft_chapter_file(&name)
        {
            continue;
        }
        let Some((meta, canon_file)) =
            inspect_contained_entry(&root.canon_root, &entry.path(), false, false)?
        else {
            continue;
        };
        if meta.is_file() {
            entries.push(NativeChapterEntry {
                display_path: format!("{}/{rel_prefix}/{name}", root.normalized_path),
                name,
                disk_path: canon_file,
            });
        }
    }
    entries.sort_by(|a, b| {
        chapter_order_key(&a.name)
            .cmp(&chapter_order_key(&b.name))
            .then_with(|| compare_natural_ci(&a.name, &b.name))
    });
    Ok((Some(canon_dir), entries))
}

fn handle_chapter_list(root: &VerifiedProjectRoot) -> Result<Value, String> {
    let (_, chapters) = list_chapters_native(root)?;
    let items: Vec<Value> = chapters
        .iter()
        .enumerate()
        .map(|(idx, ch)| json!({ "index": idx + 1, "name": ch.name, "path": ch.display_path }))
        .collect();
    Ok(json!({
        "projectPath": root.normalized_path,
        "total": items.len(),
        "chapters": items
    }))
}

fn normalize_chapter_selector(selector: &str) -> Result<&str, String> {
    let trimmed = selector.trim();
    if trimmed.is_empty() {
        return Err("chapter.read 需要章节序号或文件名".to_string());
    }
    if trimmed.contains(['/', '\\'])
        || trimmed.contains("..")
        || trimmed.chars().any(char::is_control)
    {
        return Err(format!("非法章节选择器：{trimmed}"));
    }
    Ok(trimmed)
}

fn reject_if_selector_is_symlink(
    chapters_dir: Option<&Path>,
    selector: &str,
) -> Result<(), String> {
    if let Some(dir) = chapters_dir {
        let candidate = dir.join(selector);
        if fs::symlink_metadata(&candidate)
            .is_ok_and(|meta| metadata_is_symlink_or_reparse_point(&meta))
        {
            return Err(format!("拒绝符号链接或重解析点：'{}'", candidate.display()));
        }
    }
    Ok(())
}

fn resolve_chapter<'a>(
    chapters: &'a [NativeChapterEntry],
    chapters_dir: Option<&Path>,
    trimmed: &str,
) -> Result<&'a NativeChapterEntry, String> {
    if trimmed.bytes().all(|b| b.is_ascii_digit()) {
        let Ok(index) = trimmed.parse::<usize>() else {
            return Err(format!(
                "章节序号越界：{trimmed}（当前共 {} 章）",
                chapters.len()
            ));
        };
        if !(1..=chapters.len()).contains(&index) {
            return Err(format!(
                "章节序号越界：{index}（当前共 {} 章）",
                chapters.len()
            ));
        }
        return Ok(&chapters[index - 1]);
    }
    if let Some(found) = chapters.iter().find(|c| c.name == trimmed).or_else(|| {
        chapters
            .iter()
            .find(|c| c.name.strip_suffix(".md") == Some(trimmed))
    }) {
        return Ok(found);
    }
    reject_if_selector_is_symlink(chapters_dir, trimmed)?;
    Err(format!("找不到章节文件：{trimmed}"))
}

fn slice_lines(content: &str, offset: u64, limit: u64) -> (String, usize, bool) {
    let lines: Vec<&str> = content
        .split('\n')
        .map(|line| line.strip_suffix('\r').unwrap_or(line))
        .collect();
    let total_lines = lines.len();
    let start = usize::try_from(offset)
        .unwrap_or(usize::MAX)
        .min(total_lines);
    let lim = usize::try_from(limit).unwrap_or(usize::MAX);
    let end = total_lines.min(start.saturating_add(lim));
    (lines[start..end].join("\n"), total_lines, end < total_lines)
}

fn handle_chapter_read(root: &VerifiedProjectRoot, query: &StateQuery) -> Result<Value, String> {
    let Some(raw_selector) = query.path.as_deref().filter(|s| !s.is_empty()) else {
        return Err("chapter-read 需要章节序号或文件名（path）".to_string());
    };
    let trimmed = normalize_chapter_selector(raw_selector)?;
    let (chapters_dir, chapters) = list_chapters_native(root)?;
    if chapters.is_empty() {
        reject_if_selector_is_symlink(chapters_dir.as_deref(), trimmed)?;
        return Err(format!(
            "项目下没有章节文件：{}/QM/chapters",
            root.normalized_path
        ));
    }
    let chapter = resolve_chapter(&chapters, chapters_dir.as_deref(), trimmed)?;
    let content = read_safe_contained_file(&root.canon_root, &chapter.disk_path)?
        .ok_or_fmt(format_args!("找不到章节文件：{}", chapter.name))?;
    let offset = query.offset.unwrap_or(0);
    let limit = query
        .limit
        .unwrap_or(DEFAULT_CHAPTER_LIMIT)
        .clamp(1, MAX_CHAPTER_LIMIT);
    let (text, total_lines, truncated) = slice_lines(&content, offset, limit);
    Ok(json!({
        "projectPath": root.normalized_path,
        "name": chapter.name,
        "path": chapter.display_path,
        "offset": offset,
        "limit": limit,
        "totalLines": total_lines,
        "truncated": truncated,
        "content": text
    }))
}

// ── 3. project-state ────────────────────────────────────────────────────────

fn handle_project_state(root: &VerifiedProjectRoot) -> Result<Value, String> {
    let status_path = root.canon_root.join(".novel").join("status.json");
    let Some(raw) = read_safe_contained_file(&root.canon_root, &status_path)? else {
        return Ok(json!({ "projectPath": root.normalized_path, "status": Value::Null }));
    };
    let stripped = raw.trim_start_matches('\u{FEFF}').trim();
    if stripped.is_empty() {
        return Ok(json!({ "projectPath": root.normalized_path, "status": Value::Null }));
    }
    let parsed: Value =
        serde_json::from_str(stripped).ctx_sep("解析 .novel/status.json 失败", "：")?;
    if !parsed.is_object() {
        return Err("状态文件 .novel/status.json 根节点必须是 JSON 对象".to_string());
    }
    Ok(json!({ "projectPath": root.normalized_path, "status": parsed }))
}

// ── 4. outline-read ─────────────────────────────────────────────────────────

struct OutlineReadParams {
    chapter_number: Option<u64>,
    window: u64,
    volume: Option<u64>,
    filename: Option<String>,
    include_summary_only: bool,
    offset: u64,
    limit: u64,
}

struct OutlineFileEntry {
    name: String,
    display_path: String,
    disk_path: PathBuf,
}

#[derive(Default)]
struct LoadedOutlineModel {
    loaded: bool,
    error: Option<String>,
    volumes_summary: Vec<Value>,
    chapters: Vec<Value>,
}

impl LoadedOutlineModel {
    fn with_error(msg: impl Into<String>) -> Self {
        Self {
            error: Some(msg.into()),
            ..Self::default()
        }
    }
}

struct OutlinePage(usize, usize, u64, u64, bool);

fn validate_outline_filename_native(raw: &str) -> Result<String, String> {
    if raw.is_empty() || raw != raw.trim() {
        return Err("outline.read 的 filename 必须是非空且无首尾空白的字符串".to_string());
    }
    if raw.chars().count() > OUTLINE_MAX_FILENAME_CHARS {
        return Err(format!(
            "filename 超过 {OUTLINE_MAX_FILENAME_CHARS} 字符上限"
        ));
    }
    if raw.contains("..")
        || raw.contains(['\\', '/', ':', '*', '?', '"', '<', '>', '|'])
        || raw.chars().any(char::is_control)
    {
        return Err(format!("outline.read 的 filename 非法：{raw}"));
    }
    if !raw.to_ascii_lowercase().ends_with(".md") || raw.starts_with('.') {
        return Err(format!("filename 必须非点号开头且以 .md 结尾：{raw}"));
    }
    let stem = &raw[..raw.len() - 3];
    let first_seg = stem.split('.').next().unwrap_or_default().trim_end();
    if is_windows_reserved_device_name(first_seg) {
        return Err(format!("outline.read 的 filename 无效或命中保留名：{raw}"));
    }
    Ok(raw.to_string())
}

fn parse_optional_u64_param(
    map: &Map<String, Value>,
    field: &str,
    min: u64,
    max: u64,
) -> Result<Option<u64>, String> {
    match map.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => match v.as_u64() {
            Some(n) if (min..=max).contains(&n) => Ok(Some(n)),
            _ => Err(format!("outline.read 的 {field} 必须是 {min}..{max} 整数")),
        },
    }
}

fn parse_outline_read_params(raw_params: Option<&Value>) -> Result<OutlineReadParams, String> {
    let empty = Map::new();
    let map = match raw_params {
        None | Some(Value::Null) => &empty,
        Some(Value::Object(obj)) => obj,
        Some(_) => return Err("outline.read 的 params 必须是对象".to_string()),
    };
    if let Some(unknown) = map
        .keys()
        .find(|k| !OUTLINE_READ_ALLOWED_KEYS.contains(&k.as_str()))
    {
        return Err(format!("outline.read 的参数未知：{unknown}"));
    }
    let filename = match map.get("filename") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(validate_outline_filename_native(s)?),
        Some(_) => return Err("outline.read 的 filename 必须是非空字符串".to_string()),
    };
    let chapter_number =
        parse_optional_u64_param(map, "chapterNumber", 1, OUTLINE_READ_MAX_CHAPTER)?;
    let window_opt = parse_optional_u64_param(map, "window", 0, OUTLINE_READ_MAX_WINDOW)?;
    let volume = parse_optional_u64_param(map, "volume", 1, OUTLINE_READ_MAX_VOLUME)?;
    let include_summary_only = match map.get("includeSummaryOnly") {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(_) => return Err("includeSummaryOnly 必须是 boolean".to_string()),
    };
    let offset = parse_optional_u64_param(map, "offset", 0, OUTLINE_READ_MAX_OFFSET)?.unwrap_or(0);
    if filename.is_some() && (chapter_number.is_some() || volume.is_some() || window_opt.is_some())
    {
        return Err("outline.read 参数冲突：filename 与 chapterNumber/volume/window 互斥".into());
    }
    if window_opt.is_some() && chapter_number.is_none() {
        return Err("outline.read 参数冲突：window 必须与 chapterNumber 同传".into());
    }
    let (def_lim, max_lim) = if filename.is_some() {
        (OUTLINE_DEFAULT_FILE_LIMIT, OUTLINE_MAX_FILE_LIMIT)
    } else {
        (OUTLINE_DEFAULT_PAGE_LIMIT, OUTLINE_MAX_PAGE_LIMIT)
    };
    let limit = parse_optional_u64_param(map, "limit", 1, max_lim)?.unwrap_or(def_lim);
    Ok(OutlineReadParams {
        chapter_number,
        window: window_opt.unwrap_or(0),
        volume,
        filename,
        include_summary_only,
        offset,
        limit,
    })
}

struct OutlineWalker<'a> {
    root: &'a VerifiedProjectRoot,
    remaining: usize,
    out: Vec<OutlineFileEntry>,
}

impl OutlineWalker<'_> {
    fn walk(&mut self, dir: &Path, rel_dir: &str, depth: usize) -> Result<(), String> {
        if depth >= MAX_OUTLINE_TREE_DEPTH || self.remaining == 0 {
            return Ok(());
        }
        let read_dir = fs::read_dir(dir).ctx_quoted_path("读取大纲目录失败", dir)?;
        let mut items = Vec::new();
        for entry_res in read_dir {
            let entry = match entry_res {
                Ok(entry) => entry,
                Err(e) if e.kind() == ErrorKind::NotFound => continue,
                Err(e) => return Err(format!("遍历大纲目录失败 '{}': {e}", dir.display())),
            };
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.starts_with('.') {
                continue;
            }
            if let Some((meta, canon)) =
                inspect_contained_entry(&self.root.canon_root, &entry.path(), false, false)?
            {
                items.push((meta.is_dir(), name, canon));
            }
        }
        items.sort_by(|a, b| {
            b.0.cmp(&a.0)
                .then_with(|| a.1.to_lowercase().cmp(&b.1.to_lowercase()))
                .then_with(|| a.1.cmp(&b.1))
        });
        for (is_dir, name, canon) in items {
            if self.remaining == 0 {
                break;
            }
            self.remaining -= 1;
            let child_rel = format!("{rel_dir}/{name}");
            if is_dir {
                self.walk(&canon, &child_rel, depth + 1)?;
            } else if name.to_ascii_lowercase().ends_with(".md") {
                self.out.push(OutlineFileEntry {
                    display_path: format!("{}/{child_rel}", self.root.normalized_path),
                    name,
                    disk_path: canon,
                });
            }
        }
        Ok(())
    }
}

type OutlineFileScan = (
    Option<(PathBuf, String)>,
    super::native_outline_diagnostics::ClassifiedOutlineFiles<OutlineFileEntry>,
);

fn collect_outline_files(root: &VerifiedProjectRoot) -> Result<OutlineFileScan, String> {
    let Some((canon_dir, rel_prefix)) = resolve_scope_dir(&root.canon_root, "outlines")? else {
        return Ok((
            None,
            super::native_outline_diagnostics::classify_outline_files(
                Vec::new(),
                |e: &OutlineFileEntry| (e.name.as_str(), e.display_path.as_str()),
            ),
        ));
    };
    let mut walker = OutlineWalker {
        root,
        remaining: MAX_OUTLINE_TREE_NODES,
        out: Vec::new(),
    };
    walker.walk(&canon_dir, &rel_prefix, 0)?;
    let classified = super::native_outline_diagnostics::classify_outline_files(walker.out, |e| {
        (e.name.as_str(), e.display_path.as_str())
    });
    Ok((Some((canon_dir, rel_prefix)), classified))
}

fn parse_outline_chapter(
    ch_val: &mut Value,
    vol_num: u64,
    migrate_v1: bool,
) -> Result<(u64, Value), String> {
    let Some(ch_obj) = ch_val.as_object_mut() else {
        return Err("模型校验失败：章节点不是对象".into());
    };
    if migrate_v1 && !ch_obj.get("pov").is_some_and(Value::is_string) {
        ch_obj.insert("pov".into(), Value::String(String::new()));
    }
    let ch_num = ch_obj
        .get("chapter")
        .and_then(Value::as_u64)
        .filter(|&n| n > 0)
        .ok_or_fmt(format_args!("卷 {vol_num} 存在非法章号"))?;
    if ch_obj.get("title").and_then(Value::as_str).is_none() {
        return Err(format!("卷 {vol_num} 第 {ch_num} 章缺少标题"));
    }
    Ok((ch_num, Value::Object(ch_obj.clone())))
}

fn extract_and_validate_outline_volumes(
    volumes_val: &mut [Value],
    migrate_v1: bool,
) -> Result<(Vec<Value>, Vec<Value>), String> {
    let mut indexed = Vec::with_capacity(volumes_val.len());
    for vol_val in volumes_val.iter_mut() {
        let vol_obj = vol_val.as_object_mut().ok_or("卷节点不是对象")?;
        let vol_num = vol_obj
            .get("number")
            .and_then(Value::as_u64)
            .filter(|&n| n > 0)
            .ok_or("卷号非法")?;
        let vol_title = vol_obj
            .get("title")
            .and_then(Value::as_str)
            .ok_or_fmt(format_args!("卷 {vol_num} 缺少 title"))?
            .to_string();
        let vol_arc = vol_obj
            .get("arc")
            .and_then(Value::as_str)
            .ok_or_fmt(format_args!("卷 {vol_num} 缺少 arc"))?
            .to_string();
        let ch_arr = vol_obj
            .get_mut("chapters")
            .and_then(Value::as_array_mut)
            .ok_or_fmt(format_args!("卷 {vol_num} 的 chapters 不是数组"))?;
        let mut ch_list = Vec::with_capacity(ch_arr.len());
        for ch_val in ch_arr.iter_mut() {
            ch_list.push(parse_outline_chapter(ch_val, vol_num, migrate_v1)?);
        }
        ch_list.sort_by_key(|(ch_num, _)| *ch_num);
        let summary = json!({
            "number": vol_num, "title": vol_title, "arc": vol_arc, "chapterCount": ch_list.len()
        });
        indexed.push((vol_num, summary, ch_list));
    }
    indexed.sort_by_key(|(vol_num, _, _)| *vol_num);
    let volumes_summary = indexed.iter().map(|(_, s, _)| s.clone()).collect();
    let all_chapters = indexed
        .into_iter()
        .flat_map(|(_, _, chs)| chs.into_iter().map(|(_, ch)| ch))
        .collect();
    Ok((volumes_summary, all_chapters))
}

fn load_outline_model_native(root: &VerifiedProjectRoot) -> Result<LoadedOutlineModel, String> {
    let model_path = root.canon_root.join(".novel").join("outline-model.json");
    let Some(raw) = read_safe_contained_file(&root.canon_root, &model_path)? else {
        return Ok(LoadedOutlineModel::default());
    };
    let stripped = raw.trim_start_matches('\u{FEFF}').trim();
    if stripped.is_empty() {
        return Ok(LoadedOutlineModel::default());
    }
    let Ok(mut parsed) = serde_json::from_str::<Value>(stripped) else {
        return Ok(LoadedOutlineModel::with_error("JSON 解析失败（语法错误）"));
    };
    let Some(record) = parsed.as_object_mut() else {
        return Ok(LoadedOutlineModel::with_error("根节点不是对象"));
    };
    let declared = match record.get("schemaVersion") {
        None => return Ok(LoadedOutlineModel::with_error("缺少 schemaVersion 字段")),
        Some(v) => match v.as_u64() {
            Some(n) if (1..=OUTLINE_MODEL_SCHEMA_VERSION).contains(&n) => n,
            Some(n) => {
                return Ok(LoadedOutlineModel::with_error(format!(
                    "schemaVersion 不受支持：{n}"
                )));
            }
            None => {
                return Ok(LoadedOutlineModel::with_error(format!(
                    "schemaVersion 类型非法：{v}"
                )));
            }
        },
    };
    let Some(volumes_arr) = record.get_mut("volumes").and_then(Value::as_array_mut) else {
        return Ok(LoadedOutlineModel::with_error("volumes 不是数组"));
    };
    match extract_and_validate_outline_volumes(volumes_arr, declared == 1) {
        Ok((volumes_summary, chapters)) => Ok(LoadedOutlineModel {
            loaded: true,
            error: None,
            volumes_summary,
            chapters,
        }),
        Err(msg) => Ok(LoadedOutlineModel::with_error(msg)),
    }
}

fn to_outline_chapter_summary(ch: &Value) -> Value {
    fn str_of<'a>(v: &'a Value, k: &str) -> &'a str {
        v.get(k).and_then(Value::as_str).unwrap_or("")
    }
    let arr_len = |v: &Value, k: &str| v.get(k).and_then(Value::as_array).map_or(0, Vec::len);
    let foreshadow = ch.get("foreshadow");
    json!({
        "id": str_of(ch, "id"),
        "volume": ch.get("volume").and_then(Value::as_u64).unwrap_or(0),
        "chapter": ch.get("chapter").and_then(Value::as_u64).unwrap_or(0),
        "title": str_of(ch, "title"),
        "pov": str_of(ch, "pov"),
        "arc": str_of(ch, "arc"),
        "goal": ch.get("prose").map_or("", |p| str_of(p, "goal")),
        "entityCount": arr_len(ch, "entities"),
        "constraintCount": arr_len(ch, "constraints"),
        "foreshadowPlantCount": foreshadow.map_or(0, |f| arr_len(f, "plant")),
        "foreshadowPayoffCount": foreshadow.map_or(0, |f| arr_len(f, "payoff"))
    })
}

fn slice_utf16_window(content: &str, offset: usize, limit: usize) -> (String, usize, usize, bool) {
    let total_units: usize = content.chars().map(char::len_utf16).sum();
    let start_units = offset.min(total_units);
    let end_units = total_units.min(start_units.saturating_add(limit));
    let mut out = String::new();
    let mut pos = 0usize;
    for ch in content.chars() {
        let next = pos + ch.len_utf16();
        if next > start_units && pos < end_units {
            out.push(ch);
        }
        pos = next;
        if pos >= end_units {
            break;
        }
    }
    let out_units: usize = out.chars().map(char::len_utf16).sum();
    (
        out,
        total_units,
        start_units,
        start_units.saturating_add(out_units) < total_units,
    )
}

fn number_to_chinese_chapter(value: u64) -> String {
    const D: [&str; 10] = ["零", "一", "二", "三", "四", "五", "六", "七", "八", "九"];
    match value {
        0..=9 => D[value as usize].to_string(),
        10 => "十".to_string(),
        11..=19 => format!("十{}", D[(value - 10) as usize]),
        20..=99 => match (value / 10, value % 10) {
            (t, 0) => format!("{}十", D[t as usize]),
            (t, o) => format!("{}十{}", D[t as usize], D[o as usize]),
        },
        100..=999 => match (value / 100, value % 100) {
            (h, 0) => format!("{}百", D[h as usize]),
            (h, r @ 1..=9) => format!("{}百零{}", D[h as usize], D[r as usize]),
            (h, r) => format!("{}百{}", D[h as usize], number_to_chinese_chapter(r)),
        },
        _ => value.to_string(),
    }
}

fn read_frontmatter_chapter_number(content: &str) -> Option<u64> {
    let mut lines = content.trim_start_matches('\u{FEFF}').lines();
    if lines.next()?.trim() != "---" {
        return None;
    }
    lines
        .take_while(|line| line.trim() != "---")
        .find_map(|line| {
            let (k, v) = line.trim().split_once(':')?;
            (k.trim() == "chapter_number")
                .then(|| v.trim().trim_matches(['"', '\'']).parse::<u64>().ok())
                .flatten()
                .filter(|&n| n > 0)
        })
}

fn includes_chapter_marker(text: &str, chapter_number: u64) -> bool {
    let is_word = |c: char| c.is_ascii_alphanumeric() || c == '_';
    let compact: String = text.chars().filter(|c| !c.is_whitespace()).collect();
    let cn = number_to_chinese_chapter(chapter_number);
    if compact.contains(&format!("第{chapter_number}章")) || compact.contains(&format!("第{cn}章"))
    {
        return true;
    }
    let lower = text.to_ascii_lowercase();
    let num_str = chapter_number.to_string();
    let mut offset = 0usize;
    while let Some(rel) = lower[offset..].find("chapter") {
        let pos = offset + rel;
        let before_ok = lower[..pos].chars().next_back().is_none_or(|c| !is_word(c));
        let after_kw = &lower[pos + "chapter".len()..];
        if before_ok {
            let after_ws = after_kw.trim_start_matches(char::is_whitespace);
            if let Some(rest) = after_ws.strip_prefix(num_str.as_str()) {
                if rest.chars().next().is_none_or(|c| !is_word(c)) {
                    return true;
                }
            }
        }
        offset = pos + "chapter".len();
    }
    false
}

fn read_chapter_outline_direct_native(
    root: &VerifiedProjectRoot,
    outline_files: &[OutlineFileEntry],
    chapter_number: u64,
) -> Result<Option<String>, String> {
    let cap = |s: &str| slice_utf16_window(s, 0, OUTLINE_DEFAULT_FILE_LIMIT as usize).0;
    let mut loaded = Vec::new();
    for entry in outline_files.iter().take(MAX_DIRECT_OUTLINE_FILES) {
        let Some(text) = read_safe_contained_file(&root.canon_root, &entry.disk_path)? else {
            continue;
        };
        if text.trim().is_empty() {
            continue;
        }
        if read_frontmatter_chapter_number(&text) == Some(chapter_number) {
            return Ok(Some(cap(&text)));
        }
        loaded.push((entry, text));
    }
    Ok(loaded.iter().find_map(|(entry, text)| {
        (includes_chapter_marker(text, chapter_number)
            || includes_chapter_marker(&entry.display_path, chapter_number))
        .then(|| cap(text))
    }))
}

struct OutlineEnvelopeCtx<'a> {
    root: &'a VerifiedProjectRoot,
    model: &'a LoadedOutlineModel,
    outline_files_json: Vec<Value>,
    primary_files_json: Vec<Value>,
    archived_files_json: Vec<Value>,
    used_archived_fallback: bool,
    parse_diagnostics: Value,
}

impl OutlineEnvelopeCtx<'_> {
    fn envelope(&self, mode: &str, page: OutlinePage) -> Map<String, Value> {
        Map::from_iter([
            ("projectPath".into(), json!(self.root.normalized_path)),
            ("mode".into(), json!(mode)),
            ("modelLoaded".into(), json!(self.model.loaded)),
            ("modelError".into(), json!(self.model.error)),
            ("outlineFiles".into(), json!(self.outline_files_json)),
            ("primaryOutlineFiles".into(), json!(self.primary_files_json)),
            (
                "archivedOutlineFiles".into(),
                json!(self.archived_files_json),
            ),
            (
                "archivedCount".into(),
                json!(self.archived_files_json.len()),
            ),
            (
                "usedArchivedFallback".into(),
                json!(self.used_archived_fallback),
            ),
            ("parseDiagnostics".into(), self.parse_diagnostics.clone()),
            ("total".into(), json!(page.0)),
            ("filteredTotal".into(), json!(page.1)),
            ("offset".into(), json!(page.2)),
            ("limit".into(), json!(page.3)),
            ("hasMore".into(), json!(page.4)),
            (
                "meta".into(),
                json!({ "readOnly": true, "llmCalls": 0, "diskWrites": 0 }),
            ),
        ])
    }

    fn chapter_page(
        &self,
        mode: &str,
        matched: &[Value],
        opts: &OutlineReadParams,
    ) -> Map<String, Value> {
        let start = usize::try_from(opts.offset)
            .unwrap_or(usize::MAX)
            .min(matched.len());
        let lim = usize::try_from(opts.limit).unwrap_or(usize::MAX);
        let end = matched.len().min(start.saturating_add(lim));
        let paged = &matched[start..end];
        let chapters: Vec<Value> = if opts.include_summary_only {
            paged.iter().map(to_outline_chapter_summary).collect()
        } else {
            paged.to_vec()
        };
        let page = OutlinePage(
            self.model.chapters.len(),
            matched.len(),
            opts.offset,
            opts.limit,
            end < matched.len(),
        );
        let mut obj = self.envelope(mode, page);
        obj.insert("volumes".into(), json!(self.model.volumes_summary));
        obj.insert("chapters".into(), json!(chapters));
        obj
    }

    fn file_mode(
        &self,
        outlines_dir: Option<&(PathBuf, String)>,
        filename: &str,
        opts: &OutlineReadParams,
    ) -> Result<Value, String> {
        let Some((canon_dir, rel_prefix)) = outlines_dir else {
            return Err(format!("找不到大纲文件：{filename}"));
        };
        let content = read_safe_contained_file(&self.root.canon_root, &canon_dir.join(filename))?
            .ok_or_fmt(format_args!("找不到大纲文件：{filename}"))?;
        let off = usize::try_from(opts.offset).unwrap_or(usize::MAX);
        let lim = usize::try_from(opts.limit).unwrap_or(usize::MAX);
        let (slice, total_chars, start, has_more) = slice_utf16_window(&content, off, lim);
        let page = OutlinePage(
            total_chars,
            total_chars,
            u64::try_from(start).unwrap_or(u64::MAX),
            opts.limit,
            has_more,
        );
        let path = format!("{}/{rel_prefix}/{filename}", self.root.normalized_path);
        let mut obj = self.envelope("file", page);
        for (k, v) in [
            ("filename", json!(filename)),
            ("path", json!(path)),
            ("content", json!(slice)),
            ("totalChars", json!(total_chars)),
        ] {
            obj.insert(k.into(), v);
        }
        Ok(Value::Object(obj))
    }

    fn chapter_window_mode(
        &self,
        outline_files: &[OutlineFileEntry],
        chapter_number: u64,
        opts: &OutlineReadParams,
    ) -> Result<Value, String> {
        let range_start = chapter_number.saturating_sub(opts.window).max(1);
        let range_end = chapter_number.saturating_add(opts.window);
        let matched: Vec<Value> = self
            .model
            .chapters
            .iter()
            .filter(|ch| {
                ch.get("chapter")
                    .and_then(Value::as_u64)
                    .is_some_and(|n| (range_start..=range_end).contains(&n))
                    && opts
                        .volume
                        .is_none_or(|v| ch.get("volume").and_then(Value::as_u64) == Some(v))
            })
            .cloned()
            .collect();
        let direct_markdown = if opts.include_summary_only {
            None
        } else {
            read_chapter_outline_direct_native(self.root, outline_files, chapter_number)?
        };
        let mut obj = self.chapter_page("chapter_window", &matched, opts);
        for (k, v) in [
            ("chapterNumber", json!(chapter_number)),
            ("window", json!(opts.window)),
            ("range", json!({ "start": range_start, "end": range_end })),
            ("directMarkdown", json!(direct_markdown)),
        ] {
            obj.insert(k.into(), v);
        }
        if let Some(vol) = opts.volume {
            obj.insert("volume".into(), json!(vol));
        }
        Ok(Value::Object(obj))
    }

    fn overview_mode(
        &self,
        outline_files: &[OutlineFileEntry],
        opts: &OutlineReadParams,
    ) -> Result<Value, String> {
        let mut primary_markdown = None;
        if !self.model.loaded && !opts.include_summary_only {
            if let Some(first) = outline_files.first() {
                if let Some(raw) =
                    read_safe_contained_file(&self.root.canon_root, &first.disk_path)?
                {
                    if !raw.is_empty() {
                        primary_markdown = Some(
                            slice_utf16_window(&raw, 0, OUTLINE_DEFAULT_FILE_LIMIT as usize).0,
                        );
                    }
                }
            }
        }
        let mut obj = self.chapter_page("overview", &self.model.chapters, opts);
        obj.insert("primaryMarkdown".into(), json!(primary_markdown));
        Ok(Value::Object(obj))
    }
}

fn handle_outline_read(root: &VerifiedProjectRoot, query: &StateQuery) -> Result<Value, String> {
    let opts = parse_outline_read_params(query.params.as_ref())?;
    let model = load_outline_model_native(root)?;
    let (outlines_dir, classified) = collect_outline_files(root)?;
    let map_entries = |items: &[OutlineFileEntry]| -> Vec<Value> {
        items
            .iter()
            .map(|f| json!({ "name": f.name, "path": f.display_path }))
            .collect()
    };
    let outline_files = classified.selected();
    let parse_diagnostics = super::native_outline_diagnostics::build_outline_parse_diagnostics(
        model.loaded,
        &model.chapters,
    );
    let env = OutlineEnvelopeCtx {
        root,
        model: &model,
        outline_files_json: map_entries(outline_files),
        primary_files_json: map_entries(&classified.primary),
        archived_files_json: map_entries(&classified.archived),
        used_archived_fallback: classified.used_archived_fallback,
        parse_diagnostics,
    };
    if let Some(filename) = opts.filename.as_deref() {
        return env.file_mode(outlines_dir.as_ref(), filename, &opts);
    }
    if let Some(chapter_number) = opts.chapter_number {
        return env.chapter_window_mode(outline_files, chapter_number, &opts);
    }
    if let Some(vol) = opts.volume {
        let matched: Vec<Value> = env
            .model
            .chapters
            .iter()
            .filter(|ch| ch.get("volume").and_then(Value::as_u64) == Some(vol))
            .cloned()
            .collect();
        let mut obj = env.chapter_page("volume", &matched, &opts);
        obj.insert("volume".into(), json!(vol));
        return Ok(Value::Object(obj));
    }
    env.overview_mode(outline_files, &opts)
}

#[cfg(test)]
#[path = "native_read_offload_tests.rs"]
mod tests;
