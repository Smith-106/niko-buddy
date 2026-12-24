// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! `commands::sync_target_webdav` 跨平台（Linux + Windows）高覆盖单元测试。

use super::*;
use base64::Engine as _;
use std::net::{IpAddr, Ipv4Addr};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

struct CapturedHttpRequest {
    raw_head: String,
    body: Vec<u8>,
}

async fn read_http_request(socket: &mut tokio::net::TcpStream) -> CapturedHttpRequest {
    let mut raw = Vec::new();
    let mut chunk = [0u8; 2048];
    let header_end = loop {
        let n = tokio::time::timeout(Duration::from_secs(3), socket.read(&mut chunk))
            .await
            .expect("mock server read timeout")
            .expect("mock server read error");
        if n == 0 {
            break raw.len();
        }
        raw.extend_from_slice(&chunk[..n]);
        if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos + 4;
        }
    };
    let head = String::from_utf8_lossy(&raw[..header_end]).to_string();
    let content_len = head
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
    let mut body = raw[header_end..].to_vec();
    while body.len() < content_len {
        let n = tokio::time::timeout(Duration::from_secs(3), socket.read(&mut chunk))
            .await
            .expect("mock server body read timeout")
            .expect("mock server body read error");
        if n == 0 {
            break;
        }
        body.extend_from_slice(&chunk[..n]);
    }
    body.truncate(content_len);
    CapturedHttpRequest {
        raw_head: head,
        body,
    }
}

async fn spawn_one_shot_bytes(
    response: Vec<u8>,
) -> (String, tokio::task::JoinHandle<CapturedHttpRequest>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let handle = tokio::spawn(async move {
        let (mut socket, _) = tokio::time::timeout(Duration::from_secs(5), listener.accept())
            .await
            .expect("accept timeout")
            .expect("accept");
        let captured = read_http_request(&mut socket).await;
        let _ = socket.write_all(&response).await;
        let _ = socket.shutdown().await;
        captured
    });
    (format!("http://{addr}"), handle)
}

async fn closed_loopback_endpoint() -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    drop(listener);
    format!("http://{addr}")
}

fn make_cache_key(tag: &str, port: u16) -> WebDavPinnedClientKey {
    WebDavPinnedClientKey {
        host: format!("cov-{tag}-{}.example.test", uuid::Uuid::new_v4().simple()),
        port,
        proxy_signature: WEBDAV_PROXY_SIGNATURE,
        resolved_addrs: vec![SocketAddr::new(
            IpAddr::V4(Ipv4Addr::new(93, 184, 216, 34)),
            port,
        )],
    }
}

#[test]
fn base64_encode_covers_all_padding_remainders_utf8_and_binary() {
    let vectors: [(&[u8], &str); 8] = [
        (b"", ""),
        (b"f", "Zg=="),
        (b"fo", "Zm8="),
        (b"foo", "Zm9v"),
        (b"foob", "Zm9vYg=="),
        (b"fooba", "Zm9vYmE="),
        (b"foobar", "Zm9vYmFy"),
        (&[0x00, 0xff, 0xfb, 0x3e, 0x3f], "AP/7Pj8="),
    ];
    for (input, expected) in vectors {
        assert_eq!(base64_encode(input), expected);
        assert_eq!(
            base64_encode(input),
            base64::engine::general_purpose::STANDARD.encode(input)
        );
    }

    let utf8 = "作者:口令-测试!".as_bytes();
    assert_eq!(
        base64_encode(utf8),
        base64::engine::general_purpose::STANDARD.encode(utf8)
    );
}

