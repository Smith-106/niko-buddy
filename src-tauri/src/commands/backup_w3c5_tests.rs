// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::tauri_test_harness::{build_mock_app, global_test_serial, global_test_serial_async};
use std::io::Write;

struct DirGuard(PathBuf);

impl DirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "niko-backup-w3c5-{tag}-{}-{}",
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

struct ResetBackupCancel;

impl Drop for ResetBackupCancel {
    fn drop(&mut self) {
        BACKUP_CANCEL.store(false, Ordering::SeqCst);
    }
}

fn write_zip(path: &Path, entries: &[(&str, &[u8])]) {
    let f = fs::File::create(path).expect("create zip");
    let mut zw = ZipWriter::new(f);
    let opts =
        zip::write::SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
    for (name, data) in entries {
        zw.start_file(*name, opts).expect("start file");
        zw.write_all(data).expect("write data");
    }
    zw.finish().expect("finish zip");
}

#[test]
fn w3c5_export_cancel_in_project_files_and_import_oversized_manifest_and_global_corrupt() {
    let _serial = global_test_serial();
    let _reset = ResetBackupCancel;
    BACKUP_CANCEL.store(false, Ordering::SeqCst);

    let dir = DirGuard::new("cancel-manifest");
    let proj = dir.0.join("proj");
    fs::create_dir_all(&proj).unwrap();
    fs::write(proj.join("soul.md"), b"# Soul\n").unwrap();
    let app_state_path = dir.0.join("app-state.json");
    let save_path = dir.0.join("out.zip");

    // L780: cancel toggled during on_progress(stage="packing") hits PROJECT_FILES cancel guard
    let err_cancel = do_export_backup(
        ExportParams {
            save_path: save_path.to_string_lossy().to_string(),
            local_storage_data: serde_json::json!({}),
            projects: vec![ProjectBackupInfo {
                id: "p1".to_string(),
                path: proj.to_string_lossy().to_string(),
                name: "P1".to_string(),
            }],
        },
        &app_state_path,
        |payload| {
            if payload.stage == "packing" {
                BACKUP_CANCEL.store(true, Ordering::SeqCst);
            }
        },
    )
    .map(|_| ())
    .expect_err("cancel during packing must abort before PROJECT_FILES");
    assert!(err_cancel.contains("取消"), "{err_cancel}");

    // L958: oversized manifest.json in import zip hits extract_file_from_zip error
    let big_manifest = vec![b' '; (MAX_BACKUP_METADATA_BYTES as usize) + 32];
    let big_zip = dir.0.join("big-manifest.zip");
    write_zip(&big_zip, &[("manifest.json", &big_manifest)]);
    let err_big = do_import_backup(
        ImportParams {
            zip_path: big_zip.to_string_lossy().to_string(),
            strategy: ImportStrategy::GlobalOnly,
            projects: None,
            allow_legacy_unverified: false,
        },
        &dir.0,
        |_| {},
    )
    .map(|_| ())
    .expect_err("oversized manifest.json must fail import");
    assert!(err_big.contains("超过大小上限"), "{err_big}");

    // L1074: restore_global_backup_data propagates stage_global_backup_data_with_integrity Err
    let bad_global_zip = dir.0.join("bad-global.zip");
    write_zip(&bad_global_zip, &[("global/app-state.json", b"{not-json")]);
    let mut ar = zip::ZipArchive::new(fs::File::open(&bad_global_zip).unwrap()).unwrap();
    let err_glob = restore_global_backup_data(&mut ar, &dir.0, &|_| {})
        .map(|_| ())
        .expect_err("corrupt global/app-state.json must fail");
    assert!(err_glob.contains("解析 app-state.json 失败"), "{err_glob}");
}

