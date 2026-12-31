// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * 章节流水线遥测存储与聚合查询（Issue #117，`.novel/telemetry/pipeline-telemetry.json`）。
 *
 * 职责：
 * - 单写者原子落盘，采用上限 500 条的环形缓冲（ring buffer），避免 `.novel/` 随长篇膨胀；
 * - 追踪写作状态机流转（`draft -> gate -> blind_review -> patch -> commit`）；
 * - 量化输出首过率（firstPassRate）、平均返工轮次（avgReworkRounds）、TOP 阻塞门控
 *   （topBlockingGates）及分阶段耗时分布（p50 / p90 / avg / max）。
 */

import { createDirectory, readFile, writeFileAtomic } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import { withProjectLock } from "../novel-locks"
import { isDefaultMissingFileError } from "../projection-store"

const PIPELINE_TELEMETRY_SCHEMA_VERSION = 1 as const
const PIPELINE_TELEMETRY_FILE = ".novel/telemetry/pipeline-telemetry.json"
const MAX_PIPELINE_TELEMETRY_EVENTS = 500
const DEFAULT_RECENT_EVENTS_LIMIT = 20

const PIPELINE_TELEMETRY_STAGES = [
  "draft",
  "gate",
  "blind_review",
  "patch",
  "commit",
] as const

export type PipelineTelemetryStage = (typeof PIPELINE_TELEMETRY_STAGES)[number]

const PIPELINE_TELEMETRY_OUTCOMES = ["pass", "fail", "rework"] as const

export type PipelineTelemetryOutcome = (typeof PIPELINE_TELEMETRY_OUTCOMES)[number]

export type PipelineTelemetryFailureCategory = "content" | "infra"

export interface PipelineTelemetryEventInput {
  chapterNumber: number
  stage: PipelineTelemetryStage
  outcome: PipelineTelemetryOutcome
  durationMs?: number
  blockingGates?: string[]
  reworkRound?: number
  /** 为 true 时表示单次轻微错字/标点微调 patch，不销毁首过率也不计入实质返工轮次（#217-6）。 */
  minorPatch?: boolean
  /** 区分内容门控失败与非内容基础设施失败（如超时、瞬态租约/并发冲突，#217-6）。 */
  failureCategory?: PipelineTelemetryFailureCategory
  actor?: string
  timestamp?: string
}

export interface PipelineTelemetryEvent {
  id: string
  chapterNumber: number
  stage: PipelineTelemetryStage
  outcome: PipelineTelemetryOutcome
  durationMs?: number
  blockingGates: string[]
  reworkRound: number
  minorPatch?: boolean
  failureCategory?: PipelineTelemetryFailureCategory
  actor?: string
  timestamp: string
}

export interface PipelineTelemetryStore {
  schemaVersion: 1
  maxEvents: number
  totalRecorded: number
  events: PipelineTelemetryEvent[]
  updatedAt: string
}

export interface RecordPipelineTelemetryResult {
  event: PipelineTelemetryEvent
  totalStored: number
  totalRecorded: number
}

export interface QueryPipelineTelemetryOptions {
  fromChapter?: number
  toChapter?: number
  lastNChapters?: number
  recentLimit?: number
}

export interface BlockingGateFrequency {
  gate: string
  count: number
  share: number
}

export interface StageDurationStats {
  count: number
  p50: number
  p90: number
  avg: number
  max: number
}

export interface PipelineTelemetryReport {
  projectPath: string
  totalEvents: number
  totalChaptersTracked: number
  firstPassRate: number
  avgReworkRounds: number
  topBlockingGates: BlockingGateFrequency[]
  stageDurationDistribution: Partial<Record<PipelineTelemetryStage, StageDurationStats>>
  recentEvents: PipelineTelemetryEvent[]
}

