// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! Staged atomic zip extraction with transactional rollback for backup imports.
//!
//! Ensures mid-archive failures (corrupted CRC, truncated stream, oversized entry,
//! Windows file locks) leave the live project directory completely untouched.

use std::collections::HashSet;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

/// Stage all planned zip entries into `staging_files_root` before touching the live target.
pub(crate) fn stage_zip_entries_to_dir(
    archive: &mut zip::ZipArchive<fs::File>,
    planned: &[(String, PathBuf, bool)],
    canonical_target: &Path,
    staging_files_root: &Path,
    max_entry_bytes: u64,
    max_total_bytes: u64,
) -> Result<Vec<(PathBuf, PathBuf, bool)>, String> {
    fs::create_dir_all(staging_files_root)
        .map_err(|e| format!("创建导入暂存目录失败 {}: {e}", staging_files_root.display()))?;

    let mut total_bytes: u64 = 0;
    let mut staged = Vec::with_capacity(planned.len());

    for (name, live_dest, is_dir_entry) in planned {
        crate::agent_gate_policy::assert_no_symlink_in_ancestors(canonical_target, live_dest)
            .map_err(|e| format!("安全拦截：目标路径包含符号链接或重解析点 ({e})"))?;

        let rel = live_dest
            .strip_prefix(canonical_target)
            .map_err(|e| format!("安全拦截：无法计算目标相对路径 ({e})"))?;
        let staged_path = staging_files_root.join(rel);

        if *is_dir_entry {
            fs::create_dir_all(&staged_path)
                .map_err(|e| format!("创建暂存目录失败 {}: {e}", staged_path.display()))?;
            staged.push((staged_path, live_dest.clone(), true));
            continue;
        }

        if let Some(parent) = live_dest.parent() {
            if parent.exists() {
                crate::agent_gate_policy::assert_no_symlink_in_ancestors(canonical_target, parent)
                    .map_err(|e| format!("安全拦截：目标父目录包含符号链接或重解析点 ({e})"))?;
            }
        }
        if crate::agent_gate_policy::is_symlink_or_reparse_point(live_dest) {
            return Err(format!(
                "安全拦截：目标文件不允许为符号链接或重解析点 {}",
                live_dest.display()
            ));
        }

        if let Some(parent) = staged_path.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("创建暂存父目录失败 {}: {e}", parent.display()))?;
        }

        let remaining = max_total_bytes.saturating_sub(total_bytes);
        let limit = max_entry_bytes.min(remaining);
        let zip_file = archive
            .by_name(name)
            .map_err(|e| format!("打开 zip 内文件 {} 失败: {e}", name))?;
        let mut out_file = fs::File::create(&staged_path)
            .map_err(|e| format!("创建暂存文件失败 {}: {e}", staged_path.display()))?;
        let mut limited = zip_file.take(limit.saturating_add(1));
        let copy_res = std::io::copy(&mut limited, &mut out_file);
        drop(out_file);
        let copied = match copy_res {
            Ok(n) => n,
            Err(e) => {
                let _ = fs::remove_file(&staged_path);
                return Err(format!("解压写入文件失败 {}: {e}", live_dest.display()));
            }
        };
        if copied > limit {
            let _ = fs::remove_file(&staged_path);
            return Err(format!(
                "安全拦截：zip 条目 \"{}\" 解压体积超过安全上限",
                name
            ));
        }
        total_bytes = total_bytes.saturating_add(copied);
        staged.push((staged_path, live_dest.clone(), false));
    }

    Ok(staged)
}

/// Commit verified staged entries into `canonical_target`, rolling back backups on failure.
/// Returns `Ok(written_file_count)` on success or `Err((message, preserved_backup_paths))` on error.
pub(crate) fn commit_staged_entries_with_rollback(
    canonical_target: &Path,
    backup_root: &Path,
    staged: &[(PathBuf, PathBuf, bool)],
) -> Result<usize, (String, Vec<PathBuf>)> {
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
                fs::create_dir_all(live_dest)
                    .map_err(|e| format!("创建目录失败 {}: {e}", live_dest.display()))?;
                continue;
            }

            if let Some(parent) = live_dest.parent() {
                fs::create_dir_all(parent)
                    .map_err(|e| format!("创建父目录失败 {}: {e}", parent.display()))?;
                crate::agent_gate_policy::assert_no_symlink_in_ancestors(canonical_target, parent)
                    .map_err(|e| format!("安全拦截：目标父目录包含符号链接或重解析点 ({e})"))?;
            }
            if crate::agent_gate_policy::is_symlink_or_reparse_point(live_dest) {
                return Err(format!(
                    "安全拦截：目标文件不允许为符号链接或重解析点 {}",
                    live_dest.display()
                ));
            }

            let existed = match fs::symlink_metadata(live_dest) {
                Ok(meta) => {
                    if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta) {
                        return Err(format!(
                            "安全拦截：目标文件不允许为符号链接或重解析点 {}",
                            live_dest.display()
                        ));
                    }
                    meta.is_file()
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
                Err(e) => return Err(format!("检查目标文件失败 {}: {e}", live_dest.display())),
            };

            if existed {
                let bak = backup_root.join(format!("orig-{idx}.bak"));
                crate::commands::file_sync::mark_app_write_path(live_dest);
                fs::rename(live_dest, &bak)
                    .map_err(|e| format!("备份现有文件失败 {}: {e}", live_dest.display()))?;
                backups.push((live_dest.clone(), bak));
            }

            crate::commands::file_sync::mark_app_write_path(live_dest);
            fs::rename(staged_path, live_dest)
                .map_err(|e| format!("创建目标文件失败 {}: {e}", live_dest.display()))?;
            crate::commands::file_sync::mark_app_write_path(live_dest);
            if !existed {
                created_files.push(live_dest.clone());
            }
            written += 1;
        }
        Ok(())
    })();

    if let Err(err_msg) = apply_res {
        let mut preserved = Vec::new();
        let mut preserved_set = HashSet::new();
        for path in created_files.iter().rev() {
            crate::commands::file_sync::mark_app_write_path(path);
            if let Err(e) = fs::remove_file(path) {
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
            if let Err(e) = fs::rename(bak, live_dest) {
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
        for (_, bak) in &backups {
            if !preserved_set.contains(bak) {
                let _ = fs::remove_file(bak);
            }
        }
        return Err((err_msg, preserved));
    }

    Ok(written)
}

#[cfg(test)]
#[path = "backup_stage_tests.rs"]
mod backup_stage_coverage_tests;
