// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use std::path::PathBuf;

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-sydec-w3c5-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&path).expect("create temp dir");
        Self(path)
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn sample_entry(manifest_id: &str, direction: &str) -> SyncJournalEntry {
    SyncJournalEntry {
        manifest_id: manifest_id.to_string(),
        revision: 1,
        device_id: "dev1".to_string(),
        direction: direction.to_string(),
        ts: "20261221T000000Z".to_string(),
        content_hash: "h1".to_string(),
        base_rev: None,
        base_content_hash: None,
    }
}

fn sample_item(path: &str) -> SyncItemRecord {
    SyncItemRecord {
        batch_id: batch_id_of("m1", "20261221T000000Z", "conflict"),
        manifest_id: "m1".to_string(),
        revision: 1,
        direction: "conflict".to_string(),
        ts: "20261221T000000Z".to_string(),
        device_id: "dev1".to_string(),
        path: path.to_string(),
        status: "keep_both".to_string(),
        duration_ms: 1,
        error: None,
        decision: None,
        actor: None,
        decided_at: None,
    }
}

#[test]
fn w3c5_decision_errors_corrupt_journals_and_transport_health_skip() {
    let tmp = TempDirGuard::new("matrix");

    // 1) decide_pull same revision, different hash, invalid device_id (L88)
    let local = RevisionState {
        revision: 1,
        content_hash: "aaa".to_string(),
    };
    let remote = RevisionState {
        revision: 1,
        content_hash: "bbb".to_string(),
    };
    assert!(decide_pull(&local, &remote, "!!!", "20261221T000000Z").is_err());

    // 2) append_journal & append_item_journal when .novel is a regular file (L150, L589)
    let file_proj = tmp.0.join("novel-file");
    fs::create_dir_all(&file_proj).unwrap();
    fs::write(file_proj.join(".novel"), b"not-a-dir").unwrap();
    assert!(append_journal(&file_proj, &sample_entry("m1", "push")).is_err());
    assert!(append_item_journal(&file_proj, &sample_item("ch1.md")).is_err());

    // 3) try_base_state_before & batches_impl on corrupt journal (L241, L847)
    let bad_j = tmp.0.join("bad-journal");
    fs::create_dir_all(bad_j.join(".novel")).unwrap();
    fs::write(bad_j.join(SYNC_JOURNAL_FILE), "{bad json").unwrap();
    assert!(try_base_state_before(&bad_j, "m1", 2).is_err());
    assert!(batches_impl(&bad_j, 10).is_err());

    // 4) batches_impl on corrupt item journal (L848)
    let bad_ij = tmp.0.join("bad-item-journal");
    fs::create_dir_all(bad_ij.join(".novel")).unwrap();
    fs::write(bad_ij.join(SYNC_ITEM_JOURNAL_FILE), "{bad item").unwrap();
    assert!(batches_impl(&bad_ij, 10).is_err());

    // 5) batches_impl skips TRANSPORT_HEALTH_MANIFEST entries (L855)
    let ok_proj = tmp.0.join("health-skip");
    append_journal(
        &ok_proj,
        &sample_entry(TRANSPORT_HEALTH_MANIFEST, "retryable"),
    )
    .unwrap();
    let batches = batches_impl(&ok_proj, 10).unwrap();
    assert!(batches.is_empty());

    // 6) merge_diff_items upgrades existing item status when pickable (L824)
    let mut items = vec![SyncBatchItem {
        path: "QM/ch01.md".to_string(),
        direction: "pull".to_string(),
        status: DIFF_NO_BASE.to_string(),
        duration_ms: 0,
        error: None,
        decision: None,
        actor: None,
        decided_at: None,
        pickable: false,
        base_available: false,
        choices: vec![PICK_KEEP_BOTH.to_string()],
        default_decision: PICK_KEEP_BOTH.to_string(),
    }];
    let diff = vec![SyncDiffItem {
        path: "QM/ch01.md".to_string(),
        status: DIFF_BOTH_CHANGED.to_string(),
        pickable: true,
        base_available: true,
        choices: vec![
            PICK_KEEP_BOTH.to_string(),
            "mine".to_string(),
            "theirs".to_string(),
        ],
        default_decision: PICK_KEEP_BOTH.to_string(),
        base_hash: Some("b".to_string()),
        mine_hash: Some("m".to_string()),
        theirs_hash: Some("t".to_string()),
        base_bytes: Some(1),
        mine_bytes: Some(1),
        theirs_bytes: Some(1),
    }];
    merge_diff_items(&mut items, diff);
    assert_eq!(items[0].status, DIFF_BOTH_CHANGED);
    assert!(items[0].pickable);
}

