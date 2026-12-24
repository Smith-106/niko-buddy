use super::*;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

fn spawn_raw_http(raw_response: Vec<u8>) -> String {
    let std_listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind loopback");
    std_listener.set_nonblocking(true).expect("nonblocking");
    let addr = std_listener.local_addr().expect("local addr");
    tauri::async_runtime::spawn(async move {
        let listener = TcpListener::from_std(std_listener).expect("tokio listener");
        if let Ok((mut stream, _)) = listener.accept().await {
            let mut buf = [0u8; 4096];
            let _ = stream.read(&mut buf).await;
            let _ = stream.write_all(&raw_response).await;
            let _ = stream.shutdown().await;
        }
    });
    format!("http://{addr}")
}

fn http_resp(status: &str, headers: &[(&str, &str)], body: &[u8]) -> Vec<u8> {
    let mut head = format!("HTTP/1.1 {status}\r\nContent-Length: {}\r\n", body.len());
    for (k, v) in headers {
        head.push_str(&format!("{k}: {v}\r\n"));
    }
    head.push_str("Connection: close\r\n\r\n");
    let mut out = head.into_bytes();
    out.extend_from_slice(body);
    out
}

#[test]
fn webdav_list_get_put_cover_http_error_statuses_redirects_and_bad_xml() {
    tauri::async_runtime::block_on(async {
        for status in [
            "401 Unauthorized",
            "403 Forbidden",
            "404 Not Found",
            "409 Conflict",
            "429 Too Many Requests",
            "500 Internal Server Error",
            "302 Found",
        ] {
            let extra = if status.starts_with("302") {
                vec![("Location", "http://127.0.0.1:1/never-follow")]
            } else {
                vec![]
            };
            let list_url = spawn_raw_http(http_resp(status, &extra, b"err"));
            let t_list = WebDavTarget::new(&list_url, "", "nb:webdav:t")
                .allow_loopback_for_test()
                .with_test_auth("Basic dTpw")
                .with_retry_policy(RetryPolicy::new(1, 0));
            assert!(t_list.list("").await.is_err(), "list {status} must fail");

            let get_url = spawn_raw_http(http_resp(status, &extra, b"err"));
            let t_get = WebDavTarget::new(&get_url, "root", "nb:webdav:t")
                .allow_loopback_for_test()
                .with_test_auth("Basic dTpw")
                .with_retry_policy(RetryPolicy::new(1, 0));
            assert!(
                t_get.get("blocks/x").await.is_err(),
                "get {status} must fail"
            );

            let put_url = spawn_raw_http(http_resp(status, &extra, b"err"));
            let t_put = WebDavTarget::new(&put_url, "root", "nb:webdav:t")
                .allow_loopback_for_test()
                .with_test_auth("Basic dTpw")
                .with_retry_policy(RetryPolicy::new(1, 0));
            assert!(
                t_put.put("m/rev-1/blocks/x", b"abc").await.is_err(),
                "put {status} must fail"
            );
        }

        // PROPFIND 非 XML / 缺 multistatus / 非 UTF-8 / 跨源 href / 危险 href
        for (ct, body) in [
            ("text/html", b"<html/>".as_slice()),
            ("application/xml", b"<root/>".as_slice()),
            ("application/xml", &[0xFFu8, 0xFEu8]),
            (
                "application/xml",
                br#"<d:multistatus xmlns:d="DAV:"><d:response><d:href>https://evil.example/a</d:href></d:response></d:multistatus>"#,
            ),
            (
                "application/xml",
                br#"<d:multistatus xmlns:d="DAV:"><d:response><d:href>/dav/../secret</d:href></d:response></d:multistatus>"#,
            ),
        ] {
            let url = spawn_raw_http(http_resp("207 Multi-Status", &[("Content-Type", ct)], body));
            let target = WebDavTarget::new(&url, "dav", "nb:webdav:t")
                .allow_loopback_for_test()
                .with_test_auth("Basic dTpw");
            assert!(target.list("").await.is_err(), "bad PROPFIND {ct} must fail");
        }

        // GET manifest.json Content-Length 超限快拒
        let oversized_head = format!(
            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            SYNC_MAX_METADATA_BYTES + 1
        )
        .into_bytes();
        let big_url = spawn_raw_http(oversized_head);
        let t_big = WebDavTarget::new(&big_url, "dav", "nb:webdav:t")
            .allow_loopback_for_test()
            .with_test_auth("Basic dTpw");
        assert!(t_big
            .get("m/rev-1/manifest.json")
            .await
            .unwrap_err()
            .contains("exceeds"));

        // PUT 危险键被拦截
        let t_key = WebDavTarget::new("http://127.0.0.1:1", "dav", "nb:webdav:t")
            .allow_loopback_for_test()
            .with_test_auth("Basic dTpw");
        assert!(t_key.put("../escape", b"x").await.is_err());

        // 关闭端口 -> 连接失败错误
        let closed_port = {
            let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            l.local_addr().unwrap().port()
        };
        let t_closed = WebDavTarget::new(
            &format!("http://127.0.0.1:{closed_port}"),
            "",
            "nb:webdav:t",
        )
        .allow_loopback_for_test()
        .with_test_auth("Basic dTpw");
        assert!(t_closed.list("").await.unwrap_err().contains("PROPFIND"));
        assert!(t_closed.get("blocks/a").await.unwrap_err().contains("GET"));
        assert!(t_closed
            .put("m/rev-1/blocks/a", b"x")
            .await
            .unwrap_err()
            .contains("PUT"));
    });
}

