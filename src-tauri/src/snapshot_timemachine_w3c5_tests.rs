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
