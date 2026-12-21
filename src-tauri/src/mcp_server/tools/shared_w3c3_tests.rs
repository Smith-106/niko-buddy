// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::mcp_server::protocol::INTERNAL_ERROR;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

fn w3c3_bound_ctx(bound: &str) -> (ToolContext, Arc<SessionRegistry>, String) {
    let sessions = Arc::new(SessionRegistry::new());
    let sid = sessions.create(SessionScope::Project);
    sessions.bind_project(&sid, bound);
    let ctx = ToolContext::for_test().for_caller_with_session(
        SessionScope::Project,
        ToolProfile::WriterSub,
        Some(sid.clone()),
        Some(Arc::clone(&sessions)),
    );
    (ctx, sessions, sid)
}

#[tokio::test]
async fn w3c3_ensure_bound_session_not_drifted_skips_fetch_when_unbound() {
    let called = Arc::new(AtomicBool::new(false));
    let c1 = Arc::clone(&called);
    ToolContext::for_test()
        .ensure_bound_session_not_drifted_with(move || {
            c1.store(true, Ordering::SeqCst);
            async { Ok(json!({ "projectPath": "/tmp/unused" })) }
        })
        .await
        .expect("no session skips fetch");
    assert!(!called.load(Ordering::SeqCst));

    let sessions = Arc::new(SessionRegistry::new());
    let sid = sessions.create(SessionScope::Project);
    let unbound_ctx = ToolContext::for_test().for_caller_with_session(
        SessionScope::Project,
        ToolProfile::WriterSub,
        Some(sid),
        Some(sessions),
    );
    let c2 = Arc::clone(&called);
    unbound_ctx
        .ensure_bound_session_not_drifted_with(move || {
            c2.store(true, Ordering::SeqCst);
            async { Ok(json!({ "projectPath": "/tmp/unused" })) }
        })
        .await
        .expect("unbound session skips fetch");
    assert!(!called.load(Ordering::SeqCst));

    let bound = if cfg!(windows) {
        r"C:\Work\W3c3Bound"
    } else {
        "/work/W3c3Bound"
    };
    let (bound_ctx, _, _) = w3c3_bound_ctx(bound);
    let c3 = Arc::clone(&called);
    bound_ctx
        .ensure_bound_session_not_drifted_with(move || {
            c3.store(true, Ordering::SeqCst);
            async move { Ok(json!({ "projectPath": bound })) }
        })
        .await
        .expect("matching bound project succeeds");
    assert!(called.load(Ordering::SeqCst));
}

#[tokio::test]
async fn w3c3_run_async_bridge_job_propagates_poll_and_start_errors() {
    let fast = Duration::from_millis(1);
    let wait = Duration::from_millis(200);

    let start_err = run_async_bridge_job("t", "s", "p", json!({}), fast, wait, |_q| async {
        Err(ToolError::internal("start boom"))
    })
    .await
    .expect_err("start error must propagate");
    assert_eq!(start_err.code, INTERNAL_ERROR);
    assert!(start_err.message.contains("start boom"));

    let step = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let s = Arc::clone(&step);
    let poll_err = run_async_bridge_job("t", "s", "p", json!({}), fast, wait, move |_q| {
        let n = s.fetch_add(1, Ordering::SeqCst);
        async move {
            if n == 0 {
                Ok(json!({ "status": "running", "jobId": "job-poll-err" }))
            } else {
                Err(ToolError::internal("poll network lost"))
            }
        }
    })
    .await
    .expect_err("poll error must propagate");
    assert_eq!(poll_err.code, INTERNAL_ERROR);
    assert!(poll_err.message.contains("poll network lost"));
}

#[tokio::test]
async fn w3c3_bridge_query_and_project_path_dyn_unbound_and_filename_edges() {
    let empty = ToolContext::for_test();
    let res = empty
        .bridge_query_with(StateQuery::new("chapter-list"), |q| async move {
            assert!(q.expected_project_path.is_none());
            Ok(json!({ "ok": true }))
        })
        .await
        .expect("unbound bridge query ok");
    assert_eq!(res["ok"], true);

    let dir = std::env::temp_dir().join(format!(
        "nb-shared-w3c3-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).expect("mkdir");
    let canon = crate::mcp_server::trusted_workspaces::strip_verbatim_prefix(
        &std::fs::canonicalize(&dir).expect("canon"),
    );
    let canon_str = canon.to_string_lossy().into_owned();
    let got = empty
        .project_path_with({
            let p = canon_str.clone();
            || async move { Ok(json!({ "projectPath": p })) }
        })
        .await
        .expect("unbound project_path ok");
    assert_eq!(got, canon_str);
    let _ = std::fs::remove_dir_all(&dir);

    assert_eq!(
        validate_outline_filename("Chapter-01.MD", "outline.write").unwrap(),
        "Chapter-01.MD"
    );
    assert!(validate_outline_filename("a..md", "outline.write").is_err());
    assert!(validate_outline_filename(" .md", "outline.write").is_err());
}
