/**
 * chapter-ingest 拆分 W1：快照持久化原语。
 *
 * 本模块只承载「叶子级」IO 原语 —— 每个函数只依赖 `@/commands/fs` 与
 * `./snapshot-paths` / `./chapter-snapshot-normalize` 等纯工具，**不反向依赖
 * chapter-ingest.ts 的任何编排逻辑**，因此可以独立测试与复用。
 *
 * 保留在母文件的同类函数（`deleteChapterSnapshots`）依赖 rebuild / drift 自愈
 * 编排，属 W3/W4 范畴，不在本模块。
 *
 * `chapter-ingest.ts` 通过 re-export 保持既有 import 面，70 个消费方零改动。
 */
import {
  createDirectory,
  deleteFile,
  fileExists,
  listDirectory,
  readFile,
  writeFileAtomic,
  writeFilesAtomic,
} from "@/commands/fs"
import { logger, toErrorMessage } from "@/lib/utils"
import { normalizePath } from "@/lib/path-utils"
import { listEntityFiles } from "../canon/entity-subdir-resolver"
import {
  ensureSnapshotIdentity,
  normalizeChapterSnapshot,
} from "./chapter-snapshot-normalize"
import {
  buildChapterIngestOutput,
  type ChapterIngestOutput,
  type ChapterIngestOutputOptions,
} from "./chapter-ingest-output"
import { isMissingFile } from "./chapter-ingest-utils"
import { canonicalizeSnapshotCharacters } from "../graph-adapter"
import { mergeSnapshotTimeline } from "../planning/timeline"
import {
  hasSnapshotSourceReference,
  isOnlyCurrentChapterSource,
  snapshotHistoryDir,
  snapshotHistoryFileName,
  snapshotJsonPath,
  snapshotMarkdownPath,
  snapshotSourceFileNameCandidates,
  snapshotToMarkdown,
} from "../memory/snapshot-paths"
import { withProjectLock } from "../novel-locks"
import type { ChapterSnapshot } from "./chapter-ingest"

export { isMissingFile, isNotFoundError } from "./chapter-ingest-utils"

/**
 * 章级快照写临界区（read-current → archive → save 的同一把锁）。
 * 键含 normalizePath 归一后的 project + 章号；canonicalLockKey 再做尾斜杠归一。
 */
export function withSnapshotWriteLock<T>(projectPath: string, chapterNumber: number, run: () => Promise<T>): Promise<T> {
  return withProjectLock(`snapshot:${normalizePath(projectPath).replace(/\/+$/, "")}:${chapterNumber}`, run)
}

/**
 * 提交点严格读当前快照：真缺失返回 null；存在但损坏/章号不符/revision
 * 不可安全自增 → 抛错（绝不带病覆写）。revision 必须可 +1 仍安全整数。
 */
export async function readSnapshotForReplacement(
  projectPath: string,
  chapterNumber: number,
): Promise<{ raw: string; snapshot: ChapterSnapshot } | null> {
  const path = snapshotJsonPath(projectPath, chapterNumber)
  let raw: string
  try {
    raw = await readFile(path)
  } catch (err) {
    if (await isMissingFile(path, err)) return null
    throw err
  }
  const value: unknown = JSON.parse(raw)
  const snapshot = normalizeChapterSnapshot(value, {
    chapterId: `chapter-${chapterNumber}`,
    chapterNumber,
  })
  // 严格 current 读取：历史归档、章号不符、或显式 revision 被归一化丢失
  // （损坏身份）一律拒绝——绝不把损坏的 r2 静默当 r1 覆写。
  const rawFields = typeof value === "object" && value !== null ? value as Record<string, unknown> : {}
  if (!snapshot
    || Object.keys(rawFields).length === 0
    || snapshot.chapterNumber !== chapterNumber
    || rawFields.isHistorical === true
    || (rawFields.revision != null && snapshot.revision === undefined)) {
    throw new Error("Invalid current snapshot data.")
  }
  const current = ensureSnapshotIdentity(snapshot)
  if (!Number.isSafeInteger(current.revision) || (current.revision ?? 0) >= Number.MAX_SAFE_INTEGER) {
    throw new Error("Invalid current snapshot data.")
  }
  // 显式 `-rN` 后缀的 snapshotId 必须与可信 revision 一致（无后缀/无 id 仍允许）。
  const idSuffix = typeof current.snapshotId === "string"
    ? current.snapshotId.match(/-r(\d+)$/)?.[1]
    : undefined
  if (idSuffix !== undefined && Number(idSuffix) !== current.revision) {
    throw new Error("Invalid current snapshot data.")
  }
  return { raw, snapshot: current }
}

