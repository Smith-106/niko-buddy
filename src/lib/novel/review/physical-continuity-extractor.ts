/**
 * physical-continuity-extractor.ts — PageGod V44 零 LLM 散文容错物理事件抽取与角色 Claim 分级对账。
 *
 * 纯函数零 IO 零 LLM (守 ADR-29 C-001):
 *   1. 持久在场承诺 & 入口绑定对话重入容错 ("门外传来…", "推门而入", 同场景隐式续场不误报)
 *   2. 提示词门控私密知情词边界 (内心独白 vs 公开声明, secret/private 过滤与冲突检出)
 *   3. 媒介感知计数与容器/屏障开关状态提取 (containerEvents / barrierEvents / setCountSnapshots / timelineEvents)
 *   4. 扫描后对账消歧 (post-scan reconciliation)
 *   5. 分级角色 Claim 对账 (identity/status/ability/knowledge/location × canon/observed/rumor)
 */

import type { ChapterSnapshot } from "../chapter/chapter-ingest"
import type { AuditDimensionId } from "./audit-taxonomy"
import type {
  BarrierStateEvent,
  ContainerStateEvent,
  ContinuityFinding,
  PresenceEvent,
  SetCountSnapshot,
  TimelineDriftEvent,
} from "./deterministic-continuity-engine"

export type CharacterClaimCategory = "identity" | "status" | "ability" | "knowledge" | "location"
export type CharacterClaimGrade = "canon" | "observed" | "rumor"

export interface CharacterClaim {
  ref: string
  character: string
  category: CharacterClaimCategory
  key: string
  value: string
  sourceChapter: number
  confidence: number
  grade?: CharacterClaimGrade
  supersedes?: boolean
  evidence?: string
}

export interface CharacterClaimConflict {
  ref: string
  character: string
  category: CharacterClaimCategory
  key: string
  expectedValue: string
  conflictingValue: string
  firstChapter: number
  conflictChapter: number
  severity: "critical" | "warning"
  message: string
  evidence: string
}

export interface CharacterClaimReconciliationResult {
  resolvedClaims: CharacterClaim[]
  conflicts: CharacterClaimConflict[]
  suppressedRumorConflicts: number
  consistencyRate: number
}

export interface SecretKnowledgeRule {
  character: string
  secret: string
  secretTerms?: string[]
  allowedHolders?: string[]
  disclosedAtChapter?: number
}

export interface SecretKnowledgeViolation {
  character: string
  secret: string
  chapter: number
  matchedTerm: string
  context: "dialogue" | "action" | "declaration"
  evidence: string
}

export interface PriorPresenceRecord {
  location: string
  status: "alive" | "dead" | "departed"
  chapter: number
}

export interface PhysicalContinuityExtractOptions {
  knownCharacters?: readonly string[]
  knownLocations?: readonly string[]
  knownContainers?: readonly string[]
  knownBarriers?: readonly string[]
  secretRules?: readonly SecretKnowledgeRule[]
  priorPresence?: Readonly<Record<string, PriorPresenceRecord>>
  priorTimelineDay?: number
}

export interface ExtractedPhysicalSlices {
  chapter: number
  timelineEvents: TimelineDriftEvent[]
  barrierEvents: BarrierStateEvent[]
  presenceEvents: PresenceEvent[]
  containerEvents: ContainerStateEvent[]
  setCountSnapshots: SetCountSnapshot[]
  characterClaims: CharacterClaim[]
  secretViolations: SecretKnowledgeViolation[]
  reconciledCount: number
  locationAtEnd: Record<string, string>
  deadCharacters: string[]
  departedCharacters: string[]
  latestDayAnchor?: number
  explainedCountDeltas: Record<string, number>
}

export interface MergePhysicalSlicesOptions extends PhysicalContinuityExtractOptions {
  priorTexts?: ReadonlyArray<{ chapter: number; text: string }>
}

