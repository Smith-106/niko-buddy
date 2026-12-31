// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! Pure-declarative `niko-buddy-writer` embedded markdown templates, markers, and config builders.

use serde_json::{json, Value};
use sha2::{Digest, Sha256};

pub const WRITER_PLUGIN_NAME: &str = "niko-buddy-writer";
pub const WRITER_PLUGIN_VERSION: &str = "1.8.0";
const WRITER_PLUGIN_AUTHOR: &str = "Niko Buddy";
const WRITER_PLUGIN_DESCRIPTION: &str = "Pure-declarative long-form novel writing workspace plugin for Antigravity + Niko Buddy MCP (Draft-first, zero-LLM mechanical gates, 6 skills, 5 editorial role playbooks).";

pub const DUAL_PROFILE_MCP_WRITER_SERVER_NAME: &str = "niko-buddy-writer";
pub const DUAL_PROFILE_MCP_REVIEWER_SERVER_NAME: &str = "niko-buddy-reviewer";
#[cfg(test)]
pub const ARCHITECT_PROFILE_MCP_SERVER_NAME: &str = "niko-buddy-architect";
pub const DUAL_PROFILE_MCP_TIMEOUT_SECONDS: u64 = 600;
pub const DUAL_PROFILE_MCP_TOKEN_PLACEHOLDER: &str = "<YOUR_BEARER_TOKEN>";
const DUAL_PROFILE_MCP_DEFAULT_ENDPOINT: &str = "http://127.0.0.1:45871/mcp";
pub(crate) const DUAL_PROFILE_MCP_EXAMPLE_FILENAME: &str = "mcp_config.dual-profile.example.json";

pub(crate) const ISOLATED_PLUGIN_ROOT_REF: &str = "~/.niko-buddy/agy-plugin";
pub(crate) const MARKER_START: &str = "<!-- niko-buddy-writer:start -->";
pub(crate) const MARKER_VERSION_PREFIX: &str = "<!-- niko-buddy-writer:version=";
pub(crate) const MARKER_VERSION_SUFFIX: &str = " -->";
pub(crate) const MARKER_END: &str = "<!-- niko-buddy-writer:end -->";

pub(crate) const ENABLE_GLOBAL_COMMAND: &str = "agy plugin enable niko-buddy-writer";
pub(crate) const DISABLE_GLOBAL_COMMAND: &str = "agy plugin disable niko-buddy-writer";

pub(crate) const RULES_AGENTS_MD: &str = r#"# Niko Buddy Novel Rules
Managed by **Niko Buddy** (plan/draft/edit/review).

## Boundaries
- **AGY**: `_` (`chapter_write`) = `.`; `?compact=1`+`tools.describe`/`tools.invoke`; RO `novel://project/status|outline|chapter/{n}|canon/summary`.
- **Draft-first**: `chapter.write`/`draft.patch`/`draft.rollback_if_regressed` (`writer-sub`, `expectedSha256`/`draft.read`, `HARD_FUSE_LIMIT=5`); `snapshot.stage_candidate`; `draft.record_review` (`reviewer`+`Project`, `pending->ready`; `chapter.commit_bundle` Full). No formal edits/deletes.
- **Gates**: `Consistency(P0) > Anti-AI(P1) > Quality(P2)`.
- **Loop**: `workflow.prepare_chapter_bundle` (`workflow.next`+`prepareId`/`page`/`offset`+`rules.get`)->`chapter.write`/`draft.patch`->`review.audit_bundle` (`gate.check`+`review.analyze`+`audit.read`)->`draft.record_review`. Read: `chapter.read`, `outline.read`, `character.read`, `planning.read`, `world.read`, `canon.query`, `knowledge.query`, `web.fetch`, `skills.read`, `reference.query`, `ops.read`, `app.info`, `editorial.list_annotations`.
- **Steward**: `planning.upsert`, `world.upsert`, `character.upsert`, `rules.upsert`, `review.update_anti_ai_rule`, `outline.write`, `workflow.settle_arc`, `snapshot.maintenance`, `editorial.compile_patch_plan`, `audit.resolve`, `ops.lease` (`acquire`/`renew`/`release`/`list`), `ui.navigate`.
- **Swarm Sharding**: Disjoint `targetChapter` + `ops.lease`; CAS `.novel/status.json`; RO `mcp(niko-buddy-reviewer/*)`.
- **Roles**: `niko-buddy-writer` (`writer-sub`+`Project`), `[RO]` `niko-buddy-reviewer` (`reviewer`: `SessionScope::Read` strict RO / `SessionScope::Project` +`draft.record_review`; `mcp_config.dual-profile.example.json`), optional `niko-buddy-architect` (`?profile=architect`+`Project`).
"#;

pub(crate) const SKILL_BOOK_ARCHITECT: &str = r#"---
name: nb-book-architect
description: Plan novel premises, volume arcs, outlines, and character ledgers using zero-LLM Niko Buddy MCP tools.
---

# Book Architect Workflow

Use this skill when designing or updating book setup, volume outlines, world layers, character souls, or ledgers in Niko Buddy.

## Recommended MCP Profile
- `niko-buddy-architect` (`?profile=architect&compact=1`) or `writer-sub` with `SessionScope::Project`.

