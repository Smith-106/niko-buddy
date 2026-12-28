use super::{append_test_write, TempProject};
use crate::mcp_server::protocol::SERVER_VERSION;
use crate::mcp_server::registry::{McpTool, ToolError};
use crate::mcp_server::session::{SessionScope, ToolProfile};
use crate::mcp_server::tools::app_settings::{value_hash, ExternalWriteAudit};
use crate::mcp_server::tools::batch_export::MAX_BATCH_CHAPTERS;
use crate::mcp_server::tools::direct_write::{
    append_audit_line, direct_write, direct_write_with_audit, file_hash, open_audit_log,
    read_direct_writes, sync_audit_line, undo_direct_writes, DirectWriteAudit,
};
use crate::mcp_server::tools::shared::run_context_inspect_async;
use crate::mcp_server::tools::*;
use serde_json::{json, Value};
use std::path::Path;

#[test]
fn registry_contains_expected_tools() {
    let r = build_registry();
    assert_eq!(
        r.names(),
        vec![
            "app.ping",
            "app.status",
            "settings.schema",
            "settings.list",
            "settings.get",
            "settings.set",
            "project.state",
            "chapter.list",
            "chapter.read",
            "context.inspect",
            "canon.query",
            "canon.facts_known_by",
            "canon.episodes",
            "draft.list",
            "draft.read",
            "rules.get",
            "gate.check_mechanical",
            "context.prepare_write",
            "director.check",
            "workflow.next",
            "foreshadowing.list",
            "character.read",
            "outline.read",
            "style.exemplars",
            "chapter.search",
            "draft.diff",
            "audit.longform_health",
            "skills.list",
            "skills.get",
            "deduction.list",
            "deduction.read",
            "pipeline.run_chapter",
            "pipeline.status",
            "gate.run",
            "chapter.write",
            "draft.patch",
            "draft.record_review",
            "director.advance",
            "outline.generate",
            "outline.write",
            "character.upsert",
            "director.upsert_world",
            "director.commit_phase",
            "rules.upsert_book_rules",
            "compass.update",
            "foreshadowing.upsert",
            "subplot.upsert",
            "workflow.settle_arc",
            "chapter.batch",
            "export.run",
            "memory.write",
            "chapter.write_direct",
            "undo_last",
            "project.create",
            "project.open",
            "project.switch",
            "planning.list_scene_beats",
            "planning.upsert_scene_beat",
            "planning.list_storylines",
            "planning.upsert_storyline",
            "planning.list_chronicle",
            "planning.upsert_chronicle",
            "planning.inspect_state_ledger",
            "planning.upsert_character_state",
            "planning.upsert_emotional_arc",
            "planning.upsert_resource_ledger",
            "world.inspect",
            "world.upsert_section",
            "world.list_assets",
            "world.list_sources",
            "world.read_source",
            "world.list_genres",
            "world.set_genre",
            "character.list_auras",
            "character.get_aura",
            "character.inspect_states",
            "character.upsert_aura",
            "character.set_aura_binding",
            "review.analyze_impact",
            "review.follow_up_queue",
            "review.memory_lint",
            "review.list_anti_ai_rules",
            "review.update_anti_ai_rule",
            "creative.list_book_analyses",
            "creative.inspect_book_analysis",
            "creative.list_simulations",
            "creative.get_simulation_detail",
            "creative.inspect_hub",
            "creative.inspect_style_engine",
            "creative.inspect_market_radar",
            "creative.upsert_simulation",
            "creative.upsert_style_engine",
            "creative.read_book_analysis_chapters",
            "creative.compare_book_analyses",
            "creative.import_book_analysis_artifacts",
            "creative.upsert_writing_style_preset",
            "ops.workbench_overview",
            "ops.status_dashboard",
            "ops.export_readiness",
            "ops.diagnostics",
            "ops.list_backups",
            "ops.create_backup",
            "ops.export_book",
            "ui.list_views",
            "ui.navigate",
            "reference.inspect_pack",
            "reference.search_pack",
            "tools.describe",
            "tools.invoke",
            "workflow.prepare_chapter_bundle",
            "review.audit_bundle",
            "review.l9_diagnose",
            "draft.rollback_if_regressed",
            "snapshot.stage_candidate",
            "knowledge.search",
            "knowledge.list",
            "knowledge.read",
            "web.search",
            "web.read_page",
            "mcp.set_port",
            "mcp.sync_client_config",
            "draft.accept",
            "snapshot.commit",
            "entity.upsert",
            "canon.ingest_episode",
            "canon.upsert_entities",
            "canon.supersede_edges",
            "bulk.seed_planning_graph",
            "chapter.batch_import_verified",
            "draft.archive",
            "projection.rebuild_community_summary",
            "proposals.list",
            "proposals.resolve",
            "projection.retry_failed",
            "entity.merge_aliases",
            "audit.list_chase_debts",
            "audit.resolve_chase_debt",
            "snapshot.prune_orphans",
            "rules.upsert_invariants",
            "gate.check_secrecy_locks",
            "review.macro_fatigue_scan",
            "planning.upsert_pacing_blueprint",
            "audit.pacing_cadence",
            "chapter.commit_bundle",
            "batch.prepare_volume_pack",
            "review.compare_revisions",
            "foreshadowing.upcoming_calendar",
            "review.audit_character_voices",
            "planning.suggest_callbacks",
        ]
    );
}

