// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * atomic-read-tools-search.ts — `style.exemplars` 与 `chapter.search` 只读 MCP 工具实现。
 */

import { parseFrontmatter } from "@/lib/frontmatter"
import {
  isDraftChapterFile,
  listChapterDrafts,
  parseChapterOrdinal,
  readDraftChapterNumber,
} from "@/lib/novel/chapter"
import type { ChapterDraft } from "@/lib/novel/control-plane"
import {
  STYLE_EXEMPLARS_TOP_K,
  STYLE_EXEMPLAR_TEXT_MAX_CHARS,
  loadStyleExemplars,
  pickTopKExemplars,
  type StyleExemplar,
  type StyleExemplarMarkType,
} from "@/lib/novel/de-ai"
import { listScopeFiles } from "@/lib/novel/tools"
import { getFileStem, normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import { readWikiFileCached, searchWiki, tokenizeQuery, type SearchResult } from "@/lib/search"
import {
  ATOMIC_READ_MAX_CHAPTER,
  ATOMIC_READ_MAX_OFFSET,
  STYLE_EXEMPLARS_MAX_CHARS_PER_ITEM,
  STYLE_EXEMPLARS_MAX_TOP_K,
  STYLE_EXEMPLARS_MIN_CHARS_PER_ITEM,
  assertObjectParams,
  assertProjectPath,
  DEFAULT_CONTEXT_CHARS,
  DEFAULT_PAGE_LIMIT,
  DEFAULT_SEARCH_LIMIT,
  MAX_CONTEXT_CHARS,
  MAX_LOCAL_CHAPTER_SCAN,
  MAX_PAGE_LIMIT,
  MAX_QUERY_CHARS,
  MAX_SEARCH_LIMIT,
  MIN_CONTEXT_CHARS,
  READ_ONLY_META,
  readOptionalIntInRange,
  readOptionalNonEmptyString,
} from "./atomic-read-tools-shared"

const STYLE_EXEMPLARS_KEYS = new Set([
  "markTypes",
  "category",
  "chapterId",
  "topK",
  "maxCharsPerItem",
  "offset",
  "limit",
])
const VALID_STYLE_MARK_TYPES: readonly StyleExemplarMarkType[] = [
  "style",
  "voice",
  "pacing",
  "thrill",
  "pull",
  "consistency",
]
const VALID_STYLE_MARK_TYPE_SET: ReadonlySet<string> = new Set(VALID_STYLE_MARK_TYPES)

const CHAPTER_SEARCH_KEYS = new Set([
  "query",
  "scope",
  "chapterStart",
  "chapterEnd",
  "limit",
  "contextChars",
])
const CHAPTER_SEARCH_SCOPES = new Set([
  "chapters",
  "all",
  "entities",
  "outlines",
  "memory",
  "drafts",
])

export interface StyleExemplarsDeps {
  loadStyleExemplars: (projectPath: string) => Promise<StyleExemplar[]>
}

export interface StyleExemplarReadItem extends StyleExemplar {
  truncated: boolean
  originalChars: number
}

export interface StyleExemplarsResult {
  projectPath: string
  total: number
  filteredTotal: number
  offset: number
  limit: number
  hasMore: boolean
  countsByMarkType: Record<StyleExemplarMarkType, number>
  defaultTopK: number
  maxCharsPerItem: number
  items: StyleExemplarReadItem[]
  meta: typeof READ_ONLY_META
}

function parseStyleMarkTypes(raw: unknown, toolName: string): StyleExemplarMarkType[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error(
      `${toolName} 的 markTypes 必须是非空数组（合法值：${VALID_STYLE_MARK_TYPES.join(", ")}）`,
    )
  }
  const dedup = new Set<StyleExemplarMarkType>()
  for (const item of raw) {
    if (typeof item !== "string" || !VALID_STYLE_MARK_TYPE_SET.has(item)) {
      throw new Error(
        `${toolName} 的 markTypes 包含非法值：${String(item)}（合法值：${VALID_STYLE_MARK_TYPES.join(", ")}）`,
      )
    }
    dedup.add(item as StyleExemplarMarkType)
  }
  return [...dedup]
}

