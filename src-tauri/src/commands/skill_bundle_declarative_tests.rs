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
