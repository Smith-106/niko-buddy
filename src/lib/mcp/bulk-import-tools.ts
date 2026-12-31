// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * 批量事务型冷启动导入工具（`bulk.seed_planning_graph`、`chapter.batch_import_verified`）。
 *
 * 两阶段协议：
 * - Phase 1：零写盘预检全部条目结构、重复键、SHA-256 与覆写约束；`dryRun: true` 直接返回摘要。
 * - Phase 2：按确定顺序执行写盘，记录写前文件映像或存在状态；任一步骤失败即逆序回滚已完成改动。
 */

import yaml from "js-yaml"
import { createDirectory, deleteFile, listDirectory, readFile, writeFileAtomic } from "@/commands/fs"
import {
  deleteChapterSnapshots,
  findChapterFileByNumber,
  invalidateChapterCache,
  isFinalChapter,
  listSnapshotHistory,
  loadSnapshot,
  restoreSnapshotHistory,
  updateChapterStatus,
} from "@/lib/novel/chapter"
import { assertLeaseWritable, withProjectLock } from "@/lib/novel/control-plane"
import { getWikiStorePort } from "@/lib/novel/host-port"
import {
  DOMAIN_STORE_CONTAINER_FILES,
  commitInteractiveChapterSnapshot,
  prepareInteractiveChapterSnapshot,
  syncLivingDocsAfterChapterAccept,
  validateChapterSnapshotSanity,
} from "@/lib/novel/memory"
import { computeCheckpointDigest } from "@/lib/novel/pipeline"
import { parseFrontmatter } from "@/lib/frontmatter"
import { isFileNotFoundError, logger, toErrorMessage } from "@/lib/utils"

import {
  LIVING_DOCS_REL_PATHS,
  SNAPSHOT_TRUTH_REL_PATHS,
  SNAPSHOT_WIKI_DIRS,
  captureRawFilesBackup,
  captureWikiDirsBackup,
  rollbackRawFilesBackup,
  rollbackWikiDirsBackup,
  type RollbackStepRunner,
} from "./batch-primitives-rollback"
import { runEntityUpsert } from "./formal-commit-tools"
import { runForeshadowingUpsert, runSubplotUpsert } from "./planning-write-tools"
import { upsertCharacterEntityFromParams } from "./state-bridge-ops"
import { projectRoot } from "./state-bridge-types"
import { runStewardBridgeRequest } from "./steward-bridge"

const BATCH_IMPORT_RAW_TRUTH_REL_PATHS = [
  ...SNAPSHOT_TRUTH_REL_PATHS,
  ".novel/status.json",
  ".novel/source-taint.json",
  ...LIVING_DOCS_REL_PATHS,
] as const

const FRONTMATTER_BLOCK_RE = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/

interface BulkRollbackEntry {
  label: string
  undo: () => Promise<void>
}

function readOptionalLeaseField(params: Record<string, unknown>, key: "leaseHolder" | "leaseEtag"): string | undefined {
  const raw = params[key]
  if (typeof raw !== "string") return undefined
  const trimmed = raw.trim()
  return trimmed || undefined
}

async function assertBulkLeaseWritable(
  projectPath: string,
  resource: string,
  params: Record<string, unknown>,
  assertLease?: typeof assertLeaseWritable,
): Promise<void> {
  const checkLease = assertLease ?? assertLeaseWritable
  const holder = readOptionalLeaseField(params, "leaseHolder")
  const etag = readOptionalLeaseField(params, "leaseEtag")
  const leaseRes = await checkLease(projectPath, {
    resource,
    ...(holder ? { holder } : {}),
    ...(etag ? { etag } : {}),
  })
  if (!leaseRes.ok) {
    throw new Error(
      `LEASE_CONFLICT: 资源 ${leaseRes.resource} 已被 ${leaseRes.activeLease.holder} 持有（expiresAt=${leaseRes.activeLease.expiresAt}），请先获取或释放租约`,
    )
  }
}

