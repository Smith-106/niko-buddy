// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 声明式不变量扩展规则模块（Issue #155.2）：
 * - LoadoutSlotRule：角色携带/多孔法器装配上限、互斥槽位、单槽位白/黑名单与 ResourceLedger 携带状态核验
 * - PoolIsolationRule：双能量池 / 双资金池（私账 vs 公库/托管专户）隔离与授权划转核验
 * - CurrencyFxTable：多轨货币（固定/区间）汇率换算算术核验
 *
 * 100% 零 LLM、确定性、按行定位。
 */

import type { ResourceEntry, ResourceLedgerStore } from "../memory/resource-ledger"

export type CommerceInvariantSeverity = "P0" | "P1"

export type CommerceInvariantFindingKind = "loadout_slot" | "pool_isolation" | "currency_fx"

export interface CommerceInvariantFinding {
  ruleId: string
  kind: CommerceInvariantFindingKind
  severity: CommerceInvariantSeverity
  message: string
  lineNumber?: number
  evidence?: string
}

export interface LoadoutSlotDefinition {
  /** 槽位标识或名称（如 "三号孔" / "主手" / "坐骑位"）。 */
  slotId: string
  aliases?: string[]
  /** 仅允许装配的物品白名单（可选）。 */
  allowedItems?: string[]
  /** 禁止装配的物品黑名单（可选）。 */
  forbiddenItems?: string[]
  /** 单槽位并发上限，默认 1（独占槽位）。 */
  maxItems?: number
}

export interface LoadoutSlotRule {
  id: string
  name: string
  /** 适用角色名或实体 ID（可选；与 ResourceEntry.holderEntityId / currentHolder 对齐）。 */
  character?: string
  characterAliases?: string[]
  /** 同时携带/装配/激活装备槽位总上限（可选）。 */
  maxSlots?: number
  /** 受管辖的装备/道具名称清单（可选）。 */
  trackedItems?: string[]
  /** 互斥装备组（同句/同场景禁止同时手持/激发，如 [["玄铁重剑", "裂天巨斧"]]）。 */
  exclusiveGroups?: string[][]
  /** 具名多孔/分区槽位定义（如 "三号孔" 禁装 "五号印"）。 */
  slots?: LoadoutSlotDefinition[]
  /** 是否结合 ResourceLedger 校验未随身携带（stowed/loaned/consumed/destroyed）物品误用，默认 true。 */
  enforceCarriedState?: boolean
  activeChapters?: [number, number]
  severity?: CommerceInvariantSeverity
}

export interface IsolatedPoolSpec {
  /** 池标识（如 "personal" / "sect" / "permanent_dao" / "rechargeable_qi"）。 */
  poolId: string
  /** 池主称谓（如 "个人私账" / "宗门公库" / "永久道行池"）。 */
  name: string
  aliases?: string[]
  /** 是否禁止直接扣减/支出（如永久道行池永不扣血、托管专户禁直接划扣）。 */
  forbidDirectDrawdown?: boolean
  /** 该池禁止流向的用途关键词（如 ["私用", "个人挥霍"]）。 */
  restrictedPurposes?: string[]
}

export interface PoolIsolationRule {
  id: string
  name: string
  /** 受隔离的资金/能量池列表（至少 2 个池，或至少 1 个配置 forbidDirectDrawdown/restrictedPurposes 的受保护池）。 */
  pools: IsolatedPoolSpec[]
  /** 禁止未经授权的跨池支取/垫付/挪用（默认 true）。 */
  forbidCrossPoolDrawdown?: boolean
  /** 允许合法跨池划转的显式审批/转账短语（命中同句或相邻段内前一行即豁免）。 */
  authorizedTransferPhrases?: string[]
  /** 是否禁止混称两池（默认 true）。 */
  forbidConflation?: boolean
  activeChapters?: [number, number]
  severity?: CommerceInvariantSeverity
}

export interface CurrencyUnitSpec {
  /** 规范货币名称（如 "灵石" / "银两" / "铜钱" / "金币"）。 */
  currency: string
  /** 文本别名/单位（如 ["银子", "白银", "两银子"] / ["文", "铜板"]）。 */
  aliases?: string[]
  /** 相对基准货币的固定/基准汇率（1 本币 = rateToBase 基准币，必须 > 0）。 */
  rateToBase: number
  /** 可选浮动汇率下限（必须 > 0 且 <= rateToBase）。 */
  minRateToBase?: number
  /** 可选浮动汇率上限（必须 >= rateToBase）。 */
  maxRateToBase?: number
}

export interface CurrencyFxTable {
  id: string
  name: string
  /** 基准记账货币名称（如 "铜钱" / "银两"）。 */
  baseCurrency: string
  /** 各币种相对基准货币换算率表（至少 2 种货币）。 */
  currencies: CurrencyUnitSpec[]
  /** 相对容差比例（如 0.01 表示 1%，默认 0.005）。 */
  relativeTolerance?: number
  /** 目标币种绝对舍入容差（默认 0）。 */
  absoluteTolerance?: number
  activeChapters?: [number, number]
  severity?: CommerceInvariantSeverity
}

export interface CommerceInvariantsConfigSlice {
  loadoutSlotRules?: LoadoutSlotRule[]
  poolIsolationRules?: PoolIsolationRule[]
  currencyFxTables?: CurrencyFxTable[]
}

export interface EvaluateCommerceInvariantsInput {
  chapterNumber?: number
  lines: readonly string[]
  lineScopes: readonly { sceneIndex: number; paraIndex: number }[]
  config: CommerceInvariantsConfigSlice
  resourceLedger?: ResourceLedgerStore
  parseNumber: (raw: string) => number | null
}

// ── 通用纯辅助函数 ────────────────────────────────────────────────────────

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

