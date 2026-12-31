// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

/**
 * MCP Full 权限正式提交与规划实体写入工具（由 Rust 侧 `SessionScope::Full` / `Project` 门控与不可关闭审计守护）。
 *
 * - `runDraftAccept`：复用生产级 `acceptChapterDraftWithLifecycle` + `acceptDraftAndIngest`
 *   将待审草稿（单章 / 批量 / 全部 ready）按章号顺序转正，默认要求门控 `ready`（支持 `force: true`），
 *   可选自动联动提交同章 `.novel/staging/snapshots/ch-<N>.json` 与归档陈旧草稿；
 * - `runSnapshotCommit`：复用生产级 `prepareInteractiveChapterSnapshot` + `commitInteractiveChapterSnapshot`
 *   将已暂存或直传的 `ChapterSnapshot` 原子入库至正式记忆、Wiki `[[双链]]` 与 Rust Canon 图谱；
 * - `runEntityUpsert`：写入规划期非人物实体 Wiki 卡（location / organization / item / event / concept），
 *   支持标准 `## 关联` `- [[目标]] — 关系标签`，避免未转正章节前知识图谱为空。
 */

import { isTauri } from "@tauri-apps/api/core"
import { createDirectory, writeFileAtomic } from "@/commands/fs"
import { invokeTyped } from "@/lib/tauri-ipc-contracts.generated"
import {
  appendWikiMilestoneLog,
  resolveEntityPath,
  resolveProjectKnowledgeDirName,
  syncWikiIndex,
  syncWikiOverviewProgress,
  toProjectKnowledgeDisplayPath,
} from "@/lib/novel/canon"
import {
  acceptChapterDraftWithLifecycle,
  archiveStaleChapterDrafts,
  getDraftGateStatus,
  listChapterDrafts,
  readChapterDraftById,
  readDraftChapterNumber,
  resolveChapterDraftAdoptionTarget,
} from "@/lib/novel/chapter"
import {
  assertLeaseWritable,
  evaluateRemasterCommitGates,
  reconcileArchivedDraftsInStatus,
  type ChapterDraft,
} from "@/lib/novel/control-plane"
import { getWikiStorePort } from "@/lib/novel/host-port"
import {
  commitInteractiveChapterSnapshot,
  prepareInteractiveChapterSnapshot,
  validateChapterSnapshotSanity,
  type ValidateChapterSnapshotSanityOptions,
} from "@/lib/novel/memory"
import { acceptDraftAndIngest, computeCheckpointDigest } from "@/lib/novel/pipeline"
import { listScopeFiles } from "@/lib/novel/tools"
import { logger, toErrorMessage } from "@/lib/utils"
import type { LlmConfig, NovelConfig } from "@/types/app-config"

import {
  buildRemasterSnapshotCandidate,
  enforceRemasterCommitGatesIfEnabled,
  parseRemasterModeAndCampaignId,
} from "./remaster-commit-gate-helpers"
import {
  listStagedSnapshots,
  loadDefaultSnapshotSanityOptions,
  pruneOrphanStagedSnapshots,
  removeStagedSnapshot,
  type StagedSnapshotSummary,
} from "./snapshot-staging-tool"
import {
  buildPendingSnapshotTask,
  launchAsyncDraftAcceptJob,
  runDraftAcceptDryRun,
  type DraftAcceptPendingSnapshotTask,
} from "./draft-accept-jobs"

export { loadDefaultSnapshotSanityOptions }

export interface FormalRelationshipInput {
  target: string
  relation: string
  note?: string
}

export interface FormalCommitDeps {
  listDrafts: (projectPath: string) => Promise<ChapterDraft[]>
  readDraft: (projectPath: string, draftId: string) => Promise<ChapterDraft | null>
  listChapters: (projectPath: string) => Promise<Array<{ name: string; path: string }>>
  resolveAdoptionTarget: typeof resolveChapterDraftAdoptionTarget
  acceptChapterDraft: typeof acceptChapterDraftWithLifecycle
  acceptDraftAndIngest: typeof acceptDraftAndIngest
  archiveStaleDrafts: typeof archiveStaleChapterDrafts
  listStagedSnapshots: typeof listStagedSnapshots
  removeStagedSnapshot: typeof removeStagedSnapshot
  prepareInteractiveSnapshot: typeof prepareInteractiveChapterSnapshot
  commitInteractiveSnapshot: typeof commitInteractiveChapterSnapshot
  getConfigs: () => { novelConfig: NovelConfig; llmConfig: LlmConfig; novelMode?: boolean }
  bumpDataVersion: () => void
  createDirectory: typeof createDirectory
  writeFileAtomic: typeof writeFileAtomic
  resolveEntityPath: typeof resolveEntityPath
  assertLease: typeof assertLeaseWritable
  loadSnapshotSanityOptions?: (projectPath: string) => Promise<ValidateChapterSnapshotSanityOptions>
  evaluateRemasterCommitGates?: typeof evaluateRemasterCommitGates
}

const DEFAULT_FALLBACK_NOVEL_CONFIG = { autoIngestOnSave: false } as unknown as NovelConfig
const DEFAULT_FALLBACK_LLM_CONFIG = { provider: "openai", apiKey: "", baseUrl: "", model: "" } as unknown as LlmConfig

function buildDefaultDeps(): FormalCommitDeps {
  return {
    listDrafts: (pp) => listChapterDrafts(pp),
    readDraft: (pp, id) => readChapterDraftById(pp, id),
    listChapters: (pp) => listScopeFiles(pp, "chapters"),
    resolveAdoptionTarget: resolveChapterDraftAdoptionTarget,
    acceptChapterDraft: acceptChapterDraftWithLifecycle,
    acceptDraftAndIngest,
    archiveStaleDrafts: archiveStaleChapterDrafts,
    listStagedSnapshots,
    removeStagedSnapshot,
    prepareInteractiveSnapshot: prepareInteractiveChapterSnapshot,
    commitInteractiveSnapshot: commitInteractiveChapterSnapshot,
    getConfigs: () => {
      const state = getWikiStorePort().getState()
      return {
        novelConfig: state?.novelConfig ?? DEFAULT_FALLBACK_NOVEL_CONFIG,
        llmConfig: state?.llmConfig ?? DEFAULT_FALLBACK_LLM_CONFIG,
        novelMode: state?.novelMode ?? true,
      }
    },
    bumpDataVersion: () => {
      getWikiStorePort().getState()?.bumpDataVersion?.()
    },
    createDirectory,
    writeFileAtomic,
    resolveEntityPath,
    assertLease: assertLeaseWritable,
    loadSnapshotSanityOptions: loadDefaultSnapshotSanityOptions,
    evaluateRemasterCommitGates,
  }
}

