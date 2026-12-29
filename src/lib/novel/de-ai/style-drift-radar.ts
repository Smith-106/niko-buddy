// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * style-drift-radar.ts — Wave 3C (Issue #104-3) 24 维实时风格漂移雷达与黄金三章/免费三十章留存审计。
 * 100% 零 LLM 确定性模块：单章 + 5 章滑窗漂移雷达、黄金三章/免费期留存审计、只读项目启动体检。
 */

import { listDirectory, readFile } from "@/commands/fs"
import { parseFrontmatter } from "@/lib/frontmatter"
import { normalizePath } from "@/lib/path-utils"
import { isFileNotFoundError, logger, toErrorMessage } from "@/lib/utils"
import type { FileNode } from "@/types/wiki"
import type { BookStyleProfile } from "../book-analysis/types"
import { parseChapterNumber } from "../chapter/chapter-meta"
import { extractChapterNumber, flattenMdFilesBase } from "../chapter/chapter-utils"
import {
  inspectWritingStyleCorruption,
  loadWritingStyleStore,
  type WritingStyleCorruptionReport,
  type WritingStylePreset,
} from "../skills/writing-style-store"
import { slopScore } from "./mechanical-slop-detector"
import { analyzeParagraphRhythm } from "./paragraph-rhythm-gate"
import {
  evaluateStyleDimensions24,
  type StyleDimension24Group,
  type StyleDimension24Key,
  type StyleDimension24Meta,
  type StyleDimensions24Report,
} from "./style-dual-mode"

const LOG_SCOPE = "style-drift-radar"
const MIN_WORDS_FOR_DIALOGUE_CHECK = 40
const MIN_PARAS_FOR_SD_CHECK = 3
const READ_CONCURRENCY = 8

const CONFLICT_CUE_RE =
  /(?:危|杀|血|死|债|退婚|追杀|失踪|突变|爆炸|崩|裂|逼|夺|抢|赌|契约|通缉|悬赏|审讯|警告|异变|警报|倒计时|任务|觉醒|秘密|背叛|陷阱|交易|筹码|底牌|证据|真相|闯入|拔剑|拔刀|扣动|冷笑|质问)/
const HOOK_CUE_RE =
  /(?:然而|就在这时|下一秒|突然|骤然|猛然|门外|身后|屏幕|信封|纸条|名字|声音|脚步声|敲门声|血迹|亮起|响起|睁开|抬头|脸色骤变|瞳孔骤缩|不对|等等|是谁|怎么可能|竟然|居然|原来|还没结束|只见|赫然)/
