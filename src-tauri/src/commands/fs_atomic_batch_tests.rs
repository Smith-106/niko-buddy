// SPDX-License-Identifier: GPL-3.0-only

use super::*;

fn make_temp_dir(label: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "nb-atomic-batch-{label}-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    fs::create_dir_all(&dir).unwrap();
    dir
}

struct FailingReader;

impl IoRead for FailingReader {
    fn read(&mut self, _buf: &mut [u8]) -> std::io::Result<usize> {
        Err(std::io::Error::new(ErrorKind::BrokenPipe, "reader boom"))
    }
}

#[test]
fn interrupted_batch_journal_restores_preimages_and_cleans_orphans() {
    let root = make_temp_dir("journal");
    let existing = root.join("chapter-1.md");
    let created = root.join("chapter-2.md");
    let external = root.join("chapter-3.md");

    let before_bytes = b"original chapter 1";
    let after_existing = b"partial crash chapter 1";
    let after_created = b"partial crash chapter 2";
    let after_external = b"partial crash chapter 3";
    let user_edited = b"user edited after crash";

    fs::write(&existing, after_existing).unwrap();
    fs::write(&created, after_created).unwrap();
    fs::write(&external, user_edited).unwrap();

    let journal = BatchJournal {
        schema_version: BATCH_JOURNAL_SCHEMA,
        pid: 999_999,
        entries: vec![
            BatchJournalEntry {
                target: existing.to_string_lossy().into_owned(),
                existed_before: true,
                before_base64: Some(BASE64_STANDARD.encode(before_bytes)),
                after_sha256: hex_sha256(after_existing),
            },
            BatchJournalEntry {
                target: created.to_string_lossy().into_owned(),
                existed_before: false,
                before_base64: None,
                after_sha256: hex_sha256(after_created),
            },
            BatchJournalEntry {
                target: external.to_string_lossy().into_owned(),
                existed_before: true,
                before_base64: Some(BASE64_STANDARD.encode(b"old-3")),
                after_sha256: hex_sha256(after_external),
            },
        ],
    };
    let journal_path = root.join(format!("{BATCH_JOURNAL_PREFIX}999999-0.json"));
    fs::write(&journal_path, serde_json::to_vec(&journal).unwrap()).unwrap();

    let report = recover_interrupted_batch_journals(&root).unwrap();
    assert_eq!(report.journals_processed, 1);
    assert_eq!(report.files_restored, 1);
    assert_eq!(report.files_removed, 1);
    assert_eq!(fs::read(&existing).unwrap(), before_bytes);
    assert!(!created.exists());
    assert_eq!(fs::read(&external).unwrap(), user_edited);
    assert!(!journal_path.exists());

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn interrupted_batch_journal_rejects_targets_outside_project_root() {
    let base = make_temp_dir("journal-scope");
    let root = base.join("project");
    let outside = base.join("outside.txt");
    fs::create_dir_all(&root).unwrap();
    let after_bytes = b"outside sentinel";
    fs::write(&outside, after_bytes).unwrap();

    let journal = BatchJournal {
        schema_version: BATCH_JOURNAL_SCHEMA,
        pid: 999_998,
        entries: vec![BatchJournalEntry {
            target: outside.to_string_lossy().into_owned(),
            existed_before: true,
            before_base64: Some(BASE64_STANDARD.encode(b"forged overwrite")),
            after_sha256: hex_sha256(after_bytes),
        }],
    };
    let journal_path = root.join(format!("{BATCH_JOURNAL_PREFIX}999998-0.json"));
    fs::write(&journal_path, serde_json::to_vec(&journal).unwrap()).unwrap();

    let report = recover_interrupted_batch_journals(&root).unwrap();
    assert_eq!(report.files_restored, 0);
    assert_eq!(report.skipped_externally_modified, 1);
    assert_eq!(fs::read(&outside).unwrap(), after_bytes);
    let _ = fs::remove_dir_all(&base);
}

#[test]
fn pid_liveness_probe_skips_live_owner_and_recovers_dead_owner() {
    assert!(is_pid_alive(std::process::id()));
    assert!(!is_pid_alive(0));
    let root = make_temp_dir("pid-live");
    let target = root.join("live.txt");
    let after_bytes = b"in-flight-write";
    fs::write(&target, after_bytes).unwrap();
    let journal = BatchJournal {
        schema_version: BATCH_JOURNAL_SCHEMA,
        pid: std::process::id(),
        entries: vec![BatchJournalEntry {
            target: target.to_string_lossy().into_owned(),
            existed_before: true,
            before_base64: Some(BASE64_STANDARD.encode(b"previous")),
            after_sha256: hex_sha256(after_bytes),
        }],
    };
    let journal_path = root.join(format!("{BATCH_JOURNAL_PREFIX}live-0.json"));
    fs::write(&journal_path, serde_json::to_vec(&journal).unwrap()).unwrap();

    let report = recover_interrupted_batch_journals(&root).unwrap();
    assert_eq!(report.journals_processed, 0);
    assert_eq!(fs::read(&target).unwrap(), after_bytes);
    assert!(journal_path.exists());
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn staged_bytes_and_reader_and_commit_cover_error_and_cleanup_paths() {
    let dir = make_temp_dir("staged");
    let target = dir.join("out.txt");
    let blocker = dir.join("blocker");
    fs::write(&blocker, "not-a-dir").unwrap();

    // Parent is a regular file -> create_staged_file must fail (Unix ENOTDIR or Windows error).
    assert!(StagedBytes::prepare(&blocker.join("child.txt"), b"x", None).is_err());

    // Failing reader cleans up temp file on Drop.
    let err_reader = StagedBytes::prepare_from_reader(&target, FailingReader, None)
        .err()
        .expect("failing reader should return Err");
    assert!(
        err_reader.contains("Failed to write/sync temp file"),
        "{err_reader}"
    );

    // Good reader + commit with failing rename cleans up temp file.
    let mut staged =
        StagedBytes::prepare_from_reader(&target, std::io::Cursor::new(b"hello"), None).unwrap();
    let tmp_path = staged.path.clone();
    assert!(tmp_path.exists());
    let err_rename = staged
        .commit(&target, |_from, _to| {
            Err(std::io::Error::other("rename boom"))
        })
        .unwrap_err();
    assert!(
        err_rename.contains("Failed to move temp file"),
        "{err_rename}"
    );
    drop(staged);
    assert!(!tmp_path.exists());

    // Good write_atomic_physical_bytes.
    write_atomic_physical_bytes(&target, b"committed").unwrap();
    assert_eq!(fs::read(&target).unwrap(), b"committed");

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn batch_file_helpers_and_rollback_key_cover_edge_cases() {
    let dir = make_temp_dir("helpers");
    let file = dir.join("f.txt");
    fs::write(&file, "abc").unwrap();

    // physical_rollback_key across parent+name, bare filename, and root.
    let _k1 = physical_rollback_key(&file);
    let _k2 = physical_rollback_key(Path::new("bare-file.txt"));
    let _k3 = physical_rollback_key(Path::new(if cfg!(windows) { r"C:\" } else { "/" }));

    // batch_file_exists and read_raw_optional on missing, file, and directory.
    assert!(!batch_file_exists(&dir.join("missing.txt")).unwrap());
    assert!(batch_file_exists(&file).unwrap());
    assert!(batch_file_exists(&dir)
        .unwrap_err()
        .contains("not a regular file"));
    assert_eq!(read_raw_optional(&dir.join("missing.txt")).unwrap(), None);
    assert_eq!(read_raw_optional(&file).unwrap(), Some(b"abc".to_vec()));
    assert!(read_raw_optional(&dir).is_err());

    // canonicalize_existing_ancestor_readonly on missing nested dirs and file-as-parent.
    let nested = dir.join("a").join("b").join("c");
    let resolved = canonicalize_existing_ancestor_readonly(&nested).unwrap();
    assert!(resolved.ends_with(Path::new("a").join("b").join("c")));
    assert!(canonicalize_existing_ancestor_readonly(&file)
        .unwrap_err()
        .contains("not a directory"));

    // BatchWrite::compensate on unchanged, modified, created, and externally altered targets.
    let step_unchanged = BatchWrite {
        target: file.clone(),
        before: Some(b"abc".to_vec()),
        after: b"new",
    };
    assert!(step_unchanged.compensate().is_ok());

    let step_restore = BatchWrite {
        target: file.clone(),
        before: Some(b"orig".to_vec()),
        after: b"abc",
    };
    assert!(step_restore.compensate().is_ok());
    assert_eq!(fs::read(&file).unwrap(), b"orig");

    fs::write(&file, b"concurrent-edit").unwrap();
    let step_conflict = BatchWrite {
        target: file.clone(),
        before: Some(b"orig".to_vec()),
        after: b"other",
    };
    assert!(step_conflict
        .compensate()
        .unwrap_err()
        .contains("target changed"));

    let created = dir.join("created.txt");
    fs::write(&created, b"temp").unwrap();
    let step_remove = BatchWrite {
        target: created.clone(),
        before: None,
        after: b"temp",
    };
    assert!(step_remove.compensate().is_ok());
    assert!(!created.exists());

    // create_batch_journal returns Ok(None) for len <= 1.
    assert!(create_batch_journal(&[]).unwrap().is_none());
    assert!(create_batch_journal(&[step_remove]).unwrap().is_none());

    // cleanup_batch_journal handles None and missing path gracefully.
    cleanup_batch_journal(None);
    cleanup_batch_journal(Some(&dir.join("nonexistent-journal.json")));

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn recover_interrupted_batch_journals_handles_non_dir_malformed_and_bad_targets() {
    let dir = make_temp_dir("recover-edges");
    let non_dir = dir.join("missing");
    assert_eq!(
        recover_interrupted_batch_journals(&non_dir).unwrap(),
        BatchRecoveryReport::default()
    );

    // Malformed JSON and wrong schema_version journals are cleaned up.
    let bad_json = dir.join(format!("{BATCH_JOURNAL_PREFIX}1-bad.json"));
    fs::write(&bad_json, b"{not json").unwrap();
    let wrong_ver = dir.join(format!("{BATCH_JOURNAL_PREFIX}2-ver.json"));
    fs::write(
        &wrong_ver,
        serde_json::to_vec(&BatchJournal {
            schema_version: 999,
            pid: 999_997,
            entries: vec![],
        })
        .unwrap(),
    )
    .unwrap();

    // Journal with relative/rootless invalid target + target whose ancestor is a regular file.
    let blocker = dir.join("blocker");
    fs::write(&blocker, "x").unwrap();
    let bad_targets = dir.join(format!("{BATCH_JOURNAL_PREFIX}3-targets.json"));
    fs::write(
        &bad_targets,
        serde_json::to_vec(&BatchJournal {
            schema_version: BATCH_JOURNAL_SCHEMA,
            pid: 999_996,
            entries: vec![
                BatchJournalEntry {
                    target: "".into(),
                    existed_before: true,
                    before_base64: None,
                    after_sha256: "00".into(),
                },
                BatchJournalEntry {
                    target: blocker.join("child.md").to_string_lossy().into_owned(),
                    existed_before: true,
                    before_base64: None,
                    after_sha256: "00".into(),
                },
            ],
        })
        .unwrap(),
    )
    .unwrap();

    // #202.2: invalid base64 before-image must fail closed and quarantine journal to `.failed`.
    let bad_b64_target = dir.join("ch-corrupt-b64.md");
    fs::write(&bad_b64_target, b"half-written").unwrap();
    let bad_b64_journal = dir.join(format!("{BATCH_JOURNAL_PREFIX}4-badb64.json"));
    fs::write(
        &bad_b64_journal,
        serde_json::to_vec(&BatchJournal {
            schema_version: BATCH_JOURNAL_SCHEMA,
            pid: 999_995,
            entries: vec![BatchJournalEntry {
                target: bad_b64_target.to_string_lossy().into_owned(),
                existed_before: true,
                before_base64: Some("!!!not-valid-base64!!!".into()),
                after_sha256: hex_sha256(b"half-written"),
            }],
        })
        .unwrap(),
    )
    .unwrap();

    let report = recover_interrupted_batch_journals(&dir).unwrap();
    assert!(!bad_json.exists());
    assert!(dir
        .join(format!("{BATCH_JOURNAL_PREFIX}1-bad.json.failed"))
        .is_file());
    assert!(!wrong_ver.exists());
    assert!(dir
        .join(format!("{BATCH_JOURNAL_PREFIX}2-ver.json.failed"))
        .is_file());
    assert!(!bad_targets.exists());
    assert!(!bad_b64_journal.exists());
    assert!(dir
        .join(format!("{BATCH_JOURNAL_PREFIX}4-badb64.json.failed"))
        .is_file());
    assert_eq!(report.journals_processed, 1);
    assert_eq!(report.journals_failed, 3);
    assert_eq!(report.entry_failures, 1);
    assert_eq!(report.skipped_externally_modified, 2);

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn append_file_and_atomic_batch_reject_mismatched_expected_and_append_cleanly() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    let dir = make_temp_dir("append");
    crate::fs_scope::grant_dir_subtree(&dir).expect("grant temp dir");

    let nested = dir.join("sub").join("log.txt");
    let nested_str = nested.to_string_lossy().into_owned();
    do_append_file_inner(&nested_str, "line1\n").unwrap();
    do_append_file_inner(&nested_str, "line2\n").unwrap();
    assert_eq!(fs::read_to_string(&nested).unwrap(), "line1\nline2\n");

    let err_mismatch =
        do_write_files_atomic(&[(nested_str.clone(), "x".into())], Some(&[])).unwrap_err();
    assert!(
        err_mismatch.contains("Expected batch contents"),
        "{err_mismatch}"
    );

    let _ = fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[test]
fn unix_symlink_target_and_ancestor_are_rejected() {
    use std::os::unix::fs::symlink;
    let dir = make_temp_dir("unix-sym");
    let real = dir.join("real.txt");
    fs::write(&real, "data").unwrap();
    let link = dir.join("link.txt");
    symlink(&real, &link).unwrap();

    assert!(batch_file_exists(&link).unwrap_err().contains("symlink"));

    let real_dir = dir.join("real_dir");
    fs::create_dir_all(&real_dir).unwrap();
    let dir_link = dir.join("dir_link");
    symlink(&real_dir, &dir_link).unwrap();
    assert!(canonicalize_existing_ancestor_readonly(&dir_link)
        .unwrap_err()
        .contains("Symlink"));

    sync_parent_dir(&real);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn wave3_atomic_batch_error_branches() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    let dir = make_temp_dir("wave3-edges");
    crate::fs_scope::grant_dir_subtree(&dir).expect("grant temp dir");

    // physical_rollback_key 对不存在父目录走 unwrap_or_else 分支
    let missing_parent = dir.join("no-such-parent").join("file.md");
    assert!(!physical_rollback_key(&missing_parent).is_empty());

    // BatchWrite::compensate 目标被替换为目录时返回 Err
    let dir_target = dir.join("replaced-by-dir");
    fs::create_dir_all(&dir_target).expect("mkdir");
    let step_err = BatchWrite {
        target: dir_target.clone(),
        before: Some(b"orig".to_vec()),
        after: b"new",
    };
    assert!(step_err
        .compensate()
        .expect_err("dir target must error")
        .contains("not a regular file"));

    // do_write_files_atomic_inner: expected_contents 长度不匹配 + 父路径为普通文件
    let f = dir.join("a.md");
    let entries = [(f.to_string_lossy().into_owned(), "content".to_string())];
    assert!(
        do_write_files_atomic_inner(&entries, Some(&[]), |_, _| Ok(()))
            .expect_err("len mismatch")
            .contains("Expected batch contents")
    );

    let blocker = dir.join("file-blocker");
    fs::write(&blocker, "not-a-dir").expect("write blocker");
    let bad_child = blocker.join("child.md");
    let bad_entries = [(bad_child.to_string_lossy().into_owned(), "x".to_string())];
    let res = do_write_files_atomic_inner(&bad_entries, None, |_, _| Ok(()));
    assert!(res.is_err(), "file as parent must fail");

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn staged_drop_and_cleanup_journal_log_non_not_found_errors() {
    let dir = make_temp_dir("drop-cleanup");
    let target = dir.join("target.txt");
    let staged = StagedBytes::prepare(&target, b"abc", None).expect("prepare staged");
    let tmp_path = staged.path.clone();
    // Replace staged temp file with a directory so Drop's remove_file fails with non-NotFound
    fs::remove_file(&tmp_path).expect("remove tmp");
    fs::create_dir_all(&tmp_path).expect("dir at tmp");
    drop(staged);
    assert!(tmp_path.is_dir());

    // cleanup_batch_journal on a directory logs warning and leaves directory intact
    cleanup_batch_journal(Some(&tmp_path));
    assert!(tmp_path.is_dir());

    // relative path without parent hits empty-parent -> "." branch
    let rel_resolved = canonicalize_existing_ancestor_readonly(Path::new("nonexistent-rel-w3b"));
    assert!(rel_resolved.is_ok());
    // empty path hits missing file_name/parent branch
    assert!(canonicalize_existing_ancestor_readonly(Path::new("")).is_err());

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn recover_interrupted_batch_journals_covers_bad_base64_and_unreadable_entries() {
    let dir = make_temp_dir("recover-b64");
    let missing_b64 = dir.join("a.txt");
    let bad_b64 = dir.join("b.txt");
    let mismatched_new = dir.join("c.txt");
    let dir_target = dir.join("d.txt");
    fs::write(&missing_b64, b"after-a").expect("write a");
    fs::write(&bad_b64, b"after-b").expect("write b");
    fs::write(&mismatched_new, b"user-modified").expect("write c");
    fs::create_dir_all(&dir_target).expect("mkdir d");

    let journal = BatchJournal {
        schema_version: BATCH_JOURNAL_SCHEMA,
        pid: 999_995,
        entries: vec![
            BatchJournalEntry {
                target: missing_b64.to_string_lossy().into_owned(),
                existed_before: true,
                before_base64: None,
                after_sha256: hex_sha256(b"after-a"),
            },
            BatchJournalEntry {
                target: bad_b64.to_string_lossy().into_owned(),
                existed_before: true,
                before_base64: Some("!!!invalid-base64!!!".into()),
                after_sha256: hex_sha256(b"after-b"),
            },
            BatchJournalEntry {
                target: mismatched_new.to_string_lossy().into_owned(),
                existed_before: false,
                before_base64: None,
                after_sha256: hex_sha256(b"original-c"),
            },
            BatchJournalEntry {
                target: dir_target.to_string_lossy().into_owned(),
                existed_before: false,
                before_base64: None,
                after_sha256: hex_sha256(b"after-d"),
            },
        ],
    };
    let journal_path = dir.join(format!("{BATCH_JOURNAL_PREFIX}999995-0.json"));
    fs::write(&journal_path, serde_json::to_vec(&journal).expect("ser")).expect("write j");

    let report = recover_interrupted_batch_journals(&dir).expect("recover ok");
    // #202.2: missing/corrupt before_base64 & unreadable dir target fail closed -> quarantine to `.failed`.
    assert_eq!(report.journals_processed, 0);
    assert_eq!(report.journals_failed, 1);
    assert!(report.entry_failures >= 3);
    assert_eq!(report.files_restored, 0);
    assert_eq!(report.skipped_externally_modified, 1);
    assert_eq!(fs::read(&missing_b64).expect("read a"), b"after-a");
    assert_eq!(fs::read(&bad_b64).expect("read b"), b"after-b");
    assert!(dir
        .join(format!("{BATCH_JOURNAL_PREFIX}999995-0.json.failed"))
        .is_file());

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn multi_file_atomic_batch_covers_precommit_postcommit_and_final_readback_failures() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    let dir = make_temp_dir("multi-rb");
    crate::fs_scope::grant_dir_subtree(&dir).expect("grant temp dir");

    let f0 = dir.join("f0.md");
    let f1 = dir.join("f1.md");
    let f0_str = f0.to_string_lossy().into_owned();
    let f1_str = f1.to_string_lossy().into_owned();
    let pair = [
        (f0_str.clone(), "NEW-0".to_string()),
        (f1_str.clone(), "NEW-1".to_string()),
    ];

    // 1. Happy path multi-file atomic write via public wrapper
    fs::write(&f0, "OLD-0").expect("seed f0");
    fs::write(&f1, "OLD-1").expect("seed f1");
    do_write_files_atomic(&pair, None).expect("multi write ok");
    assert_eq!(fs::read_to_string(&f0).expect("r0"), "NEW-0");
    assert_eq!(fs::read_to_string(&f1).expect("r1"), "NEW-1");

    // 2. Post-commit readback mismatch (no-op rename returns Ok without moving)
    fs::write(&f0, "BASE-0").expect("seed f0");
    fs::write(&f1, "BASE-1").expect("seed f1");
    let err_post = do_write_files_atomic_inner(&pair, None, |_from, _to| Ok(()))
        .expect_err("no-op rename must fail post-commit readback");
    assert!(
        err_post.contains("failed readback after commit"),
        "{err_post}"
    );

    // 3. Pre-commit concurrent modification detected on index > 0
    let f1_clone = f1.clone();
    let err_pre = do_write_files_atomic_inner(&pair, None, |from, to| {
        fs::rename(from, to)?;
        if to.file_name() == f0.file_name() {
            fs::write(&f1_clone, "EXTERNAL-EDIT")?;
        }
        Ok(())
    })
    .expect_err("modified second target before commit must fail");
    assert!(err_pre.contains("changed before commit"), "{err_pre}");
    assert_eq!(fs::read_to_string(&f0).expect("f0 rolled back"), "BASE-0");

    // 4. Final readback mismatch when second commit mutates first target
    fs::write(&f1, "BASE-1").expect("reseed f1");
    let f0_clone = f0.clone();
    let err_final = do_write_files_atomic_inner(&pair, None, |from, to| {
        fs::rename(from, to)?;
        if to.file_name() == f1.file_name() {
            fs::write(&f0_clone, "TAMPERED-0")?;
        }
        Ok(())
    })
    .expect_err("tampered first target must fail final readback");
    assert!(err_final.contains("failed final readback"), "{err_final}");
    assert_eq!(fs::read_to_string(&f1).expect("f1 rolled back"), "BASE-1");

    // 5. Commit failure on second target compensates first target
    fs::write(&f0, "BASE-0").expect("reseed f0");
    let err_commit2 = do_write_files_atomic_inner(&pair, None, |from, to| {
        if to.file_name() == f1.file_name() {
            return Err(std::io::Error::other("second rename boom"));
        }
        fs::rename(from, to)
    })
    .expect_err("second rename failure must roll back first");
    assert!(err_commit2.contains("second rename boom"), "{err_commit2}");
    assert_eq!(fs::read_to_string(&f0).expect("f0 restored"), "BASE-0");

    let _ = fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[test]
fn unix_enotdir_paths_in_batch_helpers_return_errors() {
    let dir = make_temp_dir("unix-enotdir");
    let file = dir.join("plain");
    fs::write(&file, "x").expect("write");
    let under_file = file.join("child");
    assert!(batch_file_exists(&under_file).is_err());
    assert!(canonicalize_existing_ancestor_readonly(&under_file).is_err());
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn wave3c_fs_atomic_batch_edge_guards_and_compensation() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    let dir = make_temp_dir("w3c-batch");
    let outside = make_temp_dir("w3c-batch-out");
    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&dir).expect("grant dir");

    // 1. physical_rollback_key edge cases
    assert!(!physical_rollback_key(Path::new("relative_only.md")).is_empty());
    assert!(!physical_rollback_key(Path::new("/")).is_empty());

    // 2. batch_file_exists / read_raw_optional / canonicalize / resolve_batch_target_readonly
    let subdir = dir.join("subdir");
    fs::create_dir_all(&subdir).expect("mkdir subdir");
    assert!(batch_file_exists(&subdir).is_err());
    assert!(read_raw_optional(&subdir).is_err());
    let plain = dir.join("plain.txt");
    fs::write(&plain, b"abc").expect("write plain");
    let err_parent = canonicalize_existing_ancestor_readonly(&plain).expect_err("file not dir");
    assert!(err_parent.contains("not a directory"), "{err_parent}");
    assert!(resolve_batch_target_readonly("/").is_err());

    // 3. BatchWrite::compensate restore, remove, noop, and conflict branches
    let target = dir.join("comp.md");
    fs::write(&target, b"after").expect("seed after");
    let bw_restore = BatchWrite {
        target: target.clone(),
        before: Some(b"before".to_vec()),
        after: b"after",
    };
    bw_restore.compensate().expect("restore ok");
    assert_eq!(fs::read(&target).expect("read"), b"before");
    bw_restore.compensate().expect("already before ok");

    fs::write(&target, b"external").expect("seed external");
    let conflict = bw_restore
        .compensate()
        .expect_err("external edit conflicts");
    assert!(conflict.contains("target changed"), "{conflict}");

    fs::write(&target, b"created").expect("seed created");
    let bw_remove = BatchWrite {
        target: target.clone(),
        before: None,
        after: b"created",
    };
    bw_remove.compensate().expect("remove created ok");
    assert!(!target.exists());

    // 4. do_append_file_inner happy path, status.json reject, scope deny, dir target error
    let log_file = dir.join("logs").join("audit.jsonl");
    let log_str = log_file.to_string_lossy().into_owned();
    do_append_file_inner(&log_str, "line1\n").expect("append 1");
    do_append_file_inner(&log_str, "line2\n").expect("append 2");
    assert_eq!(
        fs::read_to_string(&log_file).expect("read"),
        "line1\nline2\n"
    );
    let status_file = dir.join(".novel").join("status.json");
    assert!(do_append_file_inner(&status_file.to_string_lossy(), "{}").is_err());
    assert!(do_append_file_inner(&subdir.to_string_lossy(), "x").is_err());
    let outside_log = outside.join("ext.jsonl");
    crate::fs_scope::with_test_scope_override(true, None, || {
        assert!(do_append_file_inner(&outside_log.to_string_lossy(), "x").is_err());
    });

    // 5. recover_interrupted_batch_journals with duplicate / malformed / symlink / unreadable
    #[cfg(unix)]
    {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let sym_target = dir.join("sym.md");
        symlink(&plain, &sym_target).expect("symlink target");
        assert!(batch_file_exists(&sym_target).is_err());
        let sym_dir = dir.join("symdir");
        symlink(&outside, &sym_dir).expect("symlink dir");
        assert!(canonicalize_existing_ancestor_readonly(&sym_dir.join("a.md")).is_err());

        let locked_j = dir.join(format!("{BATCH_JOURNAL_PREFIX}999991-0.json"));
        fs::write(&locked_j, b"{}").expect("write locked journal");
        fs::set_permissions(&locked_j, fs::Permissions::from_mode(0o000)).expect("chmod 000");
        if fs::read(&locked_j).is_err() {
            assert!(recover_interrupted_batch_journals(&dir).is_err());
        }
        let _ = fs::set_permissions(&locked_j, fs::Permissions::from_mode(0o644));
        let _ = fs::remove_file(&locked_j);
    }

    // 6. do_write_files_atomic_inner duplicate target error
    let dup_str = plain.to_string_lossy().into_owned();
    let dup_err = do_write_files_atomic_inner(
        &[(dup_str.clone(), "a".into()), (dup_str, "b".into())],
        None,
        |from, to| fs::rename(from, to),
    )
    .expect_err("duplicate target must fail");
    assert!(dup_err.contains("Duplicate"), "{dup_err}");

    let _ = fs::remove_dir_all(&dir);
    let _ = fs::remove_dir_all(&outside);
}

#[test]
fn issue_210_3_rename_with_windows_retry_op_retries_transient_errors_and_fast_fails_permanent() {
    let from = PathBuf::from("dummy-src");
    let to = PathBuf::from("dummy-dst");

    // 1) 非瞬态错误（无 raw_os_error）立即返回，绝不重试
    let mut non_transient_calls = 0usize;
    let err = rename_with_windows_retry_op(&from, &to, |_, _| {
        non_transient_calls += 1;
        Err(std::io::Error::new(
            ErrorKind::NotFound,
            "permanent missing file",
        ))
    })
    .expect_err("permanent error must fail immediately");
    assert_eq!(err.kind(), ErrorKind::NotFound);
    assert_eq!(non_transient_calls, 1);

    // 2) Windows 瞬态句柄占用（5 / 32 / 33）在退避重试窗口内恢复成功
    #[cfg(windows)]
    {
        for code in [5i32, 32, 33] {
            let mut calls = 0usize;
            rename_with_windows_retry_op(&from, &to, |_, _| {
                calls += 1;
                if calls <= 2 {
                    Err(std::io::Error::from_raw_os_error(code))
                } else {
                    Ok(())
                }
            })
            .expect("transient Windows lock error should succeed after retry");
            assert_eq!(calls, 3, "expected 2 retries + 1 success for code={code}");
        }
    }
}
