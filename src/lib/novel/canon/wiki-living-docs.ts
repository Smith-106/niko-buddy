// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

/**
 * Issue #88：人类可读 Wiki 入口文档增量保鲜器（`QM/log.md` & `QM/overview.md`）。
 *
 * - `appendWikiMilestoneLog`：幂等追加章节定稿 / 弧末结算里程碑到 `wiki/log.md`（Rust fs 自动落 `QM/log.md`），
 *   按稳定 dedupeKey 去重，保留原有手工内容；
 * - `syncWikiOverviewProgress`：通过 HTML 注释锚点块（`<!-- niko-buddy:auto-progress:start/end -->`）
 *   增量更新 `wiki/overview.md` 中的自动进度摘要，绝不覆盖作者手写的项目概览正文。
 */

import { createDirectory, listDirectory, readFile, writeFileAtomic } from "@/commands/fs"
import { getActiveLocale } from "@/i18n"
import { parseFrontmatter } from "@/lib/frontmatter"
import { normalizePath } from "@/lib/path-utils"
import { isFileNotFoundError, logger, toErrorMessage } from "@/lib/utils"
import { extractChapterNumber, flattenMdFiles, isDraftChapterFile } from "../chapter/chapter-utils"
import { withProjectLock } from "../novel-locks"

const AUTO_PROGRESS_START = "<!-- niko-buddy:auto-progress:start -->"
const AUTO_PROGRESS_END = "<!-- niko-buddy:auto-progress:end -->"
const AUTO_LOG_START = "<!-- niko-buddy:auto-log:start -->"
const AUTO_LOG_END = "<!-- niko-buddy:auto-log:end -->"
const MAX_LOG_ENTRIES = 500

export interface WikiLivingDocsFsDeps {
  readFile?: typeof readFile
  writeFileAtomic?: typeof writeFileAtomic
  createDirectory?: typeof createDirectory
}

export interface WikiMilestoneLogEntry {
  kind: "chapter_accept" | "arc_settle" | "milestone"
  /** 幂等去重键（例如 `chapter-accept:ch-28` 或 `arc-settle:arc-1`）。 */
  dedupeKey: string
  summary: string
  chapterNumber?: number
  wordCount?: number
  nowIso?: string
}

export interface WikiOverviewProgressInput {
  finalChapterCount: number
  latestChapterNumber?: number
  latestChapterTitle?: string
  totalWords?: number
  lastMilestone?: string
  nowIso?: string
  /** #201.15：删章/回滚/全量对账时传 true，绕过单调高水位保护向下校准概览进度。 */
  forceRecalculate?: boolean
}

async function readOptionalText(path: string, reader: typeof readFile): Promise<string | null> {
  try {
    return await reader(path)
  } catch (err) {
    if (isFileNotFoundError(err)) {
      return null
    }
    logger.warn("WikiLivingDocs", "existing doc read failed (non-ENOENT); aborting overwrite", {
      path,
      error: toErrorMessage(err),
    })
    throw err
  }
}

function buildInitialLogHeader(dateStr: string): string {
  return [
    "---",
    'title: "创作日志"',
    "type: log",
    `updated: ${dateStr}`,
    "---",
    "",
    "# 创作日志",
    "",
    "## 里程碑记录",
    "",
  ].join("\n")
}

/**
 * 幂等追加一条创作里程碑到 `wiki/log.md`（透明映射 `QM/log.md`）。
 * #201.15：自动里程碑日志严格限定在注释锚点块内滚动裁剪，绝不截丢锚点外的手工创作笔记。
 */
