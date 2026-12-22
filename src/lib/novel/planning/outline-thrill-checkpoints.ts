/**
 * Quality Foundation v1 / FR-S1: outline thril structure soft-gate.
 * Source: .workflow/harvest-staging/outline-thrill-checkpoints.md (5 checks).
 * Soft-gate only — does not replace Consistency. FIX-1 conflict is flagged and
 * cannot be treated as a literary “pass”.
 *
 * 大纲层改造（2026-10-28）：本文件同时是 thril 结构要求的单一口径——
 * `buildThrillOutlinePromptBlock` 把同一组检查点写成给大纲模型的硬要求，
 * 评估（`evaluateOutlineThrillCheckpoints`）与提示词共用 THRILL_CHECKPOINT_*，
 * 不再另建平行清单。
 */

import type { NovelReviewResult } from "../review/review-adapter"
import {
  THRILL_CHECKPOINT_LABELS,
  THRILL_CHECKPOINT_ORDER,
  evaluateOutlineThrillCheckpoints,
  type EvaluateThrillOptions,
  type ThrillCheckResult,
  type ThrillCheckStatus,
  type ThrillCheckpointId,
} from "./outline-thrill-eval"

export { THRILL_CHECKPOINT_LABELS, THRILL_CHECKPOINT_ORDER }
export type { EvaluateThrillOptions, ThrillCheckResult, ThrillCheckStatus, ThrillCheckpointId }

/** 单章 thril 审计结果（大纲层整本扫）。 */
export interface OutlineThrillChapterAudit {
  chapterNumber: number
  title: string
  results: ThrillCheckResult[]
  /** 未通过的检查点 id（fix1 失败也会出现在这里）。 */
  gaps: ThrillCheckpointId[]
}

/**
 * 按章切分大纲正文（纯函数，零 I/O）：支持 `### 第12章 标题`、`## 第12章`、
 * `**第12章**` 等常见章头。无法识别章头时返回整段作为单章（chapterNumber=0）。
 */