function asSeverity(raw: unknown): CommerceInvariantSeverity | undefined {
  return raw === "P0" || raw === "P1" ? raw : undefined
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

function isChapterActive(chapterNumber: number | undefined, range?: [number, number]): boolean {
  if (!range) return true
  if (chapterNumber === undefined) return false
  const [from, to] = range[0] <= range[1] ? range : [range[1], range[0]]
  return chapterNumber >= from && chapterNumber <= to
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function buildSnippet(line: string, index: number, length: number): string {
  return line.slice(Math.max(0, index - 16), Math.min(line.length, index + length + 16)).trim()
}

// ── Normalizers ──────────────────────────────────────────────────────────

function normalizeLoadoutSlotDefinition(raw: unknown): LoadoutSlotDefinition | null {
  const r = asRecord(raw)
  const slotId = r ? asOptStr(r.slotId) : undefined
  if (!r || !slotId) return null
  const aliases = cleanStringArray(r.aliases)
  const allowedItems = cleanStringArray(r.allowedItems)
  const forbiddenItems = cleanStringArray(r.forbiddenItems)
  const maxItems = asPositiveInt(r.maxItems)
  return {
    slotId,
    ...(aliases.length > 0 ? { aliases } : {}),
    ...(allowedItems.length > 0 ? { allowedItems } : {}),
    ...(forbiddenItems.length > 0 ? { forbiddenItems } : {}),
    ...(maxItems !== undefined ? { maxItems } : {}),
  }
}

function normalizeExclusiveGroups(raw: unknown): string[][] {
  if (!Array.isArray(raw)) return []
  const groups: string[][] = []
  for (const item of raw) {
    const cleaned = cleanStringArray(item)
    if (cleaned.length >= 2) groups.push(cleaned)
  }
  return groups
}

export function normalizeLoadoutSlotRule(raw: unknown): LoadoutSlotRule | null {
  const r = asRecord(raw)
  if (!r) return null
  const id = asOptStr(r.id)
  const name = asOptStr(r.name)
  if (!id || !name) return null
  const character = asOptStr(r.character)
  const characterAliases = cleanStringArray(r.characterAliases)
  const maxSlots = asPositiveInt(r.maxSlots)
  const trackedItems = cleanStringArray(r.trackedItems)
  const exclusiveGroups = normalizeExclusiveGroups(r.exclusiveGroups)
  const slots = Array.isArray(r.slots)
    ? r.slots.map(normalizeLoadoutSlotDefinition).filter((s): s is LoadoutSlotDefinition => s !== null)
    : []
  const enforceCarriedState = typeof r.enforceCarriedState === "boolean" ? r.enforceCarriedState : undefined
  if (
    maxSlots === undefined &&
    exclusiveGroups.length === 0 &&
    slots.length === 0 &&
    enforceCarriedState === false
  ) {
    return null
  }
  const activeChapters = normalizeChapterRange(r.activeChapters)
  const severity = asSeverity(r.severity)
  return {
    id,
    name,
    ...(character ? { character } : {}),
    ...(characterAliases.length > 0 ? { characterAliases } : {}),
    ...(maxSlots !== undefined ? { maxSlots } : {}),
    ...(trackedItems.length > 0 ? { trackedItems } : {}),
    ...(exclusiveGroups.length > 0 ? { exclusiveGroups } : {}),
    ...(slots.length > 0 ? { slots } : {}),
    ...(enforceCarriedState !== undefined ? { enforceCarriedState } : {}),
    ...(activeChapters ? { activeChapters } : {}),
    ...(severity ? { severity } : {}),
  }
}

function normalizeIsolatedPoolSpec(raw: unknown): IsolatedPoolSpec | null {
  const r = asRecord(raw)
  const poolId = r ? asOptStr(r.poolId) : undefined
  const name = r ? asOptStr(r.name) : undefined
  if (!r || !poolId || !name) return null
  const aliases = cleanStringArray(r.aliases)
  const restrictedPurposes = cleanStringArray(r.restrictedPurposes)
  return {
    poolId,
    name,
    ...(aliases.length > 0 ? { aliases } : {}),
    ...(r.forbidDirectDrawdown === true ? { forbidDirectDrawdown: true } : {}),
    ...(restrictedPurposes.length > 0 ? { restrictedPurposes } : {}),
  }
}

export function normalizePoolIsolationRule(raw: unknown): PoolIsolationRule | null {
  const r = asRecord(raw)
  if (!r) return null
  const id = asOptStr(r.id)
  const name = asOptStr(r.name)
  if (!id || !name || !Array.isArray(r.pools)) return null
  const pools = r.pools.map(normalizeIsolatedPoolSpec).filter((p): p is IsolatedPoolSpec => p !== null)
  const hasSingleProtected = pools.some((p) => p.forbidDirectDrawdown || (p.restrictedPurposes?.length ?? 0) > 0)
  if (pools.length < 2 && !hasSingleProtected) return null
  const authorizedTransferPhrases = cleanStringArray(r.authorizedTransferPhrases)
  const activeChapters = normalizeChapterRange(r.activeChapters)
  const severity = asSeverity(r.severity)
  return {
    id,
    name,
    pools,
    ...(typeof r.forbidCrossPoolDrawdown === "boolean" ? { forbidCrossPoolDrawdown: r.forbidCrossPoolDrawdown } : {}),
    ...(authorizedTransferPhrases.length > 0 ? { authorizedTransferPhrases } : {}),
    ...(typeof r.forbidConflation === "boolean" ? { forbidConflation: r.forbidConflation } : {}),
    ...(activeChapters ? { activeChapters } : {}),
    ...(severity ? { severity } : {}),
  }
}

function normalizeCurrencyUnitSpec(raw: unknown): CurrencyUnitSpec | null {
  const r = asRecord(raw)
  const currency = r ? asOptStr(r.currency) : undefined
  const rateToBase = r ? asFiniteNum(r.rateToBase) : undefined
  if (!r || !currency || rateToBase === undefined || rateToBase <= 0) return null
  const aliases = cleanStringArray(r.aliases)
  const rawMin = asFiniteNum(r.minRateToBase)
  const rawMax = asFiniteNum(r.maxRateToBase)
  const minRateToBase = rawMin !== undefined && rawMin > 0 && rawMin <= rateToBase ? rawMin : undefined
  const maxRateToBase = rawMax !== undefined && rawMax >= rateToBase ? rawMax : undefined
  return {
    currency,
    rateToBase,
    ...(aliases.length > 0 ? { aliases } : {}),
    ...(minRateToBase !== undefined ? { minRateToBase } : {}),
    ...(maxRateToBase !== undefined ? { maxRateToBase } : {}),
  }
}

export function normalizeCurrencyFxTable(raw: unknown): CurrencyFxTable | null {
  const r = asRecord(raw)
  if (!r) return null
  const id = asOptStr(r.id)
  const name = asOptStr(r.name)
  const baseCurrency = asOptStr(r.baseCurrency)
  if (!id || !name || !baseCurrency || !Array.isArray(r.currencies)) return null
  const currencies = r.currencies.map(normalizeCurrencyUnitSpec).filter((c): c is CurrencyUnitSpec => c !== null)
  if (currencies.length < 2) return null
  const rawRel = asFiniteNum(r.relativeTolerance)
  const rawAbs = asFiniteNum(r.absoluteTolerance)
  const relativeTolerance = rawRel !== undefined && rawRel >= 0 && rawRel <= 1 ? rawRel : undefined
  const absoluteTolerance = rawAbs !== undefined && rawAbs >= 0 ? rawAbs : undefined
  const activeChapters = normalizeChapterRange(r.activeChapters)
  const severity = asSeverity(r.severity)
  return {
    id,
    name,
    baseCurrency,
    currencies,
    ...(relativeTolerance !== undefined ? { relativeTolerance } : {}),
    ...(absoluteTolerance !== undefined ? { absoluteTolerance } : {}),
    ...(activeChapters ? { activeChapters } : {}),
    ...(severity ? { severity } : {}),
  }
}

// ── 1. LoadoutSlotRule 确定性评估 ─────────────────────────────────────────

const ACTIVE_EQUIP_USE_RE =
  /手持|握着|紧握|拔出|抽出|祭出|激发|催动|挥舞|挥动|举起|装备|装配|佩戴|随身携带|挂载|嵌入|插入|亮出|掷出|扣动|启动|施展|动用|双持|左手.{0,10}右手|一手.{0,10}一手|同时.{0,8}(?:使用|亮起|催动|激发|祭出|佩戴|携带|装配)/
const SIMULTANEOUS_CUE_RE = /同时|双持|左手.{0,10}右手|一手.{0,10}一手|齐出|并举|一起/
const UNEQUIP_RE = /收起|卸下|放回|归鞘|脱下|放下|放入储物|存入/
const SWAP_RE = /换出|换上|改换|换成|取而代之/
const CLAUSE_SPLIT_RE = /[，,；;。！？!?]+/
const CHOICE_OR_NEGATION_RE = /不可同时|不能同时|严禁同时|并未|没有|未曾|未能|还是|或者|而非|而不是|舍弃/
const SLOT_FIT_VERB_RE = /装入|装着|装上|装进|装了|装|嵌入|嵌着|嵌进|插入|插着|插进|放入|挂入|挂着|配入|置于|扣入|塞入/
const SLOT_NEGATION_RE = /不可|不能|严禁|禁止|不得|并未|没装|未装|没嵌|未嵌|绝不/
const RETRIEVAL_VERB_RE = /取回|拿回|取出|领回|带回|重新带上|从.{0,10}(?:取出|拿出|取回|抱出|提出)/
const NON_USE_STOW_CONTEXT_RE = /寄存在|存放在|留在|放在.{0,8}(?:库房|储物|客栈|府中|箱中)|不在身上|没带|忘带|早已毁|已经掰断|早就毁/

function collectRuleKnownItems(rule: LoadoutSlotRule): string[] {
  const bag: string[] = [...(rule.trackedItems ?? [])]
  for (const grp of rule.exclusiveGroups ?? []) bag.push(...grp)
  for (const slot of rule.slots ?? []) {
    if (slot.allowedItems) bag.push(...slot.allowedItems)
    if (slot.forbiddenItems) bag.push(...slot.forbiddenItems)
  }
  return cleanStringArray(bag)
}

function findPresentItems(line: string, items: readonly string[]): string[] {
  const hits: string[] = []
  for (const item of items) {
    if (line.includes(item)) hits.push(item)
  }
  return hits
}

function isLineScopedToCharacter(line: string, rule: LoadoutSlotRule): boolean {
  if (!rule.character) return true
  const names = [rule.character, ...(rule.characterAliases ?? [])]
  return names.some((n) => line.includes(n))
}

function applySwapOnLine(
  line: string,
  activeInScene: ReadonlySet<string>,
  trackedItems: readonly string[],
): Set<string> {
  let next = new Set<string>(activeInScene)
  for (const clause of line.split(CLAUSE_SPLIT_RE)) {
    if (!clause.trim()) continue
    const items = findPresentItems(clause, trackedItems).sort((a, b) => clause.indexOf(a) - clause.indexOf(b))
    if (items.length === 0) continue
    const swapMatch = SWAP_RE.exec(clause)
    if (swapMatch) {
      if (swapMatch[0] === "取而代之") {
        next = new Set<string>(items.slice(-1))
        continue
      }
      const before = items.filter((item) => clause.indexOf(item) < swapMatch.index)
      const after = items.filter((item) => clause.indexOf(item) > swapMatch.index)
      if (before.length > 0) {
        for (const item of before) next.delete(item)
        for (const item of after) next.add(item)
      } else if (after.length > 0) {
        next = new Set<string>(after)
      }
    } else if (UNEQUIP_RE.test(clause) && !CHOICE_OR_NEGATION_RE.test(clause)) {
      for (const item of items) next.delete(item)
    } else if (ACTIVE_EQUIP_USE_RE.test(clause) && !CHOICE_OR_NEGATION_RE.test(clause)) {
      for (const item of items) next.add(item)
    }
  }
  return next
}

function applyUnequipOnLine(
  line: string,
  activeInScene: Set<string>,
  trackedItems: readonly string[],
): boolean {
  let hadEquip = false
  for (const clause of line.split(CLAUSE_SPLIT_RE)) {
    if (!clause.trim()) continue
    const items = findPresentItems(clause, trackedItems).sort((a, b) => clause.indexOf(a) - clause.indexOf(b))
    if (items.length === 0) continue
    const clauseNegated = CHOICE_OR_NEGATION_RE.test(clause) && !SIMULTANEOUS_CUE_RE.test(clause)
    const unequipMatch = !clauseNegated ? UNEQUIP_RE.exec(clause) : null
    const equipMatch = !clauseNegated ? ACTIVE_EQUIP_USE_RE.exec(clause) : null
    if (unequipMatch && equipMatch) {
      for (const item of items) {
        const idx = clause.indexOf(item)
        const unequipFirst = unequipMatch.index < equipMatch.index
        if ((unequipFirst && idx < equipMatch.index) || (!unequipFirst && idx > unequipMatch.index)) {
          activeInScene.delete(item)
        } else {
          activeInScene.add(item)
          hadEquip = true
        }
      }
    } else if (unequipMatch) {
      for (const item of items) activeInScene.delete(item)
    } else if (equipMatch) {
      for (const item of items) activeInScene.add(item)
      hadEquip = true
    }
  }
  return hadEquip
}

function pushSceneCapacityViolation(
  rule: LoadoutSlotRule,
  line: string,
  lineNumber: number,
  maxSlots: number,
  activeInScene: ReadonlySet<string>,
  severity: CommerceInvariantSeverity,
  detailPrefix: string,
  findings: CommerceInvariantFinding[],
): void {
  const itemsList = [...activeInScene]
  findings.push({
    ruleId: rule.id,
    kind: "loadout_slot",
    severity,
    lineNumber,
    evidence: `line=${lineNumber}, sceneCount=${itemsList.length} > maxSlots=${maxSlots}, items=[${itemsList.join(",")}]; snippet="${buildSnippet(line, 0, Math.min(line.length, 40))}"`,
    message: `装配槽位上限规则「${rule.name}」违例：第 ${lineNumber} 行${detailPrefix} ${itemsList.length} 件物品（${itemsList.join("、")}），超过上限 ${maxSlots}。`,
  })
}

function handleSwapOrUnequipLine(
  rule: LoadoutSlotRule,
  line: string,
  lineNumber: number,
  maxSlots: number,
  activeInScene: Set<string>,
  trackedItems: readonly string[],
  sceneReported: boolean,
  severity: CommerceInvariantSeverity,
  findings: CommerceInvariantFinding[],
): { handled: boolean; activeInScene: Set<string>; sceneReported: boolean } {
  if (SWAP_RE.test(line)) {
    const next = applySwapOnLine(line, activeInScene, trackedItems)
    if (next.size <= maxSlots) return { handled: true, activeInScene: next, sceneReported: false }
    if (!sceneReported) {
      pushSceneCapacityViolation(rule, line, lineNumber, maxSlots, next, severity, "换装后仍同时装配", findings)
    }
    return { handled: true, activeInScene: next, sceneReported: true }
  }
  if (!UNEQUIP_RE.test(line)) {
    return { handled: false, activeInScene, sceneReported }
  }
  const hadEquip = applyUnequipOnLine(line, activeInScene, trackedItems)
  if (activeInScene.size <= maxSlots) return { handled: true, activeInScene, sceneReported: false }
  if (hadEquip && !sceneReported) {
    pushSceneCapacityViolation(rule, line, lineNumber, maxSlots, activeInScene, severity, "所在场景累计同时装配/激活", findings)
    return { handled: true, activeInScene, sceneReported: true }
  }
  return { handled: true, activeInScene, sceneReported }
}

function evaluateLoadoutCapacity(
  rule: LoadoutSlotRule,
  lines: readonly string[],
  lineScopes: readonly { sceneIndex: number; paraIndex: number }[],
  trackedItems: readonly string[],
  severity: CommerceInvariantSeverity,
  findings: CommerceInvariantFinding[],
): void {
  if (rule.maxSlots === undefined || trackedItems.length === 0) return
  const maxSlots = rule.maxSlots
  let currentScene = -1
  let activeInScene = new Set<string>()
  let sceneReported = false

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!
    const sceneIdx = lineScopes[i]?.sceneIndex ?? 0
    if (sceneIdx !== currentScene) {
      currentScene = sceneIdx
      activeInScene = new Set<string>()
      sceneReported = false
    }
    const present = findPresentItems(line, trackedItems)
    if (present.length === 0) continue

    const transition = handleSwapOrUnequipLine(
      rule, line, i + 1, maxSlots, activeInScene, trackedItems, sceneReported, severity, findings,
    )
    activeInScene = transition.activeInScene
    sceneReported = transition.sceneReported
    if (transition.handled) continue

    const isNegated = CHOICE_OR_NEGATION_RE.test(line) && !SIMULTANEOUS_CUE_RE.test(line)
    if (isNegated || !ACTIVE_EQUIP_USE_RE.test(line)) continue

    if (present.length > maxSlots) {
      findings.push({
        ruleId: rule.id,
        kind: "loadout_slot",
        severity,
        lineNumber: i + 1,
        evidence: `line=${i + 1}, count=${present.length} > maxSlots=${maxSlots}, items=[${present.join(",")}]; snippet="${buildSnippet(line, 0, Math.min(line.length, 40))}"`,
        message: `装配槽位上限规则「${rule.name}」违例：第 ${i + 1} 行同时装备/动用 ${present.length} 件物品（${present.join("、")}），超过上限 ${maxSlots}。`,
      })
      sceneReported = true
      continue
    }

    if (!isLineScopedToCharacter(line, rule) && rule.character && activeInScene.size === 0) continue
    if (SIMULTANEOUS_CUE_RE.test(line)) {
      for (const item of present) activeInScene.add(item)
    } else {
      activeInScene = new Set<string>(present)
      sceneReported = false
    }
    if (activeInScene.size > maxSlots && !sceneReported) {
      const itemsList = [...activeInScene]
      findings.push({
        ruleId: rule.id,
        kind: "loadout_slot",
        severity,
        lineNumber: i + 1,
        evidence: `line=${i + 1}, sceneCount=${itemsList.length} > maxSlots=${maxSlots}, items=[${itemsList.join(",")}]; snippet="${buildSnippet(line, 0, Math.min(line.length, 40))}"`,
        message: `装配槽位上限规则「${rule.name}」违例：第 ${i + 1} 行所在场景累计同时装配/激活 ${itemsList.length} 件物品（${itemsList.join("、")}），未先卸下已超上限 ${maxSlots}。`,
      })
      sceneReported = true
    }
  }
}

function evaluateLoadoutExclusiveGroups(
  rule: LoadoutSlotRule,
  lines: readonly string[],
  severity: CommerceInvariantSeverity,
  findings: CommerceInvariantFinding[],
): void {
  const groups = rule.exclusiveGroups ?? []
  if (groups.length === 0) return
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!
    if (!ACTIVE_EQUIP_USE_RE.test(line)) continue
    if ((UNEQUIP_RE.test(line) || SWAP_RE.test(line)) && !SIMULTANEOUS_CUE_RE.test(line)) continue
    if (CHOICE_OR_NEGATION_RE.test(line) && !SIMULTANEOUS_CUE_RE.test(line)) continue
    for (const group of groups) {
      const present = findPresentItems(line, group)
      if (present.length < 2) continue
      findings.push({
        ruleId: rule.id,
        kind: "loadout_slot",
        severity,
        lineNumber: i + 1,
        evidence: `line=${i + 1}, exclusiveGroup=[${present.join(",")}]; snippet="${buildSnippet(line, line.indexOf(present[0]!), present[0]!.length)}"`,
        message: `互斥槽位规则「${rule.name}」违例：第 ${i + 1} 行同时手持/激发互斥装备「${present.join("」与「")}」。`,
      })
    }
  }
}

