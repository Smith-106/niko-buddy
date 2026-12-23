/**
 * TASK-004 (S4 / ANL-013 R3): Temporal memory — cross-chapter time-ordered
 * fact extraction + reinjection.
 *
 * A `TemporalFact` carries a validity window (validFrom / validUntil chapter
 * numbers) so that "what is true at chapter N" is a query, not a guess. Facts
 * supersede earlier facts (close the old validity window) and negate earlier
 * facts (record the conflict pair for audit) — this is the supersession-chain
 * + negation-pairs model from ANL-013.
 *
 * CRITICAL (ANL-013 C4 / ADR-26 / A23 — no dual truth source):
 *   temporal-memory is a VIEW, not a new store. `getFactsAt` receives the
 *   `TemporalFact[]` array from the caller; the array is derived from
 *   ChapterSnapshot.newCanonFacts (chapter-ingest already records per-chapter
 *   canon facts) + the ProjectionStatusLedger (which chapters' facts are
 *   committed). temporal-memory itself NEVER owns a fact store — it folds the
 *   committed snapshot sequence into a temporal projection. The ledger
 *   (S3 F-002) remains the single source of truth for "which projection is
 *   committed for which chapter"; temporal facts are a derived view over the
 *   committed snapshot chain.
 *
 * The ProjectionStatusLedger import below is type-only: temporal-memory
 * consults the ledger shape (fold_rebuildable projection status) when callers
 * pass a ledger to `factsFromCommittedSnapshots`, but it does NOT persist any
 * new projection key — the ledger schema is left untouched (S3 F-002
 * contract).
 */
import type { ChapterSnapshot } from "../chapter/chapter-ingest"
import type { ProjectionStatusLedger } from "../projection-status-ledger"
import { resolveCanonicalName } from "../character/character-cognition"
import type { FactsFileShape } from "../canon/facts-store"
import type { NameAliasMap } from "../book-analysis/types"
import type { ContextEntity } from "../context/context-engine"
// T25 (A-04.4): canon 图投影事实类型（T14 读出口产物，已剥离 known_by/digest）。
// 仅 type-only import —— 本模块仍是纯 VIEW，不引入任何 IPC/IO 依赖。
import type { CanonFact, CanonModality } from "../canon/canon-graph-client"
import {
  applyDeterministicConsolidation,
  clearConsolidatedObservationsCache,
  getCachedConsolidatedObservations,
  resolveCharacterAliasAlignment,
} from "./memory-consolidation-policy"
import {
  consolidateTemporalObservations,
  createSequentialEdgeIdMap,
  reconcileMdLanceDb,
  resolveSequentialEdgeIds,
  type ConsolidateObservationsOptions,
  type ConsolidateObservationsResult,
  type LanceDbIndexRow,
  type MdDiskFileEntry,
  type ReconcileMdLanceDbOptions,
  type ReconcileMdLanceDbResult,
  type ResolveSequentialEdgeIdsResult,
  type SequentialEdgeIdMap,
} from "../kernel/md-lancedb-reconcile"

export {
  consolidateTemporalObservations,
  createSequentialEdgeIdMap,
  reconcileMdLanceDb,
  resolveSequentialEdgeIds,
}
export type {
  ConsolidateObservationsOptions,
  ConsolidateObservationsResult,
  LanceDbIndexRow,
  MdDiskFileEntry,
  ReconcileMdLanceDbOptions,
  ReconcileMdLanceDbResult,
  ResolveSequentialEdgeIdsResult,
  SequentialEdgeIdMap,
}

