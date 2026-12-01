/**
 * market-radar-store.ts — 市场热点雷达持久化、合规接入与上下文格式化真源
 *
 * 持久化：`<projectPath>/.novel/market-radar.json`（经 `createAtomicJsonStore` + Check #15 单写手约束）。
 * 契约复用：直接调用 `./trend-radar` 的 `RADAR_SIGNAL_SCHEMA`、`buildTrendRadarArtifact`
 * 与 `probeTrendRadarHealth`，保证来源追溯与 `signalId` 去重守恒。
 * 合规边界（BG-W4-02）：零 LLM / 零 API Key，仅支持确定性本地文本导入与非登录公开 Feed 抓取。
 */
import { z } from "zod"
import { safeFetchWebPageViaRust, type SafeWebPageResponse } from "@/commands/web-fetch"
import { fnv1aHex, toErrorMessage } from "@/lib/utils"
import { withProjectLock } from "./novel-locks"
import { createAtomicJsonStore } from "./projection-store"
import {
  RADAR_SIGNAL_SCHEMA,
  TREND_RADAR_ARTIFACT_SCHEMA_VERSION,
  buildTrendRadarArtifact,
  probeTrendRadarHealth,
  type RadarSignal,
  type TrendRadarArtifact,
  type TrendRadarHealth,
} from "./trend-radar"

export const MARKET_RADAR_STORE_VERSION = 1 as const
export const MARKET_RADAR_GENERATOR_VERSION = "market-radar-store/1" as const
export const DEFAULT_MARKET_RADAR_HEAT = 60
export const MAX_MARKET_RADAR_SIGNALS = 100
export const DEFAULT_MARKET_RADAR_CONTEXT_CHARS = 1600

export type MarketRadarSourceKind = "local" | "feed"
export type LocalMarketFormat = "json" | "markdown" | "csv" | "tsv"
export type MarketRadarMergeMode = "merge" | "replace"

export type MarketRadarErrorCode =
  | "INVALID_FORMAT"
  | "INVALID_URL"
  | "AUTH_REQUIRED"
  | "RATE_LIMITED"
  | "HTTP_ERROR"
  | "ANTI_BOT_OR_LOGIN_WALL"
  | "EMPTY_FEED"
  | "CORRUPT_STORE"

export class MarketRadarError extends Error {
  readonly code: MarketRadarErrorCode

  constructor(code: MarketRadarErrorCode, message: string) {
    super(message)
    this.name = "MarketRadarError"
    this.code = code
  }
}

export interface MarketRadarEntry extends RadarSignal {
  readonly origin: MarketRadarSourceKind
  readonly note?: string
  readonly capturedAt?: string
}

export interface MarketRadarStore {
  readonly schemaVersion: 1
  readonly updatedAt: string
  readonly useInContext: boolean
  readonly sourceUrl?: string
  readonly signals: readonly MarketRadarEntry[]
  readonly artifact: TrendRadarArtifact | null
}

export interface ParseLocalMarketOptions {
  readonly defaultSourceRef?: string
  readonly now?: () => string
}

export interface MarketRadarMutateOptions {
  readonly mode?: MarketRadarMergeMode
  readonly defaultSourceRef?: string
  readonly now?: () => string
}

export interface FetchPublicFeedOptions extends MarketRadarMutateOptions {
  readonly fetchPage?: (url: string, maxRedirects: number) => Promise<SafeWebPageResponse>
}

interface RawSignalCandidate {
  signalId?: unknown
  topic?: unknown
  heat?: unknown
  sourceRef?: unknown
  note?: unknown
}

const MARKET_RADAR_ENTRY_SCHEMA = RADAR_SIGNAL_SCHEMA.extend({
  origin: z.enum(["local", "feed"]),
  note: z.string().trim().max(240).optional(),
  capturedAt: z.string().optional(),
}).strict()

const TREND_RADAR_ARTIFACT_SCHEMA = z
  .object({
    schemaVersion: z.literal(TREND_RADAR_ARTIFACT_SCHEMA_VERSION),
    generatorVersion: z.string().trim().min(1),
    generatedAt: z.string().trim().min(1),
    signals: z.array(RADAR_SIGNAL_SCHEMA),
    contentHash: z.string().trim().min(1),
  })
  .strict()