export function splitOutlineIntoChapters(
  outlineText: string,
): Array<{ chapterNumber: number; title: string; text: string }> {
  const text = (outlineText ?? "").trim()
  if (!text) return []
  const headerRe = /^(?:#{1,6}\s*|\*\*\s*)?第\s*(\d+)\s*章[:：\s]*(.*)$/
  const lines = text.split(/\r?\n/)
  const chapters: Array<{ chapterNumber: number; title: string; text: string }> = []
  let current: { chapterNumber: number; title: string; text: string } | null = null
  for (const line of lines) {
    const match = line.trim().replace(/\*\*$/, "").match(headerRe)
    if (match) {
      if (current) chapters.push(current)
      current = {
        chapterNumber: Number.parseInt(match[1]!, 10),
        title: match[2]!.replace(/\*\*$/, "").trim(),
        text: line,
      }
    } else if (current) {
      current.text += `\n${line}`
    }
  }
  if (current) chapters.push(current)
  if (chapters.length === 0) {
    return [{ chapterNumber: 0, title: "", text }]
  }
  return chapters
}

/**
 * 整本大纲 thril 结构审计（纯函数，零 I/O）：逐章跑同一套检查点，
 * 输出每章缺口与全书汇总。用于「大纲层改造」前后对比与选题。
 */
export function auditOutlineThrillByChapter(outlineText: string): {
  chapters: OutlineThrillChapterAudit[]
  /** 检查点 → 未通过章数。 */
  missingTally: Partial<Record<ThrillCheckpointId, number>>
  /** 全部检查点都过的章数。 */
  fullPassCount: number
  /** 每章平均通过数（0-5）。 */
  averagePassPerChapter: number
} {
  const chapters = splitOutlineIntoChapters(outlineText).map((chapter) => {
    const results = evaluateOutlineThrillCheckpoints(chapter.text)
    return {
      chapterNumber: chapter.chapterNumber,
      title: chapter.title,
      results,
      gaps: results.filter((r) => r.status !== "pass").map((r) => r.id),
    }
  })
  const missingTally: Partial<Record<ThrillCheckpointId, number>> = {}
  for (const chapter of chapters) {
    for (const id of chapter.gaps) missingTally[id] = (missingTally[id] ?? 0) + 1
  }
  const fullPassCount = chapters.filter((c) => c.gaps.length === 0).length
  const totalPass = chapters.reduce(
    (sum, c) => sum + c.results.filter((r) => r.status === "pass").length,
    0,
  )
  return {
    chapters,
    missingTally,
    fullPassCount,
    averagePassPerChapter: chapters.length === 0 ? 0 : totalPass / chapters.length,
  }
}

/**
 * 大纲层 thril 硬要求（写给大纲/章纲生成模型的提示块）。
 *
 * 与评估器共用同一组检查点与标签：模型被要求写出的，正是后续软门会检查的，
 * 避免「大纲按另一套标准写、审查按这一套扣分」。
 *
 * @param options.chapterNumber 可选章号，写入标题便于模型逐章落位
 * @param options.includeFix1 是否包含 FIX-1 禁提前揭穿（默认包含）
 */
export function buildThrillOutlinePromptBlock(options: {
  chapterNumber?: number | null
  includeFix1?: boolean
} = {}): string {
  const includeFix1 = options.includeFix1 !== false
  const chapterNumber = options.chapterNumber
  const title =
    chapterNumber != null && Number.isFinite(chapterNumber)
      ? `【thril 结构硬要求 — 第${Math.trunc(chapterNumber)}章】`
      : "【thril 结构硬要求】"
  const structural: ThrillCheckpointId[] = [
    "crisis_info_early",
    "pressure_release",
    "protagonist_agency",
    "chapter_end_hook",
  ]
  const lines: string[] = [
    title,
    "以下四条必须在大纲/章纲里写出可指认的具体内容，不能只写“有冲突”“有反转”这类空话：",
  ]
  for (const id of structural) {
    lines.push(`- ${THRILL_CHECKPOINT_LABELS[id]}（${id}）`)
  }
  lines.push(
    "- 压迫→释放至少要有一条可指认的链条：谁施压、主角付出什么代价、在哪里释放。",
    "- 主角必须是推动局面的能动方，不能全程旁观或被救。",
    "- 章末钩要给出下一阶段的具体期待，不得只写“留下悬念”。",
  )
  if (includeFix1) {
    lines.push(
      `- ${THRILL_CHECKPOINT_LABELS.fix1_no_conflict}（fix1_no_conflict）：禁止提前揭露 Offer、最终存活者、机制名或“真相是”。`,
    )
  }
  return lines.join("\n")
}

/**
 * 大纲生成提示的 thril 段（中文口径，供 outline-generation / 章纲模板复用）。
 *
 * 与 `buildThrillOutlinePromptBlock` 同一来源，仅多一层「章节细纲」落位措辞。
 */
export function buildThrillChapterOutlinePromptBlock(chapterNumber?: number | null): string {
  return [
    buildThrillOutlinePromptBlock({ chapterNumber }),
    "",
    "落位要求（章节细纲）：",
    "- 「爽点设计」必须写出：本章核心爽点、铺垫、兼现方式、兼点后的新压力。",
    "- 「章尾钩子」必须写出：结尾落点、悬念或反转、下一章期待。",
    "- 若本章确实不设大爽点，必须写明“微爽点/期待点”具体是什么，不得留空。",
  ].join("\n")
}

export function summarizeThrillSoftGate(results: ThrillCheckResult[]): {
  passCount: number
  failCount: number
  unknownCount: number
  fix1Blocked: boolean
  allStructuralOk: boolean
} {
  const passCount = results.filter((r) => r.status === "pass").length
  const failCount = results.filter((r) => r.status === "fail").length
  const unknownCount = results.filter((r) => r.status === "unknown").length
  const fix1Blocked = results.some((r) => r.id === "fix1_no_conflict" && r.status === "fail")
  const structural = results.filter((r) => r.id !== "fix1_no_conflict")
  const allStructuralOk = structural.length > 0 && structural.every((r) => r.status === "pass")
  return { passCount, failCount, unknownCount, fix1Blocked, allStructuralOk }
}

/**
 * Soft-gate report for thinking UI. Never hard-stops generation by itself.
 * FIX-1 fail is called out as non-ackable literary constraint.
 */
export function formatThrillSoftGateThinking(results: ThrillCheckResult[]): string {
  const sum = summarizeThrillSoftGate(results)
  const lines = [
    "大纲 thril 结构软门（不替代 Consistency；可继续生成，但请人工确认）：",
    ...results.map((r) => {
      const mark = r.status === "pass" ? "✓" : r.status === "fail" ? "✗" : "?"
      const hard = r.hardLiteraryConstraint && r.status === "fail" ? " [FIX-1 硬约束，不可用 thril 勾选绕过]" : ""
      return `- [${mark}] ${r.label}${r.evidence ? ` — ${r.evidence}` : ""}${hard}`
    }),
    "",
    `汇总：pass=${sum.passCount} fail=${sum.failCount} unknown=${sum.unknownCount}`
      + (sum.fix1Blocked ? "；存在 FIX-1 冲突提示" : ""),
    "继续生成 = 隐式 acknowledge 结构软门（非静默跳过）。",
  ]
  return lines.join("\n")
}

/**
 * Map to NovelReviewResult. Structural fails → warning; FIX-1 fail → warning
 * with type that Track B polish must not treat as clearable literary pass.
 * Soft-gate never emits severity error (process gate, not Track A).
 */
export function thrillResultsToReviewResults(
  results: ThrillCheckResult[],
  chapter?: number,
): NovelReviewResult[] {
  return results
    .filter((r) => r.status !== "pass")
    .map((r) => {
      const isFix1 = r.id === "fix1_no_conflict"
      return {
        severity: "warning" as const,
        type: isFix1 ? "outline_thrill_fix1" : "outline_thrill_soft_gate",
        message: r.label,
        evidence: r.evidence ?? r.status,
        relatedMemory: "outline",
        suggestion: isFix1
          ? "FIX-1：勿提前揭露 Offer/最终存活等机制名；修正大纲后再写。不可用 thril 软勾选绕过。"
          : "建议在开写前补强章纲结构；软门可继续，但不等于文学过关。",
        continuityMeta: {
          subtype: r.id,
          ref: `outline-thrill:${r.id}`,
          chapter: chapter ?? 0,
        },
      }
    })
}

/** Full preflight: evaluate + thinking string + review results. */
export function runOutlineThrillSoftGate(
  outlineText: string,
  chapter?: number,
): {
  results: ThrillCheckResult[]
  thinking: string
  reviewResults: NovelReviewResult[]
  summary: ReturnType<typeof summarizeThrillSoftGate>
} {
  const results = evaluateOutlineThrillCheckpoints(outlineText)
  return {
    results,
    thinking: formatThrillSoftGateThinking(results),
    reviewResults: thrillResultsToReviewResults(results, chapter),
    summary: summarizeThrillSoftGate(results),
  }
}

/**
 * Runtime preflight status for UI / measurement logs.
 * Soft-gate never hard-blocks generation; FIX-1 fail is non-ackable as literary pass.
 */
export interface OutlineThrillSoftGateRuntimeStatus {
  enabled: boolean
  chapterKey: string
  acknowledged: boolean
  fix1Blocked: boolean
  allStructuralOk: boolean
  passCount: number
  failCount: number
  unknownCount: number
  /** True when generation may continue (always true unless caller treats FIX-1 as hard stop). */
  mayContinueGeneration: true
  /** Explicit product rule: thril soft-gate is not Track A. */
  productHardGate: false
  results: ThrillCheckResult[]
  thinking: string
}

export function getOutlineThrillSoftGateRuntimeStatus(options: {
  outlineText?: string
  chapter?: number | null
  enabled?: boolean
  ackMap?: Record<string, boolean> | null
}): OutlineThrillSoftGateRuntimeStatus {
  const enabled = options.enabled !== false
  const chapterKey = thrilAckChapterKey(options.chapter)
  if (!enabled) {
    return {
      enabled: false,
      chapterKey,
      acknowledged: false,
      fix1Blocked: false,
      allStructuralOk: true,
      passCount: 0,
      failCount: 0,
      unknownCount: 0,
      mayContinueGeneration: true,
      productHardGate: false,
      results: [],
      thinking: "大纲 thril 软门已关闭（novelConfig.outlineThrillSoftGateEnabled=false）。",
    }
  }
  const results = evaluateOutlineThrillCheckpoints(options.outlineText ?? "")
  const summary = summarizeThrillSoftGate(results)
  const acknowledged = isThrillSoftGateAcknowledged(options.ackMap, options.chapter)
  return {
    enabled: true,
    chapterKey,
    acknowledged,
    fix1Blocked: summary.fix1Blocked,
    allStructuralOk: summary.allStructuralOk,
    passCount: summary.passCount,
    failCount: summary.failCount,
    unknownCount: summary.unknownCount,
    mayContinueGeneration: true,
    productHardGate: false,
    results,
    thinking: formatThrillSoftGateThinkingWithAck(results, acknowledged),
  }
}

/** Chapter key for thril soft-gate acknowledge map (0 = unknown chapter). */
export function thrilAckChapterKey(chapter?: number | null): string {
  if (chapter == null || !Number.isFinite(chapter)) return "0"
  return String(Math.trunc(chapter))
}

/** True when user explicitly acknowledged soft-gate for this chapter (not FIX-1 bypass). */
export function isThrillSoftGateAcknowledged(
  ackMap: Record<string, boolean> | null | undefined,
  chapter?: number | null,
): boolean {
  if (!ackMap) return false
  return ackMap[thrilAckChapterKey(chapter)] === true
}

/** Immutable set/clear of chapter acknowledge flags. */
export function setThrillSoftGateAcknowledged(
  ackMap: Record<string, boolean> | null | undefined,
  chapter: number | null | undefined,
  acknowledged: boolean,
): Record<string, boolean> {
  const key = thrilAckChapterKey(chapter)
  const next = { ...(ackMap ?? {}) }
  if (acknowledged) next[key] = true
  else delete next[key]
  return next
}

/**
 * Annotate thinking when soft-gate has / needs explicit acknowledge.
 * FIX-1 fail is never cleared by acknowledge.
 */
export function formatThrillSoftGateThinkingWithAck(
  results: ThrillCheckResult[],
  acknowledged: boolean,
): string {
  const base = formatThrillSoftGateThinking(results)
  const sum = summarizeThrillSoftGate(results)
  if (sum.fix1Blocked) {
    return [
      base,
      "",
      "【FIX-1】检测到延迟揭露冲突提示：即使已点「确认 thril 软门」，也不可视为结构/文学过关；请改大纲后再写。",
    ].join("\n")
  }
  if (acknowledged) {
    return [
      base,
      "",
      "【已确认】用户已对本分章显式确认 thril 软门（结构提示仍保留在审查列表；非 Track A 硬门）。",
    ].join("\n")
  }
  return [
    base,
    "",
    "【待确认】可在审查中心点击「确认 thril 软门」后再生成；若直接继续生成，仍视为隐式确认（非静默跳过）。",
  ].join("\n")
}
