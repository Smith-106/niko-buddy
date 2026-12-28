// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * 零 LLM、只读项目知识库检索与公网搜索/阅读 MCP 桥接处理器：
 * - `knowledge-search`：混合检索 `wiki/`（关键词 + LanceDB 语义向量 + 1-hop KG 关联）与 `sources/` / `purpose.md`
 * - `knowledge-list`：列举项目知识库文档树与 `wiki/index.md` 摘要
 * - `knowledge-read`：沙盒只读读取 `wiki/`、`sources/` 或 `purpose.md`（按字符分页）
 * - `web-search`：复用「设置 → 网页搜索」的 Tavily / SerpApi / SearXNG 配置执行实时公网搜索
 * - `web-read-page`：复用 `createReadWebPageTool`（桌面端走 Rust `safe_fetch_web_page` SSRF 防护）读取公网网页正文
 */

import { fileExists, listDirectory, readFile } from "@/commands/fs"
import { createReadWebPageTool } from "@/lib/agent/tools/read-web-page"
import { buildRetrievalGraph, getRelatedNodes } from "@/lib/graph-relevance"
import {
  resolveProjectKnowledgeDirName,
  toProjectKnowledgeDisplayPath,
  type ProjectKnowledgeDirName,
} from "@/lib/novel/canon"
import { getOptionalWikiState } from "@/lib/novel/host-port"
import { isDraftChapterFile } from "@/lib/novel/kernel"
import {
  getFileStem,
  hasUnsafeEncodedPathTokens,
  isPathInside,
  normalizeLexicalPath,
  normalizePath,
} from "@/lib/path-utils"
import { searchWiki, tokenizeQuery, type SearchResult } from "@/lib/search"
import { logger, toErrorMessage } from "@/lib/utils"
import { resolveSearchConfig, webSearch, type WebSearchResult } from "@/lib/web-search"
import type { SearchApiConfig } from "@/types/app-config"
import type { FileNode } from "@/types/wiki"
import { requireProjectPath } from "./state-bridge-ops"
import type { StateBridgeDeps, StateRequestPayload, StateResponse } from "./state-bridge-types"

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f-\x9f]/
const WINDOWS_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i
const MISSING_PATH_ERROR_RE =
  /enoent|no such file|not found|does not exist|cannot find|不存在|找不到/i

const MAX_KB_QUERY_CHARS = 500
const MAX_KB_PATH_CHARS = 260
const DEFAULT_KB_SEARCH_TOP_K = 8
const MAX_KB_SEARCH_TOP_K = 20
const DEFAULT_KB_LIST_LIMIT = 80
const MAX_KB_LIST_LIMIT = 200
const DEFAULT_KB_READ_CHARS = 12_000
const MIN_KB_READ_CHARS = 200
const MAX_KB_READ_CHARS = 30_000
const MAX_KB_READ_OFFSET = 1_000_000
const KB_INDEX_SUMMARY_MAX_CHARS = 3_000
const KB_SNIPPET_MAX_CHARS = 360
const MAX_SOURCES_FILES_SCANNED = 60
const MAX_SOURCE_FILE_SCAN_CHARS = 120_000
const TEXT_SOURCE_EXTENSIONS = new Set([".md", ".txt", ".json", ".yaml", ".yml", ".csv"])

const MAX_WEB_QUERY_CHARS = 500
const MAX_WEB_URL_CHARS = 2_048
const DEFAULT_WEB_RESULTS = 5
const MAX_WEB_RESULTS = 10
const WEB_SNIPPET_MAX_CHARS = 500
const DEFAULT_WEB_READ_CHARS = 8_000
const MIN_WEB_READ_CHARS = 200
const MAX_WEB_READ_CHARS = 20_000

export type KnowledgeSection = "wiki" | "sources" | "purpose"

export interface KnowledgeSearchHit {
  relativePath: string
  title: string
  snippet: string
  score: number
  section: KnowledgeSection
  titleMatch: boolean
}

export interface KnowledgeRelatedPage {
  relativePath: string
  title: string
  type: string
  relevance: number
}

export interface KnowledgeSearchResponse {
  query: string
  totalHits: number
  searchMode: "hybrid" | "lexical" | "lexical_fallback"
  degradedReason?: string
  hits: KnowledgeSearchHit[]
  relatedPages: KnowledgeRelatedPage[]
}

export interface KnowledgeListItem {
  relativePath: string
  section: KnowledgeSection
  name: string
  mtimeMs: number | null
}

export interface KnowledgeListResponse {
  totalFiles: number
  returned: number
  truncated: boolean
  indexSummary?: string
  items: KnowledgeListItem[]
}

