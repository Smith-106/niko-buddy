//! 总管家 7 大域 MCP 能力拉齐（Steward-to-MCP Parity）协议层与安全边界单测。

use serde_json::{json, Value};

use crate::mcp_server::protocol::INVALID_PARAMS;
use crate::mcp_server::registry::McpTool;
use crate::mcp_server::session::{SessionScope, ToolProfile};
use crate::mcp_server::tools::*;

const ALL_STEWARD_READ_TOOLS: [&str; 29] = [
    "planning.list_scene_beats",
    "planning.list_storylines",
    "planning.list_chronicle",
    "planning.inspect_state_ledger",
    "world.inspect",
    "world.list_assets",
    "world.list_sources",
    "world.read_source",
    "world.list_genres",
    "character.list_auras",
    "character.get_aura",
    "character.inspect_states",
    "review.analyze_impact",
    "review.follow_up_queue",
    "review.memory_lint",
    "review.list_anti_ai_rules",
    "creative.list_book_analyses",
    "creative.inspect_book_analysis",
    "creative.list_simulations",
    "creative.get_simulation_detail",
    "creative.inspect_hub",
    "creative.inspect_style_engine",
    "creative.inspect_market_radar",
    "ops.workbench_overview",
    "ops.status_dashboard",
    "ops.export_readiness",
    "ops.diagnostics",
    "ops.list_backups",
    "ui.list_views",
];

const ALL_STEWARD_WRITE_TOOLS: [&str; 11] = [
    "planning.upsert_scene_beat",
    "planning.upsert_storyline",
    "planning.upsert_chronicle",
    "planning.upsert_character_state",
    "world.upsert_section",
    "world.set_genre",
    "character.upsert_aura",
    "character.set_aura_binding",
    "review.update_anti_ai_rule",
    "ops.export_book",
    "ui.navigate",
];

#[test]
fn steward_parity_scopes_rbac_and_hard_confirm_exclusions_hold() {
    let reg = build_registry();
    assert_eq!(reg.len(), 146);
    assert_eq!(reg.privileged_tools().len(), 66);

    for ref_tool in ["reference.inspect_pack", "reference.search_pack"] {
        assert_eq!(
            reg.required_scope(ref_tool),
            Some(SessionScope::Read),
            "{ref_tool} 必须严格声明 SessionScope::Read"
        );
        assert!(
            !reg.privileged_tools().contains(&ref_tool),
            "{ref_tool} 不得列入 privileged_tools"
        );
        for profile in ToolProfile::ALL {
            assert!(
                profile.allows(ref_tool),
                "{profile:?} 必须放行只读参考包工具 {ref_tool}"
            );
        }
    }

    // 1. 破坏性删除/恢复与内部 LLM 作业禁止工具绝不得被注册；draft.accept 仅限 Full 且 Reviewer 禁用。
    assert_eq!(reg.required_scope("draft.accept"), Some(SessionScope::Full));
    assert!(!ToolProfile::Reviewer.allows("draft.accept"));
    for forbidden in [
        "planning.delete_scene_beat",
        "planning.delete_storyline",
        "planning.delete_chronicle",
        "world.upsert_canon_fact",
        "character.delete_aura",
        "review.delete_anti_ai_rule",
        "ops.restore_backup",
        "ops.clean_orphan_cache",
        "ops.restore_trash_domain",
        "ops.update_model_route",
        "ops.toggle_mcp_server",
        "creative.start_book_analysis_job",
        "creative.start_simulation_job",
        "creative.generate_titles",
    ] {
        assert!(
            !reg.names().contains(&forbidden),
            "禁止注册高危/破坏性或 LLM 工具: {forbidden}"
        );
    }

    // 2. 29 个总管家只读工具：严格声明 SessionScope::Read，全 4 档 Profile 放行，绝不进 privileged。
    for name in ALL_STEWARD_READ_TOOLS {
        assert_eq!(
            reg.required_scope(name),
            Some(SessionScope::Read),
            "{name} 必须严格声明 SessionScope::Read"
        );
        assert!(
            !reg.privileged_tools().contains(&name),
            "{name} 不得列入 privileged_tools"
        );
        for profile in ToolProfile::ALL {
            assert!(profile.allows(name), "{profile:?} 必须放行只读工具 {name}");
        }
    }

    // 3. 11 个总管家写/动作工具：严格声明 SessionScope::Project，Reviewer 全量拒绝。
    for name in ALL_STEWARD_WRITE_TOOLS {
        assert_eq!(
            reg.required_scope(name),
            Some(SessionScope::Project),
            "{name} 必须严格声明 SessionScope::Project"
        );
        assert!(
            reg.privileged_tools().contains(&name),
            "{name} 必须列入 privileged_tools"
        );
        assert!(ToolProfile::FullLegacy.allows(name));
        if name == "ui.navigate" {
            // Issue #99: ui.navigate 收敛至 FullLegacy，不再暴露给 WriterSub / Architect
            assert!(
                !ToolProfile::WriterSub.allows(name),
                "WriterSub 不得再暴露 {name}"
            );
        } else {
            assert!(ToolProfile::WriterSub.allows(name));
        }
        assert!(
            !ToolProfile::Reviewer.allows(name),
            "Reviewer 必须物理隔离写/导航工具 {name}"
        );
        let (repl, msg) = ToolProfile::Reviewer.blocked_guidance(name);
        assert!(!repl.is_empty());
        assert!(msg.contains("read-only"));
        for alt in repl {
            assert!(ToolProfile::Reviewer.allows(alt));
            assert_eq!(reg.required_scope(alt), Some(SessionScope::Read));
        }
    }

    // 4. Architect 边界：放行规划/世界/灵魂，隐藏 UI 导航、去 AI 规则写与整书导出。
    for arch_allowed in [
        "planning.upsert_scene_beat",
        "planning.upsert_storyline",
        "planning.upsert_chronicle",
        "planning.upsert_character_state",
        "world.upsert_section",
        "world.set_genre",
        "character.upsert_aura",
        "character.set_aura_binding",
        "review.analyze_impact",
    ] {
        assert!(
            ToolProfile::Architect.allows(arch_allowed),
            "Architect 应放行 {arch_allowed}"
        );
    }
    for arch_denied in ["ui.navigate", "review.update_anti_ai_rule", "ops.export_book"] {
        assert!(
            !ToolProfile::Architect.allows(arch_denied),
            "Architect 必须隔离 {arch_denied}"
        );
    }
}

