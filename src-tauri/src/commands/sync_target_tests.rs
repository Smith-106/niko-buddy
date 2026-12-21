use super::*;

/// 内存传输目标（测试专用；不触网）。
struct MemoryTarget {
    objects: std::sync::Mutex<BTreeMap<String, Vec<u8>>>,
}

impl MemoryTarget {
    fn new() -> Self {
        MemoryTarget {
            objects: std::sync::Mutex::new(BTreeMap::new()),
        }
    }
    fn keys(&self) -> Vec<String> {
        self.objects.lock().unwrap().keys().cloned().collect()
    }
}

impl SyncTarget for MemoryTarget {
    async fn list(&self, path: &str) -> Result<Vec<String>, String> {
        let guard = self.objects.lock().unwrap();
        Ok(guard
            .keys()
            .filter(|key| path.is_empty() || key.starts_with(path))
            .cloned()
            .collect())
    }
    async fn get(&self, path: &str) -> Result<Vec<u8>, String> {
        let guard = self.objects.lock().unwrap();
        guard
            .get(path)
            .cloned()
            .ok_or_else(|| format!("[test] missing object {path}"))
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

struct TempTree {
    root: PathBuf,
}

impl TempTree {
    fn new(tag: &str) -> Self {
        let root = std::env::temp_dir().join(format!(
            "nbsync-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        fs::create_dir_all(&root).expect("create temp root");
        TempTree { root }
    }
    fn write(&self, relative: &str, bytes: &[u8]) -> PathBuf {
        let path = self.root.join(relative);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).expect("create parent");
        }
        fs::write(&path, bytes).expect("write fixture");
        path
    }
}

impl Drop for TempTree {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

fn runtime() -> tokio::runtime::Runtime {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("build runtime")
}

/// 在 `target` 上手工造一个 `rev-<n>` 远端版本（内容 `payload`）。
async fn seed_remote<T: SyncTarget>(
    target: &T,
    manifest_id: &str,
    revision: u64,
    payload: &[u8],
    scratch: &TempTree,
) -> archive::ArchiveManifest {
    let staging = scratch.root.join(format!("remote-{revision}"));
    let _ = fs::remove_dir_all(&staging);
    fs::create_dir_all(&staging).expect("staging");
    fs::write(staging.join("payload.bin"), payload).expect("payload");
    let manifest = archive::build_manifest(&staging).expect("manifest");
    archive::pack_blocks(&staging, &manifest, &staging).expect("pack");
    let prefix = remote_revision_dir(manifest_id, revision);
    for block in &manifest.blocks {
        let bytes = fs::read(staging.join(REMOTE_BLOCKS_DIR).join(&block.hash)).expect("block");
        target
            .put(
                &format!("{prefix}/{REMOTE_BLOCKS_DIR}/{}", block.hash),
                &bytes,
            )
            .await
            .expect("put block");
    }
    target
        .put(
            &format!("{prefix}/{REMOTE_MANIFEST_FILE}"),
            &serde_json::to_vec(&manifest).expect("encode"),
        )
        .await
        .expect("put manifest");
    let _ = fs::remove_dir_all(&staging);
    manifest
}

fn journal_entry(
    manifest_id: &str,
    revision: u64,
    direction: &str,
    hash: &str,
) -> SyncJournalEntry {
    SyncJournalEntry {
        manifest_id: manifest_id.to_string(),
        revision,
        device_id: "device-a".to_string(),
        direction: direction.to_string(),
        ts: "20260912120000".to_string(),
        content_hash: hash.to_string(),
        base_rev: None,
        base_content_hash: None,
    }
}

#[test]
fn config_has_no_secret_plaintext() {
    let config = SyncConfig {
        endpoint: "https://dav.example.com".to_string(),
        root: "niko-buddy/backups".to_string(),
        credential_ref: "nb:webdav:proj-42".to_string(),
        enabled: true,
    };
    validate_config(&config).expect("config validates");
    let encoded = serde_json::to_string_pretty(&config).expect("encode");
    assert_no_secret_plaintext(&encoded).expect("no plaintext key material");

    // 字段集恰好是白名单四个。
    let parsed: serde_json::Value = serde_json::from_str(&encoded).expect("parse");
    let mut keys: Vec<&str> = parsed
        .as_object()
        .expect("object")
        .keys()
        .map(|k| k.as_str())
        .collect();
    keys.sort();
    assert_eq!(keys, vec!["credential_ref", "enabled", "endpoint", "root"]);

    // 存盘往返后仍是四个键。
    let project = TempTree::new("config");
    crate::commands::sync_target_config::save_config(&project.root, &config).expect("save");
    let raw = fs::read_to_string(project.root.join(SYNC_CONFIG_FILE)).expect("read");
    assert_no_secret_plaintext(&raw).expect("persisted config is clean");
    assert_eq!(
        load_config(&project.root).expect("load"),
        Some(config.clone())
    );

    // 试图写入口令 → 结构层拒绝（deny_unknown_fields + 键白名单双重拦截）。
    let with_password = r#"{"endpoint":"https://dav.example.com","root":"r","credential_ref":"nb:webdav:p","enabled":true,"password":"hunter2"}"#;
    assert!(serde_json::from_str::<SyncConfig>(with_password).is_err());
    assert!(assert_no_secret_plaintext(with_password).is_err());

    // 凭据引用里塞口令同样被拒；非法端点/根路径亦然。
    let leaked = SyncConfig {
        credential_ref: "nb:webdav:token-abc".to_string(),
        ..config.clone()
    };
    assert!(validate_config(&leaked).is_err());
    assert!(validate_config(&SyncConfig {
        endpoint: "ftp://nope".to_string(),
        ..config.clone()
    })
    .is_err());
    assert!(validate_config(&SyncConfig {
        root: "../escape".to_string(),
        ..config
    })
    .is_err());
}

#[test]
fn does_not_merge_live_sync_engine() {
    // 硬否决判据：本文件不得出现既有持续性文件监听通道的标识符。
    // 字面量在运行时拼接，避免断言本身污染判据。
    let forbidden = ["file", "sync"].join("_");
    let source = include_str!("sync_target.rs");
    assert!(
        !source.contains(&forbidden),
        "sync_target must not reference the live file-watch engine (hard veto)"
    );

    // 独立性功能证据：本模块的状态出口不写运行时真源，也不需要那条通道存在。
    let project = TempTree::new("independence");
    let status = status_impl(&project.root).expect("status works standalone");
    assert!(!status.configured);
    assert!(!project.root.join(".novel/status.json").exists());
    assert!(
        !project.root.join(SYNC_CONFIG_FILE).exists(),
        "status must not create config as a side effect"
    );
}

#[test]
fn older_remote_does_not_overwrite() {
    let local = RevisionState {
        revision: 5,
        content_hash: "a".repeat(64),
    };
    let remote = RevisionState {
        revision: 4,
        content_hash: "b".repeat(64),
    };
    assert_eq!(
        decide_pull(&local, &remote, "device-a", "20260912120000").expect("decide"),
        PullDecision::RefuseStale {
            local: 5,
            remote: 4
        }
    );

    // 同版本同内容 → 幂等入库；远端更新 → 入库新快照。
    assert_eq!(
        decide_pull(&local, &local.clone(), "device-a", "20260912120000").expect("decide"),
        PullDecision::Apply
    );
    let newer = RevisionState {
        revision: 6,
        content_hash: "c".repeat(64),
    };
    assert_eq!(
        decide_pull(&local, &newer, "device-a", "20260912120000").expect("decide"),
        PullDecision::Apply
    );

    runtime().block_on(async {
        let project = TempTree::new("stale");
        let scratch = TempTree::new("stale-scratch");
        let target = MemoryTarget::new();
        seed_remote(&target, "demo", 2, b"remote-old", &scratch).await;
        // 本地已推进到 rev-3 → 远端 rev-2 更旧。
        append_journal(
            &project.root,
            &journal_entry("demo", 3, "push", &"d".repeat(64)),
        )
        .expect("journal");

        let result = pull_impl(&target, &project.root, "demo", "device-b", "20260912130000")
            .await
            .expect("pull");
        assert_eq!(result.decision, "refuse_stale");
        assert!(result.snapshot_dir.is_none());
        assert!(result.conflict_path.is_none());
        assert!(
            !project.root.join(".novel/snapshots").exists(),
            "stale remote must not produce a snapshot"
        );
        assert!(!project.root.join(".novel").join(CONFLICT_PREFIX).exists());
    });
}

#[test]
fn conflict_preserves_copy() {
    // 命名契约。
    assert_eq!(
        conflict_file_name("device-a", "20260912130000").expect("name"),
        ".conflict-device-a-20260912130000"
    );
    // 不安全字符被剥离（避免把路径片段带进文件名）。
    assert_eq!(
        conflict_file_name("dev/../x", "2026-09-12").expect("name"),
        ".conflict-devx-2026-09-12"
    );
    assert!(conflict_file_name("", "2026").is_err());
    assert!(conflict_file_name("dev", "no-digits").is_err());

    runtime().block_on(async {
        let project = TempTree::new("conflict");
        let scratch = TempTree::new("conflict-scratch");
        let target = MemoryTarget::new();
        let manifest = seed_remote(&target, "demo", 7, b"remote-diverged", &scratch).await;

        // 本地 rev-7 但指纹不同 → 真分歧（同版本异内容）。
        append_journal(
            &project.root,
            &journal_entry("demo", 7, "push", &"f".repeat(64)),
        )
        .expect("journal");

        let result = pull_impl(&target, &project.root, "demo", "device-b", "20260912130000")
            .await
            .expect("pull");
        assert_eq!(result.decision, "keep_both");
        assert!(result.snapshot_dir.is_none());
        let conflict_path = result.conflict_path.expect("conflict path");
        assert!(conflict_path.ends_with(".conflict-device-b-20260912130000"));

        // 冲突副本落盘：manifest 与块都在，且与远端内容一致。
        let conflict_dir = Path::new(&conflict_path);
        assert!(conflict_dir.join(REMOTE_MANIFEST_FILE).is_file());
        let recovered: archive::ArchiveManifest = serde_json::from_slice(
            &fs::read(conflict_dir.join(REMOTE_MANIFEST_FILE)).expect("read manifest"),
        )
        .expect("parse manifest");
        assert_eq!(recovered.content_digest, manifest.content_digest);
        for block in &recovered.blocks {
            let bytes = fs::read(conflict_dir.join(REMOTE_BLOCKS_DIR).join(&block.hash))
                .expect("read block");
            assert_eq!(archive::block_hash(&bytes), block.hash);
        }
        // 同版本异内容 → 冲突从未被误判为「本地更新」而被丢弃。
        assert_eq!(
            local_state(&project.root, "demo").content_hash,
            "f".repeat(64),
            "local state must remain the local truth, never the remote copy"
        );

        // 冲突是终止态：journal 记 conflict，且不污染真源。
        let journal = read_journal(&project.root);
        assert_eq!(
            journal.last().map(|entry| entry.direction.as_str()),
            Some("conflict")
        );
        assert!(!project.root.join(".novel/status.json").exists());

        // 裁决出口：默认「保留两者」。
        let conflicts = conflicts_impl(&project.root).expect("conflicts");
        assert_eq!(conflicts.len(), 1);
        assert_eq!(conflicts[0].default_resolution, "keep_both");
        assert!(conflicts[0].size > 0);
        assert_eq!(conflicts[0].name, ".conflict-device-b-20260912130000");
    });
}

#[test]
fn pull_cannot_write_qm() {
    // 本地真值面一律拒绝（远端副本永非真值；严于矩阵的 RequireGate）。
    for target in [
        "QM/book-analysis/x.md",
        "canon/ch-01.md",
        ".novel/status.json",
        ".novel/schema.md",
    ] {
        assert!(
            assert_local_target_allowed(Path::new(target)).is_err(),
            "target must be refused: {target}"
        );
    }
    // 快照入库与草稿域是允许的落点。
    assert_local_target_allowed(Path::new(
        ".novel/snapshots/remote-demo-rev-3/manifest.json",
    ))
    .expect("snapshot target allowed");
    assert_local_target_allowed(Path::new(".novel/.conflict-d-rev/manifest.json"))
        .expect("conflict target allowed");

    // 远端键不得镜像本地真值面。
    assert!(assert_remote_key_allowed("demo/rev-1/QM/x").is_err());
    assert!(assert_remote_key_allowed("demo/rev-1/canon/x").is_err());
    assert!(assert_remote_key_allowed("demo/rev-1/status.json").is_err());
    assert!(assert_remote_key_allowed("../escape").is_err());
    assert!(assert_remote_key_allowed("/abs").is_err());
    assert!(assert_remote_key_allowed("demo/rev-1/blocks/abc").is_ok());

    runtime().block_on(async {
        // 推送：块寻址、manifest 最后写、journal 记方向、版本单调。
        let project = TempTree::new("push");
        let artifact = project.write("backups/auto/20260912-artifact.zip", b"artifact-bytes-v1");
        let target = MemoryTarget::new();
        let pushed = push_impl(
            &target,
            &project.root,
            &artifact,
            "device-a",
            "20260912140000",
        )
        .await
        .expect("push");
        assert_eq!(pushed.manifest_id, "20260912-artifact");
        assert_eq!(pushed.revision, 1);
        assert!(pushed.block_count >= 1);
        let keys = target.keys();
        assert!(
            keys.iter().any(|key| key.ends_with("manifest.json")),
            "remote manifest must exist: {keys:?}"
        );
        assert!(
            keys.iter().any(|key| key.contains("/blocks/")),
            "remote blocks must be content-addressed: {keys:?}"
        );

        // F-010：内容指纹没变 → 不抬版本、不重传（幂等）。
        let again = push_impl(
            &target,
            &project.root,
            &artifact,
            "device-a",
            "20260912140100",
        )
        .await
        .expect("push again");
        assert!(
            again.unchanged,
            "identical content must not create a new revision"
        );
        assert_eq!(again.revision, 1);
        assert_eq!(again.total_bytes, 0, "unchanged push must upload nothing");

        // 内容真的变了才抬版本（单调性只在真实内容变化时成立）。
        let artifact_v2 = project.write(
            "backups/auto/20260912-artifact.zip",
            b"artifact-bytes-v2-changed",
        );
        let bumped = push_impl(
            &target,
            &project.root,
            &artifact_v2,
            "device-a",
            "20260912140200",
        )
        .await
        .expect("push v2");
        assert!(!bumped.unchanged);
        assert_eq!(
            bumped.revision, 2,
            "revision must be monotonic on content change"
        );
        assert!(read_journal(&project.root)
            .iter()
            .all(|entry| entry.direction == "push"));

        // 拉取最新（远端更新）→ 快照入库，工作树与真源不动。
        let pulled = pull_impl(
            &target,
            &project.root,
            &pushed.manifest_id,
            "device-b",
            "20260912150000",
        )
        .await
        .expect("pull");
        assert_eq!(pulled.decision, "apply");
        let snapshot_dir = PathBuf::from(pulled.snapshot_dir.expect("snapshot dir"));
        assert!(snapshot_dir.join(REMOTE_BLOCKS_DIR).is_dir());
        assert!(snapshot_dir.join(REMOTE_MANIFEST_FILE).is_file());
        assert!(
            !project.root.join("QM").exists(),
            "pull must never create truth surfaces"
        );
        assert!(!project.root.join("canon").exists());

        // 推送目录只做临时 staging，跑完即回收。
        let leftovers: Vec<String> = fs::read_dir(&project.root)
            .expect("read root")
            .filter_map(|entry| entry.ok())
            .map(|entry| entry.file_name().to_string_lossy().to_string())
            .filter(|name| name.starts_with(".sync-"))
            .collect();
        assert!(
            leftovers.is_empty(),
            "staging must be reclaimed: {leftovers:?}"
        );
    });
}

#[test]
fn authorization_and_href_parsing() {
    // 凭据编码：user:password → Basic；已编码的 Scheme 值原样传递；其余报错。
    assert_eq!(
        encode_authorization("user:pass").expect("basic"),
        "Basic dXNlcjpwYXNz"
    );
    assert_eq!(encode_authorization("Basic abc").expect("raw"), "Basic abc");
    assert_eq!(
        encode_authorization("Bearer tok").expect("raw"),
        "Bearer tok"
    );
    // 无冒号、无 Scheme → 报错（不静默把非法值当 Authorization 头发出去）。
    assert!(encode_authorization("a").is_err());
    assert!(encode_authorization("Basic ").is_err());
    assert!(encode_authorization("").is_err());
    // 单冒号切分（口令自身含冒号时保留）。
    assert_eq!(
        encode_authorization("u:p:q").expect("basic"),
        format!("Basic {}", base64_encode(b"u:p:q"))
    );

    // PROPFIND 响应解析（大小写与命名空间前缀无关）。
    let xml = r#"<?xml version="1.0"?>
<D:multistatus xmlns:D="DAV:">
  <D:response><D:href>/dav/demo/rev-1/manifest.json</D:href></D:response>
  <D:response><D:href>/dav/demo/rev-1/blocks/abc</D:href></D:response>
</D:multistatus>"#;
    let hrefs = extract_hrefs(xml);
    assert_eq!(hrefs.len(), 2);
    assert!(hrefs[0].ends_with("manifest.json"));
    assert_eq!(parse_remote_revision(&hrefs[0]), Some(1));
    assert_eq!(parse_remote_revision("no-revision-here"), None);
}

// ── G1：GitHub 私有仓传输目标 ────────────────────────────────────────────

fn github_fixture() -> GitHubConfig {
    GitHubConfig {
        owner: "niko".to_string(),
        repo: "novel-backups".to_string(),
        branch: "main".to_string(),
        path_prefix: "backups/qmai".to_string(),
    }
}

// ── G1 真机验收：真实私有仓三原语往返 ──────────────────────────────────
//
// 目的：证明 GitHubTarget 的 contents API（≤1MiB）与 Git Data API（>1MiB）
// 两条传输路径在真实私有仓上可用，而不只是 mock 通过。
//
// 运行方式（默认 ignore，CI 不联网）：
//   NIKO_GITHUB_LIVE_TOKEN=$(gh auth token)     //   NIKO_GITHUB_LIVE_OWNER=Smith-106     //   NIKO_GITHUB_LIVE_REPO=niko-sync-probe     //     cargo test --manifest-path src-tauri/Cargo.toml github_live_push_pull_roundtrip -- --ignored --nocapture
//
// 该测试会临时把 token 写入系统钥匙串的 `nb:github:<owner>` 域（应用真实读取
// 路径），结束后删除该条目；不会留下明文。
#[tokio::test]
#[ignore = "live: needs NIKO_GITHUB_LIVE_TOKEN + throwaway private repo"]
async fn github_live_push_pull_roundtrip() {
    let token = std::env::var("NIKO_GITHUB_LIVE_TOKEN")
        .expect("NIKO_GITHUB_LIVE_TOKEN must be set for the live test");
    let owner = std::env::var("NIKO_GITHUB_LIVE_OWNER").unwrap_or_else(|_| "Smith-106".to_string());
    let repo =
        std::env::var("NIKO_GITHUB_LIVE_REPO").unwrap_or_else(|_| "niko-sync-probe".to_string());

    // 凭据写入应用真实读取的域：service=nb:github，account 已绑定本机设备指纹
    // （`<device_binding_prefix>:<logical>`，见 secret_store::bind_account）。
    let bound_account = format!(
        "{}:{}",
        crate::commands::secret_store::device_binding_prefix(),
        owner
    );
    let entry = keyring::Entry::new("nb:github", &bound_account).expect("keyring entry");
    entry
        .set_password(&token)
        .expect("store live token in keyring");

    let credential_ref = format!("nb:github:{owner}");
    let config = GitHubConfig {
        owner: owner.clone(),
        repo: repo.clone(),
        branch: "main".to_string(),
        path_prefix: "probe".to_string(),
    };

    let target = GitHubTarget::new(&config, &credential_ref).expect("GitHubTarget::new");

    // ① ≤1MiB：contents API 单 PUT
    let small = b"{\"probe\":\"small\"}".to_vec();
    target
        .put("small.json", &small)
        .await
        .expect("put small (contents API)");
    let got_small = target.get("small.json").await.expect("get small");
    assert_eq!(
        got_small, small,
        "small file roundtrip must be byte-identical"
    );

    // ② >1MiB：Git Data API（blob → tree → commit → ref）
    let big = vec![b'x'; 1_200_000];
    target
        .put("big.bin", &big)
        .await
        .expect("put big (Git Data API)");
    let got_big = target.get("big.bin").await.expect("get big");
    assert_eq!(got_big.len(), big.len(), "big file length must match");
    assert_eq!(got_big, big, "big file roundtrip must be byte-identical");

    // ③ list：两个对象都在
    let keys = target.list("").await.expect("list");
    assert!(
        keys.iter().any(|k| k.ends_with("small.json")),
        "list must contain small.json: {keys:?}"
    );
    assert!(
        keys.iter().any(|k| k.ends_with("big.bin")),
        "list must contain big.bin: {keys:?}"
    );

    // 清理钥匙串条目
    let _ = entry.delete_credential();
    println!(
        "G1 live roundtrip OK: {} object(s) in {}/{}",
        keys.len(),
        owner,
        repo
    );
}

#[test]
fn github_config_gate_rejects_foreign_credential_domain() {
    let github = github_fixture();
    validate_github_config(&github, "nb:github:niko").expect("nb:github: ref accepted");
    // 跨域复用被拒（配置期，不等推送时 401）。
    for bad in ["nb:webdav:niko", "nb:githubx:niko", "ghp_plaintext", ""] {
        assert!(
            validate_github_config(&github, bad).is_err(),
            "credential_ref must be rejected at configure time: {bad}"
        );
    }
    // 结构校验：owner/repo/branch/pathPrefix。
    for broken in [
        GitHubConfig {
            owner: "".to_string(),
            ..github.clone()
        },
        GitHubConfig {
            repo: "bad/repo".to_string(),
            ..github.clone()
        },
        GitHubConfig {
            branch: "../evil".to_string(),
            ..github.clone()
        },
        GitHubConfig {
            path_prefix: "/abs".to_string(),
            ..github.clone()
        },
        GitHubConfig {
            path_prefix: "a/../b".to_string(),
            ..github.clone()
        },
    ] {
        assert!(
            validate_github_config(&broken, "nb:github:niko").is_err(),
            "invalid github config must be rejected: {broken:?}"
        );
    }
    // 端点字面量（大小写/空白不敏感）。
    assert!(is_github_endpoint("github"));
    assert!(is_github_endpoint(" GitHub "));
    assert!(!is_github_endpoint("https://dav.example.com"));
    assert!(!is_github_endpoint(""));
}

#[test]
fn github_transfer_selection_is_locked_at_one_mib() {
    // R1 阈值是具名常量（改它等于改传输契约）。
    assert_eq!(CONTENTS_API_MAX_BYTES, 1024 * 1024);
    assert_eq!(choose_transfer_path(0), TransferPath::ContentsApi);
    assert_eq!(
        choose_transfer_path(CONTENTS_API_MAX_BYTES),
        TransferPath::ContentsApi
    );
    assert_eq!(
        choose_transfer_path(CONTENTS_API_MAX_BYTES + 1),
        TransferPath::GitDataApi
    );
    // 备份 zip 级别的体积必须走 Git Data API。
    assert_eq!(
        choose_transfer_path(8 * 1024 * 1024),
        TransferPath::GitDataApi
    );
}

#[test]
fn github_status_mapping_and_token_redaction() {
    // 成功码不产生错误。
    assert!(classify_status(200, None, None, "", "ctx").is_ok());
    assert!(classify_status(201, None, None, "", "ctx").is_ok());

    // 403 限流（remaining=0）→ 可重试 + 带 reset。
    let limited = classify_status(403, Some("0"), Some("1735689600"), "", "put x")
        .expect_err("403 must fail");
    assert!(limited.retryable, "rate limited must be retryable");
    assert_eq!(limited.rate_limit_reset.as_deref(), Some("1735689600"));
    assert!(limited.message.contains("retryable=true"));
    assert!(
        limited.message.contains("x-ratelimit-reset=1735689600"),
        "journal/message must carry the reset: {}",
        limited.message
    );

    // 二级限流（403 + 响应体提示）同样可重试。
    let secondary = classify_status(
        403,
        Some("42"),
        None,
        "You have exceeded a secondary rate limit",
        "put x",
    )
    .expect_err("403 must fail");
    assert!(secondary.retryable);
    assert!(secondary.message.contains("retryable=true"));

    // 429 → 可重试。
    let too_many = classify_status(429, None, Some("1735689600"), "", "put x").expect_err("429");
    assert!(too_many.retryable);
    assert!(too_many.message.contains("retryable=true"));

    // 401 / 404 → 直接失败，提示 token 权限与仓名。
    let unauthorized = classify_status(401, None, None, "", "put x").expect_err("401");
    assert!(!unauthorized.retryable);
    assert!(unauthorized.message.contains("token"));
    assert!(unauthorized.message.contains("'repo' scope"));
    let missing = classify_status(404, None, None, "", "put x").expect_err("404");
    assert!(!missing.retryable);
    assert!(missing.message.contains("owner/repo"));

    // 并发冲突 / 非快进 / 5xx → 可重试。
    assert!(
        classify_status(409, None, None, "", "ctx")
            .expect_err("409")
            .retryable
    );
    assert!(
        classify_status(422, None, None, "", "ctx")
            .expect_err("422")
            .retryable
    );
    assert!(
        classify_status(503, None, None, "", "ctx")
            .expect_err("503")
            .retryable
    );

    // token 永不进错误文案（分类只吃状态码 / 限流头 / 上下文）。
    let secret = "ghp_must_not_leak";
    for error in [&limited, &unauthorized, &missing] {
        assert!(!error.message.contains(secret));
        assert!(!error.message.contains("Bearer"));
    }
}

#[test]
fn github_manifest_write_back_is_verified() {
    let manifest = serde_json::json!({
        "schema_version": 1,
        "id": "x",
        "version": "1",
        "created_at": "2026-01-01T00:00:00Z",
        "blocks": [],
        "content_digest": "a".repeat(64),
    });
    let written = serde_json::to_vec(&manifest).expect("encode");
    verify_manifest_digest(&written, &written).expect("identical digest passes");

    // 写后读回指纹不同 → 硬失败（不能把不一致当成功）。
    let mut tampered = manifest.clone();
    tampered["content_digest"] = serde_json::Value::String("b".repeat(64));
    let tampered_bytes = serde_json::to_vec(&tampered).expect("encode");
    let mismatch =
        verify_manifest_digest(&written, &tampered_bytes).expect_err("digest mismatch must fail");
    assert!(mismatch.contains("content_hash mismatch"));

    // 没有 content_digest 的载荷不能冒充 manifest。
    assert!(verify_manifest_digest(b"{}", b"{}").is_err());
}

#[test]
fn github_paths_and_transport_journal() {
    let github = github_fixture();
    let target = GitHubTarget::new(&github, "nb:github:niko").expect("target");
    assert_eq!(
        target.api_url("/contents/x"),
        "https://api.github.com/repos/niko/novel-backups/contents/x"
    );
    assert_eq!(
        target.remote_path("demo/rev-1/manifest.json"),
        "backups/qmai/demo/rev-1/manifest.json"
    );
    assert_eq!(
        target.relative_key("backups/qmai/demo/rev-1/manifest.json"),
        Some("demo/rev-1/manifest.json".to_string())
    );
    // 前缀之外的条目不得被当成本目标的对象。
    assert_eq!(target.relative_key("other/demo"), None);
    assert_eq!(target.relative_key("backups/qmai-other/x"), None);

    // 空 pathPrefix → 键就是仓库根相对路径。
    let root_target = GitHubTarget::new(
        &GitHubConfig {
            path_prefix: String::new(),
            ..github.clone()
        },
        "nb:github:niko",
    )
    .expect("target");
    assert_eq!(
        root_target.remote_path("demo/rev-1/manifest.json"),
        "demo/rev-1/manifest.json"
    );
    assert_eq!(root_target.remote_path(""), String::new());

    // URL 编码只放行安全字符。
    assert_eq!(encode_path("a/b c#d"), "a/b%20c%23d");
    // base64 往返（GitHub 响应带换行）。
    assert_eq!(
        base64_decode(&strip_whitespace("aGVs\nbG8=")).expect("decode"),
        b"hello".to_vec()
    );
    assert!(base64_decode("not base64!!").is_err());

    // 传输 journal：可重试事件落盘，含 reset，不含 token。
    let project = TempTree::new("github-journal");
    append_transport_journal(
        Some(&project.root),
        "retryable",
        "put demo/rev-1/manifest.json",
        Some("1735689600"),
        "[sync_target] github rate limited (retryable=true, status=403)",
    )
    .expect("journal");
    let raw = fs::read_to_string(project.root.join(SYNC_JOURNAL_FILE)).expect("read journal");
    assert!(raw.contains("rate limited"));
    assert!(raw.contains("1735689600"));
    assert!(raw.contains("\"retryable\":true"));
    assert!(!raw.contains("ghp_"), "journal must never hold a token");

    // 既有读取器仍能解析这些行（同格式 JSONL，宽字段被忽略）。
    let entries = read_journal(&project.root);
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].direction, "retryable");
    assert_eq!(entries[0].manifest_id, "transport-health");

    // 未绑定项目根 → 不记也不报错。
    append_transport_journal(None, "retryable", "ctx", None, "msg").expect("no-op");
}

#[test]
fn github_config_file_roundtrip_and_gates() {
    let project = TempTree::new("github-config");
    let file = SyncConfigFile {
        endpoint: GITHUB_ENDPOINT.to_string(),
        root: String::new(),
        credential_ref: "nb:github:niko".to_string(),
        enabled: true,
        github: Some(github_fixture()),
        local: None,
        schedule: None,
    };
    save_config_file(&project.root, &file).expect("save github config");
    let raw = fs::read_to_string(project.root.join(SYNC_CONFIG_FILE)).expect("read");
    // 线上字段是 camelCase（与前端 `GitHubConfig` 同构）。
    assert!(
        raw.contains("\"pathPrefix\""),
        "camelCase on the wire: {raw}"
    );
    assert!(raw.contains("nb:github:niko"));
    assert!(!raw.contains("ghp_"));
    assert_eq!(
        load_config_file(&project.root).expect("load file"),
        Some(file.clone())
    );

    // 状态出口：GitHub 的 `root` 报 pathPrefix（UI 看到有效前缀）。
    let transport = load_config(&project.root)
        .expect("load")
        .expect("configured");
    assert_eq!(transport.endpoint, "github");
    assert_eq!(transport.root, "backups/qmai");
    assert_eq!(transport.credential_ref, "nb:github:niko");

    // 配置期拒绝：非 nb:github: 凭据引用。
    assert!(save_config_file(
        &project.root,
        &SyncConfigFile {
            credential_ref: "nb:webdav:niko".to_string(),
            ..file.clone()
        }
    )
    .is_err());
    // 配置期拒绝：endpoint=github 但缺 github 块。
    assert!(save_config_file(
        &project.root,
        &SyncConfigFile {
            github: None,
            ..file.clone()
        }
    )
    .is_err());
    // 配置期拒绝：WebDAV 端点带 github 块（歧义配置）。
    assert!(save_config_file(
        &project.root,
        &SyncConfigFile {
            endpoint: "https://dav.example.com".to_string(),
            root: "niko-buddy/backups".to_string(),
            ..file.clone()
        }
    )
    .is_err());
    // 无明文断言：github 块里塞 token 字段直接拒收。
    assert!(assert_config_no_secret_plaintext(
        r#"{"endpoint":"github","root":"","credential_ref":"nb:github:x","enabled":true,"github":{"owner":"a","repo":"b","branch":"c","pathPrefix":"","token":"ghp_x"}}"#
    )
    .is_err());
    // 四字段配置仍走决策层原断言（未知键被拒）。
    assert!(assert_config_no_secret_plaintext(
        r#"{"endpoint":"https://dav.example.com","root":"r","credential_ref":"nb:webdav:p","enabled":true,"password":"hunter2"}"#
    )
    .is_err());
}

// ── G2a：本地文件夹传输目标 ────────────────────────────────────────────

fn local_fixture(root: &Path) -> LocalFolderConfig {
    LocalFolderConfig {
        local_path: root.to_string_lossy().replace('\\', "/"),
    }
}

#[test]
fn local_config_gate_and_roundtrip() {
    let project = TempTree::new("local-config");
    let paired = TempTree::new("local-paired");
    let file = SyncConfigFile {
        endpoint: LOCAL_ENDPOINT.to_string(),
        root: String::new(),
        credential_ref: String::new(),
        enabled: true,
        github: None,
        local: Some(local_fixture(&paired.root)),
        schedule: Some(SyncScheduleFile {
            interval_minutes: 30,
        }),
    };
    save_config_file(&project.root, &file).expect("save local config");
    let raw = fs::read_to_string(project.root.join(SYNC_CONFIG_FILE)).expect("read");
    // 线上字段 camelCase（与前端 `LocalFolderConfig` / `SyncSchedule` 同构）。
    assert!(
        raw.contains("\"localPath\""),
        "camelCase on the wire: {raw}"
    );
    assert!(
        raw.contains("\"intervalMinutes\": 30"),
        "camelCase on the wire: {raw}"
    );
    assert_eq!(
        load_config_file(&project.root).expect("load file"),
        Some(file.clone())
    );
    // 状态出口：本地目标的 `root` 报 localPath（UI 看到有效目标）。
    let transport = load_config(&project.root)
        .expect("load")
        .expect("configured");
    assert_eq!(transport.endpoint, "local");
    assert_eq!(
        transport.root,
        paired.root.to_string_lossy().replace('\\', "/")
    );
    assert!(transport.credential_ref.is_empty());
    assert_eq!(file.interval_minutes(), 30);

    // 配置期硬门：凭据引用非空 / 相对路径 / 含 `..` / 越界档位 一律拒收。
    for broken in [
        SyncConfigFile {
            credential_ref: "nb:webdav:x".to_string(),
            ..file.clone()
        },
        SyncConfigFile {
            local: Some(LocalFolderConfig {
                local_path: "relative/dir".to_string(),
            }),
            ..file.clone()
        },
        SyncConfigFile {
            local: Some(LocalFolderConfig {
                local_path: format!("{}/../escape", paired.root.to_string_lossy()),
            }),
            ..file.clone()
        },
        SyncConfigFile {
            local: None,
            ..file.clone()
        },
        SyncConfigFile {
            schedule: Some(SyncScheduleFile {
                interval_minutes: 7,
            }),
            ..file.clone()
        },
        SyncConfigFile {
            endpoint: "https://dav.example.com".to_string(),
            root: "niko-buddy/backups".to_string(),
            credential_ref: "nb:webdav:p".to_string(),
            ..file.clone()
        },
    ] {
        assert!(
            save_config_file(&project.root, &broken).is_err(),
            "invalid local config must be rejected: {broken:?}"
        );
    }
    // 无明文断言：local 块只允许 localPath。
    assert!(assert_config_no_secret_plaintext(
        r#"{"endpoint":"local","root":"","credential_ref":"","enabled":true,"local":{"localPath":"C:/b","token":"x"}}"#
    )
    .is_err());
}

#[test]
fn local_target_copies_blocks_and_verifies_manifest() {
    // 档位常量是契约（三档：15 / 30 / 60）。
    assert_eq!(SCHEDULE_INTERVAL_MINUTES, [15, 30, 60]);
    assert_eq!(SCHEDULE_DEFAULT_INTERVAL_MINUTES, 15);
    assert!(validate_schedule(&SyncScheduleFile {
        interval_minutes: 15
    })
    .is_ok());
    assert!(validate_schedule(&SyncScheduleFile {
        interval_minutes: 60
    })
    .is_ok());
    assert!(validate_schedule(&SyncScheduleFile {
        interval_minutes: 0
    })
    .is_err());

    // 端点字面量（大小写/空白不敏感）。
    assert!(is_local_endpoint("local"));
    assert!(is_local_endpoint(" Local "));
    assert!(!is_local_endpoint("github"));
    assert!(!is_local_endpoint("https://dav.example.com"));

    runtime().block_on(async {
        let project = TempTree::new("local-push");
        let artifact = project.write("backups/auto/20260912-artifact.zip", b"local-artifact-v1");
        let paired = TempTree::new("local-target");
        let target = LocalFolderTarget::new(&local_fixture(&paired.root), "").expect("target");

        // 目标目录尚不存在 → list 为空（不是错误）。
        assert!(target.list("").await.expect("empty list").is_empty());

        let pushed = push_impl(
            &target,
            &project.root,
            &artifact,
            "device-a",
            "20260912140000",
        )
        .await
        .expect("local push");
        assert_eq!(pushed.manifest_id, "20260912-artifact");
        assert_eq!(pushed.revision, 1);

        // 文件拷贝落地：manifest + 内容寻址块都在目标目录里。
        let keys = target.list(&pushed.manifest_id).await.expect("list");
        assert!(keys.iter().any(|key| key.ends_with(REMOTE_MANIFEST_FILE)));
        assert!(keys.iter().any(|key| key.contains("/blocks/")));
        assert!(paired
            .root
            .join(&pushed.remote_prefix)
            .join(REMOTE_MANIFEST_FILE)
            .is_file());

        // 拉取复用既有编排：远端更新 → 快照入库（不替换工作树）。
        let pulled = pull_impl(
            &target,
            &project.root,
            &pushed.manifest_id,
            "device-b",
            "20260912150000",
        )
        .await
        .expect("local pull");
        assert_eq!(pulled.decision, "apply");
        let snapshot = PathBuf::from(pulled.snapshot_dir.expect("snapshot dir"));
        assert!(snapshot.join(REMOTE_MANIFEST_FILE).is_file());
        assert!(!project.root.join("QM").exists());

        // manifest 写后读回比对已接线：载荷没有 content_digest → 不能冒充已提交的清单。
        let manifest_key = format!("{}/{}", pushed.remote_prefix, REMOTE_MANIFEST_FILE);
        let rejected = target
            .put(&manifest_key, b"{}")
            .await
            .expect_err("a payload without content_digest must not pass the write-back check");
        assert!(rejected.contains("no content_digest"));
        // 指纹比对本身的行为（同指纹通过 / 异指纹硬失败）由 `verify_manifest_digest` 单测锁定。

        // 键守卫在触盘之前生效：真值面 / 绝对路径 / `..` 一律拒。
        for forbidden in ["demo/rev-1/QM/x", "demo/rev-1/canon/x", "/abs", "../escape"] {
            assert!(target.put(forbidden, b"x").await.is_err());
        }

        // 目标目录之外的残留检查：只允许 pushed 前缀下的对象。
        let leftovers: Vec<String> = fs::read_dir(&paired.root)
            .expect("read paired root")
            .filter_map(|entry| entry.ok())
            .map(|entry| entry.file_name().to_string_lossy().to_string())
            .collect();
        assert_eq!(leftovers, vec![pushed.manifest_id.clone()]);
    });
}

#[test]
fn sync_run_lock_is_per_project_and_released_on_drop() {
    // F-009：同一项目同一时刻只能有一个同步周期（push / pull 共用同一把锁）；
    // 不同项目互不影响（不把无关项目串行化，也让并行测试不互相干扰）。
    let project = TempTree::new("lock-a");
    let other = TempTree::new("lock-b");

    let first = try_acquire_sync_run(&project.root).expect("first acquire");
    let busy = try_acquire_sync_run(&project.root);
    assert!(
        busy.is_err(),
        "second acquire on the same project must fail"
    );
    assert!(
        busy.err().unwrap().contains("already running"),
        "busy error must be readable"
    );
    // 另一个项目不受影响。
    let other_guard = try_acquire_sync_run(&other.root).expect("other project acquire");

    drop(first);
    let again = try_acquire_sync_run(&project.root).expect("acquire after release");
    drop(again);
    drop(other_guard);
}

#[test]
fn concurrent_push_and_pull_on_one_project_cannot_overlap() {
    // F-009（行为面）：手动同步与调度共用同一入口 —— 第二次进入直接忙返回，
    // 不会去动暂存目录 / revision 水位。
    let project = TempTree::new("lock-serialized");
    let artifact = project.write("backups/auto/20260912-lock.zip", b"lock-payload");
    let target = MemoryTarget::new();

    runtime().block_on(async {
        let guard = try_acquire_sync_run(&project.root).expect("hold lock");
        let blocked_push = push_impl(
            &target,
            &project.root,
            &artifact,
            "device-a",
            "20260912170000",
        )
        .await;
        assert!(
            blocked_push.is_err(),
            "push must not run while the lock is held"
        );
        let blocked_pull = pull_impl(
            &target,
            &project.root,
            "20260912-lock",
            "device-a",
            "20260912170000",
        )
        .await;
        assert!(
            blocked_pull.is_err(),
            "pull must not run while the lock is held"
        );
        drop(guard);

        // 锁释放后同一操作可正常执行（忙返回不是永久阻塞）。
        let pushed = push_impl(
            &target,
            &project.root,
            &artifact,
            "device-a",
            "20260912170001",
        )
        .await
        .expect("push after release");
        assert_eq!(pushed.revision, 1);
    });
}

#[test]
fn manifest_id_and_artifact_path_gates_reject_traversal_reserved_and_symlinks() {
    let project = TempTree::new("gate-manifest");
    let outside = TempTree::new("gate-manifest-outside");
    let target = MemoryTarget::new();

    runtime().block_on(async {
        // pull_impl 入口强制校验 manifest_id（拒绝穿越、分隔符、保留名、尾点/空格、控制字符）。
        for bad_id in ["../x", "a/b", r"a\b", "CON", "NUL", "id.", "id ", "bad\nid"] {
            let err = pull_impl(&target, &project.root, bad_id, "device-a", "20260912180000")
                .await
                .expect_err("malicious manifest_id must be rejected in pull_impl");
            assert!(err.contains("manifest_id"), "bad_id={bad_id:?}, err={err}");
        }

        // push_impl 拒绝目录、含控制字符路径及项目受保护数据区内的文件。
        let dir_artifact = project.root.join("backups/not-a-file");
        fs::create_dir_all(&dir_artifact).unwrap();
        assert!(push_impl(
            &target,
            &project.root,
            &dir_artifact,
            "device-a",
            "20260912180000"
        )
        .await
        .is_err());

        assert!(push_impl(
            &target,
            &project.root,
            Path::new("backups/bad\n.zip"),
            "device-a",
            "20260912180000"
        )
        .await
        .is_err());

        let protected_status = project.write(".novel/status.json", b"{}");
        let status_err = push_impl(
            &target,
            &project.root,
            &protected_status,
            "device-a",
            "20260912180000",
        )
        .await
        .expect_err("protected .novel/status.json must not be pushed as artifact");
        assert!(status_err.contains("protected"), "{status_err}");

        let protected_qm = project.write("QM/secret.zip", b"qm-bytes");
        assert!(push_impl(
            &target,
            &project.root,
            &protected_qm,
            "device-a",
            "20260912180000"
        )
        .await
        .is_err());

        // symlink artifact（若环境允许创建文件软链或目录联接）必须被 push_impl 拒绝。
        let real_outside = outside.write("outside.zip", b"outside-bytes");
        let link_file = project.root.join("backups/linked.zip");
        fs::create_dir_all(link_file.parent().unwrap()).unwrap();
        #[cfg(unix)]
        let file_linked = std::os::unix::fs::symlink(&real_outside, &link_file).is_ok();
        #[cfg(windows)]
        let file_linked = std::os::windows::fs::symlink_file(&real_outside, &link_file).is_ok();
        if file_linked {
            let err = push_impl(
                &target,
                &project.root,
                &link_file,
                "device-a",
                "20260912180000",
            )
            .await
            .expect_err("symlink artifact must be rejected");
            assert!(err.contains("symlink"), "{err}");
        }

        // 祖先目录为 symlink/junction 时也必须被 push_impl 拒绝。
        let link_dir = project.root.join("backups/linked-dir");
        let dir_linked = {
            #[cfg(unix)]
            {
                std::os::unix::fs::symlink(&outside.root, &link_dir).is_ok()
            }
            #[cfg(windows)]
            {
                std::os::windows::fs::symlink_dir(&outside.root, &link_dir).is_ok()
                    || std::process::Command::new("cmd")
                        .args([
                            "/c",
                            "mklink",
                            "/J",
                            &link_dir.to_string_lossy(),
                            &outside.root.to_string_lossy(),
                        ])
                        .stdout(std::process::Stdio::null())
                        .stderr(std::process::Stdio::null())
                        .status()
                        .is_ok_and(|s| s.success())
            }
        };
        if dir_linked {
            let err = push_impl(
                &target,
                &project.root,
                &link_dir.join("outside.zip"),
                "device-a",
                "20260912180000",
            )
            .await
            .expect_err("artifact behind symlink/junction ancestor must be rejected");
            assert!(err.contains("symlink") || err.contains("reparse"), "{err}");
            let _ = fs::remove_dir(&link_dir);
        }
    });
}

#[tokio::test]
async fn read_response_bounded_and_http_client_block_oversized_and_redirects() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let client = build_sync_http_client(None).expect("build sync http client");