#[test]
fn orchestration_tools_appear_in_tools_list_payload() {
    // names() 是内部内省，客户端看到的是 list() 的 JSON。两者分离才防得住
    // 「结构体在、impl 在、名字在断言里，但 tools/list 永远看不到」。
    let r = build_registry();
    let payload = r.list();
    let names: Vec<&str> = payload["tools"]
        .as_array()
        .expect("tools 必须是数组")
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    for name in [
        "director.advance",
        "outline.generate",
        "character.upsert",
        "chapter.batch",
        "export.run",
    ] {
        assert!(
            names.contains(&name),
            "tools/list 的 JSON 结果里没有 {name}；说明 build_registry() 漏注册",
        );
    }
    assert_eq!(names.len(), r.len(), "list() 与 registry 长度不一致");
}

#[test]
fn no_registered_tool_requires_auto_scope() {
    // satisfies(Auto) 自反是偏序语义：被要求时自己当然满足自己。
    // 真正要守的是「没有任何工具把 Auto 当 required」——只有这条能让组合档
    // 变成「被要求方」，从而出现语义歧义。
    let r = build_registry();
    let offenders: Vec<&'static str> = r
        .names()
        .into_iter()
        .filter(|n| r.required_scope(n) == Some(crate::mcp_server::session::SessionScope::Auto))
        .collect();
    assert!(
        offenders.is_empty(),
        "这些工具要求了 auto 档；auto 只能作被满足方：{offenders:?}"
    );
}

#[test]
fn every_tool_declares_object_schema() {
    // 客户端按 schema 生成参数；非 object 会让 MCP 客户端拒绝调用。
    let r = build_registry();
    let list = r.list();
    for tool in list["tools"].as_array().expect("array") {
        assert_eq!(
            tool["inputSchema"]["type"], "object",
            "tool {} schema must be object",
            tool["name"]
        );
        assert!(
            tool["description"]
                .as_str()
                .map(|d| !d.trim().is_empty())
                .unwrap_or(false),
            "tool {} must have a description",
            tool["name"]
        );
    }
}

// ── app.status / chapter.write 元数据 ───────────────────────────

#[tokio::test]
async fn app_status_defaults_to_read_only() {
    // 默认上下文（无调用方）就是最小权限：readOnly=true、scope=read、profile=full-legacy，
    // 且 version / mode / listen 三个既有字段的名称与结构都不变。
    let ctx = ToolContext::for_test();
    let out = AppStatusTool
        .call(&ctx, &json!({}))
        .await
        .expect("app.status 不依赖 AppHandle，必须成功");
    assert_eq!(out["readOnly"], json!(true), "{out}");
    assert_eq!(out["scope"], json!("read"), "{out}");
    assert_eq!(out["profile"], json!("full-legacy"), "{out}");
    assert_eq!(out["version"], json!(SERVER_VERSION), "{out}");
    assert_eq!(out["listen"], json!("127.0.0.1:0"), "{out}");
    assert!(out["mode"].is_string(), "mode 必须保留: {out}");

    let sub_ctx = ctx.for_caller_with_profile(SessionScope::Project, ToolProfile::WriterSub);
    let sub_out = AppStatusTool.call(&sub_ctx, &json!({})).await.expect("ok");
    assert_eq!(sub_out["scope"], json!("project"));
    assert_eq!(sub_out["profile"], json!("writer-sub"));
    assert_eq!(ctx.caller_profile, ToolProfile::FullLegacy);
}

#[tokio::test]
async fn app_status_read_only_tracks_the_request_scope() {
    use crate::mcp_server::session::SessionScope;
    let shared = ToolContext::for_test();
    for (caller, read_only) in [
        (SessionScope::Read, true),
        (SessionScope::Settings, false),
        (SessionScope::Project, false),
        (SessionScope::Auto, false),
        (SessionScope::Full, false),
    ] {
        let out = AppStatusTool
            .call(&shared.for_caller(caller), &json!({}))
            .await
            .expect("ok");
        assert_eq!(out["readOnly"], json!(read_only), "{caller:?}: {out}");
        assert_eq!(
            out["scope"],
            json!(caller.as_str()),
            "{caller:?} 的 scope 字符串不对: {out}"
        );
    }
    // 请求局部副本不得污染共享上下文：派生之后共享句柄仍是 Read，
    // 随后一次「没有调用方」的调用仍必须回到只读。
    assert_eq!(shared.caller_scope, SessionScope::Read);
    let after = AppStatusTool.call(&shared, &json!({})).await.expect("ok");
    assert_eq!(after["readOnly"], json!(true), "共享上下文被污染: {after}");
    assert_eq!(after["scope"], json!("read"), "{after}");
}

