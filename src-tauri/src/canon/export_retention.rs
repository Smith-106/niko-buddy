// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

//! 自动备份过滤/保留策略、`.sha256` sidecar 读写与恢复前保护性备份——自 `canon/export.rs` 拆分。

use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;

use tauri::AppHandle;

use crate::err_ctx::ResultCtxExt;

#[cfg(test)]
use super::export::CANCEL_TEST_RWLOCK;
use super::export::{
    ensure_project_dir_safe, failed_restore, make_progress_sender, make_stage_cb,
    pack_project_with_options_and_cancel, project_name_of, PackArchiveOptions, PackProgressCb,
    AUTO_BACKUP_DIR, AUTO_BACKUP_MAX_RETAIN, CANON_EXPORT_CANCEL,
};
use super::export_fs::{
    assert_no_symlink_in_ancestors, sanitize_reason, sidecar_path, unique_suffix, ComponentRoots,
    BACKUP_CANCELLED_ERR,
};
use super::export_types::{CanonAutoBackupRequest, CanonAutoBackupResult, CanonRestoreResult};

/// Issue #106：扁平 `.qm-drafts/*.md` frontmatter 头检查最大读取字节数（8 KiB）。
const MAX_DRAFT_FRONTMATTER_BYTES: u64 = 8 * 1024;
/// Issue #106：恢复前保护性备份滚动保留上限。
pub(super) const PRE_RESTORE_MAX_RETAIN: usize = 10;
/// Issue #106：里程碑备份滚动保留上限。
pub(super) const MILESTONE_MAX_RETAIN: usize = 30;
/// Issue #106：卷结算备份滚动保留上限。
pub(super) const ARC_SETTLE_MAX_RETAIN: usize = 30;

/// Issue #215-2：识别可离线重建的索引目录/文件，自动备份默认排除以控制单包体积：
/// - `canon-lancedb/`（zip 内 LanceDB 组件前缀，含 `auxiliary.idx` 等大体积索引）
/// - `.niko-buddy/lancedb/`（及 `niko-buddy-configs/lancedb/`）
/// - `chapter-ingest-output/*.vector-index.json`（含 `novel-configs/chapter-ingest-output/*.vector-index.json`）
pub(super) fn is_rebuildable_index_entry(entry_name: &str) -> bool {
    let lower = entry_name.to_ascii_lowercase();
    if lower.starts_with("canon-lancedb/")
        || lower.starts_with(".niko-buddy/lancedb/")
        || lower.contains("/.niko-buddy/lancedb/")
        || lower.starts_with("niko-buddy-configs/lancedb/")
    {
        return true;
    }
    (lower.starts_with("novel-configs/chapter-ingest-output/")
        || lower.starts_with("chapter-ingest-output/")
        || lower.contains("/chapter-ingest-output/"))
        && lower.ends_with(".vector-index.json")
}

/// Issue #96 + #182 + #215-2：自动备份在 `include_drafts == false`（默认）时排除
/// `.qm-drafts/archived/`、`.novel/drafts/archived/`、可重建缓存目录与可重建索引目录/文件。
pub(super) fn is_excluded_from_auto_backup(entry_name: &str) -> bool {
    if is_rebuildable_index_entry(entry_name) {
        return true;
    }
    let lower = entry_name.to_ascii_lowercase();
    if lower.starts_with("qm-drafts/archived/") || lower.starts_with("drafts/archived/") {
        return true;
    }
    lower
        .split('/')
        .rev()
        .skip(1)
        .any(|seg| matches!(seg, ".cache" | "cache" | "__pycache__"))
}

