// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use super::*;
use crate::mcp_server::protocol::INVALID_PARAMS;

#[test]
fn def_w2_061_director_advance_rejects_non_string_brief() {
    for bad in [json!(42), json!(false), json!(["a"]), json!({"k": "v"})] {
        let err = build_director_advance_params(&json!({ "brief": bad }))
            .expect_err("non-string brief must fail");
        assert_eq!(err.code, INVALID_PARAMS);
        assert!(err.message.contains("`brief`"), "{}", err.message);
    }

    let absent = build_director_advance_params(&json!({})).expect("absent brief ok");
    assert!(absent.get("brief").is_none());

    let null_val = build_director_advance_params(&json!({ "brief": null })).expect("null brief ok");
    assert!(null_val.get("brief").is_none());

    let valid =
        build_director_advance_params(&json!({ "brief": "暗黑权谋" })).expect("string brief ok");
    assert_eq!(valid["brief"], json!("暗黑权谋"));
}

use crate::mcp_server::registry::McpTool;
use crate::mcp_server::session::SessionScope;
use crate::mcp_server::state_bridge::BridgeOutcome;

fn wm_mock_bridge_ctx<F>(handler: F) -> ToolContext
where
    F: Fn(&str, &Value) -> Result<Value, String> + Send + Sync + 'static,
{
    let mut ctx = ToolContext::for_test();
    let bridge = ctx.bridge.clone();
    ctx.emit_event = Some(std::sync::Arc::new(move |_event, payload| {
        let id = payload["id"].as_str().unwrap_or_default();
        let op = payload["op"].as_str().unwrap_or_default();
        let outcome = match handler(op, &payload) {
            Ok(v) => BridgeOutcome {
                ok: true,
                value: Some(v),
                error: None,
            },
            Err(e) => BridgeOutcome {
                ok: false,
                value: None,
                error: Some(e),
            },
        };
        bridge.resolve(id, outcome);
        Ok(())
    }));
    ctx
}

#[tokio::test]
async fn coverage_outline_and_director_tools_metadata_and_calls() {
    for tool in [
        &DirectorAdvanceTool as &dyn McpTool,
        &OutlineGenerateTool,
        &OutlineWriteTool,
        &CharacterUpsertTool,
        &DirectorUpsertWorldTool,
        &DirectorCommitPhaseTool,
    ] {
        assert!(!tool.name().is_empty());
        assert!(!tool.description().is_empty());
        assert_eq!(tool.input_schema()["type"], "object");
        assert_eq!(tool.required_scope(), SessionScope::Project);
    }

    let ctx =
        wm_mock_bridge_ctx(|op, _payload| Ok(json!({ "op": op, "taskId": "t-1", "stage": "ok" })));

    assert_eq!(
        DirectorAdvanceTool
            .call(
                &ctx,
                &json!({ "maxPhases": 2, "brief": "dark", "targetVolumes": 5 })
            )
            .await
            .unwrap()["taskId"],
        "t-1"
    );
    assert_eq!(
        OutlineGenerateTool
            .call(&ctx, &json!({ "prompt": "epic", "multiAgent": true }))
            .await
            .unwrap()["taskId"],
        "t-1"
    );
    assert_eq!(
        OutlineWriteTool
            .call(
                &ctx,
                &json!({ "filename": "main.md", "content": "# outline", "syncModel": false })
            )
            .await
            .unwrap()["op"],
        "outline-write"
    );
    assert_eq!(
        CharacterUpsertTool
            .call(
                &ctx,
                &json!({ "name": "Lin", "role": "protagonist", "desire": "win", "flaw": "pride" })
            )
            .await
            .unwrap()["op"],
        "character-upsert"
    );
    assert_eq!(
        DirectorUpsertWorldTool
            .call(
                &ctx,
                &json!({
                    "worldType": "xianxia",
                    "mode": "merge",
                    "layers": { "axioms": ["qi exists"], "history": null },
                    "crossRefs": [{ "from": "axioms", "to": "magicSystem", "term": "qi" }],
                    "deriveFromEntities": true,
                    "fillMissingRequired": true
                })
            )
            .await
            .unwrap()["op"],
        "director-upsert-world"
    );
    assert_eq!(
        DirectorCommitPhaseTool
            .call(
                &ctx,
                &json!({
                    "idea": { "title": "T", "genre": "G", "coreConflict": "C" },
                    "expectedPhase": "idea",
                    "retryIfFailed": true,
                    "persistOnBlocked": false
                })
            )
            .await
            .unwrap()["op"],
        "director-commit-phase"
    );

    // Invalid multiAgent and character role
    assert_eq!(
        OutlineGenerateTool
            .call(&ctx, &json!({ "prompt": "epic", "multiAgent": "yes" }))
            .await
            .unwrap_err()
            .code,
        INVALID_PARAMS
    );
    assert_eq!(
        CharacterUpsertTool
            .call(
                &ctx,
                &json!({ "name": "Lin", "role": "npc", "desire": "x", "flaw": "y" })
            )
            .await
            .unwrap_err()
            .code,
        INVALID_PARAMS
    );
}

