// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

//! `antigravity_subagent` 工作区路径 fail-closed 校验与解析子模块。
//! 自 `antigravity_subagent.rs` 剥离以保持单文件体积低于棘轮上限。

#[cfg(windows)]
use std::path::Prefix;
use std::path::{Component, Path, PathBuf};

use crate::agent_gate_policy::{
    assert_no_symlink_or_reparse_in_scope, metadata_is_symlink_or_reparse_point,
};
use crate::mcp_server::trusted_workspaces::{
    strip_verbatim_prefix, validate_basic_absolute_dir_syntax, TrustedWorkspacesStore,
};

use super::local_cli_config::ensure_cli_workspace_dir;

#[derive(Debug, Clone, PartialEq, Eq)]
enum PathSegKey {
    #[cfg(windows)]
    Prefix(String),
    Root,
    Normal(String),
}

fn reject_unc_verbatim_or_device_prefix(raw: &str, path: &Path) -> Result<(), String> {
    if raw.starts_with(r"\\") || raw.starts_with("//") {
        return Err(format!(
            "Invalid workspace_path `{raw}`: UNC, verbatim, and device path prefixes are not allowed"
        ));
    }
    #[cfg(windows)]
    for component in path.components() {
        if let Component::Prefix(prefix) = component {
            if matches!(
                prefix.kind(),
                Prefix::UNC(..)
                    | Prefix::VerbatimUNC(..)
                    | Prefix::Verbatim(..)
                    | Prefix::VerbatimDisk(..)
                    | Prefix::DeviceNS(..)
            ) {
                return Err(format!(
                    "Invalid workspace_path `{raw}`: UNC, verbatim, and device path prefixes are not allowed"
                ));
            }
        }
    }
    #[cfg(not(windows))]
    let _ = path;
    Ok(())
}

fn path_segment_keys(path: &Path) -> Option<Vec<PathSegKey>> {
    let mut keys = Vec::new();
    for component in path.components() {
        match component {
            #[cfg(windows)]
            Component::Prefix(prefix) => {
                let raw = prefix.as_os_str().to_string_lossy().replace('\\', "/");
                keys.push(PathSegKey::Prefix(raw.to_lowercase()));
            }
            #[cfg(not(windows))]
            Component::Prefix(_) => {}
            Component::RootDir => keys.push(PathSegKey::Root),
            Component::CurDir => continue,
            Component::ParentDir => return None,
            Component::Normal(seg) => {
                let raw = seg.to_string_lossy();
                #[cfg(windows)]
                let normalized = raw.to_lowercase();
                #[cfg(not(windows))]
                let normalized = raw.into_owned();
                keys.push(PathSegKey::Normal(normalized));
            }
        }
    }
    if !keys
        .iter()
        .any(|k| matches!(k, PathSegKey::Normal(seg) if !seg.is_empty()))
    {
        return None;
    }
    Some(keys)
}

fn is_component_prefix_match(root: &Path, candidate: &Path) -> bool {
    let Some(root_keys) = path_segment_keys(root) else {
        return false;
    };
    let Some(cand_keys) = path_segment_keys(candidate) else {
        return false;
    };
    cand_keys.len() >= root_keys.len() && cand_keys[..root_keys.len()] == root_keys[..]
}

type SymlinkMetaFn<'a> = &'a dyn Fn(&Path) -> std::io::Result<std::fs::Metadata>;
type CanonFn<'a> = &'a dyn Fn(&Path) -> std::io::Result<PathBuf>;

fn is_under_verified_active_project_root(
    stripped_candidate: &Path,
    canon_candidate: &Path,
    active_project_root: Option<&Path>,
) -> bool {
    is_under_verified_active_project_root_with(
        stripped_candidate,
        canon_candidate,
        active_project_root,
        &|p| std::fs::symlink_metadata(p),
        &|p| std::fs::canonicalize(p),
    )
}

fn is_under_verified_active_project_root_with(
    stripped_candidate: &Path,
    canon_candidate: &Path,
    active_project_root: Option<&Path>,
    symlink_meta_fn: SymlinkMetaFn<'_>,
    canon_fn: CanonFn<'_>,
) -> bool {
    let Some(raw_root) = active_project_root else {
        return false;
    };
    let clean_root = strip_verbatim_prefix(raw_root);
    let Some(root_str) = clean_root.to_str() else {
        return false;
    };
    let root_trimmed = root_str.trim();
    if reject_unc_verbatim_or_device_prefix(root_trimmed, Path::new(root_trimmed)).is_err() {
        return false;
    }
    let Ok(stripped_root) = validate_basic_absolute_dir_syntax(root_trimmed) else {
        return false;
    };
    if assert_no_symlink_or_reparse_in_scope(&stripped_root, None).is_err() {
        return false;
    }
    let Ok(root_meta) = symlink_meta_fn(&stripped_root) else {
        return false;
    };
    if metadata_is_symlink_or_reparse_point(&root_meta) || !root_meta.is_dir() {
        return false;
    }
    let Ok(root_canon_raw) = canon_fn(&stripped_root) else {
        return false;
    };
    let root_canon = strip_verbatim_prefix(&root_canon_raw);
    let Some(root_canon_str) = root_canon.to_str() else {
        return false;
    };
    if reject_unc_verbatim_or_device_prefix(root_canon_str, &root_canon).is_err() {
        return false;
    }
    if validate_basic_absolute_dir_syntax(root_canon_str).is_err() {
        return false;
    }
    if !is_component_prefix_match(&root_canon, canon_candidate) {
        return false;
    }
    assert_no_symlink_or_reparse_in_scope(stripped_candidate, Some(&root_canon)).is_ok()
}

