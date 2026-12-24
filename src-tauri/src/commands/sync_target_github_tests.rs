use super::*;

struct TempDirGuard {
    path: PathBuf,
}

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-w28-gh-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

fn sample_config() -> GitHubConfig {
    GitHubConfig {
        owner: "niko-owner".to_string(),
        repo: "novel_repo.v1".to_string(),
        branch: "sync/main-v1".to_string(),
        path_prefix: "backups/qmai".to_string(),
    }
}

fn absent_credential_ref() -> String {
    let id = uuid::Uuid::new_v4().simple().to_string();
    format!("nb:github:w28absent{}", &id[..12])
}

#[test]
fn transfer_path_endpoint_and_config_serde_roundtrip() {
    let small = choose_transfer_path(0);
    let boundary = choose_transfer_path(CONTENTS_API_MAX_BYTES);
    let large = choose_transfer_path(CONTENTS_API_MAX_BYTES + 1);
    assert_eq!(small, TransferPath::ContentsApi);
    assert_eq!(boundary, small);
    assert_ne!(large, small);
    let copied = large;
    assert_eq!(format!("{copied:?}"), "GitDataApi");

    assert!(is_github_endpoint("github"));
    assert!(is_github_endpoint("  GiThUb\t"));
    assert!(!is_github_endpoint("webdav"));
    assert!(!is_github_endpoint(""));

    let cfg = sample_config();
    let cloned = cfg.clone();
    assert_eq!(cfg, cloned);
    assert!(format!("{cfg:?}").contains("niko-owner"));

    let wire = serde_json::to_string(&cfg).expect("serialize camelCase");
    assert!(wire.contains("\"pathPrefix\":\"backups/qmai\""), "{wire}");
    let from_camel: GitHubConfig = serde_json::from_str(&wire).expect("parse camelCase");
    assert_eq!(from_camel, cfg);

    let snake = r#"{"owner":"a","repo":"b","branch":"main","path_prefix":"p/q"}"#;
    let from_snake: GitHubConfig = serde_json::from_str(snake).expect("parse snake alias");
    assert_eq!(from_snake.path_prefix, "p/q");

    let unknown = r#"{"owner":"a","repo":"b","branch":"main","pathPrefix":"","extra":1}"#;
    assert!(serde_json::from_str::<GitHubConfig>(unknown).is_err());
}

#[test]
fn validate_github_config_covers_all_rejection_branches() {
    let base = sample_config();
    let cred = "nb:github:acct1";
    validate_github_config(&base, cred).expect("valid config");

    let root_cfg = GitHubConfig {
        path_prefix: String::new(),
        ..base.clone()
    };
    validate_github_config(&root_cfg, cred).expect("empty pathPrefix valid");

    let invalid_cases = [
        (
            GitHubConfig {
                owner: "bad owner".into(),
                ..base.clone()
            },
            "whitespace",
        ),
        (
            GitHubConfig {
                owner: "bad\nowner".into(),
                ..base.clone()
            },
            "control",
        ),
        (
            GitHubConfig {
                owner: "".into(),
                ..base.clone()
            },
            "empty",
        ),
        (
            GitHubConfig {
                owner: ".".into(),
                ..base.clone()
            },
            "..",
        ),
        (
            GitHubConfig {
                owner: "..".into(),
                ..base.clone()
            },
            "..",
        ),
        (
            GitHubConfig {
                owner: "a..b".into(),
                ..base.clone()
            },
            "..",
        ),
        (
            GitHubConfig {
                owner: "bad@owner".into(),
                ..base.clone()
            },
            "match",
        ),
        (
            GitHubConfig {
                repo: "bad\trepo".into(),
                ..base.clone()
            },
            "whitespace",
        ),
        (
            GitHubConfig {
                repo: "bad/repo".into(),
                ..base.clone()
            },
            "match",
        ),
        (
            GitHubConfig {
                branch: "bad branch".into(),
                ..base.clone()
            },
            "whitespace",
        ),
        (
            GitHubConfig {
                branch: "bad\x07branch".into(),
                ..base.clone()
            },
            "control",
        ),
        (
            GitHubConfig {
                branch: "".into(),
                ..base.clone()
            },
            "empty",
        ),
        (
            GitHubConfig {
                branch: "/main".into(),
                ..base.clone()
            },
            "relative ref",
        ),
        (
            GitHubConfig {
                branch: "main/".into(),
                ..base.clone()
            },
            "relative ref",
        ),
        (
            GitHubConfig {
                branch: "a..b".into(),
                ..base.clone()
            },
            "relative ref",
        ),
        (
            GitHubConfig {
                branch: r"a\b".into(),
                ..base.clone()
            },
            "relative ref",
        ),
        (
            GitHubConfig {
                branch: "heads:main".into(),
                ..base.clone()
            },
            "relative ref",
        ),
        (
            GitHubConfig {
                branch: "feat@1".into(),
                ..base.clone()
            },
            "match",
        ),
        (
            GitHubConfig {
                path_prefix: "a\0b".into(),
                ..base.clone()
            },
            "control",
        ),
        (
            GitHubConfig {
                path_prefix: "a\x1fb".into(),
                ..base.clone()
            },
            "control",
        ),
        (
            GitHubConfig {
                path_prefix: "/abs/prefix".into(),
                ..base.clone()
            },
            "pathPrefix",
        ),
        (
            GitHubConfig {
                path_prefix: "a/../b".into(),
                ..base.clone()
            },
            "pathPrefix",
        ),
    ];

    for (cfg, expected) in invalid_cases {
        let err = validate_github_config(&cfg, cred).expect_err("must reject invalid config");
        assert!(err.contains(expected), "cfg={cfg:?}, err={err}");
    }

    for bad_ref in ["nb:webdav:acct1", "ghp_raw", ""] {
        assert!(validate_github_config(&base, bad_ref).is_err());
    }
}

