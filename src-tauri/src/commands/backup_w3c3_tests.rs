// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use std::io::{Cursor, Seek, SeekFrom, Write};

/// Latched failing `Write + Seek` double for `zip-9.1.2`.
/// Once `failed` flips true, `write`, `flush`, and `seek` ALL return `Err`,
/// avoiding `zip/src/write.rs:916` `debug_assert!` panics on `ZipWriter::drop`.
struct FailingWriter {
    inner: Cursor<Vec<u8>>,
    writes: usize,
    fail_at: usize,
    failed: bool,
}

impl FailingWriter {
    fn new(fail_at: usize) -> Self {
        Self {
            inner: Cursor::new(Vec::new()),
            writes: 0,
            fail_at,
            failed: false,
        }
    }
}

impl Write for FailingWriter {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        let idx = self.writes;
        self.writes += 1;
        if self.failed || idx >= self.fail_at {
            self.failed = true;
            return Err(std::io::Error::other(format!(
                "injected backup w3c3 write fail {idx}"
            )));
        }
        self.inner.write(buf)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        if self.failed {
            return Err(std::io::Error::other("injected backup w3c3 flush fail"));
        }
        self.inner.flush()
    }
}

impl Seek for FailingWriter {
    fn seek(&mut self, pos: SeekFrom) -> std::io::Result<u64> {
        if self.failed {
            return Err(std::io::Error::other("injected backup w3c3 seek fail"));
        }
        self.inner.seek(pos)
    }
}

struct DirGuard(PathBuf);

impl DirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "niko-backup-w3c3-{tag}-{}-{}",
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

#[test]
fn w3c3_pack_backup_project_dyn_writer_propagates_latched_errors_and_handles_subdirs() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    let _reset = ResetBackupCancel;
    BACKUP_CANCEL.store(false, Ordering::SeqCst);

    let dir = DirGuard::new("pack-dyn");
    let proj = dir.0.join("proj");
    fs::create_dir_all(proj.join("QM")).unwrap();
    fs::create_dir_all(proj.join(".novel")).unwrap();
    fs::write(proj.join("QM/lore.md"), b"# Lore\n").unwrap();
    fs::write(proj.join(".novel/state.json"), br#"{"chapter":1}"#).unwrap();
    fs::write(proj.join("soul.md"), b"# Soul\n").unwrap();

    let info = ProjectBackupInfo {
        id: "p1".to_string(),
        path: proj.to_string_lossy().to_string(),
        name: "Demo".to_string(),
    };
    let opts =
        zip::write::SimpleFileOptions::default().compression_method(CompressionMethod::Stored);

    let mut saw_err = false;
    let mut saw_ok = false;
    for fail_at in 0..64 {
        let mut w = FailingWriter::new(fail_at);
        let mut zw = ZipWriter::new(DynWriteSeek(&mut w));
        let mut count = 0usize;
        let mut total = 0u64;
        let mut warnings = Vec::new();
        let mut hashes = BTreeMap::new();
        match pack_backup_project(
            &mut zw,
            opts,
            0,
            3,
            &info,
            &mut count,
            &mut total,
            &mut warnings,
            &mut hashes,
            &|_| {},
        ) {
            Err(e) => {
                saw_err = true;
                assert!(e.contains("失败"), "unexpected err: {e}");
            }
            Ok(()) => {
                saw_ok = true;
                assert_eq!(count, 3);
                assert!(hashes.contains_key("projects/p1/wiki/lore.md"));
                assert!(hashes.contains_key("projects/p1/.novel/state.json"));
                assert!(hashes.contains_key("projects/p1/soul.md"));
                break;
            }
        }
    }
    assert!(saw_err && saw_ok);
}

