// SPDX-License-Identifier: GPL-3.0-only

// M13-1 slice of lib/llm-client.ts: LLM + continuity metrics buffering.
// Pure logic (buffer/collect/flush); re-exported verbatim from llm-client
// so every existing import path, symbol name and signature stays compatible.

import { isFileNotFoundError, toErrorMessage } from "@/lib/utils"

/**
 * 单次请求的 prompt 缓存诊断。
 *
 * `startGapMs` / `idleGapMs` 是判定「缓存本该命中还是已过期」的关键：
 * 同一 prefixFingerprint 的两次请求，若 idleGapMs 小于厂商缓存 TTL
 * （Anthropic 默认 5 分钟），则本次应命中；否则缓存已过期，cachedInputTokens
 * 为 0 属预期而非异常。没有这两个值就无法区分「缓存没命中」与「缓存本就过期」。 *
 * 缓存 token 数量本身不在这里，而在 LlmMetric 顶层的 cachedInputTokens /
 * cacheWriteInputTokens（保持 metrics.jsonl 新旧同构）。
 */
export interface LlmCacheDiagnostics {
  /** 可缓存前缀（到最后一个 cache_control 断点）的 SHA-256。 */
  prefixFingerprint?: string
  /** 该前缀的估算 token 数（决定是否达到厂商的最小可缓存长度）。 */
  prefixEstimatedTokens?: number
  /** 首 token 到达耗时；缓存命中时应显著低于未命中。 */
  firstResponseMs?: number
  /** 与上一次同前缀请求的起始间隔。 */
  startGapMs?: number
  /** 与上一次同前缀请求结束的空闲间隔（判断 TTL 是否过期用这个）。 */
  idleGapMs?: number
}

export interface LlmMetric {
  ts: string
  model: string
  provider: string
  durationMs: number
  success: boolean
  errorKind?: string
  traceId?: string
  inputTokens?: number
  outputTokens?: number
  /** 命中缓存的输入 token。顶层保留以维持 metrics.jsonl 新旧同构。 */
  cachedInputTokens?: number
  /** 写入缓存的输入 token（Anthropic 首次写入有溢价）。 */
  cacheWriteInputTokens?: number
  cache?: LlmCacheDiagnostics
}

const MAX_RETAINED_BUFFER_SIZE = 2000

function normalizeFlushLockKey(filePath: string): string {
  const slashNormalized = filePath.replace(/\\/g, "/")
  if (/^[a-zA-Z]:(\/|$)/.test(slashNormalized) || slashNormalized.startsWith("//")) {
    return slashNormalized.toLowerCase()
  }
  return slashNormalized
}

const cachedActiveLines = new Map<string, string[]>()
const cachedActiveBytes = new Map<string, number>()

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength
}

function invalidateActiveLinesCache(...paths: string[]): void {
  for (const path of paths) {
    if (path) {
      const key = normalizeFlushLockKey(path)
      cachedActiveLines.delete(key)
      cachedActiveBytes.delete(key)
    }
  }
}

let metricsFilePath = ""
let metricsTraceId = ""
const metricsBuffer: LlmMetric[] = []

export function setMetricsFilePath(path: string): void {
  invalidateActiveLinesCache(metricsFilePath, path)
  metricsFilePath = path
}

export function setMetricsTraceId(id: string): void {
  metricsTraceId = id
}

/** 读取当前模块级指标 traceId（供并发/生命周期隔离还原使用）。 */
export function getMetricsTraceId(): string {
  return metricsTraceId
}

export function collectLLMMetric(metric: LlmMetric): void {
  metricsBuffer.push({ ...metric, traceId: metric.traceId ?? metricsTraceId })
  if (metricsBuffer.length >= 500 && metricsFilePath) {
    void flushMetrics()
  }
}

export function __clearMetricsBufferForTest(): void {
  metricsBuffer.length = 0
  invalidateActiveLinesCache(metricsFilePath)
}

/** 测试用：读取当前未落盘的 metric 缓冲（镜像 __clearMetricsBufferForTest）。 */
export function __peekMetricsBufferForTest(): readonly LlmMetric[] {
  return metricsBuffer
}

function resolveJsonlRotationTarget(filePath: string): { archiveDir: string; stem: string } {
  const normalized = filePath.replace(/\\/g, "/")
  const lastSlash = normalized.lastIndexOf("/")
  const dir = lastSlash > 0 ? normalized.slice(0, lastSlash) : "."
  const baseName = normalized.slice(lastSlash + 1)
  const stem = baseName.replace(/\.jsonl$/, "")
  return { archiveDir: `${dir}/archive`, stem }
}

