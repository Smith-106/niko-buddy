// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

/**
 * macro-scale-inflation-audit.ts — 跨百章宏观战力 / 经济 / 沉睡道具通胀曲线审计器（Issue #214.2，零 LLM 确定性引擎）。
 *
 * 聚合 `resource-ledger`、`character-states`、`book-rules`（境界阶梯）与 `outline-model`（分卷），
 * 输出三项确定性曲线与清单：
 *   1. 30 章滑窗货币中位数通胀倍率曲线（相对基线窗 > 5× 触发告警）；
 *   2. 高频无代价越级/跳阶审计（角色跨阶跳升未伴随代价/过渡章计数与告警）；
 *   3. 沉睡资产清单（核心装备/道具/能力超过 25 章未再出场）。
 */

import type { ResourceEntry, ResourceLedgerStore } from "../memory/resource-ledger"
import type { CharacterState, CharacterStateStore } from "../character/character-state"
import type { CharacterStateChapterSnapshot } from "../character/character-state-slice"
import type { BookRules } from "../planning/book-rules"
import type { ChapterDeterministicLedger, OutlineModel } from "../planning/outline-model"

const DEFAULT_INFLATION_WINDOW_CHAPTERS = 30
const DEFAULT_INFLATION_ALERT_MULTIPLIER = 5
const DEFAULT_DORMANT_ASSET_CHAPTERS = 25
const DEFAULT_MIN_REALM_TRANSITION_CHAPTERS = 3

export type InflationAlertSeverity = "normal" | "warning" | "critical"
export type ZeroCostRealmLeapReason = "tier_skip_no_cost" | "rapid_breakthrough_no_cost"
export type DormantAssetType = "item" | "equipment" | "ability"

export interface CurrencyInflationWindow {
  windowStart: number
  windowEnd: number
  volumeNumbers: number[]
  sampleCount: number
  medianAmount: number
  inflationMultiplier: number
  alert: boolean
  severity: InflationAlertSeverity
}

export interface CurrencyInflationSummary {
  windowSize: number
  alertMultiplierThreshold: number
  baselineWindow: [number, number] | null
  baselineMedian: number | null
  peakMultiplier: number
  alertWindowCount: number
  windows: CurrencyInflationWindow[]
}

export interface ZeroCostRealmLeapEvent {
  characterName: string
  fromChapter: number
  toChapter: number
  chapterGap: number
  fromRealm: string
  toRealm: string
  rankJump: number
  reason: ZeroCostRealmLeapReason
  severity: "warning" | "critical"
  volumeNumber?: number
  note?: string
}

export interface RealmLeapAuditSummary {
  analyzedCharacters: number
  totalMilestones: number
  zeroCostLeapCount: number
  tierSkipCount: number
  rapidBreakthroughCount: number
  alert: boolean
  events: ZeroCostRealmLeapEvent[]
}

export interface DormantAssetEntry {
  assetName: string
  assetType: DormantAssetType
  owner: string
  acquiredOrFirstChapter: number
  lastActiveChapter: number
  dormantChapters: number
  severity: "medium" | "high"
  volumeAtLastSeen?: number
}

export interface MacroScaleInflationInput {
  resourceLedger?: ResourceLedgerStore | null
  characterStates?: CharacterStateStore | null
  bookRules?: BookRules | null
  outlineModel?: OutlineModel | null
  /** 可选显式境界阶梯（从低到高排序），优先于内置默认阶梯与自动提取。 */
  realmLadder?: readonly string[]
  /** 当前最新章节号；省略时从三库/大纲自动推导最大章号。 */
  currentChapter?: number
}

export interface MacroScaleInflationOptions {
  /** 货币滑窗宽度（章），默认 30。 */
  windowSize?: number
  /** 货币滑窗步长（章），默认等于 windowSize（亦支持重叠滑窗如 10/15）。 */
  windowStep?: number
  /** 货币中位数通胀告警倍率阈值，默认 5。 */
  inflationAlertMultiplier?: number
  /** 沉睡资产未出场章数阈值，默认 25。 */
  dormantThresholdChapters?: number
  /** 合法突破所需最小过渡章数，默认 3。 */
  minTransitionChapters?: number
  /** 额外指定视为货币的资源名/单位关键词。 */
  currencyKeywords?: readonly string[]
}

export interface MacroScaleInflationReport {
  currentChapter: number
  currencyInflation: CurrencyInflationSummary
  realmLeapAudit: RealmLeapAuditSummary
  dormantAssets: DormantAssetEntry[]
  dormantAssetCount: number
  overallRiskLevel: "low" | "medium" | "high" | "critical"
  alerts: string[]
}

interface CurrencySample {
  chapterNumber: number
  amount: number
}