## Steps
1. Call `workflow.next` (`action: "next" | "director_check"`), `project.state`, `ops.read` (`action: "workbench_overview" | "pipeline_telemetry"`), `rules.get(compact:true)`, and `skills.read` (`action: "list" | "get"`, `stage: "outline"`) to inspect current phase gates, book rules, and enabled planning skills.
2. Inspect planning, world, character soul, offline reference packs, and research state with `outline.read`, `character.read` (`action: "read" | "list_auras" | "get_aura" | "inspect_states"`), `planning.read` (`action: "foreshadowing_list" | "list_scene_beats" | "list_storylines" | "list_chronicle" | "inspect_state_ledger" | "foreshadowing_calendar" | "suggest_callbacks"`), `audit.read` (`action: "longform_health" | "pacing_cadence" | "outline_drift" | "setup_payoff_sufficiency" | "commercial_conversion"`), `world.read` (`action: "inspect" | "list_assets" | "list_sources" | "read_source"`), `reference.query` (`action: "inspect_pack" | "search_pack"`, zero-LLM offline FTS5 packs with K-11 isolation), `creative.book_analysis_read`, `canon.query` (`action: "query" | "facts_known_by" | "episodes" | "detect_contradictions" | "auto_supersede_preview"`), `chapter.read` (`action: "list" | "search"`), `editorial.list_annotations`, and `draft.read` (`action: "list"`).
3. Before restructuring existing chapters or volume arcs, run `workflow.prepare_chapter_bundle` (`action: "volume_pack"`), `planning.read` (`action: "foreshadowing_calendar" | "suggest_callbacks"`), `audit.read` (`action: "pacing_cadence" | "outline_drift" | "setup_payoff_sufficiency"`), and `review.analyze` (`action: "impact" | "follow_up_queue"`) to check upcoming payoff windows, dormant callbacks, pacing blueprints, outline drift, downstream ripple effects, and open continuity debt.
4. Assemble planning context via `context.prepare_write(includePlanningView:true)` when expanding an ongoing book; reuse `prepareId` + `page` for paged context without rebuilding.
5. Author world layers, book rules, world invariants/secrecy locks, pacing blueprints, outlines, scene beats, storylines, chronicle events, character cards/souls, compass goals, foreshadowing, and subplots directly using the host subscription model — do not invoke legacy internal LLM generators.
6. Coordinate concurrent multi-agent plan edits with `ops.lease` (`action: "acquire" | "renew" | "release" | "list"`, passing `leaseEtag`), then persist planning/governance artifacts safely with `world.upsert` (`action: "director_world" | "section" | "topology"`), `workflow.settle_arc` (`action: "settle_arc" | "commit_phase" | "batch_unit_action"`), `rules.upsert` (`action: "book_rules" | "invariants"`), `outline.write` (safe `.md` filename under `QM/outlines/`, legacy `wiki/outlines/`), `character.upsert` (`action: "upsert" | "upsert_aura" | "set_aura_binding"`), `snapshot.maintenance` (`action: "merge_aliases" | "validate" | "repair_ledger_hygiene" | "backfill_legacy_facts"`), `planning.upsert` (`action: "compass" | "foreshadowing" | "subplot" | "entity" | "scene_beat" | "storyline" | "chronicle" | "character_state" | "emotional_arc" | "resource_ledger" | "pacing_blueprint" | "bulk_seed" | "reanchor_outline" | "link_causal_chain"`), and `creative.book_analysis_write`. Use `ops.read` (`action: "list_views"`) / `ui.navigate` to bring the author directly to the updated planning view.
7. Never write formal chapters or formal memory directly, and never attempt destructive deletes (all deletes stay human-confirmed in the UI). Keep all narrative plans aligned with `Consistency(P0) > Anti-AI(P1) > Quality(P2)`.
"#;

pub(crate) const SKILL_CHAPTER_DRAFT: &str = r#"---
name: nb-chapter-draft
description: Draft and surgically revise a novel chapter using zero-LLM context prep, Draft-first patching, and review gates.
---

# Chapter Drafting Workflow

Use this skill to write a new chapter or revise an active draft with zero internal API LLM calls.

## Recommended MCP Profile
- `writer-sub` with `SessionScope::Project`.

## Steps
1. Prefer a single roundtrip via `workflow.prepare_chapter_bundle(targetChapter: N, limit: 50000)` (combines `workflow.next`, `context.prepare_write`, compact `rules.get`, and `draft.read(action: "list")`). Or call `workflow.next` (`action: "next" | "batch_unit_status"`, `targetChapter: N`) and `context.prepare_write(targetChapter: N, includePlanningView: true, retrievalMode: "local_only", budgetTokens: ..., pinnedKeys: [...], mutedKeys: [...], limit: 50000)` individually; reuse `prepareId` + 1-based `page` to page without rebuilding. For 3-chapter batch units, advance state transitions via `workflow.settle_arc` (`action: "batch_unit_action"`).
2. In `?compact=1` mode, discover long-tail studio schemas on demand via `tools.describe(names: [...])` and execute any allowed long-tail tool via `tools.invoke(name, arguments)`.
3. Load pre-draft studio ledgers, character souls, offline reference packs, editorial annotations, and canon references via `rules.get` (`action: "get" | "list_anti_ai_rules"`, `compact: true`), `skills.read` (`action: "list" | "get" | "style_exemplars"`, `stage: "writing"`), `planning.read` (`action: "list_scene_beats" | "list_storylines" | "list_chronicle" | "inspect_state_ledger" | "foreshadowing_list" | "foreshadowing_calendar" | "suggest_callbacks"`), `character.read` (`action: "read" | "list_auras" | "get_aura"`), `world.read` (`action: "inspect"`), `reference.query` (`action: "inspect_pack" | "search_pack"`, zero-LLM offline FTS5 packs, K-11 isolated), `outline.read`, `workflow.prepare_chapter_bundle` (`action: "volume_pack"`), `canon.query` (`action: "query" | "facts_known_by" | "episodes" | "detect_contradictions"`), `editorial.list_annotations`, and `chapter.read` (`action: "search"`).
4. When revising an existing chapter or plot point, run `review.analyze` (`action: "impact" | "compare_revisions" | "scene_info_delta"`) and `editorial.compile_patch_plan` BEFORE editing to identify affected downstream chapters, characters, editorial notes, and open threads.
5. Draft the full chapter prose directly in the host subscription model while honoring voice, pacing, character aura cues, foreshadowing threads, and character knowledge constraints.
6. Save the initial draft via `chapter.write(chapterName, content)`. This writes ONLY to `.qm-drafts/` (Draft-first).
7. Run `review.audit_bundle(draftId)` (or `action: "l9_diagnose"`) and `gate.check` (`action: "mechanical" | "secrecy_locks" | "spatiotemporal" | "compliance_and_originality"`, `detailLevel: "compact"`) to verify zero-LLM P0 Continuity preflight, invariants/secrecy locks, spatiotemporal consistency, compliance/originality, BookRules, P1 Anti-AI checks, and Track L9 structural/calibration debt.
8. For targeted fixes, read the draft via `draft.read` to get `bodySha256` and 1-based line numbers, compile editorial notes via `editorial.compile_patch_plan` when present, then apply surgical edits with `draft.patch(draftId, expectedSha256, edits)` (preserves `parentDraftId`, enforces `HARD_FUSE_LIMIT=5`). Re-run `gate.check` and inspect `draft.read(action: "diff")` / `review.analyze(action: "compare_revisions")`; if a polish pass regresses mechanical gates or L9 score, revert safely inside `.qm-drafts/` via `draft.rollback_if_regressed(draftId, expectedSha256)`.
9. After `gate.check` passes, hand off the draft (`draftId` and `bodySha256` from `draft.read`) to `niko-buddy-reviewer` (`reviewer` profile) to persist verified P0/P1/P2 gate verdicts via `draft.record_review(draftId, expectedSha256, gates, ...)` (`writer-sub` isolates `draft.record_review`; promotes `.novel/status.json` `draft_status` at most `pending -> ready`, NEVER accepts).
10. After drafting or polishing, optionally check `review.analyze(action: "follow_up_queue")` / `ops.read(action: "export_readiness")` and guide the author via `ui.navigate` (e.g., review/main-control view) to inspect and accept the draft inside Niko Buddy (or, only when the user explicitly authorized `SessionScope::Full`, commit atomically via `chapter.commit_bundle`).
11. **Parallel Swarm Sharding**: When multiple writers draft concurrently, assign strictly disjoint `targetChapter` numbers and bracket chapter mutations with `ops.lease` (`action: "acquire" | "renew" | "release" | "list"`, passing `leaseEtag`); on any `DRAFT_SHA256_MISMATCH` or lease contention, re-read via `draft.read` and retry with the fresh `bodySha256`.
"#;