#[test]
fn encode_authorization_covers_basic_bearer_utf8_and_rejections() {
    assert_eq!(
        encode_authorization("alice:secret").expect("user:pass"),
        "Basic YWxpY2U6c2VjcmV0"
    );
    assert_eq!(
        encode_authorization("user:p:a:s:s").expect("colon in password"),
        format!(
            "Basic {}",
            base64::engine::general_purpose::STANDARD.encode("user:p:a:s:s")
        )
    );
    assert_eq!(
        encode_authorization("用户:密码").expect("utf8 user:pass"),
        format!(
            "Basic {}",
            base64::engine::general_purpose::STANDARD.encode("用户:密码")
        )
    );
    assert_eq!(
        encode_authorization("Basic dXNlcjpwYXNz").expect("pre-encoded Basic"),
        "Basic dXNlcjpwYXNz"
    );
    assert_eq!(
        encode_authorization("basic dXNlcjpwYXNz").expect("lowercase basic"),
        "basic dXNlcjpwYXNz"
    );
    assert_eq!(
        encode_authorization("Bearer jwt-token-123").expect("Bearer"),
        "Bearer jwt-token-123"
    );
    assert_eq!(
        encode_authorization("bearer tok-abc").expect("lowercase bearer"),
        "bearer tok-abc"
    );

    for empty_tok in ["Basic ", "Basic   ", "Bearer ", "bearer \t"] {
        let err = encode_authorization(empty_tok).expect_err("empty token after scheme");
        assert!(err.contains("empty token"), "{err}");
    }
    for invalid in ["", "no-colon-no-space", "Digest abc123", "Token xyz"] {
        let err = encode_authorization(invalid).expect_err("invalid auth format");
        assert!(err.contains("credential must be"), "{err}");
    }
}

#[test]
fn webdav_client_cache_store_get_evict_expiry_and_capacity() {
    let client = build_sync_http_client(None).expect("client");
    let key = make_cache_key("basic", 443);

    assert!(get_cached_webdav_client(&key).is_none());
    store_cached_webdav_client(key.clone(), client.clone());
    assert!(get_cached_webdav_client(&key).is_some());

    // `None` 驱逐不得误删既有项
    evict_cached_webdav_client(&None);
    assert!(get_cached_webdav_client(&key).is_some());

    evict_cached_webdav_client(&Some(key.clone()));
    assert!(get_cached_webdav_client(&key).is_none());

    // TTL 过期淘汰路径
    if let Some(expired_at) =
        Instant::now().checked_sub(WEBDAV_PINNED_CLIENT_TTL + Duration::from_secs(5))
    {
        let expired_key = make_cache_key("expired", 443);
        {
            let mut guard = webdav_client_cache()
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            guard.insert(
                expired_key.clone(),
                CachedWebDavClient {
                    client: client.clone(),
                    created_at: expired_at,
                },
            );
        }
        assert!(get_cached_webdav_client(&expired_key).is_none());
    }

    // 满容（WEBDAV_PINNED_CLIENT_MAX_ENTRIES）时覆盖已有键与淘汰最旧键
    let mut keys = Vec::with_capacity(WEBDAV_PINNED_CLIENT_MAX_ENTRIES + 1);
    for idx in 0..WEBDAV_PINNED_CLIENT_MAX_ENTRIES {
        let k = make_cache_key(&format!("cap-{idx}"), 443 + (idx as u16));
        store_cached_webdav_client(k.clone(), client.clone());
        keys.push(k);
    }
    if let Some(older) = Instant::now().checked_sub(Duration::from_secs(10)) {
        let mut guard = webdav_client_cache()
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(entry) = guard.get_mut(&keys[0]) {
            entry.created_at = older;
        }
    }
    // 已有键更新不触发逐出
    store_cached_webdav_client(keys[1].clone(), client.clone());
    assert!(get_cached_webdav_client(&keys[1]).is_some());

    // 插入第 33 个新键触发最旧键淘汰
    let overflow_key = make_cache_key("cap-overflow", 9443);
    store_cached_webdav_client(overflow_key.clone(), client);
    assert!(get_cached_webdav_client(&overflow_key).is_some());
    {
        let guard = webdav_client_cache()
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        assert!(guard.len() <= WEBDAV_PINNED_CLIENT_MAX_ENTRIES);
    }

    // 清理测试注入键，避免影响并行用例
    evict_cached_webdav_client(&Some(overflow_key));
    for k in keys {
        evict_cached_webdav_client(&Some(k));
    }
}

#[test]
fn build_sync_http_client_handles_user_agent_variants() {
    assert!(build_sync_http_client(None).is_ok());
    assert!(build_sync_http_client(Some("NikoBuddy-Coverage/1.0")).is_ok());
    let err = build_sync_http_client(Some("invalid\r\nuser-agent"))
        .expect_err("CRLF in user-agent must fail");
    assert!(err.contains("build http client failed"), "{err}");
}

