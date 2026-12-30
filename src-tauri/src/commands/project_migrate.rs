// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! Legacy project directory migration and symlink/reparse path guards extracted from `project.rs`.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use crate::err_ctx::ResultCtxExt;

/// 全局锁序 T3：串行化项目目录迁移，并在锁内获取 T4 (`FILE_MUTATION_LOCK`)，
/// 与 `backup.rs` 的「释放 T4 -> 调 `migrate_project_dirs`」构成严格无环锁序 T3 -> T4。
static PROJECT_MIGRATE_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

pub(super) const KNOWLEDGE_DIR: &str = "QM";
pub(super) const LEGACY_KNOWLEDGE_DIR: &str = "wiki";
pub(super) const META_DIR: &str = ".niko-buddy";
pub(super) const LEGACY_META_DIR: &str = ".llm-wiki";
pub(super) const LEGACY_QMAI_DIR: &str = ".qmai";
/// G4：新旧目录并存时的同名冲突备份目录（旧侧副本移入此处，不删除）。
pub(super) const LEGACY_CONFLICTS_DIR: &str = "legacy-conflicts";

/// 迁移三步的单一事实源（顺序即优先级）：dry-run、实跑、冲突报告共用这一份。
const MIGRATION_STEPS: [(&str, &str); 3] = [
    (LEGACY_META_DIR, META_DIR),
    (LEGACY_QMAI_DIR, META_DIR),
    (LEGACY_KNOWLEDGE_DIR, KNOWLEDGE_DIR),
];

pub(super) fn reject_if_symlink_or_reparse(path: &Path, label: &str) -> Result<(), String> {
    match fs::symlink_metadata(path) {
        Ok(meta) if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta) => {
            Err(format!(
                "MIGRATE_SYMLINK_REJECTED: 安全拒绝：{}不允许为符号链接或重解析点：'{}'",
                label,
                path.display()
            ))
        }
        Ok(_) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(format!(
            "MIGRATE_METADATA_ERROR: 读取{}元数据失败 '{}'：{}",
            label,
            path.display(),
            err
        )),
    }
}

pub(super) fn ensure_no_symlink_under_root(
    root: &Path,
    target: &Path,
    label: &str,
) -> Result<(), String> {
    reject_if_symlink_or_reparse(root, "项目根目录")?;
    let rel = target.strip_prefix(root).map_err(|_| {
        format!(
            "MIGRATE_OUT_OF_ROOT: 安全拒绝：{}超出项目根目录：'{}'",
            label,
            target.display()
        )
    })?;
    let mut cur = root.to_path_buf();
    for comp in rel.components() {
        cur.push(comp.as_os_str());
        reject_if_symlink_or_reparse(&cur, label)?;
    }
    Ok(())
}

/// 单步迁移动作（G2 迁移报告：每对 from→to 到底发生了什么）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MigrationAction {
    /// 已执行 rename，旧目录内容搬到新位置。
    Migrated,
    /// G4 新旧目录并存：已按「以新目录为准」合并（仅旧侧搬入、同名一致丢旧副本、
    /// 同名冲突移入 legacy-conflicts/ 备份）。
    Merged,
    /// 源目录不存在，无事可做。
    SkippedSourceMissing,
    /// 目标已存在且无法逐文件合并（同名文件占位），跳过以防覆盖；旧目录原样保留待人工处理。
    SkippedTargetExists,
}

/// 单步迁移明细：哪一对目录、什么动作。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MigrationStep {
    pub from: &'static str,
    pub to: &'static str,
    pub action: MigrationAction,
}

/// G2 迁移报告：三步顺序迁移各自的迁移/跳过明细。
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct MigrationReport {
    pub steps: Vec<MigrationStep>,
}

impl MigrationReport {
    /// 实际发生 rename 的步骤。
    pub fn migrated(&self) -> Vec<&MigrationStep> {
        self.steps
            .iter()
            .filter(|s| s.action == MigrationAction::Migrated)
            .collect()
    }

    /// G4 发生逐文件合并的步骤。
    pub fn merged(&self) -> Vec<&MigrationStep> {
        self.steps
            .iter()
            .filter(|s| s.action == MigrationAction::Merged)
            .collect()
    }

    /// 被跳过的步骤（源缺失或目标无法合并）。
    pub fn skipped(&self) -> Vec<&MigrationStep> {
        self.steps
            .iter()
            .filter(|s| {
                s.action != MigrationAction::Migrated && s.action != MigrationAction::Merged
            })
            .collect()
    }

