// SPDX-License-Identifier: GPL-3.0-only

//! 文件复制、目录递归复制与安全删除原语（从 `commands/fs.rs` 拆分）。

use std::fs;
use std::io::ErrorKind;
#[cfg(windows)]
use std::os::windows::{
    fs::{MetadataExt, OpenOptionsExt},
    io::AsRawHandle,
};
use std::path::{Path, PathBuf};
use std::thread;
use std::time::Duration;
#[cfg(windows)]
use windows::Win32::{
    Foundation::{GENERIC_READ, HANDLE},
    Storage::FileSystem::{
        FileAttributeTagInfo, FileDispositionInfo, GetFileInformationByHandleEx,
        SetFileInformationByHandle, DELETE, FILE_ATTRIBUTE_REPARSE_POINT, FILE_ATTRIBUTE_TAG_INFO,
        FILE_DISPOSITION_INFO, FILE_FLAG_OPEN_REPARSE_POINT,
    },
};

use crate::commands::file_sync;
use crate::err_ctx::ResultCtxExt;
use crate::panic_guard::run_guarded;

use super::fs::{
    guard_fs_path, guard_write, lock_file_mutation_path, lock_file_mutations,
    resolve_and_guard_fs_path, resolve_project_storage_path, virtualize_project_storage_path,
    FileMutationGuard, PathMutationGuard, WriteMode,
};
#[cfg(not(windows))]
use super::fs_atomic_batch::read_raw_optional;
use super::fs_atomic_batch::{physical_rollback_key, sha256_bytes, StagedBytes};

#[cfg(windows)]
const IO_REPARSE_TAG_SYMLINK: u32 = 0xA000_000C;
#[cfg(windows)]
const IO_REPARSE_TAG_MOUNT_POINT: u32 = 0xA000_0003;

const MAX_COPY_DIR_DEPTH: usize = 64;
const MAX_COPY_DIR_FILES: usize = 10_000;

fn is_hard_link_unsupported_error(err: &std::io::Error) -> bool {
    if err.kind() == ErrorKind::Unsupported {
        return true;
    }
    #[cfg(windows)]
    {
        // ERROR_INVALID_FUNCTION (1) / ERROR_NOT_SUPPORTED (50)：FAT32 / exFAT / 部分网络挂载卷不支持硬链接
        matches!(err.raw_os_error(), Some(1 | 50))
    }
    #[cfg(not(windows))]
    {
        #[cfg(target_os = "macos")]
        {
            // EOPNOTSUPP (45) / ENOSYS (78) / EMLINK (31)
            matches!(err.raw_os_error(), Some(45 | 78 | 31))
        }
        #[cfg(not(target_os = "macos"))]
        {
            // EOPNOTSUPP (95) / ENOSYS (38) / EMLINK (31)
            matches!(err.raw_os_error(), Some(95 | 38 | 31))
        }
    }
}

/// Core logic for `copy_file`, callable from both Tauri commands and Axum handlers.
pub fn do_copy_file(source: &str, destination: &str, exclusive: bool) -> Result<(), String> {
    run_guarded("copy_file", || {
        let source = resolve_project_storage_path(source)?;
        let destination = resolve_project_storage_path(destination)?;
        let src = Path::new(&source);
        let dest = Path::new(&destination);
        let _mutation = lock_file_mutation_path(dest)?;
        guard_fs_path(src, crate::fs_scope::Access::Read)?;
        // guard_write 内部已涵盖 fs_scope::assert_path(Write) + assert_safe_fs_path + write_authority。
        guard_write(dest, &destination, WriteMode::Atomic)?;
        if dest.file_name().is_none() {
            return Err(format!(
                "Copy destination has no file name: '{destination}'"
            ));
        }

        // 先校验源可打开且非目录，避免源缺失时误建空父目录。
        let mut input =
            fs::File::open(&source).ctx_quoted("Failed to read copy source", &source)?;
        if matches!(input.metadata(), Ok(m) if m.is_dir()) {
            return Err(format!("Copy source '{}' is a directory", source));
        }

        if exclusive {
            match fs::symlink_metadata(dest) {
                Ok(m) if m.file_type().is_file() => return Ok(()),
                Ok(_) => return Err("Exclusive copy destination is not a regular file".into()),
                Err(e) if e.kind() == ErrorKind::NotFound => {}
                Err(e) => {
                    return Err(format!(
                        "Failed to inspect copy destination '{}': {e}",
                        dest.display()
                    ))
                }
            }
            if let Some(parent) = dest.parent().filter(|p| !p.as_os_str().is_empty()) {
                fs::create_dir_all(parent).ctx("Failed to create parent dirs")?;
            }
            let mut staged = StagedBytes::prepare_from_reader(dest, &mut input, None)?;
            drop(input);
            file_sync::mark_app_write_path(dest);
            commit_exclusive_staged(&mut staged, dest, |from, to| fs::hard_link(from, to))?;
        } else {
            if let Some(parent) = dest.parent().filter(|p| !p.as_os_str().is_empty()) {
                fs::create_dir_all(parent).ctx("Failed to create parent dirs")?;
            }
            let mut staged = StagedBytes::prepare_from_reader(dest, &mut input, None)?;
            drop(input);
            staged.commit(dest, |from, to| fs::rename(from, to))?;
            crate::agent_gate::invalidate_rollback_ticket(&physical_rollback_key(dest));
        }
        Ok(())
    })
}

