// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * Canon 事实自动演化取代与矛盾仲裁引擎（Issue #117，100% 零 LLM）。
 *
 * 职责：
 * - 定义 7 大单值谓词族（location / rank / realm / balance / owner / alive_status / affiliation），
 *   提供中英文同义词归一（含遗留「状态」谓词启发式识别）；
 * - detectCanonContradictions：基于 `(subject, predicateFamily)` 互斥槽位扫描活跃事实，
 *   检出同槽冲突（mutex_slot_conflict）、未记录数值跳变异常（numeric_jump_anomaly）与
 *   死后活动矛盾（posthumous_activity）；
 * - planCanonAutoSupersede：高置信度跨章演化生成自动取代计划（dryRun 默认 true，不写盘；
 *   dryRun=false 时原子落盘 `.novel/facts.json`），低置信度/同章歧义/数值跳变/死后活动
 *   一律路由至 `reviewerArbitrationQueue`，绝不静默篡改。
 */

import { createDirectory, readFile, writeFileAtomic } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import { assertLeaseWritable } from "../control-plane/resource-leases"
import { withProjectLock } from "../novel-locks"
import { isDefaultMissingFileError } from "../projection-store"
import {
  emptyFactsFile,
  loadFactsFile,
  saveFactsFile,
  type FactRecord,
  type FactsFileShape,
} from "./facts-store"

export const FACTS_STORE_FILE = ".novel/facts.json"
export const DEFAULT_NUMERIC_JUMP_RATIO = 5
export const DEFAULT_MIN_AUTO_CONFIDENCE = 0.85

export const SINGLE_VALUE_PREDICATE_FAMILIES = [
  "location",
  "rank",
  "realm",
  "balance",
  "owner",
  "alive_status",
  "affiliation",
] as const

export type SingleValuePredicateFamily = (typeof SINGLE_VALUE_PREDICATE_FAMILIES)[number]

export type CanonContradictionKind =
  | "mutex_slot_conflict"
  | "numeric_jump_anomaly"
  | "posthumous_activity"

export type CanonContradictionSeverity = "high" | "medium" | "low"

export interface NumericDeltaInfo {
  olderNumeric: number
  newerNumeric: number
  ratio: number
}

export interface CanonContradiction {
  id: string
  kind: CanonContradictionKind
  severity: CanonContradictionSeverity
  subject: string
  predicateFamily: SingleValuePredicateFamily
  olderFactId: string
  newerFactId: string
  olderValue: string
  newerValue: string
  olderChapter: number
  newerChapter: number
  confidence: number
  reason: string
  numericDelta?: NumericDeltaInfo
}

export interface DetectCanonContradictionsOptions {
  subject?: string
  chapter?: number
  numericJumpRatio?: number
}

export interface DetectCanonContradictionsReport {
  projectPath: string
  totalFacts: number
  totalActiveFacts: number
  contradictions: CanonContradiction[]
  summaryByKind: Record<CanonContradictionKind, number>
}

export interface AutoSupersedeOp {
  oldFactId: string
  supersededBy: string
  subject: string
  predicateFamily: SingleValuePredicateFamily
  olderChapter: number
  newerChapter: number
  validUntilChapter: number
  invalidAtChapter: number
  olderValue: string
  newerValue: string
  confidence: number
  reason: string
}

export interface ReviewerArbitrationItem {
  contradictionId: string
  kind: CanonContradictionKind
  severity: CanonContradictionSeverity
  subject: string
  predicateFamily: SingleValuePredicateFamily
  olderFactId: string
  newerFactId: string
  olderValue: string
  newerValue: string
  olderChapter: number
  newerChapter: number
  confidence: number
  reason: string
  recommendedAction: string
}

export interface PlanCanonAutoSupersedeOptions {
  dryRun?: boolean
  minAutoConfidence?: number
  actor?: string
  subject?: string
  chapter?: number
  numericJumpRatio?: number
  leaseHolder?: string
  leaseEtag?: string
}

export interface PlanCanonAutoSupersedeResult {
  projectPath: string
  dryRun: boolean
  minAutoConfidence: number
  actor: string
  totalActiveFacts: number
  autoSupersedeOps: AutoSupersedeOp[]
  reviewerArbitrationQueue: ReviewerArbitrationItem[]
  appliedCount: number
  skippedCount: number
  remainingActiveFacts: number
}

interface PredicateClassification {
  family: SingleValuePredicateFamily
  inferredFromGeneric: boolean
}

