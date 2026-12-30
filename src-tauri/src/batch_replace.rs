//! 事务式确定性批量替换（F-007）。
//!
//! 三条硬约束：
//! 1. **确定性**：只有字面量替换（可选大小写敏感），不做正则、不做语义替换，不调用任何模型；
//! 2. **先审后写**：每个目标先过 `agent_gate`；任一目标未放行则整批不动（零副作用）；
//! 3. **事务性**：drafts 先行（新内容先落 `.novel/drafts/`）→ 临时文件 + `fs::rename` 提交 →
//!    任一步失败即从备份逆序回滚，不留半成品。

use std::collections::{BTreeMap, BTreeSet};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use serde::{Deserialize, Serialize};

use crate::agent_gate::{self, GateActor};
use crate::err_ctx::ResultCtxExt;

static BATCH_TMP_SEQ: AtomicU64 = AtomicU64::new(0);
static BATCH_BACKUP_SEQ: AtomicU64 = AtomicU64::new(0);

/// 草稿与事务备份根（Draft-first 落点）。
pub const DRAFTS_ROOT: &str = ".novel/drafts/batch-replace";
/// 提交成功后刷新的投影状态文件。
pub const PROJECTION_STATUS_FILE: &str = ".novel/projection-status.json";
/// 单批文件数上限（防止误操作把整本书一次改穿）。
pub const MAX_FILES_PER_BATCH: usize = 200;
/// 确认门里的操作名（`agent_gate::DESTRUCTIVE_OPS` 已有此项）。
pub const BATCH_REPLACE_OP: &str = "batchReplace";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReplaceRule {
    /// 被替换的字面量；空串拒绝。
    pub find: String,
    /// 替换为的字面量（允许空串 = 删除）。
    pub replace: String,
    /// 是否大小写敏感（默认 false）。
    #[serde(default)]
    pub case_sensitive: bool,
}

