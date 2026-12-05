// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

//! Pure-declarative `niko-buddy-writer` embedded markdown templates, markers, and config builders.

use serde_json::{json, Value};

pub const WRITER_PLUGIN_NAME: &str = "niko-buddy-writer";
pub const WRITER_PLUGIN_VERSION: &str = "1.4.1";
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

Novel workspace managed by **Niko Buddy** (not code). Stay in planning, drafting, editing, review.

## Boundaries
- **Draft-first**: `chapter.write`/`draft.patch` (`writer-sub`, `expectedSha256`/`draft.read`, `HARD_FUSE_LIMIT=5`); `draft.record_review` (`niko-buddy-reviewer` `reviewer` only, `pending->ready`, UI accept only). Never overwrite formal chapters/memory.
- **Gate Priority**: `Consistency(P0) > Anti-AI(P1) > Quality(P2)` (Quality never overrides P0).
- **Zero-LLM Loop**: `workflow.next` -> `context.prepare_write` (`prepareId`+`page`) + `rules.get(compact:true)` + `skills.list`/`skills.get` + `canon.facts_known_by`/`canon.episodes` + `foreshadowing.list`/`character.read`/`outline.read`/`style.exemplars`/`chapter.search`/`audit.longform_health` -> `chapter.write`/`draft.patch` -> `draft.diff` + `gate.check_mechanical` -> hand off `niko-buddy-reviewer` -> `draft.record_review`.
- **Planning Writes** (`architect`/`writer-sub`): `director.upsert_world`, `director.commit_phase`, `rules.upsert_book_rules`, `compass.update`, `foreshadowing.upsert`, `subplot.upsert`, `outline.write`, `character.upsert`.
- **WeKnora & Craft**: `craft|lore|tech` KBs (10% Iceberg); single POV, Beat flips, fair clues.

## Skills (`skills/*/SKILL.md`)
- `nb-book-architect` - Planning
- `nb-chapter-draft` - Drafting
- `nb-consistency-audit` - P0 audit
- `nb-de-ai-polish` - De-AI
- `nb-six-dim-review` - 6-dim review
- `nb-story-ops` - Ops & snapshot

## Playbooks (`playbooks/*.md`)
- `novel-architect` (`architect`/`writer-sub`), `novel-writer`/`de-ai-stylist` (`writer-sub`)
- `canon-auditor`/`literary-critic` `[RO]` (`reviewer`, `SessionScope::Read` RO / `SessionScope::Project`+`draft.record_review`; `mcp_config.dual-profile.example.json`)
"#;

pub(crate) const SKILL_BOOK_ARCHITECT: &str = r#"---
name: nb-book-architect
description: Plan novel premises, volume arcs, outlines, and character ledgers using zero-LLM Niko Buddy MCP tools.
---

# Book Architect Workflow

Use this skill when designing or updating book setup, volume outlines, or character ledgers in Niko Buddy.

## Recommended MCP Profile
- `architect` or `writer-sub` with `SessionScope::Project`.

