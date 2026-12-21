// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

#[cfg(unix)]
mod unix_tests {
    use super::super::*;
    use std::os::unix::fs::symlink;

    struct TempDirGuard(PathBuf);

    impl TempDirGuard {
        fn new(tag: &str) -> Self {
            let raw = std::env::temp_dir().join(format!(
                "nb-gate-policy-w3c5-{tag}-{}-{}",
                std::process::id(),
                uuid::Uuid::new_v4().simple()
            ));
            std::fs::create_dir_all(&raw).expect("mkdir temp");
            let canon = std::fs::canonicalize(&raw).unwrap_or(raw);
            Self(crate::mcp_server::trusted_workspaces::strip_verbatim_prefix(&canon))
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn w3c5_unix_enotdir_and_enametoolong_chain_paths() {
        let tmp = TempDirGuard::new("enotdir");
        let file = tmp.path().join("plain.txt");
        std::fs::write(&file, b"ok").expect("write plain");
        let under_file = file.join("child");

        // Hits `NotADirectory` under non-dir parent at L212 and L292.
        assert!(assert_no_symlink_chain(&under_file).is_ok());
        assert!(assert_no_symlink_in_ancestors(tmp.path(), &under_file).is_ok());

        // ENAMETOOLONG fails even as root.
        let too_long = tmp.path().join("a".repeat(300));
        assert!(assert_no_symlink_chain(&too_long).is_err());
    }

    #[test]
    fn w3c5_unix_scope_cached_and_uncached_symlink_and_dotdot_root_paths() {
        let tmp = TempDirGuard::new("scope");
        let sub_a = tmp.path().join("sub_a");
        let real_dir = tmp.path().join("real_dir");
        std::fs::create_dir_all(&sub_a).expect("mkdir sub_a");
        std::fs::create_dir_all(&real_dir).expect("mkdir real_dir");
        let real_file = real_dir.join("file.md");
        std::fs::write(&real_file, b"data").expect("write file.md");

        let sym_root = tmp.path().join("sym_root");
        symlink(&real_dir, &sym_root).expect("symlink root");
        let long_root = tmp.path().join("a".repeat(300));
        let dotdot_root = sub_a.join("..").join("real_dir");

        // 1) `sym_root` cache with `canon_resolved: false`:
        //    - target under `sym_root` hits L333;
        //    - target under `real_dir` hits L346-349.
        let cache_sym = ActiveRootCache {
            raw: Arc::new(sym_root.clone()),
            stripped_canon: Arc::new(sym_root.clone()),
            canon_resolved: false,
        };
        assert!(assert_no_symlink_or_reparse_in_scope_cached(
            &sym_root.join("child.md"),
            Some(&cache_sym)
        )
        .is_err());
        assert!(assert_no_symlink_or_reparse_in_scope_cached(
            &real_dir.join("future.md"),
            Some(&cache_sym)
        )
        .is_err());

        // 2) `long_root` hits L332 `?` (`ENAMETOOLONG`) and L402 `?`.
        let cache_long = ActiveRootCache {
            raw: Arc::new(long_root.clone()),
            stripped_canon: Arc::new(long_root.clone()),
            canon_resolved: false,
        };
        assert!(assert_no_symlink_or_reparse_in_scope_cached(
            &long_root.join("child.md"),
            Some(&cache_long)
        )
        .is_err());
        assert!(
            assert_no_symlink_or_reparse_in_scope(&long_root.join("child"), Some(&long_root))
                .is_err()
        );

        // 3) `dotdot_root` canonicalizes to `real_dir`, hitting L354 and L421.
        let cache_dotdot = ActiveRootCache {
            raw: Arc::new(dotdot_root.clone()),
            stripped_canon: Arc::new(dotdot_root.clone()),
            canon_resolved: false,
        };
        assert!(
            assert_no_symlink_or_reparse_in_scope_cached(&real_file, Some(&cache_dotdot)).is_ok()
        );
        assert!(assert_no_symlink_or_reparse_in_scope(&real_file, Some(&dotdot_root)).is_ok());

        // 4) Uncached `sym_root` with canonical target hits L416.
        assert!(assert_no_symlink_or_reparse_in_scope(&real_file, Some(&sym_root)).is_err());
    }

    #[test]
    fn w3c6_unix_temp_canonical_alias_and_nested_symlink() {
        let tmp = TempDirGuard::new("w3c6-temp");
        let real_temp = tmp.path().join("real_temp");
        std::fs::create_dir_all(&real_temp).expect("mkdir real_temp");
        let sym_temp = tmp.path().join("sym_temp");
        symlink(&real_temp, &sym_temp).expect("symlink temp");

        // L370: raw_temp doesn't match target, canonicalized temp_dir matches target.
        let target = real_temp.join("note.md");
        assert!(assert_no_symlink_in_temp_or_chain_with(&sym_temp, &target).is_ok());

        let nested_sym = real_temp.join("escape");
        symlink(tmp.path(), &nested_sym).expect("nested symlink");
        assert!(
            assert_no_symlink_in_temp_or_chain_with(&sym_temp, &nested_sym.join("secret.md"))
                .is_err()
        );
    }

    #[test]
    fn w3c7_unix_chmod_ancestor_inspect_errors() {
        use std::os::unix::fs::PermissionsExt;

        struct PermRestore {
            path: PathBuf,
            mode: u32,
        }
        impl Drop for PermRestore {
            fn drop(&mut self) {
                let _ = std::fs::set_permissions(
                    &self.path,
                    std::fs::Permissions::from_mode(self.mode),
                );
            }
        }

        let tmp = TempDirGuard::new("w3c7-perm");
        let locked = tmp.path().join("locked");
        let child = locked.join("child");
        std::fs::create_dir_all(&child).expect("mkdir child");
        let orig_mode = std::fs::metadata(&locked)
            .expect("meta locked")
            .permissions()
            .mode();
        let _restore = PermRestore {
            path: locked.clone(),
            mode: orig_mode,
        };
        std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o000))
            .expect("chmod 000");
        if std::fs::symlink_metadata(&child).is_err() {
            assert!(check_symlink_or_reparse_point(&child).is_err());
            assert!(assert_no_symlink_chain(&child).is_err());
            assert!(assert_no_symlink_in_ancestors(&child, &child.join("a")).is_err());
            assert!(assert_no_symlink_in_ancestors(tmp.path(), &child).is_err());
        }
    }

