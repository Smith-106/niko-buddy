use super::*;
use zip::write::SimpleFileOptions;

struct TempDirGuard {
    path: PathBuf,
}

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-w28-bak-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

#[test]
fn backup_dtos_debug_clone_and_serde_roundtrips() {
    let proj = ProjectBackupInfo {
        id: "p1".into(),
        path: "/tmp/p1".into(),
        name: "Book One".into(),
    };
    let proj_c = proj.clone();
    assert!(format!("{proj_c:?}").contains("Book One"));

    let exp_params: ExportParams = serde_json::from_value(serde_json::json!({
        "savePath": "/tmp/out.zip",
        "localStorageData": {"k": "v"},
        "projects": [{"id": "p1", "path": "/tmp/p1", "name": "Book One"}]
    }))
    .expect("parse ExportParams");
    assert!(format!("{:?}", exp_params.clone()).contains("/tmp/out.zip"));

    let exp_res = ExportResult {
        success: true,
        warnings: vec!["w".into()],
        file_count: 3,
        total_size: 42,
        error: None,
    };
    let exp_res_val = serde_json::to_value(exp_res.clone()).expect("ser ExportResult");
    assert_eq!(exp_res_val["fileCount"], 3);
    assert_eq!(exp_res_val["totalSize"], 42);
    assert!(format!("{exp_res:?}").contains("file_count"));

    let imp_params: ImportParams = serde_json::from_value(serde_json::json!({
        "zipPath": "/tmp/in.zip",
        "strategy": "selective",
        "projects": [{"id": "p1", "targetPath": "/tmp/dst"}]
    }))
    .expect("parse ImportParams");
    let imp_clone = imp_params.clone();
    assert!(format!("{imp_clone:?}").contains("Selective"));
    let rinfo = imp_clone.projects.expect("projects")[0].clone();
    assert!(format!("{rinfo:?}").contains("/tmp/dst"));

    let pres = ProjectRestoreResult {
        id: "p1".into(),
        path: "/tmp/dst".into(),
        name: "Book One".into(),
        success: false,
        error: Some("boom".into()),
    };
    let ires = ImportResult {
        success: false,
        app_state: Some(serde_json::json!({})),
        local_storage_data: None,
        projects: vec![pres.clone()],
        warnings: vec![],
        error: Some("err".into()),
    };
    assert!(format!("{ires:?}").contains("boom"));
    assert!(format!("{pres:?}").contains("p1"));
    let ires_val = serde_json::to_value(ires.clone()).expect("ser ImportResult");
    assert_eq!(ires_val["success"], false);

    let manifest = BackupManifest {
        backup_version: 1,
        credentials_included: false,
        created_at: "2026-01-01T00:00:00Z".into(),
        app_version: "1.0.0".into(),
        projects: vec![proj],
        entry_sha256: std::collections::BTreeMap::new(),
    };
    let manifest_c = manifest.clone();
    assert!(format!("{manifest_c:?}").contains("backup_version"));
    let m_bytes = serde_json::to_vec(&manifest).expect("ser manifest");
    let m_back: BackupManifest = serde_json::from_slice(&m_bytes).expect("de manifest");
    assert!(!m_back.credentials_included);

    let payload = BackupProgressPayload {
        operation: "export".into(),
        stage: "done".into(),
        current: 1,
        total: 1,
        message: "ok".into(),
    };
    assert!(format!("{:?}", payload.clone()).contains("export"));
    let p_val = serde_json::to_value(&payload).expect("ser progress");
    assert_eq!(p_val["stage"], "done");
}