function checkNamedSlotLine(
  rule: LoadoutSlotRule,
  slot: LoadoutSlotDefinition,
  line: string,
  lineNumber: number,
  knownItems: readonly string[],
  severity: CommerceInvariantSeverity,
  findings: CommerceInvariantFinding[],
): void {
  const slotLabels = [slot.slotId, ...(slot.aliases ?? [])]
  if (!slotLabels.some((l) => line.includes(l))) return

  for (const clause of line.split(CLAUSE_SPLIT_RE)) {
    if (!clause.trim() || !slotLabels.some((l) => clause.includes(l))) continue
    if (SLOT_NEGATION_RE.test(clause) || !SLOT_FIT_VERB_RE.test(clause)) continue

    const forbidden = findPresentItems(clause, slot.forbiddenItems ?? [])
    for (const item of forbidden) {
      findings.push({
        ruleId: rule.id,
        kind: "loadout_slot",
        severity,
        lineNumber,
        evidence: `line=${lineNumber}, slot=${slot.slotId}, forbiddenItem=${item}; snippet="${buildSnippet(clause, clause.indexOf(item), item.length)}"`,
        message: `多孔槽位规则「${rule.name}」违例：第 ${lineNumber} 行将禁装物品「${item}」装配至槽位「${slot.slotId}」。`,
      })
    }

    const candidateItems = findPresentItems(clause, knownItems)
    if (slot.allowedItems && slot.allowedItems.length > 0) {
      const allowedSet = new Set(slot.allowedItems)
      const forbiddenSet = new Set(forbidden)
      for (const item of candidateItems) {
        if (allowedSet.has(item) || forbiddenSet.has(item)) continue
        findings.push({
          ruleId: rule.id,
          kind: "loadout_slot",
          severity,
          lineNumber,
          evidence: `line=${lineNumber}, slot=${slot.slotId}, disallowedItem=${item}, allowed=[${slot.allowedItems.join(",")}]; snippet="${buildSnippet(clause, clause.indexOf(item), item.length)}"`,
          message: `多孔槽位规则「${rule.name}」违例：第 ${lineNumber} 行槽位「${slot.slotId}」仅允许装配 [${slot.allowedItems.join("、")}]，检测到误装「${item}」。`,
        })
      }
    }

    const maxPerSlot = slot.maxItems ?? 1
    const hasClauseSwapOrUnequip = UNEQUIP_RE.test(clause) || SWAP_RE.test(clause)
    if (candidateItems.length > maxPerSlot && (!hasClauseSwapOrUnequip || SIMULTANEOUS_CUE_RE.test(clause))) {
      findings.push({
        ruleId: rule.id,
        kind: "loadout_slot",
        severity,
        lineNumber,
        evidence: `line=${lineNumber}, slot=${slot.slotId}, count=${candidateItems.length} > maxItems=${maxPerSlot}, items=[${candidateItems.join(",")}]`,
        message: `独占槽位规则「${rule.name}」违例：第 ${lineNumber} 行槽位「${slot.slotId}」同时装配 ${candidateItems.length} 件物品（${candidateItems.join("、")}），超过单槽上限 ${maxPerSlot}。`,
      })
    }
  }
}

