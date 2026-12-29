// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * pre-chapter-simulation-card.ts — Wave C 战前 X 光推演卡类型与格式化纯函数。
 *
 * story-simulation 存储模块已退场，resolvePreChapterSimulationCard 安全降级返回 null；
 * formatSimulationCardPromptSection 保留零 I/O 纯函数格式化能力。
 */

export interface PreChapterSimulationCard {
  frameworkId: string
  frameworkTitle: string
  chapterNumber?: number
  matchedNodeTitle?: string
  minefields: string[]
  rhythmHints: string[]
  riskSignals: string[]
  recommendationSummary?: string
}

const MAX_LIST_ITEMS = 12
const PUNCTUATION_ONLY_RE = /^[\s\p{P}\p{S}]+$/u
const BARE_PLACEHOLDER_RE = /^(?:无|暂无|无特别|略|空|待定|待补充|none|n\/a|na|null|undefined|todo|tbd)$/i

function sanitizeCardText(raw: string | undefined): string {
  if (typeof raw !== "string") return ""
  const trimmed = raw.trim()
  if (!trimmed) return ""
  if (PUNCTUATION_ONLY_RE.test(trimmed)) return ""
  if (BARE_PLACEHOLDER_RE.test(trimmed)) return ""
  return trimmed
}

function dedupeTrimmed(items: readonly string[], limit = MAX_LIST_ITEMS): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of items) {
    const trimmed = sanitizeCardText(raw)
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
    if (out.length >= limit) break
  }
  return out
}

/** story-simulation 已退场，安全降级返回 null。 */
export async function resolvePreChapterSimulationCard(
  _projectPath: string,
  _targetChapter: number | undefined,
): Promise<PreChapterSimulationCard | null> {
  return null
}

/** 将战前排雷卡格式化为紧凑 Markdown 提示段；null 或所有字段均为占位/空串时返回空串。 */
export function formatSimulationCardPromptSection(card: PreChapterSimulationCard | null): string {
  if (!card) return ""
  const minefields = dedupeTrimmed(card.minefields ?? [])
  const rhythmHints = dedupeTrimmed(card.rhythmHints ?? [])
  const riskSignals = dedupeTrimmed(card.riskSignals ?? [])
  const recommendation = sanitizeCardText(card.recommendationSummary)
  if (minefields.length === 0 && rhythmHints.length === 0 && riskSignals.length === 0 && !recommendation) {
    return ""
  }
  const lines: string[] = [
    `来源框架：${card.frameworkTitle}${card.matchedNodeTitle ? `（节点：${card.matchedNodeTitle}）` : ""}`,
  ]
  if (minefields.length > 0) {
    lines.push(`雷区清单：${minefields.map((m) => `【避雷】${m}`).join("；")}`)
  }
  if (rhythmHints.length > 0) {
    lines.push(`节奏提示：${rhythmHints.join("；")}`)
  }
  if (riskSignals.length > 0) {
    lines.push(`推演风险信号：${riskSignals.join("；")}`)
  }
  if (recommendation) {
    lines.push(`推演建议：${recommendation}`)
  }
  return lines.join("\n")
}