const EXACT_PREDICATE_FAMILY_MAP: Readonly<Record<string, SingleValuePredicateFamily>> = {
  // location
  location: "location",
  loc: "location",
  place: "location",
  whereabouts: "location",
  residence: "location",
  所在地: "location",
  位于: "location",
  身处: "location",
  位置: "location",
  所在: "location",
  居住于: "location",
  身在: "location",
  藏身于: "location",
  驻扎于: "location",
  坐标: "location",
  // rank
  rank: "rank",
  title: "rank",
  position: "rank",
  office: "rank",
  post: "rank",
  官职: "rank",
  职位: "rank",
  官阶: "rank",
  品级: "rank",
  爵位: "rank",
  职务: "rank",
  头衔: "rank",
  军衔: "rank",
  // realm
  realm: "realm",
  cultivation: "realm",
  tier: "realm",
  level: "realm",
  stage: "realm",
  power_level: "realm",
  境界: "realm",
  修为: "realm",
  道行: "realm",
  功力: "realm",
  阶位: "realm",
  等级: "realm",
  实力: "realm",
  // balance
  balance: "balance",
  wealth: "balance",
  currency: "balance",
  funds: "balance",
  spirit_stones: "balance",
  silver: "balance",
  gold: "balance",
  money: "balance",
  余额: "balance",
  灵石: "balance",
  银两: "balance",
  钱财: "balance",
  存款: "balance",
  金币: "balance",
  资金: "balance",
  资产: "balance",
  积分: "balance",
  库存: "balance",
  人数: "balance",
  被困人数: "balance",
  // owner
  owner: "owner",
  holder: "owner",
  possessor: "owner",
  belongs_to: "owner",
  owned_by: "owner",
  持有者: "owner",
  归属: "owner",
  所有权: "owner",
  主人: "owner",
  属于: "owner",
  掌管者: "owner",
  // alive_status
  alive_status: "alive_status",
  vital_status: "alive_status",
  life_status: "alive_status",
  vitality: "alive_status",
  生死: "alive_status",
  存活: "alive_status",
  生命状态: "alive_status",
  生死状态: "alive_status",
  存亡: "alive_status",
  // affiliation
  affiliation: "affiliation",
  faction: "affiliation",
  sect: "affiliation",
  organization: "affiliation",
  guild: "affiliation",
  clan: "affiliation",
  membership: "affiliation",
  所属: "affiliation",
  门派: "affiliation",
  宗门: "affiliation",
  势力: "affiliation",
  阵营: "affiliation",
  组织: "affiliation",
  帮派: "affiliation",
  派系: "affiliation",
}

const SUBSTRING_PREDICATE_RULES: ReadonlyArray<{
  family: SingleValuePredicateFamily
  pattern: RegExp
}> = [
  { family: "alive_status", pattern: /生死|存活|生命状态|存亡|alive|vital|life_status/i },
  { family: "location", pattern: /所在地|位于|身处|位置|坐标|驻扎|藏身|location|whereabouts/i },
  { family: "realm", pattern: /境界|修为|道行|功力|阶位|realm|cultivation|power_level/i },
  { family: "rank", pattern: /官职|职位|官阶|品级|爵位|职务|rank|office|title/i },
  { family: "balance", pattern: /余额|灵石|银两|钱财|存款|金币|资金|库存|人数|balance|funds|wealth/i },
  { family: "owner", pattern: /持有者|归属|所有权|主人|owner|holder|belongs_to/i },
  { family: "affiliation", pattern: /所属|门派|宗门|势力|阵营|帮派|affiliation|faction|sect/i },
]

const DEATH_VALUE_RE =
  /死亡|身亡|阵亡|战死|陨落|已死|已故|逝世|去世|丧命|死去|气绝|毙命|伏诛|处决|\b(?:dead|deceased|killed|died|slain)\b/i

const RESURRECTION_VALUE_RE =
  /复活|重生|复生|起死回生|还魂|苏生|存活|在世|活着|\b(?:alive|resurrected|revived|living)\b/i

const GENERIC_STATUS_PREDICATES = new Set(["状态", "status", "state"])
// 仅对连续量纲的 balance 家族检测数值倍率跳变；realm（如“炼气一层→炼气九层”）属离散阶位，不按倍率判跳变（Issue #151）
const NUMERIC_FAMILIES = new Set<SingleValuePredicateFamily>(["balance"])
const NON_MISSING_IO_RE = /\b(EACCES|EPERM|EBUSY|EMFILE|ENFILE|EIO|EISDIR|ENOSPC|EROFS|INVALID_UTF8)\b/i

const CN_DIGITS: Readonly<Record<string, number>> = {
  零: 0,
  〇: 0,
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
}

