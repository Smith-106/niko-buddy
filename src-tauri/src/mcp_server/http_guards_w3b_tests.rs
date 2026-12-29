// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use std::sync::Arc;

fn hg_test_state(port: u16, rate_limiter: RateLimiter, revoked: bool) -> ServerState {
    ServerState {
        tokens: auth::ProfileTokens {
            writer_sub: "hg-writer-sub-token-0001".to_string(),
            reviewer: "hg-reviewer-token-0002".to_string(),
            architect: "hg-architect-token-0003".to_string(),
            full_legacy: "hg-full-legacy-token-0004".to_string(),
        },
        port,
        registry: Arc::new(crate::mcp_server::tools::build_registry()),
        ctx: Arc::new(crate::mcp_server::tools::ToolContext::for_test()),
        sessions: Arc::new(session::SessionRegistry::new()),
        trusted_workspaces: Arc::new(
            crate::mcp_server::trusted_workspaces::TrustedWorkspacesStore::in_memory(),
        ),
        granted_scope: session::SessionScope::Project,
        previous_tokens: None,
        live_tokens: std::sync::RwLock::new(None),
        embedded_channel_secret: String::new(),
        revoked: AtomicBool::new(revoked),
        rate_limiter,
    }
}

fn hg_req(method: &str, params: Option<serde_json::Value>) -> JsonRpcRequest {
    JsonRpcRequest {
        jsonrpc: "2.0".to_string(),
        id: Some(json!(1)),
        method: method.to_string(),
        params,
    }
}

#[test]
fn w3b_rate_limiter_window_backoff_expiry_and_poison_recovery() {
    let limiter = RateLimiter::new(Duration::from_secs(10), 2);
    let t0 = Instant::now();
    // Unauthenticated sliding window enforces quota and evicts old entries past the window
    assert!(limiter.check_unauthenticated_request(t0).is_ok());
    assert!(limiter
        .check_unauthenticated_request(t0 + Duration::from_secs(1))
        .is_ok());
    assert!(limiter
        .check_unauthenticated_request(t0 + Duration::from_secs(2))
        .is_err());
    assert!(limiter
        .check_unauthenticated_request(t0 + Duration::from_secs(12))
        .is_ok());

    // Backoff ramps and caps at AUTH_FAIL_MAX_BACKOFF_SECS
    let mut last = None;
    for _ in 0..12 {
        last = limiter.record_auth_failure_for_bucket(EXTERNAL_GLOBAL_BUCKET, t0);
    }
    assert_eq!(last, Some(AUTH_FAIL_MAX_BACKOFF_SECS));
    assert!(limiter
        .check_auth_backoff_for_bucket(EXTERNAL_GLOBAL_BUCKET, t0 + Duration::from_secs(5))
        .is_err());
    // After block expires, blocked_until clears
    assert!(limiter
        .check_auth_backoff_for_bucket(
            EXTERNAL_GLOBAL_BUCKET,
            t0 + Duration::from_secs(AUTH_FAIL_MAX_BACKOFF_SECS + 1)
        )
        .is_ok());
    // After silent decay window (2 * AUTH_FAIL_MAX_BACKOFF_SECS), failure counter resets to 1 (no immediate backoff)
    assert_eq!(
        limiter.record_auth_failure_for_bucket(
            EXTERNAL_GLOBAL_BUCKET,
            t0 + Duration::from_secs(AUTH_FAIL_MAX_BACKOFF_SECS * 2 + 5)
        ),
        None
    );

    // Poisoned mutex still recovers cleanly
    let poisoned = RateLimiter::default_policy();
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _g = poisoned.inner.lock().unwrap();
        panic!("poison limiter");
    }));
    assert!(poisoned
        .record_auth_failure_for_bucket(EXTERNAL_GLOBAL_BUCKET, t0)
        .is_none());
    assert!(poisoned.check_unauthenticated_request(t0).is_ok());
    poisoned.record_auth_success_for_bucket(EXTERNAL_GLOBAL_BUCKET);
}

