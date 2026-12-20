// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

/**
 * Pure F1-F15 helpers for building deterministic, strictly read-only
 * Reviewer [RO] handoff pre-fill prompts in the Antigravity ACP panel.
 *
 * Strictly pre-fill only — never invokes IPC or sends prompts automatically,
 * and never suggests write tools.
 */

import type { AcpRoleSlotId, AcpUsageStats, McpToolProfile } from "@/lib/antigravity-acp-client"
import type { MechanicalGateCompactReport } from "@/lib/mcp/mechanical-gate"
import type { DeepChapterDecisionGates } from "@/lib/novel/chapter"
import type { ChapterDraft } from "@/lib/novel/control-plane"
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

function truncateHandoffText(raw: string, maxChars: number): string {
  const trimmed = raw.trim()
  if (trimmed.length <= maxChars) return trimmed
  let cut = maxChars
  const lastCode = trimmed.charCodeAt(cut - 1)
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    cut -= 1
  }
  return `${trimmed.slice(0, cut)}\n…（已截断，原长 ${trimmed.length} 字）`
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

/**
 * Summarize a pending draft's mechanical adoption gate status, truncation flag,
 * and revision round in bilingual zh/en form.
 */
export function summarizeDraftGateStatus(
  draft: Pick<ChapterDraft, "adoptionGate" | "partial" | "revisionRound"> | null | undefined,
  lang: string,
): string | null {
  if (!draft) return null
  const isZh = lang.toLowerCase().startsWith("zh")
  const status = draft.adoptionGate?.status ?? "unassessed"

  const statusMapZh: Record<string, string> = {
    passed: "机械门控已通过 (passed)",
    blocked: "机械门控阻断 (blocked)",
    manual_review: "需人工复核 (manual_review)",
    partial: "部分通过/截断稿 (partial)",
    unassessed: "尚未完成机械门控评估 (unassessed)",
  }
  const statusMapEn: Record<string, string> = {
    passed: "Mechanical gate passed (passed)",
    blocked: "Mechanical gate blocked (blocked)",
    manual_review: "Manual review required (manual_review)",
    partial: "Partial / truncated draft (partial)",
    unassessed: "Mechanical gate unassessed (unassessed)",
  }

  const parts: string[] = [
    (isZh ? statusMapZh[status] : statusMapEn[status]) ??
      (isZh ? statusMapZh.unassessed : statusMapEn.unassessed),
  ]

  if (draft.partial === true && status !== "partial") {
    parts.push(isZh ? "截断稿标记 (partial)" : "truncated draft (partial)")
  }
  if (typeof draft.revisionRound === "number" && draft.revisionRound > 0) {
    parts.push(
      isZh ? `第 ${draft.revisionRound} 轮修订` : `revision round ${draft.revisionRound}`,
    )
  }

  return parts.join(isZh ? "；" : "; ")
}

/**
 * Build a deterministic, strictly read-only Reviewer [RO] handoff prompt for
 * composer pre-fill only (never auto-sent).
 */