#[test]
fn w3c3_pack_backup_project_file_limit_and_project_file_cancel() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    let _reset = ResetBackupCancel;
    BACKUP_CANCEL.store(false, Ordering::SeqCst);

    let dir = DirGuard::new("pack-limits");
    let proj = dir.0.join("proj");
    fs::create_dir_all(&proj).unwrap();
    fs::write(proj.join("soul.md"), b"soul").unwrap();

    let info = ProjectBackupInfo {
        id: "p2".to_string(),
        path: proj.to_string_lossy().to_string(),
        name: "LimitProj".to_string(),
    };
    let opts =
        zip::write::SimpleFileOptions::default().compression_method(CompressionMethod::Stored);

    let mut cur = Cursor::new(Vec::new());
    let mut zw = ZipWriter::new(DynWriteSeek(&mut cur));
    let mut count = MAX_BACKUP_ENTRIES;
    let mut total = 0u64;
    let mut warnings = Vec::new();
    let mut hashes = BTreeMap::new();
    let err = pack_backup_project(
        &mut zw,
        opts,
        0,
        2,
        &info,
        &mut count,
        &mut total,
        &mut warnings,
        &mut hashes,
        &|_| {},
    )
    .expect_err("entry cap on PROJECT_FILES must fail");
    assert!(err.contains("超过安全上限"), "{err}");

    // Cancel during subdir phase via progress callback when no knowledge dir exists
    fs::create_dir_all(proj.join(".niko-buddy")).unwrap();
    fs::write(proj.join(".niko-buddy/a.txt"), b"a").unwrap();
    let err_cancel = pack_backup_project(
        &mut zw,
        opts,
        0,
        2,
        &info,
        &mut 0usize,
        &mut total,
        &mut warnings,
        &mut hashes,
        &|payload| {
            if payload.stage == "packing" {
                BACKUP_CANCEL.store(true, Ordering::SeqCst);
            }
        },
    )
    .expect_err("cancel during subdirs must fail");
    assert_eq!(err_cancel, "备份已取消");
    let _ = zw.finish();
}

#[test]
fn w3c3_resolve_safe_zip_dest_and_extract_file_edges() {
    let dir = DirGuard::new("zip-edges");
    let canon = dir.0.canonicalize().unwrap();

    // Empty / trailing slash / illegal chars / control / ADS / dot-git
    assert!(resolve_safe_zip_dest(&canon, "p/", "p/").unwrap().is_none());
    assert!(resolve_safe_zip_dest(&canon, "p///", "p/").is_err());
    assert!(resolve_safe_zip_dest(&canon, "p/a:b", "p/").is_err());
    assert!(resolve_safe_zip_dest(&canon, "p/a\0b", "p/").is_err());
    assert!(resolve_safe_zip_dest(&canon, "p/a\nb", "p/").is_err());
    assert!(resolve_safe_zip_dest(&canon, "p//abs", "p/").is_err());
    assert!(resolve_safe_zip_dest(&canon, "p/.GIT./HEAD", "p/").is_err());

    // Oversize & absent & valid extract_file_from_zip
    let zip_path = dir.0.join("sample.zip");
    {
        let f = fs::File::create(&zip_path).unwrap();
        let mut zw = ZipWriter::new(f);
        let opts =
            zip::write::SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
        zw.start_file("ok.txt", opts).unwrap();
        zw.write_all(b"0123456789").unwrap();
        zw.finish().unwrap();
    }
    let mut ar = zip::ZipArchive::new(fs::File::open(&zip_path).unwrap()).unwrap();
    assert!(extract_file_from_zip(&mut ar, "missing.txt", 16)
        .unwrap()
        .is_none());
    assert_eq!(
        extract_file_from_zip(&mut ar, "ok.txt", 10).unwrap(),
        Some(b"0123456789".to_vec())
    );
    let err_over = extract_file_from_zip(&mut ar, "ok.txt", 5).expect_err("oversize must fail");
    assert!(err_over.contains("超过大小上限"), "{err_over}");

    // Corrupt compression method triggers non-FileNotFound Err arm in extract_file_from_zip
    let mut raw = fs::read(&zip_path).unwrap();
    if raw.len() > 10 && &raw[0..4] == b"PK\x03\x04" {
        raw[8] = 99;
        raw[9] = 0;
    }
    if let Some(cd_pos) = raw.windows(4).position(|w| w == b"PK\x01\x02") {
        if raw.len() > cd_pos + 12 {
            raw[cd_pos + 10] = 99;
            raw[cd_pos + 11] = 0;
        }
    }
    let bad_zip = dir.0.join("bad_method.zip");
    fs::write(&bad_zip, &raw).unwrap();
    if let Ok(mut bad_ar) = zip::ZipArchive::new(fs::File::open(&bad_zip).unwrap()) {
        let err = extract_file_from_zip(&mut bad_ar, "ok.txt", 1024)
            .expect_err("unsupported method must fail");
        assert!(
            err.contains("访问 zip 内文件")
                || err.contains("读取 zip 内文件")
                || err.contains("compression method"),
            "{err}"
        );
    }
}

