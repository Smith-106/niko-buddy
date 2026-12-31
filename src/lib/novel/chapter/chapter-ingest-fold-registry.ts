/**
 * chapter-ingest 拆分 W3：fold 注册表与派生重建。
 *
 * 承载 PROJECTION_REGISTRY 的 fold 机制（`storeEntry` 工厂 / 别名表解析 /
 * rebuild / failed 自愈 / 重放）与 fold 落盘辅助（结构化记忆文档写入、
 * superseded 实体清理）。
 *
 * ## 不可破的结构约束
 *
 * `storeEntry()` 把 `foldFromSnapshot`（全量重放）定义为
 * `createEmpty + 逐快照 applyToStore`（增量 fold）的 reduce —— 即 ingest 增量 /
 * rebuild 重放 / drift 比对重放三条路径用的是**同一个 `applyToStore` 函数引用**，
 * F5 类「某路径 fold 实现分叉」缺陷结构上不可能发生。本模块搬迁严格只搬不改，
 * 该 reduce 语义与注册表条目一字未动。
 *
 * ## 为何 `registerProjections({...})` 调用留在母文件
 *
 * 注册调用是**模块顶层副作用**，其执行时机决定注册表何时可用。搬到本模块会改变
 * 模块初始化顺序（母文件其它顶层代码可能在注册前读取注册表）。因此只搬 helper
 * 与 rebuild 函数，注册调用仍在母文件、仍用本模块导出的 `storeEntry` /
 * `registryAliasMaps` 构造条目。
 *
 * ## 为何 `cleanupSupersededEntityFiles` 在此
 *
 * 它是 `storeEntry` fold 落盘后的实体页收尾（`shouldDeleteSupersededProjectionContent`
 * 判定 superseded），与 fold 同簇；`rebuildFromCommittedSnapshot` 直接调用它。
 */
import { archiveAndRemoveEntityPage, createDirectory, readFile, writeFileAtomic } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { parseSources } from "@/lib/sources-merge"
import { logger, toErrorMessage } from "@/lib/utils"
import type { EmbeddingConfig } from "@/types/app-config"
import { getWikiStorePort } from "../host-port"
import { listEntityFiles } from "../canon/entity-subdir-resolver"
import { isMissingFile } from "./chapter-ingest-snapshot-io"
import { writeSnapshotToWiki } from "../graph-adapter"
import { buildAliasMapsFromSnapshot, ensureSnapshotIdentity, isMainlineHeadProtectedTimelineMode } from "./chapter-snapshot-normalize"
import {
  buildStructuredMemoryDocuments,
  type FoldConflictDocumentEntry,
} from "../memory/memory-rebuild"
import { loadCharacterStates, type CharacterState, type CharacterStateStore } from "../character/character-state"
import {
  runStagedMemoryRebuild,
  type StagedMemoryRebuildOptions,
  type StagedRebuildResult,
} from "../memory/memory-rebuild-staging"
import { findChapterFileByNumber } from "./chapter-utils"
import { extractFrontmatterNumber, extractFrontmatterString } from "./chapter-ingest-utils"
import {
  extractSnapshotSourceTokens,
  snapshotSourceFileNameCandidates,
} from "../memory/snapshot-paths"
import {
  emptyLedger,
  isAutoRebuildableProjection,
  loadProjectionStatusLedger,
  mergeProjectionLedgerDelta,
  recordProjectionStatus,
  syncDirectWriteProjectionIds,
  PROJECTION_CATEGORIES,
  PROJECTION_REGISTRY,
  type ProjectionAuditEntry,
  type ProjectionFoldContext,
  type ProjectionRegistryEntry,
  withProjectionStoreWriteLock,
} from "../projection-status-ledger"
import { mayEnterFoldReplay } from "../kernel/projection-self-heal"
import { loadValidMemorySnapshots } from "./chapter-ingest-history"
import type { EmotionalArcBeat, EmotionalArcStore } from "../planning/emotional-arcs"
import { calculateEmotionNetValue } from "../planning/emotion-ledger"
import type { Foreshadowing, ForeshadowingStore } from "../planning/foreshadowing-tracker"
import type { ResourceEntry, ResourceLedgerStore, ResourceTransfer } from "../memory/resource-ledger"
import type { Subplot, SubplotBoardStore } from "../planning/subplot-board"
import { preserveManualTimelineOverlay } from "../planning/timeline"
import {
  applySubplotChangesToStore,
  foreshadowNamesMatch,
  isInvalidCharacterName,
} from "./chapter-ingest-store-apply"
import type { ChapterSnapshot } from "./chapter-ingest"
export { preserveManualTimelineOverlay }

async function loadOptionalFoldConflicts(pp: string): Promise<FoldConflictDocumentEntry[]> {
  const path = `${pp}/.novel/fold-conflicts.jsonl`
  try {
    const raw = await readFile(path)
    if (!raw.trim()) return []
    const entries: FoldConflictDocumentEntry[] = []
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        const parsed = JSON.parse(trimmed) as unknown
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          entries.push(parsed as FoldConflictDocumentEntry)
        }
      } catch (err) {
        logger.warn("Chapter Ingest", "skipping malformed fold-conflicts.jsonl line", {
          error: toErrorMessage(err),
        })
      }
    }
    return entries
  } catch (err) {
    logger.info("Chapter Ingest", "fold-conflicts.jsonl unavailable during memory export", {
      error: toErrorMessage(err),
    })
    return []
  }
}

