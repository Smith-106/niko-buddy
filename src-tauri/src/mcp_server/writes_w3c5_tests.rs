// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "nb-writes-w3c5-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&dir).expect("mkdir");
        Self(dir)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn w3c5_finalize_snapshot_write_and_write_snapshot_pair_cleanup_paths() {
    let tmp = TempDirGuard::new("pair");
    let snap_dir = tmp.path().join("snaps");
    fs::create_dir_all(&snap_dir).expect("mkdir snaps");

    // finalize_snapshot_write: Ok(())
    let ok_path = snap_dir.join("ok.snap");
    assert!(finalize_snapshot_write(&ok_path, Ok(())).is_ok());

    // finalize_snapshot_write: Err with existing file -> removes partial file
    let partial = snap_dir.join("partial.snap");
    fs::write(&partial, b"half").expect("write partial");
    let err_removed = finalize_snapshot_write(&partial, Err(std::io::Error::other("io boom")))
        .expect_err("must return error");
    assert!(err_removed.contains("io boom"), "{err_removed}");
    assert!(!partial.exists());

    // finalize_snapshot_write: Err with missing file -> appends cleanup failure detail
    let missing = snap_dir.join("missing.snap");
    let err_cleanup = finalize_snapshot_write(&missing, Err(std::io::Error::other("sync boom")))
        .expect_err("must return error");
    assert!(err_cleanup.contains("sync boom"), "{err_cleanup}");
    assert!(
        err_cleanup.contains("清理未完成快照文件失败"),
        "{err_cleanup}"
    );

    // write_snapshot_pair: duplicate body path triggers write_new_snapshot_file Err
    let dup_id = "snap_1_dup";
    fs::write(body_path(&snap_dir, dup_id), b"exists").expect("write dup body");
    assert!(write_snapshot_pair(&snap_dir, dup_id, b"new", "{}", |_, _| Ok(())).is_err());

    // write_snapshot_pair: meta failure cleans up written body (Ok cleanup branch)
    let id_ok_clean = "snap_2_clean";
    let body_clean = body_path(&snap_dir, id_ok_clean);
    let err_meta = write_snapshot_pair(&snap_dir, id_ok_clean, b"data", "{}", |_, _| {
        Err("meta write failed".to_string())
    })
    .expect_err("meta fail must propagate");
    assert_eq!(err_meta, "meta write failed");
    assert!(!body_clean.exists());

    // write_snapshot_pair: meta failure when body already gone hits cleanup Err branch
    let id_fail_clean = "snap_3_failclean";
    let body_missing = body_path(&snap_dir, id_fail_clean);
    let body_for_rm = body_missing.clone();
    let err_meta_cleanup =
        write_snapshot_pair(&snap_dir, id_fail_clean, b"data", "{}", move |_, _| {
            let _ = fs::remove_file(&body_for_rm);
            Err("meta failed again".to_string())
        })
        .expect_err("meta fail must propagate with cleanup error");
    assert!(
        err_meta_cleanup.contains("meta failed again"),
        "{err_meta_cleanup}"
    );
    assert!(
        err_meta_cleanup.contains("清理未完成快照内容失败"),
        "{err_meta_cleanup}"
    );
}

#[test]
fn w3c5_read_snapshot_entry_from_meta_rejects_invalid_utf8() {
    let tmp = TempDirGuard::new("bad-utf8");
    let meta = tmp.path().join("snap_1_bad.meta.json");
    fs::write(&meta, [0xff, 0xfe, 0xfd]).expect("write invalid utf8");
    let err = read_snapshot_entry_from_meta("snap_1_bad", &meta)
        .expect_err("invalid utf8 meta must fail");
    assert!(err.contains("无法读取快照元数据"), "{err}");
}

