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

    // L579: non-UTF8 mcp-session-id header value returns None.
    headers.insert(
        "mcp-session-id",
        reqwest::header::HeaderValue::from_bytes(&[0xff, 0xfe]).unwrap(),
    );
    assert_eq!(extract_header_session_id(&headers), None);
}

#[test]
fn w3c5_serde_visitor_error_propagation_branches() {
    struct ErrMapAccess(u8);
    impl<'de> de::MapAccess<'de> for ErrMapAccess {
        type Error = de::value::Error;
        fn next_key_seed<K>(&mut self, seed: K) -> Result<Option<K::Value>, Self::Error>
        where
            K: de::DeserializeSeed<'de>,
        {
            match self.0 {
                0 => Err(<de::value::Error as de::Error>::custom("key err")),
                1 => {
                    self.0 = 9;
                    seed.deserialize(de::value::StrDeserializer::new("protocolVersion"))
                        .map(Some)
                }
                2 => {
                    self.0 = 9;
                    seed.deserialize(de::value::StrDeserializer::new("method"))
                        .map(Some)
                }
                3 => {
                    self.0 = 9;
                    seed.deserialize(de::value::StrDeserializer::new("id"))
                        .map(Some)
                }
                4 => {
                    self.0 = 9;
                    seed.deserialize(de::value::StrDeserializer::new("params"))
                        .map(Some)
                }
                5 => {
                    self.0 = 9;
                    seed.deserialize(de::value::StrDeserializer::new("unknown"))
                        .map(Some)
                }
                _ => Ok(None),
            }
        }
        fn next_value_seed<V>(&mut self, _seed: V) -> Result<V::Value, Self::Error>
        where
            V: de::DeserializeSeed<'de>,
        {
            Err(<de::value::Error as de::Error>::custom("value err"))
        }
    }

    struct ErrMapDeser(u8);
    impl<'de> de::Deserializer<'de> for ErrMapDeser {
        type Error = de::value::Error;
        fn deserialize_any<V: Visitor<'de>>(self, visitor: V) -> Result<V::Value, Self::Error> {
            visitor.visit_map(ErrMapAccess(self.0))
        }
        serde::forward_to_deserialize_any! {
            bool i8 i16 i32 i64 i128 u8 u16 u32 u64 u128 f32 f64 char str string
            bytes byte_buf option unit unit_struct newtype_struct seq tuple
            tuple_struct map struct enum identifier ignored_any
        }
    }

    // L625: MaybeString map entry error
    assert!(MaybeString::deserialize(ErrMapDeser(0)).is_err());
    // L673/L676/L679: MinimalInitParams key/value/unknown errors
    assert!(MinimalInitParams::deserialize(ErrMapDeser(0)).is_err());
    assert!(MinimalInitParams::deserialize(ErrMapDeser(1)).is_err());
    assert!(MinimalInitParams::deserialize(ErrMapDeser(5)).is_err());
    // L762/L765/L770/L777/L780: MinimalRpcRequestMeta key/method/id/params/unknown errors
    assert!(MinimalRpcRequestMeta::deserialize(ErrMapDeser(0)).is_err());
    assert!(MinimalRpcRequestMeta::deserialize(ErrMapDeser(2)).is_err());
    assert!(MinimalRpcRequestMeta::deserialize(ErrMapDeser(3)).is_err());
    assert!(MinimalRpcRequestMeta::deserialize(ErrMapDeser(4)).is_err());
    assert!(MinimalRpcRequestMeta::deserialize(ErrMapDeser(5)).is_err());
}

async fn read_http_request_full(s: &mut tokio::net::TcpStream) {
    use tokio::io::AsyncReadExt;

    let mut buf = Vec::with_capacity(1024);
    let mut chunk = [0u8; 1024];
    let mut expected_total: Option<usize> = None;

    while buf.len() < 16 * 1024 {
        let Ok(Ok(n)) =
            tokio::time::timeout(std::time::Duration::from_secs(2), s.read(&mut chunk)).await
        else {
            break;
        };
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&chunk[..n]);
        if expected_total.is_none() {
            if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                let header_end = pos + 4;
                let headers = String::from_utf8_lossy(&buf[..pos]);
                let content_len = headers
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
                expected_total = Some((header_end + content_len).min(16 * 1024));
            }
        }
        if let Some(total) = expected_total {
            if buf.len() >= total {
                break;
            }
        }
    }
}

