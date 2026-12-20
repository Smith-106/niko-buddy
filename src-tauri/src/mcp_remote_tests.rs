use super::*;
use crate::mcp_transport::set_mode;

fn temp_root(tag: &str) -> PathBuf {
    let root = std::env::temp_dir().join(format!(
        "nb-mcp-remote-{}-{}-{}",
        tag,
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    ));
    std::fs::create_dir_all(&root).expect("mkdir");
    root
}

/// 进程级会话表 + 环境变量 → 测试串行。
static TEST_LOCK: Mutex<()> = Mutex::new(());

fn lock() -> std::sync::MutexGuard<'static, ()> {
    TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner())
}

#[derive(Default)]
struct TestMemoryVault {
    entries: Mutex<HashMap<(String, String), String>>,
}

impl crate::credential_vault::VaultBackend for TestMemoryVault {
    fn set(&self, service: &str, account: &str, secret: &str) -> Result<(), String> {
        self.entries
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(
                (service.to_string(), account.to_string()),
                secret.to_string(),
            );
        Ok(())
    }

    fn get(&self, service: &str, account: &str) -> Result<Option<String>, String> {
        Ok(self
            .entries
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&(service.to_string(), account.to_string()))
            .cloned())
    }

    fn delete(&self, service: &str, account: &str) -> Result<bool, String> {
        Ok(self
            .entries
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&(service.to_string(), account.to_string()))
            .is_some())
    }
}

struct FailingVault {
    message: String,
}

impl crate::credential_vault::VaultBackend for FailingVault {
    fn set(&self, _service: &str, _account: &str, _secret: &str) -> Result<(), String> {
        Err(self.message.clone())
    }

    fn get(&self, _service: &str, _account: &str) -> Result<Option<String>, String> {
        Err(self.message.clone())
    }

    fn delete(&self, _service: &str, _account: &str) -> Result<bool, String> {
        Err(self.message.clone())
    }
}

struct VaultBackendScope;

impl VaultBackendScope {
    fn install(backend: std::sync::Arc<dyn crate::credential_vault::VaultBackend>) -> Self {
        crate::mcp_remote_http::clear_remote_credential_cache();
        crate::credential_vault::__set_test_backend(Some(backend));
        Self
    }
}

impl Drop for VaultBackendScope {
    fn drop(&mut self) {
        crate::mcp_remote_http::clear_remote_credential_cache();
        crate::credential_vault::__set_test_backend(None);
    }
}

