// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * w4-exposure-handlers.ts — W4 阶段 B（Issue #213 + Batch D1/D2 高确定性引擎）MCP 桥接处理器。
 *
 * 架构边界：
 * - 严格经 `@/lib/novel/<domain>` 领域 barrel 导入（禁止深路径导入）；
 * - 100% 零 LLM 确定性引擎；严禁暴露任何正则玩具引擎；
 * - 零 silent catch；单文件 <= 900 行，单函数 <= 120 行。
 */

import { readFile } from "@/commands/fs"
import { loadProjectRefactorScanInput, planChapterRefactor } from "@/lib/novel/chapter"
import { loadCharacterStates } from "@/lib/novel/character"
import {
  REVIEW_LEDGER_FILE,
  buildReviewLedgerHeatmap,
  loadReviewLedger,
  reviewLedgerFilePath,
  type ReviewCaliber,
  type ReviewLedgerHeatmapOptions,
} from "@/lib/novel/control-plane"
import { loadForeshadowingTracker, loadResourceLedger } from "@/lib/novel/memory"
import {
  CANONICAL_TERM_CATEGORIES,
  buildVolumeBurndownSeries,
  computeProductionCockpitMetrics,
  loadCanonicalTerms,
  saveCanonicalTerms,
  type CanonicalTermCategory,
  type CanonicalTermEntry,
  type ProductionWindowDays,
} from "@/lib/novel/planning"
import {
  analyzeCastScreentimeBalance,
  detectColdBenchCharacters,
  evaluateSocialAddressGate,
  loadProjectCastChapters,
  loadSocialAddressRulesReadOnly,
  runOfflineZhProofread,
  type CastBalanceWindowSize,
  type EraPackId,
  type ProofreadRuleCategory,
  type SocialAddressRule,
} from "@/lib/novel/review"
import {
  buildWorldSnapshotAsOf,
  deriveWorldChapterRange,
  diffWorldSnapshots,
} from "@/lib/novel/world-replay"
import { isReviewCaliber } from "./draft-record-review-ledger"
import type { StateBridgeDeps } from "./state-bridge-types"
import {
  ERA_PACK_IDS,
  PROOFREAD_CATEGORIES,
  isCanonicalTermCategory,
  isEraPackId,
  isPlainObject,
  isProofreadRuleCategory,
  isSocialAddressRuleLike,
  loadCockpitProjectInputs,
  parseIncomingCanonicalTerm,
  parseRefactorOperation,
  readOptionalAliasMap,
  readOptionalFiniteNumber,
  readOptionalStringArray,
  resolveGateTargetText,
} from "./w4-exposure-helpers"
import {
  assertProjectPath,
  readOptionalBoolParam,
  readOptionalIntParam,
  readOptionalNonEmptyTextParam,
} from "./workflow-draft-shared"

const DEFAULT_CHAPTER_TARGET_WORDS = 3000

// ──────────────────────────────────────────────────────────────────
// 1. audit.review_ledger_heatmap
// ──────────────────────────────────────────────────────────────────

function parseCaliberFilterParam(
  raw: unknown,
  toolName: string,
): ReviewCaliber | ReviewCaliber[] | undefined {
  if (raw === undefined || raw === null) return undefined
  if (isReviewCaliber(raw)) return raw
  if (Array.isArray(raw)) {
    const list: ReviewCaliber[] = []
    for (let i = 0; i < raw.length; i += 1) {
      if (!isReviewCaliber(raw[i])) {
        throw new Error(`${toolName}: \`caliber[${i}]\` 非法`)
      }
      list.push(raw[i])
    }
    return list
  }
  throw new Error(`${toolName}: \`caliber\` 必须是合法口径字符串或数组`)
}

function parseOptionalBaselineCaliber(
  raw: unknown,
  toolName: string,
): ReviewCaliber | undefined {
  if (raw === undefined || raw === null) return undefined
  if (!isReviewCaliber(raw)) {
    throw new Error(`${toolName}: \`baselineCaliber\` 非法`)
  }
  return raw
}

