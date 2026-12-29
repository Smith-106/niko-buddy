use super::*;
use crate::commands::sync_target_config::assert_artifact_outside_protected_data_zone;
use crate::commands::sync_target_local::assert_sync_path_chain_has_no_symlink;

struct TempDirGuard {
    root: PathBuf,
    junctions: Vec<PathBuf>,
}

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let root = std::env::temp_dir().join(format!(
            "nb-w30-synctarget-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&root).expect("create temp root");
        Self {
            root,
            junctions: Vec::new(),
        }
    }

    #[cfg(any(windows, unix))]
    fn make_junction(&mut self, rel_link: &str, target: &Path) -> Option<PathBuf> {
        let link = self.root.join(rel_link);
        if let Some(parent) = link.parent() {
            fs::create_dir_all(parent).ok()?;
        }
        #[cfg(windows)]
        let ok = std::process::Command::new("cmd")
            .args([
                "/C",
                "mklink",
                "/J",
                &link.to_string_lossy(),
                &target.to_string_lossy(),
            ])
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false);
        #[cfg(unix)]
        let ok = std::os::unix::fs::symlink(target, &link).is_ok();
        if ok {
            self.junctions.push(link.clone());
            Some(link)
        } else {
            None
        }
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        for j in self.junctions.iter().rev() {
            #[cfg(windows)]
            let _ = fs::remove_dir(j);
            #[cfg(not(windows))]
            let _ = fs::remove_file(j);
        }
        let _ = fs::remove_dir_all(&self.root);
    }
}

struct W30MemoryTarget {
    objects: std::sync::Mutex<BTreeMap<String, Vec<u8>>>,
}

impl W30MemoryTarget {
    fn new() -> Self {
        Self {
            objects: std::sync::Mutex::new(BTreeMap::new()),
        }
    }
}

impl SyncTarget for W30MemoryTarget {
    async fn list(&self, path: &str) -> Result<Vec<String>, String> {
        let guard = self.objects.lock().unwrap();
        Ok(guard
            .keys()
            .filter(|k| path.is_empty() || k.starts_with(path))
            .cloned()
            .collect())
    }

    async fn get(&self, path: &str) -> Result<Vec<u8>, String> {
        let guard = self.objects.lock().unwrap();
        guard
            .get(path)
            .cloned()
            .ok_or_else(|| format!("[w30] missing object {path}"))
    }

    async fn put(&self, path: &str, bytes: &[u8]) -> Result<(), String> {
        assert_remote_key_allowed(path)?;
        self.objects
            .lock()
            .unwrap()
            .insert(path.to_string(), bytes.to_vec());
        Ok(())
    }
}

