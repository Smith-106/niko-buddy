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

#[test]
fn w3c6_export_declarative_blocks_hooks_json_and_create_dir_failure() {
    let _serial = global_test_serial();
    let dir = DirGuard::new("w3c6-hooks-and-mkdir");
    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&dir.0).expect("grant root");

    // L418: bundle containing skills/hooksdemo/hooks.json passes manifest + receipt verification
    // (because .json is allowlisted) and is blocked by is_forbidden_declarative_entry.
    let installed = dir
        .0
        .join(".niko-buddy/user-assets/skill_bundle/hooksdemo/1.0.0");
    let rel = "skills/hooksdemo/hooks.json".to_string();
    let full = installed.join(&rel);
    fs::create_dir_all(full.parent().unwrap()).unwrap();
    let content = b"{}";
    fs::write(&full, content).unwrap();
    let arch = crate::canon::archive::build_manifest(&installed.join("skills")).unwrap();
    let manifest = SkillBundleManifest {
        schema: SKILL_BUNDLE_SCHEMA.to_string(),
        schema_version: SKILL_BUNDLE_SCHEMA_VERSION,
        id: "hooksdemo".to_string(),
        name: "HooksDemo".to_string(),
        version: "1.0.0".to_string(),
        content_hash: arch.content_digest.clone(),
        source: "w3c6".to_string(),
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
        bundle_id: "hooksdemo".to_string(),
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

    let out_dir = dir.0.join("exports");
    let err_hooks = export_declarative_skill_md_impl(
        &installed.to_string_lossy(),
        &out_dir.to_string_lossy(),
        Some("hooksdemo"),
        false,
    )
    .map(|_| ())
    .expect_err("hooks.json must block declarative export");
    assert!(
        err_hooks.contains("forbidden executable or hooks entry"),
        "{err_hooks}"
    );

    // L310: stage_and_promote_declarative_export fails create_dir_all when parent is a regular file.
    let file_parent = dir.0.join("blocker");
    fs::write(&file_parent, b"not-a-dir").unwrap();
    let bad_dst = file_parent.join("sub");
    let err_mkdir = stage_and_promote_declarative_export(
        &bad_dst,
        &bad_dst.join("demo"),
        &[("SKILL.md".to_string(), b"# hi\n".to_vec())],
        false,
    )
    .map(|_| ())
    .expect_err("file parent must fail create_dir_all");
    let lower = err_mkdir.to_ascii_lowercase();
    assert!(
        lower.contains("create export dest_root")
            || lower.contains("not a directory")
            || lower.contains("failed to inspect path"),
        "{err_mkdir}"
    );

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;

        struct RestoreMode(PathBuf, u32);
        impl Drop for RestoreMode {
            fn drop(&mut self) {
                let _ = fs::set_permissions(&self.0, fs::Permissions::from_mode(self.1));
            }
        }

        let ro_parent = dir.0.join("ro_parent");
        fs::create_dir_all(&ro_parent).unwrap();
        let orig_mode = fs::metadata(&ro_parent).unwrap().permissions().mode();
        let restore = RestoreMode(ro_parent.clone(), orig_mode);
        fs::set_permissions(&ro_parent, fs::Permissions::from_mode(0o555)).unwrap();

        let probe = ro_parent.join(".w3c6_probe_dir");
        if fs::create_dir(&probe).is_err() {
            let sub = ro_parent.join("new_sub");
            let err_ro = stage_and_promote_declarative_export(
                &sub,
                &sub.join("demo"),
                &[("SKILL.md".to_string(), b"# hi\n".to_vec())],
                false,
            )
            .map(|_| ())
            .expect_err("read-only parent must fail create_dir_all");
            assert!(err_ro.contains("create export dest_root"), "{err_ro}");
        } else {
            let _ = fs::remove_dir(&probe);
        }
        drop(restore);
    }
}

#[test]
fn w3c7_promote_overwriting_target_with_error_paths() {
    let stage = Path::new("stage");
    let final_dir = Path::new("final");
    let backup = Path::new("backup");

    // 1) Backup rename fails (L277-280)
    let err_backup = match promote_overwriting_target_with(stage, final_dir, backup, &mut |_, _| {
        Err(std::io::Error::other("backup boom"))
    }) {
        Ok(()) => panic!("backup failure must err"),
        Err(e) => e,
    };
    assert!(
        err_backup.contains("backup existing export target"),
        "{err_backup}"
    );

    // 2) Backup ok, promote fails, rollback ok (L283-287)
    let mut call = 0usize;
    let err_rolled = match promote_overwriting_target_with(stage, final_dir, backup, &mut |_, _| {
        call += 1;
        if call == 2 {
            Err(std::io::Error::other("promote boom"))
        } else {
            Ok(())
        }
    }) {
        Ok(()) => panic!("promote failure must err"),
        Err(e) => e,
    };
    assert!(err_rolled.contains("rolled back"), "{err_rolled}");

    // 3) Backup ok, promote fails, rollback fails (L288-294)
    let mut call2 = 0usize;
    let err_both = match promote_overwriting_target_with(stage, final_dir, backup, &mut |_, _| {
        call2 += 1;
        if call2 == 1 {
            Ok(())
        } else {
            Err(std::io::Error::other("fail"))
        }
    }) {
        Ok(()) => panic!("double failure must err"),
        Err(e) => e,
    };
    assert!(err_both.contains("manual recovery required"), "{err_both}");
}

#[cfg(unix)]
#[test]
fn w3c7_unix_export_declarative_rejects_symlink_ancestors() {
    use std::os::unix::fs::symlink;

    let _serial = global_test_serial();
    let dir = DirGuard::new("w3c7-unix");
    let root = &dir.0;
    let real_src = root.join("real-src");
    let real_dst = root.join("real-dst");
    write_reviewed_bundle(&real_src, "demo", "demo");
    fs::create_dir_all(&real_dst).unwrap();
    let sym_src_parent = root.join("sym-src");
    let sym_dst_parent = root.join("sym-dst");
    symlink(&real_src, &sym_src_parent).unwrap();
    symlink(&real_dst, &sym_dst_parent).unwrap();

    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(root).expect("grant root");

    // 1) Symlink ancestor in src_dir (L394)
    let err_src = match export_declarative_skill_md_impl(
        &sym_src_parent.to_string_lossy(),
        &real_dst.to_string_lossy(),
        Some("demo"),
        false,
    ) {
        Ok(_) => panic!("symlink src_dir must fail"),
        Err(e) => e,
    };
    assert!(
        err_src.contains("symlink") || err_src.contains("FS_SCOPE_DENIED"),
        "{err_src}"
    );

    // 2) Symlink ancestor in dst_root after verified src_dir (L412)
    let err_dst = match export_declarative_skill_md_impl(
        &real_src.to_string_lossy(),
        &sym_dst_parent.join("out").to_string_lossy(),
        Some("demo"),
        false,
    ) {
        Ok(_) => panic!("symlink dst_root must fail"),
        Err(e) => e,
    };
    assert!(
        err_dst.contains("symlink") || err_dst.contains("FS_SCOPE_DENIED"),
        "{err_dst}"
    );
}