export async function appendWikiMilestoneLog(
  projectPath: string,
  entry: WikiMilestoneLogEntry,
  deps?: WikiLivingDocsFsDeps,
): Promise<{ updated: boolean; path: string }> {
  const pp = normalizePath(projectPath).replace(/\/+$/, "")
  const logPath = `${pp}/wiki/log.md`
  const reader = deps?.readFile ?? readFile
  const writer = deps?.writeFileAtomic ?? writeFileAtomic
  const mkdir = deps?.createDirectory ?? createDirectory
  const iso = entry.nowIso ?? new Date().toISOString()
  const dateStr = iso.slice(0, 10)
  const tag = `[${entry.dedupeKey}]`

  return withProjectLock(`wiki-living-docs:${pp}`, async () => {
    const existing = await readOptionalText(logPath, reader)
    if (existing && existing.includes(tag)) {
      return { updated: false, path: logPath }
    }
    const base = existing?.trim() ? existing.trimEnd() : buildInitialLogHeader(dateStr).trimEnd()
    const extras: string[] = []
    if (entry.chapterNumber !== undefined && entry.chapterNumber > 0) {
      extras.push(`第 ${entry.chapterNumber} 章`)
    }
    if (entry.wordCount !== undefined && entry.wordCount > 0) {
      extras.push(`${entry.wordCount} 字`)
    }
    const suffix = extras.length > 0 ? `（${extras.join(" · ")}）` : ""
    const line = `- ${dateStr} \`${entry.kind}\` ${entry.summary.trim()}${suffix} <!-- ${tag} -->`

    const startIdx = base.indexOf(AUTO_LOG_START)
    const endIdx = base.indexOf(AUTO_LOG_END)
    let nextContent: string
    if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
      const before = base.slice(0, startIdx).trimEnd()
      const innerRaw = base.slice(startIdx + AUTO_LOG_START.length, endIdx)
      const after = base.slice(endIdx + AUTO_LOG_END.length).trimStart()
      const existingAutoLines = innerRaw
        .split(/\r?\n/)
        .map((l) => l.trimEnd())
        .filter((l) => l.trim().length > 0)
      const mergedAutoLines = [...existingAutoLines, line]
      const boundedAutoLines =
        mergedAutoLines.length > MAX_LOG_ENTRIES
          ? mergedAutoLines.slice(-MAX_LOG_ENTRIES)
          : mergedAutoLines
      const autoBlock = [AUTO_LOG_START, ...boundedAutoLines, AUTO_LOG_END].join("\n")
      nextContent = [before, autoBlock, after].filter((part) => part.length > 0).join("\n\n")
    } else {
      const autoBlock = [AUTO_LOG_START, line, AUTO_LOG_END].join("\n")
      nextContent = `${base}\n\n${autoBlock}`
    }

    await mkdir(`${pp}/wiki`)
    await writer(logPath, `${nextContent.trimEnd()}\n`)
    return { updated: true, path: logPath }
  })
}

function renderAutoProgressBlock(input: WikiOverviewProgressInput): string {
  const dateStr = (input.nowIso ?? new Date().toISOString()).slice(0, 10)
  const rows = [
    AUTO_PROGRESS_START,
    "## 自动进度摘要",
    "",
    `- 正式定稿章节数：${input.finalChapterCount} 章`,
    ...(input.latestChapterNumber !== undefined && input.latestChapterNumber > 0
      ? [
          `- 最新定稿章节：第 ${input.latestChapterNumber} 章${input.latestChapterTitle ? `《${input.latestChapterTitle}》` : ""}`,
        ]
      : []),
    ...(input.totalWords !== undefined && input.totalWords > 0
      ? [`- 累计正文字数：约 ${input.totalWords.toLocaleString(getActiveLocale())} 字`]
      : []),
    ...(input.lastMilestone ? [`- 最近里程碑：${input.lastMilestone}`] : []),
    `- 自动同步日期：${dateStr}`,
    AUTO_PROGRESS_END,
  ]
  return rows.join("\n")
}

interface ParsedAutoProgress {
  finalChapterCount?: number
  latestChapterNumber?: number
  latestChapterTitle?: string
  totalWords?: number
  lastMilestone?: string
}

function parseExistingAutoProgress(existing: string | null): ParsedAutoProgress {
  if (!existing) return {}
  const startIdx = existing.indexOf(AUTO_PROGRESS_START)
  const endIdx = existing.indexOf(AUTO_PROGRESS_END)
  if (startIdx === -1 || endIdx === -1 || endIdx <= startIdx) return {}
  const block = existing.slice(startIdx, endIdx)
  const countMatch = block.match(/正式定稿章节数：\s*(\d+)\s*章/)
  const latestMatch = block.match(/最新定稿章节：第\s*(\d+)\s*章(?:《([^》]+)》)?/)
  const wordsMatch = block.match(/累计正文字数：约\s*([\d,]+)\s*字/)
  const milestoneMatch = block.match(/最近里程碑：(.+)/)
  const finalChapterCount = countMatch ? Number.parseInt(countMatch[1]!, 10) : undefined
  const latestChapterNumber = latestMatch ? Number.parseInt(latestMatch[1]!, 10) : undefined
  const latestChapterTitle = latestMatch?.[2]?.trim() || undefined
  const totalWords = wordsMatch ? Number.parseInt(wordsMatch[1]!.replace(/,/g, ""), 10) : undefined
  const lastMilestone = milestoneMatch?.[1]?.trim() || undefined
  return {
    ...(Number.isFinite(finalChapterCount) ? { finalChapterCount } : {}),
    ...(Number.isFinite(latestChapterNumber) ? { latestChapterNumber } : {}),
    ...(latestChapterTitle ? { latestChapterTitle } : {}),
    ...(Number.isFinite(totalWords) ? { totalWords } : {}),
    ...(lastMilestone ? { lastMilestone } : {}),
  }
}

