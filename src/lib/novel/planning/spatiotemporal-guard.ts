// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * spatiotemporal-guard.ts — 场景级时空、地理可达性与伤势恢复连续性校验器（Issue #116）。
 *
 * 100% 零 LLM 确定性检查，单章校验延迟 `< 80ms`：
 *   - 解析中文干支时辰（子/丑/寅/卯/辰/巳/午/未/申/酉/戌/亥 + 初/正/过半/末）、昼夜锚点、
 *     显式序数日（第N日）与相对跨度（次日/三日后/半月后/两个时辰后）；
 *   - 校验时钟倒流（`timeline_regression`，带回忆/闪回标记豁免）；
 *   - 结合 `.novel/world-topology.json` 最短通行耗时与活跃伤势 `movementMultiplier` 判定
 *     物理瞬移（`impossible_teleport`）；
 *   - 校验重伤恢复期内的未解释剧烈战斗/急行（`premature_injury_recovery`）。
 */

import { readFile } from "@/commands/fs"
import { logger, toErrorMessage } from "@/lib/utils"
import { readChapterDraftById, readDraftChapterNumber } from "../chapter/draft-manager"
import { loadCharacterStates } from "../character/character-state"
import { sliceCharacterStateStoreAsOf } from "../character/character-state-slice"
import { discoverProjectChapterFiles, type DiscoveredChapterFile } from "./chapter-dir-discovery"
import {
  loadWorldTopology,
  shortestTravelHours,
  type InjuryDebuffRecord,
  type WorldTopologyStore,
} from "./world-topology"

export type SpatiotemporalIssueCode =
  | "impossible_teleport"
  | "timeline_regression"
  | "premature_injury_recovery"
  | "unreachable_location"

export type SpatiotemporalSeverity = "p0" | "p1" | "p2"

export interface SpatiotemporalIssue {
  code: SpatiotemporalIssueCode
  severity: SpatiotemporalSeverity
  line?: number
  character?: string
  from?: string
  to?: string
  requiredHours?: number
  availableHours?: number
  message: string
}

export interface InferredTimelineAnchor {
  line: number
  rawText: string
  dayOffset: number
  hourOfDay: number
  absoluteHours: number
  isFlashback: boolean
}

export interface InferredTimelineSummary {
  startHours: number
  endHours: number
  elapsedHours: number
  anchors: InferredTimelineAnchor[]
  finalCharacterLocations: Record<string, string>
}

export interface EvaluateSpatiotemporalInput {
  chapterNumber: number
  content: string
  topology: WorldTopologyStore
  previousCharacterLocations?: Record<string, string>
  previousTimestampHours?: number
  explicitElapsedHours?: number
}

export interface SpatiotemporalContinuityReport {
  passed: boolean
  elapsedMs: number
  inferredTimeline: InferredTimelineSummary
  issues: SpatiotemporalIssue[]
}

const SHICHEN_BASE_HOURS: Readonly<Record<string, number>> = {
  子: 0,
  丑: 2,
  寅: 4,
  卯: 6,
  辰: 8,
  巳: 10,
  午: 12,
  未: 14,
  申: 16,
  酉: 18,
  戌: 20,
  亥: 22,
}

const DAY_NIGHT_MARKERS: ReadonlyArray<{ pattern: RegExp; hour: number; label: string; isMidnightAnchor?: boolean }> = [
  { pattern: /黎明|破晓|拂晓/g, hour: 5.0, label: "黎明" },
  { pattern: /清晨|晨曦|天刚亮|一大早/g, hour: 6.5, label: "清晨" },
  { pattern: /上午|午前/g, hour: 10.0, label: "上午" },
  { pattern: /正午|日中|晌午/g, hour: 13.0, label: "正午" },
  { pattern: /午后|下午/g, hour: 15.0, label: "午后" },
  { pattern: /黄昏|傍晚|日落|暮色/g, hour: 18.5, label: "黄昏" },
  { pattern: /入夜|夜幕|初夜/g, hour: 20.0, label: "入夜" },
  { pattern: /深夜|夜深/g, hour: 22.5, label: "深夜" },
  { pattern: /子夜|午夜|夜半|半夜/g, hour: 24.0, label: "子夜", isMidnightAnchor: true },
]

const SHICHEN_ORDER = ["子", "丑", "寅", "卯", "辰", "巳", "午", "未", "申", "酉", "戌", "亥"] as const
const SHICHEN_INDEX: Readonly<Record<string, number>> = Object.fromEntries(
  SHICHEN_ORDER.map((branch, idx) => [branch, idx]),
)
const SHICHEN_RE =
  /([子丑寅卯辰巳午未申酉戌亥])(?:([子丑寅卯辰巳午未申酉戌亥])(?:之交|交替|交接)|(初过半|初|正|中|过半|末|尾|时))/g