const CN_SMALL_UNITS: Readonly<Record<string, number>> = {
  十: 10,
  百: 100,
  千: 1000,
}

function normalizeProjectRoot(projectPath: string): string {
  return normalizePath(projectPath).replace(/\/+$/, "")
}

export function factsStorePath(projectPath: string): string {
  return `${normalizeProjectRoot(projectPath)}/${FACTS_STORE_FILE}`
}

function factsStoreLockKey(projectPath: string): string {
  return `facts:${normalizeProjectRoot(projectPath)}`
}

function isMissingStoreError(err: unknown): boolean {
  if (isDefaultMissingFileError(err)) return true
  if (err instanceof SyntaxError) return false
  const msg = toErrorMessage(err)
  return /\bNotFound\b/.test(msg) && !NON_MISSING_IO_RE.test(msg)
}

async function readFactsStoreUnlocked(projectPath: string): Promise<FactsFileShape> {
  const filePath = factsStorePath(projectPath)
  let raw: string
  try {
    raw = await readFile(filePath)
  } catch (err) {
    if (isMissingStoreError(err)) {
      logger.info("auto-supersede-engine", "facts.json missing, returning empty store", {
        projectPath,
      })
      return emptyFactsFile()
    }
    const detail = toErrorMessage(err)
    logger.warn("auto-supersede-engine", "Failed to read facts.json (fail-closed)", {
      projectPath,
      error: detail,
    })
    throw new Error(`Failed to read ${FACTS_STORE_FILE}: ${detail}`)
  }
  if (!raw || !raw.trim()) {
    logger.warn("auto-supersede-engine", "Empty/truncated facts.json (fail-closed)", {
      projectPath,
    })
    throw new Error(`Corrupt ${FACTS_STORE_FILE}: file is empty`)
  }
  try {
    return loadFactsFile(raw.replace(/^\uFEFF/, ""), { strict: true })
  } catch (err) {
    const detail = toErrorMessage(err)
    logger.warn("auto-supersede-engine", "Corrupt facts.json (fail-closed)", {
      projectPath,
      error: detail,
    })
    throw new Error(`Corrupt ${FACTS_STORE_FILE}: ${detail}`)
  }
}

async function writeFactsStoreUnlocked(
  projectPath: string,
  state: FactsFileShape,
): Promise<void> {
  const root = normalizeProjectRoot(projectPath)
  await createDirectory(`${root}/.novel`)
  await writeFileAtomic(factsStorePath(projectPath), saveFactsFile(state))
}

/** 读取 `.novel/facts.json`（严格校验，损坏时 fail-closed 抛错）。 */
export async function loadFactsStore(projectPath: string): Promise<FactsFileShape> {
  return readFactsStoreUnlocked(projectPath)
}

/** 原子持久化 `.novel/facts.json`（受 `facts:<pp>` 项目锁保护）。 */
export async function saveFactsStore(
  projectPath: string,
  state: FactsFileShape,
): Promise<void> {
  await withProjectLock(factsStoreLockKey(projectPath), async () => {
    await writeFactsStoreUnlocked(projectPath, state)
  })
}

function classifyGenericStatusObject(objectValue: string): SingleValuePredicateFamily | null {
  const trimmed = objectValue.trim()
  if (!trimmed) return null
  if (DEATH_VALUE_RE.test(trimmed) || RESURRECTION_VALUE_RE.test(trimmed)) {
    return "alive_status"
  }
  if (/道行|境界|修为|炼气|筑基|金丹|元婴|化神|渡劫/.test(trimmed)) {
    return "realm"
  }
  if (/灵石|银两|金币|余额|人被困|人数/.test(trimmed)) {
    return "balance"
  }
  return null
}

function classifyPredicate(
  predicate: string,
  objectValue?: string,
): PredicateClassification | null {
  const trimmed = predicate.trim()
  if (!trimmed) return null
  const lowered = trimmed.toLowerCase()
  const exact = EXACT_PREDICATE_FAMILY_MAP[trimmed] ?? EXACT_PREDICATE_FAMILY_MAP[lowered]
  if (exact) {
    return { family: exact, inferredFromGeneric: false }
  }
  for (const rule of SUBSTRING_PREDICATE_RULES) {
    if (rule.pattern.test(trimmed)) {
      return { family: rule.family, inferredFromGeneric: false }
    }
  }
  if (GENERIC_STATUS_PREDICATES.has(lowered) && typeof objectValue === "string") {
    const inferred = classifyGenericStatusObject(objectValue)
    if (inferred) {
      return { family: inferred, inferredFromGeneric: true }
    }
  }
  return null
}