function filterStyleExemplars(
  all: StyleExemplar[],
  markTypes: StyleExemplarMarkType[] | undefined,
  category: string | undefined,
  chapterId: string | undefined,
): StyleExemplar[] {
  const categoryLower = category?.toLowerCase()
  const categoryIsMarkType =
    categoryLower !== undefined && VALID_STYLE_MARK_TYPE_SET.has(categoryLower)
  const chapterIdLower = chapterId?.toLowerCase()

  return all.filter((ex) => {
    if (markTypes && !markTypes.includes(ex.markType)) return false
    if (categoryLower !== undefined) {
      if (categoryIsMarkType) {
        if (ex.markType !== categoryLower) return false
      } else {
        const noteLower = (ex.note ?? "").toLowerCase()
        if (!noteLower.includes(categoryLower) && !ex.markType.toLowerCase().includes(categoryLower)) {
          return false
        }
      }
    }
    if (chapterIdLower !== undefined) {
      if ((ex.chapterId ?? "").toLowerCase() !== chapterIdLower) return false
    }
    return true
  })
}

function restoreRankedStyleTexts(filtered: StyleExemplar[], topK: number): StyleExemplar[] {
  // pickTopKExemplars 会为 contextPack token 预算把 text 硬截断到 STYLE_EXEMPLAR_TEXT_MAX_CHARS(2000)；
  // 先按 exemplarId 建立原始未截断条目列表，待多样性筛选后再还原原文，最后统一按 maxCharsPerItem 截断一次，
  // 保证 originalChars / truncated 诚实反映原文且支持 maxCharsPerItem > 2000。
  const originalsById = new Map<string, StyleExemplar[]>()
  for (const ex of filtered) {
    const bucket = originalsById.get(ex.exemplarId)
    if (bucket) {
      bucket.push(ex)
    } else {
      originalsById.set(ex.exemplarId, [ex])
    }
  }
  return pickTopKExemplars(filtered, topK).map((picked) => {
    const bucket = originalsById.get(picked.exemplarId)
    if (!bucket || bucket.length === 0) return picked
    const matchIdx = bucket.findIndex(
      (orig) =>
        orig.chapterId === picked.chapterId
        && orig.markType === picked.markType
        && orig.note === picked.note
        && orig.createdAt === picked.createdAt
        && (orig.text.length > STYLE_EXEMPLAR_TEXT_MAX_CHARS
          ? orig.text.slice(0, STYLE_EXEMPLAR_TEXT_MAX_CHARS)
          : orig.text) === picked.text,
    )
    const restored = matchIdx >= 0 ? bucket.splice(matchIdx, 1)[0]! : bucket.shift()!
    return {
      ...picked,
      text: restored.text,
    }
  })
}

export async function runStyleExemplars(
  projectPath: string,
  params: Record<string, unknown> = {},
  depsOverrides?: Partial<StyleExemplarsDeps>,
): Promise<StyleExemplarsResult> {
  const toolName = "style.exemplars"
  assertProjectPath(projectPath, toolName)
  assertObjectParams(params, STYLE_EXEMPLARS_KEYS, toolName)

  const markTypes = parseStyleMarkTypes(params.markTypes, toolName)
  const category = readOptionalNonEmptyString(params, "category", toolName, 128)
  const chapterId = readOptionalNonEmptyString(params, "chapterId", toolName, 128)
  const topK = readOptionalIntInRange(params, "topK", 1, STYLE_EXEMPLARS_MAX_TOP_K, toolName)
  const maxCharsPerItem =
    readOptionalIntInRange(
      params,
      "maxCharsPerItem",
      STYLE_EXEMPLARS_MIN_CHARS_PER_ITEM,
      STYLE_EXEMPLARS_MAX_CHARS_PER_ITEM,
      toolName,
    )
    ?? STYLE_EXEMPLAR_TEXT_MAX_CHARS
  const offset = readOptionalIntInRange(params, "offset", 0, ATOMIC_READ_MAX_OFFSET, toolName) ?? 0
  const limit = readOptionalIntInRange(params, "limit", 1, MAX_PAGE_LIMIT, toolName) ?? DEFAULT_PAGE_LIMIT

  const loadFn = depsOverrides?.loadStyleExemplars ?? loadStyleExemplars
  let all: StyleExemplar[]
  try {
    all = await loadFn(projectPath)
  } catch {
    // 严格脱敏：不泄露损坏 JSON 原文或本地文件路径
    throw new Error("style exemplars file is corrupt")
  }

  const countsByMarkType: Record<StyleExemplarMarkType, number> = {
    style: 0,
    voice: 0,
    pacing: 0,
    thrill: 0,
    pull: 0,
    consistency: 0,
  }
  for (const ex of all) {
    if (ex.markType in countsByMarkType) {
      countsByMarkType[ex.markType] += 1
    }
  }

  const filtered = filterStyleExemplars(all, markTypes, category, chapterId)
  const createdAtTs = (ex: StyleExemplar): number => {
    const t = Date.parse(ex.createdAt)
    return Number.isFinite(t) ? t : 0
  }
  const ranked = topK !== undefined
    ? restoreRankedStyleTexts(filtered, topK)
    : [...filtered].sort((a, b) => createdAtTs(b) - createdAtTs(a))

  const paged = ranked.slice(offset, offset + limit)
  const items: StyleExemplarReadItem[] = paged.map((ex) => {
    const originalChars = ex.text.length
    const truncated = originalChars > maxCharsPerItem
    return {
      ...ex,
      text: truncated ? ex.text.slice(0, maxCharsPerItem) : ex.text,
      truncated,
      originalChars,
    }
  })

  return {
    projectPath,
    total: all.length,
    filteredTotal: ranked.length,
    offset,
    limit,
    hasMore: offset + paged.length < ranked.length,
    countsByMarkType,
    defaultTopK: STYLE_EXEMPLARS_TOP_K,
    maxCharsPerItem,
    items,
    meta: READ_ONLY_META,
  }
}

