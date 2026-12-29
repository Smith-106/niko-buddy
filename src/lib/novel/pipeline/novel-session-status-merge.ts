// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

/**
 * `.novel/status.json` 多 Subagent 并行写盘原子合流（纯函数，无磁盘 IO）。
 *
 * 严格保持 Check #16 单写者 Allowlist（仅 `novel-session-status.ts` 直写磁盘）：
 * 本模块仅负责：
 * 1. 识别底层 Rust `write_files_atomic` 的字节级 CAS 冲突错误；
 * 2. 在并发写冲突重试时提供退避时长计算；
 * 3. 对快照式并发写入执行确定性三方合流（`mergeConcurrentStatusUpdates`），
 *    保证 `external_draft_states`、`external_draft_revisions`（单调不降）、
 *    `stage_metrics`、`arc_settlement_completed`、`pending_rewrites`、
 *    `evidence_refs` 与 `chase_debt` 不丢写、不倒退。
 */

import { toErrorMessage } from "@/lib/utils"
import type { NovelSessionStatus } from "../novel-session-status"
import type {
  ArcSettlementRecord,
  ChaseDebt,
  ChaseDebtEvent,
  ExternalDraftReviewRoundEntry,
  ExternalDraftStatusEntry,
  StageMetricEntry,
} from "./novel-session-status-types"
import { mergeEvidenceRefs } from "../kernel/novel-status-construction"

export const MAX_STATUS_CAS_RETRIES = 8
const STATUS_CAS_RETRY_BACKOFF_MS = [8, 16, 32, 64, 128, 256, 400] as const
const STAGE_METRICS_MAX = 1024

const STATUS_CAS_CONFLICT_RE =
  /changed before staging|expected bytes mismatch|STATUS_CAS_CONFLICT|cas conflict/i

export function isStatusCasConflictError(err: unknown): boolean {
  return STATUS_CAS_CONFLICT_RE.test(toErrorMessage(err))
}

/**
 * 计算带等幅抖动（Equal Jitter）的 CAS 冲突重试退避时长，打散多代理同步碰撞风暴。
 * 取值区间：`[round(base * 0.5), base]`。
 */
export function computeStatusCasRetryDelayMs(
  attempt: number,
  rng: () => number = Math.random,
): number {
  const idx = Math.max(0, Math.min(attempt, STATUS_CAS_RETRY_BACKOFF_MS.length - 1))
  const base = STATUS_CAS_RETRY_BACKOFF_MS[idx]!
  const raw = rng()
  const clamped = Number.isFinite(raw) ? Math.max(0, Math.min(1, raw)) : 0.5
  return Math.max(1, Math.round(base * (0.5 + 0.5 * clamped)))
}

function isTerminalDraftStatus(status: ExternalDraftStatusEntry["draft_status"]): boolean {
  return status === "accepted" || status === "rejected"
}

function compareIsoTimestamps(a?: string, b?: string): number {
  const ta = a ? Date.parse(a) : Number.NaN
  const tb = b ? Date.parse(b) : Number.NaN
  if (Number.isFinite(ta) && Number.isFinite(tb)) {
    return ta - tb
  }
  return (a ?? "").localeCompare(b ?? "")
}

function mergeExternalDraftEntry(
  baseEntry: ExternalDraftStatusEntry | undefined,
  localEntry: ExternalDraftStatusEntry,
  latestEntry: ExternalDraftStatusEntry,
): ExternalDraftStatusEntry {
  // 终态（accepted / rejected）不可被旧 pending/ready 覆盖回退。
  const localTerminal = isTerminalDraftStatus(localEntry.draft_status)
  const latestTerminal = isTerminalDraftStatus(latestEntry.draft_status)
  if (latestTerminal && !localTerminal) return latestEntry
  if (localTerminal && !latestTerminal) return localEntry

  const cmp = compareIsoTimestamps(localEntry.updated_at, latestEntry.updated_at)
  if (cmp > 0) return localEntry
  if (cmp < 0) return latestEntry

  // 时间戳一致时，若 local 相对 base 有实质变化则保留 local，否则保留 latest。
  if (baseEntry && JSON.stringify(baseEntry) !== JSON.stringify(localEntry)) {
    return localEntry
  }
  return latestEntry
}

interface ThreeWayMapResult<T> {
  value: Record<string, T> | undefined
  /** 仅当存在结果条目或相对 base 发生三方删除时为 true，确保写回结果覆盖/清除 mergedBase 中的旧值。 */
  explicit: boolean
}

function isSameJsonValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (typeof a !== typeof b || a === null || b === null) return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i += 1) {
      if (!isSameJsonValue(a[i], b[i])) return false
    }
    return true
  }
  if (typeof a === "object") {
    const recA = a as Record<string, unknown>
    const recB = b as Record<string, unknown>
    const keysA = Object.keys(recA).filter((k) => recA[k] !== undefined)
    const keysB = Object.keys(recB).filter((k) => recB[k] !== undefined)
    if (keysA.length !== keysB.length) return false
    for (const k of keysA) {
      if (!Object.prototype.hasOwnProperty.call(recB, k)) return false
      if (!isSameJsonValue(recA[k], recB[k])) return false
    }
    return true
  }
  return false
}

function finalizeThreeWayMap<T>(
  merged: Record<string, T>,
  local: Record<string, T> | undefined,
  deletedAny: boolean,
): ThreeWayMapResult<T> {
  if (Object.keys(merged).length > 0) return { value: merged, explicit: true }
  if (deletedAny) return { value: local !== undefined ? {} : undefined, explicit: true }
  return { value: undefined, explicit: false }
}

function mergeExternalDraftStates(
  base: Record<string, ExternalDraftStatusEntry> | null,
  local: Record<string, ExternalDraftStatusEntry> | undefined,
  latest: Record<string, ExternalDraftStatusEntry> | undefined,
): ThreeWayMapResult<ExternalDraftStatusEntry> {
  if (!local && !latest) return { value: undefined, explicit: false }
  const merged: Record<string, ExternalDraftStatusEntry> = {}
  const keys = new Set([...Object.keys(latest ?? {}), ...Object.keys(local ?? {})])
  let deletedAny = false

  for (const draftId of keys) {
    const baseEntry = base?.[draftId]
    const localEntry = local?.[draftId]
    const latestEntry = latest?.[draftId]
    if (localEntry && latestEntry) {
      merged[draftId] = mergeExternalDraftEntry(baseEntry, localEntry, latestEntry)
      continue
    }
    if (latestEntry) {
      if (base !== null && baseEntry !== undefined && isSameJsonValue(baseEntry, latestEntry)) {
        deletedAny = true
        continue
      }
      merged[draftId] = latestEntry
      continue
    }
    if (localEntry) {
      if (base !== null && baseEntry !== undefined && isSameJsonValue(baseEntry, localEntry)) {
        deletedAny = true
        continue
      }
      merged[draftId] = localEntry
    }
  }
  return finalizeThreeWayMap(merged, local, deletedAny)
}

function toValidRevisionCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined
}

function resolveThreeWayRevisionValue(
  baseVal: number | undefined,
  localVal: number | undefined,
  latestVal: number | undefined,
  localNewer: boolean,
): { value: number | undefined; deleted: boolean } {
  if (localVal !== undefined && latestVal !== undefined) {
    if (baseVal === undefined) return { value: Math.max(localVal, latestVal), deleted: false }
    if (localVal === baseVal) return { value: latestVal, deleted: false }
    if (latestVal === baseVal) return { value: localVal, deleted: false }
    if (localVal >= baseVal && latestVal >= baseVal) {
      return { value: Math.max(localVal, latestVal), deleted: false }
    }
    return { value: localNewer ? localVal : latestVal, deleted: false }
  }
  if (latestVal !== undefined) {
    return baseVal !== undefined && latestVal === baseVal
      ? { value: undefined, deleted: true }
      : { value: latestVal, deleted: false }
  }
  if (localVal !== undefined) {
    return baseVal !== undefined && localVal === baseVal
      ? { value: undefined, deleted: true }
      : { value: localVal, deleted: false }
  }
  return { value: undefined, deleted: false }
}

function mergeExternalDraftRevisions(
  base: Record<string, number> | null,
  local: Record<string, number> | undefined,
  latest: Record<string, number> | undefined,
  localNewer: boolean,
): ThreeWayMapResult<number> {
  if (!local && !latest) return { value: undefined, explicit: false }
  const merged: Record<string, number> = {}
  const keys = new Set([...Object.keys(latest ?? {}), ...Object.keys(local ?? {})])
  let deletedAny = false

  for (const key of keys) {
    const baseVal = base !== null ? toValidRevisionCount(base[key]) : undefined
    const resolved = resolveThreeWayRevisionValue(
      baseVal,
      toValidRevisionCount(local?.[key]),
      toValidRevisionCount(latest?.[key]),
      localNewer,
    )
    if (resolved.value !== undefined) {
      merged[key] = resolved.value
    } else if (resolved.deleted) {
      deletedAny = true
    }
  }
  return finalizeThreeWayMap(merged, local, deletedAny)
}