const MARKET_RADAR_STORE_SCHEMA = z
  .object({
    schemaVersion: z.literal(MARKET_RADAR_STORE_VERSION),
    updatedAt: z.string(),
    useInContext: z.boolean(),
    sourceUrl: z.string().optional(),
    signals: z.array(MARKET_RADAR_ENTRY_SCHEMA),
    artifact: TREND_RADAR_ARTIFACT_SCHEMA.nullable(),
  })
  .strict()

const ANTI_BOT_OR_LOGIN_PATTERN =
  /cf-challenge|cf-turnstile|g-recaptcha|h-captcha|recaptcha|hcaptcha|captcha|verify you are human|人机验证|请先?登录|登录后查看|access denied/i

const HEADER_ALIAS_SET = new Set([
  "topic",
  "title",
  "题材",
  "名称",
  "heat",
  "score",
  "热度",
  "sourceref",
  "source",
  "url",
  "来源",
  "note",
  "notes",
  "备注",
  "signalid",
  "id",
])

/** 构建空市场雷达存储状态。 */
export function createEmptyMarketRadarStore(): MarketRadarStore {
  return {
    schemaVersion: MARKET_RADAR_STORE_VERSION,
    updatedAt: "",
    useInContext: false,
    signals: [],
    artifact: null,
  }
}

const marketRadarAtomicStore = createAtomicJsonStore<MarketRadarStore>(
  "market-radar.json",
  createEmptyMarketRadarStore,
  {
    currentVersion: MARKET_RADAR_STORE_VERSION,
    onCorrupt: "throw",
  },
)

function deriveDeterministicSignalId(topic: string, sourceRef: string): string {
  const asciiSlug = topic
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24)
  const digest = fnv1aHex(`${topic}|${sourceRef}`)
  return asciiSlug ? `sig-${asciiSlug}-${digest}` : `sig-${digest}`
}

function clampHeat(raw: unknown): number {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return Math.min(100, Math.max(0, Math.round(raw)))
  }
  if (typeof raw === "string") {
    const cleaned = raw.replace(/[^\d.-]/g, "")
    if (cleaned.length > 0 && cleaned !== "-" && cleaned !== ".") {
      const parsed = Number(cleaned)
      if (Number.isFinite(parsed)) {
        return Math.min(100, Math.max(0, Math.round(parsed)))
      }
    }
  }
  return DEFAULT_MARKET_RADAR_HEAT
}

function toBaseRadarSignal(entry: MarketRadarEntry): RadarSignal {
  return {
    signalId: entry.signalId,
    topic: entry.topic,
    heat: entry.heat,
    sourceRef: entry.sourceRef,
  }
}

function normalizeCandidateList(
  candidates: readonly RawSignalCandidate[],
  origin: MarketRadarSourceKind,
  defaultSourceRef: string,
  capturedAt: string,
): MarketRadarEntry[] {
  const autoCountById = new Map<string, number>()
  const entries: MarketRadarEntry[] = []

  for (const item of candidates) {
    const rawTopic = typeof item.topic === "string" ? item.topic.trim() : ""
    if (!rawTopic) {
      throw new MarketRadarError("INVALID_FORMAT", "信号条目缺少有效 topic")
    }
    const topic = rawTopic.slice(0, 128)

    const itemSource = typeof item.sourceRef === "string" ? item.sourceRef.trim() : ""
    const rawSource = itemSource || defaultSourceRef.trim()
    if (!rawSource) {
      throw new MarketRadarError("INVALID_FORMAT", `条目 "${topic}" 缺少来源引用 (sourceRef)`)
    }
    const sourceRef = rawSource.slice(0, 512)

    const explicitId = typeof item.signalId === "string" ? item.signalId.trim() : ""
    let signalId: string
    if (explicitId) {
      signalId = explicitId.slice(0, 128)
    } else {
      const baseId = deriveDeterministicSignalId(topic, sourceRef)
      const prevCount = autoCountById.get(baseId) ?? 0
      autoCountById.set(baseId, prevCount + 1)
      signalId = prevCount === 0 ? baseId : `${baseId}-${prevCount + 1}`.slice(0, 128)
    }

    const rawNote = typeof item.note === "string" ? item.note.trim() : ""
    const entry: MarketRadarEntry = {
      signalId,
      topic,
      heat: clampHeat(item.heat),
      sourceRef,
      origin,
      ...(rawNote ? { note: rawNote.slice(0, 240) } : {}),
      ...(capturedAt ? { capturedAt } : {}),
    }
    entries.push(entry)
    if (entries.length >= MAX_MARKET_RADAR_SIGNALS) break
  }

  return entries
}

