// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(prefix: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-fs-batch-w3c2-{prefix}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

fn create_symlink_dir(link: &Path, target: &Path) -> bool {
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(target, link).is_ok()
    }
    #[cfg(windows)]
    {
        std::process::Command::new("cmd")
            .args([
                "/C",
                "mklink",
                "/J",
                &link.to_string_lossy(),
                &target.to_string_lossy(),
            ])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .is_ok_and(|s| s.success())
    }
}

#[test]
fn staged_bytes_and_helpers_cover_drop_reader_and_physical_keys() {
    let tmp = TempDir::new("staged");
    let root = tmp.path();
    let target = root.join("target.md");
    let dir = root.join("subdir");
    fs::create_dir_all(&dir).expect("mkdir subdir");

    // prepare_from_reader + uncommitted Drop cleans up staged temp file.
    let staged_path = {
        let staged =
            StagedBytes::prepare_from_reader(&target, std::io::Cursor::new(b"hello"), None)
                .expect("stage reader");
        assert!(staged.path.exists());
        staged.path.clone()
    };
    assert!(!staged_path.exists());

    // write_atomic_physical_bytes commits cleanly.
    write_atomic_physical_bytes(&target, b"atomic").expect("atomic write ok");
    assert_eq!(fs::read(&target).unwrap(), b"atomic");

    // Drop when staged file was already removed ignores NotFound cleanly.
    let staged2 = StagedBytes::prepare(&target, b"tmp", None).expect("stage2");
    fs::remove_file(&staged2.path).expect("remove early");
    drop(staged2);

    // physical_rollback_key handles filename-only and missing parent.
    assert!(!physical_rollback_key(Path::new("only-name.md")).is_empty());
    assert!(!physical_rollback_key(&root.join("missing_parent").join("x.md")).is_empty());

    // batch_file_exists & read_raw_optional on file, dir, missing, symlink.
    assert_eq!(batch_file_exists(&target), Ok(true));
    assert_eq!(batch_file_exists(&root.join("missing.md")), Ok(false));
    assert!(batch_file_exists(&dir).is_err());
    assert_eq!(
        read_raw_optional(&target).unwrap().as_deref(),
        Some(&b"atomic"[..])
    );
    assert_eq!(read_raw_optional(&root.join("missing.md")).unwrap(), None);
    assert!(read_raw_optional(&dir).is_err());

    let link = root.join("link_dir");
    if create_symlink_dir(&link, &dir) {
        assert!(batch_file_exists(&link).is_err());
        assert!(canonicalize_existing_ancestor_readonly(&link.join("child.md")).is_err());
    }

    // Regular file as ancestor fails canonicalize_existing_ancestor_readonly.
    assert!(canonicalize_existing_ancestor_readonly(&target.join("nested")).is_err());
    assert!(canonicalize_existing_ancestor_readonly(&root.join("new_dir").join("sub")).is_ok());

    #[cfg(unix)]
    {
        assert!(batch_file_exists(&target.join("child")).is_err());
    }
}

#[test]
fn append_file_inner_and_batch_write_compensation_cover_all_arms() {
    let tmp = TempDir::new("append-comp");
    let root = tmp.path();
    let log_path = root.join("metrics").join("run.jsonl");

    do_append_file_inner(&log_path.to_string_lossy(), "{\"a\":1}\n").expect("first append");
    do_append_file_inner(&log_path.to_string_lossy(), "{\"b\":2}\n").expect("second append");
    assert_eq!(
        fs::read_to_string(&log_path).unwrap(),
        "{\"a\":1}\n{\"b\":2}\n"
    );

    // .novel/status.json must be rejected for plain append.
    let status_path = root.join(".novel").join("status.json");
    let err = do_append_file_inner(&status_path.to_string_lossy(), "{}").unwrap_err();
    assert!(err.contains("STATUS_JSON_REQUIRES_ATOMIC"), "{err}");

    // BatchWrite::compensate: target changed after commit -> left untouched error.
    let changed = root.join("changed.md");
    fs::write(&changed, b"external").expect("write changed");
    let step_changed = BatchWrite {
        target: changed.clone(),
        before: Some(b"before".to_vec()),
        after: b"after",
    };
    assert!(step_changed.compensate().is_err());
    assert_eq!(fs::read(&changed).unwrap(), b"external");

    // BatchWrite::compensate: target already equals before -> Ok(()).
    let same = root.join("same.md");
    fs::write(&same, b"before").expect("write same");
    let step_same = BatchWrite {
        target: same,
        before: Some(b"before".to_vec()),
        after: b"after",
    };
    assert!(step_same.compensate().is_ok());

    // BatchWrite::compensate: restore previous bytes when matching after.
    let restore = root.join("restore.md");
    fs::write(&restore, b"after").expect("write restore");
    let step_restore = BatchWrite {
        target: restore.clone(),
        before: Some(b"before".to_vec()),
        after: b"after",
    };
    step_restore.compensate().expect("restore before ok");
    assert_eq!(fs::read(&restore).unwrap(), b"before");

    // BatchWrite::compensate: remove newly created file when matching after.
    let created = root.join("created.md");
    fs::write(&created, b"after").expect("write created");
    let step_created = BatchWrite {
        target: created.clone(),
        before: None,
        after: b"after",
    };
    step_created.compensate().expect("remove created ok");
    assert!(!created.exists());
}

