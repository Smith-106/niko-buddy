// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * pre-chapter-simulation-card.ts — Wave C 战前 X 光推演卡（自动关联本章 simulation 排雷卡与节奏提示）。
 *
 * 严格只读、零 LLM：读取 `.niko-buddy/simulations/` 框架与最新推演报告，
 * 匹配目标章节节点及显式 `minefields` / `rhythmHints`，降级安全返回 null。
 */

import { logger, toErrorMessage } from "@/lib/utils"
import { loadFrameworks, loadSimulationResults } from "../story-simulation/framework-store"
import type { SimulationReport, StoryFramework, StoryNode } from "../story-simulation/types"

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

function titleMentionsChapter(title: string | undefined, targetChapter: number): boolean {
  if (!title) return false
  const re = new RegExp(`第\\s*0*${targetChapter}\\s*章`)
  return re.test(title)
}

function findMatchedNode(framework: StoryFramework, targetChapter: number | undefined): StoryNode | undefined {
  if (targetChapter === undefined || targetChapter < 1) return undefined
  return (
    framework.nodes.find((n) => titleMentionsChapter(n.title, targetChapter))
    ?? framework.nodes.find((n) => n.index === targetChapter)
  )
}

function frameworkMatchesChapter(framework: StoryFramework, targetChapter: number | undefined): boolean {
  if (targetChapter === undefined || targetChapter < 1) return false
  if (titleMentionsChapter(framework.title, targetChapter)) return true
  if (titleMentionsChapter(framework.shortTitle, targetChapter)) return true
  return findMatchedNode(framework, targetChapter) !== undefined
}

/** 从单个 StoryFramework 与可选推演报告中提取战前 X 光排雷卡（纯函数、零 I/O）。 */
function extractMinefieldsAndPacingFromFramework(
  framework: StoryFramework,
  latestReport?: SimulationReport | null,
  targetChapter?: number,
): PreChapterSimulationCard | null {
  const matchedNode = findMatchedNode(framework, targetChapter)
  const minefields = dedupeTrimmed(framework.minefields ?? [])
  const rhythmHints = dedupeTrimmed(framework.rhythmHints ?? [])
  const riskSignalsRaw: string[] = []

  if (matchedNode?.coreConflict?.trim()) {
    riskSignalsRaw.push(`核心冲突：${matchedNode.coreConflict.trim()}`)
  }
  if (matchedNode?.causeFromPrev?.trim()) {
    riskSignalsRaw.push(`前因承接：${matchedNode.causeFromPrev.trim()}`)
  }
  if (latestReport) {
    for (const branch of latestReport.branches) {
      if (branch.cons?.trim()) {
        riskSignalsRaw.push(`分支风险(${branch.title})：${branch.cons.trim()}`)
      }
    }
    for (const ca of latestReport.characterAnalyses) {
      if (ca.consistencyScore < 70) {
        riskSignalsRaw.push(`角色一致性预警：${ca.name}(${ca.consistencyScore})`)
      }
    }
  }
  const riskSignals = dedupeTrimmed(riskSignalsRaw)
  const recommendationSummary = sanitizeCardText(latestReport?.recommendation) || undefined

  if (minefields.length === 0 && rhythmHints.length === 0 && riskSignals.length === 0 && !recommendationSummary) {
    return null
  }
  return {
    frameworkId: framework.id,
    frameworkTitle: framework.title,
    ...(targetChapter !== undefined ? { chapterNumber: targetChapter } : {}),
    ...(matchedNode?.title ? { matchedNodeTitle: matchedNode.title } : {}),
    minefields,
    rhythmHints,
    riskSignals,
    ...(recommendationSummary ? { recommendationSummary: recommendationSummary.slice(0, 300) } : {}),
  }
}

/** 只读加载项目内最匹配目标章节的战前 X 光推演卡（异常降级返回 null）。 */
export async function resolvePreChapterSimulationCard(
  projectPath: string,
  targetChapter: number | undefined,
): Promise<PreChapterSimulationCard | null> {
  if (!projectPath || !projectPath.trim()) return null
  try {
    const frameworks = await loadFrameworks(projectPath)
    if (frameworks.length === 0) return null
    const matched =
      frameworks.find((fw) => frameworkMatchesChapter(fw, targetChapter))
      ?? frameworks.find((fw) => (fw.minefields?.length ?? 0) > 0 || (fw.rhythmHints?.length ?? 0) > 0)
    if (!matched) return null
    const results = await loadSimulationResults(projectPath, matched.id).catch((err) => {
      logger.warn("PreChapterSimulationCard", "loadSimulationResults failed", {
        frameworkId: matched.id,
        error: toErrorMessage(err),
      })
      return []
    })
    return extractMinefieldsAndPacingFromFramework(matched, results[0]?.report ?? null, targetChapter)
  } catch (err) {
    logger.warn("PreChapterSimulationCard", "resolvePreChapterSimulationCard failed", {
      error: toErrorMessage(err),
    })
    return null
  }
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