const VALID_STAGES = new Set<string>(PIPELINE_TELEMETRY_STAGES)
const VALID_OUTCOMES = new Set<string>(PIPELINE_TELEMETRY_OUTCOMES)
const NON_MISSING_IO_RE = /\b(EACCES|EPERM|EBUSY|EMFILE|ENFILE|EIO|EISDIR|ENOSPC|EROFS|INVALID_UTF8)\b/i
const NON_CONTENT_FAILURE_GATE_RE =
  /^(?:[A-Z0-9_]*_)?(?:TIMEOUT|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ABORT_ERR|EBUSY|LEASE_CONFLICT|DRAFT_SHA256_MISMATCH|BRIDGE_UNLOADING|PROJECT_DRIFT|UNKNOWN_ERROR)$/i

function isNonContentFailureEvent(ev: Pick<PipelineTelemetryEvent, "outcome" | "blockingGates" | "failureCategory">): boolean {
  if (ev.outcome !== "fail") return false
  if (ev.failureCategory === "infra") return true
  if (ev.failureCategory === "content") return false
  return ev.blockingGates.length > 0 && ev.blockingGates.every((gate) => NON_CONTENT_FAILURE_GATE_RE.test(gate))
}

function isMinorTypoPatchEvent(ev: Pick<PipelineTelemetryEvent, "stage" | "outcome" | "minorPatch">): boolean {
  return ev.stage === "patch" && ev.minorPatch === true && ev.outcome === "pass"
}

function inferNextReworkRound(
  existingEvents: readonly PipelineTelemetryEvent[],
  incoming: Pick<PipelineTelemetryEvent, "chapterNumber" | "stage" | "outcome" | "blockingGates" | "minorPatch" | "failureCategory">,
): number {
  const chapterHistory = existingEvents.filter((ev) => ev.chapterNumber === incoming.chapterNumber)
  if (chapterHistory.length === 0) return 1

  let currentRound = 1
  for (const ev of chapterHistory) {
    if (ev.reworkRound > currentRound) currentRound = ev.reworkRound
  }

  // 非内容基础设施失败（超时/租约冲突/并发 SHA 错配）不推进返工轮次
  if (isNonContentFailureEvent(incoming)) {
    return currentRound
  }

  const currentRoundEvents = chapterHistory.filter((ev) => ev.reworkRound === currentRound)
  const hadContentFailure = currentRoundEvents.some(
    (ev) => (ev.outcome === "fail" && !isNonContentFailureEvent(ev)) || ev.outcome === "rework",
  )

  // 无前置内容失败时的轻微 typo patch 不推进返工轮次
  if (isMinorTypoPatchEvent(incoming) && !hadContentFailure) {
    return currentRound
  }

  if (hadContentFailure) {
    const isReworkAttempt =
      incoming.stage === "draft"
      || incoming.stage === "patch"
      || currentRoundEvents.some((ev) => ev.stage === incoming.stage)
      || (incoming.stage === "commit" && incoming.outcome === "pass")
    if (isReworkAttempt) {
      return currentRound + 1
    }
    return currentRound
  }

  // 无显式前置门控失败但发生实质性 patch（相对已有 draft / 实质 patch），推进至下一轮次
  const hadSubstantiveWrite = currentRoundEvents.some(
    (ev) => ev.stage === "draft" || (ev.stage === "patch" && !ev.minorPatch),
  )
  if (incoming.stage === "patch" && !incoming.minorPatch && hadSubstantiveWrite) {
    return currentRound + 1
  }

  return currentRound
}

function normalizeProjectRoot(projectPath: string): string {
  return normalizePath(projectPath).replace(/\/+$/, "")
}

export function pipelineTelemetryFilePath(projectPath: string): string {
  return `${normalizeProjectRoot(projectPath)}/${PIPELINE_TELEMETRY_FILE}`
}

function pipelineTelemetryLockKey(projectPath: string): string {
  return `pipeline-telemetry:${normalizeProjectRoot(projectPath)}`
}

function createEmptyPipelineTelemetryStore(): PipelineTelemetryStore {
  return {
    schemaVersion: PIPELINE_TELEMETRY_SCHEMA_VERSION,
    maxEvents: MAX_PIPELINE_TELEMETRY_EVENTS,
    totalRecorded: 0,
    events: [],
    updatedAt: "",
  }
}