fn commit_exclusive_staged(
    staged: &mut StagedBytes,
    dest: &Path,
    mut link_fn: impl FnMut(&Path, &Path) -> std::io::Result<()>,
) -> Result<(), String> {
    commit_exclusive_staged_dyn(staged, dest, &mut link_fn)
}

fn commit_exclusive_staged_dyn(
    staged: &mut StagedBytes,
    dest: &Path,
    link_fn: &mut dyn FnMut(&Path, &Path) -> std::io::Result<()>,
) -> Result<(), String> {
    match link_fn(&staged.path, dest) {
        Ok(()) => {
            // hard_link 成功后 Drop 会自动清理 staged.path，dest 保留完整数据。
            file_sync::mark_app_write_path(dest);
            crate::agent_gate::invalidate_rollback_ticket(&physical_rollback_key(dest));
            Ok(())
        }
        Err(e) if e.kind() == ErrorKind::AlreadyExists => {
            if !matches!(fs::symlink_metadata(dest), Ok(m) if m.file_type().is_file()) {
                return Err("Exclusive copy destination is not a regular file".into());
            }
            Ok(())
        }
        Err(e) if is_hard_link_unsupported_error(&e) => {
            // 不支持硬链接的文件系统回退：持 FILE_MUTATION_LOCK 二次检查 NotFound 后提交。
            match fs::symlink_metadata(dest) {
                Ok(m) if m.file_type().is_file() => Ok(()),
                Ok(_) => Err("Exclusive copy destination is not a regular file".into()),
                Err(meta_err) if meta_err.kind() == ErrorKind::NotFound => {
                    staged.commit(dest, |from, to| fs::rename(from, to))?;
                    crate::agent_gate::invalidate_rollback_ticket(&physical_rollback_key(dest));
                    Ok(())
                }
                Err(meta_err) => Err(format!(
                    "Failed to inspect copy destination '{}': {meta_err}",
                    dest.display()
                )),
            }
        }
        Err(e) => Err(format!(
            "Failed to create exclusive copy '{}': {e}",
            dest.display()
        )),
    }
}

/// 解析目标路径的最深现存祖先（不跟随现存路径自身符号链接），再拼接缺失后缀，用于自包含环路检测。
fn resolve_copy_dest_path(dest: &Path) -> Result<PathBuf, String> {
    let mut existing = dest;
    let mut missing = Vec::new();
    loop {
        match fs::symlink_metadata(existing) {
            Ok(meta) => {
                if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta) {
                    return Err(format!(
                        "Copy destination contains symlink or reparse point: '{}'",
                        existing.display()
                    ));
                }
                break;
            }
            Err(e) if e.kind() == ErrorKind::NotFound => {
                let (Some(name), Some(parent)) = (existing.file_name(), existing.parent()) else {
                    return Err(format!(
                        "Failed to resolve copy destination '{}': {e}",
                        dest.display()
                    ));
                };
                missing.push(name.to_os_string());
                existing = parent;
            }
            Err(e) => {
                return Err(format!(
                    "Failed to inspect copy destination '{}': {e}",
                    existing.display()
                ));
            }
        }
    }
    let mut resolved = fs::canonicalize(existing)
        .ctx_quoted_path("Failed to canonicalize copy destination ancestor", existing)?;
    for part in missing.into_iter().rev() {
        resolved.push(part);
    }
    Ok(resolved)
}