// ── writeStructuredMemoryDocuments ──
export async function writeStructuredMemoryDocuments(projectPath: string, snapshots: ChapterSnapshot[]): Promise<string[]> {
  const pp = normalizePath(projectPath)
  const memoryDir = `${pp}/wiki/memory`
  const [liveCharacterStates, foldConflicts] = await Promise.all([
    loadCharacterStates(pp).catch((err) => {
      logger.warn("Chapter Ingest", "loadCharacterStates failed during memory export (non-fatal)", {
        error: toErrorMessage(err),
      })
      return null
    }),
    loadOptionalFoldConflicts(pp),
  ])
  const memoryDocuments = buildStructuredMemoryDocuments(snapshots, {
    liveCharacterStates,
    foldConflicts,
  })

  await createDirectory(memoryDir)
  // PAT-IM1: 独立路径并行写，writtenPaths 按 entries 原序回填保序。
  const memoryEntries = Object.entries(memoryDocuments)
  const writes = await Promise.allSettled(
    memoryEntries.map(([fileName, content]) => writeFileAtomic(`${memoryDir}/${fileName}`, content)),
  )
  // 持锁等本轮所有写入落定，避免失败后的迟到写入污染下一轮。
  const failure = writes.find((write): write is PromiseRejectedResult => write.status === "rejected")
  if (failure) throw failure.reason
  const writtenPaths: string[] = memoryEntries.map(([fileName]) => `${memoryDir}/${fileName}`)
  return writtenPaths
}

// ── syncFoldProjectionIds ──
export function syncFoldProjectionIds(): readonly string[] {
  return syncDirectWriteProjectionIds()
}

// ── unfoldedDriftClasses ──
export function unfoldedDriftClasses(): Set<string> {
  return new Set(
    Object.entries(PROJECTION_REGISTRY)
      .filter(([id, entry]) => entry.file !== null && !syncFoldProjectionIds().includes(id))
      .map(([, entry]) => entry.file as string),
  )
}

// ── shouldDeleteSupersededProjectionContent ──
function shouldDeleteSupersededProjectionContent(content: string, snapshot: ChapterSnapshot): boolean {
  const currentSnapshot = ensureSnapshotIdentity(snapshot)
  const snapshotId = extractFrontmatterString(content, "snapshot_id")
  if (snapshotId && currentSnapshot.supersedes && snapshotId === currentSnapshot.supersedes) {
    return true
  }

  const sourceType = extractFrontmatterString(content, "source_type")
  const sourceSequence = extractFrontmatterNumber(content, "source_sequence")
  const sourceRevision = extractFrontmatterNumber(content, "source_revision")
  if (
    sourceType
    && sourceSequence
    && sourceRevision
    && sourceType === currentSnapshot.sourceType
    && sourceSequence === currentSnapshot.sourceSequence
    && sourceRevision < (currentSnapshot.revision?? 1)
  ) {
    return true
  }

  return false
}