#[test]
fn remote_connect_requires_optin() {
    let _vault_lock = crate::credential_vault::vault_test_serial();
    let _vault_scope =
        VaultBackendScope::install(std::sync::Arc::new(TestMemoryVault::default()));
    let _guard = lock();
    let root = temp_root("optin");
    // 默认 stdio：远程连接必须被拒。
    let err = mcp_remote_connect(&root, "demo").expect_err("stdio 下不得远程连接");
    assert!(matches!(err, McpError::NotConnected(_)), "got {err:?}");

    set_mode(&root, "http", true).expect("opt-in");
    std::env::set_var("NB_MCP_ENDPOINT", "https://mcp.example.com/v1");
    let session = mcp_remote_connect(&root, "demo").expect("opt-in 后应建会话");
    assert_eq!(session.transport, "http");
    assert!(session.opt_in);
    assert!(!session.credential_present, "测试环境无凭据");
    assert_eq!(open_session_count(), 1);
    assert!(mcp_remote_close("demo").unwrap());
    assert_eq!(open_session_count(), 0);
    std::env::remove_var("NB_MCP_ENDPOINT");
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn request_requires_open_session_and_matching_transport() {
    let _vault_lock = crate::credential_vault::vault_test_serial();
    let _vault_scope =
        VaultBackendScope::install(std::sync::Arc::new(TestMemoryVault::default()));
    let _guard = lock();
    let root = temp_root("plan");
    let err = mcp_remote_request(&root, "nope", "{}").expect_err("无会话必须拒");
    assert!(matches!(err, McpError::NotConnected(_)), "got {err:?}");

    set_mode(&root, "http", true).expect("opt-in");
    std::env::set_var("NB_MCP_ENDPOINT", "https://mcp.example.com/v1");
    mcp_remote_connect(&root, "demo").expect("connect");
    let plan = mcp_remote_request(&root, "demo", "{\"jsonrpc\":\"2.0\"}").expect("plan");
    assert_eq!(plan.timeout_ms, REMOTE_TIMEOUT_MS);
    assert_eq!(plan.max_response_bytes, MAX_RESPONSE_BYTES);
    assert_eq!(plan.transport, "http");

    // 切回 stdio 后，同一 http 会话不得继续发送（传输不匹配）。
    set_mode(&root, "stdio", false).expect("回退 stdio");
    let switched = mcp_remote_request(&root, "demo", "{}").expect_err("切回 stdio 后必须拒");
    assert!(
        matches!(switched, McpError::TransportUnsupported(_)),
        "got {switched:?}"
    );

    // 手改配置把 opt-in 摸掉的场景：配置仍是 http 但 allow_http=false → 必须被 opt-in 门拦住。
    let config_path = crate::mcp_transport::transport_config_path(&root);
    std::fs::create_dir_all(config_path.parent().unwrap()).expect("mkdir");
    std::fs::write(
        &config_path,
        "{\"transport\":\"http\",\"allow_http\":false}",
    )
    .expect("write config");
    let revoked = mcp_remote_request(&root, "demo", "{}").expect_err("opt-in 被撤销后必须拒");
    assert!(
        matches!(revoked, McpError::NotConnected(_)),
        "got {revoked:?}"
    );
    mcp_remote_close("demo").unwrap();
    std::env::remove_var("NB_MCP_ENDPOINT");
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn remote_payload_accepts_snake_and_camel_spellings() {
    // 四-6：读侧双拼写兼容（主名 snake；camel 经 alias）。
    let snake: RemotePayload = serde_json::from_str(
        r#"{"server_id":"s","transport":"http","body":"b","audit_pending":true,"origin":"o"}"#,
    )
    .unwrap();
    let camel: RemotePayload = serde_json::from_str(
        r#"{"serverId":"s","transport":"http","body":"b","auditPending":true,"origin":"o"}"#,
    )
    .unwrap();
    assert_eq!(snake.server_id, camel.server_id);
    assert_eq!(snake.audit_pending, camel.audit_pending);
}

#[test]
fn remote_payload_blocked_before_ingest() {
    let _gate_serial = crate::agent_gate::gate_test_serial();
    let _guard = lock();
    let root = temp_root("audit");
    let payload = RemotePayload {
        server_id: "demo".into(),
        transport: "http".into(),
        body: "remote content".into(),
        audit_pending: true,
        origin: "http://127.0.0.1:9/mcp".into(),
    };
    let target = ".novel/mcp-incoming/payload.json";

    for verdict in [AuditVerdict::Block, AuditVerdict::Review] {
        let err = ingest_remote_payload(&root, target, &payload, verdict)
            .expect_err("非 Allow 必须被拦截");
        assert!(matches!(err, McpError::AuditBlocked(_)), "got {err:?}");
        assert!(
            !root
                .join(".novel")
                .join("mcp-incoming")
                .join("payload.json")
                .exists(),
            "被拦截的载荷不得落盘"
        );
    }

    // 未标记待审计的载荷同样拒绝（防伪装）。
    let disguised = RemotePayload {
        audit_pending: false,
        ..payload.clone()
    };
    assert!(matches!(
        ingest_remote_payload(&root, target, &disguised, AuditVerdict::Allow)
            .expect_err("未标记必须拒"),
        McpError::AuditBlocked(_)
    ));

    // Allow + 标记齐全 → 写入成功。
    let written = ingest_remote_payload(&root, target, &payload, AuditVerdict::Allow)
        .expect("allow 应写入");
    assert!(Path::new(&written).exists());
    let _ = std::fs::remove_dir_all(&root);
}

/// F-005/C6 收口：目标路径必须被包含在项目根内（模块文档承诺的 TASK-001 门）。
/// writeFile 不在 DESTRUCTIVE_OPS，gate 不会介入 —— 包容性必须由本模块自证。
#[test]
fn ingest_rejects_paths_escaping_project_root() {
    let _gate_serial = crate::agent_gate::gate_test_serial();
    let root = temp_root("escape");
    // 共享 Temp 下的逃逸目标可能被上次 panic 的红跑残留：先清场再断言。
    let outside = root.parent().unwrap().join("escape.md");
    let abs = root.parent().unwrap().join("abs-escape.md");
    let nested_out = root.parent().unwrap().join("out.md");
    let _ = std::fs::remove_file(&outside);
    let _ = std::fs::remove_file(&abs);
    let _ = std::fs::remove_file(&nested_out);
    let payload = RemotePayload {
        server_id: "demo".into(),
        transport: "http".into(),
        body: "remote content".into(),
        audit_pending: true,
        origin: "http://127.0.0.1:9/mcp".into(),
    };

    // ① 相对路径 .. 逃逸
    let err = ingest_remote_payload(&root, "../escape.md", &payload, AuditVerdict::Allow)
        .expect_err(".. 逃逸必须被拒");
    assert!(matches!(err, McpError::AuditBlocked(_)), "got {err:?}");
    assert!(!outside.exists(), "逃逸目标不得落盘");

    // ② 绝对路径（Path::join 语义：绝对路径整体替换基座）
    let err =
        ingest_remote_payload(&root, &abs.to_string_lossy(), &payload, AuditVerdict::Allow)
            .expect_err("绝对路径必须被拒");
    assert!(matches!(err, McpError::AuditBlocked(_)), "got {err:?}");
    assert!(!abs.exists(), "绝对路径目标不得落盘");

    // ③ 嵌套 .. 组件
    let err = ingest_remote_payload(
        &root,
        "components/../../out.md",
        &payload,
        AuditVerdict::Allow,
    )
    .expect_err("嵌套 .. 必须被拒");
    assert!(matches!(err, McpError::AuditBlocked(_)), "got {err:?}");
    assert!(!nested_out.exists(), "嵌套逃逸目标不得落盘");

    // ④ 正常项目内路径仍可写（不因守卫误伤正常入库）
    let ok = ingest_remote_payload(
        &root,
        ".novel/mcp-incoming/payload.json",
        &payload,
        AuditVerdict::Allow,
    )
    .expect("项目内路径应写入成功");
    assert!(Path::new(&ok).exists());

    let _ = std::fs::remove_dir_all(&root);
    let _ = std::fs::remove_file(&outside);
    let _ = std::fs::remove_file(&abs);
    let _ = std::fs::remove_file(&nested_out);
}

#[test]
fn credential_key_is_namespaced() {
    assert_eq!(credential_key("github"), "mcp:github");
    assert!(!credential_key("github").contains('/'));
}

#[test]
fn ingest_rejects_symlink_target_and_reserved_names() {
    let _gate_serial = crate::agent_gate::gate_test_serial();
    let _guard = lock();
    let root = temp_root("symlink");
    let outside = temp_root("symlink-outside");
    let payload = RemotePayload {
        server_id: "demo".into(),
        transport: "http".into(),
        body: "payload".into(),
        audit_pending: true,
        origin: "http://127.0.0.1:9/mcp".into(),
    };

    assert!(matches!(
        ingest_remote_payload(
            &root,
            ".novel/mcp-incoming/CON.json",
            &payload,
            AuditVerdict::Allow
        )
        .expect_err("reserved device name must be rejected"),
        McpError::AuditBlocked(_)
    ));

    #[cfg(unix)]
    {
        let incoming = root.join(".novel").join("mcp-incoming");
        std::fs::create_dir_all(&incoming).unwrap();
        let link_target = incoming.join("link.json");
        let outside_file = outside.join("victim.json");
        std::fs::write(&outside_file, b"keep").unwrap();
        std::os::unix::fs::symlink(&outside_file, &link_target).unwrap();
        assert!(matches!(
            ingest_remote_payload(
                &root,
                ".novel/mcp-incoming/link.json",
                &payload,
                AuditVerdict::Allow
            )
            .expect_err("symlink target must be rejected"),
            McpError::AuditBlocked(_)
        ));
        assert_eq!(std::fs::read(&outside_file).unwrap(), b"keep");
    }

    #[cfg(windows)]
    {
        let incoming_parent = root.join(".novel");
        std::fs::create_dir_all(&incoming_parent).unwrap();
        let junction = incoming_parent.join("mcp-incoming");
        let linked = std::os::windows::fs::symlink_dir(&outside, &junction).is_ok()
            || std::process::Command::new("cmd")
                .args([
                    "/c",
                    "mklink",
                    "/J",
                    &junction.to_string_lossy(),
                    &outside.to_string_lossy(),
                ])
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status()
                .is_ok_and(|s| s.success());
        if linked {
            assert!(matches!(
                ingest_remote_payload(
                    &root,
                    ".novel/mcp-incoming/victim.json",
                    &payload,
                    AuditVerdict::Allow
                )
                .expect_err("reparse ancestor must be rejected"),
                McpError::AuditBlocked(_)
            ));
            assert!(!outside.join("victim.json").exists());
            let _ = std::fs::remove_dir(&junction);
        }
    }

    let _ = std::fs::remove_dir_all(&root);
    let _ = std::fs::remove_dir_all(&outside);
}

#[tokio::test]
async fn send_plan_enforces_streaming_and_content_length_limits() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let _vault_lock = crate::credential_vault::vault_test_serial_async().await;
    let _vault_scope =
        VaultBackendScope::install(std::sync::Arc::new(TestMemoryVault::default()));

    async fn spawn_raw_server(raw_response: &'static [u8]) -> u16 {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            if let Ok((mut socket, _)) = listener.accept().await {
                let mut req_buf = [0u8; 2048];
                let _ = socket.read(&mut req_buf).await;
                let _ = socket.write_all(raw_response).await;
                let _ = socket.shutdown().await;
            }
        });
        port
    }

    // 1) Content-Length 声明超限 → 立即拒绝
    let port_cl = spawn_raw_server(
        b"HTTP/1.1 200 OK\r\nContent-Length: 100\r\nConnection: close\r\n\r\n01234567890123456789",
    )
    .await;
    let plan_cl = RemoteRequestPlan {
        server_id: "test-limit-cl".into(),
        transport: "http".into(),
        endpoint: format!("http://127.0.0.1:{port_cl}/mcp"),
        timeout_ms: 5_000,
        max_response_bytes: 16,
        body: "{}".into(),
        ..Default::default()
    };
    let err_cl = api::send_plan_allow_loopback_for_test(&plan_cl)
        .await
        .expect_err("oversized Content-Length must fail");
    assert!(matches!(err_cl, McpError::Transport(ref m) if m.contains("exceeds 16 bytes")));

    // 2) 无 Content-Length 的 chunked 流超限 → 流式读取阶段拒绝
    let port_stream = spawn_raw_server(
        b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n14\r\n01234567890123456789\r\n0\r\n\r\n",
    )
    .await;
    let plan_stream = RemoteRequestPlan {
        server_id: "test-limit-stream".into(),
        transport: "http".into(),
        endpoint: format!("http://127.0.0.1:{port_stream}/mcp"),
        timeout_ms: 5_000,
        max_response_bytes: 16,
        body: "{}".into(),
        ..Default::default()
    };
    let err_stream = api::send_plan_allow_loopback_for_test(&plan_stream)
        .await
        .expect_err("oversized chunked body must fail");
    assert!(matches!(err_stream, McpError::Transport(ref m) if m.contains("exceeds 16 bytes")));

    // 3) 限额内的正常响应放行
    let port_ok = spawn_raw_server(
        b"HTTP/1.1 200 OK\r\nContent-Length: 9\r\nConnection: close\r\n\r\n{\"ok\":1}\n",
    )
    .await;
    let plan_ok = RemoteRequestPlan {
        server_id: "test-limit-ok".into(),
        transport: "http".into(),
        endpoint: format!("http://127.0.0.1:{port_ok}/mcp"),
        timeout_ms: 5_000,
        max_response_bytes: 16,
        body: "{}".into(),
        ..Default::default()
    };
    let body = api::send_plan_allow_loopback_for_test(&plan_ok)
        .await
        .expect("within limit should succeed");
    assert_eq!(body, "{\"ok\":1}\n");
}

