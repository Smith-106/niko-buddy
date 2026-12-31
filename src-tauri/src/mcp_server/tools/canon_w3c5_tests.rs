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

#[test]
fn d01_canon_all_tools_metadata_scopes_and_schemas() {
    use crate::mcp_server::registry::McpTool;
    use crate::mcp_server::session::SessionScope;

    let read_tools: [&dyn McpTool; 3] =
        [&CanonQueryTool, &CanonFactsKnownByTool, &CanonEpisodesTool];
    for tool in read_tools {
        assert!(!tool.name().is_empty());
        assert!(!tool.description().is_empty());
        assert_eq!(tool.required_scope(), SessionScope::Read);
        assert_eq!(tool.input_schema()["type"], json!("object"));
        assert_eq!(tool.input_schema()["additionalProperties"], json!(false));
    }

    let write_tools: [(&dyn McpTool, &str, &str); 3] = [
        (&CanonIngestEpisodeTool, "canon.ingest_episode", "episode"),
        (
            &CanonUpsertEntitiesTool,
            "canon.upsert_entities",
            "entities",
        ),
        (&CanonSupersedeEdgesTool, "canon.supersede_edges", "request"),
    ];
    for (tool, expected_name, req_key) in write_tools {
        assert_eq!(tool.name(), expected_name);
        assert!(!tool.description().is_empty());
        assert_eq!(tool.required_scope(), SessionScope::Full);
        let schema = tool.input_schema();
        assert_eq!(schema["type"], json!("object"));
        assert_eq!(schema["additionalProperties"], json!(false));
        assert!(schema["properties"][req_key].is_object());
        assert!(schema["properties"]["leaseHolder"].is_object());
        assert!(schema["properties"]["leaseEtag"].is_object());
    }
}

#[test]
fn d01_canon_read_parsers_boundary_and_null_handling() {
    use crate::mcp_server::protocol::INVALID_PARAMS;

    // 1) parse_canon_query_filter with full CanonEdgeFilter fields (snake_case serde)
    let full_filter = parse_canon_query_filter(&json!({
        "filter": {
            "known_by": "alice",
            "valid_at_chapter": 12,
            "include_invalidated": true,
            "max_recorded_revision": 5,
            "edge_kinds": ["world_fact", "hook"],
            "modalities": ["assertive", "belief"],
            "predicates": ["knows_secret"],
            "entity_ids": ["hero", "vault"],
            "archived": false,
            "limit": 25,
            "offset": 5
        }
    }))
    .expect("full CanonEdgeFilter must parse");
    assert_eq!(full_filter.known_by.as_deref(), Some("alice"));
    assert_eq!(full_filter.valid_at_chapter, Some(12));
    assert_eq!(full_filter.include_invalidated, Some(true));
    assert_eq!(full_filter.max_recorded_revision, Some(5));
    assert_eq!(full_filter.limit, Some(25));
    assert_eq!(full_filter.offset, Some(5));

    // 2) parse_canon_facts_known_by_args: explicit optional nulls & exact upper bounds
    let max_pov = "a".repeat(CANON_POV_MAX_CHARS);
    let parsed_bounds = parse_canon_facts_known_by_args(&json!({
        "pov": max_pov,
        "atChapter": CANON_READ_MAX_CHAPTER,
        "includeInvalidated": null,
        "offset": CANON_READ_MAX_OFFSET,
        "limit": CANON_READ_MAX_LIMIT
    }))
    .expect("exact upper bounds must pass");
    assert_eq!(
        parsed_bounds.at_chapter,
        Some(CANON_READ_MAX_CHAPTER as i32)
    );
    assert_eq!(parsed_bounds.include_invalidated, None);
    assert_eq!(parsed_bounds.offset, Some(CANON_READ_MAX_OFFSET as usize));
    assert_eq!(parsed_bounds.limit, Some(CANON_READ_MAX_LIMIT as usize));

    let too_long_pov = "a".repeat(CANON_POV_MAX_CHARS + 1);
    for bad in [
        json!("not-an-object"),
        json!([]),
        json!({ "pov": too_long_pov }),
        json!({ "pov": "alice", "atChapter": CANON_READ_MAX_CHAPTER + 1 }),
        json!({ "pov": "alice", "atChapter": -1 }),
        json!({ "pov": "alice", "offset": CANON_READ_MAX_OFFSET + 1 }),
        json!({ "pov": "alice", "limit": CANON_READ_MAX_LIMIT + 1 }),
    ] {
        assert_eq!(
            parse_canon_facts_known_by_args(&bad).unwrap_err().code,
            INVALID_PARAMS,
            "bad={bad}"
        );
    }

    // 3) parse_canon_episodes_args: explicit optional nulls & exact upper bounds
    let ep_bounds = parse_canon_episodes_args(&json!({
        "chapterNumber": CANON_READ_MAX_CHAPTER,
        "offset": null,
        "limit": null
    }))
    .expect("episodes bounds with explicit nulls must pass");
    assert_eq!(ep_bounds.chapter_number, CANON_READ_MAX_CHAPTER as i32);
    assert_eq!(ep_bounds.offset, None);
    assert_eq!(ep_bounds.limit, Some(CANON_READ_DEFAULT_LIMIT));

    for bad in [
        json!("not-an-object"),
        json!([]),
        json!({ "chapterNumber": -5 }),
        json!({ "chapterNumber": 1, "offset": CANON_READ_MAX_OFFSET + 1 }),
        json!({ "chapterNumber": 1, "limit": 0 }),
        json!({ "chapterNumber": 1, "limit": CANON_READ_MAX_LIMIT + 1 }),
    ] {
        assert_eq!(
            parse_canon_episodes_args(&bad).unwrap_err().code,
            INVALID_PARAMS,
            "bad={bad}"
        );
    }
}

