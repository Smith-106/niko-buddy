// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

fn spawn_raw_once(raw: Vec<u8>) -> String {
    let std_listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind loopback");
    std_listener.set_nonblocking(true).expect("nonblocking");
    let addr = std_listener.local_addr().expect("local addr");
    tauri::async_runtime::spawn(async move {
        let listener = TcpListener::from_std(std_listener).expect("tokio listener");
        if let Ok((mut stream, _)) = listener.accept().await {
            let mut buf = [0u8; 4096];
            let _ = stream.read(&mut buf).await;
            let _ = stream.write_all(&raw).await;
            let _ = stream.shutdown().await;
        }
    });
    format!("http://{addr}")
}

#[test]
fn w3c3_webdav_pinned_client_dns_blocked_ip_and_auth_ref_errors() {
    tauri::async_runtime::block_on(async {
        // 1) 非法凭据域（不触碰 OS keyring）
        let t_bad_cred = WebDavTarget::new("http://127.0.0.1:1", "dav", "nb:github:wrong")
            .allow_loopback_for_test();
        assert!(t_bad_cred
            .authorization()
            .await
            .unwrap_err()
            .contains("invalid credential_ref"));

        // 2) pinned_http_client：非公网 / 回环 / 元数据 IP 被拦截
        for endpoint in [
            "http://127.0.0.1/dav",
            "https://127.0.0.1/dav",
            "https://169.254.169.254/latest",
            "not-a-url",
        ] {
            let t = WebDavTarget::new(endpoint, "dav", "nb:webdav:t");
            assert!(
                t.pinned_http_client().await.is_err(),
                "expected reject for {endpoint}"
            );
        }

        // 3) pinned_http_client：不可解析域名 -> 命中 lookup_host 错误分支（L222-L227）
        let t_dns = WebDavTarget::new(
            "https://w3c3-nonexistent.example.invalid/dav",
            "dav",
            "nb:webdav:t",
        );
        let dns_err = t_dns.pinned_http_client().await.unwrap_err();
        assert!(
            dns_err.contains("DNS resolution") || dns_err.contains("endpoint"),
            "got: {dns_err}"
        );
    });
}

#[test]
fn w3c3_webdav_bounded_chunk_overflow_xml_edge_cases_and_base64() {
    tauri::async_runtime::block_on(async {
        // 1) 无 Content-Length 的 chunked 响应超限 -> 命中逐 chunk 累加超限分支（L127-L131）
        let payload = vec![b'a'; 64];
        let chunked = format!(
            "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n{:x}\r\n{}\r\n0\r\n\r\n",
            payload.len(),
            std::str::from_utf8(&payload).unwrap()
        );
        let url = spawn_raw_once(chunked.into_bytes());
        let resp = build_sync_http_client(None)
            .unwrap()
            .get(&url)
            .send()
            .await
            .unwrap();
        let err = read_response_bounded(resp, 16, "TEST").await.unwrap_err();
        assert!(err.contains("exceeds 16 bytes"), "got: {err}");
    });

    // 2) validate_propfind_response 各类 Content-Type 与状态码
    assert!(validate_propfind_response(
        reqwest::StatusCode::from_u16(207).unwrap(),
        Some("application/dav+xml; charset=utf-8"),
        "https://dav.example"
    )
    .is_ok());
    assert!(validate_propfind_response(
        reqwest::StatusCode::from_u16(207).unwrap(),
        Some("text/xml"),
        "https://dav.example"
    )
    .is_ok());
    assert!(validate_propfind_response(
        reqwest::StatusCode::from_u16(207).unwrap(),
        None,
        "https://dav.example"
    )
    .is_err());
    assert!(validate_propfind_response(
        reqwest::StatusCode::from_u16(207).unwrap(),
        Some("application/xhtml+xml"),
        "https://dav.example"
    )
    .is_err());
    assert!(validate_propfind_response(
        reqwest::StatusCode::OK,
        Some("application/xml"),
        "https://dav.example"
    )
    .is_err());

    // 3) scan_webdav_multistatus / parse_propfind_hrefs 异常 XML 边界
    assert!(!scan_webdav_multistatus("<!-- unclosed comment").0);
    assert!(!scan_webdav_multistatus("<d:multistatus").0);
    assert!(
        scan_webdav_multistatus(
            "<D:MULTISTATUS><D:RESPONSE><D:HREF>/a</D:HREF></D:RESPONSE></D:MULTISTATUS>"
        )
        .0
    );
    assert!(
        scan_webdav_multistatus("<d:multistatus><d:response><d:href>/unclosed")
            .1
            .is_empty()
    );
    assert!(parse_propfind_hrefs(
        "<d:multistatus><d:response><d:href>http://other.example/x</d:href></d:response></d:multistatus>",
        "http://same.example"
    )
    .is_err());
    assert!(parse_propfind_hrefs(
        "<d:multistatus><d:response><d:href>https://same.example/x</d:href></d:response></d:multistatus>",
        "http://same.example"
    )
    .is_err());

    // 4) base64_encode 覆盖所有余数长度
    assert_eq!(base64_encode(b""), "");
    assert_eq!(base64_encode(b"f"), "Zg==");
    assert_eq!(base64_encode(b"fo"), "Zm8=");
    assert_eq!(base64_encode(b"foo"), "Zm9v");
    assert_eq!(base64_encode(b"foob"), "Zm9vYg==");
}
