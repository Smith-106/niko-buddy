// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "nb-tm-w3c5-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("mkdir temp");
        let canon = std::fs::canonicalize(&dir).unwrap_or(dir);
        Self(crate::mcp_server::trusted_workspaces::strip_verbatim_prefix(&canon))
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[test]
fn w3c5_apply_target_staging_collisions_and_rollback_missing_created_target() {
    let tmp = TempDirGuard::new("apply");
    let pid = std::process::id();
    let source = tmp.0.join("src.md");
    let target = tmp.0.join("dst.md");
    let missing = tmp.0.join("missing.md");
    std::fs::write(&source, b"new").expect("write source");
    std::fs::write(&target, b"old").expect("write target");

    // Pre-create `.bak` -> `write_unique_file_synced(&backup, ...)` fails with AlreadyExists (L753-754).
    let backup_collision = tmp.0.join(format!(".nb-snap-{pid}-0.bak"));
    std::fs::write(&backup_collision, b"busy").expect("write bak collision");
    let mut tracker = AtomicRestoreTracker::default();
    let err_bak = tracker
        .apply_target(&tmp.0, &source, &target, pid, &AtomicU64::new(0))
        .expect_err("backup collision must fail");
    assert!(err_bak.contains("backup failed"), "{err_bak}");

    // Pre-create `.tmp` for a missing target -> fails with AlreadyExists (L759-760).
    let tmp_collision = tmp.0.join(format!(".nb-snap-{pid}-0.tmp"));
    std::fs::write(&tmp_collision, b"busy").expect("write tmp collision");
    let err_tmp = tracker
        .apply_target(&tmp.0, &source, &missing, pid, &AtomicU64::new(0))
        .expect_err("tmp collision must fail");
    assert!(err_tmp.contains("stage failed"), "{err_tmp}");

    // Rollback skips NotFound entries in `created_targets` (L820/L829).
    let rb = AtomicRestoreTracker {
        created_targets: vec![tmp.0.join("already-gone.md")],
        ..Default::default()
    };
    assert!(rb.rollback().is_empty());
}

#[test]
fn w3c5_measure_depth_cap_and_list_chain_pagination() {
    let tmp = TempDirGuard::new("measure");

    // 66-level deep tree exercises `depth >= MAX_TRAVERSAL_DEPTH` (64).
    let mut cur = tmp.0.join("deep");
    for i in 0..66 {
        cur = cur.join(format!("d{i}"));
    }
    std::fs::create_dir_all(&cur).expect("mkdir deep");
    std::fs::write(cur.join("leaf.txt"), b"leaf").expect("write leaf");
    let (count, bytes) = measure(&tmp.0.join("deep"));
    assert_eq!((count, bytes), (0, 0));

    // `do_list_chain` with `offset > 0` and `limit > 0`.
    let snap_root = tmp.0.join(".novel/snapshots");
    for name in ["s1", "s2", "s3"] {
        std::fs::create_dir_all(snap_root.join(name)).expect("mkdir snap");
    }
    let page = do_list_chain(&tmp.0, 1, 1);
    assert_eq!(page.total, 3);
    assert_eq!(page.points.len(), 1);
    assert_eq!(page.offset, 1);
}

#[cfg(unix)]
#[test]
fn w3c5_unix_resolve_safe_snapshot_dir_enametoolong() {
    let tmp = TempDirGuard::new("unix-snap");
    let too_long = tmp.0.join("a".repeat(300));
    assert!(resolve_safe_snapshot_dir(&too_long, "s1").is_err());
}

#[cfg(unix)]
mod w3c6_unix_tests {
    use super::super::*;
    use super::TempDirGuard;
    use std::os::unix::fs::{symlink, PermissionsExt};

    struct ModeRestore(PathBuf, u32);

    impl Drop for ModeRestore {
        fn drop(&mut self) {
            let _ = std::fs::set_permissions(&self.0, std::fs::Permissions::from_mode(self.1));
        }
    }