#[test]
fn webdav_helpers_cover_auth_xml_href_and_cache_eviction() {
    assert!(encode_authorization("user:pass")
        .unwrap()
        .starts_with("Basic "));
    assert_eq!(
        encode_authorization("Bearer tok123").unwrap(),
        "Bearer tok123"
    );
    assert!(encode_authorization("Bearer   ").is_err());
    assert!(encode_authorization("no-colon-no-space").is_err());

    assert!(parse_xml_tag_local_name("?xml version='1.0'?").is_none());
    assert!(parse_xml_tag_local_name("!DOCTYPE html").is_none());
    assert!(parse_xml_tag_local_name("").is_none());
    assert!(parse_xml_tag_local_name(":href").is_none());
    assert!(parse_xml_tag_local_name("d:bad$name").is_none());
    assert_eq!(
        parse_xml_tag_local_name("d:response/"),
        Some((false, true, "response".to_string()))
    );

    assert!(!is_safe_webdav_href(""));
    assert!(!is_safe_webdav_href("//evil.example/x"));
    assert!(!is_safe_webdav_href("javascript:alert(1)"));
    assert!(!is_safe_webdav_href("/a/%2e%2e/b"));
    assert!(!is_safe_webdav_href("/a\\b"));
    assert!(is_safe_webdav_href("/dav/rev-1/manifest.json"));

    let xml = "<!-- <d:href>/ignored</d:href> --><d:multistatus><d:response/><d:response><d:href>/ok</d:href></d:response></d:multistatus>";
    assert_eq!(extract_hrefs(xml), vec!["/ok"]);

    assert!(verify_href_origin_matches_endpoint("http://[bad", "http://127.0.0.1:80").is_err());
    assert!(
        verify_href_origin_matches_endpoint("http://127.0.0.1:8080/a", "http://127.0.0.1:80")
            .is_err()
    );

    // 缓存驱逐分支
    let client = build_sync_http_client(None).unwrap();
    let mut keys = Vec::new();
    for i in 0..=WEBDAV_PINNED_CLIENT_MAX_ENTRIES {
        let key = WebDavPinnedClientKey {
            host: format!("w3c2-{i}.example.invalid"),
            port: 443,
            proxy_signature: WEBDAV_PROXY_SIGNATURE,
            resolved_addrs: vec![],
        };
        store_cached_webdav_client(key.clone(), client.clone());
        keys.push(key);
    }
    let last = keys.last().unwrap().clone();
    assert!(get_cached_webdav_client(&last).is_some());
    for key in keys {
        evict_cached_webdav_client(&Some(key));
    }
    evict_cached_webdav_client(&None);
}
