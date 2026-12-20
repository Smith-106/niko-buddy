// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! `mcp_remote_sse` 跨平台（Linux + Windows）高覆盖单元测试。

use super::*;
use crate::mcp_remote::RemoteRequestPlan;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

fn test_http_client() -> reqwest::Client {
    reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(5))
        .build()
        .expect("build test http client")
}

async fn read_http_head(socket: &mut tokio::net::TcpStream) -> String {
    let mut raw = Vec::new();
    let mut buf = [0u8; 2048];
    loop {
        let n = tokio::time::timeout(Duration::from_secs(3), socket.read(&mut buf))
            .await
            .expect("read head timeout")
            .expect("read head error");
        if n == 0 {
            break;
        }
        raw.extend_from_slice(&buf[..n]);
        if raw.windows(4).any(|w| w == b"\r\n\r\n") {
            break;
        }
    }
    String::from_utf8_lossy(&raw).to_string()
}

async fn spawn_one_shot_http(response: Vec<u8>) -> (String, tokio::task::JoinHandle<String>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let handle = tokio::spawn(async move {
        let (mut socket, _) = tokio::time::timeout(Duration::from_secs(5), listener.accept())
            .await
            .expect("accept timeout")
            .expect("accept");
        let head = read_http_head(&mut socket).await;
        let _ = socket.write_all(&response).await;
        let _ = socket.shutdown().await;
        head
    });
    (format!("http://{addr}/sse"), handle)
}

async fn write_http_chunk(socket: &mut tokio::net::TcpStream, payload: &[u8]) {
    let header = format!("{:x}\r\n", payload.len());
    socket
        .write_all(header.as_bytes())
        .await
        .expect("write chunk len");
    socket.write_all(payload).await.expect("write chunk body");
    socket.write_all(b"\r\n").await.expect("write chunk crlf");
    socket.flush().await.expect("flush chunk");
}

async fn try_write_http_chunk(socket: &mut tokio::net::TcpStream, payload: &[u8]) {
    let header = format!("{:x}\r\n", payload.len());
    if socket.write_all(header.as_bytes()).await.is_err() {
        return;
    }
    if socket.write_all(payload).await.is_err() {
        return;
    }
    let _ = socket.write_all(b"\r\n").await;
    let _ = socket.flush().await;
}

