// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

/**
 * Pure F1-F15 helpers for building deterministic, strictly read-only
 * Reviewer [RO] handoff pre-fill prompts in the Antigravity ACP panel.
 *
 * Strictly pre-fill only — never invokes IPC or sends prompts automatically,
 * and never suggests write tools.
 */

import i18n from "@/i18n"
import type { AcpRoleSlotId, AcpUsageStats, McpToolProfile } from "@/lib/antigravity-acp-client"
import type { MechanicalGateCompactReport } from "@/lib/mcp/mechanical-gate"
import type { DeepChapterDecisionGates } from "@/lib/novel/chapter"
import type { ChapterDraft } from "@/lib/novel/control-plane"
import type { CompiledEditorialPatchPlan } from "@/lib/novel/review"
import { getFileName } from "@/lib/path-utils"
import type { AcpTranscriptItem } from "@/stores/antigravity-acp-store"
import { formatUsageSummary } from "./antigravity-acp-context-helpers"
import { redactBearerInPreview } from "./antigravity-acp-view-helpers"

export interface ReviewerHandoffContext {
  draftId?: string | null
  chapterName?: string | null
  prepareId?: string | null
  mechanicalGateSummary?: string | null
  attachedLocalMcp?: boolean
  /** 审校槽未挂载本地 MCP 时附带的截断草稿正文节选，避免空手交接。 */
  fallbackDraftText?: string | null
}

export interface WriterRevisionHandoffContext {
  draftId?: string | null
  chapterName?: string | null
  prepareId?: string | null
  reviewerVerdict?: string | null
  /** 并行架构槽（Architect）的跨章伏笔/连贯影响摘要（可选，存在时自动合并入返修清单）。 */
  architectAudit?: string | null
  mechanicalGateSummary?: string | null
  attachedLocalMcp?: boolean
}

export interface ArchitectToWriterHandoffContext {
  chapterNumber?: number | null
  architectBrief?: string | null
  attachedLocalMcp?: boolean
}

/**
 * Omit `slot` on wire payloads for default writer sessions when server activeSlot
 * is unset or already `"writer"` to preserve backward compatibility.
 */
export function resolveSessionSlotArg(
  activeSlot: AcpRoleSlotId,
  serverActiveSlot?: AcpRoleSlotId | null,
): AcpRoleSlotId | undefined {
  if (activeSlot === "writer" && (!serverActiveSlot || serverActiveSlot === "writer")) {
    return undefined
  }
  return activeSlot
}

/** Resolve the wire `mcpProfile` argument for a given role slot. */
export function resolveEffectiveSlotProfileArg(
  activeSlot: AcpRoleSlotId,
  profile: McpToolProfile,
  allowFullLegacy = false,
): McpToolProfile | undefined {
  if (activeSlot === "reviewer") return "reviewer"
  if (activeSlot === "architect") return "architect"
  return profile === "full-legacy" && allowFullLegacy === true ? "full-legacy" : undefined
}

/** Remove saved-draft badges belonging ONLY to messages in a reset/cleared slot. */
export function pruneSavedDraftMapForTranscript(
  prev: Record<string, string>,
  slotTranscript: readonly Pick<AcpTranscriptItem, "id">[],
): Record<string, string> {
  if (slotTranscript.length === 0) return prev
  const ids = new Set(slotTranscript.map((m) => m.id))
  let changed = false
  const next: Record<string, string> = {}
  for (const [k, v] of Object.entries(prev)) {
    if (ids.has(k)) changed = true
    else next[k] = v
  }
  return changed ? next : prev
}

const FALLBACK_DRAFT_EXCERPT_MAX_CHARS = 8_000
const HANDOFF_SUMMARY_MAX_CHARS = 3_600
/** ACP 按引用交接（HandoffEnvelope，挂载本地 MCP 时）的 UTF-8 字节上限（4KB）。 */
export const ACP_HANDOFF_ENVELOPE_MAX_BYTES = 4096

function tLang(
  lang: string | undefined,
  key: string,
  enFallback: string,
  params?: Record<string, unknown>,
): string {
  const isZh = (lang ?? "zh").toLowerCase().startsWith("zh")
  if (isZh) {
    return i18n.t(key, { ...(params ?? {}), lng: "zh" })
  }
  return i18n.t(key, {
    ...(params ?? {}),
    lng: "en",
    fallbackLng: false,
    defaultValue: enFallback,
  })
}

function truncateHandoffText(raw: string, maxChars: number): string {
  const trimmed = raw.trim()
  if (trimmed.length <= maxChars) return trimmed
  let cut = maxChars
  const lastCode = trimmed.charCodeAt(cut - 1)
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    cut -= 1
  }
  return `${trimmed.slice(0, cut)}\n${i18n.t("components.novelA.antigravityAcpHandoffHelpers.truncatedSuffix", { length: trimmed.length })}`
}

/** Extract the latest non-empty assistant response from a slot transcript for cross-slot handoff. */
export function extractLatestAssistantSummary(
  transcript: readonly AcpTranscriptItem[],
  maxChars = HANDOFF_SUMMARY_MAX_CHARS,
): string | null {
  if (!transcript || transcript.length === 0) return null
  for (let i = transcript.length - 1; i >= 0; i -= 1) {
    const item = transcript[i]
    if (!item || item.role !== "assistant") continue
    const trimmed = item.text.trim()
    if (trimmed) {
      return truncateHandoffText(trimmed, maxChars)
    }
  }
  return null
}

/** Pick the latest pending (non-saved, non-failed) draft for Reviewer handoff. */
export function buildReviewerHandoffContextFromDrafts(
  drafts: readonly ChapterDraft[],
  writerTranscript: readonly AcpTranscriptItem[],
  attachedLocalMcp: boolean,
  lang: string,
): ReviewerHandoffContext {
  const latestPending = drafts
    .filter((d) => d.status !== "saved" && d.status !== "failed")
    .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))[0]
  const fallbackDraftText =
    !attachedLocalMcp && latestPending?.content?.trim()
      ? truncateHandoffText(latestPending.content, FALLBACK_DRAFT_EXCERPT_MAX_CHARS)
      : undefined
  return {
    draftId: latestPending?.id ?? null,
    chapterName: latestPending?.chapterName ?? null,
    prepareId: extractLatestPrepareId(writerTranscript),
    mechanicalGateSummary: summarizeDraftGateStatus(latestPending, lang),
    attachedLocalMcp,
    ...(fallbackDraftText ? { fallbackDraftText } : {}),
  }
}

