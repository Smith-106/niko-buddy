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
