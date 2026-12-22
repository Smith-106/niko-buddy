/**
 * Tier-4 slice: novel-session-status pure validation, serialization prep,
 * Zod load guard, adoption gate digest, and next-status field builder.
 *
 * Zero direct disk writes (`writeFileAtomic`/`writeFilesAtomic` stay strictly
 * inside `novel-session-status.ts`).
 */
import { toErrorMessage, logger } from "@/lib/utils"
import { z } from "zod"
import { DRAFT_AUTO_ARM_SCHEMA } from "../governance/auto-arm-status"
// 纯叶子 schema 模块（零 novel 域运行时依赖），统一复用 BookOptimizationGateSnapshot 与枚举 SSOT（REV2-034）
import {
  BOOK_OPTIMIZATION_CHAPTER_STATUSES,
  BOOK_OPTIMIZATION_INGEST_STATUSES,
  BOOK_OPTIMIZATION_PHASES,
  BOOK_OPTIMIZATION_SCHEMA_LITERAL,
  bookOptimizationGateSnapshotSchema,
} from "../book-optimization/schema"
import {
  DE_AI_BATCH_MAX_CHAPTER_NUMBER,
  DE_AI_BATCH_MAX_CONCURRENCY,
  DE_AI_BATCH_MAX_QUEUE_LENGTH,
  DE_AI_BATCH_MIN_CHAPTER_NUMBER,
  DE_AI_BATCH_MIN_CONCURRENCY,
  DE_AI_BATCH_PHASES,
  DE_AI_BATCH_SCHEMA,
  DE_AI_CHAPTER_STATUSES,
} from "../de-ai-batch/types"
import { computeCheckpointDigest } from "./checkpoint-digest"
import { decideDraftAdoptionGate } from "../chapter/deep-chapter-decision-gates"
import type { DeepChapterDecisionGates, DeepChapterGenerationResumeCheckpoint } from "../chapter/deep-chapter-generation"
import type { DraftAdoptionGate, DraftGateStatus } from "../lifecycle-types"
import type { NovelSessionStatus } from "../novel-session-status"
import {
  DRAFT_STATUSES,
  DRAFT_STATUS_ENUM,
  SESSION_LIFECYCLE_STATUSES,
  SESSION_STATUS_ENUM,
  type AntiAiMode,
  type BuildLifecycleStatusOverrides,
  type CanonMigrationMode,
  type DraftDecisionMode,
  type DraftWriteBaseline,
  type NovelDraftArtifact,
  type NovelDraftStatus,
  type NovelSessionLifecycleStatus,
  type PendingDraftFile,
  type RouteShellMode,
  type WriteDraftArtifactOptions,
} from "./novel-session-status-types"
import {
  cloneDecisionGates,
  extractDraftContent,
  isSameSessionBase,
  mergeEvidenceRefs,
  normalizeUserRequest,
  taskIdForConversation,
  type DeepChapterSessionInput,
} from "../kernel/novel-status-construction"
import type { NovelReviewResult } from "../review/review-adapter"

export function buildDraftArtifacts(
  input: DeepChapterSessionInput,
  sessionId: string,
  draftStatus: NovelDraftStatus,
  checkpoint: DeepChapterGenerationResumeCheckpoint | undefined,
  reviewResults: NovelReviewResult[],
  options: WriteDraftArtifactOptions,
  existing: NovelDraftArtifact | null,
  now: string,
  paths: { filePath: string; supersededPath: string },
): {
  filePath: string
  artifact: NovelDraftArtifact
  supersededPath: string | null
  supersededArtifact: NovelDraftArtifact | null
} {
  const draftId = input.conversationId
  const filePath = paths.filePath
  let supersededPath: string | null = null
  let supersededArtifact: NovelDraftArtifact | null = null
  // CORR-003 (odyssey) 语义与 writeDraftArtifact 一致：异 session / 无 session_id
  // 遗留草稿走 supersede 审计拷贝分支，same-session 复写不产生 superseded 文件。
  // ISS-20260709-008：这里是 missing-as-different 语义（undefined !== sessionId 为真），
  // 遗留草稿必须走 supersede 审计拷贝，不能静默覆盖。
  if (
    existing
    && !isSameSessionBase(existing, sessionId)
    && existing.draft_status !== "superseded"
  ) {
    supersededPath = paths.supersededPath
    supersededArtifact = {
      ...existing,
      draft_status: "superseded",
      updated_at: now,
      superseded_by: filePath,
    }
  }
  const content = options.finalContent?.trim() ? options.finalContent : extractDraftContent(checkpoint)
  // CORR-001 语义与 writeDraftArtifact 一致：same-session 复写保留 created_at。
  const createdAt = isSameSessionBase(existing, sessionId) && existing.draft_status !== "superseded"
    ? existing.created_at
    : now
  const artifact: NovelDraftArtifact = {
    draft_id: draftId,
    session_id: sessionId,
    conversation_id: input.conversationId,
    source_task_id: taskIdForConversation(input.conversationId),
    user_request: normalizeUserRequest(input.userRequest),
    chapter_number: checkpoint?.chapterNumber ?? input.resumeCheckpoint?.chapterNumber ?? input.chapterNumber,
    draft_status: draftStatus,
    checkpoint_stage: checkpoint?.stage,
    content,
    review_results: reviewResults,
    checkpoint,
    decision_gates: cloneDecisionGates(options.decisionGates ?? checkpoint?.decisionGates),
    created_at: createdAt,
    updated_at: now,
    accepted_at: options.acceptedAt,
    rejected_at: options.rejectedAt,
    formal_chapter_path: options.formalChapterPath,
    superseded_by: undefined,
    context_usage: options.contextUsage,
    ...(options.adoptionGate ? { adoption_gate: options.adoptionGate } : {}),
  }
  return { filePath, artifact, supersededPath, supersededArtifact }
}

