// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 整书质量门优化 — Stage 1 全书零 LLM 机械初筛。
 *
 * 在消耗任何 LLM Token 之前，扫描全书正式章节并聚合：
 * 1. `BookRules` 书籍硬规则词面违规；
 * 2. `slopScore` 机械 AI 痕迹密度；
 * 3. `listSnapshots` 缺失记忆快照检测（旧书冷启动重点）；
 * 4. `lintProjectOpenKbWiki` 设定百科 5 维确定性检查（best-effort）；
 * 5. `collectLongformHealthWarnings` 长篇伏笔/追读债/情绪/正史风险摘要（best-effort）。
 */

import { listDirectory, readFile } from "@/commands/fs"
import { parseFrontmatter } from "@/lib/frontmatter"
import { normalizePath } from "@/lib/path-utils"
import { isFileNotFoundError, logger, toErrorMessage } from "@/lib/utils"
import type { FileNode } from "@/types/wiki"
import { loadBookRulesReadOnly, validateAgainstBookRules } from "../planning/book-rules"
import { listSnapshots } from "../chapter/chapter-ingest-snapshot-io"
import { parseChapterNumber } from "../chapter/chapter-meta"
import { extractChapterNumber, flattenMdFilesBase } from "../chapter/chapter-utils"
import { lintProjectOpenKbWiki } from "../canon/openkb-linter"
import { collectLongformHealthWarnings } from "./longform-health"
import { computeMechanicalSlopMetrics } from "./policy-evaluator"
import {
  BOOK_OPTIMIZATION_SLOP_PENALTY_WARN_DEFAULT,
  type BookOptimizationPolicy,
  type BookOptimizationPreflightChapterItem,
  type BookOptimizationPreflightReport,
} from "./types"

const PREFLIGHT_READ_CONCURRENCY = 8

export interface BookOptimizationUnreadableChapter {
  filePath: string
  error: string
}

export interface BookOptimizationPreflightExtendedReport extends BookOptimizationPreflightReport {
  unreadableChapters?: BookOptimizationUnreadableChapter[]
  openKbLintError?: string
}

export interface BookOptimizationPreflightDeps {
  listDirectory?: typeof listDirectory
  readFile?: typeof readFile
  listSnapshots?: typeof listSnapshots
  loadBookRulesReadOnly?: typeof loadBookRulesReadOnly
  lintProjectOpenKbWiki?: typeof lintProjectOpenKbWiki
  runAuditLongformHealth?: (projectPath: string) => Promise<string[]>
}