/// Issue #106：检查 `.qm-drafts/*.md` YAML frontmatter（最多读 8 KiB 到闭合 `---`），
/// 当 `status` 明确为 `failed` / `saved` / `archived` 时排除；不可读或格式异常一律 fail-safe 保留。
fn is_settled_qm_draft_file(disk_path: &Path) -> bool {
    let Ok(file) = fs::File::open(disk_path) else {
        return false;
    };
    let mut buf = Vec::with_capacity(1024);
    if std::io::Read::take(file, MAX_DRAFT_FRONTMATTER_BYTES)
        .read_to_end(&mut buf)
        .is_err()
    {
        return false;
    }
    let Ok(text) = std::str::from_utf8(&buf) else {
        return false;
    };
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut lines = text.lines();
    let Some(first) = lines.next() else {
        return false;
    };
    if first.trim() != "---" {
        return false;
    }
    let mut found_status: Option<&str> = None;
    let mut closed = false;
    for line in lines {
        let trimmed = line.trim();
        if trimmed == "---" || trimmed == "..." {
            closed = true;
            break;
        }
        if line.starts_with(' ') || line.starts_with('\t') {
            continue;
        }
        if let Some(rest) = line.strip_prefix("status:") {
            let without_comment = rest.split(" #").next().unwrap_or(rest).trim();
            let unquoted = without_comment
                .strip_prefix('"')
                .and_then(|s| s.strip_suffix('"'))
                .or_else(|| {
                    without_comment
                        .strip_prefix('\'')
                        .and_then(|s| s.strip_suffix('\''))
                })
                .unwrap_or(without_comment)
                .trim();
            found_status = Some(unquoted);
        }
    }
    if !closed {
        return false;
    }
    matches!(
        found_status.map(str::to_ascii_lowercase).as_deref(),
        Some("failed" | "saved" | "archived")
    )
}

/// Issue #96 + #106 + #182：`!include_drafts` 时综合判定条目是否应排除
/// （路径规则 + `.qm-drafts/**/*.md` 与 `.novel/drafts/**/*.md` frontmatter 已结算状态）。
pub(super) fn is_excluded_from_auto_backup_entry(entry_name: &str, disk_path: &Path) -> bool {
    if is_excluded_from_auto_backup(entry_name) {
        return true;
    }
    let lower = entry_name.to_ascii_lowercase();
    if (lower.starts_with("qm-drafts/") || lower.starts_with("drafts/")) && lower.ends_with(".md") {
        return is_settled_qm_draft_file(disk_path);
    }
    false
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AutoBackupBucket {
    Regular,
    PreRestore,
    Milestone,
    ArcSettle,
}

fn classify_auto_backup_bucket(file_name: &str) -> AutoBackupBucket {
    let lower = file_name.to_ascii_lowercase();
    let stem = lower.strip_suffix(".zip").unwrap_or(&lower);
    if stem.contains("pre-restore") || stem.contains("pre_restore") {
        AutoBackupBucket::PreRestore
    } else if stem.contains("milestone") {
        AutoBackupBucket::Milestone
    } else if [
        "arc-settle",
        "arc_settle",
        "settle-arc",
        "settle_arc",
        "volume-settle",
        "volume_settle",
        "settle-volume",
        "settle_volume",
        "volume-end",
        "volume_end",
        "vol-end",
        "vol_end",
        "arc-end",
        "arc_end",
    ]
    .iter()
    .any(|tag| stem.contains(tag))
    {
        AutoBackupBucket::ArcSettle
    } else {
        AutoBackupBucket::Regular
    }
}

/// Issue #96：识别里程碑 / 卷结算 / 恢复前保护性备份，与常规自动备份分桶保留。
#[cfg(test)]
pub(super) fn is_preserved_milestone_backup(file_name: &str) -> bool {
    classify_auto_backup_bucket(file_name) != AutoBackupBucket::Regular
}

fn prune_backup_bucket(
    mut zips: Vec<(u128, String, PathBuf)>,
    keep_latest: usize,
    current_output: &Path,
) {
    if zips.len() <= keep_latest {
        return;
    }
    // 按 (修改时间, 文件名) 降序排列，最新在前；保留前 keep_latest 份。
    zips.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));

    for (_, _, old_zip) in zips.into_iter().skip(keep_latest) {
        if old_zip == current_output {
            continue;
        }
        if let Err(e) = fs::remove_file(&old_zip) {
            log::warn!(
                "[canon_auto_backup] failed to prune old backup '{}': {e}",
                old_zip.display()
            );
            continue;
        }
        let sidecar = sidecar_path(&old_zip);
        if let Ok(meta) = fs::symlink_metadata(&sidecar) {
            if !crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta)
                && meta.is_file()
            {
                let _ = fs::remove_file(&sidecar);
            }
        }
    }
}

