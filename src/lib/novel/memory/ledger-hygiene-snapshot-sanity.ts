// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * ledger-hygiene-snapshot-sanity.ts — 快照入库防毒门纯确定性校验模块
 * （从 `ledger-hygiene.ts` 拆分，零 IO、零行为变更）。
 */

import { toErrorMessage } from "@/lib/utils"
import { FORESHADOWING_MAX_CHAPTER } from "../planning/foreshadowing-tracker"

export type SnapshotSanityIssueCode =
  | "MALFORMED_JSON" | "INVALID_SNAPSHOT_SHAPE" | "INVALID_CHAPTER_NUMBER" | "CHAPTER_NUMBER_MISMATCH"
  | "OVERSIZED_PAYLOAD" | "HOLLOW_SNAPSHOT" | "HOLLOW_DETAIL_FIELDS"
  | "LIVING_CHARACTER_DEATH_WORD_CONTAMINATION" | "CONTRADICTORY_ENTITY_DELTA"
  | "DUPLICATE_ENTITY_DELTA" | "UNREGISTERED_ENTITY" | "LEGACY_NOISE_RESIDUE"

export interface SnapshotSanityIssue {
  code: SnapshotSanityIssueCode; severity: "P0" | "P1"; message: string; field?: string; entity?: string
}

export interface ValidateChapterSnapshotSanityOptions {
  expectedChapterNumber?: number
  knownLivingCharacters?: ReadonlySet<string> | readonly string[]
  registeredEntities?: ReadonlySet<string> | readonly string[]
  strictUnregisteredEntities?: boolean; strictHollowCheck?: boolean; allowUnverifiedDeaths?: boolean
  maxPayloadBytes?: number; maxArrayLength?: number
}

export interface SnapshotSanityResult {
  ok: boolean; chapterNumber: number | null
  blockingIssues: SnapshotSanityIssue[]; warnings: SnapshotSanityIssue[]; summary: string
}

