// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * account-state-store.ts — 运行时多账户复式记账 + 跨章常驻装备/神通槽位 + 冷却与资源池状态机（Issue #220-1）。
 *
 * 单一写入者契约：
 * - 唯一持久化路径：`.novel/account-state.json`（使用 `withProjectLock` + `writeFileAtomic`）；
 * - `accounts`：带小数精确余额演进与逐章交易流水，对接 `reconcileDoubleEntryLedgers` 复式平账；
 * - `persistentSlots`：固定孔位容量（如 `[1★, 2, 5, 7]`）跨章常驻状态，与场景级 `activeInScene` 互补；
 * - `cooldowns` & `resourcePools`：按章/回合递减冷却与资源池扣减确定性拦截。
 */

import { createDirectory, readFile, writeFileAtomic } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import { withProjectLock } from "../novel-locks"
import { isDefaultMissingFileError } from "../projection-store"
import type {
  ChapterDeterministicLedger,
  ChapterLedgerBalanceTrack,
  VolumeCharacterVoiceQuota,
} from "../planning/volume-production-kit"
import {
  reconcileDoubleEntryLedgers,
  type DoubleEntryReconciliationReport,
  type DoubleEntryVolumeInput,
} from "../review/double-entry-ledger-validator"

const ACCOUNT_STATE_SCHEMA_VERSION = 1 as const
export const ACCOUNT_STATE_FILE = ".novel/account-state.json"

const DECIMAL_EPSILON = 1e-6
const DEFAULT_PRECISION = 4

export type AccountKind = "currency" | "cultivation" | "resource" | "other"

export interface AccountTransaction {
  chapter: number
  opening: number
  delta: number
  closing: number
  note?: string
}

export interface AccountRecord {
  accountId: string
  name: string
  owner?: string
  aliases?: string[]
  unit?: string
  kind?: AccountKind
  precision?: number
  balance: number
  monotonicNonDecreasing?: boolean
  allowNegative?: boolean
  lastUpdatedChapter?: number
  transactions: AccountTransaction[]
}

export interface PersistentSlotGroup {
  slotGroupId: string
  name: string
  owner?: string
  ownerAliases?: string[]
  capacity: number
  equipped: string[]
  knownPool?: string[]
  aliases?: Record<string, string[]>
  lastUpdatedChapter?: number
}

export interface SkillCooldownRecord {
  skillId: string
  skillName: string
  aliases?: string[]
  owner?: string
  unit: "chapter" | "turn"
  cooldownDuration: number
  remaining: number
  lastUsedChapter?: number
  readyAtChapter?: number
}

export interface ResourcePoolRecord {
  poolId: string
  name: string
  aliases?: string[]
  owner?: string
  unit?: string
  current: number
  max?: number
  min?: number
  allowNegative?: boolean
  skillCosts?: Record<string, number>
  lastUpdatedChapter?: number
}

export interface AccountStateStore {
  schemaVersion: 1
  accounts: AccountRecord[]
  persistentSlots: PersistentSlotGroup[]
  cooldowns: SkillCooldownRecord[]
  resourcePools: ResourcePoolRecord[]
  updatedAt: string
}

export type AccountSlotGuardCode =
  | "balance_arithmetic_mismatch"
  | "balance_opening_mismatch"
  | "balance_monotonicity_violated"
  | "balance_negative_forbidden"
  | "unequipped_slot_use"
  | "slot_capacity_exceeded"
  | "cooldown_not_ready"
  | "resource_pool_insufficient"

export interface AccountSlotGuardFinding {
  code: AccountSlotGuardCode
  severity: "P0" | "P1"
  subject: string
  chapterNumber: number
  lineNumber?: number
  message: string
  evidence: string
}

export interface AccountBalanceAssertion {
  accountId: string
  opening?: number
  delta?: number
  closing: number
  lineNumber?: number
}

export interface AccountSkillUsageAction {
  skillName: string
  owner?: string
  turnIndex?: number
  lineNumber?: number
}

export interface AccountSlotSwapAction {
  slotGroupId: string
  removeItem?: string
  equipItem: string
  lineNumber?: number
}

export interface AccountPoolDeductionAction {
  poolId: string
  amount: number
  skillName?: string
  lineNumber?: number
}

export interface AccountAndSlotActionInput {
  text?: string
  balanceAssertions?: readonly AccountBalanceAssertion[]
  skillUsages?: readonly AccountSkillUsageAction[]
  slotSwaps?: readonly AccountSlotSwapAction[]
  poolDeductions?: readonly AccountPoolDeductionAction[]
}

export interface AccountAndSlotGuardReport {
  passed: boolean
  errorCount: number
  warningCount: number
  findings: AccountSlotGuardFinding[]
  updatedSlotPreview: Record<string, string[]>
}

export interface ReconcileLedgerForMechanicalGateOptions {
  volumes?: readonly DoubleEntryVolumeInput[]
  additionalLedgers?: readonly ChapterDeterministicLedger[]
  characterQuotas?: readonly VolumeCharacterVoiceQuota[]
}

export interface MechanicalLedgerReconciliationReport {
  ok: boolean
  errorCount: number
  warningCount: number
  doubleEntry: DoubleEntryReconciliationReport
  balanceDriftFindings: AccountSlotGuardFinding[]
}

// ── 通用纯辅助函数 ────────────────────────────────────────────────────────

function roundDecimal(value: number, precision = DEFAULT_PRECISION): number {
  const safePrec = Math.max(0, Math.min(8, Math.floor(precision)))
  const factor = 10 ** safePrec
  return Math.round((value + Number.EPSILON) * factor) / factor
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

function asNonNegativeInt(raw: unknown): number | undefined {
  const n = asFiniteNum(raw)
  if (n === undefined) return undefined
  const floored = Math.floor(n)
  return floored >= 0 ? floored : undefined
}

function cleanStringList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of raw) {
    const s = asOptStr(item)
    if (!s || seen.has(s)) continue
    seen.add(s)
    out.push(s)
  }
  return out
}

