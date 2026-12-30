// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::mcp_server::protocol::{INTERNAL_ERROR, INVALID_PARAMS, PERMISSION_DENIED};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

fn w3b_ctx_with_bound(bound: &str) -> (ToolContext, Arc<SessionRegistry>, String) {
    let sessions = Arc::new(SessionRegistry::new());
    let sid = sessions.create(SessionScope::Project);
    sessions.bind_project(&sid, bound);
    let ctx = ToolContext::for_test()
        .for_caller(SessionScope::Project)
        .for_caller_with_profile(SessionScope::Project, ToolProfile::WriterSub)
        .for_caller_with_session(
            SessionScope::Project,
            ToolProfile::WriterSub,
            Some(sid.clone()),
            Some(Arc::clone(&sessions)),
        );
    (ctx, sessions, sid)
}

#[test]
fn w3b_tool_result_and_option_ctx_ext_cover_all_seven_methods() {
    let ok_val: Result<i32, &str> = Ok(42);
    assert_eq!(ok_val.tool_internal("p").unwrap(), 42);
    assert_eq!(
        ok_val.tool_internal_fmt(format_args!("p={}", 1)).unwrap(),
        42
    );
    assert_eq!(ok_val.tool_invalid("p").unwrap(), 42);

    let err_1: Result<i32, &str> = Err("boom");
    let e1 = err_1.tool_internal("op failed").unwrap_err();
    assert_eq!(e1.code, INTERNAL_ERROR);
    assert_eq!(e1.message, "op failed: boom");

    let err_2: Result<i32, &str> = Err("bad");
    let e2 = err_2
        .tool_internal_fmt(format_args!("task {}", 7))
        .unwrap_err();
    assert_eq!(e2.code, INTERNAL_ERROR);
    assert_eq!(e2.message, "task 7: bad");

    let err_3: Result<i32, &str> = Err("nope");
    let e3 = err_3.tool_invalid("arg").unwrap_err();
    assert_eq!(e3.code, INVALID_PARAMS);
    assert_eq!(e3.message, "arg: nope");

    assert_eq!(Some("v").ok_or_invalid("m").unwrap(), "v");
    assert_eq!(
        Some("v")
            .ok_or_invalid_fmt(format_args!("m={}", 1))
            .unwrap(),
        "v"
    );
    assert_eq!(Some("v").ok_or_internal("m").unwrap(), "v");

    let o1 = Option::<&str>::None.ok_or_invalid("missing").unwrap_err();
    assert_eq!(o1.code, INVALID_PARAMS);
    assert_eq!(o1.message, "missing");

    let o2 = Option::<&str>::None
        .ok_or_invalid_fmt(format_args!("missing `{}`", "k"))
        .unwrap_err();
    assert_eq!(o2.code, INVALID_PARAMS);
    assert_eq!(o2.message, "missing `k`");

    let o3 = Option::<&str>::None
        .ok_or_internal("unavailable")
        .unwrap_err();
    assert_eq!(o3.code, INTERNAL_ERROR);
    assert_eq!(o3.message, "unavailable");
}

