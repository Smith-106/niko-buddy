// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! MCP `ToolProfile` 隐藏工具的零 LLM 替代指引文案（自 `registry.rs` 拆分以维持文件体积棘轮）。
//!
//! 不变量：返回切片中的每一个替代工具都必须本身被 `self.allows(...)` 放行，
//! 避免向只读 `reviewer` 或 `architect` 会话推荐其不可见的写工具。

use super::session::ToolProfile;

fn blocked_pipeline_guidance(
    profile: ToolProfile,
    tool_name: &str,
) -> Option<(&'static [&'static str], &'static str)> {
    match tool_name {
        "pipeline.run_chapter" | "chapter.batch" => Some(match profile {
            ToolProfile::Reviewer => (
                &[
                    "context.prepare_write",
                    "rules.get",
                    "gate.check_mechanical",
                    "draft.read",
                ],
                "Internal LLM pipeline tools are hidden in the read-only reviewer profile. Inspect context with context.prepare_write/rules.get, read drafts via draft.read, and audit via gate.check_mechanical.",
            ),
            ToolProfile::Architect => (
                &[
                    "context.prepare_write",
                    "rules.get",
                    "outline.write",
                    "character.upsert",
                ],
                "Internal LLM chapter pipelines are hidden in the architect profile. Plan structure with context.prepare_write, rules.get, outline.write, and character.upsert, or switch to writer-sub to draft chapters.",
            ),
            _ => (
                &[
                    "context.prepare_write",
                    "rules.get",
                    "gate.check_mechanical",
                    "chapter.write",
                ],
                "Internal LLM pipeline tools are hidden in this profile. Prepare context with context.prepare_write and rules.get, author directly with the host model, save drafts via chapter.write, and verify with gate.check_mechanical.",
            ),
        }),
        "pipeline.status" => Some((
            &["draft.list", "project.state"],
            "Internal pipeline polling is hidden in this profile. Inspect project progress via project.state and pending drafts via draft.list.",
        )),
        "gate.run" => Some(match profile {
            ToolProfile::Architect => (
                &["context.prepare_write", "rules.get", "director.check"],
                "Internal LLM gate runner is hidden in the architect profile. Inspect planning readiness with context.prepare_write, rules.get, and director.check, or switch to reviewer/writer-sub for mechanical chapter checks.",
            ),
            _ => (
                &[
                    "gate.check_mechanical",
                    "context.inspect",
                    "context.prepare_write",
                ],
                "Internal LLM gate runner is hidden in this profile. Run deterministic P0/P1 checks via gate.check_mechanical and inspect context/six-dim prompts via context.inspect or context.prepare_write.",
            ),
        }),
        "outline.generate" => Some(match profile {
            ToolProfile::Reviewer => (
                &["director.check", "rules.get", "project.state"],
                "Internal LLM outline generation is hidden in the read-only reviewer profile. Inspect setup status via director.check, rules.get, and project.state, or switch to architect/writer-sub to edit outlines.",
            ),
            _ => (
                &["director.check", "rules.get", "outline.write"],
                "Internal LLM outline generation is hidden in this profile. Inspect setup status via director.check and rules.get, draft the outline with the host model, and save it via outline.write.",
            ),
        }),
        "director.advance" => Some(match profile {
            ToolProfile::Reviewer => (
                &["director.check", "project.state", "canon.query"],
                "Internal LLM director advancement is hidden in the read-only reviewer profile. Diagnose setup gates via director.check, project.state, and canon.query, or switch to architect/writer-sub to update planning docs.",
            ),
            _ => (
                &["director.check", "character.upsert", "outline.write"],
                "Internal LLM director advancement is hidden in this profile. Diagnose gates via director.check, then write character entities and outlines directly via character.upsert and outline.write.",
            ),
        }),
        "chapter.write_direct" => Some(match profile {
            ToolProfile::Reviewer => (
                &["draft.list", "draft.read", "gate.check_mechanical"],
                "Direct formal-chapter writes are hidden in the read-only reviewer profile. Inspect drafts via draft.list/draft.read and audit via gate.check_mechanical.",
            ),
            ToolProfile::Architect => (
                &["draft.list", "outline.write", "context.prepare_write"],
                "Direct formal-chapter writes are hidden in the architect profile. Use outline.write for planning, or switch to writer-sub to save Draft-first chapters.",
            ),
            _ => (
                &["chapter.write"],
                "Direct formal-chapter writes are hidden in this profile to preserve Draft-first safety. Save drafts via chapter.write and accept them in Niko Buddy.",
            ),
        }),
        "memory.write" => Some(match profile {
            ToolProfile::Reviewer => (
                &["canon.query", "draft.read", "project.state"],
                "Direct formal-memory writes are hidden in the read-only reviewer profile. Query canon via canon.query and inspect drafts/project state without mutating formal memory.",
            ),
            ToolProfile::Architect => (
                &["canon.query", "character.upsert", "outline.write"],
                "Direct formal-memory writes are hidden in the architect profile to preserve Draft-first safety. Query canon via canon.query and maintain planning docs via character.upsert/outline.write.",
            ),
            _ => (
                &["canon.query", "character.upsert", "chapter.write"],
                "Direct formal-memory writes are hidden in this profile to preserve Draft-first safety. Query canon via canon.query, update planning characters via character.upsert, or keep draft changes via chapter.write.",
            ),
        }),
        "undo_last" => Some((
            &["draft.list", "project.state"],
            "Direct-write rollback is hidden in this profile because direct formal writes are disabled. Inspect drafts via draft.list and state via project.state.",
        )),
        _ => None,
    }
}