/// Core logic for `copy_directory`, callable from both Tauri commands and Axum handlers.
/// Recursively copy a directory, preserving structure.
/// Returns list of copied file paths (destination paths).
pub fn do_copy_directory(source: &str, destination: &str) -> Result<Vec<String>, String> {
    run_guarded("copy_directory", || {
        let source = resolve_project_storage_path(source)?;
        let destination = resolve_project_storage_path(destination)?;
        let src = Path::new(&source);
        let dest = Path::new(&destination);
        guard_fs_path(src, crate::fs_scope::Access::Read)?;
        // 顶层目标目录统一经 guard_write 校验（含 fs_scope Write + assert_safe_fs_path + write_authority）。
        guard_write(dest, &destination, WriteMode::Atomic)?;

        let src_meta = fs::symlink_metadata(src).ctx_quoted("Failed to inspect source", &source)?;
        if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&src_meta) {
            return Err(format!(
                "Source '{}' is a symlink or reparse point and cannot be copied recursively",
                source
            ));
        }
        if !src_meta.is_dir() {
            return Err(format!("'{}' is not a directory", source));
        }

        let src_canon = fs::canonicalize(src).ctx_quoted("Failed to resolve source", &source)?;
        let dest_resolved = resolve_copy_dest_path(dest)?;
        if dest_resolved.starts_with(&src_canon) {
            return Err(format!(
                "Cannot copy directory '{}' into itself or a subdirectory '{}'",
                source, destination
            ));
        }

        file_sync::mark_app_write_path(dest);
        let mut copied_files = Vec::new();
        copy_recursive_with_limit(src, dest, &mut copied_files, 0, MAX_COPY_DIR_FILES)?;
        Ok(copied_files)
    })
}

fn copy_recursive_with_limit(
    src: &Path,
    dest: &Path,
    files: &mut Vec<String>,
    depth: usize,
    max_files: usize,
) -> Result<(), String> {
    if depth > MAX_COPY_DIR_DEPTH {
        return Err(format!(
            "Copy directory exceeded maximum depth ({MAX_COPY_DIR_DEPTH})"
        ));
    }
    {
        let _dir_mutation = lock_file_mutation_path(dest)?;
        let _ = check_target_not_symlink_or_reparse(src, "copy from")?;
        let _ = check_target_not_symlink_or_reparse(dest, "copy into")?;
        // 安全不变量（STD-003）：创建子目录前校验写作用域、符号链接与写权威（depth==0 已在外层校验）。
        if depth > 0 {
            guard_write(
                dest,
                &virtualize_project_storage_path(dest),
                WriteMode::Atomic,
            )?;
        }
        fs::create_dir_all(dest).ctx_quoted_path("Failed to create dir", dest)?;
    }

    let entries = fs::read_dir(src).ctx_quoted_path("Failed to read dir", src)?;

    for entry in entries {
        let entry = entry.ctx("Dir entry error")?;
        let path = entry.path();
        let name = entry.file_name();
        let dest_path = dest.join(&name);

        if name.to_string_lossy().starts_with('.') {
            continue;
        }

        let ft = entry
            .file_type()
            .ctx_quoted_path("Failed to inspect entry", &path)?;
        // Rust 标准库在 Windows 上按 IsReparseTagNameSurrogate 实现 is_symlink()，涵盖 symlink 与 Junction。
        if ft.is_symlink() {
            continue;
        }

        if ft.is_dir() {
            let _ = check_target_not_symlink_or_reparse(&dest_path, "copy directory into")?;
            copy_recursive_with_limit(&path, &dest_path, files, depth + 1, max_files)?;
        } else if ft.is_file() {
            if files.len() >= max_files {
                return Err(format!(
                    "Copy directory exceeded maximum file count ({max_files})"
                ));
            }
            let _ = check_target_not_symlink_or_reparse(&dest_path, "overwrite")?;
            // 安全不变量（STD-003）：每个目标文件落盘前必须通过 guard_write，并经 StagedBytes + rename 原子替换。
            let virtual_dest = virtualize_project_storage_path(&dest_path);
            guard_write(&dest_path, &virtual_dest, WriteMode::Atomic)?;
            // 在写锁外读取源文件并写入暂存文件，仅在目标提交临界区持有单路径分片锁。
            let mut input = fs::File::open(&path).ctx_quoted_path("Failed to read", &path)?;
            let mut staged = StagedBytes::prepare_from_reader(&dest_path, &mut input, None)?;
            drop(input);
            {
                let _file_mutation = lock_file_mutation_path(&dest_path)?;
                let _ = check_target_not_symlink_or_reparse(&dest_path, "overwrite")?;
                staged.commit(&dest_path, |from, to| fs::rename(from, to))?;
                crate::agent_gate::invalidate_rollback_ticket(&physical_rollback_key(&dest_path));
            }
            files.push(virtual_dest);
        }
    }
    Ok(())
}

