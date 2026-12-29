/**
 * 具体数据源实现
 * 将原有的数据获取函数重构为数据源对象
 */

import yaml from "js-yaml"
import { listDirectory, readFile } from "@/commands/fs"
import { searchWiki, type SearchWikiOptions } from "@/lib/search"
import { parseFrontmatter } from "@/lib/frontmatter"
import { normalizePath } from "@/lib/path-utils"
import { DEFAULT_NOVEL_CONFIG } from "@/lib/novel-config-defaults"
import { logger, toErrorMessage } from "@/lib/utils"
import { parseChapterMeta } from "../chapter/chapter-meta"
import { extractChapterNumber, flattenMdFiles } from "../chapter/chapter-utils"
import { listSnapshots, loadSnapshot, type ChapterSnapshot } from "../chapter/chapter-ingest"
import { loadChapterSummaries, chapterSummariesToContextText } from "../chapter/chapter-summaries"
import { loadRevisionFeedbackForContext, createEmptyRevisionFeedback, type NovelRevisionFeedback } from "../review/revision-feedback"
import { readCognitionStatesText, readChapterSceneBeatsText } from "./context-derived-stores"
import { getChapterVolumes } from "../planning/volume"
import { readSoulDoc } from "../tools/soul-doc"
import { buildWritingStyleContext, buildWritingStyleVoiceGuide } from "../skills/writing-style-store"
import type { DataSource, ContextLoadContext } from "./context-data-source"
import {
  detectBindingStaleness,
  loadBinding,
  loadBranchCanonBindings,
} from "../story-simulation/framework-binding"
import { loadFrameworks } from "../story-simulation/framework-store"

// ISS-20260709-031: 单向依赖 —— 直接引用各 helper 定义源模块，零运行时回引 context-engine。
import { readOutlineContent, readChapterOutlineContent } from "./context-engine-outline"
import { searchRelevantContentUnified, searchGraphRelevantContent } from "./context-retrieval"
import { selectLookbackChapterNumbers, joinNonEmpty } from "./context-task-brief-builders"
import { tieredSlice } from "./context-engine-gaps"
import {
  getBuildReadCache,
  runWithConcurrency,
  searchWikiViaFtsOrFallback,
  type BuildReadCache,
  type WikiSearchHitLite,
} from "./context-engine-temporal"
import { loadOutlineModel } from "../planning/outline-model-store"
import { formatSegmentSummariesForContext, hasVolumeOrArcSummaryKeys, loadSegmentSummaries } from "./segment-summary"
import type { CharacterState, CharacterStateStore } from "../character/character-state"

const FALLBACK_CHARACTER_STATES_MAX_CHARS = 3000
const CHAPTER_IO_CONCURRENCY = 16

const RECENT_CHAPTER_CONTENT_MAX_CHARS = 6000
const RECENT_CHAPTER_CONTENT_HEAD_CHARS = 2200
const RECENT_CHAPTER_CONTENT_TAIL_CHARS = 3200
/** Tail chars used as previousChapterEnding when only draft.md is available (no snapshot/wiki). */
const DRAFT_ENDING_TAIL_CHARS = 1200
/** Head chars used as a fact-style pseudo-summary when snapshots are missing. */
const DRAFT_SUMMARY_HEAD_CHARS = 400

function selectRecentChapterNumbersForContent(chapterNumber: number | undefined, count: number): number[] {
  if (!chapterNumber || chapterNumber <= 1) return []
  const start = Math.max(1, chapterNumber - Math.max(1, count))
  const numbers: number[] = []
  for (let current = start; current < chapterNumber; current += 1) {
    numbers.push(current)
  }
  return numbers
}

function stripFrontmatterBody(content: string): string {
  return parseFrontmatter(content).body.trim()
}

type FormalChapterRead =
  | { chapterNumber: number | null; content: string }
  | { chapterNumber: number | null; error: unknown }

