// Copyright (c) 2024 Niko-hub contributors. MIT License.
// SPDX-License-Identifier: MIT

//! 原子文件写与批量补偿原语（从 `commands/fs.rs` 拆分）。

use std::collections::HashSet;
use std::fs;
use std::io::{ErrorKind, Read as IoRead, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
#[cfg(windows)]
use std::thread;
#[cfg(windows)]
use std::time::Duration;

use crate::commands::file_sync;
use crate::panic_guard::run_guarded;

use super::fs::{guard_write, lock_file_mutation_paths, resolve_project_storage_path, WriteMode};
use super::fs_transfer::remove_regular_file_if_unchanged;

pub(super) struct StagedBytes {
    pub(super) path: PathBuf,
    owned: bool,
}

impl StagedBytes {
    pub(super) fn create_staged_file(
        target: &Path,
        reserved: Option<&HashSet<PathBuf>>,
    ) -> Result<(fs::File, Self), String> {
        static SEQUENCE: AtomicU64 = AtomicU64::new(0);
        let target_key = physical_batch_key(target);
        loop {
            let sequence = SEQUENCE.fetch_add(1, Ordering::Relaxed);
            let path =
                target.with_file_name(format!(".nb-write-{}-{sequence}.tmp", std::process::id()));
            let key = physical_batch_key(&path);
            if key == target_key || reserved.is_some_and(|paths| paths.contains(&key)) {
                continue;
            }
            let file = match fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&path)
            {
                Ok(file) => file,
                Err(e) if e.kind() == ErrorKind::AlreadyExists => continue,
                Err(e) => {
                    return Err(format!(
                        "Failed to create temp file '{}': {e}",
                        path.display()
                    ))
                }
            };
            let staged = Self { path, owned: true };
            file_sync::mark_app_write_path(&staged.path);
            return Ok((file, staged));
        }
    }

    pub(super) fn prepare(
        target: &Path,
        bytes: &[u8],
        reserved: Option<&HashSet<PathBuf>>,
    ) -> Result<Self, String> {
        let (mut file, staged) = Self::create_staged_file(target, reserved)?;
        let synced = file.write_all(bytes).and_then(|()| file.sync_all());
        // Windows 上先关闭句柄，失败时 Drop 才能清理当前暂存文件。
        drop(file);
        synced.map_err(|e| {
            format!(
                "Failed to write/sync temp file '{}': {e}",
                staged.path.display()
            )
        })?;
        Ok(staged)
    }

    pub(super) fn prepare_from_reader(
        target: &Path,
        mut reader: impl IoRead,
        reserved: Option<&HashSet<PathBuf>>,
    ) -> Result<Self, String> {
        let (mut file, staged) = Self::create_staged_file(target, reserved)?;
        let synced = std::io::copy(&mut reader, &mut file).and_then(|_| file.sync_all());
        // Windows 上先关闭句柄，失败时 Drop 才能清理当前暂存文件。
        drop(file);
        synced.map_err(|e| {
            format!(
                "Failed to write/sync temp file '{}': {e}",
                staged.path.display()
            )
        })?;
        Ok(staged)
    }

    pub(super) fn commit(
        &mut self,
        target: &Path,
        mut rename: impl FnMut(&Path, &Path) -> std::io::Result<()>,
    ) -> Result<(), String> {
        file_sync::mark_app_write_path(target);
        #[cfg(windows)]
        let result = {
            const RETRY_DELAYS_MS: [u64; 3] = [25, 50, 100];
            let mut attempt = 0;
            loop {
                match rename(&self.path, target) {
                    Ok(()) => break Ok(()),
                    Err(e)
                        if attempt < RETRY_DELAYS_MS.len()
                            && matches!(e.raw_os_error(), Some(5 | 32 | 33)) =>
                    {
                        thread::sleep(Duration::from_millis(RETRY_DELAYS_MS[attempt]));
                        attempt += 1;
                    }
                    Err(e) => break Err(e),
                }
            }
        };
        #[cfg(not(windows))]
        let result = rename(&self.path, target);

        result.map_err(|e| {
            format!(
                "Failed to move temp file '{}' to '{}': {e}",
                self.path.display(),
                target.display()
            )
        })?;
        self.owned = false;
        file_sync::mark_app_write_path(target);
        Ok(())
    }
}

