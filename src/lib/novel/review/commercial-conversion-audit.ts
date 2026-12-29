// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * commercial-conversion-audit.ts — 商业平台黄金节点与追读转化率体检器（Issue #118，零 LLM 确定性引擎）。
 *
 * 支持 `tomato`（番茄）/ `qidian`（起点）/ `general`（通用）三套平台预设，
 * 覆盖黄金 3 章、10 万字试水推（Ch.25–35）、上架收费节点（Ch.60–80 或自定义）与卷末换地图留存检查点，
 * 量化章末断章斜率、爽点兑现时延、主角高光占比与逐章弃读风险热力图。
 */

import { readFile } from "@/commands/fs"
import { parseFrontmatter } from "@/lib/frontmatter"
import { logger, toErrorMessage } from "@/lib/utils"
import { loadChapterSummaries, type ChapterSummaryEntry } from "../chapter/chapter-summaries"
import { loadEmotionalArcs, type EmotionalArcBeat } from "../character"
import { discoverProjectChapterFiles } from "../planning/chapter-dir-discovery"

export const COMMERCIAL_PLATFORM_PRESETS = ["tomato", "qidian", "general"] as const
export type CommercialPlatformPreset = (typeof COMMERCIAL_PLATFORM_PRESETS)[number]
export type CommercialVerdictStatus = "pass" | "watch" | "fail" | "not_reached"
export type DropOffRiskLevel = "low" | "medium" | "high"

export interface CommercialConversionAuditOptions {
  platform?: CommercialPlatformPreset
  protagonistName?: string
  fromChapter?: number
  toChapter?: number
  paywallChapter?: number
}

export interface ChapterEndHookSlopeMetrics {
  averageHookStrength: number
  strongHookDensity: number
  slope: number
  weakHookChapters: number[]
}

export interface PayoffLatencyMetrics {
  maxLatencyChapters: number
  avgLatencyChapters: number
  unresolvedStreakChapters: number
  thresholdChapters: number
  breachedThreshold: boolean
  payoffChapters: number[]
}

export interface McSpotlightMetrics {
  protagonistName: string | null
  ratio: number
  presentChapters: number[]
  absentChapters: number[]
  maxConsecutiveAbsentChapters: number
  absenceWarning: boolean
}

export interface DropOffRiskHeatmapEntry {
  chapterNumber: number
  riskScore: number
  riskLevel: DropOffRiskLevel
  hookStrength: number
  mcPresent: boolean
  hasPayoff: boolean
  wordCount: number
  reasons: string[]
}

export interface GoldenNodeVerdict {
  nodeId:
    | "golden_3_chapters"
    | "trial_push_100k"
    | "paywall_vip_shelf"
    | "volume_switch_retention"
  label: string
  chapterRange: [number, number]
  status: CommercialVerdictStatus
  score: number | null
  findings: string[]
  recommendations: string[]
}

export interface CommercialConversionReport {
  platform: CommercialPlatformPreset
  analyzedChapterCount: number
  chapterRange: [number, number] | null
  overallConversionScore: number
  overallStatus: "pass" | "watch" | "fail"
  chapterEndHookSlope: ChapterEndHookSlopeMetrics
  payoffLatency: PayoffLatencyMetrics
  mcSpotlightRatio: McSpotlightMetrics
  dropOffRiskHeatmap: DropOffRiskHeatmapEntry[]
  goldenNodeVerdicts: GoldenNodeVerdict[]
  recommendations: string[]
  warnings: string[]
}

interface PlatformThresholdConfig {
  minStrongHookDensity: number
  maxPayoffLatency: number
  minMcSpotlightRatio: number
  trialPushRange: [number, number]
  defaultPaywallRange: [number, number]
  volumeSwitchSpan: number
  minChapterWords: number
}

interface ChapterSignalRecord {
  chapterNumber: number
  wordCount: number
  hookStrength: number
  hasConflict: boolean
  hasPayoff: boolean
  mcPresent: boolean
  isVolumeBoundary: boolean
}

const CHAPTER_STREAM_READ_CONCURRENCY = 8

