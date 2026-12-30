// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * reader-patience-simulator.ts — 读者弃书毒点与耐心余额曲线零 LLM 确定性模拟器（Issue #133.2）。
 *
 * 严格边界：
 *   1. 100% 确定性纯函数：零 LLM、零写盘、零外联、零随机数、零系统时钟依赖；
 *   2. 零静态导入 `src/lib/novel/canon/**`；
 *   3. 复用既有 `pacing-blueprint`、`thrill-quantifier`、`paragraph-rhythm-gate`、
 *      `statistical-ai-signature`、`mechanical-slop-detector` 确定性信号；
 *   4. 所有输出严格定位为 P2 诊断信号（`overridesConsistencyP0: false`、`overridesAntiAiP1: false`），
 *      永不覆盖 P0 Consistency 或 P1 Anti-AI 门控裁定。
 */

import {
  createEmptyPacingBlueprintStore,
  evaluatePacingCadence,
  type ChapterDeltaTelemetry,
  type ChapterPacingTone,
  type PacingBlueprintStore,
  type PacingDeltaDimension,
} from "../planning/pacing-blueprint"
import {
  quantifyThrill,
  type TensionSample,
  type ThrillQuantifierResult,
} from "../craft/thrill-quantifier"
import type { BeatModel, SnyderBeatId } from "../craft/beat-model"
import { analyzeParagraphRhythm, type ParagraphRhythmReport } from "../de-ai/paragraph-rhythm-gate"
import { scoreStatisticalAiSignature, type StatisticalAiSignature } from "../de-ai/statistical-ai-signature"
import { slopScore, type SlopReport } from "../de-ai/mechanical-slop-detector"

type BeatHit = BeatModel["hits"][number]

export const READER_GENRE_PRESET_IDS = [
  "fast_paced_shuangwen",
  "balanced_commercial",
  "mystery_suspense",
  "literary_slowburn",
] as const

export type ReaderGenrePresetId = (typeof READER_GENRE_PRESET_IDS)[number]

export const DROPOFF_POISON_KINDS = [
  "consecutive_suppression",
  "long_no_dialogue",
  "high_ai_slop",
  "exposition_wall",
] as const

export type DropoffPoisonKind = (typeof DROPOFF_POISON_KINDS)[number]
export type DropoffPoisonSeverity = "high" | "medium"
export type ChapterDropoffRisk = "healthy" | "warning" | "critical"

export interface ReaderPatienceGatePolicy {
  readonly priority: "P2"
  readonly overridesConsistencyP0: false
  readonly overridesAntiAiP1: false
  readonly deterministic: true
  readonly zeroLlm: true
}

export interface ReaderGenrePreset {
  readonly id: ReaderGenrePresetId
  readonly initialPatience: number
  readonly dangerThreshold: number
  readonly criticalThreshold: number
  readonly maxSuppressionStreak: number
  readonly maxNonDialogueChars: number
  readonly maxExpositionRun: number
  readonly maxSingleExpositionChars: number
  readonly aiSlopWarnPenalty: number
  readonly aiSignatureWarnScore: number
  readonly suppressionPenaltyMultiplier: number
  readonly dialogueStarvationMultiplier: number
  readonly aiSlopPenaltyMultiplier: number
  readonly expositionPenaltyMultiplier: number
  readonly thrillRecoveryMultiplier: number
}

export interface ReaderPatienceChapterInput {
  readonly chapterNumber: number
  readonly title?: string
  readonly text: string
  /** 可选：来自 pacing-blueprint 的情绪基调；未传时由零 LLM 词法信号确定性推断。 */
  readonly tone?: ChapterPacingTone
  /** 可选：本章是否包含动作/对抗冲突。 */
  readonly hasActionFight?: boolean
  /** 可选：本章是否交付不可逆实质推进（未传时按确定性词法信号推断）。 */
  readonly hasSubstantiveDelta?: boolean
  /** 可选：单章外部爽点强度（0..1）。 */
  readonly thrillScore?: number
}

export interface ReaderPatienceSimulationOptions {
  readonly preset?: ReaderGenrePresetId
  readonly pacingBlueprint?: PacingBlueprintStore
  readonly thrillResult?: ThrillQuantifierResult
  readonly beatModel?: BeatModel
  readonly initialPatience?: number
}

export interface PatienceDrainBreakdown {
  readonly suppression: number
  readonly longNoDialogue: number
  readonly aiSlop: number
  readonly exposition: number
  readonly rhythmTofu: number
}

export interface DropoffPoisonPoint {
  readonly id: string
  readonly chapterNumber: number
  readonly chapterTitle?: string
  readonly kind: DropoffPoisonKind
  readonly severity: DropoffPoisonSeverity
  readonly priority: "P2"
  readonly blocksConsistencyGate: false
  readonly blocksAntiAiGate: false
  readonly patienceImpact: number
  readonly paragraphRange: readonly [number, number] | null
  readonly metricValue: number
  readonly thresholdValue: number
  readonly excerpt: string
  readonly detail: string
  readonly suggestion: string
}

export interface ReaderPatiencePoint {
  readonly chapterNumber: number
  readonly title?: string
  readonly patienceBefore: number
  readonly patienceAfter: number
  readonly netDelta: number
  readonly thrillRecovery: number
  readonly totalDrain: number
  readonly drainBreakdown: PatienceDrainBreakdown
  readonly tone: ChapterPacingTone
  readonly consecutiveSuppression: number
  readonly zeroDeltaStreak: number
  readonly thrillTension: number
  readonly aiSignatureScore: number
  readonly slopPenalty: number
  readonly maxNonDialogueChars: number
  readonly dialogueRatio: number
  readonly expositionRunMax: number
  readonly riskLevel: ChapterDropoffRisk
  readonly poisonCount: number
}