/// 清理 `backups/auto/` 下超过各自滚动上限的备份（常规 / `pre-restore` / `milestone` / `arc-settle` 分桶裁剪，并同步清理配对 `.sha256` sidecar）。
pub(super) fn prune_auto_backups(auto_dir: &Path, keep_latest: usize, current_output: &Path) {
    let Ok(read_dir) = fs::read_dir(auto_dir) else {
        return;
    };
    let mut regular_zips: Vec<(u128, String, PathBuf)> = Vec::new();
    let mut pre_restore_zips: Vec<(u128, String, PathBuf)> = Vec::new();
    let mut milestone_zips: Vec<(u128, String, PathBuf)> = Vec::new();
    let mut arc_settle_zips: Vec<(u128, String, PathBuf)> = Vec::new();
    for entry in read_dir.flatten() {
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta) || !meta.is_file()
        {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if !name.to_ascii_lowercase().ends_with(".zip") {
            continue;
        }
        let mtime_nanos = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let item = (mtime_nanos, name, path);
        match classify_auto_backup_bucket(&item.1) {
            AutoBackupBucket::Regular => regular_zips.push(item),
            AutoBackupBucket::PreRestore => pre_restore_zips.push(item),
            AutoBackupBucket::Milestone => milestone_zips.push(item),
            AutoBackupBucket::ArcSettle => arc_settle_zips.push(item),
        }
    }

    prune_backup_bucket(regular_zips, keep_latest, current_output);
    prune_backup_bucket(pre_restore_zips, PRE_RESTORE_MAX_RETAIN, current_output);
    prune_backup_bucket(milestone_zips, MILESTONE_MAX_RETAIN, current_output);
    prune_backup_bucket(arc_settle_zips, ARC_SETTLE_MAX_RETAIN, current_output);
}

/// 写标准 `sha256sum` 行格式：`<hex>  <filename>`（原子落盘）。
///
/// TASK-005 技能包复用同一 sidecar 范式（`<bundle>.sha256` 存 manifest sha256）。
pub(crate) fn write_checksum_sidecar(
    zip_path: &Path,
    checksum_hex: &str,
) -> Result<PathBuf, String> {
    let sp = sidecar_path(zip_path);
    let file_name = zip_path
        .file_name()
        .map_or_else(|| "backup.zip".into(), |n| n.to_string_lossy().into_owned());
    let payload = format!("{checksum_hex}  {file_name}\n");
    crate::commands::fs::write_atomic_physical_bytes(&sp, payload.as_bytes())
        .ctx_fmt(format_args!("写入校验和文件 {} 失败", sp.display()))?;
    Ok(sp)
}

/// 严格解析 `.sha256` sidecar 首个空白前的 64 位 SHA-256 十六进制串（DEF-W2-029）：
/// - 仅当 sidecar 文件明确不存在（`ErrorKind::NotFound`）时返回 `Ok(None)`；
/// - 任意读取 I/O 错误、非 UTF-8、空文件或非 64 位十六进制内容一律返回 `Err`，防止损坏/被篡改 sidecar 静默降级绕过校验。
pub(crate) fn parse_sidecar_checksum_strict(zip_path: &Path) -> Result<Option<String>, String> {
    let sp = sidecar_path(zip_path);
    let bytes = match fs::read(&sp) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => {
            return Err(format!(
                "读取校验和文件 {} 失败，已中止校验: {e}",
                sp.display()
            ));
        }
    };
    let text = String::from_utf8(bytes).ctx_fmt(format_args!(
        "校验和文件 {} 非有效 UTF-8，已中止校验",
        sp.display()
    ))?;
    let Some(token) = text.split_whitespace().next() else {
        return Err(format!("校验和文件 {} 为空，已中止校验", sp.display()));
    };
    if token.len() != 64 || !token.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(format!(
            "校验和文件 {} 格式非法（期望 64 位 SHA-256 十六进制串），已中止校验",
            sp.display()
        ));
    }
    Ok(Some(token.to_ascii_lowercase()))
}

