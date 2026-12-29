// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

use tokio::net::TcpListener;
use tokio::task::JoinHandle;

use crate::mcp_server::{
    auth::ProfileTokens,
    clipper_auth::{
        is_valid_extension_id, normalize_extension_id, parse_browser_extension_origin,
        ClipperExtensionAllowlist, CLIPPER_ALLOWED_EXTENSIONS_FILENAME,
        MAX_ALLOWED_CLIPPER_EXTENSIONS,
    },
    http_guards::RateLimiter,
    router,
    session::SessionRegistry,
    session::SessionScope,
    tools::build_registry,
    tools::ToolContext,
    trusted_workspaces::TrustedWorkspacesStore,
    ServerState,
};

struct TestClipperServer {
    base_url: String,
    client: reqwest::Client,
    state: Arc<ServerState>,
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

async fn spawn_clipper_server_with_extensions(
    clipper_token: &str,
    allowed_extensions: &[&str],
    trusted: Arc<TrustedWorkspacesStore>,
) -> TestClipperServer {
    let listener = TcpListener::bind(("127.0.0.1", 0))
        .await
        .expect("bind loopback ephemeral port");
    let port = listener.local_addr().expect("local addr").port();
    let state = Arc::new(ServerState {
        // MCP 4 档令牌与 Clipper 专属令牌严格物理隔离（绝不相同）
        tokens: test_tokens(&format!("mcp-profile-{clipper_token}")),
        port,
        registry: Arc::new(build_registry()),
        ctx: Arc::new(ToolContext::for_test()),
        sessions: Arc::new(SessionRegistry::new()),
        trusted_workspaces: trusted,
        granted_scope: SessionScope::Read,
        previous_tokens: None,
        live_tokens: std::sync::RwLock::new(None),
        embedded_channel_secret: String::new(),
        revoked: std::sync::atomic::AtomicBool::new(false),
        rate_limiter: RateLimiter::default_policy(),
    });
    let allowlist = Arc::new(ClipperExtensionAllowlist::in_memory_with_ids(
        allowed_extensions.iter().copied(),
    ));
    state.configure_clipper_auth(clipper_token.to_string(), allowlist);
    let app = router(Arc::clone(&state));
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
        state,
        handle,
    }
}

