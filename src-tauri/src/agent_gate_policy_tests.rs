// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

#[cfg(windows)]
#[test]
fn windows_directory_junction_is_rejected_while_normal_entries_pass() {
    struct JunctionCleanup {
        junction: PathBuf,
        base: PathBuf,
    }
    impl Drop for JunctionCleanup {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir(&self.junction);
            let _ = std::fs::remove_dir_all(&self.base);
        }
    }

    let base =
        std::env::temp_dir().join(format!("niko-agent-gate-junction-{}", uuid::Uuid::new_v4()));
    let root = base.join("project");
    let real_dir = root.join("real_dir");
    let real_file = real_dir.join("note.md");
    let outside_dir = base.join("outside");
    let outside_file = outside_dir.join("secret.txt");
    let junction_dir = root.join("linked_dir");

    std::fs::create_dir_all(&real_dir).unwrap();
    std::fs::write(&real_file, "ok").unwrap();
    std::fs::create_dir_all(&outside_dir).unwrap();
    std::fs::write(&outside_file, "secret").unwrap();

    let _cleanup = JunctionCleanup {
        junction: junction_dir.clone(),
        base: base.clone(),
    };

    let status = std::process::Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(&junction_dir)
        .arg(&outside_dir)
        .status()
        .expect("spawn cmd mklink /J");
    assert!(status.success(), "mklink /J failed with status: {status}");

    let meta = std::fs::symlink_metadata(&junction_dir).expect("junction symlink_metadata");
    assert!(
        meta.file_type().is_symlink(),
        "Rust stdlib FileType::is_symlink() must report true for Windows directory junctions"
    );
    assert!(is_symlink_or_reparse_point(&junction_dir));
    assert!(!is_symlink_or_reparse_point(&root));
    assert!(!is_symlink_or_reparse_point(&real_dir));
    assert!(!is_symlink_or_reparse_point(&real_file));

    assert!(
        assert_no_symlink_in_ancestors(&root, &junction_dir).is_err(),
        "junction target itself must be rejected"
    );
    assert!(
        assert_no_symlink_in_ancestors(&root, &junction_dir.join("secret.txt")).is_err(),
        "file beneath a junction ancestor must be rejected"
    );
    assert!(
        assert_no_symlink_in_ancestors(&junction_dir, &junction_dir.join("secret.txt")).is_err(),
        "junction root itself must be rejected"
    );
    assert!(
        assert_no_symlink_in_ancestors(&root, &real_file).is_ok(),
        "normal file inside normal dir must be allowed"
    );
    assert!(
        assert_no_symlink_in_ancestors(&root, &real_dir.join("future.md")).is_ok(),
        "non-existent child under normal dir must be allowed"
    );
}

