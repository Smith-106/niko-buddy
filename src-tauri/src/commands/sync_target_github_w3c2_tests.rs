use super::*;
use std::collections::VecDeque;
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

type MockHttpResponse = (u16, Vec<(&'static str, &'static str)>, Vec<u8>);

fn spawn_scripted_http(responses: Vec<MockHttpResponse>) -> String {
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

fn test_github_config() -> GitHubConfig {
    GitHubConfig {
        owner: "o".to_string(),
        repo: "r".to_string(),
        branch: "main".to_string(),
        path_prefix: "backup".to_string(),
    }
}

#[test]
fn github_put_via_contents_and_git_data_cover_errors_and_happy_paths() {
    let base = std::env::temp_dir().join(format!("niko-gh-w3c2-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&base).unwrap();

    tauri::async_runtime::block_on(async {
        // 1) put_via_contents 命中 409 并写入 retryable 传输 journal
        let url_409 = spawn_scripted_http(vec![
            (200, vec![], br#"{"sha":"abc123"}"#.to_vec()),
            (409, vec![], br#"{"message":"conflict"}"#.to_vec()),
        ]);
        let t_409 = GitHubTarget::new(&test_github_config(), "nb:github:a")
            .unwrap()
            .with_test_endpoint(url_409, "tok")
            .with_journal_root(&base);
        let err = t_409.put("m/rev-1/blocks/x", b"data").await.unwrap_err();
        assert!(err.contains("status=409"), "{err}");
        assert!(base.join(SYNC_JOURNAL_FILE).is_file());

        // 2) put_via_git_data 完整成功路径
        let url_git_ok = spawn_scripted_http(vec![
            (201, vec![], br#"{"sha":"blob1"}"#.to_vec()),
            (200, vec![], br#"{"object":{"sha":"head1"}}"#.to_vec()),
            (200, vec![], br#"{"tree":{"sha":"tree0"}}"#.to_vec()),
            (201, vec![], br#"{"sha":"tree1"}"#.to_vec()),
            (201, vec![], br#"{"sha":"commit1"}"#.to_vec()),
            (200, vec![], br#"{"object":{"sha":"commit1"}}"#.to_vec()),
        ]);
        let t_git_ok = GitHubTarget::new(&test_github_config(), "nb:github:a")
            .unwrap()
            .with_test_endpoint(url_git_ok, "tok");
        t_git_ok
            .put_via_git_data("m/rev-1/blocks/big", b"payload")
            .await
            .expect("git data ok");

        // 3) put_via_git_data: 缺 object.sha / 缺 tree.sha / 422 更新 ref
        let url_no_obj = spawn_scripted_http(vec![
            (201, vec![], br#"{"sha":"blob1"}"#.to_vec()),
            (200, vec![], br#"{}"#.to_vec()),
        ]);
        let t_no_obj = GitHubTarget::new(&test_github_config(), "nb:github:a")
            .unwrap()
            .with_test_endpoint(url_no_obj, "tok");
        assert!(t_no_obj
            .put_via_git_data("m/rev-1/blocks/big", b"p")
            .await
            .unwrap_err()
            .contains("no object sha"));

        let url_no_tree = spawn_scripted_http(vec![
            (201, vec![], br#"{"sha":"blob1"}"#.to_vec()),
            (200, vec![], br#"{"object":{"sha":"head1"}}"#.to_vec()),
            (200, vec![], br#"{}"#.to_vec()),
        ]);
        let t_no_tree = GitHubTarget::new(&test_github_config(), "nb:github:a")
            .unwrap()
            .with_test_endpoint(url_no_tree, "tok");
        assert!(t_no_tree
            .put_via_git_data("m/rev-1/blocks/big", b"p")
            .await
            .unwrap_err()
            .contains("no tree sha"));

        let url_422 = spawn_scripted_http(vec![
            (201, vec![], br#"{"sha":"blob1"}"#.to_vec()),
            (200, vec![], br#"{"object":{"sha":"head1"}}"#.to_vec()),
            (200, vec![], br#"{"tree":{"sha":"tree0"}}"#.to_vec()),
            (201, vec![], br#"{"sha":"tree1"}"#.to_vec()),
            (201, vec![], br#"{"sha":"commit1"}"#.to_vec()),
            (422, vec![], br#"{"message":"non-fast-forward"}"#.to_vec()),
        ]);
        let t_422 = GitHubTarget::new(&test_github_config(), "nb:github:a")
            .unwrap()
            .with_test_endpoint(url_422, "tok");
        assert!(t_422
            .put_via_git_data("m/rev-1/blocks/big", b"p")
            .await
            .unwrap_err()
            .contains("status=422"));
    });

    let _ = fs::remove_dir_all(&base);
}

#[test]
fn github_list_get_and_test_cover_404_probe_invalid_json_and_degraded() {
    let base = std::env::temp_dir().join(format!("niko-gh-w3c2-lgt-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&base).unwrap();

    tauri::async_runtime::block_on(async {
        // list: 404 子目录 -> 仓库 200 & 分支 200 -> 空列表
        let url_empty = spawn_scripted_http(vec![
            (404, vec![], br#"{"message":"Not Found"}"#.to_vec()),
            (200, vec![], br#"{"id":1}"#.to_vec()),
            (200, vec![], br#"{"name":"main"}"#.to_vec()),
        ]);
        let t_empty = GitHubTarget::new(&test_github_config(), "nb:github:a")
            .unwrap()
            .with_test_endpoint(url_empty, "tok");
        assert!(t_empty.list("missing").await.unwrap().is_empty());

        // list: 非数组 JSON
        let url_obj = spawn_scripted_http(vec![(200, vec![], br#"{"type":"file"}"#.to_vec())]);
        let t_obj = GitHubTarget::new(&test_github_config(), "nb:github:a")
            .unwrap()
            .with_test_endpoint(url_obj, "tok");
        assert!(t_obj
            .list("")
            .await
            .unwrap_err()
            .contains("is not a directory"));

        // get: 无 content 无 sha / blob 无 content / 非 UTF-8
        let url_empty_get = spawn_scripted_http(vec![(200, vec![], br#"{}"#.to_vec())]);
        let t_empty_get = GitHubTarget::new(&test_github_config(), "nb:github:a")
            .unwrap()
            .with_test_endpoint(url_empty_get, "tok");
        assert!(t_empty_get
            .get("m/rev-1/blocks/a")
            .await
            .unwrap_err()
            .contains("neither content nor sha"));

        let url_blob_empty = spawn_scripted_http(vec![
            (200, vec![], br#"{"content":"","sha":"s1"}"#.to_vec()),
            (200, vec![], br#"{}"#.to_vec()),
        ]);
        let t_blob_empty = GitHubTarget::new(&test_github_config(), "nb:github:a")
            .unwrap()
            .with_test_endpoint(url_blob_empty, "tok");
        assert!(t_blob_empty
            .get("m/rev-1/blocks/a")
            .await
            .unwrap_err()
            .contains("has no content"));

        let url_bad_utf8 = spawn_scripted_http(vec![(200, vec![], vec![0xFFu8, 0xFEu8])]);
        let t_bad_utf8 = GitHubTarget::new(&test_github_config(), "nb:github:a")
            .unwrap()
            .with_test_endpoint(url_bad_utf8, "tok");
        assert!(t_bad_utf8
            .get("m/rev-1/blocks/a")
            .await
            .unwrap_err()
            .contains("not UTF-8"));

        // github_test 降级分支
        let res = github_test(&base, &test_github_config(), "nb:github:a", false)
            .await
            .expect("degraded github_test returns Ok");
        assert!(!res.ok);
        assert!(!res.credential_available);
        assert!(!res.message.is_empty());
    });

    let _ = fs::remove_dir_all(&base);
}