const CJK_CHAR_RE = /[\u4e00-\u9fff]/
const SHICHEN_ALLOWED_PREFIX_CHARS = new Set(
  Array.from("日天夜晚晨早更至到于在自从由过交值近临约莫摸概是乃为便即就刚已将快正恰逢趁待等了"),
)
const SHICHEN_DAY_SPECIFIER_BEFORE_RI_RE = /(?:第[一二三四五六七八九十百千万\d]+|[次翌今明昨隔当那此某])$/
const SHICHEN_ADVERB_PREFIX_FOR_WEI = new Set(Array.from("正刚已将便即就恰是为仍尚并却还也都又再竟果"))
const SHICHEN_ZHENG_NON_CLOCK_NEXT_CHARS = new Set(
  Array.from("在式常确好巧经眼视色衣冠面宗统义气直派规途当值要欲想忙坐站立走看望盯笑哭说问道"),
)
const SHICHEN_ZHONG_NON_CLOCK_NEXT_CHARS = new Set(
  Array.from("毒招箭计标要害央间心国华原途断止流年旬期秋元午的人物业事有无藏存留飘浮闪映显露传透满带含着了过起出来去入落隐现"),
)
const SHICHEN_ZHONG_ALLOWED_NEXT_RE = /^(?:$|[\s，。；：、！？「」『』“”（）《》—…-]|时分|前后|左右|刚过|已过|将近|三刻|二刻|一刻|整)/
const RETROSPECTIVE_TIME_PREFIX_RE =
  /(?:昨天|昨日|昨夜|昨晚|前天|前日|前夜|前晚|前一天|前一日|头一天|前几日|前几天|前些日子|前些天|[一二两三四五六七八九十百\d]+[日天]前|[数几][日天]前|那日|那天|那晚|那夜|当年|从前|昔日|往日|上次|上回|先前|之前|早先|此前|原本|记得|想起|回忆起)(?:的|那个?|那场|那次|一大早|一早|大早|早间|早起|凌晨|夜里|晚间|前后|左右|约莫|大约|就在|曾在|是在|在|[\s，、]){0,4}$/
const RETROSPECTIVE_PREFIX_WINDOW = 16
const ORDINAL_DAY_RE = /第([一二三四五六七八九十百千万\d]+)[日天]/g
const NEXT_DAY_RE = /次日|翌日|第二天|隔日|明日清晨|翌日清晨/
const RELATIVE_DAYS_RE = /(?:过了?)?([一二三四五六七八九十百\d]+)[日天](?:后|之后|过后)/
const HALF_MONTH_RE = /半个?月(?:后|之后)/
const MONTHS_RE = /(?:过了?)?([一二三四五六七八九十\d]+)个月(?:后|之后)/
const RELATIVE_SHICHEN_RE = /(?:过了?)?([一二三四五六七八九十\d]+)个?时辰(?:后|之后)/
const HALF_SHICHEN_RE = /半个时辰(?:后|之后)/
const RELATIVE_HOURS_RE = /(?:过了?)?([一二三四五六七八九十\d]+)(?:个)?小时(?:后|之后)/
const FLASHBACK_RE = /回忆|回想起|想起当年|往事|多年前|三年前|昔日|闪回|倒叙|梦中|梦境|脑海浮现|思绪拉回(?!现实)|曾几何时/
const FLASHBACK_EXIT_RE = /收回思绪|回过神|思绪回到|思绪拉回现实|回到当下|回到现实|拉回现实|睁开眼|猛然惊醒|从梦中惊醒|梦醒|如今|眼下|当下|现实中|定下神来/
const SCENE_DIVIDER_RE = /^(?:[*＊]{3,}|-{3,}|={3,}|—{2,}|~{3,}|[·•]{3,}|(?:[*＊]\s+){2,}[*＊]|#{1,6}\s+\S.*)$/
const REMOTE_LOCATION_REF_RE = /(?:听说|远在|据说|信中提及|来自|回忆起|望向|遥望|想起|打听|提及|谈起|传闻)$/
const INTENSE_EXERTION_RE = /激战|厮杀|全力出手|纵身跃起|疾驰|狂奔|连斩|血战|飞身|长途奔袭|强行运功|悍然出剑|力战|搏杀|日夜兼程|生龙活虎|挥剑连斩/
const INJURY_MITIGATION_RE = /强忍剧痛|带伤|勉强支撑|勉强|旧伤复发|吐血|力竭|趔趄|摇晃|踉跄|步履蹒跚|伤口崩裂/
const SEVERE_CONDITION_RE = /重伤|断骨|经脉尽断|濒死|致命|肺腑受创|断臂|折腿|垂危/

const CN_DIGITS: Readonly<Record<string, number>> = {
  零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
}

function parseChineseOrArabicNumber(raw: string): number | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (/^\d+$/.test(trimmed)) return Number(trimmed)
  let total = 0
  let current = 0
  for (const ch of trimmed) {
    if (ch in CN_DIGITS) {
      current = CN_DIGITS[ch]
      continue
    }
    if (ch === "十") {
      total += (current === 0 ? 1 : current) * 10
      current = 0
    } else if (ch === "百") {
      total += (current === 0 ? 1 : current) * 100
      current = 0
    } else if (ch === "千") {
      total += (current === 0 ? 1 : current) * 1000
      current = 0
    } else {
      return null
    }
  }
  total += current
  return total > 0 ? total : null
}

function stripFrontmatterWithLineOffset(raw: string): { lines: string[]; lineOffset: number } {
  const clean = raw.replace(/^\uFEFF/, "")
  const allLines = clean.split(/\r?\n/)
  if (allLines[0]?.trim() !== "---") {
    return { lines: allLines, lineOffset: 0 }
  }
  for (let i = 1; i < allLines.length; i += 1) {
    if (allLines[i].trim() === "---") {
      return { lines: allLines.slice(i + 1), lineOffset: i + 1 }
    }
  }
  return { lines: allLines, lineOffset: 0 }
}

function shichenSubOffset(modifier: string): number {
  if (modifier === "初") return 0.0
  if (modifier === "初过半") return 0.5
  if (modifier === "正" || modifier === "中" || modifier === "过半") return 1.0
  if (modifier === "末" || modifier === "尾") return 1.75
  return 0.5
}

interface ParsedClockHit {
  index: number
  rawText: string
  hourOfDay: number
  isMidnightWrapCandidate: boolean
  isMidnightAnchor?: boolean
}

const MAX_MULTILINE_QUOTE_LINES = 8

interface QuoteStripState {
  stack: string[]
  openLineCount: number
}

function createQuoteStripState(): QuoteStripState {
  return { stack: [], openLineCount: 0 }
}