const PLATFORM_CONFIGS: Record<CommercialPlatformPreset, PlatformThresholdConfig> = {
  tomato: {
    minStrongHookDensity: 0.72,
    maxPayoffLatency: 3,
    minMcSpotlightRatio: 0.78,
    trialPushRange: [25, 35],
    defaultPaywallRange: [60, 80],
    volumeSwitchSpan: 30,
    minChapterWords: 1800,
  },
  qidian: {
    minStrongHookDensity: 0.62,
    maxPayoffLatency: 5,
    minMcSpotlightRatio: 0.68,
    trialPushRange: [25, 35],
    defaultPaywallRange: [60, 80],
    volumeSwitchSpan: 50,
    minChapterWords: 2000,
  },
  general: {
    minStrongHookDensity: 0.65,
    maxPayoffLatency: 4,
    minMcSpotlightRatio: 0.72,
    trialPushRange: [25, 35],
    defaultPaywallRange: [60, 80],
    volumeSwitchSpan: 40,
    minChapterWords: 1800,
  },
}

const HOOK_TENSION_RE =
  /(?:突然|猛然|骤然|杀机|杀意|真相|背后|异变|竟是|然而|就在此时|下一瞬|轰然|血色|冷笑|脚步声|密信|死局|破局|惊变|黑影|低语|厉声|逼近|倒计时|危机|秘密|陷阱)/g
const CONFLICT_MARKER_RE =
  /(?:冲突|对峙|围杀|追杀|陷害|刁难|打压|质问|危机|赌约|逼迫|伏击|冷嘲|羞辱|挑衅|失利|陷入|绝境|暗算)/
const PAYOFF_MARKER_RE =
  /(?:反杀|打脸|突破|晋升|大获全胜|得手|震慑|破局|翻盘|胜出|到手|伏诛|臣服|真相大白|满堂皆惊|收获|兑现|夺得|斩杀|逆转|解围)/
const RELEASE_EMOTION_RE = /(?:爽|喜|胜|畅|燃|振奋|得意|痛快|释放|突破|凯旋)/
const VOLUME_SWITCH_RE = /(?:卷末|新卷|启程前往|离开.*前往|踏入.*界|抵达新|换地图|第二卷|第三卷|第四卷)/

function countVisibleChars(text: string): number {
  return text.replace(/\s+/g, "").length
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000
}

function computeHookStrength(body: string, endingHook: string): number {
  const tail = body.trim().slice(-380)
  const combined = `${tail}\n${endingHook}`.trim()
  if (!combined) return 0

  let score = 20
  const tensionHits = combined.match(HOOK_TENSION_RE)?.length ?? 0
  score += Math.min(40, tensionHits * 14)

  const nonEmptyLines = combined.split(/\r?\n/).filter((l) => l.trim().length > 0)
  const lastLine = nonEmptyLines.length > 0 ? nonEmptyLines[nonEmptyLines.length - 1] : ""
  if (/[？?！!]$/.test(lastLine.trim())) score += 20
  else if (/(?:……|\.\.\.|——)$/.test(lastLine.trim())) score += 16

  if (/[「『“"].+[」』”"]/.test(lastLine)) score += 12
  if (endingHook.trim().length >= 8) score += 12

  return Math.max(0, Math.min(100, score))
}

function computeLinearSlope(values: readonly number[]): number {
  const n = values.length
  if (n < 2) return 0
  let sumX = 0
  let sumY = 0
  let sumXY = 0
  let sumXX = 0
  for (let i = 0; i < n; i += 1) {
    sumX += i
    sumY += values[i]
    sumXY += i * values[i]
    sumXX += i * i
  }
  const denom = n * sumXX - sumX * sumX
  if (denom === 0) return 0
  return round3((n * sumXY - sumX * sumY) / denom)
}