#[test]
fn all_nine_commands_full_unlocked_local_lifecycle() {
    let tmp = TempDirGuard::new("lifecycle");
    let proj = tmp.root.join("NovelProj");
    let paired = tmp.root.join("PairedSync");
    let exports = tmp.root.join("Exports");
    fs::create_dir_all(&proj).expect("create proj");
    fs::create_dir_all(&paired).expect("create paired");
    fs::create_dir_all(&exports).expect("create exports");

    let artifact = exports.join("novel-bundle.zip");
    fs::write(&artifact, b"PK\x03\x04w30-sync-artifact-payload").expect("write artifact");

    let proj_str = proj.to_string_lossy().to_string();
    let art_str = artifact.to_string_lossy().to_string();

    crate::fs_scope::with_test_scope_override(false, None, || {
        tauri::async_runtime::block_on(async {
            // 1) 未配置时读取配置与连接测试。
            let read0 = sync_config_read(proj_str.clone())
                .await
                .expect("read unconfigured");
            assert!(read0.is_none());

            let test0 = sync_test(proj_str.clone())
                .await
                .expect("test unconfigured");
            assert!(!test0.ok);
            assert!(
                test0.message.contains("not configured"),
                "{}",
                test0.message
            );

            // 2) endpoint=local 缺少 local 块时配置期拒绝。
            let missing_local_cfg = SyncConfigFile {
                endpoint: LOCAL_ENDPOINT.to_string(),
                root: String::new(),
                credential_ref: String::new(),
                enabled: true,
                github: None,
                local: None,
                schedule: None,
            };
            let err_cfg = sync_configure(proj_str.clone(), missing_local_cfg)
                .await
                .expect_err("missing local block must error");
            assert!(err_cfg.contains("requires a local block"), "got: {err_cfg}");

            // 3) 写入合法本地目标配置并读回校验。
            let valid_cfg = SyncConfigFile {
                endpoint: LOCAL_ENDPOINT.to_string(),
                root: String::new(),
                credential_ref: String::new(),
                enabled: true,
                github: None,
                local: Some(LocalFolderConfig {
                    local_path: paired.to_string_lossy().to_string(),
                }),
                schedule: None,
            };
            sync_configure(proj_str.clone(), valid_cfg)
                .await
                .expect("configure local target");

            let read1 = sync_config_read(proj_str.clone())
                .await
                .expect("read configured")
                .expect("some config");
            assert!(read1.is_local());
            assert!(read1.enabled);

            // 4) 本地目标连接测试与状态查询。
            let test1 = sync_test(proj_str.clone()).await.expect("test local");
            assert!(test1.ok, "expected local ok: {:?}", test1);

            let status = sync_status(proj_str.clone()).await.expect("status");
            assert!(status.configured);
            assert!(status.enabled);

            // 5) 首次推送与重复推送（unchanged）。
            let push1 = sync_push(proj_str.clone(), art_str.clone(), "dev-w30".into())
                .await
                .expect("first push");
            assert_eq!(push1.manifest_id, "novel-bundle");
            assert_eq!(push1.revision, 1);
            assert!(!push1.unchanged);

            let push2 = sync_push(proj_str.clone(), art_str.clone(), "dev-w30".into())
                .await
                .expect("second push unchanged");
            assert!(push2.unchanged);

            // 6) 首次拉取落盘快照（apply），再次拉取命中已快照（unchanged）。
            let pull1 = sync_pull(
                proj_str.clone(),
                push1.manifest_id.clone(),
                "dev-w30".into(),
            )
            .await
            .expect("first pull");
            assert_eq!(pull1.decision, "apply");
            assert!(pull1.snapshot_dir.is_some());

            let pull2 = sync_pull(
                proj_str.clone(),
                push1.manifest_id.clone(),
                "dev-w30".into(),
            )
            .await
            .expect("second pull unchanged");
            assert_eq!(pull2.decision, "unchanged");

            // 7) 冲突列表为空、批次明细包含 push 与 pull 记录。
            let conflicts = sync_conflicts(proj_str.clone()).await.expect("conflicts");
            assert!(conflicts.is_empty());

            let batches = sync_batches(proj_str.clone()).await.expect("batches");
            assert!(
                batches.len() >= 2,
                "expected push+pull batches: {batches:?}"
            );

            // 8) 空逐项裁决被命令层拒绝并返回明确错误。
            let err_empty_items = sync_apply_per_item_decision(
                proj_str.clone(),
                push1.manifest_id.clone(),
                1,
                "pull".into(),
                batches[0].ts.clone(),
                "dev-w30".into(),
                "tester".into(),
                vec![],
            )
            .await
            .expect_err("empty per-item decision should be rejected");
            assert!(
                err_empty_items.contains("no per-item decisions supplied"),
                "got: {err_empty_items}"
            );
        });
    });
}

