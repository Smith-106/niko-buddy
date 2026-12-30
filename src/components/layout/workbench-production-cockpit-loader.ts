// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * workbench-production-cockpit-loader.ts — 工作台产能与存稿水位驾驶舱按需加载器（Issue #145）。
 *
 * 工程边界：
 * - 零静态导入 `src/lib/novel/canon/**` 与重型 `novel/chapter` 桶，仅通过动态 import 按需拉取；
 * - 扫描 `QM/chapters`、`wiki/chapters`、`chapters` 与工作区章节树（不截断于 60 章）；
 * - 正式已落盘章节固定为 `"published"`，未转正 `ready` 草稿为 `"buffered"`，在写/待修草稿为 `"draft"`；
 * - 超龄草稿归档复用既有 `discardChapterDraft` 非破坏性状态迁移，绝不物理硬删。
 */

import { getFileModifiedTime, listDirectory, readFile } from "@/commands/fs"
import { parseChapterNumber } from "@/lib/chapter-meta"
import { parseFrontmatter } from "@/lib/frontmatter"
import { getFileName, normalizePath } from "@/lib/path-utils"
import { isFileNotFoundError, logger, toErrorMessage } from "@/lib/utils"
import type {
  DraftArtifactEntry,
  PacingBlueprintStore,
  ProductionChapterRecord,
  ProductionVolumeTarget,
  StaleDraftArtifact,
} from "@/lib/novel/planning"
import type { NovelConfig } from "@/stores/wiki-store"
import type { FileNode } from "@/types/wiki"

export type CockpitDraftGateStatus =
  | "passed"
  | "unassessed"
  | "blocked"
  | "manual_review"
  | "partial"

export interface CockpitChapterDraftLike {
  readonly id: string
  readonly chapterName: string
  readonly content: string
  readonly createdAt: number
  readonly status: "draft" | "confirming" | "saving" | "saved" | "failed"
  readonly partial?: boolean
  readonly adoptionGate?: {
    readonly status: CockpitDraftGateStatus
    readonly bodySha256?: string
  }
}

const DEFAULT_DAILY_TARGET_FALLBACK = 4000
const MIN_DAILY_TARGET_FALLBACK = 100
const MAX_DAILY_TARGET_FALLBACK = 100_000
const DEFAULT_CHAPTER_TARGET_WORDS = 3000
const MIN_DERIVED_VOLUME_CHAPTERS = 10
const READ_CONCURRENCY = 12
const CHAPTER_ROOT_CANDIDATES = ["QM/chapters", "wiki/chapters", "chapters"] as const
const DRAFT_FILENAME_RE = /(?:^|[-_.])draft\.md$|\.tmp$/i
const VOLUME_DIR_RE = /(?:vol(?:ume)?[-_\s]*0*(\d+)|\u7b2c\s*0*(\d+)\s*\u5377)/i

export interface WorkbenchProductionCockpitData {
  readonly chapters: readonly ProductionChapterRecord[]
  readonly volumes: readonly ProductionVolumeTarget[]
  readonly drafts: readonly DraftArtifactEntry[]
}

export const EMPTY_WORKBENCH_PRODUCTION_COCKPIT_DATA: WorkbenchProductionCockpitData = {
  chapters: [],
  volumes: [],
  drafts: [],
}

export interface WorkbenchProductionCockpitLoaderDeps {
  listDirectory: (path: string) => Promise<FileNode[]>
  readFile: (path: string) => Promise<string>
  getFileModifiedTime: (path: string) => Promise<number>
  listChapterDrafts: (projectPath: string) => Promise<readonly CockpitChapterDraftLike[]>
  getDraftGateStatus: (
    draft: Pick<CockpitChapterDraftLike, "partial" | "adoptionGate">,
  ) => CockpitDraftGateStatus
  readDraftChapterNumber: (chapterName: string) => number | undefined
  loadPacingBlueprint: (projectPath: string) => Promise<PacingBlueprintStore>
}

export interface LoadWorkbenchProductionCockpitOptions {
  readonly fileTree?: readonly FileNode[]
  readonly chapterTargetChars?: number
  readonly deps?: Partial<WorkbenchProductionCockpitLoaderDeps>
}