    /// 是否空跑（无任何实际迁移/合并）。
    pub fn is_noop(&self) -> bool {
        self.migrated().is_empty() && self.merged().is_empty()
    }
}

/// Rename legacy directories to the current naming convention when safe.
pub fn migrate_project_dirs(root: &Path) -> Result<MigrationReport, String> {
    let _migrate_guard = match PROJECT_MIGRATE_LOCK.get_or_init(|| Mutex::new(())).lock() {
        Ok(guard) => guard,
        Err(_) => return Err("项目目录迁移锁已中毒".to_string()),
    };
    let _mutation = crate::commands::fs::lock_file_mutations()?;
    let planned = migrate_project_dirs_dry_run(root);
    let mut steps = Vec::with_capacity(planned.steps.len());
    let mut completed: Vec<(&'static str, &'static str)> = Vec::new();
    let mut merges: Vec<MergeRecord> = Vec::new();
    for step in planned.steps {
        let mut record = MergeRecord::default();
        match apply_migration_step(root, step.from, step.to, &mut record) {
            Ok(action) => {
                match action {
                    MigrationAction::Migrated => completed.push((step.from, step.to)),
                    MigrationAction::Merged => merges.push(record),
                    _ => {}
                }
                steps.push(MigrationStep {
                    from: step.from,
                    to: step.to,
                    action,
                });
            }
            Err(err) => {
                merges.push(record);
                return Err(finalize_migration_rollback(root, &err, &completed, &merges));
            }
        }
    }
    let report = MigrationReport { steps };
    if !report.is_noop() {
        log::info!(
            "[migrate] 项目目录迁移：{} 步实际 rename，{} 步合并，{} 步跳过",
            report.migrated().len(),
            report.merged().len(),
            report.skipped().len()
        );
    }
    Ok(report)
}

fn finalize_migration_rollback(
    root: &Path,
    err: &str,
    completed: &[(&'static str, &'static str)],
    merges: &[MergeRecord],
) -> String {
    let (rolled_back_merges, failed_merges) = rollback_merges(root, merges);
    let (rolled_back, failed_renames) = rollback_renames(root, completed);
    let mut failed_all = failed_merges;
    failed_all.extend(failed_renames);
    if failed_all.is_empty() {
        format!(
            "{err}（已回滚 {rolled_back}/{} 步已完成迁移、{rolled_back_merges} 个已合并文件）",
            completed.len()
        )
    } else {
        format!(
            "{err}（部分回滚失败：已回滚 {rolled_back}/{} 步迁移、{rolled_back_merges} 个合并文件；未恢复路径：{}）",
            completed.len(),
            failed_all.join(", ")
        )
    }
}

/// G4 合并记录：一次新旧目录合并到底搬动了什么，供失败回滚使用。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(super) struct MergeRecord {
    pub(super) moved_in: Vec<(PathBuf, PathBuf)>,
    pub(super) backed_up: Vec<(PathBuf, PathBuf)>,
    /// #202.12: 记录 `(src, dst)` 对以便失败回滚时从新目录安全还原同名一致旧副本。
    pub(super) discarded: Vec<(PathBuf, PathBuf)>,
}

/// 执行单步迁移：目标缺失 → rename；新旧目录并存 → G4 合并；目标被同名文件占位 → 跳过。
fn apply_migration_step(
    root: &Path,
    from: &'static str,
    to: &'static str,
    record: &mut MergeRecord,
) -> Result<MigrationAction, String> {
    reject_if_symlink_or_reparse(root, "项目根目录")?;
    let source = root.join(from);
    let target = root.join(to);
    let source_meta = match fs::symlink_metadata(&source) {
        Ok(meta) => {
            if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta) {
                return Err(format!(
                    "安全拒绝：迁移源路径不允许为符号链接或重解析点：'{}'",
                    source.display()
                ));
            }
            meta
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Ok(MigrationAction::SkippedSourceMissing);
        }
        Err(err) => {
            return Err(format!(
                "读取迁移源 '{}' 元数据失败：{}",
                source.display(),
                err
            ));
        }
    };
    let target_meta = match fs::symlink_metadata(&target) {
        Ok(meta) => {
            if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta) {
                return Err(format!(
                    "安全拒绝：迁移目标路径不允许为符号链接或重解析点：'{}'",
                    target.display()
                ));
            }
            meta
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return rename_dir_if_safe(root, from, to);
        }
        Err(err) => {
            return Err(format!(
                "读取迁移目标 '{}' 元数据失败：{}",
                target.display(),
                err
            ));
        }
    };
    if !target_meta.is_dir() || !source_meta.is_dir() {
        return Ok(MigrationAction::SkippedTargetExists);
    }
    merge_legacy_into_target(root, from, to, record)?;
    Ok(MigrationAction::Merged)
}