#[test]
fn webdav_target_url_for_normalizes_endpoint_root_and_path() {
    let with_root = WebDavTarget::new("https://dav.example.com///", "/team/sync/", "nb:webdav:a");
    assert_eq!(
        with_root.url_for("rev-1/manifest.json"),
        "https://dav.example.com/team/sync/rev-1/manifest.json"
    );
    assert_eq!(
        with_root.url_for("/rev-1/blocks/abc"),
        "https://dav.example.com/team/sync/rev-1/blocks/abc"
    );

    let empty_root = WebDavTarget::new("https://dav.example.com/", "/", "nb:webdav:a");
    assert_eq!(
        empty_root.url_for("rev-1/manifest.json"),
        "https://dav.example.com/rev-1/manifest.json"
    );
    assert_eq!(
        empty_root.url_for("/rev-1/manifest.json"),
        "https://dav.example.com/rev-1/manifest.json"
    );
}

#[test]
fn validate_propfind_response_checks_status_and_xml_media_types() {
    for ok_ct in [
        "application/xml",
        "application/xml; charset=utf-8",
        "TEXT/XML; charset=ISO-8859-1",
        "application/dav+xml",
        "  application/atom+xml ; version=1 ",
    ] {
        validate_propfind_response(
            reqwest::StatusCode::MULTI_STATUS,
            Some(ok_ct),
            "https://dav.example.com",
        )
        .unwrap_or_else(|e| panic!("expected ok for {ok_ct}: {e}"));
    }

    for bad_status in [
        reqwest::StatusCode::OK,
        reqwest::StatusCode::UNAUTHORIZED,
        reqwest::StatusCode::NOT_FOUND,
        reqwest::StatusCode::INTERNAL_SERVER_ERROR,
    ] {
        let err = validate_propfind_response(
            bad_status,
            Some("application/xml"),
            "https://dav.example.com",
        )
        .expect_err("non-207 status must fail");
        assert!(err.contains("expected 207 Multi-Status"), "{err}");
    }

    for bad_ct in [
        None,
        Some(""),
        Some("text/html"),
        Some("application/xhtml+xml; charset=utf-8"),
        Some("application/json"),
        Some("text/plain"),
    ] {
        let err = validate_propfind_response(
            reqwest::StatusCode::MULTI_STATUS,
            bad_ct,
            "https://dav.example.com",
        )
        .expect_err("non-XML or HTML Content-Type must fail");
        assert!(err.contains("non-XML Content-Type"), "{err}");
    }
}

#[test]
fn parse_xml_tag_local_name_covers_namespaces_self_closing_and_malformed() {
    assert_eq!(
        parse_xml_tag_local_name("multistatus xmlns=\"DAV:\""),
        Some((false, false, "multistatus".to_string()))
    );
    assert_eq!(
        parse_xml_tag_local_name("ns_0.a-1:HREF xmlns=\"DAV:\""),
        Some((false, false, "href".to_string()))
    );
    assert_eq!(
        parse_xml_tag_local_name("/  D:Response "),
        Some((true, false, "response".to_string()))
    );
    assert_eq!(
        parse_xml_tag_local_name("d:response/"),
        Some((false, true, "response".to_string()))
    );
    assert_eq!(
        parse_xml_tag_local_name("href /"),
        Some((false, true, "href".to_string()))
    );
    assert_eq!(
        parse_xml_tag_local_name("/href/"),
        Some((true, false, "href".to_string()))
    );

    for rejected in [
        "",
        "   ",
        "?xml version=\"1.0\"?",
        "!DOCTYPE html",
        "!-- comment --",
        "/",
        "  /  ",
        ":href",
        "d:",
        "bad$ns:href",
        "d:bad.local",
        "bad$local",
    ] {
        assert_eq!(
            parse_xml_tag_local_name(rejected),
            None,
            "expected None for tag_inner={rejected:?}"
        );
    }
}