/** 将中英文谓词归一到 7 大单值谓词族（非单值谓词返回 null）。 */
export function normalizePredicateFamily(
  predicate: string,
  objectValue?: string,
): SingleValuePredicateFamily | null {
  return classifyPredicate(predicate, objectValue)?.family ?? null
}

function normalizeSubjectKey(subject: string): string {
  return subject.trim().toLowerCase()
}

function normalizeObjectValue(value: string): string {
  return value.trim().replace(/\s+/g, " ").toLowerCase()
}

function isFactActiveForScan(fact: FactRecord, chapter?: number): boolean {
  if (fact.expired_at !== undefined) return false
  if (chapter !== undefined) {
    if (fact.valid_at > chapter) return false
    return fact.invalid_at === undefined || fact.invalid_at > chapter
  }
  return fact.invalid_at === undefined && fact.supersededBy === undefined
}

function parseSmallChineseNumber(segment: string): number | null {
  let total = 0
  let current = 0
  let matched = false
  for (const ch of segment) {
    if (ch in CN_DIGITS) {
      current = CN_DIGITS[ch]!
      matched = true
    } else if (ch in CN_SMALL_UNITS) {
      const unit = CN_SMALL_UNITS[ch]!
      total += (current === 0 ? 1 : current) * unit
      current = 0
      matched = true
    }
  }
  total += current
  return matched ? total : null
}

function parseChineseNumericToken(token: string): number | null {
  let remaining = token
  let total = 0
  let matched = false
  const yiIdx = remaining.indexOf("亿")
  if (yiIdx !== -1) {
    const left = parseSmallChineseNumber(remaining.slice(0, yiIdx))
    if (left === null) return null
    total += left * 100_000_000
    remaining = remaining.slice(yiIdx + 1)
    matched = true
  }
  const wanIdx = remaining.indexOf("万")
  if (wanIdx !== -1) {
    const left = parseSmallChineseNumber(remaining.slice(0, wanIdx))
    if (left === null) return null
    total += left * 10_000
    remaining = remaining.slice(wanIdx + 1)
    matched = true
  }
  if (remaining.length > 0) {
    const tail = parseSmallChineseNumber(remaining)
    if (tail !== null) {
      total += tail
      matched = true
    }
  }
  return matched ? total : null
}

/** 从事实客体文本中提取数值（支持千分位阿拉伯数字与中文万/亿量级）。 */
export function extractNumericValue(text: string): number | null {
  const cleaned = text.trim()
  if (!cleaned) return null
  const arabicMatch = cleaned.match(/(-?\d{1,3}(?:,\d{3})+|-?\d+(?:\.\d+)?)\s*(亿|万|千|百)?/)
  if (arabicMatch) {
    const base = Number(arabicMatch[1]!.replace(/,/g, ""))
    if (!Number.isFinite(base)) return null
    const unit = arabicMatch[2]
    const scale = unit === "亿" ? 1e8 : unit === "万" ? 1e4 : unit === "千" ? 1e3 : unit === "百" ? 1e2 : 1
    return base * scale
  }
  const cnMatch = cleaned.match(/(?:[零〇一二三四五六七八九十百千万亿]|两(?=[百千万亿]))+/)
  if (cnMatch) {
    return parseChineseNumericToken(cnMatch[0]!)
  }
  return null
}

function computePairConfidence(
  older: FactRecord,
  newer: FactRecord,
  inferredFromGeneric: boolean,
): number {
  const olderConf = typeof older.confidence === "number" && Number.isFinite(older.confidence) ? older.confidence : 0.92
  const newerConf = typeof newer.confidence === "number" && Number.isFinite(newer.confidence) ? newer.confidence : 0.92
  const rawBase = Math.max(0, Math.min(1, Math.min(olderConf, newerConf)))
  const adjusted = inferredFromGeneric ? rawBase * 0.95 : rawBase
  if (newer.valid_at <= older.valid_at) {
    return Number(Math.min(adjusted, 0.55).toFixed(4))
  }
  return Number(adjusted.toFixed(4))
}

function sortFactsChronologically(facts: readonly FactRecord[]): FactRecord[] {
  return [...facts].sort((a, b) => {
    if (a.valid_at !== b.valid_at) return a.valid_at - b.valid_at
    return a.id.localeCompare(b.id)
  })
}

