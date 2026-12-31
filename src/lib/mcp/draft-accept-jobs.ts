// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

/**
 * draft-accept-jobs.ts — Issue #219-1：`draft.accept` 两阶段预检事务（`dryRun: true`）
 * + 异步后台 Job 状态机（`async: true`）+ `ops.job_status` 查询与断点续传。
 *
 * 持久化单写入口：`.novel/draft-accept-jobs.json`（使用 `writeFileAtomic` + `withProjectLock`）。
 */

import { createDirectory, readFile, writeFileAtomic } from "@/commands/fs"
import { getDraftGateStatus, readDraftChapterNumber } from "@/lib/novel/chapter"
import { withProjectLock, type AssertLeaseWritableInput, type AssertLeaseWritableResult, type ChapterDraft } from "@/lib/novel/control-plane"
import { validateChapterSnapshotSanity, type ValidateChapterSnapshotSanityOptions } from "@/lib/novel/memory"
import { computeCheckpointDigest } from "@/lib/novel/pipeline"
import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import type { StagedSnapshotSummary } from "./snapshot-staging-tool"

const DRAFT_ACCEPT_JOBS_FILE = ".novel/draft-accept-jobs.json"
const DRAFT_ACCEPT_JOBS_SCHEMA_VERSION = 1 as const
const MAX_PERSISTED_JOBS = 50
const MISSING_FILE_RE = /enoent|no such file|not found|does not exist|cannot find|不存在|找不到/i

export type DraftAcceptJobStatus = "queued" | "running" | "completed" | "partial" | "failed"
export type DraftAcceptJobStepName =
  | "commit_snapshots"
  | "archive_stale_drafts"
  | "prune_orphan_snapshots"
  | "sync_living_docs"
  | "milestone_backup"
export type DraftAcceptJobStepStatus = "pending" | "running" | "completed" | "skipped" | "failed"

export interface DraftAcceptJobStepRecord {
  name: DraftAcceptJobStepName
  status: DraftAcceptJobStepStatus
  startedAt?: string
  finishedAt?: string
  detail?: Record<string, unknown>
  error?: string
}

export interface DraftAcceptDryRunIssue {
  code: string
  severity: "P0" | "P1"
  draftId?: string
  chapterNumber?: number | null
  message: string
}

export interface DraftAcceptDryRunChapterReport {
  draftId: string
  chapterName: string
  chapterNumber: number | null
  gateStatus: string
  status: string
  readyToCommit: boolean
  willCommitSnapshot: boolean
  snapshotSanityOk: boolean | null
  leaseOk: boolean
  blockingIssues: DraftAcceptDryRunIssue[]
  warnings: DraftAcceptDryRunIssue[]
}

export interface DraftAcceptDryRunReport {
  dryRun: true
  readyToCommit: boolean
  totalTargets: number
  readyCount: number
  blockedCount: number
  blockingIssues: DraftAcceptDryRunIssue[]
  warnings: DraftAcceptDryRunIssue[]
  chapters: DraftAcceptDryRunChapterReport[]
}

export interface DraftAcceptJobLeaseArgs {
  holder?: string
  etag?: string
}

export interface DraftAcceptDryRunOptions {
  force: boolean
  commitStagedSnapshot: boolean
  expectedSha256?: string
  inlineSnapshot?: Record<string, unknown>
  lease?: DraftAcceptJobLeaseArgs
}

export interface DraftAcceptDryRunDeps {
  assertLease: (projectPath: string, input: AssertLeaseWritableInput) => Promise<AssertLeaseWritableResult>
  loadSnapshotSanityOptions?: (projectPath: string) => Promise<ValidateChapterSnapshotSanityOptions>
}

export interface DraftAcceptPendingSnapshotTask {
  chapterNumber: number
  formalChapterPath: string
  rawSnapshotJson: string
  fromStagingFile: boolean
  stagedSha256?: string
  preloadedSanityOptions?: ValidateChapterSnapshotSanityOptions
}

export interface DraftAcceptJobRecord {
  jobId: string
  projectPath: string
  status: DraftAcceptJobStatus
  createdAt: string
  updatedAt: string
  completedAt?: string
  acceptedCount: number
  failedCount: number
  totalRequested: number
  acceptedChapters: number[]
  results: Array<Record<string, unknown>>
  snapshotCommittedCount: number
  options: {
    commitStagedSnapshot: boolean
    archiveStale: boolean
    createBackup: boolean
    lease?: DraftAcceptJobLeaseArgs
  }
  pendingSnapshots: DraftAcceptPendingSnapshotTask[]
  steps: DraftAcceptJobStepRecord[]
  error?: string
}

