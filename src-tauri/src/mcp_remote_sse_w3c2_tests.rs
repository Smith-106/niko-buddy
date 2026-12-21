// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

#[test]
fn w3c2_close_legacy_streams_and_push_message_edges() {
    // Must be safe even when map has no matching entries or is uninitialized.
    close_legacy_sse_streams_for_server("nonexistent-w3c2-server");

    let state = Arc::new(Mutex::new(LegacySseState {
        pending: HashMap::new(),
        unmatched: VecDeque::new(),
        closed: None,
    }));
    // Notification / invalid JSON / missing id / null id return false.
    assert!(!push_legacy_message(
        &state,
        "srv",
        r#"{"method":"ping"}"#.into()
    ));
    assert!(!push_legacy_message(&state, "srv", "not-json".into()));
    assert!(!push_legacy_message(
        &state,
        "srv",
        r#"{"result":1}"#.into()
    ));
    assert!(!push_legacy_message(
        &state,
        "srv",
        r#"{"id":null,"result":1}"#.into()
    ));

    // Decoder finish flushes trailing event without trailing blank line.
    let mut dec = ContinuousSseDecoder::new(4096);
    assert!(dec
        .feed_chunk(b"event: endpoint\ndata: /messages")
        .unwrap()
        .is_empty());
    let tail = dec.finish().unwrap().expect("trailing event");
    assert_eq!(tail.0.as_deref(), Some("endpoint"));
    assert_eq!(tail.1, "/messages");
}

#[tokio::test]
async fn w3c2_open_legacy_sse_session_handles_non_200_eof_and_trailing_endpoint() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let srv = tokio::spawn(async move {
        let resps: &[&[u8]] = &[
            b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: 29\r\nConnection: close\r\n\r\nevent: endpoint\ndata: /msg-ep",
        ];
        for r in resps {
            let Ok((mut s, _)) = listener.accept().await else {
                break;
            };
            let mut buf = [0u8; 1024];
            let _ = s.read(&mut buf).await;
            let _ = s.write_all(r).await;
            let _ = s.shutdown().await;
        }
    });

    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let url = format!("http://127.0.0.1:{port}/sse");
    let key = format!("w3c2-sse-{}\0srv", uuid::Uuid::new_v4().simple());

    let e503 = open_legacy_sse_session(&key, &client, &url, None, None, true, true, 4096)
        .await
        .unwrap_err();
    assert!(e503.to_string().contains("503"), "got: {e503}");

    let eof = open_legacy_sse_session(&key, &client, &url, None, None, true, true, 4096)
        .await
        .unwrap_err();
    assert!(
        eof.to_string().contains("before sending endpoint"),
        "got: {eof}"
    );

    let ep = open_legacy_sse_session(
        &key,
        &client,
        &url,
        Some("tok"),
        Some("2024-11-05"),
        true,
        true,
        4096,
    )
    .await
    .expect("trailing endpoint resolved");
    assert_eq!(ep, format!("http://127.0.0.1:{port}/msg-ep"));
    close_legacy_sse_stream(&key);
    srv.await.unwrap();
}