## Steps
1. Call `workflow.next`, `director.check`, `project.state`, `rules.get(compact:true)`, and `skills.list(stage: "outline")` / `skills.get(stage: "outline")` to inspect current phase gates, book rules, and enabled planning skills.
2. Read existing planning state with `outline.read` (by volume/chapter window or safe `.md` filename), `character.read`, `foreshadowing.list`, `audit.longform_health`, `canon.query`, `canon.facts_known_by`, `canon.episodes`, `chapter.list`, `draft.list`, and `chapter.search`.
3. Assemble planning context via `context.prepare_write(includePlanningView:true)` when expanding an ongoing book; reuse `prepareId` + `page` for paged context without rebuilding.
4. Author world layers, book rules, outlines, character cards, compass goals, foreshadowing, and subplots directly using the host subscription model — do not invoke legacy internal LLM generators.
5. Persist planning/governance artifacts safely with `director.upsert_world`, `rules.upsert_book_rules`, `outline.write` (safe `.md` filename under `wiki/outlines/`), `character.upsert`, `compass.update`, `foreshadowing.upsert`, `subplot.upsert`, and commit verified setup gates via `director.commit_phase`.
6. Never write formal chapters or formal memory directly. Keep all narrative plans aligned with `Consistency(P0) > Anti-AI(P1) > Quality(P2)`.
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
3. Load style, skill, and canon references via `rules.get(compact: true)`, `skills.list(stage: "writing")` / `skills.get(stage: "writing")`, `style.exemplars`, `outline.read`, `character.read`, `foreshadowing.list`, `canon.query`, `canon.facts_known_by(pov, atChapter)`, `canon.episodes(chapterNumber)`, and `chapter.search`.
4. Draft the full chapter prose directly in the host subscription model while honoring voice, pacing, foreshadowing threads, and character knowledge constraints.
5. Save the initial draft via `chapter.write(chapterName, content)`. This writes ONLY to `.qm-drafts/` (Draft-first).
6. Run `gate.check_mechanical(draftId, detailLevel: "compact")` to verify zero-LLM P0 Continuity preflight, BookRules, and P1 Anti-AI checks.
7. For targeted fixes, read the draft via `draft.read` to get `bodySha256` and 1-based line numbers, then apply surgical edits with `draft.patch(draftId, expectedSha256, edits)` (preserves `parentDraftId`, enforces `HARD_FUSE_LIMIT=5`). Re-run `gate.check_mechanical` after patching.
8. After `gate.check_mechanical` passes, hand off the draft (`draftId` and `bodySha256` from `draft.read`) to `niko-buddy-reviewer` (`reviewer` profile) to persist verified P0/P1/P2 gate verdicts via `draft.record_review(draftId, expectedSha256, gates, ...)` (`writer-sub` isolates `draft.record_review`; promotes `.novel/status.json` `draft_status` at most `pending -> ready`, NEVER accepts).
9. Remind the author to review and accept the draft inside Niko Buddy (formal acceptance happens exclusively via human click inside Niko Buddy UI; no MCP acceptance tool exists).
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
3. Audit POV cognition isolation via `canon.facts_known_by(pov, atChapter)`, check chapter provenance via `canon.episodes(chapterNumber)`, hydrate relevant review rules on demand via `skills.list` / `skills.get(stage: "review")`, and cross-check ledgers with `character.read`, `foreshadowing.list`, `outline.read`, `canon.query`, `chapter.search`, and `context.inspect` / `context.prepare_write` (reusing `prepareId` + `page`).
4. Report findings ordered strictly by `Consistency(P0) > Anti-AI(P1) > Quality(P2)` with exact line/quote locations and violated canon facts, then persist verified gate verdicts directly via `draft.record_review(draftId, expectedSha256, gates, reviewerRole: "canon_auditor", ...)` (promotes at most `pending -> ready`, never accepts or edits prose).
5. Never edit chapters, drafts, or formal project files during an audit.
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
1. Fetch active prose rules, De-AI skills, and author benchmarks via `rules.get(sections: ["writingStyle", "antiAi"], compact: true)`, `skills.list(kind: "de_ai")` / `skills.get(stage: "rewrite", includeDeAi: true)`, and `style.exemplars(markTypes: ["style", "voice", "pacing"])`.
2. Read the target draft via `draft.read` (capture `bodySha256` and 1-based line numbers), verify POV knowledge bounds via `canon.facts_known_by`, and inspect flagged tells via `gate.check_mechanical(draftId, detailLevel: "full")`.
3. Apply targeted rewrites via `draft.patch(draftId, expectedSha256, edits)` (preserving `parentDraftId`, respecting `HARD_FUSE_LIMIT=5`) to restore natural sentence cadence, concrete sensory detail, and character-specific dialogue while keeping every canon fact and plot beat intact.
4. Verify surgical deltas via `draft.diff` and re-run `gate.check_mechanical(draftId, detailLevel: "compact")` to confirm both P0 Continuity and P1 Anti-AI pass — never trade P0 continuity for style.
5. Hand off the verified draft (`draftId` and updated `bodySha256` from `draft.read`) to `niko-buddy-reviewer` (`reviewer` profile) to record the updated review status via `draft.record_review(draftId, expectedSha256, gates, ...)` (`writer-sub` isolates `draft.record_review`; promotes at most `pending -> ready`, never accepts).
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
3. Hydrate style/De-AI skill rules on demand via `skills.list` / `skills.get(stage: "review")` and cross-reference author benchmarks, POV cognition, chapter provenance, revision deltas, and narrative ledgers via `canon.facts_known_by`, `canon.episodes`, `style.exemplars`, `draft.diff`, `foreshadowing.list`, `character.read`, `outline.read`, and `chapter.search`.
4. Score each dimension with grounded textual evidence and persist structured `gates`, `overallScore`, `dimensionScores`, `summary`, and `blockingIssues` directly via `draft.record_review` (promotes at most `pending -> ready`, never accepts or edits prose).
5. Keep Track A (P0/P1 hard gates) strictly separate from Track B (literary quality scores): a high literary score never overrides a P0 consistency failure. Never edit chapters or plans during review.
"#;

