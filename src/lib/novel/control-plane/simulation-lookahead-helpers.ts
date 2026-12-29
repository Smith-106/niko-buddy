// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * simulation-lookahead-helpers.ts — Wave D 超前造卡节流检测（纯函数、零 I/O）。
 *
 * 当现有作战卡/推演框架领先最新正式章的章数超过阈值（默认 10 章）时，
 * 返回 `lookaheadSaturated = true`，建议暂停超前造卡、把算力集中到当前正文写审。
 */

export interface StoryFrameworkNodeLike {
  readonly index?: number
  readonly title?: string
}

export interface StoryFramework {
  readonly id?: string
  readonly title?: string
  readonly shortTitle?: string
  readonly nodes?: readonly StoryFrameworkNodeLike[]
}

export const DEFAULT_SIMULATION_LOOKAHEAD_THRESHOLD = 10

export interface SimulationLookaheadStatus {
  latestFormalChapter: number
  maxSimulationCardChapter: number | null
  simulationCardCount: number
  leadChapters: number
  threshold: number
  lookaheadSaturated: boolean
  warning: string | null
}

const ARABIC_CHAPTER_PATTERNS: readonly RegExp[] = [
  /第\s*0*(\d{1,5})\s*章/g,
  /\bchapter[-_\s]*0*(\d{1,5})\b/gi,
  /\bch[-_\s]*0*(\d{1,5})\b/gi,
]

function extractArabicChapterNumbers(text: string | undefined): number[] {
  if (!text) return []
  const out: number[] = []
  for (const baseRe of ARABIC_CHAPTER_PATTERNS) {
    const re = new RegExp(baseRe.source, baseRe.flags)
    for (const match of text.matchAll(re)) {
      const n = Number(match[1])
      if (Number.isInteger(n) && n >= 1 && n <= 100_000) out.push(n)
    }
  }
  return out
}

/** 从推演/作战卡列表中提取领先最远的章节号（纯函数）。 */
function extractSimulationCardMaxChapter(
  frameworks: readonly StoryFramework[],
): number | null {
  let maxExplicit = 0
  let maxNodeIndex = 0

  for (const fw of frameworks) {
    for (const n of [
      ...extractArabicChapterNumbers(fw.title),
      ...extractArabicChapterNumbers(fw.shortTitle),
      ...extractArabicChapterNumbers(fw.id),
    ]) {
      if (n > maxExplicit) maxExplicit = n
    }
    for (const node of fw.nodes ?? []) {
      for (const n of extractArabicChapterNumbers(node.title)) {
        if (n > maxExplicit) maxExplicit = n
      }
      if (typeof node.index === "number" && Number.isInteger(node.index) && node.index > maxNodeIndex) {
        maxNodeIndex = node.index
      }
    }
  }

  if (maxExplicit > 0) return maxExplicit
  if (maxNodeIndex > 0) return maxNodeIndex
  return null
}

/** 评估当前作战卡是否超前饱和（默认阈值 10 章，严格大于阈值触发）。 */
export function evaluateSimulationLookahead(input: {
  frameworks: readonly StoryFramework[]
  latestFormalChapter: number
  threshold?: number
}): SimulationLookaheadStatus {
  const threshold =
    typeof input.threshold === "number" && Number.isFinite(input.threshold) && input.threshold >= 0
      ? Math.floor(input.threshold)
      : DEFAULT_SIMULATION_LOOKAHEAD_THRESHOLD
  const safeLatestFormal = Math.max(0, Math.floor(input.latestFormalChapter || 0))
  const maxSimulationCardChapter = extractSimulationCardMaxChapter(input.frameworks)
  const leadChapters =
    maxSimulationCardChapter !== null ? Math.max(0, maxSimulationCardChapter - safeLatestFormal) : 0
  const lookaheadSaturated = leadChapters > threshold

  return {
    latestFormalChapter: safeLatestFormal,
    maxSimulationCardChapter,
    simulationCardCount: input.frameworks.length,
    leadChapters,
    threshold,
    lookaheadSaturated,
    warning: lookaheadSaturated
      ? `作战卡/推演框架已超前最新正式章 ${leadChapters} 章（最新正式章：${safeLatestFormal}，最远作战卡：第 ${maxSimulationCardChapter} 章，阈值：${threshold} 章），请暂停超前造卡，把算力集中到当前正文写审。`
      : null,
  }
}