#[test]
fn build_target_variants_and_configured_target_forwarding() {
    let tmp = TempDirGuard::new("build-target");
    let proj = tmp.root.join("Proj");
    let local_dir = tmp.root.join("LocalStore");
    fs::create_dir_all(&proj).expect("proj");
    fs::create_dir_all(&local_dir).expect("local");

    // 1) local 缺少 local 块。
    let bad_local = SyncConfigFile {
        endpoint: LOCAL_ENDPOINT.to_string(),
        root: String::new(),
        credential_ref: String::new(),
        enabled: true,
        github: None,
        local: None,
        schedule: None,
    };
    let e1 = build_target(&bad_local, &proj)
        .err()
        .expect("local without block");
    assert!(e1.contains("requires a local block"), "got: {e1}");

    // 2) github 缺少 github 块。
    let bad_gh = SyncConfigFile {
        endpoint: GITHUB_ENDPOINT.to_string(),
        root: String::new(),
        credential_ref: "nb:github:acct".to_string(),
        enabled: true,
        github: None,
        local: None,
        schedule: None,
    };
    let e2 = build_target(&bad_gh, &proj)
        .err()
        .expect("github without block");
    assert!(e2.contains("requires a github block"), "got: {e2}");

    // 3) 合法 github 配置构造 ConfiguredTarget::GitHub（不触网）。
    let gh_cfg: SyncConfigFile = serde_json::from_value(serde_json::json!({
        "endpoint": GITHUB_ENDPOINT,
        "root": "",
        "credential_ref": "nb:github:acct",
        "enabled": true,
        "github": {
            "owner": "demo-org",
            "repo": "demo-repo",
            "branch": "main",
            "pathPrefix": "sync"
        }
    }))
    .expect("deserialize github config");
    assert!(matches!(
        build_target(&gh_cfg, &proj).expect("build github"),
        ConfiguredTarget::GitHub(_)
    ));

    // 4) 合法 webdav 配置构造 ConfiguredTarget::WebDav（不触网）。
    let dav_cfg = SyncConfigFile {
        endpoint: "https://dav.example.com".to_string(),
        root: "backups".to_string(),
        credential_ref: "nb:webdav:acct".to_string(),
        enabled: true,
        github: None,
        local: None,
        schedule: None,
    };
    assert!(matches!(
        build_target(&dav_cfg, &proj).expect("build webdav"),
        ConfiguredTarget::WebDav(_)
    ));

    // 5) 合法 local 配置通过 ConfiguredTarget::Local 转发 put / list / get。
    let local_cfg = SyncConfigFile {
        endpoint: LOCAL_ENDPOINT.to_string(),
        root: String::new(),
        credential_ref: String::new(),
        enabled: true,
        github: None,
        local: Some(LocalFolderConfig {
            local_path: local_dir.to_string_lossy().to_string(),
        }),
        schedule: None,
    };
    let target = build_target(&local_cfg, &proj).expect("build local");
    assert!(matches!(target, ConfiguredTarget::Local(_)));
    let sample_stage = tmp.root.join("sample-stage");
    fs::create_dir_all(&sample_stage).expect("sample stage");
    fs::write(sample_stage.join("doc.bin"), b"hello local target").expect("doc");
    let sample_manifest = archive::build_manifest(&sample_stage).expect("build manifest");
    let sample_bytes = serde_json::to_vec(&sample_manifest).expect("encode manifest");
    tauri::async_runtime::block_on(async {
        target
            .put("demo/rev-1/manifest.json", &sample_bytes)
            .await
            .expect("put");
        let keys = target.list("demo").await.expect("list");
        assert!(keys.iter().any(|k| k.ends_with("manifest.json")));
        let got = target.get("demo/rev-1/manifest.json").await.expect("get");
        assert_eq!(got, sample_bytes);
    });
}

#[test]
fn conflict_file_name_and_journal_line_helpers() {
    let e_dev = conflict_file_name("!!!", "2026-12-09").expect_err("symbol-only device");
    assert!(e_dev.contains("non-empty safe token"), "got: {e_dev}");

    let e_ts = conflict_file_name("dev_1", "abc---").expect_err("digitless ts");
    assert!(e_ts.contains("must contain digits"), "got: {e_ts}");

    let name = conflict_file_name("dev_1!@#", "2026-12-09T01:02:03Z").expect("valid name");
    assert_eq!(name, ".conflict-dev_1-2026-12-09010203");

    let entry = SyncJournalEntry {
        manifest_id: "book".into(),
        revision: 3,
        device_id: "dev_1".into(),
        direction: "push".into(),
        ts: "20261209010203".into(),
        content_hash: "sha256:abc".into(),
        base_rev: Some(2),
        base_content_hash: Some("sha256:prev".into()),
    };
    let line = journal_line(&entry).expect("encode journal line");
    assert!(!line.contains('\n'));
    assert!(line.contains("\"manifest_id\":\"book\""));
}