function inferProtagonistName(
  explicitName: string | undefined,
  beats: readonly EmotionalArcBeat[],
  summaries: readonly ChapterSummaryEntry[],
): string | null {
  if (explicitName && explicitName.trim().length > 0) return explicitName.trim()
  const freq = new Map<string, number>()
  for (const beat of beats) {
    const name = beat.character.trim()
    if (name.length >= 2) freq.set(name, (freq.get(name) ?? 0) + 3)
  }
  for (const entry of summaries) {
    for (const sc of entry.stateChanges) {
      if (sc.kind !== "character") continue
      const name = sc.entity.trim()
      if (name.length >= 2 && name !== "?") freq.set(name, (freq.get(name) ?? 0) + 2)
    }
  }
  let best: string | null = null
  let bestCount = 0
  for (const [name, count] of freq.entries()) {
    if (count > bestCount) {
      best = name
      bestCount = count
    }
  }
  return best
}

function hasChapterPayoff(
  body: string,
  summary: ChapterSummaryEntry | undefined,
  beats: readonly EmotionalArcBeat[],
): boolean {
  if (beats.some((b) => b.intensity >= 0.7 && RELEASE_EMOTION_RE.test(b.emotion))) return true
  const text = `${summary?.happened ?? ""} ${summary?.keyReveals.join(" ") ?? ""} ${body.slice(-900)}`
  return PAYOFF_MARKER_RE.test(text)
}

function hasChapterConflict(
  body: string,
  summary: ChapterSummaryEntry | undefined,
  beats: readonly EmotionalArcBeat[],
): boolean {
  if (beats.some((b) => b.intensity >= 0.5)) return true
  const text = `${summary?.happened ?? ""} ${summary?.endingHook ?? ""} ${body.slice(0, 1200)}`
  return CONFLICT_MARKER_RE.test(text)
}

function isMcPresentInChapter(
  protagonistName: string | null,
  body: string,
  summary: ChapterSummaryEntry | undefined,
  beats: readonly EmotionalArcBeat[],
): boolean {
  if (!protagonistName) return true
  if (body.includes(protagonistName)) return true
  if (summary && (summary.happened.includes(protagonistName) || summary.endingHook.includes(protagonistName))) {
    return true
  }
  if (summary?.stateChanges.some((sc) => sc.entity.includes(protagonistName))) return true
  return beats.some((b) => b.character.includes(protagonistName))
}

function computePayoffLatency(
  records: readonly ChapterSignalRecord[],
  threshold: number,
): PayoffLatencyMetrics {
  const payoffChapters = records.filter((r) => r.hasPayoff).map((r) => r.chapterNumber)
  if (records.length === 0) {
    return {
      maxLatencyChapters: 0,
      avgLatencyChapters: 0,
      unresolvedStreakChapters: 0,
      thresholdChapters: threshold,
      breachedThreshold: false,
      payoffChapters: [],
    }
  }

  const latencies: number[] = []
  let pendingStartChapter: number | null = null
  for (const rec of records) {
    if (rec.hasPayoff) {
      if (pendingStartChapter !== null) {
        latencies.push(Math.max(1, rec.chapterNumber - pendingStartChapter))
        pendingStartChapter = null
      } else {
        latencies.push(0)
      }
    } else if (pendingStartChapter === null && rec.hasConflict) {
      pendingStartChapter = rec.chapterNumber
    } else if (pendingStartChapter === null) {
      pendingStartChapter = rec.chapterNumber
    }
  }

  const lastChapter = records[records.length - 1].chapterNumber
  const unresolvedStreakChapters =
    pendingStartChapter !== null ? Math.max(1, lastChapter - pendingStartChapter + 1) : 0
  const maxLatencyChapters = Math.max(
    unresolvedStreakChapters,
    latencies.length > 0 ? Math.max(...latencies) : 0,
  )
  const avgLatencyChapters =
    latencies.length > 0
      ? round3(latencies.reduce((sum, x) => sum + x, 0) / latencies.length)
      : unresolvedStreakChapters

  return {
    maxLatencyChapters,
    avgLatencyChapters,
    unresolvedStreakChapters,
    thresholdChapters: threshold,
    breachedThreshold: maxLatencyChapters > threshold,
    payoffChapters,
  }
}