const LEGACY_DESTROYED_RE = /已掰断|已损毁|已毁|已碎|已销毁|已报废/
const LEGACY_CONSUMED_RE = /已消耗|已用尽|已用完|已服下|已燃尽/
const LEGACY_LOANED_RE = /已借出|外借|暂借/
const LEGACY_STOWED_RE = /寄存|封存|存于|库房|入库/

function resolveEffectiveItemState(entry: ResourceEntry): string | undefined {
  if (typeof entry.itemState === "string" && entry.itemState.trim().length > 0) {
    return entry.itemState.trim().toLowerCase()
  }
  const holderText = entry.currentHolder || ""
  if (LEGACY_DESTROYED_RE.test(holderText)) return "destroyed"
  if (LEGACY_CONSUMED_RE.test(holderText)) return "consumed"
  if (LEGACY_LOANED_RE.test(holderText)) return "loaned"
  if (LEGACY_STOWED_RE.test(holderText)) return "stowed"
  return undefined
}

function entryMatchesRuleOwner(entry: ResourceEntry, rule: LoadoutSlotRule): boolean {
  if (!rule.character) return true
  const owners = [rule.character, ...(rule.characterAliases ?? [])]
  const holderId = entry.holderEntityId?.trim() ?? ""
  const rawHolder = entry.currentHolder?.trim() ?? ""
  return owners.some((o) => holderId === o || rawHolder === o || rawHolder.startsWith(`${o}(`) || rawHolder.startsWith(`${o}（`))
}

