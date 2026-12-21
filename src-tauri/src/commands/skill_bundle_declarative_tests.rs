// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use std::io;
use std::path::PathBuf;

#[test]
fn def_w2_026_promote_rollback_success_reports_rolled_back() {
    let staging = PathBuf::from("/tmp/export/.nbskill-export-stage-1");
    let target = PathBuf::from("/tmp/export/demo");
    let backup = PathBuf::from("/tmp/export/.nbskill-export-backup-1");
    let mut step = 0usize;

    let err = promote_overwriting_target_with(&staging, &target, &backup, &mut |from, to| {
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

    let err = promote_overwriting_target_with(&staging, &target, &backup, &mut |_, _| {
        step += 1;
        match step {
            1 => Ok(()),
            2 => Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "promote locked",
            )),
            3 => Err(io::Error::other("rollback disk full")),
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

#[test]
fn select_skill_id_and_read_utf8_markdown_and_boundary_checks() {
    use super::super::skill_bundle_manifest::{
        BundleFileRef, SkillBundleAllowlist, SkillBundleManifest,
    };

    let mk_verified = |skill_ids: Vec<&str>| VerifiedInstalledBundle {
        manifest: SkillBundleManifest {
            schema: "niko-buddy-skill-bundle".to_string(),
            schema_version: 1,
            id: "demo".to_string(),
            name: "Demo".to_string(),
            version: "1.0.0".to_string(),
            content_hash: "abc".to_string(),
            source: "test".to_string(),
            trust_level: "reviewed".to_string(),
            min_nb_version: "0.0.0".to_string(),
            deps: vec![],
            allowlist: SkillBundleAllowlist {
                readable_state: vec![],
                writable_artifacts: vec![],
            },
            files: vec![BundleFileRef {
                path: "skills/a/SKILL.md".to_string(),
                hash: "h".to_string(),
                size: 1,
            }],
        },
        manifest_sha256: "m".to_string(),
        content_hash: "c".to_string(),
        skill_ids: skill_ids.into_iter().map(String::from).collect(),
    };

    assert_eq!(select_skill_id(&mk_verified(vec!["a"]), None).unwrap(), "a");
    assert!(select_skill_id(&mk_verified(vec![]), None).is_err());
    assert!(select_skill_id(&mk_verified(vec!["a", "b"]), None).is_err());
    assert_eq!(
        select_skill_id(&mk_verified(vec!["a", "b"]), Some(" b ")).unwrap(),
        "b"
    );
    assert!(select_skill_id(&mk_verified(vec!["a"]), Some("missing")).is_err());
    assert!(select_skill_id(&mk_verified(vec!["a"]), Some("../bad")).is_err());

    let tmp = std::env::temp_dir().join(format!(
        "nb-sbd-test-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    fs::create_dir_all(&tmp).unwrap();
    fs::write(tmp.join("ok.md"), "hello").unwrap();
    fs::write(tmp.join("bad_utf8.md"), [0xff, 0xfe]).unwrap();
    fs::write(tmp.join("nul.md"), b"a\0b").unwrap();

    assert_eq!(
        read_utf8_markdown_no_nul(&tmp, "ok.md", "doc").unwrap(),
        "hello"
    );
    assert!(read_utf8_markdown_no_nul(&tmp, "missing.md", "doc").is_err());
    assert!(read_utf8_markdown_no_nul(&tmp, "bad_utf8.md", "doc").is_err());
    assert!(read_utf8_markdown_no_nul(&tmp, "nul.md", "doc").is_err());

    let src = tmp.join("installed");
    let ok_dst = tmp.join("export_out");
    assert!(check_declarative_export_target_boundary(&ok_dst, &src).is_ok());
    assert!(check_declarative_export_target_boundary(&src.join("sub"), &src).is_err());
    assert!(check_declarative_export_target_boundary(&tmp.join("QM").join("out"), &src).is_err());
    assert!(check_declarative_export_target_boundary(
        &tmp.join(".gemini").join("config.json"),
        &src
    )
    .is_err());

    let _ = fs::remove_dir_all(&tmp);
}

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(prefix: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "{prefix}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn make_verified_bundle(paths: Vec<String>) -> VerifiedInstalledBundle {
    use super::super::skill_bundle_manifest::{
        BundleFileRef, SkillBundleAllowlist, SkillBundleManifest,
    };
    VerifiedInstalledBundle {
        manifest: SkillBundleManifest {
            schema: "niko-buddy-skill-bundle".to_string(),
            schema_version: 1,
            id: "demo".to_string(),
            name: "Demo".to_string(),
            version: "1.0.0".to_string(),
            content_hash: "abc".to_string(),
            source: "test".to_string(),
            trust_level: "reviewed".to_string(),
            min_nb_version: "0.0.0".to_string(),
            deps: vec![],
            allowlist: SkillBundleAllowlist {
                readable_state: vec![],
                writable_artifacts: vec![],
            },
            files: paths
                .into_iter()
                .map(|path| BundleFileRef {
                    path,
                    hash: "h".to_string(),
                    size: 1,
                })
                .collect(),
        },
        manifest_sha256: "m".to_string(),
        content_hash: "c".to_string(),
        skill_ids: vec!["a".to_string()],
    }
}

fn assert_plan_err_contains(res: Result<DeclarativeExportPlan, String>, needle: &str) {
    match res {
        Ok(_) => panic!("expected Err containing '{needle}', got Ok"),
        Err(err) => assert!(
            err.contains(needle),
            "expected Err containing '{needle}', got: {err}"
        ),
    }
}

#[test]
fn collect_declarative_export_files_covers_validation_and_limits() {
    let guard = TempDirGuard::new("nb-sbd-collect");
    let skill_dir = guard.0.join("skills").join("a");
    fs::create_dir_all(&skill_dir).unwrap();

    // Missing primary SKILL.md (line 185)
    assert_plan_err_contains(
        collect_declarative_export_files(
            &guard.0,
            &make_verified_bundle(vec!["skills/a/note.txt".into()]),
            "a",
            "a",
        ),
        "missing primary SKILL.md",
    );

    // Ambiguous primary SKILL.md + skill.md (line 190)
    assert_plan_err_contains(
        collect_declarative_export_files(
            &guard.0,
            &make_verified_bundle(vec!["skills/a/SKILL.md".into(), "skills/a/skill.md".into()]),
            "a",
            "a",
        ),
        "ambiguous primary skill markdown",
    );

    // Missing primary file on disk (line 197)
    assert_plan_err_contains(
        collect_declarative_export_files(
            &guard.0,
            &make_verified_bundle(vec!["skills/a/SKILL.md".into()]),
            "a",
            "a",
        ),
        "read 'skills/a/SKILL.md' failed",
    );

    // Invalid exported slug fails render_sanitized_skill_md (line 205)
    fs::write(skill_dir.join("SKILL.md"), "# Demo\n").unwrap();
    assert_plan_err_contains(
        collect_declarative_export_files(
            &guard.0,
            &make_verified_bundle(vec!["skills/a/SKILL.md".into()]),
            "a",
            "bad slug!",
        ),
        "skill",
    );

    // Oversized SKILL.md exceeds MAX_DECLARATIVE_EXPORT_BYTES (line 214)
    let big = "x".repeat((MAX_DECLARATIVE_EXPORT_BYTES as usize) + 1024);
    fs::write(skill_dir.join("SKILL.md"), &big).unwrap();
    assert_plan_err_contains(
        collect_declarative_export_files(
            &guard.0,
            &make_verified_bundle(vec!["skills/a/SKILL.md".into()]),
            "a",
            "a",
        ),
        "MAX_DECLARATIVE_EXPORT_BYTES",
    );

    // Restore small SKILL.md; test forbidden entry, bad segment, collision, missing ref
    fs::write(skill_dir.join("SKILL.md"), "# Small\n").unwrap();
    assert_plan_err_contains(
        collect_declarative_export_files(
            &guard.0,
            &make_verified_bundle(vec![
                "skills/a/SKILL.md".into(),
                "skills/a/hooks.json".into(),
            ]),
            "a",
            "a",
        ),
        "forbidden executable or hooks entry",
    );
    assert_plan_err_contains(
        collect_declarative_export_files(
            &guard.0,
            &make_verified_bundle(vec![
                "skills/a/SKILL.md".into(),
                "skills/a/../bad.md".into(),
            ]),
            "a",
            "a",
        ),
        "invalid reference path",
    );
    fs::write(skill_dir.join("Ref.md"), "# Ref\n").unwrap();
    assert_plan_err_contains(
        collect_declarative_export_files(
            &guard.0,
            &make_verified_bundle(vec![
                "skills/a/SKILL.md".into(),
                "skills/a/Ref.md".into(),
                "skills/a/ref.md".into(),
            ]),
            "a",
            "a",
        ),
        "case-insensitive path collision",
    );
    assert_plan_err_contains(
        collect_declarative_export_files(
            &guard.0,
            &make_verified_bundle(vec![
                "skills/a/SKILL.md".into(),
                "skills/a/missing.md".into(),
            ]),
            "a",
            "a",
        ),
        "read 'skills/a/missing.md' failed",
    );

    // Too many reference files >= MAX_DECLARATIVE_EXPORT_FILES (line 250)
    let mut many_paths = vec!["skills/a/SKILL.md".to_string()];
    for i in 0..MAX_DECLARATIVE_EXPORT_FILES {
        let name = format!("r{i}.md");
        fs::write(skill_dir.join(&name), "ok").unwrap();
        many_paths.push(format!("skills/a/{name}"));
    }
    assert_plan_err_contains(
        collect_declarative_export_files(&guard.0, &make_verified_bundle(many_paths), "a", "a"),
        "MAX_DECLARATIVE_EXPORT_FILES",
    );

    // Cumulative bytes exceed MAX_DECLARATIVE_EXPORT_BYTES (line 256)
    fs::write(skill_dir.join("huge.md"), &big).unwrap();
    assert_plan_err_contains(
        collect_declarative_export_files(
            &guard.0,
            &make_verified_bundle(vec!["skills/a/SKILL.md".into(), "skills/a/huge.md".into()]),
            "a",
            "a",
        ),
        "MAX_DECLARATIVE_EXPORT_BYTES",
    );
}

#[test]
fn promote_stage_and_impl_cover_error_branches() {
    let staging = PathBuf::from("/tmp/export/.nbskill-export-stage-3");
    let target = PathBuf::from("/tmp/export/demo");
    let backup = PathBuf::from("/tmp/export/.nbskill-export-backup-3");

    // Step 1 (backup rename) failure (line 283)
    let err = promote_overwriting_target_with(&staging, &target, &backup, &mut |_, _| {
        Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "backup denied",
        ))
    })
    .expect_err("backup rename failure must return Err");
    assert!(err.contains("backup existing export target"), "got: {err}");

    let guard = TempDirGuard::new("nb-sbd-stage");
    let planned = vec![("SKILL.md".to_string(), b"# Demo\n".to_vec())];

    // dst_root under regular file -> create_dir_all fails (line 313)
    let blocker = guard.0.join("blocker");
    fs::write(&blocker, b"not a dir").unwrap();
    let bad_dst = blocker.join("nested");
    let err = stage_and_promote_declarative_export(&bad_dst, &bad_dst.join("a"), &planned, false)
        .expect_err("dst_root under file must fail");
    assert!(
        err.to_ascii_lowercase().contains("not a directory"),
        "got: {err}"
    );

    // existing target is regular file -> !meta.is_dir() (line 325)
    let dst_root = guard.0.join("dst");
    fs::create_dir_all(&dst_root).unwrap();
    let file_target = dst_root.join("a");
    fs::write(&file_target, b"file").unwrap();
    let err = stage_and_promote_declarative_export(&dst_root, &file_target, &planned, true)
        .expect_err("file target must fail");
    assert!(err.contains("not a directory"), "got: {err}");

    // Relative paths rejected early (lines 389-390)
    assert!(export_declarative_skill_md_impl(
        "relative/src",
        &dst_root.to_string_lossy(),
        None,
        false
    )
    .is_err());
    assert!(export_declarative_skill_md_impl(
        &dst_root.to_string_lossy(),
        "relative/dst",
        None,
        false
    )
    .is_err());
}

#[cfg(unix)]
#[test]
fn stage_and_promote_unix_symlink_and_readonly_branches() {
    use std::os::unix::fs::{symlink, PermissionsExt};

    let guard = TempDirGuard::new("nb-sbd-unix");
    let planned = vec![("SKILL.md".to_string(), b"# Demo\n".to_vec())];
    let real_dir = guard.0.join("real");
    fs::create_dir_all(&real_dir).unwrap();
    let link_dir = guard.0.join("link");
    symlink(&real_dir, &link_dir).unwrap();

    // Symlinked dst_root rejected before create_dir_all (line 309)
    assert!(
        stage_and_promote_declarative_export(&link_dir, &link_dir.join("a"), &planned, false)
            .is_err()
    );

    // Symlinked export target rejected (line 319)
    let sym_target = real_dir.join("sym_target");
    let other_dir = guard.0.join("other");
    fs::create_dir_all(&other_dir).unwrap();
    symlink(&other_dir, &sym_target).unwrap();
    assert!(stage_and_promote_declarative_export(&real_dir, &sym_target, &planned, true).is_err());

    // Read-only dst_root blocks staging write & triggers cleanup (lines 351, 378)
    let ro_dir = guard.0.join("readonly");
    fs::create_dir_all(&ro_dir).unwrap();
    let orig_mode = fs::metadata(&ro_dir).unwrap().permissions().mode();
    fs::set_permissions(&ro_dir, fs::Permissions::from_mode(0o555)).unwrap();
    let res = stage_and_promote_declarative_export(&ro_dir, &ro_dir.join("a"), &planned, false);
    fs::set_permissions(&ro_dir, fs::Permissions::from_mode(orig_mode)).unwrap();
    // On non-root Unix this exercises write_entries_to failure & staging cleanup (lines 351, 378);
    // running as root may legitimately bypass 0o555.
    if let Err(err) = res {
        assert!(!err.is_empty());
    }
}
