// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 声明式世界规则与数值不变量引擎（Issue #101，`.novel/invariants.json`）。
 *
 * 100% 零 LLM 确定性静态校验器：
 * - conservationRules：守恒方程校验（如 东山户 + 桥西已签 + 桥西未签 == 3920）
 * - monotonicBoundRules：单调性与上下界校验（如 永久道行单调不减、激活槽位 <= 3、现银 >= 0）
 * - cooldownRules：底牌/技能冷却章数间隔校验
 * - chapterRangeProhibitions：分章节区间禁词与拉丁字母校验
 */

import { createDirectory, readFile, writeFileAtomic } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import type { ResourceLedgerStore } from "../memory/resource-ledger"
import { withProjectLock } from "../novel-locks"
import { isDefaultMissingFileError } from "../projection-store"
import {
  evaluateCommerceInvariants,
  normalizeCurrencyFxTable,
  normalizeLoadoutSlotRule,
  normalizePoolIsolationRule,
  type CurrencyFxTable,
  type CurrencyUnitSpec,
  type IsolatedPoolSpec,
  type LoadoutSlotDefinition,
  type LoadoutSlotRule,
  type PoolIsolationRule,
} from "./declarative-invariants-commerce"

export type {
  CurrencyFxTable,
  CurrencyUnitSpec,
  IsolatedPoolSpec,
  LoadoutSlotDefinition,
  LoadoutSlotRule,
  PoolIsolationRule,
}

export const INVARIANTS_SCHEMA_VERSION = 1 as const
export const INVARIANTS_FILE = ".novel/invariants.json"

export interface ConservationTerm {
  key: string
  aliases?: string[]
  unit?: string
}

export interface ConservationRule {
  id: string
  name: string
  description?: string
  terms: ConservationTerm[]
  expectedTotal: number
  tolerance?: number
  activeChapters?: [number, number]
}

export type MonotonicDirection = "non_decreasing" | "non_increasing"

export interface MonotonicBoundRule {
  id: string
  name: string
  metricKey: string
  aliases?: string[]
  unit?: string
  monotonic?: MonotonicDirection
  min?: number
  max?: number
  activeChapters?: [number, number]
}

export interface CooldownRule {
  id: string
  name: string
  triggerName: string
  aliases?: string[]
  minIntervalChapters: number
  lastUsedChapter?: number
}

export interface ChapterRangeProhibitionRule {
  id: string
  name: string
  chapterRange: [number, number]
  forbiddenTerms: string[]
  forbidLatinLetters?: boolean
  allowList?: string[]
  severity?: "P0" | "P1"
}

export interface DeclarativeInvariantsConfig {
  schemaVersion: 1
  conservationRules: ConservationRule[]
  monotonicBoundRules: MonotonicBoundRule[]
  cooldownRules: CooldownRule[]
  chapterRangeProhibitions: ChapterRangeProhibitionRule[]
  loadoutSlotRules?: LoadoutSlotRule[]
  poolIsolationRules?: PoolIsolationRule[]
  currencyFxTables?: CurrencyFxTable[]
  updatedAt: string
}

export interface DeclarativeInvariantsPatch {
  conservationRules?: ConservationRule[]
  monotonicBoundRules?: MonotonicBoundRule[]
  cooldownRules?: CooldownRule[]
  chapterRangeProhibitions?: ChapterRangeProhibitionRule[]
  loadoutSlotRules?: LoadoutSlotRule[]
  poolIsolationRules?: PoolIsolationRule[]
  currencyFxTables?: CurrencyFxTable[]
}

export type InvariantFindingKind =
  | "conservation"
  | "monotonic"
  | "bounds"
  | "cooldown"
  | "chapter_prohibition"
  | "loadout_slot"
  | "pool_isolation"
  | "currency_fx"
export type InvariantSeverity = "P0" | "P1"

export interface InvariantFinding {
  ruleId: string
  kind: InvariantFindingKind
  severity: InvariantSeverity
  message: string
  lineNumber?: number
  evidence?: string
}

export interface EvaluateDeclarativeInvariantsInput {
  chapterNumber?: number
  text: string
  config: DeclarativeInvariantsConfig
  priorMetricValues?: Record<string, number>
  priorTriggerChapters?: Record<string, number>
  /** 可选资源账本上下文（Issue #155.2，供 LoadoutSlotRule 核验物品携带状态）。 */
  resourceLedger?: ResourceLedgerStore
}

export interface PriorChapterText {
  chapterNumber: number
  text: string
}

export interface PriorInvariantHistory {
  priorMetricValues: Record<string, number>
  priorTriggerChapters: Record<string, number>
}

export interface DeclarativeInvariantsReport {
  passed: boolean
  blockingCount: number
  warningCount: number
  findings: InvariantFinding[]
  extractedMetrics: Record<string, number>
  detectedTriggers: string[]
}

export function createEmptyInvariantsConfig(now = ""): DeclarativeInvariantsConfig {
  return {
    schemaVersion: INVARIANTS_SCHEMA_VERSION,
    conservationRules: [],
    monotonicBoundRules: [],
    cooldownRules: [],
    chapterRangeProhibitions: [],
    updatedAt: now,
  }
}

export function invariantsFilePath(projectPath: string): string {
  return `${normalizePath(projectPath).replace(/\/+$/, "")}/${INVARIANTS_FILE}`
}

function invariantsLockKey(projectPath: string): string {
  return `invariants:${normalizePath(projectPath).replace(/\/+$/, "")}`
}

function asRecord(raw: unknown): Record<string, unknown> | null {
  return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null
}

function asOptStr(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined
  const t = raw.trim()
  return t.length > 0 ? t : undefined
}

function asFiniteNum(raw: unknown): number | undefined {
  return typeof raw === "number" && Number.isFinite(raw) ? raw : undefined
}

function asPositiveInt(raw: unknown): number | undefined {
  const n = asFiniteNum(raw)
  if (n === undefined) return undefined
  const floored = Math.floor(n)
  return floored >= 1 ? floored : undefined
}