#[test]
fn w3b_host_origin_audit_and_sanitize_edge_cases() {
    assert_eq!(parse_strict_port(""), None);
    assert_eq!(parse_strict_port("0"), None);
    assert_eq!(parse_strict_port("0080"), None);
    assert_eq!(parse_strict_port("80a"), None);
    assert_eq!(parse_strict_port("99999"), None);
    assert_eq!(parse_strict_port("45871"), Some(45871));

    assert_eq!(parse_loopback_authority(""), None);
    assert_eq!(parse_loopback_authority("127.0.0.1 "), None);
    assert_eq!(parse_loopback_authority("[::1]"), Some(None));
    assert_eq!(parse_loopback_authority("[::1]:8080"), Some(Some(8080)));
    assert_eq!(parse_loopback_authority("[::2]"), None);
    assert_eq!(parse_loopback_authority("[::1]extra"), None);
    assert_eq!(parse_loopback_authority("[::1]:bad"), None);

    // Duplicate & non-ASCII host header
    let mut h_dup = HeaderMap::new();
    h_dup.append(
        axum::http::header::HOST,
        HeaderValue::from_static("127.0.0.1"),
    );
    h_dup.append(
        axum::http::header::HOST,
        HeaderValue::from_static("localhost"),
    );
    assert!(!is_allowed_host(&h_dup, 0));

    let mut h_bad = HeaderMap::new();
    h_bad.insert(
        axum::http::header::HOST,
        HeaderValue::from_bytes(&[0xFF]).unwrap(),
    );
    assert!(!is_allowed_host(&h_bad, 0));

    // Origin edge cases
    assert!(is_allowed_origin(&HeaderMap::new()));
    let mut o_dup = HeaderMap::new();
    o_dup.append(
        axum::http::header::ORIGIN,
        HeaderValue::from_static("http://localhost"),
    );
    o_dup.append(
        axum::http::header::ORIGIN,
        HeaderValue::from_static("http://127.0.0.1"),
    );
    assert!(!is_allowed_origin(&o_dup));

    for bad_bytes in [
        &[0xFF][..],
        b"not-an-origin",
        b"http://localhost/path",
        b"http://localhost:0",
        b"http://127.0.0.1:0080",
        b"http://tauri.localhost:8080",
        b"http://user@127.0.0.1:8080",
        b"null",
        b"ftp://localhost",
        b"tauri://evil.example",
    ] {
        let mut hm = HeaderMap::new();
        hm.insert(
            axum::http::header::ORIGIN,
            HeaderValue::from_bytes(bad_bytes).unwrap(),
        );
        assert!(!is_allowed_origin(&hm), "bad={bad_bytes:?}");
    }
    for ok_origin in [
        "tauri://localhost",
        "http://tauri.localhost",
        "https://127.0.0.1:45871",
    ] {
        let mut hm = HeaderMap::new();
        hm.insert(
            axum::http::header::ORIGIN,
            HeaderValue::from_static(ok_origin),
        );
        assert!(is_allowed_origin(&hm), "ok={ok_origin}");
    }

    assert!(next_mcp_request_id() < next_mcp_request_id());
    log_mcp_dispatch_audit(1, "initialize", None, None, "ok", 0, false);
    log_mcp_dispatch_audit(
        2,
        "tools/call",
        Some("x"),
        Some("abcdef123456"),
        "err",
        5,
        true,
    );
    assert_eq!(sanitize_client_info_field(None, 10), None);
    assert_eq!(sanitize_client_info_field(Some("  \n\t "), 10), None);
    assert_eq!(
        sanitize_client_info_field(Some("  hi\u{0000}there "), 4),
        Some("hith".to_string())
    );
}

