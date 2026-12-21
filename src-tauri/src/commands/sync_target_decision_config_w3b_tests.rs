// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

#[test]
fn validate_webdav_endpoint_url_rejects_empty_schemeless_and_blocked_ips() {
    let err_empty = validate_webdav_endpoint_url("").unwrap_err();
    assert!(err_empty.contains("empty"), "got: {err_empty}");

    let err_no_scheme = validate_webdav_endpoint_url("example.com/dav").unwrap_err();
    assert!(err_no_scheme.contains("https://"), "got: {err_no_scheme}");

    let err_v4_private = validate_webdav_endpoint_url("https://10.0.0.1/dav").unwrap_err();
    assert!(err_v4_private.contains("blocked"), "got: {err_v4_private}");

    for ipv6_url in [
        "https://[fc00::1]/dav",
        "https://[fe80::1]/dav",
        "https://[::1]/dav",
    ] {
        let err = validate_webdav_endpoint_url(ipv6_url).unwrap_err();
        assert!(err.contains("blocked"), "url={ipv6_url}, got: {err}");
    }

    let err_bad_v6 = validate_webdav_endpoint_url("https://[not-ipv6]/dav").unwrap_err();
    assert!(!err_bad_v6.is_empty(), "got: {err_bad_v6}");

    let err_zone_v6 = validate_webdav_endpoint_url("https://[fe80::1%25eth0]/dav").unwrap_err();
    assert!(!err_zone_v6.is_empty(), "got: {err_zone_v6}");
}

#[test]
fn assert_no_secret_plaintext_rejects_invalid_json_non_object_and_unknown_key() {
    let err_json = assert_no_secret_plaintext("{bad").unwrap_err();
    assert!(err_json.contains("not valid JSON"), "got: {err_json}");

    let err_arr = assert_no_secret_plaintext("[1, 2]").unwrap_err();
    assert!(err_arr.contains("JSON object"), "got: {err_arr}");

    let err_key = assert_no_secret_plaintext(r#"{"password":"secret"}"#).unwrap_err();
    assert!(err_key.contains("not allowed"), "got: {err_key}");
}

#[test]
fn w3c4_webdav_endpoint_public_ips_and_guard_edges() {
    assert!(validate_webdav_endpoint_url("https://1.1.1.1/dav").is_ok());
    assert!(validate_webdav_endpoint_url("https://[2606:4700:4700::1111]/dav").is_ok());
    assert!(validate_webdav_endpoint_url("https://dav.example.com/root").is_ok());
    assert!(validate_webdav_endpoint_url("https://dav.example.com/root?tok=secret#frag").is_ok());

    for bad in [
        "https://dav.example.com/a b",
        "https://user:pass@dav.example.com/dav",
        "http://dav.example.com/dav",
        "https:///dav",
        "https://localhost/dav",
        "https://sub.local./dav",
        "https://svc.internal/dav",
    ] {
        assert!(validate_webdav_endpoint_url(bad).is_err(), "url={bad}");
    }

    assert!(assert_no_secret_plaintext(
        r#"{"endpoint":"https://dav.example.com","root":"b","credential_ref":"nb:webdav:a","enabled":true}"#
    )
    .is_ok());
    assert!(validate_relative_posix_prefix("", "root").is_ok());
    assert!(validate_relative_posix_prefix("/abs", "root").is_err());
    assert!(validate_relative_posix_prefix("a\\b", "root").is_err());
    assert!(validate_relative_posix_prefix("a:b", "root").is_err());
    assert!(validate_relative_posix_prefix("a/../b", "root").is_err());

    let err_cred = validate_config(&SyncConfig {
        endpoint: "https://dav.example.com/dav".to_string(),
        root: "backup".to_string(),
        credential_ref: "nb:webdav:my_token_ref".to_string(),
        enabled: true,
    })
    .unwrap_err();
    assert!(err_cred.contains("not key material"), "got: {err_cred}");

    for bad_key in [
        "",
        "/abs",
        "a\\b",
        "a/../b",
        "a//b",
        "QM/ch1.md",
        "x/canon/a",
        ".novel/state",
        "status.json",
    ] {
        assert!(assert_remote_key_allowed(bad_key).is_err(), "key={bad_key}");
    }
    assert!(assert_remote_key_allowed("book/rev-1/manifest.json").is_ok());
}
