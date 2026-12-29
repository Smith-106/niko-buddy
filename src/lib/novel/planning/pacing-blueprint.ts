// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * pacing-blueprint.ts — 商业网文节奏蓝图与宏观节拍六大熔断器（Issue #102）。
 *
 * 单一写者真源：`.novel/pacing-blueprint.json`。
 * 零 LLM 确定性评估六大商业网文节奏熔断器（FUSE-01..FUSE-06）及卷末前瞻探路信号：
 *   - FUSE-01：卷内高潮/峰段篇幅超预算（默认 +15%）
 *   - FUSE-02：连续 3 章零七维不可逆实质增量（防注水硬熔断）
 *   - FUSE-03：连续憋屈/压抑章数超限（默认 > 2.5 章无释放/高潮）
 *   - FUSE-04：动作/燃斗间隔超限（默认 > 20 章）
 *   - FUSE-05：单卷核心 Boss / 巨神遭遇配额超限（默认 > 2）
 *   - FUSE-06：按章均字数 × 规划总章数外推的全书总字数越界（默认 100 万–200 万字）
 */

import { readFile } from "@/commands/fs"
import { parseFrontmatter } from "@/lib/frontmatter"
import { logger, toErrorMessage } from "@/lib/utils"
import { withProjectLock } from "../novel-locks"
import { createAtomicJsonStore } from "../projection-store"
import { discoverProjectChapterFiles } from "./chapter-dir-discovery"

const PACING_BLUEPRINT_SCHEMA_VERSION = 1 as const
const DEFAULT_TOTAL_TARGET_WORD_RANGE: readonly [number, number] = [1_000_000, 2_000_000]
const DEFAULT_MAX_PEAK_OVERSHOOT_RATIO = 0.15
const DEFAULT_MAX_ZERO_DELTA_STREAK = 3
const DEFAULT_MAX_CONSECUTIVE_SUPPRESSION = 2.5
const DEFAULT_FIGHT_CADENCE_INTERVAL = 20
const DEFAULT_PRE_VOLUME_END_LOOKAHEAD = 12
const DEFAULT_MAX_BOSS_ENCOUNTERS_PER_VOLUME = 2

const PACING_DELTA_DIMENSIONS = [
  "cultivation", "wealth", "authority", "trump_card", "foreshadow", "faction", "crisis",
] as const
export type PacingDeltaDimension = (typeof PACING_DELTA_DIMENSIONS)[number]

const CHAPTER_PACING_TONES = ["suppress", "neutral", "release", "climax"] as const
export type ChapterPacingTone = (typeof CHAPTER_PACING_TONES)[number]

export type PacingFuseId = "FUSE-01" | "FUSE-02" | "FUSE-03" | "FUSE-04" | "FUSE-05" | "FUSE-06"
export type PacingFuseSeverity = "P0" | "P1"
export type PacingTrafficLight = "green" | "yellow" | "red"

export interface VolumePeakPlan {
  peakId: string
  title?: string
  startChapter: number
  plannedChapters: number
  /** 可选：该峰段实际收束章号（填报后用于区分历史已完成峰段与进行中峰段）。 */
  actualEndChapter?: number
}

export interface VolumePacingBudget {
  id?: string
  volumeNumber: number
  title?: string
  startChapter: number
  plannedEndChapter: number
  targetWordCount?: number
  maxBossEncounters?: number
  peaks?: VolumePeakPlan[]
}

export type VolumePacingBudgetPatch = Partial<Omit<VolumePacingBudget, "peaks">> &
  ({ volumeNumber: number } | { id: string }) & {
    peaks?: Array<Partial<VolumePeakPlan> & { peakId: string }>
  }

export interface ChapterDeltaTelemetry {
  chapterNumber: number
  wordCount?: number
  tone?: ChapterPacingTone
  hasActionFight?: boolean
  isBossEncounter?: boolean
  deltaDimensions?: PacingDeltaDimension[]
}

export interface PacingBlueprintStore {
  schemaVersion: 1
  totalTargetWordRange: [number, number]
  plannedTotalChapters?: number
  maxPeakOvershootRatio: number
  maxZeroDeltaStreak: number
  maxConsecutiveSuppression: number
  fightCadenceInterval: number
  preVolumeEndLookaheadChapters: number
  volumes: VolumePacingBudget[]
  chapterTelemetry: Record<string, ChapterDeltaTelemetry>
  updatedAt: string
}

export type PacingBlueprintPatch = Partial<
  Omit<PacingBlueprintStore, "schemaVersion" | "updatedAt" | "volumes">
> & {
  volumes?: Array<VolumePacingBudget | VolumePacingBudgetPatch>
}
export interface UpsertPacingBlueprintOptions { merge?: boolean }
export interface AuditProjectPacingCadenceOptions {
  chapterNumber?: number
  volumeNumber?: number
  scanChapterWords?: boolean
  /** 可选：调用方已读取的蓝图实例，传入后避免重复读盘 `.novel/pacing-blueprint.json`。 */
  blueprint?: PacingBlueprintStore
}

export interface EvaluatePacingCadenceInput {
  chapterNumber: number
  blueprint: PacingBlueprintStore
  observedChapterWordCounts?: Record<number, number>
  observedChapterCount?: number
  volumeNumber?: number
}

export interface PacingFuseResult {
  id: PacingFuseId
  name: string
  severity: PacingFuseSeverity
  tripped: boolean
  metricValue: number | null
  thresholdValue: number | [number, number] | null
  detail: string
  recommendation?: string
}

export interface NextVolumeExplorationTrigger {
  triggered: boolean
  currentVolume: number | null
  chaptersRemaining: number | null
  recommendation: string
}

export interface PacingCadenceMetrics {
  currentVolumeNumber: number | null
  observedChapterCount: number
  averageChapterWords: number | null
  projectedTotalWords: number | null
  zeroDeltaStreak: number
  consecutiveSuppression: number
  chaptersSinceLastFight: number | null
  currentVolumeBossCount: number
  activePeakOvershootRatio: number | null
}