/// 使用 `symlink_metadata` 检查路径自身是否为符号链接或重解析点（先剥离尾部遍历后缀，不跟随链接）。
pub(super) fn check_target_not_symlink_or_reparse(
    path: &Path,
    action: &str,
) -> Result<Option<fs::Metadata>, String> {
    let normalized = crate::agent_gate_policy::strip_trailing_entry_traversal(path);
    match fs::symlink_metadata(&normalized) {
        Ok(meta) => {
            if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta) {
                return Err(format!(
                    "Refusing to {action} symlink or reparse point '{}'",
                    path.display()
                ));
            }
            Ok(Some(meta))
        }
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(None),
        Err(err) => Err(format!("Failed to inspect '{}': {}", path.display(), err)),
    }
}

enum DeleteLockGuard {
    Path { _guard: PathMutationGuard },
    Global { _guard: FileMutationGuard },
}

struct DeleteRetryOps<'a> {
    peek_is_dir: &'a mut dyn FnMut(&Path) -> bool,
    remove_file: &'a mut dyn FnMut(&Path) -> std::io::Result<()>,
    remove_dir_all: &'a mut dyn FnMut(&Path) -> std::io::Result<()>,
    is_transient: &'a mut dyn FnMut(&std::io::Error) -> bool,
    sleep: &'a mut dyn FnMut(Duration),
}

pub(super) fn delete_path_locked_with_retries(p: &Path, path_label: &str) -> Result<(), String> {
    let mut peek_is_dir = |path: &Path| matches!(fs::symlink_metadata(path), Ok(m) if m.is_dir());
    let mut remove_file = |path: &Path| fs::remove_file(path);
    let mut remove_dir_all = |path: &Path| fs::remove_dir_all(path);
    let mut is_transient = is_windows_transient_delete_error;
    let mut sleep = thread::sleep;
    let mut ops = DeleteRetryOps {
        peek_is_dir: &mut peek_is_dir,
        remove_file: &mut remove_file,
        remove_dir_all: &mut remove_dir_all,
        is_transient: &mut is_transient,
        sleep: &mut sleep,
    };
    delete_path_locked_with_ops(p, path_label, &mut ops)
}

fn delete_path_locked_with_ops(
    p: &Path,
    path_label: &str,
    ops: &mut DeleteRetryOps<'_>,
) -> Result<(), String> {
    let mut check_target = |path: &Path, action: &str| {
        check_target_not_symlink_or_reparse(path, action).map(|opt| opt.map(|meta| meta.is_dir()))
    };
    delete_path_locked_with_ops_and_check(p, path_label, ops, &mut check_target)
}

type DeleteTargetChecker<'a> = &'a mut dyn FnMut(&Path, &str) -> Result<Option<bool>, String>;