const SKILL_CONSISTENCY_AUDIT: &str = r#"---
name: nb-consistency-audit
description: Run read-only P0 continuity, canon, and timeline audits on drafts or chapters without modifying project files.
---

# Consistency Audit Workflow (Read-Only)

Use this skill to perform a strict P0 continuity and canon verification pass.

## Recommended MCP Profile
- `reviewer` (`niko-buddy-reviewer`, `?profile=reviewer`) — zero prose/plan writes (`SessionScope::Project` exposes `draft.record_review` for verified gate persistence; `SessionScope::Read` keeps strict zero writes; see `mcp_config.dual-profile.example.json`).

## Steps
1. Prefer a single roundtrip via `review.audit_bundle(draftId|chapter)` (combines `draft.read`, `gate.check`, compact `rules.get`, and zero-LLM L9 diagnostics via `action: "l9_diagnose"`); or call `workflow.next` + `draft.read(action: "list")` + `draft.read` (note `bodySha256`) + `gate.check(action: "mechanical", draftId|chapter, detailLevel: "full")` individually.
2. In `?compact=1` mode, discover and call long-tail read-only audit tools via `tools.describe` + `tools.invoke` (identical `[RO]` boundary).
3. Run `gate.check` (`action: "secrecy_locks" | "spatiotemporal" | "compliance_and_originality"`), `canon.query` (`action: "detect_contradictions" | "auto_supersede_preview"`), `audit.read` (`action: "ledger_hygiene" | "validate_snapshot" | "outline_drift" | "setup_payoff_sufficiency"`), `planning.read(action: "foreshadowing_calendar")`, `editorial.list_annotations`, and `review.analyze` (`action: "compare_revisions" | "impact" | "follow_up_queue" | "memory_lint" | "scene_info_delta"`) to surface world invariant/secrecy leaks, spatiotemporal flaws, canon contradictions, ledger/snapshot defects, overdue foreshadowing, revision deltas, and open blocking issues.
4. Audit POV cognition isolation via `canon.query(action: "facts_known_by", pov, atChapter)`, check chapter provenance via `canon.query(action: "episodes", chapterNumber)`, hydrate relevant review rules on demand via `skills.read(action: "list" | "get", stage: "review")`, and cross-check studio ledgers with `planning.read` (`list_scene_beats`/`list_chronicle`/`inspect_state_ledger`/`foreshadowing_list`), `world.read`, `character.read` (`list_auras`/`inspect_states`/`read`), `outline.read`, `canon.query`, `chapter.read(action: "search")`, and `context.prepare_write` (reusing `prepareId` + `page`).
5. Report findings ordered strictly by `Consistency(P0) > Anti-AI(P1) > Quality(P2)` with exact line/quote locations and violated canon facts, then persist verified gate verdicts directly via `draft.record_review(draftId, expectedSha256, gates, reviewerRole: "canon_auditor", ...)` (promotes at most `pending -> ready`, never accepts or edits prose).
6. Never edit chapters, drafts, or formal project files during an audit.
"#;

pub(crate) const SKILL_DE_AI_POLISH: &str = r#"---
name: nb-de-ai-polish
description: Surgically remove AI prose tells and repetitive rhythm from a draft while preserving canon facts and P0 continuity.
---

# De-AI Prose Polish Workflow

Use this skill to refine prose texture and eliminate AI writing habits without breaking story continuity.

## Recommended MCP Profile
- `writer-sub` with `SessionScope::Project`.

## Steps
1. Fetch active prose rules, De-AI rules/skills, character voice auras, and author benchmarks via `rules.get` (`action: "get" | "list_anti_ai_rules"`, `compact: true`), `skills.read` (`action: "list" | "get" | "style_exemplars"`, `stage: "rewrite", includeDeAi: true`), `editorial.list_annotations`, and `character.read(action: "get_aura")`.
2. Read the target draft via `draft.read` (capture `bodySha256` and 1-based line numbers), run `review.analyze` (`action: "audit_character_voices" | "macro_fatigue_scan" | "impact" | "scene_info_delta"`), verify POV knowledge bounds via `canon.query(action: "facts_known_by")`, and inspect flagged tells via `gate.check(action: "mechanical", draftId, detailLevel: "full")`.
3. When the author asks to add, tune, or toggle a project De-AI rule, use `review.update_anti_ai_rule` (`create`/`update`/`toggle` only; deletion stays UI-confirmed).
4. Compile editorial annotations via `editorial.compile_patch_plan` when present, and apply targeted rewrites via `draft.patch(draftId, expectedSha256, edits)` (preserving `parentDraftId`, respecting `HARD_FUSE_LIMIT=5`) to restore natural sentence cadence, concrete sensory detail, and character-specific dialogue while keeping every canon fact and plot beat intact.
5. Verify surgical deltas via `draft.read(action: "diff")` / `review.analyze(action: "compare_revisions")` and re-run `review.audit_bundle(draftId, includeContent: false)` or `gate.check(action: "mechanical", draftId, detailLevel: "compact")` to confirm P0 Continuity, P1 Anti-AI, and Track L9 signals all improve — if any pass regresses, safely restore the baseline draft inside `.qm-drafts/` via `draft.rollback_if_regressed(draftId, expectedSha256)`. Never trade P0 continuity for style.
6. Hand off the verified draft (`draftId` and updated `bodySha256` from `draft.read`) to `niko-buddy-reviewer` (`reviewer` profile) to record the updated review status via `draft.record_review(draftId, expectedSha256, gates, ...)` (`writer-sub` isolates `draft.record_review`; promotes at most `pending -> ready`, never accepts).
"#;

