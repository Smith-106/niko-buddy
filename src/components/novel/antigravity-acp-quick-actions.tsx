// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

/**
 * Writer-first quick action bar for the official Antigravity ACP panel.
 *
 * Google Antigravity ToS compliance boundary:
 * - Clicking a quick-action button ONLY pre-fills the composer textarea for
 *   explicit human review and manual submission.
 * - Never auto-sends prompts or triggers silent background execution loops.
 */

import { useState } from "react"
import { useTranslation } from "react-i18next"
import { BookCheck, BookOpen, Compass, Database, FileEdit, GitBranch, SearchCheck, Sparkles } from "lucide-react"
import i18nInstance from "@/i18n"
import { Button } from "@/components/ui/button"
import type { McpToolProfile } from "@/lib/antigravity-acp-client"
import type { FileNode } from "@/types/wiki"

export type WriterQuickActionId =
  | "draft_next"
  | "review_current"
  | "polish_draft"
  | "canon_audit"
  | "book_setup"
  | "workflow_next"
  | "arc_plan"
  | "extract_snapshot"

export type QuickActionRecommendationReason =
  | "reviewerProfile"
  | "architectProfile"
  | "pendingDrafts"
  | "noChapters"
  | "readyNext"

export interface QuickActionRecommendation {
  actionId: WriterQuickActionId
  reason: QuickActionRecommendationReason
}

export interface ResolveRecommendedQuickActionInput {
  chapterCount: number
  pendingDraftCount?: number | null
  activeProfile?: McpToolProfile | null
}

/**
 * Deterministically resolve the single recommended quick action based on active
 * MCP tool profile, pending draft count, and formal chapter count.
 */
export function resolveRecommendedQuickAction({
  chapterCount,
  pendingDraftCount,
  activeProfile,
}: ResolveRecommendedQuickActionInput): QuickActionRecommendation {
  if (activeProfile === "reviewer") {
    return { actionId: "review_current", reason: "reviewerProfile" }
  }
  if (activeProfile === "architect") {
    return { actionId: "book_setup", reason: "architectProfile" }
  }
  if ((pendingDraftCount ?? 0) > 0) {
    return { actionId: "review_current", reason: "pendingDrafts" }
  }
  if (chapterCount === 0) {
    return { actionId: "book_setup", reason: "noChapters" }
  }
  return { actionId: "draft_next", reason: "readyNext" }
}

export interface InferredChapterContext {
  currentChapter: number | null
  nextChapter: number
  currentChapterPath: string | null
  latestChapter: number | null
  chapterCount: number
}

const CHAPTER_DIR_RE = /(?:^|\/)(?:wiki\/)?chapters\/([^/]+)\.md$/i
const CHAPTER_NUM_PATTERNS: RegExp[] = [
  /^(?:chapter|ch|c)[_\-\s]*0*(\d+)(?:$|[_\-\s.])/i,
  /第\s*0*(\d+)\s*章/,
  /^0*(\d+)(?:$|[_\-\s.])/,
]

function normalizeSlashes(rawPath: string): string {
  return rawPath.replace(/\\/g, "/")
}

function extractChapterNumberFromPath(rawPath: string): number | null {
  const normalized = normalizeSlashes(rawPath)
  const match = normalized.match(CHAPTER_DIR_RE)
  if (!match) return null
  const stem = match[1]?.trim() ?? ""
  if (!stem) return null
  for (const re of CHAPTER_NUM_PATTERNS) {
    const m = stem.match(re)
    if (m?.[1]) {
      const parsed = Number.parseInt(m[1], 10)
      if (Number.isSafeInteger(parsed) && parsed >= 1) {
        return parsed
      }
    }
  }
  return null
}

/**
 * Deterministically infer the current chapter and next chapter number from the
 * project's file tree (`wiki/chapters` or `chapters`) and active selected file.
 */