export function verifySupersededDraft(
  parsed: unknown,
  draftId: string,
  filePath: string,
): boolean {
  const candidate = parsed as Partial<NovelDraftArtifact> | null
  return candidate?.draft_id === draftId
    && candidate?.draft_status === "superseded"
    && candidate?.superseded_by === filePath
}

export function verifyDraftArtifact(
  parsed: unknown,
  draftId: string,
  conversationId: string,
  sessionId: string,
  draftStatus: NovelDraftStatus,
  expectedContent: string,
  expectedGate: DraftAdoptionGate | undefined,
): boolean {
  const candidate = parsed as Partial<NovelDraftArtifact> | null
  const gateMatches = expectedGate === undefined
    ? candidate?.adoption_gate === undefined
    : candidate?.adoption_gate?.status === expectedGate.status
      && candidate?.adoption_gate?.bodySha256 === expectedGate.bodySha256
  return candidate?.draft_id === draftId
    && candidate?.conversation_id === conversationId
    && candidate?.session_id === sessionId
    && candidate?.draft_status === draftStatus
    && candidate?.content === expectedContent
    && gateMatches
}

export function buildDraftWriteFiles(
  input: DeepChapterSessionInput,
  sessionId: string,
  draftStatus: NovelDraftStatus,
  checkpoint: DeepChapterGenerationResumeCheckpoint | undefined,
  reviewResults: NovelReviewResult[],
  options: WriteDraftArtifactOptions,
  existing: NovelDraftArtifact | null,
  paths: { filePath: string; supersededPath: string },
  baseline?: DraftWriteBaseline,
): { filePath: string; files: PendingDraftFile[] } {
  const now = new Date().toISOString()
  const { filePath, artifact, supersededPath, supersededArtifact } = buildDraftArtifacts(
    input,
    sessionId,
    draftStatus,
    checkpoint,
    reviewResults,
    options,
    existing,
    now,
    paths,
  )
  const files: PendingDraftFile[] = []
  const draftId = input.conversationId
  if (supersededPath && supersededArtifact) {
    files.push({
      path: supersededPath,
      content: JSON.stringify(supersededArtifact, null, 2),
      label: "superseded 草稿文件",
      verify: (parsed) => verifySupersededDraft(parsed, draftId, filePath),
      expectedContent: null,
    })
  }
  const conversationId = input.conversationId
  files.push({
    path: filePath,
    content: JSON.stringify(artifact, null, 2),
    label: "草稿文件",
    verify: (parsed) =>
      verifyDraftArtifact(parsed, draftId, conversationId, sessionId, draftStatus, artifact.content, artifact.adoption_gate),
    expectedContent: baseline?.raw,
  })
  return { filePath, files }
}

/**
 * Pure field-construction helper backing `buildNextStatus` / `buildLifecycleStatus`.
 */
