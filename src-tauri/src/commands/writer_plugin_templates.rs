// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! Pure-declarative `niko-buddy-writer` embedded markdown templates, markers, and config builders.

use serde_json::{json, Value};

pub const WRITER_PLUGIN_NAME: &str = "niko-buddy-writer";
pub const WRITER_PLUGIN_VERSION: &str = "1.6.0";
const WRITER_PLUGIN_AUTHOR: &str = "Niko Buddy";
const WRITER_PLUGIN_DESCRIPTION: &str = "Pure-declarative long-form novel writing workspace plugin for Antigravity + Niko Buddy MCP (Draft-first, zero-LLM mechanical gates, 6 skills, 5 editorial role playbooks).";

pub const DUAL_PROFILE_MCP_WRITER_SERVER_NAME: &str = "niko-buddy-writer";
pub const DUAL_PROFILE_MCP_REVIEWER_SERVER_NAME: &str = "niko-buddy-reviewer";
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

pub(crate) const RULES_AGENTS_MD: &str = r#"# Niko Buddy Writing Workspace Rules

Managed by **Niko Buddy** (novel, not code). Stay in planning, drafting, editing, review.

## Boundaries
- **AGY Names**: AGY uses `_` names (`chapter_write`, `draft_patch`, `draft_record_review`) 1:1 with `.` names.
- **Draft-first**: `chapter.write`/`draft.patch` (`writer-sub`, `expectedSha256`/`draft.read`, `HARD_FUSE_LIMIT=5`); `draft.record_review` (`reviewer` only, `pending->ready`, UI accept). Never edit formal chapters/memory or delete.
- **Gates**: `Consistency(P0) > Anti-AI(P1) > Quality(P2)` (Quality never overrides P0).
- **Loop**: `workflow.next`->`context.prepare_write`(`prepareId`+`page`)+`rules.get(compact:true)`+`skills.list`/`skills.get`+`canon.facts_known_by`/`canon.episodes`+`foreshadowing.list`/`character.read`/`outline.read`/`style.exemplars`/`chapter.search`/`audit.longform_health`->`chapter.write`/`draft.patch`->`draft.diff`+`gate.check_mechanical`->`draft.record_review`.
- **Steward**: `planning.list_scene_beats`, `world.inspect`, `character.list_auras`, `review.analyze_impact`, `creative.inspect_style_engine`, `ops.status_dashboard`, `ui.navigate`.
- **Planning**: `director.upsert_world`, `director.commit_phase`, `rules.upsert_book_rules`, `compass.update`, `foreshadowing.upsert`, `subplot.upsert`, `outline.write`, `character.upsert`.
- **Swarm Sharding**: Disjoint `targetChapter`; CAS `.novel/status.json`; RO fan-out `mcp(niko-buddy-reviewer/*)`.

## Skills (`skills/*/SKILL.md`)
`nb-book-architect`, `nb-chapter-draft`, `nb-consistency-audit`, `nb-de-ai-polish`, `nb-six-dim-review`, `nb-story-ops`

## Playbooks (`playbooks/*.md`)
`novel-architect`, `novel-writer`, `de-ai-stylist`, `canon-auditor`/`literary-critic` `[RO]` (`reviewer`+`SessionScope::Read`, `mcp_config.dual-profile.example.json`)
"#;

pub(crate) const SKILL_BOOK_ARCHITECT: &str = r#"---
name: nb-book-architect
description: Plan novel premises, volume arcs, outlines, and character ledgers using zero-LLM Niko Buddy MCP tools.
---

# Book Architect Workflow

Use this skill when designing or updating book setup, volume outlines, world layers, character souls, or ledgers in Niko Buddy.

## Recommended MCP Profile
- `architect` or `writer-sub` with `SessionScope::Project`.