export interface KnowledgeReadResponse {
  relativePath: string
  totalChars: number
  offset: number
  returnedChars: number
  truncated: boolean
  hasMore: boolean
  content: string
}

export interface WebSearchResponse {
  status: "ok" | "unconfigured" | "offline_blocked"
  provider: string
  query: string
  resultCount: number
  results: WebSearchResult[]
  message?: string
}

export interface WebReadPageResponse {
  status: "ok" | "error" | "offline_blocked"
  url: string
  title?: string
  content: string
  truncated: boolean
  message?: string
}

export interface KnowledgeWebToolDeps {
  searchWiki?: typeof searchWiki
  buildRetrievalGraph?: typeof buildRetrievalGraph
  listDirectory?: (path: string, options?: { maxDepth?: number }) => Promise<FileNode[]>
  readFileText?: (path: string) => Promise<string>
  fileExists?: (path: string) => Promise<boolean>
  getSearchApiConfig?: () => SearchApiConfig
  getOfflineMode?: () => boolean
  getDataVersion?: () => number | undefined
  webSearch?: (query: string, config: SearchApiConfig, maxResults?: number) => Promise<WebSearchResult[]>
  readWebPage?: (params: { url: string; maxChars: number }) => Promise<string>
}

function assertObjectParams(params: unknown): Record<string, unknown> {
  if (params === undefined || params === null) return {}
  if (typeof params !== "object" || Array.isArray(params)) {
    throw new Error("参数必须是 JSON 对象")
  }
  return params as Record<string, unknown>
}

function readRequiredSingleLineString(
  obj: Record<string, unknown>,
  field: string,
  maxChars: number,
): string {
  const raw = obj[field]
  if (typeof raw !== "string") {
    throw new Error(`\`${field}\` 必须是非空字符串`)
  }
  if (CONTROL_CHAR_RE.test(raw)) {
    throw new Error(`\`${field}\` 禁止包含控制字符`)
  }
  const trimmed = raw.trim()
  if (trimmed.length === 0) {
    throw new Error(`\`${field}\` 不能为空`)
  }
  if (trimmed.length > maxChars) {
    throw new Error(`\`${field}\` 超过最大长度（${maxChars} 字符）`)
  }
  return trimmed
}

function readOptionalIntInRange(
  obj: Record<string, unknown>,
  field: string,
  min: number,
  max: number,
  fallback: number,
): number {
  const raw = obj[field]
  if (raw === undefined || raw === null) return fallback
  if (typeof raw !== "number" || !Number.isInteger(raw)) {
    throw new Error(`\`${field}\` 必须是整数`)
  }
  if (raw < min || raw > max) {
    throw new Error(`\`${field}\` 必须在 ${min} 到 ${max} 之间`)
  }
  return raw
}

function readOptionalBoolean(
  obj: Record<string, unknown>,
  field: string,
  fallback: boolean,
): boolean {
  const raw = obj[field]
  if (raw === undefined || raw === null) return fallback
  if (typeof raw !== "boolean") {
    throw new Error(`\`${field}\` 必须是布尔值`)
  }
  return raw
}

function assertValidKbSegments(normalized: string): void {
  for (const seg of normalized.split("/")) {
    const isGit = seg.trim().replace(/[. ]+$/, "").toLowerCase() === ".git"
    if (seg.length === 0 || seg === "." || seg === ".." || isGit || WINDOWS_RESERVED_NAME_RE.test(seg)) {
      throw new Error(`知识库路径包含非法路径段：${seg}`)
    }
  }
}

function isKnowledgeRootPrefix(normalized: string): boolean {
  return (
    normalized === "wiki"
    || normalized === "QM"
    || normalized.startsWith("wiki/")
    || normalized.startsWith("QM/")
  )
}

function toLogicalWikiRelativePath(relPath: string): string {
  if (relPath === "QM") return "wiki"
  if (relPath.startsWith("QM/")) return `wiki/${relPath.slice(3)}`
  return relPath
}

function toAlternateKnowledgePath(relPath: string): string | null {
  if (relPath.startsWith("QM/")) return `wiki/${relPath.slice(3)}`
  if (relPath.startsWith("wiki/")) return `QM/${relPath.slice(5)}`
  return null
}

function normalizeKnowledgeDisplayRelativePath(
  projectPath: string,
  relPath: string,
  dirName: ProjectKnowledgeDirName,
): string {
  if (dirName === "QM") {
    return toProjectKnowledgeDisplayPath(projectPath, relPath, "QM")
  }
  return relPath
}