#[tokio::test]
async fn w3c5_legacy_sse_retry_and_invalid_message_endpoint_errors() {
    use tokio::io::AsyncWriteExt;

    let _vault_lock = crate::credential_vault::vault_test_serial_async().await;
    clear_remote_credential_cache();

    // L1035: invalid message_endpoint rejected before network call
    let bad_ep_plan = RemoteRequestPlan {
        server_id: "w3c5-bad-ep".into(),
        transport: "sse".into(),
        endpoint: "http://127.0.0.1:9/sse".into(),
        message_endpoint: Some("http://169.254.169.254/latest".into()),
        allow_loopback: true,
        allow_plaintext_http: true,
        timeout_ms: 1_000,
        max_response_bytes: 1024,
        body: "{}".into(),
        ..Default::default()
    };
    match send_plan_outcome(&bad_ep_plan, true, true).await {
        Err(McpError::Transport(m)) if m.contains("blocked") => {}
        Err(other) => panic!("expected blocked Transport error for bad_ep_plan, got: {other:?}"),
        Ok(_) => panic!("expected blocked Transport error for bad_ep_plan, got Ok(_)"),
    }

    // Mock server for:
    // 1) discover_and_retry_legacy_sse failure: POST 405 -> GET 503 (L944-945, L1090)
    // 2) ensure_legacy_sse_before_post failure: GET 503 when message_endpoint is Some and no stream active (L912-913, L1051)
    // 3) discover_and_retry_legacy_sse retry POST 500: POST 405 -> GET endpoint -> retry POST 500 (L963)
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let (stop_tx, mut stop_rx) = tokio::sync::oneshot::channel::<()>();
    let srv = tokio::spawn(async move {
        let ep_body = b"event: endpoint\ndata: /post-msg\n\n";
        let ep_resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            ep_body.len()
        )
        .into_bytes();
        let mut resp_ep = ep_resp;
        resp_ep.extend_from_slice(ep_body);

        let resps: Vec<Vec<u8>> = vec![
            b"HTTP/1.1 405 Method Not Allowed\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                .to_vec(),
            b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                .to_vec(),
            b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                .to_vec(),
            b"HTTP/1.1 405 Method Not Allowed\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                .to_vec(),
            resp_ep,
            b"HTTP/1.1 500 Internal Server Error\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                .to_vec(),
        ];
        for r in resps {
            let mut s = tokio::select! {
                _ = &mut stop_rx => break,
                res = listener.accept() => match res {
                    Ok((sock, _)) => sock,
                    Err(_) => break,
                },
            };
            read_http_request_full(&mut s).await;
            let _ = s.write_all(&r).await;
            let _ = s.shutdown().await;
        }
    });

    let p_discover_fail = RemoteRequestPlan {
        server_id: "w3c5-disc-fail".into(),
        project_key: Some("w3c5-proj".into()),
        transport: "sse".into(),
        endpoint: format!("http://127.0.0.1:{port}/sse"),
        allow_loopback: true,
        allow_plaintext_http: true,
        timeout_ms: 3_000,
        max_response_bytes: 4096,
        body: r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#.into(),
        ..Default::default()
    };
    update_cached_remote_credential("w3c5-disc-fail", None);
    match send_plan_outcome(&p_discover_fail, true, true).await {
        Err(McpError::Transport(m)) if m.contains("503") => {}
        Err(other) => panic!("expected 503 Transport error for w3c5-disc-fail, got: {other:?}"),
        Ok(_) => panic!("expected 503 Transport error for w3c5-disc-fail, got Ok(_)"),
    }

    let mut p_reconnect_fail = p_discover_fail.clone();
    p_reconnect_fail.server_id = "w3c5-recon-fail".into();
    p_reconnect_fail.message_endpoint = Some(format!("http://127.0.0.1:{port}/post-msg"));
    update_cached_remote_credential("w3c5-recon-fail", None);
    match send_plan_outcome(&p_reconnect_fail, true, true).await {
        Err(McpError::Transport(m)) if m.contains("503") => {}
        Err(other) => panic!("expected 503 Transport error for w3c5-recon-fail, got: {other:?}"),
        Ok(_) => panic!("expected 503 Transport error for w3c5-recon-fail, got Ok(_)"),
    }

    let mut p_retry_500 = p_discover_fail.clone();
    p_retry_500.server_id = "w3c5-retry-500".into();
    update_cached_remote_credential("w3c5-retry-500", None);
    match send_plan_outcome(&p_retry_500, true, true).await {
        Err(McpError::Transport(m)) if m.contains("500") => {}
        Err(other) => panic!("expected 500 Transport error for w3c5-retry-500, got: {other:?}"),
        Ok(_) => panic!("expected 500 Transport error for w3c5-retry-500, got Ok(_)"),
    }

    crate::mcp_remote_sse::close_legacy_sse_stream(&crate::mcp_remote_sse::legacy_stream_key(
        &p_retry_500,
    ));
    let _ = stop_tx.send(());
    tokio::time::timeout(std::time::Duration::from_secs(5), srv)
        .await
        .expect("mock sse server timed out")
        .unwrap();
    clear_remote_credential_cache();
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

