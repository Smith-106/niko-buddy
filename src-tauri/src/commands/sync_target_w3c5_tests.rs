// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use std::collections::VecDeque;
use std::sync::Mutex;

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-sync-w3c5-{tag}-{}-{}",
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

struct NoopTarget {
    puts: Mutex<VecDeque<Result<(), String>>>,
}

impl NoopTarget {
    fn new() -> Self {
        Self {
            puts: Mutex::new(VecDeque::new()),
        }
    }
}

impl SyncTarget for NoopTarget {
    async fn list(&self, _path: &str) -> Result<Vec<String>, String> {
        Ok(Vec::new())
    }

    async fn get(&self, path: &str) -> Result<Vec<u8>, String> {
        Err(format!("unexpected get: {path}"))
    }

    async fn put(&self, _path: &str, _bytes: &[u8]) -> Result<(), String> {
        self.puts.lock().unwrap().pop_front().unwrap_or(Ok(()))
    }
}

#[tokio::test]
async fn w3c5_sync_target_commit_pull_verified_and_copy_dir_errors() {
    let tmp = TempDirGuard::new("matrix");
    let proj = tmp.0.join("proj");
    fs::create_dir_all(proj.join(".novel")).unwrap();

    // 1) push_impl with QM.zip hits assert_remote_key_allowed on block (L655) and manifest (L666)
    let qm_zip = tmp.0.join("QM.zip");
    fs::write(&qm_zip, b"block-payload").unwrap();
    let target = NoopTarget::new();
    let _ = push_impl(&target, &proj, &qm_zip, "dev1", "20261221-000001").await;
    fs::write(&qm_zip, b"").unwrap();
    let _ = push_impl(&target, &proj, &qm_zip, "dev1", "20261221-000002").await;

    // 2) commit_pull_decision KeepBoth & Apply fail when .novel/sync-journal.jsonl is a directory (L980, L1002)
    let jdir_proj = tmp.0.join("jdir-proj");
    fs::create_dir_all(jdir_proj.join(".novel/sync-journal.jsonl")).unwrap();
    let stage = tmp.0.join("stage");
    fs::create_dir_all(&stage).unwrap();
    fs::write(stage.join("a.bin"), b"ok").unwrap();
    let manifest = archive::ArchiveManifest {
        schema_version: archive::ARCHIVE_SCHEMA_VERSION,
        id: "d1".to_string(),
        version: "0.0.0-test".to_string(),
        created_at: "2026-12-21T00:00:00Z".to_string(),
        blocks: vec![],
        content_digest: "d1".to_string(),
    };
    let manifest_bytes = serde_json::to_vec(&manifest).unwrap();
    let ctx_jdir = PullCommitCtx {
        project_path: &jdir_proj,
        remote_staging: &stage,
        manifest_id: "book",
        remote_revision: 1,
        manifest: &manifest,
        manifest_bytes: &manifest_bytes,
        device_id: "dev1",
        timestamp: "20261221-000002",
        base_rev: None,
        base_content_hash: None,
        elapsed_ms: 1,
    };
    assert!(commit_pull_decision(
        &ctx_jdir,
        PullDecision::KeepBoth {
            conflict_name: ".conflict-w3c5".to_string(),
        }
    )
    .is_err());
    assert!(commit_pull_decision(&ctx_jdir, PullDecision::Apply).is_err());

    // 3) pull_verified_dyn fails on corrupt journal (L1045)
    let bad_j_proj = tmp.0.join("bad-j-proj");
    fs::create_dir_all(bad_j_proj.join(".novel")).unwrap();
    fs::write(bad_j_proj.join(SYNC_JOURNAL_FILE), "{bad journal").unwrap();
    assert!(pull_verified_dyn(
        &target,
        &bad_j_proj,
        &stage,
        "book",
        1,
        "book/rev-1",
        &manifest,
        &manifest_bytes,
        "dev1",
        "20261221-000003",
    )
    .await
    .is_err());

    // 4) pull_verified_dyn fails on same-rev diff-hash with invalid device_id (L1053)
    let conflict_proj = tmp.0.join("conflict-proj");
    append_journal(
        &conflict_proj,
        &SyncJournalEntry {
            manifest_id: "book".to_string(),
            revision: 1,
            device_id: "dev0".to_string(),
            direction: "push".to_string(),
            ts: "20261221-000000".to_string(),
            content_hash: "other-digest".to_string(),
            base_rev: None,
            base_content_hash: None,
        },
    )
    .unwrap();
    assert!(pull_verified_dyn(
        &target,
        &conflict_proj,
        &stage,
        "book",
        1,
        "book/rev-1",
        &manifest,
        &manifest_bytes,
        "!!!",
        "20261221-000004",
    )
    .await
    .is_err());

    // 5) copy_dir fails when dst/sub is a regular file (L1101)
    let src_sub = tmp.0.join("copy-src");
    let dst_sub = tmp.0.join("copy-dst");
    fs::create_dir_all(src_sub.join("sub")).unwrap();
    fs::write(src_sub.join("sub/file.txt"), b"hello").unwrap();
    fs::create_dir_all(&dst_sub).unwrap();
    fs::write(dst_sub.join("sub"), b"blocks-dir").unwrap();
    assert!(copy_dir(&src_sub, &dst_sub).is_err());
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
    fn w3c5_unix_prepare_pull_commit_dir_and_copy_dir_guards() {
        let tmp = TempDirGuard::new("unix-st");
        let outside = tmp.0.join("outside");
        fs::create_dir_all(&outside).unwrap();
        let outside_file = outside.join("outside.txt");
        fs::write(&outside_file, b"secret").unwrap();

        let proj = tmp.0.join("proj");
        fs::create_dir_all(proj.join(".novel")).unwrap();
        std::os::unix::fs::symlink(&outside, proj.join(".novel/snapshots")).unwrap();

        let stage = tmp.0.join("stage");
        fs::create_dir_all(&stage).unwrap();
        let manifest = archive::ArchiveManifest {
            schema_version: archive::ARCHIVE_SCHEMA_VERSION,
            id: "d1".to_string(),
            version: "0.0.0-test".to_string(),
            created_at: "2026-12-21T00:00:00Z".to_string(),
            blocks: vec![],
            content_digest: "d1".to_string(),
        };
        let manifest_bytes = serde_json::to_vec(&manifest).unwrap();
        let ctx = PullCommitCtx {
            project_path: &proj,
            remote_staging: &stage,
            manifest_id: "book",
            remote_revision: 1,
            manifest: &manifest,
            manifest_bytes: &manifest_bytes,
            device_id: "dev1",
            timestamp: "20261221-000010",
            base_rev: None,
            base_content_hash: None,
            elapsed_ms: 1,
        };
        let target_dir = proj.join(".novel/snapshots/remote-book-rev-1");
        let manifest_dest = target_dir.join(REMOTE_MANIFEST_FILE);
        // Symlink ancestor triggers prepare_pull_commit_dir L905
        assert!(prepare_pull_commit_dir(&ctx, &target_dir, &manifest_dest, "snapshot").is_err());

        // copy_dir refuses symlink inside staging (L909 & L1082)
        let sym_stage = tmp.0.join("sym-stage");
        fs::create_dir_all(&sym_stage).unwrap();
        std::os::unix::fs::symlink(&outside_file, sym_stage.join("evil.txt")).unwrap();
        let clean_proj = tmp.0.join("clean-proj");
        fs::create_dir_all(clean_proj.join(".novel/snapshots")).unwrap();
        let clean_target = clean_proj.join(".novel/snapshots/remote-book-rev-1");
        let clean_manifest = clean_target.join(REMOTE_MANIFEST_FILE);
        let ctx_sym = PullCommitCtx {
            project_path: &clean_proj,
            remote_staging: &sym_stage,
            ..ctx
        };
        assert!(
            prepare_pull_commit_dir(&ctx_sym, &clean_target, &clean_manifest, "snapshot").is_err()
        );

        // copy_dir fails on unreadable source file (L1106) and read-only dest dir (L1109)
        let ro_src = tmp.0.join("ro-src");
        let ro_dst = tmp.0.join("ro-dst");
        fs::create_dir_all(&ro_src).unwrap();
        fs::create_dir_all(&ro_dst).unwrap();
        let secret_src = ro_src.join("a.txt");
        fs::write(&secret_src, b"data").unwrap();
        let mut modes = ModeRestoreGuard::new();
        modes.set_mode(&secret_src, 0o000).unwrap();
        if fs::read(&secret_src).is_ok() {
            return;
        }
        assert!(copy_dir(&ro_src, &ro_dst).is_err());
        drop(modes);

        let mut dmodes = ModeRestoreGuard::new();
        dmodes.set_mode(&ro_dst, 0o555).unwrap();
        if fs::write(ro_dst.join(".probe"), b"x").is_ok() {
            return;
        }
        assert!(copy_dir(&ro_src, &ro_dst).is_err());
    }

    #[tokio::test]
    async fn w3c6_unix_sync_target_symlink_snapshot_and_trailing_space_name() {
        let tmp = TempDirGuard::new("w3c6-unix");
        let proj = tmp.0.join("proj");
        fs::create_dir_all(proj.join(".novel/snapshots")).unwrap();
        let outside = tmp.0.join("outside");
        fs::create_dir_all(&outside).unwrap();

        // 1) push_impl with valid stem "ok" and invalid file_name "ok.a " hits L561 on Unix
        let trailing = tmp.0.join("ok.a ");
        fs::write(&trailing, b"payload").unwrap();
        let target = NoopTarget::new();
        assert!(
            push_impl(&target, &proj, &trailing, "dev1", "20261221-000020")
                .await
                .is_err()
        );

        // 2) pull_impl_dyn when snapshot path is a symlink hits L803 (check_snapshot_dir_present)
        let digest = archive::compute_content_digest(&[]);
        let manifest = archive::ArchiveManifest {
            schema_version: archive::ARCHIVE_SCHEMA_VERSION,
            id: digest.clone(),
            version: "0.0.0-test".to_string(),
            created_at: "2026-12-21T00:00:00Z".to_string(),
            blocks: vec![],
            content_digest: digest,
        };
        let manifest_bytes = serde_json::to_vec(&manifest).unwrap();
        struct PreseededTarget(String, Vec<u8>);
        impl SyncTarget for PreseededTarget {
            async fn list(&self, _path: &str) -> Result<Vec<String>, String> {
                Ok(vec![self.0.clone()])
            }
            async fn get(&self, _path: &str) -> Result<Vec<u8>, String> {
                Ok(self.1.clone())
            }
            async fn put(&self, _path: &str, _bytes: &[u8]) -> Result<(), String> {
                Ok(())
            }
        }
        let key = format!("{}/{REMOTE_MANIFEST_FILE}", remote_revision_dir("book", 1));
        std::os::unix::fs::symlink(&outside, proj.join(".novel/snapshots/remote-book-rev-1"))
            .unwrap();
        let preseeded = PreseededTarget(key, manifest_bytes);
        let pull_err = pull_impl_dyn(&preseeded, &proj, "book", "dev1", "20261221-000021")
            .await
            .expect_err("symlink snapshot dir must fail");
        assert!(
            pull_err.to_ascii_lowercase().contains("symlink"),
            "unexpected pull err: {pull_err}"
        );
    }
}