function asRecord(val: unknown): Record<string, unknown> | null {
  if (!val || typeof val !== "object" || Array.isArray(val)) return null
  return val as Record<string, unknown>
}

function extractRawArrayFromJson(parsed: unknown): unknown[] {
  if (Array.isArray(parsed)) return parsed
  const rec = asRecord(parsed)
  if (!rec) {
    throw new MarketRadarError("INVALID_FORMAT", "JSON 根结构必须为数组或包含 signals/items 的对象")
  }
  if (Array.isArray(rec.signals)) return rec.signals
  if (Array.isArray(rec.items)) return rec.items
  throw new MarketRadarError("INVALID_FORMAT", "JSON 对象缺少 signals 或 items 数组")
}

function mapJsonObjectToCandidate(raw: unknown): RawSignalCandidate {
  const rec = asRecord(raw)
  if (!rec) {
    throw new MarketRadarError("INVALID_FORMAT", "JSON 数组元素必须为对象")
  }
  return {
    signalId: rec.signalId ?? rec.id,
    topic: rec.topic ?? rec.title ?? rec.name,
    heat: rec.heat ?? rec.score,
    sourceRef: rec.sourceRef ?? rec.source ?? rec.url ?? rec.link,
    note: rec.note ?? rec.summary ?? rec.description,
  }
}

function parseJsonMarketCandidates(rawText: string): RawSignalCandidate[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch (err) {
    throw new MarketRadarError("INVALID_FORMAT", `JSON 解析失败：${toErrorMessage(err)}`)
  }
  const arr = extractRawArrayFromJson(parsed)
  const candidates = arr.map(mapJsonObjectToCandidate)
  if (candidates.length === 0) {
    throw new MarketRadarError("INVALID_FORMAT", "未解析出任何有效的市场信号条目")
  }
  return candidates
}

function splitDelimitedRow(line: string, delimiter: "," | "\t"): string[] {
  if (delimiter === "\t") {
    return line.split("\t").map((cell) => cell.trim())
  }
  const cells: string[] = []
  let current = ""
  let inQuotes = false
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"'
        i += 1
      } else {
        inQuotes = !inQuotes
      }
      continue
    }
    if (ch === delimiter && !inQuotes) {
      cells.push(current.trim())
      current = ""
      continue
    }
    current += ch
  }
  cells.push(current.trim())
  return cells
}

function isHeaderRow(cells: readonly string[]): boolean {
  let matches = 0
  for (const cell of cells) {
    const normalized = cell.trim().toLowerCase()
    if (HEADER_ALIAS_SET.has(normalized)) matches += 1
  }
  return matches >= 2 || HEADER_ALIAS_SET.has(cells[0]!.trim().toLowerCase())
}

function buildDelimitedColumnIndices(header: readonly string[]) {
  const indexOf = (aliases: readonly string[], fallback: number): number => {
    const found = header.findIndex((h) => aliases.includes(h.trim().toLowerCase()))
    return found >= 0 ? found : fallback
  }
  return {
    topicIdx: indexOf(["topic", "title", "题材", "名称"], 0),
    heatIdx: indexOf(["heat", "score", "热度"], 1),
    sourceIdx: indexOf(["sourceref", "source", "url", "来源"], 2),
    noteIdx: indexOf(["note", "notes", "备注"], 3),
    idIdx: indexOf(["signalid", "id"], -1),
  }
}