## Steps
1. Call `workflow.next`, `director.check`, `project.state`, `ops.workbench_overview`, `rules.get(compact:true)`, and `skills.list(stage: "outline")` / `skills.get(stage: "outline")` to inspect current phase gates, book rules, and enabled planning skills.
2. Inspect planning, world, character soul, offline reference packs, and research state with `outline.read`, `character.read`, `foreshadowing.list`, `audit.longform_health`, `planning.list_scene_beats`, `planning.list_storylines`, `planning.list_chronicle`, `planning.inspect_state_ledger`, `world.inspect`, `world.list_assets`, `world.list_sources`, `world.read_source`, `world.list_genres`, `reference.inspect_pack`, `reference.search_pack` (zero-LLM offline FTS5 packs with K-11 isolation), `character.list_auras`, `character.get_aura`, `character.inspect_states`, `creative.list_book_analyses`, `creative.list_simulations`, `creative.inspect_hub`, `creative.inspect_style_engine`, `creative.inspect_market_radar`, `canon.query`, `canon.facts_known_by`, `canon.episodes`, `chapter.list`, `draft.list`, and `chapter.search`.
3. Before restructuring existing chapters or volume arcs, run `review.analyze_impact` and `review.follow_up_queue` to check downstream ripple effects and open continuity debt.
4. Assemble planning context via `context.prepare_write(includePlanningView:true)` when expanding an ongoing book; reuse `prepareId` + `page` for paged context without rebuilding.
5. Author world layers, book rules, outlines, scene beats, storylines, chronicle events, character cards/souls, compass goals, foreshadowing, and subplots directly using the host subscription model — do not invoke legacy internal LLM generators.
6. Persist planning/governance artifacts safely with `director.upsert_world`, `rules.upsert_book_rules`, `outline.write` (safe `.md` filename under `wiki/outlines/`), `character.upsert`, `compass.update`, `foreshadowing.upsert`, `subplot.upsert`, `planning.upsert_scene_beat`, `planning.upsert_storyline`, `planning.upsert_chronicle`, `planning.upsert_character_state`, `world.upsert_section` (merge-only), `world.set_genre`, `character.upsert_aura`, `character.set_aura_binding`, and commit verified setup gates via `director.commit_phase`. Use `ui.list_views` / `ui.navigate` to bring the author directly to the updated planning view.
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
1. Call `workflow.next(targetChapter: N)` to confirm the deterministic next action from `.novel/status.json`.
2. Call `context.prepare_write(targetChapter: N, includePlanningView: true, retrievalMode: "local_only")`. Reuse the returned `prepareId` with 1-based `page` (mutually exclusive with `offset`) to page context without rebuilding.
3. Load pre-draft studio ledgers, character souls, offline reference packs, and canon references via `rules.get(compact: true)`, `skills.list(stage: "writing")` / `skills.get(stage: "writing")`, `planning.list_scene_beats(chapterNumber: N)`, `planning.list_storylines`, `planning.list_chronicle`, `planning.inspect_state_ledger`, `character.list_auras` / `character.get_aura`, `world.inspect`, `reference.inspect_pack` / `reference.search_pack` (zero-LLM offline FTS5 reference packs, K-11 isolated), `creative.inspect_style_engine`, `style.exemplars`, `outline.read`, `character.read`, `foreshadowing.list`, `canon.query`, `canon.facts_known_by(pov, atChapter)`, `canon.episodes(chapterNumber)`, and `chapter.search`.
4. When revising an existing chapter or plot point, run `review.analyze_impact` BEFORE editing to identify affected downstream chapters, characters, and open threads.
5. Draft the full chapter prose directly in the host subscription model while honoring voice, pacing, character aura cues, foreshadowing threads, and character knowledge constraints.
6. Save the initial draft via `chapter.write(chapterName, content)`. This writes ONLY to `.qm-drafts/` (Draft-first).
7. Run `gate.check_mechanical(draftId, detailLevel: "compact")` to verify zero-LLM P0 Continuity preflight, BookRules, and P1 Anti-AI checks.
8. For targeted fixes, read the draft via `draft.read` to get `bodySha256` and 1-based line numbers, then apply surgical edits with `draft.patch(draftId, expectedSha256, edits)` (preserves `parentDraftId`, enforces `HARD_FUSE_LIMIT=5`). Re-run `gate.check_mechanical` and inspect `draft.diff` after patching.
9. After `gate.check_mechanical` passes, hand off the draft (`draftId` and `bodySha256` from `draft.read`) to `niko-buddy-reviewer` (`reviewer` profile) to persist verified P0/P1/P2 gate verdicts via `draft.record_review(draftId, expectedSha256, gates, ...)` (`writer-sub` isolates `draft.record_review`; promotes `.novel/status.json` `draft_status` at most `pending -> ready`, NEVER accepts).
10. After drafting or polishing, optionally check `review.follow_up_queue` / `ops.export_readiness` and guide the author via `ui.navigate` (e.g., review/main-control view) to inspect and accept the draft inside Niko Buddy (formal acceptance happens exclusively via human click inside Niko Buddy UI; no MCP acceptance tool exists).
11. **Parallel Swarm Sharding**: When multiple writers draft concurrently, assign strictly disjoint `targetChapter` numbers; on any `DRAFT_SHA256_MISMATCH` or target lock contention, re-read via `draft.read` and retry with the fresh `bodySha256`.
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
1. Call `workflow.next` and locate the target via `draft.list` + `draft.read` (note `bodySha256` and line numbers) or `chapter.list` + `chapter.read`.
2. Run `gate.check_mechanical(draftId|chapter, detailLevel: "full")` to collect deterministic P0 Continuity preflight and BookRules diagnostics (when auditing raw `text`, always pass `chapterNumber`).
3. Run `review.analyze_impact`, `review.follow_up_queue`, and `review.memory_lint` to surface downstream edit ripple, unresolved blocking issues, and missing chapter snapshots.
4. Audit POV cognition isolation via `canon.facts_known_by(pov, atChapter)`, check chapter provenance via `canon.episodes(chapterNumber)`, hydrate relevant review rules on demand via `skills.list` / `skills.get(stage: "review")`, and cross-check studio ledgers with `planning.list_scene_beats`, `planning.list_chronicle`, `planning.inspect_state_ledger`, `world.inspect`, `character.list_auras`, `character.inspect_states`, `character.read`, `foreshadowing.list`, `outline.read`, `canon.query`, `chapter.search`, and `context.inspect` / `context.prepare_write` (reusing `prepareId` + `page`).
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
1. Fetch active prose rules, De-AI rules/skills, character voice auras, and author benchmarks via `rules.get(sections: ["writingStyle", "antiAi"], compact: true)`, `review.list_anti_ai_rules`, `skills.list(kind: "de_ai")` / `skills.get(stage: "rewrite", includeDeAi: true)`, `creative.inspect_style_engine`, `character.get_aura`, and `style.exemplars(markTypes: ["style", "voice", "pacing"])`.
2. Read the target draft via `draft.read` (capture `bodySha256` and 1-based line numbers), run `review.analyze_impact` when modifying key beats, verify POV knowledge bounds via `canon.facts_known_by`, and inspect flagged tells via `gate.check_mechanical(draftId, detailLevel: "full")`.
3. When the author asks to add, tune, or toggle a project De-AI rule, use `review.update_anti_ai_rule` (`create`/`update`/`toggle` only; deletion stays UI-confirmed).
4. Apply targeted rewrites via `draft.patch(draftId, expectedSha256, edits)` (preserving `parentDraftId`, respecting `HARD_FUSE_LIMIT=5`) to restore natural sentence cadence, concrete sensory detail, and character-specific dialogue while keeping every canon fact and plot beat intact.
5. Verify surgical deltas via `draft.diff` and re-run `gate.check_mechanical(draftId, detailLevel: "compact")` to confirm both P0 Continuity and P1 Anti-AI pass — never trade P0 continuity for style.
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
1. Run `gate.check_mechanical(draftId|chapter, detailLevel: "compact")` first to establish the Track A hard gate (`Consistency(P0)` and `Anti-AI(P1)`).
2. Read the chapter or draft via `chapter.read` / `draft.read` (note `bodySha256`) and load dimension prompts via `context.prepare_write` (reuse `prepareId` + `page` across all six dimensions: `thrill`, `consistency`, `pacing`, `character`, `continuity`, `pull`) or `context.inspect`.
3. Hydrate style/De-AI rules on demand via `skills.list` / `skills.get(stage: "review")` and `review.list_anti_ai_rules`, then cross-reference impact, scene beats, storylines, character auras, style/market baselines, POV cognition, chapter provenance, revision deltas, and narrative ledgers via `review.analyze_impact`, `review.follow_up_queue`, `planning.list_scene_beats`, `planning.list_storylines`, `character.list_auras`, `creative.inspect_style_engine`, `creative.inspect_market_radar`, `canon.facts_known_by`, `canon.episodes`, `style.exemplars`, `draft.diff`, `foreshadowing.list`, `character.read`, `outline.read`, and `chapter.search`.
4. Score each dimension with grounded textual evidence and persist structured `gates`, `overallScore`, `dimensionScores`, `summary`, and `blockingIssues` directly via `draft.record_review` (promotes at most `pending -> ready`, never accepts or edits prose).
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
- `reviewer`, `architect`, or `writer-sub` (`SessionScope::Read` covers all read-only inspection; `ui.navigate` requires `architect`/`writer-sub`, `ops.export_book` requires `writer-sub` with `SessionScope::Project`).