function cleanStringArray(values: unknown): string[] {
  if (!Array.isArray(values)) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of values) {
    const trimmed = asOptStr(item)
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

function normalizeChapterRange(raw: unknown): [number, number] | undefined {
  if (!Array.isArray(raw) || raw.length !== 2) return undefined
  const a = asPositiveInt(raw[0])
  const b = asPositiveInt(raw[1])
  if (a === undefined || b === undefined) return undefined
  return a <= b ? [a, b] : [b, a]
}

function normalizeRuleList<T>(raw: unknown, normalizeOne: (item: unknown) => T | null): T[] {
  if (!Array.isArray(raw)) return []
  const out: T[] = []
  for (const item of raw) {
    const normalized = normalizeOne(item)
    if (normalized) out.push(normalized)
  }
  return out
}

function normalizeConservationTerm(raw: unknown): ConservationTerm | null {
  const tr = asRecord(raw)
  const key = tr ? asOptStr(tr.key) : undefined
  if (!tr || !key) return null
  const aliases = cleanStringArray(tr.aliases)
  const unit = asOptStr(tr.unit)
  return { key, ...(aliases.length > 0 ? { aliases } : {}), ...(unit ? { unit } : {}) }
}

function normalizeConservationRule(raw: unknown): ConservationRule | null {
  const r = asRecord(raw)
  if (!r) return null
  const id = asOptStr(r.id)
  const name = asOptStr(r.name)
  const expectedTotal = asFiniteNum(r.expectedTotal)
  if (!id || !name || expectedTotal === undefined) return null
  const terms = normalizeRuleList(r.terms, normalizeConservationTerm)
  if (terms.length === 0) return null
  const rawTol = asFiniteNum(r.tolerance)
  const tolerance = rawTol !== undefined && rawTol >= 0 ? rawTol : undefined
  const activeChapters = normalizeChapterRange(r.activeChapters)
  const description = asOptStr(r.description)
  return {
    id, name, terms, expectedTotal,
    ...(description ? { description } : {}),
    ...(tolerance !== undefined ? { tolerance } : {}),
    ...(activeChapters ? { activeChapters } : {}),
  }
}

function normalizeMonotonicBoundRule(raw: unknown): MonotonicBoundRule | null {
  const r = asRecord(raw)
  if (!r) return null
  const id = asOptStr(r.id)
  const name = asOptStr(r.name)
  const metricKey = asOptStr(r.metricKey)
  if (!id || !name || !metricKey) return null
  const aliases = cleanStringArray(r.aliases)
  const unit = asOptStr(r.unit)
  const monotonic = r.monotonic === "non_decreasing" || r.monotonic === "non_increasing" ? r.monotonic : undefined
  const min = asFiniteNum(r.min)
  const max = asFiniteNum(r.max)
  const activeChapters = normalizeChapterRange(r.activeChapters)
  return {
    id, name, metricKey,
    ...(aliases.length > 0 ? { aliases } : {}),
    ...(unit ? { unit } : {}),
    ...(monotonic ? { monotonic } : {}),
    ...(min !== undefined ? { min } : {}),
    ...(max !== undefined ? { max } : {}),
    ...(activeChapters ? { activeChapters } : {}),
  }
}

function normalizeCooldownRule(raw: unknown): CooldownRule | null {
  const r = asRecord(raw)
  if (!r) return null
  const id = asOptStr(r.id)
  const name = asOptStr(r.name)
  const triggerName = asOptStr(r.triggerName)
  const minInterval = asPositiveInt(r.minIntervalChapters)
  if (!id || !name || !triggerName || minInterval === undefined) return null
  const aliases = cleanStringArray(r.aliases)
  const lastUsedChapter = asPositiveInt(r.lastUsedChapter)
  return {
    id, name, triggerName, minIntervalChapters: minInterval,
    ...(aliases.length > 0 ? { aliases } : {}),
    ...(lastUsedChapter !== undefined ? { lastUsedChapter } : {}),
  }
}

function normalizeProhibitionRule(raw: unknown): ChapterRangeProhibitionRule | null {
  const r = asRecord(raw)
  if (!r) return null
  const id = asOptStr(r.id)
  const name = asOptStr(r.name)
  const chapterRange = normalizeChapterRange(r.chapterRange)
  if (!id || !name || !chapterRange) return null
  const forbiddenTerms = cleanStringArray(r.forbiddenTerms)
  const allowList = cleanStringArray(r.allowList)
  const severity = r.severity === "P1" || r.severity === "P0" ? r.severity : undefined
  return {
    id, name, chapterRange, forbiddenTerms,
    ...(r.forbidLatinLetters === true ? { forbidLatinLetters: true } : {}),
    ...(allowList.length > 0 ? { allowList } : {}),
    ...(severity ? { severity } : {}),
  }
}

export function normalizeDeclarativeInvariantsConfig(raw: unknown): DeclarativeInvariantsConfig {
  const obj = asRecord(raw)
  if (!obj) return createEmptyInvariantsConfig()
  const loadoutSlotRules = normalizeRuleList(obj.loadoutSlotRules, normalizeLoadoutSlotRule)
  const poolIsolationRules = normalizeRuleList(obj.poolIsolationRules, normalizePoolIsolationRule)
  const currencyFxTables = normalizeRuleList(obj.currencyFxTables, normalizeCurrencyFxTable)
  return {
    schemaVersion: INVARIANTS_SCHEMA_VERSION,
    conservationRules: normalizeRuleList(obj.conservationRules, normalizeConservationRule),
    monotonicBoundRules: normalizeRuleList(obj.monotonicBoundRules, normalizeMonotonicBoundRule),
    cooldownRules: normalizeRuleList(obj.cooldownRules, normalizeCooldownRule),
    chapterRangeProhibitions: normalizeRuleList(obj.chapterRangeProhibitions, normalizeProhibitionRule),
    ...(loadoutSlotRules.length > 0 ? { loadoutSlotRules } : {}),
    ...(poolIsolationRules.length > 0 ? { poolIsolationRules } : {}),
    ...(currencyFxTables.length > 0 ? { currencyFxTables } : {}),
    updatedAt: typeof obj.updatedAt === "string" ? obj.updatedAt : "",
  }
}

function validatePatchList<T>(raw: readonly T[] | undefined, category: string, normalizeOne: (item: unknown) => T | null): T[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) throw new Error(`Invalid invariants patch: "${category}" must be an array`)
  return raw.map((item, i) => {
    const normalized = normalizeOne(item)
    if (!normalized) throw new Error(`Invalid invariants patch: ${category}[${i}] failed validation`)
    return normalized
  })
}

