/**
 * P1-2 TS 并发流水线调度器：gate(n-1) || writer(n) 阶段重叠与防绕过守卫。
 *
 * 1. Draft-first 硬边界：重叠期间第 n-1 章必须始终处于 `"pending"` 草稿态，门控未过并确认前禁止晋升。
 * 2. 反抢救架构红线：`P0 Consistency > P1 Anti-AI > P2 Quality`，严禁 `salvage_failed_gate` 或绕过门控。
 * 3. 零开销默认策略：阶段墙钟计时默认关闭（opt-in）。
 */
import { toErrorMessage } from "@/lib/utils"

export type OverlappedDraftStatus = "pending" | "ready" | "accepted" | "rejected" | "superseded"
export type PipelineSafetyViolationCode = "SALVAGE_FAILED_GATE_FORBIDDEN" | "DRAFT_NOT_PENDING" | "GATE_BLOCKED_PROMOTION"

export class PipelineSafetyViolationError extends Error {
  readonly code: PipelineSafetyViolationCode
  constructor(code: PipelineSafetyViolationCode, message: string) {
    super(message); this.name = "PipelineSafetyViolationError"; this.code = code
  }
}

export interface PipelineTimingEntry {
  phase: string; chapterNumber?: number; startedAtMs: number; endedAtMs: number; durationMs: number
  metadata?: Record<string, string | number | boolean>
}

export interface PipelineTimingSummary {
  enabled: boolean; totalDurationMs: number; entries: PipelineTimingEntry[]
  byPhase: Record<string, { count: number; totalMs: number; maxMs: number }>
}

const NOOP_SPAN = (): number => 0
type TimingOpts = { chapterNumber?: number; metadata?: Record<string, string | number | boolean> }

/** 阶段墙钟耗时采集器（默认关闭，opt-in 开启后收集启动/生成/门控各阶段耗时）。 */
export class PipelineTimingCollector {
  private readonly enabled: boolean
  private readonly nowFn: () => number
  private readonly entries: PipelineTimingEntry[] = []

  constructor(options?: { enabled?: boolean; now?: () => number }) {
    this.enabled = options?.enabled === true
    this.nowFn = options?.now ?? (() => Date.now())
  }
  isEnabled(): boolean { return this.enabled }

  recordPhase(phase: string, startedAtMs: number, endedAtMs = this.nowFn(), options?: TimingOpts): void {
    if (!this.enabled) return
    const safeStart = Number.isFinite(startedAtMs) ? startedAtMs : 0
    const safeEnd = Number.isFinite(endedAtMs) ? endedAtMs : safeStart
    this.entries.push({
      phase, startedAtMs: safeStart, endedAtMs: safeEnd, durationMs: Math.max(0, safeEnd - safeStart),
      ...(options?.chapterNumber !== undefined ? { chapterNumber: options.chapterNumber } : {}),
      ...(options?.metadata ? { metadata: { ...options.metadata } } : {}),
    })
  }

  startSpan(phase: string, options?: TimingOpts): () => number {
    if (!this.enabled) return NOOP_SPAN
    const startedAtMs = this.nowFn()
    let finished = false
    return () => {
      if (finished) return 0
      finished = true
      const endedAtMs = this.nowFn()
      this.recordPhase(phase, startedAtMs, endedAtMs, options)
      return Math.max(0, endedAtMs - startedAtMs)
    }
  }

  async measure<T>(phase: string, fn: () => Promise<T>, options?: TimingOpts): Promise<T> {
    if (!this.enabled) return fn()
    const stop = this.startSpan(phase, options)
    try { return await fn() } finally { stop() }
  }

  snapshot(): PipelineTimingSummary {
    const byPhase: Record<string, { count: number; totalMs: number; maxMs: number }> = {}
    let totalDurationMs = 0
    for (const entry of this.entries) {
      totalDurationMs += entry.durationMs
      const prev = byPhase[entry.phase]
      if (!prev) byPhase[entry.phase] = { count: 1, totalMs: entry.durationMs, maxMs: entry.durationMs }
      else { prev.count += 1; prev.totalMs += entry.durationMs; if (entry.durationMs > prev.maxMs) prev.maxMs = entry.durationMs }
    }
    return {
      enabled: this.enabled, totalDurationMs, byPhase,
      entries: this.entries.map((e) => ({ ...e, ...(e.metadata ? { metadata: { ...e.metadata } } : {}) })),
    }
  }
}

