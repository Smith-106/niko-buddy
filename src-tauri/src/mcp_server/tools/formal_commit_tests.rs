// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

use std::path::PathBuf;
use std::sync::{Arc, Barrier};

use serde_json::{json, Value};

use super::*;
use crate::canon::commands::CanonCommandState;
use crate::canon::commands_core::{
    canon_ingest_episode_impl, canon_supersede_edges_impl, canon_upsert_entities_impl,
};
use crate::canon::types::{CanonEdge, CanonEntity, CanonEpisode, EdgeKind, SupersedeRequest};
use crate::mcp_server::protocol::{INTERNAL_ERROR, INVALID_PARAMS};
use crate::mcp_server::registry::McpTool;
use crate::mcp_server::session::{SessionScope, ToolProfile};
use crate::mcp_server::state_bridge::{BridgeOutcome, StateBridgeState};
use crate::mcp_server::tools::build_registry;
use crate::mcp_server::tools::canon::{
    CanonIngestEpisodeTool, CanonSupersedeEdgesTool, CanonUpsertEntitiesTool,
};

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "nb-formal-commit-{tag}-{}-{}",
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

fn ctx_with_mock_bridge(
    project_path: String,
    handler: impl Fn(&str, Option<&Value>) -> BridgeOutcome + Send + Sync + 'static,
) -> ToolContext {
    let bridge = StateBridgeState::new();
    let bridge_clone = bridge.clone();
    let mut ctx = ToolContext::for_test();
    ctx.bridge = bridge;
    ctx.emit_event = Some(Arc::new(move |_event, payload| {
        let id = payload["id"].as_str().expect("id").to_string();
        let op = payload["op"].as_str().unwrap_or("");
        let outcome = if op == "project" {
            BridgeOutcome {
                ok: true,
                value: Some(json!({ "projectPath": project_path })),
                error: None,
            }
        } else {
            handler(op, payload.get("params"))
        };
        assert!(bridge_clone.resolve(&id, outcome));
        Ok(())
    }));
    ctx
}

#[test]
fn formal_commit_and_canon_write_scopes_and_reviewer_isolation_are_strict() {
    let reg = build_registry();
    for full_tool in [
        "draft.accept",
        "snapshot.commit",
        "canon.write",
        "chapter.commit_bundle",
    ] {
        assert_eq!(
            reg.required_scope(full_tool),
            Some(SessionScope::Full),
            "{full_tool} must require SessionScope::Full"
        );
        assert!(
            !ToolProfile::Reviewer.allows(full_tool),
            "Reviewer must never see {full_tool}"
        );
        assert!(
            ToolProfile::WriterSub.allows(full_tool),
            "WriterSub must allow {full_tool} when Full scope is granted"
        );
    }
    for alias in [
        "canon.ingest_episode",
        "canon.upsert_entities",
        "canon.supersede_edges",
    ] {
        assert_eq!(
            reg.resolve_call(alias, &json!({}))
                .expect("canon.write alias")
                .0
                .name(),
            "canon.write"
        );
    }
    assert_eq!(
        reg.required_scope("planning.upsert"),
        Some(SessionScope::Project)
    );
    assert!(!ToolProfile::Reviewer.allows("planning.upsert"));
    assert!(ToolProfile::WriterSub.allows("planning.upsert"));
    assert!(ToolProfile::Architect.allows("planning.upsert"));
    assert!(!ToolProfile::Architect.allows("draft.accept"));
    assert!(ToolProfile::Architect.allows("snapshot.commit"));
    assert!(ToolProfile::Architect.allows("canon.write"));
}