#[tokio::test]
async fn w3c4_sse_decoder_parser_drop_guard_and_wait_edges() {
    // Empty inputs are safe no-ops / false.
    emit_remote_notification("   ", "payload");
    emit_remote_notification("srv", "   ");
    assert!(!is_jsonrpc_notification_or_server_message("   "));
    assert!(is_jsonrpc_notification_or_server_message(
        r#"[{"jsonrpc":"2.0","method":"notifications/ping"}]"#
    ));
    assert!(!is_jsonrpc_notification_or_server_message(
        r#"[{"jsonrpc":"2.0","id":1,"result":{}}]"#
    ));
    assert!(!is_jsonrpc_notification_or_server_message("[broken"));

    // ContinuousSseDecoder rejects overflow and invalid UTF-8.
    let mut small = ContinuousSseDecoder::new(8);
    assert!(small.feed_chunk(b"data: 123456789\n\n").is_err());
    let mut bad_utf8 = ContinuousSseDecoder::new(64);
    assert!(bad_utf8.feed_chunk(&[b'd', b':', 0xff, b'\n']).is_err());

    // SseStreamParser skips non-matching event type and handles empty stream finish.
    let mut parser = SseStreamParser::new_with_server(None, 4096, Some("srv-w3c4"));
    assert!(parser
        .feed_chunk(b"event: message\ndata: {\"ok\":true}\n\n")
        .unwrap()
        .is_some());
    let empty_parser = SseStreamParser::new_with_server(None, 4096, None);
    assert_eq!(empty_parser.finish().unwrap(), "");

    // LegacyReaderDropGuard marks alive=false and records closed reason when incomplete.
    let state = Arc::new(Mutex::new(LegacySseState {
        pending: HashMap::new(),
        unmatched: VecDeque::new(),
        closed: None,
    }));
    let alive = Arc::new(AtomicBool::new(true));
    {
        let _guard = LegacyReaderDropGuard {
            state: Arc::clone(&state),
            alive: Arc::clone(&alive),
            completed: false,
        };
    }
    assert!(!alive.load(Ordering::Acquire));
    assert!(lock_recover(&state).closed.is_some());

    // Inactive stream returns error; unmatched response is returned immediately.
    let inactive_err = wait_legacy_sse_response("missing-w3c4", &serde_json::json!(1), 50)
        .await
        .unwrap_err();
    assert!(inactive_err.to_string().contains("not active"));

    let key = format!("w3c4-unmatched-{}\0srv", uuid::Uuid::new_v4().simple());
    let st = Arc::new(Mutex::new(LegacySseState {
        pending: HashMap::new(),
        unmatched: VecDeque::new(),
        closed: None,
    }));
    assert!(push_legacy_message(
        &st,
        "srv",
        r#"{"jsonrpc":"2.0","id":7,"result":{"ok":true}}"#.to_string()
    ));
    legacy_streams().get_or_insert_with(HashMap::new).insert(
        key.clone(),
        LegacySseEntry {
            state: st,
            alive: Arc::new(AtomicBool::new(true)),
            long_lived: Arc::new(AtomicBool::new(false)),
            abort_handle: None,
        },
    );
    let hit = wait_legacy_sse_response(&key, &serde_json::json!(7), 500)
        .await
        .expect("unmatched response hit");
    assert!(hit.contains("\"id\":7"), "{hit}");
    close_legacy_sse_stream(&key);
}