function parseDelimitedMarketCandidates(rawText: string, delimiter: "," | "\t"): RawSignalCandidate[] {
  const lines = rawText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"))
  if (lines.length === 0) {
    throw new MarketRadarError("INVALID_FORMAT", "分隔符文本为空或不包含数据行")
  }

  const firstCells = splitDelimitedRow(lines[0]!, delimiter)
  const hasHeader = isHeaderRow(firstCells)
  const cols = hasHeader
    ? buildDelimitedColumnIndices(firstCells)
    : { topicIdx: 0, heatIdx: 1, sourceIdx: 2, noteIdx: 3, idIdx: -1 }
  const dataLines = hasHeader ? lines.slice(1) : lines

  const candidates: RawSignalCandidate[] = []
  for (const line of dataLines) {
    const cells = splitDelimitedRow(line, delimiter)
    const topic = cells[cols.topicIdx] ?? ""
    if (!topic) continue
    candidates.push({
      topic,
      heat: cells[cols.heatIdx],
      sourceRef: cells[cols.sourceIdx],
      note: cells[cols.noteIdx],
      signalId: cols.idIdx >= 0 ? cells[cols.idIdx] : undefined,
    })
  }

  if (candidates.length === 0) {
    throw new MarketRadarError("INVALID_FORMAT", "未解析出任何有效的市场信号条目")
  }
  return candidates
}

function parseMarkdownLineFragment(fragment: string): { topic: string; heat?: number; sourceRef?: string; note?: string } {
  let text = fragment.trim()
  let note: string | undefined
  const noteMatch = /\s+(?:—|--)\s+(.+)$/.exec(text)
  if (noteMatch) {
    note = noteMatch[1]!.trim()
    text = text.slice(0, noteMatch.index).trim()
  }

  let heat: number | undefined
  const heatPatterns = [
    /[（(]\s*(?:热度|heat|score)\s*[:：]?\s*(\d{1,3})\s*[)）]/i,
    /\b(?:heat|score)\s*[:：]\s*(\d{1,3})\b/i,
    /\s+(\d{1,3})\s*(?:分|%)\s*$/,
  ]
  for (const pattern of heatPatterns) {
    const hit = pattern.exec(text)
    if (hit) {
      heat = Number(hit[1])
      text = `${text.slice(0, hit.index)} ${text.slice(hit.index + hit[0].length)}`.trim()
      break
    }
  }

  let sourceRef: string | undefined
  const linkMatch = /^\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)(.*)$/.exec(text)
  if (linkMatch) {
    text = `${linkMatch[1]} ${linkMatch[3]}`.trim()
    sourceRef = linkMatch[2]!.trim()
  }

  return { topic: text, heat, sourceRef, note }
}

