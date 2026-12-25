// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use std::collections::VecDeque;
use std::sync::Mutex;

async fn sync_test_inner<F, Fut>(
    project: &Path,
    file_opt: Option<SyncConfigFile>,
    credential_available: bool,
    list_webdav: F,
) -> Result<SyncTestResult, String>
where
    F: FnOnce(SyncConfig) -> Fut + Send,
    Fut: Future<Output = Result<Vec<String>, String>> + Send + 'static,
{
    let mut f_opt = Some(list_webdav);
    let mut boxed = |c: SyncConfig| -> ListWebDavFuture {
        let f = f_opt.take().expect("list_webdav called at most once");
        Box::pin(f(c))
    };
    sync_test_inner_dyn(project, file_opt, credential_available, &mut boxed).await
}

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
        let empty_dir = tmp.0.join("empty-manifest-src");
        fs::create_dir_all(&empty_dir).unwrap();
        let manifest = archive::build_manifest(&empty_dir).unwrap();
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

#[tokio::test]
async fn w3c7_sync_test_unconfigured_and_local() {
    use crate::commands::sync_target_config::{save_config_file, SyncConfigFile};
    use crate::commands::sync_target_local::LocalFolderConfig;

    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    let tmp = TempDirGuard::new("w3c7-sync-test");
    let proj = tmp.0.join("proj");
    let local_dir = tmp.0.join("local-target");
    fs::create_dir_all(&proj).unwrap();
    fs::create_dir_all(&local_dir).unwrap();

    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&tmp.0).expect("grant tmp");

    // 1) Unconfigured project returns ok=false, reachable=false
    let uncfg = sync_test(proj.to_string_lossy().into_owned())
        .await
        .expect("unconfigured sync_test should return structured result");
    assert!(!uncfg.ok);
    assert!(!uncfg.reachable);
    assert!(
        uncfg.message.contains("not configured"),
        "{}",
        uncfg.message
    );

    // 2) Local target returns ok=true, reachable=true
    save_config_file(
        &proj,
        &SyncConfigFile {
            endpoint: "local".to_string(),
            root: String::new(),
            credential_ref: String::new(),
            enabled: true,
            github: None,
            local: Some(LocalFolderConfig {
                local_path: local_dir.to_string_lossy().into_owned(),
            }),
            schedule: None,
        },
    )
    .expect("save local config");
    let local_res = sync_test(proj.to_string_lossy().into_owned())
        .await
        .expect("local sync_test should succeed");
    assert!(local_res.ok);
    assert!(local_res.reachable);
}