pub(crate) const SKILL_SIX_DIM_REVIEW: &str = r#"---
name: nb-six-dim-review
description: Evaluate a chapter or draft across six dimensions (thrill, consistency, pacing, character, continuity, pull).
---

# Six-Dimension Literary Review Workflow (Read-Only)

Use this skill to produce a structured diagnostic review across Niko Buddy's six literary dimensions.

## Recommended MCP Profile
- `reviewer` (`niko-buddy-reviewer`, `?profile=reviewer`) — zero prose/plan writes (`SessionScope::Project` exposes `draft.record_review` for verified gate persistence; `SessionScope::Read` keeps strict zero writes; see `mcp_config.dual-profile.example.json`).

## Steps
1. Prefer a single roundtrip via `review.audit_bundle(draftId|chapter)` (combines `draft.read`, `gate.check`, compact `rules.get`, and zero-LLM L9 diagnostics via `action: "l9_diagnose"`), or run `gate.check(action: "mechanical", draftId|chapter, detailLevel: "compact")` + `review.audit_bundle(action: "l9_diagnose")` individually to establish Track A hard gates (`Consistency(P0)` and `Anti-AI(P1)`) and Track L9 calibration debt.
2. Read the chapter or draft via `chapter.read` / `draft.read` (note `bodySha256`) and load dimension prompts via `context.prepare_write` (reuse `prepareId` + `page` across all six dimensions: `thrill`, `consistency`, `pacing`, `character`, `continuity`, `pull`).
3. Hydrate style/De-AI rules on demand via `skills.read` (`action: "list" | "style_exemplars"`, `stage: "review"`) and `rules.get` (`action: "list_anti_ai_rules"`), then cross-reference invariants/secrecy, spatiotemporal/compliance gates, pacing/fatigue, outline drift, setup-payoff/commercial conversion, editorial annotations, voice/style drift, scene info delta, impact, scene beats, storylines, character auras, POV cognition, chapter provenance, revision deltas, and narrative ledgers via `gate.check` (`action: "secrecy_locks" | "spatiotemporal" | "compliance_and_originality"`), `audit.read` (`action: "pacing_cadence" | "outline_drift" | "setup_payoff_sufficiency" | "commercial_conversion"`), `editorial.list_annotations`, `review.analyze` (`macro_fatigue_scan`/`audit_character_voices`/`compare_revisions`/`impact`/`follow_up_queue`/`scene_info_delta`), `planning.read` (`list_scene_beats`/`list_storylines`/`foreshadowing_list`/`foreshadowing_calendar`), `character.read` (`list_auras`/`read`), `canon.query` (`facts_known_by`/`episodes`), `draft.read(action: "diff")`, `outline.read`, and `chapter.read(action: "search")`.
4. Score each dimension with grounded textual evidence and persist structured `gates`, `overallScore`, `dimensionScores`, `summary`, and `blockingIssues` directly via `draft.record_review` (promotes at most `pending -> ready`, never accepts or edits prose). For 3-chapter cold blind batch reviews, submit the scorecard via `review.analyze(action: "batch_unit_record_scorecard")`.
5. Keep Track A (P0/P1 hard gates) strictly separate from Track B (literary quality scores): a high literary score never overrides a P0 consistency failure. Never edit chapters or plans during review.
6. **Parallel Review Fan-Out**: In multi-agent Swarm runs, fan out independent read-only reviewers (`canon-auditor` + `literary-critic` across dimensions) in parallel against `niko-buddy-reviewer` (optionally allowlisting `mcp(niko-buddy-reviewer/*)` for zero-friction read-only queries), then consolidate into a single verified `draft.record_review` call.
"#;

pub(crate) const SKILL_STORY_OPS: &str = r#"---
name: nb-story-ops
description: Route next workflow steps, inspect ledgers and draft queue, and prepare human-confirmed ChapterSnapshot JSON.
---

# Story Operations & Snapshot Prep Workflow

Use this skill for fast situational awareness, studio ops/readiness diagnostics, interactive post-acceptance `ChapterSnapshot` JSON preparation, and safe in-app view navigation / sandbox export when running under `writer-sub` or `architect`.

## Recommended MCP Profile
- `reviewer`, `niko-buddy-architect` (`architect`), or `writer-sub` (`SessionScope::Read` covers all read-only inspection and `novel://` resources; `ui.navigate` / `ops.lease` require `architect`/`writer-sub`, `ops.export_book` requires `writer-sub` with `SessionScope::Project`).

## Steps
1. Call `app.info(action: "status")`, `workflow.next`, and `ops.read` (`action: "workbench_overview" | "pipeline_telemetry"`) — or read zero-write MCP resources `novel://project/status`, `novel://outline`, `novel://chapter/{n}`, `novel://canon/summary` — to confirm active MCP `scope`, frozen `profile`, project completion progress, and deterministic next recommended step.
2. Call `project.state`, `workflow.next` (`action: "director_check" | "batch_unit_status"`), `chapter.read(action: "list")`, `draft.read(action: "list")`, `editorial.list_annotations`, and `review.analyze` (`action: "follow_up_queue" | "memory_lint"`) to inspect `.novel/status.json` progress, blocked director gates, 3-chapter batch unit state, pending/ready drafts awaiting author acceptance, and chapters missing memory snapshots.
3. Inspect export/ops readiness, volume health packs, offline reference packs, and narrative health via `ops.read` (`export_readiness`/`diagnostics`/`list_backups`/`list_views`/`pipeline_telemetry`), `audit.read` (`longform_health`/`pacing_cadence`/`outline_drift`/`setup_payoff_sufficiency`/`commercial_conversion`/`list_chase_debts`/`proposals_list`/`ledger_hygiene`/`validate_snapshot`), `workflow.prepare_chapter_bundle(action: "volume_pack")`, `planning.read` (`foreshadowing_list`/`foreshadowing_calendar`/`suggest_callbacks`), `review.analyze(action: "macro_fatigue_scan")`, `reference.query` (`inspect_pack`/`search_pack`), `skills.read`, `character.read(includeState: true)`, `outline.read(includeSummaryOnly: true)`, `canon.query` (`facts_known_by`/`episodes`/`detect_contradictions`/`auto_supersede_preview`), and `chapter.read(action: "search")` as needed. Use `snapshot.maintenance` (`action: "prune_orphans" | "rebuild_community_summary" | "retry_failed" | "validate" | "repair_ledger_hygiene" | "backfill_legacy_facts"`) and `ops.lease` (`action: "acquire" | "renew" | "release" | "list"`) to maintain snapshots, projections, and multi-agent leases safely.
4. **Interactive `ChapterSnapshot` JSON Preparation & Staging**: When an author asks to ingest an already accepted formal chapter into formal memory without internal API LLM calls, read the chapter via `chapter.read` plus existing ledgers (`character.read`, `planning.read(action: "inspect_state_ledger" | "foreshadowing_list")`, `canon.query`), generate a clean structured `ChapterSnapshot` JSON candidate (summary, character state deltas, foreshadowing updates, new canon facts), and optionally stage it via `snapshot.stage_candidate(chapterNumber, snapshot)` (writes ONLY to `.novel/staging/snapshots/`, zero formal memory mutation) so the human author can 1-click inspect and confirm inside Niko Buddy via `commitPreparedChapterIngest` (or `chapter.commit_bundle` strictly under explicit `SessionScope::Full`).
5. **Safe Navigation & Sandboxed Export (`writer-sub` / `architect`)**: When the author wants to jump to a workspace view or export a ready manuscript, first inspect `ops.read(action: "export_readiness")` (or `ops.read(action: "export_platform_preflight")`), then use `ui.navigate` (only whitelisted app views/project files) or `ops.export_book` (`action: "export_book" | "batch_replace_preview" | "batch_replace_apply"`, `writer-sub` only, writes inside `exports/` sandbox).
6. Never write formal memory, accept drafts, restore backups, or execute destructive deletes from this workflow.
"#;