## Steps
1. Call `app.status`, `workflow.next`, `ops.workbench_overview`, and `ops.status_dashboard` to confirm active MCP `scope`, frozen `profile`, project completion progress, and deterministic next recommended step.
2. Call `project.state`, `director.check`, `chapter.list`, `draft.list`, `review.follow_up_queue`, and `review.memory_lint` to inspect `.novel/status.json` progress, blocked director gates, pending/ready drafts awaiting author acceptance, and chapters missing memory snapshots.
3. Inspect export/ops readiness, offline reference packs, and narrative health via `ops.export_readiness`, `ops.diagnostics` (secret-redacted), `ops.list_backups`, `ui.list_views`, `audit.longform_health`, `reference.inspect_pack`, `reference.search_pack`, `skills.list` / `skills.get`, `foreshadowing.list(includeDebt: true)`, `character.read(includeState: true)`, `outline.read(includeSummaryOnly: true)`, `canon.facts_known_by`, `canon.episodes`, and `chapter.search` as needed.
4. **Interactive `ChapterSnapshot` JSON Preparation (Read-Only)**: When an author asks to ingest an already accepted formal chapter into formal memory without internal API LLM calls, read the chapter via `chapter.read` plus existing ledgers (`character.read`, `planning.inspect_state_ledger`, `foreshadowing.list`, `canon.query`, `canon.facts_known_by`, `canon.episodes`), then generate a clean structured `ChapterSnapshot` JSON candidate (summary, character state deltas, foreshadowing updates, new canon facts) for the human author to inspect and confirm inside Niko Buddy via `commitPreparedChapterIngest`.
5. **Safe Navigation & Sandboxed Export (`writer-sub` / `architect`)**: When the author wants to jump to a workspace view or export a ready manuscript, use `ui.navigate` (only whitelisted app views/project files) or `ops.export_book` (`writer-sub` only, writes inside `exports/` sandbox after checking `ops.export_readiness`).
6. Never write formal memory, accept drafts, restore backups, or execute destructive deletes from this workflow.
"#;

