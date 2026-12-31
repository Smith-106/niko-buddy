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

#[test]
fn d01_formal_commit_tools_metadata_schemas_and_scopes() {
    assert_eq!(DraftAcceptTool.name(), "draft.accept");
    assert!(!DraftAcceptTool.description().is_empty());
    assert_eq!(DraftAcceptTool.required_scope(), SessionScope::Full);
    let draft_schema = DraftAcceptTool.input_schema();
    assert_eq!(draft_schema["additionalProperties"], json!(false));
    assert!(draft_schema["properties"]["leaseHolder"].is_object());
    assert!(draft_schema["properties"]["leaseEtag"].is_object());

    assert_eq!(SnapshotCommitTool.name(), "snapshot.commit");
    assert!(!SnapshotCommitTool.description().is_empty());
    assert_eq!(SnapshotCommitTool.required_scope(), SessionScope::Full);
    let snap_schema = SnapshotCommitTool.input_schema();
    assert_eq!(snap_schema["additionalProperties"], json!(false));
    let snap_props = &snap_schema["properties"]["snapshot"]["properties"];
    assert_eq!(
        snap_props["characterStateChanges"],
        snapshot_character_state_changes_schema()
    );
    assert_eq!(
        snap_props["foreshadowingChanges"],
        snapshot_foreshadowing_changes_schema()
    );
    assert!(snap_props["knowledgeChanges"].is_object());
    assert!(snap_props["timelineEvents"].is_object());
    assert!(snap_props["particleUpdates"].is_object());
    assert!(snap_schema["properties"]["leaseHolder"].is_object());
    assert!(snap_schema["properties"]["leaseEtag"].is_object());

    assert_eq!(EntityUpsertTool.name(), "entity.upsert");
    assert!(!EntityUpsertTool.description().is_empty());
    assert_eq!(EntityUpsertTool.required_scope(), SessionScope::Project);
    let ent_schema = EntityUpsertTool.input_schema();
    assert_eq!(ent_schema["additionalProperties"], json!(false));
    assert!(ent_schema["properties"]["entityType"].is_object());
    assert!(ent_schema["properties"]["relationships"].is_object());
    assert!(ent_schema["properties"]["leaseHolder"].is_object());
    assert!(ent_schema["properties"]["leaseEtag"].is_object());
}

#[tokio::test]
async fn d01_append_audit_and_bridge_logical_failure_rollback_paths() {
    let tmp = TempDirGuard::new("d01-audit-rollback");
    let proj = tmp.0.to_string_lossy().to_string();

    // 1) append_formal_commit_audit error paths: non-existent dir & regular file
    let missing = tmp.0.join("missing-proj").to_string_lossy().to_string();
    assert_eq!(
        append_formal_commit_audit(&missing, "draft.accept", "formal_commit", "lbl", "a", "b")
            .unwrap_err()
            .code,
        INTERNAL_ERROR
    );
    let plain_file = tmp.0.join("not-a-dir");
    std::fs::write(&plain_file, b"hello").expect("write file");
    assert_eq!(
        append_formal_commit_audit(
            &plain_file.to_string_lossy(),
            "draft.accept",
            "formal_commit",
            "lbl",
            "a",
            "b"
        )
        .unwrap_err()
        .code,
        INTERNAL_ERROR
    );

    // 2) run_audited_formal_commit_bridge when project_path() fails (bare context)
    let bare = ToolContext::for_test();
    assert_eq!(
        DraftAcceptTool
            .call(&bare, &json!({ "draftId": "draft_ch1" }))
            .await
            .unwrap_err()
            .code,
        INTERNAL_ERROR
    );

    // 3) run_audited_formal_commit_bridge when pre-audit fails (missing dir)
    let ctx_missing = ctx_with_mock_bridge(missing, |_op, _params| BridgeOutcome {
        ok: true,
        value: Some(json!({ "ok": true })),
        error: None,
    });
    assert_eq!(
        DraftAcceptTool
            .call(&ctx_missing, &json!({ "draftId": "draft_ch1" }))
            .await
            .unwrap_err()
            .code,
        INTERNAL_ERROR
    );

    // 4) Logical failure with rolledBack: true and rolledBack: false -> records rollback:/fail: prefix
    let ctx_logical = ctx_with_mock_bridge(proj.clone(), |op, params| match op {
        "draft-accept" => {
            let rolled = params
                .and_then(|p| p.get("force"))
                .and_then(Value::as_bool)
                .unwrap_or(false);
            BridgeOutcome {
                ok: true,
                value: Some(json!({ "ok": false, "rolledBack": rolled, "error": "logical_err" })),
                error: None,
            }
        }
        other => BridgeOutcome {
            ok: false,
            value: None,
            error: Some(format!("unexpected op {other}")),
        },
    });

    let rb_res = DraftAcceptTool
        .call(
            &ctx_logical,
            &json!({ "draftId": "draft_rb", "force": true }),
        )
        .await
        .expect("logical rollback returns Ok result");
    assert_eq!(rb_res["rolledBack"], json!(true));

    let fail_res = DraftAcceptTool
        .call(
            &ctx_logical,
            &json!({ "draftId": "draft_nf", "force": false }),
        )
        .await
        .expect("logical non-rollback returns Ok result");
    assert_eq!(fail_res["rolledBack"], json!(false));

    let audit_path = tmp
        .0
        .join(".novel")
        .join("audit")
        .join("external-writes.jsonl");
    let audit_text = std::fs::read_to_string(&audit_path).expect("audit read");
    assert!(audit_text.contains("\"kind\":\"formal_commit_failed\""));
    assert!(audit_text.contains("\"after_hash\":\"rollback:"));
    assert!(audit_text.contains("\"after_hash\":\"fail:"));
}