async function resolveKnowledgeDirForTool(
  pp: string,
  deps: KnowledgeWebToolDeps,
): Promise<ProjectKnowledgeDirName> {
  if (deps.fileExists) {
    return resolveProjectKnowledgeDirName(pp, {
      pathIsDirectory: deps.fileExists,
      fileExists: deps.fileExists,
    })
  }
  return resolveProjectKnowledgeDirName(pp)
}

function isAllowedKbPath(normalized: string, allowDirectoryPrefix: boolean): boolean {
  if (
    normalized === "purpose.md"
    || normalized.startsWith("wiki/")
    || normalized.startsWith("QM/")
    || normalized.startsWith("sources/")
  ) {
    return true
  }
  return allowDirectoryPrefix && (normalized === "wiki" || normalized === "QM" || normalized === "sources")
}

function normalizeKbRelativePath(raw: string, allowDirectoryPrefix: boolean): string {
  if (raw.length > MAX_KB_PATH_CHARS) {
    throw new Error(`路径长度不能超过 ${MAX_KB_PATH_CHARS} 字符`)
  }
  if (CONTROL_CHAR_RE.test(raw) || hasUnsafeEncodedPathTokens(raw)) {
    throw new Error("知识库路径包含非法字符或编码越权序列")
  }
  const trimmed = raw.trim()
  if (!trimmed || trimmed.startsWith("/") || trimmed.startsWith("\\")) {
    throw new Error("知识库路径必须是项目内相对路径，禁止绝对路径")
  }
  let normalized = trimmed.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "")
  if (allowDirectoryPrefix) normalized = normalized.replace(/\/+$/, "")
  if (!normalized) throw new Error("知识库路径不能为空")
  if (/^[a-zA-Z]:/.test(normalized)) throw new Error("知识库路径禁止包含盘符绝对路径")
  if (!allowDirectoryPrefix && normalized.endsWith("/")) {
    throw new Error("知识库文件路径不能以 `/` 结尾")
  }
  assertValidKbSegments(normalized)
  if (!isAllowedKbPath(normalized, allowDirectoryPrefix)) {
    throw new Error("知识库仅允许访问 `wiki/`、`QM/`、`sources/` 或 `purpose.md`")
  }
  return normalized
}

function readOptionalKbPrefix(obj: Record<string, unknown>): string | null {
  const raw = obj.pathPrefix
  if (raw === undefined || raw === null) return null
  if (typeof raw !== "string") {
    throw new Error("`pathPrefix` 必须是字符串")
  }
  if (!raw.trim()) return null
  return normalizeKbRelativePath(raw, true)
}

function toProjectRelativePath(projectRootPath: string, fullPath: string): string | null {
  const normRoot = normalizeLexicalPath(projectRootPath)
  const normFile = normalizeLexicalPath(fullPath)
  if (!normRoot || !normFile || !isPathInside(normFile, normRoot)) return null
  const rel = normFile.slice(normRoot.length + 1)
  return rel || null
}

function sectionForRelativePath(rel: string): KnowledgeSection {
  if (rel === "purpose.md") return "purpose"
  if (rel.startsWith("sources/")) return "sources"
  return "wiki"
}

function matchesPrefix(relPath: string, prefix: string | null): boolean {
  if (!prefix) return true
  if (relPath === prefix || relPath.startsWith(`${prefix}/`)) return true
  const logicalRel = toLogicalWikiRelativePath(relPath)
  const logicalPrefix = toLogicalWikiRelativePath(prefix)
  return logicalRel === logicalPrefix || logicalRel.startsWith(`${logicalPrefix}/`)
}

function truncateText(text: string, maxChars: number): string {
  const compact = text.replace(/\s+/g, " ").trim()
  if (compact.length <= maxChars) return compact
  return `${compact.slice(0, maxChars)}...`
}

function hasTextSourceExtension(name: string): boolean {
  const dot = name.lastIndexOf(".")
  if (dot <= 0) return false
  return TEXT_SOURCE_EXTENSIONS.has(name.slice(dot).toLowerCase())
}

function flattenFiles(
  nodes: readonly FileNode[],
  projectRootPath: string,
  section: "wiki" | "sources",
): KnowledgeListItem[] {
  const out: KnowledgeListItem[] = []
  const stack: FileNode[] = [...nodes]
  while (stack.length > 0) {
    const node = stack.pop()
    if (!node) continue
    if (node.name.startsWith(".")) continue
    if (node.is_dir) {
      if (Array.isArray(node.children)) {
        for (const child of node.children) stack.push(child)
      }
      continue
    }
    if (section === "wiki" && isDraftChapterFile(node.name)) continue
    const rel = toProjectRelativePath(projectRootPath, node.path)
    if (!rel) continue
    out.push({
      relativePath: rel,
      section,
      name: node.name,
      mtimeMs: typeof node.mtime_ms === "number" && Number.isFinite(node.mtime_ms) ? node.mtime_ms : null,
    })
  }
  return out
}

