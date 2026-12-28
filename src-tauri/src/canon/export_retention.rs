// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

//! 自动备份过滤/保留策略、`.sha256` sidecar 读写与恢复前保护性备份——自 `canon/export.rs` 拆分。

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;

use tauri::AppHandle;

use crate::err_ctx::ResultCtxExt;

#[cfg(test)]
use super::export::CANCEL_TEST_RWLOCK;
use super::export::{
    ensure_project_dir_safe, failed_restore, make_progress_sender, make_stage_cb,
    pack_project_with_cancel, pack_project_with_options_and_cancel, project_name_of,
    PackProgressCb, AUTO_BACKUP_DIR, AUTO_BACKUP_MAX_RETAIN, CANON_EXPORT_CANCEL,
};
use super::export_fs::{
    assert_no_symlink_in_ancestors, sanitize_reason, sidecar_path, unique_suffix, ComponentRoots,
    BACKUP_CANCELLED_ERR,
};
use super::export_types::{CanonAutoBackupRequest, CanonAutoBackupResult, CanonRestoreResult};

/// Issue #96：自动备份在 `include_drafts == false`（默认）时排除 `.qm-drafts/archived/` 与可重建缓存目录。
pub(super) fn is_excluded_from_auto_backup(entry_name: &str) -> bool {
    let lower = entry_name.to_ascii_lowercase();
    if lower.starts_with("qm-drafts/archived/") {
        return true;
    }
    lower
        .split('/')
        .rev()
        .skip(1)
        .any(|seg| matches!(seg, ".cache" | "cache" | "__pycache__"))
}

/// Issue #96：识别里程碑 / 卷结算 / 恢复前保护性备份，避免被常规自动备份保留上限误删。
pub(super) fn is_preserved_milestone_backup(file_name: &str) -> bool {
    let lower = file_name.to_ascii_lowercase();
    let stem = lower.strip_suffix(".zip").unwrap_or(&lower);
    [
        "milestone",
        "arc-settle",
        "arc_settle",
        "settle-arc",
        "settle_arc",
        "volume-settle",
        "volume_settle",
        "pre-restore",
        "pre_restore",
    ]
    .iter()
    .any(|tag| stem.contains(tag))
}

/// 清理 `backups/auto/` 下超过 `keep_latest` 的常规自动备份（保留里程碑/卷结算备份，并同步清理配对 `.sha256` sidecar）。
pub(super) fn prune_auto_backups(auto_dir: &Path, keep_latest: usize, current_output: &Path) {
    let Ok(read_dir) = fs::read_dir(auto_dir) else {
        return;
    };
    let mut regular_zips: Vec<(u128, String, PathBuf)> = Vec::new();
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
        if is_preserved_milestone_backup(&name) {
            continue;
        }
        let mtime_nanos = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        regular_zips.push((mtime_nanos, name, path));
    }

    if regular_zips.len() <= keep_latest {
        return;
    }
    // 按 (修改时间, 文件名) 降序排列，最新在前；保留前 keep_latest 份。
    regular_zips.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));

    for (_, _, old_zip) in regular_zips.into_iter().skip(keep_latest) {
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
    match pack_project_with_cancel(progress, project, &auto_zip, None, &current_name, None) {
        Ok(outcome) => {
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
        include_drafts,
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
