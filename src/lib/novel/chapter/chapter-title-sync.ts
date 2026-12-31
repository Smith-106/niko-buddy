// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * chapter-title-sync.ts — 全书章名原子批量改名与全域元数据联动同步器（Issue #212，纯 TS 实现）。
 *
 * - 两阶段协议：`previewChapterTitleSync` 严格零写盘并签发一次性 `confirmToken` + 预期文件 CAS SHA-256；
 *   `applyChapterTitleSync` 在 `withProjectLock` 内校验 token 与全文件 CAS 后单事务执行，任一异常全量原子回滚。
 * - 核心红线：严格剥离 frontmatter（及可选 H1 行）与正文，写前与写后回读双断言正文 `bodySha256` 零字节变化，
 *   出现任何 1 字节漂移立即中止并全量回滚。
 * - 联动范围：`QM/chapters/*.md`（兼容 `wiki/chapters/*.md`）、`QM/overview.md`（兼容 `wiki/overview.md`）、
 *   `.novel/outline-model.json`、`.novel/summaries-store.json`（兼容 `.novel/chapter-summaries.json`）、
 *   `.novel/timeline.json`、`.novel/chapter-ingest-output/*.{output,search-index}.json`，以及可选
 *   `QM/outlines/*.md` 与 `QM/log.md`（兼容 `wiki/`）。
 */

import { fileExists, listDirectory, readFile, writeFileAtomic } from "@/commands/fs"
import { sha256HexSync } from "@/lib/chunk-fingerprint"
import { normalizePath } from "@/lib/path-utils"
import { isFileNotFoundError, logger, toErrorMessage } from "@/lib/utils"
import type { FileNode } from "@/types/wiki"
import { flattenMdFilesBase } from "./chapter-utils"
import {
  buildChapterRewritePlans,
  casRecordsEqual,
  matchIngestTitleFile,
  replaceTitleReferencesInMarkdown,
  resolveChapterNumberFromFile,
  resolveScannedChapterFiles,
  splitChapterDocument,
  transformIngestTitleJson,
  transformOutlineModelJson,
  transformSummariesStoreJson,
  transformTimelineJson,
  validateAndNormalizeTitleMap,
} from "./chapter-title-sync-transforms"
import { withProjectLock } from "../novel-locks"

const DEFAULT_TOKEN_TTL_MS = 10 * 60 * 1000
const MAX_STORED_TOKENS = 64

export type ChapterTitleSyncFileKind =
  | "chapter"
  | "overview"
  | "outline_model"
  | "summaries_store"
  | "timeline"
  | "ingest_output"
  | "ingest_search_index"
  | "outline_doc"
  | "log_doc"

export type ChapterTitleSyncErrorCode =
  | "INVALID_TITLE_MAP"
  | "DUPLICATE_CHAPTER_FILE_CONFLICT"
  | "CHAPTER_FILE_NOT_FOUND"
  | "INVALID_CONFIRM_TOKEN"
  | "CONFIRM_TOKEN_ALREADY_USED"
  | "CONFIRM_TOKEN_EXPIRED"
  | "CONFIRM_TOKEN_PROJECT_MISMATCH"
  | "CAS_HASH_MISMATCH"
  | "BODY_SHA256_MISMATCH"
  | "WRITE_FAILED_ROLLED_BACK"

export interface ChapterTitleSyncFsDeps {
  readFile?: typeof readFile
  writeFileAtomic?: typeof writeFileAtomic
  listDirectory?: typeof listDirectory
  fileExists?: typeof fileExists
  nowMs?: () => number
  nowIso?: () => string
}

export interface PreviewChapterTitleSyncInput {
  /** 章号到新标题映射：`{ [chapterNumber]: newTitle }`。 */
  titleMap: Readonly<Record<number, string>>
  /** 是否同步更新章节正文顶部 H1（`# ...`）标题行，默认 `false`（仅改 frontmatter `title`）。 */
  updateH1?: boolean
  /** 是否同步更新 `QM/outlines/*.md`（兼容 `wiki/outlines/*.md`）中匹配的旧标题引用，默认 `true`。 */
  syncOutlines?: boolean
  /** 是否同步更新 `QM/log.md`（兼容 `wiki/log.md`）中匹配的旧标题引用，默认 `true`。 */
  syncLog?: boolean
  /** 一次性 `confirmToken` 有效时长（毫秒），默认 10 分钟。 */
  tokenTtlMs?: number
}

