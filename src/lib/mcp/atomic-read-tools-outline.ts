// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * atomic-read-tools-outline.ts — `outline.read` 只读 MCP 工具实现。
 */

import { listDirectory, readFile } from "@/commands/fs"
import {
  classifyOutlineSources,
  flattenOutlineMarkdownFiles,
  readChapterOutlineDirect,
} from "@/lib/novel/context"
import {
  buildOutlineParseDiagnostics,
  flattenOutlineChapters,
  loadOutlineModel,
  type OutlineModel,
  type OutlineModelChapter,
  type OutlineParseDiagnostics,
} from "@/lib/novel/director"
import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import type { FileNode } from "@/types/wiki"
import {
  ATOMIC_READ_MAX_CHAPTER,
  OUTLINE_READ_MAX_OFFSET,
  OUTLINE_READ_MAX_VOLUME,
  assertObjectParams,
  assertProjectPath,
  DEFAULT_OUTLINE_FILE_LIMIT,
  DEFAULT_PAGE_LIMIT,
  MAX_OUTLINE_FILE_LIMIT,
  MAX_OUTLINE_WINDOW,
  MAX_PAGE_LIMIT,
  READ_ONLY_META,
  readOptionalBoolean,
  readOptionalIntInRange,
  validateSafeOutlineFilename,
} from "./atomic-read-tools-shared"

const OUTLINE_READ_KEYS = new Set([
  "chapterNumber",
  "window",
  "volume",
  "filename",
  "includeSummaryOnly",
  "offset",
  "limit",
])

export interface OutlineReadDeps {
  loadOutlineModel: typeof loadOutlineModel
  readChapterOutlineDirect: (projectPath: string, chapterNumber: number) => Promise<string>
  listDirectory: (path: string) => Promise<FileNode[]>
  readFileText: (path: string) => Promise<string>
}

export interface OutlineChapterSummaryEntry {
  id: string
  volume: number
  chapter: number
  title: string
  pov: string
  arc: string
  goal: string
  entityCount: number
  constraintCount: number
  foreshadowPlantCount: number
  foreshadowPayoffCount: number
}

export interface OutlineReadResult {
  projectPath: string
  mode: "file" | "chapter_window" | "volume" | "overview"
  modelLoaded: boolean
  modelError: string | null
  outlineFiles: Array<{ name: string; path: string }>
  primaryOutlineFiles: Array<{ name: string; path: string }>
  archivedOutlineFiles: Array<{ name: string; path: string }>
  archivedCount: number
  usedArchivedFallback: boolean
  parseDiagnostics: OutlineParseDiagnostics
  filename?: string
  path?: string
  content?: string
  totalChars?: number
  chapterNumber?: number
  window?: number
  range?: { start: number; end: number }
  volume?: number
  volumes?: Array<{ number: number; title: string; arc: string; chapterCount: number }>
  chapters?: Array<OutlineModelChapter | OutlineChapterSummaryEntry>
  directMarkdown?: string | null
  primaryMarkdown?: string | null
  total: number
  filteredTotal: number
  offset: number
  limit: number
  hasMore: boolean
  meta: typeof READ_ONLY_META
}

interface OutlineModelContext {
  projectPath: string
  root: string
  modelLoaded: boolean
  modelError: string | null
  outlineFiles: Array<{ name: string; path: string }>
  primaryOutlineFiles: Array<{ name: string; path: string }>
  archivedOutlineFiles: Array<{ name: string; path: string }>
  archivedCount: number
  usedArchivedFallback: boolean
  parseDiagnostics: OutlineParseDiagnostics
  model: OutlineModel | null
}

function buildOutlineEnvelopeMeta(ctx: OutlineModelContext): Pick<
  OutlineReadResult,
  | "projectPath"
  | "modelLoaded"
  | "modelError"
  | "outlineFiles"
  | "primaryOutlineFiles"
  | "archivedOutlineFiles"
  | "archivedCount"
  | "usedArchivedFallback"
  | "parseDiagnostics"
  | "meta"