#[test]
fn coverage_outline_and_director_query_validation_errors() {
    // director.advance bounds
    assert!(build_director_advance_params(&json!({ "maxPhases": 5 })).is_err());
    assert!(build_director_advance_params(&json!({ "targetVolumes": 31 })).is_err());

    // outline.write validation
    assert!(build_outline_write_query(&json!({ "content": "x" })).is_err());
    assert!(build_outline_write_query(&json!({ "filename": "a.md", "content": "   " })).is_err());
    assert!(build_outline_write_query(&json!({
        "filename": "a.md",
        "content": "x".repeat(OUTLINE_WRITE_MAX_CONTENT_CHARS + 1)
    }))
    .is_err());
    assert!(build_outline_write_query(&json!({ "filename": "bad.txt", "content": "ok" })).is_err());

    // director.upsert_world validation
    assert!(build_director_upsert_world_query(&json!({})).is_err());
    assert!(build_director_upsert_world_query(&json!({ "worldType": 1 })).is_err());
    assert!(build_director_upsert_world_query(&json!({ "layers": [] })).is_err());
    assert!(build_director_upsert_world_query(&json!({ "layers": { "unknown": ["a"] } })).is_err());
    assert!(build_director_upsert_world_query(&json!({ "crossRefs": {} })).is_err());
    let too_many_refs: Vec<Value> = (0..=200)
        .map(|_| json!({ "from": "axioms", "to": "history", "term": "t" }))
        .collect();
    assert!(build_director_upsert_world_query(&json!({ "crossRefs": too_many_refs })).is_err());
    assert!(build_director_upsert_world_query(
        &json!({ "crossRefs": [{ "from": "axioms", "to": "history", "term": 9 }] })
    )
    .is_err());
    assert!(build_director_upsert_world_query(&json!({ "deriveFromEntities": false })).is_err());

    // director.commit_phase validation
    assert!(build_director_commit_phase_query(&json!({ "idea": { "title": 1 } })).is_err());
    assert!(build_director_commit_phase_query(&json!({ "idea": { "genre": 1 } })).is_err());
    assert!(build_director_commit_phase_query(&json!({ "idea": { "coreConflict": 1 } })).is_err());
}

#[tokio::test]
async fn w3b_outline_extra_validation_and_bridge_errors() {
    let fail_ctx = wm_mock_bridge_ctx(|_, _| Err("bridge fail".to_string()));
    assert!(build_director_advance_params(&json!({ "maxPhases": "bad" })).is_err());
    assert!(build_director_advance_params(&json!({ "targetVolumes": "bad" })).is_err());

    assert!(OutlineGenerateTool
        .call(&fail_ctx, &json!({ "prompt": "epic" }))
        .await
        .is_err());
    for args in [
        json!({ "name": "Lin", "desire": "win", "flaw": "pride" }),
        json!({ "name": "Lin", "role": "protagonist", "flaw": "pride" }),
        json!({ "name": "Lin", "role": "protagonist", "desire": "win" }),
        json!({ "name": "Lin", "role": "protagonist", "desire": "win", "flaw": "pride" }),
    ] {
        assert!(
            CharacterUpsertTool.call(&fail_ctx, &args).await.is_err(),
            "char: {args}"
        );
    }

    for args in [
        json!({ "worldType": "   " }),
        json!({ "mode": "invalid" }),
        json!({ "layers": { "axioms": [123] } }),
        json!({ "layers": { "axioms": null } }),
        json!({ "crossRefs": [{ "from": "axioms" }] }),
        json!({ "crossRefs": [{ "to": "history", "term": "t" }] }),
        json!({ "crossRefs": [{ "from": "axioms", "term": "t" }] }),
        json!({ "crossRefs": [{ "from": "axioms", "to": "history", "term": "   " }] }),
        json!({ "deriveFromEntities": "yes" }),
        json!({ "fillMissingRequired": "yes" }),
        json!({ "fillMissingRequired": false }),
    ] {
        assert!(
            build_director_upsert_world_query(&args).is_err(),
            "world: {args}"
        );
    }

    for args in [
        json!({ "bogus": 1 }),
        json!({ "idea": { "bogus": 1 } }),
        json!({ "idea": { "genre": "   " } }),
        json!({ "idea": { "coreConflict": "   " } }),
        json!({ "retryIfFailed": "yes" }),
        json!({ "persistOnBlocked": "yes" }),
    ] {
        assert!(
            build_director_commit_phase_query(&args).is_err(),
            "commit: {args}"
        );
    }
    let empty_idea = build_director_commit_phase_query(&json!({ "idea": {} })).unwrap();
    assert!(empty_idea.params.unwrap().get("idea").is_none());
}