#[tokio::test]
async fn w3c6_remote_http_dns_and_sse_accepted_error_branches() {
    use tokio::io::AsyncWriteExt;

    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    let _vault_lock = crate::credential_vault::vault_test_serial_async().await;
    clear_remote_credential_cache();

    // L1062 & L468: DNS lookup failure for RFC 6761 .invalid host.
    let dns_plan = RemoteRequestPlan {
        server_id: "w3c6-dns-fail".into(),
        transport: "http".into(),
        endpoint: "https://w3c6-nonexistent-host.invalid/mcp".into(),
        timeout_ms: 2_000,
        max_response_bytes: 1024,
        body: "{}".into(),
        ..Default::default()
    };
    update_cached_remote_credential("w3c6-dns-fail", None);
    if let Ok(res) = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        send_plan_outcome(&dns_plan, false, false),
    )
    .await
    {
        match res {
            Err(McpError::Transport(_)) => {}
            Err(other) => panic!("expected Transport error for w3c6-dns-fail, got: {other:?}"),
            Ok(_) => panic!("expected Transport error for w3c6-dns-fail, got Ok(_)"),
        }
    }

    // Mock server covering:
    // 1) L982: 202 Accepted chunked body exceeding max_response_bytes=16
    // 2) L963: POST 405 -> GET /sse endpoint -> retry POST socket dropped with 0 bytes
    // 3) L997: POST 405 -> GET /sse endpoint (kept open) -> retry POST 202 empty -> wait_legacy_sse_response timeout
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let (stop_tx, mut stop_rx) = tokio::sync::oneshot::channel::<()>();
    let (sse_close_tx, sse_close_rx) = tokio::sync::oneshot::channel::<()>();
    let srv = tokio::spawn(async move {
        let mut sse_holder = None;
        let mut sse_close_rx = Some(sse_close_rx);
        for step in 0..7usize {
            let mut s = tokio::select! {
                _ = &mut stop_rx => break,
                res = listener.accept() => match res {
                    Ok((sock, _)) => sock,
                    Err(_) => break,
                },
            };
            read_http_request_full(&mut s).await;
            match step {
                0 => {
                    let _ = s
                        .write_all(
                            b"HTTP/1.1 202 Accepted\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n20\r\n01234567890123456789012345678901\r\n0\r\n\r\n",
                        )
                        .await;
                    let _ = s.shutdown().await;
                }
                1 | 4 => {
                    let _ = s
                        .write_all(
                            b"HTTP/1.1 405 Method Not Allowed\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                        )
                        .await;
                    let _ = s.shutdown().await;
                }
                2 => {
                    let body = b"event: endpoint\ndata: /post-drop\n\n";
                    let head = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len()
                    );
                    let _ = s.write_all(head.as_bytes()).await;
                    let _ = s.write_all(body).await;
                    let _ = s.shutdown().await;
                }
                3 => {
                    // Drop retry POST socket immediately without writing a response -> transport Err.
                    drop(s);
                }
                5 => {
                    let body = b"event: endpoint\ndata: /post-202\n\n";
                    let head = b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n";
                    let _ = s.write_all(head).await;
                    let _ = s.write_all(body).await;
                    let _ = s.flush().await;
                    if let Some(rx) = sse_close_rx.take() {
                        sse_holder = Some(tokio::spawn(async move {
                            let _ =
                                tokio::time::timeout(std::time::Duration::from_secs(4), rx).await;
                            let _ = s.shutdown().await;
                        }));
                    }
                }
                _ => {
                    let _ = s
                        .write_all(
                            b"HTTP/1.1 202 Accepted\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                        )
                        .await;
                    let _ = s.shutdown().await;
                }
            }
        }
        if let Some(h) = sse_holder {
            let _ = h.await;
        }
    });

    // Case 1 (L982)
    let p_202_oversize = RemoteRequestPlan {
        server_id: "w3c6-202-big".into(),
        project_key: Some("w3c6-proj".into()),
        transport: "http".into(),
        endpoint: format!("http://127.0.0.1:{port}/mcp"),
        allow_loopback: true,
        allow_plaintext_http: true,
        timeout_ms: 3_000,
        max_response_bytes: 16,
        body: r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#.into(),
        ..Default::default()
    };
    update_cached_remote_credential("w3c6-202-big", None);
    match send_plan_outcome(&p_202_oversize, true, true).await {
        Err(McpError::Transport(m)) if m.contains("16") => {}
        Err(other) => panic!("expected oversize Transport error for w3c6-202-big, got: {other:?}"),
        Ok(_) => panic!("expected oversize Transport error for w3c6-202-big, got Ok(_)"),
    }

    // Case 2 (L963)
    let p_retry_drop = RemoteRequestPlan {
        server_id: "w3c6-retry-drop".into(),
        project_key: Some("w3c6-proj".into()),
        transport: "sse".into(),
        endpoint: format!("http://127.0.0.1:{port}/sse"),
        allow_loopback: true,
        allow_plaintext_http: true,
        timeout_ms: 3_000,
        max_response_bytes: 4096,
        body: r#"{"jsonrpc":"2.0","id":2,"method":"ping"}"#.into(),
        ..Default::default()
    };
    update_cached_remote_credential("w3c6-retry-drop", None);
    match send_plan_outcome(&p_retry_drop, true, true).await {
        Err(McpError::Transport(_)) => {}
        Err(other) => panic!("expected Transport error for w3c6-retry-drop, got: {other:?}"),
        Ok(_) => panic!("expected Transport error for w3c6-retry-drop, got Ok(_)"),
    }
    crate::mcp_remote_sse::close_legacy_sse_stream(&crate::mcp_remote_sse::legacy_stream_key(
        &p_retry_drop,
    ));

    // Case 3 (L997)
    let p_wait_timeout = RemoteRequestPlan {
        server_id: "w3c6-wait-to".into(),
        project_key: Some("w3c6-proj".into()),
        transport: "sse".into(),
        endpoint: format!("http://127.0.0.1:{port}/sse"),
        allow_loopback: true,
        allow_plaintext_http: true,
        timeout_ms: 150,
        max_response_bytes: 4096,
        body: r#"{"jsonrpc":"2.0","id":42,"method":"ping"}"#.into(),
        ..Default::default()
    };
    update_cached_remote_credential("w3c6-wait-to", None);
    match send_plan_outcome(&p_wait_timeout, true, true).await {
        Err(McpError::Transport(m)) if m.contains("timed out") => {}
        Err(other) => panic!("expected timeout Transport error for w3c6-wait-to, got: {other:?}"),
        Ok(_) => panic!("expected timeout Transport error for w3c6-wait-to, got Ok(_)"),
    }
    crate::mcp_remote_sse::close_legacy_sse_stream(&crate::mcp_remote_sse::legacy_stream_key(
        &p_wait_timeout,
    ));

    let _ = sse_close_tx.send(());
    let _ = stop_tx.send(());
    tokio::time::timeout(std::time::Duration::from_secs(5), srv)
        .await
        .expect("mock w3c6 sse server timed out")
        .unwrap();
    clear_remote_credential_cache();
}