async function readFormalChapterContents(
  projectPath: string,
  chapterNumbers: number[],
  readCache?: BuildReadCache,
): Promise<{ contents: Map<number, string>; errors: unknown[] }> {
  const contents = new Map<number, string>()
  const errors: unknown[] = []
  const targets = new Set<number>()
  for (const chapterNumber of chapterNumbers) {
    if (Number.isSafeInteger(chapterNumber) && chapterNumber > 0) targets.add(chapterNumber)
    else errors.push(new Error(`Invalid chapter number: ${chapterNumber}`))
  }
  if (targets.size === 0) return { contents, errors }

  const pp = normalizePath(projectPath).replace(/\/+$/, "")
  const qmRoot = `${pp}/QM/chapters`
  const wikiRoot = `${pp}/wiki/chapters`
  const listDir = readCache ? readCache.listDirectory : listDirectory
  const readFn = readCache ? readCache.readFile : readFile
  let chapterRoot = qmRoot
  let files: ReturnType<typeof flattenMdFiles> = []
  try {
    files = flattenMdFiles(await listDir(qmRoot))
  } catch (qmErr) {
    logger.info("ContextDataSources", "QM/chapters unavailable, falling back to wiki/chapters", { error: toErrorMessage(qmErr) })
    chapterRoot = wikiRoot
    try { files = flattenMdFiles(await listDir(wikiRoot)) } catch (error) { errors.push(error); return { contents, errors } }
  }
  if (chapterRoot === qmRoot && files.length === 0) {
    try { const wf = flattenMdFiles(await listDir(wikiRoot)); if (wf.length > 0) { chapterRoot = wikiRoot; files = wf } } catch (err) { logger.info("ContextDataSources", "wiki/chapters fallback unavailable", { error: toErrorMessage(err) }) }
  }
  const candidates = files
    .map((file) => ({ ...file, byName: extractChapterNumber(file.name.replace(/\.md$/, "")) }))
    .filter((file) => file.byName === null || targets.has(file.byName))
  const isUnderChapterRoot = (p: string): boolean => p.startsWith(`${qmRoot}/`) || p.startsWith(`${wikiRoot}/`)
  const parseCandidate = (file: (typeof candidates)[number]): Promise<FormalChapterRead> => {
    const cacheKey = `${chapterRoot}|${normalizePath(file.path)}|${file.byName ?? ""}`
    const cached = readCache?.formalChapterCache.get(cacheKey) as Promise<FormalChapterRead> | undefined
    if (cached) return cached
    const run = (async (): Promise<FormalChapterRead> => {
      try {
        const path = normalizePath(file.path)
        if (!isUnderChapterRoot(path) || path.split("/").some((part) => part === "." || part === "..")
          || path.slice(path.lastIndexOf("/") + 1) !== file.name) {
          throw new Error(`Invalid chapter path: ${file.path}`)
        }
        const content = await readFn(file.path)
        const parsed = parseFrontmatter(content)
        const frontmatter = parsed.frontmatter
        if (!frontmatter && parsed.rawBlock) {
          const lines = parsed.rawBlock.split(/\r?\n/)
          const closingFence = lines.map((line) => line.trim()).lastIndexOf("---")
          yaml.load(lines.slice(1, closingFence).join("\n"), { schema: yaml.JSON_SCHEMA })
        }
        const hasChapterNumber = Object.prototype.hasOwnProperty.call(frontmatter ?? {}, "chapter_number")
        const meta = hasChapterNumber ? parseChapterMeta(frontmatter ?? {}) : null
        if (hasChapterNumber && (!meta || !Number.isSafeInteger(meta.chapterNumber) || meta.chapterNumber <= 0)) {
          throw new Error(`Invalid chapter identity: ${file.path}`)
        }
        if (file.byName !== null && (!Number.isSafeInteger(file.byName) || file.byName <= 0
          || (meta && meta.chapterNumber !== file.byName))) {
          throw new Error(`Conflicting chapter identity: ${file.path}`)
        }
        return { chapterNumber: file.byName ?? meta?.chapterNumber ?? null, content }
      } catch (error) {
        return { chapterNumber: file.byName, error }
      }
    })()
    readCache?.formalChapterCache.set(cacheKey, run)
    return run
  }
  const reads = await runWithConcurrency(candidates, CHAPTER_IO_CONCURRENCY, parseCandidate)

  const failedChapters = new Set<number>()
  for (const result of reads) {
    if ("error" in result) {
      errors.push(result.error)
      // 无数字名候选的失败无法定位章号，保留其他已验正文但必须留下总 gap。
      if (result.chapterNumber !== null) failedChapters.add(result.chapterNumber)
      continue
    }
    if (result.chapterNumber === null || !targets.has(result.chapterNumber)) continue
    if (contents.has(result.chapterNumber)) {
      failedChapters.add(result.chapterNumber)
      errors.push(new Error(`Ambiguous chapter number: ${result.chapterNumber}`))
    } else {
      contents.set(result.chapterNumber, result.content)
    }
  }
  for (const chapterNumber of failedChapters) contents.delete(chapterNumber)
  return { contents, errors }
}

function excerptChapterContent(body: string): string {
  const normalized = body.trim()
  if (normalized.length <= RECENT_CHAPTER_CONTENT_MAX_CHARS) return normalized
  const head = normalized.slice(0, RECENT_CHAPTER_CONTENT_HEAD_CHARS).trimEnd()
  const tail = normalized.slice(-RECENT_CHAPTER_CONTENT_TAIL_CHARS).trimStart()
  return `${head}\n\n[章节正文中段已按上下文预算省略]\n\n${tail}`
}

/**
 * Draft-first prior-pack fallback (knowhow tip-20260808-6a2d3059f753c4a8):
 * mid-chapter Track A review must not ship an empty previousChapterEnding /
 * recentSummaries / recentChapterContents when snapshots or wiki pages are
 * missing. Formal body lives at `.novel/chapters/{n}/draft.md`.
 */
function novelDraftPath(projectPath: string, chapterNumber: number): string {
  const pp = normalizePath(projectPath)
  return `${pp}/.novel/chapters/${chapterNumber}/draft.md`
}

async function readNovelDraftBody(
  projectPath: string,
  chapterNumber: number,
  readCache?: BuildReadCache,
): Promise<string> {
  const readFn = readCache ? readCache.readFile : readFile
  try {
    return stripFrontmatterBody(await readFn(novelDraftPath(projectPath, chapterNumber)))
  } catch (err) {
    logger.warn("ContextDataSources", "readNovelDraftBody fallback to empty", { chapterNumber, error: toErrorMessage(err) })
    return ""
  }
}

function draftEndingExcerpt(body: string): string {
  const lines = body.trim().split("\n")
  return lines.slice(-30).join("\n").slice(-DRAFT_ENDING_TAIL_CHARS)
}

function draftSummaryLine(chapterNumber: number, body: string): string {
  const head = body.trim().replace(/\s+/g, " ").slice(0, DRAFT_SUMMARY_HEAD_CHARS)
  return head ? `第${chapterNumber}章（draft 节选）：${head}`: ""
}

async function readWikiResultContents(
  results: ReadonlyArray<{ path: string }>,
  limit: number,
  sourceName: string,
  readCache?: BuildReadCache,
): Promise<string[]> {
  const readFn = readCache ? readCache.readFile : readFile
  return Promise.all(
    results.slice(0, limit).map((r) =>
      readFn(r.path).catch((err) => {
        logger.warn("ContextDataSources", `${sourceName} wiki read failed`, { path: r.path, error: toErrorMessage(err) })
        return ""
      }),
    ),
  )
}

/**
 * 大纲数据源
 */
export const outlineDataSource: DataSource<string> = {
  name: "outline",
  priority: 1,
  async load(context: ContextLoadContext): Promise<string> {
    return await readOutlineContent(context.projectPath, {
      chapterNumber: context.chapterNumber,
      session: context.buildSession,
    })
  },
}

/**
 * 章节大纲数据源
 */
export const chapterOutlineDataSource: DataSource<string> = {
  name: "chapterOutline",
  priority: 2,
  async load(context: ContextLoadContext): Promise<string> {
    if (!context.chapterNumber) return ""
    const [outlineText, beatsBlock] = await Promise.all([
      readChapterOutlineContent(context.projectPath, context.chapterNumber, context.buildSession),
      readChapterSceneBeatsText(context.projectPath, context.chapterNumber),
    ])
    if (!beatsBlock) return outlineText
    return joinNonEmpty([outlineText, beatsBlock], "\n\n")
  },
}