> {
  return {
    projectPath: ctx.projectPath,
    modelLoaded: ctx.modelLoaded,
    modelError: ctx.modelError,
    outlineFiles: ctx.outlineFiles,
    primaryOutlineFiles: ctx.primaryOutlineFiles,
    archivedOutlineFiles: ctx.archivedOutlineFiles,
    archivedCount: ctx.archivedCount,
    usedArchivedFallback: ctx.usedArchivedFallback,
    parseDiagnostics: ctx.parseDiagnostics,
    meta: READ_ONLY_META,
  }
}

function buildOutlineSourceClassificationAndDiagnostics(
  outlineTree: FileNode[],
  model: OutlineModel | null,
): Pick<
  OutlineModelContext,
  | "outlineFiles"
  | "primaryOutlineFiles"
  | "archivedOutlineFiles"
  | "archivedCount"
  | "usedArchivedFallback"
  | "parseDiagnostics"
> {
  const flatFiles = flattenOutlineMarkdownFiles(outlineTree).map((f) => ({
    name: f.name,
    path: normalizePath(f.path),
  }))
  const classified = classifyOutlineSources(flatFiles)
  return {
    outlineFiles: classified.selected,
    primaryOutlineFiles: classified.primary,
    archivedOutlineFiles: classified.archived,
    archivedCount: classified.archived.length,
    usedArchivedFallback: classified.usedArchivedFallback,
    parseDiagnostics: buildOutlineParseDiagnostics(model),
  }
}

function toOutlineChapterSummary(ch: OutlineModelChapter): OutlineChapterSummaryEntry {
  return {
    id: ch.id,
    volume: ch.volume,
    chapter: ch.chapter,
    title: ch.title,
    pov: ch.pov,
    arc: ch.arc,
    goal: ch.prose?.goal ?? "",
    entityCount: Array.isArray(ch.entities) ? ch.entities.length : 0,
    constraintCount: Array.isArray(ch.constraints) ? ch.constraints.length : 0,
    foreshadowPlantCount: Array.isArray(ch.foreshadow?.plant) ? ch.foreshadow.plant.length : 0,
    foreshadowPayoffCount: Array.isArray(ch.foreshadow?.payoff) ? ch.foreshadow.payoff.length : 0,
  }
}

function readOutlineFileMode(
  ctx: OutlineModelContext,
  filename: string,
  offset: number,
  limit: number,
  prefetchedFile: { ok: true; content: string } | { ok: false },
): OutlineReadResult {
  const targetPath = `${ctx.root}/wiki/outlines/${filename}`
  if (!prefetchedFile.ok) {
    throw new Error(`找不到大纲文件：${filename}`)
  }
  const content = prefetchedFile.content
  const start = Math.min(offset, content.length)
  const slice = content.slice(start, start + limit)
  const hasMore = start + slice.length < content.length
  return {
    ...buildOutlineEnvelopeMeta(ctx),
    mode: "file",
    filename,
    path: targetPath,
    content: slice,
    totalChars: content.length,
    total: content.length,
    filteredTotal: content.length,
    offset: start,
    limit,
    hasMore,
  }
}

function readOutlineChapterWindowMode(
  ctx: OutlineModelContext,
  allChapters: OutlineModelChapter[],
  volumesSummary: Array<{ number: number; title: string; arc: string; chapterCount: number }>,
  opts: {
    chapterNumber: number
    windowSize: number
    volume?: number
    includeSummaryOnly: boolean
    offset: number
    limit: number
  },
  directMarkdown: string | null,
): OutlineReadResult {
  const start = Math.max(1, opts.chapterNumber - opts.windowSize)
  const end = opts.chapterNumber + opts.windowSize
  let matched = allChapters.filter((ch) => ch.chapter >= start && ch.chapter <= end)
  if (opts.volume !== undefined) {
    matched = matched.filter((ch) => ch.volume === opts.volume)
  }
  const paged = matched.slice(opts.offset, opts.offset + opts.limit)
  const hasMore = opts.offset + paged.length < matched.length

  return {
    ...buildOutlineEnvelopeMeta(ctx),
    mode: "chapter_window",
    chapterNumber: opts.chapterNumber,
    window: opts.windowSize,
    range: { start, end },
    ...(opts.volume !== undefined ? { volume: opts.volume } : {}),
    volumes: volumesSummary,
    chapters: opts.includeSummaryOnly ? paged.map(toOutlineChapterSummary) : paged,
    directMarkdown,
    total: allChapters.length,
    filteredTotal: matched.length,
    offset: opts.offset,
    limit: opts.limit,
    hasMore,
  }
}

