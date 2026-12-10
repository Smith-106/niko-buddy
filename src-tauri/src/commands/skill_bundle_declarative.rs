// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! F-002 已人工复核技能包的单向声明式 `SKILL.md` + `references/*.md` 导出执行层（自 `skill_bundle.rs` 拆分）。

use std::collections::HashSet;
use std::fs;
use std::io::ErrorKind;
use std::path::Path;

use crate::canon::write_authority::{classify_target, WriteDecision, WriteSource, WriteTarget};

use super::skill_bundle_installed::{
    assert_no_symlink_in_path_ancestors, display_posix, paths_overlap,
    read_verified_review_receipt, validate_clean_abs_path, verify_installed_bundle_dir,
    VerifiedInstalledBundle,
};
use super::skill_bundle_io::{remove_quietly, unique_suffix, write_entries_to};
use super::skill_bundle_manifest::{
    is_forbidden_declarative_entry, is_markdown_entry, manifest_sha256_of,
    render_sanitized_skill_md, sanitize_skill_slug, SkillBundleDeclarativeExportResult,
    MAX_DECLARATIVE_EXPORT_BYTES, MAX_DECLARATIVE_EXPORT_FILES, SKILL_BUNDLE_SKILLS_DIR,
    SKILL_BUNDLE_TRUST_REVIEWED,
};

/// 单向声明式导出严格禁止命中的路径段（raw 与 folded 双视角小写归一后逐段比对）。
const FORBIDDEN_DECLARATIVE_EXPORT_SEGMENTS: [&str; 8] = [
    "qm",
    "canon",
    ".novel",
    "status.json",
    ".qm-drafts",
    "wiki",
    ".git",
    "user-assets",
];

fn check_declarative_export_target_boundary(target: &Path, src_dir: &Path) -> Result<(), String> {
    let write_target = classify_target(target);
    let (raw_segs, folded_segs) =
        crate::agent_gate_policy::normalized_lower_segments(&target.to_string_lossy());

    let hit_forbidden_seg = raw_segs
        .iter()
        .chain(folded_segs.iter())
        .any(|seg| FORBIDDEN_DECLARATIVE_EXPORT_SEGMENTS.contains(&seg.as_str()));

    let hit_gemini_config_json = [&raw_segs, &folded_segs].iter().any(|segs| {
        segs.windows(3)
            .any(|w| w[0] == ".gemini" && w[1] == "config" && w[2] == "config.json")
            || segs
                .windows(2)
                .any(|w| w[0] == ".gemini" && w[1] == "config.json")
    });

    let overlaps_source = paths_overlap(target, src_dir);

    if write_target != WriteTarget::Other
        || hit_forbidden_seg
        || hit_gemini_config_json
        || overlaps_source
    {
        log::info!(
            "{}",
            crate::canon::write_authority::audit_line(
                &crate::canon::write_authority::audit_record(
                    WriteSource::SkillImport,
                    target,
                    WriteDecision::Deny,
                )
            )
        );
        if overlaps_source {
            return Err(format!(
                "[skill_bundle] declarative export destination '{}' must not overlap installed_dir '{}'",
                target.display(),
                src_dir.display()
            ));
        }
        if hit_gemini_config_json {
            return Err(format!(
                "[skill_bundle] declarative export refuses to target Antigravity config.json: {}",
                target.display()
            ));
        }
        return Err(format!(
            "[skill_bundle] declarative export denied for protected path '{}' (QM/, .novel/, canon/, status.json, .qm-drafts/, wiki/, .git/, user-assets/ are forbidden)",
            target.display()
        ));
    }

    log::info!(
        "{}",
        crate::canon::write_authority::audit_line(&crate::canon::write_authority::audit_record(
            WriteSource::SkillImport,
            target,
            WriteDecision::Allow,
        ))
    );
    Ok(())
}