function parseMarkdownMarketCandidates(rawText: string): RawSignalCandidate[] {
  const lines = rawText.split(/\r?\n/).map((line) => line.trim())
  const candidates: RawSignalCandidate[] = []

  for (const line of lines) {
    if (!line) continue
    if (/^\|?(?:\s*:?-{3,}:?\s*\|)+\s*$/.test(line)) continue

    if (line.startsWith("|") && line.endsWith("|")) {
      const cells = line
        .slice(1, -1)
        .split("|")
        .map((c) => c.trim())
      if (isHeaderRow(cells)) continue
      const col0 = parseMarkdownLineFragment(cells[0]!)
      if (!col0.topic) continue
      const heatRaw = cells[1] ? clampHeat(cells[1]) : col0.heat
      candidates.push({
        topic: col0.topic,
        heat: heatRaw,
        sourceRef: cells[2] || col0.sourceRef,
        note: cells[3] || col0.note,
      })
      continue
    }

    const stripped = line.replace(/^(?:#{1,6}(?:\s+|$)|[-*+](?:\s+|$)|\d+\.(?:\s+|$))/, "").trim()
    if (!stripped) continue
    const parsed = parseMarkdownLineFragment(stripped)
    if (!parsed.topic) continue
    candidates.push(parsed)
  }

  if (candidates.length === 0) {
    throw new MarketRadarError("INVALID_FORMAT", "未从 Markdown 文本中解析出有效信号")
  }
  return candidates
}

/** 零 LLM 确定性解析本地导入文本（JSON / Markdown / CSV / TSV）。 */
export function parseLocalMarketText(
  rawText: string,
  format: LocalMarketFormat,
  options: ParseLocalMarketOptions = {},
): MarketRadarEntry[] {
  const trimmed = rawText.trim()
  if (!trimmed) {
    throw new MarketRadarError("INVALID_FORMAT", "导入文本不能为空")
  }

  let candidates: RawSignalCandidate[]
  if (format === "json") {
    candidates = parseJsonMarketCandidates(trimmed)
  } else if (format === "csv") {
    candidates = parseDelimitedMarketCandidates(trimmed, ",")
  } else if (format === "tsv") {
    candidates = parseDelimitedMarketCandidates(trimmed, "\t")
  } else {
    candidates = parseMarkdownMarketCandidates(trimmed)
  }

  const capturedAt = options.now?.() ?? ""
  const defaultSource = options.defaultSourceRef ?? "local:manual-import"
  return normalizeCandidateList(candidates, "local", defaultSource, capturedAt)
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim()
}

function isUnsafeHref(rawHref: string): boolean {
  return /^(?:javascript|data|mailto):/i.test(rawHref) || rawHref.startsWith("#")
}

function resolveHttpUrl(rawHref: string, baseUrl: string): string {
  const trimmed = rawHref.trim()
  if (!trimmed || isUnsafeHref(trimmed)) {
    return baseUrl
  }
  try {
    const resolved = new URL(trimmed, baseUrl)
    if (resolved.protocol === "http:" || resolved.protocol === "https:") {
      return resolved.toString()
    }
    return baseUrl
  } catch {
    return baseUrl
  }
}

function extractXmlTagText(block: string, tag: string): string {
  const match = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, "i").exec(block)
  return match ? decodeHtmlEntities(match[1]!) : ""
}

function parseXmlFeedCandidates(body: string, finalUrl: string): RawSignalCandidate[] {
  const blockMatches = body.match(/<(?:item|entry)\b[\s\S]*?<\/(?:item|entry)>/gi) ?? []
  const candidates: RawSignalCandidate[] = []

  for (let idx = 0; idx < blockMatches.length; idx += 1) {
    const block = blockMatches[idx]!
    const title = extractXmlTagText(block, "title")
    if (!title) continue

    const atomLink = /<link\b[^>]*href=["']([^"']+)["'][^>]*\/?>/i.exec(block)?.[1]
    const rssLink = extractXmlTagText(block, "link")
    const link = resolveHttpUrl(atomLink || rssLink, finalUrl)
    const note = extractXmlTagText(block, "description") || extractXmlTagText(block, "summary")

    candidates.push({
      topic: title,
      heat: Math.max(40, 95 - idx * 3),
      sourceRef: link,
      note: note || undefined,
    })
  }
  return candidates
}

function parseHtmlFeedCandidates(body: string, finalUrl: string): RawSignalCandidate[] {
  const candidates: RawSignalCandidate[] = []
  const seenTopics = new Set<string>()

  const anchorPattern = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi
  let match: RegExpExecArray | null
  while ((match = anchorPattern.exec(body)) !== null) {
    const href = match[1]!.trim()
    if (isUnsafeHref(href)) continue
    const topic = decodeHtmlEntities(match[2]!)
    if (topic.length < 2 || seenTopics.has(topic)) continue
    seenTopics.add(topic)
    candidates.push({
      topic,
      heat: Math.max(40, 90 - candidates.length * 3),
      sourceRef: resolveHttpUrl(href, finalUrl),
    })
    if (candidates.length >= 30) return candidates
  }

  const headingPattern = /<h[1-3]\b[^>]*>([\s\S]*?)<\/h[1-3]>/gi
  while ((match = headingPattern.exec(body)) !== null) {
    const topic = decodeHtmlEntities(match[1]!)
    if (topic.length < 2 || seenTopics.has(topic)) continue
    seenTopics.add(topic)
    candidates.push({
      topic,
      heat: Math.max(40, 90 - candidates.length * 3),
      sourceRef: finalUrl,
    })
    if (candidates.length >= 30) break
  }

  return candidates
}

function parsePublicFeedResponse(res: SafeWebPageResponse, fallbackUrl: string): {
  finalUrl: string
  candidates: RawSignalCandidate[]
} {
  const finalUrl = res.finalUrl.trim() || fallbackUrl
  const ct = res.contentType.toLowerCase()
  const trimmed = res.body.trim()

  if (ct.includes("json") || trimmed.startsWith("{") || trimmed.startsWith("[")) {
    return { finalUrl, candidates: parseJsonMarketCandidates(trimmed) }
  }
  if (/<(?:rss|feed)\b/i.test(trimmed) || /<(?:item|entry)\b/i.test(trimmed)) {
    return { finalUrl, candidates: parseXmlFeedCandidates(trimmed, finalUrl) }
  }
  return { finalUrl, candidates: parseHtmlFeedCandidates(trimmed, finalUrl) }
}

/** 严格 URL 安全校验：仅允许公开 HTTP/HTTPS 且禁止携带凭证信息。 */
export function assertPublicHttpUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim()
  if (!trimmed) {
    throw new MarketRadarError("INVALID_URL", "公开 Feed URL 不能为空")
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new MarketRadarError("INVALID_URL", "URL 格式无效，请输入完整的 http/https 公开链接")
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new MarketRadarError("INVALID_URL", `不支持的协议：${parsed.protocol}（仅允许 http/https）`)
  }
  if (parsed.username || parsed.password) {
    throw new MarketRadarError("INVALID_URL", "出于安全与合规约束，禁止在 URL 中携带用户名或密码凭证")
  }
  return parsed.toString()
}