#[test]
fn response_json_status_classification_and_json_str() {
    let ok_resp = GitHubResponse {
        status: 200,
        body: r#"{"sha":"abc123","num":42}"#.to_string(),
        rate_limit_remaining: Some("4999".to_string()),
        rate_limit_reset: None,
    };
    let parsed = ok_resp.json().expect("valid JSON");
    assert_eq!(json_str(&parsed, "sha", "blob").as_deref(), Ok("abc123"));
    let missing_err = json_str(&parsed, "missing", "blob").expect_err("missing field");
    assert!(missing_err.contains("no 'missing'"), "{missing_err}");
    let non_str_err = json_str(&parsed, "num", "blob").expect_err("non-string field");
    assert!(non_str_err.contains("no 'num'"), "{non_str_err}");

    let bad_resp = GitHubResponse {
        status: 502,
        body: "<html>bad gateway</html>".to_string(),
        rate_limit_remaining: None,
        rate_limit_reset: None,
    };
    let json_err = bad_resp.json().expect_err("invalid JSON");
    assert!(json_err.contains("status 502"), "{json_err}");

    for ok_code in [200, 204, 299] {
        assert!(classify_status(ok_code, None, None, "", "ctx").is_ok());
    }

    let forbidden = classify_status(403, Some("99"), None, "protected branch", "put k")
        .expect_err("plain 403 forbidden");
    assert!(!forbidden.retryable);
    assert_eq!(forbidden.status, 403);
    assert_eq!(forbidden.rate_limit_reset, None);
    assert!(
        forbidden.message.contains("forbidden"),
        "{}",
        forbidden.message
    );
    let forbidden_clone = forbidden.clone();
    assert_eq!(forbidden, forbidden_clone);
    assert!(format!("{forbidden:?}").contains("403"));

    let rl_ws = classify_status(403, Some(" 0 "), Some("1700000000"), "", "get k")
        .expect_err("403 rate limited via remaining");
    assert!(rl_ws.retryable);
    assert!(rl_ws.message.contains("x-ratelimit-reset=1700000000"));

    let rl_body = classify_status(403, None, None, "Secondary RATE LIMIT hit", "get k")
        .expect_err("403 rate limited via body");
    assert!(rl_body.retryable);

    let e429 = classify_status(429, None, None, "", "get k").expect_err("429");
    assert!(e429.retryable);
    assert!(!e429.message.contains("x-ratelimit-reset="));

    let e401 = classify_status(401, None, None, "", "ctx").expect_err("401");
    assert!(!e401.retryable);
    let e404 = classify_status(404, None, None, "", "ctx").expect_err("404");
    assert!(!e404.retryable);
    let e409 = classify_status(409, None, None, "", "ctx").expect_err("409");
    assert!(e409.retryable);
    let e422 = classify_status(422, None, None, "", "ctx").expect_err("422");
    assert!(e422.retryable);
    let e500 = classify_status(500, None, None, "", "ctx").expect_err("500");
    assert!(e500.retryable);
    let e418 = classify_status(418, None, None, "", "ctx").expect_err("418 fallback");
    assert!(!e418.retryable);
    assert!(e418.message.contains("status=418"), "{}", e418.message);
}