export interface TemporalFact {
  /** Stable id (e.g. `fact-ch5-<idx>`). */
  id: string
  /** Canonical subject (character name normalized via resolveCanonicalName). */
  subject: string
  /** Predicate, e.g. "持有" / "位于" / "状态". */
  predicate: string
  /** Object value, e.g. "轩辕剑" / "凌霄殿" / "重伤". */
  object: string
  /** Chapter number at which this fact becomes effective. */
  validFrom: number
  /**
   * Chapter number at which this fact is no longer authoritative (closed by a
   * superseding or negating fact). undefined while the fact is still current.
   */
  validUntil?: number
  /**
   * former 标记：该事实已失效（invalid_at <= 查询章节），属"曾成立"事实。
   * 仅当 `fromCanonGraph(..., { includeInvalidated: true })` 模式且边在查询章节前
   * 已失效时打 true。用于生成侧独立分块（人物误信/发现变化/回忆对照），
   * 禁止作为当前叙述事实（P0 护栏：禁并入 canonRules 有效块 / buildMustAvoid）。
   */
  former?: boolean
  /** Ids of facts this fact supersedes (replaces). */
  supersedes?: string[]
  /** Chapter reference / provenance. */
  source: string
  /** Optional extraction confidence 0..1. */
  confidence?: number
  /** 认知模态（落点①，来自 canon 图 projection；与 subject/predicate 正交）：
   *  belief/hypothesis 视为角色认知（非事实陈述），渲染带「X 认为…」标记且不触发矛盾判定。
   *  retconned 视为回溯改写，渲染带溯源标记。默认 undefined = 叙述者断言（assertive）。 */
  modality?: CanonModality
  /** 写入该事实边的 write attempt revision（as-of-revision 溯源戳，来自 canon 图 projection）。
   *  former/retcon 事实渲染时打「第N版修订前成立」标记。 */
  recordedRevision?: number | null
  /** 现实现实改稿撤回时间戳/版本号（transaction time）：与剧情内 invalid_at（validUntil）正交。 */
  expired_at?: number | null
  expiredAt?: number | null
  /** 时间粒度紧密度排序权重（越高越紧密，优先排序）。 */
  tightness_rank?: number
  tightnessRank?: number
}

/**
 * A negation pair records an explicit conflict: one fact negates another.
 * The negated fact's validUntil is closed; the pair is kept for audit so a
 * reviewer can revisit whether the negation was legitimate or a hallucination.
 */
export interface NegationPair {
  negatingId: string
  negatedId: string
  /** Chapter at which the negation was resolved. */
  resolvedAt: number
  note?: string
}

export interface TemporalQueryOptions {
  /** 现实现实事务时间视窗：仅当事实未撤回或 `asOfTransactionTime < expired_at` 时可见。 */
  asOfTransactionTime?: number
  /** 是否包含已被 `expired_at` 现实撤回的事实（默认 false）。 */
  includeExpired?: boolean
  /** 是否包含剧情内 `validUntil <= chapter` 已失效的事实（默认 false）。 */
  includeInvalidated?: boolean
  /** 是否按 `tightness_rank` 时间粒度紧密度排序（queryFactsAt 默认 true）。 */
  sortByTightness?: boolean
}

/**
 * 计算时间粒度紧密度排序权重（越高越紧密优先）。
 * 优先使用显式 `tightness_rank` / `tightnessRank`；缺省按时间窗跨度与距当前章节距离确定性推导。
 */
export function computeTemporalTightnessRank(
  fact: TemporalFact,
  atChapter?: number,
): number {
  const explicit = fact.tightness_rank ?? fact.tightnessRank
  if (typeof explicit === "number" && Number.isFinite(explicit)) {
    return explicit
  }
  if (fact.validUntil !== undefined && Number.isFinite(fact.validUntil)) {
    const span = Math.max(1, fact.validUntil - fact.validFrom)
    return Math.round((1 / (1 + span)) * 1_000_000) / 1_000_000
  }
  const distance =
    atChapter !== undefined && Number.isFinite(atChapter)
      ? Math.max(0, atChapter - fact.validFrom)
      : Math.max(0, 100 - Math.min(100, fact.validFrom))
  return Math.round((1 / (10 + distance)) * 1_000_000) / 1_000_000
}

/**
 * Return all facts authoritative at `chapterNumber`.
 *
 * 严格区分剧情内世界时间失效（`validUntil` / `invalid_at`）与现实现实改稿撤回（`expired_at`）：
 * - 现实现实撤回（`expired_at != null`）默认对所有章节隐藏，仅当 `includeExpired: true`
 *   或 `asOfTransactionTime < expired_at` 时可见；
 * - 剧情内有效区间 `[validFrom, validUntil)` 半开区间；`includeInvalidated: true` 可召回旧事实。
 */