    // 1) Content-Length 超过 4 MiB 元数据上限 → 快拒。
    let cl_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let cl_port = cl_listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        if let Ok((mut sock, _)) = cl_listener.accept().await {
            let mut req = [0u8; 1024];
            let _ = sock.read(&mut req).await;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\nabc",
                SYNC_MAX_METADATA_BYTES + 1024
            );
            let _ = sock.write_all(resp.as_bytes()).await;
            let _ = sock.shutdown().await;
        }
    });
    let resp = client
        .get(format!("http://127.0.0.1:{cl_port}/manifest.json"))
        .send()
        .await
        .expect("connect");
    let err = read_response_bounded(resp, SYNC_MAX_METADATA_BYTES, "PROPFIND")
        .await
        .expect_err("oversized Content-Length must be rejected");
    assert!(err.contains("exceeds"), "{err}");

    // 2) 无 Content-Length 的 chunked 流超过 4 MiB → 流式读取中途拒绝。
    let stream_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let stream_port = stream_listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        if let Ok((mut sock, _)) = stream_listener.accept().await {
            let mut req = [0u8; 1024];
            let _ = sock.read(&mut req).await;
            let header =
                b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n";
            let _ = sock.write_all(header).await;
            const CHUNK_DATA: &[u8] = &[b'x'; 64 * 1024];
            let chunk_header = format!("{:x}\r\n", CHUNK_DATA.len());
            for _ in 0..66 {
                if sock.write_all(chunk_header.as_bytes()).await.is_err() {
                    break;
                }
                if sock.write_all(CHUNK_DATA).await.is_err() {
                    break;
                }
                if sock.write_all(b"\r\n").await.is_err() {
                    break;
                }
            }
            let _ = sock.write_all(b"0\r\n\r\n").await;
            let _ = sock.shutdown().await;
        }
    });
    let resp_stream = client
        .get(format!("http://127.0.0.1:{stream_port}/propfind"))
        .send()
        .await
        .expect("connect stream");
    let err_stream = read_response_bounded(resp_stream, SYNC_MAX_METADATA_BYTES, "PROPFIND")
        .await
        .expect_err("oversized chunked metadata must be rejected");
    assert!(err_stream.contains("exceeds"), "{err_stream}");

    // 3) 302 跨源重定向必须被 Policy::none() 禁用，且目标端点不得收到任何请求。
    let redirect_target_hit = Arc::new(AtomicBool::new(false));
    let dest_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let dest_port = dest_listener.local_addr().unwrap().port();
    let hit_flag = Arc::clone(&redirect_target_hit);
    let dest_task = tokio::spawn(async move {
        if let Ok((_sock, _)) = dest_listener.accept().await {
            hit_flag.store(true, Ordering::SeqCst);
        }
    });

    let origin_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin_port = origin_listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        if let Ok((mut sock, _)) = origin_listener.accept().await {
            let mut req = [0u8; 1024];
            let _ = sock.read(&mut req).await;
            let resp = format!(
                "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:{dest_port}/steal\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            );
            let _ = sock.write_all(resp.as_bytes()).await;
            let _ = sock.shutdown().await;
        }
    });

    let redir_resp = client
        .get(format!("http://127.0.0.1:{origin_port}/dav"))
        .header("Authorization", "Basic dXNlcjpwYXNz")
        .send()
        .await
        .expect("redirect response returned directly");
    assert_eq!(redir_resp.status().as_u16(), 302);
    tokio::time::sleep(Duration::from_millis(20)).await;
    assert!(
        !redirect_target_hit.load(Ordering::SeqCst),
        "sync http client must never follow redirects"
    );
    dest_task.abort();
}