/// 兼容包装（供 `skill_bundle` 等只接受 `Option<String>` 且将 `None` 视为硬拒的既有调用方使用）。
pub(crate) fn parse_sidecar_checksum(zip_path: &Path) -> Option<String> {
    parse_sidecar_checksum_strict(zip_path).ok().flatten()
}

pub(super) enum PreRestoreBackup {
    Done(Option<String>),
    Abort(CanonRestoreResult),
}

#[allow(clippy::too_many_arguments)]
pub(super) fn auto_backup_before_restore(
    progress: Option<PackProgressCb<'_>>,
    project: &Path,
    staging: &Path,
    auto_dir: &Path,
    stamp: &str,
    checksum_verified: Option<bool>,
    manifest_version: u32,
    warnings: &mut Vec<String>,
) -> Result<PreRestoreBackup, String> {
    if !ComponentRoots::from_project(project)?.has_any() {
        warnings.push("当前项目无可备份状态，跳过恢复前自动备份".to_string());
        return Ok(PreRestoreBackup::Done(None));
    }
    if let Err(e) = assert_no_symlink_in_ancestors(project, auto_dir) {
        let _ = fs::remove_dir_all(staging);
        return Ok(PreRestoreBackup::Abort(failed_restore(
            format!(
                "安全拦截：自动备份目录 ({}) 或其祖先链含符号链接或重解析点，已中止恢复 ({e})",
                auto_dir.display()
            ),
            checksum_verified,
            None,
            std::mem::take(warnings),
            manifest_version,
        )));
    }
    fs::create_dir_all(auto_dir).ctx("创建自动备份目录失败")?;
    let auto_zip = auto_dir.join(format!("pre-restore-{stamp}.zip"));
    let current_name = project_name_of(project);
    match pack_project_with_options_and_cancel(
        progress,
        project,
        &auto_zip,
        None,
        &current_name,
        None,
        PackArchiveOptions {
            include_drafts: false,
            include_rebuildable_indexes: false,
        },
    ) {
        Ok(outcome) => {
            prune_auto_backups(auto_dir, AUTO_BACKUP_MAX_RETAIN, &auto_zip);
            warnings.extend(
                outcome
                    .warnings
                    .into_iter()
                    .map(|w| format!("[自动备份] {w}")),
            );
            Ok(PreRestoreBackup::Done(Some(
                auto_zip.to_string_lossy().to_string(),
            )))
        }
        Err(e) => {
            // 数据安全原则：有现存状态但备份失败 → 不允许破坏性替换
            let _ = fs::remove_dir_all(staging);
            Ok(PreRestoreBackup::Abort(failed_restore(
                format!("替换前自动备份失败，已中止恢复以保护现有数据: {e}"),
                checksum_verified,
                None,
                std::mem::take(warnings),
                manifest_version,
            )))
        }
    }
}

/// 自动备份（③-3：可选进度回调，command 包装层传入 AppHandle；测试传 `None`）。
pub fn auto_backup_impl_with_progress(
    request: &CanonAutoBackupRequest,
    app: Option<&AppHandle>,
) -> Result<CanonAutoBackupResult, String> {
    #[cfg(test)]
    let _cancel_read = crate::err_ctx::rwlock_read_recover(&CANCEL_TEST_RWLOCK);
    let sender = make_progress_sender(app);
    let cb = make_stage_cb(sender.as_ref(), "canon_auto_backup", "pack");
    auto_backup_impl_with_cancel(request, cb.as_deref(), Some(&CANON_EXPORT_CANCEL))
}

