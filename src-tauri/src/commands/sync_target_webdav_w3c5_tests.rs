// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use std::net::{IpAddr, Ipv4Addr};

struct CacheCleanupGuard(Vec<Option<WebDavPinnedClientKey>>);

impl Drop for CacheCleanupGuard {
    fn drop(&mut self) {
        for key in &self.0 {
            evict_cached_webdav_client(key);
        }
    }
}

#[test]
fn w3c5_pinned_http_client_with_addrs_covers_empty_blocked_miss_hit_and_eviction() {
    let mut cleanup = CacheCleanupGuard(Vec::new());
    let endpoint = "https://user:secret@dav.w3c5.example/root";

    // Empty resolved addresses (L231-234)
    let err = match pinned_http_client_with_addrs("dav.w3c5.example", 443, endpoint, vec![]) {
        Ok(_) => panic!("empty resolved addresses must fail"),
        Err(e) => e,
    };
    assert!(err.contains("no addresses"), "unexpected error: {err}");
    assert!(
        !err.contains("secret"),
        "error must redact credentials: {err}"
    );

    // Blocked IP address (L236-243)
    let blocked = vec![SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 443)];
    let err = match pinned_http_client_with_addrs("dav.w3c5.example", 443, endpoint, blocked) {
        Ok(_) => panic!("loopback resolved address must be blocked"),
        Err(e) => e,
    };
    assert!(err.contains("blocked"), "unexpected error: {err}");

    // Unsorted + duplicate public IPs: cache miss -> sort/dedup -> build -> store (L245-265)
    let ip1 = SocketAddr::new(IpAddr::V4(Ipv4Addr::new(93, 184, 216, 34)), 443);
    let ip2 = SocketAddr::new(IpAddr::V4(Ipv4Addr::new(93, 184, 216, 35)), 443);
    let (_c1, key1) =
        pinned_http_client_with_addrs("DAV.W3C5.EXAMPLE", 443, endpoint, vec![ip2, ip1, ip2])
            .expect("public pinned client build should succeed");
    let k1 = key1.clone().expect("cache key must be returned");
    assert_eq!(k1.host, "dav.w3c5.example");
    assert_eq!(k1.resolved_addrs, vec![ip1, ip2]);
    cleanup.0.push(key1);

    // Second call with same normalized host & sorted set -> cache hit (L253-254)
    let (_c2, key2) =
        pinned_http_client_with_addrs("dav.w3c5.example", 443, endpoint, vec![ip1, ip2])
            .expect("cached pinned client lookup should succeed");
    assert_eq!(key2.as_ref(), Some(&k1));

    // Fill cache past WEBDAV_PINNED_CLIENT_MAX_ENTRIES to exercise oldest-entry eviction (L69)
    let dummy_client = build_sync_http_client(None).expect("dummy client");
    for i in 0..=WEBDAV_PINNED_CLIENT_MAX_ENTRIES {
        let extra_key = WebDavPinnedClientKey {
            host: format!("evict-{i}.w3c5.example"),
            port: 443,
            proxy_signature: WEBDAV_PROXY_SIGNATURE,
            resolved_addrs: vec![ip1],
        };
        store_cached_webdav_client(extra_key.clone(), dummy_client.clone());
        cleanup.0.push(Some(extra_key));
    }
}

#[test]
fn w3c5_scan_webdav_multistatus_skips_mismatched_closing_tag_inside_href() {
    let xml = "<d:multistatus><d:response><d:href>/a</other></d:href></d:response></d:multistatus>";
    let (has_ms, hrefs) = scan_webdav_multistatus(xml);
    assert!(has_ms);
    assert_eq!(hrefs, vec!["/a</other>"]);
}

