// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

/**
 * 零 API Key 记忆闭环暂存器（Staging-first）。
 *
 * 将外部或内嵌 Antigravity 提取的 `ChapterSnapshot` JSON 候选校验并原子落盘至
 * `<projectPath>/.novel/staging/snapshots/ch-<N>.json`，供用户在 Niko Buddy UI 中
 * 一键预填、核对并人工确认提交（`commitPreparedChapterIngest`）。
 * 绝不直写正式记忆（`.novel/memory/` / SQLite / Canon）。
 */

import { isTauri } from "@tauri-apps/api/core"
import { createDirectory, deleteFile, listDirectory, readFile, writeFileAtomic } from "@/commands/fs"
import { listEntityFiles } from "@/lib/novel/canon"
import { listSnapshots } from "@/lib/novel/chapter"
import { loadCharacterStates } from "@/lib/novel/character"
import {
  validateChapterSnapshotSanity,
  type ValidateChapterSnapshotSanityOptions,
} from "@/lib/novel/memory"
import { computeCheckpointDigest } from "@/lib/novel/pipeline"
import { logger, toErrorMessage } from "@/lib/utils"
import { projectRoot } from "./state-bridge-types"

const STAGED_SNAPSHOT_FILENAME_RE = /^ch-(\d+)\.json$/

export interface StagedSnapshotEnvelope {
  schemaVersion: 1
  chapterNumber: number
  stagedAt: string
  sha256: string
  sourceDraftId?: string
  snapshot: Record<string, unknown>
}

export interface StagedSnapshotSummary {
  chapterNumber: number
  path: string
  stagedAt: string
  sha256: string
  sourceDraftId?: string
  summaryPreview: string
  rawSnapshotJson: string
}

export interface SnapshotStagingFsDeps {
  createDirectory: (path: string) => Promise<void>
  writeFileAtomic: (path: string, contents: string) => Promise<void>
  listDirectory: (path: string) => Promise<Array<{ name: string; path: string; is_dir?: boolean }>>
  readFile: (path: string) => Promise<string>
  deleteFile: (path: string) => Promise<void>
  loadSnapshotSanityOptions?: (projectPath: string) => Promise<ValidateChapterSnapshotSanityOptions>
}

/** 加载项目默认快照防毒门上下文（活人角色名录 + 已注册实体表）；非 Tauri 环境安全降级为空对象。 */
export async function loadDefaultSnapshotSanityOptions(
  projectPath: string,
): Promise<ValidateChapterSnapshotSanityOptions> {
  if (!isTauri()) return {}
  const knownLivingCharacters = new Set<string>()
  const registeredEntities = new Set<string>()
  try {
    const charStore = await loadCharacterStates(projectPath)
    for (const ch of charStore.characters) {
      const name = ch.characterName?.trim()
      if (!name) continue
      registeredEntities.add(name)
      if (ch.isAlive !== false && ch.deathChapter == null) {
        knownLivingCharacters.add(name)
      }
    }
  } catch (err) {
    logger.warn("mcp:snapshot-staging", "loadCharacterStates skipped in snapshot sanity precheck", {
      error: toErrorMessage(err),
    })
  }
  try {
    const entityFiles = await listEntityFiles(projectPath)
    for (const ent of entityFiles) {
      const name = ent.name?.replace(/\.md$/i, "").trim()
      if (name) registeredEntities.add(name)
    }
  } catch (err) {
    logger.warn("mcp:snapshot-staging", "listEntityFiles skipped in snapshot sanity precheck", {
      error: toErrorMessage(err),
    })
  }
  return {
    ...(knownLivingCharacters.size > 0 ? { knownLivingCharacters } : {}),
    ...(registeredEntities.size > 0 ? { registeredEntities } : {}),
  }
}

const defaultFsDeps: SnapshotStagingFsDeps = {
  createDirectory,
  writeFileAtomic,
  listDirectory,
  readFile,
  deleteFile,
}

function stagingDir(projectPath: string): string {
  return `${projectRoot(projectPath)}/.novel/staging/snapshots`
}

function stagingFilePath(projectPath: string, chapterNumber: number): string {
  return `${stagingDir(projectPath)}/ch-${chapterNumber}.json`
}