interface NormalizedMilestone {
  chapter: number
  realm: string
  note: string
}

const DEFAULT_CURRENCY_PATTERN =
  /灵石|元晶|银两|白银|黄金|金票|银票|金币|银币|铜钱|铜板|信用点|联邦币|星币|元宝|仙玉|灵晶|积分|钱|币|两|贯|文|gold|silver|coin|credit|currency/i

const COST_OR_TRIBULATION_PATTERN =
  /代价|重伤|损寿|燃血|反噬|耗尽|透支|散功|天劫|渡劫|雷劫|闭关|苦修|顿悟|破境丹|献祭|牺牲|濒死|险死|代价惨重|折损|虚弱|沉睡|cost|injury|tribulation|sacrifice|backlash/i

const BUILTIN_REALM_LADDERS: readonly (readonly string[])[] = [
  ["凡人", "炼气", "筑基", "金丹", "元婴", "化神", "炼虚", "合体", "大乘", "渡劫", "真仙", "金仙", "大罗"],
  ["炼体", "后天", "先天", "宗师", "大宗师", "武圣", "陆地神仙"],
  ["黑铁", "青铜", "白银", "黄金", "铂金", "钻石", "史诗", "传说", "神话"],
  ["序列9", "序列8", "序列7", "序列6", "序列5", "序列4", "序列3", "序列2", "序列1", "序列0"],
  ["序列九", "序列八", "序列七", "序列六", "序列五", "序列四", "序列三", "序列二", "序列一", "序列零"],
]

const CN_DIGIT_MAP: Readonly<Record<string, number>> = {
  零: 0,
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
  十: 10,
}

function round2(value: number): number {
  return Math.round(value * 100) / 100
}

function computeMedian(values: readonly number[]): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  if (sorted.length % 2 === 1) {
    return round2(sorted[mid]!)
  }
  return round2((sorted[mid - 1]! + sorted[mid]!) / 2)
}

function buildChapterVolumeMap(outlineModel?: OutlineModel | null): Map<number, number> {
  const map = new Map<number, number>()
  if (!outlineModel || !Array.isArray(outlineModel.volumes)) return map
  for (const volume of outlineModel.volumes) {
    for (const ch of volume.chapters) {
      if (Number.isFinite(ch.chapter) && ch.chapter >= 1) {
        map.set(Math.floor(ch.chapter), volume.number)
      }
    }
    const ledgers = volume.productionKit?.continuityLedger
    if (Array.isArray(ledgers)) {
      for (const ledger of ledgers) {
        if (Number.isFinite(ledger.chapter) && ledger.chapter >= 1 && !map.has(ledger.chapter)) {
          map.set(Math.floor(ledger.chapter), volume.number)
        }
      }
    }
  }
  return map
}

function maxChapterFromResourceEntry(entry: ResourceEntry): number {
  let maxCh = Math.max(1, entry.acquiredChapter || 1, entry.lastAuditedChapter || 1)
  for (const tr of entry.transferHistory) {
    maxCh = Math.max(maxCh, tr.fromChapter || 1)
  }
  if (entry.chapterBalances) {
    for (const snap of Object.values(entry.chapterBalances)) {
      maxCh = Math.max(maxCh, snap.chapterNumber || 1)
    }
  }
  return maxCh
}

function maxChapterFromResourceLedger(ledger?: ResourceLedgerStore | null): number {
  if (!ledger?.entries) return 1
  let maxCh = 1
  for (const entry of ledger.entries) {
    maxCh = Math.max(maxCh, maxChapterFromResourceEntry(entry))
  }
  return maxCh
}

function maxChapterFromCharacterStates(states?: CharacterStateStore | null): number {
  if (!states?.characters) return 1
  let maxCh = 1
  for (const ch of states.characters) {
    maxCh = Math.max(maxCh, ch.lastUpdatedChapter || 1, ch.lastSeenChapter || 1)
    if (!ch.cultivation?.milestones) continue
    for (const m of ch.cultivation.milestones) {
      maxCh = Math.max(maxCh, m.chapter || 1)
    }
  }
  return maxCh
}

function maxChapterFromOutlineModel(outline?: OutlineModel | null): number {
  if (!outline?.volumes) return 1
  let maxCh = 1
  for (const vol of outline.volumes) {
    for (const ch of vol.chapters) {
      maxCh = Math.max(maxCh, ch.chapter || 1)
    }
  }
  return maxCh
}

function inferCurrentChapter(input: MacroScaleInflationInput): number {
  if (
    typeof input.currentChapter === "number"
    && Number.isFinite(input.currentChapter)
    && input.currentChapter >= 1
  ) {
    return Math.floor(input.currentChapter)
  }
  const maxCh = Math.max(
    1,
    maxChapterFromResourceLedger(input.resourceLedger),
    maxChapterFromCharacterStates(input.characterStates),
    maxChapterFromOutlineModel(input.outlineModel),
  )
  return Math.floor(maxCh)
}

