// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

use std::sync::{Arc, Mutex};

use super::*;
use crate::mcp_server::protocol::INVALID_PARAMS;

type RecordedCalls = Arc<Mutex<Vec<(String, Value)>>>;

fn recording_ctx() -> (ToolContext, RecordedCalls) {
    let calls: RecordedCalls = Arc::new(Mutex::new(Vec::new()));
    let calls_ref = calls.clone();
    let mut ctx = ToolContext::for_test();
    let bridge = ctx.bridge.clone();
    ctx.emit_event = Some(Arc::new(move |_event, payload| {
        let op = payload
            .get("op")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let params = payload.get("params").cloned().unwrap_or(Value::Null);
        let id = payload.get("id").and_then(Value::as_str).unwrap_or("");
        calls_ref.lock().unwrap().push((op, params));
        bridge.resolve(
            id,
            crate::mcp_server::state_bridge::BridgeOutcome {
                ok: true,
                value: Some(json!({ "ok": true })),
                error: None,
            },
        );
        Ok(())
    }));
    (ctx, calls)
}

#[tokio::test]
async fn w3c4_world_tools_cover_valid_and_invalid_paths() {
    let (ctx, calls) = recording_ctx();

    assert_eq!(WorldInspectTool.name(), "world.inspect");
    assert!(!WorldInspectTool.description().is_empty());
    assert_eq!(WorldInspectTool.input_schema()["type"], "object");
    assert!(WorldInspectTool
        .call(&ctx, &json!({ "layer": "axioms" }))
        .await
        .is_ok());
    assert!(WorldInspectTool.call(&ctx, &json!({})).await.is_ok());
    for bad in [json!("bad"), json!({ "layer": "nope" })] {
        assert_eq!(
            WorldInspectTool.call(&ctx, &bad).await.unwrap_err().code,
            INVALID_PARAMS
        );
    }

    assert_eq!(WorldUpsertSectionTool.name(), "world.upsert_section");
    assert_eq!(
        WorldUpsertSectionTool.required_scope(),
        SessionScope::Project
    );
    assert!(!WorldUpsertSectionTool.description().is_empty());
    assert_eq!(WorldUpsertSectionTool.input_schema()["type"], "object");
    assert!(WorldUpsertSectionTool
        .call(
            &ctx,
            &json!({
                "mode": "merge",
                "worldType": "xianxia",
                "layer": "axioms",
                "items": ["rule 1"],
                "realityPolicy": { "hard": true },
                "axiomsStructured": [{ "id": "a1" }]
            })
        )
        .await
        .is_ok());
    let too_many_objs: Vec<Value> = (0..81).map(|i| json!({ "id": i })).collect();
    for bad in [
        json!([]),
        json!({}),
        json!({ "mode": "replace", "worldType": "x" }),
        json!({ "worldType": "" }),
        json!({ "layer": "bad" }),
        json!({ "items": "not-array" }),
        json!({ "realityPolicy": [] }),
        json!({ "axiomsStructured": "bad" }),
        json!({ "axiomsStructured": [1] }),
        json!({ "axiomsStructured": too_many_objs }),
    ] {
        assert_eq!(
            WorldUpsertSectionTool
                .call(&ctx, &bad)
                .await
                .unwrap_err()
                .code,
            INVALID_PARAMS,
            "bad={bad}"
        );
    }

    assert_eq!(WorldListAssetsTool.name(), "world.list_assets");
    assert!(!WorldListAssetsTool.description().is_empty());
    assert_eq!(WorldListAssetsTool.input_schema()["type"], "object");
    assert!(WorldListAssetsTool
        .call(&ctx, &json!({ "libraryId": "lib-1" }))
        .await
        .is_ok());
    assert!(WorldListAssetsTool.call(&ctx, &json!({})).await.is_ok());
    for bad in [json!(1), json!({ "libraryId": "" })] {
        assert_eq!(
            WorldListAssetsTool.call(&ctx, &bad).await.unwrap_err().code,
            INVALID_PARAMS
        );
    }

    assert_eq!(WorldListSourcesTool.name(), "world.list_sources");
    assert!(!WorldListSourcesTool.description().is_empty());
    assert_eq!(WorldListSourcesTool.input_schema()["type"], "object");
    assert!(WorldListSourcesTool.call(&ctx, &json!({})).await.is_ok());
    assert_eq!(
        WorldListSourcesTool
            .call(&ctx, &json!({ "extra": 1 }))
            .await
            .unwrap_err()
            .code,
        INVALID_PARAMS
    );

    assert_eq!(WorldReadSourceTool.name(), "world.read_source");
    assert!(!WorldReadSourceTool.description().is_empty());
    assert_eq!(WorldReadSourceTool.input_schema()["type"], "object");
    assert!(WorldReadSourceTool
        .call(
            &ctx,
            &json!({ "relativePath": "./sources/lore.md", "maxChars": 500 })
        )
        .await
        .is_ok());
    for bad in [
        json!(false),
        json!({ "relativePath": 123 }),
        json!({ "relativePath": "" }),
        json!({ "relativePath": "sources/\nfoo.md" }),
        json!({ "relativePath": "sources/../secret.md" }),
        json!({ "relativePath": "/etc/passwd" }),
        json!({ "relativePath": "other/file.md" }),
        json!({ "relativePath": "sources/a.md", "maxChars": 10 }),
    ] {
        assert_eq!(
            WorldReadSourceTool.call(&ctx, &bad).await.unwrap_err().code,
            INVALID_PARAMS,
            "bad={bad}"
        );
    }

    assert_eq!(WorldListGenresTool.name(), "world.list_genres");
    assert!(!WorldListGenresTool.description().is_empty());
    assert_eq!(WorldListGenresTool.input_schema()["type"], "object");
    assert!(WorldListGenresTool.call(&ctx, &json!({})).await.is_ok());
    assert_eq!(
        WorldListGenresTool
            .call(&ctx, &json!({ "x": 1 }))
            .await
            .unwrap_err()
            .code,
        INVALID_PARAMS
    );

    assert_eq!(WorldSetGenreTool.name(), "world.set_genre");
    assert_eq!(WorldSetGenreTool.required_scope(), SessionScope::Project);
    assert!(!WorldSetGenreTool.description().is_empty());
    assert_eq!(WorldSetGenreTool.input_schema()["type"], "object");
    assert!(WorldSetGenreTool
        .call(&ctx, &json!({ "genre": "mystery" }))
        .await
        .is_ok());
    for bad in [json!(1), json!({ "genre": null }), json!({ "genre": "" })] {
        assert_eq!(
            WorldSetGenreTool.call(&ctx, &bad).await.unwrap_err().code,
            INVALID_PARAMS
        );
    }

    assert_eq!(calls.lock().unwrap().len(), 9);
}

