// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 信息差 / 保密锁与戏剧反讽张力看板引擎（Issue #101，`.novel/secrecy-locks.json`）。
 *
 * 100% 零 LLM 场景级共现扫描器：
 * - splitDraftIntoScenes：按场景分隔符（*** / --- / === / 双空行）切分场景并保留精确 1-based 行号
 * - evaluateSecrecyLocks：在每个场景的相邻段落窗口内检测禁知见证人与秘密触发词共现，
 *   输出带行号/摘录/复核标记的疑似泄密条目，并计算读者戏剧反讽张力看板（tensionBoard）。
 */

import { createDirectory, readFile, writeFileAtomic } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import { withProjectLock } from "../novel-locks"
import { isDefaultMissingFileError } from "../projection-store"

export const SECRECY_LOCKS_SCHEMA_VERSION = 1 as const
export const SECRECY_LOCKS_FILE = ".novel/secrecy-locks.json"
export const DEFAULT_TENSION_THRESHOLD_CHAPTERS = 20

/** 同一场景内用于界定共现邻近段落的最大非空行跨度。 */
const MAX_SCENE_PARAGRAPH_DISTANCE = 4

/** 同一场景内见证人与触发词共现的最大字符跨度（防止长段跨数千字误报，Issue #216-3）。 */
const MAX_SCENE_CHAR_DISTANCE = 600