export function inferChapterContext(
  fileTree: FileNode[],
  selectedFile: string | null,
): InferredChapterContext {
  const chapterEntries: Array<{ num: number; path: string; normalized: string }> = []

  const walk = (nodes: FileNode[]): void => {
    for (const node of nodes) {
      if (node.is_dir) {
        if (node.children && node.children.length > 0) {
          walk(node.children)
        }
        continue
      }
      const num = extractChapterNumberFromPath(node.path)
      if (num !== null) {
        chapterEntries.push({
          num,
          path: node.path,
          normalized: normalizeSlashes(node.path),
        })
      }
    }
  }
  walk(fileTree)

  chapterEntries.sort((a, b) =>
    a.num !== b.num ? a.num - b.num : a.normalized.localeCompare(b.normalized),
  )

  const uniqueNums = new Set(chapterEntries.map((e) => e.num))
  const latestEntry =
    chapterEntries.length > 0 ? chapterEntries[chapterEntries.length - 1]! : null

  const selectedNum = selectedFile ? extractChapterNumberFromPath(selectedFile) : null
  if (selectedNum !== null) {
    uniqueNums.add(selectedNum)
  }

  let latestChapter = latestEntry?.num ?? null
  if (selectedNum !== null && (latestChapter === null || selectedNum > latestChapter)) {
    latestChapter = selectedNum
  }

  const currentChapter = selectedNum ?? latestEntry?.num ?? null
  const currentChapterPath =
    selectedNum !== null ? selectedFile : latestEntry?.path ?? null
  const nextChapter = latestChapter !== null ? latestChapter + 1 : 1

  return {
    currentChapter,
    nextChapter,
    currentChapterPath,
    latestChapter,
    chapterCount: uniqueNums.size,
  }
}

function tLang(
  lang: string,
  key: string,
  enFallback: string,
  params?: Record<string, unknown>,
): string {
  const isZh = lang.toLowerCase().startsWith("zh")
  if (isZh) {
    return i18nInstance.t(key, { ...(params ?? {}), lng: "zh" })
  }
  return i18nInstance.t(key, {
    ...(params ?? {}),
    lng: "en",
    fallbackLng: false,
    defaultValue: enFallback,
  })
}

function buildArcPlanPrompt(nextChapter: number, lang: string): string {
  return [
    tLang(
      lang,
      "components.novelA.antigravityAcpQuickActions.arcPlanHead",
      "Please plan the upcoming arc outline, storyline beats, and foreshadowing payoffs starting at Chapter {{nextChapter}}:",
      { nextChapter },
    ),
    tLang(
      lang,
      "components.novelA.antigravityAcpQuickActions.arcPlanStep1",
      '1. First call outline.read, planning.read({ action: "list_storylines" }), planning.read({ action: "list_scene_beats" }), planning.read({ action: "foreshadowing_list" }), and rules.get({ sections: ["bookRules"], compact: true }) (optionally reference.query({ action: "search_pack" }) for narrative craft references) to inspect active arcs and due foreshadowing.',
    ),
    tLang(
      lang,
      "components.novelA.antigravityAcpQuickActions.arcPlanStep2",
      "2. Propose a 5-10 chapter beat plan covering escalation milestones, character arc progression, and foreshadowing plant/payoff schedule.",
    ),
    tLang(
      lang,
      "components.novelA.antigravityAcpQuickActions.arcPlanStep3",
      '3. Save planning artifacts ONLY via outline.write / planning.upsert({ action: "storyline" }) / planning.upsert({ action: "scene_beat" }) without modifying formal chapters.',
    ),
  ].join("\n")
}

function buildExtractSnapshotPrompt(targetCh: number, lang: string): string {
  return [
    tLang(
      lang,
      "components.novelA.antigravityAcpQuickActions.extractSnapHead",
      "Please extract a structured ChapterSnapshot JSON for Chapter {{targetCh}} (read-only for pure-subscription Memory Center ingestion — zero write calls):",
      { targetCh },
    ),
    tLang(
      lang,
      "components.novelA.antigravityAcpQuickActions.extractSnapStep1",
      "1. Read Chapter {{targetCh}} via chapter.read or draft.read (or the attached context) and align canonical character names via project.state / character.read.",
      { targetCh },
    ),
    tLang(
      lang,
      "components.novelA.antigravityAcpQuickActions.extractSnapStep2",
      "2. Output a single ```json fenced block with keys: chapterNumber ({{targetCh}}), summary, characters (name/status/location/changes), events, foreshadowings (planted/resolved), and worldFacts.",
      { targetCh },
    ),
    tLang(
      lang,
      "components.novelA.antigravityAcpQuickActions.extractSnapStep3",
      '3. Optionally call snapshot.stage_candidate({ chapterNumber: {{targetCh}}, snapshot: <json> }) (staging-only, never mutates formal memory), or output the JSON block directly; the user will click "Preview & Ingest" / "Load Snapshot Preview" to inspect and commit into Memory Center.',
      { targetCh },
    ),
  ].join("\n")
}