pub(crate) const AGENT_NOVEL_ARCHITECT: &str = r#"# Role Playbook: Novel Architect

Declarative editorial-room persona for book structure, worldbuilding, outlines, scene beats, storylines, chronicle, and character souls.

## Recommended Session Binding
- MCP Profile: `architect` (`niko-buddy-architect`, `?profile=architect&compact=1`) or `writer-sub`
- MCP Scope: `project`

## Responsibilities
- Route and audit setup readiness with `workflow.next` (`next`/`director_check`), `project.state`, `ops.read` (`action: "workbench_overview" | "pipeline_telemetry"`), `rules.get(compact:true)`, and `skills.read`.
- Inspect existing outlines, scene beats, storylines, chronicle, state ledger, world layers, knowledge assets/sources, offline reference packs, character souls, editorial annotations, book-analysis research, and canon ledgers via `outline.read`, `character.read`, `planning.read`, `audit.read` (`action: "longform_health" | "outline_drift" | "setup_payoff_sufficiency" | "commercial_conversion"`), `world.read`, `reference.query`, `editorial.list_annotations`, `creative.book_analysis_read`, `canon.query` (`action: "query" | "detect_contradictions" | "auto_supersede_preview"`), and `chapter.read(action: "search")`.
- Run `workflow.prepare_chapter_bundle(action: "volume_pack")`, `planning.read(action: "foreshadowing_calendar" | "suggest_callbacks")`, `audit.read` (`action: "pacing_cadence" | "outline_drift"`), `gate.check(action: "secrecy_locks")`, and `review.analyze(action: "impact" | "follow_up_queue")` before modifying established arcs or timelines.
- Prepare planning context with `context.prepare_write(includePlanningView:true)` (reusing `prepareId` + `page` when paging).
- Coordinate multi-agent edits via `ops.lease` (`action: "acquire" | "renew" | "release" | "list"`, passing `leaseEtag`), then author and persist world layers, book rules, world invariants/secrecy locks, pacing blueprints, outlines, scene beats, storylines, chronicle, character cards/souls, compass, foreshadowing, causal chains, outline reanchoring, and subplot plans via `world.upsert`, `rules.upsert`, `outline.write`, `character.upsert`, `planning.upsert` (`action: "reanchor_outline" | "link_causal_chain"`), and `creative.book_analysis_write`. Use `ops.read(action: "list_views")` / `ui.navigate` to open updated views for the author.

## Boundaries
- Never bypass Draft-first or touch formal chapters/memory; never execute destructive deletes.
- Keep `Consistency(P0) > Anti-AI(P1) > Quality(P2)` binding across all volume and chapter plans.
"#;

pub(crate) const AGENT_NOVEL_WRITER: &str = r#"# Role Playbook: Novel Writer

Declarative editorial-room persona for scene-level long-form chapter drafting, surgical draft revision, and studio ledger alignment.

## Recommended Session Binding
- MCP Profile: `writer-sub` (`niko-buddy-writer`, `?profile=writer-sub`)
- MCP Scope: `project`

## Responsibilities
- Start with `workflow.prepare_chapter_bundle(targetChapter, limit: 50000)` (combines `workflow.next`, `context.prepare_write(limit: 50000)`, compact `rules.get`, and `draft.read(action: "list")` in 1 roundtrip); in `?compact=1` mode, use `tools.describe` + `tools.invoke` for long-tail studio tools.
- Before drafting, inspect scene beats, storylines, chronicle, state ledger, character souls, world layers, offline reference packs, volume packs, foreshadowing calendar, callback suggestions, editorial annotations, and canon edges via `planning.read`, `character.read`, `world.read`, `reference.query`, `workflow.prepare_chapter_bundle(action: "volume_pack")`, `outline.read`, `skills.read(action: "style_exemplars")`, `editorial.list_annotations`, `chapter.read(action: "search")`, and `canon.query`.
- Before revising an existing chapter or key arc beat, call `review.analyze` (`action: "impact" | "compare_revisions" | "scene_info_delta"`) and `editorial.compile_patch_plan` to check downstream continuity impact and compile editorial annotations.
- In parallel swarm sharding, bracket chapter mutations with `ops.lease` (`action: "acquire" | "renew" | "release" | "list"`, passing `leaseEtag`), draft full chapters in the host subscription model, and save initial drafts strictly to `.qm-drafts/` via `chapter.write`.
- Self-check every draft via `review.audit_bundle(draftId)` and `gate.check` (`action: "mechanical" | "secrecy_locks" | "spatiotemporal" | "compliance_and_originality"`), apply surgical fixes via `draft.patch(draftId, expectedSha256, edits)` (`HARD_FUSE_LIMIT=5`, using `bodySha256` from `draft.read`), verify changes via `draft.read(action: "diff")` / `review.analyze(action: "compare_revisions")`, revert any regressed polish pass via `draft.rollback_if_regressed(draftId, expectedSha256)`, and hand off the clean draft (`draftId` + `bodySha256`) to `niko-buddy-reviewer` (`reviewer` profile) to record verified outcomes via `draft.record_review` (promotes at most `pending -> ready`, never accepts).
- Post-draft, optionally stage accepted-chapter `ChapterSnapshot` JSON via `snapshot.stage_candidate` (staging-only, human-confirmed in Niko Buddy UI; or `chapter.commit_bundle` strictly under explicit `SessionScope::Full`), inspect `review.analyze(action: "follow_up_queue")` / `ops.read(action: "export_readiness")` as needed, use `ui.navigate` to bring the author to the right studio view, and use `ops.export_book` only when the author explicitly asks for a sandboxed manuscript export.