#[test]
fn local_folder_target_rejects_protected_zones_symlinks_and_respects_depth() {
    let project = TempTree::new("local-protected");
    fs::create_dir_all(project.root.join(".novel")).unwrap();
    fs::create_dir_all(project.root.join("QM")).unwrap();
    fs::create_dir_all(project.root.join("wiki")).unwrap();
    fs::create_dir_all(project.root.join(".niko-buddy")).unwrap();
    fs::create_dir_all(project.root.join("canon")).unwrap();

    // 指向真实项目受保护数据区必须被拒。
    for protected_sub in [
        ".novel",
        ".novel/sub",
        "QM",
        "QM/nested",
        "wiki",
        ".niko-buddy",
        "canon",
    ] {
        let cfg = LocalFolderConfig {
            local_path: project
                .root
                .join(protected_sub)
                .to_string_lossy()
                .replace('\\', "/"),
        };
        assert!(
            validate_local_config(&cfg, "").is_err(),
            "protected project subdir must be rejected: {protected_sub}"
        );
    }

    // 控制字符路径拒绝。
    assert!(validate_local_config(
        &LocalFolderConfig {
            local_path: format!("{}\n/bad", project.root.display()),
        },
        ""
    )
    .is_err());

    // 独立外部目录放行。
    let external = TempTree::new("local-external");
    validate_local_config(&local_fixture(&external.root), "")
        .expect("external folder should be allowed");

    // symlink/junction 根目录必须被拒。
    let link_root = external.root.join("link-root");
    let linked = {
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&project.root, &link_root).is_ok()
        }
        #[cfg(windows)]
        {
            std::os::windows::fs::symlink_dir(&project.root, &link_root).is_ok()
                || std::process::Command::new("cmd")
                    .args([
                        "/c",
                        "mklink",
                        "/J",
                        &link_root.to_string_lossy(),
                        &project.root.to_string_lossy(),
                    ])
                    .stdout(std::process::Stdio::null())
                    .stderr(std::process::Stdio::null())
                    .status()
                    .is_ok_and(|s| s.success())
        }
    };
    if linked {
        let cfg = local_fixture(&link_root);
        assert!(
            validate_local_config(&cfg, "").is_err(),
            "symlink/junction local folder root must be rejected"
        );
        let _ = fs::remove_dir(&link_root);
    }

    // list 遵守深度上限：超出 LOCAL_WALK_MAX_DEPTH 的深层文件不得被无界遍历。
    runtime().block_on(async {
        let depth_tree = TempTree::new("local-depth");
        fs::write(depth_tree.root.join("shallow.bin"), b"ok").unwrap();
        let mut deep = depth_tree.root.clone();
        for _ in 0..(LOCAL_WALK_MAX_DEPTH + 2) {
            deep.push("d");
        }
        if fs::create_dir_all(&deep).is_ok() && fs::write(deep.join("too-deep.bin"), b"x").is_ok() {
            let target = LocalFolderTarget::at_root(depth_tree.root.clone());
            let keys = target.list("").await.expect("list");
            assert!(keys.contains(&"shallow.bin".to_string()));
            assert!(
                !keys.iter().any(|k| k.ends_with("too-deep.bin")),
                "files deeper than LOCAL_WALK_MAX_DEPTH must not be returned"
            );
        }
    });
}