function assertCleanPublicResponse(res: SafeWebPageResponse): void {
  if (res.status === 401 || res.status === 403) {
    throw new MarketRadarError(
      "AUTH_REQUIRED",
      `公开源返回 HTTP ${res.status}（需要登录或授权访问），已拒绝抓取并停止`,
    )
  }
  if (res.status === 429) {
    throw new MarketRadarError("RATE_LIMITED", "公开源返回 HTTP 429（请求过于频繁），请稍后再试")
  }
  if (res.status < 200 || res.status >= 400) {
    throw new MarketRadarError("HTTP_ERROR", `公开源返回异常 HTTP 状态码：${res.status}`)
  }
  if (ANTI_BOT_OR_LOGIN_PATTERN.test(res.body)) {
    throw new MarketRadarError(
      "ANTI_BOT_OR_LOGIN_WALL",
      "检测到登录墙或 CAPTCHA / 反爬挑战页，已合规中止抓取",
    )
  }
}

function requireMarketRadarProjectPath(projectPath: string, action: string): string {
  const trimmed = projectPath.trim()
  if (!trimmed) {
    throw new Error(`缺少项目路径，无法${action}`)
  }
  return trimmed
}

/** 加载 `<projectPath>/.novel/market-radar.json`，缺文件回退为空，结构损坏显式报错。 */
export async function loadMarketRadarStore(projectPath: string): Promise<MarketRadarStore> {
  const trimmedProjectPath = projectPath.trim()
  if (!trimmedProjectPath) {
    return createEmptyMarketRadarStore()
  }
  const raw = await marketRadarAtomicStore.load(trimmedProjectPath)
  const parsed = MARKET_RADAR_STORE_SCHEMA.safeParse(raw)
  if (!parsed.success) {
    throw new MarketRadarError("CORRUPT_STORE", "市场雷达存储结构校验失败")
  }
  return parsed.data
}

function sortMarketRadarSignals(signals: readonly MarketRadarEntry[]): MarketRadarEntry[] {
  return [...signals].sort((a, b) => {
    if (b.heat !== a.heat) return b.heat - a.heat
    const timeA = a.capturedAt ?? ""
    const timeB = b.capturedAt ?? ""
    if (timeA !== timeB) return timeB > timeA ? 1 : -1
    return 0
  })
}