export type ChapterSearchScope = "chapters" | "all" | "entities" | "outlines" | "memory" | "drafts"

export interface ChapterSearchDeps {
  searchWiki: (
    projectPath: string,
    query: string,
    options?: { includeVector?: boolean; rerank?: boolean; topK?: number },
  ) => Promise<SearchResult[]>
  listChapters: (projectPath: string) => Promise<Array<{ name: string; path: string }>>
  listDrafts: (projectPath: string) => Promise<ChapterDraft[]>
  readFileText: (path: string) => Promise<string>
}

export interface ChapterSearchHit {
  sourceKind: "chapter" | "entity" | "outline" | "memory" | "draft" | "wiki"
  path: string
  title: string
  chapterNumber: number | null
  draftId?: string
  score: number
  titleMatch: boolean
  snippet: string
}

export interface ChapterSearchResult {
  projectPath: string
  query: string
  scope: ChapterSearchScope
  chapterStart: number | null
  chapterEnd: number | null
  contextChars: number
  totalMatched: number
  limit: number
  truncated: boolean
  results: ChapterSearchHit[]
  meta: {
    readOnly: true
    llmCalls: 0
    diskWrites: 0
    networkUsed: false
  }
}

function classifyPathKind(rawPath: string): ChapterSearchHit["sourceKind"] {
  const norm = normalizePath(rawPath).toLowerCase()
  if (norm.includes("/.qm-drafts/")) return "draft"
  if (norm.includes("/wiki/chapters/") || norm.includes("/qm/chapters/")) return "chapter"
  if (norm.includes("/wiki/entities/") || norm.includes("/qm/entities/")) return "entity"
  if (norm.includes("/wiki/outlines/") || norm.includes("/qm/outlines/")) return "outline"
  if (norm.includes("/wiki/memory/") || norm.includes("/qm/memory/")) return "memory"
  return "wiki"
}

function extractChapterNumberFromNameOrPath(rawPath: string, rawName?: string): number | null {
  const stem = rawName ? rawName.replace(/\.md$/i, "") : getFileStem(rawPath)
  const ordinal = parseChapterOrdinal(stem)
  if (ordinal !== null && Number.isSafeInteger(ordinal) && ordinal > 0) return ordinal
  const fromDraft = readDraftChapterNumber(stem)
  if (fromDraft !== undefined) return fromDraft
  const digits = /(\d+)/.exec(stem)
  if (!digits) return null
  const num = Number(digits[1])
  return Number.isSafeInteger(num) && num > 0 ? num : null
}

function buildContextSnippet(text: string, query: string, tokens: readonly string[], contextChars: number): string {
  const flat = text.replace(/\r?\n/g, " ")
  const lower = flat.toLowerCase()
  const needle = query.trim().toLowerCase()
  let idx = needle ? lower.indexOf(needle) : -1
  let anchorLen = needle.length
  if (idx === -1) {
    for (const token of tokens) {
      const tIdx = lower.indexOf(token)
      if (tIdx !== -1) {
        idx = tIdx
        anchorLen = token.length
        break
      }
    }
  }
  const maxTotal = contextChars * 2 + Math.max(anchorLen, 1)
  if (idx === -1) {
    return flat.length > maxTotal ? `${flat.slice(0, maxTotal)}...` : flat
  }
  const start = Math.max(0, idx - contextChars)
  const end = Math.min(flat.length, idx + anchorLen + contextChars)
  let snippet = flat.slice(start, end)
  if (start > 0) snippet = `...${snippet}`
  if (end < flat.length) snippet = `${snippet}...`
  return snippet
}