#[test]
fn w3b_verify_http_guards_profile_and_session_outcomes() {
    let state = hg_test_state(45871, RateLimiter::new(Duration::from_secs(60), 10), false);

    // 1) Host rejected (403)
    let r = verify_mcp_http_guards_traced(&state, &HeaderMap::new(), 1).unwrap_err();
    assert_eq!(r.status(), StatusCode::FORBIDDEN);

    // 2) Origin rejected (403)
    let mut bad_origin = HeaderMap::new();
    bad_origin.insert(
        axum::http::header::HOST,
        HeaderValue::from_static("127.0.0.1:45871"),
    );
    bad_origin.insert(
        axum::http::header::ORIGIN,
        HeaderValue::from_static("http://evil.example"),
    );
    assert_eq!(
        verify_mcp_http_guards_traced(&state, &bad_origin, 2)
            .unwrap_err()
            .status(),
        StatusCode::FORBIDDEN
    );

    // 3) Revoked token (401)
    let revoked_state = hg_test_state(45871, RateLimiter::default_policy(), true);
    let mut valid_host = HeaderMap::new();
    valid_host.insert(
        axum::http::header::HOST,
        HeaderValue::from_static("127.0.0.1:45871"),
    );
    assert_eq!(
        verify_mcp_http_guards_traced(&revoked_state, &valid_host, 3)
            .unwrap_err()
            .status(),
        StatusCode::UNAUTHORIZED
    );

    // 4) Auth failures trigger 401 then 429 backoff with Retry-After header
    for _ in 0..(AUTH_FAIL_BACKOFF_THRESHOLD - 1) {
        assert_eq!(
            verify_mcp_http_guards_traced(&state, &valid_host, 4)
                .unwrap_err()
                .status(),
            StatusCode::UNAUTHORIZED
        );
    }
    let backoff_resp = verify_mcp_http_guards_traced(&state, &valid_host, 5).unwrap_err();
    assert_eq!(backoff_resp.status(), StatusCode::TOO_MANY_REQUESTS);
    assert!(backoff_resp
        .headers()
        .contains_key(axum::http::header::RETRY_AFTER));

    // 5) Rate limit exceeded returns 429 on unauthenticated path only; authenticated requests bypass sliding window
    let rl_state = hg_test_state(45871, RateLimiter::new(Duration::from_secs(60), 0), false);
    assert_eq!(
        verify_mcp_http_guards_traced(&rl_state, &valid_host, 6)
            .unwrap_err()
            .status(),
        StatusCode::TOO_MANY_REQUESTS
    );
    let mut valid_auth = valid_host.clone();
    valid_auth.insert(
        axum::http::header::AUTHORIZATION,
        HeaderValue::from_static("Bearer hg-writer-sub-token-0001"),
    );
    assert!(verify_mcp_http_guards_traced(&rl_state, &valid_auth, 7).is_ok());
}

