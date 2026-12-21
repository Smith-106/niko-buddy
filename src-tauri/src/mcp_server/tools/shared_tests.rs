use super::*;
use std::sync::Mutex;

fn ctx_with_bound_project(bound: &str) -> (ToolContext, Arc<SessionRegistry>, String) {
    let sessions = Arc::new(SessionRegistry::new());
    let sid = sessions.create(SessionScope::Project);
    sessions.bind_project(&sid, bound);
    let ctx = ToolContext::for_test().for_caller_with_request_context(
        SessionScope::Project,
        ToolProfile::WriterSub,
        Some(sid.clone()),
        Some(Arc::clone(&sessions)),
        None,
    );
    (ctx, sessions, sid)
}

#[tokio::test]
async fn bridge_query_with_uses_single_roundtrip_expected_project_path() {
    let bound = if cfg!(windows) {
        r"C:\Work\NovelSingle"
    } else {
        "/work/NovelSingle"
    };
    let (ctx, _, _) = ctx_with_bound_project(bound);
    let seen = Arc::new(Mutex::new(Vec::<StateQuery>::new()));
    let seen_clone = Arc::clone(&seen);
    let res = ctx
        .bridge_query_with(StateQuery::new("chapter-list"), move |q| {
            seen_clone.lock().unwrap().push(q);
            async { Ok(json!({ "chapters": [] })) }
        })
        .await
        .expect("single roundtrip should succeed");
    assert_eq!(res, json!({ "chapters": [] }));
    let calls = seen.lock().unwrap();
    assert_eq!(calls.len(), 1, "已绑定会话应仅发 1 次状态桥往返");
    assert_eq!(calls[0].op, "chapter-list");
    assert_eq!(calls[0].expected_project_path.as_deref(), Some(bound));
}

#[tokio::test]
async fn bridge_query_with_rejects_drift_and_retries_once_on_same_project_alias() {
    #[cfg(windows)]
    let (bound, alias, other) = (
        r"C:\Work\NovelAlias",
        r"\\?\c:/work/novelalias/",
        r"C:\Work\NovelOther",
    );
    #[cfg(not(windows))]
    let (bound, alias, other) = ("/work/NovelAlias", "/work/NovelAlias/", "/work/NovelOther");

    // 1. 真正项目漂移：直接返回 SESSION_PROJECT_MISMATCH，绝不重试。
    let (ctx_drift, _, _) = ctx_with_bound_project(bound);
    let drift_calls = Arc::new(Mutex::new(0usize));
    let dc = Arc::clone(&drift_calls);
    let err = ctx_drift
        .bridge_query_with(StateQuery::new("chapter-list"), move |_q| {
            *dc.lock().unwrap() += 1;
            let sentinel = format!("{}{other}", state_bridge::PROJECT_DRIFT_ERROR_PREFIX);
            async move { Err(sentinel) }
        })
        .await
        .expect_err("real drift must be rejected");
    assert_eq!(err.code, crate::mcp_server::protocol::PERMISSION_DENIED);
    assert!(
        err.message.contains("SESSION_PROJECT_MISMATCH"),
        "{}",
        err.message
    );
    assert_eq!(*drift_calls.lock().unwrap(), 1);

    // 2. 等价别名路径：验证为同一项目后，改用 active_path 精确重试一次。
    let (ctx_alias, _, _) = ctx_with_bound_project(bound);
    let seen_expected = Arc::new(Mutex::new(Vec::<Option<String>>::new()));
    let se = Arc::clone(&seen_expected);
    let val = ctx_alias
        .bridge_query_with(StateQuery::new("chapter-list"), move |q| {
            let mut guard = se.lock().unwrap();
            let attempt = guard.len();
            guard.push(q.expected_project_path.clone());
            drop(guard);
            async move {
                if attempt == 0 {
                    Err(format!(
                        "{}{alias}",
                        state_bridge::PROJECT_DRIFT_ERROR_PREFIX
                    ))
                } else {
                    Ok(json!({ "ok": true }))
                }
            }
        })
        .await
        .expect("alias retry must succeed");
    assert_eq!(val, json!({ "ok": true }));
    let history = seen_expected.lock().unwrap();
    assert_eq!(history.len(), 2);
    assert_eq!(history[0].as_deref(), Some(bound));
    assert_eq!(history[1].as_deref(), Some(alias));
}

#[tokio::test]
async fn bridge_query_with_exempt_ops_omit_expected_project_path() {
    let (ctx, _, _) = ctx_with_bound_project("/work/NovelExempt");
    let seen = Arc::new(Mutex::new(Vec::<Option<String>>::new()));
    let sc = Arc::clone(&seen);
    let _ = ctx
        .bridge_query_with(StateQuery::new("project"), move |q| {
            sc.lock().unwrap().push(q.expected_project_path);
            async { Ok(json!({ "projectPath": "/work/NovelExempt" })) }
        })
        .await
        .expect("exempt op ok");
    assert_eq!(*seen.lock().unwrap(), vec![None]);
}

