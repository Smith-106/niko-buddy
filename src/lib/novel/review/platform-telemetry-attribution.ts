// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

/**
 * platform-telemetry-attribution.ts — 商业平台实战留存回流与掉追读断崖归因（Issue #214.1，零 LLM 确定性引擎）。
 *
 * 能力边界：
 * 1. 持久化 `.novel/platform-metrics.json`（`withProjectLock` + `writeFileAtomic` + DI，损坏 JSON 拒绝降级）；
 * 2. 支持 CSV / TSV / JSON 导入番茄/起点后台分章完读率、追读留存率、段评数与催更数，
 *    兼容百分号字符串（如 `"68.5%"`）与 `0..1` / `0..100` 归一化，自动计算环比掉幅 `dropDelta`；
 * 3. 自动定位单章环比跌 > 3%（0.03）或连跌 3 章的留存断崖（`retentionCliffs`），
 *    结合章节特征（钩子分、AI 味惩罚分、字数、章名类型）做确定性交叉归因并输出按严重度排序的精修单（`remasterSuggestions`）。
 */

import { createDirectory, readFile, writeFileAtomic } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { isFileNotFoundError, toErrorMessage } from "@/lib/utils"
import { withProjectLock } from "../novel-locks"

const PLATFORM_METRICS_FILE = ".novel/platform-metrics.json"
const PLATFORM_METRICS_SCHEMA_VERSION = 1

export type PlatformTelemetrySource = "tomato" | "qidian" | "general"
export type PlatformMetricsFormat = "csv" | "tsv" | "json"
export type ChapterTitleType =
  | "generic_number"
  | "plain_summary"
  | "suspense_hook"
  | "conflict_punch"
  | "emotion_hook"
  | "other"

export type CliffTrigger = "single_chapter_drop" | "consecutive_3_drop" | "both"
export type CliffSeverity = "critical" | "high" | "medium"

export type AttributionCauseCode =
  | "weak_ending_hook"
  | "high_ai_flavor"
  | "word_count_short"
  | "word_count_bloated"
  | "weak_chapter_title"
  | "low_reader_engagement"
  | "opening_packaging_friction"
  | "unattributed_plot_pacing"

export interface PlatformChapterMetric {
  chapterNumber: number
  /** 分章完读率，归一化至 0..1。 */
  completionRate: number
  /** 追读率/留存率，归一化至 0..1（可选）。 */
  readerRetention?: number
  /** 段评数（可选）。 */
  paragraphComments?: number
  /** 催更数（可选）。 */
  urgeCount?: number
  /** 相对上一相邻章节的环比掉幅（正值表示下跌，如 0.045 表示跌 4.5%）。 */
  dropDelta: number
}

export interface PlatformMetricsStore {
  schemaVersion: 1
  platform: PlatformTelemetrySource
  metrics: PlatformChapterMetric[]
  updatedAt: string
}

export interface PlatformMetricsIoDeps {
  readFile?: (path: string) => Promise<string>
  writeFileAtomic?: (path: string, contents: string) => Promise<void>
  createDirectory?: (path: string) => Promise<void>
  now?: () => string
}

export interface ImportPlatformMetricsOptions {
  format?: PlatformMetricsFormat
  platform?: PlatformTelemetrySource
  /** 默认 "merge"（按章号合并覆盖）；设为 "replace" 整表替换。 */
  mode?: "merge" | "replace"
}

export interface ImportPlatformMetricsResult {
  store: PlatformMetricsStore
  importedCount: number
  totalCount: number
  format: PlatformMetricsFormat
}

export interface ChapterAttributionFeature {
  chapterNumber: number
  /** 章末钩子强度分（0..100，默认 < 50 视为弱钩子）。 */
  hookScore?: number
  /** AI 味惩罚分（0..100，默认 >= 30 视为高 AI 味）。 */
  aiPenaltyScore?: number
  /** 本章正文字数。 */
  wordCount?: number
  /** 章名类型。 */
  titleType?: ChapterTitleType
}

export interface AttributionCause {
  code: AttributionCauseCode
  weight: number
  evidence: string
  action: string
}

export interface RetentionCliff {
  chapterNumber: number
  startChapter: number
  trigger: CliffTrigger
  severity: CliffSeverity
  dropDelta: number
  cumulativeDrop: number
  consecutiveDropCount: number
  completionRate: number
  readerRetention?: number
  causes: AttributionCause[]
}

export interface RemasterSuggestion {
  chapterNumber: number
  severity: CliffSeverity
  priorityScore: number
  trigger: CliffTrigger
  dropDelta: number
  cumulativeDrop: number
  causes: AttributionCause[]
  actions: string[]
  summary: string
}

export interface OpeningPackagingDiagnosis {
  evaluatedChapters: number[]
  chapter1CompletionRate?: number
  chapter3RetentionRate?: number
  dropThroughOpening?: number
  status: "healthy" | "watch" | "critical" | "insufficient_data"
  findings: string[]
}