function resetQuoteStripState(state: QuoteStripState): void {
  state.stack.length = 0
  state.openLineCount = 0
}

function getClosingQuoteChar(openChar: string): string | null {
  if (openChar === "“") return "”"
  if (openChar === "‘") return "’"
  if (openChar === "「") return "」"
  if (openChar === "『") return "』"
  if (openChar === '"') return '"'
  return null
}

/** 跨行有状态剥离直接引语（支持跨行引号、叙述后开引号与单引号 ‘’），防止对话中口述过往时间污染主轴。 */
function stripDirectQuotesForTimeline(line: string, state: QuoteStripState): string {
  if (state.stack.length > 0) {
    state.openLineCount += 1
    if (state.openLineCount > MAX_MULTILINE_QUOTE_LINES) {
      resetQuoteStripState(state)
    }
  }
  const out: string[] = []
  let sawNonSpaceOnLine = false
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i] ?? ""
    const topCloser = state.stack.length > 0 ? state.stack[state.stack.length - 1] : null
    if (topCloser !== null) {
      if (ch === topCloser) {
        state.stack.pop()
        if (state.stack.length === 0) {
          state.openLineCount = 0
          out.push(" ")
        }
        sawNonSpaceOnLine = true
        continue
      }
      const nestedCloser = getClosingQuoteChar(ch)
      // 中文多段续段引语常在行首重复同一开引号而不重压栈；其余嵌套不同引号正常入栈
      if (nestedCloser !== null && nestedCloser !== '"' && (nestedCloser !== topCloser || sawNonSpaceOnLine)) {
        state.stack.push(nestedCloser)
      }
      if (ch.trim().length > 0) sawNonSpaceOnLine = true
      continue
    }
    const closer = getClosingQuoteChar(ch)
    if (closer !== null) {
      state.stack.push(closer)
      state.openLineCount = 0
      out.push(" ")
      sawNonSpaceOnLine = true
      continue
    }
    out.push(ch)
    if (ch.trim().length > 0) sawNonSpaceOnLine = true
  }
  return out.join("")
}

function isRetrospectiveTimeMention(line: string, matchIndex: number): boolean {
  const prefix = line.slice(Math.max(0, matchIndex - RETROSPECTIVE_PREFIX_WINDOW), matchIndex)
  return RETROSPECTIVE_TIME_PREFIX_RE.test(prefix)
}

const SHICHEN_WU_NON_CLOCK_PREV_CHARS = new Set(["正", "上", "下", "中", "端"])

function hasValidShichenPrefix(
  line: string,
  matchIndex: number,
  branch: string,
  prevChar: string,
): boolean {
  if (!prevChar || !CJK_CHAR_RE.test(prevChar)) return true
  if (!SHICHEN_ALLOWED_PREFIX_CHARS.has(prevChar)) return false
  // 排除「过日子时 / 好日子中 / 日子正」等日常「日子」词组，仅放行明确日期词（如「次日子时 / 第八日子正」）
  if (prevChar === "日" && branch === "子" && !SHICHEN_DAY_SPECIFIER_BEFORE_RI_RE.test(line.slice(0, matchIndex))) {
    return false
  }
  // 排除「已未中 / 刚未中 / 尚未正」等副词 + 「未」组合
  if (branch === "未" && SHICHEN_ADVERB_PREFIX_FOR_WEI.has(prevChar)) return false
  // 排除「正午 / 上午 / 下午 / 中午 / 端午」后误将「午正/午时」拆出
  if (branch === "午" && SHICHEN_WU_NON_CLOCK_PREV_CHARS.has(prevChar)) return false
  return true
}

function hasValidShichenSuffix(mod: string, nextSlice: string, nextChar: string): boolean {
  if (mod === "正" && nextChar && SHICHEN_ZHENG_NON_CLOCK_NEXT_CHARS.has(nextChar)) {
    return false
  }
  if (mod !== "中") return true
  if (nextChar && SHICHEN_ZHONG_NON_CLOCK_NEXT_CHARS.has(nextChar)) {
    return false
  }
  return SHICHEN_ZHONG_ALLOWED_NEXT_RE.test(nextSlice)
}

function isValidShichenBoundary(
  line: string,
  matchIndex: number,
  matchLength: number,
  branch: string,
  mod: string,
): boolean {
  const prevChar = matchIndex > 0 ? (line[matchIndex - 1] ?? "") : ""
  const nextSlice = line.slice(matchIndex + matchLength)
  const nextChar = nextSlice[0] ?? ""
  return (
    hasValidShichenPrefix(line, matchIndex, branch, prevChar)
    && hasValidShichenSuffix(mod, nextSlice, nextChar)
  )
}

function isAdjacentShichenPair(firstBranch: string, secondBranch: string): boolean {
  const firstIdx = SHICHEN_INDEX[firstBranch]
  const secondIdx = SHICHEN_INDEX[secondBranch]
  if (firstIdx === undefined || secondIdx === undefined) return false
  return (secondIdx - firstIdx + SHICHEN_ORDER.length) % SHICHEN_ORDER.length === 1
}

