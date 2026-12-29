// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * W2-1: Staging 双槽可续传记忆重建。
 *
 * 1. 前置 Draft-first 锁检：存在未完成 pending/confirming 写盘事务时拒绝启动重建；
 * 2. 所有 9 项 fold_rebuildable 投影与结构化记忆文档先在 `.novel/.rebuild-staging/<jobId>/`
 *    按章记录 `chapterDigest` 断点暂存，支持中途异常后精确续传；
 * 3. 全部校验通过后经 `writeFilesAtomic` 一次性批量原子切换至正式层，中途失败零污染正式层。
 */

import {
  createDirectory,
  readFile,
  writeFileAtomic,
  writeFilesAtomic,
} from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import { loadNovelSessionStatus, type NovelSessionStatus } from "../novel-session-status"
import {
  DOMAIN_SLICE_SPECS,
  buildDomainContainerLiveBatch,
  domainContainerPath,
  findDomainSliceSpecByLegacyFile,
  type DomainSliceBatchEntry,
} from "../domain-store-containers"
import { applyStoreArrayFieldCaps, isDefaultMissingFileError } from "../projection-store"
import type { CharacterStateStore } from "../character/character-state"
import {
  buildStructuredMemoryDocuments,
  type FoldConflictDocumentEntry,
} from "./memory-rebuild"
import { computeSourceReceiptHash } from "./source-taint-tracker"
import {
  PROJECTION_REGISTRY,
  type ProjectionFoldContext,
  type ProjectionRegistryEntry,
  withProjectionStoreWriteLock,
} from "../projection-status-ledger"
import { loadValidMemorySnapshots } from "../chapter/chapter-ingest-history"
import type { ChapterSnapshot } from "../chapter/chapter-ingest"

export interface StagedChapterDigest {
  chapterNumber: number
  digest: string
}

export interface StagedRebuildManifest {
  schemaVersion: 1
  jobId: string
  status: "staging" | "verified" | "committed"
  totalChapters: number
  completedChapterCount: number
  chapterDigests: StagedChapterDigest[]
  stagedProjectionIds: string[]
  payloadDigest?: string
  updatedAt: string
}

export interface StagedRebuildPayloadCache {
  schemaVersion: 1
  completedChapterCount: number
  lastChapterDigest: string
  stores: Record<string, unknown>
}

export interface StagedRebuildResult {
  jobId: string
  resumedFromChapter: number
  processedChapters: number
  rebuiltProjectionIds: string[]
  writtenLivePaths: string[]
  manifestPath: string
  snapshots: ChapterSnapshot[]
}

export interface StagedMemoryRebuildDeps {
  loadStatus?: (projectPath: string) => Promise<NovelSessionStatus | null>
  readFile?: (path: string) => Promise<string>
  writeFileAtomic?: (path: string, contents: string) => Promise<void>
  writeFilesAtomic?: (files: Array<[string, string]>) => Promise<void>
  createDirectory?: (path: string) => Promise<void>
  loadSnapshots?: (
    projectPath: string,
    latestSnapshot?: ChapterSnapshot,
  ) => Promise<ChapterSnapshot[]>
}

export interface StagedMemoryRebuildOptions {
  jobId?: string
  now?: string
  onlyIds?: ReadonlySet<string>
  latestSnapshot?: ChapterSnapshot
  snapshots?: ChapterSnapshot[]
  resume?: boolean
  onChapterStaged?: (snapshot: ChapterSnapshot, chapterIndex: number) => Promise<void> | void
  deps?: StagedMemoryRebuildDeps
}

export class RebuildBlockedByPendingWritebackError extends Error {
  readonly reasons: string[]

  constructor(reasons: string[]) {
    super(`存在未完成的写盘或待审草稿事务，拒绝启动记忆重建：${reasons.join("；")}`)
    this.name = "RebuildBlockedByPendingWritebackError"
    this.reasons = reasons
  }
}

function sanitizeJobId(raw: string): string {
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9_-]/g, "-")
  return cleaned || "default"
}

export function rebuildStagingDirPath(projectPath: string, jobId: string): string {
  const cleanProj = normalizePath(projectPath).replace(/\/+$/, "")
  return `${cleanProj}/.novel/.rebuild-staging/${sanitizeJobId(jobId)}`
}

export function rebuildStagingManifestPath(projectPath: string, jobId: string): string {
  return `${rebuildStagingDirPath(projectPath, jobId)}/manifest.json`
}

function rebuildStagingPayloadsPath(projectPath: string, jobId: string): string {
  return `${rebuildStagingDirPath(projectPath, jobId)}/payloads.staged`
}

