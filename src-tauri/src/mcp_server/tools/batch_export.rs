use std::path::{Component, Path, PathBuf};

use serde_json::{json, Value};

use crate::err_ctx::{OptionCtxExt, ResultCtxExt};
use crate::mcp_server::registry::ToolError;
use crate::mcp_server::state_bridge::StateQuery;

use super::shared::*;

/// `chapter.batch` —— 一次起多章深章生成。
///
/// 不另写批量逻辑：每个元素都走同一个 `startPipelineTask`（与单章工具同一入口），
/// 只是把「起任务」这一步循环起来。参数校验在**起任何任务之前**完成，所以一个坏
/// 元素不会留下半批已启动的任务。
pub struct ChapterBatchTool;

/// 一次批量请求的上限。定上限是为了让一个写错循环的调用方不能一口气起上百章。
pub(super) const MAX_BATCH_CHAPTERS: usize = 10;

pub(super) fn parse_chapter_batch_requests(args: &Value) -> Result<Vec<Value>, ToolError> {
    let requests = args
        .get("requests")
        .and_then(|v| v.as_array())
        .ok_or_else(|| {
            ToolError::invalid_params("chapter.batch: `requests` 必须是非空数组".to_string())
        })?;
    if requests.is_empty() {
        return Err(ToolError::invalid_params(
            "chapter.batch: `requests` 不能为空".to_string(),
        ));
    }
    if requests.len() > MAX_BATCH_CHAPTERS {
        return Err(ToolError::invalid_params(format!(
            "chapter.batch: 一次最多 {MAX_BATCH_CHAPTERS} 章，收到 {}",
            requests.len()
        )));
    }
    let default_mode = optional_enum_str(
        args,
        "chapter.batch",
        "workflowMode",
        &["fast", "standard", "strict"],
    )?;
    // 先全量校验再起任务：半个批次启动、半个批次报错是最难收拾的状态。
    let mut normalized: Vec<Value> = Vec::with_capacity(requests.len());
    for (index, entry) in requests.iter().enumerate() {
        let user_request = entry
            .get("userRequest")
            .and_then(|v| v.as_str())
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                ToolError::invalid_params(format!(
                    "chapter.batch: requests[{index}].userRequest 必须是非空字符串"
                ))
            })?;
        let mut item = json!({ "userRequest": user_request });
        if let Some(n) = optional_positive_int(entry, "chapter.batch", "chapterNumber")? {
            item["chapterNumber"] = json!(n);
        }
        let entry_label = format!("chapter.batch: requests[{index}]");
        let entry_mode = optional_enum_str(
            entry,
            &entry_label,
            "workflowMode",
            &["fast", "standard", "strict"],
        )?;
        if let Some(mode) = entry_mode.or(default_mode) {
            item["workflowMode"] = json!(mode);
        }
        normalized.push(item);
    }
    Ok(normalized)
}

impl crate::mcp_server::registry::McpTool for ChapterBatchTool {
    fn name(&self) -> &'static str {
        "chapter.batch"
    }

    fn description(&self) -> &'static str {
        "Start deep-chapter generation for up to 10 chapters at once and return one taskId per chapter. Same pipeline as pipeline.run_chapter, so every result stays in the draft area and still needs user acceptance. Poll each task with pipeline.status."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "requests": {
                    "type": "array",
                    "minItems": 1,
                    "maxItems": MAX_BATCH_CHAPTERS,
                    "description": "Chapters to start, in reading order",
                    "items": {
                        "type": "object",
                        "properties": {
                            "userRequest": { "type": "string", "description": "What this chapter should accomplish" },
                            "chapterNumber": { "type": "integer", "minimum": 1 },
                            "workflowMode": { "type": "string", "enum": ["fast", "standard", "strict"], "description": "Depth preset: fast = no consensus/polish extras; standard = app settings (default); strict = both on. The consistency gate always runs." }
                        },
                        "required": ["userRequest"],
                        "additionalProperties": false
                    }
                },
                "workflowMode": { "type": "string", "enum": ["fast", "standard", "strict"], "description": "Default for entries that omit their own. Depth preset: fast = no consensus/polish extras; standard = app settings (default); strict = both on. The consistency gate always runs." }
            },
            "required": ["requests"],
            "additionalProperties": false
        })
    }

    fn required_scope(&self) -> crate::mcp_server::session::SessionScope {
        crate::mcp_server::session::SessionScope::Project
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        Box::pin(async move {
            let normalized = parse_chapter_batch_requests(args)?;
            let started = ctx
                .bridge_query(
                    StateQuery::new("pipeline-start-batch")
                        .with_params(json!({ "requests": normalized })),
                )
                .await?;
            Ok(json!({
                "tasks": started.get("tasks").cloned().unwrap_or(Value::Array(Vec::new())),
                "started": started.get("started").cloned().unwrap_or(Value::Null),
                "note": "每章一个 taskId，用 pipeline.status 逐个轮询；正文仍留在草稿区，需用户在应用内确认。",
            }))
        })
    }
}

