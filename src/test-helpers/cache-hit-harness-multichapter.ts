// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors
/**
 * 多章 × TTL × 模型时间感知缓存命中与成本加权模拟 harness。
 *
 * 相比单章理想 byte-LCP 口径，本模块额外引入：
 * 1. 真实墙钟时间轴（含长耗时写手阻塞、六维 1+5 预热、改稿、跨章间隔）；
 * 2. TTL 过期与命中刷新（5m / 1h）；
 * 3. 最小复用阈值（1024 tokens）与模型标签隔离（primary vs review）；
 * 4. 成本加权口径：read=0.1×，write 保守上界 1.25×（5m）/ 2.0×（1h）。
 */

import {
  build14RequestMainControlSequence,
  build14RequestPoolBSequence,
  longestCommonPrefixLength,
} from "./cache-hit-harness"
import { serializeLlmRequestPayload } from "@/lib/llm-request-trace"
import { estimateTokens } from "@/lib/token-estimator"

export type MultiChapterCacheRole = "main_control" | "writing" | "review" | "revise"

export interface MultiChapterCacheOptions {
  /** 模拟连续章节数（默认 3）。 */
  chapters?: number
  /** 热池 A 主控通道 TTL（默认 "5m"）。 */
  mainControlTtl?: "5m" | "1h"
  /** 热池 B 写/审/改通道 TTL（默认 "5m"）。 */
  poolBTtl?: "5m" | "1h"
  /** 单章写手耗时（毫秒，默认 6 分钟，用于检验主控 5m TTL 是否在等待期失效）。 */
  writerDurationMs?: number
  /** 审稿是否使用独立模型（默认 false；true 时审稿无法复用写手缓存）。 */
  reviewModelDiffers?: boolean
}

export const MULTI_CHAPTER_TIMELINE = {
  mcGapMs: 20_000,
  firstTokenMs: 2_000,
  reviewMs: 60_000,
  reviseMs: 120_000,
  chapterGapMs: 20_000,
} as const

/** 上游前缀缓存最小有效复用阈值（tokens）。 */
export const CACHE_MIN_REUSE_TOKENS = 1024

/** 多章 1h/1h 稳态（第 ≥ 2 章）命中率回归线（实测 88.63%，按 floor(88.63) - 0.5 锁定为 87.5%）。 */
export const CACHE_HIT_TARGET_MULTI_CHAPTER_STEADY_PCT = 87.5

const TTL_MS_5M = 5 * 60_000
const TTL_MS_1H = 60 * 60_000
const CACHE_READ_WEIGHT = 0.1
const CACHE_WRITE_WEIGHT_5M = 1.25
const CACHE_WRITE_WEIGHT_1H = 2.0

interface ScheduledRequest {
  order: number
  chapter: number
  label: string
  workspaceRole: MultiChapterCacheRole
  modelTag: "primary" | "review"
  ttl: "5m" | "1h"
  ttlMs: number
  startAt: number
  payload: string
}

interface SimulatedRequestOutcome {
  order: number
  chapter: number
  label: string
  workspaceRole: MultiChapterCacheRole
  reusedTokens: number
  currentTokens: number
  cost: number
  counted: boolean
}

interface CachePoolEntry {
  payload: string
  modelTag: "primary" | "review"
  ttlMs: number
  lastUsedAt: number
  availableAt: number
}

export interface MultiChapterRoleSummary {
  hitRatePct: number
  reusedTokens: number
  currentTokens: number
}

export interface MultiChapterChapterSummary {
  chapter: number
  countedRequests: number
  reusedTokens: number
  currentTokens: number
  hitRatePct: number
  costRatioPct: number
}

export interface MultiChapterCacheReport {
  id: "multi-chapter-ttl-aware"
  chapters: number
  options: Required<MultiChapterCacheOptions>
  hitRatePct: number
  steadyStateHitRatePct: number
  costRatioPct: number
  steadyStateCostRatioPct: number
  perChapter: MultiChapterChapterSummary[]
  perRole: Record<MultiChapterCacheRole, MultiChapterRoleSummary>
  basis: "byte-lcp+ttl+model"
}

function normalizeOptions(options?: MultiChapterCacheOptions): Required<MultiChapterCacheOptions> {
  return {
    chapters: Math.max(1, Math.floor(options?.chapters ?? 3)),
    mainControlTtl: options?.mainControlTtl ?? "5m",
    poolBTtl: options?.poolBTtl ?? "5m",
    writerDurationMs: options?.writerDurationMs ?? 6 * 60_000,
    reviewModelDiffers: options?.reviewModelDiffers ?? false,
  }
}

