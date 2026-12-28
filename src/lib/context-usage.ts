/**
 * Context usage snapshot for the Wave 5 (v2.5.0) transparency ring.
 *
 * The ring shows where the context window went: 记忆 (user memory, measured
 * from the actual injected preference text) / 检索 (index budget) / 图谱
 * (active-entity budget) / 正文 (page budget) / 其他 (history + system +
 * response reserve remainder). Budget lines come straight from
 * `computeContextBudget` output — never recomputed here. Memory has no
 * budget line in context-budget.ts (it is injected via de-AI weights), so
 * its honest source is the measured preference character count.
 *
 * MIT License — independently implemented.
 */
import type { ContextBudget } from "./context-budget"
import type { UserMemoryStore } from "./user-memory/types"

/** Issue #97：实测渲染字符拆分（区分用户记忆、正典设定与章节快照记忆）。 */
export interface ContextRenderedCharsBreakdown {
  userMemoryChars: number
  canonMemoryChars: number
  snapshotMemoryChars: number
  memoryChars: number
  retrievalChars: number
  graphChars: number
  bodyChars: number
  outlineChars: number
  totalRenderedChars: number
}

/** Issue #97：上下文窗口预算上限拆分。 */
export interface ContextBudgetCapBreakdown {
  retrievalCap: number
  graphCap: number
  bodyCap: number
  responseReserve: number
  maxCtx: number
}

/** 可选实测渲染字符入参（由 context-engine 传入真实 Canon/Snapshot 长度）。 */
export interface RenderedContextCharsInput {
  canonMemoryChars?: number
  snapshotMemoryChars?: number
  retrievalChars?: number
  graphChars?: number
  bodyChars?: number
  outlineChars?: number
}

/** Character allocation snapshot for one context build. */
export interface ContextUsage {
  /** 记忆 — measured preference + Canon/Snapshot memory text length. */
  memoryChars: number
  /** 检索 — indexBudget. */
  retrievalChars: number
  /** 图谱 — activeEntitiesBudget rank0+rank1+rank2 sum. */
  graphChars: number
  /** 正文 — pageBudget. */
  bodyChars: number
  /** 其他 — maxCtx − (memory + retrieval + graph + body + responseReserve). */
  otherChars: number
  /** Full context window (chars). */
  maxCtx: number
  /** Issue #97：实际渲染字符明细（含 Canon/Snapshot 真实字符数；历史快照可选）。 */
  renderedChars?: ContextRenderedCharsBreakdown
  /** Issue #97：预算上限明细（与 renderedChars 双轨展示，消除预算与实测混淆；历史快照可选）。 */
  budgetCap?: ContextBudgetCapBreakdown
}

/** One ring segment (fraction of the full circle). */
export interface RingSegment {
  key: "memory" | "retrieval" | "graph" | "body" | "other"
  label: string
  chars: number
  /** Fraction of maxCtx (0..1). */
  fraction: number
}

const SEGMENT_LABELS: Record<RingSegment["key"], string> = {
  memory: "记忆",
  retrieval: "检索",
  graph: "图谱",
  body: "正文",
  other: "其他",
}

function clampNonNegativeInt(val: number | undefined): number {
  if (typeof val !== "number" || !Number.isFinite(val) || val <= 0) return 0
  return Math.floor(val)
}

/**
 * Assemble the usage snapshot from the budget + measured memory store (+ optional rendered pack chars).
 * Pure — no I/O, no state. `userMemoryStore` null/empty → userMemoryChars 0.
 */
export function buildContextUsage(
  budget: ContextBudget,
  userMemoryStore: UserMemoryStore | null | undefined,
  renderedInput?: RenderedContextCharsInput,
): ContextUsage {
  const userMemoryChars = userMemoryStore
    ? userMemoryStore.preferences.reduce((sum, pref) => sum + pref.value.length, 0)
    : 0
  const canonMemoryChars = clampNonNegativeInt(renderedInput?.canonMemoryChars)
  const snapshotMemoryChars = clampNonNegativeInt(renderedInput?.snapshotMemoryChars)
  const memoryChars = userMemoryChars + canonMemoryChars + snapshotMemoryChars
  const retrievalChars = budget.indexBudget
  const graphChars =
    budget.activeEntitiesBudget.rank0Floor
    + budget.activeEntitiesBudget.rank1CompressibleCap
    + budget.activeEntitiesBudget.rank2CompressibleCap
  const bodyChars = budget.pageBudget
  const otherChars = Math.max(
    0,
    budget.maxCtx - (memoryChars + retrievalChars + graphChars + bodyChars + budget.responseReserve),
  )
  const renderedRetrievalChars = clampNonNegativeInt(renderedInput?.retrievalChars)
  const renderedGraphChars = clampNonNegativeInt(renderedInput?.graphChars)
  const renderedBodyChars = clampNonNegativeInt(renderedInput?.bodyChars)
  const renderedOutlineChars = clampNonNegativeInt(renderedInput?.outlineChars)
  const totalRenderedChars =
    memoryChars + renderedRetrievalChars + renderedGraphChars + renderedBodyChars + renderedOutlineChars

  return {
    memoryChars,
    retrievalChars,
    graphChars,
    bodyChars,
    otherChars,
    maxCtx: budget.maxCtx,
    renderedChars: {
      userMemoryChars,
      canonMemoryChars,
      snapshotMemoryChars,
      memoryChars,
      retrievalChars: renderedRetrievalChars,
      graphChars: renderedGraphChars,
      bodyChars: renderedBodyChars,
      outlineChars: renderedOutlineChars,
      totalRenderedChars,
    },
    budgetCap: {
      retrievalCap: retrievalChars,
      graphCap: graphChars,
      bodyCap: bodyChars,
      responseReserve: budget.responseReserve,
      maxCtx: budget.maxCtx,
    },
  }
}

/**
 * Compute ring segments (fractions of maxCtx) for the SVG ring.
 * Pure — the component only renders what this returns.
 */
export function computeRingSegments(usage: ContextUsage): RingSegment[] {
  const entries: Array<[RingSegment["key"], number]> = [
    ["memory", usage.memoryChars],
    ["retrieval", usage.retrievalChars],
    ["graph", usage.graphChars],
    ["body", usage.bodyChars],
    ["other", usage.otherChars],
  ]
  const total = Math.max(1, usage.maxCtx)
  return entries.map(([key, chars]) => ({
    key,
    label: SEGMENT_LABELS[key],
    chars,
    fraction: Math.min(1, chars / total),
  }))
}