    #[test]
    fn w3c6_unix_snapshot_symlink_ancestors_and_restore_target() {
        let tmp = TempDirGuard::new("w3c6-unix-sym");
        let root = &tmp.0;
        let outside = root.join("outside");
        std::fs::create_dir_all(&outside).expect("mkdir outside");

        // L193: symlinked .novel/snapshots rejected by assert_no_symlink_in_ancestors.
        let proj = root.join("proj");
        std::fs::create_dir_all(proj.join(".novel")).expect("mkdir .novel");
        symlink(&outside, proj.join(".novel/snapshots")).expect("symlink snapshots");
        let err_snap =
            resolve_safe_snapshot_dir(&proj, "s1").expect_err("symlink snapshot root must fail");
        assert!(err_snap.contains("symlink"), "{err_snap}");

        // L737: symlinked restore target rejected by apply_target.
        let source = root.join("src.json");
        std::fs::write(&source, b"{}").expect("write src.json");
        let real_target = outside.join("real.json");
        std::fs::write(&real_target, b"{}").expect("write real.json");
        let sym_target = proj.join(".novel/status.json");
        symlink(&real_target, &sym_target).expect("symlink status.json");
        let mut tracker = AtomicRestoreTracker::default();
        let err_tgt = tracker
            .apply_target(
                &proj,
                &source,
                &sym_target,
                std::process::id(),
                &AtomicU64::new(0),
            )
            .expect_err("symlink restore target must fail");
        assert!(err_tgt.contains("symlink or reparse point"), "{err_tgt}");

        // Non-root chmod 0o000 tests for L309 (measure unreadable subdir) and L751 (unreadable target).
        let locked_sub = root.join("measure_root").join("locked_sub");
        std::fs::create_dir_all(&locked_sub).expect("mkdir locked_sub");
        let orig_sub = std::fs::metadata(&locked_sub)
            .expect("stat")
            .permissions()
            .mode();
        std::fs::set_permissions(&locked_sub, std::fs::Permissions::from_mode(0o000))
            .expect("chmod 000");
        let _sub_guard = ModeRestore(locked_sub.clone(), orig_sub);
        if std::fs::read_dir(&locked_sub).is_err() {
            let (count, bytes) = measure(&root.join("measure_root"));
            assert_eq!((count, bytes), (0, 0));
        }

        let ro_target = proj.join(".novel/projection-status.json");
        std::fs::write(&ro_target, b"{}").expect("write projection-status");
        let orig_tgt = std::fs::metadata(&ro_target)
            .expect("stat")
            .permissions()
            .mode();
        std::fs::set_permissions(&ro_target, std::fs::Permissions::from_mode(0o000))
            .expect("chmod 000");
        let _tgt_guard = ModeRestore(ro_target.clone(), orig_tgt);
        if std::fs::read(&ro_target).is_err() {
            let mut tracker2 = AtomicRestoreTracker::default();
            let err_read = tracker2
                .apply_target(
                    &proj,
                    &source,
                    &ro_target,
                    std::process::id(),
                    &AtomicU64::new(0),
                )
                .expect_err("unreadable existing target must fail");
            assert!(
                err_read.contains("read existing target failed"),
                "{err_read}"
            );
        }
    }
}

#[cfg(unix)]
mod w3c7_unix_tests {
    use super::super::*;
    use super::TempDirGuard;
    use std::os::unix::fs::PermissionsExt;

    struct ModeRestoreVec(Vec<(PathBuf, std::fs::Permissions)>);

    impl ModeRestoreVec {
        fn new() -> Self {
            Self(Vec::new())
        }

