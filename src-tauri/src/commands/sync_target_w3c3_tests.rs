// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use std::collections::VecDeque;
use std::sync::Mutex;

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-sync-w3c3-{tag}-{}-{}",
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

type MockRes<T> = Result<T, String>;

struct ScriptedSyncTarget {
    lists: Mutex<VecDeque<MockRes<Vec<String>>>>,
    gets: Mutex<VecDeque<MockRes<Vec<u8>>>>,
    puts: Mutex<VecDeque<MockRes<()>>>,
    stored: Mutex<BTreeMap<String, Vec<u8>>>,
}

impl ScriptedSyncTarget {
    fn new() -> Self {
        Self {
            lists: Mutex::new(VecDeque::new()),
            gets: Mutex::new(VecDeque::new()),
            puts: Mutex::new(VecDeque::new()),
            stored: Mutex::new(BTreeMap::new()),
        }
    }

    fn push_list(&self, res: MockRes<Vec<String>>) {
        self.lists.lock().unwrap().push_back(res);
    }

    fn push_get(&self, res: MockRes<Vec<u8>>) {
        self.gets.lock().unwrap().push_back(res);
    }

    fn push_put(&self, res: MockRes<()>) {
        self.puts.lock().unwrap().push_back(res);
    }

    fn get_stored(&self, key: &str) -> Option<Vec<u8>> {
        self.stored.lock().unwrap().get(key).cloned()
    }
}

impl SyncTarget for ScriptedSyncTarget {
    async fn list(&self, path: &str) -> Result<Vec<String>, String> {
        if let Some(res) = self.lists.lock().unwrap().pop_front() {
            return res;
        }
        Ok(self
            .stored
            .lock()
            .unwrap()
            .keys()
            .filter(|k| path.is_empty() || k.starts_with(path))
            .cloned()
            .collect())
    }

    async fn get(&self, path: &str) -> Result<Vec<u8>, String> {
        if let Some(res) = self.gets.lock().unwrap().pop_front() {
            return res;
        }
        self.stored
            .lock()
            .unwrap()
            .get(path)
            .cloned()
            .ok_or_else(|| format!("mock missing: {path}"))
    }

    async fn put(&self, path: &str, bytes: &[u8]) -> Result<(), String> {
        if let Some(res) = self.puts.lock().unwrap().pop_front() {
            return res;
        }
        self.stored
            .lock()
            .unwrap()
            .insert(path.to_string(), bytes.to_vec());
        Ok(())
    }
}