/** 校验 `RADAR_SIGNAL_SCHEMA` + `TrendRadarArtifact` 守恒后原子落盘 `.novel/market-radar.json`。 */
export async function saveMarketRadarStore(
  projectPath: string,
  nextStore: MarketRadarStore,
  options: { readonly now?: () => string } = {},
): Promise<MarketRadarStore> {
  const trimmedProjectPath = requireMarketRadarProjectPath(projectPath, "保存市场雷达数据")
  const updatedAt = options.now?.() ?? (nextStore.updatedAt.trim() || new Date().toISOString())
  const boundedSignals = sortMarketRadarSignals(nextStore.signals).slice(0, MAX_MARKET_RADAR_SIGNALS)

  const artifact: TrendRadarArtifact | null =
    boundedSignals.length > 0
      ? buildTrendRadarArtifact({
          generatorVersion: MARKET_RADAR_GENERATOR_VERSION,
          generatedAt: updatedAt,
          signals: boundedSignals.map(toBaseRadarSignal),
        })
      : null

  if (artifact) {
    const health = probeTrendRadarHealth(artifact)
    if (health.status !== "ok") {
      throw new MarketRadarError(
        "CORRUPT_STORE",
        `市场雷达产物健康校验失败：missing=${health.missingProvenance.length}, duplicates=${health.duplicates.length}, conserved=${health.conserved}`,
      )
    }
  }

  const cleanStore: MarketRadarStore = {
    schemaVersion: MARKET_RADAR_STORE_VERSION,
    updatedAt,
    useInContext: Boolean(nextStore.useInContext),
    ...(nextStore.sourceUrl ? { sourceUrl: nextStore.sourceUrl } : {}),
    signals: boundedSignals,
    artifact,
  }
  const validated = MARKET_RADAR_STORE_SCHEMA.parse(cleanStore)
  await marketRadarAtomicStore.save(trimmedProjectPath, validated)
  return validated
}

/** 从现有持久化状态计算 TrendRadar 健康度（无信号/无 artifact 时返回 null）。 */
export function getMarketRadarHealth(store: MarketRadarStore): TrendRadarHealth | null {
  return store.artifact ? probeTrendRadarHealth(store.artifact) : null
}

function mergeSignalLists(
  existing: readonly MarketRadarEntry[],
  incoming: readonly MarketRadarEntry[],
  mode: MarketRadarMergeMode,
): MarketRadarEntry[] {
  if (mode === "replace") {
    return [...incoming]
  }
  const merged = new Map<string, MarketRadarEntry>()
  for (const item of existing) {
    merged.set(item.signalId, item)
  }
  for (const item of incoming) {
    merged.set(item.signalId, item)
  }
  return Array.from(merged.values())
}

/** 确定性解析本地导入文本并原子合并/替换写入 `.novel/market-radar.json`。 */
export async function importLocalMarketSignals(
  projectPath: string,
  rawText: string,
  format: LocalMarketFormat,
  options: MarketRadarMutateOptions = {},
): Promise<MarketRadarStore> {
  const trimmedProjectPath = requireMarketRadarProjectPath(projectPath, "导入市场雷达信号")
  return withProjectLock(`market-radar:${trimmedProjectPath}`, async () => {
    const current = await loadMarketRadarStore(trimmedProjectPath)
    const imported = parseLocalMarketText(rawText, format, {
      defaultSourceRef: options.defaultSourceRef,
      now: options.now,
    })
    const nextSignals = mergeSignalLists(current.signals, imported, options.mode ?? "merge")
    return saveMarketRadarStore(
      trimmedProjectPath,
      {
        ...current,
        updatedAt: options.now?.() ?? new Date().toISOString(),
        signals: nextSignals,
      },
      { now: options.now },
    )
  })
}

/** 合规抓取非登录公开 Feed（RSS / Atom / JSON / HTML），解析信号并原子写盘。 */
export async function fetchPublicMarketFeed(
  projectPath: string,
  rawUrl: string,
  options: FetchPublicFeedOptions = {},
): Promise<MarketRadarStore> {
  const trimmedProjectPath = requireMarketRadarProjectPath(projectPath, "抓取公开市场 Feed")
  const normalizedUrl = assertPublicHttpUrl(rawUrl)
  const fetcher = options.fetchPage ?? safeFetchWebPageViaRust
  const res = await fetcher(normalizedUrl, 5)
  assertCleanPublicResponse(res)

  const { finalUrl, candidates } = parsePublicFeedResponse(res, normalizedUrl)
  const capturedAt = options.now?.() ?? new Date().toISOString()
  const entries = normalizeCandidateList(candidates, "feed", finalUrl, capturedAt)
  if (entries.length === 0) {
    throw new MarketRadarError("EMPTY_FEED", "未能从公开页面解析出有效热点信号")
  }

  return withProjectLock(`market-radar:${trimmedProjectPath}`, async () => {
    const current = await loadMarketRadarStore(trimmedProjectPath)
    const nextSignals = mergeSignalLists(current.signals, entries, options.mode ?? "merge")
    return saveMarketRadarStore(
      trimmedProjectPath,
      {
        ...current,
        updatedAt: capturedAt,
        sourceUrl: finalUrl,
        signals: nextSignals,
      },
      { now: () => capturedAt },
    )
  })
}