#[tokio::test]
async fn w3c7_cache_capacity_update_dns_delete_and_legacy_sse_reconnect() {
    use tokio::io::AsyncWriteExt;

    let _vault_lock = crate::credential_vault::vault_test_serial_async().await;
    clear_remote_credential_cache();

    // Fill credential cache to capacity and update an existing key (skips eviction branch).
    let t0 = Instant::now();
    for idx in 0..REMOTE_CREDENTIAL_CACHE_MAX_ENTRIES {
        update_cached_remote_credential_at_for_test(
            &format!("w3c7-cred-{idx}"),
            Some(ZeroizingString::new(format!("t-{idx}"))),
            t0 + Duration::from_millis(idx as u64),
        );
    }
    update_cached_remote_credential_at_for_test(
        "w3c7-cred-0",
        Some(ZeroizingString::new("t-0-updated".to_string())),
        t0 + Duration::from_secs(1),
    );
    assert_eq!(
        remote_credential_cache_len_for_test(),
        REMOTE_CREDENTIAL_CACHE_MAX_ENTRIES
    );
    // Insert one more distinct key to exercise eviction (L116).
    update_cached_remote_credential_at_for_test(
        "w3c7-cred-overflow",
        Some(ZeroizingString::new("t-over".to_string())),
        t0 + Duration::from_secs(2),
    );
    assert!(remote_credential_cache_len_for_test() <= REMOTE_CREDENTIAL_CACHE_MAX_ENTRIES);
    clear_remote_credential_cache();

    // Fill pinned client cache to capacity, update existing key, then overflow (L211).
    let dummy_client = reqwest::Client::builder().no_proxy().build().unwrap();
    let make_key = |port: u16| PinnedClientCacheKey {
        host: "w3c7.example".to_string(),
        raw_host: "w3c7.example".to_string(),
        port,
        allow_loopback: false,
        allow_plaintext_http: false,
        proxy_signature: PINNED_CLIENT_PROXY_SIGNATURE,
        timeout_ms: Some(1_000),
    };
    for idx in 0..PINNED_CLIENT_CACHE_MAX_ENTRIES {
        store_cached_pinned_client(make_key(30_000 + idx as u16), dummy_client.clone());
    }
    store_cached_pinned_client(make_key(30_000), dummy_client.clone());
    store_cached_pinned_client(make_key(40_000), dummy_client);
    assert!(lock_recover(pinned_client_cache()).len() <= PINNED_CLIENT_CACHE_MAX_ENTRIES);
    clear_pinned_client_cache_for_test();

    // L468: overlong RFC 1035 DNS label (>63 bytes) fails lookup_host cleanly.
    let bad_dns_ep = format!("https://{}.invalid/mcp", "a".repeat(70));
    if let Ok(res) = tokio::time::timeout(
        Duration::from_secs(5),
        build_pinned_client_with_timeout(&bad_dns_ep, false, false, Some(2_000)),
    )
    .await
    {
        assert!(matches!(res, Err(McpError::Transport(_))));
    }

    // L845-848: send_session_delete with cached bearer token against a closed port evicts client.
    let closed_port = {
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        l.local_addr().unwrap().port()
    };
    let del_srv = format!("w3c7-del-{}", uuid::Uuid::new_v4().simple());
    update_cached_remote_credential(
        &del_srv,
        Some(ZeroizingString::new("tok-del-w3c7".to_string())),
    );
    let del_session = RemoteSession {
        server_id: del_srv.clone(),
        transport: "http".to_string(),
        endpoint: format!("http://127.0.0.1:{closed_port}/mcp"),
        credential_present: true,
        opt_in: true,
        allow_loopback: true,
        allow_plaintext_http: true,
        session_id: Some("sid-w3c7".to_string()),
        protocol_version: Some("2025-06-18".to_string()),
        message_endpoint: None,
    };
    send_session_delete(&del_session, "sid-w3c7").await;
    evict_cached_remote_credential(&del_srv);

    // L929: discover_and_retry_legacy_sse rejects disallowed loopback endpoint before GET.
    let bad_disc_plan = RemoteRequestPlan {
        server_id: "w3c7-disc-bad".into(),
        project_key: Some("w3c7-proj".into()),
        transport: "sse".into(),
        endpoint: "http://127.0.0.1:9/sse".into(),
        timeout_ms: 1_000,
        max_response_bytes: 1024,
        body: "{}".into(),
        ..Default::default()
    };
    assert!(discover_and_retry_legacy_sse(
        "w3c7-proj\0w3c7-disc-bad",
        &bad_disc_plan,
        None,
        "2024-11-05",
        false,
        false,
    )
    .await
    .is_err());

    // L897, L912-913, L1051: ensure_legacy_sse_before_post fails both on 503 reconnect and on client build error.
    let listener_503 = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port_503 = listener_503.local_addr().unwrap().port();
    let srv_503 = tokio::spawn(async move {
        for step in 0..2usize {
            let Ok((mut s, _)) = listener_503.accept().await else {
                break;
            };
            read_http_request_full(&mut s).await;
            if step == 0 {
                let _ = s
                    .write_all(
                        b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\nevent: endpoint\ndata: /msg\n\n",
                    )
                    .await;
                let _ = s.flush().await;
                tokio::time::sleep(Duration::from_millis(75)).await;
                let _ = s.shutdown().await;
            } else {
                let _ = s
                    .write_all(
                        b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                    )
                    .await;
                let _ = s.shutdown().await;
            }
        }
    });

    let listener_build = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port_build = listener_build.local_addr().unwrap().port();
    let srv_build = tokio::spawn(async move {
        if let Ok((mut s, _)) = listener_build.accept().await {
            read_http_request_full(&mut s).await;
            let _ = s
                .write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\nevent: endpoint\ndata: /msg\n\n",
                )
                .await;
            let _ = s.flush().await;
            tokio::time::sleep(Duration::from_millis(75)).await;
            let _ = s.shutdown().await;
        }
    });

    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let sse_url_503 = format!("http://127.0.0.1:{port_503}/sse");
    let p_recon_503 = RemoteRequestPlan {
        server_id: "w3c7-recon-503".into(),
        project_key: Some("w3c7-proj".into()),
        transport: "sse".into(),
        endpoint: sse_url_503.clone(),
        message_endpoint: Some(format!("http://127.0.0.1:{port_503}/msg")),
        allow_loopback: true,
        allow_plaintext_http: true,
        timeout_ms: 2_000,
        max_response_bytes: 4096,
        body: r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#.into(),
        ..Default::default()
    };
    let key_503 = crate::mcp_remote_sse::legacy_stream_key(&p_recon_503);
    crate::mcp_remote_sse::open_legacy_sse_session(
        &key_503,
        &client,
        &sse_url_503,
        None,
        None,
        true,
        true,
        4096,
    )
    .await
    .expect("open initial sse for 503 reconnect");
    for _ in 0..100 {
        if crate::mcp_remote_sse::should_reconnect_legacy_sse_stream(&key_503) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(crate::mcp_remote_sse::should_reconnect_legacy_sse_stream(
        &key_503
    ));
    update_cached_remote_credential("w3c7-recon-503", None);
    let err_503 = match send_plan_outcome(&p_recon_503, true, true).await {
        Ok(_) => panic!("503 reconnect must fail"),
        Err(err) => err,
    };
    assert!(
        matches!(err_503, McpError::Transport(ref m) if m.contains("503")),
        "expected 503 Transport error, got: {err_503:?}"
    );
    crate::mcp_remote_sse::close_legacy_sse_stream(&key_503);

    let sse_url_build = format!("http://127.0.0.1:{port_build}/sse");
    let p_recon_build_err = RemoteRequestPlan {
        server_id: "w3c7-recon-build".into(),
        project_key: Some("w3c7-proj".into()),
        transport: "sse".into(),
        endpoint: sse_url_build.clone(),
        message_endpoint: Some(format!("http://127.0.0.1:{port_build}/msg")),
        allow_loopback: true,
        allow_plaintext_http: true,
        timeout_ms: 2_000,
        max_response_bytes: 4096,
        body: r#"{"jsonrpc":"2.0","id":2,"method":"ping"}"#.into(),
        ..Default::default()
    };
    let key_build = crate::mcp_remote_sse::legacy_stream_key(&p_recon_build_err);
    crate::mcp_remote_sse::open_legacy_sse_session(
        &key_build,
        &client,
        &sse_url_build,
        None,
        None,
        true,
        true,
        4096,
    )
    .await
    .expect("open initial sse for build_err reconnect");
    for _ in 0..100 {
        if crate::mcp_remote_sse::should_reconnect_legacy_sse_stream(&key_build) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(crate::mcp_remote_sse::should_reconnect_legacy_sse_stream(
        &key_build
    ));
    assert!(ensure_legacy_sse_before_post(
        &key_build,
        &p_recon_build_err,
        None,
        "2024-11-05",
        false,
        false,
    )
    .await
    .is_err());
    crate::mcp_remote_sse::close_legacy_sse_stream(&key_build);

    tokio::time::timeout(Duration::from_secs(5), srv_503)
        .await
        .expect("w3c7 reconnect 503 mock server timed out")
        .unwrap();
    tokio::time::timeout(Duration::from_secs(5), srv_build)
        .await
        .expect("w3c7 reconnect build mock server timed out")
        .unwrap();
    clear_remote_credential_cache();
}

#[tokio::test]
async fn w3c10_resolve_and_pin_addrs_with_handles_empty_blocked_and_dedup() {
    // 1) empty DNS results (L470-475)
    let empty_err = resolve_and_pin_addrs_with(
        "empty.example",
        443,
        "https://empty.example/mcp",
        false,
        |_, _| async { Ok(Vec::new()) },
    )
    .await
    .expect_err("empty DNS must fail");
    match empty_err {
        McpError::Transport(msg) => assert!(msg.contains("empty addresses"), "{msg}"),
        other => panic!("unexpected error variant: {other:?}"),
    }

    // 2) allow_loopback = false blocks 127.0.0.1 (L476-485)
    let loop_err = resolve_and_pin_addrs_with(
        "loop.example",
        443,
        "https://loop.example/mcp",
        false,
        |_, _| async { Ok(vec!["127.0.0.1:443".parse().unwrap()]) },
    )
    .await
    .expect_err("loopback must be blocked when allow_loopback=false");
    match loop_err {
        McpError::Transport(msg) => assert!(msg.contains("blocked IP"), "{msg}"),
        other => panic!("unexpected error variant: {other:?}"),
    }

    // 3) allow_loopback = true still blocks metadata IP 169.254.169.254 (L476-485)
    let meta_err = resolve_and_pin_addrs_with(
        "meta.example",
        443,
        "https://meta.example/mcp",
        true,
        |_, _| async { Ok(vec!["169.254.169.254:443".parse().unwrap()]) },
    )
    .await
    .expect_err("link-local metadata IP must stay blocked");
    match meta_err {
        McpError::Transport(msg) => assert!(msg.contains("blocked IP"), "{msg}"),
        other => panic!("unexpected error variant: {other:?}"),
    }

    // 4) port == 0 replacement + sort + dedup (L490-491)
    let pinned = resolve_and_pin_addrs_with(
        "ok.example",
        8443,
        "https://ok.example:8443/mcp",
        true,
        |_, _| async {
            Ok(vec![
                "93.184.216.34:0".parse().unwrap(),
                "127.0.0.1:8443".parse().unwrap(),
                "93.184.216.34:8443".parse().unwrap(),
                "1.1.1.1:0".parse().unwrap(),
            ])
        },
    )
    .await
    .expect("valid addrs should succeed");
    assert_eq!(
        pinned,
        vec![
            "1.1.1.1:8443".parse().unwrap(),
            "93.184.216.34:8443".parse().unwrap(),
            "127.0.0.1:8443".parse().unwrap(),
        ]
    );
}

pub(crate) fn exercise_pinned_client_cache_for_test() {
    let mut guard = lock_recover(pinned_client_cache());
    guard.clear();
    drop(guard);
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let make_key = |port: u16| PinnedClientCacheKey {
        host: "example.com".to_string(),
        raw_host: "example.com".to_string(),
        port,
        allow_loopback: false,
        allow_plaintext_http: false,
        proxy_signature: PINNED_CLIENT_PROXY_SIGNATURE,
        timeout_ms: Some(1_000),
    };
    let k0 = make_key(1000);
    assert!(get_cached_pinned_client(&k0).is_none());
    store_cached_pinned_client(k0.clone(), client.clone());
    assert!(get_cached_pinned_client(&k0).is_some());
    {
        let mut guard = lock_recover(pinned_client_cache());
        if let Some(entry) = guard.get_mut(&k0) {
            entry.created_at = Instant::now() - PINNED_CLIENT_CACHE_TTL - Duration::from_secs(1);
        }
    }
    assert!(get_cached_pinned_client(&k0).is_none());
    for idx in 0..=PINNED_CLIENT_CACHE_MAX_ENTRIES {
        store_cached_pinned_client(make_key(2000 + idx as u16), client.clone());
    }
    assert!(lock_recover(pinned_client_cache()).len() <= PINNED_CLIENT_CACHE_MAX_ENTRIES);
    let last_k = make_key(2000 + PINNED_CLIENT_CACHE_MAX_ENTRIES as u16);
    evict_cached_pinned_client(&last_k);
    assert!(get_cached_pinned_client(&last_k).is_none());
    lock_recover(pinned_client_cache()).clear();
}

pub(crate) fn exercise_rpc_serde_visitors_for_test() {
    use serde::de::IntoDeserializer;
    let err1 = serde_json::from_str::<MaybeString>("[1")
        .err()
        .expect("expected parse error for MaybeString");
    let _ = err1.to_string();
    for val in [
        "\"abc\"",
        "true",
        "-1",
        "1",
        "1.5",
        "null",
        "[1,2]",
        "{\"a\":1}",
    ] {
        let _ = serde_json::from_str::<MaybeString>(val).unwrap();
    }
    let _ = MaybeString::deserialize("owned".to_string().into_deserializer()
        as serde::de::value::StringDeserializer<serde::de::value::Error>)
    .unwrap();
    let _ = MaybeString::deserialize(
        serde::de::value::UnitDeserializer::<serde::de::value::Error>::new(),
    )
    .unwrap();
    let _ = MinimalInitParams::deserialize(serde::de::value::UnitDeserializer::<
        serde::de::value::Error,
    >::new())
    .unwrap();
    for val in [
        "{\"protocolVersion\":\"2025-03-26\",\"extra\":1}",
        "{\"protocolVersion\":123}",
        "true",
        "-1",
        "1",
        "1.5",
        "\"str\"",
        "null",
        "[1,2]",
    ] {
        let _ = serde_json::from_str::<MinimalInitParams>(val).unwrap();
    }
    let _ = serde_json::from_str::<MinimalInitParams>("[1")
        .err()
        .expect("expected parse error for MinimalInitParams");
    let _ = serde_json::from_str::<MinimalRpcRequestMeta>("[]")
        .err()
        .expect("expected parse error for MinimalRpcRequestMeta");
    let m = parse_minimal_rpc_request(
        r#"{"method":"initialize","id":null,"params":{"protocolVersion":"2025-03-26"},"unknown":true}"#,
    );
    assert!(m.is_initialize);
    assert!(m.id.is_none());
    assert_eq!(m.request_protocol_version("fallback"), "2025-03-26");
    let m_long = parse_minimal_rpc_request(&format!(
        r#"{{"method":"initialize","params":{{"protocolVersion":"{}"}}}}"#,
        "x".repeat(70)
    ));
    assert_eq!(m_long.request_protocol_version("fallback"), "fallback");
    struct NoneDe;
    impl<'de> serde::Deserializer<'de> for NoneDe {
        type Error = serde::de::value::Error;
        fn deserialize_any<V: Visitor<'de>>(self, v: V) -> Result<V::Value, Self::Error> {
            v.visit_none()
        }
        serde::forward_to_deserialize_any! {
            bool i8 i16 i32 i64 i128 u8 u16 u32 u64 u128 f32 f64 char str string
            bytes byte_buf option unit unit_struct newtype_struct seq tuple
            tuple_struct map struct enum identifier ignored_any
        }
    }
    assert!(MaybeString::deserialize(NoneDe).unwrap().0.is_none());
    assert!(MinimalInitParams::deserialize(NoneDe)
        .unwrap()
        .protocol_version
        .is_none());
    struct BadTypeDe;
    impl<'de> serde::Deserializer<'de> for BadTypeDe {
        type Error = serde::de::value::Error;
        fn deserialize_any<V: Visitor<'de>>(self, v: V) -> Result<V::Value, Self::Error> {
            v.visit_bytes(b"bad")
        }
        serde::forward_to_deserialize_any! {
            bool i8 i16 i32 i64 i128 u8 u16 u32 u64 u128 f32 f64 char str string
            bytes byte_buf option unit unit_struct newtype_struct seq tuple
            tuple_struct map struct enum identifier ignored_any
        }
    }
    assert!(MaybeString::deserialize(BadTypeDe).is_err());
    assert!(InitParamKey::deserialize(BadTypeDe).is_err());
    assert!(MinimalInitParams::deserialize(BadTypeDe).is_err());
    assert!(RpcReqKey::deserialize(BadTypeDe).is_err());
    assert!(MinimalRpcRequestMeta::deserialize(BadTypeDe).is_err());
}