impl ReplaceRule {
    fn validate(&self) -> Result<(), BatchReplaceError> {
        if self.find.is_empty() {
            return Err(BatchReplaceError::InvalidRule(
                "find must not be empty".to_string(),
            ));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LineChange {
    /// 1-based 行号。
    pub line: u32,
    pub before: String,
    pub after: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileDiff {
    /// 项目相对路径（正斜杠）。
    pub path: String,
    /// 该文件命中次数。
    pub replacements: u32,
    pub changes: Vec<LineChange>,
}

impl FileDiff {
    pub fn is_unchanged(&self) -> bool {
        self.replacements == 0
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ApplyReport {
    /// 实际提交的文件（相对路径）。
    pub applied: Vec<String>,
    /// 落在 drafts 里的新内容副本。
    pub drafts: Vec<String>,
    /// 事务备份目录（相对路径）。
    pub backup_root: String,
    pub total_replacements: u32,
    pub projection_status_updated: bool,
    /// 是否发生过回滚（回滚成功的批不会有任何 canonical 变更）。
    pub rollback_performed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BatchReplaceError {
    InvalidRule(String),
    InvalidTarget(String),
    TooManyFiles(usize),
    Io(String),
    /// 确认门未放行（整批零副作用）。
    GateRejected(String),
    /// 提交中途失败并已回滚。
    RolledBack(String),
}

impl std::fmt::Display for BatchReplaceError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            BatchReplaceError::InvalidRule(m) => write!(f, "BATCH_REPLACE_INVALID_RULE: {m}"),
            BatchReplaceError::InvalidTarget(m) => write!(f, "BATCH_REPLACE_INVALID_TARGET: {m}"),
            BatchReplaceError::TooManyFiles(n) => write!(
                f,
                "BATCH_REPLACE_TOO_MANY_FILES: {n} exceeds {MAX_FILES_PER_BATCH}"
            ),
            BatchReplaceError::Io(m) => write!(f, "BATCH_REPLACE_IO: {m}"),
            BatchReplaceError::GateRejected(m) => write!(f, "BATCH_REPLACE_GATE_REJECTED: {m}"),
            BatchReplaceError::RolledBack(m) => write!(f, "BATCH_REPLACE_ROLLED_BACK: {m}"),
        }
    }
}

impl std::error::Error for BatchReplaceError {}

fn relative_target(rel: &str) -> Result<String, BatchReplaceError> {
    let trimmed = rel.trim().replace('\\', "/");
    if trimmed.is_empty() {
        return Err(BatchReplaceError::InvalidTarget("empty path".to_string()));
    }
    if trimmed.chars().any(|c| c == '\0' || c.is_control()) {
        return Err(BatchReplaceError::InvalidTarget(format!(
            "path contains control character: {rel}"
        )));
    }
    if trimmed.starts_with('/') || trimmed.contains(':') || trimmed.contains("..") {
        return Err(BatchReplaceError::InvalidTarget(format!(
            "path must be project-relative without traversal: {rel}"
        )));
    }
    Ok(trimmed)
}

fn resolve(project_root: &Path, rel: &str) -> PathBuf {
    project_root.join(rel.replace('/', std::path::MAIN_SEPARATOR_STR))
}

fn rel_of(project_root: &Path, path: &Path) -> String {
    path.strip_prefix(project_root)
        .unwrap_or(path)
        .to_string_lossy()
        .replace('\\', "/")
}

fn push_case_folded(ch: char, out: &mut String) {
    match ch {
        'ß' | 'ẞ' => out.push_str("ss"),
        'ſ' => out.push('s'),
        _ => {
            for lc in ch.to_lowercase() {
                out.push(lc);
            }
        }
    }
}

fn fold_case_with_boundaries(input: &str) -> (String, Vec<Option<usize>>) {
    let mut folded = String::with_capacity(input.len());
    // `orig_at[folded_byte_idx]` = `Some(orig_byte_idx)` 当且仅当该折叠偏移精确对齐原字符串字符边界。
    let mut orig_at: Vec<Option<usize>> = Vec::with_capacity(input.len() + 1);
    for (orig_idx, ch) in input.char_indices() {
        let start_folded = folded.len();
        push_case_folded(ch, &mut folded);
        if folded.len() > start_folded {
            orig_at.push(Some(orig_idx));
            orig_at.resize(folded.len(), None);
        }
    }
    orig_at.push(Some(input.len()));
    (folded, orig_at)
}

/// 单行字面量替换；大小写不敏感时通过折叠偏移映射还原精确原字节区间，
/// 安全处理变长 Unicode 大小写折叠（`İ` / `ß` / `ẞ` / `K`）且绝不切片越界或 panic。
fn replace_literal(haystack: &str, rule: &ReplaceRule) -> (String, u32) {
    if rule.find.is_empty() {
        return (haystack.to_string(), 0);
    }
    if rule.case_sensitive {
        let hits = haystack.matches(&rule.find).count() as u32;
        return (haystack.replace(&rule.find, &rule.replace), hits);
    }
    let mut folded_needle = String::with_capacity(rule.find.len());
    for ch in rule.find.chars() {
        push_case_folded(ch, &mut folded_needle);
    }
    if folded_needle.is_empty() {
        return (haystack.to_string(), 0);
    }
    let (folded_hay, orig_at) = fold_case_with_boundaries(haystack);
    let mut out = String::with_capacity(haystack.len());
    let mut hits = 0u32;
    let mut orig_cursor = 0usize;
    let mut search_pos = 0usize;

    while search_pos < folded_hay.len() {
        let Some(rel) = folded_hay[search_pos..].find(&folded_needle) else {
            break;
        };
        let f_start = search_pos + rel;
        let f_end = f_start + folded_needle.len();
        if let (Some(o_start), Some(o_end)) = (orig_at[f_start], orig_at[f_end]) {
            out.push_str(&haystack[orig_cursor..o_start]);
            out.push_str(&rule.replace);
            orig_cursor = o_end;
            search_pos = f_end;
            hits += 1;
        } else {
            // 命中落在变长折叠字符内部（如 `ß`->"ss" 的半边或 `İ`->"i\u{307}" 的前半），跳过该字符继续扫描。
            let step = folded_hay[f_start..]
                .chars()
                .next()
                .map_or(1, char::len_utf8);
            search_pos = f_start + step;
        }
    }
    out.push_str(&haystack[orig_cursor..]);
    (out, hits)
}

fn scan_file(
    project_root: &Path,
    rel: &str,
    rule: &ReplaceRule,
) -> Result<(FileDiff, String), BatchReplaceError> {
    let path = resolve(project_root, rel);
    crate::agent_gate_policy::assert_no_symlink_in_ancestors(project_root, &path)
        .map_err(BatchReplaceError::InvalidTarget)?;
    if crate::agent_gate_policy::is_symlink_or_reparse_point(&path) {
        return Err(BatchReplaceError::InvalidTarget(format!(
            "refusing to read symlink or reparse point: {rel}"
        )));
    }
    let original = std::fs::read_to_string(&path)
        .map_err(|e| BatchReplaceError::Io(format!("read {rel} failed: {e}")))?;

    let mut changes = Vec::new();
    let mut rewritten = String::with_capacity(original.len());
    let mut total = 0u32;
    for (idx, raw_line) in original.split_inclusive('\n').enumerate() {
        let (line, ending) = if let Some(stripped) = raw_line.strip_suffix("\r\n") {
            (stripped, "\r\n")
        } else if let Some(stripped) = raw_line.strip_suffix('\n') {
            (stripped, "\n")
        } else {
            (raw_line, "")
        };
        let (new_line, hits) = replace_literal(line, rule);
        if hits > 0 {
            total += hits;
            changes.push(LineChange {
                line: (idx + 1) as u32,
                before: line.to_string(),
                after: new_line.clone(),
            });
        }
        rewritten.push_str(&new_line);
        rewritten.push_str(ending);
    }

    Ok((
        FileDiff {
            path: rel.to_string(),
            replacements: total,
            changes,
        },
        rewritten,
    ))
}

/// 只读预览：确定性、零副作用（不建目录、不写文件）。
pub fn batch_replace_preview(
    project_root: &Path,
    files: &[String],
    rule: &ReplaceRule,
) -> Result<Vec<FileDiff>, BatchReplaceError> {
    rule.validate()?;
    if files.len() > MAX_FILES_PER_BATCH {
        return Err(BatchReplaceError::TooManyFiles(files.len()));
    }
    let mut out = Vec::with_capacity(files.len());
    for rel in files {
        let rel = relative_target(rel)?;
        let (diff, _) = scan_file(project_root, &rel, rule)?;
        out.push(diff);
    }
    Ok(out)
}

/// 确认门签名：可注入，便于在单测里把「事务」与「全局门状态」解耦。
pub type GateCheck<'a> = &'a dyn Fn(&Path, GateActor) -> Result<(), BatchReplaceError>;

/// 生产用的真实门：任何未放行的裁决都折算成整批拒绝。
fn real_gate(target: &Path, actor: GateActor) -> Result<(), BatchReplaceError> {
    let outcome = agent_gate::gate_authorize(BATCH_REPLACE_OP, &target.to_string_lossy(), actor);
    if outcome.may_proceed() {
        Ok(())
    } else {
        Err(BatchReplaceError::GateRejected(agent_gate::gate_error(
            &outcome,
        )))
    }
}

/// 事务式提交。`actor` 决定确认门强度：`User` 直接放行，`Agent`/`Cli`/`External`
/// 走确认流程（未确认即 `GateRejected`，整批零副作用）。
pub fn batch_replace_apply(
    project_root: &Path,
    files: &[String],
    rule: &ReplaceRule,
    actor: GateActor,
) -> Result<ApplyReport, BatchReplaceError> {
    batch_replace_apply_with(project_root, files, rule, actor, &real_gate)
}

fn unique_batch_tmp_path(canonical: &Path) -> Result<PathBuf, String> {
    let parent = canonical
        .parent()
        .ok_or_else(|| format!("target has no parent directory: {}", canonical.display()))?;
    let seq = BATCH_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    Ok(parent.join(format!(".nb-batch-{}-{seq}.tmp", std::process::id())))
}

const BATCH_RENAME_MAX_ATTEMPTS: usize = 6;

fn is_retryable_windows_rename_error(err: &std::io::Error) -> bool {
    #[cfg(windows)]
    {
        matches!(err.raw_os_error(), Some(5 | 32 | 33))
    }
    #[cfg(not(windows))]
    {
        let _ = err;
        false
    }
}

fn rename_batch_file_with_retry<F>(
    tmp: &Path,
    canonical: &Path,
    mut rename_fn: F,
) -> std::io::Result<()>
where
    F: FnMut(&Path, &Path) -> std::io::Result<()>,
{
    let mut attempt = 0usize;
    loop {
        match rename_fn(tmp, canonical) {
            Ok(()) => return Ok(()),
            Err(err)
                if attempt + 1 < BATCH_RENAME_MAX_ATTEMPTS
                    && is_retryable_windows_rename_error(&err) =>
            {
                attempt += 1;
                std::thread::sleep(std::time::Duration::from_millis(15 * (attempt as u64)));
            }
            Err(err) => return Err(err),
        }
    }
}

fn commit_batch_file(canonical: &Path, rewritten: &str) -> Result<(), String> {
    let tmp = unique_batch_tmp_path(canonical)?;
    crate::commands::file_sync::mark_app_write_path(&tmp);
    let write_res = (|| -> Result<(), String> {
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)
            .ctx_fmt(format_args!("create temp file '{}' failed", tmp.display()))?;
        file.write_all(rewritten.as_bytes())
            .ctx_fmt(format_args!("write temp file '{}' failed", tmp.display()))?;
        file.sync_all()
            .ctx_fmt(format_args!("sync temp file '{}' failed", tmp.display()))?;
        drop(file);
        crate::commands::file_sync::mark_app_write_path(canonical);
        rename_batch_file_with_retry(&tmp, canonical, |src, dst| std::fs::rename(src, dst))
            .ctx_fmt(format_args!(
                "rename '{}' -> '{}' failed",
                tmp.display(),
                canonical.display()
            ))?;
        crate::commands::file_sync::mark_app_write_path(canonical);
        Ok(())
    })();
    if write_res.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    write_res
}

/// 事务实现本体（门可注入）。事务语义与 [`batch_replace_apply`] 完全一致。
pub fn batch_replace_apply_with(
    project_root: &Path,
    files: &[String],
    rule: &ReplaceRule,
    actor: GateActor,
    gate: GateCheck<'_>,
) -> Result<ApplyReport, BatchReplaceError> {
    batch_replace_apply_inner(project_root, files, rule, actor, gate, &commit_batch_file)
}

/// 带 preview SHA-256 指纹预检的事务实现：在持有 `FILE_MUTATION_LOCK` 写盘前逐文件复核内容哈希，
/// 任一文件漂移/新增/缺失即 fail-closed 拒绝落盘。
pub(crate) fn batch_replace_apply_with_expected_hashes(
    project_root: &Path,
    files: &[String],
    rule: &ReplaceRule,
    actor: GateActor,
    gate: Option<GateCheck<'_>>,
    expected_hashes: &BTreeMap<PathBuf, String>,
) -> Result<ApplyReport, BatchReplaceError> {
    let gate_fn: GateCheck<'_> = gate.unwrap_or(&real_gate);
    batch_replace_apply_inner_checked(
        project_root,
        files,
        rule,
        actor,
        gate_fn,
        Some(expected_hashes),
        &commit_batch_file,
    )
}

fn verify_expected_file_hashes(
    project_root: &Path,
    files: &[String],
    expected_hashes: &BTreeMap<PathBuf, String>,
) -> Result<(), BatchReplaceError> {
    let mut current_paths = BTreeSet::new();
    for raw in files {
        let rel = relative_target(raw)?;
        current_paths.insert(resolve(project_root, &rel));
    }
    if current_paths.len() != expected_hashes.len()
        || !current_paths
            .iter()
            .all(|path| expected_hashes.contains_key(path))
    {
        return Err(BatchReplaceError::InvalidTarget(
            "目标文件清单与 preview 快照不一致，请重新执行 batch_replace_preview".to_string(),
        ));
    }
    for (abs_path, expected_sha256) in expected_hashes {
        crate::agent_gate_policy::assert_no_symlink_in_ancestors(project_root, abs_path)
            .map_err(BatchReplaceError::InvalidTarget)?;
        if crate::agent_gate_policy::is_symlink_or_reparse_point(abs_path) {
            return Err(BatchReplaceError::InvalidTarget(format!(
                "refusing to verify symlink or reparse point: {}",
                rel_of(project_root, abs_path)
            )));
        }
        let bytes = std::fs::read(abs_path).map_err(|err| {
            BatchReplaceError::InvalidTarget(format!(
                "目标文件 '{}' 已缺失或不可读（{err}），请重新执行 batch_replace_preview",
                rel_of(project_root, abs_path)
            ))
        })?;
        let actual_sha256 = crate::mcp_server::writes::sha256_hex(&bytes);
        if actual_sha256 != *expected_sha256 {
            return Err(BatchReplaceError::InvalidTarget(format!(
                "目标文件 '{}' 自 preview 后已变更，请重新执行 batch_replace_preview",
                rel_of(project_root, abs_path)
            )));
        }
    }
    Ok(())
}

fn batch_replace_apply_inner(
    project_root: &Path,
    files: &[String],
    rule: &ReplaceRule,
    actor: GateActor,
    gate: GateCheck<'_>,
    commit_one: &dyn Fn(&Path, &str) -> Result<(), String>,
) -> Result<ApplyReport, BatchReplaceError> {
    batch_replace_apply_inner_checked(project_root, files, rule, actor, gate, None, commit_one)
}

fn batch_replace_apply_inner_checked(
    project_root: &Path,
    files: &[String],
    rule: &ReplaceRule,
    actor: GateActor,
    gate: GateCheck<'_>,
    expected_hashes: Option<&BTreeMap<PathBuf, String>>,
    commit_one: &dyn Fn(&Path, &str) -> Result<(), String>,
) -> Result<ApplyReport, BatchReplaceError> {
    rule.validate()?;
    if files.len() > MAX_FILES_PER_BATCH {
        return Err(BatchReplaceError::TooManyFiles(files.len()));
    }
    // 全局锁序 T4 (FILE_MUTATION_LOCK) -> T5 (GATE / file_sync)。
    let _mutation = crate::commands::fs::lock_file_mutations().map_err(BatchReplaceError::Io)?;

    if let Some(hashes) = expected_hashes {
        verify_expected_file_hashes(project_root, files, hashes)?;
    }

    let preview = batch_replace_preview(project_root, files, rule)?;
    let changed: Vec<FileDiff> = preview.into_iter().filter(|d| !d.is_unchanged()).collect();
    if changed.is_empty() {
        return Ok(ApplyReport {
            applied: Vec::new(),
            drafts: Vec::new(),
            backup_root: String::new(),
            total_replacements: 0,
            projection_status_updated: false,
            rollback_performed: false,
        });
    }

    // 1) 符号链接与确认门预检：任一目标不安全或未放行 → 整批不动。
    for diff in &changed {
        let target = resolve(project_root, &diff.path);
        crate::agent_gate_policy::assert_no_symlink_in_ancestors(project_root, &target)
            .map_err(BatchReplaceError::InvalidTarget)?;
        if crate::agent_gate_policy::is_symlink_or_reparse_point(&target) {
            return Err(BatchReplaceError::InvalidTarget(format!(
                "refusing to modify symlink or reparse point: {}",
                diff.path
            )));
        }
        gate(&target, actor)?;
    }

    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let drafts_root = project_root.join(DRAFTS_ROOT.replace('/', std::path::MAIN_SEPARATOR_STR));
    let mut batch_dir = drafts_root.join(format!(
        "{stamp}-{}",
        BATCH_BACKUP_SEQ.fetch_add(1, Ordering::Relaxed)
    ));
    while batch_dir.exists() {
        let next_seq = BATCH_BACKUP_SEQ.fetch_add(1, Ordering::Relaxed);
        batch_dir = drafts_root.join(format!("{stamp}-{next_seq}"));
    }
    let backup_root = batch_dir.join("backup");
    crate::agent_gate_policy::assert_no_symlink_in_ancestors(project_root, &backup_root)
        .map_err(BatchReplaceError::InvalidTarget)?;
    std::fs::create_dir_all(&backup_root)
        .ctx("create drafts failed")
        .map_err(BatchReplaceError::Io)?;

    // 2) drafts 先行：备份原文 + 落新内容副本。
    let mut staged: Vec<(String, PathBuf, String)> = Vec::new();
    let mut drafts_written: Vec<String> = Vec::new();
    let mut total = 0u32;
    for diff in &changed {
        let (_, rewritten) = scan_file(project_root, &diff.path, rule)?;
        let canonical = resolve(project_root, &diff.path);
        let backup = backup_root.join(&diff.path);
        let draft = batch_dir.join("new").join(&diff.path);
        for path in [backup.clone(), draft.clone()] {
            if let Some(parent) = path.parent() {
                std::fs::create_dir_all(parent)
                    .ctx("create dir failed")
                    .map_err(BatchReplaceError::Io)?;
            }
        }
        let original = std::fs::read_to_string(&canonical)
            .ctx_fmt(format_args!("read {} failed", diff.path))
            .map_err(BatchReplaceError::Io)?;
        std::fs::write(&backup, &original)
            .ctx("backup failed")
            .map_err(BatchReplaceError::Io)?;
        std::fs::write(&draft, &rewritten)
            .ctx("draft failed")
            .map_err(BatchReplaceError::Io)?;
        drafts_written.push(rel_of(project_root, &draft));
        total += diff.replacements;
        staged.push((diff.path.clone(), canonical, rewritten));
    }

    // 3) 提交：同目录唯一临时文件 + sync_all + rename；失败即逆序回滚。
    let mut committed: Vec<(String, PathBuf)> = Vec::new();
    for (rel, canonical, rewritten) in &staged {
        if let Err(err) = commit_one(canonical, rewritten) {
            let (restored, failed_paths) = rollback(&backup_root, &committed);
            if failed_paths.is_empty() {
                return Err(BatchReplaceError::RolledBack(format!(
                    "commit failed at {rel}: {err}; {restored} file(s) restored"
                )));
            }
            return Err(BatchReplaceError::RolledBack(format!(
                "commit failed at {rel}: {err}; PARTIAL ROLLBACK FAILURE ({restored} restored, failed: {}); backups preserved at {}",
                failed_paths.join(", "),
                rel_of(project_root, &backup_root)
            )));
        }
        committed.push((rel.clone(), canonical.clone()));
    }

    // 4) 投影状态刷新（失败不回滚正文：正文已是完整状态，投影可重建）。
    let projection_status_updated = mark_projection_status(project_root, stamp, total).is_ok();

    Ok(ApplyReport {
        applied: committed.iter().map(|(rel, _)| rel.clone()).collect(),
        drafts: drafts_written,
        backup_root: rel_of(project_root, &backup_root),
        total_replacements: total,
        projection_status_updated,
        rollback_performed: false,
    })
}

/// 从备份逆序恢复已提交的文件，返回 (恢复成功数, 恢复失败的相对路径列表)。
fn rollback(backup_root: &Path, committed: &[(String, PathBuf)]) -> (usize, Vec<String>) {
    let mut restored = 0usize;
    let mut failed = Vec::new();
    for (rel, canonical) in committed.iter().rev() {
        match std::fs::read(backup_root.join(rel)) {
            Ok(original) => {
                match crate::commands::fs::write_atomic_physical_bytes(canonical, &original) {
                    Ok(()) => restored += 1,
                    Err(err) => {
                        log::error!("[batch_replace] rollback write failed for {rel}: {err}");
                        failed.push(format!("{rel} ({err})"));
                    }
                }
            }
            Err(err) => {
                log::error!("[batch_replace] rollback backup read failed for {rel}: {err}");
                failed.push(format!("{rel} (read backup: {err})"));
            }
        }
    }
    (restored, failed)
}

fn mark_projection_status(
    project_root: &Path,
    stamp: u128,
    replacements: u32,
) -> Result<(), String> {
    let path =
        project_root.join(PROJECTION_STATUS_FILE.replace('/', std::path::MAIN_SEPARATOR_STR));
    crate::agent_gate_policy::assert_no_symlink_in_ancestors(project_root, &path)?;
    if crate::agent_gate_policy::is_symlink_or_reparse_point(&path) {
        return Err(format!(
            "refusing to write projection status symlink: {}",
            path.display()
        ));
    }
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).ctx_str()?;
    }
    let mut value: serde_json::Value = match std::fs::read_to_string(&path) {
        Ok(raw) => serde_json::from_str(&raw).ctx_fmt(format_args!(
            "corrupt projection status json '{}'",
            path.display()
        ))?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => serde_json::json!({}),
        Err(e) => {
            return Err(format!(
                "read projection status '{}' failed: {e}",
                path.display()
            ));
        }
    };
    if !value.is_object() {
        return Err(format!(
            "projection status '{}' root is not a JSON object",
            path.display()
        ));
    }
    value["batch_replace"] = serde_json::json!({
        "at": stamp as u64,
        "replacements": replacements,
        "reason": "batch replace committed",
    });
    let body = serde_json::to_string_pretty(&value).ctx_str()?;
    crate::commands::fs::write_atomic_physical_bytes(&path, format!("{body}\n").as_bytes())
}

// ── Tauri 命令 ──────────────────────────────────────────────────────────────

pub mod api {
    use super::*;