#[cfg(unix)]
#[test]
fn w3c5_unix_symlink_guards_and_readonly_restore_failures() {
    use std::os::unix::fs::PermissionsExt;

    struct RestoreMode(PathBuf, u32);
    impl Drop for RestoreMode {
        fn drop(&mut self) {
            let _ = fs::set_permissions(&self.0, fs::Permissions::from_mode(self.1));
        }
    }

    let tmp = TempDirGuard::new("unix-w3c5");
    let root = canonical_project(tmp.path()).expect("canon");
    let chapters = root.join(KNOWLEDGE_DIR).join("chapters");
    fs::create_dir_all(&chapters).expect("mkdir chapters");
    let ch = chapters.join("ch01.md");
    fs::write(&ch, b"v1").expect("write ch");

    // Dangling symlink inside project triggers resolve_external_truth_target error
    let dangling = chapters.join("dangling.md");
    std::os::unix::fs::symlink(root.join("missing.md"), &dangling).expect("dangling link");
    assert!(resolve_external_truth_target(&root, &dangling).is_err());

    // Symlinked `.novel/snapshots` rejected by create/restore/list/prune
    let outside = tmp.path().join("outside-snaps");
    fs::create_dir_all(&outside).expect("mkdir outside");
    let novel = root.join(".novel");
    fs::create_dir_all(&novel).expect("mkdir .novel");
    let snap_dir = snapshots_dir(&root);
    std::os::unix::fs::symlink(&outside, &snap_dir).expect("symlink snap dir");
    let fake_hash = sha256_hex(b"v1");
    assert!(create_snapshot(&root, &ch).is_err());
    assert!(restore_snapshot(&root, "snap_1_abc", &ch, &fake_hash, &fake_hash).is_err());
    assert!(list_snapshots(&root).is_err());
    assert!(prune_snapshots(&root, now_ms()).is_err());
    fs::remove_file(&snap_dir).expect("rm snap symlink");

    // Symlinked meta rejected by restore_snapshot and prune_snapshots
    let snap_old = create_snapshot(&root, &ch).expect("snap old");
    let snap_new = create_snapshot(&root, &ch).expect("snap new");
    let now = now_ms();
    let old_meta = meta_path(&snap_dir, &snap_old.id);
    let real_meta = tmp.path().join("real.meta.json");
    let old_ts = now.saturating_sub((MAX_AGE_SECS + 60) * 1000);
    let meta_json = serde_json::json!({
        "id": snap_old.id,
        "target": ch.to_string_lossy(),
        "existed": true,
        "hash": snap_old.hash,
        "ts_ms": old_ts,
        "ts": chrono::Utc::now().to_rfc3339(),
    });
    fs::write(
        &real_meta,
        serde_json::to_string_pretty(&meta_json).unwrap(),
    )
    .expect("write meta");
    fs::remove_file(&old_meta).expect("rm old meta");
    std::os::unix::fs::symlink(&real_meta, &old_meta).expect("symlink meta");
    assert!(restore_snapshot(&root, &snap_old.id, &ch, &fake_hash, &fake_hash).is_err());
    assert!(prune_snapshots(&root, now).is_err());
    fs::remove_file(&old_meta).expect("rm meta symlink");
    fs::write(&old_meta, serde_json::to_string_pretty(&meta_json).unwrap()).expect("restore meta");

    // Read-only chapters dir blocks restore_snapshot for both existed=true and existed=false (non-root)
    let created = chapters.join("new.md");
    let snap_absent = create_snapshot(&root, &created).expect("snap absent");
    fs::write(&created, b"created").expect("write created");
    fs::write(&ch, b"v2").expect("write v2");

    let orig_mode = fs::metadata(&chapters).expect("meta").permissions().mode();
    let _restore_dir = RestoreMode(chapters.clone(), orig_mode);
    fs::set_permissions(&chapters, fs::Permissions::from_mode(0o555)).expect("chmod 555");
    let probe = chapters.join("ro-probe.tmp");
    if fs::write(&probe, b"p").is_err() {
        assert!(
            restore_snapshot(&root, &snap_new.id, &ch, &snap_new.hash, &sha256_hex(b"v2")).is_err()
        );
        assert!(restore_snapshot(
            &root,
            &snap_absent.id,
            &created,
            "absent",
            &sha256_hex(b"created")
        )
        .is_err());
    } else {
        let _ = fs::remove_file(&probe);
    }
}

#[cfg(unix)]
#[test]
fn w3c6_unix_writes_permission_and_age_sweep_non_utf8() {
    use std::ffi::OsString;
    use std::os::unix::ffi::OsStringExt;
    use std::os::unix::fs::PermissionsExt;

    struct RestoreMode(PathBuf, u32);
    impl Drop for RestoreMode {
        fn drop(&mut self) {
            let _ = fs::set_permissions(&self.0, fs::Permissions::from_mode(self.1));
        }
    }

    let tmp = TempDirGuard::new("w3c6-unix");
    let root = canonical_project(tmp.path()).expect("canon");
    let chapters = root.join(KNOWLEDGE_DIR).join("chapters");
    fs::create_dir_all(&chapters).expect("mkdir chapters");
    let ch = chapters.join("ch01.md");
    fs::write(&ch, b"v1").expect("write ch");

    // L673: non-UTF-8 entry inside `.novel/snapshots` skipped during prune age-sweep window.
    let snap = create_snapshot(&root, &ch).expect("snap");
    let now = now_ms();
    let _ = prune_snapshots(&root, now).expect("seed age sweep");
    let snap_dir = snapshots_dir(&root);
    let bad_name = OsString::from_vec(vec![0xff, 0xfe, b'.', b'x']);
    fs::write(snap_dir.join(bad_name), b"x").expect("write non-utf8");
    let pruned = prune_snapshots(&root, now + 1).expect("sweep window prune");
    assert!(pruned.is_empty());

    // L442: read-only `.novel/snapshots` blocks create_snapshot write_snapshot_pair (non-root).
    let snap_mode = fs::metadata(&snap_dir).expect("meta").permissions().mode();
    let ro_guard = RestoreMode(snap_dir.clone(), snap_mode);
    fs::set_permissions(&snap_dir, fs::Permissions::from_mode(0o555)).expect("chmod 555");
    let probe = snap_dir.join("w3c6-ro-probe.tmp");
    if fs::write(&probe, b"p").is_err() {
        assert!(create_snapshot(&root, &ch).is_err());
    } else {
        let _ = fs::remove_file(&probe);
    }
    drop(ro_guard);

    // L610: chmod 0o600 on `.novel/snapshots` blocks verify_direct_snapshot_child (non-root).
    let meta = meta_path(&snap_dir, &snap.id);
    let no_exec_snap = RestoreMode(snap_dir.clone(), snap_mode);
    fs::set_permissions(&snap_dir, fs::Permissions::from_mode(0o600)).expect("chmod 600");
    if fs::symlink_metadata(&meta).is_err() {
        assert!(verify_direct_snapshot_child(&meta).is_err());
    }
    drop(no_exec_snap);

    // L152, L174, L240: chmod 0o600 on `QM/chapters` blocks symlink_metadata (non-root).
    let ch_mode = fs::metadata(&chapters).expect("meta").permissions().mode();
    let _no_exec_ch = RestoreMode(chapters.clone(), ch_mode);
    fs::set_permissions(&chapters, fs::Permissions::from_mode(0o600)).expect("chmod 600");
    if fs::symlink_metadata(&ch).is_err() {
        assert!(resolve_existing_ancestor(&ch).is_err());
        assert!(require_regular_file_if_present(&ch).is_err());
        assert!(resolve_external_truth_target(&root, &ch).is_err());
    }
}

