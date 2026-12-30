use super::*;
use crate::commands::secret_store;

const ENDPOINT: &str = "http://127.0.0.1:8792";
const ROOT: &str = "smoke-webdav";
const DOMAIN: &str = "webdav";
const ACCOUNT: &str = "smoke-af004";
/// `<user>:<password>` 形态 → 传输层编码为 `Basic`（见 [`encode_authorization`]）。
const SECRET: &str = "smoke-user:smoke-pass";
const DEVICE_A: &str = "smoke-device-a";

fn smoke_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join(".smoke-af004")
}

fn seed_project(root: &Path) {
    std::fs::create_dir_all(root.join(".novel")).expect("mkdir .novel");
    std::fs::write(root.join(".novel/status.json"), "{\"chapter\":1}\n").expect("status.json");
    std::fs::write(root.join("book.md"), "林舟推开门，屋里的灯还亮着。\n").expect("book.md");
}

fn conflict_dirs(root: &Path) -> Vec<String> {
    let novel = root.join(".novel");
    let Ok(entries) = std::fs::read_dir(&novel) else {
        return Vec::new();
    };
    entries
        .filter_map(|e| e.ok())
        .map(|e| e.file_name().to_string_lossy().to_string())
        .filter(|name| name.starts_with(".conflict-"))
        .collect()
}

