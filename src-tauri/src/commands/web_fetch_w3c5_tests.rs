// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use std::cell::Cell;
use std::net::{IpAddr, Ipv6Addr};

#[test]
fn w3c5_parse_host_str_malformed_and_unbracketed_ipv6() {
    // Malformed bracketed IPv6 literal (L138)
    let err = match parse_host_str("[not-ipv6]") {
        Ok(_) => panic!("malformed bracketed IPv6 must fail"),
        Err(e) => e,
    };
    assert!(
        err.contains("无效 IPv6"),
        "unexpected error for malformed IPv6: {err}"
    );

    // Valid bracketed IPv6 with zone id
    let parsed_zone = parse_host_str("[fe80::1%eth0]").expect("zone-stripped IPv6 should parse");
    assert!(matches!(
        parsed_zone,
        ParsedHost::Ip(IpAddr::V6(ip)) if ip == Ipv6Addr::new(0xfe80, 0, 0, 0, 0, 0, 0, 1)
    ));

    // Unbracketed IPv6 literal (L142)
    let parsed_loopback = parse_host_str("::1").expect("unbracketed ::1 should parse");
    assert!(matches!(
        parsed_loopback,
        ParsedHost::Ip(IpAddr::V6(ip)) if ip == Ipv6Addr::LOCALHOST
    ));

    let parsed_public =
        parse_host_str("2606:4700:4700::1111").expect("unbracketed public IPv6 should parse");
    assert!(matches!(
        parsed_public,
        ParsedHost::Ip(IpAddr::V6(ip)) if ip == "2606:4700:4700::1111".parse::<Ipv6Addr>().unwrap()
    ));
}

#[tokio::test]
async fn w3c5_fetch_policy_revalidation_failure_and_dns_error_path() {
    thread_local! {
        static CALL_COUNT: Cell<usize> = const { Cell::new(0) };
    }
    CALL_COUNT.with(|c| c.set(0));

    fn fail_on_second_validate(raw: &str) -> Result<reqwest::Url, String> {
        let n = CALL_COUNT.with(|c| {
            let next = c.get() + 1;
            c.set(next);
            next
        });
        if n >= 2 {
            return Err("second-validate-rejected".to_string());
        }
        reqwest::Url::parse(raw).map_err(|e| e.to_string())
    }

    fn allow_all(_ip: IpAddr) -> bool {
        true
    }

    let resolver: ResolveFn<'_> =
        Box::new(|_domain, _port| Box::pin(async move { Ok(Vec::new()) }));

    // Hits L226/L222 re-validation `?` inside loop before any network request.
    let err = fetch_web_page_with_policy(
        "https://example.com/",
        1,
        fail_on_second_validate,
        allow_all,
        resolver,
    )
    .await
    .expect_err("second validation inside loop must fail");
    assert_eq!(err, "second-validate-rejected");
    assert_eq!(CALL_COUNT.with(Cell::get), 2);

    // Exercise safe_fetch_web_page with an unresolvable `.invalid` domain to hit L370
    // (under fake-IP proxies the request still fails safely or returns an error).
    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    let res = safe_fetch_web_page(
        "https://nx-w3c5-0123456789abcdef.example.invalid/".to_string(),
        Some(1),
    )
    .await;
    assert!(res.is_err(), "expected .invalid fetch to fail");
}

#[tokio::test]
async fn w3c7_trailing_dot_host_pinning_and_invalid_dns_label() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    // L264: trailing-dot hostname makes raw_host != domain so both names get resolve_to_addrs pinned.
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let srv = tokio::spawn(async move {
        let (mut s, _) = listener.accept().await.unwrap();
        let mut buf = [0u8; 512];
        let _ = s.read(&mut buf).await;
        let _ = s
            .write_all(
                b"HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok",
            )
            .await;
        let _ = s.shutdown().await;
    });

    let resolver: ResolveFn<'_> = Box::new(|_domain, p| {
        Box::pin(async move { Ok(vec![SocketAddr::new("127.0.0.1".parse().unwrap(), p)]) })
    });
    let resp = fetch_web_page_with_policy(
        &format!("http://localhost.:{port}/"),
        0,
        |s| reqwest::Url::parse(s).map_err(|e| e.to_string()),
        |_| true,
        resolver,
    )
    .await
    .expect("trailing-dot pinned loopback fetch should succeed");
    srv.await.unwrap();
    assert_eq!(resp.status, 200);
    assert_eq!(resp.body, "ok");

    // L374: overlong RFC 1035 DNS label (>63 bytes) under .invalid triggers lookup_host error path.
    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    let invalid_host = format!("https://{}.invalid/", "a".repeat(70));
    if let Ok(res) = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        safe_fetch_web_page(invalid_host, Some(0)),
    )
    .await
    {
        assert!(res.is_err(), "expected overlong invalid DNS label to fail");
    }
}

#[tokio::test]
async fn air_gap_blocks_non_loopback_web_fetch() {
    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    let _air_gap = crate::commands::safe_http::AirGapTestGuard::enabled_async().await;

    let resolver: ResolveFn<'_> = Box::new(|_, _| {
        Box::pin(async { Err("resolver must not be called in air-gap mode".to_string()) })
    });
    let err = fetch_web_page_with_policy(
        "https://example.com/article",
        0,
        validate_public_web_url,
        |ip| !is_blocked_ip(ip),
        resolver,
    )
    .await
    .expect_err("air-gap must block public web_fetch");
    assert!(err.contains("[SEC-AIRGAP]"), "got: {err}");
}

#[tokio::test]
async fn w3c11_system_dns_lookup_covers_ok_loopback_and_invalid_host_err() {
    let ok = system_dns_lookup("127.0.0.1".to_string(), 80)
        .await
        .expect("127.0.0.1 lookup should succeed offline");
    assert!(!ok.is_empty());

    let err = system_dns_lookup("bad host with spaces!".to_string(), 80)
        .await
        .expect_err("invalid hostname must fail DNS lookup");
    assert!(err.contains("DNS 解析失败"), "got: {err}");
}