#[tokio::test]
async fn steward_tools_fail_closed_on_destructive_or_malformed_params() {
    let ctx = ToolContext::for_test();

    // 1) planning.upsert_scene_beat 拒绝整章 beats 覆写（未知字段，schema fail-closed）
    let err = PlanningUpsertSceneBeatTool
        .call(&ctx, &json!({ "chapterNumber": 1, "beats": [] }))
        .await
        .expect_err("beats array must be rejected");
    assert_eq!(err.code, INVALID_PARAMS);

    // 2) planning.upsert_chronicle 拒绝整份 calendar 替换
    let err = PlanningUpsertChronicleTool
        .call(
            &ctx,
            &json!({ "chapterNumber": 1, "event": "x", "calendar": {} }),
        )
        .await
        .expect_err("calendar replacement must be rejected");
    assert_eq!(err.code, INVALID_PARAMS);

    // 3) world.upsert_section 拒绝 mode="replace" 与空写入
    let err = WorldUpsertSectionTool
        .call(
            &ctx,
            &json!({ "layer": "axioms", "items": ["a"], "mode": "replace" }),
        )
        .await
        .expect_err("mode=replace must be rejected");
    assert_eq!(err.code, INVALID_PARAMS);
    let err_empty = WorldUpsertSectionTool
        .call(&ctx, &json!({}))
        .await
        .expect_err("empty mutation must be rejected");
    assert_eq!(err_empty.code, INVALID_PARAMS);

    // 4) world.read_source 拒绝路径遍历/盘符/绝对路径与非白名单目录（.novel / .niko-buddy / 根文件）
    for bad in [
        "../secret.md",
        "/etc/passwd",
        "C:/Windows/win.ini",
        "a\\..\\b.md",
        ".novel/status.json",
        ".niko-buddy/writing-skills.json",
        "AGENTS.md",
        "sources/",
    ] {
        let err = WorldReadSourceTool
            .call(&ctx, &json!({ "relativePath": bad }))
            .await
            .expect_err("unsafe or non-allowlisted source path must be rejected");
        assert_eq!(err.code, INVALID_PARAMS, "bad={bad}");
    }
    // 合法白名单路径（sources/、wiki/entities/、wiki/outlines/）通过入参校验并进入桥接层
    for good in [
        "sources/notes.md",
        "wiki/entities/lin-yuan.md",
        "wiki/outlines/vol1.md",
    ] {
        let err = WorldReadSourceTool
            .call(&ctx, &json!({ "relativePath": good, "maxChars": 1000 }))
            .await
            .expect_err("for_test has no live bridge");
        assert_ne!(
            err.code, INVALID_PARAMS,
            "good path must pass validation: {good}"
        );
    }

    // 4b) world.set_genre 与 creative.get_simulation_detail 严格对齐 TS 必填字段且拒绝废弃参数
    let err_genre_missing = WorldSetGenreTool
        .call(&ctx, &json!({}))
        .await
        .expect_err("missing genre must fail");
    assert_eq!(err_genre_missing.code, INVALID_PARAMS);
    let err_genre_extra = WorldSetGenreTool
        .call(&ctx, &json!({ "genre": "玄幻", "storyModeId": "legacy" }))
        .await
        .expect_err("unused storyModeId must be rejected");
    assert_eq!(err_genre_extra.code, INVALID_PARAMS);
    let err_sim_missing = CreativeGetSimulationDetailTool
        .call(&ctx, &json!({}))
        .await
        .expect_err("missing frameworkId must fail");
    assert_eq!(err_sim_missing.code, INVALID_PARAMS);
    let err_sim_extra = CreativeGetSimulationDetailTool
        .call(&ctx, &json!({ "frameworkId": "fw-1", "resultId": "res-1" }))
        .await
        .expect_err("unused resultId must be rejected");
    assert_eq!(err_sim_extra.code, INVALID_PARAMS);

    // 5) review.update_anti_ai_rule 拒绝 operation="delete" 与缺少 skillId
    let err = ReviewUpdateAntiAiRuleTool
        .call(
            &ctx,
            &json!({ "operation": "delete", "skillId": "project:1" }),
        )
        .await
        .expect_err("delete operation must be rejected");
    assert_eq!(err.code, INVALID_PARAMS);
    let err_toggle = ReviewUpdateAntiAiRuleTool
        .call(
            &ctx,
            &json!({ "operation": "toggle", "skillId": "project:1" }),
        )
        .await
        .expect_err("toggle without enabled must be rejected");
    assert_eq!(err_toggle.code, INVALID_PARAMS);

    // 6) character.set_aura_binding bind 缺 auraId 失败
    let err = CharacterSetAuraBindingTool
        .call(
            &ctx,
            &json!({ "operation": "bind", "characterName": "林渊" }),
        )
        .await
        .expect_err("bind without auraId must fail");
    assert_eq!(err.code, INVALID_PARAMS);

    // 7) review.analyze_impact 缺 before 且缺 chapterNumber 失败
    let err = ReviewAnalyzeImpactTool
        .call(&ctx, &json!({ "after": "改稿正文" }))
        .await
        .expect_err("missing before and chapterNumber must fail");
    assert_eq!(err.code, INVALID_PARAMS);

    // 8) ui.navigate 拒绝路径遍历、绝对路径、Windows 盘符/UNC 与缺参数
    for bad_fp in [
        "../secret.md",
        "/etc/passwd",
        "C:\\Windows\\win.ini",
        "\\\\server\\share\\x.md",
    ] {
        let err = UiNavigateTool
            .call(&ctx, &json!({ "action": "open_file", "filePath": bad_fp }))
            .await
            .expect_err("unsafe open_file path must fail");
        assert_eq!(err.code, INVALID_PARAMS, "bad_fp={bad_fp}");
    }
    let err_view = UiNavigateTool
        .call(&ctx, &json!({ "action": "open_view" }))
        .await
        .expect_err("open_view without view must fail");
    assert_eq!(err_view.code, INVALID_PARAMS);

    // 9) ops.export_book 拒绝非法 format/mode（含旧值 "full"）、路径遍历、绝对路径及 exports/ 外路径
    let err_fmt = OpsExportBookTool
        .call(&ctx, &json!({ "format": "exe" }))
        .await
        .expect_err("invalid export format must fail");
    assert_eq!(err_fmt.code, INVALID_PARAMS);
    let err_mode = OpsExportBookTool
        .call(&ctx, &json!({ "mode": "full" }))
        .await
        .expect_err("legacy mode='full' must fail in favor of 'all'");
    assert_eq!(err_mode.code, INVALID_PARAMS);
    for bad_ep in [
        "../escape.md",
        "/etc/passwd",
        "C:\\temp\\book.md",
        "\\\\server\\share\\book.md",
        "AGENTS.md",
        ".novel/exports/out.md",
        "exports/",
    ] {
        let err_path = OpsExportBookTool
            .call(&ctx, &json!({ "exportPath": bad_ep }))
            .await
            .expect_err("unsafe or out-of-sandbox exportPath must fail");
        assert_eq!(err_path.code, INVALID_PARAMS, "bad_ep={bad_ep}");
    }
    let err_good_export = OpsExportBookTool
        .call(
            &ctx,
            &json!({ "format": "markdown", "mode": "all", "exportPath": "exports/book.md" }),
        )
        .await
        .expect_err("for_test has no live bridge");
    assert_ne!(
        err_good_export.code, INVALID_PARAMS,
        "valid exports/book.md + mode='all' must pass validation"
    );

    // 10) 所有 40 个新工具的 input_schema 均严格声明 additionalProperties: false
    let reg = build_registry();
    let list = reg.list();
    let tools = list["tools"].as_array().expect("tools array");
    for name in ALL_STEWARD_READ_TOOLS
        .iter()
        .chain(ALL_STEWARD_WRITE_TOOLS.iter())
    {
        let entry = tools
            .iter()
            .find(|t| t["name"] == Value::String((*name).to_string()))
            .unwrap_or_else(|| panic!("missing tool in list(): {name}"));
        assert_eq!(
            entry["inputSchema"]["additionalProperties"],
            json!(false),
            "{name} must disallow additionalProperties"
        );
    }

    // 11) reference.inspect_pack / reference.search_pack 参数校验与 K-11 零 tech 隔离
    for bad_path in [
        "../secret.sqlite",
        ".git/pack.sqlite",
        "notes.txt",
        "bad\0.sqlite",
    ] {
        let err = ReferenceInspectPackTool
            .call(&ctx, &json!({ "packPath": bad_path }))
            .await
            .expect_err("unsafe packPath must be rejected");
        assert_eq!(err.code, INVALID_PARAMS, "bad_path={bad_path}");
    }
    let err_empty_q = ReferenceSearchPackTool
        .call(&ctx, &json!({ "query": "   " }))
        .await
        .expect_err("blank query must fail");
    assert_eq!(err_empty_q.code, INVALID_PARAMS);
    for forbidden_col in ["tech", "blocked", "unknown_kb"] {
        let err_col = ReferenceSearchPackTool
            .call(
                &ctx,
                &json!({ "query": "长篇节奏", "collections": [forbidden_col] }),
            )
            .await
            .expect_err("forbidden collection must fail");
        assert_eq!(err_col.code, INVALID_PARAMS, "col={forbidden_col}");
    }
    let err_limit = ReferenceSearchPackTool
        .call(&ctx, &json!({ "query": "伏笔", "limit": 99 }))
        .await
        .expect_err("limit > 25 must fail");
    assert_eq!(err_limit.code, INVALID_PARAMS);
    let err_valid_ref = ReferenceSearchPackTool
        .call(
            &ctx,
            &json!({
                "query": "人物弧光",
                "collections": ["craft", "lore"],
                "limit": 6
            }),
        )
        .await
        .expect_err("for_test has no live bridge");
    assert_ne!(
        err_valid_ref.code, INVALID_PARAMS,
        "valid reference.search_pack args must pass schema validation"
    );
}