const SCENE_DIVIDER_RE = /^\s*(?:---+|\*\*\*+|===+|#{2,4}\s*场景.*)$/
const ENTRANCE_REENTRY_RE = /(?:推门而入|推开门走进|迈步走入|跨进门槛|走进|走入|步入|踏入|折返|归来|赶回|回到|现身|重回)/
const THRESHOLD_OUTSIDE_RE = /(?:门外传来|站在门外|隔着门|门缝外|门外有人|敲门声|门口处)/
const DEPARTURE_RE = /(?:已经离开|转身离去|辞别离去|乘舟离去|远走高飞|撤离|离开了(?<loc>[\u4e00-\u9fa5]{2,8}))/
const DEATH_RE = /(?:已死|身亡|殒命|气绝身亡|断气|毙命|死于非命)/
const RESURRECTION_RE = /(?:复活|起死回生|死而复生|醒转过来|假死脱身)/
const SIMULTANEOUS_ISOLATED_RE = /(?:同一时刻|与此同时|同一时间|分身|同时现身)/
const TRANSITION_VERB_RE = /(?:来到|赶到|回到|前往|奔赴|赶往|潜入|进入|走进|走入|推门而入|离开)/
const FLASHBACK_MARKER_RE = /(?:回忆|想起|往昔|当年|梦中|从前|昔日|记忆里)/
const PRIVATE_THOUGHT_RE = /(?:心里暗想|心中暗想|心中暗道|暗自思忖|暗忖|心底暗道|默念|心知肚明|不敢说出口|绝不能告诉|藏在心底|只有自己知道|暗想道)/
const PUBLIC_SPEECH_VERB_RE = /(?:开口道|说道|问道|答道|喊道|冷笑道|脱口而出|当众说出|当众揭穿|低声对|对[\u4e00-\u9fa5]{1,5}说|透露|说出)/
const PUBLIC_SPEECH_RE = /(?:开口道|说道|问道|答道|喊道|冷笑道|脱口而出|当众说出|当众揭穿|低声对|对[\u4e00-\u9fa5]{1,5}说|透露|说出|["“「])/
const NEGATION_KNOW_RE = /(?:不知道|不知晓|毫不知情|未曾听说|没听说过|守口如瓶|绝口不提)/

const CONTAINER_NOUN_RE = /((?:铁|木|石|青铜|金|银|紫檀|楠木|古|大|小|暗|密)?(?:木箱|铁箱|箱子|保险箱|暗格|密匣|锦囊|包袱|储物袋|石匣|抽屉|柜子|药瓶|锦盒|行囊|宝箱|檀木盒))/g
const CONTAINER_CLOSE_RE = /(?:关闭|关上|合上|上锁|锁死|锁上|封死|紧闭|未开|打不开|反锁|封存)/
const CONTAINER_OPEN_RE = /(?:打开|开启|撬开|掀开|解开|拉开|解锁)/
const CONTAINER_TAKE_RE = /(?:取出|拿出|摸出|掏出|抽出)(?:了)?(?:一枚|一把|一封|一张|一本|一颗|几枚|几张)?([\u4e00-\u9fa5A-Za-z0-9]{1,12})/

const BARRIER_NOUN_RE = /((?:北城门|南城门|东城门|西城门|城门|北门|南门|东门|西门|大门|铁门|石门|结界|阵法|封印|关卡|闸门|禁制|宫门|密道门))/g
const BARRIER_CLOSE_RE = /(?:关闭|紧闭|锁死|封锁|落下|布下|设下|未开|封城|禁止通行|阻断|反锁|开启结界|开启封印)/
const BARRIER_OPEN_RE = /(?:打开|开启(?:城门|大门|石门|铁门|闸门|宫门)|放行|破除|撤去|解封|推开|破开|轰开)/
const BARRIER_CROSS_RE = /(?:穿过|翻越|潜入|闯入|跨过|绕过|强行冲过|走过|穿门而入)/

const STOCK_SET_RE = /(?:清点|盘点|共有|一共|剩余|还剩|只剩|尚余|一行)[^\d一二三四五六七八九十百千万两]{0,12}([一二三四五六七八九十百千万两\d]+)\s*(人|名|个|枚|颗|发|两|把|件)/g
const DELTA_GAIN_RE = /(?:加入|增援|汇合|获得|收入|得到|拾得|补给|领到)[^\d一二三四五六七八九十百千万两]{0,10}([一二三四五六七八九十百千万两\d]+)\s*(人|名|个|枚|颗|发|两|把|件)/g
const DELTA_LOSS_RE = /(?:离队|阵亡|牺牲|消耗|射出|打出|用掉|花费|耗费|失去|交出)[^\d一二三四五六七八九十百千万两]{0,10}([一二三四五六七八九十百千万两\d]+)\s*(人|名|个|枚|颗|发|两|把|件)/g

const DAY_ANCHOR_RE = /第\s*([一二三四五六七八九十百千万两\d]+)\s*(?:天|日)/g
const DAY_REGRESSION_WORDS_RE = /(?:前一天|昨日|三日前|两日前|数日前)/

const LOCATION_PHRASE_RE = /(?:在|位于|来到|赶到|回到|进入|身处|抵达)([\u4e00-\u9fa5]{1,5}(?:城|村|镇|坊|殿|宫|楼|阁|山|林|窟|室|牢|宗门|港|码头|客栈|祠堂|营地|书房|大厅|密室|地牢|森林|王城|郊外|仓库|广场))/g
const NON_CHAR_PREFIXES = new Set([
  "此时", "此刻", "这时", "忽然", "突然", "只见", "众人", "大家", "他们", "她们",
  "门外", "门内", "窗外", "身后", "面前", "心中", "心里", "结果", "原来", "随后",
])

const CN_DIGITS: Record<string, number> = {
  一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10,
  百: 100, 千: 1000, 万: 10000,
}

function parseCnOrArabic(raw: string): number | null {
  const trimmed = raw.trim()
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const val = Number(trimmed)
    return Number.isFinite(val) ? val : null
  }
  if (!trimmed) return null
  if (trimmed.length === 1) return CN_DIGITS[trimmed] ?? null
  let total = 0
  let current = 0
  for (const ch of trimmed) {
    const v = CN_DIGITS[ch]
    if (v === undefined) return null
    if (v >= 10) {
      total += (current === 0 ? 1 : current) * v
      current = 0
    } else {
      current = v
    }
  }
  return total + current
}

function splitSentencesWithScenes(text: string): Array<{ sceneIndex: number; text: string }> {
  const lines = text.split(/\r?\n/)
  const result: Array<{ sceneIndex: number; text: string }> = []
  let sceneIndex = 0
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed) continue
    if (SCENE_DIVIDER_RE.test(trimmed)) {
      sceneIndex += 1
      continue
    }
    const parts = trimmed.split(/(?<=[。！？；])/).map((p) => p.trim()).filter(Boolean)
    for (const part of parts) {
      if (/^(?:次日|翌日|转眼|当夜|另一边|与此同时)/.test(part)) {
        sceneIndex += 1
      }
      result.push({ sceneIndex, text: part })
    }
  }
  return result
}

function splitClauses(sentence: string): string[] {
  return sentence.split(/[，,；;、]+/).map((c) => c.trim()).filter(Boolean)
}