#[tokio::test]
async fn pipeline_status_carries_expected_project_path_and_rejects_drift() {
    assert!(!is_project_drift_exempt_op("pipeline-status"));
    let (ctx, _, _) = ctx_with_bound_project("/work/NovelPipeA");
    let seen = Arc::new(Mutex::new(Vec::<Option<String>>::new()));
    let sc = Arc::clone(&seen);
    let ok = ctx
        .bridge_query_with(StateQuery::new("pipeline-status"), move |q| {
            sc.lock().unwrap().push(q.expected_project_path);
            async { Ok(json!({ "status": "running" })) }
        })
        .await
        .expect("matching project should pass");
    assert_eq!(ok["status"], "running");
    assert_eq!(
        *seen.lock().unwrap(),
        vec![Some("/work/NovelPipeA".to_string())]
    );

    let err = ctx
        .bridge_query_with(StateQuery::new("pipeline-status"), |_q| async {
            Err(format!(
                "{}/work/NovelPipeB",
                state_bridge::PROJECT_DRIFT_ERROR_PREFIX
            ))
        })
        .await
        .expect_err("drifted pipeline-status must be rejected");
    assert_eq!(err.code, crate::mcp_server::protocol::PERMISSION_DENIED);
    assert!(err.message.contains("SESSION_PROJECT_MISMATCH"));
}

#[tokio::test]
async fn bridge_query_with_caches_frontend_alias_and_invalidates_on_rebind() {
    #[cfg(windows)]
    let (bound, alias, next_bound) = (
        r"C:\Work\NovelCache",
        r"C:/work/novelcache",
        r"C:\Work\NovelNext",
    );
    #[cfg(not(windows))]
    let (bound, alias, next_bound) = ("/work/NovelCache", "/work/NovelCache/", "/work/NovelNext");

    let (ctx, sessions, sid) = ctx_with_bound_project(bound);

    // 1st call: 命中前端拼写差异，触发 2 次往返并缓存 alias。
    let first_seen = Arc::new(Mutex::new(Vec::<Option<String>>::new()));
    let fs = Arc::clone(&first_seen);
    let v1 = ctx
        .bridge_query_with(StateQuery::new("chapter-list"), move |q| {
            let mut g = fs.lock().unwrap();
            let attempt = g.len();
            g.push(q.expected_project_path.clone());
            drop(g);
            async move {
                if attempt == 0 {
                    Err(format!(
                        "{}{alias}",
                        state_bridge::PROJECT_DRIFT_ERROR_PREFIX
                    ))
                } else {
                    Ok(json!({ "round": 1 }))
                }
            }
        })
        .await
        .expect("first alias retry ok");
    assert_eq!(v1, json!({ "round": 1 }));
    assert_eq!(
        *first_seen.lock().unwrap(),
        vec![Some(bound.to_string()), Some(alias.to_string())]
    );

    // 2nd call: 直接带缓存的 alias，单往返 O(1) 成功。
    let second_seen = Arc::new(Mutex::new(Vec::<Option<String>>::new()));
    let ss = Arc::clone(&second_seen);
    let v2 = ctx
        .bridge_query_with(StateQuery::new("chapter-list"), move |q| {
            ss.lock().unwrap().push(q.expected_project_path.clone());
            async move {
                if q.expected_project_path.as_deref() == Some(alias) {
                    Ok(json!({ "round": 2 }))
                } else {
                    Err(format!(
                        "{}{alias}",
                        state_bridge::PROJECT_DRIFT_ERROR_PREFIX
                    ))
                }
            }
        })
        .await
        .expect("cached alias single roundtrip ok");
    assert_eq!(v2, json!({ "round": 2 }));
    assert_eq!(*second_seen.lock().unwrap(), vec![Some(alias.to_string())]);

    // 切换绑定项目后别名失效，第 3 次调用使用新的绑定路径。
    sessions.bind_project(&sid, next_bound);
    let third_seen = Arc::new(Mutex::new(Vec::<Option<String>>::new()));
    let ts = Arc::clone(&third_seen);
    let v3 = ctx
        .bridge_query_with(StateQuery::new("chapter-list"), move |q| {
            ts.lock().unwrap().push(q.expected_project_path);
            async { Ok(json!({ "round": 3 })) }
        })
        .await
        .expect("rebound project ok");
    assert_eq!(v3, json!({ "round": 3 }));
    assert_eq!(
        *third_seen.lock().unwrap(),
        vec![Some(next_bound.to_string())]
    );
}

#[test]
fn async_bridge_poll_delay_ramps_and_caps_at_poll_interval() {
    let cap = std::time::Duration::from_millis(250);
    assert_eq!(
        async_bridge_poll_delay(0, cap),
        std::time::Duration::from_millis(20)
    );
    assert_eq!(
        async_bridge_poll_delay(1, cap),
        std::time::Duration::from_millis(50)
    );
    assert_eq!(
        async_bridge_poll_delay(2, cap),
        std::time::Duration::from_millis(100)
    );
    assert_eq!(
        async_bridge_poll_delay(3, cap),
        std::time::Duration::from_millis(250)
    );
    assert_eq!(
        async_bridge_poll_delay(10, cap),
        std::time::Duration::from_millis(250)
    );
    let fast_cap = std::time::Duration::from_millis(1);
    assert_eq!(
        async_bridge_poll_delay(0, fast_cap),
        std::time::Duration::from_millis(1)
    );
}

#[test]
fn bug13a_validate_multiline_allows_empty_when_min_chars_is_zero() {
    let empty_ok = validate_multiline_no_nul("", "review.analyze_impact", "before", 0, 1000)
        .expect("empty string must be allowed when min_chars == 0");
    assert_eq!(empty_ok, "");
    assert!(
        validate_multiline_no_nul("", "review.analyze_impact", "after", 1, 1000).is_err(),
        "empty string must still be rejected when min_chars >= 1"
    );
}