#[test]
fn w3c3_sync_test_webdav_and_configured_build_target_errors() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    crate::app_lock::__set_unlocked_for_test(true);
    let tmp = TempDirGuard::new("webdav-test");
    let proj = tmp.0.join("proj");
    fs::create_dir_all(proj.join(".novel")).unwrap();
    let proj_str = proj.to_string_lossy().to_string();
    let art = tmp.0.join("export.zip");
    fs::write(&art, b"zip-payload").unwrap();

    crate::fs_scope::with_test_scope_override(false, None, || {
        tauri::async_runtime::block_on(async {
            // 1) WebDAV sync_test 路径（凭据库可用或不可用都必须返回 Ok(SyncTestResult { ok: false, .. })）
            let dav_cfg = SyncConfigFile {
                endpoint: "https://webdav.example.invalid/dav".to_string(),
                root: "backup".to_string(),
                credential_ref: "nb:webdav:w3c3".to_string(),
                enabled: true,
                github: None,
                local: None,
                schedule: None,
            };
            sync_configure(proj_str.clone(), dav_cfg)
                .await
                .expect("save webdav config");
            let test_res = sync_test(proj_str.clone())
                .await
                .expect("webdav sync_test returns result");
            assert!(!test_res.ok);
            assert_eq!(test_res.endpoint, "https://webdav.example.invalid/dav");
            assert_eq!(test_res.root, "backup");
            assert!(!test_res.message.is_empty());

            // 2) push_configured / pull_configured：缺少 local 块导致 build_target 失败
            let bad_local_json = serde_json::json!({
                "endpoint": "local",
                "root": "",
                "credential_ref": "",
                "enabled": true
            });
            fs::create_dir_all(proj.join(".niko-buddy")).unwrap();
            fs::write(
                proj.join(SYNC_CONFIG_FILE),
                serde_json::to_vec(&bad_local_json).unwrap(),
            )
            .unwrap();
            assert!(push_configured(&proj, &art, "dev1", "20260101-000001")
                .await
                .is_err());
            assert!(pull_configured(&proj, "export", "dev1", "20260101-000002")
                .await
                .is_err());

            // 3) sync_configure 缺少 local 块
            let missing_local = SyncConfigFile {
                endpoint: LOCAL_ENDPOINT.to_string(),
                root: String::new(),
                credential_ref: String::new(),
                enabled: true,
                github: None,
                local: None,
                schedule: None,
            };
            assert!(sync_configure(proj_str.clone(), missing_local)
                .await
                .is_err());

            // 4) sync_configure 非法 local 配置（相对路径）
            let bad_local = SyncConfigFile {
                endpoint: LOCAL_ENDPOINT.to_string(),
                root: String::new(),
                credential_ref: String::new(),
                enabled: true,
                github: None,
                local: Some(LocalFolderConfig {
                    local_path: "relative/not-abs".to_string(),
                }),
                schedule: None,
            };
            assert!(sync_configure(proj_str.clone(), bad_local).await.is_err());

            // 5) sync_test 缺失 github / local 块
            let bad_gh_json = serde_json::json!({
                "endpoint": "github",
                "root": "",
                "credential_ref": "nb:github:acct",
                "enabled": true
            });
            fs::write(
                proj.join(SYNC_CONFIG_FILE),
                serde_json::to_vec(&bad_gh_json).unwrap(),
            )
            .unwrap();
            assert!(sync_test(proj_str.clone()).await.is_err());
        });
    });
}