interface FormalLeaseArgs {
  holder?: string
  etag?: string
}

function extractOptionalLeaseArgs(
  params: Record<string, unknown>,
  toolName: string,
): FormalLeaseArgs {
  const out: FormalLeaseArgs = {}
  if (params.leaseHolder !== undefined && params.leaseHolder !== null) {
    if (typeof params.leaseHolder !== "string" || params.leaseHolder.trim() === "") {
      throw new Error(`${toolName}: leaseHolder 必须是非空字符串`)
    }
    out.holder = params.leaseHolder.trim()
  }
  if (params.leaseEtag !== undefined && params.leaseEtag !== null) {
    if (typeof params.leaseEtag !== "string" || params.leaseEtag.trim() === "") {
      throw new Error(`${toolName}: leaseEtag 必须是非空字符串`)
    }
    out.etag = params.leaseEtag.trim()
  }
  return out
}

async function enforceFormalResourceLease(
  projectPath: string,
  resource: string,
  lease: FormalLeaseArgs | undefined,
  assertLease: typeof assertLeaseWritable,
): Promise<void> {
  const check = await assertLease(projectPath, {
    resource,
    ...(lease?.holder ? { holder: lease.holder } : {}),
    ...(lease?.etag ? { etag: lease.etag } : {}),
  })
  if (!check.ok) {
    throw new Error(
      `LEASE_CONFLICT: 资源 ${check.resource} 已被 ${check.activeLease.holder} 持有（expiresAt=${check.activeLease.expiresAt}），请先获取或释放租约`,
    )
  }
}

function mergeDeps(overrides?: Partial<FormalCommitDeps>): FormalCommitDeps {
  return { ...buildDefaultDeps(), ...overrides }
}

function chapterSortKey(draft: ChapterDraft): number {
  const num = readDraftChapterNumber(draft.chapterName)
  return num !== undefined ? num : Number.MAX_SAFE_INTEGER
}

function resolveEffectiveGateStatus(draft: ChapterDraft): string {
  if (draft.partial === true || draft.adoptionGate?.status === "partial") return "partial"
  if (draft.adoptionGate == null) {
    return draft.sourceConversationId === "manual" ? "passed" : "unassessed"
  }
  return getDraftGateStatus(draft)
}

function isReadyDraft(draft: ChapterDraft): boolean {
  return draft.status === "draft" && resolveEffectiveGateStatus(draft) === "passed"
}

function selectLatestReadyDraftsByChapter(drafts: readonly ChapterDraft[]): ChapterDraft[] {
  const byChapter = new Map<string, ChapterDraft>()
  for (const draft of drafts) {
    if (!isReadyDraft(draft)) continue
    const num = readDraftChapterNumber(draft.chapterName)
    const key = num !== undefined ? `ch:${num}` : `name:${draft.chapterName.trim()}`
    const prev = byChapter.get(key)
    if (!prev || draft.createdAt > prev.createdAt || (draft.createdAt === prev.createdAt && (draft.revisionRound ?? 0) > (prev.revisionRound ?? 0))) {
      byChapter.set(key, draft)
    }
  }
  return Array.from(byChapter.values()).sort(
    (a, b) => chapterSortKey(a) - chapterSortKey(b) || a.createdAt - b.createdAt,
  )
}

function extractChapterNumFromFile(file: { name: string; path: string }): number | undefined {
  return readDraftChapterNumber(file.name) ?? readDraftChapterNumber(file.path)
}

async function resolveFormalChapterPathByNumber(
  projectPath: string,
  chapterNumber: number,
  deps: FormalCommitDeps,
): Promise<string | null> {
  const chapters = await deps.listChapters(projectPath)
  const matched = chapters.find((ch) => extractChapterNumFromFile(ch) === chapterNumber)
  return matched ? matched.path : null
}

async function commitSingleSnapshotCore(
  projectPath: string,
  input: {
    chapterNumber: number
    rawSnapshotJson: string
    expectedSha256?: string
    fromStagingFile: boolean
    stagedSha256?: string
    formalChapterPath?: string
    lease?: FormalLeaseArgs
    preloadedSanityOptions?: ValidateChapterSnapshotSanityOptions
  },
  deps: FormalCommitDeps,
): Promise<Record<string, unknown>> {
  const { chapterNumber, rawSnapshotJson, expectedSha256, fromStagingFile, stagedSha256 } = input
  await enforceFormalResourceLease(projectPath, "canon", input.lease, deps.assertLease)
  await enforceFormalResourceLease(projectPath, `chapter:${chapterNumber}`, input.lease, deps.assertLease)
  if (expectedSha256) {
    const actualSha = stagedSha256 ?? (await computeCheckpointDigest(rawSnapshotJson))
    if (actualSha.toLowerCase() !== expectedSha256.toLowerCase()) {
      throw new Error(
        `SHA256_MISMATCH: 第 ${chapterNumber} 章快照校验失败（expected=${expectedSha256}, actual=${actualSha}）`,
      )
    }
  }
  const sanityOpts =
    input.preloadedSanityOptions ?? (await deps.loadSnapshotSanityOptions?.(projectPath)) ?? {}
  const sanity = validateChapterSnapshotSanity(rawSnapshotJson, {
    ...sanityOpts,
    expectedChapterNumber: chapterNumber,
  })
  if (!sanity.ok) {
    throw new Error(`SNAPSHOT_SANITY_BLOCKED: ${sanity.summary}`)
  }
  const chapterPath =
    input.formalChapterPath ?? (await resolveFormalChapterPathByNumber(projectPath, chapterNumber, deps))
  if (!chapterPath) {
    throw new Error(
      `FORMAL_CHAPTER_MISSING: 未找到第 ${chapterNumber} 章正式正文文件，请先调用 draft.accept 将该章草稿转正后再提交快照`,
    )
  }
  const { novelMode } = deps.getConfigs()
  const prepared = await deps.prepareInteractiveSnapshot(
    projectPath,
    chapterPath,
    chapterNumber,
    rawSnapshotJson,
    { novelMode: novelMode ?? true },
  )
  if (!prepared.ok) {
    throw new Error(`SNAPSHOT_PREPARE_FAILED(${prepared.errorCode}): ${prepared.error}`)
  }
  const committed = await deps.commitInteractiveSnapshot(projectPath, prepared.prepared, {
    confirmed: true,
    verifyReadback: true,
    onDataVersionBump: deps.bumpDataVersion,
  })
  let stagedFileRemoved = false
  if (fromStagingFile && committed.ingestResult.snapshot !== null) {
    await deps.removeStagedSnapshot(projectPath, chapterNumber)
    stagedFileRemoved = true
  }
  return {
    ok: true,
    chapterNumber,
    chapterPath,
    memoryStatus: committed.memoryStatus,
    canonOutcome: committed.ingestResult.canonOutcome ?? null,
    stagedFileRemoved,
    formalMemoryMutated: committed.ingestResult.snapshot !== null,
    ...(sanity.warnings.length > 0 ? { sanityWarnings: sanity.warnings } : {}),
  }
}