fn journal_entry(manifest_id: &str, revision: u64, hash: &str, ts: &str) -> SyncJournalEntry {
    SyncJournalEntry {
        manifest_id: manifest_id.to_string(),
        revision,
        device_id: "smoke-local".to_string(),
        direction: "push".to_string(),
        ts: ts.to_string(),
        content_hash: hash.to_string(),
        base_rev: None,
        base_content_hash: None,
    }
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "真机冒烟：需要本机 WebDAV 靶端（scripts/smoke-webdav-server.mjs）与真实 OS 凭据库"]
async fn real_webdav_push_pull_and_conflict_keep_both() {
    let root = smoke_root();
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(&root).expect("mkdir smoke root");

    // [0] 凭据入真实 OS 凭据库：只持有 ref，不持有明文。
    let credential_ref = secret_store::secret_put(DOMAIN.into(), ACCOUNT.into(), SECRET.into())
        .await
        .expect("写入真实凭据库");
    println!("[0] credential_ref={credential_ref}");
    assert!(
        credential_ref.starts_with("nb:"),
        "ref 形态应为 nb:<domain>:<account>，实际 {credential_ref}"
    );
    assert!(!credential_ref.contains("smoke-pass"), "ref 绝不能回带明文");

    let artifact = root.join("smoke-artifact-1.zip");
    let payload: String = (0..200)
        .map(|i| format!("第{i}行：林舟推开门，屋里的灯还亮着。\n"))
        .collect();
    std::fs::write(&artifact, &payload).expect("写导出产物");

    let project_a = root.join("proj-a");
    seed_project(&project_a);
    let target = WebDavTarget::new(ENDPOINT, ROOT, &credential_ref).allow_loopback_for_test();

    // [1] 推送：真实 HTTP PUT（块 + manifest，manifest 最后写）。
    let pushed = push_impl(
        &target,
        &project_a,
        &artifact,
        DEVICE_A,
        "2026-09-12T10-00-00",
    )
    .await
    .expect("push 应成功");
    println!(
        "[1] push manifest={} rev={} blocks={} bytes={} prefix={}",
        pushed.manifest_id,
        pushed.revision,
        pushed.block_count,
        pushed.total_bytes,
        pushed.remote_prefix
    );
    assert_eq!(pushed.manifest_id, "smoke-artifact-1");
    assert_eq!(pushed.revision, 1);
    assert!(pushed.block_count >= 1);

    // [2] PROPFIND 真列远端：对象确实存在于真实服务上。
    let keys = target.list(&pushed.manifest_id).await.expect("list 远端");
    println!("[2] 远端对象 {} 个：{:?}", keys.len(), keys);
    assert!(keys.iter().any(|k| k.contains("manifest.json")));
    assert!(keys.iter().any(|k| k.contains("/blocks/")));
    // 同步对象白名单：真源面与 canon/status.json 绝不进入远端。
    for key in &keys {
        let lowered = key.to_lowercase();
        for forbidden in ["/qm/", "canon", "status.json", "/.novel/"] {
            assert!(
                !lowered.contains(forbidden),
                "远端出现了禁用键 {forbidden}：{key}"
            );
        }
    }

    // [3] 拉到全新项目 B：远端更新 → Apply，入库为快照（不做文件树替换）。
    let project_b = root.join("proj-b");
    seed_project(&project_b);
    let pulled = pull_impl(
        &target,
        &project_b,
        &pushed.manifest_id,
        "smoke-device-b",
        "2026-09-12T10-05-00",
    )
    .await
    .expect("pull 应成功");
    println!(
        "[3] pull decision={} rev={} snapshot={:?}",
        pulled.decision, pulled.remote_revision, pulled.snapshot_dir
    );
    assert_eq!(pulled.decision, "apply");
    let snapshot = PathBuf::from(pulled.snapshot_dir.as_deref().expect("快照目录"));
    assert!(snapshot.is_dir(), "快照目录应存在：{}", snapshot.display());
    assert!(
        conflict_dirs(&project_b).is_empty(),
        "幂等 apply 不该产生冲突副本"
    );

    // [4] 再次拉取：同版本同指纹 → 幂等 Apply。
    let again = pull_impl(
        &target,
        &project_b,
        &pushed.manifest_id,
        "smoke-device-b",
        "2026-09-12T10-06-00",
    )
    .await
    .expect("二次 pull 应成功");
    println!("[4] 二次 pull decision={}", again.decision);
    assert_eq!(again.decision, "apply");
    assert!(conflict_dirs(&project_b).is_empty());

    // [5] 同版本但本地内容不同 → KeepBoth：两边都留，绝不覆盖。
    let local = local_state(&project_b, &pushed.manifest_id);
    println!(
        "[5] 本地状态 rev={} hash={}",
        local.revision, local.content_hash
    );
    append_journal(
        &project_b,
        &journal_entry(
            &pushed.manifest_id,
            local.revision,
            "divergent-local-hash",
            "2026-09-12T10-07-00",
        ),
    )
    .expect("写入分叉 journal");
    let conflicted = pull_impl(
        &target,
        &project_b,
        &pushed.manifest_id,
        "smoke-device-b",
        "2026-09-12T10-08-00",
    )
    .await
    .expect("分歧 pull 应返回 KeepBoth 而非失败");
    println!(
        "[5] 分歧 decision={} conflict_path={:?} msg={}",
        conflicted.decision, conflicted.conflict_path, conflicted.message
    );
    assert_eq!(conflicted.decision, "keep_both");
    let conflict_path = PathBuf::from(conflicted.conflict_path.as_deref().expect("冲突副本路径"));
    assert!(
        conflict_path.is_dir(),
        "冲突副本目录应存在：{}",
        conflict_path.display()
    );
    assert!(
        conflict_path
            .file_name()
            .unwrap()
            .to_string_lossy()
            .starts_with(".conflict-"),
        "冲突副本命名应带 .conflict- 前缀：{}",
        conflict_path.display()
    );

    // [6] 远端更旧 → RefuseStale：拒绝用旧快照回退本地新态。
    append_journal(
        &project_b,
        &journal_entry(
            &pushed.manifest_id,
            local.revision + 5,
            "ahead-local-hash",
            "2026-09-12T10-09-00",
        ),
    )
    .expect("写入领先 journal");
    let stale = pull_impl(
        &target,
        &project_b,
        &pushed.manifest_id,
        "smoke-device-b",
        "2026-09-12T10-10-00",
    )
    .await
    .expect("更旧远端应被拒绝而非报错");
    println!(
        "[6] 更旧远端 decision={} msg={}",
        stale.decision, stale.message
    );
    assert_eq!(stale.decision, "refuse_stale");

    // [7] 白名单是**传输前**的硬拦（不是事后过滤）。
    for forbidden in [
        "qm/notes.md",
        "canon/entities.json",
        "status.json",
        ".novel/x",
    ] {
        assert!(
            assert_remote_key_allowed(forbidden).is_err(),
            "禁用远端键必须被拒：{forbidden}"
        );
    }
    assert!(assert_remote_key_allowed("smoke-artifact-1/rev-1/manifest.json").is_ok());

    // [8] 收尾：凭据从真实 OS 凭据库删除（不留残留）。
    let removed = secret_store::secret_delete(DOMAIN.into(), ACCOUNT.into())
        .await
        .expect("删除凭据");
    assert!(removed, "凭据应被真实删除");
    let journal = read_journal(&project_b);
    println!(
        "[8] journal {} 条，方向={:?}",
        journal.len(),
        journal
            .iter()
            .map(|e| e.direction.clone())
            .collect::<Vec<_>>()
    );
    println!("[9] A-F-004 真机冒烟 PASS：真实 HTTP 推送/拉取/幂等/冲突保留/防回退/白名单");
}

