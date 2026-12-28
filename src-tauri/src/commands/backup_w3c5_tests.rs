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
            passphrase: None,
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
            passphrase: None,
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
            passphrase: None,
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
            passphrase: None,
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
            passphrase: None,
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
            passphrase: None,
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
            passphrase: None,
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

struct LatchedFailWriter {
    inner: std::io::Cursor<Vec<u8>>,
    writes: usize,
    fail_at: usize,
    failed: bool,
}

impl LatchedFailWriter {
    fn new(fail_at: usize) -> Self {
        Self {
            inner: std::io::Cursor::new(Vec::new()),
            writes: 0,
            fail_at,
            failed: false,
        }
    }
}

impl Write for LatchedFailWriter {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        let idx = self.writes;
        self.writes += 1;
        if self.failed || idx >= self.fail_at {
            self.failed = true;
            return Err(std::io::Error::other(format!("injected write fail {idx}")));
        }
        self.inner.write(buf)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        if self.failed {
            return Err(std::io::Error::other("injected flush fail"));
        }
        self.inner.flush()
    }
}

impl std::io::Seek for LatchedFailWriter {
    fn seek(&mut self, pos: std::io::SeekFrom) -> std::io::Result<u64> {
        if self.failed {
            return Err(std::io::Error::other("injected seek fail"));
        }
        self.inner.seek(pos)
    }
}