function computeMcSpotlight(
  protagonistName: string | null,
  records: readonly ChapterSignalRecord[],
): McSpotlightMetrics {
  if (records.length === 0) {
    return {
      protagonistName,
      ratio: 1,
      presentChapters: [],
      absentChapters: [],
      maxConsecutiveAbsentChapters: 0,
      absenceWarning: false,
    }
  }
  const presentChapters: number[] = []
  const absentChapters: number[] = []
  let currentAbsentStreak = 0
  let maxConsecutiveAbsentChapters = 0

  for (const rec of records) {
    if (rec.mcPresent) {
      presentChapters.push(rec.chapterNumber)
      currentAbsentStreak = 0
    } else {
      absentChapters.push(rec.chapterNumber)
      currentAbsentStreak += 1
      if (currentAbsentStreak > maxConsecutiveAbsentChapters) {
        maxConsecutiveAbsentChapters = currentAbsentStreak
      }
    }
  }

  const ratio = round3(presentChapters.length / records.length)
  return {
    protagonistName,
    ratio,
    presentChapters,
    absentChapters,
    maxConsecutiveAbsentChapters,
    absenceWarning: maxConsecutiveAbsentChapters > 2,
  }
}

function buildDropOffHeatmap(
  records: readonly ChapterSignalRecord[],
  cfg: PlatformThresholdConfig,
): DropOffRiskHeatmapEntry[] {
  let noPayoffStreak = 0
  let mcAbsentStreak = 0
  return records.map((rec) => {
    const reasons: string[] = []
    let risk = 0

    if (rec.hookStrength < 45) {
      risk += 30
      reasons.push(`章末断章钩子偏弱（${rec.hookStrength}/100）`)
    } else if (rec.hookStrength < 60) {
      risk += 14
      reasons.push(`章末悬念张力一般（${rec.hookStrength}/100）`)
    }

    noPayoffStreak = rec.hasPayoff ? 0 : noPayoffStreak + 1
    if (noPayoffStreak > cfg.maxPayoffLatency) {
      risk += 28
      reasons.push(`连续 ${noPayoffStreak} 章未兑现阶段爽点/收益（阈值 ${cfg.maxPayoffLatency} 章）`)
    } else if (noPayoffStreak >= Math.max(2, cfg.maxPayoffLatency - 1)) {
      risk += 12
      reasons.push(`期待感累积 ${noPayoffStreak} 章待兑现`)
    }

    mcAbsentStreak = rec.mcPresent ? 0 : mcAbsentStreak + 1
    if (mcAbsentStreak > 2) {
      risk += 30
      reasons.push(`主角已连续缺席 ${mcAbsentStreak} 章（>2 章高危流失）`)
    } else if (!rec.mcPresent) {
      risk += 12
      reasons.push("本章主角未出场")
    }

    if (rec.wordCount > 0 && rec.wordCount < Math.round(cfg.minChapterWords * 0.65)) {
      risk += 12
      reasons.push(`章节体量偏短（${rec.wordCount} 字）`)
    }

    const clamped = Math.max(0, Math.min(100, risk))
    const riskLevel: DropOffRiskLevel =
      clamped >= 60 ? "high" : clamped >= 30 ? "medium" : "low"
    return {
      chapterNumber: rec.chapterNumber,
      riskScore: clamped,
      riskLevel,
      hookStrength: rec.hookStrength,
      mcPresent: rec.mcPresent,
      hasPayoff: rec.hasPayoff,
      wordCount: rec.wordCount,
      reasons,
    }
  })
}

function verdictStatusFromScore(score: number): CommercialVerdictStatus {
  if (score >= 75) return "pass"
  if (score >= 50) return "watch"
  return "fail"
}