function buildValidatedChapterRange(
  start: number | undefined,
  end: number | undefined,
  startLabel: string,
  endLabel: string,
  toolName: string,
): { start?: number; end?: number } | undefined {
  if (start !== undefined && end !== undefined && start > end) {
    throw new Error(`${toolName}: \`${startLabel}\` 不能大于 \`${endLabel}\``)
  }
  if (start === undefined && end === undefined) return undefined
  return {
    ...(start !== undefined ? { start } : {}),
    ...(end !== undefined ? { end } : {}),
  }
}

function parseHeatmapChapterRange(
  payload: Record<string, unknown>,
  toolName: string,
): { start?: number; end?: number } | undefined {
  if (payload.chapterRange !== undefined && payload.chapterRange !== null) {
    if (!isPlainObject(payload.chapterRange)) {
      throw new Error(`${toolName}: \`chapterRange\` 必须是对象`)
    }
    const rangeObj = payload.chapterRange
    const fromVal = readOptionalIntParam(rangeObj, "from", 1, 100_000, toolName)
    const toVal = readOptionalIntParam(rangeObj, "to", 1, 100_000, toolName)
    const startVal = readOptionalIntParam(rangeObj, "start", 1, 100_000, toolName)
    const endVal = readOptionalIntParam(rangeObj, "end", 1, 100_000, toolName)
    const fromChapter = readOptionalIntParam(rangeObj, "fromChapter", 1, 100_000, toolName)
    const toChapter = readOptionalIntParam(rangeObj, "toChapter", 1, 100_000, toolName)
    const start = fromVal ?? startVal ?? fromChapter
    const end = toVal ?? endVal ?? toChapter
    const startLabel = fromVal !== undefined ? "chapterRange.from" : startVal !== undefined ? "chapterRange.start" : "chapterRange.fromChapter"
    const endLabel = toVal !== undefined ? "chapterRange.to" : endVal !== undefined ? "chapterRange.end" : "chapterRange.toChapter"
    return buildValidatedChapterRange(start, end, startLabel, endLabel, toolName)
  }
  const start = readOptionalIntParam(payload, "startChapter", 1, 100_000, toolName)
  const end = readOptionalIntParam(payload, "endChapter", 1, 100_000, toolName)
  return buildValidatedChapterRange(start, end, "startChapter", "endChapter", toolName)
}

function parseHeatmapOptions(
  payload: Record<string, unknown>,
  toolName: string,
): ReviewLedgerHeatmapOptions {
  const reviewCaliber = parseCaliberFilterParam(payload.caliber, toolName)
  const campaignId = readOptionalNonEmptyTextParam(payload, "campaignId", 128, true, toolName)
  const topN = readOptionalIntParam(payload, "topLowCount", 1, 1000, toolName)
  const lowScoreThreshold = readOptionalFiniteNumber(payload, "lowScoreThreshold", 0, 10, toolName)
  const baselineCaliber = parseOptionalBaselineCaliber(payload.baselineCaliber, toolName)
  const chapterRange = parseHeatmapChapterRange(payload, toolName)
  return {
    ...(reviewCaliber !== undefined ? { reviewCaliber } : {}),
    ...(campaignId !== undefined ? { campaignId } : {}),
    ...(chapterRange !== undefined ? { chapterRange } : {}),
    ...(topN !== undefined ? { topN } : {}),
    ...(lowScoreThreshold !== undefined ? { lowScoreThreshold } : {}),
    ...(baselineCaliber !== undefined ? { baselineCaliber } : {}),
  }
}

export async function handleAuditReviewLedgerHeatmap(
  payload: Record<string, unknown>,
  projectPath: string,
): Promise<Record<string, unknown>> {
  const toolName = "audit.review_ledger_heatmap"
  const root = assertProjectPath(projectPath, toolName)
  const options = parseHeatmapOptions(payload, toolName)

  const store = await loadReviewLedger(root)
  const report = buildReviewLedgerHeatmap(store, options)
  return {
    ok: true,
    projectPath: root,
    ledgerFile: REVIEW_LEDGER_FILE,
    ledgerPath: reviewLedgerFilePath(root),
    totalLedgerEntries: store.entries.length,
    updatedAt: store.updatedAt,
    ...report,
    zeroLlm: true,
  }
}

