// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * cast-callback-scheduler.ts — Issue #104-4 角色与旧地冷资产回调调度器（零 LLM 确定性引擎）。
 *
 * - `suggestCastCallbacks`：纯函数评分引擎，基于缺席跨度、亲密度（见面矩阵+关系标签）、
 *   未闭环伏笔/支线、目标高潮（targetPeak）相关性排布休眠角色与怀旧旧地，并给出卷界转场提示。
 * - `suggestProjectCastCallbacks`：严格只读、零 LLM 并发加载 5 份投影并 fail-soft 降级。
 */

import { logger, isFileNotFoundError, toErrorMessage } from "@/lib/utils"
import { createEmptyEntityAliasStore, loadEntityAliases, type EntityAliasStore } from "../canon/entity-alias-store"
import { createEmptyCharacterStateStore, loadCharacterStates, type CharacterState, type CharacterStateStore } from "../character/character-state"
import { createEmptyEncounterMatrixStore, loadEncounterMatrix, type EncounterMatrixStore } from "../character/encounter-matrix"
import { createEmptyForeshadowingStore, loadForeshadowingTracker, type ForeshadowingStore } from "./foreshadowing-tracker"
import { createEmptySubplotBoardStore, loadSubplotBoard, type SubplotBoardStore } from "./subplot-board"
import type { OutlineModel, OutlineModelChapter, OutlineModelVolume } from "./outline-model"
import { loadOutlineModel, type OutlineModelLoadResult } from "./outline-model-store"

export const DEFAULT_MIN_ABSENCE_CHAPTERS = 10
export const DEFAULT_MAX_CALLBACK_SUGGESTIONS = 5
export const MIN_CALLBACK_SUGGESTIONS = 1
export const MAX_CALLBACK_SUGGESTIONS = 15
export const MAX_LOCATION_CALLBACKS = 5
export const PEAK_TRANSITION_WINDOW_CHAPTERS = 10

const GENERIC_LOCATIONS = new Set<string>([
  "", "未知", "不详", "无", "暂无", "待定", "未定", "不明", "其他", "某处", "unknown", "n/a", "none", "tbd",
])
const HIGH_BOND_RE =
  /(?:师父|师尊|导师|盟友|挚友|死党|恋人|道侣|妻子|丈夫|未婚妻|未婚夫|兄长|妹妹|姐姐|弟弟|父亲|母亲|家人|亲人|宿敌|死敌|劲敌|对手|仇敌|结拜|同伴|队友|红颜|知己|恩人|搭档|mentor|ally|friend|rival|nemesis|lover|family|partner)/i
const MEDIUM_BOND_RE =
  /(?:同门|师兄|师姐|师弟|师妹|上司|下属|主公|部下|交易|合作|熟人|旧识|领主|长老|宗主|掌门|colleague|associate|leader|patron)/i
const VOLUME_NUMBER_QUERY_RE = /^(?:第\s*)?v?(\d+)(?:\s*卷)?$/i

export interface SuggestCastCallbacksInput {
  currentChapter: number
  targetPeak?: string | number
  characters: CharacterStateStore
  encounterMatrix?: EncounterMatrixStore
  entityAliases?: Readonly<Record<string, readonly string[]>>
  foreshadowing?: ForeshadowingStore
  subplots?: SubplotBoardStore
  outlineModel?: OutlineModel | null
  protagonistName?: string
  minAbsenceChapters?: number
  maxSuggestions?: number
}

export interface CastCallbackScoreBreakdown {
  absenceWeight: number
  intimacyWeight: number
  unresolvedHookWeight: number
  targetPeakRelevanceWeight: number
}

export interface CastCallbackForeshadowingRef {
  id: string
  name: string
  status: "planted" | "advanced"
  plantedChapter: number
}

export interface CastCallbackSubplotRef {
  id: string
  title: string
  status: "active" | "paused"
  startChapter: number
}

export interface CastCallbackSuggestion {
  characterName: string
  lastSeenChapter: number
  absentChapters: number
  currentLocation: string
  status: string
  score: number
  scoreBreakdown: CastCallbackScoreBreakdown
  encounterCount: number
  distinctCompanions: number
  keyRelationships: string[]
  unresolvedForeshadowings: CastCallbackForeshadowingRef[]
  unresolvedSubplots: CastCallbackSubplotRef[]
  targetPeakMatches: string[]
  suggestedCausalBridge: string
}

export interface LocationCallbackSuggestion {
  location: string
  lastVisitedChapter: number
  absentChapters: number
  score: number
  residentCharacters: string[]
  unresolvedHooks: string[]
  targetPeakRelevant: boolean
  suggestedRevisitHook: string
}

export interface PeakTransitionHint {
  peakTransitionUpcoming: boolean
  chaptersToNextVolume: number | null
  nextVolumeNumber: number | null
  nextVolumeTitle: string | null
  nextVolumeStartChapter: number | null
}