#[cfg(unix)]
#[tokio::test]
async fn w3c7_unix_push_pull_stage_and_copy_dir_symlink_guards() {
    use std::os::unix::fs::{symlink, PermissionsExt};

    struct ModeRestore(PathBuf, u32);
    impl Drop for ModeRestore {
        fn drop(&mut self) {
            let _ = fs::set_permissions(&self.0, fs::Permissions::from_mode(self.1));
        }
    }

    let tmp = TempDirGuard::new("w3c7-unix");
    let proj = tmp.0.join("proj");
    let outside = tmp.0.join("outside");
    fs::create_dir_all(&proj).unwrap();
    fs::create_dir_all(&outside).unwrap();
    fs::write(outside.join("book.zip"), b"payload").unwrap();

    // 1) push_impl with artifact inside project behind symlink ancestor (L537)
    symlink(&outside, proj.join("sym-art")).unwrap();
    let target = NoopTarget::new();
    let err_push = push_impl(
        &target,
        &proj,
        &proj.join("sym-art/book.zip"),
        "dev1",
        "20261221-020001",
    )
    .await
    .expect_err("symlink ancestor artifact must fail push");
    assert!(
        err_push.to_ascii_lowercase().contains("symlink"),
        "unexpected push err: {err_push}"
    );

    // 2) copy_dir rejects symlink subdir inside `to` matching `from` subdir (L1095)
    let from = tmp.0.join("from");
    let to = tmp.0.join("to");
    fs::create_dir_all(from.join("sub")).unwrap();
    fs::write(from.join("sub/a.bin"), b"abc").unwrap();
    fs::create_dir_all(&to).unwrap();
    symlink(&outside, to.join("sub")).unwrap();
    let err_copy = copy_dir(&from, &to).expect_err("symlink dest subdir must fail copy_dir");
    assert!(
        err_copy.to_ascii_lowercase().contains("symlink"),
        "unexpected copy err: {err_copy}"
    );

    // 3) stage_verified_pull_blocks_dyn rejects symlink blocks dir (L875)
    let block_bytes = b"block-data".to_vec();
    let hash = archive::block_hash(&block_bytes);
    struct OneBlockTarget(Vec<u8>);
    impl SyncTarget for OneBlockTarget {
        async fn list(&self, _path: &str) -> Result<Vec<String>, String> {
            Ok(Vec::new())
        }
        async fn get(&self, _path: &str) -> Result<Vec<u8>, String> {
            Ok(self.0.clone())
        }
        async fn put(&self, _path: &str, _bytes: &[u8]) -> Result<(), String> {
            Ok(())
        }
    }
    let manifest = archive::ArchiveManifest {
        schema_version: archive::ARCHIVE_SCHEMA_VERSION,
        id: "b1".to_string(),
        version: "0.0.0-test".to_string(),
        created_at: "2026-12-21T00:00:00Z".to_string(),
        blocks: vec![archive::BlockRef {
            hash: hash.clone(),
            size: block_bytes.len() as u64,
        }],
        content_digest: "d1".to_string(),
    };
    let one = OneBlockTarget(block_bytes);
    let stage_sym = tmp.0.join("stage-sym");
    fs::create_dir_all(&stage_sym).unwrap();
    symlink(&outside, stage_sym.join(REMOTE_BLOCKS_DIR)).unwrap();
    let err_stage_sym = stage_verified_pull_blocks_dyn(&one, &stage_sym, "book/rev-1", &manifest)
        .await
        .expect_err("symlink blocks dir must fail staging");
    assert!(
        err_stage_sym.to_ascii_lowercase().contains("symlink"),
        "unexpected stage sym err: {err_stage_sym}"
    );

    // 4) stage_verified_pull_blocks_dyn fails writing into chmod 0o555 blocks dir (L880, root-proofed)
    let stage_ro = tmp.0.join("stage-ro");
    let blocks_ro = stage_ro.join(REMOTE_BLOCKS_DIR);
    fs::create_dir_all(&blocks_ro).unwrap();
    let orig = fs::metadata(&blocks_ro).unwrap().permissions().mode();
    let _restore = ModeRestore(blocks_ro.clone(), orig);
    fs::set_permissions(&blocks_ro, fs::Permissions::from_mode(0o555)).unwrap();
    if fs::write(blocks_ro.join(".probe"), b"x").is_err() {
        let err_ro = stage_verified_pull_blocks_dyn(&one, &stage_ro, "book/rev-1", &manifest)
            .await
            .expect_err("read-only blocks dir must fail staging");
        assert!(
            err_ro.contains("write pull staging failed"),
            "unexpected stage ro err: {err_ro}"
        );
    }
}