function evaluateNodeWindow(
  nodeId: GoldenNodeVerdict["nodeId"],
  label: string,
  range: [number, number],
  records: readonly ChapterSignalRecord[],
  cfg: PlatformThresholdConfig,
): GoldenNodeVerdict {
  const slice = records.filter((r) => r.chapterNumber >= range[0] && r.chapterNumber <= range[1])
  if (slice.length === 0) {
    return {
      nodeId,
      label,
      chapterRange: range,
      status: "not_reached",
      score: null,
      findings: [`当前已分析章节未覆盖第 ${range[0]}–${range[1]} 章窗口。`],
      recommendations: [],
    }
  }

  const avgHook = slice.reduce((s, r) => s + r.hookStrength, 0) / slice.length
  const mcRatio = slice.filter((r) => r.mcPresent).length / slice.length
  const payoffCount = slice.filter((r) => r.hasPayoff).length
  const conflictCount = slice.filter((r) => r.hasConflict).length

  let score = Math.round(avgHook * 0.45 + mcRatio * 35 + (payoffCount > 0 ? 12 : 0) + (conflictCount > 0 ? 8 : 0))
  const findings: string[] = []
  const recommendations: string[] = []

  if (avgHook < 60) {
    findings.push(`窗口章末钩子均分偏低（${Math.round(avgHook)}/100）。`)
    recommendations.push(`强化第 ${range[0]}–${range[1]} 章末段危机/悬念钩子，拉升追读点击率。`)
  }
  if (mcRatio < cfg.minMcSpotlightRatio) {
    findings.push(`主角在关键节点占比仅 ${Math.round(mcRatio * 100)}%（低于 ${Math.round(cfg.minMcSpotlightRatio * 100)}%）。`)
    recommendations.push("关键转化窗口减少配角支线切镜，保持主角行动线绝对主视角。")
  }
  if (payoffCount === 0) {
    score = Math.max(0, score - 15)
    findings.push("窗口内缺少明确阶段兑现/反杀爽点。")
    recommendations.push("在节点收尾前交付一次清晰可感的阶段收益或局势反转。")
  }
  if (findings.length === 0) {
    findings.push(`窗口覆盖 ${slice.length} 章，钩子均分 ${Math.round(avgHook)}，主角占比 ${Math.round(mcRatio * 100)}%。`)
  }

  const clampedScore = Math.max(0, Math.min(100, score))
  return {
    nodeId,
    label,
    chapterRange: range,
    status: verdictStatusFromScore(clampedScore),
    score: clampedScore,
    findings,
    recommendations,
  }
}

function evaluateVolumeSwitchNode(
  records: readonly ChapterSignalRecord[],
  cfg: PlatformThresholdConfig,
): GoldenNodeVerdict {
  const boundaryChapters = records
    .filter((r) => r.isVolumeBoundary || (r.chapterNumber > 1 && r.chapterNumber % cfg.volumeSwitchSpan === 0))
    .map((r) => r.chapterNumber)
  if (boundaryChapters.length === 0) {
    return {
      nodeId: "volume_switch_retention",
      label: "卷末换地图留存检查点",
      chapterRange: [cfg.volumeSwitchSpan, cfg.volumeSwitchSpan + 3],
      status: "not_reached",
      score: null,
      findings: ["当前章节跨度尚未触及卷界转换点。"],
      recommendations: [],
    }
  }
  const anchor = boundaryChapters[boundaryChapters.length - 1]
  return evaluateNodeWindow(
    "volume_switch_retention",
    "卷末换地图留存检查点",
    [Math.max(1, anchor - 1), anchor + 2],
    records,
    cfg,
  )
}

async function mapBounded<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return []
  const results = new Array<R>(items.length)
  let nextIndex = 0
  const workerCount = Math.max(1, Math.min(concurrency, items.length))
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < items.length) {
        const idx = nextIndex
        nextIndex += 1
        results[idx] = await worker(items[idx]!)
      }
    }),
  )
  return results
}

function buildChapterSignalRecord(
  ch: number,
  body: string,
  summary: ChapterSummaryEntry | undefined,
  beats: readonly EmotionalArcBeat[],
  protagonistName: string | null,
): ChapterSignalRecord {
  const textForCheck = body || summary?.happened || ""
  return {
    chapterNumber: ch,
    wordCount: countVisibleChars(body),
    hookStrength: computeHookStrength(body, summary?.endingHook ?? ""),
    hasConflict: hasChapterConflict(textForCheck, summary, beats),
    hasPayoff: hasChapterPayoff(textForCheck, summary, beats),
    mcPresent: isMcPresentInChapter(protagonistName, body, summary, beats),
    isVolumeBoundary: VOLUME_SWITCH_RE.test(`${summary?.happened ?? ""} ${body.slice(-400)}`),
  }
}

