// Copyright (c) 2024 Niko-hub contributors. MIT License.
// SPDX-License-Identifier: MIT

//! 原子文件写与批量补偿原语（从 `commands/fs.rs` 拆分）。

use std::collections::HashSet;
use std::fs;
use std::io::{ErrorKind, Read as IoRead, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use base64::{engine::general_purpose::STANDARD as BASE64_STANDARD, Engine as _};
use serde::{Deserialize, Serialize};
#[cfg(windows)]
use std::thread;
#[cfg(windows)]
use std::time::Duration;

use crate::commands::file_sync;
use crate::panic_guard::run_guarded;

use super::fs::{
    guard_write, lock_file_mutation_path, lock_file_mutation_paths, resolve_project_storage_path,
    WriteMode,
};
use super::fs_transfer::remove_regular_file_if_unchanged;

pub(crate) struct StagedBytes {
    pub(crate) path: PathBuf,
    owned: bool,
}

impl StagedBytes {
    pub(crate) fn create_staged_file(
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

    pub(crate) fn commit(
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
        sync_parent_dir(target);
        file_sync::mark_app_write_path(target);
        Ok(())
    }
}

/// POSIX 父目录 fsync：确保 rename 后的目录项元数据在断电/崩溃后持久化。
/// Windows NTFS 不支持对目录句柄直接 `File::open().sync_all()`，原子替换由文件 `sync_all` + 重试 rename 保障。
#[cfg(unix)]
fn sync_parent_dir(target: &Path) {
    if let Some(parent) = target.parent().filter(|p| !p.as_os_str().is_empty()) {
        if let Ok(dir) = fs::File::open(parent) {
            if let Err(e) = dir.sync_all() {
                log::warn!(
                    "[fs_atomic_batch] failed to fsync parent dir '{}': {e}",
                    parent.display()
                );
            }
        }
    }
}

#[cfg(not(unix))]
fn sync_parent_dir(_target: &Path) {}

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

/// O(k) 增量追加实现（供 `commands::fs::do_append_file` 调用，保持 `fs.rs` 体积在红线内）。
pub(super) fn do_append_file_inner(path: &str, contents: &str) -> Result<(), String> {
    run_guarded("append_file", || {
        let path = resolve_project_storage_path(path)?;
        let p = Path::new(&path);
        let _mutation = lock_file_mutation_path(p)?;
        guard_write(p, &path, WriteMode::Plain)?;
        if let Some(parent) = p.parent().filter(|parent| !parent.as_os_str().is_empty()) {
            fs::create_dir_all(parent)
                .map_err(|e| format!("Failed to create parent dirs for '{}': {}", path, e))?;
        }
        file_sync::mark_app_write_path(p);
        let mut file = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(p)
            .map_err(|e| format!("Failed to open file for append '{}': {}", path, e))?;
        file.write_all(contents.as_bytes())
            .map_err(|e| format!("Failed to append to file '{}': {}", path, e))?;
        file.sync_data()
            .map_err(|e| format!("Failed to sync appended file '{}': {}", path, e))?;
        file_sync::mark_app_write_path(p);
        crate::agent_gate::invalidate_rollback_ticket(&physical_rollback_key(p));
        Ok(())
    })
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

fn compensate_batch(batch: &[BatchWrite<'_>], original: String) -> (String, bool) {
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
        (
            format!("{original}; compensated {} committed file(s)", batch.len()),
            false,
        )
    } else {
        (
            format!("{original}; rollback conflicts: {}", conflicts.join("; ")),
            true,
        )
    }
}

const BATCH_JOURNAL_PREFIX: &str = ".nb-batch-journal-";
const BATCH_JOURNAL_SCHEMA: u32 = 1;
static JOURNAL_COUNTER: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Clone, Serialize, Deserialize)]
struct BatchJournalEntry {
    target: String,
    existed_before: bool,
    before_base64: Option<String>,
    after_sha256: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct BatchJournal {
    schema_version: u32,
    pid: u32,
    entries: Vec<BatchJournalEntry>,
}

/// 崩溃中断批量写入日志恢复统计（启动打开项目时自动执行）。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct BatchRecoveryReport {
    pub journals_processed: usize,
    pub files_restored: usize,
    pub files_removed: usize,
    pub skipped_externally_modified: usize,
}

fn hex_sha256(bytes: &[u8]) -> String {
    sha256_bytes(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn create_batch_journal(batch: &[BatchWrite<'_>]) -> Result<Option<PathBuf>, String> {
    if batch.len() <= 1 {
        return Ok(None);
    }
    let Some(journal_dir) = batch[0]
        .target
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
    else {
        return Ok(None);
    };
    let seq = JOURNAL_COUNTER.fetch_add(1, Ordering::Relaxed);
    let journal_path = journal_dir.join(format!(
        "{BATCH_JOURNAL_PREFIX}{}-{seq}.json",
        std::process::id()
    ));
    let entries = batch
        .iter()
        .map(|step| BatchJournalEntry {
            target: step.target.to_string_lossy().into_owned(),
            existed_before: step.before.is_some(),
            before_base64: step
                .before
                .as_ref()
                .map(|bytes| BASE64_STANDARD.encode(bytes)),
            after_sha256: hex_sha256(step.after),
        })
        .collect();
    let journal = BatchJournal {
        schema_version: BATCH_JOURNAL_SCHEMA,
        pid: std::process::id(),
        entries,
    };
    let payload = serde_json::to_vec(&journal)
        .map_err(|e| format!("Failed to serialize batch recovery journal: {e}"))?;
    write_atomic_physical_bytes(&journal_path, &payload)?;
    Ok(Some(journal_path))
}

fn cleanup_batch_journal(path: Option<&Path>) {
    if let Some(journal_path) = path {
        if let Err(e) = fs::remove_file(journal_path) {
            if e.kind() != ErrorKind::NotFound {
                log::warn!(
                    "[fs_atomic_batch] failed to remove batch journal '{}': {e}",
                    journal_path.display()
                );
            }
        }
    }
}

#[cfg(windows)]
fn is_pid_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    if pid == std::process::id() {
        return true;
    }
    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
    const STILL_ACTIVE: u32 = 259;
    const ERROR_ACCESS_DENIED: i32 = 5;
    extern "system" {
        fn OpenProcess(access: u32, inherit_handle: i32, process_id: u32) -> *mut std::ffi::c_void;
        fn GetExitCodeProcess(handle: *mut std::ffi::c_void, exit_code: *mut u32) -> i32;
        fn CloseHandle(handle: *mut std::ffi::c_void) -> i32;
    }
    // SAFETY: Win32 FFI calls with validated scalar arguments and checked non-null handle.
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return std::io::Error::last_os_error().raw_os_error() == Some(ERROR_ACCESS_DENIED);
        }
        let mut exit_code: u32 = 0;
        let ok = GetExitCodeProcess(handle, &mut exit_code);
        CloseHandle(handle);
        ok != 0 && exit_code == STILL_ACTIVE
    }
}

#[cfg(unix)]
fn is_pid_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    if pid == std::process::id() {
        return true;
    }
    extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    let Ok(raw_pid) = i32::try_from(pid) else {
        return false;
    };
    // SAFETY: POSIX `kill(pid, 0)` only checks process existence without sending a signal.
    let rc = unsafe { kill(raw_pid, 0) };
    if rc == 0 {
        return true;
    }
    std::io::Error::last_os_error().raw_os_error() == Some(1) // EPERM: process exists
}