fn select_skill_id(
    verified: &VerifiedInstalledBundle,
    skill_id: Option<&str>,
) -> Result<String, String> {
    match skill_id.map(str::trim).filter(|s| !s.is_empty()) {
        Some(requested) => {
            crate::agent_gate_policy::validate_safe_single_segment(requested, "skill_id")
                .map_err(|e| format!("[skill_bundle] invalid skill_id: {e}"))?;
            if !verified.skill_ids.iter().any(|id| id == requested) {
                return Err(format!(
                    "[skill_bundle] skill_id '{requested}' not found in bundle (available: {:?})",
                    verified.skill_ids
                ));
            }
            Ok(requested.to_string())
        }
        None => match verified.skill_ids.as_slice() {
            [only] => Ok(only.clone()),
            [] => Err("[skill_bundle] bundle contains no skills under skills/".to_string()),
            many => Err(format!(
                "[skill_bundle] bundle contains multiple skills ({many:?}); explicit skill_id is required"
            )),
        },
    }
}

fn read_utf8_markdown_no_nul(
    src_dir: &Path,
    manifest_path: &str,
    label: &str,
) -> Result<String, String> {
    let mut disk_path = src_dir.to_path_buf();
    for seg in manifest_path.split('/') {
        disk_path.push(seg);
    }
    let bytes = fs::read(&disk_path)
        .map_err(|e| format!("[skill_bundle] read '{manifest_path}' failed: {e}"))?;
    let text = String::from_utf8(bytes)
        .map_err(|_| format!("[skill_bundle] {label} '{manifest_path}' must be valid UTF-8"))?;
    if text.contains('\0') {
        return Err(format!(
            "[skill_bundle] {label} '{manifest_path}' must not contain NUL bytes"
        ));
    }
    Ok(text)
}

struct DeclarativeExportPlan {
    planned_files: Vec<(String, Vec<u8>)>,
    skipped_non_md_files: Vec<String>,
    skill_md_sha256: String,
}