export interface PlatformAttributionOptions {
  /** 单章环比下跌触发阈值，默认 0.03（3%）。 */
  singleDropThreshold?: number
  /** 连续下跌章数触发阈值，默认 3。 */
  consecutiveDropChapters?: number
  /** 弱钩子阈值（0..100），默认 50。 */
  weakHookThreshold?: number
  /** 高 AI 味惩罚阈值（0..100），默认 30。 */
  highAiPenaltyThreshold?: number
  /** 过短字数阈值，默认 1800。 */
  minWordCount?: number
  /** 过长注水字数阈值，默认 5500。 */
  maxWordCount?: number
}

export interface PlatformAttributionReport {
  platform: PlatformTelemetrySource
  totalChapters: number
  averageCompletionRate: number
  averageReaderRetention: number | null
  worstDropChapter: number | null
  worstDropDelta: number
  retentionCliffs: RetentionCliff[]
  remasterSuggestions: RemasterSuggestion[]
  openingPackaging: OpeningPackagingDiagnosis
}

interface ResolvedIoDeps {
  readFile: (path: string) => Promise<string>
  writeFileAtomic: (path: string, contents: string) => Promise<void>
  createDirectory: (path: string) => Promise<void>
  now: () => string
}

interface ParsedMetricRow {
  chapterNumber: number
  completionRate: number
  readerRetention?: number
  paragraphComments?: number
  urgeCount?: number
}

const DEFAULT_SINGLE_DROP_THRESHOLD = 0.03
const DEFAULT_CONSECUTIVE_DROP_CHAPTERS = 3
const DEFAULT_WEAK_HOOK_THRESHOLD = 50
const DEFAULT_HIGH_AI_PENALTY_THRESHOLD = 30
const DEFAULT_MIN_WORD_COUNT = 1800
const DEFAULT_MAX_WORD_COUNT = 5500

const SEVERITY_RANK: Readonly<Record<CliffSeverity, number>> = {
  critical: 0,
  high: 1,
  medium: 2,
}

const HEADER_ALIASES: Readonly<Record<string, keyof ParsedMetricRow>> = {
  chapternumber: "chapterNumber",
  chapter_number: "chapterNumber",
  chapter: "chapterNumber",
  ch: "chapterNumber",
  章号: "chapterNumber",
  章节: "chapterNumber",
  章节号: "chapterNumber",
  completionrate: "completionRate",
  completion_rate: "completionRate",
  chaptercompletionrate: "completionRate",
  完读率: "completionRate",
  分章完读率: "completionRate",
  readerretention: "readerRetention",
  reader_retention: "readerRetention",
  retention: "readerRetention",
  retentionrate: "readerRetention",
  追读率: "readerRetention",
  留存率: "readerRetention",
  追读留存率: "readerRetention",
  paragraphcomments: "paragraphComments",
  paragraph_comments: "paragraphComments",
  comments: "paragraphComments",
  段评: "paragraphComments",
  段评数: "paragraphComments",
  章评数: "paragraphComments",
  urgecount: "urgeCount",
  urge_count: "urgeCount",
  urges: "urgeCount",
  催更: "urgeCount",
  催更数: "urgeCount",
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000
}

function resolveIoDeps(deps?: PlatformMetricsIoDeps): ResolvedIoDeps {
  return {
    readFile: deps?.readFile ?? readFile,
    writeFileAtomic: deps?.writeFileAtomic ?? writeFileAtomic,
    createDirectory: deps?.createDirectory ?? createDirectory,
    now: deps?.now ?? (() => new Date().toISOString()),
  }
}

function parsePlatformSource(value: unknown): PlatformTelemetrySource {
  if (value === "tomato" || value === "qidian" || value === "general") {
    return value
  }
  return "general"
}

function metricsFilePath(projectPath: string): string {
  return `${normalizePath(projectPath).replace(/\/+$/, "")}/${PLATFORM_METRICS_FILE}`
}

function normalizeRate(raw: unknown): number | undefined {
  if (raw === undefined || raw === null) return undefined
  let numeric: number
  let explicitPercent = false
  if (typeof raw === "number") {
    numeric = raw
  } else if (typeof raw === "string") {
    const trimmed = raw.trim()
    if (!trimmed) return undefined
    if (trimmed.endsWith("%")) {
      explicitPercent = true
      numeric = Number(trimmed.slice(0, -1).trim())
    } else {
      numeric = Number(trimmed)
    }
  } else {
    return undefined
  }
  if (!Number.isFinite(numeric) || numeric < 0) return undefined
  const normalized = explicitPercent || numeric > 1 ? numeric / 100 : numeric
  if (normalized > 1) return 1
  return round4(normalized)
}

function normalizePositiveInt(raw: unknown): number | undefined {
  if (raw === undefined || raw === null) return undefined
  const numeric = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw.trim()) : Number.NaN
  if (!Number.isFinite(numeric)) return undefined
  const floored = Math.floor(numeric)
  return floored >= 1 ? floored : undefined
}

