// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use std::io;
use std::path::PathBuf;

struct DirGuard(PathBuf);

impl DirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "niko-sbdecl-w3c3-{tag}-{}-{}",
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

#[test]
fn w3c3_promote_overwriting_target_with_dyn_fnmut_covers_all_paths() {
    let staging = PathBuf::from("/tmp/w3c3/.stage");
    let target = PathBuf::from("/tmp/w3c3/demo");
    let backup = PathBuf::from("/tmp/w3c3/.bak");

    // 1) Happy path
    let mut calls = Vec::new();
    promote_overwriting_target_with(&staging, &target, &backup, &mut |from, to| {
        calls.push((from.to_path_buf(), to.to_path_buf()));
        Ok(())
    })
    .expect("happy path ok");
    assert_eq!(
        calls,
        vec![
            (target.clone(), backup.clone()),
            (staging.clone(), target.clone())
        ]
    );

    // 2) Backup rename fails
    let err_bak = promote_overwriting_target_with(&staging, &target, &backup, &mut |_, _| {
        Err(io::Error::new(io::ErrorKind::PermissionDenied, "bak fail"))
    })
    .expect_err("backup failure must err");
    assert!(
        err_bak.contains("backup existing export target"),
        "{err_bak}"
    );

    // 3) Promote fails, rollback succeeds
    let mut step = 0usize;
    let err_rb_ok = promote_overwriting_target_with(&staging, &target, &backup, &mut |_, _| {
        step += 1;
        match step {
            1 => Ok(()),
            2 => Err(io::Error::other("swap fail")),
            3 => Ok(()),
            _ => panic!("unexpected step {step}"),
        }
    })
    .expect_err("swap failure must err");
    assert!(err_rb_ok.contains("(rolled back)"), "{err_rb_ok}");

    // 4) Promote fails, rollback fails
    let mut step2 = 0usize;
    let err_rb_fail = promote_overwriting_target_with(&staging, &target, &backup, &mut |_, _| {
        step2 += 1;
        match step2 {
            1 => Ok(()),
            2 => Err(io::Error::other("swap fail 2")),
            3 => Err(io::Error::other("rb fail 2")),
            _ => panic!("unexpected step {step2}"),
        }
    })
    .expect_err("double failure must err");
    assert!(
        err_rb_fail.contains("manual recovery required"),
        "{err_rb_fail}"
    );
}

#[test]
fn w3c3_stage_and_promote_covers_overwrite_false_and_true_and_boundary_guards() {
    let dir = DirGuard::new("stage-overwrite");
    let dst_root = dir.0.join("out");
    let final_dir = dst_root.join("my-skill");
    fs::create_dir_all(&final_dir).unwrap();
    fs::write(final_dir.join("SKILL.md"), b"old content").unwrap();

    let planned = vec![("SKILL.md".to_string(), b"# New Skill\n".to_vec())];

    // overwrite=false rejects existing dir
    let err_exists = stage_and_promote_declarative_export(&dst_root, &final_dir, &planned, false)
        .expect_err("existing dir without overwrite must fail");
    assert!(err_exists.contains("already exists"), "{err_exists}");

    // overwrite=true replaces atomically and cleans up backup
    let written = stage_and_promote_declarative_export(&dst_root, &final_dir, &planned, true)
        .expect("overwrite should succeed");
    assert_eq!(written, vec!["SKILL.md".to_string()]);
    assert_eq!(
        fs::read_to_string(final_dir.join("SKILL.md")).unwrap(),
        "# New Skill\n"
    );

    // Check forbidden export boundaries
    let src_dir = dir.0.join("installed");
    for bad in [
        dir.0.join("QM/out"),
        dir.0.join(".novel/out"),
        dir.0.join("user-assets/out"),
        dir.0.join(".gemini/config/config.json"),
        src_dir.clone(),
        src_dir.join("nested"),
    ] {
        assert!(
            check_declarative_export_target_boundary(&bad, &src_dir).is_err(),
            "expected deny for {}",
            bad.display()
        );
    }
}