function isDeletedFromBase<T>(
  base: Record<string, T> | null,
  key: string,
  presentVal: T | undefined,
  missingVal: T | undefined,
): boolean {
  if (base === null || missingVal !== undefined || presentVal === undefined) return false
  const baseVal = base[key]
  return baseVal !== undefined && isSameJsonValue(baseVal, presentVal)
}

function mergeReviewRoundLists(
  localList: ExternalDraftReviewRoundEntry[] | undefined,
  latestList: ExternalDraftReviewRoundEntry[] | undefined,
): ExternalDraftReviewRoundEntry[] {
  const byRound = new Map<number, ExternalDraftReviewRoundEntry>()
  for (const item of latestList ?? []) byRound.set(item.round, item)
  for (const item of localList ?? []) {
    const prev = byRound.get(item.round)
    if (!prev || compareIsoTimestamps(item.updatedAt, prev.updatedAt) >= 0) {
      byRound.set(item.round, item)
    }
  }
  return [...byRound.values()].sort((a, b) => a.round - b.round).slice(-20)
}

function mergeExternalDraftReviewHistory(
  base: Record<string, ExternalDraftReviewRoundEntry[]> | null,
  local: Record<string, ExternalDraftReviewRoundEntry[]> | undefined,
  latest: Record<string, ExternalDraftReviewRoundEntry[]> | undefined,
): ThreeWayMapResult<ExternalDraftReviewRoundEntry[]> {
  if (!local && !latest) return { value: undefined, explicit: false }
  const merged: Record<string, ExternalDraftReviewRoundEntry[]> = {}
  const keys = new Set([...Object.keys(latest ?? {}), ...Object.keys(local ?? {})])
  let deletedAny = false

  for (const key of keys) {
    const localList = local?.[key]
    const latestList = latest?.[key]
    if (isDeletedFromBase(base, key, latestList, localList) || isDeletedFromBase(base, key, localList, latestList)) {
      deletedAny = true
      continue
    }
    const list = mergeReviewRoundLists(localList, latestList)
    if (list.length > 0) merged[key] = list
  }
  return finalizeThreeWayMap(merged, local, deletedAny)
}

function stageMetricFingerprint(entry: StageMetricEntry): string {
  return JSON.stringify([
    entry.stage,
    entry.chapterId ?? "",
    entry.timestamp ?? "",
    entry.tokenCost ?? null,
    entry.inputTokens ?? null,
    entry.outputTokens ?? null,
    entry.latencyMs ?? null,
    entry.partial ?? false,
  ])
}

function mergeStageMetrics(
  local: StageMetricEntry[] | undefined,
  latest: StageMetricEntry[] | undefined,
): StageMetricEntry[] | undefined {
  if (!local && !latest) return undefined
  const combined: StageMetricEntry[] = []
  const seen = new Set<string>()
  for (const item of [...(latest ?? []), ...(local ?? [])]) {
    const fp = stageMetricFingerprint(item)
    if (seen.has(fp)) continue
    seen.add(fp)
    combined.push(item)
  }
  return combined.length > STAGE_METRICS_MAX
    ? combined.slice(-STAGE_METRICS_MAX)
    : combined
}

function mergeArcSettlements(
  local: Record<string, ArcSettlementRecord> | undefined,
  latest: Record<string, ArcSettlementRecord> | undefined,
): Record<string, ArcSettlementRecord> | undefined {
  if (!local && !latest) return undefined
  const merged: Record<string, ArcSettlementRecord> = { ...(latest ?? {}) }
  if (local) {
    for (const [key, localRec] of Object.entries(local)) {
      const latestRec = merged[key]
      if (!latestRec) {
        merged[key] = localRec
      } else {
        const cmp = compareIsoTimestamps(localRec.updated_at, latestRec.updated_at)
        const updatedAt = cmp >= 0 ? localRec.updated_at : latestRec.updated_at
        merged[key] = {
          arc_review: Boolean(latestRec.arc_review || localRec.arc_review),
          arc_summary: Boolean(latestRec.arc_summary || localRec.arc_summary),
          volume_summary: Boolean(latestRec.volume_summary || localRec.volume_summary),
          ...(updatedAt ? { updated_at: updatedAt } : {}),
        }
      }
    }
  }
  return Object.keys(merged).length > 0 ? merged : undefined
}