/** 显式场景分隔符行（*** / ＊＊＊ / --- / === / —— / ••• / * * * / # Markdown 标题分隔）。 */
const SCENE_DIVIDER_RE =
  /^\s*(?:[*＊]{3,}|-{3,}|={3,}|—{2,}|[·•]{3,}|(?:[*＊]\s+){2,}[*＊]|#{1,6}(?:\s+.*)?)\s*$/

/** 合法 `SecrecyLockRule` 键名集合与常见拼写错误提示映射（Issue #216-3）。 */
const KNOWN_SECRECY_LOCK_RULE_KEYS = new Set([
  "secretId",
  "title",
  "description",
  "holders",
  "forbiddenWitnesses",
  "triggerLexemes",
  "unlockCondition",
  "plantedChapter",
  "unlockedAtChapter",
  "status",
  "witnessAliases",
])

const KNOWN_SECRECY_STORE_ROOT_KEYS = new Set([
  "schemaVersion",
  "locks",
  "updatedAt",
  "warnings",
])

const SECRECY_STORE_ROOT_KEY_SUGGESTIONS: Readonly<Record<string, string>> = {
  rules: "locks",
  secrets: "locks",
  secrecyLocks: "locks",
  secrecy_locks: "locks",
  schema_version: "schemaVersion",
  updated_at: "updatedAt",
}

const SECRECY_LOCK_KEY_SUGGESTIONS: Readonly<Record<string, string>> = {
  id: "secretId",
  secret_id: "secretId",
  lockId: "secretId",
  lock_id: "secretId",
  unlockedChapter: "unlockedAtChapter",
  unlockChapter: "unlockedAtChapter",
  unlock_chapter: "unlockedAtChapter",
  unlocked_chapter: "unlockedAtChapter",
  unlocked_at_chapter: "unlockedAtChapter",
  plantedAtChapter: "plantedChapter",
  plantChapter: "plantedChapter",
  planted_chapter: "plantedChapter",
  planted_at_chapter: "plantedChapter",
  witnesses: "forbiddenWitnesses",
  forbidden_witnesses: "forbiddenWitnesses",
  lexemes: "triggerLexemes",
  triggers: "triggerLexemes",
  keywords: "triggerLexemes",
  trigger_lexemes: "triggerLexemes",
  unlock_condition: "unlockCondition",
  aliases: "witnessAliases",
  witness_aliases: "witnessAliases",
  secret_title: "title",
}

const YAML_FRONTMATTER_MAX_LINES = 120
const YAML_KEY_LINE_RE = /^\s*[A-Za-z0-9_.-]+\s*:/
const YAML_BODY_LINE_RE = /^(?:\s*$|\s*#|\s*-\s|\s{2,}\S|\s*[A-Za-z0-9_.-]+\s*:)/

const WITNESS_NEGATION_PREFIX_RE =
  /(?:绝不|决不|不能|不可|切莫|万不可|切忌|千万别|务必别|别|不要|不愿|不敢|未曾|绝不愿|千万不要)[^，,。！？；;\n]{0,6}(?:让|叫|使|告诉|告知|透露给|泄露给|被)[^，,。！？；;\n]{0,2}$/u
const WITNESS_CONCEAL_PREFIX_RE =
  /(?:瞒着|隐瞒|避开|避过|防着|背着|趁|别被|不被|免得被)[^，,。！？；;\n]{0,2}$/u
const WITNESS_ABSENT_OR_UNAWARE_SUFFIX_RE =
  /^[^，,。！？；;\n]{0,4}(?:尚不知|并不知|还不知|毫不知情|浑然不知|一无所知|未曾察觉|并未察觉|不在场|早已离开|尚未赶到|已经离开|并不在|没在场|未在场|得知|知道|知晓|察觉|发现|听到|听见|看到|看见)/u

const INNER_THOUGHT_OR_FLASHBACK_CUE_RE =
  /(?:心中暗道|心底暗道|暗自思忖|暗自心惊|暗自庆幸|暗自盘算|暗想|心想|心里想|心中默念|心底默念|默念|腹诽|心念一动|暗忖|暗道|脑海中闪过|脑海里浮现|心中盘算|心里盘算|自忖|暗中盘算|心里嘀咕|心中嘀咕|回想起|回忆起|想起当年|想起昔日|思绪回到|往事浮现|记忆中|昔日里|多年前|前世记忆)/u
const SPOKEN_DIALOGUE_QUOTE_RE = /[“「『][^”」』]*[”」』]/gu
const SPOKEN_UTTERANCE_CUE_RE = /(?:脱口而出|开口道|说道|喊道|叫道|低声道|沉声道|大声道|问道|答道|喝道|冷声道|笑道)/u

const UNLOCK_CHAPTER_REF_RE = /(?:第\s*(\d+)\s*章|(\d+)\s*章|ch(?:apter)?\s*#?(\d+))/giu
const REVEAL_EVENT_CUE_RE =
  /(?:揭晓|揭露|真相大白|坦白|公开|曝光|知晓真相|得知真相|识破|拆穿|水落石出|解锁|和盘托出)/u

export type SecrecyLockSchemaWarningCode =
  | "UNKNOWN_LOCK_FIELD"
  | "MISSING_REQUIRED_FIELD"
  | "INVALID_FIELD_TYPE"
  | "UNKNOWN_ROOT_FIELD"

export interface SecrecyLockSchemaWarning {
  code: SecrecyLockSchemaWarningCode
  secretId: string
  field: string
  suggestedField?: string
  message: string
}

export type SecrecyLockStatus = "active" | "unlocked" | "retired"

export interface SecrecyLockRule {
  secretId: string
  title?: string
  description?: string
  holders: string[]
  forbiddenWitnesses: string[]
  triggerLexemes: string[]
  unlockCondition?: string
  plantedChapter?: number
  unlockedAtChapter?: number
  status?: SecrecyLockStatus
  witnessAliases?: Record<string, string[]>
}

export interface SecrecyLocksStore {
  schemaVersion: 1
  locks: SecrecyLockRule[]
  updatedAt: string
  warnings?: SecrecyLockSchemaWarning[]
}

export interface DraftSceneLine {
  lineNumber: number
  text: string
}

export interface DraftScene {
  sceneIndex: number
  startLine: number
  endLine: number
  text: string
  lines: DraftSceneLine[]
}

export interface SecrecyLeakFinding {
  secretId: string
  title?: string
  severity: "P0" | "P1"
  witness: string
  matchedWitnessTerm: string
  matchedLexeme: string
  sceneIndex: number
  lineNumber: number
  excerpt: string
  message: string
  requiresReviewerConfirmation: true
}

export interface DramaticIronyTensionItem {
  secretId: string
  title: string
  plantedChapter: number
  heldChapters: number
  readyToDetonate: boolean
  holders: string[]
  forbiddenWitnesses: string[]
  unlockCondition?: string
  suggestion: string
}

export interface EvaluateSecrecyLocksInput {
  chapterNumber: number
  text: string
  store: SecrecyLocksStore
  tensionThresholdChapters?: number
}

export interface SecrecyLockAuditReport {
  passed: boolean
  leakCount: number
  findings: SecrecyLeakFinding[]
  tensionBoard: DramaticIronyTensionItem[]
  activeLockCount: number
  warnings?: SecrecyLockSchemaWarning[]
}

export interface SecrecyLockUnlockForeshadowingRef {
  id: string
  name: string
  status: string
  resolvedChapter?: number
  description?: string
  notes?: string
}

export interface SecrecyLockUnlockHint {
  secretId: string
  title: string
  plantedChapter?: number
  unlockCondition?: string
  reasons: string[]
  matchedForeshadowingIds: string[]
  suggestedUnlockedAtChapter: number
  suggestion: string
}

export interface SuggestSecrecyLockUnlocksInput {
  store: SecrecyLocksStore
  currentChapter: number
  foreshadowings?: readonly SecrecyLockUnlockForeshadowingRef[]
  chapterEvents?: readonly string[]
  chapterSummary?: string
  tensionThresholdChapters?: number
}

export function createEmptySecrecyLocksStore(now = ""): SecrecyLocksStore {
  return {
    schemaVersion: SECRECY_LOCKS_SCHEMA_VERSION,
    locks: [],
    updatedAt: now,
  }
}

export function secrecyLocksFilePath(projectPath: string): string {
  const pp = normalizePath(projectPath).replace(/\/+$/, "")
  return `${pp}/${SECRECY_LOCKS_FILE}`
}

function secrecyLocksLockKey(projectPath: string): string {
  const pp = normalizePath(projectPath).replace(/\/+$/, "")
  return `secrecy-locks:${pp}`
}

function cleanStringList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== "string") continue
    const trimmed = item.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

function normalizeWitnessAliases(raw: unknown): Record<string, string[]> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined
  const out: Record<string, string[]> = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const cleanKey = key.trim()
    if (!cleanKey) continue
    const list = cleanStringList(value).filter((a) => a !== cleanKey)
    if (list.length > 0) out[cleanKey] = list
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function parsePositiveInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined
  const floored = Math.floor(value)
  return floored >= 1 ? floored : undefined
}

function asOptStr(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined
  const t = raw.trim()
  return t.length > 0 ? t : undefined
}

function normalizeLockStatus(raw: unknown): SecrecyLockStatus | undefined {
  if (raw === "active" || raw === "unlocked" || raw === "retired") return raw
  return undefined
}

function collectUnknownLockFieldWarnings(
  record: Record<string, unknown>,
  secretId: string,
  warnings?: SecrecyLockSchemaWarning[],
): void {
  for (const key of Object.keys(record)) {
    if (KNOWN_SECRECY_LOCK_RULE_KEYS.has(key)) continue
    const suggestedField = SECRECY_LOCK_KEY_SUGGESTIONS[key]
    const hint = suggestedField ? `（是否意指 "${suggestedField}"？）` : ""
    const message = `secrecy-locks 规则 "${secretId}" 包含未知字段 "${key}"${hint}，已忽略该键`
    logger.warn("secrecy-locks", message, { secretId, field: key, ...(suggestedField ? { suggestedField } : {}) })
    warnings?.push({
      code: "UNKNOWN_LOCK_FIELD",
      secretId,
      field: key,
      ...(suggestedField ? { suggestedField } : {}),
      message,
    })
  }
}

function collectInvalidLockFieldTypeWarnings(
  record: Record<string, unknown>,
  secretId: string,
  warnings?: SecrecyLockSchemaWarning[],
): void {
  if (!warnings) return
  for (const chKey of ["plantedChapter", "unlockedAtChapter"] as const) {
    const val = record[chKey]
    if (val !== undefined && val !== null && parsePositiveInt(val) === undefined) {
      const message = `secrecy-locks 规则 "${secretId}" 字段 "${chKey}" 类型/取值非法（需为 >= 1 的正整数），已忽略该值`
      logger.warn("secrecy-locks", message, { secretId, field: chKey })
      warnings.push({ code: "INVALID_FIELD_TYPE", secretId, field: chKey, message })
    }
  }
  if (
    record.status !== undefined
    && record.status !== null
    && normalizeLockStatus(record.status) === undefined
  ) {
    const message = `secrecy-locks 规则 "${secretId}" 字段 "status" 非法（仅支持 active | unlocked | retired），已忽略`
    logger.warn("secrecy-locks", message, { secretId, field: "status" })
    warnings.push({ code: "INVALID_FIELD_TYPE", secretId, field: "status", message })
  }
  for (const listKey of ["holders", "forbiddenWitnesses", "triggerLexemes"] as const) {
    const val = record[listKey]
    if (val !== undefined && !Array.isArray(val)) {
      const message = `secrecy-locks 规则 "${secretId}" 字段 "${listKey}" 必须为字符串数组`
      logger.warn("secrecy-locks", message, { secretId, field: listKey })
      warnings.push({ code: "INVALID_FIELD_TYPE", secretId, field: listKey, message })
    }
  }
}

function normalizeSecrecyLockRule(
  raw: unknown,
  warnings?: SecrecyLockSchemaWarning[],
  index?: number,
): SecrecyLockRule | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    if (warnings && index !== undefined) {
      warnings.push({
        code: "INVALID_FIELD_TYPE",
        secretId: `locks[${index}]`,
        field: `locks[${index}]`,
        message: `secrecy-locks 条目 locks[${index}] 必须为对象`,
      })
    }
    return null
  }
  const r = raw as Record<string, unknown>
  const secretId = asOptStr(r.secretId)
  if (!secretId) {
    const fallbackId = index !== undefined ? `locks[${index}]` : "<missing-secretId>"
    collectUnknownLockFieldWarnings(r, fallbackId, warnings)
    const typoSource = ["secret_id", "id", "lockId", "lock_id"].find((k) => asOptStr(r[k]))
    const typoHint = typoSource ? `（检测到错键 "${typoSource}"，请改用 "secretId"）` : ""
    const message = `secrecy-locks 规则 "${fallbackId}" 缺少必填字段 "secretId"${typoHint}，该规则无法生效`
    logger.warn("secrecy-locks", message, { secretId: fallbackId, field: "secretId" })
    warnings?.push({
      code: "MISSING_REQUIRED_FIELD",
      secretId: fallbackId,
      field: "secretId",
      ...(typoSource ? { suggestedField: "secretId" } : {}),
      message,
    })
    return null
  }
  collectUnknownLockFieldWarnings(r, secretId, warnings)
  collectInvalidLockFieldTypeWarnings(r, secretId, warnings)

  const rule: SecrecyLockRule = {
    secretId,
    holders: cleanStringList(r.holders),
    forbiddenWitnesses: cleanStringList(r.forbiddenWitnesses),
    triggerLexemes: cleanStringList(r.triggerLexemes),
  }
  const title = asOptStr(r.title)
  const description = asOptStr(r.description)
  const unlockCondition = asOptStr(r.unlockCondition)
  const plantedChapter = parsePositiveInt(r.plantedChapter)
  const unlockedAtChapter = parsePositiveInt(r.unlockedAtChapter)
  const status = normalizeLockStatus(r.status)
  const witnessAliases = normalizeWitnessAliases(r.witnessAliases)
  if (title) rule.title = title
  if (description) rule.description = description
  if (unlockCondition) rule.unlockCondition = unlockCondition
  if (plantedChapter !== undefined) rule.plantedChapter = plantedChapter
  if (unlockedAtChapter !== undefined) rule.unlockedAtChapter = unlockedAtChapter
  if (status) rule.status = status
  if (witnessAliases) rule.witnessAliases = witnessAliases
  return rule
}