#[test]
fn push_and_pull_impl_error_paths() {
    #[cfg_attr(not(any(windows, unix)), allow(unused_mut))]
    let mut tmp = TempDirGuard::new("push-pull-err");
    let proj = tmp.root.join("Proj");
    fs::create_dir_all(&proj).expect("proj");
    let target = W30MemoryTarget::new();

    tauri::async_runtime::block_on(async {
        // 1) push_impl: 控制字符路径拒绝。
        let e_ctrl = push_impl(
            &target,
            &proj,
            Path::new("bad\nartifact.zip"),
            "dev",
            "20261209010000",
        )
        .await
        .expect_err("control char must fail");
        assert!(e_ctrl.contains("control characters"), "got: {e_ctrl}");

        // 2) push_impl: 缺失产物拒绝。
        let e_miss = push_impl(
            &target,
            &proj,
            &tmp.root.join("missing.zip"),
            "dev",
            "20261209010000",
        )
        .await
        .expect_err("missing artifact must fail");
        assert!(e_miss.contains("not found"), "got: {e_miss}");

        // 3) push_impl: 产物路径是目录拒绝。
        let dir_art = tmp.root.join("dir.zip");
        fs::create_dir_all(&dir_art).expect("dir art");
        let e_dir = push_impl(&target, &proj, &dir_art, "dev", "20261209010000")
            .await
            .expect_err("dir artifact must fail");
        assert!(e_dir.contains("not found"), "got: {e_dir}");

        // 4) push_impl: 位于受保护真值面 QM/ 的产物拒绝。
        let qm_dir = proj.join("QM");
        fs::create_dir_all(&qm_dir).expect("qm dir");
        let qm_art = qm_dir.join("truth.md");
        fs::write(&qm_art, b"# truth").expect("qm art");
        let e_qm = push_impl(&target, &proj, &qm_art, "dev", "20261209010000")
            .await
            .expect_err("protected truth surface must fail");
        assert!(e_qm.contains("protected truth surface"), "got: {e_qm}");

        // 5) push_impl: 位于受保护数据目录 .niko-buddy/（项目含 .novel/）的产物拒绝。
        fs::create_dir_all(proj.join(".novel")).expect("novel marker dir");
        let nb_dir = proj.join(".niko-buddy");
        fs::create_dir_all(&nb_dir).expect("nb dir");
        let nb_art = nb_dir.join("leak.zip");
        fs::write(&nb_art, b"secret").expect("nb art");
        let e_nb = push_impl(&target, &proj, &nb_art, "dev", "20261209010000")
            .await
            .expect_err("protected data dir must fail");
        assert!(e_nb.contains("protected data directory"), "got: {e_nb}");

        // 6) push_impl: Windows junction / Unix symlink 产物拒绝。
        #[cfg(any(windows, unix))]
        {
            let ext = tmp.root.join("ext-art");
            fs::create_dir_all(&ext).expect("ext art");
            if let Some(junc) = tmp.make_junction("linked-art.zip", &ext) {
                let e_j = push_impl(&target, &proj, &junc, "dev", "20261209010000")
                    .await
                    .expect_err("junction artifact must fail");
                assert!(e_j.contains("symlink or reparse point"), "got: {e_j}");
            }
        }

        // 7) pull_impl: 非法 manifest_id。
        let e_id = pull_impl(&target, &proj, "../bad", "dev", "20261209010000")
            .await
            .expect_err("invalid manifest_id");
        assert!(
            e_id.contains("manifest_id") || e_id.contains("invalid") || e_id.contains("非法"),
            "got: {e_id}"
        );

        // 8) pull_impl: 远端无 revision。
        let e_norev = pull_impl(&target, &proj, "empty-book", "dev", "20261209010000")
            .await
            .expect_err("no remote revision");
        assert!(e_norev.contains("no remote revision"), "got: {e_norev}");

        // 9) pull_impl: 远端 manifest.json 损坏。
        target
            .put("bad-json/rev-1/manifest.json", b"{not valid json")
            .await
            .expect("put bad json");
        let e_json = pull_impl(&target, &proj, "bad-json", "dev", "20261209010000")
            .await
            .expect_err("corrupt manifest json");
        assert!(
            e_json.contains("remote manifest parse failed"),
            "got: {e_json}"
        );

        // 10) pull_impl: 远端块内容哈希不匹配被校验拦截。
        let staging = tmp.root.join("seed-stage");
        fs::create_dir_all(&staging).expect("seed stage");
        fs::write(staging.join("bundle.bin"), b"original block bytes").expect("bundle");
        let manifest = archive::build_manifest(&staging).expect("build manifest");
        archive::pack_blocks(&staging, &manifest, &staging).expect("pack blocks");
        let prefix = remote_revision_dir("tampered-book", 1);
        for block in &manifest.blocks {
            target
                .put(
                    &format!("{prefix}/{REMOTE_BLOCKS_DIR}/{}", block.hash),
                    b"tampered bytes!!",
                )
                .await
                .expect("put tampered block");
        }
        target
            .put(
                &format!("{prefix}/{REMOTE_MANIFEST_FILE}"),
                &serde_json::to_vec(&manifest).expect("encode manifest"),
            )
            .await
            .expect("put manifest");
        let e_hash = pull_impl(&target, &proj, "tampered-book", "dev", "20261209010000")
            .await
            .expect_err("tampered block hash must fail");
        assert!(
            e_hash.contains("hash")
                || e_hash.contains("digest")
                || e_hash.contains("mismatch")
                || e_hash.contains("校验")
                || e_hash.contains("block"),
            "got: {e_hash}"
        );
    });
}