#[tokio::test]
async fn d01_canon_write_tools_end_to_end_happy_paths_and_audit_trail() {
    use crate::canon::backend::{CanonBackendFactory, CanonStorageBackend, InMemoryCanonBackend};
    use crate::mcp_server::registry::McpTool;

    let tmp = TempDirGuard::new("d01-canon-write-ok");
    let project_id = tmp.0.to_string_lossy().to_string();

    let backend = Arc::new(InMemoryCanonBackend::new());
    let backend_for_factory = Arc::clone(&backend);
    let factory: CanonBackendFactory = Arc::new(move |_pid| {
        let b = Arc::clone(&backend_for_factory);
        Box::pin(async move { Ok(b as Arc<dyn CanonStorageBackend>) })
    });

    let mut ctx = ctx_with_project(project_id);
    ctx.canon_state = Some(CanonCommandState::with_backend_factory(factory));

    // 1) canon.upsert_entities happy path (with lease params)
    let up_out = CanonUpsertEntitiesTool
        .call(
            &ctx,
            &json!({
                "entities": [
                    {
                        "id": "ent_alice",
                        "type": "character",
                        "canonical_name": "爱丽丝",
                        "first_seen_chapter": 1
                    },
                    {
                        "id": "ent_vault",
                        "type": "location",
                        "canonical_name": "秘库",
                        "first_seen_chapter": 1
                    }
                ],
                "leaseHolder": "writer-1",
                "leaseEtag": "etag-1"
            }),
        )
        .await
        .expect("canon.upsert_entities ok");
    assert_eq!(up_out["upserted"], json!(2));
    assert!(up_out["max_revision"].as_u64().unwrap_or(0) >= 1);

    // 2) canon.ingest_episode happy path + idempotent duplicate skip + canon.episodes read-back
    let ep_args = json!({
        "episode": {
            "id": "ep_ch3_1",
            "chapter_number": 3,
            "entity_id": "ent_alice",
            "summary": "爱丽丝推开秘库大门",
            "digest": "sha256:d01_ep_ch3"
        }
    });
    let ing_first = CanonIngestEpisodeTool
        .call(&ctx, &ep_args)
        .await
        .expect("first ingest ok");
    assert_eq!(ing_first["inserted"], json!(true));

    let ing_dup = CanonIngestEpisodeTool
        .call(&ctx, &ep_args)
        .await
        .expect("duplicate ingest ok");
    assert_eq!(ing_dup["inserted"], json!(false));

    let ep_read = CanonEpisodesTool
        .call(
            &ctx,
            &json!({ "chapterNumber": 3, "offset": 0, "limit": 10 }),
        )
        .await
        .expect("canon.episodes read-back ok");
    assert_eq!(ep_read["total"], json!(1));

    // 3) canon.supersede_edges: omitted caused_by -> default, blank caused_by -> default, explicit caused_by
    let mut edge_v1 = CanonEdge::new(
        "e_d01_v1",
        "ent_alice",
        "ent_vault",
        "knows_location",
        EdgeKind::WorldFact,
    );
    edge_v1.valid_at = Some(1);
    edge_v1.source_chapter = Some(1);
    edge_v1.known_by = vec!["ent_alice".to_string()];

    let sup1 = CanonSupersedeEdgesTool
        .call(
            &ctx,
            &json!({
                "request": {
                    "old_edge_ids": [],
                    "cap_chapter": 1,
                    "new_edges": [serde_json::to_value(&edge_v1).expect("edge_v1 json")]
                }
            }),
        )
        .await
        .expect("supersede insert v1 ok");
    assert_eq!(sup1["result"]["inserted"], json!(1));

    let mut edge_v2 = CanonEdge::new(
        "e_d01_v2",
        "ent_alice",
        "ent_vault",
        "controls_vault",
        EdgeKind::WorldFact,
    );
    edge_v2.valid_at = Some(3);
    edge_v2.source_chapter = Some(3);
    edge_v2.known_by = vec!["ent_alice".to_string()];

    let sup2 = CanonSupersedeEdgesTool
        .call(
            &ctx,
            &json!({
                "request": {
                    "old_edge_ids": ["e_d01_v1"],
                    "cap_chapter": 3,
                    "new_edges": [serde_json::to_value(&edge_v2).expect("edge_v2 json")],
                    "caused_by": "   "
                }
            }),
        )
        .await
        .expect("supersede cap v1 -> v2 ok");
    assert_eq!(sup2["result"]["capped"], json!(1));
    assert_eq!(sup2["result"]["inserted"], json!(1));

    let sup3 = CanonSupersedeEdgesTool
        .call(
            &ctx,
            &json!({
                "request": {
                    "old_edge_ids": [],
                    "cap_chapter": 4,
                    "new_edges": [],
                    "caused_by": "editorial-review"
                }
            }),
        )
        .await
        .expect("supersede explicit caused_by ok");
    assert_eq!(sup3["result"]["inserted"], json!(0));

    // Read-back via canon.facts_known_by & canon.query
    let known = CanonFactsKnownByTool
        .call(
            &ctx,
            &json!({
                "pov": "ent_alice",
                "atChapter": 3,
                "includeInvalidated": true,
                "offset": 0,
                "limit": 10
            }),
        )
        .await
        .expect("facts_known_by read-back ok");
    assert!(known["edges"].as_array().is_some_and(|arr| !arr.is_empty()));

    // Verify C-008 audit entries for all 3 write tools
    let audit_path = tmp
        .0
        .join(".novel")
        .join("audit")
        .join("external-writes.jsonl");
    let audit_text = std::fs::read_to_string(&audit_path).expect("canon audit written");
    for tool_name in [
        "canon.upsert_entities",
        "canon.ingest_episode",
        "canon.supersede_edges",
    ] {
        assert!(
            audit_text.contains(&format!("\"tool\":\"{tool_name}\"")),
            "missing audit tool `{tool_name}`"
        );
    }
    assert!(audit_text.contains("\"kind\":\"canon_write_intent\""));
    assert!(audit_text.contains("\"kind\":\"canon_write\""));
}

