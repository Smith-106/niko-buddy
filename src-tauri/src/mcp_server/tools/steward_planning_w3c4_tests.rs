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
async fn w3c4_planning_scene_beat_tools_cover_valid_and_invalid_paths() {
    let (ctx, calls) = recording_ctx();

    assert_eq!(
        PlanningListSceneBeatsTool.name(),
        "planning.list_scene_beats"
    );
    assert!(!PlanningListSceneBeatsTool.description().is_empty());
    assert_eq!(PlanningListSceneBeatsTool.input_schema()["type"], "object");

    assert!(PlanningListSceneBeatsTool
        .call(&ctx, &json!({ "chapterNumber": 3 }))
        .await
        .is_ok());
    assert!(PlanningListSceneBeatsTool
        .call(&ctx, &json!({}))
        .await
        .is_ok());
    for bad in [
        json!("bad"),
        json!({ "chapterNumber": 0 }),
        json!({ "extra": 1 }),
    ] {
        assert_eq!(
            PlanningListSceneBeatsTool
                .call(&ctx, &bad)
                .await
                .unwrap_err()
                .code,
            INVALID_PARAMS,
            "bad={bad}"
        );
    }

    assert_eq!(
        PlanningUpsertSceneBeatTool.name(),
        "planning.upsert_scene_beat"
    );
    assert_eq!(
        PlanningUpsertSceneBeatTool.required_scope(),
        SessionScope::Project
    );
    assert!(!PlanningUpsertSceneBeatTool.description().is_empty());
    assert_eq!(PlanningUpsertSceneBeatTool.input_schema()["type"], "object");

    assert!(PlanningUpsertSceneBeatTool
        .call(
            &ctx,
            &json!({
                "chapterNumber": 2,
                "volumeNumber": 1,
                "chapterTitle": "Storm",
                "chapterGoal": "Escape",
                "beatId": "b1",
                "title": "Opening",
                "entryState": "calm",
                "goal": "find key",
                "keyChoice": "trust ally",
                "consequence": "spotted",
                "exitState": "chased",
                "sceneFunction": "hook",
                "pov": "Lin",
                "characters": ["Lin", "Mo"],
                "targetWords": 2500
            })
        )
        .await
        .is_ok());

    for bad in [
        json!([]),
        json!({ "chapterNumber": null }),
        json!({ "chapterNumber": 0 }),
        json!({ "chapterNumber": 1, "volumeNumber": 0 }),
        json!({ "chapterNumber": 1, "targetWords": 0 }),
        json!({ "chapterNumber": 1, "sceneFunction": "invalid" }),
        json!({ "chapterNumber": 1, "title": "" }),
        json!({ "chapterNumber": 1, "goal": 123 }),
        json!({ "chapterNumber": 1, "characters": "not-array" }),
    ] {
        assert_eq!(
            PlanningUpsertSceneBeatTool
                .call(&ctx, &bad)
                .await
                .unwrap_err()
                .code,
            INVALID_PARAMS,
            "bad={bad}"
        );
    }

    assert_eq!(calls.lock().unwrap().len(), 3);
}

#[tokio::test]
async fn w3c4_planning_storyline_tools_cover_valid_and_invalid_paths() {
    let (ctx, calls) = recording_ctx();

    assert_eq!(
        PlanningListStorylinesTool.name(),
        "planning.list_storylines"
    );
    assert!(!PlanningListStorylinesTool.description().is_empty());
    assert_eq!(PlanningListStorylinesTool.input_schema()["type"], "object");
    assert!(PlanningListStorylinesTool
        .call(&ctx, &json!({ "status": "active" }))
        .await
        .is_ok());
    assert!(PlanningListStorylinesTool
        .call(&ctx, &json!({}))
        .await
        .is_ok());
    for bad in [json!(42), json!({ "status": "unknown" })] {
        assert_eq!(
            PlanningListStorylinesTool
                .call(&ctx, &bad)
                .await
                .unwrap_err()
                .code,
            INVALID_PARAMS
        );
    }

    assert_eq!(
        PlanningUpsertStorylineTool.name(),
        "planning.upsert_storyline"
    );
    assert_eq!(
        PlanningUpsertStorylineTool.required_scope(),
        SessionScope::Project
    );
    assert!(!PlanningUpsertStorylineTool.description().is_empty());
    assert_eq!(PlanningUpsertStorylineTool.input_schema()["type"], "object");

    assert!(PlanningUpsertStorylineTool
        .call(
            &ctx,
            &json!({
                "id": "sl-1",
                "title": "Revenge Arc",
                "status": "active",
                "startChapter": 1,
                "targetResolutionChapter": 20,
                "resolvedChapter": 21,
                "lastSeenChapter": 5,
                "relatedCharacters": ["Lin"],
                "summary": "s",
                "progressNote": "p",
                "notes": "n",
                "abandoned": false
            })
        )
        .await
        .is_ok());

    for bad in [
        json!("bad"),
        json!({}),
        json!({ "id": "" }),
        json!({ "id": "sl-1", "title": "" }),
        json!({ "id": "sl-1", "status": "bogus" }),
        json!({ "id": "sl-1", "startChapter": 0 }),
        json!({ "id": "sl-1", "relatedCharacters": [1] }),
        json!({ "id": "sl-1", "summary": 42 }),
        json!({ "id": "sl-1", "abandoned": "yes" }),
    ] {
        assert_eq!(
            PlanningUpsertStorylineTool
                .call(&ctx, &bad)
                .await
                .unwrap_err()
                .code,
            INVALID_PARAMS,
            "bad={bad}"
        );
    }

    assert_eq!(calls.lock().unwrap().len(), 3);
}