function evaluateNumericJump(
  older: FactRecord,
  newer: FactRecord,
  family: SingleValuePredicateFamily,
  jumpRatioThreshold: number,
): NumericDeltaInfo | null {
  if (!NUMERIC_FAMILIES.has(family)) return null
  if (newer.valid_at <= older.valid_at) return null
  const olderNum = extractNumericValue(older.object)
  const newerNum = extractNumericValue(newer.object)
  if (olderNum === null || newerNum === null) return null
  if (olderNum === newerNum) return null
  if (olderNum > 0 && newerNum > 0) {
    const ratio = Number(Math.max(newerNum / olderNum, olderNum / newerNum).toFixed(4))
    return ratio >= jumpRatioThreshold ? { olderNumeric: olderNum, newerNumeric: newerNum, ratio } : null
  }
  if (olderNum === 0 && Math.abs(newerNum) >= jumpRatioThreshold * 100) {
    return { olderNumeric: olderNum, newerNumeric: newerNum, ratio: Math.abs(newerNum) }
  }
  return null
}

function detectSlotContradictions(
  subjectLabel: string,
  family: SingleValuePredicateFamily,
  entries: ReadonlyArray<{ fact: FactRecord; inferredFromGeneric: boolean }>,
  jumpRatioThreshold: number,
  out: CanonContradiction[],
): void {
  const sorted = [...entries].sort((a, b) => {
    if (a.fact.valid_at !== b.fact.valid_at) return a.fact.valid_at - b.fact.valid_at
    return a.fact.id.localeCompare(b.fact.id)
  })
  for (let i = 0; i < sorted.length - 1; i += 1) {
    const olderEntry = sorted[i]!
    const older = olderEntry.fact
    const olderNorm = normalizeObjectValue(older.object)
    let nextDistinctIdx = -1
    for (let j = i + 1; j < sorted.length; j += 1) {
      if (normalizeObjectValue(sorted[j]!.fact.object) !== olderNorm) {
        nextDistinctIdx = j
        break
      }
    }
    if (nextDistinctIdx === -1) {
      continue
    }
    const newerEntry = sorted[nextDistinctIdx]!
    const newer = newerEntry.fact
    const inferred = olderEntry.inferredFromGeneric || newerEntry.inferredFromGeneric
    const confidence = computePairConfidence(older, newer, inferred)
    const sameChapter = older.valid_at === newer.valid_at
    const jumpInfo =
      nextDistinctIdx === i + 1
        ? evaluateNumericJump(older, newer, family, jumpRatioThreshold)
        : null

    out.push({
      id: `mutex:${older.id}->${newer.id}`,
      kind: "mutex_slot_conflict",
      severity: sameChapter ? "high" : "medium",
      subject: subjectLabel,
      predicateFamily: family,
      olderFactId: older.id,
      newerFactId: newer.id,
      olderValue: older.object,
      newerValue: newer.object,
      olderChapter: older.valid_at,
      newerChapter: newer.valid_at,
      confidence,
      reason: sameChapter
        ? `第 ${older.valid_at} 章内互斥槽位 (${subjectLabel}, ${family}) 同时存在不同活跃值「${older.object}」与「${newer.object}」`
        : `互斥槽位 (${subjectLabel}, ${family}) 在第 ${older.valid_at} 章「${older.object}」与第 ${newer.valid_at} 章「${newer.object}」同时处于活跃态`,
    })

    if (jumpInfo) {
      out.push({
        id: `jump:${older.id}->${newer.id}`,
        kind: "numeric_jump_anomaly",
        severity: jumpInfo.ratio >= jumpRatioThreshold * 2 ? "high" : "medium",
        subject: subjectLabel,
        predicateFamily: family,
        olderFactId: older.id,
        newerFactId: newer.id,
        olderValue: older.object,
        newerValue: newer.object,
        olderChapter: older.valid_at,
        newerChapter: newer.valid_at,
        confidence: Number(Math.min(confidence, 0.65).toFixed(4)),
        reason: `互斥槽位 (${subjectLabel}, ${family}) 数值从 ${jumpInfo.olderNumeric}（第 ${older.valid_at} 章）跳变至 ${jumpInfo.newerNumeric}（第 ${newer.valid_at} 章），倍率 ${jumpInfo.ratio}x 超过阈值 ${jumpRatioThreshold}x`,
        numericDelta: jumpInfo,
      })
    }
  }
}

function isDeathFact(fact: FactRecord): boolean {
  const cls = classifyPredicate(fact.predicate, fact.object)
  if (cls?.family !== "alive_status") return false
  return DEATH_VALUE_RE.test(fact.object) && !RESURRECTION_VALUE_RE.test(fact.object)
}