// ── cleanupSupersededEntityFiles ──
export async function cleanupSupersededEntityFiles(
  projectPath: string,
  snapshot: ChapterSnapshot,
  writtenEntityPaths: string[],
  onFailure?: (error: unknown, context?: { targetEntity?: string; phase?: string }) => void,
): Promise<void> {
  const pp = normalizePath(projectPath).replace(/\/+$/, "")
  const entitiesDir = `${pp}/wiki/entities`
  // 全路径比对：同名嵌套/顶层文件不再被 basename 扁平误配（written 只保
  // 实际写出的那条路径）。
  const writtenPaths = new Set(writtenEntityPaths.map(normalizePath))
  const snapshotSourceFiles = new Set(snapshotSourceFileNameCandidates(snapshot.chapterNumber))

  let oldEntityFiles: Array<{ name: string; path: string }> = []
  try {
    // listEntityFiles 递归聚合 entities/ 子目录+顶层散装（双态兼容物理分层）。
    oldEntityFiles = onFailure !== undefined
      ? await listEntityFiles(projectPath, { failLoud: true })
      : await listEntityFiles(projectPath)
  } catch (err) {
    // ISS-20260712-REL-1: 空 catch 收敛 — 记诊断，控制流不变（列目录失败即跳过清理）。
    logger.warn("Chapter Ingest", "list entities failed, skip superseded cleanup (non-fatal)", { error: toErrorMessage(err) })
    // 目录不存在 = 无可清理项（既有 missing-dir 行为）；仅真实列表失败上报部分失败。
    if (onFailure) {
      let missing: boolean
      try {
        missing = await isMissingFile(entitiesDir, err)
      } catch (metaErr) {
        onFailure(metaErr, { targetEntity: entitiesDir, phase: "list_entities" })
        return
      }
      if (!missing) onFailure(err, { targetEntity: entitiesDir, phase: "list_entities" })
    }
    return
  }

  // PERF-NEW-08 (odyssey-improve DC-4): parallelize the per-file readFile probe.
  // Previously a serial `for (oldFile) await readFile + await deleteFile` —
  // N entity files of serial IPC on the syncSnapshotToMemory/cleanup hot path
  // (entities dir can reach hundreds of files in long novels). Now read all
  // candidate files concurrently, classify in memory, then archive-and-remove
  // the superseded set in parallel via governed entity archive (Issue #74).
  const candidateFiles = oldEntityFiles
    .map(({ path }) => normalizePath(path))
    .filter((path) => !writtenPaths.has(path))

  const readResults = await Promise.all(
    candidateFiles.map(async (filePath) => {
      try {
        return { filePath, content: await readFile(filePath) }
      } catch (err) {
        // ISS-20260709-025 PAT-IM2: 逐文件探针失败记诊断，控制流不变（content:null 跳过）。
        logger.warn("Chapter Ingest", "entity probe read failed, skip file (non-fatal)", { path: filePath, error: toErrorMessage(err) })
        onFailure?.(err, { targetEntity: filePath, phase: "probe_entity_file" })
        return { filePath, content: null }
      }
    }),
  )

  const toDelete: string[] = []
  for (const { filePath, content } of readResults) {
    if (content === null) continue
    // exact token 匹配（防跨章节子串误伤）：任一 source 属于其他章节即
    // 跳过（混引永不删）；仅当引用全部属于本章候选，或内容经 metadata
    // 判定为 superseded（保留既有 metadata 快捷删除）才归档清理。
    const sources = extractSnapshotSourceTokens(content)
    if (sources.some((source) => !snapshotSourceFiles.has(source))) continue
    if (sources.length > 0 || shouldDeleteSupersededProjectionContent(content, snapshot)) {
      toDelete.push(filePath)
    }
  }

  const archiveDir = `${pp}/.novel/archived-superseded-entities`
  const stamp = new Date().toISOString().replace(/[:.]/g, "-")
  await Promise.all(
    toDelete.map(async (filePath, idx) => {
      const baseName = filePath.split("/").pop() || `entity-${idx}.md`
      const safeName = baseName.replace(/[\\/:*?"<>|]/g, "_")
      const archivePath = `${archiveDir}/ch-${snapshot.chapterNumber}-${stamp}-${idx}-${safeName}`
      try {
        await archiveAndRemoveEntityPage(filePath, archivePath, "superseded_entity_cleanup")
      } catch (err) {
        // ISS-20260712-REL-1: 空 catch 收敛 — 记诊断不改控制流（清理失败不阻断）。
        logger.warn("Chapter Ingest", "cleanup superseded entity failed (non-fatal)", { path: filePath, error: toErrorMessage(err) })
        onFailure?.(err, { targetEntity: filePath, phase: "cleanup_superseded" })
      }
    }),
  )
}

// ── registryAliasMaps ──
export function registryAliasMaps(ctx: ProjectionFoldContext, snapshot: ChapterSnapshot) {
  return ctx.aliasMaps ?? buildAliasMapsFromSnapshot(snapshot)
}

const SNAPSHOT_FORESHADOW_ID_RE = /^fs-\d+-\d+$/

function isManualOrMcpForeshadowing(item: Foreshadowing): boolean {
  if (item.source === "manual" || item.source === "mcp") return true
  if (item.source === "snapshot") return false
  return !SNAPSHOT_FORESHADOW_ID_RE.test(item.id)
}

function isManualOrMcpCharacter(character: CharacterState): boolean {
  // #201.4：严格以显式 source 标记判定人工/MCP 数据，废除基于普通快照字段的宽泛启发式，
  // 避免删章或回滚后已删除章节的普通快照角色被误保活。
  return character.source === "manual" || character.source === "mcp"
}

function buildValidSnapshotChapterSet(snapshots?: readonly ChapterSnapshot[]): ReadonlySet<number> | undefined {
  if (!snapshots) return undefined
  const set = new Set<number>()
  for (const snap of snapshots) {
    if (Number.isFinite(snap.chapterNumber)) set.add(snap.chapterNumber)
  }
  return set
}

function mergeForeshadowingWithManual(
  live: Foreshadowing,
  replayed: Foreshadowing,
  validChapters?: ReadonlySet<number>,
): Foreshadowing {
  const liveAdvanced = validChapters
    ? live.advancedChapters.filter((ch) => validChapters.has(ch))
    : live.advancedChapters
  const advanced = Array.from(new Set([...liveAdvanced, ...replayed.advancedChapters])).sort((a, b) => a - b)
  // #201.4：若重放快照不再包含回收章，允许回滚/删章将伏笔从 resolved 降级回 advanced/planted，
  // 避免删除或回滚回收章后伏笔被 live.resolvedChapter 永久锁死在 resolved。
  const keepLiveResolved =
    replayed.resolvedChapter === undefined
    && live.resolvedChapter !== undefined
    && live.source === "manual"
    && (validChapters === undefined || validChapters.has(live.resolvedChapter))
  const resolvedChapter = replayed.resolvedChapter ?? (keepLiveResolved ? live.resolvedChapter : undefined)
  const status: Foreshadowing["status"] =
    resolvedChapter !== undefined
      ? "resolved"
      : live.status === "abandoned"
        ? "abandoned"
        : replayed.status === "advanced" || advanced.length > 0
          ? "advanced"
          : "planted"
  const merged: Foreshadowing = {
    ...replayed,
    ...live,
    description: live.description || replayed.description,
    status,
    advancedChapters: advanced,
    notes: live.notes || replayed.notes,
  }
  if (resolvedChapter !== undefined) {
    merged.resolvedChapter = resolvedChapter
  } else {
    delete merged.resolvedChapter
  }
  return merged
}

/**
 * 保留 live `foreshadowing-tracker.json` 中人工/MCP 维护的伏笔条目，
 * 同时合入快照重放推导的伏笔变更并保持 live 原序（Issue #51）。
 */
export function preserveManualForeshadowingOverlay(
  live: ForeshadowingStore | null,
  replayed: ForeshadowingStore,
  snapshots?: readonly ChapterSnapshot[],
): ForeshadowingStore {
  if (!live || !Array.isArray(live.items) || live.items.length === 0) return replayed
  const validChapters = buildValidSnapshotChapterSet(snapshots)
  const replayById = new Map<string, Foreshadowing>()
  const replayByName = new Map<string, Foreshadowing>()
  for (const item of replayed.items) {
    replayById.set(item.id, item)
    replayByName.set(item.name.trim(), item)
  }
  const consumedReplayIds = new Set<string>()
  const merged: Foreshadowing[] = []
  for (const liveItem of live.items) {
    // #207.2：优先按 id / 精确名称匹配，未命中时回退 foreshadowNamesMatch 语义匹配，避免同名变体重复复活。
    const matched =
      replayById.get(liveItem.id)
      ?? replayByName.get(liveItem.name.trim())
      ?? replayed.items.find(
        (item) => !consumedReplayIds.has(item.id) && foreshadowNamesMatch(liveItem.name, item.name),
      )
    if (matched) {
      consumedReplayIds.add(matched.id)
      merged.push(
        isManualOrMcpForeshadowing(liveItem)
          ? mergeForeshadowingWithManual(liveItem, matched, validChapters)
          : matched,
      )
    } else if (isManualOrMcpForeshadowing(liveItem)) {
      merged.push(liveItem)
    }
  }
  for (const item of replayed.items) {
    if (!consumedReplayIds.has(item.id)) merged.push(item)
  }
  return { ...replayed, items: merged }
}

function reconcileCharacterVitalOnMerge(
  merged: CharacterState,
  live: CharacterState,
  replayed: CharacterState,
  validChapters?: ReadonlySet<number>,
): void {
  // #201.4：重放结果不再判定角色死亡时，允许回滚/删章清除死因与死亡章，避免死人锁死或复活失败
  if (replayed.isAlive === false) {
    merged.isAlive = false
    merged.deathChapter = replayed.deathChapter ?? live.deathChapter
    return
  }
  const deathChapterInvalid =
    live.deathChapter !== undefined
    && (
      (validChapters !== undefined && !validChapters.has(live.deathChapter))
      || live.deathChapter >= replayed.lastUpdatedChapter
    )
  if (deathChapterInvalid || live.isAlive === false) {
    merged.isAlive = replayed.isAlive ?? true
    delete merged.deathChapter
  }
}

function resolveMergedLastSeenChapter(
  live: CharacterState,
  replayed: CharacterState,
  validChapters?: ReadonlySet<number>,
): number | undefined {
  if (live.lastSeenChapter === undefined && replayed.lastSeenChapter === undefined) {
    return undefined
  }
  const liveSeenValid =
    live.lastSeenChapter !== undefined
    && (!validChapters || validChapters.size === 0 || validChapters.has(live.lastSeenChapter))
  const nextSeen = Math.max(
    liveSeenValid ? (live.lastSeenChapter ?? 0) : 0,
    replayed.lastSeenChapter ?? 0,
  )
  return nextSeen > 0 ? nextSeen : undefined
}

function mergeCharacterWithManual(
  live: CharacterState,
  replayed: CharacterState,
  validChapters?: ReadonlySet<number>,
): CharacterState {
  const liveChapterStillValid =
    !validChapters || validChapters.size === 0 || validChapters.has(live.lastUpdatedChapter)
  const liveStatusClean = live.status.trim()
  const useLiveStatus =
    liveChapterStillValid
    && live.lastUpdatedChapter >= replayed.lastUpdatedChapter
    && Boolean(liveStatusClean)
    && liveStatusClean !== live.characterName.trim()
  const effectiveLastUpdated = liveChapterStillValid
    ? Math.max(live.lastUpdatedChapter, replayed.lastUpdatedChapter)
    : replayed.lastUpdatedChapter
  const merged: CharacterState = {
    ...replayed,
    ...live,
    status: useLiveStatus ? live.status : replayed.status,
    lastUpdatedChapter: effectiveLastUpdated,
  }
  const nextSeen = resolveMergedLastSeenChapter(live, replayed, validChapters)
  if (nextSeen !== undefined) merged.lastSeenChapter = nextSeen
  else delete merged.lastSeenChapter
  reconcileCharacterVitalOnMerge(merged, live, replayed, validChapters)
  return merged
}

/**
 * 保留 live `character-states.json` 中人工/MCP 维护的角色状态，
 * 同时合入快照重放推导的变更并保持 live 原序（Issue #51）。
 */
export function preserveManualCharacterOverlay(
  live: CharacterStateStore | null,
  replayed: CharacterStateStore,
  snapshots?: readonly ChapterSnapshot[],
): CharacterStateStore {
  if (!live || !Array.isArray(live.characters) || live.characters.length === 0) return replayed
  const validChapters = buildValidSnapshotChapterSet(snapshots)
  const replayByName = new Map<string, CharacterState>(
    replayed.characters.map((c) => [c.characterName, c]),
  )
  const consumedNames = new Set<string>()
  const merged: CharacterState[] = []
  for (const liveChar of live.characters) {
    // #207.2：叠加层合并时主动过滤 name == null/空白/占位词的脏角色条目。
    if (isInvalidCharacterName(liveChar.characterName)) continue
    const matched = replayByName.get(liveChar.characterName)
    if (matched) {
      consumedNames.add(matched.characterName)
      merged.push(
        isManualOrMcpCharacter(liveChar)
          ? mergeCharacterWithManual(liveChar, matched, validChapters)
          : matched,
      )
    } else if (isManualOrMcpCharacter(liveChar)) {
      merged.push(liveChar)
    }
  }
  for (const ch of replayed.characters) {
    if (!consumedNames.has(ch.characterName)) merged.push(ch)
  }
  return { ...replayed, characters: merged }
}

function cloneSubplot(item: Subplot): Subplot {
  return {
    ...item,
    relatedCharacters: [...item.relatedCharacters],
    progress: [...item.progress],
  }
}

/**
 * 保留 live `subplot-board.json` 中人工/MCP 维护的全部支线条目（Issue #66）。
 *
 * `applySubplotChangesToStore` 仅更新已存在支线的回收/废弃状态，从不凭空新建支线；
 * 因此重建与 drift 重放必须以 live 支线为底盘，再幂等折叠 committed snapshots，
 * 既避免重建清零用户/MCP 支线，又能自愈历史漏落盘的回收/废弃事件且不产生假漂移。
 */
export function preserveManualSubplotOverlay(
  live: SubplotBoardStore | null,
  replayed: SubplotBoardStore,
  snapshots?: readonly ChapterSnapshot[],
  ctx?: ProjectionFoldContext,
): SubplotBoardStore {
  if (!live || !Array.isArray(live.items) || live.items.length === 0) return replayed
  const items: Subplot[] = live.items.map(cloneSubplot)
  const seenIds = new Set(items.map((item) => item.id))
  const seenTitles = new Set(items.map((item) => item.title.trim()).filter(Boolean))
  for (const replayedItem of replayed.items) {
    const titleKey = replayedItem.title.trim()
    if (seenIds.has(replayedItem.id) || (titleKey && seenTitles.has(titleKey))) continue
    items.push(cloneSubplot(replayedItem))
  }
  const board: SubplotBoardStore = { items, lastUpdated: replayed.lastUpdated }
  if (snapshots && snapshots.length > 0) {
    const foldCtx: ProjectionFoldContext = ctx ?? { now: replayed.lastUpdated }
    for (const snapshot of snapshots) {
      applySubplotChangesToStore(board, snapshot, foldCtx)
    }
  }
  return board
}

function hasManualResourceTransferDetail(tr: ResourceTransfer): boolean {
  return (
    tr.kind !== undefined
    || tr.delta !== undefined
    || tr.stockBalance !== undefined
    || Boolean(tr.evidence?.trim())
    || Boolean(tr.unit?.trim())
  )
}

function isManualOrMcpResourceEntry(entry: ResourceEntry): boolean {
  if (entry.source === "manual" || entry.source === "mcp") return true
  if (entry.source === "snapshot") return false
  return Boolean(
    entry.canonicalKey?.trim()
    || (entry.aliases && entry.aliases.length > 0)
    || (entry.chapterBalances && Object.keys(entry.chapterBalances).length > 0)
    || entry.unit?.trim()
    || entry.currentBalance !== undefined
    || entry.lastAuditedChapter !== undefined
    || entry.transferHistory.some(hasManualResourceTransferDetail),
  )
}

function dedupeResourceTransfers(transfers: readonly ResourceTransfer[]): ResourceTransfer[] {
  const seen = new Set<string>()
  const merged: ResourceTransfer[] = []
  for (const tr of transfers) {
    const sig = `${tr.fromChapter}|${tr.fromHolder}|${tr.toHolder}|${tr.kind ?? ""}|${tr.delta ?? ""}|${tr.stockBalance ?? ""}|${tr.unit ?? ""}`
    if (seen.has(sig)) continue
    seen.add(sig)
    merged.push({ ...tr })
  }
  return merged.sort((a, b) => a.fromChapter - b.fromChapter)
}

function latestResourceChapter(entry: ResourceEntry): number {
  let maxCh = entry.lastAuditedChapter ?? entry.acquiredChapter
  for (const tr of entry.transferHistory) {
    if (tr.fromChapter > maxCh) maxCh = tr.fromChapter
  }
  return maxCh
}

function mergeResourceEntryWithManual(live: ResourceEntry, replayed: ResourceEntry): ResourceEntry {
  const transferHistory = dedupeResourceTransfers([...live.transferHistory, ...replayed.transferHistory])
  const preferReplayHolder =
    latestResourceChapter(replayed) > latestResourceChapter(live) && Boolean(replayed.currentHolder.trim())
  return {
    ...replayed,
    ...live,
    currentHolder: preferReplayHolder ? replayed.currentHolder : live.currentHolder,
    acquiredChapter: Math.min(live.acquiredChapter, replayed.acquiredChapter),
    transferHistory,
  }
}

/**
 * 保留 live `resource-ledger.json` 中人工/MCP 维护的资源台账条目与结余元数据（Issue #66 同类孪生防护），
 * 同时合入快照重放推导的归属转移历史并保持 live 原序。
 */
export function preserveManualResourceLedgerOverlay(
  live: ResourceLedgerStore | null,
  replayed: ResourceLedgerStore,
): ResourceLedgerStore {
  if (!live || !Array.isArray(live.entries) || live.entries.length === 0) return replayed
  const replayByItem = new Map<string, ResourceEntry>()
  for (const entry of replayed.entries) {
    replayByItem.set(entry.item.trim(), entry)
  }
  const consumedItems = new Set<string>()
  const merged: ResourceEntry[] = []
  for (const liveEntry of live.entries) {
    const itemKey = liveEntry.item.trim()
    const matched = replayByItem.get(itemKey)
    if (matched) {
      consumedItems.add(itemKey)
      merged.push(
        isManualOrMcpResourceEntry(liveEntry)
          ? mergeResourceEntryWithManual(liveEntry, matched)
          : matched,
      )
    } else if (isManualOrMcpResourceEntry(liveEntry)) {
      merged.push(liveEntry)
    }
  }
  for (const entry of replayed.entries) {
    if (!consumedItems.has(entry.item.trim())) merged.push(entry)
  }
  return { ...replayed, entries: merged }
}

function isManualOrMcpEmotionalBeat(beat: EmotionalArcBeat): boolean {
  return beat.source === "manual" || beat.source === "mcp"
}

function emotionalBeatKey(beat: EmotionalArcBeat): string {
  return `${beat.character.trim()}|${beat.chapterNumber}`
}

function pruneDebtLedgerForValidSnapshots(
  debtLedger: EmotionalArcStore["debtLedger"],
  snapshots?: readonly ChapterSnapshot[],
): EmotionalArcStore["debtLedger"] {
  if (!Array.isArray(debtLedger) || debtLedger.length === 0) return undefined
  if (!snapshots) return debtLedger
  const validChapters = new Set<number>()
  for (const snap of snapshots) {
    if (Number.isFinite(snap.chapterNumber)) validChapters.add(snap.chapterNumber)
  }
  const filtered: NonNullable<EmotionalArcStore["debtLedger"]> = []
  for (const entry of debtLedger) {
    if (Array.isArray(entry.history) && entry.history.length > 0) {
      const keptHistory = entry.history.filter((h) => validChapters.has(h.chapter))
      if (keptHistory.length === 0) continue
      const nextEntry = {
        ...entry,
        history: keptHistory,
        lastUpdatedChapter: keptHistory[keptHistory.length - 1]!.chapter,
      }
      nextEntry.netValue = calculateEmotionNetValue(nextEntry)
      filtered.push(nextEntry)
    } else if (validChapters.has(entry.lastUpdatedChapter)) {
      filtered.push(entry)
    }
  }
  return filtered.length > 0 ? filtered : undefined
}

/**
 * 保留 live `emotional-arcs.json` 中人工/MCP 补录的情感弧线节拍（Issue #69），
 * 同时保持 `replayed.beats` 的原始章节顺序（确保 `arrayFieldCaps` 截尾与 `computeTruthFoldDrift` 同源一致），
 * 并保留人工/MCP 的强度、触发原因与备注；若传入有效快照集合，则从 `debtLedger` 中剔除已删章节残留（#201.10）。
 */
export function preserveManualEmotionalArcOverlay(
  live: EmotionalArcStore | null,
  replayed: EmotionalArcStore,
  snapshots?: readonly ChapterSnapshot[],
): EmotionalArcStore {
  if (!live) return replayed
  const prunedDebtLedger = pruneDebtLedgerForValidSnapshots(live.debtLedger, snapshots)
  const preservedDebt =
    prunedDebtLedger && prunedDebtLedger.length > 0
      ? { debtLedger: prunedDebtLedger }
      : {}
  if (!Array.isArray(live.beats) || live.beats.length === 0) {
    return Object.keys(preservedDebt).length > 0 ? { ...replayed, ...preservedDebt } : replayed
  }
  const manualLiveByKey = new Map<string, EmotionalArcBeat>()
  for (const liveBeat of live.beats) {
    if (isManualOrMcpEmotionalBeat(liveBeat)) {
      manualLiveByKey.set(emotionalBeatKey(liveBeat), liveBeat)
    }
  }
  if (manualLiveByKey.size === 0) {
    return Object.keys(preservedDebt).length > 0 ? { ...replayed, ...preservedDebt } : replayed
  }

  const consumedKeys = new Set<string>()
  const merged: EmotionalArcBeat[] = []
  for (const beat of replayed.beats) {
    const key = emotionalBeatKey(beat)
    const manualLive = manualLiveByKey.get(key)
    if (manualLive) {
      consumedKeys.add(key)
      merged.push({
        ...beat,
        ...manualLive,
        emotion: manualLive.emotion.trim() || beat.emotion,
        trigger: manualLive.trigger.trim() || beat.trigger,
        notes: manualLive.notes.trim() || beat.notes,
      })
    } else {
      merged.push(beat)
    }
  }
  let addedLiveOnly = false
  for (const [key, manualLive] of manualLiveByKey) {
    if (!consumedKeys.has(key)) {
      merged.push(manualLive)
      addedLiveOnly = true
    }
  }
  if (addedLiveOnly) {
    merged.sort((a, b) => a.chapterNumber - b.chapterNumber)
  }
  return { ...replayed, beats: merged, ...preservedDebt }
}

// ── storeEntry ──
export function storeEntry<S>(
  file: string,
  impl: {
    load: (projectPath: string) => Promise<S | null>
    createEmpty: (ctx: ProjectionFoldContext) => S
    applyToStore: (store: S, snapshot: ChapterSnapshot, ctx: ProjectionFoldContext) => S
    save: (projectPath: string, store: S) => Promise<void>
    shouldApply?: (snapshot: ChapterSnapshot) => boolean
    /** sync 直写标记（P2-IMP-14）：注册表派生 sync 直写子集的唯一真源。 */
    syncDirectWrite?: boolean
    /** Phase 3 Wave 3C：物理落盘域容器文件名（`.novel/<containerFile>`）。 */
    containerFile?: string
    /** 可选重放收尾函数（仅在全量 foldFromSnapshot 末尾执行一次，单章 applyToStore 不触发截断）。 */
    finalizeReplay?: (store: S) => S
    /** 人工/MCP 叠加层保留钩子（Issue #51 / #66）。 */
    preserveManualOverlay?: (
      live: S | null,
      replayed: S,
      snapshots?: readonly ChapterSnapshot[],
      ctx?: ProjectionFoldContext,
    ) => S
  },
): ProjectionRegistryEntry {
  return {
    category: "fold_rebuildable",
    rebuildable: true,
    file,
    ...(impl.containerFile ? { containerFile: impl.containerFile } : {}),
    load: (projectPath) => impl.load(projectPath),
    createEmpty: (ctx) => impl.createEmpty(ctx),
    applyToStore: (store, snapshot, ctx) => impl.applyToStore(store as S, snapshot, ctx),
    foldFromSnapshot: (snapshots, ctx) => {
      const folded = snapshots.reduce(
        (acc, snapshot) => impl.applyToStore(acc, snapshot, ctx),
        impl.createEmpty(ctx),
      )
      return impl.finalizeReplay ? impl.finalizeReplay(folded) : folded
    },
    save: (projectPath, store) => impl.save(projectPath, store as S),
    ...(impl.shouldApply ? { shouldApply: impl.shouldApply } : {}),
    ...(impl.syncDirectWrite ? { syncDirectWrite: true as const } : {}),
    ...(impl.preserveManualOverlay
      ? {
          preserveManualOverlay: (
            live: unknown,
            replayed: unknown,
            snapshots?: readonly ChapterSnapshot[],
            ctx?: ProjectionFoldContext,
          ) => impl.preserveManualOverlay!(live as S | null, replayed as S, snapshots, ctx),
        }
      : {}),
  }
}

// ── rebuildRegistryProjections ──
export async function rebuildRegistryProjections(
  projectPath: string,
  ctx: ProjectionFoldContext = { now: "" },
  onlyIds?: ReadonlySet<string>,
  latestSnapshot?: ChapterSnapshot,
): Promise<{ rebuilt: string[]; snapshots: ChapterSnapshot[] }> {
  const pp = normalizePath(projectPath)
  return withProjectionStoreWriteLock(pp, async () => {
    const snapshots = await loadValidMemorySnapshots(pp, latestSnapshot, { failOnUnreadableChapter: true })
    const rebuilt: string[] = []
    for (const [id, entry] of Object.entries(PROJECTION_REGISTRY)) {
      if (!entry.rebuildable || (onlyIds && !onlyIds.has(id))) continue
      if (entry.foldFromSnapshot && entry.save) {
        const replayed = entry.foldFromSnapshot(snapshots, ctx)
        let nextStore = replayed
        if (entry.preserveManualOverlay && entry.load) {
          try {
            const live = await entry.load(pp)
            nextStore = entry.preserveManualOverlay(live, replayed, snapshots, ctx)
          } catch (err) {
            logger.warn("Chapter Ingest", `preserveManualOverlay load failed for ${id}, falling back to pure replay`, {
              error: toErrorMessage(err),
            })
          }
        }
        await entry.save(pp, nextStore)
      } else if (entry.rebuildFromSnapshots) {
        await entry.rebuildFromSnapshots(pp, snapshots, ctx)
      } else {
        continue
      }
      rebuilt.push(id)
    }
    return { rebuilt, snapshots }
  })
}

/**
 * #201.11：全量重建完成后对所有剩余快照之外的孤儿实体页执行一次性全局归档扫描，
 * 避免仅在最后一章调用单章清理时遗留 1..N-1 或被删章节的 superseded 实体页。
 */
async function cleanupGlobalOrphanEntityFilesAfterRebuild(
  projectPath: string,
  allWrittenPaths: ReadonlySet<string>,
  validSourceTokens: ReadonlySet<string>,
): Promise<void> {
  const pp = normalizePath(projectPath).replace(/\/+$/, "")
  let entityFiles: Array<{ name: string; path: string }> = []
  try {
    entityFiles = await listEntityFiles(projectPath)
  } catch (err) {
    logger.warn("Chapter Ingest", "list entities failed during global orphan cleanup (non-fatal)", {
      error: toErrorMessage(err),
    })
    return
  }

  const candidatePaths = entityFiles
    .map(({ path }) => normalizePath(path))
    .filter((filePath) => !allWrittenPaths.has(filePath))
  if (candidatePaths.length === 0) return

  const toArchive: string[] = []
  const concurrency = 12
  let cursor = 0
  await Promise.all(
    Array.from({ length: Math.min(concurrency, candidatePaths.length) }, async () => {
      while (cursor < candidatePaths.length) {
        const filePath = candidatePaths[cursor]!
        cursor += 1
        try {
          const content = await readFile(filePath)
          const snapshotSources = extractSnapshotSourceTokens(content)
          if (snapshotSources.length === 0) continue
          const allSources = parseSources(content)
          const snapshotSourceSet = new Set(snapshotSources)
          // 保留含非快照手工来源的实体页；仅对纯快照派生且不再由任何剩余快照生成的孤儿页归档
          const hasNonSnapshotSource = allSources.some((src) => !snapshotSourceSet.has(src))
          if (hasNonSnapshotSource) continue
          const allFromRemovedChapters = snapshotSources.every((src) => !validSourceTokens.has(src))
          if (allFromRemovedChapters || !allWrittenPaths.has(filePath)) {
            toArchive.push(filePath)
          }
        } catch (err) {
          logger.warn("Chapter Ingest", "global orphan entity probe read failed (non-fatal)", {
            path: filePath,
            error: toErrorMessage(err),
          })
        }
      }
    }),
  )

  if (toArchive.length === 0) return
  const archiveDir = `${pp}/.novel/archived-superseded-entities`
  const stamp = new Date().toISOString().replace(/[:.]/g, "-")
  await Promise.all(
    toArchive.map(async (filePath, idx) => {
      const baseName = filePath.split("/").pop() || `entity-${idx}.md`
      const safeName = baseName.replace(/[\\/:*?"<>|]/g, "_")
      const archivePath = `${archiveDir}/rebuild-${stamp}-${idx}-${safeName}`
      try {
        await archiveAndRemoveEntityPage(filePath, archivePath, "superseded_entity_cleanup")
      } catch (err) {
        logger.warn("Chapter Ingest", "global orphan entity archive failed (non-fatal)", {
          path: filePath,
          error: toErrorMessage(err),
        })
      }
    }),
  )
}

async function rebuildGraphEntityPagesFromSnapshots(
  projectPath: string,
  snapshots: ChapterSnapshot[],
): Promise<void> {
  // mutates_existing_non_rebuildable: graph entity pages — delete+re-fold.
  // #201.11：收集全部剩余快照写出的实体路径与有效来源标记，循环结束后一次性全局清扫孤儿实体页。
  const allWrittenPaths = new Set<string>()
  const validSourceTokens = new Set<string>()
  let hadGraphWriteFailure = false
  for (const snapshot of snapshots) {
    // #208.2：回忆/番外章在全量重建时同样禁止覆写主线 Wiki 实体页头态。
    if (isMainlineHeadProtectedTimelineMode(snapshot.timelineMode)) {
      continue
    }
    for (const token of snapshotSourceFileNameCandidates(snapshot.chapterNumber)) {
      validSourceTokens.add(token)
    }
    try {
      const writtenPaths = await writeSnapshotToWiki(projectPath, snapshot)
      for (const written of writtenPaths) {
        allWrittenPaths.add(normalizePath(written))
      }
    } catch (err) {
      hadGraphWriteFailure = true
      logger.warn("Chapter Ingest", "Graph projection rebuild failed for chapter", { chapter: snapshot.chapterNumber, error: toErrorMessage(err) })
    }
  }
  if (!hadGraphWriteFailure) {
    await cleanupGlobalOrphanEntityFilesAfterRebuild(projectPath, allWrittenPaths, validSourceTokens)
  }
}

async function rebuildVectorProjectionsFromSnapshots(
  projectPath: string,
  snapshots: ChapterSnapshot[],
  embCfg: EmbeddingConfig,
): Promise<void> {
  if (!embCfg.enabled || !embCfg.model) return
  try {
    const { embedPage } = await import("@/lib/embedding")
    let skippedNoSummary = 0
    for (const snapshot of snapshots) {
      if (!snapshot.summary || snapshot.summary.trim() === "") {
        // P1-IMP-12: summary 缺失 → 告警 + 跳过计数（不伪造嵌入源）
        skippedNoSummary++
        continue
      }
      const pad3 = String(snapshot.chapterNumber).padStart(3, "0")
      const chapterFilePath = await findChapterFileByNumber(projectPath, snapshot.chapterNumber)
      const fileStem = chapterFilePath
        ? normalizePath(chapterFilePath).split("/").pop()?.replace(/\.md$/i, "") ?? ""
        : ""
      const pageId = fileStem || `chapter-${pad3}`
      const title = snapshot.chapterTitle || pageId
      // Re-embed from the snapshot's summary (idempotent rebuild).
      await embedPage(projectPath, pageId, title, snapshot.summary ?? "", embCfg)
    }
    if (skippedNoSummary > 0) {
      logger.warn("Chapter Ingest", `rebuild: ${skippedNoSummary} snapshot(s) skipped (summary empty — REBUILD_REEMBED_SOURCE unavailable)`, { skipped: skippedNoSummary })
    }
  } catch (err) {
    logger.warn("Chapter Ingest", "Vector projection rebuild failed", { error: toErrorMessage(err) })
  }
}

// ── rebuildFromCommittedSnapshot ──
export async function rebuildFromCommittedSnapshot(projectPath: string, latestSnapshot?: ChapterSnapshot, options: { embeddingConfig?: EmbeddingConfig; now?: string } = {}): Promise<void> {
  // E-03 (C-3): rebuild 也是 fold 路径 — 入口取一次显式时间戳全链下传,
  // 缺省 "" (不引入隐式时钟; drift 检查传固定值保证可重放)。
  const foldCtx: ProjectionFoldContext = { now: options.now ?? "" }

  // P2-IMP-14: rebuild 全量重放路径经注册表同源遍历——foldFromSnapshot 由
  // createEmpty + 逐快照 applyToStore 派生（与 ingest 增量路径同一 fold 函数
  // 引用），summary_structured_memory 经 rebuildFromSnapshots 钩子重建结构化
  // 记忆文档（原 9 段硬编码 + writeStructuredMemoryDocuments 直调收敛于此）。
  // 新增 fold_rebuildable 投影只需入表，rebuild 自动覆盖（F5 绝迹）。
  const { snapshots } = await rebuildRegistryProjections(projectPath, foldCtx, undefined, latestSnapshot)

  await rebuildGraphEntityPagesFromSnapshots(projectPath, snapshots)

  // single_snapshot_idempotent: vector — re-embed each chapter from its
  // snapshot summary. Idempotent: re-embedding the same content is safe.
  // (Snapshots carry `summary` + structured fields, not raw chapter content;
  // the summary is the canonical re-embeddable text — P1-IMP-12 契约常量
  // REBUILD_REEMBED_SOURCE.)
  // ISS-20260709-023 (DC-7) 渐进式 DI: 注入优先, 缺省回退 store。
  const embCfg = options.embeddingConfig ?? getWikiStorePort().getState().embeddingConfig
  await rebuildVectorProjectionsFromSnapshots(projectPath, snapshots, embCfg)
}

// ── rebuildDerivedMemoryFromSnapshots ──
export async function rebuildDerivedMemoryFromSnapshots(
  projectPath: string,
  latestSnapshot?: ChapterSnapshot,
  options: { embeddingConfig?: EmbeddingConfig } = {},
): Promise<void> {
  return rebuildFromCommittedSnapshot(projectPath, latestSnapshot, options)
}

/**
 * W2-1: Staging 双槽可续传重建入口（委托 `runStagedMemoryRebuild`）。
 * 保持 `rebuildFromCommittedSnapshot` 向后兼容，新重建链路先暂存验证再批量原子切换。
 */
export async function rebuildFromCommittedSnapshotStaged(
  projectPath: string,
  options: StagedMemoryRebuildOptions = {},
): Promise<StagedRebuildResult> {
  return runStagedMemoryRebuild(projectPath, options)
}

/**
 * P2-IMP-14: failed 自愈（ingest 入口）——账本 failed && fold_rebuildable &&
 * 注册表 rebuildable → 经注册表从 committed 快照序列确定性重建。
 */
export interface ProjectionSelfHealResult {
  /** 是否实际尝试了重建（false = 账本无可自愈的 failed 投影，误报护栏零动作）。 */
  attempted: boolean
  /** 自愈重建后在账本中成功合并为 committed 的投影 id。 */
  healed: string[]
  /** 自愈重建失败时的错误信息（failed 状态在账本保留可见，不静默降级）。 */
  error?: string
}

// ── selfHealFailedProjections ──
export async function selfHealFailedProjections(
  projectPath: string,
  options: { now?: string } = {},
): Promise<ProjectionSelfHealResult> {
  const pp = normalizePath(projectPath)
  try {
    const ledger = await loadProjectionStatusLedger(pp)
    const failed: Array<{ chapter: number; projection: string }> = []
    for (const [chapterKey, entries] of Object.entries(ledger.chapters)) {
      for (const [projection, entry] of Object.entries(entries)) {
        if (entry.status !== "failed") continue
        if (PROJECTION_CATEGORIES[projection] !== "fold_rebuildable") continue
        // B2（派生接线）：优先走 projection-self-heal 唯一事实源的门槛；
        // 若其返回 false 则不再做第二次判定（不放宽、不二次准入）。
        if (!mayEnterFoldReplay(projection, isAutoRebuildableProjection(projection))) continue
        failed.push({ chapter: Number(chapterKey), projection })
      }
    }
    if (failed.length === 0) return { attempted: false, healed: [] }
    const startedAt = Date.now()
    const only = new Set(failed.map((f) => f.projection))
    const { rebuilt } = await rebuildRegistryProjections(pp, { now: options.now ?? "" }, only)
    const healed = failed.filter((f) => rebuilt.includes(f.projection))
    let delta = emptyLedger()
    for (const f of healed) {
      delta = recordProjectionStatus(delta, f.chapter, f.projection, "committed")
      const auditEntry: ProjectionAuditEntry = {
        projection: f.projection,
        chapter: f.chapter,
        status: "rebuild",
        durationMs: Date.now() - startedAt,
        timestamp: new Date().toISOString(),
      }
      delta = { ...delta, auditTrail: [...(delta.auditTrail ?? []), auditEntry] }
    }
    // 治愈状态和对应审计一起落盘；并发更新的 cell 不记过期成功。
    const applied = await mergeProjectionLedgerDelta(pp, delta, ledger.chapters)
    return {
      attempted: true,
      healed: healed.filter(f => applied.has(delta.chapters[String(f.chapter)][f.projection])).map(f => f.projection),
    }
  } catch (err) {
    const message = toErrorMessage(err)
    logger.warn("Chapter Ingest", "failed 投影自愈失败（非致命，账本保留 failed 状态）", { error: message })
    return { attempted: true, healed: [], error: message }
  }
}

// ── replayFailedProjectionsFromLedger ──
export async function replayFailedProjectionsFromLedger(
  projectPath: string,
  options: { now?: string } = {},
): Promise<ProjectionSelfHealResult> {
  return selfHealFailedProjections(projectPath, options)
}