/** 显式 opt-in 阶段计时记录：collector 未开启或缺失时零开销直接返回。 */
export function recordStartupPhaseTiming(
  collector: PipelineTimingCollector | undefined, phase: string, startedAtMs: number,
  endedAtMs?: number, metadata?: Record<string, string | number | boolean>,
): void {
  if (!collector?.isEnabled()) return
  collector.recordPhase(phase, startedAtMs, endedAtMs, metadata ? { metadata } : undefined)
}

const SALVAGE_GATE_KEY_RE = /salvage.*gate|bypass.*gate|bypass.*consistency|promote.*failed.*gate|ignore.*consistency/i

function scanForbiddenSalvageKey(
  record: Record<string, unknown>,
  context: string,
  depth: number,
  seen: WeakSet<object>,
): void {
  if (seen.has(record)) return
  seen.add(record)
  for (const [key, value] of Object.entries(record)) {
    if (SALVAGE_GATE_KEY_RE.test(key)) {
      if (value !== undefined && value !== null && value !== false && value !== 0 && value !== "") {
        throw new PipelineSafetyViolationError(
          "SALVAGE_FAILED_GATE_FORBIDDEN",
          `[${context}] 架构红线拦截：严禁启用失败门控抢救/绕过参数 "${key}" (P0 Consistency > P1 Anti-AI > P2 Quality)`,
        )
      }
    } else if (depth < 4 && value && typeof value === "object" && !Array.isArray(value)) {
      scanForbiddenSalvageKey(value as Record<string, unknown>, context, depth + 1, seen)
    }
  }
}

/** 架构红线守卫：严格拒绝任何试图抢救、绕过或强推失败门控的参数。 */
export function assertNoSalvageFailedGate(options: unknown, context = "pipeline"): void {
  if (options && typeof options === "object" && !Array.isArray(options)) {
    scanForbiddenSalvageKey(options as Record<string, unknown>, context, 0, new WeakSet<object>())
  }
}

/** Draft-first 硬不变量：重叠门控执行期间草稿状态必须严格为 `"pending"`。 */
export function assertDraftPendingForGate(draftStatus: string, chapterNumber?: number): void {
  if (draftStatus === "pending") return
  const label = chapterNumber !== undefined ? `第 ${chapterNumber} 章` : "当前章节"
  throw new PipelineSafetyViolationError("DRAFT_NOT_PENDING", `Draft-first 边界违规：${label}在门控重叠阶段状态必须为 "pending"，实际为 "${draftStatus}"`)
}

/** 门控晋升守卫：未通过审查、存在 P0 一致性阻断或需人工复核时严禁晋升。 */
export function assertGateAllowsPromotion(
  gateOutcome: { passed: boolean; consistencyBlocked: boolean; antiAiBlocked?: boolean; manualReviewRequired?: boolean },
  chapterNumber?: number,
): void {
  if (gateOutcome.passed && !gateOutcome.consistencyBlocked && !gateOutcome.antiAiBlocked && !gateOutcome.manualReviewRequired) return
  const label = chapterNumber !== undefined ? `第 ${chapterNumber} 章` : "当前章节"
  throw new PipelineSafetyViolationError("GATE_BLOCKED_PROMOTION", `门控拦截：${label}未通过一致性/质量门控，禁止晋升正式章节`)
}

export interface ChapterPipelineGuard {
  readonly enabled: boolean; now: () => number; mark: (phase: string, startedAtMs?: number) => void; snapshot: () => PipelineTimingSummary | undefined
}