impl Drop for StagedBytes {
    fn drop(&mut self) {
        if self.owned {
            if let Err(e) = fs::remove_file(&self.path) {
                if e.kind() != ErrorKind::NotFound {
                    log::warn!(
                        "Failed to clean up temp file '{}': {e}",
                        self.path.display()
                    );
                }
            }
        }
    }
}

/// 在已验证的物理路径下原子替换字节；调用方必须完成路径授权与父目录准备。
pub(crate) fn write_atomic_physical_bytes(path: &Path, contents: &[u8]) -> Result<(), String> {
    StagedBytes::prepare(path, contents, None)?.commit(path, |from, to| fs::rename(from, to))
}

pub(super) fn physical_batch_key(path: &Path) -> PathBuf {
    if cfg!(windows) {
        PathBuf::from(super::file_sync_watch::normalize_path_key(path))
    } else {
        path.to_path_buf()
    }
}

/// 将已解析的存储路径归一为稳定物理回滚键（规范化父目录 + 文件名，经 `physical_batch_key` 归一），
/// 确保 `wiki/chapters/ch.md` 与 `QM/chapters/ch.md` 命中同一回滚凭据键。
pub(super) fn physical_rollback_key(path: &Path) -> String {
    let canonical = match (
        path.parent()
            .filter(|parent| !parent.as_os_str().is_empty()),
        path.file_name(),
    ) {
        (Some(parent), Some(file_name)) => fs::canonicalize(parent)
            .map(|dir| dir.join(file_name))
            .unwrap_or_else(|_| path.to_path_buf()),
        (None, Some(file_name)) => fs::canonicalize(Path::new("."))
            .map(|dir| dir.join(file_name))
            .unwrap_or_else(|_| path.to_path_buf()),
        _ => fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf()),
    };
    physical_batch_key(&canonical)
        .to_string_lossy()
        .into_owned()
}

pub(super) fn sha256_bytes(bytes: &[u8]) -> [u8; 32] {
    use sha2::{Digest, Sha256};
    Sha256::digest(bytes).into()
}

pub(super) fn batch_file_exists(path: &Path) -> Result<bool, String> {
    match fs::symlink_metadata(path) {
        Ok(metadata)
            if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&metadata) =>
        {
            Err(format!(
                "Batch target '{}' is a symlink or reparse point",
                path.display()
            ))
        }
        Ok(metadata) if metadata.is_file() => Ok(true),
        Ok(_) => Err(format!(
            "Batch target '{}' is not a regular file",
            path.display()
        )),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(false),
        Err(e) => Err(format!(
            "Failed to inspect batch target '{}': {e}",
            path.display()
        )),
    }
}

pub(super) fn read_raw_optional(path: &Path) -> Result<Option<Vec<u8>>, String> {
    if !batch_file_exists(path)? {
        return Ok(None);
    }
    match fs::read(path) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!(
            "Failed to read batch target '{}': {e}",
            path.display()
        )),
    }
}

fn canonicalize_existing_ancestor_readonly(path: &Path) -> Result<PathBuf, String> {
    let normalized = crate::agent_gate_policy::strip_trailing_entry_traversal(path);
    let mut existing = normalized.as_path();
    let mut missing = Vec::new();
    loop {
        match fs::symlink_metadata(existing) {
            Ok(meta) => {
                if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta)
                    && !crate::agent_gate_policy::is_os_canonical_system_symlink(existing)
                {
                    return Err(format!(
                        "Symlink or reparse point rejected in batch ancestor '{}'",
                        existing.display()
                    ));
                }
                break;
            }
            Err(e) if e.kind() == ErrorKind::NotFound => {
                let (Some(name), Some(parent)) = (existing.file_name(), existing.parent()) else {
                    return Err(format!(
                        "Failed to find existing ancestor for '{}': {e}",
                        path.display()
                    ));
                };
                missing.push(name);
                existing = if parent.as_os_str().is_empty() {
                    Path::new(".")
                } else {
                    parent
                };
            }
            Err(e) => {
                return Err(format!(
                    "Failed to inspect ancestor '{}': {e}",
                    existing.display()
                ))
            }
        }
    }
    let mut resolved = fs::canonicalize(existing)
        .map_err(|e| format!("Failed to resolve ancestor '{}': {e}", existing.display()))?;
    if !resolved.is_dir() {
        return Err(format!(
            "Batch target parent '{}' is not a directory",
            resolved.display()
        ));
    }
    for part in missing.into_iter().rev() {
        resolved.push(part);
    }
    Ok(resolved)
}