export interface CastCallbackResult extends PeakTransitionHint {
  currentChapter: number
  minAbsenceChapters: number
  maxSuggestions: number
  targetPeakLabel: string | null
  suggestions: CastCallbackSuggestion[]
  locationCallbacks: LocationCallbackSuggestion[]
  degradedSources: string[]
}

export interface SuggestProjectCastCallbacksOptions {
  currentChapter: number
  targetPeak?: string | number
  protagonistName?: string
  minAbsenceChapters?: number
  maxSuggestions?: number
}

export interface SuggestProjectCastCallbacksDeps {
  loadCharacterStates?: (projectPath: string) => Promise<CharacterStateStore>
  loadEncounterMatrix?: (projectPath: string) => Promise<EncounterMatrixStore>
  loadEntityAliases?: (projectPath: string) => Promise<EntityAliasStore>
  loadForeshadowingTracker?: (projectPath: string) => Promise<ForeshadowingStore>
  loadSubplotBoard?: (projectPath: string) => Promise<SubplotBoardStore>
  loadOutlineModel?: (projectPath: string) => Promise<OutlineModelLoadResult>
}

interface EncounterStats { encounterCount: number; companions: Set<string> }
interface TargetPeakContext { label: string; text: string; tokens: Set<string> }
interface UnresolvedHooksSummary { foreshadowings: CastCallbackForeshadowingRef[]; subplots: CastCallbackSubplotRef[]; weight: number }
interface IntimacySummary { weight: number; encounterCount: number; distinctCompanions: number; keyRelationships: string[] }
interface VolumeSpanEntry { vol: OutlineModelVolume; start: number | null; end: number | null }
interface CharacterScoringContext {
  currentChapter: number
  minAbsenceChapters: number
  protagonistName: string
  encounterStatsMap: ReadonlyMap<string, EncounterStats>
  encounterMaxChapterMap: ReadonlyMap<string, number>
  aliasMap: ReadonlyMap<string, string>
  foreshadowing?: ForeshadowingStore
  subplots?: SubplotBoardStore
  peakCtx: TargetPeakContext | null
}

function round2(value: number): number {
  return Math.round(value * 100) / 100
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  const num = typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : fallback
  return Math.min(max, Math.max(min, num))
}

function isCharacterAliveForCallback(character: CharacterState): boolean {
  if (character.isAlive === false) return false
  return character.isAlive === true || character.deathChapter == null
}

function buildAliasToCanonicalMap(entityAliases?: Readonly<Record<string, readonly string[]>>): Map<string, string> {
  const map = new Map<string, string>()
  for (const [rawCanonical, aliases] of Object.entries(entityAliases ?? {})) {
    const canonical = rawCanonical.trim()
    if (!canonical) continue
    for (const rawAlias of aliases ?? []) {
      const alias = rawAlias.trim()
      if (alias && alias !== canonical && !map.has(alias)) map.set(alias, canonical)
    }
  }
  return map
}

function resolveCanonicalEntityName(name: string, aliasMap: ReadonlyMap<string, string>): string {
  const trimmed = name.trim()
  return trimmed ? (aliasMap.get(trimmed) ?? trimmed) : ""
}

function toNonNegativeChapterInt(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0
}

function buildEncounterMaxChapterMap(
  matrix: EncounterMatrixStore | undefined,
  currentChapter: number,
  aliasMap: ReadonlyMap<string, string>,
): Map<string, number> {
  const maxByName = new Map<string, number>()
  const record = (raw: string | undefined, chapter: number): void => {
    const trimmed = raw?.trim()
    if (!trimmed) return
    if (chapter > (maxByName.get(trimmed) ?? 0)) maxByName.set(trimmed, chapter)
    const canonical = resolveCanonicalEntityName(trimmed, aliasMap)
    if (canonical && canonical !== trimmed && chapter > (maxByName.get(canonical) ?? 0)) {
      maxByName.set(canonical, chapter)
    }
  }
  for (const edge of matrix?.edges ?? []) {
    const ch = toNonNegativeChapterInt(edge.chapter)
    if (ch <= 0 || ch > currentChapter) continue
    record(edge.a, ch)
    record(edge.b, ch)
    for (const witness of edge.witnessedBy ?? []) record(witness, ch)
  }
  return maxByName
}

function resolveLastSeenChapter(
  character: CharacterState,
  encounterMaxChapterMap: ReadonlyMap<string, number>,
  aliasMap: ReadonlyMap<string, string>,
): number {
  const rawName = character.characterName?.trim() ?? ""
  const canonical = resolveCanonicalEntityName(rawName, aliasMap)
  const fromLastSeen = toNonNegativeChapterInt(character.lastSeenChapter)
  const fromLastUpdated = toNonNegativeChapterInt(character.lastUpdatedChapter)
  const fromEncounter = Math.max(
    encounterMaxChapterMap.get(rawName) ?? 0,
    encounterMaxChapterMap.get(canonical) ?? 0,
  )
  return Math.max(fromLastSeen, fromLastUpdated, fromEncounter)
}