export function normalizeSecrecyLocksStore(raw: unknown): SecrecyLocksStore {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return createEmptySecrecyLocksStore()
  }
  const obj = raw as Record<string, unknown>
  const warnings: SecrecyLockSchemaWarning[] = []
  for (const rootKey of Object.keys(obj)) {
    if (KNOWN_SECRECY_STORE_ROOT_KEYS.has(rootKey)) continue
    const suggestedField = SECRECY_STORE_ROOT_KEY_SUGGESTIONS[rootKey]
    const hint = suggestedField ? `（是否意指 "${suggestedField}"？）` : ""
    const message = `secrecy-locks.json 顶层包含未知字段 "${rootKey}"${hint}`
    logger.warn("secrecy-locks", message, { field: rootKey, ...(suggestedField ? { suggestedField } : {}) })
    warnings.push({
      code: "UNKNOWN_ROOT_FIELD",
      secretId: "$root",
      field: rootKey,
      ...(suggestedField ? { suggestedField } : {}),
      message,
    })
  }
  const rawLocks = Array.isArray(obj.locks) ? obj.locks : []
  const locks: SecrecyLockRule[] = []
  for (let i = 0; i < rawLocks.length; i += 1) {
    const normalized = normalizeSecrecyLockRule(rawLocks[i], warnings, i)
    if (normalized) locks.push(normalized)
  }
  return {
    schemaVersion: SECRECY_LOCKS_SCHEMA_VERSION,
    locks,
    updatedAt: typeof obj.updatedAt === "string" ? obj.updatedAt : "",
    ...(warnings.length > 0 ? { warnings } : {}),
  }
}