interface DraftAcceptJobStore {
  schemaVersion: 1
  updatedAt: string
  jobs: DraftAcceptJobRecord[]
}

export interface DraftAcceptJobStepRunners {
  commitSnapshots: (job: DraftAcceptJobRecord) => Promise<{
    committedCount: number
    failedCount: number
    results: Array<Record<string, unknown>>
  }>
  archiveStaleDrafts: (job: DraftAcceptJobRecord) => Promise<Record<string, unknown> | null>
  pruneOrphanSnapshots: (job: DraftAcceptJobRecord) => Promise<{ cleanedChapters: number[] }>
  syncLivingDocs: (job: DraftAcceptJobRecord) => Promise<{ logUpdatedCount: number; overviewUpdated: boolean }>
  milestoneBackup: (job: DraftAcceptJobRecord) => Promise<{ triggered: boolean; reason?: string }>
}

export interface DraftAcceptJobIoDeps {
  readFile?: typeof readFile
  writeFileAtomic?: typeof writeFileAtomic
  createDirectory?: typeof createDirectory
  now?: () => string
  scheduleBackground?: (task: () => Promise<void>) => void
  stepRunners?: Partial<DraftAcceptJobStepRunners>
}

export interface CreateDraftAcceptJobInput {
  projectPath: string
  acceptedCount: number
  failedCount: number
  totalRequested: number
  acceptedChapters: number[]
  results: Array<Record<string, unknown>>
  pendingSnapshots: DraftAcceptPendingSnapshotTask[]
  options: DraftAcceptJobRecord["options"]
  stepRunners: DraftAcceptJobStepRunners
}

export interface CreateDraftAcceptJobResponse {
  async: true
  jobId: string
  status: DraftAcceptJobStatus
  acceptedCount: number
  failedCount: number
  totalRequested: number
  acceptedChapters: number[]
  results: Array<Record<string, unknown>>
  steps: DraftAcceptJobStepRecord[]
}

export interface DraftAcceptJobStatusResponse {
  projectPath: string
  total?: number
  jobs?: DraftAcceptJobRecord[]
  job?: DraftAcceptJobRecord
  resumed?: boolean
  remainingSteps?: DraftAcceptJobStepName[]
}

const activeJobsByProject = new Map<string, Map<string, DraftAcceptJobRecord>>()
const activeRunnersByJobId = new Map<string, DraftAcceptJobStepRunners>()
const inFlightJobIds = new Set<string>()
let jobSeq = 0

function normalizeProjectKey(projectPath: string): string {
  return normalizePath(projectPath).replace(/\/+$/, "")
}

function getJobsFilePath(projectPath: string): string {
  return `${normalizeProjectKey(projectPath)}/${DRAFT_ACCEPT_JOBS_FILE}`
}

function resolveGateStatus(draft: ChapterDraft): string {
  if (draft.partial === true || draft.adoptionGate?.status === "partial") return "partial"
  if (draft.adoptionGate == null) {
    return draft.sourceConversationId === "manual" ? "passed" : "unassessed"
  }
  return getDraftGateStatus(draft)
}

function countChapterOccurrences(targets: readonly ChapterDraft[]): Map<number, number> {
  const counts = new Map<number, number>()
  for (const draft of targets) {
    const ch = readDraftChapterNumber(draft.chapterName)
    if (ch !== undefined) {
      counts.set(ch, (counts.get(ch) ?? 0) + 1)
    }
  }
  return counts
}

function getSnapshotCandidateForDraft(
  chapterNumber: number | undefined,
  isSingle: boolean,
  opts: DraftAcceptDryRunOptions,
  stagedByChapter: Map<number, StagedSnapshotSummary>,
): { willCommit: boolean; candidate?: unknown } {
  if (chapterNumber === undefined) return { willCommit: false }
  if (isSingle && opts.inlineSnapshot) {
    const candidate =
      opts.inlineSnapshot.chapterNumber !== undefined
        ? opts.inlineSnapshot
        : { ...opts.inlineSnapshot, chapterNumber }
    return { willCommit: true, candidate }
  }
  if (opts.commitStagedSnapshot) {
    const staged = stagedByChapter.get(chapterNumber)
    if (staged) return { willCommit: true, candidate: staged.rawSnapshotJson }
  }
  return { willCommit: false }
}