/** Issue #95 + #201.15 + #207.5：默认内建单调保护（含里程碑不倒退）；当 `forceRecalculate: true` 时允许向下校准。 */
function mergeMonotonicOverviewProgress(
  existing: string | null,
  input: WikiOverviewProgressInput,
): WikiOverviewProgressInput {
  if (input.forceRecalculate === true) {
    return input
  }
  const prev = parseExistingAutoProgress(existing)
  const finalChapterCount = Math.max(prev.finalChapterCount ?? 0, input.finalChapterCount)
  let latestChapterNumber = input.latestChapterNumber
  let latestChapterTitle = input.latestChapterTitle
  let lastMilestone = input.lastMilestone
  if (prev.latestChapterNumber !== undefined) {
    if (latestChapterNumber === undefined || latestChapterNumber < prev.latestChapterNumber) {
      latestChapterNumber = prev.latestChapterNumber
      latestChapterTitle = prev.latestChapterTitle
      if (prev.lastMilestone) lastMilestone = prev.lastMilestone
    } else if (latestChapterNumber === prev.latestChapterNumber && !latestChapterTitle && prev.latestChapterTitle) {
      latestChapterTitle = prev.latestChapterTitle
    }
  }
  const totalWords =
    prev.totalWords !== undefined && (input.totalWords === undefined || input.totalWords < prev.totalWords)
      ? prev.totalWords
      : input.totalWords
  return {
    ...input,
    finalChapterCount,
    ...(latestChapterNumber !== undefined ? { latestChapterNumber } : {}),
    ...(latestChapterTitle ? { latestChapterTitle } : {}),
    ...(totalWords !== undefined ? { totalWords } : {}),
    ...(lastMilestone ? { lastMilestone } : {}),
  }
}

/**
 * 增量更新 `wiki/overview.md`（透明映射 `QM/overview.md`）中的自动进度锚点块，
 * 完整保留锚点块之外的所有人工撰写内容。
 */
export async function syncWikiOverviewProgress(
  projectPath: string,
  input: WikiOverviewProgressInput,
  deps?: WikiLivingDocsFsDeps,
): Promise<{ updated: boolean; path: string }> {
  const pp = normalizePath(projectPath).replace(/\/+$/, "")
  const overviewPath = `${pp}/wiki/overview.md`
  const reader = deps?.readFile ?? readFile
  const writer = deps?.writeFileAtomic ?? writeFileAtomic
  const mkdir = deps?.createDirectory ?? createDirectory
  const dateStr = (input.nowIso ?? new Date().toISOString()).slice(0, 10)

  return withProjectLock(`wiki-living-docs:${pp}`, async () => {
    const existing = await readOptionalText(overviewPath, reader)
    const effectiveInput = mergeMonotonicOverviewProgress(existing, input)
    const nextBlock = renderAutoProgressBlock(effectiveInput)
    let nextContent: string
    if (!existing || !existing.trim()) {
      nextContent = [
        "---",
        'title: "项目概览"',
        "type: overview",
        `updated: ${dateStr}`,
        "---",
        "",
        "# 项目概览",
        "",
        nextBlock,
        "",
      ].join("\n")
    } else {
      const startIdx = existing.indexOf(AUTO_PROGRESS_START)
      const endIdx = existing.indexOf(AUTO_PROGRESS_END)
      if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
        const before = existing.slice(0, startIdx).trimEnd()
        const after = existing.slice(endIdx + AUTO_PROGRESS_END.length).trimStart()
        nextContent = [before, nextBlock, after].filter((part) => part.length > 0).join("\n\n") + "\n"
      } else {
        nextContent = `${existing.trimEnd()}\n\n${nextBlock}\n`
      }
    }

    if (existing !== null && existing === nextContent) {
      return { updated: false, path: overviewPath }
    }
    await mkdir(`${pp}/wiki`)
    await writer(overviewPath, nextContent)
    return { updated: true, path: overviewPath }
  })
}

