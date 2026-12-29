// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

/**
 * project-store-model-slots.ts — 全局 novelConfig 模型槽位三层空值继承辅助（Issue #64）。
 *
 * 从 `project-store.ts` 拆出，保持主文件在 size-ratchet 上限内。
 */

import type { NovelConfig, NovelTaskModelsConfig } from "@/types/app-config"
import { resolveNovelTaskModels } from "@/lib/novel-config-defaults"

const NOVEL_TASK_MODEL_SLOTS = [
  "review",
  "summary",
  "extract",
  "planner",
  "polish",
  "canonAudit",
] as const satisfies ReadonlyArray<keyof NovelTaskModelsConfig>

export function hasAnyEmptyNovelModelSlot(config: NovelConfig): boolean {
  const models = resolveNovelTaskModels(config)
  return NOVEL_TASK_MODEL_SLOTS.some((slot) => !models[slot].trim())
}

export function inheritEmptyModelSlotsFromGlobal(
  config: NovelConfig,
  globalConfig: Partial<NovelConfig> | null | undefined,
): NovelConfig {
  if (!globalConfig) return config
  const currentModels = resolveNovelTaskModels(config)
  const globalModels = resolveNovelTaskModels(globalConfig)
  let nextModels: NovelTaskModelsConfig | null = null
  for (const slot of NOVEL_TASK_MODEL_SLOTS) {
    const currentVal = currentModels[slot].trim()
    const globalVal = globalModels[slot].trim()
    if (!currentVal && globalVal) {
      if (!nextModels) nextModels = { ...currentModels }
      nextModels[slot] = globalVal
    }
  }
  return nextModels ? { ...config, taskModels: nextModels } : config
}

const NOVEL_FALLBACK_KEYS = [
  "autoIngestOnSave",
  "reviewBeforeSave",
  "deepPreviousChaptersAnalysis",
  "deepChapterReview",
  "literaryPolishAfterGate",
  "residualCampaignEnabled",
  "residualCampaignIncludeFreezeChapters",
  "stageJournalEnabled",
  "autoGenerateChapterTitle",
  "sceneBreakdownEnabled",
  "inspectorEnabled",
  "stateDeltaLightCheckEnabled",
  "stateDeltaBlocksTrackA",
  "outlineThrillSoftGateEnabled",
  "autoPlanningEnabled",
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