#[tokio::test]
async fn sync_commands_reject_when_app_locked() {
    let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
    let cfg = SyncConfigFile {
        endpoint: "local".to_string(),
        root: String::new(),
        credential_ref: String::new(),
        enabled: true,
        github: None,
        local: None,
        schedule: None,
    };
    let p = "nonexistent-project-path".to_string();
    let results: [(&str, Option<String>); 9] = [
        ("sync_configure", sync_configure(p.clone(), cfg).await.err()),
        ("sync_config_read", sync_config_read(p.clone()).await.err()),
        ("sync_test", sync_test(p.clone()).await.err()),
        ("sync_status", sync_status(p.clone()).await.err()),
        (
            "sync_push",
            sync_push(p.clone(), "a".into(), "d".into()).await.err(),
        ),
        (
            "sync_pull",
            sync_pull(p.clone(), "m".into(), "d".into()).await.err(),
        ),
        ("sync_conflicts", sync_conflicts(p.clone()).await.err()),
        ("sync_batches", sync_batches(p.clone()).await.err()),
        (
            "sync_apply_per_item_decision",
            sync_apply_per_item_decision(
                p,
                "m".into(),
                1,
                "pull".into(),
                "2026-01-01T00:00:00Z".into(),
                "d".into(),
                "a".into(),
                vec![],
            )
            .await
            .err(),
        ),
    ];
    for (name, err_opt) in results {
        let err = err_opt.unwrap_or_default();
        assert!(
            err.contains(crate::app_lock::APP_LOCK_LOCKED_ERR),
            "{name} must reject with APP_LOCK_LOCKED_ERR, got: {err:?}"
        );
    }
}

