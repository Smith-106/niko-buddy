// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

//! 全局备份 zip 打包、安全解压与符号链接/路径遍历守卫——自 `commands/backup.rs` 拆分。

use std::collections::BTreeMap;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

use walkdir::WalkDir;
use zip::{write::ZipWriter, CompressionMethod};

use crate::err_ctx::{DynWriteSeek, ResultCtxExt};

use super::backup::MAX_BACKUP_ENTRIES;
use super::backup_stage::prepare_project_staging_from_zip;

/// 备份归档遍历深度上限（防目录环路）。
const MAX_BACKUP_WALK_DEPTH: usize = 64;

pub(crate) const MAX_SANITIZED_PROJECT_JSON_BYTES: u64 = 4 * 1024 * 1024;

/// Recursively add every file under `base_dir` to the zip archive under
/// `zip_prefix`. Large files are streamed with bounded entry/total limits. Never follows symlinks or Windows reparse points.
#[allow(clippy::too_many_arguments)]
pub(super) fn add_dir_to_zip_with_hashes(
    zip: &mut ZipWriter<DynWriteSeek<'_>>,
    base_dir: &Path,
    zip_prefix: &str,
    file_count: &mut usize,
    total_bytes: &mut u64,
    warnings: &mut Vec<String>,
    cancel: &AtomicBool,
    entry_hashes: &mut BTreeMap<String, String>,
) -> Result<(), String> {
    if crate::agent_gate_policy::is_symlink_or_reparse_point(base_dir) {
        warnings.push(format!("跳过符号链接目录: {}", base_dir.display()));
        return Ok(());
    }
    let opts =
        zip::write::SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);

    let walker = WalkDir::new(base_dir)
        .follow_links(false)
        .max_depth(MAX_BACKUP_WALK_DEPTH)
        .into_iter()
        .filter_entry(|e| {
            e.depth() == 0
                || (!e.path_is_symlink()
                    && !crate::agent_gate_policy::is_symlink_or_reparse_point(e.path()))
        });

    for walk_entry in walker {
        if cancel.load(Ordering::SeqCst) {
            return Err("备份已取消".into());
        }
        let entry = match walk_entry {
            Ok(e) => e,
            Err(e) => {
                if e.depth() == 0
                    && e.io_error()
                        .is_some_and(|io| io.kind() == std::io::ErrorKind::NotFound)
                {
                    warnings.push(format!("备份遍历跳过: {}", e));
                    continue;
                }
                return Err(format!("备份遍历失败: {}", e));
            }
        };

        let path = entry.path();
        if path == base_dir {
            continue;
        }

        let relative = path.strip_prefix(base_dir).ctx("路径剥离失败")?;
        let zip_name = format!(
            "{}/{}",
            zip_prefix,
            relative.to_string_lossy().replace('\\', "/")
        );

        if entry.file_type().is_dir() {
            zip.add_directory(&zip_name, opts)
                .ctx("创建 zip 目录失败")?;
        } else if entry.file_type().is_file() {
            if cancel.load(Ordering::SeqCst) {
                return Err("备份已取消".into());
            }
            if *file_count >= MAX_BACKUP_ENTRIES {
                return Err(format!(
                    "安全拦截：备份导出文件数超过安全上限 {}",
                    MAX_BACKUP_ENTRIES
                ));
            }
            if should_sanitize_project_config_json(&zip_name)
                || should_sanitize_project_jsonl(&zip_name)
            {
                super::backup_sanitize::write_sanitized_project_entry_to_zip(
                    zip,
                    opts,
                    path,
                    &zip_name,
                    should_sanitize_project_jsonl(&zip_name),
                    total_bytes,
                    entry_hashes,
                )?;
            } else {
                super::backup_stage::stream_file_to_zip_bounded(
                    zip,
                    opts,
                    path,
                    &zip_name,
                    total_bytes,
                    entry_hashes,
                )?;
            }
            *file_count += 1;
        }
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub(super) fn pack_project_dir_to_zip(
    zip: &mut ZipWriter<DynWriteSeek<'_>>,
    dir_path: &Path,
    sub_prefix: &str,
    file_count: &mut usize,
    total_bytes: &mut u64,
    warnings: &mut Vec<String>,
    cancel: &AtomicBool,
    entry_hashes: &mut BTreeMap<String, String>,
    err_label: &str,
) -> Result<(), String> {
    add_dir_to_zip_with_hashes(
        zip,
        dir_path,
        sub_prefix,
        file_count,
        total_bytes,
        warnings,
        cancel,
        entry_hashes,
    )
    .map_err(|e| {
        if cancel.load(Ordering::SeqCst) {
            "备份已取消".to_string()
        } else {
            format!("{err_label}: {e}")
        }
    })
}

pub(super) fn is_real_dir_rejecting_symlink(
    path: &Path,
    warnings: &mut Vec<String>,
) -> Result<bool, String> {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta) {
                warnings.push(format!("跳过符号链接目录: {}", path.display()));
                Ok(false)
            } else {
                Ok(meta.is_dir())
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(format!("检查目录元数据失败 ({}): {e}", path.display())),
    }
}