#[test]
fn w3c3_dyn_dispatch_push_pull_manifest_journal_and_rollback_errors() {
    let tmp = TempDirGuard::new("dyn-errs");
    let proj = tmp.0.join("proj");
    fs::create_dir_all(proj.join(".novel")).unwrap();
    let art = tmp.0.join("book.zip");
    fs::write(&art, b"sync-w3c3-archive-data-0123456789").unwrap();

    tauri::async_runtime::block_on(async {
        let target = ScriptedSyncTarget::new();

        // 1) push_impl: 非法 manifest_id（尾随空白，Windows/Linux 均可创建文件）与无 file_name 路径
        let bad_stem = tmp.0.join("bad .zip");
        fs::write(&bad_stem, b"x").unwrap();
        assert!(
            push_impl(&target, &proj, &bad_stem, "dev1", "20260101-010000")
                .await
                .is_err()
        );
        assert!(
            push_impl(&target, &proj, Path::new("/"), "dev1", "20260101-010001")
                .await
                .is_err()
        );

        // 2) push_impl 经 SyncTargetDyn 正常推送
        let pushed = push_impl(&target, &proj, &art, "dev1", "20260101-010002")
            .await
            .expect("dyn push ok");
        assert!(!pushed.unchanged);
        assert_eq!(pushed.revision, 1);

        // 3) 重复推送同内容：unchanged=true
        let again = push_impl(&target, &proj, &art, "dev1", "20260101-010003")
            .await
            .expect("dyn push unchanged");
        assert!(again.unchanged);

        // 4) push_staged: put block 失败与 put manifest 失败
        fs::write(&art, b"sync-w3c3-archive-data-changed-v2").unwrap();
        target.push_put(Err("w3c3 block put boom".to_string()));
        assert!(
            push_impl_dyn(&target, &proj, &art, "dev1", "20260101-010004")
                .await
                .unwrap_err()
                .contains("w3c3 block put boom")
        );

        target.push_put(Ok(()));
        target.push_put(Err("w3c3 manifest put boom".to_string()));
        assert!(
            push_impl_dyn(&target, &proj, &art, "dev1", "20260101-010005")
                .await
                .unwrap_err()
                .contains("w3c3 manifest put boom")
        );

        // 5) push_staged: 写 journal 失败（把 journal 路径替换为目录）
        let proj_bad_journal = tmp.0.join("proj_bad_journal");
        fs::create_dir_all(proj_bad_journal.join(SYNC_JOURNAL_FILE)).unwrap();
        let target_j = ScriptedSyncTarget::new();
        assert!(push_impl_dyn(
            &target_j,
            &proj_bad_journal,
            &art,
            "dev1",
            "20260101-010006"
        )
        .await
        .is_err());

        // 6) pull_impl: journal 损坏导致 try_local_state 错误
        let manifest_key = format!("{}/{REMOTE_MANIFEST_FILE}", pushed.remote_prefix);
        let manifest_bytes = target.get_stored(&manifest_key).expect("stored manifest");
        let manifest: archive::ArchiveManifest =
            serde_json::from_slice(&manifest_bytes).expect("parse manifest");

        let proj_corrupt = tmp.0.join("proj_corrupt");
        fs::create_dir_all(proj_corrupt.join(".novel")).unwrap();
        fs::write(proj_corrupt.join(SYNC_JOURNAL_FILE), b"{not-jsonl\n").unwrap();
        target.push_list(Ok(vec![manifest_key.clone()]));
        target.push_get(Ok(manifest_bytes.clone()));
        assert!(
            pull_impl_dyn(&target, &proj_corrupt, "book", "dev2", "20260101-010007")
                .await
                .is_err()
        );

        // 7) pull_impl: `.novel/snapshots` 是普通文件 -> check_snapshot_dir_present 错误
        let proj_snap_file = tmp.0.join("proj_snap_file");
        fs::create_dir_all(proj_snap_file.join(".novel")).unwrap();
        fs::write(proj_snap_file.join(".novel/snapshots"), b"not-a-dir").unwrap();
        target.push_list(Ok(vec![manifest_key.clone()]));
        target.push_get(Ok(manifest_bytes.clone()));
        assert!(
            pull_impl_dyn(&target, &proj_snap_file, "book", "dev2", "20260101-010008")
                .await
                .is_err()
        );

        // 8) stage_verified_pull_blocks_dyn: 非法 block hash / get block 失败 / hash 校验失败
        let staging = tmp.0.join("pull_stage");
        let mut bad_hash_manifest = manifest.clone();
        bad_hash_manifest.blocks[0].hash = "../escape".to_string();
        assert!(stage_verified_pull_blocks_dyn(
            &target,
            &staging,
            &pushed.remote_prefix,
            &bad_hash_manifest
        )
        .await
        .is_err());

        target.push_get(Err("w3c3 pull block fail".to_string()));
        assert!(stage_verified_pull_blocks_dyn(
            &target,
            &staging,
            &pushed.remote_prefix,
            &manifest
        )
        .await
        .unwrap_err()
        .contains("w3c3 pull block fail"));

        target.push_get(Ok(b"tampered".to_vec()));
        assert!(stage_verified_pull_blocks_dyn(
            &target,
            &staging,
            &pushed.remote_prefix,
            &manifest
        )
        .await
        .unwrap_err()
        .contains("failed hash verification"));

        // 9) pull_impl_dyn 完整 Apply + 二次拉取 unchanged + RefuseStale + KeepBoth
        let proj_pull = tmp.0.join("proj_pull");
        fs::create_dir_all(proj_pull.join(".novel")).unwrap();
        let applied = pull_impl(&target, &proj_pull, "book", "dev2", "20260101-010009")
            .await
            .expect("pull apply ok");
        assert_eq!(applied.decision, "apply");
        assert!(applied.snapshot_dir.is_some());

        let unchanged = pull_impl(&target, &proj_pull, "book", "dev2", "20260101-010010")
            .await
            .expect("pull unchanged ok");
        assert_eq!(unchanged.decision, "unchanged");

        // commit_pull_decision: RefuseStale / KeepBoth / Apply 写入错误路径
        let dummy_stage = tmp.0.join("dummy_stage");
        fs::create_dir_all(&dummy_stage).unwrap();
        fs::write(dummy_stage.join("file.bin"), b"ok").unwrap();
        let ctx_bad = PullCommitCtx {
            project_path: &proj_snap_file,
            remote_staging: &dummy_stage,
            manifest_id: "book",
            remote_revision: 2,
            manifest: &manifest,
            manifest_bytes: &manifest_bytes,
            device_id: "dev2",
            timestamp: "20260101-010011",
            base_rev: Some(1),
            base_content_hash: Some(manifest.content_digest.clone()),
            elapsed_ms: 1,
        };
        assert!(commit_pull_decision(&ctx_bad, PullDecision::Apply).is_err());

        let bad_conflict_dir = proj_pull.join(".novel/.conflict-bad-1");
        fs::write(&bad_conflict_dir, b"file-blocks-dir").unwrap();
        let ctx_conflict_err = PullCommitCtx {
            project_path: &proj_pull,
            remote_staging: &dummy_stage,
            manifest_id: "book",
            remote_revision: 1,
            manifest: &manifest,
            manifest_bytes: &manifest_bytes,
            device_id: "dev2",
            timestamp: "20260101-010012",
            base_rev: None,
            base_content_hash: None,
            elapsed_ms: 1,
        };
        assert!(commit_pull_decision(
            &ctx_conflict_err,
            PullDecision::KeepBoth {
                conflict_name: ".conflict-bad-1".to_string(),
            }
        )
        .is_err());

        let refused = commit_pull_decision(
            &ctx_conflict_err,
            PullDecision::RefuseStale {
                local: 5,
                remote: 1,
            },
        )
        .expect("refuse stale ok");
        assert_eq!(refused.decision, "refuse_stale");

        // 10) RefuseStale journal 错误（journal 路径是目录）
        let ctx_refuse_err = PullCommitCtx {
            project_path: &proj_bad_journal,
            remote_staging: &dummy_stage,
            manifest_id: "book",
            remote_revision: 1,
            manifest: &manifest,
            manifest_bytes: &manifest_bytes,
            device_id: "dev2",
            timestamp: "20260101-010013",
            base_rev: None,
            base_content_hash: None,
            elapsed_ms: 1,
        };
        assert!(commit_pull_decision(
            &ctx_refuse_err,
            PullDecision::RefuseStale {
                local: 5,
                remote: 1
            }
        )
        .is_err());
    });
}