fn is_symlink_or_reparse_point(meta: &std::fs::Metadata) -> bool {
    crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(meta)
}

fn component_matches_dir_name(comp: Option<Component<'_>>, expected: &str) -> bool {
    let expected = std::ffi::OsStr::new(expected);
    #[cfg(windows)]
    {
        matches!(comp, Some(Component::Normal(name)) if name == expected || name.eq_ignore_ascii_case(expected))
    }
    #[cfg(not(windows))]
    {
        matches!(comp, Some(Component::Normal(name)) if name == expected)
    }
}

type SymlinkMetaFn<'a> = &'a dyn Fn(&Path) -> std::io::Result<std::fs::Metadata>;
type CanonPathFn<'a> = &'a dyn Fn(&Path) -> std::io::Result<PathBuf>;

/// 逐级检查 `base` 下目录链：所有已存在目录必须非符号链接/Windows 重解析点、必须为目录，
/// 且规范路径不得逃逸出父级；尚未创建的目录段按原名拼接。
fn verify_controlled_subdir_chain(
    base: &Path,
    components: &[&std::ffi::OsStr],
) -> Result<PathBuf, ToolError> {
    verify_controlled_subdir_chain_with(base, components, &|p| std::fs::symlink_metadata(p), &|p| {
        std::fs::canonicalize(p)
    })
}

fn verify_controlled_subdir_chain_with(
    base: &Path,
    components: &[&std::ffi::OsStr],
    symlink_meta_fn: SymlinkMetaFn<'_>,
    canon_fn: CanonPathFn<'_>,
) -> Result<PathBuf, ToolError> {
    let mut current = base.to_path_buf();
    let mut anchored_parent = base.to_path_buf();
    let mut ancestor_missing = false;
    for part in components {
        current.push(part);
        if ancestor_missing {
            continue;
        }
        match symlink_meta_fn(&current) {
            Ok(meta) => {
                if is_symlink_or_reparse_point(&meta) {
                    return Err(ToolError::permission(format!(
                        "export.run: 受控导出目录链路不允许符号链接或重解析点：{}",
                        current.display()
                    )));
                }
                if !meta.is_dir() {
                    return Err(ToolError::invalid_params(format!(
                        "export.run: 导出路径的父级不是目录：{}",
                        current.display()
                    )));
                }
                let canon = canon_fn(&current)
                    .ctx_path("export.run: 无法解析导出目录", &current)
                    .map_err(ToolError::internal)?;
                if !canon.starts_with(&anchored_parent) || canon == anchored_parent {
                    return Err(ToolError::permission(format!(
                        "export.run: 受控导出目录发生路径逃逸：{}",
                        current.display()
                    )));
                }
                anchored_parent = canon.clone();
                current = canon;
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                ancestor_missing = true;
            }
            Err(e) => {
                return Err(ToolError::internal(format!(
                    "export.run: 无法检查导出目录 {}: {e}",
                    current.display()
                )));
            }
        }
    }
    Ok(current)
}

