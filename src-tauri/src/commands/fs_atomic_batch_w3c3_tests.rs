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
    // #202.2: target_dir (unreadable) and target_no_b64 (missing before_base64) fail closed ->
    // quarantine journal to `.failed` instead of silently deleting it.
    assert_eq!(report.journals_processed, 0);
    assert_eq!(report.journals_failed, 1);
    assert!(report.entry_failures >= 2);
    assert_eq!(report.files_restored, 1);
    assert_eq!(fs::read(&target_ok).unwrap(), b"before-ok");
    assert_eq!(fs::read(&target_no_b64).unwrap(), b"after-no-b64");
    assert!(dir_journal.is_dir());
    assert!(!journal_path.exists());
    assert!(root
        .join(format!("{BATCH_JOURNAL_PREFIX}edge.json.failed"))
        .is_file());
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

#[test]
fn w3c4_batch_keys_bare_target_journal_and_commit_readback_errors() {
    let tmp = TempDir::new("w3c4");
    let root = tmp.path();

    // Uncovered fallback arm `_ => fs::canonicalize(path).unwrap_or_else(...)` via empty path.
    assert_eq!(physical_rollback_key(Path::new("")), "");

    // Uncovered bare filename parent fallback `.` in resolve_batch_target_readonly.
    match resolve_batch_target_readonly("nb_w3c4_nonexistent_bare_target.md") {
        Ok((bare_target, bare_exists)) => {
            assert!(bare_target.ends_with("nb_w3c4_nonexistent_bare_target.md"));
            assert!(!bare_exists);
        }
        Err(err) => assert!(err.contains("FS_SCOPE_DENIED"), "unexpected error: {err}"),
    }

    // Cross-platform non-NotFound inspection errors via NUL byte.
    let nul_path = Path::new("bad\0path");
    assert!(batch_file_exists(nul_path)
        .expect_err("NUL batch_file_exists")
        .contains("Failed to inspect batch target"));
    assert!(canonicalize_existing_ancestor_readonly(nul_path)
        .expect_err("NUL ancestor")
        .contains("Failed to inspect ancestor"));

    // create_batch_journal returns Ok(None) when target parent is empty.
    let bare_batch = [
        BatchWrite {
            target: PathBuf::from("a.md"),
            before: None,
            after: b"a",
        },
        BatchWrite {
            target: PathBuf::from("b.md"),
            before: None,
            after: b"b",
        },
    ];
    assert!(create_batch_journal(&bare_batch)
        .expect("empty parent returns Ok(None)")
        .is_none());

    // Pre-commit read_raw_optional error on index > 0 (f1 replaced by directory during f0 commit).
    let pre_dir = root.join("pre_err");
    fs::create_dir_all(&pre_dir).expect("mkdir pre_err");
    let p0 = pre_dir.join("p0.md");
    let p1 = pre_dir.join("p1.md");
    let pre_files = vec![
        (p0.to_string_lossy().into_owned(), "v0".to_string()),
        (p1.to_string_lossy().into_owned(), "v1".to_string()),
    ];
    let p1_ref = p1.clone();
    let err_pre = do_write_files_atomic_inner(&pre_files, None, move |from, to| {
        fs::rename(from, to)?;
        if to.file_name().is_some_and(|n| n == "p0.md") {
            fs::create_dir_all(&p1_ref)?;
        }
        Ok(())
    })
    .expect_err("directory replacing p1 before commit must err");
    assert!(err_pre.contains("not a regular file"), "{err_pre}");

    // Post-commit read_raw_optional error (f0 replaced by directory right after rename).
    let post_dir = root.join("post_err");
    fs::create_dir_all(&post_dir).expect("mkdir post_err");
    let q0 = post_dir.join("q0.md");
    let q_files = vec![(q0.to_string_lossy().into_owned(), "vq".to_string())];
    let q0_ref = q0.clone();
    let err_post = do_write_files_atomic_inner(&q_files, None, move |from, to| {
        fs::rename(from, to)?;
        fs::remove_file(&q0_ref)?;
        fs::create_dir_all(&q0_ref)?;
        Ok(())
    })
    .expect_err("directory replacing q0 after commit must err");
    assert!(err_post.contains("not a regular file"), "{err_post}");

    // Final readback failure with NO rollback conflicts cleans up the batch journal (L816).
    let clean_dir = root.join("clean_final");
    fs::create_dir_all(&clean_dir).expect("mkdir clean_final");
    let r0 = clean_dir.join("r0.md");
    let r1 = clean_dir.join("r1.md");
    fs::write(&r0, b"orig-r0").expect("write r0");
    let r_files = vec![
        (r0.to_string_lossy().into_owned(), "new-r0".to_string()),
        (r1.to_string_lossy().into_owned(), "new-r1".to_string()),
    ];
    let r0_ref = r0.clone();
    let err_clean = do_write_files_atomic_inner(&r_files, None, move |from, to| {
        fs::rename(from, to)?;
        if to.file_name().is_some_and(|n| n == "r1.md") {
            // Restore r0 to `before` so final readback fails while compensation reports zero conflicts.
            fs::write(&r0_ref, b"orig-r0")?;
        }
        Ok(())
    })
    .expect_err("final readback mismatch must err");
    assert!(err_clean.contains("failed final readback"), "{err_clean}");
    assert!(
        err_clean.contains("compensated 2 committed file(s)"),
        "{err_clean}"
    );
    let journal_left = fs::read_dir(&clean_dir)
        .expect("read_dir clean_final")
        .flatten()
        .any(|e| {
            e.file_name()
                .to_string_lossy()
                .starts_with(BATCH_JOURNAL_PREFIX)
        });
    assert!(
        !journal_left,
        "journal must be removed when final rollback has no conflicts"
    );
}