/** 从 `.novel/market-radar.json` 移除单条信号并重算 artifact。 */
export async function removeMarketRadarSignal(
  projectPath: string,
  signalId: string,
  options: { readonly now?: () => string } = {},
): Promise<MarketRadarStore> {
  const trimmedProjectPath = requireMarketRadarProjectPath(projectPath, "移除市场雷达信号")
  return withProjectLock(`market-radar:${trimmedProjectPath}`, async () => {
    const current = await loadMarketRadarStore(trimmedProjectPath)
    const nextSignals = current.signals.filter((s) => s.signalId !== signalId)
    return saveMarketRadarStore(
      trimmedProjectPath,
      {
        ...current,
        updatedAt: options.now?.() ?? new Date().toISOString(),
        signals: nextSignals,
      },
      { now: options.now },
    )
  })
}

/** 清空全部信号并重置 `artifact: null`。 */
export async function clearMarketRadarSignals(
  projectPath: string,
  options: { readonly now?: () => string } = {},
): Promise<MarketRadarStore> {
  const trimmedProjectPath = requireMarketRadarProjectPath(projectPath, "清空市场雷达信号")
  return withProjectLock(`market-radar:${trimmedProjectPath}`, async () => {
    const current = await loadMarketRadarStore(trimmedProjectPath)
    return saveMarketRadarStore(
      trimmedProjectPath,
      {
        ...current,
        updatedAt: options.now?.() ?? new Date().toISOString(),
        signals: [],
      },
      { now: options.now },
    )
  })
}

/** 切换 `useInContext` 预算注入开关。 */
export async function setMarketRadarUseInContext(
  projectPath: string,
  useInContext: boolean,
  options: { readonly now?: () => string } = {},
): Promise<MarketRadarStore> {
  const trimmedProjectPath = requireMarketRadarProjectPath(projectPath, "更新市场雷达上下文开关")
  return withProjectLock(`market-radar:${trimmedProjectPath}`, async () => {
    const current = await loadMarketRadarStore(trimmedProjectPath)
    return saveMarketRadarStore(
      trimmedProjectPath,
      {
        ...current,
        updatedAt: options.now?.() ?? new Date().toISOString(),
        useInContext,
      },
      { now: options.now },
    )
  })
}

/** 按热度降序格式化为上下文注入文本并严格遵守字符预算；关闭开关或空列表返回空串。 */
export function formatMarketRadarContext(
  store: MarketRadarStore,
  maxChars: number = DEFAULT_MARKET_RADAR_CONTEXT_CHARS,
): string {
  if (!store.useInContext || store.signals.length === 0 || maxChars <= 0) {
    return ""
  }

  const sorted = [...store.signals].sort((a, b) => b.heat - a.heat)
  const lines: string[] = []
  let totalLen = 0

  for (const item of sorted) {
    const noteSuffix = item.note ? ` — ${item.note}` : ""
    const line = `- ${item.topic}（热度 ${item.heat}，来源：${item.sourceRef}）${noteSuffix}`
    const extraLen = lines.length === 0 ? line.length : line.length + 1
    if (totalLen + extraLen <= maxChars) {
      lines.push(line)
      totalLen += extraLen
    } else if (lines.length === 0) {
      return line.slice(0, maxChars)
    } else {
      break
    }
  }

  return lines.join("\n")
}

/** 从磁盘读取 MarketRadar 并格式化为上下文字符串；失败时 fail-open 返回空串。 */
export async function buildMarketRadarContext(
  projectPath: string,
  maxChars: number = DEFAULT_MARKET_RADAR_CONTEXT_CHARS,
): Promise<string> {
  try {
    const store = await loadMarketRadarStore(projectPath)
    return formatMarketRadarContext(store, maxChars)
  } catch {
    return ""
  }
}