#[test]
fn w3b_profile_resolution_and_session_context_outcomes() {
    let mut valid_host = HeaderMap::new();
    valid_host.insert(
        axum::http::header::HOST,
        HeaderValue::from_static("127.0.0.1:45871"),
    );

    // 1) resolve_requested_profile edge cases + non-ASCII X-Niko-Profile
    let mut bad_prof = HeaderMap::new();
    bad_prof.insert("x-niko-profile", HeaderValue::from_bytes(&[0xFF]).unwrap());
    assert!(resolve_requested_profile(None, &bad_prof).is_err());
    assert!(resolve_requested_profile(
        Some("&profile=writer-sub&profile=reviewer"),
        &HeaderMap::new()
    )
    .is_err());
    assert!(
        resolve_requested_profile(Some("flagonly&profile=reviewer"), &HeaderMap::new()).is_ok()
    );

    let mut dup_prof = HeaderMap::new();
    dup_prof.append("x-niko-profile", HeaderValue::from_static("writer-sub"));
    dup_prof.append("x-niko-profile", HeaderValue::from_static("reviewer"));
    assert!(resolve_requested_profile(None, &dup_prof).is_err());

    let mut hdr_prof = HeaderMap::new();
    hdr_prof.insert("x-niko-profile", HeaderValue::from_static("reviewer"));
    assert!(resolve_requested_profile(Some("profile=writer-sub"), &hdr_prof).is_err());

    // 2) verify_mcp_guards_and_profile: invalid profile (400), escalation (403), ok
    let ok_state = hg_test_state(45871, RateLimiter::default_policy(), false);
    let mut auth_headers = valid_host;
    auth_headers.insert(
        axum::http::header::AUTHORIZATION,
        HeaderValue::from_static("Bearer hg-writer-sub-token-0001"),
    );
    assert_eq!(
        verify_mcp_guards_and_profile(&ok_state, Some("profile=bogus"), &auth_headers, 7)
            .unwrap_err()
            .status(),
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        verify_mcp_guards_and_profile(&ok_state, Some("profile=full-legacy"), &auth_headers, 8)
            .unwrap_err()
            .status(),
        StatusCode::FORBIDDEN
    );
    let (auth, req_p) =
        verify_mcp_guards_and_profile(&ok_state, Some("profile=writer-sub"), &auth_headers, 9)
            .unwrap();
    assert_eq!(auth.token_profile, session::ToolProfile::WriterSub);
    assert!(!auth.used_grace_token);
    assert_eq!(req_p, Some(session::ToolProfile::WriterSub));

    // 3) resolve_mcp_session_context: escalation, initialize, missing/unknown/mismatch/valid
    assert!(matches!(
        resolve_mcp_session_context(
            &ok_state,
            &auth_headers,
            &hg_req("initialize", None),
            session::ToolProfile::WriterSub,
            Some(session::ToolProfile::FullLegacy),
            None,
            None,
        ),
        McpSessionOutcome::Reject(r) if r.status() == StatusCode::FORBIDDEN
    ));
    let McpSessionOutcome::Ready {
        issued_session_id: Some(sid),
        caller_tool_naming,
        ..
    } = resolve_mcp_session_context(
        &ok_state,
        &auth_headers,
        &hg_req(
            "initialize",
            Some(json!({ "clientInfo": { "name": "cli", "version": "1.0" } })),
        ),
        session::ToolProfile::WriterSub,
        Some(session::ToolProfile::WriterSub),
        None,
        None,
    )
    else {
        panic!("expected initialize Ready");
    };
    assert_eq!(caller_tool_naming, session::ToolNamingStyle::Dot);
    assert!(matches!(
        resolve_mcp_session_context(
            &ok_state,
            &auth_headers,
            &hg_req("tools/list", None),
            session::ToolProfile::WriterSub,
            None,
            None,
            None,
        ),
        McpSessionOutcome::Reject(r) if r.status() == StatusCode::UNAUTHORIZED
    ));
    let mut bad_sid_hdr = auth_headers.clone();
    bad_sid_hdr.insert("mcp-session-id", HeaderValue::from_static("unknown-sid"));
    assert!(matches!(
        resolve_mcp_session_context(
            &ok_state,
            &bad_sid_hdr,
            &hg_req("tools/list", None),
            session::ToolProfile::WriterSub,
            None,
            None,
            None,
        ),
        McpSessionOutcome::Reject(r) if r.status() == StatusCode::NOT_FOUND
    ));
    // FullLegacy token can request any profile, so switching away from frozen session triggers 400
    let McpSessionOutcome::Ready {
        issued_session_id: Some(legacy_sid),
        ..
    } = resolve_mcp_session_context(
        &ok_state,
        &auth_headers,
        &hg_req("initialize", None),
        session::ToolProfile::FullLegacy,
        Some(session::ToolProfile::WriterSub),
        None,
        None,
    )
    else {
        panic!("expected FullLegacy initialize Ready");
    };
    let mut legacy_sid_hdr = auth_headers.clone();
    legacy_sid_hdr.insert(
        "mcp-session-id",
        HeaderValue::from_str(&legacy_sid).unwrap(),
    );
    assert!(matches!(
        resolve_mcp_session_context(
            &ok_state,
            &legacy_sid_hdr,
            &hg_req("tools/list", None),
            session::ToolProfile::FullLegacy,
            Some(session::ToolProfile::Reviewer),
            None,
            None,
        ),
        McpSessionOutcome::Reject(r) if r.status() == StatusCode::BAD_REQUEST
    ));
    let mut sid_hdr = auth_headers;
    sid_hdr.insert("mcp-session-id", HeaderValue::from_str(&sid).unwrap());
    assert!(matches!(
        resolve_mcp_session_context(
            &ok_state,
            &sid_hdr,
            &hg_req("tools/list", None),
            session::ToolProfile::WriterSub,
            Some(session::ToolProfile::WriterSub),
            None,
            None,
        ),
        McpSessionOutcome::Ready { .. }
    ));

    // 4) tool_names query/header parsing and agy 1.6.1 auto-detection
    let empty_hdr = HeaderMap::new();
    assert_eq!(
        resolve_requested_tool_naming(None, &empty_hdr).unwrap(),
        None
    );
    assert_eq!(
        resolve_requested_tool_naming(Some("profile=writer-sub&tool_names=underscore"), &empty_hdr)
            .unwrap(),
        Some(session::ToolNamingStyle::Underscore)
    );
    assert!(resolve_requested_tool_naming(Some("tool_names=invalid"), &empty_hdr).is_err());
    assert!(
        resolve_requested_tool_naming(Some("tool_names=dot&tool_names=dot"), &empty_hdr).is_err()
    );
    let mut conflict_hdr = HeaderMap::new();
    conflict_hdr.insert("x-niko-tool-names", HeaderValue::from_static("dot"));
    assert!(resolve_requested_tool_naming(Some("tool_names=underscore"), &conflict_hdr).is_err());

    let mut agy_ua_hdr = HeaderMap::new();
    agy_ua_hdr.insert(
        axum::http::header::USER_AGENT,
        HeaderValue::from_static("antigravity-client/1.6.1"),
    );
    assert_eq!(
        detect_tool_naming_style(None, None, &agy_ua_hdr),
        session::ToolNamingStyle::Underscore
    );
    assert_eq!(
        detect_tool_naming_style(None, Some("antigravity-client"), &empty_hdr),
        session::ToolNamingStyle::Underscore
    );
    assert_eq!(
        detect_tool_naming_style(
            Some(session::ToolNamingStyle::Dot),
            Some("antigravity-client"),
            &agy_ua_hdr
        ),
        session::ToolNamingStyle::Dot
    );
    assert_eq!(
        detect_tool_naming_style(None, Some("claude-code"), &empty_hdr),
        session::ToolNamingStyle::Dot
    );

    // Additional query/header edge cases for resolve_requested_tool_naming & detect_tool_naming_style
    assert_eq!(
        resolve_requested_tool_naming(Some("&flagonly&tool_names=dot"), &empty_hdr).unwrap(),
        Some(session::ToolNamingStyle::Dot)
    );
    assert!(resolve_requested_tool_naming(Some("tool_names"), &empty_hdr).is_err());

    let mut dup_naming_hdr = HeaderMap::new();
    dup_naming_hdr.append("x-niko-tool-names", HeaderValue::from_static("dot"));
    dup_naming_hdr.append("x-niko-tool-names", HeaderValue::from_static("underscore"));
    assert!(resolve_requested_tool_naming(None, &dup_naming_hdr).is_err());

    let mut non_utf8_naming_hdr = HeaderMap::new();
    non_utf8_naming_hdr.insert(
        "x-niko-tool-names",
        HeaderValue::from_bytes(&[0xFF]).unwrap(),
    );
    assert!(resolve_requested_tool_naming(None, &non_utf8_naming_hdr).is_err());

    let mut bad_val_naming_hdr = HeaderMap::new();
    bad_val_naming_hdr.insert("x-niko-tool-names", HeaderValue::from_static("kebab"));
    let bad_hdr_err = resolve_requested_tool_naming(None, &bad_val_naming_hdr).unwrap_err();
    assert!(bad_hdr_err.contains("kebab"), "got: {bad_hdr_err}");

    let mut ok_under_hdr = HeaderMap::new();
    ok_under_hdr.insert("x-niko-tool-names", HeaderValue::from_static("underscore"));
    assert_eq!(
        resolve_requested_tool_naming(None, &ok_under_hdr).unwrap(),
        Some(session::ToolNamingStyle::Underscore)
    );
    assert_eq!(
        resolve_requested_tool_naming(Some("tool_names=underscore"), &ok_under_hdr).unwrap(),
        Some(session::ToolNamingStyle::Underscore)
    );

    let mut agy_short_ua = HeaderMap::new();
    agy_short_ua.insert(
        axum::http::header::USER_AGENT,
        HeaderValue::from_static("Antigravity/1.6.1"),
    );
    assert_eq!(
        detect_tool_naming_style(None, None, &agy_short_ua),
        session::ToolNamingStyle::Underscore
    );
    let mut other_ua = HeaderMap::new();
    other_ua.insert(
        axum::http::header::USER_AGENT,
        HeaderValue::from_static("curl/8.0"),
    );
    assert_eq!(
        detect_tool_naming_style(None, None, &other_ua),
        session::ToolNamingStyle::Dot
    );
}

