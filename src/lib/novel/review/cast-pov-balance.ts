// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * cast-pov-balance.ts — 多章群像戏份均衡、配角冷宫告警与基础同场景 POV 跳切扫描引擎（Issue #130.2）。
 *
 * 严格边界：
 *   1. 100% 只读确定性零 LLM，零写盘、零外联、零静态导入 `src/lib/novel/canon/**`；
 *   2. 仅覆盖 5/10/20 章滑窗戏份、核心配角冷宫告警、同场景显式视角/多主角锚点切换；
 *   3. 不涉足 #130.1 战力/经济通胀、配额持久化或 D2 #199 单场景第三人称心理动词越权；
 *   4. 所有告警固定为 P2 建议级（`overridesConsistencyP0: false`），不覆盖 Consistency P0。
 */

import { readFile } from "@/commands/fs"
import { parseFrontmatter } from "@/lib/frontmatter"
import { logger, toErrorMessage } from "@/lib/utils"
import { extractChapterNumber } from "../chapter/chapter-utils"
import { discoverProjectChapterFiles, selectSortedWindowChapterFiles } from "../planning/chapter-dir-discovery"

export const CAST_BALANCE_WINDOW_OPTIONS = [5, 10, 20] as const

export type CastBalanceWindowSize = (typeof CAST_BALANCE_WINDOW_OPTIONS)[number]
export type CastMemberRole = "protagonist" | "supporting"
export type CastBalanceAlertKind = "protagonist_underexposed" | "protagonist_monopoly" | "protagonist_gap_streak"
export type ColdBenchSeverity = "warning" | "critical"
export type SameScenePovSwitchKind = "explicit_pov_marker" | "same_scene_anchor_shift"

export interface CastBalanceGatePolicy { readonly priority: "P2"; readonly overridesConsistencyP0: false }
export interface CastBalanceChapterInput {
  readonly chapterNumber: number
  readonly title?: string
  readonly text: string
  readonly povCharacter?: string
}
export interface CastScreentimeBalanceOptions {
  readonly windowChapters?: CastBalanceWindowSize
  readonly protagonists?: readonly string[]
  readonly supportingCast?: readonly string[]
  readonly entityAliases?: Readonly<Record<string, readonly string[]>>
  readonly minProtagonistAppearanceRate?: number
  readonly minProtagonistShare?: number
  readonly maxProtagonistShare?: number
  readonly maxProtagonistGapStreak?: number
}
export interface CastMemberScreentimeStat {
  readonly canonicalName: string; readonly role: CastMemberRole; readonly aliases: string[]
  readonly chaptersPresent: number; readonly chapterNumbers: number[]; readonly mentionCount: number
  readonly appearanceRate: number; readonly mentionShare: number; readonly lastSeenChapter: number | null
}
export interface CastBalanceAlert {
  readonly kind: CastBalanceAlertKind; readonly severity: "warning"
  readonly priority: "P2"; readonly blocksConsistencyGate: false; readonly message: string
}
export interface CastScreentimeBalanceReport {
  readonly windowChapters: CastBalanceWindowSize; readonly analyzedChapterCount: number
  readonly totalChaptersAvailable: number; readonly chapterRange: readonly [number, number] | null
  readonly totalTrackedMentions: number; readonly protagonistAppearanceRate: number
  readonly protagonistMentionShare: number; readonly longestProtagonistGap: number
  readonly members: CastMemberScreentimeStat[]; readonly alerts: CastBalanceAlert[]
  readonly gatePolicy: CastBalanceGatePolicy
}
export interface ColdBenchDetectionOptions {
  readonly supportingCast?: readonly string[]; readonly protagonists?: readonly string[]
  readonly entityAliases?: Readonly<Record<string, readonly string[]>>
  readonly thresholdChapters?: number; readonly severeThresholdChapters?: number
  readonly includeProtagonists?: boolean
}
export interface ColdBenchCharacterAlert {
  readonly characterName: string; readonly role: CastMemberRole; readonly lastSeenChapter: number | null
  readonly latestChapter: number; readonly absentChapters: number; readonly neverAppeared: boolean
  readonly severity: ColdBenchSeverity; readonly priority: "P2"; readonly blocksConsistencyGate: false
  readonly message: string
}
export interface ColdBenchReport {
  readonly latestChapter: number | null; readonly analyzedChapterCount: number
  readonly thresholdChapters: number; readonly severeThresholdChapters: number
  readonly monitoredCount: number; readonly alerts: ColdBenchCharacterAlert[]
  readonly gatePolicy: CastBalanceGatePolicy
}
export interface SameScenePovSwitchOptions {
  readonly povCandidates?: readonly string[]; readonly protagonists?: readonly string[]
  readonly entityAliases?: Readonly<Record<string, readonly string[]>>
  readonly minConsecutiveLeadParagraphs?: number
}
export interface SameScenePovSwitchFinding {
  readonly chapterNumber: number; readonly sceneIndex: number; readonly lineNumber: number
  readonly fromCharacter: string; readonly toCharacter: string; readonly kind: SameScenePovSwitchKind
  readonly priority: "P2"; readonly blocksConsistencyGate: false; readonly excerpt: string; readonly message: string
}
export interface SameScenePovScanReport {
  readonly analyzedChapterCount: number; readonly totalScenesScanned: number
  readonly switchCount: number; readonly findings: SameScenePovSwitchFinding[]
  readonly gatePolicy: CastBalanceGatePolicy
}
export interface LoadedProjectCastChapters {
  readonly chapters: CastBalanceChapterInput[]
  readonly discoveredProtagonists: string[]
}

