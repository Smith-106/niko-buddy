// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! Phase 3/4 遗留工具名与子动作直调别名路由表（`#154` P1 退场治理 + `#151` `dryRun: true` 只读改道）。
//!
//! 设计约束：
//! - 绝不进入 `tools/list`、`len()` 或 `names()`；
//! - 严禁包含已物理删除的 20 个幽灵工具；
//! - 每条遗留别名携带 `deprecated_since` / `sunset_version` 退场元数据，平滑兼容既有客户端并在
//!   `tools.describe` 与 debug 日志中暴露明确迁移目标。

use crate::mcp_server::registry::{LegacyAliasTarget, ToolRegistry};

/// Phase 3 收敛遗留旧工具名的废弃起始版本（`#154` P1）。
pub(crate) const LEGACY_ALIAS_DEPRECATED_SINCE: &str = "2.50.0";

/// Phase 4 直调子动作别名的废弃起始版本（`#154` P1：引导客户端迁移至规范 `tool(action)` 形式）。
pub(crate) const PHASE4_ALIAS_DEPRECATED_SINCE: &str = "2.52.0";

/// 计划统一退场的主版本号（仅声明退场计划与可观测元数据，不破坏既有兼容调用）。
pub(crate) const LEGACY_ALIAS_SUNSET_VERSION: &str = "3.0.0";