/** 单章生成编排守卫：入口拦截非法 salvage 参数，并按需创建轻量阶段计时上下文。 */
export function createChapterPipelineGuard(options: { enableTimingTrace?: boolean; timingCollector?: PipelineTimingCollector }): ChapterPipelineGuard {
  assertNoSalvageFailedGate(options, "runDeepChapterGeneration")
  const collector = options.timingCollector ?? (options.enableTimingTrace ? new PipelineTimingCollector({ enabled: true }) : undefined)
  const enabled = Boolean(collector?.isEnabled())
  let cursorMs = enabled ? Date.now() : 0
  return {
    enabled,
    now: () => (enabled ? Date.now() : 0),
    mark: (phase: string, startedAtMs?: number) => {
      if (!enabled || !collector) return
      const nowMs = Date.now()
      collector.recordPhase(phase, startedAtMs ?? cursorMs, nowMs)
      cursorMs = nowMs
    },
    snapshot: () => (enabled && collector ? collector.snapshot() : undefined),
  }
}

export interface OverlappedWriterDraft<TDraft = unknown> {
  chapterNumber: number; draftStatus: OverlappedDraftStatus; draft: TDraft; carryoverSummary?: string
}

export interface OverlappedGateOutcome<TGate = unknown> {
  chapterNumber: number; passed: boolean; consistencyBlocked: boolean; antiAiBlocked?: boolean
  manualReviewRequired?: boolean; reason?: string; gateData?: TGate
}

export interface OverlappedChapterReportItem<TDraft = unknown, TGate = unknown> {
  chapterNumber: number; draftStatus: "pending"; draft?: TDraft; gate?: OverlappedGateOutcome<TGate>
  promotable: boolean; gateBlocked: boolean; writerError?: string
}

export interface OverlappedPipelineResult<TDraft = unknown, TGate = unknown> {
  chapters: OverlappedChapterReportItem<TDraft, TGate>[]; blockedChapters: number[]
  downstreamPromotionPaused: boolean; haltedByGateBlock: boolean; aborted: boolean
  overlappedPairs: Array<{ gateChapter: number; writerChapter: number }>; timings?: PipelineTimingSummary
}

export interface OverlapPipelineRunConfig<TDraft = unknown, TGate = unknown> {
  chapterNumbers: readonly number[]
  runWriter: (ctx: { chapterNumber: number; index: number; total: number; carryoverSummary: string; signal: AbortSignal }) => Promise<OverlappedWriterDraft<TDraft>>
  runGate: (ctx: { draft: OverlappedWriterDraft<TDraft>; signal: AbortSignal }) => Promise<OverlappedGateOutcome<TGate>>
  stopOnGateFailure?: boolean
  /** #158.4：前置章门控阻断时默认中止在途第 n 章写手止损（缺省 `true`，仅显式传 `false` 跳过中止）。 */
  abortInFlightWriterOnGateFailure?: boolean
  onGateBlocked?: (outcome: OverlappedGateOutcome<TGate>) => void
  enableTiming?: boolean; timingCollector?: PipelineTimingCollector; signal?: AbortSignal; now?: () => number
}

function createAbortError(message = "流水线已取消"): Error {
  const err = new Error(message); err.name = "AbortError"; return err
}

function createLinkedAbortController(parent?: AbortSignal): { controller: AbortController; dispose: () => void } {
  const controller = new AbortController()
  if (!parent) return { controller, dispose: () => {} }
  if (parent.aborted) { controller.abort(parent.reason ?? createAbortError()); return { controller, dispose: () => {} } }
  const onAbort = () => controller.abort(parent.reason ?? createAbortError())
  parent.addEventListener("abort", onAbort, { once: true })
  return { controller, dispose: () => parent.removeEventListener("abort", onAbort) }
}

function isGateOutcomeBlocked<TGate>(outcome: OverlappedGateOutcome<TGate>): boolean {
  return !outcome.passed || outcome.consistencyBlocked || Boolean(outcome.antiAiBlocked) || Boolean(outcome.manualReviewRequired)
}