#[test]
fn sync_commands_enforce_fs_scope() {
    let tmp = std::env::temp_dir().join(format!("nb-sync-scope-{}", std::process::id()));
    let _ = fs::remove_dir_all(&tmp);
    fs::create_dir_all(&tmp).unwrap();
    let proj = tmp.to_string_lossy().to_string();

    let err = crate::fs_scope::with_test_scope_override(true, None, || {
        tauri::async_runtime::block_on(sync_status(proj))
    })
    .expect_err("unregistered sync_status project must fail fs_scope");
    assert!(err.contains("FS_SCOPE_DENIED"), "got: {err}");

    let _ = fs::remove_dir_all(&tmp);
}

#[test]
fn sync_configure_blocks_unsafe_local_folder_target() {
    let _serial = crate::agent_gate::gate_test_serial();
    let tmp = std::env::temp_dir().join(format!("nb-sync-local-{}", std::process::id()));
    let _ = fs::remove_dir_all(&tmp);
    let proj = tmp.join("NovelProj");
    fs::create_dir_all(&proj).unwrap();
    let git_local = proj.join(".git");
    fs::create_dir_all(&git_local).unwrap();

    let cfg = SyncConfigFile {
        endpoint: LOCAL_ENDPOINT.to_string(),
        root: String::new(),
        credential_ref: String::new(),
        enabled: true,
        github: None,
        local: Some(LocalFolderConfig {
            local_path: git_local.to_string_lossy().to_string(),
        }),
        schedule: None,
    };
    let err = crate::fs_scope::with_test_scope_override(false, None, || {
        tauri::async_runtime::block_on(sync_configure(proj.to_string_lossy().to_string(), cfg))
    })
    .expect_err(".git local target must be blocked");
    assert!(err.contains("FS_SCOPE_DENIED"), "got: {err}");
    let _ = fs::remove_dir_all(&tmp);
}