const DIALOGUE_END_RE = /[“"「『][^”"」』]*[？！?!…][”"」』]/

export interface StyleDriftChapterSample { chapterNumber: number; text: string }
export type Baseline24DInput =
  | StyleDimensions24Report | BookStyleProfile | Record<StyleDimension24Key, number> | null | undefined

export interface StyleDriftRadarThresholds {
  maxAbstractEmotionDensity?: number
  maxAbstractEmotionDelta?: number
  minDialogueRatio?: number
  maxSlopPenalty?: number
  maxAiSlopDensity?: number
  minParaSd?: number
  dimensionDriftRatio?: number
  topDriftedDimensions?: number
  rollingWindowSize?: number
  watchScoreThreshold?: number
  driftedScoreThreshold?: number
}
export interface StyleDriftRadarInput {
  chapterNumber: number
  text: string
  baseline24D?: Baseline24DInput
  recentChapterTexts?: readonly StyleDriftChapterSample[]
  thresholds?: StyleDriftRadarThresholds
}
export interface StyleLiveMetrics {
  metrics24D: Record<StyleDimension24Key, number>
  dialogueRatio: number
  abstractEmotionDensity: number
  slopPenalty: number
  aiSlopDensity: number
  paraSd: number
  avgSentenceLen: number
}
export interface ChapterLiveStyleSnapshot extends StyleLiveMetrics {
  chapterNumber: number
  wordCount: number
  paragraphCount: number
  report24D: StyleDimensions24Report
}
export interface RollingWindowStyleSnapshot extends StyleLiveMetrics {
  windowSize: number
  chapterNumbers: number[]
}
export interface StyleDriftDimensionDeviation {
  dimension: StyleDimension24Key
  label: string
  group: StyleDimension24Group
  unit: StyleDimension24Meta["unit"]
  baselineValue: number
  currentValue: number
  currentDelta: number
  currentRelDrift: number
  rollingValue: number
  rollingDelta: number
  rollingRelDrift: number
  drifted: boolean
}

export type StyleDriftAlertCode =
  | "abstract_emotion_creep" | "dialogue_ratio_low" | "slop_resurgence" | "para_sd_collapse" | "dimension_drift"
export type StyleDriftAlertSeverity = "warning" | "error"
export type StyleDriftAlertScope = "single_chapter" | "rolling_5_chapter" | "both"
export type StyleDriftStatus = "healthy" | "watch" | "drifted"
export type SlopTrendDirection = "improving" | "stable" | "worsening"
export type GoldenPeriodRetentionStatus = "strong" | "watch" | "at_risk"

export interface StyleDriftRadarAlert {
  code: StyleDriftAlertCode
  severity: StyleDriftAlertSeverity
  scope: StyleDriftAlertScope
  dimension?: StyleDimension24Key
  metricValue: number
  rollingValue?: number
  baselineValue?: number
  threshold: number
  message: string
}
export interface StyleDriftRadarReport {
  schemaVersion: 1
  chapterNumber: number
  hasBaseline: boolean
  currentChapter: ChapterLiveStyleSnapshot
  rolling5Chapter: RollingWindowStyleSnapshot
  baselineDeviations: StyleDriftDimensionDeviation[]
  alerts: StyleDriftRadarAlert[]
  driftScore: number
  status: StyleDriftStatus
  summary: string
}
export interface GoldenPeriodRetentionOptions {
  minDialogueRatio?: number
  minParaSd?: number
  maxSlopPenalty?: number
}
export interface GoldenThreeAudit {
  coveredChapters: number[]; coveredCount: number; expectedCount: 3; complete: boolean
  conflictChapterCount: number; hookChapterCount: number
  conflictPresenceRatio: number; hookPresenceRatio: number
  avgDialogueRatio: number; dialogueFloorPassed: boolean
  avgParaSd: number; rhythmHealthy: boolean
  avgSlopPenalty: number; slopClean: boolean
  score: number; findings: string[]
}
export interface FreeThirtyAudit {
  coveredChapters: number[]; coveredCount: number; expectedCount: 30; coverageRatio: number
  avgDialogueRatio: number; minDialogueRatio: number; dialogueFloorViolations: number[]
  avgSlopPenalty: number; maxSlopPenalty: number; slopTrend: SlopTrendDirection
  hookPresenceRatio: number
  avgParaSd: number; minParaSd: number; paraSdCollapseChapters: number[]; paraSdStability: number
  score: number; findings: string[]
}
export interface GoldenPeriodRetentionReport {
  schemaVersion: 1
  goldenThree: GoldenThreeAudit
  freeThirty: FreeThirtyAudit
  score: number
  status: GoldenPeriodRetentionStatus
  findings: string[]
}
export interface StyleSchemaHealth {
  healthy: boolean; exists: boolean; corruptionDetected: boolean
  corruptedSampleCount: number; parseError: string | null
  issues: string[]; repairHint?: string
}
export interface ProjectStyleDriftAuditDeps {
  listDirectory?: typeof listDirectory
  readFile?: typeof readFile
  inspectWritingStyleCorruption?: typeof inspectWritingStyleCorruption
  loadWritingStyleStore?: typeof loadWritingStyleStore
}
export interface ProjectStyleDriftAuditOptions {
  thresholds?: StyleDriftRadarThresholds
  retentionOptions?: GoldenPeriodRetentionOptions
  targetChapterNumber?: number
  /** 是否执行黄金三章/免费三十章全量留存扫描；快速审校/bundle 路径传 false 仅扫描近期滑窗。默认 true 保持全量兼容。 */
  includeRetention?: boolean
  /** 覆盖快速窗口扫描读取的近期正式章节数量（默认跟随 thresholds.rollingWindowSize = 5）。 */
  windowChapters?: number
  /** 跳过进程级内存 24D 基线缓存（主要用于测试或强制重算）。 */
  bypassCache?: boolean
  deps?: ProjectStyleDriftAuditDeps
}
export interface ProjectStyleDriftAuditReport {
  schemaVersion: 1; projectPath: string; scannedChapterCount: number; latestChapterNumber: number | null
  totalDiscoveredChapterCount?: number
  baselinePresetId: string | null; baselinePresetName: string | null; hasBaseline24D: boolean
  resolvedBaseline24D?: Record<StyleDimension24Key, number> | null
  recentChapterSamples?: StyleDriftChapterSample[]
  retentionSkipped?: boolean
  schemaHealth: StyleSchemaHealth; driftRadar: StyleDriftRadarReport | null
  goldenPeriodRetention: GoldenPeriodRetentionReport
  unreadableFiles: Array<{ filePath: string; error: string }>
  warnings: string[]; summary: string
}

type ResolvedDriftThresholds = Required<StyleDriftRadarThresholds>
const DEFAULT_THRESHOLDS: ResolvedDriftThresholds = {
  maxAbstractEmotionDensity: 4, maxAbstractEmotionDelta: 2, minDialogueRatio: 0.25,
  maxSlopPenalty: 3.5, maxAiSlopDensity: 3, minParaSd: 18, dimensionDriftRatio: 0.45,
  topDriftedDimensions: 5, rollingWindowSize: 5, watchScoreThreshold: 20, driftedScoreThreshold: 45,
}

const round3 = (n: number): number => Math.round(n * 1000) / 1000
const clamp = (n: number, min: number, max: number): number => Math.max(min, Math.min(max, n))
const countNonWhitespace = (text: string): number => text.replace(/\s+/g, "").length
const meanOf = (values: readonly number[]): number =>
  values.length === 0 ? 0 : values.reduce((sum, n) => sum + n, 0) / values.length
const isPlainRecord = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === "object" && !Array.isArray(v)
const resolveScope = (sHit: boolean, rHit: boolean): StyleDriftAlertScope =>
  sHit && rHit ? "both" : sHit ? "single_chapter" : "rolling_5_chapter"
const dimensionDriftFloor = (unit: StyleDimension24Meta["unit"]): number =>
  unit === "ratio" ? 0.15 : unit === "chars" ? 4 : unit === "per_100" ? 1.5 : 8

function resolveThresholds(input?: StyleDriftRadarThresholds): ResolvedDriftThresholds {
  const merged: ResolvedDriftThresholds = { ...DEFAULT_THRESHOLDS, ...(input ?? {}) }
  return {
    ...merged,
    topDriftedDimensions: Math.max(1, merged.topDriftedDimensions),
    rollingWindowSize: clamp(merged.rollingWindowSize, 1, 20),
  }
}

function resolveBaseline24Metrics(baseline?: Baseline24DInput): Record<StyleDimension24Key, number> | null {
  if (!baseline || !isPlainRecord(baseline)) return null
  if ("dimensionCount" in baseline && "metrics" in baseline && isPlainRecord(baseline.metrics)) {
    return baseline.metrics as Record<StyleDimension24Key, number>
  }
  if ("dimensions24" in baseline && isPlainRecord(baseline.dimensions24) && isPlainRecord(baseline.dimensions24.metrics)) {
    return baseline.dimensions24.metrics as Record<StyleDimension24Key, number>
  }
  if ("samples" in baseline && Array.isArray(baseline.samples)) {
    const joined = baseline.samples.filter((s): s is string => typeof s === "string").join("\n\n").trim()
    return joined ? evaluateStyleDimensions24(joined).metrics : null
  }
  if (typeof baseline.avgSentenceLength === "number" && typeof baseline.dialogueRatio === "number") {
    return baseline as unknown as Record<StyleDimension24Key, number>
  }
  return null
}

function buildChapterSnapshot(chapterNumber: number, text: string): ChapterLiveStyleSnapshot {
  const report24D = evaluateStyleDimensions24(text)
  const slop = slopScore(text)
  const rhythm = analyzeParagraphRhythm(text)
  return {
    chapterNumber, wordCount: countNonWhitespace(text), paragraphCount: rhythm.paragraphCount,
    metrics24D: report24D.metrics, report24D,
    dialogueRatio: report24D.metrics.dialogueRatio,
    abstractEmotionDensity: report24D.metrics.abstractEmotionRatio,
    slopPenalty: round3(slop.slopPenalty),
    aiSlopDensity: report24D.metrics.aiSlopDensity,
    paraSd: round3(rhythm.paraSd),
    avgSentenceLen: report24D.metrics.avgSentenceLength,
  }
}

function collectRollingWindowSnapshots(
  current: ChapterLiveStyleSnapshot,
  recentChapterTexts: readonly StyleDriftChapterSample[] | undefined,
  windowSize: number,
): ChapterLiveStyleSnapshot[] {
  const byChapter = new Map<number, StyleDriftChapterSample>()
  for (const item of recentChapterTexts ?? []) {
    if (Number.isFinite(item.chapterNumber) && item.chapterNumber !== current.chapterNumber) {
      byChapter.set(item.chapterNumber, item)
    }
  }
  const previous = Array.from(byChapter.values())
    .sort((a, b) => b.chapterNumber - a.chapterNumber)
    .slice(0, Math.max(0, windowSize - 1))
    .map((item) => buildChapterSnapshot(item.chapterNumber, item.text))
  return [...previous, current].sort((a, b) => a.chapterNumber - b.chapterNumber)
}

function aggregateRollingSnapshot(snapshots: readonly ChapterLiveStyleSnapshot[]): RollingWindowStyleSnapshot {
  const keys = snapshots[0]!.report24D.dimensions.map((d) => d.id)
  const metrics24D = Object.fromEntries(
    keys.map((key) => [key, round3(meanOf(snapshots.map((s) => s.metrics24D[key])))]),
  ) as Record<StyleDimension24Key, number>
  return {
    windowSize: snapshots.length,
    chapterNumbers: snapshots.map((s) => s.chapterNumber),
    metrics24D,
    dialogueRatio: round3(meanOf(snapshots.map((s) => s.dialogueRatio))),
    abstractEmotionDensity: round3(meanOf(snapshots.map((s) => s.abstractEmotionDensity))),
    slopPenalty: round3(meanOf(snapshots.map((s) => s.slopPenalty))),
    aiSlopDensity: round3(meanOf(snapshots.map((s) => s.aiSlopDensity))),
    paraSd: round3(meanOf(snapshots.map((s) => s.paraSd))),
    avgSentenceLen: round3(meanOf(snapshots.map((s) => s.avgSentenceLen))),
  }
}

function computeBaselineDeviations(
  current: ChapterLiveStyleSnapshot,
  rolling: RollingWindowStyleSnapshot,
  baseline: Record<StyleDimension24Key, number> | null,
  driftThreshold: number,
): StyleDriftDimensionDeviation[] {
  if (!baseline) return []
  return current.report24D.dimensions
    .map((meta) => {
      const base = baseline[meta.id] ?? 0
      const cur = current.metrics24D[meta.id]
      const roll = rolling.metrics24D[meta.id]
      const denom = Math.max(Math.abs(base), dimensionDriftFloor(meta.unit))
      const currentDelta = round3(cur - base)
      const rollingDelta = round3(roll - base)
      const currentRelDrift = round3(Math.abs(currentDelta) / denom)
      const rollingRelDrift = round3(Math.abs(rollingDelta) / denom)
      return {
        dimension: meta.id, label: meta.label, group: meta.group, unit: meta.unit,
        baselineValue: round3(base), currentValue: cur, currentDelta, currentRelDrift,
        rollingValue: roll, rollingDelta, rollingRelDrift,
        drifted: currentRelDrift > driftThreshold || rollingRelDrift > driftThreshold,
      }
    })
    .sort((a, b) => Math.max(b.currentRelDrift, b.rollingRelDrift) - Math.max(a.currentRelDrift, a.rollingRelDrift) || a.dimension.localeCompare(b.dimension))
}

function buildAbstractEmotionAlert(
  cur: ChapterLiveStyleSnapshot, roll: RollingWindowStyleSnapshot,
  base: Record<StyleDimension24Key, number> | null, cfg: ResolvedDriftThresholds,
): StyleDriftRadarAlert | null {
  const bVal = base?.abstractEmotionRatio
  const deltaHit = (v: number): boolean => bVal !== undefined && v >= 2 && v - bVal > cfg.maxAbstractEmotionDelta
  const sHit = cur.abstractEmotionDensity > cfg.maxAbstractEmotionDensity || deltaHit(cur.abstractEmotionDensity)
  const rHit = roll.windowSize >= 2 && (roll.abstractEmotionDensity > cfg.maxAbstractEmotionDensity || deltaHit(roll.abstractEmotionDensity))
  if (!sHit && !rHit) return null
  return {
    code: "abstract_emotion_creep",
    severity: Math.max(cur.abstractEmotionDensity, roll.abstractEmotionDensity) >= cfg.maxAbstractEmotionDensity * 1.75 ? "error" : "warning",
    scope: resolveScope(sHit, rHit), dimension: "abstractEmotionRatio",
    metricValue: cur.abstractEmotionDensity, rollingValue: roll.abstractEmotionDensity,
    ...(bVal !== undefined ? { baselineValue: round3(bVal) } : {}),
    threshold: cfg.maxAbstractEmotionDensity,
    message: `抽象情绪直述密度攀升（单章 ${cur.abstractEmotionDensity}/千字，近${roll.windowSize}章均 ${roll.abstractEmotionDensity}/千字，阈值 ≤${cfg.maxAbstractEmotionDensity}）`,
  }
}

function buildDialogueRatioAlert(
  cur: ChapterLiveStyleSnapshot, roll: RollingWindowStyleSnapshot,
  base: Record<StyleDimension24Key, number> | null, cfg: ResolvedDriftThresholds,
): StyleDriftRadarAlert | null {
  const sHit = cur.wordCount >= MIN_WORDS_FOR_DIALOGUE_CHECK && cur.dialogueRatio < cfg.minDialogueRatio
  const rHit = roll.windowSize >= 2 && roll.dialogueRatio < cfg.minDialogueRatio
  if (!sHit && !rHit) return null
  const low = rHit ? Math.min(cur.dialogueRatio, roll.dialogueRatio) : cur.dialogueRatio
  return {
    code: "dialogue_ratio_low",
    severity: low < cfg.minDialogueRatio * 0.5 ? "error" : "warning",
    scope: resolveScope(sHit, rHit), dimension: "dialogueRatio",
    metricValue: cur.dialogueRatio, rollingValue: roll.dialogueRatio,
    ...(base ? { baselineValue: round3(base.dialogueRatio) } : {}),
    threshold: cfg.minDialogueRatio,
    message: `对话占比跌破底线（单章 ${(cur.dialogueRatio * 100).toFixed(1)}%，近${roll.windowSize}章均 ${(roll.dialogueRatio * 100).toFixed(1)}%，底线 ≥${(cfg.minDialogueRatio * 100).toFixed(0)}%）`,
  }
}

function buildSlopResurgenceAlert(
  cur: ChapterLiveStyleSnapshot, roll: RollingWindowStyleSnapshot,
  base: Record<StyleDimension24Key, number> | null, cfg: ResolvedDriftThresholds,
): StyleDriftRadarAlert | null {
  const sHit = cur.slopPenalty >= cfg.maxSlopPenalty || cur.aiSlopDensity >= cfg.maxAiSlopDensity
  const rHit = roll.windowSize >= 2 && (roll.slopPenalty >= cfg.maxSlopPenalty || roll.aiSlopDensity >= cfg.maxAiSlopDensity)
  if (!sHit && !rHit) return null
  const severe = Math.max(cur.slopPenalty, roll.slopPenalty) >= 5.5 || Math.max(cur.aiSlopDensity, roll.aiSlopDensity) >= 6
  return {
    code: "slop_resurgence", severity: severe ? "error" : "warning",
    scope: resolveScope(sHit, rHit), dimension: "aiSlopDensity",
    metricValue: cur.slopPenalty, rollingValue: roll.slopPenalty,
    ...(base ? { baselineValue: round3(base.aiSlopDensity) } : {}),
    threshold: cfg.maxSlopPenalty,
    message: `AI 套话/slop 复燃（单章 slopPenalty=${cur.slopPenalty}、套话密度 ${cur.aiSlopDensity}/千字；近${roll.windowSize}章均 ${roll.slopPenalty}）`,
  }
}

function buildParaSdAlert(
  cur: ChapterLiveStyleSnapshot, roll: RollingWindowStyleSnapshot,
  snaps: readonly ChapterLiveStyleSnapshot[], cfg: ResolvedDriftThresholds,
): StyleDriftRadarAlert | null {
  const sHit = cur.paragraphCount >= MIN_PARAS_FOR_SD_CHECK && cur.paraSd < cfg.minParaSd
  const rHit = roll.windowSize >= 2 && snaps.filter((s) => s.paragraphCount >= MIN_PARAS_FOR_SD_CHECK).length >= 2 && roll.paraSd < cfg.minParaSd
  if (!sHit && !rHit) return null
  const severe = (sHit && cur.paraSd < cfg.minParaSd * 0.6) || (rHit && roll.paraSd < cfg.minParaSd * 0.6)
  return {
    code: "para_sd_collapse", severity: severe ? "error" : "warning",
    scope: resolveScope(sHit, rHit), metricValue: cur.paraSd, rollingValue: roll.paraSd,
    threshold: cfg.minParaSd,
    message: `段落韵律 ParaSD 塌陷（单章 ${cur.paraSd}，近${roll.windowSize}章均 ${roll.paraSd}，警戒线 ≥${cfg.minParaSd}）`,
  }
}

function buildTopDimensionDriftAlerts(
  deviations: readonly StyleDriftDimensionDeviation[], cfg: ResolvedDriftThresholds,
): StyleDriftRadarAlert[] {
  return deviations.filter((d) => d.drifted).slice(0, cfg.topDriftedDimensions).map((d) => ({
    code: "dimension_drift" as const,
    severity: Math.max(d.currentRelDrift, d.rollingRelDrift) >= cfg.dimensionDriftRatio * 2 ? "error" : "warning",
    scope: resolveScope(d.currentRelDrift > cfg.dimensionDriftRatio, d.rollingRelDrift > cfg.dimensionDriftRatio),
    dimension: d.dimension, metricValue: d.currentValue, rollingValue: d.rollingValue,
    baselineValue: d.baselineValue, threshold: cfg.dimensionDriftRatio,
    message: `24维指标「${d.label}(${d.dimension})」偏离基线（当前 ${d.currentValue} / 5章均 ${d.rollingValue} vs 基线 ${d.baselineValue}）`,
  }))
}

function computeDriftScoreAndStatus(
  alerts: readonly StyleDriftRadarAlert[], cfg: ResolvedDriftThresholds,
): { driftScore: number; status: StyleDriftStatus } {
  let guardPts = 0
  let dimPts = 0
  let errorCount = 0
  for (const a of alerts) {
    if (a.severity === "error") errorCount += 1
    if (a.code === "dimension_drift") dimPts += a.severity === "error" ? 8 : 5
    else guardPts += a.severity === "error" ? 24 : 14
  }
  const driftScore = clamp(Math.round(Math.min(75, guardPts) + Math.min(25, dimPts)), 0, 100)
  const status: StyleDriftStatus =
    driftScore >= cfg.driftedScoreThreshold || errorCount >= 2 ? "drifted"
      : driftScore >= cfg.watchScoreThreshold || alerts.length > 0 ? "watch" : "healthy"
  return { driftScore, status }
}

/** 24 维实时风格漂移雷达（单章 + 近 5 章滑窗 + 基线偏离守卫，100% 零 LLM）。 */
export function evaluateStyleDriftRadar24(input: StyleDriftRadarInput): StyleDriftRadarReport {
  const cfg = resolveThresholds(input.thresholds)
  const baseline = resolveBaseline24Metrics(input.baseline24D)
  const currentChapter = buildChapterSnapshot(input.chapterNumber, input.text)
  const windowSnapshots = collectRollingWindowSnapshots(currentChapter, input.recentChapterTexts, cfg.rollingWindowSize)
  const rolling5Chapter = aggregateRollingSnapshot(windowSnapshots)
  const baselineDeviations = computeBaselineDeviations(currentChapter, rolling5Chapter, baseline, cfg.dimensionDriftRatio)

  const guardAlerts = [
    buildAbstractEmotionAlert(currentChapter, rolling5Chapter, baseline, cfg),
    buildDialogueRatioAlert(currentChapter, rolling5Chapter, baseline, cfg),
    buildSlopResurgenceAlert(currentChapter, rolling5Chapter, baseline, cfg),
    buildParaSdAlert(currentChapter, rolling5Chapter, windowSnapshots, cfg),
  ].filter((item): item is StyleDriftRadarAlert => item !== null)

  const alerts = [...guardAlerts, ...buildTopDimensionDriftAlerts(baselineDeviations, cfg)]
  const { driftScore, status } = computeDriftScoreAndStatus(alerts, cfg)
  return {
    schemaVersion: 1, chapterNumber: input.chapterNumber, hasBaseline: baseline !== null,
    currentChapter, rolling5Chapter, baselineDeviations, alerts, driftScore, status,
    summary: `Ch.${input.chapterNumber} 24维漂移雷达 ${status}（driftScore=${driftScore}/100，近${rolling5Chapter.windowSize}章窗口，告警 ${alerts.length} 项）`,
  }
}

interface RetentionChapterSignal {
  chapterNumber: number; wordCount: number; paragraphCount: number
  dialogueRatio: number; paraSd: number; slopPenalty: number
  hasConflict: boolean; hasHook: boolean
}

function hasIncitingConflictSignal(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed) return false
  const cueCount = (trimmed.match(new RegExp(CONFLICT_CUE_RE.source, "g")) ?? []).length
  const punctCount = (trimmed.match(/[？！?!]/g) ?? []).length
  return cueCount >= 2 || (cueCount >= 1 && punctCount >= 2)
}