#[test]
fn recover_interrupted_batch_journals_handles_malformed_live_oob_restore_and_remove() {
    let tmp = TempDir::new("recover");
    let root = tmp.path();
    let outside = TempDir::new("recover-outside");

    // Non-directory root returns default report cleanly.
    let missing_report =
        recover_interrupted_batch_journals(&root.join("no-such-dir")).expect("missing root ok");
    assert_eq!(missing_report, BatchRecoveryReport::default());

    // Malformed JSON and wrong schema_version journals are cleaned up.
    let bad_json = root.join(format!("{BATCH_JOURNAL_PREFIX}bad.json"));
    let bad_schema = root.join(format!("{BATCH_JOURNAL_PREFIX}schema.json"));
    fs::write(&bad_json, b"{not json").expect("write bad json");
    fs::write(
        &bad_schema,
        serde_json::to_vec(&BatchJournal {
            schema_version: 999,
            pid: 0,
            entries: vec![],
        })
        .unwrap(),
    )
    .expect("write bad schema");

    // Live PID journal (current process) is left untouched.
    let live_journal = root.join(format!("{BATCH_JOURNAL_PREFIX}live.json"));
    fs::write(
        &live_journal,
        serde_json::to_vec(&BatchJournal {
            schema_version: BATCH_JOURNAL_SCHEMA,
            pid: std::process::id(),
            entries: vec![],
        })
        .unwrap(),
    )
    .expect("write live journal");

    // Dead PID (pid = 0) journal covering restore, remove, externally modified, and out-of-root.
    let f_restore = root.join("restore.md");
    let f_remove = root.join("remove.md");
    let f_modified = root.join("modified.md");
    let f_outside = outside.path().join("victim.md");
    fs::write(&f_restore, b"after-restore").expect("write f_restore");
    fs::write(&f_remove, b"after-remove").expect("write f_remove");
    fs::write(&f_modified, b"user-edited").expect("write f_modified");
    fs::write(&f_outside, b"outside-content").expect("write f_outside");

    let dead_journal = root.join(format!("{BATCH_JOURNAL_PREFIX}dead.json"));
    let journal = BatchJournal {
        schema_version: BATCH_JOURNAL_SCHEMA,
        pid: 0,
        entries: vec![
            BatchJournalEntry {
                target: f_restore.to_string_lossy().into_owned(),
                existed_before: true,
                before_base64: Some(BASE64_STANDARD.encode(b"orig-restore")),
                after_sha256: hex_sha256(b"after-restore"),
            },
            BatchJournalEntry {
                target: f_remove.to_string_lossy().into_owned(),
                existed_before: false,
                before_base64: None,
                after_sha256: hex_sha256(b"after-remove"),
            },
            BatchJournalEntry {
                target: f_modified.to_string_lossy().into_owned(),
                existed_before: false,
                before_base64: None,
                after_sha256: hex_sha256(b"after-never"),
            },
            BatchJournalEntry {
                target: f_outside.to_string_lossy().into_owned(),
                existed_before: false,
                before_base64: None,
                after_sha256: hex_sha256(b"outside-content"),
            },
        ],
    };
    fs::write(&dead_journal, serde_json::to_vec(&journal).unwrap()).expect("write dead journal");

    let report = recover_interrupted_batch_journals(root).expect("recover ok");
    assert_eq!(report.journals_processed, 1);
    assert_eq!(report.files_restored, 1);
    assert_eq!(report.files_removed, 1);
    assert!(report.skipped_externally_modified >= 2);
    assert!(!bad_json.exists());
    assert!(!bad_schema.exists());
    assert!(live_journal.exists());
    assert!(!dead_journal.exists());
    assert_eq!(fs::read(&f_restore).unwrap(), b"orig-restore");
    assert!(!f_remove.exists());
    assert_eq!(fs::read(&f_modified).unwrap(), b"user-edited");
    assert_eq!(fs::read(&f_outside).unwrap(), b"outside-content");
}

#[test]
fn do_write_files_atomic_inner_covers_final_readback_compensation() {
    let tmp = TempDir::new("final-readback");
    let root = tmp.path();
    let f1 = root.join("first.md");
    let f2 = root.join("second.md");
    fs::write(&f1, b"orig-1").expect("write f1");

    let files = vec![
        (f1.to_string_lossy().into_owned(), "new-1".to_string()),
        (f2.to_string_lossy().into_owned(), "new-2".to_string()),
    ];

    // Mutate f1 during commit of f2 so final readback fails and triggers compensation.
    let call_count = std::sync::atomic::AtomicUsize::new(0);
    let f1_ref = f1.clone();
    let err = do_write_files_atomic_inner(&files, None, move |from, to| {
        fs::rename(from, to)?;
        if call_count.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 1 {
            fs::write(&f1_ref, b"tampered-1")?;
        }
        Ok(())
    })
    .unwrap_err();
    assert!(err.contains("failed final readback"), "{err}");
    assert_eq!(fs::read(&f1).unwrap(), b"tampered-1");
    assert!(!f2.exists());
}