function normalizeNonNegativeInt(raw: unknown): number | undefined {
  if (raw === undefined || raw === null) return undefined
  const numeric = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw.trim()) : Number.NaN
  if (!Number.isFinite(numeric) || numeric < 0) return undefined
  return Math.floor(numeric)
}

function primaryRetentionValue(metric: Pick<PlatformChapterMetric, "completionRate" | "readerRetention">): number {
  return metric.readerRetention ?? metric.completionRate
}

function computeDropDeltas(rows: readonly ParsedMetricRow[]): PlatformChapterMetric[] {
  const deduped = new Map<number, ParsedMetricRow>()
  for (const row of rows) {
    deduped.set(row.chapterNumber, row)
  }
  const sorted = Array.from(deduped.values()).sort((a, b) => a.chapterNumber - b.chapterNumber)
  const result: PlatformChapterMetric[] = []

  for (let i = 0; i < sorted.length; i += 1) {
    const current = sorted[i]!
    const prev = i > 0 ? sorted[i - 1] : undefined
    const dropDelta = prev
      ? round4(primaryRetentionValue(prev) - primaryRetentionValue(current))
      : 0
    result.push({
      chapterNumber: current.chapterNumber,
      completionRate: current.completionRate,
      ...(current.readerRetention !== undefined ? { readerRetention: current.readerRetention } : {}),
      ...(current.paragraphComments !== undefined ? { paragraphComments: current.paragraphComments } : {}),
      ...(current.urgeCount !== undefined ? { urgeCount: current.urgeCount } : {}),
      dropDelta,
    })
  }
  return result
}

function normalizeRecordToRow(record: Record<string, unknown>, rowIndex: number): ParsedMetricRow {
  const mapped: Partial<Record<keyof ParsedMetricRow, unknown>> = {}
  for (const [rawKey, value] of Object.entries(record)) {
    const canonicalKey = HEADER_ALIASES[rawKey.trim().toLowerCase()]
    if (canonicalKey && mapped[canonicalKey] === undefined) {
      mapped[canonicalKey] = value
    }
  }
  const chapterNumber = normalizePositiveInt(mapped.chapterNumber)
  if (chapterNumber === undefined) {
    throw new Error(`[platform-telemetry] 第 ${rowIndex + 1} 条记录缺少有效章号 (chapterNumber)`)
  }
  const completionRate = normalizeRate(mapped.completionRate)
  const readerRetention = normalizeRate(mapped.readerRetention)
  if (completionRate === undefined && readerRetention === undefined) {
    throw new Error(
      `[platform-telemetry] 第 ${chapterNumber} 章缺少有效完读率 (completionRate) 或留存率 (readerRetention)`,
    )
  }
  const paragraphComments = normalizeNonNegativeInt(mapped.paragraphComments)
  const urgeCount = normalizeNonNegativeInt(mapped.urgeCount)
  return {
    chapterNumber,
    completionRate: completionRate ?? readerRetention!,
    ...(readerRetention !== undefined ? { readerRetention } : {}),
    ...(paragraphComments !== undefined ? { paragraphComments } : {}),
    ...(urgeCount !== undefined ? { urgeCount } : {}),
  }
}

function splitDelimitedLine(line: string, delimiter: string): string[] {
  const fields: string[] = []
  let current = ""
  let inQuotes = false
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!
    if (ch === "\"") {
      if (inQuotes && line[i + 1] === "\"") {
        current += "\""
        i += 1
      } else {
        inQuotes = !inQuotes
      }
      continue
    }
    if (ch === delimiter && !inQuotes) {
      fields.push(current.trim())
      current = ""
      continue
    }
    current += ch
  }
  fields.push(current.trim())
  return fields
}

function detectFormat(rawText: string, explicitFormat?: PlatformMetricsFormat): PlatformMetricsFormat {
  if (explicitFormat) return explicitFormat
  const trimmed = rawText.replace(/^\uFEFF/, "").trim()
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    return "json"
  }
  const firstLine = trimmed.split(/\r?\n/)[0] ?? ""
  if (firstLine.includes("\t")) {
    return "tsv"
  }
  return "csv"
}

function parseJsonRows(rawText: string): ParsedMetricRow[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch (err) {
    throw new Error(`[platform-telemetry] JSON 解析失败：${toErrorMessage(err)}`)
  }
  let rawList: unknown
  if (Array.isArray(parsed)) {
    rawList = parsed
  } else if (isPlainRecord(parsed) && Array.isArray(parsed.metrics)) {
    rawList = parsed.metrics
  } else if (isPlainRecord(parsed) && Array.isArray(parsed.chapters)) {
    rawList = parsed.chapters
  } else {
    throw new Error("[platform-telemetry] JSON 必须为数组，或包含 metrics / chapters 数组字段")
  }
  const rows: ParsedMetricRow[] = []
  if (!Array.isArray(rawList)) return rows
  for (let i = 0; i < rawList.length; i += 1) {
    const item = rawList[i]
    if (!isPlainRecord(item)) {
      throw new Error(`[platform-telemetry] 第 ${i + 1} 条 JSON 记录不是对象`)
    }
    rows.push(normalizeRecordToRow(item, i))
  }
  return rows
}