#[tokio::test]
async fn w3c5_push_legacy_message_bad_id_trailing_msg_utf8_err_and_timeouts() {
    // 1) L949: id=null -> jsonrpc_id_key returns None; bool/object map to b:/j: keys and enqueue as unmatched.
    let state = Arc::new(Mutex::new(LegacySseState {
        pending: HashMap::new(),
        unmatched: VecDeque::new(),
        closed: None,
    }));
    assert!(!push_legacy_message(
        &state,
        "srv",
        r#"{"jsonrpc":"2.0","id":null,"result":1}"#.into()
    ));
    assert!(push_legacy_message(
        &state,
        "srv",
        r#"{"jsonrpc":"2.0","id":true,"result":1}"#.into()
    ));
    assert!(push_legacy_message(
        &state,
        "srv",
        r#"{"jsonrpc":"2.0","id":{},"result":1}"#.into()
    ));

    // 2) L1123 (trailing non-endpoint message in same chunk as endpoint) & L1130 (invalid UTF-8 on trailing line without '\n').
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let srv = tokio::spawn(async move {
        let trailing_body = b"event: endpoint\ndata: /msg\n\ndata: {\"jsonrpc\":\"2.0\",\"id\":11,\"result\":{\"ok\":1}}\n\n";
        let trailing_resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            trailing_body.len()
        )
        .into_bytes();
        let mut resp1 = trailing_resp;
        resp1.extend_from_slice(trailing_body);

        let mut resp2 =
            b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: 7\r\nConnection: close\r\n\r\ndata: ".to_vec();
        resp2.push(0xff);

        for r in [resp1, resp2] {
            let Ok((mut s, _)) = listener.accept().await else {
                break;
            };
            let mut buf = [0u8; 1024];
            let _ = s.read(&mut buf).await;
            let _ = s.write_all(&r).await;
            let _ = s.shutdown().await;
        }
    });

    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let url = format!("http://127.0.0.1:{port}/sse");
    let key = format!("w3c5-sse-tail-{}\0srv", uuid::Uuid::new_v4().simple());

    let ep = open_legacy_sse_session(&key, &client, &url, None, None, true, true, 4096)
        .await
        .expect("endpoint with trailing message");
    assert_eq!(ep, format!("http://127.0.0.1:{port}/msg"));
    let msg = wait_legacy_sse_response(&key, &serde_json::json!(11), 500)
        .await
        .expect("trailing message delivered");
    assert!(msg.contains("\"id\":11"), "{msg}");
    close_legacy_sse_stream(&key);

    let utf8_err = open_legacy_sse_session(&key, &client, &url, None, None, true, true, 4096)
        .await
        .unwrap_err();
    assert!(
        utf8_err.to_string().contains("not utf-8"),
        "got: {utf8_err}"
    );
    close_legacy_sse_stream(&key);
    srv.await.unwrap();

    // 3) Concurrent 5s timeout coverage for L661, L710, L1085, L1150.
    let hang_hdr = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let hang_hdr_port = hang_hdr.local_addr().unwrap().port();
    let hang_body = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let hang_body_port = hang_body.local_addr().unwrap().port();

    let hdr_srv = tokio::spawn(async move {
        let mut held = Vec::new();
        for _ in 0..2 {
            if let Ok((mut s, _)) = hang_hdr.accept().await {
                let mut buf = [0u8; 512];
                let _ = s.read(&mut buf).await;
                held.push(s);
            }
        }
        tokio::time::sleep(Duration::from_millis(5_400)).await;
        drop(held);
    });
    let body_srv = tokio::spawn(async move {
        let mut held = Vec::new();
        for _ in 0..2 {
            if let Ok((mut s, _)) = hang_body.accept().await {
                let mut buf = [0u8; 512];
                let _ = s.read(&mut buf).await;
                let _ = s
                    .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n")
                    .await;
                let _ = s.flush().await;
                held.push(s);
            }
        }
        tokio::time::sleep(Duration::from_millis(5_400)).await;
        drop(held);
    });

    let hdr_url = format!("http://127.0.0.1:{hang_hdr_port}/sse");
    let body_url = format!("http://127.0.0.1:{hang_body_port}/sse");
    let k_hdr = format!("w3c5-to-hdr-{}\0srv", uuid::Uuid::new_v4().simple());
    let k_body = format!("w3c5-to-body-{}\0srv", uuid::Uuid::new_v4().simple());
    let (e_disc_hdr, e_disc_body, e_open_hdr, e_open_body) = tokio::join!(
        discover_legacy_sse_endpoint(&client, &hdr_url, None, None, true, true),
        discover_legacy_sse_endpoint(&client, &body_url, None, None, true, true),
        open_legacy_sse_session(&k_hdr, &client, &hdr_url, None, None, true, true, 4096),
        open_legacy_sse_session(&k_body, &client, &body_url, None, None, true, true, 4096),
    );
    assert!(e_disc_hdr.unwrap_err().to_string().contains("timed out"));
    assert!(e_disc_body.unwrap_err().to_string().contains("timed out"));
    assert!(e_open_hdr.unwrap_err().to_string().contains("timed out"));
    assert!(e_open_body.unwrap_err().to_string().contains("timed out"));
    hdr_srv.abort();
    body_srv.abort();
}