#[cfg(not(any(windows, unix)))]
fn is_pid_alive(pid: u32) -> bool {
    pid == std::process::id()
}

/// 扫描项目目录树中因进程崩溃遗留的 `.nb-batch-journal-*.json`，
/// 仅对仍匹配 `after_sha256` 的半提交文件安全回滚前像（若崩溃后被人工修改则保持不动），并清理日志。
pub(crate) fn recover_interrupted_batch_journals(
    root: &Path,
) -> Result<BatchRecoveryReport, String> {
    let _mutation = crate::commands::fs::lock_file_mutations()?;
    let mut report = BatchRecoveryReport::default();
    if !root.is_dir() {
        return Ok(report);
    }
    let canonical_root = fs::canonicalize(root).map_err(|e| {
        format!(
            "Failed to canonicalize recovery root '{}': {e}",
            root.display()
        )
    })?;
    let root_key = physical_batch_key(&canonical_root);
    let mut journal_files: Vec<PathBuf> = Vec::new();
    for entry in walkdir::WalkDir::new(root)
        .max_depth(6)
        .follow_links(false)
        .into_iter()
        .flatten()
    {
        if !entry.file_type().is_file() {
            continue;
        }
        let Some(name) = entry.file_name().to_str() else {
            continue;
        };
        if name.starts_with(BATCH_JOURNAL_PREFIX) && name.ends_with(".json") {
            journal_files.push(entry.into_path());
        }
    }

    for journal_path in journal_files {
        let raw = match fs::read(&journal_path) {
            Ok(bytes) => bytes,
            Err(e) if e.kind() == ErrorKind::NotFound => continue,
            Err(e) => {
                return Err(format!(
                    "Failed to read batch recovery journal '{}': {e}",
                    journal_path.display()
                ))
            }
        };
        let journal: BatchJournal = match serde_json::from_slice::<BatchJournal>(&raw) {
            Ok(parsed) if parsed.schema_version == BATCH_JOURNAL_SCHEMA => parsed,
            Ok(_) | Err(_) => {
                log::warn!(
                    "[fs_atomic_batch] removing malformed recovery journal '{}'",
                    journal_path.display()
                );
                let _ = fs::remove_file(&journal_path);
                continue;
            }
        };
        if is_pid_alive(journal.pid) {
            continue;
        }
        for item in journal.entries.iter().rev() {
            let target = PathBuf::from(&item.target);
            // 安全边界（D7.2）：恢复目标的父目录与文件名必须严格位于项目根目录内且不含符号链接穿越，防止恶意 journal 越界改写。
            let resolved_target = match (
                target.parent().filter(|p| !p.as_os_str().is_empty()),
                target.file_name(),
            ) {
                (Some(parent), Some(file_name)) => {
                    match canonicalize_existing_ancestor_readonly(parent) {
                        Ok(dir) => dir.join(file_name),
                        Err(_) => {
                            report.skipped_externally_modified += 1;
                            continue;
                        }
                    }
                }
                _ => {
                    report.skipped_externally_modified += 1;
                    continue;
                }
            };
            let target_key = physical_batch_key(&resolved_target);
            if !target_key.starts_with(&root_key) {
                log::warn!(
                    "[fs_atomic_batch] rejected out-of-root journal target '{}' (root '{}')",
                    target.display(),
                    root.display()
                );
                report.skipped_externally_modified += 1;
                continue;
            }
            let current = match read_raw_optional(&resolved_target) {
                Ok(val) => val,
                Err(_) => continue,
            };
            let matches_after = current
                .as_deref()
                .is_some_and(|bytes| hex_sha256(bytes) == item.after_sha256);
            if !matches_after {
                if current.is_some() != item.existed_before {
                    report.skipped_externally_modified += 1;
                }
                continue;
            }
            if item.existed_before {
                if let Some(encoded) = &item.before_base64 {
                    if let Ok(before_bytes) = BASE64_STANDARD.decode(encoded) {
                        write_atomic_physical_bytes(&resolved_target, &before_bytes)?;
                        report.files_restored += 1;
                    }
                }
            } else if let Some(current_bytes) = current.as_deref() {
                if remove_regular_file_if_unchanged(&resolved_target, current_bytes).is_ok() {
                    report.files_removed += 1;
                }
            }
        }
        let _ = fs::remove_file(&journal_path);
        report.journals_processed += 1;
    }
    Ok(report)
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
    let journal_path = create_batch_journal(&batch)?;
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
            let (msg, had_conflicts) = compensate_batch(&batch[..committed], original);
            if !had_conflicts {
                cleanup_batch_journal(journal_path.as_deref());
            }
            return Err(msg);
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
                let (msg, had_conflicts) = compensate_batch(&batch, original);
                if !had_conflicts {
                    cleanup_batch_journal(journal_path.as_deref());
                }
                return Err(msg);
            }
        }
    }
    cleanup_batch_journal(journal_path.as_deref());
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