#[tokio::test]
async fn w3c8_push_control_char_put_callback_rm_manifest_pull_dirs_and_journal() {
    let tmp = TempDirGuard::new("w3c8-core");
    let proj = tmp.0.join("proj");
    fs::create_dir_all(proj.join(".novel")).unwrap();

    // 1) artifact_path containing '\n' rejected (L503-511)
    let noop = NoopTarget::new();
    let bad_path = proj.join("bad\nartifact.zip");
    let err_ctrl = push_impl(&noop, &proj, &bad_path, "dev1", "20261221-030001")
        .await
        .expect_err("control char in artifact_path must fail");
    assert!(err_ctrl.contains("control characters"), "{err_ctrl}");

    // 2) SyncTarget::put callback removes staged manifest.json -> L668-671 fails cleanly
    struct RemoveManifestOnPut(PathBuf);
    impl SyncTarget for RemoveManifestOnPut {
        async fn list(&self, _path: &str) -> Result<Vec<String>, String> {
            Ok(Vec::new())
        }
        async fn get(&self, _path: &str) -> Result<Vec<u8>, String> {
            Err("unexpected get".to_string())
        }
        async fn put(&self, _path: &str, _bytes: &[u8]) -> Result<(), String> {
            if let Ok(entries) = fs::read_dir(&self.0) {
                for entry in entries.flatten() {
                    let name = entry.file_name().to_string_lossy().to_string();
                    if name.starts_with(".sync-staging-") {
                        let _ = fs::remove_file(entry.path().join(REMOTE_MANIFEST_FILE));
                    }
                }
            }
            Ok(())
        }
    }
    let art = tmp.0.join("rm-manifest.zip");
    fs::write(&art, b"payload-for-manifest-delete").unwrap();
    let rm_target = RemoveManifestOnPut(proj.clone());
    let err_rm_m = push_impl(&rm_target, &proj, &art, "dev1", "20261221-030002")
        .await
        .expect_err("deleted staged manifest must fail push");
    assert!(
        err_rm_m.contains("read staged manifest failed"),
        "{err_rm_m}"
    );

    // 3) file/stage path conflict on stage_verified_pull_blocks_dyn (L853)
    let file_as_stage = tmp.0.join("stage-is-file");
    fs::write(&file_as_stage, b"not-a-dir").unwrap();
    let empty_manifest = archive::ArchiveManifest {
        schema_version: archive::ARCHIVE_SCHEMA_VERSION,
        id: "d1".to_string(),
        version: "0.0.0-test".to_string(),
        created_at: "2026-12-21T00:00:00Z".to_string(),
        blocks: vec![],
        content_digest: "d1".to_string(),
    };
    let err_stage_file =
        stage_verified_pull_blocks_dyn(&noop, &file_as_stage, "book/rev-1", &empty_manifest)
            .await
            .expect_err("file blocking pull staging must fail");
    assert!(
        err_stage_file.contains("create pull staging failed"),
        "{err_stage_file}"
    );

    // 4) .novel/snapshots is a regular file -> prepare_pull_commit_dir fails (L906-907)
    let snap_file_proj = tmp.0.join("snap-file-proj");
    fs::create_dir_all(snap_file_proj.join(".novel")).unwrap();
    fs::write(snap_file_proj.join(".novel/snapshots"), b"blocker").unwrap();
    let empty_stage = tmp.0.join("empty-stage");
    fs::create_dir_all(&empty_stage).unwrap();
    let manifest_bytes = serde_json::to_vec(&empty_manifest).unwrap();
    let snap_target = snap_file_proj.join(".novel/snapshots/remote-book-rev-1");
    let snap_manifest = snap_target.join(REMOTE_MANIFEST_FILE);
    let ctx_snap_file = PullCommitCtx {
        project_path: &snap_file_proj,
        remote_staging: &empty_stage,
        manifest_id: "book",
        remote_revision: 1,
        manifest: &empty_manifest,
        manifest_bytes: &manifest_bytes,
        device_id: "dev1",
        timestamp: "20261221-030003",
        base_rev: None,
        base_content_hash: None,
        elapsed_ms: 1,
    };
    let err_snap_file =
        prepare_pull_commit_dir(&ctx_snap_file, &snap_target, &snap_manifest, "snapshot")
            .expect_err("file .novel/snapshots must fail create_dir_all");
    assert!(
        err_snap_file.contains("create snapshot dir failed"),
        "{err_snap_file}"
    );

    // 5) conflict_dir/manifest.json and snapshot_dir/manifest.json as directories -> EISDIR (L978-979, L1000-1001)
    let mdir_proj = tmp.0.join("manifest-dir-proj");
    fs::create_dir_all(
        mdir_proj
            .join(".novel")
            .join(".conflict-w3c8")
            .join(REMOTE_MANIFEST_FILE),
    )
    .unwrap();
    fs::create_dir_all(
        mdir_proj
            .join(".novel/snapshots/remote-book-rev-1")
            .join(REMOTE_MANIFEST_FILE),
    )
    .unwrap();
    let ctx_mdir = PullCommitCtx {
        project_path: &mdir_proj,
        remote_staging: &empty_stage,
        manifest_id: "book",
        remote_revision: 1,
        manifest: &empty_manifest,
        manifest_bytes: &manifest_bytes,
        device_id: "dev1",
        timestamp: "20261221-030004",
        base_rev: None,
        base_content_hash: None,
        elapsed_ms: 1,
    };
    let err_conflict_mdir = commit_pull_decision(
        &ctx_mdir,
        PullDecision::KeepBoth {
            conflict_name: ".conflict-w3c8".to_string(),
        },
    )
    .expect_err("directory conflict manifest.json must fail write");
    assert!(
        err_conflict_mdir.contains("write conflict manifest failed"),
        "{err_conflict_mdir}"
    );

    let err_snap_mdir = commit_pull_decision(&ctx_mdir, PullDecision::Apply)
        .expect_err("directory snapshot manifest.json must fail write");
    assert!(
        err_snap_mdir.contains("write snapshot manifest failed"),
        "{err_snap_mdir}"
    );

    // 6) .novel/sync-journal.jsonl is a directory -> RefuseStale fails at L950
    let jdir_proj = tmp.0.join("refuse-jdir-proj");
    fs::create_dir_all(jdir_proj.join(SYNC_JOURNAL_FILE)).unwrap();
    let ctx_jdir = PullCommitCtx {
        project_path: &jdir_proj,
        remote_staging: &empty_stage,
        manifest_id: "book",
        remote_revision: 1,
        manifest: &empty_manifest,
        manifest_bytes: &manifest_bytes,
        device_id: "dev1",
        timestamp: "20261221-030005",
        base_rev: None,
        base_content_hash: None,
        elapsed_ms: 1,
    };
    let err_refuse_jdir = commit_pull_decision(
        &ctx_jdir,
        PullDecision::RefuseStale {
            local: 2,
            remote: 1,
        },
    )
    .expect_err("directory sync-journal.jsonl must fail RefuseStale journal append");
    assert!(!err_refuse_jdir.is_empty());
}