#[tokio::test]
async fn steward_planning_and_world_character_param_branches_are_covered() {
    let ctx = ToolContext::for_test();

    async fn assert_passes_validation(tool: &dyn McpTool, ctx: &ToolContext, args: Value) {
        let err = tool
            .call(ctx, &args)
            .await
            .expect_err("for_test has no live bridge");
        assert_ne!(
            err.code,
            INVALID_PARAMS,
            "{} valid args failed validation: {} (args={})",
            tool.name(),
            err.message,
            args
        );
    }

    async fn assert_invalid_params(tool: &dyn McpTool, ctx: &ToolContext, args: Value) {
        let err = tool
            .call(ctx, &args)
            .await
            .expect_err("invalid args must fail");
        assert_eq!(
            err.code,
            INVALID_PARAMS,
            "{} expected INVALID_PARAMS (args={})",
            tool.name(),
            args
        );
    }

    // ── steward_planning.rs (8 tools) ──────────────────────────────────────
    assert_passes_validation(&PlanningListSceneBeatsTool, &ctx, json!({})).await;
    assert_passes_validation(
        &PlanningListSceneBeatsTool,
        &ctx,
        json!({ "chapterNumber": 3 }),
    )
    .await;
    assert_invalid_params(&PlanningListSceneBeatsTool, &ctx, json!({ "unknown": 1 })).await;
    assert_invalid_params(
        &PlanningListSceneBeatsTool,
        &ctx,
        json!({ "chapterNumber": 0 }),
    )
    .await;

    assert_passes_validation(
        &PlanningUpsertSceneBeatTool,
        &ctx,
        json!({ "chapterNumber": 1 }),
    )
    .await;
    assert_passes_validation(
        &PlanningUpsertSceneBeatTool,
        &ctx,
        json!({
            "chapterNumber": 2,
            "volumeNumber": 1,
            "chapterTitle": "风起",
            "chapterGoal": "引出悬念",
            "beatId": "b-1",
            "title": "夜探",
            "entryState": "雨夜",
            "goal": "夺图",
            "keyChoice": "硬闯",
            "consequence": "暴露",
            "exitState": "逃脱",
            "sceneFunction": "hook",
            "pov": "林渊",
            "characters": ["林渊", "苏青"],
            "targetWords": 3200
        }),
    )
    .await;
    assert_invalid_params(
        &PlanningUpsertSceneBeatTool,
        &ctx,
        json!({ "chapterNumber": null }),
    )
    .await;
    assert_invalid_params(
        &PlanningUpsertSceneBeatTool,
        &ctx,
        json!({ "chapterNumber": 1, "sceneFunction": "bad" }),
    )
    .await;
    assert_invalid_params(
        &PlanningUpsertSceneBeatTool,
        &ctx,
        json!({ "chapterNumber": 1, "targetWords": 999999 }),
    )
    .await;

    assert_passes_validation(&PlanningListStorylinesTool, &ctx, json!({})).await;
    assert_passes_validation(
        &PlanningListStorylinesTool,
        &ctx,
        json!({ "status": "active" }),
    )
    .await;
    assert_invalid_params(
        &PlanningListStorylinesTool,
        &ctx,
        json!({ "unknown": true }),
    )
    .await;
    assert_invalid_params(
        &PlanningListStorylinesTool,
        &ctx,
        json!({ "status": "invalid" }),
    )
    .await;

    assert_passes_validation(
        &PlanningUpsertStorylineTool,
        &ctx,
        json!({
            "id": "sl-1",
            "title": "复仇线",
            "status": "active",
            "startChapter": 1,
            "targetResolutionChapter": 20,
            "resolvedChapter": 18,
            "lastSeenChapter": 5,
            "relatedCharacters": ["林渊"],
            "summary": "主线推进",
            "progressNote": "进行中",
            "notes": "备注",
            "abandoned": false
        }),
    )
    .await;
    assert_invalid_params(&PlanningUpsertStorylineTool, &ctx, json!({})).await;
    assert_invalid_params(&PlanningUpsertStorylineTool, &ctx, json!({ "unknown": 1 })).await;
    assert_invalid_params(
        &PlanningUpsertStorylineTool,
        &ctx,
        json!({ "title": "x", "abandoned": "yes" }),
    )
    .await;

    assert_passes_validation(&PlanningListChronicleTool, &ctx, json!({})).await;
    assert_passes_validation(
        &PlanningListChronicleTool,
        &ctx,
        json!({ "fromChapter": 1, "toChapter": 10, "era": "元历" }),
    )
    .await;
    assert_invalid_params(&PlanningListChronicleTool, &ctx, json!({ "unknown": 1 })).await;
    assert_invalid_params(
        &PlanningListChronicleTool,
        &ctx,
        json!({ "fromChapter": 0 }),
    )
    .await;

    assert_passes_validation(
        &PlanningUpsertChronicleTool,
        &ctx,
        json!({
            "chapterNumber": 5,
            "event": "大比开幕",
            "calendarLabel": "元历三年秋",
            "era": "元历",
            "importance": "turning_point"
        }),
    )
    .await;
    assert_invalid_params(
        &PlanningUpsertChronicleTool,
        &ctx,
        json!({ "chapterNumber": null, "event": "x" }),
    )
    .await;
    assert_invalid_params(
        &PlanningUpsertChronicleTool,
        &ctx,
        json!({ "chapterNumber": 1, "event": "   " }),
    )
    .await;
    assert_invalid_params(
        &PlanningUpsertChronicleTool,
        &ctx,
        json!({ "chapterNumber": 1, "event": "x", "importance": "bad" }),
    )
    .await;

    assert_passes_validation(&PlanningInspectStateLedgerTool, &ctx, json!({})).await;
    assert_passes_validation(
        &PlanningInspectStateLedgerTool,
        &ctx,
        json!({ "characterName": "林渊" }),
    )
    .await;
    assert_invalid_params(
        &PlanningInspectStateLedgerTool,
        &ctx,
        json!({ "unknown": 1 }),
    )
    .await;
    assert_invalid_params(
        &PlanningInspectStateLedgerTool,
        &ctx,
        json!({ "characterName": 123 }),
    )
    .await;

    assert_passes_validation(
        &PlanningUpsertCharacterStateTool,
        &ctx,
        json!({ "characterName": "林渊", "itemBalance": null }),
    )
    .await;
    assert_passes_validation(
        &PlanningUpsertCharacterStateTool,
        &ctx,
        json!({
            "characterName": "林渊",
            "chapterNumber": 5,
            "deathChapter": 99,
            "currentLocation": "青云宗",
            "status": "受伤",
            "equipment": ["青霜剑"],
            "abilities": ["御剑"],
            "realm": "筑基",
            "stage": "中期",
            "system": "修仙",
            "bottleneck": "灵气不足",
            "powerNote": "稳固",
            "note": "备注",
            "itemName": "灵石",
            "itemBalance": 120.5,
            "itemUnit": "枚",
            "isAlive": true
        }),
    )
    .await;
    assert_invalid_params(
        &PlanningUpsertCharacterStateTool,
        &ctx,
        json!({ "unknown": 1 }),
    )
    .await;
    assert_invalid_params(
        &PlanningUpsertCharacterStateTool,
        &ctx,
        json!({ "characterName": "   " }),
    )
    .await;
    assert_invalid_params(
        &PlanningUpsertCharacterStateTool,
        &ctx,
        json!({ "characterName": "林渊", "itemBalance": "nan" }),
    )
    .await;
    assert_invalid_params(
        &PlanningUpsertCharacterStateTool,
        &ctx,
        json!({ "characterName": "林渊", "isAlive": "true" }),
    )
    .await;

    // ── steward_world_character.rs (12 tools) ──────────────────────────────
    assert_passes_validation(&WorldInspectTool, &ctx, json!({})).await;
    assert_passes_validation(&WorldInspectTool, &ctx, json!({ "layer": "axioms" })).await;
    assert_invalid_params(&WorldInspectTool, &ctx, json!({ "unknown": 1 })).await;
    assert_invalid_params(&WorldInspectTool, &ctx, json!({ "layer": "nope" })).await;

    assert_passes_validation(
        &WorldUpsertSectionTool,
        &ctx,
        json!({
            "worldType": "东方玄幻",
            "layer": "axioms",
            "items": ["灵气复苏"],
            "mode": "merge",
            "realityPolicy": { "hardMagic": true },
            "axiomsStructured": [{ "name": "守恒" }],
            "powerSystems": [{ "name": "境界" }],
            "locations": [{ "name": "青云" }],
            "planes": [{ "name": "人界" }]
        }),
    )
    .await;
    assert_invalid_params(&WorldUpsertSectionTool, &ctx, json!({ "unknown": 1 })).await;
    assert_invalid_params(
        &WorldUpsertSectionTool,
        &ctx,
        json!({ "realityPolicy": "bad" }),
    )
    .await;
    assert_invalid_params(
        &WorldUpsertSectionTool,
        &ctx,
        json!({ "axiomsStructured": "bad" }),
    )
    .await;
    assert_invalid_params(
        &WorldUpsertSectionTool,
        &ctx,
        json!({ "locations": vec![json!({}); 81] }),
    )
    .await;
    assert_invalid_params(&WorldUpsertSectionTool, &ctx, json!({ "planes": [1] })).await;

    assert_passes_validation(&WorldListAssetsTool, &ctx, json!({})).await;
    assert_passes_validation(&WorldListAssetsTool, &ctx, json!({ "libraryId": "lib-1" })).await;
    assert_invalid_params(&WorldListAssetsTool, &ctx, json!({ "unknown": 1 })).await;
    assert_invalid_params(&WorldListAssetsTool, &ctx, json!({ "libraryId": 42 })).await;

    assert_passes_validation(&WorldListSourcesTool, &ctx, json!({})).await;
    assert_invalid_params(&WorldListSourcesTool, &ctx, json!({ "unknown": 1 })).await;

    assert_passes_validation(
        &WorldReadSourceTool,
        &ctx,
        json!({ "relativePath": "sources/notes.md" }),
    )
    .await;
    assert_invalid_params(&WorldReadSourceTool, &ctx, json!({ "unknown": 1 })).await;
    assert_invalid_params(&WorldReadSourceTool, &ctx, json!({ "relativePath": 123 })).await;
    assert_invalid_params(
        &WorldReadSourceTool,
        &ctx,
        json!({ "relativePath": "sources/notes.md", "maxChars": 10 }),
    )
    .await;

    assert_passes_validation(&WorldListGenresTool, &ctx, json!({})).await;
    assert_invalid_params(&WorldListGenresTool, &ctx, json!({ "unknown": 1 })).await;

    assert_passes_validation(&WorldSetGenreTool, &ctx, json!({ "genre": "玄幻" })).await;
    assert_invalid_params(&WorldSetGenreTool, &ctx, json!({ "genre": "   " })).await;

    assert_passes_validation(&CharacterListAurasTool, &ctx, json!({})).await;
    assert_invalid_params(&CharacterListAurasTool, &ctx, json!({ "unknown": 1 })).await;

    assert_passes_validation(
        &CharacterGetAuraTool,
        &ctx,
        json!({ "auraId": "aura-1", "name": "冷峻剑客" }),
    )
    .await;
    assert_invalid_params(&CharacterGetAuraTool, &ctx, json!({})).await;
    assert_invalid_params(&CharacterGetAuraTool, &ctx, json!({ "unknown": 1 })).await;

    assert_passes_validation(&CharacterInspectStatesTool, &ctx, json!({})).await;
    assert_passes_validation(
        &CharacterInspectStatesTool,
        &ctx,
        json!({ "characterName": "林渊" }),
    )
    .await;
    assert_invalid_params(&CharacterInspectStatesTool, &ctx, json!({ "unknown": 1 })).await;
    assert_invalid_params(
        &CharacterInspectStatesTool,
        &ctx,
        json!({ "characterName": 99 }),
    )
    .await;

    assert_passes_validation(
        &CharacterUpsertAuraTool,
        &ctx,
        json!({
            "auraId": "a-1",
            "name": "剑修",
            "category": "主角",
            "sourceNote": "s",
            "corpus": "c",
            "styleDescription": "sd",
            "behaviorRules": "br",
            "boundaries": "b",
            "notes": "n",
            "expressionDna": "ed",
            "mentalModel": "mm",
            "decisionHeuristics": "dh",
            "valueAntiPatterns": "va",
            "honestyBoundaries": "hb"
        }),
    )
    .await;
    assert_invalid_params(&CharacterUpsertAuraTool, &ctx, json!({})).await;
    assert_invalid_params(&CharacterUpsertAuraTool, &ctx, json!({ "unknown": 1 })).await;
    assert_invalid_params(
        &CharacterUpsertAuraTool,
        &ctx,
        json!({ "name": "x", "category": 123 }),
    )
    .await;

    assert_passes_validation(
        &CharacterSetAuraBindingTool,
        &ctx,
        json!({
            "operation": "bind",
            "characterName": "林渊",
            "auraId": "a-1",
            "aliases": ["林师兄"]
        }),
    )
    .await;
    assert_passes_validation(
        &CharacterSetAuraBindingTool,
        &ctx,
        json!({ "operation": "unbind", "characterName": "林渊" }),
    )
    .await;
    assert_invalid_params(&CharacterSetAuraBindingTool, &ctx, json!({ "unknown": 1 })).await;
    assert_invalid_params(
        &CharacterSetAuraBindingTool,
        &ctx,
        json!({ "operation": "bad", "characterName": "林渊" }),
    )
    .await;
    assert_invalid_params(
        &CharacterSetAuraBindingTool,
        &ctx,
        json!({ "operation": "bind", "characterName": "   ", "auraId": "a-1" }),
    )
    .await;
}