#[test]
fn minimal_rpc_request_parses_metadata_without_full_dom() {
    let big_arg = "a".repeat(64 * 1024);
    let tool_call = format!(
        r#"{{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{{"name":"write","arguments":{{"content":"{big_arg}"}}}}}}"#
    );
    let meta = parse_minimal_rpc_request(&tool_call);
    assert!(!meta.is_initialize);
    assert_eq!(meta.id, Some(serde_json::json!(7)));
    assert_eq!(meta.request_protocol_version("2025-06-18"), "2025-06-18");

    let init_req = r#"{"jsonrpc":"2.0","id":"init-1","method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{}}}"#;
    let init_meta = parse_minimal_rpc_request(init_req);
    assert!(init_meta.is_initialize);
    assert_eq!(init_meta.id, Some(serde_json::json!("init-1")));
    assert_eq!(
        init_meta.request_protocol_version("2025-06-18"),
        "2025-03-26"
    );

    let array_params = r#"{"jsonrpc":"2.0","id":9,"method":"ping","params":[1,2,3]}"#;
    let array_meta = parse_minimal_rpc_request(array_params);
    assert_eq!(array_meta.id, Some(serde_json::json!(9)));
}

#[test]
fn remote_credential_cache_supports_update_evict_clear_and_redacted_debug() {
    let _serial = crate::credential_vault::vault_test_serial();
    let server_id = format!("test-cred-{}", uuid::Uuid::new_v4().simple());
    let z = ZeroizingString::new("super-secret-token".to_string());
    assert!(!format!("{z:?}").contains("super-secret-token"));
    drop(z);

    update_cached_remote_credential(&server_id, Some(ZeroizingString::new("tok-1".to_string())));
    assert_eq!(
        get_cached_remote_credential(&server_id)
            .flatten()
            .map(|v| v.as_str().to_string())
            .as_deref(),
        Some("tok-1")
    );

    update_cached_remote_credential(&server_id, None);
    assert!(matches!(
        get_cached_remote_credential(&server_id),
        Some(None)
    ));

    evict_cached_remote_credential(&server_id);
    assert!(get_cached_remote_credential(&server_id).is_none());

    update_cached_remote_credential(&server_id, Some(ZeroizingString::new("tok-2".to_string())));
    clear_remote_credential_cache();
    assert!(get_cached_remote_credential(&server_id).is_none());

    let t0 = Instant::now();
    let expired_srv = format!("test-cred-exp-{}", uuid::Uuid::new_v4().simple());
    let expired_srv2 = format!("test-cred-exp2-{}", uuid::Uuid::new_v4().simple());
    let fresh_srv = format!("test-cred-fresh-{}", uuid::Uuid::new_v4().simple());
    update_cached_remote_credential_at(
        &expired_srv,
        Some(ZeroizingString::new("tok-exp-1".to_string())),
        t0,
    );
    update_cached_remote_credential_at(
        &expired_srv2,
        Some(ZeroizingString::new("tok-exp-2".to_string())),
        t0,
    );
    let t_before = t0 + REMOTE_CREDENTIAL_CACHE_TTL - Duration::from_secs(1);
    assert!(get_cached_remote_credential_at(&expired_srv, t_before).is_some());
    let t_after = t0 + REMOTE_CREDENTIAL_CACHE_TTL;
    assert!(
        get_cached_remote_credential_at(&expired_srv, t_after).is_none(),
        "超过 5 分钟 TTL 后读取必须视作未命中并淘汰"
    );
    update_cached_remote_credential_at(
        &fresh_srv,
        Some(ZeroizingString::new("tok-fresh".to_string())),
        t_after,
    );
    {
        let guard = lock_recover(remote_credential_cache());
        assert!(!guard.contains_key(&expired_srv));
        assert!(!guard.contains_key(&expired_srv2));
        assert!(guard.contains_key(&fresh_srv));
    }
    clear_remote_credential_cache();
}