#[tokio::test]
async fn draft_accept_and_snapshot_commit_validate_args_bridge_and_write_audit_logs() {
    let tmp = TempDirGuard::new("draft-snap");
    let proj = tmp.0.to_string_lossy().to_string();
    let ctx = ctx_with_mock_bridge(proj.clone(), |op, params| match op {
        "draft-accept" => BridgeOutcome {
            ok: true,
            value: Some(json!({ "acceptedCount": 1, "seenParams": params })),
            error: None,
        },
        "snapshot-commit" => BridgeOutcome {
            ok: true,
            value: Some(json!({ "committedCount": 2, "seenParams": params })),
            error: None,
        },
        "entity-upsert" => BridgeOutcome {
            ok: true,
            value: Some(json!({ "ok": true, "seenParams": params })),
            error: None,
        },
        other => BridgeOutcome {
            ok: false,
            value: None,
            error: Some(format!("unexpected op {other}")),
        },
    });

    // 1) draft.accept rejects invalid args
    for bad in [
        json!({}),
        json!({ "draftId": 123 }),
        json!({ "draftIds": [] }),
        json!({ "draftId": "draft_1", "expectedSha256": "not-hex" }),
        json!({ "draftId": "draft_1", "force": "yes" }),
        json!({ "draftId": "draft_1", "snapshot": "not-obj" }),
        json!({ "draftId": "draft_1", "dryRun": "yes" }),
        json!({ "draftId": "draft_1", "async": 1 }),
    ] {
        let err = DraftAcceptTool.call(&ctx, &bad).await.unwrap_err();
        assert_eq!(err.code, INVALID_PARAMS, "bad={bad}");
    }

    // 2) draft.accept happy path writes pre/post audit records & forwards dryRun/async
    let schema = DraftAcceptTool.input_schema();
    assert_eq!(schema["properties"]["dryRun"]["type"], json!("boolean"));
    assert_eq!(schema["properties"]["async"]["type"], json!("boolean"));

    let out = DraftAcceptTool
        .call(
            &ctx,
            &json!({
                "acceptAllReady": true,
                "commitStagedSnapshot": true,
                "archiveStaleDrafts": true,
                "dryRun": true,
                "async": true
            }),
        )
        .await
        .expect("draft.accept ok");
    assert_eq!(out["acceptedCount"], json!(1));
    assert_eq!(out["seenParams"]["dryRun"], json!(true));
    assert_eq!(out["seenParams"]["async"], json!(true));

    // 3) snapshot.commit rejects invalid args
    for bad in [
        json!({}),
        json!({ "chapterNumber": 0 }),
        json!({ "chapterNumbers": [] }),
        json!({ "chapterNumber": 1, "expectedSha256": "short" }),
        json!({ "chapterNumber": 1, "snapshot": [] }),
    ] {
        let err = SnapshotCommitTool.call(&ctx, &bad).await.unwrap_err();
        assert_eq!(err.code, INVALID_PARAMS, "bad={bad}");
    }

    // 4) snapshot.commit happy path writes pre/post audit records
    let snap_out = SnapshotCommitTool
        .call(&ctx, &json!({ "commitAllStaged": true }))
        .await
        .expect("snapshot.commit ok");
    assert_eq!(snap_out["committedCount"], json!(2));

    // Verify C-008 non-disableable audit file has intent + commit entries for both tools
    let audit_path = tmp
        .0
        .join(".novel")
        .join("audit")
        .join("external-writes.jsonl");
    let audit_text = std::fs::read_to_string(&audit_path).expect("audit file written");
    assert!(audit_text.contains("\"tool\":\"draft.accept\""));
    assert!(audit_text.contains("\"kind\":\"formal_commit_intent\""));
    assert!(audit_text.contains("\"kind\":\"formal_commit\""));
    assert!(audit_text.contains("\"tool\":\"snapshot.commit\""));
    assert!(audit_text.contains("\"kind\":\"snapshot_commit_intent\""));
    assert!(audit_text.contains("\"kind\":\"snapshot_commit\""));

    // 5) entity.upsert validates args & forwards to bridge
    for bad in [
        json!({}),
        json!({ "entityType": "invalid", "name": "x", "summary": "y" }),
        json!({ "entityType": "location", "name": "  ", "summary": "y" }),
        json!({ "entityType": "location", "name": "青云山", "summary": "  " }),
        json!({ "entityType": "location", "name": "青云山", "summary": "ok", "relationships": "bad" }),
        json!({ "entityType": "location", "name": "青云山", "summary": "ok", "relationships": [{ "target": "甲" }] }),
    ] {
        let err = EntityUpsertTool.call(&ctx, &bad).await.unwrap_err();
        assert_eq!(err.code, INVALID_PARAMS, "bad={bad}");
    }

    let ent_out = EntityUpsertTool
        .call(
            &ctx,
            &json!({
                "entityType": "faction",
                "name": "青云宗",
                "summary": "北境正道大宗",
                "aliases": ["青云"],
                "details": ["护山大阵"],
                "relationships": [{ "target": "周守业", "relation": "隶属", "note": "外门执事" }]
            }),
        )
        .await
        .expect("entity.upsert ok");
    assert_eq!(ent_out["ok"], json!(true));
}

