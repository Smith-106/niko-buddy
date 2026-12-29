// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * 双门控验证自动采纳闭环（仅限 UI 勾选项目级 opt-in `NovelConfig.verifiedAutoAcceptEnabled === true`）。
 *
 * 硬前提（缺一不可，全部 fail-closed）：
 * 1. 从磁盘/项目配置直读 `verifiedAutoAcceptEnabled === true`（默认关闭，且禁止经 `settings.set` 远程修改）；
 * 2. 调用方必须为独立只读审校槽 `callerProfile === "reviewer"`；
 * 3. 复跑零 LLM `gate.check_mechanical(detailLevel: "full")` 零 P0/P1 error 且 `bodySha256 === actualSha256 === expectedSha256`；
 * 4. 全部审校门（`consistency` / `anti_ai` / `quality` / `overallVerdict`）均为 `"pass"`，非 `partial`，且 `draftStatusAfter === "ready"`。
 *
 * 落盘顺序：先调 Rust `mcp_record_formal_commit_guard` 强制落时光机快照与不可关闭审计日志（失败立即中止），
 * 再走生产级 `acceptDraftAndIngest` 转正，并联动提交同章暂存快照（底层走 `commitPreparedChapterIngest`）。
 */

import { recordFormalCommitGuard } from "@/commands/mcp-server"
import { readFile } from "@/commands/fs"
import {
  acceptChapterDraftWithLifecycle,
  readChapterDraftById,
  readDraftChapterNumber,
  resolveChapterDraftAdoptionTarget,
} from "@/lib/novel/chapter"
import { assertLeaseWritable, type ChapterDraft } from "@/lib/novel/control-plane"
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
  loadDefaultSnapshotSanityOptions,
  maybeRunMilestoneAutoBackup,
  syncLivingDocsAfterDraftAccept,
} from "./formal-commit-tools"
import { runMechanicalGateForMcp, type MechanicalGateInput, type MechanicalGateReport } from "./mechanical-gate"
import { listStagedSnapshots, removeStagedSnapshot } from "./snapshot-staging-tool"
import { areProjectPathsEqual } from "./state-bridge-types"

export interface VerifiedAutoCommitCheckInput {
  projectPath: string
  draftId: string
  chapterName: string
  chapterNumber: number | null
  expectedSha256: string
  bodySha256: string
  callerProfile?: string
  overallVerdict: "pass" | "fail" | "blocked" | string
  gates: {
    consistency: { status: string }
    anti_ai: { status: string }
    quality: { status: string }
  }
  draftStatusAfter: string | null
  partial?: boolean
  leaseHolder?: string
  leaseEtag?: string
}

export interface VerifiedAutoCommitOutcome {
  attempted: boolean
  committed: boolean
  reason: string
  formalChapterPath?: string
  timelineSnapshotId?: string
  fileSnapshotId?: string | null
  stagedSnapshotCommitted?: boolean
  stagedSnapshotSanityBlocked?: string
  livingDocsUpdated?: { logUpdatedCount: number; overviewUpdated: boolean }
  milestoneBackupCreated?: boolean
  ingestStatus?: string
}

export interface VerifiedAutoCommitDeps {
  readProjectNovelConfig?: (projectPath: string) => Promise<NovelConfig | null>
  readDraft?: (projectPath: string, draftId: string) => Promise<ChapterDraft | null>
  runMechanicalGateFull?: (input: MechanicalGateInput & { detailLevel?: "full" }) => Promise<MechanicalGateReport>
  assertLease?: typeof assertLeaseWritable
  loadSnapshotSanityOptions?: (projectPath: string) => Promise<ValidateChapterSnapshotSanityOptions>
  validateSnapshotSanity?: typeof validateChapterSnapshotSanity
  listChapters?: (projectPath: string) => Promise<Array<{ name: string; path: string }>>
  syncLivingDocs?: typeof syncLivingDocsAfterDraftAccept
  runMilestoneAutoBackup?: typeof maybeRunMilestoneAutoBackup
  recordGuard?: typeof recordFormalCommitGuard
  resolveAdoptionTarget?: typeof resolveChapterDraftAdoptionTarget
  acceptChapterDraft?: typeof acceptChapterDraftWithLifecycle
  acceptDraftAndIngest?: typeof acceptDraftAndIngest
  listStagedSnapshots?: typeof listStagedSnapshots
  removeStagedSnapshot?: typeof removeStagedSnapshot
  prepareInteractiveSnapshot?: typeof prepareInteractiveChapterSnapshot
  commitInteractiveSnapshot?: typeof commitInteractiveChapterSnapshot
  getConfigs?: () => { novelConfig: NovelConfig; llmConfig: LlmConfig; novelMode?: boolean }
  bumpDataVersion?: () => void
}