/** 确定性重叠流水线调度器：并行调度 `gate(n-1)` 与 `writer(n)`，全程强制 `"pending"` 隔离。 */
export class OverlapPipelineScheduler {
  async run<TDraft, TGate>(config: OverlapPipelineRunConfig<TDraft, TGate>): Promise<OverlappedPipelineResult<TDraft, TGate>> {
    assertNoSalvageFailedGate(config, "OverlapPipelineScheduler.run")
    if (config.signal?.aborted) throw createAbortError()

    const timing = config.timingCollector ?? new PipelineTimingCollector({ enabled: config.enableTiming === true, now: config.now })
    const chapters: OverlappedChapterReportItem<TDraft, TGate>[] = []
    const blockedChapters: number[] = []
    const overlappedPairs: Array<{ gateChapter: number; writerChapter: number }> = []
    if (config.chapterNumbers.length === 0) {
      return { chapters, blockedChapters, downstreamPromotionPaused: false, haltedByGateBlock: false, aborted: false, overlappedPairs, ...(timing.isEnabled() ? { timings: timing.snapshot() } : {}) }
    }

    const stopOnGateFailure = config.stopOnGateFailure !== false
    let downstreamPromotionPaused = false, haltedByGateBlock = false, writerFailed = false
    let activeDraft: OverlappedWriterDraft<TDraft> = await this.writeFirstChapter(config, timing)
    chapters.push({ chapterNumber: activeDraft.chapterNumber, draftStatus: "pending", draft: activeDraft.draft, promotable: false, gateBlocked: false })

    for (let i = 1; i < config.chapterNumbers.length; i++) {
      if (config.signal?.aborted) throw createAbortError()
      const step: { nextDraft?: OverlappedWriterDraft<TDraft>; gateBlocked: boolean; writerFailed: boolean; downstreamPromotionPaused: boolean } =
        await this.runOverlapPair<TDraft, TGate>(config, timing, activeDraft, i, { chapters, blockedChapters, overlappedPairs, downstreamPromotionPaused })
      downstreamPromotionPaused = step.downstreamPromotionPaused
      if (step.gateBlocked && stopOnGateFailure) { haltedByGateBlock = true; break }
      if (step.writerFailed) { writerFailed = true; break }
      if (step.nextDraft) activeDraft = step.nextDraft
    }

    if (!haltedByGateBlock && !writerFailed) {
      if (config.signal?.aborted) throw createAbortError()
      if (await this.evaluateTailGate(config, timing, activeDraft, { chapters, blockedChapters, downstreamPromotionPaused })) {
        downstreamPromotionPaused = true; if (stopOnGateFailure) haltedByGateBlock = true
      }
    }

    return { chapters, blockedChapters, downstreamPromotionPaused, haltedByGateBlock, aborted: false, overlappedPairs, ...(timing.isEnabled() ? { timings: timing.snapshot() } : {}) }
  }

  private async writeFirstChapter<TDraft, TGate>(config: OverlapPipelineRunConfig<TDraft, TGate>, timing: PipelineTimingCollector): Promise<OverlappedWriterDraft<TDraft>> {
    const link = createLinkedAbortController(config.signal)
    try {
      const draft = await timing.measure("writer", () => config.runWriter({
        chapterNumber: config.chapterNumbers[0]!, index: 0, total: config.chapterNumbers.length, carryoverSummary: "", signal: link.controller.signal,
      }), { chapterNumber: config.chapterNumbers[0] })
      assertDraftPendingForGate(draft.draftStatus, draft.chapterNumber)
      return draft
    } finally { link.dispose() }
  }