#[tokio::test]
async fn steward_review_creative_ops_nav_and_reference_branches_are_covered() {
    let ctx = ToolContext::for_test();

    async fn assert_passes_validation(tool: &dyn McpTool, ctx: &ToolContext, args: Value) {
        let err = tool
            .call(ctx, &args)
            .await
            .expect_err("for_test has no live bridge");
        assert_ne!(
            err.code,
            INVALID_PARAMS,
            "{} valid args failed validation: {} (args={})",
            tool.name(),
            err.message,
            args
        );
    }

    async fn assert_invalid_params(tool: &dyn McpTool, ctx: &ToolContext, args: Value) {
        let err = tool
            .call(ctx, &args)
            .await
            .expect_err("invalid args must fail");
        assert_eq!(
            err.code,
            INVALID_PARAMS,
            "{} expected INVALID_PARAMS (args={})",
            tool.name(),
            args
        );
    }

    // ── steward_review_creative.rs (12 tools) ──────────────────────────────
    assert_passes_validation(
        &ReviewAnalyzeImpactTool,
        &ctx,
        json!({
            "chapterNumber": 3,
            "before": "旧正文",
            "after": "新正文",
            "changedTerms": ["青云剑"]
        }),
    )
    .await;
    assert_passes_validation(
        &ReviewAnalyzeImpactTool,
        &ctx,
        json!({ "chapterNumber": 3, "before": null, "after": "新正文" }),
    )
    .await;
    assert_invalid_params(&ReviewAnalyzeImpactTool, &ctx, json!({ "unknown": 1 })).await;
    assert_invalid_params(&ReviewAnalyzeImpactTool, &ctx, json!({ "after": 123 })).await;
    assert_invalid_params(
        &ReviewAnalyzeImpactTool,
        &ctx,
        json!({ "chapterNumber": 1, "before": 42, "after": "新正文" }),
    )
    .await;

    assert_passes_validation(&ReviewFollowUpQueueTool, &ctx, json!({})).await;
    assert_invalid_params(&ReviewFollowUpQueueTool, &ctx, json!({ "unknown": 1 })).await;

    assert_passes_validation(&ReviewMemoryLintTool, &ctx, json!({})).await;
    assert_passes_validation(
        &ReviewMemoryLintTool,
        &ctx,
        json!({ "chapters": [1, 2, 3] }),
    )
    .await;
    assert_invalid_params(&ReviewMemoryLintTool, &ctx, json!({ "unknown": 1 })).await;
    assert_invalid_params(&ReviewMemoryLintTool, &ctx, json!({ "chapters": [0] })).await;

    assert_passes_validation(&ReviewListAntiAiRulesTool, &ctx, json!({})).await;
    assert_invalid_params(&ReviewListAntiAiRulesTool, &ctx, json!({ "unknown": 1 })).await;

    assert_passes_validation(
        &ReviewUpdateAntiAiRuleTool,
        &ctx,
        json!({
            "operation": "create",
            "name": "禁套话",
            "description": "去除翻译腔",
            "content": "禁止使用...",
            "enabled": true
        }),
    )
    .await;
    assert_passes_validation(
        &ReviewUpdateAntiAiRuleTool,
        &ctx,
        json!({ "operation": "toggle", "skillId": "project:1", "enabled": false }),
    )
    .await;
    assert_passes_validation(
        &ReviewUpdateAntiAiRuleTool,
        &ctx,
        json!({ "operation": "set_default", "skillId": "project:1" }),
    )
    .await;
    assert_passes_validation(
        &ReviewUpdateAntiAiRuleTool,
        &ctx,
        json!({ "operation": "reset_builtin", "skillId": "builtin:1" }),
    )
    .await;
    assert_invalid_params(&ReviewUpdateAntiAiRuleTool, &ctx, json!({ "unknown": 1 })).await;
    assert_invalid_params(
        &ReviewUpdateAntiAiRuleTool,
        &ctx,
        json!({ "operation": "update" }),
    )
    .await;
    assert_invalid_params(
        &ReviewUpdateAntiAiRuleTool,
        &ctx,
        json!({ "operation": "create", "enabled": "yes" }),
    )
    .await;

    assert_passes_validation(&CreativeListBookAnalysesTool, &ctx, json!({})).await;
    assert_invalid_params(&CreativeListBookAnalysesTool, &ctx, json!({ "unknown": 1 })).await;

    assert_passes_validation(
        &CreativeInspectBookAnalysisTool,
        &ctx,
        json!({ "bookId": "book-1" }),
    )
    .await;
    assert_invalid_params(
        &CreativeInspectBookAnalysisTool,
        &ctx,
        json!({ "unknown": 1 }),
    )
    .await;
    assert_invalid_params(
        &CreativeInspectBookAnalysisTool,
        &ctx,
        json!({ "bookId": "   " }),
    )
    .await;
    assert_invalid_params(
        &CreativeInspectBookAnalysisTool,
        &ctx,
        json!({ "bookId": 123 }),
    )
    .await;

    assert_passes_validation(&CreativeListSimulationsTool, &ctx, json!({})).await;
    assert_invalid_params(&CreativeListSimulationsTool, &ctx, json!({ "unknown": 1 })).await;

    assert_passes_validation(
        &CreativeGetSimulationDetailTool,
        &ctx,
        json!({ "frameworkId": "fw-1" }),
    )
    .await;
    assert_invalid_params(
        &CreativeGetSimulationDetailTool,
        &ctx,
        json!({ "frameworkId": "   " }),
    )
    .await;

    assert_passes_validation(&CreativeInspectHubTool, &ctx, json!({})).await;
    assert_invalid_params(&CreativeInspectHubTool, &ctx, json!({ "unknown": 1 })).await;

    assert_passes_validation(&CreativeInspectStyleEngineTool, &ctx, json!({})).await;
    assert_invalid_params(
        &CreativeInspectStyleEngineTool,
        &ctx,
        json!({ "unknown": 1 }),
    )
    .await;

    assert_passes_validation(&CreativeInspectMarketRadarTool, &ctx, json!({})).await;
    assert_passes_validation(
        &CreativeInspectMarketRadarTool,
        &ctx,
        json!({ "query": "爽点", "genre": "玄幻", "limit": 20 }),
    )
    .await;
    assert_invalid_params(
        &CreativeInspectMarketRadarTool,
        &ctx,
        json!({ "unknown": 1 }),
    )
    .await;
    assert_invalid_params(
        &CreativeInspectMarketRadarTool,
        &ctx,
        json!({ "limit": 500 }),
    )
    .await;

    // ── steward_ops_nav.rs (8 tools) ───────────────────────────────────────
    for ro_tool in [
        &OpsWorkbenchOverviewTool as &dyn McpTool,
        &OpsStatusDashboardTool,
        &OpsExportReadinessTool,
        &OpsDiagnosticsTool,
        &OpsListBackupsTool,
    ] {
        assert_passes_validation(ro_tool, &ctx, json!({})).await;
        assert_invalid_params(ro_tool, &ctx, json!({ "unknown": 1 })).await;
    }

    assert_passes_validation(
        &OpsExportBookTool,
        &ctx,
        json!({
            "format": "epub",
            "exportPath": "exports/vol1.epub",
            "mode": "range",
            "startChapter": 1,
            "endChapter": 10,
            "includeDrafts": true,
            "title": "青云志",
            "author": "无名"
        }),
    )
    .await;
    assert_invalid_params(&OpsExportBookTool, &ctx, json!({ "unknown": 1 })).await;
    assert_invalid_params(&OpsExportBookTool, &ctx, json!({ "startChapter": 0 })).await;
    assert_invalid_params(&OpsExportBookTool, &ctx, json!({ "includeDrafts": "yes" })).await;

    assert_passes_validation(&UiListViewsTool, &ctx, json!({})).await;
    assert_passes_validation(&UiListViewsTool, &ctx, json!({ "domain": "writing" })).await;
    assert_invalid_params(&UiListViewsTool, &ctx, json!({ "unknown": 1 })).await;
    assert_invalid_params(&UiListViewsTool, &ctx, json!({ "domain": "invalid" })).await;

    assert_passes_validation(
        &UiNavigateTool,
        &ctx,
        json!({ "action": "open_view", "view": "outline" }),
    )
    .await;
    assert_passes_validation(
        &UiNavigateTool,
        &ctx,
        json!({ "action": "open_file", "filePath": "chapters/001.md" }),
    )
    .await;
    assert_invalid_params(&UiNavigateTool, &ctx, json!({ "unknown": 1 })).await;
    assert_invalid_params(&UiNavigateTool, &ctx, json!({ "action": "bad" })).await;
    assert_invalid_params(&UiNavigateTool, &ctx, json!({ "action": "open_file" })).await;

    // ── reference_pack_read.rs (2 tools) ───────────────────────────────────
    assert_passes_validation(&ReferenceInspectPackTool, &ctx, json!({})).await;
    assert_passes_validation(&ReferenceInspectPackTool, &ctx, json!({ "packPath": null })).await;
    assert_passes_validation(
        &ReferenceInspectPackTool,
        &ctx,
        json!({ "packPath": "   " }),
    )
    .await;
    assert_passes_validation(
        &ReferenceInspectPackTool,
        &ctx,
        json!({ "packPath": "packs/ref.sqlite3" }),
    )
    .await;
    assert_passes_validation(
        &ReferenceInspectPackTool,
        &ctx,
        json!({ "packPath": "packs\\ref.db" }),
    )
    .await;
    assert_invalid_params(&ReferenceInspectPackTool, &ctx, json!({ "unknown": 1 })).await;
    assert_invalid_params(&ReferenceInspectPackTool, &ctx, json!({ "packPath": 123 })).await;
    let overlong_path = format!("{}.sqlite", "a".repeat(520));
    assert_invalid_params(
        &ReferenceInspectPackTool,
        &ctx,
        json!({ "packPath": overlong_path }),
    )
    .await;

    assert_passes_validation(
        &ReferenceSearchPackTool,
        &ctx,
        json!({
            "query": "冲突",
            "packPath": "packs/ref.db",
            "collections": ["craft", "craft", "stem_ref"],
            "limit": 10
        }),
    )
    .await;
    assert_passes_validation(
        &ReferenceSearchPackTool,
        &ctx,
        json!({ "query": "冲突", "collections": null, "limit": null }),
    )
    .await;
    assert_passes_validation(
        &ReferenceSearchPackTool,
        &ctx,
        json!({ "query": "冲突", "collections": [] }),
    )
    .await;
    assert_invalid_params(&ReferenceSearchPackTool, &ctx, json!({ "unknown": 1 })).await;
    assert_invalid_params(&ReferenceSearchPackTool, &ctx, json!({ "query": 123 })).await;
    assert_invalid_params(
        &ReferenceSearchPackTool,
        &ctx,
        json!({ "query": "冲突", "collections": "craft" }),
    )
    .await;
    assert_invalid_params(
        &ReferenceSearchPackTool,
        &ctx,
        json!({ "query": "冲突", "collections": ["craft", "lore", "stem_ref", "craft", "lore", "stem_ref", "craft"] }),
    )
    .await;
    assert_invalid_params(
        &ReferenceSearchPackTool,
        &ctx,
        json!({ "query": "冲突", "collections": [123] }),
    )
    .await;
    assert_invalid_params(
        &ReferenceSearchPackTool,
        &ctx,
        json!({ "query": "冲突", "packPath": "../x.sqlite" }),
    )
    .await;
}