async function checkDryRunLeaseForResource(
  projectPath: string,
  resource: string,
  lease: DraftAcceptJobLeaseArgs | undefined,
  assertLease: DraftAcceptDryRunDeps["assertLease"],
  draftId: string,
  chapterNumber: number | null,
  blocking: DraftAcceptDryRunIssue[],
): Promise<boolean> {
  const res = await assertLease(projectPath, {
    resource,
    ...(lease?.holder ? { holder: lease.holder } : {}),
    ...(lease?.etag ? { etag: lease.etag } : {}),
  })
  if (res.ok) return true
  blocking.push({
    code: "LEASE_CONFLICT",
    severity: "P0",
    draftId,
    chapterNumber,
    message: `资源 ${res.resource} 已被 ${res.activeLease.holder} 持有（expiresAt=${res.activeLease.expiresAt}）`,
  })
  return false
}

function collectDraftBasicIssues(
  draft: ChapterDraft,
  chapterNumber: number | null,
  gateStatus: string,
  opts: DraftAcceptDryRunOptions,
  chapterCounts: Map<number, number>,
  blockingIssues: DraftAcceptDryRunIssue[],
  warnings: DraftAcceptDryRunIssue[],
): void {
  if (draft.status === "saved") {
    blockingIssues.push({
      code: "DRAFT_ALREADY_SAVED",
      severity: "P0",
      draftId: draft.id,
      chapterNumber,
      message: `草稿 ${draft.id} 已转正，无需重复采纳`,
    })
  }
  if (!opts.force && gateStatus !== "passed") {
    blockingIssues.push({
      code: "DRAFT_NOT_READY",
      severity: "P0",
      draftId: draft.id,
      chapterNumber,
      message: `草稿 ${draft.id}（${draft.chapterName}）门控状态为 ${gateStatus}，未达 passed`,
    })
  } else if (opts.force && gateStatus !== "passed") {
    warnings.push({
      code: "DRAFT_FORCED_ACCEPT",
      severity: "P1",
      draftId: draft.id,
      chapterNumber,
      message: `草稿 ${draft.id} 未达 passed（当前 ${gateStatus}），将以 force=true 强制转正`,
    })
  }
  if (chapterNumber === null) {
    warnings.push({
      code: "CHAPTER_NUMBER_UNRESOLVED",
      severity: "P1",
      draftId: draft.id,
      chapterNumber: null,
      message: `草稿 ${draft.id}（${draft.chapterName}）未解析出正整数章号，将跳过关联快照与章锁检查`,
    })
  } else if ((chapterCounts.get(chapterNumber) ?? 0) > 1) {
    blockingIssues.push({
      code: "DUPLICATE_CHAPTER_NUMBER",
      severity: "P0",
      draftId: draft.id,
      chapterNumber,
      message: `批次内第 ${chapterNumber} 章存在多份冲突草稿，请去重后再提交`,
    })
  }
}

function collectDryRunSnapshotIssues(
  draftId: string,
  chapterNumber: number | null,
  snapInfo: { willCommit: boolean; candidate?: unknown },
  opts: DraftAcceptDryRunOptions,
  sanityOpts: ValidateChapterSnapshotSanityOptions,
  blockingIssues: DraftAcceptDryRunIssue[],
  warnings: DraftAcceptDryRunIssue[],
): boolean | null {
  if (snapInfo.willCommit && chapterNumber !== null) {
    const sanity = validateChapterSnapshotSanity(snapInfo.candidate, {
      ...sanityOpts,
      expectedChapterNumber: chapterNumber,
    })
    for (const issue of sanity.blockingIssues) {
      blockingIssues.push({
        code: `SNAPSHOT_${issue.code}`,
        severity: "P0",
        draftId,
        chapterNumber,
        message: issue.message,
      })
    }
    for (const warn of sanity.warnings) {
      warnings.push({
        code: `SNAPSHOT_${warn.code}`,
        severity: "P1",
        draftId,
        chapterNumber,
        message: warn.message,
      })
    }
    return sanity.ok
  }
  if (opts.commitStagedSnapshot && chapterNumber !== null) {
    warnings.push({
      code: "STAGED_SNAPSHOT_MISSING",
      severity: "P1",
      draftId,
      chapterNumber,
      message: `第 ${chapterNumber} 章暂无暂存快照，将仅转正正文`,
    })
  }
  return null
}