export interface ReaderPatienceSummary {
  readonly chapterCount: number
  readonly startPatience: number
  readonly endPatience: number
  readonly minPatience: number
  readonly minPatienceChapter: number | null
  readonly avgPatience: number
  readonly highRiskChapterCount: number
  readonly poisonCountsByKind: Readonly<Record<DropoffPoisonKind, number>>
  readonly totalPoisonCount: number
  readonly dropoffRiskLevel: ChapterDropoffRisk
}

export interface ReaderPatienceReport {
  readonly presetId: ReaderGenrePresetId
  readonly preset: ReaderGenrePreset
  readonly initialPatience: number
  readonly points: readonly ReaderPatiencePoint[]
  readonly poisonPoints: readonly DropoffPoisonPoint[]
  readonly summary: ReaderPatienceSummary
  readonly thrillCurve: readonly TensionSample[]
  readonly gatePolicy: ReaderPatienceGatePolicy
}

const READER_PATIENCE_GATE_POLICY: ReaderPatienceGatePolicy = {
  priority: "P2",
  overridesConsistencyP0: false,
  overridesAntiAiP1: false,
  deterministic: true,
  zeroLlm: true,
}

export const READER_GENRE_PRESETS: Readonly<Record<ReaderGenrePresetId, ReaderGenrePreset>> = {
  fast_paced_shuangwen: {
    id: "fast_paced_shuangwen",
    initialPatience: 76,
    dangerThreshold: 38,
    criticalThreshold: 22,
    maxSuppressionStreak: 2,
    maxNonDialogueChars: 240,
    maxExpositionRun: 2,
    maxSingleExpositionChars: 180,
    aiSlopWarnPenalty: 3.6,
    aiSignatureWarnScore: 0.42,
    suppressionPenaltyMultiplier: 1.35,
    dialogueStarvationMultiplier: 1.3,
    aiSlopPenaltyMultiplier: 1.2,
    expositionPenaltyMultiplier: 1.3,
    thrillRecoveryMultiplier: 1.25,
  },
  balanced_commercial: {
    id: "balanced_commercial",
    initialPatience: 80,
    dangerThreshold: 35,
    criticalThreshold: 20,
    maxSuppressionStreak: 2.5,
    maxNonDialogueChars: 320,
    maxExpositionRun: 3,
    maxSingleExpositionChars: 220,
    aiSlopWarnPenalty: 4.0,
    aiSignatureWarnScore: 0.46,
    suppressionPenaltyMultiplier: 1.0,
    dialogueStarvationMultiplier: 1.0,
    aiSlopPenaltyMultiplier: 1.0,
    expositionPenaltyMultiplier: 1.0,
    thrillRecoveryMultiplier: 1.0,
  },
  mystery_suspense: {
    id: "mystery_suspense",
    initialPatience: 82,
    dangerThreshold: 32,
    criticalThreshold: 18,
    maxSuppressionStreak: 3,
    maxNonDialogueChars: 420,
    maxExpositionRun: 4,
    maxSingleExpositionChars: 280,
    aiSlopWarnPenalty: 3.8,
    aiSignatureWarnScore: 0.44,
    suppressionPenaltyMultiplier: 0.85,
    dialogueStarvationMultiplier: 0.75,
    aiSlopPenaltyMultiplier: 1.15,
    expositionPenaltyMultiplier: 0.8,
    thrillRecoveryMultiplier: 0.95,
  },
  literary_slowburn: {
    id: "literary_slowburn",
    initialPatience: 85,
    dangerThreshold: 30,
    criticalThreshold: 15,
    maxSuppressionStreak: 3.5,
    maxNonDialogueChars: 480,
    maxExpositionRun: 4,
    maxSingleExpositionChars: 320,
    aiSlopWarnPenalty: 3.5,
    aiSignatureWarnScore: 0.42,
    suppressionPenaltyMultiplier: 0.7,
    dialogueStarvationMultiplier: 0.65,
    aiSlopPenaltyMultiplier: 1.25,
    expositionPenaltyMultiplier: 0.7,
    thrillRecoveryMultiplier: 0.85,
  },
}

const DIALOGUE_SEGMENT_RE = /“[^”\r\n]*”|「[^」\r\n]*」|『[^』\r\n]*』|"[^"\r\n]*"/g
const SUPPRESSION_SIGNAL_RE =
  /羞辱|屈辱|憋屈|嘲讽|嘲弄|嗤笑|冷哼|退婚|跪下|落败|重伤|吐血|绝望|无力|窝囊|隐忍|逼迫|被夺|踩在脚下|赔罪|受辱|遭拒|压制|惨笑|欺压|被贬|背叛|陷害|受罚|屈服/g
const RELEASE_THRILL_SIGNAL_RE =
  /反杀|打脸|突破|晋级|斩杀|碾压|骇然|哗然|惊呼|震惊|夺回|登顶|揭穿|逆转|破局|大胜|轰杀|暴涨|圆满|兑现|收网|一剑斩|扬眉吐气|痛快|凯旋|功成|复仇|反击/g
const ACTION_FIGHT_SIGNAL_RE =
  /拔剑|出剑|挥拳|刀光|剑气|交锋|激战|厮杀|硬撼|闪避|暴起|格挡|轰鸣|血溅|袭来|迎击|搏杀|纵身|飞掠|猛冲/g
const SUBSTANTIVE_DELTA_SIGNAL_RE =
  /突破|进阶|盟约|真相|秘宝|密令|线索|夺权|立威|宣战|决裂|身亡|失踪|契约|升级|获胜|揭晓|收服|破案|成丹|得手/g
const EXPOSITION_MARKER_RE =
  /所谓|分为|本质上|换言之|简而言之|众所周知|起源于|体系|法则|机制|原理|意味着|也就是说|指的是|分为以下|一方面|另一方面|总而言之|由此可见|综上所述|历史悠久|传说中|规则如下|划分为|等级森严|阶层|制度|结构上|据记载|通常而言/g
