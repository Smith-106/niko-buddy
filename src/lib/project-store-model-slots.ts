// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

/**
 * project-store-model-slots.ts — 全局 novelConfig 模型槽位三层空值继承辅助（Issue #64）。
 *
 * 从 `project-store.ts` 拆出，保持主文件在 size-ratchet 上限内。
 */

import type { NovelConfig } from "@/types/app-config"

const NOVEL_MODEL_SLOT_KEYS = [
  "reviewModel",
  "summaryModel",
  "extractModel",
  "plannerModel",
  "polishModel",
  "canonAuditModel",
] as const

type NovelModelSlotKey = (typeof NOVEL_MODEL_SLOT_KEYS)[number]

export function hasAnyEmptyNovelModelSlot(config: NovelConfig): boolean {
  return NOVEL_MODEL_SLOT_KEYS.some((key) => !(config[key]?.trim()))
}

export function inheritEmptyModelSlotsFromGlobal(
  config: NovelConfig,
  globalConfig: Partial<NovelConfig> | null | undefined,
): NovelConfig {
  if (!globalConfig) return config
  let patched: NovelConfig | null = null
  for (const key of NOVEL_MODEL_SLOT_KEYS) {
    const currentVal = config[key]?.trim() ?? ""
    const globalVal = typeof globalConfig[key] === "string" ? globalConfig[key]!.trim() : ""
    if (!currentVal && globalVal) {
      if (!patched) patched = { ...config }
      ;(patched as Record<NovelModelSlotKey, string>)[key] = globalVal
    }
  }
  return patched ?? config
}

const NOVEL_FALLBACK_KEYS = [
  "autoIngestOnSave",
  "autoExtractOnImport",
  "reviewBeforeSave",
  "deepPreviousChaptersAnalysis",
  "deepChapterReview",
  "literaryPolishAfterGate",
  "residualCampaignEnabled",
  "residualCampaignIncludeFreezeChapters",
  "stageJournalEnabled",
  "consensusEnabled",
  "communitySummaryEnabled",
  "communitySummaryAsync",
  "autoGenerateChapterTitle",
  "exemplarEnabled",
  "relatedChaptersEnabled",
  "sceneBreakdownEnabled",
  "conditionalRoutingEnabled",
  "inspectorEnabled",
  "temporalFactsEnabled",
  "entityBoostEnabled",
  "stateDeltaLightCheckEnabled",
  "stateDeltaBlocksTrackA",
  "outlineThrillSoftGateEnabled",
  "trustFilterEnabled",
  "dualKbRoutingEnabled",
  "hardInjectEnabled",
  "usefulnessRerankEnabled",
  "referenceEnabled",
  "autoPlanningEnabled",
  "dialoguePunctuationStyle",
  "paragraphIndent",
  "quoteConvention",
] as const satisfies ReadonlyArray<keyof NovelConfig>

export function normalizeNovelBooleanAndStyleFields(
  config: Partial<NovelConfig>,
  d: NovelConfig,
): Partial<NovelConfig> {
  const out: Partial<NovelConfig> = {
    preWriteGateMode:
      config.preWriteGateMode === "block"
        ? "block"
        : config.preWriteGateMode === "warn"
          ? "warn"
          : (d.preWriteGateMode ?? "block"),
  }
  const target = out as Record<string, unknown>
  for (const key of NOVEL_FALLBACK_KEYS) {
    target[key] = config[key] ?? d[key]
  }
  return out
}
