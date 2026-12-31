// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * chapter-title-sync-transforms.ts — 章名批量同步器的纯文本/JSON 转换与校验辅助模块。
 *
 * 仅供 `chapter-title-sync.ts` 内部编排消费：
 * - 章节 Markdown frontmatter 与可选顶部 H1 的逐字节保真拆装；
 * - 概览 / 大纲 / 创作日志 Markdown 的旧标题引用替换；
 * - outline-model / summaries-store / timeline / ingest-output / search-index JSON 联动转换；
 * - titleMap 校验、章号提取、ingest 文件名匹配与 CAS 哈希记录等价判断。
 */

import { sha256HexSync } from "@/lib/chunk-fingerprint"
import { extractLeadingFrontmatterBlock, parseFrontmatter } from "@/lib/frontmatter"
import { logger, toErrorMessage } from "@/lib/utils"
import { extractChapterNumber } from "./chapter-utils"

const LEADING_H1_RE = /^((?:[ \t]*\r?\n)*)(#[ \t]+)([^\r\n]*)(\r?\n|$)/
const CHAPTER_HEADING_PREFIX_RE =
  /^(第\s*(?:\d+|[零〇一二两三四五六七八九十百千万亿萬億]+)\s*[章节回]\s*[:：\-—_\s]*)/
const YAML_NEEDS_QUOTE_RE = /[:#"'[\]{},&*!|>%@`?\t]|^\s|\s$|^-|^(?:true|false|null|~)$/i
const INGEST_TITLE_FILE_RE = /^0*(\d+)\.(output|search-index)\.json$/

interface ChapterTitleChangeRef {
  readonly chapterNumber: number
  readonly oldTitle: string
  readonly newTitle: string
}

interface SplitChapterDocumentResult {
  hasFrontmatter: boolean
  bom: string
  eol: "\r\n" | "\n"
  frontmatterInner: string
  beforeCloseEol: string
  closeDashes: string
  afterFrontmatterEol: string
  h1Lead: string
  h1Prefix: string
  h1Text: string
  h1Eol: string
  hasH1: boolean
  body: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function parseJsonOrNull(raw: string, label: string): unknown | null {
  try {
    return JSON.parse(raw)
  } catch (err) {
    logger.warn("chapter-title-sync", `Failed to parse ${label} JSON`, {
      error: toErrorMessage(err),
    })
    return null
  }
}

function formatYamlTitleScalar(title: string): string {
  return YAML_NEEDS_QUOTE_RE.test(title) ? JSON.stringify(title) : title
}

function updateChapterHeadingText(oldHeading: string, newTitle: string): string {
  const prefixMatch = CHAPTER_HEADING_PREFIX_RE.exec(oldHeading)
  if (!prefixMatch) return newTitle
  return `${prefixMatch[1]!}${newTitle}`
}

/**
 * 严格剥离章节 Markdown 的 frontmatter 与（可选）顶部 H1，返回逐字节完整的 `body`。
 * 无论文件是否含 BOM、CRLF/LF 或缺失 frontmatter，往返重拆必须得到逐字节一致的 `body`。
 */
export function splitChapterDocument(
  raw: string,
  updateH1: boolean,
): SplitChapterDocumentResult {
  const located = extractLeadingFrontmatterBlock(raw)
  let hasFrontmatter = false
  let bom = ""
  let eol: "\r\n" | "\n" = /\r\n/.test(raw) ? "\r\n" : "\n"
  let frontmatterInner = ""
  let beforeCloseEol = ""
  let closeDashes = "---"
  let afterFrontmatterEol = ""
  let rest = raw

  if (located) {
    hasFrontmatter = true
    bom = located.bom
    eol = located.eol
    frontmatterInner = located.body
    beforeCloseEol = located.beforeCloseEol
    closeDashes = located.closeDashes
    if (located.afterClose.startsWith("\r\n")) {
      afterFrontmatterEol = "\r\n"
      rest = located.afterClose.slice(2)
    } else if (located.afterClose.startsWith("\n")) {
      afterFrontmatterEol = "\n"
      rest = located.afterClose.slice(1)
    } else {
      afterFrontmatterEol = ""
      rest = located.afterClose
    }
  } else if (raw.startsWith("\uFEFF")) {
    bom = "\uFEFF"
    rest = raw.slice(1)
  }

  if (updateH1) {
    const h1Match = LEADING_H1_RE.exec(rest)
    if (h1Match) {
      return {
        hasFrontmatter,
        bom,
        eol,
        frontmatterInner,
        beforeCloseEol,
        closeDashes,
        afterFrontmatterEol,
        h1Lead: h1Match[1]!,
        h1Prefix: h1Match[2]!,
        h1Text: h1Match[3]!,
        h1Eol: h1Match[4]!,
        hasH1: true,
        body: rest.slice(h1Match[0].length),
      }
    }
  }

  return {
    hasFrontmatter,
    bom,
    eol,
    frontmatterInner,
    beforeCloseEol,
    closeDashes,
    afterFrontmatterEol,
    h1Lead: "",
    h1Prefix: "",
    h1Text: "",
    h1Eol: "",
    hasH1: false,
    body: rest,
  }
}

function rewriteChapterTitlePreservingBody(
  raw: string,
  newTitle: string,
  updateH1: boolean,
): {
  nextContent: string
  beforeBodySha256: string
  afterBodySha256: string
  oldTitle: string
} {
  const parsedFm = parseFrontmatter(raw).frontmatter
  const parts = splitChapterDocument(raw, updateH1)
  const beforeBodySha256 = sha256HexSync(parts.body)

  const fmTitleRaw = parsedFm?.title
  const fmTitle = typeof fmTitleRaw === "string" ? fmTitleRaw.trim() : ""
  const h1Probe = splitChapterDocument(raw, true)
  const h1TitleClean = h1Probe.hasH1
    ? h1Probe.h1Text.replace(CHAPTER_HEADING_PREFIX_RE, "").trim()
    : ""
  const oldTitle = fmTitle || h1TitleClean

  const formattedTitle = formatYamlTitleScalar(newTitle)
  let nextFrontmatterBlock: string
  if (parts.hasFrontmatter) {
    const titleLineRe = /^title:[ \t]*[^\r\n]*/m
    const updatedInner = titleLineRe.test(parts.frontmatterInner)
      ? parts.frontmatterInner.replace(titleLineRe, `title: ${formattedTitle}`)
      : parts.frontmatterInner.length > 0
        ? `${parts.frontmatterInner}${parts.eol}title: ${formattedTitle}`
        : `title: ${formattedTitle}`
    const closePrefix = parts.beforeCloseEol || parts.eol
    const tailEol = parts.afterFrontmatterEol || (parts.body.length > 0 || parts.hasH1 ? parts.eol : "")
    nextFrontmatterBlock =
      `${parts.bom}---${parts.eol}${updatedInner}${closePrefix}${parts.closeDashes}${tailEol}`
  } else {
    nextFrontmatterBlock = `${parts.bom}---${parts.eol}title: ${formattedTitle}${parts.eol}---${parts.eol}`
  }

  const nextH1Block = parts.hasH1
    ? `${parts.h1Lead}${parts.h1Prefix}${updateChapterHeadingText(parts.h1Text, newTitle)}${parts.h1Eol}`
    : ""

  const nextContent = `${nextFrontmatterBlock}${nextH1Block}${parts.body}`
  const reparsed = splitChapterDocument(nextContent, updateH1)
  const afterBodySha256 = sha256HexSync(reparsed.body)

  return {
    nextContent,
    beforeBodySha256,
    afterBodySha256,
    oldTitle,
  }
}

export function validateAndNormalizeTitleMap(
  rawMap: Readonly<Record<number, string>>,
): { ok: true; map: Map<number, string> } | { ok: false; message: string } {
  const entries = Object.entries(rawMap)
  if (entries.length === 0) {
    return { ok: false, message: "titleMap 不能为空。" }
  }
  const map = new Map<number, string>()
  for (const [key, value] of entries) {
    if (!/^\d+$/.test(key)) {
      return { ok: false, message: `非法章号键 "${key}"：必须为正整数。` }
    }
    const ch = Number.parseInt(key, 10)
    if (!Number.isInteger(ch) || ch <= 0) {
      return { ok: false, message: `非法章号 ${key}：必须大于 0。` }
    }
    if (typeof value !== "string" || value.trim().length === 0) {
      return { ok: false, message: `第 ${ch} 章的新标题不能为空。` }
    }
    if (/[\r\n]/.test(value)) {
      return { ok: false, message: `第 ${ch} 章的新标题禁止包含换行符。` }
    }
    map.set(ch, value.trim())
  }
  return { ok: true, map }
}

export function resolveChapterNumberFromFile(name: string, content: string): number | null {
  const fromName = extractChapterNumber(name)
  if (fromName !== null) return fromName
  const fm = parseFrontmatter(content).frontmatter
  if (!fm) return null
  const rawCh = fm.chapter_number ?? fm.chapter
  if (typeof rawCh === "string" && /^\d+$/.test(rawCh.trim())) {
    const parsed = Number.parseInt(rawCh.trim(), 10)
    return parsed > 0 ? parsed : null
  }
  return null
}

function lineMentionsChapter(line: string, chapterNumber: number): boolean {
  const cnRe = new RegExp(`第\\s*0*${chapterNumber}\\s*[章节回](?!\\d)`)
  if (cnRe.test(line)) return true
  const enRe = new RegExp(`(?:^|[^a-zA-Z0-9])(?:chapter|ch)[-_\\s]*0*${chapterNumber}(?!\\d)`, "i")
  if (enRe.test(line)) return true
  const tableRowRe = new RegExp(`^\\|\\s*0*${chapterNumber}\\s*\\|`)
  return tableRowRe.test(line.trim())
}

function replaceTitleInLineForChange(
  line: string,
  change: ChapterTitleChangeRef,
  isOverview: boolean,
): string {
  let nextLine = line
  if (isOverview) {
    const latestRe = new RegExp(`(最新定稿章节：第\\s*${change.chapterNumber}\\s*章)《[^》]*》`)
    if (latestRe.test(nextLine)) {
      nextLine = nextLine.replace(latestRe, `$1《${change.newTitle}》`)
    }
  }

  if (change.oldTitle.length > 0 && change.oldTitle !== change.newTitle) {
    const guillemetOld = `《${change.oldTitle}》`
    const mentionsCh = lineMentionsChapter(nextLine, change.chapterNumber)
    if (nextLine.includes(guillemetOld) && (change.oldTitle.length >= 2 || mentionsCh)) {
      nextLine = nextLine.split(guillemetOld).join(`《${change.newTitle}》`)
    } else if (mentionsCh && nextLine.includes(change.oldTitle)) {
      nextLine = nextLine.split(change.oldTitle).join(change.newTitle)
    }
  }

  return nextLine
}

export function replaceTitleReferencesInMarkdown(
  content: string,
  changes: readonly ChapterTitleChangeRef[],
  isOverview: boolean,
): { nextContent: string; touchedChapters: number[] } {
  const eol = content.includes("\r\n") ? "\r\n" : "\n"
  const lines = content.split(/\r?\n/)
  const touched = new Set<number>()

  for (let i = 0; i < lines.length; i += 1) {
    let line = lines[i]!
    for (const change of changes) {
      const nextLine = replaceTitleInLineForChange(line, change, isOverview)
      if (nextLine !== line) {
        line = nextLine
        touched.add(change.chapterNumber)
      }
    }
    lines[i] = line
  }

  return {
    nextContent: lines.join(eol),
    touchedChapters: [...touched].sort((a, b) => a - b),
  }
}

function replaceTitleInTextIfMatched(
  text: string,
  oldTitle: string,
  newTitle: string,
): string {
  if (!oldTitle || oldTitle === newTitle || !text.includes(oldTitle)) return text
  return text.split(oldTitle).join(newTitle)
}

export function transformOutlineModelJson(
  raw: string,
  titleMap: ReadonlyMap<number, string>,
  nowIso: string,
): { nextContent: string; touchedChapters: number[] } | null {
  const parsed = parseJsonOrNull(raw, "outline-model")
  if (!isRecord(parsed) || !Array.isArray(parsed.volumes)) return null

  const touched = new Set<number>()
  for (const volume of parsed.volumes) {
    if (!isRecord(volume) || !Array.isArray(volume.chapters)) continue
    for (const ch of volume.chapters) {
      if (!isRecord(ch) || typeof ch.chapter !== "number") continue
      const newTitle = titleMap.get(ch.chapter)
      if (newTitle === undefined || ch.title === newTitle) continue
      ch.title = newTitle
      if (typeof ch.updatedAt === "string") ch.updatedAt = nowIso
      touched.add(ch.chapter)
    }
  }
  if (touched.size === 0) return { nextContent: raw, touchedChapters: [] }
  if (typeof parsed.updatedAt === "string") parsed.updatedAt = nowIso
  return {
    nextContent: JSON.stringify(parsed, null, 2),
    touchedChapters: [...touched].sort((a, b) => a - b),
  }
}

function syncSummaryEntry(
  entry: unknown,
  changesByChapter: ReadonlyMap<number, ChapterTitleChangeRef>,
): number | null {
  if (!isRecord(entry) || typeof entry.chapter !== "number") return null
  const change = changesByChapter.get(entry.chapter)
  if (!change) return null

  let changed = false
  if (typeof entry.title === "string" && entry.title !== change.newTitle) {
    entry.title = change.newTitle
    changed = true
  }
  if (typeof entry.happened === "string" && change.oldTitle.length >= 2) {
    const nextHappened = replaceTitleInTextIfMatched(entry.happened, change.oldTitle, change.newTitle)
    if (nextHappened !== entry.happened) {
      entry.happened = nextHappened
      changed = true
    }
  }
  return changed ? entry.chapter : null
}

export function transformSummariesStoreJson(
  raw: string,
  changesByChapter: ReadonlyMap<number, ChapterTitleChangeRef>,
  nowIso: string,
): { nextContent: string; touchedChapters: number[] } | null {
  const parsed = parseJsonOrNull(raw, "summaries-store")
  if (!isRecord(parsed)) return null

  const containerSlice = isRecord(parsed.chapterSummaries) ? parsed.chapterSummaries : parsed
  if (!Array.isArray(containerSlice.entries)) return null

  const touched = new Set<number>()
  for (const entry of containerSlice.entries) {
    const touchedChapter = syncSummaryEntry(entry, changesByChapter)
    if (touchedChapter !== null) touched.add(touchedChapter)
  }

  if (touched.size === 0) return { nextContent: raw, touchedChapters: [] }
  if (typeof containerSlice.lastUpdated === "string") containerSlice.lastUpdated = nowIso
  return {
    nextContent: JSON.stringify(parsed, null, 2),
    touchedChapters: [...touched].sort((a, b) => a - b),
  }
}

function syncTimelineEntry(
  entry: unknown,
  changesByChapter: ReadonlyMap<number, ChapterTitleChangeRef>,
): number | null {
  if (!isRecord(entry) || typeof entry.chapterNumber !== "number") return null
  const change = changesByChapter.get(entry.chapterNumber)
  if (!change) return null

  let changed = false
  if (typeof entry.title === "string" && entry.title !== change.newTitle) {
    entry.title = change.newTitle
    changed = true
  }
  if (typeof entry.chapterTitle === "string" && entry.chapterTitle !== change.newTitle) {
    entry.chapterTitle = change.newTitle
    changed = true
  }
  if (typeof entry.event === "string" && change.oldTitle.length >= 2) {
    const nextEvent = replaceTitleInTextIfMatched(entry.event, change.oldTitle, change.newTitle)
    if (nextEvent !== entry.event) {
      entry.event = nextEvent
      changed = true
    }
  }
  return changed ? entry.chapterNumber : null
}

export function transformTimelineJson(
  raw: string,
  changesByChapter: ReadonlyMap<number, ChapterTitleChangeRef>,
  nowIso: string,
): { nextContent: string; touchedChapters: number[] } | null {
  const parsed = parseJsonOrNull(raw, "timeline")
  if (!isRecord(parsed) || !Array.isArray(parsed.entries)) return null

  const touched = new Set<number>()
  for (const entry of parsed.entries) {
    const touchedChapter = syncTimelineEntry(entry, changesByChapter)
    if (touchedChapter !== null) touched.add(touchedChapter)
  }

  if (touched.size === 0) return { nextContent: raw, touchedChapters: [] }
  if (typeof parsed.updatedAt === "string") parsed.updatedAt = nowIso
  if (typeof parsed.serial === "number" && Number.isSafeInteger(parsed.serial)) {
    parsed.serial += 1
  }
  return {
    nextContent: JSON.stringify(parsed, null, 2),
    touchedChapters: [...touched].sort((a, b) => a - b),
  }
}

function syncWikiUpdatePatchEntry(
  entry: unknown,
  chapterNumber: number,
  newTitle: string,
  nowIso: string,
): boolean {
  if (!isRecord(entry) || entry.entryType !== "chapter") return false
  const matchesId = entry.entryId === `chapter:${chapterNumber}`
  const matchesFields = isRecord(entry.fields) && entry.fields.chapterNumber === chapterNumber
  if (!matchesId && !matchesFields) return false

  let changed = false
  if (entry.title !== newTitle) {
    entry.title = newTitle
    changed = true
  }
  if (isRecord(entry.fields) && entry.fields.title !== newTitle) {
    entry.fields.title = newTitle
    if (typeof entry.fields.updatedAt === "string") entry.fields.updatedAt = nowIso
    changed = true
  }
  return changed
}

function syncWikiUpdatePatchEntries(
  patch: unknown,
  chapterNumber: number,
  newTitle: string,
  nowIso: string,
): boolean {
  if (!isRecord(patch) || !Array.isArray(patch.entries)) return false
  let changed = false
  for (const entry of patch.entries) {
    if (syncWikiUpdatePatchEntry(entry, chapterNumber, newTitle, nowIso)) {
      changed = true
    }
  }
  return changed
}

function transformIngestOutputJson(
  raw: string,
  chapterNumber: number,
  newTitle: string,
  nowIso: string,
): { nextContent: string; changed: boolean } | null {
  const parsed = parseJsonOrNull(raw, "ingest-output")
  if (!isRecord(parsed)) return null

  let changed = false
  if (isRecord(parsed.snapshotWikiFields) && parsed.snapshotWikiFields.title !== newTitle) {
    parsed.snapshotWikiFields.title = newTitle
    if (typeof parsed.snapshotWikiFields.updatedAt === "string") {
      parsed.snapshotWikiFields.updatedAt = nowIso
    }
    changed = true
  }
  if (isRecord(parsed.searchIndexText) && parsed.searchIndexText.title !== newTitle) {
    parsed.searchIndexText.title = newTitle
    changed = true
  }
  if (syncWikiUpdatePatchEntries(parsed.wikiUpdatePatch, chapterNumber, newTitle, nowIso)) {
    changed = true
  }
  return {
    nextContent: changed ? JSON.stringify(parsed, null, 2) : raw,
    changed,
  }
}

function transformSearchIndexJson(
  raw: string,
  newTitle: string,
): { nextContent: string; changed: boolean } | null {
  const parsed = parseJsonOrNull(raw, "ingest-search-index")
  if (!isRecord(parsed)) return null
  if (parsed.title === newTitle) return { nextContent: raw, changed: false }
  parsed.title = newTitle
  return {
    nextContent: JSON.stringify(parsed, null, 2),
    changed: true,
  }
}

export function matchIngestTitleFile(
  fileName: string,
): { chapterNumber: number; isOutput: boolean } | null {
  const match = INGEST_TITLE_FILE_RE.exec(fileName)
  if (!match) return null
  return {
    chapterNumber: Number.parseInt(match[1]!, 10),
    isOutput: match[2] === "output",
  }
}

export function transformIngestTitleJson(
  raw: string,
  params: { chapterNumber: number; isOutput: boolean; newTitle: string; nowIso: string },
): { nextContent: string; changed: boolean } | null {
  return params.isOutput
    ? transformIngestOutputJson(raw, params.chapterNumber, params.newTitle, params.nowIso)
    : transformSearchIndexJson(raw, params.newTitle)
}

export function resolveScannedChapterFiles(
  titleMap: ReadonlyMap<number, string>,
  byChapter: ReadonlyMap<number, ReadonlyArray<{ path: string; content: string }>>,
):
  | { ok: true; matchedFiles: Map<number, { path: string; content: string }> }
  | {
    ok: false
    errorCode: "DUPLICATE_CHAPTER_FILE_CONFLICT" | "CHAPTER_FILE_NOT_FOUND"
    message: string
    conflictingPaths?: string[]
    missingChapters?: number[]
  } {
  for (const [ch, files] of [...byChapter.entries()].sort((a, b) => a[0] - b[0])) {
    if (files.length > 1) {
      const conflictingPaths = files.map((f) => f.path).sort()
      return {
        ok: false,
        errorCode: "DUPLICATE_CHAPTER_FILE_CONFLICT",
        message: `第 ${ch} 章命中多份章节文件（${conflictingPaths.join(", ")}），已阻断批量改名。`,
        conflictingPaths,
      }
    }
  }

  const missingChapters: number[] = []
  const matchedFiles = new Map<number, { path: string; content: string }>()
  for (const ch of [...titleMap.keys()].sort((a, b) => a - b)) {
    const found = byChapter.get(ch)?.[0]
    if (!found) missingChapters.push(ch)
    else matchedFiles.set(ch, found)
  }
  if (missingChapters.length > 0) {
    return {
      ok: false,
      errorCode: "CHAPTER_FILE_NOT_FOUND",
      message: `未找到目标章节文件：${missingChapters.map((c) => `第${c}章`).join("、")}`,
      missingChapters,
    }
  }
  return { ok: true, matchedFiles }
}

export function buildChapterRewritePlans(
  titleMap: ReadonlyMap<number, string>,
  matchedFiles: ReadonlyMap<number, { path: string; content: string }>,
  updateH1: boolean,
): {
  titleChanges: Array<{
    chapterNumber: number
    chapterPath: string
    oldTitle: string
    newTitle: string
    bodySha256: string
  }>
  chapterWrites: Array<{
    path: string
    chapterNumber: number
    originalContent: string
    nextContent: string
    beforeBodySha256: string
    afterBodySha256: string
    changeSummary: string
  }>
} {
  const titleChanges: Array<{
    chapterNumber: number
    chapterPath: string
    oldTitle: string
    newTitle: string
    bodySha256: string
  }> = []
  const chapterWrites: Array<{
    path: string
    chapterNumber: number
    originalContent: string
    nextContent: string
    beforeBodySha256: string
    afterBodySha256: string
    changeSummary: string
  }> = []

  for (const [ch, newTitle] of [...titleMap.entries()].sort((a, b) => a[0] - b[0])) {
    const file = matchedFiles.get(ch)!
    const rewritten = rewriteChapterTitlePreservingBody(file.content, newTitle, updateH1)
    titleChanges.push({
      chapterNumber: ch,
      chapterPath: file.path,
      oldTitle: rewritten.oldTitle,
      newTitle,
      bodySha256: rewritten.beforeBodySha256,
    })
    chapterWrites.push({
      path: file.path,
      chapterNumber: ch,
      originalContent: file.content,
      nextContent: rewritten.nextContent,
      beforeBodySha256: rewritten.beforeBodySha256,
      afterBodySha256: rewritten.afterBodySha256,
      changeSummary: `更新第 ${ch} 章 frontmatter title${updateH1 ? " 与 H1 标题" : ""}`,
    })
  }
  return { titleChanges, chapterWrites }
}

export function casRecordsEqual(
  expected: Readonly<Record<string, string>>,
  provided: Readonly<Record<string, string>>,
): boolean {
  const expectedKeys = Object.keys(expected)
  const providedKeys = Object.keys(provided)
  if (expectedKeys.length !== providedKeys.length) return false
  for (const key of expectedKeys) {
    if (provided[key] !== expected[key]) return false
  }
  return true
}
