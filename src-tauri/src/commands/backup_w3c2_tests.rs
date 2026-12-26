use super::*;
use std::io::{Cursor, Seek, SeekFrom};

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
                "injected backup write fail {idx}"
            )));
        }
        self.inner.write(buf)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        if self.failed {
            return Err(std::io::Error::other("injected backup flush fail"));
        }
        self.inner.flush()
    }
}

impl Seek for FailingWriter {
    fn seek(&mut self, pos: SeekFrom) -> std::io::Result<u64> {
        if self.failed {
            return Err(std::io::Error::other("injected backup seek fail"));
        }
        self.inner.seek(pos)
    }
}

struct ResetBackupCancel;

impl Drop for ResetBackupCancel {
    fn drop(&mut self) {
        BACKUP_CANCEL.store(false, Ordering::SeqCst);
    }
}

#[test]
fn backup_zip_writers_propagate_every_write_failure() {
    let base = std::env::temp_dir().join(format!("niko-backup-w3c2-zip-{}", uuid::Uuid::new_v4()));
    let proj_dir = base.join("proj");
    fs::create_dir_all(proj_dir.join("sub")).unwrap();
    fs::write(proj_dir.join("sub/note.md"), b"hello").unwrap();
    let opts =
        zip::write::SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
    let projects = vec![ProjectBackupInfo {
        id: "p1".to_string(),
        path: proj_dir.to_string_lossy().to_string(),
        name: "Demo".to_string(),
    }];

    // add_dir_to_zip_with_hashes
    let mut saw_err = false;
    let mut ok = false;
    let cancel = AtomicBool::new(false);
    for fail_at in 0..48 {
        let mut w = FailingWriter::new(fail_at);
        let mut zw = ZipWriter::new(DynWriteSeek(&mut w));
        let mut count = 0usize;
        let mut total = 0u64;
        let mut warnings = Vec::new();
        let mut hashes = BTreeMap::new();
        match add_dir_to_zip_with_hashes(
            &mut zw,
            &proj_dir,
            "projects/p1",
            &mut count,
            &mut total,
            &mut warnings,
            &cancel,
            &mut hashes,
        ) {
            Err(_) => saw_err = true,
            Ok(()) => {
                ok = true;
                break;
            }
        }
    }
    assert!(saw_err && ok);

    // write_backup_registry_entry
    let mut saw_reg_err = false;
    let mut reg_ok = false;
    for fail_at in 0..24 {
        let mut w = FailingWriter::new(fail_at);
        let mut zw = ZipWriter::new(DynWriteSeek(&mut w));
        let mut hashes = BTreeMap::new();
        match write_backup_registry_entry(&mut zw, opts, &projects, &mut hashes) {
            Err(e) => {
                saw_reg_err = true;
                assert!(e.contains("registry"), "{e}");
            }
            Ok(()) => {
                reg_ok = true;
                break;
            }
        }
    }
    assert!(saw_reg_err && reg_ok);

    // write_backup_manifest_entry
    let mut saw_man_err = false;
    let mut man_ok = false;
    for fail_at in 0..24 {
        let mut w = FailingWriter::new(fail_at);
        let mut zw = ZipWriter::new(DynWriteSeek(&mut w));
        match write_backup_manifest_entry(&mut zw, opts, &projects, BTreeMap::new()) {
            Err(e) => {
                saw_man_err = true;
                assert!(e.contains("manifest"), "{e}");
            }
            Ok(()) => {
                man_ok = true;
                break;
            }
        }
    }
    assert!(saw_man_err && man_ok);

    let _ = fs::remove_dir_all(&base);
}

