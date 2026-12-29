// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * zero-frame-seam-verifier.ts — 跨章「零帧衔接」物理连续性确定性核验器（Issue #155.1）。
 *
 * 100% 确定性、零 LLM、零磁盘写：对比第 N-1 章末尾窗口（默认 500 字）与第 N 章开头窗口（默认 500 字），
 * 核验 6 项微状态（时辰天气、物理位置、在场人物、姿态伤势、手持/装配道具、激活中 secrecy-locks）
 * 以及悬念硬切丢线、元叙事回顾（上章回顾）与逐句复读重叠。
 * 严守门控优先级：Consistency(P0) > Anti-AI(P1) > Quality(P2)。
 */

import { isLockActiveAtChapter, type SecrecyLockRule } from "../canon/secrecy-locks"
import type { NovelReviewResult } from "./review-adapter"

const DEFAULT_SEAM_WINDOW_CHARS = 500
const EXCERPT_MAX_CHARS = 90

export type ZeroFrameSeamSeverity = "p0" | "p1" | "p2"

export type ZeroFrameSeamFindingCode =
  | "location_discontinuity"
  | "time_anchor_discontinuity"
  | "weather_discontinuity"
  | "injury_posture_discontinuity"
  | "held_item_discontinuity"
  | "participant_drop"
  | "cliffhanger_drop"
  | "seam_secrecy_lock_leak"
  | "meta_recap_opening"
  | "verbatim_tail_echo"

export interface ZeroFrameMicroState {
  timePhase: string | null
  timeEvidence: string | null
  dayAnchor: number | null
  weather: string | null
  weatherEvidence: string | null
  locations: string[]
  participants: string[]
  departedParticipants: string[]
  injuries: string[]
  postures: string[]
  heldItems: string[]
  activeSecrecyLockIds: string[]
}

export interface ZeroFrameSeamFinding {
  code: ZeroFrameSeamFindingCode
  severity: ZeroFrameSeamSeverity
  message: string
  prevTailExcerpt: string
  currHeadExcerpt: string
  suggestion: string
  evidence?: string
}

export interface ZeroFrameSeamSummaryMetrics {
  windowChars: number
  prevTailChars: number
  currHeadChars: number
  hasTransitionCue: boolean
  transitionCueText: string | null
  overlapRatio: number
  p0Count: number
  p1Count: number
  p2Count: number
  skippedReason: string | null
}

export interface ZeroFrameSeamReport {
  passed: boolean
  score: number
  previousChapterNumber: number | null
  currentChapterNumber: number | null
  findings: ZeroFrameSeamFinding[]
  prevMicroState: ZeroFrameMicroState
  currMicroState: ZeroFrameMicroState
  summary: ZeroFrameSeamSummaryMetrics
}

export interface VerifyZeroFrameSeamInput {
  previousChapterText: string
  currentChapterText: string
  previousChapterNumber?: number
  currentChapterNumber?: number
  windowChars?: number
  knownCharacters?: readonly string[]
  knownLocations?: readonly string[]
  activeSecrecyLocks?: readonly SecrecyLockRule[]
}

const TRANSITION_CUE_RE =
  /(?:翌日清晨|次日一早|翌日|次日|第二天|第三天|次晨|翌晨|次夜|一夜过去|一夜无话|一觉睡到|转眼间|转眼|转瞬|不知过了多久|许久之后|良久之后|片刻之后|半晌之后|天色大亮|天明时分|天亮后|与此同时|同一时间|同一时刻|另一边|另一头|视线转向|镜头一转|话分两头|数里之外|十里之外|百里之外|千里之外|【[^】]{1,16}视角】|[一二三四五六七八九十百千万两半\d]+(?:日|天|夜|更|个?时辰|炷香|盏茶|刻钟|月|年|周)(?:后|之后|过后|过去|以后))/

const MAJOR_SEAM_BREAK_RE =
  /(?:翌日清晨|次日一早|翌日|次日|第二天|第三天|次晨|翌晨|次夜|一夜过去|一夜无话|一觉睡到|与此同时|同一时间|同一时刻|另一边|另一头|视线转向|镜头一转|话分两头|数里之外|十里之外|百里之外|千里之外|【[^】]{1,16}视角】|[一二三四五六七八九十百千万两半\d]+(?:日|天|夜|更|个?时辰|月|年|周)(?:后|之后|过后|过去|以后))/

const LEADING_SCENE_BREAK_RE = /^\s*(?:\*{3,}|-{3,}|={3,}|＊{3,})/

const META_RECAP_RE =
  /(?:上章回顾|上一章回顾|前情提要|前文提要|书接上回|接上一章|接上章|上回说到|上一章说到|上一章结尾|回顾上一章|正如上一章|上一章中)/

const FLASHBACK_CUE_RE = /(?:回忆|想起|想到|昨日|昨天|先前|此前|当年|梦里|噩梦|往事)/
const FLASHBACK_SUFFIX_RE = /(?:往事|旧事|回忆|梦里|噩梦)/
const EVENING_DUSK_EVIDENCE_RE = /(?:酉时|傍晚|黄昏|日落|夕阳|暮色)/

const TIME_PHASE_RULES: ReadonlyArray<{ phase: string; order: number; re: RegExp }> = [
  { phase: "late_night", order: 0, re: /(?:子时|丑时|深夜|半夜|午夜|三更|四更|五更|子夜|夜深人静)/g },
  { phase: "dawn", order: 1, re: /(?:寅时|卯时|黎明|拂晓|破晓|清晨|晨光|朝阳|天刚蒙蒙亮)/g },
  { phase: "morning", order: 2, re: /(?:辰时|巳时|上午|早间)/g },
  { phase: "noon", order: 3, re: /(?:午时|正午|日中|晌午|烈日当空)/g },
  { phase: "afternoon_dusk", order: 4, re: /(?:未时|申时|酉时|午后|下午|傍晚|黄昏|日落|夕阳|暮色)/g },
  { phase: "night", order: 5, re: /(?:戌时|亥时|入夜|夜幕|夜晚|夜间|夜色|漆黑的夜)/g },
]

