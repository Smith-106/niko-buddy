// Copyright (c) 2024 Niko-hub contributors. MIT License.
// SPDX-License-Identifier: MIT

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

    let report = recover_interrupted_batch_journals(&dir).unwrap();
    assert!(!bad_json.exists());
    assert!(!wrong_ver.exists());
    assert!(!bad_targets.exists());
    assert_eq!(report.journals_processed, 1);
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