#[tokio::test]
async fn w3c4_character_tools_cover_valid_and_invalid_paths() {
    let (ctx, calls) = recording_ctx();

    assert_eq!(CharacterListAurasTool.name(), "character.list_auras");
    assert!(!CharacterListAurasTool.description().is_empty());
    assert_eq!(CharacterListAurasTool.input_schema()["type"], "object");
    assert!(CharacterListAurasTool.call(&ctx, &json!({})).await.is_ok());
    assert_eq!(
        CharacterListAurasTool
            .call(&ctx, &json!({ "x": 1 }))
            .await
            .unwrap_err()
            .code,
        INVALID_PARAMS
    );

    assert_eq!(CharacterGetAuraTool.name(), "character.get_aura");
    assert!(!CharacterGetAuraTool.description().is_empty());
    assert_eq!(CharacterGetAuraTool.input_schema()["type"], "object");
    assert!(CharacterGetAuraTool
        .call(&ctx, &json!({ "auraId": "a1", "name": "Hero" }))
        .await
        .is_ok());
    for bad in [
        json!("bad"),
        json!({}),
        json!({ "auraId": "" }),
        json!({ "name": "" }),
    ] {
        assert_eq!(
            CharacterGetAuraTool
                .call(&ctx, &bad)
                .await
                .unwrap_err()
                .code,
            INVALID_PARAMS,
            "bad={bad}"
        );
    }

    assert_eq!(
        CharacterInspectStatesTool.name(),
        "character.inspect_states"
    );
    assert!(!CharacterInspectStatesTool.description().is_empty());
    assert_eq!(CharacterInspectStatesTool.input_schema()["type"], "object");
    assert!(CharacterInspectStatesTool
        .call(&ctx, &json!({ "characterName": "Lin" }))
        .await
        .is_ok());
    assert!(CharacterInspectStatesTool
        .call(&ctx, &json!({}))
        .await
        .is_ok());
    for bad in [json!(0), json!({ "characterName": "" })] {
        assert_eq!(
            CharacterInspectStatesTool
                .call(&ctx, &bad)
                .await
                .unwrap_err()
                .code,
            INVALID_PARAMS
        );
    }

    assert_eq!(CharacterUpsertAuraTool.name(), "character.upsert_aura");
    assert_eq!(
        CharacterUpsertAuraTool.required_scope(),
        SessionScope::Project
    );
    assert!(!CharacterUpsertAuraTool.description().is_empty());
    assert_eq!(CharacterUpsertAuraTool.input_schema()["type"], "object");
    assert!(CharacterUpsertAuraTool
        .call(
            &ctx,
            &json!({
                "auraId": "a1",
                "name": "Stoic",
                "category": "custom",
                "sourceNote": "n",
                "corpus": "c",
                "styleDescription": "s",
                "behaviorRules": "b",
                "boundaries": "bd",
                "notes": "ns",
                "expressionDna": "e",
                "mentalModel": "m",
                "decisionHeuristics": "d",
                "valueAntiPatterns": "v",
                "honestyBoundaries": "h"
            })
        )
        .await
        .is_ok());
    for bad in [
        json!("bad"),
        json!({}),
        json!({ "auraId": "" }),
        json!({ "name": "" }),
        json!({ "name": "Stoic", "category": 9 }),
        json!({ "name": "Stoic", "notes": 9 }),
    ] {
        assert_eq!(
            CharacterUpsertAuraTool
                .call(&ctx, &bad)
                .await
                .unwrap_err()
                .code,
            INVALID_PARAMS,
            "bad={bad}"
        );
    }

    assert_eq!(
        CharacterSetAuraBindingTool.name(),
        "character.set_aura_binding"
    );
    assert_eq!(
        CharacterSetAuraBindingTool.required_scope(),
        SessionScope::Project
    );
    assert!(!CharacterSetAuraBindingTool.description().is_empty());
    assert_eq!(CharacterSetAuraBindingTool.input_schema()["type"], "object");
    assert!(CharacterSetAuraBindingTool
        .call(
            &ctx,
            &json!({
                "operation": "bind",
                "characterName": "Lin",
                "auraId": "a1",
                "aliases": ["L"]
            })
        )
        .await
        .is_ok());
    assert!(CharacterSetAuraBindingTool
        .call(
            &ctx,
            &json!({
                "operation": "unbind",
                "characterName": "Lin"
            })
        )
        .await
        .is_ok());
    for bad in [
        json!(1),
        json!({ "operation": "nope", "characterName": "Lin" }),
        json!({ "operation": "bind", "characterName": null, "auraId": "a1" }),
        json!({ "operation": "bind", "characterName": "", "auraId": "a1" }),
        json!({ "operation": "bind", "characterName": "Lin" }),
        json!({ "operation": "bind", "characterName": "Lin", "auraId": "" }),
        json!({ "operation": "unbind", "characterName": "Lin", "aliases": "bad" }),
    ] {
        assert_eq!(
            CharacterSetAuraBindingTool
                .call(&ctx, &bad)
                .await
                .unwrap_err()
                .code,
            INVALID_PARAMS,
            "bad={bad}"
        );
    }

    assert_eq!(calls.lock().unwrap().len(), 7);
}