function isMissingStoreFileError(err: unknown): boolean {
  if (isDefaultMissingFileError(err)) return true
  if (err instanceof SyntaxError) return false
  const msg = toErrorMessage(err)
  return /\bNotFound\b/.test(msg) && !NON_MISSING_IO_RE.test(msg)
}

function normalizeBlockingGates(raw?: readonly string[]): string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== "string") continue
    const trimmed = item.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

function isValidStoredEventCore(rec: Record<string, unknown>): boolean {
  const hasId = typeof rec.id === "string" && rec.id.length > 0
  const hasCh = typeof rec.chapterNumber === "number" && Number.isSafeInteger(rec.chapterNumber) && rec.chapterNumber >= 1
  const hasStage = typeof rec.stage === "string" && VALID_STAGES.has(rec.stage)
  const hasOutcome = typeof rec.outcome === "string" && VALID_OUTCOMES.has(rec.outcome)
  const hasTs = typeof rec.timestamp === "string"
  return hasId && hasCh && hasStage && hasOutcome && hasTs
}

function parseOptionalTelemetryExtras(rec: Record<string, unknown>) {
  const durationMs =
    typeof rec.durationMs === "number" && Number.isFinite(rec.durationMs) && rec.durationMs >= 0
      ? rec.durationMs
      : undefined
  const reworkRound =
    typeof rec.reworkRound === "number" && Number.isSafeInteger(rec.reworkRound) && rec.reworkRound >= 1
      ? rec.reworkRound
      : 1
  const minorPatch = rec.minorPatch === true ? true : undefined
  const failureCategory: PipelineTelemetryFailureCategory | undefined =
    rec.failureCategory === "content" || rec.failureCategory === "infra"
      ? rec.failureCategory
      : undefined
  const actor = typeof rec.actor === "string" && rec.actor.trim() ? rec.actor.trim() : undefined
  return { durationMs, reworkRound, minorPatch, failureCategory, actor }
}

function parseStoredEvent(raw: unknown, idx: number): PipelineTelemetryEvent {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`Corrupt ${PIPELINE_TELEMETRY_FILE}: event[${idx}] must be an object`)
  }
  const rec = raw as Record<string, unknown>
  if (!isValidStoredEventCore(rec)) {
    throw new Error(`Corrupt ${PIPELINE_TELEMETRY_FILE}: invalid event[${idx}]`)
  }
  const { durationMs, reworkRound, minorPatch, failureCategory, actor } = parseOptionalTelemetryExtras(rec)
  return {
    id: rec.id as string,
    chapterNumber: rec.chapterNumber as number,
    stage: rec.stage as PipelineTelemetryStage,
    outcome: rec.outcome as PipelineTelemetryOutcome,
    ...(durationMs !== undefined ? { durationMs } : {}),
    blockingGates: normalizeBlockingGates(rec.blockingGates as string[] | undefined),
    reworkRound,
    ...(minorPatch !== undefined ? { minorPatch } : {}),
    ...(failureCategory !== undefined ? { failureCategory } : {}),
    ...(actor !== undefined ? { actor } : {}),
    timestamp: rec.timestamp as string,
  }
}

