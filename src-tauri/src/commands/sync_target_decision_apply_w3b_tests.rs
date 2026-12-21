// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::commands::sync_target_decision::{
    append_journal, SyncJournalEntry, PICK_KEEP_BOTH, PICK_MINE, PICK_THEIRS,
};

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "nb-w3b-sync-apply-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&dir).expect("create temp dir");
        Self(dir)
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn w3b_path_guards_sanitize_token_and_conflict_dir_probe() {
    assert!(assert_safe_relative_path("").is_err());
    assert!(assert_safe_relative_path("/abs.md").is_err());
    assert!(assert_safe_relative_path("a\\b.md").is_err());
    assert!(assert_safe_relative_path("C:a.md").is_err());
    assert!(assert_safe_relative_path("a\nb.md").is_err());
    assert!(assert_safe_relative_path("a/../b.md").is_err());
    assert!(assert_safe_relative_path("dir/ok.md").is_ok());

    assert_eq!(sanitize_batch_token("!!!///"), "batch");
    assert_eq!(sanitize_batch_token("a-b_1/2"), "a-b_12");

    let root = TempDirGuard::new("probe");
    assert!(probe_optional_conflict_dir(&root.0.join("missing"))
        .unwrap()
        .is_none());
    let dir = root.0.join("cdir");
    fs::create_dir_all(&dir).unwrap();
    assert_eq!(probe_optional_conflict_dir(&dir).unwrap(), Some(dir));
    let file = root.0.join("cfile");
    fs::write(&file, b"x").unwrap();
    let err = probe_optional_conflict_dir(&file).expect_err("file is not dir");
    assert!(err.contains("non-directory"), "{err}");

    #[cfg(unix)]
    {
        let target = root.0.join("real-target");
        fs::create_dir_all(&target).unwrap();
        let link = root.0.join("link-dir");
        std::os::unix::fs::symlink(&target, &link).unwrap();
        let link_err = probe_optional_conflict_dir(&link).expect_err("symlink rejected");
        assert!(link_err.contains("symlink or reparse point"), "{link_err}");

        let not_dir_err =
            probe_optional_conflict_dir(&file.join("child")).expect_err("ENOTDIR propagated");
        assert!(
            not_dir_err.contains("inspect conflict directory"),
            "{not_dir_err}"
        );
    }
}

#[test]
fn w3b_apply_item_decisions_covers_validation_and_error_outcomes() {
    let root = TempDirGuard::new("errors");
    let req = |path: &str, decision: &str| SyncItemDecisionRequest {
        path: path.to_string(),
        decision: decision.to_string(),
    };

    // Empty actor and empty request list fail closed.
    let err_actor = apply_item_decisions_impl(
        &root.0,
        "demo",
        2,
        "conflict",
        "20261210120000",
        "dev-b",
        "   ",
        &[req("a.md", PICK_KEEP_BOTH)],
        "2026-12-10T12:00:01Z",
    )
    .expect_err("empty actor");
    assert!(err_actor.contains("explicit actor"), "{err_actor}");

    let err_empty = apply_item_decisions_impl(
        &root.0,
        "demo",
        2,
        "conflict",
        "20261210120000",
        "dev-b",
        "niko",
        &[],
        "2026-12-10T12:00:01Z",
    )
    .expect_err("empty requests");
    assert!(err_empty.contains("no per-item decisions"), "{err_empty}");

    // Bad journal propagates error instead of dropping base state.
    fs::create_dir_all(root.0.join(".novel")).unwrap();
    fs::write(root.0.join(".novel/sync-journal.jsonl"), b"{corrupt\n").unwrap();
    let err_journal = apply_item_decisions_impl(
        &root.0,
        "demo",
        2,
        "conflict",
        "20261210120000",
        "dev-b",
        "niko",
        &[req("a.md", PICK_KEEP_BOTH)],
        "2026-12-10T12:00:01Z",
    )
    .expect_err("corrupt journal");
    assert!(err_journal.contains("corrupt journal"), "{err_journal}");
    fs::remove_file(root.0.join(".novel/sync-journal.jsonl")).unwrap();

    // Bad device_id/ts maps theirs_root -> None without failing keep_both.
    let res = apply_item_decisions_impl(
        &root.0,
        "demo",
        2,
        "conflict",
        "bad/ts",
        "bad/dev",
        "niko",
        &[req("a.md", PICK_KEEP_BOTH)],
        "2026-12-10T12:00:01Z",
    )
    .expect("keep_both allowed even with invalid conflict_file_name");
    assert_eq!(res[0].status, ITEM_STATUS_KEEP_BOTH);

    // apply_single_item propagates Err(choice) directly.
    let err_choice = apply_single_item(
        &root.0,
        "b1",
        true,
        None,
        None,
        &req("a.md", PICK_MINE),
        Err("boom".to_string()),
    )
    .expect_err("decision error");
    assert_eq!(err_choice, "boom");
}