function ttlToMs(ttl: "5m" | "1h"): number {
  return ttl === "1h" ? TTL_MS_1H : TTL_MS_5M
}

function buildScheduledRequests(opts: Required<MultiChapterCacheOptions>): ScheduledRequest[] {
  const scheduled: ScheduledRequest[] = []
  let cursorTime = 0
  let order = 0
  const tl = MULTI_CHAPTER_TIMELINE

  for (let chapter = 1; chapter <= opts.chapters; chapter += 1) {
    const poolB = build14RequestPoolBSequence(chapter)
    const draftBody = poolB[0]?.draftBody ?? ""
    const poolA = build14RequestMainControlSequence(draftBody, chapter)
    const writerStep = poolB[0]!
    const reviewSteps = poolB.slice(1, 7)
    const reviseStep = poolB[7]!

    const mc1At = cursorTime
    const mc2At = mc1At + tl.mcGapMs
    const writerAt = mc2At + tl.mcGapMs
    const writerEnd = writerAt + opts.writerDurationMs
    const mc3At = writerEnd + tl.mcGapMs
    const review1At = mc3At + 5_000
    const reviewBatchAt = review1At + tl.reviewMs
    const mc4At = reviewBatchAt + tl.reviewMs + tl.mcGapMs
    const reviseAt = mc4At + 5_000
    const reviseEnd = reviseAt + tl.reviseMs
    const mc5At = reviseEnd + tl.mcGapMs
    const mc6At = mc5At + tl.mcGapMs
    cursorTime = mc6At + tl.chapterGapMs

    const pushStep = (
      step: { label: string; workspaceRole: MultiChapterCacheRole; messages: Parameters<typeof serializeLlmRequestPayload>[0] },
      startAt: number,
    ) => {
      const ttl = step.workspaceRole === "main_control" ? opts.mainControlTtl : opts.poolBTtl
      const modelTag = step.workspaceRole === "review" && opts.reviewModelDiffers ? "review" : "primary"
      scheduled.push({
        order: order++,
        chapter,
        label: `ch${chapter}:${step.label}`,
        workspaceRole: step.workspaceRole,
        modelTag,
        ttl,
        ttlMs: ttlToMs(ttl),
        startAt,
        payload: serializeLlmRequestPayload(step.messages),
      })
    }

    pushStep(poolA[0]!, mc1At)
    pushStep(poolA[1]!, mc2At)
    pushStep(writerStep, writerAt)
    pushStep(poolA[2]!, mc3At)
    pushStep(reviewSteps[0]!, review1At)
    for (let i = 1; i < reviewSteps.length; i += 1) {
      pushStep(reviewSteps[i]!, reviewBatchAt)
    }
    pushStep(poolA[3]!, mc4At)
    pushStep(reviseStep, reviseAt)
    pushStep(poolA[4]!, mc5At)
    pushStep(poolA[5]!, mc6At)
  }

  return scheduled.sort((a, b) => a.startAt - b.startAt || a.order - b.order)
}

function simulateScheduledRequests(requests: readonly ScheduledRequest[]): SimulatedRequestOutcome[] {
  const cacheEntries: CachePoolEntry[] = []
  const outcomes: SimulatedRequestOutcome[] = []

  for (let i = 0; i < requests.length; i += 1) {
    const req = requests[i]!
    const currentTokens = estimateTokens(req.payload)
    let bestLcp = 0
    let bestEntry: CachePoolEntry | undefined

    for (const entry of cacheEntries) {
      if (entry.modelTag !== req.modelTag) continue
      if (entry.availableAt > req.startAt) continue
      if (req.startAt - entry.lastUsedAt > entry.ttlMs) continue
      const lcp = longestCommonPrefixLength(entry.payload, req.payload)
      if (lcp > bestLcp || (lcp === bestLcp && lcp > 0 && bestEntry && entry.lastUsedAt > bestEntry.lastUsedAt)) {
        bestLcp = lcp
        bestEntry = entry
      }
    }

    const rawReusedTokens = bestEntry && bestLcp > 0 ? estimateTokens(req.payload.slice(0, bestLcp)) : 0
    const reusedTokens = rawReusedTokens >= CACHE_MIN_REUSE_TOKENS ? rawReusedTokens : 0
    if (reusedTokens > 0 && bestEntry) {
      bestEntry.lastUsedAt = req.startAt
    }

    cacheEntries.push({
      payload: req.payload,
      modelTag: req.modelTag,
      ttlMs: req.ttlMs,
      lastUsedAt: req.startAt,
      availableAt: req.startAt + MULTI_CHAPTER_TIMELINE.firstTokenMs,
    })

    const writeWeight = req.ttl === "1h" ? CACHE_WRITE_WEIGHT_1H : CACHE_WRITE_WEIGHT_5M
    const uncachedTokens = Math.max(0, currentTokens - reusedTokens)
    const cost = CACHE_READ_WEIGHT * reusedTokens + writeWeight * uncachedTokens

    outcomes.push({
      order: req.order,
      chapter: req.chapter,
      label: req.label,
      workspaceRole: req.workspaceRole,
      reusedTokens,
      currentTokens,
      cost,
      counted: i > 0,
    })
  }

  return outcomes
}