async fn spawn_clipper_server(
    clipper_token: &str,
    trusted: Arc<TrustedWorkspacesStore>,
) -> TestClipperServer {
    spawn_clipper_server_with_extensions(clipper_token, &[], trusted).await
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

    // 4. 默认白名单为空（fail-closed）：未登记的 chrome-extension Origin 必须被拒（403），GET 与 OPTIONS 均拒绝
    let ext_id = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    let ext_origin = format!("chrome-extension://{ext_id}");
    let resp_unreg_ext = srv
        .client
        .get(format!("{}/clipper/status", srv.base_url))
        .header("Origin", &ext_origin)
        .header("Authorization", "Bearer clip-secret-token")
        .send()
        .await
        .unwrap();
    assert_eq!(resp_unreg_ext.status().as_u16(), 403);
    assert!(resp_unreg_ext
        .headers()
        .get("access-control-allow-origin")
        .is_none());

    let resp_unreg_opt = srv
        .client
        .request(
            reqwest::Method::OPTIONS,
            format!("{}/clipper/clip", srv.base_url),
        )
        .header("Origin", &ext_origin)
        .send()
        .await
        .unwrap();
    assert_eq!(resp_unreg_opt.status().as_u16(), 403);

    // 5. 登记扩展 ID 进入白名单后，精确 Origin 返回 200/204 且下发 CORS 头，其他未登记扩展仍 403
    srv.state
        .sync_clipper_allowed_extensions(vec![ext_id.to_string()]);
    let resp_ok = srv
        .client
        .get(format!("{}/clipper/status", srv.base_url))
        .header("Origin", &ext_origin)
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
        Some(ext_origin.as_str())
    );
    let body_ok: serde_json::Value = resp_ok.json().await.unwrap();
    assert_eq!(body_ok["ok"], json!(true));
    assert_eq!(body_ok["profile"], json!("clipper"));
    assert_eq!(body_ok["scope"], json!("clipper-only"));
    assert_eq!(body_ok["maxBodyBytes"], json!(CLIPPER_MAX_BODY_BYTES));

    let resp_other_ext = srv
        .client
        .get(format!("{}/clipper/status", srv.base_url))
        .header(
            "Origin",
            "chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        )
        .header("Authorization", "Bearer clip-secret-token")
        .send()
        .await
        .unwrap();
    assert_eq!(resp_other_ext.status().as_u16(), 403);

    // 6. 已登记扩展的 OPTIONS 预检 → 204 并精确回显 CORS 头
    let resp_opt = srv
        .client
        .request(
            reqwest::Method::OPTIONS,
            format!("{}/clipper/clip", srv.base_url),
        )
        .header("Origin", &ext_origin)
        .send()
        .await
        .unwrap();
    assert_eq!(resp_opt.status().as_u16(), 204);
    assert_eq!(
        resp_opt
            .headers()
            .get("access-control-allow-origin")
            .and_then(|v| v.to_str().ok()),
        Some(ext_origin.as_str())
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
async fn clipper_rejects_all_mcp_profile_tokens_and_enforces_clipper_only_token() {
    let proj_dir = make_temp_project("clipper-token-isolation");
    let trusted = Arc::new(TrustedWorkspacesStore::in_memory());
    trusted
        .add_root(&proj_dir.to_string_lossy())
        .expect("register trusted workspace");
    let srv = spawn_clipper_server("clip-only-dedicated-token", Arc::clone(&trusted)).await;

    // 1. 全部 4 档高权限 MCP profile 令牌（writer-sub / reviewer / architect / full-legacy）
    //    访问任意 /clipper/* 端点均必须返回 401 且零文件写入
    //    （逐 profile 启独立测试实例，避免 4×3=12 次连续 401 触发单实例认证限流 429）
    let profiles_and_tokens: Vec<_> = srv
        .state
        .tokens
        .entries()
        .into_iter()
        .map(|(p, t)| (p, t.to_string()))
        .collect();
    for (profile, mcp_tok) in profiles_and_tokens {
        let iso_srv = spawn_clipper_server("clip-only-dedicated-token", trusted.clone()).await;
        // 确保测试用 MCP profile 令牌确实是该实例上的有效 MCP 令牌（仅因域隔离在 /clipper/* 被拒）
        let mcp_tok = iso_srv
            .state
            .tokens
            .entries()
            .into_iter()
            .find(|(p, _)| *p == profile)
            .map(|(_, t)| t.to_string())
            .unwrap_or(mcp_tok);
        let bearer = format!("Bearer {mcp_tok}");
        let resp_status = iso_srv
            .client
            .get(format!("{}/clipper/status", iso_srv.base_url))
            .header("Authorization", &bearer)
            .send()
            .await
            .unwrap();
        assert_eq!(
            resp_status.status().as_u16(),
            401,
            "MCP {profile:?} token must be rejected on /clipper/status"
        );

        let resp_projects = iso_srv
            .client
            .get(format!("{}/clipper/projects", iso_srv.base_url))
            .header("Authorization", &bearer)
            .send()
            .await
            .unwrap();
        assert_eq!(
            resp_projects.status().as_u16(),
            401,
            "MCP {profile:?} token must be rejected on /clipper/projects"
        );

        let resp_clip = iso_srv
            .client
            .post(format!("{}/clipper/clip", iso_srv.base_url))
            .header("Authorization", &bearer)
            .json(&json!({
                "title": "Should Not Write",
                "url": "https://example.com/rejected",
                "content": "mcp token must never clip",
                "projectPath": proj_dir.to_string_lossy(),
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(
            resp_clip.status().as_u16(),
            401,
            "MCP {profile:?} token must be rejected on /clipper/clip"
        );
    }
    assert!(
        !proj_dir.join("sources").exists(),
        "MCP 令牌被拒后绝不能创建 sources 目录或写入任何文件"
    );

    // 2. 专属 Clipper 令牌可正常访问 status / projects / clip
    let clip_bearer = "Bearer clip-only-dedicated-token";
    let resp_ok = srv
        .client
        .get(format!("{}/clipper/status", srv.base_url))
        .header("Authorization", clip_bearer)
        .send()
        .await
        .unwrap();
    assert_eq!(resp_ok.status().as_u16(), 200);
    let body_ok: serde_json::Value = resp_ok.json().await.unwrap();
    assert_eq!(body_ok["ok"], json!(true));
    assert_eq!(body_ok["profile"], json!("clipper"));
    assert_eq!(body_ok["scope"], json!("clipper-only"));

    let resp_clip_ok = srv
        .client
        .post(format!("{}/clipper/clip", srv.base_url))
        .header("Authorization", clip_bearer)
        .json(&json!({
            "title": "Allowed Clip",
            "url": "https://example.com/ok",
            "content": "dedicated clipper token succeeds",
            "projectPath": proj_dir.to_string_lossy(),
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp_clip_ok.status().as_u16(), 200);
    assert!(proj_dir.join("sources").join("clipped").is_dir());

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
    assert_eq!(sanitize_clip_filename_slug("COM1"), "clip-COM1");
    assert_eq!(sanitize_clip_filename_slug("LPT9"), "clip-LPT9");
    assert_eq!(
        sanitize_clip_filename_slug("   \x00\x1f...///\\\\   "),
        "untitled-clip"
    );
    assert_eq!(
        sanitize_clip_filename_slug("古风建筑：斗拱与飞檐"),
        "古风建筑：斗拱与飞檐"
    );
    let long_title = "a".repeat(MAX_FILENAME_SLUG_CHARS + 32);
    assert_eq!(
        sanitize_clip_filename_slug(&long_title).chars().count(),
        MAX_FILENAME_SLUG_CHARS
    );
}

#[test]
fn clipper_origin_yaml_markdown_and_dir_helpers_cover_edge_branches() {
    // 1. parse_browser_extension_origin 分支覆盖
    assert_eq!(parse_browser_extension_origin("no-scheme-origin"), None);
    assert_eq!(parse_browser_extension_origin("https://example.com"), None);
    assert_eq!(
        parse_browser_extension_origin("chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"),
        Some("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
    );
    assert_eq!(
        parse_browser_extension_origin("moz-extension://12345678-1234-1234-1234-1234567890ab"),
        Some("12345678-1234-1234-1234-1234567890ab")
    );
    assert_eq!(
        parse_browser_extension_origin("safari-web-extension://ABCDEF1234567890"),
        Some("ABCDEF1234567890")
    );
    assert_eq!(
        parse_browser_extension_origin("chrome-extension://short"),
        None
    );
    assert_eq!(
        parse_browser_extension_origin("chrome-extension://aaaaaaaaaaaaaaaaa/bad"),
        None
    );

    let state = ServerState {
        tokens: test_tokens("origin-mcp-tok"),
        port: 18440,
        registry: Arc::new(build_registry()),
        ctx: Arc::new(ToolContext::for_test()),
        sessions: Arc::new(SessionRegistry::new()),
        trusted_workspaces: Arc::new(TrustedWorkspacesStore::in_memory()),
        granted_scope: SessionScope::Read,
        previous_tokens: None,
        live_tokens: std::sync::RwLock::new(None),
        embedded_channel_secret: String::new(),
        revoked: std::sync::atomic::AtomicBool::new(false),
        rate_limiter: RateLimiter::default_policy(),
    };
    state.configure_clipper_auth(
        "origin-clip-tok".to_string(),
        Arc::new(ClipperExtensionAllowlist::in_memory()),
    );

    // 2. validated_clipper_origin：空头、合法回环、未登记扩展拒绝、登记扩展放行、重复 Origin、非 UTF-8
    let empty_headers = HeaderMap::new();
    assert_eq!(validated_clipper_origin(&state, &empty_headers), Ok(None));

    let mut loopback_headers = HeaderMap::new();
    loopback_headers.insert(ORIGIN, HeaderValue::from_static("http://127.0.0.1:1420"));
    assert_eq!(
        validated_clipper_origin(&state, &loopback_headers),
        Ok(Some("http://127.0.0.1:1420".to_string()))
    );

    let mut ext_headers = HeaderMap::new();
    ext_headers.insert(
        ORIGIN,
        HeaderValue::from_static("chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"),
    );
    assert_eq!(
        validated_clipper_origin(&state, &ext_headers),
        Err(()),
        "空白名单时浏览器扩展 Origin 必须 fail-closed 拒绝"
    );
    state.sync_clipper_allowed_extensions(vec!["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".to_string()]);
    assert_eq!(
        validated_clipper_origin(&state, &ext_headers),
        Ok(Some(
            "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".to_string()
        ))
    );

    let mut dup_headers = HeaderMap::new();
    dup_headers.append(
        ORIGIN,
        HeaderValue::from_static("chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"),
    );
    dup_headers.append(
        ORIGIN,
        HeaderValue::from_static("chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"),
    );
    assert_eq!(validated_clipper_origin(&state, &dup_headers), Err(()));

    let mut non_utf8_headers = HeaderMap::new();
    non_utf8_headers.insert(ORIGIN, HeaderValue::from_bytes(&[0xff, 0xfe]).unwrap());
    assert_eq!(validated_clipper_origin(&state, &non_utf8_headers), Err(()));

    // 3. yaml_double_quoted 与 render_clipped_markdown 边界分支
    assert_eq!(
        yaml_double_quoted("a\\b\"c\nd\re\tf\x07"),
        "\"a\\\\b\\\"c\\nd\\re\\tf\""
    );
    let rendered = render_clipped_markdown(
        "   ",
        "javascript:alert(1)",
        "2026-12-22T00:00:00Z",
        "第一行\r\n第二行",
    );
    assert!(rendered.contains("title: \"Untitled Clip\"\n"));
    assert!(rendered.contains("source_url: \"\"\n"));
    assert!(rendered.contains("\n\n第一行\n第二行\n"));

    // 4. extract_dir_name 与 normalized_dedup_key
    let root_name = extract_dir_name(Path::new("/"));
    assert!(root_name == "/" || root_name == "\\", "got: {root_name}");
    let key = normalized_dedup_key(Path::new("/tmp/DemoBook"));
    assert!(!key.is_empty());
}

async fn spawn_clipper_server_with_state(
    state: Arc<ServerState>,
    clipper_token: &str,
) -> TestClipperServer {
    let listener = TcpListener::bind(("127.0.0.1", 0))
        .await
        .expect("bind loopback ephemeral port");
    let port = listener.local_addr().expect("local addr").port();
    let patched_state = Arc::new(ServerState {
        tokens: state.tokens.clone(),
        port,
        registry: Arc::clone(&state.registry),
        ctx: Arc::clone(&state.ctx),
        sessions: Arc::clone(&state.sessions),
        trusted_workspaces: Arc::clone(&state.trusted_workspaces),
        granted_scope: state.granted_scope,
        previous_tokens: None,
        live_tokens: std::sync::RwLock::new(None),
        embedded_channel_secret: String::new(),
        revoked: std::sync::atomic::AtomicBool::new(
            state.revoked.load(std::sync::atomic::Ordering::Acquire),
        ),
        rate_limiter: RateLimiter::default_policy(),
    });
    patched_state.configure_clipper_auth(
        clipper_token.to_string(),
        Arc::new(ClipperExtensionAllowlist::in_memory()),
    );
    let app = router(Arc::clone(&patched_state));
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
        state: patched_state,
        handle,
    }
}

#[tokio::test]
async fn clipper_guards_cover_host_origin_options_revoked_rate_limit_and_auth_backoff() {
    let trusted = Arc::new(TrustedWorkspacesStore::in_memory());

    // 1. 直接验证 verify_clipper_guards 的 Host 拒绝、MCP 令牌拒绝、撤销令牌、速率限制与认证退避
    let state_limited = ServerState {
        tokens: test_tokens("guard-mcp-tok"),
        port: 18444,
        registry: Arc::new(build_registry()),
        ctx: Arc::new(ToolContext::for_test()),
        sessions: Arc::new(SessionRegistry::new()),
        trusted_workspaces: Arc::clone(&trusted),
        granted_scope: SessionScope::Read,
        previous_tokens: None,
        live_tokens: std::sync::RwLock::new(None),
        embedded_channel_secret: String::new(),
        revoked: std::sync::atomic::AtomicBool::new(false),
        rate_limiter: RateLimiter::new(std::time::Duration::from_secs(60), 1),
    };
    state_limited.configure_clipper_auth(
        "guard-clip-tok".to_string(),
        Arc::new(ClipperExtensionAllowlist::in_memory()),
    );

    let mut bad_host = HeaderMap::new();
    bad_host.insert(
        axum::http::header::HOST,
        HeaderValue::from_static("evil.example:18444"),
    );
    let err_host = verify_clipper_guards(&state_limited, &bad_host, 1).unwrap_err();
    assert_eq!(err_host.status(), StatusCode::FORBIDDEN);

    let mut ok_headers = HeaderMap::new();
    ok_headers.insert(
        axum::http::header::HOST,
        HeaderValue::from_static("127.0.0.1:18444"),
    );
    ok_headers.insert(
        AUTHORIZATION,
        HeaderValue::from_static("Bearer guard-clip-tok"),
    );
    // 已通过合法 Clipper 令牌鉴权的本地高频请求不触发 429 限流
    assert!(verify_clipper_guards(&state_limited, &ok_headers, 2).is_ok());
    assert!(verify_clipper_guards(&state_limited, &ok_headers, 3).is_ok());
    assert!(verify_clipper_guards(&state_limited, &ok_headers, 4).is_ok());

    // 2. 令牌撤销 → 401 auth_revoked
    let state_revoked = ServerState {
        tokens: test_tokens("guard-mcp-tok"),
        port: 18444,
        registry: Arc::new(build_registry()),
        ctx: Arc::new(ToolContext::for_test()),
        sessions: Arc::new(SessionRegistry::new()),
        trusted_workspaces: Arc::clone(&trusted),
        granted_scope: SessionScope::Read,
        previous_tokens: None,
        live_tokens: std::sync::RwLock::new(None),
        embedded_channel_secret: String::new(),
        revoked: std::sync::atomic::AtomicBool::new(true),
        rate_limiter: RateLimiter::default_policy(),
    };
    state_revoked.configure_clipper_auth(
        "guard-clip-tok".to_string(),
        Arc::new(ClipperExtensionAllowlist::in_memory()),
    );
    let err_revoked = verify_clipper_guards(&state_revoked, &ok_headers, 4).unwrap_err();
    assert_eq!(err_revoked.status(), StatusCode::UNAUTHORIZED);

    // 3. 连续认证失败（含使用高权限 MCP 令牌尝试越权）触发 401 及 429 auth_backoff
    let state_backoff = ServerState {
        tokens: test_tokens("guard-mcp-tok"),
        port: 18444,
        registry: Arc::new(build_registry()),
        ctx: Arc::new(ToolContext::for_test()),
        sessions: Arc::new(SessionRegistry::new()),
        trusted_workspaces: Arc::clone(&trusted),
        granted_scope: SessionScope::Read,
        previous_tokens: None,
        live_tokens: std::sync::RwLock::new(None),
        embedded_channel_secret: String::new(),
        revoked: std::sync::atomic::AtomicBool::new(false),
        rate_limiter: RateLimiter::new(std::time::Duration::from_secs(60), 100),
    };
    state_backoff.configure_clipper_auth(
        "guard-clip-tok".to_string(),
        Arc::new(ClipperExtensionAllowlist::in_memory()),
    );
    let mut mcp_auth = HeaderMap::new();
    mcp_auth.insert(
        axum::http::header::HOST,
        HeaderValue::from_static("127.0.0.1:18444"),
    );
    mcp_auth.insert(
        AUTHORIZATION,
        HeaderValue::from_static("Bearer guard-mcp-tok"),
    );
    let err_mcp_tok = verify_clipper_guards(&state_backoff, &mcp_auth, 9).unwrap_err();
    assert_eq!(err_mcp_tok.status(), StatusCode::UNAUTHORIZED);

    let mut bad_auth = HeaderMap::new();
    bad_auth.insert(
        axum::http::header::HOST,
        HeaderValue::from_static("127.0.0.1:18444"),
    );
    bad_auth.insert(AUTHORIZATION, HeaderValue::from_static("Bearer nope"));
    let mut saw_backoff = false;
    for i in 0..20u64 {
        let resp = verify_clipper_guards(&state_backoff, &bad_auth, 10 + i).unwrap_err();
        if resp.status() == StatusCode::TOO_MANY_REQUESTS {
            saw_backoff = true;
            break;
        }
    }
    assert!(
        saw_backoff,
        "repeated auth failures must trigger 429 auth_backoff"
    );
    // 冷却期内继续使用非法 clipper 令牌仍被 429 挡住，但合法 clipper 令牌不被连坐封锁
    let still_backoff = verify_clipper_guards(&state_backoff, &bad_auth, 35).unwrap_err();
    assert_eq!(still_backoff.status(), StatusCode::TOO_MANY_REQUESTS);
    assert!(
        verify_clipper_guards(&state_backoff, &ok_headers, 36).is_ok(),
        "valid clipper token must bypass stale-client auth_backoff"
    );
    // E4-9: 合法 clipper 鉴权成功后清空 CLIPPER_AUTH_BUCKET 失败计数，后续单次非法令牌重新从 401 起算
    let after_ok_bad_auth = verify_clipper_guards(&state_backoff, &bad_auth, 37).unwrap_err();
    assert_eq!(after_ok_bad_auth.status(), StatusCode::UNAUTHORIZED);
    // 未鉴权滑动窗口触顶返回 429
    let state_unauth_rl = ServerState {
        tokens: test_tokens("guard-mcp-tok"),
        port: 18444,
        registry: Arc::new(build_registry()),
        ctx: Arc::new(ToolContext::for_test()),
        sessions: Arc::new(SessionRegistry::new()),
        trusted_workspaces: Arc::clone(&trusted),
        granted_scope: SessionScope::Read,
        previous_tokens: None,
        live_tokens: std::sync::RwLock::new(None),
        embedded_channel_secret: String::new(),
        revoked: std::sync::atomic::AtomicBool::new(false),
        rate_limiter: RateLimiter::new(std::time::Duration::from_secs(60), 0),
    };
    state_unauth_rl.configure_clipper_auth(
        "guard-clip-tok".to_string(),
        Arc::new(ClipperExtensionAllowlist::in_memory()),
    );
    let err_unauth_rl = verify_clipper_guards(&state_unauth_rl, &bad_auth, 38).unwrap_err();
    assert_eq!(err_unauth_rl.status(), StatusCode::TOO_MANY_REQUESTS);

    // 4. OPTIONS 端点：非法 Host(403)、非法 Origin(403)、无 Origin(204)
    let state_arc = Arc::new(state_backoff);
    let resp_opt_host = handle_clipper_options(State(Arc::clone(&state_arc)), bad_host).await;
    assert_eq!(resp_opt_host.status(), StatusCode::FORBIDDEN);

    let mut bad_origin_headers = HeaderMap::new();
    bad_origin_headers.insert(
        axum::http::header::HOST,
        HeaderValue::from_static("127.0.0.1:18444"),
    );
    bad_origin_headers.insert(ORIGIN, HeaderValue::from_static("https://evil.example"));
    let resp_opt_origin =
        handle_clipper_options(State(Arc::clone(&state_arc)), bad_origin_headers).await;
    assert_eq!(resp_opt_origin.status(), StatusCode::FORBIDDEN);

    let mut plain_host = HeaderMap::new();
    plain_host.insert(
        axum::http::header::HOST,
        HeaderValue::from_static("127.0.0.1:18444"),
    );
    let resp_opt_plain = handle_clipper_options(State(Arc::clone(&state_arc)), plain_host).await;
    assert_eq!(resp_opt_plain.status(), StatusCode::NO_CONTENT);

    // 5. GET /clipper/projects 与 POST /clipper/clip 鉴权失败 + 非法 JSON 400
    let srv = spawn_clipper_server("clip-edge-token", trusted).await;
    let resp_proj_unauth = srv
        .client
        .get(format!("{}/clipper/projects", srv.base_url))
        .send()
        .await
        .unwrap();
    assert_eq!(resp_proj_unauth.status().as_u16(), 401);

    let resp_clip_unauth = srv
        .client
        .post(format!("{}/clipper/clip", srv.base_url))
        .body("{}")
        .send()
        .await
        .unwrap();
    assert_eq!(resp_clip_unauth.status().as_u16(), 401);

    let resp_bad_json = srv
        .client
        .post(format!("{}/clipper/clip", srv.base_url))
        .header("Authorization", "Bearer clip-edge-token")
        .header("Content-Type", "application/json")
        .body("{not valid json")
        .send()
        .await
        .unwrap();
    assert_eq!(resp_bad_json.status().as_u16(), 400);
}

#[tokio::test]
async fn clipper_projects_merges_active_bridge_project_and_dedups_trusted_roots() {
    let active_dir = make_temp_project("active-bridge");
    let second_dir = make_temp_project("second-trusted");
    let trusted = Arc::new(TrustedWorkspacesStore::in_memory());
    trusted
        .add_root(&active_dir.to_string_lossy())
        .expect("register active");
    trusted
        .add_root(&second_dir.to_string_lossy())
        .expect("register second");

    let mut ctx = ToolContext::for_test();
    let bridge_clone = ctx.bridge.clone();
    let active_path_str = active_dir.to_string_lossy().to_string();
    ctx.emit_event = Some(Arc::new(move |_event, payload| {
        if let Some(id) = payload.get("id").and_then(|v| v.as_str()) {
            bridge_clone.resolve(
                id,
                crate::mcp_server::state_bridge::BridgeOutcome {
                    ok: true,
                    value: Some(json!({
                        "projectPath": active_path_str,
                        "projectName": "当前在写小说",
                    })),
                    error: None,
                },
            );
        }
        Ok(())
    }));

    let state = Arc::new(ServerState {
        tokens: test_tokens("bridge-tok"),
        port: 0,
        registry: Arc::new(build_registry()),
        ctx: Arc::new(ctx),
        sessions: Arc::new(SessionRegistry::new()),
        trusted_workspaces: trusted,
        granted_scope: SessionScope::Read,
        previous_tokens: None,
        live_tokens: std::sync::RwLock::new(None),
        embedded_channel_secret: String::new(),
        revoked: std::sync::atomic::AtomicBool::new(false),
        rate_limiter: RateLimiter::default_policy(),
    });
    let srv = spawn_clipper_server_with_state(state, "bridge-clip-tok").await;

    let resp = srv
        .client
        .get(format!("{}/clipper/projects", srv.base_url))
        .header("Authorization", "Bearer bridge-clip-tok")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status().as_u16(), 200);
    let body: serde_json::Value = resp.json().await.unwrap();
    let projects = body["projects"].as_array().expect("projects array");
    assert_eq!(
        projects.len(),
        2,
        "active project must be deduplicated against trusted roots"
    );
    assert_eq!(projects[0]["current"], json!(true));
    assert_eq!(projects[0]["name"], json!("当前在写小说"));
    assert_eq!(projects[1]["current"], json!(false));

    let _ = fs::remove_dir_all(&active_dir);
    let _ = fs::remove_dir_all(&second_dir);

    // 验证状态桥回退键名 ("path" / 缺省名称) 分支
    let fallback_dir = make_temp_project("bridge-fallback-key");
    let trusted2 = Arc::new(TrustedWorkspacesStore::in_memory());
    trusted2
        .add_root(&fallback_dir.to_string_lossy())
        .expect("register fallback");
    let mut ctx2 = ToolContext::for_test();
    let bridge2 = ctx2.bridge.clone();
    let fallback_path_str = fallback_dir.to_string_lossy().to_string();
    ctx2.emit_event = Some(Arc::new(move |_event, payload| {
        if let Some(id) = payload.get("id").and_then(|v| v.as_str()) {
            bridge2.resolve(
                id,
                crate::mcp_server::state_bridge::BridgeOutcome {
                    ok: true,
                    value: Some(json!({
                        "path": fallback_path_str,
                        "name": "   ",
                    })),
                    error: None,
                },
            );
        }
        Ok(())
    }));
    let state2 = Arc::new(ServerState {
        tokens: test_tokens("bridge-tok-2"),
        port: 0,
        registry: Arc::new(build_registry()),
        ctx: Arc::new(ctx2),
        sessions: Arc::new(SessionRegistry::new()),
        trusted_workspaces: trusted2,
        granted_scope: SessionScope::Read,
        previous_tokens: None,
        live_tokens: std::sync::RwLock::new(None),
        embedded_channel_secret: String::new(),
        revoked: std::sync::atomic::AtomicBool::new(false),
        rate_limiter: RateLimiter::default_policy(),
    });
    let entries2 = collect_registered_projects(&state2).await;
    assert_eq!(entries2.len(), 1);
    assert!(entries2[0].current);
    assert_eq!(
        entries2[0].name,
        fallback_dir
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or_default()
    );
    let _ = fs::remove_dir_all(&fallback_dir);
}

#[test]
fn clipper_write_and_validate_cover_validation_collision_size_and_symlink_errors() {
    let proj_dir = make_temp_project("write-edges");
    let trusted = Arc::new(TrustedWorkspacesStore::in_memory());
    trusted
        .add_root(&proj_dir.to_string_lossy())
        .expect("register trusted workspace");
    let state = ServerState {
        tokens: test_tokens("write-edge-tok"),
        port: 18445,
        registry: Arc::new(build_registry()),
        ctx: Arc::new(ToolContext::for_test()),
        sessions: Arc::new(SessionRegistry::new()),
        trusted_workspaces: trusted,
        granted_scope: SessionScope::Read,
        previous_tokens: None,
        live_tokens: std::sync::RwLock::new(None),
        embedded_channel_secret: String::new(),
        revoked: std::sync::atomic::AtomicBool::new(false),
        rate_limiter: RateLimiter::default_policy(),
    };

    // 1. validate_registered_project_dir 错误分支
    assert_eq!(
        validate_registered_project_dir(&state, "   ")
            .unwrap_err()
            .0,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        validate_registered_project_dir(&state, "/tmp/bad\0path")
            .unwrap_err()
            .0,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        validate_registered_project_dir(&state, "relative/book")
            .unwrap_err()
            .0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        validate_registered_project_dir(&state, "/").unwrap_err().0,
        StatusCode::FORBIDDEN
    );
    let explicit_dir = make_temp_project("explicit-grant");
    fs_scope::grant_dir_subtree(&explicit_dir).expect("grant explicit dir");
    assert!(validate_registered_project_dir(&state, &explicit_dir.to_string_lossy()).is_ok());
    let _ = fs::remove_dir_all(&explicit_dir);
    let missing_dir = proj_dir.join("does-not-exist-subdir");
    assert_eq!(
        validate_registered_project_dir(&state, &missing_dir.to_string_lossy())
            .unwrap_err()
            .0,
        StatusCode::FORBIDDEN
    );
    let regular_file = proj_dir.join("not-a-dir.txt");
    fs::write(&regular_file, b"hi").unwrap();
    assert_eq!(
        validate_registered_project_dir(&state, &regular_file.to_string_lossy())
            .unwrap_err()
            .0,
        StatusCode::FORBIDDEN
    );

    // 2. 空正文 → 400
    let empty_payload = ClipPayload {
        title: "Empty".into(),
        url: String::new(),
        content: "   \n\t  ".into(),
        project_path: proj_dir.to_string_lossy().to_string(),
    };
    assert_eq!(
        write_clip_file(&state, &empty_payload).unwrap_err().0,
        StatusCode::BAD_REQUEST
    );

    // 3. 连续写入同标题触发同名冲突后缀 -1.md
    let ok_payload = ClipPayload {
        title: "Same Title".into(),
        url: "https://example.com/same".into(),
        content: "body".into(),
        project_path: proj_dir.to_string_lossy().to_string(),
    };
    let r1 = write_clip_file(&state, &ok_payload).expect("first clip");
    let r2 = write_clip_file(&state, &ok_payload).expect("second clip");
    assert_ne!(r1.file_name, r2.file_name);

    // 4. 渲染后 Markdown 超 2 MiB → 413
    let near_limit = ClipPayload {
        title: "Overflow Render".into(),
        url: "https://example.com/big".into(),
        content: "x".repeat(CLIPPER_MAX_BODY_BYTES),
        project_path: proj_dir.to_string_lossy().to_string(),
    };
    assert_eq!(
        write_clip_file(&state, &near_limit).unwrap_err().0,
        StatusCode::PAYLOAD_TOO_LARGE
    );

    // 5. sources/clipped 位置被普通文件占据 → create_dir_all 失败 500
    let blocked_proj = make_temp_project("blocked-clipped");
    state
        .trusted_workspaces
        .add_root(&blocked_proj.to_string_lossy())
        .expect("register blocked proj");
    fs::create_dir_all(blocked_proj.join("sources")).unwrap();
    fs::write(blocked_proj.join("sources").join("clipped"), b"file").unwrap();
    let blocked_payload = ClipPayload {
        title: "Blocked".into(),
        url: String::new(),
        content: "body".into(),
        project_path: blocked_proj.to_string_lossy().to_string(),
    };
    assert_eq!(
        write_clip_file(&state, &blocked_payload).unwrap_err().0,
        StatusCode::INTERNAL_SERVER_ERROR
    );

    // 6. Unix 下验证 symlink 项目根目录与 symlink sources/clipped 拦截 → 403
    #[cfg(unix)]
    {
        let link_proj = std::env::temp_dir().join(format!(
            "niko-clipper-symlink-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::os::unix::fs::symlink(&proj_dir, &link_proj).unwrap();
        assert_eq!(
            validate_registered_project_dir(&state, &link_proj.to_string_lossy())
                .unwrap_err()
                .0,
            StatusCode::FORBIDDEN
        );
        let _ = fs::remove_file(&link_proj);

        let sym_proj = make_temp_project("sym-clipped");
        state
            .trusted_workspaces
            .add_root(&sym_proj.to_string_lossy())
            .expect("register sym proj");
        fs::create_dir_all(sym_proj.join("sources")).unwrap();
        std::os::unix::fs::symlink(&proj_dir, sym_proj.join("sources").join("clipped")).unwrap();
        let sym_payload = ClipPayload {
            title: "Symlink".into(),
            url: String::new(),
            content: "body".into(),
            project_path: sym_proj.to_string_lossy().to_string(),
        };
        assert_eq!(
            write_clip_file(&state, &sym_payload).unwrap_err().0,
            StatusCode::FORBIDDEN
        );
        let _ = fs::remove_dir_all(&sym_proj);

        // 只读 sources/clipped 触发原子落盘 500 错误分支（非 root 运行器有效）
        use std::os::unix::fs::PermissionsExt;
        let ro_proj = make_temp_project("ro-clipped");
        state
            .trusted_workspaces
            .add_root(&ro_proj.to_string_lossy())
            .expect("register ro proj");
        let ro_clipped = ro_proj.join("sources").join("clipped");
        fs::create_dir_all(&ro_clipped).unwrap();
        let _ = fs::set_permissions(&ro_clipped, fs::Permissions::from_mode(0o555));
        let ro_payload = ClipPayload {
            title: "Readonly".into(),
            url: String::new(),
            content: "body".into(),
            project_path: ro_proj.to_string_lossy().to_string(),
        };
        let ro_res = write_clip_file(&state, &ro_payload);
        let _ = fs::set_permissions(&ro_clipped, fs::Permissions::from_mode(0o755));
        if ro_res.is_err() {
            assert_eq!(ro_res.unwrap_err().0, StatusCode::INTERNAL_SERVER_ERROR);
        }
        let _ = fs::remove_dir_all(&ro_proj);
    }

    let _ = fs::remove_dir_all(&proj_dir);
    let _ = fs::remove_dir_all(&blocked_proj);
}

#[tokio::test]
async fn clipper_covers_derives_cors_options_bridge_fallbacks_and_reserved_stems() {
    // 1. 覆盖结构体 Debug / Clone / PartialEq 派生与保留设备名全部分支
    let entry = ClipperProjectEntry {
        path: "/tmp/book".into(),
        name: "book".into(),
        current: true,
    };
    let entry_clone = entry.clone();
    assert_eq!(entry, entry_clone);
    assert!(format!("{entry:?}").contains("book"));

    let payload = ClipPayload {
        title: "T".into(),
        url: "https://example.com".into(),
        content: "body".into(),
        project_path: "/tmp/book".into(),
    };
    assert!(format!("{payload:?}").contains("body"));

    let ok_resp = ClipSuccessResponse {
        ok: true,
        path: "/tmp/book/sources/clipped/a.md".into(),
        relative_path: "sources/clipped/a.md".into(),
        file_name: "a.md".into(),
        bytes_written: 4,
    };
    assert!(format!("{ok_resp:?}").contains("a.md"));

    for stem in ["PRN", "AUX", "COM2", "COM9", "LPT1", "LPT8"] {
        assert_eq!(sanitize_clip_filename_slug(stem), format!("clip-{stem}"));
    }

    // 2. attach_cors 遇非法 header 字符优雅回退（仅写 Vary，不写无效 ACAO）
    let resp_bad_origin = attach_cors(StatusCode::OK.into_response(), Some("bad\r\norigin"));
    assert!(resp_bad_origin
        .headers()
        .get(ACCESS_CONTROL_ALLOW_ORIGIN)
        .is_none());
    assert!(resp_bad_origin.headers().get(VARY).is_some());

    // 3. collect_registered_projects：bridge 返回 Err / 无 projectPath / 已删目录被跳过
    let deleted_dir = make_temp_project("deleted-root");
    let trusted = Arc::new(TrustedWorkspacesStore::in_memory());
    trusted
        .add_root(&deleted_dir.to_string_lossy())
        .expect("register before delete");
    let _ = fs::remove_dir_all(&deleted_dir);

    let mut ctx_err = ToolContext::for_test();
    let bridge_err = ctx_err.bridge.clone();
    ctx_err.emit_event = Some(Arc::new(move |_event, payload| {
        if let Some(id) = payload.get("id").and_then(|v| v.as_str()) {
            bridge_err.resolve(
                id,
                crate::mcp_server::state_bridge::BridgeOutcome {
                    ok: false,
                    value: None,
                    error: Some("bridge unavailable".into()),
                },
            );
        }
        Ok(())
    }));
    let state_err = Arc::new(ServerState {
        tokens: test_tokens("br-err"),
        port: 0,
        registry: Arc::new(build_registry()),
        ctx: Arc::new(ctx_err),
        sessions: Arc::new(SessionRegistry::new()),
        trusted_workspaces: Arc::clone(&trusted),
        granted_scope: SessionScope::Read,
        previous_tokens: None,
        live_tokens: std::sync::RwLock::new(None),
        embedded_channel_secret: String::new(),
        revoked: std::sync::atomic::AtomicBool::new(false),
        rate_limiter: RateLimiter::default_policy(),
    });
    assert!(collect_registered_projects(&state_err).await.is_empty());

    let mut ctx_empty = ToolContext::for_test();
    let bridge_empty = ctx_empty.bridge.clone();
    ctx_empty.emit_event = Some(Arc::new(move |_event, payload| {
        if let Some(id) = payload.get("id").and_then(|v| v.as_str()) {
            bridge_empty.resolve(
                id,
                crate::mcp_server::state_bridge::BridgeOutcome {
                    ok: true,
                    value: Some(json!({})),
                    error: None,
                },
            );
        }
        Ok(())
    }));
    let state_empty = Arc::new(ServerState {
        tokens: test_tokens("br-empty"),
        port: 0,
        registry: Arc::new(build_registry()),
        ctx: Arc::new(ctx_empty),
        sessions: Arc::new(SessionRegistry::new()),
        trusted_workspaces: Arc::clone(&trusted),
        granted_scope: SessionScope::Read,
        previous_tokens: None,
        live_tokens: std::sync::RwLock::new(None),
        embedded_channel_secret: String::new(),
        revoked: std::sync::atomic::AtomicBool::new(false),
        rate_limiter: RateLimiter::default_policy(),
    });
    assert!(collect_registered_projects(&state_empty).await.is_empty());

    // 4. validate_registered_project_dir 拒绝敏感凭据目录（.ssh）
    let ssh_dir = make_temp_project("parent").join(".ssh");
    fs::create_dir_all(&ssh_dir).unwrap();
    assert_eq!(
        validate_registered_project_dir(&state_empty, &ssh_dir.to_string_lossy())
            .unwrap_err()
            .0,
        StatusCode::FORBIDDEN
    );
    let _ = fs::remove_dir_all(ssh_dir.parent().unwrap());

    // 5. OPTIONS /clipper/status 与 /clipper/projects + 带已登记扩展 Origin 的 POST 错误回显 CORS
    let ext_id = "cccccccccccccccccccccccccccccccc";
    let srv = spawn_clipper_server_with_extensions("clip-cors-tok", &[ext_id], trusted).await;
    let ext_origin = format!("chrome-extension://{ext_id}");
    for route in ["/clipper/status", "/clipper/projects"] {
        let resp = srv
            .client
            .request(reqwest::Method::OPTIONS, format!("{}{route}", srv.base_url))
            .header("Origin", &ext_origin)
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status().as_u16(), 204);
    }
    let resp_bad = srv
        .client
        .post(format!("{}/clipper/clip", srv.base_url))
        .header("Origin", &ext_origin)
        .header("Authorization", "Bearer clip-cors-tok")
        .body("not-json")
        .send()
        .await
        .unwrap();
    assert_eq!(resp_bad.status().as_u16(), 400);
    assert_eq!(
        resp_bad
            .headers()
            .get("access-control-allow-origin")
            .and_then(|v| v.to_str().ok()),
        Some(ext_origin.as_str())
    );
}

#[tokio::test(flavor = "current_thread")]
async fn clipper_returns_423_with_cors_when_app_is_locked_and_allows_after_unlock() {
    let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
    assert!(crate::app_lock::is_currently_locked());

    let proj_dir = make_temp_project("app-lock-423");
    let trusted = Arc::new(TrustedWorkspacesStore::in_memory());
    trusted
        .add_root(&proj_dir.to_string_lossy())
        .expect("register trusted workspace");
    let ext_id = "dddddddddddddddddddddddddddddddd";
    let srv = spawn_clipper_server_with_extensions("clip-lock-token", &[ext_id], trusted).await;
    let ext_origin = "chrome-extension://dddddddddddddddddddddddddddddddd";

    // 1. 锁定态下 /clipper/status、/clipper/projects、/clipper/clip 均返回 423 并保留合法 CORS 头
    let resp_status = srv
        .client
        .get(format!("{}/clipper/status", srv.base_url))
        .header("Origin", ext_origin)
        .header("Authorization", "Bearer clip-lock-token")
        .send()
        .await
        .unwrap();
    assert_eq!(resp_status.status().as_u16(), 423);
    assert_eq!(
        resp_status
            .headers()
            .get("access-control-allow-origin")
            .and_then(|v| v.to_str().ok()),
        Some(ext_origin)
    );
    let status_body: serde_json::Value = resp_status.json().await.unwrap();
    assert_eq!(status_body["ok"], json!(false));
    assert_eq!(
        status_body["error"],
        json!("APP_LOCKED: application is locked")
    );

    let resp_projects = srv
        .client
        .get(format!("{}/clipper/projects", srv.base_url))
        .header("Origin", ext_origin)
        .header("Authorization", "Bearer clip-lock-token")
        .send()
        .await
        .unwrap();
    assert_eq!(resp_projects.status().as_u16(), 423);
    assert_eq!(
        resp_projects
            .headers()
            .get("access-control-allow-origin")
            .and_then(|v| v.to_str().ok()),
        Some(ext_origin)
    );

    let resp_clip = srv
        .client
        .post(format!("{}/clipper/clip", srv.base_url))
        .header("Origin", ext_origin)
        .header("Authorization", "Bearer clip-lock-token")
        .json(&json!({
            "title": "Blocked While Locked",
            "url": "https://example.com/locked",
            "content": "must not be written",
            "projectPath": proj_dir.to_string_lossy(),
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp_clip.status().as_u16(), 423);
    assert!(!proj_dir.join("sources").exists());

    // 2. 恶意第三方 Origin 在锁定态仍返回 403，未认证 / 错令牌请求返回 401，绝不通过 423 泄露锁状态
    let resp_evil = srv
        .client
        .get(format!("{}/clipper/status", srv.base_url))
        .header("Origin", "https://evil.example")
        .header("Authorization", "Bearer clip-lock-token")
        .send()
        .await
        .unwrap();
    assert_eq!(resp_evil.status().as_u16(), 403);

    let resp_no_auth = srv
        .client
        .get(format!("{}/clipper/status", srv.base_url))
        .header("Origin", ext_origin)
        .send()
        .await
        .unwrap();
    assert_eq!(resp_no_auth.status().as_u16(), 401);

    let resp_bad_auth = srv
        .client
        .get(format!("{}/clipper/status", srv.base_url))
        .header("Origin", ext_origin)
        .header("Authorization", "Bearer wrong-clip-token")
        .send()
        .await
        .unwrap();
    assert_eq!(resp_bad_auth.status().as_u16(), 401);

    // 3. 解锁后放行
    crate::app_lock::__set_unlocked_for_test(true);
    let resp_ok = srv
        .client
        .get(format!("{}/clipper/status", srv.base_url))
        .header("Origin", ext_origin)
        .header("Authorization", "Bearer clip-lock-token")
        .send()
        .await
        .unwrap();
    assert_eq!(resp_ok.status().as_u16(), 200);
    let ok_body: serde_json::Value = resp_ok.json().await.unwrap();
    assert_eq!(ok_body["ok"], json!(true));

    let _ = fs::remove_dir_all(&proj_dir);
}

#[tokio::test]
async fn g23_clipper_token_rotation_grace_window_and_clear_grace() {
    let trusted = Arc::new(TrustedWorkspacesStore::in_memory());
    let srv = spawn_clipper_server("clip-tok-v1", trusted).await;

    srv.state
        .rotate_clipper_token_in_place("clip-tok-v2".to_string(), 60);

    // 宽限窗内旧 Clipper 令牌放行并附带 x-niko-token-rotated: true
    let resp_old = srv
        .client
        .get(format!("{}/clipper/status", srv.base_url))
        .header("Authorization", "Bearer clip-tok-v1")
        .send()
        .await
        .unwrap();
    assert_eq!(resp_old.status().as_u16(), 200);
    assert_eq!(
        resp_old
            .headers()
            .get("x-niko-token-rotated")
            .and_then(|v| v.to_str().ok()),
        Some("true")
    );

    // 新 Clipper 令牌正常放行且不含旋转告警头
    let resp_new = srv
        .client
        .get(format!("{}/clipper/status", srv.base_url))
        .header("Authorization", "Bearer clip-tok-v2")
        .send()
        .await
        .unwrap();
    assert_eq!(resp_new.status().as_u16(), 200);
    assert!(resp_new.headers().get("x-niko-token-rotated").is_none());

    // 清理宽限窗后旧令牌立即失效（401），新令牌继续有效
    srv.state.clear_grace_tokens();
    let resp_old_after = srv
        .client
        .get(format!("{}/clipper/status", srv.base_url))
        .header("Authorization", "Bearer clip-tok-v1")
        .send()
        .await
        .unwrap();
    assert_eq!(resp_old_after.status().as_u16(), 401);

    let resp_new_after = srv
        .client
        .get(format!("{}/clipper/status", srv.base_url))
        .header("Authorization", "Bearer clip-tok-v2")
        .send()
        .await
        .unwrap();
    assert_eq!(resp_new_after.status().as_u16(), 200);
}

#[test]
fn g23_clipper_extension_allowlist_validation_persistence_and_symlink_rejection() {
    // 1. 合法/非法 ID 校验与规范化
    assert!(is_valid_extension_id("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"));
    assert!(is_valid_extension_id(
        "12345678-1234-1234-1234-1234567890ab"
    ));
    assert!(!is_valid_extension_id("too-short"));
    assert!(!is_valid_extension_id(&"a".repeat(65)));
    assert!(!is_valid_extension_id("aaaaaaaaaaaaaaaa/bad"));
    assert_eq!(
        normalize_extension_id("  ABCDEF1234567890  ").unwrap(),
        "abcdef1234567890"
    );
    assert!(normalize_extension_id("bad_underscore_12345").is_err());

    // 2. 磁盘持久化往返、大小写归一化、去重与删除
    let dir = make_temp_project("allowlist-persist");
    let store = ClipperExtensionAllowlist::load_from_app_data_dir(&dir);
    assert!(store.list().is_empty());
    assert!(!store.is_allowed_origin("chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"));

    let id_a = "ABCDEF1234567890ABCDEF1234567890";
    let id_b = "12345678-1234-1234-1234-1234567890ab";
    let after_add = store.add_id(id_a).expect("add valid extension id");
    assert_eq!(after_add, vec![id_a.to_ascii_lowercase()]);
    assert_eq!(
        store.add_id(id_a).expect("idempotent duplicate add"),
        vec![id_a.to_ascii_lowercase()]
    );
    store.add_id(id_b).expect("add firefox uuid id");
    assert!(dir.join(CLIPPER_ALLOWED_EXTENSIONS_FILENAME).is_file());

    // 重新从磁盘加载，验证持久化生效与多浏览器协议支持
    let reloaded = ClipperExtensionAllowlist::load_from_app_data_dir(&dir);
    assert!(reloaded.is_allowed_origin(&format!("chrome-extension://{id_a}")));
    assert!(reloaded.is_allowed_origin(&format!("moz-extension://{id_b}")));
    assert!(reloaded.is_allowed_origin(&format!("safari-web-extension://{id_a}")));
    assert!(!reloaded.is_allowed_origin("https://example.com"));
    assert!(format!("{reloaded:?}").contains("ClipperExtensionAllowlist"));

    let after_rm = reloaded.remove_id(id_a).expect("remove id_a");
    assert_eq!(after_rm, vec![id_b.to_string()]);
    assert!(!reloaded.is_allowed_origin(&format!("chrome-extension://{id_a}")));

    // 3. 上限保护（MAX_ALLOWED_CLIPPER_EXTENSIONS）
    let full = ClipperExtensionAllowlist::in_memory();
    for i in 0..MAX_ALLOWED_CLIPPER_EXTENSIONS {
        let id = format!("ext-allowlist-id-{i:04}");
        full.add_id(&id).expect("under max limit");
    }
    let overflow_err = full
        .add_id("ext-allowlist-id-9999")
        .expect_err("exceeding max extension count must fail");
    assert!(overflow_err.contains("limit reached"));

    // 4. 损坏 JSON 文件时 fail-closed 返回空白名单，且拒绝覆写原文件（RS-07）
    let corrupt_dir = make_temp_project("allowlist-corrupt");
    let corrupt_path = corrupt_dir.join(CLIPPER_ALLOWED_EXTENSIONS_FILENAME);
    fs::write(&corrupt_path, b"{not valid json").expect("write corrupt json");
    let corrupt_store = ClipperExtensionAllowlist::load_from_app_data_dir(&corrupt_dir);
    assert!(corrupt_store.list().is_empty());
    assert!(corrupt_store.is_load_failed());
    assert!(
        corrupt_store
            .add_id("cccccccccccccccccccccccccccccccc")
            .is_err(),
        "corrupt allowlist must refuse add_id instead of overwriting"
    );
    assert!(
        corrupt_store
            .remove_id("cccccccccccccccccccccccccccccccc")
            .is_err(),
        "corrupt allowlist must refuse remove_id instead of overwriting"
    );
    assert_eq!(
        fs::read(&corrupt_path).expect("corrupt file intact"),
        b"{not valid json"
    );

    // 5. Unix 下拒绝符号链接配置文件（加载 fail-closed、写入返回 Err）
    #[cfg(unix)]
    {
        let sym_dir = make_temp_project("allowlist-symlink");
        let real_target = sym_dir.join("real.json");
        fs::write(
            &real_target,
            br#"{"version":1,"allowedExtensionIds":["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"]}"#,
        )
        .expect("write target");
        let sym_file = sym_dir.join(CLIPPER_ALLOWED_EXTENSIONS_FILENAME);
        std::os::unix::fs::symlink(&real_target, &sym_file).expect("symlink allowlist");
        let sym_store = ClipperExtensionAllowlist::load_from_app_data_dir(&sym_dir);
        assert!(
            sym_store.list().is_empty(),
            "symlink allowlist must fail closed on load"
        );
        assert!(
            sym_store
                .add_id("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb")
                .is_err(),
            "symlink allowlist must reject writes"
        );
        let _ = fs::remove_dir_all(&sym_dir);
    }

    let _ = fs::remove_dir_all(&dir);
    let _ = fs::remove_dir_all(&corrupt_dir);
}

#[test]
fn allocate_unique_clip_filename_falls_back_to_random_suffix_after_99_without_clobbering() {
    let dir = make_temp_project("clip-collision-100");
    let stamp = "20261225-120000";
    let slug = "note";
    fs::write(dir.join(format!("{stamp}-{slug}.md")), b"base").expect("base");
    for suffix in 1..=99u32 {
        fs::write(dir.join(format!("{stamp}-{slug}-{suffix}.md")), b"dup").expect("dup");
    }
    let chosen = super::allocate_unique_clip_filename(&dir, stamp, slug)
        .expect("must allocate random suffix instead of clobbering -99.md");
    assert_ne!(chosen, format!("{stamp}-{slug}-99.md"));
    assert!(chosen.starts_with(&format!("{stamp}-{slug}-")));
    assert!(chosen.ends_with(".md"));
    assert!(!dir.join(&chosen).exists());
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn w4_clipper_write_rejects_when_fs_scope_denies_write() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    let proj = make_temp_project("clip-scope-deny");
    let trusted = Arc::new(TrustedWorkspacesStore::in_memory());
    trusted
        .add_root(&proj.to_string_lossy())
        .expect("trust temp project");
    let state = ServerState {
        tokens: test_tokens("mcp-profile-w4"),
        port: 0,
        registry: Arc::new(build_registry()),
        ctx: Arc::new(ToolContext::for_test()),
        sessions: Arc::new(SessionRegistry::new()),
        trusted_workspaces: trusted,
        granted_scope: SessionScope::Read,
        previous_tokens: None,
        live_tokens: std::sync::RwLock::new(None),
        embedded_channel_secret: String::new(),
        revoked: std::sync::atomic::AtomicBool::new(false),
        rate_limiter: RateLimiter::default_policy(),
    };
    let payload = ClipPayload {
        project_path: proj.to_string_lossy().into_owned(),
        title: "Scope Deny".to_string(),
        url: "https://example.com/a".to_string(),
        content: "Body text".to_string(),
    };
    let (status, msg) = crate::fs_scope::with_test_scope_override(true, None, || {
        super::write_clip_file(&state, &payload).expect_err("fs_scope deny must return 403")
    });
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert!(msg.contains("FS_SCOPE_DENIED"), "{msg}");
    let _ = fs::remove_dir_all(&proj);
}

#[tokio::test(flavor = "current_thread")]
async fn e4_9_clipper_valid_auth_clears_failure_bucket_after_unlock_only() {
    let trusted = Arc::new(TrustedWorkspacesStore::in_memory());
    let state = ServerState {
        tokens: test_tokens("e4-9-mcp-tok"),
        port: 18445,
        registry: Arc::new(build_registry()),
        ctx: Arc::new(ToolContext::for_test()),
        sessions: Arc::new(SessionRegistry::new()),
        trusted_workspaces: trusted,
        granted_scope: SessionScope::Read,
        previous_tokens: None,
        live_tokens: std::sync::RwLock::new(None),
        embedded_channel_secret: String::new(),
        revoked: std::sync::atomic::AtomicBool::new(false),
        rate_limiter: RateLimiter::new(std::time::Duration::from_secs(60), 100),
    };
    state.configure_clipper_auth(
        "e4-9-clip-tok".to_string(),
        Arc::new(ClipperExtensionAllowlist::in_memory()),
    );

    let mut bad_headers = HeaderMap::new();
    bad_headers.insert(
        axum::http::header::HOST,
        HeaderValue::from_static("127.0.0.1:18445"),
    );
    bad_headers.insert(AUTHORIZATION, HeaderValue::from_static("Bearer wrong-tok"));

    let mut ok_headers = HeaderMap::new();
    ok_headers.insert(
        axum::http::header::HOST,
        HeaderValue::from_static("127.0.0.1:18445"),
    );
    ok_headers.insert(
        AUTHORIZATION,
        HeaderValue::from_static("Bearer e4-9-clip-tok"),
    );

    // 先获取全局锁测守卫再触发退避，避免等待互斥锁期间 1s 退避窗口自然过期造成竞态
    let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;

    // 连续鉴权失败触发 CLIPPER_AUTH_BUCKET 退避 (429)
    let mut triggered_backoff = false;
    for i in 0..20u64 {
        let resp = verify_clipper_guards(&state, &bad_headers, i).unwrap_err();
        if resp.status() == StatusCode::TOO_MANY_REQUESTS {
            triggered_backoff = true;
            break;
        }
    }
    assert!(
        triggered_backoff,
        "expected 429 backoff on repeated failures"
    );

    // 锁屏状态下使用合法令牌返回 423 且不得清零失败桶
    let locked_resp = verify_clipper_guards(&state, &ok_headers, 100).unwrap_err();
    assert_eq!(locked_resp.status(), StatusCode::LOCKED);
    assert!(
        state
            .rate_limiter
            .check_auth_backoff_for_bucket(CLIPPER_AUTH_BUCKET, std::time::Instant::now())
            .is_err(),
        "locked 423 response must not clear CLIPPER_AUTH_BUCKET"
    );

    // 持守卫解锁后合法鉴权成功，清零 CLIPPER_AUTH_BUCKET 失败计数与退避状态（避免与其他锁测并发竞态）
    crate::app_lock::__set_unlocked_for_test(true);
    assert!(verify_clipper_guards(&state, &ok_headers, 101).is_ok());
    assert!(
        state
            .rate_limiter
            .check_auth_backoff_for_bucket(CLIPPER_AUTH_BUCKET, std::time::Instant::now())
            .is_ok(),
        "valid unlocked auth must clear CLIPPER_AUTH_BUCKET"
    );
    let fresh_bad = verify_clipper_guards(&state, &bad_headers, 102).unwrap_err();
    assert_eq!(fresh_bad.status(), StatusCode::UNAUTHORIZED);
}
