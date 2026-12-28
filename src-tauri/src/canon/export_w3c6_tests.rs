// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use std::fs;
use std::path::PathBuf;

use super::*;

fn w3c6_export_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "nb-w3c6-export-{tag}-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    fs::create_dir_all(&dir).unwrap();
    dir
}

#[test]
fn w3c6_flush_zip_err_finalize_errors_and_sidecar_fallback_name() {
    let base = w3c6_export_dir("finalize");
    let proj = base.join("proj");
    fs::create_dir_all(proj.join("QM")).unwrap();
    fs::write(proj.join("QM/doc.md"), b"tiny").unwrap();
    let roots = ComponentRoots::from_project(&proj).unwrap();

    // 1) Read-only File passed to pack_entries_and_manifest: small zip stays in 256 KiB BufWriter
    //    until into_inner() flushes, triggering flush_zip_err (F_miss + L355).
    let ro_path = base.join("readonly.zip");
    fs::write(&ro_path, b"").unwrap();
    let ro_file = fs::File::open(&ro_path).unwrap();
    let err_flush = pack_entries_and_manifest(None, "proj", &roots, &[], ro_file, None, None)
        .expect_err("flush to read-only file must fail");
    assert!(
        err_flush.contains("刷新 zip 写入缓冲失败") || err_flush.contains("写入 manifest 失败"),
        "{err_flush}"
    );
    let mut bw = std::io::BufWriter::new(fs::File::open(&ro_path).unwrap());
    std::io::Write::write_all(&mut bw, b"x").unwrap();
    let inner_err = bw.into_inner().expect_err("flush to ro file must fail");
    assert!(flush_zip_err(inner_err).contains("刷新 zip 写入缓冲失败"));

    // 2) finalize_packed_zip with missing staged file hits stream_file_sha256 error (L368).
    let missing_out = base.join("out-missing.zip");
    let (_f, staged_missing) =
        crate::commands::fs_atomic_batch::StagedBytes::create_staged_file(&missing_out, None)
            .unwrap();
    drop(_f);
    let _ = fs::remove_file(&staged_missing.path);
    assert!(finalize_packed_zip(staged_missing, &missing_out, 0, vec![], None).is_err());

    // 3) finalize_packed_zip where output.sha256 is a directory hits write_checksum_sidecar error (L381).
    let blocked_out = base.join("out-sidecar-dir.zip");
    fs::create_dir_all(sidecar_path(&blocked_out)).unwrap();
    let (mut f2, staged_ok) =
        crate::commands::fs_atomic_batch::StagedBytes::create_staged_file(&blocked_out, None)
            .unwrap();
    std::io::Write::write_all(&mut f2, b"zip-bytes").unwrap();
    drop(f2);
    assert!(finalize_packed_zip(staged_ok, &blocked_out, 0, vec![], None).is_err());

    // 4) pack_project_with_cancel with missing parent dir hits StagedBytes::create_staged_file error (L449).
    let nonexistent_out = base.join("no-such-dir").join("backup.zip");
    assert!(pack_project_with_cancel(None, &proj, &nonexistent_out, None, "proj", None).is_err());

    let _ = fs::remove_dir_all(&base);
}