function parseDelimitedRows(rawText: string, delimiter: string): ParsedMetricRow[] {
  const lines = rawText
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  if (lines.length < 2) {
    throw new Error("[platform-telemetry] CSV/TSV 数据至少需要表头行与 1 行有效数据")
  }
  const headers = splitDelimitedLine(lines[0]!, delimiter)
  const rows: ParsedMetricRow[] = []
  for (let i = 1; i < lines.length; i += 1) {
    const cells = splitDelimitedLine(lines[i]!, delimiter)
    const record: Record<string, unknown> = {}
    for (let col = 0; col < headers.length; col += 1) {
      const header = headers[col]
      if (header) {
        record[header] = cells[col] ?? ""
      }
    }
    rows.push(normalizeRecordToRow(record, i - 1))
  }
  return rows
}

/**
 * 解析 CSV / TSV / JSON 格式的平台分章完读率与留存数据，归一化至 0..1 并计算环比掉幅。
 */
export function parsePlatformMetrics(
  rawText: string,
  format?: PlatformMetricsFormat,
): { format: PlatformMetricsFormat; metrics: PlatformChapterMetric[] } {
  const resolvedFormat = detectFormat(rawText, format)
  const rows =
    resolvedFormat === "json"
      ? parseJsonRows(rawText)
      : parseDelimitedRows(rawText, resolvedFormat === "tsv" ? "\t" : ",")
  if (rows.length === 0) {
    throw new Error("[platform-telemetry] 未解析到任何有效章节数据")
  }
  return {
    format: resolvedFormat,
    metrics: computeDropDeltas(rows),
  }
}

function emptyMetricsStore(platform: PlatformTelemetrySource = "general"): PlatformMetricsStore {
  return {
    schemaVersion: PLATFORM_METRICS_SCHEMA_VERSION,
    platform,
    metrics: [],
    updatedAt: "",
  }
}

/**
 * 读取 `.novel/platform-metrics.json`。仅 ENOENT 返回空存储；损坏 JSON 或非法结构 fail-closed 抛错。
 */
export async function loadPlatformMetrics(
  projectPath: string,
  deps?: PlatformMetricsIoDeps,
): Promise<PlatformMetricsStore> {
  const io = resolveIoDeps(deps)
  let raw: string
  try {
    raw = await io.readFile(metricsFilePath(projectPath))
  } catch (err) {
    if (isFileNotFoundError(err)) {
      return emptyMetricsStore()
    }
    throw err
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    throw new Error(`[platform-telemetry] platform-metrics.json 损坏：${toErrorMessage(err)}`)
  }
  if (!isPlainRecord(parsed) || !Array.isArray(parsed.metrics)) {
    throw new Error("[platform-telemetry] platform-metrics.json 缺少有效的 metrics 数组")
  }
  const rows: ParsedMetricRow[] = []
  for (let i = 0; i < parsed.metrics.length; i += 1) {
    const item = parsed.metrics[i]
    if (!isPlainRecord(item)) {
      throw new Error(`[platform-telemetry] platform-metrics.json 第 ${i + 1} 条记录格式非法`)
    }
    rows.push(normalizeRecordToRow(item, i))
  }
  return {
    schemaVersion: PLATFORM_METRICS_SCHEMA_VERSION,
    platform: parsePlatformSource(parsed.platform),
    metrics: computeDropDeltas(rows),
    updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : "",
  }
}

/**
 * 导入 CSV / TSV / JSON 平台留存数据并原子持久化至 `.novel/platform-metrics.json`（走项目互斥锁）。
 */
