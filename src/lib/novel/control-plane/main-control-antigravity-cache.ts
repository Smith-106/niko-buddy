// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

/**
 * MainControl 受控 Antigravity (`agy -p`) 子智能体确定性记忆缓存与单轮预算熔断器。
 *
 * 解决 A2 模式重复子任务的 3-5s 冷启动抖动与无界调用成本，同时保持零持久化、零凭据落盘。
 */

import type { AntigravitySubagentResult } from "@/lib/antigravity-acp-client"

const DEFAULT_SUBAGENT_CACHE_MAX_ENTRIES = 32
const DEFAULT_SUBAGENT_CACHE_TTL_MS = 10 * 60 * 1000
const DEFAULT_MAX_DELEGATIONS_PER_RUN = 6
const DEFAULT_MAX_CUMULATIVE_TIMEOUT_SECS = 600
const DEFAULT_BUDGET_WINDOW_MS = 15 * 60 * 1000
const MAX_SHARED_PROJECT_POOLS = 16

export interface SubagentCacheKeyInput {
  workspacePath: string | null
  role: string
  model: string | null
  effort: string | null
  task: string
  contextExcerpt: string | null
  dataVersion?: number | null
}

export interface SubagentBudgetSnapshot {
  delegationsUsed: number
  inFlightDelegations: number
  maxDelegationsPerRun: number
  cacheHits: number
  cumulativeDurationSecs: number
  maxCumulativeTimeoutSecs: number
  exhausted: boolean
  exhaustedReason: string | null
}

interface CacheEntry {
  key: string
  result: AntigravitySubagentResult
  expiresAt: number
}