function hasChapterEndHookSignal(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed) return false
  const paragraphs = trimmed.split(/\r?\n+/).map((p) => p.trim()).filter(Boolean)
  const scope = paragraphs.slice(-3).join("\n") || trimmed.slice(-260)
  const lastLine = paragraphs[paragraphs.length - 1] ?? scope
  return /[？！?!…]\s*[”"」』]?\s*$/.test(lastLine) || DIALOGUE_END_RE.test(scope) || HOOK_CUE_RE.test(scope)
}

function normalizeRetentionChapters(chapters: readonly StyleDriftChapterSample[]): RetentionChapterSignal[] {
  const dedup = new Map<number, StyleDriftChapterSample>()
  for (const ch of chapters) {
    if (Number.isFinite(ch.chapterNumber) && ch.chapterNumber >= 1) {
      const num = Math.floor(ch.chapterNumber)
      dedup.set(num, { chapterNumber: num, text: ch.text })
    }
  }
  return Array.from(dedup.values()).sort((a, b) => a.chapterNumber - b.chapterNumber).map((sample) => {
    const report24D = evaluateStyleDimensions24(sample.text)
    const rhythm = analyzeParagraphRhythm(sample.text)
    const slop = slopScore(sample.text)
    return {
      chapterNumber: sample.chapterNumber, wordCount: countNonWhitespace(sample.text),
      paragraphCount: rhythm.paragraphCount, dialogueRatio: report24D.metrics.dialogueRatio,
      paraSd: round3(rhythm.paraSd), slopPenalty: round3(slop.slopPenalty),
      hasConflict: hasIncitingConflictSignal(sample.text), hasHook: hasChapterEndHookSignal(sample.text),
    }
  })
}