#[test]
fn zip_helpers_path_validation_and_collect_restore_targets() {
    let tmp = TempDirGuard::new("helpers");
    assert_path_chain_has_no_symlink(Path::new(""), "空").expect("empty path ok");
    assert_path_chain_has_no_symlink(&tmp.path.join("a/b/c"), "不存在")
        .expect("nonexistent path ok");

    let canonical = tmp.path.canonicalize().expect("canon");
    assert_eq!(
        resolve_safe_zip_dest(&canonical, "prefix/", "prefix/").expect("empty rel"),
        None
    );
    assert!(resolve_safe_zip_dest(&canonical, "prefix//", "prefix/").is_err());
    assert!(resolve_safe_zip_dest(&canonical, "prefix/sub//", "prefix/")
        .expect_err("double trailing slash")
        .contains("非法空路径段"));
    assert!(resolve_safe_zip_dest(&canonical, "prefix/a\0b.txt", "prefix/").is_err());
    for git_bad in [
        "prefix/.GIT/config",
        "prefix/sub/.git/HEAD",
        "prefix/.git./x",
        "prefix/.git /x",
    ] {
        assert!(
            resolve_safe_zip_dest(&canonical, git_bad, "prefix/").is_err(),
            "must reject {git_bad}"
        );
    }
    let (dir_dest, is_dir) = resolve_safe_zip_dest(&canonical, "prefix/nested/", "prefix/")
        .expect("dir ok")
        .expect("some");
    assert!(is_dir);
    assert!(dir_dest.ends_with("nested"));

    // Local cancel flag cancels add_dir_to_zip immediately without touching global BACKUP_CANCEL.
    let src = tmp.path.join("src");
    fs::create_dir_all(src.join("sub")).expect("mkdir");
    fs::write(src.join("sub").join("a.txt"), b"hello").expect("write");
    let zpath = tmp.path.join("t.zip");
    {
        let mut file = fs::File::create(&zpath).expect("create");
        let mut z = ZipWriter::new(DynWriteSeek(&mut file));
        let mut fc = 0usize;
        let mut total = 0u64;
        let mut warns = Vec::new();
        let mut hashes = BTreeMap::new();
        let cancelled = AtomicBool::new(true);
        let err = add_dir_to_zip_with_hashes(
            &mut z,
            &src,
            "p",
            &mut fc,
            &mut total,
            &mut warns,
            &cancelled,
            &mut hashes,
        )
        .expect_err("cancelled");
        assert!(err.contains("取消"));

        let active = AtomicBool::new(false);
        add_dir_to_zip_with_hashes(
            &mut z,
            &src,
            "p",
            &mut fc,
            &mut total,
            &mut warns,
            &active,
            &mut hashes,
        )
        .expect("add ok");
        assert_eq!(fc, 1);
        z.add_directory("p/empty_dir/", SimpleFileOptions::default())
            .expect("add empty dir");
        z.finish().expect("finish");
    }

    let mut archive = zip::ZipArchive::new(fs::File::open(&zpath).expect("open")).expect("archive");
    assert_eq!(
        extract_file_from_zip(&mut archive, "p/sub/a.txt", 64).expect("found"),
        Some(b"hello".to_vec())
    );
    assert_eq!(
        extract_file_from_zip(&mut archive, "does-not-exist", 64).expect("absent"),
        None
    );

    // extract_dir_from_zip handles directory entries and rejects nonexistent target_dir.
    assert!(extract_dir_from_zip(&mut archive, "p/", &tmp.path.join("no-such-dir")).is_err());
    let dst = tmp.path.join("dst");
    fs::create_dir_all(&dst).expect("mkdir dst");
    let extracted = extract_dir_from_zip(&mut archive, "p/", &dst).expect("extract ok");
    assert_eq!(extracted, 1);
    assert!(dst.join("empty_dir").is_dir());

    // validate_restore_target_path & validate_and_prepare_restore_target error branches.
    assert!(validate_restore_target_path("   ")
        .expect_err("blank rejected")
        .contains("为空"));
    let blocking_file = tmp.path.join("blocker");
    fs::write(&blocking_file, b"f").expect("write blocker");
    assert!(
        validate_and_prepare_restore_target(&blocking_file.join("child").to_string_lossy())
            .is_err()
    );

    // collect_restore_targets covers Full, GlobalOnly, Selective(None), Selective(found & fallback name).
    let manifest_projects = vec![ProjectBackupInfo {
        id: "p1".into(),
        path: "/a".into(),
        name: "Alpha".into(),
    }];
    let full = collect_restore_targets(
        &ImportParams {
            zip_path: String::new(),
            strategy: ImportStrategy::Full,
            projects: None,
            allow_legacy_unverified: false,
            passphrase: None,
        },
        &manifest_projects,
    );
    assert_eq!(full, vec![("p1".into(), "/a".into(), "Alpha".into())]);

    let global_only = collect_restore_targets(
        &ImportParams {
            zip_path: String::new(),
            strategy: ImportStrategy::GlobalOnly,
            projects: None,
            allow_legacy_unverified: false,
            passphrase: None,
        },
        &manifest_projects,
    );
    assert!(global_only.is_empty());

    let sel_none = collect_restore_targets(
        &ImportParams {
            zip_path: String::new(),
            strategy: ImportStrategy::Selective,
            projects: None,
            allow_legacy_unverified: false,
            passphrase: None,
        },
        &manifest_projects,
    );
    assert!(sel_none.is_empty());

    let sel_mix = collect_restore_targets(
        &ImportParams {
            zip_path: String::new(),
            strategy: ImportStrategy::Selective,
            projects: Some(vec![
                ProjectRestoreInfo {
                    id: "p1".into(),
                    target_path: "/x".into(),
                },
                ProjectRestoreInfo {
                    id: "unknown".into(),
                    target_path: "/y".into(),
                },
            ]),
            allow_legacy_unverified: false,
            passphrase: None,
        },
        &manifest_projects,
    );
    assert_eq!(sel_mix[0].2, "Alpha");
    assert_eq!(sel_mix[1].2, "已恢复项目");
}