function isGenericLocation(location: string): boolean {
  const trimmed = location.trim()
  return trimmed.length === 0 || GENERIC_LOCATIONS.has(trimmed.toLowerCase())
}

/** 缺席怀旧权重（0-30）：30-100 章为怀旧峰值窗口（65 章满 30），超 150 章保持非零底分（>= 8）。 */
export function computeAbsenceWeight(absentChapters: number): number {
  if (absentChapters <= 0) return 0
  if (absentChapters < 10) return round2((absentChapters / 10) * 14)
  if (absentChapters < 30) return round2(14 + ((absentChapters - 10) / 20) * 14)
  if (absentChapters <= 100) return round2(30 - (Math.abs(absentChapters - 65) / 35) * 2)
  if (absentChapters <= 150) return round2(28 - ((absentChapters - 100) / 50) * 10)
  return round2(Math.max(8, 18 - ((absentChapters - 150) / 150) * 10))
}

function addEncounterStat(map: Map<string, EncounterStats>, person: string, companion: string): void {
  let stats = map.get(person)
  if (!stats) {
    stats = { encounterCount: 0, companions: new Set<string>() }
    map.set(person, stats)
  }
  stats.encounterCount += 1
  if (companion && companion !== person) stats.companions.add(companion)
}

function buildEncounterStatsMap(
  matrix: EncounterMatrixStore | undefined,
  currentChapter: number,
  aliasMap: ReadonlyMap<string, string>,
): Map<string, EncounterStats> {
  const map = new Map<string, EncounterStats>()
  for (const edge of matrix?.edges ?? []) {
    if (edge.chapter > currentChapter) continue
    const a = resolveCanonicalEntityName(edge.a ?? "", aliasMap)
    const b = resolveCanonicalEntityName(edge.b ?? "", aliasMap)
    if (!a || !b || a === b) continue
    addEncounterStat(map, a, b)
    addEncounterStat(map, b, a)
  }
  return map
}

function classifyRelationshipPoints(relText: string, withProtagonist: boolean): number {
  const trimmed = relText.trim()
  if (!trimmed) return 0
  const base = HIGH_BOND_RE.test(trimmed) ? 5 : MEDIUM_BOND_RE.test(trimmed) ? 2.5 : 1
  return withProtagonist ? base * 1.3 : base
}

function computeIntimacySummary(
  character: CharacterState,
  stats: EncounterStats | undefined,
  protagonistName: string,
): IntimacySummary {
  const encounterCount = stats?.encounterCount ?? 0
  const distinctCompanions = stats?.companions.size ?? 0
  const protagonistBonus = protagonistName && stats?.companions.has(protagonistName) ? 2 : 0
  let relPts = 0
  const scoredRels: Array<{ label: string; score: number }> = []
  for (const [target, tag] of Object.entries(character.relationships ?? {})) {
    const cleanTarget = target.trim()
    const cleanTag = typeof tag === "string" ? tag.trim() : ""
    if (!cleanTarget || !cleanTag) continue
    const pts = classifyRelationshipPoints(cleanTag, Boolean(protagonistName && cleanTarget === protagonistName))
    relPts += pts
    scoredRels.push({ label: `${cleanTarget}（${cleanTag}）`, score: pts })
  }
  scoredRels.sort((a, b) => b.score - a.score || a.label.localeCompare(b.label))
  const total = Math.min(10, encounterCount * 2) + Math.min(8, distinctCompanions * 2) + protagonistBonus + Math.min(12, relPts)
  return {
    weight: round2(Math.min(30, total)),
    encounterCount,
    distinctCompanions,
    keyRelationships: scoredRels.slice(0, 3).map((item) => item.label),
  }
}

function matchesEntityReference(name: string, related: readonly string[], freeTextFields: readonly string[]): boolean {
  if (related.some((entry) => entry.trim() === name)) return true
  return name.length >= 2 && freeTextFields.some((field) => typeof field === "string" && field.includes(name))
}

function collectActiveForeshadowingsForCharacter(
  characterName: string,
  foreshadowing: ForeshadowingStore | undefined,
): { refs: CastCallbackForeshadowingRef[]; weight: number } {
  const refs: CastCallbackForeshadowingRef[] = []
  let weight = 0
  for (const item of foreshadowing?.items ?? []) {
    if (item.status !== "planted" && item.status !== "advanced") continue
    if (!matchesEntityReference(characterName, item.relatedCharacters ?? [], [item.name, item.description, item.notes])) continue
    refs.push({ id: item.id, name: item.name, status: item.status, plantedChapter: item.plantedChapter })
    weight += item.status === "advanced" ? 10 : 9
  }
  return { refs, weight }
}