pub(crate) const SKILL_STORY_OPS: &str = r#"---
name: nb-story-ops
description: Route next workflow steps, inspect ledgers and draft queue, and prepare human-confirmed ChapterSnapshot JSON.
---

# Story Operations & Snapshot Prep Workflow (Read-Only)

Use this skill for fast read-only situational awareness, ledger diagnostics, and interactive post-acceptance `ChapterSnapshot` JSON preparation.

## Recommended MCP Profile
- `reviewer`, `architect`, or `writer-sub` (`SessionScope::Read` is sufficient).

## Steps
1. Call `app.status` and `workflow.next` to confirm active MCP `scope`, frozen `profile`, and deterministic next recommended step.
2. Call `project.state`, `director.check`, `chapter.list`, and `draft.list` to inspect `.novel/status.json` progress, blocked director gates, published chapters, and pending/ready drafts awaiting author acceptance.
3. Query narrative health and skill catalogs via `audit.longform_health`, `skills.list` / `skills.get`, `foreshadowing.list(includeDebt: true)`, `character.read(includeState: true)`, `outline.read(includeSummaryOnly: true)`, `canon.facts_known_by`, `canon.episodes`, and `chapter.search` as needed.
4. **Interactive `ChapterSnapshot` JSON Preparation (Read-Only)**: When an author asks to ingest an already accepted formal chapter into formal memory without internal API LLM calls, read the chapter via `chapter.read` plus existing ledgers (`character.read`, `foreshadowing.list`, `canon.query`, `canon.facts_known_by`, `canon.episodes`), then generate a clean structured `ChapterSnapshot` JSON candidate (summary, character state deltas, foreshadowing updates, new canon facts) for the human author to inspect and confirm inside Niko Buddy via `commitPreparedChapterIngest`.
5. Never write formal memory or accept drafts directly from this workflow.
"#;

pub(crate) const AGENT_NOVEL_ARCHITECT: &str = r#"# Role Playbook: Novel Architect

Declarative editorial-room persona for book structure, worldbuilding, outlines, and character ledgers.

## Recommended Session Binding
- MCP Profile: `architect` (or `writer-sub`)
- MCP Scope: `project`

## Responsibilities
- Route and audit setup readiness with `workflow.next`, `director.check`, `project.state`, `rules.get(compact:true)`, and `skills.list`/`skills.get`.
- Inspect existing outlines, characters, foreshadowing, book-wide health, canon ledgers, and prior chapters via `outline.read`, `character.read`, `foreshadowing.list`, `audit.longform_health`, `canon.query`, `canon.facts_known_by`, `canon.episodes`, and `chapter.search`.
- Prepare planning context with `context.prepare_write(includePlanningView:true)` (reusing `prepareId` + `page` when paging).
- Author world layers, book rules, outlines, character docs, compass, foreshadowing, and subplot plans directly with the host model and save via `director.upsert_world`, `rules.upsert_book_rules`, `outline.write`, `character.upsert`, `compass.update`, `foreshadowing.upsert`, `subplot.upsert`, and `director.commit_phase`.