const NON_MISSING_IO_RE = /\b(EACCES|EPERM|EBUSY|EMFILE|ENFILE|EIO|EISDIR|ENOSPC|EROFS|INVALID_UTF8)\b/i

function isMissingStoreFileError(err: unknown): boolean {
  if (isDefaultMissingFileError(err)) return true
  if (err instanceof SyntaxError) return false
  const msg = toErrorMessage(err)
  return /\bNotFound\b/.test(msg) && !NON_MISSING_IO_RE.test(msg)
}

async function readSecrecyLocksUnlocked(projectPath: string): Promise<SecrecyLocksStore> {
  const filePath = secrecyLocksFilePath(projectPath)
  let raw: string
  try {
    raw = await readFile(filePath)
  } catch (err) {
    if (isMissingStoreFileError(err)) {
      logger.info("secrecy-locks", "secrecy-locks.json missing, returning empty store", {
        projectPath,
      })
      return createEmptySecrecyLocksStore()
    }
    const detail = toErrorMessage(err)
    logger.warn("secrecy-locks", "Failed to read secrecy-locks.json (fail-closed)", {
      projectPath,
      error: detail,
    })
    throw new Error(`Failed to read ${SECRECY_LOCKS_FILE}: ${detail}`)
  }
  if (!raw || !raw.trim()) {
    return createEmptySecrecyLocksStore()
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, "")) as unknown
  } catch (err) {
    const detail = toErrorMessage(err)
    logger.warn("secrecy-locks", "Corrupt secrecy-locks.json (fail-closed)", {
      projectPath,
      error: detail,
    })
    throw new Error(`Corrupt ${SECRECY_LOCKS_FILE}: ${detail}`)
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    logger.warn("secrecy-locks", "Invalid secrecy-locks.json root (fail-closed)", { projectPath })
    throw new Error(`Corrupt ${SECRECY_LOCKS_FILE}: root must be a JSON object`)
  }
  return normalizeSecrecyLocksStore(parsed)
}

async function writeSecrecyLocksUnlocked(
  projectPath: string,
  store: SecrecyLocksStore,
): Promise<void> {
  const pp = normalizePath(projectPath).replace(/\/+$/, "")
  await createDirectory(`${pp}/.novel`)
  const normalized = normalizeSecrecyLocksStore(store)
  const payload: SecrecyLocksStore = {
    schemaVersion: SECRECY_LOCKS_SCHEMA_VERSION,
    locks: normalized.locks,
    updatedAt: normalized.updatedAt || new Date().toISOString(),
  }
  await writeFileAtomic(secrecyLocksFilePath(projectPath), `${JSON.stringify(payload, null, 2)}\n`)
}

export async function loadSecrecyLocks(projectPath: string): Promise<SecrecyLocksStore> {
  return readSecrecyLocksUnlocked(projectPath)
}

export async function saveSecrecyLocks(
  projectPath: string,
  store: SecrecyLocksStore,
): Promise<void> {
  await withProjectLock(secrecyLocksLockKey(projectPath), async () => {
    await writeSecrecyLocksUnlocked(projectPath, store)
  })
}

export type SecrecyLockRulePatch = {
  secretId: string
  holders?: string[]
  forbiddenWitnesses?: string[]
  triggerLexemes?: string[]
  title?: string | null
  description?: string | null
  unlockCondition?: string | null
  plantedChapter?: number | null
  unlockedAtChapter?: number | null
  status?: SecrecyLockStatus | null
  witnessAliases?: Record<string, string[]> | null
}

function mergeWitnessAliases(
  existing: Record<string, string[]> | undefined,
  incoming: Record<string, string[]> | undefined,
): Record<string, string[]> | undefined {
  if (existing && incoming) return { ...existing, ...incoming }
  return incoming ?? existing
}

function isExplicitNullField(rec: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(rec, key) && rec[key] === null
}