function assertValidSnapshotObject(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("snapshot.stage_candidate: `snapshot` 必须是 JSON 对象")
  }
  const obj = raw as Record<string, unknown>
  const hasAnySignal =
    typeof obj.summary === "string"
    || Array.isArray(obj.characters)
    || Array.isArray(obj.events)
    || Array.isArray(obj.newCanonFacts)
    || Array.isArray(obj.foreshadowingChanges)
    || Array.isArray(obj.foreshadowings)
    || Array.isArray(obj.worldFacts)
  if (!hasAnySignal) {
    throw new Error(
      "snapshot.stage_candidate: `snapshot` 至少须包含 summary / characters / events / newCanonFacts / foreshadowingChanges 之一",
    )
  }
  return obj
}

function hasNonEmptyNestedString(
  mapRaw: unknown,
  field: string,
): boolean {
  if (!mapRaw || typeof mapRaw !== "object" || Array.isArray(mapRaw)) return false
  return Object.values(mapRaw as Record<string, unknown>).some((detail) => {
    if (!detail || typeof detail !== "object" || Array.isArray(detail)) return false
    const value = (detail as Record<string, unknown>)[field]
    return typeof value === "string" && value.trim().length > 0
  })
}

function collectSnapshotAssetHints(normalizedSnapshot: Record<string, unknown>): string[] {
  const hints: string[] = []
  if (!hasNonEmptyNestedString(normalizedSnapshot.characterDetails, "arcChange")) {
    hints.push(
      "未包含 `characterDetails.<角色>.arcChange`：提交后 `emotional-arcs.json` 不会新增本章情感弧线（亦可通过 `planning.upsert_emotional_arc` 补录）。",
    )
  }
  if (!hasNonEmptyNestedString(normalizedSnapshot.itemDetails, "holder")) {
    hints.push(
      "未包含 `itemDetails.<物品>.holder`：提交后 `resource-ledger.json` 不会记录本章物品归属（亦可通过 `planning.upsert_resource_ledger` 补录）。",
    )
  }
  const knowledgeRaw = normalizedSnapshot.knowledgeChanges
  const hasKnowledgeChanges =
    Array.isArray(knowledgeRaw)
    && knowledgeRaw.some(
      (entry) =>
        (typeof entry === "string" && entry.trim().length > 0)
        || (Boolean(entry && typeof entry === "object" && !Array.isArray(entry))
          && typeof (entry as Record<string, unknown>).character === "string"
          && ((entry as Record<string, unknown>).character as string).trim().length > 0),
    )
  if (!hasKnowledgeChanges) {
    hints.push(
      "未包含 `knowledgeChanges`：提交后 `cognition-state.json` 不会更新本章角色认知变化（支持结构化 `{ character, learns/forgets/misbelieves }` 或自然语言字符串数组）。",
    )
  }
  return hints
}

