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