export interface SyncLivingDocsAfterChapterAcceptInput {
  chapterNumber?: number
  chapterTitle?: string
  draftId?: string
  wordCount?: number
  finalChapterCount?: number
  totalWords?: number
  nowIso?: string
}

export interface SyncLivingDocsAfterChapterAcceptDeps extends WikiLivingDocsFsDeps {
  listChapters?: (projectPath: string) => Promise<Array<{ name: string; path: string }>>
}

export interface SyncLivingDocsAfterChapterAcceptResult {
  logUpdated: boolean
  overviewUpdated: boolean
  errors: string[]
}

const LIVING_DOCS_CHAPTER_SUBDIRS = ["QM/chapters", "wiki/chapters", "chapters"] as const

async function countFormalChaptersForLivingDocs(
  projectPath: string,
  chapterNumber: number | undefined,
  deps?: SyncLivingDocsAfterChapterAcceptDeps,
): Promise<{ count: number; maxChapterNumber: number; maxChapterPath?: string }> {
  const nums = new Set<number>()
  const pathByChapter = new Map<number, string>()
  if (chapterNumber !== undefined && Number.isInteger(chapterNumber) && chapterNumber > 0) {
    nums.add(chapterNumber)
  }
  const files: Array<{ name: string; path: string }> = []
  if (deps?.listChapters) {
    files.push(...(await deps.listChapters(projectPath)))
  } else {
    const pp = normalizePath(projectPath).replace(/\/+$/, "")
    for (const subdir of LIVING_DOCS_CHAPTER_SUBDIRS) {
      try {
        files.push(...flattenMdFiles(await listDirectory(`${pp}/${subdir}`)))
      } catch (err) {
        logger.warn("WikiLivingDocs", "chapter dir scan skipped", {
          dir: `${pp}/${subdir}`,
          error: toErrorMessage(err),
        })
      }
    }
  }
  for (const file of files) {
    if (isDraftChapterFile(file.name)) continue
    const num = extractChapterNumber(file.name)
    if (num !== null && num > 0) {
      nums.add(num)
      if (!pathByChapter.has(num)) pathByChapter.set(num, file.path)
    }
  }
  const maxChapterNumber = nums.size > 0 ? Math.max(...nums) : (chapterNumber ?? 0)
  const maxChapterPath = maxChapterNumber > 0 ? pathByChapter.get(maxChapterNumber) : undefined
  return {
    count: nums.size || (chapterNumber && chapterNumber > 0 ? 1 : 0),
    maxChapterNumber,
    ...(maxChapterPath ? { maxChapterPath } : {}),
  }
}