interface AliasPatternToken { readonly pattern: string; readonly canonicalName: string }
interface CastRoster {
  readonly roles: Map<string, CastMemberRole>
  readonly aliasesByCanonical: Map<string, string[]>
  readonly aliasToCanonical: Map<string, string>
  readonly tokens: AliasPatternToken[]
}
interface SceneParagraphLine { readonly lineNumber: number; readonly text: string }

const GATE_POLICY_P2: CastBalanceGatePolicy = { priority: "P2", overridesConsistencyP0: false }
const SCENE_BREAK_LINE_RE = /^\s*(?:\*{3,}|-{3,}|={3,}|—{2,}|·{3,}|•{3,}|(?:\*\s+){2,}\*|#{1,6}\s+\S.*)$/
const DIALOGUE_QUOTE_RE = /“[^”\r\n]*”|「[^」\r\n]*」|『[^』\r\n]*』|"[^"\r\n]*"/g
const LEADING_TEMPORAL_PREFIX_RE =
  /^(?:[\s　]*)(?:(?:此时此刻|此时|此刻|随后|随即|片刻后|半晌后|转眼间|不久后|这时|这时节|与此同时|另一边|另一侧)[，,、\s]*)?/
const EXPLICIT_POV_BRACKET_RE =
  /(?:【|\[|（|\()\s*(?:(?:POV\s*[:：]\s*([^\s【】\[\]（）()：:]{1,16}?))|(?:([^\s【】\[\]（）()：:]{1,16}?)\s*视角))\s*(?:】|\]|）|\))/i
const EXPLICIT_POV_LINE_RE = /^(?:POV|视角)\s*[:：]\s*([^\s，。！？,.;；]{1,16})/i
const ADDRESSEE_LEAD_RE = /^(?:对着|向着|朝着|冲着|望着|看着|盯着|望向|看向|面向|对|向|朝|冲|跟|同|给|替|帮)/

const roundTo = (v: number, digits: number): number => Math.round(v * Math.pow(10, digits)) / Math.pow(10, digits)
const normalizeRatio = (v: number | undefined, fb: number): number =>
  typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : fb
const normalizePositiveInt = (v: number | undefined, fb: number): number =>
  typeof v === "number" && Number.isFinite(v) && v >= 1 ? Math.floor(v) : fb

function normalizeWindowSize(value?: number): CastBalanceWindowSize {
  if (value === 5 || value === 10 || value === 20) return value
  if (typeof value !== "number" || !Number.isFinite(value)) return 10
  return value <= 7 ? 5 : value <= 15 ? 10 : 20
}