function buildDraftNextPrompt(ctx: InferredChapterContext, lang: string): string {
  const prevHint =
    ctx.latestChapter !== null
      ? tLang(lang, "components.novelA.antigravityAcpQuickActions.draftNextPrevHintWithLatest", "and call chapter.read on Chapter {{latestChapter}} for continuity if needed", { latestChapter: ctx.latestChapter })
      : tLang(lang, "components.novelA.antigravityAcpQuickActions.draftNextPrevHintDefault", "and call chapter.read on any prior chapter for continuity if needed")
  return [
    tLang(lang, "components.novelA.antigravityAcpQuickActions.draftNextHead", "Please draft Chapter {{nextChapter}} into the Draft area:", { nextChapter: ctx.nextChapter }),
    tLang(lang, "components.novelA.antigravityAcpQuickActions.draftNextStep1", '1. Prefer single-roundtrip workflow.prepare_chapter_bundle({ targetChapter: {{nextChapter}}, limit: 50000 }) (or check workflow.next + call context.prepare_write({ targetChapter: {{nextChapter}}, retrievalMode: "local_only" }), rules.get({ sections: ["bookRules"], compact: true }), and skills.read({ action: "list" }) / skills.read({ action: "get" }); in ?compact=1 mode discover/call long-tail tools via tools.describe + tools.invoke; keep prepareId for downstream review reuse), {{prevHint}}.', { nextChapter: ctx.nextChapter, prevHint }),
    tLang(lang, "components.novelA.antigravityAcpQuickActions.draftNextStep2", "2. Strictly obey the Draft-first safety boundary: write Chapter {{nextChapter}} ONLY via chapter.write to the pending draft area (never overwrite formal chapters or formal memory directly).", { nextChapter: ctx.nextChapter }),
    tLang(lang, "components.novelA.antigravityAcpQuickActions.draftNextStep3", '3. Immediately run gate.check({ action: "mechanical", draftId: "<draftId returned by chapter.write>", detailLevel: "compact" }) and review.audit_bundle({ action: "l9_diagnose", draftId: "<draftId returned by chapter.write>" }) on the new draft and summarize findings prioritized as Consistency(P0) > Anti-AI(P1) > Quality(P2).'),
  ].join("\n")
}

function buildReviewCurrentPrompt(ctx: InferredChapterContext, lang: string): string {
  const targetLabel =
    ctx.currentChapter !== null
      ? tLang(lang, "components.novelA.antigravityAcpQuickActions.reviewTargetChapter", "Chapter {{chapter}}", { chapter: ctx.currentChapter })
      : tLang(lang, "components.novelA.antigravityAcpQuickActions.reviewTargetLatest", "the latest chapter or draft")
  const formalChapterArg =
    ctx.currentChapter !== null
      ? `"${ctx.currentChapter}"`
      : tLang(lang, "components.novelA.antigravityAcpQuickActions.reviewChapterArgPlaceholder", '"<chapterNumber>"')
  return [
    tLang(lang, "components.novelA.antigravityAcpQuickActions.reviewHead", "Please review {{targetLabel}} thoroughly:", { targetLabel }),
    tLang(lang, "components.novelA.antigravityAcpQuickActions.reviewStep1", '1. Call draft.read({ action: "list" }) to locate pending drafts, then prefer single-roundtrip review.audit_bundle({ draftId: "<draftId>" }) (aggregates draft text + SHA-256 + mechanical gate + compact rules + L9 diagnose via review.audit_bundle({ action: "l9_diagnose" }); reuse upstream prepareId or fallback to draft.read / chapter.read, rules.get({ sections: ["bookRules"], compact: true }), skills.read({ action: "list" }) / skills.read({ action: "get" }), planning.read({ action: "foreshadowing_list" }), character.read, outline.read, skills.read({ action: "style_exemplars" }), chapter.read({ action: "search" }), canon.query, and tools.describe/tools.invoke for long-tail read tools).'),
    tLang(lang, "components.novelA.antigravityAcpQuickActions.reviewStep2", '2. Run mechanical gates by target type: for a pending draft call gate.check({ action: "mechanical", draftId: "<draftId from draft.read(list)>", detailLevel: "compact" }); for a formal chapter call gate.check({ action: "mechanical", chapter: {{formalChapterArg}}, detailLevel: "compact" }) (chapter must be a quoted string). Strictly prioritize findings as Consistency(P0) > Anti-AI(P1) > Quality(P2) (Quality scores must never override Consistency failures).', { formalChapterArg }),
    tLang(lang, "components.novelA.antigravityAcpQuickActions.reviewStep3", "3. Output a prioritized, structured review verdict and actionable revision checklist: in the reviewer (Project scope) profile, call draft.record_review directly to persist the verdict; in strict Read scope, output only the structured verdict for the author or a reviewer (Project scope) session to record; never directly modify or adopt formal chapters."),
  ].join("\n")
}