interface DiscoveredChapterCandidate {
  readonly path: string
  readonly name: string
  readonly mtimeMs?: number
}

function isMissingPathError(err: unknown): boolean {
  if (isFileNotFoundError(err)) return true
  return /ENOENT|not found|no such file|does not exist|os error 2/i.test(toErrorMessage(err))
}

function isDraftLikeFileName(name: string): boolean {
  const lower = name.trim().toLowerCase()
  return DRAFT_FILENAME_RE.test(lower) || lower.includes("-draft.") || lower.includes("_draft.")
}

function countBodyWords(markdownBody: string): number {
  const stripped = markdownBody.replace(/\s+/g, "")
  return stripped.length
}

function parsePositiveInt(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isInteger(raw) && raw > 0) return raw
  if (typeof raw === "string") {
    const parsed = Number.parseInt(raw.trim(), 10)
    if (Number.isInteger(parsed) && parsed > 0) return parsed
  }
  return undefined
}

function extractHeadingTitle(body: string): string | undefined {
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const heading = /^#{1,3}\s+(.+)$/.exec(line)
    if (heading?.[1]?.trim()) return heading[1].trim()
    break
  }
  return undefined
}

function inferVolumeFromPath(normalizedPath: string): number | undefined {
  const segments = normalizedPath.split("/")
  for (let i = segments.length - 2; i >= 0; i -= 1) {
    const match = VOLUME_DIR_RE.exec(segments[i] ?? "")
    const rawNum = match?.[1] ?? match?.[2]
    if (rawNum) {
      const parsed = Number.parseInt(rawNum, 10)
      if (Number.isInteger(parsed) && parsed > 0) return parsed
    }
  }
  return undefined
}

function collectMarkdownNodesFromTree(
  nodes: readonly FileNode[],
  into: Map<string, DiscoveredChapterCandidate>,
): void {
  for (const node of nodes) {
    if (node.is_dir) {
      if (Array.isArray(node.children)) {
        collectMarkdownNodesFromTree(node.children, into)
      }
      continue
    }
    if (!node.name.toLowerCase().endsWith(".md")) continue
    if (isDraftLikeFileName(node.name)) continue
    const norm = normalizePath(node.path)
    const existing = into.get(norm)
    const mtimeMs =
      typeof node.mtime_ms === "number" && Number.isFinite(node.mtime_ms) && node.mtime_ms > 0
        ? node.mtime_ms
        : existing?.mtimeMs
    if (!existing || (existing.mtimeMs === undefined && mtimeMs !== undefined)) {
      into.set(norm, { path: norm, name: node.name, mtimeMs })
    }
  }
}

function findMatchingSubtree(nodes: readonly FileNode[], targetDir: string): readonly FileNode[] {
  for (const node of nodes) {
    if (!node.is_dir) continue
    const norm = normalizePath(node.path)
    if (norm === targetDir) return node.children ?? []
    if (targetDir.startsWith(`${norm}/`) && Array.isArray(node.children)) {
      const found = findMatchingSubtree(node.children, targetDir)
      if (found.length > 0) return found
    }
  }
  return []
}

async function discoverAllChapterFiles(
  root: string,
  fileTree: readonly FileNode[] | undefined,
  listDir: (path: string) => Promise<FileNode[]>,
): Promise<DiscoveredChapterCandidate[]> {
  const byPath = new Map<string, DiscoveredChapterCandidate>()

  if (fileTree && fileTree.length > 0) {
    for (const relDir of CHAPTER_ROOT_CANDIDATES) {
      const subtree = findMatchingSubtree(fileTree, `${root}/${relDir}`)
      if (subtree.length > 0) {
        collectMarkdownNodesFromTree(subtree, byPath)
      }
    }
  }

  for (const relDir of CHAPTER_ROOT_CANDIDATES) {
    const dirPath = `${root}/${relDir}`
    try {
      const entries = await listDir(dirPath)
      if (Array.isArray(entries) && entries.length > 0) {
        collectMarkdownNodesFromTree(entries, byPath)
      }
    } catch (err) {
      if (!isMissingPathError(err)) {
        logger.warn("workbench-production-cockpit", "listDirectory failed for chapter dir", {
          dirPath,
          error: toErrorMessage(err),
        })
      }
    }
  }

  return [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path))
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let cursor = 0
  const runnerCount = Math.max(1, Math.min(concurrency, items.length))
  const runners = Array.from({ length: runnerCount }, async () => {
    while (cursor < items.length) {
      const index = cursor
      cursor += 1
      results[index] = await worker(items[index]!, index)
    }
  })
  await Promise.all(runners)
  return results
}