#[test]
fn is_safe_webdav_href_and_origin_verification_cover_security_boundaries() {
    for safe in [
        "/dav/demo/rev-1/manifest.json",
        "blocks/abc123",
        "/dav/a%20b/file.json?v=1#frag",
        "/dav/a:b/file.json",
        "/dav/ok?next=..",
        "https://dav.example.com/root/manifest.json",
        "HTTP://DAV.EXAMPLE.COM:80/root/item",
    ] {
        assert!(is_safe_webdav_href(safe), "expected safe href: {safe}");
    }

    for unsafe_href in [
        "",
        "   ",
        "/dav\\evil",
        "/dav/nul\0char",
        "/dav/line\nbreak",
        "/dav/tab\tchar",
        "//evil.example.net/dav",
        "javascript:alert(1)",
        "file:///etc/passwd",
        "data:text/plain,hello",
        "ftp://dav.example.com/a",
        "..",
        "/dav/../etc/passwd",
        "/dav/%2e%2e/etc/passwd",
        "/dav/%2E%2E/etc/passwd",
        "/dav/.%2e/secret",
        "/dav/%2e./secret",
        "/dav/../ok?x=1",
    ] {
        assert!(
            !is_safe_webdav_href(unsafe_href),
            "expected unsafe href rejected: {unsafe_href:?}"
        );
    }

    // 同源校验：相对路径直接放行，绝对 URL 校验 scheme/host/port
    assert!(verify_href_origin_matches_endpoint("/dav/file", "https://dav.example.com").is_ok());
    assert!(verify_href_origin_matches_endpoint(
        "https://DAV.EXAMPLE.COM:443/dav/file",
        "https://dav.example.com/root"
    )
    .is_ok());
    assert!(verify_href_origin_matches_endpoint(
        "http://127.0.0.1:8080/dav/file",
        "http://127.0.0.1:8080"
    )
    .is_ok());

    for (href, ep, expected_err) in [
        (
            "http://dav.example.com/dav/file",
            "https://dav.example.com",
            "cross-origin",
        ),
        (
            "https://evil.example.net/dav/file",
            "https://dav.example.com",
            "cross-origin",
        ),
        (
            "https://dav.example.com:8443/dav/file",
            "https://dav.example.com",
            "cross-origin",
        ),
        (
            "https://[::1",
            "https://dav.example.com",
            "malformed absolute href",
        ),
        (
            "https://dav.example.com/dav/file",
            "not-a-valid-url",
            "invalid WebDAV endpoint",
        ),
    ] {
        let err = verify_href_origin_matches_endpoint(href, ep)
            .expect_err("origin verification must fail");
        assert!(err.contains(expected_err), "href={href} ep={ep} err={err}");
    }
}

#[test]
fn scan_extract_and_parse_propfind_hrefs_cover_edge_cases_and_large_xml() {
    // 边界：自闭合 response/href、空 href、嵌套非 href 闭合标签、注释、未闭合注释/标签、多余闭合 response
    let tricky_xml = concat!(
        "<?xml version=\"1.0\"?>",
        "<D:multistatus xmlns:D=\"DAV:\">",
        "</D:response>",
        "<D:response/>",
        "<D:href>/outside/response/ignored</D:href>",
        "<D:response>",
        "  <D:href/>",
        "  <D:href>   </D:href>",
        "  <D:href>/dav/with/inner</other></D:href>",
        "  <D:response><D:href>https://dav.example.com/dav/nested%20ok</D:href></D:response>",
        "</D:response>",
        "<!-- unclosed comment at tail"
    );
    let (has_ms, raw_hrefs) = scan_webdav_multistatus(tricky_xml);
    assert!(has_ms);
    assert_eq!(
        raw_hrefs,
        vec![
            "/dav/with/inner</other>",
            "https://dav.example.com/dav/nested%20ok",
        ]
    );
    let parsed = parse_propfind_hrefs(tricky_xml, "https://dav.example.com").expect("valid");
    assert_eq!(parsed.len(), 2);

    // 截断/未闭合标签与未闭合 href 不得 panic 或死循环
    for truncated in [
        "<d:multistatus><d:response><d:href>/dav/no-close",
        "<d:multistatus><d:response><d:href>/dav/half-close</d:href",
        "<d:multistatus><d:response><d:href>/dav/ok</d:href></d:response><unclosed",
    ] {
        let (ms, _) = scan_webdav_multistatus(truncated);
        assert!(ms);
    }

    // 空 multistatus 返回空列表
    let empty_ms = "<multistatus xmlns=\"DAV:\"></multistatus>";
    assert!(parse_propfind_hrefs(empty_ms, "https://dav.example.com")
        .expect("empty multistatus")
        .is_empty());
    assert!(extract_hrefs(empty_ms).is_empty());

    // 非安全 scheme 被 parse_propfind_hrefs 拦截，也被 extract_hrefs 过滤
    let bad_scheme_xml =
        "<d:multistatus><d:response><d:href>javascript:alert(1)</d:href></d:response></d:multistatus>";
    assert!(extract_hrefs(bad_scheme_xml).is_empty());
    let err = parse_propfind_hrefs(bad_scheme_xml, "https://dav.example.com")
        .expect_err("unsafe href must fail");
    assert!(err.contains("unsafe href"), "{err}");

    // 大体量深嵌套 XML（200 条目）
    let mut big_xml = String::from("<ns:multistatus xmlns:ns=\"DAV:\">");
    for idx in 0..200 {
        big_xml.push_str(&format!(
            "<ns:response><ns:propstat><ns:prop><ns:href>/dav/rev-1/blocks/b{idx:03}</ns:href></ns:prop></ns:propstat></ns:response>"
        ));
    }
    big_xml.push_str("</ns:multistatus>");
    let big_parsed = parse_propfind_hrefs(&big_xml, "https://dav.example.com").expect("big xml");
    assert_eq!(big_parsed.len(), 200);
    assert_eq!(big_parsed[0], "/dav/rev-1/blocks/b000");
    assert_eq!(big_parsed[199], "/dav/rev-1/blocks/b199");
}

