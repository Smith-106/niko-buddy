// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * writer-depth-profiles.ts — 面向普通网文作者的「开箱深度能力一键激活档位」与能力就绪度诊断。
 *
 * 纪律：
 * - 不修改 `DEFAULT_NOVEL_CONFIG` 与 ADR-48 默认锁死项（`dualKbRoutingEnabled` / `usefulnessRerankEnabled` 保持 opt-in）；
 * - 全部为纯函数与不可变常量，零磁盘副作用；
 * - 提供 3 档透明档位（日更连载 / 口碑连载 / 精品冲击）一键下发 `Partial<NovelConfig>`，消除作者手动逐一翻找 15+ 开关的门槛。
 */

import { DEFAULT_NOVEL_CONFIG } from "@/lib/novel-config-defaults"
import type { AiWorkflowMode } from "@/lib/agent/workflow-mode"
import { logger, redactLogText, toErrorMessage } from "@/lib/utils"
import type { NovelConfig } from "@/types/app-config"
import { persistNovelConfigPatch } from "./novel-config-persist"

export type WriterDepthProfileId = "fast_serial" | "balanced_pro" | "deep_craft"

export type WriterCapabilityKey =
  | "sceneBreakdownEnabled"
  | "deepPreviousChaptersAnalysis"
  | "literaryPolishAfterGate"
  | "deepChapterReview"
  | "temporalFactsEnabled"
  | "communitySummaryEnabled"

export interface WriterDepthProfileDefinition {
  readonly id: WriterDepthProfileId
  readonly recommendedWorkflowMode: AiWorkflowMode
  readonly patch: Readonly<Partial<NovelConfig>>
  readonly highlightCapabilityKeys: readonly WriterCapabilityKey[]
}

export interface WriterCapabilityReadiness {
  readonly score: number
  readonly activeCount: number
  readonly totalCount: number
  readonly tier: "basic" | "balanced" | "full"
  readonly activeKeys: readonly WriterCapabilityKey[]
  readonly inactiveKeys: readonly WriterCapabilityKey[]
}

export const WRITER_CORE_CAPABILITY_KEYS: readonly WriterCapabilityKey[] = [
  "sceneBreakdownEnabled",
  "deepPreviousChaptersAnalysis",
  "literaryPolishAfterGate",
  "deepChapterReview",
  "temporalFactsEnabled",
  "communitySummaryEnabled",
] as const

export const WRITER_DEPTH_PROFILES: readonly WriterDepthProfileDefinition[] = [
  {
    id: "fast_serial",
    recommendedWorkflowMode: "fast",
    patch: {
      sceneBreakdownEnabled: false,
      deepPreviousChaptersAnalysis: false,
      literaryPolishAfterGate: false,
      deepChapterReview: true,
      autoPlanningEnabled: true,
      autoIngestOnSave: true,
      reviewBeforeSave: true,
      temporalFactsEnabled: true,
      entityBoostEnabled: true,
      stateDeltaLightCheckEnabled: true,
      outlineThrillSoftGateEnabled: true,
      communitySummaryEnabled: false,
      reviewReasoningEffort: "low",
    },
    highlightCapabilityKeys: ["deepChapterReview", "temporalFactsEnabled"],
  },
  {
    id: "balanced_pro",
    recommendedWorkflowMode: "standard",
    patch: {
      sceneBreakdownEnabled: true,
      deepPreviousChaptersAnalysis: true,
      literaryPolishAfterGate: true,
      deepChapterReview: true,
      autoPlanningEnabled: true,
      autoIngestOnSave: true,
      reviewBeforeSave: true,
      temporalFactsEnabled: true,
      entityBoostEnabled: true,
      stateDeltaLightCheckEnabled: true,
      outlineThrillSoftGateEnabled: true,
      communitySummaryEnabled: true,
      reviewReasoningEffort: "medium",
    },
    highlightCapabilityKeys: [
      "sceneBreakdownEnabled",
      "deepPreviousChaptersAnalysis",
      "literaryPolishAfterGate",
      "deepChapterReview",
      "temporalFactsEnabled",
      "communitySummaryEnabled",
    ],
  },
  {
    id: "deep_craft",
    recommendedWorkflowMode: "strict",
    patch: {
      sceneBreakdownEnabled: true,
      deepPreviousChaptersAnalysis: true,
      literaryPolishAfterGate: true,
      deepChapterReview: true,
      autoPlanningEnabled: true,
      autoIngestOnSave: true,
      reviewBeforeSave: true,
      temporalFactsEnabled: true,
      entityBoostEnabled: true,
      stateDeltaLightCheckEnabled: true,
      outlineThrillSoftGateEnabled: true,
      communitySummaryEnabled: true,
      exemplarEnabled: true,
      relatedChaptersEnabled: true,
      inspectorEnabled: true,
      stateDeltaBlocksTrackA: true,
      reviewReasoningEffort: "high",
    },
    highlightCapabilityKeys: [
      "sceneBreakdownEnabled",
      "deepPreviousChaptersAnalysis",
      "literaryPolishAfterGate",
      "deepChapterReview",
      "temporalFactsEnabled",
      "communitySummaryEnabled",
    ],
  },
] as const

