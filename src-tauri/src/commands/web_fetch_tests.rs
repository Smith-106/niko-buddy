// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

async fn read_full_http_request(sock: &mut TcpStream) {
    let mut buf = Vec::with_capacity(1024);
    let mut tmp = [0u8; 1024];
    let header_end = loop {
        match sock.read(&mut tmp).await {
            Ok(0) => return,
            Ok(n) => {
                buf.extend_from_slice(&tmp[..n]);
                if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                    break pos + 4;
                }
            }
            Err(_) => return,
        }
    };
    let headers = String::from_utf8_lossy(&buf[..header_end]);
    let content_len: usize = headers
        .lines()
        .find_map(|line| {
            let (k, v) = line.split_once(':')?;
            k.trim()
                .eq_ignore_ascii_case("content-length")
                .then(|| v.trim().parse::<usize>().ok())
                .flatten()
        })
        .unwrap_or(0);
    let mut body_read = buf.len().saturating_sub(header_end);
    while body_read < content_len {
        match sock.read(&mut tmp).await {
            Ok(0) => break,
            Ok(n) => body_read += n,
            Err(_) => break,
        }
    }
}

async fn write_http_response(sock: &mut TcpStream, bytes: &[u8]) {
    let _ = sock.write_all(bytes).await;
    let _ = sock.flush().await;
    let _ = sock.shutdown().await;
}

fn allow_any_test_url(raw: &str) -> Result<reqwest::Url, String> {
    reqwest::Url::parse(raw.trim()).map_err(|e| format!("invalid test url: {e}"))
}

fn allow_loopback_test_ip(ip: IpAddr) -> bool {
    ip.is_loopback()
}

#[test]
fn is_blocked_ip_covers_all_required_private_and_reserved_cidrs() {
    let blocked = [
        "10.0.0.1",
        "10.255.255.254",
        "172.16.0.1",
        "172.31.255.254",
        "192.168.0.1",
        "192.168.1.254",
        "192.0.0.1",
        "198.18.0.1",
        "198.19.255.254",
        "240.0.0.1",
        "255.255.255.255",
        "192.0.2.1",
        "224.0.0.1",
        "127.0.0.1",
        "127.255.255.1",
        "169.254.169.254",
        "169.254.0.1",
        "100.64.0.1",
        "100.127.255.254",
        "0.0.0.0",
        "0.1.2.3",
        "::1",
        "::",
        "fc00::1",
        "fd12:3456::1",
        "fe80::1",
        "febf::1",
        "fec0::1",
        "2001:db8::1",
        "ff02::1",
        "::ffff:127.0.0.1",
        "::ffff:169.254.169.254",
        "::ffff:8.8.8.8",
        "64:ff9b::127.0.0.1",
        "64:ff9b::8.8.8.8",
        "64:ff9b:1::1",
        "2002:7f00:1::1",
        "2001:0:4136:e378:8000:63bf:3fff:fdd2",
        "::ffff:0:127.0.0.1",
        "100::1",
    ];
    for raw in blocked {
        let ip: IpAddr = raw.parse().unwrap();
        assert!(is_blocked_ip(ip), "expected blocked IP: {raw}");
        assert!(!is_public_ip(ip), "expected non-public IP: {raw}");
    }

    let allowed = [
        "1.1.1.1",
        "8.8.8.8",
        "93.184.216.34",
        "100.63.255.1",
        "100.128.0.1",
        "2606:4700:4700::1111",
    ];
    for raw in allowed {
        let ip: IpAddr = raw.parse().unwrap();
        assert!(!is_blocked_ip(ip), "expected public IP: {raw}");
        assert!(is_public_ip(ip), "expected public IP: {raw}");
    }
}