#[cfg(test)]
mod wave5_durability_tests {
    use super::*;

    #[test]
    fn interrupted_batch_journal_restores_preimages_and_cleans_orphans() {
        let root = std::env::temp_dir().join(format!(
            "nb-wave5-journal-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&root).unwrap();

        let existing = root.join("chapter-1.md");
        let created = root.join("chapter-2.md");
        let external = root.join("chapter-3.md");

        let before_bytes = b"original chapter 1";
        let after_existing = b"partial crash chapter 1";
        let after_created = b"partial crash chapter 2";
        let after_external = b"partial crash chapter 3";
        let user_edited = b"user edited after crash";

        // 模拟中途崩溃状态：前 2 个文件已落入 after 字节，第 3 个文件被用户事后修改
        fs::write(&existing, after_existing).unwrap();
        fs::write(&created, after_created).unwrap();
        fs::write(&external, user_edited).unwrap();

        let journal = BatchJournal {
            schema_version: BATCH_JOURNAL_SCHEMA,
            pid: 999_999,
            entries: vec![
                BatchJournalEntry {
                    target: existing.to_string_lossy().into_owned(),
                    existed_before: true,
                    before_base64: Some(BASE64_STANDARD.encode(before_bytes)),
                    after_sha256: hex_sha256(after_existing),
                },
                BatchJournalEntry {
                    target: created.to_string_lossy().into_owned(),
                    existed_before: false,
                    before_base64: None,
                    after_sha256: hex_sha256(after_created),
                },
                BatchJournalEntry {
                    target: external.to_string_lossy().into_owned(),
                    existed_before: true,
                    before_base64: Some(BASE64_STANDARD.encode(b"old-3")),
                    after_sha256: hex_sha256(after_external),
                },
            ],
        };
        let journal_path = root.join(format!("{BATCH_JOURNAL_PREFIX}999999-0.json"));
        fs::write(&journal_path, serde_json::to_vec(&journal).unwrap()).unwrap();

        let report = recover_interrupted_batch_journals(&root).unwrap();
        assert_eq!(report.journals_processed, 1);
        assert_eq!(report.files_restored, 1);
        assert_eq!(report.files_removed, 1);
        assert_eq!(fs::read(&existing).unwrap(), before_bytes);
        assert!(
            !created.exists(),
            "newly created orphan file must be removed"
        );
        assert_eq!(
            fs::read(&external).unwrap(),
            user_edited,
            "file modified after crash must not be overwritten"
        );
        assert!(
            !journal_path.exists(),
            "journal file must be removed after recovery"
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn interrupted_batch_journal_rejects_targets_outside_project_root() {
        let base = std::env::temp_dir().join(format!(
            "nb-wave7-journal-scope-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        let root = base.join("project");
        let outside = base.join("outside.txt");
        fs::create_dir_all(&root).unwrap();
        let after_bytes = b"outside sentinel";
        fs::write(&outside, after_bytes).unwrap();

        let journal = BatchJournal {
            schema_version: BATCH_JOURNAL_SCHEMA,
            pid: 999_998,
            entries: vec![BatchJournalEntry {
                target: outside.to_string_lossy().into_owned(),
                existed_before: true,
                before_base64: Some(BASE64_STANDARD.encode(b"forged overwrite")),
                after_sha256: hex_sha256(after_bytes),
            }],
        };
        let journal_path = root.join(format!("{BATCH_JOURNAL_PREFIX}999998-0.json"));
        fs::write(&journal_path, serde_json::to_vec(&journal).unwrap()).unwrap();

        let report = recover_interrupted_batch_journals(&root).unwrap();
        assert_eq!(report.files_restored, 0);
        assert_eq!(report.skipped_externally_modified, 1);
        assert_eq!(
            fs::read(&outside).unwrap(),
            after_bytes,
            "outside-root file must never be overwritten by forged journal"
        );
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn pid_liveness_probe_skips_live_owner_and_recovers_dead_owner() {
        assert!(is_pid_alive(std::process::id()));
        assert!(!is_pid_alive(0));
        let root = std::env::temp_dir().join(format!(
            "nb-wave7-pid-live-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&root).unwrap();
        let target = root.join("live.txt");
        let after_bytes = b"in-flight-write";
        fs::write(&target, after_bytes).unwrap();
        let journal = BatchJournal {
            schema_version: BATCH_JOURNAL_SCHEMA,
            pid: std::process::id(),
            entries: vec![BatchJournalEntry {
                target: target.to_string_lossy().into_owned(),
                existed_before: true,
                before_base64: Some(BASE64_STANDARD.encode(b"previous")),
                after_sha256: hex_sha256(after_bytes),
            }],
        };
        let journal_path = root.join(format!("{BATCH_JOURNAL_PREFIX}live-0.json"));
        fs::write(&journal_path, serde_json::to_vec(&journal).unwrap()).unwrap();

        let report = recover_interrupted_batch_journals(&root).unwrap();
        assert_eq!(report.journals_processed, 0);
        assert_eq!(fs::read(&target).unwrap(), after_bytes);
        assert!(journal_path.exists(), "live-PID journal must remain intact");
        let _ = fs::remove_dir_all(&root);
    }
}
