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
    if (fact.expired_at !== undefined || fact.invalid_at !== undefined) {
      return { ...fact }
    }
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

  // 按 valid_at 升序（同章保原序）建立同 (subject, predicate) 跨章 supersede 链（跳过已过期/已失效事实）
  const orderedIndices = normalizedFacts
    .map((fact, index) => ({ fact, index }))
    .filter(({ fact }) => fact.expired_at === undefined && fact.invalid_at === undefined)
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

function parsePromotionsJsonStrict(rawPromotions: string): Partial<PromotionStore> | null {
  const cleaned = rawPromotions.replace(/^\uFEFF/, "")
  if (cleaned.trim().length === 0) return null
  const parsed: unknown = JSON.parse(cleaned)
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("promotions.json 格式损坏：根节点必须是 JSON 对象")
  }
  const obj = parsed as Partial<PromotionStore>
  if (obj.records !== undefined && (typeof obj.records !== "object" || obj.records === null || Array.isArray(obj.records))) {
    throw new Error("promotions.json 格式损坏：records 必须是对象映射")
  }
  return obj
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
  const promotionsPath = `${pp}/.novel/promotions.json`

  // Phase 1：先在 promotions 项目锁内读取、剥除 UTF-8 BOM 并严格校验 promotions.json，
  // 若 promotions.json 损坏则在写盘 facts.json 前立即失败，禁止半迁移。
  let promotionsBackfilledCount = 0
  let promotionsPersisted = false
  let promotionsPendingWrite = false
  let promotionsNextStore: PromotionStore | undefined

  await withProjectLock(`promotions:${pp}`, async () => {
    let rawPromotions: string | undefined
    try {
      rawPromotions = await readFile(promotionsPath)
    } catch (err) {
      if (!(await isMissingFile(promotionsPath, err))) throw err
    }
    if (rawPromotions === undefined) return
    const parsed = parsePromotionsJsonStrict(rawPromotions)
    if (parsed && parsed.records) {
      const filled = backfillLegacyPromotionIndexModes(parsed as PromotionStore, {
        defaultIndexMode: options?.defaultIndexMode,
        reason: options?.indexModeReason,
      })
      promotionsBackfilledCount = filled.backfilledCount
      if (filled.changed) {
        promotionsNextStore = filled.next
      }
    }
  })

  // Phase 2：promotions.json 校验无损后，再在 facts 项目锁内清洗并原子写回 facts.json。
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
    const loaded = loadFactsFile(raw.replace(/^\uFEFF/, ""), { strict: true })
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

  // Phase 3：通过单写者回调持久化 promotions.json（writePromotionsStore 自身持有 promotions:<pp> 锁，不得嵌套调用）。
  if (promotionsNextStore) {
    if (!dryRun && options?.writePromotionsStore) {
      await options.writePromotionsStore(pp, promotionsNextStore)
      promotionsPersisted = true
    } else {
      promotionsPendingWrite = true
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

export interface ReconcileChapterFactsOnRecommitParams {
  factsState: FactsFileShape
  chapterNumber: number
  chapterId: string
  canonFacts: readonly string[]
  parseFact: (rawFact: string, chapterId: string) => { subject: string; predicate: string; object: string }
  parseLegacySubject?: (rawFact: string) => string
  applyChapterFacts: (
    state: FactsFileShape,
    chapterNumber: number,
    chapterId: string,
    canonFacts: readonly string[],
  ) => { next: FactsFileShape; factIds: Set<string>; superseded: number }
  removeChapterFacts: (state: FactsFileShape, chapterNumber: number) => FactsFileShape
  recordEpisode: (state: FactsFileShape, chapterNumber: number, factIds: string[]) => FactsFileShape
}

export interface ReconcileChapterFactsOnRecommitResult {
  next: FactsFileShape
  changed: boolean
  added: number
  superseded: number
}

function matchesDesiredRecommitFact(
  fact: FactsFileShape["facts"][number],
  desired: { subject: string; predicate: string; object: string; legacySubject?: string; rawFact: string },
): boolean {
  if (fact.subject === desired.subject && fact.predicate === desired.predicate && fact.object === desired.object) {
    return true
  }
  return (
    desired.legacySubject !== undefined &&
    fact.subject === desired.legacySubject &&
    fact.predicate === "状态" &&
    fact.object === desired.rawFact
  )
}

/**
 * #162.4：重提交同一章节的 `newCanonFacts` 时先核对是否变化：
 * - 若该章已有旧事实/episode 且本次改删或清空了 `newCanonFacts`，先用 `removeChapterFacts` 清除旧事实与旧 episode（并撤销该章造成的过时 supersede 闭合），再按新事实集合重放；
 * - 若与该章既有事实与 episode 完全一致（含旧版 `(legacySubject, "状态", rawFact)` 兼容键）则零写盘幂等跳过，避免无谓消耗 `next_id`。
 */
export function reconcileChapterFactsOnRecommit(
  params: ReconcileChapterFactsOnRecommitParams,
): ReconcileChapterFactsOnRecommitResult {
  const {
    factsState,
    chapterNumber,
    chapterId,
    canonFacts,
    parseFact,
    parseLegacySubject,
    applyChapterFacts,
    removeChapterFacts,
    recordEpisode,
  } = params

  const desiredItems: Array<{
    subject: string
    predicate: string
    object: string
    legacySubject?: string
    rawFact: string
  }> = []
  for (const raw of canonFacts) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    const parsed = parseFact(raw, chapterId)
    if (!parsed.subject || !parsed.object) continue
    desiredItems.push({
      ...parsed,
      ...(parseLegacySubject ? { legacySubject: parseLegacySubject(raw) } : {}),
      rawFact: raw,
    })
  }

  const source = "chapter-ingest newCanonFacts"
  const existingChapterFacts = factsState.facts.filter(
    (f) => f.source === source && (f.valid_at === chapterNumber || f.reference_time === chapterNumber),
  )
  const existingEpisode = factsState.episodes.find((e) => e.chapter === chapterNumber)
  const hasExisting = existingChapterFacts.length > 0 || existingEpisode !== undefined

  if (desiredItems.length === 0) {
    if (!hasExisting) {
      return { next: factsState, changed: false, added: 0, superseded: 0 }
    }
    const cleaned = removeChapterFacts(factsState, chapterNumber)
    return { next: cleaned, changed: cleaned !== factsState, added: 0, superseded: 0 }
  }

  if (hasExisting) {
    const matchedIds = new Set<string>()
    const allDesiredMatched = desiredItems.every((desired) => {
      const hit = existingChapterFacts.find((f) => matchesDesiredRecommitFact(f, desired))
      if (!hit) return false
      matchedIds.add(hit.id)
      return true
    })
    const noExtraExisting = matchedIds.size === existingChapterFacts.length
    const episodeIds = new Set(existingEpisode?.fact_ids ?? [])
    const sameEpisode =
      episodeIds.size === matchedIds.size && [...matchedIds].every((id) => episodeIds.has(id))
    if (allDesiredMatched && noExtraExisting && sameEpisode) {
      return { next: factsState, changed: false, added: 0, superseded: 0 }
    }
    const baseState = removeChapterFacts(factsState, chapterNumber)
    const applied = applyChapterFacts(baseState, chapterNumber, chapterId, canonFacts)
    const finalState = recordEpisode(applied.next, chapterNumber, [...applied.factIds])
    return {
      next: finalState,
      changed: true,
      added: Math.max(0, applied.next.facts.length - baseState.facts.length),
      superseded: applied.superseded,
    }
  }

  const applied = applyChapterFacts(factsState, chapterNumber, chapterId, canonFacts)
  if (applied.next === factsState && applied.factIds.size === 0) {
    return { next: factsState, changed: false, added: 0, superseded: 0 }
  }
  const finalState = recordEpisode(applied.next, chapterNumber, [...applied.factIds])
  return {
    next: finalState,
    changed: true,
    added: Math.max(0, applied.next.facts.length - factsState.facts.length),
    superseded: applied.superseded,
  }
}