/// Fail-closed 6 步工作区解析器（统一受信任根目录 + 当前活跃项目根）：
/// (a) `None` 或空白回退到应用专属 CLI 工作目录；
/// (b) 拒绝 UNC、verbatim（`\\?\`）与设备（`\\.\`）前缀；
/// (c) 强制 `validate_basic_absolute_dir_syntax`（绝对路径、无 `..`、非根、非敏感目录）；
/// (d) 强制 `assert_no_symlink_or_reparse_in_scope` + `symlink_metadata` 目录校验；
/// (e) 规范化、剥离 verbatim 前缀，并对规范形态重新做语法校验；
/// (f) 仅放行位于 `TrustedWorkspacesStore` 或已校验 `active_gate_project_root` 内的路径。
pub(crate) fn resolve_subagent_cwd(
    workspace_path: Option<&str>,
    trusted_workspaces: Option<&TrustedWorkspacesStore>,
    active_project_root: Option<&Path>,
) -> Result<PathBuf, String> {
    resolve_subagent_cwd_with(
        workspace_path,
        trusted_workspaces,
        active_project_root,
        &|p| std::fs::symlink_metadata(p),
        &|p| std::fs::canonicalize(p),
    )
}

fn resolve_subagent_cwd_with(
    workspace_path: Option<&str>,
    trusted_workspaces: Option<&TrustedWorkspacesStore>,
    active_project_root: Option<&Path>,
    symlink_meta_fn: SymlinkMetaFn<'_>,
    canon_fn: CanonFn<'_>,
) -> Result<PathBuf, String> {
    let Some(raw) = workspace_path else {
        return ensure_cli_workspace_dir();
    };
    if raw.chars().any(|c| c == '\0' || c.is_control()) {
        return Err("Invalid workspace_path: control characters are not allowed".to_string());
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return ensure_cli_workspace_dir();
    }

    reject_unc_verbatim_or_device_prefix(trimmed, Path::new(trimmed))?;
    let stripped = validate_basic_absolute_dir_syntax(trimmed)?;

    assert_no_symlink_or_reparse_in_scope(&stripped, None)?;
    let meta = symlink_meta_fn(&stripped).map_err(|e| {
        format!(
            "Invalid workspace_path `{}`: failed to inspect directory ({e})",
            stripped.display()
        )
    })?;
    if metadata_is_symlink_or_reparse_point(&meta) {
        return Err(format!(
            "Invalid workspace_path `{}`: symlink or reparse point is not allowed",
            stripped.display()
        ));
    }
    if !meta.is_dir() {
        return Err(format!(
            "Invalid workspace_path `{}`: path must be an existing directory",
            stripped.display()
        ));
    }

    let canon_raw = canon_fn(&stripped).map_err(|e| {
        format!(
            "Invalid workspace_path `{}`: failed to canonicalize directory ({e})",
            stripped.display()
        )
    })?;
    let canon = strip_verbatim_prefix(&canon_raw);
    let canon_lossy = canon.to_string_lossy();
    reject_unc_verbatim_or_device_prefix(&canon_lossy, &canon)?;
    validate_basic_absolute_dir_syntax(&canon_lossy)?;

    if trusted_workspaces
        .is_some_and(|store| matches!(store.is_path_trusted_or_child(&canon), Ok(true)))
    {
        return Ok(canon);
    }
    if is_under_verified_active_project_root(&stripped, &canon, active_project_root) {
        return Ok(canon);
    }

    Err(format!(
        "WORKSPACE_UNTRUSTED: workspace `{}` is outside trusted workspaces and the active project root",
        canon.display()
    ))
}

#[cfg(test)]
#[path = "antigravity_subagent_path_w3b_tests.rs"]
mod w3b_tests;

#[cfg(test)]
#[path = "antigravity_subagent_path_w3c3_tests.rs"]
mod w3c3_tests;

#[cfg(test)]
#[path = "antigravity_subagent_path_w3c5_tests.rs"]
mod w3c5_tests;