function extractClockHitsFromLine(line: string): ParsedClockHit[] {
  const hits: ParsedClockHit[] = []
  SHICHEN_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = SHICHEN_RE.exec(line)) !== null) {
    const branch = match[1]
    const compoundSecond = match[2]
    const mod = match[3]
    if (compoundSecond) {
      if (!isAdjacentShichenPair(branch, compoundSecond)) continue
      if (isRetrospectiveTimeMention(line, match.index)) continue
      const secondBase = SHICHEN_BASE_HOURS[compoundSecond]
      if (secondBase === undefined) continue
      const isMidnightWrap = compoundSecond === "子"
      hits.push({
        index: match.index,
        rawText: match[0],
        hourOfDay: isMidnightWrap ? 24.0 : secondBase,
        isMidnightWrapCandidate: isMidnightWrap,
      })
      continue
    }
    if (!mod) continue
    const base = SHICHEN_BASE_HOURS[branch]
    if (base === undefined) continue
    if (!isValidShichenBoundary(line, match.index, match[0].length, branch, mod)) continue
    if (isRetrospectiveTimeMention(line, match.index)) continue
    hits.push({
      index: match.index,
      rawText: match[0],
      hourOfDay: base + shichenSubOffset(mod),
      isMidnightWrapCandidate: branch === "子",
    })
  }
  for (const marker of DAY_NIGHT_MARKERS) {
    marker.pattern.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = marker.pattern.exec(line)) !== null) {
      if (isRetrospectiveTimeMention(line, m.index)) continue
      const overlapped = hits.some((h) => Math.abs(h.index - m!.index) <= 2)
      if (overlapped) continue
      hits.push({
        index: m.index,
        rawText: m[0],
        hourOfDay: marker.hour,
        isMidnightWrapCandidate: marker.hour >= 24.0,
        isMidnightAnchor: marker.isMidnightAnchor,
      })
    }
  }
  return hits.sort((a, b) => a.index - b.index)
}

interface RelativeJumpResult {
  daysDelta: number
  hoursDelta: number
  explicitDay: number | null
  matchedText: string | null
}

function extractRelativeJumpFromLine(line: string): RelativeJumpResult {
  ORDINAL_DAY_RE.lastIndex = 0
  const ordMatch = ORDINAL_DAY_RE.exec(line)
  if (ordMatch) {
    const dayNum = parseChineseOrArabicNumber(ordMatch[1])
    if (dayNum !== null && dayNum >= 1) {
      return { daysDelta: 0, hoursDelta: 0, explicitDay: dayNum - 1, matchedText: ordMatch[0] }
    }
  }
  if (HALF_MONTH_RE.test(line)) {
    return { daysDelta: 15, hoursDelta: 0, explicitDay: null, matchedText: "半月后" }
  }
  const monthMatch = MONTHS_RE.exec(line)
  if (monthMatch) {
    const n = parseChineseOrArabicNumber(monthMatch[1])
    if (n !== null) {
      return { daysDelta: n * 30, hoursDelta: 0, explicitDay: null, matchedText: monthMatch[0] }
    }
  }
  const relDays = RELATIVE_DAYS_RE.exec(line)
  if (relDays) {
    const n = parseChineseOrArabicNumber(relDays[1])
    if (n !== null) {
      return { daysDelta: n, hoursDelta: 0, explicitDay: null, matchedText: relDays[0] }
    }
  }
  if (NEXT_DAY_RE.test(line)) {
    return { daysDelta: 1, hoursDelta: 0, explicitDay: null, matchedText: "次日" }
  }
  const relShichen = RELATIVE_SHICHEN_RE.exec(line)
  if (relShichen) {
    const n = parseChineseOrArabicNumber(relShichen[1])
    if (n !== null) {
      return { daysDelta: 0, hoursDelta: n * 2, explicitDay: null, matchedText: relShichen[0] }
    }
  }
  if (HALF_SHICHEN_RE.test(line)) {
    return { daysDelta: 0, hoursDelta: 1, explicitDay: null, matchedText: "半个时辰后" }
  }
  const relHours = RELATIVE_HOURS_RE.exec(line)
  if (relHours) {
    const n = parseChineseOrArabicNumber(relHours[1])
    if (n !== null) {
      return { daysDelta: 0, hoursDelta: n, explicitDay: null, matchedText: relHours[0] }
    }
  }
  return { daysDelta: 0, hoursDelta: 0, explicitDay: null, matchedText: null }
}

interface LocationMentionMatcher {
  locationId: string
  canonicalName: string
  term: string
}

function buildLocationMatchers(topology: WorldTopologyStore): LocationMentionMatcher[] {
  const matchers: LocationMentionMatcher[] = []
  for (const loc of topology.locations) {
    const terms = [loc.name, ...(loc.aliases ?? [])]
    for (const rawTerm of terms) {
      const term = rawTerm.trim()
      if (term.length < 2) continue
      matchers.push({ locationId: loc.id, canonicalName: loc.name, term })
    }
  }
  return matchers.sort((a, b) => b.term.length - a.term.length)
}

function detectPhysicalLocationsInLine(
  line: string,
  matchers: readonly LocationMentionMatcher[],
): LocationMentionMatcher[] {
  const found: LocationMentionMatcher[] = []
  const seenIds = new Set<string>()
  for (const matcher of matchers) {
    if (seenIds.has(matcher.locationId)) continue
    const idx = line.indexOf(matcher.term)
    if (idx < 0) continue
    const prefix = line.slice(Math.max(0, idx - 6), idx)
    if (REMOTE_LOCATION_REF_RE.test(prefix)) continue
    seenIds.add(matcher.locationId)
    found.push(matcher)
  }
  return found
}

function getActiveInjuryDebuffs(
  topology: WorldTopologyStore,
  character: string,
  chapterNumber: number,
  chapterElapsedHours: number,
): InjuryDebuffRecord[] {
  const target = character.trim().toLowerCase()
  return topology.injuryDebuffs.filter((debuff) => {
    if (debuff.character.trim().toLowerCase() !== target) return false
    if (chapterNumber < debuff.startChapter) return false
    if (debuff.resolvedChapter !== undefined && chapterNumber >= debuff.resolvedChapter) {
      return false
    }
    const chaptersElapsed = chapterNumber - debuff.startChapter
    if (debuff.minRecoveryChapters !== undefined) {
      return chaptersElapsed < debuff.minRecoveryChapters
    }
    if (chapterElapsedHours >= debuff.minRecoveryHours) {
      return false
    }
    const approxMaxChapters = Math.max(1, Math.ceil(debuff.minRecoveryHours / 24))
    return chaptersElapsed < approxMaxChapters
  })
}