#[tokio::test]
async fn w3c4_planning_chronicle_and_ledger_tools_cover_valid_and_invalid_paths() {
    let (ctx, calls) = recording_ctx();

    assert_eq!(PlanningListChronicleTool.name(), "planning.list_chronicle");
    assert!(!PlanningListChronicleTool.description().is_empty());
    assert_eq!(PlanningListChronicleTool.input_schema()["type"], "object");
    assert!(PlanningListChronicleTool
        .call(
            &ctx,
            &json!({ "fromChapter": 1, "toChapter": 10, "era": "First" })
        )
        .await
        .is_ok());
    for bad in [
        json!(null),
        json!({ "fromChapter": 0 }),
        json!({ "era": "" }),
    ] {
        assert_eq!(
            PlanningListChronicleTool
                .call(&ctx, &bad)
                .await
                .unwrap_err()
                .code,
            INVALID_PARAMS
        );
    }

    assert_eq!(
        PlanningUpsertChronicleTool.name(),
        "planning.upsert_chronicle"
    );
    assert_eq!(
        PlanningUpsertChronicleTool.required_scope(),
        SessionScope::Project
    );
    assert!(!PlanningUpsertChronicleTool.description().is_empty());
    assert_eq!(PlanningUpsertChronicleTool.input_schema()["type"], "object");
    assert!(PlanningUpsertChronicleTool
        .call(
            &ctx,
            &json!({
                "chapterNumber": 4,
                "event": "Treaty signed",
                "calendarLabel": "Year 10",
                "era": "New",
                "importance": "major"
            })
        )
        .await
        .is_ok());
    for bad in [
        json!(1),
        json!({ "chapterNumber": null, "event": "x" }),
        json!({ "chapterNumber": 1, "event": null }),
        json!({ "chapterNumber": 1, "event": "" }),
        json!({ "chapterNumber": 1, "event": "x", "era": "" }),
        json!({ "chapterNumber": 1, "event": "x", "importance": "epic" }),
    ] {
        assert_eq!(
            PlanningUpsertChronicleTool
                .call(&ctx, &bad)
                .await
                .unwrap_err()
                .code,
            INVALID_PARAMS,
            "bad={bad}"
        );
    }

    assert_eq!(
        PlanningInspectStateLedgerTool.name(),
        "planning.inspect_state_ledger"
    );
    assert!(!PlanningInspectStateLedgerTool.description().is_empty());
    assert_eq!(
        PlanningInspectStateLedgerTool.input_schema()["type"],
        "object"
    );
    assert!(PlanningInspectStateLedgerTool
        .call(&ctx, &json!({ "characterName": "Lin" }))
        .await
        .is_ok());
    assert!(PlanningInspectStateLedgerTool
        .call(&ctx, &json!({}))
        .await
        .is_ok());
    for bad in [json!(true), json!({ "characterName": "" })] {
        assert_eq!(
            PlanningInspectStateLedgerTool
                .call(&ctx, &bad)
                .await
                .unwrap_err()
                .code,
            INVALID_PARAMS
        );
    }

    assert_eq!(
        PlanningUpsertCharacterStateTool.name(),
        "planning.upsert_character_state"
    );
    assert_eq!(
        PlanningUpsertCharacterStateTool.required_scope(),
        SessionScope::Project
    );
    assert!(!PlanningUpsertCharacterStateTool.description().is_empty());
    assert_eq!(
        PlanningUpsertCharacterStateTool.input_schema()["type"],
        "object"
    );
    assert!(PlanningUpsertCharacterStateTool
        .call(
            &ctx,
            &json!({
                "characterName": "Lin",
                "chapterNumber": 5,
                "currentLocation": "Capital",
                "status": "wounded",
                "equipment": ["Blade"],
                "abilities": ["Dash"],
                "realm": "Tier 2",
                "stage": "Mid",
                "system": "Qi",
                "bottleneck": "none",
                "powerNote": "steady",
                "note": "ok",
                "itemName": "Gold",
                "itemBalance": 12.5,
                "itemUnit": "coins",
                "isAlive": true,
                "deathChapter": 99
            })
        )
        .await
        .is_ok());
    for bad in [
        json!("bad"),
        json!({ "characterName": null }),
        json!({ "characterName": "" }),
        json!({ "characterName": "Lin", "chapterNumber": 0 }),
        json!({ "characterName": "Lin", "status": 99 }),
        json!({ "characterName": "Lin", "note": 99 }),
        json!({ "characterName": "Lin", "equipment": "sword" }),
        json!({ "characterName": "Lin", "itemBalance": "ten" }),
        json!({ "characterName": "Lin", "isAlive": "yes" }),
    ] {
        assert_eq!(
            PlanningUpsertCharacterStateTool
                .call(&ctx, &bad)
                .await
                .unwrap_err()
                .code,
            INVALID_PARAMS,
            "bad={bad}"
        );
    }

    assert_eq!(calls.lock().unwrap().len(), 5);
}