export const DEFAULT_SNAPSHOT_HISTORY_KEEP_RECENT = 3
export const DEFAULT_SNAPSHOT_HISTORY_KEEP_OLD = 1
export const DEFAULT_SNAPSHOT_HISTORY_OLD_CHAPTER_DISTANCE = 20

export interface PruneSnapshotHistoryOptions {
  /** 可选：仅裁剪指定章节目录；缺省扫描 `.novel/snapshots/history/` 下全部章节。 */
  chapterNumber?: number
  /** 可选：显式指定最新正文章号；缺省自动取 snapshots 与 history 中的最大正文章号。 */
  latestChapter?: number
  /** 近窗章节每章保留最新历史快照数（默认 3）。 */
  keepRecentPerChapter?: number
  /** 超过 oldChapterDistance 章前的旧章保留最新历史快照数（默认 1）。 */
  keepOldPerChapter?: number
  /** 判定旧章的距今章距阈值（`latestChapter - ch > oldChapterDistance`，默认 20）。 */
  oldChapterDistance?: number
  dryRun?: boolean
}

export interface PruneSnapshotHistoryResult {
  prunedFiles: string[]
  retainedFiles: string[]
  scannedChapters: number[]
}

const SNAPSHOT_HISTORY_FILE_RE = /^(.+?)(?:-(\d+))?\.snapshot\.json$/

function parseSnapshotHistoryDirChapter(dirName: string): number | null {
  const outlineMatch = /^outline-(\d+)$/.exec(dirName)
  if (outlineMatch) {
    const n = parseInt(outlineMatch[1]!, 10)
    return Number.isInteger(n) && n >= 1 ? -n : null
  }
  if (/^\d+$/.test(dirName)) {
    const n = parseInt(dirName, 10)
    return Number.isInteger(n) && n >= 1 ? n : null
  }
  return null
}

function compareSnapshotHistoryFileNamesAsc(a: string, b: string): number {
  const ma = SNAPSHOT_HISTORY_FILE_RE.exec(a)
  const mb = SNAPSHOT_HISTORY_FILE_RE.exec(b)
  if (!ma || !mb) return a.localeCompare(b)
  const baseCmp = ma[1]!.localeCompare(mb[1]!)
  if (baseCmp !== 0) return baseCmp
  const sa = ma[2] ? parseInt(ma[2], 10) : 0
  const sb = mb[2] ? parseInt(mb[2], 10) : 0
  return sa - sb
}

/**
 * Phase 3 Wave 3C：滚动裁剪 `.novel/snapshots/history/<ch>/` 历史归档。
 * - 近窗章节（含大纲）每章保留最新 3 份；
 * - 超过 20 章之前的旧章（`latestChapter - ch > 20`）每章仅保留最新 1 份；
 * - 单文件删除失败仅告警不中断，支持手动维护全量调用与 `archiveSnapshotJson` 后按需触发。
 */
async function resolveLatestHistoryChapter(
  pp: string,
  maxHistoryChapter: number,
  opts?: PruneSnapshotHistoryOptions,
): Promise<number> {
  if (typeof opts?.latestChapter === "number" && Number.isFinite(opts.latestChapter)) {
    return Math.floor(opts.latestChapter)
  }
  const currentChapters = await listSnapshots(pp)
  const maxCurrent = currentChapters.length > 0 ? Math.max(...currentChapters) : 0
  return Math.max(maxHistoryChapter, maxCurrent, opts?.chapterNumber ?? 0)
}