export async function importPlatformMetrics(
  projectPath: string,
  rawText: string,
  options?: ImportPlatformMetricsOptions,
  deps?: PlatformMetricsIoDeps,
): Promise<ImportPlatformMetricsResult> {
  const io = resolveIoDeps(deps)
  const parsed = parsePlatformMetrics(rawText, options?.format)
  const mode = options?.mode ?? "merge"

  return withProjectLock(`platform-metrics:${projectPath}`, async () => {
    const existing = mode === "merge" ? await loadPlatformMetrics(projectPath, io) : emptyMetricsStore()
    const mergedRows: ParsedMetricRow[] =
      mode === "merge"
        ? [
            ...existing.metrics.map((m) => ({
              chapterNumber: m.chapterNumber,
              completionRate: m.completionRate,
              ...(m.readerRetention !== undefined ? { readerRetention: m.readerRetention } : {}),
              ...(m.paragraphComments !== undefined ? { paragraphComments: m.paragraphComments } : {}),
              ...(m.urgeCount !== undefined ? { urgeCount: m.urgeCount } : {}),
            })),
            ...parsed.metrics.map((m) => ({
              chapterNumber: m.chapterNumber,
              completionRate: m.completionRate,
              ...(m.readerRetention !== undefined ? { readerRetention: m.readerRetention } : {}),
              ...(m.paragraphComments !== undefined ? { paragraphComments: m.paragraphComments } : {}),
              ...(m.urgeCount !== undefined ? { urgeCount: m.urgeCount } : {}),
            })),
          ]
        : parsed.metrics

    const nextStore: PlatformMetricsStore = {
      schemaVersion: PLATFORM_METRICS_SCHEMA_VERSION,
      platform: options?.platform ?? existing.platform,
      metrics: computeDropDeltas(mergedRows),
      updatedAt: io.now(),
    }

    const novelDir = `${normalizePath(projectPath).replace(/\/+$/, "")}/.novel`
    await io.createDirectory(novelDir)
    await io.writeFileAtomic(metricsFilePath(projectPath), `${JSON.stringify(nextStore, null, 2)}\n`)

    return {
      store: nextStore,
      importedCount: parsed.metrics.length,
      totalCount: nextStore.metrics.length,
      format: parsed.format,
    }
  })
}

function buildEngagementBaseline(
  metrics: readonly PlatformChapterMetric[],
  index: number,
): { avgComments: number | null; avgUrges: number | null } {
  const start = Math.max(0, index - 5)
  let commentSum = 0
  let commentCount = 0
  let urgeSum = 0
  let urgeCount = 0
  for (let i = start; i < index; i += 1) {
    const item = metrics[i]!
    if (item.paragraphComments !== undefined) {
      commentSum += item.paragraphComments
      commentCount += 1
    }
    if (item.urgeCount !== undefined) {
      urgeSum += item.urgeCount
      urgeCount += 1
    }
  }
  return {
    avgComments: commentCount > 0 ? commentSum / commentCount : null,
    avgUrges: urgeCount > 0 ? urgeSum / urgeCount : null,
  }
}

interface AttributionThresholds {
  weakHookThreshold: number
  highAiPenaltyThreshold: number
  minWordCount: number
  maxWordCount: number
}

function collectFeatureCliffCauses(
  feature: ChapterAttributionFeature,
  thresholds: AttributionThresholds,
): AttributionCause[] {
  const causes: AttributionCause[] = []
  if (feature.hookScore !== undefined && feature.hookScore < thresholds.weakHookThreshold) {
    causes.push({
      code: "weak_ending_hook",
      weight: 30,
      evidence: `章末钩子分 ${feature.hookScore} 低于阈值 ${thresholds.weakHookThreshold}`,
      action: "重写章末最后 300 字，将平收总结改为未完悬念、反转信息差或紧迫倒计时钩子",
    })
  }
  if (feature.aiPenaltyScore !== undefined && feature.aiPenaltyScore >= thresholds.highAiPenaltyThreshold) {
    causes.push({
      code: "high_ai_flavor",
      weight: 26,
      evidence: `章节 AI 味惩罚分 ${feature.aiPenaltyScore} 达到/超过告警线 ${thresholds.highAiPenaltyThreshold}`,
      action: "执行去 AI 味精修：删去总结腔与工整排比，用具体感官动作和短促对白替换抽象情绪概括",
    })
  }
  if (feature.wordCount !== undefined && feature.wordCount < thresholds.minWordCount) {
    causes.push({
      code: "word_count_short",
      weight: 18,
      evidence: `本章节字数 ${feature.wordCount} 低于商业连载下限 ${thresholds.minWordCount}`,
      action: "补足核心场景冲突推进或信息增量，避免过短水章引发追读断层",
    })
  } else if (feature.wordCount !== undefined && feature.wordCount > thresholds.maxWordCount) {
    causes.push({
      code: "word_count_bloated",
      weight: 18,
      evidence: `本章节字数 ${feature.wordCount} 超过阅读疲劳上限 ${thresholds.maxWordCount}`,
      action: "拆分冗余过渡段落或按情绪峰拆分为两章，压缩单章阅读负担",
    })
  }
  if (feature.titleType === "generic_number" || feature.titleType === "plain_summary") {
    causes.push({
      code: "weak_chapter_title",
      weight: 14,
      evidence: `章名类型为「${feature.titleType}」，缺乏情绪或悬念抓手`,
      action: "将平铺/纯编号章名重构为具象冲突或强反差悬念标题（保留核心信息差）",
    })
  }
  return causes
}