async function readOutlineVolumeOrOverviewMode(
  ctx: OutlineModelContext,
  allChapters: OutlineModelChapter[],
  volumesSummary: Array<{ number: number; title: string; arc: string; chapterCount: number }>,
  opts: {
    volume?: number
    includeSummaryOnly: boolean
    offset: number
    limit: number
  },
  deps: OutlineReadDeps,
): Promise<OutlineReadResult> {
  if (opts.volume !== undefined) {
    const matched = allChapters.filter((ch) => ch.volume === opts.volume)
    const paged = matched.slice(opts.offset, opts.offset + opts.limit)
    return {
      ...buildOutlineEnvelopeMeta(ctx),
      mode: "volume",
      volume: opts.volume,
      volumes: volumesSummary,
      chapters: opts.includeSummaryOnly ? paged.map(toOutlineChapterSummary) : paged,
      total: allChapters.length,
      filteredTotal: matched.length,
      offset: opts.offset,
      limit: opts.limit,
      hasMore: opts.offset + paged.length < matched.length,
    }
  }

  const paged = allChapters.slice(opts.offset, opts.offset + opts.limit)
  let primaryMarkdown: string | null = null
  if (!ctx.modelLoaded && !opts.includeSummaryOnly && ctx.outlineFiles.length > 0) {
    const rawPrimary = await deps.readFileText(ctx.outlineFiles[0]!.path).catch((err) => {
      logger.warn("mcp:outline.read", "read primary outline markdown failed", {
        path: ctx.outlineFiles[0]!.path,
        error: toErrorMessage(err),
      })
      return ""
    })
    if (rawPrimary) {
      primaryMarkdown =
        rawPrimary.length > DEFAULT_OUTLINE_FILE_LIMIT
          ? rawPrimary.slice(0, DEFAULT_OUTLINE_FILE_LIMIT)
          : rawPrimary
    }
  }

  return {
    ...buildOutlineEnvelopeMeta(ctx),
    mode: "overview",
    volumes: volumesSummary,
    chapters: opts.includeSummaryOnly ? paged.map(toOutlineChapterSummary) : paged,
    primaryMarkdown,
    total: allChapters.length,
    filteredTotal: allChapters.length,
    offset: opts.offset,
    limit: opts.limit,
    hasMore: opts.offset + paged.length < allChapters.length,
  }
}