interface SnapshotCommitTarget {
  chapterNumber: number
  rawSnapshotJson: string
  fromStagingFile: boolean
  stagedSha256?: string
  expectedSha256?: string
}

async function resolveSnapshotCommitTargets(
  projectPath: string,
  params: Record<string, unknown>,
  deps: FormalCommitDeps,
): Promise<SnapshotCommitTarget[]> {
  const commitAllStaged = params.commitAllStaged === true
  const rawChapterNumbers = Array.isArray(params.chapterNumbers)
    ? params.chapterNumbers.filter((n): n is number => typeof n === "number" && Number.isInteger(n) && n >= 1)
    : []
  const singleChapter =
    typeof params.chapterNumber === "number" && Number.isInteger(params.chapterNumber) && params.chapterNumber >= 1
      ? params.chapterNumber
      : undefined
  const expectedSha256 =
    typeof params.expectedSha256 === "string" && params.expectedSha256.trim()
      ? params.expectedSha256.trim()
      : undefined

  if (singleChapter !== undefined && params.snapshot && typeof params.snapshot === "object" && !Array.isArray(params.snapshot)) {
    const normalized = { ...(params.snapshot as Record<string, unknown>), chapterNumber: singleChapter }
    return [
      {
        chapterNumber: singleChapter,
        rawSnapshotJson: JSON.stringify(normalized, null, 2),
        fromStagingFile: false,
        ...(expectedSha256 ? { expectedSha256 } : {}),
      },
    ]
  }

  const staged = await deps.listStagedSnapshots(projectPath)
  const byChapter = new Map<number, StagedSnapshotSummary>(staged.map((s) => [s.chapterNumber, s]))

  if (commitAllStaged) {
    return [...staged]
      .sort((a, b) => a.chapterNumber - b.chapterNumber)
      .map((s) => ({
        chapterNumber: s.chapterNumber,
        rawSnapshotJson: s.rawSnapshotJson,
        fromStagingFile: true,
        stagedSha256: s.sha256,
      }))
  }

  const requested = rawChapterNumbers.length > 0
    ? [...new Set(rawChapterNumbers)].sort((a, b) => a - b)
    : singleChapter !== undefined
      ? [singleChapter]
      : []

  if (requested.length === 0) {
    throw new Error("snapshot.commit 需要提供 `chapterNumber`、`chapterNumbers` 或 `commitAllStaged: true`")
  }

  return requested.map((ch) => {
    const found = byChapter.get(ch)
    if (!found) {
      throw new Error(`STAGED_SNAPSHOT_NOT_FOUND: 未在 .novel/staging/snapshots/ 找到第 ${ch} 章暂存快照`)
    }
    return {
      chapterNumber: ch,
      rawSnapshotJson: found.rawSnapshotJson,
      fromStagingFile: true,
      stagedSha256: found.sha256,
      ...(requested.length === 1 && expectedSha256 ? { expectedSha256 } : {}),
    }
  })
}

/**
 * 执行 `snapshot.commit`：将单章、指定多章或全部已暂存快照按章号升序提交至正式记忆、Wiki 图谱与 Canon。
 */
export async function runSnapshotCommit(
  projectPath: string,
  params: Record<string, unknown>,
  depOverrides?: Partial<FormalCommitDeps>,
): Promise<Record<string, unknown>> {
  const deps = mergeDeps(depOverrides)
  const lease = extractOptionalLeaseArgs(params, "snapshot.commit")
  const targets = await resolveSnapshotCommitTargets(projectPath, params, deps)
  if (targets.length === 0) {
    return {
      committedCount: 0,
      failedCount: 0,
      results: [],
      formalMemoryMutated: false,
      note: "当前 .novel/staging/snapshots/ 下没有待提交的暂存快照。",
    }
  }

  const stopOnError = params.stopOnError !== false
  const results: Array<Record<string, unknown>> = []
  let committedCount = 0
  let failedCount = 0

  for (const target of targets) {
    try {
      const outcome = await commitSingleSnapshotCore(projectPath, { ...target, lease }, deps)
      results.push(outcome)
      committedCount += 1
    } catch (err) {
      const detail = toErrorMessage(err)
      logger.warn("mcp:formal-commit", "snapshot.commit failed for chapter", {
        chapterNumber: target.chapterNumber,
        error: detail,
      })
      failedCount += 1
      results.push({ ok: false, chapterNumber: target.chapterNumber, error: detail })
      if (stopOnError && targets.length === 1) {
        throw err
      }
      if (stopOnError) break
    }
  }

  const orphanCleanup = await pruneOrphanStagedSnapshots(projectPath).catch((err) => {
    logger.warn("mcp:formal-commit", "pruneOrphanStagedSnapshots skipped after snapshot.commit", {
      error: toErrorMessage(err),
    })
    return { cleanedChapters: [] as number[], cleanedPaths: [] as string[], remainingStagedChapters: [] as number[] }
  })

  return {
    committedCount,
    failedCount,
    totalRequested: targets.length,
    formalMemoryMutated: committedCount > 0,
    results,
    ...(orphanCleanup.cleanedChapters.length > 0
      ? { cleanedOrphanStagedChapters: orphanCleanup.cleanedChapters }
      : {}),
  }
}