// ──────────────────────────────────────────────────────────────────
// 2 & 3. rules.get_canonical_terms / rules.upsert_canonical_terms
// ──────────────────────────────────────────────────────────────────

export async function handleRulesGetCanonicalTerms(
  payload: Record<string, unknown>,
  projectPath: string,
): Promise<Record<string, unknown>> {
  const toolName = "rules.get_canonical_terms"
  const root = assertProjectPath(projectPath, toolName)

  let category: CanonicalTermCategory | undefined
  if (payload.category !== undefined && payload.category !== null) {
    if (!isCanonicalTermCategory(payload.category)) {
      throw new Error(
        `${toolName}: \`category\` 必须是 ${CANONICAL_TERM_CATEGORIES.join(" | ")}`,
      )
    }
    category = payload.category
  }
  const keyword = readOptionalNonEmptyTextParam(payload, "keyword", 128, true, toolName)

  const store = await loadCanonicalTerms(root)
  const lowerKeyword = keyword?.toLowerCase()
  const filtered = store.terms.filter((term) => {
    if (category !== undefined && term.category !== category) return false
    if (!lowerKeyword) return true
    return (
      term.id.toLowerCase().includes(lowerKeyword)
      || term.canonical.toLowerCase().includes(lowerKeyword)
      || term.forbiddenVariants.some((v) => v.toLowerCase().includes(lowerKeyword))
      || (term.verbatimPhrase?.toLowerCase().includes(lowerKeyword) ?? false)
      || (term.note?.toLowerCase().includes(lowerKeyword) ?? false)
    )
  })

  return {
    ok: true,
    projectPath: root,
    version: store.version,
    totalCount: store.terms.length,
    filteredCount: filtered.length,
    categories: [...CANONICAL_TERM_CATEGORIES],
    terms: filtered,
    zeroLlm: true,
  }
}

export async function handleRulesUpsertCanonicalTerms(
  payload: Record<string, unknown>,
  projectPath: string,
): Promise<Record<string, unknown>> {
  const toolName = "rules.upsert_canonical_terms"
  const root = assertProjectPath(projectPath, toolName)

  let mode: "merge" | "replace" = "merge"
  if (payload.mode !== undefined && payload.mode !== null) {
    if (payload.mode !== "merge" && payload.mode !== "replace") {
      throw new Error(`${toolName}: \`mode\` 必须是 "merge" 或 "replace"`)
    }
    mode = payload.mode
  }

  const hasTerms = payload.terms !== undefined && payload.terms !== null
  if (hasTerms && !Array.isArray(payload.terms)) {
    throw new Error(`${toolName}: \`terms\` 必须是词条数组`)
  }
  const deleteIds = readOptionalStringArray(payload, "deleteIds", toolName, 500) ?? []
  if (!hasTerms && deleteIds.length === 0 && mode !== "replace") {
    throw new Error(`${toolName}: 至少须提供 \`terms\`、\`deleteIds\` 或 \`mode: "replace"\``)
  }

  const rawTerms = Array.isArray(payload.terms) ? payload.terms : []
  const incomingTerms = rawTerms.map((item, idx) => parseIncomingCanonicalTerm(item, idx, toolName))
  const deleteIdSet = new Set(deleteIds)

  const existing = await loadCanonicalTerms(root)
  let nextTerms: CanonicalTermEntry[]
  let deletedCount = 0

  if (mode === "replace") {
    deletedCount = existing.terms.length
    nextTerms = incomingTerms.filter((t) => !deleteIdSet.has(t.id))
  } else {
    const kept: CanonicalTermEntry[] = []
    for (const item of existing.terms) {
      if (deleteIdSet.has(item.id)) {
        deletedCount += 1
      } else {
        kept.push(item)
      }
    }
    for (const incoming of incomingTerms) {
      const idx = kept.findIndex(
        (item) => item.id === incoming.id || item.canonical === incoming.canonical,
      )
      if (idx >= 0) {
        kept[idx] = incoming
      } else {
        kept.push(incoming)
      }
    }
    nextTerms = kept
  }

  await saveCanonicalTerms(root, { version: existing.version, terms: nextTerms })
  const saved = await loadCanonicalTerms(root)
  return {
    ok: true,
    projectPath: root,
    mode,
    version: saved.version,
    previousCount: existing.terms.length,
    currentCount: saved.terms.length,
    upsertedCount: incomingTerms.length,
    deletedCount,
    terms: saved.terms,
  }
}

