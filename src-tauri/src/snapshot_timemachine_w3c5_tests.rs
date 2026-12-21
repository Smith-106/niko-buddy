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
}