function isCurrencyResource(entry: ResourceEntry, extraKeywords: readonly string[]): boolean {
  const haystack = `${entry.item} ${entry.unit ?? ""} ${entry.canonicalKey ?? ""}`
  if (DEFAULT_CURRENCY_PATTERN.test(haystack)) return true
  for (const kw of extraKeywords) {
    const trimmed = kw.trim()
    if (trimmed && haystack.toLowerCase().includes(trimmed.toLowerCase())) {
      return true
    }
  }
  return false
}

function collectEntryChapterBalanceSamples(
  entry: ResourceEntry,
  coveredChapters: Set<number>,
  samples: CurrencySample[],
): void {
  if (!entry.chapterBalances) return
  for (const snap of Object.values(entry.chapterBalances)) {
    const valid =
      Number.isFinite(snap.chapterNumber)
      && snap.chapterNumber >= 1
      && Number.isFinite(snap.balance)
      && snap.balance > 0
    if (!valid) continue
    const chNum = Math.floor(snap.chapterNumber)
    samples.push({ chapterNumber: chNum, amount: snap.balance })
    coveredChapters.add(chNum)
  }
}

function collectEntryTransferSamples(
  entry: ResourceEntry,
  coveredChapters: Set<number>,
  samples: CurrencySample[],
): void {
  let runningBalance = 0
  const sortedTransfers = [...entry.transferHistory].sort((a, b) => a.fromChapter - b.fromChapter)
  for (const tr of sortedTransfers) {
    if (!Number.isFinite(tr.fromChapter) || tr.fromChapter < 1) continue
    const chNum = Math.floor(tr.fromChapter)
    if (typeof tr.stockBalance === "number" && Number.isFinite(tr.stockBalance) && tr.stockBalance > 0) {
      runningBalance = tr.stockBalance
      samples.push({ chapterNumber: chNum, amount: tr.stockBalance })
      coveredChapters.add(chNum)
      continue
    }
    if (typeof tr.delta === "number" && Number.isFinite(tr.delta) && tr.delta !== 0) {
      runningBalance = Math.max(0, runningBalance + tr.delta)
      samples.push({ chapterNumber: chNum, amount: Math.max(runningBalance, Math.abs(tr.delta)) })
      coveredChapters.add(chNum)
    }
  }
}

function collectResourceEntryCurrencySamples(
  entry: ResourceEntry,
  samples: CurrencySample[],
): void {
  const coveredChapters = new Set<number>()
  collectEntryChapterBalanceSamples(entry, coveredChapters, samples)
  collectEntryTransferSamples(entry, coveredChapters, samples)
  if (
    typeof entry.currentBalance !== "number"
    || !Number.isFinite(entry.currentBalance)
    || entry.currentBalance <= 0
  ) {
    return
  }
  const ch = entry.lastAuditedChapter ?? entry.acquiredChapter
  if (!Number.isFinite(ch) || ch < 1) return
  const chNum = Math.floor(ch)
  if (!coveredChapters.has(chNum)) {
    samples.push({ chapterNumber: chNum, amount: entry.currentBalance })
  }
}

function collectLedgerBalanceCurrencySamples(
  ledger: ChapterDeterministicLedger,
  samples: CurrencySample[],
): void {
  if (!Number.isFinite(ledger.chapter) || ledger.chapter < 1) return
  const chapterNumber = Math.floor(ledger.chapter)
  for (const track of ledger.balances) {
    if (track.kind !== "currency") continue
    const value = Number.isFinite(track.closing) && track.closing > 0 ? track.closing : track.opening
    if (Number.isFinite(value) && value > 0) {
      samples.push({ chapterNumber, amount: value })
    }
  }
}

function collectOutlineLedgerCurrencySamples(
  outlineModel: OutlineModel | null | undefined,
  samples: CurrencySample[],
): void {
  if (!outlineModel?.volumes) return
  for (const volume of outlineModel.volumes) {
    const ledgers = volume.productionKit?.continuityLedger
    if (!Array.isArray(ledgers)) continue
    for (const ledger of ledgers) {
      collectLedgerBalanceCurrencySamples(ledger, samples)
    }
  }
}

function collectCurrencySamples(
  resourceLedger: ResourceLedgerStore | null | undefined,
  outlineModel: OutlineModel | null | undefined,
  extraKeywords: readonly string[],
): CurrencySample[] {
  const samples: CurrencySample[] = []
  if (resourceLedger?.entries) {
    for (const entry of resourceLedger.entries) {
      if (!isCurrencyResource(entry, extraKeywords)) continue
      collectResourceEntryCurrencySamples(entry, samples)
    }
  }
  collectOutlineLedgerCurrencySamples(outlineModel, samples)
  return samples.sort((a, b) => a.chapterNumber - b.chapterNumber)
}

