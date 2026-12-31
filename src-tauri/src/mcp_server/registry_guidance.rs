// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! MCP `ToolProfile` 隐藏工具的零 LLM 替代指引文案（自 `registry.rs` 拆分以维持文件体积棘轮）。
//!
//! 不变量：返回切片中的每一个替代工具都必须本身被 `self.allows(...)` 放行，
//! 且属于当前已注册的 51 个规范工具，避免向只读 `reviewer` 或 `architect` 会话推荐其不可见的写工具。

use serde_json::{json, Value};

use super::registry::ToolRegistry;
use super::session::{SessionScope, ToolNamingStyle, ToolProfile};

fn blocked_admin_and_workflow_guidance(
    profile: ToolProfile,
    tool_name: &str,
) -> Option<(&'static [&'static str], &'static str)> {
    match tool_name {
        "settings.manage" => Some((
            &["app.info", "rules.get", "project.state"],
            "App settings tools are hidden in writing profiles to keep context focused. Read writing rules via rules.get or switch to full-legacy for settings administration.",
        )),
        "mcp.admin" => Some((
            &["app.info"],
            "MCP server administration tools (mcp.admin) require ?profile=full-legacy and settings scope, or configure via Settings UI / NIKO_BUDDY_MCP_PORT / --mcp-port.",
        )),
        "project.manage" => Some((
            &["project.state", "app.info"],
            "Project lifecycle management (create/open/switch) is disabled in the read-only reviewer profile. Inspect the active project via project.state or switch to writer-sub/architect to manage projects.",
        )),
        "ui.navigate" => Some((
            &["ops.read", "project.state"],
            "In-app UI navigation is disabled in the read-only reviewer profile to prevent view disruption. Inspect views via ops.read(action: \"list_views\") or switch to writer-sub/architect.",
        )),
        "workflow.settle_arc" => Some((
            &["workflow.next", "outline.read", "planning.read", "audit.read"],
            "Arc settlement and phase commit mutations are hidden in the read-only reviewer profile. Inspect readiness via workflow.next, outline.read, planning.read, and audit.read, or switch to writer-sub/architect.",
        )),
        "chapter.write" => Some(match profile {
            ToolProfile::Reviewer => (
                &["draft.read", "gate.check", "review.audit_bundle"],
                "Write tools are hidden in the read-only reviewer profile. Inspect drafts with draft.read and audit via gate.check / review.audit_bundle, or switch session to writer-sub.",
            ),
            ToolProfile::Architect => (
                &["outline.write", "character.upsert", "draft.read"],
                "Chapter drafting is hidden in the architect profile. Use outline.write and character.upsert for planning, or switch session to writer-sub to draft chapters.",
            ),
            _ => (
                &["draft.read"],
                "chapter.write is hidden by the active tool profile.",
            ),
        }),
        "draft.patch" => Some(match profile {
            ToolProfile::Reviewer => (
                &["draft.read", "gate.check", "review.audit_bundle"],
                "Draft patching is hidden in the read-only reviewer profile to enforce strict read-only isolation. Inspect drafts via draft.read and audit via gate.check, then hand structured patch instructions back to writer-sub.",
            ),
            ToolProfile::Architect => (
                &["outline.write", "character.upsert", "draft.read"],
                "Draft patching is hidden in the architect profile. Use outline.write and character.upsert for planning, or switch to writer-sub to patch chapter drafts.",
            ),
            _ => (
                &["draft.read"],
                "draft.patch is hidden by the active tool profile.",
            ),
        }),
        "draft.record_review" => Some(match profile {
            ToolProfile::WriterSub => (
                &["gate.check", "draft.read", "review.audit_bundle"],
                "Recording draft review verdicts is isolated from writer-sub to enforce independent reviewer verification. Run gate.check and inspect drafts via draft.read, then hand off to reviewer (niko-buddy-reviewer) to call draft.record_review.",
            ),
            ToolProfile::Architect => (
                &["workflow.next", "draft.read", "audit.read"],
                "Recording draft review status is hidden in the architect profile. Inspect workflow state via workflow.next, draft.read, and audit.read, or hand off to reviewer (niko-buddy-reviewer).",
            ),
            _ => (
                &["draft.read"],
                "draft.record_review is hidden by the active tool profile.",
            ),
        }),
        "draft.rollback_if_regressed" => Some(match profile {
            ToolProfile::Reviewer => (
                &["draft.read", "review.audit_bundle", "gate.check"],
                "Draft rollback is hidden in the read-only reviewer profile to preserve strict read-only isolation. Inspect drafts via draft.read and review.audit_bundle, then hand off rollback instructions to writer-sub.",
            ),
            ToolProfile::Architect => (
                &["draft.read", "outline.read", "audit.read"],
                "Draft rollback is hidden in the architect profile. Switch to writer-sub to roll back chapter drafts.",
            ),
            _ => (
                &["draft.read"],
                "draft.rollback_if_regressed is hidden by the active tool profile.",
            ),
        }),
        "draft.archive" => Some(match profile {
            ToolProfile::Reviewer => (
                &["draft.read", "audit.read"],
                "Draft archiving is disabled in the read-only reviewer profile. Inspect drafts via draft.read and hand off archiving to writer-sub.",
            ),
            ToolProfile::Architect => (
                &["draft.read", "audit.read", "ops.read"],
                "Draft archiving is hidden in the architect profile. Switch to writer-sub to archive obsolete chapter drafts.",
            ),
            _ => (
                &["draft.read"],
                "draft.archive requires Project scope and writer-sub.",
            ),
        }),
        "draft.accept" | "chapter.commit_bundle" => Some(match profile {
            ToolProfile::Reviewer => (
                &["draft.read", "draft.record_review", "gate.check"],
                "Formal draft acceptance / commit bundle is disabled in the read-only reviewer profile. Record your review verdict via draft.record_review and hand off acceptance to writer-sub (with Full scope).",
            ),
            ToolProfile::Architect => (
                &["draft.read", "outline.read", "audit.read"],
                "Formal draft acceptance / commit bundle is hidden in the architect profile. Switch to writer-sub (with Full scope) to finalize ready chapter drafts.",
            ),
            _ => (
                &["draft.read"],
                "draft.accept and chapter.commit_bundle require Full scope and writer-sub.",
            ),
        }),
        _ => None,
    }
}