function detectSlopTrend(subset: readonly RetentionChapterSignal[]): SlopTrendDirection {
  if (subset.length < 4) return "stable"
  const mid = Math.floor(subset.length / 2)
  const delta = meanOf(subset.slice(mid).map((s) => s.slopPenalty)) - meanOf(subset.slice(0, mid).map((s) => s.slopPenalty))
  return delta >= 1 ? "worsening" : delta <= -1 ? "improving" : "stable"
}

function createPenaltyTracker(): { findings: string[]; check: (cond: boolean, pts: number, msg: string) => void; score: () => number } {
  const findings: string[] = []
  let penalty = 0
  return {
    findings,
    check: (cond, pts, msg) => {
      if (!cond) return
      penalty += pts
      findings.push(msg)
    },
    score: () => clamp(100 - penalty, 0, 100),
  }
}

function auditGoldenThree(
  signals: readonly RetentionChapterSignal[], minDialogue: number, minParaSd: number, maxSlop: number,
): GoldenThreeAudit {
  const subset = signals.filter((s) => s.chapterNumber >= 1 && s.chapterNumber <= 3)
  if (subset.length === 0) {
    return {
      coveredChapters: [], coveredCount: 0, expectedCount: 3, complete: false,
      conflictChapterCount: 0, hookChapterCount: 0, conflictPresenceRatio: 0, hookPresenceRatio: 0,
      avgDialogueRatio: 0, dialogueFloorPassed: false, avgParaSd: 0, rhythmHealthy: false,
      avgSlopPenalty: 0, slopClean: true, score: 0,
      findings: ["缺少黄金三章（Ch.1–3）正式章节样本，无法验证开篇强钩子与留存基础"],
    }
  }
  const conflictChapterCount = subset.filter((s) => s.hasConflict).length
  const hookChapterCount = subset.filter((s) => s.hasHook).length
  const conflictPresenceRatio = round3(conflictChapterCount / subset.length)
  const hookPresenceRatio = round3(hookChapterCount / subset.length)
  const avgDialogueRatio = round3(meanOf(subset.map((s) => s.dialogueRatio)))
  const avgParaSd = round3(meanOf(subset.map((s) => s.paraSd)))
  const avgSlopPenalty = round3(meanOf(subset.map((s) => s.slopPenalty)))
  const dialogueFloorPassed = avgDialogueRatio >= minDialogue
  const rhythmHealthy = !subset.some((s) => s.paragraphCount >= MIN_PARAS_FOR_SD_CHECK) || avgParaSd >= minParaSd
  const slopClean = avgSlopPenalty < maxSlop

  const tracker = createPenaltyTracker()
  tracker.check(subset.length < 3, (3 - subset.length) * 15, `黄金三章仅覆盖 ${subset.length}/3 章（Ch.${subset.map((s) => s.chapterNumber).join(", ")}）`)
  tracker.check(conflictPresenceRatio < 1, Math.round((1 - conflictPresenceRatio) * 20), `黄金三章冲突/危机推进偏弱（${conflictChapterCount}/${subset.length} 章）`)
  tracker.check(hookPresenceRatio < 0.66, Math.round((1 - hookPresenceRatio) * 20), `黄金三章断章钩子不足（${hookChapterCount}/${subset.length} 章）`)
  tracker.check(!dialogueFloorPassed, Math.min(25, Math.round((minDialogue - avgDialogueRatio) * 100)), `黄金三章平均对话占比 ${(avgDialogueRatio * 100).toFixed(1)}% < ${(minDialogue * 100).toFixed(0)}%`)
  tracker.check(!rhythmHealthy, 15, `黄金三章段落韵律偏平（平均 ParaSD=${avgParaSd} < ${minParaSd}）`)
  tracker.check(!slopClean, Math.min(25, Math.round((avgSlopPenalty - 1.5) * 6)), `黄金三章 AI 套话偏重（平均 slopPenalty=${avgSlopPenalty} ≥ ${maxSlop}）`)

  return {
    coveredChapters: subset.map((s) => s.chapterNumber), coveredCount: subset.length, expectedCount: 3,
    complete: subset.length === 3, conflictChapterCount, hookChapterCount, conflictPresenceRatio,
    hookPresenceRatio, avgDialogueRatio, dialogueFloorPassed, avgParaSd, rhythmHealthy, avgSlopPenalty,
    slopClean, score: tracker.score(), findings: tracker.findings,
  }
}