/** 校验 `.novel/status.json` 中是否存在进行中或待确认的写盘事务（Draft-first 硬边界）。 */
export function collectPendingWritebackReasons(status: NovelSessionStatus | null): string[] {
  if (!status) return []
  const reasons: string[] = []
  if (status.status === "running") {
    reasons.push("当前存在运行中的深章写盘会话")
  }
  const draftStatus = status.draft?.draft_status
  if (draftStatus === "pending" || draftStatus === "ready") {
    reasons.push(`草稿 ${status.draft.draft_id || "active"} 处于 ${draftStatus} 状态`)
  }
  const externalStates = status.external_draft_states
  if (externalStates) {
    for (const [draftId, entry] of Object.entries(externalStates)) {
      if (entry.draft_status === "pending" || entry.draft_status === "ready") {
        reasons.push(`外部草稿 ${draftId} 尚待确认`)
      }
    }
  }
  return reasons
}

export async function assertNoPendingWritebackForRebuild(
  projectPath: string,
  loadStatus: (projectPath: string) => Promise<NovelSessionStatus | null> = loadNovelSessionStatus,
): Promise<void> {
  const status = await loadStatus(normalizePath(projectPath))
  const reasons = collectPendingWritebackReasons(status)
  if (reasons.length > 0) {
    throw new RebuildBlockedByPendingWritebackError(reasons)
  }
}

export function computeSnapshotChapterDigest(snapshot: ChapterSnapshot): string {
  return computeSourceReceiptHash([
    {
      sourceId: `snapshot:${snapshot.chapterNumber}:${snapshot.snapshotId ?? "none"}`,
      versionOrHash: JSON.stringify(snapshot),
      chapterNumber: snapshot.chapterNumber,
    },
  ])
}

interface StoreProjectionItem {
  id: string
  file: string
  entry: ProjectionRegistryEntry
}

function collectStoreProjectionItems(onlyIds?: ReadonlySet<string>): StoreProjectionItem[] {
  const items: StoreProjectionItem[] = []
  for (const [id, entry] of Object.entries(PROJECTION_REGISTRY)) {
    if (!entry.rebuildable || !entry.file) continue
    if (onlyIds && !onlyIds.has(id)) continue
    if (!entry.createEmpty || !entry.applyToStore) continue
    items.push({ id, file: entry.file, entry })
  }
  return items
}

function computePayloadCacheDigest(rawPayloadsJson: string): string {
  return computeSourceReceiptHash([{ sourceId: "rebuild:payloads", versionOrHash: rawPayloadsJson }])
}

function parseJsonPlainObject(raw: string): Record<string, unknown> | null {
  if (typeof raw !== "string" || raw.trim().length === 0) return null
  const parsed = JSON.parse(raw.replace(/^\uFEFF/, "")) as unknown
  return parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : null
}

async function readJsonObjectOrNull(
  filePath: string,
  warnLabel: string,
  readFileFn: (path: string) => Promise<string>,
): Promise<Record<string, unknown> | null> {
  try {
    return parseJsonPlainObject(await readFileFn(filePath))
  } catch (err) {
    if (!isDefaultMissingFileError(err)) {
      logger.warn("memory-rebuild-staging", warnLabel, {
        filePath,
        error: toErrorMessage(err),
      })
    }
    return null
  }
}

async function readSlicePayloadWithContainerFallback(
  pp: string,
  legacyFile: string,
  readFileFn: (path: string) => Promise<string>,
): Promise<Record<string, unknown> | null> {
  const spec = findDomainSliceSpecByLegacyFile(legacyFile)
  if (spec) {
    const container = await readJsonObjectOrNull(
      domainContainerPath(pp, spec.containerFile),
      `failed to read domain container slice ${spec.sliceKey} (falling back to legacy)`,
      readFileFn,
    )
    const slice = container?.[spec.sliceKey]
    if (slice && typeof slice === "object" && !Array.isArray(slice)) {
      return slice as Record<string, unknown>
    }
  }
  return readJsonObjectOrNull(
    `${pp}/.novel/${legacyFile}`,
    "failed to read legacy slice payload",
    readFileFn,
  )
}