function collectActiveSubplotsForCharacter(
  characterName: string,
  subplots: SubplotBoardStore | undefined,
): { refs: CastCallbackSubplotRef[]; weight: number } {
  const refs: CastCallbackSubplotRef[] = []
  let weight = 0
  for (const item of subplots?.items ?? []) {
    if ((item.status !== "active" && item.status !== "paused") || item.abandoned === true) continue
    if (!matchesEntityReference(characterName, item.relatedCharacters ?? [], [item.title, item.summary, item.notes])) continue
    refs.push({ id: item.id, title: item.title, status: item.status, startChapter: item.startChapter })
    weight += item.status === "active" ? 10 : 9
  }
  return { refs, weight }
}

function collectUnresolvedHooks(
  characterName: string,
  foreshadowing: ForeshadowingStore | undefined,
  subplots: SubplotBoardStore | undefined,
): UnresolvedHooksSummary {
  const f = collectActiveForeshadowingsForCharacter(characterName, foreshadowing)
  const s = collectActiveSubplotsForCharacter(characterName, subplots)
  return { foreshadowings: f.refs, subplots: s.refs, weight: round2(Math.min(35, f.weight + s.weight)) }
}

function appendChapterCorpus(chapter: OutlineModelChapter, texts: string[], tokens: Set<string>): void {
  texts.push(chapter.title, chapter.arc, chapter.pov, chapter.prose.goal, chapter.prose.emotion, ...chapter.prose.scenes, ...chapter.constraints)
  for (const token of [...chapter.entities, ...chapter.foreshadow.plant, ...chapter.foreshadow.payoff]) {
    const trimmed = token.trim()
    if (trimmed) tokens.add(trimmed)
  }
  if (chapter.literaryContract) {
    texts.push(chapter.literaryContract.conflict, chapter.literaryContract.hook, chapter.literaryContract.thrillBeat ?? "", chapter.literaryContract.payoff ?? "")
  }
}

function collectVolumeCorpus(volume: OutlineModelVolume, chapters: readonly OutlineModelChapter[]): { texts: string[]; tokens: Set<string> } {
  const texts: string[] = [volume.title, volume.arc, volume.peakClimaxEvent ?? "", ...(volume.arcs ?? []).map((a) => a.arc)]
  const tokens = new Set<string>()
  for (const ch of chapters) appendChapterCorpus(ch, texts, tokens)
  return { texts, tokens }
}

function matchesVolumeHeader(volume: OutlineModelVolume, needleLower: string): boolean {
  const fields = [volume.title, volume.arc, volume.peakClimaxEvent ?? "", ...(volume.arcs ?? []).map((a) => a.arc)]
  return fields.some((f) => f.toLowerCase().includes(needleLower))
}

function matchVolumesByString(
  volumes: readonly OutlineModelVolume[],
  rawQuery: string,
): { label: string; texts: string[]; tokens: Set<string> } | null {
  const needleLower = rawQuery.toLowerCase()
  const texts: string[] = []
  const tokens = new Set<string>()
  let label: string | null = null
  for (const volume of volumes) {
    const matchedAll = matchesVolumeHeader(volume, needleLower)
    const chapters = matchedAll
      ? volume.chapters
      : volume.chapters.filter((ch) => [ch.title, ch.arc, ch.prose.goal].some((f) => f.toLowerCase().includes(needleLower)))
    if (!matchedAll && chapters.length === 0) continue
    label ??= matchedAll ? volume.title.trim() || `第${volume.number}卷` : rawQuery
    const corpus = collectVolumeCorpus(volume, chapters)
    texts.push(...corpus.texts)
    for (const token of corpus.tokens) tokens.add(token)
  }
  return label ? { label, texts, tokens } : null
}

function resolveTargetPeakContext(
  targetPeak: string | number | undefined,
  outlineModel: OutlineModel | null | undefined,
): TargetPeakContext | null {
  if (targetPeak === undefined || targetPeak === null) return null
  const rawQuery = String(targetPeak).trim()
  if (!rawQuery) return null
  const volumes = outlineModel?.volumes ?? []
  if (volumes.length > 0) {
    const numeric = typeof targetPeak === "number" ? targetPeak : Number(VOLUME_NUMBER_QUERY_RE.exec(rawQuery)?.[1])
    if (Number.isInteger(numeric) && numeric > 0) {
      const vol = volumes.find((v) => v.number === numeric)
      if (vol) {
        const corpus = collectVolumeCorpus(vol, vol.chapters)
        return { label: vol.title.trim() || `第${vol.number}卷`, text: `${rawQuery}\n${corpus.texts.join("\n")}`, tokens: corpus.tokens }
      }
    }
    const matched = matchVolumesByString(volumes, rawQuery)
    if (matched) return { label: matched.label, text: `${rawQuery}\n${matched.texts.join("\n")}`, tokens: matched.tokens }
  }
  return { label: rawQuery, text: rawQuery, tokens: new Set<string>([rawQuery]) }
}