/// 将 `export.run` 的输出路径收口到活动项目 `<root>/backups/exports/` 受控沙箱内。
///
/// 安全不变量：
/// - 默认路径落在 `<root>/backups/exports/niko-buddy-backup-<secs>-<uuid8>.zip`（绝不写 `temp_dir`）；
/// - 拒绝控制字符、ADS `:`、`..`、半相对路径、符号链接/Windows 重解析点、项目外或非受控目录；
fn validate_raw_export_input(raw: &str) -> Result<&Path, ToolError> {
    if raw.chars().any(|c| c.is_control()) {
        return Err(ToolError::invalid_params(
            "export.run: `outputZipPath` 不允许包含控制字符",
        ));
    }
    if raw.ends_with('/') || raw.ends_with('\\') {
        return Err(ToolError::invalid_params(
            "export.run: `outputZipPath` 必须指向具体 .zip 文件而非目录",
        ));
    }
    if raw.replace('\\', "/").split('/').any(|seg| seg == "..") {
        return Err(ToolError::invalid_params(
            "export.run: `outputZipPath` 不允许包含 `..`",
        ));
    }
    let raw_path = Path::new(raw);
    if !raw_path.is_absolute()
        && (raw_path.has_root()
            || raw.starts_with('\\')
            || matches!(raw_path.components().next(), Some(Component::Prefix(_))))
    {
        return Err(ToolError::invalid_params(
            "export.run: `outputZipPath` 不允许使用半相对路径",
        ));
    }
    for comp in raw_path.components() {
        match comp {
            Component::ParentDir => {
                return Err(ToolError::invalid_params(
                    "export.run: `outputZipPath` 不允许包含 `..`",
                ));
            }
            Component::Normal(seg) => {
                let seg_str = seg.to_string_lossy();
                if seg_str.contains(':') {
                    return Err(ToolError::invalid_params(
                        "export.run: `outputZipPath` 不允许包含冒号或 NTFS 数据流（ADS）",
                    ));
                }
                if crate::agent_gate_policy::is_windows_reserved_device_name(&seg_str) {
                    return Err(ToolError::invalid_params(format!(
                        "export.run: `outputZipPath` 不允许使用 Windows 保留设备名：{seg_str}"
                    )));
                }
            }
            _ => {}
        }
    }
    Ok(raw_path)
}

fn resolve_absolute_export_path(
    root: &Path,
    exports_dir: &Path,
    raw: &str,
    raw_path: &Path,
) -> Result<PathBuf, ToolError> {
    resolve_absolute_export_path_with(
        root,
        exports_dir,
        raw,
        raw_path,
        &|p| std::fs::symlink_metadata(p),
        &|p| std::fs::canonicalize(p),
    )
}

