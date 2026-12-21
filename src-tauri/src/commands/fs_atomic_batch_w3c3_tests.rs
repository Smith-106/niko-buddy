// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(prefix: &str) -> Self {
        let raw = std::env::temp_dir().join(format!(
            "nb-fs-batch-w3c3-{prefix}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&raw).expect("create temp dir");
        let canon = fs::canonicalize(&raw).unwrap_or(raw);
        let path = crate::mcp_server::trusted_workspaces::strip_verbatim_prefix(&canon);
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

#[test]
fn write_atomic_physical_bytes_and_append_cover_error_branches() {
    let tmp = TempDir::new("basic-err");
    let root = tmp.path();
    let dir = root.join("as_dir");
    fs::create_dir_all(&dir).expect("mkdir dir");

    // write_atomic_physical_bytes fails when target is an existing directory.
    assert!(write_atomic_physical_bytes(&dir, b"bytes").is_err());

    // do_append_file_inner rejects parent-is-a-file, traversal, and NUL byte.
    let blocker = root.join("blocker.txt");
    fs::write(&blocker, "not-dir").expect("write blocker");
    assert!(do_append_file_inner(&blocker.join("child.log").to_string_lossy(), "x").is_err());
    assert!(do_append_file_inner("bad/../escape.log", "x").is_err());
    assert!(do_append_file_inner("bad\0.log", "x").is_err());

    // Empty batch returns Ok(()).
    do_write_files_atomic_inner(&[], None, |from, to| fs::rename(from, to))
        .expect("empty batch ok");

    // Single-file batch commits without creating a batch journal.
    let single = root.join("single.md");
    let single_entries = vec![(single.to_string_lossy().into_owned(), "only".to_string())];
    do_write_files_atomic_inner(&single_entries, None, |from, to| fs::rename(from, to))
        .expect("single batch ok");
    assert_eq!(fs::read_to_string(&single).unwrap(), "only");
    let has_journal = fs::read_dir(root).expect("read_dir").flatten().any(|e| {
        e.file_name()
            .to_string_lossy()
            .starts_with(BATCH_JOURNAL_PREFIX)
    });
    assert!(!has_journal, "single-file batch must not emit journal");
}

#[test]
fn batch_inner_covers_new_file_cleanup_rollback_conflict_and_expected_checks() {
    let tmp = TempDir::new("rollback");
    let root = tmp.path();

    // 1. New file f0 removed cleanly when f1 commit fails; journal cleaned up.
    let f0 = root.join("new0.md");
    let f1 = root.join("new1.md");
    let pair = vec![
        (f0.to_string_lossy().into_owned(), "alpha".to_string()),
        (f1.to_string_lossy().into_owned(), "beta".to_string()),
    ];
    let f1_ref = f1.clone();
    let err_new = do_write_files_atomic_inner(&pair, None, |from, to| {
        if to.file_name() == f1_ref.file_name() {
            return Err(std::io::Error::other("injected fail on f1"));
        }
        fs::rename(from, to)
    })
    .expect_err("f1 failure must err");
    assert!(
        err_new.contains("compensated 1 committed file(s)"),
        "{err_new}"
    );
    assert!(!f0.exists());
    assert!(!f1.exists());

    // 2. Rollback conflict when f0 is externally modified before f1 fails -> journal kept.
    let conflict_dir = root.join("conflict");
    fs::create_dir_all(&conflict_dir).expect("mkdir conflict");
    let c0 = conflict_dir.join("c0.md");
    let c1 = conflict_dir.join("c1.md");
    fs::write(&c0, "orig-c0").expect("write c0");
    let c_pair = vec![
        (c0.to_string_lossy().into_owned(), "new-c0".to_string()),
        (c1.to_string_lossy().into_owned(), "new-c1".to_string()),
    ];
    let c0_ref = c0.clone();
    let c1_ref = c1.clone();
    let err_conflict = do_write_files_atomic_inner(&c_pair, None, |from, to| {
        if to.file_name() == c1_ref.file_name() {
            fs::write(&c0_ref, "external-edit")?;
            return Err(std::io::Error::other("boom-c1"));
        }
        fs::rename(from, to)
    })
    .expect_err("rollback conflict must err");
    assert!(
        err_conflict.contains("rollback conflicts"),
        "{err_conflict}"
    );
    assert_eq!(fs::read_to_string(&c0).unwrap(), "external-edit");
    let journal_kept = fs::read_dir(&conflict_dir)
        .expect("read_dir conflict")
        .flatten()
        .any(|e| {
            e.file_name()
                .to_string_lossy()
                .starts_with(BATCH_JOURNAL_PREFIX)
        });
    assert!(
        journal_kept,
        "journal must remain when rollback has conflicts"
    );

    // 3. expected_contents mismatch checks (wrong bytes, Some on missing, None on existing).
    let err_wrong = do_write_files_atomic_inner(
        &[(c0.to_string_lossy().into_owned(), "x".to_string())],
        Some(&[Some("wrong".to_string())]),
        |from, to| fs::rename(from, to),
    )
    .expect_err("wrong expected bytes must fail");
    assert!(err_wrong.contains("changed before staging"), "{err_wrong}");

    let err_expect_some_missing = do_write_files_atomic_inner(
        &[(f0.to_string_lossy().into_owned(), "x".to_string())],
        Some(&[Some("expected".to_string())]),
        |from, to| fs::rename(from, to),
    )
    .expect_err("expected Some on missing file must fail");
    assert!(
        err_expect_some_missing.contains("changed before staging"),
        "{err_expect_some_missing}"
    );

    let err_expect_none_existing = do_write_files_atomic_inner(
        &[(c0.to_string_lossy().into_owned(), "x".to_string())],
        Some(&[None]),
        |from, to| fs::rename(from, to),
    )
    .expect_err("expected None on existing file must fail");
    assert!(
        err_expect_none_existing.contains("changed before staging"),
        "{err_expect_none_existing}"
    );
}

#[tokio::test]
async fn batch_commands_fail_closed_when_app_locked() {
    let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
    let tmp = TempDir::new("locked");
    let target = tmp.path().join("locked.md");
    let entries = vec![(target.to_string_lossy().into_owned(), "secret".to_string())];

    assert!(do_write_files_atomic(&entries, None).is_err());
    assert!(do_append_file_inner(&target.to_string_lossy(), "secret").is_err());
    assert!(!target.exists());
}

#[test]
fn recover_journals_skips_dir_missing_base64_and_dir_target() {
    let tmp = TempDir::new("recover-edges");
    let root = tmp.path();

    assert!(!is_pid_alive(0));
    assert!(is_pid_alive(std::process::id()));

    // Directory with journal filename pattern is ignored.
    let dir_journal = root.join(format!("{BATCH_JOURNAL_PREFIX}dir.json"));
    fs::create_dir_all(&dir_journal).expect("mkdir dir_journal");

    // Target replaced by directory and entry with missing before_base64 do not abort recovery.
    let target_dir = root.join("now_a_dir");
    fs::create_dir_all(&target_dir).expect("mkdir target_dir");
    let target_no_b64 = root.join("no_b64.md");
    fs::write(&target_no_b64, b"after-no-b64").expect("write no_b64");
    let target_ok = root.join("restore_ok.md");
    fs::write(&target_ok, b"after-ok").expect("write restore_ok");

    let journal_path = root.join(format!("{BATCH_JOURNAL_PREFIX}edge.json"));
    let journal = BatchJournal {
        schema_version: BATCH_JOURNAL_SCHEMA,
        pid: 0,
        entries: vec![
            BatchJournalEntry {
                target: target_dir.to_string_lossy().into_owned(),
                existed_before: true,
                before_base64: Some(BASE64_STANDARD.encode(b"x")),
                after_sha256: hex_sha256(b"x"),
            },
            BatchJournalEntry {
                target: target_no_b64.to_string_lossy().into_owned(),
                existed_before: true,
                before_base64: None,
                after_sha256: hex_sha256(b"after-no-b64"),
            },
            BatchJournalEntry {
                target: target_ok.to_string_lossy().into_owned(),
                existed_before: true,
                before_base64: Some(BASE64_STANDARD.encode(b"before-ok")),
                after_sha256: hex_sha256(b"after-ok"),
            },
        ],
    };
    fs::write(&journal_path, serde_json::to_vec(&journal).unwrap()).expect("write journal");

    let report = recover_interrupted_batch_journals(root).expect("recover ok");
    assert_eq!(report.journals_processed, 1);
    assert_eq!(report.files_restored, 1);
    assert_eq!(fs::read(&target_ok).unwrap(), b"before-ok");
    assert_eq!(fs::read(&target_no_b64).unwrap(), b"after-no-b64");
    assert!(dir_journal.is_dir());
    assert!(!journal_path.exists());
}

#[cfg(unix)]
#[test]
fn fs_atomic_batch_unix_symlink_target_ancestor_and_enotdir_guards() {
    use std::os::unix::fs::symlink;

    let tmp = TempDir::new("unix");
    let root = tmp.path();
    let outside = TempDir::new("unix-out");
    let ext_file = outside.path().join("victim.md");
    fs::write(&ext_file, b"keep").expect("write victim");

    let sym_dir = root.join("sym_dir");
    symlink(outside.path(), &sym_dir).expect("symlink dir");
    let sym_file = root.join("sym_file.md");
    symlink(&ext_file, &sym_file).expect("symlink file");

    assert!(resolve_batch_target_readonly(&sym_file.to_string_lossy()).is_err());
    assert!(resolve_batch_target_readonly(&sym_dir.join("x.md").to_string_lossy()).is_err());

    // Regular file as ancestor triggers ENOTDIR error.
    let plain = root.join("plain.md");
    fs::write(&plain, b"ok").expect("write plain");
    assert!(resolve_batch_target_readonly(&plain.join("child.md").to_string_lossy()).is_err());

    // Recovery journal pointing through symlink ancestor into outside root must be rejected.
    let journal_path = root.join(format!("{BATCH_JOURNAL_PREFIX}sym.json"));
    let journal = BatchJournal {
        schema_version: BATCH_JOURNAL_SCHEMA,
        pid: 0,
        entries: vec![BatchJournalEntry {
            target: sym_dir.join("victim.md").to_string_lossy().into_owned(),
            existed_before: true,
            before_base64: Some(BASE64_STANDARD.encode(b"pwned")),
            after_sha256: hex_sha256(b"keep"),
        }],
    };
    fs::write(&journal_path, serde_json::to_vec(&journal).unwrap()).expect("write sym journal");
    let report = recover_interrupted_batch_journals(root).expect("recover skips symlink");
    assert_eq!(report.files_restored, 0);
    assert!(report.skipped_externally_modified >= 1);
    assert_eq!(fs::read(&ext_file).unwrap(), b"keep");
}