#[test]
fn w3c3_restore_app_state_via_store_rejects_non_object_and_persists_object() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    let dir = DirGuard::new("store-restore");
    let (app, _win) = crate::tauri_test_harness::build_mock_app(|b| {
        b.plugin(tauri_plugin_store::Builder::new().build())
    });
    let state_path = dir.0.join("app-state.json");
    let err = restore_app_state_via_store(app.handle(), &serde_json::json!([1, 2, 3]), &state_path)
        .expect_err("non-object JSON must fail");
    assert!(err.contains("应为 JSON 对象"), "{err}");

    let real_state_path = app
        .path()
        .app_data_dir()
        .expect("app_data_dir")
        .join("app-state.json");
    restore_app_state_via_store(
        app.handle(),
        &serde_json::json!({"theme": "dark"}),
        &real_state_path,
    )
    .expect("object JSON should save to store");
}

#[test]
fn w3c3_import_backup_rejects_corrupt_missing_manifest_and_unverified_legacy() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    let dir = DirGuard::new("import-edges");
    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&dir.0).expect("grant temp dir");

    // 1) corrupt zip
    let corrupt = dir.0.join("corrupt.zip");
    fs::write(&corrupt, b"garbage").unwrap();
    let err_corrupt = do_import_backup_inner(
        ImportParams {
            zip_path: corrupt.to_string_lossy().to_string(),
            strategy: ImportStrategy::GlobalOnly,
            projects: None,
            allow_legacy_unverified: false,
            passphrase: None,
        },
        &dir.0,
        &|_| {},
    )
    .expect_err("corrupt zip must fail");
    assert!(err_corrupt.contains("读取备份文件失败"), "{err_corrupt}");

    // 2) missing manifest.json
    let no_man = dir.0.join("no_manifest.zip");
    {
        let f = fs::File::create(&no_man).unwrap();
        let mut zw = ZipWriter::new(f);
        let opts =
            zip::write::SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
        zw.start_file("global/local-storage.json", opts).unwrap();
        zw.write_all(b"{}").unwrap();
        zw.finish().unwrap();
    }
    let err_noman = do_import_backup_inner(
        ImportParams {
            zip_path: no_man.to_string_lossy().to_string(),
            strategy: ImportStrategy::GlobalOnly,
            projects: None,
            allow_legacy_unverified: false,
            passphrase: None,
        },
        &dir.0,
        &|_| {},
    )
    .expect_err("missing manifest must fail");
    assert!(err_noman.contains("manifest.json"), "{err_noman}");

    // 3) legacy zip without entry_sha256: denied by default, allowed with warning when opt-in
    let legacy = dir.0.join("legacy.zip");
    {
        let f = fs::File::create(&legacy).unwrap();
        let mut zw = ZipWriter::new(f);
        let opts =
            zip::write::SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
        let manifest = serde_json::json!({
            "backup_version": 1,
            "credentials_included": false,
            "created_at": "2026-01-01T00:00:00Z",
            "app_version": "1.0.0",
            "projects": []
        });
        zw.start_file("manifest.json", opts).unwrap();
        zw.write_all(serde_json::to_string(&manifest).unwrap().as_bytes())
            .unwrap();
        zw.start_file("global/local-storage.json", opts).unwrap();
        zw.write_all(br#"{"theme":"light"}"#).unwrap();
        zw.finish().unwrap();
    }
    assert!(do_import_backup_inner(
        ImportParams {
            zip_path: legacy.to_string_lossy().to_string(),
            strategy: ImportStrategy::GlobalOnly,
            projects: None,
            allow_legacy_unverified: false,
            passphrase: None,
        },
        &dir.0,
        &|_| {},
    )
    .is_err());

    let ok_legacy = do_import_backup_inner(
        ImportParams {
            zip_path: legacy.to_string_lossy().to_string(),
            strategy: ImportStrategy::GlobalOnly,
            projects: None,
            allow_legacy_unverified: true,
            passphrase: None,
        },
        &dir.0,
        &|_| {},
    )
    .expect("legacy opt-in should succeed with warning");
    assert!(ok_legacy.success);
    assert!(ok_legacy
        .warnings
        .iter()
        .any(|w| w.contains("缺少 entry_sha256")));
}