export interface BulkSeedDeps {
  upsertCharacter?: (pp: string, p: Record<string, unknown>) => Promise<unknown>
  upsertEntity?: (pp: string, p: Record<string, unknown>) => Promise<unknown>
  upsertForeshadowing?: (pp: string, p: Record<string, unknown>) => Promise<unknown>
  upsertSubplot?: (pp: string, p: Record<string, unknown>) => Promise<unknown>
  runSteward?: (op: Parameters<typeof runStewardBridgeRequest>[0], pp: string, p: Record<string, unknown>) => Promise<unknown>
  readFileText?: (path: string) => Promise<string>
  writeFileAtomic?: typeof writeFileAtomic
  deleteFile?: typeof deleteFile
  listDirectory?: typeof listDirectory
  assertLease?: typeof assertLeaseWritable
  withLock?: <T>(projectPath: string, fn: () => Promise<T>) => Promise<T>
  bumpDataVersion?: () => void
}

/** #161.2：每个规划集合实际写入的物理真源文件列表（对齐 4 大合并域容器 + outline-model + timeline）。 */
const BULK_COLLECTION_STATE_FILES: Partial<Record<(typeof PLANNING_COLLECTION_KEYS)[number], readonly string[]>> = {
  worldSections: [".novel/world-blueprint.json"],
  foreshadowing: [`.novel/${DOMAIN_STORE_CONTAINER_FILES.plot}`],
  subplots: [`.novel/${DOMAIN_STORE_CONTAINER_FILES.plot}`],
  characterStates: [`.novel/${DOMAIN_STORE_CONTAINER_FILES.characters}`],
  sceneBeats: [".novel/outline-model.json"],
  storylines: [`.novel/${DOMAIN_STORE_CONTAINER_FILES.plot}`, ".novel/outline-model.json"],
  chronicle: [".novel/timeline.json"],
}

export interface BulkSeedResult {
  dryRun: boolean
  totalPlanned: number
  counts: Record<string, number>
  executed: number
  warnings: string[]
}

const PLANNING_COLLECTION_KEYS = [
  "characters",
  "entities",
  "outlines",
  "worldSections",
  "foreshadowing",
  "subplots",
  "sceneBeats",
  "storylines",
  "chronicle",
  "characterStates",
] as const

function asObjArray(params: Record<string, unknown>, key: string): Record<string, unknown>[] {
  const raw = params[key]
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) {
    throw new Error(`bulk.seed_planning_graph: 字段 ${key} 必须是对象数组`)
  }
  return raw.map((item, idx) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`bulk.seed_planning_graph: ${key}[${idx}] 必须是对象`)
    }
    return item as Record<string, unknown>
  })
}

async function rollbackBulkStack(
  stack: BulkRollbackEntry[],
  contextLabel: string,
): Promise<void> {
  for (let i = stack.length - 1; i >= 0; i -= 1) {
    const entry = stack[i]!
    try {
      await entry.undo()
    } catch (rollbackErr) {
      // 尽力完成其余回滚步骤，最终仍抛出原始错误。
      logger.warn("mcp:bulk-import", `${contextLabel} rollback step failed`, {
        step: entry.label,
        error: toErrorMessage(rollbackErr),
      })
    }
  }
}

function collectPlannedCollections(params: Record<string, unknown>): {
  collections: Record<string, Record<string, unknown>[]>
  counts: Record<string, number>
  totalPlanned: number
} {
  const collections: Record<string, Record<string, unknown>[]> = {}
  const counts: Record<string, number> = {}
  let totalPlanned = 0
  for (const key of PLANNING_COLLECTION_KEYS) {
    const items = asObjArray(params, key)
    collections[key] = items
    counts[key] = items.length
    totalPlanned += items.length
  }
  return { collections, counts, totalPlanned }
}

