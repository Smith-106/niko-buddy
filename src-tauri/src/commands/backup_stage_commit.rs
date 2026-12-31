// SPDX-License-Identifier: MIT

//! 备份暂存条目提交与事务回滚辅助（从 `backup_stage.rs` 拆分）。

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

use crate::err_ctx::ResultCtxExt;

use super::{CommitEntryOps, CommittedProjectJournal};

pub(super) fn rollback_commit_ops(
    created_files: &[PathBuf],
    backups: &[(PathBuf, PathBuf)],
    rename_fn: &mut dyn FnMut(&Path, &Path) -> std::io::Result<()>,
    remove_fn: &mut dyn FnMut(&Path) -> std::io::Result<()>,
) -> Vec<PathBuf> {
    let mut preserved = Vec::new();
    let mut preserved_set = HashSet::new();
    for path in created_files.iter().rev() {
        crate::commands::file_sync::mark_app_write_path(path);
        if let Err(e) = remove_fn(path) {
            if e.kind() != std::io::ErrorKind::NotFound {
                log::error!(
                    "[backup] rollback remove created file failed ({}): {e}",
                    path.display()
                );
            }
        }
        crate::commands::file_sync::mark_app_write_path(path);
    }
    for (live_dest, bak) in backups.iter().rev() {
        crate::commands::file_sync::mark_app_write_path(live_dest);
        if let Err(e) = crate::commands::fs_atomic_batch::rename_with_windows_retry_op(
            bak,
            live_dest,
            &mut *rename_fn,
        ) {
            log::error!(
                "[backup] rollback restore failed ({} -> {}): {e}; preserving backup",
                bak.display(),
                live_dest.display()
            );
            preserved.push(bak.clone());
            preserved_set.insert(bak.clone());
        }
        crate::commands::file_sync::mark_app_write_path(live_dest);
    }
    for (_, bak) in backups {
        if !preserved_set.contains(bak) {
            let _ = remove_fn(bak);
        }
    }
    preserved
}

/// Commit verified staged entries and return a [`CommittedProjectJournal`] so multi-project
/// `Full` imports can roll back earlier committed projects if a later project fails.
pub(crate) fn commit_staged_entries_with_journal(
    canonical_target: &Path,
    staging_root: &Path,
    backup_root: &Path,
    staged: &[(PathBuf, PathBuf, bool)],
) -> Result<(usize, CommittedProjectJournal), (String, Vec<PathBuf>)> {
    // Windows 瞬态句柄占用退避重试由内部 `rename_with_windows_retry_op` 统一执行，避免双重重试。
    commit_staged_entries_with_journal_ops(
        canonical_target,
        staging_root,
        backup_root,
        staged,
        &mut |from, to| fs::rename(from, to),
        &mut |path| fs::remove_file(path),
    )
}

pub(crate) fn commit_staged_entries_with_journal_ops(
    canonical_target: &Path,
    staging_root: &Path,
    backup_root: &Path,
    staged: &[(PathBuf, PathBuf, bool)],
    rename_fn: &mut dyn FnMut(&Path, &Path) -> std::io::Result<()>,
    remove_fn: &mut dyn FnMut(&Path) -> std::io::Result<()>,
) -> Result<(usize, CommittedProjectJournal), (String, Vec<PathBuf>)> {
    commit_staged_entries_with_journal_ops_ex(
        canonical_target,
        staging_root,
        backup_root,
        staged,
        rename_fn,
        remove_fn,
        &CommitEntryOps {
            check_parent_ancestors: &crate::agent_gate_policy::assert_no_symlink_in_ancestors,
            is_live_symlink: &crate::agent_gate_policy::is_symlink_or_reparse_point,
            symlink_metadata: &|p| fs::symlink_metadata(p),
        },
    )
}