export function getFactsAt(
  chapterNumber: number,
  subject: string | undefined,
  facts: readonly TemporalFact[],
  aliasMap?: NameAliasMap,
  opts?: TemporalQueryOptions,
): TemporalFact[] {
  const canonicalSubject = subject !== undefined
    ? resolveCanonicalName(subject, aliasMap)
    : undefined

  const filtered = facts.filter((fact) => {
    const exp = fact.expired_at ?? fact.expiredAt
    if (exp != null) {
      if (opts?.includeExpired === true) {
        // 显式保留已撤回记录
      } else if (opts?.asOfTransactionTime !== undefined && Number.isFinite(opts.asOfTransactionTime)) {
        if (opts.asOfTransactionTime >= exp) return false
      } else {
        return false
      }
    }
    if (fact.validFrom > chapterNumber) return false
    if (!opts?.includeInvalidated && fact.validUntil !== undefined && fact.validUntil <= chapterNumber) {
      return false
    }
    if (canonicalSubject !== undefined) {
      if (resolveCanonicalName(fact.subject, aliasMap) !== canonicalSubject) return false
    }
    return true
  })

  if (opts?.sortByTightness) {
    return filtered
      .map((fact, idx) => ({
        fact,
        idx,
        tightness: computeTemporalTightnessRank(fact, chapterNumber),
      }))
      .sort((a, b) => b.tightness - a.tightness || a.idx - b.idx)
      .map((entry) => entry.fact)
  }

  return filtered
}

/**
 * Alias for getFactsAt — Graphiti-style "what is true at chapter N" query surface.
 * 默认按时间粒度紧密度 `tightness_rank` 降序排序（可通过 `opts.sortByTightness = false` 关闭）。
 */
export function queryFactsAt(
  chapterNumber: number,
  subject: string | undefined,
  facts: readonly TemporalFact[],
  aliasMap?: NameAliasMap,
  opts?: TemporalQueryOptions,
): TemporalFact[] {
  return getFactsAt(chapterNumber, subject, facts, aliasMap, {
    ...opts,
    sortByTightness: opts?.sortByTightness ?? true,
  })
}

/**
 * 标记现实改稿撤回（transaction-time `expired_at`），不改动剧情内 `validUntil`。
 * 单调收窄：若已有更早的 `expired_at` 则保留最小值。
 */
export function expireFactInView(
  facts: TemporalFact[],
  id: string,
  expiredAt: number,
  note?: string,
): { ok: boolean; note?: string } {
  const fact = facts.find((f) => f.id === id)
  if (!fact) return { ok: false }
  const ts = Number.isFinite(expiredAt) ? expiredAt : Date.now()
  const existing = fact.expired_at ?? fact.expiredAt
  const nextVal = existing != null ? Math.min(existing, ts) : ts
  fact.expired_at = nextVal
  fact.expiredAt = nextVal
  return { ok: true, note }
}

/**
 * Close a fact's validity window at `atChapter` (invalidate without deleting).
 * Monotonic: only narrows validUntil. Returns false if id missing.
 * Prefer resolveNegation when a replacing fact exists; use this for soft revoke.
 */
export function invalidateFact(
  facts: TemporalFact[],
  id: string,
  atChapter: number,
  note?: string,
): { ok: boolean; note?: string } {
  const fact = facts.find((f) => f.id === id)
  if (!fact) return { ok: false }
  const ch = Number.isFinite(atChapter) ? Math.trunc(atChapter) : fact.validFrom
  if (ch < (fact.validUntil ?? Infinity)) {
    fact.validUntil = ch
  }
  return { ok: true, note }
}

/**
 * Record that `newFact` supersedes `oldFactId`: close the old fact's validity
 * window at the new fact's validFrom and link the supersedes chain. Mutates
 * the facts array in place (callers pass the live array). No-op if the old
 * fact is missing. The validity window only ever narrows (monotonic
 * convergence, CORR-003): repeated calls settle validUntil to the minimum of
 * all validFrom values passed, regardless of call order.
 */