#[test]
fn resolve_safe_zip_dest_and_extract_file_cover_edge_branches() {
    let base = std::env::temp_dir().join(format!("niko-backup-w3c2-edge-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&base).unwrap();
    let canon = base.canonicalize().unwrap();

    assert!(
        resolve_safe_zip_dest(&canon, "projects/p1/", "projects/p1/")
            .unwrap()
            .is_none()
    );
    assert!(resolve_safe_zip_dest(&canon, "projects/p1/a//", "projects/p1/").is_err());
    assert!(resolve_safe_zip_dest(&canon, "projects/p1/.git/config", "projects/p1/").is_err());
    assert!(resolve_safe_zip_dest(&canon, "projects/p1/../escape", "projects/p1/").is_err());
    assert!(resolve_safe_zip_dest(&canon, "projects/p1/a\\b", "projects/p1/").is_err());

    // 构造一个压缩方法非法的 zip 以覆盖 extract_file_from_zip 的非 FileNotFound 错误分支
    let bad_zip = base.join("bad_method.zip");
    {
        let f = fs::File::create(&bad_zip).unwrap();
        let mut zw = ZipWriter::new(f);
        zw.start_file(
            "x.txt",
            zip::write::SimpleFileOptions::default().compression_method(CompressionMethod::Stored),
        )
        .unwrap();
        zw.write_all(b"abc").unwrap();
        zw.finish().unwrap();
    }
    let mut bytes = fs::read(&bad_zip).unwrap();
    // 修改本地文件头 compression method（offset 8..10）与中央目录压缩方法为 99（不支持）
    if bytes.len() > 10 && &bytes[0..4] == b"PK\x03\x04" {
        bytes[8] = 99;
        bytes[9] = 0;
    }
    if let Some(cd_pos) = bytes.windows(4).position(|w| w == b"PK\x01\x02") {
        if bytes.len() > cd_pos + 12 {
            bytes[cd_pos + 10] = 99;
            bytes[cd_pos + 11] = 0;
        }
    }
    fs::write(&bad_zip, &bytes).unwrap();
    if let Ok(mut ar) = zip::ZipArchive::new(fs::File::open(&bad_zip).unwrap()) {
        let err = extract_file_from_zip(&mut ar, "x.txt", 1024)
            .expect_err("unsupported compression method must fail");
        assert!(err.contains("失败"), "{err}");
    }

    let _ = fs::remove_dir_all(&base);
}

#[test]
fn export_cancel_and_pack_project_error_branches() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    let _reset = ResetBackupCancel;

    let base =
        std::env::temp_dir().join(format!("niko-backup-w3c2-cancel-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&base).unwrap();

    // 1) add_dir_to_zip_with_hashes 遇到 cancel=true
    let cancel = AtomicBool::new(true);
    let mut cursor = Cursor::new(Vec::new());
    let mut zw = ZipWriter::new(DynWriteSeek(&mut cursor));
    let mut count = 0usize;
    let mut total = 0u64;
    let mut warnings = Vec::new();
    let mut hashes = BTreeMap::new();
    let err_cancel_dir = add_dir_to_zip_with_hashes(
        &mut zw,
        &base,
        "projects/p1",
        &mut count,
        &mut total,
        &mut warnings,
        &cancel,
        &mut hashes,
    )
    .expect_err("cancelled walk must fail");
    assert_eq!(err_cancel_dir, "备份已取消");

    // 2) do_export_backup_inner save_path 是目录
    BACKUP_CANCEL.store(false, Ordering::SeqCst);
    let dir_target = base.join("out-dir.zip");
    fs::create_dir_all(&dir_target).unwrap();
    let err_dir_target = do_export_backup_inner(
        ExportParams {
            save_path: dir_target.to_string_lossy().to_string(),
            local_storage_data: serde_json::json!({}),
            projects: vec![],
            passphrase: None,
        },
        &base.join("app-state.json"),
        &|_| {},
    )
    .expect_err("dir save_path must fail");
    assert!(
        err_dir_target.contains("目标路径是目录"),
        "{err_dir_target}"
    );

    // 3) pack_backup_project: 项目路径是文件 / 不存在 / BACKUP_CANCEL=true
    let opts =
        zip::write::SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
    let file_proj = base.join("not-a-dir");
    fs::write(&file_proj, b"x").unwrap();
    let err_file_proj = pack_backup_project(
        &mut zw,
        opts,
        0,
        2,
        &ProjectBackupInfo {
            id: "p1".to_string(),
            path: file_proj.to_string_lossy().to_string(),
            name: "BadProj".to_string(),
        },
        &mut count,
        &mut total,
        &mut warnings,
        &mut hashes,
        &|_| {},
    )
    .expect_err("file as project dir must fail");
    assert!(
        err_file_proj.contains("项目路径不是有效目录"),
        "{err_file_proj}"
    );

    pack_backup_project(
        &mut zw,
        opts,
        0,
        2,
        &ProjectBackupInfo {
            id: "p2".to_string(),
            path: base.join("nonexistent-proj").to_string_lossy().to_string(),
            name: "MissingProj".to_string(),
        },
        &mut count,
        &mut total,
        &mut warnings,
        &mut hashes,
        &|_| {},
    )
    .expect("missing project warns and skips");
    assert!(warnings.iter().any(|w| w.contains("项目路径不存在")));

    BACKUP_CANCEL.store(true, Ordering::SeqCst);
    let err_export_cancel = do_export_backup_inner(
        ExportParams {
            save_path: base.join("cancelled.zip").to_string_lossy().to_string(),
            local_storage_data: serde_json::json!({}),
            projects: vec![],
            passphrase: None,
        },
        &base.join("app-state.json"),
        &|_| {},
    )
    .expect_err("cancelled export must fail");
    assert_eq!(err_export_cancel, "备份已取消");

    // 4) resolve_import_expected_hashes & check_import_zip_present & open_validated_backup_archive
    let mut warn2 = Vec::new();
    let empty = BTreeMap::new();
    assert!(
        resolve_import_expected_hashes(&empty, false, false, &mut warn2)
            .unwrap()
            .is_none()
    );
    assert!(resolve_import_expected_hashes(&empty, true, false, &mut warn2).is_err());
    assert!(
        resolve_import_expected_hashes(&empty, true, true, &mut warn2)
            .unwrap()
            .is_none()
    );
    assert!(!warn2.is_empty());

    let missing_res = do_import_backup_inner(
        ImportParams {
            zip_path: base.join("nope.zip").to_string_lossy().to_string(),
            strategy: ImportStrategy::GlobalOnly,
            projects: None,
            allow_legacy_unverified: false,
            passphrase: None,
        },
        &base,
        &|_| {},
    )
    .expect("missing zip returns Ok(success=false)");
    assert!(!missing_res.success);
    assert_eq!(missing_res.error.as_deref(), Some("备份文件不存在"));

    let corrupt_zip = base.join("corrupt.zip");
    fs::write(&corrupt_zip, b"not a zip").unwrap();
    assert!(open_validated_backup_archive(&corrupt_zip).is_err());
    assert!(open_validated_backup_archive(&base.join("missing.zip")).is_err());

    let _ = fs::remove_dir_all(&base);
}