#[cfg(unix)]
#[test]
fn w3c7_unix_rebase_symlink_unreadable_and_prune_errors() {
    use std::os::unix::fs::PermissionsExt;

    struct RestoreMode(PathBuf, u32);
    impl Drop for RestoreMode {
        fn drop(&mut self) {
            let _ = fs::set_permissions(&self.0, fs::Permissions::from_mode(self.1));
        }
    }

    let tmp = TempDirGuard::new("w3c7-unix");
    let root = canonical_project(tmp.path()).expect("canon");
    let chapters = root.join(KNOWLEDGE_DIR).join("chapters");
    fs::create_dir_all(&chapters).expect("mkdir chapters");
    let ch = chapters.join("ch01.md");
    fs::write(&ch, b"v1").expect("write ch");

    // L193-197: sibling symlink alias to root preserves original path (refused by symlink guard).
    let alias_tmp = TempDirGuard::new("w3c7-alias");
    let alias_root = alias_tmp.path().join("root-link");
    std::os::unix::fs::symlink(&root, &alias_root).expect("symlink root");
    let aliased_candidate = alias_root
        .join(KNOWLEDGE_DIR)
        .join("chapters")
        .join("ch01.md");
    assert_eq!(
        rebase_onto_canonical_root(&root, &aliased_candidate),
        aliased_candidate
    );

    // L169: require_regular_file_if_present rejects a symlink directly.
    let link_file = chapters.join("ch01-link.md");
    std::os::unix::fs::symlink(&ch, &link_file).expect("symlink file");
    assert!(require_regular_file_if_present(&link_file).is_err());

    // L423: create_snapshot fails closed when target regular file is unreadable (non-root).
    let unreadable = chapters.join("unreadable.md");
    fs::write(&unreadable, b"secret").expect("write unreadable");
    let orig_file_mode = fs::metadata(&unreadable)
        .expect("meta")
        .permissions()
        .mode();
    let file_guard = RestoreMode(unreadable.clone(), orig_file_mode);
    fs::set_permissions(&unreadable, fs::Permissions::from_mode(0o000)).expect("chmod 000");
    if fs::read(&unreadable).is_err() {
        assert!(create_snapshot(&root, &unreadable).is_err());
    }
    drop(file_guard);

    // L757: prune_snapshots rejects symlinked body file on a non-latest old snapshot.
    let _s1 = create_snapshot(&root, &ch).expect("snap 1");
    let _s2 = create_snapshot(&root, &ch).expect("snap 2");
    let entries = list_snapshots(&root).expect("list snaps");
    assert!(entries.len() >= 2);
    let older_id = entries[1].id.clone();
    let snap_dir = snapshots_dir(&root);
    let older_body = body_path(&snap_dir, &older_id);
    let saved_body = tmp.path().join("saved-older.snap");
    fs::copy(&older_body, &saved_body).expect("copy older body");
    fs::remove_file(&older_body).expect("rm older body");
    std::os::unix::fs::symlink(&saved_body, &older_body).expect("symlink body");
    let future_now = now_ms().saturating_add((MAX_AGE_SECS + 60) * 1000);
    assert!(prune_snapshots(&root, future_now).is_err());
    fs::remove_file(&older_body).expect("rm body symlink");
    fs::copy(&saved_body, &older_body).expect("restore older body");

    // L762: prune_snapshots returns error when removing old snapshot inside read-only dir (non-root).
    let snap_mode = fs::metadata(&snap_dir).expect("meta").permissions().mode();
    let snap_guard = RestoreMode(snap_dir.clone(), snap_mode);
    fs::set_permissions(&snap_dir, fs::Permissions::from_mode(0o555)).expect("chmod 555");
    let probe = snap_dir.join("w3c7-prune-probe.tmp");
    if fs::write(&probe, b"p").is_err() {
        assert!(prune_snapshots(&root, future_now).is_err());
    } else {
        let _ = fs::remove_file(&probe);
    }
    drop(snap_guard);
}