async function safeListDir(
  listDir: (path: string, options?: { maxDepth?: number }) => Promise<FileNode[]>,
  dirPath: string,
): Promise<FileNode[]> {
  try {
    return await listDir(dirPath, { maxDepth: 6 })
  } catch (err) {
    const msg = toErrorMessage(err)
    if (MISSING_PATH_ERROR_RE.test(msg)) return []
    logger.warn("mcp:knowledge-web", "listDirectory failed", { dirPath, error: msg })
    return []
  }
}

function scorePlainText(
  content: string,
  title: string,
  query: string,
  tokens: readonly string[],
): { score: number; titleMatch: boolean; snippet: string } | null {
  const phrase = query.trim().toLowerCase()
  const titleLower = title.toLowerCase()
  const contentLower = content.toLowerCase()
  const titleHasPhrase = phrase.length > 0 && titleLower.includes(phrase)
  const contentIdx = phrase.length > 0 ? contentLower.indexOf(phrase) : -1
  let tokenHits = 0
  let titleTokenHits = 0
  for (const tok of tokens) {
    if (titleLower.includes(tok)) titleTokenHits += 1
    if (contentLower.includes(tok)) tokenHits += 1
  }
  if (!titleHasPhrase && contentIdx === -1 && titleTokenHits === 0 && tokenHits === 0) {
    return null
  }
  const score =
    (titleHasPhrase ? 0.03 : 0)
    + (contentIdx >= 0 ? 0.02 : 0)
    + titleTokenHits * 0.004
    + tokenHits * 0.0015
  const anchorIdx =
    contentIdx >= 0
      ? contentIdx
      : tokens.map((tok) => contentLower.indexOf(tok)).find((i) => i >= 0) ?? 0
  const start = Math.max(0, anchorIdx - 80)
  const end = Math.min(content.length, anchorIdx + 240)
  const rawSlice = content.slice(start, end)
  const prefix = start > 0 ? "..." : ""
  const suffix = end < content.length ? "..." : ""
  return {
    score: Number(score.toFixed(6)),
    titleMatch: titleHasPhrase || titleTokenHits > 0,
    snippet: truncateText(`${prefix}${rawSlice}${suffix}`, KB_SNIPPET_MAX_CHARS),
  }
}

async function searchSupplementalSourcesAndPurpose(params: {
  pp: string
  query: string
  pathPrefix: string | null
  remainingSlots: number
  deps: KnowledgeWebToolDeps
}): Promise<KnowledgeSearchHit[]> {
  const { pp, query, pathPrefix, remainingSlots, deps } = params
  if (remainingSlots <= 0) return []
  const listDir = deps.listDirectory ?? listDirectory
  const readText = deps.readFileText ?? readFile
  const existsFn = deps.fileExists ?? fileExists
  const tokens = tokenizeQuery(query)
  const effectiveTokens = tokens.length > 0 ? tokens : [query.trim().toLowerCase()]
  const hits: KnowledgeSearchHit[] = []

  const includePurpose = pathPrefix === null || pathPrefix === "purpose.md"
  if (includePurpose) {
    const purposePath = `${pp}/purpose.md`
    try {
      if (await existsFn(purposePath)) {
        const text = (await readText(purposePath)).slice(0, MAX_SOURCE_FILE_SCAN_CHARS)
        const scored = scorePlainText(text, "purpose.md", query, effectiveTokens)
        if (scored) {
          hits.push({
            relativePath: "purpose.md",
            title: "项目目标 (purpose.md)",
            snippet: scored.snippet,
            score: scored.score,
            section: "purpose",
            titleMatch: scored.titleMatch,
          })
        }
      }
    } catch (err) {
      logger.warn("mcp:knowledge-web", "purpose.md search skipped", { error: toErrorMessage(err) })
    }
  }

  const includeSources =
    pathPrefix === null || pathPrefix === "sources" || pathPrefix.startsWith("sources/")
  if (includeSources) {
    const sourceTree = await safeListDir(listDir, `${pp}/sources`)
    const sourceFiles = flattenFiles(sourceTree, pp, "sources")
      .filter((item) => matchesPrefix(item.relativePath, pathPrefix) && hasTextSourceExtension(item.name))
      .slice(0, MAX_SOURCES_FILES_SCANNED)
    for (const item of sourceFiles) {
      try {
        const raw = (await readText(`${pp}/${item.relativePath}`)).slice(0, MAX_SOURCE_FILE_SCAN_CHARS)
        const scored = scorePlainText(raw, item.name, query, effectiveTokens)
        if (scored) {
          hits.push({
            relativePath: item.relativePath,
            title: item.name,
            snippet: scored.snippet,
            score: scored.score,
            section: "sources",
            titleMatch: scored.titleMatch,
          })
        }
      } catch (err) {
        logger.warn("mcp:knowledge-web", "source file scan skipped", {
          relativePath: item.relativePath,
          error: toErrorMessage(err),
        })
      }
    }
  }

  hits.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.relativePath.localeCompare(b.relativePath)))
  return hits.slice(0, remainingSlots)
}