fn delete_path_locked_with_ops_and_check(
    p: &Path,
    path_label: &str,
    ops: &mut DeleteRetryOps<'_>,
    check_target: DeleteTargetChecker<'_>,
) -> Result<(), String> {
    let mut attempt = 0usize;
    loop {
        let peek_is_dir = (ops.peek_is_dir)(p);
        let mut mutation_guard = if peek_is_dir {
            DeleteLockGuard::Global {
                _guard: lock_file_mutations()?,
            }
        } else {
            DeleteLockGuard::Path {
                _guard: lock_file_mutation_path(p)?,
            }
        };
        guard_fs_path(p, crate::fs_scope::Access::Write)?;
        file_sync::mark_app_write_path(p);
        let mut is_dir = match check_target(p, "delete")? {
            Some(dir) => dir,
            None => {
                if attempt > 0 {
                    file_sync::mark_app_write_path(p);
                    crate::agent_gate::invalidate_rollback_ticket(&physical_rollback_key(p));
                    return Ok(());
                }
                return Err(format!(
                    "Failed to delete file '{}': {}",
                    path_label,
                    std::io::Error::from(ErrorKind::NotFound)
                ));
            }
        };
        // 若探测到目标实际为目录但当前持有单路径锁，先释放路径锁再升级为全局屏障锁（避免死锁且保护子树删除）。
        if is_dir && matches!(mutation_guard, DeleteLockGuard::Path { .. }) {
            drop(mutation_guard);
            mutation_guard = DeleteLockGuard::Global {
                _guard: lock_file_mutations()?,
            };
            guard_fs_path(p, crate::fs_scope::Access::Write)?;
            file_sync::mark_app_write_path(p);
            is_dir = match check_target(p, "delete")? {
                Some(dir) => dir,
                None => {
                    file_sync::mark_app_write_path(p);
                    crate::agent_gate::invalidate_rollback_ticket(&physical_rollback_key(p));
                    return Ok(());
                }
            };
        }
        let result = if is_dir {
            (ops.remove_dir_all)(p)
        } else {
            (ops.remove_file)(p)
        };
        match result {
            Ok(()) => {
                file_sync::mark_app_write_path(p);
                crate::agent_gate::invalidate_rollback_ticket(&physical_rollback_key(p));
                return Ok(());
            }
            Err(err) if attempt > 0 && err.kind() == ErrorKind::NotFound => {
                file_sync::mark_app_write_path(p);
                crate::agent_gate::invalidate_rollback_ticket(&physical_rollback_key(p));
                return Ok(());
            }
            Err(err) if attempt < 3 && (ops.is_transient)(&err) => {
                drop(mutation_guard);
                (ops.sleep)(Duration::from_millis(250 * (1_u64 << attempt)));
                attempt += 1;
            }
            Err(err) => {
                let kind = if is_dir { "directory" } else { "file" };
                return Err(format!("Failed to delete {kind} '{}': {}", path_label, err));
            }
        }
    }
}

/// Core logic for `delete_file`, callable from both Tauri commands and Axum handlers.
pub fn do_delete_file(path: &str) -> Result<(), String> {
    run_guarded("delete_file", || {
        let p = resolve_and_guard_fs_path(path, crate::fs_scope::Access::Write)?;
        let path = p.to_string_lossy();
        let gate = crate::agent_gate::gate_authorize(
            "deleteFile",
            &path,
            crate::agent_gate::GateActor::Agent,
        );
        if !gate.may_proceed() {
            return Err(crate::agent_gate::gate_error(&gate));
        }
        delete_path_locked_with_retries(&p, &path)
    })
}

/// Core logic for governed lossless archive-and-remove of a derived entity wiki page (Issues #73 / #74).
///
/// Always archives the exact source bytes atomically to `archive_path` under
/// `.novel/archived-entity-aliases/` or `.novel/archived-superseded-entities/` and
/// records a synchronous `governedEntityArchive` audit entry before removing `source_path`.
pub fn do_archive_and_remove_entity_page(
    source_path: &str,
    archive_path: &str,
    reason: &str,
) -> Result<(), String> {
    run_guarded("archive_and_remove_entity_page", || {
        let source_p = resolve_and_guard_fs_path(source_path, crate::fs_scope::Access::Write)?;
        let archive_p = resolve_and_guard_fs_path(archive_path, crate::fs_scope::Access::Write)?;
        let source_str = source_p.to_string_lossy().to_string();
        let archive_str = archive_p.to_string_lossy().to_string();

        let gate = crate::agent_gate::gate_authorize_governed_entity_archive(
            &source_str,
            &archive_str,
            reason,
        );
        if !gate.may_proceed() {
            return Err(crate::agent_gate::gate_error(&gate));
        }

        let archived = {
            let _mutation = lock_file_mutations()?;
            guard_fs_path(&source_p, crate::fs_scope::Access::Write)?;
            guard_fs_path(&archive_p, crate::fs_scope::Access::Write)?;
            let meta = match fs::symlink_metadata(&source_p) {
                Ok(m) => m,
                Err(err) if err.kind() == ErrorKind::NotFound => return Ok(()),
                Err(err) => {
                    return Err(format!(
                        "Failed to inspect entity page '{}': {err}",
                        source_str
                    ))
                }
            };
            check_target_not_symlink_or_reparse(&source_p, "entity archive source")?;
            if !meta.is_file() {
                return Err(format!(
                    "Governed entity archive target '{}' is not a regular file",
                    source_str
                ));
            }
            let bytes = fs::read(&source_p).ctx_quoted(
                "Failed to read entity page for governed archive",
                &source_str,
            )?;
            if let Some(parent) = archive_p.parent() {
                fs::create_dir_all(parent)
                    .ctx_quoted("Failed to create archive directory", &archive_str)?;
            }
            if archive_p.exists() {
                check_target_not_symlink_or_reparse(&archive_p, "entity archive destination")?;
            }
            super::fs::write_atomic_physical_bytes(&archive_p, &bytes)?;
            let arc_meta = fs::metadata(&archive_p)
                .ctx_quoted("Failed to verify archived entity page", &archive_str)?;
            if arc_meta.len() != bytes.len() as u64 {
                return Err(format!(
                    "Archived entity page '{}' size mismatch (expected {}, got {})",
                    archive_str,
                    bytes.len(),
                    arc_meta.len()
                ));
            }
            true
        };

        if archived {
            if let Err(err) = delete_path_locked_with_retries(&source_p, &source_str) {
                if source_p.exists() {
                    return Err(err);
                }
            }
        }
        Ok(())
    })
}