function buildEngagementDropCause(
  metric: PlatformChapterMetric,
  baseline: { avgComments: number | null; avgUrges: number | null },
): AttributionCause | null {
  const commentsDropped =
    metric.paragraphComments !== undefined
    && baseline.avgComments !== null
    && baseline.avgComments >= 4
    && metric.paragraphComments <= baseline.avgComments * 0.5
  const urgesDropped =
    metric.urgeCount !== undefined
    && baseline.avgUrges !== null
    && baseline.avgUrges >= 4
    && metric.urgeCount <= baseline.avgUrges * 0.5
  if (!commentsDropped && !urgesDropped) return null

  const parts: string[] = []
  if (commentsDropped) {
    parts.push(`段评数 ${metric.paragraphComments} 较近窗均值 ${baseline.avgComments!.toFixed(1)} 跌超 50%`)
  }
  if (urgesDropped) {
    parts.push(`催更数 ${metric.urgeCount} 较近窗均值 ${baseline.avgUrges!.toFixed(1)} 跌超 50%`)
  }
  return {
    code: "low_reader_engagement",
    weight: 20,
    evidence: parts.join("；"),
    action: "在章节中段增设互动槽点、金句台词或预期反转点，拉升段评与催更互动率",
  }
}

function attributeCliffCauses(
  metric: PlatformChapterMetric,
  feature: ChapterAttributionFeature | undefined,
  baseline: { avgComments: number | null; avgUrges: number | null },
  thresholds: AttributionThresholds,
): AttributionCause[] {
  const causes: AttributionCause[] = []

  if (metric.chapterNumber <= 3) {
    causes.push({
      code: "opening_packaging_friction",
      weight: 28,
      evidence: `黄金前 3 章（第 ${metric.chapterNumber} 章）发生留存断崖，完读率 ${(metric.completionRate * 100).toFixed(1)}%`,
      action: "核查简介卖点兑现度与前 500 字开篇切入冲突，删除背景科普铺垫，提前抛出主角核心危机与金手指期望",
    })
  }
  if (feature) {
    causes.push(...collectFeatureCliffCauses(feature, thresholds))
  }
  const engagementCause = buildEngagementDropCause(metric, baseline)
  if (engagementCause) {
    causes.push(engagementCause)
  }
  if (causes.length === 0) {
    causes.push({
      code: "unattributed_plot_pacing",
      weight: 15,
      evidence: "常规表层特征未触线，推测存在剧情期待落空、战力/人设违和或换地图节奏断层",
      action: "对照前 3 章承诺的爽点预期逐段复盘，排查主角降智、支线喧宾夺主或无效水剧情",
    })
  }

  return causes.sort((a, b) => b.weight - a.weight || a.code.localeCompare(b.code))
}

function classifyCliffSeverity(
  trigger: CliffTrigger,
  dropDelta: number,
  cumulativeDrop: number,
): CliffSeverity {
  if (trigger === "both" || dropDelta >= 0.08 || cumulativeDrop >= 0.12) {
    return "critical"
  }
  if (trigger === "consecutive_3_drop" || dropDelta >= 0.05) {
    return "high"
  }
  return "medium"
}

function computePriorityScore(
  severity: CliffSeverity,
  dropDelta: number,
  cumulativeDrop: number,
  causes: readonly AttributionCause[],
): number {
  const base = severity === "critical" ? 70 : severity === "high" ? 50 : 30
  const dropBoost = Math.min(20, Math.round(Math.max(dropDelta, cumulativeDrop) * 150))
  const causeBoost = Math.min(10, causes.length * 3)
  return Math.min(100, base + dropBoost + causeBoost)
}

function diagnoseOpeningPackaging(
  metrics: readonly PlatformChapterMetric[],
): OpeningPackagingDiagnosis {
  const opening = metrics.filter((m) => m.chapterNumber >= 1 && m.chapterNumber <= 3)
  if (opening.length === 0) {
    return {
      evaluatedChapters: [],
      status: "insufficient_data",
      findings: ["缺少前 3 章实战完读率数据，无法评估开篇与简介包装转化"],
    }
  }
  const ch1 = opening.find((m) => m.chapterNumber === 1)
  const ch3 = opening.find((m) => m.chapterNumber === 3)
  const firstRate = primaryRetentionValue(opening[0]!)
  const lastRate = primaryRetentionValue(opening[opening.length - 1]!)
  const dropThroughOpening = opening.length >= 2 ? round4(firstRate - lastRate) : 0
  const findings: string[] = []
  let status: OpeningPackagingDiagnosis["status"] = "healthy"

  if (ch1 && ch1.completionRate < 0.6) {
    status = "critical"
    findings.push(
      `第 1 章完读率仅 ${(ch1.completionRate * 100).toFixed(1)}%（< 60%），存在简介预期错配或前 500 字入戏过慢风险`,
    )
  }
  if (dropThroughOpening >= 0.15) {
    status = "critical"
    findings.push(
      `开篇区间累计流失 ${(dropThroughOpening * 100).toFixed(1)}%，黄金 3 章留存断层严重`,
    )
  } else if (dropThroughOpening >= 0.08 || (ch3 && primaryRetentionValue(ch3) < 0.5)) {
    if (status === "healthy") status = "watch"
    findings.push(
      `黄金 3 章留存下滑偏快（累计掉幅 ${(dropThroughOpening * 100).toFixed(1)}%），建议强化第 1–3 章钩子密度`,
    )
  }
  if (findings.length === 0) {
    findings.push("黄金 3 章实战留存表现平稳，开篇与简介承接健康")
  }

  return {
    evaluatedChapters: opening.map((m) => m.chapterNumber),
    ...(ch1 ? { chapter1CompletionRate: ch1.completionRate } : {}),
    ...(ch3 ? { chapter3RetentionRate: primaryRetentionValue(ch3) } : {}),
    ...(opening.length >= 2 ? { dropThroughOpening } : {}),
    status,
    findings,
  }
}