const MAX_ITEMS_TO_SCAN = 50
const MAX_TEXT_SCAN_CHARS = 20_000
const PREPARE_ID_RE =
  /\bprepare[_-]?id\b\s*(?:[:=]|is)\s*["'`]?([A-Za-z0-9][A-Za-z0-9._:-]{1,95})["'`]?/gi
const INVALID_PREPARE_IDS = new Set([
  "null",
  "undefined",
  "none",
  "nil",
  "na",
  "n/a",
  "true",
  "false",
])

function findLastPrepareIdInText(text: string): string | null {
  if (!text) return null
  const slice = text.length > MAX_TEXT_SCAN_CHARS ? text.slice(-MAX_TEXT_SCAN_CHARS) : text
  PREPARE_ID_RE.lastIndex = 0
  let latest: string | null = null
  let match: RegExpExecArray | null
  while ((match = PREPARE_ID_RE.exec(slice)) !== null) {
    const candidate = match[1]?.trim() ?? ""
    if (!candidate) continue
    if (INVALID_PREPARE_IDS.has(candidate.toLowerCase())) continue
    latest = candidate
  }
  return latest
}

/**
 * Scan the latest writer transcript items (assistant text & tool call titles)
 * for the most recently reported `prepareId` returned by `context.prepare_write`.
 */
export function extractLatestPrepareId(transcript: readonly AcpTranscriptItem[]): string | null {
  if (!transcript || transcript.length === 0) return null
  const start = Math.max(0, transcript.length - MAX_ITEMS_TO_SCAN)
  for (let i = transcript.length - 1; i >= start; i -= 1) {
    const item = transcript[i]
    if (!item || item.role === "user") continue
    const fromText = findLastPrepareIdInText(item.text)
    if (fromText) return fromText
    if (item.tools && item.tools.length > 0) {
      for (let j = item.tools.length - 1; j >= 0; j -= 1) {
        const fromTool = findLastPrepareIdInText(item.tools[j]?.title ?? "")
        if (fromTool) return fromTool
      }
    }
  }
  return null
}

const GATE_STATUS_SPEC: Record<string, { key: string; en: string }> = {
  passed: {
    key: "components.novelA.antigravityAcpHandoffHelpers.gateStatusPassed",
    en: "Mechanical gate passed (passed)",
  },
  blocked: {
    key: "components.novelA.antigravityAcpHandoffHelpers.gateStatusBlocked",
    en: "Mechanical gate blocked (blocked)",
  },
  manual_review: {
    key: "components.novelA.antigravityAcpHandoffHelpers.gateStatusManualReview",
    en: "Manual review required (manual_review)",
  },
  partial: {
    key: "components.novelA.antigravityAcpHandoffHelpers.gateStatusPartial",
    en: "Partial / truncated draft (partial)",
  },
  unassessed: {
    key: "components.novelA.antigravityAcpHandoffHelpers.gateStatusUnassessed",
    en: "Mechanical gate unassessed (unassessed)",
  },
}

/**
 * Summarize a pending draft's mechanical adoption gate status, truncation flag,
 * and revision round in bilingual zh/en form.
 */
export function summarizeDraftGateStatus(
  draft: Pick<ChapterDraft, "adoptionGate" | "partial" | "revisionRound"> | null | undefined,
  lang: string,
): string | null {
  if (!draft) return null
  const status = draft.adoptionGate?.status ?? "unassessed"
  const spec = GATE_STATUS_SPEC[status] ?? GATE_STATUS_SPEC.unassessed!

  const parts: string[] = [tLang(lang, spec.key, spec.en)]

  if (draft.partial === true && status !== "partial") {
    parts.push(
      tLang(
        lang,
        "components.novelA.antigravityAcpHandoffHelpers.gatePartialFlag",
        "truncated draft (partial)",
      ),
    )
  }
  if (typeof draft.revisionRound === "number" && draft.revisionRound > 0) {
    parts.push(
      tLang(
        lang,
        "components.novelA.antigravityAcpHandoffHelpers.gateRevisionRound",
        "revision round {{round}}",
        { round: draft.revisionRound },
      ),
    )
  }

  const sep = tLang(
    lang,
    "components.novelA.antigravityAcpHandoffHelpers.gateListSeparator",
    "; ",
  )
  return parts.join(sep)
}

import {
  buildColdBlindReviewerHandoffPrompt,
  type ColdBlindReviewPackage,
} from "@/lib/antigravity-acp-blind-handoff"

/**
 * 统一构造审校槽预填文本：默认走既有 `buildReviewerHandoffPrompt`；
 * 仅在显式开启 `blindReviewMode` 时切换至冷盲审净化包（严格仅预填零自动发送）。
 */
export function buildReviewerComposerHandoffText(params: {
  ctx: ReviewerHandoffContext
  lang: string
  blindReviewMode: boolean
  blindPackage?: ColdBlindReviewPackage | null
}): string {
  if (params.blindReviewMode && params.blindPackage) {
    return buildColdBlindReviewerHandoffPrompt(params.blindPackage, params.lang, {
      attachedLocalMcp: params.ctx.attachedLocalMcp,
    })
  }
  return buildReviewerHandoffPrompt(params.ctx, params.lang)
}

/**
 * Build a deterministic, strictly read-only Reviewer [RO] handoff prompt for
 * composer pre-fill only (never auto-sent).
 */
function buildReviewerHandoffPrompt(ctx: ReviewerHandoffContext, lang: string): string {
  const draftId = ctx.draftId?.trim() || null
  const chapterName = ctx.chapterName?.trim() || null
  const prepareId = ctx.prepareId?.trim() || null
  const gateSummary = ctx.mechanicalGateSummary?.trim() || null

  const contextLines: string[] = []
  if (chapterName) {
    contextLines.push(
      tLang(
        lang,
        "components.novelA.antigravityAcpHandoffHelpers.reviewerTargetChapter",
        "- Target chapter: {{chapterName}}",
        { chapterName },
      ),
    )
  }
  if (draftId) {
    contextLines.push(
      tLang(
        lang,
        "components.novelA.antigravityAcpHandoffHelpers.reviewerPendingDraftId",
        "- Pending draftId: {{draftId}}",
        { draftId },
      ),
    )
  }
  if (prepareId) {
    contextLines.push(
      tLang(
        lang,
        "components.novelA.antigravityAcpHandoffHelpers.reviewerPrepareId",
        "- Writer context pack prepareId: {{prepareId}}",
        { prepareId },
      ),
    )
  }
  if (gateSummary) {
    contextLines.push(
      tLang(
        lang,
        "components.novelA.antigravityAcpHandoffHelpers.reviewerGateSummary",
        "- Mechanical gate summary: {{gateSummary}}",
        { gateSummary },
      ),
    )
  }
  if (ctx.attachedLocalMcp === false) {
    contextLines.push(
      tLang(
        lang,
        "components.novelA.antigravityAcpHandoffHelpers.reviewerNoMcpNote",
        "- Note: Local MCP is not attached to this Reviewer slot; perform a strictly read-only review on the text provided.",
      ),
    )
  }

  const readStep = draftId
    ? tLang(
        lang,
        "components.novelA.antigravityAcpHandoffHelpers.reviewerReadStepWithDraft",
        '1. Call ONLY read-only tools: read the pending draft via draft.read({ draftId: "{{draftId}}" }) (and draft.list if needed), then verify canon and voice via rules.get({ sections: ["bookRules"], compact: true }), canon.query, foreshadowing.list, character.read, outline.read, style.exemplars, and chapter.search (optionally skills.list / skills.get for review rubrics).',
        { draftId },
      )
    : tLang(
        lang,
        "components.novelA.antigravityAcpHandoffHelpers.reviewerReadStepNoDraft",
        '1. Call ONLY read-only tools: locate and read the latest pending draft via draft.list and draft.read, then verify canon and voice via rules.get({ sections: ["bookRules"], compact: true }), canon.query, foreshadowing.list, character.read, outline.read, style.exemplars, and chapter.search (optionally skills.list / skills.get for review rubrics).',
      )

  const gateArg = draftId
    ? `gate.check_mechanical({ draftId: "${draftId}", detailLevel: "compact" })`
    : `gate.check_mechanical({ draftId: "<draftId>", detailLevel: "compact" })`

  const prepareRef = prepareId
    ? tLang(
        lang,
        "components.novelA.antigravityAcpHandoffHelpers.reviewerPrepareRef",
        ' (referencing prepareId "{{prepareId}}" for writing-context continuity)',
        { prepareId },
      )
    : ""

  const excerptBlock =
    ctx.attachedLocalMcp === false && ctx.fallbackDraftText?.trim()
      ? [
          tLang(
            lang,
            "components.novelA.antigravityAcpHandoffHelpers.reviewerExcerptBlock",
            "\n--- Pending Draft Excerpt ---\n{{excerpt}}\n--- End Excerpt ---",
            { excerpt: ctx.fallbackDraftText.trim() },
          ),
        ]
      : []

  return [
    tLang(
      lang,
      "components.novelA.antigravityAcpHandoffHelpers.reviewerIntro",
      "Please perform an independent read-only Reviewer [RO] handoff review (zero write tools — never modify drafts or formal chapters directly):",
    ),
    ...(contextLines.length > 0 ? contextLines : []),
    readStep,
    tLang(
      lang,
      "components.novelA.antigravityAcpHandoffHelpers.reviewerGateStep",
      "2. Run {{gateArg}}{{prepareRef}} and strictly enforce gate priority: Consistency(P0) > Anti-AI(P1) > Quality(P2) (Quality scores must never override Consistency failures).",
      { gateArg, prepareRef },
    ),
    tLang(
      lang,
      "components.novelA.antigravityAcpHandoffHelpers.reviewerVerdictStep",
      "3. Output a prioritized, structured review verdict and actionable revision checklist for the Writer slot to apply — strictly read-only with zero write actions.",
    ),
    ...excerptBlock,
  ].join("\n")
}

/**
 * Build a Draft-first Writer revision pre-fill prompt carrying the Reviewer [RO]
 * verdict back to the Writer slot (strictly pre-fill only, never auto-sent).
 */
export function buildWriterRevisionHandoffPrompt(
  ctx: WriterRevisionHandoffContext,
  lang: string,
): string {
  const draftId = ctx.draftId?.trim() || null
  const chapterName = ctx.chapterName?.trim() || null
  const prepareId = ctx.prepareId?.trim() || null
  const gateSummary = ctx.mechanicalGateSummary?.trim() || null
  const verdict = ctx.reviewerVerdict?.trim() || null
  const architectAudit = ctx.architectAudit?.trim() || null

  const contextLines: string[] = []
  if (chapterName) {
    contextLines.push(
      tLang(
        lang,
        "components.novelA.antigravityAcpHandoffHelpers.writerRevTargetChapter",
        "- Target chapter: {{chapterName}}",
        { chapterName },
      ),
    )
  }
  if (draftId) {
    contextLines.push(
      tLang(
        lang,
        "components.novelA.antigravityAcpHandoffHelpers.writerRevPendingDraftId",
        "- Pending draftId: {{draftId}}",
        { draftId },
      ),
    )
  }
  if (prepareId) {
    contextLines.push(
      tLang(
        lang,
        "components.novelA.antigravityAcpHandoffHelpers.writerRevPrepareId",
        "- Original prepareId: {{prepareId}}",
        { prepareId },
      ),
    )
  }
  if (gateSummary) {
    contextLines.push(
      tLang(
        lang,
        "components.novelA.antigravityAcpHandoffHelpers.writerRevGateSummary",
        "- Mechanical gate summary: {{gateSummary}}",
        { gateSummary },
      ),
    )
  }
  const verdictBlock = verdict
    ? [
        tLang(
          lang,
          "components.novelA.antigravityAcpHandoffHelpers.writerRevVerdictBlock",
          "\n--- Independent Reviewer [RO] Verdict Summary ---\n{{verdict}}\n--- End Summary ---",
          { verdict },
        ),
      ]
    : []
  const architectBlock = architectAudit
    ? [
        tLang(
          lang,
          "components.novelA.antigravityAcpHandoffHelpers.writerRevArchitectBlock",
          "\n--- Parallel Architect Arc & Foreshadowing Impact ---\n{{architectAudit}}\n--- End Architect Impact ---",
          { architectAudit },
        ),
      ]
    : []
  const mcpStep =
    ctx.attachedLocalMcp === false
      ? tLang(
          lang,
          "components.novelA.antigravityAcpHandoffHelpers.writerRevStep1NoMcp",
          "1. Apply the reviewer findings below cleanly and output the revised chapter draft for manual Draft-first review.",
        )
      : draftId
        ? tLang(
            lang,
            "components.novelA.antigravityAcpHandoffHelpers.writerRevStep1WithDraft",
            '1. Read the pending draft via draft.read({ draftId: "{{draftId}}" }) and apply surgical fixes in strict priority order: Consistency(P0) > Anti-AI(P1) > Quality(P2).',
            { draftId },
          )
        : tLang(
            lang,
            "components.novelA.antigravityAcpHandoffHelpers.writerRevStep1NoDraft",
            "1. Locate the latest pending draft via draft.list and draft.read, then apply surgical fixes in strict priority order: Consistency(P0) > Anti-AI(P1) > Quality(P2).",
          )
  const writeStep =
    ctx.attachedLocalMcp === false
      ? tLang(
          lang,
          "components.novelA.antigravityAcpHandoffHelpers.writerRevStep2NoMcp",
          "2. Never overwrite formal chapters directly; summarize each resolved P0/P1/P2 item after revising.",
        )
      : tLang(
          lang,
          "components.novelA.antigravityAcpHandoffHelpers.writerRevStep2WithMcp",
          "2. Save revisions ONLY to the Draft-first area via chapter.write (or draft.patch) and re-run gate.check_mechanical — never bypass draft adoption.",
        )
  return [
    tLang(
      lang,
      "components.novelA.antigravityAcpHandoffHelpers.writerRevIntro",
      "Please take over this Reviewer [RO] revision handoff in the Writer slot under Draft-first rules:",
    ),
    ...(contextLines.length > 0 ? contextLines : []),
    mcpStep,
    writeStep,
    ...verdictBlock,
    ...architectBlock,
  ].join("\n")
}

/**
 * Build a Draft-first Writer drafting pre-fill prompt carrying the Architect
 * slot's chapter/arc plan (strictly pre-fill only, never auto-sent).
 */
export function buildArchitectToWriterHandoffPrompt(
  ctx: ArchitectToWriterHandoffContext,
  lang: string,
): string {
  const chapterNo =
    typeof ctx.chapterNumber === "number" && Number.isFinite(ctx.chapterNumber) && ctx.chapterNumber > 0
      ? Math.floor(ctx.chapterNumber)
      : null
  const brief = ctx.architectBrief?.trim() || null

  const head = chapterNo
    ? tLang(
        lang,
        "components.novelA.antigravityAcpHandoffHelpers.archToWriterHeadWithChapter",
        "Please take over this Architect handoff in the Writer slot and draft Chapter {{chapterNo}}:",
        { chapterNo },
      )
    : tLang(
        lang,
        "components.novelA.antigravityAcpHandoffHelpers.archToWriterHeadNext",
        "Please take over this Architect handoff in the Writer slot and draft the next chapter:",
      )
  const prepareArgs = chapterNo
    ? `({ targetChapter: ${chapterNo}, retrievalMode: "local_only" })`
    : `({ retrievalMode: "local_only" })`
  const mcpSteps =
    ctx.attachedLocalMcp === false
      ? [
          tLang(
            lang,
            "components.novelA.antigravityAcpHandoffHelpers.archToWriterNoMcpStep1",
            "1. Follow the Architect beats, character arcs, and foreshadowing notes below with natural voice and zero AI clichés.",
          ),
          tLang(
            lang,
            "components.novelA.antigravityAcpHandoffHelpers.archToWriterNoMcpStep2",
            "2. Output the complete chapter draft for manual Draft-first review and mechanical gating.",
          ),
        ]
      : [
          tLang(
            lang,
            "components.novelA.antigravityAcpHandoffHelpers.archToWriterMcpStep1",
            "1. First call context.prepare_write{{prepareArgs}} to load canonical context (optionally reference.search_pack / style.exemplars for craft and voice alignment).",
            { prepareArgs },
          ),
          tLang(
            lang,
            "components.novelA.antigravityAcpHandoffHelpers.archToWriterMcpStep2",
            "2. Draft the chapter strictly following the Architect plan below, save ONLY via chapter.write, and run gate.check_mechanical (Draft-first; never write formal chapters directly).",
          ),
        ]
  const briefBlock = brief
    ? [
        tLang(
          lang,
          "components.novelA.antigravityAcpHandoffHelpers.archToWriterBriefBlock",
          "\n--- Architect Plan Summary ---\n{{brief}}\n--- End Summary ---",
          { brief },
        ),
      ]
    : []
  return [head, ...mcpSteps, ...briefBlock].join("\n")
}

/**
 * Format an ACP slot transcript into a clean, redacted Markdown document for
 * clipboard export (never leaks Bearer tokens).
 */
export function buildTranscriptMarkdownExport(params: {
  slot: AcpRoleSlotId
  sessionId: string | null
  transcript: readonly AcpTranscriptItem[]
  cumulativeUsage?: AcpUsageStats | null
  lang: string
}): string {
  const { slot, sessionId, transcript, cumulativeUsage, lang } = params
  const slotLabel = tLang(
    lang,
    "components.novelA.antigravityAcpHandoffHelpers.exportSlotLabel",
    "Slot",
  )
  const sidLabel = tLang(
    lang,
    "components.novelA.antigravityAcpHandoffHelpers.exportSessionIdLabel",
    "Session ID",
  )
  const usageLabel = tLang(
    lang,
    "components.novelA.antigravityAcpHandoffHelpers.exportCumulativeUsageLabel",
    "Cumulative Usage",
  )
  const headerLines = [
    tLang(
      lang,
      "components.novelA.antigravityAcpHandoffHelpers.exportTitle",
      "# Niko Buddy · Antigravity ACP Transcript",
    ),
    ``,
    `- ${slotLabel}: \`${slot}\``,
    ...(sessionId ? [`- ${sidLabel}: \`${sessionId}\``] : []),
    ...(cumulativeUsage && cumulativeUsage.totalTokens > 0
      ? [`- ${usageLabel}: ${formatUsageSummary(cumulativeUsage)}`]
      : []),
    ``,
    `---`,
    ``,
  ]

  const toolCallsHeading = tLang(
    lang,
    "components.novelA.antigravityAcpHandoffHelpers.exportToolCallsHeading",
    "**Tool Calls**",
  )
  const turnUsageLabel = tLang(
    lang,
    "components.novelA.antigravityAcpHandoffHelpers.exportTurnUsageLabel",
    "Turn usage",
  )

  const bodyBlocks = transcript.map((item) => {
    const roleHeading =
      item.role === "user"
        ? tLang(lang, "components.novelA.antigravityAcpHandoffHelpers.exportRoleUser", "## User")
        : item.role === "assistant"
          ? tLang(lang, "components.novelA.antigravityAcpHandoffHelpers.exportRoleAssistant", "## Assistant")
          : tLang(lang, "components.novelA.antigravityAcpHandoffHelpers.exportRoleSystem", "## System")
    const sections: string[] = [roleHeading]
    if (item.tools && item.tools.length > 0) {
      const toolLines = item.tools.map(
        (tool) => `- \`${redactBearerInPreview(tool.title)}\` (${tool.status})`,
      )
      sections.push(`${toolCallsHeading}\n${toolLines.join("\n")}`)
    }
    if (item.text.trim()) {
      sections.push(redactBearerInPreview(item.text.trim()))
    }
    const usageLine = formatUsageSummary(item.usage)
    if (usageLine) {
      sections.push(`_${turnUsageLabel}: ${usageLine}_`)
    }
    return sections.join("\n\n")
  })

  return [...headerLines, ...bodyBlocks].join("\n\n")
}

/**
 * Convert a zero-LLM mechanical gate compact report into a surgical Draft-first
 * Writer revision pre-fill prompt (strictly pre-fill only, never auto-sent).
 */
export function buildMechanicalGateFixPrompt(params: {
  draftId: string
  chapterName: string
  report: MechanicalGateCompactReport
  lang: string
}): string {
  const { draftId, chapterName, report, lang } = params
  const topIssues = report.issues.slice(0, 8)
  const topHits = report.pinpointHits.slice(0, 6)

  const issueLines = topIssues.map((issue, idx) => {
    const suggestionSuffix = issue.suggestion
      ? tLang(
          lang,
          "components.novelA.antigravityAcpHandoffHelpers.mechFixSuggestion",
          " (Fix: {{suggestion}})",
          { suggestion: issue.suggestion },
        )
      : ""
    return `${idx + 1}. [${issue.priority}/${issue.gate}] ${issue.message}${suggestionSuffix}`
  })
  const hitLines = topHits.map((hit) =>
    tLang(
      lang,
      "components.novelA.antigravityAcpHandoffHelpers.mechFixHitLine",
      '- Line {{line}} "{{term}}" ({{tier}}): {{suggestion}}',
      { line: hit.line, term: hit.term, tier: hit.tier, suggestion: hit.suggestion },
    ),
  )

  return [
    tLang(
      lang,
      "components.novelA.antigravityAcpHandoffHelpers.mechFixIntro",
      'Please apply targeted Draft-first fixes to "{{chapterName}}" (draftId: {{draftId}}) based on the zero-LLM mechanical gate report:',
      { chapterName, draftId },
    ),
    tLang(
      lang,
      "components.novelA.antigravityAcpHandoffHelpers.mechFixVerdictLine",
      "- Gate verdict: {{verdict}} (P0 err {{p0Err}} / warn {{p0Warn}}; P1 err {{p1Err}} / warn {{p1Warn}}; slop: {{slop}})",
      {
        verdict: report.verdict,
        p0Err: report.summary.p0ErrorCount,
        p0Warn: report.summary.p0WarningCount,
        p1Err: report.summary.p1ErrorCount,
        p1Warn: report.summary.p1WarningCount,
        slop: report.metricsSummary.slopClassification,
      },
    ),
    tLang(
      lang,
      "components.novelA.antigravityAcpHandoffHelpers.mechFixPriorityLine",
      "- Strict priority: Consistency(P0) > Anti-AI(P1) > Quality(P2).",
    ),
    ...(issueLines.length > 0
      ? [
          tLang(
            lang,
            "components.novelA.antigravityAcpHandoffHelpers.mechFixFindingsHeading",
            "\nTop Findings:",
          ),
          ...issueLines,
        ]
      : []),
    ...(hitLines.length > 0
      ? [
          tLang(
            lang,
            "components.novelA.antigravityAcpHandoffHelpers.mechFixPinpointHeading",
            "\nPinpoint Hits:",
          ),
          ...hitLines,
        ]
      : []),
    tLang(
      lang,
      "components.novelA.antigravityAcpHandoffHelpers.mechFixInstructionsHeading",
      "\nInstructions:",
    ),
    tLang(
      lang,
      "components.novelA.antigravityAcpHandoffHelpers.mechFixStep1",
      '1. Call draft.read({ draftId: "{{draftId}}" }) to inspect the text and expectedSha256.',
      { draftId },
    ),
    tLang(
      lang,
      "components.novelA.antigravityAcpHandoffHelpers.mechFixStep2",
      "2. Prefer surgical draft.patch edits (or chapter.write for large rewrites); never modify formal chapters directly.",
    ),
    tLang(
      lang,
      "components.novelA.antigravityAcpHandoffHelpers.mechFixStep3",
      '3. Re-run gate.check_mechanical({ draftId: "{{draftId}}", detailLevel: "compact" }) to verify PASS.',
      { draftId },
    ),
  ].join("\n")
}

/** Build a bilingual foreshadowing payoff pre-fill prompt (strictly pre-fill only). */
export function buildForeshadowingPayoffPrompt(
  name: string,
  description: string | undefined,
  lang: string,
): string {
  const resolvedDesc =
    description ||
    tLang(
      lang,
      "components.novelA.antigravityAcpHandoffHelpers.foreshadowingFallbackDesc",
      "call foreshadowing.list first to verify details",
    )
  return tLang(
    lang,
    "components.novelA.antigravityAcpHandoffHelpers.foreshadowingPayoffPrompt",
    'Please naturally advance or pay off the foreshadowing thread "{{name}}" ({{description}}) while preserving canon consistency.',
    { name, description: resolvedDesc },
  )
}

/**
 * Build a read-only Architect parallel arc/foreshadowing/impact audit prompt
 * paired with Reviewer [RO] during dual-slot parallel audit preparation (`autoSend: false`).
 */
export function buildArchitectParallelAuditPrompt(
  ctx: {
    draftId?: string | null
    chapterName?: string | null
    chapterNumber?: number | null
  },
  lang: string,
): string {
  const draftId = ctx.draftId?.trim() || null
  const chapterName = ctx.chapterName?.trim() || null
  const ch =
    typeof ctx.chapterNumber === "number" && Number.isFinite(ctx.chapterNumber) && ctx.chapterNumber > 0
      ? Math.floor(ctx.chapterNumber)
      : null
  const beatsArg = ch ? `({ chapterNumber: ${ch} })` : ""
  return [
    tLang(lang, "components.novelA.antigravityAcpHandoffHelpers.archAuditIntro", "Please run a parallel Architect arc, foreshadowing, and downstream impact audit alongside the Reviewer [RO] prose audit (never edit formal chapters):"),
    ...(chapterName ? [tLang(lang, "components.novelA.antigravityAcpHandoffHelpers.archAuditTargetChapter", "- Target chapter: {{chapterName}}", { chapterName })] : []),
    ...(draftId ? [tLang(lang, "components.novelA.antigravityAcpHandoffHelpers.archAuditLinkedDraft", "- Linked draftId: {{draftId}}", { draftId })] : []),
    tLang(lang, "components.novelA.antigravityAcpHandoffHelpers.archAuditStep1", "1. Call review.analyze_impact, foreshadowing.list(includeDebt: true), planning.list_storylines, planning.list_scene_beats{{beatsArg}}, and audit.longform_health to inspect ripple effects on upcoming arcs and foreshadowing debt.", { beatsArg }),
    tLang(lang, "components.novelA.antigravityAcpHandoffHelpers.archAuditStep2", "2. Output a concise arc/foreshadowing impact checklist to merge with Reviewer findings before Writer revision."),
  ].join("\n")
}

/** Build a zero-truncation ContextPack pre-fill prompt via MCP `context.prepare_write` (`autoSend: false`). */
export function buildContextPackPreflightPrompt(params: {
  chapterNumber?: number | null
  selectedFile?: string | null
  lang: string
}): string {
  const ch =
    typeof params.chapterNumber === "number" && Number.isFinite(params.chapterNumber) && params.chapterNumber > 0
      ? Math.floor(params.chapterNumber)
      : null
  const fileNote = params.selectedFile?.trim() ? redactBearerInPreview(params.selectedFile.trim()) : null
  const prepareArg = ch ? `{ targetChapter: ${ch}, retrievalMode: "local_only" }` : `{ retrievalMode: "local_only" }`
  return [
    tLang(params.lang, "components.novelA.antigravityAcpHandoffHelpers.preflightIntro", "Do not rely on truncated inline excerpts; assemble a full zero-truncation ContextPack via local MCP:"),
    tLang(params.lang, "components.novelA.antigravityAcpHandoffHelpers.preflightStep1", "1. Call context.prepare_write({{prepareArg}}) to load character states, foreshadowing ledger, prior chapters, and canon rules, and note the returned prepareId.", { prepareArg }),
    tLang(params.lang, "components.novelA.antigravityAcpHandoffHelpers.preflightStep2", "2. Optionally call ops.workbench_overview and foreshadowing.list for book-wide status."),
    ...(fileNote ? [tLang(params.lang, "components.novelA.antigravityAcpHandoffHelpers.preflightSelectedFile", "- Currently selected reference file: {{fileNote}}", { fileNote })] : []),
    tLang(params.lang, "components.novelA.antigravityAcpHandoffHelpers.preflightStep3", "3. Summarize the loaded context (key character states, active foreshadowing obligations, canon guardrails) and wait for my confirmation before drafting."),
  ].join("\n")
}

/** Build a zero-API-key post-adoption snapshot extraction pre-fill prompt (`autoSend: false`). */
export function buildZeroKeySnapshotExtractionPrompt(params: {
  formalChapterPath: string
  chapterNumber?: number | null
  lang: string
}): string {
  const ch =
    typeof params.chapterNumber === "number" && Number.isFinite(params.chapterNumber) && params.chapterNumber > 0
      ? Math.floor(params.chapterNumber)
      : null
  const safePath = redactBearerInPreview(params.formalChapterPath.trim())
  const baseName = getFileName(safePath).replace(/[\\/]/g, "").trim()
  const chapterSelector = baseName || (ch ? String(ch) : "")
  const chapterArg = chapterSelector ? `({ chapter: ${JSON.stringify(chapterSelector)} })` : ""
  const chapterSuffix = ch
    ? tLang(params.lang, "components.novelA.antigravityAcpHandoffHelpers.zeroKeySnapChapterSuffix", " (Chapter {{chapter}})", { chapter: ch })
    : ""
  return [
    tLang(params.lang, "components.novelA.antigravityAcpHandoffHelpers.zeroKeySnapIntro", "This workspace runs in zero-API-key mode; please close the memory loop for the newly adopted chapter (never edit chapter prose):"),
    tLang(params.lang, "components.novelA.antigravityAcpHandoffHelpers.zeroKeySnapAdoptedLine", "- Adopted formal chapter: {{path}}{{chapterSuffix}}", { path: safePath, chapterSuffix }),
    tLang(params.lang, "components.novelA.antigravityAcpHandoffHelpers.zeroKeySnapStep1", "1. Read the formal chapter read-only (prefer chapter.read{{chapterArg}}).", { chapterArg }),
    tLang(params.lang, "components.novelA.antigravityAcpHandoffHelpers.zeroKeySnapStep2", "2. Extract a structured ChapterSnapshot (chapterNumber, summary, character updates, foreshadowing planted/resolved, timeline events, worldFacts): either stage it via snapshot.stage_candidate (staging-only, never mutates formal memory) or output a standard ```json block so I can 1-click preview & commit in Niko Buddy's Draft Drawer / Memory Center."),
  ].join("\n")
}

/** Build a zero-loss continuation prompt when `session/load` is unsupported or expired (`autoSend: false`). */
export function buildSessionRecoveryFallbackPrompt(params: {
  slot: AcpRoleSlotId
  previousSessionId?: string | null
  lastPrepareId?: string | null
  lastChapterHint?: string | null
  inMemorySummary?: string | null
  lang: string
}): string {
  const prevSid = params.previousSessionId?.trim() || null
  const prepareId = params.lastPrepareId?.trim() || null
  const chapterHint = params.lastChapterHint?.trim() || null
  const summary = params.inMemorySummary?.trim() ? redactBearerInPreview(params.inMemorySummary.trim()).slice(0, 1200) : null
  const writerClause = params.slot === "writer"
    ? tLang(params.lang, "components.novelA.antigravityAcpHandoffHelpers.recoveryWriterPrepareClause", ", and call context.prepare_write if resuming drafting")
    : ""
  const lines = [
    tLang(params.lang, "components.novelA.antigravityAcpHandoffHelpers.recoveryIntro", 'Continuing in the "{{slot}}" slot via zero-loss workspace recovery (prior session could not be resumed via session/load; strictly respect Draft-first rules):', { slot: params.slot }),
    ...(prevSid ? [tLang(params.lang, "components.novelA.antigravityAcpHandoffHelpers.recoveryPrevSid", "- Previous sessionId: {{sid}}", { sid: prevSid })] : []),
    ...(chapterHint ? [tLang(params.lang, "components.novelA.antigravityAcpHandoffHelpers.recoveryLastChapter", "- Last chapter focus: {{chapterHint}}", { chapterHint: redactBearerInPreview(chapterHint) })] : []),
    ...(prepareId ? [tLang(params.lang, "components.novelA.antigravityAcpHandoffHelpers.recoveryLastPrepareId", "- Last prepareId: {{prepareId}}", { prepareId })] : []),
    tLang(params.lang, "components.novelA.antigravityAcpHandoffHelpers.recoveryStep1", "1. Call ops.workbench_overview and draft.list read-only to inspect pending drafts and gate state{{writerClause}}.", { writerClause }),
    tLang(params.lang, "components.novelA.antigravityAcpHandoffHelpers.recoveryStep2", "2. Summarize recovered state and wait for my next instruction."),
  ]
  if (summary) {
    lines.push(tLang(params.lang, "components.novelA.antigravityAcpHandoffHelpers.recoverySummaryBlock", "\n--- Redacted Pre-Disconnect Summary ---\n{{summary}}\n--- End Summary ---", { summary }))
  }
  return lines.join("\n")
}

/** Build a targeted Draft-first revision prompt from a three-track review scorecard (`autoSend: false`). */
export function buildScorecardRevisionPrompt(
  snapshot: { draftId: string; chapterName: string; decisionGates: DeepChapterDecisionGates },
  lang: string,
): string {
  const p0Items = snapshot.decisionGates.consistency.repair_suggestions ?? []
  const p1Items = snapshot.decisionGates.anti_ai.repair_suggestions ?? []
  const p2Items = snapshot.decisionGates.quality.repair_suggestions ?? []
  const sections: string[] = []
  if (p0Items.length > 0) {
    const heading = tLang(lang, "components.novelA.antigravityAcpHandoffHelpers.scorecardP0Heading", "[P0 Consistency Blockers (Highest Priority)]")
    sections.push(`${heading}\n${p0Items.slice(0, 6).map((item, idx) => `${idx + 1}. ${item}`).join("\n")}`)
  }
  if (p1Items.length > 0) {
    const heading = tLang(lang, "components.novelA.antigravityAcpHandoffHelpers.scorecardP1Heading", "[P1 Anti-AI Blockers]")
    sections.push(`${heading}\n${p1Items.slice(0, 6).map((item, idx) => `${idx + 1}. ${item}`).join("\n")}`)
  }
  if (p2Items.length > 0) {
    const heading = tLang(lang, "components.novelA.antigravityAcpHandoffHelpers.scorecardP2Heading", "[P2 Quality Improvements]")
    sections.push(`${heading}\n${p2Items.slice(0, 6).map((item, idx) => `${idx + 1}. ${item}`).join("\n")}`)
  }
  return [
    tLang(lang, "components.novelA.antigravityAcpHandoffHelpers.scorecardIntro", 'Apply targeted Draft-first fixes to "{{chapterName}}" (draftId: {{draftId}}) based on the Three-Track Review Scorecard (Consistency(P0) > Anti-AI(P1) > Quality(P2)):', { chapterName: snapshot.chapterName, draftId: snapshot.draftId }),
    tLang(lang, "components.novelA.antigravityAcpHandoffHelpers.scorecardGatesLine", "- Current gates: P0={{p0}} · P1={{p1}} · P2={{p2}} · Overall={{overall}}", { p0: snapshot.decisionGates.consistency.verdict, p1: snapshot.decisionGates.anti_ai.verdict, p2: snapshot.decisionGates.quality.verdict, overall: snapshot.decisionGates.overall }),
    ...(sections.length > 0 ? [`\n${sections.join("\n\n")}`] : []),
    tLang(lang, "components.novelA.antigravityAcpHandoffHelpers.scorecardInstructions", '\nInstructions: Call draft.read({ draftId: "{{draftId}}" }) for expectedSha256, apply surgical draft.patch edits, verify via gate.check_mechanical, then hand back to Reviewer [RO].', { draftId: snapshot.draftId }),
  ].join("\n")
}

/** 构造脱敏后的「方案 B（原生 Antigravity CLI / IDE）」一键交接简报（严格无 Token / API Key）。 */
export function buildNativeAgyHandoffBrief(params: {
  workspacePath: string
  activeSlot: AcpRoleSlotId
  sessionId: string | null
  lastPrepareId?: string | null
  chapterHint?: number | null
  lang?: string
}): string {
  const effectiveLang = params.lang?.toLowerCase().startsWith("en") ? "en" : "zh"
  const safeWorkspace = redactBearerInPreview(params.workspacePath.trim()) || "<workspace-path>"
  const safeSid = params.sessionId ? redactBearerInPreview(params.sessionId.trim()) : null
  const safePrepareId = params.lastPrepareId ? redactBearerInPreview(params.lastPrepareId.trim()) : null
  const quotedWs = safeWorkspace.includes(" ") ? `"${safeWorkspace}"` : safeWorkspace
  const lines = [
    tLang(effectiveLang, "components.novelA.antigravityAcpHandoffHelpers.nativeBriefTitle", "## Niko Buddy -> Native Antigravity (Scheme B) Handoff"),
    tLang(effectiveLang, "components.novelA.antigravityAcpHandoffHelpers.nativeBriefWorkspace", "- Workspace: `{{workspace}}`", { workspace: safeWorkspace }),
    tLang(effectiveLang, "components.novelA.antigravityAcpHandoffHelpers.nativeBriefSlot", "- Active Slot: `{{slot}}`", { slot: params.activeSlot }),
    ...(params.chapterHint ? [tLang(effectiveLang, "components.novelA.antigravityAcpHandoffHelpers.nativeBriefChapter", "- Target Chapter: Chapter {{chapter}}", { chapter: params.chapterHint })] : []),
    ...(safeSid ? [tLang(effectiveLang, "components.novelA.antigravityAcpHandoffHelpers.nativeBriefPrevSid", "- Previous ACP sessionId: `{{sid}}`", { sid: safeSid })] : []),
    ...(safePrepareId ? [tLang(effectiveLang, "components.novelA.antigravityAcpHandoffHelpers.nativeBriefPrepareId", "- Latest context prepareId: `{{prepareId}}`", { prepareId: safePrepareId })] : []),
    tLang(effectiveLang, "components.novelA.antigravityAcpHandoffHelpers.nativeBriefLaunchCommand", "- Launch Command:"),
    "```bash",
    `cd ${quotedWs} && agy`,
    "```",
    tLang(effectiveLang, "components.novelA.antigravityAcpHandoffHelpers.nativeBriefNextStep", "- Next Step: Run `workflow.next`, reuse `context.prepare_write(prepareId)` if valid, keep Draft-first (`chapter.write` / `draft.patch`), and route reviews through `niko-buddy-reviewer` (`draft.record_review`)."),
    tLang(effectiveLang, "components.novelA.antigravityAcpHandoffHelpers.nativeBriefParallel", "- Parallel Scale-Out (>3 slots): Use native `/swarm` in `agy` with `niko-buddy-writer` (drafting) + `niko-buddy-reviewer` (independent read-only audit -> `draft.record_review`) to fan out multi-chapter runs while preserving Draft-first."),
  ]
  return redactBearerInPreview(lines.join("\n"))
}

/** 构造开书导演零 Key 态 ACP architect 槽结构化预填任务书（严格仅预填，autoSend: false）。 */
export function buildDirectorAcpPrefillPrompt(params: {
  projectName?: string | null
  title?: string | null
  genre?: string | null
  coreConflict?: string | null
  currentPhase?: string | null
  lang: string
}): string {
  const { lang } = params
  const lines = [
    tLang(lang, "components.novelA.antigravityAcpHandoffHelpers.directorPrefillIntro", "This workspace is in zero-API-key mode. Please assist with Book Director planning in the Architect slot (never overwrite formal chapters directly):"),
    ...(params.projectName?.trim() ? [tLang(lang, "components.novelA.antigravityAcpHandoffHelpers.directorPrefillProject", "- Project: {{projectName}}", { projectName: params.projectName.trim() })] : []),
    ...(params.title?.trim() ? [tLang(lang, "components.novelA.antigravityAcpHandoffHelpers.directorPrefillTitle", "- Working title: {{title}}", { title: params.title.trim() })] : []),
    ...(params.genre?.trim() ? [tLang(lang, "components.novelA.antigravityAcpHandoffHelpers.directorPrefillGenre", "- Genre: {{genre}}", { genre: params.genre.trim() })] : []),
    ...(params.coreConflict?.trim() ? [tLang(lang, "components.novelA.antigravityAcpHandoffHelpers.directorPrefillConflict", "- Core conflict: {{coreConflict}}", { coreConflict: params.coreConflict.trim() })] : []),
    ...(params.currentPhase?.trim() ? [tLang(lang, "components.novelA.antigravityAcpHandoffHelpers.directorPrefillPhase", "- Current Director phase: {{phase}}", { phase: params.currentPhase.trim() })] : []),
    tLang(lang, "components.novelA.antigravityAcpHandoffHelpers.directorPrefillStep1", "1. Call workflow.next, rules.get({ sections: [\"bookRules\"], compact: true }), outline.read, and character.read to inspect existing canon notes and gaps."),
    tLang(lang, "components.novelA.antigravityAcpHandoffHelpers.directorPrefillStep2", "2. Propose the world blueprint, core character cards, and volume/opening chapter outline using planning tools only under Draft-first rules."),
  ]
  return redactBearerInPreview(lines.join("\n"))
}

/** 构造拆书中心零 Key 态 ACP architect 槽结构化预填任务书（严格仅预填，autoSend: false）。 */
export function buildBookAnalysisAcpPrefillPrompt(params: {
  projectName?: string | null
  bookTitle?: string | null
  chapterCount?: number | null
  lang: string
}): string {
  const { lang } = params
  const lines = [
    tLang(lang, "components.novelA.antigravityAcpHandoffHelpers.bookAnalysisPrefillIntro", "This workspace is in zero-API-key mode. Please assist with reference book structure and craft analysis in the Architect slot (read-only analysis, never edit formal chapters):"),
    ...(params.projectName?.trim() ? [tLang(lang, "components.novelA.antigravityAcpHandoffHelpers.bookAnalysisPrefillProject", "- Project: {{projectName}}", { projectName: params.projectName.trim() })] : []),
    ...(params.bookTitle?.trim() ? [tLang(lang, "components.novelA.antigravityAcpHandoffHelpers.bookAnalysisPrefillBook", "- Reference work: \"{{bookTitle}}\" ({{chapterCount}} chapters)", { bookTitle: params.bookTitle.trim(), chapterCount: params.chapterCount ?? 0 })] : []),
    tLang(lang, "components.novelA.antigravityAcpHandoffHelpers.bookAnalysisPrefillStep1", "1. Review the existing dismantling notes alongside outline.read / rules.get to extract pacing structure, opening hooks, character tension, and reusable voice anchors."),
    tLang(lang, "components.novelA.antigravityAcpHandoffHelpers.bookAnalysisPrefillStep2", "2. Output a structured craft checklist for the author to review before importing into Soul Library or structure memory; never modify formal chapters directly."),
  ]
  return redactBearerInPreview(lines.join("\n"))
}

/** 构造审校改写零 Key 态 ACP writer 槽结构化预填任务书（严格仅预填，autoSend: false）。 */
export function buildReviewRewriteAcpPrefillPrompt(params: {
  targetPath?: string | null
  message: string
  suggestion?: string | null
  evidence?: string | null
  lang: string
}): string {
  const { lang } = params
  const lines = [
    tLang(lang, "components.novelA.antigravityAcpHandoffHelpers.reviewRewritePrefillIntro", "No direct API model is configured. Please apply this review revision in the Writer slot under Draft-first rules (Consistency(P0) > Anti-AI(P1) > Quality(P2)):"),
    ...(params.targetPath?.trim() ? [tLang(lang, "components.novelA.antigravityAcpHandoffHelpers.reviewRewritePrefillTarget", "- Target chapter: {{targetPath}}", { targetPath: params.targetPath.trim() })] : []),
    tLang(lang, "components.novelA.antigravityAcpHandoffHelpers.reviewRewritePrefillIssue", "- Review finding: {{message}}", { message: params.message.trim() }),
    ...(params.evidence?.trim() ? [tLang(lang, "components.novelA.antigravityAcpHandoffHelpers.reviewRewritePrefillEvidence", "- Passage evidence: {{evidence}}", { evidence: truncateHandoffText(params.evidence, 600) })] : []),
    ...(params.suggestion?.trim() ? [tLang(lang, "components.novelA.antigravityAcpHandoffHelpers.reviewRewritePrefillSuggestion", "- Revision suggestion: {{suggestion}}", { suggestion: params.suggestion.trim() })] : []),
    tLang(lang, "components.novelA.antigravityAcpHandoffHelpers.reviewRewritePrefillStep1", "1. Call draft.read or chapter.read to inspect the target passage and apply surgical edits via draft.patch into the pending draft area only."),
    tLang(lang, "components.novelA.antigravityAcpHandoffHelpers.reviewRewritePrefillStep2", "2. Run gate.check_mechanical to verify PASS; never bypass draft adoption to overwrite formal chapters directly."),
  ]
  return redactBearerInPreview(lines.join("\n"))
}

/** 构造主编终审 draft.patch 施工单派发 ACP writer 槽预填任务书（严格仅预填，autoSend: false）。 */
export function buildEditorialPatchPlanAcpPrefillPrompt(params: {
  chapterNumber: number
  chapterTitle?: string | null
  plan: CompiledEditorialPatchPlan
  lang: string
}): string {
  const { lang, plan } = params
  const titleSuffix = params.chapterTitle?.trim() ? ` · ${params.chapterTitle.trim()}` : ""
  const editLines = plan.edits.slice(0, 10).map((e, i) => `${i + 1}. "${e.find}" -> "${e.replace}"`)
  const guidanceLines = plan.manualGuidance.slice(0, 8).map((g, i) => `${i + 1}. [${g.severity.toUpperCase()}] L${g.lineStart}–L${g.lineEnd} "${g.quote}": ${g.comment}`)
  const lines = [
    tLang(lang, "components.novelA.antigravityAcpHandoffHelpers.patchPlanPrefillIntro", "Please execute this compiled editorial draft.patch plan in the Writer slot under Draft-first rules (Chapter {{chapterNumber}}{{titleSuffix}}):", { chapterNumber: params.chapterNumber, titleSuffix }),
    tLang(lang, "components.novelA.antigravityAcpHandoffHelpers.patchPlanPrefillSha", "- Baseline expectedSha256: `{{sha256}}`", { sha256: plan.expectedSha256 }),
    ...(editLines.length > 0 ? [tLang(lang, "components.novelA.antigravityAcpHandoffHelpers.patchPlanPrefillEditsHeading", "\nExact edits (prefer draft.patch):"), ...editLines] : []),
    ...(guidanceLines.length > 0 ? [tLang(lang, "components.novelA.antigravityAcpHandoffHelpers.patchPlanPrefillGuidanceHeading", "\nManual editorial guidance:"), ...guidanceLines] : []),
    tLang(lang, "components.novelA.antigravityAcpHandoffHelpers.patchPlanPrefillStep1", "\n1. Call draft.read to verify expectedSha256 and apply the exact edits and guidance via draft.patch (never overwrite formal chapters directly)."),
    tLang(lang, "components.novelA.antigravityAcpHandoffHelpers.patchPlanPrefillStep2", "2. Re-run gate.check_mechanical to verify PASS and summarize the applied revisions."),
  ]
  return redactBearerInPreview(lines.join("\n"))
}

const SCHEME_B_PROTECTED_DIR_RE =
  /(?:^|\/)(?:\.novel\/(?!drafts\/)|chapters\/|manuscripts?\/|\u6b63\u6587\/|\u7ae0\u8282\/|canon\/|\u6b63\u5178\/|\u5b9a\u7a3f\/|wiki\/(?!drafts\/)|qm\/(?!raw\/)|\.niko-buddy\/)/i
const SCHEME_B_CHAPTER_FILE_RE =
  /(?:^|\/)(?:\u7b2c[0-9\u4e00\u4e8c\u4e09\u56db\u4e94\u516d\u4e03\u516b\u4e5d\u5341\u767e\u5343\u96f6\u3007\u4e24]+\u7ae0[^/]*\.md|ch(?:apter)?[_-]?\d+[^/]*\.md)\//i

/** 方案 B 可选高级加固：原生 Antigravity `PreToolUse` Draft-first 机械拦截钩子参考配置。 */
export const SCHEME_B_DRAFT_FIRST_PRETOOL_HOOK_SNIPPET = JSON.stringify(
  {
    hooks: {
      PreToolUse: [
        {
          matcher: "write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content|run_command|Bash|Write|Edit",
          command:
            `node -e "const p=require('path').posix,d=JSON.parse(require('fs').readFileSync(0,'utf8')||'{}'),inp=d.tool_input||d.input||{},vals=[];(function w(v){if(typeof v==='string')vals.push(v);else if(Array.isArray(v))v.forEach(w);else if(v&&typeof v==='object')Object.values(v).forEach(w);})(inp);const dec=s=>{let r=s;for(let i=0;i<2;i++)r=r.replace(/(?:%[0-9a-f]{2})+/gi,m=>{try{return decodeURIComponent(m);}catch{return m;} });return r;};const safe=/(?:^|\\/)(?:\\.qm-drafts|\\.novel\\/drafts|wiki\\/drafts)\\//i,re=/${SCHEME_B_PROTECTED_DIR_RE.source}/i,ch=/${SCHEME_B_CHAPTER_FILE_RE.source}/i;const hit=vals.some(raw=>dec(raw).split(String.fromCharCode(92)).join('/').replace(/[\\x22\\x27\\x60]/g,' ').split(/[\\s;&|<>()=,]+/).some(tok=>{if(!tok)return false;const f=tok.replace(/^file:\\/+/i,'');const ci=f.indexOf(':',2);const norm=p.normalize(ci>0?f.slice(0,ci):f);const s=norm.endsWith('/')?norm:norm+'/';return !safe.test(s)&&(re.test(s)||ch.test(s));}));if(hit){console.log(JSON.stringify({decision:'deny',reason:'Draft-first guard: direct writes to formal chapters, wiki, or .novel/** (outside .novel/drafts) are blocked. Use Niko Buddy MCP chapter.write/draft.patch.'}));}"`,
        },
      ],
    },
  },
  null,
  2,
)