fn blocked_workflow_guidance(
    profile: ToolProfile,
    tool_name: &str,
) -> Option<(&'static [&'static str], &'static str)> {
    match tool_name {
        "chapter.write" => Some(match profile {
            ToolProfile::Reviewer => (
                &["draft.list", "draft.read", "gate.check_mechanical"],
                "Write tools are hidden in the read-only reviewer profile. Inspect drafts with draft.list/draft.read and audit via gate.check_mechanical, or switch session to writer-sub.",
            ),
            ToolProfile::Architect => (
                &["outline.write", "character.upsert", "draft.list"],
                "Chapter drafting is hidden in the architect profile. Use outline.write and character.upsert for planning, or switch session to writer-sub to draft chapters.",
            ),
            _ => (
                &["draft.list"],
                "chapter.write is hidden by the active tool profile.",
            ),
        }),
        "draft.patch" => Some(match profile {
            ToolProfile::Reviewer => (
                &["draft.list", "draft.read", "gate.check_mechanical"],
                "Draft patching is hidden in the read-only reviewer profile to enforce strict read-only isolation. Inspect drafts via draft.list/draft.read and audit via gate.check_mechanical, then hand structured patch instructions back to writer-sub.",
            ),
            ToolProfile::Architect => (
                &["outline.write", "character.upsert", "draft.list"],
                "Draft patching is hidden in the architect profile. Use outline.write and character.upsert for planning, or switch to writer-sub to patch chapter drafts.",
            ),
            _ => (
                &["draft.list"],
                "draft.patch is hidden by the active tool profile.",
            ),
        }),
        "draft.record_review" => Some(match profile {
            ToolProfile::WriterSub => (
                &["gate.check_mechanical", "draft.read", "draft.list"],
                "Recording draft review verdicts is isolated from writer-sub to enforce independent reviewer verification. Run gate.check_mechanical and inspect drafts via draft.read/draft.list, then hand off to reviewer (niko-buddy-reviewer) to call draft.record_review.",
            ),
            ToolProfile::Architect => (
                &["workflow.next", "director.check", "draft.list"],
                "Recording draft review status is hidden in the architect profile. Inspect workflow state via workflow.next, director.check, and draft.list, or hand off to reviewer (niko-buddy-reviewer).",
            ),
            _ => (
                &["draft.list"],
                "draft.record_review is hidden by the active tool profile.",
            ),
        }),
        "style.exemplars" => Some(match profile {
            ToolProfile::Architect => (
                &[
                    "rules.get",
                    "context.prepare_write",
                    "outline.read",
                    "character.read",
                ],
                "Prose style exemplars are hidden in the architect profile to keep planning context focused. Use rules.get, context.prepare_write, outline.read, and character.read for planning, or switch to writer-sub/reviewer.",
            ),
            _ => (
                &["rules.get"],
                "style.exemplars is hidden by the active tool profile.",
            ),
        }),
        "draft.diff" => Some(match profile {
            ToolProfile::Architect => (
                &[
                    "audit.longform_health",
                    "draft.list",
                    "chapter.read",
                    "context.prepare_write",
                ],
                "Line-level draft diffing is hidden in the architect profile to keep planning context focused. Inspect book-wide health via audit.longform_health, check draft queue status via draft.list, or read chapters and planning context via chapter.read and context.prepare_write (or switch to writer-sub/reviewer).",
            ),
            _ => (
                &["draft.list", "draft.read"],
                "draft.diff is hidden by the active tool profile.",
            ),
        }),
        "outline.write" | "character.upsert" => Some((
            &["director.check", "project.state", "canon.query"],
            "Planning write tools are hidden in the read-only reviewer profile. Inspect project state via director.check, project.state, and canon.query, or switch session to architect/writer-sub.",
        )),
        "director.upsert_world" | "director.commit_phase" => Some((
            &["director.check", "workflow.next", "project.state"],
            "Director planning mutations are hidden in the read-only reviewer profile. Inspect gate readiness via director.check, workflow.next, and project.state, or switch session to architect/writer-sub.",
        )),
        "rules.upsert_book_rules" => Some((
            &["rules.get", "gate.check_mechanical", "project.state"],
            "Book rules mutations are hidden in the read-only reviewer profile. Inspect active rules via rules.get and audit compliance via gate.check_mechanical, or switch session to architect/writer-sub.",
        )),
        "rules.upsert_invariants" => Some((
            &["rules.get", "gate.check_mechanical", "gate.check_secrecy_locks"],
            "Invariant and secrecy-lock mutations are hidden in the read-only reviewer profile. Inspect rules via rules.get and audit via gate.check_mechanical/gate.check_secrecy_locks, or switch session to architect/writer-sub.",
        )),
        "planning.upsert_pacing_blueprint" => Some((
            &["audit.pacing_cadence", "audit.longform_health", "outline.read"],
            "Pacing blueprint mutations are hidden in the read-only reviewer profile. Audit cadence via audit.pacing_cadence and audit.longform_health, or switch session to architect/writer-sub.",
        )),
        "compass.update" | "foreshadowing.upsert" | "subplot.upsert" => Some((
            &[
                "foreshadowing.list",
                "audit.longform_health",
                "rules.get",
                "project.state",
            ],
            "Planning ledger mutations are hidden in the read-only reviewer profile. Inspect foreshadowing, compass, and subplot health via foreshadowing.list, audit.longform_health, rules.get, and project.state, or switch session to architect/writer-sub.",
        )),
        "workflow.settle_arc" => Some((
            &[
                "workflow.next",
                "outline.read",
                "foreshadowing.list",
                "audit.longform_health",
            ],
            "Arc settlement mutations are hidden in the read-only reviewer profile. Inspect arc readiness and summaries via workflow.next, outline.read, foreshadowing.list, and audit.longform_health, or switch session to writer-sub/architect.",
        )),
        "context.inspect" | "draft.read" | "gate.check_mechanical" => Some((
            &[
                "context.prepare_write",
                "draft.list",
                "rules.get",
                "director.check",
            ],
            "Detailed chapter review tools are hidden in the architect profile. Use context.prepare_write, rules.get, and director.check for planning, or switch to writer-sub/reviewer.",
        )),
        "settings.schema" | "settings.list" | "settings.get" | "settings.set" => Some((
            &["app.status", "rules.get", "project.state"],
            "App settings tools are hidden in writing profiles to keep context focused. Read writing rules via rules.get or switch to full-legacy for settings administration.",
        )),
        "mcp.set_port" | "mcp.sync_client_config" => Some((
            &["app.status"],
            "MCP server administration tools (mcp.set_port, mcp.sync_client_config) require ?profile=full-legacy and settings scope, or configure via Settings UI / NIKO_BUDDY_MCP_PORT / --mcp-port.",
        )),
        "project.create" | "project.open" | "project.switch" => Some((
            &["project.state", "app.status"],
            "Project lifecycle management (create/open/switch) is disabled in the read-only reviewer profile. Inspect the active project via project.state or switch to writer-sub/architect to manage projects.",
        )),
        "export.run" => Some((
            &["project.state", "draft.list"],
            "Backup export is hidden in writing profiles. Inspect project status via project.state or switch to full-legacy to run project backup exports.",
        )),
        _ => None,
    }
}

