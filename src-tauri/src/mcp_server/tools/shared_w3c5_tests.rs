// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use std::sync::atomic::{AtomicUsize, Ordering};

struct TempDirGuard(std::path::PathBuf);

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "nb-shared-w3c5-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("mkdir");
        Self(dir)
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[tokio::test]
async fn w3c5_bridge_query_and_project_path_cache_alias_for_same_canonical_dir() {
    let tmp = TempDirGuard::new("alias");
    let canon = crate::mcp_server::trusted_workspaces::strip_verbatim_prefix(
        &std::fs::canonicalize(&tmp.0).expect("canon"),
    );
    let canon_str = canon.to_string_lossy().into_owned();
    let alias = if cfg!(windows) {
        format!("{}/", canon_str.replace('\\', "/"))
    } else {
        format!("{canon_str}/")
    };

    let sessions = Arc::new(SessionRegistry::new());
    let sid = sessions.create(SessionScope::Project);
    sessions.bind_project(&sid, &canon_str);
    let ctx = ToolContext::for_test().for_caller_with_session(
        SessionScope::Project,
        ToolProfile::WriterSub,
        Some(sid.clone()),
        Some(Arc::clone(&sessions)),
    );

    // 1) project_path_with with aliased path caches frontend alias (L347-350)
    let alias_for_proj = alias.clone();
    let got = ctx
        .project_path_with(|| async move { Ok(json!({ "projectPath": alias_for_proj })) })
        .await
        .expect("alias matches same project");
    assert_eq!(got, alias);

    // 2) bridge_query_with recovers from PROJECT_DRIFT_ERROR_PREFIX when alias refers to same dir (L268-269)
    let calls = Arc::new(AtomicUsize::new(0));
    let calls_ref = Arc::clone(&calls);
    let alias_for_drift = alias.clone();
    let res = ctx
        .bridge_query_with(StateQuery::new("chapter-list"), move |_q| {
            let n = calls_ref.fetch_add(1, Ordering::SeqCst);
            let drift_msg = format!(
                "{}{}",
                state_bridge::PROJECT_DRIFT_ERROR_PREFIX,
                alias_for_drift
            );
            async move {
                if n == 0 {
                    Err(drift_msg)
                } else {
                    Ok(json!({ "retried": true }))
                }
            }
        })
        .await
        .expect("alias drift retries cleanly");
    assert_eq!(res["retried"], true);
    assert_eq!(calls.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn w3c5_active_gate_root_matches_bound_rejects_traversal_and_unset_cache() {
    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    assert!(!active_gate_root_matches_bound("/tmp/../etc"));
    // Without mutating global state, verify unset/unmatched paths return false safely.
    assert!(!active_gate_root_matches_bound(
        "/nonexistent-w3c5-bound-path-check"
    ));
}

#[tokio::test]
async fn w3c10_active_gate_root_and_project_path_fast_match() {
    struct RestoreGateRoot(Option<std::path::PathBuf>);
    impl Drop for RestoreGateRoot {
        fn drop(&mut self) {
            if let Some(prev) = self.0.take() {
                crate::agent_gate::set_gate_project_root(prev);
            }
        }
    }

    let _serial = crate::tauri_test_harness::global_test_serial_async().await;
    let _restore = RestoreGateRoot(crate::agent_gate::active_gate_project_root());
    let tmp = TempDirGuard::new("w3c10-gate-root");

    // 1) Nonexistent directory sets canon_resolved == false -> must not fast-match (L383-384).
    let missing = tmp.0.join("does-not-exist-w3c10");
    crate::agent_gate::set_gate_project_root(missing.clone());
    assert!(!active_gate_root_matches_bound(&missing.to_string_lossy()));

    // 2) Existing canonicalized dir sets canon_resolved == true -> project_path_with hits fast_match (L333-334).
    let canon = crate::mcp_server::trusted_workspaces::strip_verbatim_prefix(
        &std::fs::canonicalize(&tmp.0).expect("canon"),
    );
    let canon_str = canon.to_string_lossy().into_owned();
    crate::agent_gate::set_gate_project_root(canon.clone());

    let sessions = Arc::new(SessionRegistry::new());
    let sid = sessions.create(SessionScope::Project);
    sessions.bind_project(&sid, &canon_str);
    let ctx = ToolContext::for_test().for_caller_with_session(
        SessionScope::Project,
        ToolProfile::WriterSub,
        Some(sid),
        Some(sessions),
    );
    let canon_for_proj = canon_str.clone();
    let got = ctx
        .project_path_with(|| async move { Ok(json!({ "projectPath": canon_for_proj })) })
        .await
        .expect("fast_match should accept canonicalized active gate root");
    assert_eq!(got, canon_str);
}