async function preserveCognitionTelemetryBuckets(
  pp: string,
  stores: Record<string, unknown>,
  readFileFn: (path: string) => Promise<string>,
): Promise<void> {
  const rebuilt = stores.cognition
  if (!rebuilt || typeof rebuilt !== "object" || Array.isArray(rebuilt)) return
  // #161.1：优先从合并域容器 .novel/characters-store.json#cognitionState 读取遥测桶，缺失时回退旧单文件。
  const existing = await readSlicePayloadWithContainerFallback(
    pp,
    DOMAIN_SLICE_SPECS.cognitionState.legacyFile,
    readFileFn,
  )
  if (!existing) return
  const merged: Record<string, unknown> = { ...(rebuilt as Record<string, unknown>) }
  for (const key of ["routingROIBuckets", "exemplarABuckets", "rewriteRateABuckets"] as const) {
    if (merged[key] === undefined && Array.isArray(existing[key])) {
      merged[key] = [...existing[key]]
    }
  }
  stores.cognition = merged
}

async function applyManualOverlaysToRebuiltStores(
  pp: string,
  items: readonly StoreProjectionItem[],
  stores: Record<string, unknown>,
  snapshots: ChapterSnapshot[],
  foldCtx: ProjectionFoldContext,
  readFileFn: (path: string) => Promise<string>,
  useEntryLoader: boolean,
): Promise<void> {
  for (const item of items) {
    if (!item.entry.preserveManualOverlay) continue
    try {
      let live: unknown = await readSlicePayloadWithContainerFallback(pp, item.file, readFileFn)
      if (live === null && useEntryLoader && item.entry.load) {
        live = await item.entry.load(pp)
      }
      stores[item.id] = item.entry.preserveManualOverlay(live, stores[item.id], snapshots, foldCtx)
    } catch (err) {
      logger.warn("memory-rebuild-staging", `preserveManualOverlay failed for ${item.id}, using pure replay`, {
        error: toErrorMessage(err),
      })
    }
  }
}

async function readOptionalFoldConflicts(
  pp: string,
  readFileFn: (path: string) => Promise<string>,
): Promise<FoldConflictDocumentEntry[] | undefined> {
  const conflictPath = `${pp}/.novel/fold-conflicts.jsonl`
  try {
    const raw = await readFileFn(conflictPath)
    if (typeof raw !== "string" || !raw.trim()) return undefined
    const records: FoldConflictDocumentEntry[] = []
    for (const line of raw.split("\n")) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        const parsed = JSON.parse(trimmed) as FoldConflictDocumentEntry
        if (parsed && typeof parsed === "object") records.push(parsed)
      } catch (parseErr) {
        logger.warn("memory-rebuild-staging", "skip malformed fold-conflicts.jsonl line", {
          error: toErrorMessage(parseErr),
        })
      }
    }
    return records.length > 0 ? records : undefined
  } catch (err) {
    if (!isDefaultMissingFileError(err)) {
      logger.warn("memory-rebuild-staging", "failed to read fold-conflicts.jsonl (non-fatal)", {
        conflictPath,
        error: toErrorMessage(err),
      })
    }
    return undefined
  }
}

function validateStagedManifestForResume(
  manifest: Partial<StagedRebuildManifest>,
  expectedDigests: readonly StagedChapterDigest[],
  projectionIds: readonly string[],
): { count: number; payloadDigest: string } | null {
  if (
    manifest.schemaVersion !== 1
    || manifest.status !== "staging"
    || !Array.isArray(manifest.chapterDigests)
    || !Array.isArray(manifest.stagedProjectionIds)
    || typeof manifest.payloadDigest !== "string"
    || !manifest.payloadDigest
  ) {
    return null
  }
  const sameProjections =
    manifest.stagedProjectionIds.length === projectionIds.length
    && manifest.stagedProjectionIds.every((id, idx) => id === projectionIds[idx])
  if (!sameProjections) return null

  const count = Math.min(manifest.chapterDigests.length, expectedDigests.length)
  if (manifest.completedChapterCount !== count) return null
  for (let i = 0; i < count; i += 1) {
    const saved = manifest.chapterDigests[i]
    const expected = expectedDigests[i]!
    if (!saved || saved.chapterNumber !== expected.chapterNumber || saved.digest !== expected.digest) {
      return null
    }
  }
  return { count, payloadDigest: manifest.payloadDigest }
}