function detectCharactersInSentence(
  sentence: string,
  knownCharacters: readonly string[],
): string[] {
  const found = new Set<string>()
  for (const name of knownCharacters) {
    if (name && sentence.includes(name)) found.add(name)
  }
  if (found.size > 0) return [...found]
  const heuristicRe = /([\u4e00-\u9fa5]{2,4})(?:说道|问道|冷笑道|喊道|叹道|推门而入|走进|离开|身亡|已死|殒命|取出|打开|穿越|来到|回到|穿过)/g
  for (const m of sentence.matchAll(heuristicRe)) {
    const candidate = m[1]!
    if (!NON_CHAR_PREFIXES.has(candidate)) found.add(candidate)
  }
  const thresholdRe = /门外传来([\u4e00-\u9fa5]{2,4})的声音/g
  for (const m of sentence.matchAll(thresholdRe)) {
    const candidate = m[1]!
    if (!NON_CHAR_PREFIXES.has(candidate)) found.add(candidate)
  }
  return [...found]
}

function detectLocationsInSentence(
  sentence: string,
  knownLocations: readonly string[],
): string[] {
  const locs: string[] = []
  for (const loc of knownLocations) {
    if (loc && sentence.includes(loc)) locs.push(loc)
  }
  for (const m of sentence.matchAll(LOCATION_PHRASE_RE)) {
    const loc = m[1]!
    if (!locs.includes(loc)) locs.push(loc)
  }
  return locs
}

interface CharPresenceTracker {
  status: "alive" | "dead" | "departed"
  currentLocation: string
  lastScene: number
  lastActionSentence: number
  hadReentry: boolean
  explicitConflictLocations: string[]
  contradictionReason?: string
}

interface SentencePresenceSignals {
  sceneIndex: number
  idx: number
  text: string
  locs: string[]
  isThresholdOutside: boolean
  isReentry: boolean
  isDeparture: boolean
  isDeath: boolean
  isResurrection: boolean
  isSimultaneous: boolean
  hasTransition: boolean
  isFlashback: boolean
}

function reconcileCharacterLocation(
  tracker: CharPresenceTracker,
  sig: SentencePresenceSignals,
): number {
  const { locs, isSimultaneous, hasTransition, isReentry, sceneIndex } = sig
  if (locs.length >= 2 && isSimultaneous) {
    tracker.explicitConflictLocations = [locs[0]!, locs[1]!]
    tracker.contradictionReason = "simultaneous_locations"
    return 0
  }
  if (locs.length === 0 || locs[0] === tracker.currentLocation) return 0
  if (
    tracker.currentLocation &&
    tracker.lastScene === sceneIndex &&
    isSimultaneous &&
    !hasTransition &&
    !isReentry
  ) {
    tracker.explicitConflictLocations = [tracker.currentLocation, locs[0]!]
    tracker.contradictionReason = "simultaneous_locations"
    return 0
  }
  const reconciled =
    tracker.currentLocation && (hasTransition || isReentry || tracker.lastScene !== sceneIndex) ? 1 : 0
  tracker.currentLocation = locs[0]!
  return reconciled
}

function updateCharacterTracker(
  tracker: CharPresenceTracker,
  chapter: number,
  sig: SentencePresenceSignals,
): number {
  if (sig.isFlashback) return 1
  if (sig.isThresholdOutside && !sig.isReentry) {
    tracker.lastScene = sig.sceneIndex
    return 1
  }
  let reconciled = 0
  if (tracker.status === "dead" && !sig.isResurrection) {
    tracker.explicitConflictLocations = ["已死亡状态", sig.locs[0] || `第${chapter}章现身`]
    tracker.contradictionReason = "dead_active"
  } else if (
    tracker.status === "departed" &&
    !sig.isReentry &&
    !sig.hasTransition &&
    PUBLIC_SPEECH_RE.test(sig.text)
  ) {
    tracker.explicitConflictLocations = ["已离场", sig.locs[0] || tracker.currentLocation || "同场景发言"]
    tracker.contradictionReason = "departed_without_reentry"
  }
  if (sig.isReentry || sig.isResurrection) {
    tracker.status = "alive"
    tracker.hadReentry = true
    reconciled += 1
    if (sig.locs[0]) tracker.currentLocation = sig.locs[0]
  }
  if (sig.isDeath) tracker.status = "dead"
  else if (sig.isDeparture && !sig.isReentry) tracker.status = "departed"

  reconciled += reconcileCharacterLocation(tracker, sig)
  tracker.lastScene = sig.sceneIndex
  tracker.lastActionSentence = sig.idx
  return reconciled
}