async function collectRelatedWikiPages(
  pp: string,
  wikiHits: readonly KnowledgeSearchHit[],
  deps: KnowledgeWebToolDeps,
  dirName: ProjectKnowledgeDirName,
): Promise<KnowledgeRelatedPage[]> {
  if (wikiHits.length === 0) return []
  try {
    const buildGraph = deps.buildRetrievalGraph ?? buildRetrievalGraph
    const dataVersion = deps.getDataVersion ? deps.getDataVersion() : getOptionalWikiState()?.dataVersion
    const graph = await buildGraph(pp, dataVersion)
    if (graph.nodes.size === 0) return []

    const hitPaths = new Set(wikiHits.map((h) => toLogicalWikiRelativePath(h.relativePath)))
    const relatedByPath = new Map<string, KnowledgeRelatedPage>()
    for (const hit of wikiHits.slice(0, 3)) {
      const stem = getFileStem(hit.relativePath)
      if (!stem) continue
      for (const rel of getRelatedNodes(stem, graph, 3)) {
        const rawRelPath = toProjectRelativePath(pp, rel.node.path)
        if (!rawRelPath || hitPaths.has(toLogicalWikiRelativePath(rawRelPath))) continue
        const displayPath = normalizeKnowledgeDisplayRelativePath(pp, rawRelPath, dirName)
        const existing = relatedByPath.get(displayPath)
        const rounded = Number(rel.relevance.toFixed(3))
        if (!existing || rounded > existing.relevance) {
          relatedByPath.set(displayPath, {
            relativePath: displayPath,
            title: rel.node.title,
            type: rel.node.type,
            relevance: rounded,
          })
        }
      }
    }
    return [...relatedByPath.values()]
      .sort((a, b) => (b.relevance !== a.relevance ? b.relevance - a.relevance : a.relativePath.localeCompare(b.relativePath)))
      .slice(0, 6)
  } catch (err) {
    logger.warn("mcp:knowledge-web", "related wiki pages enrichment skipped", { error: toErrorMessage(err) })
    return []
  }
}

function mapWikiSearchHit(
  pp: string,
  r: SearchResult,
  dirName: ProjectKnowledgeDirName,
): KnowledgeSearchHit | null {
  const rawRel = toProjectRelativePath(pp, r.path)
  if (!rawRel) return null
  const rel = normalizeKnowledgeDisplayRelativePath(pp, rawRel, dirName)
  return {
    relativePath: rel,
    title: r.title,
    snippet: truncateText(r.snippet, KB_SNIPPET_MAX_CHARS),
    score: Number(r.score.toFixed(6)),
    section: sectionForRelativePath(rel),
    titleMatch: r.titleMatch,
  }
}

export async function runKnowledgeSearch(
  projectPath: string,
  params: unknown = {},
  deps: KnowledgeWebToolDeps = {},
): Promise<KnowledgeSearchResponse> {
  const obj = assertObjectParams(params)
  const query = readRequiredSingleLineString(obj, "query", MAX_KB_QUERY_CHARS)
  const topK = readOptionalIntInRange(obj, "topK", 1, MAX_KB_SEARCH_TOP_K, DEFAULT_KB_SEARCH_TOP_K)
  const pathPrefix = readOptionalKbPrefix(obj)
  const includeVector = readOptionalBoolean(obj, "includeVector", true)
  const includeRelated = readOptionalBoolean(obj, "includeRelated", true)

  const pp = normalizePath(projectPath).replace(/\/+$/, "")
  const dirName = await resolveKnowledgeDirForTool(pp, deps)
  let vectorDegradedReason: string | undefined
  const wikiHits: KnowledgeSearchHit[] = []

  const shouldSearchWiki = pathPrefix === null || isKnowledgeRootPrefix(pathPrefix)
  if (shouldSearchWiki) {
    const searchFn = deps.searchWiki ?? searchWiki
    const rawWikiResults = await searchFn(pp, query, {
      topK,
      includeVector,
      rerank: false,
      ...(pathPrefix && pathPrefix !== "wiki" && pathPrefix !== "QM" ? { pathPrefix } : {}),
      onDegraded: (info) => {
        if (info.stage === "vector") vectorDegradedReason = info.reason
      },
    })
    for (const r of rawWikiResults) {
      const mapped = mapWikiSearchHit(pp, r, dirName)
      if (mapped && matchesPrefix(mapped.relativePath, pathPrefix)) {
        wikiHits.push(mapped)
      }
    }
  }

  const supplementalHits = await searchSupplementalSourcesAndPurpose({
    pp,
    query,
    pathPrefix,
    remainingSlots: Math.max(0, topK - wikiHits.length),
    deps,
  })
  const hits = [...wikiHits, ...supplementalHits].slice(0, topK)
  const relatedPages =
    includeRelated && shouldSearchWiki
      ? await collectRelatedWikiPages(pp, wikiHits, deps, dirName)
      : []

  const searchMode: KnowledgeSearchResponse["searchMode"] = !includeVector
    ? "lexical"
    : vectorDegradedReason
      ? "lexical_fallback"
      : "hybrid"

  return {
    query,
    totalHits: hits.length,
    searchMode,
    ...(vectorDegradedReason ? { degradedReason: vectorDegradedReason } : {}),
    hits,
    relatedPages,
  }
}