/// G4 合并（产品决策：以新目录为准）。
pub(super) fn merge_legacy_into_target(
    root: &Path,
    from: &str,
    to: &str,
    record: &mut MergeRecord,
) -> Result<(), String> {
    reject_if_symlink_or_reparse(root, "项目根目录")?;
    let legacy = root.join(from);
    let target = root.join(to);
    let conflicts_dir = root.join(LEGACY_CONFLICTS_DIR);
    let backup_root = conflicts_dir.join(from);
    reject_if_symlink_or_reparse(&legacy, "迁移源目录")?;
    reject_if_symlink_or_reparse(&target, "迁移目标目录")?;
    reject_if_symlink_or_reparse(&conflicts_dir, "冲突备份目录")?;
    reject_if_symlink_or_reparse(&backup_root, "冲突备份子目录")?;

    let mut files = Vec::new();
    collect_relative_files(&legacy, &legacy, &mut files)?;
    files.sort();
    for rel in files {
        let src = legacy.join(&rel);
        let dst = target.join(&rel);
        reject_if_symlink_or_reparse(&src, "旧目录源文件")?;
        ensure_no_symlink_under_root(root, &dst, "迁移目标路径")?;
        match fs::symlink_metadata(&dst) {
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                ensure_parent_dir_safe(root, &dst)?;
                fs::rename(&src, &dst).ctx_sep_fmt(
                    format_args!("合并搬入 '{}' 到 '{}' 失败", src.display(), dst.display()),
                    "：",
                )?;
                record.moved_in.push((src, dst));
            }
            Ok(dst_meta) if dst_meta.is_file() && files_identical(&src, &dst)? => {
                fs::remove_file(&src).ctx_sep_fmt(
                    format_args!("丢弃同名一致旧副本 '{}' 失败", src.display()),
                    "：",
                )?;
                record.discarded.push((src, dst));
            }
            Ok(_) => {
                let backup = backup_root.join(&rel);
                ensure_parent_dir_safe(root, &backup)?;
                fs::rename(&src, &backup).ctx_sep_fmt(
                    format_args!(
                        "冲突文件 '{}' 备份到 '{}' 失败",
                        src.display(),
                        backup.display()
                    ),
                    "：",
                )?;
                record.backed_up.push((src, backup));
            }
            Err(err) => {
                return Err(format!("读取目标 '{}' 元数据失败：{}", dst.display(), err));
            }
        }
    }
    prune_empty_dirs(&legacy)?;
    if !record.backed_up.is_empty() {
        log::warn!(
            "[migrate] '{}' → '{}' 合并时有 {} 个同名文件内容不同，已保留新目录版本，旧版本备份在 '{}'",
            from,
            to,
            record.backed_up.len(),
            backup_root.display()
        );
    }
    Ok(())
}

/// 逐级安全建父目录（校验 `root` 下任意层级均非符号链接/重解析点）。
fn ensure_parent_dir_safe(root: &Path, path: &Path) -> Result<(), String> {
    ensure_no_symlink_under_root(root, path, "迁移目标路径")?;
    if let Some(parent) = path.parent() {
        let rel = parent
            .strip_prefix(root)
            .map_err(|_| format!("安全拒绝：目标父目录超出项目根目录：'{}'", parent.display()))?;
        let mut cur = root.to_path_buf();
        for comp in rel.components() {
            cur.push(comp.as_os_str());
            reject_if_symlink_or_reparse(&cur, "目录")?;
            match fs::symlink_metadata(&cur) {
                Ok(meta) if meta.is_dir() => {}
                Ok(_) => {
                    return Err(format!("路径不是目录：'{}'", cur.display()));
                }
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                    fs::create_dir(&cur)
                        .ctx_sep_fmt(format_args!("创建目录 '{}' 失败", cur.display()), "：")?;
                }
                Err(err) => {
                    return Err(format!("读取目录 '{}' 元数据失败：{}", cur.display(), err));
                }
            }
        }
    }
    Ok(())
}