async function tryResumeStagingState(
  manifestPath: string,
  payloadsPath: string,
  expectedDigests: readonly StagedChapterDigest[],
  projectionIds: readonly string[],
  readFileFn: (path: string) => Promise<string>,
): Promise<{ completedCount: number; stores: Record<string, unknown> } | null> {
  try {
    const rawManifest = await readFileFn(manifestPath)
    const manifest = JSON.parse(rawManifest) as Partial<StagedRebuildManifest>
    const validated = validateStagedManifestForResume(manifest, expectedDigests, projectionIds)
    if (!validated) return null

    const rawPayloads = await readFileFn(payloadsPath)
    if (computePayloadCacheDigest(rawPayloads) !== validated.payloadDigest) {
      return null
    }
    const payloads = JSON.parse(rawPayloads) as Partial<StagedRebuildPayloadCache>
    const expectedLastDigest =
      validated.count > 0 ? expectedDigests[validated.count - 1]!.digest : ""
    if (
      payloads.schemaVersion !== 1
      || payloads.completedChapterCount !== validated.count
      || payloads.lastChapterDigest !== expectedLastDigest
      || !payloads.stores
      || typeof payloads.stores !== "object"
    ) {
      return null
    }
    return { completedCount: validated.count, stores: { ...payloads.stores } }
  } catch (err) {
    logger.warn("memory-rebuild-staging", "staging resume unavailable, restarting fresh", {
      manifestPath,
      error: toErrorMessage(err),
    })
    return null
  }
}

function initEmptyStores(
  items: readonly StoreProjectionItem[],
  foldCtx: ProjectionFoldContext,
): Record<string, unknown> {
  const stores: Record<string, unknown> = {}
  for (const item of items) {
    stores[item.id] = item.entry.createEmpty!(foldCtx)
  }
  return stores
}

async function buildVerifiedLiveBatch(
  pp: string,
  items: readonly StoreProjectionItem[],
  stores: Record<string, unknown>,
  snapshots: ChapterSnapshot[],
  includeStructuredMemory: boolean,
  readFileFn: (path: string) => Promise<string>,
): Promise<Array<[string, string]>> {
  const liveBatch: Array<[string, string]> = []
  const containerEntries: DomainSliceBatchEntry[] = []

  for (const item of items) {
    const sliceSpec = findDomainSliceSpecByLegacyFile(item.file)
    if (sliceSpec) {
      containerEntries.push({ sliceKey: sliceSpec.sliceKey, store: stores[item.id] })
      continue
    }
    const capped = applyStoreArrayFieldCaps(item.file, stores[item.id])
    const serialized = JSON.stringify(capped, null, 2)
    // 切换正式层前强制回读校验 JSON 可解析性
    JSON.parse(serialized)
    liveBatch.push([`${pp}/.novel/${item.file}`, serialized])
  }

  if (containerEntries.length > 0) {
    const containerBatch = await buildDomainContainerLiveBatch(pp, containerEntries, readFileFn)
    liveBatch.push(...containerBatch)
  }

  if (includeStructuredMemory) {
    const rebuiltCharStates = stores.character_state as CharacterStateStore | undefined
    const liveCharacterStates =
      rebuiltCharStates && Array.isArray(rebuiltCharStates.characters)
        ? rebuiltCharStates
        : ((await readSlicePayloadWithContainerFallback(
            pp,
            DOMAIN_SLICE_SPECS.characterStates.legacyFile,
            readFileFn,
          )) as CharacterStateStore | null) ?? undefined
    const foldConflicts = await readOptionalFoldConflicts(pp, readFileFn)
    const docs = buildStructuredMemoryDocuments(snapshots, {
      ...(liveCharacterStates ? { liveCharacterStates } : {}),
      ...(foldConflicts ? { foldConflicts } : {}),
    })
    for (const [fileName, content] of Object.entries(docs)) {
      liveBatch.push([`${pp}/wiki/memory/${fileName}`, content])
    }
  }
  return liveBatch
}

/**
 * 执行 Staging 双槽可续传记忆重建：
 * - 先校验 Draft-first 无在途写盘事务；
 * - 逐章在 `.novel/.rebuild-staging/<jobId>/` 记录 `chapterDigest` 与暂存状态；
 * - 全部校验完成后通过 `writeFilesAtomic` 一次性批量原子切换至正式层。
 */