export interface ChapterTitleChangeSummary {
  chapterNumber: number
  chapterPath: string
  oldTitle: string
  newTitle: string
  bodySha256: string
}

export interface ChapterTitleSyncFilePlan {
  path: string
  kind: ChapterTitleSyncFileKind
  chapterNumbers: number[]
  beforeSha256: string
  afterSha256: string
  beforeBodySha256?: string
  afterBodySha256?: string
  changed: boolean
  changeSummary: string
}

export interface ChapterTitleSyncPreviewSuccess {
  ok: true
  projectPath: string
  confirmToken: string
  expiresAt: string
  titleChanges: ChapterTitleChangeSummary[]
  filePlans: ChapterTitleSyncFilePlan[]
  expectedFileSha256: Record<string, string>
  warnings: string[]
}

export interface ChapterTitleSyncPreviewFailure {
  ok: false
  projectPath: string
  errorCode: ChapterTitleSyncErrorCode
  message: string
  conflictingPaths?: string[]
  missingChapters?: number[]
}

export type ChapterTitleSyncPreviewResult =
  | ChapterTitleSyncPreviewSuccess
  | ChapterTitleSyncPreviewFailure

export interface ApplyChapterTitleSyncInput {
  confirmToken: string
  /** 可选：调用方回传的预期 CAS 哈希映射；传入时必须与 preview 签发一致。 */
  expectedFileSha256?: Readonly<Record<string, string>>
}

export interface ChapterTitleSyncApplySuccess {
  ok: true
  projectPath: string
  confirmToken: string
  appliedFiles: string[]
  updatedFileCount: number
  verifiedChapterBodies: Record<number, string>
  titleChanges: ChapterTitleChangeSummary[]
}

export interface ChapterTitleSyncApplyFailure {
  ok: false
  projectPath: string
  errorCode: ChapterTitleSyncErrorCode
  message: string
  rolledBack: boolean
  rollbackErrors: string[]
  failedPath?: string
}

export type ChapterTitleSyncApplyResult =
  | ChapterTitleSyncApplySuccess
  | ChapterTitleSyncApplyFailure

interface PlannedWriteItem {
  plan: ChapterTitleSyncFilePlan
  nextContent: string
  chapterNumber?: number
}

interface StoredPreviewToken {
  confirmToken: string
  projectPath: string
  expiresAtMs: number
  used: boolean
  updateH1: boolean
  titleChanges: ChapterTitleChangeSummary[]
  expectedFileSha256: Record<string, string>
  writes: PlannedWriteItem[]
}

interface SyncPlanCollector {
  writes: PlannedWriteItem[]
  expectedFileSha256: Record<string, string>
  warnings: string[]
}

interface ReadFsDeps {
  reader: typeof readFile
  listDir: typeof listDirectory
  existsFn: typeof fileExists
}

const previewTokenStore = new Map<string, StoredPreviewToken>()
let tokenSequence = 0

function normalizeProjectRoot(projectPath: string): string {
  return normalizePath(projectPath).replace(/\/+$/, "")
}

async function readOptionalFile(
  path: string,
  reader: typeof readFile,
  existsFn: typeof fileExists,
): Promise<string | null> {
  if (!(await existsFn(path))) return null
  try {
    return await reader(path)
  } catch (err) {
    if (isFileNotFoundError(err)) return null
    throw err
  }
}

async function listMdFilesInDir(
  dirPath: string,
  listDir: typeof listDirectory,
): Promise<Array<{ name: string; path: string }>> {
  let nodes: FileNode[]
  try {
    nodes = await listDir(dirPath)
  } catch (err) {
    if (isFileNotFoundError(err)) return []
    throw err
  }
  return flattenMdFilesBase(nodes).map((item) => ({ name: item.name, path: normalizePath(item.path) }))
}

function storePreviewToken(entry: StoredPreviewToken): void {
  while (previewTokenStore.size >= MAX_STORED_TOKENS) {
    const oldestKey = previewTokenStore.keys().next().value
    if (oldestKey !== undefined) previewTokenStore.delete(oldestKey)
  }
  previewTokenStore.set(entry.confirmToken, entry)
}