#[cfg(unix)]
#[test]
fn w3c3_unix_symlink_guards_in_backup_helpers() {
    use std::os::unix::fs::{symlink, PermissionsExt};

    let _serial = crate::tauri_test_harness::global_test_serial();
    let _reset = ResetBackupCancel;
    BACKUP_CANCEL.store(false, Ordering::SeqCst);

    let dir = DirGuard::new("unix-sym");
    let outside = dir.0.join("outside");
    let target = dir.0.join("target");
    fs::create_dir_all(&outside).unwrap();
    fs::create_dir_all(&target).unwrap();
    let canon = target.canonicalize().unwrap();

    let sym_dir = canon.join("sym_sub");
    symlink(&outside, &sym_dir).unwrap();

    // Hits resolve_safe_zip_dest symlink ancestor error closure
    let err = resolve_safe_zip_dest(&canon, "p/sym_sub/evil.txt", "p/")
        .expect_err("symlink inside target must fail");
    assert!(err.contains("符号链接或重解析点"), "{err}");

    // assert_path_chain_has_no_symlink rejects symlink leaf & ancestor
    assert!(assert_path_chain_has_no_symlink(&sym_dir, "测试").is_err());
    assert!(assert_path_chain_has_no_symlink(&sym_dir.join("child"), "测试").is_err());

    // add_dir_to_zip_with_hashes skips symlinked base_dir with warning
    let mut cur = Cursor::new(Vec::new());
    let mut zw = ZipWriter::new(DynWriteSeek(&mut cur));
    let mut warns = Vec::new();
    add_dir_to_zip_with_hashes(
        &mut zw,
        &sym_dir,
        "p",
        &mut 0usize,
        &mut 0u64,
        &mut warns,
        &AtomicBool::new(false),
        &mut BTreeMap::new(),
    )
    .expect("symlink base_dir warns and skips");
    assert!(warns.iter().any(|w| w.contains("跳过符号链接目录")));

    // Non-root unreadable project dir triggers Err(无法访问项目目录) or walk error
    struct RestoreMode(PathBuf, u32);
    impl Drop for RestoreMode {
        fn drop(&mut self) {
            let _ = fs::set_permissions(&self.0, fs::Permissions::from_mode(self.1));
        }
    }
    let locked_parent = dir.0.join("locked_parent");
    let inner_proj = locked_parent.join("proj");
    fs::create_dir_all(&inner_proj).unwrap();
    let orig = fs::metadata(&locked_parent).unwrap().permissions().mode();
    fs::set_permissions(&locked_parent, fs::Permissions::from_mode(0o000)).unwrap();
    let _restore = RestoreMode(locked_parent.clone(), orig);
    if fs::metadata(&inner_proj).is_err() {
        let info = ProjectBackupInfo {
            id: "pl".to_string(),
            path: inner_proj.to_string_lossy().to_string(),
            name: "Locked".to_string(),
        };
        let opts =
            zip::write::SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
        let err_acc = pack_backup_project(
            &mut zw,
            opts,
            0,
            2,
            &info,
            &mut 0usize,
            &mut 0u64,
            &mut Vec::new(),
            &mut BTreeMap::new(),
            &|_| {},
        )
        .expect_err("unreadable parent must fail stat");
        assert!(err_acc.contains("无法访问项目目录"), "{err_acc}");
        assert!(assert_path_chain_has_no_symlink(&inner_proj, "测试").is_err());
        assert!(check_import_zip_present(&inner_proj.join("a.zip")).is_err());
    }
}