function mergeSecrecyLockRule(
  existing: SecrecyLockRule,
  raw: unknown,
  incoming: SecrecyLockRule,
): SecrecyLockRule {
  const rec = raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {}
  const merged: SecrecyLockRule = {
    secretId: existing.secretId,
    holders: Array.isArray(rec.holders) ? incoming.holders : existing.holders,
    forbiddenWitnesses: Array.isArray(rec.forbiddenWitnesses)
      ? incoming.forbiddenWitnesses
      : existing.forbiddenWitnesses,
    triggerLexemes: Array.isArray(rec.triggerLexemes)
      ? incoming.triggerLexemes
      : existing.triggerLexemes,
  }
  const optionalKeys = [
    "title",
    "description",
    "unlockCondition",
    "plantedChapter",
    "unlockedAtChapter",
    "status",
  ] as const
  for (const key of optionalKeys) {
    if (isExplicitNullField(rec, key)) continue
    const val = incoming[key] ?? existing[key]
    if (val !== undefined) {
      ;(merged as unknown as Record<string, unknown>)[key] = val
    }
  }
  if (!isExplicitNullField(rec, "witnessAliases")) {
    const witnessAliases = mergeWitnessAliases(existing.witnessAliases, incoming.witnessAliases)
    if (witnessAliases !== undefined) merged.witnessAliases = witnessAliases
  }
  return merged
}

export async function upsertSecrecyLocks(
  projectPath: string,
  locks: Array<SecrecyLockRule | SecrecyLockRulePatch>,
  options?: { merge?: boolean; now?: string },
): Promise<SecrecyLocksStore> {
  if (!Array.isArray(locks)) {
    throw new Error("Invalid secrecy locks payload: locks must be an array")
  }
  const warnings: SecrecyLockSchemaWarning[] = []
  const validated: Array<{ raw: unknown; normalized: SecrecyLockRule }> = []
  for (let i = 0; i < locks.length; i += 1) {
    const normalized = normalizeSecrecyLockRule(locks[i], warnings)
    if (!normalized) {
      throw new Error(`Invalid secrecy lock rule at index ${i}: non-empty secretId is required`)
    }
    validated.push({ raw: locks[i], normalized })
  }

  const merge = options?.merge !== false
  return withProjectLock(secrecyLocksLockKey(projectPath), async () => {
    const existing = merge ? await readSecrecyLocksUnlocked(projectPath) : createEmptySecrecyLocksStore()
    let nextLocks: SecrecyLockRule[]
    if (!merge) {
      nextLocks = validated.map((entry) => entry.normalized)
    } else {
      const merged = [...existing.locks]
      const indexById = new Map<string, number>()
      merged.forEach((lock, idx) => indexById.set(lock.secretId, idx))
      for (const { raw, normalized } of validated) {
        const idx = indexById.get(normalized.secretId)
        if (idx !== undefined) {
          merged[idx] = mergeSecrecyLockRule(merged[idx]!, raw, normalized)
        } else {
          indexById.set(normalized.secretId, merged.length)
          merged.push(normalized)
        }
      }
      nextLocks = merged
    }

    const nextStore: SecrecyLocksStore = {
      schemaVersion: SECRECY_LOCKS_SCHEMA_VERSION,
      locks: nextLocks,
      updatedAt: options?.now ?? new Date().toISOString(),
      ...(warnings.length > 0 ? { warnings } : {}),
    }
    await writeSecrecyLocksUnlocked(projectPath, nextStore)
    return nextStore
  })
}

// ── 场景切分与零 LLM 共现扫描 ─────────────────────────────────────────────

/**
 * 检测并跳过文件首部的 YAML frontmatter（`--- ... ---` 或 `--- ... ...`），
 * 返回正文起始的 0-based 行索引，确保 `summary:`/`characters:` 不被误切为 Scene #0，
 * 同时保留正文各行精确的 1-based 原始行号（Issue #216-3）。
 */
function findBodyStartLineIndexAfterFrontmatter(rawLines: readonly string[]): number {
  if (rawLines.length < 2) return 0
  const firstLine = rawLines[0]!.replace(/^\uFEFF/, "").trim()
  if (firstLine !== "---") return 0

  const maxScan = Math.min(rawLines.length, YAML_FRONTMATTER_MAX_LINES)
  let sawYamlKey = false
  let hasNonEmptyBody = false
  for (let i = 1; i < maxScan; i += 1) {
    const trimmed = rawLines[i]!.trim()
    if (trimmed === "---" || trimmed === "...") {
      return !hasNonEmptyBody || sawYamlKey ? i + 1 : 0
    }
    if (!trimmed) continue
    hasNonEmptyBody = true
    if (YAML_KEY_LINE_RE.test(rawLines[i]!)) {
      sawYamlKey = true
      continue
    }
    if (!YAML_BODY_LINE_RE.test(rawLines[i]!)) {
      return 0
    }
  }
  return 0
}

/**
 * 将草稿正文按场景分隔符（*** / --- / === / ——）或连续空行（>=2 空行）切分为场景段，
 * 扫描前先剥离首部 YAML frontmatter，保留每段精确的 1-based 行号与非空行序列，
 * 确保信息差共现检查局限在同场景范围内。
 */
export function splitDraftIntoScenes(text: string): DraftScene[] {
  if (!text || !text.trim()) return []
  const rawLines = text.split(/\r?\n/)
  const startIndex = findBodyStartLineIndexAfterFrontmatter(rawLines)
  const scenes: DraftScene[] = []
  let currentLines: DraftSceneLine[] = []
  let consecutiveBlankLines = 0

  const flushScene = () => {
    if (currentLines.length === 0) return
    scenes.push({
      sceneIndex: scenes.length,
      startLine: currentLines[0]!.lineNumber,
      endLine: currentLines[currentLines.length - 1]!.lineNumber,
      text: currentLines.map((l) => l.text).join("\n"),
      lines: currentLines,
    })
    currentLines = []
  }

  for (let i = startIndex; i < rawLines.length; i += 1) {
    const line = rawLines[i]!
    const trimmed = line.trim()
    if (!trimmed) {
      consecutiveBlankLines += 1
      if (consecutiveBlankLines >= 2) {
        flushScene()
      }
      continue
    }
    if (SCENE_DIVIDER_RE.test(trimmed)) {
      flushScene()
      consecutiveBlankLines = 0
      continue
    }
    consecutiveBlankLines = 0
    currentLines.push({ lineNumber: i + 1, text: line })
  }
  flushScene()
  return scenes
}