async function defaultReadProjectNovelConfig(projectPath: string): Promise<NovelConfig | null> {
  try {
    const raw = await readFile(`${projectPath.replace(/[\\/]+$/, "")}/.niko-buddy/novel-config.json`)
    const parsed: unknown = JSON.parse(raw)
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as NovelConfig
    }
  } catch (err) {
    // 若无项目级配置文件则仅在内存活跃项目路径与 projectPath 一致时回退（严禁跨项目读取）。
    logger.warn(
      "mcp:verified-auto-commit",
      "read project novel-config.json failed; falling back to active project state",
      { projectPath, error: toErrorMessage(err) },
    )
  }
  const state = getWikiStorePort().getState()
  if (areProjectPathsEqual(state?.project?.path ?? "", projectPath)) {
    return state?.novelConfig ?? null
  }
  return null
}

function defaultGetConfigs(): { novelConfig: NovelConfig; llmConfig: LlmConfig; novelMode?: boolean } {
  const state = getWikiStorePort().getState()
  return {
    novelConfig: (state?.novelConfig ?? { autoIngestOnSave: false }) as NovelConfig,
    llmConfig: (state?.llmConfig ?? { provider: "openai", apiKey: "", baseUrl: "", model: "" }) as LlmConfig,
    novelMode: state?.novelMode ?? true,
  }
}

function evaluateVerifiedAutoCommitEligibility(
  input: VerifiedAutoCommitCheckInput,
  novelConfig: NovelConfig | null,
): { eligible: boolean; reason: string } {
  if (novelConfig?.verifiedAutoAcceptEnabled !== true) {
    return { eligible: false, reason: "project_opt_in_disabled" }
  }
  if (input.callerProfile !== "reviewer") {
    return { eligible: false, reason: "caller_not_independent_reviewer" }
  }
  if (input.partial === true) {
    return { eligible: false, reason: "draft_is_partial" }
  }
  if (input.draftStatusAfter !== "ready") {
    return { eligible: false, reason: `draft_status_not_ready:${input.draftStatusAfter ?? "null"}` }
  }
  if (
    input.overallVerdict !== "pass"
    || input.gates.consistency.status !== "pass"
    || input.gates.anti_ai.status !== "pass"
    || input.gates.quality.status !== "pass"
  ) {
    return { eligible: false, reason: "review_gates_not_all_pass" }
  }
  if (!input.expectedSha256 || input.bodySha256 !== input.expectedSha256) {
    return { eligible: false, reason: "sha256_mismatch" }
  }
  return { eligible: true, reason: "eligible" }
}

async function checkAutoCommitResourceLease(
  projectPath: string,
  resource: string,
  lease: { holder?: string; etag?: string },
  deps?: VerifiedAutoCommitDeps,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const assertLease = deps?.assertLease ?? assertLeaseWritable
  try {
    const res = await assertLease(projectPath, {
      resource,
      ...(lease.holder ? { holder: lease.holder } : {}),
      ...(lease.etag ? { etag: lease.etag } : {}),
    })
    if (!res.ok) {
      logger.warn("mcp:verified-auto-commit", "Foreign write lease blocks auto-accept", {
        resource: res.resource,
        holder: res.activeLease.holder,
        expiresAt: res.activeLease.expiresAt,
      })
      return {
        ok: false,
        reason: `lease_conflict:${res.resource}:${res.activeLease.holder}`,
      }
    }
    return { ok: true }
  } catch (err) {
    logger.warn("mcp:verified-auto-commit", "Lease check failed (fail-closed); aborting auto-accept", {
      resource,
      error: toErrorMessage(err),
    })
    return { ok: false, reason: `lease_check_failed:${toErrorMessage(err)}` }
  }
}