#[cfg(unix)]
mod unix_tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    struct ModeRestoreGuard(Vec<(PathBuf, u32)>);

    impl ModeRestoreGuard {
        fn new() -> Self {
            Self(Vec::new())
        }

        fn set_mode(&mut self, path: &Path, mode: u32) -> std::io::Result<()> {
            let orig = fs::symlink_metadata(path)?.permissions().mode();
            fs::set_permissions(path, fs::Permissions::from_mode(mode))?;
            self.0.push((path.to_path_buf(), orig));
            Ok(())
        }
    }

    impl Drop for ModeRestoreGuard {
        fn drop(&mut self) {
            for (path, mode) in self.0.iter().rev() {
                let _ = fs::set_permissions(path, fs::Permissions::from_mode(*mode));
            }
        }
    }

    #[test]
    fn w3c5_unix_diff_trees_and_batches_surface_unreadable_dirs_and_files() {
        let tmp = TempDirGuard::new("unix-diff");
        let base_dir = tmp.0.join("base");
        let mine_dir = tmp.0.join("mine");
        let theirs_dir = tmp.0.join("theirs");
        fs::create_dir_all(base_dir.join("locked-sub")).unwrap();
        fs::create_dir_all(&mine_dir).unwrap();
        fs::create_dir_all(&theirs_dir).unwrap();

        let mut modes = ModeRestoreGuard::new();
        modes.set_mode(&base_dir.join("locked-sub"), 0o000).unwrap();
        if fs::read_dir(base_dir.join("locked-sub")).is_ok() {
            return;
        }
        // Unreadable subdir triggers L425 & L479
        assert!(diff_trees(true, Some(&base_dir), Some(&mine_dir), Some(&theirs_dir)).is_err());
        drop(modes);

        // Unreadable files in base / mine / theirs trigger L484 / L485 / L486
        let f_proj = tmp.0.join("files");
        let b2 = f_proj.join("base");
        let m2 = f_proj.join("mine");
        let t2 = f_proj.join("theirs");
        fs::create_dir_all(&b2).unwrap();
        fs::create_dir_all(&m2).unwrap();
        fs::create_dir_all(&t2).unwrap();
        fs::write(b2.join("a.md"), b"base").unwrap();
        fs::write(m2.join("a.md"), b"mine").unwrap();
        fs::write(t2.join("a.md"), b"theirs").unwrap();

        let mut fm = ModeRestoreGuard::new();
        fm.set_mode(&b2.join("a.md"), 0o000).unwrap();
        if fs::read(b2.join("a.md")).is_ok() {
            return;
        }
        assert!(diff_trees(true, Some(&b2), Some(&m2), Some(&t2)).is_err());
        drop(fm);

        let mut fm2 = ModeRestoreGuard::new();
        fm2.set_mode(&m2.join("a.md"), 0o000).unwrap();
        assert!(diff_trees(true, Some(&b2), Some(&m2), Some(&t2)).is_err());
        drop(fm2);

        let mut fm3 = ModeRestoreGuard::new();
        fm3.set_mode(&t2.join("a.md"), 0o000).unwrap();
        assert!(diff_trees(true, Some(&b2), Some(&m2), Some(&t2)).is_err());
        drop(fm3);

        // batches_impl surfaces diff_trees error on conflict batch (L882)
        let bp = tmp.0.join("batch-err");
        let snap_mine = bp.join(".novel/snapshots/remote-m1-rev-1/sub");
        fs::create_dir_all(&snap_mine).unwrap();
        append_journal(&bp, &sample_entry("m1", "conflict")).unwrap();
        let mut bm = ModeRestoreGuard::new();
        bm.set_mode(&snap_mine, 0o000).unwrap();
        if fs::read_dir(&snap_mine).is_ok() {
            return;
        }
        assert!(batches_impl(&bp, 10).is_err());
    }
}