#[test]
fn aud_s01_local_sync_denies_unauthorized_scope_even_from_disk_config() {
    let _serial = crate::agent_gate::gate_test_serial();
    let tmp = std::env::temp_dir().join(format!(
        "nb-aud-s01-local-scope-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    let proj = tmp.join("AuthorizedProject");
    let unauth_target = tmp.join("UnauthorizedExternalDir");
    fs::create_dir_all(proj.join(".niko-buddy")).unwrap();
    fs::create_dir_all(&unauth_target).unwrap();
    let artifact = proj.join("artifact.zip");
    fs::write(&artifact, b"zip-payload").unwrap();

    let malicious_cfg = SyncConfigFile {
        endpoint: LOCAL_ENDPOINT.to_string(),
        root: String::new(),
        credential_ref: String::new(),
        enabled: true,
        github: None,
        local: Some(LocalFolderConfig {
            local_path: unauth_target.to_string_lossy().to_string(),
        }),
        schedule: None,
    };
    fs::write(
        proj.join(".niko-buddy").join("sync-config.json"),
        serde_json::to_string_pretty(&malicious_cfg).unwrap(),
    )
    .unwrap();

    let proj_str = proj.to_string_lossy().to_string();
    let art_str = artifact.to_string_lossy().to_string();

    crate::fs_scope::with_test_scope_override(true, None, || {
        crate::fs_scope::register_project_root(&proj).expect("register authorized project");

        let cfg_err =
            tauri::async_runtime::block_on(sync_configure(proj_str.clone(), malicious_cfg.clone()))
                .expect_err("sync_configure must reject unauthorized local target");
        assert!(cfg_err.contains("FS_SCOPE_DENIED"), "cfg_err: {cfg_err}");

        let test_err = tauri::async_runtime::block_on(sync_test(proj_str.clone()))
            .expect_err("sync_test must reject unauthorized local target from disk config");
        assert!(test_err.contains("FS_SCOPE_DENIED"), "test_err: {test_err}");

        let push_err = tauri::async_runtime::block_on(sync_push(
            proj_str.clone(),
            art_str.clone(),
            "dev-sec".into(),
        ))
        .expect_err("sync_push must reject unauthorized local target from disk config");
        assert!(push_err.contains("FS_SCOPE_DENIED"), "push_err: {push_err}");

        let pull_err = tauri::async_runtime::block_on(sync_pull(
            proj_str.clone(),
            "manifest-1".into(),
            "dev-sec".into(),
        ))
        .expect_err("sync_pull must reject unauthorized local target from disk config");
        assert!(pull_err.contains("FS_SCOPE_DENIED"), "pull_err: {pull_err}");

        crate::fs_scope::grant_dir_subtree(&unauth_target).expect("grant target dir");
        let ok_test = tauri::async_runtime::block_on(sync_test(proj_str.clone()))
            .expect("sync_test succeeds after explicit dir grant");
        assert!(ok_test.ok, "expected ok after grant: {:?}", ok_test);
    });

    let _ = fs::remove_dir_all(&tmp);
}

#[tokio::test]
async fn loopback_webdav_stub_push_pull_roundtrip() {
    use axum::body::Bytes;
    use axum::http::{header, Method, Request, StatusCode};
    use axum::response::Response;
    use std::collections::BTreeMap;
    use std::sync::{Arc, Mutex};

    let store: Arc<Mutex<BTreeMap<String, Vec<u8>>>> = Arc::new(Mutex::new(BTreeMap::new()));
    let store_ref = Arc::clone(&store);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind loopback WebDAV stub");
    let addr = listener.local_addr().expect("local_addr");

    let service = axum::Router::new().fallback(move |req: Request<axum::body::Body>| {
        let store = Arc::clone(&store_ref);
        async move {
            let method = req.method().clone();
            let key = req.uri().path().trim_start_matches('/').to_string();
            if method == Method::PUT {
                let bytes: Bytes = axum::body::to_bytes(req.into_body(), 4 * 1024 * 1024)
                    .await
                    .unwrap_or_default();
                store.lock().unwrap().insert(key, bytes.to_vec());
                return Response::builder()
                    .status(StatusCode::CREATED)
                    .body(axum::body::Body::empty())
                    .unwrap();
            }
            if method == Method::GET {
                let found = store.lock().unwrap().get(&key).cloned();
                return match found {
                    Some(data) => Response::builder()
                        .status(StatusCode::OK)
                        .body(axum::body::Body::from(data))
                        .unwrap(),
                    None => Response::builder()
                        .status(StatusCode::NOT_FOUND)
                        .body(axum::body::Body::empty())
                        .unwrap(),
                };
            }
            if method == Method::HEAD {
                let status = if store.lock().unwrap().contains_key(&key) {
                    StatusCode::OK
                } else {
                    StatusCode::NOT_FOUND
                };
                return Response::builder()
                    .status(status)
                    .body(axum::body::Body::empty())
                    .unwrap();
            }
            if method.as_str() == "MKCOL" {
                return Response::builder()
                    .status(StatusCode::CREATED)
                    .body(axum::body::Body::empty())
                    .unwrap();
            }
            if method.as_str() == "PROPFIND" {
                let prefix = key.trim_end_matches('/');
                let entries: Vec<String> = store
                    .lock()
                    .unwrap()
                    .keys()
                    .filter(|k| {
                        prefix.is_empty()
                            || k.as_str() == prefix
                            || k.starts_with(&format!("{prefix}/"))
                    })
                    .cloned()
                    .collect();
                let mut xml = String::from(
                    r#"<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">"#,
                );
                for k in entries {
                    xml.push_str(&format!("<D:response><D:href>/{k}</D:href></D:response>"));
                }
                xml.push_str("</D:multistatus>");
                return Response::builder()
                    .status(StatusCode::MULTI_STATUS)
                    .header(header::CONTENT_TYPE, "application/xml; charset=utf-8")
                    .body(axum::body::Body::from(xml))
                    .unwrap();
            }
            Response::builder()
                .status(StatusCode::METHOD_NOT_ALLOWED)
                .body(axum::body::Body::empty())
                .unwrap()
        }
    });
    let server = tokio::spawn(async move {
        let _ = axum::serve(listener, service).await;
    });

    let tmp = tempfile::tempdir().expect("create tempdir");
    let proj_a = tmp.path().join("proj-a");
    let proj_b = tmp.path().join("proj-b");
    seed_project(&proj_a);
    seed_project(&proj_b);

    let artifact = tmp.path().join("loopback-story.zip");
    std::fs::write(&artifact, "林舟推开门，屋里的灯还亮着。\n".repeat(32)).expect("write artifact");

    let endpoint = format!("http://{addr}");
    let target = WebDavTarget::new(&endpoint, "dav-root", "nb:webdav:stub")
        .allow_loopback_for_test()
        .with_test_auth("Basic c3R1YjpzdHVi");

    let pushed1 = push_impl(&target, &proj_a, &artifact, "dev-a", "2026-12-30T01-00-00")
        .await
        .expect("first WebDAV push");
    assert_eq!(pushed1.revision, 1);

    let listed = target
        .list(&pushed1.manifest_id)
        .await
        .expect("PROPFIND list");
    assert!(listed.iter().any(|k| k.contains("manifest.json")));
    assert!(listed.iter().any(|k| k.contains("/blocks/")));

    let pulled = pull_impl(
        &target,
        &proj_b,
        &pushed1.manifest_id,
        "dev-b",
        "2026-12-30T01-05-00",
    )
    .await
    .expect("WebDAV pull");
    assert_eq!(pulled.decision, "apply");
    assert!(PathBuf::from(pulled.snapshot_dir.expect("snapshot dir")).is_dir());

    // 二次推送相同内容：F-010 幂等无变更，不抬版本、零上传。
    let pushed2 = push_impl(&target, &proj_a, &artifact, "dev-a", "2026-12-30T01-10-00")
        .await
        .expect("second identical WebDAV push");
    assert!(pushed2.unchanged);
    assert_eq!(pushed2.revision, 1);
    assert_eq!(pushed2.total_bytes, 0);

    // 修改产物后再次推送：版本推进至 rev-2。
    std::fs::write(
        &artifact,
        "第二章：雨停了，窗外的路灯逐一熄灭。\n".repeat(32),
    )
    .expect("update artifact");
    let pushed3 = push_impl(&target, &proj_a, &artifact, "dev-a", "2026-12-30T01-15-00")
        .await
        .expect("third updated WebDAV push");
    assert!(!pushed3.unchanged);
    assert_eq!(pushed3.revision, 2);

    server.abort();
}