function extractTitleFromChapterMarkdown(content: string): string | undefined {
  const { frontmatter, body } = parseFrontmatter(content)
  const fmTitle = typeof frontmatter?.title === "string" ? frontmatter.title.trim() : ""
  if (fmTitle) return fmTitle
  const h1Match = body.match(/^\s*#\s+(.+?)\s*$/m)
  const h1Title = h1Match?.[1]?.replace(/\s+#+\s*$/, "").trim()
  return h1Title || undefined
}

async function readBestEffortChapterTitle(
  chapterPath: string | undefined,
  reader: typeof readFile,
): Promise<string | undefined> {
  if (!chapterPath) return undefined
  try {
    const raw = await reader(chapterPath)
    return extractTitleFromChapterMarkdown(raw)
  } catch (err) {
    logger.warn("WikiLivingDocs", "best-effort chapter title read failed", {
      chapterPath,
      error: toErrorMessage(err),
    })
    return undefined
  }
}

function normalizePositiveChapterNumber(chapterNumber: number | undefined): number | undefined {
  return typeof chapterNumber === "number" && Number.isInteger(chapterNumber) && chapterNumber > 0
    ? chapterNumber
    : undefined
}

function buildChapterAcceptLogEntry(
  input: SyncLivingDocsAfterChapterAcceptInput,
  chNum: number | undefined,
  title: string | undefined,
): WikiMilestoneLogEntry {
  const dedupeKey =
    chNum !== undefined
      ? `chapter-accept:ch-${chNum}`
      : `chapter-accept:${input.draftId?.trim() || title || "unknown"}`
  return {
    kind: "chapter_accept",
    dedupeKey,
    summary: title ? `采纳定稿《${title}》` : "采纳章节定稿",
    ...(chNum !== undefined ? { chapterNumber: chNum } : {}),
    ...(input.wordCount !== undefined && input.wordCount > 0 ? { wordCount: input.wordCount } : {}),
    ...(input.nowIso ? { nowIso: input.nowIso } : {}),
  }
}

async function buildChapterAcceptOverviewInput(
  projectPath: string,
  input: SyncLivingDocsAfterChapterAcceptInput,
  chNum: number | undefined,
  title: string | undefined,
  deps?: SyncLivingDocsAfterChapterAcceptDeps,
): Promise<WikiOverviewProgressInput> {
  let finalChapterCount = input.finalChapterCount
  let latestChapterNumber = chNum
  let maxChapterPath: string | undefined
  if (finalChapterCount === undefined) {
    const scanned = await countFormalChaptersForLivingDocs(projectPath, chNum, deps)
    finalChapterCount = scanned.count || 1
    if (scanned.maxChapterNumber > 0) latestChapterNumber = scanned.maxChapterNumber
    maxChapterPath = scanned.maxChapterPath
  }
  // #207.5：精修旧章重采纳（chNum < latestChapterNumber）绝不用旧章标题覆写最大章号标题，
  // 优先读取真实最大章号文件标题（若不可读则置空，由 mergeMonotonicOverviewProgress 保留既有最大章标题）；
  // 同时里程碑按 max(chapterNumber) 计算，防止进度里程碑倒退。
  const isAcceptingLatestChapter =
    chNum === undefined || latestChapterNumber === undefined || chNum >= latestChapterNumber
  const resolvedLatestTitle = isAcceptingLatestChapter
    ? title
    : await readBestEffortChapterTitle(maxChapterPath, deps?.readFile ?? readFile)
  const milestoneChapter =
    latestChapterNumber !== undefined && chNum !== undefined
      ? Math.max(latestChapterNumber, chNum)
      : (latestChapterNumber ?? chNum)
  return {
    finalChapterCount: Math.max(1, finalChapterCount),
    ...(latestChapterNumber !== undefined && latestChapterNumber > 0 ? { latestChapterNumber } : {}),
    ...(resolvedLatestTitle ? { latestChapterTitle: resolvedLatestTitle } : {}),
    ...(input.totalWords !== undefined && input.totalWords > 0 ? { totalWords: input.totalWords } : {}),
    lastMilestone: milestoneChapter !== undefined ? `第 ${milestoneChapter} 章定稿落库` : "章节定稿落库",
    ...(input.nowIso ? { nowIso: input.nowIso } : {}),
  }
}

/**
 * #171 活体 Wiki 共享组合同步器（API `acceptDraftAndIngest` 与 MCP 采纳共用，零反向 `mcp/` 依赖）：
 * 在章节采纳落盘后非阻断幂等追加 `wiki/log.md` 里程碑并增量刷新 `wiki/overview.md` 进度块，
 * 任一步骤失败仅记 warn 并归入 `errors`，绝不阻断采纳主流程。
 */
export async function syncLivingDocsAfterChapterAccept(
  projectPath: string,
  input: SyncLivingDocsAfterChapterAcceptInput,
  deps?: SyncLivingDocsAfterChapterAcceptDeps,
): Promise<SyncLivingDocsAfterChapterAcceptResult> {
  const errors: string[] = []
  let logUpdated = false
  let overviewUpdated = false
  const chNum = normalizePositiveChapterNumber(input.chapterNumber)
  const title = input.chapterTitle?.trim() || undefined

  try {
    const logRes = await appendWikiMilestoneLog(
      projectPath,
      buildChapterAcceptLogEntry(input, chNum, title),
      deps,
    )
    logUpdated = logRes.updated
  } catch (err) {
    const msg = toErrorMessage(err)
    errors.push(`log:${msg}`)
    logger.warn("WikiLivingDocs", "appendWikiMilestoneLog skipped after chapter accept (non-fatal)", {
      error: msg,
    })
  }

  try {
    const overviewInput = await buildChapterAcceptOverviewInput(projectPath, input, chNum, title, deps)
    const overviewRes = await syncWikiOverviewProgress(projectPath, overviewInput, deps)
    overviewUpdated = overviewRes.updated
  } catch (err) {
    const msg = toErrorMessage(err)
    errors.push(`overview:${msg}`)
    logger.warn("WikiLivingDocs", "syncWikiOverviewProgress skipped after chapter accept (non-fatal)", {
      error: msg,
    })
  }

  return { logUpdated, overviewUpdated, errors }
}
