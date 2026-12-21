// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::commands::backup;
use std::io::Write;

struct DirGuard(PathBuf);

impl DirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "niko-bstage-w3c5-{tag}-{}-{}",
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

fn write_zip(path: &Path, entries: &[(&str, &[u8])]) {
    let f = fs::File::create(path).expect("create zip");
    let mut zw = zip::ZipWriter::new(f);
    let opts =
        zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
    for (name, data) in entries {
        zw.start_file(*name, opts).expect("start file");
        zw.write_all(data).expect("write data");
    }
    zw.finish().expect("finish zip");
}

/// Craft a minimal uncompressed ZIP with `count` tiny stored entries (fast in RAM).
fn write_raw_many_entry_zip(path: &Path, count: usize) {
    let mut out = Vec::<u8>::with_capacity(count * 80 + 32);
    let mut cd = Vec::<u8>::with_capacity(count * 50);
    for i in 0..count {
        let name = format!("f{i}");
        let nb = name.as_bytes();
        let offset = out.len() as u32;
        out.extend_from_slice(&[0x50, 0x4b, 0x03, 0x04]);
        out.extend_from_slice(&20u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u32.to_le_bytes());
        out.extend_from_slice(&0u32.to_le_bytes());
        out.extend_from_slice(&0u32.to_le_bytes());
        out.extend_from_slice(&(nb.len() as u16).to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(nb);

        cd.extend_from_slice(&[0x50, 0x4b, 0x01, 0x02]);
        cd.extend_from_slice(&20u16.to_le_bytes());
        cd.extend_from_slice(&20u16.to_le_bytes());
        cd.extend_from_slice(&0u16.to_le_bytes());
        cd.extend_from_slice(&0u16.to_le_bytes());
        cd.extend_from_slice(&0u16.to_le_bytes());
        cd.extend_from_slice(&0u16.to_le_bytes());
        cd.extend_from_slice(&0u32.to_le_bytes());
        cd.extend_from_slice(&0u32.to_le_bytes());
        cd.extend_from_slice(&0u32.to_le_bytes());
        cd.extend_from_slice(&(nb.len() as u16).to_le_bytes());
        cd.extend_from_slice(&0u16.to_le_bytes());
        cd.extend_from_slice(&0u16.to_le_bytes());
        cd.extend_from_slice(&0u16.to_le_bytes());
        cd.extend_from_slice(&0u16.to_le_bytes());
        cd.extend_from_slice(&0u32.to_le_bytes());
        cd.extend_from_slice(&offset.to_le_bytes());
        cd.extend_from_slice(nb);
    }
    let cd_offset = out.len() as u32;
    let cd_size = cd.len() as u32;
    out.extend_from_slice(&cd);
    out.extend_from_slice(&[0x50, 0x4b, 0x05, 0x06]);
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&(count as u16).to_le_bytes());
    out.extend_from_slice(&(count as u16).to_le_bytes());
    out.extend_from_slice(&cd_size.to_le_bytes());
    out.extend_from_slice(&cd_offset.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    fs::write(path, out).expect("write many-entry zip");
}

#[test]
fn w3c5_stage_parent_blocker_global_oversize_and_entry_limit() {
    let dir = DirGuard::new("cross-edges");
    let target = dir.0.join("live");
    let staging = dir.0.join("staging");
    fs::create_dir_all(&target).unwrap();
    fs::create_dir_all(&staging).unwrap();
    let canon = target.canonicalize().unwrap();

    // L288: staging parent blocked by regular file -> create_dir_all fails
    fs::write(staging.join("blk"), b"file").unwrap();
    let z_blk = dir.0.join("blk.zip");
    write_zip(&z_blk, &[("projects/p1/blk/child.txt", b"data")]);
    {
        let mut ar = zip::ZipArchive::new(fs::File::open(&z_blk).unwrap()).unwrap();
        let planned = vec![(
            "projects/p1/blk/child.txt".to_string(),
            canon.join("blk").join("child.txt"),
            false,
        )];
        let err = stage_zip_entries_to_dir_with_integrity(
            &mut ar, &planned, &canon, &staging, 1024, 4096, None,
        )
        .map(|_| ())
        .expect_err("file blocking staging parent must fail");
        assert!(err.contains("创建暂存父目录失败"), "{err}");
    }

    // L440: stage_global_backup_data_with_integrity rejects oversized app-state.json
    let oversize = vec![b'a'; (backup::MAX_BACKUP_METADATA_BYTES as usize) + 16];
    let z_big_state = dir.0.join("big-state.zip");
    write_zip(&z_big_state, &[("global/app-state.json", &oversize)]);
    {
        let mut ar = zip::ZipArchive::new(fs::File::open(&z_big_state).unwrap()).unwrap();
        let err = stage_global_backup_data_with_integrity(&mut ar, None)
            .map(|_| ())
            .expect_err("oversized app-state must fail");
        assert!(err.contains("超过大小上限"), "{err}");
    }

    // L464: stage_global_backup_data_with_integrity rejects oversized local-storage.json
    let z_big_ls = dir.0.join("big-ls.zip");
    write_zip(&z_big_ls, &[("global/local-storage.json", &oversize)]);
    {
        let mut ar = zip::ZipArchive::new(fs::File::open(&z_big_ls).unwrap()).unwrap();
        let err = stage_global_backup_data_with_integrity(&mut ar, None)
            .map(|_| ())
            .expect_err("oversized local-storage must fail");
        assert!(err.contains("超过大小上限"), "{err}");
    }

    // L523: prepare_project_staging_from_zip rejects archive exceeding MAX_BACKUP_ENTRIES
    let z_many = dir.0.join("many.zip");
    write_raw_many_entry_zip(&z_many, backup::MAX_BACKUP_ENTRIES + 1);
    {
        let mut ar = zip::ZipArchive::new(fs::File::open(&z_many).unwrap()).unwrap();
        let err = prepare_project_staging_from_zip(&mut ar, "projects/p1/", &target, None)
            .map(|_| ())
            .expect_err("archive over MAX_BACKUP_ENTRIES must fail");
        assert!(err.contains("超过安全上限"), "{err}");
    }

    // L851: commit_staged_entries_with_rollback with Path::new("") hits parent() == None fallback
    let dummy_staged = dir.0.join("dummy-staged.bin");
    fs::write(&dummy_staged, b"data").unwrap();
    let res_empty = commit_staged_entries_with_rollback(
        &canon,
        Path::new(""),
        &[(dummy_staged.clone(), canon.join("dest.bin"), false)],
    );
    match res_empty {
        Ok(written) => {
            assert_eq!(written, 1);
            assert!(canon.join("dest.bin").is_file());
        }
        Err((msg, _)) => assert!(msg.contains("创建回滚备份目录失败"), "{msg}"),
    }

    // L883: backup_root pointing at an existing file fails create_dir_all
    let bak_blocker = dir.0.join("bak-blocker");
    fs::write(&bak_blocker, b"x").unwrap();
    fs::write(&dummy_staged, b"data2").unwrap();
    let err_bak = commit_staged_entries_with_rollback(
        &canon,
        &bak_blocker,
        &[(dummy_staged, canon.join("dest2.bin"), false)],
    )
    .map(|_| ())
    .expect_err("file backup_root must fail create_dir_all");
    assert!(err_bak.0.contains("创建回滚备份目录失败"), "{}", err_bak.0);
}

#[test]
fn w3c5_two_phase_atomic_cleanup_and_rollback_batch_edges() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    let dir = DirGuard::new("batch-clean");
    let p1 = dir.0.join("p1");
    let p2 = dir.0.join("p2");
    fs::create_dir_all(&p1).unwrap();
    fs::create_dir_all(&p2).unwrap();
    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&dir.0).expect("grant temp dir");

    // L660: Phase 1 succeeds for p1 and fails for p2 (bad hash) -> cleanup_staged_batch removes p1 staging
    let z = dir.0.join("two.zip");
    write_zip(
        &z,
        &[
            ("projects/p1/a.md", b"ok"),
            ("projects/p2/b.md", b"corrupted"),
        ],
    );
    let mut hashes = BTreeMap::new();
    hashes.insert("projects/p1/a.md".to_string(), sha256_hex(b"ok"));
    hashes.insert("projects/p2/b.md".to_string(), sha256_hex(b"expected"));
    let targets = vec![
        (
            "p1".to_string(),
            p1.to_string_lossy().to_string(),
            "P1".to_string(),
        ),
        (
            "p2".to_string(),
            p2.to_string_lossy().to_string(),
            "P2".to_string(),
        ),
    ];
    let mut ar = zip::ZipArchive::new(fs::File::open(&z).unwrap()).unwrap();
    let (results, _, _) =
        restore_projects_from_zip(&mut ar, &targets, Some(&hashes), true, &|_| {})
            .expect("returns structured failure batch");
    assert_eq!(results.len(), 2);
    assert!(!results[0].success && !results[1].success);

    // L801 & L803: rollback_failed_commit_batch removes staging for fail_idx (when empty preserved) and > fail_idx
    let s0 = dir.0.join("s0");
    let s1 = dir.0.join("s1");
    fs::create_dir_all(s0.join("files")).unwrap();
    fs::create_dir_all(s1.join("files")).unwrap();
    let staged_batch = vec![
        (
            0usize,
            p1.clone(),
            Some(PreparedProjectStaging {
                canonical_target: p1.clone(),
                staging_root: s0.clone(),
                staging_backup_root: s0.join("backups"),
                staged: Vec::new(),
            }),
        ),
        (
            1usize,
            p2.clone(),
            Some(PreparedProjectStaging {
                canonical_target: p2.clone(),
                staging_root: s1.clone(),
                staging_backup_root: s1.join("backups"),
                staged: Vec::new(),
            }),
        ),
    ];
    let res = rollback_failed_commit_batch(
        &targets,
        &staged_batch,
        &[],
        0,
        "injected commit fail".to_string(),
        &[],
    );
    assert_eq!(res.len(), 2);
    assert!(!s0.exists() && !s1.exists());
}