#[cfg(unix)]
#[test]
fn w3c6_unix_export_eisdir_long_sidecar_and_permission_errors() {
    use std::os::unix::fs::PermissionsExt;

    struct RestoreMode(PathBuf, u32);
    impl Drop for RestoreMode {
        fn drop(&mut self) {
            let _ = fs::set_permissions(&self.0, fs::Permissions::from_mode(self.1));
        }
    }

    let base = w3c6_export_dir("unix-errs");

    // 1) Opening a directory and passing to copy_and_hash_buffered_with_limit hits read() EISDIR.
    let mut dir_file = fs::File::open(&base).unwrap();
    let mut sink = Vec::new();
    assert!(copy_and_hash_buffered_with_limit(
        &mut dir_file,
        &mut sink,
        None,
        PackLimits::standard().max_entry_bytes,
    )
    .is_err());

    // 2) output_zip filename length 253 -> sidecar length 260 (>255 ENAMETOOLONG on Linux) hits L412.
    let proj_ok = base.join("proj-ok");
    fs::create_dir_all(proj_ok.join("QM")).unwrap();
    fs::write(proj_ok.join("QM/a.md"), b"ok").unwrap();
    let long_zip = base.join(format!("{}.zip", "a".repeat(249)));
    assert!(pack_project_with_cancel(None, &proj_ok, &long_zip, None, "proj-ok", None).is_err());

    // 3) Unreadable QM subdir inside project hits enumerate_entries error in pack_project_with_cancel (L442).
    let proj_enum = base.join("proj-enum");
    let qm_locked = proj_enum.join("QM");
    fs::create_dir_all(&qm_locked).unwrap();
    let qm_mode = fs::metadata(&qm_locked).unwrap().permissions().mode();
    let qm_guard = RestoreMode(qm_locked.clone(), qm_mode);
    fs::set_permissions(&qm_locked, fs::Permissions::from_mode(0o000)).unwrap();
    if fs::read_dir(&qm_locked).is_err() {
        let out_enum = base.join("enum.zip");
        assert!(
            pack_project_with_cancel(None, &proj_enum, &out_enum, None, "proj-enum", None).is_err()
        );
    }
    drop(qm_guard);

    // 4) Non-executable project dir (chmod 0o600: lstat(project) succeeds, lstat(project/.novel) EACCES)
    //    hits ComponentRoots::from_project error in L420, L729, and L938.
    let proj_nox = base.join("proj-nox");
    fs::create_dir_all(proj_nox.join(".novel")).unwrap();
    let nox_mode = fs::metadata(&proj_nox).unwrap().permissions().mode();
    let nox_guard = RestoreMode(proj_nox.clone(), nox_mode);
    fs::set_permissions(&proj_nox, fs::Permissions::from_mode(0o600)).unwrap();
    if fs::symlink_metadata(proj_nox.join(".novel")).is_err() {
        assert!(pack_project_with_cancel(
            None,
            &proj_nox,
            &base.join("nox.zip"),
            None,
            "nox",
            None
        )
        .is_err());
        let mut warnings = Vec::new();
        assert!(auto_backup_before_restore(
            None,
            &proj_nox,
            &base.join("st"),
            &proj_nox.join("backups/auto"),
            "s1",
            None,
            FORMAT_VERSION,
            &mut warnings,
        )
        .is_err());
        assert!(auto_backup_impl_with_cancel(
            &CanonAutoBackupRequest {
                project_path: proj_nox.to_string_lossy().to_string(),
                reason: "w3c6".to_string(),
                include_drafts: None,
            },
            None,
            None,
        )
        .is_err());
    }
    drop(nox_guard);

    // 5) write_checksum_sidecar on `/` hits "backup.zip" fallback (L477) without creating `/.sha256`
    //    when running as non-root (skip under writable root).
    let root_probe = std::path::Path::new("/.w3c6_root_probe");
    if !std::path::Path::new("/.sha256").exists() {
        if fs::write(root_probe, b"x").is_err() {
            assert!(write_checksum_sidecar(std::path::Path::new("/"), &"0".repeat(64)).is_err());
        } else {
            let _ = fs::remove_file(root_probe);
        }
    }

    let _ = fs::remove_dir_all(&base);
}

#[test]
fn w3c10_pack_limits_and_finalize_meta_err() {
    let base = w3c6_export_dir("w3c10-limits");

    // 1) 16B file with max_entry_bytes = 8 hits L218-223.
    let big_file = base.join("sixteen.bin");
    fs::write(&big_file, vec![b'x'; 16]).unwrap();
    let mut src = fs::File::open(&big_file).unwrap();
    let mut sink = Vec::new();
    let entry_err = copy_and_hash_buffered_with_limit(&mut src, &mut sink, None, 8)
        .expect_err("16B file must exceed 8B limit");
    assert!(entry_err.contains("单文件大小上限 8 字节"), "{entry_err}");

    // 2) Two 6B entries with max_total_bytes = 8 hits L278-283.
    let proj = base.join("proj");
    let qm = proj.join("QM");
    fs::create_dir_all(&qm).unwrap();
    let a = qm.join("a.md");
    let b = qm.join("b.md");
    fs::write(&a, b"123456").unwrap();
    fs::write(&b, b"abcdef").unwrap();
    let roots = ComponentRoots::from_project(&proj).unwrap();
    let entries = vec![("wiki/a.md".to_string(), a), ("wiki/b.md".to_string(), b)];
    let mut cursor = std::io::Cursor::new(Vec::<u8>::new());
    let total_err = pack_entries_and_manifest_into_with_limits(
        None,
        "proj",
        &roots,
        &entries,
        crate::err_ctx::DynWriteSeek(&mut cursor),
        None,
        None,
        PackLimits {
            max_entries: 10,
            max_entry_bytes: 100,
            max_total_bytes: 8,
        },
    )
    .expect_err("12B total must exceed 8B limit");
    assert!(
        total_err.contains("总大小超过安全上限 8 字节"),
        "{total_err}"
    );

    // 3) finalize_packed_zip_with_meta with injected Err hits L372-374.
    let out_zip = base.join("out-meta-err.zip");
    let (mut f, staged) =
        crate::commands::fs_atomic_batch::StagedBytes::create_staged_file(&out_zip, None).unwrap();
    std::io::Write::write_all(&mut f, b"zip-bytes").unwrap();
    drop(f);
    let meta_err = match finalize_packed_zip_with_meta(staged, &out_zip, 1, vec![], None, &|_| {
        Err(std::io::Error::other("w3c10 meta fail"))
    }) {
        Ok(_) => panic!("injected metadata error must fail"),
        Err(e) => e,
    };
    assert!(meta_err.contains("读取备份文件大小失败"), "{meta_err}");

    let _ = fs::remove_dir_all(&base);
}