async function resolveDraftAcceptTargets(
  projectPath: string,
  params: Record<string, unknown>,
  deps: FormalCommitDeps,
): Promise<ChapterDraft[]> {
  if (params.acceptAllReady === true) {
    const allDrafts = await deps.listDrafts(projectPath)
    return selectLatestReadyDraftsByChapter(allDrafts)
  }

  const rawIds = Array.isArray(params.draftIds)
    ? params.draftIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0).map((id) => id.trim())
    : []
  const singleId = typeof params.draftId === "string" && params.draftId.trim() ? params.draftId.trim() : undefined
  const ids = rawIds.length > 0 ? Array.from(new Set(rawIds)) : singleId ? [singleId] : []

  if (ids.length === 0) {
    throw new Error("draft.accept 需要提供 `draftId`、`draftIds` 或 `acceptAllReady: true`")
  }

  const loaded: ChapterDraft[] = []
  for (const id of ids) {
    const draft = await deps.readDraft(projectPath, id)
    if (!draft) {
      throw new Error(`DRAFT_NOT_FOUND: 未找到草稿 ${id}`)
    }
    loaded.push(draft)
  }
  return loaded.sort((a, b) => chapterSortKey(a) - chapterSortKey(b) || a.createdAt - b.createdAt)
}

async function precheckDraftSnapshotSanity(
  projectPath: string,
  chapterNumber: number,
  options: {
    commitStagedSnapshot: boolean
    inlineSnapshot?: Record<string, unknown>
    stagedByChapter: Map<number, StagedSnapshotSummary>
  },
  deps: FormalCommitDeps,
): Promise<ValidateChapterSnapshotSanityOptions | undefined> {
  const staged = !options.inlineSnapshot && options.commitStagedSnapshot
    ? options.stagedByChapter.get(chapterNumber)
    : undefined
  const candidate: unknown = options.inlineSnapshot
    ? options.inlineSnapshot.chapterNumber !== undefined
      ? options.inlineSnapshot
      : { ...options.inlineSnapshot, chapterNumber }
    : staged?.rawSnapshotJson
  if (candidate === undefined) return undefined
  const sanityOpts = (await deps.loadSnapshotSanityOptions?.(projectPath)) ?? {}
  const sanity = validateChapterSnapshotSanity(candidate, {
    ...sanityOpts,
    expectedChapterNumber: chapterNumber,
  })
  if (!sanity.ok) {
    throw new Error(`SNAPSHOT_SANITY_BLOCKED: ${sanity.summary}`)
  }
  return sanityOpts
}

async function validateDraftAcceptPreconditions(
  draft: ChapterDraft,
  options: { force: boolean; expectedSha256?: string },
): Promise<string> {
  if (draft.status === "saved") {
    throw new Error(`DRAFT_ALREADY_SAVED: 草稿 ${draft.id} 已转正，无需重复采纳`)
  }
  const gateStatus = resolveEffectiveGateStatus(draft)
  if (!options.force && gateStatus !== "passed") {
    throw new Error(
      `DRAFT_NOT_READY: 草稿 ${draft.id}（${draft.chapterName}）当前门控状态为 ${gateStatus}，尚未通过机械门与审校门（passed）。请先完成评审，或显式传 force=true 强制转正。`,
    )
  }
  if (options.expectedSha256) {
    const actualSha = await computeCheckpointDigest(draft.content)
    if (actualSha.toLowerCase() !== options.expectedSha256.toLowerCase()) {
      throw new Error(
        `SHA256_MISMATCH: 草稿 ${draft.id} 正文摘要不匹配（expected=${options.expectedSha256}, actual=${actualSha}）`,
      )
    }
  }
  return gateStatus
}

async function commitDraftLinkedSnapshot(
  projectPath: string,
  input: {
    chapterNumber: number | undefined
    formalChapterPath: string
    commitStagedSnapshot: boolean
    inlineSnapshot?: Record<string, unknown>
    stagedByChapter: Map<number, StagedSnapshotSummary>
    lease?: FormalLeaseArgs
    preloadedSanityOptions?: ValidateChapterSnapshotSanityOptions
  },
  deps: FormalCommitDeps,
): Promise<Record<string, unknown> | null> {
  const { chapterNumber, formalChapterPath, commitStagedSnapshot, inlineSnapshot, stagedByChapter, lease, preloadedSanityOptions } = input
  if (chapterNumber === undefined || (!inlineSnapshot && !commitStagedSnapshot)) {
    return null
  }
  if (inlineSnapshot) {
    const normalized = { ...inlineSnapshot, chapterNumber }
    return commitSingleSnapshotCore(
      projectPath,
      {
        chapterNumber,
        rawSnapshotJson: JSON.stringify(normalized, null, 2),
        fromStagingFile: false,
        formalChapterPath,
        lease,
        ...(preloadedSanityOptions ? { preloadedSanityOptions } : {}),
      },
      deps,
    )
  }
  const staged = stagedByChapter.get(chapterNumber)
  if (!staged) return null
  return commitSingleSnapshotCore(
    projectPath,
    {
      chapterNumber,
      rawSnapshotJson: staged.rawSnapshotJson,
      fromStagingFile: true,
      stagedSha256: staged.sha256,
      formalChapterPath,
      lease,
      ...(preloadedSanityOptions ? { preloadedSanityOptions } : {}),
    },
    deps,
  )
}