function isResurrectionFact(fact: FactRecord): boolean {
  const cls = classifyPredicate(fact.predicate, fact.object)
  if (cls?.family !== "alive_status") return false
  return RESURRECTION_VALUE_RE.test(fact.object) && !DEATH_VALUE_RE.test(fact.object)
}

function detectPosthumousActivity(
  subjectLabel: string,
  subjectFacts: readonly FactRecord[],
  out: CanonContradiction[],
): void {
  const sorted = sortFactsChronologically(subjectFacts)
  const deathFact = sorted.find(isDeathFact)
  if (!deathFact) return

  const resurrectionFact = sorted.find(
    (f) => f.valid_at > deathFact.valid_at && isResurrectionFact(f),
  )
  const resurrectionChapter = resurrectionFact?.valid_at

  for (const fact of sorted) {
    if (fact.id === deathFact.id || fact.valid_at <= deathFact.valid_at) continue
    if (resurrectionChapter !== undefined && fact.valid_at >= resurrectionChapter) continue
    if (isDeathFact(fact) || isResurrectionFact(fact)) continue
    if (fact.object.startsWith("已失去:") || fact.object.startsWith("已脱离:")) continue

    const family = normalizePredicateFamily(fact.predicate, fact.object) ?? "location"
    out.push({
      id: `posthumous:${deathFact.id}->${fact.id}`,
      kind: "posthumous_activity",
      severity: "high",
      subject: subjectLabel,
      predicateFamily: family,
      olderFactId: deathFact.id,
      newerFactId: fact.id,
      olderValue: deathFact.object,
      newerValue: `${fact.predicate}:${fact.object}`,
      olderChapter: deathFact.valid_at,
      newerChapter: fact.valid_at,
      confidence: 0.6,
      reason: `角色「${subjectLabel}」已于第 ${deathFact.valid_at} 章记录为「${deathFact.object}」，但第 ${fact.valid_at} 章仍持有活跃事实「${fact.predicate}=${fact.object}」`,
    })
  }
}

function evaluateFactsContradictions(
  projectPath: string,
  state: FactsFileShape,
  options?: DetectCanonContradictionsOptions,
): DetectCanonContradictionsReport {
  const subjectFilter = options?.subject?.trim()
    ? normalizeSubjectKey(options.subject)
    : undefined
  const chapter = options?.chapter
  const jumpRatio =
    typeof options?.numericJumpRatio === "number" &&
    Number.isFinite(options.numericJumpRatio) &&
    options.numericJumpRatio > 1
      ? options.numericJumpRatio
      : DEFAULT_NUMERIC_JUMP_RATIO

  const activeFacts = state.facts.filter((fact) => {
    if (!isFactActiveForScan(fact, chapter)) return false
    if (subjectFilter && normalizeSubjectKey(fact.subject) !== subjectFilter) return false
    return true
  })

  const slotMap = new Map<
    string,
    {
      subjectLabel: string
      family: SingleValuePredicateFamily
      entries: Array<{ fact: FactRecord; inferredFromGeneric: boolean }>
    }
  >()
  const bySubject = new Map<string, { subjectLabel: string; facts: FactRecord[] }>()

  for (const fact of activeFacts) {
    const subjKey = normalizeSubjectKey(fact.subject)
    let subjGroup = bySubject.get(subjKey)
    if (!subjGroup) {
      subjGroup = { subjectLabel: fact.subject, facts: [] }
      bySubject.set(subjKey, subjGroup)
    }
    subjGroup.facts.push(fact)

    const cls = classifyPredicate(fact.predicate, fact.object)
    if (!cls) continue
    const slotKey = `${subjKey}::${cls.family}`
    let slot = slotMap.get(slotKey)
    if (!slot) {
      slot = { subjectLabel: fact.subject, family: cls.family, entries: [] }
      slotMap.set(slotKey, slot)
    }
    slot.entries.push({ fact, inferredFromGeneric: cls.inferredFromGeneric })
  }

  const contradictions: CanonContradiction[] = []
  for (const slot of slotMap.values()) {
    if (slot.entries.length >= 2) {
      detectSlotContradictions(slot.subjectLabel, slot.family, slot.entries, jumpRatio, contradictions)
    }
  }
  for (const group of bySubject.values()) {
    detectPosthumousActivity(group.subjectLabel, group.facts, contradictions)
  }

  const summaryByKind: Record<CanonContradictionKind, number> = {
    mutex_slot_conflict: 0,
    numeric_jump_anomaly: 0,
    posthumous_activity: 0,
  }
  for (const item of contradictions) {
    summaryByKind[item.kind] += 1
  }

  return {
    projectPath,
    totalFacts: state.facts.length,
    totalActiveFacts: activeFacts.length,
    contradictions,
    summaryByKind,
  }
}