function isPlatformMetricsStore(
  v: PlatformMetricsStore | readonly PlatformChapterMetric[],
): v is PlatformMetricsStore {
  return !Array.isArray(v) && "metrics" in v
}

function buildFeatureMap(
  chapterFeatures?: readonly ChapterAttributionFeature[],
): Map<number, ChapterAttributionFeature> {
  const featureMap = new Map<number, ChapterAttributionFeature>()
  if (!chapterFeatures) return featureMap
  for (const feat of chapterFeatures) {
    featureMap.set(feat.chapterNumber, feat)
  }
  return featureMap
}

function resolveAttributionConfig(options?: PlatformAttributionOptions): {
  singleDropThreshold: number
  consecutiveDropChapters: number
  thresholds: AttributionThresholds
} {
  return {
    singleDropThreshold: options?.singleDropThreshold ?? DEFAULT_SINGLE_DROP_THRESHOLD,
    consecutiveDropChapters: Math.max(
      2,
      Math.floor(options?.consecutiveDropChapters ?? DEFAULT_CONSECUTIVE_DROP_CHAPTERS),
    ),
    thresholds: {
      weakHookThreshold: options?.weakHookThreshold ?? DEFAULT_WEAK_HOOK_THRESHOLD,
      highAiPenaltyThreshold: options?.highAiPenaltyThreshold ?? DEFAULT_HIGH_AI_PENALTY_THRESHOLD,
      minWordCount: options?.minWordCount ?? DEFAULT_MIN_WORD_COUNT,
      maxWordCount: options?.maxWordCount ?? DEFAULT_MAX_WORD_COUNT,
    },
  }
}

function computeMetricAggregates(metrics: readonly PlatformChapterMetric[]): {
  averageCompletionRate: number
  averageReaderRetention: number | null
  worstDropChapter: number | null
  worstDropDelta: number
} {
  let completionSum = 0
  let retentionSum = 0
  let retentionCount = 0
  let worstDropChapter: number | null = null
  let worstDropDelta = 0

  for (let i = 0; i < metrics.length; i += 1) {
    const metric = metrics[i]!
    completionSum += metric.completionRate
    if (metric.readerRetention !== undefined) {
      retentionSum += metric.readerRetention
      retentionCount += 1
    }
    if (i > 0 && metric.dropDelta > worstDropDelta) {
      worstDropDelta = metric.dropDelta
      worstDropChapter = metric.chapterNumber
    }
  }

  return {
    averageCompletionRate: metrics.length > 0 ? round4(completionSum / metrics.length) : 0,
    averageReaderRetention: retentionCount > 0 ? round4(retentionSum / retentionCount) : null,
    worstDropChapter,
    worstDropDelta,
  }
}

function createRetentionCliff(
  metrics: readonly PlatformChapterMetric[],
  index: number,
  streak: number,
  streakStartIdx: number,
  hitSingle: boolean,
  hitConsecutive: boolean,
  featureMap: ReadonlyMap<number, ChapterAttributionFeature>,
  thresholds: AttributionThresholds,
): RetentionCliff {
  const metric = metrics[index]!
  const trigger: CliffTrigger =
    hitSingle && hitConsecutive
      ? "both"
      : hitSingle
        ? "single_chapter_drop"
        : "consecutive_3_drop"
  const startMetric = hitConsecutive ? metrics[streakStartIdx]! : metric
  const cumulativeDrop = hitConsecutive
    ? round4(primaryRetentionValue(startMetric) - primaryRetentionValue(metric))
    : metric.dropDelta
  const severity = classifyCliffSeverity(trigger, metric.dropDelta, cumulativeDrop)
  const baseline = buildEngagementBaseline(metrics, index)
  const causes = attributeCliffCauses(metric, featureMap.get(metric.chapterNumber), baseline, thresholds)

  return {
    chapterNumber: metric.chapterNumber,
    startChapter: hitConsecutive ? metrics[streakStartIdx + 1]!.chapterNumber : metric.chapterNumber,
    trigger,
    severity,
    dropDelta: metric.dropDelta,
    cumulativeDrop,
    consecutiveDropCount: streak,
    completionRate: metric.completionRate,
    ...(metric.readerRetention !== undefined ? { readerRetention: metric.readerRetention } : {}),
    causes,
  }
}