/**
 * 卷信息数据源
 */
export const volumeContextDataSource: DataSource<string> = {
  name: "volumeContext",
  priority: 3,
  async load(context: ContextLoadContext): Promise<string> {
    if (!context.chapterNumber) return ""
    try {
      const volumes = await getChapterVolumes(context.projectPath, context.chapterNumber)
      if (volumes.length === 0) return ""
      return volumes
        .map(v => {
          const parts = [`第${v.volumeNumber}卷：${v.title}`]
          if (v.summary) parts.push(`概要：${v.summary}`)
          if (v.chapterRangeStart !== undefined && v.chapterRangeEnd !== undefined) {
            parts.push(`章节范围：第${v.chapterRangeStart}章 - 第${v.chapterRangeEnd}章`)
          }
          return parts.join("\n")
        })
        .join("\n\n")
    } catch (err) {
      context.recordGap?.("volumeContext", "datasource_error")
      return ""
    }
  },
}

function selectFallbackSummaryCandidates<T extends { path: string }>(
  results: readonly T[],
  chapterNumber: number | undefined,
  windowLimit: number,
): T[] {
  if (!chapterNumber || windowLimit <= 0) {
    return results.slice(0, Math.max(0, windowLimit))
  }
  const numbered: Array<{ item: T; chapter: number }> = []
  const unnumbered: T[] = []
  for (const item of results) {
    const normalized = normalizePath(item.path)
    const baseName = normalized.slice(normalized.lastIndexOf("/") + 1).replace(/\.md$/i, "")
    const byName = extractChapterNumber(baseName)
    if (byName !== null && byName > 0) {
      if (byName < chapterNumber) {
        numbered.push({ item, chapter: byName })
      }
    } else {
      unnumbered.push(item)
    }
  }
  numbered.sort((a, b) => b.chapter - a.chapter)
  const cap = Math.max(windowLimit * 2, windowLimit + 2)
  return [...numbered.slice(0, cap).map((entry) => entry.item), ...unnumbered]
}

async function resolveSnapshotLookup(
  context: ContextLoadContext,
): Promise<{ snapshotNumbers: number[]; preloadedByNumber: Map<number, ChapterSnapshot> | null }> {
  if (context.getSharedValidSnapshots) {
    try {
      const shared = await context.getSharedValidSnapshots()
      if (shared.length > 0) {
        const preloadedByNumber = new Map<number, ChapterSnapshot>()
        const numbers: number[] = []
        for (const snap of shared) {
          preloadedByNumber.set(snap.chapterNumber, snap)
          numbers.push(snap.chapterNumber)
        }
        numbers.sort((a, b) => a - b)
        return { snapshotNumbers: numbers, preloadedByNumber }
      }
    } catch (err) {
      logger.warn("context-data-sources", "shared valid-snapshot loader failed", { error: toErrorMessage(err) })
    }
  }
  return {
    snapshotNumbers: await listSnapshots(context.projectPath),
    preloadedByNumber: null,
  }
}

/**
 * 快照上下文数据源
 */
export const snapshotDataSource: DataSource<{
  recentSummaries: string[]
  previousChapterEnding: string
  characterStates: string
  foreshadowingSignals: string[]
  timeline: string
  /**
   * P2-IMP-10 (M2): stateDelta additive 字段 — chapter_summaries 投影键控子表文本。
   * 由 chapterSummariesToContextText 渲染（近 N 章摘要 + 状态变更行）；空 store / 无快照
   * 降级路径缺失（undefined）→ 消费方不渲染该段（字节级不变）。
   */
  recentStateDeltas?: string
}> = {
  name: "snapshots",
  priority: 4,
  async load(context: ContextLoadContext) {
    const { projectPath, chapterNumber, config } = context
    const { snapshotNumbers, preloadedByNumber } = await resolveSnapshotLookup(context)

    if (snapshotNumbers.length === 0) {
      return {
        recentSummaries: [],
        previousChapterEnding: "",
        characterStates: "",
        foreshadowingSignals: [],
        timeline: "",
      }
    }

    const lookbackNumbers = chapterNumber
      ? selectLookbackChapterNumbers(chapterNumber, config.snapshotLookback)
      : [...snapshotNumbers].sort((a, b) => b - a).slice(0, config.snapshotLookback)

    const summaryNumbers = chapterNumber
      ? snapshotNumbers.filter((n) => n < chapterNumber).slice(-config.recentSummaryWindow)
      : snapshotNumbers.slice(-config.recentSummaryWindow)

    let snapshotByNumber: Map<number, ChapterSnapshot>
    if (preloadedByNumber) {
      snapshotByNumber = preloadedByNumber
    } else {
      const uniqueNumbers = Array.from(new Set([...lookbackNumbers, ...summaryNumbers]))
      const loadedSnapshots = await Promise.all(uniqueNumbers.map((n) => loadSnapshot(projectPath, n)))
      snapshotByNumber = new Map<number, ChapterSnapshot>()
      for (let i = 0; i < uniqueNumbers.length; i += 1) {
        const snap = loadedSnapshots[i]
        if (snap) snapshotByNumber.set(uniqueNumbers[i], snap)
      }
    }

    const validLookback = lookbackNumbers
      .map((n) => snapshotByNumber.get(n))
      .filter((snapshot): snapshot is ChapterSnapshot => Boolean(snapshot))
    const validSummarySnapshots = summaryNumbers
      .map((n) => snapshotByNumber.get(n))
      .filter((snapshot): snapshot is ChapterSnapshot => Boolean(snapshot))

    const previousSnapshot = validLookback[0]
    const recentSummaries = validSummarySnapshots.map((snapshot) => `第${snapshot.chapterNumber}章：${snapshot.summary}`)
    // P2-IMP-10 (M2): stateDelta additive — chapter_summaries 投影 store 渲染。
    // chapterSummariesToContextText 近 N 章键控子表（空 store → ''）；加载失败
    // 降级空 store（投影 fold_rebuildable，缺失不阻断主链）。窗口与
    // recentSummaryWindow 对齐（无效/缺省回退 DEFAULT_NOVEL_CONFIG.recentSummaryWindow；DEF-064）。
    const summariesStore = await loadChapterSummaries(projectPath).catch((err) => {
      logger.warn("ContextDataSources", "loadChapterSummaries fallback to null", {
        error: toErrorMessage(err),
      })
      return null
    })
    const summariesBeforeChapter = summariesStore && chapterNumber
      ? {
        ...summariesStore,
        entries: summariesStore.entries.filter((entry) => entry.chapter < chapterNumber),
      }
      : summariesStore
    const effectiveSummaryWindow =
      typeof config.recentSummaryWindow === "number" && Number.isFinite(config.recentSummaryWindow) && config.recentSummaryWindow > 0
        ? Math.floor(config.recentSummaryWindow)
        : DEFAULT_NOVEL_CONFIG.recentSummaryWindow
    const recentStateDeltas = summariesBeforeChapter
      ? chapterSummariesToContextText(summariesBeforeChapter, effectiveSummaryWindow)
      : ""
    const characterStates = joinNonEmpty(
      validLookback
        .flatMap((snapshot) => snapshot.characterStateChanges.map((change) => `第${snapshot.chapterNumber}章：${change}`)),
      "\n",
    )
    const foreshadowingSignals = validLookback.flatMap((snapshot) => snapshot.foreshadowingChanges)
    const timeline = joinNonEmpty(
      validLookback
        .flatMap((snapshot) => snapshot.timelineEvents.map((event) => `第${snapshot.chapterNumber}章：${event}`)),
      "\n",
    )

    return {
      recentSummaries,
      previousChapterEnding: previousSnapshot?.endingHook || "",
      characterStates,
      foreshadowingSignals,
      timeline,
      recentStateDeltas,
    }
  },
}