async function collectKnowledgeListItems(input: {
  pp: string
  dirName: ProjectKnowledgeDirName
  pathPrefix: string | null
  listDir: typeof listDirectory
  existsFn: typeof fileExists
}): Promise<KnowledgeListItem[]> {
  const { pp, dirName, pathPrefix, listDir, existsFn } = input
  const items: KnowledgeListItem[] = []
  const wantWiki = pathPrefix === null || isKnowledgeRootPrefix(pathPrefix)
  const wantSources = pathPrefix === null || pathPrefix === "sources" || pathPrefix.startsWith("sources/")
  const wantPurpose = pathPrefix === null || pathPrefix === "purpose.md"

  if (wantWiki) {
    const primaryTree = await safeListDir(listDir, `${pp}/${dirName}`)
    const wikiTree =
      primaryTree.length > 0 || dirName === "wiki"
        ? primaryTree
        : await safeListDir(listDir, `${pp}/wiki`)
    for (const item of flattenFiles(wikiTree, pp, "wiki")) {
      items.push({
        ...item,
        relativePath: normalizeKnowledgeDisplayRelativePath(pp, item.relativePath, dirName),
      })
    }
  }
  if (wantSources) {
    const sourceTree = await safeListDir(listDir, `${pp}/sources`)
    items.push(...flattenFiles(sourceTree, pp, "sources"))
  }
  if (wantPurpose) {
    try {
      if (await existsFn(`${pp}/purpose.md`)) {
        items.push({ relativePath: "purpose.md", section: "purpose", name: "purpose.md", mtimeMs: null })
      }
    } catch (err) {
      logger.warn("mcp:knowledge-web", "purpose.md exists check skipped", { error: toErrorMessage(err) })
    }
  }
  return items
}

async function loadKnowledgeIndexSummary(
  pp: string,
  dirName: ProjectKnowledgeDirName,
  readText: (path: string) => Promise<string>,
): Promise<string | undefined> {
  const indexCandidates = dirName === "QM" ? [`${pp}/QM/index.md`, `${pp}/wiki/index.md`] : [`${pp}/wiki/index.md`]
  for (const indexPath of indexCandidates) {
    try {
      const rawIndex = await readText(indexPath)
      if (rawIndex.trim().length > 0) {
        return rawIndex.length > KB_INDEX_SUMMARY_MAX_CHARS
          ? `${rawIndex.slice(0, KB_INDEX_SUMMARY_MAX_CHARS)}\n...(truncated)`
          : rawIndex
      }
      return undefined
    } catch (err) {
      const msg = toErrorMessage(err)
      if (!MISSING_PATH_ERROR_RE.test(msg)) {
        logger.warn("mcp:knowledge-web", "wiki/index.md summary skipped", { error: msg })
        return undefined
      }
    }
  }
  return undefined
}