pub(crate) const AGENT_NOVEL_ARCHITECT: &str = r#"# Role Playbook: Novel Architect

Declarative editorial-room persona for book structure, worldbuilding, outlines, scene beats, storylines, chronicle, and character souls.

## Recommended Session Binding
- MCP Profile: `architect` (or `writer-sub`)
- MCP Scope: `project`

## Responsibilities
- Route and audit setup readiness with `workflow.next`, `director.check`, `project.state`, `ops.workbench_overview`, `ops.status_dashboard`, `rules.get(compact:true)`, and `skills.list`/`skills.get`.
- Inspect existing outlines, scene beats, storylines, chronicle, state ledger, world layers, knowledge assets/sources, offline reference packs, genres, character souls, creative research, and canon ledgers via `outline.read`, `character.read`, `foreshadowing.list`, `audit.longform_health`, `planning.list_scene_beats`, `planning.list_storylines`, `planning.list_chronicle`, `planning.inspect_state_ledger`, `world.inspect`, `world.list_assets`, `world.list_sources`, `world.read_source`, `world.list_genres`, `reference.inspect_pack`, `reference.search_pack`, `character.list_auras`, `character.get_aura`, `character.inspect_states`, `creative.list_book_analyses`, `creative.inspect_book_analysis`, `creative.list_simulations`, `creative.get_simulation_detail`, `creative.inspect_hub`, `creative.inspect_style_engine`, `creative.inspect_market_radar`, `canon.query`, `canon.facts_known_by`, `canon.episodes`, and `chapter.search`.
- Run `review.analyze_impact` and `review.follow_up_queue` before modifying established arcs or timelines.
- Prepare planning context with `context.prepare_write(includePlanningView:true)` (reusing `prepareId` + `page` when paging).
- Author and persist world layers, book rules, outlines, scene beats, storylines, chronicle, character cards/souls, compass, foreshadowing, and subplot plans via `director.upsert_world`, `rules.upsert_book_rules`, `outline.write`, `character.upsert`, `compass.update`, `foreshadowing.upsert`, `subplot.upsert`, `planning.upsert_scene_beat`, `planning.upsert_storyline`, `planning.upsert_chronicle`, `planning.upsert_character_state`, `world.upsert_section`, `world.set_genre`, `character.upsert_aura`, `character.set_aura_binding`, and `director.commit_phase`. Use `ui.list_views` / `ui.navigate` to open updated views for the author.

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
- Start with `workflow.next` and assemble context via `context.prepare_write(targetChapter, includePlanningView:true)` (reuse `prepareId` + `page` instead of rebuilding), `rules.get(compact:true)`, and `skills.list`/`skills.get`.
- Before drafting, inspect scene beats, storylines, chronicle, state ledger, character souls, world layers, offline reference packs, style engine, and canon edges via `planning.list_scene_beats`, `planning.list_storylines`, `planning.list_chronicle`, `planning.inspect_state_ledger`, `character.list_auras`, `character.get_aura`, `world.inspect`, `reference.inspect_pack`, `reference.search_pack`, `creative.inspect_style_engine`, `character.read`, `foreshadowing.list`, `outline.read`, `style.exemplars`, `chapter.search`, `canon.query`, `canon.facts_known_by`, and `canon.episodes`.
- Before revising an existing chapter or key arc beat, call `review.analyze_impact` to check downstream continuity impact.
- Draft full chapters in the host subscription model and save initial drafts strictly to `.qm-drafts/` via `chapter.write`.
- Self-check every draft via `gate.check_mechanical(draftId, detailLevel:"compact")`, apply surgical fixes via `draft.patch(draftId, expectedSha256, edits)` (`HARD_FUSE_LIMIT=5`, using `bodySha256` from `draft.read`), verify changes via `draft.diff`, and hand off the clean draft (`draftId` + `bodySha256`) to `niko-buddy-reviewer` (`reviewer` profile) to record verified outcomes via `draft.record_review` (promotes at most `pending -> ready`, never accepts).
- Post-draft, inspect `review.follow_up_queue` / `ops.export_readiness` as needed, use `ui.navigate` to bring the author to the right studio view, and use `ops.export_book` only when the author explicitly asks for a sandboxed manuscript export.

