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

#[test]
fn w3c8_commit_staged_ops_injects_backup_commit_and_rollback_errors() {
    let dir = DirGuard::new("w3c8-ops");
    let target = dir.0.join("live");
    let staging = dir.0.join("staging");
    let bak_dir = staging.join("backups");
    fs::create_dir_all(&target).unwrap();
    fs::create_dir_all(&staging).unwrap();
    let canon = target.canonicalize().unwrap();

    // 1) Injected backup rename error (L932)
    let existing = canon.join("existing.txt");
    fs::write(&existing, b"orig").unwrap();
    let s_ex = staging.join("s-ex.txt");
    fs::write(&s_ex, b"new-orig").unwrap();
    let (msg_bak, preserved_bak) = commit_staged_entries_with_journal_ops(
        &canon,
        &staging,
        &bak_dir,
        &[(s_ex.clone(), existing.clone(), false)],
        &mut |_from, _to| Err(std::io::Error::other("injected backup rename")),
        &mut |p| fs::remove_file(p),
    )
    .map(|_| ())
    .expect_err("injected backup rename must fail");
    assert!(msg_bak.contains("备份现有文件失败"), "{msg_bak}");
    assert!(preserved_bak.is_empty());
    assert_eq!(fs::read(&existing).unwrap(), b"orig");

    // 2) Injected commit rename error (L937) + rollback remove error (non-NotFound, L952-959)
    //    + rollback restore rename error (L964-972)
    let s_new = staging.join("s-new.txt");
    let s_fail = staging.join("s-fail.txt");
    fs::write(&s_new, b"created").unwrap();
    fs::write(&s_fail, b"will-fail").unwrap();
    let new_dest = canon.join("new.txt");
    let fail_dest = canon.join("fail.txt");
    let (msg_rb, preserved_rb) = commit_staged_entries_with_journal_ops(
        &canon,
        &staging,
        &bak_dir,
        &[
            (s_ex, existing.clone(), false),
            (s_new, new_dest.clone(), false),
            (s_fail.clone(), fail_dest, false),
        ],
        &mut |from, to| {
            if from == s_fail.as_path() {
                Err(std::io::Error::other("injected commit rename"))
            } else if from.starts_with(&bak_dir) && to == existing.as_path() {
                Err(std::io::Error::other("injected restore rename"))
            } else {
                fs::rename(from, to)
            }
        },
        &mut |p| {
            if p == new_dest.as_path() {
                Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "injected remove fail",
                ))
            } else {
                fs::remove_file(p)
            }
        },
    )
    .map(|_| ())
    .expect_err("injected commit failure must roll back and report preserved");
    assert!(msg_rb.contains("创建目标文件失败"), "{msg_rb}");
    assert_eq!(preserved_rb.len(), 1);
    assert!(preserved_rb[0].starts_with(&bak_dir));
    let _ = fs::remove_file(&new_dest);
    let _ = fs::remove_file(&preserved_rb[0]);

    // 3) Rollback where remove_fn returns NotFound and restore succeeds (cleans up bak)
    let ex2 = canon.join("existing2.txt");
    fs::write(&ex2, b"orig2").unwrap();
    let s_ex2 = staging.join("s-ex2.txt");
    let s_new2 = staging.join("s-new2.txt");
    let s_fail2 = staging.join("s-fail2.txt");
    fs::write(&s_ex2, b"upd2").unwrap();
    fs::write(&s_new2, b"new2").unwrap();
    fs::write(&s_fail2, b"fail2").unwrap();
    let new2_dest = canon.join("new2.txt");
    let (_, preserved_clean) = commit_staged_entries_with_journal_ops(
        &canon,
        &staging,
        &bak_dir,
        &[
            (s_ex2, ex2.clone(), false),
            (s_new2, new2_dest.clone(), false),
            (s_fail2.clone(), canon.join("fail2.txt"), false),
        ],
        &mut |from, to| {
            if from == s_fail2.as_path() {
                Err(std::io::Error::other("injected commit fail 2"))
            } else {
                fs::rename(from, to)
            }
        },
        &mut |p| {
            if p == new2_dest.as_path() {
                Err(std::io::Error::from(std::io::ErrorKind::NotFound))
            } else {
                fs::remove_file(p)
            }
        },
    )
    .map(|_| ())
    .expect_err("rollback with NotFound remove must succeed cleanly");
    assert!(preserved_clean.is_empty());
    assert_eq!(fs::read(&ex2).unwrap(), b"orig2");

    // 4) Real commit_staged_entries_with_journal wrapper rollback covers real fs closures
    let real_ex = canon.join("real-ex.txt");
    fs::write(&real_ex, b"real-orig").unwrap();
    let real_s1 = staging.join("real-s1.txt");
    let real_s2 = staging.join("real-s2.txt");
    fs::write(&real_s1, b"real-upd").unwrap();
    fs::write(&real_s2, b"real-new").unwrap();
    let real_new = canon.join("real-new.txt");
    let (msg_real, preserved_real) = commit_staged_entries_with_journal(
        &canon,
        &staging,
        &bak_dir,
        &[
            (real_s1, real_ex.clone(), false),
            (real_s2, real_new.clone(), false),
            (
                staging.join("absent-staged.txt"),
                canon.join("absent-dest.txt"),
                false,
            ),
        ],
    )
    .map(|_| ())
    .expect_err("missing staged source must trigger real rollback");
    assert!(msg_real.contains("创建目标文件失败"), "{msg_real}");
    assert!(preserved_real.is_empty());
    assert_eq!(fs::read(&real_ex).unwrap(), b"real-orig");
    assert!(!real_new.exists());

    // 5) Duplicate / case-collision live_dest in both stage and commit_ops
    let z_dup = dir.0.join("dup.zip");
    write_zip(
        &z_dup,
        &[("projects/p1/Dup.md", b"a"), ("projects/p1/dup.md", b"b")],
    );
    let mut ar_dup = zip::ZipArchive::new(fs::File::open(&z_dup).unwrap()).unwrap();
    let err_stage_dup = stage_zip_entries_to_dir_with_integrity(
        &mut ar_dup,
        &[
            (
                "projects/p1/Dup.md".to_string(),
                canon.join("Dup.md"),
                false,
            ),
            (
                "projects/p1/dup.md".to_string(),
                canon.join("dup.md"),
                false,
            ),
        ],
        &canon,
        &staging,
        1024,
        4096,
        None,
    )
    .map(|_| ())
    .expect_err("case-collision in staging must fail");
    assert!(
        err_stage_dup.contains("重复或大小写冲突"),
        "{err_stage_dup}"
    );

    let (msg_dup, _) = commit_staged_entries_with_journal_ops(
        &canon,
        &staging,
        &bak_dir,
        &[
            (staging.join("x"), canon.join("Case.md"), false),
            (staging.join("y"), canon.join("case.md"), false),
        ],
        &mut |from, to| fs::rename(from, to),
        &mut |p| fs::remove_file(p),
    )
    .map(|_| ())
    .expect_err("case-collision in commit ops must fail");
    assert!(msg_dup.contains("重复或大小写冲突"), "{msg_dup}");
}

