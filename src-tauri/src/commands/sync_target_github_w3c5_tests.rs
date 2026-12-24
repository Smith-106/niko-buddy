// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use std::path::PathBuf;
use tokio::net::TcpListener;

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "nb-gh-w3c5-{tag}-{}-{}",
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

fn gh_cfg() -> GitHubConfig {
    GitHubConfig {
        owner: "o".to_string(),
        repo: "r".to_string(),
        branch: "main".to_string(),
        path_prefix: "backup".to_string(),
    }
}

fn spawn_eof_after_ok_count(ok_responses: Vec<(u16, Vec<u8>)>) -> String {
    let std_listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind loopback");
    std_listener.set_nonblocking(true).expect("nonblocking");
    let addr = std_listener.local_addr().expect("local addr");
    tauri::async_runtime::spawn(async move {
        let listener = TcpListener::from_std(std_listener).expect("tokio listener");
        for (status, body) in ok_responses {
            if let Ok((mut stream, _)) = listener.accept().await {
                use tokio::io::{AsyncReadExt, AsyncWriteExt};
                let mut buf = [0u8; 4096];
                let _ = stream.read(&mut buf).await;
                let head = format!(
                    "HTTP/1.1 {status} Status\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                let _ = stream.write_all(head.as_bytes()).await;
                let _ = stream.write_all(&body).await;
                let _ = stream.shutdown().await;
            }
        }
        // Final accept closes immediately without writing any HTTP response -> transport error
        if let Ok((stream, _)) = listener.accept().await {
            drop(stream);
        }
    });
    format!("http://{addr}")
}

#[test]
fn w3c5_append_transport_journal_fails_when_novel_is_file() {
    let tmp = TempDirGuard::new("journal-file");
    fs::write(tmp.0.join(".novel"), b"not-a-dir").unwrap();
    let err = append_transport_journal(Some(&tmp.0), "retryable", "ctx", None, "msg")
        .expect_err("create_dir_all on regular file must fail");
    assert!(
        err.contains("create journal dir failed"),
        "unexpected error: {err}"
    );
}

#[test]
fn w3c5_resolve_github_token_with_covers_all_branches() {
    let degraded = resolve_github_token_with("nb:github:a", false, |_, _| {
        panic!("must not read secret when store unavailable")
    })
    .expect_err("degraded store must fail");
    assert!(!degraded.is_empty());

    let read_err =
        resolve_github_token_with("nb:github:a", true, |_, _| Err("keyring boom".to_string()))
            .expect_err("read error must propagate");
    assert_eq!(read_err, "keyring boom");

    let empty = resolve_github_token_with("nb:github:a", true, |_, _| Ok("   \t\n".to_string()))
        .expect_err("whitespace-only token must fail");
    assert!(empty.contains("empty"), "unexpected error: {empty}");

    let ok = resolve_github_token_with("nb:github:a", true, |_, _| Ok("  ghp_ok  ".to_string()))
        .expect("trimmed token should succeed");
    assert_eq!(ok, "ghp_ok");
}

#[test]
fn w3c5_decode_github_blob_bounded_and_finish_github_test() {
    let encoded = base64_encode(b"0123456789");
    assert_eq!(
        decode_github_blob_bounded(&encoded, "github blob abc", 10).unwrap(),
        b"0123456789"
    );
    let err = decode_github_blob_bounded(&encoded, "github blob abc", 4)
        .expect_err("oversize blob must fail");
    assert!(err.contains("exceeds 4 bytes"), "unexpected error: {err}");

    let base = SyncTestResult {
        ok: false,
        endpoint: GITHUB_ENDPOINT.to_string(),
        root: "backup".to_string(),
        credential_available: true,
        reachable: false,
        object_count: 0,
        message: String::new(),
    };
    let ok_res = finish_github_test(base.clone(), Ok(vec!["a".to_string(), "b".to_string()]));
    assert!(ok_res.ok);
    assert!(ok_res.reachable);
    assert_eq!(ok_res.object_count, 2);
    assert!(ok_res.message.contains("reachable"));

    let err_res = finish_github_test(base, Err("unreachable".to_string()));
    assert!(!err_res.ok);
    assert!(!err_res.reachable);
    assert_eq!(err_res.object_count, 0);
    assert_eq!(err_res.message, "unreachable");
}

#[tokio::test]
async fn w3c5_github_transport_eof_errors_across_contents_git_data_and_probe() {
    // 1) put_via_contents PUT call fails with EOF (L660)
    let u_contents = spawn_eof_after_ok_count(vec![(404, br#"{}"#.to_vec())]);
    let t_contents = GitHubTarget::new(&gh_cfg(), "nb:github:a")
        .unwrap()
        .with_test_endpoint(u_contents, "tok")
        .with_retry_policy(RetryPolicy::new(1, 0));
    assert!(t_contents.put_via_contents("k", b"v").await.is_err());

    // 2) put_via_git_data fails at steps 1, 2, 3, 4, 5 (L687/L701/L723/L736)
    let blob_ok = (201, br#"{"sha":"b1"}"#.to_vec());
    let ref_ok = (200, br#"{"object":{"sha":"h1"}}"#.to_vec());
    let commit_ok = (200, br#"{"tree":{"sha":"t0"}}"#.to_vec());
    let tree_ok = (201, br#"{"sha":"t1"}"#.to_vec());
    let new_commit_ok = (201, br#"{"sha":"c2"}"#.to_vec());

    for steps in [
        vec![blob_ok.clone()],
        vec![blob_ok.clone(), ref_ok.clone()],
        vec![blob_ok.clone(), ref_ok.clone(), commit_ok.clone()],
        vec![
            blob_ok.clone(),
            ref_ok.clone(),
            commit_ok.clone(),
            tree_ok.clone(),
        ],
        vec![blob_ok, ref_ok, commit_ok, tree_ok, new_commit_ok],
    ] {
        let url = spawn_eof_after_ok_count(steps);
        let target = GitHubTarget::new(&gh_cfg(), "nb:github:a")
            .unwrap()
            .with_test_endpoint(url, "tok")
            .with_retry_policy(RetryPolicy::new(1, 0));
        assert!(target.put_via_git_data("k", b"payload").await.is_err());
    }

    // 3) verify_repo_and_branch_reachable fails on branch GET EOF (L797)
    let u_probe = spawn_eof_after_ok_count(vec![(200, br#"{"private":true}"#.to_vec())]);
    let t_probe = GitHubTarget::new(&gh_cfg(), "nb:github:a")
        .unwrap()
        .with_test_endpoint(u_probe, "tok")
        .with_retry_policy(RetryPolicy::new(1, 0));
    assert!(t_probe
        .verify_repo_and_branch_reachable("backup")
        .await
        .is_err());
}

#[tokio::test]
async fn w3c6_github_test_degraded_and_invalid_credential_ref() {
    let tmp = TempDirGuard::new("degraded");
    let proj = tmp.0.join("proj");
    fs::create_dir_all(proj.join(".novel")).unwrap();

    // Non-github credential ref rejected by require_github_credential_ref (L401)
    assert!(GitHubTarget::new(&gh_cfg(), "nb:webdav:wrong").is_err());

    // credential_available=false exercises secret_store::github_store_probe() degraded branch (L974)
    let res = github_test(&proj, &gh_cfg(), "nb:github:a", false)
        .await
        .expect("degraded github_test returns structured result");
    assert!(!res.ok);
    assert!(!res.credential_available);
    assert!(!res.reachable);
    assert!(!res.message.is_empty());
}

fn spawn_scripted_github_server(responses: Vec<(u16, Vec<u8>)>) -> String {
    let std_listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind loopback");
    std_listener.set_nonblocking(true).expect("nonblocking");
    let addr = std_listener.local_addr().expect("local addr");
    tauri::async_runtime::spawn(async move {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = TcpListener::from_std(std_listener).expect("tokio listener");
        for (status, body) in responses {
            let Ok(Ok((mut stream, _))) =
                tokio::time::timeout(std::time::Duration::from_secs(10), listener.accept()).await
            else {
                break;
            };
            let mut buf = Vec::new();
            let mut tmp = [0u8; 8192];
            let header_end = loop {
                match tokio::time::timeout(std::time::Duration::from_secs(5), stream.read(&mut tmp))
                    .await
                {
                    Ok(Ok(n)) if n > 0 => {
                        buf.extend_from_slice(&tmp[..n]);
                        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                            break Some(pos + 4);
                        }
                    }
                    _ => break None,
                }
            };
            if let Some(h_end) = header_end {
                let header_text = String::from_utf8_lossy(&buf[..h_end]);
                let content_len = header_text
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
                while buf.len() < h_end + content_len {
                    match tokio::time::timeout(
                        std::time::Duration::from_secs(5),
                        stream.read(&mut tmp),
                    )
                    .await
                    {
                        Ok(Ok(n)) if n > 0 => buf.extend_from_slice(&tmp[..n]),
                        _ => break,
                    }
                }
                let head = format!(
                    "HTTP/1.1 {status} Status\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                let _ = stream.write_all(head.as_bytes()).await;
                let _ = stream.write_all(&body).await;
                let _ = stream.shutdown().await;
            }
        }
    });
    format!("http://{addr}")
}

#[tokio::test]
async fn w3c8_github_missing_json_fields_depth_limit_non_array_and_git_data_api() {
    let blob_ok = (201, br#"{"sha":"b1"}"#.to_vec());
    let ref_ok = (200, br#"{"object":{"sha":"h1"}}"#.to_vec());
    let commit_ok = (200, br#"{"tree":{"sha":"t0"}}"#.to_vec());
    let tree_ok = (201, br#"{"sha":"t1"}"#.to_vec());
    let new_commit_ok = (201, br#"{"sha":"c2"}"#.to_vec());
    let ref_patch_ok = (200, br#"{"object":{"sha":"c2"}}"#.to_vec());

    // 1) Missing JSON fields across put_via_git_data
    let u_no_ref_sha =
        spawn_scripted_github_server(vec![blob_ok.clone(), (200, br#"{"object":{}}"#.to_vec())]);
    let t_no_ref_sha = GitHubTarget::new(&gh_cfg(), "nb:github:a")
        .unwrap()
        .with_test_endpoint(u_no_ref_sha, "tok");
    let err_ref_sha = t_no_ref_sha
        .put_via_git_data("k", b"payload")
        .await
        .expect_err("missing object.sha must fail");
    assert!(err_ref_sha.contains("no object sha"), "{err_ref_sha}");

    let u_no_tree_sha = spawn_scripted_github_server(vec![
        blob_ok.clone(),
        ref_ok.clone(),
        (200, br#"{"tree":{}}"#.to_vec()),
    ]);
    let t_no_tree_sha = GitHubTarget::new(&gh_cfg(), "nb:github:a")
        .unwrap()
        .with_test_endpoint(u_no_tree_sha, "tok");
    let err_tree_sha = t_no_tree_sha
        .put_via_git_data("k", b"payload")
        .await
        .expect_err("missing tree.sha must fail");
    assert!(err_tree_sha.contains("no tree sha"), "{err_tree_sha}");

    // 2) Missing content in get_blob and missing content+sha in get
    let u_no_content = spawn_scripted_github_server(vec![(200, br#"{}"#.to_vec())]);
    let t_no_content = GitHubTarget::new(&gh_cfg(), "nb:github:a")
        .unwrap()
        .with_test_endpoint(u_no_content, "tok");
    let err_blob = t_no_content
        .get_blob("b1")
        .await
        .expect_err("missing blob content must fail");
    assert!(err_blob.contains("has no content"), "{err_blob}");

    let u_neither = spawn_scripted_github_server(vec![(200, br#"{}"#.to_vec())]);
    let t_neither = GitHubTarget::new(&gh_cfg(), "nb:github:a")
        .unwrap()
        .with_test_endpoint(u_neither, "tok");
    let err_neither = t_neither
        .get("m/rev-1/blocks/x")
        .await
        .expect_err("missing content and sha must fail");
    assert!(
        err_neither.contains("neither content nor sha"),
        "{err_neither}"
    );

    // 3) Listing depth > GITHUB_LIST_MAX_DEPTH (8)
    let depth_responses: Vec<(u16, Vec<u8>)> = (0..=GITHUB_LIST_MAX_DEPTH)
        .map(|i| {
            let body = format!(r#"[{{"path":"backup/d{i}","type":"dir"}}]"#).into_bytes();
            (200, body)
        })
        .collect();
    let u_depth = spawn_scripted_github_server(depth_responses);
    let t_depth = GitHubTarget::new(&gh_cfg(), "nb:github:a")
        .unwrap()
        .with_test_endpoint(u_depth, "tok");
    let err_depth = t_depth
        .list("")
        .await
        .expect_err("listing deeper than GITHUB_LIST_MAX_DEPTH must fail");
    assert!(err_depth.contains("exceeded depth"), "{err_depth}");

    // 4) Non-array listing response
    let u_non_arr = spawn_scripted_github_server(vec![(
        200,
        br#"{"type":"file","path":"backup/single"}"#.to_vec(),
    )]);
    let t_non_arr = GitHubTarget::new(&gh_cfg(), "nb:github:a")
        .unwrap()
        .with_test_endpoint(u_non_arr, "tok");
    let err_non_arr = t_non_arr
        .list("")
        .await
        .expect_err("non-array listing must fail");
    assert!(err_non_arr.contains("is not a directory"), "{err_non_arr}");

    // 5) > 1 MiB payload routes through GitDataApi (L942-944)
    let u_big_put = spawn_scripted_github_server(vec![
        blob_ok,
        ref_ok,
        commit_ok,
        tree_ok,
        new_commit_ok,
        ref_patch_ok,
    ]);
    let t_big_put = GitHubTarget::new(&gh_cfg(), "nb:github:a")
        .unwrap()
        .with_test_endpoint(u_big_put, "tok");
    let big_payload = vec![b'x'; CONTENTS_API_MAX_BYTES + 1];
    t_big_put
        .put("m/rev-1/blocks/big", &big_payload)
        .await
        .expect(">1 MiB put via GitDataApi should succeed");
}

#[tokio::test]
async fn air_gap_blocks_github_target_call() {
    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    let _air_gap = crate::commands::safe_http::AirGapTestGuard::enabled_async().await;

    let target = GitHubTarget::new(&gh_cfg(), "nb:github:airgap")
        .unwrap()
        .with_test_endpoint("http://127.0.0.1:1".to_string(), "tok");
    let err = target
        .list("")
        .await
        .expect_err("air-gap must block GitHubTarget::call");
    assert!(err.contains("[SEC-AIRGAP]"), "got: {err}");
}