/**
 * 降级：近期章节摘要数据源
 */
export const recentChapterContentsDataSource: DataSource<string[]> = {
  name: "recentChapterContents",
  priority: 5,
  async load(context: ContextLoadContext): Promise<string[]> {
    const chapterNumbers = selectRecentChapterNumbersForContent(
      context.chapterNumber,
      context.config.recentSummaryWindow,
    )
    if (chapterNumbers.length === 0) return []

    const readCache = getBuildReadCache(context)
    const readFn = readCache ? readCache.readFile : readFile
    const { contents, errors } = await readFormalChapterContents(context.projectPath, chapterNumbers, readCache)
    const results = await runWithConcurrency(chapterNumbers, CHAPTER_IO_CONCURRENCY, async (chapterNumber) => {
      if (!Number.isSafeInteger(chapterNumber) || chapterNumber <= 0) return null
      const content = contents.get(chapterNumber)
      if (content !== undefined) {
        const body = stripFrontmatterBody(content)
        if (body) return `## 第${chapterNumber}章正文片段\n${excerptChapterContent(body)}`
      }
      try {
        const draftBody = stripFrontmatterBody(await readFn(novelDraftPath(context.projectPath, chapterNumber)))
        if (!draftBody) return null
        return `## 第${chapterNumber}章正文片段（draft）\n${excerptChapterContent(draftBody)}`
      } catch (error) {
        errors.push(error)
        return null
      }
    })
    if (errors.length > 0) context.recordGap?.("recentChapterContents", "datasource_error")
    return results.filter((r): r is string => r !== null)
  },
}

function buildSearchWikiDiOptions(context: ContextLoadContext): SearchWikiOptions | undefined {
  if (
    context.offlineMode === undefined
    && context.embeddingConfig === undefined
    && context.rerankConfig === undefined
    && context.llmConfig === undefined
  ) {
    return undefined
  }
  return {
    ...(context.offlineMode !== undefined ? { offlineMode: context.offlineMode } : {}),
    ...(context.embeddingConfig !== undefined ? { embeddingConfig: context.embeddingConfig } : {}),
    ...(context.rerankConfig !== undefined ? { rerankConfig: context.rerankConfig } : {}),
    ...(context.llmConfig !== undefined ? { llmConfig: context.llmConfig } : {}),
  }
}

function searchWikiForDataSource(
  context: ContextLoadContext,
  query: string,
  topK: number,
): Promise<ReadonlyArray<WikiSearchHitLite>> {
  const wikiOpts = buildSearchWikiDiOptions(context)
  return searchWikiViaFtsOrFallback(
    context.projectPath,
    query,
    topK,
    getBuildReadCache(context),
    () => (wikiOpts ? searchWiki(context.projectPath, query, wikiOpts) : searchWiki(context.projectPath, query)),
  )
}

