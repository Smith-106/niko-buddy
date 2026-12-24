// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use std::collections::VecDeque;
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

type MockResp = (u16, Vec<(&'static str, &'static str)>, Vec<u8>);

fn spawn_http_sequence(responses: Vec<MockResp>) -> String {
    let std_listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind loopback");
    std_listener.set_nonblocking(true).expect("nonblocking");
    let addr = std_listener.local_addr().expect("local addr");
    let queue = Arc::new(Mutex::new(VecDeque::from(responses)));
    tauri::async_runtime::spawn(async move {
        let listener = TcpListener::from_std(std_listener).expect("tokio listener");
        loop {
            let next = queue.lock().unwrap().pop_front();
            let Some((status, headers, body)) = next else {
                break;
            };
            if let Ok((mut stream, _)) = listener.accept().await {
                let mut buf = [0u8; 8192];
                let _ = stream.read(&mut buf).await;
                let mut head = format!(
                    "HTTP/1.1 {status} Status\r\nContent-Type: application/json\r\nContent-Length: {}\r\n",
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
        }
    });
    format!("http://{addr}")
}

fn gh_cfg() -> GitHubConfig {
    GitHubConfig {
        owner: "o".to_string(),
        repo: "r".to_string(),
        branch: "main".to_string(),
        path_prefix: "backup".to_string(),
    }
}

#[test]
fn w3c3_github_git_data_and_contents_failure_matrix() {
    tauri::async_runtime::block_on(async {
        // 1) put_via_contents: sha 读取 500 失败
        let u_sha_err = spawn_http_sequence(vec![(500, vec![], br#"{"message":"boom"}"#.to_vec())]);
        let t_sha = GitHubTarget::new(&gh_cfg(), "nb:github:a")
            .unwrap()
            .with_test_endpoint(u_sha_err, "tok")
            .with_retry_policy(RetryPolicy::new(1, 0));
        assert!(t_sha
            .put("m/rev-1/blocks/a", b"abc")
            .await
            .unwrap_err()
            .contains("status=500"));

        // 2) put_via_git_data: blob 500 / blob 缺 sha / tree 缺 sha / commit 缺 sha
        for (responses, needle) in [
            (vec![(500, vec![], br#"{}"#.to_vec())], "status=500"),
            (vec![(201, vec![], br#"{}"#.to_vec())], "no 'sha'"),
            (
                vec![
                    (201, vec![], br#"{"sha":"b1"}"#.to_vec()),
                    (200, vec![], br#"{"object":{"sha":"h1"}}"#.to_vec()),
                    (200, vec![], br#"{"tree":{"sha":"t0"}}"#.to_vec()),
                    (201, vec![], br#"{}"#.to_vec()),
                ],
                "no 'sha'",
            ),
            (
                vec![
                    (201, vec![], br#"{"sha":"b1"}"#.to_vec()),
                    (200, vec![], br#"{"object":{"sha":"h1"}}"#.to_vec()),
                    (200, vec![], br#"{"tree":{"sha":"t0"}}"#.to_vec()),
                    (201, vec![], br#"{"sha":"t1"}"#.to_vec()),
                    (201, vec![], br#"{}"#.to_vec()),
                ],
                "no 'sha'",
            ),
        ] {
            let url = spawn_http_sequence(responses);
            let target = GitHubTarget::new(&gh_cfg(), "nb:github:a")
                .unwrap()
                .with_test_endpoint(url, "tok")
                .with_retry_policy(RetryPolicy::new(1, 0));
            let err = target
                .put_via_git_data("m/rev-1/blocks/big", b"payload")
                .await
                .unwrap_err();
            assert!(err.contains(needle), "expected {needle} in {err}");
        }

        // 3) manifest 写后读回 digest 不匹配
        let written = br#"{"content_digest":"sha256:expected"}"#;
        let mismatched = base64_encode(br#"{"content_digest":"sha256:actual"}"#);
        let u_mismatch = spawn_http_sequence(vec![
            (404, vec![], br#"{}"#.to_vec()),
            (201, vec![], br#"{"content":{"sha":"s1"}}"#.to_vec()),
            (
                200,
                vec![],
                serde_json::json!({ "content": mismatched })
                    .to_string()
                    .into_bytes(),
            ),
        ]);
        let t_mismatch = GitHubTarget::new(&gh_cfg(), "nb:github:a")
            .unwrap()
            .with_test_endpoint(u_mismatch, "tok");
        let err_mm = t_mismatch
            .put("m/rev-1/manifest.json", written)
            .await
            .unwrap_err();
        assert!(err_mm.contains("mismatch"), "got: {err_mm}");
    });
}

#[test]
fn w3c3_github_list_get_probe_and_journal_error_paths() {
    let base = std::env::temp_dir().join(format!(
        "nb-gh-w3c3-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    fs::create_dir_all(&base).unwrap();

    // append_transport_journal: None no-op + journal 路径被目录占用返回 Err
    assert!(append_transport_journal(None, "retryable", "ctx", None, "msg").is_ok());
    let bad_proj = base.join("bad_proj");
    fs::create_dir_all(bad_proj.join(SYNC_JOURNAL_FILE)).unwrap();
    assert!(append_transport_journal(Some(&bad_proj), "retryable", "ctx", None, "msg").is_err());

    // classify_contents_404_probe 全部异常分支
    assert!(classify_contents_404_probe(403, 200, "{}", "{}", "main").is_err());
    assert!(classify_contents_404_probe(201, 200, "{}", "{}", "main")
        .unwrap_err()
        .contains("unexpected status 201"));
    assert!(classify_contents_404_probe(200, 404, "{}", "{}", "main").is_err());
    assert!(classify_contents_404_probe(200, 204, "{}", "{}", "main")
        .unwrap_err()
        .contains("unexpected status 204"));
    assert!(classify_contents_404_probe(200, 200, "{}", "{}", "main").is_ok());

    tauri::async_runtime::block_on(async {
        // list: 递归目录 + 过滤前缀外项 + 跳过空键
        let u_list = spawn_http_sequence(vec![
            (
                200,
                vec![],
                serde_json::json!([
                    { "path": "backup/dir1", "type": "dir" },
                    { "path": "other/ignore.bin", "type": "file" },
                    { "path": "backup/", "type": "file" },
                    { "path": "backup/root.bin", "type": "file" }
                ])
                .to_string()
                .into_bytes(),
            ),
            (
                200,
                vec![],
                serde_json::json!([
                    { "path": "backup/dir1/leaf.bin", "type": "file" }
                ])
                .to_string()
                .into_bytes(),
            ),
        ]);
        let t_list = GitHubTarget::new(&gh_cfg(), "nb:github:a")
            .unwrap()
            .with_test_endpoint(u_list, "tok");
        assert_eq!(
            t_list.list("").await.unwrap(),
            vec!["dir1/leaf.bin", "root.bin"]
        );

        // list: 404 probe repo 403 / branch 404
        let u_probe_repo = spawn_http_sequence(vec![
            (404, vec![], br#"{}"#.to_vec()),
            (403, vec![], br#"{"message":"forbidden"}"#.to_vec()),
        ]);
        let t_pr = GitHubTarget::new(&gh_cfg(), "nb:github:a")
            .unwrap()
            .with_test_endpoint(u_probe_repo, "tok");
        assert!(t_pr.list("x").await.unwrap_err().contains("status=403"));

        let u_probe_br = spawn_http_sequence(vec![
            (404, vec![], br#"{}"#.to_vec()),
            (200, vec![], br#"{"id":1}"#.to_vec()),
            (404, vec![], br#"{"message":"no branch"}"#.to_vec()),
        ]);
        let t_pb = GitHubTarget::new(&gh_cfg(), "nb:github:a")
            .unwrap()
            .with_test_endpoint(u_probe_br, "tok");
        assert!(t_pb.list("x").await.unwrap_err().contains("status=404"));

        // get: 空键（无 path_prefix） / 非法 base64 / 404
        let root_cfg = GitHubConfig {
            path_prefix: String::new(),
            ..gh_cfg()
        };
        let t_empty = GitHubTarget::new(&root_cfg, "nb:github:a")
            .unwrap()
            .with_test_endpoint("http://127.0.0.1:1", "tok");
        assert!(t_empty
            .get("")
            .await
            .unwrap_err()
            .contains("requires an object key"));

        let u_b64 = spawn_http_sequence(vec![(
            200,
            vec![],
            br#"{"content":"!!!not-base64!!!"}"#.to_vec(),
        )]);
        let t_b64 = GitHubTarget::new(&gh_cfg(), "nb:github:a")
            .unwrap()
            .with_test_endpoint(u_b64, "tok");
        assert!(t_b64
            .get("m/rev-1/blocks/a")
            .await
            .unwrap_err()
            .contains("base64"));

        // github_test(credential_available = false) 但 journal 不可写 -> 返回 Err
        assert!(github_test(&bad_proj, &gh_cfg(), "nb:github:a", false)
            .await
            .is_err());

        // validate_github_config 非法分支 / owner / credential_ref
        let mut bad_branch = gh_cfg();
        bad_branch.branch = "main..bad".to_string();
        assert!(validate_github_config(&bad_branch, "nb:github:a").is_err());
        assert!(validate_github_config(&gh_cfg(), "nb:webdav:wrong").is_err());
    });

    let _ = fs::remove_dir_all(&base);
}

#[test]
fn w3c4_github_transport_journal_success_retryable_and_git_data_edges() {
    let base = std::env::temp_dir().join(format!(
        "nb-gh-w3c4-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    let proj = base.join("proj");
    fs::create_dir_all(&proj).unwrap();

    // 1) append_transport_journal creates missing .novel parent dir and appends cleanly
    append_transport_journal(Some(&proj), "retryable", "sync_test", Some("999"), "msg-1")
        .expect("journal create and append");
    append_transport_journal(Some(&proj), "skip", "sync_test", None, "msg-2")
        .expect("journal second append");
    let raw = fs::read_to_string(proj.join(SYNC_JOURNAL_FILE)).unwrap();
    let lines: Vec<&str> = raw.lines().collect();
    assert_eq!(lines.len(), 2);
    assert!(lines[0].contains("msg-1"));
    assert!(lines[1].contains("msg-2"));

    tauri::async_runtime::block_on(async {
        // 2) ensure_success on retryable 429 writes transport journal without leaking token
        let u_429 = spawn_http_sequence(vec![(
            429,
            vec![
                ("x-ratelimit-remaining", "0"),
                ("x-ratelimit-reset", "12345"),
            ],
            br#"{"message":"API rate limit exceeded"}"#.to_vec(),
        )]);
        let t_429 = GitHubTarget::new(&gh_cfg(), "nb:github:a")
            .unwrap()
            .with_journal_root(&proj)
            .with_test_endpoint(u_429, "secret-token-should-not-leak")
            .with_retry_policy(RetryPolicy::new(1, 0));
        let err_429 = t_429.list("").await.unwrap_err();
        assert!(err_429.contains("status=429"), "got: {err_429}");
        assert!(err_429.contains("12345"), "got: {err_429}");
        assert!(!err_429.contains("secret-token-should-not-leak"));

        // 3) list: non-array JSON response and exceeding max directory depth
        let u_non_arr = spawn_http_sequence(vec![(200, vec![], br#"{"not":"array"}"#.to_vec())]);
        let t_na = GitHubTarget::new(&gh_cfg(), "nb:github:a")
            .unwrap()
            .with_test_endpoint(u_non_arr, "tok");
        assert!(t_na
            .list("")
            .await
            .unwrap_err()
            .contains("is not a directory"));

        let mut depth_resps = Vec::new();
        for d in 0..=(GITHUB_LIST_MAX_DEPTH + 1) {
            let child = format!(
                "backup/{}",
                (0..=d)
                    .map(|i| format!("d{i}"))
                    .collect::<Vec<_>>()
                    .join("/")
            );
            depth_resps.push((
                200,
                vec![],
                serde_json::json!([{ "path": child, "type": "dir" }])
                    .to_string()
                    .into_bytes(),
            ));
        }
        let u_depth = spawn_http_sequence(depth_resps);
        let t_depth = GitHubTarget::new(&gh_cfg(), "nb:github:a")
            .unwrap()
            .with_test_endpoint(u_depth, "tok");
        assert!(t_depth
            .list("")
            .await
            .unwrap_err()
            .contains("exceeded depth"));

        // 4) get: empty content falls through to get_blob (ok and missing content); missing sha errs
        let blob_b64 = base64_encode(b"blob-data");
        let u_blob = spawn_http_sequence(vec![
            (200, vec![], br#"{"content":"","sha":"abc123"}"#.to_vec()),
            (
                200,
                vec![],
                serde_json::json!({ "content": blob_b64 })
                    .to_string()
                    .into_bytes(),
            ),
        ]);
        let t_blob = GitHubTarget::new(&gh_cfg(), "nb:github:a")
            .unwrap()
            .with_test_endpoint(u_blob, "tok");
        assert_eq!(
            t_blob.get("m/rev-1/blocks/big").await.unwrap(),
            b"blob-data"
        );

        let u_no_sha = spawn_http_sequence(vec![(200, vec![], br#"{"content":""}"#.to_vec())]);
        let t_ns = GitHubTarget::new(&gh_cfg(), "nb:github:a")
            .unwrap()
            .with_test_endpoint(u_no_sha, "tok");
        assert!(t_ns
            .get("m/rev-1/blocks/big")
            .await
            .unwrap_err()
            .contains("neither content nor sha"));

        // 5) put_via_git_data: missing object.sha and missing tree.sha
        for (resps, needle) in [
            (
                vec![
                    (201, vec![], br#"{"sha":"b1"}"#.to_vec()),
                    (200, vec![], br#"{}"#.to_vec()),
                ],
                "no object sha",
            ),
            (
                vec![
                    (201, vec![], br#"{"sha":"b1"}"#.to_vec()),
                    (200, vec![], br#"{"object":{"sha":"h1"}}"#.to_vec()),
                    (200, vec![], br#"{}"#.to_vec()),
                ],
                "no tree sha",
            ),
        ] {
            let url = spawn_http_sequence(resps);
            let t = GitHubTarget::new(&gh_cfg(), "nb:github:a")
                .unwrap()
                .with_test_endpoint(url, "tok");
            let err = t
                .put_via_git_data("m/rev-1/blocks/big", b"payload")
                .await
                .unwrap_err();
            assert!(err.contains(needle), "expected {needle} in {err}");
        }
    });

    let _ = fs::remove_dir_all(&base);
}