async function acceptSingleDraftCore(
  projectPath: string,
  draft: ChapterDraft,
  options: {
    force: boolean
    expectedSha256?: string
    commitStagedSnapshot: boolean
    inlineSnapshot?: Record<string, unknown>
    stagedByChapter: Map<number, StagedSnapshotSummary>
    lease?: FormalLeaseArgs
    remasterMode?: boolean
    campaignId?: string
    deferSnapshotCommit?: boolean
    pendingSnapshots?: DraftAcceptPendingSnapshotTask[]
  },
  deps: FormalCommitDeps,
): Promise<Record<string, unknown>> {
  const gateStatus = await validateDraftAcceptPreconditions(draft, options)
  const chapterNumber = readDraftChapterNumber(draft.chapterName)
  const willCommitSnapshot =
    chapterNumber !== undefined &&
    Boolean(
      options.inlineSnapshot || (options.commitStagedSnapshot && options.stagedByChapter.has(chapterNumber)),
    )
  if (chapterNumber !== undefined) {
    await enforceFormalResourceLease(projectPath, `chapter:${chapterNumber}`, options.lease, deps.assertLease)
    if (willCommitSnapshot) {
      await enforceFormalResourceLease(projectPath, "canon", options.lease, deps.assertLease)
    }
  }
  // Issue #212：remasterMode / campaignId 启用时，在任何正式写盘前执行前置三闸（fail-closed，零落盘）。
  if (options.remasterMode === true || options.campaignId !== undefined) {
    const rawSnap = options.inlineSnapshot ?? (
      chapterNumber !== undefined && options.commitStagedSnapshot
        ? options.stagedByChapter.get(chapterNumber)?.rawSnapshotJson
        : undefined
    )
    await enforceRemasterCommitGatesIfEnabled({
      projectPath,
      chapterNumber,
      content: draft.content,
      remasterMode: options.remasterMode === true,
      campaignId: options.campaignId,
      snapshotCandidate: buildRemasterSnapshotCandidate({
        rawSnapshot: rawSnap,
        logScope: "mcp:formal-commit",
      }),
      evaluator: deps.evaluateRemasterCommitGates ?? evaluateRemasterCommitGates,
    })
  }
  // Issue #215-3：在写入正式章节与将草稿标为 saved 之前前置执行快照防毒门，
  // 阻断时零落盘、不改草稿状态，彻底消除半提交引发的 DRAFT_ALREADY_SAVED 死锁。
  const preloadedSanityOptions =
    chapterNumber !== undefined && willCommitSnapshot
      ? await precheckDraftSnapshotSanity(projectPath, chapterNumber, options, deps)
      : undefined
  const formalChapterPath = await deps.resolveAdoptionTarget(projectPath, draft, null)
  const { novelConfig, llmConfig } = deps.getConfigs()
  // #201.9：仅当实际存在内联或暂存快照待提交时抑制 autoIngestOnSave，避免无快照时静默跳过记忆摄取
  const effectiveNovelConfig = willCommitSnapshot
    ? { ...novelConfig, autoIngestOnSave: false }
    : novelConfig

  const acceptOutcome = await deps.acceptDraftAndIngest({
    projectPath,
    formalChapterPath,
    draftId: draft.id,
    chapterName: draft.chapterName,
    ...(chapterNumber !== undefined ? { chapterNumber } : {}),
    accept: async (targetPath: string) => {
      await deps.acceptChapterDraft({
        projectPath,
        draftId: draft.id,
        formalChapterPath: targetPath,
        confirmed: true,
        expectedDraftContent: draft.content,
        // #201.8：透传 options.force（默认 false），保留 baseSnapshotId 乐观锁防覆盖作者手改正式章
        force: options.force,
      })
    },
    novelConfig: effectiveNovelConfig,
    llmConfig,
  })

  let snapshotCommitResult: Record<string, unknown> | null = null
  if (options.deferSnapshotCommit === true) {
    const task = buildPendingSnapshotTask({
      chapterNumber,
      formalChapterPath: acceptOutcome.formalChapterPath,
      willCommitSnapshot,
      inlineSnapshot: options.inlineSnapshot,
      stagedByChapter: options.stagedByChapter,
      preloadedSanityOptions,
    })
    if (task) options.pendingSnapshots?.push(task)
  } else {
    snapshotCommitResult = await commitDraftLinkedSnapshot(
      projectPath,
      {
        chapterNumber,
        formalChapterPath: acceptOutcome.formalChapterPath,
        commitStagedSnapshot: options.commitStagedSnapshot,
        inlineSnapshot: options.inlineSnapshot,
        stagedByChapter: options.stagedByChapter,
        lease: options.lease,
        preloadedSanityOptions,
      },
      deps,
    )
  }

  deps.bumpDataVersion()
  return {
    ok: true,
    draftId: draft.id,
    chapterName: draft.chapterName,
    chapterNumber: chapterNumber ?? null,
    formalChapterPath: acceptOutcome.formalChapterPath,
    gateStatus,
    forced: options.force && gateStatus !== "passed",
    ingestStatus: acceptOutcome.ingest,
    snapshotCommitted: snapshotCommitResult !== null,
    snapshotCommit: snapshotCommitResult,
  }
}

interface DraftAcceptBatchOptions {
  force: boolean
  commitStagedSnapshot: boolean
  archiveStale: boolean
  stopOnError: boolean
  expectedSha256?: string
  inlineSnapshot?: Record<string, unknown>
  lease: FormalLeaseArgs
  remasterMode: boolean
  campaignId?: string
}

function parseDraftAcceptOptions(params: Record<string, unknown>): DraftAcceptBatchOptions {
  const lease = extractOptionalLeaseArgs(params, "draft.accept")
  const expectedSha256 =
    typeof params.expectedSha256 === "string" && params.expectedSha256.trim()
      ? params.expectedSha256.trim()
      : undefined
  const inlineSnapshot =
    params.snapshot && typeof params.snapshot === "object" && !Array.isArray(params.snapshot)
      ? (params.snapshot as Record<string, unknown>)
      : undefined
  const remaster = parseRemasterModeAndCampaignId(params, "draft.accept")
  return {
    force: params.force === true,
    commitStagedSnapshot: params.commitStagedSnapshot !== false,
    archiveStale: params.archiveStaleDrafts === true,
    stopOnError: params.stopOnError !== false,
    lease,
    remasterMode: remaster.remasterMode,
    ...(remaster.campaignId ? { campaignId: remaster.campaignId } : {}),
    ...(expectedSha256 ? { expectedSha256 } : {}),
    ...(inlineSnapshot ? { inlineSnapshot } : {}),
  }
}