export async function runOutlineRead(
  projectPath: string,
  params: Record<string, unknown> = {},
  depsOverrides?: Partial<OutlineReadDeps>,
): Promise<OutlineReadResult> {
  const toolName = "outline.read"
  const root = assertProjectPath(projectPath, toolName)
  assertObjectParams(params, OUTLINE_READ_KEYS, toolName)

  const hasFilename = params.filename !== undefined
  const hasChapterNumber = params.chapterNumber !== undefined
  const hasVolume = params.volume !== undefined
  const hasWindow = params.window !== undefined

  if (hasFilename && (hasChapterNumber || hasVolume || hasWindow)) {
    throw new Error(`${toolName} 参数冲突：filename 与 chapterNumber/volume/window 不能同时传入`)
  }
  if (hasWindow && !hasChapterNumber) {
    throw new Error(`${toolName} 参数冲突：window 必须与 chapterNumber 一起传入`)
  }

  const filename = hasFilename ? validateSafeOutlineFilename(params.filename, toolName) : undefined
  const chapterNumber = readOptionalIntInRange(params, "chapterNumber", 1, ATOMIC_READ_MAX_CHAPTER, toolName)
  const windowSize = readOptionalIntInRange(params, "window", 0, MAX_OUTLINE_WINDOW, toolName) ?? 0
  const volume = readOptionalIntInRange(params, "volume", 1, OUTLINE_READ_MAX_VOLUME, toolName)
  const includeSummaryOnly = readOptionalBoolean(params, "includeSummaryOnly", toolName) ?? false
  const offset = readOptionalIntInRange(params, "offset", 0, OUTLINE_READ_MAX_OFFSET, toolName) ?? 0

  const fileLimit =
    filename !== undefined
      ? readOptionalIntInRange(params, "limit", 1, MAX_OUTLINE_FILE_LIMIT, toolName)
        ?? DEFAULT_OUTLINE_FILE_LIMIT
      : undefined
  const pageLimit =
    filename === undefined
      ? readOptionalIntInRange(params, "limit", 1, MAX_PAGE_LIMIT, toolName) ?? DEFAULT_PAGE_LIMIT
      : DEFAULT_PAGE_LIMIT

  const deps: OutlineReadDeps = {
    loadOutlineModel,
    readChapterOutlineDirect: (pp, chNum) => readChapterOutlineDirect(pp, chNum),
    listDirectory,
    readFileText: readFile,
    ...depsOverrides,
  }

  // 绝不调用 searchWiki（零外网保证）：只读本地 outline-model.json、wiki/outlines 目录及当前模式独立目标文件。
  const [modelResult, outlineTree, prefetchedFile, prefetchedDirectMarkdown] = await Promise.all([
    deps.loadOutlineModel(projectPath).catch((err) => {
      logger.warn("mcp:outline.read", "loadOutlineModel fallback to null", {
        error: toErrorMessage(err),
      })
      return {
        model: null,
        migratedFrom: null,
        error: "outline-model.json 读取失败",
      }
    }),
    deps.listDirectory(`${root}/wiki/outlines`).catch((err) => {
      logger.warn("mcp:outline.read", "listDirectory wiki/outlines fallback to empty", {
        error: toErrorMessage(err),
      })
      return [] as FileNode[]
    }),
    filename !== undefined
      ? deps
          .readFileText(`${root}/wiki/outlines/${filename}`)
          .then((content) => ({ ok: true as const, content }))
          .catch((err) => {
            logger.warn("mcp:outline.read", "read target outline file failed", {
              filename,
              error: toErrorMessage(err),
            })
            return { ok: false as const }
          })
      : Promise.resolve<{ ok: true; content: string } | { ok: false }>({ ok: false }),
    filename === undefined && chapterNumber !== undefined && !includeSummaryOnly
      ? deps
          .readChapterOutlineDirect(root, chapterNumber)
          .then((text) => text || null)
          .catch((err) => {
            logger.warn("mcp:outline.read", "readChapterOutlineDirect fallback to null", {
              chapterNumber,
              error: toErrorMessage(err),
            })
            return null
          })
      : Promise.resolve<string | null>(null),
  ])

  const classificationAndDiag = buildOutlineSourceClassificationAndDiagnostics(
    outlineTree,
    modelResult.model,
  )

  const ctx: OutlineModelContext = {
    projectPath,
    root,
    modelLoaded: modelResult.model !== null,
    modelError: modelResult.error ?? null,
    ...classificationAndDiag,
    model: modelResult.model,
  }

  if (filename !== undefined) {
    return readOutlineFileMode(ctx, filename, offset, fileLimit!, prefetchedFile)
  }

  const allChapters = ctx.model ? flattenOutlineChapters(ctx.model) : []
  const volumesSummary = (ctx.model?.volumes ?? []).map((v) => ({
    number: v.number,
    title: v.title,
    arc: v.arc,
    chapterCount: v.chapters.length,
  }))

  if (chapterNumber !== undefined) {
    return readOutlineChapterWindowMode(
      ctx,
      allChapters,
      volumesSummary,
      { chapterNumber, windowSize, volume, includeSummaryOnly, offset, limit: pageLimit },
      prefetchedDirectMarkdown,
    )
  }

  return readOutlineVolumeOrOverviewMode(
    ctx,
    allChapters,
    volumesSummary,
    { volume, includeSummaryOnly, offset, limit: pageLimit },
    deps,
  )
}