function scoreLocalText(
  title: string,
  content: string,
  query: string,
  tokens: readonly string[],
): { score: number; titleMatch: boolean } {
  const phrase = query.trim().toLowerCase()
  const titleLower = title.toLowerCase()
  const contentLower = content.toLowerCase()

  const titleHasPhrase = phrase.length > 0 && titleLower.includes(phrase)
  let contentPhraseHits = 0
  if (phrase.length > 0) {
    let pos = 0
    while (contentPhraseHits < 10) {
      const idx = contentLower.indexOf(phrase, pos)
      if (idx === -1) break
      contentPhraseHits += 1
      pos = idx + phrase.length
    }
  }

  let titleTokens = 0
  let contentTokens = 0
  for (const token of tokens) {
    if (titleLower.includes(token)) titleTokens += 1
    if (contentLower.includes(token)) contentTokens += 1
  }

  const score =
    (titleHasPhrase ? 50 : 0)
    + contentPhraseHits * 20
    + titleTokens * 5
    + contentTokens
  return { score, titleMatch: titleHasPhrase || titleTokens > 0 }
}

function inChapterRange(
  chapterNumber: number | null,
  chapterStart?: number,
  chapterEnd?: number,
): boolean {
  if (chapterStart === undefined && chapterEnd === undefined) return true
  if (chapterNumber === null) return false
  if (chapterStart !== undefined && chapterNumber < chapterStart) return false
  if (chapterEnd !== undefined && chapterNumber > chapterEnd) return false
  return true
}

function extractTitleFromMarkdown(content: string, fallbackName: string): string {
  const { frontmatter } = parseFrontmatter(content)
  const fmTitle = typeof frontmatter?.title === "string" ? frontmatter.title.trim() : ""
  if (fmTitle) return fmTitle
  const heading = /^#\s+(.+)$/m.exec(content)?.[1]?.trim()
  if (heading) return heading
  return fallbackName.replace(/\.md$/i, "")
}

async function searchDraftChapterHits(
  projectPath: string,
  root: string,
  query: string,
  tokens: readonly string[],
  chapterStart: number | undefined,
  chapterEnd: number | undefined,
  contextChars: number,
  deps: ChapterSearchDeps,
): Promise<ChapterSearchHit[]> {
  const drafts = await deps.listDrafts(projectPath)
  const hits: ChapterSearchHit[] = []
  for (const draft of drafts) {
    const chapterNumber = readDraftChapterNumber(draft.chapterName) ?? null
    if (!inChapterRange(chapterNumber, chapterStart, chapterEnd)) continue
    const { score, titleMatch } = scoreLocalText(draft.chapterName, draft.content, query, tokens)
    if (score <= 0) continue
    hits.push({
      sourceKind: "draft",
      path: `${root}/.qm-drafts/${draft.id}.md`,
      title: draft.chapterName,
      chapterNumber,
      draftId: draft.id,
      score,
      titleMatch,
      snippet: buildContextSnippet(draft.content, query, tokens, contextChars),
    })
  }
  return hits.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path))
}

const LOCAL_CHAPTER_READ_CONCURRENCY = 16

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return []
  const results = new Array<R>(items.length)
  let nextIndex = 0
  const workerCount = Math.min(Math.max(1, concurrency), items.length)
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < items.length) {
        const index = nextIndex
        nextIndex += 1
        results[index] = await worker(items[index]!)
      }
    }),
  )
  return results
}