#[test]
fn w3c3_export_declarative_rejects_untrusted_bundle_without_receipt() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    let dir = DirGuard::new("untrusted-export");
    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&dir.0).expect("grant temp dir");

    let installed = dir
        .0
        .join(".niko-buddy/user-assets/skill_bundle/demo/1.0.0");
    let skill_md = installed.join("skills/demo/skill.md");
    fs::create_dir_all(skill_md.parent().unwrap()).unwrap();
    let content = b"# Demo\n";
    fs::write(&skill_md, content).unwrap();
    let arch = crate::canon::archive::build_manifest(&installed.join("skills")).unwrap();
    let manifest = super::super::skill_bundle_manifest::SkillBundleManifest {
        schema: super::super::skill_bundle_manifest::SKILL_BUNDLE_SCHEMA.to_string(),
        schema_version: super::super::skill_bundle_manifest::SKILL_BUNDLE_SCHEMA_VERSION,
        id: "demo".to_string(),
        name: "Demo".to_string(),
        version: "1.0.0".to_string(),
        content_hash: arch.content_digest,
        source: "test".to_string(),
        // Even if manifest claims "reviewed", missing receipt must fail closed!
        trust_level: SKILL_BUNDLE_TRUST_REVIEWED.to_string(),
        min_nb_version: "1.0.0".to_string(),
        deps: vec![],
        allowlist: super::super::skill_bundle_manifest::SkillBundleAllowlist {
            readable_state: vec![],
            writable_artifacts: vec![],
        },
        files: vec![super::super::skill_bundle_manifest::BundleFileRef {
            path: "skills/demo/skill.md".to_string(),
            hash: crate::canon::archive::block_hash(content),
            size: content.len() as u64,
        }],
    };
    fs::write(
        installed.join(super::super::skill_bundle_manifest::SKILL_BUNDLE_MANIFEST_FILE),
        serde_json::to_vec_pretty(&manifest).unwrap(),
    )
    .unwrap();

    let out = dir.0.join("exported");
    let err = export_declarative_skill_md_impl(
        &installed.to_string_lossy(),
        &out.to_string_lossy(),
        None,
        false,
    )
    .expect_err("bundle without verified receipt must be refused");
    assert!(err.contains("refusing to export untrusted bundle"), "{err}");
}

fn write_bundle_with_receipt(installed: &Path, files: &[(&str, &[u8])]) {
    for (rel, bytes) in files {
        let full = installed.join(rel);
        fs::create_dir_all(full.parent().unwrap()).unwrap();
        fs::write(&full, bytes).unwrap();
    }
    let arch = crate::canon::archive::build_manifest(&installed.join("skills")).unwrap();
    let manifest_files = files
        .iter()
        .map(
            |(rel, bytes)| super::super::skill_bundle_manifest::BundleFileRef {
                path: (*rel).to_string(),
                hash: crate::canon::archive::block_hash(bytes),
                size: bytes.len() as u64,
            },
        )
        .collect();
    let manifest = super::super::skill_bundle_manifest::SkillBundleManifest {
        schema: super::super::skill_bundle_manifest::SKILL_BUNDLE_SCHEMA.to_string(),
        schema_version: super::super::skill_bundle_manifest::SKILL_BUNDLE_SCHEMA_VERSION,
        id: "demo".to_string(),
        name: "Demo".to_string(),
        version: "1.0.0".to_string(),
        content_hash: arch.content_digest.clone(),
        source: "test".to_string(),
        trust_level: SKILL_BUNDLE_TRUST_REVIEWED.to_string(),
        min_nb_version: "1.0.0".to_string(),
        deps: vec![],
        allowlist: super::super::skill_bundle_manifest::SkillBundleAllowlist {
            readable_state: vec![],
            writable_artifacts: vec![],
        },
        files: manifest_files,
    };
    let manifest_bytes = serde_json::to_vec_pretty(&manifest).unwrap();
    fs::write(
        installed.join(super::super::skill_bundle_manifest::SKILL_BUNDLE_MANIFEST_FILE),
        &manifest_bytes,
    )
    .unwrap();
    let receipt = super::super::skill_bundle_manifest::SkillBundleReviewReceipt {
        schema: super::super::skill_bundle_manifest::SKILL_BUNDLE_REVIEW_SCHEMA.to_string(),
        schema_version: super::super::skill_bundle_manifest::SKILL_BUNDLE_REVIEW_SCHEMA_VERSION,
        bundle_id: "demo".to_string(),
        bundle_version: "1.0.0".to_string(),
        trust_level: SKILL_BUNDLE_TRUST_REVIEWED.to_string(),
        content_hash: arch.content_digest,
        manifest_sha256: manifest_sha256_of(&manifest_bytes),
        reviewed_at: "2026-01-01T00:00:00Z".to_string(),
        reviewer_note: None,
    };
    fs::write(
        installed.join(super::super::skill_bundle_manifest::SKILL_BUNDLE_REVIEW_RECEIPT_FILE),
        serde_json::to_vec_pretty(&receipt).unwrap(),
    )
    .unwrap();
}