function buildCurrencyInflationSummary(
  samples: readonly CurrencySample[],
  currentChapter: number,
  chapterVolumeMap: ReadonlyMap<number, number>,
  windowSize: number,
  windowStep: number,
  alertMultiplierThreshold: number,
): CurrencyInflationSummary {
  if (samples.length === 0) {
    return {
      windowSize,
      alertMultiplierThreshold,
      baselineWindow: null,
      baselineMedian: null,
      peakMultiplier: 1,
      alertWindowCount: 0,
      windows: [],
    }
  }

  const maxChapter = Math.max(currentChapter, samples[samples.length - 1]!.chapterNumber)
  const rawWindows: Array<{ start: number; end: number; amounts: number[] }> = []

  for (let start = 1; start <= maxChapter; start += windowStep) {
    const end = Math.min(maxChapter, start + windowSize - 1)
    const amounts = samples
      .filter((s) => s.chapterNumber >= start && s.chapterNumber <= end)
      .map((s) => s.amount)
    if (amounts.length > 0) {
      rawWindows.push({ start, end, amounts })
    }
    if (end >= maxChapter) break
  }

  if (rawWindows.length === 0) {
    return {
      windowSize,
      alertMultiplierThreshold,
      baselineWindow: null,
      baselineMedian: null,
      peakMultiplier: 1,
      alertWindowCount: 0,
      windows: [],
    }
  }

  const firstWin = rawWindows[0]!
  const baselineMedian = computeMedian(firstWin.amounts)
  const baselineWindow: [number, number] = [firstWin.start, firstWin.end]
  let peakMultiplier = 1
  let alertWindowCount = 0

  const windows: CurrencyInflationWindow[] = rawWindows.map((win) => {
    const medianAmount = computeMedian(win.amounts)
    const inflationMultiplier =
      baselineMedian > 0 ? round2(medianAmount / baselineMedian) : 1
    if (inflationMultiplier > peakMultiplier) {
      peakMultiplier = inflationMultiplier
    }
    const alert = inflationMultiplier > alertMultiplierThreshold
    if (alert) alertWindowCount += 1
    const severity: InflationAlertSeverity =
      inflationMultiplier > alertMultiplierThreshold * 2
        ? "critical"
        : alert
          ? "warning"
          : "normal"
    const volumeSet = new Set<number>()
    for (let ch = win.start; ch <= win.end; ch += 1) {
      const vol = chapterVolumeMap.get(ch)
      if (vol !== undefined) volumeSet.add(vol)
    }
    return {
      windowStart: win.start,
      windowEnd: win.end,
      volumeNumbers: Array.from(volumeSet).sort((a, b) => a - b),
      sampleCount: win.amounts.length,
      medianAmount,
      inflationMultiplier,
      alert,
      severity,
    }
  })

  return {
    windowSize,
    alertMultiplierThreshold,
    baselineWindow,
    baselineMedian,
    peakMultiplier,
    alertWindowCount,
    windows,
  }
}

function extractBookRulesLadder(bookRules?: BookRules | null): string[] {
  if (!bookRules) return []
  const candidates: string[] = []
  const textPool = [
    ...(bookRules.prohibitions ?? []),
    ...(bookRules.allowedDeviations ?? []),
    ...(bookRules.protagonist?.behavioralConstraints ?? []),
  ]
  for (const line of textPool) {
    if (!/(?:境界|阶梯|等级|体系)/.test(line)) continue
    const sepMatch = line.split(/[：:]/)[1] ?? line
    const parts = sepMatch
      .split(/[→>＞\-\/、,，]+/)
      .map((s) => s.trim())
      .filter((s) => s.length >= 2 && s.length <= 12)
    if (parts.length >= 3) {
      candidates.push(...parts)
      break
    }
  }
  return candidates
}

function parseNumericRank(realm: string): number | null {
  const trimmed = realm.trim()
  const seqMatch = /序列\s*([0-9一二三四五六七八九零])/.exec(trimmed)
  if (seqMatch) {
    const token = seqMatch[1]!
    const num = token in CN_DIGIT_MAP ? CN_DIGIT_MAP[token]! : Number(token)
    if (Number.isFinite(num)) return 10 - num
  }
  const tierMatch = /([0-9]+|[一二三四五六七八九十]+)\s*(?:阶|级|重|品|星|层|境)/.exec(trimmed)
  if (tierMatch) {
    const token = tierMatch[1]!
    if (/^\d+$/.test(token)) return Number(token)
    if (token in CN_DIGIT_MAP) return CN_DIGIT_MAP[token]!
  }
  return null
}