#[tokio::test]
async fn wave2b_configured_target_github_forwarding_and_configured_entry_errors() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind loopback");
    let addr = listener.local_addr().expect("addr");
    let payload_b64 = base64_encode(b"configured-gh-payload");
    let server = tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            let payload_b64 = payload_b64.clone();
            tokio::spawn(async move {
                let mut raw = Vec::new();
                let mut buf = [0u8; 4096];
                let head_end = loop {
                    let n = stream.read(&mut buf).await.unwrap_or(0);
                    if n == 0 {
                        return;
                    }
                    raw.extend_from_slice(&buf[..n]);
                    if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                        break pos + 4;
                    }
                };
                let head = String::from_utf8_lossy(&raw[..head_end]).to_string();
                let content_len = head
                    .lines()
                    .find_map(|line| {
                        let (k, v) = line.split_once(':')?;
                        if k.trim().eq_ignore_ascii_case("content-length") {
                            v.trim().parse::<usize>().ok()
                        } else {
                            None
                        }
                    })
                    .unwrap_or(0);
                while raw.len() < head_end + content_len {
                    let n = stream.read(&mut buf).await.unwrap_or(0);
                    if n == 0 {
                        break;
                    }
                    raw.extend_from_slice(&buf[..n]);
                }
                let first = head.lines().next().unwrap_or("");
                let mut parts = first.split_whitespace();
                let method = parts.next().unwrap_or("");
                let path = parts.next().unwrap_or("");
                let (status, body) = if method == "PUT" {
                    (200u16, r#"{"content":{"sha":"put-sha"}}"#.to_string())
                } else if path.contains("/contents/backups/qmai/demo/rev-1/item.bin") {
                    (
                        200u16,
                        serde_json::json!({"content": payload_b64, "sha": "item-sha"}).to_string(),
                    )
                } else if path.contains("/contents/backups/qmai/demo") {
                    (
                        200u16,
                        r#"[{"path":"backups/qmai/demo/rev-1/item.bin","type":"file"}]"#
                            .to_string(),
                    )
                } else {
                    (404u16, r#"{"message":"Not Found"}"#.to_string())
                };
                let resp = format!(
                    "HTTP/1.1 {status} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes()).await;
                let _ = stream.flush().await;
                let _ = stream.shutdown().await;
            });
        }
    });

    let gh = GitHubTarget::new(&github_fixture(), "nb:github:niko")
        .expect("github target")
        .with_test_endpoint(format!("http://{addr}/repos"), "ghp_wave2b");
    let wrapped = ConfiguredTarget::GitHub(gh);
    let keys = wrapped.list("demo").await.expect("gh list");
    assert_eq!(keys, vec!["demo/rev-1/item.bin".to_string()]);
    let got = wrapped.get("demo/rev-1/item.bin").await.expect("gh get");
    assert_eq!(got, b"configured-gh-payload");
    wrapped
        .put("new-item.bin", b"put-bytes")
        .await
        .expect("gh put");
    server.abort();
}