    fn assert_targets_within_scope(
        project_root: &Path,
        files: &[String],
        access: crate::fs_scope::Access,
    ) -> Result<(), String> {
        if files.len() > MAX_FILES_PER_BATCH {
            return Err(BatchReplaceError::TooManyFiles(files.len()).to_string());
        }
        for rel in files {
            let norm = relative_target(rel).ctx_str()?;
            let target = resolve(project_root, &norm);
            crate::fs_scope::assert_path(&target, access)?;
        }
        Ok(())
    }

    #[tauri::command]
    pub async fn batch_replace_preview(
        project_path: String,
        files: Vec<String>,
        rule: ReplaceRule,
    ) -> Result<Vec<FileDiff>, String> {
        crate::panic_guard::run_guarded_async("batch_replace_preview", async move {
            crate::app_lock::require_unlocked_async().await?;
            let root = Path::new(&project_path);
            crate::fs_scope::assert_path(root, crate::fs_scope::Access::Read)?;
            assert_targets_within_scope(root, &files, crate::fs_scope::Access::Read)?;
            crate::panic_guard::run_guarded_blocking("batch_replace_preview", move || {
                super::batch_replace_preview(Path::new(&project_path), &files, &rule).ctx_str()
            })
            .await
        })
        .await
    }

    #[tauri::command]
    pub async fn batch_replace_apply(
        project_path: String,
        files: Vec<String>,
        rule: ReplaceRule,
    ) -> Result<ApplyReport, String> {
        crate::panic_guard::run_guarded_async("batch_replace_apply", async move {
            crate::app_lock::require_unlocked_async().await?;
            let root = Path::new(&project_path);
            crate::fs_scope::assert_path(root, crate::fs_scope::Access::Write)?;
            assert_targets_within_scope(root, &files, crate::fs_scope::Access::Write)?;
            crate::panic_guard::run_guarded_blocking("batch_replace_apply", move || {
                super::batch_replace_apply(
                    Path::new(&project_path),
                    &files,
                    &rule,
                    GateActor::Agent,
                )
                .ctx_str()
            })
            .await
        })
        .await
    }
}

#[cfg(test)]
#[path = "batch_replace_tests.rs"]
mod batchreplace;

#[cfg(test)]
#[path = "batch_replace_w3c6_tests.rs"]
mod w3c6_tests;

#[cfg(test)]
mod issue192_tests {
    use super::*;