function effectiveMovementMultiplier(debuffs: readonly InjuryDebuffRecord[]): number {
  let mult = 1
  for (const d of debuffs) {
    if (typeof d.movementMultiplier === "number" && d.movementMultiplier > mult) {
      mult = d.movementMultiplier
    }
  }
  return mult
}

interface TimelineState {
  currentDay: number
  currentHours: number
  startHours: number
  hasAnchor: boolean
  anchors: InferredTimelineAnchor[]
}

function applyRelativeJumpToTimeline(
  state: TimelineState,
  jump: RelativeJumpResult,
  hits: readonly ParsedClockHit[],
  lineNum: number,
): void {
  if (jump.explicitDay !== null) {
    state.currentDay = jump.explicitDay
    return
  }
  if (jump.daysDelta > 0) {
    state.currentDay += jump.daysDelta
    if (hits.length > 0) {
      state.currentHours = state.currentDay * 24 + hits[0].hourOfDay
      state.hasAnchor = true
      return
    }
    state.currentHours = state.currentDay * 24 + 6.5
    state.anchors.push({
      line: lineNum,
      rawText: jump.matchedText ?? `+${jump.daysDelta}d`,
      dayOffset: state.currentDay,
      hourOfDay: 6.5,
      absoluteHours: state.currentHours,
      isFlashback: false,
    })
    state.hasAnchor = true
    return
  }
  if (jump.hoursDelta > 0) {
    state.currentHours += jump.hoursDelta
    state.currentDay = Math.floor(state.currentHours / 24)
    state.anchors.push({
      line: lineNum,
      rawText: jump.matchedText ?? `+${jump.hoursDelta}h`,
      dayOffset: state.currentDay,
      hourOfDay: state.currentHours % 24,
      absoluteHours: state.currentHours,
      isFlashback: false,
    })
    state.hasAnchor = true
  }
}

function shouldRollOverNextDay(
  state: TimelineState,
  hit: ParsedClockHit,
  allowRollover: boolean,
): boolean {
  if (!allowRollover || !state.hasAnchor) return false
  const currentHourOfDay = ((state.currentHours % 24) + 24) % 24
  if (hit.isMidnightWrapCandidate && currentHourOfDay >= 19.5) return true
  return currentHourOfDay >= 18.0 && hit.hourOfDay <= 11.5
}

function isImplicitEveningToNextAfternoonRollover(
  state: TimelineState,
  hit: ParsedClockHit,
  allowRollover: boolean,
): boolean {
  if (!allowRollover || !state.hasAnchor) return false
  const currentHourOfDay = ((state.currentHours % 24) + 24) % 24
  return currentHourOfDay >= 18.0 && hit.hourOfDay > 11.5 && hit.hourOfDay < currentHourOfDay
}

function resolveHitAdjustedHours(
  state: TimelineState,
  hit: ParsedClockHit,
  allowRollover: boolean,
): number {
  if (hit.isMidnightAnchor) {
    if (!state.hasAnchor) {
      // 章节首锚点为「半夜/子夜」时落在当日 0:00，不强制错误翻日
      return state.currentDay * 24
    }
    const currentHourOfDay = ((state.currentHours % 24) + 24) % 24
    if (currentHourOfDay <= 2.0) {
      // 已处于午夜/凌晨窗口时，再次提及「半夜」不强制翻至次日
      return state.currentHours
    }
    return (state.currentDay + 1) * 24
  }

  const day = shouldRollOverNextDay(state, hit, allowRollover)
    ? state.currentDay + 1
    : state.currentDay
  return day * 24 + (hit.hourOfDay >= 24 ? 0 : hit.hourOfDay)
}

function applyClockHitsToTimeline(
  state: TimelineState,
  hits: readonly ParsedClockHit[],
  hasExplicitDay: boolean,
  lineNum: number,
  isFlashback: boolean,
  issues: SpatiotemporalIssue[],
): void {
  for (let idx = 0; idx < hits.length; idx += 1) {
    const hit = hits[idx]
    const allowRollover = !isFlashback && (!hasExplicitDay || idx > 0)
    let adjustedHours = resolveHitAdjustedHours(state, hit, allowRollover)

    if (!isFlashback && state.hasAnchor && adjustedHours + 0.01 < state.currentHours) {
      if (isImplicitEveningToNextAfternoonRollover(state, hit, allowRollover)) {
        const nextDayHours = (state.currentDay + 1) * 24 + hit.hourOfDay
        issues.push({
          code: "timeline_regression",
          severity: "p1",
          line: lineNum,
          requiredHours: state.currentHours,
          availableHours: adjustedHours,
          message: `第 ${lineNum} 行疑似隐式跨日：前文为傍晚/入夜 (${state.currentHours.toFixed(2)}h)，此处出现「${hit.rawText}」，已按次日 ${nextDayHours.toFixed(2)}h 顺延，建议补充「次日」等过渡词`,
        })
        adjustedHours = nextDayHours
        state.currentDay = Math.floor(adjustedHours / 24)
        state.currentHours = adjustedHours
      } else {
        issues.push({
          code: "timeline_regression",
          severity: "p0",
          line: lineNum,
          requiredHours: state.currentHours,
          availableHours: adjustedHours,
          message: `第 ${lineNum} 行出现时辰/时间倒流：当前锚点「${hit.rawText}」(${adjustedHours.toFixed(2)}h) 早于先前时间 ${state.currentHours.toFixed(2)}h`,
        })
      }
    } else if (!isFlashback) {
      if (!state.hasAnchor) {
        state.startHours = adjustedHours
      }
      state.currentDay = Math.floor(adjustedHours / 24)
      state.currentHours = adjustedHours
      state.hasAnchor = true
    }
    state.anchors.push({
      line: lineNum,
      rawText: hit.rawText,
      dayOffset: Math.floor(adjustedHours / 24),
      hourOfDay: adjustedHours % 24,
      absoluteHours: adjustedHours,
      isFlashback,
    })
  }
}

