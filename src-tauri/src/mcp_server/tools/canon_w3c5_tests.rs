// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use std::path::PathBuf;
use std::sync::Arc;

use super::*;
use crate::canon::commands::CanonCommandState;
use crate::canon::store::CanonStore;
use crate::canon::types::{CanonEdge, EdgeKind};
use crate::mcp_server::protocol::INTERNAL_ERROR;
use crate::mcp_server::state_bridge::{BridgeOutcome, StateBridgeState};

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "nb-canon-w3c5-{tag}-{}-{}",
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

fn ctx_with_project(project_path: String) -> ToolContext {
    let bridge = StateBridgeState::new();
    let bridge_clone = bridge.clone();
    let mut ctx = ToolContext::for_test();
    ctx.bridge = bridge;
    ctx.emit_event = Some(Arc::new(move |_event, payload| {
        let id = payload["id"].as_str().expect("id").to_string();
        let outcome = match payload["op"].as_str() {
            Some("project") => BridgeOutcome {
                ok: true,
                value: Some(json!({ "projectPath": project_path })),
                error: None,
            },
            other => BridgeOutcome {
                ok: false,
                value: None,
                error: Some(format!("unexpected op: {other:?}")),
            },
        };
        assert!(bridge_clone.resolve(&id, outcome));
        Ok(())
    }));
    ctx
}

#[tokio::test]
async fn w3c5_execute_canon_parsed_helpers_cover_happy_and_error_paths() {
    let tmp = TempDirGuard::new("store");
    let project_id = tmp.0.to_string_lossy().to_string();
    let state = CanonCommandState::default();

    // Seed real CanonStore with one POV-scoped edge
    let store = CanonStore::open(&project_id).await.expect("open store");
    let mut edge = CanonEdge::new(
        "e_w3c5_alice",
        "hero",
        "vault",
        "knows_secret",
        EdgeKind::WorldFact,
    );
    edge.valid_at = Some(1);
    edge.source_chapter = Some(1);
    edge.known_by = vec!["alice".to_string()];
    store.upsert_edge(edge).await.expect("upsert edge");
    drop(store);

    let ctx = ctx_with_project(project_id);

    // 1) canon.query happy path
    let filter = parse_canon_query_filter(&json!({ "filter": { "knownBy": "alice" } })).unwrap();
    let q_val = execute_canon_query_parsed(&ctx, filter, &state)
        .await
        .expect("canon.query ok");
    assert_eq!(q_val["edges"].as_array().map(Vec::len), Some(1));

    // 2) canon.facts_known_by happy path
    let facts_args = parse_canon_facts_known_by_args(&json!({ "pov": "alice" })).unwrap();
    let f_val = execute_canon_facts_known_by_parsed(&ctx, facts_args, &state)
        .await
        .expect("canon.facts_known_by ok");
    assert_eq!(f_val["edges"].as_array().map(Vec::len), Some(1));

    // 3) canon.episodes happy path (0 seeded episodes)
    let ep_args = parse_canon_episodes_args(&json!({ "chapterNumber": 1 })).unwrap();
    let e_val = execute_canon_episodes_parsed(&ctx, ep_args, &state)
        .await
        .expect("canon.episodes ok");
    assert_eq!(e_val["total"], 0);

    // Error paths: project_path bridge failure for all 3 helpers
    let bare = ToolContext::for_test();
    assert_eq!(
        execute_canon_query_parsed(&bare, parse_canon_query_filter(&json!({})).unwrap(), &state)
            .await
            .expect_err("query no app")
            .code,
        INTERNAL_ERROR
    );
    assert_eq!(
        execute_canon_facts_known_by_parsed(
            &bare,
            parse_canon_facts_known_by_args(&json!({ "pov": "alice" })).unwrap(),
            &state,
        )
        .await
        .expect_err("facts no app")
        .code,
        INTERNAL_ERROR
    );
    assert_eq!(
        execute_canon_episodes_parsed(
            &bare,
            parse_canon_episodes_args(&json!({ "chapterNumber": 1 })).unwrap(),
            &state,
        )
        .await
        .expect_err("episodes no app")
        .code,
        INTERNAL_ERROR
    );

    // L38/L60/L80: regular file as project_path causes CanonStore::open to fail in all 3 impls.
    let file_proj = tmp.0.join("not-a-project-dir");
    std::fs::write(&file_proj, b"plain-file").expect("write file project");
    let file_ctx = ctx_with_project(file_proj.to_string_lossy().to_string());
    assert_eq!(
        execute_canon_query_parsed(
            &file_ctx,
            parse_canon_query_filter(&json!({})).unwrap(),
            &state,
        )
        .await
        .expect_err("query file project")
        .code,
        INTERNAL_ERROR
    );
    assert_eq!(
        execute_canon_facts_known_by_parsed(
            &file_ctx,
            parse_canon_facts_known_by_args(&json!({ "pov": "alice" })).unwrap(),
            &state,
        )
        .await
        .expect_err("facts file project")
        .code,
        INTERNAL_ERROR
    );
    assert_eq!(
        execute_canon_episodes_parsed(
            &file_ctx,
            parse_canon_episodes_args(&json!({ "chapterNumber": 1 })).unwrap(),
            &state,
        )
        .await
        .expect_err("episodes file project")
        .code,
        INTERNAL_ERROR
    );
}

