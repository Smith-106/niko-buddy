// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * memory-consolidation-policy.ts — W1-5 记忆巩固语义/时序职责硬解耦与渲染缓存视图（零 LLM）。
 *
 * 设计红线：
 *  1. 语义动作仅限 `repeat | supersede | retract`，且别名对齐严格限定 `entityType === "character"`；
 *  2. 覆写方向由确定性 `(chapterNumber, revisionSeq)` 陈述序裁决，绝不允许旧章回忆覆写新章现行事实；
 *  3. 历史前态按单键 `maxPriorHistoryPerKey`（默认 5）封顶裁剪；
 *  4. 提供基于内容指纹的轻量 LRU 巩固视图缓存，把重型 `consolidateTemporalObservations` 移出渲染热路径。
 */

import {
  consolidateTemporalObservations,
  type ConsolidateObservationsOptions,
  type ConsolidateObservationsResult,
} from "../kernel/md-lancedb-reconcile"
import type { NameAliasMap } from "../book-analysis/types"
import type { TemporalFact } from "./temporal-memory"

export type SemanticConsolidationAction = "repeat" | "supersede" | "retract"

export interface EntityAliasAlignmentInput {
  readonly entityType: string
  readonly canonicalName: string
  readonly alias: string
}

export interface AliasAlignmentDecision {
  readonly allowed: boolean
  readonly canonicalName?: string
  readonly alias?: string
  readonly reason: "character_alias_accepted" | "non_character_entity_blocked" | "invalid_alias_input"
}

/**
 * 别名对齐守卫：严格限定 `entityType === "character"`，地点/物品/组织/事件等非角色实体一律阻断合并，
 * 防止不同名称的法宝/地点被误折叠。
 */
export function resolveCharacterAliasAlignment(
  input: EntityAliasAlignmentInput,
): AliasAlignmentDecision {
  const entityType = input.entityType.trim().toLowerCase()
  const canonicalName = input.canonicalName.trim()
  const alias = input.alias.trim()
  if (!canonicalName || !alias || canonicalName === alias) {
    return { allowed: false, reason: "invalid_alias_input" }
  }
  if (entityType !== "character") {
    return { allowed: false, reason: "non_character_entity_blocked" }
  }
  return {
    allowed: true,
    canonicalName,
    alias,
    reason: "character_alias_accepted",
  }
}

export interface ConsolidationFactRecord {
  readonly id: string
  readonly subject: string
  readonly predicate: string
  readonly object: string
  readonly chapterNumber: number
  readonly revisionSeq: number
  readonly entityType?: string
  readonly proofCount?: number
  readonly former?: boolean
  readonly validUntil?: number
  readonly retracted?: boolean
}

export interface MemoryConsolidationProposal {
  readonly action: SemanticConsolidationAction
  readonly targetFactId?: string
  readonly incomingFact: ConsolidationFactRecord
  readonly aliasAlignment?: EntityAliasAlignmentInput
}

export interface DeterministicConsolidationOptions {
  /** 同 `(subject, predicate)` 键保留的历史前态上限（默认 5）。 */
  readonly maxPriorHistoryPerKey?: number
}

export interface DeterministicConsolidationOutcome {
  readonly decision:
    | "applied_repeat"
    | "applied_supersede"
    | "applied_retract"
    | "inserted_new"
    | "rejected_stale_order"
  readonly facts: readonly ConsolidationFactRecord[]
  readonly aliasDecision?: AliasAlignmentDecision
  readonly prunedPriorCount: number
}

const DEFAULT_MAX_PRIOR_HISTORY = 5

function factKey(f: Pick<ConsolidationFactRecord, "subject" | "predicate">): string {
  return `${f.subject.trim().toLowerCase()}::${f.predicate.trim().toLowerCase()}`
}

/** 按 `(chapterNumber, revisionSeq)` 确定性比较陈述序：正数表示 a 晚于 b。 */
function comparePresentationOrder(
  a: Pick<ConsolidationFactRecord, "chapterNumber" | "revisionSeq">,
  b: Pick<ConsolidationFactRecord, "chapterNumber" | "revisionSeq">,
): number {
  if (a.chapterNumber !== b.chapterNumber) return a.chapterNumber - b.chapterNumber
  return a.revisionSeq - b.revisionSeq
}

function findActiveTarget(
  facts: readonly ConsolidationFactRecord[],
  proposal: MemoryConsolidationProposal,
): number {
  if (proposal.targetFactId) {
    const byId = facts.findIndex((f) => f.id === proposal.targetFactId && !f.former && !f.retracted)
    if (byId >= 0) return byId
  }
  const key = factKey(proposal.incomingFact)
  return facts.findIndex((f) => !f.former && !f.retracted && factKey(f) === key)
}

function prunePriorHistoryForKey(
  facts: ConsolidationFactRecord[],
  key: string,
  maxPrior: number,
): number {
  const priorIndices: number[] = []
  for (let i = 0; i < facts.length; i += 1) {
    const f = facts[i]!
    if (f.former && factKey(f) === key) priorIndices.push(i)
  }
  if (priorIndices.length <= maxPrior) return 0
  priorIndices.sort((ia, ib) => comparePresentationOrder(facts[ib]!, facts[ia]!))
  const dropSet = new Set(priorIndices.slice(maxPrior))
  const next = facts.filter((_, idx) => !dropSet.has(idx))
  facts.length = 0
  facts.push(...next)
  return dropSet.size
}

