import type { ChapterSnapshot } from "../chapter/chapter-ingest"
import type { TemporalFact } from "./temporal-memory"
import { resolveCanonicalName } from "../character/character-cognition"
import type { NameAliasMap } from "../book-analysis/types"
import { logger, toErrorMessage } from "@/lib/utils"
import type { LlmConfig, NovelConfig } from "@/types/app-config"
import { getWikiStorePort } from "../host-port"

export interface FactCheckResult {
  severity: "blocking" | "high" | "medium" | "low"
  type: "character_jump" | "location_conflict" | "item_holder_change"
    | "org_flip" | "timeline_conflict" | "setting_conflict"
    | "relationship_reversal" | "causality_break"
  message: string
  evidenceA: string
  evidenceB: string
  chapters: [number, number]
  confidence: number
  suggestion: string
  /**
   * TASK-004: optional back-reference to the temporal fact id whose
   * supersession / negation chain surfaced this finding. Absent for
   * findings produced by the legacy rule engine (backward compatible).
   */
  temporalFactId?: string
}

export interface FactCheckReport {
  results: FactCheckResult[]
  checkedChapterCount: number
  ruleEngineTime: number
  llmTime?: number
}

export interface FactCheckOptions {
  llmMode?: boolean
  projectPath?: string
  /**
   * TASK-004: optional temporal fact view (derived from committed snapshots
   * via factsFromCommittedSnapshots). When provided, runFactCheck runs an
   * additional time-point consistency pass per chapter using getFactsAt, so
   * "what the character knows at chapter N" is checked against the fact
   * validity windows. Absent → legacy rule-engine behavior (backward
   * compatible).
   */
  temporalFacts?: readonly TemporalFact[]
  /**
   * TASK-004 (CORR-004): optional alias map so the temporal pass matches
   * subject names the same way factsFromCommittedSnapshots does — an alias
   * like "昴" authored at chapter N then matches a canonical "菜月昴" fact
   * still valid at that chapter. Absent → NFKC-only fallback (legacy
   * behavior, backward compatible). Must be the SAME map the caller used to
   * build temporalFacts, otherwise subjects will not align.
   */
  aliasMap?: NameAliasMap
}

export async function runFactCheck(
  snapshots: ChapterSnapshot[],
  options?: FactCheckOptions,
): Promise<FactCheckReport> {
  const startTime = Date.now()

  if (snapshots.length < 2) {
    return {
      results: [],
      checkedChapterCount: snapshots.length,
      ruleEngineTime: Date.now() - startTime,
    }
  }

  const results: FactCheckResult[] = []
  const sorted = [...snapshots].sort((a, b) => a.chapterNumber - b.chapterNumber)

  for (let i = 1; i < sorted.length; i += 1) {
    const prev = sorted[i - 1]
    const curr = sorted[i]
    results.push(...checkCharacterJump(prev, curr))
    results.push(...checkItemHolderChange(prev, curr))
    results.push(...checkOrgFlip(prev, curr))
    results.push(...checkTimelineConflict(prev, curr))
    results.push(...checkSettingConflict(prev, curr))
    results.push(...checkRelationshipReversal(prev, curr))
    results.push(...checkCausalityBreak(prev, curr))
  }

  // TASK-004: temporal time-point consistency pass (additive enhancement,
  // not a replacement for the legacy rule engine). Only runs when the caller
  // supplies a temporalFacts view; otherwise behavior is unchanged.
  const temporalFacts = options?.temporalFacts
  if (temporalFacts && temporalFacts.length > 0) {
    const indexedFacts = buildTemporalFactIndex(temporalFacts, options?.aliasMap)
    if (indexedFacts.size > 0) {
      for (const snapshot of sorted) {
        results.push(...checkTemporalConsistency(snapshot, indexedFacts, options?.aliasMap))
      }
    }
  }

  return {
    results,
    checkedChapterCount: sorted.length,
    ruleEngineTime: Date.now() - startTime,
  }
}

