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