#[tokio::test]
async fn w3c8_strict_fs_scope_denies_sync_commands_and_configured_targets() {
    use crate::commands::sync_target_config::{save_config_file, SyncConfigFile};
    use crate::commands::sync_target_local::LocalFolderConfig;

    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    crate::app_lock::__set_unlocked_for_test(true);

    let tmp = TempDirGuard::new("w3c8-scope");
    let proj = tmp.0.join("proj");
    fs::create_dir_all(&proj).unwrap();
    let art = proj.join("book.zip");
    fs::write(&art, b"zip-data").unwrap();

    #[cfg(windows)]
    let denied_dir = PathBuf::from(r"C:\Windows\nb-w3c8-sync-denied");
    #[cfg(not(windows))]
    let denied_dir = PathBuf::from("/etc/nb-w3c8-sync-denied");
    let denied_str = denied_dir.to_string_lossy().into_owned();
    let denied_art = denied_dir.join("book.zip").to_string_lossy().into_owned();

    // Grant only `proj`, leaving `denied_dir` strictly outside FsScope.
    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&proj).expect("grant proj only");

    let cfg = SyncConfigFile {
        endpoint: LOCAL_ENDPOINT.to_string(),
        root: String::new(),
        credential_ref: String::new(),
        enabled: true,
        github: None,
        local: Some(LocalFolderConfig {
            local_path: denied_str.clone(),
        }),
        schedule: None,
    };

    // 1) Tauri commands reject ungranted project_path
    let assert_scope_err = |label: &str, err: String| {
        assert!(
            err.contains("FS_SCOPE_DENIED")
                || err.contains("outside")
                || err.contains("system")
                || err.contains("protected")
                || err.contains("workspace root"),
            "{label} unexpected err: {err}"
        );
    };

    assert_scope_err(
        "sync_configure",
        sync_configure(denied_str.clone(), cfg.clone())
            .await
            .expect_err("sync_configure must deny outside scope"),
    );
    assert_scope_err(
        "sync_conflicts",
        sync_conflicts(denied_str.clone())
            .await
            .expect_err("sync_conflicts must deny outside scope"),
    );
    assert_scope_err(
        "sync_batches",
        sync_batches(denied_str.clone())
            .await
            .expect_err("sync_batches must deny outside scope"),
    );
    assert_scope_err(
        "sync_apply_per_item_decision",
        sync_apply_per_item_decision(
            denied_str.clone(),
            "book".to_string(),
            1,
            "conflict".to_string(),
            "20261221-030010".to_string(),
            "dev1".to_string(),
            "tester".to_string(),
            Vec::new(),
        )
        .await
        .expect_err("sync_apply_per_item_decision must deny outside scope"),
    );
    assert_scope_err(
        "sync_push",
        sync_push(denied_str.clone(), denied_art, "dev1".to_string())
            .await
            .expect_err("sync_push must deny outside scope"),
    );
    assert_scope_err(
        "sync_pull",
        sync_pull(denied_str, "book".to_string(), "dev1".to_string())
            .await
            .expect_err("sync_pull must deny outside scope"),
    );

    // 2) push_configured / pull_configured reject local target outside FsScope
    save_config_file(&proj, &cfg).expect("save config pointing outside scope");
    assert_scope_err(
        "push_configured",
        push_configured(&proj, &art, "dev1", "20261221-030011")
            .await
            .expect_err("push_configured must deny ungranted local target"),
    );
    assert_scope_err(
        "pull_configured",
        pull_configured(&proj, "book", "dev1", "20261221-030012")
            .await
            .expect_err("pull_configured must deny ungranted local target"),
    );
}