function scanLedgerEntryUsageOnLines(
  rule: LoadoutSlotRule,
  entry: ResourceEntry,
  itemNames: readonly string[],
  state: string,
  lines: readonly string[],
  severity: CommerceInvariantSeverity,
  findings: CommerceInvariantFinding[],
): void {
  const permanentGone = state === "destroyed" || state === "consumed"
  let retrieved = false
  const locDetail = entry.locationNote ? `（存放位置：${entry.locationNote}）` : ""
  const locEvidence = entry.locationNote ? `, locationNote=${entry.locationNote}` : ""

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!
    const matchedName = itemNames.find((n) => line.includes(n))
    if (!matchedName) continue
    if (!permanentGone && RETRIEVAL_VERB_RE.test(line)) {
      retrieved = true
      continue
    }
    if (retrieved && !permanentGone) continue
    if (NON_USE_STOW_CONTEXT_RE.test(line) || CHOICE_OR_NEGATION_RE.test(line)) continue
    if (!ACTIVE_EQUIP_USE_RE.test(line)) continue

    findings.push({
      ruleId: rule.id,
      kind: "loadout_slot",
      severity,
      lineNumber: i + 1,
      evidence: `line=${i + 1}, item=${entry.item}, itemState=${state}${locEvidence}; snippet="${buildSnippet(line, line.indexOf(matchedName), matchedName.length)}"`,
      message: `未随身物品误用「${rule.name}」：第 ${i + 1} 行直接动用「${matchedName}」，但资源账本记录其当前状态为「${state}」${locDetail}。`,
    })
  }
}