/**
 * 确定性记忆巩固裁决器：
 * LLM 仅提供语义动作（`repeat | supersede | retract`），覆写/撤回方向完全受 `(chapterNumber, revisionSeq)` 陈述序约束。
 */
export function applyDeterministicConsolidation(
  existingFacts: readonly ConsolidationFactRecord[],
  proposal: MemoryConsolidationProposal,
  opts: DeterministicConsolidationOptions = {},
): DeterministicConsolidationOutcome {
  const maxPrior =
    typeof opts.maxPriorHistoryPerKey === "number" && opts.maxPriorHistoryPerKey >= 0
      ? Math.floor(opts.maxPriorHistoryPerKey)
      : DEFAULT_MAX_PRIOR_HISTORY
  const aliasDecision = proposal.aliasAlignment
    ? resolveCharacterAliasAlignment(proposal.aliasAlignment)
    : undefined
  const nextFacts = existingFacts.map((f) => ({ ...f }))
  const targetIdx = findActiveTarget(nextFacts, proposal)
  const incoming = proposal.incomingFact

  if (targetIdx < 0) {
    if (proposal.action === "retract") {
      return { decision: "rejected_stale_order", facts: nextFacts, aliasDecision, prunedPriorCount: 0 }
    }
    nextFacts.push({
      ...incoming,
      proofCount: Math.max(1, incoming.proofCount ?? 1),
      former: false,
      retracted: false,
    })
    return { decision: "inserted_new", facts: nextFacts, aliasDecision, prunedPriorCount: 0 }
  }

  const current = nextFacts[targetIdx]!
  const orderCmp = comparePresentationOrder(incoming, current)

  if (proposal.action === "repeat") {
    nextFacts[targetIdx] = {
      ...current,
      proofCount: Math.max(1, current.proofCount ?? 1) + Math.max(1, incoming.proofCount ?? 1),
    }
    return { decision: "applied_repeat", facts: nextFacts, aliasDecision, prunedPriorCount: 0 }
  }

  if (orderCmp < 0) {
    // 确定性防倒写守卫：旧章或旧修订绝不允许覆写/撤回新章现行事实
    return { decision: "rejected_stale_order", facts: nextFacts, aliasDecision, prunedPriorCount: 0 }
  }

  if (proposal.action === "retract") {
    nextFacts[targetIdx] = { ...current, retracted: true }
    return { decision: "applied_retract", facts: nextFacts, aliasDecision, prunedPriorCount: 0 }
  }

  // supersede：旧现行事实转为历史前态并裁剪历史上限，激活新事实
  nextFacts[targetIdx] = {
    ...current,
    former: true,
    validUntil: incoming.chapterNumber,
  }
  nextFacts.push({
    ...incoming,
    proofCount: Math.max(1, incoming.proofCount ?? 1),
    former: false,
    retracted: false,
  })
  const prunedPriorCount = prunePriorHistoryForKey(nextFacts, factKey(incoming), maxPrior)
  return { decision: "applied_supersede", facts: nextFacts, aliasDecision, prunedPriorCount }
}

// ──────────────────────────────────────────────────────────────────────────
// 渲染热路径脱敏缓存视图（消除 renderTemporalCanonBlock 每次渲染重复巩固）
// ──────────────────────────────────────────────────────────────────────────

const MAX_CONSOLIDATED_VIEW_CACHE = 128
const consolidatedViewCache = new Map<string, ConsolidateObservationsResult>()

function buildFactsFingerprint(
  facts: readonly TemporalFact[],
  minProofCount: number,
  aliasMap?: NameAliasMap,
): string {
  const aliasSig = aliasMap
    ? `${aliasMap.canonical}:${[...aliasMap.aliases].join(",")}`
    : ""
  const factSig = facts
    .map((f) => `${f.id}|${f.subject}|${f.predicate}|${f.object}|${f.validFrom}|${f.validUntil ?? ""}|${f.modality ?? ""}|${f.former ? 1 : 0}`)
    .join(";")
  return `${minProofCount}#${aliasSig}#${factSig}`
}

/**
 * 读取或构建已巩固的时序观察缓存视图，供 `renderTemporalCanonBlock` 消费以移出读热路径重复计算。
 */
export function getCachedConsolidatedObservations(
  facts: readonly TemporalFact[],
  opts: ConsolidateObservationsOptions = {},
): ConsolidateObservationsResult {
  const minProofCount = opts.minProofCount ?? 2
  const key = buildFactsFingerprint(facts, minProofCount, opts.aliasMap)
  const hit = consolidatedViewCache.get(key)
  if (hit) {
    consolidatedViewCache.delete(key)
    consolidatedViewCache.set(key, hit)
    return hit
  }
  const computed = consolidateTemporalObservations(facts, opts)
  consolidatedViewCache.set(key, computed)
  if (consolidatedViewCache.size > MAX_CONSOLIDATED_VIEW_CACHE) {
    const oldest = consolidatedViewCache.keys().next().value
    if (oldest) consolidatedViewCache.delete(oldest)
  }
  return computed
}

/** 清空已巩固视图缓存（供跨项目切换或单测隔离调用）。 */
export function clearConsolidatedObservationsCache(): void {
  consolidatedViewCache.clear()
}