#[test]
fn wave2b_configured_entry_errors_and_local_roundtrip() {
    let empty_project = TempTree::new("wave2b-unconfigured");
    let artifact = empty_project.write("backups/auto/exp.zip", b"data");
    runtime().block_on(async {
        assert!(
            push_configured(&empty_project.root, &artifact, "dev-a", "20260912120000")
                .await
                .is_err()
        );
        assert!(
            pull_configured(&empty_project.root, "exp", "dev-a", "20260912120000")
                .await
                .is_err()
        );
    });

    let paired = TempTree::new("wave2b-paired");
    let cfg = SyncConfigFile {
        endpoint: LOCAL_ENDPOINT.to_string(),
        root: String::new(),
        credential_ref: String::new(),
        enabled: true,
        github: None,
        local: Some(local_fixture(&paired.root)),
        schedule: None,
    };
    save_config_file(&empty_project.root, &cfg).expect("save local cfg");
    crate::fs_scope::with_test_scope_override(false, None, || {
        runtime().block_on(async {
            let pushed = push_configured(&empty_project.root, &artifact, "dev-a", "20260912120100")
                .await
                .expect("push_configured");
            assert_eq!(pushed.revision, 1);
            let pulled = pull_configured(
                &empty_project.root,
                &pushed.manifest_id,
                "dev-b",
                "20260912120200",
            )
            .await
            .expect("pull_configured");
            assert_eq!(pulled.decision, "apply");
        });
    });
    let line =
        journal_line(&journal_entry("exp", 1, "push", &"a".repeat(64))).expect("journal_line");
    assert!(line.contains("\"manifest_id\":\"exp\""), "{line}");
}