async function inspectSingleDraftForDryRun(
  projectPath: string,
  draft: ChapterDraft,
  ctx: {
    isSingle: boolean
    opts: DraftAcceptDryRunOptions
    chapterCounts: Map<number, number>
    stagedByChapter: Map<number, StagedSnapshotSummary>
    sanityOpts: ValidateChapterSnapshotSanityOptions
    deps: DraftAcceptDryRunDeps
  },
): Promise<DraftAcceptDryRunChapterReport> {
  const blockingIssues: DraftAcceptDryRunIssue[] = []
  const warnings: DraftAcceptDryRunIssue[] = []
  const chapterNumber = readDraftChapterNumber(draft.chapterName) ?? null
  const gateStatus = resolveGateStatus(draft)

  collectDraftBasicIssues(
    draft,
    chapterNumber,
    gateStatus,
    ctx.opts,
    ctx.chapterCounts,
    blockingIssues,
    warnings,
  )

  if (ctx.isSingle && ctx.opts.expectedSha256) {
    const actualSha = await computeCheckpointDigest(draft.content)
    if (actualSha.toLowerCase() !== ctx.opts.expectedSha256.toLowerCase()) {
      blockingIssues.push({
        code: "SHA256_MISMATCH",
        severity: "P0",
        draftId: draft.id,
        chapterNumber,
        message: `草稿 ${draft.id} 正文 SHA-256 不匹配（expected=${ctx.opts.expectedSha256}, actual=${actualSha}）`,
      })
    }
  }

  const snapInfo = getSnapshotCandidateForDraft(
    chapterNumber ?? undefined,
    ctx.isSingle,
    ctx.opts,
    ctx.stagedByChapter,
  )
  let leaseOk = true
  if (chapterNumber !== null) {
    leaseOk = await checkDryRunLeaseForResource(
      projectPath,
      `chapter:${chapterNumber}`,
      ctx.opts.lease,
      ctx.deps.assertLease,
      draft.id,
      chapterNumber,
      blockingIssues,
    )
    if (snapInfo.willCommit) {
      const canonOk = await checkDryRunLeaseForResource(
        projectPath,
        "canon",
        ctx.opts.lease,
        ctx.deps.assertLease,
        draft.id,
        chapterNumber,
        blockingIssues,
      )
      leaseOk = leaseOk && canonOk
    }
  }

  const snapshotSanityOk = collectDryRunSnapshotIssues(
    draft.id,
    chapterNumber,
    snapInfo,
    ctx.opts,
    ctx.sanityOpts,
    blockingIssues,
    warnings,
  )

  return {
    draftId: draft.id,
    chapterName: draft.chapterName,
    chapterNumber,
    gateStatus,
    status: draft.status,
    readyToCommit: blockingIssues.length === 0,
    willCommitSnapshot: snapInfo.willCommit,
    snapshotSanityOk,
    leaseOk,
    blockingIssues,
    warnings,
  }
}

/**
 * 零落盘批量预检：校验草稿门控状态、章号唯一性/冲突、目标章/Canon 租约状态及快照防毒门。
 */
export async function runDraftAcceptDryRun(
  projectPath: string,
  targets: readonly ChapterDraft[],
  opts: DraftAcceptDryRunOptions,
  stagedByChapter: Map<number, StagedSnapshotSummary>,
  deps: DraftAcceptDryRunDeps,
): Promise<DraftAcceptDryRunReport> {
  if (targets.length === 0) {
    return {
      dryRun: true,
      readyToCommit: false,
      totalTargets: 0,
      readyCount: 0,
      blockedCount: 0,
      blockingIssues: [],
      warnings: [
        {
          code: "NO_ELIGIBLE_DRAFTS",
          severity: "P1",
          message: "没有符合条件的可转正草稿（目标数为 0）",
        },
      ],
      chapters: [],
    }
  }

  const chapterCounts = countChapterOccurrences(targets)
  const isSingle = targets.length === 1
  const needsSanityOpts = targets.some((draft) => {
    const ch = readDraftChapterNumber(draft.chapterName)
    return getSnapshotCandidateForDraft(ch, isSingle, opts, stagedByChapter).willCommit
  })
  const sanityOpts = needsSanityOpts
    ? ((await deps.loadSnapshotSanityOptions?.(projectPath)) ?? {})
    : {}

  const chapters: DraftAcceptDryRunChapterReport[] = []
  const blockingIssues: DraftAcceptDryRunIssue[] = []
  const warnings: DraftAcceptDryRunIssue[] = []

  for (const draft of targets) {
    const report = await inspectSingleDraftForDryRun(projectPath, draft, {
      isSingle,
      opts,
      chapterCounts,
      stagedByChapter,
      sanityOpts,
      deps,
    })
    chapters.push(report)
    blockingIssues.push(...report.blockingIssues)
    warnings.push(...report.warnings)
  }

  const readyCount = chapters.filter((c) => c.readyToCommit).length
  return {
    dryRun: true,
    readyToCommit: blockingIssues.length === 0,
    totalTargets: targets.length,
    readyCount,
    blockedCount: targets.length - readyCount,
    blockingIssues,
    warnings,
    chapters,
  }
}