/** 扫描 `.novel/facts.json` 中活跃事实的同槽矛盾、数值跳变与死后活动异常。 */
export async function detectCanonContradictions(
  projectPath: string,
  options?: DetectCanonContradictionsOptions,
): Promise<DetectCanonContradictionsReport> {
  const state = await loadFactsStore(projectPath)
  return evaluateFactsContradictions(projectPath, state, options)
}

function buildPlanFromReport(
  report: DetectCanonContradictionsReport,
  minAutoConfidence: number,
): {
  autoSupersedeOps: AutoSupersedeOp[]
  reviewerArbitrationQueue: ReviewerArbitrationItem[]
  skippedCount: number
} {
  const jumpPairs = new Set<string>()
  for (const item of report.contradictions) {
    if (item.kind === "numeric_jump_anomaly") {
      jumpPairs.add(`${item.olderFactId}->${item.newerFactId}`)
    }
  }

  const autoSupersedeOps: AutoSupersedeOp[] = []
  const reviewerArbitrationQueue: ReviewerArbitrationItem[] = []
  const plannedOldFactIds = new Set<string>()
  let skippedCount = 0

  for (const item of report.contradictions) {
    const pairKey = `${item.olderFactId}->${item.newerFactId}`
    const eligibleForAuto =
      item.kind === "mutex_slot_conflict" &&
      item.newerChapter > item.olderChapter &&
      item.confidence >= minAutoConfidence &&
      !jumpPairs.has(pairKey)

    if (eligibleForAuto) {
      if (plannedOldFactIds.has(item.olderFactId)) {
        skippedCount += 1
        continue
      }
      plannedOldFactIds.add(item.olderFactId)
      autoSupersedeOps.push({
        oldFactId: item.olderFactId,
        supersededBy: item.newerFactId,
        subject: item.subject,
        predicateFamily: item.predicateFamily,
        olderChapter: item.olderChapter,
        newerChapter: item.newerChapter,
        validUntilChapter: Math.max(1, item.newerChapter - 1),
        invalidAtChapter: item.newerChapter,
        olderValue: item.olderValue,
        newerValue: item.newerValue,
        confidence: item.confidence,
        reason: item.reason,
      })
      continue
    }

    if (item.kind === "mutex_slot_conflict" && jumpPairs.has(pairKey)) {
      // 同对事实已有 numeric_jump_anomaly 入队仲裁，避免重复噪音项
      skippedCount += 1
      continue
    }

    reviewerArbitrationQueue.push({
      contradictionId: item.id,
      kind: item.kind,
      severity: item.severity,
      subject: item.subject,
      predicateFamily: item.predicateFamily,
      olderFactId: item.olderFactId,
      newerFactId: item.newerFactId,
      olderValue: item.olderValue,
      newerValue: item.newerValue,
      olderChapter: item.olderChapter,
      newerChapter: item.newerChapter,
      confidence: item.confidence,
      reason: item.reason,
      recommendedAction: recommendArbitrationAction(item),
    })
  }

  return { autoSupersedeOps, reviewerArbitrationQueue, skippedCount }
}

function recommendArbitrationAction(item: CanonContradiction): string {
  if (item.kind === "posthumous_activity") {
    return "请 Reviewer 核实该角色是否已复活、属回忆片段，或修正错误正文/死亡记录"
  }
  if (item.kind === "numeric_jump_anomaly") {
    return "请 Reviewer 核查是否存在遗漏的收支/突破事件，确认无误后再人工封顶旧值"
  }
  if (item.olderChapter === item.newerChapter) {
    return "同章内存在互斥双值，请 Reviewer 确认先后顺序或删除误抽取事实"
  }
  return "置信度低于自动取代阈值，请 Reviewer 确认后执行人工取代"
}