async fn wait_until_state_pending(state: &Arc<Mutex<LegacySseState>>, id_key: &str) {
    for _ in 0..100 {
        let registered = {
            let guard = state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            guard.pending.contains_key(id_key)
        };
        if registered {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("timed out waiting for pending waiter {id_key}");
}

async fn wait_until_key_pending(stream_key: &str, id_key: &str) {
    for _ in 0..100 {
        let state_opt = {
            let guard = legacy_streams();
            guard
                .as_ref()
                .and_then(|map| map.get(stream_key))
                .map(|entry| Arc::clone(&entry.state))
        };
        if let Some(state) = state_opt {
            let registered = {
                let guard = state
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                guard.pending.contains_key(id_key)
            };
            if registered {
                return;
            }
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("timed out waiting for pending waiter {id_key} on {stream_key}");
}

async fn closed_loopback_sse_url() -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    drop(listener);
    format!("http://{addr}/sse")
}

#[test]
fn extract_jsonrpc_id_and_jsonrpc_id_key_cover_all_types_and_rejections() {
    // 合法响应（result / error）与多类型 id + 忽略嵌套字段中的干扰 id
    assert_eq!(
        extract_jsonrpc_id(r#"{"jsonrpc":"2.0","id":42,"result":{"ok":true}}"#),
        Some(serde_json::json!(42))
    );
    assert_eq!(
        extract_jsonrpc_id(r#"{"jsonrpc":"2.0","id":-9,"result":null}"#),
        Some(serde_json::json!(-9))
    );
    assert_eq!(
        extract_jsonrpc_id(
            r#"{"jsonrpc":"2.0","id":"req-abc","error":{"code":-32601,"message":"not found"}}"#
        ),
        Some(serde_json::json!("req-abc"))
    );
    assert_eq!(
        extract_jsonrpc_id(r#"{"jsonrpc":"2.0","id":true,"result":{}}"#),
        Some(serde_json::json!(true))
    );
    assert_eq!(
        extract_jsonrpc_id(r#"{"extra":{"id":999,"result":1},"id":7,"result":{}}"#),
        Some(serde_json::json!(7))
    );

    // 应返回 None：id=null、缺失 id、服务端通知/请求、缺少 result/error、非对象或坏 JSON
    for non_response in [
        r#"{"jsonrpc":"2.0","id":null,"result":{}}"#,
        r#"{"jsonrpc":"2.0","result":{}}"#,
        r#"{"jsonrpc":"2.0","method":"notifications/progress","params":{"p":1}}"#,
        r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#,
        r#"{"jsonrpc":"2.0","id":1,"method":"ping","result":{}}"#,
        r#"{"jsonrpc":"2.0","id":1,"method":"ping","error":{"code":-1}}"#,
        r#"{"jsonrpc":"2.0","id":1}"#,
        r#"[]"#,
        r#"123"#,
        r#""text""#,
        r#"{broken"#,
    ] {
        assert_eq!(
            extract_jsonrpc_id(non_response),
            None,
            "expected None for {non_response}"
        );
    }

    // jsonrpc_id_key 全变体映射
    assert_eq!(jsonrpc_id_key(&serde_json::Value::Null), None);
    assert_eq!(
        jsonrpc_id_key(&serde_json::json!("1")),
        Some("s:1".to_string())
    );
    assert_eq!(
        jsonrpc_id_key(&serde_json::json!(1)),
        Some("n:1".to_string())
    );
    assert_eq!(
        jsonrpc_id_key(&serde_json::json!(-5)),
        Some("n:-5".to_string())
    );
    assert_eq!(
        jsonrpc_id_key(&serde_json::json!(true)),
        Some("b:true".to_string())
    );
    assert_eq!(
        jsonrpc_id_key(&serde_json::json!(false)),
        Some("b:false".to_string())
    );
    assert_eq!(
        jsonrpc_id_key(&serde_json::json!([1, 2])),
        Some("j:[1,2]".to_string())
    );
    assert_eq!(
        jsonrpc_id_key(&serde_json::json!({"k":"v"})),
        Some(r#"j:{"k":"v"}"#.to_string())
    );
}

#[test]
fn extract_negotiated_protocol_version_covers_all_serde_visitor_types_and_filters() {
    // visit_str（未转义）与 visit_string（含 \u 转义需分配）+ 多余字段忽略 + 去空白
    assert_eq!(
        extract_negotiated_protocol_version(
            r#"{"jsonrpc":"2.0","id":1,"extra":true,"result":{"capabilities":{"tools":{}},"protocolVersion":"2025-06-18","serverInfo":{"name":"demo"}}}"#
        ),
        Some("2025-06-18".to_string())
    );
    assert_eq!(
        extract_negotiated_protocol_version(
            r#"{"result":{"protocolVersion":"2025\u002d06\u002d18"}}"#
        ),
        Some("2025-06-18".to_string())
    );
    assert_eq!(
        extract_negotiated_protocol_version(r#"{"result":{"protocolVersion":"  2024-11-05  "}}"#),
        Some("2024-11-05".to_string())
    );

    // 长度上限边界（64 合法，65 拒绝）
    let max_len = "v".repeat(64);
    assert_eq!(
        extract_negotiated_protocol_version(&format!(
            r#"{{"result":{{"protocolVersion":"{max_len}"}}}}"#
        )),
        Some(max_len)
    );
    let over_len = "v".repeat(65);
    assert_eq!(
        extract_negotiated_protocol_version(&format!(
            r#"{{"result":{{"protocolVersion":"{over_len}"}}}}"#
        )),
        None
    );

    // MaybeProtocolStr 全部非字符串 visitor 分支 + 字符白名单过滤
    for bad_proto in [
        r#"{"result":{"protocolVersion":""}}"#,
        r#"{"result":{"protocolVersion":"   "}}"#,
        r#"{"result":{"protocolVersion":"2025 06 18"}}"#,
        r#"{"result":{"protocolVersion":"2025-06-18\u007f"}}"#,
        r#"{"result":{"protocolVersion":"版本-1"}}"#,
        r#"{"result":{"protocolVersion":true}}"#,
        r#"{"result":{"protocolVersion":-1}}"#,
        r#"{"result":{"protocolVersion":2025}}"#,
        r#"{"result":{"protocolVersion":2.5}}"#,
        r#"{"result":{"protocolVersion":null}}"#,
        r#"{"result":{"protocolVersion":[1,"2025"]}}"#,
        r#"{"result":{"protocolVersion":{"v":"2025"}}}"#,
    ] {
        assert_eq!(
            extract_negotiated_protocol_version(bad_proto),
            None,
            "expected None for {bad_proto}"
        );
    }

    // MinimalInitResult 全部非对象 visitor 分支 + 缺省/错误/非法根
    for bad_result in [
        r#"{"result":{}}"#,
        r#"{"result":false}"#,
        r#"{"result":-7}"#,
        r#"{"result":7}"#,
        r#"{"result":1.25}"#,
        r#"{"result":"2025-06-18"}"#,
        r#"{"result":null}"#,
        r#"{"result":[1,2,3]}"#,
        r#"{"jsonrpc":"2.0","id":1,"error":{"code":-1}}"#,
        r#"[]"#,
        r#"null"#,
        r#"{broken"#,
    ] {
        assert_eq!(
            extract_negotiated_protocol_version(bad_result),
            None,
            "expected None for {bad_result}"
        );
    }
}

#[test]
fn sse_line_parsing_stream_parser_and_continuous_decoder_cover_all_edge_cases() {
    // 1) consume_sse_line & flush_sse_event：注释、未知字段、空事件名、多行 data 拼接、纯空白 data 丢弃
    let mut ev_type = None;
    let mut data_lines = Vec::new();
    assert_eq!(
        consume_sse_line(&mut ev_type, &mut data_lines, ": ping"),
        None
    );
    assert_eq!(
        consume_sse_line(&mut ev_type, &mut data_lines, "id: 99"),
        None
    );
    assert_eq!(
        consume_sse_line(&mut ev_type, &mut data_lines, "event:   "),
        None
    );
    assert_eq!(ev_type, None);
    assert_eq!(
        consume_sse_line(&mut ev_type, &mut data_lines, "event: Message"),
        None
    );
    assert_eq!(ev_type.as_deref(), Some("message"));
    assert_eq!(
        consume_sse_line(&mut ev_type, &mut data_lines, "data: line1"),
        None
    );
    assert_eq!(
        consume_sse_line(&mut ev_type, &mut data_lines, "data:line2"),
        None
    );
    assert_eq!(
        consume_sse_line(&mut ev_type, &mut data_lines, ""),
        Some((Some("message".to_string()), "line1\nline2".to_string()))
    );
    // 无 data 时空行返回 None；纯空白 data 也返回 None
    assert_eq!(consume_sse_line(&mut ev_type, &mut data_lines, ""), None);
    assert_eq!(
        consume_sse_line(&mut ev_type, &mut data_lines, "data:    "),
        None
    );
    assert_eq!(consume_sse_line(&mut ev_type, &mut data_lines, ""), None);

    // 2) SseStreamParser::for_event 空白事件名归一化为 None，匹配任意事件
    let mut any_ev = SseStreamParser::for_event("   ", 1024);
    let (ev, body) = any_ev
        .feed_chunk(b"event: Custom\r\ndata: ok\r\n\r\n")
        .expect("valid")
        .expect("matched");
    assert_eq!(ev.as_deref(), Some("custom"));
    assert_eq!(body, "ok");

    // 3) SseStreamParser 分片 + CRLF + 超限 + 非法 UTF-8
    let mut split_parser = SseStreamParser::new(Some(serde_json::json!(7)), 256);
    assert!(split_parser
        .feed_chunk(b"data: {\"jsonrpc\":\"2.0\",")
        .expect("part 1")
        .is_none());
    assert!(split_parser
        .feed_chunk(b"\"id\":7,\"result\":{}}\r\n")
        .expect("part 2")
        .is_none());
    // 尾部仅剩单个 `\r`（无 `\n`）→ finish() 内 process_line("") 命中即返回
    assert!(split_parser.feed_chunk(b"\r").expect("part 3").is_none());
    let flushed = split_parser.finish().expect("finish via trailing cr");
    assert!(flushed.contains("\"id\":7"));

    // 尾部无换行 data 行 → finish() 内 flush_event() 返回
    let mut eof_parser = SseStreamParser::new(None, 256);
    assert!(eof_parser
        .feed_chunk(b"data: {\"jsonrpc\":\"2.0\",\"id\":8,\"result\":1}")
        .expect("no newline")
        .is_none());
    assert_eq!(
        eof_parser.finish().expect("flush at eof"),
        r#"{"jsonrpc":"2.0","id":8,"result":1}"#
    );

    // 超限字节
    let mut tiny = SseStreamParser::new(None, 8);
    let err_over = tiny
        .feed_chunk(b"data: 123456789\n\n")
        .expect_err("exceeds max_bytes");
    assert!(err_over.to_string().contains("response exceeds 8 bytes"));

    // 非法 UTF-8（feed_chunk 与 finish 两条路径）
    let mut bad_utf8_feed = SseStreamParser::new(None, 64);
    assert!(bad_utf8_feed
        .feed_chunk(&[0xff, 0xfe, b'\n'])
        .expect_err("bad utf8 in feed")
        .to_string()
        .contains("not utf-8"));
    let mut bad_utf8_fin = SseStreamParser::new(None, 64);
    assert!(bad_utf8_fin
        .feed_chunk(&[0xff, 0xfe])
        .expect("buffered")
        .is_none());
    assert!(bad_utf8_fin
        .finish()
        .expect_err("bad utf8 in finish")
        .to_string()
        .contains("not utf-8"));

    // expected_id 未命中闭合：不得回退到首条非匹配事件
    let mut unmatched = SseStreamParser::new(Some(serde_json::json!(99)), 1024);
    assert!(unmatched
        .feed_chunk(b"data: {\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{}}\n\n")
        .expect("ok")
        .is_none());
    assert!(unmatched
        .finish()
        .expect_err("must not fall back to wrong id")
        .to_string()
        .contains("without response matching json-rpc id 99"));

    // 空流（0 字节）返回 Ok("")；仅注释流返回 Err("contained no data event")
    let empty_p = SseStreamParser::new(None, 128);
    assert_eq!(empty_p.finish().expect("empty stream"), "");
    let mut comment_only = SseStreamParser::new(None, 128);
    assert!(comment_only
        .feed_chunk(b": keepalive\n\n")
        .expect("comment")
        .is_none());
    assert!(comment_only
        .finish()
        .expect_err("no data event")
        .to_string()
        .contains("contained no data event"));

    // 4) ContinuousSseDecoder：单事件预算重置、空行重置、跨片、超限、非法 UTF-8 与 finish
    let mut dec = ContinuousSseDecoder::new(32);
    for idx in 0..8 {
        let frame = format!(": pad-{idx}\r\n\r\ndata: msg-{idx}\r\n\r\n");
        let events = dec.feed_chunk(frame.as_bytes()).expect("budget resets");
        assert_eq!(events, vec![(None, format!("msg-{idx}"))]);
    }
    assert!(dec.finish().expect("empty finish").is_none());

    // finish() 通过尾部 data 行与尾部 `\r` flush
    let mut dec_fin1 = ContinuousSseDecoder::new(128);
    assert!(dec_fin1
        .feed_chunk(b"event: endpoint\ndata: /p1")
        .expect("buf")
        .is_empty());
    assert_eq!(
        dec_fin1.finish().expect("finish flush"),
        Some((Some("endpoint".to_string()), "/p1".to_string()))
    );
    let mut dec_fin2 = ContinuousSseDecoder::new(128);
    assert!(dec_fin2
        .feed_chunk(b"data: tail\n\r")
        .expect("buf")
        .is_empty());
    assert_eq!(
        dec_fin2.finish().expect("finish trailing cr"),
        Some((None, "tail".to_string()))
    );

    // 超限与非法 UTF-8
    let mut dec_over = ContinuousSseDecoder::new(10);
    assert!(dec_over
        .feed_chunk(b"data: 0123456789abcdef\n\n")
        .expect_err("event exceeds")
        .to_string()
        .contains("SSE event exceeds 10 bytes"));
    let mut dec_utf8 = ContinuousSseDecoder::new(64);
    assert!(dec_utf8
        .feed_chunk(&[0xff, b'\n'])
        .expect_err("utf8 feed")
        .to_string()
        .contains("not utf-8"));
    let mut dec_utf8_fin = ContinuousSseDecoder::new(64);
    assert!(dec_utf8_fin.feed_chunk(&[0xff]).expect("buf").is_empty());
    assert!(dec_utf8_fin
        .finish()
        .expect_err("utf8 finish")
        .to_string()
        .contains("not utf-8"));
}

#[test]
fn resolve_same_origin_endpoint_enforces_origin_and_ssrf_policy() {
    assert_eq!(
        resolve_same_origin_endpoint(
            "https://mcp.example.com/sse",
            "/messages?session=1",
            false,
            false
        )
        .expect("relative same-origin"),
        "https://mcp.example.com/messages?session=1"
    );
    assert_eq!(
        resolve_same_origin_endpoint("http://127.0.0.1:8080/mcp/sse", "./post", true, true)
            .expect("loopback allowed"),
        "http://127.0.0.1:8080/mcp/post"
    );

    assert!(
        resolve_same_origin_endpoint("not-a-url", "/msg", true, true)
            .expect_err("invalid base")
            .to_string()
            .contains("base URL is invalid")
    );
    assert!(
        resolve_same_origin_endpoint("https://mcp.example.com/sse", "   ", false, false)
            .expect_err("empty discovered")
            .to_string()
            .contains("empty URL")
    );

    // 跨主机、跨协议、跨端口均拒绝
    for cross in [
        "https://evil.example.net/messages",
        "http://mcp.example.com/messages",
        "https://mcp.example.com:8443/messages",
    ] {
        let err = resolve_same_origin_endpoint("https://mcp.example.com/sse", cross, false, false)
            .expect_err("cross-origin must fail");
        assert!(
            err.to_string().contains("cross-origin redirect forbidden"),
            "{err}"
        );
    }

    // 同源但策略不允许 loopback 或明文 http 时拒绝
    assert!(
        resolve_same_origin_endpoint("http://127.0.0.1:8080/sse", "/msg", false, true).is_err()
    );
    assert!(
        resolve_same_origin_endpoint("http://127.0.0.1:8080/sse", "/msg", true, false).is_err()
    );
}

#[tokio::test]
async fn read_sse_response_body_and_discover_legacy_sse_endpoint_cover_http_paths() {
    let client = test_http_client();

    // 1) read_sse_response_body 正常匹配（跳过不匹配事件）
    let sse_ok = concat!(
        ": ping\n\n",
        "data: {\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"wrong\":true}}\n\n",
        "data: {\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"right\":true}}\n\n"
    );
    let resp_ok = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{sse_ok}",
        sse_ok.len()
    );
    let (url_ok, h_ok) = spawn_one_shot_http(resp_ok.into_bytes()).await;
    let resp = client.get(&url_ok).send().await.expect("send");
    let matched = read_sse_response_body(resp, Some(serde_json::json!(2)), 4096)
        .await
        .expect("matched id=2");
    assert!(matched.contains(r#""right":true"#));
    let _ = h_ok.await.expect("server");

    // 2) read_sse_response_body EOF flush（无尾空行）
    let sse_eof = r#"data: {"jsonrpc":"2.0","id":3,"result":{"eof":true}}"#;
    let resp_eof = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{sse_eof}",
        sse_eof.len()
    );
    let (url_eof, h_eof) = spawn_one_shot_http(resp_eof.into_bytes()).await;
    let resp = client.get(&url_eof).send().await.expect("send");
    let matched_eof = read_sse_response_body(resp, Some(serde_json::json!(3)), 4096)
        .await
        .expect("eof flush matched");
    assert!(matched_eof.contains(r#""eof":true"#));
    let _ = h_eof.await.expect("server");

    // 3) read_sse_response_body 截断 chunked 触发传输错误
    let truncated = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n20\r\ndata: partial";
    let (url_tr, h_tr) = spawn_one_shot_http(truncated.to_vec()).await;
    let resp = client.get(&url_tr).send().await.expect("send");
    let err_tr = read_sse_response_body(resp, None, 4096)
        .await
        .expect_err("truncated chunked");
    assert!(err_tr.to_string().contains("read body failed"), "{err_tr}");
    let _ = h_tr.await.expect("server");

    // 4) discover_legacy_sse_endpoint 带 Bearer token 与 protocol_version 头 + EOF flush 成功
    let eof_ep_payload = "event: endpoint\ndata: /messages?via=eof";
    let resp_disc = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{eof_ep_payload}",
        eof_ep_payload.len()
    );
    let (url_disc, h_disc) = spawn_one_shot_http(resp_disc.into_bytes()).await;
    let resolved = discover_legacy_sse_endpoint(
        &client,
        &url_disc,
        Some("tok-xyz"),
        Some("2024-11-05"),
        true,
        true,
    )
    .await
    .expect("discover via eof");
    assert!(resolved.ends_with("/messages?via=eof"), "{resolved}");
    let req_head = h_disc.await.expect("server");
    assert!(req_head.contains("Bearer tok-xyz"), "{req_head}");
    assert!(
        req_head
            .to_ascii_lowercase()
            .contains("mcp-protocol-version: 2024-11-05"),
        "{req_head}"
    );

    // 5) discover_legacy_sse_endpoint 非 2xx 状态码 / 无 endpoint 即闭合 / 跨源 / 连接失败
    let (url_404, h_404) = spawn_one_shot_http(
        b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_vec(),
    )
    .await;
    assert!(
        discover_legacy_sse_endpoint(&client, &url_404, None, None, true, true)
            .await
            .expect_err("404 status")
            .to_string()
            .contains("returned status 404")
    );
    let _ = h_404.await.expect("server");

    let no_ep = "event: message\ndata: hello\n\n";
    let resp_no_ep = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{no_ep}",
        no_ep.len()
    );
    let (url_no_ep, h_no_ep) = spawn_one_shot_http(resp_no_ep.into_bytes()).await;
    assert!(
        discover_legacy_sse_endpoint(&client, &url_no_ep, None, None, true, true)
            .await
            .expect_err("missing endpoint")
            .to_string()
            .contains("closed before sending endpoint event")
    );
    let _ = h_no_ep.await.expect("server");

    let dead_url = closed_loopback_sse_url().await;
    assert!(
        discover_legacy_sse_endpoint(&client, &dead_url, None, None, true, true)
            .await
            .expect_err("connection refused")
            .to_string()
            .contains("failed")
    );
}

#[test]
fn legacy_stream_keys_reconnect_flags_server_close_and_unmatched_queue_cap() {
    // 1) legacy_stream_key 含/不含 project_key
    let with_proj = RemoteRequestPlan {
        server_id: "srv-1".to_string(),
        project_key: Some("/proj/book".to_string()),
        ..Default::default()
    };
    assert_eq!(legacy_stream_key(&with_proj), "/proj/book\0srv-1");
    let anon = RemoteRequestPlan {
        server_id: "srv-1".to_string(),
        ..Default::default()
    };
    assert_eq!(legacy_stream_key(&anon), "__anon__\0srv-1");

    // 2) has_legacy_sse_entry / should_reconnect_legacy_sse_stream / close_legacy_sse_streams_for_server
    let uid = uuid::Uuid::new_v4().simple().to_string();
    let srv_a = format!("srv-a-{uid}");
    let srv_b = format!("srv-b-{uid}");
    let key_a1 = format!("p1\0{srv_a}");
    let key_a2 = format!("p2\0{srv_a}");
    let key_b = format!("p1\0{srv_b}");

    assert!(!has_legacy_sse_entry(&key_a1));
    assert!(!should_reconnect_legacy_sse_stream(&key_a1));

    let make_entry = |alive: bool, long_lived: bool| LegacySseEntry {
        state: Arc::new(Mutex::new(LegacySseState {
            pending: HashMap::new(),
            unmatched: VecDeque::new(),
            closed: None,
        })),
        alive: Arc::new(AtomicBool::new(alive)),
        long_lived: Arc::new(AtomicBool::new(long_lived)),
        abort_handle: None,
    };
    {
        let mut guard = legacy_streams();
        let map = guard.get_or_insert_with(HashMap::new);
        map.insert(key_a1.clone(), make_entry(true, true));
        map.insert(key_a2.clone(), make_entry(false, true));
        map.insert(key_b.clone(), make_entry(false, false));
    }

    assert!(has_legacy_sse_entry(&key_a1));
    assert!(!should_reconnect_legacy_sse_stream(&key_a1));
    assert!(should_reconnect_legacy_sse_stream(&key_a2));
    assert!(!should_reconnect_legacy_sse_stream(&key_b));

    close_legacy_sse_streams_for_server(&srv_a);
    assert!(!has_legacy_sse_entry(&key_a1));
    assert!(!has_legacy_sse_entry(&key_a2));
    assert!(has_legacy_sse_entry(&key_b));
    close_legacy_sse_stream(&key_b);
    assert!(!has_legacy_sse_entry(&key_b));

    // 3) push_legacy_message 队列溢出（超过 MAX_LEGACY_QUEUE_LEN=256 时从队首淘汰）
    let state = Arc::new(Mutex::new(LegacySseState {
        pending: HashMap::new(),
        unmatched: VecDeque::new(),
        closed: None,
    }));
    assert!(!push_legacy_message(
        &state,
        "srv-cov",
        "not-json".to_string()
    ));
    for idx in 0..(MAX_LEGACY_QUEUE_LEN + 5) {
        assert!(push_legacy_message(
            &state,
            "srv-cov",
            format!(r#"{{"jsonrpc":"2.0","id":{idx},"result":{{"i":{idx}}}}}"#)
        ));
    }
    let guard = state
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    assert_eq!(guard.unmatched.len(), MAX_LEGACY_QUEUE_LEN);
    assert_eq!(
        guard.unmatched.front().and_then(|(k, _)| k.as_deref()),
        Some("n:5")
    );
}

#[tokio::test]
async fn open_legacy_sse_session_live_stream_eof_overflow_and_cancel_paths() {
    let client = test_http_client();

    // 1) 完整长连接 SSE 流：endpoint + 同 chunk 初始消息 + 实时推送 + 忽略重复 endpoint + EOF 尾部刷出 + 重连标记
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let (push_tx, mut push_rx) = tokio::sync::mpsc::channel::<Vec<u8>>(8);
    let server = tokio::spawn(async move {
        let (mut socket, _) = tokio::time::timeout(Duration::from_secs(5), listener.accept())
            .await
            .expect("accept timeout")
            .expect("accept");
        let _head = read_http_head(&mut socket).await;
        socket
            .write_all(
                b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n",
            )
            .await
            .expect("write head");
        // 首帧含 endpoint 及紧随的一条初始响应
        write_http_chunk(
            &mut socket,
            concat!(
                "event: endpoint\ndata: /msg?s=live\n\n",
                "event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":10,\"result\":{\"early\":1}}\n\n"
            )
            .as_bytes(),
        )
        .await;
        while let Some(payload) = push_rx.recv().await {
            write_http_chunk(&mut socket, &payload).await;
        }
        socket.write_all(b"0\r\n\r\n").await.expect("write end");
        let _ = socket.shutdown().await;
    });

    let key_live = format!("cov-live-{}", uuid::Uuid::new_v4().simple());
    let sse_url = format!("http://{addr}/sse");
    let endpoint = open_legacy_sse_session(
        &key_live,
        &client,
        &sse_url,
        Some("live-token"),
        Some("2024-11-05"),
        true,
        true,
        8192,
    )
    .await
    .expect("open live legacy session");
    assert_eq!(endpoint, format!("http://{addr}/msg?s=live"));
    assert!(has_legacy_sse_entry(&key_live));

    // 同 chunk 初始消息立即命中
    let early = wait_legacy_sse_response(&key_live, &serde_json::json!(10), 1_000)
        .await
        .expect("early response");
    assert!(early.contains(r#""early":1"#));

    // 先等后推（同时夹杂重复 endpoint 事件与真实响应）
    let key_clone = key_live.clone();
    let waiter = tokio::spawn(async move {
        wait_legacy_sse_response(&key_clone, &serde_json::json!(11), 2_000).await
    });
    wait_until_key_pending(&key_live, "n:11").await;
    push_tx
        .send(
            concat!(
                "event: endpoint\ndata: /ignored-second-endpoint\n\n",
                "event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":11,\"result\":{\"live\":2}}\n\n"
            )
            .as_bytes()
            .to_vec(),
        )
        .await
        .expect("send live");
    let live_resp = waiter.await.expect("join").expect("live id=11");
    assert!(live_resp.contains(r#""live":2"#));

    // 推送一条无尾空行的事件并关闭流 → 触发后台 reader 的 decoder.finish() 与 EOF 退出
    push_tx
        .send(br#"data: {"jsonrpc":"2.0","id":12,"result":{"eof":3}}"#.to_vec())
        .await
        .expect("send eof");
    drop(push_tx);
    let _ = server.await;

    for _ in 0..50 {
        if should_reconnect_legacy_sse_stream(&key_live) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(should_reconnect_legacy_sse_stream(&key_live));

    // EOF 刷出的消息仍可由 wait_legacy_sse_response 命中；未命中 id 则立即返回 closed 错误
    let eof_msg = wait_legacy_sse_response(&key_live, &serde_json::json!(12), 1_000)
        .await
        .expect("eof flushed msg");
    assert!(eof_msg.contains(r#""eof":3"#));
    let closed_err = wait_legacy_sse_response(&key_live, &serde_json::json!(999), 1_000)
        .await
        .expect_err("closed stream");
    assert!(closed_err
        .to_string()
        .contains("closed before matching response"));
    close_legacy_sse_stream(&key_live);

    // 2) discovery 阶段直接 hit_eof=true（无尾空行 endpoint 即关闭）
    let eof_only = "event: endpoint\ndata: /msg-eof-only";
    let resp_eof_only = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{eof_only}",
        eof_only.len()
    );
    let (url_eof_only, h_eof_only) = spawn_one_shot_http(resp_eof_only.into_bytes()).await;
    let key_eof = format!("cov-eof-{}", uuid::Uuid::new_v4().simple());
    let ep_eof = open_legacy_sse_session(
        &key_eof,
        &client,
        &url_eof_only,
        None,
        None,
        true,
        true,
        4096,
    )
    .await
    .expect("eof-only endpoint");
    assert!(ep_eof.ends_with("/msg-eof-only"));
    assert!(!should_reconnect_legacy_sse_stream(&key_eof));
    let err_eof = wait_legacy_sse_response(&key_eof, &serde_json::json!(1), 500)
        .await
        .expect_err("ended with endpoint");
    assert!(err_eof.to_string().contains("ended with endpoint event"));
    close_legacy_sse_stream(&key_eof);
    let _ = h_eof_only.await;

    // 3) 后台 reader 单事件超限错误唤醒 waiter
    let listener_over = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr_over = listener_over.local_addr().expect("addr");
    let (go_tx, go_rx) = tokio::sync::oneshot::channel::<()>();
    let srv_over = tokio::spawn(async move {
        let (mut socket, _) = tokio::time::timeout(Duration::from_secs(5), listener_over.accept())
            .await
            .expect("accept timeout")
            .expect("accept");
        let _head = read_http_head(&mut socket).await;
        socket
            .write_all(
                b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n",
            )
            .await
            .expect("head");
        write_http_chunk(&mut socket, b"event: endpoint\ndata: /msg\n\n").await;
        let _ = go_rx.await;
        let huge = format!("data: {}\n\n", "x".repeat(128));
        try_write_http_chunk(&mut socket, huge.as_bytes()).await;
        let _ = socket.write_all(b"0\r\n\r\n").await;
        let _ = socket.shutdown().await;
    });
    let key_over = format!("cov-over-{}", uuid::Uuid::new_v4().simple());
    let ep_over = open_legacy_sse_session(
        &key_over,
        &client,
        &format!("http://{addr_over}/sse"),
        None,
        None,
        true,
        true,
        64,
    )
    .await
    .expect("open over");
    assert!(ep_over.ends_with("/msg"));
    let k_over = key_over.clone();
    let w_over = tokio::spawn(async move {
        wait_legacy_sse_response(&k_over, &serde_json::json!(55), 2_000).await
    });
    wait_until_key_pending(&key_over, "n:55").await;
    let _ = go_tx.send(());
    let err_over = w_over.await.expect("join").expect_err("oversized event");
    assert!(
        err_over.to_string().contains("SSE event exceeds 64 bytes"),
        "{err_over}"
    );
    close_legacy_sse_stream(&key_over);
    let _ = srv_over.await;

    // 4) 主动关闭仍在读取的长连接 → 触发 LegacyReaderDropGuard 取消清理
    let listener_cancel = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr_cancel = listener_cancel.local_addr().expect("addr");
    let (stop_tx, stop_rx) = tokio::sync::oneshot::channel::<()>();
    let srv_cancel = tokio::spawn(async move {
        let (mut socket, _) =
            tokio::time::timeout(Duration::from_secs(5), listener_cancel.accept())
                .await
                .expect("accept timeout")
                .expect("accept");
        let _head = read_http_head(&mut socket).await;
        socket
            .write_all(
                b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n",
            )
            .await
            .expect("head");
        write_http_chunk(&mut socket, b"event: endpoint\ndata: /msg\n\n").await;
        let _ = tokio::time::timeout(Duration::from_secs(2), stop_rx).await;
        let _ = socket.shutdown().await;
    });
    let key_cancel = format!("cov-cancel-{}", uuid::Uuid::new_v4().simple());
    let ep_cancel = open_legacy_sse_session(
        &key_cancel,
        &client,
        &format!("http://{addr_cancel}/sse"),
        None,
        None,
        true,
        true,
        4096,
    )
    .await
    .expect("open cancel");
    assert!(ep_cancel.ends_with("/msg"));
    tokio::time::sleep(Duration::from_millis(20)).await;
    close_legacy_sse_stream(&key_cancel);
    let _ = stop_tx.send(());
    let _ = srv_cancel.await;

    // 5) open_legacy_sse_session 常见错误：503 / 无 endpoint / 连接失败
    let (url_503, h_503) = spawn_one_shot_http(
        b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            .to_vec(),
    )
    .await;
    let key_err = format!("cov-err-{}", uuid::Uuid::new_v4().simple());
    assert!(
        open_legacy_sse_session(&key_err, &client, &url_503, None, None, true, true, 4096)
            .await
            .expect_err("503")
            .to_string()
            .contains("returned status 503")
    );
    let _ = h_503.await;

    let (url_empty, h_empty) = spawn_one_shot_http(
        b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: 8\r\nConnection: close\r\n\r\n: ping\n\n"
            .to_vec(),
    )
    .await;
    assert!(
        open_legacy_sse_session(&key_err, &client, &url_empty, None, None, true, true, 4096)
            .await
            .expect_err("no endpoint")
            .to_string()
            .contains("closed before sending endpoint event")
    );
    let _ = h_empty.await;

    let dead = closed_loopback_sse_url().await;
    assert!(
        open_legacy_sse_session(&key_err, &client, &dead, None, None, true, true, 4096)
            .await
            .expect_err("conn refused")
            .to_string()
            .contains("failed")
    );
}

#[tokio::test]
async fn wait_legacy_sse_response_covers_inactive_null_duplicate_timeout_and_dropped_sender() {
    // 1) 未激活 stream_key
    let missing_key = format!("cov-missing-{}", uuid::Uuid::new_v4().simple());
    assert!(
        wait_legacy_sse_response(&missing_key, &serde_json::json!(1), 100)
            .await
            .expect_err("inactive stream")
            .to_string()
            .contains("not active")
    );

    let key = format!("cov-wait-edge-{}", uuid::Uuid::new_v4().simple());
    let state = Arc::new(Mutex::new(LegacySseState {
        pending: HashMap::new(),
        unmatched: VecDeque::new(),
        closed: None,
    }));
    {
        let mut guard = legacy_streams();
        guard.get_or_insert_with(HashMap::new).insert(
            key.clone(),
            LegacySseEntry {
                state: Arc::clone(&state),
                alive: Arc::new(AtomicBool::new(true)),
                long_lived: Arc::new(AtomicBool::new(false)),
                abort_handle: None,
            },
        );
    }

    // 2) expected_id = null 拒绝
    assert!(
        wait_legacy_sse_response(&key, &serde_json::Value::Null, 100)
            .await
            .expect_err("null id")
            .to_string()
            .contains("invalid json-rpc id")
    );

    // 3) 超时后 PendingLegacyWaiterGuard 自动释放槽位
    let timeout_err = wait_legacy_sse_response(&key, &serde_json::json!(40), 30)
        .await
        .expect_err("timeout");
    assert!(
        timeout_err.to_string().contains("timed out waiting"),
        "{timeout_err}"
    );
    // 超时后槽位已由 PendingLegacyWaiterGuard::drop 回收，同 id 可立即重新注册并成功返回
    assert!(push_legacy_message(
        &state,
        "srv-cov",
        r#"{"jsonrpc":"2.0","id":40,"result":{"retry":true}}"#.to_string()
    ));
    let retried = wait_legacy_sse_response(&key, &serde_json::json!(40), 500)
        .await
        .expect("reused id after timeout");
    assert!(retried.contains(r#""retry":true"#));

    // 4) 重复 in-flight waiter 拒绝（独立 id=41 + 确定性等待注册完成）
    let k1 = key.clone();
    let first =
        tokio::spawn(
            async move { wait_legacy_sse_response(&k1, &serde_json::json!(41), 2_000).await },
        );
    wait_until_state_pending(&state, "n:41").await;
    let dup_err = wait_legacy_sse_response(&key, &serde_json::json!(41), 100)
        .await
        .expect_err("duplicate waiter");
    assert!(
        dup_err.to_string().contains("duplicate in-flight"),
        "{dup_err}"
    );
    assert!(push_legacy_message(
        &state,
        "srv-cov",
        r#"{"jsonrpc":"2.0","id":41,"result":{"first":true}}"#.to_string()
    ));
    let first_resp = first.await.expect("join").expect("first waiter ok");
    assert!(first_resp.contains(r#""first":true"#));

    // 5) oneshot sender 被意外丢弃但 unmatched 中存在匹配消息 → 从 unmatched 兜底恢复
    let k2 = key.clone();
    let w_recover =
        tokio::spawn(
            async move { wait_legacy_sse_response(&k2, &serde_json::json!(50), 2_000).await },
        );
    wait_until_state_pending(&state, "n:50").await;
    {
        let mut guard = state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        guard.unmatched.push_back((
            Some("n:50".to_string()),
            r#"{"jsonrpc":"2.0","id":50,"result":{"recovered":true}}"#.to_string(),
        ));
        let _dropped = guard.pending.remove("n:50");
    }
    let recovered = w_recover
        .await
        .expect("join")
        .expect("recovered from unmatched");
    assert!(recovered.contains(r#""recovered":true"#));

    // 6) oneshot sender 被丢弃且无 unmatched 兜底 → 返回 unexpectedly closed 错误
    let k3 = key.clone();
    let w_drop =
        tokio::spawn(
            async move { wait_legacy_sse_response(&k3, &serde_json::json!(60), 2_000).await },
        );
    wait_until_state_pending(&state, "n:60").await;
    {
        let mut guard = state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let _dropped = guard.pending.remove("n:60");
    }
    let drop_err = w_drop.await.expect("join").expect_err("unexpected drop");
    assert!(
        drop_err
            .to_string()
            .contains("legacy SSE stream closed unexpectedly"),
        "{drop_err}"
    );

    close_legacy_sse_stream(&key);
}