#[tokio::test]
async fn w3c6_sync_target_item_journal_dir_and_disallowed_destinations() {
    let tmp = TempDirGuard::new("w3c6-cross");
    let proj = tmp.0.join("proj");
    fs::create_dir_all(proj.join(".novel")).unwrap();
    // Occupy sync-item-journal.jsonl with a directory so append_journal succeeds and L719 fails.
    fs::create_dir_all(proj.join(SYNC_ITEM_JOURNAL_FILE)).unwrap();

    let art = tmp.0.join("itemerr.zip");
    fs::write(&art, b"item-journal-err-payload").unwrap();
    let target = NoopTarget::new();
    let item_err = push_impl(&target, &proj, &art, "dev1", "20261221-000030")
        .await
        .expect_err("directory item journal must fail push");
    assert!(
        item_err.to_ascii_lowercase().contains("journal")
            || item_err.to_ascii_lowercase().contains("item"),
        "unexpected item err: {item_err}"
    );

    // Disallowed KeepBoth / Apply destinations hit L975 / L997
    let stage = tmp.0.join("stage");
    fs::create_dir_all(&stage).unwrap();
    let manifest = archive::ArchiveManifest {
        schema_version: archive::ARCHIVE_SCHEMA_VERSION,
        id: "d1".to_string(),
        version: "0.0.0-test".to_string(),
        created_at: "2026-12-21T00:00:00Z".to_string(),
        blocks: vec![],
        content_digest: "d1".to_string(),
    };
    let manifest_bytes = serde_json::to_vec(&manifest).unwrap();
    let ctx_bad_id = PullCommitCtx {
        project_path: &proj,
        remote_staging: &stage,
        manifest_id: "../escape",
        remote_revision: 1,
        manifest: &manifest,
        manifest_bytes: &manifest_bytes,
        device_id: "dev1",
        timestamp: "20261221-000031",
        base_rev: None,
        base_content_hash: None,
        elapsed_ms: 1,
    };
    assert!(commit_pull_decision(
        &ctx_bad_id,
        PullDecision::KeepBoth {
            conflict_name: "../escape".to_string(),
        }
    )
    .is_err());
    assert!(commit_pull_decision(&ctx_bad_id, PullDecision::Apply).is_err());
}