function auditFreeThirty(
  signals: readonly RetentionChapterSignal[], minDialogue: number, minParaSd: number, maxSlop: number,
): FreeThirtyAudit {
  const subset = signals.filter((s) => s.chapterNumber >= 1 && s.chapterNumber <= 30)
  if (subset.length === 0) {
    return {
      coveredChapters: [], coveredCount: 0, expectedCount: 30, coverageRatio: 0,
      avgDialogueRatio: 0, minDialogueRatio: 0, dialogueFloorViolations: [],
      avgSlopPenalty: 0, maxSlopPenalty: 0, slopTrend: "stable", hookPresenceRatio: 0,
      avgParaSd: 0, minParaSd: 0, paraSdCollapseChapters: [], paraSdStability: 0, score: 0,
      findings: ["缺少免费三十章（Ch.1–30）样本，无法评估免费期留存曲线"],
    }
  }
  const dialogueValues = subset.map((s) => s.dialogueRatio)
  const slopValues = subset.map((s) => s.slopPenalty)
  const paraSdValues = subset.map((s) => s.paraSd)
  const dialogueFloorViolations = subset
    .filter((s) => s.wordCount >= MIN_WORDS_FOR_DIALOGUE_CHECK && s.dialogueRatio < minDialogue)
    .map((s) => s.chapterNumber)
  const paraSdCollapseChapters = subset
    .filter((s) => s.paragraphCount >= MIN_PARAS_FOR_SD_CHECK && s.paraSd < minParaSd)
    .map((s) => s.chapterNumber)
  const hookPresenceRatio = round3(subset.filter((s) => s.hasHook).length / subset.length)
  const avgSlopPenalty = round3(meanOf(slopValues))
  const slopTrend = detectSlopTrend(subset)

  const tracker = createPenaltyTracker()
  tracker.check(dialogueFloorViolations.length > 0, Math.min(25, Math.round((dialogueFloorViolations.length / subset.length) * 35)), `免费期有 ${dialogueFloorViolations.length}/${subset.length} 章对话占比低于 ${(minDialogue * 100).toFixed(0)}%`)
  tracker.check(avgSlopPenalty >= maxSlop, Math.min(25, Math.round((avgSlopPenalty - 1.5) * 6)), `免费期平均 AI slop 偏高（${avgSlopPenalty} ≥ ${maxSlop}）`)
  tracker.check(slopTrend === "worsening", 10, "免费期后半段 AI slop 呈恶化趋势，建议收紧去 AI 门禁")
  tracker.check(hookPresenceRatio < 0.6, Math.min(20, Math.round((0.6 - hookPresenceRatio) * 35)), `免费期断章钩子覆盖率偏低（${(hookPresenceRatio * 100).toFixed(0)}% < 60%）`)
  tracker.check(paraSdCollapseChapters.length > 0, Math.min(20, Math.round((paraSdCollapseChapters.length / subset.length) * 30)), `免费期有 ${paraSdCollapseChapters.length}/${subset.length} 章段落韵律塌陷（ParaSD < ${minParaSd}）`)

  return {
    coveredChapters: subset.map((s) => s.chapterNumber), coveredCount: subset.length, expectedCount: 30,
    coverageRatio: round3(subset.length / 30), avgDialogueRatio: round3(meanOf(dialogueValues)),
    minDialogueRatio: round3(Math.min(...dialogueValues)), dialogueFloorViolations, avgSlopPenalty,
    maxSlopPenalty: round3(Math.max(...slopValues)), slopTrend, hookPresenceRatio,
    avgParaSd: round3(meanOf(paraSdValues)), minParaSd: round3(Math.min(...paraSdValues)),
    paraSdCollapseChapters, paraSdStability: round3(1 - paraSdCollapseChapters.length / subset.length),
    score: tracker.score(), findings: tracker.findings,
  }
}