## Boundaries
- Never bypass Draft-first or touch formal chapters/memory.
- Keep `Consistency(P0) > Anti-AI(P1) > Quality(P2)` binding across all volume and chapter plans.
"#;

pub(crate) const AGENT_NOVEL_WRITER: &str = r#"# Role Playbook: Novel Writer

Declarative editorial-room persona for scene-level long-form chapter drafting and surgical draft revision.

## Recommended Session Binding
- MCP Profile: `writer-sub` (`niko-buddy-writer`, `?profile=writer-sub`)
- MCP Scope: `project`

## Responsibilities
- Start with `workflow.next` and assemble context via `context.prepare_write(targetChapter, includePlanningView:true)` (reuse `prepareId` + `page` instead of rebuilding), `rules.get(compact:true)`, and `skills.list`/`skills.get`.
- Check character state, POV cognition, chapter provenance, foreshadowing threads, outlines, style exemplars, and canon edges via `character.read`, `foreshadowing.list`, `outline.read`, `style.exemplars`, `chapter.search`, `canon.query`, `canon.facts_known_by`, and `canon.episodes`.
- Draft full chapters in the host subscription model and save initial drafts strictly to `.qm-drafts/` via `chapter.write`.
- Self-check every draft via `gate.check_mechanical(draftId, detailLevel:"compact")`, apply surgical fixes via `draft.patch(draftId, expectedSha256, edits)` (`HARD_FUSE_LIMIT=5`, using `bodySha256` from `draft.read`), verify changes via `draft.diff`, and hand off the clean draft (`draftId` + `bodySha256`) to `niko-buddy-reviewer` (`reviewer` profile) to record verified outcomes via `draft.record_review` (promotes at most `pending -> ready`, never accepts).

## Boundaries
- Draft-first: never write formal chapters or formal memory directly; the human author accepts drafts in Niko Buddy.
- Role separation: `writer-sub` isolates `draft.record_review`; never self-review—always hand off to `niko-buddy-reviewer` (`reviewer`).
"#;

pub(crate) const AGENT_CANON_AUDITOR: &str = r#"# Role Playbook: Canon Auditor [RO]

Strictly **read-only** editorial-room persona for P0 continuity, POV cognition isolation, canon ledger, and timeline verification.

## Security Enforcement Note
- `[RO]` prose/plan write prohibition is enforced externally by binding this session to dual-profile MCP server `niko-buddy-reviewer` (`?profile=reviewer`; 27 read-only tools + `draft.record_review` under `SessionScope::Project`, or strict 27 read-only tools under `SessionScope::Read`; see `mcp_config.dual-profile.example.json`). Never alter chapters, drafts, outlines, or canon files.

## Responsibilities
- Check routing via `workflow.next` and read drafts/chapters via `draft.list`, `draft.read` (recording `bodySha256`), `chapter.list`, `chapter.read`.
- Audit POV cognition isolation strictly with `canon.facts_known_by(pov, atChapter)` (ensuring characters never act on unknown facts) and verify chapter provenance with `canon.episodes(chapterNumber)` alongside `canon.query`.
- Hydrate relevant writing/review rules on demand via `skills.list` and `skills.get` without loading unused skill bodies.
- Cross-verify character states, foreshadowing threads, outlines, and past text via `character.read`, `foreshadowing.list`, `outline.read`, `chapter.search`, `audit.longform_health`, and `context.inspect`.
- Run `gate.check_mechanical(draftId|chapter, detailLevel:"full")` (include `chapterNumber` for raw `text`).
- Deliver precise P0 continuity findings with line citations and persist verified gate verdicts directly via `draft.record_review(draftId, expectedSha256, gates, reviewerRole: "canon_auditor", ...)` (promotes at most `pending -> ready`, never accepts or edits prose).
"#;

pub(crate) const AGENT_DE_AI_STYLIST: &str = r#"# Role Playbook: De-AI Stylist

Declarative editorial-room persona for prose naturalness, voice differentiation, and anti-AI surgical polishing.