        fn set_mode(&mut self, path: &Path, mode: u32) {
            let orig = std::fs::metadata(path)
                .expect("stat before chmod")
                .permissions();
            self.0.push((path.to_path_buf(), orig));
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode))
                .expect("chmod path");
        }
    }

    impl Drop for ModeRestoreVec {
        fn drop(&mut self) {
            for (path, perms) in self.0.drain(..).rev() {
                let _ = std::fs::set_permissions(&path, perms);
            }
        }
    }

    #[test]
    fn w3c7_unix_0444_dirs_skip_unstatable_entries() {
        let tmp = TempDirGuard::new("w3c7-0444");
        let mut modes = ModeRestoreVec::new();

        // L258: do_list_chain skips child dir whose symlink_metadata fails inside 0o444 snapshots/.
        let proj = tmp.0.join("proj");
        let snaps = proj.join(".novel/snapshots");
        std::fs::create_dir_all(snaps.join("s1")).expect("mkdir s1");
        modes.set_mode(&snaps, 0o444);
        if std::fs::symlink_metadata(snaps.join("s1")).is_ok() {
            return;
        }
        let chain = do_list_chain(&proj, 0, 10);
        assert!(chain.points.is_empty());

        // L318: measure skips file whose symlink_metadata fails inside 0o444 dir.
        let m_dir = tmp.0.join("measure_0444");
        std::fs::create_dir_all(&m_dir).expect("mkdir m_dir");
        std::fs::write(m_dir.join("f.txt"), b"data").expect("write f.txt");
        modes.set_mode(&m_dir, 0o444);
        assert_eq!(measure(&m_dir), (0, 0));

        // L927: latest_canon_export skips zip whose symlink_metadata fails inside 0o444 backups/.
        let b_proj = tmp.0.join("b_proj");
        let backups = b_proj.join("backups");
        std::fs::create_dir_all(&backups).expect("mkdir backups");
        std::fs::write(backups.join("exp.zip"), b"PK").expect("write exp.zip");
        modes.set_mode(&backups, 0o444);
        assert!(latest_canon_export(&b_proj).is_none());
    }

    #[test]
    fn w3c10_unix_latest_canon_export_skips_unreadable_subdir() {
        let tmp = TempDirGuard::new("w3c10-sub000");
        let mut modes = ModeRestoreVec::new();
        let b_proj = tmp.0.join("b_proj");
        let backups = b_proj.join("backups");
        let sub = backups.join("sub000");
        std::fs::create_dir_all(&sub).expect("mkdir backups/sub000");
        let good_zip = backups.join("good.zip");
        std::fs::write(&good_zip, b"PK").expect("write good.zip");
        modes.set_mode(&sub, 0o000);
        if std::fs::read_dir(&sub).is_ok() {
            return;
        }
        // L917-918: unreadable subdir read_dir Err is skipped cleanly while keeping sibling zip.
        assert_eq!(latest_canon_export(&b_proj), Some(good_zip));
    }
}

#[test]
fn w3c8_challenge_eviction_corrupt_json_and_missing_backup_rollback() {
    let _serial = crate::agent_gate::gate_test_serial();
    let tmp = TempDirGuard::new("w3c8-tm");
    let root = &tmp.0;

    // L153-162: MAX_RESTORE_CHALLENGES eviction removes oldest token.
    let first_tok = issue_restore_challenge(root, "w3c8-s0");
    std::thread::sleep(std::time::Duration::from_millis(3));
    let mut last_tok = String::new();
    let mut last_id = String::new();
    for i in 1..=(MAX_RESTORE_CHALLENGES + 1) {
        last_id = format!("w3c8-s{i}");
        last_tok = issue_restore_challenge(root, &last_id);
    }
    assert!(!consume_restore_challenge(root, "w3c8-s0", &first_tok));
    assert!(consume_restore_challenge(root, &last_id, &last_tok));

    // L196-234: missing project root and non-directory snapshot entry.
    let missing_root = root.join("does-not-exist");
    let err_root =
        resolve_safe_snapshot_dir(&missing_root, "s1").expect_err("missing root must fail");
    assert!(
        err_root.contains("failed to resolve project root"),
        "{err_root}"
    );

    let snaps_dir = root.join(".novel/snapshots");
    std::fs::create_dir_all(&snaps_dir).expect("mkdir snapshots");
    std::fs::write(snaps_dir.join("not_a_dir"), b"file").expect("write file snapshot");
    let err_file =
        resolve_safe_snapshot_dir(root, "not_a_dir").expect_err("file snapshot must fail");
    assert!(err_file.contains("unknown snapshot"), "{err_file}");

    // L471-515: do_preview_point rejects corrupt status, projection-status, and world state json.
    let corrupt_snap = snaps_dir.join("s_corrupt");
    std::fs::create_dir_all(&corrupt_snap).expect("mkdir s_corrupt");
    std::fs::write(corrupt_snap.join("status.json"), b"{bad").expect("write bad status");
    std::fs::write(corrupt_snap.join("projection-status.json"), b"{bad").expect("write bad proj");
    std::fs::write(corrupt_snap.join(WORLD_STATE_FILES[0].1[0]), b"{bad")
        .expect("write bad world state");
    let diff = do_preview_point(root, "s_corrupt");
    assert!(diff.confirm_token.is_none());

    // L656-668: empty snapshot and corrupt snapshot rejected by do_restore_atomic.
    let empty_snap = snaps_dir.join("s_empty");
    std::fs::create_dir_all(&empty_snap).expect("mkdir s_empty");
    let empty_tok = do_preview_point(root, "s_empty")
        .confirm_token
        .expect("valid empty snap issues token");
    let err_empty =
        do_restore_atomic(root, "s_empty", &empty_tok).expect_err("empty snap must fail");
    assert!(
        err_empty.contains("contains no restorable state file"),
        "{err_empty}"
    );

    let canon_root = std::fs::canonicalize(root).expect("canon root");
    let corrupt_tok = issue_restore_challenge(&canon_root, "s_corrupt");
    let err_corrupt =
        do_restore_atomic(root, "s_corrupt", &corrupt_tok).expect_err("corrupt snap must fail");
    assert!(
        err_corrupt.contains("refusing to restore corrupt snapshot"),
        "{err_corrupt}"
    );

    // L786-815: rollback missing backup & rename failure preserving backup.
    let missing_bak_tracker = AtomicRestoreTracker {
        staged: vec![(root.join("dst_a.json"), root.join("missing.bak"))],
        ..Default::default()
    };
    let miss_errs = missing_bak_tracker.rollback();
    assert_eq!(miss_errs.len(), 1);
    assert!(
        miss_errs[0].contains("backup missing or unsafe"),
        "{miss_errs:?}"
    );

    let preserved_bak = root.join("keep.bak");
    std::fs::write(&preserved_bak, b"orig").expect("write keep.bak");
    let target_dir = root.join("target_dir_blocker");
    std::fs::create_dir_all(target_dir.join("child")).expect("mkdir non-empty target dir");
    let tmp_dir_blocker = root.join("tmp_dir_blocker");
    std::fs::create_dir_all(&tmp_dir_blocker).expect("mkdir tmp blocker");
    let rename_fail_tracker = AtomicRestoreTracker {
        staged: vec![(target_dir, preserved_bak.clone())],
        created_tmps: vec![tmp_dir_blocker],
        ..Default::default()
    };
    let rename_errs = rename_fail_tracker.rollback();
    assert_eq!(rename_errs.len(), 1);
    assert!(
        preserved_bak.is_file(),
        "backup must be preserved on rename failure"
    );
}

