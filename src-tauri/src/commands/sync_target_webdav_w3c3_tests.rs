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
        let _serial = crate::tauri_test_harness::global_test_serial_async().await;
        let _env = super::w2d_proxy_lan_tests::EnvRestore::clear(&[
            "HTTPS_PROXY",
            "https_proxy",
            "HTTP_PROXY",
            "http_proxy",
            "ALL_PROXY",
            "all_proxy",
            "NO_PROXY",
            "no_proxy",
        ]);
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

#[test]
fn w3c4_webdav_client_cache_eviction_and_target_http_matrix() {
    let _serial = crate::tauri_test_harness::global_test_serial();
    struct CacheCleanup(Vec<WebDavPinnedClientKey>);
    impl Drop for CacheCleanup {
        fn drop(&mut self) {
            let mut guard = lock_recover(webdav_client_cache());
            for key in self.0.drain(..) {
                guard.remove(&key);
            }
        }
    }

    let mut cleanup = CacheCleanup(Vec::new());
    let base_client = build_sync_http_client(None).expect("build client");
    for idx in 0..=(WEBDAV_PINNED_CLIENT_MAX_ENTRIES + 1) {
        let key = WebDavPinnedClientKey {
            host: format!("w3c4-cache-{idx}.example.invalid"),
            port: 443,
            proxy_signature: WEBDAV_PROXY_SIGNATURE,
            resolved_addrs: vec![],
        };
        store_cached_webdav_client(key.clone(), base_client.clone());
        cleanup.0.push(key);
    }
    let last_key = cleanup.0.last().expect("last key").clone();
    assert!(get_cached_webdav_client(&last_key).is_some());
    evict_cached_webdav_client(&None);
    evict_cached_webdav_client(&Some(last_key.clone()));
    assert!(get_cached_webdav_client(&last_key).is_none());

    // url_for empty root vs non-empty root
    let t_root = WebDavTarget::new("https://dav.example.com/", "", "nb:webdav:a");
    assert_eq!(t_root.url_for("/a/b"), "https://dav.example.com/a/b");
    let t_sub = WebDavTarget::new("https://dav.example.com", "/pfx/", "nb:webdav:a");
    assert_eq!(t_sub.url_for("a/b"), "https://dav.example.com/pfx/a/b");

    // encode_authorization edges
    assert_eq!(
        encode_authorization("user:pass").unwrap(),
        format!("Basic {}", base64_encode(b"user:pass"))
    );
    assert_eq!(encode_authorization("Bearer tok").unwrap(), "Bearer tok");
    assert!(encode_authorization("Bearer   ").is_err());
    assert!(encode_authorization("plain-invalid").is_err());

    tauri::async_runtime::block_on(async {
        let xml = b"<?xml version=\"1.0\"?><!-- c --><d:multistatus><d:response><d:href>/a/1</d:href></d:response><d:response/></d:multistatus>";
        let u_list_ok = spawn_raw_once(
            [
                format!(
                    "HTTP/1.1 207 Multi-Status\r\nContent-Type: application/xml\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    xml.len()
                )
                .into_bytes(),
                xml.to_vec(),
            ]
            .concat(),
        );
        let t_ok = WebDavTarget::new(&u_list_ok, "", "nb:webdav:a")
            .allow_loopback_for_test()
            .with_test_auth("Basic dTpw");
        assert_eq!(t_ok.list("").await.unwrap(), vec!["/a/1"]);

        let u_get_ok = spawn_raw_once(
            b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nhi".to_vec(),
        );
        let t_get = WebDavTarget::new(&u_get_ok, "", "nb:webdav:a")
            .allow_loopback_for_test()
            .with_test_auth("Basic dTpw");
        assert_eq!(t_get.get("m/rev-1/manifest.json").await.unwrap(), b"hi");

        let u_put_ok = spawn_raw_once(
            b"HTTP/1.1 201 Created\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_vec(),
        );
        let t_put = WebDavTarget::new(&u_put_ok, "", "nb:webdav:a")
            .allow_loopback_for_test()
            .with_test_auth("Basic dTpw");
        assert!(t_put.put("m/rev-1/blocks/a", b"ok").await.is_ok());
        assert!(t_put.put("../escape", b"no").await.is_err());
    });
}