function resolveVolumeNumberFromBlueprint(
  chapterNumber: number,
  blueprint: PacingBlueprintStore | null,
): number | undefined {
  if (!blueprint || blueprint.volumes.length === 0) return undefined
  const hit = blueprint.volumes.find(
    (vol) => chapterNumber >= vol.startChapter && chapterNumber <= vol.plannedEndChapter,
  )
  return hit?.volumeNumber
}

function deriveVolumeTargets(
  chapters: readonly ProductionChapterRecord[],
  blueprint: PacingBlueprintStore | null,
  chapterTargetWords: number,
): ProductionVolumeTarget[] {
  if (blueprint && blueprint.volumes.length > 0) {
    return [...blueprint.volumes]
      .sort((a, b) => a.volumeNumber - b.volumeNumber)
      .map((vol) => {
        const plannedChapters = Math.max(1, vol.plannedEndChapter - vol.startChapter + 1)
        const targetWords =
          typeof vol.targetWordCount === "number" &&
          Number.isFinite(vol.targetWordCount) &&
          vol.targetWordCount > 0
            ? Math.round(vol.targetWordCount)
            : plannedChapters * chapterTargetWords
        return {
          volumeNumber: vol.volumeNumber,
          title: vol.title?.trim() || `Vol.${vol.volumeNumber}`,
          targetWords,
          plannedChapters,
          startChapter: vol.startChapter,
          endChapter: vol.plannedEndChapter,
        }
      })
  }

  if (chapters.length === 0) return []

  const groups = new Map<number, ProductionChapterRecord[]>()
  for (const ch of chapters) {
    const volNum = ch.volumeNumber ?? 1
    const bucket = groups.get(volNum)
    if (bucket) bucket.push(ch)
    else groups.set(volNum, [ch])
  }

  return [...groups.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([volumeNumber, items]) => {
      const sortedNumbers = items.map((item) => item.chapterNumber).sort((a, b) => a - b)
      const plannedChapters = Math.max(items.length, MIN_DERIVED_VOLUME_CHAPTERS)
      const actualWords = items.reduce((sum, item) => sum + Math.max(0, item.words), 0)
      const targetWords = Math.max(plannedChapters * chapterTargetWords, actualWords, chapterTargetWords)
      return {
        volumeNumber,
        title: `Vol.${volumeNumber}`,
        targetWords,
        plannedChapters,
        startChapter: sortedNumbers[0],
        endChapter: sortedNumbers[sortedNumbers.length - 1],
      }
    })
}

async function resolveDefaultDeps(
  overrides?: Partial<WorkbenchProductionCockpitLoaderDeps>,
): Promise<WorkbenchProductionCockpitLoaderDeps> {
  const needsChapterMod =
    !overrides?.listChapterDrafts || !overrides?.getDraftGateStatus || !overrides?.readDraftChapterNumber
  const needsPlanningMod = !overrides?.loadPacingBlueprint

  const [chapterMod, planningMod] = await Promise.all([
    needsChapterMod ? import("@/lib/novel/chapter") : Promise.resolve(null),
    needsPlanningMod ? import("@/lib/novel/planning") : Promise.resolve(null),
  ])

  return {
    listDirectory: overrides?.listDirectory ?? listDirectory,
    readFile: overrides?.readFile ?? readFile,
    getFileModifiedTime: overrides?.getFileModifiedTime ?? getFileModifiedTime,
    listChapterDrafts: overrides?.listChapterDrafts ?? chapterMod!.listChapterDrafts,
    getDraftGateStatus: overrides?.getDraftGateStatus ?? chapterMod!.getDraftGateStatus,
    readDraftChapterNumber: overrides?.readDraftChapterNumber ?? chapterMod!.readDraftChapterNumber,
    loadPacingBlueprint: overrides?.loadPacingBlueprint ?? planningMod!.loadPacingBlueprint,
  }
}