/// 递归剪掉空目录；非空目录保留，且绝不递归符号链接/重解析点。
fn prune_empty_dirs(dir: &Path) -> Result<(), String> {
    if let Ok(meta) = fs::symlink_metadata(dir) {
        if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta) {
            return Ok(());
        }
    }
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(_) => return Ok(()),
    };
    for entry in entries {
        let entry = entry.ctx_sep_fmt(format_args!("读取目录项失败（{}）", dir.display()), "：")?;
        let path = entry.path();
        let meta = match fs::symlink_metadata(&path) {
            Ok(m) => m,
            Err(_) => continue,
        };
        if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta) {
            continue;
        }
        if meta.is_dir() {
            prune_empty_dirs(&path)?;
        }
    }
    let _ = fs::remove_dir(dir);
    Ok(())
}

/// 非跟随元数据检查：返回 `Ok(Some(meta))` 当路径存在且不是符号链接/重解析点；
/// `Ok(None)` 当路径不存在；遇到符号链接/重解析点或 IO 错误返回 `Err`。
fn non_symlink_metadata_opt(path: &Path, label: &str) -> Result<Option<fs::Metadata>, String> {
    match fs::symlink_metadata(path) {
        Ok(meta) if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta) => {
            Err(format!(
                "安全拒绝：{}不允许为符号链接或重解析点：'{}'",
                label,
                path.display()
            ))
        }
        Ok(meta) => Ok(Some(meta)),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(format!(
            "读取{}元数据失败 '{}'：{}",
            label,
            path.display(),
            err
        )),
    }
}

/// G4 回滚：把合并搬入/备份/丢弃同名一致的文件逆序撤回旧目录，返回 (成功数, 失败路径描述列表)。
pub(super) fn rollback_merges(root: &Path, records: &[MergeRecord]) -> (usize, Vec<String>) {
    let mut rolled_back = 0usize;
    let mut failed = Vec::new();
    for record in records.iter().rev() {
        for (src, backup) in record.backed_up.iter().rev() {
            match non_symlink_metadata_opt(backup, "回滚备份源") {
                Ok(Some(_)) => match non_symlink_metadata_opt(src, "回滚目标路径") {
                    Ok(Some(_)) => {
                        log::error!(
                            "[migrate] 回滚备份冲突：原路径已重新出现 {} -> {}",
                            backup.display(),
                            src.display()
                        );
                        failed.push(format!("{} (target already exists)", src.display()));
                    }
                    Ok(None) => {
                        if let Err(err) = ensure_parent_dir_safe(root, src)
                            .and_then(|_| fs::rename(backup, src).ctx_str())
                        {
                            log::error!(
                                "[migrate] 回滚备份文件失败 {} -> {}: {err}",
                                backup.display(),
                                src.display()
                            );
                            failed.push(format!("{} ({err})", src.display()));
                        } else {
                            rolled_back += 1;
                        }
                    }
                    Err(err) => {
                        log::error!("[migrate] 回滚备份安全校验失败 {}: {err}", src.display());
                        failed.push(format!("{} ({err})", src.display()));
                    }
                },
                Ok(None) => {}
                Err(err) => {
                    log::error!(
                        "[migrate] 回滚备份源安全校验失败 {}: {err}",
                        backup.display()
                    );
                    failed.push(format!("{} ({err})", src.display()));
                }
            }
        }
        for (src, dst) in record.moved_in.iter().rev() {
            match non_symlink_metadata_opt(dst, "回滚搬入源") {
                Ok(Some(_)) => match non_symlink_metadata_opt(src, "回滚目标路径") {
                    Ok(Some(_)) => {
                        log::error!(
                            "[migrate] 回滚搬入冲突：原路径已重新出现 {} -> {}",
                            dst.display(),
                            src.display()
                        );
                        failed.push(format!("{} (target already exists)", src.display()));
                    }
                    Ok(None) => {
                        if let Err(err) = ensure_parent_dir_safe(root, src)
                            .and_then(|_| fs::rename(dst, src).ctx_str())
                        {
                            log::error!(
                                "[migrate] 回滚搬入文件失败 {} -> {}: {err}",
                                dst.display(),
                                src.display()
                            );
                            failed.push(format!("{} ({err})", src.display()));
                        } else {
                            rolled_back += 1;
                        }
                    }
                    Err(err) => {
                        log::error!(
                            "[migrate] 回滚搬入目标安全校验失败 {}: {err}",
                            src.display()
                        );
                        failed.push(format!("{} ({err})", src.display()));
                    }
                },
                Ok(None) => {}
                Err(err) => {
                    log::error!("[migrate] 回滚搬入源安全校验失败 {}: {err}", dst.display());
                    failed.push(format!("{} ({err})", src.display()));
                }
            }
        }
        // #202.12: 还原同名一致被丢弃的旧副本（安全读取目标并写回旧目录，绝不跟随符号链接）。
        for (src, dst) in record.discarded.iter().rev() {
            match non_symlink_metadata_opt(dst, "回滚同名源") {
                Ok(Some(dst_meta)) if dst_meta.is_file() => {
                    match non_symlink_metadata_opt(src, "回滚同名目标") {
                        Ok(Some(_)) => {
                            log::error!(
                                "[migrate] 回滚丢弃副本冲突：原路径已重新出现 {} -> {}",
                                dst.display(),
                                src.display()
                            );
                            failed.push(format!("{} (target already exists)", src.display()));
                        }
                        Ok(None) => {
                            let restore_res = ensure_parent_dir_safe(root, src)
                                .and_then(|_| ensure_no_symlink_under_root(root, dst, "回滚同名源"))
                                .and_then(|_| fs::read(dst).ctx_str())
                                .and_then(|bytes| {
                                    crate::commands::fs::write_atomic_physical_bytes(src, &bytes)
                                });
                            if let Err(err) = restore_res {
                                log::error!(
                                    "[migrate] 回滚丢弃副本失败 {} -> {}: {err}",
                                    dst.display(),
                                    src.display()
                                );
                                failed.push(format!("{} ({err})", src.display()));
                            } else {
                                rolled_back += 1;
                            }
                        }
                        Err(err) => {
                            log::error!(
                                "[migrate] 回滚丢弃目标安全校验失败 {}: {err}",
                                src.display()
                            );
                            failed.push(format!("{} ({err})", src.display()));
                        }
                    }
                }
                Ok(_) => {
                    failed.push(format!("{} (source copy missing)", src.display()));
                }
                Err(err) => {
                    log::error!("[migrate] 回滚同名源安全校验失败 {}: {err}", dst.display());
                    failed.push(format!("{} ({err})", src.display()));
                }
            }
        }
    }
    if rolled_back > 0 || !failed.is_empty() {
        log::warn!(
            "[migrate] 合并失败，已回滚 {rolled_back} 个文件，失败 {} 个",
            failed.len()
        );
    }
    (rolled_back, failed)
}