/**
 * Generate a grounded bilingual writing instruction referencing Niko Buddy's
 * local MCP tools and Draft-first / gate-priority safety contracts.
 */
export function buildWriterQuickActionPrompt(
  actionId: WriterQuickActionId,
  ctx: InferredChapterContext,
  lang: string,
): string {
  if (actionId === "workflow_next") {
    return [
      tLang(lang, "components.novelA.antigravityAcpQuickActions.workflowNextHead", "Please run a read-only Next-Step Workflow Guide (zero write calls):"),
      tLang(lang, "components.novelA.antigravityAcpQuickActions.workflowNextStep1", '1. Call ONLY read-only tools: workflow.next, project.state, draft.read({ action: "list" }), and planning.read({ action: "foreshadowing_list" }) (optionally skills.read({ action: "list" }) / skills.read({ action: "get" }) to inspect writing and review rubrics) to inspect current stage, pending draft queue, and due foreshadowing debts.'),
      tLang(lang, "components.novelA.antigravityAcpQuickActions.workflowNextStep2", "2. Recommend the single highest-priority next action and matching MCP profile respecting Consistency(P0) > Anti-AI(P1) > Quality(P2)."),
      tLang(lang, "components.novelA.antigravityAcpQuickActions.workflowNextStep3", "3. Output guidance and checklist only — do NOT call any write tools."),
    ].join("\n")
  }
  if (actionId === "draft_next") return buildDraftNextPrompt(ctx, lang)
  if (actionId === "book_setup") {
    return [
      tLang(lang, "components.novelA.antigravityAcpQuickActions.bookSetupHead", "Please help set up the book dossier and draft the outline:"),
      tLang(lang, "components.novelA.antigravityAcpQuickActions.bookSetupStep1", '1. First call workflow.next, workflow.next({ action: "director_check" }), outline.read, and rules.get({ sections: ["bookRules"], compact: true }) (optionally project.state / character.read) to inspect setup readiness, phase gates, existing outline, and writing rules.'),
      tLang(lang, "components.novelA.antigravityAcpQuickActions.bookSetupStep2", "2. Review existing canon notes and missing gaps to propose the core premise, protagonist arc, world rules, and opening chapter beats."),
      tLang(lang, "components.novelA.antigravityAcpQuickActions.bookSetupStep3", "3. Strictly obey the Draft-first safety boundary: save the drafted outline via outline.write (and character.upsert if needed) and list canon decisions needing author confirmation before drafting Chapter {{nextChapter}}.", { nextChapter: ctx.nextChapter }),
    ].join("\n")
  }
  if (actionId === "review_current") return buildReviewCurrentPrompt(ctx, lang)
  if (actionId === "polish_draft") {
    return [
      tLang(lang, "components.novelA.antigravityAcpQuickActions.polishHead", "Please polish the latest pending draft:"),
      tLang(lang, "components.novelA.antigravityAcpQuickActions.polishStep1", '1. Call draft.read({ action: "list" }) and prefer review.audit_bundle({ draftId: "<pending draftId>" }) (or draft.read + rules.get({ sections: ["bookRules"], compact: true }) + gate.check({ action: "mechanical", draftId: "<pending draftId>", detailLevel: "compact" }) + review.audit_bundle({ action: "l9_diagnose", draftId: "<pending draftId>" })) to locate mechanical, Anti-AI, and Track L9 structural issues.'),
      tLang(lang, "components.novelA.antigravityAcpQuickActions.polishStep2", "2. Revise the draft while preserving all canon facts: prefer surgical edits via draft.patch (always pass expectedSha256 and respect HARD_FUSE_LIMIT = 5 per pass), falling back to chapter.write only for full chapter rewrites."),
      tLang(lang, "components.novelA.antigravityAcpQuickActions.polishStep3", '3. Never overwrite formal chapters directly; re-run gate.check({ action: "mechanical", draftId: "<updated draftId>", detailLevel: "compact" }) to verify PASS (and call draft.rollback_if_regressed if any P0/P1 or L9 dimension regressed), then hand off to independent niko-buddy-reviewer (reviewer profile) for review and draft.record_review persistence.'),
    ].join("\n")
  }
  if (actionId === "arc_plan") return buildArcPlanPrompt(ctx.nextChapter, lang)
  if (actionId === "extract_snapshot") return buildExtractSnapshotPrompt(ctx.currentChapter ?? ctx.nextChapter, lang)
  // canon_audit — strictly read-only, works in `read` scope
  return [
    tLang(lang, "components.novelA.antigravityAcpQuickActions.canonAuditHead", "Please run a read-only Canon & Foreshadowing Audit (zero write calls — works in read scope):"),
    tLang(lang, "components.novelA.antigravityAcpQuickActions.canonAuditStep1", '1. Use only read-only tools: project.state, canon.query, rules.get({ sections: ["bookRules"], compact: true }), planning.read({ action: "foreshadowing_list" }), character.read, outline.read, and chapter.read({ action: "search" }) to inspect character states, world rules, outline continuity, and unresolved foreshadowing threads.'),
    tLang(lang, "components.novelA.antigravityAcpQuickActions.canonAuditStep2", "2. Flag any canon contradictions, timeline/power-scale mismatches, and foreshadowing threads due for payoff."),
    tLang(lang, "components.novelA.antigravityAcpQuickActions.canonAuditStep3", "3. Output the audit report and recommendations only — do NOT call any write tools."),
  ].join("\n")
}