async function loadDraftMtimeIndex(
  root: string,
  listDir: (path: string) => Promise<FileNode[]>,
): Promise<Map<string, number>> {
  const index = new Map<string, number>()
  const draftsPath = `${root}/.qm-drafts`
  try {
    const entries = await listDir(draftsPath)
    if (!Array.isArray(entries)) return index
    for (const entry of entries) {
      if (entry.is_dir) continue
      if (typeof entry.mtime_ms === "number" && Number.isFinite(entry.mtime_ms) && entry.mtime_ms > 0) {
        index.set(normalizePath(entry.path), entry.mtime_ms)
      }
    }
  } catch (err) {
    if (!isMissingPathError(err)) {
      logger.warn("workbench-production-cockpit", "listDirectory failed for .qm-drafts", {
        draftsPath,
        error: toErrorMessage(err),
      })
    }
  }
  return index
}

function resolveDraftTimestampMs(
  draftPath: string,
  createdAt: number | undefined,
  mtimeIndex: ReadonlyMap<string, number>,
): number | undefined {
  const fromDir = mtimeIndex.get(draftPath)
  if (fromDir !== undefined) return fromDir
  if (typeof createdAt === "number" && Number.isFinite(createdAt) && createdAt > 0) {
    return createdAt
  }
  return undefined
}

async function resolveSafeFileMtime(
  path: string,
  presetMtimeMs: number | undefined,
  getMtime: (path: string) => Promise<number>,
  logKind: "chapter" | "draft",
): Promise<number | undefined> {
  if (presetMtimeMs !== undefined) return presetMtimeMs
  try {
    const statMtime = await getMtime(path)
    if (Number.isFinite(statMtime) && statMtime > 0) return statMtime
  } catch (err) {
    if (logKind === "chapter" || !isMissingPathError(err)) {
      logger.warn("workbench-production-cockpit", `getFileModifiedTime failed for ${logKind}`, {
        path,
        error: toErrorMessage(err),
      })
    }
  }
  return undefined
}

function readFrontmatterString(
  fm: Record<string, unknown> | null,
  keys: readonly string[],
): string | undefined {
  if (!fm) return undefined
  for (const key of keys) {
    const val = fm[key]
    if (typeof val === "string" && val.trim()) return val.trim()
  }
  return undefined
}

function readFrontmatterPositiveInt(
  fm: Record<string, unknown> | null,
  keys: readonly string[],
): number | undefined {
  if (!fm) return undefined
  for (const key of keys) {
    const parsed = parsePositiveInt(fm[key])
    if (parsed !== undefined) return parsed
  }
  return undefined
}

async function loadSingleChapterRecord(
  candidate: DiscoveredChapterCandidate,
  index: number,
  blueprint: PacingBlueprintStore | null,
  deps: Pick<WorkbenchProductionCockpitLoaderDeps, "readFile" | "getFileModifiedTime">,
): Promise<ProductionChapterRecord | null> {
  let content = ""
  try {
    content = await deps.readFile(candidate.path)
  } catch (err) {
    logger.warn("workbench-production-cockpit", "readFile failed for chapter", {
      path: candidate.path,
      error: toErrorMessage(err),
    })
    return null
  }

  const mtimeMs = await resolveSafeFileMtime(
    candidate.path,
    candidate.mtimeMs,
    deps.getFileModifiedTime,
    "chapter",
  )
  const parsed = parseFrontmatter(content)
  const fm = parsed.frontmatter as Record<string, unknown> | null
  const stem = candidate.name.replace(/\.md$/i, "")
  const chapterNumber =
    readFrontmatterPositiveInt(fm, ["chapter_number", "chapterNumber"]) ??
    parseChapterNumber(stem) ??
    index + 1
  const title =
    readFrontmatterString(fm, ["title"]) ??
    extractHeadingTitle(parsed.body) ??
    (stem || getFileName(candidate.path))
  const volumeNumber =
    readFrontmatterPositiveInt(fm, ["volume_number", "volumeNumber", "volume"]) ??
    inferVolumeFromPath(candidate.path) ??
    resolveVolumeNumberFromBlueprint(chapterNumber, blueprint) ??
    1
  const updatedAt = readFrontmatterString(fm, ["updated_at", "updatedAt"])

  return {
    chapterNumber,
    title,
    volumeNumber,
    words: countBodyWords(parsed.body),
    ...(mtimeMs !== undefined ? { mtimeMs } : {}),
    ...(updatedAt ? { updatedAt } : {}),
    status: "published",
  }
}