#[tokio::test]
async fn w3b_tool_context_accessors_bridge_retry_and_project_path() {
    let empty = ToolContext::for_test();
    assert!(empty.ensure_app_ready().is_err());
    assert!(empty.clone_app().is_none());
    assert!(empty.session_id().is_none());
    assert!(empty.sessions().is_none());
    assert!(empty.trusted_workspaces().is_none());
    assert!(empty.event_emitter().is_err());
    assert!(empty
        .ensure_bound_session_not_drifted_with(|| async { Ok(json!({})) })
        .await
        .is_ok());

    let mut with_emitter = ToolContext::for_test();
    with_emitter.emit_event = Some(Arc::new(|_ev, _val| Ok(())));
    assert!(with_emitter.event_emitter().is_ok());

    #[cfg(windows)]
    let (bound, alias, other) = (
        r"C:\Work\W3bShared",
        r"C:/work/w3bshared/",
        r"C:\Work\W3bOther",
    );
    #[cfg(not(windows))]
    let (bound, alias, other) = ("/work/W3bShared", "/work/W3bShared/", "/work/W3bOther");

    let (ctx, _sessions, _sid) = w3b_ctx_with_bound(bound);
    assert!(ctx.session_id().is_some());
    assert!(ctx.sessions().is_some());

    // Non-drift error surfaces directly
    let err = ctx
        .bridge_query_with(StateQuery::new("chapter-list"), |_| async {
            Err("bridge died".to_string())
        })
        .await
        .unwrap_err();
    assert_eq!(err.code, INTERNAL_ERROR);

    // Retry returns drift error -> PERMISSION_DENIED; retry returns non-drift error -> INTERNAL_ERROR
    for retry_is_drift in [true, false] {
        let attempt = Arc::new(AtomicUsize::new(0));
        let a = Arc::clone(&attempt);
        let e = ctx
            .bridge_query_with(StateQuery::new("chapter-list"), move |_| {
                let n = a.fetch_add(1, Ordering::Relaxed);
                async move {
                    if n == 0 {
                        Err(format!(
                            "{}{alias}",
                            state_bridge::PROJECT_DRIFT_ERROR_PREFIX
                        ))
                    } else if retry_is_drift {
                        Err(format!(
                            "{}{other}",
                            state_bridge::PROJECT_DRIFT_ERROR_PREFIX
                        ))
                    } else {
                        Err("retry boom".to_string())
                    }
                }
            })
            .await
            .unwrap_err();
        assert_eq!(
            e.code,
            if retry_is_drift {
                PERMISSION_DENIED
            } else {
                INTERNAL_ERROR
            }
        );
    }

    // project_path_with: missing field, empty path, verified match, alias match, real drift
    assert!(ctx
        .project_path_with(|| async { Ok(json!({})) })
        .await
        .is_err());
    assert!(ctx
        .project_path_with(|| async { Ok(json!({ "projectPath": "   " })) })
        .await
        .is_err());
    assert_eq!(
        ctx.project_path_with(|| async { Ok(json!({ "projectPath": alias })) })
            .await
            .unwrap(),
        alias
    );
    assert_eq!(
        ctx.project_path_with(|| async { Ok(json!({ "projectPath": other })) })
            .await
            .unwrap_err()
            .code,
        PERMISSION_DENIED
    );
    assert!(ctx
        .ensure_bound_session_not_drifted_with(|| async { Ok(json!({ "projectPath": alias })) })
        .await
        .is_ok());

    // active_gate_root_matches_bound rejects ".."
    assert!(!active_gate_root_matches_bound("/work/../etc"));
    assert!(!active_gate_root_matches_bound("/work/does-not-match"));
}