async function pruneSingleChapterHistoryDir(
  dirPath: string,
  keepCount: number,
  dryRun: boolean,
): Promise<{ pruned: string[]; retained: string[] } | null> {
  let files: Array<{ name: string; path?: string }>
  try {
    files = await listDirectory(dirPath)
  } catch (err) {
    if (!(await isMissingFile(dirPath, err))) {
      logger.warn("Chapter Ingest", "pruneSnapshotHistory list chapter dir failed (non-fatal)", {
        dirPath,
        error: toErrorMessage(err),
      })
    }
    return null
  }
  const snapshotFiles = files
    .map((f) => f.name)
    .filter((name) => name.endsWith(".snapshot.json"))
    .sort(compareSnapshotHistoryFileNamesAsc)
  if (snapshotFiles.length <= keepCount) {
    return { pruned: [], retained: snapshotFiles.map((name) => `${dirPath}/${name}`) }
  }
  const cutoff = snapshotFiles.length - keepCount
  const pruned: string[] = []
  const retained: string[] = []
  for (const name of snapshotFiles.slice(0, cutoff)) {
    const filePath = `${dirPath}/${name}`
    if (!dryRun) {
      try {
        await deleteFile(filePath)
      } catch (err) {
        logger.warn("Chapter Ingest", "pruneSnapshotHistory delete failed (non-fatal)", {
          path: filePath,
          error: toErrorMessage(err),
        })
        retained.push(filePath)
        continue
      }
    }
    pruned.push(filePath)
  }
  retained.push(...snapshotFiles.slice(cutoff).map((name) => `${dirPath}/${name}`))
  return { pruned, retained }
}

export async function pruneSnapshotHistory(
  projectPath: string,
  opts?: PruneSnapshotHistoryOptions,
): Promise<PruneSnapshotHistoryResult> {
  const pp = normalizePath(projectPath)
  const historyRoot = `${pp}/.novel/snapshots/history`
  const keepRecent = Math.max(1, Math.floor(opts?.keepRecentPerChapter ?? DEFAULT_SNAPSHOT_HISTORY_KEEP_RECENT))
  const keepOld = Math.max(1, Math.floor(opts?.keepOldPerChapter ?? DEFAULT_SNAPSHOT_HISTORY_KEEP_OLD))
  const oldDistance = Math.max(1, Math.floor(opts?.oldChapterDistance ?? DEFAULT_SNAPSHOT_HISTORY_OLD_CHAPTER_DISTANCE))
  const dryRun = opts?.dryRun === true

  let rootEntries: Array<{ name: string; path?: string }>
  try {
    rootEntries = await listDirectory(historyRoot)
  } catch (err) {
    if (await isMissingFile(historyRoot, err)) {
      return { prunedFiles: [], retainedFiles: [], scannedChapters: [] }
    }
    throw err
  }

  const chapterDirs: Array<{ chapterNumber: number; dirPath: string }> = []
  let maxHistoryChapter = 0
  for (const entry of rootEntries) {
    const ch = parseSnapshotHistoryDirChapter(entry.name)
    if (ch === null) continue
    if (ch > maxHistoryChapter) maxHistoryChapter = ch
    if (opts?.chapterNumber === undefined || ch === opts.chapterNumber) {
      chapterDirs.push({ chapterNumber: ch, dirPath: `${historyRoot}/${entry.name}` })
    }
  }
  if (chapterDirs.length === 0) {
    return { prunedFiles: [], retainedFiles: [], scannedChapters: [] }
  }
  chapterDirs.sort((a, b) => a.chapterNumber - b.chapterNumber)
  const latestChapter = await resolveLatestHistoryChapter(pp, maxHistoryChapter, opts)

  const prunedFiles: string[] = []
  const retainedFiles: string[] = []
  const scannedChapters: number[] = []
  for (const { chapterNumber, dirPath } of chapterDirs) {
    const isOldChapter = chapterNumber > 0 && latestChapter > 0 && latestChapter - chapterNumber > oldDistance
    const res = await pruneSingleChapterHistoryDir(dirPath, isOldChapter ? keepOld : keepRecent, dryRun)
    if (!res) continue
    scannedChapters.push(chapterNumber)
    prunedFiles.push(...res.pruned)
    retainedFiles.push(...res.retained)
  }
  return { prunedFiles, retainedFiles, scannedChapters }
}

/**
 * 归档一份已序列化的快照 JSON 到本章 history 目录，返回实际落盘路径。
 * 同戳文件存在时追加 `-N` 后缀选首个空位（不覆盖已有历史）；落盘后默认按需触发滚动裁剪。
 */