function detectRetentionCliffs(
  metrics: readonly PlatformChapterMetric[],
  featureMap: ReadonlyMap<number, ChapterAttributionFeature>,
  singleDropThreshold: number,
  consecutiveDropChapters: number,
  thresholds: AttributionThresholds,
): RetentionCliff[] {
  const retentionCliffs: RetentionCliff[] = []
  let streak = 0
  let streakStartIdx = 0

  for (let i = 0; i < metrics.length; i += 1) {
    const metric = metrics[i]!
    if (i > 0 && metric.dropDelta > 0) {
      if (streak === 0) streakStartIdx = i - 1
      streak += 1
    } else {
      streak = 0
      streakStartIdx = i
    }

    const hitSingle = i > 0 && metric.dropDelta > singleDropThreshold
    const hitConsecutive = streak >= consecutiveDropChapters
    if (hitSingle || hitConsecutive) {
      retentionCliffs.push(
        createRetentionCliff(
          metrics,
          i,
          streak,
          streakStartIdx,
          hitSingle,
          hitConsecutive,
          featureMap,
          thresholds,
        ),
      )
    }
  }

  return retentionCliffs
}

function buildRemasterSuggestion(cliff: RetentionCliff): RemasterSuggestion {
  const priorityScore = computePriorityScore(
    cliff.severity,
    cliff.dropDelta,
    cliff.cumulativeDrop,
    cliff.causes,
  )
  const actions = Array.from(new Set(cliff.causes.map((c) => c.action)))
  const triggerText =
    cliff.trigger === "both"
      ? `单章骤降 ${(cliff.dropDelta * 100).toFixed(1)}% 且连跌 ${cliff.consecutiveDropCount} 章（累计 ${(cliff.cumulativeDrop * 100).toFixed(1)}%）`
      : cliff.trigger === "single_chapter_drop"
        ? `单章环比骤降 ${(cliff.dropDelta * 100).toFixed(1)}%`
        : `连续下跌 ${cliff.consecutiveDropCount} 章（累计 ${(cliff.cumulativeDrop * 100).toFixed(1)}%）`
  return {
    chapterNumber: cliff.chapterNumber,
    severity: cliff.severity,
    priorityScore,
    trigger: cliff.trigger,
    dropDelta: cliff.dropDelta,
    cumulativeDrop: cliff.cumulativeDrop,
    causes: cliff.causes,
    actions,
    summary: `第 ${cliff.chapterNumber} 章触发留存断崖（${triggerText}），首要归因：${cliff.causes[0]!.evidence}`,
  }
}

function buildRemasterSuggestions(retentionCliffs: readonly RetentionCliff[]): RemasterSuggestion[] {
  return retentionCliffs
    .map(buildRemasterSuggestion)
    .sort((a, b) => {
      const sevDiff = SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]
      if (sevDiff !== 0) return sevDiff
      if (b.priorityScore !== a.priorityScore) return b.priorityScore - a.priorityScore
      return a.chapterNumber - b.chapterNumber
    })
}

/**
 * 确定性掉追读断崖定位与交叉归因引擎：
 * 识别单章环比跌 > 3% 或连跌 3 章的留存断崖，结合章节特征生成按严重度排序的精修单。
 */
export function analyzePlatformTelemetryAttribution(
  input: PlatformMetricsStore | readonly PlatformChapterMetric[],
  chapterFeatures?: readonly ChapterAttributionFeature[],
  options?: PlatformAttributionOptions,
): PlatformAttributionReport {
  const platform: PlatformTelemetrySource = isPlatformMetricsStore(input) ? input.platform : "general"
  const rawMetrics: readonly PlatformChapterMetric[] = isPlatformMetricsStore(input)
    ? input.metrics
    : input
  const metrics = computeDropDeltas(
    rawMetrics.map((m) => ({
      chapterNumber: m.chapterNumber,
      completionRate: m.completionRate,
      ...(m.readerRetention !== undefined ? { readerRetention: m.readerRetention } : {}),
      ...(m.paragraphComments !== undefined ? { paragraphComments: m.paragraphComments } : {}),
      ...(m.urgeCount !== undefined ? { urgeCount: m.urgeCount } : {}),
    })),
  )

  const { singleDropThreshold, consecutiveDropChapters, thresholds } = resolveAttributionConfig(options)
  const featureMap = buildFeatureMap(chapterFeatures)
  const aggregates = computeMetricAggregates(metrics)
  const retentionCliffs = detectRetentionCliffs(
    metrics,
    featureMap,
    singleDropThreshold,
    consecutiveDropChapters,
    thresholds,
  )
  const remasterSuggestions = buildRemasterSuggestions(retentionCliffs)

  return {
    platform,
    totalChapters: metrics.length,
    averageCompletionRate: aggregates.averageCompletionRate,
    averageReaderRetention: aggregates.averageReaderRetention,
    worstDropChapter: aggregates.worstDropChapter,
    worstDropDelta: aggregates.worstDropDelta,
    retentionCliffs,
    remasterSuggestions,
    openingPackaging: diagnoseOpeningPackaging(metrics),
  }
}