function normalizeChapters(chapters: readonly CastBalanceChapterInput[]): CastBalanceChapterInput[] {
  const byNumber = new Map<number, CastBalanceChapterInput>()
  for (const ch of chapters) {
    if (!Number.isFinite(ch.chapterNumber) || ch.chapterNumber <= 0) continue
    const num = Math.floor(ch.chapterNumber)
    byNumber.set(num, {
      chapterNumber: num,
      title: typeof ch.title === "string" && ch.title.trim() ? ch.title.trim() : undefined,
      text: typeof ch.text === "string" ? ch.text : "",
      povCharacter: typeof ch.povCharacter === "string" && ch.povCharacter.trim() ? ch.povCharacter.trim() : undefined,
    })
  }
  return [...byNumber.values()].sort((a, b) => a.chapterNumber - b.chapterNumber)
}

function registerAliasGroup(
  aliasSets: Map<string, Set<string>>,
  aliasToCanonical: Map<string, string>,
  rawCanonical: string,
  rawAliases?: readonly string[],
): string | null {
  const trimmed = rawCanonical.trim()
  if (!trimmed) return null
  const canonical = aliasToCanonical.get(trimmed) ?? trimmed
  const set = aliasSets.get(canonical) ?? new Set<string>()
  aliasSets.set(canonical, set)
  aliasToCanonical.set(canonical, canonical)
  for (const raw of rawAliases ?? []) {
    const alias = raw.trim()
    if (!alias || alias === canonical) continue
    set.add(alias)
    if (!aliasToCanonical.has(alias)) aliasToCanonical.set(alias, canonical)
  }
  return canonical
}

function populateFallbackRoles(
  chapters: readonly CastBalanceChapterInput[],
  aliasSets: Map<string, Set<string>>,
  aliasToCanonical: Map<string, string>,
  roles: Map<string, CastMemberRole>,
): void {
  for (const ch of chapters) {
    if (!ch.povCharacter) continue
    const canonical = registerAliasGroup(aliasSets, aliasToCanonical, ch.povCharacter)
    if (canonical && !roles.has(canonical)) roles.set(canonical, "protagonist")
  }
  for (const canonical of aliasSets.keys()) {
    if (!roles.has(canonical)) roles.set(canonical, "supporting")
  }
}

function compileRosterTokens(
  roles: ReadonlyMap<string, CastMemberRole>,
  aliasSets: ReadonlyMap<string, ReadonlySet<string>>,
): { aliasesByCanonical: Map<string, string[]>; tokens: AliasPatternToken[] } {
  const aliasesByCanonical = new Map<string, string[]>()
  const seen = new Set<string>()
  const tokens: AliasPatternToken[] = []
  for (const canonical of roles.keys()) {
    const sortedAliases = [...(aliasSets.get(canonical) ?? [])].sort((a, b) => a.localeCompare(b, "zh-Hans-CN"))
    aliasesByCanonical.set(canonical, sortedAliases)
    for (const pattern of [canonical, ...sortedAliases]) {
      const key = `${pattern}\0${canonical}`
      if (seen.has(key)) continue
      seen.add(key)
      tokens.push({ pattern, canonicalName: canonical })
    }
  }
  tokens.sort((a, b) => b.pattern.length - a.pattern.length || a.pattern.localeCompare(b.pattern, "zh-Hans-CN"))
  return { aliasesByCanonical, tokens }
}

function buildCastRoster(
  chapters: readonly CastBalanceChapterInput[],
  protagonists?: readonly string[],
  supportingCast?: readonly string[],
  entityAliases?: Readonly<Record<string, readonly string[]>>,
): CastRoster {
  const aliasSets = new Map<string, Set<string>>()
  const aliasToCanonical = new Map<string, string>()
  const roles = new Map<string, CastMemberRole>()

  for (const [canonical, aliases] of Object.entries(entityAliases ?? {})) {
    registerAliasGroup(aliasSets, aliasToCanonical, canonical, aliases)
  }
  for (const raw of protagonists ?? []) {
    const canonical = registerAliasGroup(aliasSets, aliasToCanonical, raw)
    if (canonical) roles.set(canonical, "protagonist")
  }
  for (const raw of supportingCast ?? []) {
    const canonical = registerAliasGroup(aliasSets, aliasToCanonical, raw)
    if (canonical && !roles.has(canonical)) roles.set(canonical, "supporting")
  }
  if (roles.size === 0) {
    populateFallbackRoles(chapters, aliasSets, aliasToCanonical, roles)
  }

  const { aliasesByCanonical, tokens } = compileRosterTokens(roles, aliasSets)
  return { roles, aliasesByCanonical, aliasToCanonical, tokens }
}