function recordPlanItem(
  collector: SyncPlanCollector,
  params: {
    path: string
    kind: ChapterTitleSyncFileKind
    chapterNumbers: number[]
    originalContent: string
    nextContent: string
    changeSummary: string
    beforeBodySha256?: string
    afterBodySha256?: string
    chapterNumber?: number
  },
): void {
  const beforeSha256 = sha256HexSync(params.originalContent)
  const afterSha256 = sha256HexSync(params.nextContent)
  const changed = params.originalContent !== params.nextContent
  if (changed) collector.expectedFileSha256[params.path] = beforeSha256
  collector.writes.push({
    plan: {
      path: params.path,
      kind: params.kind,
      chapterNumbers: params.chapterNumbers,
      beforeSha256,
      afterSha256,
      ...(params.beforeBodySha256 !== undefined ? { beforeBodySha256: params.beforeBodySha256 } : {}),
      ...(params.afterBodySha256 !== undefined ? { afterBodySha256: params.afterBodySha256 } : {}),
      changed,
      changeSummary: params.changeSummary,
    },
    nextContent: params.nextContent,
    ...(params.chapterNumber !== undefined ? { chapterNumber: params.chapterNumber } : {}),
  })
}

async function scanTargetChapterFiles(
  pp: string,
  titleMap: ReadonlyMap<number, string>,
  reader: typeof readFile,
  listDir: typeof listDirectory,
): Promise<
  | { ok: true; matchedFiles: Map<number, { path: string; content: string }> }
  | { ok: false; errorCode: ChapterTitleSyncErrorCode; message: string; conflictingPaths?: string[]; missingChapters?: number[] }
> {
  const seenPaths = new Set<string>()
  const byChapter = new Map<number, Array<{ path: string; content: string }>>()

  for (const dir of [`${pp}/QM/chapters`, `${pp}/wiki/chapters`]) {
    for (const file of await listMdFilesInDir(dir, listDir)) {
      if (seenPaths.has(file.path)) continue
      seenPaths.add(file.path)
      const content = await reader(file.path)
      const ch = resolveChapterNumberFromFile(file.name, content)
      if (ch === null || !titleMap.has(ch)) continue
      const bucket = byChapter.get(ch) ?? []
      bucket.push({ path: file.path, content })
      byChapter.set(ch, bucket)
    }
  }
  return resolveScannedChapterFiles(titleMap, byChapter)
}

function planChapterRewrites(
  titleMap: ReadonlyMap<number, string>,
  matchedFiles: ReadonlyMap<number, { path: string; content: string }>,
  updateH1: boolean,
  collector: SyncPlanCollector,
): ChapterTitleChangeSummary[] {
  const { titleChanges, chapterWrites } = buildChapterRewritePlans(titleMap, matchedFiles, updateH1)
  for (const item of chapterWrites) {
    recordPlanItem(collector, {
      ...item,
      kind: "chapter",
      chapterNumbers: [item.chapterNumber],
    })
  }
  return titleChanges
}

async function planOptionalJsonFiles(
  paths: readonly string[],
  kind: ChapterTitleSyncFileKind,
  transform: (raw: string) => { nextContent: string; touchedChapters: number[] } | null,
  buildSummary: (count: number) => string,
  deps: Pick<ReadFsDeps, "reader" | "existsFn">,
  collector: SyncPlanCollector,
): Promise<void> {
  for (const filePath of paths) {
    const raw = await readOptionalFile(filePath, deps.reader, deps.existsFn)
    if (raw === null) continue
    const res = transform(raw)
    if (res === null) {
      collector.warnings.push(`跳过损坏的 ${filePath}（JSON 解析失败）。`)
    } else if (res.touchedChapters.length > 0) {
      recordPlanItem(collector, {
        path: filePath,
        kind,
        chapterNumbers: res.touchedChapters,
        originalContent: raw,
        nextContent: res.nextContent,
        changeSummary: buildSummary(res.touchedChapters.length),
      })
    }
  }
}