#[tokio::test]
async fn canon_write_tools_validate_payloads_and_canon_core_roundtrips_with_audit() {
    let bare = ToolContext::for_test();

    // Schema & invalid params checks
    assert_eq!(
        CanonIngestEpisodeTool.input_schema()["additionalProperties"],
        json!(false)
    );
    assert_eq!(
        CanonUpsertEntitiesTool.input_schema()["additionalProperties"],
        json!(false)
    );
    assert_eq!(
        CanonSupersedeEdgesTool.input_schema()["additionalProperties"],
        json!(false)
    );

    assert_eq!(
        CanonIngestEpisodeTool
            .call(&bare, &json!({}))
            .await
            .unwrap_err()
            .code,
        INVALID_PARAMS
    );
    assert_eq!(
        CanonIngestEpisodeTool
            .call(&bare, &json!({ "episode": { "bad": 1 } }))
            .await
            .unwrap_err()
            .code,
        INVALID_PARAMS
    );
    assert_eq!(
        CanonUpsertEntitiesTool
            .call(&bare, &json!({ "entities": [] }))
            .await
            .unwrap_err()
            .code,
        INVALID_PARAMS
    );
    assert_eq!(
        CanonSupersedeEdgesTool
            .call(&bare, &json!({ "request": { "old_edge_ids": "bad" } }))
            .await
            .unwrap_err()
            .code,
        INVALID_PARAMS
    );

    // Valid payloads fail cleanly with INTERNAL_ERROR when canon_state is absent on bare test ctx
    let valid_ep = json!({
        "episode": {
            "id": "ep_ch1",
            "chapter_number": 1,
            "entity_id": "zhou_shouye",
            "summary": "初入青云宗",
            "digest": "sha256:abc"
        }
    });
    assert_eq!(
        CanonIngestEpisodeTool
            .call(&bare, &valid_ep)
            .await
            .unwrap_err()
            .code,
        INTERNAL_ERROR
    );

    // Real CanonStore round-trip + audit write
    let tmp = TempDirGuard::new("canon-rt");
    let proj = tmp.0.to_string_lossy().to_string();
    let state = CanonCommandState::default();

    let entity: CanonEntity = serde_json::from_value(json!({
        "id": "zhou_shouye",
        "type": "character",
        "canonical_name": "周守业",
        "first_seen_chapter": 1
    }))
    .expect("entity");
    let up = canon_upsert_entities_impl(&state, proj.clone(), vec![entity])
        .await
        .expect("upsert entity");
    assert_eq!(up.upserted, 1);

    let episode: CanonEpisode =
        serde_json::from_value(valid_ep["episode"].clone()).expect("episode");
    let ing = canon_ingest_episode_impl(&state, proj.clone(), episode)
        .await
        .expect("ingest episode");
    assert!(ing.inserted);

    let mut edge = CanonEdge::new(
        "edge_ch1_1",
        "zhou_shouye",
        "qingyun_sect",
        "belongs_to",
        EdgeKind::WorldFact,
    );
    edge.valid_at = Some(1);
    edge.source_chapter = Some(1);
    let sup = canon_supersede_edges_impl(
        &state,
        proj.clone(),
        SupersedeRequest {
            old_edge_ids: vec![],
            cap_chapter: 1,
            new_edges: vec![edge],
            caused_by: Some("mcp:canon.supersede_edges".to_string()),
        },
    )
    .await
    .expect("supersede edges");
    assert_eq!(sup.result.inserted, 1);

    append_formal_commit_audit(
        &proj,
        "canon.upsert_entities",
        "canon_write",
        "canon.entities:count=1",
        "a",
        "b",
    )
    .expect("audit ok");
}