/// G3 回滚：把本次已完成的 rename 逆序撤回（`to` → `from`），返回 (成功数, 失败路径描述列表)。
pub(super) fn rollback_renames(
    root: &Path,
    completed: &[(&'static str, &'static str)],
) -> (usize, Vec<String>) {
    let mut rolled_back = 0usize;
    let mut failed = Vec::new();
    for (from, to) in completed.iter().rev() {
        let current = root.join(to);
        let original = root.join(from);
        match non_symlink_metadata_opt(&current, "回滚目录源") {
            Ok(Some(_)) => match non_symlink_metadata_opt(&original, "回滚目录目标") {
                Ok(Some(_)) => {
                    log::error!("[migrate] 回滚目录 rename 冲突：目标已存在 {to} -> {from}");
                    failed.push(format!("{to}->{from} (target already exists)"));
                }
                Ok(None) => match fs::rename(&current, &original) {
                    Ok(()) => rolled_back += 1,
                    Err(err) => {
                        log::error!("[migrate] 回滚目录 rename 失败 {to} -> {from}: {err}");
                        failed.push(format!("{to}->{from} ({err})"));
                    }
                },
                Err(err) => {
                    log::error!("[migrate] 回滚目录目标安全校验失败 {from}: {err}");
                    failed.push(format!("{to}->{from} ({err})"));
                }
            },
            Ok(None) => {}
            Err(err) => {
                log::error!("[migrate] 回滚目录源安全校验失败 {to}: {err}");
                failed.push(format!("{to}->{from} ({err})"));
            }
        }
    }
    if rolled_back > 0 || !failed.is_empty() {
        log::warn!(
            "[migrate] 迁移失败，已回滚 {rolled_back} 步，失败 {} 步",
            failed.len()
        );
    }
    (rolled_back, failed)
}