async function executeDraftAcceptBatch(
  projectPath: string,
  targets: readonly ChapterDraft[],
  opts: DraftAcceptBatchOptions,
  stagedByChapter: Map<number, StagedSnapshotSummary>,
  deps: FormalCommitDeps,
  deferSnapshotCommit = false,
): Promise<{
  acceptedCount: number
  failedCount: number
  snapshotCommittedCount: number
  results: Array<Record<string, unknown>>
  pendingSnapshots: DraftAcceptPendingSnapshotTask[]
}> {
  const results: Array<Record<string, unknown>> = []
  const pendingSnapshots: DraftAcceptPendingSnapshotTask[] = []
  let acceptedCount = 0
  let failedCount = 0
  let snapshotCommittedCount = 0
  const isSingle = targets.length === 1

  for (const draft of targets) {
    try {
      const outcome = await acceptSingleDraftCore(
        projectPath,
        draft,
        {
          force: opts.force,
          ...(isSingle && opts.expectedSha256 ? { expectedSha256: opts.expectedSha256 } : {}),
          commitStagedSnapshot: opts.commitStagedSnapshot,
          ...(isSingle && opts.inlineSnapshot ? { inlineSnapshot: opts.inlineSnapshot } : {}),
          stagedByChapter,
          lease: opts.lease,
          remasterMode: opts.remasterMode,
          ...(opts.campaignId ? { campaignId: opts.campaignId } : {}),
          deferSnapshotCommit,
          pendingSnapshots,
        },
        deps,
      )
      results.push(outcome)
      acceptedCount += 1
      if (outcome.snapshotCommitted === true) snapshotCommittedCount += 1
    } catch (err) {
      const detail = toErrorMessage(err)
      logger.warn("mcp:formal-commit", "draft.accept failed for draft", {
        draftId: draft.id,
        error: detail,
      })
      failedCount += 1
      results.push({ ok: false, draftId: draft.id, chapterName: draft.chapterName, error: detail })
      if (opts.stopOnError && isSingle) throw err
      if (opts.stopOnError) break
    }
  }

  return { acceptedCount, failedCount, snapshotCommittedCount, results, pendingSnapshots }
}

async function collectFormalChapterNumbers(
  projectPath: string,
  extraResults: readonly Record<string, unknown>[],
  deps: Pick<FormalCommitDeps, "listChapters">,
): Promise<Set<number>> {
  const formalChapterNumbers = new Set<number>()
  try {
    const chapters = await deps.listChapters(projectPath)
    for (const ch of chapters) {
      const num = extractChapterNumFromFile(ch)
      if (num !== undefined && Number.isInteger(num) && num >= 1) {
        formalChapterNumbers.add(num)
      }
    }
  } catch (err) {
    logger.warn("mcp:formal-commit", "failed to list formal chapters for stale draft archival", {
      error: toErrorMessage(err),
    })
  }
  for (const r of extraResults) {
    if (r.ok === true && typeof r.chapterNumber === "number" && Number.isInteger(r.chapterNumber) && r.chapterNumber >= 1) {
      formalChapterNumbers.add(r.chapterNumber)
    }
  }
  return formalChapterNumbers
}

async function archiveStaleDraftsForFormalCommit(
  projectPath: string,
  extraResults: readonly Record<string, unknown>[],
  deps: FormalCommitDeps,
  reconcileStatus = false,
) {
  const formalChapterNumbers = await collectFormalChapterNumbers(projectPath, extraResults, deps)
  const archived = await deps.archiveStaleDrafts(projectPath, {
    keepLatestPerChapter: 1,
    formalChapterNumbers,
    archiveUnreviewedForFormalChapters: true,
    actor: "mcp:draft.accept",
  })
  if (reconcileStatus && archived.archivedIds.length > 0) {
    deps.bumpDataVersion()
    await reconcileArchivedDraftsInStatus({
      projectPath,
      archivedDraftIds: archived.archivedIds,
    }).catch((err) => {
      logger.warn("mcp:formal-commit", "reconcileArchivedDraftsInStatus skipped after draft.accept", {
        error: toErrorMessage(err),
      })
    })
  }
  return archived
}

async function appendAcceptedChapterLogs(
  projectPath: string,
  acceptedItems: readonly Record<string, unknown>[],
): Promise<{ logUpdatedCount: number; latestChapterNumber: number; latestChapterTitle: string }> {
  let logUpdatedCount = 0
  let latestChapterNumber = 0
  let latestChapterTitle = ""
  for (const item of acceptedItems) {
    const chNum = typeof item.chapterNumber === "number" ? item.chapterNumber : undefined
    const chName = typeof item.chapterName === "string" ? item.chapterName : undefined
    if (chNum !== undefined && chNum > latestChapterNumber) {
      latestChapterNumber = chNum
      latestChapterTitle = chName ?? ""
    }
    const key =
      chNum !== undefined
        ? `chapter-accept:ch-${chNum}`
        : `chapter-accept:${String(item.draftId ?? chName ?? "unknown")}`
    try {
      const res = await appendWikiMilestoneLog(projectPath, {
        kind: "chapter_accept",
        dedupeKey: key,
        summary: chName ? `采纳定稿《${chName}》` : "采纳章节定稿",
        ...(chNum !== undefined ? { chapterNumber: chNum } : {}),
      })
      if (res.updated) logUpdatedCount += 1
    } catch (err) {
      logger.warn("mcp:formal-commit", "appendWikiMilestoneLog skipped (non-fatal)", {
        error: toErrorMessage(err),
      })
    }
  }
  return { logUpdatedCount, latestChapterNumber, latestChapterTitle }
}