#[test]
fn chapter_write_metadata_points_at_qm_drafts() {
    // 描述是客户端看到的唯一目录线索：写的是 .qm-drafts 就不能说 .novel/drafts。
    let r = build_registry();
    let payload = r.list();
    let tool = payload["tools"]
        .as_array()
        .expect("tools 必须是数组")
        .iter()
        .find(|t| t["name"].as_str() == Some("chapter.write"))
        .expect("chapter.write 必须在 tools/list 里");
    let desc = tool["description"].as_str().expect("description");
    assert!(
        desc.contains(".qm-drafts"),
        "草稿目录是 .qm-drafts，描述却没写出来: {desc}"
    );
    assert!(
        !desc.contains(".novel/drafts"),
        "描述里不得再出现 .novel/drafts: {desc}"
    );
    // 只改文档字符串：权限仍是 Project（本次不动任何权限语义）。
    assert_eq!(
        r.required_scope("chapter.write"),
        Some(crate::mcp_server::session::SessionScope::Project)
    );
}

#[test]
fn settings_get_requires_key_argument() {
    // 参数校验不依赖 AppHandle，因此可以在无 tauri 环境里直接断言错误码。
    let tool = SettingsGetTool;
    assert_eq!(tool.input_schema()["required"], json!(["key"]));
}

// ── 一窗口全流程编排工具 ───────────────────────────────────────

#[test]
fn orchestration_tools_require_project_scope() {
    let r = build_registry();
    for name in [
        "director.advance",
        "outline.generate",
        "character.upsert",
        "chapter.batch",
        "export.run",
    ] {
        assert_eq!(
            r.required_scope(name),
            Some(crate::mcp_server::session::SessionScope::Project),
            "{name} 必须要求 Project 档（auto 档也应能满足它）"
        );
        assert!(
            crate::mcp_server::session::SessionScope::Auto
                .satisfies(r.required_scope(name).expect("scope")),
            "{name} 必须在 auto 档下可调"
        );
        assert!(
            !crate::mcp_server::session::SessionScope::Read
                .satisfies(r.required_scope(name).expect("scope")),
            "{name} 不得在只读档下可调"
        );
    }
}

#[tokio::test]
async fn character_upsert_rejects_unknown_role_before_bridge() {
    // 校验在状态桥之前完成：坏参数不应该先去碰项目文件。
    let ctx = ToolContext::for_test();
    let err = CharacterUpsertTool
        .call(
            &ctx,
            &json!({ "name": "甲", "role": "villain", "desire": "x", "flaw": "y" }),
        )
        .await
        .expect_err("role 不是三档之一必须报参数错");
    assert_eq!(err.code, crate::mcp_server::protocol::INVALID_PARAMS);
}

#[tokio::test]
async fn chapter_batch_validates_before_starting_anything() {
    let ctx = ToolContext::for_test();
    let empty = ChapterBatchTool
        .call(&ctx, &json!({ "requests": [] }))
        .await
        .expect_err("空批次必须报错");
    assert_eq!(empty.code, crate::mcp_server::protocol::INVALID_PARAMS);

    let too_many: Vec<Value> = (0..(MAX_BATCH_CHAPTERS + 1))
        .map(|i| json!({ "userRequest": format!("第 {i} 章") }))
        .collect();
    let oversized = ChapterBatchTool
        .call(&ctx, &json!({ "requests": too_many }))
        .await
        .expect_err("超上限必须报错");
    assert_eq!(oversized.code, crate::mcp_server::protocol::INVALID_PARAMS);

    // 单个元素坏掉时整批不启动（不会先起前三章再报错）。
    let bad_member = ChapterBatchTool
        .call(
            &ctx,
            &json!({ "requests": [
                { "userRequest": "好的" },
                { "userRequest": "   " },
            ] }),
        )
        .await
        .expect_err("空 userRequest 必须报错");
    assert_eq!(bad_member.code, crate::mcp_server::protocol::INVALID_PARAMS);
}

#[tokio::test]
async fn director_advance_caps_phase_count() {
    let ctx = ToolContext::for_test();
    let err = DirectorAdvanceTool
        .call(&ctx, &json!({ "maxPhases": 9 }))
        .await
        .expect_err("超过四阶段必须报错");
    assert_eq!(err.code, crate::mcp_server::protocol::INVALID_PARAMS);
}