/// Phase 3（128→51 合并）遗留旧工具名映射（98 条简单映射 + `proposals.resolve` = 99 条）。
/// 严禁包含已物理删除的 20 个幽灵工具。
const PHASE3_DEPRECATED_LEGACY_ALIASES: &[(&str, &str, &str)] = &[
    // Meta / App / Admin
    ("app.ping", "app.info", "ping"),
    ("app.status", "app.info", "status"),
    ("settings.schema", "settings.manage", "schema"),
    ("settings.list", "settings.manage", "list"),
    ("settings.get", "settings.manage", "get"),
    ("settings.set", "settings.manage", "set"),
    ("mcp.set_port", "mcp.admin", "set_port"),
    ("mcp.sync_client_config", "mcp.admin", "sync_client_config"),
    // Project / UI
    ("project.create", "project.manage", "create"),
    ("project.open", "project.manage", "open"),
    ("project.switch", "project.manage", "switch"),
    ("ui.list_views", "ops.read", "list_views"),
    // Workflow / Bundle
    ("director.check", "workflow.next", "director_check"),
    (
        "batch.prepare_volume_pack",
        "workflow.prepare_chapter_bundle",
        "volume_pack",
    ),
    (
        "director.commit_phase",
        "workflow.settle_arc",
        "commit_phase",
    ),
    // Chapters
    ("chapter.list", "chapter.read", "list"),
    ("chapter.search", "chapter.read", "search"),
    (
        "chapter.batch_import_verified",
        "chapter.commit_bundle",
        "batch_import_verified",
    ),
    // Drafts
    ("draft.list", "draft.read", "list"),
    ("draft.diff", "draft.read", "diff"),
    // Context / Rules / Gates
    (
        "review.list_anti_ai_rules",
        "rules.get",
        "list_anti_ai_rules",
    ),
    ("rules.upsert_book_rules", "rules.upsert", "book_rules"),
    ("rules.upsert_invariants", "rules.upsert", "invariants"),
    ("gate.check_mechanical", "gate.check", "mechanical"),
    ("gate.check_secrecy_locks", "gate.check", "secrecy_locks"),
    // Review / Audit
    ("review.l9_diagnose", "review.audit_bundle", "l9_diagnose"),
    ("review.analyze_impact", "review.analyze", "impact"),
    (
        "review.follow_up_queue",
        "review.analyze",
        "follow_up_queue",
    ),
    ("review.memory_lint", "review.analyze", "memory_lint"),
    (
        "review.macro_fatigue_scan",
        "review.analyze",
        "macro_fatigue_scan",
    ),
    (
        "review.compare_revisions",
        "review.analyze",
        "compare_revisions",
    ),
    (
        "review.audit_character_voices",
        "review.analyze",
        "audit_character_voices",
    ),
    ("audit.longform_health", "audit.read", "longform_health"),
    ("audit.pacing_cadence", "audit.read", "pacing_cadence"),
    ("audit.list_chase_debts", "audit.read", "list_chase_debts"),
    ("proposals.list", "audit.read", "proposals_list"),
    ("audit.resolve_chase_debt", "audit.resolve", "chase_debt"),
    // Canon / Snapshots
    ("canon.facts_known_by", "canon.query", "facts_known_by"),
    ("canon.episodes", "canon.query", "episodes"),
    ("canon.ingest_episode", "canon.write", "ingest_episode"),
    ("canon.upsert_entities", "canon.write", "upsert_entities"),
    ("canon.supersede_edges", "canon.write", "supersede_edges"),
    (
        "snapshot.prune_orphans",
        "snapshot.maintenance",
        "prune_orphans",
    ),
    (
        "projection.rebuild_community_summary",
        "snapshot.maintenance",
        "rebuild_community_summary",
    ),
    (
        "projection.retry_failed",
        "snapshot.maintenance",
        "retry_failed",
    ),
    (
        "entity.merge_aliases",
        "snapshot.maintenance",
        "merge_aliases",
    ),
    // Planning / World / Character
    (
        "planning.list_scene_beats",
        "planning.read",
        "list_scene_beats",
    ),
    (
        "planning.list_storylines",
        "planning.read",
        "list_storylines",
    ),
    ("planning.list_chronicle", "planning.read", "list_chronicle"),
    (
        "planning.inspect_state_ledger",
        "planning.read",
        "inspect_state_ledger",
    ),
    (
        "planning.suggest_callbacks",
        "planning.read",
        "suggest_callbacks",
    ),
    ("foreshadowing.list", "planning.read", "foreshadowing_list"),
    (
        "foreshadowing.upcoming_calendar",
        "planning.read",
        "foreshadowing_calendar",
    ),
    (
        "planning.upsert_scene_beat",
        "planning.upsert",
        "scene_beat",
    ),
    ("planning.upsert_storyline", "planning.upsert", "storyline"),
    ("planning.upsert_chronicle", "planning.upsert", "chronicle"),
    (
        "planning.upsert_character_state",
        "planning.upsert",
        "character_state",
    ),
    (
        "planning.upsert_emotional_arc",
        "planning.upsert",
        "emotional_arc",
    ),
    (
        "planning.upsert_resource_ledger",
        "planning.upsert",
        "resource_ledger",
    ),
    (
        "planning.upsert_pacing_blueprint",
        "planning.upsert",
        "pacing_blueprint",
    ),
    ("compass.update", "planning.upsert", "compass"),
    ("foreshadowing.upsert", "planning.upsert", "foreshadowing"),
    ("subplot.upsert", "planning.upsert", "subplot"),
    ("entity.upsert", "planning.upsert", "entity"),
    ("bulk.seed_planning_graph", "planning.upsert", "bulk_seed"),
    ("world.inspect", "world.read", "inspect"),
    ("world.list_assets", "world.read", "list_assets"),
    ("world.list_sources", "world.read", "list_sources"),
    ("world.read_source", "world.read", "read_source"),
    ("world.upsert_section", "world.upsert", "section"),
    ("director.upsert_world", "world.upsert", "director_world"),
    ("character.list_auras", "character.read", "list_auras"),
    ("character.get_aura", "character.read", "get_aura"),
    (
        "character.inspect_states",
        "character.read",
        "inspect_states",
    ),
    ("character.upsert_aura", "character.upsert", "upsert_aura"),
    (
        "character.set_aura_binding",
        "character.upsert",
        "set_aura_binding",
    ),
    // Knowledge / Skills / Creative / Ops
    ("knowledge.search", "knowledge.query", "search"),
    ("knowledge.list", "knowledge.query", "list"),
    ("knowledge.read", "knowledge.query", "read"),
    ("web.search", "web.fetch", "search"),
    ("web.read_page", "web.fetch", "read_page"),
    ("skills.list", "skills.read", "list"),
    ("skills.get", "skills.read", "get"),
    ("deduction.list", "skills.read", "deduction_list"),
    ("deduction.read", "skills.read", "deduction_read"),
    ("style.exemplars", "skills.read", "style_exemplars"),
    ("reference.inspect_pack", "reference.query", "inspect_pack"),
    ("reference.search_pack", "reference.query", "search_pack"),
    (
        "creative.list_book_analyses",
        "creative.book_analysis_read",
        "list",
    ),
    (
        "creative.inspect_book_analysis",
        "creative.book_analysis_read",
        "inspect",
    ),
    (
        "creative.read_book_analysis_chapters",
        "creative.book_analysis_read",
        "read_chapters",
    ),
    (
        "creative.compare_book_analyses",
        "creative.book_analysis_read",
        "compare",
    ),
    (
        "creative.import_book_analysis_artifacts",
        "creative.book_analysis_write",
        "import_artifacts",
    ),
    (
        "creative.upsert_writing_style_preset",
        "creative.book_analysis_write",
        "upsert_style_preset",
    ),
    ("ops.workbench_overview", "ops.read", "workbench_overview"),
    ("ops.export_readiness", "ops.read", "export_readiness"),
    ("ops.diagnostics", "ops.read", "diagnostics"),
    ("ops.list_backups", "ops.read", "list_backups"),
];