#[cfg(unix)]
#[test]
fn w3c3_push_and_copy_dir_reject_symlinks_unix() {
    let tmp = TempDirGuard::new("symlink-unix");
    let proj = tmp.0.join("proj");
    let real_dir = tmp.0.join("real_dir");
    fs::create_dir_all(proj.join(".novel")).unwrap();
    fs::create_dir_all(&real_dir).unwrap();
    let real_art = real_dir.join("chapter.zip");
    fs::write(&real_art, b"payload").unwrap();

    // 项目内符号链接父目录 -> push_impl 拒绝 ancestor symlink
    let link_dir = proj.join("linked_exports");
    std::os::unix::fs::symlink(&real_dir, &link_dir).unwrap();
    let via_link = link_dir.join("chapter.zip");
    let target = ScriptedSyncTarget::new();
    tauri::async_runtime::block_on(async {
        let err = push_impl(&target, &proj, &via_link, "dev1", "20260101-020000")
            .await
            .expect_err("ancestor symlink inside project must fail");
        assert!(err.to_ascii_lowercase().contains("symlink"), "{err}");
    });

    // copy_dir: 目标侧含符号链接父目录被拒绝
    let src = tmp.0.join("src");
    fs::create_dir_all(src.join("sub")).unwrap();
    fs::write(src.join("sub/a.bin"), b"123").unwrap();
    let dst = tmp.0.join("dst");
    fs::create_dir_all(&dst).unwrap();
    let dst_real = tmp.0.join("dst_real");
    fs::create_dir_all(&dst_real).unwrap();
    std::os::unix::fs::symlink(&dst_real, dst.join("sub")).unwrap();
    assert!(copy_dir(&src, &dst).is_err());
}