#[test]
fn validate_public_web_url_blocks_obfuscated_loopback_private_and_userinfo() {
    let bad = [
        "not a url",
        "file:///etc/passwd",
        "ftp://example.com/a",
        "http://user:pass@example.com/",
        "http://localhost/admin",
        "https://sub.localhost./",
        "https://ollama.local/v1",
        "https://metadata.internal/latest",
        "http://./",
        "http://127.0.0.1/",
        "http://169.254.169.254/latest/meta-data",
        "http://2130706433/",
        "http://0x7f000001/",
        "http://0177.0.0.1/",
        "http://127.1/",
        "https://[::1]/",
        "https://[::ffff:127.0.0.1]/",
        "https://[fe80::1]/",
        "https://[fd00::1]/",
        "https://[64:ff9b::127.0.0.1]/",
        "https://[64:ff9b:1::1]/",
        "https://[2002:7f00:1::1]/",
        "https://[2001::1]/",
        "https://[::ffff:0:127.0.0.1]/",
        "https://[100::1]/",
    ];
    for raw in bad {
        assert!(
            validate_public_web_url(raw).is_err(),
            "expected URL rejection: {raw}"
        );
    }
    assert!(validate_public_web_url("https://example.com/article?id=1").is_ok());
    assert!(validate_public_web_url("http://93.184.216.34/page").is_ok());
    assert!(validate_public_web_url("https://[2606:4700:4700::1111]/").is_ok());
}

#[test]
fn parse_url_host_rejects_missing_and_empty_dot_host() {
    let data_url = reqwest::Url::parse("data:text/plain,hello").unwrap();
    assert!(parse_url_host(&data_url).is_err());

    let dot_url = reqwest::Url::parse("http://./path").unwrap();
    assert!(parse_url_host(&dot_url).is_err());

    let v6_url = reqwest::Url::parse("https://[2606:4700:4700::1111]/").unwrap();
    assert!(matches!(
        parse_url_host(&v6_url),
        Ok(ParsedHost::Ip(IpAddr::V6(_)))
    ));
}

#[tokio::test]
async fn dns_rebinding_mixed_or_private_resolution_fails_closed_before_connect() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let hits = Arc::new(AtomicUsize::new(0));
    let hits_bg = Arc::clone(&hits);
    let server = tokio::spawn(async move {
        while let Ok((mut sock, _)) = listener.accept().await {
            hits_bg.fetch_add(1, Ordering::SeqCst);
            read_full_http_request(&mut sock).await;
            write_http_response(&mut sock, b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok").await;
        }
    });

    let public_ip: IpAddr = "93.184.216.34".parse().unwrap();
    let private_ip: IpAddr = "127.0.0.1".parse().unwrap();
    let url = format!("http://rebind-test.example:{port}/secret");
    let err = fetch_public_web_page_with_resolver(&url, 3, move |_domain, p| async move {
        Ok(vec![
            SocketAddr::new(public_ip, p),
            SocketAddr::new(private_ip, p),
        ])
    })
    .await
    .unwrap_err();
    assert!(err.contains("SSRF"), "{err}");
    assert_eq!(hits.load(Ordering::SeqCst), 0);

    // Empty DNS result fails closed.
    let err_empty =
        fetch_public_web_page_with_resolver(&url, 1, |_d, _p| async move { Ok(vec![]) })
            .await
            .unwrap_err();
    assert!(err_empty.contains("为空"), "{err_empty}");

    // Resolver error propagates.
    let err_res = fetch_public_web_page_with_resolver(&url, 1, |_d, _p| async move {
        Err("dns timeout".to_string())
    })
    .await
    .unwrap_err();
    assert_eq!(err_res, "dns timeout");

    server.abort();
}

#[tokio::test]
async fn redirect_location_validation_covers_empty_invalid_and_blocked() {
    let base = reqwest::Url::parse("https://public.example/start").unwrap();
    assert!(validate_redirect_location(&base, "   ").is_err());
    assert!(validate_redirect_location(&base, "http://127.0.0.1:8080/internal").is_err());
    assert!(validate_redirect_location(&base, "http://169.254.169.254/latest/meta-data").is_err());
    assert!(validate_redirect_location(&base, "https://[::ffff:10.0.0.1]/secret").is_err());
    assert!(validate_redirect_location(&base, "file:///etc/passwd").is_err());
    assert!(validate_redirect_location(&base, "/relative/safe").is_ok());

    let opaque_base = reqwest::Url::parse("data:text/plain,hello").unwrap();
    assert!(validate_redirect_location(&opaque_base, "relative/path").is_err());
}