fn collect_declarative_export_files(
    src_dir: &Path,
    verified: &VerifiedInstalledBundle,
    selected_skill_id: &str,
    exported_skill_name: &str,
) -> Result<DeclarativeExportPlan, String> {
    // 定位目标技能下的全部文件，找到唯一顶层 `SKILL.md` / `skill.md`。
    let skill_prefix = format!("{SKILL_BUNDLE_SKILLS_DIR}/{selected_skill_id}/");
    let mut skill_rel_files: Vec<(&str, &str)> = verified
        .manifest
        .files
        .iter()
        .filter_map(|f| {
            let rel = f.path.strip_prefix(&skill_prefix)?;
            Some((f.path.as_str(), rel))
        })
        .collect();
    skill_rel_files.sort_by(|a, b| a.1.cmp(b.1));

    let primary_candidates: Vec<(&str, &str)> = skill_rel_files
        .iter()
        .copied()
        .filter(|(_, rel)| !rel.contains('/') && rel.eq_ignore_ascii_case("skill.md"))
        .collect();
    let (primary_manifest_path, primary_rel) = match primary_candidates.as_slice() {
        [single] => *single,
        [] => {
            return Err(format!(
                "[skill_bundle] target skill '{selected_skill_id}' is missing primary SKILL.md / skill.md"
            ));
        }
        _ => {
            return Err(format!(
                "[skill_bundle] target skill '{selected_skill_id}' has ambiguous primary skill markdown files"
            ));
        }
    };

    let primary_text =
        read_utf8_markdown_no_nul(src_dir, primary_manifest_path, "primary skill file")?;
    let rendered_skill_md = render_sanitized_skill_md(
        exported_skill_name,
        &primary_text,
        &verified.manifest.name,
        &verified.manifest.id,
        &verified.manifest.version,
        &verified.content_hash,
    )?;
    let skill_md_bytes = rendered_skill_md.into_bytes();
    let skill_md_sha256 = manifest_sha256_of(&skill_md_bytes);

    let mut planned_files: Vec<(String, Vec<u8>)> = Vec::new();
    let mut seen_lower_paths: HashSet<String> = HashSet::new();
    let mut skipped_non_md_files: Vec<String> = Vec::new();
    let mut total_export_bytes: u64 = skill_md_bytes.len() as u64;
    if total_export_bytes > MAX_DECLARATIVE_EXPORT_BYTES {
        return Err(format!(
            "[skill_bundle] rendered SKILL.md exceeds MAX_DECLARATIVE_EXPORT_BYTES={MAX_DECLARATIVE_EXPORT_BYTES}"
        ));
    }
    seen_lower_paths.insert("skill.md".to_string());
    planned_files.push(("SKILL.md".to_string(), skill_md_bytes));

    for (manifest_path, rel_in_skill) in skill_rel_files {
        if rel_in_skill == primary_rel {
            continue;
        }
        if is_forbidden_declarative_entry(manifest_path) {
            return Err(format!(
                "[skill_bundle] forbidden executable or hooks entry rejected: {manifest_path}"
            ));
        }
        if !is_markdown_entry(rel_in_skill) {
            skipped_non_md_files.push(rel_in_skill.to_string());
            continue;
        }
        for seg in rel_in_skill.split('/') {
            crate::agent_gate_policy::validate_safe_single_segment(seg, "reference path segment")
                .map_err(|e| format!("[skill_bundle] invalid reference path '{rel_in_skill}': {e}"))?;
        }
        let target_rel = format!("references/{rel_in_skill}");
        if !seen_lower_paths.insert(target_rel.to_ascii_lowercase()) {
            return Err(format!(
                "[skill_bundle] case-insensitive path collision in exported references: {target_rel}"
            ));
        }
        let ref_text = read_utf8_markdown_no_nul(src_dir, manifest_path, "reference markdown")?;
        let ref_utf8_bytes = ref_text.into_bytes();

        if planned_files.len() >= MAX_DECLARATIVE_EXPORT_FILES {
            return Err(format!(
                "[skill_bundle] declarative export exceeds MAX_DECLARATIVE_EXPORT_FILES={MAX_DECLARATIVE_EXPORT_FILES}"
            ));
        }
        total_export_bytes = total_export_bytes.saturating_add(ref_utf8_bytes.len() as u64);
        if total_export_bytes > MAX_DECLARATIVE_EXPORT_BYTES {
            return Err(format!(
                "[skill_bundle] declarative export exceeds MAX_DECLARATIVE_EXPORT_BYTES={MAX_DECLARATIVE_EXPORT_BYTES}"
            ));
        }
        planned_files.push((target_rel, ref_utf8_bytes));
    }

    skipped_non_md_files.sort();
    Ok(DeclarativeExportPlan {
        planned_files,
        skipped_non_md_files,
        skill_md_sha256,
    })
}

fn promote_overwriting_target_with<F>(
    staging_dir: &Path,
    final_skill_dir: &Path,
    backup_dir: &Path,
    mut rename_fn: F,
) -> Result<(), String>
where
    F: FnMut(&Path, &Path) -> std::io::Result<()>,
{
    rename_fn(final_skill_dir, backup_dir).map_err(|e| {
        format!(
            "[skill_bundle] backup existing export target '{}' failed: {e}",
            final_skill_dir.display()
        )
    })?;
    if let Err(promote_err) = rename_fn(staging_dir, final_skill_dir) {
        return match rename_fn(backup_dir, final_skill_dir) {
            Ok(()) => Err(format!(
                "[skill_bundle] atomic promote '{}' -> '{}' failed (rolled back): {promote_err}",
                staging_dir.display(),
                final_skill_dir.display()
            )),
            Err(rollback_err) => Err(format!(
                "[skill_bundle] atomic promote '{}' -> '{}' failed: {promote_err}; rollback from backup '{}' also failed: {rollback_err}; manual recovery required from backup path '{}'",
                staging_dir.display(),
                final_skill_dir.display(),
                backup_dir.display(),
                backup_dir.display()
            )),
        };
    }
    Ok(())
}