/** 校验并原子暂存 `ChapterSnapshot` 候选 JSON 到 `.novel/staging/snapshots/ch-<N>.json`。 */
export async function runSnapshotStageCandidate(
  projectPath: string,
  params: Record<string, unknown>,
  deps: Partial<SnapshotStagingFsDeps> = {},
): Promise<Record<string, unknown>> {
  const fsDeps: SnapshotStagingFsDeps = { ...defaultFsDeps, ...deps }
  const chapterNumber = params.chapterNumber
  if (
    typeof chapterNumber !== "number"
    || !Number.isInteger(chapterNumber)
    || chapterNumber < 1
    || chapterNumber > 100_000
  ) {
    throw new Error("snapshot.stage_candidate: `chapterNumber` 必须是 1..=100000 的正整数")
  }
  const snapshotObj = assertValidSnapshotObject(params.snapshot)
  // Issue #215-3：暂存落盘前即执行确定性快照防毒门（若 snapshot 显式携带不匹配章号也一并拦截），阻塞时零落盘
  const candidateForSanity: Record<string, unknown> =
    snapshotObj.chapterNumber !== undefined
      ? snapshotObj
      : { ...snapshotObj, chapterNumber }
  const loadSanityOpts = deps.loadSnapshotSanityOptions ?? loadDefaultSnapshotSanityOptions
  const sanityOpts = (await loadSanityOpts(projectPath)) ?? {}
  const sanity = validateChapterSnapshotSanity(candidateForSanity, {
    ...sanityOpts,
    expectedChapterNumber: chapterNumber,
  })
  if (!sanity.ok) {
    throw new Error(`SNAPSHOT_SANITY_BLOCKED: ${sanity.summary}`)
  }
  const normalizedSnapshot: Record<string, unknown> = {
    ...snapshotObj,
    chapterNumber,
  }
  const rawSnapshotJson = JSON.stringify(normalizedSnapshot, null, 2)
  const sha256 = await computeCheckpointDigest(rawSnapshotJson)
  const sourceDraftId =
    typeof params.sourceDraftId === "string" && params.sourceDraftId.trim()
      ? params.sourceDraftId.trim()
      : undefined
  const envelope: StagedSnapshotEnvelope = {
    schemaVersion: 1,
    chapterNumber,
    stagedAt: new Date().toISOString(),
    sha256,
    ...(sourceDraftId ? { sourceDraftId } : {}),
    snapshot: normalizedSnapshot,
  }
  const dir = stagingDir(projectPath)
  const filePath = stagingFilePath(projectPath, chapterNumber)
  await fsDeps.createDirectory(dir)
  await fsDeps.writeFileAtomic(filePath, `${JSON.stringify(envelope, null, 2)}\n`)
  const warnings: string[] = []
  const povRaw = normalizedSnapshot.povCharacter
  if (typeof povRaw !== "string" || !povRaw.trim()) {
    warnings.push(
      "snapshot 缺少 `povCharacter`（非阻断建议）：补充视角角色与 `presentCharacters` 可提升 `canon.facts_known_by` 归因与记忆完整度。",
    )
  }
  const assetHints = collectSnapshotAssetHints(normalizedSnapshot)
  return {
    staged: true,
    chapterNumber,
    path: filePath,
    sha256,
    stagedAt: envelope.stagedAt,
    formalMemoryMutated: false,
    ...(warnings.length > 0 ? { warnings } : {}),
    ...(sanity.warnings.length > 0 ? { sanityWarnings: sanity.warnings } : {}),
    ...(assetHints.length > 0 ? { assetHints } : {}),
    nextAction:
      "请在 Niko Buddy 草稿抽屉或记忆中心点击该暂存候选进行只读预览，确认后通过 commitPreparedChapterIngest 入库正式记忆。",
  }
}

/** 列出当前项目 `.novel/staging/snapshots/` 下的全部暂存候选（供 B1/B2 UI 一键预览入库）。 */
export async function listStagedSnapshots(
  projectPath: string,
  deps: Partial<SnapshotStagingFsDeps> = {},
): Promise<StagedSnapshotSummary[]> {
  const trimmed = projectPath.trim()
  if (!trimmed) return []
  const fsDeps: SnapshotStagingFsDeps = { ...defaultFsDeps, ...deps }
  let entries: Array<{ name: string; path: string; is_dir?: boolean }>
  try {
    entries = await fsDeps.listDirectory(stagingDir(trimmed))
  } catch (error) {
    logger.info("SnapshotStaging", "staging directory unavailable", {
      error: toErrorMessage(error),
    })
    return []
  }
  const results: StagedSnapshotSummary[] = []
  for (const entry of entries) {
    if (entry.is_dir) continue
    const m = STAGED_SNAPSHOT_FILENAME_RE.exec(entry.name)
    if (!m) continue
    try {
      const text = await fsDeps.readFile(entry.path)
      const parsed = JSON.parse(text) as Partial<StagedSnapshotEnvelope>
      if (!parsed || typeof parsed !== "object" || !parsed.snapshot || typeof parsed.snapshot !== "object") {
        continue
      }
      const ch = typeof parsed.chapterNumber === "number" ? parsed.chapterNumber : Number.parseInt(m[1]!, 10)
      const summaryText =
        typeof parsed.snapshot.summary === "string" ? parsed.snapshot.summary.trim() : ""
      results.push({
        chapterNumber: ch,
        path: entry.path,
        stagedAt: typeof parsed.stagedAt === "string" ? parsed.stagedAt : "",
        sha256: typeof parsed.sha256 === "string" ? parsed.sha256 : "",
        ...(typeof parsed.sourceDraftId === "string" ? { sourceDraftId: parsed.sourceDraftId } : {}),
        summaryPreview: summaryText.length > 80 ? `${summaryText.slice(0, 80)}…` : summaryText,
        rawSnapshotJson: JSON.stringify(parsed.snapshot, null, 2),
      })
    } catch (error) {
      logger.warn("SnapshotStaging", "skipping malformed staged snapshot file", {
        file: entry.name,
        error: toErrorMessage(error),
      })
    }
  }
  return results.sort((a, b) => b.chapterNumber - a.chapterNumber)
}