pub(super) fn resolve_batch_target_readonly(raw_path: &str) -> Result<(PathBuf, bool), String> {
    let resolved = resolve_project_storage_path(raw_path)?;
    let path = Path::new(&resolved);
    // 批量写入唯一的目标解析入口：在任何祖先规范化与磁盘元数据探测之前执行一次 guard_write(Atomic)。
    guard_write(path, &resolved, WriteMode::Atomic)?;
    let file_name = path
        .file_name()
        .ok_or_else(|| format!("Batch target has no file name: {resolved}"))?;
    let parent = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let parent = canonicalize_existing_ancestor_readonly(parent)?;
    let target = parent.join(file_name);
    if batch_file_exists(&target)? {
        let canon = fs::canonicalize(&target)
            .map_err(|e| format!("Failed to resolve batch target '{}': {e}", target.display()))?;
        Ok((canon, true))
    } else {
        Ok((target, false))
    }
}

struct BatchWrite<'a> {
    target: PathBuf,
    before: Option<Vec<u8>>,
    after: &'a [u8],
}

impl BatchWrite<'_> {
    fn compensate(&self) -> Result<(), String> {
        let target = &self.target;
        match read_raw_optional(target) {
            Ok(current) if current.as_deref() == Some(self.after) => {
                if let Some(before) = &self.before {
                    write_atomic_physical_bytes(target, before)?;
                } else {
                    remove_regular_file_if_unchanged(target, self.after)?;
                }
            }
            Ok(current) if current == self.before => return Ok(()),
            Ok(_) => return Err("target changed after commit; left untouched".into()),
            Err(e) => return Err(e),
        }
        if read_raw_optional(target)? != self.before {
            return Err("compensation readback differs from original bytes".into());
        }
        Ok(())
    }
}

/// 全部暂存文件 fsync 后逐个提交；失败时逆序补偿仍持有本次写入字节的文件。
/// 这是字节级补偿，不提供跨进程线性化或崩溃原子性。
pub fn do_write_files_atomic(
    files: &[(String, String)],
    expected_contents: Option<&[Option<String>]>,
) -> Result<(), String> {
    run_guarded("write_files_atomic", || {
        if expected_contents.is_some_and(|values| values.len() != files.len()) {
            return Err("Expected batch contents must match the number of targets".into());
        }
        let mut lock_paths = Vec::with_capacity(files.len());
        for (raw_path, _) in files {
            lock_paths.push(PathBuf::from(resolve_project_storage_path(raw_path)?));
        }
        let _mutation = lock_file_mutation_paths(&lock_paths)?;
        do_write_files_atomic_inner(files, expected_contents, |from, to| fs::rename(from, to))
    })
}

