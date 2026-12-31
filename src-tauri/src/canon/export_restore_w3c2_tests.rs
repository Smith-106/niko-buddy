// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use std::io::Write;

use sha2::{Digest, Sha256};
use zip::{ZipArchive, ZipWriter};

use super::*;

fn w3c2_restore_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "nb-w3c2-export-restore-{tag}-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    fs::create_dir_all(&dir).unwrap();
    dir
}

#[test]
fn w3c2_read_sanitize_and_stage_archive_error_paths() {
    let base = w3c2_restore_dir("errs");
    let staging = base.join("staging");

    // Non-sanitized file missing -> read error.
    assert!(read_and_sanitize_canon_entry("wiki/doc.md", &base.join("missing.md")).is_err());

    // Sanitized JSONL path hits canon_entry_sanitize_kind .jsonl branch.
    let jsonl_path = base.join("events.jsonl");
    fs::write(&jsonl_path, b"{\"ok\":true}\n").unwrap();
    assert_eq!(
        canon_entry_sanitize_kind("status/events.jsonl"),
        Some(CanonSanitizeKind::Jsonl)
    );
    assert_eq!(
        canon_entry_sanitize_kind("drafts/log.jsonl"),
        Some(CanonSanitizeKind::Jsonl)
    );
    assert_eq!(
        canon_entry_sanitize_kind("snapshots/s.jsonl"),
        Some(CanonSanitizeKind::Jsonl)
    );
    let out = read_and_sanitize_canon_entry("status/events.jsonl", &jsonl_path).unwrap();
    assert!(String::from_utf8_lossy(&out).contains("ok"));

    // Corrupt JSON in staged status/ causes sanitize_staged_canon_files to return Err.
    let bad_status = staging.join("status/status.json");
    fs::create_dir_all(bad_status.parent().unwrap()).unwrap();
    fs::write(&bad_status, b"{corrupt").unwrap();
    assert!(sanitize_staged_canon_files(&staging).is_err());

    // compare_container_checksum fails on missing zip.
    assert!(compare_container_checksum(&base.join("nope.zip"), None).is_err());

    // Zip with corrupt manifest JSON fails stage_verified_archive.
    let zip_path = base.join("bad-manifest.zip");
    {
        let mut zw = ZipWriter::new(fs::File::create(&zip_path).unwrap());
        let opts = super::super::export_fs::base_opts();
        zw.start_file("manifest.json", opts).unwrap();
        zw.write_all(b"{not-json").unwrap();
        zw.finish().unwrap();
    }
    let hex = stream_file_sha256(&zip_path).unwrap();
    let mut warnings = Vec::new();
    let mut verified = None;
    let err = stage_verified_archive(
        &StageArchiveParams {
            on_progress: None,
            zip_path: &zip_path,
            staging_root: &base.join("st2"),
            expected_checksum: Some(&hex),
            passphrase: None,
            allow_unverified_container: false,
        },
        &mut warnings,
        &mut verified,
    )
    .err()
    .expect("corrupt manifest must fail");
    assert!(err.contains("manifest.json"), "{err}");

    // Zip with content digest mismatch fails stage_verified_archive.
    let zip_mismatch = base.join("digest-mismatch.zip");
    {
        let mut zw = ZipWriter::new(fs::File::create(&zip_mismatch).unwrap());
        let opts = super::super::export_fs::base_opts();
        zw.start_file("status/status.json", opts).unwrap();
        zw.write_all(br#"{"ok":1}"#).unwrap();
        let bad_manifest = serde_json::json!({
            "kind": MANIFEST_KIND,
            "format_version": FORMAT_VERSION,
            "created_at": "2026-12-20T00:00:00Z",
            "app_version": "2.49.0",
            "project_name": "p",
            "components": {
                "status": true,
                "drafts": false,
                "canon_lancedb": false,
                "wiki": false,
                "snapshots": false,
                "qm_drafts": false,
                "root_docs": false
            },
            "file_count": 1,
            "content_sha256": super::super::export_fs::hex(&Sha256::digest(b"wrong"))
        });
        zw.start_file("manifest.json", opts).unwrap();
        zw.write_all(bad_manifest.to_string().as_bytes()).unwrap();
        zw.finish().unwrap();
    }
    let hex2 = stream_file_sha256(&zip_mismatch).unwrap();
    let err2 = stage_verified_archive(
        &StageArchiveParams {
            on_progress: None,
            zip_path: &zip_mismatch,
            staging_root: &base.join("st3"),
            expected_checksum: Some(&hex2),
            passphrase: None,
            allow_unverified_container: false,
        },
        &mut warnings,
        &mut verified,
    )
    .err()
    .expect("digest mismatch must fail");
    assert!(err2.contains("内容摘要校验失败"), "{err2}");

    let _ = fs::remove_dir_all(&base);
}

#[test]
fn w3c2_count_entries_covers_root_docs_and_finalize_warns_on_dir_as_file_aside() {
    let entries = vec![
        ("root-docs/soul.md".to_string(), PathBuf::from("soul.md")),
        (
            "status/status.json".to_string(),
            PathBuf::from("status.json"),
        ),
        ("drafts/d.json".to_string(), PathBuf::from("d.json")),
        ("qm-drafts/q.md".to_string(), PathBuf::from("q.md")),
        ("canon-lancedb/a".to_string(), PathBuf::from("a")),
        ("wiki/w.md".to_string(), PathBuf::from("w.md")),
        ("snapshots/s.json".to_string(), PathBuf::from("s.json")),
    ];
    let counts = count_entries_by_component(&entries);
    assert_eq!(counts.root_docs, 1);
    assert_eq!(counts.status, 1);
    assert_eq!(counts.drafts, 1);
    assert_eq!(counts.qm_drafts, 1);
    assert_eq!(counts.canon_lancedb, 1);
    assert_eq!(counts.wiki, 1);
    assert_eq!(counts.snapshots, 1);

    // finalize_phase2a_cleanup: non-NotFound cleanup error emits warning instead of aborting.
    let base = w3c2_restore_dir("cleanup-warn");
    let aside_dir = base.join("aside-is-dir");
    fs::create_dir_all(&aside_dir).unwrap();
    let swapped = vec![SwappedComponent {
        kind: RestoreComponentKind::Status,
        staged: base.join("staged"),
        current: base.join("cur"),
        aside: aside_dir,
        existed_before: true,
    }];
    let mut warnings = Vec::new();
    let outcome = finalize_phase2a_cleanup(&swapped, &mut warnings);
    assert!(outcome.error.is_none());
    assert!(outcome.restored_status);
    assert_eq!(warnings.len(), 1);
    assert!(warnings[0].contains("清理旧副本"));
    let _ = fs::remove_dir_all(&base);
}

#[cfg(unix)]
#[test]
fn w3c2_unix_symlink_ancestor_aborts_build_and_validate_replace_plan() {
    let base = w3c2_restore_dir("sym-anc");
    let ext = base.join("ext");
    let proj = base.join("proj");
    let staging = base.join("staging");
    fs::create_dir_all(&ext).unwrap();
    fs::create_dir_all(&proj).unwrap();
    fs::create_dir_all(staging.join("status")).unwrap();
    fs::write(staging.join("status/status.json"), b"{}").unwrap();

    // Symlinked intermediate dir inside project so backups_root itself is non-existent child.
    let link_parent = proj.join("sym-parent");
    std::os::unix::fs::symlink(&ext, &link_parent).unwrap();
    let backups_under_link = link_parent.join("backups");
    let res = build_replace_plan(
        &ManifestComponents {
            status: true,
            ..Default::default()
        },
        &staging,
        &proj,
        &backups_under_link,
        "s1",
    );
    assert!(
        res.is_err(),
        "symlink ancestor must abort build_replace_plan"
    );

    // validate_and_materialize_replace_plan rejects symlinked aside ancestor.
    let plan = vec![(
        RestoreComponentKind::Status,
        staging.join("status/status.json"),
        proj.join(".novel/status.json"),
        link_parent.join("aside-status.json"),
    )];
    let vres = validate_and_materialize_replace_plan(&proj, &proj.join("backups"), &plan);
    let err = vres.unwrap_err().error.unwrap();
    assert!(err.contains("备份回退路径"), "{err}");

    let _ = fs::remove_dir_all(&base);
}

#[test]
fn w3c4_extract_and_phase1_swap_error_paths() {
    let base = w3c4_restore_dir("extract-swap");

    // 1) extract_entries_to_staging: create_dir_all(parent) error when parent is a regular file.
    let zip_nested = base.join("nested.zip");
    {
        let mut zw = ZipWriter::new(fs::File::create(&zip_nested).unwrap());
        let opts = super::super::export_fs::base_opts();
        zw.start_file("status/a/b.json", opts).unwrap();
        zw.write_all(br#"{"ok":1}"#).unwrap();
        zw.finish().unwrap();
    }
    let st_parent_file = base.join("st-parent-file");
    fs::create_dir_all(st_parent_file.join("status")).unwrap();
    fs::write(st_parent_file.join("status/a"), b"blocker").unwrap();
    let params1 = StageArchiveParams {
        on_progress: None,
        zip_path: &zip_nested,
        staging_root: &st_parent_file,
        expected_checksum: None,
        passphrase: None,
        allow_unverified_container: true,
    };
    let mut archive1 = ZipArchive::new(fs::File::open(&zip_nested).unwrap()).unwrap();
    let names1 = vec!["status/a/b.json".to_string()];
    let mut warnings = Vec::new();
    let mut total = 0u64;
    let err_mkdir =
        extract_entries_to_staging(&mut archive1, &names1, &params1, &mut warnings, &mut total)
            .unwrap_err();
    assert!(err_mkdir.contains("创建目录"), "{err_mkdir}");

    // 2) extract_entries_to_staging: fs::write error when target path is an existing directory.
    let zip_flat = base.join("flat.zip");
    {
        let mut zw = ZipWriter::new(fs::File::create(&zip_flat).unwrap());
        let opts = super::super::export_fs::base_opts();
        zw.start_file("status/status.json", opts).unwrap();
        zw.write_all(br#"{"ok":1}"#).unwrap();
        zw.finish().unwrap();
    }
    let st_target_dir = base.join("st-target-dir");
    fs::create_dir_all(st_target_dir.join("status/status.json")).unwrap();
    let params2 = StageArchiveParams {
        zip_path: &zip_flat,
        staging_root: &st_target_dir,
        ..params1
    };
    let mut archive2 = ZipArchive::new(fs::File::open(&zip_flat).unwrap()).unwrap();
    let names2 = vec!["status/status.json".to_string()];
    let err_write =
        extract_entries_to_staging(&mut archive2, &names2, &params2, &mut warnings, &mut total)
            .unwrap_err();
    assert!(err_write.contains("写入暂存文件"), "{err_write}");

    // 3) execute_phase1_swaps_with_probe: create_dir_all(parent) fails when parent is regular file.
    let file_parent = base.join("cur-parent-file");
    fs::write(&file_parent, b"blocker").unwrap();
    let plan_mkdir = vec![(
        RestoreComponentKind::Status,
        base.join("staged"),
        file_parent.join("status.json"),
        base.join("aside"),
    )];
    let (swapped_m, err_m, rb_m) =
        execute_phase1_swaps_with_probe(plan_mkdir, &mut warnings, &mut |_, _| Ok(()), &mut |_| {
            Ok(false)
        });
    assert!(swapped_m.is_empty());
    assert!(rb_m.is_empty());
    assert!(err_m.unwrap().contains("创建目标父目录"));

    // 4) execute_phase1_swaps_with_probe: double failure (staged->current and aside->current).
    let cur_dir = base.join("cur-dir");
    fs::create_dir_all(&cur_dir).unwrap();
    let cur = cur_dir.join("status.json");
    let staged = base.join("staged2");
    let aside = base.join("aside2");
    let plan_rb = vec![(
        RestoreComponentKind::Status,
        staged.clone(),
        cur.clone(),
        aside.clone(),
    )];
    let (swapped_r, err_r, rb_r) = execute_phase1_swaps_with_probe(
        plan_rb,
        &mut warnings,
        &mut |from, to| {
            if from == cur && to == aside {
                Ok(())
            } else {
                Err(std::io::Error::other("injected rename failure"))
            }
        },
        &mut |_| Ok(true),
    );
    assert!(swapped_r.is_empty());
    assert!(err_r.unwrap().contains("就位新"));
    assert_eq!(rb_r.len(), 1);
    assert!(rb_r[0].contains("恢复"));

    let _ = fs::remove_dir_all(&base);
}

fn w3c4_restore_dir(tag: &str) -> PathBuf {
    w3c2_restore_dir(tag)
}

#[cfg(unix)]
#[test]
fn w3c4_unix_read_and_sanitize_error_paths() {
    use std::os::unix::fs::PermissionsExt;

    struct RestoreMode(PathBuf, u32);
    impl Drop for RestoreMode {
        fn drop(&mut self) {
            let _ = std::fs::set_permissions(&self.0, std::fs::Permissions::from_mode(self.1));
        }
    }

    let base = w3c4_restore_dir("unix-san");
    // Reading a directory as a strict JSON entry hits read_to_end EISDIR.
    let dir_entry = base.join("as-dir.json");
    std::fs::create_dir_all(&dir_entry).unwrap();
    assert!(crate::canon::export_restore::read_and_sanitize_canon_entry(
        "status/status.json",
        &dir_entry
    )
    .is_err());

    // Read-only staged JSON triggers sanitize_staged_canon_files write error (skip if root).
    let staging = base.join("staging");
    let st_file = staging.join("status/status.json");
    std::fs::create_dir_all(st_file.parent().unwrap()).unwrap();
    std::fs::write(&st_file, br#"{"ok":1}"#).unwrap();
    let orig_mode = std::fs::metadata(&st_file).unwrap().permissions().mode();
    let _guard = RestoreMode(st_file.clone(), orig_mode);
    std::fs::set_permissions(&st_file, std::fs::Permissions::from_mode(0o444)).unwrap();
    if std::fs::write(&st_file, br#"{"ok":1}"#).is_err() {
        let err = crate::canon::export_restore::sanitize_staged_canon_files(&staging).unwrap_err();
        assert!(
            err.contains("CANON_RESTORE_IO_ERROR")
                && (err.contains("failed to write sanitized staged file")
                    || err.contains("写入脱敏暂存文件")),
            "{err}"
        );
    }
    drop(_guard);
    let _ = std::fs::remove_dir_all(&base);
}

#[cfg(windows)]
#[test]
fn w3c5_win_junction_ancestor_aborts_build_and_validate_replace_plan() {
    let base = w3c2_restore_dir("win-junc-anc");
    let project = base.join("proj");
    let staging = base.join("staging");
    let outside = base.join("outside");
    fs::create_dir_all(&project).unwrap();
    fs::create_dir_all(staging.join("status")).unwrap();
    fs::create_dir_all(&outside).unwrap();
    fs::write(staging.join("status/status.json"), b"{}").unwrap();

    let link_parent = project.join("link-parent");
    let mk = std::process::Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(&link_parent)
        .arg(&outside)
        .status();
    if mk.is_ok_and(|s| s.success()) {
        let backups_root = link_parent.join("backups");
        let components = ManifestComponents {
            status: true,
            ..Default::default()
        };
        let build_err =
            match build_replace_plan(&components, &staging, &project, &backups_root, "w3c5") {
                Ok(_) => panic!("junction ancestor in backups_root must abort build_replace_plan"),
                Err(outcome) => outcome.error.unwrap_or_default(),
            };
        assert!(
            build_err.contains("祖先链含符号链接或重解析点"),
            "{build_err}"
        );

        let plan: Vec<PlannedSwap> = vec![(
            RestoreComponentKind::Status,
            staging.join("status/status.json"),
            project.join(STATUS_REL),
            backups_root.join(".t34c-old-status.json"),
        )];
        let val_err = match validate_and_materialize_replace_plan(&project, &backups_root, &plan) {
            Ok(()) => panic!("junction ancestor in aside must abort validate"),
            Err(outcome) => outcome.error.unwrap_or_default(),
        };
        assert!(val_err.contains("祖先链含符号链接或重解析点"), "{val_err}");

        let _ = fs::remove_dir(&link_parent);
    }
    let _ = fs::remove_dir_all(&base);
}