/**
 * 预按规范主体名索引未过期、非 belief/hypothesis 的 TemporalFact（O(|facts|)），
 * 将跨章时序检查由 O(C × F × |facts|) 降至 O(|facts| + C × F × avgFactsPerSubject)，
 * 与 getFactsAt(chapterNumber, undefined, temporalFacts, aliasMap) 语义 100% 等价。
 */
function buildTemporalFactIndex(
  temporalFacts: readonly TemporalFact[],
  aliasMap?: NameAliasMap,
): Map<string, TemporalFact[]> {
  const bySubject = new Map<string, TemporalFact[]>()
  for (const fact of temporalFacts) {
    const exp = fact.expired_at ?? fact.expiredAt
    if (exp != null) continue
    // 落点②：belief/hypothesis 模态的上游事实不触发矛盾判定
    if (fact.modality === "belief" || fact.modality === "hypothesis") continue
    const canonicalSubject = resolveCanonicalName(fact.subject, aliasMap)
    const bucket = bySubject.get(canonicalSubject)
    if (bucket) bucket.push(fact)
    else bySubject.set(canonicalSubject, [fact])
  }
  return bySubject
}

/**
 * TASK-004: per-chapter temporal consistency check. For each canon fact
 * authored at this chapter, verify the subject's currently-valid temporal
 * facts (validFrom<chapter && (validUntil>chapter or unset)) are not
 * contradicted by the new canon statement. Findings carry temporalFactId for
 * supersession-chain traceability.
 *
 * CORR-004: subject matching goes through resolveCanonicalName with the SAME
 * aliasMap the caller used to build temporalFacts, so an alias authored at
 * chapter N ("昴") matches a canonical fact still valid at that chapter
 * ("菜月昴"). Both sides of the comparison run through the resolver so the
 * match is symmetric — this mirrors factsFromCommittedSnapshots /
 * getFactsAt parity. Absent aliasMap → NFKC-only fallback (legacy behavior).
 */
function checkTemporalConsistency(
  snapshot: ChapterSnapshot,
  factsBySubject: ReadonlyMap<string, readonly TemporalFact[]>,
  aliasMap?: NameAliasMap,
): FactCheckResult[] {
  const results: FactCheckResult[] = []

  for (const rawFact of snapshot.newCanonFacts) {
    const rawSubject = extractFactSubject(rawFact)
    if (!rawSubject) continue
    const subject = resolveCanonicalName(rawSubject, aliasMap)

    const subjectFacts = factsBySubject.get(subject)
    if (!subjectFacts) continue

    for (const prior of subjectFacts) {
      // Only flag when the new canon statement contradicts a still-valid
      // prior fact (validFrom < chapter && (validUntil === undefined || validUntil > chapter)).
      if (prior.validFrom >= snapshot.chapterNumber) continue
      if (prior.validUntil !== undefined && prior.validUntil <= snapshot.chapterNumber) continue
      const contradicted = areFactsContradictory(prior.object || prior.predicate, rawFact)
      if (!contradicted) continue

      results.push({
        severity: "high",
        type: "setting_conflict",
        message: `时序矛盾：第${snapshot.chapterNumber}章关于"${subject}"的描述与第${prior.validFrom}章起生效的事实冲突`,
        evidenceA: `第${prior.validFrom}章（生效中）：${prior.subject} ${prior.predicate} ${prior.object}`.trim(),
        evidenceB: `第${snapshot.chapterNumber}章：${rawFact}`,
        chapters: [prior.validFrom, snapshot.chapterNumber],
        confidence: 0.8,
        suggestion: `请确认"${subject}"的事实变化，或通过显式事件关闭第${prior.validFrom}章的事实（supersession/negation）。`,
        temporalFactId: prior.id,
      })
    }
  }

  return results
}

const CHARACTER_SEVERITY_LEVELS: Record<string, number> = {
  "健康": 5,
  "轻伤": 4,
  "受伤": 3,
  "重伤": 2,
  "濒死": 1,
  "死亡": 0,
  "已死": 0,
}

const CHARACTER_CRITICAL_MUTATION_RE =
  /(?:重伤|濒死|死亡|已死|阵亡|身亡|毙命|陨落|失踪|被俘|俘虏|昏迷|瘫痪|废功|断臂|断腿)/u
