// SPDX-License-Identifier: GPL-3.0-only

use super::*;
use std::collections::{HashSet, VecDeque};
use std::io::Write;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipWriter};

use crate::commands::sync_target::{pull_impl, push_impl, SyncTarget};
use crate::commands::sync_target_github::{GitHubConfig, GitHubTarget};
use crate::commands::sync_target_webdav::{base64_encode, WebDavTarget};
use crate::snapshot_timemachine::snapshot::{
    snapshot_list_chain, snapshot_preview_point, snapshot_restore_atomic,
};

struct TempTestDir {
    root: PathBuf,
}

impl TempTestDir {
    fn new(tag: &str) -> Self {
        let root =
            std::env::temp_dir().join(format!("niko-sync-retry-{tag}-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).expect("create temp test dir");
        Self { root }
    }

    fn write(&self, rel: &str, bytes: &[u8]) -> PathBuf {
        let path = self.root.join(rel);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).expect("create parent dir");
        }
        fs::write(&path, bytes).expect("write fixture file");
        path
    }
}

impl Drop for TempTestDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

fn test_runtime() -> tokio::runtime::Runtime {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("build tokio runtime")
}

fn write_zip_entries(path: &Path, entries: &[(&str, &[u8])]) {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).expect("create zip parent");
    }
    let file = fs::File::create(path).expect("create zip file");
    let mut zip = ZipWriter::new(file);
    let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
    for (name, bytes) in entries {
        zip.start_file(*name, opts).expect("start zip entry");
        zip.write_all(bytes).expect("write zip entry");
    }
    zip.finish().expect("finish zip");
}

type ScriptedHttpReply = (u16, Vec<(&'static str, &'static str)>, Vec<u8>);

async fn spawn_scripted_http(
    responses: Vec<ScriptedHttpReply>,
) -> (String, Arc<AtomicUsize>, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind loopback");
    let addr = listener.local_addr().expect("local addr");
    let hits = Arc::new(AtomicUsize::new(0));
    let hits_bg = Arc::clone(&hits);
    let mut queue = VecDeque::from(responses);
    let handle = tokio::spawn(async move {
        while let Some((status, headers, body)) = queue.pop_front() {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            hits_bg.fetch_add(1, Ordering::SeqCst);
            let mut buf = [0u8; 8192];
            let _ = stream.read(&mut buf).await;
            let mut head = format!(
                "HTTP/1.1 {status} Status\r\nContent-Length: {}\r\n",
                body.len()
            );
            for (k, v) in headers {
                head.push_str(&format!("{k}: {v}\r\n"));
            }
            head.push_str("Connection: close\r\n\r\n");
            let _ = stream.write_all(head.as_bytes()).await;
            let _ = stream.write_all(&body).await;
            let _ = stream.shutdown().await;
        }
    });
    (format!("http://{addr}"), hits, handle)
}

struct CountingDedupTarget {
    objects: Mutex<BTreeMap<String, Vec<u8>>>,
    preexisting: Mutex<HashSet<String>>,
    put_keys: Mutex<Vec<String>>,
    exists_keys: Mutex<Vec<String>>,
    fail_exists: bool,
}

impl CountingDedupTarget {
    fn new(fail_exists: bool) -> Self {
        Self {
            objects: Mutex::new(BTreeMap::new()),
            preexisting: Mutex::new(HashSet::new()),
            put_keys: Mutex::new(Vec::new()),
            exists_keys: Mutex::new(Vec::new()),
            fail_exists,
        }
    }

    fn mark_preexisting(&self, key: &str) {
        self.preexisting
            .lock()
            .expect("lock preexisting")
            .insert(key.to_string());
    }

    fn recorded_puts(&self) -> Vec<String> {
        self.put_keys.lock().expect("lock puts").clone()
    }

    fn recorded_exists(&self) -> Vec<String> {
        self.exists_keys.lock().expect("lock exists").clone()
    }
}

impl SyncTarget for CountingDedupTarget {
    async fn list(&self, path: &str) -> Result<Vec<String>, String> {
        let guard = self.objects.lock().expect("lock objects");
        Ok(guard
            .keys()
            .filter(|k| path.is_empty() || k.starts_with(path))
            .cloned()
            .collect())
    }

    async fn get(&self, path: &str) -> Result<Vec<u8>, String> {
        let guard = self.objects.lock().expect("lock objects");
        guard
            .get(path)
            .cloned()
            .ok_or_else(|| format!("[test] missing key: {path}"))
    }

    async fn put(&self, path: &str, bytes: &[u8]) -> Result<(), String> {
        self.put_keys
            .lock()
            .expect("lock puts")
            .push(path.to_string());
        self.objects
            .lock()
            .expect("lock objects")
            .insert(path.to_string(), bytes.to_vec());
        Ok(())
    }

    async fn exists(&self, path: &str) -> Result<bool, String> {
        self.exists_keys
            .lock()
            .expect("lock exists")
            .push(path.to_string());
        if self.fail_exists {
            return Err("[test] HEAD failed transiently".to_string());
        }
        let in_pre = self
            .preexisting
            .lock()
            .expect("lock preexisting")
            .contains(path);
        let in_obj = self
            .objects
            .lock()
            .expect("lock objects")
            .contains_key(path);
        Ok(in_pre || in_obj)
    }
}

fn github_test_cfg() -> GitHubConfig {
    GitHubConfig {
        owner: "niko".to_string(),
        repo: "novel-sync".to_string(),
        branch: "main".to_string(),
        path_prefix: "backups".to_string(),
    }
}

fn seed_legacy_remote_snapshot(
    project_root: &Path,
    snapshot_id: &str,
    block_bytes: &[u8],
) -> (PathBuf, String) {
    let staging = TempTestDir::new("legacy-seed-src");
    staging.write("artifact.zip", block_bytes);
    let manifest = archive::build_manifest(&staging.root).expect("build valid archive manifest");
    let hash = manifest.blocks[0].hash.clone();
    let snap_dir = project_root.join(".novel/snapshots").join(snapshot_id);
    archive::pack_blocks(&staging.root, &manifest, &snap_dir)
        .expect("pack legacy snapshot blocks and manifest");
    (snap_dir, hash)
}

// ── SRE-06：指数退避重试与远端块去重单测 ────────────────────────────────────

#[test]
fn retry_async_succeeds_after_transient_failures() {
    test_runtime().block_on(async {
        let seen = Arc::new(Mutex::new(Vec::<usize>::new()));
        let seen_ref = Arc::clone(&seen);
        let outcome = retry_async_with_backoff(3, 0, move |attempt| {
            let seen_inner = Arc::clone(&seen_ref);
            async move {
                seen_inner.lock().expect("lock seen").push(attempt);
                if attempt < 3 {
                    RetryStep::Retry(format!("transient failure #{attempt}"))
                } else {
                    RetryStep::Done("recovered")
                }
            }
        })
        .await;
        assert_eq!(outcome, Ok("recovered"));
        assert_eq!(*seen.lock().expect("lock seen"), vec![1, 2, 3]);
    });
}

#[test]
fn retry_async_fails_fast_on_non_retryable_status() {
    assert!(is_retryable_http_status(429));
    assert!(is_retryable_http_status(500));
    assert!(is_retryable_http_status(502));
    assert!(is_retryable_http_status(503));
    assert!(is_retryable_http_status(504));
    for non_retryable in [200, 204, 302, 400, 401, 403, 404, 409, 422] {
        assert!(
            !is_retryable_http_status(non_retryable),
            "status {non_retryable} must fail fast"
        );
    }

    test_runtime().block_on(async {
        let attempts = Arc::new(AtomicUsize::new(0));
        let attempts_ref = Arc::clone(&attempts);
        let outcome: Result<(), String> = retry_async_with_backoff(3, 0, move |_| {
            let counter = Arc::clone(&attempts_ref);
            async move {
                counter.fetch_add(1, Ordering::SeqCst);
                RetryStep::FailFast("HTTP 401 Unauthorized".to_string())
            }
        })
        .await;
        assert_eq!(outcome, Err("HTTP 401 Unauthorized".to_string()));
        assert_eq!(attempts.load(Ordering::SeqCst), 1);
    });
}