// ──────────────────────────────────────────────────────────────────
// 4. gate.check_social_address
// ──────────────────────────────────────────────────────────────────

async function resolveSocialAddressRules(
  payload: Record<string, unknown>,
  root: string,
  toolName: string,
  readTextFn: (path: string) => Promise<string>,
): Promise<{
  rules: readonly SocialAddressRule[]
  defaultContext: "public" | "private" | undefined
  rulesLoaded: boolean
}> {
  if (payload.rules !== undefined && payload.rules !== null) {
    if (!Array.isArray(payload.rules)) {
      throw new Error(`${toolName}: \`rules\` 必须是规则数组`)
    }
    const validated: SocialAddressRule[] = []
    for (let i = 0; i < payload.rules.length; i += 1) {
      const item = payload.rules[i]
      if (!isSocialAddressRuleLike(item)) {
        throw new Error(`${toolName}: \`rules[${i}]\` 缺少必填字段 speaker / addressee / forbiddenTerms`)
      }
      validated.push(item)
    }
    return { rules: validated, defaultContext: undefined, rulesLoaded: true }
  }

  const loaded = await loadSocialAddressRulesReadOnly(root, readTextFn)
  if (loaded.loadError) {
    throw new Error(`SOCIAL_ADDRESS_RULES_LOAD_FAILED: ${loaded.loadError}`)
  }
  return {
    rules: loaded.store?.rules ?? [],
    defaultContext: loaded.store?.defaultContext,
    rulesLoaded: Boolean(loaded.store),
  }
}

function resolveSocialAddressContext(
  rawContext: unknown,
  defaultContext: "public" | "private" | undefined,
  toolName: string,
): "public" | "private" | undefined {
  if (rawContext === undefined || rawContext === null) {
    return defaultContext
  }
  if (rawContext === "any") {
    return undefined
  }
  if (rawContext === "public" || rawContext === "private") {
    return rawContext
  }
  throw new Error(`${toolName}: \`context\` 必须是 "public" | "private" | "any"`)
}

export async function handleGateCheckSocialAddress(
  payload: Record<string, unknown>,
  projectPath: string,
  deps?: Partial<StateBridgeDeps>,
): Promise<Record<string, unknown>> {
  const toolName = "gate.check_social_address"
  const root = assertProjectPath(projectPath, toolName)
  const target = await resolveGateTargetText(payload, root, toolName, deps)
  const readTextFn = deps?.readFileText ?? readFile

  const { rules, defaultContext, rulesLoaded } = await resolveSocialAddressRules(
    payload,
    root,
    toolName,
    readTextFn,
  )
  const sceneContext = resolveSocialAddressContext(payload.context, defaultContext, toolName)

  const knownCharacters = readOptionalStringArray(payload, "knownCharacters", toolName)
  const entityAliases = readOptionalAliasMap(payload, "entityAliases", toolName)
  const enabled = readOptionalBoolParam(payload, "enabled", toolName)

  const report = evaluateSocialAddressGate({
    text: target.text,
    rules,
    ...(target.chapterNumber !== undefined ? { chapterNumber: target.chapterNumber } : {}),
    ...(sceneContext !== undefined ? { sceneContext } : {}),
    ...(knownCharacters !== undefined ? { knownCharacters } : {}),
    ...(entityAliases !== undefined ? { entityAliases } : {}),
    ...(enabled !== undefined ? { enabled } : {}),
  })

  return {
    ok: true,
    projectPath: root,
    source: target.source,
    ...(target.draftId !== undefined ? { draftId: target.draftId } : {}),
    ...(target.chapterNumber !== undefined ? { chapterNumber: target.chapterNumber } : {}),
    rulesLoaded,
    ruleCount: rules.length,
    ...report,
    zeroLlm: true,
  }
}