function defaultScheduleBackground(task: () => Promise<void>): void {
  setTimeout(() => {
    void task().catch((err) => {
      logger.warn("mcp:draft-accept-jobs", "background draft accept job failed unexpectedly", {
        error: toErrorMessage(err),
      })
    })
  }, 0)
}

function getProjectActiveMap(projectPath: string): Map<string, DraftAcceptJobRecord> {
  const key = normalizeProjectKey(projectPath)
  let map = activeJobsByProject.get(key)
  if (!map) {
    map = new Map<string, DraftAcceptJobRecord>()
    activeJobsByProject.set(key, map)
  }
  return map
}

function cloneJobRecord(job: DraftAcceptJobRecord): DraftAcceptJobRecord {
  return {
    ...job,
    acceptedChapters: [...job.acceptedChapters],
    results: job.results.map((r) => ({ ...r })),
    options: { ...job.options, ...(job.options.lease ? { lease: { ...job.options.lease } } : {}) },
    pendingSnapshots: job.pendingSnapshots.map((s) => ({ ...s })),
    steps: job.steps.map((step) => ({
      ...step,
      ...(step.detail ? { detail: { ...step.detail } } : {}),
    })),
  }
}

async function readJobsStoreFromDisk(
  projectPath: string,
  io: DraftAcceptJobIoDeps,
): Promise<DraftAcceptJobStore> {
  const reader = io.readFile ?? readFile
  const filePath = getJobsFilePath(projectPath)
  try {
    const raw = await reader(filePath)
    const parsed = JSON.parse(raw) as Partial<DraftAcceptJobStore>
    if (parsed && Array.isArray(parsed.jobs)) {
      return {
        schemaVersion: DRAFT_ACCEPT_JOBS_SCHEMA_VERSION,
        updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : "",
        jobs: parsed.jobs,
      }
    }
    return { schemaVersion: DRAFT_ACCEPT_JOBS_SCHEMA_VERSION, updatedAt: "", jobs: [] }
  } catch (err) {
    const detail = toErrorMessage(err)
    if (!MISSING_FILE_RE.test(detail)) {
      logger.warn("mcp:draft-accept-jobs", "failed to read draft-accept-jobs.json; falling back to empty store", {
        filePath,
        error: detail,
      })
    }
    return { schemaVersion: DRAFT_ACCEPT_JOBS_SCHEMA_VERSION, updatedAt: "", jobs: [] }
  }
}

async function persistJobRecord(
  projectPath: string,
  job: DraftAcceptJobRecord,
  io: DraftAcceptJobIoDeps,
): Promise<void> {
  const key = normalizeProjectKey(projectPath)
  const snapshot = cloneJobRecord(job)
  getProjectActiveMap(projectPath).set(snapshot.jobId, snapshot)
  await withProjectLock(`draft-accept-jobs:${key}`, async () => {
    const store = await readJobsStoreFromDisk(projectPath, io)
    const merged = [snapshot, ...store.jobs.filter((j) => j.jobId !== snapshot.jobId)]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.jobId.localeCompare(a.jobId))
      .slice(0, MAX_PERSISTED_JOBS)
    const nextStore: DraftAcceptJobStore = {
      schemaVersion: DRAFT_ACCEPT_JOBS_SCHEMA_VERSION,
      updatedAt: (io.now ?? (() => new Date().toISOString()))(),
      jobs: merged,
    }
    const dir = `${key}/.novel`
    await (io.createDirectory ?? createDirectory)(dir)
    await (io.writeFileAtomic ?? writeFileAtomic)(getJobsFilePath(projectPath), JSON.stringify(nextStore, null, 2))
  })
}

function buildInitialJobSteps(input: CreateDraftAcceptJobInput): DraftAcceptJobStepRecord[] {
  const hasSnapshots = input.pendingSnapshots.length > 0
  const hitMilestone = input.acceptedChapters.some((ch) => ch > 0 && ch % 10 === 0)
  const needBackup = input.acceptedCount > 0 && (input.options.createBackup || hitMilestone)
  return [
    { name: "commit_snapshots", status: hasSnapshots ? "pending" : "skipped" },
    { name: "archive_stale_drafts", status: input.options.archiveStale ? "pending" : "skipped" },
    { name: "prune_orphan_snapshots", status: "pending" },
    { name: "sync_living_docs", status: input.acceptedCount > 0 ? "pending" : "skipped" },
    { name: "milestone_backup", status: needBackup ? "pending" : "skipped" },
  ]
}