function evaluateLoadoutLedgerCarriedState(
  rule: LoadoutSlotRule,
  lines: readonly string[],
  resourceLedger: ResourceLedgerStore | undefined,
  severity: CommerceInvariantSeverity,
  findings: CommerceInvariantFinding[],
): void {
  if (rule.enforceCarriedState === false || !resourceLedger || resourceLedger.entries.length === 0) return
  const trackedSet = rule.trackedItems && rule.trackedItems.length > 0 ? new Set(rule.trackedItems) : null

  for (const entry of resourceLedger.entries) {
    if (!entry.item || !entryMatchesRuleOwner(entry, rule)) continue
    const itemNames = cleanStringArray([entry.item, ...(entry.aliases ?? [])])
    if (trackedSet && !itemNames.some((n) => trackedSet.has(n))) continue
    const state = resolveEffectiveItemState(entry)
    if (!state || state === "carried") continue
    scanLedgerEntryUsageOnLines(rule, entry, itemNames, state, lines, severity, findings)
  }
}

function evaluateSingleLoadoutRule(
  rule: LoadoutSlotRule,
  lines: readonly string[],
  lineScopes: readonly { sceneIndex: number; paraIndex: number }[],
  resourceLedger: ResourceLedgerStore | undefined,
  findings: CommerceInvariantFinding[],
): void {
  const severity: CommerceInvariantSeverity = rule.severity ?? "P0"
  const knownItems = collectRuleKnownItems(rule)
  const trackedForCap = rule.trackedItems && rule.trackedItems.length > 0 ? rule.trackedItems : knownItems

  evaluateLoadoutCapacity(rule, lines, lineScopes, trackedForCap, severity, findings)
  evaluateLoadoutExclusiveGroups(rule, lines, severity, findings)
  for (const slot of rule.slots ?? []) {
    for (let i = 0; i < lines.length; i += 1) {
      checkNamedSlotLine(rule, slot, lines[i]!, i + 1, knownItems, severity, findings)
    }
  }
  evaluateLoadoutLedgerCarriedState(rule, lines, resourceLedger, severity, findings)
}

// ── 2. PoolIsolationRule 确定性评估 ───────────────────────────────────────

const DEFAULT_AUTHORIZED_TRANSFER_PHRASES = [
  "经审批划转",
  "正式审批划拨",
  "公对私转账审批",
  "签署划转凭据",
  "长老批准调拨",
  "董事会批准划转",
  "书面批准划拨",
] as const

const POOL_DRAWDOWN_VERB_RE =
  /扣除|扣减|扣血|扣掉|消耗|支取|挪用|划扣|抽调|透支|跌落|损耗|花掉|垫付|补填|填补|抵扣|抵充|充抵|拨付|动用|转入|借用|花费|支付|买单/
const POOL_CONFLATION_RE = /混为一谈|混称|等同于|视作|当作|合称|合并为|统称为|算作|也就是/
const POOL_NEGATION_RE = /不得|严禁|禁止|不能|不可|永不|绝不|不会扣除|并未|未动用|没有扣|没有挪用|并非|不是|不等同于|区分|隔离/

function findMatchedPoolsOnLine(
  line: string,
  pools: readonly IsolatedPoolSpec[],
): Array<{ pool: IsolatedPoolSpec; label: string; index: number }> {
  const hits: Array<{ pool: IsolatedPoolSpec; label: string; index: number }> = []
  for (const pool of pools) {
    const labels = cleanStringArray([pool.name, ...(pool.aliases ?? [])]).sort((a, b) => b.length - a.length)
    for (const label of labels) {
      const idx = line.indexOf(label)
      if (idx !== -1) {
        hits.push({ pool, label, index: idx })
        break
      }
    }
  }
  return hits.sort((a, b) => a.index - b.index)
}