export async function archiveSnapshotJson(
  projectPath: string,
  chapterNumber: number,
  json: string,
  opts?: { autoPrune?: boolean },
): Promise<string> {
  const historyDir = snapshotHistoryDir(projectPath, chapterNumber)
  await createDirectory(historyDir)
  const fileName = snapshotHistoryFileName()
  let path = `${historyDir}/${fileName}`
  for (let suffix = 1; await fileExists(path); suffix++) {
    path = `${historyDir}/${fileName.replace(/\.snapshot\.json$/, `-${suffix}.snapshot.json`)}`
  }
  await writeFileAtomic(path, json)
  if (opts?.autoPrune !== false) {
    try {
      await pruneSnapshotHistory(projectPath, {
        ...(chapterNumber > 0 ? { latestChapter: undefined } : {}),
      })
    } catch (err) {
      logger.warn("Chapter Ingest", "auto pruneSnapshotHistory failed (non-fatal)", {
        chapterNumber,
        error: toErrorMessage(err),
      })
    }
  }
  return path
}

/**
 * 落盘快照（JSON+MD 原子批写）并合并 timeline。
 *
 * 返回值是**本次实际序列化的 normalized snapshot**（identity 已完成）：提交点
 * 的 output/Canon/receipt 复用它，不再二次 normalize/identity，也不新增持久字段。
 * 既有调用方忽略返回值不受影响。
 */
export async function saveSnapshot(projectPath: string, snapshot: ChapterSnapshot): Promise<ChapterSnapshot> {
  const canonicalSnapshot = ensureSnapshotIdentity(canonicalizeSnapshotCharacters(snapshot))
  const normalizedSnapshot = normalizeChapterSnapshot(canonicalSnapshot, {
    chapterId: snapshot.chapterId,
    chapterNumber: snapshot.chapterNumber,
  })
  /* v8 ignore next -- defensive guard: reject snapshot that fails post-normalization */
  if (!normalizedSnapshot) {
    throw new Error("Invalid snapshot data.")
  }
  const snapshotDir = `${projectPath}/.novel/snapshots`
  const jsonPath = snapshotJsonPath(projectPath, normalizedSnapshot.chapterNumber)
  const mdPath = snapshotMarkdownPath(projectPath, normalizedSnapshot.chapterNumber)

  await createDirectory(snapshotDir)
  // S4-R4：json+md 改走 writeFilesAtomic 单次批量事务。两文件同属一次快照，
  // prepare 阶段任一 temp 失败即零落盘；提交阶段为顺序 rename（微秒窗口）。
  // mergeSnapshotTimeline 为幂等第三写，崩溃后重跑收敛。
  await writeFilesAtomic([
    [jsonPath, JSON.stringify(normalizedSnapshot, null, 2)],
    [mdPath, snapshotToMarkdown(normalizedSnapshot)],
  ])

  await mergeSnapshotTimeline(projectPath, normalizedSnapshot.chapterNumber, normalizedSnapshot.timelineEvents)

  return normalizedSnapshot
}

export type SaveChapterIngestOutputOptions = Pick<
  ChapterIngestOutputOptions,
  "title" | "draftText" | "physicalExtractOptions"
> & {
  /** Issue #98：落盘后自动按滑动窗口裁剪过期 ingest-output 产物（默认 true）。 */
  autoPrune?: boolean
  /** Issue #215-5：降级 fts_only（如 embedding_empty/熔断）时跳过无意义的 *.vector-index.json 落盘。 */
  skipVectorIndex?: boolean
}

export const DEFAULT_INGEST_OUTPUT_RETENTION_CHAPTERS = 6

export interface PruneChapterIngestOutputsOptions {
  retainLatestChapters?: number
  protectedChapters?: Iterable<number>
  dryRun?: boolean
}

export interface PruneChapterIngestOutputsResult {
  prunedFiles: string[]
  prunedChapters: number[]
  retainedChapters: number[]
  skippedProtectedChapters: number[]
}

const INGEST_OUTPUT_FILE_RE = /^(\d+)\.(output|wiki-patch|search-index|vector-index)\.json$/