fn stage_and_promote_declarative_export(
    dst_root: &Path,
    final_skill_dir: &Path,
    planned_files: &[(String, Vec<u8>)],
    allow_overwrite: bool,
) -> Result<Vec<String>, String> {
    assert_no_symlink_in_path_ancestors(dst_root)?;
    fs::create_dir_all(dst_root).map_err(|e| {
        format!(
            "[skill_bundle] create export dest_root '{}' failed: {e}",
            dst_root.display()
        )
    })?;
    assert_no_symlink_in_path_ancestors(dst_root)?;

    let target_exists = match fs::symlink_metadata(final_skill_dir) {
        Ok(meta) => {
            if crate::agent_gate_policy::metadata_is_symlink_or_reparse_point(&meta) {
                return Err(format!(
                    "[skill_bundle] symlink export target rejected (even with overwrite=true): {}",
                    final_skill_dir.display()
                ));
            }
            if !meta.is_dir() {
                return Err(format!(
                    "[skill_bundle] export target exists and is not a directory: {}",
                    final_skill_dir.display()
                ));
            }
            if !allow_overwrite {
                return Err(format!(
                    "[skill_bundle] export target already exists (pass overwrite=true to replace): {}",
                    final_skill_dir.display()
                ));
            }
            true
        }
        Err(e) if e.kind() == ErrorKind::NotFound => false,
        Err(e) => {
            return Err(format!(
                "[skill_bundle] failed to inspect export target '{}': {e}",
                final_skill_dir.display()
            ));
        }
    };

    let staging_dir = dst_root.join(format!(".nbskill-export-stage-{}", unique_suffix()));
    remove_quietly(&staging_dir);

    let outcome = (|| -> Result<Vec<String>, String> {
        let written = write_entries_to(planned_files, &staging_dir)?;
        if target_exists {
            if crate::agent_gate_policy::is_symlink_or_reparse_point(final_skill_dir) {
                return Err(format!(
                    "[skill_bundle] symlink export target rejected before swap: {}",
                    final_skill_dir.display()
                ));
            }
            let backup_dir = dst_root.join(format!(".nbskill-export-backup-{}", unique_suffix()));
            promote_overwriting_target_with(
                &staging_dir,
                final_skill_dir,
                &backup_dir,
                |from, to| fs::rename(from, to),
            )?;
            remove_quietly(&backup_dir);
        } else {
            fs::rename(&staging_dir, final_skill_dir).map_err(|e| {
                format!(
                    "[skill_bundle] atomic promote '{}' -> '{}' failed: {e}",
                    staging_dir.display(),
                    final_skill_dir.display()
                )
            })?;
        }
        Ok(written)
    })();

    if outcome.is_err() {
        remove_quietly(&staging_dir);
    }
    outcome
}

pub(crate) fn export_declarative_skill_md_impl(
    installed_dir: &str,
    dest_root: &str,
    skill_id: Option<&str>,
    allow_overwrite: bool,
) -> Result<SkillBundleDeclarativeExportResult, String> {
    let src_dir = validate_clean_abs_path(installed_dir, "installed_dir")?;
    let dst_root = validate_clean_abs_path(dest_root, "dest_root")?;
    crate::fs_scope::assert_path(&src_dir, crate::fs_scope::Access::Read)?;
    crate::fs_scope::assert_path(&dst_root, crate::fs_scope::Access::Write)?;

    // 提前持有进程级写锁，消除收据核验/源读取与并发撤销复核之间的窄 TOCTOU 窗口。
    let _mutation =
        crate::commands::fs::lock_file_mutations().map_err(|e| format!("[skill_bundle] {e}"))?;

    assert_no_symlink_in_path_ancestors(&src_dir)?;
    let verified = verify_installed_bundle_dir(&src_dir)?;

    // Fail-closed 信任门：完全忽略 manifest.json.trust_level，强制校验独立密码学人工复核收据。
    let receipt = read_verified_review_receipt(
        &src_dir,
        &verified.manifest.id,
        &verified.manifest.version,
        &verified.content_hash,
        &verified.manifest_sha256,
    )?;
    if receipt.is_none() {
        return Err(
            "[skill_bundle] refusing to export untrusted bundle: verified human review receipt (.nb-review-receipt.json) is required"
                .to_string(),
        );
    }

    assert_no_symlink_in_path_ancestors(&dst_root)?;
    check_declarative_export_target_boundary(&dst_root, &src_dir)?;

    // 额外复核包内全部清单条目均无可执行文件或 hooks.json。
    for file in &verified.manifest.files {
        if is_forbidden_declarative_entry(&file.path) {
            return Err(format!(
                "[skill_bundle] forbidden executable or hooks entry blocks declarative export: {}",
                file.path
            ));
        }
    }

    let selected_skill_id = select_skill_id(&verified, skill_id)?;
    let exported_skill_name = sanitize_skill_slug(&selected_skill_id)?;
    let final_skill_dir = dst_root.join(&exported_skill_name);
    check_declarative_export_target_boundary(&final_skill_dir, &src_dir)?;

    let plan = collect_declarative_export_files(
        &src_dir,
        &verified,
        &selected_skill_id,
        &exported_skill_name,
    )?;
    let written_files = stage_and_promote_declarative_export(
        &dst_root,
        &final_skill_dir,
        &plan.planned_files,
        allow_overwrite,
    )?;

    let skill_md_path = final_skill_dir.join("SKILL.md");
    Ok(SkillBundleDeclarativeExportResult {
        ok: true,
        bundle_id: verified.manifest.id,
        bundle_version: verified.manifest.version,
        source_skill_id: selected_skill_id,
        exported_skill_name,
        trust_level: SKILL_BUNDLE_TRUST_REVIEWED.to_string(),
        content_hash: verified.content_hash,
        manifest_sha256: verified.manifest_sha256,
        skill_md_sha256: plan.skill_md_sha256,
        export_dir: display_posix(&final_skill_dir),
        skill_md_path: display_posix(&skill_md_path),
        written_files,
        skipped_non_md_files: plan.skipped_non_md_files,
        declarative_only: true,
    })
}