async function planIngestMetadataSync(
  pp: string,
  titleMap: ReadonlyMap<number, string>,
  nowIso: string,
  deps: Pick<ReadFsDeps, "reader" | "listDir">,
  collector: SyncPlanCollector,
): Promise<void> {
  let ingestEntries: FileNode[] = []
  try {
    ingestEntries = await deps.listDir(`${pp}/.novel/chapter-ingest-output`)
  } catch (err) {
    if (!isFileNotFoundError(err)) throw err
  }
  for (const node of ingestEntries) {
    if (node.is_dir) continue
    const parsed = matchIngestTitleFile(node.name)
    if (!parsed) continue
    const newTitle = titleMap.get(parsed.chapterNumber)
    if (newTitle === undefined) continue

    const filePath = normalizePath(node.path)
    const raw = await deps.reader(filePath)
    const res = transformIngestTitleJson(raw, {
      chapterNumber: parsed.chapterNumber,
      isOutput: parsed.isOutput,
      newTitle,
      nowIso,
    })
    if (res === null) {
      collector.warnings.push(`跳过损坏的 ${filePath}（JSON 解析失败）。`)
    } else if (res.changed) {
      recordPlanItem(collector, {
        path: filePath,
        kind: parsed.isOutput ? "ingest_output" : "ingest_search_index",
        chapterNumbers: [parsed.chapterNumber],
        originalContent: raw,
        nextContent: res.nextContent,
        changeSummary: parsed.isOutput
          ? `同步第 ${parsed.chapterNumber} 章 ingest output 标题`
          : `同步第 ${parsed.chapterNumber} 章 search-index 标题`,
      })
    }
  }
}

async function planMarkdownFilesSync(
  paths: readonly string[],
  kind: ChapterTitleSyncFileKind,
  isOverview: boolean,
  titleChanges: readonly ChapterTitleChangeSummary[],
  deps: Pick<ReadFsDeps, "reader" | "existsFn">,
  collector: SyncPlanCollector,
  buildSummary: (count: number) => string,
): Promise<void> {
  for (const filePath of paths) {
    const raw = await readOptionalFile(filePath, deps.reader, deps.existsFn)
    if (raw === null) continue
    const res = replaceTitleReferencesInMarkdown(raw, titleChanges, isOverview)
    if (res.touchedChapters.length === 0) continue
    recordPlanItem(collector, {
      path: filePath,
      kind,
      chapterNumbers: res.touchedChapters,
      originalContent: raw,
      nextContent: res.nextContent,
      changeSummary: buildSummary(res.touchedChapters.length),
    })
  }
}

async function planOutlineDocsSync(
  pp: string,
  titleChanges: readonly ChapterTitleChangeSummary[],
  deps: Pick<ReadFsDeps, "reader" | "listDir">,
  collector: SyncPlanCollector,
): Promise<void> {
  const seenOutlines = new Set<string>()
  for (const outlineDir of [`${pp}/QM/outlines`, `${pp}/wiki/outlines`]) {
    for (const file of await listMdFilesInDir(outlineDir, deps.listDir)) {
      if (seenOutlines.has(file.path)) continue
      seenOutlines.add(file.path)
      const raw = await deps.reader(file.path)
      const res = replaceTitleReferencesInMarkdown(raw, titleChanges, false)
      if (res.touchedChapters.length === 0) continue
      recordPlanItem(collector, {
        path: file.path,
        kind: "outline_doc",
        chapterNumbers: res.touchedChapters,
        originalContent: raw,
        nextContent: res.nextContent,
        changeSummary: `同步大纲文档中 ${res.touchedChapters.length} 章旧标题引用`,
      })
    }
  }
}