function mergeById<T extends { id: string }>(existing: readonly T[], incoming: readonly T[] | undefined, merge: boolean): T[] {
  if (!merge) return incoming ? [...incoming] : []
  if (!incoming) return [...existing]
  const indexById = new Map<string, number>()
  const merged = [...existing]
  merged.forEach((item, idx) => indexById.set(item.id, idx))
  for (const item of incoming) {
    const idx = indexById.get(item.id)
    if (idx !== undefined) merged[idx] = item
    else {
      indexById.set(item.id, merged.length)
      merged.push(item)
    }
  }
  return merged
}

const NON_MISSING_IO_RE = /\b(EACCES|EPERM|EBUSY|EMFILE|ENFILE|EIO|EISDIR|ENOSPC|EROFS|INVALID_UTF8)\b/i

function isMissingStoreFileError(err: unknown): boolean {
  if (isDefaultMissingFileError(err)) return true
  if (err instanceof SyntaxError) return false
  const msg = toErrorMessage(err)
  return /\bNotFound\b/.test(msg) && !NON_MISSING_IO_RE.test(msg)
}

async function readInvariantsUnlocked(projectPath: string): Promise<DeclarativeInvariantsConfig> {
  let raw: string
  try {
    raw = await readFile(invariantsFilePath(projectPath))
  } catch (err) {
    if (isMissingStoreFileError(err)) {
      logger.info("declarative-invariants", "invariants.json missing, returning empty config", { projectPath })
      return createEmptyInvariantsConfig()
    }
    const detail = toErrorMessage(err)
    logger.warn("declarative-invariants", "Failed to read invariants.json (fail-closed)", { projectPath, error: detail })
    throw new Error(`Failed to read ${INVARIANTS_FILE}: ${detail}`)
  }
  if (!raw || !raw.trim()) return createEmptyInvariantsConfig()
  let parsed: unknown
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, "")) as unknown
  } catch (err) {
    const detail = toErrorMessage(err)
    logger.warn("declarative-invariants", "Corrupt invariants.json (fail-closed)", { projectPath, error: detail })
    throw new Error(`Corrupt ${INVARIANTS_FILE}: ${detail}`)
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    logger.warn("declarative-invariants", "Invalid invariants.json root (fail-closed)", { projectPath })
    throw new Error(`Corrupt ${INVARIANTS_FILE}: root must be a JSON object`)
  }
  return normalizeDeclarativeInvariantsConfig(parsed)
}

async function writeInvariantsUnlocked(projectPath: string, config: DeclarativeInvariantsConfig): Promise<void> {
  const pp = normalizePath(projectPath).replace(/\/+$/, "")
  await createDirectory(`${pp}/.novel`)
  const normalized = normalizeDeclarativeInvariantsConfig(config)
  const payload: DeclarativeInvariantsConfig = {
    ...normalized,
    schemaVersion: INVARIANTS_SCHEMA_VERSION,
    updatedAt: normalized.updatedAt || new Date().toISOString(),
  }
  await writeFileAtomic(invariantsFilePath(projectPath), `${JSON.stringify(payload, null, 2)}\n`)
}

export async function loadDeclarativeInvariants(projectPath: string): Promise<DeclarativeInvariantsConfig> {
  return readInvariantsUnlocked(projectPath)
}

export async function saveDeclarativeInvariants(projectPath: string, config: DeclarativeInvariantsConfig): Promise<void> {
  await withProjectLock(invariantsLockKey(projectPath), async () => {
    await writeInvariantsUnlocked(projectPath, config)
  })
}

export async function upsertDeclarativeInvariants(
  projectPath: string,
  patch: DeclarativeInvariantsPatch,
  options?: { merge?: boolean; now?: string },
): Promise<DeclarativeInvariantsConfig> {
  const conservation = validatePatchList(patch.conservationRules, "conservationRules", normalizeConservationRule)
  const monotonic = validatePatchList(patch.monotonicBoundRules, "monotonicBoundRules", normalizeMonotonicBoundRule)
  const cooldown = validatePatchList(patch.cooldownRules, "cooldownRules", normalizeCooldownRule)
  const prohibitions = validatePatchList(patch.chapterRangeProhibitions, "chapterRangeProhibitions", normalizeProhibitionRule)
  const loadoutSlot = validatePatchList(patch.loadoutSlotRules, "loadoutSlotRules", normalizeLoadoutSlotRule)
  const poolIsolation = validatePatchList(patch.poolIsolationRules, "poolIsolationRules", normalizePoolIsolationRule)
  const currencyFx = validatePatchList(patch.currencyFxTables, "currencyFxTables", normalizeCurrencyFxTable)
  const merge = options?.merge !== false

  return withProjectLock(invariantsLockKey(projectPath), async () => {
    const existing = merge ? await readInvariantsUnlocked(projectPath) : createEmptyInvariantsConfig()
    const mergedLoadout = mergeById(existing.loadoutSlotRules ?? [], loadoutSlot, merge)
    const mergedPools = mergeById(existing.poolIsolationRules ?? [], poolIsolation, merge)
    const mergedFx = mergeById(existing.currencyFxTables ?? [], currencyFx, merge)
    const next: DeclarativeInvariantsConfig = {
      schemaVersion: INVARIANTS_SCHEMA_VERSION,
      conservationRules: mergeById(existing.conservationRules, conservation, merge),
      monotonicBoundRules: mergeById(existing.monotonicBoundRules, monotonic, merge),
      cooldownRules: mergeById(existing.cooldownRules, cooldown, merge),
      chapterRangeProhibitions: mergeById(existing.chapterRangeProhibitions, prohibitions, merge),
      ...(mergedLoadout.length > 0 ? { loadoutSlotRules: mergedLoadout } : {}),
      ...(mergedPools.length > 0 ? { poolIsolationRules: mergedPools } : {}),
      ...(mergedFx.length > 0 ? { currencyFxTables: mergedFx } : {}),
      updatedAt: options?.now ?? new Date().toISOString(),
    }
    await writeInvariantsUnlocked(projectPath, next)
    return next
  })
}

