use super::*;
use std::collections::VecDeque;
use std::sync::Mutex;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

type MockResult<T> = Result<T, String>;

struct StepFailSyncTarget {
    list_res: Mutex<VecDeque<MockResult<Vec<String>>>>,
    get_res: Mutex<VecDeque<MockResult<Vec<u8>>>>,
    put_res: Mutex<VecDeque<MockResult<()>>>,
    stored: Mutex<BTreeMap<String, Vec<u8>>>,
}

impl StepFailSyncTarget {
    fn new() -> Self {
        Self {
            list_res: Mutex::new(VecDeque::new()),
            get_res: Mutex::new(VecDeque::new()),
            put_res: Mutex::new(VecDeque::new()),
            stored: Mutex::new(BTreeMap::new()),
        }
    }

    fn push_list(&self, res: MockResult<Vec<String>>) {
        self.list_res.lock().unwrap().push_back(res);
    }

    fn push_get(&self, res: MockResult<Vec<u8>>) {
        self.get_res.lock().unwrap().push_back(res);
    }

    fn push_put(&self, res: MockResult<()>) {
        self.put_res.lock().unwrap().push_back(res);
    }
}

impl SyncTarget for StepFailSyncTarget {
    async fn list(&self, _path: &str) -> Result<Vec<String>, String> {
        if let Some(res) = self.list_res.lock().unwrap().pop_front() {
            return res;
        }
        Ok(self.stored.lock().unwrap().keys().cloned().collect())
    }

    async fn get(&self, path: &str) -> Result<Vec<u8>, String> {
        if let Some(res) = self.get_res.lock().unwrap().pop_front() {
            return res;
        }
        self.stored
            .lock()
            .unwrap()
            .get(path)
            .cloned()
            .ok_or_else(|| format!("mock missing object: {path}"))
    }

    async fn put(&self, path: &str, bytes: &[u8]) -> Result<(), String> {
        if let Some(res) = self.put_res.lock().unwrap().pop_front() {
            return res;
        }
        self.stored
            .lock()
            .unwrap()
            .insert(path.to_string(), bytes.to_vec());
        Ok(())
    }
}