#[test]
fn retry_async_exhausts_max_attempts_and_computes_exponential_backoff() {
    assert_eq!(retry_backoff_delay(0, 0), Duration::ZERO);
    assert_eq!(retry_backoff_delay(0, 2), Duration::ZERO);
    assert_eq!(retry_backoff_delay(200, 0), Duration::from_millis(200));
    assert_eq!(retry_backoff_delay(200, 1), Duration::from_millis(400));
    assert_eq!(retry_backoff_delay(200, 2), Duration::from_millis(800));
    assert_eq!(
        retry_backoff_delay(u64::MAX, 5),
        Duration::from_millis(u64::MAX)
    );

    test_runtime().block_on(async {
        let attempts = Arc::new(AtomicUsize::new(0));
        let attempts_ref = Arc::clone(&attempts);
        let outcome: Result<(), String> = retry_async_with_backoff(3, 0, move |attempt| {
            let counter = Arc::clone(&attempts_ref);
            async move {
                counter.fetch_add(1, Ordering::SeqCst);
                RetryStep::Retry(format!("503 attempt={attempt}"))
            }
        })
        .await;
        assert_eq!(outcome, Err("503 attempt=3".to_string()));
        assert_eq!(attempts.load(Ordering::SeqCst), 3);
    });
}

#[test]
fn webdav_retries_transient_503_and_429_and_fails_fast_on_401_and_404() {
    test_runtime().block_on(async {
        // 1) PUT: 503 -> 429 -> 201 恢复成功
        let (ep_put, hits_put, h_put) = spawn_scripted_http(vec![
            (503, vec![], b"unavailable".to_vec()),
            (429, vec![], b"rate-limited".to_vec()),
            (201, vec![], Vec::new()),
        ])
        .await;
        let t_put = WebDavTarget::new(&ep_put, "sync", "nb:webdav:t")
            .allow_loopback_for_test()
            .with_test_auth("Basic dXNlcjpwYXNz")
            .with_retry_policy(RetryPolicy::new(3, 0));
        t_put
            .put("book/rev-1/blocks/abcd", b"payload")
            .await
            .expect("PUT should recover on 3rd attempt");
        assert_eq!(hits_put.load(Ordering::SeqCst), 3);
        let _ = h_put.await;

        // 2) GET: 502 -> 200 恢复成功
        let (ep_get, hits_get, h_get) = spawn_scripted_http(vec![
            (502, vec![], b"bad gateway".to_vec()),
            (200, vec![], b"block-body-ok".to_vec()),
        ])
        .await;
        let t_get = WebDavTarget::new(&ep_get, "", "nb:webdav:t")
            .allow_loopback_for_test()
            .with_test_auth("Basic dXNlcjpwYXNz")
            .with_retry_policy(RetryPolicy::new(3, 0));
        let bytes = t_get
            .get("book/rev-1/blocks/abcd")
            .await
            .expect("GET should recover on 2nd attempt");
        assert_eq!(bytes, b"block-body-ok");
        assert_eq!(hits_get.load(Ordering::SeqCst), 2);
        let _ = h_get.await;

        // 3) GET 401 立即 fail-fast（仅 1 次请求，不消耗后续响应）
        let (ep_401, hits_401, h_401) = spawn_scripted_http(vec![
            (401, vec![], b"unauthorized".to_vec()),
            (200, vec![], b"must-never-reach".to_vec()),
        ])
        .await;
        let t_401 = WebDavTarget::new(&ep_401, "", "nb:webdav:t")
            .allow_loopback_for_test()
            .with_test_auth("Basic dXNlcjpwYXNz")
            .with_retry_policy(RetryPolicy::new(3, 0));
        let err_401 = t_401
            .get("book/rev-1/blocks/abcd")
            .await
            .expect_err("401 must fail fast");
        assert!(err_401.contains("401"), "{err_401}");
        assert_eq!(hits_401.load(Ordering::SeqCst), 1);
        h_401.abort();

        // 4) HEAD exists: 503 -> 200 返回 true；404/405 返回 false；401 fail-fast
        let (ep_head, hits_head, h_head) = spawn_scripted_http(vec![
            (503, vec![], Vec::new()),
            (200, vec![], Vec::new()),
            (404, vec![], Vec::new()),
            (405, vec![], Vec::new()),
            (401, vec![], Vec::new()),
        ])
        .await;
        let t_head = WebDavTarget::new(&ep_head, "sync", "nb:webdav:t")
            .allow_loopback_for_test()
            .with_test_auth("Basic dXNlcjpwYXNz")
            .with_retry_policy(RetryPolicy::new(3, 0));
        assert!(t_head
            .exists("book/rev-1/blocks/abcd")
            .await
            .expect("HEAD 503->200"));
        assert!(!t_head
            .exists("book/rev-1/blocks/missing")
            .await
            .expect("HEAD 404"));
        assert!(!t_head
            .exists("book/rev-1/blocks/nohead")
            .await
            .expect("HEAD 405"));
        let head_err = t_head
            .exists("book/rev-1/blocks/auth")
            .await
            .expect_err("HEAD 401 must fail fast");
        assert!(head_err.contains("401"), "{head_err}");
        assert_eq!(hits_head.load(Ordering::SeqCst), 5);
        let _ = h_head.await;
    });
}

#[test]
fn github_retries_transient_429_and_503_fails_fast_on_401_and_checks_exists() {
    test_runtime().block_on(async {
        let encoded_payload = base64_encode(b"github-recovered-bytes");
        let ok_body = serde_json::json!({
            "content": encoded_payload,
            "sha": "sha-ok"
        })
        .to_string()
        .into_bytes();

        // 1) GET: 429 -> 503 -> 200 自动退避重试成功
        let (ep_get, hits_get, h_get) = spawn_scripted_http(vec![
            (
                429,
                vec![("Content-Type", "application/json")],
                br#"{"message":"rate limit"}"#.to_vec(),
            ),
            (
                503,
                vec![("Content-Type", "application/json")],
                br#"{"message":"unavailable"}"#.to_vec(),
            ),
            (200, vec![("Content-Type", "application/json")], ok_body),
        ])
        .await;
        let t_get = GitHubTarget::new(&github_test_cfg(), "nb:github:acct")
            .expect("github target")
            .with_test_endpoint(ep_get, "ghp_test_tok")
            .with_retry_policy(RetryPolicy::new(3, 0));
        let got = t_get
            .get("book/rev-1/blocks/a")
            .await
            .expect("github get should recover");
        assert_eq!(got, b"github-recovered-bytes");
        assert_eq!(hits_get.load(Ordering::SeqCst), 3);
        let _ = h_get.await;

        // 2) GET 401 立即 fail-fast（仅 1 次请求）
        let (ep_401, hits_401, h_401) = spawn_scripted_http(vec![
            (
                401,
                vec![("Content-Type", "application/json")],
                br#"{"message":"bad credentials"}"#.to_vec(),
            ),
            (
                200,
                vec![("Content-Type", "application/json")],
                br#"{"content":"aGk=","sha":"s"}"#.to_vec(),
            ),
        ])
        .await;
        let t_401 = GitHubTarget::new(&github_test_cfg(), "nb:github:acct")
            .expect("github target")
            .with_test_endpoint(ep_401, "ghp_bad")
            .with_retry_policy(RetryPolicy::new(3, 0));
        let err = t_401
            .get("book/rev-1/blocks/a")
            .await
            .expect_err("401 must fail fast");
        assert!(err.contains("status=401"), "{err}");
        assert_eq!(hits_401.load(Ordering::SeqCst), 1);
        h_401.abort();

        // 3) exists(): 200 -> true, 404 -> false, 403 -> fail-fast
        let (ep_ex, hits_ex, h_ex) = spawn_scripted_http(vec![
            (
                200,
                vec![("Content-Type", "application/json")],
                br#"{"sha":"existing-blob-sha"}"#.to_vec(),
            ),
            (
                404,
                vec![("Content-Type", "application/json")],
                br#"{"message":"Not Found"}"#.to_vec(),
            ),
            (
                403,
                vec![("Content-Type", "application/json")],
                br#"{"message":"Forbidden"}"#.to_vec(),
            ),
        ])
        .await;
        let t_ex = GitHubTarget::new(&github_test_cfg(), "nb:github:acct")
            .expect("github target")
            .with_test_endpoint(ep_ex, "ghp_test_tok")
            .with_retry_policy(RetryPolicy::new(3, 0));
        assert!(t_ex
            .exists("book/rev-1/blocks/hit")
            .await
            .expect("exists 200"));
        assert!(!t_ex
            .exists("book/rev-1/blocks/miss")
            .await
            .expect("exists 404"));
        let err_403 = t_ex
            .exists("book/rev-1/blocks/denied")
            .await
            .expect_err("exists 403 must fail fast");
        assert!(err_403.contains("status=403"), "{err_403}");
        assert_eq!(hits_ex.load(Ordering::SeqCst), 3);
        let _ = h_ex.await;
    });
}