export function computeNextStatusFields(
  base: NovelSessionStatus,
  overrides: BuildLifecycleStatusOverrides,
): NovelSessionStatus {
  const currentTask: NovelSessionStatus["current_task"] =
    "current_task" in overrides && overrides.current_task
      ? { ...base.current_task, ...overrides.current_task }
      : base.current_task
  const draft: NovelSessionStatus["draft"] =
    "draft" in overrides && overrides.draft
      ? { ...base.draft, ...overrides.draft }
      : base.draft
  const decisionGates = "decision_gates" in overrides
    ? cloneDecisionGates(overrides.decision_gates)
    : base.decision_gates
  const resumeCheckpoint = "resume_checkpoint" in overrides
    ? overrides.resume_checkpoint
    : base.resume_checkpoint
  const evidenceRefs = "evidence_refs" in overrides
    ? (overrides.evidence_refs ?? base.evidence_refs)
    : base.evidence_refs
  const dimensionResults = "dimension_results" in overrides
    ? overrides.dimension_results
    : base.dimension_results
  const stageMetrics = "stage_metrics" in overrides
    ? overrides.stage_metrics
    : base.stage_metrics
  const llmCacheTelemetry = "llm_cache_telemetry" in overrides
    ? overrides.llm_cache_telemetry
    : base.llm_cache_telemetry
  const l9LiftReport = "l9_lift_report" in overrides
    ? overrides.l9_lift_report
    : base.l9_lift_report
  const reviewJob = "review_job" in overrides
    ? overrides.review_job
    : base.review_job
  const chaseDebt = "chase_debt" in overrides
    ? overrides.chase_debt
    : base.chase_debt
  const deAiBatch = "de_ai_batch" in overrides
    ? overrides.de_ai_batch
    : base.de_ai_batch
  const bookOptimization = "book_optimization" in overrides
    ? overrides.book_optimization
    : base.book_optimization
  const stepDigest = "step_digest" in overrides
    ? overrides.step_digest
    : base.step_digest
  const routeShellMode = "route_shell_mode" in overrides
    ? overrides.route_shell_mode
    : base.route_shell_mode
  const canonMigration = "canon_migration" in overrides
    ? overrides.canon_migration
    : base.canon_migration
  const antiAiMode = "anti_ai_mode" in overrides
    ? overrides.anti_ai_mode
    : base.anti_ai_mode
  const externalDraftRevisions = "external_draft_revisions" in overrides
    ? overrides.external_draft_revisions
    : base.external_draft_revisions
  const externalDraftStates = "external_draft_states" in overrides
    ? overrides.external_draft_states
    : base.external_draft_states
  const pendingRewrites = "pending_rewrites" in overrides
    ? overrides.pending_rewrites
    : base.pending_rewrites
  const reviewInterval = "review_interval" in overrides
    ? overrides.review_interval
    : base.review_interval
  const lastGlobalReviewChapter = "last_global_review_chapter" in overrides
    ? overrides.last_global_review_chapter
    : base.last_global_review_chapter
  const arcSettlementCompleted = "arc_settlement_completed" in overrides
    ? overrides.arc_settlement_completed
    : base.arc_settlement_completed
  const bookCompleted = "book_completed" in overrides
    ? overrides.book_completed
    : base.book_completed
  return {
    schema_version: base.schema_version,
    session_id: base.session_id,
    source: base.source,
    created_at: base.created_at,
    updated_at: overrides.updated_at,
    status: overrides.status,
    active_step_index:
      "active_step_index" in overrides && overrides.active_step_index !== undefined
        ? overrides.active_step_index
        : base.active_step_index,
    current_task: currentTask,
    draft,
    decision_gates: decisionGates,
    resume_checkpoint: resumeCheckpoint,
    evidence_refs: evidenceRefs,
    dimension_results: dimensionResults,
    stage_metrics: stageMetrics,
    ...(llmCacheTelemetry !== undefined ? { llm_cache_telemetry: llmCacheTelemetry } : {}),
    ...(l9LiftReport !== undefined ? { l9_lift_report: l9LiftReport } : {}),
    review_job: reviewJob,
    chase_debt: chaseDebt,
    de_ai_batch: deAiBatch,
    ...(bookOptimization !== undefined ? { book_optimization: bookOptimization } : {}),
    step_digest: stepDigest,
    route_shell_mode: routeShellMode,
    canon_migration: canonMigration,
    anti_ai_mode: antiAiMode,
    ...(externalDraftRevisions !== undefined ? { external_draft_revisions: externalDraftRevisions } : {}),
    ...(externalDraftStates !== undefined ? { external_draft_states: externalDraftStates } : {}),
    ...(pendingRewrites !== undefined ? { pending_rewrites: pendingRewrites } : {}),
    ...(reviewInterval !== undefined ? { review_interval: reviewInterval } : {}),
    ...(lastGlobalReviewChapter !== undefined ? { last_global_review_chapter: lastGlobalReviewChapter } : {}),
    ...(arcSettlementCompleted !== undefined ? { arc_settlement_completed: arcSettlementCompleted } : {}),
    ...(bookCompleted !== undefined ? { book_completed: bookCompleted } : {}),
  }
}