#[tokio::test]
async fn outline_generate_requires_prompt() {
    let ctx = ToolContext::for_test();
    let err = OutlineGenerateTool
        .call(&ctx, &json!({}))
        .await
        .expect_err("缺 prompt 必须报错");
    assert_eq!(err.code, crate::mcp_server::protocol::INVALID_PARAMS);
}

#[tokio::test]
async fn export_run_reports_missing_app_handle() {
    // 无 AppHandle 时必须报内部错误（真实失败模式），不得伪造成功。
    let ctx = ToolContext::for_test();
    let err = ExportRunTool
        .call(&ctx, &json!({}))
        .await
        .expect_err("无 app 句柄不得成功");
    assert_eq!(err.code, crate::mcp_server::protocol::INTERNAL_ERROR);
}

#[test]
fn chapter_read_requires_chapter_argument() {
    let tool = ChapterReadTool;
    assert_eq!(tool.input_schema()["required"], json!(["chapter"]));
}

// ── context.inspect（只读上下文回读） ──────────────────────────────

#[test]
fn context_inspect_is_registered_with_read_scope() {
    let r = build_registry();
    assert_eq!(
        r.required_scope("context.inspect"),
        Some(crate::mcp_server::session::SessionScope::Read),
        "context.inspect 必须只需只读档"
    );
    // 原有 privileged 名单不变：只读回读不得进入授权面。
    assert!(
        !r.privileged_tools().contains(&"context.inspect"),
        "只读回读不得进 privileged 集合"
    );
    let payload = r.list();
    let tool = payload["tools"]
        .as_array()
        .expect("tools 必须是数组")
        .iter()
        .find(|t| t["name"].as_str() == Some("context.inspect"))
        .expect("context.inspect 必须在 tools/list 里");
    assert_eq!(tool["inputSchema"]["type"], json!("object"));
    assert_eq!(tool["inputSchema"]["required"], json!(["chapter"]));
}

#[test]
fn context_inspect_dimension_stays_a_string_so_no_production_key_is_dropped() {
    // 六维真源在前端 `SIX_REVIEW_DIMENSION_ORDER`。Rust 若再抄一份 enum，
    // 生产新增/改名维度时这里就会静默丢掉一维。所以 schema 只声明 string，
    // 合法性由前端真源拒绝——本用例钉住这个决定与六个键的可达性。
    let schema = ContextInspectTool.input_schema();
    let dim = &schema["properties"]["dimension"];
    assert_eq!(dim["type"], json!("string"));
    assert!(
        dim.get("enum").is_none(),
        "dimension 不得在 Rust 侧列 enum（会与生产真源漂移）: {dim}"
    );
    for key in [
        "thrill",
        "consistency",
        "pacing",
        "character",
        "continuity",
        "pull",
    ] {
        assert_eq!(
            json!({ "dimension": key })["dimension"].as_str(),
            Some(key),
            "合法六维键 {key} 必须能作为 string 传入"
        );
    }
}

#[test]
fn context_inspect_schema_declares_inspection_id_and_strict_keys() {
    let schema = ContextInspectTool.input_schema();
    assert_eq!(
        schema["properties"]["inspectionId"]["type"],
        json!("string")
    );
    assert_eq!(schema["properties"]["inspectionId"]["minLength"], json!(1));
    assert_eq!(schema["additionalProperties"], json!(false));
    assert!(schema["properties"]["promptOffset"]["description"]
        .as_str()
        .expect("offset 描述必须是字符串")
        .contains("UTF-16"));
}

#[tokio::test]
async fn context_inspect_rejects_unknown_keys_and_explicit_nulls_before_bridge() {
    let ctx = ToolContext::for_test();
    let cases = vec![
        json!({ "chapter": "1", "includePacks": true }),
        json!({ "chapter": "1", "extra": null }),
        json!({ "chapter": "1", "dimenion": "thrill" }),
        json!({ "chapter": "1", "extra": 1 }),
        json!({ "chapter": "1", "inspectionId": 42 }),
        json!({ "chapter": "1", "inspectionId": " " }),
        json!({ "chapter": null }),
        json!([]),
        Value::Null,
    ];
    for args in cases {
        let err = ContextInspectTool
            .call(&ctx, &args)
            .await
            .expect_err("未知键与必填项显式 null 必须在 bridge 前拒绝");
        assert_eq!(
            err.code,
            crate::mcp_server::protocol::INVALID_PARAMS,
            "args={args}: {err:?}"
        );
    }
    // 可选字段显式 null 会被 normalize_strict_object_args 剥离并放行至状态桥（无 AppHandle -> INTERNAL_ERROR）。
    for field in [
        "task",
        "inspectionId",
        "dimension",
        "includePack",
        "includeChapter",
        "allowRetrievalNetwork",
        "promptOffset",
        "promptLimit",
    ] {
        let mut args = json!({ "chapter": "1" });
        args[field] = Value::Null;
        let err = ContextInspectTool
            .call(&ctx, &args)
            .await
            .expect_err("可选 null 归一化后应直达状态桥并因缺 AppHandle 报内部错");
        assert_eq!(
            err.code,
            crate::mcp_server::protocol::INTERNAL_ERROR,
            "field={field} args={args}: {err:?}"
        );
    }
}