/// Core logic for guarded rollback deletion (`delete_file` with `expected_content`).
pub fn do_delete_file_if_unchanged(path: &str, expected: &str) -> Result<(), String> {
    run_guarded("delete_file_if_unchanged", || {
        let path = resolve_project_storage_path(path)?;
        let p = Path::new(&path);
        let _mutation = lock_file_mutation_path(p)?;
        guard_fs_path(p, crate::fs_scope::Access::Write)?;
        let key = physical_rollback_key(p);
        let digest = sha256_bytes(expected.as_bytes());
        let gate = crate::agent_gate::gate_authorize_rollback_delete(&path, &key, &digest);
        if !gate.may_proceed() {
            return Err(crate::agent_gate::gate_error(&gate));
        }
        remove_regular_file_if_unchanged(p, expected.as_bytes())
    })
}

#[cfg(windows)]
pub(crate) fn remove_regular_file_if_unchanged(path: &Path, expected: &[u8]) -> Result<(), String> {
    // Deny write/delete sharing so the comparison and disposition belong to the same file handle.
    let mut file = match fs::OpenOptions::new()
        .access_mode(GENERIC_READ.0 | DELETE.0)
        .share_mode(0)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT.0)
        .open(path)
    {
        Ok(file) => file,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(()),
        Err(error) => {
            return Err(format!(
                "Could not open rollback target '{}': {error}",
                path.display()
            ))
        }
    };
    let meta = file
        .metadata()
        .ctx_quoted_path("Could not inspect rollback target", path)?;
    if !meta.is_file() {
        return Err(format!(
            "Rollback target '{}' is not a regular file",
            path.display()
        ));
    }
    if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0 != 0 {
        let mut tag_info = FILE_ATTRIBUTE_TAG_INFO::default();
        // SAFETY: `file` is a valid open Windows handle and `tag_info` provides an aligned,
        // writable buffer of exact `FILE_ATTRIBUTE_TAG_INFO` byte size.
        let query = unsafe {
            GetFileInformationByHandleEx(
                HANDLE(file.as_raw_handle()),
                FileAttributeTagInfo,
                (&mut tag_info as *mut FILE_ATTRIBUTE_TAG_INFO).cast(),
                std::mem::size_of::<FILE_ATTRIBUTE_TAG_INFO>() as u32,
            )
        };
        const IS_REPARSE_TAG_NAME_SURROGATE: u32 = 0x2000_0000;
        let is_forbidden_reparse = match query {
            Ok(()) => {
                (tag_info.ReparseTag & IS_REPARSE_TAG_NAME_SURROGATE) != 0
                    || matches!(
                        tag_info.ReparseTag,
                        IO_REPARSE_TAG_SYMLINK | IO_REPARSE_TAG_MOUNT_POINT
                    )
            }
            Err(_) => true, // fail-closed：无法识别重解析标签时拒绝
        };
        if is_forbidden_reparse {
            return Err(format!(
                "Rollback target '{}' is not a regular file",
                path.display()
            ));
        }
    }
    let mut current = Vec::new();
    use std::io::Read;
    (&mut file)
        .take(expected.len() as u64 + 1)
        .read_to_end(&mut current)
        .ctx_quoted_path("Could not read rollback target", path)?;
    if current != expected {
        return Err("target changed after commit; left untouched".into());
    }
    let disposition = FILE_DISPOSITION_INFO { DeleteFile: true };
    file_sync::mark_app_write_path(path);
    // SAFETY: `file` is a live open handle and `disposition` stays pinned and valid
    // on the stack for the duration of the synchronous `SetFileInformationByHandle` call.
    unsafe {
        SetFileInformationByHandle(
            HANDLE(file.as_raw_handle()),
            FileDispositionInfo,
            (&disposition as *const FILE_DISPOSITION_INFO).cast(),
            std::mem::size_of::<FILE_DISPOSITION_INFO>() as u32,
        )
    }
    .ctx_quoted_path("Could not remove rollback target", path)?;
    drop(file);
    verify_rollback_target_removed(path)
}