async function collectLedgerProtectedChapters(pp: string): Promise<Set<number> | null> {
  try {
    // 动态导入避免与 projection-status-ledger.ts 顶层导入 isMissingFile 形成循环依赖
    const { loadProjectionStatusLedger } = await import("../projection-status-ledger")
    const ledger = await loadProjectionStatusLedger(pp)
    const protectedSet = new Set<number>()
    for (const [chKey, cells] of Object.entries(ledger.chapters ?? {})) {
      const chNum = Number(chKey)
      if (!Number.isInteger(chNum) || chNum < 1 || !cells) continue
      const hasUnfinished = Object.values(cells).some(
        (cell) => cell && (cell.status === "failed" || cell.status === "pending"),
      )
      if (hasUnfinished) protectedSet.add(chNum)
    }
    return protectedSet
  } catch (err) {
    logger.warn("Chapter Ingest", "读取投影状态账本失败，为避免误删待重试章节跳过本次 ingest-output 裁剪", {
      error: toErrorMessage(err),
    })
    return null
  }
}

function groupIngestOutputFilesByChapter(
  outputDir: string,
  entries: ReadonlyArray<{ name: string }>,
): Map<number, string[]> {
  const filesByChapter = new Map<number, string[]>()
  for (const entry of entries) {
    const match = INGEST_OUTPUT_FILE_RE.exec(entry.name)
    if (!match) continue
    const chNum = parseInt(match[1]!, 10)
    if (!Number.isInteger(chNum) || chNum < 1) continue
    const bucket = filesByChapter.get(chNum) ?? []
    bucket.push(`${outputDir}/${entry.name}`)
    filesByChapter.set(chNum, bucket)
  }
  return filesByChapter
}

async function deleteChapterOutputFiles(
  files: readonly string[],
  dryRun: boolean,
): Promise<{ deletedFiles: string[]; allDeleted: boolean }> {
  const deletedFiles: string[] = []
  let allDeleted = true
  for (const filePath of files) {
    if (!dryRun) {
      try {
        await deleteFile(filePath)
      } catch (err) {
        allDeleted = false
        logger.warn("Chapter Ingest", "pruneChapterIngestOutputs delete failed (non-fatal)", {
          path: filePath,
          error: toErrorMessage(err),
        })
        continue
      }
    }
    deletedFiles.push(filePath)
  }
  return { deletedFiles, allDeleted }
}

/**
 * Issue #98 + Phase 3 Wave 3C：对 `.novel/chapter-ingest-output/` 执行滑动窗口保留（默认保留最新 6 章），
 * 自动保护 `projection-status.json` 中存在 `failed` / `pending` 重试单元的章节。
 */
export async function pruneChapterIngestOutputs(
  projectPath: string,
  opts?: PruneChapterIngestOutputsOptions,
): Promise<PruneChapterIngestOutputsResult> {
  const pp = normalizePath(projectPath)
  const outputDir = `${pp}/.novel/chapter-ingest-output`
  let entries: Array<{ name: string; path?: string }>
  try {
    entries = await listDirectory(outputDir)
  } catch (err) {
    if (await isMissingFile(outputDir, err)) {
      return { prunedFiles: [], prunedChapters: [], retainedChapters: [], skippedProtectedChapters: [] }
    }
    throw err
  }

  const filesByChapter = groupIngestOutputFilesByChapter(outputDir, entries)
  const allChapters = [...filesByChapter.keys()].sort((a, b) => a - b)
  const retainCount = Math.max(
    1,
    Math.floor(opts?.retainLatestChapters ?? DEFAULT_INGEST_OUTPUT_RETENTION_CHAPTERS),
  )
  if (allChapters.length <= retainCount) {
    return { prunedFiles: [], prunedChapters: [], retainedChapters: allChapters, skippedProtectedChapters: [] }
  }

  const ledgerProtected = await collectLedgerProtectedChapters(pp)
  if (ledgerProtected === null) {
    return { prunedFiles: [], prunedChapters: [], retainedChapters: allChapters, skippedProtectedChapters: allChapters }
  }

  const protectedSet = new Set<number>(ledgerProtected)
  for (const ch of opts?.protectedChapters ?? []) {
    if (Number.isInteger(ch) && ch >= 1) protectedSet.add(ch)
  }

  const latestWindow = new Set<number>(allChapters.slice(allChapters.length - retainCount))
  const prunedFiles: string[] = []
  const prunedChapters: number[] = []
  const retainedChapters: number[] = []
  const skippedProtectedChapters: number[] = []
  const dryRun = opts?.dryRun === true

  for (const ch of allChapters) {
    if (latestWindow.has(ch)) {
      retainedChapters.push(ch)
      continue
    }
    if (protectedSet.has(ch)) {
      retainedChapters.push(ch)
      skippedProtectedChapters.push(ch)
      continue
    }
    const { deletedFiles, allDeleted } = await deleteChapterOutputFiles(filesByChapter.get(ch) ?? [], dryRun)
    prunedFiles.push(...deletedFiles)
    if (allDeleted) prunedChapters.push(ch)
    else retainedChapters.push(ch)
  }

  return { prunedFiles, prunedChapters, retainedChapters, skippedProtectedChapters }
}