export interface PacingCadenceReport {
  chapterNumber: number
  status: PacingTrafficLight
  fuses: PacingFuseResult[]
  trippedFuses: PacingFuseResult[]
  nextVolumeExplorationTrigger: NextVolumeExplorationTrigger
  metrics: PacingCadenceMetrics
  warnings: string[]
}

const VALID_DELTA_SET = new Set<string>(PACING_DELTA_DIMENSIONS)
const VALID_TONE_SET = new Set<string>(CHAPTER_PACING_TONES)

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function readPositiveNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback
}

function readNonNegativeNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback
}

function readOptionalPositiveInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined
  const n = Math.floor(value)
  return n > 0 ? n : undefined
}

function readOptionalNonNegativeInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined
  const n = Math.floor(value)
  return n >= 0 ? n : undefined
}

function readOptionalTrimmedString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined
}

function normalizeWordRange(raw: unknown): [number, number] {
  if (!Array.isArray(raw) || raw.length < 2) {
    return [DEFAULT_TOTAL_TARGET_WORD_RANGE[0], DEFAULT_TOTAL_TARGET_WORD_RANGE[1]]
  }
  const low = readPositiveNumber(raw[0], DEFAULT_TOTAL_TARGET_WORD_RANGE[0])
  const high = readPositiveNumber(raw[1], DEFAULT_TOTAL_TARGET_WORD_RANGE[1])
  return low <= high ? [Math.round(low), Math.round(high)] : [Math.round(high), Math.round(low)]
}

function normalizePeaks(raw: unknown): VolumePeakPlan[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: VolumePeakPlan[] = []
  for (const item of raw) {
    if (!isPlainRecord(item)) continue
    const peakId = readOptionalTrimmedString(item.peakId)
    const startChapter = readOptionalPositiveInt(item.startChapter)
    const plannedChapters = readOptionalPositiveInt(item.plannedChapters)
    if (!peakId || !startChapter || !plannedChapters) continue
    const title = readOptionalTrimmedString(item.title)
    const actualEndChapter = readOptionalPositiveInt(item.actualEndChapter)
    out.push({
      peakId,
      ...(title ? { title } : {}),
      startChapter,
      plannedChapters,
      ...(actualEndChapter ? { actualEndChapter } : {}),
    })
  }
  return out.sort((a, b) => a.startChapter - b.startChapter)
}

function normalizeVolumes(raw: unknown): VolumePacingBudget[] {
  if (!Array.isArray(raw)) return []
  const byVol = new Map<number, VolumePacingBudget>()
  for (const item of raw) {
    if (!isPlainRecord(item)) continue
    const volumeNumber = readOptionalPositiveInt(item.volumeNumber)
    const startChapter = readOptionalPositiveInt(item.startChapter)
    const plannedEndChapter = readOptionalPositiveInt(item.plannedEndChapter)
    if (!volumeNumber || !startChapter || !plannedEndChapter) continue
    const id = readOptionalTrimmedString(item.id)
    const title = readOptionalTrimmedString(item.title)
    const targetWordCount = readOptionalPositiveInt(item.targetWordCount)
    const maxBossEncounters = readOptionalNonNegativeInt(item.maxBossEncounters)
    const peaks = normalizePeaks(item.peaks)
    byVol.set(volumeNumber, {
      ...(id ? { id } : {}),
      volumeNumber,
      ...(title ? { title } : {}),
      startChapter,
      plannedEndChapter: Math.max(startChapter, plannedEndChapter),
      ...(targetWordCount ? { targetWordCount } : {}),
      ...(maxBossEncounters !== undefined ? { maxBossEncounters } : {}),
      ...(peaks ? { peaks } : {}),
    })
  }
  return [...byVol.values()].sort((a, b) => a.volumeNumber - b.volumeNumber)
}

function normalizeDeltaDimensions(raw: unknown): PacingDeltaDimension[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const seen = new Set<PacingDeltaDimension>()
  const out: PacingDeltaDimension[] = []
  for (const item of raw) {
    if (typeof item !== "string" || !VALID_DELTA_SET.has(item)) continue
    const dim = item as PacingDeltaDimension
    if (!seen.has(dim)) {
      seen.add(dim)
      out.push(dim)
    }
  }
  return out
}

function normalizeTelemetryEntry(fallbackKey: string, raw: unknown): ChapterDeltaTelemetry | null {
  if (!isPlainRecord(raw)) return null
  const keyNum = Number.parseInt(fallbackKey, 10)
  const chapterNumber =
    readOptionalPositiveInt(raw.chapterNumber) ?? (Number.isFinite(keyNum) && keyNum > 0 ? keyNum : undefined)
  if (!chapterNumber) return null
  const wordCount = readOptionalPositiveInt(raw.wordCount)
  const tone = typeof raw.tone === "string" && VALID_TONE_SET.has(raw.tone) ? (raw.tone as ChapterPacingTone) : undefined
  const deltaDimensions = normalizeDeltaDimensions(raw.deltaDimensions)
  return {
    chapterNumber,
    ...(wordCount !== undefined ? { wordCount } : {}),
    ...(tone ? { tone } : {}),
    ...(typeof raw.hasActionFight === "boolean" ? { hasActionFight: raw.hasActionFight } : {}),
    ...(typeof raw.isBossEncounter === "boolean" ? { isBossEncounter: raw.isBossEncounter } : {}),
    ...(deltaDimensions !== undefined ? { deltaDimensions } : {}),
  }
}

function normalizeChapterTelemetry(raw: unknown): Record<string, ChapterDeltaTelemetry> {
  if (!isPlainRecord(raw)) return {}
  const out: Record<string, ChapterDeltaTelemetry> = {}
  for (const [key, value] of Object.entries(raw)) {
    const entry = normalizeTelemetryEntry(key, value)
    if (entry) out[String(entry.chapterNumber)] = entry
  }
  return out
}