#[cfg(test)]
mod def_w2_026_tests {
    use super::*;
    use std::io;
    use std::path::PathBuf;

    #[test]
    fn def_w2_026_promote_rollback_success_reports_rolled_back() {
        let staging = PathBuf::from("/tmp/export/.nbskill-export-stage-1");
        let target = PathBuf::from("/tmp/export/demo");
        let backup = PathBuf::from("/tmp/export/.nbskill-export-backup-1");
        let mut step = 0usize;

        let err = promote_overwriting_target_with(&staging, &target, &backup, |from, to| {
            step += 1;
            match step {
                1 => {
                    assert_eq!(from, target);
                    assert_eq!(to, backup);
                    Ok(())
                }
                2 => {
                    assert_eq!(from, staging);
                    assert_eq!(to, target);
                    Err(io::Error::new(
                        io::ErrorKind::PermissionDenied,
                        "promote denied",
                    ))
                }
                3 => {
                    assert_eq!(from, backup);
                    assert_eq!(to, target);
                    Ok(())
                }
                _ => panic!("unexpected rename call #{step}"),
            }
        })
        .expect_err("promote failure must return Err");

        assert!(err.contains("(rolled back)"), "got: {err}");
        assert!(err.contains("promote denied"), "got: {err}");
    }

    #[test]
    fn def_w2_026_promote_rollback_failure_exposes_both_errors_and_backup_dir() {
        let staging = PathBuf::from("/tmp/export/.nbskill-export-stage-2");
        let target = PathBuf::from("/tmp/export/demo");
        let backup = PathBuf::from("/tmp/export/.nbskill-export-backup-2");
        let mut step = 0usize;

        let err = promote_overwriting_target_with(&staging, &target, &backup, |_, _| {
            step += 1;
            match step {
                1 => Ok(()),
                2 => Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    "promote locked",
                )),
                3 => Err(io::Error::new(io::ErrorKind::Other, "rollback disk full")),
                _ => panic!("unexpected rename call #{step}"),
            }
        })
        .expect_err("double failure must return Err");

        assert!(
            !err.contains("(rolled back)"),
            "failed rollback must never claim rolled back: {err}"
        );
        assert!(
            err.contains("promote locked"),
            "missing promote error: {err}"
        );
        assert!(
            err.contains("rollback disk full"),
            "missing rollback error: {err}"
        );
        assert!(
            err.contains(&backup.display().to_string()),
            "missing backup_dir path for manual recovery: {err}"
        );
    }
}