/** 评估黄金三章（Ch.1–3）与免费期（Ch.1–30）的留存风险与节奏稳定性（100% 零 LLM）。 */
export function evaluateGoldenPeriodRetention(
  chapters: readonly StyleDriftChapterSample[], options: GoldenPeriodRetentionOptions = {},
): GoldenPeriodRetentionReport {
  const minDialogue = options.minDialogueRatio ?? DEFAULT_THRESHOLDS.minDialogueRatio
  const minParaSd = options.minParaSd ?? DEFAULT_THRESHOLDS.minParaSd
  const maxSlop = options.maxSlopPenalty ?? DEFAULT_THRESHOLDS.maxSlopPenalty
  const signals = normalizeRetentionChapters(chapters)
  const goldenThree = auditGoldenThree(signals, minDialogue, minParaSd, maxSlop)
  const freeThirty = auditFreeThirty(signals, minDialogue, minParaSd, maxSlop)
  const score = clamp(
    goldenThree.coveredCount > 0 && freeThirty.coveredCount > 0
      ? Math.round(goldenThree.score * 0.55 + freeThirty.score * 0.45)
      : freeThirty.coveredCount > 0 ? Math.round(freeThirty.score * 0.6) : 0,
    0, 100,
  )
  const status: GoldenPeriodRetentionStatus =
    goldenThree.coveredCount > 0 && score >= 75 ? "strong"
      : goldenThree.coveredCount > 0 && score >= 50 ? "watch" : "at_risk"
  return { schemaVersion: 1, goldenThree, freeThirty, score, status, findings: [...goldenThree.findings, ...freeThirty.findings] }
}

function buildSchemaHealthFromCorruption(report: WritingStyleCorruptionReport): StyleSchemaHealth {
  const issues: string[] = report.parseError ? [`writing-style.json 解析或结构异常：${report.parseError}`] : []
  for (const preset of report.affectedPresets) {
    const parts: string[] = []
    if (preset.objectStringCount > 0) parts.push(`${preset.objectStringCount} 条 "[object Object]" 序列化污染`)
    if (preset.nonStringCount > 0) parts.push(`${preset.nonStringCount} 条非字符串样本`)
    if (preset.blankStringCount > 0) parts.push(`${preset.blankStringCount} 条空白样本`)
    issues.push(`文风预设「${preset.presetName}」(${preset.presetId}) 检测到 ${parts.join("、")}`)
  }
  return {
    healthy: !report.corrupted && report.parseError === null, exists: report.exists,
    corruptionDetected: report.corrupted, corruptedSampleCount: report.corruptedSampleCount,
    parseError: report.parseError, issues, ...(report.repairHint ? { repairHint: report.repairHint } : {}),
  }
}

async function runStartupStyleSchemaCheck(
  projectPath: string, inspectFn: typeof inspectWritingStyleCorruption,
): Promise<StyleSchemaHealth> {
  try {
    return buildSchemaHealthFromCorruption(await inspectFn(projectPath))
  } catch (err) {
    const message = toErrorMessage(err)
    logger.warn(LOG_SCOPE, "inspectWritingStyleCorruption failed during startup check", { projectPath, error: message })
    return {
      healthy: false, exists: true, corruptionDetected: true, corruptedSampleCount: 0, parseError: message,
      issues: [`启动文风 Schema 体检失败：${message}`],
      repairHint: "请检查 .niko-buddy/writing-style.json 可读性与 JSON 完整性。",
    }
  }
}

async function loadActiveStylePreset(
  root: string, loadStoreFn: typeof loadWritingStyleStore, warnings: string[],
): Promise<WritingStylePreset | null> {
  try {
    const store = await loadStoreFn(root)
    if (store.enabledStyleId) {
      const enabled = store.styles.find((s) => s.id === store.enabledStyleId)
      if (enabled) return enabled
    }
    return store.styles.find((s) => Boolean(s.profile.dimensions24?.metrics)) ?? store.styles[0] ?? null
  } catch (err) {
    const message = toErrorMessage(err)
    logger.warn(LOG_SCOPE, "loadWritingStyleStore failed during drift audit", { projectPath: root, error: message })
    warnings.push(`加载文风基线失败：${message}`)
    return null
  }
}

async function listOptionalChapterDir(listDir: typeof listDirectory, dirPath: string, projectPath: string): Promise<FileNode[]> {
  try {
    return await listDir(dirPath)
  } catch (err) {
    if (isFileNotFoundError(err)) return []
    logger.warn(LOG_SCOPE, "failed to list chapter directory", { projectPath, dirPath, error: toErrorMessage(err) })
    return []
  }
}

interface RankedChapterPath { name: string; path: string; rank: 0 | 1 | 2; nameChapterNumber: number | null }
interface LoadedChapterEntry extends StyleDriftChapterSample { rank: number; filePath: string }

interface CachedProjectBaseline24D {
  signature: string
  metrics: Record<StyleDimension24Key, number>
}

const MAX_PROJECT_BASELINE_CACHE = 32
const projectBaseline24DCache = new Map<string, CachedProjectBaseline24D>()

/** 清空进程级项目 24D 基线内存缓存（零磁盘写入，供测试隔离或显式刷新使用）。 */
export function clearProjectStyleBaselineCache(): void {
  projectBaseline24DCache.clear()
}

function storeCachedProjectBaseline(projectPath: string, signature: string, metrics: Record<StyleDimension24Key, number>): void {
  if (projectBaseline24DCache.size >= MAX_PROJECT_BASELINE_CACHE && !projectBaseline24DCache.has(projectPath)) {
    const oldestKey = projectBaseline24DCache.keys().next().value
    if (oldestKey !== undefined) projectBaseline24DCache.delete(oldestKey)
  }
  projectBaseline24DCache.set(projectPath, { signature, metrics })
}