async function planDerivedMetadataSync(
  pp: string,
  titleMap: ReadonlyMap<number, string>,
  titleChanges: readonly ChapterTitleChangeSummary[],
  options: { syncOutlines: boolean; syncLog: boolean; nowIso: string },
  deps: ReadFsDeps,
  collector: SyncPlanCollector,
): Promise<void> {
  const changesByChapter = new Map(titleChanges.map((item) => [item.chapterNumber, item]))

  await planMarkdownFilesSync(
    [`${pp}/QM/overview.md`, `${pp}/wiki/overview.md`],
    "overview",
    true,
    titleChanges,
    deps,
    collector,
    (n) => `同步概览文档中的 ${n} 章标题引用`,
  )
  await planOptionalJsonFiles(
    [`${pp}/.novel/outline-model.json`],
    "outline_model",
    (raw) => transformOutlineModelJson(raw, titleMap, options.nowIso),
    (n) => `更新结构化大纲 ${n} 章 title`,
    deps,
    collector,
  )
  await planOptionalJsonFiles(
    [`${pp}/.novel/summaries-store.json`, `${pp}/.novel/chapter-summaries.json`],
    "summaries_store",
    (raw) => transformSummariesStoreJson(raw, changesByChapter, options.nowIso),
    (n) => `同步章节摘要库 ${n} 章标题`,
    deps,
    collector,
  )
  await planOptionalJsonFiles(
    [`${pp}/.novel/timeline.json`],
    "timeline",
    (raw) => transformTimelineJson(raw, changesByChapter, options.nowIso),
    (n) => `同步时间线 ${n} 章标题引用`,
    deps,
    collector,
  )
  await planIngestMetadataSync(pp, titleMap, options.nowIso, deps, collector)
  if (options.syncOutlines) await planOutlineDocsSync(pp, titleChanges, deps, collector)
  if (options.syncLog) {
    await planMarkdownFilesSync(
      [`${pp}/QM/log.md`, `${pp}/wiki/log.md`],
      "log_doc",
      false,
      titleChanges,
      deps,
      collector,
      (n) => `同步创作日志中 ${n} 章旧标题引用`,
    )
  }
}

/**
 * 阶段 1：严格零写盘预览全书章名同步计划，签发一次性 `confirmToken` 与全文件预期 CAS SHA-256。
 */
export async function previewChapterTitleSync(
  projectPath: string,
  input: PreviewChapterTitleSyncInput,
  deps?: ChapterTitleSyncFsDeps,
): Promise<ChapterTitleSyncPreviewResult> {
  const pp = normalizeProjectRoot(projectPath)
  const validated = validateAndNormalizeTitleMap(input.titleMap)
  if (!validated.ok) {
    return { ok: false, projectPath: pp, errorCode: "INVALID_TITLE_MAP", message: validated.message }
  }

  const reader = deps?.readFile ?? readFile
  const listDir = deps?.listDirectory ?? listDirectory
  const existsFn = deps?.fileExists ?? fileExists
  const nowMs = deps?.nowMs ? deps.nowMs() : Date.now()
  const nowIso = deps?.nowIso ? deps.nowIso() : new Date(nowMs).toISOString()
  const updateH1 = input.updateH1 === true
  const ttlMs = typeof input.tokenTtlMs === "number" && input.tokenTtlMs > 0
    ? Math.floor(input.tokenTtlMs)
    : DEFAULT_TOKEN_TTL_MS

  const chapterScan = await scanTargetChapterFiles(pp, validated.map, reader, listDir)
  if (!chapterScan.ok) {
    return {
      ok: false,
      projectPath: pp,
      errorCode: chapterScan.errorCode,
      message: chapterScan.message,
      ...(chapterScan.conflictingPaths ? { conflictingPaths: chapterScan.conflictingPaths } : {}),
      ...(chapterScan.missingChapters ? { missingChapters: chapterScan.missingChapters } : {}),
    }
  }

  const collector: SyncPlanCollector = { writes: [], expectedFileSha256: {}, warnings: [] }
  const titleChanges = planChapterRewrites(validated.map, chapterScan.matchedFiles, updateH1, collector)
  await planDerivedMetadataSync(
    pp,
    validated.map,
    titleChanges,
    { syncOutlines: input.syncOutlines !== false, syncLog: input.syncLog !== false, nowIso },
    { reader, listDir, existsFn },
    collector,
  )

  tokenSequence += 1
  const digestSeed = `${pp}|${nowMs}|${tokenSequence}|${JSON.stringify(collector.expectedFileSha256)}`
  const confirmToken = `cts_${sha256HexSync(digestSeed).slice(0, 24)}`
  const expiresAtMs = nowMs + ttlMs

  storePreviewToken({
    confirmToken,
    projectPath: pp,
    expiresAtMs,
    used: false,
    updateH1,
    titleChanges,
    expectedFileSha256: { ...collector.expectedFileSha256 },
    writes: collector.writes,
  })

  return {
    ok: true,
    projectPath: pp,
    confirmToken,
    expiresAt: new Date(expiresAtMs).toISOString(),
    titleChanges,
    filePlans: collector.writes.map((w) => w.plan),
    expectedFileSha256: collector.expectedFileSha256,
    warnings: collector.warnings,
  }
}