#[cfg(windows)]
#[test]
fn scoped_symlink_check_enforces_project_root_temp_dir_and_standalone_ancestors() {
    struct ScopedCleanup {
        junctions: Vec<PathBuf>,
        base: PathBuf,
    }
    impl Drop for ScopedCleanup {
        fn drop(&mut self) {
            for j in &self.junctions {
                let _ = std::fs::remove_dir(j);
            }
            let _ = std::fs::remove_dir_all(&self.base);
        }
    }

    let base = std::env::temp_dir().join(format!("niko-scoped-symlink-{}", uuid::Uuid::new_v4()));
    let project = base.join("project");
    let real_sub = project.join("chapters");
    let real_file = real_sub.join("ch1.md");
    let outside = base.join("outside");
    let outside_sub = outside.join("nested");
    let project_link = project.join("linked_out");
    let link_root = base.join("junction_root");
    let outer_link = base.join("outer_junction");
    let temp_normal = base.join("temp_normal").join("doc.md");

    std::fs::create_dir_all(&real_sub).unwrap();
    std::fs::write(&real_file, "ok").unwrap();
    std::fs::create_dir_all(&outside_sub).unwrap();
    std::fs::write(outside_sub.join("secret.md"), "secret").unwrap();
    std::fs::create_dir_all(temp_normal.parent().unwrap()).unwrap();
    std::fs::write(&temp_normal, "temp ok").unwrap();

    let _cleanup = ScopedCleanup {
        junctions: vec![project_link.clone(), link_root.clone(), outer_link.clone()],
        base: base.clone(),
    };

    for (link, target) in [
        (&project_link, &outside),
        (&link_root, &project),
        (&outer_link, &outside),
    ] {
        let status = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(link)
            .arg(target)
            .status()
            .expect("spawn mklink /J");
        assert!(status.success(), "mklink /J failed for {}", link.display());
    }

    assert!(assert_no_symlink_or_reparse_in_scope(&real_file, Some(&project)).is_ok());
    assert!(
        assert_no_symlink_or_reparse_in_scope(
            &project_link.join("nested").join("secret.md"),
            Some(&project),
        )
        .is_err(),
        "junction inside active project must be rejected"
    );
    assert!(
        assert_no_symlink_or_reparse_in_scope(
            &link_root.join("chapters").join("ch1.md"),
            Some(&link_root),
        )
        .is_err(),
        "symlinked project root must be rejected"
    );

    for suffix in ["/", "\\", "/.", "\\."] {
        let link_root_suffixed = PathBuf::from(format!("{}{suffix}", link_root.display()));
        let project_link_suffixed = PathBuf::from(format!("{}{suffix}", project_link.display()));
        assert!(
            is_symlink_or_reparse_point(&link_root_suffixed),
            "trailing suffix '{suffix}' must not bypass is_symlink_or_reparse_point"
        );
        assert!(
            assert_no_symlink_in_ancestors(
                &link_root_suffixed,
                &link_root_suffixed.join("chapters")
            )
            .is_err(),
            "trailing suffix '{suffix}' must not bypass assert_no_symlink_in_ancestors root check"
        );
        assert!(
            assert_no_symlink_or_reparse_in_scope(
                &link_root_suffixed.join("chapters").join("ch1.md"),
                Some(&link_root_suffixed),
            )
            .is_err(),
            "trailing suffix '{suffix}' must not bypass active project root junction check"
        );
        assert!(
            assert_no_symlink_or_reparse_in_scope(&project_link_suffixed, Some(&project)).is_err(),
            "trailing suffix '{suffix}' must not bypass project child junction check"
        );
    }

    assert!(assert_no_symlink_or_reparse_in_scope(&temp_normal, Some(&project)).is_ok());
    assert!(
        assert_no_symlink_or_reparse_in_scope(
            &outer_link.join("nested").join("secret.md"),
            Some(&project),
        )
        .is_err(),
        "junction under temp_dir outside project must be rejected"
    );

    assert!(assert_no_symlink_chain(&outer_link.join("nested").join("secret.md")).is_err());
    assert!(assert_no_symlink_chain(&real_file).is_ok());

    assert!(
        assert_no_symlink_or_reparse_in_scope(&project.join("..").join("x"), Some(&project))
            .is_err()
    );
    assert!(assert_no_symlink_or_reparse_in_scope(Path::new(""), None).is_err());
}