    fn ci_rule(find: &str, replace: &str) -> ReplaceRule {
        ReplaceRule {
            find: find.to_string(),
            replace: replace.to_string(),
            case_sensitive: false,
        }
    }

    #[test]
    fn variable_length_unicode_case_insensitive_replace_never_panics_or_skips() {
        // İ (2B -> "i\u{307}" 3B): 后续字符与自身均应精确匹配，不切分原字符也不 panic。
        assert_eq!(replace_literal("İa", &ci_rule("a", "X")), ("İX".into(), 1));
        assert_eq!(replace_literal("İa", &ci_rule("İ", "Y")), ("Ya".into(), 1));
        assert_eq!(replace_literal("İa", &ci_rule("i", "Z")), ("İa".into(), 0));
        assert_eq!(
            replace_literal("aİa", &ci_rule("a", "X")),
            ("XİX".into(), 2)
        );

        // ß / ẞ <-> ss 与 K (3B -> "k" 1B) 变长折叠。
        assert_eq!(
            replace_literal("Straße", &ci_rule("ss", "SS")),
            ("StraSSe".into(), 1)
        );
        assert_eq!(
            replace_literal("STRASSE", &ci_rule("ß", "ss")),
            ("STRAssE".into(), 1)
        );
        assert_eq!(
            replace_literal("Straße", &ci_rule("s", "X")),
            ("Xtraße".into(), 1)
        );
        assert_eq!(
            replace_literal("Kelvin K", &ci_rule("k", "K")),
            ("Kelvin K".into(), 2)
        );
    }