/** 轻量确定性双 32 位 FNV-1a 指纹（同步零依赖，用于缓存键比较）。 */
export function buildSubagentMemoKey(input: SubagentCacheKeyInput): string {
  const canonical = JSON.stringify([
    input.workspacePath ?? "",
    input.role,
    input.model ?? "",
    input.effort ?? "",
    input.task,
    input.contextExcerpt ?? "",
    input.dataVersion ?? 0,
  ])
  let h1 = 0x811c9dc5
  let h2 = 0x01000193
  for (let i = 0; i < canonical.length; i += 1) {
    const c = canonical.charCodeAt(i)
    h1 ^= c
    h1 = Math.imul(h1, 0x01000193)
    h2 ^= c ^ (i & 0xff)
    h2 = Math.imul(h2, 0x85ebca6b)
  }
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}-${(h2 >>> 0).toString(16).padStart(8, "0")}-${canonical.length}`
}

export class SubagentMemoCache {
  private readonly entries = new Map<string, CacheEntry>()
  private readonly maxEntries: number
  private readonly ttlMs: number
  private readonly now: () => number

  constructor(options?: { maxEntries?: number; ttlMs?: number; now?: () => number }) {
    this.maxEntries = Math.max(1, options?.maxEntries ?? DEFAULT_SUBAGENT_CACHE_MAX_ENTRIES)
    this.ttlMs = Math.max(0, options?.ttlMs ?? DEFAULT_SUBAGENT_CACHE_TTL_MS)
    this.now = options?.now ?? Date.now
  }

  has(key: string): boolean {
    return this.get(key) !== null
  }

  get(key: string): AntigravitySubagentResult | null {
    const entry = this.entries.get(key)
    if (!entry) return null
    if (this.now() >= entry.expiresAt) {
      this.entries.delete(key)
      return null
    }
    // 命中后刷新 LRU 顺序
    this.entries.delete(key)
    this.entries.set(key, entry)
    return entry.result
  }

  set(key: string, result: AntigravitySubagentResult): void {
    if (!result.ok || this.ttlMs <= 0) return
    if (this.entries.has(key)) {
      this.entries.delete(key)
    } else if (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value
      if (oldestKey !== undefined) this.entries.delete(oldestKey)
    }
    this.entries.set(key, {
      key,
      result,
      expiresAt: this.now() + this.ttlMs,
    })
  }
}

export class SubagentBudgetTracker {
  private readonly completedRecords: Array<{ ts: number; durationSecs: number }> = []
  private inFlightDelegations = 0
  private cacheHits = 0
  private readonly maxDelegationsPerRun: number
  private readonly maxCumulativeTimeoutSecs: number
  private readonly windowMs: number
  private readonly now: () => number

  constructor(options?: {
    maxDelegationsPerRun?: number
    maxCumulativeTimeoutSecs?: number
    windowMs?: number
    now?: () => number
  }) {
    this.maxDelegationsPerRun = Math.max(
      1,
      Math.floor(options?.maxDelegationsPerRun ?? DEFAULT_MAX_DELEGATIONS_PER_RUN),
    )
    this.maxCumulativeTimeoutSecs = Math.max(
      15,
      Math.floor(options?.maxCumulativeTimeoutSecs ?? DEFAULT_MAX_CUMULATIVE_TIMEOUT_SECS),
    )
    this.windowMs = Math.max(1_000, Math.floor(options?.windowMs ?? DEFAULT_BUDGET_WINDOW_MS))
    this.now = options?.now ?? Date.now
  }

  /** 清理超出滑动窗口的已完成记录，避免项目级共享池跨轮次永久锁定。 */
  private pruneExpired(): void {
    const cutoff = this.now() - this.windowMs
    while (this.completedRecords.length > 0 && this.completedRecords[0].ts <= cutoff) {
      this.completedRecords.shift()
    }
  }

  recordCacheHit(): void {
    this.cacheHits += 1
  }

  /**
   * 原子预留一次真实冷启动配额（防止并行 Promise.all 同时通过预检绕过预算上限）。
   * 调用方在子进程结束或取消后必须调用 `finalizeReservation` 或 `releaseReservation`。
   */
  tryReserve(): { reserved: boolean; snapshot: SubagentBudgetSnapshot } {
    const pre = this.snapshot()
    if (pre.exhausted) {
      return { reserved: false, snapshot: pre }
    }
    this.inFlightDelegations += 1
    return { reserved: true, snapshot: this.snapshot() }
  }

  finalizeReservation(durationSecs: number): void {
    if (this.inFlightDelegations > 0) {
      this.inFlightDelegations -= 1
    }
    this.recordDelegation(durationSecs)
  }

  releaseReservation(): void {
    if (this.inFlightDelegations > 0) {
      this.inFlightDelegations -= 1
    }
  }

  recordDelegation(durationSecs: number): void {
    this.pruneExpired()
    const cleanDuration = Number.isFinite(durationSecs) && durationSecs > 0 ? durationSecs : 0
    this.completedRecords.push({ ts: this.now(), durationSecs: cleanDuration })
  }

  snapshot(): SubagentBudgetSnapshot {
    this.pruneExpired()
    const delegationsUsed = this.completedRecords.length
    let rawSum = 0
    for (const rec of this.completedRecords) {
      rawSum += rec.durationSecs
    }
    const cumulativeDurationSecs = Math.round(rawSum * 100) / 100
    const effectiveUsed = delegationsUsed + this.inFlightDelegations
    let exhaustedReason: string | null = null
    if (effectiveUsed >= this.maxDelegationsPerRun) {
      exhaustedReason = `本轮委派次数已达上限（${effectiveUsed}/${this.maxDelegationsPerRun}）`
    } else if (cumulativeDurationSecs >= this.maxCumulativeTimeoutSecs) {
      exhaustedReason = `本轮累计子智能体耗时已达上限（${cumulativeDurationSecs}s/${this.maxCumulativeTimeoutSecs}s）`
    }
    return {
      delegationsUsed,
      inFlightDelegations: this.inFlightDelegations,
      maxDelegationsPerRun: this.maxDelegationsPerRun,
      cacheHits: this.cacheHits,
      cumulativeDurationSecs,
      maxCumulativeTimeoutSecs: this.maxCumulativeTimeoutSecs,
      exhausted: exhaustedReason !== null,
      exhaustedReason,
    }
  }
}

export interface ProjectSubagentRuntimeState {
  memoCache: SubagentMemoCache
  budgetTracker: SubagentBudgetTracker
}

const sharedProjectSubagentPool = new Map<string, ProjectSubagentRuntimeState>()

function normalizePoolKey(workspacePath: string | null): string {
  return (workspacePath ?? "__default__").trim().replace(/\\/g, "/").toLowerCase()
}

/**
 * 获取或创建项目级纯内存子智能体缓存与预算熔断状态（跨 MainControl / Steward Ops Bridge 共享，零磁盘落盘）。
 */
export function getOrCreateSharedProjectSubagentState(
  workspacePath: string | null,
  options?: {
    maxDelegationsPerRun?: number
    maxCumulativeTimeoutSecs?: number
    budgetWindowMs?: number
    cacheTtlMs?: number
    now?: () => number
  },
): ProjectSubagentRuntimeState {
  const key = normalizePoolKey(workspacePath)
  const existing = sharedProjectSubagentPool.get(key)
  if (existing) {
    // 刷新 LRU 顺序
    sharedProjectSubagentPool.delete(key)
    sharedProjectSubagentPool.set(key, existing)
    return existing
  }
  if (sharedProjectSubagentPool.size >= MAX_SHARED_PROJECT_POOLS) {
    const oldest = sharedProjectSubagentPool.keys().next().value
    if (oldest !== undefined) sharedProjectSubagentPool.delete(oldest)
  }
  const created: ProjectSubagentRuntimeState = {
    memoCache: new SubagentMemoCache({ ttlMs: options?.cacheTtlMs, now: options?.now }),
    budgetTracker: new SubagentBudgetTracker({
      maxDelegationsPerRun: options?.maxDelegationsPerRun,
      maxCumulativeTimeoutSecs: options?.maxCumulativeTimeoutSecs,
      windowMs: options?.budgetWindowMs,
      now: options?.now,
    }),
  }
  sharedProjectSubagentPool.set(key, created)
  return created
}