/** 创建空的节奏蓝图默认存储（纯函数，不隐式读取系统时钟）。 */
export function createEmptyPacingBlueprintStore(now = ""): PacingBlueprintStore {
  return {
    schemaVersion: PACING_BLUEPRINT_SCHEMA_VERSION,
    totalTargetWordRange: [DEFAULT_TOTAL_TARGET_WORD_RANGE[0], DEFAULT_TOTAL_TARGET_WORD_RANGE[1]],
    maxPeakOvershootRatio: DEFAULT_MAX_PEAK_OVERSHOOT_RATIO,
    maxZeroDeltaStreak: DEFAULT_MAX_ZERO_DELTA_STREAK,
    maxConsecutiveSuppression: DEFAULT_MAX_CONSECUTIVE_SUPPRESSION,
    fightCadenceInterval: DEFAULT_FIGHT_CADENCE_INTERVAL,
    preVolumeEndLookaheadChapters: DEFAULT_PRE_VOLUME_END_LOOKAHEAD,
    volumes: [],
    chapterTelemetry: {},
    updatedAt: now,
  }
}

/** 规范化任意外部/落盘对象为合法的 `PacingBlueprintStore`。 */
function normalizePacingBlueprintStore(raw: unknown): PacingBlueprintStore {
  if (!isPlainRecord(raw)) return createEmptyPacingBlueprintStore()
  const plannedTotalChapters = readOptionalPositiveInt(raw.plannedTotalChapters)
  return {
    schemaVersion: PACING_BLUEPRINT_SCHEMA_VERSION,
    totalTargetWordRange: normalizeWordRange(raw.totalTargetWordRange),
    ...(plannedTotalChapters !== undefined ? { plannedTotalChapters } : {}),
    maxPeakOvershootRatio: readNonNegativeNumber(raw.maxPeakOvershootRatio, DEFAULT_MAX_PEAK_OVERSHOOT_RATIO),
    maxZeroDeltaStreak: Math.max(1, Math.floor(readPositiveNumber(raw.maxZeroDeltaStreak, DEFAULT_MAX_ZERO_DELTA_STREAK))),
    maxConsecutiveSuppression: readPositiveNumber(raw.maxConsecutiveSuppression, DEFAULT_MAX_CONSECUTIVE_SUPPRESSION),
    fightCadenceInterval: Math.max(1, Math.floor(readPositiveNumber(raw.fightCadenceInterval, DEFAULT_FIGHT_CADENCE_INTERVAL))),
    preVolumeEndLookaheadChapters: Math.max(
      0,
      Math.floor(readNonNegativeNumber(raw.preVolumeEndLookaheadChapters, DEFAULT_PRE_VOLUME_END_LOOKAHEAD)),
    ),
    volumes: normalizeVolumes(raw.volumes),
    chapterTelemetry: normalizeChapterTelemetry(raw.chapterTelemetry),
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : "",
  }
}

const pacingBlueprintJsonStore = createAtomicJsonStore<PacingBlueprintStore>(
  "pacing-blueprint.json",
  createEmptyPacingBlueprintStore,
  { onCorrupt: "throw" },
)

function pacingLockKey(projectPath: string): string {
  return `pacing-blueprint:${projectPath}`
}

async function writePacingBlueprintUnlocked(projectPath: string, store: PacingBlueprintStore): Promise<PacingBlueprintStore> {
  const normalized: PacingBlueprintStore = { ...normalizePacingBlueprintStore(store), updatedAt: new Date().toISOString() }
  await pacingBlueprintJsonStore.save(projectPath, normalized)
  return normalized
}

/** 读取 `.novel/pacing-blueprint.json`（缺失时返回默认空存储，损坏时 fail-closed 抛错）。 */
export async function loadPacingBlueprint(projectPath: string): Promise<PacingBlueprintStore> {
  return normalizePacingBlueprintStore(await pacingBlueprintJsonStore.load(projectPath))
}

/** 原子写入 `.novel/pacing-blueprint.json`（通过 `withProjectLock` 保证并发串行）。 */
export async function savePacingBlueprint(projectPath: string, store: PacingBlueprintStore): Promise<void> {
  await withProjectLock(pacingLockKey(projectPath), async () => {
    await writePacingBlueprintUnlocked(projectPath, store)
  })
}

function mergePeakPlans(
  existing: readonly VolumePeakPlan[] | undefined,
  rawIncoming: unknown,
): VolumePeakPlan[] | undefined {
  if (!Array.isArray(rawIncoming)) return existing ? [...existing] : undefined
  if (rawIncoming.length === 0) return []
  const byId = new Map<string, VolumePeakPlan>()
  for (const peak of existing ?? []) byId.set(peak.peakId, peak)
  for (const item of rawIncoming) {
    if (!isPlainRecord(item)) continue
    const peakId = readOptionalTrimmedString(item.peakId)
    if (!peakId) continue
    const prev = byId.get(peakId)
    const startChapter = readOptionalPositiveInt(item.startChapter) ?? prev?.startChapter
    const plannedChapters = readOptionalPositiveInt(item.plannedChapters) ?? prev?.plannedChapters
    if (!startChapter || !plannedChapters) continue
    const title = readOptionalTrimmedString(item.title) ?? prev?.title
    const actualEndChapter = readOptionalPositiveInt(item.actualEndChapter) ?? prev?.actualEndChapter
    byId.set(peakId, {
      peakId,
      ...(title ? { title } : {}),
      startChapter,
      plannedChapters,
      ...(actualEndChapter ? { actualEndChapter } : {}),
    })
  }
  return [...byId.values()].sort((a, b) => a.startChapter - b.startChapter)
}