pub(super) fn is_real_file_rejecting_symlink(path: &Path) -> Result<bool, String> {
    match fs::symlink_metadata(path) {
        Ok(meta) => Ok(
            !crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta)
                && meta.is_file(),
        ),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(format!("检查文件元数据失败 ({}): {e}", path.display())),
    }
}

pub(crate) fn should_sanitize_project_config_json(zip_name: &str) -> bool {
    let lower = zip_name.to_ascii_lowercase();
    lower.ends_with(".json") && (lower.contains("/.niko-buddy/") || lower.contains("/.novel/"))
}

pub(crate) fn should_sanitize_project_jsonl(zip_name: &str) -> bool {
    let lower = zip_name.to_ascii_lowercase();
    lower.ends_with(".jsonl") && (lower.contains("/.niko-buddy/") || lower.contains("/.novel/"))
}

/// Read a single named file from a zip archive into memory.
pub(crate) fn extract_file_from_zip(
    archive: &mut zip::ZipArchive<fs::File>,
    name: &str,
    max_bytes: u64,
) -> Result<Option<Vec<u8>>, String> {
    match archive.by_name(name) {
        Ok(file) => {
            let mut buf = Vec::new();
            std::io::Read::take(file, max_bytes.saturating_add(1))
                .read_to_end(&mut buf)
                .ctx_sep_fmt(format_args!("读取 zip 内文件 {} 失败", name), ": ")?;
            if (buf.len() as u64) > max_bytes {
                return Err(format!(
                    "安全拦截：zip 内文件 \"{}\" 解压超过大小上限 {} 字节",
                    name, max_bytes
                ));
            }
            Ok(Some(buf))
        }
        Err(zip::result::ZipError::FileNotFound) => Ok(None),
        Err(e) => Err(format!("访问 zip 内文件 {} 失败: {e}", name)),
    }
}