async function loadChapterRecords(
  projectPath: string,
  options: CommercialConversionAuditOptions,
  warnings: string[],
): Promise<{ records: ChapterSignalRecord[]; protagonistName: string | null }> {
  const [discovered, summariesStore, arcsStore] = await Promise.all([
    discoverProjectChapterFiles(projectPath, "CommercialConversionAudit"),
    loadChapterSummaries(projectPath).catch((err) => {
      warnings.push(`加载章节摘要失败（已降级）：${toErrorMessage(err)}`)
      return { entries: [], lastUpdated: "" }
    }),
    loadEmotionalArcs(projectPath).catch((err) => {
      warnings.push(`加载情感弧线失败（已降级）：${toErrorMessage(err)}`)
      return { beats: [], lastUpdated: "" }
    }),
  ])

  const summaryByCh = new Map(summariesStore.entries.map((e) => [e.chapter, e]))
  const beatsByCh = new Map<number, EmotionalArcBeat[]>()
  for (const beat of arcsStore.beats) {
    const list = beatsByCh.get(beat.chapterNumber) ?? []
    list.push(beat)
    beatsByCh.set(beat.chapterNumber, list)
  }

  const protagonistName = inferProtagonistName(
    options.protagonistName,
    arcsStore.beats,
    summariesStore.entries,
  )

  const pathByChapter = new Map<number, string>()
  for (const file of discovered) {
    if (file.byName === null || pathByChapter.has(file.byName)) continue
    if (options.fromChapter !== undefined && file.byName < options.fromChapter) continue
    if (options.toChapter !== undefined && file.byName > options.toChapter) continue
    pathByChapter.set(file.byName, file.path)
  }

  const allChapterNums = new Set<number>([...pathByChapter.keys()])
  for (const entry of summariesStore.entries) {
    if (options.fromChapter !== undefined && entry.chapter < options.fromChapter) continue
    if (options.toChapter !== undefined && entry.chapter > options.toChapter) continue
    allChapterNums.add(entry.chapter)
  }

  const sortedNums = [...allChapterNums].sort((a, b) => a - b)
  // 流式限并发提取：单章正文读取并提炼信号后立即释放，避免 450 章正文同时驻留内存。
  const records = await mapBounded(sortedNums, CHAPTER_STREAM_READ_CONCURRENCY, async (ch) => {
    const filePath = pathByChapter.get(ch)
    let body = ""
    if (filePath) {
      try {
        const raw = await readFile(filePath)
        body = parseFrontmatter(raw).body
      } catch (err) {
        logger.warn("CommercialConversionAudit", "读取章节文件失败，已跳过", {
          path: filePath,
          error: toErrorMessage(err),
        })
        warnings.push(`读取第 ${ch} 章失败：${toErrorMessage(err)}`)
      }
    }
    return buildChapterSignalRecord(
      ch,
      body,
      summaryByCh.get(ch),
      beatsByCh.get(ch) ?? [],
      protagonistName,
    )
  })

  return { records, protagonistName }
}

function buildTopRecommendations(
  hookSlope: ChapterEndHookSlopeMetrics,
  payoffLatency: PayoffLatencyMetrics,
  mcSpotlight: McSpotlightMetrics,
  verdicts: readonly GoldenNodeVerdict[],
  cfg: PlatformThresholdConfig,
): string[] {
  const recs: string[] = []
  if (hookSlope.strongHookDensity < cfg.minStrongHookDensity) {
    recs.push(
      `章末强钩子密度 ${Math.round(hookSlope.strongHookDensity * 100)}% 低于平台建议 ${Math.round(cfg.minStrongHookDensity * 100)}%，建议对弱钩子章（${hookSlope.weakHookChapters.slice(0, 5).join(",")}）补充反转或危机断章。`,
    )
  }
  if (hookSlope.slope < -1.5) {
    recs.push(`章末钩子强度呈下降趋势（斜率 ${hookSlope.slope}），需在近章拉回悬念上升沿。`)
  }
  if (payoffLatency.breachedThreshold) {
    recs.push(
      `最长期待兑现时延达 ${payoffLatency.maxLatencyChapters} 章（超过阈值 ${payoffLatency.thresholdChapters} 章），建议缩短蓄压周期并安排阶段爽点。`,
    )
  }
  if (mcSpotlight.absenceWarning) {
    recs.push(
      `主角「${mcSpotlight.protagonistName ?? "主角"}」最长连续缺席 ${mcSpotlight.maxConsecutiveAbsentChapters} 章（>2 章），建议立即切回主角主视角。`,
    )
  }
  for (const v of verdicts) {
    for (const r of v.recommendations) {
      if (!recs.includes(r)) recs.push(r)
    }
  }
  return recs
}

