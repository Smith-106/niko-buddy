// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! 文件系统作用域路径规范化与全祖先链零符号链接闭环校验。
//!
//! 职责：
//! - 拒绝空路径、控制字节、相对路径、`..` 与 Win32 扩展设备前缀；
//! - 在 `canonicalize` 前后逐级校验完整祖先链，拦截中间目录符号链接与 Windows Junction；
//! - 保留 macOS OS 规范系统根符号链接（`/tmp`、`/var`、`/etc`）豁免。

use std::ffi::OsString;
use std::io::ErrorKind;
#[cfg(windows)]
use std::path::Prefix;
use std::path::{Component, Path, PathBuf};

use crate::agent_gate_policy::{
    is_os_canonical_system_symlink, metadata_is_symlink_or_reparse_point,
    strip_trailing_entry_traversal,
};
use crate::mcp_server::trusted_workspaces::strip_verbatim_prefix;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum NormComponent {
    #[cfg(any(windows, test))]
    Prefix(String),
    Root,
    Normal(String),
}

pub(crate) fn validate_raw_path(path: &Path) -> Result<PathBuf, ()> {
    if path.as_os_str().is_empty() {
        return Err(());
    }
    let raw = path.to_string_lossy();
    if raw.trim().is_empty() || raw.chars().any(|c| c == '\0' || c.is_control()) {
        return Err(());
    }
    if raw.replace('\\', "/").split('/').any(|seg| seg == "..") {
        return Err(());
    }
    if path.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err(());
    }
    if !path.is_absolute() {
        return Err(());
    }
    let clean = strip_verbatim_prefix(path);
    if !clean.is_absolute()
        || clean
            .components()
            .any(|c| matches!(c, Component::ParentDir))
    {
        return Err(());
    }
    Ok(strip_trailing_entry_traversal(&clean))
}

pub(crate) fn normalize_components(path: &Path) -> Result<Vec<NormComponent>, ()> {
    let clean = strip_verbatim_prefix(path);
    let mut out = Vec::new();
    for comp in clean.components() {
        match comp {
            #[cfg(windows)]
            Component::Prefix(prefix) => {
                if matches!(prefix.kind(), Prefix::DeviceNS(_) | Prefix::Verbatim(_)) {
                    return Err(());
                }
                let raw_prefix = prefix.as_os_str().to_string_lossy().replace('\\', "/");
                out.push(NormComponent::Prefix(raw_prefix.to_lowercase()));
            }
            #[cfg(not(windows))]
            Component::Prefix(_) => {}
            Component::RootDir => out.push(NormComponent::Root),
            Component::CurDir => continue,
            Component::ParentDir => return Err(()),
            Component::Normal(seg) => {
                let text = seg.to_string_lossy();
                #[cfg(windows)]
                if text.contains(':') {
                    return Err(());
                }
                #[cfg(windows)]
                let normalized = text.to_lowercase();
                #[cfg(not(windows))]
                let normalized = text.into_owned();
                out.push(NormComponent::Normal(normalized));
            }
        }
    }
    Ok(out)
}

pub(crate) fn has_normal_component(comps: &[NormComponent]) -> bool {
    comps
        .iter()
        .any(|c| matches!(c, NormComponent::Normal(seg) if !seg.is_empty()))
}

