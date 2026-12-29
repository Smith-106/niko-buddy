// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * chapter-ingest-legacy-backfill.ts — Issue #93 / #114 / #148 存量 facts.json 清洗与
 * promotions.json indexMode 回填纯辅助模块（从 `chapter-ingest-commit.ts` 拆分，零行为变更）。
 *
 * 严格遵守单写者边界（NOVEL_JSON_WRITER_ALLOWLIST）：
 *   - 本模块不直接调用 `writeFileAtomic` 写 `.novel/facts.json` 或 `.novel/promotions.json`；
 *   - `.novel/facts.json` 写盘动作由调用方 `chapter-ingest-commit.ts` 通过 `deps.writeFactsFile` 注入。
 */

import { readFile } from "@/commands/fs"
import type { FactRecord, FactsFileShape } from "../canon/facts-store"
import type { PromotionIndexMode, PromotionRecord, PromotionStore } from "../memory/promotion-bridge"
import { withProjectLock } from "../novel-locks"
import { isMissingFile } from "./chapter-ingest-snapshot-io"

export interface LegacyFactSanitizeHelpers {
  sanitizeFactSubject: (rawSubject: string, rawFact?: string) => string
  normalizeFactPredicate: (rawPredicate: string) => string
  extractEnrichedFactEntry: (
    rawFact: string,
    chapterId?: string,
  ) => { subject: string; predicate: string; object: string; structured: boolean }
  shouldSupersedeUnstructuredStateFact: (subject: string, priorObject: string, incomingObject: string) => boolean
  shouldSupersedeActiveFact: (predicate: string, priorObject: string, incomingObject: string) => boolean
}

export interface SanitizeLegacyFactsResult {
  next: FactsFileShape
  changed: boolean
  subjectsCleaned: number
  predicatesEnriched: number
  supersededCount: number
}

/**
 * 幂等清洗存量 `facts.json`：
 * 1. 清洗被截断/带脏前缀的 `subject`；
 * 2. 对 `predicate === "状态"` 的存量整句做确定性三元组升级；
 * 3. 按 `valid_at` 升序对同 `(subject, predicate)` 且取值变更的活跃历史事实闭合 `invalid_at` + `supersededBy`。
 */
export function runSanitizeAndSupersedeLegacyFacts(
  factsState: FactsFileShape,
  helpers: LegacyFactSanitizeHelpers,
): SanitizeLegacyFactsResult {
  let subjectsCleaned = 0
  let predicatesEnriched = 0
  let supersededCount = 0
  let changed = false

  const normalizedFacts: FactRecord[] = factsState.facts.map((fact) => {
    let nextSubject = helpers.sanitizeFactSubject(fact.subject, fact.object)
    let nextPredicate = helpers.normalizeFactPredicate(fact.predicate)
    let nextObject = fact.object

    if (fact.predicate === "状态") {
      const enriched = helpers.extractEnrichedFactEntry(fact.object, `ch-${fact.valid_at}`)
      if (enriched.structured) {
        nextSubject = enriched.subject
        nextPredicate = enriched.predicate
        nextObject = enriched.object
        predicatesEnriched += 1
      }
    }

    if (nextSubject !== fact.subject) {
      subjectsCleaned += 1
    }
    if (nextSubject !== fact.subject || nextPredicate !== fact.predicate || nextObject !== fact.object) {
      changed = true
      return { ...fact, subject: nextSubject, predicate: nextPredicate, object: nextObject }
    }
    return { ...fact }
  })

  // 按 valid_at 升序（同章保原序）建立同 (subject, predicate) 跨章 supersede 链（含保守非结构化状态取代）
  const orderedIndices = normalizedFacts
    .map((fact, index) => ({ fact, index }))
    .filter(({ fact }) => fact.expired_at === undefined)
    .sort((a, b) => a.fact.valid_at - b.fact.valid_at || a.index - b.index)

  const activeByKey = new Map<string, number[]>()
  for (const { index } of orderedIndices) {
    const curr = normalizedFacts[index]!
    const key = `${curr.subject}\u0000${curr.predicate}`
    const priorIndices = activeByKey.get(key) ?? []
    const toClose: number[] = []
    const stillActive: number[] = []

    for (const priorIdx of priorIndices) {
      const prior = normalizedFacts[priorIdx]!
      if (prior.invalid_at !== undefined) continue
      const conflicts =
        curr.predicate === "状态"
          ? helpers.shouldSupersedeUnstructuredStateFact(curr.subject, prior.object, curr.object)
          : helpers.shouldSupersedeActiveFact(curr.predicate, prior.object, curr.object)
      if (prior.valid_at < curr.valid_at && conflicts) {
        toClose.push(priorIdx)
      } else {
        stillActive.push(priorIdx)
      }
    }

    if (toClose.length > 0) {
      const closedIds: string[] = []
      for (const priorIdx of toClose) {
        const prior = normalizedFacts[priorIdx]!
        normalizedFacts[priorIdx] = {
          ...prior,
          invalid_at: curr.valid_at,
          supersededBy: curr.id,
        }
        closedIds.push(prior.id)
        supersededCount += 1
        changed = true
      }
      const mergedSupersedes = [...new Set([...(curr.supersedes ?? []), ...closedIds])]
      normalizedFacts[index] = { ...curr, supersedes: mergedSupersedes }
    }

    if (curr.invalid_at === undefined) {
      stillActive.push(index)
    }
    activeByKey.set(key, stillActive)
  }

  if (!changed) {
    return { next: factsState, changed: false, subjectsCleaned: 0, predicatesEnriched: 0, supersededCount: 0 }
  }
  return {
    next: { ...factsState, facts: normalizedFacts },
    changed: true,
    subjectsCleaned,
    predicatesEnriched,
    supersededCount,
  }
}