function resolveRealmRank(
  realm: string,
  customLadder: readonly string[],
): number | null {
  const normalized = realm.trim()
  if (!normalized) return null

  const matchInLadder = (ladder: readonly string[]): number | null => {
    for (let i = 0; i < ladder.length; i += 1) {
      const step = ladder[i]!.trim()
      if (!step) continue
      if (normalized === step || normalized.includes(step)) {
        return i
      }
    }
    return null
  }

  if (customLadder.length > 0) {
    const idx = matchInLadder(customLadder)
    if (idx !== null) return idx
  }
  for (const ladder of BUILTIN_REALM_LADDERS) {
    const idx = matchInLadder(ladder)
    if (idx !== null) return idx
  }
  return parseNumericRank(normalized)
}

function collectCharacterMilestones(character: CharacterState): NormalizedMilestone[] {
  const byChapter = new Map<number, NormalizedMilestone>()

  if (Array.isArray(character.cultivation?.milestones)) {
    for (const m of character.cultivation.milestones) {
      if (Number.isFinite(m.chapter) && m.chapter >= 1 && m.realm.trim()) {
        byChapter.set(Math.floor(m.chapter), {
          chapter: Math.floor(m.chapter),
          realm: m.realm.trim(),
          note: (m.note ?? "").trim(),
        })
      }
    }
  }

  if (byChapter.size === 0 && character.chapterSnapshots) {
    const snaps = Object.values(character.chapterSnapshots).sort(
      (a, b) => a.chapterNumber - b.chapterNumber,
    )
    let lastRealm = ""
    for (const snap of snaps) {
      const realm = snap.cultivation?.realm?.trim() ?? ""
      if (!realm || realm === lastRealm) continue
      lastRealm = realm
      byChapter.set(Math.floor(snap.chapterNumber), {
        chapter: Math.floor(snap.chapterNumber),
        realm,
        note: snap.cultivation?.powerNote?.trim() ?? "",
      })
    }
  }

  return Array.from(byChapter.values()).sort((a, b) => a.chapter - b.chapter)
}

function hasChapterResourceCost(
  resourceLedger: ResourceLedgerStore | null | undefined,
  characterName: string,
  fromChapter: number,
  toChapter: number,
): boolean {
  if (!resourceLedger?.entries) return false
  for (const entry of resourceLedger.entries) {
    for (const tr of entry.transferHistory) {
      if (tr.fromChapter < fromChapter || tr.fromChapter > toChapter) continue
      const isOwner = tr.fromHolder === characterName || tr.toHolder === characterName
      if (!isOwner) continue
      if (tr.kind === "loss" || (typeof tr.delta === "number" && tr.delta < 0)) {
        return true
      }
    }
  }
  return false
}

function evaluateRealmTransition(
  characterName: string,
  prev: NormalizedMilestone,
  curr: NormalizedMilestone,
  rankJump: number,
  resourceLedger: ResourceLedgerStore | null | undefined,
  chapterVolumeMap: ReadonlyMap<number, number>,
  minTransitionChapters: number,
): ZeroCostRealmLeapEvent | null {
  const chapterGap = Math.max(0, curr.chapter - prev.chapter)
  const hasNoteCost = COST_OR_TRIBULATION_PATTERN.test(curr.note)
  const hasLedgerCost = hasChapterResourceCost(
    resourceLedger,
    characterName,
    prev.chapter,
    curr.chapter,
  )
  if (hasNoteCost || hasLedgerCost) return null

  const volumeNumber = chapterVolumeMap.get(curr.chapter)
  const extraFields = {
    ...(volumeNumber !== undefined ? { volumeNumber } : {}),
    ...(curr.note ? { note: curr.note } : {}),
  }

  if (rankJump >= 2) {
    return {
      characterName,
      fromChapter: prev.chapter,
      toChapter: curr.chapter,
      chapterGap,
      fromRealm: prev.realm,
      toRealm: curr.realm,
      rankJump,
      reason: "tier_skip_no_cost",
      severity: rankJump >= 3 || chapterGap <= minTransitionChapters ? "critical" : "warning",
      ...extraFields,
    }
  }
  if (chapterGap <= minTransitionChapters) {
    return {
      characterName,
      fromChapter: prev.chapter,
      toChapter: curr.chapter,
      chapterGap,
      fromRealm: prev.realm,
      toRealm: curr.realm,
      rankJump,
      reason: "rapid_breakthrough_no_cost",
      severity: chapterGap <= 1 ? "critical" : "warning",
      ...extraFields,
    }
  }
  return null
}