export function preparePersistPayload(
  sessionId: string,
  next: NovelSessionStatus,
  evidenceEntries?: string[],
): void {
  if (evidenceEntries && evidenceEntries.length > 0) {
    next.evidence_refs = mergeEvidenceRefs(...next.evidence_refs, ...evidenceEntries)
  }
  // Guard the truth-source identity: a caller passing a mismatched sessionId
  // would persist a next.status belonging to a different session, corrupting
  // the truth-source. Throw rather than silently write.
  if (next.session_id !== sessionId) {
    throw new Error(
      `persistCheckpointBase 真源身份不匹配：next.session_id=${next.session_id} 但传入 sessionId=${sessionId}`,
    )
  }
}

export function parseNovelDraftArtifact(raw: string): NovelDraftArtifact | null {
  try {
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, "")) as Partial<NovelDraftArtifact>
    if (
      typeof parsed?.draft_id !== "string"
      || typeof parsed?.conversation_id !== "string"
      || typeof parsed?.user_request !== "string"
      || typeof parsed?.draft_status !== "string"
      || typeof parsed?.content !== "string"
      || !Array.isArray(parsed?.review_results)
      || typeof parsed?.created_at !== "string"
      || typeof parsed?.updated_at !== "string"
      // PAT-G2 (odyssey generalize): validate draft_status enum membership, not
      // just typeof string.
      || !DRAFT_STATUSES.includes(parsed.draft_status as NovelDraftStatus)
    ) {
      return null
    }
    return {
      ...(parsed as NovelDraftArtifact),
      decision_gates: cloneDecisionGates(parsed.decision_gates),
    }
  } catch (err) {
    // ISS-20260709-025 PAT-IM2: 草稿 JSON 解析失败记诊断，控制流不变（仍返回 null 保持 loadDraftForWrite 契约）。
    logger.warn("Novel Session", "parse draft artifact JSON failed, degrade to null (non-fatal)", {
      error: toErrorMessage(err),
    })
    return null
  }
}

export function digestManagedDraftBody(chapterNumber: number, content: string): Promise<string> {
  return computeCheckpointDigest(JSON.stringify([chapterNumber, content]))
}

export async function createManagedAdoptionGate(
  chapterNumber: number | undefined,
  content: string,
  gates: DeepChapterDecisionGates | undefined,
  reviewed: boolean,
): Promise<DraftAdoptionGate> {
  const status = gates ? decideDraftAdoptionGate(gates, { reviewed }) : "unassessed"
  if (status !== "passed") return { status }
  if (chapterNumber === undefined || !Number.isSafeInteger(chapterNumber) || chapterNumber < 1 || !content.trim()) {
    return { status: "unassessed" }
  }
  return { status, bodySha256: await digestManagedDraftBody(chapterNumber, content) }
}

export async function getManagedDraftAdoptionGate(draft: NovelDraftArtifact): Promise<DraftGateStatus> {
  if (draft.draft_status === "pending") return "partial"
  const gate = draft.adoption_gate
  if (!gate) return "unassessed"
  if (gate.status !== "passed") {
    return ["partial", "manual_review", "blocked"].includes(gate.status) ? gate.status : "unassessed"
  }
  const checked = await createManagedAdoptionGate(draft.chapter_number, draft.content, draft.decision_gates, true)
  return checked.status === "passed" && gate.bodySha256 === checked.bodySha256 ? "passed" : "unassessed"
}

export function assertManagedDeepChapterDraft(
  draft: NovelDraftArtifact | null,
  conversationId: string,
  mode: DraftDecisionMode,
): NovelDraftArtifact {
  if (!draft || draft.draft_id !== conversationId || draft.conversation_id !== conversationId || !draft.session_id) {
    throw new Error("No managed deep chapter draft found for this conversation.")
  }

  // CORR-007 (odyssey): reject accepts both "ready" and "pending". Accept requires "ready".
  const allowedStatuses: NovelDraftStatus[] = mode === "accept" ? ["ready"] : ["ready", "pending"]
  if (!allowedStatuses.includes(draft.draft_status)) {
    throw new Error(`Deep chapter draft is not eligible for ${mode} in status ${draft.draft_status}.`)
  }

  return draft
}