function normalizeAliasesMap(raw: unknown): Record<string, string[]> | undefined {
  const obj = asRecord(raw)
  if (!obj) return undefined
  const out: Record<string, string[]> = {}
  for (const [k, v] of Object.entries(obj)) {
    const cleanKey = k.trim()
    if (!cleanKey) continue
    const list = cleanStringList(v).filter((a) => a !== cleanKey)
    if (list.length > 0) out[cleanKey] = list
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function normalizeSkillCostsMap(raw: unknown): Record<string, number> | undefined {
  const obj = asRecord(raw)
  if (!obj) return undefined
  const out: Record<string, number> = {}
  for (const [k, v] of Object.entries(obj)) {
    const cleanKey = k.trim()
    const num = asFiniteNum(v)
    if (cleanKey && num !== undefined && num >= 0) {
      out[cleanKey] = roundDecimal(num)
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

// ── Store 规范化与原子持久化 ──────────────────────────────────────────────

function createEmptyAccountStateStore(now = ""): AccountStateStore {
  return {
    schemaVersion: ACCOUNT_STATE_SCHEMA_VERSION,
    accounts: [],
    persistentSlots: [],
    cooldowns: [],
    resourcePools: [],
    updatedAt: now,
  }
}

function accountStateFilePath(projectPath: string): string {
  const pp = normalizePath(projectPath).replace(/\/+$/, "")
  return `${pp}/${ACCOUNT_STATE_FILE}`
}

function accountStateLockKey(projectPath: string): string {
  const pp = normalizePath(projectPath).replace(/\/+$/, "")
  return `account-state:${pp}`
}

function normalizeTransaction(raw: unknown, precision: number): AccountTransaction | null {
  const r = asRecord(raw)
  if (!r) return null
  const chapter = asPositiveInt(r.chapter)
  const opening = asFiniteNum(r.opening)
  const delta = asFiniteNum(r.delta)
  const closing = asFiniteNum(r.closing)
  if (chapter === undefined || opening === undefined || delta === undefined || closing === undefined) {
    return null
  }
  const note = asOptStr(r.note)
  return {
    chapter,
    opening: roundDecimal(opening, precision),
    delta: roundDecimal(delta, precision),
    closing: roundDecimal(closing, precision),
    ...(note ? { note } : {}),
  }
}

function normalizeAccountRecord(raw: unknown): AccountRecord | null {
  const r = asRecord(raw)
  if (!r) return null
  const accountId = asOptStr(r.accountId)
  const name = asOptStr(r.name)
  const balance = asFiniteNum(r.balance)
  if (!accountId || !name || balance === undefined) return null
  const precision = asNonNegativeInt(r.precision) ?? DEFAULT_PRECISION
  const safePrec = Math.min(8, precision)
  const owner = asOptStr(r.owner)
  const aliases = cleanStringList(r.aliases)
  const unit = asOptStr(r.unit)
  const kind =
    r.kind === "currency" || r.kind === "cultivation" || r.kind === "resource" || r.kind === "other"
      ? r.kind
      : undefined
  const lastUpdatedChapter = asPositiveInt(r.lastUpdatedChapter)
  const transactions = Array.isArray(r.transactions)
    ? r.transactions
        .map((tx) => normalizeTransaction(tx, safePrec))
        .filter((tx): tx is AccountTransaction => tx !== null)
    : []
  return {
    accountId,
    name,
    balance: roundDecimal(balance, safePrec),
    precision: safePrec,
    ...(owner ? { owner } : {}),
    ...(aliases.length > 0 ? { aliases } : {}),
    ...(unit ? { unit } : {}),
    ...(kind ? { kind } : {}),
    ...(typeof r.monotonicNonDecreasing === "boolean" ? { monotonicNonDecreasing: r.monotonicNonDecreasing } : {}),
    ...(typeof r.allowNegative === "boolean" ? { allowNegative: r.allowNegative } : {}),
    ...(lastUpdatedChapter !== undefined ? { lastUpdatedChapter } : {}),
    transactions,
  }
}

function normalizePersistentSlotGroup(raw: unknown): PersistentSlotGroup | null {
  const r = asRecord(raw)
  if (!r) return null
  const slotGroupId = asOptStr(r.slotGroupId)
  const name = asOptStr(r.name)
  const capacity = asPositiveInt(r.capacity)
  if (!slotGroupId || !name || capacity === undefined) return null
  const owner = asOptStr(r.owner)
  const ownerAliases = cleanStringList(r.ownerAliases)
  const equipped = cleanStringList(r.equipped)
  const knownPool = cleanStringList(r.knownPool)
  const aliases = normalizeAliasesMap(r.aliases)
  const lastUpdatedChapter = asPositiveInt(r.lastUpdatedChapter)
  return {
    slotGroupId,
    name,
    capacity,
    equipped,
    ...(owner ? { owner } : {}),
    ...(ownerAliases.length > 0 ? { ownerAliases } : {}),
    ...(knownPool.length > 0 ? { knownPool } : {}),
    ...(aliases ? { aliases } : {}),
    ...(lastUpdatedChapter !== undefined ? { lastUpdatedChapter } : {}),
  }
}

function normalizeSkillCooldownRecord(raw: unknown): SkillCooldownRecord | null {
  const r = asRecord(raw)
  if (!r) return null
  const skillId = asOptStr(r.skillId)
  const skillName = asOptStr(r.skillName)
  const cooldownDuration = asPositiveInt(r.cooldownDuration)
  const remaining = asNonNegativeInt(r.remaining)
  if (!skillId || !skillName || cooldownDuration === undefined || remaining === undefined) return null
  const unit = r.unit === "turn" ? "turn" : "chapter"
  const aliases = cleanStringList(r.aliases)
  const owner = asOptStr(r.owner)
  const lastUsedChapter = asPositiveInt(r.lastUsedChapter)
  const readyAtChapter = asPositiveInt(r.readyAtChapter)
  return {
    skillId,
    skillName,
    unit,
    cooldownDuration,
    remaining,
    ...(aliases.length > 0 ? { aliases } : {}),
    ...(owner ? { owner } : {}),
    ...(lastUsedChapter !== undefined ? { lastUsedChapter } : {}),
    ...(readyAtChapter !== undefined ? { readyAtChapter } : {}),
  }
}

function normalizeResourcePoolRecord(raw: unknown): ResourcePoolRecord | null {
  const r = asRecord(raw)
  if (!r) return null
  const poolId = asOptStr(r.poolId)
  const name = asOptStr(r.name)
  const current = asFiniteNum(r.current)
  if (!poolId || !name || current === undefined) return null
  const aliases = cleanStringList(r.aliases)
  const owner = asOptStr(r.owner)
  const unit = asOptStr(r.unit)
  const max = asFiniteNum(r.max)
  const min = asFiniteNum(r.min)
  const skillCosts = normalizeSkillCostsMap(r.skillCosts)
  const lastUpdatedChapter = asPositiveInt(r.lastUpdatedChapter)
  return {
    poolId,
    name,
    current: roundDecimal(current),
    ...(aliases.length > 0 ? { aliases } : {}),
    ...(owner ? { owner } : {}),
    ...(unit ? { unit } : {}),
    ...(max !== undefined ? { max: roundDecimal(max) } : {}),
    ...(min !== undefined ? { min: roundDecimal(min) } : {}),
    ...(typeof r.allowNegative === "boolean" ? { allowNegative: r.allowNegative } : {}),
    ...(skillCosts ? { skillCosts } : {}),
    ...(lastUpdatedChapter !== undefined ? { lastUpdatedChapter } : {}),
  }
}

export function normalizeAccountStateStore(raw: unknown): AccountStateStore {
  const obj = asRecord(raw)
  if (!obj) return createEmptyAccountStateStore()
  const accounts = Array.isArray(obj.accounts)
    ? obj.accounts.map(normalizeAccountRecord).filter((a): a is AccountRecord => a !== null)
    : []
  const persistentSlots = Array.isArray(obj.persistentSlots)
    ? obj.persistentSlots.map(normalizePersistentSlotGroup).filter((s): s is PersistentSlotGroup => s !== null)
    : []
  const cooldowns = Array.isArray(obj.cooldowns)
    ? obj.cooldowns.map(normalizeSkillCooldownRecord).filter((c): c is SkillCooldownRecord => c !== null)
    : []
  const resourcePools = Array.isArray(obj.resourcePools)
    ? obj.resourcePools.map(normalizeResourcePoolRecord).filter((p): p is ResourcePoolRecord => p !== null)
    : []
  return {
    schemaVersion: ACCOUNT_STATE_SCHEMA_VERSION,
    accounts,
    persistentSlots,
    cooldowns,
    resourcePools,
    updatedAt: typeof obj.updatedAt === "string" ? obj.updatedAt : "",
  }
}

const NON_MISSING_IO_RE = /\b(EACCES|EPERM|EBUSY|EMFILE|ENFILE|EIO|EISDIR|ENOSPC|EROFS|INVALID_UTF8)\b/i

function isMissingStoreFileError(err: unknown): boolean {
  if (isDefaultMissingFileError(err)) return true
  if (err instanceof SyntaxError) return false
  const msg = toErrorMessage(err)
  return /\bNotFound\b/.test(msg) && !NON_MISSING_IO_RE.test(msg)
}

async function loadAccountStateStore(projectPath: string): Promise<AccountStateStore> {
  const filePath = accountStateFilePath(projectPath)
  let raw: string
  try {
    raw = await readFile(filePath)
  } catch (err) {
    if (isMissingStoreFileError(err)) {
      logger.info("account-state-store", "account-state.json missing, returning empty store", { projectPath })
      return createEmptyAccountStateStore()
    }
    const detail = toErrorMessage(err)
    logger.warn("account-state-store", "Failed to read account-state.json (fail-closed)", { projectPath, error: detail })
    throw new Error(`Failed to read ${ACCOUNT_STATE_FILE}: ${detail}`)
  }
  if (!raw || !raw.trim()) return createEmptyAccountStateStore()
  let parsed: unknown
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, "")) as unknown
  } catch (err) {
    const detail = toErrorMessage(err)
    logger.warn("account-state-store", "Corrupt account-state.json (fail-closed)", { projectPath, error: detail })
    throw new Error(`Corrupt ${ACCOUNT_STATE_FILE}: ${detail}`)
  }
  if (!asRecord(parsed)) {
    throw new Error(`Corrupt ${ACCOUNT_STATE_FILE}: root must be a JSON object`)
  }
  return normalizeAccountStateStore(parsed)
}

async function saveAccountStateStore(
  projectPath: string,
  store: AccountStateStore,
): Promise<void> {
  await withProjectLock(accountStateLockKey(projectPath), async () => {
    const pp = normalizePath(projectPath).replace(/\/+$/, "")
    await createDirectory(`${pp}/.novel`)
    const normalized = normalizeAccountStateStore(store)
    const payload: AccountStateStore = {
      ...normalized,
      updatedAt: normalized.updatedAt || new Date().toISOString(),
    }
    await writeFileAtomic(accountStateFilePath(projectPath), `${JSON.stringify(payload, null, 2)}\n`)
  })
}

// ── 状态演进纯函数 ────────────────────────────────────────────────────────

function recordAccountTransaction(
  store: AccountStateStore,
  accountId: string,
  tx: { chapter: number; delta: number; opening?: number; closing?: number; note?: string },
): AccountStateStore {
  const accounts = store.accounts.map((acc) => {
    if (acc.accountId !== accountId) return acc
    const prec = acc.precision ?? DEFAULT_PRECISION
    const opening = roundDecimal(tx.opening ?? acc.balance, prec)
    const delta = roundDecimal(tx.delta, prec)
    const closing = roundDecimal(tx.closing ?? opening + delta, prec)
    const entry: AccountTransaction = {
      chapter: tx.chapter,
      opening,
      delta,
      closing,
      ...(tx.note?.trim() ? { note: tx.note.trim() } : {}),
    }
    return {
      ...acc,
      balance: closing,
      lastUpdatedChapter: Math.max(acc.lastUpdatedChapter ?? 0, tx.chapter),
      transactions: [...acc.transactions, entry],
    }
  })
  return { ...store, accounts }
}

function swapPersistentSlot(
  store: AccountStateStore,
  slotGroupId: string,
  removeItem: string | undefined,
  equipItem: string,
  chapterNumber?: number,
): AccountStateStore {
  const cleanEquip = equipItem.trim()
  const cleanRemove = removeItem?.trim()
  const persistentSlots = store.persistentSlots.map((group) => {
    if (group.slotGroupId !== slotGroupId) return group
    const nextEquipped = group.equipped.filter((item) => item !== cleanRemove)
    if (cleanEquip && !nextEquipped.includes(cleanEquip)) {
      if (nextEquipped.length >= group.capacity) {
        throw new Error(
          `槽位组「${group.name}」已满（容量 ${group.capacity}），须先卸下已有装备/神通再装配「${cleanEquip}」`,
        )
      }
      nextEquipped.push(cleanEquip)
    }
    const nextKnownPool = group.knownPool
      ? [...new Set([...group.knownPool, ...(cleanRemove ? [cleanRemove] : []), ...(cleanEquip ? [cleanEquip] : [])])]
      : group.knownPool
    return {
      ...group,
      equipped: nextEquipped,
      ...(nextKnownPool ? { knownPool: nextKnownPool } : {}),
      ...(chapterNumber !== undefined ? { lastUpdatedChapter: chapterNumber } : {}),
    }
  })
  return { ...store, persistentSlots }
}

function advanceCooldowns(
  store: AccountStateStore,
  chapterNumber: number,
  turnsElapsed = 0,
): AccountStateStore {
  const cooldowns = store.cooldowns.map((cd) => {
    if (cd.unit === "chapter") {
      if (cd.readyAtChapter !== undefined) {
        const remaining = Math.max(0, cd.readyAtChapter - chapterNumber)
        return { ...cd, remaining }
      }
      if (cd.lastUsedChapter !== undefined) {
        const elapsed = Math.max(0, chapterNumber - cd.lastUsedChapter)
        const remaining = Math.max(0, cd.cooldownDuration - elapsed)
        return { ...cd, remaining }
      }
      return { ...cd, remaining: Math.max(0, cd.remaining - 1) }
    }
    const step = Math.max(0, Math.floor(turnsElapsed))
    return { ...cd, remaining: Math.max(0, cd.remaining - step) }
  })
  return { ...store, cooldowns }
}

// ── 确定性校验器：余额 / 跨章常驻槽位 / 冷却 / 资源池 ───────────────────────

const CAST_VERB_RE = /施展|发动|催动|动用|祭出|激发|使用|亮出|开启|释放|使出|引动|运转|唤出|打出/
const CAST_NEGATION_RE = /未能|未曾|没有|无法|不能|不可|不可动用|没装配|未装配|尚未装配|还在冷却|冷却中|冷却未好|灵力不足|能量不足|舍弃|放弃/
const SLOT_SWAP_VERB_RE = /换出|换上|换下|替换|改换|卸下|取下|装上|装配|嵌入|换装/
const CLAUSE_SPLIT_RE = /[，,；;。！？!?]+/
const BALANCE_REMAIN_RE = /(?:还剩|剩余|余下|结余|余额|尚余|仅剩|变为|降至|涨至|升至|计|共计|总计)\s*([+-]?\d+(?:\.\d+)?)/
const BALANCE_DELTA_SPEND_RE = /(?:花费|支出|消耗|扣除|扣减|花去|付了|支付|耗费|耗去|亏损|损失|减少)\s*(\d+(?:\.\d+)?)/
const BALANCE_DELTA_GAIN_RE = /(?:收入|获得|赚得|进账|增加|入账|补充|恢复|充能|赢得)\s*(\d+(?:\.\d+)?)/

function collectItemAliases(group: PersistentSlotGroup, item: string): string[] {
  const aliases = group.aliases?.[item] ?? []
  return [...new Set([item, ...aliases])].sort((a, b) => b.length - a.length)
}

function findMatchingItemInText(
  text: string,
  items: readonly string[],
  group: PersistentSlotGroup,
): string | undefined {
  for (const item of items) {
    for (const label of collectItemAliases(group, item)) {
      if (text.includes(label)) return item
    }
  }
  return undefined
}

function checkBalanceAssertion(
  account: AccountRecord,
  assertion: AccountBalanceAssertion,
  chapterNumber: number,
  findings: AccountSlotGuardFinding[],
): void {
  const prec = account.precision ?? DEFAULT_PRECISION
  const opening = assertion.opening ?? account.balance
  if (assertion.opening !== undefined && Math.abs(assertion.opening - account.balance) > DECIMAL_EPSILON) {
    findings.push({
      code: "balance_opening_mismatch",
      severity: "P0",
      subject: account.accountId,
      chapterNumber,
      ...(assertion.lineNumber !== undefined ? { lineNumber: assertion.lineNumber } : {}),
      message: `账本「${account.name}」第 ${chapterNumber} 章期初余额（${assertion.opening}）与前序结余（${account.balance}）不符`,
      evidence: `accountId=${account.accountId}, expectedOpening=${account.balance}, actualOpening=${assertion.opening}`,
    })
  }
  if (assertion.delta !== undefined) {
    const expectedClosing = roundDecimal(opening + assertion.delta, prec)
    if (Math.abs(assertion.closing - expectedClosing) > DECIMAL_EPSILON) {
      findings.push({
        code: "balance_arithmetic_mismatch",
        severity: "P0",
        subject: account.accountId,
        chapterNumber,
        ...(assertion.lineNumber !== undefined ? { lineNumber: assertion.lineNumber } : {}),
        message: `账本「${account.name}」第 ${chapterNumber} 章余额算错：${opening} + (${assertion.delta}) 应为 ${expectedClosing}，实际写为 ${assertion.closing}`,
        evidence: `accountId=${account.accountId}, opening=${opening}, delta=${assertion.delta}, expected=${expectedClosing}, actual=${assertion.closing}`,
      })
    }
  }
  if ((account.monotonicNonDecreasing === true || account.kind === "cultivation") && assertion.closing + DECIMAL_EPSILON < opening) {
    findings.push({
      code: "balance_monotonicity_violated",
      severity: "P0",
      subject: account.accountId,
      chapterNumber,
      ...(assertion.lineNumber !== undefined ? { lineNumber: assertion.lineNumber } : {}),
      message: `单调递增账本「${account.name}」出现回退（${opening} -> ${assertion.closing}）`,
      evidence: `accountId=${account.accountId}, opening=${opening}, closing=${assertion.closing}`,
    })
  }
  if (account.allowNegative !== true && assertion.closing < -DECIMAL_EPSILON) {
    findings.push({
      code: "balance_negative_forbidden",
      severity: "P0",
      subject: account.accountId,
      chapterNumber,
      ...(assertion.lineNumber !== undefined ? { lineNumber: assertion.lineNumber } : {}),
      message: `账本「${account.name}」禁止透支为负（当前结余 ${assertion.closing}）`,
      evidence: `accountId=${account.accountId}, closing=${assertion.closing}`,
    })
  }
}

function scanAccountBalanceLines(
  accounts: readonly AccountRecord[],
  lines: readonly string[],
  chapterNumber: number,
  findings: AccountSlotGuardFinding[],
): void {
  if (accounts.length === 0) return
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!
    for (const account of accounts) {
      const labels = [account.name, ...(account.aliases ?? [])].filter(Boolean)
      if (!labels.some((label) => line.includes(label))) continue
      const remainMatch = BALANCE_REMAIN_RE.exec(line)
      if (!remainMatch) continue
      const reportedClosing = Number.parseFloat(remainMatch[1]!)
      if (!Number.isFinite(reportedClosing)) continue
      const spendMatch = BALANCE_DELTA_SPEND_RE.exec(line)
      const gainMatch = BALANCE_DELTA_GAIN_RE.exec(line)
      let delta: number | undefined
      if (spendMatch && !gainMatch) delta = -Number.parseFloat(spendMatch[1]!)
      else if (gainMatch && !spendMatch) delta = Number.parseFloat(gainMatch[1]!)
      else if (spendMatch && gainMatch) {
        delta = Number.parseFloat(gainMatch[1]!) - Number.parseFloat(spendMatch[1]!)
      }
      if (delta !== undefined) {
        checkBalanceAssertion(
          account,
          { accountId: account.accountId, opening: account.balance, delta, closing: reportedClosing, lineNumber: i + 1 },
          chapterNumber,
          findings,
        )
      } else if (account.allowNegative !== true && reportedClosing < -DECIMAL_EPSILON) {
        checkBalanceAssertion(
          account,
          { accountId: account.accountId, closing: reportedClosing, lineNumber: i + 1 },
          chapterNumber,
          findings,
        )
      }
    }
  }
}

function applyInlineSlotSwap(
  group: PersistentSlotGroup,
  equippedSet: Set<string>,
  line: string,
  lineNumber: number,
  chapterNumber: number,
  findings: AccountSlotGuardFinding[],
): void {
  if (!SLOT_SWAP_VERB_RE.test(line)) return
  const allKnown = [...new Set([...group.equipped, ...(group.knownPool ?? [])])]
  for (const clause of line.split(CLAUSE_SPLIT_RE)) {
    if (!SLOT_SWAP_VERB_RE.test(clause) || CAST_NEGATION_RE.test(clause)) continue
    const unequipIdx = /(?:换出|换下|卸下|取下)/.exec(clause)?.index
    const equipIdx = /(?:换上|装上|装配|嵌入|替换成|改换为)/.exec(clause)?.index
    const foundItems = allKnown
      .map((item) => {
        const label = collectItemAliases(group, item).find((l) => clause.includes(l))
        return label ? { item, idx: clause.indexOf(label) } : null
      })
      .filter((x): x is { item: string; idx: number } => x !== null)
      .sort((a, b) => a.idx - b.idx)

    for (const hit of foundItems) {
      if (unequipIdx !== undefined && (equipIdx === undefined || hit.idx < equipIdx)) {
        equippedSet.delete(hit.item)
      } else if (equipIdx !== undefined) {
        equippedSet.add(hit.item)
      }
    }
  }
  if (equippedSet.size > group.capacity) {
    findings.push({
      code: "slot_capacity_exceeded",
      severity: "P0",
      subject: group.slotGroupId,
      chapterNumber,
      lineNumber,
      message: `常驻槽位「${group.name}」第 ${lineNumber} 行装配数（${equippedSet.size}）超出固定容量 ${group.capacity}`,
      evidence: `slotGroupId=${group.slotGroupId}, equipped=[${[...equippedSet].join(",")}], capacity=${group.capacity}`,
    })
  }
}

function initActiveSlotGroups(
  groups: readonly PersistentSlotGroup[],
  chapterNumber: number,
  findings: AccountSlotGuardFinding[],
): Map<string, Set<string>> {
  const activeByGroup = new Map<string, Set<string>>()
  for (const group of groups) {
    const initial = new Set(group.equipped)
    if (initial.size > group.capacity) {
      findings.push({
        code: "slot_capacity_exceeded",
        severity: "P0",
        subject: group.slotGroupId,
        chapterNumber,
        message: `常驻槽位「${group.name}」当前常驻数量（${initial.size}）超出固定容量 ${group.capacity}`,
        evidence: `slotGroupId=${group.slotGroupId}, equipped=[${[...initial].join(",")}], capacity=${group.capacity}`,
      })
    }
    activeByGroup.set(group.slotGroupId, initial)
  }
  return activeByGroup
}

function applyExplicitSlotSwaps(
  groups: readonly PersistentSlotGroup[],
  activeByGroup: Map<string, Set<string>>,
  swaps: readonly NonNullable<AccountAndSlotActionInput["slotSwaps"]>[number][],
  chapterNumber: number,
  findings: AccountSlotGuardFinding[],
): void {
  for (const swap of swaps) {
    const group = groups.find((g) => g.slotGroupId === swap.slotGroupId)
    const set = activeByGroup.get(swap.slotGroupId)
    if (!group || !set) continue
    if (swap.removeItem) set.delete(swap.removeItem)
    set.add(swap.equipItem)
    if (set.size > group.capacity) {
      findings.push({
        code: "slot_capacity_exceeded",
        severity: "P0",
        subject: group.slotGroupId,
        chapterNumber,
        ...(swap.lineNumber !== undefined ? { lineNumber: swap.lineNumber } : {}),
        message: `常驻槽位「${group.name}」换槽后超出固定容量 ${group.capacity}（当前 ${set.size} 个）`,
        evidence: `slotGroupId=${group.slotGroupId}, equipped=[${[...set].join(",")}]`,
      })
    }
  }
}

function checkExplicitSkillSlotUsages(
  groups: readonly PersistentSlotGroup[],
  activeByGroup: Map<string, Set<string>>,
  usages: readonly NonNullable<AccountAndSlotActionInput["skillUsages"]>[number][],
  chapterNumber: number,
  findings: AccountSlotGuardFinding[],
): void {
  for (const usage of usages) {
    for (const group of groups) {
      const set = activeByGroup.get(group.slotGroupId)!
      const known = new Set([...(group.knownPool ?? []), ...group.equipped])
      if (!known.has(usage.skillName) || set.has(usage.skillName)) continue
      findings.push({
        code: "unequipped_slot_use",
        severity: "P0",
        subject: usage.skillName,
        chapterNumber,
        ...(usage.lineNumber !== undefined ? { lineNumber: usage.lineNumber } : {}),
        message: `未换槽强用未装配技能/装备「${usage.skillName}」（常驻槽位「${group.name}」当前仅装配：[${[...set].join("、")}]）`,
        evidence: `slotGroupId=${group.slotGroupId}, skill=${usage.skillName}, equipped=[${[...set].join(",")}]`,
      })
    }
  }
}

function checkInlineSlotUsageLine(
  groups: readonly PersistentSlotGroup[],
  activeByGroup: Map<string, Set<string>>,
  line: string,
  lineNumber: number,
  chapterNumber: number,
  findings: AccountSlotGuardFinding[],
): void {
  const isCast = CAST_VERB_RE.test(line) && !CAST_NEGATION_RE.test(line)
  for (const group of groups) {
    const set = activeByGroup.get(group.slotGroupId)!
    applyInlineSlotSwap(group, set, line, lineNumber, chapterNumber, findings)
    if (!isCast) continue
    const unequippedPool = (group.knownPool ?? []).filter((item) => !set.has(item))
    const hitItem = unequippedPool.length > 0 ? findMatchingItemInText(line, unequippedPool, group) : null
    if (!hitItem) continue
    findings.push({
      code: "unequipped_slot_use",
      severity: "P0",
      subject: hitItem,
      chapterNumber,
      lineNumber,
      message: `第 ${lineNumber} 行未换槽强用未装配技能/装备「${hitItem}」（常驻槽位「${group.name}」当前仅装配：[${[...set].join("、")}]）`,
      evidence: `line=${lineNumber}, slotGroupId=${group.slotGroupId}, skill=${hitItem}, equipped=[${[...set].join(",")}]`,
    })
  }
}

function evaluatePersistentSlots(
  groups: readonly PersistentSlotGroup[],
  lines: readonly string[],
  input: AccountAndSlotActionInput,
  chapterNumber: number,
  findings: AccountSlotGuardFinding[],
): Record<string, string[]> {
  const activeByGroup = initActiveSlotGroups(groups, chapterNumber, findings)
  applyExplicitSlotSwaps(groups, activeByGroup, input.slotSwaps ?? [], chapterNumber, findings)
  checkExplicitSkillSlotUsages(groups, activeByGroup, input.skillUsages ?? [], chapterNumber, findings)
  for (let i = 0; i < lines.length; i += 1) {
    checkInlineSlotUsageLine(groups, activeByGroup, lines[i]!, i + 1, chapterNumber, findings)
  }
  const slotPreview: Record<string, string[]> = {}
  for (const [id, set] of activeByGroup.entries()) {
    slotPreview[id] = [...set]
  }
  return slotPreview
}

function resolveEffectiveCooldownRemaining(cd: SkillCooldownRecord, chapterNumber: number): number {
  if (cd.unit === "chapter") {
    if (cd.readyAtChapter !== undefined) {
      return Math.max(0, cd.readyAtChapter - chapterNumber)
    }
    if (cd.lastUsedChapter !== undefined) {
      return Math.max(0, cd.lastUsedChapter + cd.cooldownDuration - chapterNumber)
    }
  }
  return Math.max(0, cd.remaining)
}

interface ResolvedSkillUsage {
  name: string
  lineNumber?: number
  turnIndex?: number
}

function collectUsedSkillsForGuard(
  store: AccountStateStore,
  lines: readonly string[],
  input: AccountAndSlotActionInput,
): ResolvedSkillUsage[] {
  const usedSkills: ResolvedSkillUsage[] = (input.skillUsages ?? []).map((u) => ({
    name: u.skillName,
    lineNumber: u.lineNumber,
    turnIndex: u.turnIndex,
  }))
  const skillLabels = new Map<string, string[]>()
  for (const cd of store.cooldowns) {
    skillLabels.set(cd.skillName, [cd.skillName, ...(cd.aliases ?? [])])
  }
  for (const pool of store.resourcePools) {
    for (const skill of Object.keys(pool.skillCosts ?? {})) {
      if (!skillLabels.has(skill)) skillLabels.set(skill, [skill])
    }
  }
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!
    if (!CAST_VERB_RE.test(line) || CAST_NEGATION_RE.test(line)) continue
    for (const [skillName, labels] of skillLabels.entries()) {
      if (labels.some((l) => line.includes(l))) {
        usedSkills.push({ name: skillName, lineNumber: i + 1 })
      }
    }
  }
  return usedSkills
}