#[cfg(unix)]
#[test]
fn w3c8_unix_journal_rollback_and_enotdir() {
    use std::os::unix::fs::PermissionsExt;

    struct ModeRestore(PathBuf, u32);
    impl Drop for ModeRestore {
        fn drop(&mut self) {
            let _ = fs::set_permissions(&self.0, fs::Permissions::from_mode(self.1));
        }
    }

    let dir = DirGuard::new("w3c8-unix-rb");
    let target = dir.0.join("live");
    let staging = dir.0.join("staging");
    let bak_dir = staging.join("backups");
    fs::create_dir_all(&target).unwrap();
    fs::create_dir_all(&staging).unwrap();
    let canon = target.canonicalize().unwrap();

    // 1) ENOTDIR: regular file used as parent directory for live_dest
    let blocker = canon.join("not-a-dir");
    fs::write(&blocker, b"file").unwrap();
    let src_enotdir = staging.join("enotdir.txt");
    fs::write(&src_enotdir, b"x").unwrap();
    let (msg_enotdir, _) = commit_staged_entries_with_journal_ops(
        &canon,
        &staging,
        &bak_dir,
        &[(src_enotdir, blocker.join("child.txt"), false)],
        &mut |from, to| fs::rename(from, to),
        &mut |p| fs::remove_file(p),
    )
    .map(|_| ())
    .expect_err("file parent must fail ENOTDIR");
    assert!(msg_enotdir.contains("创建父目录失败"), "{msg_enotdir}");

    // 2) CommittedProjectJournal::rollback_and_cleanup against non-empty live_dest directory
    //    (rename of backup file over non-empty directory fails even as root on Unix).
    let live_entry = canon.join("replaced");
    fs::write(&live_entry, b"orig").unwrap();
    let s_rep = staging.join("s-rep.txt");
    fs::write(&s_rep, b"updated").unwrap();
    let (_, journal_dir) = commit_staged_entries_with_journal(
        &canon,
        &staging,
        &bak_dir,
        &[(s_rep, live_entry.clone(), false)],
    )
    .expect("initial commit succeeds");
    fs::remove_file(&live_entry).unwrap();
    fs::create_dir_all(&live_entry).unwrap();
    fs::write(live_entry.join("inside.txt"), b"keep").unwrap();
    let preserved_dir = journal_dir
        .rollback_and_cleanup()
        .expect_err("restoring file over non-empty dir must fail");
    assert!(!preserved_dir.is_empty());

    // 3) CommittedProjectJournal::rollback_and_cleanup with 0o555 parent dir (non-root guarded).
    let ro_parent = canon.join("ro-parent");
    let staging2 = dir.0.join("staging2");
    fs::create_dir_all(&ro_parent).unwrap();
    fs::create_dir_all(&staging2).unwrap();
    let created = ro_parent.join("created.txt");
    let s_created = staging2.join("s-created.txt");
    fs::write(&s_created, b"new").unwrap();
    let (_, journal_ro) = commit_staged_entries_with_journal(
        &canon,
        &staging2,
        &staging2.join("backups"),
        &[(s_created, created.clone(), false)],
    )
    .expect("commit created file succeeds");
    let orig_mode = fs::metadata(&ro_parent).unwrap().permissions().mode();
    fs::set_permissions(&ro_parent, fs::Permissions::from_mode(0o555)).unwrap();
    let _restore = ModeRestore(ro_parent.clone(), orig_mode);
    if fs::write(ro_parent.join(".probe"), b"x").is_ok() {
        return;
    }
    let preserved_ro = journal_ro
        .rollback_and_cleanup()
        .expect_err("removing created file in 0o555 parent must fail");
    assert!(preserved_ro.contains(&created));
}