    #[test]
    fn scan_and_apply_preserve_crlf_and_mixed_line_endings() {
        let root = std::env::temp_dir().join(format!(
            "nb-batch-crlf-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(root.join("book")).expect("mkdir");
        std::fs::write(root.join("book/crlf.md"), "林舟一\r\n林舟二\r\n").expect("seed crlf");
        std::fs::write(root.join("book/no_eof.md"), "林舟一\r\n林舟二").expect("seed no_eof");
        std::fs::write(root.join("book/mixed.md"), "林舟一\r\n林舟二\n林舟三").expect("seed mixed");

        let allow = |_p: &Path, _a: GateActor| -> Result<(), BatchReplaceError> { Ok(()) };
        let report = batch_replace_apply_with(
            &root,
            &[
                "book/crlf.md".to_string(),
                "book/no_eof.md".to_string(),
                "book/mixed.md".to_string(),
            ],
            &ci_rule("林舟", "陆沉"),
            GateActor::User,
            &allow,
        )
        .expect("apply preserves line endings");
        assert_eq!(report.total_replacements, 7);
        assert_eq!(
            std::fs::read_to_string(root.join("book/crlf.md")).unwrap(),
            "陆沉一\r\n陆沉二\r\n"
        );
        assert_eq!(
            std::fs::read_to_string(root.join("book/no_eof.md")).unwrap(),
            "陆沉一\r\n陆沉二"
        );
        assert_eq!(
            std::fs::read_to_string(root.join("book/mixed.md")).unwrap(),
            "陆沉一\r\n陆沉二\n陆沉三"
        );

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn rapid_successive_applies_allocate_distinct_backup_directories() {
        let root = std::env::temp_dir().join(format!(
            "nb-batch-uniq-bak-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(root.join("book")).expect("mkdir");
        std::fs::write(root.join("book/c1.md"), "alpha\r\n").expect("seed");

        let allow = |_p: &Path, _a: GateActor| -> Result<(), BatchReplaceError> { Ok(()) };
        let r1 = batch_replace_apply_with(
            &root,
            &["book/c1.md".to_string()],
            &ci_rule("alpha", "beta"),
            GateActor::User,
            &allow,
        )
        .expect("first apply");
        let r2 = batch_replace_apply_with(
            &root,
            &["book/c1.md".to_string()],
            &ci_rule("beta", "gamma"),
            GateActor::User,
            &allow,
        )
        .expect("second apply");

        assert_ne!(
            r1.backup_root, r2.backup_root,
            "same-ms batch replaces must never share a backup directory"
        );
        assert_eq!(
            std::fs::read_to_string(root.join(&r1.backup_root).join("book/c1.md")).unwrap(),
            "alpha\r\n"
        );
        assert_eq!(
            std::fs::read_to_string(root.join(&r2.backup_root).join("book/c1.md")).unwrap(),
            "beta\r\n"
        );

        let _ = std::fs::remove_dir_all(&root);
    }

    #[cfg(windows)]
    #[test]
    fn commit_batch_file_rename_retries_transient_windows_sharing_and_access_denied() {
        let mut attempts = 0usize;
        let res = rename_batch_file_with_retry(Path::new("a.tmp"), Path::new("a.md"), |_, _| {
            attempts += 1;
            match attempts {
                1 => Err(std::io::Error::from_raw_os_error(5)),
                2 => Err(std::io::Error::from_raw_os_error(32)),
                3 => Err(std::io::Error::from_raw_os_error(33)),
                _ => Ok(()),
            }
        });
        assert!(res.is_ok(), "transient Windows errors 5/32/33 must retry");
        assert_eq!(attempts, 4);
    }
}