export function recordSupersession(
  newFact: TemporalFact,
  oldFactId: string,
  facts: TemporalFact[],
): void {
  const oldFact = facts.find((f) => f.id === oldFactId)
  if (!oldFact) return
  // Always link the supersession chain, even when the old fact was already
  // closed earlier — the chain is provenance, not a window mutation.
  if (!newFact.supersedes) newFact.supersedes = []
  if (!newFact.supersedes.includes(oldFactId)) {
    newFact.supersedes.push(oldFactId)
  }
  // Monotonic convergence (CORR-003): only ever NARROW the validity window,
  // never widen it. The final validUntil is the min of all validFrom values
  // ever passed, regardless of call order — order-independent.
  const newValidUntil = newFact.validFrom
  if (newValidUntil < (oldFact.validUntil ?? Infinity)) {
    oldFact.validUntil = newValidUntil
  }
}

/**
 * Record that `negatingFact` negates `negatedFactId`: close the negated
 * fact's validity window and return the NegationPair for audit. The negating
 * fact remains authoritative from its own validFrom. Returns the pair so
 * callers can accumulate an audit log; the negated fact is mutated in place.
 * The validity window only ever narrows (monotonic convergence, CORR-003):
 * repeated calls settle validUntil to the minimum of all validFrom values
 * passed, regardless of call order.
 */
export function resolveNegation(
  negatingFact: TemporalFact,
  negatedFactId: string,
  facts: TemporalFact[],
  note?: string,
): NegationPair | null {
  const negated = facts.find((f) => f.id === negatedFactId)
  if (!negated) return null
  // Monotonic convergence (CORR-003): only ever NARROW the validity window,
  // never widen it. Order-independent across repeated calls.
  const newValidUntil = negatingFact.validFrom
  if (newValidUntil < (negated.validUntil ?? Infinity)) {
    negated.validUntil = newValidUntil
  }
  return {
    negatingId: negatingFact.id,
    negatedId: negatedFactId,
    resolvedAt: negatingFact.validFrom,
    note,
  }
}

/**
 * 54 号设计 ③ 读侧接线：把 facts.json 表（ADR-26 唯一持久化真源，chapter-ingest
 * 写入）投影为 TemporalFact 视图，供 loadTemporalFacts 优先消费。
 *
 * 语义映射（与 factsFromCommittedSnapshots 同形）:
 *   - validFrom  = valid_at；validUntil = invalid_at（半开区间一致）
 *   - expired_at 已设 → 跳过（视为不可见，与 getFactsAtChapter 同语义）
 *   - id 直接用事实稳定 id（含 chapter 溯源，重复投影幂等）
 *   - source = `facts-file:<id>`（provenance 标记，区分 fold 路径的 `chapter-N`）
 *
 * 输出按 (validFrom, id) 双键升序排序，与 fromCanonGraph 确定性约定一致。
 */