#[tokio::test]
async fn read_response_bounded_covers_content_length_chunked_overflow_and_truncation() {
    let client = build_sync_http_client(None).expect("client");

    // 1) Content-Length 正常读取
    let (ep_ok, h_ok) = spawn_one_shot_bytes(
        b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\nConnection: close\r\n\r\nhello".to_vec(),
    )
    .await;
    let resp = client.get(&ep_ok).send().await.expect("send");
    let body = read_response_bounded(resp, 16, "GET").await.expect("ok");
    assert_eq!(body, b"hello");
    let _ = h_ok.await.expect("server join");

    // 2) Content-Length 超限快拒
    let (ep_cl, h_cl) = spawn_one_shot_bytes(
        b"HTTP/1.1 200 OK\r\nContent-Length: 1024\r\nConnection: close\r\n\r\nhi".to_vec(),
    )
    .await;
    let resp = client.get(&ep_cl).send().await.expect("send");
    let err = read_response_bounded(resp, 64, "PROPFIND")
        .await
        .expect_err("declared Content-Length overflow");
    assert!(err.contains("Content-Length=1024"), "{err}");
    let _ = h_cl.await.expect("server join");

    // 3) Chunked 正常流式拼接
    let chunked = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n";
    let (ep_chk, h_chk) = spawn_one_shot_bytes(chunked.to_vec()).await;
    let resp = client.get(&ep_chk).send().await.expect("send");
    let body = read_response_bounded(resp, 16, "GET")
        .await
        .expect("chunked ok");
    assert_eq!(body, b"hello world");
    let _ = h_chk.await.expect("server join");

    // 4) Chunked 无 Content-Length 逐 chunk 超限拦截
    let (ep_chk_over, h_chk_over) = spawn_one_shot_bytes(chunked.to_vec()).await;
    let resp = client.get(&ep_chk_over).send().await.expect("send");
    let err = read_response_bounded(resp, 8, "GET")
        .await
        .expect_err("chunked overflow");
    assert!(err.contains("response exceeds 8 bytes"), "{err}");
    let _ = h_chk_over.await.expect("server join");

    // 5) 截断 chunked 流触发读取错误
    let truncated =
        b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n10\r\nabc";
    let (ep_trunc, h_trunc) = spawn_one_shot_bytes(truncated.to_vec()).await;
    let resp = client.get(&ep_trunc).send().await.expect("send");
    let err = read_response_bounded(resp, 64, "GET")
        .await
        .expect_err("truncated chunked stream");
    assert!(err.contains("read GET body failed"), "{err}");
    let _ = h_trunc.await.expect("server join");
}