pub(crate) fn is_components_prefix(root: &[NormComponent], candidate: &[NormComponent]) -> bool {
    !root.is_empty() && candidate.len() >= root.len() && candidate[..root.len()] == *root
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ResolvePathError {
    SymlinkOrReparse,
    Invalid,
}

/// 逐级检查路径所有已存在祖先组件，拒绝任何符号链接或 Windows 名称代理重解析点（含 Junction）。
///
/// - 跳过盘符前缀与根目录（Windows 卷根可能带有挂载重解析标记）；
/// - 豁免 macOS 系统规范根符号链接（`/tmp`、`/var`、`/etc`）；
/// - 对 `ErrorKind::NotFound` 之外的元数据错误一律 fail-closed 返回 `Err(ResolvePathError::Invalid)`。
fn verify_ancestor_chain_no_symlink(path: &Path) -> Result<(), ResolvePathError> {
    let mut cur = PathBuf::new();
    let mut ancestor_missing = false;
    let mut prev_was_non_dir = false;
    for comp in path.components() {
        match comp {
            #[cfg(windows)]
            Component::Prefix(p) => cur.push(p.as_os_str()),
            #[cfg(not(windows))]
            Component::Prefix(_) => {}
            Component::RootDir => cur.push(comp.as_os_str()),
            Component::CurDir => continue,
            Component::ParentDir => return Err(ResolvePathError::Invalid),
            Component::Normal(seg) => {
                cur.push(seg);
                if ancestor_missing {
                    continue;
                }
                match std::fs::symlink_metadata(&cur) {
                    Ok(meta) => {
                        if metadata_is_symlink_or_reparse_point(&meta)
                            && !is_os_canonical_system_symlink(&cur)
                        {
                            return Err(ResolvePathError::SymlinkOrReparse);
                        }
                        prev_was_non_dir = !metadata_is_symlink_or_reparse_point(&meta)
                            && !meta.file_type().is_dir();
                    }
                    Err(e)
                        if e.kind() == ErrorKind::NotFound
                            || (prev_was_non_dir && e.kind() == ErrorKind::NotADirectory) =>
                    {
                        ancestor_missing = true;
                    }
                    Err(_) => return Err(ResolvePathError::Invalid),
                }
            }
        }
    }
    Ok(())
}

/// 规范化路径并执行全祖先链零符号链接闭环校验：
/// - 若路径本身存在：检查其自身非符号链接，并在 `canonicalize` 前后两次校验完整祖先链；
/// - 否则沿祖先链向上回溯至最近已存在节点（拦截悬空符号链接与中间目录符号链接），
///   对最近已存在祖先在 `canonicalize` 前后校验完整祖先链，再回拼缺失后缀组件。
fn resolve_path_and_components_with(
    path: &Path,
    symlink_meta_fn: &dyn Fn(&Path) -> std::io::Result<std::fs::Metadata>,
    canon_fn: &dyn Fn(&Path) -> std::io::Result<PathBuf>,
) -> Result<(PathBuf, Vec<NormComponent>), ResolvePathError> {
    let stripped = validate_raw_path(path).map_err(|()| ResolvePathError::Invalid)?;
    match symlink_meta_fn(&stripped) {
        Ok(meta) => {
            if metadata_is_symlink_or_reparse_point(&meta)
                && !is_os_canonical_system_symlink(&stripped)
            {
                return Err(ResolvePathError::SymlinkOrReparse);
            }
            verify_ancestor_chain_no_symlink(&stripped)?;
            let canon = canon_fn(&stripped).map_err(|_| ResolvePathError::Invalid)?;
            let display = strip_trailing_entry_traversal(&strip_verbatim_prefix(&canon));
            verify_ancestor_chain_no_symlink(&display)?;
            let comps = normalize_components(&display).map_err(|()| ResolvePathError::Invalid)?;
            return Ok((display, comps));
        }
        Err(e) if e.kind() == ErrorKind::NotFound => {}
        Err(_) => return Err(ResolvePathError::Invalid),
    }

    let mut cursor = stripped.as_path();
    let mut missing_tail: Vec<OsString> = Vec::new();
    let mut resolved_base: Option<PathBuf> = None;

    loop {
        match symlink_meta_fn(cursor) {
            Ok(meta) => {
                if metadata_is_symlink_or_reparse_point(&meta)
                    && !is_os_canonical_system_symlink(cursor)
                {
                    return Err(ResolvePathError::SymlinkOrReparse);
                }
                // 先于 canonicalize 校验完整祖先链，阻断已授权域内中间符号链接逃逸。
                verify_ancestor_chain_no_symlink(cursor)?;
                let canon_anc = canon_fn(cursor).map_err(|_| ResolvePathError::Invalid)?;
                let base = strip_verbatim_prefix(&canon_anc);
                verify_ancestor_chain_no_symlink(&base)?;
                resolved_base = Some(base);
                break;
            }
            Err(e) if e.kind() == ErrorKind::NotFound => {
                let (Some(name), Some(parent)) = (cursor.file_name(), cursor.parent()) else {
                    break;
                };
                missing_tail.push(name.to_os_string());
                if parent.as_os_str().is_empty() {
                    break;
                }
                cursor = parent;
            }
            // 仅 ErrorKind::NotFound 允许继续向上回溯；其余 I/O 错误一律 fail-closed。
            Err(_) => return Err(ResolvePathError::Invalid),
        }
    }

    let resolved_path = if let Some(mut base) = resolved_base {
        for seg in missing_tail.iter().rev() {
            base.push(seg);
        }
        strip_trailing_entry_traversal(&base)
    } else {
        stripped
    };

    let comps = normalize_components(&resolved_path).map_err(|()| ResolvePathError::Invalid)?;
    Ok((resolved_path, comps))
}

pub(crate) fn resolve_path_and_components(
    path: &Path,
) -> Result<(PathBuf, Vec<NormComponent>), ResolvePathError> {
    resolve_path_and_components_with(path, &|p| std::fs::symlink_metadata(p), &|p| {
        std::fs::canonicalize(p)
    })
}

#[cfg(test)]
#[path = "fs_scope_path_w3c4_tests.rs"]
mod w3c4_tests;

#[cfg(test)]
#[path = "fs_scope_path_w3c5_tests.rs"]
mod w3c5_tests;