#[tokio::test]
async fn w3c5_import_backup_ipc_rejects_unauthorized_target_and_corrupt_zip() {
    let _serial = global_test_serial_async().await;
    let _reset = ResetBackupCancel;
    BACKUP_CANCEL.store(false, Ordering::SeqCst);

    let (app, _win) = build_mock_app(|b| b);
    let handle = app.handle().clone();
    let dir = DirGuard::new("ipc");
    let zip_path = dir.0.join("corrupt.zip");
    fs::write(&zip_path, b"not-a-zip").unwrap();
    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&dir.0).expect("grant temp dir");

    // L1153-1154: project target_path outside fs_scope is rejected under enforced scope.
    let outside = std::env::temp_dir().join(format!(
        "niko-backup-w3c5-outside-{}",
        uuid::Uuid::new_v4().simple()
    ));
    let err_scope = crate::fs_scope::with_test_scope_override(
        true,
        Some(crate::fs_scope::AppDirs::default()),
        || {
            assert_non_empty_paths(
                &mut [outside.to_string_lossy().as_ref()].into_iter(),
                crate::fs_scope::Access::Write,
            )
            .map(|_| ())
            .expect_err("unauthorized target_path must fail fs_scope")
        },
    );
    assert!(err_scope.contains("FS_SCOPE_DENIED"), "{err_scope}");

    // L1176: corrupt zip inside authorized scope propagates do_import_backup Err
    let err_corrupt = import_backup(
        handle,
        ImportParams {
            zip_path: zip_path.to_string_lossy().to_string(),
            strategy: ImportStrategy::GlobalOnly,
            projects: None,
            allow_legacy_unverified: false,
        },
    )
    .await
    .map(|_| ())
    .expect_err("corrupt zip must fail import_backup");
    assert!(err_corrupt.contains("可能已损坏"), "{err_corrupt}");
}