function summarizeOutcomes(
  opts: Required<MultiChapterCacheOptions>,
  outcomes: readonly SimulatedRequestOutcome[],
): MultiChapterCacheReport {
  const counted = outcomes.filter((o) => o.counted)
  const totalReused = counted.reduce((sum, o) => sum + o.reusedTokens, 0)
  const totalCurrent = counted.reduce((sum, o) => sum + o.currentTokens, 0)
  const totalCost = counted.reduce((sum, o) => sum + o.cost, 0)

  const steady = counted.filter((o) => o.chapter >= 2)
  const steadyReused = steady.reduce((sum, o) => sum + o.reusedTokens, 0)
  const steadyCurrent = steady.reduce((sum, o) => sum + o.currentTokens, 0)
  const steadyCost = steady.reduce((sum, o) => sum + o.cost, 0)

  const perChapter: MultiChapterChapterSummary[] = []
  for (let chapter = 1; chapter <= opts.chapters; chapter += 1) {
    const chItems = counted.filter((o) => o.chapter === chapter)
    const chReused = chItems.reduce((sum, o) => sum + o.reusedTokens, 0)
    const chCurrent = chItems.reduce((sum, o) => sum + o.currentTokens, 0)
    const chCost = chItems.reduce((sum, o) => sum + o.cost, 0)
    perChapter.push({
      chapter,
      countedRequests: chItems.length,
      reusedTokens: chReused,
      currentTokens: chCurrent,
      hitRatePct: chCurrent > 0 ? (chReused / chCurrent) * 100 : 0,
      costRatioPct: chCurrent > 0 ? (chCost / chCurrent) * 100 : 0,
    })
  }

  const roles: MultiChapterCacheRole[] = ["main_control", "writing", "review", "revise"]
  const perRole = {} as Record<MultiChapterCacheRole, MultiChapterRoleSummary>
  for (const role of roles) {
    const roleItems = counted.filter((o) => o.workspaceRole === role)
    const rReused = roleItems.reduce((sum, o) => sum + o.reusedTokens, 0)
    const rCurrent = roleItems.reduce((sum, o) => sum + o.currentTokens, 0)
    perRole[role] = {
      reusedTokens: rReused,
      currentTokens: rCurrent,
      hitRatePct: rCurrent > 0 ? (rReused / rCurrent) * 100 : 0,
    }
  }

  const hitRatePct = totalCurrent > 0 ? (totalReused / totalCurrent) * 100 : 0
  const costRatioPct = totalCurrent > 0 ? (totalCost / totalCurrent) * 100 : 0
  const steadyStateHitRatePct = steadyCurrent > 0 ? (steadyReused / steadyCurrent) * 100 : hitRatePct
  const steadyStateCostRatioPct = steadyCurrent > 0 ? (steadyCost / steadyCurrent) * 100 : costRatioPct

  return {
    id: "multi-chapter-ttl-aware",
    chapters: opts.chapters,
    options: opts,
    hitRatePct,
    steadyStateHitRatePct,
    costRatioPct,
    steadyStateCostRatioPct,
    perChapter,
    perRole,
    basis: "byte-lcp+ttl+model",
  }
}

/** 运行多章 × TTL × 模型时间感知缓存命中与成本加权模拟 harness。 */
export function runMultiChapterCacheHarness(options?: MultiChapterCacheOptions): MultiChapterCacheReport {
  const normalized = normalizeOptions(options)
  const requests = buildScheduledRequests(normalized)
  const outcomes = simulateScheduledRequests(requests)
  return summarizeOutcomes(normalized, outcomes)
}
