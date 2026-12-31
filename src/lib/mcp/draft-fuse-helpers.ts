// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * draft-fuse-helpers.ts — 项目/书规级动态硬熔断上限与修订轨迹评估辅助。
 */

import { loadBookRulesReadOnly } from "@/lib/novel/canon"
import { logger, toErrorMessage } from "@/lib/utils"
import {
  DEFAULT_STAGNATION_WINDOW,
  HARD_FUSE_LIMIT,
  evaluateRevisionFuse,
  getExternalDraftFuseExtension,
  getExternalDraftReviewHistory,
  type NovelSessionStatus,
  type RevisionFuseEvaluation,
} from "@/lib/novel/control-plane"

import {
  evaluateDraftConvergence,
  type DraftConvergenceAssessment,
  type DraftConvergenceInput,
} from "./draft-convergence-helpers"

export interface ResolveChapterFuseOptions {
  projectPath: string
  targetKey: string
  currentRound: number
  status: NovelSessionStatus | null
  loadBookRules?: (projectPath: string) => Promise<Awaited<ReturnType<typeof loadBookRulesReadOnly>>>
  /** Issue #212：可选活跃精修战役 ID；配合 `loadCampaignQuota` 或 `campaignQuotaPerChapter` 启用独立重制配额。 */
  campaignId?: string
  /** Issue #212：可选显式单章独立重制配额（优先于回调加载）。 */
  campaignQuotaPerChapter?: number
  /** Issue #212：可选精修战役配额读取回调（步骤 4 挂载时注入，保持本模块零非 barrel 域直连）。 */
  loadCampaignQuota?: (projectPath: string, campaignId: string) => Promise<number | null | undefined>
}

const MIN_CAMPAIGN_QUOTA_LIMIT = 1
const MAX_CAMPAIGN_QUOTA_LIMIT = 50
const SENTINEL_MIN_BASE_LIMIT = HARD_FUSE_LIMIT
const SENTINEL_MAX_BASE_LIMIT = 15

function normalizeCampaignQuota(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return null
  const rounded = Math.floor(raw)
  if (rounded < MIN_CAMPAIGN_QUOTA_LIMIT) return null
  return Math.min(MAX_CAMPAIGN_QUOTA_LIMIT, rounded)
}

async function resolveOptionalCampaignQuota(
  options: ResolveChapterFuseOptions,
): Promise<number | null> {
  const direct = normalizeCampaignQuota(options.campaignQuotaPerChapter)
  if (direct !== null) return direct
  const campaignId = options.campaignId?.trim()
  if (!campaignId || !options.loadCampaignQuota) return null
  try {
    const loaded = await options.loadCampaignQuota(options.projectPath, campaignId)
    return normalizeCampaignQuota(loaded)
  } catch (err) {
    logger.warn("mcp:draft-fuse", "loadCampaignQuota fallback to book-rules/HARD_FUSE_LIMIT", {
      campaignId,
      error: toErrorMessage(err),
    })
    return null
  }
}

/**
 * 汇总 `.novel/book-rules.json` 的 `maxRevisionRounds`/`stagnationFuseWindow`
 * 与 `.novel/status.json` 的人工放行额度、审稿轨迹（以及可选精修战役独立配额），返回完整熔断裁定。
 */
export async function resolveChapterFuseEvaluation(
  options: ResolveChapterFuseOptions,
): Promise<RevisionFuseEvaluation> {
  const loader = options.loadBookRules ?? loadBookRulesReadOnly
  let configuredBaseLimit = HARD_FUSE_LIMIT
  let stagnationWindow = DEFAULT_STAGNATION_WINDOW
  try {
    const loaded = await loader(options.projectPath)
    if (loaded.loaded) {
      if (loaded.rules.maxRevisionRounds !== undefined) {
        configuredBaseLimit = loaded.rules.maxRevisionRounds
      }
      if (loaded.rules.stagnationFuseWindow !== undefined) {
        stagnationWindow = loaded.rules.stagnationFuseWindow
      }
    }
  } catch (err) {
    logger.warn("mcp:draft-fuse", "loadBookRules fallback to default HARD_FUSE_LIMIT", {
      error: toErrorMessage(err),
    })
    configuredBaseLimit = HARD_FUSE_LIMIT
  }
  const extensionRounds = options.targetKey
    ? getExternalDraftFuseExtension(options.status, options.targetKey)
    : 0
  const history = options.targetKey
    ? getExternalDraftReviewHistory(options.status, options.targetKey)
    : []

  const campaignQuota = await resolveOptionalCampaignQuota(options)
  if (campaignQuota === null) {
    return evaluateRevisionFuse({
      currentRound: options.currentRound,
      configuredBaseLimit,
      extensionRounds,
      history,
      stagnationWindow,
    })
  }

  if (campaignQuota >= SENTINEL_MIN_BASE_LIMIT && campaignQuota <= SENTINEL_MAX_BASE_LIMIT) {
    return evaluateRevisionFuse({
      currentRound: options.currentRound,
      configuredBaseLimit: campaignQuota,
      extensionRounds,
      history,
      stagnationWindow,
    })
  }

  const effectiveLimit = campaignQuota + extensionRounds
  const clampedBase = Math.max(
    SENTINEL_MIN_BASE_LIMIT,
    Math.min(SENTINEL_MAX_BASE_LIMIT, campaignQuota),
  )
  const probeRound = options.currentRound < effectiveLimit
    ? Math.min(options.currentRound, clampedBase + extensionRounds - 1)
    : clampedBase + extensionRounds
  const probeEval = evaluateRevisionFuse({
    currentRound: Math.max(0, probeRound),
    configuredBaseLimit: clampedBase,
    extensionRounds,
    history,
    stagnationWindow,
  })
  if (options.currentRound >= effectiveLimit) {
    return {
      ...probeEval,
      baseLimit: campaignQuota,
      extensionRounds,
      effectiveLimit,
      tripped: true,
      reason: `已达精修战役最大修订轮次（${options.currentRound}/${effectiveLimit}）`,
    }
  }
  return {
    ...probeEval,
    baseLimit: campaignQuota,
    extensionRounds,
    effectiveLimit,
    reason: probeEval.tripped
      ? probeEval.reason
      : `精修战役配额（当前 ${options.currentRound}/${effectiveLimit}）`,
  }
}

export interface EvaluateChapterConvergenceFromStatusOptions
  extends Omit<DraftConvergenceInput, "history" | "overallScore"> {
  status: NovelSessionStatus | null
  targetKey?: string
  overallScore?: number | null
}

/** 结合 `.novel/status.json` 既有审阅轨迹计算 Wave D 收敛提示（零额外 I/O）。 */
export function evaluateChapterConvergenceFromStatus(
  options: EvaluateChapterConvergenceFromStatusOptions,
): DraftConvergenceAssessment {
  const history = options.targetKey
    ? getExternalDraftReviewHistory(options.status, options.targetKey)
    : []
  const latestHistoryScore =
    history.length > 0 ? (history[history.length - 1]?.overallScore ?? null) : null
  return evaluateDraftConvergence({
    ...options,
    overallScore: options.overallScore !== undefined ? options.overallScore : latestHistoryScore,
    history,
  })
}