#[cfg(unix)]
#[test]
fn w3c5_unix_backup_symlinks_enotdir_and_migration_warning() {
    use std::os::unix::fs::symlink;

    let _serial = global_test_serial();
    let _reset = ResetBackupCancel;
    BACKUP_CANCEL.store(false, Ordering::SeqCst);

    let dir = DirGuard::new("unix-backup");
    let root = dir.0.clone();
    let outside = root.join("outside");
    let target = root.join("target");
    fs::create_dir_all(&outside).unwrap();
    fs::create_dir_all(&target).unwrap();
    let canon = target.canonicalize().unwrap();
    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&root).expect("grant root");

    // L422: resolve_safe_zip_dest rejects symlink intermediate dir inside canonical_target
    let sym_sub = canon.join("link_sub");
    symlink(&outside, &sym_sub).unwrap();
    let err_res = resolve_safe_zip_dest(&canon, "projects/p1/link_sub/a.md", "projects/p1/")
        .map(|_| ())
        .expect_err("symlink ancestor inside target must be rejected");
    assert!(err_res.contains("符号链接或重解析点"), "{err_res}");

    // L500: do_export_backup rejects symlink app_state_path
    let sym_state = root.join("sym-app-state.json");
    symlink(outside.join("state.json"), &sym_state).unwrap();
    let err_exp = do_export_backup(
        ExportParams {
            save_path: root.join("exp.zip").to_string_lossy().to_string(),
            local_storage_data: serde_json::json!({}),
            projects: Vec::new(),
        },
        &sym_state,
        |_| {},
    )
    .map(|_| ())
    .expect_err("symlink app_state_path must fail export");
    assert!(err_exp.contains("符号链接或重解析点"), "{err_exp}");

    // L693-695: pack_backup_project hits ENOTDIR when project.path is file/child
    let reg_file = root.join("reg-file");
    fs::write(&reg_file, b"not-a-dir").unwrap();
    let enotdir_proj = reg_file.join("child");
    let mut cursor = std::io::Cursor::new(Vec::<u8>::new());
    {
        let mut zw = ZipWriter::new(DynWriteSeek(&mut cursor));
        let opts = zip::write::SimpleFileOptions::default();
        let info = ProjectBackupInfo {
            id: "p1".to_string(),
            path: enotdir_proj.to_string_lossy().to_string(),
            name: "BadProj".to_string(),
        };
        let mut fc = 0usize;
        let mut tb = 0u64;
        let mut warns = Vec::new();
        let mut hashes = BTreeMap::new();
        let err_pack = pack_backup_project(
            &mut zw,
            opts,
            0,
            1,
            &info,
            &mut fc,
            &mut tb,
            &mut warns,
            &mut hashes,
            &|_| {},
        )
        .map(|_| ())
        .expect_err("ENOTDIR project path must fail pack_backup_project");
        assert!(err_pack.contains("无法访问项目目录"), "{err_pack}");
    }

    // L815: validate_and_prepare_restore_target rejects symlink target
    let sym_target = root.join("sym-target");
    symlink(&outside, &sym_target).unwrap();
    let err_vt = validate_and_prepare_restore_target(&sym_target.to_string_lossy())
        .map(|_| ())
        .expect_err("symlink restore target must fail");
    assert!(
        err_vt.contains("符号链接或重解析点")
            || err_vt.to_ascii_lowercase().contains("symlink")
            || err_vt.contains("FS_SCOPE_DENIED"),
        "{err_vt}"
    );

    // L918 & L938: check_import_zip_present / do_import_backup hits ENOTDIR on file/child
    let enotdir_zip = reg_file.join("backup.zip");
    let err_present = check_import_zip_present(&enotdir_zip)
        .map(|_| ())
        .expect_err("ENOTDIR zip_path must fail check_import_zip_present");
    assert!(err_present.contains("无法访问备份文件"), "{err_present}");

    let err_imp_enotdir = do_import_backup(
        ImportParams {
            zip_path: enotdir_zip.to_string_lossy().to_string(),
            strategy: ImportStrategy::GlobalOnly,
            projects: None,
            allow_legacy_unverified: false,
        },
        &root,
        |_| {},
    )
    .map(|_| ())
    .expect_err("ENOTDIR zip_path must fail do_import_backup");
    assert!(
        err_imp_enotdir.contains("无法访问备份文件")
            || err_imp_enotdir.contains("无法检查备份归档文件路径"),
        "{err_imp_enotdir}"
    );

    // L936: do_import_backup rejects symlink zip_path
    let sym_zip = root.join("sym.zip");
    symlink(outside.join("real.zip"), &sym_zip).unwrap();
    let err_sym_zip = do_import_backup(
        ImportParams {
            zip_path: sym_zip.to_string_lossy().to_string(),
            strategy: ImportStrategy::GlobalOnly,
            projects: None,
            allow_legacy_unverified: false,
        },
        &root,
        |_| {},
    )
    .map(|_| ())
    .expect_err("symlink zip_path must fail do_import_backup");
    assert!(err_sym_zip.contains("符号链接或重解析点"), "{err_sym_zip}");

    // L1030: restoring a project that already holds a symlink `.llm-wiki` records migration warning
    let mig_proj = root.join("mig-proj");
    fs::create_dir_all(&mig_proj).unwrap();
    symlink(&outside, mig_proj.join(".llm-wiki")).unwrap();
    let note_bytes = b"hello note".to_vec();
    let mut entry_sha256 = BTreeMap::new();
    entry_sha256.insert(
        "projects/p1/note.md".to_string(),
        super::super::backup_stage::sha256_hex(&note_bytes),
    );
    let manifest = BackupManifest {
        backup_version: 1,
        credentials_included: false,
        created_at: "2026-01-01T00:00:00Z".to_string(),
        app_version: "0.1.0".to_string(),
        projects: vec![ProjectBackupInfo {
            id: "p1".to_string(),
            path: mig_proj.to_string_lossy().to_string(),
            name: "MigProj".to_string(),
        }],
        entry_sha256,
    };
    let manifest_bytes = serde_json::to_vec(&manifest).unwrap();
    let mig_zip = root.join("mig.zip");
    write_zip(
        &mig_zip,
        &[
            ("manifest.json", &manifest_bytes),
            ("projects/p1/note.md", &note_bytes),
        ],
    );
    let res = do_import_backup(
        ImportParams {
            zip_path: mig_zip.to_string_lossy().to_string(),
            strategy: ImportStrategy::Selective,
            projects: Some(vec![ProjectRestoreInfo {
                id: "p1".to_string(),
                target_path: mig_proj.to_string_lossy().to_string(),
            }]),
            allow_legacy_unverified: false,
        },
        &root,
        |_| {},
    )
    .expect("import should succeed with migration warning");
    assert!(
        res.warnings.iter().any(|w| w.contains("目录迁移失败")),
        "expected migration warning, got: {:?}",
        res.warnings
    );
}