function buildApplyFailure(
  projectPath: string,
  errorCode: ChapterTitleSyncErrorCode,
  message: string,
  options?: { rolledBack?: boolean; rollbackErrors?: string[]; failedPath?: string },
): ChapterTitleSyncApplyFailure {
  return {
    ok: false,
    projectPath,
    errorCode,
    message,
    rolledBack: options?.rolledBack ?? false,
    rollbackErrors: options?.rollbackErrors ?? [],
    ...(options?.failedPath !== undefined ? { failedPath: options.failedPath } : {}),
  }
}

function validateStoredPreviewToken(
  pp: string,
  input: ApplyChapterTitleSyncInput,
  nowMs: number,
): { ok: true; stored: StoredPreviewToken } | { ok: false; failure: ChapterTitleSyncApplyFailure } {
  const stored = previewTokenStore.get(input.confirmToken)
  if (!stored) {
    return { ok: false, failure: buildApplyFailure(pp, "INVALID_CONFIRM_TOKEN", "无效的 confirmToken：请先调用 previewChapterTitleSync 生成预览令牌。") }
  }
  if (stored.used) {
    return { ok: false, failure: buildApplyFailure(pp, "CONFIRM_TOKEN_ALREADY_USED", "confirmToken 已被消费（一次性令牌不可重放）。") }
  }
  if (stored.projectPath !== pp) {
    return { ok: false, failure: buildApplyFailure(pp, "CONFIRM_TOKEN_PROJECT_MISMATCH", "confirmToken 所属项目路径与当前 projectPath 不一致。") }
  }
  if (nowMs > stored.expiresAtMs) {
    stored.used = true
    return { ok: false, failure: buildApplyFailure(pp, "CONFIRM_TOKEN_EXPIRED", "confirmToken 已过期，请重新生成预览。") }
  }
  if (input.expectedFileSha256 !== undefined && !casRecordsEqual(stored.expectedFileSha256, input.expectedFileSha256)) {
    return { ok: false, failure: buildApplyFailure(pp, "CAS_HASH_MISMATCH", "调用方传入的 expectedFileSha256 与预览签发哈希集不一致。") }
  }
  return { ok: true, stored }
}

async function verifyCasAndCaptureBackups(
  pp: string,
  changedWrites: readonly PlannedWriteItem[],
  reader: typeof readFile,
): Promise<{ ok: true; backups: Map<string, string> } | { ok: false; failure: ChapterTitleSyncApplyFailure }> {
  const backups = new Map<string, string>()
  for (const item of changedWrites) {
    let currentContent: string
    try {
      currentContent = await reader(item.plan.path)
    } catch (err) {
      const errorMessage = toErrorMessage(err)
      logger.warn("chapter-title-sync", "CAS preflight read failed", { path: item.plan.path, error: errorMessage })
      return {
        ok: false,
        failure: buildApplyFailure(pp, "CAS_HASH_MISMATCH", `CAS 预检读取失败（${item.plan.path}）：${errorMessage}`, { failedPath: item.plan.path }),
      }
    }
    if (sha256HexSync(currentContent) !== item.plan.beforeSha256) {
      return {
        ok: false,
        failure: buildApplyFailure(pp, "CAS_HASH_MISMATCH", `文件在预览后被外部修改（CAS 冲突）：${item.plan.path}`, { failedPath: item.plan.path }),
      }
    }
    backups.set(item.plan.path, currentContent)
  }
  return { ok: true, backups }
}

