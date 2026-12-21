// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! Canon 项目导出路径安全校验与受控导出沙箱守卫（从 `canon/export.rs` 拆分）。

use std::fs;
use std::path::Path;

use super::export_fs::{assert_no_symlink_in_ancestors, sidecar_path};

pub(super) fn check_controlled_export_sandbox_rel(rel: &[String]) -> Result<(), String> {
    // 必须位于 <project>/backups/exports/<...>/<file>.zip（至少 3 段），
    // 硬拒绝 backups/bad.zip、backups/auto/...、backups/.t34c-... 等路径。
    if rel.len() < 3 || rel[0] != "backups" || rel[1] != "exports" {
        return Err("输出路径未位于受控导出沙箱 backups/exports/ 下".to_string());
    }
    for seg in &rel[2..] {
        if seg == ".."
            || seg.starts_with(".t34c-")
            || matches!(
                seg.as_str(),
                "auto"
                    | ".novel"
                    | "qm"
                    | "wiki"
                    | ".niko-buddy"
                    | "canon"
                    | "backups"
                    | ".qm-drafts"
            )
        {
            return Err(format!("受控导出沙箱路径包含禁止段 '{seg}'"));
        }
        if crate::agent_gate_policy::is_windows_reserved_device_name(seg) {
            return Err(format!("受控导出沙箱路径包含 Windows 保留设备名 '{seg}'"));
        }
    }
    Ok(())
}

pub(super) fn assert_controlled_backup_export_sandbox(
    project_root: &Path,
    output_zip: &Path,
) -> Result<(), String> {
    let raw_str = output_zip.to_string_lossy();
    if raw_str.trim().is_empty()
        || raw_str.chars().any(|c| (c as u32) < 0x20)
        || raw_str.ends_with('/')
        || raw_str.ends_with('\\')
    {
        return Err("导出路径格式非法".to_string());
    }
    if crate::pdf_export::has_illegal_colon(&raw_str) {
        return Err("导出路径包含非法 NTFS ADS 冒号".to_string());
    }
    if output_zip
        .components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return Err("导出路径不允许包含 '..'".to_string());
    }

    let raw_norm = raw_str.replace('\\', "/");
    let (raw_segs, _) = crate::agent_gate_policy::normalized_lower_segments(
        crate::pdf_export::strip_windows_verbatim_prefix(&raw_norm),
    );
    if raw_segs.iter().any(|s| s == "..") {
        return Err("导出路径不允许包含 '..'".to_string());
    }

    let resolved = if output_zip.is_absolute() {
        output_zip.to_path_buf()
    } else {
        project_root.join(output_zip)
    };
    let file_name = resolved
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| "导出路径缺少有效文件名".to_string())?;
    if file_name.ends_with('.') || file_name.ends_with(' ') {
        return Err(format!("导出文件名非法: '{file_name}'"));
    }
    if crate::agent_gate_policy::is_windows_reserved_device_name(file_name) {
        return Err(format!("导出文件名使用 Windows 保留设备名: '{file_name}'"));
    }
    let ext_ok = resolved
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("zip"));
    let stem_ok = file_name
        .rsplit_once('.')
        .is_some_and(|(stem, _)| !stem.trim().is_empty());
    if !ext_ok || !stem_ok {
        return Err(format!(
            "受控导出沙箱仅允许非空主干的 .zip 文件: '{file_name}'"
        ));
    }

    let resolved_text = resolved.to_string_lossy().replace('\\', "/");
    let root_text = project_root.to_string_lossy().replace('\\', "/");
    let (res_raw, res_folded) = crate::agent_gate_policy::normalized_lower_segments(
        crate::pdf_export::strip_windows_verbatim_prefix(&resolved_text),
    );
    let (_, root_folded) = crate::agent_gate_policy::normalized_lower_segments(
        crate::pdf_export::strip_windows_verbatim_prefix(&root_text),
    );
    if res_raw.iter().any(|s| s == "..")
        || root_folded.is_empty()
        || !res_folded.starts_with(&root_folded)
    {
        return Err("导出路径未落在当前项目受控导出沙箱内".to_string());
    }
    let rel_slice = &res_folded[root_folded.len()..];
    check_controlled_export_sandbox_rel(rel_slice)?;

    // 校验项目内相对段本身不带 Windows 尾点/尾空格绕过（如 `backups./exports/run.zip`）。
    for comp in resolved.components().rev().take(rel_slice.len()) {
        if let std::path::Component::Normal(os_seg) = comp {
            let s = os_seg.to_string_lossy();
            if s.ends_with('.') || s.ends_with(' ') {
                return Err(format!("导出路径段不允许以点或空格结尾: '{s}'"));
            }
        }
    }

    crate::pdf_export::assert_no_symlink_in_path(&resolved)?;
    assert_no_symlink_in_ancestors(project_root, &resolved)?;
    assert_no_symlink_in_ancestors(project_root, &sidecar_path(&resolved))?;

    let canon_resolved = crate::pdf_export::canonicalize_existing_prefix(&resolved)?;
    let canon_root = match fs::canonicalize(project_root) {
        Ok(p) => Some(p),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => {
            return Err(format!(
                "无法规范化项目根目录 '{}': {e}",
                project_root.display()
            ));
        }
    };
    if let (Some(canon_resolved), Some(canon_root)) = (canon_resolved, canon_root) {
        let canon_text = canon_resolved.to_string_lossy().replace('\\', "/");
        let canon_root_text = canon_root.to_string_lossy().replace('\\', "/");
        let (c_raw, c_folded) = crate::agent_gate_policy::normalized_lower_segments(
            crate::pdf_export::strip_windows_verbatim_prefix(&canon_text),
        );
        let (_, cr_folded) = crate::agent_gate_policy::normalized_lower_segments(
            crate::pdf_export::strip_windows_verbatim_prefix(&canon_root_text),
        );
        if c_raw.iter().any(|s| s == "..")
            || cr_folded.is_empty()
            || !c_folded.starts_with(&cr_folded)
        {
            return Err("规范化后的导出路径逃逸项目受控导出沙箱".to_string());
        }
        check_controlled_export_sandbox_rel(&c_folded[cr_folded.len()..])?;
    }

    Ok(())
}

/// 导出输出路径安全校验（BLOCKING-R2-01）：
/// 1. 放行项目外安全目录（如 `D:\Backups\out.zip`）与项目内非数据区目录；
/// 2. 对项目内受控导出沙箱 `<project>/backups/exports/<file>.zip`（MCP `export.run` 输出目录）定向放行；
/// 3. 硬拒绝 `<project>/backups/bad.zip`、`<project>/backups/auto/...`、`<project>/backups/.t34c-...`
///    及 `QM/`/`.novel/`/`wiki/`/`.niko-buddy/`/`canon/`/`.qm-drafts/` 等全部项目内数据区与符号链接。
pub(super) fn assert_canon_export_output_path_safe(
    project_root: &Path,
    output_zip: &Path,
) -> Result<(), String> {
    match crate::pdf_export::assert_export_path_outside_data_sections(project_root, output_zip) {
        Ok(_) => Ok(()),
        Err(base_err) => {
            if assert_controlled_backup_export_sandbox(project_root, output_zip).is_ok() {
                Ok(())
            } else {
                Err(format!(
                    "安全拦截：导出输出路径不可落在受保护数据区 ({base_err})"
                ))
            }
        }
    }
}

#[cfg(test)]
#[path = "export_sandbox_w3c4_tests.rs"]
mod w3c4_tests;
