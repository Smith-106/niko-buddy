use std::collections::VecDeque;
use std::io;
use std::pin::Pin;
use std::task::{Context, Poll};

use serde_json::json;
use tokio::io::{AsyncBufRead, AsyncRead, ReadBuf};

use super::*;

enum ScriptStep {
    Chunk(Vec<u8>),
    Err(io::ErrorKind),
}

struct ScriptedBufRead {
    steps: VecDeque<ScriptStep>,
    pos: usize,
}

impl ScriptedBufRead {
    fn new(steps: Vec<ScriptStep>) -> Self {
        Self {
            steps: steps.into(),
            pos: 0,
        }
    }
}

impl AsyncRead for ScriptedBufRead {
    fn poll_read(
        self: Pin<&mut Self>,
        _cx: &mut Context<'_>,
        _buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        Poll::Ready(Ok(()))
    }
}

impl AsyncBufRead for ScriptedBufRead {
    fn poll_fill_buf(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<io::Result<&[u8]>> {
        let this = self.get_mut();
        loop {
            match this.steps.front() {
                None => return Poll::Ready(Ok(&[])),
                Some(ScriptStep::Err(_)) => {
                    if let Some(ScriptStep::Err(kind)) = this.steps.pop_front() {
                        this.pos = 0;
                        return Poll::Ready(Err(io::Error::from(kind)));
                    }
                }
                Some(ScriptStep::Chunk(bytes)) if this.pos >= bytes.len() => {
                    this.steps.pop_front();
                    this.pos = 0;
                }
                Some(ScriptStep::Chunk(_)) => break,
            }
        }
        let Some(ScriptStep::Chunk(bytes)) = this.steps.front() else {
            unreachable!()
        };
        Poll::Ready(Ok(&bytes[this.pos..]))
    }

    fn consume(mut self: Pin<&mut Self>, amt: usize) {
        self.pos += amt;
        if let Some(ScriptStep::Chunk(bytes)) = self.steps.front() {
            if self.pos >= bytes.len() {
                self.steps.pop_front();
                self.pos = 0;
            }
        }
    }
}

#[test]
fn redact_basic_auth_handles_json_single_quoted_and_proxy_authorization() {
    let json_header = r#"{"Authorization": "Basic dXNlcjpwYXNz"}"#;
    assert_eq!(
        redact_basic_auth_tokens_cow(json_header).as_ref(),
        r#"{"Authorization": "Basic [REDACTED]"}"#
    );

    let single_quoted = "'Authorization': 'Basic dXNlcjpwYXNz'";
    assert_eq!(
        redact_basic_auth_tokens_cow(single_quoted).as_ref(),
        "'Authorization': 'Basic [REDACTED]'"
    );

    let proxy_json = r#"{"Proxy-Authorization": "Basic dXNlcjpwYXNz"}"#;
    assert_eq!(
        redact_basic_auth_tokens_cow(proxy_json).as_ref(),
        r#"{"Proxy-Authorization": "Basic [REDACTED]"}"#
    );

    // 幂等性与无害文本零分配快速路径。
    let already_redacted = r#"{"Proxy-Authorization": "Basic [REDACTED]"}"#;
    assert!(matches!(
        redact_basic_auth_tokens_cow(already_redacted),
        Cow::Borrowed(_)
    ));
    let prose = "The authorization policy was basic and clear.";
    assert!(matches!(
        redact_basic_auth_tokens_cow(prose),
        Cow::Borrowed(_)
    ));
}

#[test]
fn sanitize_session_update_redacts_plan_and_mode_updates_without_touching_prose() {
    let plan_params = json!({
        "sessionId": "s-1",
        "update": {
            "sessionUpdate": "plan",
            "entries": [
                { "content": "Call API with Bearer secret-token-12345678", "status": "in_progress" }
            ]
        }
    });
    let sanitized_plan = sanitize_session_update_params(plan_params);
    let entry_text = sanitized_plan["update"]["entries"][0]["content"]
        .as_str()
        .unwrap();
    assert!(entry_text.contains("Bearer [REDACTED]"));
    assert!(!entry_text.contains("secret-token-12345678"));

    let prose_params = json!({
        "sessionId": "s-1",
        "update": {
            "sessionUpdate": "agent_message_chunk",
            "content": { "type": "text", "text": "Bearer of the ancient sword stood tall." }
        }
    });
    let untouched = sanitize_session_update_params(prose_params.clone());
    assert_eq!(untouched, prose_params);
}

#[test]
fn redact_x_api_key_handles_json_quoted_and_key_value_forms() {
    let json_header = r#"{"x-api-key": "my_secret_123456"}"#;
    assert_eq!(
        redact_sensitive_text_cow(json_header).as_ref(),
        r#"{"x-api-key": "[REDACTED]"}"#
    );

    let eq_quoted = r#"x-api-key="my_secret_123456""#;
    assert_eq!(
        redact_sensitive_text_cow(eq_quoted).as_ref(),
        r#"x-api-key="[REDACTED]""#
    );

    let single_quoted = "'X-API-Key': 'secret_value_98765'";
    assert_eq!(
        redact_sensitive_text_cow(single_quoted).as_ref(),
        "'X-API-Key': '[REDACTED]'"
    );

    let already_redacted = r#"{"x-api-key": "[REDACTED]"}"#;
    assert!(matches!(
        redact_x_api_key_header_cow(already_redacted),
        Cow::Borrowed(_)
    ));
}

#[test]
fn sanitize_helpers_cover_redaction_edge_cases_and_payload_fallbacks() {
    assert!(contains_ascii_ignore_case(b"abc", b""));
    assert!(!contains_ascii_ignore_case(b"ab", b"abcd"));

    // Lowercase bearer [REDACTED] is canonicalized; empty token stays borrowed.
    assert_eq!(
        redact_bearer_tokens_cow("bearer [REDACTED]").as_ref(),
        "Bearer [REDACTED]"
    );
    assert!(matches!(
        redact_bearer_tokens_cow("bearer \"\" 你好"),
        Cow::Borrowed(_)
    ));

    // Lowercase basic [REDACTED] is canonicalized; empty/non-basic stay borrowed.
    assert_eq!(
        redact_basic_auth_tokens_cow("Authorization: basic [REDACTED]").as_ref(),
        "Authorization: Basic [REDACTED]"
    );
    assert!(matches!(
        redact_basic_auth_tokens_cow("Authorization: basic \"\" 你好"),
        Cow::Borrowed(_)
    ));
    assert!(matches!(
        redact_basic_auth_tokens_cow("Authorization: digest token"),
        Cow::Borrowed(_)
    ));

    // Provider key too short stays borrowed.
    assert!(matches!(
        redact_provider_api_keys_cow("sk-1234567 padding"),
        Cow::Borrowed(_)
    ));

    // Embedded URL userinfo: with @ in authority, without @, and @ only in path.
    assert_eq!(
        redact_sensitive_text_cow("proxy https://user:secret@example.com/api").as_ref(),
        "proxy https://***@example.com/api"
    );
    assert!(matches!(
        redact_embedded_url_userinfo_cow("https://example.com/path"),
        Cow::Borrowed(_)
    ));
    assert!(matches!(
        redact_embedded_url_userinfo_cow("https://example.com/path@user"),
        Cow::Borrowed(_)
    ));

    // x-api-key short value and missing separator stay borrowed.
    assert!(matches!(
        redact_x_api_key_header_cow("x-api-key: 12345"),
        Cow::Borrowed(_)
    ));
    assert!(matches!(
        redact_x_api_key_header_cow("x-api-key missing_sep"),
        Cow::Borrowed(_)
    ));

    assert_eq!(truncate_chars("abcdef", 3), "abc");
    assert_eq!(truncate_chars("ab", 3), "ab");
    assert_eq!(sanitize_context_title(None), "Current editor document");
    assert_eq!(redact_secret_field_value("   "), "   ");
    assert_eq!(redact_secret_field_value("Basic xyz"), "Basic [REDACTED]");

    let payload = json!({
        "headers": [
            { "name": "Authorization", "value": { "nested": "Bearer secret123456" } }
        ],
        "api_key": ["sk-ant-1234567890abcdef"]
    });
    let sanitized = sanitize_rpc_payload(payload);
    assert_eq!(
        sanitized["headers"][0]["value"]["nested"],
        "Bearer [REDACTED]"
    );
    assert_eq!(sanitized["api_key"][0], "[REDACTED]");

    let via_snake = sanitize_session_update_params(json!({
        "update": { "session_update": "tool_call", "token": "abc" }
    }));
    assert_eq!(via_snake["update"]["token"], "[REDACTED]");

    let via_type = sanitize_session_update_params(json!({
        "update": { "type": "plan", "secret": "xyz" }
    }));
    assert_eq!(via_type["update"]["secret"], "[REDACTED]");
}

#[tokio::test]
async fn bounded_readers_cover_interrupted_split_crlf_eof_error_and_oversized_preview() {
    // 1. Interrupted retry, split \r\n across chunks, then clean EOF.
    let mut r = ScriptedBufRead::new(vec![
        ScriptStep::Err(io::ErrorKind::Interrupted),
        ScriptStep::Chunk(b"hello\r".to_vec()),
        ScriptStep::Chunk(b"\n".to_vec()),
    ]);
    assert_eq!(
        read_bounded_stdout_line(&mut r, 64).await.unwrap(),
        BoundedLineOutcome::Line("hello".to_string())
    );
    assert_eq!(
        read_bounded_stdout_line(&mut r, 64).await.unwrap(),
        BoundedLineOutcome::Eof
    );

    // 2. Oversized line exceeding MAX_OVERSIZED_LINE_PREVIEW_BYTES triggers preview cap.
    let big = vec![b'a'; MAX_OVERSIZED_LINE_PREVIEW_BYTES + 128];
    let mut r_big = ScriptedBufRead::new(vec![
        ScriptStep::Chunk(big),
        ScriptStep::Chunk(b"more\n".to_vec()),
    ]);
    match read_bounded_stdout_line(&mut r_big, 16).await.unwrap() {
        BoundedLineOutcome::Oversized { bytes, preview } => {
            assert_eq!(bytes, MAX_OVERSIZED_LINE_PREVIEW_BYTES + 128 + 4);
            assert!(!preview.is_empty());
        }
        other => panic!("expected Oversized, got {other:?}"),
    }

    // 3. Non-interrupted I/O error propagates.
    let mut r_err = ScriptedBufRead::new(vec![ScriptStep::Err(io::ErrorKind::BrokenPipe)]);
    assert!(read_bounded_stdout_line(&mut r_err, 64).await.is_err());

    // 4. read_bounded_line: Interrupted, split \r\n, EOF, truncation at newline, and I/O error.
    let mut l_r = ScriptedBufRead::new(vec![
        ScriptStep::Err(io::ErrorKind::Interrupted),
        ScriptStep::Chunk(b"hi\r".to_vec()),
        ScriptStep::Chunk(b"\n".to_vec()),
    ]);
    assert_eq!(
        read_bounded_line(&mut l_r, 16).await.unwrap(),
        Some("hi".to_string())
    );
    assert_eq!(read_bounded_line(&mut l_r, 16).await.unwrap(), None);

    let mut l_trunc = ScriptedBufRead::new(vec![ScriptStep::Chunk(b"0123456789\n".to_vec())]);
    assert_eq!(
        read_bounded_line(&mut l_trunc, 4).await.unwrap(),
        Some("0123 ...[truncated]".to_string())
    );

    let mut l_err = ScriptedBufRead::new(vec![ScriptStep::Err(io::ErrorKind::BrokenPipe)]);
    assert!(read_bounded_line(&mut l_err, 16).await.is_err());
}

#[test]
fn sec_p2_redacts_github_pat_extra_api_headers_and_home_user_paths() {
    // 1) GitHub fine-grained PAT
    let pat_input = "token=github_pat_11ABCDEFG0123456789_xyz987654321 done";
    let pat_out = redact_sensitive_text(pat_input);
    assert_eq!(pat_out, "token=[REDACTED] done");
    assert_eq!(redact_sensitive_text(&pat_out), pat_out);

    // 2) x-goog-api-key / api-key / x-auth-token headers (case-insensitive)
    for (raw, expected) in [
        (
            "X-Goog-Api-Key: secret_goog_key_12345",
            "X-Goog-Api-Key: [REDACTED]",
        ),
        ("api-key=azure_secret_987654", "api-key=[REDACTED]"),
        (
            "x-auth-token: custom_tok_abcdef",
            "x-auth-token: [REDACTED]",
        ),
    ] {
        let out = redact_sensitive_text(raw);
        assert_eq!(out, expected, "raw={raw}");
        assert!(matches!(redact_sensitive_text_cow(&out), Cow::Borrowed(_)));
    }

    // Structured JSON headers / keys also redact new header names
    let structured = sanitize_rpc_payload(json!({
        "headers": [
            { "name": "x-goog-api-key", "value": "goog-secret-val" },
            { "name": "api-key", "value": "azure-secret-val" },
            { "name": "x-auth-token", "value": "auth-tok-val" }
        ],
        "x-auth-token": "direct-secret"
    }));
    assert_eq!(structured["headers"][0]["value"], "[REDACTED]");
    assert_eq!(structured["headers"][1]["value"], "[REDACTED]");
    assert_eq!(structured["headers"][2]["value"], "[REDACTED]");
    assert_eq!(structured["x-auth-token"], "[REDACTED]");

    // 3) Windows & POSIX home user paths (and JSON-escaped Windows paths + idempotency + URL safety)
    assert_eq!(
        redact_sensitive_text(r"open C:\Users\niko\Desktop\novel.md failed"),
        r"open C:\Users\[REDACTED]\Desktop\novel.md failed"
    );
    assert_eq!(
        redact_sensitive_text("open c:/users/Alice/notes.md"),
        "open c:/users/[REDACTED]/notes.md"
    );
    assert_eq!(
        redact_sensitive_text(r#"{"path":"C:\\Users\\niko\\book.md"}"#),
        r#"{"path":"C:\\Users\\[REDACTED]\\book.md"}"#
    );
    assert_eq!(
        redact_sensitive_text("failed at /Users/alice/Documents/ch1.md"),
        "failed at /Users/[REDACTED]/Documents/ch1.md"
    );
    assert_eq!(
        redact_sensitive_text("failed at /home/bob/.config/niko-buddy"),
        "failed at /home/[REDACTED]/.config/niko-buddy"
    );
    assert_eq!(
        redact_sensitive_text("file:///Users/carol/project/ch2.md"),
        "file:///Users/[REDACTED]/project/ch2.md"
    );

    // Idempotent and zero-alloc on already-redacted and non-path URLs
    assert!(matches!(
        redact_sensitive_text_cow(r"C:\Users\[REDACTED]\Desktop\novel.md"),
        Cow::Borrowed(_)
    ));
    assert!(matches!(
        redact_sensitive_text_cow("/home/[REDACTED]/work"),
        Cow::Borrowed(_)
    ));
    assert!(matches!(
        redact_sensitive_text_cow("https://example.com/home/guide"),
        Cow::Borrowed(_)
    ));
}

#[test]
fn sec_07_redacts_pem_vault_enc_cookies_and_spaced_home_usernames() {
    let pem = "err -----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEAtoken\n-----END RSA PRIVATE KEY----- end";
    let pem_out = redact_sensitive_text(pem);
    assert_eq!(pem_out, "err [REDACTED] end");
    assert!(matches!(
        redact_sensitive_text_cow(&pem_out),
        Cow::Borrowed(_)
    ));

    let vault = r#"cfg={"k":"enc::v3::YWJjZGVm","v":"vault::llm-key:openai"}"#;
    let vault_out = redact_sensitive_text(vault);
    assert!(!vault_out.contains("enc::v3::"));
    assert!(!vault_out.contains("vault::"));
    assert_eq!(vault_out, r#"cfg={"k":"[REDACTED]","v":"[REDACTED]"}"#);

    let cookie = "Cookie: sid=topsecret123; theme=dark\nSet-Cookie: auth=xyz987; HttpOnly";
    let cookie_out = redact_sensitive_text(cookie);
    assert!(!cookie_out.contains("topsecret123"));
    assert!(!cookie_out.contains("xyz987"));
    assert_eq!(cookie_out, "Cookie: [REDACTED]\nSet-Cookie: [REDACTED]");
    assert!(matches!(
        redact_sensitive_text_cow(&cookie_out),
        Cow::Borrowed(_)
    ));

    assert_eq!(
        redact_sensitive_text(r"open C:\Users\John Doe\Desktop\novel.md failed"),
        r"open C:\Users\[REDACTED]\Desktop\novel.md failed"
    );
    assert_eq!(
        redact_sensitive_text("open /Users/Jane Smith/Documents/ch1.md failed"),
        "open /Users/[REDACTED]/Documents/ch1.md failed"
    );
}

#[tokio::test]
async fn w4_sanitize_covers_pem_vault_cookie_jwt_home_and_bounded_edge_branches() {
    // 1) PEM edge branches: unclosed PEM, END without PRIVATE KEY, BEGIN CERTIFICATE before real key, stray PRIVATE KEY without BEGIN.
    assert_eq!(
        redact_pem_private_keys_cow("prefix -----BEGIN PRIVATE KEY-----\nabc").as_ref(),
        "prefix [REDACTED]"
    );
    assert_eq!(
        redact_pem_private_keys_cow(
            "prefix -----BEGIN PRIVATE KEY-----\nabc\n-----END CERTIFICATE-----"
        )
        .as_ref(),
        "prefix [REDACTED]"
    );
    assert!(matches!(
        redact_pem_private_keys_cow("stray PRIVATE KEY----- without begin"),
        Cow::Borrowed(_)
    ));
    assert_eq!(
        redact_pem_private_keys_cow(
            "-----BEGIN EC PRIVATE KEY-----\nSEC\n-----END EC PRIVATE KEY-----\n-----BEGIN CERTIFICATE-----\nCERT\n-----END CERTIFICATE-----"
        )
        .as_ref(),
        "[REDACTED]\n-----BEGIN CERTIFICATE-----\nCERT\n-----END CERTIFICATE-----"
    );
    assert!(matches!(
        redact_pem_private_keys_cow("-----BEGIN CERTIFICATE-----\nCERT\n-----END CERTIFICATE-----"),
        Cow::Borrowed(_)
    ));

    // 2) Vault refs: 1-digit, 2-digit, invalid non-digit enc::v::, empty vault:: tail.
    assert_eq!(
        redact_vault_refs_cow("a=enc::v1::abc b=enc::v12::def").as_ref(),
        "a=[REDACTED] b=[REDACTED]"
    );
    assert!(matches!(
        redact_vault_refs_cow("enc::v::notdigits vault:: "),
        Cow::Borrowed(_)
    ));

    // 3) Cookie headers: cookie=, Set-Cookie =, boundary check, no separator, empty value.
    assert_eq!(
        redact_cookie_headers_cow("cookie=sid123\nSet-Cookie = tok456").as_ref(),
        "cookie=[REDACTED]\nSet-Cookie = [REDACTED]"
    );
    assert!(matches!(
        redact_cookie_headers_cow(
            "mycookie: keep\ncookie without-sep\ncookie: \nCookie: [REDACTED]"
        ),
        Cow::Borrowed(_)
    ));

    // 4) Provider API keys: valid 3-part JWT, invalid 2-part JWT, all provider prefixes, non-boundary prefix.
    let valid_jwt = "tok eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.abcdefghij123456 end";
    assert_eq!(
        redact_provider_api_keys_cow(valid_jwt).as_ref(),
        "tok [REDACTED] end"
    );
    assert!(matches!(
        redact_provider_api_keys_cow("tok eyJhbGciOiJIUzI1NiJ9.short end"),
        Cow::Borrowed(_)
    ));
    assert!(matches!(
        redact_provider_api_keys_cow("prefixsk-1234567890abcdef"),
        Cow::Borrowed(_)
    ));
    for key in [
        "AIzaSyA1234567890abcdef",
        "AKIA1234567890ABCDEF",
        "ya29.a0AfH6SM123456",
        "nvapi-1234567890",
        "gsk_1234567890",
        "xai-1234567890",
        "ghp_1234567890abcdef",
        "gho_1234567890abcdef",
        "ghu_1234567890abcdef",
        "ghs_1234567890abcdef",
        "ghr_1234567890abcdef",
    ] {
        assert_eq!(
            redact_provider_api_keys_cow(&format!("k={key}!")).as_ref(),
            "k=[REDACTED]!",
            "failed to redact {key}"
        );
    }

    // 5) Home username measurement edges: >64 byte spaced fallback, leading slash, colon stop, index-0 POSIX, non-boundary.
    let long_spaced = format!(r"C:\Users\{}\doc.md", "Long Name ".repeat(8));
    let long_redacted = redact_home_user_paths_cow(&long_spaced);
    assert!(long_redacted.contains(r"C:\Users\[REDACTED]"));
    assert_eq!(measure_home_username_len("/leading"), 0);
    assert_eq!(measure_home_username_len("alice:bob/file"), 9);
    assert_eq!(
        redact_home_user_paths_cow("/Users/alice/doc.md").as_ref(),
        "/Users/[REDACTED]/doc.md"
    );
    assert!(matches!(
        redact_home_user_paths_cow("foo/home/alice/doc.md"),
        Cow::Borrowed(_)
    ));
    assert!(matches!(
        redact_home_user_paths_cow(r"C:\Users\/onlyslash"),
        Cow::Borrowed(_)
    ));

    // 6) Bounded readers: EOF without newline (normal & oversized), multi-chunk overflow & truncation.
    let mut r_eof = ScriptedBufRead::new(vec![
        ScriptStep::Chunk(b"part1".to_vec()),
        ScriptStep::Chunk(b"part2".to_vec()),
    ]);
    assert_eq!(
        read_bounded_stdout_line(&mut r_eof, 32).await.unwrap(),
        BoundedLineOutcome::Line("part1part2".to_string())
    );

    let mut r_over_eof = ScriptedBufRead::new(vec![
        ScriptStep::Chunk(b"1234".to_vec()),
        ScriptStep::Chunk(b"567890".to_vec()),
        ScriptStep::Chunk(b"abcd".to_vec()),
    ]);
    assert_eq!(
        read_bounded_stdout_line(&mut r_over_eof, 6).await.unwrap(),
        BoundedLineOutcome::Oversized {
            bytes: 14,
            preview: "1234567890abcd".to_string(),
        }
    );

    let mut r_over_nl = ScriptedBufRead::new(vec![
        ScriptStep::Chunk(b"1234".to_vec()),
        ScriptStep::Chunk(b"567890\r\n".to_vec()),
    ]);
    assert_eq!(
        read_bounded_stdout_line(&mut r_over_nl, 6).await.unwrap(),
        BoundedLineOutcome::Oversized {
            bytes: 10,
            preview: "1234567890".to_string(),
        }
    );

    let mut r_line_multi = ScriptedBufRead::new(vec![
        ScriptStep::Chunk(b"ab".to_vec()),
        ScriptStep::Chunk(b"cdefg".to_vec()),
        ScriptStep::Chunk(b"hijk\r\n".to_vec()),
    ]);
    assert_eq!(
        read_bounded_line(&mut r_line_multi, 4).await.unwrap(),
        Some("abcd ...[truncated]".to_string())
    );

    let mut r_line_eof = ScriptedBufRead::new(vec![ScriptStep::Chunk(b"no-newline".to_vec())]);
    assert_eq!(
        read_bounded_line(&mut r_line_eof, 32).await.unwrap(),
        Some("no-newline".to_string())
    );

    // 7) sanitize_rpc_payload direct sensitive header string + sensitive JSON string key.
    let direct = sanitize_rpc_payload(json!({
        "headers": [{ "name": "Authorization", "value": "Bearer top-secret" }],
        "token": "plain-secret",
        "x-niko-channel-secret": "chan-sec"
    }));
    assert_eq!(direct["headers"][0]["value"], "Bearer [REDACTED]");
    assert_eq!(direct["token"], "[REDACTED]");
    assert_eq!(direct["x-niko-channel-secret"], "[REDACTED]");
}