function collectCharacterRealmLeaps(
  character: CharacterState,
  milestones: readonly NormalizedMilestone[],
  resourceLedger: ResourceLedgerStore | null | undefined,
  customLadder: readonly string[],
  chapterVolumeMap: ReadonlyMap<number, number>,
  minTransitionChapters: number,
): ZeroCostRealmLeapEvent[] {
  const events: ZeroCostRealmLeapEvent[] = []
  let lastResolved: { milestone: NormalizedMilestone; rank: number } | null = null

  for (const curr of milestones) {
    const currRank = resolveRealmRank(curr.realm, customLadder)
    if (currRank === null) continue
    if (lastResolved === null) {
      lastResolved = { milestone: curr, rank: currRank }
      continue
    }
    const prev = lastResolved.milestone
    const prevRank = lastResolved.rank
    lastResolved = { milestone: curr, rank: currRank }
    if (currRank <= prevRank) continue

    const event = evaluateRealmTransition(
      character.characterName,
      prev,
      curr,
      currRank - prevRank,
      resourceLedger,
      chapterVolumeMap,
      minTransitionChapters,
    )
    if (event) events.push(event)
  }

  return events
}

function buildRealmLeapAudit(
  characterStates: CharacterStateStore | null | undefined,
  resourceLedger: ResourceLedgerStore | null | undefined,
  customLadder: readonly string[],
  chapterVolumeMap: ReadonlyMap<number, number>,
  minTransitionChapters: number,
): RealmLeapAuditSummary {
  const characters = characterStates?.characters ?? []
  let analyzedCharacters = 0
  let totalMilestones = 0
  let tierSkipCount = 0
  let rapidBreakthroughCount = 0
  const events: ZeroCostRealmLeapEvent[] = []

  for (const character of characters) {
    const milestones = collectCharacterMilestones(character)
    if (milestones.length === 0) continue
    analyzedCharacters += 1
    totalMilestones += milestones.length

    const charEvents = collectCharacterRealmLeaps(
      character,
      milestones,
      resourceLedger,
      customLadder,
      chapterVolumeMap,
      minTransitionChapters,
    )
    for (const ev of charEvents) {
      if (ev.reason === "tier_skip_no_cost") tierSkipCount += 1
      else rapidBreakthroughCount += 1
      events.push(ev)
    }
  }

  events.sort((a, b) => {
    if (a.severity !== b.severity) return a.severity === "critical" ? -1 : 1
    if (b.rankJump !== a.rankJump) return b.rankJump - a.rankJump
    return a.toChapter - b.toChapter
  })

  return {
    analyzedCharacters,
    totalMilestones,
    zeroCostLeapCount: events.length,
    tierSkipCount,
    rapidBreakthroughCount,
    alert: events.length > 0,
    events,
  }
}

function buildOutlineMentionChapterMap(outlineModel?: OutlineModel | null): Map<string, number> {
  const latestByName = new Map<string, number>()
  if (!outlineModel?.volumes) return latestByName
  for (const volume of outlineModel.volumes) {
    for (const ch of volume.chapters) {
      if (!Number.isFinite(ch.chapter) || ch.chapter < 1) continue
      const chNum = Math.floor(ch.chapter)
      for (const entity of ch.entities) {
        const key = entity.trim().toLowerCase()
        if (!key) continue
        const prev = latestByName.get(key) ?? 0
        if (chNum > prev) latestByName.set(key, chNum)
      }
    }
  }
  return latestByName
}

type DormantAssetRecorder = (
  assetName: string,
  assetType: DormantAssetType,
  owner: string,
  firstChapter: number,
  lastActiveChapter: number,
) => void

function resolveResourceEntryLastActiveChapter(entry: ResourceEntry): number {
  let lastActive = entry.acquiredChapter || 1
  if (entry.lastAuditedChapter && entry.lastAuditedChapter > lastActive) {
    lastActive = entry.lastAuditedChapter
  }
  for (const tr of entry.transferHistory) {
    if (tr.fromChapter > lastActive) lastActive = tr.fromChapter
  }
  if (entry.chapterBalances) {
    for (const snap of Object.values(entry.chapterBalances)) {
      if (snap.chapterNumber > lastActive) lastActive = snap.chapterNumber
    }
  }
  return lastActive
}

function collectDormantResourceItems(
  resourceLedger: ResourceLedgerStore | null | undefined,
  extraCurrencyKeywords: readonly string[],
  pushIfDormant: DormantAssetRecorder,
): void {
  if (!resourceLedger?.entries) return
  for (const entry of resourceLedger.entries) {
    if (entry.itemState === "consumed" || entry.itemState === "destroyed") continue
    if (isCurrencyResource(entry, extraCurrencyKeywords)) continue
    const lastActive = resolveResourceEntryLastActiveChapter(entry)
    pushIfDormant(entry.item, "item", entry.currentHolder, entry.acquiredChapter || 1, lastActive)
  }
}