#[tokio::test]
async fn fetch_loop_handles_200_redirects_and_trailing_dot_domain() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = tokio::spawn(async move {
        for _ in 0..5 {
            let Ok((mut sock, _)) = listener.accept().await else {
                break;
            };
            let mut req = Vec::new();
            let mut tmp = [0u8; 1024];
            let header_end = loop {
                match sock.read(&mut tmp).await {
                    Ok(0) => return,
                    Ok(n) => {
                        req.extend_from_slice(&tmp[..n]);
                        if let Some(pos) = req.windows(4).position(|w| w == b"\r\n\r\n") {
                            break pos + 4;
                        }
                    }
                    Err(_) => return,
                }
            };
            let first_line = String::from_utf8_lossy(&req[..header_end])
                .lines()
                .next()
                .unwrap_or("")
                .to_string();
            if first_line.starts_with("GET /redirect ") {
                write_http_response(
                    &mut sock,
                    b"HTTP/1.1 302 Found\r\nLocation: /final\r\nContent-Length: 0\r\n\r\n",
                )
                .await;
            } else if first_line.starts_with("GET /no-loc ") {
                write_http_response(
                    &mut sock,
                    b"HTTP/1.1 302 Found\r\nContent-Length: 0\r\n\r\n",
                )
                .await;
            } else if first_line.starts_with("GET /bad-utf8 ") {
                let mut resp = b"HTTP/1.1 302 Found\r\nLocation: ".to_vec();
                resp.extend_from_slice(&[0xff, 0xfe]);
                resp.extend_from_slice(b"\r\nContent-Length: 0\r\n\r\n");
                write_http_response(&mut sock, &resp).await;
            } else {
                write_http_response(
                    &mut sock,
                    b"HTTP/1.1 200 OK\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: 5\r\n\r\nhello",
                )
                .await;
            }
        }
    });

    // Trailing dot triggers raw_host != domain pinning branch; port 0 gets filled with request port.
    let url = format!("http://mock-public.test.:{port}/redirect");
    let resp = fetch_web_page_with_policy(
        &url,
        3,
        allow_any_test_url,
        allow_loopback_test_ip,
        Box::new(|_domain, _p| {
            Box::pin(async move { Ok(vec![SocketAddr::new("127.0.0.1".parse().unwrap(), 0)]) })
        }),
    )
    .await
    .expect("redirect to final 200");
    assert_eq!(resp.status, 200);
    assert!(resp.final_url.ends_with("/final"));
    assert_eq!(resp.content_type, "text/plain; charset=utf-8");
    assert_eq!(resp.body, "hello");

    // Redirect hop limit exceeded.
    let err_hops = fetch_web_page_with_policy(
        &url,
        0,
        allow_any_test_url,
        allow_loopback_test_ip,
        Box::new(|_domain, p| {
            Box::pin(async move { Ok(vec![SocketAddr::new("127.0.0.1".parse().unwrap(), p)]) })
        }),
    )
    .await
    .unwrap_err();
    assert!(err_hops.contains("超过上限"), "{err_hops}");

    // Missing Location header.
    let no_loc_url = format!("http://127.0.0.1:{port}/no-loc");
    let err_no_loc = fetch_web_page_with_policy(
        &no_loc_url,
        2,
        allow_any_test_url,
        allow_loopback_test_ip,
        Box::new(|_d, _p| Box::pin(async move { Ok(vec![]) })),
    )
    .await
    .unwrap_err();
    assert!(err_no_loc.contains("缺少 Location"), "{err_no_loc}");

    // Non-UTF8 Location header.
    let bad_utf8_url = format!("http://127.0.0.1:{port}/bad-utf8");
    let err_utf8 = fetch_web_page_with_policy(
        &bad_utf8_url,
        2,
        allow_any_test_url,
        allow_loopback_test_ip,
        Box::new(|_d, _p| Box::pin(async move { Ok(vec![]) })),
    )
    .await
    .unwrap_err();
    assert!(err_utf8.contains("UTF-8"), "{err_utf8}");

    server.abort();
}

