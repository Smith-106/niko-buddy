// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

use tokio::net::TcpListener;
use tokio::task::JoinHandle;

use crate::mcp_server::{
    auth::ProfileTokens, http_guards::RateLimiter, router, session::SessionRegistry,
    session::SessionScope, tools::build_registry, tools::ToolContext,
    trusted_workspaces::TrustedWorkspacesStore, ServerState,
};

struct TestClipperServer {
    base_url: String,
    client: reqwest::Client,
    handle: JoinHandle<()>,
}

impl Drop for TestClipperServer {
    fn drop(&mut self) {
        self.handle.abort();
    }
}

fn test_tokens(writer: &str) -> ProfileTokens {
    ProfileTokens {
        writer_sub: writer.to_string(),
        reviewer: format!("{writer}-reviewer"),
        architect: format!("{writer}-architect"),
        full_legacy: format!("{writer}-full-legacy"),
    }
}

async fn spawn_clipper_server(
    token: &str,
    trusted: Arc<TrustedWorkspacesStore>,
) -> TestClipperServer {
    let listener = TcpListener::bind(("127.0.0.1", 0))
        .await
        .expect("bind loopback ephemeral port");
    let port = listener.local_addr().expect("local addr").port();
    let state = Arc::new(ServerState {
        tokens: test_tokens(token),
        port,
        registry: Arc::new(build_registry()),
        ctx: Arc::new(ToolContext::for_test()),
        sessions: Arc::new(SessionRegistry::new()),
        trusted_workspaces: trusted,
        granted_scope: SessionScope::Read,
        revoked: std::sync::atomic::AtomicBool::new(false),
        rate_limiter: RateLimiter::default_policy(),
    });
    let app = router(state);
    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    let client = reqwest::Client::builder()
        .no_proxy()
        .build()
        .expect("build loopback reqwest client");
    TestClipperServer {
        base_url: format!("http://127.0.0.1:{port}"),
        client,
        handle,
    }
}

fn make_temp_project(label: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "niko-clipper-test-{label}-{}",
        uuid::Uuid::new_v4().simple()
    ));
    fs::create_dir_all(&dir).expect("create temp project dir");
    dir
}

#[tokio::test]
async fn clipper_status_rejects_missing_and_invalid_bearer_tokens() {
    let trusted = Arc::new(TrustedWorkspacesStore::in_memory());
    let srv = spawn_clipper_server("clip-secret-token", trusted).await;

    // 1. 无 Authorization 头 → 401
    let resp_missing = srv
        .client
        .get(format!("{}/clipper/status", srv.base_url))
        .send()
        .await
        .unwrap();
    assert_eq!(resp_missing.status().as_u16(), 401);
    let body_missing: serde_json::Value = resp_missing.json().await.unwrap();
    assert_eq!(body_missing["ok"], json!(false));

    // 2. 错误 Token → 401
    let resp_wrong = srv
        .client
        .get(format!("{}/clipper/status", srv.base_url))
        .header("Authorization", "Bearer wrong-token")
        .send()
        .await
        .unwrap();
    assert_eq!(resp_wrong.status().as_u16(), 401);

    // 3. 恶意网页 Origin → 403
    let resp_bad_origin = srv
        .client
        .get(format!("{}/clipper/status", srv.base_url))
        .header("Origin", "https://evil.example")
        .header("Authorization", "Bearer clip-secret-token")
        .send()
        .await
        .unwrap();
    assert_eq!(resp_bad_origin.status().as_u16(), 403);

    // 4. 合法 chrome-extension Origin + 正确 Token → 200 且回显 CORS 头
    let ext_origin = "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    let resp_ok = srv
        .client
        .get(format!("{}/clipper/status", srv.base_url))
        .header("Origin", ext_origin)
        .header("Authorization", "Bearer clip-secret-token")
        .send()
        .await
        .unwrap();
    assert_eq!(resp_ok.status().as_u16(), 200);
    assert_eq!(
        resp_ok
            .headers()
            .get("access-control-allow-origin")
            .and_then(|v| v.to_str().ok()),
        Some(ext_origin)
    );
    let body_ok: serde_json::Value = resp_ok.json().await.unwrap();
    assert_eq!(body_ok["ok"], json!(true));
    assert_eq!(body_ok["maxBodyBytes"], json!(CLIPPER_MAX_BODY_BYTES));

    // 5. OPTIONS 预检 → 204
    let resp_opt = srv
        .client
        .request(
            reqwest::Method::OPTIONS,
            format!("{}/clipper/clip", srv.base_url),
        )
        .header("Origin", ext_origin)
        .send()
        .await
        .unwrap();
    assert_eq!(resp_opt.status().as_u16(), 204);
    assert_eq!(
        resp_opt
            .headers()
            .get("access-control-allow-origin")
            .and_then(|v| v.to_str().ok()),
        Some(ext_origin)
    );
}