export function isLockActiveAtChapter(lock: SecrecyLockRule, chapterNumber: number): boolean {
  if (lock.status === "retired" || lock.status === "unlocked") return false
  if (lock.plantedChapter !== undefined && chapterNumber < lock.plantedChapter) {
    return false
  }
  if (lock.unlockedAtChapter !== undefined && chapterNumber >= lock.unlockedAtChapter) {
    return false
  }
  return true
}

function buildExcerpt(line: string, term: string): string {
  const idx = line.indexOf(term)
  if (idx === -1) return line.trim().slice(0, 80)
  const start = Math.max(0, idx - 20)
  const end = Math.min(line.length, idx + term.length + 24)
  return line.slice(start, end).trim()
}

interface WitnessHit {
  witness: string
  matchedTerm: string
  paraIndex: number
  lineNumber: number
  charStart: number
  charEnd: number
}

interface LexemeHit {
  lexeme: string
  paraIndex: number
  lineNumber: number
  lineText: string
  charStart: number
  charEnd: number
}

function isExemptWitnessOccurrence(lineText: string, index: number, termLen: number): boolean {
  const before = lineText.slice(Math.max(0, index - 24), index)
  const after = lineText.slice(index + termLen, Math.min(lineText.length, index + termLen + 24))
  if (WITNESS_NEGATION_PREFIX_RE.test(before)) return true
  if (WITNESS_CONCEAL_PREFIX_RE.test(before)) return true
  if (WITNESS_ABSENT_OR_UNAWARE_SUFFIX_RE.test(after)) return true
  return false
}

function findNonExemptWitnessPosition(
  lineText: string,
  terms: readonly string[],
): { matchedTerm: string; index: number } | null {
  for (const term of terms) {
    let from = 0
    while (from < lineText.length) {
      const idx = lineText.indexOf(term, from)
      if (idx === -1) break
      if (!isExemptWitnessOccurrence(lineText, idx, term.length)) {
        return { matchedTerm: term, index: idx }
      }
      from = idx + term.length
    }
  }
  return null
}

function isLexemeInsideSpokenDialogue(lineText: string, lexemeIndex: number, lexemeLen: number): boolean {
  const lexemeEnd = lexemeIndex + lexemeLen
  SPOKEN_DIALOGUE_QUOTE_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = SPOKEN_DIALOGUE_QUOTE_RE.exec(lineText)) !== null) {
    const start = match.index
    const end = start + match[0].length
    if (lexemeIndex >= start && lexemeEnd <= end) return true
  }
  return false
}

function isExemptThoughtOrFlashbackLexeme(lineText: string, lexemeIndex: number, lexemeLen: number): boolean {
  if (SPOKEN_UTTERANCE_CUE_RE.test(lineText) || isLexemeInsideSpokenDialogue(lineText, lexemeIndex, lexemeLen)) {
    return false
  }
  return INNER_THOUGHT_OR_FLASHBACK_CUE_RE.test(lineText)
}

function buildLineCharOffsets(scene: DraftScene): number[] {
  const offsets: number[] = []
  let acc = 0
  for (const entry of scene.lines) {
    offsets.push(acc)
    acc += entry.text.length + 1
  }
  return offsets
}

function collectWitnessHitsInScene(
  scene: DraftScene,
  lock: SecrecyLockRule,
  lineOffsets: readonly number[],
): WitnessHit[] {
  const hits: WitnessHit[] = []
  for (const witness of lock.forbiddenWitnesses) {
    const terms = [...new Set([witness, ...(lock.witnessAliases?.[witness] ?? [])].filter(Boolean))]
      .sort((a, b) => b.length - a.length)
    for (let p = 0; p < scene.lines.length; p += 1) {
      const entry = scene.lines[p]!
      const found = findNonExemptWitnessPosition(entry.text, terms)
      if (!found) continue
      const charStart = lineOffsets[p]! + found.index
      hits.push({
        witness,
        matchedTerm: found.matchedTerm,
        paraIndex: p,
        lineNumber: entry.lineNumber,
        charStart,
        charEnd: charStart + found.matchedTerm.length,
      })
    }
  }
  return hits
}

function collectLexemeHitsInScene(
  scene: DraftScene,
  lock: SecrecyLockRule,
  lineOffsets: readonly number[],
): LexemeHit[] {
  const hits: LexemeHit[] = []
  const lexemes = [...new Set(lock.triggerLexemes.filter(Boolean))]
  for (let p = 0; p < scene.lines.length; p += 1) {
    const entry = scene.lines[p]!
    for (const lexeme of lexemes) {
      const idx = entry.text.indexOf(lexeme)
      if (idx === -1) continue
      if (isExemptThoughtOrFlashbackLexeme(entry.text, idx, lexeme.length)) continue
      const charStart = lineOffsets[p]! + idx
      hits.push({
        lexeme,
        paraIndex: p,
        lineNumber: entry.lineNumber,
        lineText: entry.text,
        charStart,
        charEnd: charStart + lexeme.length,
      })
    }
  }
  return hits
}

function computeCharDistance(w: WitnessHit, l: LexemeHit): number {
  if (w.charEnd <= l.charStart) return l.charStart - w.charEnd
  if (l.charEnd <= w.charStart) return w.charStart - l.charEnd
  return 0
}