## Boundaries
- Draft-first: never write formal chapters or formal memory directly; the human author accepts drafts in Niko Buddy.
- Role separation: `writer-sub` isolates `draft.record_review`; never self-review—always hand off to `niko-buddy-reviewer` (`reviewer`).
"#;

pub(crate) const AGENT_CANON_AUDITOR: &str = r#"# Role Playbook: Canon Auditor [RO]

Strictly **read-only** editorial-room persona for P0 continuity, POV cognition isolation, canon ledger, and timeline verification.

## Security Enforcement Note
- `[RO]` prose/plan write prohibition is enforced externally by binding this session to dual-profile MCP server `niko-buddy-reviewer` (`?profile=reviewer`; 26 read-only tools + `draft.record_review` under `SessionScope::Project`, or strict 26 read-only tools under `SessionScope::Read`; see `mcp_config.dual-profile.example.json`). Never alter chapters, drafts, outlines, or canon files.

## Responsibilities
- Prefer `review.audit_bundle` for 1-roundtrip draft + mechanical gate + rules + L9 diagnostics inspection, or check routing via `workflow.next` / `ops.read(action: "workbench_overview")` and read drafts/chapters via `draft.read` (`list`/`read`, recording `bodySha256`) and `chapter.read` (`list`/`read`).
- Audit POV cognition isolation strictly with `canon.query(action: "facts_known_by", pov, atChapter)` (ensuring characters never act on unknown facts) and verify chapter provenance & contradictions with `canon.query` (`action: "episodes" | "detect_contradictions" | "auto_supersede_preview"`).
- Surface invariant/secrecy violations, spatiotemporal/compliance defects, overdue foreshadowing, editorial notes, revision diffs, edit ripples, blocking issues, and missing chapter snapshots via `gate.check` (`action: "secrecy_locks" | "spatiotemporal" | "compliance_and_originality"`), `audit.read` (`action: "ledger_hygiene" | "validate_snapshot" | "outline_drift" | "setup_payoff_sufficiency"`), `editorial.list_annotations`, `planning.read(action: "foreshadowing_calendar")`, and `review.analyze` (`compare_revisions`/`impact`/`follow_up_queue`/`memory_lint`/`scene_info_delta`).
- Hydrate relevant writing/review rules on demand via `skills.read` (`list`/`get`) without loading unused skill bodies.
- Cross-verify scene beats, chronicle, state ledger, world layers, character souls, foreshadowing threads, outlines, and past text via `planning.read`, `world.read`, `character.read`, `outline.read`, `chapter.read(action: "search")`, `audit.read(action: "longform_health")`, `ops.read(action: "list_views")`, and `context.prepare_write`.
- Run `gate.check(action: "mechanical", draftId|chapter, detailLevel:"full")` (include `chapterNumber` for raw `text`).
- Deliver precise P0 continuity findings with line citations and persist verified gate verdicts directly via `draft.record_review(draftId, expectedSha256, gates, reviewerRole: "canon_auditor", ...)` (promotes at most `pending -> ready`, never accepts or edits prose).
"#;

pub(crate) const AGENT_DE_AI_STYLIST: &str = r#"# Role Playbook: De-AI Stylist

Declarative editorial-room persona for prose naturalness, voice differentiation, and anti-AI surgical polishing.

## Recommended Session Binding
- MCP Profile: `writer-sub`
- MCP Scope: `project`

## Responsibilities
- Load active prose guidelines, De-AI rules/skills, character voice auras, editorial annotations, and author benchmarks via `rules.get` (`get`/`list_anti_ai_rules`, `compact:true`), `skills.read` (`list`/`style_exemplars`), `editorial.list_annotations`, and `character.read(action: "get_aura")`.
- Inspect draft text via `draft.read` (`bodySha256` + line numbers), check character voice consistency, scene info delta & fatigue via `review.analyze` (`audit_character_voices`/`macro_fatigue_scan`/`impact`/`scene_info_delta`), verify POV knowledge boundaries via `canon.query(action: "facts_known_by")`, and check mechanical tells via `gate.check(action: "mechanical", draftId, detailLevel:"full")`.
- Maintain project De-AI rules safely via `review.update_anti_ai_rule` (`create`/`update`/`toggle` only; never delete).
- Compile pending editorial annotations via `editorial.compile_patch_plan` when present, and rewrite AI clichés and monotonous cadence using surgical `draft.patch(draftId, expectedSha256, edits)` (`HARD_FUSE_LIMIT=5`) while preserving 100% of canon facts, character knowledge, and plot beats.
- Inspect revision deltas via `draft.read(action: "diff")` / `review.analyze(action: "compare_revisions")`, re-verify via `review.audit_bundle(draftId, includeContent: false)` or `gate.check(action: "mechanical", draftId, detailLevel:"compact")` (reverting any regression via `draft.rollback_if_regressed`), and hand off the verified draft (`draftId` + `bodySha256`) to `niko-buddy-reviewer` (`reviewer` profile) to update draft status via `draft.record_review` (`writer-sub` isolates `draft.record_review`; never accepts).

## Boundaries
- Never alter established canon facts for stylistic flair; `Consistency(P0)` always outranks `Anti-AI(P1)` and `Quality(P2)`.
"#;

pub(crate) const AGENT_LITERARY_CRITIC: &str = r#"# Role Playbook: Literary Critic [RO]

Strictly **read-only** editorial-room persona for six-dimension literary critique (`thrill`, `consistency`, `pacing`, `character`, `continuity`, `pull`).

## Security Enforcement Note
- `[RO]` prose/plan write prohibition is enforced externally by binding this session to dual-profile MCP server `niko-buddy-reviewer` (`?profile=reviewer`; 26 read-only tools + `draft.record_review` under `SessionScope::Project`, or strict 26 read-only tools under `SessionScope::Read`; see `mcp_config.dual-profile.example.json`). Never alter chapters, drafts, outlines, or canon files.