// 与 src/lib/novel/book-optimization/types.ts 保持一致（避免循环依赖，由单测锁定边界一致性）
const BOOK_OPTIMIZATION_MAX_CHAPTERS_HARD_CAP = 60
const BOOK_OPTIMIZATION_MAX_RETRIES_MIN = 1
const BOOK_OPTIMIZATION_MAX_RETRIES_HARD_CAP = 3
const BOOK_OPTIMIZATION_CONCURRENCY_MIN = 1
const BOOK_OPTIMIZATION_CONCURRENCY_MAX = 3
const BOOK_OPTIMIZATION_MIN_GAIN_MIN = 0
const BOOK_OPTIMIZATION_MIN_GAIN_MAX = 2
const BOOK_OPTIMIZATION_TARGET_MEDIAN_MIN = 6.0
const BOOK_OPTIMIZATION_TARGET_MEDIAN_MAX = 9.5
const BOOK_OPTIMIZATION_MIN_DIM_MIN = 5.0
const BOOK_OPTIMIZATION_MIN_DIM_MAX = 9.5
const BOOK_OPTIMIZATION_SLOP_PENALTY_MIN = 0
const BOOK_OPTIMIZATION_SLOP_PENALTY_MAX = 10
const BOOK_OPTIMIZATION_EXTRA_INSTRUCTION_MAX_LENGTH = 1200

const bookOptimizationPolicyLoadSchema = z
  .object({
    preset: z.enum(["legacy_polish", "serial_threshold_repair", "custom"]),
    scope: z.enum(["all", "range", "flagged", "selected"]),
    startChapter: z.number().int().positive().optional(),
    endChapter: z.number().int().positive().optional(),
    selectedChapters: z.array(z.number().int().positive()).optional(),
    p0: z
      .object({
        requireZeroErrors: z.literal(true),
        factLockMode: z.enum(["strict", "consistency_repair"]),
      })
      .passthrough(),
    p1: z
      .object({
        mode: z.enum(["off", "warn", "block"]),
        maxSlopPenalty: z
          .number()
          .finite()
          .min(BOOK_OPTIMIZATION_SLOP_PENALTY_MIN)
          .max(BOOK_OPTIMIZATION_SLOP_PENALTY_MAX)
          .optional(),
        useDeAiSkill: z.boolean(),
      })
      .passthrough(),
    p2: z
      .object({
        enabled: z.boolean(),
        targetMedianScore: z
          .number()
          .finite()
          .min(BOOK_OPTIMIZATION_TARGET_MEDIAN_MIN)
          .max(BOOK_OPTIMIZATION_TARGET_MEDIAN_MAX),
        minDimensionScore: z
          .number()
          .finite()
          .min(BOOK_OPTIMIZATION_MIN_DIM_MIN)
          .max(BOOK_OPTIMIZATION_MIN_DIM_MAX),
        dimensionFloors: z
          .record(
            z.string(),
            z
              .number()
              .finite()
              .min(BOOK_OPTIMIZATION_MIN_DIM_MIN)
              .max(BOOK_OPTIMIZATION_MIN_DIM_MAX)
              .optional(),
          )
          .optional(),
      })
      .passthrough(),
    maxRetriesPerChapter: z
      .number()
      .int()
      .min(BOOK_OPTIMIZATION_MAX_RETRIES_MIN)
      .max(BOOK_OPTIMIZATION_MAX_RETRIES_HARD_CAP),
    minGain: z
      .number()
      .finite()
      .min(BOOK_OPTIMIZATION_MIN_GAIN_MIN)
      .max(BOOK_OPTIMIZATION_MIN_GAIN_MAX),
    maxChaptersPerRun: z.number().int().min(1).max(BOOK_OPTIMIZATION_MAX_CHAPTERS_HARD_CAP),
    executionOrder: z.enum(["serial", "concurrent"]),
    concurrency: z
      .number()
      .int()
      .min(BOOK_OPTIMIZATION_CONCURRENCY_MIN)
      .max(BOOK_OPTIMIZATION_CONCURRENCY_MAX),
    onGateFailure: z.enum(["mark_manual_review", "pause_batch"]),
    ingestAfterAccept: z.boolean(),
    extraInstruction: z.string().max(BOOK_OPTIMIZATION_EXTRA_INSTRUCTION_MAX_LENGTH).optional(),
  })
  .passthrough()
  .superRefine((policy, ctx) => {
    if (policy.p0.factLockMode === "consistency_repair" && policy.executionOrder !== "serial") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["executionOrder"],
        message: "consistency_repair requires serial executionOrder",
      })
    }
    if (
      (policy.p0.factLockMode === "consistency_repair" || policy.executionOrder === "serial") &&
      policy.concurrency !== 1
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["concurrency"],
        message: "serial or consistency_repair mode requires concurrency === 1",
      })
    }
    if (policy.p2.minDimensionScore > policy.p2.targetMedianScore) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["p2", "minDimensionScore"],
        message: "minDimensionScore cannot exceed targetMedianScore",
      })
    }
  })

