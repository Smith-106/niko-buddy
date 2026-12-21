// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use std::path::PathBuf;

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-sycfg-w3c5-{tag}-{}-{}",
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

fn valid_local_cfg(local_dir: &Path) -> SyncConfigFile {
    SyncConfigFile {
        endpoint: "local".to_string(),
        root: String::new(),
        credential_ref: String::new(),
        enabled: true,
        github: None,
        local: Some(LocalFolderConfig {
            local_path: local_dir.to_string_lossy().to_string(),
        }),
        schedule: None,
    }
}

#[test]
fn w3c5_sync_target_config_corrupt_dir_conflicts_and_run_guard() {
    let tmp = TempDirGuard::new("matrix");
    let proj = tmp.0.join("proj");
    let local_dir = tmp.0.join("local-target");
    fs::create_dir_all(&proj).unwrap();
    fs::create_dir_all(&local_dir).unwrap();

    // 1) try_acquire_sync_run on a nonexistent path (L487 fallback branch + busy check)
    let missing_proj = tmp.0.join("does-not-exist-yet");
    let guard1 = try_acquire_sync_run(&missing_proj).expect("first acquire must succeed");
    let busy = match try_acquire_sync_run(&missing_proj) {
        Ok(_) => panic!("second acquire must fail while held"),
        Err(e) => e,
    };
    assert!(busy.contains("already running"), "unexpected error: {busy}");
    drop(guard1);
    let _guard2 = try_acquire_sync_run(&missing_proj).expect("re-acquire after drop must succeed");

    // 2) Corrupt config triggers load_config L267 and status_impl L313
    let cfg_path = proj.join(SYNC_CONFIG_FILE);
    fs::create_dir_all(cfg_path.parent().unwrap()).unwrap();
    fs::write(&cfg_path, "{corrupt json").unwrap();
    assert!(load_config(&proj).is_err());
    assert!(status_impl(&proj).is_err());

    // Valid config + corrupt journal triggers status_impl L314
    save_config_file(&proj, &valid_local_cfg(&local_dir)).expect("save valid cfg");
    let journal_path = proj.join(super::super::sync_target::SYNC_JOURNAL_FILE);
    fs::create_dir_all(journal_path.parent().unwrap()).unwrap();
    fs::write(&journal_path, "{bad journal line").unwrap();
    assert!(status_impl(&proj).is_err());

    // 3) save_config_file when .niko-buddy is a regular file (L305)
    let file_parent = tmp.0.join("file-parent");
    fs::create_dir_all(&file_parent).unwrap();
    fs::write(file_parent.join(".niko-buddy"), b"not-a-dir").unwrap();
    assert!(save_config_file(&file_parent, &valid_local_cfg(&local_dir)).is_err());

    // 4) record_pull_items when .novel/sync-item-journal.jsonl is a directory (L374/L376)
    let item_proj = tmp.0.join("item-dir");
    let item_journal = item_proj.join(super::super::sync_target::SYNC_ITEM_JOURNAL_FILE);
    fs::create_dir_all(&item_journal).unwrap();
    let manifest_empty = archive::ArchiveManifest {
        schema_version: archive::ARCHIVE_SCHEMA_VERSION,
        id: "d1".to_string(),
        version: "0.0.0-test".to_string(),
        created_at: "2026-12-21T00:00:00Z".to_string(),
        blocks: vec![],
        content_digest: "d1".to_string(),
    };
    assert!(record_pull_items(
        &item_proj,
        "m1",
        1,
        "pull",
        "dev1",
        "20261221T000000Z",
        &manifest_empty,
        "applied",
        5,
    )
    .is_err());
    let manifest_with_block = archive::ArchiveManifest {
        schema_version: archive::ARCHIVE_SCHEMA_VERSION,
        id: "d2".to_string(),
        version: "0.0.0-test".to_string(),
        created_at: "2026-12-21T00:00:00Z".to_string(),
        blocks: vec![archive::BlockRef {
            hash: "abc".to_string(),
            size: 3,
        }],
        content_digest: "d2".to_string(),
    };
    assert!(record_pull_items(
        &item_proj,
        "m1",
        1,
        "pull",
        "dev1",
        "20261221T000000Z",
        &manifest_with_block,
        "applied",
        5,
    )
    .is_err());
}