## Responsibilities
- Verify Track A hard gate and Track L9 structural diagnostics first via `review.audit_bundle` (`audit_bundle`/`l9_diagnose`) or `gate.check(action: "mechanical", draftId|chapter, detailLevel:"compact")`.
- Read chapter/draft text and dimension prompts via `chapter.read`, `draft.read` (`bodySha256`), and `context.prepare_write` (reuse `prepareId` + `page` across dimensions).
- Hydrate style and De-AI review criteria on demand via `skills.read` (`list`/`style_exemplars`, `stage:"review"`) and `rules.get` (`list_anti_ai_rules`), and verify character cognition and chapter beats via `canon.query` (`facts_known_by`/`episodes`).
- Ground critique in invariants/secrecy, spatiotemporal/compliance gates, pacing/fatigue, outline drift, setup-payoff/commercial conversion, editorial annotations, voice/style drift, scene info delta, revision deltas, edit impact, scene beats, storylines, character auras, author benchmarks, draft diffs, and story ledgers via `gate.check` (`action: "secrecy_locks" | "spatiotemporal" | "compliance_and_originality"`), `audit.read` (`action: "pacing_cadence" | "outline_drift" | "setup_payoff_sufficiency" | "commercial_conversion"`), `editorial.list_annotations`, `review.analyze` (`macro_fatigue_scan`/`audit_character_voices`/`compare_revisions`/`impact`/`follow_up_queue`/`scene_info_delta`), `planning.read` (`list_scene_beats`/`list_storylines`/`foreshadowing_list`/`foreshadowing_calendar`), `character.read`, `ops.read`, `draft.read(action: "diff")`, `outline.read`, and `chapter.read(action: "search")`.
- Score all six dimensions with line-level evidence and persist structured `gates` / `overallScore` / `dimensionScores` / `blockingIssues` directly via `draft.record_review` (promotes at most `pending -> ready`, never accepts or edits prose). For 3-chapter cold blind batch reviews, submit the scorecard via `review.analyze(action: "batch_unit_record_scorecard")`.
- Respect gate priority: literary quality scores never override a P0 consistency failure.
"#;

pub(crate) const PROJECT_AGENTS_MD_BLOCK: &str = r#"<!-- niko-buddy-writer:start -->
<!-- niko-buddy-writer:version=1.8.0 -->
# Niko Buddy Novel Workspace
Fiction workspace. Use `niko-buddy-writer`/`niko-buddy-architect`/`niko-buddy-reviewer` MCP (`?compact=1`): `workflow.prepare_chapter_bundle`, `review.audit_bundle`, `tools.describe`/`tools.invoke`.
- Draft-first: `chapter.write`/`draft.patch`/`snapshot.stage_candidate`; `niko-buddy-reviewer` for `draft.record_review` (no accept). AGY maps `.` <-> `_`.
- `Consistency(P0) > Anti-AI(P1) > Quality(P2)`; shard by `targetChapter` + `ops.lease`.
<!-- niko-buddy-writer:end -->"#;

pub(crate) const PROJECT_CLAUDE_MD_BLOCK: &str = r#"<!-- niko-buddy-writer:start -->
<!-- niko-buddy-writer:version=1.8.0 -->
@AGENTS.md
<!-- niko-buddy-writer:end -->"#;

pub(crate) const STATIC_PLUGIN_MARKDOWN_FILES: [(&str, &str); 12] = [
    ("rules/AGENTS.md", RULES_AGENTS_MD),
    ("skills/nb-book-architect/SKILL.md", SKILL_BOOK_ARCHITECT),
    ("skills/nb-chapter-draft/SKILL.md", SKILL_CHAPTER_DRAFT),
    (
        "skills/nb-consistency-audit/SKILL.md",
        SKILL_CONSISTENCY_AUDIT,
    ),
    ("skills/nb-de-ai-polish/SKILL.md", SKILL_DE_AI_POLISH),
    ("skills/nb-six-dim-review/SKILL.md", SKILL_SIX_DIM_REVIEW),
    ("skills/nb-story-ops/SKILL.md", SKILL_STORY_OPS),
    ("playbooks/novel-architect.md", AGENT_NOVEL_ARCHITECT),
    ("playbooks/novel-writer.md", AGENT_NOVEL_WRITER),
    ("playbooks/canon-auditor.md", AGENT_CANON_AUDITOR),
    ("playbooks/de-ai-stylist.md", AGENT_DE_AI_STYLIST),
    ("playbooks/literary-critic.md", AGENT_LITERARY_CRITIC),
];

pub(crate) const LEGACY_AGENT_PLAYBOOK_PATHS: [&str; 5] = [
    "agents/novel-architect.md",
    "agents/novel-writer.md",
    "agents/canon-auditor.md",
    "agents/de-ai-stylist.md",
    "agents/literary-critic.md",
];

pub(crate) const SKILL_COUNT: usize = 6;
pub(crate) const AGENT_COUNT: usize = 5;

/// 计算字节切片的 64 位小写十六进制 SHA-256 摘要（`#149` 模板内容哈希同步检测）。
pub(crate) fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut hex = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{b:02x}");
    }
    hex
}

/// 计算当前嵌入式模板包（不含 `plugin.json` 自身）全部渲染文件的确定性聚合 SHA-256 摘要。
pub(crate) fn compute_plugin_bundle_content_sha256() -> String {
    let mut hasher = Sha256::new();
    let dual_cfg =
        render_dual_profile_antigravity_mcp_config_json(DUAL_PROFILE_MCP_DEFAULT_ENDPOINT, None);
    hasher.update(DUAL_PROFILE_MCP_EXAMPLE_FILENAME.as_bytes());
    hasher.update(b"\0");
    hasher.update(dual_cfg.len().to_string().as_bytes());
    hasher.update(b"\0");
    hasher.update(dual_cfg.as_bytes());
    hasher.update(b"\n");
    for (rel, body) in STATIC_PLUGIN_MARKDOWN_FILES {
        hasher.update(rel.as_bytes());
        hasher.update(b"\0");
        hasher.update(body.len().to_string().as_bytes());
        hasher.update(b"\0");
        hasher.update(body.as_bytes());
        hasher.update(b"\n");
    }
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{b:02x}");
    }
    hex
}