#[tokio::test]
async fn air_gap_blocks_non_loopback_mcp_remote_http_and_allows_loopback() {
    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    let _air_gap = crate::commands::safe_http::AirGapTestGuard::enabled_async().await;

    let err = build_pinned_client_with_timeout("https://mcp.example.com/rpc", false, false, None)
        .await
        .expect_err("air-gap must block public remote MCP endpoint");
    match err {
        McpError::Transport(msg) => assert!(msg.contains("[SEC-AIRGAP]"), "got: {msg}"),
        other => panic!("unexpected error: {other:?}"),
    }

    let dns_err = resolve_and_pin_addrs_with(
        "localhost",
        443,
        "https://localhost/rpc",
        true,
        |_, _| async { Ok(vec!["93.184.216.34:443".parse().unwrap()]) },
    )
    .await
    .expect_err("air-gap must block non-loopback resolved IP");
    match dns_err {
        McpError::Transport(msg) => assert!(msg.contains("[SEC-AIRGAP]"), "got: {msg}"),
        other => panic!("unexpected error: {other:?}"),
    }

    let loopback_ok =
        build_pinned_client_with_timeout("http://127.0.0.1:9999/rpc", true, true, Some(1_000))
            .await;
    assert!(
        loopback_ok.is_ok(),
        "air-gap must permit loopback remote MCP endpoint: {loopback_ok:?}"
    );

    // Invalid endpoint URL under Air-Gap fails closed in both build_pinned_client_with_timeout and enforce_plan_air_gap.
    let bad_url_err = build_pinned_client_with_timeout("not-a-valid-url", false, false, None)
        .await
        .expect_err("invalid endpoint URL under air-gap must fail");
    assert!(
        matches!(bad_url_err, McpError::Transport(ref m) if m.contains("[SEC-AIRGAP]")),
        "got: {bad_url_err:?}"
    );

    let plan_invalid_ep = RemoteRequestPlan {
        server_id: "w4-ag-bad-ep".into(),
        transport: "http".into(),
        endpoint: "not-a-valid-url".into(),
        timeout_ms: 1_000,
        max_response_bytes: 1024,
        body: "{}".into(),
        ..Default::default()
    };
    let err_ep = send_plan_outcome(&plan_invalid_ep, false, false)
        .await
        .err()
        .expect("invalid plan endpoint must fail under air-gap");
    assert!(
        matches!(err_ep, McpError::Transport(ref m) if m.contains("[SEC-AIRGAP]")),
        "got: {err_ep:?}"
    );

    let plan_public_ep = RemoteRequestPlan {
        server_id: "w4-ag-pub-ep".into(),
        transport: "http".into(),
        endpoint: "https://public.example.com/mcp".into(),
        timeout_ms: 1_000,
        max_response_bytes: 1024,
        body: "{}".into(),
        ..Default::default()
    };
    let err_pub = send_plan_outcome(&plan_public_ep, false, false)
        .await
        .err()
        .expect("public plan endpoint must fail under air-gap");
    assert!(
        matches!(err_pub, McpError::Transport(ref m) if m.contains("[SEC-AIRGAP]")),
        "got: {err_pub:?}"
    );

    let plan_bad_msg = RemoteRequestPlan {
        server_id: "w4-ag-bad-msg".into(),
        transport: "sse".into(),
        endpoint: "http://127.0.0.1:9999/sse".into(),
        message_endpoint: Some("not-a-msg-url".into()),
        allow_loopback: true,
        allow_plaintext_http: true,
        timeout_ms: 1_000,
        max_response_bytes: 1024,
        body: "{}".into(),
        ..Default::default()
    };
    let err_bad_msg = send_plan_outcome(&plan_bad_msg, true, true)
        .await
        .err()
        .expect("invalid message endpoint must fail under air-gap");
    assert!(
        matches!(err_bad_msg, McpError::Transport(ref m) if m.contains("[SEC-AIRGAP]")),
        "got: {err_bad_msg:?}"
    );

    let plan_pub_msg = RemoteRequestPlan {
        server_id: "w4-ag-pub-msg".into(),
        transport: "sse".into(),
        endpoint: "http://127.0.0.1:9999/sse".into(),
        message_endpoint: Some("https://public.example.com/msg".into()),
        allow_loopback: true,
        allow_plaintext_http: true,
        timeout_ms: 1_000,
        max_response_bytes: 1024,
        body: "{}".into(),
        ..Default::default()
    };
    let err_pub_msg = send_plan_outcome(&plan_pub_msg, true, true)
        .await
        .err()
        .expect("public message endpoint must fail under air-gap");
    assert!(
        matches!(err_pub_msg, McpError::Transport(ref m) if m.contains("[SEC-AIRGAP]")),
        "got: {err_pub_msg:?}"
    );
}