export interface BackfillLegacyPromotionsResult {
  next: PromotionStore
  changed: boolean
  backfilledCount: number
}

/**
 * 幂等回填存量 `promotions.json` 缺失的 `indexMode` 与 `indexModeReason`（纯函数，零 IO）。
 */
export function backfillLegacyPromotionIndexModes(
  store: PromotionStore,
  options?: { defaultIndexMode?: PromotionIndexMode; reason?: string },
): BackfillLegacyPromotionsResult {
  const defaultIndexMode: PromotionIndexMode = options?.defaultIndexMode ?? "fts_only"
  const reason = options?.reason ?? "legacy_backfill_missing_index_mode"
  const nextRecords: Record<string, PromotionRecord> = {}
  let backfilledCount = 0

  for (const [key, rec] of Object.entries(store.records ?? {})) {
    if (!rec || typeof rec !== "object") continue
    if (rec.indexMode) {
      nextRecords[key] = rec
      continue
    }
    backfilledCount += 1
    nextRecords[key] = {
      ...rec,
      indexMode: defaultIndexMode,
      ...(rec.indexModeReason ? {} : { indexModeReason: reason }),
    }
  }

  if (backfilledCount === 0) {
    return { next: store, changed: false, backfilledCount: 0 }
  }
  return {
    next: { ...store, records: nextRecords },
    changed: true,
    backfilledCount,
  }
}

export interface LegacyFactsAndPromotionsBackfillResult {
  dryRun: boolean
  factsUpdated: boolean
  factsWouldUpdate: boolean
  subjectsCleaned: number
  predicatesEnriched: number
  supersededCount: number
  promotionsBackfilledCount: number
  promotionsPersisted: boolean
  promotionsPendingWrite: boolean
  promotionsNextStore?: PromotionStore
}

export interface BackfillLegacyFactsAndPromotionsOptions {
  dryRun?: boolean
  defaultIndexMode?: PromotionIndexMode
  indexModeReason?: string
  writePromotionsStore?: (projectPath: string, nextStore: PromotionStore) => Promise<void>
}

export interface BackfillLegacyFactsAndPromotionsDeps {
  sanitizeFacts: (factsState: FactsFileShape) => SanitizeLegacyFactsResult
  writeFactsFile: (projectPath: string, serializedFacts: string) => Promise<void>
}

/**
 * 幂等迁移/回填核心流程（由 `chapter-ingest-commit.ts` 的 `backfillLegacyFactsAndPromotions` 委托调用）。
 */
export async function runBackfillLegacyFactsAndPromotions(
  projectPath: string,
  deps: BackfillLegacyFactsAndPromotionsDeps,
  options?: BackfillLegacyFactsAndPromotionsOptions,
): Promise<LegacyFactsAndPromotionsBackfillResult> {
  const pp = projectPath.replace(/\\/g, "/").replace(/\/+$/, "")
  const dryRun = options?.dryRun === true
  const { loadFactsFile, saveFactsFile } = await import("../canon/facts-store")
  const factsPath = `${pp}/.novel/facts.json`

  let factsUpdated = false
  let factsWouldUpdate = false
  let subjectsCleaned = 0
  let predicatesEnriched = 0
  let supersededCount = 0

  await withProjectLock(`facts:${pp}`, async () => {
    let raw: string | undefined
    try {
      raw = await readFile(factsPath)
    } catch (err) {
      if (!(await isMissingFile(factsPath, err))) throw err
    }
    if (raw === undefined) return
    const loaded = loadFactsFile(raw, { strict: true })
    const sanitized = deps.sanitizeFacts(loaded)
    subjectsCleaned = sanitized.subjectsCleaned
    predicatesEnriched = sanitized.predicatesEnriched
    supersededCount = sanitized.supersededCount
    factsWouldUpdate = sanitized.changed
    if (sanitized.changed && !dryRun) {
      await deps.writeFactsFile(pp, saveFactsFile(sanitized.next))
      factsUpdated = true
    }
  })

  const promotionsPath = `${pp}/.novel/promotions.json`
  let promotionsBackfilledCount = 0
  let promotionsPersisted = false
  let promotionsPendingWrite = false
  let promotionsNextStore: PromotionStore | undefined

  let rawPromotions: string | undefined
  try {
    rawPromotions = await readFile(promotionsPath)
  } catch (err) {
    if (!(await isMissingFile(promotionsPath, err))) throw err
  }
  if (rawPromotions !== undefined && rawPromotions.trim().length > 0) {
    const parsed = JSON.parse(rawPromotions) as Partial<PromotionStore>
    if (parsed && typeof parsed === "object" && parsed.records && typeof parsed.records === "object") {
      const filled = backfillLegacyPromotionIndexModes(parsed as PromotionStore, {
        defaultIndexMode: options?.defaultIndexMode,
        reason: options?.indexModeReason,
      })
      promotionsBackfilledCount = filled.backfilledCount
      if (filled.changed) {
        promotionsNextStore = filled.next
        if (!dryRun && options?.writePromotionsStore) {
          await options.writePromotionsStore(pp, filled.next)
          promotionsPersisted = true
        } else {
          promotionsPendingWrite = true
        }
      }
    }
  }

  return {
    dryRun,
    factsUpdated,
    factsWouldUpdate,
    subjectsCleaned,
    predicatesEnriched,
    supersededCount,
    promotionsBackfilledCount,
    promotionsPersisted,
    promotionsPendingWrite,
    ...(promotionsNextStore ? { promotionsNextStore } : {}),
  }
}
