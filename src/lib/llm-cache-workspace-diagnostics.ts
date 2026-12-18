// MIT License - Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

import {
  PROMPT_CACHE_TTL_5M_MS,
  buildLlmTraceRequestKey,
  resolveCachePoolId,
  type LlmCachePoolId,
  type LlmPrefixDriftReason,
  type LlmRequestCacheTrace,
} from "./llm-request-trace"

export type CacheHealthLevel = "healthy" | "warn" | "critical" | "no_data"

export type WorkspaceCacheDriftCounts = Record<LlmPrefixDriftReason, number>

export interface WorkspaceCacheHealth {
  hitRate: CacheHealthLevel
  writeWaste: CacheHealthLevel
  drift: CacheHealthLevel
  overall: CacheHealthLevel
}

export interface WorkspaceCacheDiagnostics {
  workspaceRole: string
  poolId?: LlmCachePoolId
  requests: number
  hits: number
  misses: number
  coldStarts: number
  /** 剔除 cold_start 后的累计输入 token，作为 cacheHitRate 分母。 */
  inputTokens: number
  /** 剔除 cold_start 后的累计命中读 token，作为 cacheHitRate 分子。 */
  cacheReadTokens: number
  /** ΣcacheReadTokens / ΣinputTokens × 100（剔除 cold_start）。 */
  cacheHitRate: number
  cacheWriteTokens: number
  wastedCacheWriteTokens: number
  /** TTL 内零后续命中的 cacheWriteTokens / ΣcacheWriteTokens × 100。 */
  cacheWriteWasteRate: number
  driftCounts: WorkspaceCacheDriftCounts
  unexpectedDriftCount: number
  health: WorkspaceCacheHealth
}

export interface PoolBCrossModelWarning {
  detected: boolean
  /** 热池 B 中观测到的去重 `provider/model` 列表（字典序）。 */
  models: string[]
  /** 每个模型对应的热池 B 工作区角色列表（字典序）。 */
  rolesByModel: Record<string, string[]>
}

export interface WorkspaceCacheDiagnosticsSummary {
  byWorkspace: Record<string, WorkspaceCacheDiagnostics>
  overall: WorkspaceCacheDiagnostics
  /** 热池 B（写作/审校/改稿）跨模型分裂告警：不同模型间无法共享上游前缀缓存。 */
  poolBCrossModel: PoolBCrossModelWarning
}

const UNATTRIBUTED_WORKSPACE_ROLE = "unattributed"

function createEmptyDriftCounts(): WorkspaceCacheDriftCounts {
  return {
    cold_start: 0,
    ttl_expired: 0,
    tools_changed: 0,
    dynamic_leak: 0,
    key_collision: 0,
    compaction_reset: 0,
  }
}

function ratioPct(part: number, whole: number): number {
  if (!Number.isFinite(part) || !Number.isFinite(whole) || whole <= 0) return 0
  return (part / whole) * 100
}

function classifyHitRateHealth(cacheHitRate: number, inputTokens: number): CacheHealthLevel {
  if (inputTokens <= 0) return "no_data"
  if (cacheHitRate >= 80) return "healthy"
  if (cacheHitRate >= 55) return "warn"
  return "critical"
}

function classifyWriteWasteHealth(cacheWriteWasteRate: number, cacheWriteTokens: number): CacheHealthLevel {
  if (cacheWriteTokens <= 0) return "no_data"
  if (cacheWriteWasteRate <= 15) return "healthy"
  if (cacheWriteWasteRate <= 35) return "warn"
  return "critical"
}

function classifyDriftHealth(
  driftCounts: WorkspaceCacheDriftCounts,
  unexpectedDriftCount: number,
  evaluatedSamples: number,
): CacheHealthLevel {
  if (evaluatedSamples <= 0) return "no_data"
  if (driftCounts.dynamic_leak > 0 || driftCounts.tools_changed > 0 || unexpectedDriftCount >= 2) {
    return "critical"
  }
  if (unexpectedDriftCount === 1) return "warn"
  return "healthy"
}

const HEALTH_SEVERITY: Record<CacheHealthLevel, number> = {
  no_data: -1,
  healthy: 0,
  warn: 1,
  critical: 2,
}

function worstHealth(levels: readonly CacheHealthLevel[]): CacheHealthLevel {
  let worst: CacheHealthLevel = "no_data"
  for (const level of levels) {
    if (HEALTH_SEVERITY[level] > HEALTH_SEVERITY[worst]) {
      worst = level
    }
  }
  return worst
}

function sameWriteReuseBucket(a: LlmRequestCacheTrace, b: LlmRequestCacheTrace): boolean {
  const keyA = buildLlmTraceRequestKey(a)
  const keyB = buildLlmTraceRequestKey(b)
  if (keyA !== null || keyB !== null) {
    return keyA !== null && keyA === keyB
  }
  return (
    a.provider === b.provider
    && a.model === b.model
    && a.apiMode === b.apiMode
    && (a.workspaceRole ?? "") === (b.workspaceRole ?? "")
    && (a.promptCacheKey ?? "") === (b.promptCacheKey ?? "")
  )
}