#[cfg(windows)]
#[test]
fn w3c4_is_pid_alive_checks_external_windows_child_process() {
    use std::process::{Command, Stdio};
    let mut child = Command::new("cmd")
        .args(["/C", "more"])
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn child");
    let alive = is_pid_alive(child.id());
    let _ = child.kill();
    let _ = child.wait();
    assert!(alive, "spawned child process must report alive");
}

#[cfg(unix)]
#[test]
fn w3c4_batch_unix_non_utf8_name_and_permission_errors() {
    use std::ffi::OsString;
    use std::os::unix::ffi::OsStringExt;
    use std::os::unix::fs::PermissionsExt;

    struct ModeGuard {
        path: PathBuf,
        mode: u32,
    }
    impl Drop for ModeGuard {
        fn drop(&mut self) {
            let _ = fs::set_permissions(&self.path, fs::Permissions::from_mode(self.mode));
        }
    }

    let tmp = TempDir::new("w3c4-unix");
    let root = tmp.path();

    // Non-UTF-8 filename is cleanly skipped by recover_interrupted_batch_journals.
    let bad_name = root.join(OsString::from_vec(vec![0xff, 0xfe, b'.', b'j']));
    fs::write(&bad_name, b"skip").expect("write non-utf8 file");
    let rep = recover_interrupted_batch_journals(root).expect("recover skips non-utf8");
    assert_eq!(rep.journals_processed, 0);

    // Unreadable file / journal / target / read-only parent (skip cleanly when running as root).
    let secret = root.join("secret.md");
    fs::write(&secret, b"hidden").expect("write secret");
    fs::set_permissions(&secret, fs::Permissions::from_mode(0o000)).expect("chmod 000 secret");
    let _g_secret = ModeGuard {
        path: secret.clone(),
        mode: 0o644,
    };
    if fs::read(&secret).is_err() {
        let err_read = read_raw_optional(&secret).expect_err("unreadable target must err");
        assert!(
            err_read.contains("Failed to read batch target"),
            "{err_read}"
        );

        let err_stage = do_write_files_atomic_inner(
            &[(secret.to_string_lossy().into_owned(), "new".to_string())],
            None,
            |from, to| fs::rename(from, to),
        )
        .expect_err("unreadable existing target must err");
        assert!(
            err_stage.contains("Failed to read batch target"),
            "{err_stage}"
        );

        let j_root = root.join("j_unreadable");
        fs::create_dir_all(&j_root).expect("mkdir j_root");
        let bad_j = j_root.join(format!("{BATCH_JOURNAL_PREFIX}unreadable.json"));
        fs::write(&bad_j, b"{}").expect("write bad_j");
        fs::set_permissions(&bad_j, fs::Permissions::from_mode(0o000)).expect("chmod 000 bad_j");
        let _g_j = ModeGuard {
            path: bad_j,
            mode: 0o644,
        };
        let err_j =
            recover_interrupted_batch_journals(&j_root).expect_err("unreadable journal must err");
        assert!(
            err_j.contains("Failed to read batch recovery journal"),
            "{err_j}"
        );

        let ro_parent = root.join("ro_parent");
        fs::create_dir_all(&ro_parent).expect("mkdir ro_parent");
        fs::set_permissions(&ro_parent, fs::Permissions::from_mode(0o555)).expect("chmod 0555");
        let _g_ro = ModeGuard {
            path: ro_parent.clone(),
            mode: 0o755,
        };
        let mkdir_err = do_write_files_atomic_inner(
            &[(
                ro_parent
                    .join("new_sub")
                    .join("a.md")
                    .to_string_lossy()
                    .into_owned(),
                "x".to_string(),
            )],
            None,
            |from, to| fs::rename(from, to),
        );
        assert!(mkdir_err.is_err());

        let stage_err = do_write_files_atomic_inner(
            &[(
                ro_parent.join("direct.md").to_string_lossy().into_owned(),
                "x".to_string(),
            )],
            None,
            |from, to| fs::rename(from, to),
        );
        assert!(stage_err.is_err());
    }
}