function evaluateSkillCooldowns(
  cooldowns: readonly SkillCooldownRecord[],
  usedSkills: readonly ResolvedSkillUsage[],
  chapterNumber: number,
  findings: AccountSlotGuardFinding[],
): void {
  const seenTurnUse = new Map<string, number>()
  for (const usage of usedSkills) {
    const cd = cooldowns.find(
      (c) => c.skillName === usage.name || (c.aliases ?? []).includes(usage.name),
    )
    if (!cd) continue
    const effectiveRem = resolveEffectiveCooldownRemaining(cd, chapterNumber)
    const prevTurn = seenTurnUse.get(cd.skillId)
    const turnConflict =
      cd.unit === "turn"
      && usage.turnIndex !== undefined
      && prevTurn !== undefined
      && usage.turnIndex - prevTurn < cd.cooldownDuration
    const stillCooling =
      cd.unit === "turn" && usage.turnIndex !== undefined
        ? usage.turnIndex < effectiveRem
        : effectiveRem > 0
    if (stillCooling || turnConflict) {
      findings.push({
        code: "cooldown_not_ready",
        severity: "P0",
        subject: cd.skillName,
        chapterNumber,
        ...(usage.lineNumber !== undefined ? { lineNumber: usage.lineNumber } : {}),
        message: `技能「${cd.skillName}」尚在冷却中（剩余 ${effectiveRem} ${cd.unit === "chapter" ? "章" : "回合"}），禁止强行发动`,
        evidence: `skillId=${cd.skillId}, unit=${cd.unit}, remaining=${effectiveRem}, cooldownDuration=${cd.cooldownDuration}`,
      })
    }
    if (usage.turnIndex !== undefined) seenTurnUse.set(cd.skillId, usage.turnIndex)
  }
}