async function captureBulkStateRollbacks(
  projectPath: string,
  collections: Record<string, Record<string, unknown>[]>,
  readFn: (path: string) => Promise<string>,
  writeFn: typeof writeFileAtomic,
  deleteFn: typeof deleteFile,
): Promise<BulkRollbackEntry[]> {
  const root = projectPath.replace(/[\\/]+$/, "")
  const stack: BulkRollbackEntry[] = []
  const seenRelPaths = new Set<string>()
  for (const key of PLANNING_COLLECTION_KEYS) {
    const rels = BULK_COLLECTION_STATE_FILES[key]
    if (!rels || (collections[key]?.length ?? 0) === 0) continue
    for (const rel of rels) {
      if (seenRelPaths.has(rel)) continue
      seenRelPaths.add(rel)
      const absPath = `${root}/${rel}`
      let previous: string | null = null
      try {
        previous = await readFn(absPath)
      } catch (err) {
        if (isFileNotFoundError(err)) {
          previous = null
        } else {
          const detail = toErrorMessage(err)
          logger.warn("mcp:bulk-import", "read prior state file before bulk seed failed (fail-closed)", {
            rel,
            error: detail,
          })
          throw new Error(
            `bulk.seed_planning_graph: 读取既有状态文件 ${rel} 失败（fail-closed，拒绝假定缺失导致回滚误删）：${detail}`,
          )
        }
      }
      stack.push({
        label: rel,
        undo: async () => {
          if (previous === null) await deleteFn(absPath)
          else await writeFn(absPath, previous)
        },
      })
    }
  }
  return stack
}

async function applyBulkSeedCollections(params: {
  projectPath: string
  collections: Record<string, Record<string, unknown>[]>
  deps?: BulkSeedDeps
}): Promise<{ executed: number; appliedLabels: string[]; warnings: string[] }> {
  const { projectPath, collections, deps } = params
  const upsertCharacter = deps?.upsertCharacter ?? ((pp, p) => upsertCharacterEntityFromParams(pp, p))
  const upsertEntity = deps?.upsertEntity ?? ((pp, p) => runEntityUpsert(pp, p))
  const upsertForeshadowing = deps?.upsertForeshadowing ?? ((pp, p) => runForeshadowingUpsert(pp, p))
  const upsertSubplot = deps?.upsertSubplot ?? ((pp, p) => runSubplotUpsert(pp, p))
  const runSteward = deps?.runSteward ?? ((op, pp, p) => runStewardBridgeRequest(op, pp, p))

  let executed = 0
  const appliedLabels: string[] = []
  const runItems = async (
    items: Record<string, unknown>[],
    label: string,
    exec: (item: Record<string, unknown>) => Promise<unknown>,
  ) => {
    for (let i = 0; i < items.length; i += 1) {
      await exec(items[i]!)
      executed += 1
      appliedLabels.push(`${label}[${i}]`)
    }
  }

  const steps: Array<[string, (item: Record<string, unknown>) => Promise<unknown>]> = [
    ["worldSections", (item) => runSteward("steward-world-write", projectPath, { action: "upsert_world_section", ...item })],
    ["entities", (item) => upsertEntity(projectPath, item)],
    ["characters", (item) => upsertCharacter(projectPath, item)],
    ["foreshadowing", (item) => upsertForeshadowing(projectPath, item)],
    ["subplots", (item) => upsertSubplot(projectPath, item)],
    ["storylines", (item) => runSteward("steward-planning-write", projectPath, { action: "upsert_storyline", ...item })],
    ["sceneBeats", (item) => runSteward("steward-planning-write", projectPath, { action: "upsert_scene_beat", ...item })],
    ["chronicle", (item) => runSteward("steward-planning-write", projectPath, { action: "upsert_chronicle_event", ...item })],
    ["characterStates", (item) => runSteward("steward-planning-write", projectPath, { action: "upsert_character_state", ...item })],
  ]
  for (const [label, exec] of steps) {
    await runItems(collections[label] ?? [], label, exec)
  }
  const warnings =
    (collections.outlines?.length ?? 0) > 0
      ? ["outlines 集合请通过 outline.write 逐份写入主大纲以保留版本号校验"]
      : []
  return { executed, appliedLabels, warnings }
}