export async function runKnowledgeList(
  projectPath: string,
  params: unknown = {},
  deps: KnowledgeWebToolDeps = {},
): Promise<KnowledgeListResponse> {
  const obj = assertObjectParams(params)
  const pathPrefix = readOptionalKbPrefix(obj)
  const includeIndexSummary = readOptionalBoolean(obj, "includeIndexSummary", true)
  const limit = readOptionalIntInRange(obj, "limit", 1, MAX_KB_LIST_LIMIT, DEFAULT_KB_LIST_LIMIT)

  const pp = normalizePath(projectPath).replace(/\/+$/, "")
  const dirName = await resolveKnowledgeDirForTool(pp, deps)
  const listDir = deps.listDirectory ?? listDirectory
  const readText = deps.readFileText ?? readFile
  const existsFn = deps.fileExists ?? fileExists

  const items = await collectKnowledgeListItems({ pp, dirName, pathPrefix, listDir, existsFn })
  const filtered = items
    .filter((item) => matchesPrefix(item.relativePath, pathPrefix))
    .sort((a, b) => a.relativePath.localeCompare(b.relativePath, "en"))
  const sliced = filtered.slice(0, limit)
  const indexSummary = includeIndexSummary
    ? await loadKnowledgeIndexSummary(pp, dirName, readText)
    : undefined

  return {
    totalFiles: filtered.length,
    returned: sliced.length,
    truncated: filtered.length > sliced.length,
    ...(indexSummary !== undefined ? { indexSummary } : {}),
    items: sliced,
  }
}

async function readKnowledgeFileWithFallback(
  normRoot: string,
  relativePath: string,
  readText: (path: string) => Promise<string>,
): Promise<string> {
  const candidates = [relativePath]
  const alt = toAlternateKnowledgePath(relativePath)
  if (alt) candidates.push(alt)
  let lastErr: unknown
  for (const candidate of candidates) {
    const resolvedAbs = normalizeLexicalPath(`${normRoot}/${candidate}`)
    if (!resolvedAbs || !isPathInside(resolvedAbs, normRoot)) {
      throw new Error("知识库路径越界，已拒绝读取")
    }
    try {
      return await readText(resolvedAbs)
    } catch (err) {
      lastErr = err
      if (!MISSING_PATH_ERROR_RE.test(toErrorMessage(err))) break
    }
  }
  const msg = toErrorMessage(lastErr)
  if (MISSING_PATH_ERROR_RE.test(msg)) {
    throw new Error(`知识库文件不存在：${relativePath}`)
  }
  throw new Error(`读取知识库文件失败（${relativePath}）：${msg}`)
}

export async function runKnowledgeRead(
  projectPath: string,
  params: unknown = {},
  deps: KnowledgeWebToolDeps = {},
): Promise<KnowledgeReadResponse> {
  const obj = assertObjectParams(params)
  const rawRel = readRequiredSingleLineString(obj, "relativePath", MAX_KB_PATH_CHARS)
  const relativePath = normalizeKbRelativePath(rawRel, false)
  const offset = readOptionalIntInRange(obj, "offset", 0, MAX_KB_READ_OFFSET, 0)
  const maxChars = readOptionalIntInRange(
    obj,
    "maxChars",
    MIN_KB_READ_CHARS,
    MAX_KB_READ_CHARS,
    DEFAULT_KB_READ_CHARS,
  )

  const normRoot = normalizeLexicalPath(projectPath)
  if (!normRoot) {
    throw new Error("知识库路径越界，已拒绝读取")
  }
  const dirName = await resolveKnowledgeDirForTool(normRoot, deps)
  const readText = deps.readFileText ?? ((p: string) => readFile(p))
  const raw = await readKnowledgeFileWithFallback(normRoot, relativePath, readText)
  const displayPath = normalizeKnowledgeDisplayRelativePath(normRoot, relativePath, dirName)

  const totalChars = raw.length
  const content = raw.slice(offset, offset + maxChars)
  const returnedChars = content.length
  const hasMore = offset + returnedChars < totalChars
  return {
    relativePath: displayPath,
    totalChars,
    offset,
    returnedChars,
    truncated: offset > 0 || hasMore,
    hasMore,
    content,
  }
}

function isSearchConfigReady(resolved: SearchApiConfig): boolean {
  if (resolved.provider === "none") return false
  if (resolved.provider === "tavily" || resolved.provider === "serpapi") {
    return resolved.apiKey.trim().length > 0
  }
  if (resolved.provider === "searxng") {
    return (resolved.searXngUrl ?? "").trim().length > 0
  }
  return false
}

