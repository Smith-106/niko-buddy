// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::tauri_test_harness::global_test_serial_async;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

struct EnvRestore(Vec<(&'static str, Option<String>)>);

impl EnvRestore {
    fn clear(keys: &[&'static str]) -> Self {
        let mut saved = Vec::with_capacity(keys.len());
        for &key in keys {
            saved.push((key, std::env::var(key).ok()));
            std::env::remove_var(key);
        }
        Self(saved)
    }
}

impl Drop for EnvRestore {
    fn drop(&mut self) {
        for (k, v) in self.0.drain(..) {
            if let Some(val) = v {
                std::env::set_var(k, val);
            } else {
                std::env::remove_var(k);
            }
        }
    }
}

fn sample_cfg() -> GitHubConfig {
    GitHubConfig {
        owner: "demo".to_string(),
        repo: "vault".to_string(),
        branch: "main".to_string(),
        path_prefix: "sync".to_string(),
    }
}

#[test]
fn w2d_github_direct_client_pins_public_and_blocks_private_or_metadata_ips() {
    let url = "https://api.github.com/repos/demo/vault";
    assert!(build_pinned_github_direct_client("api.github.com", url, vec![]).is_err());
    for blocked_ip in [
        IpAddr::V4(Ipv4Addr::new(169, 254, 169, 254)),
        IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1)),
        IpAddr::V4(Ipv4Addr::new(10, 0, 0, 5)),
        IpAddr::V4(Ipv4Addr::new(192, 168, 1, 1)),
        IpAddr::V6("fe80::1".parse().unwrap()),
    ] {
        assert!(
            build_pinned_github_direct_client(
                "api.github.com",
                url,
                vec![SocketAddr::new(blocked_ip, 443)],
            )
            .is_err(),
            "direct GitHub client must reject blocked IP {blocked_ip}"
        );
    }
    assert!(build_pinned_github_direct_client(
        "api.github.com",
        url,
        vec![SocketAddr::new(
            IpAddr::V4(Ipv4Addr::new(140, 82, 114, 6)),
            443
        )],
    )
    .is_ok());
    assert!(build_pinned_github_direct_client(
        "api.github.com",
        url,
        vec![SocketAddr::new(
            IpAddr::V4(Ipv4Addr::new(198, 18, 0, 1)),
            443
        )],
    )
    .is_ok());
}

#[tokio::test]
async fn w2d_github_sync_routes_through_configured_proxy_and_respects_no_proxy() {
    let _serial = global_test_serial_async().await;
    let _env = EnvRestore::clear(&[
        "HTTPS_PROXY",
        "https_proxy",
        "HTTP_PROXY",
        "http_proxy",
        "ALL_PROXY",
        "all_proxy",
        "NO_PROXY",
        "no_proxy",
    ]);

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let proxy_port = listener.local_addr().unwrap().port();
    let proxy_task = tokio::spawn(async move {
        let (mut sock, _) = listener.accept().await.unwrap();
        let mut buf = vec![0u8; 4096];
        let n = sock.read(&mut buf).await.unwrap();
        let req = String::from_utf8_lossy(&buf[..n]).to_string();
        let body = r#"{"name":"vault"}"#;
        let resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        sock.write_all(resp.as_bytes()).await.unwrap();
        req
    });

    std::env::set_var("HTTP_PROXY", format!("http://127.0.0.1:{proxy_port}"));
    let target = GitHubTarget::new(&sample_cfg(), "nb:github:acct1")
        .expect("target")
        .with_test_endpoint("http://github-proxy-e2e.invalid/repos", "ghp_proxy_tok")
        .with_test_dns_addrs(vec![SocketAddr::new(
            IpAddr::V4(Ipv4Addr::new(140, 82, 114, 6)),
            80,
        )]);
    let resp = target
        .call("GET", "", None, SYNC_MAX_METADATA_BYTES)
        .await
        .expect("GitHubTarget must succeed via configured HTTP proxy");
    assert_eq!(resp.status, 200);
    let captured = proxy_task.await.unwrap();
    assert!(
        captured.contains("http://github-proxy-e2e.invalid/repos/demo/vault"),
        "proxy should receive absolute-form target URL: {captured}"
    );
    assert!(
        captured
            .to_ascii_lowercase()
            .contains("authorization: bearer ghp_proxy_tok"),
        "proxy request must carry bearer auth header: {captured}"
    );

    std::env::set_var("HTTPS_PROXY", "http://169.254.169.254:80");
    let direct_target = GitHubTarget::new(&sample_cfg(), "nb:github:acct1").expect("target");
    assert!(direct_target
        .resolve_http_client("https://api.github.com/repos/demo/vault")
        .await
        .is_err());

    std::env::set_var("NO_PROXY", "github-proxy-e2e.invalid");
    let bypass_url = reqwest::Url::parse("http://github-proxy-e2e.invalid/repos/demo/vault")
        .expect("valid url");
    assert_eq!(
        crate::commands::safe_http::resolve_configured_proxy_for_url(&bypass_url)
            .expect("no_proxy bypass should succeed"),
        None
    );
}

#[tokio::test]
async fn std002_github_proxy_branch_enforces_dns_and_ssrf_blocked_ip_check() {
    let _serial = global_test_serial_async().await;
    let _env = EnvRestore::clear(&[
        "HTTPS_PROXY",
        "https_proxy",
        "HTTP_PROXY",
        "http_proxy",
        "ALL_PROXY",
        "all_proxy",
        "NO_PROXY",
        "no_proxy",
    ]);

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let proxy_port = listener.local_addr().unwrap().port();
    let proxy_url = format!("http://127.0.0.1:{proxy_port}");
    std::env::set_var("HTTPS_PROXY", &proxy_url);
    std::env::set_var("HTTP_PROXY", &proxy_url);

    let target = GitHubTarget::new(&sample_cfg(), "nb:github:acct1").expect("target");

    // 1) Explicit loopback / metadata / RFC1918 / link-local IP endpoints MUST be blocked
    // even when HTTP_PROXY / HTTPS_PROXY is configured.
    for blocked_url in [
        "https://127.0.0.1/repos/demo/vault",
        "http://169.254.169.254/latest/meta-data",
        "https://10.0.0.1/api/v3/repos/demo/vault",
        "https://192.168.1.10/api/v3/repos/demo/vault",
        "https://[::1]/repos/demo/vault",
        "https://[fe80::1]/repos/demo/vault",
    ] {
        let err = target
            .resolve_http_client(blocked_url)
            .await
            .expect_err("proxied GitHub endpoint pointing to blocked IP must be rejected");
        assert!(
            err.contains("blocked IP"),
            "expected SSRF blocked IP error for {blocked_url}, got: {err}"
        );
    }

    // 2) Domain endpoint hitting the proxy branch whose DNS resolves to blocked IPs MUST be blocked.
    let domain_url = "https://custom-ghe.example/api/v3/repos/demo/vault";
    let parsed_domain = reqwest::Url::parse(domain_url).unwrap();
    assert_eq!(
        crate::commands::safe_http::resolve_configured_proxy_for_url(&parsed_domain)
            .expect("proxy resolved")
            .as_deref(),
        Some(proxy_url.as_str()),
        "test precondition: custom domain must take the proxy branch"
    );
    for rebind_ip in [
        IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1)),
        IpAddr::V4(Ipv4Addr::new(169, 254, 169, 254)),
        IpAddr::V4(Ipv4Addr::new(10, 0, 0, 1)),
    ] {
        let rebind_target = GitHubTarget::new(&sample_cfg(), "nb:github:acct1")
            .expect("target")
            .with_test_dns_addrs(vec![SocketAddr::new(rebind_ip, 443)]);
        let err = rebind_target
            .resolve_http_client(domain_url)
            .await
            .expect_err("proxied GitHub domain resolving to blocked IP must be rejected");
        assert!(
            err.contains("blocked IP"),
            "expected SSRF blocked IP error for DNS -> {rebind_ip}, got: {err}"
        );
    }

    // 3) Domain endpoint resolving to a public IP passes SSRF check and builds the proxied client.
    let public_target = GitHubTarget::new(&sample_cfg(), "nb:github:acct1")
        .expect("target")
        .with_test_dns_addrs(vec![SocketAddr::new(
            IpAddr::V4(Ipv4Addr::new(140, 82, 114, 6)),
            443,
        )]);
    assert!(
        public_target.resolve_http_client(domain_url).await.is_ok(),
        "public IP under configured proxy should succeed"
    );
}