function mergePendingRewrites(
  base: number[] | undefined,
  local: number[] | undefined,
  latest: number[] | undefined,
): number[] | undefined {
  if (!local && !latest) return undefined
  const baseSet = new Set(base ?? [])
  const localSet = new Set(local ?? [])
  const latestSet = new Set(latest ?? [])
  const result = new Set<number>(latestSet)

  for (const ch of localSet) {
    if (!baseSet.has(ch)) result.add(ch)
  }
  for (const ch of baseSet) {
    if (!localSet.has(ch)) result.delete(ch)
  }
  return [...result].sort((a, b) => a - b)
}

function mergeChaseDebt(
  local: NovelSessionStatus["chase_debt"],
  latest: NovelSessionStatus["chase_debt"],
): NovelSessionStatus["chase_debt"] {
  if (!local) return latest
  if (!latest) return local
  const debtMap = new Map<string, ChaseDebt>()
  for (const d of latest.debts) debtMap.set(d.id, d)
  for (const d of local.debts) {
    const prev = debtMap.get(d.id)
    if (!prev) {
      debtMap.set(d.id, d)
    } else if (prev.status === "paid" || prev.status === "written_off") {
      debtMap.set(d.id, prev)
    } else {
      debtMap.set(d.id, d)
    }
  }
  const eventSeen = new Set<string>()
  const events: ChaseDebtEvent[] = []
  for (const ev of [...latest.debt_events, ...local.debt_events]) {
    const key = `${ev.debt_id}|${ev.event_type}|${ev.chapter}|${ev.amount}|${ev.note ?? ""}`
    if (eventSeen.has(key)) continue
    eventSeen.add(key)
    events.push(ev)
  }
  const updatedAt =
    compareIsoTimestamps(local.updated_at, latest.updated_at) >= 0
      ? local.updated_at
      : latest.updated_at
  return {
    debts: [...debtMap.values()],
    debt_events: events,
    updated_at: updatedAt,
  }
}

const THREE_WAY_DIFF_KEYS = [
  "status",
  "active_step_index",
  "current_task",
  "draft",
  "decision_gates",
  "dimension_results",
  "resume_checkpoint",
  "step_digest",
  "draft_auto_arm",
  "avoid_ai_summary",
  "review_job",
  "l9_lift_report",
] as const

function mergeThreeWayTopLevelFields(
  base: NovelSessionStatus | null,
  local: NovelSessionStatus,
  latest: NovelSessionStatus,
  localNewer: boolean,
): NovelSessionStatus {
  if (!base) {
    return localNewer ? { ...latest, ...local } : { ...local, ...latest }
  }
  // 三方按字段 diff：仅当 local 相对 base 确实修改了某字段时才覆写 latest；
  // 否则保留 latest 的并发更新，避免旧快照的未改字段覆盖兄弟写入。
  const merged: Record<string, unknown> = { ...latest }
  const baseRec = base as unknown as Record<string, unknown>
  const localRec = local as unknown as Record<string, unknown>
  const latestRec = latest as unknown as Record<string, unknown>
  for (const key of THREE_WAY_DIFF_KEYS) {
    const localChanged = JSON.stringify(baseRec[key]) !== JSON.stringify(localRec[key])
    const latestChanged = JSON.stringify(baseRec[key]) !== JSON.stringify(latestRec[key])
    if (localChanged && (!latestChanged || localNewer)) {
      if (localRec[key] === undefined) delete merged[key]
      else merged[key] = localRec[key]
    }
  }
  return merged as unknown as NovelSessionStatus
}

/**
 * 确定性三方合流：以 `latest`（磁盘最新真源）为底盘，叠加 `local` 相对 `base` 的并发增量。
 *
 * 保护核心多 Subagent 共享集合字段（外部草稿表、硬熔断修订计数、阶段指标、弧末结算、
 * 待改写章队列、证据引用与追读债务），同时在 `base !== null` 时对顶层标量/对象字段执行三方 diff 合流，
 * 确保任一并行 Subagent 写入永不覆盖兄弟 Subagent 产物。
 */
function pickBaseMap<T>(
  base: NovelSessionStatus | null,
  getter: (status: NovelSessionStatus) => Record<string, T> | undefined,
): Record<string, T> | null {
  return base ? (getter(base) ?? {}) : null
}