const CHARACTER_DEAD_STATE_RE = /(?:^|[，,；;、\s])(?:死亡|已死|阵亡|身亡|毙命|陨落|病逝)(?:$|[，,；;、\s。！])/u
const CHARACTER_ALIVE_ACTIVE_RE = /(?:存活|活跃|现身|归来|脱困|健康|正常行动|巡逻|参战)/u
const CHARACTER_RESURRECTION_RE = /(?:复活|重生|复生|假死|诈死|起死回生|夺舍)/u
const CHARACTER_TRANSITION_SUPPORT_RE =
  /(?:受伤|重伤|遇袭|伏击|中毒|战败|救治|治疗|失踪|被俘|俘虏|昏迷|杀|斩|死|陨落|自爆|坠崖|逃|脱困|复活|重生|苏醒|击伤|打伤|落败|围攻)/u

const ITEM_GIVE_KEYWORDS = ["给", "交给", "夺取", "失去"] as const
const ITEM_TAKE_KEYWORDS = ["获得", "拿到", "拾取"] as const
const ORG_PREV_KEYWORDS = ["易主", "夺权", "换帅", "推翻"] as const
const ORG_CURR_KEYWORDS = ["新主", "接任", "上位"] as const
const TIMELINE_EXCLUSIVE_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ["出发", "到达"],
  ["死亡", "出现"],
  ["开始", "结束"],
  ["闭关", "外出"],
]
const FACT_NEGATIONS = ["不是", "不再", "并非", "没有"] as const
const FACT_AFFIRMATIONS = ["是", "属于", "拥有"] as const
const RELATIONSHIP_REVERSAL_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ["友好", "敌对"],
  ["信任", "怀疑"],
  ["爱慕", "仇恨"],
  ["同盟", "敌对"],
]
const RELATIONSHIP_TRANSITION_KEYWORDS = ["关系", "背叛", "决裂", "和解"] as const

function checkCharacterJump(
  prev: ChapterSnapshot,
  curr: ChapterSnapshot,
): FactCheckResult[] {
  const results: FactCheckResult[] = []
  const prevMap = parseStateChanges(prev.characterStateChanges)
  const currMap = parseStateChanges(curr.characterStateChanges)

  for (const [name, currState] of currMap) {
    const prevState = prevMap.get(name)
    if (!prevState) continue

    const prevLevel = CHARACTER_SEVERITY_LEVELS[prevState]
    const currLevel = CHARACTER_SEVERITY_LEVELS[currState]
    if (prevLevel !== undefined && currLevel !== undefined) {
      const delta = prevLevel - currLevel
      if (delta >= 2) {
        results.push({
          severity: "blocking",
          type: "character_jump",
          message: `角色"${name}"状态从"${prevState}"跳变到"${currState}"，但中间缺少受伤或治疗事件`,
          evidenceA: `第${prev.chapterNumber}章：${name}=${prevState}`,
          evidenceB: `第${curr.chapterNumber}章：${name}=${currState}`,
          chapters: [prev.chapterNumber, curr.chapterNumber],
          confidence: 1,
          suggestion: `请在第${prev.chapterNumber}章到第${curr.chapterNumber}章之间补充状态变化事件，或修正角色状态。`,
        })
      }
      continue
    }

    if (prevState !== currState) {
      // #60：死后无复活事件直接恢复存活活跃 → 阻断
      const combinedContext = `${prev.events.join(" ")} ${curr.events.join(" ")} ${currState}`
      if (
        CHARACTER_DEAD_STATE_RE.test(prevState)
        && CHARACTER_ALIVE_ACTIVE_RE.test(currState)
        && !CHARACTER_RESURRECTION_RE.test(combinedContext)
      ) {
        results.push({
          severity: "blocking",
          type: "character_jump",
          message: `角色"${name}"上一章已死亡，本章却出现存活/活跃状态且缺少复活过渡事件`,
          evidenceA: `第${prev.chapterNumber}章：${name}=${prevState}`,
          evidenceB: `第${curr.chapterNumber}章：${name}=${currState}`,
          chapters: [prev.chapterNumber, curr.chapterNumber],
          confidence: 0.95,
          suggestion: `请在第${prev.chapterNumber}章到第${curr.chapterNumber}章之间补充复活/假死交代，或修正角色状态。`,
        })
        continue
      }

      // #60：仅当新状态突然出现明确伤亡/失踪/被俘/重伤/昏迷突变且缺少过渡事件支撑时才触发 medium；
      // 常规自然语言剧情进度描述（如道行增长、情绪波动、行动推进）不再因字符串变化误报。
      const currCriticalMatch = currState.match(CHARACTER_CRITICAL_MUTATION_RE)
      const prevHasSameCritical = currCriticalMatch ? prevState.includes(currCriticalMatch[0]) : false
      const eventsText = `${prev.events.join(" ")} ${curr.events.join(" ")}`
      const hasEventSupport =
        CHARACTER_TRANSITION_SUPPORT_RE.test(eventsText)
        && (eventsText.includes(name) || currState.length >= 16 && CHARACTER_TRANSITION_SUPPORT_RE.test(currState))
      if (currCriticalMatch && !prevHasSameCritical && !hasEventSupport) {
        results.push({
          severity: "medium",
          type: "character_jump",
          message: `角色"${name}"状态突变出现"${currCriticalMatch[0]}"，但缺少对应过渡事件支撑`,
          evidenceA: `第${prev.chapterNumber}章：${name}=${prevState}`,
          evidenceB: `第${curr.chapterNumber}章：${name}=${currState}`,
          chapters: [prev.chapterNumber, curr.chapterNumber],
          confidence: 0.75,
          suggestion: "请确认该关键状态变化是否有对应事件支撑，若合理可忽略。",
        })
      }
    }
  }

  return results
}