async function buildDraftCockpitOutputs(params: {
  readonly root: string
  readonly rawDrafts: readonly CockpitChapterDraftLike[]
  readonly publishedChapterNumbers: ReadonlySet<number>
  readonly draftMtimeIndex: ReadonlyMap<string, number>
  readonly blueprint: PacingBlueprintStore | null
  readonly deps: Pick<
    WorkbenchProductionCockpitLoaderDeps,
    "getFileModifiedTime" | "getDraftGateStatus" | "readDraftChapterNumber"
  >
}): Promise<{
  readonly drafts: readonly DraftArtifactEntry[]
  readonly unpromotedChapters: readonly ProductionChapterRecord[]
}> {
  const { root, rawDrafts, publishedChapterNumbers, draftMtimeIndex, blueprint, deps } = params
  const draftEntries: DraftArtifactEntry[] = []
  const unpromotedByChapter = new Map<number, { record: ProductionChapterRecord; sortTime: number }>()

  for (const draft of rawDrafts) {
    const draftPath = normalizePath(`${root}/.qm-drafts/${draft.id}.md`)
    const presetMtime = resolveDraftTimestampMs(draftPath, draft.createdAt, draftMtimeIndex)
    const mtimeMs = await resolveSafeFileMtime(draftPath, presetMtime, deps.getFileModifiedTime, "draft")
    const chapterNumber = deps.readDraftChapterNumber(draft.chapterName)
    const words = countBodyWords(draft.content)
    const normalizedStatus = draft.status === "failed" ? "archived" : draft.status
    const updatedAt =
      mtimeMs !== undefined ? new Date(mtimeMs).toISOString() : undefined

    draftEntries.push({
      id: draft.id,
      filePath: draftPath,
      fileName: `${draft.id}.md`,
      ...(chapterNumber !== undefined ? { chapterNumber } : {}),
      chapterName: draft.chapterName,
      words,
      ...(mtimeMs !== undefined ? { mtimeMs } : {}),
      ...(updatedAt ? { updatedAt } : {}),
      status: normalizedStatus,
    })

    const isUnpromoted =
      draft.status !== "saved" &&
      draft.status !== "failed" &&
      chapterNumber !== undefined &&
      !publishedChapterNumbers.has(chapterNumber)
    if (!isUnpromoted) continue

    const gateStatus = deps.getDraftGateStatus(draft)
    const chapterStatus: ProductionChapterRecord["status"] =
      gateStatus === "passed" ? "buffered" : "draft"
    const sortTime = mtimeMs ?? 0
    const existing = unpromotedByChapter.get(chapterNumber)
    if (!existing || sortTime >= existing.sortTime) {
      unpromotedByChapter.set(chapterNumber, {
        sortTime,
        record: {
          chapterNumber,
          title: draft.chapterName,
          volumeNumber: resolveVolumeNumberFromBlueprint(chapterNumber, blueprint) ?? 1,
          words,
          ...(mtimeMs !== undefined ? { mtimeMs } : {}),
          ...(updatedAt ? { updatedAt } : {}),
          status: chapterStatus,
        },
      })
    }
  }

  return {
    drafts: draftEntries,
    unpromotedChapters: [...unpromotedByChapter.values()].map((item) => item.record),
  }
}

/**
 * 从 `novelConfig` 推导驾驶舱默认日更目标字数（优先显式配置，否则复用单章目标字数）。
 */