fn resolve_absolute_export_path_with(
    root: &Path,
    exports_dir: &Path,
    raw: &str,
    raw_path: &Path,
    symlink_meta_fn: SymlinkMetaFn<'_>,
    canon_fn: CanonPathFn<'_>,
) -> Result<PathBuf, ToolError> {
    let (Some(raw_parent), Some(raw_file_name)) = (raw_path.parent(), raw_path.file_name()) else {
        return Err(ToolError::invalid_params(
            "export.run: `outputZipPath` 缺少有效文件名或父目录",
        ));
    };

    let mut existing = raw_parent;
    let mut missing_tail = Vec::new();
    loop {
        match symlink_meta_fn(existing) {
            Ok(_) => break,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                let (Some(name), Some(parent)) = (existing.file_name(), existing.parent()) else {
                    return Err(ToolError::permission(format!(
                        "export.run: 输出路径不在活动项目的受控导出目录内：{raw}"
                    )));
                };
                missing_tail.push(name);
                existing = parent;
            }
            Err(e) => {
                return Err(ToolError::internal(format!(
                    "export.run: 无法检查输出路径 {}: {e}",
                    existing.display()
                )));
            }
        }
    }

    let existing_canon = canon_fn(existing)
        .ctx_path("export.run: 无法解析输出路径祖先", existing)
        .map_err(ToolError::internal)?;
    if !existing_canon.is_dir() {
        return Err(ToolError::invalid_params(format!(
            "export.run: 导出路径的父级不是目录：{}",
            existing.display()
        )));
    }
    if !existing_canon.starts_with(root) {
        return Err(ToolError::permission(format!(
            "export.run: 绝对输出路径必须位于活动项目的 backups/exports 目录内：{raw}"
        )));
    }

    // 从已存在祖先逐级回溯到活动项目根，拒绝项目内任何符号链接或重解析点。
    let mut walk = existing;
    loop {
        let walk_canon = canon_fn(walk)
            .ctx_path("export.run: 无法解析输出路径", walk)
            .map_err(ToolError::internal)?;
        let meta = symlink_meta_fn(walk)
            .ctx_path("export.run: 无法检查输出路径", walk)
            .map_err(ToolError::internal)?;
        if walk_canon == root {
            if is_symlink_or_reparse_point(&meta)
                && walk
                    .parent()
                    .and_then(|p| canon_fn(p).ok())
                    .is_some_and(|p_canon| p_canon.starts_with(root))
            {
                return Err(ToolError::permission(format!(
                    "export.run: 导出路径包含符号链接或重解析点：{}",
                    walk.display()
                )));
            }
            break;
        }
        if is_symlink_or_reparse_point(&meta) {
            return Err(ToolError::permission(format!(
                "export.run: 导出路径包含符号链接或重解析点：{}",
                walk.display()
            )));
        }
        let Some(parent) = walk.parent() else {
            return Err(ToolError::permission(format!(
                "export.run: 输出路径不在活动项目的受控导出目录内：{raw}"
            )));
        };
        walk = parent;
    }

    let mut resolved_parent = existing_canon;
    for part in missing_tail.into_iter().rev() {
        resolved_parent.push(part);
    }
    let rel_from_root = resolved_parent
        .strip_prefix(root)
        .ok()
        .ok_or_fmt(format_args!(
            "export.run: 绝对输出路径必须位于活动项目的 backups/exports 目录内：{raw}"
        ))
        .map_err(ToolError::permission)?;
    let mut rel_comps = rel_from_root.components();
    let in_backups = component_matches_dir_name(rel_comps.next(), "backups");
    let in_exports = component_matches_dir_name(rel_comps.next(), "exports");
    if !in_backups || !in_exports {
        return Err(ToolError::permission(format!(
            "export.run: 绝对输出路径必须位于活动项目的 backups/exports 目录内：{raw}"
        )));
    }
    let sub_parts: Vec<&std::ffi::OsStr> = rel_comps
        .filter_map(|comp| match comp {
            Component::Normal(seg) => Some(seg),
            _ => None,
        })
        .collect();
    let parent_dir =
        verify_controlled_subdir_chain_with(exports_dir, &sub_parts, symlink_meta_fn, canon_fn)?;
    Ok(parent_dir.join(raw_file_name))
}