#[tokio::test]
async fn w3c7_character_aura_single_field_and_missing_name_cases() {
    let (ctx, calls) = recording_ctx();

    assert!(CharacterGetAuraTool
        .call(&ctx, &json!({ "auraId": "a1" }))
        .await
        .is_ok());
    assert!(CharacterGetAuraTool
        .call(&ctx, &json!({ "name": "Hero" }))
        .await
        .is_ok());
    assert!(CharacterUpsertAuraTool
        .call(&ctx, &json!({ "auraId": "a2" }))
        .await
        .is_ok());
    assert!(CharacterUpsertAuraTool
        .call(&ctx, &json!({ "name": "OnlyName" }))
        .await
        .is_ok());

    let err = CharacterSetAuraBindingTool
        .call(&ctx, &json!({ "operation": "bind", "auraId": "a1" }))
        .await
        .unwrap_err();
    assert_eq!(err.code, INVALID_PARAMS);

    assert_eq!(calls.lock().unwrap().len(), 4);
}

#[tokio::test]
async fn issue_90_world_read_source_accepts_qm_and_wiki_prefixes_and_blocks_traversal() {
    let (ctx, calls) = recording_ctx();

    for ok_path in [
        "QM/entities/hero.md",
        "./QM/outlines/vol1.md",
        "wiki/entities/hero.md",
        "wiki/outlines/vol1.md",
        "sources/ref.md",
    ] {
        assert!(
            WorldReadSourceTool
                .call(&ctx, &json!({ "relativePath": ok_path }))
                .await
                .is_ok(),
            "world.read_source must accept `{ok_path}`"
        );
    }

    for bad_path in [
        "QM/entities/",
        "QM/chapters/ch001.md",
        "qm/entities/hero.md",
        "QM/entities/../secret.md",
        "/QM/entities/hero.md",
    ] {
        assert_eq!(
            WorldReadSourceTool
                .call(&ctx, &json!({ "relativePath": bad_path }))
                .await
                .unwrap_err()
                .code,
            INVALID_PARAMS,
            "world.read_source must reject `{bad_path}`"
        );
    }

    assert_eq!(calls.lock().unwrap().len(), 5);
}