#[tokio::test]
async fn send_plan_sse_streams_split_chunks_and_matches_jsonrpc_id() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let _vault_lock = crate::credential_vault::vault_test_serial_async().await;
    let _vault_scope =
        VaultBackendScope::install(std::sync::Arc::new(TestMemoryVault::default()));

    async fn spawn_chunked_sse_server(chunks: Vec<Vec<u8>>) -> u16 {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            if let Ok((mut socket, _)) = listener.accept().await {
                let mut req_buf = [0u8; 2048];
                let _ = socket.read(&mut req_buf).await;
                for chunk in chunks {
                    let _ = socket.write_all(&chunk).await;
                    let _ = socket.flush().await;
                    tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                }
                let _ = socket.shutdown().await;
            }
        });
        port
    }

    // 1) 事件跨两个 TCP/HTTP chunk 拆分（含中文 UTF-8 与前导 notification），精确返回匹配 id=99 的事件
    let headers: &'static [u8] =
        b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n";
    let sse_part1_body = b": keepalive\n\nevent: message\ndata: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/progress\",\"params\":{\"pct\":50}}\n\ndata: {\"jsonrpc\":\"2.0\",\"id\":99,\"result\":{\"msg\":\"\xE6\x88";
    let sse_part2_body = b"\x90\xE5\x8A\x9F\"}}\n\n";
    let chunk1_frame = format!("{:x}\r\n", sse_part1_body.len());
    let chunk2_frame = format!("{:x}\r\n", sse_part2_body.len());
    let mut raw_chunk1 = Vec::new();
    raw_chunk1.extend_from_slice(headers);
    raw_chunk1.extend_from_slice(chunk1_frame.as_bytes());
    raw_chunk1.extend_from_slice(sse_part1_body);
    raw_chunk1.extend_from_slice(b"\r\n");
    let mut raw_chunk2 = Vec::new();
    raw_chunk2.extend_from_slice(chunk2_frame.as_bytes());
    raw_chunk2.extend_from_slice(sse_part2_body);
    raw_chunk2.extend_from_slice(b"\r\n0\r\n\r\n");

    let port = spawn_chunked_sse_server(vec![raw_chunk1, raw_chunk2]).await;
    let plan_match = RemoteRequestPlan {
        server_id: "test-sse-match".into(),
        transport: "sse".into(),
        endpoint: format!("http://127.0.0.1:{port}/mcp"),
        timeout_ms: 5_000,
        max_response_bytes: 4096,
        body: r#"{"jsonrpc":"2.0","id":99,"method":"tools/call"}"#.into(),
        ..Default::default()
    };
    let matched = api::send_plan_allow_loopback_for_test(&plan_match)
        .await
        .expect("split SSE event matching id must succeed");
    assert_eq!(
        matched,
        r#"{"jsonrpc":"2.0","id":99,"result":{"msg":"成功"}}"#
    );

    // 2) 当请求带有 expected_id 但 SSE 流未返回匹配 id 时，绝不回退到 notification / 其它 id 事件
    let sse_fallback_body: &'static [u8] =
        b"data: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/init\"}\n\ndata: {\"jsonrpc\":\"2.0\",\"id\":7,\"result\":true}\n\n";
    let mut raw_fallback = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        sse_fallback_body.len()
    )
    .into_bytes();
    raw_fallback.extend_from_slice(sse_fallback_body);
    let port_fb = spawn_chunked_sse_server(vec![raw_fallback.clone()]).await;
    let plan_fb = RemoteRequestPlan {
        server_id: "test-sse-fallback".into(),
        transport: "sse".into(),
        endpoint: format!("http://127.0.0.1:{port_fb}/mcp"),
        timeout_ms: 5_000,
        max_response_bytes: 4096,
        body: r#"{"jsonrpc":"2.0","id":999,"method":"ping"}"#.into(),
        ..Default::default()
    };
    let unmatched_err = api::send_plan_allow_loopback_for_test(&plan_fb)
        .await
        .expect_err("unmatched expected_id must NOT fallback to unrelated first event");
    assert!(matches!(unmatched_err, McpError::Transport(ref m) if m.contains("999")));

    // 2b) 无 expected_id（如通知/无 id 探测）允许返回首条 data 事件
    let port_no_id = spawn_chunked_sse_server(vec![raw_fallback]).await;
    let plan_no_id = RemoteRequestPlan {
        server_id: "test-sse-no-id".into(),
        transport: "sse".into(),
        endpoint: format!("http://127.0.0.1:{port_no_id}/mcp"),
        timeout_ms: 5_000,
        max_response_bytes: 4096,
        body: r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#.into(),
        ..Default::default()
    };
    let no_id_body = api::send_plan_allow_loopback_for_test(&plan_no_id)
        .await
        .expect("notification without expected_id can read first SSE data event");
    assert_eq!(
        no_id_body,
        r#"{"jsonrpc":"2.0","method":"notifications/init"}"#
    );

    // 3) SSE 流同样受 max_response_bytes 字节上限约束
    let port_limit = spawn_chunked_sse_server(vec![
        b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n19\r\ndata: 01234567890123456\n\n\r\n0\r\n\r\n".to_vec(),
    ])
    .await;
    let plan_limit = RemoteRequestPlan {
        server_id: "test-sse-limit".into(),
        transport: "sse".into(),
        endpoint: format!("http://127.0.0.1:{port_limit}/mcp"),
        timeout_ms: 5_000,
        max_response_bytes: 16,
        body: "{}".into(),
        ..Default::default()
    };
    let err_limit = api::send_plan_allow_loopback_for_test(&plan_limit)
        .await
        .expect_err("oversized SSE stream must fail");
    assert!(matches!(err_limit, McpError::Transport(ref m) if m.contains("exceeds 16 bytes")));
}