export async function runWebSearch(
  params: unknown = {},
  deps: KnowledgeWebToolDeps = {},
): Promise<WebSearchResponse> {
  const obj = assertObjectParams(params)
  const query = readRequiredSingleLineString(obj, "query", MAX_WEB_QUERY_CHARS)
  const maxResults = readOptionalIntInRange(obj, "maxResults", 1, MAX_WEB_RESULTS, DEFAULT_WEB_RESULTS)

  const offlineMode = deps.getOfflineMode
    ? deps.getOfflineMode()
    : (getOptionalWikiState()?.offlineMode ?? false)
  if (offlineMode) {
    return {
      status: "offline_blocked",
      provider: "none",
      query,
      resultCount: 0,
      results: [],
      message: "当前处于离线模式，已禁止联网搜索。如需联网请在设置中关闭离线模式。",
    }
  }

  const rawConfig: SearchApiConfig = deps.getSearchApiConfig
    ? deps.getSearchApiConfig()
    : (getOptionalWikiState()?.searchApiConfig ?? { provider: "none", apiKey: "" })
  const resolved = resolveSearchConfig(rawConfig)
  if (!isSearchConfigReady(resolved)) {
    return {
      status: "unconfigured",
      provider: resolved.provider,
      query,
      resultCount: 0,
      results: [],
      message:
        "尚未配置网页搜索引擎。请在「设置 → 网页搜索」选择 Tavily、SerpApi 或 SearXNG 并填入 API Key 或实例地址。",
    }
  }

  const searchFn = deps.webSearch ?? webSearch
  const rawResults = await searchFn(query, resolved, maxResults)
  const results = rawResults.slice(0, maxResults).map((item) => ({
    title: item.title,
    url: item.url,
    snippet: truncateText(item.snippet, WEB_SNIPPET_MAX_CHARS),
    source: item.source,
  }))
  return {
    status: "ok",
    provider: resolved.provider,
    query,
    resultCount: results.length,
    results,
  }
}

export async function runWebReadPage(
  params: unknown = {},
  deps: KnowledgeWebToolDeps = {},
): Promise<WebReadPageResponse> {
  const obj = assertObjectParams(params)
  const url = readRequiredSingleLineString(obj, "url", MAX_WEB_URL_CHARS)
  const maxChars = readOptionalIntInRange(
    obj,
    "maxChars",
    MIN_WEB_READ_CHARS,
    MAX_WEB_READ_CHARS,
    DEFAULT_WEB_READ_CHARS,
  )

  const offlineMode = deps.getOfflineMode
    ? deps.getOfflineMode()
    : (getOptionalWikiState()?.offlineMode ?? false)
  if (offlineMode) {
    return {
      status: "offline_blocked",
      url,
      content: "",
      truncated: false,
      message: "当前处于离线模式，已禁止联网读取网页。如需联网请在设置中关闭离线模式。",
    }
  }

  const rawJson = deps.readWebPage
    ? await deps.readWebPage({ url, maxChars })
    : await createReadWebPageTool().execute({ url, maxChars })

  try {
    const parsed = JSON.parse(rawJson) as Partial<WebReadPageResponse>
    return {
      status: parsed.status === "ok" ? "ok" : "error",
      url: typeof parsed.url === "string" && parsed.url ? parsed.url : url,
      ...(typeof parsed.title === "string" && parsed.title ? { title: parsed.title } : {}),
      content: typeof parsed.content === "string" ? parsed.content : "",
      truncated: parsed.truncated === true,
      ...(typeof parsed.message === "string" && parsed.message ? { message: parsed.message } : {}),
    }
  } catch (err) {
    return {
      status: "error",
      url,
      content: "",
      truncated: false,
      message: `网页读取返回格式异常：${toErrorMessage(err)}`,
    }
  }
}

export async function handleKnowledgeWebOp(
  payload: StateRequestPayload,
  deps: StateBridgeDeps,
): Promise<StateResponse> {
  const params = payload.params ?? {}
  if (payload.op === "web-search") {
    const runner = deps.webSearch ?? ((p: Record<string, unknown>) => runWebSearch(p))
    return { ok: true, value: await runner(params) }
  }
  if (payload.op === "web-read-page") {
    const runner = deps.webReadPage ?? ((p: Record<string, unknown>) => runWebReadPage(p))
    return { ok: true, value: await runner(params) }
  }
  const projectPath = requireProjectPath(deps)
  const kbDeps: KnowledgeWebToolDeps = {
    readFileText: deps.readFileText,
    ...(deps.listDirectory ? { listDirectory: deps.listDirectory } : {}),
  }
  if (payload.op === "knowledge-search") {
    const runner = deps.knowledgeSearch ?? ((pp: string, p: Record<string, unknown>) => runKnowledgeSearch(pp, p, kbDeps))
    return { ok: true, value: await runner(projectPath, params) }
  }
  if (payload.op === "knowledge-list") {
    const runner = deps.knowledgeList ?? ((pp: string, p: Record<string, unknown>) => runKnowledgeList(pp, p, kbDeps))
    return { ok: true, value: await runner(projectPath, params) }
  }
  if (payload.op === "knowledge-read") {
    const runner = deps.knowledgeRead ?? ((pp: string, p: Record<string, unknown>) => runKnowledgeRead(pp, p, kbDeps))
    return { ok: true, value: await runner(projectPath, params) }
  }
  return { ok: false, error: `不支持的 op: ${String(payload.op)}` }
}