function parseStateChanges(changes: string[]): Map<string, string> {
  const map = new Map<string, string>()
  for (const change of changes) {
    const parts = change.split(/[:：]/)
    if (parts.length < 2) continue
    const name = parts[0].trim()
    const state = parts.slice(1).join(":").trim()
    if (name && state) {
      map.set(name, state)
    }
  }
  return map
}

function checkItemHolderChange(
  prev: ChapterSnapshot,
  curr: ChapterSnapshot,
): FactCheckResult[] {
  const results: FactCheckResult[] = []
  const prevHolders = extractItemHolders(prev)
  const currHolders = extractItemHolders(curr)
  let prevTransferEvents: string[] | null = null
  let currAcquireEvents: string[] | null = null

  for (const [itemName, currHolder] of currHolders) {
    const prevHolder = prevHolders.get(itemName)
    if (!prevHolder || prevHolder === currHolder) continue

    if (prevTransferEvents === null) {
      prevTransferEvents = prev.events.filter((event) =>
        ITEM_GIVE_KEYWORDS.some((keyword) => event.includes(keyword)),
      )
      currAcquireEvents = curr.events.filter((event) =>
        ITEM_TAKE_KEYWORDS.some((keyword) => event.includes(keyword)),
      )
    }

    const hasTransferEvent =
      prevTransferEvents.some((event) => event.includes(itemName))
      || currAcquireEvents!.some((event) => event.includes(itemName))

    if (!hasTransferEvent) {
      results.push({
        severity: "medium",
        type: "item_holder_change",
        message: `物品"${itemName}"的持有者从"${prevHolder}"变为"${currHolder}"，但缺少转移事件`,
        evidenceA: `第${prev.chapterNumber}章：${itemName}由${prevHolder}持有`,
        evidenceB: `第${curr.chapterNumber}章：${itemName}由${currHolder}持有`,
        chapters: [prev.chapterNumber, curr.chapterNumber],
        confidence: 0.8,
        suggestion: `请补充"${itemName}"如何从${prevHolder}转移到${currHolder}，或修正持有者信息。`,
      })
    }
  }

  return results
}

function extractItemHolders(snapshot: ChapterSnapshot): Map<string, string> {
  const map = new Map<string, string>()
  if (!snapshot.itemDetails) return map
  for (const [name, detail] of Object.entries(snapshot.itemDetails)) {
    if (detail.holder) {
      map.set(name, detail.holder)
    }
  }
  return map
}

