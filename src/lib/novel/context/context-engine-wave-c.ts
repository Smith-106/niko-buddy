// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * context-engine-wave-c.ts — Wave C 上下文增强（战前 X 光推演卡 + 近 3-5 章原型去重指纹）。
 *
 * 严格只读、零 LLM、零未来泄漏；数据缺失或异常时优雅降级返回 null/空串，
 * 确保既有 ContextPack 字节级兼容与零 CC 膨胀。
 */

import { logger, toErrorMessage } from "@/lib/utils"
import type { ChapterSnapshot } from "../chapter/chapter-ingest-types"
import type { ContextPack } from "./context-engine-types"
import {
  formatSimulationCardPromptSection,
  resolvePreChapterSimulationCard,
  type PreChapterSimulationCard,
} from "./pre-chapter-simulation-card"
import {
  extractChapterArchetypeFingerprints,
  formatArchetypeFingerprintPromptSection,
  type ChapterArchetypeFingerprintReport,
} from "./chapter-archetype-fingerprint"

export interface WaveCContextEnrichment {
  simulationCard: PreChapterSimulationCard | null
  simulationCardText: string
  archetypeFingerprints: ChapterArchetypeFingerprintReport | null
  archetypeFingerprintsText: string
}

async function loadArchetypeFingerprintsFromSnapshots(
  targetChapter: number | undefined,
  getSnapshots: (() => Promise<readonly ChapterSnapshot[]>) | undefined,
): Promise<ChapterArchetypeFingerprintReport | null> {
  if (!getSnapshots || targetChapter === undefined || !Number.isFinite(targetChapter) || targetChapter <= 1) {
    return null
  }
  try {
    const snapshots = await getSnapshots()
    if (!snapshots || snapshots.length === 0) return null
    const chapters = snapshots
      .filter((s) => Number.isFinite(s.chapterNumber) && s.chapterNumber < targetChapter)
      .map((s) => ({
        chapterNumber: s.chapterNumber,
        text: [s.summary, s.endingHook].filter(Boolean).join("\n"),
      }))
    return extractChapterArchetypeFingerprints(chapters, targetChapter, 5)
  } catch (err) {
    logger.warn("ContextEngineWaveC", "loadArchetypeFingerprints failed, degrading to null", {
      targetChapter,
      error: toErrorMessage(err),
    })
    return null
  }
}

/** 并行加载战前 X 光推演卡与近 3-5 章原型去重指纹。 */
export async function loadWaveCContextEnrichment(
  projectPath: string,
  targetChapter: number | undefined,
  getSnapshots?: () => Promise<readonly ChapterSnapshot[]>,
): Promise<WaveCContextEnrichment> {
  const [simulationCard, archetypeFingerprints] = await Promise.all([
    resolvePreChapterSimulationCard(projectPath, targetChapter),
    loadArchetypeFingerprintsFromSnapshots(targetChapter, getSnapshots),
  ])
  return {
    simulationCard,
    simulationCardText: formatSimulationCardPromptSection(simulationCard),
    archetypeFingerprints,
    archetypeFingerprintsText: formatArchetypeFingerprintPromptSection(archetypeFingerprints),
  }
}

/** 将 Wave C 增强结果按非空原则挂载到 ContextPack（空数据零写入、字节级不变）。 */
export function applyWaveCEnrichmentToPack(
  pack: ContextPack,
  waveC: WaveCContextEnrichment | undefined,
): void {
  if (!waveC) return
  if (waveC.simulationCard && waveC.simulationCardText) {
    pack.simulationCardData = waveC.simulationCard
    pack.simulationCard = waveC.simulationCardText
  }
  if (waveC.archetypeFingerprints && waveC.archetypeFingerprintsText) {
    pack.archetypeFingerprintsData = waveC.archetypeFingerprints
    pack.archetypeFingerprints = waveC.archetypeFingerprintsText
  }
}