async function executeSingleJobStep(
  step: DraftAcceptJobStepRecord,
  job: DraftAcceptJobRecord,
  runners: DraftAcceptJobStepRunners,
): Promise<Record<string, unknown> | undefined> {
  switch (step.name) {
    case "commit_snapshots": {
      const res = await runners.commitSnapshots(job)
      job.snapshotCommittedCount = res.committedCount
      if (res.failedCount > 0) {
        throw new Error(`快照提交有 ${res.failedCount} 章失败（成功 ${res.committedCount} 章）`)
      }
      return { committedCount: res.committedCount }
    }
    case "archive_stale_drafts": {
      const archived = await runners.archiveStaleDrafts(job)
      return archived ?? { archivedCount: 0 }
    }
    case "prune_orphan_snapshots": {
      const cleaned = await runners.pruneOrphanSnapshots(job)
      return { cleanedChapters: cleaned.cleanedChapters }
    }
    case "sync_living_docs": {
      return await runners.syncLivingDocs(job)
    }
    case "milestone_backup": {
      return await runners.milestoneBackup(job)
    }
  }
}

function finalizeJobAggregateStatus(job: DraftAcceptJobRecord, nowIso: string): void {
  const failedSteps = job.steps.filter((s) => s.status === "failed")
  const completedSteps = job.steps.filter((s) => s.status === "completed")
  if (failedSteps.length === 0) {
    job.status = "completed"
    job.completedAt = nowIso
    delete job.error
    return
  }
  job.status = completedSteps.length > 0 ? "partial" : "failed"
  job.error = failedSteps.map((s) => `${s.name}: ${s.error ?? "unknown error"}`).join("；")
}

async function runJobStepsInBackground(
  projectPath: string,
  job: DraftAcceptJobRecord,
  runners: DraftAcceptJobStepRunners,
  io: DraftAcceptJobIoDeps,
): Promise<void> {
  if (inFlightJobIds.has(job.jobId)) return
  inFlightJobIds.add(job.jobId)
  const nowFn = io.now ?? (() => new Date().toISOString())
  try {
    job.status = "running"
    job.updatedAt = nowFn()
    await persistJobRecord(projectPath, job, io)

    for (const step of job.steps) {
      if (step.status === "completed" || step.status === "skipped") continue
      step.status = "running"
      step.startedAt = nowFn()
      delete step.error
      job.updatedAt = step.startedAt
      await persistJobRecord(projectPath, job, io)

      try {
        const detail = await executeSingleJobStep(step, job, runners)
        step.status = "completed"
        step.finishedAt = nowFn()
        if (detail) step.detail = detail
      } catch (err) {
        const msg = toErrorMessage(err)
        logger.warn("mcp:draft-accept-jobs", `step ${step.name} failed for job ${job.jobId}`, {
          error: msg,
        })
        step.status = "failed"
        step.finishedAt = nowFn()
        step.error = msg
      }
      job.updatedAt = nowFn()
      await persistJobRecord(projectPath, job, io)
    }

    const doneAt = nowFn()
    finalizeJobAggregateStatus(job, doneAt)
    job.updatedAt = doneAt
    await persistJobRecord(projectPath, job, io)
  } finally {
    inFlightJobIds.delete(job.jobId)
  }
}

/**
 * 创建并启动 `draft.accept` 异步后台 Job：
 * 同步阶段已完成核心正文落盘，本函数持久化初始 Job 记录并立即返回 `jobId`，
 * 耗时后续步骤（快照提交 / 归档陈旧草稿 / 孤儿快照清理 / 活文档同步 / 里程碑备份）推入非阻塞后台执行。
 */
async function createDraftAcceptJob(
  input: CreateDraftAcceptJobInput,
  io: DraftAcceptJobIoDeps = {},
): Promise<CreateDraftAcceptJobResponse> {
  const nowIso = (io.now ?? (() => new Date().toISOString()))()
  jobSeq += 1
  const jobId = `accept-job-${Date.now().toString(36)}-${jobSeq.toString(36)}`
  const job: DraftAcceptJobRecord = {
    jobId,
    projectPath: normalizeProjectKey(input.projectPath),
    status: "queued",
    createdAt: nowIso,
    updatedAt: nowIso,
    acceptedCount: input.acceptedCount,
    failedCount: input.failedCount,
    totalRequested: input.totalRequested,
    acceptedChapters: [...input.acceptedChapters],
    results: input.results.map((r) => ({ ...r })),
    snapshotCommittedCount: 0,
    options: { ...input.options },
    pendingSnapshots: input.pendingSnapshots.map((s) => ({ ...s })),
    steps: buildInitialJobSteps(input),
  }

  activeRunnersByJobId.set(jobId, input.stepRunners)
  await persistJobRecord(input.projectPath, job, io)

  const scheduler = io.scheduleBackground ?? defaultScheduleBackground
  scheduler(() => runJobStepsInBackground(input.projectPath, job, input.stepRunners, io))

  return {
    async: true,
    jobId,
    status: job.status,
    acceptedCount: job.acceptedCount,
    failedCount: job.failedCount,
    totalRequested: job.totalRequested,
    acceptedChapters: [...job.acceptedChapters],
    results: job.results.map((r) => ({ ...r })),
    steps: job.steps.map((s) => ({ ...s })),
  }
}