## Boundaries
- Draft-first: never write formal chapters or formal memory directly; the human author accepts drafts in Niko Buddy.
- Role separation: `writer-sub` isolates `draft.record_review`; never self-review—always hand off to `niko-buddy-reviewer` (`reviewer`).
"#;

pub(crate) const AGENT_CANON_AUDITOR: &str = r#"# Role Playbook: Canon Auditor [RO]

Strictly **read-only** editorial-room persona for P0 continuity, POV cognition isolation, canon ledger, and timeline verification.

## Security Enforcement Note
- `[RO]` prose/plan write prohibition is enforced externally by binding this session to dual-profile MCP server `niko-buddy-reviewer` (`?profile=reviewer`; 58 read-only tools + `draft.record_review` under `SessionScope::Project`, or strict 58 read-only tools under `SessionScope::Read`; see `mcp_config.dual-profile.example.json`). Never alter chapters, drafts, outlines, or canon files.

## Responsibilities
- Check routing via `workflow.next` / `ops.status_dashboard` and read drafts/chapters via `draft.list`, `draft.read` (recording `bodySha256`), `chapter.list`, `chapter.read`.
- Audit POV cognition isolation strictly with `canon.facts_known_by(pov, atChapter)` (ensuring characters never act on unknown facts) and verify chapter provenance with `canon.episodes(chapterNumber)` alongside `canon.query`.
- Surface edit ripples, blocking issues, and missing chapter snapshots via `review.analyze_impact`, `review.follow_up_queue`, and `review.memory_lint`.
- Hydrate relevant writing/review rules on demand via `skills.list` and `skills.get` without loading unused skill bodies.
- Cross-verify scene beats, chronicle, state ledger, world layers, character souls, foreshadowing threads, outlines, and past text via `planning.list_scene_beats`, `planning.list_chronicle`, `planning.inspect_state_ledger`, `world.inspect`, `character.list_auras`, `character.inspect_states`, `character.read`, `foreshadowing.list`, `outline.read`, `chapter.search`, `audit.longform_health`, `ui.list_views`, and `context.inspect`.
- Run `gate.check_mechanical(draftId|chapter, detailLevel:"full")` (include `chapterNumber` for raw `text`).
- Deliver precise P0 continuity findings with line citations and persist verified gate verdicts directly via `draft.record_review(draftId, expectedSha256, gates, reviewerRole: "canon_auditor", ...)` (promotes at most `pending -> ready`, never accepts or edits prose).
"#;