function computeMean24DMetrics(chapters: readonly StyleDriftChapterSample[]): Record<StyleDimension24Key, number> | null {
  if (chapters.length === 0) return null
  const reports = chapters.map((ch) => evaluateStyleDimensions24(ch.text))
  const keys = reports[0]!.dimensions.map((d) => d.id)
  return Object.fromEntries(
    keys.map((key) => [key, round3(meanOf(reports.map((r) => r.metrics[key])))]),
  ) as Record<StyleDimension24Key, number>
}

function createSkippedRetentionReport(): GoldenPeriodRetentionReport {
  const skippedFinding = "已按快速审校模式跳过黄金期全量留存扫描（includeRetention=false）"
  return {
    schemaVersion: 1,
    goldenThree: {
      coveredChapters: [], coveredCount: 0, expectedCount: 3, complete: false,
      conflictChapterCount: 0, hookChapterCount: 0, conflictPresenceRatio: 0, hookPresenceRatio: 0,
      avgDialogueRatio: 0, dialogueFloorPassed: false, avgParaSd: 0, rhythmHealthy: false,
      avgSlopPenalty: 0, slopClean: true, score: 0, findings: [skippedFinding],
    },
    freeThirty: {
      coveredChapters: [], coveredCount: 0, expectedCount: 30, coverageRatio: 0,
      avgDialogueRatio: 0, minDialogueRatio: 0, dialogueFloorViolations: [],
      avgSlopPenalty: 0, maxSlopPenalty: 0, slopTrend: "stable", hookPresenceRatio: 0,
      avgParaSd: 0, minParaSd: 0, paraSdCollapseChapters: [], paraSdStability: 0, score: 0,
      findings: [skippedFinding],
    },
    score: 0,
    status: "watch",
    findings: [skippedFinding],
  }
}

async function discoverFormalChapterFiles(
  root: string, listDir: typeof listDirectory,
): Promise<RankedChapterPath[]> {
  const trees = await Promise.all([
    listOptionalChapterDir(listDir, `${root}/QM/chapters`, root),
    listOptionalChapterDir(listDir, `${root}/wiki/chapters`, root),
    listOptionalChapterDir(listDir, `${root}/chapters`, root),
  ])
  const seenPaths = new Set<string>()
  const ranked: RankedChapterPath[] = []
  trees.forEach((tree, idx) => {
    for (const file of flattenMdFilesBase(tree)) {
      if (/(?:^|[-_.])draft\.md$/i.test(file.name.trim())) continue
      const normalized = normalizePath(file.path)
      if (!seenPaths.has(normalized)) {
        seenPaths.add(normalized)
        ranked.push({
          name: file.name,
          path: file.path,
          rank: idx as 0 | 1 | 2,
          nameChapterNumber: extractChapterNumber(file.name),
        })
      }
    }
  })
  return ranked
}

function selectWindowChapterFiles(
  ranked: readonly RankedChapterPath[],
  targetChapterNumber: number | undefined,
  windowChapters: number,
): RankedChapterPath[] {
  const numbered = ranked
    .filter((f): f is RankedChapterPath & { nameChapterNumber: number } => f.nameChapterNumber !== null && f.nameChapterNumber >= 1)
    .sort((a, b) => a.nameChapterNumber - b.nameChapterNumber || a.rank - b.rank || a.path.localeCompare(b.path))
  const dedupedNumbered: Array<RankedChapterPath & { nameChapterNumber: number }> = []
  const seenNum = new Set<number>()
  for (const file of numbered) {
    if (!seenNum.has(file.nameChapterNumber)) {
      seenNum.add(file.nameChapterNumber)
      dedupedNumbered.push(file)
    }
  }
  if (dedupedNumbered.length === 0) return [...ranked]

  const keepCount = Math.max(1, windowChapters)
  if (targetChapterNumber !== undefined) {
    const exactTarget = dedupedNumbered.find((f) => f.nameChapterNumber === targetChapterNumber)
    const preceding = dedupedNumbered
      .filter((f) => f.nameChapterNumber < targetChapterNumber)
      .slice(-keepCount)
    if (exactTarget) return [...preceding, exactTarget]
    if (preceding.length > 0) return preceding
  }
  return dedupedNumbered.slice(-(keepCount + 1))
}

function buildChapterListSignature(ranked: readonly RankedChapterPath[], presetUpdatedAt: string): string {
  let maxCh = 0
  for (const f of ranked) {
    if (f.nameChapterNumber !== null && f.nameChapterNumber > maxCh) maxCh = f.nameChapterNumber
  }
  return `${ranked.length}:${maxCh}:${presetUpdatedAt}`
}

async function readRankedChapterFile(
  file: RankedChapterPath, readText: typeof readFile, unreadableFiles: Array<{ filePath: string; error: string }>,
): Promise<LoadedChapterEntry | null> {
  let raw: string
  try {
    raw = await readText(file.path)
  } catch (err) {
    const error = toErrorMessage(err)
    logger.warn(LOG_SCOPE, "failed to read formal chapter file", { filePath: file.path, error })
    unreadableFiles.push({ filePath: file.path, error })
    return null
  }
  const parsed = parseFrontmatter(raw)
  const fmChapter = parseChapterNumber(parsed.frontmatter?.chapter_number) ?? parseChapterNumber(parsed.frontmatter?.chapter)
  const chapterNumber = fmChapter !== null && Number.isFinite(fmChapter) && fmChapter >= 1
    ? Math.floor(fmChapter) : extractChapterNumber(file.name)
  return chapterNumber !== null && chapterNumber >= 1
    ? { chapterNumber, text: parsed.body, rank: file.rank, filePath: file.path }
    : null
}

async function readSelectedChapterFiles(
  selectedFiles: readonly RankedChapterPath[],
  readText: typeof readFile,
): Promise<{ chapters: StyleDriftChapterSample[]; unreadableFiles: Array<{ filePath: string; error: string }> }> {
  const unreadableFiles: Array<{ filePath: string; error: string }> = []
  const loaded: LoadedChapterEntry[] = []
  let cursor = 0
  const worker = async (): Promise<void> => {
    while (cursor < selectedFiles.length) {
      const file = selectedFiles[cursor++]
      if (!file) continue
      const entry = await readRankedChapterFile(file, readText, unreadableFiles)
      if (entry) loaded.push(entry)
    }
  }
  await Promise.all(Array.from({ length: Math.min(READ_CONCURRENCY, Math.max(1, selectedFiles.length)) }, () => worker()))

  loaded.sort((a, b) => a.chapterNumber - b.chapterNumber || a.rank - b.rank || a.filePath.localeCompare(b.filePath))
  const chapters: StyleDriftChapterSample[] = []
  const seenChapters = new Set<number>()
  for (const item of loaded) {
    if (!seenChapters.has(item.chapterNumber)) {
      seenChapters.add(item.chapterNumber)
      chapters.push({ chapterNumber: item.chapterNumber, text: item.text })
    }
  }
  unreadableFiles.sort((a, b) => a.filePath.localeCompare(b.filePath))
  return { chapters, unreadableFiles }
}