fn blocked_domain_write_guidance(
    profile: ToolProfile,
    tool_name: &str,
) -> Option<(&'static [&'static str], &'static str)> {
    match tool_name {
        "rules.upsert" => Some((
            &["rules.get", "gate.check", "project.state"],
            "Book rules and invariant mutations are hidden in the read-only reviewer profile. Inspect active rules via rules.get and audit compliance via gate.check, or switch to architect/writer-sub.",
        )),
        "review.update_anti_ai_rule" => Some(match profile {
            ToolProfile::Reviewer => (
                &["rules.get", "gate.check"],
                "De-AI rule writes are disabled in the read-only reviewer profile. Inspect rules via rules.get(action: \"list_anti_ai_rules\") and audit via gate.check, or hand off to writer-sub.",
            ),
            ToolProfile::Architect => (
                &["rules.get", "review.analyze"],
                "De-AI rule writes are hidden in the architect profile. Inspect active De-AI rules via rules.get or switch to writer-sub.",
            ),
            _ => (
                &["rules.get"],
                "review.update_anti_ai_rule is hidden by the active tool profile.",
            ),
        }),
        "audit.resolve" => Some((
            &["audit.read", "review.analyze", "ops.read"],
            "Resolving chase debts or post-accept proposals is disabled in the read-only reviewer profile. Inspect debts/proposals via audit.read and hand off resolution to writer-sub or architect.",
        )),
        "canon.write" => Some((
            &["canon.query"],
            "Formal canon graph writes are disabled in the read-only reviewer profile. Query canon via canon.query and hand off mutations to writer-sub or architect (with Full scope).",
        )),
        "snapshot.stage_candidate" | "snapshot.commit" => Some((
            &["project.state", "canon.query", "chapter.read"],
            "Snapshot staging and commits are disabled in the read-only reviewer profile. Inspect chapter facts via chapter.read / canon.query and hand off snapshot operations to writer-sub or architect.",
        )),
        "snapshot.maintenance" => Some((
            &["review.analyze", "ops.read", "audit.read"],
            "Snapshot and projection maintenance is disabled in the read-only reviewer profile. Inspect health via ops.read / review.analyze and hand off maintenance to writer-sub or architect.",
        )),
        "outline.write" => Some((
            &["outline.read", "workflow.next", "project.state"],
            "Outline writes are hidden in the read-only reviewer profile. Inspect outlines via outline.read or switch to architect/writer-sub.",
        )),
        "planning.upsert" => Some((
            &["planning.read", "audit.read", "project.state"],
            "Planning ledger writes are disabled in the read-only reviewer profile. Inspect beats, storylines, chronicle, foreshadowing, and state ledger via planning.read, or switch to architect/writer-sub.",
        )),
        "world.upsert" => Some((
            &["world.read", "project.state"],
            "Worldbuilding writes are disabled in the read-only reviewer profile. Inspect world blueprint and sources via world.read, or switch to architect/writer-sub.",
        )),
        "character.upsert" => Some((
            &["character.read", "canon.query"],
            "Character and soul aura writes are disabled in the read-only reviewer profile. Inspect characters and auras via character.read, or switch to architect/writer-sub.",
        )),
        "creative.book_analysis_write" => Some((
            &["creative.book_analysis_read"],
            "Book analysis artifact and style preset writes are disabled in the read-only reviewer profile. Inspect analyzed books via creative.book_analysis_read, or switch to architect/writer-sub.",
        )),
        "ops.lease" => Some((
            &["ops.read", "project.state"],
            "Multi-agent resource lease lifecycle (ops.lease: acquire/renew/release/list) is disabled in the read-only reviewer profile. Inspect studio state via ops.read / project.state or switch to writer-sub/architect.",
        )),
        "editorial.compile_patch_plan" => Some(match profile {
            ToolProfile::Reviewer => (
                &["editorial.list_annotations", "draft.read", "gate.check"],
                "Compiling editorial patch plans is disabled in the read-only reviewer profile. Inspect annotations via editorial.list_annotations and hand off patch compilation to writer-sub.",
            ),
            ToolProfile::Architect => (
                &["editorial.list_annotations", "outline.read", "audit.read"],
                "Compiling editorial patch plans is hidden in the architect profile. Inspect annotations via editorial.list_annotations or switch to writer-sub.",
            ),
            _ => (
                &["editorial.list_annotations"],
                "editorial.compile_patch_plan is hidden by the active tool profile.",
            ),
        }),
        "ops.create_backup" => Some((
            &["ops.read"],
            "Creating project backup archives is disabled in the read-only reviewer profile. Inspect existing backups via ops.read(action: \"list_backups\") and hand off backup creation to writer-sub or architect.",
        )),
        "ops.export_book" => Some(match profile {
            ToolProfile::Reviewer => (
                &["ops.read"],
                "Book export is disabled in the read-only reviewer profile. Check readiness via ops.read(action: \"export_readiness\") or switch to writer-sub.",
            ),
            ToolProfile::Architect => (
                &["ops.read"],
                "Book export is hidden in the architect profile. Check readiness via ops.read(action: \"export_readiness\") or switch to writer-sub.",
            ),
            _ => (
                &["ops.read"],
                "ops.export_book is hidden by the active tool profile.",
            ),
        }),
        _ => None,
    }
}