#[test]
fn digest_encoding_base64_paths_and_journal_errors() {
    assert_eq!(
        manifest_digest_of(br#"{"content_digest":"abc"}"#).as_deref(),
        Ok("abc")
    );
    assert!(manifest_digest_of(b"not-json")
        .expect_err("bad json")
        .contains("not valid JSON"));
    assert!(manifest_digest_of(b"{}")
        .expect_err("missing digest")
        .contains("no content_digest"));
    assert!(manifest_digest_of(br#"{"content_digest":123}"#).is_err());

    verify_manifest_digest(
        br#"{"content_digest":"same"}"#,
        br#"{"content_digest":"same"}"#,
    )
    .expect("matching digest");
    assert!(
        verify_manifest_digest(br#"{"content_digest":"a"}"#, br#"{"content_digest":"b"}"#,)
            .expect_err("mismatch")
            .contains("mismatch")
    );
    assert!(verify_manifest_digest(b"bad", br#"{"content_digest":"a"}"#).is_err());
    assert!(verify_manifest_digest(br#"{"content_digest":"a"}"#, b"bad").is_err());

    assert_eq!(
        encode_path("AZaz09._~/- space#?%中"),
        "AZaz09._~/-%20space%23%3F%25%E4%B8%AD"
    );
    assert_eq!(strip_whitespace("a b\tc\rd\ne"), "abcde");
    assert_eq!(base64_decode("").expect("empty b64"), Vec::<u8>::new());
    assert_eq!(base64_decode("aGVsbG8=").expect("hello b64"), b"hello");
    assert!(base64_decode("%%%invalid%%%").is_err());

    let cfg = sample_config();
    let target = GitHubTarget::new(&cfg, "nb:github:acct1").expect("build target");
    assert_eq!(target.remote_path(""), "backups/qmai");
    assert_eq!(target.remote_path("/a/b/"), "backups/qmai/a/b");
    assert_eq!(target.relative_key("backups/qmai"), None);
    assert_eq!(target.relative_key("backups/qmai-extra/x"), None);
    assert_eq!(
        target.relative_key("backups/qmai/rev-1/manifest.json"),
        Some("rev-1/manifest.json".to_string())
    );
    assert_eq!(
        target.api_url("/git/blobs"),
        "https://api.github.com/repos/niko-owner/novel_repo.v1/git/blobs"
    );

    let root_cfg = GitHubConfig {
        path_prefix: String::new(),
        ..cfg
    };
    let root = GitHubTarget::new(&root_cfg, "nb:github:acct1").expect("root target");
    assert_eq!(root.remote_path(""), "");
    assert_eq!(root.remote_path("/x/y"), "x/y");
    assert_eq!(root.relative_key("/x/y/"), Some("x/y".to_string()));

    assert!(GitHubTarget::new(&root_cfg, "nb:webdav:bad").is_err());

    append_transport_journal(None, "retryable", "ctx", None, "noop").expect("none ok");
    let tmp = TempDirGuard::new("journal");
    append_transport_journal(
        Some(&tmp.path),
        "credential_degraded",
        "sync_test",
        None,
        "degraded",
    )
    .expect("write degraded line");
    let content = fs::read_to_string(tmp.path.join(SYNC_JOURNAL_FILE)).expect("read");
    assert!(content.contains("\"retryable\":false"), "{content}");

    // Regular file passed as project_path triggers create_dir_all / open error closure.
    let file_root = tmp.path.join("not-a-dir");
    fs::write(&file_root, b"x").expect("write file");
    assert!(append_transport_journal(Some(&file_root), "retryable", "ctx", None, "m").is_err());
}

#[tokio::test]
async fn ensure_success_journals_only_retryable_errors_when_bound() {
    let tmp = TempDirGuard::new("ensure");
    let cfg = sample_config();
    let cred = absent_credential_ref();

    let unbound = GitHubTarget::new(&cfg, &cred).expect("target");
    let ok_resp = GitHubResponse {
        status: 201,
        body: "{}".into(),
        rate_limit_remaining: None,
        rate_limit_reset: None,
    };
    unbound
        .ensure_success(&ok_resp, "put")
        .await
        .expect("201 ok");

    let rl_resp = GitHubResponse {
        status: 429,
        body: "slow down".into(),
        rate_limit_remaining: Some("0".into()),
        rate_limit_reset: Some("1735689600".into()),
    };
    assert!(unbound.ensure_success(&rl_resp, "put").await.is_err());

    let bound = unbound.with_journal_root(&tmp.path);
    let not_found = GitHubResponse {
        status: 404,
        body: String::new(),
        rate_limit_remaining: None,
        rate_limit_reset: None,
    };
    assert!(bound.ensure_success(&not_found, "get x").await.is_err());
    assert!(!tmp.path.join(SYNC_JOURNAL_FILE).exists());

    let err = bound
        .ensure_success(&rl_resp, "put x")
        .await
        .expect_err("429 err");
    assert!(err.contains("rate limited"), "{err}");

    let server_err = GitHubResponse {
        status: 503,
        body: String::new(),
        rate_limit_remaining: None,
        rate_limit_reset: None,
    };
    assert!(bound
        .ensure_success(&server_err, "patch ref")
        .await
        .is_err());

    let journal = fs::read_to_string(tmp.path.join(SYNC_JOURNAL_FILE)).expect("journal");
    let lines: Vec<&str> = journal.lines().collect();
    assert_eq!(lines.len(), 2, "{journal}");
    assert!(lines[0].contains("1735689600"));
    assert!(lines[1].contains("status=503"));
}

#[tokio::test]
async fn offline_async_methods_fail_fast_before_network_on_absent_credential() {
    let tmp = TempDirGuard::new("offline");
    let cfg = sample_config();
    let root_cfg = GitHubConfig {
        path_prefix: String::new(),
        ..cfg.clone()
    };
    let cred = absent_credential_ref();
    let target = GitHubTarget::new(&cfg, &cred)
        .expect("target")
        .with_journal_root(&tmp.path);
    let root = GitHubTarget::new(&root_cfg, &cred).expect("root");

    // Pre-token validation paths (zero keyring / zero network).
    let bad_method = target
        .call("BAD METHOD", "/x", None, 256)
        .await
        .err()
        .expect("invalid method");
    assert!(bad_method.contains("method is invalid"), "{bad_method}");

    let empty_key = root.get("").await.expect_err("empty key rejected");
    assert!(empty_key.contains("requires an object key"), "{empty_key}");

    assert!(target.put("../escape", b"nope").await.is_err());
    target
        .verify_manifest_write_back("demo/rev-1/blocks/abcd", b"data")
        .await
        .expect("non-manifest write-back is no-op");

    // Guaranteed-absent credential fails inside token() before request.send().
    assert!(target.token().await.is_err());
    assert!(target.get_json("/x", "ctx", 256).await.is_err());
    assert!(target
        .post_json("/x", serde_json::json!({"k": "v"}), "ctx")
        .await
        .is_err());
    assert!(target
        .patch_json("/x", serde_json::json!({"k": "v"}), "ctx")
        .await
        .is_err());
    assert!(target.contents_sha("backups/qmai/k", "k").await.is_err());
    assert!(target
        .put_via_contents("demo/rev-1/k", b"hi")
        .await
        .is_err());
    assert!(target
        .put_via_git_data("demo/rev-1/big", b"hi")
        .await
        .is_err());
    assert!(target.get_blob("deadbeef").await.is_err());
    assert!(target
        .verify_manifest_write_back("demo/rev-1/manifest.json", b"{}")
        .await
        .is_err());
    assert!(target.list("").await.is_err());
    assert!(root.list("").await.is_err());
    assert!(target.get("demo/rev-1/blocks/abcd").await.is_err());
    assert!(target.put("demo/rev-1/blocks/small", b"hi").await.is_err());
    let oversized = vec![0u8; CONTENTS_API_MAX_BYTES + 1];
    assert!(target
        .put("demo/rev-1/blocks/large", &oversized)
        .await
        .is_err());

    // github_test degraded path (credential_available = false) writes journal.
    let degraded = github_test(&tmp.path, &cfg, &cred, false)
        .await
        .expect("degraded result");
    assert!(!degraded.ok);
    assert!(!degraded.reachable);
    assert!(!degraded.credential_available);
    assert_eq!(degraded.endpoint, GITHUB_ENDPOINT);
    assert_eq!(degraded.root, "backups/qmai");
    assert!(!degraded.message.is_empty());
    let journal = fs::read_to_string(tmp.path.join(SYNC_JOURNAL_FILE)).expect("journal");
    assert!(journal.contains("credential_degraded"), "{journal}");

    // github_test degraded path with unwriteable file root returns Err.
    let file_root = tmp.path.join("file-root");
    fs::write(&file_root, b"x").expect("write");
    assert!(github_test(&file_root, &cfg, &cred, false).await.is_err());

    // github_test invalid config returns Err; valid config with absent token returns ok=false.
    assert!(github_test(&tmp.path, &cfg, "nb:webdav:bad", true)
        .await
        .is_err());
    let missing_tok = github_test(&tmp.path, &cfg, &cred, true)
        .await
        .expect("missing token maps to SyncTestResult");
    assert!(!missing_tok.ok);
    assert!(!missing_tok.reachable);
    assert!(missing_tok.credential_available);
    assert!(!missing_tok.message.is_empty());
}

#[test]
fn def_w2_011_classify_contents_404_probe_distinguishes_missing_subdir_from_repo_branch_errors() {
    assert!(classify_contents_404_probe(200, 200, "{}", "{}", "main").is_ok());

    let repo_404 =
        classify_contents_404_probe(404, 200, r#"{"message":"Not Found"}"#, "{}", "main")
            .expect_err("missing or unauthorized private repo must fail");
    assert!(repo_404.contains("status=404"), "{repo_404}");

    let auth_401 =
        classify_contents_404_probe(401, 200, r#"{"message":"Bad credentials"}"#, "{}", "main")
            .expect_err("unauthorized repo must fail");
    assert!(auth_401.contains("status=401"), "{auth_401}");

    let branch_404 = classify_contents_404_probe(
        200,
        404,
        "{}",
        r#"{"message":"Branch not found"}"#,
        "nonexistent-branch",
    )
    .expect_err("missing branch must fail");
    assert!(branch_404.contains("nonexistent-branch"), "{branch_404}");
    assert!(branch_404.contains("status=404"), "{branch_404}");
}

#[tokio::test]
async fn def_w2_011_github_list_verifies_repo_and_branch_before_treating_404_as_empty() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    async fn spawn_mock_github(
        repo_status: u16,
        branch_status: u16,
    ) -> (String, tokio::task::JoinHandle<()>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind loopback");
        let addr = listener.local_addr().expect("local addr");
        let handle = tokio::spawn(async move {
            for _ in 0..4 {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let mut buf = [0u8; 4096];
                let n = stream.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let path = req
                    .lines()
                    .next()
                    .and_then(|line| line.split_whitespace().nth(1))
                    .unwrap_or("");
                let (code, body) = if path.contains("/contents") {
                    (404, r#"{"message":"Not Found"}"#)
                } else if path.contains("/branches/") {
                    (
                        branch_status,
                        if branch_status == 200 {
                            r#"{"name":"main"}"#
                        } else {
                            r#"{"message":"Branch not found"}"#
                        },
                    )
                } else {
                    (
                        repo_status,
                        if repo_status == 200 {
                            r#"{"full_name":"niko-owner/novel_repo.v1"}"#
                        } else {
                            r#"{"message":"Not Found"}"#
                        },
                    )
                };
                let resp = format!(
                    "HTTP/1.1 {code} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes()).await;
            }
        });
        (format!("http://{addr}/repos"), handle)
    }

    let cfg = sample_config();
    let cred = absent_credential_ref();

    // 1) 仓库 404（不存在或私有仓 PAT 缺权限）→ 明确 Err
    let (base_repo_404, h1) = spawn_mock_github(404, 200).await;
    let t1 = GitHubTarget::new(&cfg, &cred)
        .unwrap()
        .with_test_endpoint(base_repo_404, "ghp_test_token");
    let err_repo = t1
        .list("")
        .await
        .expect_err("repo 404 must not return Ok([])");
    assert!(err_repo.contains("status=404"), "{err_repo}");
    h1.abort();

    // 2) 仓库 200 但分支 404 → 明确 Err
    let (base_branch_404, h2) = spawn_mock_github(200, 404).await;
    let t2 = GitHubTarget::new(&cfg, &cred)
        .unwrap()
        .with_test_endpoint(base_branch_404, "ghp_test_token");
    let err_branch = t2
        .list("")
        .await
        .expect_err("branch 404 must not return Ok([])");
    assert!(err_branch.contains("status=404"), "{err_branch}");
    h2.abort();

    // 3) 仓库 200 + 分支 200 + 目标子目录 404 → Ok(vec![])
    let (base_ok, h3) = spawn_mock_github(200, 200).await;
    let t3 = GitHubTarget::new(&cfg, &cred)
        .unwrap()
        .with_test_endpoint(base_ok, "ghp_test_token");
    let listed = t3
        .list("")
        .await
        .expect("reachable repo+branch with missing subdir should return empty");
    assert!(listed.is_empty());
    h3.abort();
}

#[tokio::test]
async fn wave2b_github_full_http_mock_covers_call_list_contents_git_data_get_blob_and_journal() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    struct MockHttpReply {
        status: u16,
        headers: Vec<(&'static str, &'static str)>,
        body: Vec<u8>,
    }

    async fn read_full_http_request(
        stream: &mut tokio::net::TcpStream,
    ) -> (String, String, Vec<u8>) {
        let mut raw = Vec::new();
        let mut chunk = [0u8; 8192];
        let header_end = loop {
            let n =
                tokio::time::timeout(std::time::Duration::from_secs(5), stream.read(&mut chunk))
                    .await
                    .expect("read req timeout")
                    .unwrap_or(0);
            if n == 0 {
                return (String::new(), String::new(), Vec::new());
            }
            raw.extend_from_slice(&chunk[..n]);
            if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                break pos + 4;
            }
        };
        let head = String::from_utf8_lossy(&raw[..header_end]).to_string();
        let content_length = head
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
        while raw.len() < header_end + content_length {
            let n =
                tokio::time::timeout(std::time::Duration::from_secs(5), stream.read(&mut chunk))
                    .await
                    .expect("read body timeout")
                    .unwrap_or(0);
            if n == 0 {
                break;
            }
            raw.extend_from_slice(&chunk[..n]);
        }
        let first_line = head.lines().next().unwrap_or("");
        let mut parts = first_line.split_whitespace();
        let method = parts.next().unwrap_or("").to_string();
        let path = parts.next().unwrap_or("").to_string();
        let body = raw[header_end..raw.len().min(header_end + content_length)].to_vec();
        (method, path, body)
    }

    async fn spawn_router<F>(handler: F) -> (String, tokio::task::JoinHandle<()>)
    where
        F: Fn(String, String, Vec<u8>) -> MockHttpReply + Send + Sync + 'static,
    {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind loopback");
        let addr = listener.local_addr().expect("local addr");
        let handler = std::sync::Arc::new(handler);
        let handle = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let handler = std::sync::Arc::clone(&handler);
                tokio::spawn(async move {
                    let (method, path, body) = read_full_http_request(&mut stream).await;
                    if method.is_empty() {
                        return;
                    }
                    let reply = handler(method, path, body);
                    let mut resp = format!(
                        "HTTP/1.1 {} Test\r\nContent-Length: {}\r\nConnection: close\r\n",
                        reply.status,
                        reply.body.len()
                    );
                    for (k, v) in reply.headers {
                        resp.push_str(&format!("{k}: {v}\r\n"));
                    }
                    resp.push_str("\r\n");
                    let _ = stream.write_all(resp.as_bytes()).await;
                    let _ = stream.write_all(&reply.body).await;
                    let _ = stream.flush().await;
                    let _ = stream.shutdown().await;
                });
            }
        });
        (format!("http://{addr}/repos"), handle)
    }

    fn json_reply(status: u16, value: serde_json::Value) -> MockHttpReply {
        MockHttpReply {
            status,
            headers: vec![("Content-Type", "application/json")],
            body: serde_json::to_vec(&value).expect("encode json"),
        }
    }

    let tmp = TempDirGuard::new("full-mock");
    let cfg = sample_config();
    let cred = absent_credential_ref();

    // 1) append_transport_journal open failure (journal path is a directory)
    let dir_journal = tmp.path.join(SYNC_JOURNAL_FILE);
    fs::create_dir_all(&dir_journal).expect("create journal dir");
    let open_err = append_transport_journal(Some(&tmp.path), "retryable", "ctx", None, "msg")
        .expect_err("journal path as directory must fail");
    assert!(open_err.contains("open journal failed"), "{open_err}");

    let journal_tmp = TempDirGuard::new("full-mock-j");

    // 2) classify_contents_404_probe unexpected 201 status for repo and branch
    let repo_201 =
        classify_contents_404_probe(201, 200, "{}", "{}", "main").expect_err("repo 201 must fail");
    assert!(repo_201.contains("unexpected status 201"), "{repo_201}");
    let branch_201 = classify_contents_404_probe(200, 201, "{}", "{}", "main")
        .expect_err("branch 201 must fail");
    assert!(branch_201.contains("unexpected status 201"), "{branch_201}");

    // 3) Invalid HTTP method & non-UTF-8 response & retryable rate-limit journal & dead port
    let (bad_base, h_bad) = spawn_router(|_m, path, _b| {
        if path.ends_with("/non-utf8") {
            MockHttpReply {
                status: 200,
                headers: vec![],
                body: vec![0xff, 0xfe],
            }
        } else if path.ends_with("/rate-limited") {
            MockHttpReply {
                status: 429,
                headers: vec![
                    ("x-ratelimit-remaining", "0"),
                    ("x-ratelimit-reset", "1735689600"),
                ],
                body: br#"{"message":"too many"}"#.to_vec(),
            }
        } else if path.ends_with("/branches/sync/main-v1")
            || path.ends_with("/branches/sync%2Fmain-v1")
        {
            json_reply(201, serde_json::json!({"name": "sync/main-v1"}))
        } else {
            json_reply(201, serde_json::json!({"full_name": "o/r"}))
        }
    })
    .await;
    let bad_target = GitHubTarget::new(&cfg, &cred)
        .expect("target")
        .with_journal_root(&journal_tmp.path)
        .with_test_endpoint(&bad_base, "ghp_mock_secret")
        .with_retry_policy(RetryPolicy::new(1, 0));
    assert!(bad_target
        .call("BAD METHOD", "/x", None, SYNC_MAX_METADATA_BYTES)
        .await
        .err()
        .expect("invalid method")
        .contains("method is invalid"));
    assert!(bad_target
        .call("GET", "/non-utf8", None, SYNC_MAX_METADATA_BYTES)
        .await
        .err()
        .expect("non-utf8")
        .contains("not UTF-8"));
    let rl_resp = bad_target
        .call("GET", "/rate-limited", None, SYNC_MAX_METADATA_BYTES)
        .await
        .expect("rate limit resp");
    assert_eq!(rl_resp.rate_limit_remaining.as_deref(), Some("0"));
    assert_eq!(rl_resp.rate_limit_reset.as_deref(), Some("1735689600"));
    assert!(bad_target
        .ensure_success(&rl_resp, "rate test")
        .await
        .is_err());
    let journal_raw =
        fs::read_to_string(journal_tmp.path.join(SYNC_JOURNAL_FILE)).expect("journal written");
    assert!(journal_raw.contains("1735689600"), "{journal_raw}");
    assert!(bad_target
        .verify_repo_and_branch_reachable("sub")
        .await
        .expect_err("repo 201")
        .contains("unexpected status 201"));
    h_bad.abort();

    // branch 201 while repo is 200
    let (br201_base, h_br201) = spawn_router(|_m, path, _b| {
        if path.contains("/branches/") {
            json_reply(201, serde_json::json!({"name": "sync/main-v1"}))
        } else {
            json_reply(200, serde_json::json!({"full_name": "o/r"}))
        }
    })
    .await;
    let br201_target = GitHubTarget::new(&cfg, &cred)
        .expect("target")
        .with_test_endpoint(&br201_base, "ghp_mock_secret");
    assert!(br201_target
        .verify_repo_and_branch_reachable("sub")
        .await
        .expect_err("branch 201")
        .contains("unexpected status 201"));
    h_br201.abort();

    // 4) Full happy-path + edge-path mock covering list / contents_sha / put_via_contents /
    //    put_via_git_data / get / get_blob / verify_manifest_write_back / github_test
    let manifest_ok = serde_json::json!({
        "schema_version": 1,
        "id": "demo",
        "version": "1",
        "created_at": "2026-01-01T00:00:00Z",
        "blocks": [],
        "content_digest": "a".repeat(64),
    });
    let manifest_ok_bytes = serde_json::to_vec(&manifest_ok).expect("manifest bytes");
    let manifest_ok_b64 = base64_encode(&manifest_ok_bytes);
    let inline_b64 = base64_encode(b"inline-hello");
    let blob_b64 = base64_encode(b"blob-fallback-bytes");

    let (ok_base, h_ok) = spawn_router(move |method, path, body| {
        if method == "GET" && path.contains("/contents/backups/qmai/not-dir") {
            return json_reply(200, serde_json::json!({"type": "file", "sha": "abc"}));
        }
        if method == "GET" && path.contains("/contents/backups/qmai/sub") {
            return json_reply(
                200,
                serde_json::json!([
                    {"path": "backups/qmai/sub/a.bin", "type": "file"},
                    {"path": "backups/qmai/sub/a.bin", "type": "file"},
                    {"path": "outside/skip.bin", "type": "file"},
                    {"path": "backups/qmai/", "type": "file"}
                ]),
            );
        }
        if method == "GET" && path.contains("/contents/backups/qmai/deep") {
            let depth = path.matches("/lvl").count();
            return json_reply(
                200,
                serde_json::json!([
                    {"path": format!("backups/qmai/deep{}/lvl", "/lvl".repeat(depth)), "type": "dir"}
                ]),
            );
        }
        if method == "GET" && path.contains("/contents/backups/qmai/inline") {
            return json_reply(
                200,
                serde_json::json!({"content": format!("{inline_b64}\n"), "sha": "s1"}),
            );
        }
        if method == "GET" && path.contains("/contents/backups/qmai/big-ref") {
            return json_reply(200, serde_json::json!({"content": "  \n ", "sha": "blob-ok"}));
        }
        if method == "GET" && path.contains("/contents/backups/qmai/no-content-no-sha") {
            return json_reply(200, serde_json::json!({"encoding": "none"}));
        }
        if method == "GET" && path.contains("/contents/backups/qmai/sha-404") {
            return json_reply(404, serde_json::json!({"message": "Not Found"}));
        }
        if method == "GET" && path.contains("/contents/backups/qmai/sha-200") {
            return json_reply(200, serde_json::json!({"sha": "existing-sha-1"}));
        }
        if method == "GET" && path.contains("/contents/backups/qmai/sha-none") {
            return json_reply(200, serde_json::json!({"name": "no-sha"}));
        }
        if method == "GET" && path.contains("/contents/backups/qmai/sha-500") {
            return json_reply(500, serde_json::json!({"message": "boom"}));
        }
        if method == "GET" && path.contains("/contents/backups/qmai/demo/rev-1/manifest.json") {
            return json_reply(
                200,
                serde_json::json!({"content": manifest_ok_b64, "sha": "m-sha"}),
            );
        }
        if method == "PUT" && path.contains("/contents/backups/qmai/") {
            let parsed: serde_json::Value = serde_json::from_slice(&body).unwrap_or_default();
            let has_sha = parsed.get("sha").and_then(|v| v.as_str()).is_some();
            return json_reply(
                200,
                serde_json::json!({"content": {"sha": if has_sha { "updated" } else { "created" }}}),
            );
        }
        if method == "GET" && path.contains("/contents/backups/qmai?") {
            return json_reply(
                200,
                serde_json::json!([
                    {"path": "backups/qmai/root.bin", "type": "file"},
                    {"path": "backups/qmai/sub", "type": "dir"}
                ]),
            );
        }
        if method == "GET" && path.contains("/git/blobs/blob-ok") {
            return json_reply(200, serde_json::json!({"content": format!("{blob_b64}\n")}));
        }
        if method == "GET" && path.contains("/git/blobs/blob-no-content") {
            return json_reply(200, serde_json::json!({"sha": "x"}));
        }
        if method == "GET" && path.contains("/git/blobs/blob-bad-b64") {
            return json_reply(200, serde_json::json!({"content": "!!!invalid!!!"}));
        }
        if method == "POST" && path.ends_with("/git/blobs") {
            return json_reply(201, serde_json::json!({"sha": "new-blob-sha"}));
        }
        if method == "GET" && path.contains("/git/ref/heads/") {
            return json_reply(200, serde_json::json!({"object": {"sha": "head-commit-sha"}}));
        }
        if method == "GET" && path.ends_with("/git/commits/head-commit-sha") {
            return json_reply(200, serde_json::json!({"tree": {"sha": "base-tree-sha"}}));
        }
        if method == "POST" && path.ends_with("/git/trees") {
            return json_reply(201, serde_json::json!({"sha": "new-tree-sha"}));
        }
        if method == "POST" && path.ends_with("/git/commits") {
            return json_reply(201, serde_json::json!({"sha": "new-commit-sha"}));
        }
        if method == "PATCH" && path.contains("/git/refs/heads/") {
            return json_reply(200, serde_json::json!({"ref": "refs/heads/sync/main-v1"}));
        }
        json_reply(404, serde_json::json!({"message": format!("unhandled {method} {path}")}))
    })
    .await;

    let ok_target = GitHubTarget::new(&cfg, &cred)
        .expect("target")
        .with_test_endpoint(&ok_base, "ghp_mock_secret")
        .with_retry_policy(RetryPolicy::new(1, 0));

    // list happy path (dir recursion, dedup, sort, skip outside prefix & empty key)
    let listed = ok_target.list("").await.expect("list ok");
    assert_eq!(
        listed,
        vec!["root.bin".to_string(), "sub/a.bin".to_string()]
    );
    // list non-directory JSON error
    assert!(ok_target
        .list("not-dir")
        .await
        .expect_err("non-array list")
        .contains("is not a directory"));
    // list max depth exceeded
    assert!(ok_target
        .list("deep")
        .await
        .expect_err("depth exceeded")
        .contains("exceeded depth"));

    // contents_sha branches
    assert_eq!(
        ok_target
            .contents_sha("backups/qmai/sha-404", "sha-404")
            .await
            .expect("404 sha"),
        None
    );
    assert_eq!(
        ok_target
            .contents_sha("backups/qmai/sha-200", "sha-200")
            .await
            .expect("200 sha"),
        Some("existing-sha-1".to_string())
    );
    assert_eq!(
        ok_target
            .contents_sha("backups/qmai/sha-none", "sha-none")
            .await
            .expect("no sha"),
        None
    );
    assert!(ok_target
        .contents_sha("backups/qmai/sha-500", "sha-500")
        .await
        .is_err());

    // put_via_contents (create without sha + update with sha)
    ok_target
        .put_via_contents("sha-404", b"new-body")
        .await
        .expect("put create");
    ok_target
        .put_via_contents("sha-200", b"upd-body")
        .await
        .expect("put update");

    // verify_manifest_write_back (non-manifest no-op + match + mismatch)
    ok_target
        .verify_manifest_write_back("demo/rev-1/blocks/abcd", b"ignored")
        .await
        .expect("non-manifest ok");
    ok_target
        .verify_manifest_write_back("demo/rev-1/manifest.json", &manifest_ok_bytes)
        .await
        .expect("manifest digest match");
    let mut tampered = manifest_ok.clone();
    tampered["content_digest"] = serde_json::Value::String("b".repeat(64));
    assert!(ok_target
        .verify_manifest_write_back(
            "demo/rev-1/manifest.json",
            &serde_json::to_vec(&tampered).expect("tampered")
        )
        .await
        .expect_err("digest mismatch")
        .contains("mismatch"));

    // get (root empty key err, inline base64, empty content -> get_blob, missing content & sha)
    let root_target = GitHubTarget::new(
        &GitHubConfig {
            path_prefix: String::new(),
            ..cfg.clone()
        },
        &cred,
    )
    .expect("root target")
    .with_test_endpoint(&ok_base, "ghp_mock_secret");
    assert!(root_target
        .get("")
        .await
        .expect_err("empty key")
        .contains("requires an object key"));
    assert_eq!(
        ok_target.get("inline").await.expect("inline"),
        b"inline-hello"
    );
    assert_eq!(
        ok_target.get("big-ref").await.expect("blob fallback"),
        b"blob-fallback-bytes"
    );
    assert!(ok_target
        .get("no-content-no-sha")
        .await
        .expect_err("no content or sha")
        .contains("neither content nor sha"));

    // get_blob errors
    assert!(ok_target
        .get_blob("blob-no-content")
        .await
        .expect_err("blob no content")
        .contains("has no content"));
    assert!(ok_target
        .get_blob("blob-bad-b64")
        .await
        .expect_err("blob bad b64")
        .contains("base64 decode failed"));

    // put_via_git_data full 6-step flow
    ok_target
        .put_via_git_data("demo/rev-1/blocks/big", b"payload-via-git-data")
        .await
        .expect("git data put");
    // put via SyncTarget::put (ContentsApi path)
    ok_target
        .put("sha-404", b"small-via-trait")
        .await
        .expect("put small via trait");
    h_ok.abort();

    // put_via_git_data missing object.sha and tree.sha errors
    let (bad_ref_base, h_bad_ref) = spawn_router(|method, path, _b| {
        if method == "POST" && path.ends_with("/git/blobs") {
            return json_reply(201, serde_json::json!({"sha": "b1"}));
        }
        if method == "GET" && path.contains("/git/ref/heads/") {
            return json_reply(200, serde_json::json!({"object": {}}));
        }
        json_reply(404, serde_json::json!({}))
    })
    .await;
    let bad_ref_target = GitHubTarget::new(&cfg, &cred)
        .expect("target")
        .with_test_endpoint(&bad_ref_base, "ghp_mock_secret");
    assert!(bad_ref_target
        .put_via_git_data("demo/rev-1/blocks/big", b"x")
        .await
        .expect_err("missing object sha")
        .contains("no object sha"));
    h_bad_ref.abort();

    let (bad_tree_base, h_bad_tree) = spawn_router(|method, path, _b| {
        if method == "POST" && path.ends_with("/git/blobs") {
            return json_reply(201, serde_json::json!({"sha": "b1"}));
        }
        if method == "GET" && path.contains("/git/ref/heads/") {
            return json_reply(200, serde_json::json!({"object": {"sha": "c1"}}));
        }
        if method == "GET" && path.ends_with("/git/commits/c1") {
            return json_reply(200, serde_json::json!({"tree": {}}));
        }
        json_reply(404, serde_json::json!({}))
    })
    .await;
    let bad_tree_target = GitHubTarget::new(&cfg, &cred)
        .expect("target")
        .with_test_endpoint(&bad_tree_base, "ghp_mock_secret");
    assert!(bad_tree_target
        .put_via_git_data("demo/rev-1/blocks/big", b"x")
        .await
        .expect_err("missing tree sha")
        .contains("no tree sha"));
    h_bad_tree.abort();
}

#[tokio::test]
async fn w3b_github_error_propagation_dead_port_and_git_data_failures() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    async fn spawn_gh_err_mock(
        handler: impl Fn(&str, &str) -> (u16, &'static str, String) + Send + Sync + 'static,
    ) -> (String, tokio::task::JoinHandle<()>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let handler = std::sync::Arc::new(handler);
        let handle = tokio::spawn(async move {
            loop {
                let Ok((mut s, _)) = listener.accept().await else {
                    break;
                };
                let h = std::sync::Arc::clone(&handler);
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let n = s.read(&mut buf).await.unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let mut parts = req.lines().next().unwrap_or("").split_whitespace();
                    let m = parts.next().unwrap_or("");
                    let p = parts.next().unwrap_or("");
                    let (code, ct, body) = h(m, p);
                    let len = if p.contains("/oversized") {
                        SYNC_MAX_METADATA_BYTES + 1
                    } else {
                        body.len()
                    };
                    let resp = format!(
                        "HTTP/1.1 {code} T\r\nContent-Type: {ct}\r\nContent-Length: {len}\r\nConnection: close\r\n\r\n{body}"
                    );
                    let _ = s.write_all(resp.as_bytes()).await;
                    let _ = s.shutdown().await;
                });
            }
        });
        (format!("http://{addr}/repos"), handle)
    }

    let cfg = sample_config();
    let cred = absent_credential_ref();

    // 1) Dead loopback port covers request.send() error mapping and verify_repo_and_branch_reachable
    let dead_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let dead_addr = dead_listener.local_addr().unwrap();
    drop(dead_listener);
    let dead_target = GitHubTarget::new(&cfg, &cred)
        .unwrap()
        .with_test_endpoint(format!("http://{dead_addr}/repos"), "ghp_tok")
        .with_retry_policy(RetryPolicy::new(3, 0));
    let send_err = dead_target
        .call("GET", "", None, SYNC_MAX_METADATA_BYTES)
        .await
        .err()
        .expect("dead port must fail");
    assert!(send_err.contains("failed"), "{send_err}");
    assert!(dead_target
        .verify_repo_and_branch_reachable("x")
        .await
        .is_err());

    // 2) Mock error matrix covering oversized, non-JSON, 500, bad base64, and second 404 skip
    let (err_base, h_err) = spawn_gh_err_mock(|m, p| {
        if p.contains("/oversized") {
            return (200, "application/json", String::new());
        }
        if p.contains("/bad-json") {
            return (200, "application/json", "not-json".to_string());
        }
        if p.contains("/bad-b64") {
            return (200, "application/json", r#"{"content":"!!!bad!!!"}"#.to_string());
        }
        if p.contains("/s500") {
            return (500, "application/json", r#"{"message":"err"}"#.to_string());
        }
        if p.contains("/two404") || p.contains("/miss-a") || p.contains("/miss-b") {
            if p.contains("/two404") {
                return (
                    200,
                    "application/json",
                    r#"[{"path":"backups/qmai/miss-a","type":"dir"},{"path":"backups/qmai/miss-b","type":"dir"}]"#.to_string(),
                );
            }
            return (404, "application/json", "{}".to_string());
        }
        if p.contains("/branches/") {
            return (200, "application/json", r#"{"name":"sync/main-v1"}"#.to_string());
        }
        if m == "GET" && p.ends_with("/novel_repo.v1") {
            return (200, "application/json", r#"{"full_name":"o/r"}"#.to_string());
        }
        if p.ends_with("/git/blobs") {
            return (201, "application/json", r#"{"bad":1}"#.to_string());
        }
        (500, "application/json", "{}".to_string())
    })
    .await;
    let err_t = GitHubTarget::new(&cfg, &cred)
        .unwrap()
        .with_test_endpoint(&err_base, "ghp_tok")
        .with_retry_policy(RetryPolicy::new(1, 0));
    assert!(err_t
        .call("GET", "/oversized", None, SYNC_MAX_METADATA_BYTES)
        .await
        .is_err());
    assert!(err_t
        .get_json("/s500", "ctx", SYNC_MAX_METADATA_BYTES)
        .await
        .is_err());
    assert!(err_t
        .post_json("/s500", serde_json::json!({}), "ctx")
        .await
        .is_err());
    assert!(err_t
        .patch_json("/s500", serde_json::json!({}), "ctx")
        .await
        .is_err());
    assert!(err_t
        .contents_sha("backups/qmai/bad-json", "k")
        .await
        .is_err());
    assert!(err_t.put_via_contents("s500", b"x").await.is_err());
    assert!(err_t.list("s500").await.is_err());
    assert!(err_t.list("bad-json").await.is_err());
    assert!(err_t.list("two404").await.unwrap().is_empty());
    assert!(err_t.get("s500").await.is_err());
    assert!(err_t.get("bad-json").await.is_err());
    assert!(err_t.get("bad-b64").await.is_err());
    assert!(err_t.put_via_git_data("demo/big", b"x").await.is_err());
    h_err.abort();
}