#[test]
fn w3c4_restore_app_state_via_store_propagates_acl_error_and_extract_corrupt_lfh() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    let dir = DirGuard::new("w3c4-acl-lfh");

    // L170: restrict_file_to_current_user fails when passed app_state_path does not exist
    let (app, _win) = crate::tauri_test_harness::build_mock_app(|b| {
        b.plugin(tauri_plugin_store::Builder::new().build())
    });
    let missing_state = dir.0.join("missing-app-state.json");
    let err_acl = restore_app_state_via_store(
        app.handle(),
        &serde_json::json!({"theme": "light"}),
        &missing_state,
    )
    .expect_err("missing app_state_path must fail ACL restriction");
    assert!(!err_acl.is_empty());

    // L329: valid zip with corrupted local file header signature triggers by_name non-FileNotFound Err
    let zip_path = dir.0.join("bad_lfh.zip");
    {
        let f = fs::File::create(&zip_path).unwrap();
        let mut zw = ZipWriter::new(f);
        let opts =
            zip::write::SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
        zw.start_file("ok.txt", opts).unwrap();
        zw.write_all(b"payload").unwrap();
        zw.finish().unwrap();
    }
    let mut raw = fs::read(&zip_path).unwrap();
    raw[..4].copy_from_slice(b"XXXX");
    fs::write(&zip_path, &raw).unwrap();
    let mut ar = zip::ZipArchive::new(fs::File::open(&zip_path).unwrap()).expect("CD intact");
    let err_by_name = extract_file_from_zip(&mut ar, "ok.txt", 1024)
        .expect_err("corrupt local header must fail by_name");
    assert!(err_by_name.contains("访问 zip 内文件"), "{err_by_name}");
}

#[cfg(unix)]
#[test]
fn w3c4_unix_backup_walk_error_fifo_skip_and_enotdir() {
    use std::os::unix::fs::PermissionsExt;

    struct RestoreMode(PathBuf, u32);
    impl Drop for RestoreMode {
        fn drop(&mut self) {
            let _ = fs::set_permissions(&self.0, fs::Permissions::from_mode(self.1));
        }
    }

    let _serial = crate::tauri_test_harness::global_test_serial();
    let _reset = ResetBackupCancel;
    BACKUP_CANCEL.store(false, Ordering::SeqCst);

    let dir = DirGuard::new("w3c4-unix-walk");

    // L359: assert_path_chain_has_no_symlink hits ENOTDIR on regular_file/child (even as root)
    let reg_file = dir.0.join("reg_file");
    fs::write(&reg_file, b"x").unwrap();
    let err_chain = assert_path_chain_has_no_symlink(&reg_file.join("child"), "测试")
        .expect_err("ENOTDIR in path chain must fail");
    assert!(err_chain.contains("无法检查测试路径"), "{err_chain}");

    // L238-239: unreadable subdir during WalkDir yields depth=1 Err (non-root only)
    let walk_base = dir.0.join("walk_base");
    let locked_sub = walk_base.join("locked");
    fs::create_dir_all(&locked_sub).unwrap();
    let orig = fs::metadata(&locked_sub).unwrap().permissions().mode();
    fs::set_permissions(&locked_sub, fs::Permissions::from_mode(0o000)).unwrap();
    let _restore = RestoreMode(locked_sub.clone(), orig);
    if fs::read_dir(&locked_sub).is_err() {
        let mut cur = Cursor::new(Vec::new());
        let mut zw = ZipWriter::new(DynWriteSeek(&mut cur));
        let err_walk = add_dir_to_zip_with_hashes(
            &mut zw,
            &walk_base,
            "p",
            &mut 0usize,
            &mut 0u64,
            &mut Vec::new(),
            &AtomicBool::new(false),
            &mut BTreeMap::new(),
        )
        .expect_err("unreadable subdir must abort walk");
        assert!(err_walk.contains("备份遍历失败"), "{err_walk}");
    }

    // L291: FIFO entry exercises false branch of `else if entry.file_type().is_file()`
    let fifo_base = dir.0.join("fifo_base");
    fs::create_dir_all(&fifo_base).unwrap();
    let fifo_path = fifo_base.join("pipe");
    let mkfifo_ok = std::process::Command::new("mkfifo")
        .arg(&fifo_path)
        .status()
        .is_ok_and(|s| s.success());
    if mkfifo_ok {
        let mut cur = Cursor::new(Vec::new());
        let mut zw = ZipWriter::new(DynWriteSeek(&mut cur));
        let mut count = 0usize;
        add_dir_to_zip_with_hashes(
            &mut zw,
            &fifo_base,
            "p",
            &mut count,
            &mut 0u64,
            &mut Vec::new(),
            &AtomicBool::new(false),
            &mut BTreeMap::new(),
        )
        .expect("FIFO entry should be ignored without error");
        assert_eq!(count, 0);
        let _ = zw.finish();
    }
}