#[test]
fn copy_dir_and_commit_pull_decision_variants() {
    #[cfg_attr(not(any(windows, unix)), allow(unused_mut))]
    let mut tmp = TempDirGuard::new("copy-and-commit");

    // 1) copy_dir: 源目录不存在。
    let e_walk =
        copy_dir(&tmp.root.join("missing-src"), &tmp.root.join("dst0")).expect_err("missing src");
    assert!(e_walk.contains("walk failed"), "got: {e_walk}");

    // 2) copy_dir: 正常嵌套拷贝。
    let src = tmp.root.join("src");
    fs::create_dir_all(src.join("nested")).expect("nested");
    fs::write(src.join("nested/a.txt"), b"alpha").expect("write a");
    let dst = tmp.root.join("dst");
    fs::create_dir_all(&dst).expect("dst");
    copy_dir(&src, &dst).expect("copy nested ok");
    assert_eq!(fs::read(dst.join("nested/a.txt")).unwrap(), b"alpha");

    // 3) copy_dir: 目标父目录被同名普通文件阻塞。
    let blocked_dst = tmp.root.join("blocked-dst");
    fs::create_dir_all(&blocked_dst).expect("blocked dst");
    fs::write(blocked_dst.join("nested"), b"blocker").expect("blocker");
    let e_blk = copy_dir(&src, &blocked_dst).expect_err("parent blocked");
    assert!(e_blk.contains("failed"), "got: {e_blk}");

    // 4) copy_dir: 源目录内含 Windows junction / Unix symlink 拒绝拷贝。
    #[cfg(any(windows, unix))]
    {
        let ext = tmp.root.join("ext");
        fs::create_dir_all(&ext).expect("ext");
        fs::write(ext.join("x.txt"), b"x").expect("x");
        if tmp.make_junction("src/junc", &ext).is_some() {
            let dst_j = tmp.root.join("dst-j");
            fs::create_dir_all(&dst_j).expect("dst_j");
            let e_j = copy_dir(&src, &dst_j).expect_err("junction copy rejected");
            assert!(e_j.contains("refusing to copy symlink entry"), "got: {e_j}");
        }
    }

    // 5) commit_pull_decision 覆盖 RefuseStale / KeepBoth / Apply 三分支。
    let proj = tmp.root.join("CommitProj");
    let remote_staging = tmp.root.join("RemoteStage");
    fs::create_dir_all(&proj).expect("proj");
    fs::create_dir_all(&remote_staging).expect("staging");
    fs::write(remote_staging.join("chapter.bin"), b"chapter data").expect("chapter");
    let manifest = archive::build_manifest(&remote_staging).expect("manifest");
    let manifest_bytes = serde_json::to_vec(&manifest).expect("manifest bytes");

    let ctx = PullCommitCtx {
        project_path: &proj,
        remote_staging: &remote_staging,
        manifest_id: "story",
        remote_revision: 2,
        manifest: &manifest,
        manifest_bytes: &manifest_bytes,
        device_id: "dev-c",
        timestamp: "20261209020000",
        base_rev: Some(1),
        base_content_hash: Some("sha256:base".into()),
        elapsed_ms: 5,
    };

    crate::fs_scope::with_test_scope_override(false, None, || {
        let r_refused = commit_pull_decision(
            &ctx,
            PullDecision::RefuseStale {
                local: 4,
                remote: 2,
            },
        )
        .expect("refuse stale ok");
        assert_eq!(r_refused.decision, "refuse_stale");
        assert!(r_refused.snapshot_dir.is_none());

        let r_keep = commit_pull_decision(
            &ctx,
            PullDecision::KeepBoth {
                conflict_name: ".conflict-dev-c-20261209020000".into(),
            },
        )
        .expect("keep both ok");
        assert_eq!(r_keep.decision, "keep_both");
        assert!(r_keep.conflict_path.is_some());
        assert!(proj
            .join(".novel/.conflict-dev-c-20261209020000")
            .join(REMOTE_MANIFEST_FILE)
            .is_file());

        let r_apply = commit_pull_decision(&ctx, PullDecision::Apply).expect("apply ok");
        assert_eq!(r_apply.decision, "apply");
        assert!(r_apply.snapshot_dir.is_some());
        assert!(proj
            .join(".novel/snapshots/remote-story-rev-2")
            .join(REMOTE_MANIFEST_FILE)
            .is_file());
    });
}