function advanceTimelineForLine(
  state: TimelineState,
  line: string,
  lineNum: number,
  isFlashback: boolean,
  quoteState: QuoteStripState,
  issues: SpatiotemporalIssue[],
): void {
  const narrationOnly = stripDirectQuotesForTimeline(line, quoteState)
  if (!narrationOnly.trim()) return
  const jump = extractRelativeJumpFromLine(narrationOnly)
  const hits = extractClockHitsFromLine(narrationOnly)
  if (!isFlashback) {
    applyRelativeJumpToTimeline(state, jump, hits, lineNum)
  }
  applyClockHitsToTimeline(state, hits, jump.explicitDay !== null, lineNum, isFlashback, issues)
}

interface CharacterTrackState {
  location: string
  lastTimestampHours: number
}

function evaluateCharacterLocationMove(
  character: string,
  targetLoc: LocationMentionMatcher,
  prev: CharacterTrackState | undefined,
  lineNum: number,
  currentHours: number,
  mult: number,
  topology: WorldTopologyStore,
  issues: SpatiotemporalIssue[],
): void {
  if (!prev || prev.location === targetLoc.canonicalName || prev.location === targetLoc.locationId) {
    return
  }
  const required = shortestTravelHours(topology, prev.location, targetLoc.locationId, {
    movementMultiplier: mult,
  })
  const available = Math.max(0, Math.round((currentHours - prev.lastTimestampHours) * 1000) / 1000)
  if (required === null && topology.routes.length > 0) {
    issues.push({
      code: "unreachable_location",
      severity: "p1",
      line: lineNum,
      character,
      from: prev.location,
      to: targetLoc.canonicalName,
      availableHours: available,
      message: `第 ${lineNum} 行：角色「${character}」从「${prev.location}」移动至「${targetLoc.canonicalName}」，但世界拓扑中不存在可达路径`,
    })
    return
  }
  if (required !== null && required > available + 0.25) {
    const shortfall = required - available
    issues.push({
      code: "impossible_teleport",
      severity: shortfall >= 2 || available === 0 ? "p0" : "p1",
      line: lineNum,
      character,
      from: prev.location,
      to: targetLoc.canonicalName,
      requiredHours: required,
      availableHours: available,
      message: `第 ${lineNum} 行：角色「${character}」疑似物理瞬移，「${prev.location}」→「${targetLoc.canonicalName}」需 ${required}h（伤势倍率 ${mult}x），但可用时间仅 ${available}h`,
    })
  }
}

function evaluateCharacterInjuryExertion(
  character: string,
  line: string,
  lineNum: number,
  chapterElapsedHours: number,
  activeDebuffs: readonly InjuryDebuffRecord[],
  issues: SpatiotemporalIssue[],
  reportedInjuryKeys: Set<string>,
): void {
  if (activeDebuffs.length === 0 || !INTENSE_EXERTION_RE.test(line) || INJURY_MITIGATION_RE.test(line)) {
    return
  }
  for (const debuff of activeDebuffs) {
    const dedupKey = `${character}:${debuff.id}`
    if (reportedInjuryKeys.has(dedupKey)) continue
    reportedInjuryKeys.add(dedupKey)
    const isSevere =
      (debuff.combatPenalty !== undefined && debuff.combatPenalty >= 0.5) ||
      SEVERE_CONDITION_RE.test(debuff.condition)
    issues.push({
      code: "premature_injury_recovery",
      severity: isSevere ? "p0" : "p1",
      line: lineNum,
      character,
      requiredHours: debuff.minRecoveryHours,
      availableHours: chapterElapsedHours,
      message: `第 ${lineNum} 行：角色「${character}」仍处「${debuff.condition}」恢复期（需 ${debuff.minRecoveryHours}h），却未经代价交代直接进行高强度战斗/急行`,
    })
  }
}

function checkCharacterTransitionsAndInjuries(
  line: string,
  lineNum: number,
  chapterNumber: number,
  currentHours: number,
  chapterElapsedHours: number,
  isFlashback: boolean,
  topology: WorldTopologyStore,
  trackedCharacters: ReadonlySet<string>,
  charStates: Map<string, CharacterTrackState>,
  lineLocations: readonly LocationMentionMatcher[],
  issues: SpatiotemporalIssue[],
  reportedInjuryKeys: Set<string>,
): void {
  if (isFlashback) return
  for (const character of trackedCharacters) {
    if (!line.includes(character)) continue
    const activeDebuffs = getActiveInjuryDebuffs(
      topology,
      character,
      chapterNumber,
      chapterElapsedHours,
    )
    if (lineLocations.length > 0) {
      const targetLoc = lineLocations[0]
      evaluateCharacterLocationMove(
        character,
        targetLoc,
        charStates.get(character),
        lineNum,
        currentHours,
        effectiveMovementMultiplier(activeDebuffs),
        topology,
        issues,
      )
      charStates.set(character, { location: targetLoc.canonicalName, lastTimestampHours: currentHours })
    }
    evaluateCharacterInjuryExertion(
      character,
      line,
      lineNum,
      chapterElapsedHours,
      activeDebuffs,
      issues,
      reportedInjuryKeys,
    )
  }
}