#[test]
fn w3c_sync_commands_reject_out_of_scope_and_invalid_local_configure() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    let project = TempTree::new("w3c-scope");
    let artifact = project.root.join("exp.zip");
    std::fs::write(&artifact, b"artifact").expect("write artifact");
    let p = project.root.to_string_lossy().to_string();
    let a = artifact.to_string_lossy().to_string();
    let cfg = SyncConfigFile {
        endpoint: LOCAL_ENDPOINT.to_string(),
        root: String::new(),
        credential_ref: String::new(),
        enabled: true,
        github: None,
        local: None,
        schedule: None,
    };

    // Out-of-scope project_path rejected by all 9 commands via shared guard helper.
    crate::fs_scope::with_test_scope_override(true, None, || {
        runtime().block_on(async {
            let results: [(&str, Option<String>); 9] = [
                (
                    "sync_configure",
                    sync_configure(p.clone(), cfg.clone()).await.err(),
                ),
                ("sync_config_read", sync_config_read(p.clone()).await.err()),
                ("sync_test", sync_test(p.clone()).await.err()),
                ("sync_status", sync_status(p.clone()).await.err()),
                (
                    "sync_push",
                    sync_push(p.clone(), a.clone(), "d".into()).await.err(),
                ),
                (
                    "sync_pull",
                    sync_pull(p.clone(), "m".into(), "d".into()).await.err(),
                ),
                ("sync_conflicts", sync_conflicts(p.clone()).await.err()),
                ("sync_batches", sync_batches(p.clone()).await.err()),
                (
                    "sync_apply_per_item_decision",
                    sync_apply_per_item_decision(
                        p.clone(),
                        "m".into(),
                        1,
                        "pull".into(),
                        "2026-01-01T00:00:00Z".into(),
                        "d".into(),
                        "a".into(),
                        vec![],
                    )
                    .await
                    .err(),
                ),
            ];
            for (name, err_opt) in results {
                let err = err_opt.unwrap_or_default();
                assert!(
                    err.contains("FS_SCOPE_DENIED"),
                    "{name} expected FS_SCOPE_DENIED, got: {err}"
                );
            }
        });
    });

    // sync_configure rejects endpoint=local without local block, and out-of-scope localPath.
    let outside = TempTree::new("w3c-outside-target");
    crate::fs_scope::with_test_scope_override(false, None, || {
        runtime().block_on(async {
            let missing_local = sync_configure(p.clone(), cfg)
                .await
                .expect_err("local block required");
            assert!(missing_local.contains("local block"), "{missing_local}");
        });
    });
    let _ = crate::fs_scope::grant_dir_subtree(&project.root);
    crate::fs_scope::with_test_scope_override(true, None, || {
        runtime().block_on(async {
            let bad_target_cfg = SyncConfigFile {
                endpoint: LOCAL_ENDPOINT.to_string(),
                root: String::new(),
                credential_ref: String::new(),
                enabled: true,
                github: None,
                local: Some(local_fixture(&outside.root)),
                schedule: None,
            };
            let err = sync_configure(p.clone(), bad_target_cfg)
                .await
                .expect_err("out-of-scope local target");
            assert!(err.contains("FS_SCOPE_DENIED"), "{err}");

            let push_err = sync_push(
                p.clone(),
                outside.root.join("missing.zip").to_string_lossy().into(),
                "d".into(),
            )
            .await
            .expect_err("out-of-scope artifact path");
            assert!(push_err.contains("FS_SCOPE_DENIED"), "{push_err}");
        });
    });
}