/// Phase 4（`#116`–`#119` & `#148`/`#151`/`#155`/`#156`）子动作直调兼容映射（共 21 条）。
const PHASE4_DIRECT_ACTION_ALIASES: &[(&str, &str, &str)] = &[
    ("audit.outline_drift", "audit.read", "outline_drift"),
    (
        "audit.setup_payoff_sufficiency",
        "audit.read",
        "setup_payoff_sufficiency",
    ),
    (
        "audit.commercial_conversion",
        "audit.read",
        "commercial_conversion",
    ),
    ("audit.ledger_hygiene", "audit.read", "ledger_hygiene"),
    (
        "planning.reanchor_outline",
        "planning.upsert",
        "reanchor_outline",
    ),
    (
        "planning.link_causal_chain",
        "planning.upsert",
        "link_causal_chain",
    ),
    ("world.upsert_topology", "world.upsert", "topology"),
    ("gate.check_spatiotemporal", "gate.check", "spatiotemporal"),
    (
        "gate.check_compliance_and_originality",
        "gate.check",
        "compliance_and_originality",
    ),
    (
        "canon.detect_contradictions",
        "canon.query",
        "detect_contradictions",
    ),
    (
        "canon.auto_supersede_plan",
        "canon.write",
        "auto_supersede_plan",
    ),
    (
        "canon.auto_supersede_preview",
        "canon.query",
        "auto_supersede_preview",
    ),
    (
        "snapshot.backfill_legacy_facts",
        "snapshot.maintenance",
        "backfill_legacy_facts",
    ),
    ("snapshot.validate", "snapshot.maintenance", "validate"),
    (
        "snapshot.repair_ledger_hygiene",
        "snapshot.maintenance",
        "repair_ledger_hygiene",
    ),
    (
        "editorial.batch_unit_status",
        "workflow.next",
        "batch_unit_status",
    ),
    (
        "editorial.batch_unit_action",
        "workflow.settle_arc",
        "batch_unit_action",
    ),
    ("ops.pipeline_telemetry", "ops.read", "pipeline_telemetry"),
    ("ops.acquire_lease", "ops.lease", "acquire"),
    ("ops.renew_lease", "ops.lease", "renew"),
    ("ops.release_lease", "ops.lease", "release"),
    ("ops.list_leases", "ops.lease", "list"),
    (
        "review.scene_info_delta",
        "review.analyze",
        "scene_info_delta",
    ),
];