// ──────────────────────────────────────────────────────────────────
// 5. gate.check_zh_proofread
// ──────────────────────────────────────────────────────────────────

function parseEraPackParam(raw: unknown, toolName: string): EraPackId | EraPackId[] | undefined {
  if (raw === undefined || raw === null) return undefined
  if (isEraPackId(raw)) return raw
  if (Array.isArray(raw)) {
    const out: EraPackId[] = []
    for (let i = 0; i < raw.length; i += 1) {
      if (!isEraPackId(raw[i])) {
        throw new Error(`${toolName}: \`eraPack[${i}]\` 必须是 ${ERA_PACK_IDS.join(" | ")}`)
      }
      out.push(raw[i])
    }
    return out
  }
  throw new Error(`${toolName}: \`eraPack\` 必须是 ${ERA_PACK_IDS.join(" | ")} 或其数组`)
}

function parseEnableRulesParam(
  raw: unknown,
  toolName: string,
): Partial<Record<ProofreadRuleCategory, boolean>> | undefined {
  if (raw === undefined || raw === null) return undefined
  if (!Array.isArray(raw)) {
    throw new Error(`${toolName}: \`enableRules\` 必须是规则名字符串数组`)
  }
  const out: Partial<Record<ProofreadRuleCategory, boolean>> = {}
  for (const cat of PROOFREAD_CATEGORIES) {
    out[cat] = false
  }
  for (let i = 0; i < raw.length; i += 1) {
    const key = raw[i]
    if (!isProofreadRuleCategory(key)) {
      throw new Error(
        `${toolName}: \`enableRules[${i}]\` 包含未知规则键 ${String(key)}（合法值：${PROOFREAD_CATEGORIES.join(", ")}）`,
      )
    }
    out[key] = true
  }
  return out
}

export async function handleGateCheckZhProofread(
  payload: Record<string, unknown>,
  projectPath: string,
  deps?: Partial<StateBridgeDeps>,
): Promise<Record<string, unknown>> {
  const toolName = "gate.check_zh_proofread"
  const root = assertProjectPath(projectPath, toolName)
  const target = await resolveGateTargetText(payload, root, toolName, deps)

  const eraPack = parseEraPackParam(payload.eraPack, toolName)
  const enableRules = parseEnableRulesParam(payload.enableRules, toolName)
  const customForbiddenWords = readOptionalStringArray(payload, "customForbiddenWords", toolName)
  const canonNames = readOptionalStringArray(payload, "canonNames", toolName)

  const report = runOfflineZhProofread(target.text, {
    ...(eraPack !== undefined ? { eraPack } : {}),
    ...(enableRules !== undefined ? { enableRules } : {}),
    ...(customForbiddenWords !== undefined ? { customForbiddenWords } : {}),
    ...(canonNames !== undefined ? { canonNames } : {}),
  })

  return {
    ok: true,
    projectPath: root,
    source: target.source,
    ...(target.draftId !== undefined ? { draftId: target.draftId } : {}),
    ...(target.chapterNumber !== undefined ? { chapterNumber: target.chapterNumber } : {}),
    ...report,
    zeroLlm: true,
  }
}

// ──────────────────────────────────────────────────────────────────
// 6. review.cast_balance
// ──────────────────────────────────────────────────────────────────

function parseCastBalanceWindowSize(
  raw: unknown,
  toolName: string,
): CastBalanceWindowSize | undefined {
  if (raw === undefined || raw === null) return undefined
  if (raw !== 5 && raw !== 10 && raw !== 20) {
    throw new Error(`${toolName}: \`windowSize\` 必须是 5 | 10 | 20`)
  }
  return raw
}