pub(crate) const AGENT_DE_AI_STYLIST: &str = r#"# Role Playbook: De-AI Stylist

Declarative editorial-room persona for prose naturalness, voice differentiation, and anti-AI surgical polishing.

## Recommended Session Binding
- MCP Profile: `writer-sub`
- MCP Scope: `project`

## Responsibilities
- Load active prose guidelines, De-AI rules/skills, character voice auras, and author benchmarks via `rules.get(sections:["writingStyle","antiAi"], compact:true)`, `review.list_anti_ai_rules`, `skills.list`/`skills.get`, `creative.inspect_style_engine`, `character.get_aura`, and `style.exemplars`.
- Inspect draft text via `draft.read` (`bodySha256` + line numbers), check downstream ripple via `review.analyze_impact`, verify POV knowledge boundaries via `canon.facts_known_by`, and check mechanical tells via `gate.check_mechanical(draftId, detailLevel:"full")`.
- Maintain project De-AI rules safely via `review.update_anti_ai_rule` (`create`/`update`/`toggle` only; never delete).
- Rewrite AI clichés and monotonous cadence using surgical `draft.patch(draftId, expectedSha256, edits)` (`HARD_FUSE_LIMIT=5`) while preserving 100% of canon facts, character knowledge, and plot beats.
- Inspect revision deltas via `draft.diff`, re-verify via `gate.check_mechanical(draftId, detailLevel:"compact")`, and hand off the verified draft (`draftId` + `bodySha256`) to `niko-buddy-reviewer` (`reviewer` profile) to update draft status via `draft.record_review` (`writer-sub` isolates `draft.record_review`; never accepts).

## Boundaries
- Never alter established canon facts for stylistic flair; `Consistency(P0)` always outranks `Anti-AI(P1)` and `Quality(P2)`.
"#;

pub(crate) const AGENT_LITERARY_CRITIC: &str = r#"# Role Playbook: Literary Critic [RO]

Strictly **read-only** editorial-room persona for six-dimension literary critique (`thrill`, `consistency`, `pacing`, `character`, `continuity`, `pull`).

## Security Enforcement Note
- `[RO]` prose/plan write prohibition is enforced externally by binding this session to dual-profile MCP server `niko-buddy-reviewer` (`?profile=reviewer`; 58 read-only tools + `draft.record_review` under `SessionScope::Project`, or strict 58 read-only tools under `SessionScope::Read`; see `mcp_config.dual-profile.example.json`). Never alter chapters, drafts, outlines, or canon files.