#[test]
fn def_w2_058_protected_zone_canonicalize_and_snapshot_probe_fail_closed() {
    let tmp = TempDirGuard::new("def-w2-058");
    let missing_artifact = tmp.root.join("missing-export.zip");
    let canon_err = assert_artifact_outside_protected_data_zone(&missing_artifact)
        .expect_err("un-canonicalizable artifact must fail closed");
    assert!(canon_err.contains("canonicalize"), "{canon_err}");

    let protected_artifact = tmp.root.join(".novel/export.zip");
    fs::create_dir_all(protected_artifact.parent().unwrap()).expect("dir");
    fs::write(&protected_artifact, b"zip").expect("write");
    let zone_err = assert_artifact_outside_protected_data_zone(&protected_artifact)
        .expect_err("protected data zone artifact must be blocked");
    assert!(zone_err.contains("protected data directory"), "{zone_err}");

    let safe_artifact = tmp.root.join("exports/book.zip");
    fs::create_dir_all(safe_artifact.parent().unwrap()).expect("dir");
    fs::write(&safe_artifact, b"zip").expect("write");
    assert_artifact_outside_protected_data_zone(&safe_artifact)
        .expect("safe existing artifact should pass");

    let snap_missing = tmp.root.join(".novel/snapshots/remote-demo-rev-9");
    assert!(!check_snapshot_dir_present(&snap_missing).expect("missing is false"));

    let snap_dir = tmp.root.join(".novel/snapshots/remote-demo-rev-1");
    fs::create_dir_all(&snap_dir).expect("snap dir");
    assert!(
        !check_snapshot_dir_present(&snap_dir).expect("empty dir without manifest is false")
    );
    let valid_digest = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
    let valid_manifest = crate::canon::archive::ArchiveManifest {
        schema_version: crate::canon::archive::ARCHIVE_SCHEMA_VERSION,
        id: valid_digest.to_string(),
        version: "2.53.0".to_string(),
        created_at: "2026-12-29T00:00:00Z".to_string(),
        blocks: Vec::new(),
        content_digest: valid_digest.to_string(),
    };
    fs::write(
        snap_dir.join("manifest.json"),
        serde_json::to_vec(&valid_manifest).unwrap(),
    )
    .expect("write manifest");
    assert!(check_snapshot_dir_present(&snap_dir).expect("dir with valid manifest is true"));

    let snap_file = tmp.root.join(".novel/snapshots/remote-demo-rev-2");
    fs::write(&snap_file, b"not-a-dir").expect("snap file");
    let snap_err = check_snapshot_dir_present(&snap_file)
        .expect_err("non-directory snapshot path must fail closed");
    assert!(snap_err.contains("non-directory"), "{snap_err}");
}

#[tokio::test]
async fn wave3b_sync_target_error_paths_preserve_context() {
    let tmp = TempDirGuard::new("wave3b-errs");
    let proj = tmp.root.join("UnconfiguredProj");
    fs::create_dir_all(&proj).expect("proj");
    let artifact = tmp.root.join("book.zip");
    fs::write(&artifact, b"zip").expect("artifact");

    // 1) push_configured / pull_configured 未配置项目错误路径
    assert!(push_configured(&proj, &artifact, "dev", "20261220000000")
        .await
        .is_err());
    assert!(pull_configured(&proj, "book", "dev", "20261220000000")
        .await
        .is_err());

    // 2) push_staged: staging 为普通文件 / artifact 不存在
    let target = W30MemoryTarget::new();
    let staging_file = tmp.root.join("staging-is-file");
    fs::write(&staging_file, b"x").expect("staging file");
    let err_stage = push_staged_dyn(
        &target,
        &proj,
        &staging_file,
        &artifact,
        "book.zip",
        "book",
        "dev",
        "20261220000000",
    )
    .await
    .expect_err("staging file fails create_dir_all");
    assert!(err_stage.contains("create staging failed"), "{err_stage}");

    let staging_dir = tmp.root.join("staging-dir");
    let missing_art = tmp.root.join("missing.zip");
    let err_copy = push_staged_dyn(
        &target,
        &proj,
        &staging_dir,
        &missing_art,
        "missing.zip",
        "book",
        "dev",
        "20261220000000",
    )
    .await
    .expect_err("missing artifact fails copy");
    assert!(err_copy.contains("stage artifact failed"), "{err_copy}");

    // 3) stage_verified_pull_blocks: remote_staging 为普通文件
    let remote_file = tmp.root.join("remote-is-file");
    fs::write(&remote_file, b"x").expect("remote file");
    let empty_manifest = archive::build_manifest(&tmp.root).expect("manifest");
    let err_pull_stage =
        stage_verified_pull_blocks_dyn(&target, &remote_file, "sync/book/rev-1", &empty_manifest)
            .await
            .expect_err("remote staging file fails");
    assert!(
        err_pull_stage.contains("create pull staging failed"),
        "{err_pull_stage}"
    );

    // 4) prepare_pull_commit_dir / commit_pull_decision 写入冲突与快照清单失败
    let remote_stage = tmp.root.join("RemoteStageErr");
    fs::create_dir_all(&remote_stage).expect("remote stage");
    fs::write(remote_stage.join("c.bin"), b"data").expect("c.bin");
    let manifest = archive::build_manifest(&remote_stage).expect("manifest");
    let manifest_bytes = serde_json::to_vec(&manifest).expect("manifest bytes");
    let ctx = PullCommitCtx {
        project_path: &proj,
        remote_staging: &remote_stage,
        manifest_id: "story",
        remote_revision: 3,
        manifest: &manifest,
        manifest_bytes: &manifest_bytes,
        device_id: "dev-e",
        timestamp: "20261220000001",
        base_rev: None,
        base_content_hash: None,
        elapsed_ms: 1,
    };

    let target_file = proj.join(".novel/not-a-dir");
    fs::create_dir_all(target_file.parent().unwrap()).expect("novel dir");
    fs::write(&target_file, b"x").expect("not-a-dir");
    let err_dir = prepare_pull_commit_dir(&ctx, &target_file, "snapshot", None)
        .expect_err("target dir as file fails");
    assert!(err_dir.contains("create snapshot dir failed"), "{err_dir}");

    // #202.5: 预建残缺目录（含目录型 manifest.json）在原子 staging -> rename 下被安全整体替换为合法快照。
    let conflict_dir = proj.join(".novel/.conflict-dev-e-20261220000001");
    fs::create_dir_all(conflict_dir.join(REMOTE_MANIFEST_FILE)).expect("conflict manifest dir");
    let snap_dir = proj.join(".novel/snapshots/remote-story-rev-3");
    fs::create_dir_all(snap_dir.join(REMOTE_MANIFEST_FILE)).expect("snap manifest dir");
    crate::fs_scope::with_test_scope_override(false, None, || {
        commit_pull_decision(
            &ctx,
            PullDecision::KeepBoth {
                conflict_name: ".conflict-dev-e-20261220000001".into(),
            },
        )
        .expect("atomic staging replaces partial conflict dir cleanly");
        assert!(conflict_dir.join(REMOTE_MANIFEST_FILE).is_file());
        commit_pull_decision(&ctx, PullDecision::Apply)
            .expect("atomic staging replaces partial snapshot dir cleanly");
        assert!(snap_dir.join(REMOTE_MANIFEST_FILE).is_file());
    });
}