#[cfg(not(windows))]
pub(crate) fn remove_regular_file_if_unchanged(path: &Path, expected: &[u8]) -> Result<(), String> {
    // Best-effort legacy scope: cross-process handle semantics are Windows-only.
    match fs::symlink_metadata(path) {
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(()),
        Ok(m) if m.is_file() => {}
        Ok(_) => return Err("Rollback target is not a regular file".into()),
        Err(e) => return Err(e.to_string()),
    }
    if read_raw_optional(path)?.as_deref() != Some(expected) {
        return Err("target changed after commit; left untouched".into());
    }
    file_sync::mark_app_write_path(path);
    fs::remove_file(path).ctx_str()?;
    verify_rollback_target_removed(path)
}

#[cfg(windows)]
fn verify_rollback_target_removed(path: &Path) -> Result<(), String> {
    const BACKOFF_MS: [u64; 5] = [0, 10, 20, 40, 80];

    for (idx, &delay_ms) in BACKOFF_MS.iter().enumerate() {
        if delay_ms > 0 {
            thread::sleep(Duration::from_millis(delay_ms));
        }
        match fs::symlink_metadata(path) {
            Err(error) if error.kind() == ErrorKind::NotFound => {
                file_sync::mark_app_write_path(path);
                return Ok(());
            }
            Ok(_) if idx + 1 < BACKOFF_MS.len() => continue,
            Err(error)
                if idx + 1 < BACKOFF_MS.len() && is_windows_transient_delete_error(&error) =>
            {
                continue;
            }
            Ok(_) => {
                return Err(format!(
                    "Rollback target '{}' still exists after guarded removal",
                    path.display()
                ));
            }
            Err(error) => {
                return Err(format!(
                    "Could not verify removal of '{}': {error}",
                    path.display()
                ));
            }
        }
    }
    Err(format!(
        "Rollback target '{}' still exists after guarded removal",
        path.display()
    ))
}

#[cfg(not(windows))]
fn verify_rollback_target_removed(path: &Path) -> Result<(), String> {
    match fs::symlink_metadata(path) {
        Err(error) if error.kind() == ErrorKind::NotFound => {
            file_sync::mark_app_write_path(path);
            Ok(())
        }
        Ok(_) => Err(format!(
            "Rollback target '{}' still exists after guarded removal",
            path.display()
        )),
        Err(error) => Err(format!(
            "Could not verify removal of '{}': {error}",
            path.display()
        )),
    }
}

pub(super) fn is_windows_transient_delete_error(err: &std::io::Error) -> bool {
    #[cfg(windows)]
    {
        matches!(err.raw_os_error(), Some(32 | 33))
            || err.kind() == std::io::ErrorKind::PermissionDenied
    }
    #[cfg(not(windows))]
    {
        let _ = err;
        false
    }
}

#[cfg(test)]
#[path = "fs_transfer_tests.rs"]
mod fs_transfer_coverage_tests;

#[cfg(test)]
#[path = "fs_transfer_w3c2_tests.rs"]
mod w3c2_tests;

#[cfg(test)]
#[path = "fs_transfer_w3c3_tests.rs"]
mod w3c3_tests;

#[cfg(test)]
#[path = "fs_transfer_w3c5_tests.rs"]
mod w3c5_tests;