pub(in crate::mcp_server::tools) fn register_legacy_aliases(r: &mut ToolRegistry) {
    for &(legacy, canonical, action) in PHASE3_DEPRECATED_LEGACY_ALIASES {
        r.register_legacy_alias(
            legacy,
            LegacyAliasTarget {
                canonical_tool: canonical,
                default_action: action,
                prefix_existing_action: false,
                deprecated_since: Some(LEGACY_ALIAS_DEPRECATED_SINCE),
                sunset_version: Some(LEGACY_ALIAS_SUNSET_VERSION),
                read_only_dry_run_target: None,
            },
        );
    }

    for &(legacy, canonical, action) in PHASE4_DIRECT_ACTION_ALIASES {
        let read_only_dry_run_target = if legacy == "canon.auto_supersede_plan" {
            Some(("canon.query", "auto_supersede_preview"))
        } else {
            None
        };
        r.register_legacy_alias(
            legacy,
            LegacyAliasTarget {
                canonical_tool: canonical,
                default_action: action,
                prefix_existing_action: false,
                deprecated_since: Some(PHASE4_ALIAS_DEPRECATED_SINCE),
                sunset_version: Some(LEGACY_ALIAS_SUNSET_VERSION),
                read_only_dry_run_target,
            },
        );
    }

    // `proposals.resolve` 入参自身含 `action: "accept" | "reject" | "prune"`，
    // 路由到 `audit.resolve` 的 `proposal_accept` / `proposal_reject` / `proposal_prune`。
    r.register_legacy_alias(
        "proposals.resolve",
        LegacyAliasTarget {
            canonical_tool: "audit.resolve",
            default_action: "proposal",
            prefix_existing_action: true,
            deprecated_since: Some(LEGACY_ALIAS_DEPRECATED_SINCE),
            sunset_version: Some(LEGACY_ALIAS_SUNSET_VERSION),
            read_only_dry_run_target: None,
        },
    );
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::{
        LEGACY_ALIAS_DEPRECATED_SINCE, LEGACY_ALIAS_SUNSET_VERSION,
        PHASE3_DEPRECATED_LEGACY_ALIASES, PHASE4_ALIAS_DEPRECATED_SINCE,
        PHASE4_DIRECT_ACTION_ALIASES,
    };
    use crate::mcp_server::session::SessionScope;
    use crate::mcp_server::tools::build_registry;

    #[test]
    fn all_legacy_aliases_carry_deprecation_metadata_and_valid_targets() {
        let reg = build_registry();
        for &(legacy, canonical, action) in PHASE3_DEPRECATED_LEGACY_ALIASES {
            let info = reg
                .legacy_alias_info(legacy)
                .expect("phase3 alias must be registered");
            assert_eq!(info.canonical_tool, canonical);
            assert_eq!(info.default_action, action);
            assert_eq!(info.deprecated_since, Some(LEGACY_ALIAS_DEPRECATED_SINCE));
            assert_eq!(info.sunset_version, Some(LEGACY_ALIAS_SUNSET_VERSION));
        }

        for &(legacy, canonical, action) in PHASE4_DIRECT_ACTION_ALIASES {
            let info = reg
                .legacy_alias_info(legacy)
                .expect("phase4 alias must be registered");
            assert_eq!(info.canonical_tool, canonical);
            assert_eq!(info.default_action, action);
            assert_eq!(info.deprecated_since, Some(PHASE4_ALIAS_DEPRECATED_SINCE));
            assert_eq!(info.sunset_version, Some(LEGACY_ALIAS_SUNSET_VERSION));
        }

        let prop = reg
            .legacy_alias_info("proposals.resolve")
            .expect("proposals.resolve alias");
        assert!(prop.prefix_existing_action);
        assert_eq!(prop.deprecated_since, Some(LEGACY_ALIAS_DEPRECATED_SINCE));
        assert_eq!(prop.sunset_version, Some(LEGACY_ALIAS_SUNSET_VERSION));
    }

    #[test]
    fn issue_151_auto_supersede_plan_dry_run_routes_to_read_only_preview_without_breaking_write() {
        let reg = build_registry();

        // dryRun: true（无论经 legacy alias 还是规范 canon.write）均改道至 Read 级 canon.query(auto_supersede_preview)
        let (ro_alias_tool, ro_alias_args) = reg
            .resolve_call("canon.auto_supersede_plan", &json!({ "dryRun": true }))
            .expect("alias dryRun=true must resolve");
        assert_eq!(ro_alias_tool.name(), "canon.query");
        assert_eq!(ro_alias_tool.required_scope(), SessionScope::Read);
        assert_eq!(
            ro_alias_args.unwrap()["action"],
            json!("auto_supersede_preview")
        );

        let (ro_direct_tool, ro_direct_args) = reg
            .resolve_call(
                "canon.write",
                &json!({ "action": "auto_supersede_plan", "dryRun": true }),
            )
            .expect("canon.write dryRun=true must resolve");
        assert_eq!(ro_direct_tool.name(), "canon.query");
        assert_eq!(ro_direct_tool.required_scope(), SessionScope::Read);
        assert_eq!(
            ro_direct_args.unwrap()["action"],
            json!("auto_supersede_preview")
        );

        // 省略 dryRun 或 dryRun: false 仍严格路由到 Full 级 canon.write(auto_supersede_plan)
        let (write_tool, write_args) = reg
            .resolve_call("canon.auto_supersede_plan", &json!({ "dryRun": false }))
            .expect("alias dryRun=false must resolve");
        assert_eq!(write_tool.name(), "canon.write");
        assert_eq!(write_tool.required_scope(), SessionScope::Full);
        assert_eq!(write_args.unwrap()["action"], json!("auto_supersede_plan"));

        let (direct_preview, preview_args) = reg
            .resolve_call("canon.auto_supersede_preview", &json!({}))
            .expect("canon.auto_supersede_preview alias");
        assert_eq!(direct_preview.name(), "canon.query");
        assert_eq!(direct_preview.required_scope(), SessionScope::Read);
        assert_eq!(
            preview_args.unwrap()["action"],
            json!("auto_supersede_preview")
        );

        let (backfill, backfill_args) = reg
            .resolve_call("snapshot.backfill_legacy_facts", &json!({ "dryRun": true }))
            .expect("snapshot.backfill_legacy_facts alias");
        assert_eq!(backfill.name(), "snapshot.maintenance");
        assert_eq!(backfill.required_scope(), SessionScope::Project);
        assert_eq!(
            backfill_args.unwrap()["action"],
            json!("backfill_legacy_facts")
        );
    }
}