#[test]
fn w3c4_stage_cleanup_on_write_error_and_verified_bundle_missing_skill_md() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    let dir = DirGuard::new("w3c4-stage-cleanup");
    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&dir.0).expect("grant temp dir");

    // 1) Cross-platform write_entries_to failure hits L348 AND L375 (remove_quietly staging)
    let dst_root = dir.0.join("out");
    let final_dir = dst_root.join("demo");
    let colliding_entries = vec![
        ("collision".to_string(), b"file".to_vec()),
        ("collision/child.md".to_string(), b"child".to_vec()),
    ];
    let err_write =
        stage_and_promote_declarative_export(&dst_root, &final_dir, &colliding_entries, false)
            .expect_err("colliding file/dir entries must fail write_entries_to");
    assert!(!err_write.is_empty());
    let leftovers: Vec<_> = fs::read_dir(&dst_root)
        .unwrap()
        .filter_map(|e| e.ok())
        .filter(|e| {
            e.file_name()
                .to_string_lossy()
                .starts_with(".nbskill-export-stage-")
        })
        .collect();
    assert!(leftovers.is_empty(), "staging dir must be cleaned up");

    // 2) Verified bundle with receipt but missing primary SKILL.md -> hits L435 Err
    let installed = dir.0.join("installed-no-skill-md");
    write_bundle_with_receipt(&installed, &[("skills/demo/notes.md", b"# Notes\n")]);
    let err_missing = export_declarative_skill_md_impl(
        &installed.to_string_lossy(),
        &dir.0.join("exported").to_string_lossy(),
        None,
        false,
    )
    .expect_err("bundle missing primary SKILL.md must fail");
    assert!(
        err_missing.contains("missing primary SKILL.md"),
        "{err_missing}"
    );
}

#[cfg(unix)]
#[test]
fn w3c4_unix_symlink_ancestors_and_unreadable_dst_root() {
    use std::os::unix::fs::{symlink, PermissionsExt};

    let _serial = crate::tauri_test_harness::global_test_serial();
    let dir = DirGuard::new("w3c4-unix");
    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&dir.0).expect("grant temp dir");

    let real_src = dir.0.join("real-src");
    write_bundle_with_receipt(&real_src, &[("skills/demo/SKILL.md", b"# Demo\n")]);
    let link_src = dir.0.join("link-src");
    symlink(&real_src, &link_src).unwrap();

    // Symlink installed_dir rejected at L394
    let err_src = export_declarative_skill_md_impl(
        &link_src.to_string_lossy(),
        &dir.0.join("out-ok").to_string_lossy(),
        None,
        false,
    )
    .expect_err("symlink installed_dir must fail");
    assert!(!err_src.is_empty());

    // Symlink dest_root rejected at L412
    let real_dst = dir.0.join("real-dst");
    fs::create_dir_all(&real_dst).unwrap();
    let link_dst = dir.0.join("link-dst");
    symlink(&real_dst, &link_dst).unwrap();
    let err_dst = export_declarative_skill_md_impl(
        &real_src.to_string_lossy(),
        &link_dst.to_string_lossy(),
        None,
        false,
    )
    .expect_err("symlink dest_root must fail");
    assert!(!err_dst.is_empty());

    // Non-root chmod 0o000 probe on dst_root triggers L337 symlink_metadata EACCES
    let locked = dir.0.join("locked-dst");
    fs::create_dir_all(&locked).unwrap();
    struct RestoreMode(PathBuf, u32);
    impl Drop for RestoreMode {
        fn drop(&mut self) {
            let _ = fs::set_permissions(&self.0, fs::Permissions::from_mode(self.1));
        }
    }
    let orig_mode = fs::metadata(&locked).unwrap().permissions().mode();
    let _restore = RestoreMode(locked.clone(), orig_mode);
    fs::set_permissions(&locked, fs::Permissions::from_mode(0o000)).unwrap();
    if fs::symlink_metadata(locked.join("probe")).is_err_and(|e| e.kind() != ErrorKind::NotFound) {
        let planned = vec![("SKILL.md".to_string(), b"# Demo\n".to_vec())];
        let err_meta =
            stage_and_promote_declarative_export(&locked, &locked.join("demo"), &planned, false)
                .expect_err("unsearchable dst_root must fail");
        assert!(
            err_meta.contains("failed to inspect export target"),
            "{err_meta}"
        );
    }
}