pub(super) fn blocked_guidance(
    profile: ToolProfile,
    tool_name: &str,
) -> (&'static [&'static str], &'static str) {
    if let Some(hit) = blocked_admin_and_workflow_guidance(profile, tool_name) {
        return hit;
    }
    if let Some(hit) = blocked_domain_write_guidance(profile, tool_name) {
        return hit;
    }
    (
        &["app.info", "project.state"],
        "This tool is hidden by the active MCP tool profile. Switch to full-legacy if you explicitly need administration tools.",
    )
}

/// Phase 4（Issue #117）动态阶段感知 Compact 扩展槽提示：
/// 保持 Compact 首屏工具数稳定不变，在 `tools/list` 的 `_meta.compactExtensionSlots` 中按创作阶段
/// 仅推荐当前 `(profile, scope)` 实际有权访问的高价值 Phase 4 工具与子动作，零越权泄露。
pub(super) fn build_compact_stage_extension_slots(
    profile: ToolProfile,
    scope: SessionScope,
    naming: ToolNamingStyle,
    registry: &ToolRegistry,
) -> Value {
    type StageSlotEntry = (&'static str, Option<&'static str>);
    type StageSlotGroup = (&'static str, &'static [StageSlotEntry]);
    const STAGE_SLOTS: &[StageSlotGroup] = &[
        (
            "planning",
            &[
                ("audit.read", Some("outline_drift")),
                ("audit.read", Some("setup_payoff_sufficiency")),
                ("planning.upsert", Some("reanchor_outline")),
                ("planning.upsert", Some("link_causal_chain")),
                ("world.upsert", Some("topology")),
                ("ops.lease", Some("acquire")),
            ],
        ),
        (
            "drafting",
            &[
                ("ops.lease", Some("acquire")),
                ("ops.lease", Some("renew")),
                ("ops.lease", Some("list")),
                ("gate.check", Some("spatiotemporal")),
                ("gate.check", Some("compliance_and_originality")),
                ("review.analyze", Some("scene_info_delta")),
            ],
        ),
        (
            "review",
            &[
                ("gate.check", Some("spatiotemporal")),
                ("gate.check", Some("compliance_and_originality")),
                ("audit.read", Some("commercial_conversion")),
                ("audit.read", Some("setup_payoff_sufficiency")),
                ("review.analyze", Some("scene_info_delta")),
                ("canon.query", Some("detect_contradictions")),
            ],
        ),
        (
            "commit",
            &[
                ("canon.query", Some("detect_contradictions")),
                ("canon.write", Some("auto_supersede_plan")),
                ("ops.lease", Some("release")),
                ("ops.read", Some("pipeline_telemetry")),
            ],
        ),
        (
            "editorial",
            &[
                ("editorial.list_annotations", None),
                ("editorial.compile_patch_plan", None),
                ("ops.read", Some("pipeline_telemetry")),
            ],
        ),
    ];

    let mut stages = serde_json::Map::new();
    for &(stage, entries) in STAGE_SLOTS {
        let mut allowed: Vec<Value> = Vec::new();
        for &(tool_name, action) in entries {
            let Some(req_scope) = registry.required_scope(tool_name) else {
                continue;
            };
            if !profile.allows(tool_name) || !scope.satisfies(req_scope) {
                continue;
            }
            let formatted = naming.format_tool_name(tool_name);
            let mut item = json!({ "tool": formatted });
            if let Some(act) = action {
                item["action"] = Value::String(act.to_string());
            }
            allowed.push(item);
        }
        stages.insert(stage.to_string(), Value::Array(allowed));
    }

    json!({
        "stages": stages,
        "invokeHint": format!(
            "Use {} / {} to inspect or invoke any stage extension slot on demand.",
            naming.format_tool_name("tools.describe"),
            naming.format_tool_name("tools.invoke")
        ),
    })
}