const PHASE_ORDER = new Map(TIME_PHASE_RULES.map((r) => [r.phase, r.order]))

const DAY_ANCHOR_RE = /第([一二三四五六七八九十百\d]+)(?:天|日)/g

const WEATHER_RULES: ReadonlyArray<{ kind: string; re: RegExp }> = [
  { kind: "rain", re: /(?:倾盆大雨|暴雨|大雨|雷雨|骤雨|滂沱大雨)/g },
  { kind: "snow", re: /(?:暴雪|大雪纷飞|鹅毛大雪|风雪交加)/g },
  { kind: "sunny", re: /(?:烈日当空|艳阳高照|晴空万里|万里无云|阳光明媚|炙热阳光)/g },
]

const WEATHER_TRANSITION_RE = /(?:雨停|雨歇|雪停|放晴|雨过天晴|拨云见日|乌云散去|天色转晴|骤然变天|乌云压顶)/

const LOCATION_REGEX =
  /(?:在|身处|位于|置身于|留在|停在|立于|坐于|躲在|藏在|回到|走进|走入|步入|踏入|来到|抵达)([\u4e00-\u9fa5]{2,8}(?:大殿|书房|客栈|酒楼|茶楼|茶馆|医馆|药铺|衙门|地牢|密室|山洞|竹林|码头|港口|广场|校场|演武场|城门|山门|驿站|军营|宗门|主殿|偏殿|后院|前院|院落|堂屋|房间|卧室|厢房|城|镇|村|府|殿|堂|阁|楼|亭|屋|室|山|峰|谷|峡|林|崖|湖|岛|寺|庙|观|塔|寨|营|牢|狱|巷))/g

const LOCATION_STOPWORDS = new Set(["原地", "这里", "那里", "此处", "彼处", "四周", "门口", "门外", "屋里", "屋外"])
const LOCATION_NON_PRESENT_RE = /(?:想起|想到|提及|听说|谈起|打算去|准备去|遥望|远眺|梦里|回忆)$/
const LOCATION_MOVEMENT_BRIDGE_RE =
  /(?:走出|离开|转身离|穿过|一路|行至|赶到|赶至|来到|回到|迈步|走入|走进|步入|踏入|推门|退回|逃往|奔向|前往|抵达|跨入|冲出)/