export function buildReviewerHandoffPrompt(ctx: ReviewerHandoffContext, lang: string): string {
  const isZh = lang.toLowerCase().startsWith("zh")
  const draftId = ctx.draftId?.trim() || null
  const chapterName = ctx.chapterName?.trim() || null
  const prepareId = ctx.prepareId?.trim() || null
  const gateSummary = ctx.mechanicalGateSummary?.trim() || null

  if (isZh) {
    const contextLines: string[] = []
    if (chapterName) contextLines.push(`- 目标章节：${chapterName}`)
    if (draftId) contextLines.push(`- 待审草稿 draftId：${draftId}`)
    if (prepareId) contextLines.push(`- 主笔上下文包 prepareId：${prepareId}`)
    if (gateSummary) contextLines.push(`- 当前机械门控摘要：${gateSummary}`)
    if (ctx.attachedLocalMcp === false) {
      contextLines.push(
        "- 提示：当前审校槽未挂载本地 MCP，请基于后续附带正文执行纯只读审稿。",
      )
    }

    const readStep = draftId
      ? `1. 仅调用只读工具：先用 draft.read({ draftId: "${draftId}" })（必要时辅以 draft.list）读取待审草稿，并用 rules.get({ sections: ["bookRules"], compact: true })、canon.query、foreshadowing.list、character.read、outline.read、style.exemplars、chapter.search 核对设定与文风（可按需调用 skills.list / skills.get 查阅审校细则）。`
      : `1. 仅调用只读工具：先用 draft.list 与 draft.read 定位并读取最新待审草稿，再用 rules.get({ sections: ["bookRules"], compact: true })、canon.query、foreshadowing.list、character.read、outline.read、style.exemplars、chapter.search 核对设定与文风（可按需调用 skills.list / skills.get 查阅审校细则）。`

    const gateArg = draftId
      ? `gate.check_mechanical({ draftId: "${draftId}", detailLevel: "compact" })`
      : `gate.check_mechanical({ draftId: "<draftId>", detailLevel: "compact" })`

    const excerptBlock =
      ctx.attachedLocalMcp === false && ctx.fallbackDraftText?.trim()
        ? [`\n--- 待审草稿正文节选 ---\n${ctx.fallbackDraftText.trim()}\n--- 节选结束 ---`]
        : []

    return [
      `请以独立只读审校角色 [RO] 接手本次草稿审校交接（严禁调用任何写入工具，绝不直接修改或采纳正式章节）：`,
      ...(contextLines.length > 0 ? contextLines : []),
      readStep,
      `2. 执行机械门控检查 ${gateArg}${prepareId ? `（可结合 prepareId "${prepareId}" 核对起草上下文）` : ""}，严格遵循门控优先级：Consistency(P0) > Anti-AI(P1) > Quality(P2)（文学分不得覆盖一致性失败）。`,
      `3. 输出分优先级的结构化审校结论（verdict）与逐段返修清单，交由主笔槽（Writer）处理修订；本次审校全程只读，不得执行任何写操作。`,
      ...excerptBlock,
    ].join("\n")
  }

  const contextLines: string[] = []
  if (chapterName) contextLines.push(`- Target chapter: ${chapterName}`)
  if (draftId) contextLines.push(`- Pending draftId: ${draftId}`)
  if (prepareId) contextLines.push(`- Writer context pack prepareId: ${prepareId}`)
  if (gateSummary) contextLines.push(`- Mechanical gate summary: ${gateSummary}`)
  if (ctx.attachedLocalMcp === false) {
    contextLines.push(
      "- Note: Local MCP is not attached to this Reviewer slot; perform a strictly read-only review on the text provided.",
    )
  }

  const readStep = draftId
    ? `1. Call ONLY read-only tools: read the pending draft via draft.read({ draftId: "${draftId}" }) (and draft.list if needed), then verify canon and voice via rules.get({ sections: ["bookRules"], compact: true }), canon.query, foreshadowing.list, character.read, outline.read, style.exemplars, and chapter.search (optionally skills.list / skills.get for review rubrics).`
    : `1. Call ONLY read-only tools: locate and read the latest pending draft via draft.list and draft.read, then verify canon and voice via rules.get({ sections: ["bookRules"], compact: true }), canon.query, foreshadowing.list, character.read, outline.read, style.exemplars, and chapter.search (optionally skills.list / skills.get for review rubrics).`

  const gateArg = draftId
    ? `gate.check_mechanical({ draftId: "${draftId}", detailLevel: "compact" })`
    : `gate.check_mechanical({ draftId: "<draftId>", detailLevel: "compact" })`

  const excerptBlock =
    ctx.attachedLocalMcp === false && ctx.fallbackDraftText?.trim()
      ? [`\n--- Pending Draft Excerpt ---\n${ctx.fallbackDraftText.trim()}\n--- End Excerpt ---`]
      : []

  return [
    `Please perform an independent read-only Reviewer [RO] handoff review (zero write tools — never modify drafts or formal chapters directly):`,
    ...(contextLines.length > 0 ? contextLines : []),
    readStep,
    `2. Run ${gateArg}${prepareId ? ` (referencing prepareId "${prepareId}" for writing-context continuity)` : ""} and strictly enforce gate priority: Consistency(P0) > Anti-AI(P1) > Quality(P2) (Quality scores must never override Consistency failures).`,
    `3. Output a prioritized, structured review verdict and actionable revision checklist for the Writer slot to apply — strictly read-only with zero write actions.`,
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
  const isZh = lang.toLowerCase().startsWith("zh")
  const draftId = ctx.draftId?.trim() || null
  const chapterName = ctx.chapterName?.trim() || null
  const prepareId = ctx.prepareId?.trim() || null
  const gateSummary = ctx.mechanicalGateSummary?.trim() || null
  const verdict = ctx.reviewerVerdict?.trim() || null
  const architectAudit = ctx.architectAudit?.trim() || null

  if (isZh) {
    const contextLines: string[] = []
    if (chapterName) contextLines.push(`- 返修目标章节：${chapterName}`)
    if (draftId) contextLines.push(`- 待修草稿 draftId：${draftId}`)
    if (prepareId) contextLines.push(`- 原起草 prepareId：${prepareId}`)
    if (gateSummary) contextLines.push(`- 当前机械门控摘要：${gateSummary}`)
    const verdictBlock = verdict
      ? [`\n--- 独立审校槽 [RO] 返修结论摘要 ---\n${verdict}\n--- 结论结束 ---`]
      : []
    const architectBlock = architectAudit
      ? [`\n--- 并行架构槽 [Architect] 跨章影响与伏笔核对 ---\n${architectAudit}\n--- 架构核对结束 ---`]
      : []
    const mcpStep =
      ctx.attachedLocalMcp === false
        ? `1. 请结合上述审校意见与当前草稿正文，逐条完成定向返修并输出修订后完整章节正文（随后由用户通过 Draft-first 草稿抽屉确认采纳）。`
        : draftId
          ? `1. 先通过 draft.read({ draftId: "${draftId}" }) 读取待修草稿，按优先级逐项修复（Consistency(P0) > Anti-AI(P1) > Quality(P2)），尽量保留已验证通过的段落节奏与声线。`
          : `1. 先通过 draft.list 与 draft.read 定位最新待修草稿，按优先级逐项修复（Consistency(P0) > Anti-AI(P1) > Quality(P2)）。`
    const writeStep =
      ctx.attachedLocalMcp === false
        ? `2. 禁止直接覆盖正式章节文件；修订完成后简述每项 P0/P1/P2 修改点。`
        : `2. 修订完成后仅通过 chapter.write 写入草稿区（或 draft.patch 做局部补丁），再执行 gate.check_mechanical 复检；严禁绕过草稿边界直接采纳正式正文。`
    return [
      `请以主笔槽（Writer）身份接收独立审校槽 [RO] 的返修交接，执行 Draft-first 定向修订：`,
      ...(contextLines.length > 0 ? contextLines : []),
      mcpStep,
      writeStep,
      ...verdictBlock,
      ...architectBlock,
    ].join("\n")
  }

  const contextLines: string[] = []
  if (chapterName) contextLines.push(`- Target chapter: ${chapterName}`)
  if (draftId) contextLines.push(`- Pending draftId: ${draftId}`)
  if (prepareId) contextLines.push(`- Original prepareId: ${prepareId}`)
  if (gateSummary) contextLines.push(`- Mechanical gate summary: ${gateSummary}`)
  const verdictBlock = verdict
    ? [`\n--- Independent Reviewer [RO] Verdict Summary ---\n${verdict}\n--- End Summary ---`]
    : []
  const architectBlock = architectAudit
    ? [`\n--- Parallel Architect Arc & Foreshadowing Impact ---\n${architectAudit}\n--- End Architect Impact ---`]
    : []
  const mcpStep =
    ctx.attachedLocalMcp === false
      ? `1. Apply the reviewer findings below cleanly and output the revised chapter draft for manual Draft-first review.`
      : draftId
        ? `1. Read the pending draft via draft.read({ draftId: "${draftId}" }) and apply surgical fixes in strict priority order: Consistency(P0) > Anti-AI(P1) > Quality(P2).`
        : `1. Locate the latest pending draft via draft.list and draft.read, then apply surgical fixes in strict priority order: Consistency(P0) > Anti-AI(P1) > Quality(P2).`
  const writeStep =
    ctx.attachedLocalMcp === false
      ? `2. Never overwrite formal chapters directly; summarize each resolved P0/P1/P2 item after revising.`
      : `2. Save revisions ONLY to the Draft-first area via chapter.write (or draft.patch) and re-run gate.check_mechanical — never bypass draft adoption.`
  return [
    `Please take over this Reviewer [RO] revision handoff in the Writer slot under Draft-first rules:`,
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
  const isZh = lang.toLowerCase().startsWith("zh")
  const chapterNo =
    typeof ctx.chapterNumber === "number" && Number.isFinite(ctx.chapterNumber) && ctx.chapterNumber > 0
      ? Math.floor(ctx.chapterNumber)
      : null
  const brief = ctx.architectBrief?.trim() || null

  if (isZh) {
    const head = chapterNo
      ? `请以主笔槽（Writer）身份接收架构槽（Architect）规划交接，起草第 ${chapterNo} 章草稿：`
      : `请以主笔槽（Writer）身份接收架构槽（Architect）规划交接，起草下一章草稿：`
    const mcpSteps =
      ctx.attachedLocalMcp === false
        ? [
            `1. 严格遵循下方架构规划的节拍、人物状态与伏笔推进，保持人物声线鲜明并避免 AI 腔。`,
            `2. 直接输出完整章节草稿正文，供用户保存至草稿抽屉并执行门控验收。`,
          ]
        : [
            `1. 先调用 context.prepare_write${chapterNo ? `({ targetChapter: ${chapterNo}, retrievalMode: "local_only" })` : `({ retrievalMode: "local_only" })`} 装载本章上下文包与设定真源（严禁跳过），必要时用 reference.search_pack / style.exemplars 对齐技法与文风。`,
            `2. 严格按下方架构规划节拍起草本章，随后仅通过 chapter.write 写入草稿区并执行 gate.check_mechanical 自检（Draft-first，严禁直接写正式正文）。`,
          ]
    const briefBlock = brief
      ? [`\n--- 架构槽规划摘要 ---\n${brief}\n--- 规划结束 ---`]
      : []
    return [head, ...mcpSteps, ...briefBlock].join("\n")
  }

  const head = chapterNo
    ? `Please take over this Architect handoff in the Writer slot and draft Chapter ${chapterNo}:`
    : `Please take over this Architect handoff in the Writer slot and draft the next chapter:`
  const mcpSteps =
    ctx.attachedLocalMcp === false
      ? [
          `1. Follow the Architect beats, character arcs, and foreshadowing notes below with natural voice and zero AI clichés.`,
          `2. Output the complete chapter draft for manual Draft-first review and mechanical gating.`,
        ]
      : [
          `1. First call context.prepare_write${chapterNo ? `({ targetChapter: ${chapterNo}, retrievalMode: "local_only" })` : `({ retrievalMode: "local_only" })`} to load canonical context (optionally reference.search_pack / style.exemplars for craft and voice alignment).`,
          `2. Draft the chapter strictly following the Architect plan below, save ONLY via chapter.write, and run gate.check_mechanical (Draft-first; never write formal chapters directly).`,
        ]
  const briefBlock = brief
    ? [`\n--- Architect Plan Summary ---\n${brief}\n--- End Summary ---`]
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
  const isZh = lang.toLowerCase().startsWith("zh")
  const headerLines = [
    isZh ? `# Niko Buddy · Antigravity ACP 对话记录` : `# Niko Buddy · Antigravity ACP Transcript`,
    ``,
    `- ${isZh ? "槽位" : "Slot"}: \`${slot}\``,
    ...(sessionId ? [`- ${isZh ? "会话 ID" : "Session ID"}: \`${sessionId}\``] : []),
    ...(cumulativeUsage && cumulativeUsage.totalTokens > 0
      ? [`- ${isZh ? "累计用量" : "Cumulative Usage"}: ${formatUsageSummary(cumulativeUsage)}`]
      : []),
    ``,
    `---`,
    ``,
  ]

  const bodyBlocks = transcript.map((item) => {
    const roleHeading =
      item.role === "user"
        ? isZh ? "## 用户" : "## User"
        : item.role === "assistant"
          ? isZh ? "## 助手" : "## Assistant"
          : isZh ? "## 系统" : "## System"
    const sections: string[] = [roleHeading]
    if (item.tools && item.tools.length > 0) {
      const toolLines = item.tools.map(
        (tool) => `- \`${redactBearerInPreview(tool.title)}\` (${tool.status})`,
      )
      sections.push(
        isZh ? `**工具调用**\n${toolLines.join("\n")}` : `**Tool Calls**\n${toolLines.join("\n")}`,
      )
    }
    if (item.text.trim()) {
      sections.push(redactBearerInPreview(item.text.trim()))
    }
    const usageLine = formatUsageSummary(item.usage)
    if (usageLine) {
      sections.push(`_${isZh ? "本轮用量" : "Turn usage"}: ${usageLine}_`)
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
  const isZh = lang.toLowerCase().startsWith("zh")
  const topIssues = report.issues.slice(0, 8)
  const topHits = report.pinpointHits.slice(0, 6)

  if (isZh) {
    const issueLines = topIssues.map(
      (issue, idx) =>
        `${idx + 1}. [${issue.priority}/${issue.gate}] ${issue.message}${issue.suggestion ? `（建议：${issue.suggestion}）` : ""}`,
    )
    const hitLines = topHits.map(
      (hit) => `- 第 ${hit.line} 行「${hit.term}」(${hit.tier})：${hit.suggestion}`,
    )
    return [
      `请根据零 LLM 机械门控检查结果，对草稿「${chapterName}」（draftId: ${draftId}）执行 Draft-first 定向返修：`,
      `- 门控结论：${report.verdict}（P0 错 ${report.summary.p0ErrorCount} / 警 ${report.summary.p0WarningCount}；P1 错 ${report.summary.p1ErrorCount} / 警 ${report.summary.p1WarningCount}；AI 腔评级：${report.metricsSummary.slopClassification}）`,
      `- 严格优先级：Consistency(P0) > Anti-AI(P1) > Quality(P2)。`,
      ...(issueLines.length > 0 ? [`\n主要问题清单：`, ...issueLines] : []),
      ...(hitLines.length > 0 ? [`\n精准定位词条：`, ...hitLines] : []),
      `\n执行要求：`,
      `1. 先调用 draft.read({ draftId: "${draftId}" }) 核对原文与 expectedSha256。`,
      `2. 优先使用 draft.patch 做局部外科修复（大面积改写时再用 chapter.write），严禁直写正式章节或绕过草稿采纳。`,
      `3. 修复后立即调用 gate.check_mechanical({ draftId: "${draftId}", detailLevel: "compact" }) 复检确认清零。`,
    ].join("\n")
  }

  const issueLines = topIssues.map(
    (issue, idx) =>
      `${idx + 1}. [${issue.priority}/${issue.gate}] ${issue.message}${issue.suggestion ? ` (Fix: ${issue.suggestion})` : ""}`,
  )
  const hitLines = topHits.map(
    (hit) => `- Line ${hit.line} "${hit.term}" (${hit.tier}): ${hit.suggestion}`,
  )
  return [
    `Please apply targeted Draft-first fixes to "${chapterName}" (draftId: ${draftId}) based on the zero-LLM mechanical gate report:`,
    `- Gate verdict: ${report.verdict} (P0 err ${report.summary.p0ErrorCount} / warn ${report.summary.p0WarningCount}; P1 err ${report.summary.p1ErrorCount} / warn ${report.summary.p1WarningCount}; slop: ${report.metricsSummary.slopClassification})`,
    `- Strict priority: Consistency(P0) > Anti-AI(P1) > Quality(P2).`,
    ...(issueLines.length > 0 ? [`\nTop Findings:`, ...issueLines] : []),
    ...(hitLines.length > 0 ? [`\nPinpoint Hits:`, ...hitLines] : []),
    `\nInstructions:`,
    `1. Call draft.read({ draftId: "${draftId}" }) to inspect the text and expectedSha256.`,
    `2. Prefer surgical draft.patch edits (or chapter.write for large rewrites); never modify formal chapters directly.`,
    `3. Re-run gate.check_mechanical({ draftId: "${draftId}", detailLevel: "compact" }) to verify PASS.`,
  ].join("\n")
}

/** Build a bilingual foreshadowing payoff pre-fill prompt (strictly pre-fill only). */
export function buildForeshadowingPayoffPrompt(
  name: string,
  description: string | undefined,
  lang: string,
): string {
  const isZh = lang.toLowerCase().startsWith("zh")
  return isZh
    ? `请在接下来的章节规划/起草中自然推进或回收伏笔「${name}」（${description || "请先调用 foreshadowing.list 核对详情"}），并确保不与正典冲突。`
    : `Please naturally advance or pay off the foreshadowing thread "${name}" (${description || "call foreshadowing.list first to verify details"}) while preserving canon consistency.`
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
  const isZh = lang.toLowerCase().startsWith("zh")
  const draftId = ctx.draftId?.trim() || null
  const chapterName = ctx.chapterName?.trim() || null
  const ch =
    typeof ctx.chapterNumber === "number" && Number.isFinite(ctx.chapterNumber) && ctx.chapterNumber > 0
      ? Math.floor(ctx.chapterNumber)
      : null
  if (isZh) {
    return [
      `请以架构槽（Architect）并行执行全局弧线与伏笔影响审计（与审校槽 [RO] 的局部正文审校并行；严禁直接改写正式正文）：`,
      ...(chapterName ? [`- 目标章节：${chapterName}`] : []),
      ...(draftId ? [`- 关联草稿 draftId：${draftId}`] : []),
      `1. 调用 review.analyze_impact、foreshadowing.list(includeDebt: true)、planning.list_storylines、planning.list_scene_beats${ch ? `({ chapterNumber: ${ch} })` : ""} 与 audit.longform_health，核对本章对后续大纲、伏笔账本和人物弧线的涟漪影响。`,
      `2. 输出精炼的「弧线/伏笔/节奏影响清单」，以便与审校槽结论合并后交回主笔槽修订。`,
    ].join("\n")
  }
  return [
    `Please run a parallel Architect arc, foreshadowing, and downstream impact audit alongside the Reviewer [RO] prose audit (never edit formal chapters):`,
    ...(chapterName ? [`- Target chapter: ${chapterName}`] : []),
    ...(draftId ? [`- Linked draftId: ${draftId}`] : []),
    `1. Call review.analyze_impact, foreshadowing.list(includeDebt: true), planning.list_storylines, planning.list_scene_beats${ch ? `({ chapterNumber: ${ch} })` : ""}, and audit.longform_health to inspect ripple effects on upcoming arcs and foreshadowing debt.`,
    `2. Output a concise arc/foreshadowing impact checklist to merge with Reviewer findings before Writer revision.`,
  ].join("\n")
}

/** Build a zero-truncation ContextPack pre-fill prompt via MCP `context.prepare_write` (`autoSend: false`). */
export function buildContextPackPreflightPrompt(params: {
  chapterNumber?: number | null
  selectedFile?: string | null
  lang: string
}): string {
  const isZh = params.lang.toLowerCase().startsWith("zh")
  const ch =
    typeof params.chapterNumber === "number" && Number.isFinite(params.chapterNumber) && params.chapterNumber > 0
      ? Math.floor(params.chapterNumber)
      : null
  const fileNote = params.selectedFile?.trim() ? redactBearerInPreview(params.selectedFile.trim()) : null
  if (isZh) {
    return [
      `请勿依赖截断的内联摘录，直接通过本地 MCP 装配零截断长篇写作上下文包（ContextPack）：`,
      `1. 先调用 context.prepare_write(${ch ? `{ targetChapter: ${ch}, retrievalMode: "local_only" }` : `{ retrievalMode: "local_only" }`}) 拉取角色状态、伏笔账本、前文窗口与正典规则，并记录返回的 prepareId。`,
      `2. 如需核对全书进度与待办队列，可补充调用 ops.workbench_overview 与 foreshadowing.list。`,
      ...(fileNote ? [`- 当前选中参考文件：${fileNote}`] : []),
      `3. 装配完成后，请先给出简要上下文核对要点（核心人物状态、必须回应的伏笔、禁写红线），待我确认后再开始正文起草。`,
    ].join("\n")
  }
  return [
    `Do not rely on truncated inline excerpts; assemble a full zero-truncation ContextPack via local MCP:`,
    `1. Call context.prepare_write(${ch ? `{ targetChapter: ${ch}, retrievalMode: "local_only" }` : `{ retrievalMode: "local_only" }`}) to load character states, foreshadowing ledger, prior chapters, and canon rules, and note the returned prepareId.`,
    `2. Optionally call ops.workbench_overview and foreshadowing.list for book-wide status.`,
    ...(fileNote ? [`- Currently selected reference file: ${fileNote}`] : []),
    `3. Summarize the loaded context (key character states, active foreshadowing obligations, canon guardrails) and wait for my confirmation before drafting.`,
  ].join("\n")
}

/** Build a zero-API-key post-adoption snapshot extraction pre-fill prompt (`autoSend: false`). */
export function buildZeroKeySnapshotExtractionPrompt(params: {
  formalChapterPath: string
  chapterNumber?: number | null
  lang: string
}): string {
  const isZh = params.lang.toLowerCase().startsWith("zh")
  const ch =
    typeof params.chapterNumber === "number" && Number.isFinite(params.chapterNumber) && params.chapterNumber > 0
      ? Math.floor(params.chapterNumber)
      : null
  const safePath = redactBearerInPreview(params.formalChapterPath.trim())
  const baseName = getFileName(safePath).replace(/[\\/]/g, "").trim()
  const chapterSelector = baseName || (ch ? String(ch) : "")
  const chapterArg = chapterSelector ? `({ chapter: ${JSON.stringify(chapterSelector)} })` : ""
  if (isZh) {
    return [
      `当前项目运行于「零 API Key 纯订阅」模式，刚采纳的正式章节需要完成记忆快照闭环（严禁修改正文）：`,
      `- 已采纳正式章节：${safePath}${ch ? `（第 ${ch} 章）` : ""}`,
      `1. 请以只读方式读取该正式章节正文（优先 chapter.read${chapterArg}）。`,
      `2. 提取结构化章节记忆快照（包含 chapterNumber、summary、characters 状态变化、foreshadowing 埋设/回收、timeline 事件与 worldFacts），仅输出标准 \`\`\`json 代码块以便我在 Niko Buddy「快照预览入库」弹窗中核对后一键提交（严禁直接写正文或未授权文件）。`,
    ].join("\n")
  }
  return [
    `This workspace runs in zero-API-key mode; please close the memory loop for the newly adopted chapter (never edit chapter prose):`,
    `- Adopted formal chapter: ${safePath}${ch ? ` (Chapter ${ch})` : ""}`,
    `1. Read the formal chapter read-only (prefer chapter.read${chapterArg}).`,
    `2. Extract a structured ChapterSnapshot (chapterNumber, summary, character updates, foreshadowing planted/resolved, timeline events, worldFacts) and output ONLY a standard \`\`\`json block so I can verify and 1-click commit in Niko Buddy's Snapshot Ingest dialog (never modify chapter files directly).`,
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
  const isZh = params.lang.toLowerCase().startsWith("zh")
  const prevSid = params.previousSessionId?.trim() || null
  const prepareId = params.lastPrepareId?.trim() || null
  const chapterHint = params.lastChapterHint?.trim() || null
  const summary = params.inMemorySummary?.trim()
    ? redactBearerInPreview(params.inMemorySummary.trim()).slice(0, 1200)
    : null
  if (isZh) {
    const lines = [
      `当前处于「${params.slot}」槽位续聊恢复模式（旧会话无法通过 session/load 直接重连，请从项目真源恢复上下文，严禁直接写正式正文）：`,
      ...(prevSid ? [`- 上次会话 ID：${prevSid}`] : []),
      ...(chapterHint ? [`- 上次焦点章节：${redactBearerInPreview(chapterHint)}`] : []),
      ...(prepareId ? [`- 上次上下文包 prepareId：${prepareId}`] : []),
      `1. 请先只读调用 ops.workbench_overview 与 draft.list 核对当前最新草稿与门控状态${params.slot === "writer" ? "，并按需调用 context.prepare_write 恢复完整上下文包" : ""}。`,
      `2. 确认当前进度后，向我汇报恢复结果并等待下一步指令。`,
    ]
    if (summary) {
      lines.push(`\n--- 断线前脱敏进度摘要 ---\n${summary}\n--- 摘要结束 ---`)
    }
    return lines.join("\n")
  }
  const lines = [
    `Continuing in the "${params.slot}" slot via zero-loss workspace recovery (prior session could not be resumed via session/load; strictly respect Draft-first rules):`,
    ...(prevSid ? [`- Previous sessionId: ${prevSid}`] : []),
    ...(chapterHint ? [`- Last chapter focus: ${redactBearerInPreview(chapterHint)}`] : []),
    ...(prepareId ? [`- Last prepareId: ${prepareId}`] : []),
    `1. Call ops.workbench_overview and draft.list read-only to inspect pending drafts and gate state${params.slot === "writer" ? ", and call context.prepare_write if resuming drafting" : ""}.`,
    `2. Summarize recovered state and wait for my next instruction.`,
  ]
  if (summary) {
    lines.push(`\n--- Redacted Pre-Disconnect Summary ---\n${summary}\n--- End Summary ---`)
  }
  return lines.join("\n")
}

/** Build a targeted Draft-first revision prompt from a three-track review scorecard (`autoSend: false`). */
export function buildScorecardRevisionPrompt(
  snapshot: {
    draftId: string
    chapterName: string
    decisionGates: DeepChapterDecisionGates
  },
  lang: string,
): string {
  const isZh = lang.toLowerCase().startsWith("zh")
  const p0Items = snapshot.decisionGates.consistency.repair_suggestions ?? []
  const p1Items = snapshot.decisionGates.anti_ai.repair_suggestions ?? []
  const p2Items = snapshot.decisionGates.quality.repair_suggestions ?? []
  const sections: string[] = []
  if (p0Items.length > 0) {
    sections.push(
      `${isZh ? "[P0 一致性阻断项（最高优先级）]" : "[P0 Consistency Blockers (Highest Priority)]"}\n${p0Items
        .slice(0, 6)
        .map((item, idx) => `${idx + 1}. ${item}`)
        .join("\n")}`,
    )
  }
  if (p1Items.length > 0) {
    sections.push(
      `${isZh ? "[P1 反 AI 味阻断项]" : "[P1 Anti-AI Blockers]"}\n${p1Items
        .slice(0, 6)
        .map((item, idx) => `${idx + 1}. ${item}`)
        .join("\n")}`,
    )
  }
  if (p2Items.length > 0) {
    sections.push(
      `${isZh ? "[P2 文学质量改进项]" : "[P2 Quality Improvements]"}\n${p2Items
        .slice(0, 6)
        .map((item, idx) => `${idx + 1}. ${item}`)
        .join("\n")}`,
    )
  }

  if (isZh) {
    return [
      `请按三轨审校记分卡（Consistency(P0) > Anti-AI(P1) > Quality(P2)）对草稿「${snapshot.chapterName}」（draftId: ${snapshot.draftId}）执行 Draft-first 定向返修：`,
      `- 当前门控：P0=${snapshot.decisionGates.consistency.verdict} · P1=${snapshot.decisionGates.anti_ai.verdict} · P2=${snapshot.decisionGates.quality.verdict} · 综合=${snapshot.decisionGates.overall}`,
      ...(sections.length > 0 ? [`\n${sections.join("\n\n")}`] : []),
      `\n执行要求：先调用 draft.read({ draftId: "${snapshot.draftId}" }) 核对 expectedSha256，使用 draft.patch 外科修复后运行 gate.check_mechanical，再交还独立审校槽 [RO] 复评。`,
    ].join("\n")
  }
  return [
    `Apply targeted Draft-first fixes to "${snapshot.chapterName}" (draftId: ${snapshot.draftId}) based on the Three-Track Review Scorecard (Consistency(P0) > Anti-AI(P1) > Quality(P2)):`,
    `- Current gates: P0=${snapshot.decisionGates.consistency.verdict} · P1=${snapshot.decisionGates.anti_ai.verdict} · P2=${snapshot.decisionGates.quality.verdict} · Overall=${snapshot.decisionGates.overall}`,
    ...(sections.length > 0 ? [`\n${sections.join("\n\n")}`] : []),
    `\nInstructions: Call draft.read({ draftId: "${snapshot.draftId}" }) for expectedSha256, apply surgical draft.patch edits, verify via gate.check_mechanical, then hand back to Reviewer [RO].`,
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
  const isEn = params.lang?.toLowerCase().startsWith("en")
  const safeWorkspace = redactBearerInPreview(params.workspacePath.trim()) || "<workspace-path>"
  const safeSid = params.sessionId ? redactBearerInPreview(params.sessionId.trim()) : null
  const safePrepareId = params.lastPrepareId ? redactBearerInPreview(params.lastPrepareId.trim()) : null
  const quotedWs = safeWorkspace.includes(" ") ? `"${safeWorkspace}"` : safeWorkspace

  if (isEn) {
    const lines = [
      "## Niko Buddy -> Native Antigravity (Scheme B) Handoff",
      `- Workspace: \`${safeWorkspace}\``,
      `- Active Slot: \`${params.activeSlot}\``,
      ...(params.chapterHint ? [`- Target Chapter: Chapter ${params.chapterHint}`] : []),
      ...(safeSid ? [`- Previous ACP sessionId: \`${safeSid}\``] : []),
      ...(safePrepareId ? [`- Latest context prepareId: \`${safePrepareId}\``] : []),
      "- Launch Command:",
      "```bash",
      `cd ${quotedWs} && agy`,
      "```",
      "- Next Step: Run `workflow.next`, reuse `context.prepare_write(prepareId)` if valid, keep Draft-first (`chapter.write` / `draft.patch`), and route reviews through `niko-buddy-reviewer` (`draft.record_review`).",
      "- Parallel Scale-Out (>3 slots): Use native `/swarm` in `agy` with `niko-buddy-writer` (drafting) + `niko-buddy-reviewer` (independent read-only audit -> `draft.record_review`) to fan out multi-chapter runs while preserving Draft-first.",
    ]
    return redactBearerInPreview(lines.join("\n"))
  }

  const lines = [
    "## Niko Buddy -> 原生 Antigravity（方案 B）无缝交接简报",
    `- 小说工作区：\`${safeWorkspace}\``,
    `- 当前角色槽位：\`${params.activeSlot}\``,
    ...(params.chapterHint ? [`- 目标章节：第 ${params.chapterHint} 章`] : []),
    ...(safeSid ? [`- 上次 ACP sessionId：\`${safeSid}\``] : []),
    ...(safePrepareId ? [`- 最近 ContextPack prepareId：\`${safePrepareId}\``] : []),
    "- 原生 CLI 启动命令：",
    "```bash",
    `cd ${quotedWs} && agy`,
    "```",
    "- 续作指引：进入后先调用 `workflow.next`，优先复用 `context.prepare_write(prepareId)`，严格遵守 Draft-first（仅走 `chapter.write` / `draft.patch`），审校交由 `niko-buddy-reviewer` 写入 `draft.record_review`。",
    "- 超 3 槽位并行扩展：如需多章/多维并发，可在原生 `agy` 中启用 `/swarm`，将 `niko-buddy-writer`（起草）与 `niko-buddy-reviewer`（独立只读审校并回写 `draft.record_review`）分片协同，全程严守 Draft-first。",
  ]
  return redactBearerInPreview(lines.join("\n"))
}

/** 方案 B 可选高级加固：原生 Antigravity `PreToolUse` Draft-first 机械拦截钩子参考配置。 */
export const SCHEME_B_DRAFT_FIRST_PRETOOL_HOOK_SNIPPET = JSON.stringify(
  {
    hooks: {
      PreToolUse: [
        {
          matcher: "write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content|run_command|Bash|Write|Edit",
          command:
            "node -e \"const p=require('path').posix,d=JSON.parse(require('fs').readFileSync(0,'utf8')||'{}'),inp=d.tool_input||d.input||{},vals=[];(function w(v){if(typeof v==='string')vals.push(v);else if(Array.isArray(v))v.forEach(w);else if(v&&typeof v==='object')Object.values(v).forEach(w);})(inp);const dec=s=>{let r=s;for(let i=0;i<2;i++)r=r.replace(/(?:%[0-9a-f]{2})+/gi,m=>{try{return decodeURIComponent(m);}catch{return m;}});return r;};const safe=/(?:^|\\/)(?:\\.qm-drafts|\\.novel\\/drafts|wiki\\/drafts)\\//i,re=/(?:^|\\/)(?:\\.novel\\/(?!drafts\\/)|chapters\\/|manuscripts?\\/|正文\\/|章节\\/|canon\\/|正典\\/|定稿\\/|wiki\\/(?!drafts\\/)|qm\\/(?!raw\\/)|\\.niko-buddy\\/)/i,ch=/(?:^|\\/)(?:第[0-9一二三四五六七八九十百千零〇两]+章[^/]*\\.md|ch(?:apter)?[_-]?\\d+[^/]*\\.md)\\//i;const hit=vals.some(raw=>dec(raw).split(String.fromCharCode(92)).join('/').replace(/[\\x22\\x27\\x60]/g,' ').split(/[\\s;&|<>()=,]+/).some(tok=>{if(!tok)return false;const f=tok.replace(/^file:\\/+/i,'');const ci=f.indexOf(':',2);const norm=p.normalize(ci>0?f.slice(0,ci):f);const s=norm.endsWith('/')?norm:norm+'/';return !safe.test(s)&&(re.test(s)||ch.test(s));}));if(hit){console.log(JSON.stringify({decision:'deny',reason:'Draft-first guard: direct writes to formal chapters, wiki, or .novel/** (outside .novel/drafts) are blocked. Use Niko Buddy MCP chapter.write/draft.patch.'}));}\"",
        },
      ],
    },
  },
  null,
  2,
)