    #[test]
    fn w3c8_unix_symlink_ancestor_and_chmod_inspect_errors() {
        use std::os::unix::fs::PermissionsExt;

        struct PermRestore {
            path: PathBuf,
            mode: u32,
        }
        impl Drop for PermRestore {
            fn drop(&mut self) {
                let _ = std::fs::set_permissions(
                    &self.path,
                    std::fs::Permissions::from_mode(self.mode),
                );
            }
        }

        let tmp = TempDirGuard::new("w3c8-sym-perm");
        let real_sub = tmp.path().join("real_sub");
        std::fs::create_dir_all(&real_sub).expect("mkdir real_sub");
        let sym_ancestor = tmp.path().join("sym_ancestor");
        symlink(&real_sub, &sym_ancestor).expect("symlink ancestor");
        let via_sym = sym_ancestor.join("leaf.md");

        assert!(assert_no_symlink_chain(&via_sym).is_err());
        assert!(assert_no_symlink_in_ancestors(tmp.path(), &via_sym).is_err());
        assert!(assert_no_symlink_in_ancestors(&sym_ancestor, &via_sym).is_err());
        assert!(assert_no_symlink_or_reparse_in_scope(&via_sym, Some(&sym_ancestor)).is_err());

        // Cached scope with canon_resolved: true rejects symlink ancestor beneath boundary.
        let cache_resolved = ActiveRootCache {
            raw: Arc::new(tmp.path().to_path_buf()),
            stripped_canon: Arc::new(tmp.path().to_path_buf()),
            canon_resolved: true,
        };
        assert!(
            assert_no_symlink_or_reparse_in_scope_cached(&via_sym, Some(&cache_resolved)).is_err()
        );

        let locked = tmp.path().join("locked_w3c8");
        let nested = locked.join("nested");
        std::fs::create_dir_all(&nested).expect("mkdir nested");
        let leaf = nested.join("note.md");
        std::fs::write(&leaf, b"ok").expect("write leaf");
        let _restore = PermRestore {
            path: locked.clone(),
            mode: 0o755,
        };
        std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o000))
            .expect("chmod 000");
        if std::fs::symlink_metadata(&leaf).is_err() {
            assert!(check_symlink_or_reparse_point(&leaf).is_err());
            assert!(assert_no_symlink_chain(&leaf).is_err());
            assert!(assert_no_symlink_in_ancestors(tmp.path(), &leaf).is_err());
            assert!(assert_no_symlink_in_ancestors(&nested, &leaf).is_err());
        }
    }
}