// ── 中文与阿拉伯数字解析器 ────────────────────────────────────────────────

const CN_DIGITS: Readonly<Record<string, number>> = {
  零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 兩: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
}
const CN_SMALL_UNITS: Readonly<Record<string, number>> = { 十: 10, 百: 100, 千: 1000 }
const ARABIC_SCALE_MAP: Readonly<Record<string, number>> = {
  百: 100, 千: 1000, 万: 10_000, 萬: 10_000, 亿: 100_000_000, 億: 100_000_000,
}
const ARABIC_NUM_RE = /^([+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)([百千万萬亿億])?$/

function parseChineseSection(section: string, impliedTrailingScale = 1): number | null {
  if (!section) return 0
  let total = 0
  let currentDigit = -1
  let lastUnit = 0
  let hadZero = false
  for (const ch of section) {
    const digit = CN_DIGITS[ch]
    if (digit !== undefined) {
      if (digit === 0) {
        hadZero = true
        currentDigit = 0
      } else if (currentDigit > 0) {
        return null
      } else {
        currentDigit = digit
      }
      continue
    }
    const unit = CN_SMALL_UNITS[ch]
    if (unit === undefined) return null
    const factor = currentDigit === -1 ? (unit === 10 ? 1 : -1) : currentDigit
    if (factor < 0) return null
    total += factor * unit
    lastUnit = unit
    currentDigit = -1
    hadZero = false
  }
  if (currentDigit <= 0) return total
  if (hadZero) return total + currentDigit
  return total + currentDigit * (lastUnit > 0 ? lastUnit / 10 : impliedTrailingScale)
}

function parseChineseDecimalPart(fracStr: string): number | null {
  if (!fracStr) return null
  let digits = ""
  for (const ch of fracStr) {
    const d = CN_DIGITS[ch]
    if (d === undefined) return null
    digits += String(d)
  }
  return Number(`0.${digits}`)
}

function parseChineseIntegerPart(intStr: string): number | null {
  if (!intStr) return null
  if (intStr === "零" || intStr === "〇") return 0
  let total = 0
  let rest = intStr
  let lastHighUnitScale = 0
  const yiMatch = rest.match(/^(.*?)[亿億](.*)$/)
  if (yiMatch) {
    if (!yiMatch[1]) return null
    const yiPart = parseChineseIntegerPart(yiMatch[1])
    if (yiPart === null) return null
    total += yiPart * 100_000_000
    rest = yiMatch[2]!
    lastHighUnitScale = 100_000_000
  }
  const wanMatch = rest.match(/^(.*?)[万萬](.*)$/)
  if (wanMatch) {
    if (!wanMatch[1]) return null
    const wanPart = parseChineseSection(wanMatch[1], 1)
    if (wanPart === null) return null
    total += wanPart * 10_000
    rest = wanMatch[2]!
    lastHighUnitScale = 10_000
  }
  if (!rest) return total
  const trailingScale =
    lastHighUnitScale > 0 && !/^[零〇]/.test(rest) && rest.length === 1
      ? lastHighUnitScale / 10
      : 1
  const tail = parseChineseSection(rest, trailingScale)
  return tail === null ? null : total + tail
}

/** 解析阿拉伯数字（含逗号/正负号/小数/量级后缀）或中文数字（如 三千九百二十 / 一百零八 / 三点五）。 */
export function parseChineseOrArabicNumber(raw: string): number | null {
  const cleaned = raw.trim().replace(/\s+/g, "")
  if (!cleaned) return null
  const arabicMatch = cleaned.match(ARABIC_NUM_RE)
  if (arabicMatch) {
    const num = Number(arabicMatch[1]!.replace(/,/g, ""))
    if (!Number.isFinite(num)) return null
    return num * (arabicMatch[2] ? (ARABIC_SCALE_MAP[arabicMatch[2]] ?? 1) : 1)
  }
  let sign = 1
  let body = cleaned
  if (body.startsWith("负") || body.startsWith("-")) {
    sign = -1
    body = body.slice(1)
  } else if (body.startsWith("+")) {
    body = body.slice(1)
  }
  if (!body) return null
  const dotParts = body.split(/[点點]/)
  if (dotParts.length > 2) return null
  const intVal = parseChineseIntegerPart(dotParts[0]!)
  if (intVal === null) return null
  if (dotParts.length === 1) return sign * intVal
  const fracVal = parseChineseDecimalPart(dotParts[1]!)
  return fracVal === null ? null : sign * (intVal + fracVal)
}

// ── 文本指标抽取与确定性规则评估 ──────────────────────────────────────────

interface ExtractedMetricMatch {
  value: number
  rawValue: string
  lineNumber: number
  matchedLabel: string
  snippet: string
}

const NUMBER_TOKEN_PATTERN =
  "(?:[+-]?(?:\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.\\d+)?[百千万萬亿億]?|负?[零〇一二两兩三四五六七八九十百千万萬亿億]+(?:[点點][零〇一二两兩三四五六七八九]+)?)"
const CONNECTOR_PATTERN =
  "(?:[（(][^）)\\n]{1,6}[）)])?(?:\\s*[:：=＝]\\s*|\\s*(?:共计|一共|共有|已有|现有|原有|仍有|只剩|仅剩|尚余|结余|剩余|剩下|余下|达到|已达|达|跌回|跌至|降至|升至|升到|增至|减至|变为|成为|激活了|签了|为|是|有|共|计|约有|约|仅|剩|余|签|占|了)?\\s*)"
const CHINESE_IDIOM_AFTER_ONE_RE = /^[下样般起直边面同致切概律度向贯并味再齐生世辈瞬霎时会]/

const INVARIANT_SCENE_DIVIDER_RE = /^\s*(?:\*{3,}|-{3,}|={3,}|—{2,}|[·•]{3,}|(?:\*\s+){2,}\*)\s*$/
const INVARIANT_HEADING_RE = /^\s*#{1,6}\s+\S/

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function isChapterActive(chapterNumber: number | undefined, range?: [number, number]): boolean {
  if (!range) return true
  if (chapterNumber === undefined) return false
  const [from, to] = range[0] <= range[1] ? range : [range[1], range[0]]
  return chapterNumber >= from && chapterNumber <= to
}

function computeLineSceneAndParaIndices(lines: readonly string[]): Array<{ sceneIndex: number; paraIndex: number }> {
  const meta: Array<{ sceneIndex: number; paraIndex: number }> = []
  let sceneIndex = 0
  let paraIndex = 0
  let blankRun = 0
  let hasContentInScene = false
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim()
    if (!trimmed) {
      blankRun += 1
      meta.push({ sceneIndex, paraIndex })
      continue
    }
    if (INVARIANT_SCENE_DIVIDER_RE.test(trimmed)) {
      if (hasContentInScene) {
        sceneIndex += 1
        hasContentInScene = false
      }
      blankRun = 0
      paraIndex += 1
      meta.push({ sceneIndex, paraIndex })
      continue
    }
    if ((blankRun >= 2 || INVARIANT_HEADING_RE.test(trimmed)) && hasContentInScene) {
      sceneIndex += 1
      hasContentInScene = false
    }
    paraIndex += 1
    blankRun = 0
    hasContentInScene = true
    meta.push({ sceneIndex, paraIndex })
  }
  return meta
}