function applyPoolDrawdown(
  poolRemaining: Map<string, number>,
  pool: ResourcePoolRecord,
  cost: number,
  reasonLabel: string,
  chapterNumber: number,
  findings: AccountSlotGuardFinding[],
  lineNumber?: number,
): void {
  const before = poolRemaining.get(pool.poolId) ?? pool.current
  const after = roundDecimal(before - cost)
  const floor = pool.min ?? 0
  if (pool.allowNegative !== true && after + DECIMAL_EPSILON < floor) {
    findings.push({
      code: "resource_pool_insufficient",
      severity: "P0",
      subject: pool.poolId,
      chapterNumber,
      ...(lineNumber !== undefined ? { lineNumber } : {}),
      message: `资源池「${pool.name}」不足：当前余量 ${before}${pool.unit ?? ""}，${reasonLabel}需消耗 ${cost}${pool.unit ?? ""}（扣减后 ${after} < 下限 ${floor}）`,
      evidence: `poolId=${pool.poolId}, available=${before}, cost=${cost}, floor=${floor}`,
    })
  }
  poolRemaining.set(pool.poolId, after)
}

function evaluateResourcePoolDrawdowns(
  pools: readonly ResourcePoolRecord[],
  lines: readonly string[],
  usedSkills: readonly ResolvedSkillUsage[],
  input: AccountAndSlotActionInput,
  chapterNumber: number,
  findings: AccountSlotGuardFinding[],
): void {
  const poolRemaining = new Map<string, number>(pools.map((p) => [p.poolId, p.current]))
  for (const ded of input.poolDeductions ?? []) {
    const pool = pools.find((p) => p.poolId === ded.poolId)
    if (pool && ded.amount > 0) {
      const label = ded.skillName ? `发动「${ded.skillName}」` : "扣减"
      applyPoolDrawdown(poolRemaining, pool, ded.amount, label, chapterNumber, findings, ded.lineNumber)
    }
  }
  for (const usage of usedSkills) {
    for (const pool of pools) {
      const cost = pool.skillCosts?.[usage.name]
      if (cost !== undefined && cost > 0) {
        applyPoolDrawdown(poolRemaining, pool, cost, `发动「${usage.name}」`, chapterNumber, findings, usage.lineNumber)
      }
    }
  }
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!
    if (CAST_NEGATION_RE.test(line)) continue
    const spendMatch = BALANCE_DELTA_SPEND_RE.exec(line)
    if (!spendMatch) continue
    const amount = Number.parseFloat(spendMatch[1]!)
    if (!Number.isFinite(amount) || amount <= 0) continue
    for (const pool of pools) {
      const labels = [pool.name, ...(pool.aliases ?? [])]
      if (labels.some((l) => line.includes(l))) {
        applyPoolDrawdown(poolRemaining, pool, amount, `第 ${i + 1} 行文本扣减`, chapterNumber, findings, i + 1)
      }
    }
  }
}