function mergeSingleVolumePatch(
  prev: VolumePacingBudget | undefined,
  raw: Record<string, unknown>,
): VolumePacingBudget | null {
  const id = readOptionalTrimmedString(raw.id) ?? prev?.id
  const volumeNumber = readOptionalPositiveInt(raw.volumeNumber) ?? prev?.volumeNumber
  const startChapter = readOptionalPositiveInt(raw.startChapter) ?? prev?.startChapter
  const plannedEndChapter = readOptionalPositiveInt(raw.plannedEndChapter) ?? prev?.plannedEndChapter
  if (!volumeNumber || !startChapter || !plannedEndChapter) return null
  const title = readOptionalTrimmedString(raw.title) ?? prev?.title
  const targetWordCount = readOptionalPositiveInt(raw.targetWordCount) ?? prev?.targetWordCount
  const incomingBoss = readOptionalNonNegativeInt(raw.maxBossEncounters)
  const maxBossEncounters = incomingBoss !== undefined ? incomingBoss : prev?.maxBossEncounters
  const peaks = raw.peaks !== undefined ? mergePeakPlans(prev?.peaks, raw.peaks) : prev?.peaks
  return {
    ...(id ? { id } : {}),
    volumeNumber,
    ...(title ? { title } : {}),
    startChapter,
    plannedEndChapter: Math.max(startChapter, plannedEndChapter),
    ...(targetWordCount ? { targetWordCount } : {}),
    ...(maxBossEncounters !== undefined ? { maxBossEncounters } : {}),
    ...(peaks !== undefined ? { peaks } : {}),
  }
}

function mergeVolumes(
  existing: readonly VolumePacingBudget[],
  incoming: readonly (VolumePacingBudget | VolumePacingBudgetPatch)[],
): VolumePacingBudget[] {
  const byVol = new Map<number, VolumePacingBudget>()
  const volNumById = new Map<string, number>()
  for (const vol of existing) {
    byVol.set(vol.volumeNumber, vol)
    if (vol.id) volNumById.set(vol.id, vol.volumeNumber)
  }
  for (const raw of incoming) {
    if (!isPlainRecord(raw)) continue
    const incomingNum = readOptionalPositiveInt(raw.volumeNumber)
    const incomingId = readOptionalTrimmedString(raw.id)
    const matchedNum = incomingNum ?? (incomingId ? volNumById.get(incomingId) : undefined)
    const prev = matchedNum !== undefined ? byVol.get(matchedNum) : undefined
    const merged = mergeSingleVolumePatch(prev, raw)
    if (!merged) continue
    if (prev && prev.volumeNumber !== merged.volumeNumber) {
      byVol.delete(prev.volumeNumber)
    }
    byVol.set(merged.volumeNumber, merged)
    if (merged.id) volNumById.set(merged.id, merged.volumeNumber)
  }
  return [...byVol.values()].sort((a, b) => a.volumeNumber - b.volumeNumber)
}

function mergeChapterTelemetry(
  existing: Readonly<Record<string, ChapterDeltaTelemetry>>,
  incoming: Readonly<Record<string, ChapterDeltaTelemetry>>,
): Record<string, ChapterDeltaTelemetry> {
  const merged: Record<string, ChapterDeltaTelemetry> = { ...existing }
  for (const [key, entry] of Object.entries(incoming)) {
    const prev = merged[key]
    merged[key] = prev ? { ...prev, ...entry, chapterNumber: entry.chapterNumber } : entry
  }
  return merged
}

/** 在互斥锁内读取并合并/覆写 `.novel/pacing-blueprint.json`。 */
export async function upsertPacingBlueprint(
  projectPath: string,
  patch: PacingBlueprintPatch,
  options?: UpsertPacingBlueprintOptions,
): Promise<PacingBlueprintStore> {
  const merge = options?.merge !== false
  return withProjectLock(pacingLockKey(projectPath), async () => {
    const base = merge ? await loadPacingBlueprint(projectPath) : createEmptyPacingBlueprintStore()
    const next = merge
      ? {
          ...normalizePacingBlueprintStore({
            ...base,
            ...patch,
            volumes: base.volumes,
            chapterTelemetry: base.chapterTelemetry,
          }),
          volumes: patch.volumes ? mergeVolumes(base.volumes, patch.volumes) : base.volumes,
          chapterTelemetry: patch.chapterTelemetry
            ? mergeChapterTelemetry(base.chapterTelemetry, normalizeChapterTelemetry(patch.chapterTelemetry))
            : base.chapterTelemetry,
        }
      : normalizePacingBlueprintStore(patch)
    return writePacingBlueprintUnlocked(projectPath, next)
  })
}

function makeFuse(
  id: PacingFuseId,
  name: string,
  severity: PacingFuseSeverity,
  tripped: boolean,
  metricValue: number | null,
  thresholdValue: number | [number, number] | null,
  detail: string,
  recommendation?: string,
): PacingFuseResult {
  return { id, name, severity, tripped, metricValue, thresholdValue, detail, ...(tripped && recommendation ? { recommendation } : {}) }
}

function resolveCurrentVolume(
  volumes: readonly VolumePacingBudget[],
  chapterNumber: number,
  explicitVolumeNumber?: number,
): VolumePacingBudget | null {
  if (volumes.length === 0) return null
  if (explicitVolumeNumber !== undefined) return volumes.find((v) => v.volumeNumber === explicitVolumeNumber) ?? null
  const covering = volumes.find((v) => v.startChapter <= chapterNumber && chapterNumber <= v.plannedEndChapter)
  if (covering) return covering
  const started = volumes.filter((v) => v.startChapter <= chapterNumber)
  return started.length > 0 ? started[started.length - 1] : null
}

function getTelemetryUpToChapter(store: PacingBlueprintStore, chapterNumber: number): ChapterDeltaTelemetry[] {
  return Object.values(store.chapterTelemetry)
    .filter((entry) => entry.chapterNumber <= chapterNumber)
    .sort((a, b) => a.chapterNumber - b.chapterNumber)
}

function isPeakClosedByTelemetry(
  peak: VolumePeakPlan,
  upperChapter: number,
  telemetryByChapter: ReadonlyMap<number, ChapterDeltaTelemetry>,
): boolean {
  const plannedEnd = peak.startChapter + peak.plannedChapters - 1
  if (upperChapter <= plannedEnd) return false
  let calmStreak = 0
  for (let ch = plannedEnd + 1; ch <= upperChapter; ch += 1) {
    const entry = telemetryByChapter.get(ch)
    if (!entry) return false
    const isCalm = entry.tone === "neutral" && !entry.hasActionFight && !entry.isBossEncounter
    calmStreak = isCalm ? calmStreak + 1 : 0
    if (calmStreak >= 2) return true
  }
  return false
}