fn write_raw_many_entry_zip_w3c6(path: &Path, count: usize) {
    let mut out = Vec::<u8>::with_capacity(count * 80 + 32);
    let mut cd = Vec::<u8>::with_capacity(count * 50);
    for i in 0..count {
        let name = format!("f{i}");
        let nb = name.as_bytes();
        let offset = out.len() as u32;
        out.extend_from_slice(&[0x50, 0x4b, 0x03, 0x04]);
        out.extend_from_slice(&20u16.to_le_bytes());
        out.extend_from_slice(&[0u8; 20]);
        out.extend_from_slice(&(nb.len() as u16).to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(nb);

        cd.extend_from_slice(&[0x50, 0x4b, 0x01, 0x02]);
        cd.extend_from_slice(&20u16.to_le_bytes());
        cd.extend_from_slice(&20u16.to_le_bytes());
        cd.extend_from_slice(&[0u8; 20]);
        cd.extend_from_slice(&(nb.len() as u16).to_le_bytes());
        cd.extend_from_slice(&[0u8; 12]);
        cd.extend_from_slice(&offset.to_le_bytes());
        cd.extend_from_slice(nb);
    }
    let cd_offset = out.len() as u32;
    let cd_size = cd.len() as u32;
    out.extend_from_slice(&cd);
    out.extend_from_slice(&[0x50, 0x4b, 0x05, 0x06]);
    out.extend_from_slice(&[0u8; 4]);
    out.extend_from_slice(&(count as u16).to_le_bytes());
    out.extend_from_slice(&(count as u16).to_le_bytes());
    out.extend_from_slice(&cd_size.to_le_bytes());
    out.extend_from_slice(&cd_offset.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    fs::write(path, out).expect("write many-entry zip");
}

#[cfg(unix)]
struct RemovePathGuard(PathBuf);

#[cfg(unix)]
impl Drop for RemovePathGuard {
    fn drop(&mut self) {
        if self.0.is_dir() {
            let _ = fs::remove_dir_all(&self.0);
        } else {
            let _ = fs::remove_file(&self.0);
        }
    }
}

#[test]
fn w3c6_export_oversized_state_commit_dir_collision_and_import_limits() {
    let _serial = global_test_serial();
    let _reset = ResetBackupCancel;
    BACKUP_CANCEL.store(false, Ordering::SeqCst);

    let dir = DirGuard::new("w3c6-core");
    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&dir.0).expect("grant temp dir");

    // L549: oversized app_state_path triggers write_sanitized_global_entries_with_hashes Err
    let big_state = dir.0.join("big-app-state.json");
    fs::File::create(&big_state)
        .unwrap()
        .set_len(MAX_BACKUP_METADATA_BYTES + 1)
        .unwrap();
    let err_state = do_export_backup(
        ExportParams {
            save_path: dir.0.join("out-big.zip").to_string_lossy().to_string(),
            local_storage_data: serde_json::json!({}),
            projects: Vec::new(),
            passphrase: None,
        },
        &big_state,
        |_| {},
    )
    .map(|_| ())
    .expect_err("oversized app-state.json must fail export");
    assert!(
        err_state.contains("超过") || err_state.contains("上限") || err_state.contains("失败"),
        "{err_state}"
    );

    // L596: creating a directory at save_path during stage="writing" forces staged.commit rename failure
    let empty_state = dir.0.join("empty-state.json");
    fs::write(&empty_state, b"{}").unwrap();
    let collide_save = dir.0.join("collide.zip");
    let collide_cb = collide_save.clone();
    let err_commit = do_export_backup(
        ExportParams {
            save_path: collide_save.to_string_lossy().to_string(),
            local_storage_data: serde_json::json!({}),
            projects: Vec::new(),
            passphrase: None,
        },
        &empty_state,
        move |payload| {
            if payload.stage == "writing" {
                let _ = fs::create_dir_all(&collide_cb);
            }
        },
    )
    .map(|_| ())
    .expect_err("rename over dir must fail commit");
    assert!(err_commit.contains("写入备份文件失败"), "{err_commit}");

    // L852: open_validated_backup_archive rejects archive exceeding MAX_BACKUP_ENTRIES
    let many_zip = dir.0.join("many.zip");
    write_raw_many_entry_zip_w3c6(&many_zip, MAX_BACKUP_ENTRIES + 1);
    let err_many = do_import_backup(
        ImportParams {
            zip_path: many_zip.to_string_lossy().to_string(),
            strategy: ImportStrategy::GlobalOnly,
            projects: None,
            allow_legacy_unverified: false,
            passphrase: None,
        },
        &dir.0,
        |_| {},
    )
    .map(|_| ())
    .expect_err("archive exceeding MAX_BACKUP_ENTRIES must fail");
    assert!(err_many.contains("超过安全上限"), "{err_many}");

    // L1010: Selective import where target_path is an existing regular file fails restore_projects_from_zip
    let file_target = dir.0.join("file-target");
    fs::write(&file_target, b"not-a-dir").unwrap();
    let note = b"hello".to_vec();
    let mut hashes = BTreeMap::new();
    hashes.insert(
        "projects/p1/note.md".to_string(),
        super::super::backup_stage::sha256_hex(&note),
    );
    let manifest = BackupManifest {
        backup_version: 1,
        credentials_included: false,
        created_at: "2026-01-01T00:00:00Z".to_string(),
        app_version: "0.1.0".to_string(),
        projects: vec![ProjectBackupInfo {
            id: "p1".to_string(),
            path: file_target.to_string_lossy().to_string(),
            name: "FileTarget".to_string(),
        }],
        entry_sha256: hashes,
    };
    let sel_zip = dir.0.join("sel.zip");
    write_zip(
        &sel_zip,
        &[
            ("manifest.json", &serde_json::to_vec(&manifest).unwrap()),
            ("projects/p1/note.md", &note),
        ],
    );
    let res_file_target = do_import_backup(
        ImportParams {
            zip_path: sel_zip.to_string_lossy().to_string(),
            strategy: ImportStrategy::Selective,
            projects: Some(vec![ProjectRestoreInfo {
                id: "p1".to_string(),
                target_path: file_target.to_string_lossy().to_string(),
            }]),
            allow_legacy_unverified: false,
            passphrase: None,
        },
        &dir.0,
        |_| {},
    );
    match res_file_target {
        Err(e) => assert!(
            e.contains("创建项目目录失败") || e.contains("目标") || e.contains("失败"),
            "{e}"
        ),
        Ok(r) => assert!(
            !r.success && r.projects.iter().any(|p| !p.success),
            "file target must not succeed: {r:?}"
        ),
    }
}

#[test]
fn w3c6_registry_and_manifest_writers_propagate_io_errors() {
    let dir = DirGuard::new("w3c6-writers");
    // L626/630 & L654/656: direct FailingWriter tests on registry and manifest writers
    let opts =
        zip::write::SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
    let projects = vec![ProjectBackupInfo {
        id: "p1".to_string(),
        path: dir.0.to_string_lossy().to_string(),
        name: "Demo".to_string(),
    }];
    let mut reg_err = false;
    let mut man_err = false;
    for fail_at in 0..8 {
        let mut wr = LatchedFailWriter::new(fail_at);
        let mut zw = ZipWriter::new(DynWriteSeek(&mut wr));
        let mut h = BTreeMap::new();
        if write_backup_registry_entry(&mut zw, opts, &projects, &mut h).is_err() {
            reg_err = true;
        }
        let _ = zw.finish();

        let mut wm = LatchedFailWriter::new(fail_at);
        let mut zw2 = ZipWriter::new(DynWriteSeek(&mut wm));
        if write_backup_manifest_entry(&mut zw2, opts, &projects, BTreeMap::new()).is_err() {
            man_err = true;
        }
        let _ = zw2.finish();
    }
    assert!(reg_err && man_err);
}

#[test]
fn w3c6_backup_ipc_scope_denials_store_save_warn_and_trailing_space_target() {
    let _serial = global_test_serial();
    let _reset = ResetBackupCancel;
    BACKUP_CANCEL.store(false, Ordering::SeqCst);

    let dir = DirGuard::new("w3c6-ipc");
    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&dir.0).expect("grant temp dir");

    let (app, _win) = build_mock_app(|b| b.plugin(tauri_plugin_store::Builder::new().build()));
    let handle = app.handle().clone();
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("build current_thread runtime");

    let outside = std::env::temp_dir().join(format!(
        "niko-backup-w3c6-outside-{}",
        uuid::Uuid::new_v4().simple()
    ));

    // L1116: export_backup IPC denies ungranted project.path under strict scope
    let save_path = dir.0.join("scoped.zip");
    let h1 = handle.clone();
    let err_exp_scope = crate::fs_scope::with_test_scope_override(true, None, || {
        rt.block_on(export_backup(
            h1,
            ExportParams {
                save_path: save_path.to_string_lossy().to_string(),
                local_storage_data: serde_json::json!({}),
                projects: vec![ProjectBackupInfo {
                    id: "p1".to_string(),
                    path: outside.to_string_lossy().to_string(),
                    name: "Out".to_string(),
                }],
                passphrase: None,
            },
        ))
    })
    .map(|_| ())
    .expect_err("export_backup must deny outside project path");
    assert!(err_exp_scope.contains("FS_SCOPE_DENIED"), "{err_exp_scope}");

    // L1153: import_backup IPC denies ungranted projects[0].target_path under strict scope
    let valid_zip = dir.0.join("dummy.zip");
    write_zip(&valid_zip, &[("manifest.json", b"{}")]);
    let h2 = handle.clone();
    let err_imp_scope = crate::fs_scope::with_test_scope_override(true, None, || {
        rt.block_on(import_backup(
            h2,
            ImportParams {
                zip_path: valid_zip.to_string_lossy().to_string(),
                strategy: ImportStrategy::Selective,
                projects: Some(vec![ProjectRestoreInfo {
                    id: "p1".to_string(),
                    target_path: outside.to_string_lossy().to_string(),
                }]),
                allow_legacy_unverified: false,
                passphrase: None,
            },
        ))
    })
    .map(|_| ())
    .expect_err("import_backup must deny outside target_path");
    assert!(err_imp_scope.contains("FS_SCOPE_DENIED"), "{err_imp_scope}");

    // L1123/L1126: export_backup IPC with app-state.json as a directory logs store warning.
    // Isolate via XDG_DATA_HOME on Unix so real user home/AppData is never touched.
    #[cfg(unix)]
    {
        struct RestoreXdg(Option<std::ffi::OsString>);
        impl Drop for RestoreXdg {
            fn drop(&mut self) {
                match &self.0 {
                    Some(v) => std::env::set_var("XDG_DATA_HOME", v),
                    None => std::env::remove_var("XDG_DATA_HOME"),
                }
            }
        }
        let _xdg_restore = RestoreXdg(std::env::var_os("XDG_DATA_HOME"));
        let xdg_dir = dir.0.join("xdg");
        fs::create_dir_all(&xdg_dir).expect("mkdir xdg");
        std::env::set_var("XDG_DATA_HOME", &xdg_dir);
        let (app_xdg, _win_xdg) =
            build_mock_app(|b| b.plugin(tauri_plugin_store::Builder::new().build()));
        let app_data_dir = app_xdg.path().app_data_dir().expect("app_data_dir");
        assert!(
            app_data_dir.starts_with(&xdg_dir),
            "app_data_dir must be isolated under temp xdg_dir: {app_data_dir:?}"
        );
        let state_dir = app_data_dir.join("app-state.json");
        let _cleanup_state = RemovePathGuard(state_dir.clone());
        fs::create_dir_all(&state_dir).expect("mkdir app-state.json");
        let _ = rt
            .block_on(export_backup(
                app_xdg.handle().clone(),
                ExportParams {
                    save_path: dir.0.join("warn-exp.zip").to_string_lossy().to_string(),
                    local_storage_data: serde_json::json!({}),
                    projects: Vec::new(),
                    passphrase: None,
                },
            ))
            .expect_err("dir app-state.json fails read after logging store warning");
    }

    // L1171: Selective import with trailing space target_path differs from trimmed peek_import_target_paths
    #[cfg(unix)]
    {
        let trail_path = format!("{} ", dir.0.join("trail-proj").to_string_lossy());
        let note = b"hi".to_vec();
        let mut hashes = BTreeMap::new();
        hashes.insert(
            "projects/p1/note.md".to_string(),
            super::super::backup_stage::sha256_hex(&note),
        );
        let manifest = BackupManifest {
            backup_version: 1,
            credentials_included: false,
            created_at: "2026-01-01T00:00:00Z".to_string(),
            app_version: "0.1.0".to_string(),
            projects: vec![ProjectBackupInfo {
                id: "p1".to_string(),
                path: trail_path.clone(),
                name: "Trail".to_string(),
            }],
            entry_sha256: hashes,
        };
        let trail_zip = dir.0.join("trail.zip");
        write_zip(
            &trail_zip,
            &[
                ("manifest.json", &serde_json::to_vec(&manifest).unwrap()),
                ("projects/p1/note.md", &note),
            ],
        );
        let imp_res = rt
            .block_on(import_backup(
                handle,
                ImportParams {
                    zip_path: trail_zip.to_string_lossy().to_string(),
                    strategy: ImportStrategy::Selective,
                    projects: Some(vec![ProjectRestoreInfo {
                        id: "p1".to_string(),
                        target_path: trail_path,
                    }]),
                    allow_legacy_unverified: false,
                    passphrase: None,
                },
            ))
            .expect("trailing-space selective import should succeed");
        assert!(imp_res.success);
    }
}