#[test]
fn w3b_apply_item_decisions_with_base_covers_mine_theirs_and_fs_failures() {
    let root = TempDirGuard::new("full");
    let manifest_id = "demo";
    let ts = "20261210120000";
    let device_id = "device-b";

    let base_dir = root.0.join(".novel/snapshots/remote-demo-rev-1");
    let mine_dir = root.0.join(".novel/snapshots/remote-demo-rev-2");
    let cname = conflict_file_name(device_id, ts).expect("conflict name");
    let theirs_dir = root.0.join(".novel").join(&cname);
    fs::create_dir_all(base_dir.join("ch")).unwrap();
    fs::create_dir_all(mine_dir.join("ch")).unwrap();
    fs::create_dir_all(theirs_dir.join("ch")).unwrap();
    fs::write(mine_dir.join("ch/a.md"), b"mine-a").unwrap();
    fs::write(theirs_dir.join("ch/b.md"), b"theirs-b").unwrap();
    fs::create_dir_all(mine_dir.join("ch/as-dir.md")).unwrap();

    // Missing parent dir collision & destination dir collision.
    fs::write(mine_dir.join("ch/parent-file.md"), b"p").unwrap();
    fs::write(mine_dir.join("ch/dest-dir.md"), b"d").unwrap();
    let batch_id = super::super::sync_target_decision::batch_id_of(manifest_id, ts, "conflict");
    let res_root = root
        .0
        .join(".novel/resolutions")
        .join(sanitize_batch_token(&batch_id));
    fs::create_dir_all(res_root.join("ch/dest-dir.md")).unwrap();
    fs::create_dir_all(res_root.join("blocked")).unwrap();
    fs::write(res_root.join("blocked/sub"), b"not-a-dir").unwrap();
    fs::create_dir_all(mine_dir.join("blocked/sub")).unwrap();
    fs::write(mine_dir.join("blocked/sub/x.md"), b"x").unwrap();

    append_journal(
        &root.0,
        &SyncJournalEntry {
            manifest_id: manifest_id.to_string(),
            revision: 2,
            device_id: device_id.to_string(),
            direction: "conflict".to_string(),
            ts: ts.to_string(),
            content_hash: "h2".to_string(),
            base_rev: Some(1),
            base_content_hash: Some("h1".to_string()),
        },
    )
    .expect("append journal");

    let reqs = vec![
        SyncItemDecisionRequest {
            path: "ch/a.md".to_string(),
            decision: PICK_MINE.to_string(),
        },
        SyncItemDecisionRequest {
            path: "ch/b.md".to_string(),
            decision: PICK_THEIRS.to_string(),
        },
        SyncItemDecisionRequest {
            path: "ch/missing.md".to_string(),
            decision: PICK_MINE.to_string(),
        },
        SyncItemDecisionRequest {
            path: "ch/as-dir.md".to_string(),
            decision: PICK_MINE.to_string(),
        },
        SyncItemDecisionRequest {
            path: "blocked/sub/x.md".to_string(),
            decision: PICK_MINE.to_string(),
        },
        SyncItemDecisionRequest {
            path: "ch/dest-dir.md".to_string(),
            decision: PICK_MINE.to_string(),
        },
    ];
    let out = apply_item_decisions_impl(
        &root.0,
        manifest_id,
        2,
        "conflict",
        ts,
        device_id,
        "niko",
        &reqs,
        "2026-12-10T12:00:05Z",
    )
    .expect("apply batch");
    assert_eq!(out[0].status, ITEM_STATUS_APPLIED);
    assert_eq!(out[1].status, ITEM_STATUS_APPLIED);
    assert_eq!(out[2].status, ITEM_STATUS_ERROR);
    assert_eq!(out[3].status, ITEM_STATUS_ERROR);
    assert!(out[3]
        .error
        .as_deref()
        .unwrap_or("")
        .contains("not a regular file"));
    assert_eq!(out[4].status, ITEM_STATUS_ERROR);
    assert_eq!(out[5].status, ITEM_STATUS_ERROR);

    // Missing mine / theirs roots return exact unavailable errors.
    let err_no_mine = apply_single_item(
        &root.0,
        "b1",
        true,
        None,
        Some(&theirs_dir),
        &reqs[0],
        Ok(PickChoice::PickMine),
    )
    .expect_err("mine missing");
    assert!(err_no_mine.contains("local (mine) side"), "{err_no_mine}");

    let err_no_theirs = apply_single_item(
        &root.0,
        "b1",
        true,
        Some(&mine_dir),
        None,
        &reqs[1],
        Ok(PickChoice::PickTheirs),
    )
    .expect_err("theirs missing");
    assert!(
        err_no_theirs.contains("remote (theirs) side"),
        "{err_no_theirs}"
    );
}