function scanSceneForLock(
  scene: DraftScene,
  lock: SecrecyLockRule,
  findings: SecrecyLeakFinding[],
): void {
  const lineOffsets = buildLineCharOffsets(scene)
  const witnessHits = collectWitnessHitsInScene(scene, lock, lineOffsets)
  if (witnessHits.length === 0) return
  const lexemeHits = collectLexemeHitsInScene(scene, lock, lineOffsets)
  if (lexemeHits.length === 0) return

  const bestByPair = new Map<
    string,
    { distance: number; charDistance: number; witnessHit: WitnessHit; lexemeHit: LexemeHit }
  >()
  for (const w of witnessHits) {
    for (const l of lexemeHits) {
      const distance = Math.abs(w.paraIndex - l.paraIndex)
      if (distance > MAX_SCENE_PARAGRAPH_DISTANCE) continue
      const charDistance = computeCharDistance(w, l)
      if (charDistance > MAX_SCENE_CHAR_DISTANCE) continue
      const pairKey = `${w.witness}|${l.lexeme}`
      const existing = bestByPair.get(pairKey)
      if (
        !existing
        || distance < existing.distance
        || (distance === existing.distance && charDistance < existing.charDistance)
      ) {
        bestByPair.set(pairKey, { distance, charDistance, witnessHit: w, lexemeHit: l })
      }
    }
  }

  for (const { distance, witnessHit, lexemeHit } of bestByPair.values()) {
    const severity: "P0" | "P1" = distance <= 1 ? "P0" : "P1"
    const label = lock.title || lock.secretId
    findings.push({
      secretId: lock.secretId,
      ...(lock.title ? { title: lock.title } : {}),
      severity,
      witness: witnessHit.witness,
      matchedWitnessTerm: witnessHit.matchedTerm,
      matchedLexeme: lexemeHit.lexeme,
      sceneIndex: scene.sceneIndex,
      lineNumber: lexemeHit.lineNumber,
      excerpt: buildExcerpt(lexemeHit.lineText, lexemeHit.lexeme),
      message: `疑似信息差泄密【${label}】：禁知见证人「${witnessHit.witness}」（命中「${witnessHit.matchedTerm}」，第 ${witnessHit.lineNumber} 行）与触发词「${lexemeHit.lexeme}」（第 ${lexemeHit.lineNumber} 行）在场景 #${scene.sceneIndex + 1} 共现（跨度 ${distance} 段），请复核确认是否穿帮。`,
      requiresReviewerConfirmation: true,
    })
  }
}

function buildTensionItem(
  lock: SecrecyLockRule,
  chapterNumber: number,
  threshold: number,
): DramaticIronyTensionItem {
  const plantedChapter = lock.plantedChapter ?? 1
  const heldChapters = Math.max(0, chapterNumber - plantedChapter)
  const readyToDetonate = heldChapters >= threshold
  const title = lock.title || lock.secretId
  const unlockHint = lock.unlockCondition ? `解锁条件：${lock.unlockCondition}。` : ""
  const suggestion = readyToDetonate
    ? `秘密「${title}」已潜伏 ${heldChapters} 章（达到 ${threshold} 章引爆阈值），建议安排误会升级、近距险些败露或正式揭晓以兑现戏剧反讽张力。${unlockHint}`
    : `秘密「${title}」已潜伏 ${heldChapters} 章（距 ${threshold} 章引爆阈值还差 ${threshold - heldChapters} 章），可继续埋设试探与信息差伏笔。${unlockHint}`

  return {
    secretId: lock.secretId,
    title,
    plantedChapter,
    heldChapters,
    readyToDetonate,
    holders: [...lock.holders],
    forbiddenWitnesses: [...lock.forbiddenWitnesses],
    ...(lock.unlockCondition ? { unlockCondition: lock.unlockCondition } : {}),
    suggestion,
  }
}

/**
 * 100% 零 LLM 保密锁场景共现扫描与戏剧反讽张力看板计算入口。
 */
export function evaluateSecrecyLocks(
  input: EvaluateSecrecyLocksInput,
): SecrecyLockAuditReport {
  const scenes = splitDraftIntoScenes(input.text)
  const threshold = input.tensionThresholdChapters ?? DEFAULT_TENSION_THRESHOLD_CHAPTERS
  const activeLocks = input.store.locks.filter((lock) =>
    isLockActiveAtChapter(lock, input.chapterNumber),
  )

  const findings: SecrecyLeakFinding[] = []
  const tensionBoard: DramaticIronyTensionItem[] = []

  for (const lock of activeLocks) {
    for (const scene of scenes) {
      scanSceneForLock(scene, lock, findings)
    }
    tensionBoard.push(buildTensionItem(lock, input.chapterNumber, threshold))
  }

  tensionBoard.sort((a, b) =>
    b.heldChapters - a.heldChapters || a.secretId.localeCompare(b.secretId),
  )

  return {
    passed: findings.length === 0,
    leakCount: findings.length,
    findings,
    tensionBoard,
    activeLockCount: activeLocks.length,
    ...(input.store.warnings && input.store.warnings.length > 0
      ? { warnings: input.store.warnings }
      : {}),
  }
}

// ── 只读解锁核验提示（Issue #216-3，严禁自动解锁写盘） ────────────────────────

