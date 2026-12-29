// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * 批量事务型冷启动导入工具（`bulk.seed_planning_graph`、`chapter.batch_import_verified`）。
 *
 * 两阶段协议：
 * - Phase 1：零写盘预检全部条目结构、重复键、SHA-256 与覆写约束；`dryRun: true` 直接返回摘要。
 * - Phase 2：按确定顺序执行写盘，记录写前文件映像或存在状态；任一步骤失败即逆序回滚已完成改动。
 */

import { createDirectory, deleteFile, readFile, writeFileAtomic } from "@/commands/fs"
import { isFinalChapter, updateChapterStatus } from "@/lib/novel/chapter"
import { getWikiStorePort } from "@/lib/novel/host-port"
import {
  DOMAIN_STORE_CONTAINER_FILES,
  commitInteractiveChapterSnapshot,
  prepareInteractiveChapterSnapshot,
} from "@/lib/novel/memory"
import { computeCheckpointDigest } from "@/lib/novel/pipeline"
import { parseFrontmatter } from "@/lib/frontmatter"
import { isFileNotFoundError, logger, toErrorMessage } from "@/lib/utils"

import { runEntityUpsert } from "./formal-commit-tools"
import { runForeshadowingUpsert, runSubplotUpsert } from "./planning-write-tools"
import { upsertCharacterEntityFromParams } from "./state-bridge-ops"
import { runStewardBridgeRequest } from "./steward-bridge"

interface BulkRollbackEntry {
  label: string
  undo: () => Promise<void>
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

  const readFn = deps?.readFileText ?? readFile
  const writeFn = deps?.writeFileAtomic ?? writeFileAtomic
  const deleteFn = deps?.deleteFile ?? deleteFile
  // Phase 2 前捕获涉及的 .novel/*.json 写前快照，任一步骤失败即逆序恢复或删除。
  const stateRollbackStack = await captureBulkStateRollbacks(
    projectPath,
    collections,
    readFn,
    writeFn,
    deleteFn,
  )

  try {
    const { executed, warnings } = await applyBulkSeedCollections({ projectPath, collections, deps })
    ;(deps?.bumpDataVersion ?? (() => getWikiStorePort().getState()?.bumpDataVersion?.()))()
    return { dryRun: false, totalPlanned, counts, executed, warnings }
  } catch (err) {
    await rollbackBulkStack(stateRollbackStack, "bulk.seed_planning_graph")
    throw new Error(
      `bulk.seed_planning_graph 写入中断并已回滚 ${stateRollbackStack.length} 个状态文件：${toErrorMessage(err)}`,
    )
  }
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
  resolveChapterPath?: (projectPath: string, chapterNumber: number, title: string) => string
  prepareInteractiveSnapshot?: typeof prepareInteractiveChapterSnapshot
  commitInteractiveSnapshot?: typeof commitInteractiveChapterSnapshot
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

async function preflightBatchChapterTargets(params: {
  projectPath: string
  items: BatchImportChapterInput[]
  overwriteExisting: boolean
  readFn: (path: string) => Promise<string>
  pathFn: (projectPath: string, chapterNumber: number, title: string) => string
}): Promise<Map<number, { path: string; previous: string | null }>> {
  const { projectPath, items, overwriteExisting, readFn, pathFn } = params
  const targets = new Map<number, { path: string; previous: string | null }>()
  for (const item of items) {
    const targetPath = pathFn(projectPath, item.chapterNumber, item.title)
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
    if (previous !== null && !overwriteExisting) {
      throw new Error(
        `chapter.batch_import_verified: 第 ${item.chapterNumber} 章目标文件已存在（如需覆盖请显式传 overwriteExisting: true）`,
      )
    }
    targets.set(item.chapterNumber, { path: targetPath, previous })
  }
  return targets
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
  // 若携带内联快照且需提交，确保落盘内容具备 `chapter_status: final` frontmatter，以通过 prepareInteractiveChapterSnapshot 终稿校验。
  let contentToWrite = item.content
  if (commitSnapshots && item.snapshot) {
    const { frontmatter } = parseFrontmatter(item.content)
    if (!isFinalChapter(frontmatter ?? {})) {
      contentToWrite = updateChapterStatus(item.content, "final")
    }
  }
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

  const readFn = deps?.readFileText ?? readFile
  const writeFn = deps?.writeFileAtomic ?? writeFileAtomic
  const deleteFn = deps?.deleteFile ?? deleteFile
  const mkdirFn = deps?.createDirectory ?? createDirectory
  const pathFn = deps?.resolveChapterPath ?? defaultResolveChapterPath

  // Phase 1：预检目标路径是否已存在，并捕获写前映像供失败逆序回滚。
  const targets = await preflightBatchChapterTargets({
    projectPath,
    items,
    overwriteExisting,
    readFn,
    pathFn,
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

  const rollbackStack: BulkRollbackEntry[] = []
  const importedChapters: number[] = []
  const committedSnapshots: number[] = []
  try {
    await mkdirFn(`${projectPath.replace(/[\\/]+$/, "")}/wiki/chapters`)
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
    throw new Error(
      `chapter.batch_import_verified 失败并已逆序回滚 ${rollbackStack.length} 个章节：${toErrorMessage(err)}`,
    )
  }

  ;(deps?.bumpDataVersion ?? (() => getWikiStorePort().getState()?.bumpDataVersion?.()))()
  return {
    dryRun: false,
    totalPlanned: items.length,
    importedChapters,
    committedSnapshots,
    rolledBack: false,
  }
}