async function loadMergedProjectJobs(
  projectPath: string,
  io: DraftAcceptJobIoDeps,
): Promise<DraftAcceptJobRecord[]> {
  const disk = await readJobsStoreFromDisk(projectPath, io)
  const mem = getProjectActiveMap(projectPath)
  const byId = new Map<string, DraftAcceptJobRecord>()
  for (const job of disk.jobs) {
    byId.set(job.jobId, cloneJobRecord(job))
  }
  for (const [id, job] of mem.entries()) {
    byId.set(id, cloneJobRecord(job))
  }
  return Array.from(byId.values()).sort(
    (a, b) => b.createdAt.localeCompare(a.createdAt) || b.jobId.localeCompare(a.jobId),
  )
}

function resolveResumeRunners(
  jobId: string,
  io: DraftAcceptJobIoDeps,
): DraftAcceptJobStepRunners | null {
  const stored = activeRunnersByJobId.get(jobId)
  const partial = io.stepRunners
  if (!stored && !partial) return null
  return {
    commitSnapshots:
      partial?.commitSnapshots
      ?? stored?.commitSnapshots
      ?? (async () => {
        throw new Error("RESUME_RUNNER_UNAVAILABLE: commit_snapshots 执行器不可用")
      }),
    archiveStaleDrafts:
      partial?.archiveStaleDrafts ?? stored?.archiveStaleDrafts ?? (async () => null),
    pruneOrphanSnapshots:
      partial?.pruneOrphanSnapshots
      ?? stored?.pruneOrphanSnapshots
      ?? (async () => ({ cleanedChapters: [] })),
    syncLivingDocs:
      partial?.syncLivingDocs
      ?? stored?.syncLivingDocs
      ?? (async () => ({ logUpdatedCount: 0, overviewUpdated: false })),
    milestoneBackup:
      partial?.milestoneBackup
      ?? stored?.milestoneBackup
      ?? (async () => ({ triggered: false })),
  }
}

/**
 * 查询 `draft.accept` 后台 Job 状态，或对 `failed` / `partial` Job 执行断点续传（`resume: true`）。
 */
export async function getDraftAcceptJobStatus(
  projectPath: string,
  jobId?: string,
  resume = false,
  io: DraftAcceptJobIoDeps = {},
): Promise<DraftAcceptJobStatusResponse> {
  const jobs = await loadMergedProjectJobs(projectPath, io)
  if (!jobId) {
    return { projectPath: normalizeProjectKey(projectPath), total: jobs.length, jobs }
  }
  const found = jobs.find((j) => j.jobId === jobId)
  if (!found) {
    throw new Error(`JOB_NOT_FOUND: 未找到后台任务 ${jobId}`)
  }

  if (!resume || (found.status !== "failed" && found.status !== "partial")) {
    return { projectPath: normalizeProjectKey(projectPath), job: found, resumed: false }
  }

  const runners = resolveResumeRunners(jobId, io)
  if (!runners) {
    throw new Error(
      `JOB_RESUME_UNAVAILABLE: 任务 ${jobId} 的后台执行器已释放，请注入 stepRunners 或重新触发任务`,
    )
  }

  const remainingSteps: DraftAcceptJobStepName[] = []
  for (const step of found.steps) {
    if (step.status === "failed" || step.status === "pending") {
      step.status = "pending"
      delete step.error
      remainingSteps.push(step.name)
    }
  }
  found.status = "running"
  delete found.error
  found.updatedAt = (io.now ?? (() => new Date().toISOString()))()
  await persistJobRecord(projectPath, found, io)

  const scheduler = io.scheduleBackground ?? defaultScheduleBackground
  scheduler(() => runJobStepsInBackground(projectPath, found, runners, io))

  return {
    projectPath: normalizeProjectKey(projectPath),
    job: cloneJobRecord(found),
    resumed: true,
    remainingSteps,
  }
}