/// Dry-run：只计算三步各自会是什么动作，不触碰文件系统（G2；使用非跟随 `symlink_metadata` 检查）。
pub fn migrate_project_dirs_dry_run(root: &Path) -> MigrationReport {
    let steps = MIGRATION_STEPS
        .into_iter()
        .map(|(from, to)| {
            let source = root.join(from);
            let target = root.join(to);
            let src_meta = fs::symlink_metadata(&source).ok();
            let tgt_meta = fs::symlink_metadata(&target).ok();
            let action = match (src_meta, tgt_meta) {
                (None, _) => MigrationAction::SkippedSourceMissing,
                (Some(sm), _)
                    if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&sm) =>
                {
                    MigrationAction::SkippedTargetExists
                }
                (Some(_), None) => MigrationAction::Migrated,
                (Some(_), Some(tm))
                    if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&tm) =>
                {
                    MigrationAction::SkippedTargetExists
                }
                (Some(sm), Some(tm)) if sm.is_dir() && tm.is_dir() => MigrationAction::Merged,
                (Some(_), Some(_)) => MigrationAction::SkippedTargetExists,
            };
            MigrationStep { from, to, action }
        })
        .collect();
    MigrationReport { steps }
}

/// G4 冲突明细（测试专用）。
#[cfg(test)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MigrationConflictReport {
    pub from: &'static str,
    pub to: &'static str,
    pub only_in_legacy: Vec<String>,
    pub identical: Vec<String>,
    pub conflicting: Vec<String>,
}

#[cfg(test)]
impl MigrationConflictReport {
    pub fn has_conflicts(&self) -> bool {
        !self.conflicting.is_empty()
    }
}

/// G4 只读冲突报告（测试专用）。
#[cfg(test)]
pub fn migrate_project_dirs_conflicts(root: &Path) -> Result<Vec<MigrationConflictReport>, String> {
    let mut reports = Vec::new();
    for (from, to) in MIGRATION_STEPS {
        let legacy_root = root.join(from);
        let target_root = root.join(to);
        reject_if_symlink_or_reparse(&legacy_root, "旧目录")?;
        reject_if_symlink_or_reparse(&target_root, "目标目录")?;
        if !legacy_root.exists() || !target_root.exists() {
            continue;
        }
        let mut report = MigrationConflictReport {
            from,
            to,
            only_in_legacy: Vec::new(),
            identical: Vec::new(),
            conflicting: Vec::new(),
        };
        if !legacy_root.is_dir() || !target_root.is_dir() {
            report.conflicting.push(".".to_string());
            reports.push(report);
            continue;
        }
        let mut legacy_files = Vec::new();
        collect_relative_files(&legacy_root, &legacy_root, &mut legacy_files)?;
        legacy_files.sort();
        for rel in legacy_files {
            let legacy_path = legacy_root.join(&rel);
            let target_path = target_root.join(&rel);
            ensure_no_symlink_under_root(root, &target_path, "迁移目标路径")?;
            match fs::symlink_metadata(&target_path) {
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                    report.only_in_legacy.push(rel);
                }
                Ok(meta) if !meta.is_file() => {
                    report.conflicting.push(rel);
                }
                Ok(_) if files_identical(&legacy_path, &target_path)? => {
                    report.identical.push(rel);
                }
                Ok(_) => {
                    report.conflicting.push(rel);
                }
                Err(err) => {
                    return Err(format!(
                        "读取目标 '{}' 元数据失败：{}",
                        target_path.display(),
                        err
                    ));
                }
            }
        }
        reports.push(report);
    }
    Ok(reports)
}

/// 递归收集 `dir` 下所有普通文件相对 `base` 的路径（`/` 分隔）。符号链接及重解析点不跟随、不收集。
fn collect_relative_files(base: &Path, dir: &Path, out: &mut Vec<String>) -> Result<(), String> {
    let entries =
        fs::read_dir(dir).ctx_sep_fmt(format_args!("读取目录 '{}' 失败", dir.display()), "：")?;
    for entry in entries {
        let entry = entry.ctx_sep_fmt(format_args!("读取目录项失败（{}）", dir.display()), "：")?;
        let path = entry.path();
        let meta = fs::symlink_metadata(&path)
            .ctx_sep_fmt(format_args!("读取文件类型 '{}' 失败", path.display()), "：")?;
        if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta) {
            continue;
        }
        if meta.is_dir() {
            collect_relative_files(base, &path, out)?;
        } else if meta.is_file() {
            let rel = path
                .strip_prefix(base)
                .ctx_sep_fmt(format_args!("计算相对路径 '{}' 失败", path.display()), "：")?;
            out.push(rel.to_string_lossy().replace('\\', "/"));
        }
    }
    Ok(())
}