#[tokio::test]
async fn w3c7_live_sse_chunk_eof_tail_pre_endpoint_and_pending_waiter() {
    // 1) L965: deliver response directly to an already-registered pending waiter.
    let key_wait = format!("w3c7-wait-{}\0srv", uuid::Uuid::new_v4().simple());
    let state = Arc::new(Mutex::new(LegacySseState {
        pending: HashMap::new(),
        unmatched: VecDeque::new(),
        closed: None,
    }));
    legacy_streams().get_or_insert_with(HashMap::new).insert(
        key_wait.clone(),
        LegacySseEntry {
            state: Arc::clone(&state),
            alive: Arc::new(AtomicBool::new(true)),
            long_lived: Arc::new(AtomicBool::new(false)),
            abort_handle: None,
        },
    );
    let key_task = key_wait.clone();
    let waiter = tokio::spawn(async move {
        wait_legacy_sse_response(&key_task, &serde_json::json!(99), 2_000).await
    });
    for _ in 0..100 {
        if lock_recover(&state).pending.contains_key("n:99") {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert!(push_legacy_message(
        &state,
        "srv",
        r#"{"jsonrpc":"2.0","id":99,"result":{"live":true}}"#.to_string()
    ));
    let got = waiter.await.unwrap().expect("pending waiter delivered");
    assert!(got.contains("\"live\":true"), "{got}");
    close_legacy_sse_stream(&key_wait);

    // 2) L1017, L1039, L1123, L1126, L1138: loopback SSE stream scenarios.
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let srv = tokio::spawn(async move {
        for step in 0..3usize {
            let Ok((mut s, _)) = listener.accept().await else {
                break;
            };
            let mut buf = [0u8; 1024];
            let _ = s.read(&mut buf).await;
            match step {
                0 => {
                    let _ = s
                        .write_all(
                            b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\ndata: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/pre\"}\n\n",
                        )
                        .await;
                    let _ = s.flush().await;
                    tokio::time::sleep(Duration::from_millis(25)).await;
                    let _ = s.write_all(b"event: endpoint\ndata: /msg\n\n").await;
                    let _ = s.flush().await;
                    tokio::time::sleep(Duration::from_millis(70)).await;
                    let _ = s
                        .write_all(
                            b"data: {\"jsonrpc\":\"2.0\",\"id\":55,\"result\":{\"mid\":true}}\n\n",
                        )
                        .await;
                    let _ = s.flush().await;
                    tokio::time::sleep(Duration::from_millis(20)).await;
                    let _ = s
                        .write_all(
                            b"data: {\"jsonrpc\":\"2.0\",\"id\":66,\"result\":{\"tail\":true}}",
                        )
                        .await;
                    let _ = s.shutdown().await;
                }
                1 => {
                    let body = b"event: endpoint\ndata: /msg1\n\nevent: endpoint\ndata: /msg2\n\ndata: {\"jsonrpc\":\"2.0\",\"id\":77,\"result\":1}\n\n";
                    let head = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len()
                    );
                    let _ = s.write_all(head.as_bytes()).await;
                    let _ = s.write_all(body).await;
                    let _ = s.shutdown().await;
                }
                _ => {
                    let body = b"event: message\ndata: trailing-not-endpoint";
                    let head = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len()
                    );
                    let _ = s.write_all(head.as_bytes()).await;
                    let _ = s.write_all(body).await;
                    let _ = s.shutdown().await;
                }
            }
        }
    });

    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let url = format!("http://127.0.0.1:{port}/sse");
    let key_live = format!("w3c7-live-{}\0srv", uuid::Uuid::new_v4().simple());

    let ep0 = open_legacy_sse_session(&key_live, &client, &url, None, None, true, true, 4096)
        .await
        .expect("pre-endpoint then endpoint");
    assert_eq!(ep0, format!("http://127.0.0.1:{port}/msg"));
    let msg55 = wait_legacy_sse_response(&key_live, &serde_json::json!(55), 2_000)
        .await
        .expect("mid-stream chunk message");
    assert!(msg55.contains("\"mid\":true"), "{msg55}");
    let msg66 = wait_legacy_sse_response(&key_live, &serde_json::json!(66), 2_000)
        .await
        .expect("eof trailing message");
    assert!(msg66.contains("\"tail\":true"), "{msg66}");
    close_legacy_sse_stream(&key_live);

    let ep1 = open_legacy_sse_session(&key_live, &client, &url, None, None, true, true, 4096)
        .await
        .expect("duplicate endpoint frames");
    assert_eq!(ep1, format!("http://127.0.0.1:{port}/msg1"));
    let msg77 = wait_legacy_sse_response(&key_live, &serde_json::json!(77), 1_000)
        .await
        .expect("tail message after duplicate endpoint");
    assert!(msg77.contains("\"id\":77"), "{msg77}");
    close_legacy_sse_stream(&key_live);

    let err_tail = open_legacy_sse_session(&key_live, &client, &url, None, None, true, true, 4096)
        .await
        .expect_err("trailing non-endpoint event must fail");
    assert!(
        err_tail
            .to_string()
            .contains("before sending endpoint event"),
        "got: {err_tail}"
    );
    close_legacy_sse_stream(&key_live);

    tokio::time::timeout(Duration::from_secs(5), srv)
        .await
        .expect("w3c7 sse mock server timed out")
        .unwrap();
}