pub(super) fn auto_backup_impl_with_cancel(
    request: &CanonAutoBackupRequest,
    progress: Option<PackProgressCb<'_>>,
    cancel: Option<&AtomicBool>,
) -> Result<CanonAutoBackupResult, String> {
    let project = Path::new(&request.project_path);
    if let Some(err) = ensure_project_dir_safe(project, &request.project_path)? {
        return Ok(failed_auto_backup(err));
    }
    let roots = ComponentRoots::from_project(project)?;
    if !roots.has_any() {
        return Ok(failed_auto_backup(
            "项目下没有任何可备份的状态（status/drafts/canon/QM/snapshots/qm-drafts/root-docs 均不存在）"
                .to_string(),
        ));
    }

    let auto_dir = project.join(AUTO_BACKUP_DIR);
    if let Err(e) = assert_no_symlink_in_ancestors(project, &auto_dir) {
        return Ok(failed_auto_backup(format!(
            "安全拦截：自动备份目录 ({}) 或其祖先链含符号链接或重解析点 ({e})",
            auto_dir.display()
        )));
    }
    fs::create_dir_all(&auto_dir).ctx("创建自动备份目录失败")?;
    let reason = sanitize_reason(&request.reason);
    let output = auto_dir.join(format!("{}-{reason}.zip", unique_suffix()));
    let project_name = project_name_of(project);
    let include_drafts = request.include_drafts.unwrap_or(false);
    let outcome = match pack_project_with_options_and_cancel(
        progress,
        project,
        &output,
        None,
        &project_name,
        cancel,
        PackArchiveOptions {
            include_drafts,
            include_rebuildable_indexes: false,
        },
    ) {
        Ok(o) => o,
        Err(e) if e == BACKUP_CANCELLED_ERR => {
            return Ok(failed_auto_backup(BACKUP_CANCELLED_ERR.to_string()));
        }
        Err(e) => return Err(e),
    };
    prune_auto_backups(&auto_dir, AUTO_BACKUP_MAX_RETAIN, &output);
    Ok(CanonAutoBackupResult {
        success: true,
        backup_path: Some(output.to_string_lossy().to_string()),
        checksum_sha256: Some(outcome.checksum_hex),
        warnings: outcome.warnings,
        error: None,
    })
}