const SPEAKER_RE =
  /([\u4e00-\u9fa5]{2,4})(?:道|说道|问道|喝道|冷声道|低声道|沉声道|笑道|叹道|喊道|叫道|开口|回道|答道)[：:，,]?[“「"]/g

const SPEAKER_STOPWORDS = new Set([
  "自己", "众人", "旁人", "对方", "心中", "心里", "声音", "忽然", "立刻", "随后",
  "此时", "这时", "有人", "大家", "他们", "她们", "我们", "你们", "那人", "此人",
  "冷声", "低声", "沉声", "轻声", "高声", "大声", "小声", "连忙", "急忙", "起身",
])

const DEPARTURE_PATTERNS = [
  "转身离去", "转身离开", "径直离去", "拂袖而去", "告辞离去", "退了出去", "退出门外", "离开了房间", "离开了大殿",
]

const SEVERE_INJURY_RE =
  /(?:鲜血淋漓|血流不止|血流如注|喷出一口鲜血|吐出一口鲜血|重伤倒地|身受重伤|重创|肋骨断|断臂|断腿|腿断|右臂折断|左臂折断|左肩中箭|右肩中箭|胸口中剑|胸口中刀|伤势极重|伤口崩裂|经脉寸断|丹田受损)/g

const INCAPACITATED_POSTURE_RE =
  /(?:昏迷不醒|彻底昏迷|晕倒在地|倒地不起|动弹不得|奄奄一息|五花大绑|铁链锁住|戴着镣铐|被点穴|按倒在地)/g

const RECOVERY_OR_WAKE_RE =
  /(?:醒来|苏醒|睁开眼|挣脱|松绑|解开|扶起|搀扶|爬起|撑起|勉强|咬牙|忍痛|包扎|止血|敷药|服下|疗伤|丹药|愈合|缓过气|强撑)/

const VIGOROUS_ACTION_RE =
  /(?:健步如飞|身轻如燕|纵身一跃|大步流星|毫发无损|完好无损|神清气爽|神采奕奕|生龙活虎|全速狂奔|轻松跃上|大笑起身|挥剑连斩|身形矫健)/

const STANDING_ACTIVE_RE = /(?:大步走|起身走|快步走|抬步走向|拔剑迎敌|迈步而出|翻身跃起)/

const HELD_ITEM_RE =
  /(?:手持|握着|紧握|攥着|捏着|举着|提着|拎着|扛着|捧着|拔出|抽出|祭出|亮出)(?:一把|一柄|一根|一枚|一块|一张|那把|那柄|那枚|那块|手中|手里)?([\u4e00-\u9fa5]{1,6}(?:长剑|短剑|铁剑|木剑|断剑|长刀|短刀|大刀|匕首|长枪|长戟|折扇|玉佩|令牌|玉牌|法印|符箓|玉简|账册|灯笼|火折子|瓷瓶|药瓶|酒葫芦|长鞭|剑|刀|枪|戟|斧|盾))/g

const STATIC_HOLD_RE =
  /(?:手持|握着|紧握|攥着|举着|提着|拎着)(?:一把|一柄|一根|那把|那柄|手中|手里)?([\u4e00-\u9fa5]{1,6}(?:长剑|短剑|铁剑|木剑|断剑|长刀|短刀|大刀|匕首|长枪|长戟|折扇|长鞭|剑|刀|枪|戟|斧|盾))/g

const ITEM_RELEASE_OR_SWAP_RE =
  /(?:放下|收起|收入|插回|归鞘|掷出|扔掉|抛下|递给|塞入|放回|换出|换上|改换|换成|丢下)/

const EMPTY_HANDS_RE = /(?:两手空空|空着双手|赤手空拳|手中无物)/

const IMMINENT_CLIFFHANGER_RE =
  /(?:剑锋已至|刀光劈下|一剑刺向|一刀斩来|箭矢破空|暗器袭来|杀意骤起|迎面砸来|扑面而来|轰然炸裂|破门而入|黑影闪出|寒光一闪|脖颈一凉|抵在喉间|枪口对准|一声惨叫|戛然而止|话音未落|话还未说完|正要开口)/

const URGENT_QUESTION_END_RE = /(?:[？?]|……|——)[”」"]?$/

const REACTION_CONTINUE_RE =
  /(?:闪身|侧身|格挡|避开|挡下|迎上|反手|拔剑|喝道|冷笑|皱眉|瞳孔骤缩|心中一凛|话音刚落|答道|回道|说道|开口|低声|咬牙|急忙|猛地|连忙|转身|抬头|望去|盯着|躲过|接住|迎击)/

const OPENING_PRONOUN_RE = /^[\s“「"‘']*(?:他|她|那人|对方|两人|二人|众人|这人|此人)/

const INNER_MONOLOGUE_RE = /(?:心中暗道|暗自思忖|心里明白|暗想|心中默念|心下盘算)/
const SCENE_DIVIDER_LINE_RE = /^\s*(?:---+|\*\*\*+|===+|＊{3,}|#{2,4}\s+)/m

function stripChapterFrontmatterAndTitle(text: string): string {
  const normalized = (text ?? "").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n")
  let body = normalized
  if (body.startsWith("---\n")) {
    const endIdx = body.indexOf("\n---", 4)
    if (endIdx !== -1) {
      const after = body.indexOf("\n", endIdx + 4)
      body = after === -1 ? "" : body.slice(after + 1)
    }
  }
  body = body.trimStart()
  if (/^#\s+[^\n]+/.test(body)) {
    const firstNewline = body.indexOf("\n")
    body = firstNewline === -1 ? "" : body.slice(firstNewline + 1)
  }
  return body.trim()
}

function buildExcerpt(text: string, fromEnd: boolean, maxLen = EXCERPT_MAX_CHARS): string {
  const flat = text.replace(/\s+/g, " ").trim()
  if (flat.length <= maxLen) return flat
  return fromEnd ? `…${flat.slice(-maxLen)}` : `${flat.slice(0, maxLen)}…`
}

function parseSimpleDayNumber(token: string): number | null {
  if (/^\d+$/.test(token)) return Number.parseInt(token, 10)
  const digits: Record<string, number> = {
    零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
  }
  let total = 0
  let cur = 0
  for (const ch of token) {
    if (ch in digits) {
      cur = digits[ch]!
    } else if (ch === "十") {
      total += (cur || 1) * 10
      cur = 0
    } else if (ch === "百") {
      total += (cur || 1) * 100
      cur = 0
    } else {
      return null
    }
  }
  total += cur
  return total > 0 ? total : null
}

function detectTransitionCue(currHead: string): { hasCue: boolean; cueText: string | null } {
  const opening = currHead.slice(0, 200)
  if (LEADING_SCENE_BREAK_RE.test(opening)) {
    return { hasCue: true, cueText: "scene_divider" }
  }
  const match = opening.match(TRANSITION_CUE_RE)
  if (match) {
    return { hasCue: true, cueText: match[0] }
  }
  return { hasCue: false, cueText: null }
}

function isInFlashbackContext(text: string, matchStart: number, matchEnd: number): boolean {
  const rawBefore = text.slice(Math.max(0, matchStart - 20), matchStart)
  const sentBreak = Math.max(
    rawBefore.lastIndexOf("。"),
    rawBefore.lastIndexOf("！"),
    rawBefore.lastIndexOf("？"),
    rawBefore.lastIndexOf("!"),
    rawBefore.lastIndexOf("?"),
    rawBefore.lastIndexOf("\n"),
  )
  const before = sentBreak === -1 ? rawBefore : rawBefore.slice(sentBreak + 1)
  if (FLASHBACK_CUE_RE.test(before)) return true
  const rawAfter = text.slice(matchEnd, Math.min(text.length, matchEnd + 10))
  const clauseBreak = rawAfter.search(/[，,；;。！？!?\n]/)
  const after = clauseBreak === -1 ? rawAfter : rawAfter.slice(0, clauseBreak)
  return FLASHBACK_SUFFIX_RE.test(after)
}

function extractTimeAnchor(
  text: string,
  pickLast: boolean,
  ignoreFlashback: boolean,
): { phase: string | null; evidence: string | null; dayAnchor: number | null } {
  const hits: Array<{ index: number; phase: string; evidence: string }> = []
  for (const rule of TIME_PHASE_RULES) {
    rule.re.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = rule.re.exec(text)) !== null) {
      if (ignoreFlashback && isInFlashbackContext(text, match.index, match.index + match[0].length)) {
        continue
      }
      hits.push({ index: match.index, phase: rule.phase, evidence: match[0] })
    }
  }
  hits.sort((a, b) => a.index - b.index)
  const chosen = hits.length === 0 ? null : pickLast ? hits[hits.length - 1]! : hits[0]!

  DAY_ANCHOR_RE.lastIndex = 0
  const days: Array<{ index: number; day: number }> = []
  let dMatch: RegExpExecArray | null
  while ((dMatch = DAY_ANCHOR_RE.exec(text)) !== null) {
    if (ignoreFlashback && isInFlashbackContext(text, dMatch.index, dMatch.index + dMatch[0].length)) {
      continue
    }
    const parsed = parseSimpleDayNumber(dMatch[1] ?? "")
    if (parsed !== null) days.push({ index: dMatch.index, day: parsed })
  }
  const chosenDay = days.length === 0 ? null : pickLast ? days[days.length - 1]!.day : days[0]!.day

  return {
    phase: chosen?.phase ?? null,
    evidence: chosen?.evidence ?? null,
    dayAnchor: chosenDay,
  }
}

function extractWeatherAnchor(
  text: string,
  pickLast: boolean,
): { weather: string | null; evidence: string | null } {
  const hits: Array<{ index: number; kind: string; evidence: string }> = []
  for (const rule of WEATHER_RULES) {
    rule.re.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = rule.re.exec(text)) !== null) {
      hits.push({ index: match.index, kind: rule.kind, evidence: match[0] })
    }
  }
  hits.sort((a, b) => a.index - b.index)
  const chosen = hits.length === 0 ? null : pickLast ? hits[hits.length - 1]! : hits[0]!
  return { weather: chosen?.kind ?? null, evidence: chosen?.evidence ?? null }
}