function hasAuthorizationContext(
  lines: readonly string[],
  lineIndex: number,
  lineScopes: readonly { sceneIndex: number; paraIndex: number }[],
  phrases: readonly string[],
): boolean {
  const curLine = lines[lineIndex]!
  if (phrases.some((p) => curLine.includes(p))) return true
  if (lineIndex > 0) {
    const prevScope = lineScopes[lineIndex - 1]
    const curScope = lineScopes[lineIndex]
    if (prevScope && curScope && prevScope.sceneIndex === curScope.sceneIndex && curScope.paraIndex - prevScope.paraIndex <= 1) {
      const prevLine = lines[lineIndex - 1]!
      if (phrases.some((p) => prevLine.includes(p))) return true
    }
  }
  return false
}

function evaluateDirectPoolViolations(
  rule: PoolIsolationRule,
  line: string,
  lineNumber: number,
  matched: readonly { pool: IsolatedPoolSpec; label: string; index: number }[],
  authorized: boolean,
  severity: CommerceInvariantSeverity,
  findings: CommerceInvariantFinding[],
): boolean {
  if (authorized || POOL_NEGATION_RE.test(line) || !POOL_DRAWDOWN_VERB_RE.test(line)) return false
  let reported = false
  for (const hit of matched) {
    if (hit.pool.forbidDirectDrawdown) {
      findings.push({
        ruleId: rule.id,
        kind: "pool_isolation",
        severity,
        lineNumber,
        evidence: `line=${lineNumber}, pool=${hit.pool.poolId}, label=${hit.label}; snippet="${buildSnippet(line, hit.index, hit.label.length)}"`,
        message: `池隔离规则「${rule.name}」违例：第 ${lineNumber} 行对受保护池「${hit.label}」执行了禁止的直接扣减/支取操作。`,
      })
      reported = true
      continue
    }
    const badPurpose = (hit.pool.restrictedPurposes ?? []).find((p) => line.includes(p))
    if (badPurpose) {
      findings.push({
        ruleId: rule.id,
        kind: "pool_isolation",
        severity,
        lineNumber,
        evidence: `line=${lineNumber}, pool=${hit.pool.poolId}, restrictedPurpose=${badPurpose}; snippet="${buildSnippet(line, hit.index, hit.label.length)}"`,
        message: `池隔离规则「${rule.name}」违例：第 ${lineNumber} 行未经授权将「${hit.label}」用于受限用途「${badPurpose}」。`,
      })
      reported = true
    }
  }
  return reported
}

function evaluateSinglePoolRule(
  rule: PoolIsolationRule,
  lines: readonly string[],
  lineScopes: readonly { sceneIndex: number; paraIndex: number }[],
  findings: CommerceInvariantFinding[],
): void {
  const severity: CommerceInvariantSeverity = rule.severity ?? "P0"
  const checkCrossPool = rule.forbidCrossPoolDrawdown !== false
  const checkConflation = rule.forbidConflation !== false
  const authPhrases =
    rule.authorizedTransferPhrases && rule.authorizedTransferPhrases.length > 0
      ? rule.authorizedTransferPhrases
      : DEFAULT_AUTHORIZED_TRANSFER_PHRASES

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!
    const matched = findMatchedPoolsOnLine(line, rule.pools)
    if (matched.length === 0) continue

    const authorized = hasAuthorizationContext(lines, i, lineScopes, authPhrases)
    const directReported = evaluateDirectPoolViolations(rule, line, i + 1, matched, authorized, severity, findings)
    if (matched.length < 2 || directReported) continue

    const poolNames = matched.map((m) => m.label).join("」与「")
    const poolIds = matched.map((m) => m.pool.poolId).join(",")
    if (checkConflation && POOL_CONFLATION_RE.test(line) && !POOL_NEGATION_RE.test(line)) {
      findings.push({
        ruleId: rule.id,
        kind: "pool_isolation",
        severity,
        lineNumber: i + 1,
        evidence: `line=${i + 1}, conflation=[${poolIds}]; snippet="${buildSnippet(line, matched[0]!.index, matched[0]!.label.length)}"`,
        message: `池隔离规则「${rule.name}」违例：第 ${i + 1} 行将隔离池「${poolNames}」混称或等同处理。`,
      })
      continue
    }

    if (checkCrossPool && !authorized && POOL_DRAWDOWN_VERB_RE.test(line) && !POOL_NEGATION_RE.test(line)) {
      findings.push({
        ruleId: rule.id,
        kind: "pool_isolation",
        severity,
        lineNumber: i + 1,
        evidence: `line=${i + 1}, crossPool=[${poolIds}]; snippet="${buildSnippet(line, matched[0]!.index, matched[0]!.label.length)}"`,
        message: `池隔离规则「${rule.name}」违例：第 ${i + 1} 行检测到「${poolNames}」之间未经审批授权的跨池支取/垫付。`,
      })
    }
  }
}

// ── 3. CurrencyFxTable 确定性评估 ─────────────────────────────────────────

const CURRENCY_NUMBER_RE_SRC =
  "(?:(?:\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.\\d+)?[百千万萬亿億]?|[零〇一二两兩三四五六七八九十百千万萬亿億]+?(?:[点點][零〇一二两兩三四五六七八九]+)?)"
const FX_CONVERSION_CONNECTOR_RE =
  /折合|约合|合银|折算|折价|折成|兑换|兑成|兑得|兑了|换得|换成|换了|换算|相当于|等价于|等于|抵作|抵扣|充抵|作价|结算|结账|实付|支付|付了|值银|价值|可换|可兑|=|＝|≈/
const FX_EXCLUSION_RE =
  /找回|剩下|还剩|加上|外加|另外|再加|多出|少给|差了|亏了|赚了|打折|优惠|欠|赊|定金|押金|首付|尾款|少付|多付|加价|溢价|砍价|便宜|抹零/