#[tokio::test]
async fn context_inspect_accepts_nonempty_inspection_id_before_bridge() {
    let ctx = ToolContext::for_test();
    let err = ContextInspectTool.call(&ctx, &json!({
        "chapter": "1", "inspectionId": "test-batch-id", "dimension": "thrill",
        "task": "冻结任务", "allowRetrievalNetwork": false, "promptOffset": 0, "promptLimit": 500
    })).await.expect_err("无 AppHandle 不得假成功");
    assert_eq!(err.code, crate::mcp_server::protocol::INTERNAL_ERROR);
}

#[tokio::test]
async fn context_inspect_rejects_wrong_types_before_the_bridge() {
    // 参数校验不依赖 AppHandle，因此可在无 tauri 环境里直接断言错误码。
    // 关键点："true" 这类字符串不得被当成布尔、负 offset / 0 limit 不得静默钳制。
    let ctx = ToolContext::for_test();
    let cases: [Value; 9] = [
        json!({}),
        json!({ "chapter": "   " }),
        json!({ "chapter": 3 }),
        json!({ "chapter": "1", "includePack": "true" }),
        json!({ "chapter": "1", "includeChapter": 1 }),
        json!({ "chapter": "1", "allowRetrievalNetwork": "yes" }),
        json!({ "chapter": "1", "promptOffset": -1 }),
        json!({ "chapter": "1", "promptLimit": 0 }),
        json!({ "chapter": "1", "promptLimit": 50_001 }),
    ];
    for args in cases {
        let err = ContextInspectTool
            .call(&ctx, &args)
            .await
            .expect_err("非法参数必须在状态桥之前被拒");
        assert_eq!(
            err.code,
            crate::mcp_server::protocol::INVALID_PARAMS,
            "args={args} 应报 INVALID_PARAMS，实际: {err:?}"
        );
    }
}

#[tokio::test]
async fn context_inspect_reports_missing_app_handle_as_internal() {
    // 参数合法时唯一失败点是「没有 AppHandle」——不得伪造成成功。
    let ctx = ToolContext::for_test();
    let err = ContextInspectTool
        .call(&ctx, &json!({ "chapter": "1", "dimension": "thrill" }))
        .await
        .expect_err("无 app 句柄不得成功");
    assert_eq!(err.code, crate::mcp_server::protocol::INTERNAL_ERROR);
}

#[tokio::test]
async fn context_inspect_async_polls_until_done_and_surfaces_failures() {
    let polls = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let polls_ref = polls.clone();
    let ok = run_context_inspect_async(
        json!({ "chapter": "1", "includePack": true }),
        std::time::Duration::from_millis(1),
        std::time::Duration::from_secs(2),
        move |q| {
            let p = polls_ref.clone();
            async move {
                match q.op.as_str() {
                    "context-inspect-start" => {
                        Ok(json!({ "status": "running", "jobId": "job-1" }))
                    }
                    "context-inspect-poll" => {
                        let n = p.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        if n == 0 {
                            Ok(json!({ "status": "running", "jobId": "job-1" }))
                        } else {
                            Ok(json!({ "status": "done", "jobId": "job-1", "value": { "contextPackBuilt": true } }))
                        }
                    }
                    other => Err(ToolError::internal(format!("unexpected op {other}"))),
                }
            }
        },
    )
    .await
    .expect("async poll should resolve");
    assert_eq!(ok["contextPackBuilt"], json!(true));
    assert_eq!(polls.load(std::sync::atomic::Ordering::SeqCst), 2);

    let err = run_context_inspect_async(
        json!({ "chapter": "1", "includePack": true }),
        std::time::Duration::from_millis(1),
        std::time::Duration::from_secs(2),
        |q| async move {
            match q.op.as_str() {
                "context-inspect-start" => Ok(json!({ "status": "running", "jobId": "job-2" })),
                "context-inspect-poll" => Ok(
                    json!({ "status": "failed", "jobId": "job-2", "error": "retrieval refused" }),
                ),
                other => Err(ToolError::internal(format!("unexpected op {other}"))),
            }
        },
    )
    .await
    .expect_err("failed job must error");
    assert_eq!(err.code, crate::mcp_server::protocol::INTERNAL_ERROR);
    assert!(err.message.contains("retrieval refused"));
}