/// 先比长度再比字节，判断两个文件内容是否一致。
fn files_identical(a: &Path, b: &Path) -> Result<bool, String> {
    let len_a = fs::metadata(a)
        .ctx_sep_fmt(format_args!("读取元数据 '{}' 失败", a.display()), "：")?
        .len();
    let len_b = fs::metadata(b)
        .ctx_sep_fmt(format_args!("读取元数据 '{}' 失败", b.display()), "：")?
        .len();
    if len_a != len_b {
        return Ok(false);
    }
    let bytes_a = fs::read(a).ctx_sep_fmt(format_args!("读取文件 '{}' 失败", a.display()), "：")?;
    let bytes_b = fs::read(b).ctx_sep_fmt(format_args!("读取文件 '{}' 失败", b.display()), "：")?;
    Ok(bytes_a == bytes_b)
}

/// Rename `root/from` to `root/to` only when `from` exists and `to` does not.
fn rename_dir_if_safe(root: &Path, from: &str, to: &str) -> Result<MigrationAction, String> {
    reject_if_symlink_or_reparse(root, "项目根目录")?;
    let source = root.join(from);
    let target = root.join(to);
    match fs::symlink_metadata(&source) {
        Ok(meta) if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta) => {
            return Err(format!(
                "安全拒绝：迁移源路径不允许为符号链接或重解析点：'{}'",
                source.display()
            ));
        }
        Ok(_) => {}
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Ok(MigrationAction::SkippedSourceMissing);
        }
        Err(err) => {
            return Err(format!(
                "读取迁移源 '{}' 元数据失败：{}",
                source.display(),
                err
            ));
        }
    }
    match fs::symlink_metadata(&target) {
        Ok(meta) if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta) => {
            return Err(format!(
                "安全拒绝：迁移目标路径不允许为符号链接或重解析点：'{}'",
                target.display()
            ));
        }
        Ok(_) => {
            return Ok(MigrationAction::SkippedTargetExists);
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
        Err(err) => {
            return Err(format!(
                "读取迁移目标 '{}' 元数据失败：{}",
                target.display(),
                err
            ));
        }
    }
    fs::rename(&source, &target).ctx_sep_fmt(
        format_args!(
            "迁移目录 '{}' 到 '{}' 失败",
            source.display(),
            target.display()
        ),
        "：",
    )?;
    Ok(MigrationAction::Migrated)
}

#[cfg(test)]
#[path = "project_migrate_tests.rs"]
mod project_migrate_coverage_tests;

#[cfg(test)]
#[path = "project_migrate_w3c2_tests.rs"]
mod w3c2_tests;

#[cfg(test)]
#[path = "project_migrate_w3c3_tests.rs"]
mod w3c3_tests;

#[cfg(test)]
#[path = "project_migrate_w3c5_tests.rs"]
mod w3c5_tests;

#[cfg(test)]
mod issue202_12_tests {
    use super::*;

    #[test]
    fn rollback_merges_restores_discarded_identical_files() {
        let root = std::env::temp_dir().join(format!(
            "nb-proj-mig-discard-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        let legacy = root.join(LEGACY_KNOWLEDGE_DIR);
        let target = root.join(KNOWLEDGE_DIR);
        fs::create_dir_all(&legacy).unwrap();
        fs::create_dir_all(&target).unwrap();
        fs::write(legacy.join("same.md"), b"identical-body").unwrap();
        fs::write(target.join("same.md"), b"identical-body").unwrap();

        let mut record = MergeRecord::default();
        merge_legacy_into_target(&root, LEGACY_KNOWLEDGE_DIR, KNOWLEDGE_DIR, &mut record)
            .expect("merge identical");
        assert_eq!(record.discarded.len(), 1);
        assert!(!legacy.join("same.md").exists());

        let (rolled, failed) = rollback_merges(&root, &[record]);
        assert!(failed.is_empty(), "failed: {failed:?}");
        assert_eq!(rolled, 1);
        assert_eq!(fs::read(legacy.join("same.md")).unwrap(), b"identical-body");

        let _ = fs::remove_dir_all(&root);
    }
}