function buildSnippet(line: string, index: number, length: number): string {
  return line.slice(Math.max(0, index - 16), Math.min(line.length, index + length + 16)).trim()
}

function scanLineForMetrics(line: string, lineNumber: number, forwardRe: RegExp, reverseRe: RegExp): ExtractedMetricMatch[] {
  const lineHits: Array<{ index: number; item: ExtractedMetricMatch }> = []
  const claimedSpans: Array<[number, number]> = []
  for (const m of line.matchAll(forwardRe)) {
    const idx = m.index ?? 0
    const rawNum = m[2]!
    const after = line.slice(idx + m[0].length, idx + m[0].length + 4)
    if (!m[3] && rawNum === "一" && CHINESE_IDIOM_AFTER_ONE_RE.test(after)) continue
    const val = parseChineseOrArabicNumber(rawNum)
    if (val === null) continue
    claimedSpans.push([idx, idx + m[0].length])
    lineHits.push({ index: idx, item: { value: val, rawValue: rawNum, lineNumber, matchedLabel: m[1]!, snippet: buildSnippet(line, idx, m[0].length) } })
  }
  for (const m of line.matchAll(reverseRe)) {
    const idx = m.index ?? 0
    const end = idx + m[0].length
    if (claimedSpans.some(([s, e]) => idx < e && end > s)) continue
    const val = parseChineseOrArabicNumber(m[1]!)
    if (val === null) continue
    lineHits.push({ index: idx, item: { value: val, rawValue: m[1]!, lineNumber, matchedLabel: m[3]!, snippet: buildSnippet(line, idx, m[0].length) } })
  }
  return lineHits.sort((a, b) => a.index - b.index).map((h) => h.item)
}

function extractMetricOccurrences(lines: readonly string[], labels: readonly string[], unit?: string): ExtractedMetricMatch[] {
  const sortedLabels = cleanStringArray(labels).sort((a, b) => b.length - a.length)
  if (sortedLabels.length === 0) return []
  const labelAlt = sortedLabels.map(escapeRegex).join("|")
  const unitOpt = unit ? `(?:\\s*(${escapeRegex(unit)}))?` : ""
  const forwardRe = new RegExp(`(${labelAlt})${CONNECTOR_PATTERN}(${NUMBER_TOKEN_PATTERN})${unitOpt}`, "g")
  const reverseUnit = unit ? escapeRegex(unit) : "[个名户两年枚颗件次处项座把条人种]"
  const reverseRe = new RegExp(`(${NUMBER_TOKEN_PATTERN})\\s*(${reverseUnit})\\s*(?:的)?(${labelAlt})`, "g")
  const matches: ExtractedMetricMatch[] = []
  for (let i = 0; i < lines.length; i += 1) {
    matches.push(...scanLineForMetrics(lines[i]!, i + 1, forwardRe, reverseRe))
  }
  return matches
}

function evaluateConservationTermGroup(
  rule: ConservationRule,
  matchedTerms: readonly { key: string; match: ExtractedMetricMatch }[],
  tolerance: number,
  findings: InvariantFinding[],
): void {
  if (matchedTerms.length < 2) return
  const sum = matchedTerms.reduce((acc, item) => acc + item.match.value, 0)
  const breakdown = matchedTerms.map((t) => `${t.key}=${t.match.value}`).join(" + ")
  const lastLine = matchedTerms.reduce((max, t) => Math.max(max, t.match.lineNumber), 0)
  if (matchedTerms.length === rule.terms.length && Math.abs(sum - rule.expectedTotal) > tolerance) {
    findings.push({
      ruleId: rule.id, kind: "conservation", severity: "P0", lineNumber: lastLine,
      evidence: `${breakdown} = ${sum} != ${rule.expectedTotal} (tolerance=${tolerance})`,
      message: `守恒规则「${rule.name}」不守恒：${breakdown} = ${sum}，与预期总量 ${rule.expectedTotal} 偏差 ${sum - rule.expectedTotal}（容差 ${tolerance}）。`,
    })
  } else if (matchedTerms.length < rule.terms.length && sum > rule.expectedTotal + tolerance) {
    findings.push({
      ruleId: rule.id, kind: "conservation", severity: "P0", lineNumber: lastLine,
      evidence: `partial(${breakdown}) = ${sum} > ${rule.expectedTotal} (tolerance=${tolerance})`,
      message: `守恒规则「${rule.name}」部分项之和越界：${breakdown} = ${sum}，已超过预期总量 ${rule.expectedTotal}（容差 ${tolerance}）。`,
    })
  }
}