function resolveSnapshotAssetChapterSpan(
  snapshots: readonly CharacterStateChapterSnapshot[],
  assetName: string,
  assetType: "equipment" | "ability",
  fallbackLast: number,
): { firstCh: number; lastCh: number } {
  let firstCh = fallbackLast
  let lastCh = fallbackLast
  let foundAny = false
  for (const snap of snapshots) {
    const list = assetType === "equipment" ? snap.equipment : snap.abilities
    if (!Array.isArray(list) || !list.includes(assetName)) continue
    if (!foundAny) {
      firstCh = snap.chapterNumber
      foundAny = true
    }
    lastCh = snap.chapterNumber
  }
  return { firstCh, lastCh }
}

function collectCharacterAssetGroup(
  characterName: string,
  names: readonly string[],
  assetType: "equipment" | "ability",
  snapshots: readonly CharacterStateChapterSnapshot[],
  fallbackLast: number,
  pushIfDormant: DormantAssetRecorder,
): void {
  for (const assetName of names) {
    const clean = assetName.trim()
    if (!clean) continue
    const { firstCh, lastCh } = resolveSnapshotAssetChapterSpan(
      snapshots,
      clean,
      assetType,
      fallbackLast,
    )
    pushIfDormant(clean, assetType, characterName, firstCh, lastCh)
  }
}

function collectDormantCharacterAssets(
  characterStates: CharacterStateStore | null | undefined,
  pushIfDormant: DormantAssetRecorder,
): void {
  if (!characterStates?.characters) return
  for (const character of characterStates.characters) {
    if (character.isAlive === false || character.deathChapter !== undefined) continue
    const snapshots = character.chapterSnapshots
      ? Object.values(character.chapterSnapshots).sort((a, b) => a.chapterNumber - b.chapterNumber)
      : []
    const fallbackLast = Math.max(1, character.lastSeenChapter ?? character.lastUpdatedChapter ?? 1)
    collectCharacterAssetGroup(
      character.characterName,
      character.equipment ?? [],
      "equipment",
      snapshots,
      fallbackLast,
      pushIfDormant,
    )
    collectCharacterAssetGroup(
      character.characterName,
      character.abilities ?? [],
      "ability",
      snapshots,
      fallbackLast,
      pushIfDormant,
    )
  }
}

function buildDormantAssets(
  resourceLedger: ResourceLedgerStore | null | undefined,
  characterStates: CharacterStateStore | null | undefined,
  outlineModel: OutlineModel | null | undefined,
  currentChapter: number,
  chapterVolumeMap: ReadonlyMap<number, number>,
  dormantThresholdChapters: number,
  extraCurrencyKeywords: readonly string[],
): DormantAssetEntry[] {
  const outlineMentions = buildOutlineMentionChapterMap(outlineModel)
  const dormant: DormantAssetEntry[] = []
  const seenKeys = new Set<string>()

  const pushIfDormant: DormantAssetRecorder = (
    assetName,
    assetType,
    owner,
    firstChapter,
    lastActiveChapter,
  ) => {
    const cleanName = assetName.trim()
    if (!cleanName) return
    const key = `${assetType}::${owner.trim().toLowerCase()}::${cleanName.toLowerCase()}`
    if (seenKeys.has(key)) return
    seenKeys.add(key)

    const outlineLast = outlineMentions.get(cleanName.toLowerCase()) ?? 0
    const effectiveLast = Math.max(firstChapter, lastActiveChapter, outlineLast)
    const dormantChapters = currentChapter - effectiveLast
    if (dormantChapters <= dormantThresholdChapters) return

    const volumeAtLastSeen = chapterVolumeMap.get(effectiveLast)
    dormant.push({
      assetName: cleanName,
      assetType,
      owner: owner.trim() || "未归属",
      acquiredOrFirstChapter: firstChapter,
      lastActiveChapter: effectiveLast,
      dormantChapters,
      severity: dormantChapters >= dormantThresholdChapters * 2 ? "high" : "medium",
      ...(volumeAtLastSeen !== undefined ? { volumeAtLastSeen } : {}),
    })
  }

  collectDormantResourceItems(resourceLedger, extraCurrencyKeywords, pushIfDormant)
  collectDormantCharacterAssets(characterStates, pushIfDormant)

  return dormant.sort(
    (a, b) => b.dormantChapters - a.dormantChapters || a.assetName.localeCompare(b.assetName),
  )
}