export interface AntigravityAcpQuickActionsProps {
  chapterContext: InferredChapterContext
  disabled: boolean
  onSelectPrompt: (prompt: string) => void
  pendingDraftCount?: number | null
  activeProfile?: McpToolProfile | null
  chapterOverrideRaw?: string
  onChapterOverrideChange?: (raw: string) => void
}

interface QuickActionItem {
  id: WriterQuickActionId
  label: string
  roleBadge: string
  icon: typeof FileEdit
}

function buildQuickActionItems(
  t: (key: string, opts?: Record<string, unknown>) => string,
  nextChapter: number,
): QuickActionItem[] {
  return [
    {
      id: "draft_next",
      label: t("antigravityAcp.quickActions.draftNext", { chapter: nextChapter }),
      roleBadge: t("antigravityAcp.quickActions.roles.writer"),
      icon: FileEdit,
    },
    {
      id: "review_current",
      label: t("antigravityAcp.quickActions.reviewCurrent"),
      roleBadge: t("antigravityAcp.quickActions.roles.editor"),
      icon: SearchCheck,
    },
    {
      id: "polish_draft",
      label: t("antigravityAcp.quickActions.polishDraft"),
      roleBadge: t("antigravityAcp.quickActions.roles.polish"),
      icon: Sparkles,
    },
    {
      id: "canon_audit",
      label: t("antigravityAcp.quickActions.canonAudit"),
      roleBadge: t("antigravityAcp.quickActions.roles.canon"),
      icon: BookCheck,
    },
    {
      id: "book_setup",
      label: t("antigravityAcp.quickActions.bookSetup"),
      roleBadge: t("antigravityAcp.quickActions.roles.architect"),
      icon: BookOpen,
    },
    {
      id: "workflow_next",
      label: t("antigravityAcp.quickActions.workflowNext"),
      roleBadge: t("antigravityAcp.quickActions.roles.guide"),
      icon: Compass,
    },
    {
      id: "arc_plan",
      label: t("antigravityAcp.quickActions.arcPlan"),
      roleBadge: t("antigravityAcp.quickActions.roles.architect"),
      icon: GitBranch,
    },
    {
      id: "extract_snapshot",
      label: t("antigravityAcp.quickActions.extractSnapshot"),
      roleBadge: t("antigravityAcp.quickActions.roles.canon"),
      icon: Database,
    },
  ]
}