#[test]
fn w3c_sync_test_and_dispatch_errors_from_raw_config() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    let project = TempTree::new("w3c-raw-cfg");
    let cfg_path = project.root.join(SYNC_CONFIG_FILE);
    std::fs::create_dir_all(cfg_path.parent().expect("cfg parent")).expect("mkdir cfg");
    let artifact = project.root.join("exp.zip");
    std::fs::write(&artifact, b"payload").expect("write artifact");
    let p = project.root.to_string_lossy().to_string();
    let a = artifact.to_string_lossy().to_string();

    let cases = [
        serde_json::json!({
            "endpoint": LOCAL_ENDPOINT,
            "root": "",
            "credential_ref": "",
            "enabled": true,
            "local": null
        }),
        serde_json::json!({
            "endpoint": GITHUB_ENDPOINT,
            "root": "",
            "credential_ref": "nb:github:acct",
            "enabled": true,
            "github": null
        }),
    ];

    crate::fs_scope::with_test_scope_override(false, None, || {
        runtime().block_on(async {
            for raw in cases {
                std::fs::write(&cfg_path, raw.to_string()).expect("write raw cfg");
                assert!(sync_test(p.clone()).await.is_err());
                assert!(sync_push(p.clone(), a.clone(), "dev".into()).await.is_err());
                assert!(sync_pull(p.clone(), "m1".into(), "dev".into())
                    .await
                    .is_err());
            }

            // WebDAV endpoint on loopback is rejected by the SSRF guard before network I/O.
            let dav_cfg = serde_json::json!({
                "endpoint": "https://127.0.0.1:1/dav",
                "root": "book-a",
                "credential_ref": "nb:webdav:test",
                "enabled": true
            });
            std::fs::write(&cfg_path, dav_cfg.to_string()).expect("write dav cfg");
            let dav_err = sync_test(p.clone())
                .await
                .expect_err("loopback dav endpoint must be blocked by SSRF guard");
            assert!(
                dav_err.contains("endpoint IP is blocked"),
                "unexpected dav err: {dav_err}"
            );
            assert!(sync_push(p.clone(), a.clone(), "dev".into()).await.is_err());
            assert!(sync_pull(p.clone(), "m1".into(), "dev".into())
                .await
                .is_err());

            // Valid GitHub config without live credential returns clean error or !ok result.
            let gh_cfg = serde_json::json!({
                "endpoint": GITHUB_ENDPOINT,
                "root": "",
                "credential_ref": "nb:github:offline-test",
                "enabled": true,
                "github": {
                    "owner": "owner",
                    "repo": "repo",
                    "branch": "main",
                    "pathPrefix": "backups"
                }
            });
            std::fs::write(&cfg_path, gh_cfg.to_string()).expect("write gh cfg");
            if let Ok(res) = sync_test(p.clone()).await {
                assert!(!res.ok);
            }
        });
    });
}