fn blocked_l9_and_staging_guidance(
    profile: ToolProfile,
    tool_name: &str,
) -> Option<(&'static [&'static str], &'static str)> {
    match tool_name {
        "draft.rollback_if_regressed" => Some(match profile {
            ToolProfile::Reviewer => (
                &[
                    "draft.list",
                    "draft.read",
                    "review.l9_diagnose",
                    "gate.check_mechanical",
                ],
                "Draft rollback is hidden in the read-only reviewer profile to preserve strict read-only isolation. Inspect drafts via draft.read and review.l9_diagnose, then hand off rollback instructions to writer-sub.",
            ),
            ToolProfile::Architect => (
                &["draft.list", "outline.read", "audit.longform_health"],
                "Draft rollback is hidden in the architect profile. Switch to writer-sub to roll back chapter drafts.",
            ),
            _ => (
                &["draft.list"],
                "draft.rollback_if_regressed is hidden by the active tool profile.",
            ),
        }),
        "snapshot.stage_candidate" => Some((
            &["project.state", "canon.query", "chapter.read"],
            "Snapshot staging is disabled in the read-only reviewer profile. Inspect chapter facts via chapter.read/canon.query, and hand off snapshot staging to writer-sub or architect.",
        )),
        "draft.accept" | "chapter.commit_bundle" => Some(match profile {
            ToolProfile::Reviewer => (
                &[
                    "draft.list",
                    "draft.read",
                    "draft.record_review",
                    "gate.check_mechanical",
                ],
                "Formal draft acceptance / commit bundle is disabled in the read-only reviewer profile. Record your review verdict via draft.record_review and hand off acceptance to writer-sub (with Full scope).",
            ),
            ToolProfile::Architect => (
                &["draft.list", "outline.read", "audit.longform_health"],
                "Formal draft acceptance / commit bundle is hidden in the architect profile. Switch to writer-sub (with Full scope) to finalize ready chapter drafts.",
            ),
            _ => (
                &["draft.list"],
                "draft.accept and chapter.commit_bundle require Full scope and a writing profile.",
            ),
        }),
        "draft.archive" => Some(match profile {
            ToolProfile::Reviewer => (
                &["draft.list", "draft.read", "audit.longform_health"],
                "Draft archiving is disabled in the read-only reviewer profile. Inspect drafts via draft.list/draft.read and hand off archiving to writer-sub.",
            ),
            ToolProfile::Architect => (
                &["draft.list", "audit.longform_health", "ops.status_dashboard"],
                "Draft archiving is hidden in the architect profile. Switch to writer-sub to archive obsolete chapter drafts.",
            ),
            _ => (
                &["draft.list"],
                "draft.archive requires Project scope and writer-sub.",
            ),
        }),
        "projection.rebuild_community_summary" => Some((
            &["ops.status_dashboard", "canon.query", "audit.longform_health"],
            "Community summary projection rebuild is disabled in the read-only reviewer profile. Inspect projectionHealth via ops.status_dashboard and hand off rebuilds to writer-sub or architect.",
        )),
        "projection.retry_failed" => Some((
            &["ops.status_dashboard", "audit.longform_health"],
            "Retrying failed projections is disabled in the read-only reviewer profile. Inspect projectionHealth via ops.status_dashboard and hand off retries to writer-sub or architect.",
        )),
        "proposals.resolve" => Some((
            &["proposals.list", "ops.status_dashboard", "review.follow_up_queue"],
            "Resolving or pruning post-accept proposals is disabled in the read-only reviewer profile. Inspect pending proposals via proposals.list and hand off mutations to writer-sub or architect.",
        )),
        "entity.merge_aliases" => Some((
            &["character.read", "world.inspect", "canon.query"],
            "Merging entity alias pages is disabled in the read-only reviewer profile. Inspect entities via character.read/world.inspect/canon.query and hand off merges to writer-sub or architect.",
        )),
        "audit.resolve_chase_debt" => Some((
            &["audit.list_chase_debts", "audit.longform_health", "ops.status_dashboard"],
            "Resolving chase debts is disabled in the read-only reviewer profile. Inspect debts via audit.list_chase_debts/audit.longform_health and hand off resolution to writer-sub or architect.",
        )),
        "snapshot.prune_orphans" => Some((
            &["review.memory_lint", "ops.status_dashboard", "audit.longform_health"],
            "Pruning orphan staged snapshots is disabled in the read-only reviewer profile. Inspect orphan counts via review.memory_lint and hand off cleanup to writer-sub or architect.",
        )),
        "ops.create_backup" => Some((
            &["ops.list_backups", "ops.status_dashboard"],
            "Creating project backup archives is disabled in the read-only reviewer profile. Inspect existing backups via ops.list_backups and hand off backup creation to writer-sub or architect.",
        )),
        "planning.upsert_emotional_arc" | "planning.upsert_resource_ledger" => Some((
            &["planning.inspect_state_ledger", "ops.status_dashboard"],
            "Writing emotional arcs or resource ledger entries is disabled in the read-only reviewer profile. Inspect state via planning.inspect_state_ledger and hand off writes to writer-sub or architect.",
        )),
        "chapter.batch_import_verified" => Some(match profile {
            ToolProfile::Reviewer => (
                &["chapter.list", "chapter.read", "gate.check_mechanical"],
                "Verified batch chapter import is disabled in the read-only reviewer profile. Inspect chapters via chapter.list/chapter.read and audit via gate.check_mechanical, then hand off imports to writer-sub (with Full scope).",
            ),
            ToolProfile::Architect => (
                &["chapter.list", "outline.read", "audit.longform_health"],
                "Verified batch chapter import is hidden in the architect profile. Switch to writer-sub (with Full scope) to import verified chapters.",
            ),
            _ => (
                &["chapter.list"],
                "chapter.batch_import_verified requires Full scope and writer-sub.",
            ),
        }),
        "snapshot.commit" => Some((
            &["project.state", "canon.query", "chapter.read"],
            "Formal snapshot commits are disabled in the read-only reviewer profile. Query canon via canon.query and hand off snapshot commits to writer-sub or architect (with Full scope).",
        )),
        "entity.upsert" => Some((
            &["character.read", "world.inspect", "canon.query"],
            "Planning entity writes are disabled in the read-only reviewer profile. Inspect world and entities via world.inspect/character.read/canon.query, or switch to architect/writer-sub.",
        )),
        "canon.ingest_episode" | "canon.upsert_entities" | "canon.supersede_edges" => Some((
            &["canon.query", "canon.facts_known_by", "canon.episodes"],
            "Formal canon graph writes are disabled in the read-only reviewer profile. Query canon via canon.query/canon.facts_known_by/canon.episodes, and hand off mutations to writer-sub or architect (with Full scope).",
        )),
        "review.audit_bundle" | "review.l9_diagnose" => Some((
            &[
                "workflow.prepare_chapter_bundle",
                "audit.longform_health",
                "rules.get",
            ],
            "Chapter-level L9 review audit tools are hidden in the architect profile. Use audit.longform_health and rules.get for planning, or switch to reviewer/writer-sub.",
        )),
        _ => None,
    }
}