function buildCastScreentimeOptions(
  payload: Record<string, unknown>,
  protagonists: string[],
  windowChapters: CastBalanceWindowSize | undefined,
  supportingCast: string[] | undefined,
  entityAliases: Record<string, string[]> | undefined,
  toolName: string,
): Parameters<typeof analyzeCastScreentimeBalance>[1] {
  const minProtagonistAppearanceRate = readOptionalFiniteNumber(
    payload,
    "minProtagonistAppearanceRate",
    0,
    1,
    toolName,
  )
  const minProtagonistShare = readOptionalFiniteNumber(payload, "minProtagonistShare", 0, 1, toolName)
  const maxProtagonistShare = readOptionalFiniteNumber(payload, "maxProtagonistShare", 0, 1, toolName)
  const maxProtagonistGapStreak = readOptionalIntParam(payload, "maxProtagonistGapStreak", 1, 100, toolName)
  return {
    ...(windowChapters !== undefined ? { windowChapters } : {}),
    ...(protagonists.length > 0 ? { protagonists } : {}),
    ...(supportingCast !== undefined ? { supportingCast } : {}),
    ...(entityAliases !== undefined ? { entityAliases } : {}),
    ...(minProtagonistAppearanceRate !== undefined ? { minProtagonistAppearanceRate } : {}),
    ...(minProtagonistShare !== undefined ? { minProtagonistShare } : {}),
    ...(maxProtagonistShare !== undefined ? { maxProtagonistShare } : {}),
    ...(maxProtagonistGapStreak !== undefined ? { maxProtagonistGapStreak } : {}),
  }
}

function buildColdBenchOptions(
  payload: Record<string, unknown>,
  protagonists: string[],
  supportingCast: string[] | undefined,
  entityAliases: Record<string, string[]> | undefined,
  toolName: string,
): Parameters<typeof detectColdBenchCharacters>[1] {
  const thresholdChapters = readOptionalIntParam(payload, "coldBenchThreshold", 1, 500, toolName)
  const severeThresholdChapters = readOptionalIntParam(payload, "severeThresholdChapters", 1, 500, toolName)
  const includeProtagonists = readOptionalBoolParam(payload, "includeProtagonists", toolName)
  return {
    ...(protagonists.length > 0 ? { protagonists } : {}),
    ...(supportingCast !== undefined ? { supportingCast } : {}),
    ...(entityAliases !== undefined ? { entityAliases } : {}),
    ...(thresholdChapters !== undefined ? { thresholdChapters } : {}),
    ...(severeThresholdChapters !== undefined ? { severeThresholdChapters } : {}),
    ...(includeProtagonists !== undefined ? { includeProtagonists } : {}),
  }
}

export async function handleReviewCastBalance(
  payload: Record<string, unknown>,
  projectPath: string,
): Promise<Record<string, unknown>> {
  const toolName = "review.cast_balance"
  const root = assertProjectPath(projectPath, toolName)

  const maxChapters = readOptionalIntParam(payload, "maxChapters", 1, 10_000, toolName)
  const windowChapters = parseCastBalanceWindowSize(payload.windowSize, toolName)
  const currentChapter = readOptionalIntParam(payload, "currentChapter", 1, 100_000, toolName)
  const explicitProtagonists = readOptionalStringArray(payload, "protagonists", toolName)
  const supportingCast = readOptionalStringArray(payload, "supportingCast", toolName)
  const entityAliases = readOptionalAliasMap(payload, "entityAliases", toolName)

  const screentimeBase = buildCastScreentimeOptions(
    payload,
    explicitProtagonists ?? [],
    windowChapters,
    supportingCast,
    entityAliases,
    toolName,
  )
  const coldBenchBase = buildColdBenchOptions(
    payload,
    explicitProtagonists ?? [],
    supportingCast,
    entityAliases,
    toolName,
  )

  const loaded = await loadProjectCastChapters(root, maxChapters)
  const scopedChapters =
    currentChapter !== undefined
      ? loaded.chapters.filter((ch) => ch.chapterNumber <= currentChapter)
      : loaded.chapters
  const protagonists = explicitProtagonists ?? loaded.discoveredProtagonists
  const sharedProtagonists = protagonists.length > 0 ? { protagonists } : {}

  const screentimeBalance = analyzeCastScreentimeBalance(scopedChapters, {
    ...screentimeBase,
    ...sharedProtagonists,
  })
  const coldBench = detectColdBenchCharacters(scopedChapters, {
    ...coldBenchBase,
    ...sharedProtagonists,
  })

  return {
    ok: true,
    projectPath: root,
    loadedChapterCount: scopedChapters.length,
    ...(currentChapter !== undefined ? { currentChapter } : {}),
    discoveredProtagonists: loaded.discoveredProtagonists,
    screentimeBalance,
    coldBench,
    zeroLlm: true,
  }
}

