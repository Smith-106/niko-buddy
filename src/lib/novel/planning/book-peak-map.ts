// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * 全书卷级峰谷图（Book Peak Map）纯函数模型与校验器。
 *
 * 零 IO、零 LLM；读取结构化大纲真源（`.novel/outline-model.json`）中的卷级可选字段
 * `peakTier` / `peakIntensity` / `peakClimaxEvent`，在缺省时基于卷序提供确定性推导值，
 * 且不改变 `outlineModelContentKey` 的 v2 向后兼容摘要。
 */

import type { OutlineModel, OutlineModelVolume } from "./outline-model"

export const OUTLINE_VOLUME_PEAK_TIERS = ["setup", "rising", "climax", "finale"] as const

export type OutlineVolumePeakTier = (typeof OUTLINE_VOLUME_PEAK_TIERS)[number]

export interface BookPeakPoint {
  readonly volumeNumber: number
  readonly title: string
  readonly arc: string
  readonly chapterCount: number
  readonly startChapter: number | null
  readonly endChapter: number | null
  readonly peakTier: OutlineVolumePeakTier
  readonly peakIntensity: number
  readonly peakClimaxEvent: string
  readonly isExplicit: boolean
}

const VALID_PEAK_TIERS = new Set<string>(OUTLINE_VOLUME_PEAK_TIERS)

const DEFAULT_TIER_INTENSITY: Readonly<Record<OutlineVolumePeakTier, number>> = {
  setup: 36,
  rising: 64,
  climax: 84,
  finale: 92,
}

function inferDefaultPeakTier(index: number, total: number): OutlineVolumePeakTier {
  if (total <= 1) return "climax"
  if (index === 0) return "setup"
  if (index === total - 1) return "finale"
  const ratio = index / (total - 1)
  return ratio >= 0.65 ? "climax" : "rising"
}

function clampIntensity(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value)))
}

function resolveChapterSpan(volume: OutlineModelVolume): {
  startChapter: number | null
  endChapter: number | null
} {
  if (volume.chapters.length === 0) return { startChapter: null, endChapter: null }
  let minCh = Number.POSITIVE_INFINITY
  let maxCh = Number.NEGATIVE_INFINITY
  for (const ch of volume.chapters) {
    if (ch.chapter < minCh) minCh = ch.chapter
    if (ch.chapter > maxCh) maxCh = ch.chapter
  }
  return { startChapter: minCh, endChapter: maxCh }
}

/** 独立校验卷级可选峰谷字段，避免抬升 outline-model.ts 既有函数的圈复杂度。 */
export function validateVolumePeakFields(volume: Record<string, unknown>, label: string): string[] {
  const issues: string[] = []
  if (volume.peakTier !== undefined) {
    if (typeof volume.peakTier !== "string" || !VALID_PEAK_TIERS.has(volume.peakTier)) {
      issues.push(`${label} 的 peakTier 非法：${String(volume.peakTier)}（期望 setup | rising | climax | finale）`)
    }
  }
  if (volume.peakIntensity !== undefined) {
    if (
      typeof volume.peakIntensity !== "number"
      || !Number.isFinite(volume.peakIntensity)
      || volume.peakIntensity < 0
      || volume.peakIntensity > 100
    ) {
      issues.push(`${label} 的 peakIntensity 必须是 0-100 的有限数字`)
    }
  }
  if (volume.peakClimaxEvent !== undefined && typeof volume.peakClimaxEvent !== "string") {
    issues.push(`${label} 的 peakClimaxEvent 必须是字符串`)
  }
  return issues
}

/** 将结构化大纲转换为全书卷级峰谷张力曲线序列（按卷号升序）。 */
export function buildBookPeakMapSeries(model: OutlineModel | null | undefined): BookPeakPoint[] {
  if (!model || !Array.isArray(model.volumes) || model.volumes.length === 0) return []
  const sorted = [...model.volumes].sort((a, b) => a.number - b.number)
  const total = sorted.length

  return sorted.map((volume, idx) => {
    const inferredTier = inferDefaultPeakTier(idx, total)
    const explicitTier =
      typeof volume.peakTier === "string" && VALID_PEAK_TIERS.has(volume.peakTier)
        ? volume.peakTier
        : undefined
    const explicitIntensity =
      typeof volume.peakIntensity === "number" && Number.isFinite(volume.peakIntensity)
        ? clampIntensity(volume.peakIntensity)
        : undefined
    const explicitEvent =
      typeof volume.peakClimaxEvent === "string" ? volume.peakClimaxEvent.trim() : ""

    const peakTier = explicitTier ?? inferredTier
    const peakIntensity = explicitIntensity ?? DEFAULT_TIER_INTENSITY[peakTier]
    const peakClimaxEvent = explicitEvent || volume.arc.trim()
    const { startChapter, endChapter } = resolveChapterSpan(volume)

    return {
      volumeNumber: volume.number,
      title: volume.title.trim() || `V${volume.number}`,
      arc: volume.arc.trim(),
      chapterCount: volume.chapters.length,
      startChapter,
      endChapter,
      peakTier,
      peakIntensity,
      peakClimaxEvent,
      isExplicit: explicitTier !== undefined || explicitIntensity !== undefined || explicitEvent.length > 0,
    }
  })
}