#[test]
fn w3c7_apply_item_decisions_fails_when_item_journal_is_dir() {
    let root = TempDirGuard::new("w3c7-jdir");
    fs::create_dir_all(root.0.join(".novel/sync-item-journal.jsonl")).unwrap();
    let req = SyncItemDecisionRequest {
        path: "a.md".to_string(),
        decision: PICK_KEEP_BOTH.to_string(),
    };
    let err = match apply_item_decisions_impl(
        &root.0,
        "demo",
        1,
        "conflict",
        "20261221120000",
        "dev-b",
        "niko",
        &[req],
        "2026-12-21T12:00:01Z",
    ) {
        Ok(_) => panic!("directory item journal must fail"),
        Err(e) => e,
    };
    assert!(!err.is_empty());
}

#[cfg(unix)]
#[test]
fn w3c7_unix_apply_single_item_symlink_and_unreadable_source() {
    use std::os::unix::fs::{symlink, PermissionsExt};

    struct ModeGuard(Vec<(PathBuf, u32)>);
    impl Drop for ModeGuard {
        fn drop(&mut self) {
            for (p, m) in self.0.iter().rev() {
                let _ = fs::set_permissions(p, fs::Permissions::from_mode(*m));
            }
        }
    }

    let root = TempDirGuard::new("w3c7-unix");
    let proj = root.0.join("proj");
    let mine = proj.join(".novel/snapshots/remote-demo-rev-1");
    let outside = root.0.join("outside");
    fs::create_dir_all(&mine).unwrap();
    fs::create_dir_all(&outside).unwrap();
    fs::write(outside.join("x.md"), b"ext").unwrap();
    symlink(&outside, mine.join("sym")).unwrap();

    // 1) Symlink ancestor in source (L241)
    let req_sym = SyncItemDecisionRequest {
        path: "sym/x.md".to_string(),
        decision: PICK_MINE.to_string(),
    };
    let err_src_sym = match apply_single_item(
        &proj,
        "b1",
        true,
        Some(&mine),
        None,
        &req_sym,
        Ok(PickChoice::PickMine),
    ) {
        Ok(_) => panic!("symlink source ancestor must fail"),
        Err(e) => e,
    };
    assert!(
        err_src_sym.to_ascii_lowercase().contains("symlink"),
        "{err_src_sym}"
    );

    // 2) Symlink ancestor in destination (L264)
    let real_src = mine.join("real/y.md");
    fs::create_dir_all(real_src.parent().unwrap()).unwrap();
    fs::write(&real_src, b"ok").unwrap();
    let dest_batch = proj.join(".novel/resolutions/b1");
    fs::create_dir_all(&dest_batch).unwrap();
    symlink(&outside, dest_batch.join("real")).unwrap();
    let req_dst_sym = SyncItemDecisionRequest {
        path: "real/y.md".to_string(),
        decision: PICK_MINE.to_string(),
    };
    let err_dst_sym = match apply_single_item(
        &proj,
        "b1",
        true,
        Some(&mine),
        None,
        &req_dst_sym,
        Ok(PickChoice::PickMine),
    ) {
        Ok(_) => panic!("symlink destination ancestor must fail"),
        Err(e) => e,
    };
    assert!(
        err_dst_sym.to_ascii_lowercase().contains("symlink"),
        "{err_dst_sym}"
    );

    // 3) Unreadable source file (L257, root-proofed)
    let ro_file = mine.join("locked.md");
    fs::write(&ro_file, b"secret").unwrap();
    let orig = fs::metadata(&ro_file).unwrap().permissions().mode();
    let mut modes = ModeGuard(vec![(ro_file.clone(), orig)]);
    fs::set_permissions(&ro_file, fs::Permissions::from_mode(0o000)).unwrap();
    if fs::read(&ro_file).is_err() {
        let req_ro = SyncItemDecisionRequest {
            path: "locked.md".to_string(),
            decision: PICK_MINE.to_string(),
        };
        assert!(apply_single_item(
            &proj,
            "b2",
            true,
            Some(&mine),
            None,
            &req_ro,
            Ok(PickChoice::PickMine),
        )
        .is_err());
    }
    modes.0.clear();
    let _ = fs::set_permissions(&ro_file, fs::Permissions::from_mode(orig));
}