const bookOptimizationChapterStateLoadSchema = z
  .object({
    status: z.enum(BOOK_OPTIMIZATION_CHAPTER_STATUSES),
    attempts: z.number().int().nonnegative(),
    retriesUsed: z.number().int().nonnegative(),
    before: bookOptimizationGateSnapshotSchema.optional(),
    after: bookOptimizationGateSnapshotSchema.optional(),
    draftPath: z.string().optional(),
    lastError: z.string().optional(),
    degradedRollbackCount: z.number().int().nonnegative().optional(),
    preserveMissing: z.array(z.string()).optional(),
    ingestStatus: z.enum(BOOK_OPTIMIZATION_INGEST_STATUSES).optional(),
    ingestMessage: z.string().optional(),
    updatedAt: z.string().optional(),
  })
  .passthrough()

const deAiBatchChapterKeyRegex = /^(?:[1-9]\d{0,4}|100000)$/

const deAiChapterStateLoadSchema = z
  .object({
    status: z.enum(DE_AI_CHAPTER_STATUSES),
    attempts: z.number().int().nonnegative(),
    lastError: z.string().optional(),
    dualPassScore: z.number().finite().optional(),
    draftPath: z.string().optional(),
    selfCheckSummary: z.string().optional(),
    preserveMissing: z.array(z.string()).optional(),
    updatedAt: z.string().optional(),
  })
  .passthrough()

const deAiEchoSignatureLoadSchema = z
  .object({
    paragraphBuckets: z.array(z.number().finite()),
    sentenceLengthHash: z.number().finite(),
    transitionDensityBucket: z.number().finite(),
    length: z.number().finite().nonnegative(),
    ngramHashes: z.array(z.number().finite()),
  })
  .passthrough()

const deAiBatchStateLoadSchema = z
  .object({
    schemaVersion: z.literal(DE_AI_BATCH_SCHEMA),
    batchId: z.string().min(1),
    phase: z.enum(DE_AI_BATCH_PHASES),
    concurrency: z
      .number()
      .int()
      .min(DE_AI_BATCH_MIN_CONCURRENCY)
      .max(DE_AI_BATCH_MAX_CONCURRENCY),
    genre: z.string().optional(),
    startedAt: z.string().optional(),
    updatedAt: z.string(),
    queue: z
      .array(
        z
          .number()
          .int()
          .min(DE_AI_BATCH_MIN_CHAPTER_NUMBER)
          .max(DE_AI_BATCH_MAX_CHAPTER_NUMBER),
      )
      .max(DE_AI_BATCH_MAX_QUEUE_LENGTH),
    perChapter: z.record(z.string().regex(deAiBatchChapterKeyRegex), deAiChapterStateLoadSchema),
    echoSignatures: z
      .record(z.string().regex(deAiBatchChapterKeyRegex), deAiEchoSignatureLoadSchema)
      .optional(),
  })
  .passthrough()

const bookOptimizationStateLoadSchema = z
  .object({
    schemaVersion: z.literal(BOOK_OPTIMIZATION_SCHEMA_LITERAL),
    batchId: z.string().min(1),
    phase: z.enum(BOOK_OPTIMIZATION_PHASES),
    policy: bookOptimizationPolicyLoadSchema,
    startedAt: z.string().optional(),
    updatedAt: z.string(),
    queue: z.array(z.number().int().positive()).max(BOOK_OPTIMIZATION_MAX_CHAPTERS_HARD_CAP),
    perChapter: z.record(z.string().regex(/^[1-9]\d*$/), bookOptimizationChapterStateLoadSchema),
  })
  .passthrough()