function extractPresenceAndReconcile(
  sentences: ReadonlyArray<{ sceneIndex: number; text: string }>,
  chapter: number,
  options: PhysicalContinuityExtractOptions,
): {
  presenceEvents: PresenceEvent[]
  locationAtEnd: Record<string, string>
  deadCharacters: string[]
  departedCharacters: string[]
  reconciledCount: number
} {
  const trackers = new Map<string, CharPresenceTracker>()
  const knownChars = options.knownCharacters ?? []
  const knownLocs = options.knownLocations ?? []
  let reconciledCount = 0

  for (const [name, prior] of Object.entries(options.priorPresence ?? {})) {
    trackers.set(name, {
      status: prior.status,
      currentLocation: prior.location,
      lastScene: -1,
      lastActionSentence: -1,
      hadReentry: false,
      explicitConflictLocations: [],
    })
  }

  for (let idx = 0; idx < sentences.length; idx += 1) {
    const { sceneIndex, text } = sentences[idx]!
    const chars = detectCharactersInSentence(text, knownChars)
    if (chars.length === 0) continue

    const sig: SentencePresenceSignals = {
      sceneIndex,
      idx,
      text,
      locs: detectLocationsInSentence(text, knownLocs),
      isThresholdOutside: THRESHOLD_OUTSIDE_RE.test(text),
      isReentry: ENTRANCE_REENTRY_RE.test(text),
      isDeparture: DEPARTURE_RE.test(text),
      isDeath: DEATH_RE.test(text),
      isResurrection: RESURRECTION_RE.test(text),
      isSimultaneous: SIMULTANEOUS_ISOLATED_RE.test(text),
      hasTransition: TRANSITION_VERB_RE.test(text),
      isFlashback: FLASHBACK_MARKER_RE.test(text),
    }

    for (const ch of chars) {
      let tracker = trackers.get(ch)
      if (!tracker) {
        tracker = {
          status: "alive",
          currentLocation: sig.locs[0] ?? "",
          lastScene: sceneIndex,
          lastActionSentence: idx,
          hadReentry: false,
          explicitConflictLocations: [],
        }
        trackers.set(ch, tracker)
      }
      reconciledCount += updateCharacterTracker(tracker, chapter, sig)
    }
  }

  const presenceEvents: PresenceEvent[] = []
  const locationAtEnd: Record<string, string> = {}
  const deadCharacters: string[] = []
  const departedCharacters: string[] = []

  for (const [name, tracker] of trackers) {
    if (tracker.status === "dead") deadCharacters.push(name)
    if (tracker.status === "departed") departedCharacters.push(name)
    if (tracker.currentLocation) locationAtEnd[name] = tracker.currentLocation
    if (tracker.explicitConflictLocations.length >= 2) {
      for (const loc of tracker.explicitConflictLocations) {
        presenceEvents.push({ ref: `character:${name}`, chapter, location: loc })
      }
    } else if (tracker.currentLocation && tracker.lastActionSentence >= 0) {
      presenceEvents.push({ ref: `character:${name}`, chapter, location: tracker.currentLocation })
    }
  }

  return { presenceEvents, locationAtEnd, deadCharacters, departedCharacters, reconciledCount }
}

function extractContainerAndBarrierEvents(
  sentences: ReadonlyArray<{ sceneIndex: number; text: string }>,
  chapter: number,
  options: PhysicalContinuityExtractOptions,
): {
  containerEvents: ContainerStateEvent[]
  barrierEvents: BarrierStateEvent[]
  reconciledCount: number
} {
  const containerOpenMap = new Map<string, boolean>()
  const containerViolations: ContainerStateEvent[] = []
  const barrierOpenMap = new Map<string, boolean>()
  const barrierViolations: BarrierStateEvent[] = []
  let activeContainer = ""
  let activeBarrier = ""
  let reconciledCount = 0

  for (const { text } of sentences) {
    if (FLASHBACK_MARKER_RE.test(text)) continue
    for (const clause of splitClauses(text)) {
      const explicitContainers = [...clause.matchAll(CONTAINER_NOUN_RE)].map((m) => m[1]!)
      for (const known of options.knownContainers ?? []) {
        if (known && clause.includes(known) && !explicitContainers.includes(known)) {
          explicitContainers.push(known)
        }
      }
      if (explicitContainers.length > 0) activeContainer = explicitContainers[0]!

      const targetContainer = explicitContainers[0] ?? activeContainer
      if (targetContainer) {
        if (CONTAINER_OPEN_RE.test(clause)) {
          containerOpenMap.set(targetContainer, true)
          reconciledCount += 1
        } else if (CONTAINER_CLOSE_RE.test(clause)) {
          containerOpenMap.set(targetContainer, false)
        }
        const takeMatch = clause.match(CONTAINER_TAKE_RE)
        if (takeMatch) {
          const isOpen = containerOpenMap.get(targetContainer) ?? true
          if (!isOpen) {
            containerViolations.push({
              ref: `container:${targetContainer}`,
              chapter,
              isOpen: false,
              takenOutItem: takeMatch[1]!,
            })
          }
        }
      }

      const explicitBarriers = [...clause.matchAll(BARRIER_NOUN_RE)].map((m) => m[1]!)
      for (const known of options.knownBarriers ?? []) {
        if (known && clause.includes(known) && !explicitBarriers.includes(known)) {
          explicitBarriers.push(known)
        }
      }
      if (explicitBarriers.length > 0) activeBarrier = explicitBarriers[0]!

      const targetBarrier = explicitBarriers[0] ?? activeBarrier
      if (targetBarrier) {
        if (THRESHOLD_OUTSIDE_RE.test(clause)) {
          reconciledCount += 1
          continue
        }
        if (BARRIER_OPEN_RE.test(clause)) {
          barrierOpenMap.set(targetBarrier, true)
          reconciledCount += 1
        } else if (BARRIER_CLOSE_RE.test(clause)) {
          barrierOpenMap.set(targetBarrier, false)
        }
        if (BARRIER_CROSS_RE.test(clause)) {
          const isOpen = barrierOpenMap.get(targetBarrier) ?? true
          if (!isOpen) {
            barrierViolations.push({
              ref: `barrier:${targetBarrier}`,
              chapter,
              isOpen: false,
              crossedChapter: chapter,
            })
          }
        }
      }
    }
  }

  const containerEvents: ContainerStateEvent[] = [...containerViolations]
  for (const [name, isOpen] of containerOpenMap) {
    if (!containerViolations.some((v) => v.ref === `container:${name}`)) {
      containerEvents.push({ ref: `container:${name}`, chapter, isOpen })
    }
  }
  const barrierEvents: BarrierStateEvent[] = [...barrierViolations]
  for (const [name, isOpen] of barrierOpenMap) {
    if (!barrierViolations.some((v) => v.ref === `barrier:${name}`)) {
      barrierEvents.push({ ref: `barrier:${name}`, chapter, isOpen })
    }
  }
  return { containerEvents, barrierEvents, reconciledCount }
}