#[tokio::test]
async fn issue_68_draft_accept_failure_records_failed_tail_audit_entry() {
    let tmp = TempDirGuard::new("draft-fail-audit");
    let proj = tmp.0.to_string_lossy().to_string();
    let ctx = ctx_with_mock_bridge(proj.clone(), |op, _params| match op {
        "draft-accept" => BridgeOutcome {
            ok: false,
            value: None,
            error: Some("前端提交模拟失败".to_string()),
        },
        other => BridgeOutcome {
            ok: false,
            value: None,
            error: Some(format!("unexpected op {other}")),
        },
    });

    let err = DraftAcceptTool
        .call(&ctx, &json!({ "draftId": "draft_ch1" }))
        .await
        .expect_err("must propagate bridge error");
    assert!(err.message.contains("前端提交模拟失败"), "{}", err.message);

    let audit_path = tmp
        .0
        .join(".novel")
        .join("audit")
        .join("external-writes.jsonl");
    let audit_text = std::fs::read_to_string(&audit_path).expect("audit file written");
    assert!(audit_text.contains("\"kind\":\"formal_commit_intent\""));
    assert!(audit_text.contains("\"kind\":\"formal_commit_failed\""));
    assert!(audit_text.contains("\"tool\":\"draft.accept\""));
}

#[test]
fn issue193_formal_commit_concurrent_audit_appends_produce_intact_jsonl_lines() {
    let tmp = TempDirGuard::new("concurrent-audit");
    let proj = tmp.0.to_string_lossy().to_string();
    let threads = 6usize;
    let writes_per_thread = 10usize;
    let barrier = Arc::new(Barrier::new(threads));
    let mut handles = Vec::with_capacity(threads);

    for tid in 0..threads {
        let proj_clone = proj.clone();
        let bar = Arc::clone(&barrier);
        handles.push(std::thread::spawn(move || {
            bar.wait();
            for seq in 0..writes_per_thread {
                let target = format!("draft:t{tid}:s{seq}");
                append_formal_commit_audit(
                    &proj_clone,
                    "draft.accept",
                    "formal_commit",
                    &target,
                    "before",
                    "after",
                )
                .expect("concurrent formal commit audit ok");
            }
        }));
    }

    for h in handles {
        h.join().expect("thread panicked");
    }

    let audit_path = tmp
        .0
        .join(".novel")
        .join("audit")
        .join("external-writes.jsonl");
    let raw = std::fs::read_to_string(&audit_path).expect("read formal commit audit");
    let lines: Vec<&str> = raw.lines().collect();
    assert_eq!(lines.len(), threads * writes_per_thread);

    let mut seen = std::collections::HashSet::new();
    for line in lines {
        let parsed: Value = serde_json::from_str(line).expect("valid intact JSONL line");
        assert_eq!(parsed["tool"], "draft.accept");
        let path = parsed["path"].as_str().expect("path field");
        assert!(
            seen.insert(path.to_string()),
            "duplicate audit path: {path}"
        );
    }
    assert_eq!(seen.len(), threads * writes_per_thread);
}