const EXPOSITION_COPULA_RE = /乃是|即为|属于|包含|由[^，。！？]{1,12}组成|被称为|指的是|代表了|象征着/g
const NARRATIVE_ACTION_RE = /推开|起身|转身|伸手|攥紧|抬头|低头|跨步|抽出|甩出|挥手|冷声|沉声|笑道|喝道|问道|怒道|走近|冲进|跳起|扑向/g

const EXCERPT_MAX_CHARS = 96
const EXPOSITION_MIN_PARA_CHARS = 45

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value))
const round1 = (value: number): number => Math.round(value * 10) / 10
const round3 = (value: number): number => Math.round(value * 1000) / 1000

function countNonWs(text: string): number {
  return text.replace(/\s+/g, "").length
}

function countRegexMatches(text: string, re: RegExp): number {
  const matches = text.match(re)
  return matches ? matches.length : 0
}

function stripFrontmatter(raw: string): string {
  const normalized = raw.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n")
  if (!normalized.startsWith("---\n")) return normalized
  const closeIdx = normalized.indexOf("\n---", 3)
  if (closeIdx < 0) return normalized
  const afterClose = normalized.indexOf("\n", closeIdx + 4)
  return afterClose >= 0 ? normalized.slice(afterClose + 1) : ""
}

function splitParagraphs(body: string): string[] {
  return body
    .split(/\r?\n+/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
}

function measureDialogueRatio(text: string): number {
  const total = countNonWs(text)
  if (total === 0) return 0
  const matches = text.match(DIALOGUE_SEGMENT_RE)
  if (!matches) return 0
  const dialogueChars = matches.reduce((sum, seg) => sum + countNonWs(seg), 0)
  return round3(clamp(dialogueChars / total, 0, 1))
}

function makeExcerpt(text: string): string {
  const compact = text.replace(/\s+/g, " ").trim()
  if (compact.length <= EXCERPT_MAX_CHARS) return compact
  return `${compact.slice(0, EXCERPT_MAX_CHARS - 1)}…`
}

/** 根据 presetId 返回规范化的品类敏感度预设（默认 balanced_commercial）。 */
export function getReaderGenrePreset(presetId?: ReaderGenrePresetId): ReaderGenrePreset {
  if (presetId && Object.prototype.hasOwnProperty.call(READER_GENRE_PRESETS, presetId)) {
    return READER_GENRE_PRESETS[presetId]
  }
  return READER_GENRE_PRESETS.balanced_commercial
}

interface ChapterLexicalSignals {
  readonly tone: ChapterPacingTone
  readonly hasActionFight: boolean
  readonly hasSubstantiveDelta: boolean
  readonly suppressionHits: number
  readonly releaseHits: number
  readonly actionHits: number
  readonly thrillIntensity: number
}

function inferToneFromCounts(
  suppressionHits: number,
  releaseHits: number,
  actionHits: number,
): ChapterPacingTone {
  if (releaseHits >= 4 || (releaseHits >= 2 && actionHits >= 3)) return "climax"
  if (releaseHits >= 2 && releaseHits >= suppressionHits) return "release"
  if (suppressionHits >= 2 && suppressionHits > releaseHits) return "suppress"
  return "neutral"
}

function resolveThrillIntensity(
  explicitScore: number | undefined,
  tone: ChapterPacingTone,
  releaseHits: number,
  actionHits: number,
): number {
  if (typeof explicitScore === "number" && Number.isFinite(explicitScore)) {
    return round3(clamp(explicitScore, 0, 1))
  }
  const toneBonus = tone === "climax" ? 0.3 : tone === "release" ? 0.18 : 0
  return round3(clamp(releaseHits * 0.16 + actionHits * 0.08 + toneBonus, 0, 1))
}

function inferChapterLexicalSignals(
  chapter: ReaderPatienceChapterInput,
  body: string,
  blueprintEntry?: ChapterDeltaTelemetry,
): ChapterLexicalSignals {
  const suppressionHits = countRegexMatches(body, SUPPRESSION_SIGNAL_RE)
  const releaseHits = countRegexMatches(body, RELEASE_THRILL_SIGNAL_RE)
  const actionHits = countRegexMatches(body, ACTION_FIGHT_SIGNAL_RE)
  const deltaHits = countRegexMatches(body, SUBSTANTIVE_DELTA_SIGNAL_RE)

  const tone =
    chapter.tone ?? blueprintEntry?.tone ?? inferToneFromCounts(suppressionHits, releaseHits, actionHits)
  const hasActionFight =
    chapter.hasActionFight ?? blueprintEntry?.hasActionFight ?? (actionHits >= 2 || tone === "climax")
  const blueprintDelta = blueprintEntry?.deltaDimensions
    ? blueprintEntry.deltaDimensions.length > 0
    : undefined
  const inferredDelta = deltaHits >= 1 || releaseHits >= 2 || tone === "climax" || tone === "release"
  const hasSubstantiveDelta = chapter.hasSubstantiveDelta ?? blueprintDelta ?? inferredDelta
  const thrillIntensity = resolveThrillIntensity(chapter.thrillScore, tone, releaseHits, actionHits)

  return {
    tone,
    hasActionFight,
    hasSubstantiveDelta,
    suppressionHits,
    releaseHits,
    actionHits,
    thrillIntensity,
  }
}

interface NonDialogueDetection {
  readonly worstChars: number
  readonly runParagraphCount: number
  readonly range: readonly [number, number] | null
  readonly excerpt: string
  readonly triggered: boolean
}

function detectLongNoDialogueSlice(
  paragraphs: readonly string[],
  rhythm: ParagraphRhythmReport,
  maxNonDialogueChars: number,
): NonDialogueDetection {
  let singleWorstIdx = -1
  let singleWorstChars = 0

  let runStart = -1
  let runChars = 0
  let runCount = 0
  let bestRun: { start: number; end: number; chars: number; count: number } | null = null

  const flushRun = (endIdx: number) => {
    if (runStart < 0) return
    if (runCount >= 2 && (!bestRun || runChars > bestRun.chars)) {
      bestRun = { start: runStart, end: endIdx, chars: runChars, count: runCount }
    }
    runStart = -1
    runChars = 0
    runCount = 0
  }

  for (let i = 0; i < paragraphs.length; i += 1) {
    const para = paragraphs[i]!
    const chars = countNonWs(para)
    const dialogueRatio = measureDialogueRatio(para)
    const isNoDialogue = dialogueRatio < 0.08
    const isNonDialogueHeavy = dialogueRatio < 0.5

    if (isNonDialogueHeavy && chars > singleWorstChars) {
      singleWorstChars = chars
      singleWorstIdx = i
    }

    if (isNoDialogue && chars >= 30) {
      if (runStart < 0) runStart = i
      runChars += chars
      runCount += 1
    } else {
      flushRun(i - 1)
    }
  }
  flushRun(paragraphs.length - 1)

  const effectiveSingleChars = Math.max(singleWorstChars, rhythm.maxNonDialogueParaChars)
  if (effectiveSingleChars > maxNonDialogueChars && singleWorstIdx >= 0) {
    return {
      worstChars: effectiveSingleChars,
      runParagraphCount: 1,
      range: [singleWorstIdx + 1, singleWorstIdx + 1],
      excerpt: makeExcerpt(paragraphs[singleWorstIdx]!),
      triggered: true,
    }
  }

  const runThreshold = Math.round(maxNonDialogueChars * 1.5)
  if (bestRun !== null) {
    const run = bestRun as { start: number; end: number; chars: number; count: number }
    if (run.chars >= runThreshold) {
      const joined = paragraphs.slice(run.start, Math.min(run.end + 1, run.start + 2)).join(" ")
      return {
        worstChars: run.chars,
        runParagraphCount: run.count,
        range: [run.start + 1, run.end + 1],
        excerpt: makeExcerpt(joined),
        triggered: true,
      }
    }
  }

  return {
    worstChars: effectiveSingleChars,
    runParagraphCount: 0,
    range: null,
    excerpt: "",
    triggered: false,
  }
}

interface ExpositionDetection {
  readonly maxRun: number
  readonly worstSingleChars: number
  readonly range: readonly [number, number] | null
  readonly excerpt: string
  readonly triggered: boolean
}

function isExpositionParagraph(paragraph: string): boolean {
  const chars = countNonWs(paragraph)
  if (chars < EXPOSITION_MIN_PARA_CHARS) return false
  if (measureDialogueRatio(paragraph) >= 0.12) return false
  const markerHits = countRegexMatches(paragraph, EXPOSITION_MARKER_RE)
  if (markerHits >= 2) return true
  const copulaHits = countRegexMatches(paragraph, EXPOSITION_COPULA_RE)
  const actionHits = countRegexMatches(paragraph, NARRATIVE_ACTION_RE)
  return (markerHits >= 1 && copulaHits >= 1 && actionHits === 0) || (copulaHits >= 2 && actionHits === 0)
}

function detectExpositionWallSlice(
  paragraphs: readonly string[],
  preset: ReaderGenrePreset,
): ExpositionDetection {
  let runStart = -1
  let runLen = 0
  let bestRun: { start: number; end: number; len: number } | null = null
  let worstSingle: { idx: number; chars: number } | null = null

  const flush = (endIdx: number) => {
    if (runStart < 0) return
    if (!bestRun || runLen > bestRun.len) {
      bestRun = { start: runStart, end: endIdx, len: runLen }
    }
    runStart = -1
    runLen = 0
  }

  for (let i = 0; i < paragraphs.length; i += 1) {
    const p = paragraphs[i]!
    const isExpo = isExpositionParagraph(p)
    if (isExpo) {
      if (runStart < 0) runStart = i
      runLen += 1
      const chars = countNonWs(p)
      const markers = countRegexMatches(p, EXPOSITION_MARKER_RE) + countRegexMatches(p, EXPOSITION_COPULA_RE)
      if (markers >= 2 && (!worstSingle || chars > worstSingle.chars)) {
        worstSingle = { idx: i, chars }
      }
    } else {
      flush(i - 1)
    }
  }
  flush(paragraphs.length - 1)

  const maxRun = bestRun ? (bestRun as { start: number; end: number; len: number }).len : 0
  if (bestRun !== null) {
    const run = bestRun as { start: number; end: number; len: number }
    if (run.len >= preset.maxExpositionRun) {
      const joined = paragraphs.slice(run.start, Math.min(run.end + 1, run.start + 2)).join(" ")
      return {
        maxRun: run.len,
        worstSingleChars: worstSingle?.chars ?? 0,
        range: [run.start + 1, run.end + 1],
        excerpt: makeExcerpt(joined),
        triggered: true,
      }
    }
  }

  if (worstSingle && worstSingle.chars >= preset.maxSingleExpositionChars) {
    return {
      maxRun: Math.max(1, maxRun),
      worstSingleChars: worstSingle.chars,
      range: [worstSingle.idx + 1, worstSingle.idx + 1],
      excerpt: makeExcerpt(paragraphs[worstSingle.idx]!),
      triggered: true,
    }
  }

  return {
    maxRun,
    worstSingleChars: worstSingle?.chars ?? 0,
    range: null,
    excerpt: "",
    triggered: false,
  }
}

function locateWorstAiSlopParagraph(
  paragraphs: readonly string[],
  fallbackBody: string,
): { range: readonly [number, number] | null; excerpt: string } {
  let bestIdx = -1
  let bestScore = -1
  for (let i = 0; i < paragraphs.length; i += 1) {
    const p = paragraphs[i]!
    if (countNonWs(p) < 12) continue
    const report = slopScore(p)
    const hitSum = report.tier1Hits.length * 3 + report.tier2Hits.length * 2 + report.tier3Hits.length
    const score = report.slopPenalty + hitSum
    if (score > bestScore) {
      bestScore = score
      bestIdx = i
    }
  }
  if (bestIdx >= 0) {
    return { range: [bestIdx + 1, bestIdx + 1], excerpt: makeExcerpt(paragraphs[bestIdx]!) }
  }
  return { range: paragraphs.length > 0 ? [1, 1] : null, excerpt: makeExcerpt(fallbackBody) }
}

function locateSuppressionExcerpt(
  paragraphs: readonly string[],
  fallbackBody: string,
): { range: readonly [number, number] | null; excerpt: string } {
  let bestIdx = -1
  let bestHits = 0
  for (let i = 0; i < paragraphs.length; i += 1) {
    const hits = countRegexMatches(paragraphs[i]!, SUPPRESSION_SIGNAL_RE)
    if (hits > bestHits) {
      bestHits = hits
      bestIdx = i
    }
  }
  if (bestIdx >= 0) {
    return { range: [bestIdx + 1, bestIdx + 1], excerpt: makeExcerpt(paragraphs[bestIdx]!) }
  }
  return { range: paragraphs.length > 0 ? [1, 1] : null, excerpt: makeExcerpt(fallbackBody) }
}

function buildBeatModelFromChapters(
  chapters: readonly PreparedChapter[],
): BeatModel {
  const total = Math.max(1, chapters.length)
  const beats: BeatModel["beats"] = []
  const hits: BeatHit[] = []

  chapters.forEach((ch, idx) => {
    const positionRatio = total === 1 ? 0.5 : round3(idx / (total - 1))
    const beatId: SnyderBeatId =
      ch.lexical.tone === "climax"
        ? "finale"
        : ch.lexical.tone === "release"
          ? "midpoint"
          : ch.lexical.tone === "suppress"
            ? "all_is_lost"
            : "fun_and_games"
    beats.push({ beatId, positionRatio })
    if (ch.lexical.thrillIntensity > 0.05 || ch.lexical.tone === "release" || ch.lexical.tone === "climax") {
      hits.push({
        beat_type: beatId,
        intensity: clamp(Math.max(ch.lexical.thrillIntensity, ch.lexical.tone === "climax" ? 0.85 : 0.45), 0, 1),
        position_ratio: positionRatio,
        closure_state: ch.lexical.tone === "release" || ch.lexical.tone === "climax" ? "closed" : "open",
        arc_id: `ch-${ch.chapterNumber}`,
      })
    }
  })

  return { narrativeMode: null, beats, hits }
}

function sampleTensionAtRatio(curve: readonly TensionSample[], ratio: number): number {
  if (curve.length === 0) return 0
  let closest = curve[0]!
  let minDist = Math.abs(closest.positionRatio - ratio)
  for (let i = 1; i < curve.length; i += 1) {
    const dist = Math.abs(curve[i]!.positionRatio - ratio)
    if (dist < minDist) {
      minDist = dist
      closest = curve[i]!
    }
  }
  return round3(Math.max(closest.raw, closest.smoothed))
}

function buildInMemoryPacingBlueprint(
  chapters: readonly PreparedChapter[],
  preset: ReaderGenrePreset,
  external?: PacingBlueprintStore,
): PacingBlueprintStore {
  const base = external
    ? {
        ...external,
        maxConsecutiveSuppression: preset.maxSuppressionStreak,
        chapterTelemetry: { ...external.chapterTelemetry },
      }
    : {
        ...createEmptyPacingBlueprintStore(),
        maxConsecutiveSuppression: preset.maxSuppressionStreak,
      }

  for (const ch of chapters) {
    const key = String(ch.chapterNumber)
    const existing = base.chapterTelemetry[key]
    const defaultDeltas: PacingDeltaDimension[] = ch.lexical.hasSubstantiveDelta ? ["crisis"] : []
    base.chapterTelemetry[key] = {
      ...existing,
      chapterNumber: ch.chapterNumber,
      wordCount: existing?.wordCount ?? Math.max(1, countNonWs(ch.body)),
      tone: ch.lexical.tone,
      hasActionFight: ch.lexical.hasActionFight,
      deltaDimensions: existing?.deltaDimensions ?? defaultDeltas,
    }
  }

  return base
}

interface PreparedChapter {
  readonly chapterNumber: number
  readonly title?: string
  readonly body: string
  readonly paragraphs: readonly string[]
  readonly dialogueRatio: number
  readonly lexical: ChapterLexicalSignals
  readonly rhythm: ParagraphRhythmReport
  readonly slop: SlopReport
  readonly aiSignature: StatisticalAiSignature
  readonly noDialogue: NonDialogueDetection
  readonly exposition: ExpositionDetection
}

function prepareChapters(
  chapters: readonly ReaderPatienceChapterInput[],
  preset: ReaderGenrePreset,
  externalBlueprint?: PacingBlueprintStore,
): PreparedChapter[] {
  const sorted = chapters
    .filter((ch) => Number.isFinite(ch.chapterNumber) && ch.chapterNumber > 0)
    .map((ch, idx) => ({ ch, idx }))
    .sort((a, b) => a.ch.chapterNumber - b.ch.chapterNumber || a.idx - b.idx)
    .map((item) => item.ch)

  return sorted.map((ch) => {
    const body = stripFrontmatter(ch.text ?? "")
    const paragraphs = splitParagraphs(body)
    const bpEntry = externalBlueprint?.chapterTelemetry[String(ch.chapterNumber)]
    const lexical = inferChapterLexicalSignals(ch, body, bpEntry)
    const rhythm = analyzeParagraphRhythm(body, { maxNonDialogueParaChars: preset.maxNonDialogueChars })
    const slop = slopScore(body)
    const aiSignature = scoreStatisticalAiSignature(body)
    const noDialogue = detectLongNoDialogueSlice(paragraphs, rhythm, preset.maxNonDialogueChars)
    const exposition = detectExpositionWallSlice(paragraphs, preset)
    return {
      chapterNumber: Math.floor(ch.chapterNumber),
      title: ch.title?.trim() ? ch.title.trim() : undefined,
      body,
      paragraphs,
      dialogueRatio: measureDialogueRatio(body),
      lexical,
      rhythm,
      slop,
      aiSignature,
      noDialogue,
      exposition,
    }
  })
}

function computeSuppressionDrain(
  ch: PreparedChapter,
  consecutiveSuppression: number,
  zeroDeltaStreak: number,
  preset: ReaderGenrePreset,
): number {
  let raw = 0
  if (ch.lexical.tone === "suppress") {
    raw += 6 + Math.max(0, consecutiveSuppression - 1) * 4.5
    if (consecutiveSuppression > preset.maxSuppressionStreak) raw += 5
  } else if (ch.lexical.tone === "neutral" && consecutiveSuppression > preset.maxSuppressionStreak) {
    raw += 4.5
  }
  if (zeroDeltaStreak >= 3) {
    raw += 4
  }
  return round1(raw * preset.suppressionPenaltyMultiplier)
}

function computeDialogueDrain(
  ch: PreparedChapter,
  preset: ReaderGenrePreset,
): { longNoDialogue: number; rhythmTofu: number } {
  let rawNoDialogue = 0
  if (ch.noDialogue.triggered) {
    const overshoot = Math.max(0, ch.noDialogue.worstChars - preset.maxNonDialogueChars)
    rawNoDialogue = clamp(6 + overshoot / 35, 6, 16)
  } else if (countNonWs(ch.body) >= 350 && ch.dialogueRatio < 0.05) {
    rawNoDialogue = 3.5
  }
  const hasTofuBlock = ch.rhythm.findings.some((f) => f.code === "para_sd_tofu_block")
  return {
    longNoDialogue: round1(rawNoDialogue * preset.dialogueStarvationMultiplier),
    rhythmTofu: hasTofuBlock ? 4 : 0,
  }
}

function computeAiSlopDrain(ch: PreparedChapter, preset: ReaderGenrePreset): number {
  const penaltyExcess = Math.max(0, ch.slop.slopPenalty - 2.2)
  const sigExcess = Math.max(0, ch.aiSignature.score0to1 - 0.3)
  if (penaltyExcess === 0 && sigExcess === 0) return 0
  const raw = clamp(penaltyExcess * 2.1 + sigExcess * 18, 0, 18)
  return round1(raw * preset.aiSlopPenaltyMultiplier)
}

function computeExpositionDrain(ch: PreparedChapter, preset: ReaderGenrePreset): number {
  if (!ch.exposition.triggered) return 0
  const runExcess = Math.max(0, ch.exposition.maxRun - preset.maxExpositionRun + 1)
  const raw = clamp(6 + runExcess * 3.2, 6, 16)
  return round1(raw * preset.expositionPenaltyMultiplier)
}

function computeThrillRecovery(
  ch: PreparedChapter,
  thrillTension: number,
  hasHighPoison: boolean,
  hasAnyPoison: boolean,
  preset: ReaderGenrePreset,
): number {
  let base = 0
  if (ch.lexical.tone === "climax") {
    base = 12 + thrillTension * 7 + ch.lexical.thrillIntensity * 5
  } else if (ch.lexical.tone === "release") {
    base = 8 + thrillTension * 6 + ch.lexical.thrillIntensity * 4
  } else if (ch.lexical.tone === "neutral") {
    base = thrillTension * 4.5 + ch.lexical.thrillIntensity * 4 + (hasAnyPoison ? 0 : 2.5)
  } else {
    base = Math.min(3, thrillTension * 2)
  }
  const scaled = clamp(base * preset.thrillRecoveryMultiplier, 0, 24)
  return round1(hasHighPoison ? scaled * 0.65 : scaled)
}

function collectChapterPoisonPoints(args: {
  ch: PreparedChapter
  preset: ReaderGenrePreset
  consecutiveSuppression: number
  fuse03Tripped: boolean
  drain: PatienceDrainBreakdown
}): DropoffPoisonPoint[] {
  const { ch, preset, consecutiveSuppression, fuse03Tripped, drain } = args
  const out: DropoffPoisonPoint[] = []

  if (fuse03Tripped || consecutiveSuppression > preset.maxSuppressionStreak) {
    const loc = locateSuppressionExcerpt(ch.paragraphs, ch.body)
    const severe = consecutiveSuppression >= preset.maxSuppressionStreak + 1.5
    out.push({
      id: `ch${ch.chapterNumber}-consecutive_suppression`,
      chapterNumber: ch.chapterNumber,
      ...(ch.title ? { chapterTitle: ch.title } : {}),
      kind: "consecutive_suppression",
      severity: severe ? "high" : "medium",
      priority: "P2",
      blocksConsistencyGate: false,
      blocksAntiAiGate: false,
      patienceImpact: drain.suppression,
      paragraphRange: loc.range,
      metricValue: round1(consecutiveSuppression),
      thresholdValue: preset.maxSuppressionStreak,
      excerpt: loc.excerpt,
      detail: `Consecutive suppression streak reached ${round1(consecutiveSuppression)} chapters (preset threshold <= ${preset.maxSuppressionStreak}).`,
      suggestion: "Insert a concrete micro-payoff, counterattack, or status reversal before extending pressure further.",
    })
  }

  if (ch.noDialogue.triggered) {
    const severe = ch.noDialogue.worstChars >= Math.round(preset.maxNonDialogueChars * 1.45)
    out.push({
      id: `ch${ch.chapterNumber}-long_no_dialogue`,
      chapterNumber: ch.chapterNumber,
      ...(ch.title ? { chapterTitle: ch.title } : {}),
      kind: "long_no_dialogue",
      severity: severe ? "high" : "medium",
      priority: "P2",
      blocksConsistencyGate: false,
      blocksAntiAiGate: false,
      patienceImpact: drain.longNoDialogue,
      paragraphRange: ch.noDialogue.range,
      metricValue: ch.noDialogue.worstChars,
      thresholdValue: preset.maxNonDialogueChars,
      excerpt: ch.noDialogue.excerpt,
      detail: `Non-dialogue narrative block reached ${ch.noDialogue.worstChars} chars (preset threshold <= ${preset.maxNonDialogueChars}).`,
      suggestion: "Break the long narration block with live dialogue exchange, physical reaction, or beat-level white space.",
    })
  }

  const aiTriggered =
    ch.slop.slopPenalty >= preset.aiSlopWarnPenalty
    || ch.aiSignature.score0to1 >= preset.aiSignatureWarnScore
  if (aiTriggered) {
    const loc = locateWorstAiSlopParagraph(ch.paragraphs, ch.body)
    const severe = ch.slop.slopPenalty >= preset.aiSlopWarnPenalty + 2.2 || ch.aiSignature.score0to1 >= 0.66
    const topKeywords = [...ch.slop.tier1Hits, ...ch.slop.tier2Hits, ...ch.slop.tier3Hits]
      .slice(0, 3)
      .map((h) => h.kw)
      .join(", ")
    const kwNote = topKeywords ? ` (hits: ${topKeywords})` : ""
    out.push({
      id: `ch${ch.chapterNumber}-high_ai_slop`,
      chapterNumber: ch.chapterNumber,
      ...(ch.title ? { chapterTitle: ch.title } : {}),
      kind: "high_ai_slop",
      severity: severe ? "high" : "medium",
      priority: "P2",
      blocksConsistencyGate: false,
      blocksAntiAiGate: false,
      patienceImpact: drain.aiSlop,
      paragraphRange: loc.range,
      metricValue: round1(ch.slop.slopPenalty),
      thresholdValue: preset.aiSlopWarnPenalty,
      excerpt: loc.excerpt,
      detail: `Mechanical slop penalty ${round1(ch.slop.slopPenalty)}/10 and statistical AI signature ${ch.aiSignature.score0to1.toFixed(2)}${kwNote}.`,
      suggestion: "Replace formulaic AI transitions and summary phrasing with concrete sensory actions and character-specific voice.",
    })
  }

  if (ch.exposition.triggered) {
    const severe =
      ch.exposition.maxRun >= preset.maxExpositionRun + 1
      || ch.exposition.worstSingleChars >= Math.round(preset.maxSingleExpositionChars * 1.4)
    const metricVal = ch.exposition.maxRun >= preset.maxExpositionRun
      ? ch.exposition.maxRun
      : ch.exposition.worstSingleChars
    const thresholdVal = ch.exposition.maxRun >= preset.maxExpositionRun
      ? preset.maxExpositionRun
      : preset.maxSingleExpositionChars
    out.push({
      id: `ch${ch.chapterNumber}-exposition_wall`,
      chapterNumber: ch.chapterNumber,
      ...(ch.title ? { chapterTitle: ch.title } : {}),
      kind: "exposition_wall",
      severity: severe ? "high" : "medium",
      priority: "P2",
      blocksConsistencyGate: false,
      blocksAntiAiGate: false,
      patienceImpact: drain.exposition,
      paragraphRange: ch.exposition.range,
      metricValue: metricVal,
      thresholdValue: thresholdVal,
      excerpt: ch.exposition.excerpt,
      detail: `Detected consecutive exposition wall (${ch.exposition.maxRun} paragraphs, max single ${ch.exposition.worstSingleChars} chars).`,
      suggestion: "Convert worldbuilding/rule dumps into conflict-driven dialogue or reveal rules gradually through live decisions.",
    })
  }

  return out
}

function classifyChapterRisk(
  patienceAfter: number,
  chapterPoisons: readonly DropoffPoisonPoint[],
  preset: ReaderGenrePreset,
): ChapterDropoffRisk {
  const highCount = chapterPoisons.filter((p) => p.severity === "high").length
  if (patienceAfter <= preset.criticalThreshold || highCount >= 2) return "critical"
  if (patienceAfter <= preset.dangerThreshold || chapterPoisons.length > 0) return "warning"
  return "healthy"
}

function summarizeReport(
  initialPatience: number,
  points: readonly ReaderPatiencePoint[],
  poisonPoints: readonly DropoffPoisonPoint[],
  preset: ReaderGenrePreset,
): ReaderPatienceSummary {
  const counts: Record<DropoffPoisonKind, number> = {
    consecutive_suppression: 0,
    long_no_dialogue: 0,
    high_ai_slop: 0,
    exposition_wall: 0,
  }
  for (const p of poisonPoints) counts[p.kind] += 1

  if (points.length === 0) {
    return {
      chapterCount: 0,
      startPatience: initialPatience,
      endPatience: initialPatience,
      minPatience: initialPatience,
      minPatienceChapter: null,
      avgPatience: initialPatience,
      highRiskChapterCount: 0,
      poisonCountsByKind: counts,
      totalPoisonCount: 0,
      dropoffRiskLevel: "healthy",
    }
  }

  let minPatience = Infinity
  let minPatienceChapter: number | null = null
  let sum = 0
  let highRiskChapterCount = 0

  for (const pt of points) {
    sum += pt.patienceAfter
    if (pt.patienceAfter < minPatience) {
      minPatience = pt.patienceAfter
      minPatienceChapter = pt.chapterNumber
    }
    if (pt.riskLevel === "critical") highRiskChapterCount += 1
  }

  const endPatience = points[points.length - 1]!.patienceAfter
  const dropoffRiskLevel: ChapterDropoffRisk =
    highRiskChapterCount > 0 || minPatience <= preset.criticalThreshold
      ? "critical"
      : minPatience <= preset.dangerThreshold || poisonPoints.length > 0
        ? "warning"
        : "healthy"

  return {
    chapterCount: points.length,
    startPatience: initialPatience,
    endPatience,
    minPatience: round1(minPatience),
    minPatienceChapter,
    avgPatience: round1(sum / points.length),
    highRiskChapterCount,
    poisonCountsByKind: counts,
    totalPoisonCount: poisonPoints.length,
    dropoffRiskLevel,
  }
}

/**
 * 100% 确定性零 LLM 读者耐心余额曲线与弃书毒点模拟器（Issue #133.2）。
 *
 * 复用 pacing-blueprint、thrill-quantifier、paragraph-rhythm-gate、
 * statistical-ai-signature、mechanical-slop-detector 信号，递推每章耐心余额（0–100）
 * 并提取高危毒点切片。严格 P2 诊断级，绝不覆盖 P0 Consistency / P1 Anti-AI。
 */
export function simulateReaderPatienceCurve(
  chapters: readonly ReaderPatienceChapterInput[],
  options: ReaderPatienceSimulationOptions = {},
): ReaderPatienceReport {
  const preset = getReaderGenrePreset(options.preset)
  const initialPatience = round1(clamp(options.initialPatience ?? preset.initialPatience, 0, 100))
  const prepared = prepareChapters(chapters, preset, options.pacingBlueprint)

  if (prepared.length === 0) {
    return {
      presetId: preset.id,
      preset,
      initialPatience,
      points: [],
      poisonPoints: [],
      summary: summarizeReport(initialPatience, [], [], preset),
      thrillCurve: [],
      gatePolicy: READER_PATIENCE_GATE_POLICY,
    }
  }

  const blueprint = buildInMemoryPacingBlueprint(prepared, preset, options.pacingBlueprint)
  const thrillResult =
    options.thrillResult
    ?? quantifyThrill(options.beatModel ?? buildBeatModelFromChapters(prepared))

  const points: ReaderPatiencePoint[] = []
  const allPoisons: DropoffPoisonPoint[] = []
  let currentPatience = initialPatience
  const total = prepared.length

  prepared.forEach((ch, idx) => {
    const cadence = evaluatePacingCadence({ chapterNumber: ch.chapterNumber, blueprint })
    const fuse03 = cadence.fuses.find((f) => f.id === "FUSE-03")
    const consecutiveSuppression = cadence.metrics.consecutiveSuppression
    const zeroDeltaStreak = cadence.metrics.zeroDeltaStreak
    const posRatio = total === 1 ? 0.5 : idx / (total - 1)
    const thrillTension = sampleTensionAtRatio(thrillResult.tensionCurve, posRatio)

    const suppression = computeSuppressionDrain(ch, consecutiveSuppression, zeroDeltaStreak, preset)
    const { longNoDialogue, rhythmTofu } = computeDialogueDrain(ch, preset)
    const aiSlop = computeAiSlopDrain(ch, preset)
    const exposition = computeExpositionDrain(ch, preset)
    const drainBreakdown: PatienceDrainBreakdown = {
      suppression,
      longNoDialogue,
      aiSlop,
      exposition,
      rhythmTofu,
    }

    const chapterPoisons = collectChapterPoisonPoints({
      ch,
      preset,
      consecutiveSuppression,
      fuse03Tripped: fuse03?.tripped === true,
      drain: drainBreakdown,
    })
    const hasHighPoison = chapterPoisons.some((p) => p.severity === "high")
    const thrillRecovery = computeThrillRecovery(
      ch,
      thrillTension,
      hasHighPoison,
      chapterPoisons.length > 0,
      preset,
    )

    const totalDrain = round1(suppression + longNoDialogue + aiSlop + exposition + rhythmTofu)
    const netDelta = round1(thrillRecovery - totalDrain)
    const patienceBefore = currentPatience
    const patienceAfter = round1(clamp(patienceBefore + netDelta, 0, 100))
    currentPatience = patienceAfter

    allPoisons.push(...chapterPoisons)
    points.push({
      chapterNumber: ch.chapterNumber,
      ...(ch.title ? { title: ch.title } : {}),
      patienceBefore,
      patienceAfter,
      netDelta,
      thrillRecovery,
      totalDrain,
      drainBreakdown,
      tone: ch.lexical.tone,
      consecutiveSuppression: round1(consecutiveSuppression),
      zeroDeltaStreak,
      thrillTension,
      aiSignatureScore: ch.aiSignature.score0to1,
      slopPenalty: round1(ch.slop.slopPenalty),
      maxNonDialogueChars: ch.noDialogue.worstChars,
      dialogueRatio: ch.dialogueRatio,
      expositionRunMax: ch.exposition.maxRun,
      riskLevel: classifyChapterRisk(patienceAfter, chapterPoisons, preset),
      poisonCount: chapterPoisons.length,
    })
  })

  const sortedPoisons = [...allPoisons].sort((a, b) => {
    const sevRank = (s: DropoffPoisonSeverity) => (s === "high" ? 0 : 1)
    return sevRank(a.severity) - sevRank(b.severity)
      || a.chapterNumber - b.chapterNumber
      || a.kind.localeCompare(b.kind)
  })

  return {
    presetId: preset.id,
    preset,
    initialPatience,
    points,
    poisonPoints: sortedPoisons,
    summary: summarizeReport(initialPatience, points, sortedPoisons, preset),
    thrillCurve: thrillResult.tensionCurve,
    gatePolicy: READER_PATIENCE_GATE_POLICY,
  }
}

/**
 * 独立导出：扫描章节集合中的高危弃书毒点切片（与 `simulateReaderPatienceCurve` 共享完全一致的确定性规则）。
 */
export function detectDropoffPoisonPoints(
  chapters: readonly ReaderPatienceChapterInput[],
  options: ReaderPatienceSimulationOptions = {},
): DropoffPoisonPoint[] {
  return [...simulateReaderPatienceCurve(chapters, options).poisonPoints]
}