const PROFILE_MAP: Readonly<Record<WriterDepthProfileId, WriterDepthProfileDefinition>> = {
  fast_serial: WRITER_DEPTH_PROFILES[0]!,
  balanced_pro: WRITER_DEPTH_PROFILES[1]!,
  deep_craft: WRITER_DEPTH_PROFILES[2]!,
}

function readEffectiveBool(config: Partial<NovelConfig>, key: keyof NovelConfig): boolean {
  const val = config[key]
  if (typeof val === "boolean") return val
  return Boolean(DEFAULT_NOVEL_CONFIG[key])
}

/** 返回指定深度档位对应的 `Partial<NovelConfig>` 副本。 */
export function buildWriterDepthProfilePatch(profileId: WriterDepthProfileId): Partial<NovelConfig> {
  return { ...PROFILE_MAP[profileId].patch }
}

/** 获取指定深度档位定义。 */
export function getWriterDepthProfile(profileId: WriterDepthProfileId): WriterDepthProfileDefinition {
  return PROFILE_MAP[profileId]
}

/** 根据当前小说配置反推命中的深度档位（都不完全匹配时返回 `"custom"`）。 */
export function detectActiveWriterDepthProfile(
  config: Partial<NovelConfig>,
): WriterDepthProfileId | "custom" {
  const effort = config.reviewReasoningEffort ?? DEFAULT_NOVEL_CONFIG.reviewReasoningEffort
  for (const profile of WRITER_DEPTH_PROFILES) {
    const patch = profile.patch
    const keys = Object.keys(patch) as Array<keyof NovelConfig>
    const allMatch = keys.every((key) => {
      if (key === "reviewReasoningEffort") {
        return effort === patch.reviewReasoningEffort
      }
      return readEffectiveBool(config, key) === Boolean(patch[key])
    })
    if (allMatch) {
      return profile.id
    }
  }
  return "custom"
}

/** 评估当前项目 6 项核心深度写作能力的激活就绪度（0–100）。 */
export function assessWriterCapabilityReadiness(
  config: Partial<NovelConfig>,
): WriterCapabilityReadiness {
  const activeKeys: WriterCapabilityKey[] = []
  const inactiveKeys: WriterCapabilityKey[] = []
  for (const key of WRITER_CORE_CAPABILITY_KEYS) {
    if (readEffectiveBool(config, key)) {
      activeKeys.push(key)
    } else {
      inactiveKeys.push(key)
    }
  }
  const totalCount = WRITER_CORE_CAPABILITY_KEYS.length
  const activeCount = activeKeys.length
  const score = Math.round((activeCount / totalCount) * 100)
  const tier: WriterCapabilityReadiness["tier"] =
    activeCount >= totalCount ? "full" : activeCount >= 4 ? "balanced" : "basic"
  return {
    score,
    activeCount,
    totalCount,
    tier,
    activeKeys,
    inactiveKeys,
  }
}

export interface ApplyWriterDepthProfileResult {
  applied: boolean
  profileId: WriterDepthProfileId
  readinessScore: number
  error?: string
}

export interface ApplyWriterDepthProfileDeps {
  prev?: NovelConfig
  apply?: (patch: Partial<NovelConfig>) => void
  persist?: typeof persistNovelConfigPatch
}

/** 根据开箱写作流派预设推荐最匹配的深度能力档位（默认 balanced_pro：6/6 核心深度能力 100% 激活）。 */
export function resolveRecommendedDepthProfileId(
  presetId?: string | null,
): WriterDepthProfileId {
  switch (presetId) {
    case "cuttlefish-mystery":
    case "literary-wuxia-history":
      return "deep_craft"
    case "commercial-thrill":
    case "deathgame-puzzle":
    case "none":
    default:
      return "balanced_pro"
  }
}

/**
 * 以 best-effort 方式将选定深度写作档位持久化写入新建项目配置（走 persistNovelConfigPatch 单一写入口）：
 * - 绝不触碰 DEFAULT_NOVEL_CONFIG 与 ADR-48 锁死项（dualKbRoutingEnabled / usefulnessRerankEnabled）；
 * - 失败经 redactLogText 脱敏记 warn，永不阻断建项流程。
 */
export async function applyWriterDepthProfileBestEffort(
  projectId: string,
  projectPath: string,
  profileId: WriterDepthProfileId,
  deps: ApplyWriterDepthProfileDeps = {},
): Promise<ApplyWriterDepthProfileResult> {
  const patch = buildWriterDepthProfilePatch(profileId)
  const prev = deps.prev ?? { ...DEFAULT_NOVEL_CONFIG }
  const readiness = assessWriterCapabilityReadiness({ ...prev, ...patch })
  const persistFn = deps.persist ?? persistNovelConfigPatch
  const applyFn = deps.apply ?? (() => {})
  try {
    await persistFn({
      patch,
      prev,
      projectId,
      projectPath,
      apply: applyFn,
    })
    return { applied: true, profileId, readinessScore: readiness.score }
  } catch (err) {
    const safeError = redactLogText(toErrorMessage(err))
    logger.warn("writer-depth-profiles", "Out-of-box writer depth profile apply failed (best-effort)", {
      profileId,
      error: safeError,
    })
    return { applied: false, profileId, readinessScore: readiness.score, error: safeError }
  }
}