function evaluateCooldownsAndPools(
  store: AccountStateStore,
  lines: readonly string[],
  input: AccountAndSlotActionInput,
  chapterNumber: number,
  findings: AccountSlotGuardFinding[],
): void {
  const usedSkills = collectUsedSkillsForGuard(store, lines, input)
  evaluateSkillCooldowns(store.cooldowns, usedSkills, chapterNumber, findings)
  evaluateResourcePoolDrawdowns(store.resourcePools, lines, usedSkills, input, chapterNumber, findings)
}

/**
 * 确定性校验运行时多账户余额、跨章常驻槽位、冷却与资源池（零 LLM、零写盘）。
 */
export function evaluateAccountAndSlotGuard(
  state: AccountStateStore,
  chapterNumber: number,
  textOrActions: string | AccountAndSlotActionInput,
): AccountAndSlotGuardReport {
  const input: AccountAndSlotActionInput =
    typeof textOrActions === "string" ? { text: textOrActions } : textOrActions
  const lines = (input.text ?? "").split(/\r?\n/)
  const findings: AccountSlotGuardFinding[] = []

  // 1) Multi-account balance assertions & text scan
  for (const assertion of input.balanceAssertions ?? []) {
    const account = state.accounts.find((a) => a.accountId === assertion.accountId)
    if (account) checkBalanceAssertion(account, assertion, chapterNumber, findings)
  }
  scanAccountBalanceLines(state.accounts, lines, chapterNumber, findings)

  // 2) Cross-chapter persistent slots
  const updatedSlotPreview = evaluatePersistentSlots(
    state.persistentSlots,
    lines,
    input,
    chapterNumber,
    findings,
  )

  // 3) Cooldowns & Resource pools
  evaluateCooldownsAndPools(state, lines, input, chapterNumber, findings)

  const errorCount = findings.filter((f) => f.severity === "P0").length
  const warningCount = findings.filter((f) => f.severity === "P1").length
  return {
    passed: errorCount === 0,
    errorCount,
    warningCount,
    findings,
    updatedSlotPreview,
  }
}