export async function runStagedMemoryRebuild(
  projectPath: string,
  options: StagedMemoryRebuildOptions = {},
): Promise<StagedRebuildResult> {
  const pp = normalizePath(projectPath)
  const deps = options.deps ?? {}
  const loadStatusFn = deps.loadStatus ?? loadNovelSessionStatus
  const readFileFn = deps.readFile ?? readFile
  const writeFileAtomicFn = deps.writeFileAtomic ?? writeFileAtomic
  const writeFilesAtomicFn = deps.writeFilesAtomic ?? writeFilesAtomic
  const createDirectoryFn = deps.createDirectory ?? createDirectory
  const loadSnapshotsFn =
    deps.loadSnapshots
    ?? ((p, latest) => loadValidMemorySnapshots(p, latest, { failOnUnreadableChapter: true }))

  return withProjectionStoreWriteLock(pp, async () => {
    await assertNoPendingWritebackForRebuild(pp, loadStatusFn)

    const rawSnapshots = options.snapshots ?? (await loadSnapshotsFn(pp, options.latestSnapshot))
    const snapshots = [...rawSnapshots].sort((a, b) => a.chapterNumber - b.chapterNumber)
    const foldCtx: ProjectionFoldContext = { now: options.now ?? "" }
    const jobId = sanitizeJobId(options.jobId ?? "default")
    const stagingDir = rebuildStagingDirPath(pp, jobId)
    const manifestPath = rebuildStagingManifestPath(pp, jobId)
    const payloadsPath = rebuildStagingPayloadsPath(pp, jobId)

    const items = collectStoreProjectionItems(options.onlyIds)
    const projectionIds = items.map((item) => item.id)
    const includeStructuredMemory = !options.onlyIds || options.onlyIds.has("summary_structured_memory")
    const expectedDigests = snapshots.map((snap) => ({
      chapterNumber: snap.chapterNumber,
      digest: computeSnapshotChapterDigest(snap),
    }))

    await createDirectoryFn(stagingDir)

    let stores = initEmptyStores(items, foldCtx)
    let startIndex = 0
    if (options.resume !== false) {
      const resumed = await tryResumeStagingState(
        manifestPath,
        payloadsPath,
        expectedDigests,
        projectionIds,
        readFileFn,
      )
      if (resumed) {
        stores = resumed.stores
        startIndex = resumed.completedCount
      }
    }

    const completedDigests: StagedChapterDigest[] = expectedDigests.slice(0, startIndex)
    for (let idx = startIndex; idx < snapshots.length; idx += 1) {
      const snapshot = snapshots[idx]!
      for (const item of items) {
        stores[item.id] = item.entry.applyToStore!(stores[item.id], snapshot, foldCtx)
      }
      await options.onChapterStaged?.(snapshot, idx)
      completedDigests.push(expectedDigests[idx]!)

      const payloadsJson = JSON.stringify({
        schemaVersion: 1,
        completedChapterCount: completedDigests.length,
        lastChapterDigest: expectedDigests[idx]!.digest,
        stores,
      } satisfies StagedRebuildPayloadCache)
      const checkpointManifest: StagedRebuildManifest = {
        schemaVersion: 1,
        jobId,
        status: "staging",
        totalChapters: snapshots.length,
        completedChapterCount: completedDigests.length,
        chapterDigests: [...completedDigests],
        stagedProjectionIds: projectionIds,
        payloadDigest: computePayloadCacheDigest(payloadsJson),
        updatedAt: options.now || new Date().toISOString(),
      }
      await writeFilesAtomicFn([
        [payloadsPath, payloadsJson],
        [manifestPath, JSON.stringify(checkpointManifest, null, 2)],
      ])
    }

    await applyManualOverlaysToRebuiltStores(
      pp,
      items,
      stores,
      snapshots,
      foldCtx,
      readFileFn,
      deps.readFile === undefined,
    )
    await preserveCognitionTelemetryBuckets(pp, stores, readFileFn)
    const liveBatch = await buildVerifiedLiveBatch(
      pp,
      items,
      stores,
      snapshots,
      includeStructuredMemory,
      readFileFn,
    )
    const verifiedManifest: StagedRebuildManifest = {
      schemaVersion: 1,
      jobId,
      status: "verified",
      totalChapters: snapshots.length,
      completedChapterCount: completedDigests.length,
      chapterDigests: completedDigests,
      stagedProjectionIds: projectionIds,
      updatedAt: options.now || new Date().toISOString(),
    }
    await writeFileAtomicFn(manifestPath, JSON.stringify(verifiedManifest, null, 2))

    if (liveBatch.length > 0) {
      await createDirectoryFn(`${pp}/.novel`)
      if (includeStructuredMemory) {
        await createDirectoryFn(`${pp}/wiki/memory`)
      }
      await writeFilesAtomicFn(liveBatch)
    }

    const committedManifest: StagedRebuildManifest = {
      ...verifiedManifest,
      status: "committed",
      updatedAt: options.now || new Date().toISOString(),
    }
    await writeFileAtomicFn(manifestPath, JSON.stringify(committedManifest, null, 2))

    const rebuiltProjectionIds = includeStructuredMemory
      ? [...projectionIds, "summary_structured_memory"]
      : projectionIds

    return {
      jobId,
      resumedFromChapter: startIndex > 0 ? snapshots[startIndex - 1]!.chapterNumber : 0,
      processedChapters: snapshots.length - startIndex,
      rebuiltProjectionIds,
      writtenLivePaths: liveBatch.map(([path]) => path),
      manifestPath,
      snapshots,
    }
  })
}