async function mergeLocalChapterHits(
  chapters: ReadonlyArray<{ name: string; path: string }>,
  query: string,
  tokens: readonly string[],
  chapterStart: number | undefined,
  chapterEnd: number | undefined,
  contextChars: number,
  deps: ChapterSearchDeps,
  hitsByPath: Map<string, ChapterSearchHit>,
  skipUnmatchedWikiChapters: boolean,
): Promise<void> {
  // scope === "chapters" 时以本地章节文件扫描补全，避免 searchWiki 的全库 topK 截断导致指定章号范围漏召回，
  // 并在应用 limit 前按 chapterStart..=chapterEnd 与 contextChars 精确裁剪。
  const scopedChapters = chapters
    .filter((ch) => !isDraftChapterFile(ch.name))
    .map((ch) => ({
      ...ch,
      normPath: normalizePath(ch.path),
      chapterNumber: extractChapterNumberFromNameOrPath(ch.path, ch.name),
    }))
    .filter((ch) => inChapterRange(ch.chapterNumber, chapterStart, chapterEnd))
    .slice(0, MAX_LOCAL_CHAPTER_SCAN)

  const chaptersToRead = skipUnmatchedWikiChapters
    ? scopedChapters.filter((ch) => {
        const lower = ch.normPath.toLowerCase()
        return (
          hitsByPath.has(ch.normPath)
          || (!lower.includes("/wiki/chapters/") && !lower.includes("/qm/chapters/"))
        )
      })
    : scopedChapters

  const reads = await mapWithConcurrency(
    chaptersToRead,
    LOCAL_CHAPTER_READ_CONCURRENCY,
    async (ch) => {
      try {
        const content = await deps.readFileText(ch.path)
        return { ch, content }
      } catch (err) {
        logger.warn("mcp:chapter.search", "readFileText skipped unreadable chapter", {
          path: ch.path,
          error: toErrorMessage(err),
        })
        return null
      }
    },
  )

  for (const item of reads) {
    if (!item) continue
    const { ch, content } = item
    const title = extractTitleFromMarkdown(content, ch.name)
    const { score, titleMatch } = scoreLocalText(title, content, query, tokens)
    const existing = hitsByPath.get(ch.normPath)
    if (score <= 0 && !existing) continue
    const snippet = buildContextSnippet(content, query, tokens, contextChars)
    if (existing) {
      existing.snippet = snippet
      existing.chapterNumber = ch.chapterNumber
      existing.title = title || existing.title
      if (score > existing.score) existing.score = score
      existing.titleMatch = existing.titleMatch || titleMatch
    } else {
      hitsByPath.set(ch.normPath, {
        sourceKind: "chapter",
        path: ch.normPath,
        title,
        chapterNumber: ch.chapterNumber,
        score,
        titleMatch,
        snippet,
      })
    }
  }
}

async function searchWikiChapterHits(
  projectPath: string,
  query: string,
  tokens: readonly string[],
  scope: ChapterSearchScope,
  chapterStart: number | undefined,
  chapterEnd: number | undefined,
  limit: number,
  contextChars: number,
  deps: ChapterSearchDeps,
  hasCustomSearchWiki: boolean,
): Promise<ChapterSearchHit[]> {
  // 严格零出网：强制 includeVector: false, rerank: false。
  const wikiTopK = Math.max(limit * 4, 100)
  let wikiFailed = false
  const wikiPromise = deps
    .searchWiki(projectPath, query, { includeVector: false, rerank: false, topK: wikiTopK })
    .catch((err) => {
      wikiFailed = true
      logger.warn("mcp:chapter.search", "searchWiki fallback to empty", {
        error: toErrorMessage(err),
      })
      return [] as SearchResult[]
    })
  const chaptersPromise = scope === "chapters"
    ? deps.listChapters(projectPath).catch((err) => {
        logger.warn("mcp:chapter.search", "listChapters fallback to empty", {
          error: toErrorMessage(err),
        })
        return [] as Array<{ name: string; path: string }>
      })
    : Promise.resolve([] as Array<{ name: string; path: string }>)

  const [wikiResults, chapters] = await Promise.all([wikiPromise, chaptersPromise])

  const hitsByPath = new Map<string, ChapterSearchHit>()
  for (const result of wikiResults) {
    const normPath = normalizePath(result.path)
    const kind = classifyPathKind(normPath)
    if (scope === "chapters" && kind !== "chapter") continue
    if (scope === "entities" && kind !== "entity") continue
    if (scope === "outlines" && kind !== "outline") continue
    if (scope === "memory" && kind !== "memory") continue

    const chapterNumber = kind === "chapter" ? extractChapterNumberFromNameOrPath(normPath) : null
    if (kind === "chapter" && !inChapterRange(chapterNumber, chapterStart, chapterEnd)) continue
    if (scope === "chapters" && !inChapterRange(chapterNumber, chapterStart, chapterEnd)) continue

    hitsByPath.set(normPath, {
      sourceKind: kind,
      path: normPath,
      title: result.title,
      chapterNumber,
      score: result.score,
      titleMatch: result.titleMatch,
      snippet: buildContextSnippet(result.snippet, query, tokens, contextChars),
    })
  }

  if (scope === "chapters") {
    const skipUnmatchedWikiChapters =
      !hasCustomSearchWiki
      && !wikiFailed
      && chapterStart === undefined
      && chapterEnd === undefined
      && wikiResults.length < wikiTopK
    await mergeLocalChapterHits(
      chapters,
      query,
      tokens,
      chapterStart,
      chapterEnd,
      contextChars,
      deps,
      hitsByPath,
      skipUnmatchedWikiChapters,
    )
  }

  return [...hitsByPath.values()].sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    return a.path.localeCompare(b.path)
  })
}