fn compensate_batch(batch: &[BatchWrite<'_>], original: String) -> String {
    let conflicts: Vec<_> = batch
        .iter()
        .rev()
        .filter_map(|step| {
            step.compensate()
                .err()
                .map(|e| format!("'{}': {e}", step.target.display()))
        })
        .collect();
    if conflicts.is_empty() {
        format!("{original}; compensated {} committed file(s)", batch.len())
    } else {
        format!("{original}; rollback conflicts: {}", conflicts.join("; "))
    }
}

pub(super) fn do_write_files_atomic_inner(
    files: &[(String, String)],
    expected_contents: Option<&[Option<String>]>,
    commit_rename: impl Fn(&Path, &Path) -> std::io::Result<()>,
) -> Result<(), String> {
    if expected_contents.is_some_and(|values| values.len() != files.len()) {
        return Err("Expected batch contents must match the number of targets".into());
    }
    let mut targets = HashSet::with_capacity(files.len());
    let mut batch = Vec::with_capacity(files.len());
    for (index, (raw_path, contents)) in files.iter().enumerate() {
        let (target, existed) = resolve_batch_target_readonly(raw_path)?;
        if !targets.insert(physical_batch_key(&target)) {
            return Err(format!(
                "Duplicate physical batch target '{}'",
                target.display()
            ));
        }
        let before = if existed {
            match fs::read(&target) {
                Ok(bytes) => Some(bytes),
                Err(e) if e.kind() == ErrorKind::NotFound => None,
                Err(e) => {
                    return Err(format!(
                        "Failed to read batch target '{}': {e}",
                        target.display()
                    ))
                }
            }
        } else {
            None
        };
        if let Some(expected) = expected_contents {
            if before.as_deref() != expected[index].as_deref().map(str::as_bytes) {
                return Err(format!(
                    "Batch target '{}' changed before staging; left untouched",
                    target.display()
                ));
            }
        }
        batch.push(BatchWrite {
            target,
            before,
            after: contents.as_bytes(),
        });
    }

    for step in &batch {
        if let Some(parent) = step
            .target
            .parent()
            .filter(|parent| !parent.as_os_str().is_empty())
        {
            fs::create_dir_all(parent).map_err(|e| {
                format!(
                    "Failed to create parent dirs for '{}': {e}",
                    step.target.display()
                )
            })?;
        }
    }

    let mut staged = batch
        .iter()
        .map(|step| StagedBytes::prepare(&step.target, step.after, Some(&targets)))
        .collect::<Result<Vec<_>, _>>()?;
    let mut committed = 0;
    for (index, (step, tmp)) in batch.iter().zip(staged.iter_mut()).enumerate() {
        let commit = (|| -> Result<(), String> {
            // 首条目刚在当前持锁窗口内完成初始读取且尚未触发任何 rename 回调，跳过重复预读；
            // 后续条目仍执行提交前复核，捕获前序提交期间并发/外部篡改。
            if index > 0 {
                let current = read_raw_optional(&step.target)?;
                if current != step.before {
                    return Err(format!(
                        "Batch target '{}' changed before commit; left untouched",
                        step.target.display()
                    ));
                }
            }
            tmp.commit(&step.target, &commit_rename)?;
            committed = index + 1;
            if read_raw_optional(&step.target)?.as_deref() != Some(step.after) {
                return Err(format!(
                    "Batch target '{}' failed readback after commit",
                    step.target.display()
                ));
            }
            Ok(())
        })();
        if let Err(original) = commit {
            return Err(compensate_batch(&batch[..committed], original));
        }
    }
    // 成功前终验：前面的目标可能在其后的 rename 回调中被外部改动——
    // 最后一个目标刚完成提交后回读，无需重复回读；仅复核前面的条目，任一不符即全量补偿。
    if batch.len() > 1 {
        for step in &batch[..batch.len() - 1] {
            let readback = read_raw_optional(&step.target).and_then(|current| {
                if current.as_deref() == Some(step.after) {
                    Ok(())
                } else {
                    Err(format!(
                        "Batch target '{}' failed final readback",
                        step.target.display()
                    ))
                }
            });
            if let Err(original) = readback {
                return Err(compensate_batch(&batch, original));
            }
        }
    }
    // 全量终验通过后为本次新建条目登记单次内容锁定回滚凭据，并吊销覆盖条目的旧凭据（R-2）。
    for step in &batch {
        let key = physical_rollback_key(&step.target);
        if step.before.is_none() {
            crate::agent_gate::register_creation_rollback_ticket(&key, sha256_bytes(step.after));
        } else {
            crate::agent_gate::invalidate_rollback_ticket(&key);
        }
    }
    Ok(())
}
