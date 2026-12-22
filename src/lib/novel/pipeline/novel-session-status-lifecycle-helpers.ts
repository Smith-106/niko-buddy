/**
 * Tier-4 slice: novel-session-status lifecycle overrides builders,
 * accept precondition validation, and accept chase-debt ledger finalizer.
 *
 * Keeps all `writeFile*`, coverage-ignore markers, `buildNextStatus` call-count invariants,
 * and `NovelSessionStatus` interface strictly inside `novel-session-status.ts`.
 */
import { normalizePath } from "@/lib/path-utils"
import { checkCommitDiscipline } from "@/lib/quality/commit-discipline"
import type { DeepChapterDecisionGates, DeepChapterGenerationResumeCheckpoint } from "../chapter/deep-chapter-generation"
import { readManagedChapterHeader } from "../chapter/chapter-save-strategy"
import type { NovelSessionStatus } from "../novel-session-status"
import { accrueAllChaseDebtInterest, createChaseDebtFromHook } from "./novel-session-status-chase-debt"
import type {
  AcceptDeepChapterDraftInput,
  BuildLifecycleStatusOverrides,
  CompleteDeepChapterSessionInput,
  DraftDecisionInput,
  NovelDraftArtifact,
  PauseDeepChapterSessionInput,
  PersistDeepChapterCheckpointInput,
} from "./novel-session-status-types"
import { getManagedDraftAdoptionGate } from "./novel-session-status-validation"
import {
  mergeEvidenceRefs,
  normalizeUserRequest,
  resolveDimensionResults,
  stageToActiveStepIndex,
  taskIdForConversation,
} from "../kernel/novel-status-construction"
import { markReviewQueued, markWriteReady, type ReviewJobState } from "../chapter/write-review-split"

/** Wave B helper: draft ready then queue non-blocking review. */
function markWriteReadyThenQueueReview(
  prev: ReviewJobState | undefined,
  chapterNumber?: number,
): ReviewJobState {
  return markReviewQueued(markWriteReady(prev, chapterNumber), chapterNumber)
}

export function buildCheckpointOverrides(
  input: PersistDeepChapterCheckpointInput,
  draftPath: string,
  base: NovelSessionStatus,
  now: string,
): BuildLifecycleStatusOverrides {
  return {
    updated_at: now,
    status: "running",
    active_step_index: stageToActiveStepIndex(input.checkpoint.stage),
    current_task: {
      user_request: normalizeUserRequest(input.userRequest),
      chapter_number: input.checkpoint.chapterNumber ?? input.chapterNumber,
      checkpoint_stage: input.checkpoint.stage,
      status: "running",
      last_error: undefined,
    },
    draft: {
      draft_id: input.conversationId,
      file_path: draftPath,
      draft_status: "pending",
      checkpoint_stage: input.checkpoint.stage,
      updated_at: now,
    },
    decision_gates: input.checkpoint.decisionGates ?? base.decision_gates,
    resume_checkpoint: input.checkpoint,
    evidence_refs: mergeEvidenceRefs(...base.evidence_refs, draftPath),
    dimension_results: resolveDimensionResults(input.checkpoint, base),
  }
}

export function buildCompletedOverrides(
  input: CompleteDeepChapterSessionInput,
  draftPath: string,
  base: NovelSessionStatus,
  now: string,
): BuildLifecycleStatusOverrides {
  return {
    updated_at: now,
    status: "completed",
    active_step_index: stageToActiveStepIndex("completed"),
    current_task: {
      user_request: normalizeUserRequest(input.userRequest),
      chapter_number: input.checkpoint?.chapterNumber ?? input.chapterNumber,
      checkpoint_stage: "completed",
      status: "completed",
      last_error: undefined,
    },
    draft: {
      draft_id: input.conversationId,
      file_path: draftPath,
      draft_status: "ready",
      checkpoint_stage: input.checkpoint?.stage,
      updated_at: now,
    },
    decision_gates: input.decisionGates ?? input.checkpoint?.decisionGates ?? base.decision_gates,
    resume_checkpoint: input.checkpoint,
    evidence_refs: mergeEvidenceRefs(...base.evidence_refs, draftPath),
    dimension_results: resolveDimensionResults(input.checkpoint, base, input.dimensionResults),
    ...(input.llmCacheTelemetry ? { llm_cache_telemetry: input.llmCacheTelemetry } : {}),
    ...(input.l9LiftReport ? { l9_lift_report: input.l9LiftReport } : {}),
    review_job: markWriteReadyThenQueueReview(
      base.review_job,
      input.checkpoint?.chapterNumber ?? input.chapterNumber,
    ),
  }
}