#[cfg(unix)]
mod unix_tests {
    use super::super::*;
    use super::{valid_local_cfg, TempDirGuard};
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
    fn w3c5_unix_save_config_symlink_and_conflicts_walk_error() {
        let tmp = TempDirGuard::new("unix-sycfg");
        let real_cfg_dir = tmp.0.join("real-cfg-dir");
        fs::create_dir_all(&real_cfg_dir).unwrap();
        let proj = tmp.0.join("proj");
        fs::create_dir_all(&proj).unwrap();
        let local_dir = tmp.0.join("local-target");
        fs::create_dir_all(&local_dir).unwrap();

        // Symlink .niko-buddy triggers assert_no_symlink_in_ancestors (L302)
        std::os::unix::fs::symlink(&real_cfg_dir, proj.join(".niko-buddy")).unwrap();
        let err = save_config_file(&proj, &valid_local_cfg(&local_dir))
            .expect_err("symlink .niko-buddy must be rejected");
        assert!(
            err.contains("symlink") || err.contains("reparse"),
            "unexpected error: {err}"
        );

        // Unreadable conflict dir triggers conflicts_impl walk error (L415), skipping as root
        let cproj = tmp.0.join("cproj");
        let conflict_dir = cproj.join(".novel").join(format!("{CONFLICT_PREFIX}w3c5"));
        let nested = conflict_dir.join("sub");
        fs::create_dir_all(&nested).unwrap();
        let mut modes = ModeRestoreGuard::new();
        modes.set_mode(&nested, 0o000).unwrap();
        if fs::read_dir(&nested).is_ok() {
            return;
        }
        let err = conflicts_impl(&cproj).expect_err("unreadable conflict subdir must fail");
        assert!(
            err.contains("walk conflict directory") || err.contains("Permission denied"),
            "unexpected error: {err}"
        );
    }

    #[test]
    fn w3c6_unix_protected_zone_symlink_and_snapshot_dir_errors() {
        let tmp = TempDirGuard::new("unix-w3c6");

        // L539: symlink outside protected data dir whose canonical target lies inside .novel/.
        let secret_file = tmp.0.join("proj/.novel/secret.json");
        fs::create_dir_all(secret_file.parent().unwrap()).unwrap();
        fs::write(&secret_file, b"{}").unwrap();
        let outside_link = tmp.0.join("outside_link.json");
        std::os::unix::fs::symlink(&secret_file, &outside_link).unwrap();
        let err_zone = assert_artifact_outside_protected_data_zone(&outside_link)
            .expect_err("symlink resolving into .novel must be denied");
        assert!(err_zone.contains("protected data directory"), "{err_zone}");

        // L551: check_snapshot_dir_present rejects symlink.
        let snap_target = tmp.0.join("real-snap");
        fs::create_dir_all(&snap_target).unwrap();
        let snap_link = tmp.0.join("snap-link");
        std::os::unix::fs::symlink(&snap_target, &snap_link).unwrap();
        let err_sym =
            check_snapshot_dir_present(&snap_link).expect_err("symlink snapshot must fail closed");
        assert!(err_sym.contains("symlink"), "{err_sym}");

        // L562: check_snapshot_dir_present propagates non-NotFound error on unsearchable parent.
        let locked_parent = tmp.0.join("locked-parent");
        fs::create_dir_all(&locked_parent).unwrap();
        let mut modes = ModeRestoreGuard::new();
        modes.set_mode(&locked_parent, 0o000).unwrap();
        let probe = locked_parent.join("snap");
        if fs::read_dir(&locked_parent).is_ok() {
            return;
        }
        let err_io = check_snapshot_dir_present(&probe)
            .expect_err("unsearchable parent must propagate IO error");
        assert!(err_io.contains("inspect snapshot directory"), "{err_io}");
    }
}

#[test]
fn w3c7_conflicts_impl_novel_file_and_check_snapshot_non_dir() {
    let tmp = TempDirGuard::new("w3c7-cfg");
    let proj = tmp.0.join("proj");
    fs::create_dir_all(&proj).unwrap();
    fs::write(proj.join(".novel"), b"not-a-dir").unwrap();

    // conflicts_impl fails reading .novel when it is a regular file (L389)
    let err_novel = match conflicts_impl(&proj) {
        Ok(_) => panic!("regular file .novel must fail conflicts_impl"),
        Err(e) => e,
    };
    assert!(
        err_novel.contains("read conflict directory"),
        "unexpected err: {err_novel}"
    );

    // check_snapshot_dir_present rejects a regular file (L558)
    let snap_file = tmp.0.join("snap-file");
    fs::write(&snap_file, b"not-a-dir").unwrap();
    let err_snap = match check_snapshot_dir_present(&snap_file) {
        Ok(_) => panic!("regular file snapshot must fail"),
        Err(e) => e,
    };
    assert!(err_snap.contains("non-directory"), "{err_snap}");
}