export async function saveChapterIngestOutput(
  projectPath: string,
  snapshot: ChapterSnapshot,
  options: SaveChapterIngestOutputOptions = {},
): Promise<ChapterIngestOutput> {
  const output = buildChapterIngestOutput(snapshot, options)
  const outputDir = `${projectPath}/.novel/chapter-ingest-output`
  const prefix = `${outputDir}/${String(snapshot.chapterNumber).padStart(3, "0")}`

  await createDirectory(outputDir)
  // PERF-NEW-09 (odyssey-improve DC-3): parallelize the 4 independent ingest
  // output writes. All four files derive from the already-built `output`
  // object (no cross-file dependency) and target distinct paths, so
  // writeFileAtomic invocations are safe to run concurrently. Drops 4 serial
  // IPC round-trips to ~1 concurrent batch.
  // 单次摄取的写入全部落定后才释放章锁，失败的旧写入不能越过下一轮。
  const writeTasks: Array<Promise<void>> = [
    writeFileAtomic(`${prefix}.output.json`, JSON.stringify(output, null, 2)),
    writeFileAtomic(`${prefix}.wiki-patch.json`, JSON.stringify(output.wikiUpdatePatch, null, 2)),
    writeFileAtomic(`${prefix}.search-index.json`, JSON.stringify(output.searchIndexText, null, 2)),
  ]
  if (!options.skipVectorIndex) {
    writeTasks.push(
      writeFileAtomic(`${prefix}.vector-index.json`, JSON.stringify(output.vectorIndexText, null, 2)),
    )
  }
  const writes = await Promise.allSettled(writeTasks)
  const failure = writes.find((write): write is PromiseRejectedResult => write.status === "rejected")
  if (failure) throw failure.reason

  if (options.autoPrune !== false && snapshot.chapterNumber > DEFAULT_INGEST_OUTPUT_RETENTION_CHAPTERS) {
    try {
      await pruneChapterIngestOutputs(projectPath, { protectedChapters: [snapshot.chapterNumber] })
    } catch (err) {
      logger.warn("Chapter Ingest", "auto pruneChapterIngestOutputs failed (non-fatal)", {
        chapterNumber: snapshot.chapterNumber,
        error: toErrorMessage(err),
      })
    }
  }

  return output
}

/** Issue #215-5：降级为 fts_only 时清理本章无向量效用的僵尸 *.vector-index.json（不存在则静默忽略）。 */
export async function removeChapterVectorIndexFile(
  projectPath: string,
  chapterNumber: number,
): Promise<boolean> {
  if (!Number.isInteger(chapterNumber) || chapterNumber <= 0) return false
  const pp = normalizePath(projectPath)
  const target = `${pp}/.novel/chapter-ingest-output/${String(chapterNumber).padStart(3, "0")}.vector-index.json`
  try {
    await deleteFile(target)
    return true
  } catch (err) {
    if (await isMissingFile(target, err)) return false
    logger.warn("Chapter Ingest", "failed to remove degraded vector-index.json (non-fatal)", {
      chapterNumber,
      path: target,
      error: toErrorMessage(err),
    })
    return false
  }
}