#[test]
fn export_packs_legacy_wiki_all_subdirs_top_files_and_warns_missing_project() {
    let _cancel_guard = super::tests::CANCEL_TEST_LOCK.blocking_lock();
    let tmp = TempDirGuard::new("export-full");
    let proj = tmp.path.join("legacy-proj");
    fs::create_dir_all(proj.join("wiki").join("nested")).expect("wiki");
    fs::write(proj.join("wiki").join("nested").join("p.md"), b"wiki").expect("w");
    for sub in PROJECT_SUBDIRS {
        fs::create_dir_all(proj.join(sub)).expect("sub");
        fs::write(proj.join(sub).join("data.txt"), sub.as_bytes()).expect("w");
    }
    for top in PROJECT_FILES {
        fs::write(proj.join(top), top.as_bytes()).expect("w");
    }
    let app_state = tmp.path.join("app-state.json");
    fs::write(&app_state, r#"{"lang":"zh"}"#).expect("state");
    let save_path = tmp.path.join("full.zip");

    let stages = std::sync::Mutex::new(Vec::new());
    let res = do_export_backup(
        ExportParams {
            save_path: save_path.to_string_lossy().to_string(),
            local_storage_data: serde_json::json!({"ui": "compact"}),
            projects: vec![
                ProjectBackupInfo {
                    id: "legacy".into(),
                    path: proj.to_string_lossy().to_string(),
                    name: "LegacyBook".into(),
                },
                ProjectBackupInfo {
                    id: "gone".into(),
                    path: tmp.path.join("missing-proj").to_string_lossy().to_string(),
                    name: "MissingBook".into(),
                },
            ],
            passphrase: None,
        },
        &app_state,
        |p| stages.lock().expect("stages lock").push(p.stage.clone()),
    )
    .expect("export ok");

    assert!(res.success);
    assert!(res.total_size > 0);
    assert!(res.file_count >= 8, "file_count={}", res.file_count);
    assert!(res.warnings.iter().any(|w| w.contains("MissingBook")));
    let stages = stages.into_inner().expect("stages inner");
    assert!(stages.contains(&"preparing".to_string()));
    assert!(stages.contains(&"collecting".to_string()));
    assert!(stages.contains(&"packing".to_string()));
    assert!(stages.contains(&"writing".to_string()));
    assert!(stages.contains(&"done".to_string()));

    // Invalid save_path parent triggers File::create error.
    let bad_save = tmp.path.join("no-parent").join("out.zip");
    assert!(do_export_backup(
        ExportParams {
            save_path: bad_save.to_string_lossy().to_string(),
            local_storage_data: serde_json::json!({}),
            projects: vec![],
            passphrase: None,
        },
        &app_state,
        |_| {},
    )
    .is_err());

    // Full import restores global app_state + local_storage + legacy project.
    let state_dir = tmp.path.join("restored-state");
    let full_zip = tmp.path.join("full-roundtrip.zip");
    let restored_proj = tmp.path.join("restored-legacy");
    do_export_backup(
        ExportParams {
            save_path: full_zip.to_string_lossy().to_string(),
            local_storage_data: serde_json::json!({"ok": true}),
            projects: vec![ProjectBackupInfo {
                id: "legacy".into(),
                path: proj.to_string_lossy().to_string(),
                name: "LegacyBook".into(),
            }],
            passphrase: None,
        },
        &app_state,
        |_| {},
    )
    .expect("re-export");

    let sel = do_import_backup(
        ImportParams {
            zip_path: full_zip.to_string_lossy().to_string(),
            strategy: ImportStrategy::Selective,
            projects: Some(vec![ProjectRestoreInfo {
                id: "legacy".into(),
                target_path: restored_proj.to_string_lossy().to_string(),
            }]),
            allow_legacy_unverified: false,
            passphrase: None,
        },
        &state_dir,
        |_| {},
    )
    .expect("selective restore");
    assert!(sel.success);
    assert!(restored_proj.join("soul.md").is_file());
}

#[test]
fn import_handles_missing_corrupt_version_warnings_bad_json_and_project_failure() {
    let tmp = TempDirGuard::new("import-edge");
    let state_dir = tmp.path.join("state");

    // 1) Missing zip returns Ok(success=false).
    let missing = do_import_backup(
        ImportParams {
            zip_path: tmp.path.join("nope.zip").to_string_lossy().to_string(),
            strategy: ImportStrategy::GlobalOnly,
            projects: None,
            allow_legacy_unverified: false,
            passphrase: None,
        },
        &state_dir,
        |_| {},
    )
    .expect("missing returns Ok");
    assert!(!missing.success);
    assert_eq!(missing.error.as_deref(), Some("备份文件不存在"));

    // 2) Corrupt non-zip returns Err.
    let corrupt = tmp.path.join("corrupt.zip");
    fs::write(&corrupt, b"not a zip").expect("write");
    assert!(do_import_backup(
        ImportParams {
            zip_path: corrupt.to_string_lossy().to_string(),
            strategy: ImportStrategy::GlobalOnly,
            projects: None,
            allow_legacy_unverified: false,
            passphrase: None,
        },
        &state_dir,
        |_| {},
    )
    .is_err());

    let make_zip = |name: &str, files: &[(&str, &[u8])]| -> PathBuf {
        let p = tmp.path.join(name);
        let mut z = ZipWriter::new(fs::File::create(&p).expect("create"));
        let opts = SimpleFileOptions::default();
        for (k, v) in files {
            z.start_file(*k, opts).expect("entry");
            z.write_all(v).expect("write");
        }
        z.finish().expect("finish");
        p
    };

    // 3) Empty zip (missing manifest.json) must fail closed on import (D4.2).
    let no_manifest = make_zip("no-manifest.zip", &[]);
    let err_no_manifest = do_import_backup(
        ImportParams {
            zip_path: no_manifest.to_string_lossy().to_string(),
            strategy: ImportStrategy::GlobalOnly,
            projects: None,
            allow_legacy_unverified: false,
            passphrase: None,
        },
        &state_dir,
        |_| {},
    )
    .expect_err("missing manifest must fail closed");
    assert!(err_no_manifest.contains("manifest.json"));

    // 4) Invalid manifest JSON returns Err.
    let bad_manifest = make_zip("bad-manifest.zip", &[("manifest.json", b"{bad")]);
    assert!(do_import_backup(
        ImportParams {
            zip_path: bad_manifest.to_string_lossy().to_string(),
            strategy: ImportStrategy::GlobalOnly,
            projects: None,
            allow_legacy_unverified: false,
            passphrase: None,
        },
        &state_dir,
        |_| {},
    )
    .is_err());

    // 5) Future backup_version > 1 emits compatibility warning.
    let future_manifest = serde_json::to_vec(&BackupManifest {
        backup_version: 9,
        credentials_included: false,
        created_at: "2026-01-01T00:00:00Z".into(),
        app_version: "9.0.0".into(),
        projects: vec![],
        entry_sha256: std::collections::BTreeMap::new(),
    })
    .expect("ser");
    let future_zip = make_zip("future.zip", &[("manifest.json", &future_manifest)]);
    let r5 = do_import_backup(
        ImportParams {
            zip_path: future_zip.to_string_lossy().to_string(),
            strategy: ImportStrategy::GlobalOnly,
            projects: None,
            allow_legacy_unverified: false,
            passphrase: None,
        },
        &state_dir,
        |_| {},
    )
    .expect("future version ok");
    assert!(r5.warnings.iter().any(|w| w.contains("可能不兼容")));

    let make_manifest_with_hashes = |entries: &[(&str, &[u8])]| -> Vec<u8> {
        let mut hashes = std::collections::BTreeMap::new();
        for (k, v) in entries {
            hashes.insert((*k).to_string(), sha256_hex(v));
        }
        serde_json::to_vec(&BackupManifest {
            backup_version: 1,
            credentials_included: false,
            created_at: "2026-01-01T00:00:00Z".into(),
            app_version: "2.48.2".into(),
            projects: vec![],
            entry_sha256: hashes,
        })
        .unwrap()
    };

    // 6) Corrupt global/app-state.json & corrupt global/local-storage.json return Err.
    let bad_state_manifest = make_manifest_with_hashes(&[("global/app-state.json", b"{bad")]);
    let bad_state = make_zip(
        "bad-state.zip",
        &[
            ("manifest.json", bad_state_manifest.as_slice()),
            ("global/app-state.json", b"{bad"),
        ],
    );
    assert!(do_import_backup(
        ImportParams {
            zip_path: bad_state.to_string_lossy().to_string(),
            strategy: ImportStrategy::GlobalOnly,
            projects: None,
            allow_legacy_unverified: false,
            passphrase: None,
        },
        &state_dir,
        |_| {},
    )
    .is_err());

    let bad_ls_manifest = make_manifest_with_hashes(&[
        ("global/app-state.json", b"{}"),
        ("global/local-storage.json", b"{bad"),
    ]);
    let bad_ls = make_zip(
        "bad-ls.zip",
        &[
            ("manifest.json", bad_ls_manifest.as_slice()),
            ("global/app-state.json", b"{}"),
            ("global/local-storage.json", b"{bad"),
        ],
    );
    assert!(do_import_backup(
        ImportParams {
            zip_path: bad_ls.to_string_lossy().to_string(),
            strategy: ImportStrategy::GlobalOnly,
            projects: None,
            allow_legacy_unverified: false,
            passphrase: None,
        },
        &state_dir,
        |_| {},
    )
    .is_err());

    // 7) Per-project extract failure marks project & overall result success=false.
    let bad_proj_manifest = make_manifest_with_hashes(&[("projects/p1/.git/config", b"evil")]);
    let bad_proj_zip = make_zip(
        "bad-proj.zip",
        &[
            ("manifest.json", bad_proj_manifest.as_slice()),
            ("projects/p1/.git/config", b"evil"),
        ],
    );
    let dst = tmp.path.join("bad-proj-dst");
    let r7 = do_import_backup(
        ImportParams {
            zip_path: bad_proj_zip.to_string_lossy().to_string(),
            strategy: ImportStrategy::Selective,
            projects: Some(vec![ProjectRestoreInfo {
                id: "p1".into(),
                target_path: dst.to_string_lossy().to_string(),
            }]),
            allow_legacy_unverified: false,
            passphrase: None,
        },
        &state_dir,
        |_| {},
    )
    .expect("per-project failure captured in ImportResult");
    assert!(!r7.success);
    assert_eq!(r7.projects.len(), 1);
    assert!(!r7.projects[0].success);
    assert!(r7.projects[0]
        .error
        .as_deref()
        .unwrap_or("")
        .contains(".git"));
}