#[tokio::test]
async fn w3b_run_async_bridge_job_covers_all_statuses_and_timeout() {
    let fast = Duration::from_millis(1);
    let long_wait = Duration::from_millis(200);

    // start: done (with value & without value)
    let done = run_async_bridge_job("t", "s", "p", json!({}), fast, long_wait, |_| async {
        Ok(json!({ "status": "done", "value": { "n": 1 } }))
    })
    .await
    .unwrap();
    assert_eq!(done["n"], 1);
    assert_eq!(
        run_async_bridge_job("t", "s", "p", json!({}), fast, long_wait, |_| async {
            Ok(json!({ "status": "done" }))
        })
        .await
        .unwrap(),
        Value::Null
    );

    // start: failed (with/without error), unknown status, missing/empty jobId
    for resp in [
        json!({ "status": "failed", "error": "boom" }),
        json!({ "status": "failed" }),
        json!({ "status": "weird" }),
        json!({ "status": "running" }),
        json!({ "status": "running", "jobId": "" }),
    ] {
        assert_eq!(
            run_async_bridge_job("t", "s", "p", json!({}), fast, long_wait, move |_| {
                let r = resp.clone();
                async move { Ok(r) }
            })
            .await
            .unwrap_err()
            .code,
            INTERNAL_ERROR
        );
    }

    // poll: running -> done
    let seq = Arc::new(AtomicUsize::new(0));
    let s1 = Arc::clone(&seq);
    let polled_ok = run_async_bridge_job("t", "s", "p", json!({}), fast, long_wait, move |_| {
        let n = s1.fetch_add(1, Ordering::Relaxed);
        async move {
            match n {
                0 => Ok(json!({ "status": "running", "jobId": "j1" })),
                1 => Ok(json!({ "status": "running" })),
                _ => Ok(json!({ "status": "done", "value": 9 })),
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(polled_ok, 9);

    // poll: failed (with/without error), unknown status, timeout
    for poll_resp in [
        json!({ "status": "failed", "error": "pfail" }),
        json!({ "status": "failed" }),
        json!({ "status": "bogus" }),
    ] {
        let c = Arc::new(AtomicUsize::new(0));
        let cc = Arc::clone(&c);
        assert_eq!(
            run_async_bridge_job("t", "s", "p", json!({}), fast, long_wait, move |_| {
                let n = cc.fetch_add(1, Ordering::Relaxed);
                let pr = poll_resp.clone();
                async move {
                    if n == 0 {
                        Ok(json!({ "status": "running", "jobId": "j2" }))
                    } else {
                        Ok(pr)
                    }
                }
            })
            .await
            .unwrap_err()
            .code,
            INTERNAL_ERROR
        );
    }

    let timeout_err = run_async_bridge_job(
        "t",
        "s",
        "p",
        json!({}),
        Duration::from_millis(2),
        Duration::from_millis(10),
        |_| async { Ok(json!({ "status": "running", "jobId": "j-timeout" })) },
    )
    .await
    .unwrap_err();
    assert!(
        timeout_err.message.contains("超时"),
        "{}",
        timeout_err.message
    );
}

#[test]
fn w3b_shared_validators_cover_edge_branches() {
    assert_eq!(validate_outline_filename("ok.md", "t").unwrap(), "ok.md");
    for bad in [
        "",
        ".hidden.md",
        "a..b.md",
        "CON .md",
        "noext.txt",
        "   .md",
    ] {
        assert!(validate_outline_filename(bad, "t").is_err(), "bad={bad}");
    }
    assert_eq!(
        validate_planning_string_array(&json!([" a ", "a", "b"]), "t", "f", 5, 10, true).unwrap(),
        vec!["a".to_string(), "b".to_string()]
    );
    assert!(validate_planning_string_array(&json!("no"), "t", "f", 5, 10, true).is_err());
    assert!(validate_planning_string_array(&json!(["a", "b"]), "t", "f", 1, 10, true).is_err());
    assert!(validate_planning_string_array(&json!([1]), "t", "f", 5, 10, true).is_err());
    assert!(validate_planning_string_array(&json!(["a\nb"]), "t", "f", 5, 10, false).is_ok());

    assert_eq!(
        validate_optional_text_allow_empty(&json!({ "f": "  " }), "t", "f", 10, true).unwrap(),
        Some(String::new())
    );
    assert!(validate_optional_text_allow_empty(&json!({ "f": 1 }), "t", "f", 10, true).is_err());
    assert!(
        validate_optional_text_allow_empty(&json!({ "f": "a\nb" }), "t", "f", 10, true).is_err()
    );
    assert!(
        validate_optional_text_allow_empty(&json!({ "f": "a\0b" }), "t", "f", 10, false).is_err()
    );
    assert!(validate_optional_non_empty_text(&json!({ "f": "  " }), "t", "f", 10, true).is_err());
    assert_eq!(
        validate_optional_non_empty_text(&json!({ "f": " ok " }), "t", "f", 10, true).unwrap(),
        Some("ok".to_string())
    );
    assert_eq!(
        validate_optional_non_empty_text(&json!({}), "t", "f", 10, true).unwrap(),
        None
    );

    assert_eq!(
        validate_positive_u64_array(&json!([3, 1, 3]), "t", "f", 5, 10).unwrap(),
        vec![1, 3]
    );
    assert!(validate_positive_u64_array(&json!("no"), "t", "f", 5, 10).is_err());
    assert!(validate_positive_u64_array(&json!([1, 2]), "t", "f", 1, 10).is_err());
    assert!(validate_positive_u64_array(&json!([0]), "t", "f", 5, 10).is_err());

    assert_eq!(
        optional_finite_f64_in_range(&json!({ "x": -1.5 }), "t", "x", -10.0, 0.0).unwrap(),
        Some(-1.5)
    );
    assert!(optional_finite_f64_in_range(&json!({ "x": 1.0 }), "t", "x", -10.0, 0.0).is_err());
    assert!(validate_sha256_hex(&"A".repeat(64), "t", "h").is_ok());
    assert!(validate_sha256_hex("short", "t", "h").is_err());
    assert!(validate_mechanical_chapter("ch-1.md", "t").is_ok());
    assert!(validate_mechanical_chapter("a/b", "t").is_err());
    assert!(require_str(&json!({ "s": "  " }), "t", "s").is_err());
    assert!(require_str(&json!({}), "t", "s").is_err());
    assert_eq!(
        optional_positive_int(&json!({ "n": 3 }), "t", "n").unwrap(),
        Some(3)
    );
    assert!(optional_positive_int(&json!({ "n": 0 }), "t", "n").is_err());
    assert!(normalize_strict_object_args(&json!({ "a": null }), "t", &["a"], &["a"]).is_err());
    assert_eq!(
        normalize_strict_object_args(&json!({ "a": null }), "t", &["a"], &[])
            .unwrap()
            .len(),
        0
    );
}