function resolvePeakActualChapters(
  peak: VolumePeakPlan,
  nextPeak: VolumePeakPlan | undefined,
  chapterNumber: number,
  telemetryByChapter: ReadonlyMap<number, ChapterDeltaTelemetry>,
): number | null {
  const upper = nextPeak ? Math.min(chapterNumber, nextPeak.startChapter - 1) : chapterNumber
  if (peak.actualEndChapter !== undefined) return Math.max(1, Math.min(upper, peak.actualEndChapter) - peak.startChapter + 1)
  if (isPeakClosedByTelemetry(peak, upper, telemetryByChapter)) return peak.plannedChapters
  const maxTrackSpan = Math.max(peak.plannedChapters * 3, peak.plannedChapters + 15)
  if (!nextPeak && upper - peak.startChapter + 1 > maxTrackSpan) return null
  return Math.max(1, upper - peak.startChapter + 1)
}

function evaluateFuse01PeakOvershoot(
  chapterNumber: number,
  currentVolume: VolumePacingBudget | null,
  maxPeakOvershootRatio: number,
  telemetryByChapter: ReadonlyMap<number, ChapterDeltaTelemetry>,
): { fuse: PacingFuseResult; overshootRatio: number | null } {
  const peaks = currentVolume?.peaks ?? []
  const startedIndex = peaks.reduce((lastIdx, peak, idx) => (peak.startChapter <= chapterNumber ? idx : lastIdx), -1)
  if (startedIndex < 0) {
    return { overshootRatio: null, fuse: makeFuse("FUSE-01", "峰段篇幅超限", "P1", false, null, maxPeakOvershootRatio, "当前章节未命中进行中的卷内峰段预算。") }
  }
  const peak = peaks[startedIndex]
  const actualChapters = resolvePeakActualChapters(peak, peaks[startedIndex + 1], chapterNumber, telemetryByChapter)
  if (actualChapters === null) {
    return {
      overshootRatio: null,
      fuse: makeFuse("FUSE-01", "峰段篇幅超限", "P1", false, null, maxPeakOvershootRatio, `峰段「${peak.title ?? peak.peakId}」已远离规划区间且无进行中遥测，跳过越界判定。`),
    }
  }
  const maxAllowed = peak.plannedChapters * (1 + maxPeakOvershootRatio)
  const overshootRatio = Math.round(((actualChapters - peak.plannedChapters) / peak.plannedChapters) * 1000) / 1000
  const tripped = actualChapters > maxAllowed
  const detail = tripped
    ? `峰段「${peak.title ?? peak.peakId}」已推进 ${actualChapters} 章，超过预算上限 ${maxAllowed.toFixed(1)} 章（规划 ${peak.plannedChapters} 章 + ${Math.round(maxPeakOvershootRatio * 100)}%）。`
    : `峰段「${peak.title ?? peak.peakId}」当前 ${actualChapters} 章，位于预算上限 ${maxAllowed.toFixed(1)} 章内。`
  return {
    overshootRatio,
    fuse: makeFuse("FUSE-01", "峰段篇幅超限", "P1", tripped, actualChapters, Math.round(maxAllowed * 100) / 100, detail, "立即收束当前峰段主冲突，切入战利品结算或下阶段过渡。"),
  }
}

function evaluateFuse02ZeroDelta(
  telemetry: readonly ChapterDeltaTelemetry[],
  maxZeroDeltaStreak: number,
): { fuse: PacingFuseResult; zeroDeltaStreak: number } {
  let streak = 0
  let expectedChapter: number | null = null
  for (let i = telemetry.length - 1; i >= 0; i -= 1) {
    const entry = telemetry[i]
    if (expectedChapter !== null && entry.chapterNumber !== expectedChapter) break
    if (Array.isArray(entry.deltaDimensions) && entry.deltaDimensions.length > 0) break
    streak += 1
    expectedChapter = entry.chapterNumber - 1
  }
  const tripped = streak >= maxZeroDeltaStreak
  const detail = tripped
    ? `已连续 ${streak} 章无七维不可逆实质增量（阈值 >= ${maxZeroDeltaStreak} 章），触发防注水硬熔断。`
    : `当前连续零增量章数为 ${streak} 章（阈值 < ${maxZeroDeltaStreak} 章）。`
  return {
    zeroDeltaStreak: streak,
    fuse: makeFuse("FUSE-02", "连续零实质增量（防注水）", "P0", tripped, streak, maxZeroDeltaStreak, detail, "本章必须交付至少 1 项不可逆七维推进（修为/财富/权柄/底牌/关键伏笔/势力格局/核心危机）。"),
  }
}

function evaluateFuse03Suppression(
  telemetry: readonly ChapterDeltaTelemetry[],
  maxConsecutiveSuppression: number,
): { fuse: PacingFuseResult; consecutiveSuppression: number } {
  let suppressCount = 0
  let neutralCount = 0
  let expectedChapter: number | null = null
  for (let i = telemetry.length - 1; i >= 0; i -= 1) {
    const entry = telemetry[i]
    if (expectedChapter !== null && entry.chapterNumber !== expectedChapter) break
    if (entry.tone === "release" || entry.tone === "climax") break
    if (entry.tone === "suppress") suppressCount += 1
    else if (entry.tone === "neutral") neutralCount += 1
    else break
    expectedChapter = entry.chapterNumber - 1
  }
  const consecutiveSuppression = suppressCount > 0 ? suppressCount + neutralCount * 0.5 : 0
  const tripped = consecutiveSuppression > maxConsecutiveSuppression
  const detail = tripped
    ? `连续未释放压抑值已达 ${consecutiveSuppression} 章（阈值 <= ${maxConsecutiveSuppression} 章），存在读者流失风险。`
    : `当前连续压抑值 ${consecutiveSuppression} 章（阈值 <= ${maxConsecutiveSuppression} 章）。`
  return {
    consecutiveSuppression,
    fuse: makeFuse("FUSE-03", "连续压抑憋屈超限", "P0", tripped, consecutiveSuppression, maxConsecutiveSuppression, detail, "本章必须安排情绪释放、阶段反杀或实质兑现，严禁继续铺压。"),
  }
}