const inFlightFlushes = new Map<string, Promise<void>>()

async function doFlushJsonlBuffer<T>(
  filePath: string,
  buffer: T[],
  logPrefix: string,
): Promise<number> {
  if (!filePath || buffer.length === 0) return 0
  const key = normalizeFlushLockKey(filePath)
  const toFlush = buffer.splice(0, buffer.length)
  try {
    const fs = await import("@/commands/fs")
    const {
      DEFAULT_JSONL_MAX_BYTES,
      DEFAULT_JSONL_MAX_LINES,
      splitJsonlLines,
      writeJsonlWithRotation,
    } = await import("@/lib/novel/kernel")
    const serializedNew = toFlush.map((m) => JSON.stringify(m))
    const cachedBase = cachedActiveLines.get(key)
    let baseLines = cachedBase
    let baseBytes = cachedActiveBytes.get(key) ?? 0
    if (baseLines === undefined) {
      let existing = ""
      try {
        existing = await fs.readFile(filePath)
      } catch (err) {
        if (!isFileNotFoundError(err)) {
          let missing = false
          if (typeof fs.fileExists === "function") {
            try {
              missing = !(await fs.fileExists(filePath))
            } catch {
              missing = false
            }
          }
          if (!missing) throw err
        }
        existing = ""
      }
      baseLines = splitJsonlLines(existing)
      baseBytes = utf8ByteLength(existing)
    }
    const nextLines = [...baseLines, ...serializedNew]
    const appendPayload = `${serializedNew.join("\n")}\n`
    const nextBytes = baseBytes + utf8ByteLength(appendPayload)
    const maxLines = typeof DEFAULT_JSONL_MAX_LINES === "number" ? DEFAULT_JSONL_MAX_LINES : 2_000
    const maxBytes = typeof DEFAULT_JSONL_MAX_BYTES === "number" ? DEFAULT_JSONL_MAX_BYTES : 512 * 1024
    const appendFileFn =
      Object.prototype.hasOwnProperty.call(fs, "appendFile") && typeof fs.appendFile === "function"
        ? fs.appendFile
        : undefined
    // O(k) 增量追加快路径：已确认磁盘存在活跃文件且未触发行数/字节轮转阈值时，
    // 直接走 appendFile，避免高频写入时反复整文件重写；若后端不支持或单测未注入 appendFile mock，
    // 自动回退到原子全量写盘以维持兼容性与零丢数。
    if (
      cachedBase !== undefined &&
      baseLines.length > 0 &&
      appendFileFn !== undefined &&
      nextLines.length <= maxLines &&
      nextBytes <= maxBytes
    ) {
      try {
        await appendFileFn(filePath, appendPayload)
        cachedActiveLines.set(key, nextLines)
        cachedActiveBytes.set(key, nextBytes)
        return toFlush.length
      } catch (appendErr) {
        console.debug(logPrefix, "appendFile fast-path fallback to atomic write:", toErrorMessage(appendErr))
      }
    }
    const { archiveDir, stem } = resolveJsonlRotationTarget(filePath)
    // 与旧行为一致：非轮转路径不提前建目录，避免测试 mock 缺少 createDirectory 时报错
    const result = await writeJsonlWithRotation({
      filePath,
      archiveDir,
      stem,
      lines: nextLines,
      ensureActiveDir: false,
      deps: {
        writeFileAtomic: (p, c) => fs.writeFileAtomic(p, c),
        createDirectory: (p) => fs.createDirectory(p),
        listDirectory: (p) => fs.listDirectory(p, { maxDepth: 1 }),
        deleteFile: (p) => fs.deleteFile(p),
      },
    })
    const retainedLines = result.rotated
      ? (result.retainedCount > 0 ? nextLines.slice(-result.retainedCount) : [])
      : nextLines
    cachedActiveLines.set(key, retainedLines)
    cachedActiveBytes.set(
      key,
      retainedLines.length > 0 ? utf8ByteLength(`${retainedLines.join("\n")}\n`) : 0,
    )
    return toFlush.length
  } catch (e) {
    cachedActiveLines.delete(key)
    cachedActiveBytes.delete(key)
    console.error(logPrefix, toErrorMessage(e))
    const combined = [...toFlush, ...buffer]
    let retained = combined
    if (combined.length > MAX_RETAINED_BUFFER_SIZE) {
      const dropped = combined.length - MAX_RETAINED_BUFFER_SIZE
      retained = combined.slice(-MAX_RETAINED_BUFFER_SIZE)
      console.warn(`${logPrefix} buffer overflow, dropped oldest ${dropped} entries`)
    }
    buffer.splice(0, buffer.length, ...retained)
    return 0
  }
}