fn verify_export_target_filename_and_freshness(candidate: &Path) -> Result<(), ToolError> {
    let file_name = candidate
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_msg("export.run: 输出路径缺少有效文件名")
        .map_err(ToolError::invalid_params)?;
    if crate::agent_gate_policy::is_windows_reserved_device_name(file_name) {
        return Err(ToolError::invalid_params(format!(
            "export.run: 输出文件名不允许使用 Windows 保留设备名：{file_name}"
        )));
    }
    let ext = candidate.extension().and_then(|e| e.to_str()).unwrap_or("");
    if !ext.eq_ignore_ascii_case("zip") {
        return Err(ToolError::invalid_params(
            "export.run: 输出文件必须使用 .zip 扩展名",
        ));
    }
    let stem = file_name.rsplit_once('.').map(|(s, _)| s).unwrap_or("");
    if stem.trim().is_empty() {
        return Err(ToolError::invalid_params(
            "export.run: 输出文件名主干（stem）不能为空",
        ));
    }

    let sidecar = crate::canon::export::sidecar_path(candidate);
    for (label, target) in [("导出目标", candidate), ("校验和文件", sidecar.as_path())] {
        match std::fs::symlink_metadata(target) {
            Ok(_) => {
                return Err(ToolError::invalid_params(format!(
                    "export.run: {label}已存在，禁止覆写：{}",
                    target.display()
                )));
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => {
                return Err(ToolError::internal(format!(
                    "export.run: 无法检查{label} {}: {e}",
                    target.display()
                )));
            }
        }
    }
    Ok(())
}

/// - 强制有效文件名、非空 stem、`.zip` 扩展名；
/// - 目标 `.zip` 与 `.zip.sha256` sidecar 均通过 `symlink_metadata` 禁止覆写已存在文件或符号链接。
pub(super) fn resolve_controlled_export_path(
    project_path: &Path,
    raw_output: Option<&str>,
) -> Result<PathBuf, ToolError> {
    let root =
        crate::mcp_server::writes::canonical_project(project_path).map_err(ToolError::internal)?;
    let exports_dir = verify_controlled_subdir_chain(
        &root,
        &[
            std::ffi::OsStr::new("backups"),
            std::ffi::OsStr::new("exports"),
        ],
    )?;

    let candidate = match raw_output.map(str::trim).filter(|s| !s.is_empty()) {
        None => {
            let secs = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0);
            let uuid8: String = uuid::Uuid::new_v4()
                .simple()
                .to_string()
                .chars()
                .take(8)
                .collect();
            exports_dir.join(format!("niko-buddy-backup-{secs}-{uuid8}.zip"))
        }
        Some(raw) => {
            let raw_path = validate_raw_export_input(raw)?;
            if !raw_path.is_absolute() {
                let rel_parts: Vec<&std::ffi::OsStr> = raw_path
                    .components()
                    .filter_map(|comp| match comp {
                        Component::Normal(seg) => Some(seg),
                        Component::CurDir => None,
                        _ => None,
                    })
                    .collect();
                let Some((&file_name, parent_parts)) = rel_parts.split_last() else {
                    return Err(ToolError::invalid_params(
                        "export.run: `outputZipPath` 缺少有效文件名",
                    ));
                };
                let parent_dir = verify_controlled_subdir_chain(&exports_dir, parent_parts)?;
                parent_dir.join(file_name)
            } else {
                resolve_absolute_export_path(&root, &exports_dir, raw, raw_path)?
            }
        }
    };

    verify_export_target_filename_and_freshness(&candidate)?;
    Ok(candidate)
}

/// 将 `canon_export_project` 结果映射为 MCP 输出：
/// 当 `result.success == false`（如导出被取消或底层写盘失败）时，必须返回 `ToolError`
/// （对应 MCP `isError: true`），严禁伪报成功或返回不存在的 `zipPath`。
pub(super) fn format_export_run_result(
    output: &str,
    result: crate::canon::export::CanonExportResult,
) -> Result<Value, ToolError> {
    if !result.success {
        let reason = result
            .error
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("导出已取消或未成功完成");
        return Err(ToolError::internal(format!(
            "export.run 导出失败: {reason}"
        )));
    }
    Ok(json!({
        "success": true,
        "zipPath": output,
        "fileCount": result.file_count,
        "totalSize": result.total_size,
        "checksumSha256": result.checksum_sha256,
        "sidecarPath": result.sidecar_path,
        "warnings": result.warnings,
        "error": result.error,
    }))
}

/// `export.run` —— 导出项目备份包（zip + SHA-256 旁挂）。
///
/// 在 Rust 侧直接调既有 `canon_export_project` 命令：它自己会过 `agent_gate` 并在失败
/// 时给出原因。这里**不**另写打包逻辑——备份包的格式、校验和与加密只有一份实现。
pub struct ExportRunTool;