async function commitMatchingStagedSnapshot(params: {
  projectPath: string
  formalChapterPath: string
  chapterNumber: number
  rawSnapshotJson: string
  novelMode?: boolean
  lease?: { holder?: string; etag?: string }
  deps?: VerifiedAutoCommitDeps
}): Promise<{ committed: boolean; sanityBlocked?: string }> {
  const { projectPath, formalChapterPath, chapterNumber, rawSnapshotJson, novelMode, lease, deps } = params
  try {
    const canonLease = await checkAutoCommitResourceLease(projectPath, "canon", lease ?? {}, deps)
    if (!canonLease.ok) {
      return { committed: false, sanityBlocked: `LEASE_CONFLICT: ${canonLease.reason}` }
    }
    const loadSanityOpts = deps?.loadSnapshotSanityOptions ?? loadDefaultSnapshotSanityOptions
    const sanityOpts = await loadSanityOpts(projectPath)
    const sanityFn = deps?.validateSnapshotSanity ?? validateChapterSnapshotSanity
    const sanity = sanityFn(rawSnapshotJson, {
      ...sanityOpts,
      expectedChapterNumber: chapterNumber,
    })
    if (!sanity.ok) {
      logger.warn("mcp:verified-auto-commit", "Staged snapshot blocked by sanity gate after auto-accept", {
        chapterNumber,
        summary: sanity.summary,
      })
      return { committed: false, sanityBlocked: `SNAPSHOT_SANITY_BLOCKED: ${sanity.summary}` }
    }
    const prepareFn = deps?.prepareInteractiveSnapshot ?? prepareInteractiveChapterSnapshot
    const prepared = await prepareFn(projectPath, formalChapterPath, chapterNumber, rawSnapshotJson, {
      novelMode: novelMode ?? true,
    })
    if (!prepared.ok) return { committed: false }
    const commitFn = deps?.commitInteractiveSnapshot ?? commitInteractiveChapterSnapshot
    await commitFn(projectPath, prepared.prepared, {
      confirmed: true,
      verifyReadback: true,
      onDataVersionBump: deps?.bumpDataVersion,
    })
    await (deps?.removeStagedSnapshot ?? removeStagedSnapshot)(projectPath, chapterNumber)
    return { committed: true }
  } catch (err) {
    logger.warn("mcp:verified-auto-commit", "Staged snapshot commit after auto-accept failed", {
      chapterNumber,
      error: toErrorMessage(err),
    })
    return { committed: false }
  }
}

async function resolveRelativeTargetPath(
  input: VerifiedAutoCommitCheckInput,
  draft: ChapterDraft,
  deps?: VerifiedAutoCommitDeps,
): Promise<{ formalChapterPath: string; relTarget: string }> {
  const resolveTarget = deps?.resolveAdoptionTarget ?? resolveChapterDraftAdoptionTarget
  const formalChapterPath = await resolveTarget(input.projectPath, draft, null)
  const normRoot = input.projectPath.replace(/\\/g, "/").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const relTarget = formalChapterPath
    .replace(/\\/g, "/")
    .replace(new RegExp(`^${normRoot}/?`, "i"), "")
  return { formalChapterPath, relTarget }
}

type DraftVerificationResult =
  | { ok: true; draft: ChapterDraft; chapterNumber: number; actualSha: string }
  | { ok: false; outcome: VerifiedAutoCommitOutcome }

async function verifyDraftBeforeAutoCommit(
  input: VerifiedAutoCommitCheckInput,
  deps?: VerifiedAutoCommitDeps,
): Promise<DraftVerificationResult> {
  const draft = await (deps?.readDraft ?? readChapterDraftById)(input.projectPath, input.draftId)
  if (!draft || draft.status !== "draft" || draft.partial === true) {
    return {
      ok: false,
      outcome: { attempted: true, committed: false, reason: "draft_unavailable_or_not_pending" },
    }
  }
  const actualSha = await computeCheckpointDigest(draft.content)
  if (actualSha !== input.expectedSha256 || actualSha !== input.bodySha256) {
    return {
      ok: false,
      outcome: { attempted: true, committed: false, reason: "sha256_drift_before_commit" },
    }
  }
  const chapterNumber = input.chapterNumber ?? readDraftChapterNumber(draft.chapterName) ?? 0
  const mechRunner = deps?.runMechanicalGateFull ?? ((mInput) => runMechanicalGateForMcp(mInput))
  const mech = await mechRunner({
    projectPath: input.projectPath,
    text: draft.content,
    chapterNumber: chapterNumber > 0 ? chapterNumber : undefined,
    detailLevel: "full",
  })
  if (mech.summary.p0ErrorCount > 0 || mech.summary.p1ErrorCount > 0) {
    return {
      ok: false,
      outcome: {
        attempted: true,
        committed: false,
        reason: `mechanical_gate_failed:p0=${mech.summary.p0ErrorCount},p1=${mech.summary.p1ErrorCount}`,
      },
    }
  }
  return { ok: true, draft, chapterNumber, actualSha }
}