#[test]
fn only_settings_set_is_write_like_and_it_declares_write_scope() {
    // 名字像写 + 声明写权限 = 一致；名字像写但 scope 仍是 Read 才是最危险的组合。
    let r = build_registry();
    let write_like = crate::mcp_server::contains_write_like_tool(&r);
    let privileged = r.privileged_tools();
    // 名字像写的必须都被授权（不能出现"名字像写但 scope=Read"）
    for name in &write_like {
        assert!(privileged.contains(name), "{name} 名字像写却没声明权限");
    }
    assert_eq!(
        privileged,
        vec![
            "settings.set",
            "pipeline.run_chapter",
            "pipeline.status",
            "gate.run",
            "chapter.write",
            "draft.patch",
            "draft.record_review",
            "director.advance",
            "outline.generate",
            "outline.write",
            "character.upsert",
            "director.upsert_world",
            "director.commit_phase",
            "rules.upsert_book_rules",
            "compass.update",
            "foreshadowing.upsert",
            "subplot.upsert",
            "workflow.settle_arc",
            "chapter.batch",
            "export.run",
            "memory.write",
            "chapter.write_direct",
            "undo_last",
            "project.create",
            "project.open",
            "project.switch",
            "planning.upsert_scene_beat",
            "planning.upsert_storyline",
            "planning.upsert_chronicle",
            "planning.upsert_character_state",
            "planning.upsert_emotional_arc",
            "planning.upsert_resource_ledger",
            "world.upsert_section",
            "world.set_genre",
            "character.upsert_aura",
            "character.set_aura_binding",
            "review.update_anti_ai_rule",
            "creative.upsert_simulation",
            "creative.upsert_style_engine",
            "creative.import_book_analysis_artifacts",
            "creative.upsert_writing_style_preset",
            "ops.create_backup",
            "ops.export_book",
            "ui.navigate",
            "draft.rollback_if_regressed",
            "snapshot.stage_candidate",
            "mcp.set_port",
            "mcp.sync_client_config",
            "draft.accept",
            "snapshot.commit",
            "entity.upsert",
            "canon.ingest_episode",
            "canon.upsert_entities",
            "canon.supersede_edges",
            "bulk.seed_planning_graph",
            "chapter.batch_import_verified",
            "draft.archive",
            "projection.rebuild_community_summary",
            "proposals.resolve",
            "projection.retry_failed",
            "entity.merge_aliases",
            "audit.resolve_chase_debt",
            "snapshot.prune_orphans",
            "rules.upsert_invariants",
            "planning.upsert_pacing_blueprint",
            "chapter.commit_bundle",
        ]
    );
    assert_eq!(
        r.required_scope("mcp.set_port"),
        Some(crate::mcp_server::session::SessionScope::Settings)
    );
    assert_eq!(
        r.required_scope("mcp.sync_client_config"),
        Some(crate::mcp_server::session::SessionScope::Settings)
    );
    assert_eq!(
        r.required_scope("settings.set"),
        Some(crate::mcp_server::session::SessionScope::Settings)
    );
    assert_eq!(
        r.required_scope("settings.get"),
        Some(crate::mcp_server::session::SessionScope::Read)
    );
    assert_eq!(r.required_scope("no.such.tool"), None);
}

#[test]
fn settings_audit_reports_a_write_failure() {
    let project = TempProject::new("settings-audit-failure");
    let (file, path) = open_audit_log(&project.0).expect("audit open");
    drop(file);
    let mut read_only = std::fs::File::open(&path).expect("audit readable");
    let record = ExternalWriteAudit {
        ts: "2026-01-01T00:00:00Z".into(),
        source: "external_agent",
        tool: "settings.set",
        key: "theme",
        before_hash: value_hash(&json!("before")),
        after_hash: value_hash(&json!("after")),
    };
    assert!(sync_audit_line(&mut read_only, &record).is_err());
    assert_eq!(std::fs::metadata(path).unwrap().len(), 0);
}

#[test]
fn audit_log_creates_dir_and_appends_one_line_per_write() {
    let project = TempProject::new("audit");
    append_test_write(&project, "/p/canon/a.md", Some("snap_1"));
    append_test_write(&project, "/p/canon/b.md", None);
    let audit = project
        .0
        .join(".novel")
        .join("audit")
        .join("external-writes.jsonl");
    let text = std::fs::read_to_string(&audit).expect("audit readable");
    assert_eq!(text.lines().count(), 2, "每次写入一行，append-only");
    assert!(text.contains("\"snapshot_ref\":\"snap_1\""));
    assert!(
        text.contains("\"snapshot_ref\":null"),
        "无快照要显式写 null"
    );
}