function extractLocations(text: string, knownLocations: readonly string[]): string[] {
  const hits: Array<{ index: number; name: string }> = []
  const sortedKnown = [...knownLocations]
    .map((s) => s.trim())
    .filter((s) => s.length >= 2)
    .sort((a, b) => b.length - a.length)

  for (const loc of sortedKnown) {
    let pos = 0
    while (pos < text.length) {
      const idx = text.indexOf(loc, pos)
      if (idx === -1) break
      const before = text.slice(Math.max(0, idx - 12), idx)
      if (!LOCATION_NON_PRESENT_RE.test(before)) {
        hits.push({ index: idx, name: loc })
      }
      pos = idx + loc.length
    }
  }

  LOCATION_REGEX.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = LOCATION_REGEX.exec(text)) !== null) {
    const loc = (match[1] ?? "").trim()
    if (!loc || LOCATION_STOPWORDS.has(loc)) continue
    const before = text.slice(Math.max(0, match.index - 10), match.index)
    if (LOCATION_NON_PRESENT_RE.test(before)) continue
    hits.push({ index: match.index, name: loc })
  }

  hits.sort((a, b) => a.index - b.index)
  const seen = new Set<string>()
  const ordered: string[] = []
  for (const h of hits) {
    if (seen.has(h.name)) continue
    seen.add(h.name)
    ordered.push(h.name)
  }
  return ordered
}

function hasDepartureAfter(text: string, name: string): boolean {
  const lastIdx = text.lastIndexOf(name)
  if (lastIdx === -1) return false
  const after = text.slice(lastIdx, Math.min(text.length, lastIdx + name.length + 28))
  return DEPARTURE_PATTERNS.some((p) => after.includes(p))
}

function extractParticipants(
  text: string,
  knownCharacters: readonly string[],
): { participants: string[]; departedParticipants: string[] } {
  const active: string[] = []
  const departed: string[] = []
  const seen = new Set<string>()

  const cleanKnown = [...knownCharacters]
    .map((s) => s.trim())
    .filter((s) => s.length >= 2)
    .sort((a, b) => b.length - a.length)

  for (const name of cleanKnown) {
    if (!text.includes(name) || seen.has(name)) continue
    seen.add(name)
    if (hasDepartureAfter(text, name)) departed.push(name)
    else active.push(name)
  }

  if (cleanKnown.length === 0) {
    SPEAKER_RE.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = SPEAKER_RE.exec(text)) !== null) {
      const candidate = (match[1] ?? "").trim()
      if (!candidate || SPEAKER_STOPWORDS.has(candidate) || seen.has(candidate)) continue
      seen.add(candidate)
      if (hasDepartureAfter(text, candidate)) departed.push(candidate)
      else active.push(candidate)
    }
  }
  return { participants: active, departedParticipants: departed }
}

function collectRegexUnique(text: string, re: RegExp): string[] {
  re.lastIndex = 0
  const out: string[] = []
  const seen = new Set<string>()
  let match: RegExpExecArray | null
  while ((match = re.exec(text)) !== null) {
    const val = match[0]
    if (!seen.has(val)) {
      seen.add(val)
      out.push(val)
    }
  }
  return out
}

function extractHeldItems(text: string, filterReleased: boolean): string[] {
  HELD_ITEM_RE.lastIndex = 0
  const out: string[] = []
  const seen = new Set<string>()
  let match: RegExpExecArray | null
  while ((match = HELD_ITEM_RE.exec(text)) !== null) {
    const item = (match[1] ?? "").trim()
    if (!item || seen.has(item)) continue
    if (filterReleased) {
      const after = text.slice(match.index + match[0].length)
      if (ITEM_RELEASE_OR_SWAP_RE.test(after)) continue
    }
    seen.add(item)
    out.push(item)
  }
  return out
}