export async function syncLivingDocsAfterDraftAccept(
  projectPath: string,
  batchResults: readonly Record<string, unknown>[],
  deps: Pick<FormalCommitDeps, "listChapters">,
): Promise<{ logUpdatedCount: number; overviewUpdated: boolean }> {
  const acceptedItems = batchResults.filter((r) => r.ok === true)
  if (acceptedItems.length === 0) {
    return { logUpdatedCount: 0, overviewUpdated: false }
  }
  const { logUpdatedCount, latestChapterNumber, latestChapterTitle } = await appendAcceptedChapterLogs(
    projectPath,
    acceptedItems,
  )
  let overviewUpdated = false
  try {
    const formalNumbers = await collectFormalChapterNumbers(projectPath, batchResults, deps)
    const maxCh = formalNumbers.size > 0 ? Math.max(...formalNumbers) : latestChapterNumber
    const res = await syncWikiOverviewProgress(projectPath, {
      finalChapterCount: formalNumbers.size || acceptedItems.length,
      ...(maxCh > 0 ? { latestChapterNumber: maxCh } : {}),
      ...(latestChapterTitle ? { latestChapterTitle } : {}),
      lastMilestone: latestChapterNumber > 0 ? `第 ${latestChapterNumber} 章定稿落库` : "章节定稿落库",
    })
    overviewUpdated = res.updated
  } catch (err) {
    logger.warn("mcp:formal-commit", "syncWikiOverviewProgress skipped (non-fatal)", {
      error: toErrorMessage(err),
    })
  }
  return { logUpdatedCount, overviewUpdated }
}

/**
 * Issue #215-2：里程碑自动备份改为响应返回后异步低优先级调度，不阻塞 `draft.accept` 热路径；
 * 默认 `includeDrafts: false`（由 Rust `canon_auto_backup` 排除 `canon-lancedb/`、`*.vector-index.json` 等可重建索引并执行分桶保留策略），
 * 后台异常全部捕获并记录 `logger.warn`，绝不产生 unhandledRejection。
 */
export async function maybeRunMilestoneAutoBackup(
  projectPath: string,
  reason: string,
): Promise<boolean> {
  if (!isTauri()) return false
  setTimeout(() => {
    void Promise.resolve()
      .then(() =>
        invokeTyped("canon_auto_backup", {
          request: { projectPath, reason, includeDrafts: false },
        }),
      )
      .catch((err) => {
        logger.warn("mcp:formal-commit", "milestone auto backup failed (non-fatal)", {
          reason,
          error: toErrorMessage(err),
        })
      })
  }, 0)
  return true
}

/**
 * 执行 `draft.accept`：支持单章、批量指定或一键全部 ready 草稿按章号顺序转正，
 * 可选自动联动提交同章暂存快照与归档陈旧草稿。
 */
export async function runDraftAccept(
  projectPath: string,
  params: Record<string, unknown>,
  depOverrides?: Partial<FormalCommitDeps>,
): Promise<Record<string, unknown>> {
  const deps = mergeDeps(depOverrides)
  const opts = parseDraftAcceptOptions(params)
  const targets = await resolveDraftAcceptTargets(projectPath, params, deps)
  const stagedList = opts.commitStagedSnapshot ? await deps.listStagedSnapshots(projectPath) : []
  const stagedByChapter = new Map<number, StagedSnapshotSummary>(stagedList.map((s) => [s.chapterNumber, s]))

  if (params.dryRun === true) {
    return (await runDraftAcceptDryRun(projectPath, targets, opts, stagedByChapter, deps)) as unknown as Record<string, unknown>
  }

  if (targets.length === 0) {
    const archived = opts.archiveStale
      ? await archiveStaleDraftsForFormalCommit(projectPath, [], deps)
      : null
    if (archived && archived.archivedIds.length > 0) {
      deps.bumpDataVersion()
    }
    return {
      acceptedCount: 0,
      failedCount: 0,
      snapshotCommittedCount: 0,
      results: [],
      archivedStale: archived,
      note: "没有符合条件的可转正草稿（当前 ready 草稿数为 0）。",
    }
  }

  if (params.async === true) {
    const batch = await executeDraftAcceptBatch(projectPath, targets, opts, stagedByChapter, deps, true)
    return (await launchAsyncDraftAcceptJob({
      projectPath,
      totalRequested: targets.length,
      batch,
      pendingSnapshots: batch.pendingSnapshots,
      options: { commitStagedSnapshot: opts.commitStagedSnapshot, archiveStale: opts.archiveStale, createBackup: params.createBackup === true, lease: opts.lease },
      callbacks: {
        commitSingleSnapshot: (snap, lease) => commitSingleSnapshotCore(projectPath, { ...snap, lease }, deps),
        archiveStaleDrafts: async (res) => (await archiveStaleDraftsForFormalCommit(projectPath, res, deps, true)) as unknown as Record<string, unknown>,
        pruneOrphanSnapshots: () => pruneOrphanStagedSnapshots(projectPath),
        syncLivingDocs: (res) => syncLivingDocsAfterDraftAccept(projectPath, res, deps),
        maybeRunMilestoneAutoBackup: (reason) => maybeRunMilestoneAutoBackup(projectPath, reason),
      },
      io: { createDirectory: deps.createDirectory, writeFileAtomic: deps.writeFileAtomic },
    })) as unknown as Record<string, unknown>
  }

  const batch = await executeDraftAcceptBatch(projectPath, targets, opts, stagedByChapter, deps)
  const archivedStale = opts.archiveStale
    ? await archiveStaleDraftsForFormalCommit(projectPath, batch.results, deps, true)
    : null

  const orphanCleanup = await pruneOrphanStagedSnapshots(projectPath).catch((err) => {
    logger.warn("mcp:formal-commit", "pruneOrphanStagedSnapshots skipped after draft.accept", {
      error: toErrorMessage(err),
    })
    return { dryRun: false, cleanedChapters: [] as number[], cleanedPaths: [] as string[], remainingStagedChapters: [] as number[] }
  })

  const livingDocs = await syncLivingDocsAfterDraftAccept(projectPath, batch.results, deps)
  const acceptedChapters = batch.results
    .filter((r) => r.ok === true && typeof r.chapterNumber === "number")
    .map((r) => r.chapterNumber as number)
  const hitMilestoneBackupChapter = acceptedChapters.some((ch) => ch > 0 && ch % 10 === 0)
  const milestoneBackupTriggered =
    batch.acceptedCount > 0 && (params.createBackup === true || hitMilestoneBackupChapter)
      ? await maybeRunMilestoneAutoBackup(
          projectPath,
          `draft-accept-milestone-ch-${Math.max(0, ...acceptedChapters)}`,
        )
      : false

  return {
    acceptedCount: batch.acceptedCount,
    failedCount: batch.failedCount,
    totalRequested: targets.length,
    snapshotCommittedCount: batch.snapshotCommittedCount,
    results: batch.results,
    archivedStale,
    ...(orphanCleanup.cleanedChapters.length > 0
      ? { cleanedOrphanStagedChapters: orphanCleanup.cleanedChapters }
      : {}),
    ...(livingDocs.logUpdatedCount > 0 || livingDocs.overviewUpdated
      ? { livingDocsUpdated: livingDocs }
      : {}),
    ...(milestoneBackupTriggered
      ? { milestoneBackupCreated: true, milestoneBackupScheduled: true }
      : {}),
  }
}