#[tokio::test]
async fn d01_draft_accept_single_batch_and_validation_branches() {
    let tmp = TempDirGuard::new("d01-draft-branches");
    let proj = tmp.0.to_string_lossy().to_string();
    let ctx = ctx_with_mock_bridge(proj.clone(), |op, params| match op {
        "draft-accept" => BridgeOutcome {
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

    // Happy path 1: single draftId + uppercase SHA-256 (lowercased) + campaignId + inline snapshot + flags + lease
    let upper_sha = "A1B2C3D4".repeat(8);
    let out_single = DraftAcceptTool
        .call(
            &ctx,
            &json!({
                "draftId": "draft_ch01",
                "expectedSha256": upper_sha,
                "force": true,
                "commitStagedSnapshot": false,
                "snapshot": { "summary": "第一章概要" },
                "archiveStaleDrafts": false,
                "createBackup": true,
                "stopOnError": false,
                "remasterMode": true,
                "campaignId": "camp-2026-01",
                "leaseHolder": "agent-a",
                "leaseEtag": "etag-a"
            }),
        )
        .await
        .expect("single draft.accept ok");
    assert_eq!(
        out_single["seenParams"]["expectedSha256"],
        json!(upper_sha.to_ascii_lowercase())
    );
    assert_eq!(
        out_single["seenParams"]["campaignId"],
        json!("camp-2026-01")
    );

    // Happy path 2: single-element and multi-element draftIds batch
    let out_batch_one = DraftAcceptTool
        .call(&ctx, &json!({ "draftIds": ["draft_01"] }))
        .await
        .expect("batch-1 draft.accept ok");
    assert_eq!(out_batch_one["ok"], json!(true));

    let out_batch_multi = DraftAcceptTool
        .call(&ctx, &json!({ "draftIds": ["draft_01", "draft_02"] }))
        .await
        .expect("batch-2 draft.accept ok");
    assert_eq!(out_batch_multi["ok"], json!(true));

    // Verify audit labels for single & batch
    let audit_path = tmp
        .0
        .join(".novel")
        .join("audit")
        .join("external-writes.jsonl");
    let audit_text = std::fs::read_to_string(&audit_path).expect("audit read");
    assert!(audit_text.contains("\"path\":\"draft.accept:draft_ch01\""));
    assert!(audit_text.contains("\"path\":\"draft.accept:batch\""));

    // Invalid parameter branches
    let over_100_ids: Vec<String> = (0..101).map(|i| format!("draft_{i}")).collect();
    let huge_snap = json!({ "summary": "x".repeat(260 * 1024) });
    for bad in [
        json!([]),
        json!({ "acceptAllReady": false }),
        json!({ "draftId": "../bad" }),
        json!({ "draftId": "" }),
        json!({ "draftId": "a".repeat(129) }),
        json!({ "draftIds": "not-array" }),
        json!({ "draftIds": over_100_ids }),
        json!({ "draftIds": [123] }),
        json!({ "draftIds": ["bad/id"] }),
        json!({ "draftId": "draft_1", "expectedSha256": 123 }),
        json!({ "draftId": "draft_1", "campaignId": 123 }),
        json!({ "draftId": "draft_1", "campaignId": "   " }),
        json!({ "draftId": "draft_1", "campaignId": "bad\nid" }),
        json!({ "draftId": "draft_1", "campaignId": "c".repeat(129) }),
        json!({ "draftId": "draft_1", "snapshot": huge_snap }),
        json!({ "draftId": "draft_1", "createBackup": 1 }),
        json!({ "draftId": "draft_1", "stopOnError": "no" }),
        json!({ "draftId": "draft_1", "remasterMode": 0 }),
        json!({ "draftId": "draft_1", "unknownKey": true }),
    ] {
        assert_eq!(
            DraftAcceptTool.call(&ctx, &bad).await.unwrap_err().code,
            INVALID_PARAMS,
            "draft.accept bad={bad}"
        );
    }
}

#[tokio::test]
async fn d01_snapshot_commit_single_batch_bridge_failure_and_validation_branches() {
    let tmp = TempDirGuard::new("d01-snap-branches");
    let proj = tmp.0.to_string_lossy().to_string();
    let ctx = ctx_with_mock_bridge(proj.clone(), |op, params| match op {
        "snapshot-commit" => BridgeOutcome {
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

    // Happy path 1: single chapterNumber + uppercase SHA-256 + inline snapshot + stopOnError
    let upper_sha = "F0E1D2C3".repeat(8);
    let out_single = SnapshotCommitTool
        .call(
            &ctx,
            &json!({
                "chapterNumber": 5,
                "expectedSha256": upper_sha,
                "snapshot": { "summary": "第五章快照" },
                "stopOnError": false,
                "leaseHolder": "agent-s",
                "leaseEtag": "etag-s"
            }),
        )
        .await
        .expect("single snapshot.commit ok");
    assert_eq!(
        out_single["seenParams"]["expectedSha256"],
        json!(upper_sha.to_ascii_lowercase())
    );

    // Happy path 2: single-item & multi-item chapterNumbers
    assert_eq!(
        SnapshotCommitTool
            .call(&ctx, &json!({ "chapterNumbers": [3] }))
            .await
            .expect("batch-1 snapshot.commit ok")["ok"],
        json!(true)
    );
    assert_eq!(
        SnapshotCommitTool
            .call(&ctx, &json!({ "chapterNumbers": [3, 4, 5] }))
            .await
            .expect("batch-3 snapshot.commit ok")["ok"],
        json!(true)
    );

    // Bridge error records snapshot_commit_failed
    let ctx_fail = ctx_with_mock_bridge(proj.clone(), |_op, _params| BridgeOutcome {
        ok: false,
        value: None,
        error: Some("快照提交失败".to_string()),
    });
    let err = SnapshotCommitTool
        .call(&ctx_fail, &json!({ "chapterNumber": 8 }))
        .await
        .expect_err("snapshot.commit bridge error must propagate");
    assert!(err.message.contains("快照提交失败"), "{}", err.message);

    let audit_path = tmp
        .0
        .join(".novel")
        .join("audit")
        .join("external-writes.jsonl");
    let audit_text = std::fs::read_to_string(&audit_path).expect("audit read");
    assert!(audit_text.contains("\"path\":\"snapshot.commit:ch-5\""));
    assert!(audit_text.contains("\"path\":\"snapshot.commit:batch\""));
    assert!(audit_text.contains("\"kind\":\"snapshot_commit_failed\""));

    // Invalid parameter branches
    let over_200_chs: Vec<u64> = (1..=201).collect();
    let huge_snap = json!({ "summary": "x".repeat(260 * 1024) });
    for bad in [
        json!([]),
        json!({ "commitAllStaged": false }),
        json!({ "chapterNumber": 100_001 }),
        json!({ "chapterNumbers": "not-array" }),
        json!({ "chapterNumbers": over_200_chs }),
        json!({ "chapterNumbers": [0] }),
        json!({ "chapterNumbers": [100_001] }),
        json!({ "chapterNumbers": ["1"] }),
        json!({ "chapterNumber": 1, "expectedSha256": 123 }),
        json!({ "chapterNumber": 1, "stopOnError": "yes" }),
        json!({ "chapterNumber": 1, "snapshot": huge_snap }),
        json!({ "chapterNumber": 1, "extra": 1 }),
    ] {
        assert_eq!(
            SnapshotCommitTool.call(&ctx, &bad).await.unwrap_err().code,
            INVALID_PARAMS,
            "snapshot.commit bad={bad}"
        );
    }
}

#[tokio::test]
async fn d01_entity_upsert_all_types_lists_relationships_and_error_branches() {
    let tmp = TempDirGuard::new("d01-entity-branches");
    let proj = tmp.0.to_string_lossy().to_string();
    let ctx = ctx_with_mock_bridge(proj.clone(), |op, params| match op {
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

    // All 6 valid entityType variants + relationship with empty note
    for et in [
        "location",
        "organization",
        "faction",
        "item",
        "event",
        "concept",
    ] {
        let out = EntityUpsertTool
            .call(
                &ctx,
                &json!({
                    "entityType": et,
                    "name": format!("实体-{et}"),
                    "summary": "有效描述",
                    "relationships": [{ "target": "目标", "relation": "关联", "note": "" }]
                }),
            )
            .await
            .expect("valid entityType ok");
        assert_eq!(out["ok"], json!(true));
    }

    // Bridge error propagation
    let ctx_err = ctx_with_mock_bridge(proj, |_op, _params| BridgeOutcome {
        ok: false,
        value: None,
        error: Some("实体写入失败".to_string()),
    });
    let bridge_err = EntityUpsertTool
        .call(
            &ctx_err,
            &json!({ "entityType": "item", "name": "玉佩", "summary": "传家之宝" }),
        )
        .await
        .expect_err("entity.upsert bridge failure");
    assert_eq!(bridge_err.code, INTERNAL_ERROR);
    assert!(bridge_err.message.contains("实体写入失败"));

    // Invalid parameter branches (covers validate_optional_string_list & validate_relationships_arg)
    let too_many_aliases: Vec<String> = (0..21).map(|i| format!("a{i}")).collect();
    let too_many_details: Vec<String> = (0..41).map(|i| format!("d{i}")).collect();
    let too_many_rels: Vec<Value> = (0..65)
        .map(|i| json!({ "target": format!("t{i}"), "relation": "友" }))
        .collect();

    for bad in [
        json!([]),
        json!({ "entityType": 123, "name": "x", "summary": "y" }),
        json!({ "entityType": "location", "name": 123, "summary": "y" }),
        json!({ "entityType": "location", "name": "x".repeat(81), "summary": "y" }),
        json!({ "entityType": "location", "name": "a\nb", "summary": "y" }),
        json!({ "entityType": "location", "name": "青云", "summary": 123 }),
        json!({ "entityType": "location", "name": "青云", "summary": "a\0b" }),
        json!({ "entityType": "location", "name": "青云", "summary": "s".repeat(4001) }),
        json!({ "entityType": "location", "name": "青云", "summary": "ok", "aliases": "not-arr" }),
        json!({ "entityType": "location", "name": "青云", "summary": "ok", "aliases": too_many_aliases }),
        json!({ "entityType": "location", "name": "青云", "summary": "ok", "aliases": [123] }),
        json!({ "entityType": "location", "name": "青云", "summary": "ok", "aliases": ["   "] }),
        json!({ "entityType": "location", "name": "青云", "summary": "ok", "aliases": ["a\0b"] }),
        json!({ "entityType": "location", "name": "青云", "summary": "ok", "aliases": ["a".repeat(65)] }),
        json!({ "entityType": "location", "name": "青云", "summary": "ok", "details": "not-arr" }),
        json!({ "entityType": "location", "name": "青云", "summary": "ok", "details": too_many_details }),
        json!({ "entityType": "location", "name": "青云", "summary": "ok", "details": [123] }),
        json!({ "entityType": "location", "name": "青云", "summary": "ok", "details": ["   "] }),
        json!({ "entityType": "location", "name": "青云", "summary": "ok", "details": ["a\0b"] }),
        json!({ "entityType": "location", "name": "青云", "summary": "ok", "details": ["d".repeat(501)] }),
        json!({ "entityType": "location", "name": "青云", "summary": "ok", "relationships": too_many_rels }),
        json!({ "entityType": "location", "name": "青云", "summary": "ok", "relationships": ["not-obj"] }),
        json!({ "entityType": "location", "name": "青云", "summary": "ok", "relationships": [{ "target": "甲", "relation": "友", "extra": 1 }] }),
        json!({ "entityType": "location", "name": "青云", "summary": "ok", "relationships": [{ "target": "  ", "relation": "友" }] }),
        json!({ "entityType": "location", "name": "青云", "summary": "ok", "relationships": [{ "target": "a\0b", "relation": "友" }] }),
        json!({ "entityType": "location", "name": "青云", "summary": "ok", "relationships": [{ "target": "t".repeat(81), "relation": "友" }] }),
        json!({ "entityType": "location", "name": "青云", "summary": "ok", "relationships": [{ "target": "甲", "relation": "  " }] }),
        json!({ "entityType": "location", "name": "青云", "summary": "ok", "relationships": [{ "target": "甲", "relation": "r\0x" }] }),
        json!({ "entityType": "location", "name": "青云", "summary": "ok", "relationships": [{ "target": "甲", "relation": "r".repeat(33) }] }),
        json!({ "entityType": "location", "name": "青云", "summary": "ok", "relationships": [{ "target": "甲", "relation": "友", "note": 123 }] }),
        json!({ "entityType": "location", "name": "青云", "summary": "ok", "relationships": [{ "target": "甲", "relation": "友", "note": "n\0x" }] }),
        json!({ "entityType": "location", "name": "青云", "summary": "ok", "relationships": [{ "target": "甲", "relation": "友", "note": "n".repeat(161) }] }),
        json!({ "entityType": "location", "name": "青云", "summary": "ok", "extra": 1 }),
    ] {
        assert_eq!(
            EntityUpsertTool.call(&ctx, &bad).await.unwrap_err().code,
            INVALID_PARAMS,
            "entity.upsert bad={bad}"
        );
    }
}
