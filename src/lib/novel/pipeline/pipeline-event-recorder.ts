/**
 * pipeline-event-recorder.ts — 写作管线全链路事件与模块热度遥测发射器（非致命）。
 *
 * 将散落在检索、生成、返修、定稿、回流与主控闭环工具中的关键阶段统一写入
 * `.novel/run-events.jsonl` 与内存 `recordModuleHit` sink，同时为
 * `appendStageMetric` 提供阶段名到真实模块路径的映射。
 */
import { logger, toErrorMessage } from "@/lib/utils"
import { recordModuleHit } from "../telemetry/module-heat"
import type { StageMetricEntry } from "../novel-session-status"
import type { RunEventActor, RunEventKind } from "./run-event-ledger"
import {
  appendRunEventsToStore,
  createFsRunEventLedgerStoreDeps,
  type RunEventAppendInput,
  type RunEventLedgerStoreDeps,
} from "./run-event-ledger-store"

/** `StageMetricEntry.stage` 到图谱模块路径与人类可读详情的映射。 */
export const STAGE_HEAT_MODULE: Readonly<
  Record<string, { readonly path: string; readonly detail: string }>
> = {
  scene_breakdown: { path: "src/lib/novel/chapter/scene-breakdown.ts", detail: "阶段指标: scene_breakdown" },
  context_pack: { path: "src/lib/novel/context/context-engine.ts", detail: "阶段指标: context_pack" },
  context: { path: "src/lib/novel/context/context-engine.ts", detail: "阶段指标: context" },
  pack: { path: "src/lib/novel/context/context-engine.ts", detail: "阶段指标: pack" },
  retrieval: { path: "src/lib/novel/context/context-engine.ts", detail: "阶段指标: retrieval" },
  write_llm: { path: "src/lib/novel/chapter/deep-chapter-generation.ts", detail: "阶段指标: write_llm" },
  write: { path: "src/lib/novel/chapter/deep-chapter-generation.ts", detail: "阶段指标: write" },
  generate: { path: "src/lib/novel/chapter/deep-chapter-generation.ts", detail: "阶段指标: generate" },
  review: { path: "src/lib/novel/chapter/deep-chapter-review.ts", detail: "阶段指标: review" },
  repair: { path: "src/lib/novel/chapter/deep-chapter-review-repair.ts", detail: "阶段指标: repair" },
  gate: { path: "src/lib/novel/chapter/chapter-gate-evaluation.ts", detail: "阶段指标: gate" },
  simulation: { path: "src/lib/novel/story-simulation/simulation-engine.ts", detail: "阶段指标: simulation" },
  outline: { path: "src/lib/novel/planning/outline-generation.ts", detail: "阶段指标: outline" },
  ingest: { path: "src/lib/novel/chapter/chapter-ingest.ts", detail: "阶段指标: ingest" },
  accept: { path: "src/lib/novel/chapter/accept-draft-with-ingest.ts", detail: "阶段指标: accept" },
  kb_rebuild: { path: "src/lib/novel/chapter/chapter-ingest.ts", detail: "阶段指标: kb_rebuild" },
  export: { path: "src/lib/novel/export-kit/export.ts", detail: "阶段指标: export" },
}

export interface PipelineRecorderDeps {
  readonly appendEvents?: typeof appendRunEventsToStore
  readonly storeDeps?: RunEventLedgerStoreDeps
}

export interface PipelineStageEmissionInput {
  readonly projectPath: string
  readonly kind: RunEventKind
  readonly actor: RunEventActor
  readonly chapterId?: string | number
  readonly modulePath?: string
  readonly ok?: boolean
  readonly ms?: number
  readonly detail?: string
  readonly modelId?: string
  readonly evidenceRefs?: readonly string[]
  readonly payload?: Record<string, unknown>
  readonly ts?: string
}

export interface ClosureToolTelemetryInput {
  readonly projectPath: string
  readonly modulePath: string
  readonly startedAtMs: number
  readonly ok: boolean
  readonly detail: string
  readonly kind?: RunEventKind
  readonly actor?: RunEventActor
  readonly chapterId?: string | number
  readonly evidenceRefs?: readonly string[]
  readonly payload?: Record<string, unknown>
}

/** 从 `chapter-003` / `第3章` / `3` / 数字中提取非负整数章号。 */
export function resolvePositiveChapterNumber(value?: string | number): number | undefined {
  if (typeof value === "number") {
    return Number.isInteger(value) && value >= 0 ? value : undefined
  }
  if (typeof value !== "string" || !value.trim()) return undefined
  const match = /chapter[-_]?(\d+)|第\s*(\d+)\s*章|^\s*(\d+)\s*$/i.exec(value)
  const raw = match?.[1] ?? match?.[2] ?? match?.[3]
  if (!raw) return undefined
  const parsed = Number.parseInt(raw, 10)
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : undefined
}