#[test]
fn push_impl_skips_upload_when_remote_block_already_exists_and_falls_back_on_exists_err() {
    test_runtime().block_on(async {
        let project = TempTestDir::new("dedup-hit");
        let payload = b"dedup-backup-artifact-bytes-v1";
        let artifact = project.write("backups/auto/story-backup.zip", payload);
        let block_sha = archive::block_hash(payload);
        let expected_block_key = format!("story-backup/rev-1/{REMOTE_BLOCKS_DIR}/{block_sha}");

        let target = CountingDedupTarget::new(false);
        target.mark_preexisting(&expected_block_key);

        let pushed = push_impl(&target, &project.root, &artifact, "dev-a", "20261225010000")
            .await
            .expect("push with preexisting remote block");
        assert!(!pushed.unchanged);
        assert_eq!(pushed.revision, 1);
        assert_eq!(
            pushed.total_bytes, 0,
            "deduplicated block should skip upload bytes"
        );
        assert_eq!(target.recorded_exists(), vec![expected_block_key.clone()]);
        let puts = target.recorded_puts();
        assert_eq!(
            puts,
            vec![format!("story-backup/rev-1/{REMOTE_MANIFEST_FILE}")],
            "only manifest.json should be uploaded when block already exists"
        );

        // exists() 返回错误时降级继续上传块，不误中断推送
        let project_fb = TempTestDir::new("dedup-fallback");
        let artifact_fb = project_fb.write("backups/auto/story-backup.zip", payload);
        let target_fb = CountingDedupTarget::new(true);
        let pushed_fb = push_impl(
            &target_fb,
            &project_fb.root,
            &artifact_fb,
            "dev-a",
            "20261225010100",
        )
        .await
        .expect("push should fall back to upload when exists() errs");
        assert_eq!(pushed_fb.total_bytes, payload.len() as u64);
        assert_eq!(target_fb.recorded_puts().len(), 2);
    });
}

// ── BUG-02：ZIP 安全提取防线与拉回/时间机器双层闭环单测 ─────────────────────