pub(super) fn inspect_commit_dest(
    canonical_target: &Path,
    live_dest: &Path,
    ops: &CommitEntryOps<'_>,
) -> Result<bool, String> {
    if let Some(parent) = live_dest.parent() {
        fs::create_dir_all(parent).ctx_path("创建父目录失败", parent)?;
        (ops.check_parent_ancestors)(canonical_target, parent)
            .map_err(|e| format!("安全拦截：目标父目录包含符号链接或重解析点 ({e})"))?;
    }
    if (ops.is_live_symlink)(live_dest) {
        return Err(format!(
            "安全拦截：目标文件不允许为符号链接或重解析点 {}",
            live_dest.display()
        ));
    }
    match (ops.symlink_metadata)(live_dest) {
        Ok(meta) => {
            if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta) {
                return Err(format!(
                    "安全拦截：目标文件不允许为符号链接或重解析点 {}",
                    live_dest.display()
                ));
            }
            Ok(meta.is_file())
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(format!("检查目标文件失败 {}: {e}", live_dest.display())),
    }
}

pub(super) fn commit_staged_entries_with_journal_ops_ex(
    canonical_target: &Path,
    staging_root: &Path,
    backup_root: &Path,
    staged: &[(PathBuf, PathBuf, bool)],
    rename_fn: &mut dyn FnMut(&Path, &Path) -> std::io::Result<()>,
    remove_fn: &mut dyn FnMut(&Path) -> std::io::Result<()>,
    ops: &CommitEntryOps<'_>,
) -> Result<(usize, CommittedProjectJournal), (String, Vec<PathBuf>)> {
    let mut seen_file_dests: HashSet<String> = HashSet::new();
    for (_, live_dest, is_dir_entry) in staged {
        if !*is_dir_entry {
            let norm = live_dest
                .to_string_lossy()
                .replace('\\', "/")
                .to_ascii_lowercase();
            if !seen_file_dests.insert(norm) {
                return Err((
                    format!(
                        "安全拦截：提交列表包含重复或大小写冲突的目标文件 {}",
                        live_dest.display()
                    ),
                    vec![],
                ));
            }
        }
    }
    if let Err(e) = fs::create_dir_all(backup_root) {
        return Err((
            format!("创建回滚备份目录失败 {}: {e}", backup_root.display()),
            vec![],
        ));
    }

    let mut backups: Vec<(PathBuf, PathBuf)> = Vec::new();
    let mut created_files: Vec<PathBuf> = Vec::new();
    let mut written = 0usize;

    let apply_res: Result<(), String> = (|| {
        for (idx, (staged_path, live_dest, is_dir_entry)) in staged.iter().enumerate() {
            crate::agent_gate_policy::assert_no_symlink_in_ancestors(canonical_target, live_dest)
                .map_err(|e| format!("安全拦截：目标路径包含符号链接或重解析点 ({e})"))?;

            if *is_dir_entry {
                fs::create_dir_all(live_dest).ctx_path("创建目录失败", live_dest)?;
                continue;
            }

            let existed = inspect_commit_dest(canonical_target, live_dest, ops)?;

            if existed {
                let bak = backup_root.join(format!("orig-{idx}.bak"));
                crate::commands::file_sync::mark_app_write_path(live_dest);
                crate::commands::fs_atomic_batch::rename_with_windows_retry_op(
                    live_dest,
                    &bak,
                    &mut *rename_fn,
                )
                .ctx_path("备份现有文件失败", live_dest)?;
                backups.push((live_dest.clone(), bak));
            }

            crate::commands::file_sync::mark_app_write_path(live_dest);
            crate::commands::fs_atomic_batch::rename_with_windows_retry_op(
                staged_path,
                live_dest,
                &mut *rename_fn,
            )
            .ctx_path("创建目标文件失败", live_dest)?;
            crate::commands::file_sync::mark_app_write_path(live_dest);
            if !existed {
                created_files.push(live_dest.clone());
            }
            written += 1;
        }
        Ok(())
    })();

    if let Err(err_msg) = apply_res {
        let preserved = rollback_commit_ops(&created_files, &backups, rename_fn, remove_fn);
        return Err((err_msg, preserved));
    }

    Ok((
        written,
        CommittedProjectJournal {
            staging_root: staging_root.to_path_buf(),
            backups,
            created_files,
        },
    ))
}