/** 根据 `appendStageMetric` 的阶段名补录对应模块调用热度（非致命）。 */
export function recordStageHeatMetric(entry: StageMetricEntry): void {
  const mapped = STAGE_HEAT_MODULE[entry.stage]
  if (!mapped) return
  const ms =
    typeof entry.latencyMs === "number" && Number.isFinite(entry.latencyMs) && entry.latencyMs >= 0
      ? Math.round(entry.latencyMs)
      : undefined
  recordModuleHit({
    path: mapped.path,
    at: Date.now(),
    ok: entry.partial !== true,
    ...(ms !== undefined ? { ms } : {}),
    detail: entry.chapterId ? `${mapped.detail} (${entry.chapterId})` : mapped.detail,
  })
}

/** 非致命批量写入 `.novel/run-events.jsonl`，IO 或校验异常仅记警告日志。 */
export async function recordPipelineRunEvents(
  projectPath: string,
  events: readonly RunEventAppendInput[],
  deps?: PipelineRecorderDeps,
): Promise<boolean> {
  if (!projectPath || projectPath.trim().length === 0 || events.length === 0) return false
  try {
    const append = deps?.appendEvents ?? appendRunEventsToStore
    const storeDeps = deps?.storeDeps ?? createFsRunEventLedgerStoreDeps()
    await append(storeDeps, projectPath, events)
    return true
  } catch (err) {
    logger.warn("PipelineRecorder", "run-events append failed (non-fatal)", {
      error: toErrorMessage(err),
    })
    return false
  }
}

/** 同时记录单次模块调用热度与对应的账本运行事件（非致命）。 */
export async function emitPipelineStageEvent(
  input: PipelineStageEmissionInput,
  deps?: PipelineRecorderDeps,
): Promise<boolean> {
  if (!input.projectPath || input.projectPath.trim().length === 0) return false
  const now = Date.now()
  if (input.modulePath) {
    const ms =
      typeof input.ms === "number" && Number.isFinite(input.ms) && input.ms >= 0
        ? Math.round(input.ms)
        : undefined
    recordModuleHit({
      path: input.modulePath,
      at: now,
      ok: input.ok ?? true,
      ...(ms !== undefined ? { ms } : {}),
      ...(input.detail ? { detail: input.detail } : {}),
    })
  }
  const chapterNumber = resolvePositiveChapterNumber(input.chapterId)
  const event: RunEventAppendInput = {
    ts: input.ts ?? new Date(now).toISOString(),
    kind: input.kind,
    actor: input.actor,
    ...(chapterNumber !== undefined ? { chapterId: chapterNumber } : {}),
    ...(input.modelId ? { modelId: input.modelId } : {}),
    evidenceRefs: input.evidenceRefs ? [...input.evidenceRefs] : [],
    ...(input.payload ? { payload: input.payload } : {}),
  }
  return recordPipelineRunEvents(input.projectPath, [event], deps)
}

/** 记录闭环三工具的执行耗时、目标模块热度以及关联账本事件（非致命）。 */
export async function emitClosureToolTelemetry(
  input: ClosureToolTelemetryInput,
  deps?: PipelineRecorderDeps,
): Promise<void> {
  if (!input.projectPath || input.projectPath.trim().length === 0) return
  const elapsedMs = Math.max(0, Date.now() - input.startedAtMs)
  const hitBase = { at: Date.now(), ok: input.ok, ms: elapsedMs, detail: input.detail }
  recordModuleHit({ path: "src/lib/novel/control-plane/main-control-closure-tools.ts", ...hitBase })
  if (input.modulePath !== "src/lib/novel/control-plane/main-control-closure-tools.ts") {
    recordModuleHit({ path: input.modulePath, ...hitBase })
  }
  if (!input.kind) return
  const chapterNumber = resolvePositiveChapterNumber(input.chapterId)
  await recordPipelineRunEvents(
    input.projectPath,
    [
      {
        ts: new Date().toISOString(),
        kind: input.kind,
        actor: input.actor ?? "system",
        ...(chapterNumber !== undefined ? { chapterId: chapterNumber } : {}),
        evidenceRefs: input.evidenceRefs ? [...input.evidenceRefs] : [],
        ...(input.payload ? { payload: input.payload } : {}),
      },
    ],
    deps,
  )
}
