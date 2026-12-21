// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;

struct VisitNoneDeser;
impl<'de> de::Deserializer<'de> for VisitNoneDeser {
    type Error = de::value::Error;
    fn deserialize_any<V: Visitor<'de>>(self, visitor: V) -> Result<V::Value, Self::Error> {
        visitor.visit_none()
    }
    serde::forward_to_deserialize_any! {
        bool i8 i16 i32 i64 i128 u8 u16 u32 u64 u128 f32 f64 char str string
        bytes byte_buf option unit unit_struct newtype_struct seq tuple
        tuple_struct map struct enum identifier ignored_any
    }
}

struct VisitStringDeser(String);
impl<'de> de::Deserializer<'de> for VisitStringDeser {
    type Error = de::value::Error;
    fn deserialize_any<V: Visitor<'de>>(self, visitor: V) -> Result<V::Value, Self::Error> {
        visitor.visit_string(self.0)
    }
    serde::forward_to_deserialize_any! {
        bool i8 i16 i32 i64 i128 u8 u16 u32 u64 u128 f32 f64 char str string
        bytes byte_buf option unit unit_struct newtype_struct seq tuple
        tuple_struct map struct enum identifier ignored_any
    }
}

#[test]
fn w3c2_maybe_string_and_minimal_init_params_visitors() {
    let maybe_cases: &[(&str, Option<&str>)] = &[
        (r#""hello""#, Some("hello")),
        (r#"true"#, None),
        (r#"-5"#, None),
        (r#"9"#, None),
        (r#"3.5"#, None),
        (r#"null"#, None),
        (r#"[1, 2]"#, None),
        (r#"{"a": 1}"#, None),
    ];
    for (raw, expected) in maybe_cases {
        let parsed: MaybeString = serde_json::from_str(raw).expect(raw);
        assert_eq!(parsed.0.as_deref(), *expected, "raw={raw}");
    }
    assert_eq!(MaybeString::deserialize(VisitNoneDeser).unwrap().0, None);
    assert_eq!(
        MaybeString::deserialize(VisitStringDeser("owned".to_string()))
            .unwrap()
            .0
            .as_deref(),
        Some("owned")
    );
    assert_eq!(
        MaybeString::deserialize(serde::de::value::I64Deserializer::<de::value::Error>::new(
            -3
        ))
        .unwrap()
        .0,
        None
    );

    let init_cases: &[(&str, Option<&str>)] = &[
        (
            r#"{"protocolVersion":"2025-06-18","other":123}"#,
            Some("2025-06-18"),
        ),
        (r#"{"protocolVersion":42}"#, None),
        (r#"true"#, None),
        (r#"-1"#, None),
        (r#"7"#, None),
        (r#"2.5"#, None),
        (r#""text""#, None),
        (r#"null"#, None),
        (r#"[1, "x"]"#, None),
    ];
    for (raw, expected) in init_cases {
        let parsed: MinimalInitParams = serde_json::from_str(raw).expect(raw);
        assert_eq!(parsed.protocol_version.as_deref(), *expected, "raw={raw}");
    }
    assert!(MinimalInitParams::deserialize(VisitNoneDeser)
        .unwrap()
        .protocol_version
        .is_none());
    assert!(MinimalInitParams::deserialize(
        serde::de::value::I64Deserializer::<de::value::Error>::new(-9)
    )
    .unwrap()
    .protocol_version
    .is_none());
}

#[test]
fn w3c2_minimal_rpc_request_meta_and_header_session_id() {
    let init = parse_minimal_rpc_request(
        r#"{"method":"initialize","id":1,"params":{"protocolVersion":"2025-03-26"},"extra":0}"#,
    );
    assert!(init.is_initialize);
    assert_eq!(init.id, Some(serde_json::json!(1)));
    assert_eq!(init.request_protocol_version("fallback"), "2025-03-26");

    let null_id = parse_minimal_rpc_request(
        r#"{"method":"initialize","id":null,"params":{"protocolVersion":"   "}}"#,
    );
    assert!(null_id.is_initialize);
    assert!(null_id.id.is_none());
    assert_eq!(null_id.request_protocol_version("fallback"), "fallback");

    let non_init = parse_minimal_rpc_request(
        r#"{"method":"tools/list","id":"abc","params":{"protocolVersion":"2025-03-26"}}"#,
    );
    assert!(!non_init.is_initialize);
    assert_eq!(non_init.request_protocol_version("fallback"), "fallback");

    let mut headers = reqwest::header::HeaderMap::new();
    assert_eq!(extract_header_session_id(&headers), None);

    headers.insert(
        "mcp-session-id",
        reqwest::header::HeaderValue::from_static("   "),
    );
    assert_eq!(extract_header_session_id(&headers), None);

    headers.insert(
        "mcp-session-id",
        reqwest::header::HeaderValue::from_static("bad value with space"),
    );
    assert_eq!(extract_header_session_id(&headers), None);

    let too_long = "a".repeat(513);
    headers.insert(
        "mcp-session-id",
        reqwest::header::HeaderValue::from_str(&too_long).unwrap(),
    );
    assert_eq!(extract_header_session_id(&headers), None);

    headers.insert(
        "mcp-session-id",
        reqwest::header::HeaderValue::from_static("sid_valid-123"),
    );
    assert_eq!(
        extract_header_session_id(&headers).as_deref(),
        Some("sid_valid-123")
    );
}

#[tokio::test]
async fn w3c2_build_pinned_client_rejects_disallowed_loopback_and_bad_url() {
    let err_url = build_pinned_client_with_timeout("not-a-url", false, false, Some(1000)).await;
    assert!(matches!(err_url, Err(McpError::Transport(_))));

    let err_loop =
        build_pinned_client_with_timeout("http://127.0.0.1:8080/mcp", false, true, Some(1000))
            .await;
    assert!(err_loop.is_err());
}

#[tokio::test]
async fn w3c4_remote_credential_cache_eviction_and_vault_token_guards() {
    let _serial = crate::credential_vault::vault_test_serial_async().await;
    clear_remote_credential_cache();

    // Empty server_id early returns are no-ops.
    update_cached_remote_credential_at_for_test(
        "   ",
        Some(ZeroizingString::new("ignored".to_string())),
        Instant::now(),
    );
    evict_cached_remote_credential("   ");
    assert_eq!(remote_credential_cache_len_for_test(), 0);

    // Insert beyond REMOTE_CREDENTIAL_CACHE_MAX_ENTRIES to trigger oldest-entry eviction.
    let t0 = Instant::now();
    for idx in 0..(REMOTE_CREDENTIAL_CACHE_MAX_ENTRIES + 2) {
        update_cached_remote_credential_at_for_test(
            &format!("w3c4-srv-{idx}"),
            Some(ZeroizingString::new(format!("tok-{idx}"))),
            t0 + Duration::from_millis(idx as u64),
        );
    }
    assert!(remote_credential_cache_len_for_test() <= REMOTE_CREDENTIAL_CACHE_MAX_ENTRIES);
    assert!(
        get_cached_remote_credential_at_for_test("w3c4-srv-0", t0 + Duration::from_secs(1))
            .is_none()
    );
    assert!(get_cached_remote_credential_at_for_test(
        &format!("w3c4-srv-{}", REMOTE_CREDENTIAL_CACHE_MAX_ENTRIES + 1),
        t0 + Duration::from_secs(1)
    )
    .is_some());

    // Cached token hits both read_vault_token and read_vault_token_no_populate (via run_guarded_blocking path).
    let srv = format!("w3c4-hit-{}", uuid::Uuid::new_v4().simple());
    update_cached_remote_credential(&srv, Some(ZeroizingString::new("cached-tok".to_string())));
    let got_pop = read_vault_token_for_test(&srv)
        .await
        .expect("cache hit pop");
    assert_eq!(
        got_pop.as_ref().map(ZeroizingString::as_str),
        Some("cached-tok")
    );
    let got_no_pop = read_vault_token_no_populate_for_test(&srv)
        .await
        .expect("cache hit no pop");
    assert_eq!(
        got_no_pop.as_ref().map(ZeroizingString::as_str),
        Some("cached-tok")
    );

    clear_remote_credential_cache();
}