function parseConditionChapterTarget(unlockCondition: string | undefined): number | undefined {
  if (!unlockCondition) return undefined
  UNLOCK_CHAPTER_REF_RE.lastIndex = 0
  let earliest: number | undefined
  let match: RegExpExecArray | null
  while ((match = UNLOCK_CHAPTER_REF_RE.exec(unlockCondition)) !== null) {
    const rawNum = match[1] ?? match[2] ?? match[3]
    const n = rawNum ? Number.parseInt(rawNum, 10) : Number.NaN
    if (Number.isInteger(n) && n >= 1 && (earliest === undefined || n < earliest)) {
      earliest = n
    }
  }
  return earliest
}

function collectLockMatchKeywords(lock: SecrecyLockRule): string[] {
  const keywords = new Set<string>()
  const addPhrase = (raw: string | undefined) => {
    const cleaned = raw?.trim() ?? ""
    if (cleaned.length >= 2) keywords.add(cleaned)
  }
  addPhrase(lock.title)
  for (const lex of lock.triggerLexemes) addPhrase(lex)
  for (const token of (lock.unlockCondition ?? "").split(/[\s，,。、；;：:（）()「」“”\-_/]+/u)) {
    const t = token.trim()
    if (t.length >= 3 && !/^第?\d+章?$/.test(t)) keywords.add(t)
  }
  return [...keywords]
}

function matchesResolvedForeshadowing(
  lockKeywords: readonly string[],
  foreshadowing: SecrecyLockUnlockForeshadowingRef,
): boolean {
  const haystack = [foreshadowing.name, foreshadowing.description ?? "", foreshadowing.notes ?? ""].join("\n")
  if (!haystack.trim()) return false
  for (const kw of lockKeywords) {
    if (haystack.includes(kw)) return true
    if (foreshadowing.name.trim().length >= 2 && kw.includes(foreshadowing.name.trim())) return true
  }
  return false
}

function evaluateSingleLockUnlockHint(
  lock: SecrecyLockRule,
  currentChapter: number,
  resolvedForeshadowings: readonly SecrecyLockUnlockForeshadowingRef[],
  eventCorpus: string,
  threshold: number,
): SecrecyLockUnlockHint | null {
  const reasons: string[] = []
  const matchedForeshadowingIds: string[] = []
  let suggestedUnlockedAtChapter = currentChapter

  const condChapter = parseConditionChapterTarget(lock.unlockCondition)
  if (condChapter !== undefined && condChapter <= currentChapter) {
    reasons.push(`解锁条件提及第 ${condChapter} 章（当前已至第 ${currentChapter} 章）`)
    suggestedUnlockedAtChapter = condChapter
  }

  const keywords = collectLockMatchKeywords(lock)
  for (const item of resolvedForeshadowings) {
    if (!matchesResolvedForeshadowing(keywords, item)) continue
    matchedForeshadowingIds.push(item.id)
    const resCh = item.resolvedChapter ?? currentChapter
    reasons.push(`关联伏笔「${item.name}」已在第 ${resCh} 章回收`)
    if (item.resolvedChapter !== undefined && item.resolvedChapter <= currentChapter) {
      suggestedUnlockedAtChapter = item.resolvedChapter
    }
  }

  if (eventCorpus && REVEAL_EVENT_CUE_RE.test(eventCorpus) && keywords.some((kw) => eventCorpus.includes(kw))) {
    reasons.push("章节事件/摘要出现秘密揭晓信号并命中触发词")
  }

  if (lock.plantedChapter !== undefined) {
    const heldChapters = Math.max(0, currentChapter - lock.plantedChapter)
    if (heldChapters >= threshold && reasons.length === 0) {
      reasons.push(`秘密已持续 active ${heldChapters} 章（达到 ${threshold} 章复核阈值），请核验是否已在前文揭晓`)
    }
  }

  if (reasons.length === 0) return null
  const title = lock.title || lock.secretId
  return {
    secretId: lock.secretId,
    title,
    ...(lock.plantedChapter !== undefined ? { plantedChapter: lock.plantedChapter } : {}),
    ...(lock.unlockCondition ? { unlockCondition: lock.unlockCondition } : {}),
    reasons,
    matchedForeshadowingIds,
    suggestedUnlockedAtChapter,
    suggestion: `只读核验提示（不自动解锁）：请确认秘密「${title}」是否已满足解锁条件；若已揭晓，请调用 rules.upsert_invariants 更新 status="unlocked" 与 unlockedAtChapter=${suggestedUnlockedAtChapter}。`,
  }
}

/**
 * 100% 零 LLM、只读保密锁解锁核验提示函数（Issue #216-3）：
 * 对照 `unlockCondition`、已回收（`resolved`）伏笔、章节事件与长期超期阈值生成人工复核提示；
 * 绝不自动修改或解锁 `.novel/secrecy-locks.json`。
 */
export function suggestSecrecyLockUnlocks(
  input: SuggestSecrecyLockUnlocksInput,
): SecrecyLockUnlockHint[] {
  const threshold = input.tensionThresholdChapters ?? DEFAULT_TENSION_THRESHOLD_CHAPTERS
  const resolvedForeshadowings = (input.foreshadowings ?? []).filter(
    (item) =>
      item.status === "resolved"
      && (item.resolvedChapter === undefined || item.resolvedChapter <= input.currentChapter),
  )
  const eventCorpus = [input.chapterSummary ?? "", ...(input.chapterEvents ?? [])].join("\n").trim()
  const hints: SecrecyLockUnlockHint[] = []
  for (const lock of input.store.locks) {
    if (!isLockActiveAtChapter(lock, input.currentChapter)) continue
    const hint = evaluateSingleLockUnlockHint(
      lock,
      input.currentChapter,
      resolvedForeshadowings,
      eventCorpus,
      threshold,
    )
    if (hint) hints.push(hint)
  }
  return hints
}