export const fallbackRecentSummariesDataSource: DataSource<string[]> = {
  name: "fallbackRecentSummaries",
  priority: 5,
  shouldLoad(loaded) {
    const snapshots = loaded.snapshots as { recentSummaries?: unknown } | undefined
    return !Array.isArray(snapshots?.recentSummaries) || snapshots.recentSummaries.length === 0
  },
  async load(context: ContextLoadContext): Promise<string[]> {
    const summaries: string[] = []
    try {
      const topK = Math.max(50, (context.config.recentSummaryWindow || 5) * 4)
      const results = await searchWikiForDataSource(context, "type:chapter", topK)
      let itemLoadFailed = false
      const readCache = getBuildReadCache(context)
      const readFn = readCache ? readCache.readFile : readFile
      const candidates = selectFallbackSummaryCandidates(
        results,
        context.chapterNumber,
        context.config.recentSummaryWindow,
      )
      const fetched = await runWithConcurrency(candidates, CHAPTER_IO_CONCURRENCY, async (r) => {
        try {
          const content = await readFn(r.path)
          const parsed = parseFrontmatter(content)
          const fm = parsed.frontmatter as Record<string, unknown> | null
          const meta = fm ? parseChapterMeta(fm) : null
          if (meta && (!context.chapterNumber || meta.chapterNumber < context.chapterNumber)) {
            const body = parsed.body.trim()
            return { chapter: meta.chapterNumber, text: `第${meta.chapterNumber}章 (${meta.status}): ${body.slice(0, 800)}` }
          }
          return null
        } catch (err) {
          logger.warn("ContextDataSources", "fallbackRecentSummaries item read failed", {
            path: r.path,
            error: toErrorMessage(err),
          })
          itemLoadFailed = true
          return null
        }
      })
      if (itemLoadFailed) context.recordGap?.("fallbackRecentSummaries", "datasource_error")
      const eligible = fetched.filter((s): s is { chapter: number; text: string } => s !== null)
      // 指定目标章时，先过滤历史章，再截取最近 N 章并按章号升序渲染。
      const selected = context.chapterNumber
        ? eligible.sort((a, b) => b.chapter - a.chapter).slice(0, context.config.recentSummaryWindow).reverse()
        : eligible
      for (const s of selected) summaries.push(s.text)
    } catch (err) {
      context.recordGap?.("fallbackRecentSummaries", "datasource_error")
    }
    // Draft-first prior pack: if wiki chapter pages are empty, synthesize
    // short summaries from previous draft.md bodies so mid-chapter Track A
    // review is not empty (knowhow tip-20260808-6a2d3059f753c4a8).
    if (summaries.length === 0 && context.chapterNumber && context.chapterNumber > 1) {
      const effectiveSummaryWindow =
        typeof context.config.recentSummaryWindow === "number" &&
        Number.isFinite(context.config.recentSummaryWindow) &&
        context.config.recentSummaryWindow > 0
          ? Math.floor(context.config.recentSummaryWindow)
          : DEFAULT_NOVEL_CONFIG.recentSummaryWindow
      const nums = selectRecentChapterNumbersForContent(
        context.chapterNumber,
        Math.min(2, effectiveSummaryWindow),
      )
      const readCache = getBuildReadCache(context)
      const draftSummaries = await Promise.all(
        nums.map(async (n) => {
          const body = await readNovelDraftBody(context.projectPath, n, readCache)
          return body ? draftSummaryLine(n, body) : ""
        }),
      )
      for (const s of draftSummaries) {
        if (s) summaries.push(s)
      }
    }
    return summaries
  },
}

export const fallbackPreviousEndingDataSource: DataSource<string> = {
  name: "fallbackPreviousEnding",
  priority: 6,
  shouldLoad(loaded) {
    const snapshots = loaded.snapshots as { previousChapterEnding?: unknown } | undefined
    return typeof snapshots?.previousChapterEnding !== "string" || snapshots.previousChapterEnding.length === 0
  },
  async load(context: ContextLoadContext): Promise<string> {
    if (!context.chapterNumber || context.chapterNumber <= 1) return ""
    const chapterNumber = context.chapterNumber - 1
    const readCache = getBuildReadCache(context)
    const readFn = readCache ? readCache.readFile : readFile
    const { contents, errors } = await readFormalChapterContents(context.projectPath, [chapterNumber], readCache)
    const content = contents.get(chapterNumber)
    let ending = ""
    if (content !== undefined) {
      const body = stripFrontmatterBody(content)
      const lines = body.split("\n")
      ending = lines.slice(-30).join("\n").slice(-DRAFT_ENDING_TAIL_CHARS)
    }
    if (!ending && Number.isSafeInteger(chapterNumber) && chapterNumber > 0) {
      try {
        const draftBody = stripFrontmatterBody(await readFn(novelDraftPath(context.projectPath, chapterNumber)))
        if (draftBody) ending = draftEndingExcerpt(draftBody)
      } catch (error) {
        errors.push(error)
      }
    }
    if (errors.length > 0) context.recordGap?.("fallbackPreviousEnding", "datasource_error")
    return ending
  },
}

function recordFallbackCharacterTruncated(
  context: ContextLoadContext,
  fullText: string,
  retainedLength: number,
): void {
  if (retainedLength >= fullText.length) return
  if (context.buildSession) {
    context.buildSession.recordTruncated(
      "fallbackCharacterStates",
      "protected",
      fullText.length,
      retainedLength,
    )
    return
  }
  tieredSlice(fullText, "protected", retainedLength, "fallbackCharacterStates")
}

function slicePrioritizedCharacterStates(
  store: CharacterStateStore,
  characters: readonly CharacterState[],
  characterStatesToContextText: (input: CharacterStateStore) => string,
  context: ContextLoadContext,
): string {
  if (characters.length === 0) return ""
  const fullText = characterStatesToContextText({ ...store, characters: [...characters] })
  if (!fullText.trim()) return ""
  if (fullText.length <= FALLBACK_CHARACTER_STATES_MAX_CHARS) return fullText

  const protagonistName = store.characters[0]?.characterName
  const taskText = context.task ?? ""
  const scored = characters.map((character, index) => {
    const isProtagonist = Boolean(protagonistName && character.characterName === protagonistName)
    const isTaskMentioned = Boolean(character.characterName && taskText.includes(character.characterName))
    const seen =
      typeof character.lastSeenChapter === "number" && Number.isFinite(character.lastSeenChapter)
        ? character.lastSeenChapter
        : 0
    const updated =
      typeof character.lastUpdatedChapter === "number" && Number.isFinite(character.lastUpdatedChapter)
        ? character.lastUpdatedChapter
        : 0
    const recency = Math.max(seen, updated)
    const alive = character.isAlive !== false && character.deathChapter == null ? 1 : 0
    return { character, index, isProtagonist, isTaskMentioned, recency, alive }
  })

  scored.sort((a, b) => {
    if (a.isProtagonist !== b.isProtagonist) return a.isProtagonist ? -1 : 1
    if (a.isTaskMentioned !== b.isTaskMentioned) return a.isTaskMentioned ? -1 : 1
    if (b.recency !== a.recency) return b.recency - a.recency
    if (b.alive !== a.alive) return b.alive - a.alive
    return a.index - b.index
  })

  const selectedLines: string[] = []
  let usedChars = 0
  for (const item of scored) {
    const line = characterStatesToContextText({ ...store, characters: [item.character] }).trim()
    if (!line) continue
    const separatorLen = selectedLines.length > 0 ? 1 : 0
    if (usedChars + separatorLen + line.length <= FALLBACK_CHARACTER_STATES_MAX_CHARS) {
      selectedLines.push(line)
      usedChars += separatorLen + line.length
    } else if (selectedLines.length === 0) {
      // 首位优先角色单行即超上限：保底截断并记录完整 originalLength 截断账本
      const truncatedHead = line.slice(0, FALLBACK_CHARACTER_STATES_MAX_CHARS)
      selectedLines.push(truncatedHead)
      usedChars = truncatedHead.length
      break
    }
  }

  const retained = selectedLines.join("\n")
  if (retained.length > FALLBACK_CHARACTER_STATES_MAX_CHARS) {
    return tieredSlice(
      retained,
      "protected",
      FALLBACK_CHARACTER_STATES_MAX_CHARS,
      "fallbackCharacterStates",
      context.buildSession,
    )
  }
  recordFallbackCharacterTruncated(context, fullText, retained.length)
  return retained
}