#[tokio::test]
async fn w3c9_canon_tools_call_with_canon_state_none_and_some() {
    use crate::canon::backend::{CanonBackendFactory, CanonStorageBackend, InMemoryCanonBackend};
    use crate::mcp_server::registry::McpTool;

    let tmp = TempDirGuard::new("w3c9-call");
    let project_id = tmp.0.to_string_lossy().to_string();

    // 1) canon_state: None -> 三个工具均返回 INTERNAL_ERROR（即使 emit_event 已就绪）。
    let ctx_none = ctx_with_project(project_id.clone());
    assert_eq!(
        CanonQueryTool
            .call(&ctx_none, &json!({ "filter": { "knownBy": "alice" } }))
            .await
            .expect_err("canon.query without canon_state")
            .code,
        INTERNAL_ERROR
    );
    assert_eq!(
        CanonFactsKnownByTool
            .call(&ctx_none, &json!({ "pov": "alice" }))
            .await
            .expect_err("canon.facts_known_by without canon_state")
            .code,
        INTERNAL_ERROR
    );
    assert_eq!(
        CanonEpisodesTool
            .call(&ctx_none, &json!({ "chapterNumber": 1 }))
            .await
            .expect_err("canon.episodes without canon_state")
            .code,
        INTERNAL_ERROR
    );

    // 2) canon_state: Some(with_backend_factory(...)) + emit_event bridge responder -> 端到端成功。
    let backend = Arc::new(InMemoryCanonBackend::new());
    let mut edge = CanonEdge::new(
        "e_w3c9_alice",
        "hero",
        "vault",
        "knows_secret",
        EdgeKind::WorldFact,
    );
    edge.valid_at = Some(1);
    edge.source_chapter = Some(1);
    edge.known_by = vec!["alice".to_string()];
    backend.upsert_edge(edge).await.expect("upsert edge");

    let backend_for_factory = Arc::clone(&backend);
    let factory: CanonBackendFactory = Arc::new(move |_pid| {
        let b = Arc::clone(&backend_for_factory);
        Box::pin(async move { Ok(b as Arc<dyn CanonStorageBackend>) })
    });
    let state = CanonCommandState::with_backend_factory(factory);

    let mut ctx_some = ctx_with_project(project_id);
    ctx_some.canon_state = Some(state);

    let q_val = CanonQueryTool
        .call(&ctx_some, &json!({ "filter": { "knownBy": "alice" } }))
        .await
        .expect("canon.query call ok");
    assert_eq!(q_val["edges"].as_array().map(Vec::len), Some(1));
    assert_eq!(q_val["edges"][0]["id"], "e_w3c9_alice");

    let f_val = CanonFactsKnownByTool
        .call(&ctx_some, &json!({ "pov": "alice" }))
        .await
        .expect("canon.facts_known_by call ok");
    assert_eq!(f_val["edges"].as_array().map(Vec::len), Some(1));
    assert_eq!(f_val["edges"][0]["id"], "e_w3c9_alice");

    let e_val = CanonEpisodesTool
        .call(&ctx_some, &json!({ "chapterNumber": 1 }))
        .await
        .expect("canon.episodes call ok");
    assert_eq!(e_val["total"], 0);
}