const DEFAULT_MAX_SNAPSHOT_BYTES = 512 * 1024
const DEFAULT_MAX_ARRAY_LENGTH = 500
const PLACEHOLDER_SUMMARY_RE = /^(?:todo|tbd|n\/a|none|null|无|略|暂无|待补充|\.{2,}|-+)$/i
export const LEGACY_WIKI_CHAPTERS_RE = /(?:^|\/)wiki\/chapters(?:\/|$)/i
const LEGACY_NOISE_RE = /```(?:json|markdown)?|<{7}|>{7}/i
const DEFAULT_DEATH_STATUS_PATTERNS = ["死", "亡", "殒", "逝", "毙"] as const
/**
 * Issue #216-1 单一权威非死亡中文习语词库：
 * 剥离非主语本人死亡的高频复合词与成语，防止「誓死追随」「濒死」「起死回生」等活人状态误判死亡。
 * 长词前置保证最长匹配优先剥离。
 */
const NON_DEATH_SURVIVAL_IDIOMS_RE =
  /(?:视死如归|起死回生|不死不休|死心塌地|死里逃生|九死一生|死胡同|死命令|差点死|险些死|誓死|至死|冒死|宁死|死生|生死|濒死|垂死|装死|假死|诈死|免死|不死|未死|未亡|逃亡|流亡|存亡|拼死|死守|死战|死盯|死磕|死活|死咬|死死|死撑|死拼|死斗|死仇|死党|死期|死穴|死局|死路|死地|死罪|死契|死线|死角|死结|死敌|死士|死忠|死心|死寂|死灰|死水|死账|死扣|死抓|死扛)/gu
const ACTIVE_TRANSITIVE_KILL_RE =
  /(?<![被遭受])(?:逼死|害死|打死|杀死|弄死|钉死|勒死|毒死|掐死|处死|吓死|气死|笑死|累死|烦死|恨死|坑死|卡死|堵死|锁死|封死|咬死|碾死|压死|烧死|淹死|摔死|砍死|刺死|射死)/gu

/**
 * 权威死亡状态文本判定（Issue #216-1 单一真源）：
 * 先剥离非死亡习语与主动他动杀伤表达（被动语态「被逼死/遭毒死/受处死」保留），
 * 再按死亡词表判定是否表示角色本人明确死亡。
 */
export function isDefinitiveDeathStatus(
  status: string,
  patterns: readonly string[] = DEFAULT_DEATH_STATUS_PATTERNS,
): boolean {
  if (!status) return false
  const stripped = status
    .replace(NON_DEATH_SURVIVAL_IDIOMS_RE, "")
    .replace(ACTIVE_TRANSITIVE_KILL_RE, "")
  return stripped.length > 0 && patterns.some((p) => stripped.includes(p))
}

const LIVING_DEATH_FALSE_POSITIVE_RE =
  /(?:濒死|垂死|险死|差点死|必死|未死|仍活|活着|存活|生还|脱险|死气|死雾|死劫|死志|死尸|尸体|亡魂|亡灵|目睹[^，。；]*死|看到[^，。；]*死|听到[^，。；]*死|闻讯[^，。；]*死|以为[^，。；]*死)/u
const CONFIRMED_DEATH_EVENT_RE =
  /(?:身亡|阵亡|战死|陨落|死亡|去世|逝世|殒命|毙命|伏诛|处决|被杀|斩杀|断气)/u
const DEATH_CORROBORATION_NEGATION_RE =
  /(?:没死|未死|假死|诈死|险死|濒死|垂死|险些|差点|以为|误以为|传言|谣传|存活|活着|生还|脱险|目睹|看到|听到|闻讯|(?:并未|没有|未曾)[^，,。；;\n]{0,2}(?:死|身亡|阵亡|战死|陨落|去世|逝世|殒命|毙命|伏诛|处决|被杀|斩杀|断气))/u
const DEATH_CORROBORATION_CLAUSE_SPLIT_RE = /[，,；;。！？!?\n]+/
const DEATH_CORROBORATION_MAX_GAP = 24
const ALIVE_SIGNAL_RE =
  /(?:存活|生还|活跃|无恙|平安|脱困|行动正常|恢复|苏醒|继续前行)/u

function toStringSet(input?: ReadonlySet<string> | readonly string[]): Set<string> {
  const out = new Set<string>()
  for (const item of input ?? []) {
    const trimmed = item.trim()
    if (trimmed) out.add(trimmed)
  }
  return out
}

function parseSnapshotInput(
  snapshot: unknown,
  maxBytes: number,
  blocking: SnapshotSanityIssue[],
): Record<string, unknown> | null {
  if (typeof snapshot === "string") {
    const bytes = new TextEncoder().encode(snapshot).length
    if (bytes > maxBytes) {
      blocking.push({ code: "OVERSIZED_PAYLOAD", severity: "P0", message: `快照 JSON 体积 ${bytes} 字节超过安全上限 ${maxBytes} 字节` })
      return null
    }
    try {
      const parsed = JSON.parse(snapshot) as unknown
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        blocking.push({ code: "INVALID_SNAPSHOT_SHAPE", severity: "P0", message: "快照根节点必须是 JSON 对象" })
        return null
      }
      return parsed as Record<string, unknown>
    } catch (err) {
      blocking.push({ code: "MALFORMED_JSON", severity: "P0", message: `快照 JSON 语法损坏：${toErrorMessage(err)}` })
      return null
    }
  }
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) {
    blocking.push({ code: "INVALID_SNAPSHOT_SHAPE", severity: "P0", message: "快照必须是纯对象或合法 JSON 字符串" })
    return null
  }
  const bytes = new TextEncoder().encode(JSON.stringify(snapshot)).length
  if (bytes > maxBytes) {
    blocking.push({ code: "OVERSIZED_PAYLOAD", severity: "P0", message: `快照对象序列化体积 ${bytes} 字节超过安全上限 ${maxBytes} 字节` })
    return null
  }
  return snapshot as Record<string, unknown>
}

function checkSnapshotSummaryAndDetails(
  obj: Record<string, unknown>,
  options: ValidateChapterSnapshotSanityOptions,
  blocking: SnapshotSanityIssue[],
  warnings: SnapshotSanityIssue[],
): void {
  const summary = typeof obj.summary === "string" ? obj.summary.trim() : ""
  if (!summary || PLACEHOLDER_SUMMARY_RE.test(summary)) {
    blocking.push({
      code: "HOLLOW_SNAPSHOT", severity: "P0", field: "summary",
      message: "快照 summary 为空或仅为占位符，禁止空壳快照入库",
    })
  }
  if (LEGACY_NOISE_RE.test(summary) || (typeof obj.chapterId === "string" && LEGACY_NOISE_RE.test(obj.chapterId))) {
    blocking.push({
      code: "LEGACY_NOISE_RESIDUE", severity: "P0", field: "summary",
      message: "快照包含未清理的 Markdown 代码围栏或冲突残留标记",
    })
  }
  if (typeof obj.chapterId === "string" && LEGACY_WIKI_CHAPTERS_RE.test(obj.chapterId)) {
    warnings.push({
      code: "LEGACY_NOISE_RESIDUE", severity: "P1", field: "chapterId",
      message: `chapterId 包含旧路径前缀：${obj.chapterId}`,
    })
  }

  const detailKeys = ["characterDetails", "locationDetails", "organizationDetails", "itemDetails", "eventDetails"] as const
  const allDetailFieldsPresent = detailKeys.every(
    (k) => obj[k] !== undefined && typeof obj[k] === "object" && obj[k] !== null && !Array.isArray(obj[k]),
  )
  const allDetailFieldsEmpty =
    allDetailFieldsPresent && detailKeys.every((k) => Object.keys(obj[k] as Record<string, unknown>).length === 0)
  const coreKeys = ["characters", "locations", "organizations", "items", "events", "characterStateChanges", "newCanonFacts", "timelineEvents"] as const
  const totalCoreItems = coreKeys.reduce((sum, k) => sum + (Array.isArray(obj[k]) ? (obj[k] as unknown[]).length : 0), 0)

  if (allDetailFieldsEmpty) {
    blocking.push({
      code: "HOLLOW_DETAIL_FIELDS", severity: "P0", field: "characterDetails",
      message: "快照 5 个核心明细字段（character/location/organization/item/eventDetails）全部为空壳，拒绝入库",
    })
  } else if (options.strictHollowCheck && totalCoreItems === 0) {
    blocking.push({
      code: "HOLLOW_SNAPSHOT", severity: "P0",
      message: "严格空壳模式下快照未包含任何实体、事件、状态变更或正史事实",
    })
  }
}

function collectCorroboratedDeathCorpus(obj: Record<string, unknown>): string {
  const parts: string[] = []
  for (const field of ["events", "timelineEvents", "newCanonFacts"] as const) {
    const arr = obj[field]
    if (!Array.isArray(arr)) continue
    for (const item of arr) {
      if (typeof item === "string") parts.push(item)
    }
  }
  if (obj.eventDetails && typeof obj.eventDetails === "object" && !Array.isArray(obj.eventDetails)) {
    for (const [k, v] of Object.entries(obj.eventDetails as Record<string, unknown>)) {
      parts.push(k)
      if (!v || typeof v !== "object") continue
      const rec = v as Record<string, unknown>
      if (typeof rec.process === "string") parts.push(rec.process)
      if (typeof rec.cause === "string") parts.push(rec.cause)
    }
  }
  return parts.join("\n")
}

function hasCorroboratedDeathInCorpus(character: string, corpus: string): boolean {
  if (!character || !corpus) return false
  const deathRe = new RegExp(CONFIRMED_DEATH_EVENT_RE.source, "gu")
  for (const clause of corpus.split(DEATH_CORROBORATION_CLAUSE_SPLIT_RE)) {
    if (!clause.includes(character) || DEATH_CORROBORATION_NEGATION_RE.test(clause)) continue
    deathRe.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = deathRe.exec(clause)) !== null) {
      const cueStart = match.index
      const cueEnd = cueStart + match[0].length
      for (let pos = clause.indexOf(character); pos !== -1; pos = clause.indexOf(character, pos + 1)) {
        const charEnd = pos + character.length
        const gap = cueStart >= charEnd ? cueStart - charEnd : pos >= cueEnd ? pos - cueEnd : 0
        if (gap <= DEATH_CORROBORATION_MAX_GAP) return true
      }
    }
  }
  return false
}

function parseCharacterStateChangeLine(line: string): { character: string; status: string } | null {
  const idx = line.search(/[:：]/)
  if (idx <= 0) return null
  const character = line.slice(0, idx).trim()
  const status = line.slice(idx + 1).trim()
  return character && status ? { character, status } : null
}

function isTrackedLivingForDeathCheck(
  character: string,
  knownLiving: ReadonlySet<string>,
  presentSet: ReadonlySet<string>,
): boolean {
  if (knownLiving.size === 0 && presentSet.size === 0) return true
  return knownLiving.has(character) || presentSet.has(character)
}

function checkCharacterStateDeltas(
  obj: Record<string, unknown>,
  options: ValidateChapterSnapshotSanityOptions,
  blocking: SnapshotSanityIssue[],
  warnings: SnapshotSanityIssue[],
): void {
  const changes = Array.isArray(obj.characterStateChanges)
    ? obj.characterStateChanges.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    : []
  if (changes.length === 0) return

  const knownLiving = toStringSet(options.knownLivingCharacters)
  const presentSet = toStringSet(
    Array.isArray(obj.presentCharacters) ? obj.presentCharacters.filter((v): v is string => typeof v === "string") : [],
  )
  const deathCorpus = collectCorroboratedDeathCorpus(obj)
  const seenExact = new Set<string>()
  const vitalByChar = new Map<string, { sawDeath: boolean; sawAlive: boolean }>()

  for (const rawLine of changes) {
    const normalized = rawLine.trim()
    if (seenExact.has(normalized)) {
      warnings.push({
        code: "DUPLICATE_ENTITY_DELTA", severity: "P1", field: "characterStateChanges",
        message: `重复的角色状态变更条目：${normalized}`,
      })
      continue
    }
    seenExact.add(normalized)
    const parsed = parseCharacterStateChangeLine(normalized)
    if (!parsed) continue

    const triggersDeath = isDefinitiveDeathStatus(parsed.status)
    const triggersAlive = ALIVE_SIGNAL_RE.test(parsed.status)
    const vital = vitalByChar.get(parsed.character) ?? { sawDeath: false, sawAlive: false }
    if (triggersDeath) vital.sawDeath = true
    if (triggersAlive) vital.sawAlive = true
    vitalByChar.set(parsed.character, vital)

    if (!triggersDeath) continue
    const hasFalsePositive = LIVING_DEATH_FALSE_POSITIVE_RE.test(parsed.status)
    const hasCorroboration = hasCorroboratedDeathInCorpus(parsed.character, deathCorpus)
    const isTrackedLiving = isTrackedLivingForDeathCheck(parsed.character, knownLiving, presentSet)
    if (hasFalsePositive || (!options.allowUnverifiedDeaths && isTrackedLiving && !hasCorroboration)) {
      blocking.push({
        code: "LIVING_CHARACTER_DEATH_WORD_CONTAMINATION", severity: "P0",
        field: "characterStateChanges", entity: parsed.character,
        message: `活人状态字段误含死亡词拦截：角色「${parsed.character}」状态「${parsed.status}」会触发 isAlive=false，但缺乏明确死亡事件佐证或含存活/目击/濒死语境`,
      })
    }
  }

  for (const [char, vital] of vitalByChar) {
    if (vital.sawDeath && vital.sawAlive) {
      blocking.push({
        code: "CONTRADICTORY_ENTITY_DELTA", severity: "P0", field: "characterStateChanges", entity: char,
        message: `同一快照内角色「${char}」同时出现存活与死亡相互矛盾的状态变更`,
      })
    }
  }
}

function checkSnapshotArrayLimits(
  obj: Record<string, unknown>,
  maxArrayLen: number,
  blocking: SnapshotSanityIssue[],
): void {
  for (const [key, val] of Object.entries(obj)) {
    if (Array.isArray(val) && val.length > maxArrayLen) {
      blocking.push({
        code: "OVERSIZED_PAYLOAD", severity: "P0", field: key,
        message: `快照数组字段 ${key} 长度 ${val.length} 超过安全上限 ${maxArrayLen}`,
      })
    }
  }
}

function asPlainRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function checkSnapshotRegisteredEntities(
  obj: Record<string, unknown>,
  options: ValidateChapterSnapshotSanityOptions,
  blocking: SnapshotSanityIssue[],
  warnings: SnapshotSanityIssue[],
): void {
  const registered = toStringSet(options.registeredEntities)
  if (registered.size === 0) return

  const entityIsNew = asPlainRecord(obj.entityIsNew)
  const pairs: ReadonlyArray<[string, string]> = [
    ["characters", "characterDetails"],
    ["locations", "locationDetails"],
    ["organizations", "organizationDetails"],
    ["items", "itemDetails"],
  ]
  const isStrict = options.strictUnregisteredEntities !== false
  const target = isStrict ? blocking : warnings

  for (const [arrKey, detailKey] of pairs) {
    const arr = Array.isArray(obj[arrKey]) ? obj[arrKey] : []
    const detailMap = asPlainRecord(obj[detailKey])
    for (const rawName of arr) {
      const name = typeof rawName === "string" ? rawName.trim() : ""
      if (!name || registered.has(name) || entityIsNew[name] === true || name in detailMap) continue
      target.push({
        code: "UNREGISTERED_ENTITY", severity: isStrict ? "P0" : "P1", field: arrKey, entity: name,
        message: `未注册实体「${name}」（${arrKey}）：既不在已注册实体库中，也未标记 entityIsNew=true 或补充 ${detailKey}`,
      })
    }
  }
}

/**
 * 入库前快照防毒门（纯确定性校验，零磁盘写入）：
 * 拦截格式损坏、非法章号、超长载荷、空壳快照、活人状态误含死亡词、矛盾实体增量与未注册实体。
 */
export function validateChapterSnapshotSanity(
  snapshot: unknown,
  options: ValidateChapterSnapshotSanityOptions = {},
): SnapshotSanityResult {
  const blockingIssues: SnapshotSanityIssue[] = []
  const warnings: SnapshotSanityIssue[] = []
  const obj = parseSnapshotInput(snapshot, options.maxPayloadBytes ?? DEFAULT_MAX_SNAPSHOT_BYTES, blockingIssues)
  if (!obj) {
    return {
      ok: false, chapterNumber: null, blockingIssues, warnings,
      summary: blockingIssues.map((i) => i.message).join("；"),
    }
  }

  const rawChapter = obj.chapterNumber
  const validChapter =
    typeof rawChapter === "number" && Number.isInteger(rawChapter) && rawChapter >= 1 && rawChapter <= FORESHADOWING_MAX_CHAPTER
  const chapterNumber = validChapter ? rawChapter : null
  if (!validChapter) {
    blockingIssues.push({
      code: "INVALID_CHAPTER_NUMBER", severity: "P0", field: "chapterNumber",
      message: `快照 chapterNumber 非法（收到 ${String(rawChapter)}），必须为 1..${FORESHADOWING_MAX_CHAPTER} 的正整数`,
    })
  } else if (options.expectedChapterNumber !== undefined && rawChapter !== options.expectedChapterNumber) {
    blockingIssues.push({
      code: "CHAPTER_NUMBER_MISMATCH", severity: "P0", field: "chapterNumber",
      message: `快照章号不匹配（expected=${options.expectedChapterNumber}, actual=${rawChapter}）`,
    })
  }

  checkSnapshotSummaryAndDetails(obj, options, blockingIssues, warnings)
  checkCharacterStateDeltas(obj, options, blockingIssues, warnings)
  checkSnapshotArrayLimits(obj, options.maxArrayLength ?? DEFAULT_MAX_ARRAY_LENGTH, blockingIssues)
  checkSnapshotRegisteredEntities(obj, options, blockingIssues, warnings)

  const ok = blockingIssues.length === 0
  const summary = ok
    ? warnings.length > 0 ? `快照预检通过（含 ${warnings.length} 条 P1 提示）` : "快照预检通过（0 阻塞 / 0 告警）"
    : `快照防毒门拦截（${blockingIssues.length} 项 P0）：${blockingIssues.map((i) => `[${i.code}] ${i.message}`).join("；")}`
  return { ok, chapterNumber, blockingIssues, warnings, summary }
}