async function flushJsonlBuffer<T>(
  filePath: string,
  buffer: T[],
  logPrefix: string,
): Promise<number> {
  if (!filePath || buffer.length === 0) return 0
  const key = normalizeFlushLockKey(filePath)
  const prev = inFlightFlushes.get(key)
  const run = prev
    ? prev.then(() => doFlushJsonlBuffer(filePath, buffer, logPrefix))
    : doFlushJsonlBuffer(filePath, buffer, logPrefix)
  const tail = run.then(
    () => undefined,
    () => undefined,
  )
  inFlightFlushes.set(key, tail)
  try {
    return await run
  } finally {
    if (inFlightFlushes.get(key) === tail) {
      inFlightFlushes.delete(key)
    }
  }
}

export async function flushMetrics(): Promise<number> {
  return flushJsonlBuffer(metricsFilePath, metricsBuffer, "[metrics] flush failed:")
}

export interface ContinuityMetric {
  execution_ms: number
  critical_count: number
  high_count: number
  warning_count: number
  data_gap_count: number
  overrides_hit: number
  short_circuit_hits: number
  engine_error_count: number
  gate: "consistency" | "quality" | "anti_ai"
  timestamp: string
}

let continuityMetricsFilePath = ""
const continuityMetricBuffer: ContinuityMetric[] = []

export function setContinuityMetricsFilePath(path: string): void {
  invalidateActiveLinesCache(continuityMetricsFilePath, path)
  continuityMetricsFilePath = path
}

export function __clearContinuityMetricsBufferForTest(): void {
  continuityMetricBuffer.length = 0
  invalidateActiveLinesCache(continuityMetricsFilePath)
}

export function collectContinuityMetric(metric: ContinuityMetric): void {
  continuityMetricBuffer.push(metric)
  if (continuityMetricBuffer.length >= 500 && continuityMetricsFilePath) {
    void flushContinuityMetrics()
  }
}

export async function flushContinuityMetrics(): Promise<number> {
  return flushJsonlBuffer(
    continuityMetricsFilePath,
    continuityMetricBuffer,
    "[continuity-metrics] flush failed:",
  )
}

/** Phase 3 Wave 3C：LLM 指标按日 JSONL 默认保留最近 14 天。 */
export const DEFAULT_LLM_METRICS_RETENTION_DAYS = 14
/** Phase 3 Wave 3C：LLM 指标目录默认总大小上限 5 MB。 */
export const DEFAULT_LLM_METRICS_MAX_TOTAL_BYTES = 5 * 1024 * 1024

export interface PruneLlmMetricsOptions {
  /** 保留最近天数（默认 14）。 */
  maxDays?: number
  /** 目录内 `llm-metrics-*.jsonl` 总大小上限字节数（默认 5 MB）。 */
  maxTotalBytes?: number
  /** 当前时间锚点（默认 `new Date()`，便于单测确定性验证）。 */
  now?: Date
  /** 当前活跃文件名（单文件保底保护，默认今日 `llm-metrics-YYYY-MM-DD.jsonl`）。 */
  activeFileName?: string
  dryRun?: boolean
}

export interface PruneLlmMetricsResult {
  prunedFiles: string[]
  retainedFiles: string[]
  totalBytesAfter: number
}

const LLM_METRICS_DAILY_FILE_RE = /^llm-metrics-(\d{4}-\d{2}-\d{2})\.jsonl$/

function parseUtcDateStampMs(stamp: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(stamp)
  if (!m) return null
  const y = parseInt(m[1]!, 10)
  const mo = parseInt(m[2]!, 10)
  const d = parseInt(m[3]!, 10)
  const ts = Date.UTC(y, mo - 1, d)
  return Number.isFinite(ts) ? ts : null
}

function utcTodayDateStamp(now: Date): string {
  return now.toISOString().slice(0, 10)
}

/**
 * Phase 3 Wave 3C：对 `.novel/metrics/llm-metrics-YYYY-MM-DD.jsonl` 执行滚动过期裁剪。
 * 1. 先按天裁剪：删除早于 `now - (maxDays - 1)` 天的历史日志（默认保留最近 14 天，含今天）；
 * 2. 再按总大小裁剪：若剩余总字节数超过 `maxTotalBytes`（默认 5 MB），从最旧日期开始删除，
 *    直到总大小 `<= maxTotalBytes`（至少保留当前活跃文件以避免删除正在写入的日志）。
 */