function extractChapterTitle(body: string, frontmatter: Record<string, unknown> | null, fallbackName: string): string {
  const fmTitle = typeof frontmatter?.title === "string" ? frontmatter.title.trim() : ""
  if (fmTitle) return fmTitle
  const h1 = body.match(/^#\s+(.+)$/m)?.[1]?.trim() ?? ""
  if (h1) return h1
  return fallbackName.replace(/\.md$/i, "")
}

async function runDefaultLongformHealthWarnings(projectPath: string): Promise<string[]> {
  try {
    return await collectLongformHealthWarnings(projectPath)
  } catch (err) {
    logger.warn("book-optimization-preflight", "longform health warnings unavailable, skipping", {
      projectPath,
      error: toErrorMessage(err),
    })
    return []
  }
}

interface RankedChapterFile {
  name: string
  path: string
  /** 0 = wiki/chapters（主目录优先），1 = QM/chapters（兼容/兜底目录） */
  sourceRank: 0 | 1
}

interface RankedPreflightItem {
  item: BookOptimizationPreflightChapterItem
  sourceRank: 0 | 1
}

async function listChapterDirectoryTree(
  listDir: typeof listDirectory,
  dirPath: string,
  projectPath: string,
): Promise<FileNode[]> {
  try {
    return await listDir(dirPath)
  } catch (err) {
    if (isFileNotFoundError(err)) {
      return []
    }
    logger.error("book-optimization-preflight", "list chapters failed with non-ENOENT error", {
      projectPath,
      dirPath,
      error: toErrorMessage(err),
    })
    throw new Error(`读取章节目录失败（${dirPath}）：${toErrorMessage(err)}`)
  }
}

function resolveChapterSourceRank(root: string, filePath: string, fallbackRank: 0 | 1): 0 | 1 {
  const normalized = normalizePath(filePath)
  if (normalized.startsWith(`${root}/wiki/chapters/`) || normalized.includes("/wiki/chapters/")) {
    return 0
  }
  if (normalized.startsWith(`${root}/QM/chapters/`) || normalized.includes("/QM/chapters/")) {
    return 1
  }
  return fallbackRank
}

function collectCanonicalChapterFiles(
  root: string,
  wikiTree: FileNode[],
  qmTree: FileNode[],
): RankedChapterFile[] {
  const seenPaths = new Set<string>()
  const merged: RankedChapterFile[] = []
  const addTree = (tree: FileNode[], fallbackRank: 0 | 1): void => {
    for (const file of flattenMdFilesBase(tree)) {
      const key = normalizePath(file.path)
      if (seenPaths.has(key)) continue
      seenPaths.add(key)
      merged.push({
        name: file.name,
        path: file.path,
        sourceRank: resolveChapterSourceRank(root, file.path, fallbackRank),
      })
    }
  }
  addTree(wikiTree, 0)
  addTree(qmTree, 1)
  return merged
}

function deduplicatePreflightItems(
  items: RankedPreflightItem[],
): BookOptimizationPreflightChapterItem[] {
  items.sort(
    (a, b) =>
      a.item.chapterNumber - b.item.chapterNumber
      || a.sourceRank - b.sourceRank
      || a.item.filePath.localeCompare(b.item.filePath),
  )
  const deduped: BookOptimizationPreflightChapterItem[] = []
  const seen = new Set<number>()
  for (const entry of items) {
    if (seen.has(entry.item.chapterNumber)) {
      logger.warn("book-optimization-preflight", "duplicate chapterNumber skipped", {
        chapterNumber: entry.item.chapterNumber,
        filePath: entry.item.filePath,
      })
      continue
    }
    seen.add(entry.item.chapterNumber)
    deduped.push(entry.item)
  }
  return deduped
}

function buildPreflightChapterItem(
  file: { name: string; path: string },
  raw: string,
  policy: BookOptimizationPolicy,
  maxSlopPenalty: number,
  snapshotChapterSet: Set<number>,
  bookRules: ReturnType<typeof loadBookRulesReadOnly> extends Promise<infer R>
    ? R extends { rules: infer Rules }
      ? Rules | null
      : null
    : null,
): BookOptimizationPreflightChapterItem | null {
  const parsed = parseFrontmatter(raw)
  const fmChapter =
    parseChapterNumber(parsed.frontmatter?.chapter_number)
    ?? parseChapterNumber(parsed.frontmatter?.chapter)
  const chapterNumber =
    fmChapter !== null && Number.isFinite(fmChapter) && fmChapter >= 1
      ? Math.floor(fmChapter)
      : extractChapterNumber(file.name)
  if (chapterNumber === null || chapterNumber < 1) return null

  const body = parsed.body
  const title = extractChapterTitle(body, parsed.frontmatter, file.name)
  const slop = computeMechanicalSlopMetrics(body)
  const hasSnapshot = snapshotChapterSet.has(chapterNumber)

  let bookRulesErrors = 0
  let bookRulesWarnings = 0
  const reasons: string[] = []
  if (bookRules) {
    const validation = validateAgainstBookRules(bookRules, body)
    for (const finding of validation.findings) {
      if (finding.severity === "error") bookRulesErrors += 1
      else bookRulesWarnings += 1
    }
    if (bookRulesErrors > 0) {
      reasons.push(`书籍硬规则违规 ${bookRulesErrors} 项`)
    }
  }
  if (!hasSnapshot) {
    reasons.push("缺少记忆快照（建议先提取基线）")
  }
  if (policy.p1.mode !== "off" && slop.slopPenalty > maxSlopPenalty) {
    reasons.push(`AI 痕迹分 ${slop.slopPenalty.toFixed(1)} 超阈值 ${maxSlopPenalty.toFixed(1)}`)
  }

  const flagged =
    bookRulesErrors > 0
    || (policy.p1.mode !== "off" && slop.slopPenalty > maxSlopPenalty)
    || (policy.preset === "legacy_polish" && !hasSnapshot)

  return {
    chapterNumber,
    filePath: file.path,
    title,
    wordCount: slop.wordCount,
    hasSnapshot,
    bookRulesErrors,
    bookRulesWarnings,
    slopPenalty: slop.slopPenalty,
    slopPer1k: slop.slopPer1k,
    slopHitCount: slop.slopHitCount,
    flagged,
    reasons,
  }
}

/**
 * 执行 Stage 1 全书零 LLM 初筛，返回逐章体检明细与全书设定/健康摘要。
 */
export async function runBookOptimizationPreflight(
  projectPath: string,
  policy: BookOptimizationPolicy,
  deps: BookOptimizationPreflightDeps = {},
): Promise<BookOptimizationPreflightExtendedReport> {
  const root = normalizePath(projectPath)
  const listDir = deps.listDirectory ?? listDirectory
  const readText = deps.readFile ?? readFile
  const loadSnaps = deps.listSnapshots ?? listSnapshots
  const loadRules = deps.loadBookRulesReadOnly ?? loadBookRulesReadOnly
  const lintKb = deps.lintProjectOpenKbWiki ?? lintProjectOpenKbWiki
  const loadHealthWarnings = deps.runAuditLongformHealth ?? runDefaultLongformHealthWarnings

  let openKbLintError: string | undefined
  // REV2-050: 同时扫描 wiki/chapters（主目录）与 QM/chapters（兼容/兜底目录），按章号确定性去重合并。
  const [wikiTree, qmTree, snapshots, bookRulesResult, openKbReport, longformHealthWarnings] = await Promise.all([
    listChapterDirectoryTree(listDir, `${root}/wiki/chapters`, root),
    listChapterDirectoryTree(listDir, `${root}/QM/chapters`, root),
    loadSnaps(root).catch((err) => {
      logger.warn("book-optimization-preflight", "listSnapshots failed, degrading to empty", {
        error: toErrorMessage(err),
      })
      return []
    }),
    loadRules(root, readText, { failOnCorrupt: true }),
    lintKb(root).catch((err) => {
      openKbLintError = toErrorMessage(err)
      logger.warn("book-optimization-preflight", "lintProjectOpenKbWiki failed", {
        error: openKbLintError,
      })
      return null
    }),
    loadHealthWarnings(root).catch((err) => {
      logger.warn("book-optimization-preflight", "runAuditLongformHealth failed, degrading to empty", {
        error: toErrorMessage(err),
      })
      return []
    }),
  ])

  if (bookRulesResult.loadError) {
    throw new Error(`书籍规则加载失败（Fail-Closed）：${bookRulesResult.loadError}`)
  }
  if (bookRulesResult.schemaErrors && bookRulesResult.schemaErrors.length > 0) {
    const detail = bookRulesResult.schemaErrors.map((e) => `${e.path}: ${e.message}`).join("；")
    throw new Error(`书籍规则 Schema 校验失败（Fail-Closed）：${detail}`)
  }
  const bookRules = bookRulesResult.loaded ? bookRulesResult.rules : null

  const snapshotChapterSet = new Set<number>(
    snapshots.filter((num): num is number => typeof num === "number" && Number.isFinite(num) && num >= 1),
  )

  const mdFiles = collectCanonicalChapterFiles(root, wikiTree, qmTree)
  const maxSlopPenalty = policy.p1.maxSlopPenalty ?? BOOK_OPTIMIZATION_SLOP_PENALTY_WARN_DEFAULT
  const items: RankedPreflightItem[] = []
  const unreadableChapters: BookOptimizationUnreadableChapter[] = []

  let cursor = 0
  const worker = async () => {
    while (cursor < mdFiles.length) {
      const idx = cursor++
      const file = mdFiles[idx]
      if (!file) continue
      let raw: string
      try {
        raw = await readText(file.path)
      } catch (err) {
        const error = toErrorMessage(err)
        logger.warn("book-optimization-preflight", "failed to read chapter file", {
          path: file.path,
          error,
        })
        unreadableChapters.push({ filePath: file.path, error })
        continue
      }
      const item = buildPreflightChapterItem(
        file,
        raw,
        policy,
        maxSlopPenalty,
        snapshotChapterSet,
        bookRules,
      )
      if (item) items.push({ item, sourceRank: file.sourceRank })
    }
  }

  const workerCount = Math.min(PREFLIGHT_READ_CONCURRENCY, Math.max(1, mdFiles.length))
  await Promise.all(Array.from({ length: workerCount }, () => worker()))
  const dedupedItems = deduplicatePreflightItems(items)
  unreadableChapters.sort((a, b) => a.filePath.localeCompare(b.filePath))

  return {
    projectPath: root,
    generatedAt: new Date().toISOString(),
    totalChapters: dedupedItems.length,
    flaggedChapters: dedupedItems.filter((item) => item.flagged).length,
    missingSnapshotChapters: dedupedItems.filter((item) => !item.hasSnapshot).map((item) => item.chapterNumber),
    openKbErrorCount: openKbReport?.errorCount ?? 0,
    openKbWarnCount: openKbReport?.warnCount ?? 0,
    longformHealthWarnings,
    items: dedupedItems,
    unreadableChapters,
    ...(openKbLintError !== undefined ? { openKbLintError } : {}),
  }
}