function evaluateFuse04FightCadence(
  chapterNumber: number,
  telemetry: readonly ChapterDeltaTelemetry[],
  fightCadenceInterval: number,
): { fuse: PacingFuseResult; chaptersSinceLastFight: number | null } {
  if (telemetry.length === 0) {
    return { chaptersSinceLastFight: null, fuse: makeFuse("FUSE-04", "动作/燃斗节拍间隔", "P1", false, null, fightCadenceInterval, "尚无章节遥测记录，暂跳过燃斗节拍判定。") }
  }
  let lastFightChapter: number | null = null
  for (let i = telemetry.length - 1; i >= 0; i -= 1) {
    if (telemetry[i].hasActionFight || telemetry[i].tone === "climax") {
      lastFightChapter = telemetry[i].chapterNumber
      break
    }
  }
  if (lastFightChapter === null) {
    const observedCount = telemetry.length
    const hasContinuousBaselineFromStart =
      observedCount >= 2 &&
      observedCount === chapterNumber &&
      telemetry[0].chapterNumber === 1 &&
      telemetry[observedCount - 1].chapterNumber === chapterNumber
    if (observedCount <= fightCadenceInterval && !hasContinuousBaselineFromStart) {
      return {
        chaptersSinceLastFight: null,
        fuse: makeFuse(
          "FUSE-04",
          "动作/燃斗节拍间隔",
          "P1",
          false,
          null,
          fightCadenceInterval,
          `尚无动作/燃斗基准章（已观测 ${observedCount} 章稀疏遥测），暂跳过燃斗节拍判定。`,
        ),
      }
    }
    const gap = observedCount
    const tripped = gap > fightCadenceInterval
    const detail = tripped
      ? `已连续观测 ${gap} 章无动作/燃斗或高潮记录，超过节拍上限 ${fightCadenceInterval} 章。`
      : `前 ${gap} 章尚未出现动作/燃斗（上限 ${fightCadenceInterval} 章）。`
    return {
      chaptersSinceLastFight: gap,
      fuse: makeFuse("FUSE-04", "动作/燃斗节拍间隔", "P1", tripped, gap, fightCadenceInterval, detail, "建议在未来 1-2 章内安排正面冲突、动作对抗或硬核对峙事件。"),
    }
  }
  const gap = chapterNumber - lastFightChapter
  const tripped = gap > fightCadenceInterval
  const detail = tripped
    ? `距上次动作/燃斗或高潮已间隔 ${gap} 章，超过节拍上限 ${fightCadenceInterval} 章。`
    : `距上次动作/燃斗间隔 ${gap} 章（上限 ${fightCadenceInterval} 章）。`
  return {
    chaptersSinceLastFight: gap,
    fuse: makeFuse("FUSE-04", "动作/燃斗节拍间隔", "P1", tripped, gap, fightCadenceInterval, detail, "建议在未来 1-2 章内安排正面冲突、动作对抗或硬核对峙事件。"),
  }
}

function resolveVolumeBossQuotaUpperBound(
  currentVolume: VolumePacingBudget,
  volumes: readonly VolumePacingBudget[],
  chapterNumber: number,
): number {
  const nextVolume = volumes
    .filter(
      (v) =>
        v.volumeNumber > currentVolume.volumeNumber &&
        v.startChapter > currentVolume.startChapter,
    )
    .sort((a, b) => a.startChapter - b.startChapter)[0]
  if (nextVolume) {
    return nextVolume.startChapter - 1
  }
  return Math.max(currentVolume.plannedEndChapter, chapterNumber)
}

function evaluateFuse05BossQuota(
  currentVolume: VolumePacingBudget | null,
  volumes: readonly VolumePacingBudget[],
  chapterNumber: number,
  telemetry: readonly ChapterDeltaTelemetry[],
): { fuse: PacingFuseResult; bossCount: number } {
  if (!currentVolume) {
    return { bossCount: 0, fuse: makeFuse("FUSE-05", "单卷核心 Boss 配额", "P0", false, 0, DEFAULT_MAX_BOSS_ENCOUNTERS_PER_VOLUME, "未匹配到当前卷预算，暂跳过 Boss 配额判定。") }
  }
  const maxBoss = currentVolume.maxBossEncounters ?? DEFAULT_MAX_BOSS_ENCOUNTERS_PER_VOLUME
  const upperBound = resolveVolumeBossQuotaUpperBound(currentVolume, volumes, chapterNumber)
  let bossCount = 0
  for (const entry of telemetry) {
    if (
      entry.chapterNumber >= currentVolume.startChapter &&
      entry.chapterNumber <= upperBound &&
      entry.isBossEncounter
    ) {
      bossCount += 1
    }
  }
  const tripped = bossCount > maxBoss
  const detail = tripped
    ? `第 ${currentVolume.volumeNumber} 卷核心 Boss 遭遇已达 ${bossCount} 次，超出单卷配额 ${maxBoss} 次（战力与压迫感透支）。`
    : `第 ${currentVolume.volumeNumber} 卷核心 Boss 遭遇 ${bossCount}/${maxBoss} 次。`
  return {
    bossCount,
    fuse: makeFuse("FUSE-05", "单卷核心 Boss 配额", "P0", tripped, bossCount, maxBoss, detail, "冻结新增巨神/终极反派正面出场，改由中层执行者或局势推演承接冲突。"),
  }
}