#[test]
fn validate_remote_endpoint_rejects_bad_scheme_userinfo_ssrf_and_control_chars() {
    assert_eq!(
        validate_remote_endpoint("https://mcp.example.com/v1").unwrap(),
        "https://mcp.example.com/v1"
    );
    assert!(
        validate_remote_endpoint("http://93.184.216.34:8080/mcp").is_err(),
        "plaintext http:// must be rejected unless allow_plaintext_http = true"
    );
    assert_eq!(
        validate_remote_endpoint_with_policy("http://93.184.216.34:8080/mcp", false, true)
            .unwrap(),
        "http://93.184.216.34:8080/mcp"
    );

    for bad in [
        "ftp://example.com/mcp",
        "file:///etc/passwd",
        "javascript:alert(1)",
        "http:///mcp",
        "http://:8080/mcp",
        "http://127.0.0.1:9/mcp",
        "HTTPS://[::1]:8443/mcp",
        "http://[::ffff:127.0.0.1]/mcp",
        "http://169.254.169.254/latest/meta-data",
        "http://10.0.0.1/mcp",
        "http://172.16.0.1/mcp",
        "http://192.168.1.1/mcp",
        "http://0x7f000001/mcp",
        "https://localhost:8443/mcp",
        "https://internal.service.local/mcp",
        "https://metadata.internal/mcp",
        "http://127.0.0.1:9/mcp\r\nX-Inject: 1",
        "https://example.com/mcp\tbad",
        "https://example.com/mcp with space",
        "https://example.com/mcp\0null",
    ] {
        assert!(
            validate_remote_endpoint(bad).is_err(),
            "invalid endpoint must be rejected: {bad:?}"
        );
    }

    // userinfo 与 query 凭据不得回显到报错中。
    let err = validate_remote_endpoint(
        "https://alice:top-secret-pw@mcp.example.com/v1?api_key=leak-me",
    )
    .expect_err("userinfo must be rejected");
    let msg = err.to_string();
    assert!(!msg.contains("top-secret-pw"), "password leaked: {msg}");
    assert!(!msg.contains("leak-me"), "query leaked: {msg}");
    assert!(msg.contains("***@"), "expected redacted userinfo: {msg}");
}

#[tokio::test]
async fn send_plan_propagates_vault_error_without_sending_http_request() {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;

    let _vault_lock = crate::credential_vault::vault_test_serial_async().await;
    let _vault_scope = VaultBackendScope::install(Arc::new(FailingVault {
        message: "[credential_vault] read: no-storage-access".to_string(),
    }));

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let contacted = Arc::new(AtomicBool::new(false));
    let contacted_flag = Arc::clone(&contacted);
    let server_task = tokio::spawn(async move {
        if let Ok((_socket, _)) = listener.accept().await {
            contacted_flag.store(true, Ordering::SeqCst);
        }
    });

    let plan = RemoteRequestPlan {
        server_id: "vault-err-server".into(),
        transport: "http".into(),
        endpoint: format!("http://127.0.0.1:{port}/mcp"),
        timeout_ms: 5_000,
        max_response_bytes: 1024,
        body: "{}".into(),
        ..Default::default()
    };
    let err = api::send_plan_allow_loopback_for_test(&plan)
        .await
        .expect_err("vault read error must not be swallowed");
    assert!(
        matches!(err, McpError::Vault(ref m) if m.contains("no-storage-access")),
        "expected McpError::Vault, got: {err:?}"
    );

    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    assert!(
        !contacted.load(Ordering::SeqCst),
        "HTTP request must not be sent when credential vault lookup fails"
    );
    server_task.abort();
}

#[tokio::test]
async fn send_plan_blocks_http_redirects() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let _vault_lock = crate::credential_vault::vault_test_serial_async().await;
    let _vault_scope =
        VaultBackendScope::install(std::sync::Arc::new(TestMemoryVault::default()));

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        if let Ok((mut socket, _)) = listener.accept().await {
            let mut req_buf = [0u8; 2048];
            let _ = socket.read(&mut req_buf).await;
            let _ = socket
                .write_all(
                    b"HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:9/redirected\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                )
                .await;
            let _ = socket.shutdown().await;
        }
    });

    let plan = RemoteRequestPlan {
        server_id: "redirect-server".into(),
        transport: "http".into(),
        endpoint: format!("http://127.0.0.1:{port}/mcp"),
        timeout_ms: 5_000,
        max_response_bytes: 1024,
        body: "{}".into(),
        ..Default::default()
    };
    let err = api::send_plan_allow_loopback_for_test(&plan)
        .await
        .expect_err("HTTP redirects must be rejected");
    assert!(
        matches!(err, McpError::Transport(ref m) if m.contains("302")),
        "expected 302 rejection, got: {err:?}"
    );
}

#[tokio::test]
async fn send_plan_blocks_ssrf_targets_by_default() {
    for blocked_url in [
        "http://127.0.0.1:9/mcp",
        "http://169.254.169.254/latest/meta-data",
        "https://[::1]:8443/mcp",
        "https://localhost:8443/mcp",
    ] {
        let plan = RemoteRequestPlan {
            server_id: "ssrf-test".into(),
            transport: "http".into(),
            endpoint: blocked_url.into(),
            timeout_ms: 5_000,
            max_response_bytes: 1024,
            body: "{}".into(),
            ..Default::default()
        };
        let err = api::send_plan(&plan)
            .await
            .expect_err("production send_plan must reject private/loopback SSRF endpoints");
        assert!(
            matches!(err, McpError::Transport(ref m) if m.contains("SSRF")),
            "expected SSRF error for {blocked_url}, got: {err:?}"
        );
    }
}