function collectScopedLatestTerms(
  hits: readonly { key: string; match: ExtractedMetricMatch }[],
  termOrder: readonly string[],
): Array<{ key: string; match: ExtractedMetricMatch }> {
  const latestByKey = new Map<string, ExtractedMetricMatch>()
  for (const h of hits) {
    latestByKey.set(h.key, h.match)
  }
  const out: Array<{ key: string; match: ExtractedMetricMatch }> = []
  for (const key of termOrder) {
    const match = latestByKey.get(key)
    if (match) out.push({ key, match })
  }
  return out
}

function evaluateSingleConservationRule(
  rule: ConservationRule,
  lines: readonly string[],
  lineScopes: readonly { sceneIndex: number; paraIndex: number }[],
  findings: InvariantFinding[],
  extractedMetrics: Record<string, number>,
): void {
  const tolerance = rule.tolerance ?? 0
  const termOrder = rule.terms.map((t) => t.key)
  const allTermHits: Array<{ key: string; match: ExtractedMetricMatch; sceneIndex: number; paraIndex: number }> = []
  const matchedLatest: Array<{ key: string; match: ExtractedMetricMatch }> = []
  let hasRepeatedTerm = false

  for (const term of rule.terms) {
    const hits = extractMetricOccurrences(lines, [term.key, ...(term.aliases ?? [])], term.unit)
    if (hits.length === 0) continue
    if (hits.length > 1) hasRepeatedTerm = true
    const latest = hits[hits.length - 1]!
    extractedMetrics[term.key] = latest.value
    matchedLatest.push({ key: term.key, match: latest })
    for (const occ of hits) {
      const scope = lineScopes[occ.lineNumber - 1] ?? { sceneIndex: 0, paraIndex: occ.lineNumber }
      allTermHits.push({ key: term.key, match: occ, sceneIndex: scope.sceneIndex, paraIndex: scope.paraIndex })
      if (occ.value > rule.expectedTotal + tolerance) {
        findings.push({
          ruleId: rule.id, kind: "conservation", severity: "P0", lineNumber: occ.lineNumber,
          evidence: `${term.key}=${occ.value} > expectedTotal(${rule.expectedTotal}) + tolerance(${tolerance}); snippet="${occ.snippet}"`,
          message: `守恒规则「${rule.name}」单项越界：${term.key} 为 ${occ.value}，超过总守恒上限 ${rule.expectedTotal}（容差 ${tolerance}）。`,
        })
      }
    }
  }
  if (matchedLatest.length < 2) return
  if (!hasRepeatedTerm) {
    evaluateConservationTermGroup(rule, matchedLatest, tolerance, findings)
    return
  }

  // 存在跨段/跨场景重复提及时，优先按场景粒度校验；若同一场景内仍有重复提及则下钻至段落粒度，避免回忆/前情旧值与现况新值错配
  const byScene = new Map<number, typeof allTermHits>()
  for (const hit of allTermHits) {
    const bucket = byScene.get(hit.sceneIndex)
    if (bucket) bucket.push(hit)
    else byScene.set(hit.sceneIndex, [hit])
  }
  for (const sceneHits of byScene.values()) {
    const seenInScene = new Set<string>()
    let repeatedInScene = false
    for (const hit of sceneHits) {
      if (seenInScene.has(hit.key)) repeatedInScene = true
      seenInScene.add(hit.key)
    }
    if (!repeatedInScene) {
      evaluateConservationTermGroup(rule, collectScopedLatestTerms(sceneHits, termOrder), tolerance, findings)
      continue
    }
    const byPara = new Map<number, typeof allTermHits>()
    for (const hit of sceneHits) {
      const bucket = byPara.get(hit.paraIndex)
      if (bucket) bucket.push(hit)
      else byPara.set(hit.paraIndex, [hit])
    }
    for (const paraHits of byPara.values()) {
      evaluateConservationTermGroup(rule, collectScopedLatestTerms(paraHits, termOrder), tolerance, findings)
    }
  }
}

function checkBoundsAndMonotonic(rule: MonotonicBoundRule, occ: ExtractedMetricMatch, prevValue: number | undefined, findings: InvariantFinding[]): void {
  if (rule.min !== undefined && occ.value < rule.min) {
    findings.push({
      ruleId: rule.id, kind: "bounds", severity: "P0", lineNumber: occ.lineNumber,
      evidence: `${rule.metricKey}=${occ.value} < min(${rule.min}); snippet="${occ.snippet}"`,
      message: `下界规则「${rule.name}」违例：${rule.metricKey} 为 ${occ.value}，低于下限 ${rule.min}。`,
    })
  }
  if (rule.max !== undefined && occ.value > rule.max) {
    findings.push({
      ruleId: rule.id, kind: "bounds", severity: "P0", lineNumber: occ.lineNumber,
      evidence: `${rule.metricKey}=${occ.value} > max(${rule.max}); snippet="${occ.snippet}"`,
      message: `上界规则「${rule.name}」违例：${rule.metricKey} 为 ${occ.value}，超过上限 ${rule.max}。`,
    })
  }
  if (!rule.monotonic || prevValue === undefined) return
  const violated = rule.monotonic === "non_decreasing" ? occ.value < prevValue : occ.value > prevValue
  if (!violated) return
  const dirLabel = rule.monotonic === "non_decreasing" ? "单调不减" : "单调不增"
  findings.push({
    ruleId: rule.id, kind: "monotonic", severity: "P0", lineNumber: occ.lineNumber,
    evidence: `${rule.metricKey}: prev=${prevValue} -> curr=${occ.value} (${rule.monotonic}); snippet="${occ.snippet}"`,
    message: `单调规则「${rule.name}」（${dirLabel}）违例：${rule.metricKey} 从 ${prevValue} 变为 ${occ.value}。`,
  })
}