function collectChapterWordStats(
  blueprint: PacingBlueprintStore,
  chapterNumber: number,
  observedChapterWordCounts?: Record<number, number>,
): { averageChapterWords: number | null; wordSampleCount: number } {
  const merged = new Map<number, number>()
  for (const entry of Object.values(blueprint.chapterTelemetry)) {
    if (
      entry.chapterNumber <= chapterNumber &&
      typeof entry.wordCount === "number" &&
      Number.isFinite(entry.wordCount) &&
      entry.wordCount > 0
    ) {
      merged.set(entry.chapterNumber, entry.wordCount)
    }
  }
  if (observedChapterWordCounts) {
    for (const [k, v] of Object.entries(observedChapterWordCounts)) {
      const ch = Number.parseInt(k, 10)
      if (Number.isFinite(ch) && ch > 0 && ch <= chapterNumber && typeof v === "number" && Number.isFinite(v) && v > 0) {
        merged.set(ch, v)
      }
    }
  }
  if (merged.size === 0) return { averageChapterWords: null, wordSampleCount: 0 }
  let sum = 0
  for (const words of merged.values()) sum += words
  return { averageChapterWords: Math.round(sum / merged.size), wordSampleCount: merged.size }
}

function resolvePlannedTotalChapters(blueprint: PacingBlueprintStore): number | null {
  if (blueprint.plannedTotalChapters && blueprint.plannedTotalChapters > 0) return blueprint.plannedTotalChapters
  return blueprint.volumes.length > 0 ? Math.max(...blueprint.volumes.map((v) => v.plannedEndChapter)) : null
}

function evaluateFuse06BookWordProjection(
  blueprint: PacingBlueprintStore,
  chapterNumber: number,
  observedChapterWordCounts?: Record<number, number>,
): {
  fuse: PacingFuseResult
  averageChapterWords: number | null
  projectedTotalWords: number | null
  wordSampleCount: number
} {
  const { averageChapterWords, wordSampleCount } = collectChapterWordStats(blueprint, chapterNumber, observedChapterWordCounts)
  const plannedTotalChapters = resolvePlannedTotalChapters(blueprint)
  const range: [number, number] = [blueprint.totalTargetWordRange[0], blueprint.totalTargetWordRange[1]]
  if (averageChapterWords === null || plannedTotalChapters === null) {
    return { averageChapterWords, projectedTotalWords: null, wordSampleCount, fuse: makeFuse("FUSE-06", "全书总字数外推边界", "P1", false, null, range, "缺少章均字数样本或全书规划总章数，暂跳过总字数外推校验。") }
  }
  const projectedTotalWords = Math.round(averageChapterWords * plannedTotalChapters)
  const underMin = projectedTotalWords < range[0]
  const overMax = projectedTotalWords > range[1]
  const detail = underMin
    ? `按章均 ${averageChapterWords} 字 × 规划 ${plannedTotalChapters} 章外推，全书约 ${projectedTotalWords} 字，低于商业目标下限 ${range[0]} 字。`
    : overMax
      ? `按章均 ${averageChapterWords} 字 × 规划 ${plannedTotalChapters} 章外推，全书约 ${projectedTotalWords} 字，超出商业目标上限 ${range[1]} 字。`
      : `按章均 ${averageChapterWords} 字 × 规划 ${plannedTotalChapters} 章外推，全书约 ${projectedTotalWords} 字，落于目标区间 [${range[0]}, ${range[1]}] 内。`
  const recommendation = underMin
    ? "可适度扩展卷级副线或微调规划总章数，避免完结体量不足。"
    : "建议压缩中后卷规划章数或收紧支线篇幅，防止全书膨胀拖沓。"
  return {
    averageChapterWords,
    projectedTotalWords,
    wordSampleCount,
    fuse: makeFuse("FUSE-06", "全书总字数外推边界", "P1", underMin || overMax, projectedTotalWords, range, detail, recommendation),
  }
}

function evaluateNextVolumeTrigger(
  chapterNumber: number,
  currentVolume: VolumePacingBudget | null,
  lookaheadChapters: number,
): NextVolumeExplorationTrigger {
  if (!currentVolume) return { triggered: false, currentVolume: null, chaptersRemaining: null, recommendation: "" }
  const chaptersRemaining = currentVolume.plannedEndChapter - chapterNumber
  const triggered = chaptersRemaining > 0 && chaptersRemaining <= lookaheadChapters
  return {
    triggered,
    currentVolume: currentVolume.volumeNumber,
    chaptersRemaining: Math.max(0, chaptersRemaining),
    recommendation: triggered
      ? `第 ${currentVolume.volumeNumber} 卷仅剩 ${chaptersRemaining} 章收尾，建议立即启动第 ${currentVolume.volumeNumber + 1} 卷新地图/新势力探路与卷末钩子预埋。`
      : "",
  }
}

/** 纯函数：基于蓝图配置与章节遥测，确定性评估商业网文六大熔断器（FUSE-01..FUSE-06）与卷末前瞻信号。 */
export function evaluatePacingCadence(input: EvaluatePacingCadenceInput): PacingCadenceReport {
  const chapterNumber = Math.max(1, Math.floor(input.chapterNumber))
  const blueprint = normalizePacingBlueprintStore(input.blueprint)
  const currentVolume = resolveCurrentVolume(blueprint.volumes, chapterNumber, input.volumeNumber)
  const telemetry = getTelemetryUpToChapter(blueprint, chapterNumber)
  const telemetryByChapter = new Map(telemetry.map((entry) => [entry.chapterNumber, entry]))

  const f1 = evaluateFuse01PeakOvershoot(chapterNumber, currentVolume, blueprint.maxPeakOvershootRatio, telemetryByChapter)
  const f2 = evaluateFuse02ZeroDelta(telemetry, blueprint.maxZeroDeltaStreak)
  const f3 = evaluateFuse03Suppression(telemetry, blueprint.maxConsecutiveSuppression)
  const f4 = evaluateFuse04FightCadence(chapterNumber, telemetry, blueprint.fightCadenceInterval)
  const f5 = evaluateFuse05BossQuota(currentVolume, blueprint.volumes, chapterNumber, telemetry)
  const f6 = evaluateFuse06BookWordProjection(blueprint, chapterNumber, input.observedChapterWordCounts)

  const fuses: PacingFuseResult[] = [f1.fuse, f2.fuse, f3.fuse, f4.fuse, f5.fuse, f6.fuse]
  const trippedFuses = fuses.filter((f) => f.tripped)
  const nextVolumeExplorationTrigger = evaluateNextVolumeTrigger(
    chapterNumber,
    currentVolume,
    blueprint.preVolumeEndLookaheadChapters,
  )
  const status: PacingTrafficLight = trippedFuses.some((f) => f.severity === "P0")
    ? "red"
    : trippedFuses.length > 0 || nextVolumeExplorationTrigger.triggered
      ? "yellow"
      : "green"
  const warnings = trippedFuses.map((f) => `[${f.id}/${f.severity}] ${f.detail}`)
  if (nextVolumeExplorationTrigger.triggered) warnings.push(`[LOOKAHEAD] ${nextVolumeExplorationTrigger.recommendation}`)

  return {
    chapterNumber,
    status,
    fuses,
    trippedFuses,
    nextVolumeExplorationTrigger,
    metrics: {
      currentVolumeNumber: currentVolume?.volumeNumber ?? null,
      observedChapterCount: input.observedChapterCount ?? Math.max(telemetry.length, f6.wordSampleCount),
      averageChapterWords: f6.averageChapterWords,
      projectedTotalWords: f6.projectedTotalWords,
      zeroDeltaStreak: f2.zeroDeltaStreak,
      consecutiveSuppression: f3.consecutiveSuppression,
      chaptersSinceLastFight: f4.chaptersSinceLastFight,
      currentVolumeBossCount: f5.bossCount,
      activePeakOvershootRatio: f1.overshootRatio,
    },
    warnings,
  }
}