/// 校验 `path` 自身及所有已存在祖先链不含符号链接或 Windows 名称代理重解析点。
pub(crate) fn assert_path_chain_has_no_symlink(path: &Path, label: &str) -> Result<(), String> {
    let mut current = Some(path);
    while let Some(candidate) = current {
        if candidate.as_os_str().is_empty() {
            break;
        }
        #[cfg(target_os = "macos")]
        if candidate == Path::new("/var")
            || candidate == Path::new("/tmp")
            || candidate == Path::new("/etc")
        {
            current = candidate.parent();
            continue;
        }
        match fs::symlink_metadata(candidate) {
            Ok(meta) => {
                if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta) {
                    return Err(format!(
                        "安全拦截：{label}路径包含符号链接或重解析点 {}",
                        candidate.display()
                    ));
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => {
                return Err(format!("无法检查{label}路径 {}: {e}", candidate.display()));
            }
        }
        current = candidate.parent();
    }
    Ok(())
}

/// 对单个 zip 条目执行路径遍历、`.git` 敏感段、符号链接与 fs_scope 写权限预校验（不触碰磁盘）。
pub(crate) fn resolve_safe_zip_dest(
    canonical_target: &Path,
    name: &str,
    zip_prefix: &str,
) -> Result<Option<(PathBuf, bool)>, String> {
    let raw_relative = &name[zip_prefix.len()..];
    if raw_relative.is_empty() {
        return Ok(None);
    }
    // 拒绝前导斜杠、反斜杠、冒号（盘符 / NTFS ADS）、NUL 与控制字符，彻底禁止任何 `..` 静默回退。
    if raw_relative.starts_with('/')
        || raw_relative.contains('\\')
        || raw_relative.contains(':')
        || raw_relative.chars().any(|c| c == '\0' || c.is_control())
    {
        return Err(format!(
            "安全拦截：zip 条目 \"{}\" 包含非法路径字符或根路径前缀",
            name
        ));
    }
    let is_dir_entry = raw_relative.ends_with('/');
    if raw_relative.ends_with("//") {
        return Err(format!("安全拦截：zip 条目 \"{}\" 包含非法空路径段", name));
    }
    let trimmed_rel = raw_relative.trim_end_matches('/');
    if trimmed_rel.is_empty() {
        return Ok(None);
    }

    let mut safe_dest = canonical_target.to_path_buf();
    for seg in trimmed_rel.split('/') {
        crate::agent_gate_policy::validate_safe_single_segment(seg, "zip entry segment")
            .map_err(|e| format!("安全拦截：zip 条目 \"{}\" 路径段非法 ({e})", name))?;
        if seg
            .trim_end_matches(['.', ' '])
            .eq_ignore_ascii_case(".git")
        {
            return Err(format!(
                "安全拦截：zip 条目 \"{}\" 禁止写入 .git 目录 ({seg})",
                name
            ));
        }
        safe_dest.push(seg);
    }

    if !safe_dest.starts_with(canonical_target) {
        return Err(format!(
            "安全拦截：zip 条目 \"{}\" 试图写入目标目录之外的位置 {}",
            name,
            safe_dest.display()
        ));
    }

    crate::agent_gate_policy::assert_no_symlink_in_ancestors(canonical_target, &safe_dest)
        .map_err(|e| format!("安全拦截：目标路径包含符号链接或重解析点 ({e})"))?;
    crate::fs_scope::assert_path(&safe_dest, crate::fs_scope::Access::Write)?;

    Ok(Some((safe_dest, is_dir_entry)))
}

pub(crate) fn extract_dir_from_zip_with_integrity(
    archive: &mut zip::ZipArchive<fs::File>,
    zip_prefix: &str,
    target_dir: &Path,
    expected_hashes: Option<&BTreeMap<String, String>>,
) -> Result<usize, String> {
    let Some(prepared) =
        prepare_project_staging_from_zip(archive, zip_prefix, target_dir, expected_hashes)?
    else {
        return Ok(0);
    };

    // 阶段 2：暂存校验通过后再事务提交到现役目录，任一落盘异常自动回滚已覆写原件。
    match super::backup_stage::commit_staged_entries_with_rollback(
        &prepared.canonical_target,
        &prepared.staging_backup_root,
        &prepared.staged,
    ) {
        Ok(written) => {
            let _ = fs::remove_dir_all(&prepared.staging_root);
            Ok(written)
        }
        Err((err_msg, preserved_backups)) => {
            let _ = fs::remove_dir_all(prepared.staging_root.join("files"));
            if preserved_backups.is_empty() {
                let _ = fs::remove_dir_all(&prepared.staging_root);
                Err(err_msg)
            } else {
                Err(format!(
                    "{err_msg}（部分回滚备份保留于 {}）",
                    prepared.staging_backup_root.display()
                ))
            }
        }
    }
}