export function buildPausedOrBlockedOverrides(
  lifecycleStatus: "paused" | "blocked",
  input: PauseDeepChapterSessionInput,
  draftPath: string,
  base: NovelSessionStatus,
  now: string,
): BuildLifecycleStatusOverrides {
  return {
    updated_at: now,
    status: lifecycleStatus,
    active_step_index:
      lifecycleStatus === "blocked"
        ? null
        : input.checkpoint
          ? stageToActiveStepIndex(input.checkpoint.stage)
          : base.active_step_index,
    current_task: {
      user_request: normalizeUserRequest(input.userRequest),
      chapter_number: input.checkpoint?.chapterNumber ?? input.chapterNumber,
      checkpoint_stage: input.checkpoint?.stage ?? base.current_task.checkpoint_stage,
      status: lifecycleStatus,
      last_error: input.errorMessage,
    },
    draft: {
      draft_id: input.conversationId,
      file_path: draftPath,
      draft_status: input.checkpoint ? "pending" : base.draft.draft_status,
      checkpoint_stage: input.checkpoint?.stage ?? base.draft.checkpoint_stage,
      updated_at: now,
    },
    decision_gates: input.checkpoint?.decisionGates ?? base.decision_gates,
    resume_checkpoint: input.checkpoint ?? base.resume_checkpoint,
    evidence_refs: mergeEvidenceRefs(...base.evidence_refs, draftPath),
    dimension_results: resolveDimensionResults(input.checkpoint, base),
    ...(input.llmCacheTelemetry ? { llm_cache_telemetry: input.llmCacheTelemetry } : {}),
  }
}

/**
 * Validates all preconditions prior to writing formal chapter content and
 * advancing `.novel/status.json` on `acceptDeepChapterDraft`.
 */
export async function validateManagedAcceptPreconditions(
  input: AcceptDeepChapterDraftInput,
  draft: NovelDraftArtifact,
): Promise<number> {
  const chapterNumber = draft.chapter_number
  if ((input.sessionId !== undefined && input.sessionId !== draft.session_id)
    || (input.chapterNumber !== undefined && input.chapterNumber !== chapterNumber)
    || (draft.checkpoint?.chapterNumber !== undefined && draft.checkpoint.chapterNumber !== chapterNumber)
    || (input.resumeCheckpoint?.chapterNumber !== undefined && input.resumeCheckpoint.chapterNumber !== chapterNumber)) {
    throw new Error("The draft no longer matches the requested session or chapter")
  }
  // B2：先检查单章提交范围，无章声明须在写回前 fail-loud 拒绝。
  const discipline = checkCommitDiscipline({
    chapterIds: chapterNumber == null ? [] : [String(chapterNumber)],
    touchesStatusJson: true,
    touchesCanonicalContent: input.formalChapterPath != null,
    touchesCanonicalMemory: input.formalChapterPath != null,
  })
  if (!discipline.ok) {
    throw new Error(
      `[commit-discipline] accept 被拒绝（单章 Draft-first 闭环违规）：${discipline.reasons.join("；")}`,
    )
  }
  // 未经复核（或正文被改）的草稿一律拒绝，先于正式写。
  if (await getManagedDraftAdoptionGate(draft) !== "passed") {
    throw new Error("Review the exact draft body before accepting it")
  }
  // 正式路径必须三要素齐全（path + content + callback），缺任一 fail closed——
  // 反序列化/程序化非法调用方仍会触发运行时拒绝。
  if (!input.formalChapterPath || input.finalChapterContent === undefined || !input.writeVerifiedChapter) {
    throw new Error("Formal chapter acceptance requires the target path, the exact document and the verified writer")
  }
  const normalizedRoot = normalizePath(input.projectPath).replace(/\/+$/, "")
  const normalizedTarget = normalizePath(input.formalChapterPath)
  const allowed = ["/wiki/chapters/", "/QM/chapters/"]
    .map((prefix) => normalizedRoot + prefix)
    .some((prefix) => {
      if (!normalizedTarget.startsWith(prefix)) return false
      const rest = normalizedTarget.slice(prefix.length)
      return rest.length > 0 && !rest.includes("/") && rest.endsWith(".md")
    })
  const relative = normalizedTarget.slice(normalizedRoot.length + 1)
  if (!allowed || relative.includes("..") || relative.includes(":")) {
    throw new Error("Formal chapter path is outside the managed chapters root")
  }
  const header = readManagedChapterHeader(input.finalChapterContent)
  if (!header || header.frontmatter?.type !== "chapter"
    || header.chapterNumber !== chapterNumber || header.frontmatter.chapter_status !== "final") {
    throw new Error("Formal chapter frontmatter does not match the reviewed draft")
  }
  if (!header.prefix.endsWith("\n") || input.finalChapterContent.slice(header.prefix.length) !== draft.content) {
    throw new Error("Formal chapter body differs from the reviewed draft")
  }
  return header.chapterNumber
}