#[test]
fn batch_c_sync_target_local_edge_paths() {
    let dir = TempDirGuard::new("batchc-local-edges");
    let root = dir.root.as_path();

    // Empty path terminates chain inspection cleanly.
    assert_sync_path_chain_has_no_symlink(Path::new(""), "empty").expect("empty ok");

    // Empty/whitespace localPath rejected.
    let blank_cfg = LocalFolderConfig {
        local_path: "   ".to_string(),
    };
    assert!(validate_local_config(&blank_cfg, "").is_err());

    #[cfg(unix)]
    {
        // ENOTDIR: traversing through a regular file triggers non-NotFound inspection error.
        let file_blocker = root.join("not-a-dir");
        fs::write(&file_blocker, b"x").expect("write blocker");
        assert!(
            assert_sync_path_chain_has_no_symlink(&file_blocker.join("child"), "blocked").is_err()
        );
    }

    let missing_root = root.join("does-not-exist-yet");
    let target = LocalFolderTarget::at_root(missing_root.clone());
    let populated = root.join("populated");
    fs::create_dir_all(populated.join("sub")).expect("mkdir sub");
    fs::write(populated.join("sub/keep.txt"), b"ok").expect("write keep");
    fs::write(populated.join("other.txt"), b"skip").expect("write other");
    fs::create_dir_all(populated.join("dir_as_file")).expect("mkdir dir_as_file");
    let pop_target = LocalFolderTarget::at_root(populated.clone());

    crate::fs_scope::with_test_scope_override(false, None, || {
        tauri::async_runtime::block_on(async {
            // Non-existent root lists empty.
            assert!(target.list("").await.expect("missing list").is_empty());

            // Prefix filtering keeps only matching subtree keys.
            let keys = pop_target.list("sub").await.expect("prefix list");
            assert_eq!(keys, vec!["sub/keep.txt"]);

            // get missing file & directory fail cleanly.
            assert!(pop_target.get("sub/nope.txt").await.is_err());
            assert!(pop_target.get("dir_as_file").await.is_err());

            #[cfg(unix)]
            {
                // Sparse file exceeding SYNC_MAX_BLOB_BYTES rejected without allocating full data.
                let huge = populated.join("huge.bin");
                let f = fs::File::create(&huge).expect("create huge");
                f.set_len(crate::commands::sync_target_webdav::SYNC_MAX_BLOB_BYTES as u64 + 1)
                    .expect("set_len");
                drop(f);
                assert!(pop_target.get("huge.bin").await.is_err());

                // Symlink root rejected by list.
                let link_root = root.join("link-root");
                std::os::unix::fs::symlink(&populated, &link_root).expect("symlink root");
                let link_target = LocalFolderTarget::at_root(link_root);
                assert!(link_target.list("").await.is_err());
            }

            // put with file-as-parent and dir-as-destination fail cleanly.
            assert!(pop_target
                .put("other.txt/child.bin", b"data")
                .await
                .is_err());
            assert!(pop_target.put("dir_as_file", b"data").await.is_err());

            // local_test: creatable non-existent dir & missing parent.
            let creatable = local_test(
                &LocalFolderConfig {
                    local_path: missing_root.to_string_lossy().to_string(),
                },
                "",
            )
            .await
            .expect("creatable ok");
            assert!(creatable.ok);
            assert!(!creatable.reachable);

            let deep_missing = root.join("missing-parent/child");
            let uncreatable = local_test(
                &LocalFolderConfig {
                    local_path: deep_missing.to_string_lossy().to_string(),
                },
                "",
            )
            .await
            .expect("uncreatable returns ok=false");
            assert!(!uncreatable.ok);
        });
    });
}