#[cfg(unix)]
#[test]
fn w3c5_unix_backup_stage_symlink_live_dest_and_write_only_staged_read_error() {
    use std::os::unix::fs::{symlink, PermissionsExt};

    struct ModeRestore(PathBuf, u32);
    impl Drop for ModeRestore {
        fn drop(&mut self) {
            let _ = fs::set_permissions(&self.0, fs::Permissions::from_mode(self.1));
        }
    }

    let dir = DirGuard::new("unix-bstage");
    let target = dir.0.join("live");
    let outside = dir.0.join("outside");
    let staging = dir.0.join("staging");
    fs::create_dir_all(&target).unwrap();
    fs::create_dir_all(&outside).unwrap();
    fs::create_dir_all(&staging).unwrap();
    let canon = target.canonicalize().unwrap();

    // L280 & L909: live_dest itself is a symlink
    let sym_dest = canon.join("sym.txt");
    symlink(outside.join("victim.txt"), &sym_dest).unwrap();
    let z = dir.0.join("sym.zip");
    write_zip(&z, &[("projects/p1/sym.txt", b"payload")]);
    {
        let mut ar = zip::ZipArchive::new(fs::File::open(&z).unwrap()).unwrap();
        let planned = vec![("projects/p1/sym.txt".to_string(), sym_dest.clone(), false)];
        let err = stage_zip_entries_to_dir_with_integrity(
            &mut ar, &planned, &canon, &staging, 1024, 4096, None,
        )
        .map(|_| ())
        .expect_err("symlink live_dest must fail staging");
        assert!(err.contains("符号链接或重解析点"), "{err}");
    }

    let staged_f = staging.join("ok.txt");
    fs::write(&staged_f, b"payload").unwrap();
    let err_commit = commit_staged_entries_with_rollback(
        &canon,
        &dir.0.join("bak"),
        &[(staged_f, sym_dest, false)],
    )
    .map(|_| ())
    .expect_err("symlink live_dest must fail commit");
    assert!(
        err_commit.0.contains("符号链接或重解析点"),
        "{}",
        err_commit.0
    );

    // L346-349: pre-create write-only (0o200) staged file for .niko-buddy/cfg.json so create succeeds but read fails (non-root)
    let staged_cfg_dir = staging.join(".niko-buddy");
    fs::create_dir_all(&staged_cfg_dir).unwrap();
    let staged_cfg = staged_cfg_dir.join("cfg.json");
    fs::write(&staged_cfg, b"{}").unwrap();
    let orig = fs::metadata(&staged_cfg).unwrap().permissions().mode();
    fs::set_permissions(&staged_cfg, fs::Permissions::from_mode(0o200)).unwrap();
    let _restore = ModeRestore(staged_cfg.clone(), orig);
    if fs::read(&staged_cfg).is_err() {
        let z_cfg = dir.0.join("cfg.zip");
        write_zip(
            &z_cfg,
            &[("projects/p1/.niko-buddy/cfg.json", br#"{"ok":true}"#)],
        );
        let mut ar = zip::ZipArchive::new(fs::File::open(&z_cfg).unwrap()).unwrap();
        let planned = vec![(
            "projects/p1/.niko-buddy/cfg.json".to_string(),
            canon.join(".niko-buddy").join("cfg.json"),
            false,
        )];
        let err = stage_zip_entries_to_dir_with_integrity(
            &mut ar, &planned, &canon, &staging, 4096, 8192, None,
        )
        .map(|_| ())
        .expect_err("write-only staged config must fail read");
        assert!(err.contains("读取导入暂存配置失败"), "{err}");
    }
}

fn write_raw_single_entry_zip_with_flags(path: &Path, name: &[u8], flags: u16) {
    let mut out = Vec::<u8>::new();
    out.extend_from_slice(&[0x50, 0x4b, 0x03, 0x04]);
    out.extend_from_slice(&20u16.to_le_bytes());
    out.extend_from_slice(&flags.to_le_bytes());
    out.extend_from_slice(&[0u8; 18]);
    out.extend_from_slice(&(name.len() as u16).to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(name);

    let cd_offset = out.len() as u32;
    let mut cd = Vec::<u8>::new();
    cd.extend_from_slice(&[0x50, 0x4b, 0x01, 0x02]);
    cd.extend_from_slice(&20u16.to_le_bytes());
    cd.extend_from_slice(&20u16.to_le_bytes());
    cd.extend_from_slice(&flags.to_le_bytes());
    cd.extend_from_slice(&[0u8; 18]);
    cd.extend_from_slice(&(name.len() as u16).to_le_bytes());
    cd.extend_from_slice(&[0u8; 16]);
    cd.extend_from_slice(name);
    let cd_size = cd.len() as u32;
    out.extend_from_slice(&cd);

    out.extend_from_slice(&[0x50, 0x4b, 0x05, 0x06]);
    out.extend_from_slice(&[0u8; 4]);
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&cd_size.to_le_bytes());
    out.extend_from_slice(&cd_offset.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    fs::write(path, out).expect("write raw single-entry zip");
}

#[test]
fn w3c6_prepare_project_staging_invalid_utf8_and_prefix_only_entry() {
    let dir = DirGuard::new("w3c6-prefix");
    let target = dir.0.join("live");
    fs::create_dir_all(&target).unwrap();

    // L548: entry equal to zip_prefix returns Ok(None) from resolve_safe_zip_dest -> None arm
    let prefix_zip = dir.0.join("prefix-only.zip");
    write_zip(&prefix_zip, &[("projects/p1/", b"")]);
    {
        let mut ar = zip::ZipArchive::new(fs::File::open(&prefix_zip).unwrap()).unwrap();
        let staged = prepare_project_staging_from_zip(&mut ar, "projects/p1/", &target, None)
            .expect("prefix-only entry should be ignored");
        assert!(staged.is_none());
    }

    // L535: raw ZIP with invalid UTF-8 entry name (GP flag 0x0800) fails file_names() validation
    let bad_utf8_zip = dir.0.join("bad-utf8.zip");
    write_raw_single_entry_zip_with_flags(&bad_utf8_zip, b"\xff\xfe.txt", 0x0800);
    if let Ok(mut ar) = zip::ZipArchive::new(fs::File::open(&bad_utf8_zip).unwrap()) {
        if ar.file_names().any(|r| r.is_err()) {
            let err = prepare_project_staging_from_zip(&mut ar, "projects/p1/", &target, None)
                .map(|_| ())
                .expect_err("invalid UTF-8 entry name must fail");
            assert!(err.contains("非法条目名"), "{err}");
        }
    }
}

#[cfg(unix)]
#[test]
fn w3c6_unix_commit_global_rejects_symlink_app_state_json() {
    use std::os::unix::fs::symlink;

    let dir = DirGuard::new("w3c6-sym-state");
    let state_dir = dir.0.join("state");
    let outside = dir.0.join("outside");
    fs::create_dir_all(&state_dir).unwrap();
    fs::create_dir_all(&outside).unwrap();
    // L502: symlink app-state.json rejected even when running as root
    symlink(outside.join("real.json"), state_dir.join("app-state.json")).unwrap();

    let prepared = PreparedGlobalBackup {
        app_state: Some(serde_json::json!({})),
        app_state_serialized: Some("{}".to_string()),
        local_storage_data: None,
    };
    let err = commit_global_backup_data(prepared, &state_dir, &|_| {})
        .map(|_| ())
        .expect_err("symlink app-state.json must fail commit");
    assert!(err.contains("符号链接或重解析点"), "{err}");
}