export function resolveAcceptedChaseDebt(
  next: NovelSessionStatus,
  chapterNumber: number,
  draftContent: string,
  now: string,
): NonNullable<NovelSessionStatus["chase_debt"]> {
  const nextWithChaseLedger: NovelSessionStatus = next.chase_debt
    ? next
    : {
        ...next,
        chase_debt: { debts: [], debt_events: [], updated_at: now },
      }
  return accrueAllChaseDebtInterest(
    createChaseDebtFromHook(nextWithChaseLedger, chapterNumber, draftContent.slice(-200)),
    chapterNumber,
  ).chase_debt!
}

export function buildAcceptOverrides(
  base: NovelSessionStatus,
  input: AcceptDeepChapterDraftInput,
  draft: NovelDraftArtifact,
  chapterNumber: number,
  checkpoint: DeepChapterGenerationResumeCheckpoint | undefined,
  draftPath: string,
  decisionGates: DeepChapterDecisionGates,
  now: string,
): BuildLifecycleStatusOverrides {
  return {
    updated_at: now,
    status: "completed",
    active_step_index: stageToActiveStepIndex("completed"),
    current_task: {
      task_id: taskIdForConversation(draft.conversation_id),
      conversation_id: draft.conversation_id,
      user_request: normalizeUserRequest(input.userRequest),
      chapter_number: chapterNumber,
      checkpoint_stage: "completed",
      status: "completed",
      last_error: undefined,
    },
    draft: {
      draft_id: input.conversationId,
      file_path: draftPath,
      draft_status: "accepted",
      checkpoint_stage: checkpoint?.stage ?? base.draft.checkpoint_stage,
      updated_at: now,
      accepted_at: now,
      rejected_at: undefined,
      formal_chapter_path: input.formalChapterPath,
    },
    decision_gates: decisionGates,
    resume_checkpoint: checkpoint,
    evidence_refs: mergeEvidenceRefs(...base.evidence_refs, draftPath, input.formalChapterPath),
    dimension_results: resolveDimensionResults(checkpoint, base),
  }
}

export function buildRejectOverrides(
  base: NovelSessionStatus,
  input: DraftDecisionInput,
  checkpoint: DeepChapterGenerationResumeCheckpoint | undefined,
  chapterNumber: number | undefined,
  draftPath: string,
  decisionGates: DeepChapterDecisionGates,
  now: string,
): BuildLifecycleStatusOverrides {
  return {
    updated_at: now,
    status: "completed",
    active_step_index: stageToActiveStepIndex("completed"),
    current_task: {
      user_request: normalizeUserRequest(input.userRequest),
      chapter_number: chapterNumber,
      checkpoint_stage: "completed",
      status: "completed",
      last_error: undefined,
    },
    draft: {
      draft_id: input.conversationId,
      file_path: draftPath,
      draft_status: "rejected",
      checkpoint_stage: checkpoint?.stage ?? base.draft.checkpoint_stage,
      updated_at: now,
      accepted_at: undefined,
      rejected_at: now,
      formal_chapter_path: undefined,
    },
    decision_gates: decisionGates,
    resume_checkpoint: checkpoint,
    evidence_refs: mergeEvidenceRefs(...base.evidence_refs, draftPath),
    dimension_results: resolveDimensionResults(checkpoint, base),
  }
}
