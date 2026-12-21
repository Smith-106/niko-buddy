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