function matchesPeakCorpus(term: string, ctx: TargetPeakContext): boolean {
  const trimmed = term.trim()
  return Boolean(trimmed) && (ctx.tokens.has(trimmed) || (trimmed.length >= 2 && ctx.text.includes(trimmed)))
}

function computeTargetPeakRelevance(
  characterName: string,
  location: string,
  hooks: UnresolvedHooksSummary,
  peakCtx: TargetPeakContext | null,
): { weight: number; matches: string[] } {
  if (!peakCtx) return { weight: 0, matches: [] }
  let weight = 0
  const matches: string[] = []
  if (matchesPeakCorpus(characterName, peakCtx)) {
    weight += 12
    matches.push(`角色「${characterName}」出现在目标高潮「${peakCtx.label}」大纲`)
  }
  if (!isGenericLocation(location) && matchesPeakCorpus(location, peakCtx)) {
    weight += 7
    matches.push(`旧地「${location.trim()}」关联目标高潮「${peakCtx.label}」`)
  }
  let hookBonus = 0
  for (const item of [
    ...hooks.foreshadowings.map((f) => ({ id: f.id, title: f.name, kind: "伏笔" })),
    ...hooks.subplots.map((s) => ({ id: s.id, title: s.title, kind: "支线" })),
  ]) {
    if (matchesPeakCorpus(item.id, peakCtx) || matchesPeakCorpus(item.title, peakCtx)) {
      hookBonus += hookBonus === 0 ? 8 : 3
      matches.push(`${item.kind}「${item.title}」命中目标高潮「${peakCtx.label}」`)
    }
  }
  return { weight: round2(Math.min(25, weight + hookBonus)), matches }
}

function buildCausalBridge(params: {
  characterName: string
  lastSeenChapter: number
  absentChapters: number
  location: string
  keyRelationships: readonly string[]
  hooks: UnresolvedHooksSummary
  peakLabel: string | null
  peakWeight: number
}): string {
  const locClause = !isGenericLocation(params.location) ? `，最后已知位于「${params.location.trim()}」` : ""
  const relClause = params.keyRelationships.length > 0 ? `，关键羁绊为${params.keyRelationships[0]}` : ""
  const parts = [`「${params.characterName}」已缺席 ${params.absentChapters} 章（上次出场第 ${params.lastSeenChapter} 章${locClause}）${relClause}`]
  const hookClauses: string[] = []
  if (params.hooks.foreshadowings.length > 0) hookClauses.push(`未回收伏笔「${params.hooks.foreshadowings[0]!.name}」`)
  if (params.hooks.subplots.length > 0) hookClauses.push(`未完结支线「${params.hooks.subplots[0]!.title}」`)
  if (hookClauses.length > 0) parts.push(`可借${hookClauses.join("与")}作为因果抓手自然回归`)
  else if (!isGenericLocation(params.location)) parts.push(`可通过「${params.location.trim()}」旧地传闻或故人求助切回主线`)
  else parts.push("可通过故人讯息或旧线索重新切入当前主线")
  if (params.peakWeight > 0 && params.peakLabel) parts.push(`并顺势服务目标高潮「${params.peakLabel}」的跨峰兑现`)
  return `${parts.join("；")}。`
}

function resolveVolumeSpan(vol: OutlineModelVolume): VolumeSpanEntry {
  if (vol.chapters.length === 0) return { vol, start: null, end: null }
  let start = Number.POSITIVE_INFINITY
  let end = Number.NEGATIVE_INFINITY
  for (const ch of vol.chapters) {
    if (ch.chapter < start) start = ch.chapter
    if (ch.chapter > end) end = ch.chapter
  }
  return { vol, start, end }
}

function buildPeakTransitionFromBoundary(vol: OutlineModelVolume, nextStartChapter: number, currentChapter: number): PeakTransitionHint {
  const chaptersToNextVolume = nextStartChapter - currentChapter
  return {
    peakTransitionUpcoming: chaptersToNextVolume >= 1 && chaptersToNextVolume <= PEAK_TRANSITION_WINDOW_CHAPTERS,
    chaptersToNextVolume,
    nextVolumeNumber: vol.number,
    nextVolumeTitle: vol.title.trim() || `第${vol.number}卷`,
    nextVolumeStartChapter: nextStartChapter,
  }
}