// ──────────────────────────────────────────────────────────────────
// 7. canon.world_replay_diff
// ──────────────────────────────────────────────────────────────────

export async function handleCanonWorldReplayDiff(
  payload: Record<string, unknown>,
  projectPath: string,
): Promise<Record<string, unknown>> {
  const toolName = "canon.world_replay_diff"
  const root = assertProjectPath(projectPath, toolName)

  const asOfChapter = readOptionalIntParam(payload, "asOfChapter", 1, 100_000, toolName)
  const fromChapter = readOptionalIntParam(payload, "fromChapter", 1, 100_000, toolName)
  const toChapter = readOptionalIntParam(payload, "toChapter", 1, 100_000, toolName)
  const explicitHeadChapter = readOptionalIntParam(payload, "headChapter", 1, 100_000, toolName)
  const dedupeCanonicalResources = readOptionalBoolParam(payload, "dedupeCanonicalResources", toolName)
  const includeFullSnapshots = readOptionalBoolParam(payload, "includeFullSnapshots", toolName) === true

  const [characterStore, resourceStore, foreshadowingStore] = await Promise.all([
    loadCharacterStates(root),
    loadResourceLedger(root),
    loadForeshadowingTracker(root),
  ])

  const chapterRange = deriveWorldChapterRange({
    characterStore,
    resourceStore,
    foreshadowingStore,
    ...(explicitHeadChapter !== undefined ? { headChapter: explicitHeadChapter } : {}),
  })

  if (fromChapter !== undefined || toChapter !== undefined) {
    const resolvedFrom = fromChapter ?? chapterRange.minChapter
    const resolvedTo = toChapter ?? chapterRange.headChapter
    if (resolvedFrom > resolvedTo) {
      throw new Error(`${toolName}: \`fromChapter\` (${resolvedFrom}) 不能大于 \`toChapter\` (${resolvedTo})`)
    }
    const fromSnapshot = buildWorldSnapshotAsOf({
      characterStore,
      resourceStore,
      foreshadowingStore,
      asOfChapter: resolvedFrom,
      headChapter: chapterRange.headChapter,
      ...(dedupeCanonicalResources !== undefined ? { dedupeCanonicalResources } : {}),
    })
    const toSnapshot = buildWorldSnapshotAsOf({
      characterStore,
      resourceStore,
      foreshadowingStore,
      asOfChapter: resolvedTo,
      headChapter: chapterRange.headChapter,
      ...(dedupeCanonicalResources !== undefined ? { dedupeCanonicalResources } : {}),
    })
    const diff = diffWorldSnapshots(fromSnapshot, toSnapshot)
    return {
      ok: true,
      projectPath: root,
      mode: "diff",
      chapterRange,
      fromChapter: resolvedFrom,
      toChapter: resolvedTo,
      fromMetrics: fromSnapshot.metrics,
      toMetrics: toSnapshot.metrics,
      diff,
      ...(includeFullSnapshots ? { fromSnapshot, toSnapshot } : {}),
      zeroLlm: true,
    }
  }

  const targetChapter = asOfChapter ?? chapterRange.headChapter
  const snapshot = buildWorldSnapshotAsOf({
    characterStore,
    resourceStore,
    foreshadowingStore,
    asOfChapter: targetChapter,
    headChapter: chapterRange.headChapter,
    ...(dedupeCanonicalResources !== undefined ? { dedupeCanonicalResources } : {}),
  })

  return {
    ok: true,
    projectPath: root,
    mode: "snapshot",
    chapterRange,
    asOfChapter: snapshot.asOfChapter,
    snapshot,
    zeroLlm: true,
  }
}