#[test]
fn def_w2_009_check_symlink_or_reparse_point_fails_closed() {
    let base = std::env::temp_dir().join(format!("niko-def-w2-009-agp-{}", uuid::Uuid::new_v4()));
    let real_file = base.join("real.txt");
    let missing = base.join("does-not-exist.txt");
    std::fs::create_dir_all(&base).unwrap();
    std::fs::write(&real_file, "ok").unwrap();

    assert!(!check_symlink_or_reparse_point(&real_file).unwrap());
    assert!(!check_symlink_or_reparse_point(&missing).unwrap());
    assert!(
        check_symlink_or_reparse_point(Path::new("bad\0path")).is_err(),
        "non-NotFound OS error must fail closed"
    );

    #[cfg(windows)]
    {
        let target_dir = base.join("target");
        let junction = base.join("junc");
        std::fs::create_dir_all(&target_dir).unwrap();
        let status = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&junction)
            .arg(&target_dir)
            .status()
            .expect("spawn mklink /J");
        assert!(status.success());
        assert!(check_symlink_or_reparse_point(&junction).unwrap());
        let _ = std::fs::remove_dir(&junction);
    }

    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn destructive_allowed_audit_writes_synchronously_without_flush() {
    let make_rec = |op: &str, decision: Decision| GateAuditRecord {
        ts: now_ms(),
        op: op.to_string(),
        target: ".novel/cache/tmp.md".to_string(),
        class: RebuildClass::DerivedRebuildable,
        hit_criteria: vec![],
        decision,
        actor: GateActor::Agent,
    };

    let non_destructive = make_rec("writeFile", Decision::Allowed);
    let destructive_delete = make_rec("deleteFile", Decision::Allowed);
    let rollback_delete = make_rec("rollbackDeleteFile", Decision::Allowed);
    let denied = make_rec("writeFile", Decision::Denied);

    assert!(should_use_async_audit_writer(std::slice::from_ref(
        &non_destructive
    )));
    assert!(!should_use_async_audit_writer(std::slice::from_ref(
        &destructive_delete
    )));
    assert!(!should_use_async_audit_writer(std::slice::from_ref(
        &rollback_delete
    )));
    assert!(!should_use_async_audit_writer(&[
        non_destructive.clone(),
        destructive_delete.clone(),
    ]));
    assert!(!should_use_async_audit_writer(std::slice::from_ref(
        &denied
    )));

    let base =
        std::env::temp_dir().join(format!("niko-rev021-sync-audit-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&base).unwrap();

    append_audit_batch_with_auto_flush(Some(&base), &[destructive_delete, rollback_delete], false);

    let audit_path = join_rel(&base, GATE_AUDIT_FILE);
    let raw = std::fs::read_to_string(&audit_path)
        .expect("destructive Allowed records must be written synchronously without flush");
    let lines: Vec<&str> = raw.lines().collect();
    assert_eq!(lines.len(), 2);
    assert!(lines[0].contains("\"op\":\"deleteFile\""));
    assert!(lines[1].contains("\"op\":\"rollbackDeleteFile\""));

    let file_as_root = base.join("not_a_dir");
    std::fs::write(&file_as_root, "blocker").unwrap();
    write_audit_payload_sync(&file_as_root, "{\"test\":true}\n");

    let _ = std::fs::remove_dir_all(&base);
}

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let p = std::env::temp_dir().join(format!(
            "niko-agp-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&p).unwrap();
        Self(p)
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
fn agp_path_traversal_cached_scope_and_segments_edge_branches() {
    assert_eq!(
        strip_trailing_entry_traversal(Path::new("")),
        PathBuf::from("")
    );
    let _ = is_os_canonical_system_symlink(Path::new("/tmp"));

    let tmp = TempDirGuard::new("traversal");
    let file = tmp.path().join("blocker.txt");
    std::fs::write(&file, "x").unwrap();

    // assert_no_symlink_chain: CurDir, ParentDir, prev_was_non_dir NotADirectory, NUL
    assert!(assert_no_symlink_chain(Path::new("./a/b")).is_ok());
    assert!(assert_no_symlink_chain(Path::new("a/../b")).is_err());
    assert!(assert_no_symlink_chain(&file.join("child")).is_ok());
    assert!(assert_no_symlink_chain(Path::new("bad\0seg")).is_err());

    // assert_no_symlink_in_ancestors: root NUL, CurDir, non-dir child, target NUL
    assert!(assert_no_symlink_in_ancestors(Path::new("bad\0root"), Path::new("x")).is_err());
    assert!(assert_no_symlink_in_ancestors(tmp.path(), Path::new("./blocker.txt/child")).is_ok());
    assert!(assert_no_symlink_in_ancestors(tmp.path(), Path::new("bad\0target")).is_err());

    // assert_no_symlink_or_reparse_in_scope_cached: empty, ParentDir, unresolved cache, fallback
    assert!(assert_no_symlink_or_reparse_in_scope_cached(Path::new(""), None).is_err());
    assert!(assert_no_symlink_or_reparse_in_scope_cached(Path::new("a/../b"), None).is_err());
    let missing = tmp.path().join("no-such-root");
    let unresolved = build_active_root_cache(&missing);
    assert!(!unresolved.canon_resolved);
    assert!(
        assert_no_symlink_or_reparse_in_scope_cached(&missing.join("x.md"), Some(&unresolved))
            .is_ok()
    );
    let mut manual_unresolved = build_active_root_cache(tmp.path());
    manual_unresolved.canon_resolved = false;
    assert!(assert_no_symlink_or_reparse_in_scope_cached(&file, Some(&manual_unresolved)).is_ok());

    // normalized_lower_segments: drive+rest, trailing-space ".. ", dot-only "..."
    let (raw1, _) = normalized_lower_segments("C:foo/bar");
    assert_eq!(raw1, vec!["c:", "foo", "bar"]);
    let (raw2, folded2) = normalized_lower_segments("a/.. /.../b");
    assert!(raw2.contains(&"..".to_string()));
    assert_eq!(folded2, vec!["b"]);
}

#[cfg(unix)]
#[test]
fn agp_unix_symlink_root_and_canon_fallback_branches() {
    use std::os::unix::fs::symlink;
    let tmp = TempDirGuard::new("unix-sym");
    let real = tmp.path().join("real");
    let link = tmp.path().join("link");
    std::fs::create_dir_all(&real).unwrap();
    symlink(&real, &link).unwrap();

    let file = real.join("a.txt");
    std::fs::write(&file, "hi").unwrap();
    assert!(strip_path_under_root(&link, &file).is_some());

    let cached = build_active_root_cache(&link);
    assert!(
        assert_no_symlink_or_reparse_in_scope_cached(&link.join("a.txt"), Some(&cached)).is_err()
    );
    let mut unres_link = ActiveRootCache {
        raw: Arc::new(link.clone()),
        stripped_canon: Arc::new(link.clone()),
        canon_resolved: false,
    };
    unres_link.stripped_canon = Arc::new(tmp.path().join("unrelated"));
    assert!(assert_no_symlink_or_reparse_in_scope_cached(&file, Some(&unres_link)).is_err());

    assert!(assert_no_symlink_or_reparse_in_scope(&link.join("a.txt"), Some(&link)).is_err());
}

#[test]
fn agp_audit_writer_batch_drain_and_effective_decision_arms() {
    let tmp = TempDirGuard::new("audit-drain");
    write_audit_payload_sync(tmp.path(), "");

    append_audit_batch_with_auto_flush(None, &[], false);
    let rec = GateAuditRecord {
        ts: now_ms(),
        op: "writeFile".to_string(),
        target: ".novel/cache/a.md".to_string(),
        class: RebuildClass::DerivedRebuildable,
        hit_criteria: vec![],
        decision: Decision::Allowed,
        actor: GateActor::Agent,
    };
    append_audit_batch_with_auto_flush(None, std::slice::from_ref(&rec), false);
    append_audit_batch_with_auto_flush(Some(tmp.path()), std::slice::from_ref(&rec), true);
    flush_audit_writer();

    // Direct drain_and_write_audit_batch with queued Append + Flush
    let (tx, rx) = mpsc::sync_channel::<AuditWriterCmd>(4);
    let (ack_tx, ack_rx) = mpsc::sync_channel::<()>(1);
    tx.send(AuditWriterCmd::Append {
        root: tmp.path().to_path_buf(),
        payload: "{\"b\":2}\n".to_string(),
    })
    .unwrap();
    tx.send(AuditWriterCmd::Flush(ack_tx)).unwrap();
    let waiters = drain_and_write_audit_batch(&rx, tmp.path().to_path_buf(), "{\"a\":1}\n".into());
    assert_eq!(waiters.len(), 1);
    for w in waiters {
        let _ = w.send(());
    }
    ack_rx.recv().unwrap();

    // effective_decision protected truth surface arms
    assert_eq!(
        effective_decision(
            "deleteFile",
            ".novel/status.json",
            RebuildClass::Irreversible,
            GateActor::User
        )
        .0,
        Decision::Denied
    );
    assert_eq!(
        effective_decision(
            "writeFile",
            ".novel/status.json",
            RebuildClass::Irreversible,
            GateActor::User
        )
        .0,
        Decision::Allowed
    );
    assert_eq!(
        effective_decision(
            "writeFile",
            ".novel/status.json",
            RebuildClass::Irreversible,
            GateActor::Agent
        )
        .0,
        Decision::RequireConfirm
    );
}

#[test]
fn w3c_agent_gate_policy_strip_join_and_audit_open_fail() {
    struct W3cDir(PathBuf);
    impl W3cDir {
        fn new(tag: &str) -> Self {
            let p = std::env::temp_dir().join(format!(
                "nb-w3c-agp-{tag}-{}-{}",
                std::process::id(),
                uuid::Uuid::new_v4().simple()
            ));
            std::fs::create_dir_all(&p).unwrap();
            Self(p)
        }
    }
    impl Drop for W3cDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    let tmp = W3cDir::new("audit");
    let root = &tmp.0;

    // strip_path_under_root when root does not exist (canonicalize fallback returns None)
    let missing_root = root.join("nonexistent-root");
    assert!(strip_path_under_root(&missing_root, &root.join("other/file.md")).is_none());

    // join_rel skips empty segments
    let joined = join_rel(root, "a//b/");
    assert_eq!(joined, root.join("a").join("b"));

    // write_audit_payload_sync handles empty payload & open failure (directory at audit file path)
    write_audit_payload_sync(root, "");
    let audit_file = join_rel(root, GATE_AUDIT_FILE);
    std::fs::create_dir_all(&audit_file).unwrap();
    write_audit_payload_sync(root, "{\"event\":\"ignored\"}\n");
    assert!(audit_file.is_dir());

    // Cached root check rejects empty path and traversal
    let cache = build_active_root_cache(root);
    assert!(assert_no_symlink_or_reparse_in_scope_cached(Path::new(""), Some(&cache)).is_err());
    assert!(
        assert_no_symlink_or_reparse_in_scope_cached(&root.join("a/../b.md"), Some(&cache))
            .is_err()
    );
}

#[cfg(unix)]
#[test]
fn w3c_agent_gate_policy_unix_enotdir_and_cached_symlink_root() {
    use std::os::unix::fs::symlink;

    struct W3cDir(PathBuf);
    impl W3cDir {
        fn new(tag: &str) -> Self {
            let p = std::env::temp_dir().join(format!(
                "nb-w3c-agp-unix-{tag}-{}-{}",
                std::process::id(),
                uuid::Uuid::new_v4().simple()
            ));
            std::fs::create_dir_all(&p).unwrap();
            Self(p)
        }
    }
    impl Drop for W3cDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    let tmp = W3cDir::new("unix");
    let real_root = tmp.0.join("real-root");
    std::fs::create_dir_all(&real_root).unwrap();
    let regular = real_root.join("file.txt");
    std::fs::write(&regular, b"x").unwrap();

    // Unix ENOTDIR (NotADirectory) on file/child is treated as non-existent tail after a non-dir parent.
    let under_file = regular.join("child");
    assert!(assert_no_symlink_chain(&under_file).is_ok());
    assert!(assert_no_symlink_in_ancestors(&real_root, &under_file).is_ok());

    // Cached root with canon_resolved=false pointing to a symlink whose target matches canonical path
    let link_root = tmp.0.join("link-root");
    symlink(&real_root, &link_root).unwrap();
    let canon_real = std::fs::canonicalize(&real_root).unwrap();
    let stale_cache = ActiveRootCache {
        raw: Arc::new(link_root.clone()),
        stripped_canon: Arc::new(link_root.clone()),
        canon_resolved: false,
    };
    let err_canon = assert_no_symlink_or_reparse_in_scope_cached(
        &canon_real.join("child.md"),
        Some(&stale_cache),
    )
    .unwrap_err();
    assert!(
        err_canon
            .to_ascii_lowercase()
            .contains("symlink or reparse point rejected"),
        "{err_canon}"
    );

    let err_raw = assert_no_symlink_or_reparse_in_scope_cached(
        &link_root.join("child.md"),
        Some(&stale_cache),
    )
    .unwrap_err();
    assert!(
        err_raw
            .to_ascii_lowercase()
            .contains("symlink or reparse point rejected"),
        "{err_raw}"
    );
}

#[test]
fn issue_183_snapshot_history_and_staging_are_derived_while_primary_snapshots_stay_irreversible() {
    for derived in [
        ".novel/snapshots/history/chapter-001/2026-12-29T00-00-00.snapshot.json",
        ".novel/snapshots/history/old-1.json",
        ".novel/staging/snapshots/ch-1.json",
        r".NOVEL\SNAPSHOTS\HISTORY\001\a.snapshot.json",
    ] {
        assert_eq!(
            classify_rebuild_class(derived),
            RebuildClass::DerivedRebuildable,
            "维护路径应归类为 DerivedRebuildable：{derived}"
        );
    }

    for protected in [
        ".novel/snapshots/ch-1.json",
        ".novel/snapshots/001.snapshot.json",
        ".novel/snapshots/ch1/body.md",
        ".novel/snapshots/history",
        ".novel/snapshots/history/../ch-1.json",
        ".novel/snapshots/history/.novel/snapshots/ch-1.json",
        ".novel/snapshots/history/.novel/audit/gate-halt.json",
    ] {
        assert_eq!(
            classify_rebuild_class(protected),
            RebuildClass::Irreversible,
            "主快照/目录本体/穿越路径必须保持 Irreversible：{protected}"
        );
    }
}

#[test]
fn issue_183_legacy_wiki_is_protected_identically_to_qm() {
    for target in [
        "wiki/chapters/ch-1.md",
        "WIKI/entities/hero.md",
        "wiki",
        r"C:\proj\wiki\chapters\ch-1.md",
        "book/../wiki/chapters/ch-1.md",
    ] {
        assert!(
            is_protected_target(target),
            "legacy wiki 路径必须受保护：{target}"
        );
        assert_eq!(
            classify_rebuild_class(target),
            RebuildClass::Irreversible,
            "legacy wiki 路径必须为 Irreversible：{target}"
        );
        assert_eq!(
            effective_decision(
                "deleteFile",
                target,
                RebuildClass::Irreversible,
                GateActor::Agent
            )
            .0,
            Decision::Denied
        );
        assert_eq!(
            effective_decision(
                "writeFile",
                target,
                RebuildClass::Irreversible,
                GateActor::Agent
            )
            .0,
            Decision::RequireConfirm
        );
        assert_eq!(
            effective_decision(
                "writeFile",
                target,
                RebuildClass::Irreversible,
                GateActor::User
            )
            .0,
            Decision::Allowed
        );
    }

    for safe in [".llm-wiki/state.json", "book/my-wiki-notes.md"] {
        assert!(
            !is_protected_target(safe),
            "相似前缀非 wiki 路径不得误报受保护：{safe}"
        );
    }
}