function computePeakTransitionHint(currentChapter: number, outlineModel: OutlineModel | null | undefined): PeakTransitionHint {
  const empty: PeakTransitionHint = {
    peakTransitionUpcoming: false,
    chaptersToNextVolume: null,
    nextVolumeNumber: null,
    nextVolumeTitle: null,
    nextVolumeStartChapter: null,
  }
  const volumes = outlineModel?.volumes
  if (!Array.isArray(volumes) || volumes.length === 0) return empty
  const spans = [...volumes].sort((a, b) => a.number - b.number).map(resolveVolumeSpan)
  const upcoming = spans
    .filter((entry): entry is VolumeSpanEntry & { start: number } => entry.start !== null && entry.start > currentChapter)
    .sort((a, b) => a.start - b.start)[0]
  if (upcoming) return buildPeakTransitionFromBoundary(upcoming.vol, upcoming.start, currentChapter)
  for (let i = 0; i < spans.length - 1; i += 1) {
    const curr = spans[i]!
    if (curr.start !== null && curr.end !== null && currentChapter >= curr.start && currentChapter <= curr.end) {
      return buildPeakTransitionFromBoundary(spans[i + 1]!.vol, curr.end + 1, currentChapter)
    }
  }
  return empty
}

function collectLocationDirectHooks(location: string, foreshadowing?: ForeshadowingStore, subplots?: SubplotBoardStore): string[] {
  if (location.length < 2) return []
  const titles: string[] = []
  for (const item of foreshadowing?.items ?? []) {
    if ((item.status === "planted" || item.status === "advanced")
      && [item.name, item.description, item.notes].some((f) => typeof f === "string" && f.includes(location))) {
      titles.push(item.name)
    }
  }
  for (const item of subplots?.items ?? []) {
    if ((item.status === "active" || item.status === "paused") && item.abandoned !== true
      && [item.title, item.summary, item.notes].some((f) => typeof f === "string" && f.includes(location))) {
      titles.push(item.title)
    }
  }
  return titles
}

function collectLatestVisitByLocation(
  allCharacters: readonly CharacterState[],
  encounterMaxChapterMap: ReadonlyMap<string, number>,
  aliasMap: ReadonlyMap<string, string>,
): Map<string, number> {
  const map = new Map<string, number>()
  for (const character of allCharacters) {
    const loc = character.currentLocation?.trim() ?? ""
    if (isGenericLocation(loc)) continue
    const seen = resolveLastSeenChapter(character, encounterMaxChapterMap, aliasMap)
    if (seen > (map.get(loc) ?? -1)) map.set(loc, seen)
  }
  return map
}

function groupDormantByLocation(
  dormantSuggestions: readonly CastCallbackSuggestion[],
): Map<string, { residents: Set<string>; hooks: Set<string> }> {
  const grouped = new Map<string, { residents: Set<string>; hooks: Set<string> }>()
  for (const suggestion of dormantSuggestions) {
    const loc = suggestion.currentLocation.trim()
    if (isGenericLocation(loc)) continue
    let entry = grouped.get(loc)
    if (!entry) {
      entry = { residents: new Set<string>(), hooks: new Set<string>() }
      grouped.set(loc, entry)
    }
    entry.residents.add(suggestion.characterName)
    for (const f of suggestion.unresolvedForeshadowings) entry.hooks.add(f.name)
    for (const s of suggestion.unresolvedSubplots) entry.hooks.add(s.title)
  }
  return grouped
}

function buildLocationCallbacks(params: {
  currentChapter: number
  minAbsenceChapters: number
  allCharacters: readonly CharacterState[]
  dormantSuggestions: readonly CastCallbackSuggestion[]
  encounterMaxChapterMap: ReadonlyMap<string, number>
  aliasMap: ReadonlyMap<string, string>
  foreshadowing?: ForeshadowingStore
  subplots?: SubplotBoardStore
  peakCtx: TargetPeakContext | null
}): LocationCallbackSuggestion[] {
  const latestVisitByLocation = collectLatestVisitByLocation(
    params.allCharacters,
    params.encounterMaxChapterMap,
    params.aliasMap,
  )
  const grouped = groupDormantByLocation(params.dormantSuggestions)
  const candidates: LocationCallbackSuggestion[] = []
  for (const [location, entry] of grouped.entries()) {
    const lastVisitedChapter = latestVisitByLocation.get(location) ?? 0
    const absentChapters = params.currentChapter - lastVisitedChapter
    if (absentChapters < params.minAbsenceChapters) continue
    for (const h of collectLocationDirectHooks(location, params.foreshadowing, params.subplots)) entry.hooks.add(h)
    const residentCharacters = [...entry.residents].sort((a, b) => a.localeCompare(b))
    const unresolvedHooks = [...entry.hooks].sort((a, b) => a.localeCompare(b))
    const targetPeakRelevant = params.peakCtx !== null && matchesPeakCorpus(location, params.peakCtx)
    const score = round2(
      computeAbsenceWeight(absentChapters) + Math.min(20, residentCharacters.length * 8)
        + Math.min(30, unresolvedHooks.length * 10) + (targetPeakRelevant ? 15 : 0),
    )
    const hookSuffix = unresolvedHooks.length > 0 ? `，可一并推进「${unresolvedHooks[0]}」` : ""
    candidates.push({
      location,
      lastVisitedChapter,
      absentChapters,
      score,
      residentCharacters,
      unresolvedHooks,
      targetPeakRelevant,
      suggestedRevisitHook: `旧地「${location}」已阔别 ${absentChapters} 章，滞留故人：${residentCharacters.join("、")}${hookSuffix}。`,
    })
  }
  candidates.sort((a, b) => b.score - a.score || b.unresolvedHooks.length - a.unresolvedHooks.length || b.absentChapters - a.absentChapters || a.location.localeCompare(b.location))
  return candidates.slice(0, MAX_LOCATION_CALLBACKS)
}