#[tokio::test]
async fn webdav_target_authorization_and_pinned_client_validation_paths() {
    // 1) test override 凭据直接返回
    let overridden = WebDavTarget::new("https://dav.example.com", "root", "nb:webdav:x")
        .with_test_auth("Bearer test-token");
    assert_eq!(
        overridden.authorization().await.expect("override"),
        "Bearer test-token"
    );

    // 2) 非法域凭据引用拒绝
    let bad_domain = WebDavTarget::new("https://dav.example.com", "root", "nb:other:acct");
    let err = bad_domain.authorization().await.expect_err("wrong domain");
    assert!(err.contains("invalid credential_ref"), "{err}");

    // 3) 合法格式但 OS keyring 不存在（或无头 CI 无密钥服务）→ 绝不降级匿名，返回 Err
    let missing_ref = format!(
        "nb:webdav:nonexistent-cov-{}",
        uuid::Uuid::new_v4().simple()
    );
    let missing = WebDavTarget::new("https://dav.example.com", "root", &missing_ref);
    let err = missing
        .authorization()
        .await
        .expect_err("missing keyring entry must fail closed");
    assert!(!err.is_empty());

    // 4) pinned_http_client 拒绝内网/本地保留域名与非 https
    for blocked in [
        "http://dav.example.com",
        "https://localhost/dav",
        "https://service.internal/dav",
        "https://10.0.0.1/dav",
        "https://[::1]/dav",
    ] {
        let target = WebDavTarget::new(blocked, "root", "nb:webdav:test");
        assert!(
            target.pinned_http_client().await.is_err(),
            "expected pinned_http_client rejection for {blocked}"
        );
    }
}

