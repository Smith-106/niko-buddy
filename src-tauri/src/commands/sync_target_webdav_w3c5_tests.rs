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
        .with_test_auth("Basic dXNlcjpwYXNz");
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