// ──────────────────────────────────────────────────────────────────
// 8. ops.production_cockpit
// ──────────────────────────────────────────────────────────────────

export async function handleOpsProductionCockpit(
  payload: Record<string, unknown>,
  projectPath: string,
): Promise<Record<string, unknown>> {
  const toolName = "ops.production_cockpit"
  const root = assertProjectPath(projectPath, toolName)

  const dailyTargetWords = readOptionalFiniteNumber(payload, "dailyTargetWords", 100, 100_000, toolName)
  const chapterTargetWords =
    readOptionalFiniteNumber(payload, "chapterTargetWords", 500, 50_000, toolName)
    ?? DEFAULT_CHAPTER_TARGET_WORDS
  let windowDays: ProductionWindowDays | undefined
  if (payload.windowDays !== undefined && payload.windowDays !== null) {
    if (payload.windowDays !== 7 && payload.windowDays !== 14 && payload.windowDays !== 30) {
      throw new Error(`${toolName}: \`windowDays\` 必须是 7 | 14 | 30`)
    }
    windowDays = payload.windowDays
  }
  const warningThresholdDays = readOptionalFiniteNumber(payload, "warningThresholdDays", 1, 365, toolName)
  const criticalThresholdDays = readOptionalFiniteNumber(payload, "criticalThresholdDays", 0, 365, toolName)
  const staleDraftDays = readOptionalIntParam(payload, "staleDraftDays", 1, 3650, toolName)
  const nowMs = readOptionalFiniteNumber(payload, "nowMs", 0, Number.MAX_SAFE_INTEGER, toolName)
  const timeZoneOffsetMinutes = readOptionalIntParam(payload, "timeZoneOffsetMinutes", -720, 840, toolName)

  const loaded = await loadCockpitProjectInputs(root, Math.round(chapterTargetWords))
  const volumesInput = loaded.volumes.length > 0 ? loaded.volumes : undefined

  const metrics = computeProductionCockpitMetrics({
    chapters: loaded.chapters,
    ...(volumesInput ? { volumes: volumesInput } : {}),
    drafts: loaded.drafts,
    ...(dailyTargetWords !== undefined ? { dailyTargetWords } : {}),
    ...(windowDays !== undefined ? { windowDays } : {}),
    ...(warningThresholdDays !== undefined ? { warningThresholdDays } : {}),
    ...(criticalThresholdDays !== undefined ? { criticalThresholdDays } : {}),
    ...(staleDraftDays !== undefined ? { staleDraftDays } : {}),
    ...(nowMs !== undefined ? { nowMs } : {}),
    ...(timeZoneOffsetMinutes !== undefined ? { timeZoneOffsetMinutes } : {}),
  })
  const volumeBurndown = buildVolumeBurndownSeries({
    chapters: loaded.chapters,
    ...(volumesInput ? { volumes: volumesInput } : {}),
    ...(dailyTargetWords !== undefined ? { dailyTargetWords } : {}),
  })

  return {
    ok: true,
    projectPath: root,
    chapterCount: loaded.chapters.length,
    volumeCount: volumeBurndown.length,
    draftCount: loaded.drafts.length,
    metrics,
    volumeBurndown,
    zeroLlm: true,
  }
}

// ──────────────────────────────────────────────────────────────────
// 9. ops.refactor_plan
// ──────────────────────────────────────────────────────────────────

export async function handleOpsRefactorPlan(
  payload: Record<string, unknown>,
  projectPath: string,
): Promise<Record<string, unknown>> {
  const toolName = "ops.refactor_plan"
  const root = assertProjectPath(projectPath, toolName)
  const operation = parseRefactorOperation(payload, toolName)
  const loaded = await loadProjectRefactorScanInput(root)
  const plan = planChapterRefactor(loaded.input, operation)
  return {
    ok: true,
    projectPath: root,
    skippedFiles: loaded.skippedFiles,
    truncated: loaded.truncated,
    plan,
    zeroLlm: true,
  }
}