#[cfg(unix)]
#[test]
fn w3c9_unix_stage_symlink_parent_and_commit_unsearchable_parent() {
    use std::os::unix::fs::{symlink, PermissionsExt};

    struct ModeRestore(PathBuf, u32);
    impl Drop for ModeRestore {
        fn drop(&mut self) {
            let _ = fs::set_permissions(&self.0, fs::Permissions::from_mode(self.1));
        }
    }

    let dir = DirGuard::new("w3c9-unix-bstage");
    let target = dir.0.join("live");
    let outside = dir.0.join("outside");
    let staging = dir.0.join("staging");
    let bak_dir = staging.join("backups");
    fs::create_dir_all(&target).unwrap();
    fs::create_dir_all(&outside).unwrap();
    fs::create_dir_all(&staging).unwrap();
    let canon = target.canonicalize().unwrap();

    // L276: existing symlink parent directory rejected by assert_no_symlink_in_ancestors.
    symlink(&outside, canon.join("sym_parent")).unwrap();
    let z = dir.0.join("sym-parent.zip");
    write_zip(&z, &[("projects/p1/sym_parent/a.txt", b"payload")]);
    {
        let mut ar = zip::ZipArchive::new(fs::File::open(&z).unwrap()).unwrap();
        let planned = vec![(
            "projects/p1/sym_parent/a.txt".to_string(),
            canon.join("sym_parent/a.txt"),
            false,
        )];
        let err_stage = match stage_zip_entries_to_dir_with_integrity(
            &mut ar, &planned, &canon, &staging, 1024, 4096, None,
        ) {
            Ok(_) => panic!("symlink parent must fail staging"),
            Err(e) => e,
        };
        assert!(err_stage.contains("符号链接或重解析点"), "{err_stage}");
    }

    // L985: unsearchable (0o000) parent causes symlink_metadata(live_dest) to fail with EACCES.
    let locked_parent = canon.join("locked_parent");
    fs::create_dir_all(&locked_parent).unwrap();
    let live_locked = locked_parent.join("a.txt");
    fs::write(&live_locked, b"orig").unwrap();
    let staged_src = staging.join("staged-a.txt");
    fs::write(&staged_src, b"new").unwrap();
    let orig_mode = fs::metadata(&locked_parent).unwrap().permissions().mode();
    fs::set_permissions(&locked_parent, fs::Permissions::from_mode(0o000)).unwrap();
    let _restore = ModeRestore(locked_parent.clone(), orig_mode);
    if fs::symlink_metadata(&live_locked).is_ok() {
        return;
    }
    let err_commit = match commit_staged_entries_with_journal_ops(
        &canon,
        &staging,
        &bak_dir,
        &[(staged_src, live_locked, false)],
        &mut |from, to| fs::rename(from, to),
        &mut |p| fs::remove_file(p),
    ) {
        Ok(_) => panic!("unsearchable parent must fail symlink_metadata inspect"),
        Err((msg, _)) => msg,
    };
    assert!(
        err_commit.contains("安全拦截") && err_commit.contains("Permission denied"),
        "{err_commit}"
    );
}