#[test]
fn issue_182_finalize_or_rollback_rolls_back_projects_and_app_state_when_store_sync_fails() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    let _reset = ResetBackupCancel;
    BACKUP_CANCEL.store(false, Ordering::SeqCst);

    let dir = DirGuard::new("issue182-store-rb");
    let proj = dir.0.join("book-rb");
    let state_dir = dir.0.join("state");
    fs::create_dir_all(proj.join("QM")).unwrap();
    fs::create_dir_all(&state_dir).unwrap();
    fs::write(proj.join("QM/ch1.md"), "FROM-BACKUP-CH1").unwrap();
    fs::write(proj.join("QM/ch2.md"), "FROM-BACKUP-CH2").unwrap();

    let backup_state_src = dir.0.join("backup-state-src.json");
    fs::write(&backup_state_src, r#"{"theme":"backup-theme"}"#).unwrap();

    let zip_path = dir.0.join("rb-test.zip");
    let exported = do_export_backup(
        ExportParams {
            save_path: zip_path.to_string_lossy().to_string(),
            local_storage_data: serde_json::json!({}),
            projects: vec![ProjectBackupInfo {
                id: "p1".into(),
                path: proj.to_string_lossy().to_string(),
                name: "BookRB".into(),
            }],
            passphrase: None,
        },
        &backup_state_src,
        |_| {},
    )
    .expect("export ok");
    assert!(exported.success);

    // 修改现役项目与现役 app-state.json
    fs::write(proj.join("QM/ch1.md"), "LIVE-CH1").unwrap();
    fs::remove_file(proj.join("QM/ch2.md")).unwrap();
    let live_state_path = state_dir.join("app-state.json");
    fs::write(&live_state_path, r#"{"theme":"live-theme"}"#).unwrap();

    let prepared = prepare_import_backup_commit(
        ImportParams {
            zip_path: zip_path.to_string_lossy().to_string(),
            strategy: ImportStrategy::Full,
            projects: None,
            allow_legacy_unverified: false,
            passphrase: None,
        },
        &state_dir,
        None,
        &|_| {},
    )
    .expect("prepare commit ok");

    let pending = match prepared {
        PreparedImportOutcome::Pending(p) => p,
        PreparedImportOutcome::EarlyReturn(_) => panic!("expected pending commit"),
    };
    assert_eq!(pending.committed_journals.len(), 1);
    let staging_root = pending.committed_journals[0].staging_root.clone();
    assert!(
        staging_root.exists(),
        "rollback journal staging_root must remain alive until store sync succeeds"
    );
    assert_eq!(
        fs::read_to_string(proj.join("QM/ch1.md")).unwrap(),
        "FROM-BACKUP-CH1"
    );

    // 模拟 restore_app_state_via_store 失败 -> 必须逆序回滚项目与 app-state.json 并清理 staging
    let err = finalize_or_rollback_import_commit(
        pending,
        |_, _| Err("simulated store save failure".to_string()),
        &|_| {},
    )
    .expect_err("store sync failure must return Err");
    assert!(err.contains("simulated store save failure"), "{err}");
    assert_eq!(
        fs::read_to_string(proj.join("QM/ch1.md")).unwrap(),
        "LIVE-CH1",
        "project file must be rolled back when store sync fails"
    );
    assert!(
        !proj.join("QM/ch2.md").exists(),
        "newly created project file must be removed on rollback"
    );
    assert_eq!(
        fs::read_to_string(&live_state_path).unwrap(),
        r#"{"theme":"live-theme"}"#,
        "previous app-state.json must be restored when store sync fails"
    );
    assert!(
        !staging_root.exists(),
        "rollback journal staging_root must be cleaned up after rollback"
    );
}