export async function runBulkSeedPlanningGraph(
  projectPath: string,
  params: Record<string, unknown>,
  deps?: BulkSeedDeps,
): Promise<BulkSeedResult> {
  const dryRun = params.dryRun === true
  // Phase 1：零写盘预检全部集合。
  const { collections, counts, totalPlanned } = collectPlannedCollections(params)
  if (totalPlanned === 0) {
    throw new Error("bulk.seed_planning_graph: 至少需要提供一个非空规划集合")
  }
  if (dryRun) {
    return { dryRun: true, totalPlanned, counts, executed: 0, warnings: [] }
  }

  const withLockFn = deps?.withLock ?? withProjectLock
  return withLockFn(projectRoot(projectPath), async () => {
    await assertBulkLeaseWritable(projectPath, "planning", params, deps?.assertLease)
    const readFn = deps?.readFileText ?? readFile
    const writeFn = deps?.writeFileAtomic ?? writeFileAtomic
    const deleteFn = deps?.deleteFile ?? deleteFile
    const listDirFn = deps?.listDirectory ?? listDirectory
    const root = projectRoot(projectPath)
    // Phase 2 前捕获涉及的 .novel/*.json 与 wiki/entities/*.md 写前快照，任一步骤失败即逆序恢复或删除。
    const stateRollbackStack = await captureBulkStateRollbacks(
      projectPath,
      collections,
      readFn,
      writeFn,
      deleteFn,
    )
    const touchesEntities = (collections.entities?.length ?? 0) > 0 || (collections.characters?.length ?? 0) > 0
    const entityDirBackups = touchesEntities
      ? await captureWikiDirsBackup(root, ["wiki/entities"], { readFileText: readFn, listDirectory: listDirFn })
      : []

    try {
      const { executed, warnings } = await applyBulkSeedCollections({ projectPath, collections, deps })
      ;(deps?.bumpDataVersion ?? (() => getWikiStorePort().getState()?.bumpDataVersion?.()))()
      return { dryRun: false, totalPlanned, counts, executed, warnings }
    } catch (err) {
      await rollbackBulkStack(stateRollbackStack, "bulk.seed_planning_graph")
      if (entityDirBackups.length > 0) {
        const runStep: RollbackStepRunner = async (label, fn) => {
          try {
            await fn()
          } catch (rollbackErr) {
            logger.warn("mcp:bulk-import", "bulk.seed_planning_graph wiki rollback step failed", {
              step: label,
              error: toErrorMessage(rollbackErr),
            })
          }
        }
        await rollbackWikiDirsBackup(
          entityDirBackups,
          { readFileText: readFn, writeFileText: writeFn, deleteFile: deleteFn, listDirectory: listDirFn },
          runStep,
        )
      }
      throw new Error(
        `bulk.seed_planning_graph 写入中断并已回滚 ${stateRollbackStack.length} 个状态文件：${toErrorMessage(err)}`,
      )
    }
  })
}

export interface BatchImportChapterInput {
  chapterNumber: number
  title: string
  content: string
  expectedSha256?: string
  snapshot?: Record<string, unknown>
}

export interface BatchImportVerifiedDeps {
  readFileText?: (path: string) => Promise<string>
  writeFileAtomic?: typeof writeFileAtomic
  deleteFile?: typeof deleteFile
  createDirectory?: typeof createDirectory
  listDirectory?: typeof listDirectory
  findChapterFileByNumber?: typeof findChapterFileByNumber
  invalidateChapterCache?: typeof invalidateChapterCache
  resolveChapterPath?: (projectPath: string, chapterNumber: number, title: string) => string
  prepareInteractiveSnapshot?: typeof prepareInteractiveChapterSnapshot
  commitInteractiveSnapshot?: typeof commitInteractiveChapterSnapshot
  loadSnapshot?: typeof loadSnapshot
  listSnapshotHistory?: typeof listSnapshotHistory
  deleteChapterSnapshots?: typeof deleteChapterSnapshots
  restoreSnapshotHistory?: typeof restoreSnapshotHistory
  syncLivingDocs?: typeof syncLivingDocsAfterChapterAccept
  assertLease?: typeof assertLeaseWritable
  withLock?: <T>(projectPath: string, fn: () => Promise<T>) => Promise<T>
  bumpDataVersion?: () => void
  novelMode?: boolean
}

export interface BatchImportVerifiedResult {
  dryRun: boolean
  totalPlanned: number
  importedChapters: number[]
  committedSnapshots: number[]
  rolledBack: boolean
}