function normalizeSentenceForOverlap(raw: string): string {
  return raw.replace(/[\s，,。！？!?；;：:“”"‘’'「」『』（）()【】《》—…·\-]/g, "")
}

function computeFiveGramOverlap(prevText: string, currText: string): { ratio: number; matchedGrams: number } {
  const prevNorm = normalizeSentenceForOverlap(prevText.slice(-300))
  const currNorm = normalizeSentenceForOverlap(currText.slice(0, 260))
  if (prevNorm.length < 10 || currNorm.length < 10) return { ratio: 0, matchedGrams: 0 }
  const prevGrams = new Set<string>()
  for (let i = 0; i <= prevNorm.length - 5; i += 1) {
    prevGrams.add(prevNorm.slice(i, i + 5))
  }
  let matched = 0
  const total = currNorm.length - 4
  for (let i = 0; i < total; i += 1) {
    if (prevGrams.has(currNorm.slice(i, i + 5))) matched += 1
  }
  return { ratio: total > 0 ? matched / total : 0, matchedGrams: matched }
}

function checkMetaRecapAndEcho(
  prevTail: string,
  currHead: string,
  findings: ZeroFrameSeamFinding[],
): number {
  const opening = currHead.slice(0, 240)
  const metaMatch = opening.match(META_RECAP_RE)
  if (metaMatch) {
    findings.push({
      code: "meta_recap_opening",
      severity: "p1",
      message: `章首出现元叙事回顾标记「${metaMatch[0]}」，破坏零帧沉浸衔接`,
      prevTailExcerpt: buildExcerpt(prevTail, true),
      currHeadExcerpt: buildExcerpt(currHead, false),
      suggestion: "删除「上章回顾/前情提要/书接上回」等出戏总结，直接从当下动作或对话切入正文",
      evidence: `meta_marker=${metaMatch[0]}`,
    })
  }

  const prevSentences = prevTail
    .slice(-320)
    .split(/[。！？!?；;：:\n]+/)
    .map(normalizeSentenceForOverlap)
    .filter((s) => s.length >= 12)
  const currSentences = currHead
    .slice(0, 320)
    .split(/[。！？!?；;：:\n]+/)
    .map(normalizeSentenceForOverlap)
    .filter((s) => s.length >= 12)

  const echoed: string[] = []
  for (const prevSent of prevSentences) {
    if (currSentences.some((cs) => cs === prevSent || (prevSent.length >= 14 && cs.includes(prevSent)))) {
      if (!echoed.includes(prevSent)) echoed.push(prevSent)
    }
  }
  const { ratio: overlapRatio, matchedGrams } = computeFiveGramOverlap(prevTail, currHead)

  if (echoed.length >= 2 || (overlapRatio >= 0.55 && matchedGrams >= 40)) {
    findings.push({
      code: "verbatim_tail_echo",
      severity: "p0",
      message: `章首大段逐字复读上一章结尾（重复句 ${echoed.length} 处，重合度 ${Math.round(overlapRatio * 100)}%）`,
      prevTailExcerpt: buildExcerpt(prevTail, true),
      currHeadExcerpt: buildExcerpt(currHead, false),
      suggestion: "删去与上一章结尾高度重合的复述段落，从动作/对话的下一瞬直接续写",
      evidence: `echoed=${echoed.length}, overlap=${overlapRatio.toFixed(2)}`,
    })
  } else if (echoed.length >= 1 || (overlapRatio >= 0.32 && matchedGrams >= 16)) {
    findings.push({
      code: "verbatim_tail_echo",
      severity: "p1",
      message: `章首与上一章结尾存在明显原句复读/高重叠（重复句 ${echoed.length} 处，重合度 ${Math.round(overlapRatio * 100)}%）`,
      prevTailExcerpt: buildExcerpt(prevTail, true),
      currHeadExcerpt: buildExcerpt(currHead, false),
      suggestion: "压缩章首重复叙述，避免把上一章尾句原样重播一遍",
      evidence: `echoed=${echoed.length}, overlap=${overlapRatio.toFixed(2)}`,
    })
  }
  return overlapRatio
}

function isAllowedTimePhaseTransition(
  prevState: ZeroFrameMicroState,
  currState: ZeroFrameMicroState,
  prevOrd: number,
  currOrd: number,
): boolean {
  const isExplicitSameDay =
    prevState.dayAnchor !== null
    && currState.dayAnchor !== null
    && currState.dayAnchor === prevState.dayAnchor
  const isExplicitNextDay =
    prevState.dayAnchor !== null
    && currState.dayAnchor !== null
    && currState.dayAnchor === prevState.dayAnchor + 1
  const isAdjacentForward =
    currOrd === (prevOrd + 1) % 6 && !(isExplicitSameDay && prevOrd === 5 && currOrd === 0)
  if (isAdjacentForward) return true
  if (isExplicitSameDay) return false
  if (isExplicitNextDay) return true
  const isPrevEveningOrNight =
    prevOrd === 5
    || (prevOrd === 4 && prevState.timeEvidence !== null && EVENING_DUSK_EVIDENCE_RE.test(prevState.timeEvidence))
  return (
    (isPrevEveningOrNight && (currOrd === 0 || currOrd === 1 || currOrd === 2))
    || (prevOrd === 0 && currOrd === 2)
  )
}

function checkTimeAndWeatherSeam(
  prevTail: string,
  currHead: string,
  prevState: ZeroFrameMicroState,
  currState: ZeroFrameMicroState,
  findings: ZeroFrameSeamFinding[],
): void {
  if (prevState.dayAnchor !== null && currState.dayAnchor !== null && currState.dayAnchor < prevState.dayAnchor) {
    findings.push({
      code: "time_anchor_discontinuity",
      severity: "p0",
      message: `跨章天数倒流：上章尾为第${prevState.dayAnchor}天，本章首退回第${currState.dayAnchor}天且无回忆/跳时说明`,
      prevTailExcerpt: buildExcerpt(prevTail, true),
      currHeadExcerpt: buildExcerpt(currHead, false),
      suggestion: "核对章节时间锚点或补充明确的时间回溯/回忆过渡提示",
      evidence: `prevDay=${prevState.dayAnchor}, currDay=${currState.dayAnchor}`,
    })
  } else if (prevState.timePhase && currState.timePhase && prevState.timePhase !== currState.timePhase) {
    const prevOrd = PHASE_ORDER.get(prevState.timePhase) ?? -1
    const currOrd = PHASE_ORDER.get(currState.timePhase) ?? -1
    if (!isAllowedTimePhaseTransition(prevState, currState, prevOrd, currOrd)) {
      findings.push({
        code: "time_anchor_discontinuity",
        severity: "p0",
        message: `跨章时辰断层：上章尾为「${prevState.timeEvidence}」(${prevState.timePhase})，本章首无过渡直接跳至「${currState.timeEvidence}」(${currState.timePhase})`,
        prevTailExcerpt: buildExcerpt(prevTail, true),
        currHeadExcerpt: buildExcerpt(currHead, false),
        suggestion: "对齐两章衔接时辰，或在章首加入「次日/数个时辰后/翌日清晨」等明确时间过渡",
        evidence: `prev=${prevState.timeEvidence}(${prevState.timePhase}) -> curr=${currState.timeEvidence}(${currState.timePhase})`,
      })
    }
  }

  const prevW = prevState.weather
  const currW = currState.weather
  const weatherConflict =
    (prevW === "rain" && currW === "sunny")
    || (prevW === "snow" && currW === "sunny")
    || (prevW === "sunny" && (currW === "rain" || currW === "snow"))
  if (weatherConflict && !WEATHER_TRANSITION_RE.test(currHead.slice(0, 260))) {
    findings.push({
      code: "weather_discontinuity",
      severity: "p1",
      message: `跨章天气突变：上章尾为「${prevState.weatherEvidence}」，本章首无天气转折直接变为「${currState.weatherEvidence}」`,
      prevTailExcerpt: buildExcerpt(prevTail, true),
      currHeadExcerpt: buildExcerpt(currHead, false),
      suggestion: "保持相邻两章同一时刻天气一致，或补充雨歇放晴/天色骤变过渡句",
      evidence: `prevWeather=${prevState.weatherEvidence} -> currWeather=${currState.weatherEvidence}`,
    })
  }
}

function areLocationsCompatible(prevLoc: string, currLoc: string): boolean {
  return prevLoc === currLoc || prevLoc.includes(currLoc) || currLoc.includes(prevLoc)
}

function checkLocationSeam(
  prevTail: string,
  currHead: string,
  prevState: ZeroFrameMicroState,
  currState: ZeroFrameMicroState,
  findings: ZeroFrameSeamFinding[],
): void {
  if (prevState.locations.length === 0 || currState.locations.length === 0) return
  const prevLast = prevState.locations[prevState.locations.length - 1]!
  const currFirst = currState.locations[0]!
  if (areLocationsCompatible(prevLast, currFirst)) return
  if (LOCATION_MOVEMENT_BRIDGE_RE.test(currHead.slice(0, 220))) return

  findings.push({
    code: "location_discontinuity",
    severity: "p0",
    message: `跨章物理位置硬切：上章尾位于「${prevLast}」，本章首无移动或切场过渡直接置身「${currFirst}」`,
    prevTailExcerpt: buildExcerpt(prevTail, true),
    currHeadExcerpt: buildExcerpt(currHead, false),
    suggestion: "补充角色移动过程或明确的时间/视角切场提示（如「次日」「另一边」「行至…」）",
    evidence: `prevLocation=${prevLast} -> currLocation=${currFirst}`,
  })
}

function checkInjuryAndPostureSeam(
  prevTail: string,
  currHead: string,
  prevState: ZeroFrameMicroState,
  findings: ZeroFrameSeamFinding[],
): void {
  if (prevState.injuries.length === 0 && prevState.postures.length === 0) return
  const headSlice = currHead.slice(0, 350)
  if (RECOVERY_OR_WAKE_RE.test(headSlice)) return

  const vigorousHit = headSlice.match(VIGOROUS_ACTION_RE)
  const standingHit = prevState.postures.length > 0 ? headSlice.match(STANDING_ACTIVE_RE) : null
  const conflictMatch = vigorousHit ?? standingHit
  if (!conflictMatch) return

  const prevLabel = [...prevState.injuries, ...prevState.postures].slice(0, 2).join("、")
  findings.push({
    code: "injury_posture_discontinuity",
    severity: "p0",
    message: `跨章伤势/姿态断层：上章尾处于「${prevLabel}」状态，本章首未经疗伤/苏醒/挣脱直接出现「${conflictMatch[0]}」`,
    prevTailExcerpt: buildExcerpt(prevTail, true),
    currHeadExcerpt: buildExcerpt(currHead, false),
    suggestion: "承接上章伤势或受限姿态（交代包扎、咬牙强撑、苏醒挣脱），或加明确时间推移过渡",
    evidence: `prevState=${prevLabel} -> currAction=${conflictMatch[0]}`,
  })
}

function classifyWeaponFamily(item: string): string | null {
  if (item.includes("剑")) return "sword"
  if (item.includes("刀") || item.includes("匕首")) return "blade"
  if (item.includes("枪") || item.includes("戟")) return "polearm"
  if (item.includes("斧")) return "axe"
  if (item.includes("扇")) return "fan"
  if (item.includes("鞭")) return "whip"
  return null
}

function checkHeldItemSeam(
  prevTail: string,
  currHead: string,
  prevState: ZeroFrameMicroState,
  findings: ZeroFrameSeamFinding[],
): void {
  if (prevState.heldItems.length === 0) return
  const headSlice = currHead.slice(0, 320)
  if (ITEM_RELEASE_OR_SWAP_RE.test(headSlice)) return

  const prevPrimary = prevState.heldItems[prevState.heldItems.length - 1]!
  const emptyHit = headSlice.match(EMPTY_HANDS_RE)
  if (emptyHit) {
    findings.push({
      code: "held_item_discontinuity",
      severity: "p1",
      message: `跨章手持道具脱节：上章尾仍手持「${prevPrimary}」，本章首未交代收起/放下即写「${emptyHit[0]}」`,
      prevTailExcerpt: buildExcerpt(prevTail, true),
      currHeadExcerpt: buildExcerpt(currHead, false),
      suggestion: "交代道具入鞘/收起/递出动作，或保持与上章结尾一致的手持状态",
      evidence: `prevItem=${prevPrimary} -> curr=${emptyHit[0]}`,
    })
    return
  }

  const prevFamily = classifyWeaponFamily(prevPrimary)
  if (!prevFamily) return
  STATIC_HOLD_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = STATIC_HOLD_RE.exec(headSlice)) !== null) {
    const currItem = (match[1] ?? "").trim()
    const currFamily = classifyWeaponFamily(currItem)
    if (currFamily && currFamily !== prevFamily) {
      findings.push({
        code: "held_item_discontinuity",
        severity: "p1",
        message: `跨章手持兵器错位：上章尾手持「${prevPrimary}」，本章首未经换械直接手持「${currItem}」`,
        prevTailExcerpt: buildExcerpt(prevTail, true),
        currHeadExcerpt: buildExcerpt(currHead, false),
        suggestion: "统一两章切口处的兵器/道具，或补写收旧取新的切换动作",
        evidence: `prevItem=${prevPrimary}(${prevFamily}) -> currItem=${currItem}(${currFamily})`,
      })
      return
    }
  }
}