function countNormalizedMentions(text: string, tokens: readonly AliasPatternToken[]): Map<string, number> {
  const counts = new Map<string, number>()
  const clean = parseFrontmatter(text).body.replace(/^#{1,6}\s+.*$/gm, "").trim()
  if (!clean || tokens.length === 0) return counts

  const occupied = new Uint8Array(clean.length)
  for (const token of tokens) {
    let pos = clean.indexOf(token.pattern)
    while (pos !== -1) {
      const end = pos + token.pattern.length
      let overlap = false
      for (let i = pos; i < end; i += 1) {
        if (occupied[i] === 1) { overlap = true; break }
      }
      if (!overlap) {
        occupied.fill(1, pos, end)
        counts.set(token.canonicalName, (counts.get(token.canonicalName) ?? 0) + 1)
      }
      pos = clean.indexOf(token.pattern, pos + 1)
    }
  }
  return counts
}

function chapterMentionsCharacter(
  ch: CastBalanceChapterInput,
  counts: ReadonlyMap<string, number>,
  canonicalName: string,
  aliasToCanonical: ReadonlyMap<string, string>,
): boolean {
  if ((counts.get(canonicalName) ?? 0) > 0) return true
  return Boolean(ch.povCharacter && (aliasToCanonical.get(ch.povCharacter) ?? ch.povCharacter) === canonicalName)
}

function aggregateWindowScreentime(
  allSorted: readonly CastBalanceChapterInput[],
  window: readonly CastBalanceChapterInput[],
  roster: CastRoster,
) {
  const lastSeenByCanonical = new Map<string, number>()
  const countsByChapter = new Map<number, Map<string, number>>()
  for (const ch of allSorted) {
    const counts = countNormalizedMentions(ch.text, roster.tokens)
    countsByChapter.set(ch.chapterNumber, counts)
    for (const canonical of roster.roles.keys()) {
      if (chapterMentionsCharacter(ch, counts, canonical, roster.aliasToCanonical)) {
        lastSeenByCanonical.set(canonical, ch.chapterNumber)
      }
    }
  }

  const mentionTotals = new Map<string, number>()
  const chapterHits = new Map<string, number[]>()
  for (const canonical of roster.roles.keys()) {
    mentionTotals.set(canonical, 0)
    chapterHits.set(canonical, [])
  }

  const protagonistCount = [...roster.roles.values()].filter((r) => r === "protagonist").length
  const supportingCount = roster.roles.size - protagonistCount
  let totalTrackedMentions = 0
  let protagonistMentions = 0
  let chaptersWithProtagonist = 0
  let currentGap = 0
  let longestProtagonistGap = 0

  for (const ch of window) {
    const counts = countsByChapter.get(ch.chapterNumber) ?? new Map<string, number>()
    let hasProtagonist = false
    for (const [canonical, role] of roster.roles) {
      const count = counts.get(canonical) ?? 0
      if (count > 0) {
        mentionTotals.set(canonical, (mentionTotals.get(canonical) ?? 0) + count)
        totalTrackedMentions += count
        if (role === "protagonist") protagonistMentions += count
      }
      if (chapterMentionsCharacter(ch, counts, canonical, roster.aliasToCanonical)) {
        chapterHits.get(canonical)!.push(ch.chapterNumber)
        if (role === "protagonist") hasProtagonist = true
      }
    }
    if (protagonistCount > 0) {
      if (hasProtagonist) { chaptersWithProtagonist += 1; currentGap = 0 }
      else { currentGap += 1; longestProtagonistGap = Math.max(longestProtagonistGap, currentGap) }
    }
  }

  const members: CastMemberScreentimeStat[] = [...roster.roles.entries()]
    .map(([canonicalName, role]) => {
      const chapterNumbers = chapterHits.get(canonicalName) ?? []
      const mentionCount = mentionTotals.get(canonicalName) ?? 0
      return {
        canonicalName, role, aliases: roster.aliasesByCanonical.get(canonicalName) ?? [],
        chaptersPresent: chapterNumbers.length, chapterNumbers, mentionCount,
        appearanceRate: roundTo(chapterNumbers.length / window.length, 4),
        mentionShare: totalTrackedMentions > 0 ? roundTo(mentionCount / totalTrackedMentions, 4) : 0,
        lastSeenChapter: lastSeenByCanonical.get(canonicalName) ?? null,
      }
    })
    .sort((a, b) =>
      a.role !== b.role
        ? a.role === "protagonist" ? -1 : 1
        : b.mentionCount - a.mentionCount || b.chaptersPresent - a.chaptersPresent || a.canonicalName.localeCompare(b.canonicalName, "zh-Hans-CN"),
    )

  return {
    members, totalTrackedMentions, protagonistCount, supportingCount, longestProtagonistGap,
    protagonistAppearanceRate: protagonistCount > 0 ? roundTo(chaptersWithProtagonist / window.length, 4) : 0,
    protagonistMentionShare: protagonistCount > 0 && totalTrackedMentions > 0 ? roundTo(protagonistMentions / totalTrackedMentions, 4) : 0,
  }
}

function buildBalanceAlerts(
  agg: ReturnType<typeof aggregateWindowScreentime>,
  windowLen: number,
  options?: CastScreentimeBalanceOptions,
): CastBalanceAlert[] {
  const alerts: CastBalanceAlert[] = []
  if (agg.protagonistCount === 0 || windowLen === 0) return alerts
  const minRate = normalizeRatio(options?.minProtagonistAppearanceRate, 0.6)
  const minShare = normalizeRatio(options?.minProtagonistShare, 0.35)
  const maxShare = normalizeRatio(options?.maxProtagonistShare, 0.85)
  const maxGap = normalizePositiveInt(options?.maxProtagonistGapStreak, 3)

  if (windowLen >= 3 && (agg.protagonistAppearanceRate < minRate || (agg.totalTrackedMentions > 0 && agg.protagonistMentionShare < minShare))) {
    alerts.push({
      kind: "protagonist_underexposed", severity: "warning", priority: "P2", blocksConsistencyGate: false,
      message: `近 ${windowLen} 章主角出场率 ${Math.round(agg.protagonistAppearanceRate * 100)}% / 戏份占比 ${Math.round(agg.protagonistMentionShare * 100)}% 偏低，建议回收主视角聚焦。`,
    })
  }
  if (windowLen >= 3 && agg.supportingCount > 0 && agg.totalTrackedMentions > 0 && agg.protagonistMentionShare > maxShare) {
    alerts.push({
      kind: "protagonist_monopoly", severity: "warning", priority: "P2", blocksConsistencyGate: false,
      message: `近 ${windowLen} 章主角戏份占比达 ${Math.round(agg.protagonistMentionShare * 100)}%（高于 ${Math.round(maxShare * 100)}% 阈值），群像配角空间受挤压。`,
    })
  }
  if (agg.longestProtagonistGap >= maxGap) {
    alerts.push({
      kind: "protagonist_gap_streak", severity: "warning", priority: "P2", blocksConsistencyGate: false,
      message: `窗口内出现连续 ${agg.longestProtagonistGap} 章主角缺席，建议在下章安排主角主线回归。`,
    })
  }
  return alerts
}

/** 纯函数：计算 5/10/20 章滑动窗口内主角出场率、群像戏份占比与均衡告警（P2 建议级，不覆盖 Consistency P0）。 */
export function analyzeCastScreentimeBalance(
  chapters: readonly CastBalanceChapterInput[],
  options?: CastScreentimeBalanceOptions,
): CastScreentimeBalanceReport {
  const windowChapters = normalizeWindowSize(options?.windowChapters)
  const allSorted = normalizeChapters(chapters)
  const window = allSorted.slice(-windowChapters)
  if (window.length === 0) {
    return {
      windowChapters, analyzedChapterCount: 0, totalChaptersAvailable: 0, chapterRange: null,
      totalTrackedMentions: 0, protagonistAppearanceRate: 0, protagonistMentionShare: 0,
      longestProtagonistGap: 0, members: [], alerts: [], gatePolicy: GATE_POLICY_P2,
    }
  }
  const roster = buildCastRoster(allSorted, options?.protagonists, options?.supportingCast, options?.entityAliases)
  const agg = aggregateWindowScreentime(allSorted, window, roster)
  return {
    windowChapters, analyzedChapterCount: window.length, totalChaptersAvailable: allSorted.length,
    chapterRange: [window[0]!.chapterNumber, window[window.length - 1]!.chapterNumber],
    totalTrackedMentions: agg.totalTrackedMentions,
    protagonistAppearanceRate: agg.protagonistAppearanceRate,
    protagonistMentionShare: agg.protagonistMentionShare,
    longestProtagonistGap: agg.longestProtagonistGap,
    members: agg.members,
    alerts: buildBalanceAlerts(agg, window.length, options),
    gatePolicy: GATE_POLICY_P2,
  }
}

/** 纯函数：扫描核心配角连续缺席章数并生成冷宫告警（P2 建议级，不覆盖 Consistency P0）。 */
export function detectColdBenchCharacters(
  chapters: readonly CastBalanceChapterInput[],
  options?: ColdBenchDetectionOptions,
): ColdBenchReport {
  const thresholdChapters = normalizePositiveInt(options?.thresholdChapters, 5)
  const severeThresholdChapters = Math.max(
    thresholdChapters,
    normalizePositiveInt(options?.severeThresholdChapters, Math.max(thresholdChapters * 2, 10)),
  )
  const allSorted = normalizeChapters(chapters)
  if (allSorted.length === 0) {
    return {
      latestChapter: null, analyzedChapterCount: 0, thresholdChapters,
      severeThresholdChapters, monitoredCount: 0, alerts: [], gatePolicy: GATE_POLICY_P2,
    }
  }

  const roster = buildCastRoster(allSorted, options?.protagonists, options?.supportingCast, options?.entityAliases)
  const monitored = [...roster.roles.entries()].filter(([, role]) => options?.includeProtagonists === true || role === "supporting")
  const chapterCounts = allSorted.map((ch) => countNormalizedMentions(ch.text, roster.tokens))
  const latestChapter = allSorted[allSorted.length - 1]!.chapterNumber
  const alerts: ColdBenchCharacterAlert[] = []

  for (const [canonicalName, role] of monitored) {
    let lastIdx = -1
    for (let i = allSorted.length - 1; i >= 0; i -= 1) {
      if (chapterMentionsCharacter(allSorted[i]!, chapterCounts[i]!, canonicalName, roster.aliasToCanonical)) {
        lastIdx = i
        break
      }
    }
    const neverAppeared = lastIdx === -1
    const lastSeenChapter = neverAppeared ? null : allSorted[lastIdx]!.chapterNumber
    const absentChapters = neverAppeared ? allSorted.length : allSorted.length - 1 - lastIdx
    if (absentChapters < thresholdChapters) continue

    const severity: ColdBenchSeverity = absentChapters >= severeThresholdChapters ? "critical" : "warning"
    const roleLabel = role === "protagonist" ? "主角" : "核心配角"
    const message = neverAppeared
      ? `${roleLabel}「${canonicalName}」在已扫描的 ${allSorted.length} 章中从未出场，请核查是否遗忘人物线。`
      : `${roleLabel}「${canonicalName}」已连续缺席 ${absentChapters} 章（上次出场：第 ${lastSeenChapter} 章），触发冷宫提醒。`
    alerts.push({
      characterName: canonicalName, role, lastSeenChapter, latestChapter, absentChapters,
      neverAppeared, severity, priority: "P2", blocksConsistencyGate: false, message,
    })
  }

  alerts.sort((a, b) => b.absentChapters - a.absentChapters || a.characterName.localeCompare(b.characterName, "zh-Hans-CN"))
  return {
    latestChapter, analyzedChapterCount: allSorted.length, thresholdChapters,
    severeThresholdChapters, monitoredCount: monitored.length, alerts, gatePolicy: GATE_POLICY_P2,
  }
}

function splitChapterIntoScenes(chapterText: string): SceneParagraphLine[][] {
  const lines = chapterText.split(/\r?\n/)
  let startIdx = 0
  if (lines.length >= 3 && lines[0]!.replace(/^\uFEFF/, "").trim() === "---") {
    let hasKey = false
    for (let i = 1; i < Math.min(lines.length, 60); i += 1) {
      const trimmed = lines[i]!.trim()
      if (trimmed === "---") { startIdx = hasKey ? i + 1 : 0; break }
      if (/^[A-Za-z0-9_-]+\s*:/.test(trimmed)) hasKey = true
    }
  }
  const scenes: SceneParagraphLine[][] = []
  let current: SceneParagraphLine[] = []
  for (let i = startIdx; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim()
    if (!trimmed) continue
    if (SCENE_BREAK_LINE_RE.test(trimmed)) {
      if (current.length > 0) { scenes.push(current); current = [] }
      continue
    }
    current.push({ lineNumber: i + 1, text: trimmed })
  }
  if (current.length > 0) scenes.push(current)
  return scenes
}

function extractExplicitPovMarker(lineText: string, aliasToCanonical: ReadonlyMap<string, string>): string | null {
  const bMatch = EXPLICIT_POV_BRACKET_RE.exec(lineText)
  const raw = (bMatch?.[1] ?? bMatch?.[2] ?? EXPLICIT_POV_LINE_RE.exec(lineText)?.[1] ?? "").trim()
  return raw ? (aliasToCanonical.get(raw) ?? raw) : null
}

function matchParagraphLeadCandidate(text: string, tokens: readonly AliasPatternToken[]): string | null {
  if (tokens.length === 0) return null
  const stripped = text.replace(DIALOGUE_QUOTE_RE, " ").trim().replace(LEADING_TEMPORAL_PREFIX_RE, "")
  if (!stripped || ADDRESSEE_LEAD_RE.test(stripped)) return null
  for (const token of tokens) {
    if (stripped.startsWith(token.pattern)) return token.canonicalName
  }
  return null
}

function scanSceneForBasicPovSwitches(
  chapterNumber: number,
  sceneIndex: number,
  paragraphs: readonly SceneParagraphLine[],
  tokens: readonly AliasPatternToken[],
  aliasToCanonical: ReadonlyMap<string, string>,
  minConsecutiveLead: number,
): SameScenePovSwitchFinding[] {
  const findings: SameScenePovSwitchFinding[] = []
  const excerptOf = (s: string) => { const c = s.replace(/\s+/g, " ").trim(); return c.length <= 64 ? c : `${c.slice(0, 64)}…` }
  let explicitPov: string | null = null
  let establishedAnchor: string | null = null
  let runCandidate: string | null = null
  let runCount = 0
  let runStartLine = 0
  let runStartExcerpt = ""

  for (const para of paragraphs) {
    const markerPov = extractExplicitPovMarker(para.text, aliasToCanonical)
    if (markerPov) {
      if (explicitPov && explicitPov !== markerPov) {
        findings.push({
          chapterNumber, sceneIndex, lineNumber: para.lineNumber,
          fromCharacter: explicitPov, toCharacter: markerPov, kind: "explicit_pov_marker",
          priority: "P2", blocksConsistencyGate: false, excerpt: excerptOf(para.text),
          message: `第 ${chapterNumber} 章场景 ${sceneIndex} 第 ${para.lineNumber} 行在无分场分隔符下发生显式视角切换（${explicitPov} → ${markerPov}）。`,
        })
      }
      explicitPov = markerPov; establishedAnchor = markerPov; runCandidate = null; runCount = 0
      continue
    }
    const lead = matchParagraphLeadCandidate(para.text, tokens)
    if (!lead) continue
    if (lead === runCandidate) { runCount += 1 }
    else { runCandidate = lead; runCount = 1; runStartLine = para.lineNumber; runStartExcerpt = excerptOf(para.text) }
    if (runCount < minConsecutiveLead) continue
    if (!establishedAnchor) { establishedAnchor = lead }
    else if (establishedAnchor !== lead) {
      findings.push({
        chapterNumber, sceneIndex, lineNumber: runStartLine,
        fromCharacter: establishedAnchor, toCharacter: lead, kind: "same_scene_anchor_shift",
        priority: "P2", blocksConsistencyGate: false, excerpt: runStartExcerpt,
        message: `第 ${chapterNumber} 章场景 ${sceneIndex} 第 ${runStartLine} 行在同场景内主叙事锚点由「${establishedAnchor}」切至「${lead}」，建议补充分场分隔符或收束单一视角。`,
      })
      establishedAnchor = lead
    }
  }
  return findings
}

/**
 * 纯函数：基础同场景多主角 POV 跳切扫描（仅检测显式视角标签切换与多主角段落锚点跳切，
 * 不涉足 D2 #199 单场景第三人称心理动词头跳检测；固定 P2 建议级）。
 */
export function detectBasicSameScenePovSwitches(
  chapters: readonly CastBalanceChapterInput[],
  options?: SameScenePovSwitchOptions,
): SameScenePovScanReport {
  const allSorted = normalizeChapters(chapters)
  const minConsecutiveLead = normalizePositiveInt(options?.minConsecutiveLeadParagraphs, 2)
  const candidates = options?.povCandidates && options.povCandidates.length > 0 ? options.povCandidates : options?.protagonists
  const roster = buildCastRoster(allSorted, candidates, undefined, options?.entityAliases)
  const findings: SameScenePovSwitchFinding[] = []
  let totalScenesScanned = 0

  for (const ch of allSorted) {
    const scenes = splitChapterIntoScenes(ch.text)
    totalScenesScanned += scenes.length
    for (let s = 0; s < scenes.length; s += 1) {
      findings.push(...scanSceneForBasicPovSwitches(ch.chapterNumber, s + 1, scenes[s]!, roster.tokens, roster.aliasToCanonical, minConsecutiveLead))
    }
  }
  return { analyzedChapterCount: allSorted.length, totalScenesScanned, switchCount: findings.length, findings, gatePolicy: GATE_POLICY_P2 }
}

function readFrontmatterString(fm: Record<string, string | string[]> | null, keys: readonly string[]): string | undefined {
  if (!fm) return undefined
  for (const key of keys) {
    const v = fm[key]
    if (typeof v === "string" && v.trim()) return v.trim()
  }
  return undefined
}

/** 只读项目章节加载器：读取近章正文与 POV 元数据，绝不导入 `src/lib/novel/canon/**`。 */
export async function loadProjectCastChapters(projectPath: string, maxChapters = 20): Promise<LoadedProjectCastChapters> {
  const limit = Math.max(5, Math.min(60, Math.floor(maxChapters)))
  const discovered = await discoverProjectChapterFiles(projectPath, "CastPovBalance")
  if (discovered.length === 0) return { chapters: [], discoveredProtagonists: [] }

  const selected = selectSortedWindowChapterFiles(discovered, undefined, limit)
  const byNumber = new Map<number, CastBalanceChapterInput>()
  const povCounts = new Map<string, number>()

  for (const item of selected) {
    try {
      const { frontmatter, body } = parseFrontmatter((await readFile(item.path)).replace(/^\uFEFF/, ""))
      const fmNum = Number.parseInt(readFrontmatterString(frontmatter, ["chapter_number", "chapterNumber"]) ?? "", 10)
      const title = readFrontmatterString(frontmatter, ["title"])
      const chapterNumber = (Number.isFinite(fmNum) && fmNum > 0 ? fmNum : null) ?? item.byName ?? (title ? extractChapterNumber(title) : null)
      if (!chapterNumber || chapterNumber <= 0) continue
      const povCharacter = readFrontmatterString(frontmatter, ["pov", "pov_character", "povCharacter"])
      if (povCharacter) povCounts.set(povCharacter, (povCounts.get(povCharacter) ?? 0) + 1)
      if (!byNumber.has(chapterNumber)) byNumber.set(chapterNumber, { chapterNumber, title, text: body, povCharacter })
    } catch (err) {
      logger.warn("CastPovBalance", "读取章节文件失败，已跳过该章", { path: item.path, error: toErrorMessage(err) })
    }
  }

  return {
    chapters: [...byNumber.values()].sort((a, b) => a.chapterNumber - b.chapterNumber),
    discoveredProtagonists: [...povCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "zh-Hans-CN"))
      .map(([name]) => name),
  }
}