// ── 复式账本机械门控对账桥（复用 double-entry-ledger-validator） ────────

function buildChapterLedgersFromAccountState(store: AccountStateStore): ChapterDeterministicLedger[] {
  const byChapter = new Map<number, ChapterLedgerBalanceTrack[]>()
  for (const account of store.accounts) {
    for (const tx of account.transactions) {
      const list = byChapter.get(tx.chapter) ?? []
      list.push({
        accountKey: account.accountId,
        opening: tx.opening,
        delta: tx.delta,
        closing: tx.closing,
        ...(account.unit ? { unit: account.unit } : {}),
        ...(account.kind ? { kind: account.kind } : {}),
        ...(account.monotonicNonDecreasing !== undefined
          ? { monotonicNonDecreasing: account.monotonicNonDecreasing }
          : {}),
      })
      byChapter.set(tx.chapter, list)
    }
  }
  return [...byChapter.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([chapter, balances]) => ({ chapter, balances }))
}

/**
 * 复用 `reconcileDoubleEntryLedgers` 对 `.novel/account-state.json` 执行跨章复式平账与期末余额对齐校验。
 */
export function reconcileLedgerForMechanicalGate(
  state: AccountStateStore,
  options?: ReconcileLedgerForMechanicalGateOptions,
): MechanicalLedgerReconciliationReport {
  const derivedLedgers = buildChapterLedgersFromAccountState(state)
  const mergedLedgers = [...derivedLedgers, ...(options?.additionalLedgers ?? [])]
  const doubleEntry = reconcileDoubleEntryLedgers({
    ...(options?.volumes && options.volumes.length > 0 ? { volumes: options.volumes } : {}),
    ...(mergedLedgers.length > 0 ? { ledgers: mergedLedgers } : {}),
    ...(options?.characterQuotas && options.characterQuotas.length > 0
      ? { characterQuotas: options.characterQuotas }
      : {}),
  })

  const balanceDriftFindings: AccountSlotGuardFinding[] = []
  for (const account of state.accounts) {
    if (account.transactions.length === 0) continue
    const sortedTx = [...account.transactions].sort((a, b) => a.chapter - b.chapter)
    const lastTx = sortedTx[sortedTx.length - 1]!
    if (Math.abs(lastTx.closing - account.balance) > DECIMAL_EPSILON) {
      balanceDriftFindings.push({
        code: "balance_arithmetic_mismatch",
        severity: "P0",
        subject: account.accountId,
        chapterNumber: lastTx.chapter,
        message: `账本「${account.name}」当前余额（${account.balance}）与最后一笔流水（第 ${lastTx.chapter} 章期末 ${lastTx.closing}）不一致`,
        evidence: `accountId=${account.accountId}, storeBalance=${account.balance}, lastTxClosing=${lastTx.closing}`,
      })
    }
    if (account.allowNegative !== true && account.balance < -DECIMAL_EPSILON) {
      balanceDriftFindings.push({
        code: "balance_negative_forbidden",
        severity: "P0",
        subject: account.accountId,
        chapterNumber: lastTx.chapter,
        message: `账本「${account.name}」期末余额为负（${account.balance}），违反非负约束`,
        evidence: `accountId=${account.accountId}, balance=${account.balance}`,
      })
    }
  }

  const errorCount = doubleEntry.errorCount + balanceDriftFindings.filter((f) => f.severity === "P0").length
  const warningCount = doubleEntry.warningCount + balanceDriftFindings.filter((f) => f.severity === "P1").length
  return {
    ok: errorCount === 0,
    errorCount,
    warningCount,
    doubleEntry,
    balanceDriftFindings,
  }
}

/** `.novel/account-state.json` 单一写入者存储操作门面（持久化读写与状态机演进）。 */
export const accountStateStore = {
  schemaVersion: ACCOUNT_STATE_SCHEMA_VERSION,
  filePath: accountStateFilePath,
  createEmpty: createEmptyAccountStateStore,
  normalize: normalizeAccountStateStore,
  load: loadAccountStateStore,
  save: saveAccountStateStore,
  recordTransaction: recordAccountTransaction,
  swapSlot: swapPersistentSlot,
  advanceCooldowns,
} as const