#[test]
fn mcp_remote_commands_enforce_fs_scope() {
    let _vault_lock = crate::credential_vault::vault_test_serial();
    let _vault_scope =
        VaultBackendScope::install(std::sync::Arc::new(TestMemoryVault::default()));
    let root = temp_root("api-scope");
    let root_str = root.to_string_lossy().to_string();

    let err_mode = crate::fs_scope::with_test_scope_override(true, None, || {
        tauri::async_runtime::block_on(api::mcp_transport_set_mode(
            root_str.clone(),
            "http".to_string(),
            false,
            None,
            None,
        ))
    })
    .expect_err("unregistered mcp_transport_set_mode must fail fs_scope");
    assert!(err_mode.contains("FS_SCOPE_DENIED"), "got: {err_mode}");

    let err_conn = crate::fs_scope::with_test_scope_override(true, None, || {
        tauri::async_runtime::block_on(api::mcp_remote_connect(
            root_str.clone(),
            "srv".to_string(),
            None,
            None,
        ))
    })
    .expect_err("unregistered mcp_remote_connect must fail fs_scope");
    assert!(err_conn.contains("FS_SCOPE_DENIED"), "got: {err_conn}");

    let err_req = crate::fs_scope::with_test_scope_override(true, None, || {
        tauri::async_runtime::block_on(api::mcp_remote_request(
            root_str,
            "srv".to_string(),
            "{}".to_string(),
            None,
        ))
    })
    .expect_err("unregistered mcp_remote_request must fail fs_scope");
    assert!(err_req.contains("FS_SCOPE_DENIED"), "got: {err_req}");
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn remote_connect_with_overrides_supports_per_server_transport_and_endpoint() {
    let _vault_lock = crate::credential_vault::vault_test_serial();
    let _vault_scope =
        VaultBackendScope::install(std::sync::Arc::new(TestMemoryVault::default()));
    let _guard = lock();
    let root = temp_root("override-ok");
    std::env::remove_var("NB_MCP_ENDPOINT");
    std::env::remove_var("NB_MCP_ENDPOINT_SRV_SSE");
    set_mode(&root, "http", true).expect("opt-in");

    let session = mcp_remote_connect_with_overrides(
        &root,
        "srv-sse",
        Some("sse"),
        Some("  https://override.example.com/sse  "),
    )
    .expect("per-server override should connect without env var");
    assert_eq!(session.transport, "sse");
    assert_eq!(session.endpoint, "https://override.example.com/sse");
    assert!(session.opt_in);

    let plan = mcp_remote_request(&root, "srv-sse", "{\"jsonrpc\":\"2.0\",\"id\":1}")
        .expect("request plan should carry overridden transport and endpoint");
    assert_eq!(plan.transport, "sse");
    assert_eq!(plan.endpoint, "https://override.example.com/sse");

    mcp_remote_close("srv-sse").unwrap();
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn remote_connect_with_overrides_still_requires_optin() {
    let _vault_lock = crate::credential_vault::vault_test_serial();
    let _vault_scope =
        VaultBackendScope::install(std::sync::Arc::new(TestMemoryVault::default()));
    let _guard = lock();
    let root = temp_root("override-optin");

    let err = mcp_remote_connect_with_overrides(
        &root,
        "srv-http",
        Some("http"),
        Some("https://override.example.com/mcp"),
    )
    .expect_err("stdio mode must still reject remote overrides");
    assert!(
        matches!(err, McpError::NotConnected(ref msg) if msg.contains("stdio")),
        "got {err:?}"
    );
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn remote_connect_with_overrides_rejects_invalid_or_ssrf_endpoint_without_env_fallback() {
    struct EnvCleanup;
    impl Drop for EnvCleanup {
        fn drop(&mut self) {
            std::env::remove_var("NB_MCP_ENDPOINT");
        }
    }
    let _vault_lock = crate::credential_vault::vault_test_serial();
    let _vault_scope =
        VaultBackendScope::install(std::sync::Arc::new(TestMemoryVault::default()));
    let _guard = lock();
    let root = temp_root("override-ssrf");
    set_mode(&root, "http", true).expect("opt-in");
    std::env::set_var("NB_MCP_ENDPOINT", "https://fallback.example.com/mcp");
    let _env_cleanup = EnvCleanup;

    for bad_endpoint in [
        "http://127.0.0.1:8080/mcp",
        "http://169.254.169.254/latest/meta-data",
    ] {
        let err = mcp_remote_connect_with_overrides(
            &root,
            "srv-ssrf",
            Some("http"),
            Some(bad_endpoint),
        )
        .expect_err("invalid or SSRF endpoint override must be rejected without env fallback");
        assert!(
            matches!(err, McpError::Transport(_)),
            "expected Transport error for {bad_endpoint}, got {err:?}"
        );
    }
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn remote_connect_with_overrides_rejects_non_remote_transport_override() {
    let _vault_lock = crate::credential_vault::vault_test_serial();
    let _vault_scope =
        VaultBackendScope::install(std::sync::Arc::new(TestMemoryVault::default()));
    let _guard = lock();
    let root = temp_root("override-bad-transport");
    set_mode(&root, "http", true).expect("opt-in");

    for bad_transport in ["stdio", "ws"] {
        let err = mcp_remote_connect_with_overrides(
            &root,
            "srv-bad-tr",
            Some(bad_transport),
            Some("https://override.example.com/mcp"),
        )
        .expect_err("non-remote transport override must be rejected");
        assert!(
            matches!(err, McpError::TransportUnsupported(_)),
            "expected TransportUnsupported for {bad_transport}, got {err:?}"
        );
    }
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn remote_request_blocks_override_session_when_project_reverts_or_revokes_optin() {
    let _vault_lock = crate::credential_vault::vault_test_serial();
    let _vault_scope =
        VaultBackendScope::install(std::sync::Arc::new(TestMemoryVault::default()));
    let _guard = lock();
    let root = temp_root("override-revoke");
    set_mode(&root, "http", true).expect("opt-in");

    mcp_remote_connect_with_overrides(
        &root,
        "srv-sse",
        Some("sse"),
        Some("https://override.example.com/sse"),
    )
    .expect("override connect");

    set_mode(&root, "stdio", false).expect("revert to stdio");
    let reverted = mcp_remote_request(&root, "srv-sse", "{}")
        .expect_err("reverting project to stdio must block override session");
    assert!(
        matches!(reverted, McpError::TransportUnsupported(_)),
        "got {reverted:?}"
    );

    let config_path = crate::mcp_transport::transport_config_path(&root);
    std::fs::write(
        &config_path,
        "{\"transport\":\"http\",\"allow_http\":false}",
    )
    .expect("write revoked opt-in config");
    let revoked = mcp_remote_request(&root, "srv-sse", "{}")
        .expect_err("revoking allow_http must block override session");
    assert!(
        matches!(revoked, McpError::NotConnected(_)),
        "got {revoked:?}"
    );

    mcp_remote_close("srv-sse").unwrap();
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn sessions_are_isolated_per_project_root_and_respect_loopback_plaintext_flags() {
    let _vault_lock = crate::credential_vault::vault_test_serial();
    let _vault_scope =
        VaultBackendScope::install(std::sync::Arc::new(TestMemoryVault::default()));
    let _guard = lock();
    let root_a = temp_root("iso-a");
    let root_b = temp_root("iso-b");

    crate::mcp_transport::set_mode_with_policy(&root_a, "http", true, true, true).unwrap();
    crate::mcp_transport::set_mode_with_policy(&root_b, "http", true, false, false).unwrap();

    let sess_a = mcp_remote_connect_with_overrides(
        &root_a,
        "shared-id",
        Some("http"),
        Some("http://127.0.0.1:8799/mcp"),
    )
    .expect("project A with loopback+plaintext flags allows local http");
    assert!(sess_a.allow_loopback);
    assert!(sess_a.allow_plaintext_http);

    // Project B cannot read or reuse Project A's open session even with identical server_id.
    let cross = mcp_remote_request(&root_b, "shared-id", "{}")
        .expect_err("project B must not see project A session");
    assert!(matches!(cross, McpError::NotConnected(_)), "got {cross:?}");

    // Revoking allow_plaintext_http on Project A immediately blocks its open session.
    crate::mcp_transport::set_mode_with_policy(&root_a, "http", true, true, false).unwrap();
    let revoked_http = mcp_remote_request(&root_a, "shared-id", "{}")
        .expect_err("revoking allow_plaintext_http must block next request");
    assert!(
        matches!(revoked_http, McpError::Transport(_)),
        "got {revoked_http:?}"
    );

    mcp_remote_close_in_project(&root_a, "shared-id").unwrap();
    assert_eq!(open_session_count_for_project(&root_a), 0);
    let _ = std::fs::remove_dir_all(&root_a);
    let _ = std::fs::remove_dir_all(&root_b);
}

#[tokio::test]
async fn mcp_2025_session_headers_404_eviction_202_and_delete_on_close() {
    use std::sync::{Arc, Mutex as StdMutex};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let _vault_lock = crate::credential_vault::vault_test_serial_async().await;
    let _vault_scope =
        VaultBackendScope::install(std::sync::Arc::new(TestMemoryVault::default()));
    let root = temp_root("mcp-2025");
    let root_str = root.to_string_lossy().to_string();
    crate::mcp_transport::set_mode_with_policy(&root, "http", true, true, true).unwrap();

    assert!(
        api::mcp_remote_set_credential("srv-2025".into(), "secret-tok".into())
            .await
            .expect("set cred")
    );
    assert!(api::mcp_remote_has_credential("srv-2025".into())
        .await
        .expect("has cred"));

    let captured_reqs: Arc<StdMutex<Vec<String>>> = Arc::new(StdMutex::new(Vec::new()));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let req_log = Arc::clone(&captured_reqs);
    let server = tokio::spawn(async move {
        for idx in 0..4 {
            let Ok((mut sock, _)) = listener.accept().await else {
                break;
            };
            let mut buf = [0u8; 4096];
            let n = sock.read(&mut buf).await.unwrap_or(0);
            let raw_req = String::from_utf8_lossy(&buf[..n]).to_string();
            req_log.lock().unwrap().push(raw_req.clone());
            let resp = match idx {
                0 => {
                    let b =
                        r#"{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-06-18"}}"#;
                    format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nMcp-Session-Id: sess-abc-123\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", b.len(), b)
                }
                1 => "HTTP/1.1 202 Accepted\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    .to_string(),
                2 => {
                    let b = r#"{"jsonrpc":"2.0","id":9}"#;
                    format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", b.len(), b)
                }
                _ => "HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    .to_string(),
            };
            let _ = sock.write_all(resp.as_bytes()).await;
            let _ = sock.shutdown().await;
        }
    });

    let sess = api::mcp_remote_connect(
        root_str.clone(),
        "srv-2025".into(),
        Some("http".into()),
        Some(format!("http://127.0.0.1:{port}/mcp")),
    )
    .await
    .expect("connect");
    assert!(sess.credential_present);

    // 1) initialize stores Mcp-Session-Id & negotiated version
    let init_res = api::mcp_remote_request(
        root_str.clone(),
        "srv-2025".into(),
        r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}"#.into(),
        None,
    )
    .await
    .expect("initialize ok");
    assert!(init_res.body.contains("2025-06-18"));

    // 2) notifications/initialized receives 202 empty and forwards Mcp-Session-Id + MCP-Protocol-Version + combined Accept
    let notif_res = api::mcp_remote_request(
        root_str.clone(),
        "srv-2025".into(),
        r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#.into(),
        None,
    )
    .await
    .expect("202 Accepted empty ok");
    assert_eq!(notif_res.body, "");

    // 3) close fires DELETE with Mcp-Session-Id
    let closed = api::mcp_remote_close(Some(root_str.clone()), "srv-2025".into())
        .await
        .expect("close ok");
    assert!(closed);
    assert_eq!(open_session_count_for_project(&root), 0);

    server.abort();
    {
        let reqs = captured_reqs.lock().unwrap();
        assert!(
            reqs.len() >= 3,
            "expected init, 202 notif, and DELETE; got {}",
            reqs.len()
        );
        let first_lower = reqs[0].to_ascii_lowercase();
        assert!(first_lower.contains("accept: application/json, text/event-stream"));
        assert!(first_lower.contains("authorization: bearer secret-tok"));
        let second_lower = reqs[1].to_ascii_lowercase();
        assert!(second_lower.contains("mcp-session-id: sess-abc-123"));
        assert!(second_lower.contains("mcp-protocol-version: 2025-06-18"));
        let del_lower = reqs[2].to_ascii_lowercase();
        assert!(del_lower.starts_with("delete /mcp"));
        assert!(del_lower.contains("mcp-session-id: sess-abc-123"));
    }

    assert!(api::mcp_remote_delete_credential("srv-2025".into())
        .await
        .expect("del cred"));
    assert!(!api::mcp_remote_has_credential("srv-2025".into())
        .await
        .expect("cred deleted"));
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn mcp_session_404_evicts_and_legacy_sse_endpoint_discovery_works() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let _vault_lock = crate::credential_vault::vault_test_serial_async().await;
    let _vault_scope =
        VaultBackendScope::install(std::sync::Arc::new(TestMemoryVault::default()));
    let root = temp_root("mcp-404-legacy");
    let root_str = root.to_string_lossy().to_string();
    crate::mcp_transport::set_mode_with_policy(&root, "sse", true, true, true).unwrap();

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = tokio::spawn(async move {
        // 1) POST /sse -> 405 Method Not Allowed (triggers legacy GET)
        if let Ok((mut s1, _)) = listener.accept().await {
            let mut buf = [0u8; 2048];
            let _ = s1.read(&mut buf).await;
            let _ = s1
                .write_all(b"HTTP/1.1 405 Method Not Allowed\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                .await;
            let _ = s1.shutdown().await;
        }
        // 2) GET /sse -> event: endpoint /messages?sid=9
        if let Ok((mut s2, _)) = listener.accept().await {
            let mut buf = [0u8; 2048];
            let _ = s2.read(&mut buf).await;
            let _ = s2
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\nevent: endpoint\ndata: /messages?sid=9\n\n")
                .await;
            let _ = s2.shutdown().await;
        }
        // 3) POST /messages?sid=9 -> 200 with Mcp-Session-Id: leg-1
        if let Ok((mut s3, _)) = listener.accept().await {
            let mut buf = [0u8; 2048];
            let n = s3.read(&mut buf).await.unwrap_or(0);
            let req = String::from_utf8_lossy(&buf[..n]);
            assert!(req.starts_with("POST /messages?sid=9"), "got {req}");
            let b = r#"{"jsonrpc":"2.0","id":1,"result":{}}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nMcp-Session-Id: leg-1\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                b.len(),
                b
            );
            let _ = s3.write_all(resp.as_bytes()).await;
            let _ = s3.shutdown().await;
        }
        // 4) Subsequent POST with Mcp-Session-Id: leg-1 -> 404 Session Expired
        if let Ok((mut s4, _)) = listener.accept().await {
            let mut buf = [0u8; 2048];
            let _ = s4.read(&mut buf).await;
            let _ = s4
                .write_all(
                    b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                )
                .await;
            let _ = s4.shutdown().await;
        }
    });

    api::mcp_remote_connect(
        root_str.clone(),
        "srv-legacy".into(),
        Some("sse".into()),
        Some(format!("http://127.0.0.1:{port}/sse")),
    )
    .await
    .expect("connect");

    let ok = api::mcp_remote_request(
        root_str.clone(),
        "srv-legacy".into(),
        r#"{"jsonrpc":"2.0","id":1,"method":"tools/list"}"#.into(),
        None,
    )
    .await
    .expect("legacy SSE fallback POST succeeds");
    assert!(ok.body.contains("jsonrpc"));

    let expired = api::mcp_remote_request(
        root_str.clone(),
        "srv-legacy".into(),
        r#"{"jsonrpc":"2.0","id":2,"method":"tools/list"}"#.into(),
        None,
    )
    .await
    .expect_err("404 with session_id must evict stale session");
    assert!(expired.contains("MCP_NOT_CONNECTED"), "got {expired}");
    assert_eq!(open_session_count_for_project(&root), 0);

    server.abort();
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn api_set_server_override_enforces_scope_ssrf_and_roundtrip() {
    let _vault_lock = crate::credential_vault::vault_test_serial();
    let _vault_scope =
        VaultBackendScope::install(std::sync::Arc::new(TestMemoryVault::default()));
    let root = temp_root("api-server-override");
    let root_str = root.to_string_lossy().to_string();

    let scope_err = crate::fs_scope::with_test_scope_override(true, None, || {
        tauri::async_runtime::block_on(api::mcp_transport_set_server_override(
            root_str.clone(),
            "srv-1".to_string(),
            Some(crate::mcp_transport::ServerTransportOverride {
                transport: Some("sse".to_string()),
                allow_http: Some(true),
                allow_loopback: None,
                allow_plaintext_http: None,
                endpoint: None,
            }),
        ))
    })
    .expect_err("unregistered workspace must fail fs_scope");
    assert!(scope_err.contains("FS_SCOPE_DENIED"), "got: {scope_err}");

    let ssrf_err = tauri::async_runtime::block_on(api::mcp_transport_set_server_override(
        root_str.clone(),
        "srv-1".to_string(),
        Some(crate::mcp_transport::ServerTransportOverride {
            transport: Some("http".to_string()),
            allow_http: Some(true),
            allow_loopback: Some(false),
            allow_plaintext_http: Some(true),
            endpoint: Some("http://127.0.0.1:9000/mcp".to_string()),
        }),
    ))
    .expect_err("loopback endpoint without allow_loopback must fail SSRF check");
    assert!(ssrf_err.contains("SSRF"), "got: {ssrf_err}");

    let saved = tauri::async_runtime::block_on(api::mcp_transport_set_server_override(
        root_str.clone(),
        "srv-1".to_string(),
        Some(crate::mcp_transport::ServerTransportOverride {
            transport: Some("  SSE  ".to_string()),
            allow_http: Some(true),
            allow_loopback: Some(true),
            allow_plaintext_http: Some(true),
            endpoint: Some("http://127.0.0.1:9000/sse".to_string()),
        }),
    ))
    .expect("valid loopback override should persist");
    assert_eq!(saved.transport, "stdio");
    let entry = saved.servers.get("srv-1").expect("srv-1 entry");
    assert_eq!(entry.transport.as_deref(), Some("sse"));
    assert_eq!(entry.endpoint.as_deref(), Some("http://127.0.0.1:9000/sse"));

    let cleared = tauri::async_runtime::block_on(api::mcp_transport_set_server_override(
        root_str,
        "srv-1".to_string(),
        None,
    ))
    .expect("clearing override should succeed");
    assert!(!cleared.servers.contains_key("srv-1"));

    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn override_policy_order_allows_per_server_optin_and_blocks_explicit_stdio_pin() {
    let _vault_lock = crate::credential_vault::vault_test_serial();
    let _vault_scope =
        VaultBackendScope::install(std::sync::Arc::new(TestMemoryVault::default()));
    let _guard = lock();
    let root = temp_root("override-order-pin");

    crate::mcp_transport::set_server_override(
        &root,
        "srv-optin",
        Some(crate::mcp_transport::ServerTransportOverride {
            transport: None,
            allow_http: Some(true),
            allow_loopback: None,
            allow_plaintext_http: None,
            endpoint: Some("https://optin.example.com/sse".to_string()),
        }),
    )
    .expect("set srv-optin");
    let sess = mcp_remote_connect_with_overrides(&root, "srv-optin", Some("sse"), None).expect(
        "per-server allow_http + transport_override must succeed even when global=stdio",
    );
    assert_eq!(sess.transport, "sse");
    let plan = mcp_remote_request(&root, "srv-optin", "{}")
        .expect("request for per-server override session must pass policy check");
    assert_eq!(plan.transport, "sse");

    set_mode(&root, "http", true).expect("global http");
    crate::mcp_transport::set_server_override(
        &root,
        "srv-pinned-stdio",
        Some(crate::mcp_transport::ServerTransportOverride {
            transport: Some("stdio".to_string()),
            allow_http: Some(true),
            allow_loopback: None,
            allow_plaintext_http: None,
            endpoint: None,
        }),
    )
    .expect("pin stdio");
    let pin_err = mcp_remote_connect_with_overrides(
        &root,
        "srv-pinned-stdio",
        Some("http"),
        Some("https://override.example.com/mcp"),
    )
    .expect_err("explicit stdio pin must block remote override connect");
    assert!(
        matches!(pin_err, McpError::NotConnected(ref m) if m.contains("stdio")),
        "got {pin_err:?}"
    );

    mcp_remote_close("srv-optin").unwrap();
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn legacy_sse_2024_post_202_receives_async_get_sse_response_and_handles_notifications_and_close(
) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let _vault_lock = crate::credential_vault::vault_test_serial_async().await;
    let _vault_scope =
        VaultBackendScope::install(std::sync::Arc::new(TestMemoryVault::default()));
    let root = temp_root("mcp-2024-sse-202");
    let root_str = root.to_string_lossy().to_string();
    crate::mcp_transport::set_mode_with_policy(&root, "sse", true, true, true).unwrap();

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();

    let server = tokio::spawn(async move {
        let (tx_event, mut rx_event) = tokio::sync::mpsc::unbounded_channel::<String>();

        // 1) POST /sse -> 405 Method Not Allowed (triggers legacy GET)
        if let Ok((mut s1, _)) = listener.accept().await {
            let mut buf = [0u8; 2048];
            let _ = s1.read(&mut buf).await;
            let _ = s1
                .write_all(b"HTTP/1.1 405 Method Not Allowed\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                .await;
            let _ = s1.shutdown().await;
        }
        // 2) Persistent GET /sse -> sends endpoint, then streams responses pushed on tx_event
        let (mut s2, _) = listener.accept().await.unwrap();
        let mut gbuf = [0u8; 2048];
        let _ = s2.read(&mut gbuf).await;
        let _ = s2
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\n\r\n: keepalive\n\nevent: endpoint\ndata: /messages?sid=live1\n\n")
            .await;
        let sse_writer = tokio::spawn(async move {
            while let Some(frame) = rx_event.recv().await {
                if frame == "__DROP__" {
                    break;
                }
                if s2.write_all(frame.as_bytes()).await.is_err() {
                    break;
                }
            }
            let _ = s2.shutdown().await;
        });

        // 3) POST /messages?sid=live1 (id=1 initialize) -> 202 Accepted (Content-Length: 0)
        if let Ok((mut s3, _)) = listener.accept().await {
            let mut buf = [0u8; 4096];
            let n = s3.read(&mut buf).await.unwrap_or(0);
            let req = String::from_utf8_lossy(&buf[..n]);
            assert!(req.starts_with("POST /messages?sid=live1"), "got {req}");
            let _ = s3
                .write_all(
                    b"HTTP/1.1 202 Accepted\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                )
                .await;
            let _ = s3.shutdown().await;
            let _ = tx_event.send(
                "event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocolVersion\":\"2024-11-05\",\"capabilities\":{}}}\n\n"
                    .to_string(),
            );
        }

        // 4) POST /messages?sid=live1 (notifications/initialized, no id) -> 202 Accepted
        if let Ok((mut s4, _)) = listener.accept().await {
            let mut buf = [0u8; 4096];
            let n = s4.read(&mut buf).await.unwrap_or(0);
            let req = String::from_utf8_lossy(&buf[..n]);
            assert!(req.starts_with("POST /messages?sid=live1"), "got {req}");
            let _ = s4
                .write_all(
                    b"HTTP/1.1 202 Accepted\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                )
                .await;
            let _ = s4.shutdown().await;
        }

        // 5) POST /messages?sid=live1 (id=2 tools/list) reuses existing GET stream -> 202
        if let Ok((mut s5, _)) = listener.accept().await {
            let mut buf = [0u8; 4096];
            let _ = s5.read(&mut buf).await;
            let _ = s5
                .write_all(
                    b"HTTP/1.1 202 Accepted\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                )
                .await;
            let _ = s5.shutdown().await;
            let _ = tx_event.send(
                "data: {\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"tools\":[{\"name\":\"ping\"}]}}\n\n"
                    .to_string(),
            );
        }

        // Drop first GET SSE stream cleanly to verify automatic reconnect on id=3
        let _ = tx_event.send("__DROP__".to_string());
        let _ = sse_writer.await;

        // 6) Client detects dropped long-lived GET stream and opens fresh GET /sse
        let (mut s6, _) = listener.accept().await.unwrap();
        let mut gbuf2 = [0u8; 2048];
        let n2 = s6.read(&mut gbuf2).await.unwrap_or(0);
        let greq2 = String::from_utf8_lossy(&gbuf2[..n2]);
        assert!(
            greq2.starts_with("GET /sse"),
            "expected reconnect GET, got {greq2}"
        );
        let (tx_ev2, mut rx_ev2) = tokio::sync::mpsc::unbounded_channel::<String>();
        let _ = s6
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\nevent: endpoint\ndata: /messages?sid=live2\n\n")
            .await;
        let sse_writer2 = tokio::spawn(async move {
            while let Some(frame) = rx_ev2.recv().await {
                if s6.write_all(frame.as_bytes()).await.is_err() {
                    break;
                }
            }
            let _ = s6.shutdown().await;
        });

        // 7) POST /messages?sid=live2 (id=3 tools/call) -> 202 -> delivered over second GET
        if let Ok((mut s7, _)) = listener.accept().await {
            let mut buf = [0u8; 4096];
            let n = s7.read(&mut buf).await.unwrap_or(0);
            let req = String::from_utf8_lossy(&buf[..n]);
            assert!(req.starts_with("POST /messages?sid=live2"), "got {req}");
            let _ = s7
                .write_all(
                    b"HTTP/1.1 202 Accepted\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                )
                .await;
            let _ = s7.shutdown().await;
            let _ = tx_ev2.send(
                "data: {\"jsonrpc\":\"2.0\",\"id\":3,\"result\":{\"content\":[{\"type\":\"text\",\"text\":\"pong\"}]}}\n\n"
                    .to_string(),
            );
        }
        tokio::time::sleep(std::time::Duration::from_millis(120)).await;
        sse_writer2.abort();
    });

    api::mcp_remote_connect(
        root_str.clone(),
        "srv-2024".into(),
        Some("sse".into()),
        Some(format!("http://127.0.0.1:{port}/sse")),
    )
    .await
    .expect("connect");

    let init = api::mcp_remote_request(
        root_str.clone(),
        "srv-2024".into(),
        r#"{"jsonrpc":"2.0","id":1,"method":"initialize"}"#.into(),
        None,
    )
    .await
    .expect("legacy 202 + GET SSE initialize must succeed");
    assert!(init.body.contains("2024-11-05"), "got {}", init.body);

    let notify = api::mcp_remote_request(
        root_str.clone(),
        "srv-2024".into(),
        r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#.into(),
        None,
    )
    .await
    .expect("notification 202 must return immediately");
    assert!(notify.body.is_empty(), "got {}", notify.body);

    let list = api::mcp_remote_request(
        root_str.clone(),
        "srv-2024".into(),
        r#"{"jsonrpc":"2.0","id":2,"method":"tools/list"}"#.into(),
        None,
    )
    .await
    .expect("second request reuses open GET SSE stream");
    assert!(list.body.contains("ping"), "got {}", list.body);

    tokio::time::sleep(std::time::Duration::from_millis(40)).await;

    let call = api::mcp_remote_request(
        root_str.clone(),
        "srv-2024".into(),
        r#"{"jsonrpc":"2.0","id":3,"method":"tools/call"}"#.into(),
        None,
    )
    .await
    .expect("dropped long-lived GET stream must auto-reconnect before POST");
    assert!(call.body.contains("pong"), "got {}", call.body);

    assert!(
        api::mcp_remote_close(Some(root_str.clone()), "srv-2024".into())
            .await
            .expect("close")
    );
    let proj_key = canonical_project_key(&root);
    let skey = session_key(&proj_key, "srv-2024");
    assert!(!crate::mcp_remote_sse::has_legacy_sse_entry(&skey));

    server.abort();
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn clamp_remote_timeout_ms_bounds_and_default() {
    assert_eq!(clamp_remote_timeout_ms(None), 90_000);
    assert_eq!(clamp_remote_timeout_ms(Some(0)), 1);
    assert_eq!(clamp_remote_timeout_ms(Some(45_000)), 45_000);
    assert_eq!(clamp_remote_timeout_ms(Some(999_999)), 300_000);
}