  private async runOverlapPair<TDraft, TGate>(
    config: OverlapPipelineRunConfig<TDraft, TGate>, timing: PipelineTimingCollector, prevDraft: OverlappedWriterDraft<TDraft>, nextIndex: number,
    state: { chapters: OverlappedChapterReportItem<TDraft, TGate>[]; blockedChapters: number[]; overlappedPairs: Array<{ gateChapter: number; writerChapter: number }>; downstreamPromotionPaused: boolean },
  ): Promise<{ nextDraft?: OverlappedWriterDraft<TDraft>; gateBlocked: boolean; writerFailed: boolean; downstreamPromotionPaused: boolean }> {
    assertDraftPendingForGate(prevDraft.draftStatus, prevDraft.chapterNumber)
    const nextChapterNumber = config.chapterNumbers[nextIndex]!
    const prevItem = state.chapters[state.chapters.length - 1]!
    state.overlappedPairs.push({ gateChapter: prevDraft.chapterNumber, writerChapter: nextChapterNumber })
    const gateLink = createLinkedAbortController(config.signal), writerLink = createLinkedAbortController(config.signal)
    let paused = state.downstreamPromotionPaused, gateBlocked = false

    const gatePromise = timing.measure("gate", () => config.runGate({ draft: prevDraft, signal: gateLink.controller.signal }), { chapterNumber: prevDraft.chapterNumber }).then((outcome) => {
      assertDraftPendingForGate(prevDraft.draftStatus, prevDraft.chapterNumber)
      gateBlocked = isGateOutcomeBlocked(outcome)
      prevItem.gate = outcome; prevItem.gateBlocked = gateBlocked; prevItem.promotable = !gateBlocked && !paused
      if (gateBlocked) {
        paused = true; state.blockedChapters.push(prevDraft.chapterNumber); config.onGateBlocked?.(outcome)
        if (config.abortInFlightWriterOnGateFailure !== false) {
          writerLink.controller.abort(createAbortError("前置章节门控阻断，取消后续草稿"))
        }
      }
    })
    const writerPromise = timing.measure("writer", () => config.runWriter({
      chapterNumber: nextChapterNumber, index: nextIndex, total: config.chapterNumbers.length, carryoverSummary: prevDraft.carryoverSummary ?? "", signal: writerLink.controller.signal,
    }), { chapterNumber: nextChapterNumber })

    try {
      const [gateSettled, writerSettled] = await Promise.allSettled([gatePromise, writerPromise])
      if (gateSettled.status === "rejected" && gateSettled.reason instanceof PipelineSafetyViolationError) throw gateSettled.reason
      if (writerSettled.status === "rejected" && writerSettled.reason instanceof PipelineSafetyViolationError) throw writerSettled.reason
      if (config.signal?.aborted) throw createAbortError()
      if (gateSettled.status === "rejected") { gateBlocked = true; paused = true; prevItem.gateBlocked = true; prevItem.promotable = false; state.blockedChapters.push(prevDraft.chapterNumber) }
      if (writerSettled.status === "fulfilled") {
        assertDraftPendingForGate(writerSettled.value.draftStatus, writerSettled.value.chapterNumber)
        state.chapters.push({ chapterNumber: writerSettled.value.chapterNumber, draftStatus: "pending", draft: writerSettled.value.draft, promotable: false, gateBlocked: false })
        return { nextDraft: writerSettled.value, gateBlocked, writerFailed: false, downstreamPromotionPaused: paused }
      }
      state.chapters.push({ chapterNumber: nextChapterNumber, draftStatus: "pending", promotable: false, gateBlocked: false, writerError: toErrorMessage(writerSettled.reason) })
      return { gateBlocked, writerFailed: true, downstreamPromotionPaused: paused }
    } finally { gateLink.dispose(); writerLink.dispose() }
  }

  private async evaluateTailGate<TDraft, TGate>(
    config: OverlapPipelineRunConfig<TDraft, TGate>, timing: PipelineTimingCollector, tailDraft: OverlappedWriterDraft<TDraft>,
    state: { chapters: OverlappedChapterReportItem<TDraft, TGate>[]; blockedChapters: number[]; downstreamPromotionPaused: boolean },
  ): Promise<boolean> {
    assertDraftPendingForGate(tailDraft.draftStatus, tailDraft.chapterNumber)
    const link = createLinkedAbortController(config.signal)
    const tailItem = state.chapters[state.chapters.length - 1]!
    try {
      const outcome = await timing.measure("gate", () => config.runGate({ draft: tailDraft, signal: link.controller.signal }), { chapterNumber: tailDraft.chapterNumber })
      assertDraftPendingForGate(tailDraft.draftStatus, tailDraft.chapterNumber)
      const blocked = isGateOutcomeBlocked(outcome)
      tailItem.gate = outcome; tailItem.gateBlocked = blocked; tailItem.promotable = !blocked && !state.downstreamPromotionPaused
      if (blocked) { state.blockedChapters.push(tailDraft.chapterNumber); config.onGateBlocked?.(outcome) }
      return blocked
    } finally { link.dispose() }
  }
}

export async function runOverlappedChapterPipeline<TDraft, TGate>(config: OverlapPipelineRunConfig<TDraft, TGate>): Promise<OverlappedPipelineResult<TDraft, TGate>> {
  return new OverlapPipelineScheduler().run(config)
}