#[tokio::test]
async fn d01_canon_write_tools_error_and_validation_branches() {
    use crate::canon::backend::{CanonBackendFactory, CanonStorageBackend, InMemoryCanonBackend};
    use crate::mcp_server::protocol::INVALID_PARAMS;
    use crate::mcp_server::registry::McpTool;

    let tmp = TempDirGuard::new("d01-canon-write-err");
    let valid_proj = tmp.0.to_string_lossy().to_string();
    let missing_proj = tmp
        .0
        .join("does-not-exist-subdir")
        .to_string_lossy()
        .to_string();

    let ok_backend = Arc::new(InMemoryCanonBackend::new());
    let ok_factory: CanonBackendFactory = Arc::new(move |_pid| {
        let b = Arc::clone(&ok_backend);
        Box::pin(async move { Ok(b as Arc<dyn CanonStorageBackend>) })
    });
    let fail_factory: CanonBackendFactory =
        Arc::new(|_pid| Box::pin(async { Err("mock canon backend failure".to_string()) }));

    let bare = ToolContext::for_test();

    // 1) Validation errors (INVALID_PARAMS)
    for bad in [
        json!([]),
        json!({}),
        json!({ "episode": null }),
        json!({ "episode": { "id": "x" }, "extra": 1 }),
        json!({ "episode": "bad" }),
    ] {
        assert_eq!(
            CanonIngestEpisodeTool
                .call(&bare, &bad)
                .await
                .unwrap_err()
                .code,
            INVALID_PARAMS,
            "ingest bad={bad}"
        );
    }

    let over_200: Vec<Value> = (0..201)
        .map(|i| {
            json!({
                "id": format!("e_{i}"),
                "type": "character",
                "canonical_name": format!("角色{i}"),
                "first_seen_chapter": 1
            })
        })
        .collect();
    for bad in [
        json!([]),
        json!({}),
        json!({ "entities": null }),
        json!({ "entities": [] }),
        json!({ "entities": over_200 }),
        json!({ "entities": "bad" }),
        json!({ "entities": [{ "id": "only_id" }] }),
        json!({ "entities": [], "extra": 1 }),
    ] {
        assert_eq!(
            CanonUpsertEntitiesTool
                .call(&bare, &bad)
                .await
                .unwrap_err()
                .code,
            INVALID_PARAMS,
            "upsert bad={bad}"
        );
    }

    for bad in [
        json!([]),
        json!({}),
        json!({ "request": null }),
        json!({ "request": "bad" }),
        json!({ "request": { "old_edge_ids": [], "cap_chapter": 1, "new_edges": [] }, "extra": 1 }),
    ] {
        assert_eq!(
            CanonSupersedeEdgesTool
                .call(&bare, &bad)
                .await
                .unwrap_err()
                .code,
            INVALID_PARAMS,
            "supersede bad={bad}"
        );
    }

    let valid_ep = json!({
        "episode": {
            "id": "ep_err_1",
            "chapter_number": 1,
            "entity_id": "hero",
            "digest": "sha256:err"
        }
    });
    let valid_ent = json!({
        "entities": [{
            "id": "hero",
            "type": "character",
            "canonical_name": "林澈",
            "first_seen_chapter": 1
        }]
    });
    let valid_sup = json!({
        "request": {
            "old_edge_ids": [],
            "cap_chapter": 1,
            "new_edges": []
        }
    });

    // 2) Missing canon_state -> INTERNAL_ERROR
    assert_eq!(
        CanonIngestEpisodeTool
            .call(&bare, &valid_ep)
            .await
            .unwrap_err()
            .code,
        INTERNAL_ERROR
    );
    assert_eq!(
        CanonUpsertEntitiesTool
            .call(&bare, &valid_ent)
            .await
            .unwrap_err()
            .code,
        INTERNAL_ERROR
    );
    assert_eq!(
        CanonSupersedeEdgesTool
            .call(&bare, &valid_sup)
            .await
            .unwrap_err()
            .code,
        INTERNAL_ERROR
    );

    // 3) canon_state present, missing emit_event (project_path fails) -> INTERNAL_ERROR
    let mut ctx_no_emitter = ToolContext::for_test();
    ctx_no_emitter.canon_state = Some(CanonCommandState::with_backend_factory(Arc::clone(
        &ok_factory,
    )));
    assert_eq!(
        CanonIngestEpisodeTool
            .call(&ctx_no_emitter, &valid_ep)
            .await
            .unwrap_err()
            .code,
        INTERNAL_ERROR
    );
    assert_eq!(
        CanonUpsertEntitiesTool
            .call(&ctx_no_emitter, &valid_ent)
            .await
            .unwrap_err()
            .code,
        INTERNAL_ERROR
    );
    assert_eq!(
        CanonSupersedeEdgesTool
            .call(&ctx_no_emitter, &valid_sup)
            .await
            .unwrap_err()
            .code,
        INTERNAL_ERROR
    );

    // 4) Non-existent project_path causes pre-audit canonical_project failure -> INTERNAL_ERROR
    let mut ctx_missing_dir = ctx_with_project(missing_proj);
    ctx_missing_dir.canon_state = Some(CanonCommandState::with_backend_factory(ok_factory));
    assert_eq!(
        CanonIngestEpisodeTool
            .call(&ctx_missing_dir, &valid_ep)
            .await
            .unwrap_err()
            .code,
        INTERNAL_ERROR
    );
    assert_eq!(
        CanonUpsertEntitiesTool
            .call(&ctx_missing_dir, &valid_ent)
            .await
            .unwrap_err()
            .code,
        INTERNAL_ERROR
    );
    assert_eq!(
        CanonSupersedeEdgesTool
            .call(&ctx_missing_dir, &valid_sup)
            .await
            .unwrap_err()
            .code,
        INTERNAL_ERROR
    );

    // 5) Pre-audit succeeds, backend factory fails -> INTERNAL_ERROR
    let mut ctx_fail_backend = ctx_with_project(valid_proj);
    ctx_fail_backend.canon_state = Some(CanonCommandState::with_backend_factory(fail_factory));
    assert_eq!(
        CanonIngestEpisodeTool
            .call(&ctx_fail_backend, &valid_ep)
            .await
            .unwrap_err()
            .code,
        INTERNAL_ERROR
    );
    assert_eq!(
        CanonUpsertEntitiesTool
            .call(&ctx_fail_backend, &valid_ent)
            .await
            .unwrap_err()
            .code,
        INTERNAL_ERROR
    );
    assert_eq!(
        CanonSupersedeEdgesTool
            .call(&ctx_fail_backend, &valid_sup)
            .await
            .unwrap_err()
            .code,
        INTERNAL_ERROR
    );
}