#[tokio::test]
async fn w3c6_webdav_loopback_list_covers_propfind_path() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;
    use tokio::sync::oneshot;

    let std_listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind loopback");
    std_listener.set_nonblocking(true).expect("nonblocking");
    let addr = std_listener.local_addr().expect("local addr");
    let (stop_tx, mut stop_rx) = oneshot::channel::<()>();

    let server = tauri::async_runtime::spawn(async move {
        let listener = TcpListener::from_std(std_listener).expect("tokio listener");
        let accept = tokio::time::timeout(std::time::Duration::from_secs(5), async {
            tokio::select! {
                _ = &mut stop_rx => None,
                res = listener.accept() => res.ok(),
            }
        })
        .await;
        if let Ok(Some((mut stream, _))) = accept {
            let mut buf = Vec::new();
            let mut tmp = [0u8; 1024];
            let header_end = loop {
                match tokio::time::timeout(std::time::Duration::from_secs(5), stream.read(&mut tmp))
                    .await
                {
                    Ok(Ok(n)) if n > 0 => {
                        buf.extend_from_slice(&tmp[..n]);
                        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                            break Some(pos + 4);
                        }
                    }
                    _ => break None,
                }
            };
            if let Some(h_end) = header_end {
                let header_text = String::from_utf8_lossy(&buf[..h_end]);
                let content_len = header_text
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
                while buf.len() < h_end + content_len {
                    match tokio::time::timeout(
                        std::time::Duration::from_secs(5),
                        stream.read(&mut tmp),
                    )
                    .await
                    {
                        Ok(Ok(n)) if n > 0 => buf.extend_from_slice(&tmp[..n]),
                        _ => break,
                    }
                }
                let body = format!(
                    "<?xml version=\"1.0\"?><d:multistatus xmlns:d=\"DAV:\"><d:response><d:href>http://{addr}/dav/root/a.bin</d:href></d:response></d:multistatus>"
                );
                let resp = format!(
                    "HTTP/1.1 207 Multi-Status\r\nContent-Type: application/xml; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes()).await;
                let _ = stream.shutdown().await;
            }
        }
    });

    let target = WebDavTarget::new(&format!("http://{addr}/dav"), "root", "nb:webdav:w3c6")
        .allow_loopback_for_test()
        .with_test_auth("Basic dXNlcjpwYXNz");
    let listed = tokio::time::timeout(std::time::Duration::from_secs(5), target.list(""))
        .await
        .expect("list timed out")
        .expect("loopback PROPFIND should succeed");
    let _ = stop_tx.send(());
    let _ = tokio::time::timeout(std::time::Duration::from_secs(5), server).await;
    assert_eq!(listed, vec![format!("http://{addr}/dav/root/a.bin")]);
}