fn blocked_steward_guidance(
    profile: ToolProfile,
    tool_name: &str,
) -> Option<(&'static [&'static str], &'static str)> {
    match tool_name {
        "planning.upsert_scene_beat"
        | "planning.upsert_storyline"
        | "planning.upsert_chronicle"
        | "planning.upsert_character_state"
        | "bulk.seed_planning_graph" => Some((
            &[
                "planning.list_scene_beats",
                "planning.list_storylines",
                "planning.list_chronicle",
                "planning.inspect_state_ledger",
            ],
            "Planning steward writes are disabled in the read-only reviewer profile. Inspect beats, storylines, chronicle, and state ledger via read-only planning.* tools, or switch to architect/writer-sub.",
        )),
        "creative.upsert_simulation" => Some((
            &["creative.list_simulations", "creative.inspect_hub"],
            "Simulation framework writes are disabled in the read-only reviewer profile. Inspect frameworks via creative.list_simulations/creative.inspect_hub, or switch to architect/writer-sub.",
        )),
        "creative.upsert_style_engine" | "creative.upsert_writing_style_preset" => Some((
            &["creative.inspect_style_engine", "creative.inspect_hub"],
            "Style engine writes are disabled in the read-only reviewer profile. Inspect presets and typography via creative.inspect_style_engine, or switch to architect/writer-sub.",
        )),
        "creative.import_book_analysis_artifacts" => Some((
            &[
                "creative.list_book_analyses",
                "creative.inspect_book_analysis",
                "creative.read_book_analysis_chapters",
            ],
            "Book analysis artifact imports are disabled in the read-only reviewer profile. Inspect analyzed books via creative.list_book_analyses/creative.inspect_book_analysis, or switch to architect/writer-sub.",
        )),
        "world.upsert_section" | "world.set_genre" => Some((
            &["world.inspect", "world.list_genres", "world.list_assets"],
            "World steward writes are disabled in the read-only reviewer profile. Inspect world blueprint and genres via world.inspect/world.list_genres, or switch to architect/writer-sub.",
        )),
        "character.upsert_aura" | "character.set_aura_binding" => Some((
            &[
                "character.list_auras",
                "character.get_aura",
                "character.inspect_states",
            ],
            "Character soul writes are disabled in the read-only reviewer profile. Inspect auras and character states via character.list_auras/character.inspect_states, or switch to architect/writer-sub.",
        )),
        "review.update_anti_ai_rule" => Some(match profile {
            ToolProfile::Reviewer => (
                &["review.list_anti_ai_rules", "rules.get", "gate.check_mechanical"],
                "De-AI rule writes are disabled in the read-only reviewer profile. Inspect rules via review.list_anti_ai_rules/rules.get and audit via gate.check_mechanical, or hand off to writer-sub.",
            ),
            ToolProfile::Architect => (
                &["review.list_anti_ai_rules", "rules.get", "review.analyze_impact"],
                "De-AI rule writes are hidden in the architect profile. Inspect active De-AI rules via review.list_anti_ai_rules/rules.get or switch to writer-sub.",
            ),
            _ => (
                &["review.list_anti_ai_rules"],
                "review.update_anti_ai_rule is hidden by the active tool profile.",
            ),
        }),
        "ui.navigate" => Some(match profile {
            ToolProfile::Reviewer => (
                &["ui.list_views", "ops.status_dashboard"],
                "In-app UI navigation is disabled in the read-only reviewer profile to prevent view disruption. Inspect views via ui.list_views or switch to full-legacy.",
            ),
            ToolProfile::WriterSub | ToolProfile::Architect => (
                &["ui.list_views", "ops.status_dashboard"],
                "In-app UI navigation is restricted to the full-legacy profile to keep writing and architect surfaces focused. Inspect views via ui.list_views or switch to full-legacy.",
            ),
            _ => (
                &["ui.list_views"],
                "ui.navigate is hidden by the active tool profile.",
            ),
        }),
        "ops.export_book" => Some(match profile {
            ToolProfile::Reviewer => (
                &["ops.export_readiness", "ops.status_dashboard"],
                "Book export is disabled in the read-only reviewer profile. Check readiness via ops.export_readiness or switch to writer-sub.",
            ),
            ToolProfile::Architect => (
                &["ops.export_readiness", "ops.status_dashboard"],
                "Book export is hidden in the architect profile. Check readiness via ops.export_readiness or switch to writer-sub.",
            ),
            _ => (
                &["ops.export_readiness"],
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
    if let Some(hit) = blocked_pipeline_guidance(profile, tool_name) {
        return hit;
    }
    if let Some(hit) = blocked_workflow_guidance(profile, tool_name) {
        return hit;
    }
    if let Some(hit) = blocked_l9_and_staging_guidance(profile, tool_name) {
        return hit;
    }
    if let Some(hit) = blocked_steward_guidance(profile, tool_name) {
        return hit;
    }
    (
        &["app.status", "project.state"],
        "This tool is hidden by the active MCP tool profile. Switch to full-legacy if you explicitly need legacy tools.",
    )
}