#[test]
fn w3c10_stage_and_commit_entry_ops_errors() {
    let dir = DirGuard::new("w3c10-ops");
    let target = dir.0.join("live");
    let staging = dir.0.join("staging");
    let bak_dir = staging.join("backups");
    fs::create_dir_all(target.join("sub")).unwrap();
    fs::create_dir_all(&staging).unwrap();
    let canon = target.canonicalize().unwrap();

    // L276: check_parent_ancestors Err during staging.
    let z = dir.0.join("ops.zip");
    write_zip(
        &z,
        &[
            ("projects/p1/sub/a.txt", b"hello"),
            ("projects/p1/.niko-buddy/cfg.json", br#"{"ok":true}"#),
        ],
    );
    let mut ar1 = zip::ZipArchive::new(fs::File::open(&z).unwrap()).unwrap();
    let err_parent = match stage_zip_entries_to_dir_with_ops(
        &mut ar1,
        &[(
            "projects/p1/sub/a.txt".to_string(),
            canon.join("sub/a.txt"),
            false,
        )],
        &canon,
        &staging,
        StageLimits {
            max_entry_bytes: 4096,
            max_total_bytes: 8192,
            expected_hashes: None,
        },
        &StageEntryOps {
            check_parent_ancestors: &|_, _| Err("injected parent sym".to_string()),
            is_live_symlink: &|_| false,
            write_sanitized: &|p, b| fs::write(p, b),
        },
    ) {
        Ok(_) => panic!("injected parent guard err must fail staging"),
        Err(e) => e,
    };
    assert!(
        err_parent.contains("目标父目录包含符号链接或重解析点")
            && err_parent.contains("injected parent sym"),
        "{err_parent}"
    );

    // L280: is_live_symlink true during staging.
    let mut ar2 = zip::ZipArchive::new(fs::File::open(&z).unwrap()).unwrap();
    let err_sym = match stage_zip_entries_to_dir_with_ops(
        &mut ar2,
        &[(
            "projects/p1/sub/a.txt".to_string(),
            canon.join("sub/a.txt"),
            false,
        )],
        &canon,
        &staging,
        StageLimits {
            max_entry_bytes: 4096,
            max_total_bytes: 8192,
            expected_hashes: None,
        },
        &StageEntryOps {
            check_parent_ancestors: &|_, _| Ok(()),
            is_live_symlink: &|_| true,
            write_sanitized: &|p, b| fs::write(p, b),
        },
    ) {
        Ok(_) => panic!("injected live symlink must fail staging"),
        Err(e) => e,
    };
    assert!(
        err_sym.contains("目标文件不允许为符号链接或重解析点"),
        "{err_sym}"
    );

    // L360-363: write_sanitized Err on .niko-buddy/cfg.json cleans up staged file.
    let mut ar3 = zip::ZipArchive::new(fs::File::open(&z).unwrap()).unwrap();
    let err_san = match stage_zip_entries_to_dir_with_ops(
        &mut ar3,
        &[(
            "projects/p1/.niko-buddy/cfg.json".to_string(),
            canon.join(".niko-buddy/cfg.json"),
            false,
        )],
        &canon,
        &staging,
        StageLimits {
            max_entry_bytes: 4096,
            max_total_bytes: 8192,
            expected_hashes: None,
        },
        &StageEntryOps {
            check_parent_ancestors: &|_, _| Ok(()),
            is_live_symlink: &|_| false,
            write_sanitized: &|_, _| Err(std::io::Error::other("injected sanitize write")),
        },
    ) {
        Ok(_) => panic!("write_sanitized failure must fail staging"),
        Err(e) => e,
    };
    assert!(
        err_san.contains("写入导入脱敏暂存文件失败") && err_san.contains("injected sanitize write"),
        "{err_san}"
    );
    assert!(!staging.join(".niko-buddy/cfg.json").exists());

    // CommitEntryOps L965-966, L968, L985
    let src = staging.join("c.txt");
    fs::write(&src, b"data").unwrap();
    let dest = canon.join("sub/c.txt");

    let err_c_parent = match commit_staged_entries_with_journal_ops_ex(
        &canon,
        &staging,
        &bak_dir,
        &[(src.clone(), dest.clone(), false)],
        &mut |from, to| fs::rename(from, to),
        &mut |p| fs::remove_file(p),
        &CommitEntryOps {
            check_parent_ancestors: &|_, _| Err("injected commit parent".to_string()),
            is_live_symlink: &|_| false,
            symlink_metadata: &|p| fs::symlink_metadata(p),
        },
    ) {
        Ok(_) => panic!("commit parent guard err must fail"),
        Err((msg, _)) => msg,
    };
    assert!(
        err_c_parent.contains("目标父目录包含符号链接或重解析点")
            && err_c_parent.contains("injected commit parent"),
        "{err_c_parent}"
    );

    let err_c_sym = match commit_staged_entries_with_journal_ops_ex(
        &canon,
        &staging,
        &bak_dir,
        &[(src.clone(), dest.clone(), false)],
        &mut |from, to| fs::rename(from, to),
        &mut |p| fs::remove_file(p),
        &CommitEntryOps {
            check_parent_ancestors: &|_, _| Ok(()),
            is_live_symlink: &|_| true,
            symlink_metadata: &|p| fs::symlink_metadata(p),
        },
    ) {
        Ok(_) => panic!("commit live symlink must fail"),
        Err((msg, _)) => msg,
    };
    assert!(
        err_c_sym.contains("目标文件不允许为符号链接或重解析点"),
        "{err_c_sym}"
    );

    let err_c_perm = match commit_staged_entries_with_journal_ops_ex(
        &canon,
        &staging,
        &bak_dir,
        &[(src, dest, false)],
        &mut |from, to| fs::rename(from, to),
        &mut |p| fs::remove_file(p),
        &CommitEntryOps {
            check_parent_ancestors: &|_, _| Ok(()),
            is_live_symlink: &|_| false,
            symlink_metadata: &|_| {
                Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "injected perm",
                ))
            },
        },
    ) {
        Ok(_) => panic!("commit symlink_metadata PermissionDenied must fail"),
        Err((msg, _)) => msg,
    };
    assert!(
        err_c_perm.contains("检查目标文件失败") && err_c_perm.contains("injected perm"),
        "{err_c_perm}"
    );
}