export const fallbackCharacterStatesDataSource: DataSource<string> = {
  name: "fallbackCharacterStates",
  priority: 7,
  async load(context: ContextLoadContext): Promise<string> {
    const beforeChapter = context.chapterNumber
    if (beforeChapter !== undefined && (!Number.isInteger(beforeChapter) || beforeChapter <= 0)) {
      context.recordGap?.("fallbackCharacterStates", "temporal_history_unavailable")
      return ""
    }
    // Prefer structured character-states.json (non-empty after seed/ingest) before wiki search.
    try {
      // ISS-20260709-048: character-state 为显式懒加载依赖（首屏不进主 chunk）。
      // CharacterStateModule 类型别名向类型系统声明依赖边；运行时 dynamic
      // import 保持懒加载。反向无环由 p1-decouple.spec 断言。
      type CharacterStateModule = typeof import("../character/character-state")
      const stateModule: CharacterStateModule = await import("../character/character-state")
      const { loadCharacterStates, characterStatesToContextText } = stateModule
      const store = await loadCharacterStates(context.projectPath)
      if (beforeChapter !== undefined) {
        const { sliceCharacterStateStoreAsOf } = await import("../character/character-state-slice")
        const sliced = sliceCharacterStateStoreAsOf(store, Math.max(0, beforeChapter - 1))
        if (sliced.store.characters.length === 0 || sliced.filteredFutureCount > 0) {
          context.recordGap?.("fallbackCharacterStates", "temporal_history_unavailable")
        }
        return slicePrioritizedCharacterStates(store, sliced.store.characters, characterStatesToContextText, context)
      }
      if (Array.isArray(store?.characters)) {
        const prioritized = slicePrioritizedCharacterStates(
          store,
          store.characters,
          characterStatesToContextText,
          context,
        )
        if (prioritized.trim()) return prioritized
      } else {
        const structured = characterStatesToContextText(store)
        if (structured.trim()) {
          return tieredSlice(
            structured,
            "protected",
            FALLBACK_CHARACTER_STATES_MAX_CHARS,
            "fallbackCharacterStates",
            context.buildSession,
          )
        }
      }
    } catch {
      if (beforeChapter !== undefined) {
        context.recordGap?.("fallbackCharacterStates", "datasource_error")
        return ""
      }
      // 未指定章号时保持原有 structured → wiki 读取顺序。
    }
    try {
      const results = await searchWikiForDataSource(context, "type:entity character", 5)
      if (results.length > 0) {
        const contents = await readWikiResultContents(results, 5, "fallbackCharacterStates", getBuildReadCache(context))
        const joined = contents.filter(Boolean).join("\n---\n")
        return tieredSlice(
          joined,
          "compressible",
          FALLBACK_CHARACTER_STATES_MAX_CHARS,
          "fallbackCharacterStates",
          context.buildSession,
        )
      }
    } catch {
      context.recordGap?.("fallbackCharacterStates", "datasource_error")
    }
    return ""
  },
}

/**
 * 降级：伏笔状态数据源
 */
export const fallbackForeshadowingStatesDataSource: DataSource<string> = {
  name: "fallbackForeshadowingStates",
  priority: 8,
  shouldLoad(loaded) {
    const snapshots = loaded.snapshots as { foreshadowingSignals?: unknown } | undefined
    return !Array.isArray(snapshots?.foreshadowingSignals) || snapshots.foreshadowingSignals.length === 0
  },
  async load(context: ContextLoadContext): Promise<string> {
    try {
      const results = await searchWikiForDataSource(context, "伏笔 foreshadowing", 3)
      if (results.length > 0) {
        const contents = await readWikiResultContents(results, 3, "fallbackForeshadowingStates", getBuildReadCache(context))
        return contents.filter(Boolean).join("\n---\n").slice(0, 2000)
      }
    } catch {
      context.recordGap?.("fallbackForeshadowingStates", "datasource_error")
    }
    return ""
  },
}

/**
 * 降级：时间线数据源
 */
export const fallbackTimelineDataSource: DataSource<string> = {
  name: "fallbackTimeline",
  priority: 9,
  async load(context: ContextLoadContext): Promise<string> {
    try {
      const results = await searchWikiForDataSource(context, "timeline 时间线", 1)
      if (results.length > 0) {
        const readCache = getBuildReadCache(context)
        const content = readCache ? await readCache.readFile(results[0].path) : await readFile(results[0].path)
        return content.slice(0, 2000)
      }
    } catch {
      context.recordGap?.("fallbackTimeline", "datasource_error")
    }
    return ""
  },
}

/**
 * 相关设定数据源
 */
export const relatedSettingsDataSource: DataSource<string> = {
  name: "relatedSettings",
  priority: 10,
  async load(context: ContextLoadContext): Promise<string> {
    try {
      const results = await searchWikiForDataSource(context, "setting 设定 location 地点", 3)
      if (results.length > 0) {
        const contents = await readWikiResultContents(results, 3, "relatedSettings", getBuildReadCache(context))
        return contents.filter(Boolean).join("\n---\n").slice(0, 2000)
      }
    } catch {
      context.recordGap?.("relatedSettings", "datasource_error")
    }
    return ""
  },
}

/**
 * 正史规则数据源
 */
export const canonRulesDataSource: DataSource<string> = {
  name: "canonRules",
  priority: 11,
  async load(context: ContextLoadContext): Promise<string> {
    try {
      const results = await searchWikiForDataSource(context, "canon 正史 rule 规则", 1)
      if (results.length > 0) {
        const readCache = getBuildReadCache(context)
        const content = readCache ? await readCache.readFile(results[0].path) : await readFile(results[0].path)
        // G5 零截断护栏：正史规则绝不在数据源侧裸切 2000 字符；超参考线由下游 budget_exceeded 告警记账。
        return content
      }
    } catch {
      context.recordGap?.("canonRules", "datasource_error")
    }
    return ""
  },
}