#[test]
fn wave_b_auth_diagnostics_caps_at_20_masks_token_and_clears_backoff() {
    let limiter = RateLimiter::default_policy();
    let now = Instant::now();
    for i in 0..25u32 {
        let retry = if i >= 20 { 30 } else { 0 };
        limiter.record_auth_event(
            401,
            "invalid_token",
            &format!("bucket-{i}"),
            "deadbeef",
            "WaveBTestAgent/1.0",
            retry,
        );
    }
    let snap = limiter.diagnostics_snapshot(now);
    assert_eq!(
        snap.events.len(),
        20,
        "diagnostics ring buffer must cap at 20"
    );
    assert!(snap
        .events
        .iter()
        .all(|e| e.token_fingerprint == "deadbeef" && e.user_agent == "WaveBTestAgent/1.0"));
    assert_eq!(
        snap.events[0].bucket, "bucket-24",
        "latest event must be first"
    );

    for _ in 0..AUTH_FAIL_BACKOFF_THRESHOLD {
        let _ = limiter.record_auth_failure_for_bucket("ext:global", now);
    }
    let snap_backoff = limiter.diagnostics_snapshot(now);
    assert!(snap_backoff.active_backoff_buckets >= 1);
    assert!(snap_backoff.max_retry_after_secs >= 1);

    let cleared = limiter.clear_auth_backoffs();
    assert!(cleared.cleared_buckets >= 1);
    assert_eq!(cleared.cleared_events, 20);
    let snap_after = limiter.diagnostics_snapshot(now);
    assert_eq!(snap_after.active_backoff_buckets, 0);
    assert!(snap_after.events.is_empty());
}