pub(super) fn parse_export_run_args(
    args: &Value,
) -> Result<(Option<&str>, Option<String>), ToolError> {
    let raw_output = match args.get("outputZipPath") {
        None | Some(Value::Null) => None,
        Some(Value::String(raw)) => Some(raw.as_str()),
        Some(other) => {
            return Err(ToolError::invalid_params(format!(
                "export.run: `outputZipPath` 必须是字符串，收到 {other}"
            )))
        }
    };
    let passphrase = match args.get("passphrase") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => {
            if s.is_empty() {
                None
            } else {
                Some(s.clone())
            }
        }
        Some(other) => {
            return Err(ToolError::invalid_params(format!(
                "export.run: `passphrase` 必须是字符串，收到 {other}"
            )))
        }
    };
    Ok((raw_output, passphrase))
}

type ExportFuture<'a> = ToolFuture<'a, Result<crate::canon::export::CanonExportResult, String>>;
type ExportRunner<'a> =
    Box<dyn FnOnce(crate::canon::export::CanonExportRequest) -> ExportFuture<'a> + Send + 'a>;

async fn execute_export_run_with(
    ctx: &ToolContext,
    args: &Value,
    run_export: ExportRunner<'_>,
) -> Result<Value, ToolError> {
    let (raw_output, passphrase) = parse_export_run_args(args)?;
    let project_path = ctx.project_path().await?;
    let raw_output_owned = raw_output.map(str::to_string);
    let project_path_for_resolve = project_path.clone();
    let controlled = tokio::task::spawn_blocking(move || {
        resolve_controlled_export_path(
            Path::new(&project_path_for_resolve),
            raw_output_owned.as_deref(),
        )
    })
    .await
    .ctx("export.run 路径校验任务异常")
    .map_err(ToolError::internal)??;
    let output = controlled
        .to_str()
        .ok_or_msg("导出路径不是有效 UTF-8")
        .map_err(ToolError::internal)?
        .to_string();
    let request = crate::canon::export::CanonExportRequest {
        project_path,
        output_zip_path: output.clone(),
        passphrase,
    };
    let result = run_export(request).await.map_err(ToolError::internal)?;
    format_export_run_result(&output, result)
}

impl crate::mcp_server::registry::McpTool for ExportRunTool {
    fn name(&self) -> &'static str {
        "export.run"
    }

    fn description(&self) -> &'static str {
        "Export the whole project as a zip backup with a SHA-256 sidecar and an optional passphrase, using the same exporter as the in-app backup view. Output is strictly sandboxed under <project>/backups/exports/ with a .zip extension and never overwrites an existing .zip or .sha256 file. Defaults to a unique timestamped .zip inside <project>/backups/exports/ when no path is given."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "outputZipPath": { "type": "string", "description": "Optional .zip path inside <project>/backups/exports/ (relative path under exports/ or absolute path inside <project>/backups/exports/; forbids '..', symlinks, and overwriting existing .zip/.sha256; defaults to <project>/backups/exports/niko-buddy-backup-<secs>-<uuid8>.zip)" },
                "passphrase": { "type": "string", "description": "Optional local passphrase for AES-256 encryption" }
            },
            "additionalProperties": false
        })
    }

    fn required_scope(&self) -> crate::mcp_server::session::SessionScope {
        crate::mcp_server::session::SessionScope::Project
    }

    fn call<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: &'a Value,
    ) -> ToolFuture<'a, Result<Value, ToolError>> {
        Box::pin(async move {
            let app = ctx.app()?.clone();
            execute_export_run_with(
                ctx,
                args,
                Box::new(move |request| {
                    Box::pin(crate::canon::export::canon_export_project(app, request))
                }),
            )
            .await
        })
    }
}

#[cfg(test)]
#[path = "batch_export_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "batch_export_w3c2_tests.rs"]
mod w3c2_tests;

#[cfg(test)]
#[path = "batch_export_w3c3_tests.rs"]
mod w3c3_tests;

#[cfg(test)]
#[path = "batch_export_w3c5_tests.rs"]
mod w3c5_tests;