/**
 * 写作风格数据源
 */
export const writingStyleDataSource: DataSource<string> = {
  name: "writingStyle",
  priority: 12,
  async load(context: ContextLoadContext): Promise<string> {
    try {
      const enabledStyle = await buildWritingStyleContext(context.projectPath)
      if (enabledStyle.trim()) return enabledStyle
    } catch (err) {
      context.recordGap?.("writingStyle", "datasource_error")
    }

    try {
      const results = await searchWikiForDataSource(context, "style 风格 writing 写作", 1)
      if (results.length > 0) {
        const readCache = getBuildReadCache(context)
        const content = readCache ? await readCache.readFile(results[0].path) : await readFile(results[0].path)
        return content.slice(0, 1000)
      }
    } catch (err) {
      context.recordGap?.("writingStyle", "datasource_error")
    }
    return ""
  },
}

/**
 * 声线与排版风格指南数据源（F-011 / W4-04）
 */
export const voiceStyleGuideDataSource: DataSource<string> = {
  name: "voiceStyleGuide",
  priority: 12.5,
  async load(context: ContextLoadContext): Promise<string> {
    try {
      return await buildWritingStyleVoiceGuide(context.projectPath)
    } catch {
      context.recordGap?.("voiceStyleGuide", "datasource_error")
      return ""
    }
  },
}

/**
 * 搜索结果数据源
 */
export const searchResultsDataSource: DataSource<string> = {
  name: "searchResults",
  priority: 13,
  async load(context: ContextLoadContext): Promise<string> {
    try {
      return await searchRelevantContentUnified(
        context.projectPath,
        context.task,
        context.chapterNumber,
        context.config.searchTopK,
        {
          novelConfig: context.novelConfig,
          llmConfig: context.llmConfig,
          embeddingConfig: context.embeddingConfig,
          rerankConfig: context.rerankConfig,
          ...(context.offlineMode !== undefined ? { offlineMode: context.offlineMode } : {}),
          ...(context.referencePackPath !== undefined ? { referencePackPath: context.referencePackPath } : {}),
          recordGap: context.recordGap,
          buildSession: context.buildSession,
          readCache: getBuildReadCache(context),
        },
      )
    } catch {
      context.recordGap?.("searchResults", "datasource_error")
      return ""
    }
  },
}

/**
 * 图谱搜索结果数据源
 */
export const graphSearchResultsDataSource: DataSource<string> = {
  name: "graphSearchResults",
  priority: 14,
  async load(context: ContextLoadContext): Promise<string> {
    try {
      return await searchGraphRelevantContent(
        context.projectPath,
        context.task,
        context.chapterNumber,
        {
          recordGap: context.recordGap,
          buildSession: context.buildSession,
          ...(context.offlineMode !== undefined ? { offlineMode: context.offlineMode } : {}),
          ...(context.llmConfig !== undefined ? { llmConfig: context.llmConfig } : {}),
          ...(context.rerankConfig !== undefined ? { rerankConfig: context.rerankConfig } : {}),
          ...(context.embeddingConfig !== undefined ? { embeddingConfig: context.embeddingConfig } : {}),
        },
      )
    } catch {
      context.recordGap?.("graphSearchResults", "datasource_error")
      return ""
    }
  },
}

/**
 * 修订反馈数据源
 */
export const revisionFeedbackDataSource: DataSource<NovelRevisionFeedback> = {
  name: "revisionFeedback",
  priority: 15,
  async load(context: ContextLoadContext): Promise<NovelRevisionFeedback> {
    if (!context.chapterNumber) return createEmptyRevisionFeedback()
    return await loadRevisionFeedbackForContext(
      context.projectPath,
      context.chapterNumber,
      context.config.revisionFeedbackWindowConfig
    )
  },
}

/**
 * 认知状态数据源
 */
export const cognitionTextDataSource: DataSource<string> = {
  name: "cognitionText",
  priority: 16,
  async load(context: ContextLoadContext): Promise<string> {
    return readCognitionStatesText(context.projectPath, {
      beforeChapter: context.chapterNumber,
      recordGap: context.recordGap,
      preloadedSnapshots: context.getSharedValidSnapshots,
    })
  },
}

/**
 * 灵魂文档数据源
 */
export const soulDocDataSource: DataSource<string> = {
  name: "soulDoc",
  priority: 17,
  async load(context: ContextLoadContext): Promise<string> {
    return await readSoulDoc(context.projectPath)
  },
}

/**
 * 角色氛围数据源（依赖其他数据源的结果，需要后处理）
 */
export const characterAurasDataSource: DataSource<string> = {
  name: "characterAuras",
  priority: 18,
  async load(_context: ContextLoadContext): Promise<string> {
    // 这个数据源需要依赖其他数据，将在主函数中单独处理
    return ""
  },
}

/**
 * 故事模拟框架绑定数据源
 * 读取当前激活的起承转合故事框架绑定，将当前章节所属节点的冲突、目标与走向注入上下文
 */