/** 提交或丢弃后清理对应章的暂存快照文件。 */
export async function removeStagedSnapshot(
  projectPath: string,
  chapterNumber: number,
  deps: Partial<SnapshotStagingFsDeps> = {},
): Promise<void> {
  const fsDeps: SnapshotStagingFsDeps = { ...defaultFsDeps, ...deps }
  try {
    await fsDeps.deleteFile(stagingFilePath(projectPath, chapterNumber))
  } catch (error) {
    logger.info("SnapshotStaging", "staged snapshot already removed or inaccessible", {
      chapterNumber,
      error: toErrorMessage(error),
    })
  }
}

export interface OrphanStagedSnapshotPruneResult {
  dryRun: boolean
  cleanedChapters: number[]
  cleanedPaths: string[]
  remainingStagedChapters: number[]
}

/**
 * Issue #81 / #87：自动清扫 `.novel/staging/snapshots/ch-<N>.json` 中的孤儿暂存文件
 * （仅清理对应章号已在 `.novel/snapshots/` 正式入库的暂存快照，未入库草稿暂存绝不误删）。
 * 支持 `dryRun: true` 仅扫描返回待清扫列表，不执行删除。
 */
export async function pruneOrphanStagedSnapshots(
  projectPath: string,
  deps: Partial<SnapshotStagingFsDeps> & {
    listCommittedSnapshots?: (pp: string) => Promise<number[]>
    dryRun?: boolean
  } = {},
): Promise<OrphanStagedSnapshotPruneResult> {
  const dryRun = deps.dryRun === true
  const fsDeps: SnapshotStagingFsDeps = { ...defaultFsDeps, ...deps }
  const listCommittedFn = deps.listCommittedSnapshots ?? listSnapshots
  const [staged, committed] = await Promise.all([
    listStagedSnapshots(projectPath, fsDeps),
    listCommittedFn(projectPath).catch((error) => {
      logger.warn("SnapshotStaging", "listCommittedSnapshots failed during orphan prune", {
        error: toErrorMessage(error),
      })
      return [] as number[]
    }),
  ])
  if (staged.length === 0) {
    return { dryRun, cleanedChapters: [], cleanedPaths: [], remainingStagedChapters: [] }
  }
  const committedSet = new Set(committed)
  const cleanedChapters: number[] = []
  const cleanedPaths: string[] = []
  const remainingStagedChapters: number[] = []

  for (const item of staged) {
    if (committedSet.has(item.chapterNumber)) {
      if (dryRun) {
        cleanedChapters.push(item.chapterNumber)
        cleanedPaths.push(item.path)
        continue
      }
      try {
        await fsDeps.deleteFile(item.path)
        cleanedChapters.push(item.chapterNumber)
        cleanedPaths.push(item.path)
      } catch (error) {
        logger.warn("SnapshotStaging", "failed to prune orphan staged snapshot", {
          chapterNumber: item.chapterNumber,
          path: item.path,
          error: toErrorMessage(error),
        })
        remainingStagedChapters.push(item.chapterNumber)
      }
    } else {
      remainingStagedChapters.push(item.chapterNumber)
    }
  }
  cleanedChapters.sort((a, b) => a - b)
  remainingStagedChapters.sort((a, b) => a - b)
  return { dryRun, cleanedChapters, cleanedPaths, remainingStagedChapters }
}

/**
 * Issue #87：独立 MCP 工具 `snapshot.prune_orphans` 处理器。
 * 零 LLM、安全清扫（或 `dryRun: true` 预览）已正式入库但残留在 `.novel/staging/snapshots/` 的孤儿暂存快照。
 */
export async function runSnapshotPruneOrphans(
  projectPath: string,
  params: Record<string, unknown>,
  deps: Partial<SnapshotStagingFsDeps> & {
    listCommittedSnapshots?: (pp: string) => Promise<number[]>
  } = {},
): Promise<Record<string, unknown>> {
  const dryRun = params.dryRun === true
  const res = await pruneOrphanStagedSnapshots(projectPath, { ...deps, dryRun })
  return {
    ok: true,
    dryRun,
    orphanCount: res.cleanedChapters.length,
    cleanedCount: dryRun ? 0 : res.cleanedChapters.length,
    cleanedChapters: res.cleanedChapters,
    cleanedPaths: res.cleanedPaths,
    remainingStagedChapters: res.remainingStagedChapters,
    formalMemoryMutated: false,
  }
}