/** 供 `formal-commit-tools.ts` 构造异步延迟提交的快照任务。 */
export function buildPendingSnapshotTask(input: {
  chapterNumber: number | undefined
  formalChapterPath: string
  willCommitSnapshot: boolean
  inlineSnapshot?: Record<string, unknown>
  stagedByChapter: Map<number, StagedSnapshotSummary>
  preloadedSanityOptions?: ValidateChapterSnapshotSanityOptions
}): DraftAcceptPendingSnapshotTask | null {
  if (input.chapterNumber === undefined || !input.willCommitSnapshot) return null
  const staged = input.inlineSnapshot ? undefined : input.stagedByChapter.get(input.chapterNumber)
  const rawSnapshotJson = input.inlineSnapshot
    ? JSON.stringify({ ...input.inlineSnapshot, chapterNumber: input.chapterNumber }, null, 2)
    : staged?.rawSnapshotJson
  if (!rawSnapshotJson) return null
  return {
    chapterNumber: input.chapterNumber,
    formalChapterPath: input.formalChapterPath,
    rawSnapshotJson,
    fromStagingFile: !input.inlineSnapshot,
    ...(staged?.sha256 ? { stagedSha256: staged.sha256 } : {}),
    ...(input.preloadedSanityOptions ? { preloadedSanityOptions: input.preloadedSanityOptions } : {}),
  }
}

/**
 * 供 `formal-commit-tools.ts` 轻量委托：在同步正文落盘后构建后台步骤执行器并创建异步 Job。
 */
export async function launchAsyncDraftAcceptJob(input: {
  projectPath: string
  totalRequested: number
  batch: {
    acceptedCount: number
    failedCount: number
    results: Array<Record<string, unknown>>
  }
  pendingSnapshots: DraftAcceptPendingSnapshotTask[]
  options: DraftAcceptJobRecord["options"]
  callbacks: {
    commitSingleSnapshot: (task: DraftAcceptPendingSnapshotTask, lease?: DraftAcceptJobLeaseArgs) => Promise<Record<string, unknown>>
    archiveStaleDrafts: (results: readonly Record<string, unknown>[]) => Promise<Record<string, unknown> | null>
    pruneOrphanSnapshots: () => Promise<{ cleanedChapters: number[] }>
    syncLivingDocs: (results: readonly Record<string, unknown>[]) => Promise<{ logUpdatedCount: number; overviewUpdated: boolean }>
    maybeRunMilestoneAutoBackup: (reason: string) => Promise<boolean>
  }
  io?: DraftAcceptJobIoDeps
}): Promise<CreateDraftAcceptJobResponse> {
  const acceptedChapters = input.batch.results
    .filter((r) => r.ok === true && typeof r.chapterNumber === "number")
    .map((r) => r.chapterNumber as number)

  const stepRunners: DraftAcceptJobStepRunners = {
    commitSnapshots: async (job) => {
      const results: Array<Record<string, unknown>> = []
      let committedCount = 0
      let failedCount = 0
      for (const snap of job.pendingSnapshots) {
        try {
          const out = await input.callbacks.commitSingleSnapshot(snap, job.options.lease)
          results.push(out)
          committedCount += 1
        } catch (err) {
          const msg = toErrorMessage(err)
          logger.warn("mcp:draft-accept-jobs", "async commitSingleSnapshot failed", {
            chapterNumber: snap.chapterNumber,
            error: msg,
          })
          failedCount += 1
          results.push({ ok: false, chapterNumber: snap.chapterNumber, error: msg })
        }
      }
      return { committedCount, failedCount, results }
    },
    archiveStaleDrafts: (job) => input.callbacks.archiveStaleDrafts(job.results),
    pruneOrphanSnapshots: () => input.callbacks.pruneOrphanSnapshots(),
    syncLivingDocs: (job) => input.callbacks.syncLivingDocs(job.results),
    milestoneBackup: async (job) => {
      const reason = `draft-accept-milestone-ch-${Math.max(0, ...job.acceptedChapters)}`
      const triggered = await input.callbacks.maybeRunMilestoneAutoBackup(reason)
      return { triggered, reason }
    },
  }

  return createDraftAcceptJob(
    {
      projectPath: input.projectPath,
      acceptedCount: input.batch.acceptedCount,
      failedCount: input.batch.failedCount,
      totalRequested: input.totalRequested,
      acceptedChapters,
      results: input.batch.results,
      pendingSnapshots: input.pendingSnapshots,
      options: input.options,
      stepRunners,
    },
    input.io,
  )
}