function computeGroupDiagnostics(
  workspaceRole: string,
  groupTraces: readonly LlmRequestCacheTrace[],
): WorkspaceCacheDiagnostics {
  const sorted = [...groupTraces].sort((a, b) => a.startedAt - b.startedAt)
  const driftCounts = createEmptyDriftCounts()
  let requests = 0
  let hits = 0
  let misses = 0
  let coldStarts = 0
  let inputTokens = 0
  let cacheReadTokens = 0
  let cacheWriteTokens = 0
  let wastedCacheWriteTokens = 0
  let evaluatedDriftSamples = 0
  let detectedPoolId: LlmCachePoolId | undefined = resolveCachePoolId(workspaceRole)

  for (let i = 0; i < sorted.length; i += 1) {
    const trace = sorted[i]!
    if (!detectedPoolId && trace.poolId) detectedPoolId = trace.poolId
    if (trace.prefixDriftReason) {
      driftCounts[trace.prefixDriftReason] += 1
      evaluatedDriftSamples += 1
    } else if (trace.cacheHit !== undefined) {
      evaluatedDriftSamples += 1
    }

    const isColdStart = trace.prefixDriftReason === "cold_start"
    if (isColdStart) coldStarts += 1

    if (trace.cacheHit !== undefined) {
      requests += 1
      if (trace.cacheHit) hits += 1
      else misses += 1
    }

    if (!isColdStart) {
      inputTokens += trace.inputTokens ?? 0
      cacheReadTokens += trace.cacheReadTokens ?? trace.savedTokens ?? 0
    }

    const writeTok = trace.cacheWriteTokens ?? 0
    if (writeTok > 0) {
      cacheWriteTokens += writeTok
      const ttlMs = trace.effectiveTtlMs ?? PROMPT_CACHE_TTL_5M_MS
      let reusedInTtl = false
      for (let j = i + 1; j < sorted.length; j += 1) {
        const next = sorted[j]!
        const gapFromFinish = next.startedAt - trace.finishedAt
        if (gapFromFinish > ttlMs) break
        if (next.cacheHit === true && sameWriteReuseBucket(trace, next)) {
          reusedInTtl = true
          break
        }
      }
      if (!reusedInTtl) {
        wastedCacheWriteTokens += writeTok
      }
    }
  }

  const cacheHitRate = ratioPct(cacheReadTokens, inputTokens)
  const cacheWriteWasteRate = ratioPct(wastedCacheWriteTokens, cacheWriteTokens)
  const unexpectedDriftCount =
    driftCounts.tools_changed
    + driftCounts.dynamic_leak
    + driftCounts.key_collision
    + driftCounts.compaction_reset

  const hitRateHealth = classifyHitRateHealth(cacheHitRate, inputTokens)
  const writeWasteHealth = classifyWriteWasteHealth(cacheWriteWasteRate, cacheWriteTokens)
  const driftHealth = classifyDriftHealth(driftCounts, unexpectedDriftCount, evaluatedDriftSamples)

  return {
    workspaceRole,
    ...(detectedPoolId ? { poolId: detectedPoolId } : {}),
    requests,
    hits,
    misses,
    coldStarts,
    inputTokens,
    cacheReadTokens,
    cacheHitRate,
    cacheWriteTokens,
    wastedCacheWriteTokens,
    cacheWriteWasteRate,
    driftCounts,
    unexpectedDriftCount,
    health: {
      hitRate: hitRateHealth,
      writeWaste: writeWasteHealth,
      drift: driftHealth,
      overall: worstHealth([hitRateHealth, writeWasteHealth, driftHealth]),
    },
  }
}

function detectPoolBCrossModel(
  traces: readonly LlmRequestCacheTrace[],
): PoolBCrossModelWarning {
  const rolesByModelSets = new Map<string, Set<string>>()
  for (const trace of traces) {
    const poolId = trace.poolId ?? resolveCachePoolId(trace.workspaceRole)
    if (poolId !== "pool_b") continue
    const model = trace.model.trim()
    if (!model) continue
    const modelKey = `${trace.provider}/${model}`
    const role = trace.workspaceRole?.trim() || UNATTRIBUTED_WORKSPACE_ROLE
    let roleSet = rolesByModelSets.get(modelKey)
    if (!roleSet) {
      roleSet = new Set<string>()
      rolesByModelSets.set(modelKey, roleSet)
    }
    roleSet.add(role)
  }
  const models = [...rolesByModelSets.keys()].sort((a, b) => a.localeCompare(b))
  const rolesByModel: Record<string, string[]> = {}
  for (const modelKey of models) {
    rolesByModel[modelKey] = [...(rolesByModelSets.get(modelKey) ?? [])].sort((a, b) => a.localeCompare(b))
  }
  return {
    detected: models.length >= 2,
    models,
    rolesByModel,
  }
}

/**
 * 按 `workspaceRole`（及双热池 `poolId`）汇总 Prompt Cache 命中率、写浪费率与漂移根因健康度。
 */
export function summarizeCacheByWorkspace(
  traces: readonly LlmRequestCacheTrace[],
): WorkspaceCacheDiagnosticsSummary {
  const buckets: Record<string, LlmRequestCacheTrace[]> = {}
  for (const trace of traces) {
    const role = trace.workspaceRole?.trim() || UNATTRIBUTED_WORKSPACE_ROLE
    ;(buckets[role] ??= []).push(trace)
  }
  const byWorkspace: Record<string, WorkspaceCacheDiagnostics> = {}
  for (const [role, roleTraces] of Object.entries(buckets)) {
    byWorkspace[role] = computeGroupDiagnostics(role, roleTraces)
  }
  return {
    byWorkspace,
    overall: computeGroupDiagnostics("overall", traces),
    poolBCrossModel: detectPoolBCrossModel(traces),
  }
}