#[test]
fn zip_extract_rejects_zip_slip_traversal_and_illegal_paths() {
    for bad in [
        "",
        "/",
        "/etc/passwd",
        "../evil.json",
        ".novel/../../escape.json",
        ".novel/./status.json",
        "projects\\p1\\.novel\\status.json",
        "C:.novel/status.json",
        ".novel/status.json:stream",
        ".novel//status.json",
        ".novel/status\0.json",
        ".novel/status\n.json",
    ] {
        assert!(
            validate_zip_entry_name(bad).is_err(),
            "unsafe zip entry name must be rejected: {bad:?}"
        );
    }

    let tmp = TempTestDir::new("zip-slip");
    for (idx, bad_entry) in [
        "../evil.json",
        ".novel/../../escape.json",
        "projects/p1/../../escape.json",
    ]
    .iter()
    .enumerate()
    {
        let zip_path = tmp.root.join(format!("malicious-{idx}.zip"));
        write_zip_entries(
            &zip_path,
            &[
                (".novel/status.json", br#"{"chapter":1}"#),
                (bad_entry, br#"{"evil":true}"#),
            ],
        );
        let err =
            extract_whitelisted_state_files_from_zip_file(&zip_path, ZipExtractLimits::default())
                .expect_err("malicious zip entry must be rejected fail-closed");
        assert!(err.contains("security:"), "{err}");
    }
}

#[test]
fn zip_extract_enforces_entry_count_single_file_total_size_and_json_limits() {
    let tmp = TempTestDir::new("zip-limits");

    // 1) 条目数上限拦截
    let many_zip = tmp.root.join("many.zip");
    write_zip_entries(
        &many_zip,
        &[
            (".novel/status.json", br#"{"c":1}"#),
            ("QM/a.md", b"a"),
            ("QM/b.md", b"b"),
        ],
    );
    let err_entries = extract_whitelisted_state_files_from_zip_file(
        &many_zip,
        ZipExtractLimits {
            max_entries: 2,
            ..ZipExtractLimits::default()
        },
    )
    .expect_err("entry count over limit must fail");
    assert!(err_entries.contains("entry count"), "{err_entries}");

    // 2) 单文件大小上限拦截
    let big_single_zip = tmp.root.join("big-single.zip");
    let big_json = format!(r#"{{"note":"{}"}}"#, "x".repeat(80));
    write_zip_entries(
        &big_single_zip,
        &[(".novel/status.json", big_json.as_bytes())],
    );
    let err_single = extract_whitelisted_state_files_from_zip_file(
        &big_single_zip,
        ZipExtractLimits {
            max_file_bytes: 32,
            ..ZipExtractLimits::default()
        },
    )
    .expect_err("oversized single state file must fail");
    assert!(err_single.contains("single-file limit"), "{err_single}");

    // 3) 累计总量上限拦截
    let big_total_zip = tmp.root.join("big-total.zip");
    let payload_a = format!(r#"{{"a":"{}"}}"#, "a".repeat(30));
    let payload_b = format!(r#"{{"b":"{}"}}"#, "b".repeat(30));
    write_zip_entries(
        &big_total_zip,
        &[
            (".novel/status.json", payload_a.as_bytes()),
            (".novel/projection-status.json", payload_b.as_bytes()),
        ],
    );
    let err_total = extract_whitelisted_state_files_from_zip_file(
        &big_total_zip,
        ZipExtractLimits {
            max_entries: 16,
            max_file_bytes: 64,
            max_total_bytes: 60,
        },
    )
    .expect_err("oversized total extracted bytes must fail");
    assert!(err_total.contains("total"), "{err_total}");

    // 4) 损坏 JSON 拦截
    let corrupt_json_zip = tmp.root.join("corrupt-json.zip");
    write_zip_entries(
        &corrupt_json_zip,
        &[(".novel/status.json", b"{broken json")],
    );
    let err_json = extract_whitelisted_state_files_from_zip_file(
        &corrupt_json_zip,
        ZipExtractLimits::default(),
    )
    .expect_err("corrupt json must fail");
    assert!(err_json.contains("invalid JSON"), "{err_json}");

    // 5) 非 ZIP 原始二进制与伪魔数块静默跳过（不破坏既有非 ZIP 测试）
    for (name, bytes) in [
        ("raw.bin", b"artifact-bytes-v1".as_slice()),
        (
            "fake-pk.bin",
            b"PK\x03\x04w30-sync-artifact-payload".as_slice(),
        ),
    ] {
        let p = tmp.write(name, bytes);
        let extracted =
            extract_whitelisted_state_files_from_zip_file(&p, ZipExtractLimits::default())
                .expect("non-zip block must skip cleanly");
        assert!(extracted.is_empty());
    }
}

#[test]
fn zip_extract_supports_all_qmai_backup_layouts_and_whitelisted_states() {
    let tmp = TempTestDir::new("zip-layouts");

    // 1) 直接 .novel/ 布局，严格过滤非白名单文件
    let direct_zip = tmp.root.join("direct.zip");
    write_zip_entries(
        &direct_zip,
        &[
            (".novel/status.json", br#"{"chapter":5}"#),
            (".novel/projection-status.json", br#"{"rev":5}"#),
            (".novel/character-states.json", br#"{"hero":"lin"}"#),
            (".novel/foreshadowing-tracker.json", br#"{"open":3}"#),
            (".novel/unlisted-secret.json", br#"{"secret":"skip"}"#),
            ("QM/ch-01.md", b"# chapter 1"),
        ],
    );
    let direct =
        extract_whitelisted_state_files_from_zip_file(&direct_zip, ZipExtractLimits::default())
            .expect("direct layout");
    assert_eq!(direct.len(), 4);
    assert!(direct.contains_key("status.json"));
    assert!(direct.contains_key("projection-status.json"));
    assert!(direct.contains_key("character-states.json"));
    assert!(direct.contains_key("foreshadowing-tracker.json"));
    assert!(!direct.contains_key("unlisted-secret.json"));

    // 2) commands/backup.rs 多项目布局：确定性选择单桶，绝不跨项目混拼
    let backup_zip = tmp.root.join("full-backup.zip");
    write_zip_entries(
        &backup_zip,
        &[
            ("manifest.json", br#"{"backup_version":1}"#),
            ("projects/proj-a/.novel/entities.json", br#"{"p":"a"}"#),
            ("projects/proj-b/.novel/status.json", br#"{"p":"b"}"#),
            ("projects/proj-b/.novel/timeline.json", br#"{"t":2}"#),
        ],
    );
    let picked =
        extract_whitelisted_state_files_from_zip_file(&backup_zip, ZipExtractLimits::default())
            .expect("backup.rs layout");
    assert_eq!(picked.len(), 2);
    assert_eq!(picked.get("status.json").expect("status"), br#"{"p":"b"}"#);
    assert_eq!(
        picked.get("timeline.json").expect("timeline"),
        br#"{"t":2}"#
    );
    assert!(!picked.contains_key("entities.json"));

    // 3) canon/export.rs 单项目导出布局：status/status.json
    let canon_zip = tmp.root.join("canon-export.zip");
    write_zip_entries(
        &canon_zip,
        &[
            ("manifest.json", br#"{"kind":"niko-buddy-project-backup"}"#),
            ("status/status.json", br#"{"chapter":12}"#),
            ("wiki/ch-12.md", b"text"),
        ],
    );
    let canon =
        extract_whitelisted_state_files_from_zip_file(&canon_zip, ZipExtractLimits::default())
            .expect("canon export layout");
    assert_eq!(canon.len(), 1);
    assert_eq!(
        canon.get("status.json").expect("canon status"),
        br#"{"chapter":12}"#
    );
}

#[test]
fn bug02_pull_projects_backup_zip_and_timemachine_restores_preserving_inv3() {
    let _serial = crate::agent_gate::gate_test_serial();
    test_runtime().block_on(async {
        let sender = TempTestDir::new("bug02-sender");
        let receiver = TempTestDir::new("bug02-receiver");

        // 接收端当前工作区真源（较新修改，拉回期间严禁被覆写——INV-3）
        receiver.write(".novel/status.json", br#"{"chapter":9,"title":"live"}"#);
        receiver.write(".novel/projection-status.json", br#"{"rev":9}"#);
        receiver.write(".novel/character-states.json", br#"{"hero":"live-state"}"#);

        // 发送端打包真实备份 ZIP（含状态真源、投影账本、世界状态与非状态章节文件）
        let backup_zip = sender.root.join("backups/auto/novel-cloud.zip");
        write_zip_entries(
            &backup_zip,
            &[
                (".novel/status.json", br#"{"chapter":3,"title":"cloud-v1"}"#),
                (".novel/projection-status.json", br#"{"rev":3}"#),
                (".novel/character-states.json", br#"{"hero":"cloud-state"}"#),
                (".novel/foreshadowing-tracker.json", br#"{"open":4}"#),
                ("QM/ch-03.md", b"# should not be projected"),
            ],
        );

        let target = CountingDedupTarget::new(false);
        let pushed = push_impl(
            &target,
            &sender.root,
            &backup_zip,
            "dev-sender",
            "20261225020000",
        )
        .await
        .expect("push backup zip");
        assert_eq!(pushed.revision, 1);

        let pulled = pull_impl(
            &target,
            &receiver.root,
            &pushed.manifest_id,
            "dev-receiver",
            "20261225020100",
        )
        .await
        .expect("pull backup zip");
        assert_eq!(pulled.decision, "apply");
        let snap_dir = PathBuf::from(pulled.snapshot_dir.expect("snapshot dir"));
        let snap_id = snap_dir
            .file_name()
            .expect("snapshot dir name")
            .to_string_lossy()
            .to_string();

        // INV-3：拉回本身绝不修改工作区真源
        assert_eq!(
            fs::read(receiver.root.join(".novel/status.json")).expect("live status"),
            br#"{"chapter":9,"title":"live"}"#
        );
        // 保留原始 manifest.json 与 blocks/<sha> 证据，同时投影白名单状态文件到快照根目录
        assert!(snap_dir.join(REMOTE_MANIFEST_FILE).is_file());
        assert!(snap_dir.join(REMOTE_BLOCKS_DIR).is_dir());
        assert!(snap_dir.join("status.json").is_file());
        assert!(snap_dir.join("projection-status.json").is_file());
        assert!(snap_dir.join("character-states.json").is_file());
        assert!(snap_dir.join("foreshadowing-tracker.json").is_file());
        assert!(!snap_dir.join("ch-03.md").exists());

        // TimeMachine 可直接列举、预览并原子恢复该 remote-* 快照
        let chain = snapshot_list_chain(&receiver.root, 0, 20);
        assert!(
            chain.points.iter().any(|p| p.id == snap_id),
            "TimeMachine must discover projected remote snapshot"
        );
        let diff = snapshot_preview_point(&receiver.root, &snap_id);
        assert!(!diff.status_diff.is_empty());
        assert!(!diff.projection_status_diff.is_empty());
        assert!(!diff.world_state_diffs.is_empty());
        let token = diff.confirm_token.expect("valid confirm token");

        let outcome = snapshot_restore_atomic(&receiver.root, &snap_id, &token)
            .expect("TimeMachine restore projected remote snapshot");
        assert!(!outcome.rolled_back);
        assert_eq!(
            fs::read(receiver.root.join(".novel/status.json")).expect("restored status"),
            br#"{"chapter":3,"title":"cloud-v1"}"#
        );
        assert_eq!(
            fs::read(receiver.root.join(".novel/projection-status.json"))
                .expect("restored projection"),
            br#"{"rev":3}"#
        );
        assert_eq!(
            fs::read(receiver.root.join(".novel/character-states.json"))
                .expect("restored characters"),
            br#"{"hero":"cloud-state"}"#
        );
        assert_eq!(
            fs::read(receiver.root.join(".novel/foreshadowing-tracker.json"))
                .expect("restored foreshadowing"),
            br#"{"open":4}"#
        );
    });
}

#[test]
fn bug02_pull_rejects_malicious_zip_slip_archive_before_creating_snapshot() {
    test_runtime().block_on(async {
        let sender = TempTestDir::new("bug02-evil-sender");
        let receiver = TempTestDir::new("bug02-evil-receiver");
        let evil_zip = sender.root.join("backups/auto/evil-cloud.zip");
        write_zip_entries(
            &evil_zip,
            &[
                (".novel/status.json", br#"{"chapter":1}"#),
                ("../../escape.json", br#"{"pwned":true}"#),
            ],
        );

        let target = CountingDedupTarget::new(false);
        let pushed = push_impl(
            &target,
            &sender.root,
            &evil_zip,
            "dev-evil",
            "20261225021000",
        )
        .await
        .expect("push evil zip");

        let err = pull_impl(
            &target,
            &receiver.root,
            &pushed.manifest_id,
            "dev-receiver",
            "20261225021100",
        )
        .await
        .expect_err("pull must reject Zip Slip backup archive");
        assert!(err.contains("security:"), "{err}");
        assert!(
            !receiver
                .root
                .join(".novel/snapshots/remote-evil-cloud-rev-1")
                .exists(),
            "rejected archive must not leave polluted snapshot directory"
        );
    });
}

#[test]
fn bug02_timemachine_restores_legacy_remote_snapshot_without_projected_root_files() {
    let _serial = crate::agent_gate::gate_test_serial();
    let project = TempTestDir::new("bug02-legacy");
    project.write(".novel/status.json", br#"{"chapter":20,"state":"current"}"#);
    project.write(".novel/projection-status.json", br#"{"rev":20}"#);
    project.write(".novel/character-states.json", br#"{"hero":"now"}"#);

    // 构造历史已拉回、仅含 manifest.json + blocks/<sha>（无根目录 status.json）的旧 remote-* 目录
    let zip_tmp = project.root.join("tmp-legacy-backup.zip");
    write_zip_entries(
        &zip_tmp,
        &[
            ("manifest.json", br#"{"backup_version":1}"#),
            (
                "projects/book-1/.novel/status.json",
                br#"{"chapter":7,"state":"legacy-cloud"}"#,
            ),
            (
                "projects/book-1/.novel/projection-status.json",
                br#"{"rev":7}"#,
            ),
            (
                "projects/book-1/.novel/character-states.json",
                br#"{"hero":"legacy-hero"}"#,
            ),
        ],
    );
    let zip_bytes = fs::read(&zip_tmp).expect("read legacy zip");
    let _ = fs::remove_file(&zip_tmp);

    let (snap_dir, _hash) =
        seed_legacy_remote_snapshot(&project.root, "remote-legacy-book-rev-4", &zip_bytes);
    assert!(!snap_dir.join("status.json").exists());
    assert!(snap_dir.join(REMOTE_MANIFEST_FILE).is_file());

    // 1) 预览透明解包兜底，不修改磁盘上的旧快照目录
    let diff = snapshot_preview_point(&project.root, "remote-legacy-book-rev-4");
    assert!(
        diff.status_diff.iter().any(|d| d.path == "chapter"),
        "preview must diff status.json from legacy remote zip: {:?}",
        diff.status_diff
    );
    assert!(
        diff.projection_status_diff.iter().any(|d| d.path == "rev"),
        "preview must diff projection-status.json from legacy remote zip"
    );
    assert_eq!(diff.world_state_diffs.len(), 1);
    assert!(!snap_dir.join("status.json").exists());
    let token = diff.confirm_token.expect("legacy remote confirm token");

    // 2) 原子恢复消除 `contains no restorable state file` 报错并精确还原全部受控状态文件
    let outcome = snapshot_restore_atomic(&project.root, "remote-legacy-book-rev-4", &token)
        .expect("legacy remote snapshot must restore cleanly");
    assert!(!outcome.rolled_back);
    assert_eq!(
        fs::read(project.root.join(".novel/status.json")).expect("restored status"),
        br#"{"chapter":7,"state":"legacy-cloud"}"#
    );
    assert_eq!(
        fs::read(project.root.join(".novel/projection-status.json")).expect("restored projection"),
        br#"{"rev":7}"#
    );
    assert_eq!(
        fs::read(project.root.join(".novel/character-states.json")).expect("restored characters"),
        br#"{"hero":"legacy-hero"}"#
    );
}

#[test]
fn bug02_timemachine_rejects_tampered_zip_slip_and_non_zip_legacy_remote_snapshots() {
    let _serial = crate::agent_gate::gate_test_serial();
    let project = TempTestDir::new("bug02-legacy-neg");
    project.write(".novel/status.json", br#"{"chapter":10}"#);

    // 1) 块内容被篡改（与 manifest.json 哈希不符）→ 预览拒绝签发 token 且恢复报错
    let good_zip = project.root.join("good.zip");
    write_zip_entries(&good_zip, &[(".novel/status.json", br#"{"chapter":2}"#)]);
    let good_bytes = fs::read(&good_zip).expect("read good zip");
    let (tampered_dir, good_hash) =
        seed_legacy_remote_snapshot(&project.root, "remote-tampered-rev-1", &good_bytes);
    fs::write(
        tampered_dir.join(REMOTE_BLOCKS_DIR).join(&good_hash),
        b"tampered",
    )
    .expect("tamper block");
    let tampered_preview = snapshot_preview_point(&project.root, "remote-tampered-rev-1");
    assert!(tampered_preview.confirm_token.is_none());

    // 2) 旧 remote-* 块内含 Zip Slip → 预览拒绝签发 token
    let slip_zip = project.root.join("slip.zip");
    write_zip_entries(
        &slip_zip,
        &[
            (".novel/status.json", br#"{"chapter":2}"#),
            ("../outside.json", br#"{"bad":true}"#),
        ],
    );
    let slip_bytes = fs::read(&slip_zip).expect("read slip zip");
    seed_legacy_remote_snapshot(&project.root, "remote-slip-rev-2", &slip_bytes);
    let slip_preview = snapshot_preview_point(&project.root, "remote-slip-rev-2");
    assert!(slip_preview.confirm_token.is_none());

    // 3) 旧 remote-* 块为非 ZIP 纯二进制 → 仍维持 `contains no restorable state file` 语义
    seed_legacy_remote_snapshot(&project.root, "remote-nonzip-rev-3", b"plain-binary-blob");
    let nonzip_preview = snapshot_preview_point(&project.root, "remote-nonzip-rev-3");
    let nonzip_token = nonzip_preview
        .confirm_token
        .expect("empty non-zip snapshot still issues preview token like empty dir");
    let nonzip_err = snapshot_restore_atomic(&project.root, "remote-nonzip-rev-3", &nonzip_token)
        .expect_err("non-zip remote snapshot has no restorable state");
    assert!(
        nonzip_err.contains("contains no restorable state file"),
        "{nonzip_err}"
    );
}

#[test]
fn retry_policy_reqwest_errors_blocks_snapshot_edges_inspect_and_copy_dir() {
    let default_policy = RetryPolicy::default();
    assert_eq!(default_policy.max_attempts, DEFAULT_RETRY_MAX_ATTEMPTS);
    assert_eq!(default_policy.base_delay_ms, DEFAULT_RETRY_BASE_DELAY_MS);

    test_runtime().block_on(async {
        // Non-zero backoff exercises the real tokio::time::sleep(delay) path.
        let attempts = Arc::new(AtomicUsize::new(0));
        let a_ref = Arc::clone(&attempts);
        let res = retry_async_with_backoff(2, 1, move |n| {
            let c = Arc::clone(&a_ref);
            async move {
                c.fetch_add(1, Ordering::SeqCst);
                if n == 1 {
                    RetryStep::Retry("retry-once")
                } else {
                    RetryStep::Done("ok-after-sleep")
                }
            }
        })
        .await;
        assert_eq!(res, Ok("ok-after-sleep"));
        assert_eq!(attempts.load(Ordering::SeqCst), 2);

        // is_retryable_reqwest_error: builder error -> false; connection refused -> true.
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let builder_err = client.get("http://[::1").send().await.unwrap_err();
        assert!(!is_retryable_reqwest_error(&builder_err));

        let free_port = {
            let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
            l.local_addr().unwrap().port()
        };
        let connect_err = client
            .get(format!("http://127.0.0.1:{free_port}/unreachable"))
            .timeout(Duration::from_millis(500))
            .send()
            .await
            .unwrap_err();
        assert!(is_retryable_reqwest_error(&connect_err));
    });

    let tmp = TempTestDir::new("retry-edge-guards");

    // 1) ZIP edge cases: directory entry, duplicate state file, invalid UTF-8, multi-bucket without status.json.
    let dir_and_multi = tmp.root.join("multi-no-status.zip");
    {
        let file = fs::File::create(&dir_and_multi).unwrap();
        let mut zip = ZipWriter::new(file);
        let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
        zip.add_directory("projects/", opts).unwrap();
        zip.start_file("projects/a/.novel/timeline.json", opts)
            .unwrap();
        zip.write_all(br#"{"a":1}"#).unwrap();
        zip.start_file("projects/b/.novel/entities.json", opts)
            .unwrap();
        zip.write_all(br#"{"b":2}"#).unwrap();
        zip.finish().unwrap();
    }
    let multi_res =
        extract_whitelisted_state_files_from_zip_file(&dir_and_multi, ZipExtractLimits::default())
            .expect("multi-bucket fallback picks deterministic first bucket");
    assert_eq!(multi_res.get("timeline.json").unwrap(), br#"{"a":1}"#);
    assert!(!multi_res.contains_key("entities.json"));

    let bad_utf8_zip = tmp.root.join("bad-utf8.zip");
    write_zip_entries(
        &bad_utf8_zip,
        &[(".novel/status.json", &[0xff, 0xfe, 0xfd])],
    );
    assert!(extract_whitelisted_state_files_from_zip_file(
        &bad_utf8_zip,
        ZipExtractLimits::default()
    )
    .unwrap_err()
    .contains("not valid UTF-8"));

    // 2) extract_whitelisted_state_files_from_blocks edge errors and multi-block dedup/conflict.
    let z1_path = tmp.root.join("b1.zip");
    let z2_path = tmp.root.join("b2.zip");
    write_zip_entries(&z1_path, &[(".novel/status.json", br#"{"v":1}"#)]);
    write_zip_entries(&z2_path, &[(".novel/status.json", br#"{"v":2}"#)]);
    let z1_bytes = fs::read(&z1_path).unwrap();
    let z2_bytes = fs::read(&z2_path).unwrap();
    let h1 = archive::block_hash(&z1_bytes);
    let h2 = archive::block_hash(&z2_bytes);

    let empty_root = tmp.root.join("blocks-missing");
    fs::create_dir_all(&empty_root).unwrap();
    let dummy_manifest = archive::ArchiveManifest {
        schema_version: archive::ARCHIVE_SCHEMA_VERSION,
        id: h1.clone(),
        version: "2.51.0".into(),
        created_at: "2026-12-25T00:00:00Z".into(),
        blocks: vec![archive::BlockRef {
            hash: h1.clone(),
            size: z1_bytes.len() as u64,
        }],
        content_digest: h1.clone(),
    };
    assert!(extract_whitelisted_state_files_from_blocks(
        &empty_root,
        &dummy_manifest,
        false,
        ZipExtractLimits::default(),
    )
    .unwrap()
    .is_empty());

    let file_as_blocks = tmp.root.join("blocks-is-file");
    fs::create_dir_all(&file_as_blocks).unwrap();
    fs::write(file_as_blocks.join(REMOTE_BLOCKS_DIR), b"not-a-dir").unwrap();
    assert!(extract_whitelisted_state_files_from_blocks(
        &file_as_blocks,
        &dummy_manifest,
        false,
        ZipExtractLimits::default(),
    )
    .unwrap_err()
    .contains("not a regular directory"));

    let missing_blk_root = tmp.root.join("blocks-missing-entry");
    fs::create_dir_all(missing_blk_root.join(REMOTE_BLOCKS_DIR)).unwrap();
    assert!(extract_whitelisted_state_files_from_blocks(
        &missing_blk_root,
        &dummy_manifest,
        false,
        ZipExtractLimits::default(),
    )
    .unwrap_err()
    .contains("missing block"));

    let dir_blk_root = tmp.root.join("blocks-dir-entry");
    fs::create_dir_all(dir_blk_root.join(REMOTE_BLOCKS_DIR).join(&h1)).unwrap();
    assert!(extract_whitelisted_state_files_from_blocks(
        &dir_blk_root,
        &dummy_manifest,
        false,
        ZipExtractLimits::default(),
    )
    .unwrap_err()
    .contains("not a regular file"));

    let two_blk_root = tmp.root.join("blocks-two");
    fs::create_dir_all(two_blk_root.join(REMOTE_BLOCKS_DIR)).unwrap();
    fs::write(two_blk_root.join(REMOTE_BLOCKS_DIR).join(&h1), &z1_bytes).unwrap();
    fs::write(two_blk_root.join(REMOTE_BLOCKS_DIR).join(&h2), &z2_bytes).unwrap();
    // Same hash listed twice -> identical bytes dedup cleanly.
    let same_manifest = archive::ArchiveManifest {
        blocks: vec![
            archive::BlockRef {
                hash: h1.clone(),
                size: z1_bytes.len() as u64,
            },
            archive::BlockRef {
                hash: h1.clone(),
                size: z1_bytes.len() as u64,
            },
        ],
        ..dummy_manifest.clone()
    };
    let deduped = extract_whitelisted_state_files_from_blocks(
        &two_blk_root,
        &same_manifest,
        true,
        ZipExtractLimits::default(),
    )
    .expect("identical blocks dedup");
    assert_eq!(deduped.get("status.json").unwrap(), br#"{"v":1}"#);

    // Different status.json bytes across two blocks -> fail-closed conflict.
    let conflict_manifest = archive::ArchiveManifest {
        blocks: vec![
            archive::BlockRef {
                hash: h1.clone(),
                size: z1_bytes.len() as u64,
            },
            archive::BlockRef {
                hash: h2,
                size: z2_bytes.len() as u64,
            },
        ],
        ..dummy_manifest
    };
    assert!(extract_whitelisted_state_files_from_blocks(
        &two_blk_root,
        &conflict_manifest,
        false,
        ZipExtractLimits::default(),
    )
    .unwrap_err()
    .contains("conflicting projected state file"));

    // 3) write_projected_state_files rejects non-whitelisted filename.
    let mut bad_states = BTreeMap::new();
    bad_states.insert("unlisted.json".to_string(), b"{}".to_vec());
    assert!(
        write_projected_state_files(&tmp.root, &tmp.root.join("snap"), &bad_states)
            .unwrap_err()
            .contains("non-whitelisted")
    );

    // 4) extract_state_files_from_remote_snapshot_dir edge branches.
    let no_manifest_snap = tmp.root.join("snap-no-manifest");
    fs::create_dir_all(&no_manifest_snap).unwrap();
    assert!(
        extract_state_files_from_remote_snapshot_dir(&no_manifest_snap)
            .unwrap()
            .is_empty()
    );

    let no_blocks_snap = tmp.root.join("snap-no-blocks");
    fs::create_dir_all(&no_blocks_snap).unwrap();
    fs::write(no_blocks_snap.join(REMOTE_MANIFEST_FILE), b"{}").unwrap();
    assert!(
        extract_state_files_from_remote_snapshot_dir(&no_blocks_snap)
            .unwrap()
            .is_empty()
    );

    let dir_manifest_snap = tmp.root.join("snap-dir-manifest");
    fs::create_dir_all(dir_manifest_snap.join(REMOTE_MANIFEST_FILE)).unwrap();
    fs::create_dir_all(dir_manifest_snap.join(REMOTE_BLOCKS_DIR)).unwrap();
    assert!(
        extract_state_files_from_remote_snapshot_dir(&dir_manifest_snap)
            .unwrap()
            .is_empty()
    );

    let huge_manifest_snap = tmp.root.join("snap-huge-manifest");
    fs::create_dir_all(huge_manifest_snap.join(REMOTE_BLOCKS_DIR)).unwrap();
    fs::write(
        huge_manifest_snap.join(REMOTE_MANIFEST_FILE),
        vec![b' '; (MAX_REMOTE_MANIFEST_BYTES as usize) + 16],
    )
    .unwrap();
    assert!(
        extract_state_files_from_remote_snapshot_dir(&huge_manifest_snap)
            .unwrap_err()
            .contains("exceeds")
    );

    let bad_json_snap = tmp.root.join("snap-bad-json");
    fs::create_dir_all(bad_json_snap.join(REMOTE_BLOCKS_DIR)).unwrap();
    fs::write(bad_json_snap.join(REMOTE_MANIFEST_FILE), b"{broken").unwrap();
    assert!(extract_state_files_from_remote_snapshot_dir(&bad_json_snap)
        .unwrap_err()
        .contains("parse failed"));

    // 5) inspect_push_artifact & copy_dir edge branches.
    let proj_dir = tmp.root.join("proj");
    let protected = proj_dir.join(".novel/status.json");
    fs::create_dir_all(protected.parent().unwrap()).unwrap();
    fs::write(&protected, b"{}").unwrap();
    assert!(
        inspect_push_artifact(&proj_dir, &proj_dir.join("missing.zip"))
            .unwrap_err()
            .contains("not found")
    );
    assert!(inspect_push_artifact(&proj_dir, &proj_dir)
        .unwrap_err()
        .contains("not found"));
    assert!(inspect_push_artifact(&proj_dir, &protected)
        .unwrap_err()
        .contains("protected truth surface"));

    let copy_src = tmp.root.join("copy-src");
    let copy_dst = tmp.root.join("copy-dst");
    fs::create_dir_all(copy_src.join("nested")).unwrap();
    fs::write(copy_src.join("nested/note.txt"), b"hello").unwrap();
    copy_dir(&copy_src, &copy_dst).expect("copy_dir nested files");
    assert_eq!(
        fs::read(copy_dst.join("nested/note.txt")).unwrap(),
        b"hello"
    );

    #[cfg(unix)]
    {
        let sym_zip = tmp.root.join("sym.zip");
        std::os::unix::fs::symlink(&z1_path, &sym_zip).unwrap();
        assert!(extract_whitelisted_state_files_from_zip_file(
            &sym_zip,
            ZipExtractLimits::default()
        )
        .unwrap_err()
        .contains("symlink"));
        assert!(inspect_push_artifact(&proj_dir, &sym_zip)
            .unwrap_err()
            .contains("symlink"));

        let sym_snap = tmp.root.join("snap-sym-manifest");
        fs::create_dir_all(sym_snap.join(REMOTE_BLOCKS_DIR)).unwrap();
        std::os::unix::fs::symlink(
            bad_json_snap.join(REMOTE_MANIFEST_FILE),
            sym_snap.join(REMOTE_MANIFEST_FILE),
        )
        .unwrap();
        assert!(extract_state_files_from_remote_snapshot_dir(&sym_snap)
            .unwrap_err()
            .contains("symlink"));

        let sym_copy_src = tmp.root.join("copy-src-sym");
        fs::create_dir_all(&sym_copy_src).unwrap();
        std::os::unix::fs::symlink(&z1_path, sym_copy_src.join("link.zip")).unwrap();
        assert!(copy_dir(&sym_copy_src, &tmp.root.join("copy-dst-sym"))
            .unwrap_err()
            .contains("symlink"));

        // Non-NotFound metadata error on blocks dir (file/blocks -> ENOTDIR).
        let file_as_root = tmp.write("not-a-dir-root", b"x");
        assert!(extract_whitelisted_state_files_from_blocks(
            &file_as_root,
            &archive::ArchiveManifest {
                schema_version: archive::ARCHIVE_SCHEMA_VERSION,
                id: h1.clone(),
                version: "2.51.0".into(),
                created_at: "2026-12-25T00:00:00Z".into(),
                blocks: vec![],
                content_digest: h1.clone(),
            },
            false,
            ZipExtractLimits::default(),
        )
        .unwrap_err()
        .contains("inspect blocks dir"));

        // Symlink blocks dir in remote snapshot.
        let sym_blocks_snap = tmp.root.join("snap-sym-blocks");
        fs::create_dir_all(&sym_blocks_snap).unwrap();
        fs::write(sym_blocks_snap.join(REMOTE_MANIFEST_FILE), b"{}").unwrap();
        std::os::unix::fs::symlink(
            two_blk_root.join(REMOTE_BLOCKS_DIR),
            sym_blocks_snap.join(REMOTE_BLOCKS_DIR),
        )
        .unwrap();
        assert!(
            extract_state_files_from_remote_snapshot_dir(&sym_blocks_snap)
                .unwrap_err()
                .contains("symlink")
        );
    }

    // 6) Additional sync_target_retry edge branches: empty bucket ZIP, duplicate ZIP entry,
    //    missing ZIP file, invalid manifest schema, blocks-as-file snapshot, copy_dir errors,
    //    and reqwest timeout error classification.
    let no_state_zip = tmp.root.join("only-chapters.zip");
    write_zip_entries(&no_state_zip, &[("QM/ch-01.md", b"# only chapter")]);
    assert!(extract_whitelisted_state_files_from_zip_file(
        &no_state_zip,
        ZipExtractLimits::default()
    )
    .expect("zip with no state files returns empty")
    .is_empty());

    let bad_utf8_zip = tmp.root.join("bad-utf8-state.zip");
    write_zip_entries(&bad_utf8_zip, &[(".novel/status.json", &[0xff, 0xfe])]);
    assert!(extract_whitelisted_state_files_from_zip_file(
        &bad_utf8_zip,
        ZipExtractLimits::default()
    )
    .unwrap_err()
    .contains("not valid UTF-8"));

    assert!(extract_whitelisted_state_files_from_zip_file(
        &tmp.root.join("missing-block.zip"),
        ZipExtractLimits::default()
    )
    .unwrap_err()
    .contains("open block"));

    let file_blocks_snap = tmp.root.join("snap-file-blocks");
    fs::create_dir_all(&file_blocks_snap).unwrap();
    fs::write(file_blocks_snap.join(REMOTE_MANIFEST_FILE), b"{}").unwrap();
    fs::write(file_blocks_snap.join(REMOTE_BLOCKS_DIR), b"not-dir").unwrap();
    assert!(
        extract_state_files_from_remote_snapshot_dir(&file_blocks_snap)
            .unwrap()
            .is_empty()
    );

    let invalid_schema_snap = tmp.root.join("snap-invalid-schema");
    fs::create_dir_all(invalid_schema_snap.join(REMOTE_BLOCKS_DIR)).unwrap();
    fs::write(
        invalid_schema_snap.join(REMOTE_MANIFEST_FILE),
        serde_json::json!({
            "schemaVersion": 999,
            "id": h1,
            "version": "2.51.0",
            "createdAt": "2026-12-25T00:00:00Z",
            "blocks": [],
            "contentDigest": h1
        })
        .to_string(),
    )
    .unwrap();
    assert!(extract_state_files_from_remote_snapshot_dir(&invalid_schema_snap).is_err());

    assert!(
        copy_dir(&tmp.root.join("missing-copy-src"), &tmp.root.join("dst-x"))
            .unwrap_err()
            .contains("walk failed")
    );

    let blocker_dst = tmp.write("copy-blocker-file", b"x");
    assert!(copy_dir(&copy_src, &blocker_dst).is_err());

    // Timeout reqwest error is retryable.
    test_runtime().block_on(async {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let hold = tokio::spawn(async move {
            let (_s, _) = listener.accept().await.unwrap();
            tokio::time::sleep(Duration::from_millis(200)).await;
        });
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let timeout_err = client
            .get(format!("http://{addr}/slow"))
            .timeout(Duration::from_millis(25))
            .send()
            .await
            .unwrap_err();
        assert!(is_retryable_reqwest_error(&timeout_err));
        hold.abort();
    });
}

#[test]
fn sync_target_retry_batch5_tampered_zip_reqwest_and_unix_guards() {
    // 1. validate_zip_entry_name trailing double slash & valid directory entry
    assert!(validate_zip_entry_name("a//").is_err());
    assert!(validate_zip_entry_name("dir/").is_ok());

    // 2. classify_zip_state_entry reserved project segment & non-whitelisted state file
    assert!(classify_zip_state_entry("projects/con/.novel/status.json").is_none());
    assert!(classify_zip_state_entry("projects/ok/.novel/unlisted.json").is_none());

    // 3. Tampered ZIP header fails zip read; read_bounded_zip_entry enforces both actual-size bounds
    let tmp = TempTestDir::new("batch5-retry");
    let bomb_path = tmp.root.join("tampered-size.zip");
    let big_payload = format!(r#"{{"pad":"{}"}}"#, "x".repeat(80));
    write_zip_entries(
        &bomb_path,
        &[(".novel/status.json", big_payload.as_bytes())],
    );
    let mut raw_zip = fs::read(&bomb_path).expect("read bomb zip");
    let mut patched_local = false;
    let mut patched_cd = false;
    for i in 0..raw_zip.len().saturating_sub(28) {
        if &raw_zip[i..i + 4] == b"PK\x03\x04" {
            raw_zip[i + 22..i + 26].copy_from_slice(&4u32.to_le_bytes());
            patched_local = true;
        } else if &raw_zip[i..i + 4] == b"PK\x01\x02" {
            raw_zip[i + 24..i + 28].copy_from_slice(&4u32.to_le_bytes());
            patched_cd = true;
        }
    }
    assert!(patched_local && patched_cd, "must patch both ZIP headers");
    fs::write(&bomb_path, &raw_zip).expect("write tampered zip");

    let err_tampered = extract_whitelisted_state_files_from_zip_file(
        &bomb_path,
        ZipExtractLimits {
            max_entries: 16,
            max_file_bytes: 32,
            max_total_bytes: 1000,
        },
    )
    .expect_err("tampered uncompressed size header must fail");
    assert!(err_tampered.contains("read zip entry"), "{err_tampered}");

    let err_actual_single = read_bounded_zip_entry(
        &mut big_payload.as_bytes(),
        ".novel/status.json",
        ZipExtractLimits {
            max_entries: 16,
            max_file_bytes: 32,
            max_total_bytes: 1000,
        },
        1000,
    )
    .expect_err("actual size > max_file_bytes must fail");
    assert!(
        err_actual_single.contains("actual size exceeds single-file limit"),
        "{err_actual_single}"
    );

    let err_actual_total = read_bounded_zip_entry(
        &mut big_payload.as_bytes(),
        ".novel/status.json",
        ZipExtractLimits {
            max_entries: 16,
            max_file_bytes: 100,
            max_total_bytes: 20,
        },
        20,
    )
    .expect_err("actual size > remaining must fail");
    assert!(
        err_actual_total.contains("total extracted size exceeds limit"),
        "{err_actual_total}"
    );

    // 4. extract_whitelisted_state_files_from_blocks rejects invalid block.hash segment
    let blk_root = tmp.root.join("bad-hash-root");
    fs::create_dir_all(blk_root.join(REMOTE_BLOCKS_DIR)).expect("mkdir blocks");
    let bad_hash_manifest = archive::ArchiveManifest {
        schema_version: archive::ARCHIVE_SCHEMA_VERSION,
        id: "0".repeat(64),
        version: "2.51.0".into(),
        created_at: "2026-12-25T00:00:00Z".into(),
        blocks: vec![archive::BlockRef {
            hash: "../evil".into(),
            size: 10,
        }],
        content_digest: "0".repeat(64),
    };
    assert!(extract_whitelisted_state_files_from_blocks(
        &blk_root,
        &bad_hash_manifest,
        false,
        ZipExtractLimits::default(),
    )
    .is_err());

    // 5. write_projected_state_files: protected .novel root & directory-at-target write failure
    let mut valid_states = BTreeMap::new();
    valid_states.insert("status.json".to_string(), br#"{"c":1}"#.to_vec());
    let proj = tmp.root.join("proj-write");
    fs::create_dir_all(proj.join(".novel")).expect("mkdir .novel");
    assert!(write_projected_state_files(&proj, &proj.join(".novel"), &valid_states).is_err());
    let snap_dir_conflict = proj.join(".novel/snapshots/remote-conflict");
    fs::create_dir_all(snap_dir_conflict.join("status.json")).expect("mkdir status.json dir");
    assert!(write_projected_state_files(&proj, &snap_dir_conflict, &valid_states).is_err());

    // 6. is_retryable_reqwest_error: redirect -> false, decode -> false, body -> true
    test_runtime().block_on(async {
        let (ep_redir, _h1, j1) = spawn_scripted_http(vec![
            (302, vec![("Location", "/a")], Vec::new()),
            (302, vec![("Location", "/b")], Vec::new()),
        ])
        .await;
        let redir_client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::limited(1))
            .build()
            .unwrap();
        let redir_err = redir_client
            .get(format!("{ep_redir}/start"))
            .send()
            .await
            .unwrap_err();
        assert!(redir_err.is_redirect(), "{redir_err}");
        assert!(!is_retryable_reqwest_error(&redir_err));
        j1.abort();

        let (ep_dec, _h2, j2) = spawn_scripted_http(vec![(
            200,
            vec![("Content-Type", "application/json")],
            b"not-valid-json".to_vec(),
        )])
        .await;
        let plain_client = reqwest::Client::builder().no_proxy().build().unwrap();
        let dec_err = plain_client
            .get(format!("{ep_dec}/json"))
            .send()
            .await
            .unwrap()
            .json::<serde_json::Value>()
            .await
            .unwrap_err();
        assert!(dec_err.is_decode(), "{dec_err}");
        assert!(!is_retryable_reqwest_error(&dec_err));
        let _ = j2.await;

        let (ep_status, _h3, j3) =
            spawn_scripted_http(vec![(404, vec![], b"missing".to_vec())]).await;
        let status_err = plain_client
            .get(format!("{ep_status}/missing"))
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap_err();
        assert!(status_err.is_status(), "{status_err}");
        assert!(!is_retryable_reqwest_error(&status_err));
        let _ = j3.await;
    });

    // 7. Unix symlink & chmod 0o000 guards across blocks/write_projected/snapshot/inspect/copy_dir
    #[cfg(unix)]
    {
        use std::os::unix::fs::{symlink, PermissionsExt};

        struct ModeRestore(PathBuf, u32);
        impl Drop for ModeRestore {
            fn drop(&mut self) {
                let _ = fs::set_permissions(&self.0, fs::Permissions::from_mode(self.1));
            }
        }

        let good_zip = tmp.root.join("u-good.zip");
        write_zip_entries(&good_zip, &[(".novel/status.json", br#"{"c":1}"#)]);
        let good_bytes = fs::read(&good_zip).unwrap();
        let good_hash = archive::block_hash(&good_bytes);
        let good_manifest = archive::ArchiveManifest {
            schema_version: archive::ARCHIVE_SCHEMA_VERSION,
            id: good_hash.clone(),
            version: "2.51.0".into(),
            created_at: "2026-12-25T00:00:00Z".into(),
            blocks: vec![archive::BlockRef {
                hash: good_hash.clone(),
                size: good_bytes.len() as u64,
            }],
            content_digest: good_hash.clone(),
        };

        // Symlinked blocks/ dir
        let sym_blks_root = tmp.root.join("u-sym-blks-root");
        let real_blks = tmp.root.join("u-real-blks");
        fs::create_dir_all(&sym_blks_root).unwrap();
        fs::create_dir_all(&real_blks).unwrap();
        symlink(&real_blks, sym_blks_root.join(REMOTE_BLOCKS_DIR)).unwrap();
        assert!(extract_whitelisted_state_files_from_blocks(
            &sym_blks_root,
            &good_manifest,
            false,
            ZipExtractLimits::default(),
        )
        .is_err());

        // Symlinked block file inside blocks/
        let sym_blk_file_root = tmp.root.join("u-sym-blk-file-root");
        fs::create_dir_all(sym_blk_file_root.join(REMOTE_BLOCKS_DIR)).unwrap();
        symlink(
            &good_zip,
            sym_blk_file_root.join(REMOTE_BLOCKS_DIR).join(&good_hash),
        )
        .unwrap();
        assert!(extract_whitelisted_state_files_from_blocks(
            &sym_blk_file_root,
            &good_manifest,
            false,
            ZipExtractLimits::default(),
        )
        .is_err());

        // Symlinked snapshot_dir in write_projected_state_files
        let real_snap = tmp.root.join("u-real-snap");
        fs::create_dir_all(&real_snap).unwrap();
        let sym_snap_link = proj.join(".novel/snapshots/remote-sym");
        fs::create_dir_all(sym_snap_link.parent().unwrap()).unwrap();
        symlink(&real_snap, &sym_snap_link).unwrap();
        assert!(write_projected_state_files(&proj, &sym_snap_link, &valid_states).is_err());

        // Symlinked ancestor dir in inspect_push_artifact
        let real_art_dir = tmp.root.join("u-real-art");
        fs::create_dir_all(&real_art_dir).unwrap();
        fs::write(real_art_dir.join("a.zip"), b"z").unwrap();
        let link_art_dir = proj.join("linked-exports");
        symlink(&real_art_dir, &link_art_dir).unwrap();
        assert!(inspect_push_artifact(&proj, &link_art_dir.join("a.zip")).is_err());

        // Symlinked subdir in copy_dir destination
        let c_src = tmp.root.join("u-c-src");
        let c_dst = tmp.root.join("u-c-dst");
        let c_real_sub = tmp.root.join("u-c-real-sub");
        fs::create_dir_all(c_src.join("sub")).unwrap();
        fs::write(c_src.join("sub/f.txt"), b"hi").unwrap();
        fs::create_dir_all(&c_dst).unwrap();
        fs::create_dir_all(&c_real_sub).unwrap();
        symlink(&c_real_sub, c_dst.join("sub")).unwrap();
        assert!(copy_dir(&c_src, &c_dst).is_err());

        // chmod 0o000 unreadable files (guarded by non-root probe)
        let ro_blk_root = tmp.root.join("u-ro-blk");
        let ro_blk_path = ro_blk_root.join(REMOTE_BLOCKS_DIR).join(&good_hash);
        fs::create_dir_all(ro_blk_path.parent().unwrap()).unwrap();
        fs::write(&ro_blk_path, &good_bytes).unwrap();
        fs::set_permissions(&ro_blk_path, fs::Permissions::from_mode(0o000)).unwrap();
        let _rb_guard = ModeRestore(ro_blk_path.clone(), 0o644);
        if fs::File::open(&ro_blk_path).is_err() {
            assert!(extract_whitelisted_state_files_from_blocks(
                &ro_blk_root,
                &good_manifest,
                true,
                ZipExtractLimits::default(),
            )
            .is_err());
        }

        let ro_snap = tmp.root.join("u-ro-snap");
        fs::create_dir_all(ro_snap.join(REMOTE_BLOCKS_DIR)).unwrap();
        let ro_manifest = ro_snap.join(REMOTE_MANIFEST_FILE);
        fs::write(&ro_manifest, b"{}").unwrap();
        fs::set_permissions(&ro_manifest, fs::Permissions::from_mode(0o000)).unwrap();
        let _rm_guard = ModeRestore(ro_manifest.clone(), 0o644);
        if fs::File::open(&ro_manifest).is_err() {
            assert!(extract_state_files_from_remote_snapshot_dir(&ro_snap).is_err());
        }

        let ro_copy_src = tmp.root.join("u-ro-copy-src");
        fs::create_dir_all(&ro_copy_src).unwrap();
        let ro_src_file = ro_copy_src.join("secret.txt");
        fs::write(&ro_src_file, b"abc").unwrap();
        fs::set_permissions(&ro_src_file, fs::Permissions::from_mode(0o000)).unwrap();
        let _rc_guard = ModeRestore(ro_src_file.clone(), 0o644);
        if fs::File::open(&ro_src_file).is_err() {
            assert!(copy_dir(&ro_copy_src, &tmp.root.join("u-ro-copy-dst")).is_err());
        }
    }
}