#[tokio::test]
async fn w3c10_sync_test_inner_and_configured_with_branches() {
    use crate::commands::sync_target_config::{save_config_file, SyncConfigFile};
    use crate::commands::sync_target_local::LocalFolderConfig;

    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    let tmp = TempDirGuard::new("w3c10-inner");
    let proj = tmp.0.join("proj");
    let local_dir = tmp.0.join("local");
    fs::create_dir_all(&proj).unwrap();
    fs::create_dir_all(&local_dir).unwrap();
    crate::fs_scope::init_app_dirs(crate::fs_scope::AppDirs::default());
    crate::fs_scope::grant_dir_subtree(&tmp.0).expect("grant tmp");

    let webdav_file = SyncConfigFile {
        endpoint: "https://dav.example/dav".to_string(),
        root: "backup".to_string(),
        credential_ref: "nb:webdav:w3c10".to_string(),
        enabled: true,
        github: None,
        local: None,
        schedule: None,
    };

    // L402: endpoint=local without local block.
    let err_local = sync_test_inner(
        &proj,
        Some(SyncConfigFile {
            endpoint: LOCAL_ENDPOINT.to_string(),
            root: String::new(),
            credential_ref: String::new(),
            enabled: true,
            github: None,
            local: None,
            schedule: None,
        }),
        true,
        |_| async { Ok(vec![]) },
    )
    .await
    .expect_err("local without block must fail");
    assert!(err_local.contains("requires a local block"), "{err_local}");

    // L409: endpoint=github without github block.
    let err_gh = sync_test_inner(
        &proj,
        Some(SyncConfigFile {
            endpoint: "github".to_string(),
            root: String::new(),
            credential_ref: "nb:github:w3c10".to_string(),
            enabled: true,
            github: None,
            local: None,
            schedule: None,
        }),
        true,
        |_| async { Ok(vec![]) },
    )
    .await
    .expect_err("github without block must fail");
    assert!(err_gh.contains("requires a github block"), "{err_gh}");

    // L415-420: WebDAV credential_available=false.
    let no_cred = sync_test_inner(&proj, Some(webdav_file.clone()), false, |_| async {
        panic!("must not call list_webdav without credential")
    })
    .await
    .expect("missing credential returns structured result");
    assert!(!no_cred.ok && !no_cred.reachable && !no_cred.credential_available);
    assert!(
        no_cred.message.contains("credential store unavailable"),
        "{}",
        no_cred.message
    );

    // L422-428: WebDAV credential_available=true -> Ok & Err.
    let ok_res = sync_test_inner(&proj, Some(webdav_file.clone()), true, |_| async {
        Ok(vec!["a".to_string(), "b".to_string()])
    })
    .await
    .expect("webdav ok");
    assert!(ok_res.ok && ok_res.reachable && ok_res.object_count == 2);

    let err_res = sync_test_inner(&proj, Some(webdav_file), true, |_| async {
        Err("injected dav err".to_string())
    })
    .await
    .expect("webdav err returns structured result");
    assert!(!err_res.ok && !err_res.reachable && err_res.message == "injected dav err");

    // push_configured_with / pull_configured_with: build Err and non-Local WebDAV branch.
    save_config_file(
        &proj,
        &SyncConfigFile {
            endpoint: LOCAL_ENDPOINT.to_string(),
            root: String::new(),
            credential_ref: String::new(),
            enabled: true,
            github: None,
            local: Some(LocalFolderConfig {
                local_path: local_dir.to_string_lossy().into_owned(),
            }),
            schedule: None,
        },
    )
    .expect("save config");

    let missing_art = tmp.0.join("missing.zip");
    let e_push_b = push_configured_with(&proj, &missing_art, "dev1", "20261221-040001", |_, _| {
        Err("injected build push".to_string())
    })
    .await
    .expect_err("push build err must propagate");
    assert!(e_push_b.contains("injected build push"), "{e_push_b}");

    let e_pull_b = pull_configured_with(&proj, "book", "dev1", "20261221-040002", |_, _| {
        Err("injected build pull".to_string())
    })
    .await
    .expect_err("pull build err must propagate");
    assert!(e_pull_b.contains("injected build pull"), "{e_pull_b}");

    let e_push_dav =
        push_configured_with(&proj, &missing_art, "dev1", "20261221-040003", |_, _| {
            Ok(ConfiguredTarget::WebDav(WebDavTarget::new(
                "https://dav.example/dav",
                "root",
                "nb:webdav:w3c10",
            )))
        })
        .await
        .expect_err("missing artifact fails before network");
    assert!(e_push_dav.contains("not found"), "{e_push_dav}");

    let e_pull_dav = pull_configured_with(&proj, "../bad", "dev1", "20261221-040004", |_, _| {
        Ok(ConfiguredTarget::WebDav(WebDavTarget::new(
            "https://dav.example/dav",
            "root",
            "nb:webdav:w3c10",
        )))
    })
    .await
    .expect_err("bad manifest_id fails before network");
    assert!(!e_pull_dav.is_empty());
}