const novelSessionStatusLoadSchema = z
  .object({
    schema_version: z.literal("1"),
    session_id: z.string(),
    created_at: z.string(),
    updated_at: z.string(),
    status: z.enum(SESSION_STATUS_ENUM),
    active_step_index: z.number().nullable(),
    current_task: z
      .object({
        conversation_id: z.string(),
        user_request: z.string(),
        status: z.enum(SESSION_STATUS_ENUM),
      })
      .passthrough(),
    draft: z
      .object({
        draft_id: z.string(),
        file_path: z.string(),
        draft_status: z.enum(DRAFT_STATUS_ENUM),
      })
      .passthrough(),
    step_digest: z.string().optional(),
    route_shell_mode: z
      .union([z.literal("legacy"), z.literal("route"), z.string()])
      .optional(),
    canon_migration: z
      .union([z.literal("legacy"), z.literal("dual"), z.literal("shadow"), z.string()])
      .optional(),
    anti_ai_mode: z
      .union([z.literal("off"), z.literal("warn"), z.literal("block"), z.string()])
      .optional(),
    draft_auto_arm: DRAFT_AUTO_ARM_SCHEMA.optional(),
    external_draft_revisions: z.record(z.string(), z.number().int().nonnegative()).optional(),
    external_draft_states: z
      .record(
        z.string(),
        z
          .object({
            draft_id: z.string(),
            file_path: z.string(),
            draft_status: z.enum(DRAFT_STATUS_ENUM),
            updated_at: z.string(),
          })
          .passthrough(),
      )
      .optional(),
    pending_rewrites: z.array(z.number().int().positive()).optional(),
    review_interval: z.number().int().nonnegative().optional(),
    last_global_review_chapter: z.number().int().nonnegative().optional(),
    arc_settlement_completed: z
      .record(
        z.string(),
        z
          .object({
            arc_review: z.boolean().optional(),
            arc_summary: z.boolean().optional(),
            volume_summary: z.boolean().optional(),
            updated_at: z.string().optional(),
          })
          .passthrough(),
      )
      .optional(),
    llm_cache_telemetry: z
      .object({
        requests: z.number().finite().nonnegative().optional(),
        hits: z.number().finite().nonnegative().optional(),
        misses: z.number().finite().nonnegative().optional(),
        hitRatePct: z.number().finite().nonnegative().optional(),
        inputTokens: z.number().finite().nonnegative().optional(),
        cachedInputTokens: z.number().finite().nonnegative().optional(),
        savedTokens: z.number().finite().nonnegative().optional(),
        savedInputPct: z.number().finite().nonnegative().optional(),
        totalRequests: z.number().finite().nonnegative().optional(),
        outputTokens: z.number().finite().nonnegative().optional(),
        cacheWriteTokens: z.number().finite().nonnegative().optional(),
        totalTokens: z.number().finite().nonnegative().optional(),
        recordedAt: z.string().optional(),
      })
      .passthrough()
      .optional(),
    l9_lift_report: z
      .object({
        enabled: z.boolean(),
        mode: z.enum(["auto_lift", "legacy_single_pass"]),
        targetOverall: z.number().finite(),
        maxRounds: z.number().finite().nonnegative(),
        roundsExecuted: z.number().finite().nonnegative(),
        acceptedRounds: z.number().finite().nonnegative(),
        rolledBackRounds: z.number().finite().nonnegative(),
        targetMet: z.boolean(),
        stoppedReason: z.string(),
        productHardGate: z.literal(false),
      })
      .passthrough()
      .optional(),
    de_ai_batch: deAiBatchStateLoadSchema.optional(),
    book_optimization: bookOptimizationStateLoadSchema.optional(),
    book_completed: z.boolean().optional(),
  })
  .passthrough()

/**
 * T09: zod passthrough 加载边界护栏（validateAndBackfill）。
 */
export function validateAndBackfillNovelSessionStatus(raw: unknown): NovelSessionStatus | null {
  const parsed = novelSessionStatusLoadSchema.safeParse(raw)
  if (!parsed.success) return null
  const data = parsed.data as Record<string, unknown>
  return {
    ...data,
    step_digest: data.step_digest as string | undefined,
    route_shell_mode: data.route_shell_mode as RouteShellMode | undefined,
    canon_migration: data.canon_migration as CanonMigrationMode | undefined,
    anti_ai_mode: data.anti_ai_mode as AntiAiMode | undefined,
    decision_gates: cloneDecisionGates(
      data.decision_gates as Partial<DeepChapterDecisionGates> | undefined,
    ),
  } as NovelSessionStatus
}

const CURRENT_NOVEL_SESSION_SCHEMA_VERSION = "1" as const

export type NovelSessionStatusMigrationResult =
  | { status: "ok"; data: Partial<NovelSessionStatus>; migratedFrom?: string }
  | { status: "unsupported_version"; foundVersion: string; supportedVersion: typeof CURRENT_NOVEL_SESSION_SCHEMA_VERSION }
  | { status: "invalid" }

/**
 * status.json schema 演进迁移入口：
 * - schema_version === "1" 直接放行；
 * - 历史无版本或 "0" / 0 / 1 规范化迁移至 "1"（可向前演进）；
 * - 更高/未知版本号返回 `unsupported_version`，调用方不得将其当作损坏文件覆写。
 */
export function migrateNovelSessionStatus(raw: unknown): NovelSessionStatusMigrationResult {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { status: "invalid" }
  }
  const record = raw as Record<string, unknown>
  const version = record.schema_version
  if (version === CURRENT_NOVEL_SESSION_SCHEMA_VERSION) {
    return { status: "ok", data: record as Partial<NovelSessionStatus> }
  }
  if (version === undefined || version === "0" || version === 0 || version === 1) {
    return {
      status: "ok",
      data: {
        ...record,
        schema_version: CURRENT_NOVEL_SESSION_SCHEMA_VERSION,
      } as Partial<NovelSessionStatus>,
      migratedFrom: version === undefined ? "unversioned" : String(version),
    }
  }
  if (typeof version === "string" || typeof version === "number") {
    return {
      status: "unsupported_version",
      foundVersion: String(version),
      supportedVersion: CURRENT_NOVEL_SESSION_SCHEMA_VERSION,
    }
  }
  return { status: "invalid" }
}