#[tokio::test]
async fn fetch_loop_rejects_declared_and_streamed_oversize_bodies_and_connect_errors() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = tokio::spawn(async move {
        for i in 0..2 {
            let Ok((mut sock, _)) = listener.accept().await else {
                break;
            };
            read_full_http_request(&mut sock).await;
            if i == 0 {
                let too_big = MAX_RESPONSE_BODY_BYTES + 1;
                let hdr = format!("HTTP/1.1 200 OK\r\nContent-Length: {too_big}\r\n\r\n");
                write_http_response(&mut sock, hdr.as_bytes()).await;
            } else {
                // Chunked transfer exceeding MAX_RESPONSE_BODY_BYTES without Content-Length header.
                let _ = sock
                    .write_all(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n")
                    .await;
                let chunk_size = 64 * 1024;
                let payload = vec![b'a'; chunk_size];
                let chunk_hdr = format!("{chunk_size:x}\r\n");
                let num_chunks = (MAX_RESPONSE_BODY_BYTES / chunk_size) + 2;
                for _ in 0..num_chunks {
                    if sock.write_all(chunk_hdr.as_bytes()).await.is_err() {
                        break;
                    }
                    if sock.write_all(&payload).await.is_err() {
                        break;
                    }
                    if sock.write_all(b"\r\n").await.is_err() {
                        break;
                    }
                }
                let _ = sock.write_all(b"0\r\n\r\n").await;
                let _ = sock.flush().await;
                let _ = sock.shutdown().await;
            }
        }
    });

    let url = format!("http://127.0.0.1:{port}/big");
    let err_declared = fetch_web_page_with_policy(
        &url,
        1,
        allow_any_test_url,
        allow_loopback_test_ip,
        Box::new(|_d, _p| Box::pin(async move { Ok(vec![]) })),
    )
    .await
    .unwrap_err();
    assert!(err_declared.contains("响应体过大"), "{err_declared}");

    let err_stream = fetch_web_page_with_policy(
        &url,
        1,
        allow_any_test_url,
        allow_loopback_test_ip,
        Box::new(|_d, _p| Box::pin(async move { Ok(vec![]) })),
    )
    .await
    .unwrap_err();
    assert!(err_stream.contains("超过上限"), "{err_stream}");

    server.abort();

    // Connection refused on an unbound ephemeral port.
    let dead_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let dead_port = dead_listener.local_addr().unwrap().port();
    drop(dead_listener);
    let err_conn = fetch_web_page_with_policy(
        &format!("http://127.0.0.1:{dead_port}/down"),
        1,
        allow_any_test_url,
        allow_loopback_test_ip,
        Box::new(|_d, _p| Box::pin(async move { Ok(vec![]) })),
    )
    .await
    .unwrap_err();
    assert!(err_conn.contains("网页请求失败"), "{err_conn}");
}

#[tokio::test]
async fn live_redirect_hop_validation_blocks_302_without_contacting_target_or_following() {
    let secret_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let secret_port = secret_listener.local_addr().unwrap().port();
    let secret_hits = Arc::new(AtomicUsize::new(0));
    let secret_hits_bg = Arc::clone(&secret_hits);
    let secret_task = tokio::spawn(async move {
        while let Ok((mut sock, _)) = secret_listener.accept().await {
            secret_hits_bg.fetch_add(1, Ordering::SeqCst);
            read_full_http_request(&mut sock).await;
            write_http_response(
                &mut sock,
                b"HTTP/1.1 200 OK\r\nContent-Length: 6\r\n\r\nsecret",
            )
            .await;
        }
    });

    let redirect_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let redirect_port = redirect_listener.local_addr().unwrap().port();
    let redirect_task = tokio::spawn(async move {
        if let Ok((mut sock, _)) = redirect_listener.accept().await {
            read_full_http_request(&mut sock).await;
            let resp = format!(
                "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:{secret_port}/secret\r\nContent-Length: 0\r\n\r\n"
            );
            write_http_response(&mut sock, resp.as_bytes()).await;
        }
    });

    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap();
    let resp = client
        .get(format!("http://127.0.0.1:{redirect_port}/go"))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status().as_u16(), 302);
    let loc = resp
        .headers()
        .get(reqwest::header::LOCATION)
        .unwrap()
        .to_str()
        .unwrap();
    let base = reqwest::Url::parse("https://public.example/go").unwrap();
    let err = validate_redirect_location(&base, loc).unwrap_err();
    assert!(err.contains("SSRF"), "{err}");
    assert_eq!(secret_hits.load(Ordering::SeqCst), 0);

    secret_task.abort();
    redirect_task.abort();
}