interface ExtractedCurrencyAmount {
  amount: number
  currency: CurrencyUnitSpec
  matchedText: string
  start: number
  end: number
}

function buildCurrencyMatcher(table: CurrencyFxTable): {
  regex: RegExp
  specByAlias: Map<string, CurrencyUnitSpec>
} {
  const specByAlias = new Map<string, CurrencyUnitSpec>()
  const aliases: string[] = []
  for (const spec of table.currencies) {
    for (const token of cleanStringArray([spec.currency, ...(spec.aliases ?? [])])) {
      if (!specByAlias.has(token)) {
        specByAlias.set(token, spec)
        aliases.push(token)
      }
    }
  }
  aliases.sort((a, b) => b.length - a.length)
  const currencyAlt = aliases.map(escapeRegex).join("|")
  const regex = new RegExp(`(${CURRENCY_NUMBER_RE_SRC})\\s*(?:[枚块颗粒个张份锭贯吊文两]\\s*)?(${currencyAlt})`, "g")
  return { regex, specByAlias }
}

function extractCurrencyAmountsOnLine(
  line: string,
  regex: RegExp,
  specByAlias: ReadonlyMap<string, CurrencyUnitSpec>,
  parseNumber: (raw: string) => number | null,
): ExtractedCurrencyAmount[] {
  regex.lastIndex = 0
  const hits: ExtractedCurrencyAmount[] = []
  for (const m of line.matchAll(regex)) {
    const rawNum = m[1]!
    const alias = m[2]!
    const spec = specByAlias.get(alias)
    if (!spec) continue
    const val = parseNumber(rawNum)
    if (val === null || !Number.isFinite(val) || val <= 0) continue
    const start = m.index ?? 0
    hits.push({ amount: val, currency: spec, matchedText: m[0]!, start, end: start + m[0]!.length })
  }
  return hits
}

function formatFxNumber(n: number): string {
  return Number.isInteger(n) ? String(n) : Number(n.toFixed(4)).toString()
}

function checkFxPairConversion(
  table: CurrencyFxTable,
  left: ExtractedCurrencyAmount,
  right: ExtractedCurrencyAmount,
  line: string,
  lineNumber: number,
  severity: CommerceInvariantSeverity,
  findings: CommerceInvariantFinding[],
): void {
  if (left.currency.currency === right.currency.currency) return
  const gap = line.slice(left.end, right.start)
  if (gap.length > 24 || /[。！？；\n]/.test(gap)) return
  if (!FX_CONVERSION_CONNECTOR_RE.test(gap) || FX_EXCLUSION_RE.test(gap)) return

  const min1 = left.currency.minRateToBase ?? left.currency.rateToBase
  const max1 = left.currency.maxRateToBase ?? left.currency.rateToBase
  const min2 = right.currency.minRateToBase ?? right.currency.rateToBase
  const max2 = right.currency.maxRateToBase ?? right.currency.rateToBase
  const expectedMin = (left.amount * min1) / max2
  const expectedMax = (left.amount * max1) / min2
  const expectedMid = (left.amount * left.currency.rateToBase) / right.currency.rateToBase

  const relTol = table.relativeTolerance ?? 0.005
  const absTol = table.absoluteTolerance ?? 0
  const lower = expectedMin * (1 - relTol) - absTol
  const upper = expectedMax * (1 + relTol) + absTol
  if (right.amount >= lower && right.amount <= upper) return

  const expectedLabel =
    expectedMin === expectedMax
      ? formatFxNumber(expectedMid)
      : `${formatFxNumber(expectedMin)}~${formatFxNumber(expectedMax)}`
  findings.push({
    ruleId: table.id,
    kind: "currency_fx",
    severity,
    lineNumber,
    evidence: `line=${lineNumber}, ${left.amount}${left.currency.currency} -> ${right.amount}${right.currency.currency}, expected=${expectedLabel}${right.currency.currency}; snippet="${buildSnippet(line, left.start, right.end - left.start)}"`,
    message: `多币种汇率表「${table.name}」换算错误：第 ${lineNumber} 行 ${left.matchedText} 折算为 ${right.matchedText}，按汇率表应为 ${expectedLabel} ${right.currency.currency}。`,
  })
}

function evaluateSingleCurrencyFxTable(
  table: CurrencyFxTable,
  lines: readonly string[],
  parseNumber: (raw: string) => number | null,
  findings: CommerceInvariantFinding[],
): void {
  const severity: CommerceInvariantSeverity = table.severity ?? "P0"
  const { regex, specByAlias } = buildCurrencyMatcher(table)
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!
    const amounts = extractCurrencyAmountsOnLine(line, regex, specByAlias, parseNumber)
    if (amounts.length < 2) continue
    for (let j = 0; j < amounts.length - 1; j += 1) {
      checkFxPairConversion(table, amounts[j]!, amounts[j + 1]!, line, i + 1, severity, findings)
    }
  }
}

// ── 统一入口 ─────────────────────────────────────────────────────────────

export function evaluateCommerceInvariants(input: EvaluateCommerceInvariantsInput): CommerceInvariantFinding[] {
  const findings: CommerceInvariantFinding[] = []
  for (const rule of input.config.loadoutSlotRules ?? []) {
    if (isChapterActive(input.chapterNumber, rule.activeChapters)) {
      evaluateSingleLoadoutRule(rule, input.lines, input.lineScopes, input.resourceLedger, findings)
    }
  }
  for (const rule of input.config.poolIsolationRules ?? []) {
    if (isChapterActive(input.chapterNumber, rule.activeChapters)) {
      evaluateSinglePoolRule(rule, input.lines, input.lineScopes, findings)
    }
  }
  for (const table of input.config.currencyFxTables ?? []) {
    if (isChapterActive(input.chapterNumber, table.activeChapters)) {
      evaluateSingleCurrencyFxTable(table, input.lines, input.parseNumber, findings)
    }
  }
  return findings
}