function evaluateMonotonicBoundRules(
  rules: readonly MonotonicBoundRule[],
  chapterNumber: number | undefined,
  lines: readonly string[],
  priorMetricValues: Readonly<Record<string, number>> | undefined,
  findings: InvariantFinding[],
  extractedMetrics: Record<string, number>,
): void {
  for (const rule of rules) {
    if (!isChapterActive(chapterNumber, rule.activeChapters)) continue
    const hits = extractMetricOccurrences(lines, [rule.metricKey, ...(rule.aliases ?? [])], rule.unit)
    if (hits.length === 0) continue
    let prevValue = priorMetricValues?.[rule.metricKey]
    for (const occ of hits) {
      checkBoundsAndMonotonic(rule, occ, prevValue, findings)
      prevValue = occ.value
    }
    extractedMetrics[rule.metricKey] = hits[hits.length - 1]!.value
  }
}

function findFirstTermHit(lines: readonly string[], terms: readonly string[]): { lineNumber: number; term: string; snippet: string } | null {
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!
    const found = terms.find((t) => line.includes(t))
    if (found) return { lineNumber: i + 1, term: found, snippet: buildSnippet(line, line.indexOf(found), found.length) }
  }
  return null
}

function evaluateCooldownRules(
  rules: readonly CooldownRule[],
  chapterNumber: number | undefined,
  lines: readonly string[],
  priorTriggerChapters: Readonly<Record<string, number>> | undefined,
  findings: InvariantFinding[],
  detectedTriggers: string[],
): void {
  const seenTriggers = new Set(detectedTriggers)
  for (const rule of rules) {
    const terms = cleanStringArray([rule.triggerName, ...(rule.aliases ?? [])]).sort((a, b) => b.length - a.length)
    const hit = findFirstTermHit(lines, terms)
    if (!hit) continue
    if (!seenTriggers.has(rule.triggerName)) {
      seenTriggers.add(rule.triggerName)
      detectedTriggers.push(rule.triggerName)
    }
    if (chapterNumber === undefined) continue
    const lastUsed = priorTriggerChapters?.[rule.triggerName] ?? priorTriggerChapters?.[rule.id] ?? rule.lastUsedChapter
    if (lastUsed === undefined || chapterNumber <= lastUsed) continue
    const interval = chapterNumber - lastUsed
    if (interval < rule.minIntervalChapters) {
      findings.push({
        ruleId: rule.id, kind: "cooldown", severity: "P0", lineNumber: hit.lineNumber,
        evidence: `trigger=${hit.term}; lastUsedChapter=${lastUsed}; currentChapter=${chapterNumber}; interval=${interval} < minInterval=${rule.minIntervalChapters}; snippet="${hit.snippet}"`,
        message: `冷却规则「${rule.name}」违例：「${hit.term}」上次于第 ${lastUsed} 章使用，第 ${chapterNumber} 章再次触发（间隔 ${interval} 章 < 最小冷却 ${rule.minIntervalChapters} 章）。`,
      })
    }
  }
}

function findAllowSpans(line: string, allowList: readonly string[]): Array<[number, number]> {
  const spans: Array<[number, number]> = []
  for (const allowed of allowList) {
    if (!allowed) continue
    let from = 0
    while (from < line.length) {
      const idx = line.indexOf(allowed, from)
      if (idx === -1) break
      spans.push([idx, idx + allowed.length])
      from = idx + allowed.length
    }
  }
  return spans
}

function findUnallowedIndex(line: string, term: string, allowSpans: readonly [number, number][]): number {
  let from = 0
  while (from < line.length) {
    const idx = line.indexOf(term, from)
    if (idx === -1) return -1
    if (!allowSpans.some(([s, e]) => idx >= s && idx + term.length <= e)) return idx
    from = idx + term.length
  }
  return -1
}

function scanProhibitionLine(
  rule: ChapterRangeProhibitionRule,
  line: string,
  lineNumber: number,
  allowList: readonly string[],
  allowLowerSet: ReadonlySet<string>,
  severity: InvariantSeverity,
  findings: InvariantFinding[],
): void {
  const allowSpans = findAllowSpans(line, allowList)
  for (const term of rule.forbiddenTerms) {
    if (!term || allowLowerSet.has(term.toLowerCase())) continue
    const idx = findUnallowedIndex(line, term, allowSpans)
    if (idx !== -1) {
      findings.push({
        ruleId: rule.id, kind: "chapter_prohibition", severity, lineNumber,
        evidence: `term="${term}"; snippet="${buildSnippet(line, idx, term.length)}"`,
        message: `分阶段禁词规则「${rule.name}」（第 ${rule.chapterRange[0]}-${rule.chapterRange[1]} 章）违例：第 ${lineNumber} 行命中禁词「${term}」。`,
      })
    }
  }
  if (!rule.forbidLatinLetters) return
  const seenLatin = new Set<string>()
  for (const m of line.matchAll(/[A-Za-z]+/g)) {
    const token = m[0]!
    const idx = m.index ?? 0
    const covered = allowSpans.some(([s, e]) => idx >= s && idx + token.length <= e)
    if (allowLowerSet.has(token.toLowerCase()) || covered || seenLatin.has(token)) continue
    seenLatin.add(token)
    findings.push({
      ruleId: rule.id, kind: "chapter_prohibition", severity, lineNumber,
      evidence: `latin="${token}"; snippet="${buildSnippet(line, idx, token.length)}"`,
      message: `分阶段禁词规则「${rule.name}」（第 ${rule.chapterRange[0]}-${rule.chapterRange[1]} 章）违例：第 ${lineNumber} 行出现禁止的拉丁字母「${token}」。`,
    })
  }
}