function initCharacterTracking(
  previousCharacterLocations: Readonly<Record<string, string>> | undefined,
  injuryDebuffs: WorldTopologyStore["injuryDebuffs"],
  initialHours: number,
): { trackedCharacters: Set<string>; charStates: Map<string, CharacterTrackState> } {
  const trackedCharacters = new Set<string>()
  const charStates = new Map<string, CharacterTrackState>()
  for (const [charName, locName] of Object.entries(previousCharacterLocations ?? {})) {
    const trimmedChar = charName.trim()
    const trimmedLoc = locName.trim()
    if (!trimmedChar || !trimmedLoc) continue
    trackedCharacters.add(trimmedChar)
    charStates.set(trimmedChar, { location: trimmedLoc, lastTimestampHours: initialHours })
  }
  for (const debuff of injuryDebuffs) {
    if (debuff.character.trim()) trackedCharacters.add(debuff.character.trim())
  }
  return { trackedCharacters, charStates }
}

function resolveNextFlashbackState(trimmed: string, inFlashback: boolean): boolean {
  const hasFlashbackStart = FLASHBACK_RE.test(trimmed)
  const hasFlashbackExit = FLASHBACK_EXIT_RE.test(trimmed)
  if (hasFlashbackExit && !hasFlashbackStart) return false
  if (hasFlashbackStart) return true
  return inFlashback
}

function resolveEffectiveElapsedHours(
  state: TimelineState,
  explicitElapsedHours: number | undefined,
): number {
  const rawElapsed = Math.max(0, state.currentHours - state.startHours)
  return typeof explicitElapsedHours === "number" && Number.isFinite(explicitElapsedHours)
    ? Math.max(rawElapsed, explicitElapsedHours)
    : rawElapsed
}

/**
 * 确定性零 LLM 场景级时空、地理可达性与伤势恢复校验器。
 */
export function evaluateSpatiotemporalContinuity(
  input: EvaluateSpatiotemporalInput,
): SpatiotemporalContinuityReport {
  const startedAt = Date.now()
  const { lines, lineOffset } = stripFrontmatterWithLineOffset(input.content)
  const initialHours =
    typeof input.previousTimestampHours === "number" && Number.isFinite(input.previousTimestampHours)
      ? input.previousTimestampHours
      : 0

  const state: TimelineState = {
    currentDay: Math.floor(initialHours / 24),
    currentHours: initialHours,
    startHours: initialHours,
    hasAnchor: input.previousTimestampHours !== undefined,
    anchors: [],
  }

  const issues: SpatiotemporalIssue[] = []
  const matchers = buildLocationMatchers(input.topology)
  const { trackedCharacters, charStates } = initCharacterTracking(
    input.previousCharacterLocations,
    input.topology.injuryDebuffs,
    initialHours,
  )

  const reportedInjuryKeys = new Set<string>()
  const quoteState = createQuoteStripState()
  let inFlashback = false
  let consecutiveBlanks = 0

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    const trimmed = line.trim()
    if (!trimmed) {
      consecutiveBlanks += 1
      if (consecutiveBlanks >= 2) {
        inFlashback = false
        resetQuoteStripState(quoteState)
      }
      continue
    }
    consecutiveBlanks = 0

    if (SCENE_DIVIDER_RE.test(trimmed)) {
      inFlashback = false
      resetQuoteStripState(quoteState)
      continue
    }

    const lineNum = lineOffset + i + 1
    inFlashback = resolveNextFlashbackState(trimmed, inFlashback)
    advanceTimelineForLine(state, trimmed, lineNum, inFlashback, quoteState, issues)

    const elapsedSoFar = resolveEffectiveElapsedHours(state, input.explicitElapsedHours)
    const lineLocations = detectPhysicalLocationsInLine(trimmed, matchers)
    checkCharacterTransitionsAndInjuries(
      trimmed,
      lineNum,
      input.chapterNumber,
      state.currentHours,
      elapsedSoFar,
      inFlashback,
      input.topology,
      trackedCharacters,
      charStates,
      lineLocations,
      issues,
      reportedInjuryKeys,
    )
  }

  const finalElapsed = resolveEffectiveElapsedHours(state, input.explicitElapsedHours)
  const finalCharacterLocations: Record<string, string> = {}
  for (const [charName, track] of charStates.entries()) {
    finalCharacterLocations[charName] = track.location
  }

  const hasBlocking = issues.some((item) => item.severity === "p0")
  return {
    passed: !hasBlocking,
    elapsedMs: Date.now() - startedAt,
    inferredTimeline: {
      startHours: state.startHours,
      endHours: state.currentHours,
      elapsedHours: Math.round(finalElapsed * 1000) / 1000,
      anchors: state.anchors,
      finalCharacterLocations,
    },
    issues,
  }
}

export interface CheckProjectSpatiotemporalOptions {
  chapterNumber?: number
  draftId?: string
  content?: string
  topology?: WorldTopologyStore
  previousCharacterLocations?: Record<string, string>
  previousTimestampHours?: number
  explicitElapsedHours?: number
}

function extractLocationsFromCharacterStore(
  store: Awaited<ReturnType<typeof loadCharacterStates>>,
  asOfChapter: number,
): Record<string, string> {
  const sliced = sliceCharacterStateStoreAsOf(store, asOfChapter).store
  const out: Record<string, string> = {}
  for (const ch of sliced.characters) {
    const name = ch.characterName.trim()
    const loc = ch.currentLocation.trim()
    if (name && loc) out[name] = loc
  }
  return out
}