export function factsFromFactsFile(
  state: FactsFileShape,
  aliasMap?: NameAliasMap,
): TemporalFact[] {
  const facts: TemporalFact[] = []
  for (const record of state.facts) {
    if (record.expired_at !== undefined) continue
    facts.push({
      id: record.id,
      subject: resolveCanonicalName(record.subject, aliasMap),
      predicate: record.predicate,
      object: record.object,
      validFrom: record.valid_at,
      validUntil: record.invalid_at,
      source: `facts-file:${record.id}`,
    })
  }
  facts.sort((a, b) => a.validFrom - b.validFrom || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  return facts
}

/**
 * Derive a TemporalFact[] view from committed snapshots.
 *
 * ANL-013 C4 no-dual-truth-source: this folds the snapshot chain's
 * newCanonFacts into temporal facts. Only snapshots whose projection status
 * in the ledger is "committed" (or absent from the ledger, treated as
 * committed for read-path robustness) are folded — the ledger remains the
 * single authority for projection commit state. The fact id is keyed by
 * chapter + index so repeated folds are idempotent.
 */
export function factsFromCommittedSnapshots(
  snapshots: readonly ChapterSnapshot[],
  ledger: ProjectionStatusLedger | undefined,
  aliasMap?: NameAliasMap,
): TemporalFact[] {
  // 仅折叠正文章快照（过滤负数大纲快照与 0，避免出现第 -N 章 / 第 0 章伪时序事实）
  const sorted = snapshots
    .filter((s) => Number.isFinite(s.chapterNumber) && s.chapterNumber > 0)
    .sort((a, b) => a.chapterNumber - b.chapterNumber)
  const facts: TemporalFact[] = []

  for (const snapshot of sorted) {
    const chapterKey = String(snapshot.chapterNumber)
    const projectionEntry = ledger?.chapters?.[chapterKey]?.["snapshot"]
    // Skip snapshots whose own snapshot projection is marked failed — they
    // are not authoritative. (committed / pending / absent → include.)
    if (projectionEntry?.status === "failed") continue

    snapshot.newCanonFacts.forEach((raw, idx) => {
      const parsed = parseCanonFact(raw)
      facts.push({
        id: `fact-ch${snapshot.chapterNumber}-${idx}`,
        subject: resolveCanonicalName(parsed.subject, aliasMap),
        predicate: parsed.predicate,
        object: parsed.object,
        validFrom: snapshot.chapterNumber,
        source: `chapter-${snapshot.chapterNumber}`,
        confidence: parsed.confidence,
      })
    })
  }

  return facts
}

/**
 * T25 (A-04.4): canon 图投影 → TemporalFact 视图转换。
 *
 * 输入是 T14 `canon-graph-client` 读出口的 `CanonFact[]`（如 `queryCanonEdges`
 * 的返回值，已经 allowlist 投影 + 禁句柄外泄守护）。本函数把图投影边折叠为与
 * `factsFromCommittedSnapshots` 同形的时序事实视图，供既有消费方（Track B rerank /
 * renderTemporalCanonBlock / auditTemporalFactsStatus）零改动复用 —— VIEW 契约不动：
 * temporal-memory 仍不持有存储，canon 三表（T11）才是真源。
 *
 * 字段映射（canon 时态语义 → TemporalFact 窗口模型）：
 *   - validFrom  = validAt ?? sourceChapter ?? 0（缺时态数据 → 从第 0 章起恒真，保守）
 *   - validUntil = invalidAt ?? undefined（Rust 侧 is_valid_at 同款 [valid_at, invalid_at) 半开区间）
 *   - subject    = sourceId 经 resolveCanonicalName 折叠（别名/NFKC 与 fold 路径一致）
 *   - source     = `canon-graph:<id>`（provenance 标记，区分 fold 路径的 `chapter-N`）
 *
 * 确定性（F-13 跨模型逐字节一致地基）：输出按 (validFrom, id) 双键升序排序，
 * 与 IPC 返回顺序解耦；重复 id 去重；archived 边跳过（非权威）。
 *
 * 默认路径不变：调用方在 canon_migration 缺省/legacy 时仍走
 * factsFromCommittedSnapshots 折叠（向后兼容），仅迁移态 ≥ dual 改用本视图。
 */
export interface CanonFactBiTemporalInput extends CanonFact {
  expiredAt?: number | null
  expired_at?: number | null
  tightnessRank?: number | null
  tightness_rank?: number | null
}

export interface FromCanonGraphOpts {
  /** 查询章节号：用于判定已失效窗口边（invalid_at <= chapter 即 former）。 */
  chapter?: number
  /** 召回已失效窗口边并打 `former` 标记（"曾以为"）。需配合 `chapter` 使用。 */
  includeInvalidated?: boolean
  /** 召回现实改稿已 `expired_at` 撤回的边（默认 false，隐藏已撤回边）。 */
  includeExpired?: boolean
  /** 事务时间视角：仅保留未撤回或 `asOfTransactionTime < expired_at` 的边。 */
  asOfTransactionTime?: number
}

/**
 * 把 T14 `canon-graph-client` 读出口边折叠为时序事实视图（VIEW，不持有存储）。
 *
 * 扩展（C / 方案 X 全做 M+）：`opts.includeInvalidated=true` 且给定 `chapter` 时，
 * 对 `invalidAt != null && invalidAt <= chapter` 的边保留并打 `former: true` 标记
 * （"曾成立的事实"），交由消费方独立分块渲染 —— 不并入当前有效时序事实。
 * 扩展（MOD-10-ts）：透传/过滤现实撤回 `expired_at` 并透传 `tightness_rank`。
 * 缺省（无 opts）无新字段输入时行为完全不变：仅做 allowlist 投影 + 去重 + 确定排序。
 */
export function fromCanonGraph(
  facts: readonly CanonFactBiTemporalInput[],
  aliasMap?: NameAliasMap,
  opts?: FromCanonGraphOpts,
): TemporalFact[] {
  const out: TemporalFact[] = []
  const seen = new Set<string>()
  const chapter = opts?.chapter
  const includeInvalidated = opts?.includeInvalidated === true
  const includeExpired = opts?.includeExpired === true
  const asOfTx = opts?.asOfTransactionTime

  for (const fact of facts) {
    if (fact.archived) continue
    if (seen.has(fact.id)) continue
    seen.add(fact.id)

    const exp = fact.expiredAt ?? fact.expired_at ?? null
    if (exp != null && !includeExpired) {
      if (asOfTx === undefined || !Number.isFinite(asOfTx) || asOfTx >= exp) {
        continue
      }
    }

    const validUntil = fact.invalidAt ?? undefined
    // former 标记：include_invalidated 模式下，边在查询章节之前已失效 → 曾成立。
    const former =
      includeInvalidated && chapter != null && validUntil != null && validUntil <= chapter
        ? true
        : undefined
    const tight = fact.tightnessRank ?? fact.tightness_rank
    const hasTight = typeof tight === "number" && Number.isFinite(tight)

    out.push({
      id: fact.id,
      subject: resolveCanonicalName(fact.sourceId, aliasMap),
      predicate: fact.predicate,
      object: fact.targetId,
      validFrom: fact.validAt ?? fact.sourceChapter ?? 0,
      validUntil,
      former,
      source: `canon-graph:${fact.id}`,
      confidence: fact.confidence ?? undefined,
      // D1：携带认知模态；A：携带 as-of-revision 溯源戳。
      modality: fact.modality ?? undefined,
      recordedRevision: fact.recordedRevision ?? undefined,
      ...(exp != null ? { expired_at: exp, expiredAt: exp } : {}),
      ...(hasTight ? { tightness_rank: tight, tightnessRank: tight } : {}),
    })
  }
  // 确定性输出序：(validFrom 升序, tightness_rank 降序, id 升序，码点序 —— 不依赖 locale)。
  out.sort((a, b) => {
    if (a.validFrom !== b.validFrom) return a.validFrom - b.validFrom
    const ta = a.tightness_rank ?? a.tightnessRank
    const tb = b.tightness_rank ?? b.tightnessRank
    if (ta !== undefined || tb !== undefined) {
      const diff = (tb ?? 0) - (ta ?? 0)
      if (diff !== 0) return diff
    }
    return a.id < b.id ? -1 : 1
  })
  return out
}

/**
 * Parse a raw canon-fact string ("subject：predicate object" or
 * "subject 是 object") into subject / predicate / object. Falls back to a
 * whole-string subject with an empty predicate/object when no separator
 * matches — the fact is still recorded so it remains queryable.
 */
function parseCanonFact(raw: string): {
  subject: string
  predicate: string
  object: string
  confidence?: number
} {
  const trimmed = raw.trim()
  if (!trimmed) return { subject: "", predicate: "", object: "" }

  // "subject：predicate object" form.
  const colonMatch = trimmed.match(/^(.+?)[:：]\s*(.+)$/)
  if (colonMatch) {
    return {
      subject: colonMatch[1].trim(),
      predicate: "是",
      object: colonMatch[2].trim(),
    }
  }

  // "subject 是/为/属于 object" form.
  const verbMatch = trimmed.match(/^(.+?)\s*(?:是|为|属于|拥有)\s*(.+)$/)
  if (verbMatch) {
    return {
      subject: verbMatch[1].trim(),
      predicate: "是",
      object: verbMatch[2].trim(),
    }
  }

  return { subject: trimmed.slice(0, 20).trim(), predicate: "", object: "" }
}

/**
 * Render temporal facts authoritative at `chapterNumber` as a protected-tier
 * canon block for context injection. Returns "" when no facts are active so
 * callers can unconditionally concat.
 */
function resolveConsolidatedView(
  active: readonly TemporalFact[],
  aliasMap?: NameAliasMap,
  opts?: { readonly preConsolidated?: ConsolidateObservationsResult | null },
): ConsolidateObservationsResult | null {
  if (opts && "preConsolidated" in opts) {
    return opts.preConsolidated ?? null
  }
  const assertiveForObs = active.filter(
    (f) =>
      f.former !== true &&
      f.modality !== "belief" &&
      f.modality !== "hypothesis" &&
      f.modality !== "retconned",
  )
  return assertiveForObs.length >= 2
    ? getCachedConsolidatedObservations(assertiveForObs, { minProofCount: 2, aliasMap })
    : null
}

export function renderTemporalCanonBlock(
  chapterNumber: number,
  facts: readonly TemporalFact[],
  aliasMap?: NameAliasMap,
  opts?: { readonly preConsolidated?: ConsolidateObservationsResult | null },
): string {
  const active = getFactsAt(chapterNumber, undefined, facts, aliasMap)
  if (active.length === 0) return ""
  const consolidated = resolveConsolidatedView(active, aliasMap, opts)
  const consolidatedFactIds = new Set(
    consolidated ? consolidated.observations.flatMap((obs) => obs.evidenceIds) : [],
  )
  const lines: string[] = []
  for (const obs of consolidated?.observations ?? []) {
    const windowTag =
      obs.firstValidFrom === obs.latestValidFrom
        ? `第${obs.firstValidFrom}章起`
        : `第${obs.firstValidFrom}-${obs.latestValidFrom}章`
    const tail = [obs.predicate, obs.object].filter(Boolean).join(" ")
    lines.push(`- [${windowTag}] ${obs.subject}${tail ? "：" + tail : ""}（证据×${obs.proof_count}）`)
  }
  for (const f of active) {
    if (f.id && consolidatedFactIds.has(f.id.trim())) continue
    const tail = f.object ? `${f.predicate} ${f.object}`.trim() : ""
    // 落点①：belief/hypothesis 认知标记 —— 角色「认为」而非陈述事实。
    const cognitive = f.modality === "belief" || f.modality === "hypothesis"
    const head = cognitive ? `${f.subject}认为` : f.subject
    let line = `- [第${f.validFrom}章起] ${head}${tail ? "：" + tail : ""}`
    // A：former/retcon 溯源标记 —— 用 recordedRevision 打「第N版修订前成立」。
    if (f.former === true || f.modality === "retconned") {
      const stamp = f.recordedRevision != null ? `第${f.recordedRevision}版` : ""
      line += `（${stamp}修订前成立）`
    }
    lines.push(line)
  }
  return `# 时序事实（截至第${chapterNumber}章有效）\n${lines.join("\n")}`
}

/**
 * TASK-001 (RPC-4 Track B): rerank active entities by temporal facts.
 *
 * 纯函数 —— 无 IO，无 LLM。接收 Track A (selectActiveEntities) 已筛选的
 * activeEntities，叠加 canon 路已 load 的 temporalFacts，将「在 chapterNumber
 * 章有效的时序事实 subject 命中」的 entity boost 到 rank 0。
 *
 * 不变量 (D6 —— 只升不降, 上限 rank 0, additive):
 *   - 已是 rank 0 的 entity (依 relevance tags) 永不降级；
 *   - rank > 0 且命中的 entity 升到 rank 0 (上限 rank 0)；
 *   - 未命中的 entity 保持原 rank 不变；
 *   - temporalFacts 为 null 或 activeEntities 为空时返回原序 (零命中退化加性,
 *     永不破坏 Track A 基线)。
 *
 * 稳定排序显式编码 (NEW-W7): 用 (finalRank, originalIndex) tuple 双键比较器,
 * 不依赖 V8 TimSort 运行时稳定性。
 */
export function rerankActiveEntitiesByTemporalFacts(
  activeEntities: ContextEntity[],
  temporalFacts: readonly TemporalFact[] | null,
  chapterNumber: number,
): ContextEntity[] {
  // 零命中退化：temporalFacts 为 null 或 activeEntities 为空时原序返回 (加性)。
  if (temporalFacts === null || activeEntities.length === 0) {
    return activeEntities
  }

  // 复刻 selectActiveEntities:1258-1266 的 rank 重算 —— ContextEntity 无持久化
  // 的 relevanceRank 字段 (仅 closure 局部), 故须从 entity.tags 推 rank。
  const computeRank = (e: ContextEntity, chapterN: number): number => {
    let rank = 1
    const tagStr = (e.tags ?? []).join(" ")
    if (tagStr.includes("relevance:high")) rank = 0
    else if (tagStr.includes("relevance:low")) rank = 2
    if (chapterN && tagStr.includes(`location:chapter-${chapterN}`)) rank = 0
    return rank
  }

  const tuples = activeEntities.map((entity, originalIndex) => {
    const rank = computeRank(entity, chapterNumber)
    // 简化路径 ii: 对每个 entity 用空 aliases 兜底构造 NameAliasMap 传 getFactsAt,
    // resolveCanonicalName 折叠别名匹配 fact.subject (F-07 覆盖度不足则退化原序)。
    const hits = getFactsAt(
      chapterNumber,
      entity.name,
      temporalFacts,
      { canonical: resolveCanonicalName(entity.name), aliases: [] } as NameAliasMap,
    )
    // 只升不降: 命中且 computeRank>0 → boost rank 0; 已 rank 0 命中也不动 (D6)。
    const boosted = hits.length > 0 && rank > 0
    const finalRank = boosted ? 0 : rank
    return { entity, originalIndex, finalRank }
  })

  // 稳定排序显式编码: finalRank 升序主键 + originalIndex 升序次键保稳定。
  tuples.sort((a, b) => a.finalRank - b.finalRank || a.originalIndex - b.originalIndex)
  return tuples.map((t) => t.entity)
}

/**
 * MOD-10-ts 生产消费桥：从活跃时序事实归并稳健 Observations（带 `proof_count`）。
 */
export function consolidateFactsToObservations(
  facts: readonly TemporalFact[],
  opts?: ConsolidateObservationsOptions,
): ConsolidateObservationsResult {
  return consolidateTemporalObservations(facts, opts)
}

/**
 * MOD-10-ts 生产消费桥：为冲突合并生成 0..N 整数序号 ↔ CanonEdge ID 双向映射并支持还原。
 */
export function createTemporalConflictEdgeMap(
  facts: readonly (string | { id: string })[],
): SequentialEdgeIdMap {
  return createSequentialEdgeIdMap(facts)
}

export function resolveTemporalConflictEdgeIds(
  map: SequentialEdgeIdMap,
  indices: readonly (number | string)[],
): ResolveSequentialEdgeIdsResult {
  return resolveSequentialEdgeIds(map, indices)
}

/**
 * MOD-10-ts 生产消费桥：Markdown 文件与 LanceDB 索引行五态纯函数对账。
 */
export function reconcileTemporalMarkdownIndex(
  diskFiles: readonly MdDiskFileEntry[],
  indexRows: readonly LanceDbIndexRow[],
  opts?: ReconcileMdLanceDbOptions,
): ReconcileMdLanceDbResult {
  return reconcileMdLanceDb(diskFiles, indexRows, opts)
}

export {
  applyDeterministicConsolidation,
  clearConsolidatedObservationsCache,
  resolveCharacterAliasAlignment,
}