export function resolveCockpitInitialDailyTargetWords(novelConfig?: NovelConfig | null): number {
  const maybeDaily = (novelConfig as { dailyTargetWords?: unknown } | null | undefined)?.dailyTargetWords
  const candidate =
    typeof maybeDaily === "number" && Number.isFinite(maybeDaily) && maybeDaily > 0
      ? maybeDaily
      : typeof novelConfig?.chapterTargetChars === "number" &&
          Number.isFinite(novelConfig.chapterTargetChars) &&
          novelConfig.chapterTargetChars > 0
        ? novelConfig.chapterTargetChars
        : DEFAULT_DAILY_TARGET_FALLBACK
  return Math.min(MAX_DAILY_TARGET_FALLBACK, Math.max(MIN_DAILY_TARGET_FALLBACK, Math.round(candidate)))
}

/**
 * 按需加载当前项目的真实产能数据（全量正式章节、卷目标、`.qm-drafts/` 存稿与超龄草稿）。
 */
export async function loadWorkbenchProductionCockpitData(
  projectPath: string,
  options?: LoadWorkbenchProductionCockpitOptions,
): Promise<WorkbenchProductionCockpitData> {
  const root = normalizePath(projectPath).trim().replace(/\/+$/, "")
  if (!root) return EMPTY_WORKBENCH_PRODUCTION_COCKPIT_DATA

  const deps = await resolveDefaultDeps(options?.deps)
  const chapterTargetWords =
    typeof options?.chapterTargetChars === "number" &&
    Number.isFinite(options.chapterTargetChars) &&
    options.chapterTargetChars > 0
      ? Math.round(options.chapterTargetChars)
      : DEFAULT_CHAPTER_TARGET_WORDS

  const [discoveredFiles, blueprint, rawDrafts, draftMtimeIndex] = await Promise.all([
    discoverAllChapterFiles(root, options?.fileTree, deps.listDirectory),
    deps.loadPacingBlueprint(root).catch((err: unknown) => {
      logger.warn("workbench-production-cockpit", "loadPacingBlueprint failed", {
        projectPath: root,
        error: toErrorMessage(err),
      })
      return null
    }),
    deps.listChapterDrafts(root).catch((err: unknown) => {
      logger.warn("workbench-production-cockpit", "listChapterDrafts failed", {
        projectPath: root,
        error: toErrorMessage(err),
      })
      return [] as CockpitChapterDraftLike[]
    }),
    loadDraftMtimeIndex(root, deps.listDirectory),
  ])

  const loadedChapters = await mapWithConcurrency(
    discoveredFiles,
    READ_CONCURRENCY,
    (candidate, index) => loadSingleChapterRecord(candidate, index, blueprint, deps),
  )
  const publishedChapters = loadedChapters
    .filter((item): item is ProductionChapterRecord => item !== null)
    .sort((a, b) => a.chapterNumber - b.chapterNumber)

  const draftOutputs = await buildDraftCockpitOutputs({
    root,
    rawDrafts,
    publishedChapterNumbers: new Set(publishedChapters.map((ch) => ch.chapterNumber)),
    draftMtimeIndex,
    blueprint,
    deps,
  })

  const allChapters: ProductionChapterRecord[] = [
    ...publishedChapters,
    ...draftOutputs.unpromotedChapters,
  ].sort((a, b) => a.chapterNumber - b.chapterNumber)

  return {
    chapters: allChapters,
    volumes: deriveVolumeTargets(allChapters, blueprint, chapterTargetWords),
    drafts: draftOutputs.drafts,
  }
}

/**
 * 复用既有 `discardChapterDraft` 非破坏性归档 `.qm-drafts/` 超龄草稿（严禁物理硬删）。
 */
export async function archiveWorkbenchStaleDraft(
  projectPath: string,
  artifact: Pick<StaleDraftArtifact, "id">,
  deps?: { discardChapterDraft?: (projectPath: string, draftId: string) => Promise<void> },
): Promise<void> {
  const root = normalizePath(projectPath).trim().replace(/\/+$/, "")
  if (!root) {
    throw new Error("Project path is required to archive stale draft")
  }
  const discard =
    deps?.discardChapterDraft ?? (await import("@/lib/novel/chapter")).discardChapterDraft
  await discard(root, artifact.id)
}