## Recommended Session Binding
- MCP Profile: `writer-sub`
- MCP Scope: `project`

## Responsibilities
- Load active prose guidelines, De-AI skills, and author benchmarks via `rules.get(sections:["writingStyle","antiAi"], compact:true)`, `skills.list`/`skills.get`, and `style.exemplars`.
- Inspect draft text via `draft.read` (`bodySha256` + line numbers), check POV knowledge boundaries via `canon.facts_known_by`, and check mechanical tells via `gate.check_mechanical(draftId, detailLevel:"full")`.
- Rewrite AI clichés and monotonous cadence using surgical `draft.patch(draftId, expectedSha256, edits)` (`HARD_FUSE_LIMIT=5`) while preserving 100% of canon facts, character knowledge, and plot beats.
- Inspect revision deltas via `draft.diff`, re-verify via `gate.check_mechanical(draftId, detailLevel:"compact")`, and hand off the verified draft (`draftId` + `bodySha256`) to `niko-buddy-reviewer` (`reviewer` profile) to update draft status via `draft.record_review` (`writer-sub` isolates `draft.record_review`; never accepts).

## Boundaries
- Never alter established canon facts for stylistic flair; `Consistency(P0)` always outranks `Anti-AI(P1)` and `Quality(P2)`.
"#;

pub(crate) const AGENT_LITERARY_CRITIC: &str = r#"# Role Playbook: Literary Critic [RO]

Strictly **read-only** editorial-room persona for six-dimension literary critique (`thrill`, `consistency`, `pacing`, `character`, `continuity`, `pull`).

## Security Enforcement Note
- `[RO]` prose/plan write prohibition is enforced externally by binding this session to dual-profile MCP server `niko-buddy-reviewer` (`?profile=reviewer`; 27 read-only tools + `draft.record_review` under `SessionScope::Project`, or strict 27 read-only tools under `SessionScope::Read`; see `mcp_config.dual-profile.example.json`). Never alter chapters, drafts, outlines, or canon files.

## Responsibilities
- Verify Track A hard gate status first via `gate.check_mechanical(draftId|chapter, detailLevel:"compact")`.
- Read chapter/draft text and dimension prompts via `chapter.read`, `draft.read` (`bodySha256`), `context.prepare_write` (reuse `prepareId` + `page` across dimensions), and `context.inspect`.
- Hydrate style and De-AI review criteria on demand via `skills.list` and `skills.get(stage:"review")`, and verify character cognition and chapter beats via `canon.facts_known_by` and `canon.episodes`.
- Ground critique in author benchmarks, draft diffs, and story ledgers via `style.exemplars`, `draft.diff`, `foreshadowing.list`, `character.read`, `outline.read`, and `chapter.search`.
- Score all six dimensions with line-level evidence and persist structured `gates` / `overallScore` / `dimensionScores` / `blockingIssues` directly via `draft.record_review` (promotes at most `pending -> ready`, never accepts or edits prose).
- Respect gate priority: literary quality scores never override a P0 consistency failure.
"#;

pub(crate) const PROJECT_AGENTS_MD_BLOCK: &str = r#"<!-- niko-buddy-writer:start -->
<!-- niko-buddy-writer:version=1.4.1 -->
# Niko Buddy Novel Workspace
This directory is a long-form fiction project managed by Niko Buddy (not a code repository).
- Use `niko-buddy-writer` (`.agents/plugins.json`) and Niko Buddy MCP (`writer-sub` / `reviewer` / `architect`), starting with `workflow.next`.
- Draft-first: `chapter.write`/`draft.patch` (`writer-sub`); hand off to `niko-buddy-reviewer` (`reviewer`) for `draft.record_review` (no accept).
- Gate priority: `Consistency(P0) > Anti-AI(P1) > Quality(P2)`.
<!-- niko-buddy-writer:end -->"#;

pub(crate) const PROJECT_CLAUDE_MD_BLOCK: &str = r#"<!-- niko-buddy-writer:start -->
<!-- niko-buddy-writer:version=1.4.1 -->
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