export const storySimulationBindingDataSource: DataSource<string> = {
  name: "storySimulationBinding",
  priority: 19,
  async load(context: ContextLoadContext): Promise<string> {
    try {
      const binding = await loadBinding(context.projectPath)
      const chNum = context.chapterNumber
      if (!binding || !binding.chapterAllocation || binding.chapterAllocation.length === 0 || typeof chNum !== "number" || chNum <= 0) return ""
      const matched = binding.chapterAllocation.find((a) => chNum >= a.startChapter && chNum <= a.endChapter)
      if (!matched) return ""

      let nodeDetail = ""
      try {
        const frameworks = await loadFrameworks(context.projectPath)
        const fw = frameworks.find((f) => f.id === binding.frameworkId)
        if (fw) {
          const branchBindings = await loadBranchCanonBindings(context.projectPath).catch((err) => {
            logger.warn("ContextDataSources", "loadBranchCanonBindings fallback in storySimulationBinding", { error: toErrorMessage(err) })
            return []
          })
          const staleness = detectBindingStaleness(binding, branchBindings, fw)
          if (staleness.frameworkBindingStale) {
            logger.warn("ContextDataSources", "storySimulationBinding blocked due to stale framework binding", { frameworkId: binding.frameworkId, reasons: staleness.reasons })
            return ""
          }
          if (staleness.branchBindingStale) {
            logger.warn("ContextDataSources", "storySimulationBinding detected stale branch canon bindings", { frameworkId: binding.frameworkId, reasons: staleness.reasons })
          }
          const node = fw.nodes.find((n) => n.index === matched.nodeIndex)
          if (node) {
            nodeDetail = [
              `- 故事阶段：【${node.phase}】`,
              `- 节点任务：${node.title}`,
              `- 核心冲突：${node.coreConflict}`,
              node.involvedCharacters?.length ? `- 涉及角色：${node.involvedCharacters.join("、")}` : "",
              node.goal ? `- 阶段目标：${node.goal}` : "",
              node.causeFromPrev ? `- 承接前因：${node.causeFromPrev}` : "",
              node.expectedOutcome ? `- 预期结果：${node.expectedOutcome}` : "",
            ].filter(Boolean).join("\n")
          }
        } else if (frameworks.length > 0) {
          logger.warn("ContextDataSources", "storySimulationBinding blocked: bound framework no longer exists", { frameworkId: binding.frameworkId })
          return ""
        }
      } catch (err) {
        logger.warn("ContextDataSources", "loadFrameworks failed for storySimulationBinding", { frameworkId: binding.frameworkId, error: toErrorMessage(err) })
      }

      return [
        "## 故事模拟框架指引 (Story Framework Guidance)",
        `- 激活框架：${binding.frameworkTitle}`,
        `- 章节分配：第${matched.startChapter}-${matched.endChapter}章 → 【${matched.nodeTitle}】`,
        nodeDetail,
      ].filter(Boolean).join("\n")
    } catch {
      // IC-02: whole-source load failure with no other recorder on this path
      // (load() resolves "", so the registry adds nothing) — record exactly once.
      // Reason reuses the existing ContextGapReason union; no new member.
      context.recordGap?.("storySimulationBinding", "datasource_error")
      return ""
    }
  },
}

/**
 * 跨章段摘要数据源（G2）：读取 `.novel/segment-summaries.json`，
 * 按当前章号过滤未来章节并去重格式化，无数据时返回空串（零字节增量）。
 */
export const segmentSummariesDataSource: DataSource<string> = {
  name: "segmentSummaries",
  priority: 20,
  async load(context: ContextLoadContext): Promise<string> {
    try {
      const store = await loadSegmentSummaries(context.projectPath)
      const beforeChapter =
        typeof context.chapterNumber === "number" && context.chapterNumber >= 1
          ? Math.floor(context.chapterNumber)
          : undefined
      if (beforeChapter === undefined || !hasVolumeOrArcSummaryKeys(store)) {
        return formatSegmentSummariesForContext(store, { beforeChapter })
      }

      const volumeEndChapters: Record<number, number> = {}
      const arcEndChapters: Record<string, number> = {}
      let beforeVolume: number | undefined

      const { model } = await loadOutlineModel(context.projectPath).catch((err) => {
        logger.warn("ContextDataSources", "loadOutlineModel fallback to null in segmentSummaries", { error: toErrorMessage(err) })
        return { model: null }
      })
      if (model) {
        for (const vol of model.volumes) {
          let maxCh = 0
          for (const ch of vol.chapters) {
            if (ch.chapter > maxCh) maxCh = ch.chapter
            if (ch.chapter === beforeChapter) {
              beforeVolume = beforeVolume === undefined ? vol.number : Math.min(beforeVolume, vol.number)
            }
            const chArc = ch.arc?.trim()
            if (chArc) {
              arcEndChapters[chArc] = Math.max(arcEndChapters[chArc] ?? 0, ch.chapter)
            }
          }
          if (maxCh > 0) {
            volumeEndChapters[vol.number] = Math.max(volumeEndChapters[vol.number] ?? 0, maxCh)
            const volArc = vol.arc?.trim()
            if (volArc) {
              arcEndChapters[volArc] = Math.max(arcEndChapters[volArc] ?? 0, maxCh)
            }
          }
        }
      }

      if (beforeVolume === undefined) {
        const volumes = await getChapterVolumes(context.projectPath, beforeChapter).catch((err) => {
          logger.warn("ContextDataSources", "getChapterVolumes fallback to empty in segmentSummaries", { chapterNumber: beforeChapter, error: toErrorMessage(err) })
          return []
        })
        for (const vol of volumes) {
          beforeVolume = beforeVolume === undefined ? vol.volumeNumber : Math.min(beforeVolume, vol.volumeNumber)
          if (typeof vol.chapterRangeEnd === "number" && Number.isFinite(vol.chapterRangeEnd)) {
            volumeEndChapters[vol.volumeNumber] = Math.max(volumeEndChapters[vol.volumeNumber] ?? 0, vol.chapterRangeEnd)
          }
        }
      }

      return formatSegmentSummariesForContext(store, { beforeChapter, beforeVolume, volumeEndChapters, arcEndChapters })
    } catch {
      context.recordGap?.("segmentSummaries", "datasource_error")
      return ""
    }
  },
}

/**
 * 获取所有数据源
 */
export function getAllDataSources(): DataSource<unknown>[] {
  return [
    outlineDataSource,
    chapterOutlineDataSource,
    volumeContextDataSource,
    snapshotDataSource,
    recentChapterContentsDataSource,
    fallbackRecentSummariesDataSource,
    fallbackPreviousEndingDataSource,
    fallbackCharacterStatesDataSource,
    fallbackForeshadowingStatesDataSource,
    fallbackTimelineDataSource,
    relatedSettingsDataSource,
    canonRulesDataSource,
    writingStyleDataSource,
    voiceStyleGuideDataSource,
    searchResultsDataSource,
    graphSearchResultsDataSource,
    revisionFeedbackDataSource,
    cognitionTextDataSource,
    soulDocDataSource,
    characterAurasDataSource,
    storySimulationBindingDataSource,
    segmentSummariesDataSource,
  ]
}
