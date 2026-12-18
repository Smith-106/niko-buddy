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
    assert_eq!(reg.len(), 98);
    assert_eq!(reg.privileged_tools().len(), 37);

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

    // 1. Draft-first & hard_confirm 禁止工具绝不得被注册。
    for forbidden in [
        "draft.accept",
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
        assert!(ToolProfile::WriterSub.allows(name));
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

    // 4. Architect 边界：放行规划/世界/灵魂/导航，隐藏去 AI 规则写与整书导出。
    for arch_allowed in [
        "planning.upsert_scene_beat",
        "planning.upsert_storyline",
        "planning.upsert_chronicle",
        "planning.upsert_character_state",
        "world.upsert_section",
        "world.set_genre",
        "character.upsert_aura",
        "character.set_aura_binding",
        "ui.navigate",
        "review.analyze_impact",
    ] {
        assert!(
            ToolProfile::Architect.allows(arch_allowed),
            "Architect 应放行 {arch_allowed}"
        );
    }
    for arch_denied in ["review.update_anti_ai_rule", "ops.export_book"] {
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