function defaultResolveChapterPath(projectPath: string, chapterNumber: number, title: string): string {
  const safeTitle = title.replace(/[\\/:*?"<>|]/g, "-").trim() || `第${chapterNumber}章`
  const padded = String(chapterNumber).padStart(3, "0")
  return `${projectPath.replace(/[\\/]+$/, "")}/wiki/chapters/${padded}-${safeTitle}.md`
}

async function verifyBatchItemSha256(
  chapterNumber: number,
  content: string,
  expectedSha256: string | undefined,
): Promise<void> {
  if (!expectedSha256) return
  const actualSha = (await computeCheckpointDigest(content)).toLowerCase()
  if (actualSha !== expectedSha256) {
    throw new Error(
      `chapter.batch_import_verified: 第 ${chapterNumber} 章 SHA-256 不匹配（expected=${expectedSha256}, actual=${actualSha}）`,
    )
  }
}

function asPlainRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

async function validateSingleBatchImportItem(
  raw: unknown,
  idx: number,
  seen: Set<number>,
): Promise<BatchImportChapterInput> {
  const rec = asPlainRecord(raw)
  if (!rec) {
    throw new Error(`chapter.batch_import_verified: chapters[${idx}] 必须是对象`)
  }
  const chNum = rec.chapterNumber
  if (typeof chNum !== "number" || !Number.isInteger(chNum) || chNum < 1 || chNum > 10_000) {
    throw new Error(`chapter.batch_import_verified: chapters[${idx}].chapterNumber 非法`)
  }
  if (seen.has(chNum)) {
    throw new Error(`chapter.batch_import_verified: 存在重复章号 ${chNum}`)
  }
  seen.add(chNum)
  const title = typeof rec.title === "string" ? rec.title.trim() : ""
  const content = typeof rec.content === "string" ? rec.content : ""
  if (!title || !content.trim()) {
    throw new Error(`chapter.batch_import_verified: 第 ${chNum} 章标题或正文为空`)
  }
  const rawSha = typeof rec.expectedSha256 === "string" ? rec.expectedSha256.trim().toLowerCase() : ""
  const expectedSha256 = rawSha || undefined
  await verifyBatchItemSha256(chNum, content, expectedSha256)
  return { chapterNumber: chNum, title, content, expectedSha256, snapshot: asPlainRecord(rec.snapshot) }
}

async function validateBatchImportItems(
  rawChapters: unknown,
): Promise<BatchImportChapterInput[]> {
  if (!Array.isArray(rawChapters) || rawChapters.length === 0) {
    throw new Error("chapter.batch_import_verified: chapters 必须为非空数组")
  }
  const seen = new Set<number>()
  const result: BatchImportChapterInput[] = []
  for (let i = 0; i < rawChapters.length; i += 1) {
    result.push(await validateSingleBatchImportItem(rawChapters[i], i, seen))
  }
  return result.sort((a, b) => a.chapterNumber - b.chapterNumber)
}

function validateBatchItemSnapshotsSanity(
  items: readonly BatchImportChapterInput[],
  commitSnapshots: boolean,
): void {
  if (!commitSnapshots) return
  for (const item of items) {
    if (!item.snapshot) continue
    const candidate = {
      ...item.snapshot,
      chapterNumber: item.snapshot.chapterNumber ?? item.chapterNumber,
    }
    const sanity = validateChapterSnapshotSanity(candidate, {
      expectedChapterNumber: item.chapterNumber,
    })
    if (!sanity.ok) {
      const reasons = sanity.blockingIssues.map((i) => `${i.code}: ${i.message}`).join("；")
      throw new Error(
        `SNAPSHOT_SANITY_BLOCKED: 第 ${item.chapterNumber} 章快照健全性校验未通过：${reasons}`,
      )
    }
  }
}

function formatImportedChapterContent(
  item: BatchImportChapterInput,
  previousContent: string | null,
  commitSnapshots: boolean,
): string {
  const hasIncomingFm = FRONTMATTER_BLOCK_RE.test(item.content)
  const incoming = parseFrontmatter(item.content)
  const prevParsed = previousContent ? parseFrontmatter(previousContent) : null
  const prevFm = prevParsed?.frontmatter ?? {}
  const hasPrevFm = Object.keys(prevFm).length > 0
  const needsFinal = commitSnapshots && Boolean(item.snapshot)

  // #207.1：原位覆写既有章节时保留原 frontmatter 元数据（created/timelineMode/storyDayOffset/volume 等），
  // 并同步 chapter_number / title / chapter_status，杜绝写裂或丢失 frontmatter。
  if (hasPrevFm) {
    const incomingFm = hasIncomingFm ? incoming.frontmatter : null
    const merged: Record<string, unknown> = {
      ...prevFm,
      ...(incomingFm ?? {}),
      type: incomingFm?.type ?? prevFm.type ?? "chapter",
      chapter_number: item.chapterNumber,
      title: (typeof incomingFm?.title === "string" && incomingFm.title.trim())
        ? incomingFm.title
        : item.title,
    }
    if (needsFinal && !isFinalChapter(merged)) {
      merged.chapter_status = "final"
    }
    const yamlPayload = yaml
      .dump(merged, { lineWidth: -1, noRefs: true, sortKeys: false })
      .trimEnd()
    return `---\n${yamlPayload}\n---\n\n${incoming.body.replace(/^\s*/, "")}`
  }

  if (hasIncomingFm) {
    if (needsFinal && !isFinalChapter(incoming.frontmatter ?? {})) {
      return updateChapterStatus(item.content, "final")
    }
    return item.content
  }

  if (needsFinal) {
    const createdFm: Record<string, unknown> = {
      type: "chapter",
      chapter_number: item.chapterNumber,
      title: item.title,
      chapter_status: "final",
    }
    const yamlPayload = yaml
      .dump(createdFm, { lineWidth: -1, noRefs: true, sortKeys: false })
      .trimEnd()
    return `---\n${yamlPayload}\n---\n\n${item.content.replace(/^\s*/, "")}`
  }
  return item.content
}

async function preflightBatchChapterTargets(params: {
  projectPath: string
  items: BatchImportChapterInput[]
  overwriteExisting: boolean
  readFn: (path: string) => Promise<string>
  pathFn: (projectPath: string, chapterNumber: number, title: string) => string
  findChapterFn: (projectPath: string, chapterNumber: number) => Promise<string | null>
}): Promise<Map<number, { path: string; previous: string | null }>> {
  const { projectPath, items, overwriteExisting, readFn, pathFn, findChapterFn } = params
  const targets = new Map<number, { path: string; previous: string | null }>()
  for (const item of items) {
    // #207.1：先按章号查重，命中既有章节（如 chapter-048.md）时原位更新，避免生成双份不同名正文。
    const existingByNumber = await findChapterFn(projectPath, item.chapterNumber)
    const targetPath = existingByNumber ?? pathFn(projectPath, item.chapterNumber, item.title)
    let previous: string | null = null
    try {
      previous = await readFn(targetPath)
    } catch (err) {
      if (isFileNotFoundError(err)) {
        previous = null
      } else {
        const detail = toErrorMessage(err)
        logger.warn("mcp:bulk-import", "read existing chapter target failed (fail-closed)", {
          chapterNumber: item.chapterNumber,
          targetPath,
          error: detail,
        })
        throw new Error(
          `chapter.batch_import_verified: 预检读取第 ${item.chapterNumber} 章目标文件失败（fail-closed，拒绝假定缺失导致回滚误删）：${detail}`,
        )
      }
    }
    if ((previous !== null || existingByNumber !== null) && !overwriteExisting) {
      throw new Error(
        `chapter.batch_import_verified: 第 ${item.chapterNumber} 章目标文件已存在（如需覆盖请显式传 overwriteExisting: true）`,
      )
    }
    targets.set(item.chapterNumber, { path: targetPath, previous })
  }
  return targets
}

async function captureChapterSnapshotUndoEntry(
  projectPath: string,
  chapterNumber: number,
  deps?: BatchImportVerifiedDeps,
): Promise<BulkRollbackEntry> {
  const loadSnapFn = deps?.loadSnapshot ?? loadSnapshot
  const listHistFn = deps?.listSnapshotHistory ?? listSnapshotHistory
  const deleteSnapFn = deps?.deleteChapterSnapshots ?? deleteChapterSnapshots
  const restoreHistFn = deps?.restoreSnapshotHistory ?? restoreSnapshotHistory

  let hadCommitted = false
  let preHistoryNames = new Set<string>()
  try {
    hadCommitted = (await loadSnapFn(projectPath, chapterNumber)) !== null
  } catch (err) {
    logger.warn("mcp:bulk-import", "loadSnapshot probe failed before bulk import; assuming uncommitted", {
      chapterNumber,
      error: toErrorMessage(err),
    })
    hadCommitted = false
  }
  if (hadCommitted) {
    try {
      preHistoryNames = new Set((await listHistFn(projectPath, chapterNumber)).map((h) => h.fileName))
    } catch (err) {
      logger.warn("mcp:bulk-import", "listSnapshotHistory probe failed before bulk import; fallback empty", {
        chapterNumber,
        error: toErrorMessage(err),
      })
      preHistoryNames = new Set<string>()
    }
  }
  return {
    label: `snapshot-ch-${chapterNumber}`,
    undo: async () => {
      if (!hadCommitted) {
        await deleteSnapFn(projectPath, chapterNumber)
        return
      }
      const afterHist = await listHistFn(projectPath, chapterNumber)
      const newlyArchived = afterHist.find((h) => !preHistoryNames.has(h.fileName))
      if (newlyArchived) {
        await restoreHistFn(projectPath, chapterNumber, newlyArchived.fileName)
      }
    },
  }
}

async function writeAndCommitSingleImportedChapter(params: {
  projectPath: string
  item: BatchImportChapterInput
  target: { path: string; previous: string | null }
  commitSnapshots: boolean
  writeFn: typeof writeFileAtomic
  deleteFn: typeof deleteFile
  rollbackStack: BulkRollbackEntry[]
  deps?: BatchImportVerifiedDeps
}): Promise<boolean> {
  const { projectPath, item, target, commitSnapshots, writeFn, deleteFn, rollbackStack, deps } = params
  // 保留既有章节 frontmatter 并确保终稿章具备 `chapter_status: final`，以通过 prepareInteractiveChapterSnapshot 校验。
  const contentToWrite = formatImportedChapterContent(item, target.previous, commitSnapshots)
  await writeFn(target.path, contentToWrite)
  rollbackStack.push({
    label: `ch-${item.chapterNumber}`,
    undo: async () => {
      if (target.previous === null) await deleteFn(target.path)
      else await writeFn(target.path, target.previous)
    },
  })
  if (!commitSnapshots || !item.snapshot) return false
  const prepareFn = deps?.prepareInteractiveSnapshot ?? prepareInteractiveChapterSnapshot
  const commitFn = deps?.commitInteractiveSnapshot ?? commitInteractiveChapterSnapshot
  const prepared = await prepareFn(
    projectPath,
    target.path,
    item.chapterNumber,
    JSON.stringify(item.snapshot),
    { novelMode: deps?.novelMode ?? true },
  )
  if (!prepared.ok) {
    throw new Error(`第 ${item.chapterNumber} 章快照预检失败: ${prepared.error}`)
  }
  const snapshotUndo = await captureChapterSnapshotUndoEntry(projectPath, item.chapterNumber, deps)
  rollbackStack.push(snapshotUndo)
  await commitFn(projectPath, prepared.prepared, {
    confirmed: true,
    verifyReadback: true,
    onDataVersionBump: deps?.bumpDataVersion,
  })
  return true
}

export async function runChapterBatchImportVerified(
  projectPath: string,
  params: Record<string, unknown>,
  deps?: BatchImportVerifiedDeps,
): Promise<BatchImportVerifiedResult> {
  const dryRun = params.dryRun === true
  const overwriteExisting = params.overwriteExisting === true
  const commitSnapshots = params.commitSnapshots !== false
  const items = await validateBatchImportItems(params.chapters)
  // #207.1：Phase 1 接入快照健全性门禁，阻断空/异常/章号失配快照。
  validateBatchItemSnapshotsSanity(items, commitSnapshots)

  const readFn = deps?.readFileText ?? readFile
  const writeFn = deps?.writeFileAtomic ?? writeFileAtomic
  const deleteFn = deps?.deleteFile ?? deleteFile
  const mkdirFn = deps?.createDirectory ?? createDirectory
  const listDirFn = deps?.listDirectory ?? listDirectory
  const pathFn = deps?.resolveChapterPath ?? defaultResolveChapterPath
  const findChapterFn = deps?.findChapterFileByNumber ?? findChapterFileByNumber
  const invalidateCacheFn = deps?.invalidateChapterCache ?? invalidateChapterCache
  const withLockFn = deps?.withLock ?? withProjectLock

  // Phase 1：预检目标路径是否已存在，并捕获写前映像供失败逆序回滚。
  const targets = await preflightBatchChapterTargets({
    projectPath,
    items,
    overwriteExisting,
    readFn,
    pathFn,
    findChapterFn,
  })
  if (dryRun) {
    return {
      dryRun: true,
      totalPlanned: items.length,
      importedChapters: [],
      committedSnapshots: [],
      rolledBack: false,
    }
  }

  return withLockFn(projectRoot(projectPath), async () => {
    // #207.1：写前逐章 + canon 租约校验，阻断多智能体租约旁路。
    const hasAnySnapshot = commitSnapshots && items.some((i) => Boolean(i.snapshot))
    for (const item of items) {
      await assertBulkLeaseWritable(projectPath, `chapter:${item.chapterNumber}`, params, deps?.assertLease)
    }
    if (hasAnySnapshot) {
      await assertBulkLeaseWritable(projectPath, "canon", params, deps?.assertLease)
    }

    const root = projectRoot(projectPath)
    // #207.1：复用 batch-primitives-rollback 捕获全真源（4 大域容器/timeline/facts/status/source-taint/living docs）与 wiki 目录写前映像。
    const rawTruthBackups = await captureRawFilesBackup(
      root,
      hasAnySnapshot ? BATCH_IMPORT_RAW_TRUTH_REL_PATHS : LIVING_DOCS_REL_PATHS,
      { readFileText: readFn },
    )
    const wikiDirBackups = hasAnySnapshot
      ? await captureWikiDirsBackup(root, SNAPSHOT_WIKI_DIRS, { readFileText: readFn, listDirectory: listDirFn })
      : []

    const rollbackStack: BulkRollbackEntry[] = []
    const importedChapters: number[] = []
    const committedSnapshots: number[] = []
    try {
      await mkdirFn(`${root}/wiki/chapters`)
      for (const item of items) {
        const committed = await writeAndCommitSingleImportedChapter({
          projectPath,
          item,
          target: targets.get(item.chapterNumber)!,
          commitSnapshots,
          writeFn,
          deleteFn,
          rollbackStack,
          deps,
        })
        importedChapters.push(item.chapterNumber)
        if (committed) committedSnapshots.push(item.chapterNumber)
      }
    } catch (err) {
      await rollbackBulkStack(rollbackStack, "chapter.batch_import_verified")
      const runStep: RollbackStepRunner = async (label, fn) => {
        try {
          await fn()
        } catch (rollbackErr) {
          logger.warn("mcp:bulk-import", "chapter.batch_import_verified truth rollback step failed", {
            step: label,
            error: toErrorMessage(rollbackErr),
          })
        }
      }
      await rollbackRawFilesBackup(
        rawTruthBackups,
        { readFileText: readFn, writeFileText: writeFn, deleteFile: deleteFn },
        runStep,
        "batch-truth",
      )
      await rollbackWikiDirsBackup(
        wikiDirBackups,
        { readFileText: readFn, writeFileText: writeFn, deleteFile: deleteFn, listDirectory: listDirFn },
        runStep,
      )
      invalidateCacheFn(projectPath)
      throw new Error(
        `chapter.batch_import_verified 失败并已逆序回滚 ${rollbackStack.length} 个章节：${toErrorMessage(err)}`,
      )
    }

    invalidateCacheFn(projectPath)
    // #207.5：批量导入成功后非阻断触发 living docs 同步（overview.md / index.md / log.md）。
    const latestImported = items[items.length - 1]
    if (latestImported) {
      const syncDocs = deps?.syncLivingDocs ?? syncLivingDocsAfterChapterAccept
      await syncDocs(projectPath, {
        chapterNumber: latestImported.chapterNumber,
        chapterTitle: latestImported.title,
        wordCount: latestImported.content.replace(/\s+/g, "").length,
      }).catch((err) => {
        logger.warn("mcp:bulk-import", "syncLivingDocsAfterChapterAccept skipped after batch_import_verified", {
          chapterNumber: latestImported.chapterNumber,
          error: toErrorMessage(err),
        })
      })
    }
    ;(deps?.bumpDataVersion ?? (() => getWikiStorePort().getState()?.bumpDataVersion?.()))()
    return {
      dryRun: false,
      totalPlanned: items.length,
      importedChapters,
      committedSnapshots,
      rolledBack: false,
    }
  })
}
