// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

struct TempTree {
    root: PathBuf,
    links: Vec<PathBuf>,
}

impl TempTree {
    fn new(tag: &str) -> Self {
        let root = std::env::temp_dir().join(format!(
            "nb-tm-w3c2-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(root.join(".novel/snapshots")).expect("mkdir");
        Self {
            root,
            links: Vec::new(),
        }
    }

    fn write(&self, rel: &str, body: &str) {
        let p = abs(&self.root, rel);
        if let Some(parent) = p.parent() {
            std::fs::create_dir_all(parent).expect("mkdir parent");
        }
        std::fs::write(p, body).expect("write");
    }

    #[cfg(unix)]
    fn register_link(&mut self, link: PathBuf) {
        self.links.push(link);
    }
}

impl Drop for TempTree {
    fn drop(&mut self) {
        for link in self.links.drain(..).rev() {
            let _ = std::fs::remove_file(&link);
        }
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

#[test]
fn w3c2_restore_challenge_eviction_and_replay_protection() {
    let _serial = crate::agent_gate::gate_test_serial();
    let t = TempTree::new("challenge");
    let canon = std::fs::canonicalize(&t.root).expect("canon");

    // Insert more than MAX_RESTORE_CHALLENGES entries to hit the eviction loop.
    let mut tokens = Vec::new();
    for i in 0..(MAX_RESTORE_CHALLENGES + 4) {
        tokens.push(issue_restore_challenge(&canon, &format!("snap-{i}")));
    }
    {
        let map = lock_recover(restore_challenges());
        assert!(map.len() <= MAX_RESTORE_CHALLENGES);
    }

    // Wrong root or snapshot_id is rejected; valid latest token is consumed once.
    let latest_idx = MAX_RESTORE_CHALLENGES + 3;
    let latest_tok = &tokens[latest_idx];
    let latest_id = format!("snap-{latest_idx}");
    assert!(!consume_restore_challenge(&canon, "wrong-id", latest_tok));
    assert!(!consume_restore_challenge(
        &canon.join("other"),
        &latest_id,
        latest_tok
    ));
    assert!(consume_restore_challenge(&canon, &latest_id, latest_tok));
    assert!(!consume_restore_challenge(&canon, &latest_id, latest_tok));
}

#[test]
fn w3c2_resolve_safe_snapshot_chain_preview_and_restore_errors() {
    let _serial = crate::agent_gate::gate_test_serial();
    let t = TempTree::new("ops");

    // `chapter_span_from_id` all arms.
    assert_eq!(chapter_span_from_id("alpha"), None);
    assert_eq!(chapter_span_from_id("ch-7"), Some("7".to_string()));
    assert_eq!(
        chapter_span_from_id("ch-1-10-extra-20"),
        Some("1-10".to_string())
    );

    // `resolve_safe_snapshot_dir` failure arms.
    assert!(resolve_safe_snapshot_dir(&t.root, "../escape").is_err());
    assert!(resolve_safe_snapshot_dir(&t.root.join("missing-root"), "s1").is_err());
    assert!(resolve_safe_snapshot_dir(&t.root, "missing-snap").is_err());
    t.write(".novel/snapshots/not-a-dir", "plain file");
    assert!(resolve_safe_snapshot_dir(&t.root, "not-a-dir").is_err());

    // `do_list_chain` skips non-dir files and measures nested files.
    t.write(".novel/snapshots/s1/status.json", r#"{"ch":1}"#);
    t.write(".novel/snapshots/s1/nested/meta.json", r#"{"ok":true}"#);
    let chain = do_list_chain(&t.root, 0, 0);
    assert_eq!(chain.total, 1);
    assert_eq!(chain.points[0].id, "s1");
    assert_eq!(chain.points[0].file_count, 2);

    // `do_preview_point`: unknown snapshot returns `confirm_token: None`.
    let unk = do_preview_point(&t.root, "unknown");
    assert!(unk.confirm_token.is_none());

    // Corrupt status.json, projection-status.json, and world state JSON all block confirm_token.
    t.write(".novel/snapshots/bad-status/status.json", "{bad");
    assert!(do_preview_point(&t.root, "bad-status")
        .confirm_token
        .is_none());
    t.write(".novel/snapshots/bad-proj/projection-status.json", "{bad");
    assert!(do_preview_point(&t.root, "bad-proj")
        .confirm_token
        .is_none());
    t.write(".novel/snapshots/bad-ws/characters.json", "{bad");
    t.write(".novel/characters.json", r#"{"hero":"a"}"#);
    assert!(do_preview_point(&t.root, "bad-ws").confirm_token.is_none());

    // `do_restore_atomic`: empty token, empty snapshot dir, corrupt snapshot.
    assert!(do_restore_atomic(&t.root, "s1", "   ").is_err());
    std::fs::create_dir_all(t.root.join(".novel/snapshots/empty-snap")).expect("mkdir empty");
    let empty_tok = do_preview_point(&t.root, "empty-snap")
        .confirm_token
        .expect("token");
    assert!(do_restore_atomic(&t.root, "empty-snap", &empty_tok).is_err());

    let canon = std::fs::canonicalize(&t.root).expect("canon");
    let corrupt_tok = issue_restore_challenge(&canon, "bad-status");
    let corrupt_err = do_restore_atomic(&t.root, "bad-status", &corrupt_tok)
        .expect_err("corrupt restore must fail");
    assert!(corrupt_err.contains("corrupt snapshot"));

    // Valid restore restoring both existing `status.json` and missing `characters.json`.
    t.write(".novel/status.json", r#"{"ch":99}"#);
    let _ = std::fs::remove_file(abs(&t.root, ".novel/characters.json"));
    t.write(".novel/snapshots/s1/characters.json", r#"{"hero":"ok"}"#);
    let valid_tok = do_preview_point(&t.root, "s1")
        .confirm_token
        .expect("valid token");
    let out = do_restore_atomic(&t.root, "s1", &valid_tok).expect("restore ok");
    assert_eq!(out.restored.len(), 2);
    assert!(abs(&t.root, ".novel/characters.json").is_file());
}

#[test]
fn w3c2_tracker_rollback_latest_canon_export_and_verify() {
    let _serial = crate::agent_gate::gate_test_serial();
    let t = TempTree::new("tracker");
    let canon = std::fs::canonicalize(&t.root).expect("canon");

    // `verify_after_restore` with no zip returns `verified: false`.
    let verify = tauri::async_runtime::block_on(verify_after_restore(&t.root));
    assert!(!verify.verified);
    assert!(verify.detail.contains("no canon export"));

    // `latest_canon_export` picks lexicographically latest `.zip`.
    t.write("backups/a.zip", "a");
    t.write("backups/sub/z.zip", "z");
    t.write("backups/ignore.txt", "t");
    let latest = latest_canon_export(&t.root).expect("latest zip");
    assert!(latest.ends_with("z.zip"));

    // `AtomicRestoreTracker::rollback` reports missing backup & removes created target.
    let created = canon.join(".novel/created.json");
    std::fs::write(&created, b"{}").expect("write created");
    let tracker = AtomicRestoreTracker {
        restored: Vec::new(),
        staged: vec![(
            canon.join(".novel/status.json"),
            canon.join(".novel/missing.bak"),
        )],
        created_targets: vec![created.clone()],
        created_tmps: Vec::new(),
    };
    let failures = tracker.rollback();
    assert_eq!(failures.len(), 1);
    assert!(failures[0].contains("backup missing"));
    assert!(!created.exists());

    #[cfg(unix)]
    {
        let mut t_unix = TempTree::new("unix-tm");
        let outside = t_unix.root.join("outside-target.json");
        std::fs::write(&outside, b"{}").expect("write outside");

        // Symlink restore target rejected by `AtomicRestoreTracker::apply_target`.
        let sym_target = t_unix.root.join(".novel/status.json");
        std::os::unix::fs::symlink(&outside, &sym_target).expect("symlink status");
        t_unix.register_link(sym_target.clone());
        t_unix.write(".novel/snapshots/s1/status.json", r#"{"ch":1}"#);
        let canon_u = std::fs::canonicalize(&t_unix.root).expect("canon");
        let mut tr = AtomicRestoreTracker::default();
        let seq = AtomicU64::new(0);
        let err = tr
            .apply_target(
                &canon_u,
                &canon_u.join(".novel/snapshots/s1/status.json"),
                &sym_target,
                std::process::id(),
                &seq,
            )
            .expect_err("symlink target rejected");
        assert!(err.contains("symlink or reparse point"));

        // Symlink snapshot entry skipped by `do_list_chain` and rejected by `resolve_safe_snapshot_dir`.
        let real_snap = t_unix.root.join("real-snap");
        std::fs::create_dir_all(&real_snap).expect("mkdir real-snap");
        let sym_snap = t_unix.root.join(".novel/snapshots/sym-snap");
        std::os::unix::fs::symlink(&real_snap, &sym_snap).expect("symlink snap");
        t_unix.register_link(sym_snap);
        assert!(resolve_safe_snapshot_dir(&t_unix.root, "sym-snap").is_err());
        let chain_u = do_list_chain(&t_unix.root, 0, 10);
        assert!(chain_u.points.iter().all(|p| p.id != "sym-snap"));

        // Symlink `backups/` dir returns `None` from `latest_canon_export`.
        let real_backups = t_unix.root.join("real-backups");
        std::fs::create_dir_all(&real_backups).expect("mkdir real-backups");
        std::fs::write(real_backups.join("x.zip"), b"z").expect("write zip");
        let sym_backups = t_unix.root.join("backups");
        std::os::unix::fs::symlink(&real_backups, &sym_backups).expect("symlink backups");
        t_unix.register_link(sym_backups);
        assert!(latest_canon_export(&t_unix.root).is_none());
    }
}
