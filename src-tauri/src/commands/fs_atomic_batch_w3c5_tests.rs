// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(tag: &str) -> Self {
        let raw = std::env::temp_dir().join(format!(
            "nb-fs-batch-w3c5-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&raw).expect("create temp dir");
        let canon = fs::canonicalize(&raw).unwrap_or(raw);
        let path = crate::mcp_server::trusted_workspaces::strip_verbatim_prefix(&canon);
        Self { path }
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

struct FailingReader;

impl IoRead for FailingReader {
    fn read(&mut self, _buf: &mut [u8]) -> std::io::Result<usize> {
        Err(std::io::Error::other("injected reader failure"))
    }
}

#[test]
fn w3c5_create_staged_file_skips_reserved_and_existing_temp_names() {
    let tmp = TempDir::new("staged-seq");
    let target = tmp.path.join("doc.md");
    let pid = std::process::id();
    let seq0 = tmp.path.join(format!(".nb-write-{pid}-0.tmp"));
    let seq1 = tmp.path.join(format!(".nb-write-{pid}-1.tmp"));
    let seq2 = tmp.path.join(format!(".nb-write-{pid}-2.tmp"));

    // Pre-create seq1 to trigger AlreadyExists continue (L55).
    fs::write(&seq1, b"occupied").expect("write occupied temp");

    // Reserve seq0 to trigger reserved-set continue (L47).
    let mut reserved = HashSet::new();
    reserved.insert(physical_batch_key(&seq0));

    let seq = AtomicU64::new(0);
    let (_file, staged) = StagedBytes::create_staged_file_with_seq(&target, Some(&reserved), &seq)
        .expect("should skip seq0 and seq1 and allocate seq2");
    assert_eq!(staged.path, seq2);
    drop(_file);
    drop(staged);
    assert!(!seq2.exists());
}

#[test]
fn w3c5_prepare_from_reader_error_and_recover_removes_new_file() {
    let tmp = TempDir::new("reader-recover");
    let root = &tmp.path;

    // L99: failing reader propagates write/sync error and cleans up staged file.
    let target = root.join("fail.md");
    let err = StagedBytes::prepare_from_reader_dyn(&target, &mut FailingReader, None);
    assert!(err.is_err(), "failing reader must return Err");
    if let Err(msg) = err {
        assert!(msg.contains("injected reader failure"), "{msg}");
    }

    // L685-688: recover_interrupted_batch_journals removes newly created file matching after_sha256.
    let created = root.join("half_created.md");
    let payload = b"half-written-bytes";
    fs::write(&created, payload).expect("write created file");
    let journal_path = root.join(format!("{BATCH_JOURNAL_PREFIX}dead-0.json"));
    let journal = BatchJournal {
        schema_version: BATCH_JOURNAL_SCHEMA,
        pid: 0,
        entries: vec![BatchJournalEntry {
            target: created.to_string_lossy().into_owned(),
            existed_before: false,
            before_base64: None,
            after_sha256: hex_sha256(payload),
        }],
    };
    fs::write(
        &journal_path,
        serde_json::to_vec(&journal).expect("serialize journal"),
    )
    .expect("write journal");

    let report = recover_interrupted_batch_journals(root).expect("recovery ok");
    assert_eq!(report.journals_processed, 1);
    assert_eq!(report.files_removed, 1);
    assert!(!created.exists());
    assert!(!journal_path.exists());

    // BatchWrite::compensate removes newly created file when bytes match after.
    let comp_new = root.join("comp_new.md");
    fs::write(&comp_new, b"after").expect("write comp_new");
    let step_new = BatchWrite {
        target: comp_new.clone(),
        before: None,
        after: b"after",
    };
    step_new.compensate().expect("compensate removes new file");
    assert!(!comp_new.exists());
}

#[cfg(unix)]
struct ModeGuard {
    path: PathBuf,
    mode: u32,
}

#[cfg(unix)]
impl Drop for ModeGuard {
    fn drop(&mut self) {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&self.path, fs::Permissions::from_mode(self.mode));
    }
}

#[cfg(unix)]
#[test]
fn w3c5_unix_readonly_dir_triggers_staging_and_journal_errors() {
    use std::os::unix::fs::PermissionsExt;

    let tmp = TempDir::new("unix-ro");
    let ro_dir = tmp.path.join("ro_dir");
    fs::create_dir_all(&ro_dir).expect("mkdir ro_dir");
    fs::set_permissions(&ro_dir, fs::Permissions::from_mode(0o555)).expect("chmod 0555");
    let _guard = ModeGuard {
        path: ro_dir.clone(),
        mode: 0o755,
    };
    let probe = ro_dir.join(".probe");
    if fs::write(&probe, b"x").is_ok() {
        let _ = fs::remove_file(&probe);
        return;
    }

    // L95: create_staged_file error in prepare_from_reader_dyn.
    let t1 = ro_dir.join("a.md");
    let t2 = ro_dir.join("b.md");
    let err_reader =
        StagedBytes::prepare_from_reader_dyn(&t1, &mut std::io::Cursor::new(b"x"), None);
    assert!(err_reader.is_err());

    // L504: create_batch_journal fails to write into read-only directory.
    let batch = [
        BatchWrite {
            target: t1.clone(),
            before: None,
            after: b"1",
        },
        BatchWrite {
            target: t2.clone(),
            before: None,
            after: b"2",
        },
    ];
    assert!(create_batch_journal(&batch).is_err());

    // L765: do_write_files_atomic_inner fails during staging in read-only directory.
    let files = vec![
        (t1.to_string_lossy().into_owned(), "1".to_string()),
        (t2.to_string_lossy().into_owned(), "2".to_string()),
    ];
    assert!(do_write_files_atomic_inner(&files, None, |from, to| fs::rename(from, to)).is_err());
}

#[test]
fn w3c6_atomic_batch_root_proof_error_paths() {
    let tmp = TempDir::new("w3c6-core");
    let root = &tmp.path;
    let blocker = root.join("blocker.txt");
    let dir_target = root.join("dir_target");
    fs::write(&blocker, b"not-a-dir").expect("write blocker");
    fs::create_dir_all(&dir_target).expect("mkdir dir_target");

    // L103: create_staged_file error via file blocker parent (ENOTDIR on Linux, root-proof).
    let file_child_a = blocker.join("a.md");
    let file_child_b = blocker.join("b.md");
    assert!(StagedBytes::prepare_from_reader_dyn(
        &file_child_a,
        &mut std::io::Cursor::new(b"x"),
        None
    )
    .is_err());

    // L194: write_atomic_physical_bytes fails on both prepare (blocker) and commit (dir target).
    assert!(write_atomic_physical_bytes(&file_child_a, b"x").is_err());
    assert!(write_atomic_physical_bytes(&dir_target, b"x").is_err());

    // L325 / L338: resolve_batch_target_readonly rejects traversal and directory target.
    assert!(resolve_batch_target_readonly("bad/../escape.md").is_err());
    let err_dir = resolve_batch_target_readonly(&dir_target.to_string_lossy())
        .expect_err("directory batch target must fail");
    assert!(err_dir.contains("not a regular file"), "{err_dir}");

    // L383-384: do_append_file_inner fails create_dir_all when parent is a regular file.
    assert!(do_append_file_inner(&file_child_a.to_string_lossy(), "line\n").is_err());
    // L390: do_append_file_inner fails opening directory for append.
    assert!(do_append_file_inner(&dir_target.to_string_lossy(), "line\n").is_err());

    // L512: create_batch_journal fails write_atomic_physical_bytes when parent is a regular file.
    let batch = [
        BatchWrite {
            target: file_child_a.clone(),
            before: None,
            after: b"1",
        },
        BatchWrite {
            target: file_child_b.clone(),
            before: None,
            after: b"2",
        },
    ];
    assert!(create_batch_journal(&batch).is_err());

    // L766: do_write_files_atomic_inner fails create_dir_all for target under regular file.
    let nested_blocked = blocker.join("sub").join("a.md");
    let files = vec![(
        nested_blocked.to_string_lossy().into_owned(),
        "1".to_string(),
    )];
    assert!(do_write_files_atomic_inner(&files, None, |from, to| fs::rename(from, to)).is_err());
}

#[cfg(unix)]
mod w3c7_unix_tests {
    use super::super::*;
    use super::TempDir;
    use std::ffi::OsStr;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::PermissionsExt;

    struct ModeRestoreVec(Vec<(PathBuf, fs::Permissions)>);

    impl ModeRestoreVec {
        fn new() -> Self {
            Self(Vec::new())
        }

        fn set_mode(&mut self, path: &Path, mode: u32) {
            let orig = fs::metadata(path).expect("stat before chmod").permissions();
            self.0.push((path.to_path_buf(), orig));
            fs::set_permissions(path, fs::Permissions::from_mode(mode)).expect("chmod path");
        }
    }

    impl Drop for ModeRestoreVec {
        fn drop(&mut self) {
            for (path, perms) in self.0.drain(..).rev() {
                let _ = fs::set_permissions(&path, perms);
            }
        }
    }

    #[test]
    fn w3c7_unix_recover_skips_non_utf8_journal_name() {
        let tmp = TempDir::new("w3c7-non-utf8");
        let bad_name = OsStr::from_bytes(b".nb-batch-journal-\xff.json");
        fs::write(tmp.path.join(bad_name), b"{}").expect("write non-utf8 journal");
        let report = recover_interrupted_batch_journals(&tmp.path).expect("recover ok");
        assert_eq!(report.journals_processed, 0);
    }

    #[test]
    fn w3c7_unix_batch_permission_errors() {
        let _serial = crate::tauri_test_harness::global_test_serial();
        let tmp = TempDir::new("w3c7-batch-perm");
        let mut modes = ModeRestoreVec::new();
        crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
        crate::fs_scope::grant_dir_subtree(&tmp.path).expect("grant tmp");

        // L264 / L735: unreadable regular file (chmod 0o000).
        let secret = tmp.path.join("secret.md");
        fs::write(&secret, b"old").expect("write secret");
        modes.set_mode(&secret, 0o000);
        if fs::read(&secret).is_err() {
            let err_opt = read_raw_optional(&secret).expect_err("unreadable file must fail");
            assert!(err_opt.contains("Failed to read batch target"), "{err_opt}");

            let files = vec![(secret.to_string_lossy().into_owned(), "after".to_string())];
            let err_batch =
                do_write_files_atomic_inner(&files, None, |from, to| fs::rename(from, to))
                    .expect_err("unreadable target in batch must fail");
            assert!(
                err_batch.contains("Failed to read batch target"),
                "{err_batch}"
            );
        }

        // L621: unreadable recovery journal file (chmod 0o000).
        let j_root = tmp.path.join("j_unreadable");
        fs::create_dir_all(&j_root).expect("mkdir j_root");
        let j_file = j_root.join(".nb-batch-journal-perm.json");
        fs::write(&j_file, b"{}").expect("write journal");
        modes.set_mode(&j_file, 0o000);
        if fs::read(&j_file).is_err() {
            let err_j = recover_interrupted_batch_journals(&j_root)
                .expect_err("unreadable journal must fail");
            assert!(
                err_j.contains("Failed to read batch recovery journal"),
                "{err_j}"
            );
        }

        // L359, L361, L383-384, L688, L695-696, L766-767: 0o555 dirs pass guard_write.
        let ro_dir = tmp.path.join("ro_dir");
        fs::create_dir_all(&ro_dir).expect("mkdir ro_dir");
        let existing = ro_dir.join("target.md");
        fs::write(&existing, b"new").expect("write existing");
        modes.set_mode(&ro_dir, 0o555);
        let probe = ro_dir.join(".probe");
        if fs::write(&probe, b"x").is_ok() {
            let _ = fs::remove_file(&probe);
            return;
        }

        let restore_bw = BatchWrite {
            target: existing.clone(),
            before: Some(b"old".to_vec()),
            after: b"new",
        };
        assert!(restore_bw.compensate().is_err());

        let remove_bw = BatchWrite {
            target: existing.clone(),
            before: None,
            after: b"new",
        };
        assert!(remove_bw.compensate().is_err());

        assert!(
            do_append_file_inner(&ro_dir.join("newsub/log.jsonl").to_string_lossy(), "line\n")
                .is_err()
        );

        let files = vec![(
            ro_dir.join("newsub/out.md").to_string_lossy().into_owned(),
            "1".to_string(),
        )];
        assert!(
            do_write_files_atomic_inner(&files, None, |from, to| fs::rename(from, to)).is_err()
        );

        // L688: recover fails restoring existed_before=true file inside 0o555 subdir.
        let rec_restore_root = tmp.path.join("rec_restore");
        let rec_restore_ro = rec_restore_root.join("ro");
        fs::create_dir_all(&rec_restore_ro).expect("mkdir rec_restore_ro");
        let rec_restore_target = rec_restore_ro.join("a.md");
        fs::write(&rec_restore_target, b"new").expect("write rec_restore_target");
        modes.set_mode(&rec_restore_ro, 0o555);
        let j_restore = BatchJournal {
            schema_version: BATCH_JOURNAL_SCHEMA,
            pid: 0,
            entries: vec![BatchJournalEntry {
                target: rec_restore_target.to_string_lossy().into_owned(),
                existed_before: true,
                before_base64: Some(BASE64_STANDARD.encode(b"old")),
                after_sha256: hex_sha256(b"new"),
            }],
        };
        fs::write(
            rec_restore_root.join(".nb-batch-journal-restore.json"),
            serde_json::to_vec(&j_restore).expect("encode j_restore"),
        )
        .expect("write j_restore");
        assert!(recover_interrupted_batch_journals(&rec_restore_root).is_err());

        // L695-696: recover ignores failed removal of existed_before=false file inside 0o555 subdir.
        let rec_rm_root = tmp.path.join("rec_rm");
        let rec_rm_ro = rec_rm_root.join("ro");
        fs::create_dir_all(&rec_rm_ro).expect("mkdir rec_rm_ro");
        let rec_rm_target = rec_rm_ro.join("created.md");
        fs::write(&rec_rm_target, b"new").expect("write rec_rm_target");
        modes.set_mode(&rec_rm_ro, 0o555);
        let j_rm = BatchJournal {
            schema_version: BATCH_JOURNAL_SCHEMA,
            pid: 0,
            entries: vec![BatchJournalEntry {
                target: rec_rm_target.to_string_lossy().into_owned(),
                existed_before: false,
                before_base64: None,
                after_sha256: hex_sha256(b"new"),
            }],
        };
        fs::write(
            rec_rm_root.join(".nb-batch-journal-rm.json"),
            serde_json::to_vec(&j_rm).expect("encode j_rm"),
        )
        .expect("write j_rm");
        let report_rm = recover_interrupted_batch_journals(&rec_rm_root)
            .expect("failed remove during recovery is non-fatal");
        assert_eq!(report_rm.files_removed, 0);
        assert_eq!(report_rm.journals_processed, 1);
    }
}