function resolveAuditDeps(deps?: ProjectStyleDriftAuditDeps): Required<ProjectStyleDriftAuditDeps> {
  return { listDirectory, readFile, inspectWritingStyleCorruption, loadWritingStyleStore, ...(deps ?? {}) }
}

function pickTargetChapter(
  chapters: readonly StyleDriftChapterSample[], targetChapterNumber?: number,
): StyleDriftChapterSample | null {
  if (chapters.length === 0) return null
  if (targetChapterNumber !== undefined) {
    const matched = chapters.find((ch) => ch.chapterNumber === targetChapterNumber)
    if (matched) return matched
  }
  return chapters[chapters.length - 1] ?? null
}

function normalizeAuditWindowChapters(
  windowChapters: number | undefined,
  defaultWindow: number,
): number {
  const raw = typeof windowChapters === "number" && Number.isFinite(windowChapters)
    ? Math.floor(windowChapters)
    : defaultWindow
  return clamp(raw, 1, 20)
}

function lookupCachedBaseline24D(
  root: string,
  cacheSig: string,
  bypassCache: boolean,
): Record<StyleDimension24Key, number> | null {
  if (bypassCache) return null
  const entry = projectBaseline24DCache.get(root)
  return entry && entry.signature === cacheSig ? entry.metrics : null
}

function finalizeResolvedBaseline24D(
  root: string,
  cacheSig: string,
  presetBaseline24D: Record<StyleDimension24Key, number> | null,
  cachedBaseline24D: Record<StyleDimension24Key, number> | null,
  chapters: readonly StyleDriftChapterSample[],
  bypassCache: boolean,
): Record<StyleDimension24Key, number> | null {
  if (presetBaseline24D) {
    if (!bypassCache) storeCachedProjectBaseline(root, cacheSig, presetBaseline24D)
    return presetBaseline24D
  }
  if (cachedBaseline24D) return cachedBaseline24D
  const computed = chapters.length > 0 ? computeMean24DMetrics(chapters) : null
  if (computed && !bypassCache) storeCachedProjectBaseline(root, cacheSig, computed)
  return computed
}

function buildProjectAuditSummary(
  schemaHealth: StyleSchemaHealth,
  scannedCount: number,
  discoveredCount: number,
  driftRadar: StyleDriftRadarReport | null,
  includeRetention: boolean,
  goldenPeriodRetention: GoldenPeriodRetentionReport,
): string {
  const driftText = driftRadar ? `drift=${driftRadar.status}(${driftRadar.driftScore})` : "drift=N/A"
  const retentionText = includeRetention
    ? `retention=${goldenPeriodRetention.status}(${goldenPeriodRetention.score})`
    : "retention=skipped"
  return [
    `Schema=${schemaHealth.healthy ? "healthy" : "corrupted"}`,
    `chapters=${scannedCount}/${discoveredCount}`,
    driftText,
    retentionText,
  ].join(" | ")
}

function sliceRecentSamples(
  chapters: readonly StyleDriftChapterSample[],
  beforeChapter: number | undefined,
  windowChapters: number,
): StyleDriftChapterSample[] {
  const pool = beforeChapter !== undefined
    ? chapters.filter((ch) => ch.chapterNumber < beforeChapter)
    : chapters
  return pool.slice(-windowChapters)
}

/** 严格只读项目级风格漂移雷达与黄金期留存审计入口（零 LLM，含启动文风 Schema 损坏体检与快速滑窗扫描）。 */
export async function auditProjectStyleDriftRadar(
  projectPath: string, options: ProjectStyleDriftAuditOptions = {},
): Promise<ProjectStyleDriftAuditReport> {
  const root = normalizePath(projectPath.trim())
  const deps = resolveAuditDeps(options.deps)
  const includeRetention = options.includeRetention !== false
  const bypassCache = options.bypassCache === true
  const resolvedThresholds = resolveThresholds(options.thresholds)
  const windowChapters = normalizeAuditWindowChapters(options.windowChapters, resolvedThresholds.rollingWindowSize)

  const presetWarnings: string[] = []
  const [schemaHealth, preset, discoveredFiles] = await Promise.all([
    runStartupStyleSchemaCheck(root, deps.inspectWritingStyleCorruption),
    loadActiveStylePreset(root, deps.loadWritingStyleStore, presetWarnings),
    discoverFormalChapterFiles(root, deps.listDirectory),
  ])
  const warnings = [...schemaHealth.issues, ...presetWarnings]

  const presetBaselineInput: Baseline24DInput = preset ? (preset.profile.dimensions24 ?? preset.profile) : null
  const presetBaseline24D = resolveBaseline24Metrics(presetBaselineInput)
  const cacheSig = buildChapterListSignature(discoveredFiles, String(preset?.updatedAt ?? ""))
  const cachedBaseline24D = lookupCachedBaseline24D(root, cacheSig, bypassCache)

  const filesToRead = includeRetention || (!presetBaseline24D && !cachedBaseline24D)
    ? discoveredFiles
    : selectWindowChapterFiles(discoveredFiles, options.targetChapterNumber, windowChapters)

  const { chapters, unreadableFiles } = await readSelectedChapterFiles(filesToRead, deps.readFile)
  if (unreadableFiles.length > 0) warnings.push(`有 ${unreadableFiles.length} 个章节文件读取失败，已跳过`)

  const resolvedBaseline24D = finalizeResolvedBaseline24D(
    root, cacheSig, presetBaseline24D, cachedBaseline24D, chapters, bypassCache,
  )
  const targetChapter = pickTargetChapter(chapters, options.targetChapterNumber)
  const recentForTarget = sliceRecentSamples(chapters, targetChapter?.chapterNumber, windowChapters)
  const driftRadar = targetChapter
    ? evaluateStyleDriftRadar24({
        chapterNumber: targetChapter.chapterNumber,
        text: targetChapter.text,
        baseline24D: presetBaseline24D ? presetBaselineInput : resolvedBaseline24D,
        recentChapterTexts: recentForTarget,
        thresholds: options.thresholds,
      })
    : null
  const goldenPeriodRetention = includeRetention
    ? evaluateGoldenPeriodRetention(chapters, options.retentionOptions)
    : createSkippedRetentionReport()

  return {
    schemaVersion: 1,
    projectPath: root,
    scannedChapterCount: chapters.length,
    totalDiscoveredChapterCount: discoveredFiles.length,
    latestChapterNumber: targetChapter ? targetChapter.chapterNumber : null,
    baselinePresetId: preset ? preset.id : null,
    baselinePresetName: preset ? preset.name : null,
    hasBaseline24D: resolvedBaseline24D !== null,
    resolvedBaseline24D,
    recentChapterSamples: sliceRecentSamples(chapters, options.targetChapterNumber, windowChapters),
    retentionSkipped: !includeRetention,
    schemaHealth,
    driftRadar,
    goldenPeriodRetention,
    unreadableFiles,
    warnings,
    summary: buildProjectAuditSummary(
      schemaHealth, chapters.length, discoveredFiles.length, driftRadar, includeRetention, goldenPeriodRetention,
    ),
  }
}