#[tokio::test(flavor = "current_thread")]
async fn safe_fetch_web_page_rejects_locked_app_and_invalid_url() {
    {
        let _locked = crate::app_lock::TestLockedAppGuard::locked_async().await;
        let err = safe_fetch_web_page("https://example.com".into(), Some(1))
            .await
            .unwrap_err();
        assert!(!err.is_empty());
    }
    let err_invalid = safe_fetch_web_page("file:///etc/passwd".into(), None)
        .await
        .unwrap_err();
    assert!(err_invalid.contains("http 或 https"), "{err_invalid}");
}

fn reject_blocked_redirect_test_url(raw: &str) -> Result<reqwest::Url, String> {
    if raw.contains("/blocked") {
        return Err("blocked redirect target".to_string());
    }
    allow_any_test_url(raw)
}

#[tokio::test]
async fn w3b_fetch_loop_covers_port_host_redirect_error_chunk_eof_and_dns_closure() {
    // Unknown default port (data:) triggers ok_or_msg("无法确定目标端口")
    let err_port = fetch_web_page_with_policy(
        "data:text/plain,hi",
        1,
        allow_any_test_url,
        allow_loopback_test_ip,
        Box::new(|_d, _p| Box::pin(async move { Ok(vec![]) })),
    )
    .await
    .unwrap_err();
    assert!(err_port.contains("无法确定目标端口"), "{err_port}");

    // Empty dot host accepted by custom URL validator triggers parse_url_host error in fetch loop
    let err_host = fetch_web_page_with_policy(
        "http://./path",
        1,
        allow_any_test_url,
        allow_loopback_test_ip,
        Box::new(|_d, _p| Box::pin(async move { Ok(vec![]) })),
    )
    .await
    .unwrap_err();
    assert!(err_host.contains("主机名无效"), "{err_host}");

    // Local server: 302 -> /blocked (redirect validation error) and truncated body (chunk error)
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = tokio::spawn(async move {
        for _ in 0..2 {
            let Ok((mut sock, _)) = listener.accept().await else {
                break;
            };
            let mut req = Vec::new();
            let mut tmp = [0u8; 512];
            let n = sock.read(&mut tmp).await.unwrap_or(0);
            req.extend_from_slice(&tmp[..n]);
            let req_text = String::from_utf8_lossy(&req);
            if req_text.starts_with("GET /bad-redir ") {
                write_http_response(
                    &mut sock,
                    b"HTTP/1.1 302 Found\r\nLocation: /blocked\r\nContent-Length: 0\r\n\r\n",
                )
                .await;
            } else {
                write_http_response(
                    &mut sock,
                    b"HTTP/1.1 200 OK\r\nContent-Length: 128\r\n\r\nshort",
                )
                .await;
            }
        }
    });

    let err_redir = fetch_web_page_with_policy(
        &format!("http://127.0.0.1:{port}/bad-redir"),
        2,
        reject_blocked_redirect_test_url,
        allow_loopback_test_ip,
        Box::new(|_d, _p| Box::pin(async move { Ok(vec![]) })),
    )
    .await
    .unwrap_err();
    assert!(err_redir.contains("blocked redirect target"), "{err_redir}");

    let err_eof = fetch_web_page_with_policy(
        &format!("http://127.0.0.1:{port}/eof"),
        1,
        allow_any_test_url,
        allow_loopback_test_ip,
        Box::new(|_d, _p| Box::pin(async move { Ok(vec![]) })),
    )
    .await
    .unwrap_err();
    assert!(err_eof.contains("读取网页响应失败"), "{err_eof}");

    server.abort();

    // Exercise safe_fetch_web_page DNS lookup closure (fails either DNS error or SSRF fake-IP).
    let res_invalid = safe_fetch_web_page("https://nonexistent.invalid/".into(), Some(1)).await;
    assert!(res_invalid.is_err());
}