export async function loadSnapshot(
  projectPath: string,
  chapterNumber: number,
  opts?: { failLoud?: boolean },
): Promise<ChapterSnapshot | null> {
  const pp = normalizePath(projectPath)
  const prefix = chapterNumber < 0
    ? `outline-${String(Math.abs(chapterNumber)).padStart(3, "0")}`
    : String(chapterNumber).padStart(3, "0")
  const jsonPath = `${pp}/.novel/snapshots/${prefix}.snapshot.json`
  try {
    const raw = await readFile(jsonPath)
    return normalizeChapterSnapshot(JSON.parse(raw), {
      chapterId: `chapter-${chapterNumber}`,
      chapterNumber,
    })
  } catch (err) {
    if (opts?.failLoud && !(await isMissingFile(jsonPath, err))) {
      throw err instanceof Error ? err : new Error(toErrorMessage(err))
    }
    logger.warn("Chapter Ingest", "silent-degrade: 降级返回空值（吞错已标记）", { line: 3003 })
    return null
  }
}

/**
 * 列出章节快照对应章号（大纲为负数）。
 *
 * `failLoud`（默认 false）仅放行「目录不存在」→ []，其它 IO 异常继续抛出：
 * 章节目录等需要诚实错误态的调用方应传 true，否则权限/IO 失败会被显示成「暂无章节」。
 */
export async function listSnapshots(
  projectPath: string,
  opts?: { failLoud?: boolean },
): Promise<number[]> {
  const pp = normalizePath(projectPath)
  const snapshotDir = `${pp}/.novel/snapshots`
  try {
    const tree = await listDirectory(snapshotDir)
    return tree
      .filter(f => f.name.endsWith(".snapshot.json"))
      .map(f => {
        const stem = f.name.split(".")[0]
        // outline-001 → -1, outline-002 → -2
        const outlineMatch = stem.match(/^outline-(\d+)$/)
        if (outlineMatch) return -parseInt(outlineMatch[1], 10)
        return parseInt(stem, 10)
      })
      .filter(n => !isNaN(n))
      .sort((a, b) => a - b)
  } catch (err) {
    if (opts?.failLoud && !(await isMissingFile(snapshotDir, err))) throw err
    logger.warn("Chapter Ingest", "silent-degrade: 降级返回空值（吞错已标记）", { line: 3024 })
    return []
  }
}

export async function backupSnapshotBeforeOverwrite(
  projectPath: string,
  chapterNumber: number,
): Promise<void> {
  const currentJsonPath = snapshotJsonPath(projectPath, chapterNumber)
  if (!(await fileExists(currentJsonPath))) return
  const currentRaw = await readFile(currentJsonPath)
  const normalizedCurrent = normalizeChapterSnapshot(JSON.parse(currentRaw), {
    chapterId: `chapter-${chapterNumber}`,
    chapterNumber,
  })
  const currentJson = normalizedCurrent
    ? JSON.stringify(ensureSnapshotIdentity(normalizedCurrent, { isHistorical: true }), null, 2)
    : currentRaw
  await archiveSnapshotJson(projectPath, chapterNumber, currentJson)
}

/**
 * ISS-20260712-MAINT-4: 已删章节的 truth store 残留兜底清扫。
 * 列出 entities/ 下 .md，其 snapshot token 全部命中被删章节候选则删除
 * （exact 口径，跨章节子串不误伤；混引保留）。best-effort：读删失败记 warn。
 */
export async function cleanupDeletedChapterResidualEntities(
  projectPath: string,
  chapterNumber: number,
): Promise<string[]> {
  const pp = normalizePath(projectPath)
  const candidates = new Set(snapshotSourceFileNameCandidates(chapterNumber))
  let oldFiles: string[] = []
  try {
    oldFiles = (await listEntityFiles(pp)).map((f) => normalizePath(f.path))
  } catch (err) {
    logger.warn("Chapter Ingest", "residual sweep list failed (non-fatal)", { error: toErrorMessage(err) })
    return []
  }
  const deleted: string[] = []
  for (const filePath of oldFiles) {
    let content: string
    try {
      content = await readFile(filePath)
    } catch (err) {
      logger.warn("Chapter Ingest", "residual sweep read failed (non-fatal)", { path: filePath, error: toErrorMessage(err) })
      continue
    }
    if (!hasSnapshotSourceReference(content, candidates)) continue
    if (!isOnlyCurrentChapterSource(content, candidates)) continue
    try {
      await deleteFile(filePath)
      deleted.push(filePath)
    } catch (err) {
      logger.warn("Chapter Ingest", "residual sweep delete failed (non-fatal)", { path: filePath, error: toErrorMessage(err) })
    }
  }
  return deleted
}