#[cfg(unix)]
#[test]
fn w3c10_unix_commit_entry_ops_real_symlink_metadata() {
    use std::os::unix::fs::symlink;

    let dir = DirGuard::new("w3c10-unix-meta");
    let target = dir.0.join("live");
    let outside = dir.0.join("outside");
    let staging = dir.0.join("staging");
    let bak_dir = staging.join("backups");
    fs::create_dir_all(&target).unwrap();
    fs::create_dir_all(&outside).unwrap();
    fs::create_dir_all(&staging).unwrap();
    let canon = target.canonicalize().unwrap();

    let sym_dest = canon.join("sym-meta.txt");
    symlink(outside.join("victim.txt"), &sym_dest).unwrap();
    let src = staging.join("src.txt");
    fs::write(&src, b"data").unwrap();

    // Bypass early is_live_symlink check so real fs::symlink_metadata hits L977.
    let err = match commit_staged_entries_with_journal_ops_ex(
        &canon,
        &staging,
        &bak_dir,
        &[(src, sym_dest, false)],
        &mut |from, to| fs::rename(from, to),
        &mut |p| fs::remove_file(p),
        &CommitEntryOps {
            check_parent_ancestors: &|_, _| Ok(()),
            is_live_symlink: &|_| false,
            symlink_metadata: &|p| fs::symlink_metadata(p),
        },
    ) {
        Ok(_) => panic!("real symlink metadata must fail commit"),
        Err((msg, _)) => msg,
    };
    assert!(err.contains("目标文件不允许为符号链接或重解析点"), "{err}");
}