async function rollbackWrittenFiles(
  writtenPaths: readonly string[],
  backups: ReadonlyMap<string, string>,
  writer: typeof writeFileAtomic,
): Promise<string[]> {
  const rollbackErrors: string[] = []
  for (let i = writtenPaths.length - 1; i >= 0; i -= 1) {
    const path = writtenPaths[i]!
    const original = backups.get(path)
    if (original === undefined) continue
    try {
      await writer(path, original)
    } catch (err) {
      const errorMessage = toErrorMessage(err)
      logger.warn("chapter-title-sync", "Rollback write failed", { path, error: errorMessage })
      rollbackErrors.push(`${path}: ${errorMessage}`)
    }
  }
  return rollbackErrors
}

async function executeAtomicWritesWithVerification(
  pp: string,
  stored: StoredPreviewToken,
  changedWrites: readonly PlannedWriteItem[],
  backups: ReadonlyMap<string, string>,
  deps: { reader: typeof readFile; writer: typeof writeFileAtomic },
): Promise<ChapterTitleSyncApplyResult> {
  const writtenPaths: string[] = []
  const verifiedChapterBodies: Record<number, string> = {}
  for (const change of stored.titleChanges) {
    verifiedChapterBodies[change.chapterNumber] = change.bodySha256
  }

  for (const item of changedWrites) {
    try {
      await deps.writer(item.plan.path, item.nextContent)
      writtenPaths.push(item.plan.path)

      if (item.plan.kind === "chapter") {
        const readBack = await deps.reader(item.plan.path)
        const diskBodySha256 = sha256HexSync(splitChapterDocument(readBack, stored.updateH1).body)
        if (diskBodySha256 !== item.plan.beforeBodySha256) {
          const rollbackErrors = await rollbackWrittenFiles(writtenPaths, backups, deps.writer)
          return buildApplyFailure(
            pp,
            "BODY_SHA256_MISMATCH",
            `正文零篡改红线触发：${item.plan.path} 落盘后 bodySha256 发生漂移，已中止并全量回滚。`,
            { rolledBack: rollbackErrors.length === 0, rollbackErrors, failedPath: item.plan.path },
          )
        }
        if (item.chapterNumber !== undefined) verifiedChapterBodies[item.chapterNumber] = diskBodySha256
      }
    } catch (err) {
      const errorMessage = toErrorMessage(err)
      logger.warn("chapter-title-sync", "Atomic write failed, triggering rollback", { path: item.plan.path, error: errorMessage })
      const rollbackErrors = await rollbackWrittenFiles(writtenPaths, backups, deps.writer)
      return buildApplyFailure(
        pp,
        "WRITE_FAILED_ROLLED_BACK",
        `原子同步写入失败（${item.plan.path}）：${errorMessage}`,
        { rolledBack: rollbackErrors.length === 0, rollbackErrors, failedPath: item.plan.path },
      )
    }
  }

  return {
    ok: true,
    projectPath: pp,
    confirmToken: stored.confirmToken,
    appliedFiles: writtenPaths,
    updatedFileCount: writtenPaths.length,
    verifiedChapterBodies,
    titleChanges: stored.titleChanges,
  }
}

/**
 * 阶段 2：在 `withProjectLock` 单事务内校验一次性 `confirmToken` 与全文件 CAS，
 * 原子写入所有受影响文件，回读断言每章正文 `bodySha256` 零字节变化，任何异常立即全量原子回滚。
 */
export async function applyChapterTitleSync(
  projectPath: string,
  input: ApplyChapterTitleSyncInput,
  deps?: ChapterTitleSyncFsDeps,
): Promise<ChapterTitleSyncApplyResult> {
  const pp = normalizeProjectRoot(projectPath)
  const reader = deps?.readFile ?? readFile
  const writer = deps?.writeFileAtomic ?? writeFileAtomic
  const nowMs = deps?.nowMs ? deps.nowMs() : Date.now()

  return withProjectLock(`chapter-title-sync:${pp}`, async () => {
    const tokenCheck = validateStoredPreviewToken(pp, input, nowMs)
    if (!tokenCheck.ok) return tokenCheck.failure

    const { stored } = tokenCheck
    stored.used = true

    const changedWrites = stored.writes.filter((item) => item.plan.changed)
    const casCheck = await verifyCasAndCaptureBackups(pp, changedWrites, reader)
    if (!casCheck.ok) return casCheck.failure

    return executeAtomicWritesWithVerification(pp, stored, changedWrites, casCheck.backups, { reader, writer })
  })
}