#[tokio::test]
async fn webdav_target_sync_target_list_get_put_success_and_error_paths() {
    // 1) list() 成功（text/xml + Depth: 1 + Authorization + 校验请求头）
    let xml = r#"<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"><d:response><d:href>/sync/rev-1/manifest.json</d:href></d:response><d:response><d:href>/sync/rev-1/blocks/aaa</d:href></d:response></d:multistatus>"#;
    let resp_list = format!(
        "HTTP/1.1 207 Multi-Status\r\nContent-Type: text/xml; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{xml}",
        xml.len()
    );
    let (ep, handle) = spawn_one_shot_bytes(resp_list.into_bytes()).await;
    let target = WebDavTarget::new(&ep, "sync", "nb:webdav:test")
        .allow_loopback_for_test()
        .with_test_auth("Basic dXNlcjpwYXNz");
    let listed = tokio::time::timeout(Duration::from_secs(5), target.list("rev-1"))
        .await
        .expect("list timeout")
        .expect("list ok");
    assert_eq!(
        listed,
        vec!["/sync/rev-1/manifest.json", "/sync/rev-1/blocks/aaa"]
    );
    let req = handle.await.expect("server");
    let head_lower = req.raw_head.to_ascii_lowercase();
    assert!(req.raw_head.starts_with("PROPFIND /sync/rev-1 HTTP/1.1"));
    assert!(head_lower.contains("depth: 1"));
    assert!(req.raw_head.contains("Basic dXNlcjpwYXNz"));

    // 2) list() 返回 404 / 500 均报错
    for status_line in [
        "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        "HTTP/1.1 500 Internal Server Error\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
    ] {
        let (ep_err, h_err) = spawn_one_shot_bytes(status_line.as_bytes().to_vec()).await;
        let t = WebDavTarget::new(&ep_err, "", "nb:webdav:test")
            .allow_loopback_for_test()
            .with_test_auth("Basic dXNlcjpwYXNz")
            .with_retry_policy(RetryPolicy::new(1, 0));
        let err = t.list("rev-1").await.expect_err("non-207 list must fail");
        assert!(err.contains("expected 207 Multi-Status"), "{err}");
        let _ = h_err.await.expect("server");
    }

    // 3) list() 返回 207 但非 UTF-8 响应体
    let mut bad_utf8 = b"HTTP/1.1 207 Multi-Status\r\nContent-Type: application/xml\r\nContent-Length: 2\r\nConnection: close\r\n\r\n".to_vec();
    bad_utf8.extend_from_slice(&[0xff, 0xfe]);
    let (ep_utf8, h_utf8) = spawn_one_shot_bytes(bad_utf8).await;
    let t_utf8 = WebDavTarget::new(&ep_utf8, "", "nb:webdav:test")
        .allow_loopback_for_test()
        .with_test_auth("Basic dXNlcjpwYXNz");
    let err = t_utf8.list("").await.expect_err("invalid utf-8 must fail");
    assert!(err.contains("not UTF-8"), "{err}");
    let _ = h_utf8.await.expect("server");

    // 4) get() 成功（manifest.json 分支与普通 blob 分支）
    let manifest_bytes = br#"{"schema_version":1,"id":"rev-1"}"#;
    let resp_manifest = format!(
        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        manifest_bytes.len()
    );
    let mut raw_manifest_resp = resp_manifest.into_bytes();
    raw_manifest_resp.extend_from_slice(manifest_bytes);
    let (ep_get_m, h_get_m) = spawn_one_shot_bytes(raw_manifest_resp).await;
    let t_get_m = WebDavTarget::new(&ep_get_m, "sync", "nb:webdav:test")
        .allow_loopback_for_test()
        .with_test_auth("Basic dXNlcjpwYXNz");
    let got_m = t_get_m
        .get("rev-1/manifest.json")
        .await
        .expect("get manifest ok");
    assert_eq!(got_m, manifest_bytes);
    let req_m = h_get_m.await.expect("server");
    assert!(req_m.raw_head.starts_with("GET /sync/rev-1/manifest.json "));

    let blob_bytes = b"binary-blob-payload-\x00\x01\x02";
    let mut raw_blob_resp = format!(
        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        blob_bytes.len()
    )
    .into_bytes();
    raw_blob_resp.extend_from_slice(blob_bytes);
    let (ep_get_b, h_get_b) = spawn_one_shot_bytes(raw_blob_resp).await;
    let t_get_b = WebDavTarget::new(&ep_get_b, "", "nb:webdav:test")
        .allow_loopback_for_test()
        .with_test_auth("Basic dXNlcjpwYXNz");
    let got_b = t_get_b.get("rev-1/blocks/b1").await.expect("get blob ok");
    assert_eq!(got_b, blob_bytes);
    let _ = h_get_b.await.expect("server");

    // 5) get() 错误状态：404、500 及禁止跟随 302 重定向
    for (status_line, code) in [
        (
            "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            "404",
        ),
        (
            "HTTP/1.1 500 Internal Server Error\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            "500",
        ),
        (
            "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:1/other\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            "302",
        ),
    ] {
        let (ep_e, h_e) = spawn_one_shot_bytes(status_line.as_bytes().to_vec()).await;
        let t_e = WebDavTarget::new(&ep_e, "", "nb:webdav:test")
            .allow_loopback_for_test()
            .with_test_auth("Basic dXNlcjpwYXNz")
            .with_retry_policy(RetryPolicy::new(1, 0));
        let err = t_e.get("rev-1/blocks/b1").await.expect_err("get error");
        assert!(err.contains(code), "{err}");
        let _ = h_e.await.expect("server");
    }

    // 6) put() 成功（201 Created 与 204 No Content）并校验请求体与头
    for status_line in [
        "HTTP/1.1 201 Created\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        "HTTP/1.1 204 No Content\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
    ] {
        let (ep_put, h_put) = spawn_one_shot_bytes(status_line.as_bytes().to_vec()).await;
        let t_put = WebDavTarget::new(&ep_put, "root", "nb:webdav:test")
            .allow_loopback_for_test()
            .with_test_auth("Bearer put-tok");
        t_put
            .put("rev-1/blocks/sha1", b"chunk-data-xyz")
            .await
            .expect("put ok");
        let captured = h_put.await.expect("server");
        assert!(captured
            .raw_head
            .starts_with("PUT /root/rev-1/blocks/sha1 "));
        assert!(captured
            .raw_head
            .to_ascii_lowercase()
            .contains("content-type: application/octet-stream"));
        assert!(captured.raw_head.contains("Bearer put-tok"));
        assert_eq!(captured.body, b"chunk-data-xyz");
    }

    // 7) put() 非法远端键在网络请求前即被拒（保护本地真值面）
    let t_guard = WebDavTarget::new("http://127.0.0.1:1", "root", "nb:webdav:test")
        .allow_loopback_for_test()
        .with_test_auth("Bearer put-tok");
    for forbidden_key in [
        "",
        "/abs/path",
        "rev-1/../escape",
        "QM/notes.md",
        "canon/ch1.md",
        ".novel/status.json",
    ] {
        assert!(
            t_guard.put(forbidden_key, b"x").await.is_err(),
            "forbidden remote key must be rejected: {forbidden_key}"
        );
    }

    // 8) put() HTTP 403 / 500 错误响应
    for (status_line, code) in [
        (
            "HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            "403",
        ),
        (
            "HTTP/1.1 500 Internal Server Error\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            "500",
        ),
    ] {
        let (ep_pe, h_pe) = spawn_one_shot_bytes(status_line.as_bytes().to_vec()).await;
        let t_pe = WebDavTarget::new(&ep_pe, "", "nb:webdav:test")
            .allow_loopback_for_test()
            .with_test_auth("Bearer put-tok")
            .with_retry_policy(RetryPolicy::new(1, 0));
        let err = t_pe
            .put("rev-1/blocks/x", b"abc")
            .await
            .expect_err("put error");
        assert!(err.contains(code), "{err}");
        let _ = h_pe.await.expect("server");
    }

    // 9) list / get / put 网络连接失败路径（覆盖 map_err + evict_cached_webdav_client）
    let dead_ep = closed_loopback_endpoint().await;
    let t_dead = WebDavTarget::new(&dead_ep, "", "nb:webdav:test")
        .allow_loopback_for_test()
        .with_test_auth("Basic dXNlcjpwYXNz")
        .with_retry_policy(RetryPolicy::new(3, 0));
    let err_l = t_dead.list("rev-1").await.expect_err("list conn refused");
    assert!(
        err_l.contains("PROPFIND") && err_l.contains("failed"),
        "{err_l}"
    );
    let err_g = t_dead
        .get("rev-1/manifest.json")
        .await
        .expect_err("get conn refused");
    assert!(err_g.contains("GET") && err_g.contains("failed"), "{err_g}");
    let err_p = t_dead
        .put("rev-1/blocks/x", b"1")
        .await
        .expect_err("put conn refused");
    assert!(err_p.contains("PUT") && err_p.contains("failed"), "{err_p}");
}