#[test]
fn w3c8_export_cancel_at_writing_pack_errors_and_global_rollback_missing_bak() {
    let _serial = global_test_serial();
    let _reset = ResetBackupCancel;
    BACKUP_CANCEL.store(false, Ordering::SeqCst);

    let dir = DirGuard::new("w3c8-backup");
    let state_file = dir.0.join("app-state.json");
    fs::write(&state_file, b"{}").unwrap();

    // 1) do_export_backup cancels when on_progress hits stage == "writing" (L590-592)
    let err_cancel = do_export_backup(
        ExportParams {
            save_path: dir
                .0
                .join("cancel-writing.zip")
                .to_string_lossy()
                .to_string(),
            local_storage_data: serde_json::json!({}),
            projects: Vec::new(),
            passphrase: None,
        },
        &state_file,
        |payload| {
            if payload.stage == "writing" {
                BACKUP_CANCEL.store(true, Ordering::SeqCst);
            }
        },
    )
    .map(|_| ())
    .expect_err("cancel during writing must abort export");
    assert!(err_cancel.contains("取消"), "{err_cancel}");
    BACKUP_CANCEL.store(false, Ordering::SeqCst);

    // 2) add_dir_to_zip_with_hashes missing base_dir pushes skip warning (L232-238)
    let mut cursor = std::io::Cursor::new(Vec::<u8>::new());
    {
        let mut zw = ZipWriter::new(DynWriteSeek(&mut cursor));
        let mut fc = 0usize;
        let mut tb = 0u64;
        let mut warns = Vec::new();
        let mut hashes = BTreeMap::new();
        let cancel = AtomicBool::new(false);
        add_dir_to_zip_with_hashes(
            &mut zw,
            &dir.0.join("does-not-exist"),
            "projects/p1/wiki",
            &mut fc,
            &mut tb,
            &mut warns,
            &cancel,
            &mut hashes,
        )
        .expect("missing base_dir should skip with warning");
        assert!(
            warns.iter().any(|w| w.contains("备份遍历跳过")),
            "expected skip warning, got: {warns:?}"
        );
    }

    // 3) pack_backup_project with regular file (L679-684) and missing directory (L685-691)
    let reg_file = dir.0.join("not-a-project-dir");
    fs::write(&reg_file, b"file").unwrap();
    let mut cursor2 = std::io::Cursor::new(Vec::<u8>::new());
    {
        let mut zw = ZipWriter::new(DynWriteSeek(&mut cursor2));
        let opts = zip::write::SimpleFileOptions::default();
        let mut fc = 0usize;
        let mut tb = 0u64;
        let mut warns = Vec::new();
        let mut hashes = BTreeMap::new();
        let file_info = ProjectBackupInfo {
            id: "p-file".to_string(),
            path: reg_file.to_string_lossy().to_string(),
            name: "FileProj".to_string(),
        };
        let err_file = pack_backup_project(
            &mut zw,
            opts,
            0,
            2,
            &file_info,
            &mut fc,
            &mut tb,
            &mut warns,
            &mut hashes,
            &|_| {},
        )
        .map(|_| ())
        .expect_err("file project path must abort backup");
        assert!(err_file.contains("不是有效目录"), "{err_file}");

        let missing_info = ProjectBackupInfo {
            id: "p-miss".to_string(),
            path: dir.0.join("missing-proj").to_string_lossy().to_string(),
            name: "MissProj".to_string(),
        };
        pack_backup_project(
            &mut zw,
            opts,
            0,
            2,
            &missing_info,
            &mut fc,
            &mut tb,
            &mut warns,
            &mut hashes,
            &|_| {},
        )
        .expect("missing project dir should skip with warning");
        assert!(
            warns.iter().any(|w| w.contains("项目路径不存在")),
            "expected missing warning, got: {warns:?}"
        );
    }

    // 4) commit_global_or_rollback_projects: app_state_dir is a file + missing bak journal (L876-891)
    let state_blocker = dir.0.join("state-blocker");
    fs::write(&state_blocker, b"not-a-dir").unwrap();
    let global_zip = dir.0.join("global.zip");
    write_zip(&global_zip, &[("global/app-state.json", br#"{"k":1}"#)]);
    let mut ar = zip::ZipArchive::new(fs::File::open(&global_zip).unwrap()).unwrap();
    let prepared =
        super::super::backup_stage::stage_global_backup_data_with_integrity(&mut ar, None).unwrap();

    let proj = dir.0.join("proj-rb");
    let staging = dir.0.join("staging-rb");
    let bak_dir = staging.join("backups");
    fs::create_dir_all(&proj).unwrap();
    fs::create_dir_all(&staging).unwrap();
    let canon = proj.canonicalize().unwrap();
    let live = canon.join("live.txt");
    let s_live = staging.join("s-live.txt");
    fs::write(&live, b"old").unwrap();
    fs::write(&s_live, b"new").unwrap();
    let (_, journal) = super::super::backup_stage::commit_staged_entries_with_journal(
        &canon,
        &staging,
        &bak_dir,
        &[(s_live, live, false)],
    )
    .unwrap();
    // Delete backup file so journal rollback reports preserved missing bak.
    fs::remove_file(bak_dir.join("orig-0.bak")).unwrap();
    let err_rb = commit_global_or_rollback_projects(
        Some(prepared),
        false,
        &[journal],
        &state_blocker,
        &|_| {},
    )
    .map(|_| ())
    .expect_err("file app_state_dir with missing bak must report partial rollback failure");
    assert!(
        err_rb.contains("项目回滚部分失败，保留备份路径"),
        "{err_rb}"
    );

    // Also cover clean rollback branch when backup file exists (L884-885).
    let mut ar2 = zip::ZipArchive::new(fs::File::open(&global_zip).unwrap()).unwrap();
    let prepared2 =
        super::super::backup_stage::stage_global_backup_data_with_integrity(&mut ar2, None)
            .unwrap();
    let staging2 = dir.0.join("staging-rb2");
    let bak_dir2 = staging2.join("backups");
    fs::create_dir_all(&staging2).unwrap();
    let live2 = canon.join("live2.txt");
    let s_live2 = staging2.join("s-live2.txt");
    fs::write(&live2, b"old2").unwrap();
    fs::write(&s_live2, b"new2").unwrap();
    let (_, journal2) = super::super::backup_stage::commit_staged_entries_with_journal(
        &canon,
        &staging2,
        &bak_dir2,
        &[(s_live2, live2.clone(), false)],
    )
    .unwrap();
    let err_clean_rb = commit_global_or_rollback_projects(
        Some(prepared2),
        false,
        &[journal2],
        &state_blocker,
        &|_| {},
    )
    .map(|_| ())
    .expect_err("file app_state_dir must propagate global error after clean rollback");
    assert!(!err_clean_rb.contains("项目回滚部分失败"), "{err_clean_rb}");
    assert_eq!(fs::read(&live2).unwrap(), b"old2");
}

#[cfg(unix)]
#[test]
fn w3c8_unix_add_dir_symlink_and_pack_project_dir_unreadable_file() {
    use std::os::unix::fs::{symlink, PermissionsExt};

    struct ModeRestore(PathBuf, u32);
    impl Drop for ModeRestore {
        fn drop(&mut self) {
            let _ = fs::set_permissions(&self.0, fs::Permissions::from_mode(self.1));
        }
    }

    let _serial = global_test_serial();
    let _reset = ResetBackupCancel;
    BACKUP_CANCEL.store(false, Ordering::SeqCst);

    let dir = DirGuard::new("w3c8-unix-backup");
    let real_dir = dir.0.join("real");
    let sym_dir = dir.0.join("sym-dir");
    fs::create_dir_all(&real_dir).unwrap();
    symlink(&real_dir, &sym_dir).unwrap();

    // 1) add_dir_to_zip_with_hashes skips symlink base_dir (L208-211)
    let mut cursor = std::io::Cursor::new(Vec::<u8>::new());
    {
        let mut zw = ZipWriter::new(DynWriteSeek(&mut cursor));
        let mut fc = 0usize;
        let mut tb = 0u64;
        let mut warns = Vec::new();
        let mut hashes = BTreeMap::new();
        let cancel = AtomicBool::new(false);
        add_dir_to_zip_with_hashes(
            &mut zw,
            &sym_dir,
            "projects/p1/wiki",
            &mut fc,
            &mut tb,
            &mut warns,
            &cancel,
            &mut hashes,
        )
        .expect("symlink base_dir should be skipped");
        assert!(
            warns.iter().any(|w| w.contains("跳过符号链接目录")),
            "expected symlink warning, got: {warns:?}"
        );
    }

    // 2) pack_project_dir_to_zip propagates error on unreadable 0o000 file (L729-735)
    let proj = dir.0.join("proj-unreadable");
    fs::create_dir_all(proj.join("QM")).unwrap();
    let secret = proj.join("QM/secret.md");
    fs::write(&secret, b"top secret").unwrap();
    let orig_mode = fs::metadata(&secret).unwrap().permissions().mode();
    fs::set_permissions(&secret, fs::Permissions::from_mode(0o000)).unwrap();
    let _restore = ModeRestore(secret.clone(), orig_mode);
    if fs::read(&secret).is_ok() {
        return;
    }

    let mut cursor2 = std::io::Cursor::new(Vec::<u8>::new());
    {
        let mut zw = ZipWriter::new(DynWriteSeek(&mut cursor2));
        let opts = zip::write::SimpleFileOptions::default();
        let mut fc = 0usize;
        let mut tb = 0u64;
        let mut warns = Vec::new();
        let mut hashes = BTreeMap::new();
        let info = ProjectBackupInfo {
            id: "p-secret".to_string(),
            path: proj.to_string_lossy().to_string(),
            name: "SecretProj".to_string(),
        };
        let err = pack_backup_project(
            &mut zw,
            opts,
            0,
            2,
            &info,
            &mut fc,
            &mut tb,
            &mut warns,
            &mut hashes,
            &|_| {},
        )
        .map(|_| ())
        .expect_err("unreadable 0o000 file must fail pack_project_dir_to_zip");
        assert!(err.contains("复制项目") && err.contains("失败"), "{err}");
    }
}

#[cfg(unix)]
#[test]
fn w3c9_unix_export_and_import_backup_unlocked_with_projects_and_app_state() {
    let _serial = global_test_serial();
    let _reset = ResetBackupCancel;
    BACKUP_CANCEL.store(false, Ordering::SeqCst);

    struct RestoreXdg(Option<std::ffi::OsString>);
    impl Drop for RestoreXdg {
        fn drop(&mut self) {
            match &self.0 {
                Some(v) => std::env::set_var("XDG_DATA_HOME", v),
                None => std::env::remove_var("XDG_DATA_HOME"),
            }
        }
    }

    let dir = DirGuard::new("w3c9-ipc-ok");
    let xdg_dir = dir.0.join("xdg");
    let proj_src = dir.0.join("proj-src");
    fs::create_dir_all(&xdg_dir).expect("mkdir xdg");
    fs::create_dir_all(&proj_src).expect("mkdir proj-src");
    fs::write(proj_src.join("soul.md"), b"# Soul\n").expect("write soul.md");
    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&dir.0).expect("grant temp dir");

    let _xdg_restore = RestoreXdg(std::env::var_os("XDG_DATA_HOME"));
    std::env::set_var("XDG_DATA_HOME", &xdg_dir);
    let (app, _win) = build_mock_app(|b| b.plugin(tauri_plugin_store::Builder::new().build()));
    let app_data_dir = app.path().app_data_dir().expect("app_data_dir");
    assert!(app_data_dir.starts_with(&xdg_dir));
    fs::create_dir_all(&app_data_dir).expect("mkdir app_data_dir");
    fs::write(
        app_data_dir.join("app-state.json"),
        br#"{"theme":"dark","recent":[]}"#,
    )
    .expect("seed app-state.json");

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("build current_thread runtime");

    // Unlocked export_backup happy path covers L1119-1122, L1128-1129.
    let save_path = dir.0.join("full-ok.zip");
    let exp_res = rt
        .block_on(export_backup(
            app.handle().clone(),
            ExportParams {
                save_path: save_path.to_string_lossy().to_string(),
                local_storage_data: serde_json::json!({ "k": "v" }),
                projects: vec![ProjectBackupInfo {
                    id: "p1".to_string(),
                    path: proj_src.to_string_lossy().to_string(),
                    name: "P1".to_string(),
                }],
                passphrase: None,
            },
        ))
        .expect("export_backup unlocked happy path should succeed");
    assert!(exp_res.success);
    assert!(save_path.is_file());

    // Unlocked import_backup Full happy path covers L1178 (restore_app_state_via_store).
    let imp_res = rt
        .block_on(import_backup(
            app.handle().clone(),
            ImportParams {
                zip_path: save_path.to_string_lossy().to_string(),
                strategy: ImportStrategy::Full,
                projects: None,
                allow_legacy_unverified: false,
                passphrase: None,
            },
        ))
        .expect("import_backup Full unlocked happy path should succeed");
    assert!(imp_res.success);
    assert!(imp_res.app_state.is_some());
    assert!(app_data_dir.join("app-state.json").is_file());
}

#[test]
fn issue_96_pack_backup_project_rejects_symlink_knowledge_and_project_subdirs() {
    let _serial = global_test_serial();
    let _reset = ResetBackupCancel;
    BACKUP_CANCEL.store(false, Ordering::SeqCst);

    let dir = DirGuard::new("issue96-backup-symlink");
    let proj = dir.0.join("proj");
    let outside = dir.0.join("outside-secret");
    fs::create_dir_all(&proj).unwrap();
    fs::create_dir_all(&outside).unwrap();
    fs::write(outside.join("leak.md"), b"TOP-SECRET").unwrap();
    fs::write(proj.join("soul.md"), b"# Clean Soul").unwrap();

    let qm_link = proj.join("QM");
    let novel_link = proj.join(".novel");

    #[cfg(windows)]
    let links_created = {
        let s1 = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&qm_link)
            .arg(&outside)
            .status()
            .is_ok_and(|s| s.success());
        let s2 = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&novel_link)
            .arg(&outside)
            .status()
            .is_ok_and(|s| s.success());
        s1 && s2
    };
    #[cfg(unix)]
    let links_created = {
        std::os::unix::fs::symlink(&outside, &qm_link).is_ok()
            && std::os::unix::fs::symlink(&outside, &novel_link).is_ok()
    };

    if !links_created {
        return;
    }

    let mut cursor = std::io::Cursor::new(Vec::<u8>::new());
    let mut fc = 0usize;
    let mut tb = 0u64;
    let mut warns = Vec::new();
    let mut hashes = BTreeMap::new();
    {
        let mut zw = ZipWriter::new(DynWriteSeek(&mut cursor));
        let opts = zip::write::SimpleFileOptions::default();
        let info = ProjectBackupInfo {
            id: "p-sym".to_string(),
            path: proj.to_string_lossy().to_string(),
            name: "SymProj".to_string(),
        };
        pack_backup_project(
            &mut zw,
            opts,
            0,
            2,
            &info,
            &mut fc,
            &mut tb,
            &mut warns,
            &mut hashes,
            &|_| {},
        )
        .expect("pack_backup_project should safely skip symlink subdirs");
        let _ = zw.finish().unwrap();
    }

    assert!(
        warns.iter().any(|w| w.contains("跳过符号链接目录")),
        "must warn on symlink/reparse dir: {warns:?}"
    );
    assert!(
        !hashes.keys().any(|k| k.contains("leak.md")),
        "outside symlink target must never be packed: {hashes:?}"
    );
    assert!(
        hashes.contains_key("projects/p-sym/soul.md"),
        "legitimate regular project files must still be packed"
    );

    #[cfg(windows)]
    {
        let _ = fs::remove_dir(&qm_link);
        let _ = fs::remove_dir(&novel_link);
    }
}