## Responsibilities
- Verify Track A hard gate status first via `gate.check_mechanical(draftId|chapter, detailLevel:"compact")`.
- Read chapter/draft text and dimension prompts via `chapter.read`, `draft.read` (`bodySha256`), `context.prepare_write` (reuse `prepareId` + `page` across dimensions), and `context.inspect`.
- Hydrate style and De-AI review criteria on demand via `skills.list`, `skills.get(stage:"review")`, and `review.list_anti_ai_rules`, and verify character cognition and chapter beats via `canon.facts_known_by` and `canon.episodes`.
- Ground critique in edit impact, scene beats, storylines, character auras, style/market baselines, author benchmarks, draft diffs, and story ledgers via `review.analyze_impact`, `review.follow_up_queue`, `planning.list_scene_beats`, `planning.list_storylines`, `character.list_auras`, `creative.inspect_style_engine`, `creative.inspect_market_radar`, `ops.status_dashboard`, `style.exemplars`, `draft.diff`, `foreshadowing.list`, `character.read`, `outline.read`, and `chapter.search`.
- Score all six dimensions with line-level evidence and persist structured `gates` / `overallScore` / `dimensionScores` / `blockingIssues` directly via `draft.record_review` (promotes at most `pending -> ready`, never accepts or edits prose).
- Respect gate priority: literary quality scores never override a P0 consistency failure.
"#;

pub(crate) const PROJECT_AGENTS_MD_BLOCK: &str = r#"<!-- niko-buddy-writer:start -->
<!-- niko-buddy-writer:version=1.6.0 -->
# Niko Buddy Novel Workspace
Fiction workspace (not code). Use `niko-buddy-writer` & MCP (`writer-sub`/`reviewer`/`architect`): start with `workflow.next` + zero-LLM steward tools.
- Draft-first: `chapter.write`/`draft.patch` (`writer-sub`); `niko-buddy-reviewer` for `draft.record_review` (no accept). AGY uses `_` names 1:1 with `.`.
- Priority: `Consistency(P0) > Anti-AI(P1) > Quality(P2)`; shard writers by disjoint `targetChapter`.
<!-- niko-buddy-writer:end -->"#;

pub(crate) const PROJECT_CLAUDE_MD_BLOCK: &str = r#"<!-- niko-buddy-writer:start -->
<!-- niko-buddy-writer:version=1.6.0 -->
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

pub(crate) fn render_plugin_manifest(disabled: Option<bool>) -> String {
    let mut obj = serde_json::Map::new();
    obj.insert("name".to_string(), json!(WRITER_PLUGIN_NAME));
    obj.insert("author".to_string(), json!(WRITER_PLUGIN_AUTHOR));
    obj.insert("version".to_string(), json!(WRITER_PLUGIN_VERSION));
    obj.insert("description".to_string(), json!(WRITER_PLUGIN_DESCRIPTION));
    if let Some(flag) = disabled {
        obj.insert("disabled".to_string(), json!(flag));
    }
    let mut out =
        serde_json::to_string_pretty(&Value::Object(obj)).unwrap_or_else(|_| "{}".to_string());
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
    if let Some(q) = existing_query {
        for part in q.split('&') {
            if part.is_empty() {
                continue;
            }
            let key = part.split_once('=').map(|(k, _)| k).unwrap_or(part);
            if key.eq_ignore_ascii_case("profile") {
                continue;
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
    if let Some(f) = frag {
        out.push('#');
        out.push_str(f);
    }
    out
}

/// 构造标准双 Profile Antigravity IDE `mcp_config.json` 值对象：
/// - `niko-buddy-writer` 指向 `?profile=writer-sub`（写/改草稿）；
/// - `niko-buddy-reviewer` 指向 `?profile=reviewer`（严格全只读隔离审校）；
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

/// 渲染格式化后的双 Profile Antigravity IDE `mcp_config.json` 文本（以换行结尾）。
pub fn render_dual_profile_antigravity_mcp_config_json(
    base_endpoint: &str,
    bearer_token: Option<&str>,
) -> String {
    let doc = build_dual_profile_antigravity_mcp_config(base_endpoint, bearer_token);
    let mut out = serde_json::to_string_pretty(&doc).unwrap_or_else(|_| "{}".to_string());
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