function checkOrgFlip(
  prev: ChapterSnapshot,
  curr: ChapterSnapshot,
): FactCheckResult[] {
  const results: FactCheckResult[] = []
  const prevOrgs = extractOrgLeaders(prev)
  const currOrgs = extractOrgLeaders(curr)
  let prevPowerEvents: string[] | null = null
  let currPowerEvents: string[] | null = null

  for (const [orgName, currLeader] of currOrgs) {
    const prevLeader = prevOrgs.get(orgName)
    if (!prevLeader || prevLeader === currLeader) continue

    if (prevPowerEvents === null) {
      prevPowerEvents = prev.events.filter((event) =>
        ORG_PREV_KEYWORDS.some((keyword) => event.includes(keyword)),
      )
      currPowerEvents = curr.events.filter((event) =>
        ORG_CURR_KEYWORDS.some((keyword) => event.includes(keyword)),
      )
    }

    const hasPowerChange =
      prevPowerEvents.some((event) => event.includes(orgName))
      || currPowerEvents!.some((event) => event.includes(orgName))

    if (!hasPowerChange) {
      results.push({
        severity: "medium",
        type: "org_flip",
        message: `组织"${orgName}"的领导者从"${prevLeader}"变为"${currLeader}"，但缺少权力变更事件`,
        evidenceA: `第${prev.chapterNumber}章：${orgName}由${prevLeader}领导`,
        evidenceB: `第${curr.chapterNumber}章：${orgName}由${currLeader}领导`,
        chapters: [prev.chapterNumber, curr.chapterNumber],
        confidence: 0.8,
        suggestion: `请补充"${orgName}"权力变更的原因，或修正领导者信息。`,
      })
    }
  }

  return results
}

function extractOrgLeaders(snapshot: ChapterSnapshot): Map<string, string> {
  const map = new Map<string, string>()
  if (!snapshot.organizationDetails) return map
  for (const [name, detail] of Object.entries(snapshot.organizationDetails)) {
    if (detail.leader) {
      map.set(name, detail.leader)
    }
  }
  return map
}

function checkTimelineConflict(
  prev: ChapterSnapshot,
  curr: ChapterSnapshot,
): FactCheckResult[] {
  const results: FactCheckResult[] = []
  if (prev.timelineEvents.length === 0 || curr.timelineEvents.length === 0) return results

  const currByTime = new Map<string, string[]>()
  for (const currEvent of curr.timelineEvents) {
    const currTime = extractTimeHint(currEvent)
    if (!currTime) continue
    const bucket = currByTime.get(currTime)
    if (bucket) bucket.push(currEvent)
    else currByTime.set(currTime, [currEvent])
  }
  if (currByTime.size === 0) return results

  for (const prevEvent of prev.timelineEvents) {
    const prevTime = extractTimeHint(prevEvent)
    if (!prevTime) continue
    const matchedCurr = currByTime.get(prevTime)
    if (!matchedCurr) continue

    for (const currEvent of matchedCurr) {
      if (checkTimelineContradiction(prevEvent, currEvent)) {
        results.push({
          severity: "high",
          type: "timeline_conflict",
          message: `时间线冲突：同一时间点"${prevTime}"出现互相矛盾的事件`,
          evidenceA: `第${prev.chapterNumber}章：${prevEvent}`,
          evidenceB: `第${curr.chapterNumber}章：${currEvent}`,
          chapters: [prev.chapterNumber, curr.chapterNumber],
          confidence: 0.9,
          suggestion: `请统一"${prevTime}"这个时间点发生的事件。`,
        })
      }
    }
  }

  return results
}

function extractTimeHint(event: string): string | null {
  const match = event.match(/第[零一二三四五六七八九十百千万两\d]+[天日月年]/)
  return match ? match[0] : null
}

function checkTimelineContradiction(a: string, b: string): boolean {
  for (const [left, right] of TIMELINE_EXCLUSIVE_PAIRS) {
    if ((a.includes(left) && b.includes(right)) || (a.includes(right) && b.includes(left))) {
      return true
    }
  }

  return false
}