function unitToSetRef(unit: string): string {
  if (unit === "人" || unit === "名") return "party:队伍"
  return `inventory:${unit}`
}

function extractCountsAndTimeline(
  sentences: ReadonlyArray<{ sceneIndex: number; text: string }>,
  chapter: number,
  priorDay?: number,
): {
  setCountSnapshots: SetCountSnapshot[]
  explainedCountDeltas: Record<string, number>
  timelineEvents: TimelineDriftEvent[]
  latestDayAnchor?: number
  reconciledCount: number
} {
  const latestCountByRef = new Map<string, number>()
  const explainedCountDeltas: Record<string, number> = {}
  const timelineEvents: TimelineDriftEvent[] = []
  let maxDay = priorDay
  let latestDayAnchor: number | undefined
  let reconciledCount = 0

  for (const { text } of sentences) {
    for (const m of text.matchAll(STOCK_SET_RE)) {
      const count = parseCnOrArabic(m[1]!)
      if (count !== null) latestCountByRef.set(unitToSetRef(m[2]!), count)
    }
    for (const m of text.matchAll(DELTA_GAIN_RE)) {
      const n = parseCnOrArabic(m[1]!)
      if (n !== null) {
        const ref = unitToSetRef(m[2]!)
        explainedCountDeltas[ref] = (explainedCountDeltas[ref] ?? 0) + n
        reconciledCount += 1
      }
    }
    for (const m of text.matchAll(DELTA_LOSS_RE)) {
      const n = parseCnOrArabic(m[1]!)
      if (n !== null) {
        const ref = unitToSetRef(m[2]!)
        explainedCountDeltas[ref] = (explainedCountDeltas[ref] ?? 0) - n
        reconciledCount += 1
      }
    }

    if (FLASHBACK_MARKER_RE.test(text)) {
      reconciledCount += 1
      continue
    }
    for (const m of text.matchAll(DAY_ANCHOR_RE)) {
      const day = parseCnOrArabic(m[1]!)
      if (day === null) continue
      latestDayAnchor = day
      if (maxDay !== undefined && day < maxDay) {
        const mag = Math.max(1, maxDay - day)
        timelineEvents.push({
          ref: "timeline:主线",
          chapter: Math.max(1, chapter - 1),
          referencedChapter: chapter,
        })
        timelineEvents.push({
          ref: "timeline:主线",
          chapter,
          referencedChapter: chapter - Math.min(3, mag),
        })
      } else {
        maxDay = day
      }
    }
    if (DAY_REGRESSION_WORDS_RE.test(text) && maxDay !== undefined && !/回忆|相比|之前/.test(text)) {
      timelineEvents.push({
        ref: "timeline:主线",
        chapter: Math.max(1, chapter - 1),
        referencedChapter: chapter,
      })
      timelineEvents.push({
        ref: "timeline:主线",
        chapter,
        referencedChapter: chapter - 1,
      })
    }
  }

  const setCountSnapshots: SetCountSnapshot[] = [...latestCountByRef.entries()].map(
    ([ref, count]) => ({ ref, chapter, count }),
  )
  return { setCountSnapshots, explainedCountDeltas, timelineEvents, latestDayAnchor, reconciledCount }
}