#[tokio::test]
async fn w3c8_verify_after_restore_paths() {
    let tmp = TempDirGuard::new("w3c8-verify");
    let none_outcome = verify_after_restore(&tmp.0).await;
    assert!(!none_outcome.verified);
    assert!(
        none_outcome.detail.contains("no canon export container"),
        "{}",
        none_outcome.detail
    );

    let backups = tmp.0.join("backups");
    std::fs::create_dir_all(&backups).expect("mkdir backups");
    std::fs::write(backups.join("broken.zip"), b"not-a-valid-zip").expect("write broken zip");
    let err_outcome = verify_after_restore(&tmp.0).await;
    assert!(!err_outcome.verified);
}

#[cfg(unix)]
mod w3c8_unix_tests {
    use super::super::*;
    use super::TempDirGuard;
    use std::os::unix::fs::symlink;

    #[test]
    fn w3c8_unix_symlink_snapshot_dir_rejected() {
        let tmp = TempDirGuard::new("w3c8-unix-sym-snap");
        let outside = tmp.0.join("outside_snap");
        let snaps_dir = tmp.0.join(".novel/snapshots");
        std::fs::create_dir_all(&outside).expect("mkdir outside");
        std::fs::create_dir_all(&snaps_dir).expect("mkdir snapshots");
        symlink(&outside, snaps_dir.join("sym_snap")).expect("symlink snap dir");

        let err = resolve_safe_snapshot_dir(&tmp.0, "sym_snap")
            .expect_err("symlink snapshot dir must fail");
        assert!(err.contains("symlink or reparse point rejected"), "{err}");
    }
}

#[test]
fn w3c9_measure_regular_file_and_apply_target_outside_root() {
    let tmp = TempDirGuard::new("w3c9-measure-outside");
    let proj = tmp.0.join("proj");
    let outside = tmp.0.join("outside");
    std::fs::create_dir_all(&proj).expect("mkdir proj");
    std::fs::create_dir_all(&outside).expect("mkdir outside");

    // L328: measure counts a regular file at depth 0 accurately.
    let payload = b"snapshot-bytes";
    std::fs::write(proj.join("item.json"), payload).expect("write item.json");
    assert_eq!(measure(&proj), (1, payload.len() as u64));

    // apply_target fails closed when target is outside canonical_root (L773 is defense-in-depth).
    let source = tmp.0.join("src.json");
    let target = outside.join("dst.json");
    std::fs::write(&source, b"{\"ok\":true}").expect("write src.json");
    let mut tracker = AtomicRestoreTracker::default();
    let err = tracker
        .apply_target(
            &proj,
            &source,
            &target,
            std::process::id(),
            &AtomicU64::new(0),
        )
        .expect_err("apply_target outside root must fail closed");
    assert!(err.contains("is outside root"), "unexpected err: {err}");
    assert!(tracker.restored.is_empty());
    assert!(!target.exists());
}