function checkSettingConflict(
  prev: ChapterSnapshot,
  curr: ChapterSnapshot,
): FactCheckResult[] {
  const results: FactCheckResult[] = []
  if (prev.newCanonFacts.length === 0 || curr.newCanonFacts.length === 0) return results

  const currBySubject = new Map<string, string[]>()
  for (const currFact of curr.newCanonFacts) {
    const currSubject = extractFactSubject(currFact)
    if (!currSubject) continue
    const bucket = currBySubject.get(currSubject)
    if (bucket) bucket.push(currFact)
    else currBySubject.set(currSubject, [currFact])
  }
  if (currBySubject.size === 0) return results

  for (const prevFact of prev.newCanonFacts) {
    const prevSubject = extractFactSubject(prevFact)
    if (!prevSubject) continue
    const matchedCurr = currBySubject.get(prevSubject)
    if (!matchedCurr) continue

    for (const currFact of matchedCurr) {
      // 注（落点②）：本路径比对原始 snapshot 字符串（newCanonFacts），不携带 modality，
      // 故无 belief/hypothesis 可言 —— 矛盾判定按原语义照常进行；modal 抑制仅作用于
      // 经 canon 图投影携带 modality 的 TemporalFact（checkTemporalConsistency 路径）。
      if (areFactsContradictory(prevFact, currFact)) {
        results.push({
          severity: "high",
          type: "setting_conflict",
          message: `设定矛盾：关于"${prevSubject}"的描述前后不一致`,
          evidenceA: `第${prev.chapterNumber}章：${prevFact}`,
          evidenceB: `第${curr.chapterNumber}章：${currFact}`,
          chapters: [prev.chapterNumber, curr.chapterNumber],
          confidence: 0.85,
          suggestion: `请统一"${prevSubject}"的设定描述。`,
        })
      }
    }
  }

  return results
}

function extractFactSubject(fact: string): string | null {
  const match = fact.match(/^(.+?)(：|:|是|为|属于)/)
  return match ? match[1].trim() : fact.slice(0, 20).trim()
}

function areFactsContradictory(a: string, b: string): boolean {
  const aHasNeg = FACT_NEGATIONS.some((n) => a.includes(n))
  const bHasNeg = FACT_NEGATIONS.some((n) => b.includes(n))
  if (aHasNeg && FACT_AFFIRMATIONS.some((aff) => b.includes(aff))) return true
  if (bHasNeg && FACT_AFFIRMATIONS.some((aff) => a.includes(aff))) return true
  return false
}

function checkRelationshipReversal(
  prev: ChapterSnapshot,
  curr: ChapterSnapshot,
): FactCheckResult[] {
  const results: FactCheckResult[] = []
  const prevRels = parseRelationships(prev.relationshipChanges)
  const currRels = parseRelationships(curr.relationshipChanges)
  let hasTransitionEvent: boolean | null = null

  for (const [pairKey, currStatus] of currRels) {
    const prevStatus = prevRels.get(pairKey)
    if (!prevStatus) continue

    for (const [positive, negative] of RELATIONSHIP_REVERSAL_PAIRS) {
      const isReversed =
        (prevStatus.includes(positive) && currStatus.includes(negative)) ||
        (prevStatus.includes(negative) && currStatus.includes(positive))
      if (!isReversed) continue

      if (hasTransitionEvent === null) {
        hasTransitionEvent =
          prev.events.some((event) => RELATIONSHIP_TRANSITION_KEYWORDS.some((keyword) => event.includes(keyword)))
          || curr.events.some((event) => RELATIONSHIP_TRANSITION_KEYWORDS.some((keyword) => event.includes(keyword)))
      }

      if (!hasTransitionEvent) {
        results.push({
          severity: "medium",
          type: "relationship_reversal",
          message: `关系反转：${pairKey.replace("->", "与")}从"${prevStatus}"变为"${currStatus}"，但缺少过渡事件`,
          evidenceA: `第${prev.chapterNumber}章：${pairKey.replace("->", "与")}关系=${prevStatus}`,
          evidenceB: `第${curr.chapterNumber}章：${pairKey.replace("->", "与")}关系=${currStatus}`,
          chapters: [prev.chapterNumber, curr.chapterNumber],
          confidence: 0.75,
          suggestion: "请补充关系变化的原因，或修正关系状态。",
        })
      }
      break
    }
  }

  return results
}