async function runFormalCommitGuardForAutoAccept(
  input: VerifiedAutoCommitCheckInput,
  chapterNumber: number,
  relTarget: string,
  actualSha: string,
  deps?: VerifiedAutoCommitDeps,
): Promise<
  | { ok: true; timelineSnapshotId: string; fileSnapshotId: string | null }
  | { ok: false; outcome: VerifiedAutoCommitOutcome }
> {
  const guardFn = deps?.recordGuard ?? recordFormalCommitGuard
  try {
    const guardResult = await guardFn({
      projectPath: input.projectPath,
      chapterNumber: Math.max(0, chapterNumber),
      targetRelPath: relTarget || undefined,
      tool: "verified_auto_accept",
      reason: "dual-gate verified auto-accept",
      expectedSha256: actualSha,
    })
    return {
      ok: true,
      timelineSnapshotId: guardResult.timelineSnapshotId,
      fileSnapshotId: guardResult.fileSnapshotId,
    }
  } catch (err) {
    logger.warn("mcp:verified-auto-commit", "Formal commit guard failed; aborting auto-accept", {
      draftId: input.draftId,
      error: toErrorMessage(err),
    })
    return {
      ok: false,
      outcome: { attempted: true, committed: false, reason: `guard_failed:${toErrorMessage(err)}` },
    }
  }
}

async function acceptDraftAndCommitStaged(params: {
  input: VerifiedAutoCommitCheckInput
  draft: ChapterDraft
  formalChapterPath: string
  chapterNumber: number
  deps?: VerifiedAutoCommitDeps
}): Promise<{
  ingestStatus: string | undefined
  stagedSnapshotCommitted: boolean
  stagedSnapshotSanityBlocked?: string
}> {
  const { input, draft, formalChapterPath, chapterNumber, deps } = params
  // 若存在同章暂存快照，则关闭本次 acceptDraftAndIngest 的 autoIngestOnSave 避免双写。
  const matchedStaged =
    chapterNumber > 0
      ? (await (deps?.listStagedSnapshots ?? listStagedSnapshots)(input.projectPath)).find(
          (s) => s.chapterNumber === chapterNumber,
        )
      : undefined
  const { novelConfig: cfg, llmConfig, novelMode } = (deps?.getConfigs ?? defaultGetConfigs)()
  const acceptDraftFn = deps?.acceptChapterDraft ?? acceptChapterDraftWithLifecycle
  const ingestRes = await (deps?.acceptDraftAndIngest ?? acceptDraftAndIngest)({
    projectPath: input.projectPath,
    formalChapterPath,
    accept: async (targetPath) => {
      await acceptDraftFn({
        projectPath: input.projectPath,
        draftId: draft.id,
        formalChapterPath: targetPath,
        confirmed: true,
        expectedDraftContent: draft.content,
        force: true,
      })
    },
    novelConfig: matchedStaged ? { ...cfg, autoIngestOnSave: false } : cfg,
    llmConfig,
    draftId: draft.id,
    chapterNumber: chapterNumber > 0 ? chapterNumber : undefined,
    chapterName: draft.chapterName,
  })
  const stagedResult =
    chapterNumber > 0 && matchedStaged
      ? await commitMatchingStagedSnapshot({
          projectPath: input.projectPath,
          formalChapterPath,
          chapterNumber,
          rawSnapshotJson: matchedStaged.rawSnapshotJson,
          novelMode,
          lease: { holder: input.leaseHolder, etag: input.leaseEtag },
          deps,
        })
      : { committed: false }
  return {
    ingestStatus: ingestRes.ingest,
    stagedSnapshotCommitted: stagedResult.committed,
    ...(stagedResult.sanityBlocked ? { stagedSnapshotSanityBlocked: stagedResult.sanityBlocked } : {}),
  }
}

