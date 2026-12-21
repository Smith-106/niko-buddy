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