function updatePriorMonotonicMetrics(
  rules: readonly MonotonicBoundRule[],
  chapterNumber: number,
  lines: readonly string[],
  priorMetricValues: Record<string, number>,
): void {
  for (const rule of rules) {
    if (!rule.monotonic || !isChapterActive(chapterNumber, rule.activeChapters)) continue
    const hits = extractMetricOccurrences(lines, [rule.metricKey, ...(rule.aliases ?? [])], rule.unit)
    for (const hit of hits) {
      const prev = priorMetricValues[rule.metricKey]
      if (prev === undefined) {
        priorMetricValues[rule.metricKey] = hit.value
      } else if (rule.monotonic === "non_decreasing") {
        priorMetricValues[rule.metricKey] = Math.max(prev, hit.value)
      } else {
        priorMetricValues[rule.metricKey] = Math.min(prev, hit.value)
      }
    }
  }
}

function updatePriorCooldownTriggers(
  rules: readonly CooldownRule[],
  chapterNumber: number,
  lines: readonly string[],
  priorTriggerChapters: Record<string, number>,
): void {
  for (const rule of rules) {
    const terms = cleanStringArray([rule.triggerName, ...(rule.aliases ?? [])]).sort((a, b) => b.length - a.length)
    if (!findFirstTermHit(lines, terms)) continue
    const prev = priorTriggerChapters[rule.triggerName]
    priorTriggerChapters[rule.triggerName] = prev === undefined ? chapterNumber : Math.max(prev, chapterNumber)
  }
}

/**
 * 纯函数聚合前序正式章节的单调指标极值与冷却触发最近章号（Issue #109）。
 *
 * - `non_decreasing` 取前序全部提及的 `Math.max`，防止中段回落掩盖退化；
 * - `non_increasing` 取前序全部提及的 `Math.min`；
 * - `cooldownRules` 取前序触发章号与 `rule.lastUsedChapter`（严格 `< currentChapter`）的 `Math.max`。
 */
export function collectPriorInvariantHistory(
  priorChapters: ReadonlyArray<PriorChapterText>,
  config: DeclarativeInvariantsConfig,
  currentChapter?: number,
): PriorInvariantHistory {
  const priorMetricValues: Record<string, number> = {}
  const priorTriggerChapters: Record<string, number> = {}
  const monotonicRules = config.monotonicBoundRules.filter((r) => r.monotonic !== undefined)

  for (const rule of config.cooldownRules) {
    if (rule.lastUsedChapter === undefined) continue
    if (currentChapter !== undefined && rule.lastUsedChapter >= currentChapter) continue
    const prev = priorTriggerChapters[rule.triggerName]
    priorTriggerChapters[rule.triggerName] =
      prev === undefined ? rule.lastUsedChapter : Math.max(prev, rule.lastUsedChapter)
  }

  if (monotonicRules.length === 0 && config.cooldownRules.length === 0) {
    return { priorMetricValues, priorTriggerChapters }
  }

  const ordered = priorChapters
    .filter((ch) => Number.isFinite(ch.chapterNumber) && ch.chapterNumber >= 1 && (currentChapter === undefined || ch.chapterNumber < currentChapter))
    .sort((a, b) => a.chapterNumber - b.chapterNumber)

  for (const ch of ordered) {
    if (!ch.text) continue
    const lines = ch.text.split(/\r?\n/)
    if (monotonicRules.length > 0) {
      updatePriorMonotonicMetrics(monotonicRules, ch.chapterNumber, lines, priorMetricValues)
    }
    if (config.cooldownRules.length > 0) {
      updatePriorCooldownTriggers(config.cooldownRules, ch.chapterNumber, lines, priorTriggerChapters)
    }
  }

  return { priorMetricValues, priorTriggerChapters }
}

/** 100% 零 LLM 确定性评估入口：执行守恒、单调/上下界、冷却与分章节禁词四类不变量校验。 */
export function evaluateDeclarativeInvariants(input: EvaluateDeclarativeInvariantsInput): DeclarativeInvariantsReport {
  const normalizedChapter =
    typeof input.chapterNumber === "number" && Number.isFinite(input.chapterNumber) && input.chapterNumber >= 1
      ? Math.floor(input.chapterNumber)
      : undefined
  const cleanText = input.text ? input.text.replace(/^\uFEFF/, "") : ""
  const lines = cleanText ? cleanText.split(/\r?\n/) : []
  const lineScopes = computeLineSceneAndParaIndices(lines)
  const findings: InvariantFinding[] = []
  const extractedMetrics: Record<string, number> = {}
  const detectedTriggers: string[] = []
  for (const rule of input.config.conservationRules) {
    if (isChapterActive(normalizedChapter, rule.activeChapters)) {
      evaluateSingleConservationRule(rule, lines, lineScopes, findings, extractedMetrics)
    }
  }
  evaluateMonotonicBoundRules(input.config.monotonicBoundRules, normalizedChapter, lines, input.priorMetricValues, findings, extractedMetrics)
  evaluateCooldownRules(input.config.cooldownRules, normalizedChapter, lines, input.priorTriggerChapters, findings, detectedTriggers)
  if (normalizedChapter !== undefined) {
    for (const rule of input.config.chapterRangeProhibitions) {
      if (!isChapterActive(normalizedChapter, rule.chapterRange)) continue
      const allowList = rule.allowList ?? []
      const allowLowerSet = new Set(allowList.map((a) => a.toLowerCase()))
      const severity: InvariantSeverity = rule.severity ?? "P0"
      for (let i = 0; i < lines.length; i += 1) {
        scanProhibitionLine(rule, lines[i]!, i + 1, allowList, allowLowerSet, severity, findings)
      }
    }
  }
  findings.push(
    ...evaluateCommerceInvariants({
      ...(normalizedChapter !== undefined ? { chapterNumber: normalizedChapter } : {}),
      lines,
      lineScopes,
      config: input.config,
      ...(input.resourceLedger ? { resourceLedger: input.resourceLedger } : {}),
      parseNumber: parseChineseOrArabicNumber,
    }),
  )
  const blockingCount = findings.filter((f) => f.severity === "P0").length
  const warningCount = findings.filter((f) => f.severity === "P1").length
  return { passed: blockingCount === 0, blockingCount, warningCount, findings, extractedMetrics, detectedTriggers }
}