function parseTelemetryStoreRaw(raw: string): PipelineTelemetryStore {
  const parsed: unknown = JSON.parse(raw.replace(/^\uFEFF/, ""))
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Corrupt ${PIPELINE_TELEMETRY_FILE}: root must be a JSON object`)
  }
  const obj = parsed as Record<string, unknown>
  if (obj.schemaVersion !== PIPELINE_TELEMETRY_SCHEMA_VERSION) {
    throw new Error(
      `Corrupt ${PIPELINE_TELEMETRY_FILE}: unsupported schemaVersion ${String(obj.schemaVersion)}`,
    )
  }
  if (!Array.isArray(obj.events)) {
    throw new Error(`Corrupt ${PIPELINE_TELEMETRY_FILE}: events must be an array`)
  }
  const events = obj.events.map((item, idx) => parseStoredEvent(item, idx))
  const totalRecorded =
    typeof obj.totalRecorded === "number" && Number.isSafeInteger(obj.totalRecorded) && obj.totalRecorded >= events.length
      ? obj.totalRecorded
      : events.length
  return {
    schemaVersion: PIPELINE_TELEMETRY_SCHEMA_VERSION,
    maxEvents: MAX_PIPELINE_TELEMETRY_EVENTS,
    totalRecorded,
    events,
    updatedAt: typeof obj.updatedAt === "string" ? obj.updatedAt : "",
  }
}

async function readTelemetryStoreUnlocked(projectPath: string): Promise<PipelineTelemetryStore> {
  const filePath = pipelineTelemetryFilePath(projectPath)
  let raw: string
  try {
    raw = await readFile(filePath)
  } catch (err) {
    if (isMissingStoreFileError(err)) {
      return createEmptyPipelineTelemetryStore()
    }
    const detail = toErrorMessage(err)
    logger.warn("pipeline-telemetry", "Failed to read pipeline-telemetry.json (fail-closed)", {
      projectPath,
      error: detail,
    })
    throw new Error(`Failed to read ${PIPELINE_TELEMETRY_FILE}: ${detail}`)
  }
  if (!raw || !raw.trim()) {
    throw new Error(`Corrupt ${PIPELINE_TELEMETRY_FILE}: file is empty`)
  }
  try {
    return parseTelemetryStoreRaw(raw)
  } catch (err) {
    const detail = toErrorMessage(err)
    logger.warn("pipeline-telemetry", "Corrupt pipeline-telemetry.json (fail-closed)", {
      projectPath,
      error: detail,
    })
    throw new Error(
      detail.startsWith("Corrupt ") ? detail : `Corrupt ${PIPELINE_TELEMETRY_FILE}: ${detail}`,
    )
  }
}

async function writeTelemetryStoreUnlocked(
  projectPath: string,
  store: PipelineTelemetryStore,
  timestamp: string,
): Promise<void> {
  const root = normalizeProjectRoot(projectPath)
  await createDirectory(`${root}/.novel/telemetry`)
  const payload: PipelineTelemetryStore = {
    schemaVersion: PIPELINE_TELEMETRY_SCHEMA_VERSION,
    maxEvents: MAX_PIPELINE_TELEMETRY_EVENTS,
    totalRecorded: store.totalRecorded,
    events: store.events,
    updatedAt: timestamp,
  }
  await writeFileAtomic(
    pipelineTelemetryFilePath(projectPath),
    `${JSON.stringify(payload, null, 2)}\n`,
  )
}

function validateEventInput(input: PipelineTelemetryEventInput): void {
  if (!Number.isSafeInteger(input.chapterNumber) || input.chapterNumber < 1) {
    throw new Error(`Invalid chapterNumber: ${String(input.chapterNumber)}`)
  }
  if (!VALID_STAGES.has(input.stage)) {
    throw new Error(`Invalid pipeline stage: ${String(input.stage)}`)
  }
  if (!VALID_OUTCOMES.has(input.outcome)) {
    throw new Error(`Invalid pipeline outcome: ${String(input.outcome)}`)
  }
  if (
    input.durationMs !== undefined &&
    (typeof input.durationMs !== "number" || !Number.isFinite(input.durationMs) || input.durationMs < 0)
  ) {
    throw new Error(`Invalid durationMs: ${String(input.durationMs)}`)
  }
  if (
    input.reworkRound !== undefined &&
    (!Number.isSafeInteger(input.reworkRound) || input.reworkRound < 1)
  ) {
    throw new Error(`Invalid reworkRound: ${String(input.reworkRound)}`)
  }
}

/** 记录一条章节流水线遥测事件（上限 500 条环形缓冲，原子落盘）。 */
export async function recordPipelineTelemetryEvent(
  projectPath: string,
  event: PipelineTelemetryEventInput,
): Promise<RecordPipelineTelemetryResult> {
  validateEventInput(event)
  const timestamp = event.timestamp?.trim() || new Date().toISOString()

  return withProjectLock(pipelineTelemetryLockKey(projectPath), async () => {
    const store = await readTelemetryStoreUnlocked(projectPath)
    const nextSeq = store.totalRecorded + 1
    const normalizedGates = normalizeBlockingGates(event.blockingGates)
    const minorPatch = event.minorPatch === true ? true : undefined
    const failureCategory = event.failureCategory
    const resolvedReworkRound =
      event.reworkRound
      ?? inferNextReworkRound(store.events, {
        chapterNumber: event.chapterNumber,
        stage: event.stage,
        outcome: event.outcome,
        blockingGates: normalizedGates,
        minorPatch,
        failureCategory,
      })
    const record: PipelineTelemetryEvent = {
      id: `pt-${nextSeq}`,
      chapterNumber: event.chapterNumber,
      stage: event.stage,
      outcome: event.outcome,
      ...(event.durationMs !== undefined ? { durationMs: Math.round(event.durationMs) } : {}),
      blockingGates: normalizedGates,
      reworkRound: resolvedReworkRound,
      ...(minorPatch !== undefined ? { minorPatch } : {}),
      ...(failureCategory !== undefined ? { failureCategory } : {}),
      ...(event.actor?.trim() ? { actor: event.actor.trim() } : {}),
      timestamp,
    }

    const appended = [...store.events, record]
    const trimmed =
      appended.length > MAX_PIPELINE_TELEMETRY_EVENTS
        ? appended.slice(appended.length - MAX_PIPELINE_TELEMETRY_EVENTS)
        : appended

    const nextStore: PipelineTelemetryStore = {
      ...store,
      totalRecorded: nextSeq,
      events: trimmed,
      updatedAt: timestamp,
    }
    await writeTelemetryStoreUnlocked(projectPath, nextStore, timestamp)
    return {
      event: record,
      totalStored: trimmed.length,
      totalRecorded: nextSeq,
    }
  })
}

function filterTelemetryEvents(
  events: readonly PipelineTelemetryEvent[],
  options?: QueryPipelineTelemetryOptions,
): PipelineTelemetryEvent[] {
  let filtered = events.filter((event) => {
    if (options?.fromChapter !== undefined && event.chapterNumber < options.fromChapter) {
      return false
    }
    if (options?.toChapter !== undefined && event.chapterNumber > options.toChapter) {
      return false
    }
    return true
  })

  if (options?.lastNChapters !== undefined && options.lastNChapters >= 1) {
    const distinctChapters = [...new Set(filtered.map((e) => e.chapterNumber))].sort((a, b) => a - b)
    const kept = new Set(distinctChapters.slice(-options.lastNChapters))
    filtered = filtered.filter((e) => kept.has(e.chapterNumber))
  }
  return filtered
}

function computeNearestRankPercentile(sortedValues: readonly number[], percentile: number): number {
  if (sortedValues.length === 0) return 0
  const rank = Math.ceil((percentile / 100) * sortedValues.length)
  const idx = Math.max(0, Math.min(sortedValues.length - 1, rank - 1))
  return sortedValues[idx]!
}

function summarizeChapterTelemetryEvents(
  chapterEvents: readonly PipelineTelemetryEvent[],
): { firstPass: boolean; reworkRounds: number } {
  let maxRound = 1
  let hasContentFailOrRework = false
  let hasPass = false
  let substantivePatchEvents = 0
  let contentRejectionEvents = 0

  for (const ev of chapterEvents) {
    if (ev.reworkRound > maxRound) maxRound = ev.reworkRound
    if (ev.outcome === "pass") hasPass = true
    if (ev.outcome === "fail") {
      if (!isNonContentFailureEvent(ev)) {
        hasContentFailOrRework = true
        contentRejectionEvents += 1
      }
      continue
    }
    if (ev.stage === "patch") {
      if (ev.outcome === "rework" || !isMinorTypoPatchEvent(ev)) {
        hasContentFailOrRework = true
        substantivePatchEvents += 1
      }
      continue
    }
    if (ev.outcome === "rework") {
      hasContentFailOrRework = true
      contentRejectionEvents += 1
    }
  }

  return {
    firstPass: hasPass && !hasContentFailOrRework && maxRound <= 1,
    reworkRounds: Math.max(maxRound - 1, substantivePatchEvents, contentRejectionEvents),
  }
}

function computeChapterMetrics(
  events: readonly PipelineTelemetryEvent[],
): { totalChaptersTracked: number; firstPassRate: number; avgReworkRounds: number } {
  const byChapter = new Map<number, PipelineTelemetryEvent[]>()
  for (const event of events) {
    const list = byChapter.get(event.chapterNumber) ?? []
    list.push(event)
    byChapter.set(event.chapterNumber, list)
  }

  const totalChaptersTracked = byChapter.size
  if (totalChaptersTracked === 0) {
    return { totalChaptersTracked: 0, firstPassRate: 0, avgReworkRounds: 0 }
  }

  let firstPassCount = 0
  let totalReworkRounds = 0

  for (const chapterEvents of byChapter.values()) {
    const summary = summarizeChapterTelemetryEvents(chapterEvents)
    if (summary.firstPass) {
      firstPassCount += 1
    }
    totalReworkRounds += summary.reworkRounds
  }

  return {
    totalChaptersTracked,
    firstPassRate: Number((firstPassCount / totalChaptersTracked).toFixed(4)),
    avgReworkRounds: Number((totalReworkRounds / totalChaptersTracked).toFixed(3)),
  }
}

function computeBlockingGateStats(
  events: readonly PipelineTelemetryEvent[],
): BlockingGateFrequency[] {
  const counts = new Map<string, number>()
  let totalHits = 0
  for (const event of events) {
    for (const gate of event.blockingGates) {
      counts.set(gate, (counts.get(gate) ?? 0) + 1)
      totalHits += 1
    }
  }
  if (totalHits === 0) return []
  return [...counts.entries()]
    .map(([gate, count]) => ({
      gate,
      count,
      share: Number((count / totalHits).toFixed(4)),
    }))
    .sort((a, b) => (b.count !== a.count ? b.count - a.count : a.gate.localeCompare(b.gate)))
}

function computeStageDurationDistribution(
  events: readonly PipelineTelemetryEvent[],
): Partial<Record<PipelineTelemetryStage, StageDurationStats>> {
  const buckets = new Map<PipelineTelemetryStage, number[]>()
  for (const event of events) {
    if (event.durationMs === undefined) continue
    const list = buckets.get(event.stage) ?? []
    list.push(event.durationMs)
    buckets.set(event.stage, list)
  }

  const distribution: Partial<Record<PipelineTelemetryStage, StageDurationStats>> = {}
  for (const stage of PIPELINE_TELEMETRY_STAGES) {
    const rawValues = buckets.get(stage)
    if (!rawValues || rawValues.length === 0) continue
    const sorted = [...rawValues].sort((a, b) => a - b)
    const sum = sorted.reduce((acc, v) => acc + v, 0)
    distribution[stage] = {
      count: sorted.length,
      p50: computeNearestRankPercentile(sorted, 50),
      p90: computeNearestRankPercentile(sorted, 90),
      avg: Number((sum / sorted.length).toFixed(2)),
      max: sorted[sorted.length - 1]!,
    }
  }
  return distribution
}

/** 聚合查询章节流水线遥测指标（首过率、返工轮次、TOP 阻塞门控、分阶段耗时分布）。 */
export async function queryPipelineTelemetry(
  projectPath: string,
  options?: QueryPipelineTelemetryOptions,
): Promise<PipelineTelemetryReport> {
  const store = await readTelemetryStoreUnlocked(projectPath)
  const filtered = filterTelemetryEvents(store.events, options)
  const chapterMetrics = computeChapterMetrics(filtered)
  const recentLimit =
    typeof options?.recentLimit === "number" &&
    Number.isSafeInteger(options.recentLimit) &&
    options.recentLimit >= 1
      ? Math.min(options.recentLimit, 100)
      : DEFAULT_RECENT_EVENTS_LIMIT

  return {
    projectPath,
    totalEvents: filtered.length,
    totalChaptersTracked: chapterMetrics.totalChaptersTracked,
    firstPassRate: chapterMetrics.firstPassRate,
    avgReworkRounds: chapterMetrics.avgReworkRounds,
    topBlockingGates: computeBlockingGateStats(filtered),
    stageDurationDistribution: computeStageDurationDistribution(filtered),
    recentEvents: filtered.slice(-recentLimit),
  }
}