function scoreDormantCharacter(character: CharacterState, ctx: CharacterScoringContext): CastCallbackSuggestion | null {
  const name = character.characterName?.trim() ?? ""
  const canonicalName = resolveCanonicalEntityName(name, ctx.aliasMap)
  if (!name || name === ctx.protagonistName || canonicalName === ctx.protagonistName || !isCharacterAliveForCallback(character)) return null
  const lastSeenChapter = resolveLastSeenChapter(character, ctx.encounterMaxChapterMap, ctx.aliasMap)
  const absentChapters = ctx.currentChapter - lastSeenChapter
  if (absentChapters < ctx.minAbsenceChapters) return null
  const absenceWeight = computeAbsenceWeight(absentChapters)
  const intimacy = computeIntimacySummary(
    character,
    ctx.encounterStatsMap.get(canonicalName) ?? ctx.encounterStatsMap.get(name),
    ctx.protagonistName,
  )
  const hooks = collectUnresolvedHooks(name, ctx.foreshadowing, ctx.subplots)
  const location = character.currentLocation?.trim() ?? ""
  const peakRel = computeTargetPeakRelevance(name, location, hooks, ctx.peakCtx)
  return {
    characterName: name,
    lastSeenChapter,
    absentChapters,
    currentLocation: location,
    status: character.status?.trim() ?? "",
    score: round2(absenceWeight + intimacy.weight + hooks.weight + peakRel.weight),
    scoreBreakdown: { absenceWeight, intimacyWeight: intimacy.weight, unresolvedHookWeight: hooks.weight, targetPeakRelevanceWeight: peakRel.weight },
    encounterCount: intimacy.encounterCount,
    distinctCompanions: intimacy.distinctCompanions,
    keyRelationships: intimacy.keyRelationships,
    unresolvedForeshadowings: hooks.foreshadowings,
    unresolvedSubplots: hooks.subplots,
    targetPeakMatches: peakRel.matches,
    suggestedCausalBridge: buildCausalBridge({
      characterName: name, lastSeenChapter, absentChapters, location,
      keyRelationships: intimacy.keyRelationships, hooks, peakLabel: ctx.peakCtx?.label ?? null, peakWeight: peakRel.weight,
    }),
  }
}

function compareSuggestions(a: CastCallbackSuggestion, b: CastCallbackSuggestion): number {
  return (
    b.score - a.score
    || b.scoreBreakdown.unresolvedHookWeight - a.scoreBreakdown.unresolvedHookWeight
    || b.scoreBreakdown.targetPeakRelevanceWeight - a.scoreBreakdown.targetPeakRelevanceWeight
    || b.scoreBreakdown.intimacyWeight - a.scoreBreakdown.intimacyWeight
    || b.absentChapters - a.absentChapters
    || a.characterName.localeCompare(b.characterName)
  )
}

/** 纯函数冷资产回调评分引擎（零 IO、零 LLM）。 */
export function suggestCastCallbacks(input: SuggestCastCallbacksInput): CastCallbackResult {
  const currentChapter = clampInt(input.currentChapter, 1, 1, 100_000)
  const minAbsenceChapters = clampInt(input.minAbsenceChapters, DEFAULT_MIN_ABSENCE_CHAPTERS, 1, 10_000)
  const maxSuggestions = clampInt(input.maxSuggestions, DEFAULT_MAX_CALLBACK_SUGGESTIONS, MIN_CALLBACK_SUGGESTIONS, MAX_CALLBACK_SUGGESTIONS)
  const allCharacters = input.characters?.characters ?? []
  const aliasMap = buildAliasToCanonicalMap(input.entityAliases)
  const protagonistName = resolveCanonicalEntityName(input.protagonistName ?? "", aliasMap)
  const encounterMaxChapterMap = buildEncounterMaxChapterMap(input.encounterMatrix, currentChapter, aliasMap)
  const peakCtx = resolveTargetPeakContext(input.targetPeak, input.outlineModel)
  const scoringCtx: CharacterScoringContext = {
    currentChapter,
    minAbsenceChapters,
    protagonistName,
    encounterStatsMap: buildEncounterStatsMap(input.encounterMatrix, currentChapter, aliasMap),
    encounterMaxChapterMap,
    aliasMap,
    foreshadowing: input.foreshadowing,
    subplots: input.subplots,
    peakCtx,
  }
  const allDormantScored: CastCallbackSuggestion[] = []
  for (const character of allCharacters) {
    const scored = scoreDormantCharacter(character, scoringCtx)
    if (scored) allDormantScored.push(scored)
  }
  allDormantScored.sort(compareSuggestions)
  return {
    currentChapter,
    minAbsenceChapters,
    maxSuggestions,
    targetPeakLabel: peakCtx?.label ?? null,
    ...computePeakTransitionHint(currentChapter, input.outlineModel),
    suggestions: allDormantScored.slice(0, maxSuggestions),
    locationCallbacks: buildLocationCallbacks({
      currentChapter, minAbsenceChapters, allCharacters, dormantSuggestions: allDormantScored,
      encounterMaxChapterMap, aliasMap,
      foreshadowing: input.foreshadowing, subplots: input.subplots, peakCtx,
    }),
    degradedSources: [],
  }
}