#[tokio::test]
async fn clipper_projects_lists_registered_trusted_workspaces() {
    let proj_dir = make_temp_project("projects");
    let trusted = Arc::new(TrustedWorkspacesStore::in_memory());
    trusted
        .add_root(&proj_dir.to_string_lossy())
        .expect("register trusted workspace");
    let srv = spawn_clipper_server("proj-secret-token", trusted).await;

    let resp = srv
        .client
        .get(format!("{}/clipper/projects", srv.base_url))
        .header("Authorization", "Bearer proj-secret-token")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status().as_u16(), 200);
    let body: serde_json::Value = resp.json().await.unwrap();
    assert_eq!(body["ok"], json!(true));
    let projects = body["projects"].as_array().expect("projects array");
    assert_eq!(projects.len(), 1);
    assert_eq!(
        projects[0]["name"].as_str(),
        proj_dir.file_name().and_then(|s| s.to_str())
    );

    let _ = fs::remove_dir_all(&proj_dir);
}

#[tokio::test]
async fn clipper_clip_rejects_unregistered_traversal_and_oversized_payloads() {
    let unregistered_dir = make_temp_project("unregistered");
    let registered_dir = make_temp_project("registered");
    let trusted = Arc::new(TrustedWorkspacesStore::in_memory());
    trusted
        .add_root(&registered_dir.to_string_lossy())
        .expect("register trusted workspace");
    let srv = spawn_clipper_server("clip-guard-token", trusted).await;

    // 1. 未登记目录 → 403
    let resp_unreg = srv
        .client
        .post(format!("{}/clipper/clip", srv.base_url))
        .header("Authorization", "Bearer clip-guard-token")
        .json(&json!({
            "title": "Test",
            "url": "https://example.com/a",
            "content": "hello",
            "projectPath": unregistered_dir.to_string_lossy(),
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp_unreg.status().as_u16(), 403);
    assert!(!unregistered_dir.join("sources").exists());

    // 2. 路径穿越 projectPath → 403
    let traversal_path = format!("{}/../escape", registered_dir.to_string_lossy());
    let resp_traversal = srv
        .client
        .post(format!("{}/clipper/clip", srv.base_url))
        .header("Authorization", "Bearer clip-guard-token")
        .json(&json!({
            "title": "Traversal",
            "url": "https://example.com/b",
            "content": "hello",
            "projectPath": traversal_path,
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp_traversal.status().as_u16(), 403);

    // 3. 超出 2 MiB 请求体 → 413
    let huge_content = "a".repeat(CLIPPER_MAX_BODY_BYTES + 1024);
    let resp_huge = srv
        .client
        .post(format!("{}/clipper/clip", srv.base_url))
        .header("Authorization", "Bearer clip-guard-token")
        .json(&json!({
            "title": "Too Big",
            "url": "https://example.com/huge",
            "content": huge_content,
            "projectPath": registered_dir.to_string_lossy(),
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp_huge.status().as_u16(), 413);
    let body_huge: serde_json::Value = resp_huge.json().await.unwrap();
    assert_eq!(body_huge["ok"], json!(false));

    let _ = fs::remove_dir_all(&unregistered_dir);
    let _ = fs::remove_dir_all(&registered_dir);
}

#[tokio::test]
async fn clipper_clip_writes_sanitized_markdown_with_yaml_frontmatter() {
    let proj_dir = make_temp_project("write-ok");
    let trusted = Arc::new(TrustedWorkspacesStore::in_memory());
    trusted
        .add_root(&proj_dir.to_string_lossy())
        .expect("register trusted workspace");
    let srv = spawn_clipper_server("clip-write-token", trusted).await;

    let resp = srv
        .client
        .post(format!("{}/clipper/clip", srv.base_url))
        .header("Authorization", "Bearer clip-write-token")
        .json(&json!({
            "title": "../../恶意:标题\n注入\"测试\\路径",
            "url": "https://example.com/notes/worldbuilding?lang=zh",
            "content": "# 世界观资料\n\n长安十二时辰的坊市结构。",
            "projectPath": proj_dir.to_string_lossy(),
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status().as_u16(), 200);
    let body: serde_json::Value = resp.json().await.unwrap();
    assert_eq!(body["ok"], json!(true));

    let file_name = body["fileName"].as_str().expect("fileName");
    assert!(file_name.ends_with(".md"));
    assert!(!file_name.contains(".."));
    assert!(!file_name.contains('/'));
    assert!(!file_name.contains('\\'));
    assert_eq!(
        body["relativePath"].as_str(),
        Some(format!("sources/clipped/{file_name}").as_str())
    );

    let written_path = proj_dir.join("sources").join("clipped").join(file_name);
    assert!(written_path.is_file());
    let text = fs::read_to_string(&written_path).expect("read clipped file");
    assert!(text.starts_with("---\n"));
    assert!(text.contains("source_url: \"https://example.com/notes/worldbuilding?lang=zh\"\n"));
    assert!(text.contains("source_type: \"web_clipper\"\n"));
    assert!(text.contains("# 世界观资料\n\n长安十二时辰的坊市结构。\n"));
    // YAML frontmatter 中换行符已剥离，不发生 frontmatter 注入
    let fm_end = text[4..].find("\n---\n").expect("frontmatter delimiter");
    let fm = &text[4..4 + fm_end];
    assert_eq!(
        fm.lines().count(),
        4,
        "frontmatter must have exact 4 keys: {fm}"
    );

    let _ = fs::remove_dir_all(&proj_dir);
}

#[tokio::test]
async fn clipper_clip_rejects_readonly_reviewer_token_while_allowing_reads() {
    let proj_dir = make_temp_project("reviewer-readonly");
    let trusted = Arc::new(TrustedWorkspacesStore::in_memory());
    trusted
        .add_root(&proj_dir.to_string_lossy())
        .expect("register trusted workspace");
    let srv = spawn_clipper_server("clip-role-token", trusted).await;
    let reviewer_bearer = "Bearer clip-role-token-reviewer";

    // 1. 只读接口 GET /clipper/status 放行 Reviewer 令牌
    let resp_status = srv
        .client
        .get(format!("{}/clipper/status", srv.base_url))
        .header("Authorization", reviewer_bearer)
        .send()
        .await
        .unwrap();
    assert_eq!(resp_status.status().as_u16(), 200);
    let body_status: serde_json::Value = resp_status.json().await.unwrap();
    assert_eq!(body_status["ok"], json!(true));
    assert_eq!(body_status["profile"], json!("reviewer"));

    // 2. 只读接口 GET /clipper/projects 放行 Reviewer 令牌
    let resp_projects = srv
        .client
        .get(format!("{}/clipper/projects", srv.base_url))
        .header("Authorization", reviewer_bearer)
        .send()
        .await
        .unwrap();
    assert_eq!(resp_projects.status().as_u16(), 200);
    let body_projects: serde_json::Value = resp_projects.json().await.unwrap();
    assert_eq!(body_projects["ok"], json!(true));
    assert_eq!(body_projects["projects"].as_array().map(Vec::len), Some(1));

    // 3. 写接口 POST /clipper/clip 拒绝只读 Reviewer 令牌返回 403 且零文件写入
    let resp_clip = srv
        .client
        .post(format!("{}/clipper/clip", srv.base_url))
        .header("Authorization", reviewer_bearer)
        .json(&json!({
            "title": "Unauthorized Write",
            "url": "https://example.com/readonly",
            "content": "should never be written",
            "projectPath": proj_dir.to_string_lossy(),
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp_clip.status().as_u16(), 403);
    let body_clip: serde_json::Value = resp_clip.json().await.unwrap();
    assert_eq!(body_clip["ok"], json!(false));
    assert_eq!(body_clip["code"], json!("MCP_PROFILE_ESCALATION_FORBIDDEN"));
    assert_eq!(body_clip["tokenProfile"], json!("reviewer"));
    assert!(
        !proj_dir.join("sources").exists(),
        "Reviewer 令牌被拒后绝不能创建 sources 目录或写入任何文件"
    );

    let _ = fs::remove_dir_all(&proj_dir);
}

#[test]
fn sanitize_clip_filename_slug_strips_traversal_controls_and_reserved_names() {
    assert_eq!(
        sanitize_clip_filename_slug("../../../etc/passwd"),
        "etc-passwd"
    );
    assert_eq!(sanitize_clip_filename_slug("CON"), "clip-CON");
    assert_eq!(sanitize_clip_filename_slug("nul"), "clip-nul");
    assert_eq!(
        sanitize_clip_filename_slug("   \x00\x1f...///\\\\   "),
        "untitled-clip"
    );
    assert_eq!(
        sanitize_clip_filename_slug("古风建筑：斗拱与飞檐"),
        "古风建筑：斗拱与飞檐"
    );
}