#[test]
fn w3c10_apply_target_cleans_backup_on_stage_failure_and_handles_rename_failure() {
    let tmp = TempDirGuard::new("w3c10-apply-target-err");
    let proj = tmp.0.join("proj");
    std::fs::create_dir_all(&proj).expect("mkdir proj");
    let canon_proj = std::fs::canonicalize(&proj).expect("canon proj");
    let source = tmp.0.join("src.json");
    std::fs::write(&source, b"{\"v\":2}").expect("write source");

    // 1) Pre-create expected `.nb-snap-<pid>-77.tmp` so `write_unique_file_synced(&tmp)` fails
    // after `created_backup` was written -> cleans up `.bak` and returns "stage failed".
    let existing_target = canon_proj.join("status.json");
    std::fs::write(&existing_target, b"{\"v\":1}").expect("write existing target");
    let pid = std::process::id();
    let blocking_tmp = canon_proj.join(format!(".nb-snap-{pid}-77.tmp"));
    let expected_bak = canon_proj.join(format!(".nb-snap-{pid}-77.bak"));
    std::fs::write(&blocking_tmp, b"already-exists").expect("write blocking tmp");

    let mut tracker = AtomicRestoreTracker::default();
    let stage_err = tracker
        .apply_target(
            &canon_proj,
            &source,
            &existing_target,
            pid,
            &AtomicU64::new(77),
        )
        .expect_err("pre-existing tmp must fail stage");
    assert!(stage_err.contains("stage failed"), "got: {stage_err}");
    assert!(
        !expected_bak.exists(),
        "temporary backup must be removed when staging fails"
    );

    // 2) Target is an existing directory -> `rename(&tmp, target)` fails across OSes -> cleans `.tmp`
    // and returns "rename failed".
    let dir_target = canon_proj.join("target_is_dir");
    std::fs::create_dir_all(dir_target.join("nested")).expect("mkdir non-empty target dir");
    let rename_tmp = canon_proj.join(format!(".nb-snap-{pid}-88.tmp"));
    let rename_err = tracker
        .apply_target(&canon_proj, &source, &dir_target, pid, &AtomicU64::new(88))
        .expect_err("renaming file over non-empty dir must fail");
    assert!(rename_err.contains("rename failed"), "got: {rename_err}");
    assert!(
        !rename_tmp.exists(),
        "temporary staged file must be cleaned up on rename failure"
    );
}

#[test]
fn issue202_10_do_preview_point_refuses_confirm_token_when_active_state_is_corrupt() {
    let dir = std::env::temp_dir().join(format!(
        "nb-tm-corrupt-active-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    let snap_id = "snap-valid-001";
    let snap_dir = dir.join(".novel/snapshots").join(snap_id);
    std::fs::create_dir_all(&snap_dir).expect("mkdir snap");
    std::fs::write(snap_dir.join("status.json"), r#"{"chapter": 1}"#).unwrap();
    std::fs::write(
        snap_dir.join("projection-status.json"),
        r#"{"ok": true}"#,
    )
    .unwrap();

    // 1) Valid active files -> confirm_token issued
    std::fs::write(dir.join(".novel/status.json"), r#"{"chapter": 2}"#).unwrap();
    std::fs::write(
        dir.join(".novel/projection-status.json"),
        r#"{"ok": true}"#,
    )
    .unwrap();
    let ok_diff = do_preview_point(&dir, snap_id);
    assert!(ok_diff.confirm_token.is_some());

    // 2) Corrupt active status.json -> MUST refuse confirm_token (#202.10)
    std::fs::write(dir.join(".novel/status.json"), "{corrupt-json").unwrap();
    let bad_status = do_preview_point(&dir, snap_id);
    assert!(
        bad_status.confirm_token.is_none(),
        "corrupt active status.json must refuse confirm_token"
    );

    // 3) Valid active status.json, corrupt active projection-status.json -> MUST refuse confirm_token
    std::fs::write(dir.join(".novel/status.json"), r#"{"chapter": 2}"#).unwrap();
    std::fs::write(dir.join(".novel/projection-status.json"), "{corrupt-proj").unwrap();
    let bad_proj = do_preview_point(&dir, snap_id);
    assert!(
        bad_proj.confirm_token.is_none(),
        "corrupt active projection-status.json must refuse confirm_token"
    );

    let _ = std::fs::remove_dir_all(&dir);
}