#[tokio::test]
async fn webdav_target_early_error_propagation_and_oversized_propfind() {
    // 1) list / get / put 在 authorization() 失败时正确传播 Err（不降级为匿名）
    let bad_cred =
        WebDavTarget::new("http://127.0.0.1:1", "", "nb:other:acct").allow_loopback_for_test();
    assert!(bad_cred
        .list("rev-1")
        .await
        .expect_err("list bad cred")
        .contains("invalid credential_ref"));
    assert!(bad_cred
        .get("rev-1/manifest.json")
        .await
        .expect_err("get bad cred")
        .contains("invalid credential_ref"));
    assert!(bad_cred
        .put("rev-1/blocks/a", b"x")
        .await
        .expect_err("put bad cred")
        .contains("invalid credential_ref"));

    // 2) put 在 pinned_http_client() 失败时正确传播 Err（未开启 loopback 测试放行）
    let blocked = WebDavTarget::new("http://127.0.0.1:9999", "", "nb:webdav:test");
    assert!(blocked
        .put("rev-1/blocks/a", b"x")
        .await
        .expect_err("put blocked endpoint")
        .contains("https://"));

    // 3) list 收到 207 XML 但 Content-Length 超过 SYNC_MAX_METADATA_BYTES 时快拒
    let oversized_len = SYNC_MAX_METADATA_BYTES + 1;
    let raw = format!(
        "HTTP/1.1 207 Multi-Status\r\nContent-Type: application/xml\r\nContent-Length: {oversized_len}\r\nConnection: close\r\n\r\n"
    );
    let (ep_over, h_over) = spawn_one_shot_bytes(raw.into_bytes()).await;
    let t_over = WebDavTarget::new(&ep_over, "", "nb:webdav:test")
        .allow_loopback_for_test()
        .with_test_auth("Basic dXNlcjpwYXNz");
    let err_over = t_over
        .list("rev-1")
        .await
        .expect_err("oversized PROPFIND must fail");
    assert!(err_over.contains("exceeds"), "{err_over}");
    let _ = h_over.await.expect("server");
}