function buildMacroInflationAlerts(
  currencyInflation: CurrencyInflationSummary,
  realmLeapAudit: RealmLeapAuditSummary,
  dormantCount: number,
  inflationAlertMultiplier: number,
  dormantThresholdChapters: number,
): string[] {
  const alerts: string[] = []
  if (currencyInflation.alertWindowCount > 0) {
    alerts.push(
      `货币通胀告警：${currencyInflation.alertWindowCount} 个滑窗中位数超过基线 ${inflationAlertMultiplier}×（峰值 ${currencyInflation.peakMultiplier}×）`,
    )
  }
  if (realmLeapAudit.zeroCostLeapCount > 0) {
    alerts.push(
      `战力通胀告警：检出 ${realmLeapAudit.zeroCostLeapCount} 次无代价越级/高频连破（跨阶跳升 ${realmLeapAudit.tierSkipCount} 次、高频连破 ${realmLeapAudit.rapidBreakthroughCount} 次）`,
    )
  }
  if (dormantCount > 0) {
    alerts.push(
      `沉睡资产告警：共 ${dormantCount} 项核心道具/装备/能力超过 ${dormantThresholdChapters} 章未再出场`,
    )
  }
  return alerts
}

function resolveOverallMacroRiskLevel(
  currencyInflation: CurrencyInflationSummary,
  realmLeapAudit: RealmLeapAuditSummary,
  dormantAssets: readonly DormantAssetEntry[],
): MacroScaleInflationReport["overallRiskLevel"] {
  const hasCriticalInflation = currencyInflation.windows.some((w) => w.severity === "critical")
  const hasCriticalLeap = realmLeapAudit.events.some((e) => e.severity === "critical")
  const isCritical =
    (hasCriticalInflation && hasCriticalLeap)
    || (hasCriticalInflation && dormantAssets.length >= 3)
    || realmLeapAudit.tierSkipCount >= 2
  if (isCritical) return "critical"

  const isHigh =
    hasCriticalInflation
    || hasCriticalLeap
    || currencyInflation.alertWindowCount > 0
    || realmLeapAudit.zeroCostLeapCount > 0
  if (isHigh) return "high"

  if (dormantAssets.length > 0) return "medium"
  return "low"
}

/**
 * 零 LLM 跨百章宏观战力 / 经济 / 沉睡道具通胀曲线审计主入口。
 */
export function auditMacroScaleInflation(
  input: MacroScaleInflationInput,
  options?: MacroScaleInflationOptions,
): MacroScaleInflationReport {
  const windowSize = Math.max(5, Math.floor(options?.windowSize ?? DEFAULT_INFLATION_WINDOW_CHAPTERS))
  const windowStep = Math.max(1, Math.floor(options?.windowStep ?? windowSize))
  const inflationAlertMultiplier = options?.inflationAlertMultiplier ?? DEFAULT_INFLATION_ALERT_MULTIPLIER
  const dormantThresholdChapters = Math.max(
    1,
    Math.floor(options?.dormantThresholdChapters ?? DEFAULT_DORMANT_ASSET_CHAPTERS),
  )
  const minTransitionChapters = Math.max(
    1,
    Math.floor(options?.minTransitionChapters ?? DEFAULT_MIN_REALM_TRANSITION_CHAPTERS),
  )
  const extraCurrencyKeywords = options?.currencyKeywords ?? []

  const currentChapter = inferCurrentChapter(input)
  const chapterVolumeMap = buildChapterVolumeMap(input.outlineModel)
  const currencySamples = collectCurrencySamples(
    input.resourceLedger,
    input.outlineModel,
    extraCurrencyKeywords,
  )
  const currencyInflation = buildCurrencyInflationSummary(
    currencySamples,
    currentChapter,
    chapterVolumeMap,
    windowSize,
    windowStep,
    inflationAlertMultiplier,
  )

  const customLadder =
    input.realmLadder && input.realmLadder.length > 0
      ? input.realmLadder
      : extractBookRulesLadder(input.bookRules)
  const realmLeapAudit = buildRealmLeapAudit(
    input.characterStates,
    input.resourceLedger,
    customLadder,
    chapterVolumeMap,
    minTransitionChapters,
  )

  const dormantAssets = buildDormantAssets(
    input.resourceLedger,
    input.characterStates,
    input.outlineModel,
    currentChapter,
    chapterVolumeMap,
    dormantThresholdChapters,
    extraCurrencyKeywords,
  )

  const alerts = buildMacroInflationAlerts(
    currencyInflation,
    realmLeapAudit,
    dormantAssets.length,
    inflationAlertMultiplier,
    dormantThresholdChapters,
  )
  const overallRiskLevel = resolveOverallMacroRiskLevel(
    currencyInflation,
    realmLeapAudit,
    dormantAssets,
  )

  return {
    currentChapter,
    currencyInflation,
    realmLeapAudit,
    dormantAssets,
    dormantAssetCount: dormantAssets.length,
    overallRiskLevel,
    alerts,
  }
}