#[test]
fn batch_c_configured_target_and_pull_guard_edges() {
    let dir = TempDirGuard::new("batchc-configured-edges");
    let root = dir.root.as_path();
    let proj = root.join("proj");
    let local_store = root.join("store");
    let exports = root.join("exports");
    fs::create_dir_all(&proj).expect("proj");
    fs::create_dir_all(&local_store).expect("store");
    fs::create_dir_all(&exports).expect("exports");
    let art = exports.join("novel.zip");
    fs::write(&art, b"PK\x03\x04batch-c").expect("art");

    // Configure local target then exercise push_configured & pull_configured directly.
    let cfg = SyncConfigFile {
        endpoint: LOCAL_ENDPOINT.to_string(),
        root: String::new(),
        credential_ref: String::new(),
        enabled: true,
        github: None,
        local: Some(LocalFolderConfig {
            local_path: local_store.to_string_lossy().to_string(),
        }),
        schedule: None,
    };
    save_config_file(&proj, &cfg).expect("save cfg");

    crate::fs_scope::with_test_scope_override(false, None, || {
        tauri::async_runtime::block_on(async {
            let pushed = push_configured(&proj, &art, "dev-bc", "20261220120000")
                .await
                .expect("push_configured");
            assert_eq!(pushed.revision, 1);

            let pulled = pull_configured(&proj, &pushed.manifest_id, "dev-bc", "20261220120001")
                .await
                .expect("pull_configured");
            assert_eq!(pulled.decision, "apply");

            // sync_test with malformed endpoint=local/github missing blocks.
            let bad_local_cfg = SyncConfigFile {
                endpoint: LOCAL_ENDPOINT.to_string(),
                root: String::new(),
                credential_ref: String::new(),
                enabled: true,
                github: None,
                local: None,
                schedule: None,
            };
            // Directly store raw JSON to bypass save_config_file validation.
            let cfg_path = proj.join(".niko-buddy/sync-config.json");
            fs::create_dir_all(cfg_path.parent().unwrap()).expect("mkdir cfg");
            fs::write(&cfg_path, serde_json::to_vec(&bad_local_cfg).unwrap()).expect("write bad");
            assert!(sync_test(proj.to_string_lossy().to_string()).await.is_err());

            let target = W30MemoryTarget::new();
            // pull_impl rejects manifest that parses as JSON but fails validate_manifest.
            let mut invalid_manifest = archive::build_manifest(&exports).expect("build manifest");
            invalid_manifest.blocks[0].hash = "../bad".to_string();
            target
                .put(
                    "bad-manifest/rev-1/manifest.json",
                    &serde_json::to_vec(&invalid_manifest).unwrap(),
                )
                .await
                .expect("put invalid manifest");
            assert!(
                pull_impl(&target, &proj, "bad-manifest", "dev", "20261220120002")
                    .await
                    .is_err()
            );

            // stage_verified_pull_blocks rejects unsafe block hash and missing block.
            let stage_dir = root.join("stage-guard");
            assert!(stage_verified_pull_blocks_dyn(
                &target,
                &stage_dir,
                "bad-manifest/rev-1",
                &invalid_manifest
            )
            .await
            .is_err());

            let missing_block_manifest = archive::build_manifest(&exports).expect("manifest");
            assert!(stage_verified_pull_blocks_dyn(
                &target,
                &stage_dir,
                "missing-blk/rev-1",
                &missing_block_manifest
            )
            .await
            .is_err());
        });
    });
}