async function runPostAutoCommitHooks(params: {
  projectPath: string
  draft: ChapterDraft
  chapterNumber: number
  formalChapterPath: string
  deps?: VerifiedAutoCommitDeps
}): Promise<{
  livingDocsUpdated?: { logUpdatedCount: number; overviewUpdated: boolean }
  milestoneBackupCreated?: boolean
}> {
  const { projectPath, draft, chapterNumber, formalChapterPath, deps } = params
  let livingDocsUpdated: { logUpdatedCount: number; overviewUpdated: boolean } | undefined
  try {
    const syncFn = deps?.syncLivingDocs ?? syncLivingDocsAfterDraftAccept
    const listChapters = deps?.listChapters ?? ((pp: string) => listScopeFiles(pp, "chapters"))
    const res = await syncFn(
      projectPath,
      [
        {
          ok: true,
          draftId: draft.id,
          chapterName: draft.chapterName,
          chapterNumber: chapterNumber > 0 ? chapterNumber : null,
          formalChapterPath,
        },
      ],
      { listChapters },
    )
    if (res.logUpdatedCount > 0 || res.overviewUpdated) {
      livingDocsUpdated = res
    }
  } catch (err) {
    logger.warn("mcp:verified-auto-commit", "syncLivingDocsAfterDraftAccept skipped (non-fatal)", {
      draftId: draft.id,
      error: toErrorMessage(err),
    })
  }

  let milestoneBackupCreated = false
  if (chapterNumber > 0 && chapterNumber % 10 === 0) {
    try {
      const backupFn = deps?.runMilestoneAutoBackup ?? maybeRunMilestoneAutoBackup
      milestoneBackupCreated = await backupFn(
        projectPath,
        `verified-auto-accept-milestone-ch-${chapterNumber}`,
      )
    } catch (err) {
      logger.warn("mcp:verified-auto-commit", "milestone auto backup failed (non-fatal)", {
        chapterNumber,
        error: toErrorMessage(err),
      })
    }
  }

  return {
    ...(livingDocsUpdated ? { livingDocsUpdated } : {}),
    ...(milestoneBackupCreated ? { milestoneBackupCreated: true } : {}),
  }
}

/**
 * 尝试执行双门控验证自动采纳；任一前提不满足均安全跳过并返回结构化原因（绝不抛错污染 `draft.record_review`）。
 */
export async function maybeAutoCommitVerifiedDraft(
  input: VerifiedAutoCommitCheckInput,
  deps?: VerifiedAutoCommitDeps,
): Promise<VerifiedAutoCommitOutcome> {
  const readCfg = deps?.readProjectNovelConfig ?? defaultReadProjectNovelConfig
  const precheck = evaluateVerifiedAutoCommitEligibility(input, await readCfg(input.projectPath))
  if (!precheck.eligible) {
    return { attempted: false, committed: false, reason: precheck.reason }
  }
  const verified = await verifyDraftBeforeAutoCommit(input, deps)
  if (!verified.ok) return verified.outcome
  const { draft, chapterNumber, actualSha } = verified
  if (chapterNumber > 0) {
    const leaseCheck = await checkAutoCommitResourceLease(
      input.projectPath,
      `chapter:${chapterNumber}`,
      { holder: input.leaseHolder, etag: input.leaseEtag },
      deps,
    )
    if (!leaseCheck.ok) {
      return { attempted: true, committed: false, reason: leaseCheck.reason }
    }
  }
  const { formalChapterPath, relTarget } = await resolveRelativeTargetPath(input, draft, deps)
  // 写前强制落时光机快照与不可关闭审计行（fail-closed：任一失败立即中止自动采纳）。
  const guard = await runFormalCommitGuardForAutoAccept(input, chapterNumber, relTarget, actualSha, deps)
  if (!guard.ok) return guard.outcome
  const { ingestStatus, stagedSnapshotCommitted, stagedSnapshotSanityBlocked } =
    await acceptDraftAndCommitStaged({
      input,
      draft,
      formalChapterPath,
      chapterNumber,
      deps,
    })
  deps?.bumpDataVersion?.()
  const postHooks = await runPostAutoCommitHooks({
    projectPath: input.projectPath,
    draft,
    chapterNumber,
    formalChapterPath,
    deps,
  })
  return {
    attempted: true,
    committed: true,
    reason: "committed",
    formalChapterPath,
    timelineSnapshotId: guard.timelineSnapshotId,
    fileSnapshotId: guard.fileSnapshotId,
    stagedSnapshotCommitted,
    ...(stagedSnapshotSanityBlocked ? { stagedSnapshotSanityBlocked } : {}),
    ...postHooks,
    ingestStatus,
  }
}