function applyOptionalField<T extends object, K extends keyof T>(
  target: T,
  key: K,
  resolved: { value: T[K] | undefined; explicit: boolean },
): void {
  if (!resolved.explicit) return
  if (resolved.value === undefined) {
    delete target[key]
  } else {
    target[key] = resolved.value
  }
}

export function mergeConcurrentStatusUpdates(
  base: NovelSessionStatus | null,
  local: NovelSessionStatus,
  latest: NovelSessionStatus,
): NovelSessionStatus {
  const localNewer = compareIsoTimestamps(local.updated_at, latest.updated_at) >= 0
  const mergedBase = mergeThreeWayTopLevelFields(base, local, latest, localNewer)
  const externalStates = mergeExternalDraftStates(
    pickBaseMap(base, (s) => s.external_draft_states),
    local.external_draft_states,
    latest.external_draft_states,
  )
  const externalRevisions = mergeExternalDraftRevisions(
    pickBaseMap(base, (s) => s.external_draft_revisions),
    local.external_draft_revisions,
    latest.external_draft_revisions,
    localNewer,
  )
  const externalFuseExtensions = mergeExternalDraftRevisions(
    pickBaseMap(base, (s) => s.external_draft_fuse_extensions),
    local.external_draft_fuse_extensions,
    latest.external_draft_fuse_extensions,
    localNewer,
  )
  const externalReviewHistory = mergeExternalDraftReviewHistory(
    pickBaseMap(base, (s) => s.external_draft_review_history),
    local.external_draft_review_history,
    latest.external_draft_review_history,
  )
  const stageMetrics = mergeStageMetrics(local.stage_metrics, latest.stage_metrics)
  const arcSettlements = mergeArcSettlements(
    local.arc_settlement_completed,
    latest.arc_settlement_completed,
  )
  const pendingRewrites = mergePendingRewrites(
    base?.pending_rewrites,
    local.pending_rewrites,
    latest.pending_rewrites,
  )
  const chaseDebt = mergeChaseDebt(local.chase_debt, latest.chase_debt)
  const evidenceRefs = mergeEvidenceRefs(...latest.evidence_refs, ...local.evidence_refs)

  const result: NovelSessionStatus = {
    ...mergedBase,
    updated_at: localNewer ? local.updated_at : latest.updated_at,
    evidence_refs: evidenceRefs,
    ...(stageMetrics ? { stage_metrics: stageMetrics } : {}),
    ...(arcSettlements ? { arc_settlement_completed: arcSettlements } : {}),
    ...(pendingRewrites !== undefined ? { pending_rewrites: pendingRewrites } : {}),
    ...(chaseDebt ? { chase_debt: chaseDebt } : {}),
    ...(latest.book_completed || local.book_completed ? { book_completed: true } : {}),
  }
  applyOptionalField(result, "external_draft_states", externalStates)
  applyOptionalField(result, "external_draft_revisions", externalRevisions)
  applyOptionalField(result, "external_draft_fuse_extensions", externalFuseExtensions)
  applyOptionalField(result, "external_draft_review_history", externalReviewHistory)
  return result
}

/** 通用 `.novel/status.json` CAS 冲突指数退避重试包装器（最多 `MAX_STATUS_CAS_RETRIES` 次）。 */
export async function runWithCasConflictRetry<T>(
  statusFilePath: string,
  actionLabel: string,
  task: () => Promise<T>,
  formatError: (err: unknown) => string,
): Promise<T> {
  for (let attempt = 0; attempt <= MAX_STATUS_CAS_RETRIES; attempt += 1) {
    try {
      return await task()
    } catch (err) {
      if (!isStatusCasConflictError(err) || attempt >= MAX_STATUS_CAS_RETRIES) {
        if (isStatusCasConflictError(err)) {
          throw new Error(
            `STATUS_CAS_CONFLICT_EXHAUSTED: .novel/status.json ${actionLabel} CAS 重试 ${MAX_STATUS_CAS_RETRIES} 次后仍冲突（${statusFilePath}）: ${formatError(err)}`,
          )
        }
        throw err
      }
      await new Promise((resolve) => setTimeout(resolve, computeStatusCasRetryDelayMs(attempt)))
    }
  }
  throw new Error(`STATUS_CAS_CONFLICT_EXHAUSTED: ${statusFilePath}`)
}