function applyAutoSupersedeOpsToState(
  state: FactsFileShape,
  ops: readonly AutoSupersedeOp[],
): { nextState: FactsFileShape; appliedCount: number } {
  if (ops.length === 0) {
    return { nextState: state, appliedCount: 0 }
  }
  const opByOldId = new Map<string, AutoSupersedeOp>()
  const supersededListByNewId = new Map<string, string[]>()
  for (const op of ops) {
    opByOldId.set(op.oldFactId, op)
    const list = supersededListByNewId.get(op.supersededBy) ?? []
    list.push(op.oldFactId)
    supersededListByNewId.set(op.supersededBy, list)
  }

  let appliedCount = 0
  const nextFacts = state.facts.map((fact) => {
    let updated = fact
    const closeOp = opByOldId.get(fact.id)
    if (closeOp && fact.invalid_at === undefined && fact.expired_at === undefined) {
      appliedCount += 1
      updated = {
        ...updated,
        invalid_at: closeOp.invalidAtChapter,
        supersededBy: closeOp.supersededBy,
      }
    }
    const adds = supersededListByNewId.get(fact.id)
    if (adds && adds.length > 0) {
      const merged = [...new Set([...(updated.supersedes ?? []), ...adds])]
      updated = { ...updated, supersedes: merged }
    }
    return updated
  })

  return {
    nextState: appliedCount > 0 ? { ...state, facts: nextFacts } : state,
    appliedCount,
  }
}

/**
 * 规划（并按需执行）Canon 活跃事实自动演化取代。
 * - 默认 `dryRun: true`：仅预览取代操作与 Reviewer 仲裁队列，不写盘；
 * - `dryRun: false`：在项目锁内重新严格读盘并原子写回 `.novel/facts.json`，仅封顶高置信度跨章旧事实。
 */
export async function planCanonAutoSupersede(
  projectPath: string,
  options?: PlanCanonAutoSupersedeOptions,
): Promise<PlanCanonAutoSupersedeResult> {
  const dryRun = options?.dryRun !== false
  const minAutoConfidence =
    typeof options?.minAutoConfidence === "number" &&
    Number.isFinite(options.minAutoConfidence) &&
    options.minAutoConfidence >= 0 &&
    options.minAutoConfidence <= 1
      ? options.minAutoConfidence
      : DEFAULT_MIN_AUTO_CONFIDENCE
  const actor = options?.actor?.trim() || "canon-auto-supersede"

  const runPlan = (state: FactsFileShape) => {
    const report = evaluateFactsContradictions(projectPath, state, {
      subject: options?.subject,
      chapter: options?.chapter,
      numericJumpRatio: options?.numericJumpRatio,
    })
    const plan = buildPlanFromReport(report, minAutoConfidence)
    return { report, plan }
  }

  if (dryRun) {
    const state = await loadFactsStore(projectPath)
    const { report, plan } = runPlan(state)
    return {
      projectPath,
      dryRun: true,
      minAutoConfidence,
      actor,
      totalActiveFacts: report.totalActiveFacts,
      autoSupersedeOps: plan.autoSupersedeOps,
      reviewerArbitrationQueue: plan.reviewerArbitrationQueue,
      appliedCount: 0,
      skippedCount: plan.skippedCount,
      remainingActiveFacts: Math.max(0, report.totalActiveFacts - plan.autoSupersedeOps.length),
    }
  }

  return withProjectLock(factsStoreLockKey(projectPath), async () => {
    const leaseHolder = options?.leaseHolder?.trim() || options?.actor?.trim() || undefined
    const leaseEtag = options?.leaseEtag?.trim() || undefined
    const leaseCheck = await assertLeaseWritable(projectPath, {
      resource: "canon",
      ...(leaseHolder ? { holder: leaseHolder } : {}),
      ...(leaseEtag ? { etag: leaseEtag } : {}),
    })
    if (!leaseCheck.ok) {
      throw new Error(
        `LEASE_CONFLICT: Canon 资源 ${leaseCheck.resource} 已被 ${leaseCheck.activeLease.holder} 持有（expiresAt=${leaseCheck.activeLease.expiresAt}），请先获取或释放租约`,
      )
    }
    const state = await readFactsStoreUnlocked(projectPath)
    const { report, plan } = runPlan(state)
    const { nextState, appliedCount } = applyAutoSupersedeOpsToState(state, plan.autoSupersedeOps)
    if (appliedCount > 0) {
      await writeFactsStoreUnlocked(projectPath, nextState)
      logger.info("auto-supersede-engine", "Applied canon auto-supersede ops", {
        projectPath,
        actor,
        appliedCount,
        queuedForArbitration: plan.reviewerArbitrationQueue.length,
      })
    }
    return {
      projectPath,
      dryRun: false,
      minAutoConfidence,
      actor,
      totalActiveFacts: report.totalActiveFacts,
      autoSupersedeOps: plan.autoSupersedeOps,
      reviewerArbitrationQueue: plan.reviewerArbitrationQueue,
      appliedCount,
      skippedCount: plan.skippedCount,
      remainingActiveFacts: Math.max(0, report.totalActiveFacts - appliedCount),
    }
  })
}