export function AntigravityAcpQuickActions({
  chapterContext,
  disabled,
  onSelectPrompt,
  pendingDraftCount = null,
  activeProfile = null,
  chapterOverrideRaw: controlledChapterOverrideRaw,
  onChapterOverrideChange,
}: AntigravityAcpQuickActionsProps) {
  const { t, i18n } = useTranslation()
  const [localChapterOverrideRaw, setLocalChapterOverrideRaw] = useState("")
  const chapterOverrideRaw = controlledChapterOverrideRaw ?? localChapterOverrideRaw
  const setChapterOverrideRaw = (next: string) => {
    if (controlledChapterOverrideRaw === undefined) {
      setLocalChapterOverrideRaw(next)
    }
    onChapterOverrideChange?.(next)
  }

  const parsedOverride = Number.parseInt(chapterOverrideRaw.trim(), 10)
  const effectiveChapterContext: InferredChapterContext =
    Number.isSafeInteger(parsedOverride) && parsedOverride >= 1
      ? {
          ...chapterContext,
          nextChapter: parsedOverride,
          currentChapter: parsedOverride,
        }
      : chapterContext

  const recommendation = resolveRecommendedQuickAction({
    chapterCount: effectiveChapterContext.chapterCount,
    pendingDraftCount,
    activeProfile,
  })
  const actions = buildQuickActionItems(t, effectiveChapterContext.nextChapter)
  const lang = i18n.language || "zh"

  return (
    <div className="space-y-1">
      <div
        role="toolbar"
        aria-label={t("antigravityAcp.quickActions.toolbarLabel")}
        data-testid="acp-quick-actions-toolbar"
        className="flex flex-wrap items-center gap-1.5"
      >
        {actions.map((action) => {
          const Icon = action.icon
          const isRecommended = recommendation.actionId === action.id
          return (
            <Button
              key={action.id}
              type="button"
              variant="outline"
              size="sm"
              disabled={disabled}
              title={t("antigravityAcp.quickActions.hint")}
              onClick={() =>
                onSelectPrompt(buildWriterQuickActionPrompt(action.id, effectiveChapterContext, lang))
              }
              data-testid={`acp-quick-action-${action.id}`}
              data-recommended={isRecommended ? "true" : undefined}
              className={`h-7 px-2.5 text-xs ${
                isRecommended ? "border-primary/70 bg-primary/10" : ""
              }`}
            >
              <Icon className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
              <span>{action.label}</span>
              <span
                data-testid={`acp-quick-action-role-${action.id}`}
                className="ml-1 rounded bg-muted px-1 py-0.5 text-[0.625rem] font-normal text-muted-foreground"
              >
                {action.roleBadge}
              </span>
              {isRecommended && (
                <span
                  data-testid="acp-quick-action-recommended"
                  className="ml-1 rounded bg-primary/15 px-1 py-0.5 text-[0.625rem] font-medium text-primary"
                >
                  {t("antigravityAcp.quickActions.recommendedBadge")}
                </span>
              )}
            </Button>
          )
        })}
        <label className="inline-flex items-center gap-1 text-[0.6875rem] text-muted-foreground">
          <span>{t("antigravityAcp.quickActions.chapterOverrideLabel")}</span>
          <input
            type="number"
            min={1}
            max={9999}
            inputMode="numeric"
            disabled={disabled}
            value={chapterOverrideRaw}
            placeholder={String(chapterContext.nextChapter)}
            onChange={(e) => setChapterOverrideRaw(e.target.value)}
            aria-label={t("antigravityAcp.quickActions.chapterOverrideLabel")}
            data-testid="acp-quick-action-chapter-input"
            className="h-7 w-14 rounded border border-border bg-background px-1.5 text-center font-mono text-xs text-foreground"
          />
        </label>
        <span className="text-[0.6875rem] text-muted-foreground">
          {t("antigravityAcp.quickActions.hint")}
        </span>
      </div>
      <p
        role="status"
        aria-live="polite"
        data-testid="acp-quick-actions-workflow-hint"
        className="text-[0.6875rem] text-muted-foreground"
      >
        {t(`antigravityAcp.quickActions.workflowHints.${recommendation.reason}`, {
          chapter: effectiveChapterContext.nextChapter,
          count: pendingDraftCount ?? 0,
        })}
      </p>
    </div>
  )
}