function extractSecretViolationsAndClaims(
  sentences: ReadonlyArray<{ sceneIndex: number; text: string }>,
  chapter: number,
  options: PhysicalContinuityExtractOptions,
): {
  secretViolations: SecretKnowledgeViolation[]
  characterClaims: CharacterClaim[]
  reconciledCount: number
} {
  const secretViolations: SecretKnowledgeViolation[] = []
  const characterClaims: CharacterClaim[] = []
  const rules = options.secretRules ?? []
  const knownChars = options.knownCharacters ?? []
  let reconciledCount = 0

  for (const { text } of sentences) {
    const isPrivate = PRIVATE_THOUGHT_RE.test(text)
    const isPublicSpeech = isPrivate
      ? PUBLIC_SPEECH_VERB_RE.test(text)
      : PUBLIC_SPEECH_RE.test(text)
    const chars = detectCharactersInSentence(text, knownChars)

    if (rules.length > 0 && chars.length > 0) {
      if (isPrivate && !isPublicSpeech) {
        reconciledCount += 1
      } else if (isPublicSpeech && !NEGATION_KNOW_RE.test(text)) {
        for (const ch of chars) {
          for (const rule of rules) {
            if (rule.character !== ch) continue
            if (rule.disclosedAtChapter !== undefined && chapter >= rule.disclosedAtChapter) continue
            if (rule.allowedHolders?.includes(ch)) continue
            const terms = [rule.secret, ...(rule.secretTerms ?? [])].filter(Boolean)
            const matchedTerm = terms.find((term) => text.includes(term))
            if (matchedTerm) {
              secretViolations.push({
                character: ch,
                secret: rule.secret,
                chapter,
                matchedTerm,
                context: /["“「]/.test(text) ? "dialogue" : "declaration",
                evidence: `ch${chapter}:${ch}:${matchedTerm}`,
              })
            }
          }
        }
      }
    }

    for (const ch of chars) {
      const realmMatch = text.match(/(?:突破到|晋升|踏入|已是|修为在?)([\u4e00-\u9fa5]{1,4}(?:期|境|层|阶|品))/)
      if (realmMatch) {
        characterClaims.push({
          ref: `character:${ch}`,
          character: ch,
          category: "ability",
          key: "境界",
          value: realmMatch[1]!,
          sourceChapter: chapter,
          confidence: isPrivate ? 0.6 : 0.9,
          grade: isPrivate ? "observed" : "canon",
          supersedes: /突破|晋升|踏入/.test(text),
        })
      }
      if (DEATH_RE.test(text) && !FLASHBACK_MARKER_RE.test(text)) {
        characterClaims.push({
          ref: `character:${ch}`,
          character: ch,
          category: "status",
          key: "生死",
          value: "已死",
          sourceChapter: chapter,
          confidence: 0.95,
          grade: "canon",
        })
      }
    }
  }
  return { secretViolations, characterClaims, reconciledCount }
}

/**
 * 零 LLM PageGod V44 散文容错物理切片抽取。
 */
export function extractPhysicalContinuitySlicesFromText(
  text: string,
  chapter: number,
  options: PhysicalContinuityExtractOptions = {},
): ExtractedPhysicalSlices {
  if (!text.trim() || chapter < 1) {
    return {
      chapter,
      timelineEvents: [],
      barrierEvents: [],
      presenceEvents: [],
      containerEvents: [],
      setCountSnapshots: [],
      characterClaims: [],
      secretViolations: [],
      reconciledCount: 0,
      locationAtEnd: {},
      deadCharacters: [],
      departedCharacters: [],
      explainedCountDeltas: {},
    }
  }
  const sentences = splitSentencesWithScenes(text)
  const presence = extractPresenceAndReconcile(sentences, chapter, options)
  const structures = extractContainerAndBarrierEvents(sentences, chapter, options)
  const countsAndTime = extractCountsAndTimeline(sentences, chapter, options.priorTimelineDay)
  const secretsAndClaims = extractSecretViolationsAndClaims(sentences, chapter, options)

  return {
    chapter,
    timelineEvents: countsAndTime.timelineEvents,
    barrierEvents: structures.barrierEvents,
    presenceEvents: presence.presenceEvents,
    containerEvents: structures.containerEvents,
    setCountSnapshots: countsAndTime.setCountSnapshots,
    characterClaims: secretsAndClaims.characterClaims,
    secretViolations: secretsAndClaims.secretViolations,
    reconciledCount:
      presence.reconciledCount +
      structures.reconciledCount +
      countsAndTime.reconciledCount +
      secretsAndClaims.reconciledCount,
    locationAtEnd: presence.locationAtEnd,
    deadCharacters: presence.deadCharacters,
    departedCharacters: presence.departedCharacters,
    latestDayAnchor: countsAndTime.latestDayAnchor,
    explainedCountDeltas: countsAndTime.explainedCountDeltas,
  }
}

/**
 * 提示词门控私密知情词边界过滤：剔除标记为 [secret]/[private] 或未授权持有者的秘密事实。
 */
export function filterPromptSecretKnowledge(
  facts: readonly string[],
  viewerCharacter?: string,
  secretRules: readonly SecretKnowledgeRule[] = [],
): string[] {
  return facts.filter((fact) => {
    const trimmed = fact.trim()
    if (!trimmed) return false
    if (/^\[(?:secret|private|秘密)\]/i.test(trimmed)) return false
    if (viewerCharacter) {
      for (const rule of secretRules) {
        if (rule.character === viewerCharacter && !rule.allowedHolders?.includes(viewerCharacter)) {
          const terms = [rule.secret, ...(rule.secretTerms ?? [])].filter(Boolean)
          if (terms.some((t) => trimmed.includes(t))) return false
        }
      }
    }
    return true
  })
}

const GRADE_RANK: Record<CharacterClaimGrade, number> = {
  canon: 3,
  observed: 2,
  rumor: 1,
}

function claimGrade(claim: CharacterClaim): CharacterClaimGrade {
  if (claim.grade) return claim.grade
  if (claim.confidence >= 0.8) return "canon"
  if (claim.confidence >= 0.5) return "observed"
  return "rumor"
}

/**
 * 分级角色 Claim 对账：按 (character, category, key) 聚合跨章声明，
 * 过滤低置信度传闻假阳性并捕获身份/状态/能力硬矛盾。
 */
export function reconcileCharacterClaims(
  claims: readonly CharacterClaim[],
): CharacterClaimReconciliationResult {
  if (claims.length === 0) {
    return { resolvedClaims: [], conflicts: [], suppressedRumorConflicts: 0, consistencyRate: 1 }
  }
  const groups = new Map<string, CharacterClaim[]>()
  for (const claim of claims) {
    const k = `${claim.character}|${claim.category}|${claim.key}`
    const arr = groups.get(k) ?? []
    arr.push(claim)
    groups.set(k, arr)
  }

  const resolvedClaims: CharacterClaim[] = []
  const conflicts: CharacterClaimConflict[] = []
  let suppressedRumorConflicts = 0
  let consistentGroups = 0

  for (const [, group] of groups) {
    const sorted = [...group].sort(
      (a, b) =>
        a.sourceChapter - b.sourceChapter ||
        GRADE_RANK[claimGrade(b)] - GRADE_RANK[claimGrade(a)] ||
        b.confidence - a.confidence,
    )
    let active = sorted[0]!
    let groupHasConflict = false

    for (let i = 1; i < sorted.length; i += 1) {
      const next = sorted[i]!
      if (next.value.trim() === active.value.trim()) continue

      const activeGrade = claimGrade(active)
      const nextGrade = claimGrade(next)
      if (nextGrade === "rumor" && activeGrade !== "rumor") {
        suppressedRumorConflicts += 1
        continue
      }
      if (activeGrade === "rumor" && nextGrade !== "rumor") {
        active = next
        continue
      }
      if (next.supersedes) {
        active = next
        continue
      }

      groupHasConflict = true
      const isDeathConflict =
        next.category === "status" &&
        (active.value.includes("死") || next.value.includes("死"))
      const severity: "critical" | "warning" =
        isDeathConflict || (activeGrade === "canon" && nextGrade === "canon" && next.confidence >= 0.85)
          ? "critical"
          : "warning"
      conflicts.push({
        ref: next.ref || `character:${next.character}`,
        character: next.character,
        category: next.category,
        key: next.key,
        expectedValue: active.value,
        conflictingValue: next.value,
        firstChapter: active.sourceChapter,
        conflictChapter: next.sourceChapter,
        severity,
        message: `角色 ${next.character} [${next.category}.${next.key}] 跨章冲突：第 ${active.sourceChapter} 章「${active.value}」vs 第 ${next.sourceChapter} 章「${next.value}」`,
        evidence: `claim=${next.category}.${next.key}; ch${active.sourceChapter}=${active.value}; ch${next.sourceChapter}=${next.value}`,
      })
    }
    if (!groupHasConflict) consistentGroups += 1
    resolvedClaims.push(active)
  }

  return {
    resolvedClaims,
    conflicts,
    suppressedRumorConflicts,
    consistencyRate: groups.size > 0 ? consistentGroups / groups.size : 1,
  }
}

function resolveClaimConflictDimId(c: CharacterClaimConflict): AuditDimensionId {
  if (c.category === "ability") return "ability_consistency"
  if (c.category === "location") return "location_consistency"
  if (c.category === "knowledge") {
    return c.key.startsWith("秘密:") ? "secret_guarding" : "knowledge_boundary"
  }
  if (c.category === "identity") return "canon_alignment"
  return "character_consistency"
}

export function characterClaimConflictsToFindings(
  conflicts: readonly CharacterClaimConflict[],
): ContinuityFinding[] {
  return conflicts.map((c) => ({
    type:
      c.category === "status"
        ? "dead_character_state"
        : c.category === "knowledge"
          ? "knowledge_boundary"
          : c.category === "location"
            ? "presence_path"
            : "timeline_drift",
    subtype: "consistency_mechanical",
    severity: c.severity,
    ref: c.ref,
    message: c.message,
    chapter: c.conflictChapter,
    evidence: c.evidence,
    taxonomyDimId: resolveClaimConflictDimId(c),
    canonicalFamily: "character_state",
  }))
}

function buildSnapshotBaselineText(snapshot: ChapterSnapshot): string {
  return [
    snapshot.summary,
    ...snapshot.events,
    ...snapshot.characterStateChanges,
    ...snapshot.timelineEvents,
  ]
    .filter(Boolean)
    .join("。")
}

interface MergeAccumulator {
  timelineEvents: TimelineDriftEvent[]
  barrierEvents: BarrierStateEvent[]
  presenceEvents: PresenceEvent[]
  containerEvents: ContainerStateEvent[]
  setCountSnapshots: SetCountSnapshot[]
  characterClaims: CharacterClaim[]
  secretViolations: SecretKnowledgeViolation[]
  priorPresence: Record<string, PriorPresenceRecord>
  knownCharacters: Set<string>
  knownLocations: Set<string>
  secretRules: SecretKnowledgeRule[]
  lastSetCount: Map<string, number>
  setCountHistoryIdx: Map<string, number[]>
  priorDay?: number
  reconciledCount: number
}

function appendSliceToAccumulator(acc: MergeAccumulator, slice: ExtractedPhysicalSlices): void {
  acc.timelineEvents.push(...slice.timelineEvents)
  acc.barrierEvents.push(...slice.barrierEvents)
  acc.presenceEvents.push(...slice.presenceEvents)
  acc.containerEvents.push(...slice.containerEvents)
  acc.characterClaims.push(...slice.characterClaims)
  acc.secretViolations.push(...slice.secretViolations)
  for (const v of slice.secretViolations) {
    acc.characterClaims.push({
      ref: `character:${v.character}`,
      character: v.character,
      category: "knowledge",
      key: `秘密:${v.secret}`,
      value: "公开泄密",
      sourceChapter: v.chapter,
      confidence: 0.95,
      grade: "canon",
      evidence: v.evidence,
    })
  }
  acc.reconciledCount += slice.reconciledCount

  for (const snap of slice.setCountSnapshots) {
    const prev = acc.lastSetCount.get(snap.ref)
    const delta = slice.explainedCountDeltas[snap.ref] ?? 0
    if (prev !== undefined && delta !== 0 && prev + delta === snap.count) {
      for (const idx of acc.setCountHistoryIdx.get(snap.ref) ?? []) {
        acc.setCountSnapshots[idx] = { ...acc.setCountSnapshots[idx]!, count: snap.count }
      }
      acc.reconciledCount += 1
    }
    const nextIdx = acc.setCountSnapshots.length
    acc.setCountSnapshots.push(snap)
    const list = acc.setCountHistoryIdx.get(snap.ref) ?? []
    list.push(nextIdx)
    acc.setCountHistoryIdx.set(snap.ref, list)
    acc.lastSetCount.set(snap.ref, snap.count)
  }

  for (const [name, loc] of Object.entries(slice.locationAtEnd)) {
    acc.priorPresence[name] = { location: loc, status: "alive", chapter: slice.chapter }
  }
  for (const name of slice.deadCharacters) {
    acc.priorPresence[name] = {
      location: acc.priorPresence[name]?.location ?? "",
      status: "dead",
      chapter: slice.chapter,
    }
  }
  for (const name of slice.departedCharacters) {
    acc.priorPresence[name] = {
      location: acc.priorPresence[name]?.location ?? "",
      status: "departed",
      chapter: slice.chapter,
    }
  }
  if (slice.latestDayAnchor !== undefined) acc.priorDay = slice.latestDayAnchor
}

function registerSnapshotKnowledgeAndDeaths(acc: MergeAccumulator, snap: ChapterSnapshot): void {
  for (const c of snap.characters) acc.knownCharacters.add(c)
  for (const l of snap.locations) acc.knownLocations.add(l)
  for (const kc of snap.knowledgeChanges) {
    const m = kc.match(/^([^\s：:]{1,8})不知道(.+)$/)
    if (m) {
      const charName = m[1]!
      const secret = m[2]!.trim()
      acc.secretRules.push({ character: charName, secret })
      acc.characterClaims.push({
        ref: `character:${charName}`,
        character: charName,
        category: "knowledge",
        key: `秘密:${secret}`,
        value: "未知",
        sourceChapter: snap.chapterNumber,
        confidence: 0.95,
        grade: "canon",
      })
    }
  }
  for (const stateLine of snap.characterStateChanges) {
    if (DEATH_RE.test(stateLine)) {
      const name = stateLine.split(/[：:]/)[0]?.trim()
      if (name) {
        acc.priorPresence[name] = {
          location: acc.priorPresence[name]?.location ?? "",
          status: "dead",
          chapter: snap.chapterNumber,
        }
        acc.characterClaims.push({
          ref: `character:${name}`,
          character: name,
          category: "status",
          key: "生死",
          value: "已死",
          sourceChapter: snap.chapterNumber,
          confidence: 0.95,
          grade: "canon",
        })
      }
    }
  }
}

/**
 * 跨章合并物理切片：聚合多章快照与可选原文，产出可直接喂入 ContinuityInput 的 5 切片 + characterClaims。
 */
export function mergeChapterPhysicalSlices(
  snapshots: readonly ChapterSnapshot[],
  currentText?: string,
  currentChapter?: number,
  options: MergePhysicalSlicesOptions = {},
): ExtractedPhysicalSlices {
  const validSnapshots = [...snapshots]
    .filter((s) => Number.isInteger(s.chapterNumber) && s.chapterNumber > 0)
    .sort((a, b) => a.chapterNumber - b.chapterNumber)
  const priorTextMap = new Map<number, string>()
  for (const pt of options.priorTexts ?? []) {
    if (pt.chapter > 0 && pt.text.trim()) priorTextMap.set(pt.chapter, pt.text)
  }

  const acc: MergeAccumulator = {
    timelineEvents: [],
    barrierEvents: [],
    presenceEvents: [],
    containerEvents: [],
    setCountSnapshots: [],
    characterClaims: [],
    secretViolations: [],
    priorPresence: { ...(options.priorPresence ?? {}) },
    knownCharacters: new Set<string>(options.knownCharacters ?? []),
    knownLocations: new Set<string>(options.knownLocations ?? []),
    secretRules: [...(options.secretRules ?? [])],
    lastSetCount: new Map<string, number>(),
    setCountHistoryIdx: new Map<string, number[]>(),
    priorDay: options.priorTimelineDay,
    reconciledCount: 0,
  }

  for (const snap of validSnapshots) {
    registerSnapshotKnowledgeAndDeaths(acc, snap)
    const text = priorTextMap.get(snap.chapterNumber) ?? buildSnapshotBaselineText(snap)
    const extracted = extractPhysicalContinuitySlicesFromText(text, snap.chapterNumber, {
      ...options,
      secretRules: acc.secretRules,
      knownCharacters: [...acc.knownCharacters],
      knownLocations: [...acc.knownLocations],
      priorPresence: acc.priorPresence,
      priorTimelineDay: acc.priorDay,
    })
    appendSliceToAccumulator(acc, extracted)
  }

  const targetChapter = currentChapter ?? (validSnapshots[validSnapshots.length - 1]?.chapterNumber ?? 0) + 1
  if (currentText && currentText.trim() && targetChapter > 0) {
    const currentSlice = extractPhysicalContinuitySlicesFromText(currentText, targetChapter, {
      ...options,
      secretRules: acc.secretRules,
      knownCharacters: [...acc.knownCharacters],
      knownLocations: [...acc.knownLocations],
      priorPresence: acc.priorPresence,
      priorTimelineDay: acc.priorDay,
    })
    appendSliceToAccumulator(acc, currentSlice)
  }

  return {
    chapter: targetChapter,
    timelineEvents: acc.timelineEvents,
    barrierEvents: acc.barrierEvents,
    presenceEvents: acc.presenceEvents,
    containerEvents: acc.containerEvents,
    setCountSnapshots: acc.setCountSnapshots,
    characterClaims: acc.characterClaims,
    secretViolations: acc.secretViolations,
    reconciledCount: acc.reconciledCount,
    locationAtEnd: Object.fromEntries(
      Object.entries(acc.priorPresence).filter(([, v]) => v.location).map(([k, v]) => [k, v.location]),
    ),
    deadCharacters: Object.entries(acc.priorPresence).filter(([, v]) => v.status === "dead").map(([k]) => k),
    departedCharacters: Object.entries(acc.priorPresence).filter(([, v]) => v.status === "departed").map(([k]) => k),
    latestDayAnchor: acc.priorDay,
    explainedCountDeltas: {},
  }
}