#[tokio::test]
async fn w3c7_planning_storyline_and_chronicle_edge_cases() {
    let (ctx, calls) = recording_ctx();

    assert!(PlanningUpsertStorylineTool
        .call(&ctx, &json!({ "id": "sl-min" }))
        .await
        .is_ok());
    assert!(PlanningUpsertStorylineTool
        .call(&ctx, &json!({ "id": "sl-abandoned", "abandoned": true }))
        .await
        .is_ok());
    assert!(PlanningUpsertChronicleTool
        .call(&ctx, &json!({ "chapterNumber": 2, "event": "Minimal" }))
        .await
        .is_ok());
    assert!(PlanningUpsertChronicleTool
        .call(
            &ctx,
            &json!({ "chapterNumber": 3, "event": "Minor", "importance": "minor" })
        )
        .await
        .is_ok());

    for bad in [
        json!({ "chapterNumber": 0, "event": "x" }),
        json!({ "chapterNumber": 1 }),
    ] {
        assert_eq!(
            PlanningUpsertChronicleTool
                .call(&ctx, &bad)
                .await
                .unwrap_err()
                .code,
            INVALID_PARAMS,
            "bad={bad}"
        );
    }

    assert_eq!(calls.lock().unwrap().len(), 4);
}

#[tokio::test]
async fn wave_a_planning_scene_beats_ledger_and_chronicle_validation() {
    let (ctx, calls) = recording_ctx();

    assert!(PlanningListSceneBeatsTool
        .call(
            &ctx,
            &json!({
                "volume": 2,
                "fromChapter": 10,
                "toChapter": 20,
                "summaryOnly": true,
                "page": 2,
                "limit": 10
            })
        )
        .await
        .is_ok());
    for bad in [
        json!({ "page": 1, "offset": 0 }),
        json!({ "fromChapter": 10, "toChapter": 5 }),
    ] {
        assert_eq!(
            PlanningListSceneBeatsTool
                .call(&ctx, &bad)
                .await
                .unwrap_err()
                .code,
            INVALID_PARAMS,
            "bad={bad}"
        );
    }

    assert!(PlanningInspectStateLedgerTool
        .call(&ctx, &json!({ "asOfChapter": 5 }))
        .await
        .is_ok());

    assert!(PlanningUpsertChronicleTool
        .call(
            &ctx,
            &json!({
                "chapterNumber": 5,
                "eventKey": "sect-exam",
                "event": "宗门大比"
            })
        )
        .await
        .is_ok());

    assert_eq!(calls.lock().unwrap().len(), 3);
}