#[test]
fn read_direct_writes_ignores_settings_entries_and_keeps_order() {
    let project = TempProject::new("readaudit");
    // 混入一条 P1 的设置写入（没有 kind 字段）与一条坏行。
    let audit_dir = project.0.join(".novel").join("audit");
    std::fs::create_dir_all(&audit_dir).unwrap();
    let audit = audit_dir.join("external-writes.jsonl");
    std::fs::write(
        &audit,
        "{\"ts\":\"t0\",\"source\":\"external_agent\",\"tool\":\"settings.set\",\"key\":\"theme\",\"before_hash\":\"a\",\"after_hash\":\"b\"}
{ not json
",
    )
    .unwrap();
    append_test_write(&project, "/p/canon/a.md", Some("snap_a"));
    append_test_write(&project, "/p/canon/b.md", Some("snap_b"));

    let writes = read_direct_writes(&project.0).expect("read");
    assert_eq!(writes.len(), 2, "设置条目与坏行都不算直写");
    assert_eq!(writes[0].entry["path"], "/p/canon/a.md");
    assert_eq!(
        writes[1].entry["path"], "/p/canon/b.md",
        "顺序必须保持写入顺序"
    );
}

#[test]
fn read_direct_writes_skips_already_undone_entries() {
    // 回滚是栈：已撤销的直写不能再被 undo_last 选中，否则连调两次会重复还原
    // 同一条（用户以为退了两步，实际只退了一步）。
    let project = TempProject::new("undostack");
    append_test_write(&project, "/p/canon/a.md", Some("snap_a"));
    append_test_write(&project, "/p/canon/b.md", Some("snap_b"));

    // 模拟 b 被回滚过：追加一条 kind=undo 的审计。
    let (mut file, _path) = open_audit_log(&project.0).expect("audit");
    let record = DirectWriteAudit {
        ts: chrono::Utc::now().to_rfc3339(),
        source: "external_agent",
        tool: "undo_last",
        kind: "undo",
        path: "/p/canon/b.md",
        before_hash: "x".to_string(),
        after_hash: "y".to_string(),
        snapshot_ref: Some("snap_b".to_string()),
    };
    append_audit_line(&mut file, &record).expect("append undo");

    let writes = read_direct_writes(&project.0).expect("read");
    assert_eq!(writes.len(), 1, "已撤销的那条必须从栈里摘掉");
    assert_eq!(writes[0].entry["path"], "/p/canon/a.md");
    assert_eq!(writes[0].entry["snapshot_ref"], "snap_a");
}

#[test]
fn read_direct_writes_without_audit_file_says_so() {
    let project = TempProject::new("noaudit");
    let err = read_direct_writes(&project.0).unwrap_err();
    assert!(
        err.message.contains("没有可回滚的内容"),
        "错误要说清是没记录: {}",
        err.message
    );
}

#[test]
fn file_hash_distinguishes_absent_from_empty() {
    let project = TempProject::new("hash");
    let missing = project.0.join("nope.md");
    assert_eq!(file_hash(&missing).unwrap(), None, "不存在 ≠ 空文件");
    let empty = project.0.join("empty.md");
    std::fs::write(&empty, b"").unwrap();
    assert!(file_hash(&empty).unwrap().is_some(), "空文件也有 hash");
}

#[test]
fn direct_write_keeps_audit_when_pruning_fails() {
    let project = TempProject::new("prune-failure");
    let project_path = project.path_str();
    std::fs::create_dir_all(
        project
            .0
            .join(".novel")
            .join("snapshots")
            .join("snap_blocked.meta.json"),
    )
    .unwrap();
    let virtual_path = project.0.join("wiki").join("chapters").join("ch.md");
    let physical = project.0.join("QM").join("chapters").join("ch.md");
    let content = "\u{FEFF}written\r\n";
    let err = direct_write(
        &project_path,
        "chapter.write_direct",
        virtual_path.to_str().unwrap(),
        content,
    )
    .unwrap_err();
    assert!(err.message.contains("快照裁剪失败"), "{}", err.message);
    assert_eq!(std::fs::read(&physical).unwrap(), content.as_bytes());
    assert!(!virtual_path.exists());
    let audit_path = crate::mcp_server::writes::external_audit_path(&project.0).unwrap();
    let audit = std::fs::read_to_string(audit_path).unwrap();
    let kinds: Vec<_> = audit
        .lines()
        .map(|line| {
            serde_json::from_str::<Value>(line).unwrap()["kind"]
                .as_str()
                .unwrap()
                .to_owned()
        })
        .collect();
    assert_eq!(kinds, vec!["direct_write_intent", "direct_write"]);
    let writes = read_direct_writes(&project.0).unwrap();
    assert_eq!(writes.len(), 1);
    let identity = writes[0].identity.as_ref().unwrap();
    assert_eq!(identity.before_hash, "absent");
    assert_eq!(
        identity.after_hash,
        crate::mcp_server::writes::sha256_hex(content.as_bytes())
    );
    assert_eq!(Path::new(&identity.path), physical.canonicalize().unwrap());
}

#[test]
fn undo_conflict_blocks_older_same_target_but_audits_other_paths() {
    let project = TempProject::new("undo-conflict-order");
    let project_path = project.path_str();
    let dir = project.0.join("QM").join("chapters");
    let target = dir.join("target.md");
    let other = dir.join("other.md");
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(&target, b"\xEF\xBB\xBForiginal\xFF").unwrap();
    let write = |path: &Path, contents: &str| {
        direct_write(
            &project_path,
            "chapter.write_direct",
            path.to_str().unwrap(),
            contents,
        )
        .unwrap()
    };
    write(&target, "first");
    let created = write(&other, "new elsewhere");
    write(&target, "second");
    // 内容恰好与较老直写一致，但不能越过更新记录的冲突来还原它。
    std::fs::write(&target, b"first").unwrap();

    let err = undo_direct_writes(&project_path, 3).unwrap_err();
    assert!(
        err.message.contains("1 项已还原，2 项失败"),
        "{}",
        err.message
    );
    assert!(
        err.message.contains("未尝试这条更早的记录"),
        "{}",
        err.message
    );
    assert!(err
        .message
        .contains(created["snapshotRef"].as_str().unwrap()));
    assert_eq!(std::fs::read(&target).unwrap(), b"first");
    assert!(!other.exists());

    let audit_path = crate::mcp_server::writes::external_audit_path(&project.0).unwrap();
    let audit = std::fs::read_to_string(audit_path).unwrap();
    let undos: Vec<_> = audit
        .lines()
        .map(|line| serde_json::from_str::<Value>(line).unwrap())
        .filter(|entry| entry["kind"] == "undo")
        .collect();
    assert_eq!(undos.len(), 1);
    assert_eq!(undos[0]["snapshot_ref"], created["snapshotRef"]);
    assert_eq!(undos[0]["before_hash"], created["afterHash"]);
    assert_eq!(undos[0]["after_hash"], "absent");
}

#[test]
fn direct_write_does_not_modify_target_when_audit_intent_fails() {
    let project = TempProject::new("audit-intent-failure");
    let project_path = project.path_str();
    let target = project.0.join("QM").join("chapters").join("ch.md");
    std::fs::create_dir_all(target.parent().unwrap()).unwrap();
    std::fs::write(&target, b"original\r\n").unwrap();
    let err = direct_write_with_audit(
        &project_path,
        "chapter.write_direct",
        target.to_str().unwrap(),
        "new",
        |_, record| {
            assert_eq!(record.kind, "direct_write_intent");
            Err("synthetic audit failure".into())
        },
    )
    .unwrap_err();
    assert!(
        err.message.contains("synthetic audit failure"),
        "{}",
        err.message
    );
    assert_eq!(std::fs::read(&target).unwrap(), b"original\r\n");
    assert!(read_direct_writes(&project.0).unwrap().is_empty());
}

#[test]
fn direct_write_audit_serializes_all_required_fields() {
    // 验收要求：直写条目必须含 before_hash / after_hash / snapshot_ref。
    let record = DirectWriteAudit {
        ts: "t".to_string(),
        source: "external_agent",
        tool: "chapter.write_direct",
        kind: "direct_write",
        path: "/p/canon/a.md",
        before_hash: "b".to_string(),
        after_hash: "a".to_string(),
        snapshot_ref: Some("snap_x".to_string()),
    };
    let json = serde_json::to_value(&record).expect("serialize");
    for field in [
        "ts",
        "source",
        "tool",
        "kind",
        "path",
        "before_hash",
        "after_hash",
        "snapshot_ref",
    ] {
        assert!(json.get(field).is_some(), "审计缺字段 {field}: {json}");
    }
    assert_eq!(json["source"], "external_agent");
    assert_eq!(json["kind"], "direct_write");
}

#[test]
fn settings_set_requires_key_and_value_in_schema() {
    let tool = SettingsSetTool;
    assert_eq!(tool.input_schema()["required"], json!(["key", "value"]));
}

#[test]
fn value_hash_is_stable_and_distinguishes_types() {
    assert_eq!(value_hash(&json!("1")), value_hash(&json!("1")));
    assert_ne!(value_hash(&json!("1")), value_hash(&json!(1)));
    assert_ne!(value_hash(&json!(null)), value_hash(&json!(false)));
}

#[test]
fn aud_a10_cached_tool_names_matches_build_registry_and_reuses_slice() {
    let first = crate::mcp_server::tools::cached_tool_names();
    let second = crate::mcp_server::tools::cached_tool_names();
    assert_eq!(first.as_ptr(), second.as_ptr());
    assert_eq!(first, build_registry().names().as_slice());
    assert!(!first.is_empty());
}

// ===== pipeline.status 投影：additive 补 5 键，10 个老键名字/来源不变 =====