function parseRelationships(changes: string[]): Map<string, string> {
  const map = new Map<string, string>()
  for (const change of changes) {
    const parts = change.split(/[:：]/)
    if (parts.length < 2) continue
    map.set(parts[0].trim(), parts.slice(1).join(":").trim())
  }
  return map
}

function checkCausalityBreak(
  _prev: ChapterSnapshot,
  curr: ChapterSnapshot,
): FactCheckResult[] {
  const results: FactCheckResult[] = []
  if (!curr.eventDetails) return results

  for (const [eventName, detail] of Object.entries(curr.eventDetails)) {
    if (!detail.cause || (!detail.cause.includes("参考") && !detail.cause.includes("见"))) {
      continue
    }

    const causeMatch = detail.cause.match(/第(\d+)章/)
    if (!causeMatch?.[1]) continue

    const causeChapter = Number.parseInt(causeMatch[1], 10)
    const knownEvents = curr.events.filter((event) => event !== eventName)
    const causePrefix = detail.cause.split(/[:：]/)[0].trim()

    if (!causePrefix || knownEvents.some((event) => event.includes(causePrefix))) {
      continue
    }

    results.push({
      severity: "low",
      type: "causality_break",
      message: `事件"${eventName}"引用了可能不存在的前置事件：${detail.cause}`,
      evidenceA: `第${curr.chapterNumber}章：该事件依赖第${causeChapter}章内容`,
      evidenceB: "当前快照中未找到匹配的前置事件",
      chapters: [causeChapter, curr.chapterNumber],
      confidence: 0.5,
      suggestion: `请确认第${causeChapter}章是否存在对应前置事件。`,
    })
  }

  return results
}