/**
 * CORR-008 / PAT-G2: 校验解析后的 status.json 必填字段与枚举合法性（先经 schema 迁移）。
 */
export function validateLoadedStatusStructure(parsed: Partial<NovelSessionStatus>): NovelSessionStatus | null {
  const migrated = migrateNovelSessionStatus(parsed)
  if (migrated.status !== "ok") return null
  const normalized = migrated.data
  if (
    normalized?.schema_version !== CURRENT_NOVEL_SESSION_SCHEMA_VERSION
    || typeof normalized.session_id !== "string"
    || typeof normalized.created_at !== "string"
    || typeof normalized.updated_at !== "string"
    || typeof normalized.current_task?.conversation_id !== "string"
    || typeof normalized.current_task?.user_request !== "string"
    || typeof normalized.draft?.draft_id !== "string"
    || typeof normalized.draft?.file_path !== "string"
    || !SESSION_LIFECYCLE_STATUSES.includes(normalized.status as NovelSessionLifecycleStatus)
    || !DRAFT_STATUSES.includes(normalized.draft?.draft_status as NovelDraftStatus)
    || !SESSION_LIFECYCLE_STATUSES.includes(normalized.current_task?.status as NovelSessionLifecycleStatus)
    || (normalized.active_step_index !== null && typeof normalized.active_step_index !== "number")
  ) {
    return null
  }
  return validateAndBackfillNovelSessionStatus(normalized)
}

/**
 * #7（2026-10-28）：status.json 缺失判定（含 Windows Rust read_file 的 os error 2 与中文 locale）。
 */
export function isStatusFileMissingError(err: unknown): boolean {
  return /ENOENT|not found|no such file|does not exist|os error 2|系统找不到/i.test(toErrorMessage(err))
}

export async function verifyJsonReadback(
  path: string,
  label: string,
  verify: (parsed: unknown) => boolean,
  readText: (targetPath: string) => Promise<string>,
): Promise<void> {
  let raw: string
  try {
    raw = await readText(path)
  } catch (error) {
    throw new Error(`${label} 写入后回读失败（${path}）：${toErrorMessage(error)}`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new Error(`${label} 写入后回读不是有效 JSON（${path}）：${toErrorMessage(error)}`)
  }
  if (!verify(parsed)) {
    throw new Error(`${label} 写入回读校验失败（${path}）`)
  }
}

export function preverifyBatchFiles(files: PendingDraftFile[]): void {
  for (const f of files) {
    if (!f.verify(JSON.parse(f.content))) {
      throw new Error(`${f.label} 写入前校验失败（${f.path}）`)
    }
  }
}

export async function buildDraftAdoptionGateReviewUpdate(input: {
  current: NovelDraftArtifact
  reviewed: NovelDraftArtifact
  chapterNumber: number
  decisionGates: DeepChapterDecisionGates
  reviewResults: NovelReviewResult[]
  finalConsistencyReviewed: boolean
}): Promise<{ raw: string; gateStatus: DraftGateStatus }> {
  const { current, reviewed, chapterNumber } = input
  if (current.session_id !== reviewed.session_id || current.content !== reviewed.content
    || current.updated_at !== reviewed.updated_at || current.chapter_number !== reviewed.chapter_number
    || current.checkpoint?.chapterNumber !== reviewed.checkpoint?.chapterNumber
    || current.adoption_gate?.status !== reviewed.adoption_gate?.status
    || current.adoption_gate?.bodySha256 !== reviewed.adoption_gate?.bodySha256
    || (current.chapter_number !== undefined && current.chapter_number !== chapterNumber)
    || (current.checkpoint?.chapterNumber !== undefined && current.checkpoint.chapterNumber !== chapterNumber)) {
    throw new Error("Draft changed during review; run the checks again")
  }
  const adoptionGate = await createManagedAdoptionGate(chapterNumber, current.content, input.decisionGates, input.finalConsistencyReviewed)
  const next = {
    ...current,
    chapter_number: chapterNumber,
    review_results: input.reviewResults,
    decision_gates: input.decisionGates,
    adoption_gate: adoptionGate,
    updated_at: new Date().toISOString(),
  }
  return { raw: JSON.stringify(next, null, 2), gateStatus: adoptionGate.status }
}