async function resolvePriorSpatiotemporalContext(
  projectPath: string,
  chapterNumber: number,
  topology: WorldTopologyStore,
  discoveredFiles: readonly DiscoveredChapterFile[] | null,
  explicitLocations?: Record<string, string>,
  explicitTimestampHours?: number,
): Promise<{ previousCharacterLocations?: Record<string, string>; previousTimestampHours?: number }> {
  if (chapterNumber <= 1 || (explicitLocations !== undefined && explicitTimestampHours !== undefined)) {
    return {
      previousCharacterLocations: explicitLocations,
      previousTimestampHours: explicitTimestampHours,
    }
  }

  const prevChapter = chapterNumber - 1
  const mergedLocations: Record<string, string> = {}
  try {
    const charStore = await loadCharacterStates(projectPath)
    Object.assign(mergedLocations, extractLocationsFromCharacterStore(charStore, prevChapter))
  } catch (err) {
    logger.warn("spatiotemporal-guard", "Failed to load character-states.json for prior chapter baseline", {
      error: toErrorMessage(err),
    })
  }

  let derivedTimestampHours: number | undefined
  try {
    const files = discoveredFiles ?? (await discoverProjectChapterFiles(projectPath, "spatiotemporal-guard"))
    const prevFile = files.find((f) => f.byName === prevChapter)
    if (prevFile) {
      const prevContent = await readFile(prevFile.path)
      const prevReport = evaluateSpatiotemporalContinuity({
        chapterNumber: prevChapter,
        content: prevContent,
        topology,
        ...(Object.keys(mergedLocations).length > 0 ? { previousCharacterLocations: mergedLocations } : {}),
      })
      Object.assign(mergedLocations, prevReport.inferredTimeline.finalCharacterLocations)
      if (prevReport.inferredTimeline.anchors.length > 0) {
        derivedTimestampHours = prevReport.inferredTimeline.endHours
      }
    }
  } catch (err) {
    logger.warn("spatiotemporal-guard", "Failed to load prior chapter text for spatiotemporal baseline", {
      error: toErrorMessage(err),
    })
  }

  const finalLocations = explicitLocations ? { ...mergedLocations, ...explicitLocations } : mergedLocations
  return {
    previousCharacterLocations: Object.keys(finalLocations).length > 0 ? finalLocations : undefined,
    previousTimestampHours: explicitTimestampHours ?? derivedTimestampHours,
  }
}

async function resolveSpatiotemporalInputContent(
  projectPath: string,
  options: CheckProjectSpatiotemporalOptions,
): Promise<{
  content: string
  chapterNumber: number | undefined
  draftId: string | undefined
  discoveredFiles: DiscoveredChapterFile[] | null
}> {
  let content = typeof options.content === "string" ? options.content : ""
  let chapterNumber = options.chapterNumber
  const draftId = typeof options.draftId === "string" && options.draftId.trim() ? options.draftId.trim() : undefined
  let discoveredFiles: DiscoveredChapterFile[] | null = null

  if (draftId && (!content.trim() || chapterNumber === undefined)) {
    const draft = await readChapterDraftById(projectPath, draftId)
    if (!draft) {
      if (!content.trim()) {
        throw new Error(`spatiotemporal-guard: 找不到草稿 ${draftId}`)
      }
      logger.warn("spatiotemporal-guard", "Draft metadata not found while inferring chapterNumber for inline content", {
        draftId,
      })
    } else {
      if (!content.trim()) {
        content = draft.content
      }
      chapterNumber = chapterNumber ?? readDraftChapterNumber(draft.chapterName)
    }
  } else if (!content.trim()) {
    discoveredFiles = await discoverProjectChapterFiles(projectPath, "spatiotemporal-guard")
    const numbered = discoveredFiles
      .filter((f): f is DiscoveredChapterFile & { byName: number } => typeof f.byName === "number")
      .sort((a, b) => a.byName - b.byName)
    const target =
      chapterNumber !== undefined
        ? numbered.find((f) => f.byName === chapterNumber)
        : numbered[numbered.length - 1]
    if (!target) {
      throw new Error(
        chapterNumber !== undefined
          ? `spatiotemporal-guard: 找不到第 ${chapterNumber} 章正式正文文件`
          : "spatiotemporal-guard: 未提供正文 content 且项目下无可用正式章节",
      )
    }
    chapterNumber = target.byName
    content = await readFile(target.path)
  }

  return { content, chapterNumber, draftId, discoveredFiles }
}

/**
 * 项目级时空连续性校验入口：自动加载 `.novel/world-topology.json`（除非传入内联覆盖），
 * 支持 `draftId`（Draft-first）与正式章读取；缺省 `chapterNumber` 时安全跳过而非硬填第 1 章。
 */
export async function checkProjectSpatiotemporalContinuity(
  projectPath: string,
  options: CheckProjectSpatiotemporalOptions = {},
): Promise<SpatiotemporalContinuityReport & { chapterNumber: number | null; draftId?: string; skipped?: boolean }> {
  const topology = options.topology ?? (await loadWorldTopology(projectPath))
  const { content, chapterNumber, draftId, discoveredFiles } = await resolveSpatiotemporalInputContent(
    projectPath,
    options,
  )

  if (chapterNumber === undefined) {
    return {
      chapterNumber: null,
      ...(draftId ? { draftId } : {}),
      skipped: true,
      passed: true,
      elapsedMs: 0,
      inferredTimeline: {
        startHours: 0,
        endHours: 0,
        elapsedHours: 0,
        anchors: [],
        finalCharacterLocations: {},
      },
      issues: [],
    }
  }

  const priorCtx = await resolvePriorSpatiotemporalContext(
    projectPath,
    chapterNumber,
    topology,
    discoveredFiles,
    options.previousCharacterLocations,
    options.previousTimestampHours,
  )

  const report = evaluateSpatiotemporalContinuity({
    chapterNumber,
    content,
    topology,
    previousCharacterLocations: priorCtx.previousCharacterLocations,
    previousTimestampHours: priorCtx.previousTimestampHours,
    explicitElapsedHours: options.explicitElapsedHours,
  })
  return {
    chapterNumber,
    ...(draftId ? { draftId } : {}),
    ...report,
  }
}