fn failed_auto_backup(error: String) -> CanonAutoBackupResult {
    CanonAutoBackupResult {
        success: false,
        backup_path: None,
        checksum_sha256: None,
        warnings: vec![],
        error: Some(error),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn issue_182_settled_draft_filtering_covers_nested_qm_drafts_and_novel_drafts() {
        let dir = std::env::temp_dir().join(format!(
            "niko-export-retention-182-{}",
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(dir.join("qm/vol1")).unwrap();
        fs::create_dir_all(dir.join("drafts/arc1")).unwrap();

        let write_md = |rel: &str, body: &str| {
            let p = dir.join(rel);
            fs::write(&p, body).unwrap();
            p
        };

        let nested_qm_saved = write_md("qm/vol1/s.md", "---\nstatus: saved\n---\nbody");
        let nested_qm_failed = write_md("qm/vol1/f.md", "---\nstatus: \"failed\"\n---\nbody");
        let nested_qm_archived = write_md("qm/vol1/a.md", "---\nstatus: 'archived'\n---\nbody");
        let nested_qm_active = write_md("qm/vol1/d.md", "---\nstatus: draft\n---\nbody");
        let nested_qm_plain = write_md("qm/vol1/p.md", "# no frontmatter");

        let novel_top_saved = write_md("drafts/top.md", "---\nstatus: saved\n---\nbody");
        let novel_sub_failed = write_md("drafts/arc1/sub.md", "---\nstatus: failed\n---\nbody");
        let novel_sub_pending = write_md("drafts/arc1/live.md", "---\nstatus: pending\n---\nbody");
        let novel_unclosed = write_md("drafts/arc1/unclosed.md", "---\nstatus: saved\nno close");
        let novel_invalid_utf8 = dir.join("drafts/arc1/corrupt.md");
        fs::write(&novel_invalid_utf8, [0xffu8, 0xfe, 0x00]).unwrap();
        let novel_json = write_md("drafts/conv_1.json", r#"{"status":"saved"}"#);

        // 嵌套 .qm-drafts/**/*.md 已结算草稿排除，活跃/无 frontmatter 保留
        assert!(is_excluded_from_auto_backup_entry(
            "qm-drafts/vol1/s.md",
            &nested_qm_saved
        ));
        assert!(is_excluded_from_auto_backup_entry(
            "qm-drafts/vol1/f.md",
            &nested_qm_failed
        ));
        assert!(is_excluded_from_auto_backup_entry(
            "qm-drafts/vol1/a.md",
            &nested_qm_archived
        ));
        assert!(!is_excluded_from_auto_backup_entry(
            "qm-drafts/vol1/d.md",
            &nested_qm_active
        ));
        assert!(!is_excluded_from_auto_backup_entry(
            "qm-drafts/vol1/p.md",
            &nested_qm_plain
        ));

        // 顶层与嵌套 .novel/drafts/**/*.md 已结算草稿排除，archived 子目录排除
        assert!(is_excluded_from_auto_backup_entry(
            "drafts/top.md",
            &novel_top_saved
        ));
        assert!(is_excluded_from_auto_backup_entry(
            "drafts/arc1/sub.md",
            &novel_sub_failed
        ));
        assert!(is_excluded_from_auto_backup_entry(
            "drafts/archived/old.json",
            &novel_json
        ));

        // 活跃草稿、非 .md JSON、损坏/不可读/未闭合 frontmatter 均 fail-safe 保留
        assert!(!is_excluded_from_auto_backup_entry(
            "drafts/arc1/live.md",
            &novel_sub_pending
        ));
        assert!(!is_excluded_from_auto_backup_entry(
            "drafts/arc1/unclosed.md",
            &novel_unclosed
        ));
        assert!(!is_excluded_from_auto_backup_entry(
            "drafts/arc1/corrupt.md",
            &novel_invalid_utf8
        ));
        assert!(!is_excluded_from_auto_backup_entry(
            "drafts/arc1/missing.md",
            &dir.join("drafts/arc1/missing.md")
        ));
        assert!(!is_excluded_from_auto_backup_entry(
            "drafts/conv_1.json",
            &novel_json
        ));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn issue_210_8_auto_backup_retention_window_and_volume_end_milestone_buckets() {
        let tmp = tempfile::Builder::new()
            .prefix("niko-export-retention-210-8-")
            .tempdir()
            .expect("create tempdir");
        let auto_dir = tmp.path();

        let seed = |name: &str| {
            let zp = auto_dir.join(name);
            fs::write(&zp, b"zip-payload").unwrap();
            write_checksum_sidecar(&zp, &"b".repeat(64)).unwrap();
            zp
        };

        // 1) 卷末里程碑命名（volume-end / vol-end / arc-end / milestone）必须与常规备份分桶独立保留
        let vol_end = seed("20260101-000001-volume-end-v1.zip");
        let vol_short = seed("20260101-000002-vol-end-v2.zip");
        let arc_end = seed("20260101-000003-arc-end-v3.zip");
        let milestone = seed("20260101-000004-chapter-milestone.zip");

        assert!(is_preserved_milestone_backup(
            "20260101-000001-volume-end-v1.zip"
        ));
        assert!(is_preserved_milestone_backup(
            "20260101-000002-vol-end-v2.zip"
        ));
        assert!(is_preserved_milestone_backup(
            "20260101-000003-arc-end-v3.zip"
        ));
        assert!(!is_preserved_milestone_backup(
            "20260101-000005-regular.zip"
        ));

        // 2) 写入 14 份常规自动备份（复现 125 章实盘场景），执行默认保留窗口 AUTO_BACKUP_MAX_RETAIN (=10) 轮转
        let mut regulars = Vec::new();
        for i in 0..14 {
            regulars.push(seed(&format!("20260102-{i:06}-auto.zip")));
        }
        let newest = regulars.last().unwrap().clone();
        prune_auto_backups(auto_dir, AUTO_BACKUP_MAX_RETAIN, &newest);

        assert_eq!(AUTO_BACKUP_MAX_RETAIN, 10);
        let mut kept_regular = 0usize;
        let mut sidecars = 0usize;
        for entry in fs::read_dir(auto_dir).unwrap().flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if name.ends_with(".zip") && !is_preserved_milestone_backup(&name) {
                kept_regular += 1;
            } else if name.ends_with(".zip.sha256") {
                sidecars += 1;
            }
        }
        assert_eq!(kept_regular, AUTO_BACKUP_MAX_RETAIN);
        assert!(vol_end.is_file(), "volume-end backup must be preserved");
        assert!(vol_short.is_file(), "vol-end backup must be preserved");
        assert!(arc_end.is_file(), "arc-end backup must be preserved");
        assert!(milestone.is_file(), "milestone backup must be preserved");
        assert!(
            !regulars[0].exists() && !sidecar_path(&regulars[0]).exists(),
            "oldest regular backup and paired sidecar must be pruned"
        );
        assert_eq!(
            sidecars,
            AUTO_BACKUP_MAX_RETAIN + 4,
            "every retained backup must keep its paired .sha256 sidecar with zero orphans"
        );
    }

    #[test]
    fn issue_215_2_auto_backup_excludes_rebuildable_indexes_while_manual_export_keeps_lancedb() {
        use super::super::export::{export_project_impl_with_progress, verify_export_impl};
        use super::super::export_types::{CanonExportRequest, CanonVerifyRequest};
        use zip::ZipArchive;

        // 1) 路径过滤器覆盖 canon-lancedb/、.niko-buddy/lancedb/ 与 chapter-ingest-output/*.vector-index.json
        for excluded in [
            "canon-lancedb/entities.lance/auxiliary.idx",
            "canon-lancedb/_versions/1.manifest",
            ".niko-buddy/lancedb/episodes.lance/data.lance",
            "niko-buddy-configs/lancedb/data.lance",
            "novel-configs/chapter-ingest-output/ch-140.vector-index.json",
            "chapter-ingest-output/ch-150.vector-index.json",
        ] {
            assert!(
                is_rebuildable_index_entry(excluded),
                "expected rebuildable index to be excluded: {excluded}"
            );
            assert!(
                is_excluded_from_auto_backup(excluded),
                "expected auto-backup filter to exclude: {excluded}"
            );
        }
        for kept in [
            "wiki/chapters/第140章.md",
            "snapshots/140.snapshot.json",
            "status/status.json",
            "novel-configs/chapter-ingest-output/ch-140.summary.json",
            "novel-configs/ledger/character-states.json",
        ] {
            assert!(
                !is_rebuildable_index_entry(kept),
                "non-index entry must not be excluded: {kept}"
            );
            assert!(
                !is_excluded_from_auto_backup(kept),
                "non-index entry must remain in auto-backup: {kept}"
            );
        }

        // 2) 真实打包：含大体积 LanceDB 索引与 *.vector-index.json 的项目
        let tmp = tempfile::Builder::new()
            .prefix("niko-export-215-2-")
            .tempdir()
            .expect("create tempdir");
        let proj = tmp.path().join("book");
        fs::create_dir_all(proj.join(".novel/snapshots")).unwrap();
        fs::create_dir_all(proj.join(".novel/chapter-ingest-output")).unwrap();
        fs::create_dir_all(proj.join(".niko-buddy/lancedb/entities.lance")).unwrap();
        fs::create_dir_all(proj.join("QM/chapters")).unwrap();

        fs::write(proj.join(".novel/status.json"), r#"{"chapter":140}"#).unwrap();
        fs::write(
            proj.join(".novel/snapshots/140.snapshot.json"),
            r#"{"chapterNumber":140}"#,
        )
        .unwrap();
        fs::write(proj.join("QM/chapters/第140章.md"), "正文内容").unwrap();
        fs::write(
            proj.join(".novel/chapter-ingest-output/ch-140.vector-index.json"),
            vec![b'v'; 64 * 1024],
        )
        .unwrap();
        fs::write(
            proj.join(".novel/chapter-ingest-output/ch-140.summary.json"),
            r#"{"ok":true}"#,
        )
        .unwrap();
        fs::write(
            proj.join(".niko-buddy/lancedb/entities.lance/auxiliary.idx"),
            vec![b'x'; 256 * 1024],
        )
        .unwrap();

        // 自动里程碑备份（include_drafts=false 与 true 均必须排除可重建索引）
        for include_drafts in [None, Some(true)] {
            let auto_res = auto_backup_impl_with_progress(
                &CanonAutoBackupRequest {
                    project_path: proj.to_string_lossy().to_string(),
                    reason: "draft-accept-milestone-ch-140".into(),
                    include_drafts,
                },
                None,
            )
            .expect("auto backup succeeds");
            assert!(auto_res.success, "{:?}", auto_res.error);
            let zip_path = PathBuf::from(auto_res.backup_path.as_ref().unwrap());
            {
                let archive = ZipArchive::new(fs::File::open(&zip_path).unwrap()).unwrap();
                let names: Vec<String> = archive
                    .file_names()
                    .map(|r| r.unwrap().into_owned())
                    .collect();
                assert!(
                    !names.iter().any(|n| n.starts_with("canon-lancedb/")),
                    "auto-backup must exclude canon-lancedb/: {names:?}"
                );
                assert!(
                    !names.iter().any(|n| n.ends_with(".vector-index.json")),
                    "auto-backup must exclude *.vector-index.json: {names:?}"
                );
                assert!(names.iter().any(|n| n == "wiki/chapters/第140章.md"));
                assert!(names.iter().any(|n| n == "snapshots/140.snapshot.json"));
                assert!(names
                    .iter()
                    .any(|n| n == "novel-configs/chapter-ingest-output/ch-140.summary.json"));
            }
            let verified = verify_export_impl(&CanonVerifyRequest {
                zip_path: zip_path.to_string_lossy().to_string(),
                expected_checksum: None,
                passphrase: None,
            })
            .expect("verify auto-backup");
            assert!(verified.success, "{:?}", verified.error);
            assert_eq!(verified.component_counts.canon_lancedb, 0);
        }

        // 手动全量导出（canon_export_project）仍保留 canon-lancedb/
        let manual_zip = tmp.path().join("manual-full.zip");
        let exp = export_project_impl_with_progress(
            &CanonExportRequest {
                project_path: proj.to_string_lossy().to_string(),
                output_zip_path: manual_zip.to_string_lossy().to_string(),
                passphrase: None,
            },
            None,
        )
        .expect("manual export succeeds");
        assert!(exp.success, "{:?}", exp.error);
        let manual_archive = ZipArchive::new(fs::File::open(&manual_zip).unwrap()).unwrap();
        let manual_names: Vec<String> = manual_archive
            .file_names()
            .map(|r| r.unwrap().into_owned())
            .collect();
        assert!(
            manual_names
                .iter()
                .any(|n| n == "canon-lancedb/entities.lance/auxiliary.idx"),
            "manual full export must still include canon-lancedb/: {manual_names:?}"
        );
    }
}