#[tokio::test]
async fn w4_legacy_sse_reconnect_ok_accepted_response_and_large_body() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    let hold = std::sync::Arc::new(tokio::sync::Notify::new());
    let hold_srv = std::sync::Arc::clone(&hold);

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let srv = tokio::spawn(async move {
        let mut sse_hits = 0usize;
        for _ in 0..5usize {
            let Ok((mut s, _)) = listener.accept().await else {
                break;
            };
            let mut req_buf = [0u8; 2048];
            let n = tokio::time::timeout(Duration::from_secs(2), s.read(&mut req_buf))
                .await
                .ok()
                .and_then(|r| r.ok())
                .unwrap_or(0);
            let req = String::from_utf8_lossy(&req_buf[..n]);
            let first_line = req.lines().next().unwrap_or_default().to_string();
            if first_line.starts_with("GET /sse ") {
                sse_hits += 1;
                if sse_hits == 1 {
                    let _ = s
                        .write_all(
                            b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\nevent: endpoint\ndata: /msg1\n\n",
                        )
                        .await;
                    let _ = s.flush().await;
                    tokio::time::sleep(Duration::from_millis(80)).await;
                    let _ = s.shutdown().await;
                } else {
                    let hold_inner = std::sync::Arc::clone(&hold_srv);
                    tokio::spawn(async move {
                        let _ = s
                            .write_all(
                                b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\nevent: endpoint\ndata: /msg2\n\nevent: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":101,\"result\":{\"protocolVersion\":\"2025-03-26\"}}\n\nevent: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":102,\"result\":{\"ok\":true}}\n\n",
                            )
                            .await;
                        let _ = s.flush().await;
                        hold_inner.notified().await;
                        let _ = s.shutdown().await;
                    });
                }
            } else if first_line.starts_with("GET /accepted") {
                let _ = s
                    .write_all(
                        b"HTTP/1.1 202 Accepted\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                    )
                    .await;
                let _ = s.shutdown().await;
            } else if first_line.starts_with("GET /large") {
                let payload = "x".repeat(70 * 1024);
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}",
                    payload.len()
                );
                let _ = s.write_all(resp.as_bytes()).await;
                let _ = s.shutdown().await;
            }
        }
    });

    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let sse_url = format!("http://127.0.0.1:{port}/sse");
    let plan = RemoteRequestPlan {
        server_id: "w4-legacy-ok".into(),
        project_key: Some("w4-proj".into()),
        transport: "sse".into(),
        endpoint: sse_url.clone(),
        message_endpoint: Some(format!("http://127.0.0.1:{port}/msg1")),
        allow_loopback: true,
        allow_plaintext_http: true,
        timeout_ms: 3_000,
        max_response_bytes: 128 * 1024,
        body: r#"{"jsonrpc":"2.0","id":101,"method":"initialize"}"#.into(),
        ..Default::default()
    };
    let key = crate::mcp_remote_sse::legacy_stream_key(&plan);
    crate::mcp_remote_sse::open_legacy_sse_session(
        &key, &client, &sse_url, None, None, true, true, 8192,
    )
    .await
    .expect("open initial sse");
    for _ in 0..100 {
        if crate::mcp_remote_sse::should_reconnect_legacy_sse_stream(&key) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(crate::mcp_remote_sse::should_reconnect_legacy_sse_stream(
        &key
    ));

    // 1) ensure_legacy_sse_before_post reconnects and returns Ok(Some(discovered)).
    let discovered = ensure_legacy_sse_before_post(&key, &plan, None, "2024-11-05", true, true)
        .await
        .expect("reconnect should succeed");
    assert_eq!(
        discovered.as_deref(),
        Some(format!("http://127.0.0.1:{port}/msg2").as_str())
    );

    // 2) resolve_accepted_response waits on legacy SSE for both initialize=true and initialize=false.
    let accepted_url = format!("http://127.0.0.1:{port}/accepted");
    let r1 = client
        .get(&accepted_url)
        .send()
        .await
        .expect("get accepted 1");
    let id1 = serde_json::json!(101);
    let out1 = resolve_accepted_response(
        reqwest::StatusCode::ACCEPTED,
        r1,
        &key,
        &plan,
        Some(&id1),
        true,
        Some("sid-1".into()),
        discovered.clone(),
    )
    .await
    .expect("resolve accepted init");
    assert_eq!(
        out1.negotiated_protocol_version.as_deref(),
        Some("2025-03-26")
    );

    let r2 = client
        .get(&accepted_url)
        .send()
        .await
        .expect("get accepted 2");
    let id2 = serde_json::json!(102);
    let out2 = resolve_accepted_response(
        reqwest::StatusCode::ACCEPTED,
        r2,
        &key,
        &plan,
        Some(&id2),
        false,
        None,
        None,
    )
    .await
    .expect("resolve accepted non-init");
    assert!(out2.negotiated_protocol_version.is_none());
    assert!(out2.body.contains("\"ok\":true"));

    // 3) read_http_response_body clamps Content-Length > 64 KiB cleanly.
    let large_resp = client
        .get(format!("http://127.0.0.1:{port}/large"))
        .send()
        .await
        .expect("get large");
    let large_body = read_http_response_body(large_resp, 128 * 1024)
        .await
        .expect("read large body");
    assert_eq!(large_body.len(), 70 * 1024);

    hold.notify_waiters();
    crate::mcp_remote_sse::close_legacy_sse_stream(&key);
    tokio::time::timeout(Duration::from_secs(5), srv)
        .await
        .expect("mock server done")
        .unwrap();
}