/**
 * 确定性商业网文追读转化率与黄金节点体检。
 */
export async function auditCommercialConversion(
  projectPath: string,
  options: CommercialConversionAuditOptions = {},
): Promise<CommercialConversionReport> {
  const platform: CommercialPlatformPreset =
    options.platform && COMMERCIAL_PLATFORM_PRESETS.includes(options.platform)
      ? options.platform
      : "general"
  const cfg = PLATFORM_CONFIGS[platform]
  const warnings: string[] = []

  const { records, protagonistName } = await loadChapterRecords(projectPath, options, warnings)
  const hookScores = records.map((r) => r.hookStrength)
  const averageHookStrength =
    hookScores.length > 0
      ? round3(hookScores.reduce((s, x) => s + x, 0) / hookScores.length)
      : 0
  const strongCount = records.filter((r) => r.hookStrength >= 60).length
  const chapterEndHookSlope: ChapterEndHookSlopeMetrics = {
    averageHookStrength,
    strongHookDensity: records.length > 0 ? round3(strongCount / records.length) : 0,
    slope: computeLinearSlope(hookScores),
    weakHookChapters: records.filter((r) => r.hookStrength < 50).map((r) => r.chapterNumber),
  }

  const payoffLatency = computePayoffLatency(records, cfg.maxPayoffLatency)
  const mcSpotlightRatio = computeMcSpotlight(protagonistName, records)
  const dropOffRiskHeatmap = buildDropOffHeatmap(records, cfg)

  const paywallRange: [number, number] =
    typeof options.paywallChapter === "number" && Number.isInteger(options.paywallChapter) && options.paywallChapter >= 1
      ? [Math.max(1, options.paywallChapter - 3), options.paywallChapter + 2]
      : cfg.defaultPaywallRange

  const goldenNodeVerdicts: GoldenNodeVerdict[] = [
    evaluateNodeWindow("golden_3_chapters", "黄金 3 章首秀转化", [1, 3], records, cfg),
    evaluateNodeWindow("trial_push_100k", "10 万字试水推节点", cfg.trialPushRange, records, cfg),
    evaluateNodeWindow("paywall_vip_shelf", "上架收费（VIP）关键节点", paywallRange, records, cfg),
    evaluateVolumeSwitchNode(records, cfg),
  ]

  const avgRisk =
    dropOffRiskHeatmap.length > 0
      ? dropOffRiskHeatmap.reduce((sum, entry) => sum + entry.riskScore, 0) / dropOffRiskHeatmap.length
      : 0
  const overallConversionScore = Math.max(0, Math.min(100, Math.round(100 - avgRisk)))
  const overallStatus: "pass" | "watch" | "fail" =
    overallConversionScore >= 75 ? "pass" : overallConversionScore >= 50 ? "watch" : "fail"

  const recommendations = buildTopRecommendations(
    chapterEndHookSlope,
    payoffLatency,
    mcSpotlightRatio,
    goldenNodeVerdicts,
    cfg,
  )

  return {
    platform,
    analyzedChapterCount: records.length,
    chapterRange:
      records.length > 0
        ? [records[0].chapterNumber, records[records.length - 1].chapterNumber]
        : null,
    overallConversionScore,
    overallStatus,
    chapterEndHookSlope,
    payoffLatency,
    mcSpotlightRatio,
    dropOffRiskHeatmap,
    goldenNodeVerdicts,
    recommendations,
    warnings,
  }
}