async function loadSourceFailSoft<T>(
  sourceName: string,
  projectPath: string,
  loader: () => Promise<T>,
  fallback: T,
  degradedSources: string[],
): Promise<T> {
  try {
    return await loader()
  } catch (err) {
    if (!isFileNotFoundError(err)) {
      degradedSources.push(sourceName)
      logger.warn("cast-callback-scheduler", `failed to load ${sourceName}, degrading to fallback`, { projectPath, error: toErrorMessage(err) })
    }
    return fallback
  }
}

/** 项目级冷资产回调调度入口（严格只读、零 LLM）：并发加载 5 份投影并 fail-soft 降级。 */
export async function suggestProjectCastCallbacks(
  projectPath: string,
  options: SuggestProjectCastCallbacksOptions,
  deps: SuggestProjectCastCallbacksDeps = {},
): Promise<CastCallbackResult> {
  const degradedSources: string[] = []
  const loadChars = deps.loadCharacterStates ?? loadCharacterStates
  const loadEncounters = deps.loadEncounterMatrix ?? loadEncounterMatrix
  const loadAliases = deps.loadEntityAliases ?? loadEntityAliases
  const loadForeshadowing = deps.loadForeshadowingTracker ?? loadForeshadowingTracker
  const loadSubplots = deps.loadSubplotBoard ?? loadSubplotBoard
  const loadOutline = deps.loadOutlineModel ?? loadOutlineModel

  const [characters, encounterMatrix, entityAliasStore, foreshadowing, subplots, outlineResult] = await Promise.all([
    loadSourceFailSoft("character-states", projectPath, () => loadChars(projectPath), createEmptyCharacterStateStore(), degradedSources),
    loadSourceFailSoft("encounter-matrix", projectPath, () => loadEncounters(projectPath), createEmptyEncounterMatrixStore(), degradedSources),
    loadSourceFailSoft("entity-aliases", projectPath, () => loadAliases(projectPath), createEmptyEntityAliasStore(), degradedSources),
    loadSourceFailSoft("foreshadowing-tracker", projectPath, () => loadForeshadowing(projectPath), createEmptyForeshadowingStore(), degradedSources),
    loadSourceFailSoft("subplot-board", projectPath, () => loadSubplots(projectPath), createEmptySubplotBoardStore(), degradedSources),
    loadSourceFailSoft<OutlineModelLoadResult>("outline-model", projectPath, () => loadOutline(projectPath), { model: null, migratedFrom: null }, degradedSources),
  ])
  if (outlineResult.error) {
    degradedSources.push("outline-model")
    logger.warn("cast-callback-scheduler", "outline-model unavailable, degrading to null", { projectPath, error: outlineResult.error })
  }
  return {
    ...suggestCastCallbacks({
      ...options,
      characters,
      encounterMatrix,
      entityAliases: entityAliasStore.aliases,
      foreshadowing,
      subplots,
      outlineModel: outlineResult.model,
    }),
    degradedSources,
  }
}

/** 将冷资产回调调度结果渲染为精简上下文文本（供写作/规划面板复用）。 */
export function castCallbacksToContextText(result: CastCallbackResult): string {
  if (result.suggestions.length === 0 && result.locationCallbacks.length === 0) return ""
  const lines: string[] = [`【冷资产回调建议（第 ${result.currentChapter} 章）】`]
  if (result.peakTransitionUpcoming && result.nextVolumeTitle && result.chaptersToNextVolume !== null) {
    lines.push(`提示：距离下一卷/高潮「${result.nextVolumeTitle}」仅剩 ${result.chaptersToNextVolume} 章，建议优先回收旧人旧地。`)
  }
  for (const s of result.suggestions) lines.push(`- [角色 ${s.score}分] ${s.suggestedCausalBridge}`)
  for (const loc of result.locationCallbacks) lines.push(`- [旧地 ${loc.score}分] ${loc.suggestedRevisitHook}`)
  return lines.join("\n")
}