async fn spawn_webdav_one_shot(status_line: &str, content_type: &str, body: Vec<u8>) -> String {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    let std_listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind loopback");
    std_listener.set_nonblocking(true).expect("nonblocking");
    let addr = std_listener.local_addr().expect("local addr");
    let status = status_line.to_string();
    let ct = content_type.to_string();

    tauri::async_runtime::spawn(async move {
        let listener = TcpListener::from_std(std_listener).expect("tokio listener");
        if let Ok(Ok((mut stream, _))) =
            tokio::time::timeout(std::time::Duration::from_secs(5), listener.accept()).await
        {
            let mut buf = [0u8; 4096];
            let _ = tokio::time::timeout(std::time::Duration::from_secs(2), stream.read(&mut buf))
                .await;
            let head = format!(
                "HTTP/1.1 {status}\r\nContent-Type: {ct}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            let _ = stream.write_all(head.as_bytes()).await;
            let _ = stream.write_all(&body).await;
            let _ = stream.shutdown().await;
        }
    });
    format!("http://{addr}/dav")
}

#[tokio::test]
async fn w3c7_webdav_pinned_client_dns_failure_and_http_matrix() {
    // 1) DNS failure on unresolvable RFC 2606 .invalid host (L228)
    {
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
        let bad_dns = WebDavTarget::new(
            "https://nonexistent.invalid.example/dav",
            "root",
            "nb:webdav:w3c7",
        );
        let dns_err = match bad_dns.pinned_http_client().await {
            Ok(_) => panic!("unresolvable .invalid host must fail DNS"),
            Err(e) => e,
        };
        assert!(
            dns_err.contains("DNS resolution failed") || dns_err.contains("invalid"),
            "{dns_err}"
        );
    }

    // 2) put() rejects forbidden remote keys before hitting network (L628)
    let guard_target = WebDavTarget::new("https://dav.example/dav", "root", "nb:webdav:w3c7")
        .allow_loopback_for_test()
        .with_test_auth("Basic dXNlcjpwYXNz");
    assert!(guard_target.put("../escape", b"x").await.is_err());
    assert!(guard_target.put("qm/secret.md", b"x").await.is_err());

    // 3) get() 200 ok (manifest + blob) and 404 err (L600-625)
    let u_get_ok =
        spawn_webdav_one_shot("200 OK", "application/octet-stream", b"hello".to_vec()).await;
    let t_get_ok = WebDavTarget::new(&u_get_ok, "root", "nb:webdav:w3c7")
        .allow_loopback_for_test()
        .with_test_auth("Basic dXNlcjpwYXNz");
    assert_eq!(t_get_ok.get("b/rev-1/blocks/abc").await.unwrap(), b"hello");

    let u_get_m = spawn_webdav_one_shot("200 OK", "application/json", br#"{}"#.to_vec()).await;
    let t_get_m = WebDavTarget::new(&u_get_m, "root", "nb:webdav:w3c7")
        .allow_loopback_for_test()
        .with_test_auth("Basic dXNlcjpwYXNz");
    assert_eq!(
        t_get_m
            .get(&format!("b/rev-1/{REMOTE_MANIFEST_FILE}"))
            .await
            .unwrap(),
        b"{}"
    );

    let u_get_404 = spawn_webdav_one_shot("404 Not Found", "text/plain", b"nope".to_vec()).await;
    let t_get_404 = WebDavTarget::new(&u_get_404, "root", "nb:webdav:w3c7")
        .allow_loopback_for_test()
        .with_test_auth("Basic dXNlcjpwYXNz");
    assert!(t_get_404.get("b/rev-1/blocks/missing").await.is_err());

    // 4) put() 201 Created and 500 error (L629-650)
    let u_put_ok = spawn_webdav_one_shot("201 Created", "text/plain", Vec::new()).await;
    let t_put_ok = WebDavTarget::new(&u_put_ok, "root", "nb:webdav:w3c7")
        .allow_loopback_for_test()
        .with_test_auth("Basic dXNlcjpwYXNz");
    assert!(t_put_ok.put("b/rev-1/blocks/abc", b"data").await.is_ok());

    let u_put_err =
        spawn_webdav_one_shot("500 Internal Server Error", "text/plain", b"err".to_vec()).await;
    let t_put_err = WebDavTarget::new(&u_put_err, "root", "nb:webdav:w3c7")
        .allow_loopback_for_test()
        .with_test_auth("Basic dXNlcjpwYXNz")
        .with_retry_policy(RetryPolicy::new(1, 0));
    assert!(t_put_err.put("b/rev-1/blocks/abc", b"data").await.is_err());

    // 5) list() error branches: non-207, non-XML, invalid UTF-8, missing multistatus, unsafe href, cross-origin
    for (status, ct, body) in [
        ("403 Forbidden", "application/xml", b"".to_vec()),
        ("207 Multi-Status", "text/plain", b"<d:multistatus/>".to_vec()),
        ("207 Multi-Status", "application/xml", vec![0xff, 0xfe]),
        ("207 Multi-Status", "application/xml", b"<other/>".to_vec()),
        (
            "207 Multi-Status",
            "application/xml",
            b"<d:multistatus><d:response><d:href>javascript:alert(1)</d:href></d:response></d:multistatus>".to_vec(),
        ),
        (
            "207 Multi-Status",
            "application/xml",
            b"<d:multistatus><d:response><d:href>https://evil.example/a</d:href></d:response></d:multistatus>".to_vec(),
        ),
    ] {
        let url = spawn_webdav_one_shot(status, ct, body).await;
        let t = WebDavTarget::new(&url, "root", "nb:webdav:w3c7")
            .allow_loopback_for_test()
            .with_test_auth("Basic dXNlcjpwYXNz");
        assert!(t.list("").await.is_err(), "expected list err for {status} / {ct}");
    }
}

async fn spawn_webdav_drop_connection() -> String {
    use tokio::net::TcpListener;

    let std_listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind loopback");
    std_listener.set_nonblocking(true).expect("nonblocking");
    let addr = std_listener.local_addr().expect("local addr");

    tauri::async_runtime::spawn(async move {
        let listener = TcpListener::from_std(std_listener).expect("tokio listener");
        if let Ok(Ok((stream, _))) =
            tokio::time::timeout(std::time::Duration::from_secs(5), listener.accept()).await
        {
            drop(stream);
        }
    });
    format!("http://{addr}/dav")
}

async fn spawn_webdav_raw_response(raw_response: Vec<u8>) -> String {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    let std_listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind loopback");
    std_listener.set_nonblocking(true).expect("nonblocking");
    let addr = std_listener.local_addr().expect("local addr");

    tauri::async_runtime::spawn(async move {
        let listener = TcpListener::from_std(std_listener).expect("tokio listener");
        if let Ok(Ok((mut stream, _))) =
            tokio::time::timeout(std::time::Duration::from_secs(5), listener.accept()).await
        {
            let mut buf = [0u8; 4096];
            let _ = tokio::time::timeout(std::time::Duration::from_secs(2), stream.read(&mut buf))
                .await;
            let _ = stream.write_all(&raw_response).await;
            let _ = stream.shutdown().await;
        }
    });
    format!("http://{addr}/dav")
}

#[test]
fn w3c8_webdav_auth_malformed_xml_and_cross_origin_hrefs() {
    // 1) Empty token auth & malformed credential (L291-301)
    let err_bearer = encode_authorization("Bearer   ").expect_err("empty bearer token must fail");
    assert!(err_bearer.contains("empty token"), "{err_bearer}");
    let err_basic = encode_authorization("Basic ").expect_err("empty basic token must fail");
    assert!(err_basic.contains("empty token"), "{err_basic}");
    let err_plain =
        encode_authorization("invalid_no_colon").expect_err("plain string auth must fail");
    assert!(err_plain.contains("must be"), "{err_plain}");

    // 2) Malformed XML prefixes, PIs, comments, unterminated tags/comments/closing tags
    assert_eq!(parse_xml_tag_local_name("?xml version=\"1.0\"?"), None);
    assert_eq!(parse_xml_tag_local_name("!DOCTYPE html"), None);
    assert_eq!(parse_xml_tag_local_name(":href"), None);
    assert_eq!(parse_xml_tag_local_name("bad!prefix:href"), None);
    assert_eq!(parse_xml_tag_local_name("d:"), None);
    assert_eq!(parse_xml_tag_local_name("d:bad!name"), None);
    let (has_unterm_comment, hrefs_uc) =
        scan_webdav_multistatus("<d:multistatus><!-- unterminated comment");
    assert!(has_unterm_comment);
    assert!(hrefs_uc.is_empty());
    let (has_unterm_tag, hrefs_ut) = scan_webdav_multistatus("<d:multistatus><d:response");
    assert!(has_unterm_tag);
    assert!(hrefs_ut.is_empty());
    let (has_unterm_close, hrefs_cl) =
        scan_webdav_multistatus("<d:multistatus><d:response><d:href>/x</d:href");
    assert!(has_unterm_close);
    assert!(hrefs_cl.is_empty());

    // 3) Cross-port, cross-scheme, malformed absolute URL, and unsafe hrefs
    let ok_xml = "<d:multistatus><d:response><d:href>http://dav.example:8080/a</d:href></d:response></d:multistatus>";
    let err_port = parse_propfind_hrefs(ok_xml, "http://dav.example:9090/dav")
        .expect_err("cross-port href must be rejected");
    assert!(err_port.contains("cross-origin"), "{err_port}");

    let scheme_xml = "<d:multistatus><d:response><d:href>https://dav.example/a</d:href></d:response></d:multistatus>";
    let err_scheme = parse_propfind_hrefs(scheme_xml, "http://dav.example/dav")
        .expect_err("cross-scheme href must be rejected");
    assert!(err_scheme.contains("cross-origin"), "{err_scheme}");

    let bad_abs_xml =
        "<d:multistatus><d:response><d:href>http://[::1</d:href></d:response></d:multistatus>";
    let err_bad_abs = parse_propfind_hrefs(bad_abs_xml, "http://dav.example/dav")
        .expect_err("malformed absolute href must fail");
    assert!(
        err_bad_abs.contains("malformed absolute href"),
        "{err_bad_abs}"
    );

    let enc_trav_xml = "<d:multistatus><d:response><d:href>/dav/%2e%2e/secret</d:href></d:response></d:multistatus>";
    let err_trav = parse_propfind_hrefs(enc_trav_xml, "http://dav.example/dav")
        .expect_err("encoded traversal href must fail");
    assert!(err_trav.contains("unsafe href"), "{err_trav}");
}

#[tokio::test]
async fn w3c8_webdav_loopback_drop_truncated_chunked_and_oversized_content_length() {
    // 1) Connection drop across list / get / put exercises transport error + cache eviction
    let u_drop_list = spawn_webdav_drop_connection().await;
    let t_drop_list = WebDavTarget::new(&u_drop_list, "root", "nb:webdav:w3c8")
        .allow_loopback_for_test()
        .with_test_auth("Basic dXNlcjpwYXNz");
    let err_list_drop = t_drop_list
        .list("")
        .await
        .expect_err("dropped PROPFIND must fail");
    assert!(err_list_drop.contains("PROPFIND"), "{err_list_drop}");

    let u_drop_get = spawn_webdav_drop_connection().await;
    let t_drop_get = WebDavTarget::new(&u_drop_get, "root", "nb:webdav:w3c8")
        .allow_loopback_for_test()
        .with_test_auth("Basic dXNlcjpwYXNz");
    let err_get_drop = t_drop_get
        .get("b/rev-1/blocks/a")
        .await
        .expect_err("dropped GET must fail");
    assert!(err_get_drop.contains("GET"), "{err_get_drop}");

    let u_drop_put = spawn_webdav_drop_connection().await;
    let t_drop_put = WebDavTarget::new(&u_drop_put, "root", "nb:webdav:w3c8")
        .allow_loopback_for_test()
        .with_test_auth("Basic dXNlcjpwYXNz");
    let err_put_drop = t_drop_put
        .put("b/rev-1/blocks/a", b"payload")
        .await
        .expect_err("dropped PUT must fail");
    assert!(err_put_drop.contains("PUT"), "{err_put_drop}");

    // 2) Truncated chunked response on GET and PROPFIND
    let truncated_get = b"HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n10\r\nabc".to_vec();
    let u_chunk_get = spawn_webdav_raw_response(truncated_get).await;
    let t_chunk_get = WebDavTarget::new(&u_chunk_get, "root", "nb:webdav:w3c8")
        .allow_loopback_for_test()
        .with_test_auth("Basic dXNlcjpwYXNz");
    let err_chunk_get = t_chunk_get
        .get("b/rev-1/blocks/a")
        .await
        .expect_err("truncated chunked GET must fail");
    assert!(
        err_chunk_get.contains("read GET body failed"),
        "{err_chunk_get}"
    );

    let truncated_propfind = b"HTTP/1.1 207 Multi-Status\r\nContent-Type: application/xml\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n20\r\n<d:multistatus>".to_vec();
    let u_chunk_list = spawn_webdav_raw_response(truncated_propfind).await;
    let t_chunk_list = WebDavTarget::new(&u_chunk_list, "root", "nb:webdav:w3c8")
        .allow_loopback_for_test()
        .with_test_auth("Basic dXNlcjpwYXNz");
    let err_chunk_list = t_chunk_list
        .list("")
        .await
        .expect_err("truncated chunked PROPFIND must fail");
    assert!(
        err_chunk_list.contains("read PROPFIND body failed"),
        "{err_chunk_list}"
    );

    // 3) Oversized Content-Length fast rejection in read_response_bounded
    let too_big_head = format!(
        "HTTP/1.1 207 Multi-Status\r\nContent-Type: application/xml\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        SYNC_MAX_METADATA_BYTES + 1
    )
    .into_bytes();
    let u_big_cl = spawn_webdav_raw_response(too_big_head).await;
    let t_big_cl = WebDavTarget::new(&u_big_cl, "root", "nb:webdav:w3c8")
        .allow_loopback_for_test()
        .with_test_auth("Basic dXNlcjpwYXNz");
    let err_big_cl = t_big_cl
        .list("")
        .await
        .expect_err("oversized Content-Length must fail fast");
    assert!(err_big_cl.contains("exceeds"), "{err_big_cl}");
}

#[tokio::test]
async fn w3c10_webdav_list_rejects_non_utf8_content_type() {
    let raw = b"HTTP/1.1 207 Multi-Status\r\nContent-Type: application/xml; x=\xff\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_vec();
    let url = spawn_webdav_raw_response(raw).await;
    let t = WebDavTarget::new(&url, "root", "nb:webdav:w3c10")
        .allow_loopback_for_test()
        .with_test_auth("Basic dXNlcjpwYXNz");
    let err = t
        .list("")
        .await
        .expect_err("invalid UTF-8 Content-Type header must fail PROPFIND");
    assert!(!err.is_empty());
}

#[tokio::test]
async fn air_gap_blocks_non_loopback_webdav_target_and_dns_pin() {
    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    let _air_gap = crate::commands::safe_http::AirGapTestGuard::enabled_async().await;

    let remote = WebDavTarget::new("https://dav.example.com", "root", "nb:webdav:airgap")
        .with_test_auth("Basic dXNlcjpwYXNz");
    let err = remote
        .list("")
        .await
        .expect_err("air-gap must block non-loopback WebDAV endpoint");
    assert!(err.contains("[SEC-AIRGAP]"), "got: {err}");

    let dns_err = pinned_http_client_with_addrs(
        "dav.example.com",
        443,
        "https://dav.example.com",
        vec!["93.184.216.34:443".parse().unwrap()],
    )
    .expect_err("air-gap must block non-loopback pinned IP");
    assert!(dns_err.contains("[SEC-AIRGAP]"), "got: {dns_err}");

    // Invalid endpoint URL while air-gap is enabled covers pinned_http_client parse error closure.
    let invalid = WebDavTarget::new("not-a-valid-url", "root", "nb:webdav:airgap-bad")
        .with_test_auth("Basic dXNlcjpwYXNz");
    let invalid_err = invalid
        .list("")
        .await
        .expect_err("air-gap must block invalid WebDAV endpoint URL");
    assert!(invalid_err.contains("[SEC-AIRGAP]"), "got: {invalid_err}");
}

#[tokio::test]
async fn w4_webdav_exists_501_guards_connection_error_and_propfind_retry() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    // 1) exists() rejects unsafe remote keys and invalid endpoint before network I/O.
    let invalid_t = WebDavTarget::new("http://127.0.0.1:1", "root", "nb:webdav:w4")
        .with_test_auth("Basic dXNlcjpwYXNz");
    assert!(invalid_t.exists("../escape").await.is_err());
    assert!(invalid_t.exists("book/rev-1/blocks/a").await.is_err());

    // 2) exists() handles 501 Not Implemented -> Ok(false) and closed loopback -> Err.
    let raw_501 =
        b"HTTP/1.1 501 Not Implemented\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_vec();
    let u_501 = spawn_webdav_raw_response(raw_501).await;
    let t_501 = WebDavTarget::new(&u_501, "root", "nb:webdav:w4-501")
        .allow_loopback_for_test()
        .with_test_auth("Basic dXNlcjpwYXNz")
        .with_retry_policy(RetryPolicy::new(1, 0));
    assert!(!t_501
        .exists("book/rev-1/blocks/a")
        .await
        .expect("501 should map to Ok(false)"));

    let closed_port = {
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        l.local_addr().unwrap().port()
    };
    let t_closed = WebDavTarget::new(
        &format!("http://127.0.0.1:{closed_port}"),
        "root",
        "nb:webdav:w4-closed",
    )
    .allow_loopback_for_test()
    .with_test_auth("Basic dXNlcjpwYXNz")
    .with_retry_policy(RetryPolicy::new(2, 0));
    let conn_err = t_closed
        .exists("book/rev-1/blocks/a")
        .await
        .expect_err("closed loopback must fail exists()");
    assert!(conn_err.contains("HEAD"), "{conn_err}");

    // 3) list() retries transient 503 and recovers on 207 Multi-Status.
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let srv = tokio::spawn(async move {
        let body_207 = r#"<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:"><d:response><d:href>/root/book/rev-1/manifest.json</d:href></d:response></d:multistatus>"#;
        let responses = [
            "HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                .to_string(),
            format!(
                "HTTP/1.1 207 Multi-Status\r\nContent-Type: application/xml\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body_207.len(),
                body_207
            ),
        ];
        for resp in responses {
            let Ok((mut s, _)) = listener.accept().await else {
                break;
            };
            let mut buf = [0u8; 4096];
            let _ = s.read(&mut buf).await;
            let _ = s.write_all(resp.as_bytes()).await;
            let _ = s.shutdown().await;
        }
    });
    let t_retry = WebDavTarget::new(&format!("http://{addr}"), "root", "nb:webdav:w4-retry")
        .allow_loopback_for_test()
        .with_test_auth("Basic dXNlcjpwYXNz")
        .with_retry_policy(RetryPolicy::new(2, 0));
    let listed = t_retry.list("").await.expect("PROPFIND 503->207 recovery");
    assert_eq!(listed, vec!["/root/book/rev-1/manifest.json".to_string()]);
    let _ = srv.await;
}