export async function runChapterSearch(
  projectPath: string,
  params: Record<string, unknown> = {},
  depsOverrides?: Partial<ChapterSearchDeps>,
): Promise<ChapterSearchResult> {
  const toolName = "chapter.search"
  const root = assertProjectPath(projectPath, toolName)
  assertObjectParams(params, CHAPTER_SEARCH_KEYS, toolName)

  const query = readOptionalNonEmptyString(params, "query", toolName, MAX_QUERY_CHARS)
  if (!query) {
    throw new Error(`${toolName} 需要非空字符串参数 query`)
  }

  let scope: ChapterSearchScope = "chapters"
  if (params.scope !== undefined) {
    if (typeof params.scope !== "string" || !CHAPTER_SEARCH_SCOPES.has(params.scope)) {
      throw new Error(
        `${toolName} 的 scope 非法：${String(params.scope)}（合法值：chapters, all, entities, outlines, memory, drafts）`,
      )
    }
    scope = params.scope as ChapterSearchScope
  }

  const chapterStart = readOptionalIntInRange(params, "chapterStart", 1, ATOMIC_READ_MAX_CHAPTER, toolName)
  const chapterEnd = readOptionalIntInRange(params, "chapterEnd", 1, ATOMIC_READ_MAX_CHAPTER, toolName)
  if (chapterStart !== undefined && chapterEnd !== undefined && chapterStart > chapterEnd) {
    throw new Error(
      `${toolName} 参数冲突：chapterStart（${chapterStart}）不得大于 chapterEnd（${chapterEnd}）`,
    )
  }

  const limit =
    readOptionalIntInRange(params, "limit", 1, MAX_SEARCH_LIMIT, toolName) ?? DEFAULT_SEARCH_LIMIT
  const contextChars =
    readOptionalIntInRange(params, "contextChars", MIN_CONTEXT_CHARS, MAX_CONTEXT_CHARS, toolName)
    ?? DEFAULT_CONTEXT_CHARS

  const hasCustomSearchWiki = depsOverrides?.searchWiki !== undefined
  const wikiScopeOpt =
    scope === "chapters"
      ? { scope: "chapters" as const }
      : scope === "entities"
        ? { pathPrefix: "wiki/entities/" }
        : scope === "outlines"
          ? { pathPrefix: "wiki/outlines/" }
          : scope === "memory"
            ? { pathPrefix: "wiki/memory/" }
            : undefined

  const deps: ChapterSearchDeps = {
    searchWiki: (pp, q, opts) =>
      searchWiki(pp, q, wikiScopeOpt ? { ...opts, ...wikiScopeOpt } : opts),
    listChapters: (pp) => listScopeFiles(pp, "chapters"),
    listDrafts: (pp) => listChapterDrafts(pp),
    readFileText: readWikiFileCached,
    ...depsOverrides,
  }

  const rawTokens = tokenizeQuery(query)
  const tokens = rawTokens.length > 0 ? rawTokens : [query.toLowerCase()]
  const hits = scope === "drafts"
    ? await searchDraftChapterHits(
        projectPath,
        root,
        query,
        tokens,
        chapterStart,
        chapterEnd,
        contextChars,
        deps,
      )
    : await searchWikiChapterHits(
        projectPath,
        query,
        tokens,
        scope,
        chapterStart,
        chapterEnd,
        limit,
        contextChars,
        deps,
        hasCustomSearchWiki,
      )

  const sliced = hits.slice(0, limit)
  return {
    projectPath,
    query,
    scope,
    chapterStart: chapterStart ?? null,
    chapterEnd: chapterEnd ?? null,
    contextChars,
    totalMatched: hits.length,
    limit,
    truncated: hits.length > limit,
    results: sliced,
    meta: {
      readOnly: true,
      llmCalls: 0,
      diskWrites: 0,
      networkUsed: false,
    },
  }
}