export async function verifyFactCheckLlm(
  results: FactCheckResult[],
  chapterContents: Record<number, string>,
  _projectPath: string,
  /**
   * ISS-20260709-023 (DC-7) 渐进式 DI: 可选 store 字段注入。传入时直接
   * 使用, 不再 import useWikiStore；缺省时回退到 useWikiStore.getState()
   * 保持向后兼容（现有调用方未传则行为不变）。逐步消除 lib 层对
   * useWikiStore 的直接耦合, 使函数可脱离 UI store 独立测试。
   */
  injectedStore?: { llmConfig?: LlmConfig; novelConfig?: NovelConfig },
  /** ISS-20260724-004 (ROOT-C): optional caller signal for cascade-cancel */
  signal?: AbortSignal,
): Promise<FactCheckResult[]> {
  if (results.length === 0) return results

  const pendingEntries: Array<{ item: FactCheckResult; originalIndex: number }> = []
  for (let i = 0; i < results.length; i += 1) {
    const item = results[i]!
    if (item.confidence < 1) {
      pendingEntries.push({ item, originalIndex: i })
      if (pendingEntries.length === 5) break
    }
  }
  if (pendingEntries.length === 0) return results

  try {
    const { resolveNovelModel } = await import("../tools/model-resolver")
    const { combineAbortSignals, DEFAULT_LLM_REQUEST_TIMEOUT_MS } = await import("@/lib/llm-client")
    const { streamChatManaged } = await import("@/lib/llm-stream")
    const { hasUsableLlm } = await import("@/lib/has-usable-llm")

    // ISS-20260709-023: 注入优先, 缺省回退 store（向后兼容）
    let llmConfigArg: LlmConfig | undefined = injectedStore?.llmConfig
    let novelConfigArg: NovelConfig | undefined = injectedStore?.novelConfig
    if (llmConfigArg === undefined || novelConfigArg === undefined) {
      const state = getWikiStorePort().getState()
      if (llmConfigArg === undefined) llmConfigArg = state.llmConfig
      if (novelConfigArg === undefined) novelConfigArg = state.novelConfig
    }

    const llmConfig = resolveNovelModel(
      llmConfigArg as LlmConfig,
      novelConfigArg as NovelConfig,
      "review",
    )
    if (!hasUsableLlm(llmConfig)) return results

    const itemsText = pendingEntries.map(({ item }, index) => {
      const prevContent = chapterContents[item.chapters[0]]?.slice(0, 500) || "(无内容)"
      const currContent = chapterContents[item.chapters[1]]?.slice(0, 500) || "(无内容)"
      return `### ${index + 1}. ${item.message}
- 严重程度: ${item.severity}
- 类型: ${item.type}
- 证据A (第${item.chapters[0]}章): ${item.evidenceA}
- 证据B (第${item.chapters[1]}章): ${item.evidenceB}
- 第${item.chapters[0]}章内容片段: ${prevContent}
- 第${item.chapters[1]}章内容片段: ${currContent}`
    }).join("\n\n")

    const prompt = `请逐一审查以下规则引擎标记的可能矛盾项，判断是否确实是故事内容矛盾。

对每一项，请回复一个 JSON 数组，格式为：
[
  {"index": 1, "confirmed": true|false, "adjustedConfidence": 0.0-1.0, "note": "简要说明"}
]

注意：
- 只有在两章原文确实存在事实矛盾时才确认
- 如果只是表述差异、视角差异或信息省略，应标记为未确认
- 如果证据不足无法判断，应标记为未确认，并把置信度设为 0.3 以下

${itemsText}`

    const messages = [
      {
        role: "system" as const,
        content: "你是专业的小说事实核查员。请严格依据原文判断，不要自行补全剧情。",
      },
      { role: "user" as const, content: prompt },
    ]

    let response = ""
    await streamChatManaged(
      llmConfig,
      messages,
      {
        onToken: (token: string) => {
          response += token
        },
        onDone: () => {},
        onError: (error: Error) => {
          logger.error("FactCheck LLM", "Stream error", { error: toErrorMessage(error) })
        },
      },
      signal
        ? combineAbortSignals(signal, AbortSignal.timeout(DEFAULT_LLM_REQUEST_TIMEOUT_MS))
        : AbortSignal.timeout(DEFAULT_LLM_REQUEST_TIMEOUT_MS),
      undefined,
      { source: "FactSnapshot" },
    )

    const jsonMatch = response.match(/\[[\s\S]*\]/)
    if (!jsonMatch) return results

    // DC (odyssey-improve, maintainability L): wrap JSON.parse so a malformed
    // LLM verdict array degrades to "unverified" (return existing results)
    // instead of throwing a bare SyntaxError indistinguishable from a
    // transport failure. Mirrors the review-adapter:291 ReviewParseError guard
    // pattern but degrades (fact-check is advisory) rather than throws.
    let verdicts: { index?: number; adjustedConfidence?: number; note?: string }[]
    try {
      verdicts = JSON.parse(jsonMatch[0])
    } catch (error) {
      logger.error("FactCheck LLM", "Verdict JSON parse failed", { error: toErrorMessage(error) })
      return results
    }
    /* v8 ignore next -- defensive guard: regex matched JSON array span */
    if (!Array.isArray(verdicts)) return results

    for (const verdict of verdicts) {
      if (typeof verdict.index !== "number") continue
      const idx = verdict.index - 1
      if (idx < 0 || idx >= pendingEntries.length) continue

      const { item: pendingItem, originalIndex } = pendingEntries[idx]!

      results[originalIndex] = {
        ...results[originalIndex],
        confidence: typeof verdict.adjustedConfidence === "number"
          ? Math.max(0, Math.min(1, verdict.adjustedConfidence))
          : pendingItem.confidence,
        suggestion: verdict.note
          ? `${pendingItem.suggestion} [LLM: ${verdict.note}]`
          : pendingItem.suggestion,
      }
    }

    return results
  } catch (error) {
    logger.error("FactCheck LLM", "Failed", { error: toErrorMessage(error) })
    return results
  }
}