function hasLexicalContinuity(prevEnd: string, currOpen: string): boolean {
  const prevClean = normalizeSentenceForOverlap(prevEnd)
  const currClean = normalizeSentenceForOverlap(currOpen)
  if (prevClean.length < 4 || currClean.length < 4) return false
  const prevBigrams = new Set<string>()
  for (let i = 0; i <= prevClean.length - 2; i += 1) {
    prevBigrams.add(prevClean.slice(i, i + 2))
  }
  let hits = 0
  for (let i = 0; i <= currClean.length - 2; i += 1) {
    const bg = currClean.slice(i, i + 2)
    if (prevBigrams.has(bg)) {
      prevBigrams.delete(bg)
      hits += 1
      if (hits >= 3) return true
    }
  }
  return false
}

function checkCliffhangerAndParticipantSeam(
  prevTail: string,
  currHead: string,
  prevState: ZeroFrameMicroState,
  currState: ZeroFrameMicroState,
  findings: ZeroFrameSeamFinding[],
): void {
  const prevSet = new Set(prevState.participants)
  const sharedParticipants = currState.participants.filter((p) => prevSet.has(p))
  const currOpen = currHead.slice(0, 220)
  const tailEnd = prevTail.slice(-100).trim()
  const hasDialogueInCurr = /[“「"]/.test(currOpen)
  const hasReaction = REACTION_CONTINUE_RE.test(currOpen)
  const hasLexical = hasLexicalContinuity(tailEnd, currOpen)

  const imminentHit = tailEnd.match(IMMINENT_CLIFFHANGER_RE)
  if (imminentHit && sharedParticipants.length === 0 && !hasReaction && !hasLexical) {
    findings.push({
      code: "cliffhanger_drop",
      severity: "p0",
      message: `跨章悬念/紧迫动作硬切丢线：上章尾停在「${imminentHit[0]}」，本章首无切场提示却完全未承接该危机或动作`,
      prevTailExcerpt: buildExcerpt(prevTail, true),
      currHeadExcerpt: buildExcerpt(currHead, false),
      suggestion: "从危机/未完动作的下一瞬正面承接反应，或显式添加视角/时间切换过渡",
      evidence: `cliffhanger=${imminentHit[0]}`,
    })
  } else if (
    !imminentHit
    && URGENT_QUESTION_END_RE.test(tailEnd)
    && sharedParticipants.length === 0
    && !hasDialogueInCurr
    && !hasReaction
    && !hasLexical
  ) {
    findings.push({
      code: "cliffhanger_drop",
      severity: "p1",
      message: "跨章尾句追问/截断对话未获承接，章首直接转入无关叙述且无切场提示",
      prevTailExcerpt: buildExcerpt(prevTail, true),
      currHeadExcerpt: buildExcerpt(currHead, false),
      suggestion: "在章首承接上一章末尾的提问或未尽之语，或显式标明场景切换",
      evidence: `tailEnding=${tailEnd.slice(-16)}`,
    })
  }

  if (
    prevState.participants.length > 0
    && currState.participants.length > 0
    && sharedParticipants.length === 0
    && !OPENING_PRONOUN_RE.test(currHead)
  ) {
    findings.push({
      code: "participant_drop",
      severity: "p1",
      message: `跨章在场人物骤换：上章尾在场角色（${prevState.participants.slice(0, 3).join("、")}）在本章首全部缺席，直接切换为（${currState.participants.slice(0, 3).join("、")}）`,
      prevTailExcerpt: buildExcerpt(prevTail, true),
      currHeadExcerpt: buildExcerpt(currHead, false),
      suggestion: "保持在场人物连续承接，或在切入另一组角色前加入明确的切场/视角过渡",
      evidence: `prev=${prevState.participants.join(",")} -> curr=${currState.participants.join(",")}`,
    })
  }
}

function checkSeamSecrecyLocks(
  prevTail: string,
  currHead: string,
  prevState: ZeroFrameMicroState,
  activeSecrecyLocks: readonly SecrecyLockRule[],
  currentChapterNumber: number | undefined,
  findings: ZeroFrameSeamFinding[],
): void {
  if (activeSecrecyLocks.length === 0) return
  const dividerIdx = currHead.search(SCENE_DIVIDER_LINE_RE)
  const continuousHead = dividerIdx === -1 ? currHead : currHead.slice(0, dividerIdx)
  if (!continuousHead.trim()) return

  const departedSet = new Set(prevState.departedParticipants)
  for (const lock of activeSecrecyLocks) {
    if (currentChapterNumber !== undefined && !isLockActiveAtChapter(lock, currentChapterNumber)) {
      continue
    }
    if (lock.status !== "active") continue
    const witness = lock.forbiddenWitnesses.find(
      (w) => w.trim().length > 0 && prevTail.includes(w) && !departedSet.has(w),
    )
    if (!witness) continue
    const lexeme = lock.triggerLexemes.find((lex) => lex.trim().length > 0 && continuousHead.includes(lex))
    if (!lexeme) continue
    const lexIdx = continuousHead.indexOf(lexeme)
    const localCtx = continuousHead.slice(Math.max(0, lexIdx - 18), Math.min(continuousHead.length, lexIdx + lexeme.length + 12))
    if (INNER_MONOLOGUE_RE.test(localCtx) && !/[“「"]/.test(localCtx)) continue

    findings.push({
      code: "seam_secrecy_lock_leak",
      severity: "p0",
      message: `跨章切口触发保密锁 [${lock.secretId}]：上章尾禁知见证人「${witness}」仍在场，本章首连续场景出现秘密词「${lexeme}」`,
      prevTailExcerpt: buildExcerpt(prevTail, true),
      currHeadExcerpt: buildExcerpt(continuousHead, false),
      suggestion: "先让禁知见证人退场或插入明确切场，再提及该未解锁秘密（或改为纯内心独白）",
      evidence: `secretId=${lock.secretId}, witness=${witness}, lexeme=${lexeme}`,
    })
  }
}

function buildEmptyMicroState(): ZeroFrameMicroState {
  return {
    timePhase: null,
    timeEvidence: null,
    dayAnchor: null,
    weather: null,
    weatherEvidence: null,
    locations: [],
    participants: [],
    departedParticipants: [],
    injuries: [],
    postures: [],
    heldItems: [],
    activeSecrecyLockIds: [],
  }
}

function extractMicroState(
  text: string,
  isPrevTail: boolean,
  knownCharacters: readonly string[],
  knownLocations: readonly string[],
  activeSecrecyLockIds: readonly string[],
): ZeroFrameMicroState {
  const time = extractTimeAnchor(text, isPrevTail, true)
  const weather = extractWeatherAnchor(text, isPrevTail)
  const locations = extractLocations(text, knownLocations)
  const { participants, departedParticipants } = extractParticipants(text, knownCharacters)
  const injuries = collectRegexUnique(text, SEVERE_INJURY_RE)
  const postures = collectRegexUnique(text, INCAPACITATED_POSTURE_RE)
  const heldItems = extractHeldItems(text, isPrevTail)

  return {
    timePhase: time.phase,
    timeEvidence: time.evidence,
    dayAnchor: time.dayAnchor,
    weather: weather.weather,
    weatherEvidence: weather.evidence,
    locations,
    participants,
    departedParticipants,
    injuries,
    postures,
    heldItems,
    activeSecrecyLockIds: [...activeSecrecyLockIds],
  }
}

/**
 * 执行相邻两章「零帧衔接」物理连续性确定性核验（零 LLM、零磁盘写）。
 */
export function verifyZeroFrameSeam(input: VerifyZeroFrameSeamInput): ZeroFrameSeamReport {
  const windowChars =
    typeof input.windowChars === "number" && Number.isFinite(input.windowChars) && input.windowChars >= 100
      ? Math.floor(input.windowChars)
      : DEFAULT_SEAM_WINDOW_CHARS
  const prevBody = stripChapterFrontmatterAndTitle(input.previousChapterText)
  const currBody = stripChapterFrontmatterAndTitle(input.currentChapterText)
  const prevTail = prevBody.slice(-windowChars).trim()
  const currHead = currBody.slice(0, windowChars).trim()
  const prevChapterNumber = input.previousChapterNumber ?? null
  const currChapterNumber = input.currentChapterNumber ?? null

  if (!prevTail || !currHead) {
    return {
      passed: true,
      score: 100,
      previousChapterNumber: prevChapterNumber,
      currentChapterNumber: currChapterNumber,
      findings: [],
      prevMicroState: buildEmptyMicroState(),
      currMicroState: buildEmptyMicroState(),
      summary: {
        windowChars,
        prevTailChars: prevTail.length,
        currHeadChars: currHead.length,
        hasTransitionCue: false,
        transitionCueText: null,
        overlapRatio: 0,
        p0Count: 0,
        p1Count: 0,
        p2Count: 0,
        skippedReason: "empty_seam_window",
      },
    }
  }

  const knownCharacters = input.knownCharacters ?? []
  const knownLocations = input.knownLocations ?? []
  const activeLocks = (input.activeSecrecyLocks ?? []).filter(
    (lock) => lock.status === "active"
      && (input.currentChapterNumber === undefined || isLockActiveAtChapter(lock, input.currentChapterNumber)),
  )
  const activeLockIds = activeLocks.map((l) => l.secretId)

  const prevMicroState = extractMicroState(prevTail, true, knownCharacters, knownLocations, activeLockIds)
  const currMicroState = extractMicroState(currHead, false, knownCharacters, knownLocations, activeLockIds)
  const transition = detectTransitionCue(currHead)

  const findings: ZeroFrameSeamFinding[] = []
  const overlapRatio = checkMetaRecapAndEcho(prevTail, currHead, findings)

  if (!transition.hasCue) {
    checkTimeAndWeatherSeam(prevTail, currHead, prevMicroState, currMicroState, findings)
    checkLocationSeam(prevTail, currHead, prevMicroState, currMicroState, findings)
    checkInjuryAndPostureSeam(prevTail, currHead, prevMicroState, findings)
    checkHeldItemSeam(prevTail, currHead, prevMicroState, findings)
    checkCliffhangerAndParticipantSeam(prevTail, currHead, prevMicroState, currMicroState, findings)
  }
  const openingWindow = currHead.slice(0, 200)
  const hasMajorSceneJump = LEADING_SCENE_BREAK_RE.test(openingWindow) || MAJOR_SEAM_BREAK_RE.test(openingWindow)
  if (!hasMajorSceneJump) {
    checkSeamSecrecyLocks(prevTail, currHead, prevMicroState, activeLocks, input.currentChapterNumber, findings)
  }

  const p0Count = findings.filter((f) => f.severity === "p0").length
  const p1Count = findings.filter((f) => f.severity === "p1").length
  const p2Count = findings.filter((f) => f.severity === "p2").length
  const score = Math.max(0, 100 - p0Count * 35 - p1Count * 15 - p2Count * 5)

  return {
    passed: p0Count === 0,
    score,
    previousChapterNumber: prevChapterNumber,
    currentChapterNumber: currChapterNumber,
    findings,
    prevMicroState,
    currMicroState,
    summary: {
      windowChars,
      prevTailChars: prevTail.length,
      currHeadChars: currHead.length,
      hasTransitionCue: transition.hasCue,
      transitionCueText: transition.cueText,
      overlapRatio: Number(overlapRatio.toFixed(3)),
      p0Count,
      p1Count,
      p2Count,
      skippedReason: null,
    },
  }
}

/**
 * 将零帧衔接核验结果按门控优先级 `Consistency(P0) > Anti-AI(P1) > Quality(P2)` 映射为 `NovelReviewResult`。
 */
export function mapZeroFrameSeamToReviewResults(report: ZeroFrameSeamReport): {
  p0ReviewResults: NovelReviewResult[]
  p1ReviewResults: NovelReviewResult[]
} {
  const p0ReviewResults: NovelReviewResult[] = []
  const p1ReviewResults: NovelReviewResult[] = []

  for (const finding of report.findings) {
    const isRecapOrEcho = finding.code === "meta_recap_opening" || finding.code === "verbatim_tail_echo"
    const evidenceParts = [
      finding.evidence ? finding.evidence : null,
      `prevTail=${finding.prevTailExcerpt}`,
      `currHead=${finding.currHeadExcerpt}`,
    ].filter((part): part is string => Boolean(part))

    const mapped: NovelReviewResult = {
      severity: finding.severity === "p0" ? "error" : finding.severity === "p1" ? "warning" : "info",
      type: finding.severity === "p0" ? "consistency_mechanical" : isRecapOrEcho ? "anti_ai" : "consistency_mechanical",
      message: `[零帧衔接 ${finding.code}] ${finding.message}`,
      evidence: evidenceParts.join(" | "),
      relatedMemory: "",
      suggestion: finding.suggestion,
    }
    if (finding.severity === "p0") p0ReviewResults.push(mapped)
    else p1ReviewResults.push(mapped)
  }

  return { p0ReviewResults, p1ReviewResults }
}