fn spawn_one_shot_http(status: &str, content_type: &str, body: Vec<u8>) -> String {
    let std_listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind loopback");
    std_listener.set_nonblocking(true).expect("nonblocking");
    let addr = std_listener.local_addr().expect("local addr");
    let status = status.to_string();
    let content_type = content_type.to_string();
    tauri::async_runtime::spawn(async move {
        let listener = TcpListener::from_std(std_listener).expect("tokio listener");
        if let Ok((mut stream, _)) = listener.accept().await {
            let mut buf = [0u8; 4096];
            let _ = stream.read(&mut buf).await;
            let header = format!(
                "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            let _ = stream.write_all(header.as_bytes()).await;
            let _ = stream.write_all(&body).await;
            let _ = stream.shutdown().await;
        }
    });
    format!("http://{addr}")
}

#[test]
fn configured_target_webdav_dispatches_list_get_put() {
    tauri::async_runtime::block_on(async {
        let xml = br#"<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"><d:response><d:href>/dav/rev-1/manifest.json</d:href></d:response></d:multistatus>"#.to_vec();
        let list_url = spawn_one_shot_http("207 Multi-Status", "application/xml", xml);
        let t_list = ConfiguredTarget::WebDav(
            WebDavTarget::new(&list_url, "dav", "nb:webdav:t")
                .allow_loopback_for_test()
                .with_test_auth("Basic dTpw"),
        );
        let listed = t_list.list("").await.expect("webdav list ok");
        assert_eq!(listed, vec!["/dav/rev-1/manifest.json"]);

        let get_url = spawn_one_shot_http("200 OK", "application/octet-stream", b"hello".to_vec());
        let t_get = ConfiguredTarget::WebDav(
            WebDavTarget::new(&get_url, "dav", "nb:webdav:t")
                .allow_loopback_for_test()
                .with_test_auth("Basic dTpw"),
        );
        assert_eq!(
            t_get.get("blocks/a").await.expect("webdav get ok"),
            b"hello"
        );

        let put_url = spawn_one_shot_http("201 Created", "text/plain", Vec::new());
        let t_put = ConfiguredTarget::WebDav(
            WebDavTarget::new(&put_url, "dav", "nb:webdav:t")
                .allow_loopback_for_test()
                .with_test_auth("Basic dTpw"),
        );
        t_put
            .put("m/rev-1/blocks/a", b"abc")
            .await
            .expect("webdav put ok");
    });
}

#[test]
fn build_target_validates_missing_blocks_and_bad_credential_refs() {
    let base = std::env::temp_dir().join(format!("niko-sync-bt-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&base).unwrap();

    let local_missing = SyncConfigFile {
        endpoint: LOCAL_ENDPOINT.to_string(),
        root: String::new(),
        credential_ref: String::new(),
        enabled: true,
        github: None,
        local: None,
        schedule: None,
    };
    assert!(build_target(&local_missing, &base)
        .err()
        .unwrap()
        .contains("requires a local block"));

    let local_with_cred = SyncConfigFile {
        endpoint: LOCAL_ENDPOINT.to_string(),
        root: String::new(),
        credential_ref: "nb:webdav:bad".to_string(),
        enabled: true,
        github: None,
        local: Some(LocalFolderConfig {
            local_path: base.to_string_lossy().to_string(),
        }),
        schedule: None,
    };
    assert!(build_target(&local_with_cred, &base).is_err());

    let github_missing = SyncConfigFile {
        endpoint: GITHUB_ENDPOINT.to_string(),
        root: String::new(),
        credential_ref: "nb:github:acct".to_string(),
        enabled: true,
        github: None,
        local: None,
        schedule: None,
    };
    assert!(build_target(&github_missing, &base)
        .err()
        .unwrap()
        .contains("requires a github block"));

    let github_bad_cred = SyncConfigFile {
        endpoint: GITHUB_ENDPOINT.to_string(),
        root: String::new(),
        credential_ref: "nb:webdav:wrong".to_string(),
        enabled: true,
        github: Some(GitHubConfig {
            owner: "owner".to_string(),
            repo: "repo".to_string(),
            branch: "main".to_string(),
            path_prefix: "sync".to_string(),
        }),
        local: None,
        schedule: None,
    };
    assert!(build_target(&github_bad_cred, &base).is_err());

    let _ = fs::remove_dir_all(&base);
}

#[test]
fn step_fail_sync_target_sweeps_push_and_pull_error_branches() {
    let base = std::env::temp_dir().join(format!("niko-sync-step-{}", uuid::Uuid::new_v4()));
    let project = base.join("proj");
    fs::create_dir_all(project.join(".novel")).unwrap();
    let artifact = base.join("export.zip");
    fs::write(&artifact, b"dummy archive content for sync").unwrap();

    tauri::async_runtime::block_on(async {
        let target = StepFailSyncTarget::new();

        // push_impl 错误分支：控制字符、不存在、目录
        assert!(push_impl(
            &target,
            &project,
            Path::new("bad\npath.zip"),
            "dev1",
            "20260101-000000"
        )
        .await
        .is_err());
        assert!(push_impl(
            &target,
            &project,
            &base.join("missing.zip"),
            "dev1",
            "20260101-000000"
        )
        .await
        .is_err());
        let dir_art = base.join("dir_art");
        fs::create_dir_all(&dir_art).unwrap();
        assert!(
            push_impl(&target, &project, &dir_art, "dev1", "20260101-000000")
                .await
                .is_err()
        );

        // push_staged: put block 失败
        target.push_put(Err("injected put block fail".to_string()));
        let err_put_block = push_impl(&target, &project, &artifact, "dev1", "20260101-000001")
            .await
            .expect_err("put block failure must propagate");
        assert!(
            err_put_block.contains("injected put block fail"),
            "{err_put_block}"
        );

        // push_staged: put manifest 失败（第一块成功，第二块 manifest 失败）
        target.push_put(Ok(()));
        target.push_put(Err("injected put manifest fail".to_string()));
        let err_put_manifest = push_impl(&target, &project, &artifact, "dev1", "20260101-000002")
            .await
            .expect_err("put manifest failure must propagate");
        assert!(
            err_put_manifest.contains("injected put manifest fail"),
            "{err_put_manifest}"
        );

        // 正常 push -> 再次相同内容 push 返回 unchanged=true
        let push_ok = push_impl(&target, &project, &artifact, "dev1", "20260101-000003")
            .await
            .expect("push ok");
        assert!(!push_ok.unchanged);
        let push_same = push_impl(&target, &project, &artifact, "dev1", "20260101-000004")
            .await
            .expect("unchanged push ok");
        assert!(push_same.unchanged);

        // pull_impl 错误分支：非法 manifest_id、list 失败、无 rev、get manifest 失败、损坏 manifest
        assert!(
            pull_impl(&target, &project, "../bad", "dev1", "20260101-000005")
                .await
                .is_err()
        );

        target.push_list(Err("injected list fail".to_string()));
        assert!(
            pull_impl(&target, &project, "export", "dev1", "20260101-000006")
                .await
                .unwrap_err()
                .contains("injected list fail")
        );

        target.push_list(Ok(vec!["export/no-revision-here.txt".to_string()]));
        assert!(
            pull_impl(&target, &project, "export", "dev1", "20260101-000007")
                .await
                .unwrap_err()
                .contains("no remote revision found")
        );

        target.push_get(Err("injected get manifest fail".to_string()));
        assert!(
            pull_impl(&target, &project, "export", "dev1", "20260101-000008")
                .await
                .unwrap_err()
                .contains("injected get manifest fail")
        );

        target.push_get(Ok(b"{corrupt json".to_vec()));
        assert!(
            pull_impl(&target, &project, "export", "dev1", "20260101-000009")
                .await
                .unwrap_err()
                .contains("remote manifest parse failed")
        );

        // 拉取阶段 block 下载失败与 hash 校验失败
        let manifest_key = format!("{}/{REMOTE_MANIFEST_FILE}", push_ok.remote_prefix);
        let valid_manifest_bytes = target
            .stored
            .lock()
            .unwrap()
            .get(&manifest_key)
            .unwrap()
            .clone();
        target.push_get(Ok(valid_manifest_bytes.clone()));
        target.push_get(Err("injected get block fail".to_string()));
        assert!(
            pull_impl(&target, &project, "export", "dev1", "20260101-000010")
                .await
                .unwrap_err()
                .contains("injected get block fail")
        );

        target.push_get(Ok(valid_manifest_bytes));
        target.push_get(Ok(b"tampered block bytes".to_vec()));
        assert!(
            pull_impl(&target, &project, "export", "dev1", "20260101-000011")
                .await
                .unwrap_err()
                .contains("failed hash verification")
        );
    });

    let _ = fs::remove_dir_all(&base);
}

#[test]
fn conflict_file_name_and_copy_dir_cover_validation_and_error_paths() {
    assert!(conflict_file_name("!!!", "20260101").is_err());
    assert!(conflict_file_name("dev1", "no-digits").is_err());
    assert_eq!(
        conflict_file_name("dev-1", "2026-01-01").unwrap(),
        ".conflict-dev-1-2026-01-01"
    );

    let base = std::env::temp_dir().join(format!("niko-sync-copy-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&base).unwrap();
    assert!(copy_dir(&base.join("missing"), &base.join("dst")).is_err());

    #[cfg(unix)]
    {
        let src = base.join("src");
        let dst = base.join("dst");
        fs::create_dir_all(&src).unwrap();
        let target_file = base.join("outside.txt");
        fs::write(&target_file, b"x").unwrap();
        std::os::unix::fs::symlink(&target_file, src.join("link.txt")).unwrap();
        let err = copy_dir(&src, &dst).expect_err("symlink entry must be refused");
        assert!(err.contains("refusing to copy symlink"), "{err}");
    }

    let _ = fs::remove_dir_all(&base);
}
