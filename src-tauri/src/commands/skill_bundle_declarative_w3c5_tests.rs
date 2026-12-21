// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::commands::skill_bundle_manifest::{
    BundleFileRef, SkillBundleAllowlist, SkillBundleManifest, SkillBundleReviewReceipt,
    SKILL_BUNDLE_MANIFEST_FILE, SKILL_BUNDLE_REVIEW_RECEIPT_FILE, SKILL_BUNDLE_REVIEW_SCHEMA,
    SKILL_BUNDLE_REVIEW_SCHEMA_VERSION, SKILL_BUNDLE_SCHEMA, SKILL_BUNDLE_SCHEMA_VERSION,
};
use crate::tauri_test_harness::global_test_serial;
use std::path::PathBuf;

struct DirGuard(PathBuf);

impl DirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "niko-sbdecl-w3c5-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&path).expect("create temp dir");
        Self(path)
    }
}

impl Drop for DirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn write_reviewed_bundle(installed: &Path, bundle_id: &str, skill_id: &str) {
    let rel = format!("skills/{skill_id}/skill.md");
    let full = installed.join(&rel);
    fs::create_dir_all(full.parent().unwrap()).unwrap();
    let content = b"# Demo Skill\n";
    fs::write(&full, content).unwrap();
    let arch = crate::canon::archive::build_manifest(&installed.join("skills")).unwrap();
    let manifest = SkillBundleManifest {
        schema: SKILL_BUNDLE_SCHEMA.to_string(),
        schema_version: SKILL_BUNDLE_SCHEMA_VERSION,
        id: bundle_id.to_string(),
        name: "Demo".to_string(),
        version: "1.0.0".to_string(),
        content_hash: arch.content_digest.clone(),
        source: "w3c5".to_string(),
        trust_level: SKILL_BUNDLE_TRUST_REVIEWED.to_string(),
        min_nb_version: "1.0.0".to_string(),
        deps: Vec::new(),
        allowlist: SkillBundleAllowlist {
            readable_state: Vec::new(),
            writable_artifacts: Vec::new(),
        },
        files: vec![BundleFileRef {
            path: rel,
            hash: crate::canon::archive::block_hash(content),
            size: content.len() as u64,
        }],
    };
    let encoded = serde_json::to_vec_pretty(&manifest).unwrap();
    let manifest_sha = manifest_sha256_of(&encoded);
    fs::write(installed.join(SKILL_BUNDLE_MANIFEST_FILE), &encoded).unwrap();
    let receipt = SkillBundleReviewReceipt {
        schema: SKILL_BUNDLE_REVIEW_SCHEMA.to_string(),
        schema_version: SKILL_BUNDLE_REVIEW_SCHEMA_VERSION,
        bundle_id: bundle_id.to_string(),
        bundle_version: "1.0.0".to_string(),
        trust_level: SKILL_BUNDLE_TRUST_REVIEWED.to_string(),
        content_hash: arch.content_digest,
        manifest_sha256: manifest_sha,
        reviewed_at: "2026-01-01T00:00:00Z".to_string(),
        reviewer_note: None,
    };
    fs::write(
        installed.join(SKILL_BUNDLE_REVIEW_RECEIPT_FILE),
        serde_json::to_vec_pretty(&receipt).unwrap(),
    )
    .unwrap();
}

#[test]
fn w3c5_export_declarative_rejects_bad_slug_and_forbidden_final_dir() {
    let _serial = global_test_serial();
    let dir = DirGuard::new("slug-boundary");
    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&dir.0).expect("grant root");

    // L426: skill_id "bad.slug" passes validate_safe_single_segment but fails sanitize_skill_slug
    let inst_bad_slug = dir
        .0
        .join(".niko-buddy/user-assets/skill_bundle/badslug/1.0.0");
    write_reviewed_bundle(&inst_bad_slug, "badslug", "bad.slug");
    let out_dir = dir.0.join("exports");
    let err_slug = export_declarative_skill_md_impl(
        &inst_bad_slug.to_string_lossy(),
        &out_dir.to_string_lossy(),
        Some("bad.slug"),
        false,
    )
    .map(|_| ())
    .expect_err("dotted skill_id must fail sanitize_skill_slug");
    assert!(err_slug.contains("disallowed characters"), "{err_slug}");

    // L428: dst_root is clean, but final_skill_dir = dst_root/qm hits forbidden segment boundary
    let inst_qm = dir
        .0
        .join(".niko-buddy/user-assets/skill_bundle/qmpkg/1.0.0");
    write_reviewed_bundle(&inst_qm, "qmpkg", "qm");
    let err_boundary = export_declarative_skill_md_impl(
        &inst_qm.to_string_lossy(),
        &out_dir.to_string_lossy(),
        Some("qm"),
        false,
    )
    .map(|_| ())
    .expect_err("qm export target must be denied by boundary guard");
    assert!(err_boundary.contains("protected path"), "{err_boundary}");
}

#[cfg(unix)]
#[test]
fn w3c5_unix_stage_and_promote_inspect_error_on_unsearchable_dst_root() {
    use std::os::unix::fs::PermissionsExt;

    struct ModeRestore(PathBuf, u32);
    impl Drop for ModeRestore {
        fn drop(&mut self) {
            let _ = fs::set_permissions(&self.0, fs::Permissions::from_mode(self.1));
        }
    }

    let dir = DirGuard::new("unix-decl");
    let dst_root = dir.0.join("locked-dst");
    fs::create_dir_all(&dst_root).unwrap();
    let orig = fs::metadata(&dst_root).unwrap().permissions().mode();
    fs::set_permissions(&dst_root, fs::Permissions::from_mode(0o000)).unwrap();
    let _restore = ModeRestore(dst_root.clone(), orig);
    if fs::symlink_metadata(dst_root.join("demo")).is_err() {
        let err = stage_and_promote_declarative_export(
            &dst_root,
            &dst_root.join("demo"),
            &[("SKILL.md".to_string(), b"# hi\n".to_vec())],
            false,
        )
        .map(|_| ())
        .expect_err("unsearchable dst_root must fail inspect target");
        assert!(err.contains("failed to inspect export target"), "{err}");
    }
}
