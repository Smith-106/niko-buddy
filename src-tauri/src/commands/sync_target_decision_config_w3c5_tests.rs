// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

#[test]
fn w3c5_validate_webdav_host_ip_covers_malformed_and_unbracketed_ipv6() {
    let endpoint = "https://user:pass@dav.example.com/dav";

    // Malformed bracketed IPv6 host (L143-148)
    let err = validate_webdav_host_ip("[not-ipv6]", endpoint)
        .expect_err("malformed bracketed IPv6 must fail");
    assert!(
        err.contains("malformed IPv6 host"),
        "unexpected error: {err}"
    );
    assert!(
        !err.contains("pass"),
        "error must redact credentials: {err}"
    );

    // Bracketed blocked IPv6 with zone ID
    let err = validate_webdav_host_ip("[fe80::1%eth0]", endpoint)
        .expect_err("link-local IPv6 with zone must be blocked");
    assert!(
        err.contains("endpoint IP is blocked"),
        "unexpected error: {err}"
    );

    // Bracketed public IPv6 allowed
    validate_webdav_host_ip("[2606:4700:4700::1111]", endpoint)
        .expect("public bracketed IPv6 should pass");

    // Unbracketed blocked IPv6 (L156-161)
    let err = validate_webdav_host_ip("::1", endpoint)
        .expect_err("unbracketed loopback IPv6 must be blocked");
    assert!(
        err.contains("endpoint IP is blocked"),
        "unexpected error: {err}"
    );

    // Unbracketed public IPv6 allowed
    validate_webdav_host_ip("2606:4700:4700::1111", endpoint)
        .expect("unbracketed public IPv6 should pass");

    // Blocked IPv4 rejected
    let err =
        validate_webdav_host_ip("127.0.0.1", endpoint).expect_err("loopback IPv4 must be blocked");
    assert!(
        err.contains("endpoint IP is blocked"),
        "unexpected error: {err}"
    );
}