interface MetricFileItem {
  name: string
  path: string
  dateMs: number
  sizeBytes: number
}

async function resolveMetricFileSizeBytes(
  fs: typeof import("@/commands/fs"),
  filePath: string,
): Promise<number> {
  try {
    if (typeof fs.getFileSize === "function") return await fs.getFileSize(filePath)
    return utf8ByteLength(await fs.readFile(filePath))
  } catch (sizeErr) {
    console.warn("[metrics] pruneLlmMetricsFiles getFileSize fallback:", toErrorMessage(sizeErr))
    try {
      return utf8ByteLength(await fs.readFile(filePath))
    } catch (readErr) {
      console.warn("[metrics] pruneLlmMetricsFiles readFile size fallback failed:", toErrorMessage(readErr))
      return 0
    }
  }
}

async function tryPruneMetricFile(
  fs: typeof import("@/commands/fs"),
  filePath: string,
  dryRun: boolean,
  label: string,
): Promise<boolean> {
  if (dryRun) return true
  try {
    await fs.deleteFile(filePath)
    return true
  } catch (err) {
    console.warn(`[metrics] pruneLlmMetricsFiles ${label} failed:`, toErrorMessage(err))
    return false
  }
}

export async function pruneLlmMetricsFiles(
  metricsDir: string,
  opts?: PruneLlmMetricsOptions,
): Promise<PruneLlmMetricsResult> {
  const normalizedDir = metricsDir.replace(/\\/g, "/").replace(/\/+$/, "")
  const maxDays = Math.max(1, Math.floor(opts?.maxDays ?? DEFAULT_LLM_METRICS_RETENTION_DAYS))
  const maxTotalBytes = Math.max(1, Math.floor(opts?.maxTotalBytes ?? DEFAULT_LLM_METRICS_MAX_TOTAL_BYTES))
  const todayStamp = utcTodayDateStamp(opts?.now ?? new Date())
  const cutoffUtcMs = (parseUtcDateStampMs(todayStamp) ?? Date.now()) - (maxDays - 1) * 86_400_000
  const activeFileName = opts?.activeFileName ?? `llm-metrics-${todayStamp}.jsonl`
  const dryRun = opts?.dryRun === true

  const fs = await import("@/commands/fs")
  let entries: Array<{ name: string; path?: string }>
  try {
    entries = await fs.listDirectory(normalizedDir, { maxDepth: 1 })
  } catch (err) {
    if (isFileNotFoundError(err)) {
      return { prunedFiles: [], retainedFiles: [], totalBytesAfter: 0 }
    }
    throw err
  }

  const dailyFiles: MetricFileItem[] = []
  for (const entry of entries) {
    const match = LLM_METRICS_DAILY_FILE_RE.exec(entry.name)
    const dateMs = match ? parseUtcDateStampMs(match[1]!) : null
    if (dateMs === null) continue
    const filePath = `${normalizedDir}/${entry.name}`
    const sizeBytes = await resolveMetricFileSizeBytes(fs, filePath)
    dailyFiles.push({ name: entry.name, path: filePath, dateMs, sizeBytes })
  }
  dailyFiles.sort((a, b) => a.dateMs - b.dateMs || a.name.localeCompare(b.name))

  const prunedFiles: string[] = []
  const survivors: MetricFileItem[] = []
  for (const item of dailyFiles) {
    const expired = item.dateMs < cutoffUtcMs && item.name !== activeFileName
    if (expired && (await tryPruneMetricFile(fs, item.path, dryRun, "delete expired"))) {
      prunedFiles.push(item.path)
    } else {
      survivors.push(item)
    }
  }

  let totalBytes = survivors.reduce((acc, f) => acc + f.sizeBytes, 0)
  const retained: MetricFileItem[] = []
  for (const item of survivors) {
    const canEvict = totalBytes > maxTotalBytes && item.name !== activeFileName
    if (canEvict && (await tryPruneMetricFile(fs, item.path, dryRun, "delete oversize"))) {
      prunedFiles.push(item.path)
      totalBytes -= item.sizeBytes
    } else {
      retained.push(item)
    }
  }

  return {
    prunedFiles,
    retainedFiles: retained.map((f) => f.path),
    totalBytesAfter: totalBytes,
  }
}