const ENTITY_TYPES = new Set(["location", "organization", "faction", "item", "event", "concept"] as const)

function normalizeEntitySubtype(raw: string): string {
  return raw === "faction" ? "organization" : raw
}

function yamlQuotedString(raw: string): string {
  return JSON.stringify(raw)
}

export function normalizeRelationshipInputs(raw: unknown, toolName: string): FormalRelationshipInput[] {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) {
    throw new Error(`${toolName}: relationships 必须是数组`)
  }
  const out: FormalRelationshipInput[] = []
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i]
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`${toolName}: relationships[${i}] 必须是对象`)
    }
    const obj = item as Record<string, unknown>
    const target = typeof obj.target === "string" ? obj.target.trim() : ""
    const relation = typeof obj.relation === "string" ? obj.relation.trim() : ""
    if (!target || !relation) {
      throw new Error(`${toolName}: relationships[${i}] 需要非空 target 与 relation`)
    }
    const note = typeof obj.note === "string" && obj.note.trim() ? obj.note.trim() : undefined
    out.push({ target, relation, ...(note ? { note } : {}) })
  }
  return out
}

export function formatRelationshipLines(relationships: readonly FormalRelationshipInput[]): string[] {
  return relationships.map((rel) =>
    rel.note ? `- [[${rel.target}]] — ${rel.relation}（${rel.note}）` : `- [[${rel.target}]] — ${rel.relation}`,
  )
}

function buildPlanningEntityDoc(input: {
  name: string
  entityType: string
  summary: string
  aliases: string[]
  details: string[]
  relationships: FormalRelationshipInput[]
}): string {
  const fmLines = [
    "---",
    `title: ${yamlQuotedString(input.name)}`,
    "type: entity",
    `entity_subtype: ${yamlQuotedString(input.entityType)}`,
    `tags: [${yamlQuotedString(input.entityType)}]`,
    ...(input.aliases.length > 0 ? [`aliases: [${input.aliases.map(yamlQuotedString).join(", ")}]`] : []),
    "---",
    "",
    `# ${input.name}`,
    "",
    input.summary,
  ]
  if (input.details.length > 0) {
    fmLines.push("", "## 核心设定", "", ...input.details.map((d) => `- ${d}`))
  }
  if (input.relationships.length > 0) {
    fmLines.push("", "## 关联关系", "", ...formatRelationshipLines(input.relationships))
  }
  fmLines.push("")
  return fmLines.join("\n")
}

/**
 * 执行 `entity.upsert`：写入地点/势力(组织)/器物/事件/概念规划实体 Wiki 卡（含标准 `[[双链]]` 关系段）。
 */
export async function runEntityUpsert(
  projectPath: string,
  params: Record<string, unknown>,
  depOverrides?: Partial<FormalCommitDeps>,
): Promise<Record<string, unknown>> {
  const deps = mergeDeps(depOverrides)
  const lease = extractOptionalLeaseArgs(params, "entity.upsert")
  const rawType = typeof params.entityType === "string" ? params.entityType.trim().toLowerCase() : ""
  if (!ENTITY_TYPES.has(rawType as "location")) {
    throw new Error(
      `entity.upsert: entityType 仅接受 location / organization / faction / item / event / concept，收到 ${rawType || "(empty)"}`,
    )
  }
  const name = typeof params.name === "string" ? params.name.trim() : ""
  if (!name) {
    throw new Error("entity.upsert: 需要非空字符串参数 name")
  }
  const summary = typeof params.summary === "string" ? params.summary.trim() : ""
  if (!summary) {
    throw new Error("entity.upsert: 需要非空字符串参数 summary")
  }
  const aliases = Array.isArray(params.aliases)
    ? params.aliases.filter((v): v is string => typeof v === "string" && v.trim().length > 0).map((v) => v.trim())
    : []
  const details = Array.isArray(params.details)
    ? params.details.filter((v): v is string => typeof v === "string" && v.trim().length > 0).map((v) => v.trim())
    : []
  const relationships = normalizeRelationshipInputs(params.relationships, "entity.upsert")

  const normalizedType = normalizeEntitySubtype(rawType)
  await enforceFormalResourceLease(projectPath, "planning", lease, deps.assertLease)
  const safeName = name.replace(/[\\/:*?"<>|]/g, "_")
  const filePath = await deps.resolveEntityPath(projectPath, safeName, {
    subtype: normalizedType,
    tags: [normalizedType],
    forWrite: true,
  })
  const parentDir = filePath.slice(0, filePath.lastIndexOf("/"))
  if (parentDir) {
    await deps.createDirectory(parentDir)
  }
  const markdown = buildPlanningEntityDoc({
    name,
    entityType: normalizedType,
    summary,
    aliases,
    details,
    relationships,
  })
  await deps.writeFileAtomic(filePath, markdown)
  try {
    await syncWikiIndex(projectPath)
  } catch (err) {
    logger.warn("mcp:entity.upsert", "syncWikiIndex failed (non-fatal)", {
      error: toErrorMessage(err),
    })
  }
  deps.bumpDataVersion()
  const knowledgeDir = await resolveProjectKnowledgeDirName(projectPath)
  return {
    name,
    entityType: normalizedType,
    path: toProjectKnowledgeDisplayPath(projectPath, filePath, knowledgeDir),
    relationshipCount: relationships.length,
  }
}
