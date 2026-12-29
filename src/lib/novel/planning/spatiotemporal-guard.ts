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

const DAY_NIGHT_MARKERS: ReadonlyArray<{ pattern: RegExp; hour: number; label: string }> = [
  { pattern: /黎明|破晓|拂晓/, hour: 5.0, label: "黎明" },
  { pattern: /清晨|晨曦|天刚亮|一大早/, hour: 6.5, label: "清晨" },
  { pattern: /上午|午前/, hour: 10.0, label: "上午" },
  { pattern: /正午|日中|晌午/, hour: 13.0, label: "正午" },
  { pattern: /午后|下午/, hour: 15.0, label: "午后" },
  { pattern: /黄昏|傍晚|日落|暮色/, hour: 18.5, label: "黄昏" },
  { pattern: /入夜|夜幕|初夜/, hour: 20.0, label: "入夜" },
  { pattern: /深夜|夜深/, hour: 22.5, label: "深夜" },
  { pattern: /子夜|午夜|夜半|半夜/, hour: 24.0, label: "子夜" },
]

const SHICHEN_RE = /([子丑寅卯辰巳午未申酉戌亥])(初过半|初|正|中|过半|末|尾|时)/g
const ORDINAL_DAY_RE = /第([一二三四五六七八九十百千万\d]+)[日天]/g
const NEXT_DAY_RE = /次日|翌日|第二天|隔日|明日清晨|翌日清晨/
const RELATIVE_DAYS_RE = /(?:过了?)?([一二三四五六七八九十百\d]+)[日天](?:后|之后|过后)/
const HALF_MONTH_RE = /半个?月(?:后|之后)/
const MONTHS_RE = /(?:过了?)?([一二三四五六七八九十\d]+)个月(?:后|之后)/
const RELATIVE_SHICHEN_RE = /(?:过了?)?([一二三四五六七八九十\d]+)个?时辰(?:后|之后)/
const HALF_SHICHEN_RE = /半个时辰(?:后|之后)/
const RELATIVE_HOURS_RE = /(?:过了?)?([一二三四五六七八九十\d]+)(?:个)?小时(?:后|之后)/
const FLASHBACK_RE = /回忆|回想起|想起当年|往事|多年前|三年前|昔日|闪回|倒叙|梦中|梦境|脑海浮现|思绪拉回|曾几何时/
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
}

function extractClockHitsFromLine(line: string): ParsedClockHit[] {
  const hits: ParsedClockHit[] = []
  SHICHEN_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = SHICHEN_RE.exec(line)) !== null) {
    const branch = match[1]
    const mod = match[2]
    const base = SHICHEN_BASE_HOURS[branch]
    if (base === undefined) continue
    hits.push({
      index: match.index,
      rawText: match[0],
      hourOfDay: base + shichenSubOffset(mod),
      isMidnightWrapCandidate: branch === "子",
    })
  }
  for (const marker of DAY_NIGHT_MARKERS) {
    const m = marker.pattern.exec(line)
    if (!m) continue
    const overlapped = hits.some((h) => Math.abs(h.index - m.index) <= 2)
    if (overlapped) continue
    hits.push({
      index: m.index,
      rawText: m[0],
      hourOfDay: marker.hour,
      isMidnightWrapCandidate: marker.hour >= 24.0,
    })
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
  return currentHourOfDay >= 20 && hit.hourOfDay <= 10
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
    const day = shouldRollOverNextDay(state, hit, allowRollover)
      ? state.currentDay + 1
      : state.currentDay
    const candidateHours = day * 24 + (hit.hourOfDay >= 24 ? 0 : hit.hourOfDay)
    const adjustedHours = hit.hourOfDay >= 24 ? (state.currentDay + 1) * 24 : candidateHours

    if (!isFlashback && state.hasAnchor && adjustedHours + 0.01 < state.currentHours) {
      issues.push({
        code: "timeline_regression",
        severity: "p0",
        line: lineNum,
        requiredHours: state.currentHours,
        availableHours: adjustedHours,
        message: `第 ${lineNum} 行出现时辰/时间倒流：当前锚点「${hit.rawText}」(${adjustedHours.toFixed(2)}h) 早于先前时间 ${state.currentHours.toFixed(2)}h`,
      })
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
  issues: SpatiotemporalIssue[],
): void {
  const jump = extractRelativeJumpFromLine(line)
  const hits = extractClockHitsFromLine(line)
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
  const trackedCharacters = new Set<string>()
  const charStates = new Map<string, CharacterTrackState>()

  for (const [charName, locName] of Object.entries(input.previousCharacterLocations ?? {})) {
    const trimmedChar = charName.trim()
    const trimmedLoc = locName.trim()
    if (!trimmedChar || !trimmedLoc) continue
    trackedCharacters.add(trimmedChar)
    charStates.set(trimmedChar, { location: trimmedLoc, lastTimestampHours: initialHours })
  }
  for (const debuff of input.topology.injuryDebuffs) {
    if (debuff.character.trim()) trackedCharacters.add(debuff.character.trim())
  }

  const reportedInjuryKeys = new Set<string>()
  let prevLineFlashback = false

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    const trimmed = line.trim()
    if (!trimmed) {
      prevLineFlashback = false
      continue
    }
    const lineNum = lineOffset + i + 1
    const isFlashback = FLASHBACK_RE.test(trimmed) || prevLineFlashback
    prevLineFlashback = FLASHBACK_RE.test(trimmed)

    advanceTimelineForLine(state, trimmed, lineNum, isFlashback, issues)

    const elapsedSoFar =
      typeof input.explicitElapsedHours === "number" && Number.isFinite(input.explicitElapsedHours)
        ? Math.max(input.explicitElapsedHours, Math.max(0, state.currentHours - state.startHours))
        : Math.max(0, state.currentHours - state.startHours)

    const lineLocations = detectPhysicalLocationsInLine(trimmed, matchers)
    checkCharacterTransitionsAndInjuries(
      trimmed,
      lineNum,
      input.chapterNumber,
      state.currentHours,
      elapsedSoFar,
      isFlashback,
      input.topology,
      trackedCharacters,
      charStates,
      lineLocations,
      issues,
      reportedInjuryKeys,
    )
  }

  const rawElapsed = Math.max(0, state.currentHours - state.startHours)
  const finalElapsed =
    typeof input.explicitElapsedHours === "number" && Number.isFinite(input.explicitElapsedHours)
      ? Math.max(rawElapsed, input.explicitElapsedHours)
      : rawElapsed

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