async function readChapterWordCountEntry(
  file: { path: string; byName: number | null },
  maxChapter: number | undefined,
): Promise<{ chNum: number; charCount: number } | null> {
  try {
    const raw = (await readFile(file.path)).replace(/^\uFEFF/, "")
    const { frontmatter, body } = parseFrontmatter(raw)
    const fmVal = frontmatter?.chapter_number ?? frontmatter?.chapterNumber
    const fmNum = typeof fmVal === "string" ? Number.parseInt(fmVal, 10) : null
    const chNum = (fmNum && Number.isFinite(fmNum) && fmNum > 0 ? fmNum : null) ?? file.byName
    if (!chNum || chNum <= 0) return null
    if (maxChapter !== undefined && chNum > maxChapter) return null
    const charCount = body.replace(/\s+/g, "").length
    return charCount > 0 ? { chNum, charCount } : null
  } catch (err) {
    logger.warn("PacingBlueprint", "读取章节字数失败，已跳过该章", {
      path: file.path,
      error: toErrorMessage(err),
    })
    return null
  }
}

async function scanObservedChapterWordCounts(
  projectPath: string,
  maxChapter?: number,
): Promise<{ wordCounts: Record<number, number>; chapterCount: number }> {
  const wordCounts: Record<number, number> = {}
  const files = await discoverProjectChapterFiles(projectPath, "PacingBlueprint")
  if (files.length === 0) return { wordCounts, chapterCount: 0 }

  for (const file of files) {
    if (file.byName !== null && maxChapter !== undefined && file.byName > maxChapter) continue
    if (file.byName !== null && wordCounts[file.byName] !== undefined) continue
    const entry = await readChapterWordCountEntry(file, maxChapter)
    if (entry && wordCounts[entry.chNum] === undefined) {
      wordCounts[entry.chNum] = entry.charCount
    }
  }
  return { wordCounts, chapterCount: Object.keys(wordCounts).length }
}

/** 项目级审计：加载 `.novel/pacing-blueprint.json` 并结合实盘章节字数执行六大熔断器体检。 */
export async function auditProjectPacingCadence(
  projectPath: string,
  options?: AuditProjectPacingCadenceOptions,
): Promise<PacingCadenceReport> {
  const blueprint = options?.blueprint
    ? normalizePacingBlueprintStore(options.blueprint)
    : await loadPacingBlueprint(projectPath)
  const explicitChapter =
    options?.chapterNumber && Number.isFinite(options.chapterNumber) && options.chapterNumber > 0
      ? Math.floor(options.chapterNumber)
      : undefined
  const scanned = options?.scanChapterWords === false
    ? { wordCounts: {}, chapterCount: 0 }
    : await scanObservedChapterWordCounts(projectPath, explicitChapter)
  const candidateChapters = [
    ...Object.keys(scanned.wordCounts).map((k) => Number.parseInt(k, 10)),
    ...Object.values(blueprint.chapterTelemetry).map((e) => e.chapterNumber),
  ].filter((n) => Number.isFinite(n) && n > 0)
  const chapterNumber =
    explicitChapter ?? (candidateChapters.length > 0 ? Math.max(...candidateChapters) : 1)
  const telemetryCountUpTo = Object.values(blueprint.chapterTelemetry).filter(
    (entry) => entry.chapterNumber <= chapterNumber,
  ).length

  return evaluatePacingCadence({
    chapterNumber,
    blueprint,
    observedChapterWordCounts: scanned.wordCounts,
    observedChapterCount: Math.max(scanned.chapterCount, telemetryCountUpTo),
    volumeNumber: options?.volumeNumber,
  })
}

/** 将节拍熔断体检结果格式化为紧凑 Prompt 摘要，供编排器与章节准备包消费。 */
export function formatPacingCadencePromptDigest(report: PacingCadenceReport): string {
  const lines = [
    `[商业节奏红绿灯] 第 ${report.chapterNumber} 章 | 状态：${report.status.toUpperCase()} | 触发熔断 ${report.trippedFuses.length}/6`,
  ]
  for (const fuse of report.trippedFuses) {
    const rec = fuse.recommendation ? ` 建议：${fuse.recommendation}` : ""
    lines.push(`- ${fuse.id}(${fuse.severity}) ${fuse.name}：${fuse.detail}${rec}`)
  }
  if (report.nextVolumeExplorationTrigger.triggered) {
    lines.push(`- 卷末前瞻：${report.nextVolumeExplorationTrigger.recommendation}`)
  }
  return lines.join("\n")
}