#[test]
fn w3c6_audit_write_errors_and_async_channel_backpressure_fallback() {
    struct FailingWriter;
    impl std::io::Write for FailingWriter {
        fn write(&mut self, _buf: &[u8]) -> std::io::Result<usize> {
            Err(std::io::Error::new(
                std::io::ErrorKind::BrokenPipe,
                "simulated write failure",
            ))
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    let base = std::env::temp_dir().join(format!(
        "nb-gate-policy-w3c6-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&base).expect("mkdir base");

    // L753-755: write_all error is logged without panicking.
    let mut bad_writer = FailingWriter;
    write_all_to_audit_file(&base.join("audit.jsonl"), &mut bad_writer, "{\"a\":1}\n");

    // L729-735: create_dir_all fails when root is a regular file.
    let file_root = base.join("file-root");
    std::fs::write(&file_root, b"x").expect("write file root");
    write_audit_payload_sync(&file_root, "{\"b\":2}\n");

    // L745-750: OpenOptions::open fails when audit file path is a directory.
    let audit_file = join_rel(&base, GATE_AUDIT_FILE);
    std::fs::create_dir_all(&audit_file).expect("mkdir blocking audit file");
    write_audit_payload_sync(&base, "{\"c\":3}\n");
    std::fs::remove_dir_all(&audit_file).expect("rm blocking audit file");

    // L890-895: full channel and disconnected channel fall back to sync audit write.
    let (full_tx, full_rx) = mpsc::sync_channel::<AuditWriterCmd>(1);
    full_tx
        .try_send(AuditWriterCmd::Append {
            root: base.clone(),
            payload: "fill".to_string(),
        })
        .expect("fill channel");
    dispatch_async_audit(&full_tx, &base, "{\"d\":\"full\"}\n".to_string(), false);
    drop(full_rx);
    dispatch_async_audit(&full_tx, &base, "{\"e\":\"disc\"}\n".to_string(), false);

    let persisted = std::fs::read_to_string(&audit_file).expect("read fallback audit log");
    assert!(persisted.contains("\"full\""), "{persisted}");
    assert!(persisted.contains("\"disc\""), "{persisted}");

    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn w3c7_drain_audit_batch_coalesces_append_flush_and_disconnect() {
    let base = std::env::temp_dir().join(format!(
        "nb-gate-policy-w3c7-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&base).expect("mkdir base");

    // Append coalescing + Flush waiter acknowledgement.
    let (tx, rx) = mpsc::channel::<AuditWriterCmd>();
    let (ack_tx, ack_rx) = mpsc::sync_channel(1);
    tx.send(AuditWriterCmd::Append {
        root: base.clone(),
        payload: "{\"seq\":2}\n".to_string(),
    })
    .expect("send append");
    tx.send(AuditWriterCmd::Flush(ack_tx)).expect("send flush");
    let waiters = drain_and_write_audit_batch(&rx, base.clone(), "{\"seq\":1}\n".to_string());
    assert_eq!(waiters.len(), 1);
    for ack in waiters {
        let _ = ack.send(());
    }
    assert!(ack_rx.try_recv().is_ok());

    // Disconnected channel hits Err(_) break immediately while still flushing first payload.
    let (tx2, rx2) = mpsc::channel::<AuditWriterCmd>();
    drop(tx2);
    let waiters2 = drain_and_write_audit_batch(&rx2, base.clone(), "{\"seq\":3}\n".to_string());
    assert!(waiters2.is_empty());

    let audit_file = join_rel(&base, GATE_AUDIT_FILE);
    let persisted = std::fs::read_to_string(&audit_file).expect("read audit log");
    assert!(persisted.contains("\"seq\":1"), "{persisted}");
    assert!(persisted.contains("\"seq\":2"), "{persisted}");
    assert!(persisted.contains("\"seq\":3"), "{persisted}");

    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn w3c8_flush_audit_writer_and_append_audit_batch_with_auto_flush() {
    let base = std::env::temp_dir().join(format!(
        "nb-gate-policy-w3c8-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&base).expect("mkdir base");

    let make_rec = |op: &str, target: &str, decision: Decision| GateAuditRecord {
        ts: now_ms(),
        op: op.to_string(),
        target: target.to_string(),
        class: RebuildClass::DerivedRebuildable,
        hit_criteria: Vec::new(),
        decision,
        actor: GateActor::Agent,
    };

    // Empty slice and missing root are safe no-ops.
    append_audit_batch_with_auto_flush(Some(&base), &[], true);
    append_audit_batch_with_auto_flush(
        None,
        &[make_rec("readFile", "note.md", Decision::Allowed)],
        true,
    );

    // Async auto-flush = true persists immediately.
    append_audit_batch_with_auto_flush(
        Some(&base),
        &[make_rec("readFile", "auto-flush.md", Decision::Allowed)],
        true,
    );
    // Async auto-flush = false persists once flush_audit_writer completes.
    append_audit_batch_with_auto_flush(
        Some(&base),
        &[make_rec("readFile", "manual-flush.md", Decision::Allowed)],
        false,
    );
    flush_audit_writer();

    // Destructive Allowed (rollbackDeleteFile) and Denied bypass async writer and write synchronously.
    append_audit_batch_with_auto_flush(
        Some(&base),
        &[
            make_rec("rollbackDeleteFile", "rollback.md", Decision::Allowed),
            make_rec("writeFile", "denied.md", Decision::Denied),
        ],
        false,
    );

    let audit_file = join_rel(&base, GATE_AUDIT_FILE);
    let persisted = std::fs::read_to_string(&audit_file).expect("read audit log");
    assert!(persisted.contains("auto-flush.md"), "{persisted}");
    assert!(persisted.contains("manual-flush.md"), "{persisted}");
    assert!(persisted.contains("rollback.md"), "{persisted}");
    assert!(persisted.contains("denied.md"), "{persisted}");

    let _ = std::fs::remove_dir_all(&base);
}