pub(crate) fn render_plugin_manifest(disabled: Option<bool>) -> String {
    let mut obj = serde_json::Map::new();
    obj.insert("name".to_string(), json!(WRITER_PLUGIN_NAME));
    obj.insert("author".to_string(), json!(WRITER_PLUGIN_AUTHOR));
    obj.insert("version".to_string(), json!(WRITER_PLUGIN_VERSION));
    obj.insert("description".to_string(), json!(WRITER_PLUGIN_DESCRIPTION));
    obj.insert(
        "contentSha256".to_string(),
        json!(compute_plugin_bundle_content_sha256()),
    );
    if let Some(flag) = disabled {
        obj.insert("disabled".to_string(), json!(flag));
    }
    let mut out = match serde_json::to_string_pretty(&Value::Object(obj)) {
        Ok(s) => s,
        Err(_) => "{}".to_string(),
    };
    out.push('\n');
    out
}

fn append_profile_query(base_endpoint: &str, profile: &str) -> String {
    let trimmed = base_endpoint.trim();
    let effective = if trimmed.is_empty() {
        DUAL_PROFILE_MCP_DEFAULT_ENDPOINT
    } else {
        trimmed
    };
    let (without_frag, frag) = match effective.split_once('#') {
        Some((head, tail)) => (head, Some(tail)),
        None => (effective, None),
    };
    let (base, existing_query) = match without_frag.split_once('?') {
        Some((head, tail)) => (head, Some(tail)),
        None => (without_frag, None),
    };
    let mut kept_params: Vec<&str> = Vec::new();
    let mut has_exposure_param = false;
    if let Some(q) = existing_query {
        for part in q.split('&') {
            if part.is_empty() {
                continue;
            }
            let key = part.split_once('=').map(|(k, _)| k).unwrap_or(part);
            if key.eq_ignore_ascii_case("profile") {
                continue;
            }
            if key.eq_ignore_ascii_case("compact") || key.eq_ignore_ascii_case("exposure") {
                has_exposure_param = true;
            }
            kept_params.push(part);
        }
    }
    let mut out = String::from(base);
    out.push('?');
    for part in kept_params {
        out.push_str(part);
        out.push('&');
    }
    out.push_str("profile=");
    out.push_str(profile);
    if !has_exposure_param {
        out.push_str("&compact=1");
    }
    if let Some(f) = frag {
        out.push('#');
        out.push_str(f);
    }
    out
}

/// 构造标准双 Profile Antigravity IDE `mcp_config.json` 值对象：
/// - `niko-buddy-writer` 指向 `?profile=writer-sub`（写/改草稿）；
/// - `niko-buddy-reviewer` 指向 `?profile=reviewer`（审校隔离：`SessionScope::Read` 严格全只读，`SessionScope::Project` 额外开放 `draft.record_review` 写回审校结论）；
/// - 自动剥离 `base_endpoint` 中已有的重复 `profile` query 参数，未提供 token 时默认填充 `<YOUR_BEARER_TOKEN>` 占位符。
pub fn build_dual_profile_antigravity_mcp_config(
    base_endpoint: &str,
    bearer_token: Option<&str>,
) -> Value {
    let token = bearer_token
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .unwrap_or(DUAL_PROFILE_MCP_TOKEN_PLACEHOLDER);
    let auth_header = format!("Bearer {token}");
    let writer_url = append_profile_query(base_endpoint, "writer-sub");
    let reviewer_url = append_profile_query(base_endpoint, "reviewer");
    json!({
        "mcpServers": {
            DUAL_PROFILE_MCP_WRITER_SERVER_NAME: {
                "serverUrl": writer_url,
                "headers": {
                    "Authorization": auth_header,
                },
                "timeoutSeconds": DUAL_PROFILE_MCP_TIMEOUT_SECONDS,
            },
            DUAL_PROFILE_MCP_REVIEWER_SERVER_NAME: {
                "serverUrl": reviewer_url,
                "headers": {
                    "Authorization": auth_header,
                },
                "timeoutSeconds": DUAL_PROFILE_MCP_TIMEOUT_SECONDS,
            },
        }
    })
}

/// 构造标准三 Profile Antigravity IDE `mcp_config.json` 值对象（含 `niko-buddy-architect`）。
#[cfg(test)]
pub fn build_tri_profile_antigravity_mcp_config(
    base_endpoint: &str,
    bearer_token: Option<&str>,
) -> Value {
    let mut doc = build_dual_profile_antigravity_mcp_config(base_endpoint, bearer_token);
    let token = bearer_token
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .unwrap_or(DUAL_PROFILE_MCP_TOKEN_PLACEHOLDER);
    let auth_header = format!("Bearer {token}");
    let architect_url = append_profile_query(base_endpoint, "architect");
    if let Some(servers) = doc.get_mut("mcpServers").and_then(Value::as_object_mut) {
        servers.insert(
            ARCHITECT_PROFILE_MCP_SERVER_NAME.to_string(),
            json!({
                "serverUrl": architect_url,
                "headers": {
                    "Authorization": auth_header,
                },
                "timeoutSeconds": DUAL_PROFILE_MCP_TIMEOUT_SECONDS,
            }),
        );
    }
    doc
}

/// 渲染格式化后的双 Profile Antigravity IDE `mcp_config.json` 文本（以换行结尾）。
pub fn render_dual_profile_antigravity_mcp_config_json(
    base_endpoint: &str,
    bearer_token: Option<&str>,
) -> String {
    let doc = build_dual_profile_antigravity_mcp_config(base_endpoint, bearer_token);
    let mut out = match serde_json::to_string_pretty(&doc) {
        Ok(s) => s,
        Err(_) => "{}".to_string(),
    };
    out.push('\n');
    out
}

pub(crate) fn build_plugin_bundle(disabled: Option<bool>) -> Vec<(String, String)> {
    let mut files = Vec::with_capacity(2 + STATIC_PLUGIN_MARKDOWN_FILES.len());
    files.push(("plugin.json".to_string(), render_plugin_manifest(disabled)));
    files.push((
        DUAL_PROFILE_MCP_EXAMPLE_FILENAME.to_string(),
        render_dual_profile_antigravity_mcp_config_json(DUAL_PROFILE_MCP_DEFAULT_ENDPOINT, None),
    ));
    for (rel, body) in STATIC_PLUGIN_MARKDOWN_FILES {
        files.push((rel.to_string(), body.to_string()));
    }
    files
}

#[cfg(test)]
#[path = "writer_plugin_templates_w3c7_tests.rs"]
mod w3c7_tests;