#[tokio::test]
async fn issue_89_unauthorized_401_includes_structured_code_and_fingerprint_prefix_without_token_leak(
) {
    async fn read_json_body(resp: Response) -> serde_json::Value {
        assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);
        let bytes = axum::body::to_bytes(resp.into_body(), 64 * 1024)
            .await
            .unwrap();
        serde_json::from_slice(&bytes).expect("401 body must be valid JSON")
    }

    let state = hg_test_state(45871, RateLimiter::default_policy(), false);
    let active_tokens = state.current_tokens();

    let mut base_headers = HeaderMap::new();
    base_headers.insert(
        axum::http::header::HOST,
        HeaderValue::from_static("127.0.0.1:45871"),
    );

    // 1) Missing Authorization header -> AUTH_HEADER_MISSING + combined 8-char prefix
    let missing_resp =
        *verify_mcp_http_guards_traced_with_query(&state, None, &base_headers, 101).unwrap_err();
    let missing_body = read_json_body(missing_resp).await;
    assert_eq!(missing_body["error"], "missing or invalid bearer token");
    assert_eq!(missing_body["code"], "AUTH_HEADER_MISSING");
    let combined_prefix = missing_body["serverTokenFingerprintPrefix"]
        .as_str()
        .expect("serverTokenFingerprintPrefix");
    assert_eq!(combined_prefix.len(), 8);
    assert!(combined_prefix.chars().all(|c| c.is_ascii_hexdigit()));
    assert_eq!(combined_prefix, &active_tokens.combined_fingerprint()[..8]);

    // 2) Wrong bearer token with ?profile=reviewer -> TOKEN_MISMATCH + reviewer-specific 8-char prefix
    let mut mismatch_headers = base_headers.clone();
    mismatch_headers.insert(
        axum::http::header::AUTHORIZATION,
        HeaderValue::from_static("Bearer completely_wrong_token_xyz"),
    );
    let mismatch_resp = *verify_mcp_http_guards_traced_with_query(
        &state,
        Some("profile=reviewer"),
        &mismatch_headers,
        102,
    )
    .unwrap_err();
    let mismatch_body = read_json_body(mismatch_resp).await;
    assert_eq!(mismatch_body["error"], "missing or invalid bearer token");
    assert_eq!(mismatch_body["code"], "TOKEN_MISMATCH");
    let reviewer_prefix = mismatch_body["serverTokenFingerprintPrefix"]
        .as_str()
        .expect("serverTokenFingerprintPrefix");
    assert_eq!(reviewer_prefix.len(), 8);
    assert_eq!(
        reviewer_prefix,
        crate::mcp_server::antigravity_config::token_fingerprint_prefix(&active_tokens.reviewer)
    );

    // 3) Rotate tokens with 0s grace -> old token immediately rejected as TOKEN_REVOKED
    let old_writer_token = active_tokens.writer_sub.clone();
    let new_tokens = auth::ProfileTokens {
        writer_sub: "new_writer_token_issue_89_001".into(),
        reviewer: "new_reviewer_token_issue_89_002".into(),
        architect: "new_architect_token_issue_89_003".into(),
        full_legacy: "new_full_legacy_token_issue_89_004".into(),
    };
    state.rotate_tokens_in_place(new_tokens.clone(), 0);

    let mut rotated_headers = base_headers.clone();
    rotated_headers.insert(
        axum::http::header::AUTHORIZATION,
        HeaderValue::from_str(&format!("Bearer {old_writer_token}")).unwrap(),
    );
    let revoked_resp = *verify_mcp_http_guards_traced_with_query(
        &state,
        Some("profile=writer-sub"),
        &rotated_headers,
        103,
    )
    .unwrap_err();
    let revoked_body = read_json_body(revoked_resp).await;
    assert_eq!(revoked_body["error"], "missing or invalid bearer token");
    assert_eq!(revoked_body["code"], "TOKEN_REVOKED");
    assert_eq!(
        revoked_body["serverTokenFingerprintPrefix"],
        crate::mcp_server::antigravity_config::token_fingerprint_prefix(&new_tokens.writer_sub)
    );

    // 4) Revoked server state -> TOKEN_REVOKED
    let revoked_state = hg_test_state(45871, RateLimiter::default_policy(), true);
    let srv_revoked_resp =
        *verify_mcp_http_guards_traced_with_query(&revoked_state, None, &base_headers, 104)
            .unwrap_err();
    let srv_revoked_body = read_json_body(srv_revoked_resp).await;
    assert_eq!(srv_revoked_body["error"], "missing or invalid bearer token");
    assert_eq!(srv_revoked_body["code"], "TOKEN_REVOKED");

    // 绝不泄露任何明文 Token
    for body in [
        &missing_body,
        &mismatch_body,
        &revoked_body,
        &srv_revoked_body,
    ] {
        let s = serde_json::to_string(body).unwrap();
        for (_, tok) in active_tokens
            .entries()
            .into_iter()
            .chain(new_tokens.entries())
        {
            assert!(!s.contains(tok), "401 response leaked plaintext token: {s}");
        }
    }
}
