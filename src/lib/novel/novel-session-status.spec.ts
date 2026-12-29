import { beforeEach, describe, expect, it, vi } from "vitest"
import { logger } from "@/lib/utils"
import { buildDecisionGates } from "./chapter/deep-chapter-decision-gates"
import { cloneDecisionGates } from "./kernel/novel-status-construction"
import type { DeepChapterDecisionGates, DeepChapterGenerationResumeCheckpoint } from "./chapter/deep-chapter-generation"
import type { DimensionReviewResult, SixReviewDimensionKey } from "./review/dimension-review-adapter"
import type { NovelReviewResult } from "./review/review-adapter"

const fsState = vi.hoisted(() => {
  const fileMap = new Map<string, string>()
  const createdDirs = new Set<string>()
  return {
    fileMap,
    createdDirs,
    createDirectory: vi.fn<typeof import("@/commands/fs").createDirectory>(async (path) => {
      createdDirs.add(path)
    }),
    readFile: vi.fn<typeof import("@/commands/fs").readFile>(async (path) => {
      const content = fileMap.get(path)
      if (content === undefined) {
        throw new Error(`ENOENT: ${path}`)
      }
      return content
    }),
    writeFileAtomic: vi.fn<typeof import("@/commands/fs").writeFileAtomic>(async (path, content) => {
      fileMap.set(path, content)
    }),
    writeFilesAtomic: vi.fn<typeof import("@/commands/fs").writeFilesAtomic>(async (files: Array<[string, string]>) => {
      for (const [path, content] of files) {
        fileMap.set(path, content)
      }
    }),
    listDirectory: vi.fn<typeof import("@/commands/fs").listDirectory>(async (dir) => {
      const prefix = dir.endsWith("/") ? dir : `${dir}/`
      const out: Array<{ name: string; path: string; is_dir: boolean }> = []
      for (const p of fileMap.keys()) {
        if (p.startsWith(prefix)) {
          const rest = p.slice(prefix.length)
          if (!rest.includes("/")) {
            out.push({ name: rest, path: p, is_dir: false })
          }
        }
      }
      return out
    }),
    deleteFile: vi.fn<typeof import("@/commands/fs").deleteFile>(async (path) => {
      fileMap.delete(path)
    }),
  }
})

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
      createDirectory: fsState.createDirectory,
      readFile: fsState.readFile,
      writeFileAtomic: fsState.writeFileAtomic,
      writeFilesAtomic: fsState.writeFilesAtomic,
      listDirectory: fsState.listDirectory,
      deleteFile: fsState.deleteFile,
  }
})

const tauriEventMocks = vi.hoisted(() => ({
  isTauri: vi.fn(() => false),
  listen: vi.fn<typeof import("@tauri-apps/api/event").listen>(async () => () => {}),
}))

vi.mock("@/lib/platform", () => ({
  isTauri: () => tauriEventMocks.isTauri(),
}))

vi.mock("@tauri-apps/api/event", () => ({
  listen: (...args: Parameters<typeof import("@tauri-apps/api/event").listen>) =>
    tauriEventMocks.listen(...args),
}))

import {
  acceptDeepChapterDraft,
  appendStageMetric,
  blockDeepChapterSession,
  buildNextStatus,
  completeDeepChapterSession,
  createNovelSessionId,
  getManagedDraftAdoptionGate,
  loadNovelDraftArtifact,
  loadNovelSessionStatus,
  markSessionInterrupted,
  migrateNovelSessionStatus,
  novelDraftArtifactPath,
  novelSessionStatusPath,
  pauseDeepChapterSession,
  persistCheckpointBase,
  persistDeepChapterCheckpoint,
  recordManagedDraftAdoptionGate,
  registerManagedCampaignDraft,
  rejectDeepChapterDraft,
  requireManagedDeepChapterDraft,
  resolveInterruptedSessionResumeCheckpoint,
  resolveStatusResumeCheckpoint,
  saveNovelSessionStatus,
  startDeepChapterSession,
  subscribeStatusJson,
  updateNovelSessionStatus,
  computeChaseDebtState,
  accrueChaseDebtInterest,
  updateChaseDebtStatus,
  createChaseDebtFromHook,
  accrueAllChaseDebtInterest,
  validateAndBackfillNovelSessionStatus,
  type NovelSessionStatus,
  type ChaseDebt,
  type ChaseDebtEvent,
  type StageMetricEntry,
} from "./novel-session-status"
import type { LlmSessionCacheTelemetry } from "@/lib/llm-request-trace"
import {
  acceptFindingRewriteDraft,
  markExternalDraftAcceptedInStatus,
  recordArcSettlement,
  rejectFindingRewriteDraft,
  setCanonMigrationMode,
  syncExternalDraftToSessionStatus,
  writeFindingRewriteDraft,
} from "./novel-session-status"
import { computeCheckpointDigest } from "./pipeline/checkpoint-digest"

const formalDoc = (chapterNumber: number, content: string) =>
  `---
type: chapter
chapter_number: ${chapterNumber}
chapter_status: final
---
${content}`
const noopVerifiedWriter = () => vi.fn(async () => async () => {})
const passedAdoptionGate = async (chapterNumber: number, content: string) => ({
  status: "passed" as const,
  bodySha256: await computeCheckpointDigest(JSON.stringify([chapterNumber, content])),
})

function readJson(path: string): Record<string, unknown> {
  const raw = fsState.fileMap.get(path)
  if (!raw) {
    throw new Error(`Missing file: ${path}`)
  }
  return JSON.parse(raw) as Record<string, unknown>
}

const projectPath = "E:\\Novel"
const normalizedProjectPath = "E:/Novel"
const statusPath = novelSessionStatusPath(projectPath)
const draftPath = novelDraftArtifactPath(projectPath, "conv-1")

const reviewResults: NovelReviewResult[] = [
  {
    severity: "error",
    type: "consistency",
    message: "character knows forbidden fact",
    evidence: "paragraph 3",
    relatedMemory: "protagonist should not know the truth yet",
    suggestion: "remove the leaked fact",
  },
]

describe("novel-session-status", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    fsState.fileMap.clear()
    fsState.createdDirs.clear()
  })

  it("formats deterministic ids and normalized artifact paths", () => {
    expect(createNovelSessionId(new Date("2026-06-27T01:02:03.000Z"))).toBe("novel-20260627-010203")
    expect(statusPath).toBe(`${normalizedProjectPath}/.novel/status.json`)
    expect(draftPath).toBe(`${normalizedProjectPath}/.novel/drafts/conv-1.json`)
  })

  it("starts a running deep chapter session and writes status.json", async () => {
    const status = await startDeepChapterSession({
      projectPath,
      conversationId: "conv-1",
      userRequest: "  generate chapter 3  ",
      chapterNumber: 3,
    })

    expect(status.session_id).toMatch(/^novel-\d{8}-\d{6}$/)
    expect(status.status).toBe("running")
    expect(status.active_step_index).toBe(1)
    expect(status.current_task.user_request).toBe("generate chapter 3")
    expect(status.current_task.chapter_number).toBe(3)
    expect(fsState.createdDirs).toEqual(new Set([
      `${normalizedProjectPath}/.novel`,
      `${normalizedProjectPath}/.novel/drafts`,
    ]))

    const saved = readJson(statusPath)
    expect(saved.status).toBe("running")
    expect(saved.active_step_index).toBe(1)
    expect((saved.current_task as Record<string, unknown>).conversation_id).toBe("conv-1")
    expect((saved.current_task as Record<string, unknown>).user_request).toBe("generate chapter 3")
    expect(fsState.fileMap.has(draftPath)).toBe(false)
    expect(fsState.writeFilesAtomic).toHaveBeenCalledWith(
      [[statusPath, expect.stringContaining('"conversation_id": "conv-1"')]],
      [null],
    )
  })

  it("persists checkpoints into pending draft artifacts and evidence refs", async () => {
    const session = await startDeepChapterSession({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
    })
    const checkpoint: DeepChapterGenerationResumeCheckpoint = {
      version: 1,
      originalRequest: "generate chapter 3",
      chapterNumber: 3,
      stage: "after_draft",
      taskBrief: "task brief",
      draftContent: "draft body",
    }

    const status = await persistDeepChapterCheckpoint({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
      sessionId: session.session_id,
      checkpoint,
    })

    expect(status.status).toBe("running")
    expect(status.active_step_index).toBe(2)
    expect(status.resume_checkpoint?.stage).toBe("after_draft")
    expect(status.evidence_refs).toEqual([draftPath])

    const draft = readJson(draftPath)
    expect(draft.draft_status).toBe("pending")
    expect(draft.content).toBe("draft body")
    expect(draft.review_results).toEqual([])
    expect((draft.checkpoint as Record<string, unknown>).stage).toBe("after_draft")

    const reloaded = await loadNovelSessionStatus(projectPath)
    expect(reloaded?.resume_checkpoint?.stage).toBe("after_draft")
    expect(reloaded?.draft.file_path).toBe(draftPath)
  })

  it("derives the authoritative resume stage from active_step_index before using checkpoint metadata", () => {
    const checkpoint: DeepChapterGenerationResumeCheckpoint = {
      version: 1,
      originalRequest: "generate chapter 3",
      chapterNumber: 3,
      stage: "after_draft",
      taskBrief: "task brief",
      draftContent: "draft body",
      reviewResults,
    }
    const resolved = resolveStatusResumeCheckpoint({
      schema_version: "1",
      session_id: "novel-20260628-010203",
      source: "deep_chapter_generation",
      created_at: "2026-06-28T01:02:03.000Z",
      updated_at: "2026-06-28T01:05:03.000Z",
      status: "paused",
      active_step_index: 3,
      current_task: {
        task_id: "tsk-conv-1",
        conversation_id: "conv-1",
        user_request: "generate chapter 3",
        chapter_number: 3,
        checkpoint_stage: "after_review",
        status: "paused",
      },
      draft: {
        draft_id: "conv-1",
        file_path: draftPath,
        draft_status: "pending",
        checkpoint_stage: "after_draft",
        updated_at: "2026-06-28T01:05:03.000Z",
      },
      decision_gates: {
        consistency: { status: "pending", verdict: "pending", findings: [], repair_suggestions: [], retry_count: 0 },
        anti_ai: { status: "pending", verdict: "pending", findings: [], repair_suggestions: [], retry_count: 0 },
        quality: { status: "pending", verdict: "pending", findings: [], repair_suggestions: [], retry_count: 0 },
        overall: "pending",
      },
      resume_checkpoint: checkpoint,
      evidence_refs: [draftPath],
    }, "conv-1")

    expect(resolved?.stage).toBe("after_review")
    expect(resolved?.chapterNumber).toBe(3)
  })

  it("only auto-resumes ordinary send flow for the same running conversation and request", () => {
    const checkpoint: DeepChapterGenerationResumeCheckpoint = {
      version: 1,
      originalRequest: "generate chapter 3",
      chapterNumber: 3,
      stage: "after_draft",
      taskBrief: "task brief",
      draftContent: "draft body",
      reviewResults,
    }
    const resumableStatus: NovelSessionStatus = {
      schema_version: "1",
      session_id: "novel-20260628-010203",
      source: "deep_chapter_generation",
      created_at: "2026-06-28T01:02:03.000Z",
      updated_at: "2026-06-28T01:05:03.000Z",
      status: "running",
      active_step_index: 3,
      current_task: {
        task_id: "tsk-conv-1",
        conversation_id: "conv-1",
        user_request: "generate chapter 3",
        chapter_number: 3,
        checkpoint_stage: "after_review",
        status: "running",
      },
      draft: {
        draft_id: "conv-1",
        file_path: draftPath,
        draft_status: "pending",
        checkpoint_stage: "after_draft",
        updated_at: "2026-06-28T01:05:03.000Z",
      },
      decision_gates: {
        consistency: { status: "pending", verdict: "pending", findings: [], repair_suggestions: [], retry_count: 0 },
        anti_ai: { status: "pending", verdict: "pending", findings: [], repair_suggestions: [], retry_count: 0 },
        quality: { status: "pending", verdict: "pending", findings: [], repair_suggestions: [], retry_count: 0 },
        overall: "pending",
      },
      resume_checkpoint: checkpoint,
      evidence_refs: [draftPath],
    }

    expect(resolveInterruptedSessionResumeCheckpoint(resumableStatus, {
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
    })?.stage).toBe("after_review")

    expect(resolveInterruptedSessionResumeCheckpoint(resumableStatus, {
      conversationId: "conv-2",
      userRequest: "generate chapter 3",
    })).toBeUndefined()

    expect(resolveInterruptedSessionResumeCheckpoint({
      ...resumableStatus,
      status: "paused",
      current_task: {
        ...resumableStatus.current_task,
        status: "paused",
      },
    }, {
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
    })).toBeUndefined()

    expect(resolveInterruptedSessionResumeCheckpoint(resumableStatus, {
      conversationId: "conv-1",
      userRequest: "generate chapter 4",
    })).toBeUndefined()
  })

  it("marks completed sessions as ready drafts with final content", async () => {
    const session = await startDeepChapterSession({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
    })
    const checkpoint: DeepChapterGenerationResumeCheckpoint = {
      version: 1,
      originalRequest: "generate chapter 3",
      chapterNumber: 3,
      stage: "after_revision",
      taskBrief: "task brief",
      draftContent: "draft body",
      reviewResults,
      currentContent: "revised body",
    }

    const status = await completeDeepChapterSession({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
      sessionId: session.session_id,
      checkpoint,
      finalContent: "final chapter body",
      reviewResults,
      // Wave 5 (v2.5.0): 上下文用量快照 additive 落盘
      contextUsage: {
        memoryChars: 100,
        retrievalChars: 5000,
        graphChars: 2000,
        bodyChars: 50000,
        otherChars: 25000,
        maxCtx: 100000,
      },
    })

    expect(status.status).toBe("completed")
    expect(status.active_step_index).toBe(5)
    expect(status.current_task.checkpoint_stage).toBe("completed")
    expect(status.draft.draft_status).toBe("ready")

    const draft = readJson(draftPath)
    expect(draft.draft_status).toBe("ready")
    expect(draft.content).toBe("final chapter body")
    expect(draft.review_results).toEqual(reviewResults)
    // context_usage additive round-trip
    expect(draft.context_usage).toEqual({
      memoryChars: 100,
      retrievalChars: 5000,
      graphChars: 2000,
      bodyChars: 50000,
      otherChars: 25000,
      maxCtx: 100000,
    })

    const savedStatus = readJson(statusPath)
    expect(savedStatus.status).toBe("completed")
    expect((savedStatus.current_task as Record<string, unknown>).status).toBe("completed")
  })

  it("缺省 contextUsage → 草稿不落 context_usage 字段（additive 降级）", async () => {
    const session = await startDeepChapterSession({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
    })
    const checkpoint: DeepChapterGenerationResumeCheckpoint = {
      version: 1,
      originalRequest: "generate chapter 3",
      chapterNumber: 3,
      stage: "after_revision",
      taskBrief: "task brief",
      draftContent: "draft body",
      reviewResults,
      currentContent: "revised body",
    }
    await completeDeepChapterSession({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
      sessionId: session.session_id,
      checkpoint,
      finalContent: "final chapter body",
      reviewResults,
    })
    const draft = readJson(draftPath)
    expect(draft.context_usage).toBeUndefined()
  })

  it("accepts ready drafts and records the formal chapter path", async () => {
    const session = await startDeepChapterSession({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
    })
    const checkpoint: DeepChapterGenerationResumeCheckpoint = {
      version: 1,
      originalRequest: "generate chapter 3",
      chapterNumber: 3,
      stage: "after_revision",
      taskBrief: "task brief",
      draftContent: "draft body",
      reviewResults,
      currentContent: "revised body",
    }

    await completeDeepChapterSession({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
      sessionId: session.session_id,
      checkpoint,
      finalContent: "final chapter body",
      reviewResults,
      decisionGates: buildDecisionGates([], 0),
      finalConsistencyReviewed: true,
    })

    const status = await acceptDeepChapterDraft({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
      sessionId: session.session_id,
      formalChapterPath: `${normalizedProjectPath}/wiki/chapters/chapter-003.md`,
      finalChapterContent: formalDoc(3, "final chapter body"),
      writeVerifiedChapter: noopVerifiedWriter(),
    })

    expect(status.draft.draft_status).toBe("accepted")
    expect(status.draft.formal_chapter_path).toBe(`${normalizedProjectPath}/wiki/chapters/chapter-003.md`)
    expect(status.draft.accepted_at).toMatch(/^\d{4}-\d{2}-\d{2}T/)

    const draft = readJson(draftPath)
    expect(draft.draft_status).toBe("accepted")
    expect(draft.formal_chapter_path).toBe(`${normalizedProjectPath}/wiki/chapters/chapter-003.md`)
    expect(typeof draft.accepted_at).toBe("string")
  })

  it("B2 接线门：accept 触发 commit-discipline 单章闭环断言（合规放行）", async () => {
    // 前置条件（单章闭环合规）：chapterIds 长度=1、正文记忆成对（formalChapterPath 成对）。
    // 验收：合规 accept 放行（不断言拒绝错误），且断言路径存在于代码（见 acceptDeepChapterDraftWithinLock 的 checkCommitDiscipline）。
    const session = await startDeepChapterSession({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
    })
    const checkpoint: DeepChapterGenerationResumeCheckpoint = {
      version: 1,
      originalRequest: "generate chapter 3",
      chapterNumber: 3,
      stage: "after_revision",
      taskBrief: "task brief",
      draftContent: "draft body",
      reviewResults,
      currentContent: "revised body",
    }
    await completeDeepChapterSession({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
      sessionId: session.session_id,
      checkpoint,
      finalContent: "final chapter body",
      reviewResults,
      decisionGates: buildDecisionGates([], 0),
      finalConsistencyReviewed: true,
    })
    const status = await acceptDeepChapterDraft({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
      sessionId: session.session_id,
      formalChapterPath: `${normalizedProjectPath}/wiki/chapters/chapter-003.md`,
      finalChapterContent: formalDoc(3, "final chapter body"),
      writeVerifiedChapter: noopVerifiedWriter(),
    })
    expect(status.draft.draft_status).toBe("accepted")
  })

  it("reuses the existing session id when accepting a ready draft without an explicit session id", async () => {
    const session = await startDeepChapterSession({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
    })
    const checkpoint: DeepChapterGenerationResumeCheckpoint = {
      version: 1,
      originalRequest: "generate chapter 3",
      chapterNumber: 3,
      stage: "after_review",
      taskBrief: "task brief",
      draftContent: "draft body",
      reviewResults,
      decisionGates: buildDecisionGates([], 0),
    }

    await completeDeepChapterSession({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
      sessionId: session.session_id,
      checkpoint,
      finalContent: "final chapter body",
      reviewResults,
      decisionGates: buildDecisionGates([], 0),
      finalConsistencyReviewed: true,
    })

    const status = await acceptDeepChapterDraft({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
      formalChapterPath: `${normalizedProjectPath}/wiki/chapters/chapter-003.md`,
      finalChapterContent: formalDoc(3, "final chapter body"),
      writeVerifiedChapter: noopVerifiedWriter(),
    })

    expect(status.session_id).toBe(session.session_id)
    expect(Date.parse(status.updated_at)).toBeGreaterThanOrEqual(Date.parse(status.created_at))

    const savedStatus = readJson(statusPath)
    expect(savedStatus.session_id).toBe(session.session_id)
  })

  it("rejects ready drafts without creating a formal chapter path", async () => {
    const session = await startDeepChapterSession({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
    })
    const checkpoint: DeepChapterGenerationResumeCheckpoint = {
      version: 1,
      originalRequest: "generate chapter 3",
      chapterNumber: 3,
      stage: "after_review",
      taskBrief: "task brief",
      draftContent: "draft body",
      reviewResults,
    }

    await completeDeepChapterSession({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
      sessionId: session.session_id,
      checkpoint,
      finalContent: "final chapter body",
      reviewResults,
    })

    const status = await rejectDeepChapterDraft({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
      sessionId: session.session_id,
    })

    expect(status.draft.draft_status).toBe("rejected")
    expect(status.draft.formal_chapter_path).toBeUndefined()
    expect(status.draft.rejected_at).toMatch(/^\d{4}-\d{2}-\d{2}T/)

    const draft = readJson(draftPath)
    expect(draft.draft_status).toBe("rejected")
    expect(draft.formal_chapter_path).toBeUndefined()
    expect(typeof draft.rejected_at).toBe("string")
  })

  it("persists dimension_results through complete/accept/reject (DC-2 twin-safe regression)", async () => {
    // DC-2 (odyssey-improve): accept/reject previously omitted dimension_results
    // entirely — on a fresh base (createBaseStatus never sets it) the 6-dim
    // review map was dropped. This test guards the resolveDimensionResults
    // helper so the F-003 twin-path defect cannot recur (4th recurrence fixed).
    const session = await startDeepChapterSession({
      projectPath,
      conversationId: "conv-dim",
      userRequest: "generate chapter 4",
      chapterNumber: 4,
    })
    const dimensionResults: Partial<Record<SixReviewDimensionKey, DimensionReviewResult>> = {
      consistency: {
        dimensionKey: "consistency",
        score: 9.2,
        status: "pass",
        summary: "no consistency issues",
        thinking: "",
        issues: [],
      },
      thrill: {
        dimensionKey: "thrill",
        score: 7.0,
        status: "medium",
        summary: "could be more thrilling",
        thinking: "",
        issues: [],
      },
    }
    const checkpoint: DeepChapterGenerationResumeCheckpoint = {
      version: 1,
      originalRequest: "generate chapter 4",
      chapterNumber: 4,
      stage: "after_revision",
      taskBrief: "task brief",
      draftContent: "draft body",
      reviewResults,
      currentContent: "revised body",
      dimensionResults,
    }

    await completeDeepChapterSession({
      projectPath,
      conversationId: "conv-dim",
      userRequest: "generate chapter 4",
      chapterNumber: 4,
      sessionId: session.session_id,
      checkpoint,
      finalContent: "final chapter body",
      reviewResults,
      decisionGates: buildDecisionGates([], 0),
      finalConsistencyReviewed: true,
    })

    // complete: dimension_results persisted to status.json
    const statusAfterComplete = readJson(statusPath)
    expect(statusAfterComplete.dimension_results).toEqual(dimensionResults)

    // accept: dimension_results survives the accept transition (was dropped
    // before DC-2 fix because accept omitted the field and base was fresh).
    await acceptDeepChapterDraft({
      projectPath,
      conversationId: "conv-dim",
      userRequest: "generate chapter 4",
      chapterNumber: 4,
      sessionId: session.session_id,
      formalChapterPath: `${normalizedProjectPath}/wiki/chapters/chapter-004.md`,
      finalChapterContent: formalDoc(4, "final chapter body"),
      writeVerifiedChapter: noopVerifiedWriter(),
    })
    const statusAfterAccept = readJson(statusPath)
    expect(statusAfterAccept.dimension_results).toEqual(dimensionResults)
  })

  it("persists dimension_results through reject on a fresh base (DC-2)", async () => {
    // Companion to the accept test above: reject was the other twin that
    // omitted dimension_results. Verify the 6-dim map survives reject even
    // when the base has no prior dimension_results (fresh createBaseStatus).
    const session = await startDeepChapterSession({
      projectPath,
      conversationId: "conv-rej-dim",
      userRequest: "generate chapter 5",
      chapterNumber: 5,
    })
    const dimensionResults: Partial<Record<SixReviewDimensionKey, DimensionReviewResult>> = {
      pacing: {
        dimensionKey: "pacing",
        score: 65,
        status: "medium",
        summary: "pacing drags in act 2",
        thinking: "",
        issues: [],
      },
    }
    const checkpoint: DeepChapterGenerationResumeCheckpoint = {
      version: 1,
      originalRequest: "generate chapter 5",
      chapterNumber: 5,
      stage: "after_revision",
      taskBrief: "task brief",
      draftContent: "draft body",
      reviewResults,
      currentContent: "revised body",
      dimensionResults,
    }

    await completeDeepChapterSession({
      projectPath,
      conversationId: "conv-rej-dim",
      userRequest: "generate chapter 5",
      chapterNumber: 5,
      sessionId: session.session_id,
      checkpoint,
      finalContent: "final chapter body",
      reviewResults,
    })

    await rejectDeepChapterDraft({
      projectPath,
      conversationId: "conv-rej-dim",
      userRequest: "generate chapter 5",
      chapterNumber: 5,
      sessionId: session.session_id,
    })
    const statusAfterReject = readJson(statusPath)
    expect(statusAfterReject.dimension_results).toEqual(dimensionResults)
  })

  it("persists explicit dimensionResults on completeDeepChapterSession without checkpoint (W2-1)", async () => {
    const session = await startDeepChapterSession({
      projectPath,
      conversationId: "conv-w21-complete-dim",
      userRequest: "generate chapter 6",
      chapterNumber: 6,
    })
    const explicitDims: Partial<Record<SixReviewDimensionKey, DimensionReviewResult>> = {
      consistency: {
        dimensionKey: "consistency",
        score: 94,
        status: "pass",
        summary: "stage76 passed",
        thinking: "",
        issues: [],
      },
    }
    const completed = await completeDeepChapterSession({
      projectPath,
      conversationId: "conv-w21-complete-dim",
      userRequest: "generate chapter 6",
      chapterNumber: 6,
      sessionId: session.session_id,
      finalContent: "final chapter 6 content",
      dimensionResults: explicitDims,
    })
    expect(completed.dimension_results).toEqual(explicitDims)
    expect(readJson(statusPath).dimension_results).toEqual(explicitDims)
  })

  it("preserves existing non-empty base dimension_results when explicit dimensionResults is empty (W2-1)", async () => {
    const existingDims: Partial<Record<SixReviewDimensionKey, DimensionReviewResult>> = {
      continuity: {
        dimensionKey: "continuity",
        score: 89,
        status: "pass",
        summary: "preserved continuity",
        thinking: "",
        issues: [],
      },
    }
    const session = await startDeepChapterSession({
      projectPath,
      conversationId: "conv-w21-preserve-dim",
      userRequest: "generate chapter 7",
      chapterNumber: 7,
    })
    await pauseDeepChapterSession({
      projectPath,
      conversationId: "conv-w21-preserve-dim",
      userRequest: "generate chapter 7",
      chapterNumber: 7,
      sessionId: session.session_id,
      errorMessage: "temporary pause",
      checkpoint: {
        version: 1,
        originalRequest: "generate chapter 7",
        chapterNumber: 7,
        stage: "after_review",
        taskBrief: "brief",
        draftContent: "draft",
        reviewResults: [],
        currentContent: "draft",
        dimensionResults: existingDims,
      },
    })

    const completed = await completeDeepChapterSession({
      projectPath,
      conversationId: "conv-w21-preserve-dim",
      userRequest: "generate chapter 7",
      chapterNumber: 7,
      sessionId: session.session_id,
      finalContent: "final chapter 7 content",
      dimensionResults: {},
    })
    expect(completed.dimension_results).toEqual(existingDims)
    expect(readJson(statusPath).dimension_results).toEqual(existingDims)
  })

  it("refuses accept/reject when no managed deep chapter draft exists for the conversation", async () => {
    await expect(acceptDeepChapterDraft({
      projectPath,
      conversationId: "conv-missing",
      userRequest: "generate chapter 9",
      chapterNumber: 9,
      formalChapterPath: `${normalizedProjectPath}/wiki/chapters/chapter-009.md`,
      finalChapterContent: formalDoc(9, "final chapter body"),
      writeVerifiedChapter: noopVerifiedWriter(),
    })).rejects.toThrow("No managed deep chapter draft found for this conversation.")

    await expect(rejectDeepChapterDraft({
      projectPath,
      conversationId: "conv-missing",
      userRequest: "generate chapter 9",
      chapterNumber: 9,
    })).rejects.toThrow("No managed deep chapter draft found for this conversation.")
  })

  it("ST-1: 两路并发 RMW 经 updateNovelSessionStatus 字段无丢失（裸 load→save 交错仍会丢更新作对照）", async () => {
    await startDeepChapterSession({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
    })

    // 对照（缺陷语义）：两路各自锁外 load 后再先后 save → 后写者整份覆盖，先写者字段丢失。
    const t1 = await loadNovelSessionStatus(projectPath)
    const t2 = await loadNovelSessionStatus(projectPath)
    await saveNovelSessionStatus(projectPath, buildNextStatus(t2!, {
      updated_at: new Date().toISOString(),
      status: t2!.status,
      anti_ai_mode: "warn",
    }))
    await saveNovelSessionStatus(projectPath, buildNextStatus(t1!, {
      updated_at: new Date().toISOString(),
      status: t1!.status,
      step_digest: "digest-t1",
    }))
    expect(readJson(statusPath).anti_ai_mode).toBeUndefined()

    // 修复路径：同一把 session-status 锁内 load→modify→write，两路并发互不覆盖。
    await Promise.all([
      updateNovelSessionStatus(projectPath, (current) => {
        if (!current) return null
        return buildNextStatus(current, {
          updated_at: new Date().toISOString(),
          status: current.status,
          step_digest: "digest-a",
        })
      }),
      updateNovelSessionStatus(projectPath, (current) => {
        if (!current) return null
        return buildNextStatus(current, {
          updated_at: new Date().toISOString(),
          status: current.status,
          anti_ai_mode: "warn",
        })
      }),
    ])
    const saved = readJson(statusPath)
    expect(saved.step_digest).toBe("digest-a")
    expect(saved.anti_ai_mode).toBe("warn")
  })

  it("ST-1 / DEF-W2-002: updateNovelSessionStatus 缺失传 null 跳过写盘，损坏真源 fail-closed 抛错且不覆写", async () => {
    const missing = await updateNovelSessionStatus(projectPath, (current) => current)
    expect(missing).toBeNull()
    expect(fsState.fileMap.has(statusPath)).toBe(false)

    fsState.fileMap.set(statusPath, "{not-json")
    await expect(updateNovelSessionStatus(projectPath, (current) => current)).rejects.toThrow(/拒绝在损坏或不可读的 status\.json/)
    expect(fsState.fileMap.get(statusPath)).toBe("{not-json")
  })

  it("DF-1: registerManagedCampaignDraft 以 ready 受管草稿复用既有 session id", async () => {
    const session = await startDeepChapterSession({
      projectPath,
      conversationId: "chat-conv",
      userRequest: "generate chapter 1",
      chapterNumber: 1,
      resumeCheckpoint: { version: 1, originalRequest: "generate chapter 1", chapterNumber: 1, stage: "after_draft", draftContent: "another chapter" },
    })

    const body = "第七章正文内容"
    const path = await registerManagedCampaignDraft({
      projectPath,
      conversationId: "autonomous-campaign",
      userRequest: "请撰写第 7 章正文。",
      chapterNumber: 7,
      finalContent: body,
      decisionGates: buildDecisionGates([], 0),
      finalConsistencyReviewed: true,
    })

    expect(path).toBe(novelDraftArtifactPath(projectPath, "autonomous-campaign"))
    const draft = await loadNovelDraftArtifact(projectPath, "autonomous-campaign")
    expect(draft?.draft_status).toBe("ready")
    expect(draft?.session_id).toBe(session.session_id)
    expect(draft?.chapter_number).toBe(7)
    expect(draft?.content).toBe(body)

    // accept 通道成立：注册后即可走受管草稿 accept（真源落接受态）
    const accepted = await acceptDeepChapterDraft({
      projectPath,
      conversationId: "autonomous-campaign",
      userRequest: "请撰写第 7 章正文。",
      chapterNumber: 7,
      formalChapterPath: `${normalizedProjectPath}/wiki/chapters/chapter-007.md`,
      finalChapterContent: formalDoc(7, body),
      writeVerifiedChapter: noopVerifiedWriter(),
    })
    expect(accepted.session_id).toBe(session.session_id)
    expect(accepted.current_task).toMatchObject({ conversation_id: "autonomous-campaign", chapter_number: 7 })
    expect(accepted.draft.draft_status).toBe("accepted")
    expect(accepted.resume_checkpoint).toBeUndefined()
    expect(await loadNovelDraftArtifact(projectPath, "autonomous-campaign")).toMatchObject({
      chapter_number: 7,
      content: body,
      draft_status: "accepted",
      adoption_gate: await passedAdoptionGate(7, body),
    })
  })

  it("DF-1: registerManagedCampaignDraft 在无 status.json 时新建 session id", async () => {
    await registerManagedCampaignDraft({
      projectPath,
      conversationId: "autonomous-campaign",
      userRequest: "请撰写第 1 章正文。",
      chapterNumber: 1,
      finalContent: "第一章正文",
    })
    const draft = await loadNovelDraftArtifact(projectPath, "autonomous-campaign")
    expect(draft?.session_id).toMatch(/^novel-\d{8}-\d{6}$/)
  })

  describe("managed exact-body acceptance", () => {
    const chapter = { projectPath, conversationId: "conv-1", chapterNumber: 3, userRequest: "generate chapter 3" }
    const body = "\r\n  第三章正文。\r\n"
    const finalChapterContent = formalDoc(3, body)
    const formalInput = {
      ...chapter,
      finalChapterContent,
      formalChapterPath: `${normalizedProjectPath}/wiki/chapters/chapter-003.md`,
    }

    async function registerReviewedDraft() {
      await startDeepChapterSession(chapter)
      await registerManagedCampaignDraft({
        ...chapter,
        finalContent: body,
        decisionGates: buildDecisionGates([], 0),
        finalConsistencyReviewed: true,
      })
      return requireManagedDeepChapterDraft(projectPath, chapter.conversationId, "accept")
    }

    it.each([
      ["a non-chapter type", finalChapterContent.replace("type: chapter", "type: outline"), "frontmatter does not match"],
      ["the wrong chapter header", finalChapterContent.replace("chapter_number: 3", "chapter_number: 4"), "frontmatter does not match"],
      ["a non-final status", finalChapterContent.replace("chapter_status: final", "chapter_status: draft"), "frontmatter does not match"],
      ["different prose", formalDoc(3, "另外一份正文。"), "body differs"],
      ["only changed whitespace", formalDoc(3, body.trim()), "body differs"],
    ])("rejects %s before the formal writer", async (_label, document, error) => {
      const draft = await registerReviewedDraft()
      const writeVerifiedChapter = noopVerifiedWriter()
      const draftBefore = fsState.fileMap.get(draftPath)
      const statusBefore = fsState.fileMap.get(statusPath)

      await expect(acceptDeepChapterDraft({
        ...formalInput, sessionId: draft.session_id, finalChapterContent: document, writeVerifiedChapter,
      })).rejects.toThrow(error)

      expect(writeVerifiedChapter).not.toHaveBeenCalled()
      expect(fsState.fileMap.get(draftPath)).toBe(draftBefore)
      expect(fsState.fileMap.get(statusPath)).toBe(statusBefore)
    })

    it.each([
      { sessionId: "wrong-session" },
      { chapterNumber: 4 },
    ])("rejects a mismatched identity even for a reviewed draft: %o", async (identity) => {
      const draft = await registerReviewedDraft()
      const writeVerifiedChapter = noopVerifiedWriter()

      await expect(acceptDeepChapterDraft({
        ...formalInput, sessionId: draft.session_id, ...identity, writeVerifiedChapter,
      })).rejects.toThrow("The draft no longer matches the requested session or chapter")

      expect(writeVerifiedChapter).not.toHaveBeenCalled()
      expect((await requireManagedDeepChapterDraft(projectPath, chapter.conversationId, "accept")).draft_status).toBe("ready")
    })

    it("keeps a legacy ready draft unassessed despite passing gates on its checkpoint", async () => {
      const session = await startDeepChapterSession(chapter)
      const decisionGates = buildDecisionGates([], 0)
      await completeDeepChapterSession({
        ...chapter,
        sessionId: session.session_id,
        finalContent: body,
        checkpoint: {
          version: 1, originalRequest: chapter.userRequest, chapterNumber: 3, stage: "after_review", decisionGates,
        },
      })
      const ready = await requireManagedDeepChapterDraft(projectPath, chapter.conversationId, "accept")
      expect(ready.adoption_gate).toEqual({ status: "unassessed" })
      delete ready.adoption_gate
      fsState.fileMap.set(draftPath, JSON.stringify(ready))
      expect(ready.decision_gates?.overall).toBe("pass")
      await expect(getManagedDraftAdoptionGate(ready)).resolves.toBe("unassessed")

      const writeVerifiedChapter = noopVerifiedWriter()
      await expect(acceptDeepChapterDraft({ ...formalInput, writeVerifiedChapter })).rejects.toThrow("Review the exact draft body")
      expect(writeVerifiedChapter).not.toHaveBeenCalled()
      expect(readJson(draftPath)).not.toHaveProperty("adoption_gate")
    })

    it.each([
      { content: `${body} ` },
      { adoption_gate: { status: "blocked" as const } },
      { adoption_gate: { status: "passed" as const, bodySha256: "mismatched-digest" } },
    ])("rejects stale review without rewriting the draft or session: %o", async (change) => {
      const reviewed = await registerReviewedDraft()
      const statusBefore = fsState.fileMap.get(statusPath)
      const newerDraft = JSON.stringify({ ...reviewed, ...change })
      fsState.fileMap.set(draftPath, newerDraft)
      fsState.writeFileAtomic.mockClear()

      await expect(recordManagedDraftAdoptionGate({
        projectPath, chapterNumber: 3, reviewed, decisionGates: buildDecisionGates([], 0), reviewResults: [], finalConsistencyReviewed: true,
      })).rejects.toThrow("Draft changed during review")

      expect(fsState.writeFileAtomic).not.toHaveBeenCalled()
      expect(fsState.fileMap.get(draftPath)).toBe(newerDraft)
      expect(fsState.fileMap.get(statusPath)).toBe(statusBefore)
    })

    it("writes only the draft review with a refreshed timestamp and an exact-body receipt", async () => {
      const draft = await registerReviewedDraft()
      const reviewed = { ...draft, updated_at: "2026-01-01T00:00:00.000Z" }
      delete reviewed.adoption_gate
      fsState.fileMap.set(draftPath, JSON.stringify(reviewed))
      const statusBefore = fsState.fileMap.get(statusPath)
      fsState.writeFileAtomic.mockClear()
      fsState.writeFilesAtomic.mockClear()

      await expect(recordManagedDraftAdoptionGate({
        projectPath, chapterNumber: 3, reviewed, decisionGates: buildDecisionGates([], 0), reviewResults: [], finalConsistencyReviewed: true,
      })).resolves.toBe("passed")

      const saved = await requireManagedDeepChapterDraft(projectPath, chapter.conversationId, "accept")
      expect(saved.content).toBe(body)
      expect(saved.adoption_gate).toEqual(await passedAdoptionGate(3, body))
      expect(Date.parse(saved.updated_at)).toBeGreaterThan(Date.parse(reviewed.updated_at))
      expect(fsState.writeFileAtomic).not.toHaveBeenCalled()
      expect(fsState.writeFilesAtomic).toHaveBeenCalledExactlyOnceWith(
        [[draftPath, expect.any(String)]],
        [expect.any(String)],
      )
      expect(fsState.fileMap.get(statusPath)).toBe(statusBefore)
    })
  })

  it("pauses failed sessions and preserves the latest checkpoint plus error", async () => {
    const session = await startDeepChapterSession({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
    })
    const checkpoint: DeepChapterGenerationResumeCheckpoint = {
      version: 1,
      originalRequest: "generate chapter 3",
      chapterNumber: 3,
      stage: "after_review",
      taskBrief: "task brief",
      draftContent: "draft body",
      reviewResults,
    }

    const status = await pauseDeepChapterSession({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
      sessionId: session.session_id,
      checkpoint,
      errorMessage: "network timeout",
    })

    expect(status.status).toBe("paused")
    expect(status.current_task.status).toBe("paused")
    expect(status.current_task.last_error).toBe("network timeout")
    expect(status.resume_checkpoint?.stage).toBe("after_review")
    expect(status.evidence_refs).toEqual([draftPath])

    const draft = readJson(draftPath)
    expect(draft.draft_status).toBe("pending")
    expect(draft.content).toBe("draft body")
    expect(draft.review_results).toEqual(reviewResults)

    const savedStatus = readJson(statusPath)
    expect(savedStatus.status).toBe("paused")
    expect((savedStatus.current_task as Record<string, unknown>).last_error).toBe("network timeout")
  })

  it("blocks manual-review sessions and keeps gate evidence in status plus draft", async () => {
    const session = await startDeepChapterSession({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
    })
    const checkpoint: DeepChapterGenerationResumeCheckpoint = {
      version: 1,
      originalRequest: "generate chapter 3",
      chapterNumber: 3,
      stage: "after_revision",
      taskBrief: "task brief",
      draftContent: "draft body",
      reviewResults,
      currentContent: "revised body",
      retryCount: 3,
      manualReviewRequired: true,
      decisionGates: {
        consistency: {
          status: "failed",
          verdict: "manual_review",
          findings: reviewResults,
          repair_suggestions: ["remove the leaked fact"],
          retry_count: 3,
          manual_review_required: true,
        },
        anti_ai: {
          status: "passed",
          verdict: "pass",
          findings: [],
          repair_suggestions: [],
          retry_count: 3,
        },
        quality: {
          status: "passed",
          verdict: "pass",
          findings: [],
          repair_suggestions: [],
          retry_count: 3,
        },
        overall: "manual_review",
      },
    }

    const status = await blockDeepChapterSession({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
      sessionId: session.session_id,
      checkpoint,
      errorMessage: "MANUAL_REVIEW_REQUIRED: retry_count=3",
    })

    expect(status.status).toBe("blocked")
    expect(status.active_step_index).toBeNull()
    expect(status.current_task.status).toBe("blocked")
    expect(status.decision_gates.consistency.manual_review_required).toBe(true)
    expect(status.decision_gates.overall).toBe("manual_review")

    const draft = readJson(draftPath)
    const savedDraftGates = draft.decision_gates as Record<string, unknown>
    expect(savedDraftGates).toBeTruthy()
    expect((savedDraftGates.consistency as Record<string, unknown>).manual_review_required).toBe(true)

    const savedStatus = readJson(statusPath)
    const savedStatusGates = savedStatus.decision_gates as Record<string, unknown>
    expect(savedStatus.status).toBe("blocked")
    expect((savedStatusGates.consistency as Record<string, unknown>).retry_count).toBe(3)
  })

  it("archives previous drafts as superseded when a new session reuses the same conversation id", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-06-28T01:02:03.000Z"))
    const firstSession = await startDeepChapterSession({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
    })
    await completeDeepChapterSession({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
      sessionId: firstSession.session_id,
      finalContent: "first draft body",
      reviewResults: [],
    })

    vi.setSystemTime(new Date("2026-06-28T01:02:05.000Z"))
    const secondSession = await startDeepChapterSession({
      projectPath,
      conversationId: "conv-1",
      userRequest: "regenerate chapter 3",
      chapterNumber: 3,
    })
    await completeDeepChapterSession({
      projectPath,
      conversationId: "conv-1",
      userRequest: "regenerate chapter 3",
      chapterNumber: 3,
      sessionId: secondSession.session_id,
      finalContent: "second draft body",
      reviewResults: [],
    })

    const supersededEntries = [...fsState.fileMap.entries()].filter(([path]) =>
      path.includes("/.novel/drafts/conv-1.superseded."),
    )
    expect(supersededEntries).toHaveLength(1)
    const superseded = JSON.parse(supersededEntries[0][1]) as Record<string, unknown>
    expect(superseded.draft_status).toBe("superseded")
    expect(superseded.superseded_by).toBe(draftPath)

    const currentDraft = readJson(draftPath)
    expect(currentDraft.draft_status).toBe("ready")
    expect(currentDraft.content).toBe("second draft body")
    vi.useRealTimers()
  })

  it("fails fast when status.json cannot be read back after writing", async () => {
    const originalReadFile = fsState.readFile.getMockImplementation()
    fsState.readFile.mockImplementation(async (path: string) => {
      if (path === statusPath && fsState.fileMap.has(statusPath)) {
        throw new Error(`EACCES: ${path}`)
      }
      if (!originalReadFile) {
        throw new Error(`ENOENT: ${path}`)
      }
      return originalReadFile(path)
    })

    await expect(startDeepChapterSession({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
    })).rejects.toThrow(`小说会话状态文件 写入后回读失败（${statusPath}）：EACCES: ${statusPath}`)
  })
})

describe("novel-session-status 分支补足", () => {
  beforeEach(() => {
    fsState.fileMap.clear()
    fsState.createdDirs.clear()
    fsState.readFile.mockImplementation(async (path: string) => {
      const content = fsState.fileMap.get(path)
      if (content === undefined) throw new Error(`ENOENT: ${path}`)
      return content
    })
    fsState.writeFileAtomic.mockImplementation(async (path: string, content: string) => {
      fsState.fileMap.set(path, content)
    })
    fsState.writeFilesAtomic.mockImplementation(async (files: Array<[string, string]>) => {
      for (const [path, content] of files) {
        fsState.fileMap.set(path, content)
      }
    })
  })

  it("writeVerifiedJson: 回读不是有效 JSON → 抛错", async () => {
    fsState.writeFilesAtomic.mockImplementationOnce(async () => {
      fsState.fileMap.set(statusPath, "{not-json")
    })
    await expect(startDeepChapterSession({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
    })).rejects.toThrow(`小说会话状态文件 写入后回读不是有效 JSON（${statusPath}）`)
  })

  it("writeVerifiedJson: 回读校验失败 → 抛错", async () => {
    fsState.writeFilesAtomic.mockImplementationOnce(async () => {
      fsState.fileMap.set(statusPath, JSON.stringify({ session_id: "other-session", current_task: {}, status: "x", draft: {} }))
    })
    await expect(startDeepChapterSession({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
    })).rejects.toThrow(`小说会话状态文件 写入回读校验失败（${statusPath}）`)
  })

  it("stageToActiveStepIndex 覆盖 after_context / after_task_brief / after_revision / 未知值", async () => {
    const session = await startDeepChapterSession({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
    })
    // after_context → 1
    const s1 = await persistDeepChapterCheckpoint({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
      sessionId: session.session_id,
      checkpoint: {
        version: 1, originalRequest: "r", chapterNumber: 3, stage: "after_context",
      },
    })
    expect(s1.active_step_index).toBe(1)
    // after_task_brief → 1
    const s2 = await persistDeepChapterCheckpoint({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
      sessionId: session.session_id,
      checkpoint: {
        version: 1, originalRequest: "r", chapterNumber: 3, stage: "after_task_brief",
      },
    })
    expect(s2.active_step_index).toBe(1)
    // after_revision → 4
    const s3 = await persistDeepChapterCheckpoint({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
      sessionId: session.session_id,
      checkpoint: {
        version: 1, originalRequest: "r", chapterNumber: 3, stage: "after_revision",
      },
    })
    expect(s3.active_step_index).toBe(4)
    // 未知 stage → default 0
    const s4 = await persistDeepChapterCheckpoint({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
      sessionId: session.session_id,
      checkpoint: {
        version: 1, originalRequest: "r", chapterNumber: 3, stage: "after_scene_breakdown",
      },
    })
    expect(s4.active_step_index).toBe(0)
  })

  it("cloneDecisionGates: 无 verdict 时按 status 推导 fail/pass; 保留 updated_at; overall 推导全部分支", () => {
    const base: NovelSessionStatus = {
      schema_version: "1",
      session_id: "s",
      source: "deep_chapter_generation",
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z",
      status: "running",
      active_step_index: 1,
      current_task: { task_id: "t", conversation_id: "c", user_request: "r", checkpoint_stage: "started", status: "running" },
      draft: { draft_id: "d", file_path: "p", draft_status: "pending", updated_at: "2026-01-01T00:00:00.000Z" },
      decision_gates: {
        consistency: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 0 },
        anti_ai: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 0 },
        quality: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 0 },
        overall: "pass",
      },
      evidence_refs: [],
    }
    // status failed 无 verdict → verdict 推导 fail; updated_at 保留
    const failed = buildNextStatus(base, {
      updated_at: "2026-01-01T00:00:00.000Z",
      status: "running",
      decision_gates: {
        consistency: { status: "failed", verdict: "fail", findings: [], repair_suggestions: [], retry_count: 0 },
        anti_ai: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 0, updated_at: "2026-01-02T00:00:00.000Z" },
        quality: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 0 },
        overall: "fail",
      },
    })
    expect(failed.decision_gates.consistency.verdict).toBe("fail")
    expect(failed.decision_gates.anti_ai.updated_at).toBe("2026-01-02T00:00:00.000Z")
    expect(failed.decision_gates.overall).toBe("fail")

    // 任一 failed → overall fail
    const failDerived = buildNextStatus(base, {
      updated_at: "2026-01-01T00:00:00.000Z",
      status: "running",
      decision_gates: {
        consistency: { status: "failed", verdict: "fail", findings: [], repair_suggestions: [], retry_count: 0 },
        anti_ai: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 0 },
        quality: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 0 },
        overall: "fail",
      },
    })
    expect(failDerived.decision_gates.overall).toBe("fail")
    // anti_ai failed → fail
    const antiFail = buildNextStatus(base, {
      updated_at: "2026-01-01T00:00:00.000Z",
      status: "running",
      decision_gates: {
        consistency: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 0 },
        anti_ai: { status: "failed", verdict: "fail", findings: [], repair_suggestions: [], retry_count: 0 },
        quality: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 0 },
        overall: "fail",
      },
    })
    expect(antiFail.decision_gates.overall).toBe("fail")
    // quality verdict warning → warning
    const warn = buildNextStatus(base, {
      updated_at: "2026-01-01T00:00:00.000Z",
      status: "running",
      decision_gates: {
        consistency: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 0 },
        anti_ai: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 0 },
        quality: { status: "passed", verdict: "warning", findings: [], repair_suggestions: [], retry_count: 0 },
        overall: "warning",
      },
    })
    expect(warn.decision_gates.overall).toBe("warning")
    // 全 passed → pass
    const pass = buildNextStatus(base, {
      updated_at: "2026-01-01T00:00:00.000Z",
      status: "running",
      decision_gates: {
        consistency: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 0 },
        anti_ai: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 0 },
        quality: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 0 },
        overall: "pass",
      },
    })
    expect(pass.decision_gates.overall).toBe("pass")
    // consistency passed + anti_ai pending → pending
    const pendAnti = buildNextStatus(base, {
      updated_at: "2026-01-01T00:00:00.000Z",
      status: "running",
      decision_gates: {
        consistency: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 0 },
        anti_ai: { status: "pending", verdict: "pending", findings: [], repair_suggestions: [], retry_count: 0 },
        quality: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 0 },
        overall: "pending",
      },
    })
    expect(pendAnti.decision_gates.overall).toBe("pending")
    // consistency+anti_ai passed + quality pending → pending
    const pendQ = buildNextStatus(base, {
      updated_at: "2026-01-01T00:00:00.000Z",
      status: "running",
      decision_gates: {
        consistency: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 0 },
        anti_ai: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 0 },
        quality: { status: "pending", verdict: "pending", findings: [], repair_suggestions: [], retry_count: 0 },
        overall: "pending",
      },
    })
    expect(pendQ.decision_gates.overall).toBe("pending")
  })

  it("cloneDecisionGates: 无 overall 时推导 fail/warning/pending 全部分支", () => {
    const base: NovelSessionStatus = {
      schema_version: "1",
      session_id: "s",
      source: "deep_chapter_generation",
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z",
      status: "running",
      active_step_index: 1,
      current_task: { task_id: "t", conversation_id: "c", user_request: "r", checkpoint_stage: "started", status: "running" },
      draft: { draft_id: "d", file_path: "p", draft_status: "pending", updated_at: "2026-01-01T00:00:00.000Z" },
      decision_gates: {
        consistency: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 0 },
        anti_ai: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 0 },
        quality: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 0 },
        overall: "pass",
      },
      evidence_refs: [],
    }
    const gates = (overrides: Record<string, unknown> = {}): DeepChapterDecisionGates => ({
      consistency: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 0 },
      anti_ai: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 0 },
      quality: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 0 },
      ...overrides,
    } as unknown as DeepChapterDecisionGates)
    // quality failed → fail（无 overall 输入）
    const qFail = buildNextStatus(base, {
      updated_at: "2026-01-01T00:00:00.000Z",
      status: "running",
      decision_gates: gates({ quality: { status: "failed", verdict: "fail", findings: [], repair_suggestions: [], retry_count: 0 } }),
    })
    expect(qFail.decision_gates.overall).toBe("fail")
    // quality verdict warning → warning
    const qWarn = buildNextStatus(base, {
      updated_at: "2026-01-01T00:00:00.000Z",
      status: "running",
      decision_gates: gates({ quality: { status: "passed", verdict: "warning", findings: [], repair_suggestions: [], retry_count: 0 } }),
    })
    expect(qWarn.decision_gates.overall).toBe("warning")
    // consistency pending → pending
    const cPend = buildNextStatus(base, {
      updated_at: "2026-01-01T00:00:00.000Z",
      status: "running",
      decision_gates: gates({ consistency: { status: "pending", verdict: "pending", findings: [], repair_suggestions: [], retry_count: 0 } }),
    })
    expect(cPend.decision_gates.overall).toBe("pending")
    // anti_ai pending → pending
    const aPend = buildNextStatus(base, {
      updated_at: "2026-01-01T00:00:00.000Z",
      status: "running",
      decision_gates: gates({ anti_ai: { status: "pending", verdict: "pending", findings: [], repair_suggestions: [], retry_count: 0 } }),
    })
    expect(aPend.decision_gates.overall).toBe("pending")
    // quality pending → pending
    const qPend = buildNextStatus(base, {
      updated_at: "2026-01-01T00:00:00.000Z",
      status: "running",
      decision_gates: gates({ quality: { status: "pending", verdict: "pending", findings: [], repair_suggestions: [], retry_count: 0 } }),
    })
    expect(qPend.decision_gates.overall).toBe("pending")
    // 全 passed 且无 overall → pass
    const allPass = buildNextStatus(base, {
      updated_at: "2026-01-01T00:00:00.000Z",
      status: "running",
      decision_gates: gates(),
    })
    expect(allPass.decision_gates.overall).toBe("pass")
    // 无 verdict 时按 status 推导：failed → fail / passed → pass / 缺省 → pending
    const noVerdict = buildNextStatus(base, {
      updated_at: "2026-01-01T00:00:00.000Z",
      status: "running",
      decision_gates: gates({
        consistency: { status: "failed", findings: [], repair_suggestions: [], retry_count: 0 },
        anti_ai: { status: "passed", findings: [], repair_suggestions: [], retry_count: 0 },
        quality: { findings: [], repair_suggestions: [], retry_count: 0 },
      }),
    })
    expect(noVerdict.decision_gates.consistency.verdict).toBe("fail")
    expect(noVerdict.decision_gates.anti_ai.verdict).toBe("pass")
    expect(noVerdict.decision_gates.quality.verdict).toBe("pending")
  })

  it("STD-003: cloneDecisionGates 与 validateAndBackfillNovelSessionStatus 保留 upgraded_warning_dimensions（防御拷贝）、six_dim_status 与 six_dim_core_failed", () => {
    const sourceDims: Array<"timeline_consistency" | "causal_chain"> = [
      "timeline_consistency",
      "causal_chain",
    ]
    const antiAiDims: Array<"slop_explanation"> = ["slop_explanation"]
    const inputGates: DeepChapterDecisionGates = {
      consistency: {
        status: "failed",
        verdict: "fail",
        findings: [],
        repair_suggestions: [],
        retry_count: 1,
        upgraded_warning_dimensions: sourceDims,
      },
      anti_ai: {
        status: "failed",
        verdict: "fail",
        findings: [],
        repair_suggestions: [],
        retry_count: 0,
        upgraded_warning_dimensions: antiAiDims,
      },
      quality: {
        status: "passed",
        verdict: "pass",
        findings: [],
        repair_suggestions: [],
        retry_count: 0,
      },
      overall: "fail",
      six_dim_status: "partial_failed",
      six_dim_core_failed: true,
    }

    const cloned = cloneDecisionGates(inputGates)
    expect(cloned.consistency.upgraded_warning_dimensions).toEqual(["timeline_consistency", "causal_chain"])
    expect(cloned.consistency.upgraded_warning_dimensions).not.toBe(sourceDims)
    expect(cloned.anti_ai.upgraded_warning_dimensions).toEqual(["slop_explanation"])
    expect(cloned.anti_ai.upgraded_warning_dimensions).not.toBe(antiAiDims)
    expect("upgraded_warning_dimensions" in cloned.quality).toBe(false)
    expect(cloned.six_dim_status).toBe("partial_failed")
    expect(cloned.six_dim_core_failed).toBe(true)

    // 修改源数组不得影响克隆产物（防御性拷贝）
    sourceDims.push("causal_chain")
    expect(cloned.consistency.upgraded_warning_dimensions).toEqual(["timeline_consistency", "causal_chain"])

    // 验证全部合法 six_dim_status 枚举值及 six_dim_core_failed=false
    for (const statusValue of ["complete", "partial_failed", "failed", "skipped"] as const) {
      const variant = cloneDecisionGates({
        ...inputGates,
        six_dim_status: statusValue,
        six_dim_core_failed: false,
      })
      expect(variant.six_dim_status).toBe(statusValue)
      expect(variant.six_dim_core_failed).toBe(false)
    }

    // 经 validateAndBackfillNovelSessionStatus 完整 status 往返保留全部三个字段且保持独立数组引用
    const rawStatus: NovelSessionStatus = {
      schema_version: "1",
      session_id: "sess-std003",
      source: "deep_chapter_generation",
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z",
      status: "running",
      active_step_index: 3,
      current_task: {
        task_id: "tsk-std003",
        conversation_id: "conv-std003",
        user_request: "写第1章",
        checkpoint_stage: "after_review",
        status: "running",
      },
      draft: {
        draft_id: "conv-std003",
        file_path: "/proj/.novel/drafts/conv-std003.json",
        draft_status: "pending",
        updated_at: "2026-01-01T00:00:00.000Z",
      },
      decision_gates: {
        ...inputGates,
        consistency: {
          ...inputGates.consistency,
          upgraded_warning_dimensions: ["timeline_consistency", "causal_chain"],
        },
      },
      evidence_refs: [],
    }
    const roundTripped = validateAndBackfillNovelSessionStatus(rawStatus)
    expect(roundTripped).not.toBeNull()
    expect(roundTripped!.decision_gates.consistency.upgraded_warning_dimensions).toEqual([
      "timeline_consistency",
      "causal_chain",
    ])
    expect(roundTripped!.decision_gates.consistency.upgraded_warning_dimensions).not.toBe(
      rawStatus.decision_gates.consistency.upgraded_warning_dimensions,
    )
    expect(roundTripped!.decision_gates.six_dim_status).toBe("partial_failed")
    expect(roundTripped!.decision_gates.six_dim_core_failed).toBe(true)

    // WARN-001：缺省时不物化 undefined 键，畸形 JSON 值安全忽略/过滤
    const omitted = cloneDecisionGates({
      consistency: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 0 },
      anti_ai: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 0 },
      quality: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 0 },
      overall: "pass",
    })
    expect("upgraded_warning_dimensions" in omitted.consistency).toBe(false)
    expect("six_dim_status" in omitted).toBe(false)
    expect("six_dim_core_failed" in omitted).toBe(false)

    const malformed = cloneDecisionGates({
      consistency: {
        status: "failed",
        verdict: "fail",
        findings: [],
        repair_suggestions: [],
        retry_count: 0,
        upgraded_warning_dimensions: ["timeline_consistency", 123, null, "", "   "] as unknown as DeepChapterDecisionGates["consistency"]["upgraded_warning_dimensions"],
      },
      anti_ai: {
        status: "failed",
        verdict: "fail",
        findings: [],
        repair_suggestions: [],
        retry_count: 0,
        upgraded_warning_dimensions: "not-an-array" as unknown as DeepChapterDecisionGates["anti_ai"]["upgraded_warning_dimensions"],
      },
      quality: {
        status: "passed",
        verdict: "pass",
        findings: [],
        repair_suggestions: [],
        retry_count: 0,
        upgraded_warning_dimensions: [null, 42, ""] as unknown as DeepChapterDecisionGates["quality"]["upgraded_warning_dimensions"],
      },
      overall: "fail",
      six_dim_status: "invalid_status" as unknown as DeepChapterDecisionGates["six_dim_status"],
      six_dim_core_failed: "true" as unknown as boolean,
    })
    expect(malformed.consistency.upgraded_warning_dimensions).toEqual(["timeline_consistency"])
    expect("upgraded_warning_dimensions" in malformed.anti_ai).toBe(false)
    expect("upgraded_warning_dimensions" in malformed.quality).toBe(false)
    expect("six_dim_status" in malformed).toBe(false)
    expect("six_dim_core_failed" in malformed).toBe(false)

    // 原型链键（如 toString）也不得被视为合法 six_dim_status
    const protoStatus = cloneDecisionGates({
      overall: "pass",
      six_dim_status: "toString" as unknown as DeepChapterDecisionGates["six_dim_status"],
    })
    expect("six_dim_status" in protoStatus).toBe(false)
  })

  it("Wave 4: de_ai_batch additive 字段经 buildNextStatus 线穿（ADR-31）", () => {
    const base: NovelSessionStatus = {
      schema_version: "1" as const,
      session_id: "s",
      source: "deep_chapter_generation" as const,
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z",
      status: "completed" as const,
      active_step_index: null,
      current_task: { task_id: "t", conversation_id: "c", user_request: "r", checkpoint_stage: "started", status: "running" },
      draft: { draft_id: "d", file_path: "p", draft_status: "pending", updated_at: "2026-01-01T00:00:00.000Z" },
      decision_gates: {
        consistency: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 0 },
        anti_ai: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 0 },
        quality: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 0 },
        overall: "pass",
      },
      evidence_refs: [],
    }
    const batch = {
      schemaVersion: "de-ai-batch/1.0" as const,
      batchId: "de-ai-1",
      phase: "running" as const,
      concurrency: 3,
      startedAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      queue: [1, 2],
      perChapter: { 1: { status: "ready" as const, attempts: 1 } },
    }
    // 传入 → 线穿
    const withBatch = buildNextStatus(base, {
      updated_at: "2026-01-01T00:00:00.000Z",
      status: "completed",
      de_ai_batch: batch,
    })
    expect(withBatch.de_ai_batch).toEqual(batch)
    // 省略 → 继承 base
    const inherited = buildNextStatus({ ...base, de_ai_batch: batch }, {
      updated_at: "2026-01-01T00:00:00.000Z",
      status: "completed",
    })
    expect(inherited.de_ai_batch).toEqual(batch)
    // 显式 undefined → 清除
    const cleared = buildNextStatus({ ...base, de_ai_batch: batch }, {
      updated_at: "2026-01-01T00:00:00.000Z",
      status: "completed",
      de_ai_batch: undefined,
    })
    expect(cleared.de_ai_batch).toBeUndefined()
  })

  it("extractDraftContent 全空 → draft 内容为空串; 无 draft 时保留现有草稿路径 (pause/block 无 checkpoint)", async () => {
    const session = await startDeepChapterSession({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
    })
    // checkpoint 无 content 字段 + 无 finalContent → content ""
    const paused = await pauseDeepChapterSession({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
      sessionId: session.session_id,
      checkpoint: { version: 1, originalRequest: "r", stage: "after_context" },
      errorMessage: "err",
    })
    const draft = readJson(draftPath)
    expect(draft.content).toBe("")
    expect(paused.active_step_index).toBe(1)

    // pause 无 checkpoint → 保留 base.draft.file_path
    const paused2 = await pauseDeepChapterSession({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
      sessionId: session.session_id,
      errorMessage: "err2",
    })
    expect(paused2.draft.file_path).toBe(draftPath)
    expect(paused2.active_step_index).toBe(session.active_step_index)
    expect(paused2.draft.draft_status).toBe(session.draft.draft_status)

    // block 无 checkpoint → 保留现有路径, active_step_index null
    const blocked = await blockDeepChapterSession({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
      sessionId: session.session_id,
      errorMessage: "blocked",
    })
    expect(blocked.draft.file_path).toBe(draftPath)
    expect(blocked.active_step_index).toBeNull()
  })

  it("resolveStatusResumeCheckpoint 各守卫: null/会话不匹配/completed/无 checkpoint/无 stage/chapterNumber 回退", () => {
    const checkpoint: DeepChapterGenerationResumeCheckpoint = {
      version: 1, originalRequest: "generate chapter 3", stage: "after_draft", draftContent: "draft",
    }
    const mkStatus = (over: Partial<NovelSessionStatus>): NovelSessionStatus => ({
      schema_version: "1",
      session_id: "novel-1",
      source: "deep_chapter_generation",
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z",
      status: "paused",
      active_step_index: 2,
      current_task: { task_id: "t", conversation_id: "conv-1", user_request: "r", chapter_number: 9, checkpoint_stage: "started", status: "paused" },
      draft: { draft_id: "d", file_path: "p", draft_status: "pending", updated_at: "2026-01-01T00:00:00.000Z" },
      decision_gates: {
        consistency: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 0 },
        anti_ai: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 0 },
        quality: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 0 },
        overall: "pass",
      },
      resume_checkpoint: checkpoint,
      evidence_refs: [],
      ...over,
    })

    expect(resolveStatusResumeCheckpoint(null, "conv-1")).toBeUndefined()
    expect(resolveStatusResumeCheckpoint(mkStatus({}), "conv-other")).toBeUndefined()
    expect(resolveStatusResumeCheckpoint(mkStatus({ status: "completed" }), "conv-1")).toBeUndefined()
    expect(resolveStatusResumeCheckpoint(mkStatus({ resume_checkpoint: undefined }), "conv-1")).toBeUndefined()
    // active_step_index 缺失/超界 → 无 stage
    expect(resolveStatusResumeCheckpoint(mkStatus({ active_step_index: null }), "conv-1")).toBeUndefined()
    expect(resolveStatusResumeCheckpoint(mkStatus({ active_step_index: 5 }), "conv-1")).toBeUndefined()
    // checkpoint.stage 匹配 activeStepIndex
    const cp = resolveStatusResumeCheckpoint(mkStatus({}), "conv-1")
    expect(cp?.stage).toBe("after_draft")
    expect(cp?.chapterNumber).toBe(9) // checkpoint 无 chapterNumber → 用 current_task.chapter_number
    // checkpointStage 提供且匹配 active_step_index → 优先（active 3 ↔ after_review）
    const cp2 = resolveStatusResumeCheckpoint(
      mkStatus({ active_step_index: 3, current_task: { task_id: "t", conversation_id: "conv-1", user_request: "r", checkpoint_stage: "after_review", status: "paused" } }),
      "conv-1",
    )
    expect(cp2?.stage).toBe("after_review")
    // switch: active 1 无 taskBrief → after_context; 有 taskBrief → after_task_brief
    const cp3 = resolveStatusResumeCheckpoint(
      mkStatus({ active_step_index: 1, resume_checkpoint: { version: 1, originalRequest: "r", stage: "after_draft" } }),
      "conv-1",
    )
    expect(cp3?.stage).toBe("after_context")
    const cp4 = resolveStatusResumeCheckpoint(
      mkStatus({ active_step_index: 1, resume_checkpoint: { version: 1, originalRequest: "r", stage: "after_draft", taskBrief: "brief" } }),
      "conv-1",
    )
    expect(cp4?.stage).toBe("after_task_brief")
    // active 2/3/4 → after_draft/after_review/after_revision
    expect(resolveStatusResumeCheckpoint(mkStatus({ active_step_index: 2 }), "conv-1")?.stage).toBe("after_draft")
    expect(resolveStatusResumeCheckpoint(mkStatus({ active_step_index: 3 }), "conv-1")?.stage).toBe("after_review")
    expect(resolveStatusResumeCheckpoint(mkStatus({ active_step_index: 4 }), "conv-1")?.stage).toBe("after_revision")
    // active 0 → default undefined
    expect(resolveStatusResumeCheckpoint(mkStatus({ active_step_index: 0 }), "conv-1")).toBeUndefined()
  })

  it("startDeepChapterSession 复用同会话 (相同 conversation + user_request)", async () => {
    const first = await startDeepChapterSession({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
    })
    const second = await startDeepChapterSession({
      projectPath,
      conversationId: "conv-1",
      userRequest: "  generate chapter 3  ",
      chapterNumber: 3,
    })
    expect(second.session_id).toBe(first.session_id)
    expect(second.created_at).toBe(first.created_at)
  })

  it("startDeepChapterSession 带 resumeCheckpoint → 写 draft 工件 + 克隆 gates + evidence_refs", async () => {
    const status = await startDeepChapterSession({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
      resumeCheckpoint: {
        version: 1,
        originalRequest: "generate chapter 3",
        chapterNumber: 3,
        stage: "after_draft",
        draftContent: "draft body",
        reviewResults,
        decisionGates: {
          consistency: { status: "failed", verdict: "fail", findings: [], repair_suggestions: [], retry_count: 0 },
          anti_ai: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 0 },
          quality: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 0 },
          overall: "fail",
        },
      },
    })
    expect(status.draft.file_path).toBe(draftPath)
    expect(status.evidence_refs).toEqual([draftPath])
    expect(status.decision_gates.consistency.status).toBe("failed")
    expect(readJson(draftPath).draft_status).toBe("pending")

    // reviewResults 缺省 → []
    const status2 = await startDeepChapterSession({
      projectPath,
      conversationId: "conv-2",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
      resumeCheckpoint: {
        version: 1, originalRequest: "r", stage: "after_context", draftContent: "d",
      },
    })
    expect(readJson(novelDraftArtifactPath(projectPath, "conv-2")).review_results).toEqual([])
    expect(status2.active_step_index).toBe(1)
  })

  it("persist/complete/pause/block 无既有会话 → createBaseStatus 兜底", async () => {
    fsState.fileMap.delete(statusPath)
    const cp: DeepChapterGenerationResumeCheckpoint = {
      version: 1, originalRequest: "r", chapterNumber: 3, stage: "after_draft", draftContent: "d",
    }
    const persisted = await persistDeepChapterCheckpoint({
      projectPath,
      conversationId: "conv-x",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
      sessionId: "sess-x",
      checkpoint: cp,
    })
    expect(persisted.session_id).toBe("sess-x")

    fsState.fileMap.delete(statusPath)
    const completed = await completeDeepChapterSession({
      projectPath,
      conversationId: "conv-y",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
      sessionId: "sess-y",
      finalContent: "final",
    })
    expect(completed.status).toBe("completed")
    expect(completed.draft.draft_status).toBe("ready")

    fsState.fileMap.delete(statusPath)
    const paused = await pauseDeepChapterSession({
      projectPath,
      conversationId: "conv-z",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
      sessionId: "sess-z",
      errorMessage: "e",
    })
    expect(paused.status).toBe("paused")

    fsState.fileMap.delete(statusPath)
    const blocked = await blockDeepChapterSession({
      projectPath,
      conversationId: "conv-w",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
      sessionId: "sess-w",
      errorMessage: "e",
    })
    expect(blocked.status).toBe("blocked")
  })

  it("persist/complete/pause 带 checkpoint 缺 chapterNumber → 回退 input.chapterNumber; 缺 reviewResults → []", async () => {
    const session = await startDeepChapterSession({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
    })
    const cp = { version: 1, originalRequest: "r", stage: "after_draft", draftContent: "d" } as DeepChapterGenerationResumeCheckpoint
    const persisted = await persistDeepChapterCheckpoint({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
      sessionId: session.session_id,
      checkpoint: cp,
    })
    expect(persisted.current_task.chapter_number).toBe(3)

    const completed = await completeDeepChapterSession({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
      sessionId: session.session_id,
      checkpoint: cp,
      finalContent: "final",
    })
    expect(completed.current_task.chapter_number).toBe(3)

    const paused = await pauseDeepChapterSession({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
      sessionId: session.session_id,
      checkpoint: cp,
      errorMessage: "e",
    })
    expect(paused.current_task.chapter_number).toBe(3)
  })

  it("loadNovelDraftArtifact 非法 draft 工件 → null; loadNovelSessionStatus 非法 status.json → null", async () => {
    fsState.fileMap.set(draftPath, JSON.stringify({ draft_id: 123 }))
    await expect(loadNovelDraftArtifact(projectPath, "conv-1")).resolves.toBeNull()

    fsState.fileMap.set(statusPath, JSON.stringify({ schema_version: "2", session_id: 1 }))
    await expect(loadNovelSessionStatus(projectPath)).resolves.toBeNull()
  })

  it("requireManagedDeepChapterDraft: accept 只接受 ready; pending 不合法", async () => {
    const session = await startDeepChapterSession({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
      resumeCheckpoint: {
        version: 1, originalRequest: "r", chapterNumber: 3, stage: "after_draft", draftContent: "d",
      },
    })
    // draft_status = pending → accept 抛 "not eligible"
    await expect(acceptDeepChapterDraft({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
      sessionId: session.session_id,
      formalChapterPath: `${normalizedProjectPath}/wiki/chapters/chapter-003.md`,
      finalChapterContent: formalDoc(3, "final chapter body"),
      writeVerifiedChapter: noopVerifiedWriter(),
    })).rejects.toThrow("Deep chapter draft is not eligible for accept in status pending.")
  })

  it("accept 无 formalChapterPath；请求的 session 不匹配时拒绝采纳", async () => {
    const session = await startDeepChapterSession({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
    })
    await completeDeepChapterSession({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
      sessionId: session.session_id,
      finalContent: "final chapter body",
      reviewResults,
      decisionGates: buildDecisionGates([], 0),
      finalConsistencyReviewed: true,
    })

    // 无 formalChapterPath（state-only 旧通道已收口）：缺正式三要素直接拒，
    // 草稿保持 ready、status 不被推进。
    await expect(acceptDeepChapterDraft({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
      sessionId: session.session_id,
    } as unknown as Parameters<typeof acceptDeepChapterDraft>[0]))
      .rejects.toThrow("Formal chapter acceptance requires")
    const draftAfterRefusal = JSON.parse(fsState.fileMap.get(draftPath)!) as Record<string, unknown>
    expect(draftAfterRefusal.draft_status).toBe("ready")

    // 重置草稿为 ready（accept 后草稿已是 accepted，先恢复才能再走决策）
    fsState.fileMap.set(draftPath, JSON.stringify({
      draft_id: "conv-1",
      conversation_id: "conv-1",
      user_request: "generate chapter 3",
      session_id: session.session_id,
      chapter_number: 3,
      draft_status: "ready",
      content: "final chapter body",
      review_results: [],
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z",
    }))

    await expect(acceptDeepChapterDraft({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
      sessionId: "totally-different-session",
      formalChapterPath: `${normalizedProjectPath}/wiki/chapters/chapter-003.md`,
      finalChapterContent: formalDoc(3, "final chapter body"),
      writeVerifiedChapter: noopVerifiedWriter(),
    })).rejects.toThrow("no longer matches")
  })

  it("accept/reject 时 draft 无 checkpoint → 回退 base.resume_checkpoint / input.resumeCheckpoint", async () => {
    // 直接构造: 手工写入 draft artifact + status.json, 让 checkpoint 链路走回退分支
    const session = await startDeepChapterSession({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
    })
    // complete 无 checkpoint → artifact.checkpoint = undefined
    await completeDeepChapterSession({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
      sessionId: session.session_id,
      finalContent: "final",
      decisionGates: buildDecisionGates([], 0),
      finalConsistencyReviewed: true,
    })
    const artifact = JSON.parse(fsState.fileMap.get(draftPath)!) as Record<string, unknown>
    expect(artifact.checkpoint).toBeUndefined()
    // status.json 带 resume_checkpoint
    const saved = JSON.parse(fsState.fileMap.get(statusPath)!) as Record<string, unknown>
    saved.resume_checkpoint = {
      version: 1, originalRequest: "r", chapterNumber: 3, stage: "after_review", reviewResults,
    }
    fsState.fileMap.set(statusPath, JSON.stringify(saved))

    const status = await acceptDeepChapterDraft({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
      sessionId: session.session_id,
      formalChapterPath: `${normalizedProjectPath}/wiki/chapters/chapter-003.md`,
      finalChapterContent: formalDoc(3, "final"),
      writeVerifiedChapter: noopVerifiedWriter(),
      resumeCheckpoint: {
        version: 1, originalRequest: "r", chapterNumber: 3, stage: "after_review", reviewResults,
      },
    })
    expect(status.resume_checkpoint?.stage).toBe("after_review")
    expect(status.draft.draft_status).toBe("accepted")
  })

  it("appendStageMetric: 无既有状态 → no-op; 有 → 追加; stage_metrics 非数组 → [] 起点; 上限 1024 shift", async () => {
    // 无既有 status.json
    fsState.fileMap.delete(statusPath)
    await expect(appendStageMetric(projectPath, { stage: "scene_breakdown", tokenCost: 10 })).resolves.toBeUndefined()
    expect(fsState.fileMap.has(statusPath)).toBe(false)

    // 有既有状态 (无 stage_metrics)
    const session = await startDeepChapterSession({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
    })
    await appendStageMetric(projectPath, { stage: "scene_breakdown", tokenCost: 10, partial: true })
    let saved = JSON.parse(fsState.fileMap.get(statusPath)!) as { stage_metrics?: StageMetricEntry[] }
    expect(saved.stage_metrics).toHaveLength(1)
    expect(saved.stage_metrics![0]!.stage).toBe("scene_breakdown")

    // stage_metrics 非数组 (旧文件) → [] 起点
    const cur = JSON.parse(fsState.fileMap.get(statusPath)!) as Record<string, unknown>
    cur.stage_metrics = "corrupted"
    fsState.fileMap.set(statusPath, JSON.stringify(cur))
    await appendStageMetric(projectPath, { stage: "write_llm", latencyMs: 5 })
    saved = JSON.parse(fsState.fileMap.get(statusPath)!) as { stage_metrics?: StageMetricEntry[] }
    expect(saved.stage_metrics).toEqual([{ stage: "write_llm", latencyMs: 5 }])

    // 上限 1024: 预填 1024 条再追加 → shift 到 1024
    const big = JSON.parse(fsState.fileMap.get(statusPath)!) as { stage_metrics?: StageMetricEntry[] }
    big.stage_metrics = Array.from({ length: 1024 }, (_, i) => ({ stage: "write_llm" as const, latencyMs: i }))
    fsState.fileMap.set(statusPath, JSON.stringify(big))
    await appendStageMetric(projectPath, { stage: "pack", chapterId: "c1" })
    saved = JSON.parse(fsState.fileMap.get(statusPath)!) as { stage_metrics?: StageMetricEntry[] }
    expect(saved.stage_metrics).toHaveLength(1024)
    expect(saved.stage_metrics![1023]!.stage).toBe("pack")
    expect(saved.stage_metrics![0]!.latencyMs).toBe(1)
    expect(session.session_id).toMatch(/^novel-/)
  })

  it("persistCheckpointBase: evidenceEntries 合并 + sessionId 不匹配抛错", async () => {
    const session = await startDeepChapterSession({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
    })
    const next = buildNextStatus(session, {
      updated_at: "2026-01-02T00:00:00.000Z",
      status: "paused",
      evidence_refs: undefined,
    })
    await persistCheckpointBase(projectPath, session.session_id, next, ["extra-evidence"])
    const saved = JSON.parse(fsState.fileMap.get(statusPath)!) as { evidence_refs: string[] }
    expect(saved.evidence_refs).toEqual(["extra-evidence"])

    // sessionId 不匹配 → 抛错
    await expect(persistCheckpointBase(projectPath, "wrong-session", next)).rejects.toThrow(
      "persistCheckpointBase 真源身份不匹配",
    )
  })

  it("computeChaseDebtState: paid/written_off 提前返回; 其他债务事件跳过; 部分/全额还款扣减", () => {
    const paid: ChaseDebt = {
      id: "d1", debt_type: "hook_strength", original_amount: 1, current_amount: 1,
      interest_rate: 0.1, source_chapter: 1, due_chapter: 5, status: "paid",
    }
    expect(computeChaseDebtState(paid, 10, [{ debt_id: "d1", event_type: "full_payment", amount: 1, chapter: 9 }])).toEqual({
      current_amount: 1, status: "paid",
    })
    const writtenOff: ChaseDebt = { ...paid, status: "written_off" }
    expect(computeChaseDebtState(writtenOff, 10, [])).toEqual({ current_amount: 1, status: "written_off" })

    // 其他债务的事件跳过 + 部分还款扣减
    const active: ChaseDebt = {
      id: "d2", debt_type: "micropayoff", original_amount: 2, current_amount: 2,
      interest_rate: 0.1, source_chapter: 1, due_chapter: 10, status: "active",
    }
    const events: ChaseDebtEvent[] = [
      { debt_id: "other", event_type: "interest_accrued", amount: 5, chapter: 2 },
      { debt_id: "d2", event_type: "interest_accrued", amount: 0.2, chapter: 2 },
      { debt_id: "d2", event_type: "partial_payment", amount: 0.5, chapter: 3 },
    ]
    const state = computeChaseDebtState(active, 3, events)
    expect(state.current_amount).toBeCloseTo(1.7)
    expect(state.status).toBe("active")

    // 全额还款 → 归零 (仍 active 因 current_amount=0)
    const fullEvents: ChaseDebtEvent[] = [{ debt_id: "d2", event_type: "full_payment", amount: 2.2, chapter: 3 }]
    expect(computeChaseDebtState(active, 3, fullEvents).current_amount).toBe(0)
  })

  it("updateChaseDebtStatus: 有 ledger → 更新匹配债务 + 追加事件 (paid/overdue/其他)", () => {
    const base: NovelSessionStatus = {
      schema_version: "1",
      session_id: "s",
      source: "deep_chapter_generation",
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z",
      status: "running",
      active_step_index: 0,
      current_task: { task_id: "t", conversation_id: "c", user_request: "r", checkpoint_stage: "started", status: "running" },
      draft: { draft_id: "d", file_path: "p", draft_status: "pending", updated_at: "2026-01-01T00:00:00.000Z" },
      decision_gates: {
        consistency: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 0 },
        anti_ai: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 0 },
        quality: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 0 },
        overall: "pass",
      },
      evidence_refs: [],
      chase_debt: {
        debts: [
          { id: "d1", debt_type: "hook_strength", original_amount: 1, current_amount: 1, interest_rate: 0.1, source_chapter: 1, due_chapter: 5, status: "active" },
          { id: "d2", debt_type: "coolpoint", original_amount: 2, current_amount: 2, interest_rate: 0.1, source_chapter: 1, due_chapter: 5, status: "active" },
        ],
        debt_events: [],
        updated_at: "2026-01-01T00:00:00.000Z",
      },
    }
    const paid = updateChaseDebtStatus(base, "d1", "paid", 6)
    expect(paid.chase_debt!.debts[0]!.status).toBe("paid")
    expect(paid.chase_debt!.debts[1]!.status).toBe("active")
    expect(paid.chase_debt!.debt_events[0]!.event_type).toBe("full_payment")

    const overdue = updateChaseDebtStatus(base, "d2", "overdue", 7)
    expect(overdue.chase_debt!.debts[1]!.status).toBe("overdue")
    expect(overdue.chase_debt!.debt_events[0]!.event_type).toBe("overdue")

    const created = updateChaseDebtStatus(base, "d1", "active", 8)
    expect(created.chase_debt!.debt_events[0]!.event_type).toBe("created")
  })
})


describe("finding-rewrite draft helpers (RPC-2 / TASK-007)", () => {
  const sessionId = "sess-t07"
  const findingId = "finding-t07"
  const chapterId = "ch-t07"

  function draftPath() {
    return novelDraftArtifactPath(normalizedProjectPath, `finding-rewrite-${sessionId}`)
  }

  it("writeFindingRewriteDraft 写入 draft_status=pending 的 draft", async () => {
    await writeFindingRewriteDraft(normalizedProjectPath, sessionId, {
      chapterId,
      originalText: "原文片段",
      replacementText: "改写片段",
      findingId,
    })
    const draft = readJson(draftPath()) as Record<string, unknown>
    expect(draft.draft_status).toBe("pending")
    expect(draft.original_text).toBe("原文片段")
    expect(draft.replacement_text).toBe("改写片段")
    expect(draft.finding_id).toBe(findingId)
  })

  it("acceptFindingRewriteDraft 改 draft_status=accepted", async () => {
    await writeFindingRewriteDraft(normalizedProjectPath, sessionId, {
      chapterId,
      originalText: "原文片段",
      replacementText: "改写片段",
      findingId,
    })
    await acceptFindingRewriteDraft(normalizedProjectPath, sessionId)
    const draft = readJson(draftPath()) as Record<string, unknown>
    expect(draft.draft_status).toBe("accepted")
  })

  it("rejectFindingRewriteDraft 改 draft_status=rejected", async () => {
    await writeFindingRewriteDraft(normalizedProjectPath, sessionId, {
      chapterId,
      originalText: "原文片段",
      replacementText: "改写片段",
      findingId,
    })
    await rejectFindingRewriteDraft(normalizedProjectPath, sessionId)
    const draft = readJson(draftPath()) as Record<string, unknown>
    expect(draft.draft_status).toBe("rejected")
  })
})

describe("S2b chase_debt 追读债务 (webnovel ChaseDebtMeta 契约移植)", () => {
  beforeEach(() => {
    fsState.fileMap.clear()
    fsState.createdDirs.clear()
    // 恢复 readFile 默认实现 (上游 "fails fast" 测试用 mockImplementation 覆盖后未还原)
    fsState.readFile.mockImplementation(async (path: string) => {
      const content = fsState.fileMap.get(path)
      if (content === undefined) {
        throw new Error(`ENOENT: ${path}`)
      }
      return content
    })
    fsState.writeFileAtomic.mockImplementation(async (path: string, content: string) => {
      fsState.fileMap.set(path, content)
    })
  })

  it("chase_debt 是 additive-optional 字段: 旧 status.json 无该字段仍可加载", async () => {
    // 模拟旧版 status.json: 用真实 start 产物去掉 chase_debt 字段 (additive 兼容)
    fsState.fileMap.delete(statusPath)
    const started = await startDeepChapterSession({
      projectPath,
      conversationId: "conv-legacy",
      userRequest: "写第一章",
      chapterNumber: 1,
    })
    expect(started.chase_debt).toBeUndefined() // 新会话默认无债务字段
    fsState.fileMap.set(statusPath, JSON.stringify(started, null, 2))
    const loaded = await loadNovelSessionStatus(normalizedProjectPath)
    expect(loaded).not.toBeNull()
    expect(loaded!.chase_debt).toBeUndefined() // additive: 无字段不填充
    expect(loaded!.schema_version).toBe("1")
  })

  it("55 W2-4: avoid_ai_summary 是 additive-optional 字段: 旧 status.json 无该字段仍可加载", async () => {
    fsState.fileMap.delete(statusPath)
    const started = await startDeepChapterSession({
      projectPath,
      conversationId: "conv-legacy-2",
      userRequest: "写第一章",
      chapterNumber: 1,
    })
    expect(started.avoid_ai_summary).toBeUndefined()
    fsState.fileMap.set(statusPath, JSON.stringify(started, null, 2))
    const loaded = await loadNovelSessionStatus(normalizedProjectPath)
    expect(loaded).not.toBeNull()
    expect(loaded!.avoid_ai_summary).toBeUndefined() // additive: 无字段不填充
    expect(loaded!.schema_version).toBe("1")
  })

  it("55 W2-4: avoid_ai_summary 写入后回读 (仅计数/类型枚举, 不含正文)", async () => {
    fsState.fileMap.delete(statusPath)
    const started = await startDeepChapterSession({
      projectPath,
      conversationId: "conv-aa",
      userRequest: "写第一章",
      chapterNumber: 1,
    })
    const withSummary = {
      ...started,
      avoid_ai_summary: {
        score: 0.42,
        label: "Mixed",
        issueCount: 3,
        issueTypes: ["repetition", "filler"],
        updatedAt: "2026-09-04T00:00:00.000Z",
      },
    }
    fsState.fileMap.set(statusPath, JSON.stringify(withSummary, null, 2))
    const loaded = await loadNovelSessionStatus(normalizedProjectPath)
    expect(loaded!.avoid_ai_summary).toEqual({
      score: 0.42,
      label: "Mixed",
      issueCount: 3,
      issueTypes: ["repetition", "filler"],
      updatedAt: "2026-09-04T00:00:00.000Z",
    })
  })

  it("chase_debt 字段可写入并在 status.json 中回读", async () => {
    const debt: ChaseDebt = {
      id: "debt-1",
      debt_type: "hook_strength",
      original_amount: 1.0,
      current_amount: 1.1,
      interest_rate: 0.1,
      source_chapter: 3,
      due_chapter: 8,
      status: "active",
    }
    fsState.fileMap.delete(statusPath)
    const started = await startDeepChapterSession({
      projectPath,
      conversationId: "conv-2",
      userRequest: "写第二章",
      chapterNumber: 2,
    })
    const withDebt: NovelSessionStatus = {
      ...started,
      chase_debt: {
        debts: [debt],
        debt_events: [{ debt_id: "debt-1", event_type: "created", amount: 1.0, chapter: 3 }],
        updated_at: "2026-01-01T00:00:00.000Z",
      },
    }
    fsState.fileMap.set(statusPath, JSON.stringify(withDebt, null, 2))
    const loaded = await loadNovelSessionStatus(normalizedProjectPath)
    expect(loaded).not.toBeNull()
    expect(loaded!.chase_debt?.debts).toHaveLength(1)
    expect(loaded!.chase_debt!.debts[0]!.debt_type).toBe("hook_strength")
    expect(loaded!.chase_debt!.debt_events[0]!.event_type).toBe("created")
  })

  it("契约区分: chase_debt (追读力债务) 与伏笔债务互不混用", () => {
    // chase_debt 只承载 hook/micropayoff/coolpoint 追读力债务;
    // 伏笔逾期由 foreshadowing-debt (related-chapters.findOverdueForeshadowing) 承载
    const debt: ChaseDebt = {
      id: "debt-2",
      debt_type: "micropayoff",
      original_amount: 2.0,
      current_amount: 2.0,
      interest_rate: 0.05,
      source_chapter: 5,
      due_chapter: 12,
      status: "active",
    }
    expect(debt.debt_type).not.toBe("foreshadowing") // 无混用
    expect(debt.debt_type).toBe("micropayoff")
  })

  it("computeChaseDebtState: 利息累加 + 到期判定 overdue", () => {
    const debt: ChaseDebt = {
      id: "debt-3",
      debt_type: "coolpoint",
      original_amount: 1.0,
      current_amount: 1.0,
      interest_rate: 0.1,
      source_chapter: 1,
      due_chapter: 5,
      status: "active",
    }
    const events: ChaseDebtEvent[] = [
      { debt_id: "debt-3", event_type: "interest_accrued", amount: 0.1, chapter: 2 },
      { debt_id: "debt-3", event_type: "interest_accrued", amount: 0.1, chapter: 3 },
    ]
    // 第 4 章: 未到期, 有利息
    const state4 = computeChaseDebtState(debt, 4, events)
    expect(state4.current_amount).toBeCloseTo(1.2)
    expect(state4.status).toBe("active")
    // 第 5 章: 到期且未偿清 → overdue
    const state5 = computeChaseDebtState(debt, 5, events)
    expect(state5.status).toBe("overdue")
  })

  it("accrueChaseDebtInterest 防重复计息 (同 debt 同章只计一次)", () => {
    const events: ChaseDebtEvent[] = [
      { debt_id: "d1", event_type: "interest_accrued", amount: 0.1, chapter: 3 },
    ]
    const first = accrueChaseDebtInterest(events, "d1", 3, 0.1)
    expect(first).toBeNull() // 已计过 → 拒绝
    const second = accrueChaseDebtInterest(events, "d1", 4, 0.1)
    expect(second).not.toBeNull() // 新章可计
    expect(second!.chapter).toBe(4)
  })

  it("updateChaseDebtStatus: 无 chase_debt 字段时安全 no-op", () => {
    const legacy: NovelSessionStatus = {
      schema_version: "1",
      session_id: "s",
      source: "deep_chapter_generation",
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z",
      status: "running",
      active_step_index: 0,
      current_task: {
        task_id: "t",
        conversation_id: "c",
        user_request: "r",
        checkpoint_stage: "started",
        status: "running",
      },
      draft: {
        draft_id: "d",
        file_path: "p",
        draft_status: "pending",
        updated_at: "2026-01-01T00:00:00.000Z",
      },
      decision_gates: {
        consistency: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 0 },
        anti_ai: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 0 },
        quality: { status: "pending", verdict: "pending", findings: [], repair_suggestions: [], retry_count: 0 },
        overall: "pending",
      },
      evidence_refs: [],
    }
    const result = updateChaseDebtStatus(legacy, "debt-x", "paid", 3)
    expect(result).toEqual(legacy) // 无字段 → 原样返回
  })

  it("buildNextStatus 支持 chase_debt 传递", () => {
    const base: NovelSessionStatus = {
      schema_version: "1",
      session_id: "s",
      source: "deep_chapter_generation",
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z",
      status: "running",
      active_step_index: 0,
      current_task: {
        task_id: "t",
        conversation_id: "c",
        user_request: "r",
        checkpoint_stage: "started",
        status: "running",
      },
      draft: {
        draft_id: "d",
        file_path: "p",
        draft_status: "pending",
        updated_at: "2026-01-01T00:00:00.000Z",
      },
      decision_gates: {
        consistency: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 0 },
        anti_ai: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 0 },
        quality: { status: "pending", verdict: "pending", findings: [], repair_suggestions: [], retry_count: 0 },
        overall: "pending",
      },
      evidence_refs: [],
    }
    const next = buildNextStatus(base, {
      updated_at: "2026-01-02T00:00:00.000Z",
      status: "paused",
      chase_debt: {
        debts: [],
        debt_events: [],
        updated_at: "2026-01-02T00:00:00.000Z",
      },
    })
    expect(next.chase_debt).toEqual({ debts: [], debt_events: [], updated_at: "2026-01-02T00:00:00.000Z" })
  })

  it("54 ④: createChaseDebtFromHook——承诺型悬念结尾创建追读债务", () => {
    const base: NovelSessionStatus = {
      schema_version: "1",
      session_id: "s",
      source: "deep_chapter_generation",
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z",
      status: "running",
      active_step_index: 0,
      current_task: { task_id: "t", conversation_id: "c", user_request: "r", checkpoint_stage: "started", status: "running" },
      draft: { draft_id: "d", file_path: "p", draft_status: "pending", updated_at: "2026-01-01T00:00:00.000Z" },
      decision_gates: {
        consistency: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 0 },
        anti_ai: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 0 },
        quality: { status: "pending", verdict: "pending", findings: [], repair_suggestions: [], retry_count: 0 },
        overall: "pending",
      },
      evidence_refs: [],
      chase_debt: { debts: [], debt_events: [], updated_at: "2026-01-01T00:00:00.000Z" },
    }
    // 承诺型悬念 → 创建
    const withDebt = createChaseDebtFromHook(base, 3, "他必须在天亮前找到真相")
    expect(withDebt.chase_debt!.debts).toHaveLength(1)
    expect(withDebt.chase_debt!.debts[0]!.debt_type).toBe("hook_strength")
    expect(withDebt.chase_debt!.debts[0]!.source_chapter).toBe(3)
    expect(withDebt.chase_debt!.debts[0]!.due_chapter).toBe(6)
    expect(withDebt.chase_debt!.debt_events[0]!.event_type).toBe("created")
    // 无承诺信号 → 不创建
    const noHook = createChaseDebtFromHook(base, 4, "夜色渐深，他合上了书。")
    expect(noHook.chase_debt!.debts).toHaveLength(0)
    // 终验 P2：同章重新生成不重复创建（按 source_chapter 去重）
    const again = createChaseDebtFromHook(withDebt, 3, "他必须在天亮前找到真相")
    expect(again.chase_debt!.debts).toHaveLength(1)
    expect(again).toBe(withDebt)
    // 无 chase_debt 字段 → 原样返回
    const { chase_debt: _cd, ...legacy } = base
    expect(createChaseDebtFromHook(legacy as NovelSessionStatus, 3, "他必须回来")).toBe(legacy)
  })

  it("54 ④: accrueAllChaseDebtInterest——既有未偿债务逐章计息 (防重复)", () => {
    const base: NovelSessionStatus = {
      schema_version: "1",
      session_id: "s",
      source: "deep_chapter_generation",
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z",
      status: "running",
      active_step_index: 0,
      current_task: { task_id: "t", conversation_id: "c", user_request: "r", checkpoint_stage: "started", status: "running" },
      draft: { draft_id: "d", file_path: "p", draft_status: "pending", updated_at: "2026-01-01T00:00:00.000Z" },
      decision_gates: {
        consistency: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 0 },
        anti_ai: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 0 },
        quality: { status: "pending", verdict: "pending", findings: [], repair_suggestions: [], retry_count: 0 },
        overall: "pending",
      },
      evidence_refs: [],
      chase_debt: {
        debts: [
          { id: "d1", debt_type: "hook_strength", original_amount: 1, current_amount: 1, interest_rate: 0.1, source_chapter: 1, due_chapter: 5, status: "active" },
          { id: "d2", debt_type: "hook_strength", original_amount: 1, current_amount: 1, interest_rate: 0.1, source_chapter: 1, due_chapter: 5, status: "paid" },
        ],
        debt_events: [],
        updated_at: "2026-01-01T00:00:00.000Z",
      },
    }
    const accrued = accrueAllChaseDebtInterest(base, 2)
    // 仅 active 债务计息; paid 跳过; 同章再调不重复计息
    expect(accrued.chase_debt!.debt_events).toHaveLength(1)
    expect(accrued.chase_debt!.debt_events[0]!.debt_id).toBe("d1")
    expect(accrued.chase_debt!.debt_events[0]!.event_type).toBe("interest_accrued")
    const again = accrueAllChaseDebtInterest(accrued, 2)
    expect(again.chase_debt!.debt_events).toHaveLength(1)
  })

  it("#201.1: bounds chase_debt records and events across 300 chapters without O(N²) bloat", () => {
    let cur: NovelSessionStatus = {
      schema_version: "1",
      session_id: "s300",
      source: "deep_chapter_generation",
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z",
      status: "running",
      active_step_index: 0,
      current_task: { task_id: "t", conversation_id: "c", user_request: "r", checkpoint_stage: "started", status: "running" },
      draft: { draft_id: "d", file_path: "p", draft_status: "pending", updated_at: "2026-01-01T00:00:00.000Z" },
      decision_gates: {
        consistency: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 0 },
        anti_ai: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 0 },
        quality: { status: "pending", verdict: "pending", findings: [], repair_suggestions: [], retry_count: 0 },
        overall: "pending",
      },
      evidence_refs: [],
      chase_debt: { debts: [], debt_events: [], updated_at: "2026-01-01T00:00:00.000Z" },
    }
    for (let ch = 1; ch <= 300; ch += 1) {
      cur = createChaseDebtFromHook(cur, ch, `第${ch}章结尾：他必须揭开真相！`)
      cur = accrueAllChaseDebtInterest(cur, ch)
    }
    const openCount = cur.chase_debt!.debts.filter((d) => d.status === "active" || d.status === "overdue").length
    expect(openCount).toBeLessThanOrEqual(20)
    expect(cur.chase_debt!.debts.length).toBeLessThanOrEqual(60)
    expect(cur.chase_debt!.debt_events.length).toBeLessThanOrEqual(200)
  })
})

describe("novel-session-status 全口径补齐：decision/fallback 分支", () => {
  const gates = {
    consistency: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 1 },
    anti_ai: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 1 },
    quality: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 1 },
    overall: "pass",
  } as const

  const readyDraftWithoutOptional = {
    draft_id: "conv-1",
    conversation_id: "conv-1",
    session_id: "draft-session",
    user_request: "generate chapter 3",
    draft_status: "ready",
    content: "final chapter body",
    review_results: [],
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
  }

  const minimalStatusJson = {
    schema_version: "1",
    session_id: "draft-session",
    status: "running",
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    active_step_index: 3,
    current_task: {
      conversation_id: "conv-1",
      user_request: "generate chapter 3",
      status: "running",
    },
    draft: {
      draft_id: "conv-1",
      file_path: draftPath,
      draft_status: "ready",
    },
    evidence_refs: [],
  }

  it("resolveStatusResumeCheckpoint: activeStepIndex 2 → after_draft; 0 → undefined", () => {
    const checkpoint = { version: 1 as const, originalRequest: "r", chapterNumber: 3, stage: "after_review" as const }
    const status2: NovelSessionStatus = {
      schema_version: "1",
      session_id: "s",
      source: "deep_chapter_generation",
      status: "running",
      created_at: "",
      updated_at: "",
      active_step_index: 2,
      current_task: {
        task_id: "t",
        conversation_id: "conv-1",
        user_request: "r",
        checkpoint_stage: "started",
        status: "running",
      },
      draft: { draft_id: "d", file_path: "/p", draft_status: "pending", updated_at: "" },
      decision_gates: {
        consistency: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 1 },
        anti_ai: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 1 },
        quality: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 1 },
        overall: "pass",
      },
      resume_checkpoint: checkpoint,
      evidence_refs: [],
    }
    expect(resolveStatusResumeCheckpoint(status2, "conv-1")?.stage).toBe("after_draft")
    const status0 = { ...status2, active_step_index: 0 }
    expect(resolveStatusResumeCheckpoint(status0, "conv-1")).toBeUndefined()
  })

  it("accept: 无既有 status 时从绑定的草稿重建会话", async () => {
    fsState.fileMap.set(draftPath, JSON.stringify({
      ...readyDraftWithoutOptional,
      chapter_number: 9,
      decision_gates: buildDecisionGates([], 0),
      adoption_gate: await passedAdoptionGate(9, "final chapter body"),
    }))
    const status = await acceptDeepChapterDraft({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 9,
      formalChapterPath: `${normalizedProjectPath}/wiki/chapters/chapter-009.md`,
      finalChapterContent: formalDoc(9, "final chapter body"),
      writeVerifiedChapter: noopVerifiedWriter(),
    })
    expect(status.session_id).toBe("draft-session")
    expect(status.current_task.chapter_number).toBe(9)
    expect(status.draft.draft_status).toBe("accepted")
  })

  it("accept: 章号未绑定的旧草稿不能由请求补写章号并采纳", async () => {
    fsState.fileMap.set(statusPath, JSON.stringify(minimalStatusJson))
    fsState.fileMap.set(draftPath, JSON.stringify(readyDraftWithoutOptional))
    await expect(acceptDeepChapterDraft({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 9,
      sessionId: "draft-session",
      formalChapterPath: `${normalizedProjectPath}/wiki/chapters/chapter-009.md`,
      finalChapterContent: formalDoc(9, "final chapter body"),
      writeVerifiedChapter: noopVerifiedWriter(),
    })).rejects.toThrow("no longer matches")
  })

  it("reject: 无既有 status → createBaseStatus; draft 无 checkpoint/字段 → 全链回退", async () => {
    fsState.fileMap.set(draftPath, JSON.stringify(readyDraftWithoutOptional))
    const status = await rejectDeepChapterDraft({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 9,
    })
    expect(status.session_id).toBe("draft-session")
    expect(status.current_task.chapter_number).toBe(9)
    expect(status.draft.draft_status).toBe("rejected")
    // checkpoint 全链为空 → base.draft.checkpoint_stage 兜底（此处 createBaseStatus 为 undefined）
    expect(status.draft.checkpoint_stage).toBeUndefined()
  })

  it("reject: 复用最小既有 status + input.resumeCheckpoint 提供 reviewResults/decisionGates", async () => {
    fsState.fileMap.set(statusPath, JSON.stringify(minimalStatusJson))
    fsState.fileMap.set(draftPath, JSON.stringify(readyDraftWithoutOptional))
    const status = await rejectDeepChapterDraft({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 9,
      sessionId: "draft-session",
      resumeCheckpoint: {
        version: 1,
        originalRequest: "generate chapter 3",
        stage: "after_review",
        reviewResults,
        decisionGates: gates as never,
      },
    })
    expect(status.session_id).toBe("draft-session")
    expect(status.current_task.chapter_number).toBe(9)
    expect(status.resume_checkpoint?.stage).toBe("after_review")
  })

  it("reject: 既有 status 带 resume_checkpoint → draft 无 checkpoint 时回退 base.resume_checkpoint", async () => {
    fsState.fileMap.set(statusPath, JSON.stringify({
      ...minimalStatusJson,
      resume_checkpoint: {
        version: 1, originalRequest: "r", chapterNumber: 3, stage: "after_review",
      },
    }))
    fsState.fileMap.set(draftPath, JSON.stringify(readyDraftWithoutOptional))
    const status = await rejectDeepChapterDraft({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 9,
      sessionId: "draft-session",
    })
    expect(status.resume_checkpoint?.stage).toBe("after_review")
    expect(status.draft.draft_status).toBe("rejected")
  })

  it("block: checkpoint 无 reviewResults/decisionGates → 空数组/base 门控兜底", async () => {
    const session = await startDeepChapterSession({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
    })
    const status = await blockDeepChapterSession({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
      sessionId: session.session_id,
      checkpoint: {
        version: 1, originalRequest: "r", chapterNumber: 3, stage: "after_draft", draftContent: "d",
      },
      errorMessage: "boom",
    })
    expect(status.status).toBe("blocked")
    expect(status.current_task.last_error).toBe("boom")
    expect(status.decision_gates.overall).toBe("pending")
    const draft = readJson(draftPath) as Record<string, unknown>
    expect(draft.review_results).toEqual([])
  })
})

describe("markSessionInterrupted (J10-02 幽灵running降级)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    fsState.fileMap.clear()
    fsState.createdDirs.clear()
    fsState.writeFilesAtomic.mockImplementation(async (files: Array<[string, string]>) => {
      for (const [path, content] of files) {
        fsState.fileMap.set(path, content)
      }
    })
    fsState.writeFileAtomic.mockImplementation(async (path: string, content: string) => {
      fsState.fileMap.set(path, content)
    })
    fsState.readFile.mockImplementation(async (path: string) => {
      const content = fsState.fileMap.get(path)
      if (content === undefined) throw new Error(`ENOENT: ${path}`)
      return content
    })
  })

  it("running → interrupted 落盘，幂等且不改draft", async () => {
    const session = await startDeepChapterSession({
      projectPath,
      conversationId: "conv-int",
      userRequest: "generate chapter 5",
      chapterNumber: 5,
    })
    expect(session.status).toBe("running")

    const marked = await markSessionInterrupted(projectPath)
    expect(marked?.status).toBe("interrupted")
    expect(marked?.current_task.status).toBe("interrupted")

    const reloaded = await loadNovelSessionStatus(projectPath)
    expect(reloaded?.status).toBe("interrupted")
    // draft 证据原样保留（可续作）
    expect(reloaded?.draft.draft_status).toBe(session.draft.draft_status)
  })

  it("paused → interrupted 落盘", async () => {
    const session = await startDeepChapterSession({
      projectPath,
      conversationId: "conv-p",
      userRequest: "generate chapter 2",
      chapterNumber: 2,
    })
    await pauseDeepChapterSession({
      projectPath,
      sessionId: session.session_id,
      conversationId: "conv-p",
      userRequest: "generate chapter 2",
      chapterNumber: 2,
      errorMessage: "user paused",
    })
    const marked = await markSessionInterrupted(projectPath)
    expect(marked?.status).toBe("interrupted")
  })

  it("completed 非活跃态 → 原样返回不写", async () => {
    const session = await startDeepChapterSession({
      projectPath,
      conversationId: "conv-c",
      userRequest: "generate chapter 1",
      chapterNumber: 1,
    })
    await completeDeepChapterSession({
      projectPath,
      sessionId: session.session_id,
      conversationId: "conv-c",
      userRequest: "generate chapter 1",
      chapterNumber: 1,
      finalContent: "chapter 1 content",
    })
    const callsBefore = fsState.writeFileAtomic.mock.calls.length
    const marked = await markSessionInterrupted(projectPath)
    expect(marked?.status).toBe("completed")
    // 幂等：completed 不触发新写入
    expect(fsState.writeFileAtomic.mock.calls.length).toBe(callsBefore)
  })

  it("无 status.json → 返回 null", async () => {
    const marked = await markSessionInterrupted(projectPath)
    expect(marked).toBeNull()
  })
})

describe("commitDraftAndStatusBatch 写入回读三态（fail-loud）", () => {
  beforeEach(() => {
    // 本文件顶层 beforeEach 只 vi.clearAllMocks（不清实现）；先恢复内存盘默认实现再覆写
    fsState.readFile.mockImplementation(async (path) => {
      const content = fsState.fileMap.get(path)
      if (content === undefined) throw new Error(`ENOENT: ${path}`)
      return content
    })
  })
  const checkpoint: DeepChapterGenerationResumeCheckpoint = {
    version: 1,
    originalRequest: "generate chapter 3",
    chapterNumber: 3,
    stage: "after_draft",
    taskBrief: "task brief",
    draftContent: "draft body",
  }

  async function startSession() {
    return startDeepChapterSession({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
    })
  }

  function persistInput(sessionId: string) {
    return {
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
      sessionId,
      checkpoint,
    }
  }

  it("回读失败（草稿文件）→ 抛错且文案含路径", async () => {
    const session = await startSession()
    let calls = 0
    fsState.readFile.mockImplementation(async (path) => {
      calls += 1
      if (calls <= 2) throw new Error(`ENOENT: ${path}`)
      throw new Error("disk gone")
    })
    await expect(persistDeepChapterCheckpoint(persistInput(session.session_id))).rejects.toThrow(
      /写入后回读失败/,
    )
  })

  it("回读非 JSON → 抛错", async () => {
    const session = await startSession()
    let calls = 0
    fsState.readFile.mockImplementation(async (path) => {
      calls += 1
      if (calls <= 2) throw new Error(`ENOENT: ${path}`)
      return "not-json{{{"
    })
    await expect(persistDeepChapterCheckpoint(persistInput(session.session_id))).rejects.toThrow(
      /不是有效 JSON/,
    )
  })

  it("回读内容与写入不一致 → 校验失败抛错", async () => {
    const session = await startSession()
    let calls = 0
    fsState.readFile.mockImplementation(async (path) => {
      calls += 1
      if (calls <= 2) throw new Error(`ENOENT: ${path}`)
      return JSON.stringify({ draft_id: "someone-else" })
    })
    await expect(persistDeepChapterCheckpoint(persistInput(session.session_id))).rejects.toThrow(
      /写入回读校验失败/,
    )
  })
})

describe("prepareDraftWrites 异会话 supersede 审计拷贝", () => {
  beforeEach(() => {
    fsState.fileMap.clear()
    fsState.createdDirs.clear()
    fsState.readFile.mockImplementation(async (path) => {
      const content = fsState.fileMap.get(path)
      if (content === undefined) throw new Error(`ENOENT: ${path}`)
      return content
    })
  })
  it("不同 sessionId 复写同草稿 → 旧稿进 superseded 审计文件", async () => {
    const session = await startDeepChapterSession({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
    })
    const checkpoint: DeepChapterGenerationResumeCheckpoint = {
      version: 1,
      originalRequest: "generate chapter 3",
      chapterNumber: 3,
      stage: "after_draft",
      taskBrief: "task brief",
      draftContent: "first body",
    }
    await persistDeepChapterCheckpoint({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
      sessionId: session.session_id,
      checkpoint,
    })
    // 异会话复写同一 conversation 草稿
    await persistDeepChapterCheckpoint({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
      sessionId: "novel-20000101-000000",
      checkpoint: { ...checkpoint, draftContent: "second body" },
    })
    const superseded = [...fsState.fileMap.keys()].filter((k) => k.includes(".superseded."))
    expect(superseded).toHaveLength(1)
    const kept = JSON.parse(fsState.fileMap.get(superseded[0]!) as string) as {
      draft_status: string
      content: string
    }
    expect(kept.draft_status).toBe("superseded")
    expect(kept.content).toBe("first body")
    const current = readJson(draftPath)
    expect(current.content).toBe("second body")
  })
})

describe("writeDraftArtifact 遗留草稿 supersede 审计拷贝（CORR-003）", () => {
  beforeEach(() => {
    fsState.fileMap.clear()
    fsState.createdDirs.clear()
    fsState.readFile.mockImplementation(async (path) => {
      const content = fsState.fileMap.get(path)
      if (content === undefined) throw new Error(`ENOENT: ${path}`)
      return content
    })
  })

  it("同 conversation 新会话带 checkpoint 启动 → 旧草稿进 superseded", async () => {
    await registerManagedCampaignDraft({
      projectPath,
      conversationId: "camp-1",
      userRequest: "campaign work",
      chapterNumber: 1,
      finalContent: "campaign body",
    })
    // sessionId 秒精度：同秒内两次新建会碰撞 → 直写旧 session 模拟异会话遗留草稿
    const campDraftPath = novelDraftArtifactPath(projectPath, "camp-1")
    const seeded = JSON.parse(fsState.fileMap.get(campDraftPath) as string) as {
      session_id: string
    }
    expect(seeded.session_id).toMatch(/^novel-/)
    seeded.session_id = "novel-20000101-000000"
    fsState.fileMap.set(campDraftPath, JSON.stringify(seeded))
    await startDeepChapterSession({
      projectPath,
      conversationId: "camp-1",
      userRequest: "different work",
      chapterNumber: 1,
      resumeCheckpoint: {
        version: 1,
        originalRequest: "different work",
        chapterNumber: 1,
        stage: "after_draft",
        taskBrief: "task brief",
        draftContent: "new body",
      },
    })
    const superseded = [...fsState.fileMap.keys()].filter((k) => k.includes(".superseded."))
    expect(superseded).toHaveLength(1)
    const kept = readJson(superseded[0]!) as { draft_status: string; content: string }
    expect(kept.draft_status).toBe("superseded")
    expect(kept.content).toBe("campaign body")
  })
})

describe("zod 加载护栏独立拒绝（manual 之外）→ 损坏保全", () => {
  beforeEach(() => {
    fsState.fileMap.clear()
    fsState.createdDirs.clear()
    fsState.readFile.mockImplementation(async (path) => {
      const content = fsState.fileMap.get(path)
      if (content === undefined) throw new Error(`ENOENT: ${path}`)
      return content
    })
  })
  it("draft_auto_arm 非法但 manual 字段全合法 → null + corrupt 兄弟文件", async () => {
    const session = await startDeepChapterSession({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
    })
    const raw = JSON.parse(fsState.fileMap.get(statusPath) as string) as Record<string, unknown>
    raw.draft_auto_arm = { armed: true }
    fsState.fileMap.set(statusPath, JSON.stringify(raw))
    void session
    const reloaded = await loadNovelSessionStatus(projectPath)
    expect(reloaded).toBeNull()
    const corruptKeys = [...fsState.fileMap.keys()].filter((k) => k.includes("status.corrupt-"))
    expect(corruptKeys).toHaveLength(1)
  })
})

describe("accept commit-discipline 缺章拒绝", () => {
  beforeEach(() => {
    fsState.fileMap.clear()
    fsState.createdDirs.clear()
    fsState.readFile.mockImplementation(async (path) => {
      const content = fsState.fileMap.get(path)
      if (content === undefined) throw new Error(`ENOENT: ${path}`)
      return content
    })
  })
  it("无章节声明的受管草稿 accept → fail-loud 拒绝", async () => {
    await registerManagedCampaignDraft({
      projectPath,
      conversationId: "camp-1",
      userRequest: "campaign work",
      chapterNumber: undefined as unknown as number,
      finalContent: "body",
    })
    const writeVerifiedChapter = noopVerifiedWriter()
    await expect(
      acceptDeepChapterDraft({
        projectPath,
        conversationId: "camp-1",
        userRequest: "campaign work",
        formalChapterPath: `${normalizedProjectPath}/wiki/chapters/chapter-001.md`,
        finalChapterContent: formalDoc(1, "body"),
        writeVerifiedChapter,
      }),
    ).rejects.toThrow(/commit-discipline/)
    expect(writeVerifiedChapter).not.toHaveBeenCalled()
  })
})

describe("appendStageMetric 非致命降级", () => {
  beforeEach(() => {
    fsState.fileMap.clear()
    fsState.createdDirs.clear()
    fsState.readFile.mockImplementation(async (path) => {
      const content = fsState.fileMap.get(path)
      if (content === undefined) throw new Error(`ENOENT: ${path}`)
      return content
    })
  })
  it("写盘失败 → 不抛错（阶段指标不阻断主链）", async () => {
    await startDeepChapterSession({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
    })
    fsState.writeFilesAtomic.mockRejectedValueOnce(new Error("disk full"))
    const entry: StageMetricEntry = { stage: "write_llm", tokenCost: 10 }
    await expect(appendStageMetric(projectPath, entry)).resolves.toBeUndefined()
    const reloaded = await loadNovelSessionStatus(projectPath)
    expect(reloaded?.stage_metrics ?? []).toEqual([])
  })
})

describe("N-5b: acceptDeepChapterDraft chase_debt 正式结算与 parseNovelDraftArtifact 双端契约", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    fsState.fileMap.clear()
    fsState.createdDirs.clear()
    fsState.readFile.mockImplementation(async (path) => {
      const content = fsState.fileMap.get(path)
      if (content === undefined) throw new Error(`ENOENT: ${path}`)
      return content
    })
    fsState.writeFileAtomic.mockImplementation(async (path, content) => {
      fsState.fileMap.set(path, content)
    })
    fsState.writeFilesAtomic.mockImplementation(async (files: Array<[string, string]>) => {
      for (const [path, content] of files) {
        fsState.fileMap.set(path, content)
      }
    })
  })

  async function seedAcceptedReadyDraftWithChaseDebt(body: string) {
    const started = await startDeepChapterSession({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
    })
    const initialChaseDebt: NonNullable<NovelSessionStatus["chase_debt"]> = {
      debts: [
        {
          id: "d-old-1",
          debt_type: "hook_strength",
          original_amount: 1,
          current_amount: 1,
          interest_rate: 0.1,
          source_chapter: 1,
          due_chapter: 5,
          status: "active",
        },
      ],
      debt_events: [
        { debt_id: "d-old-1", event_type: "created", amount: 1, chapter: 1 },
      ],
      updated_at: "2026-01-01T00:00:00.000Z",
    }
    await saveNovelSessionStatus(
      projectPath,
      buildNextStatus(started, {
        updated_at: "2026-01-01T00:00:00.000Z",
        status: started.status,
        chase_debt: initialChaseDebt,
      }),
    )
    await completeDeepChapterSession({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
      sessionId: started.session_id,
      finalContent: body,
      decisionGates: buildDecisionGates([], 0),
      finalConsistencyReviewed: true,
    })
    return { sessionId: started.session_id, initialChaseDebt }
  }

  it("acceptDeepChapterDraft 存在 chase_debt 且含承诺型钩子时原子创建新债并对旧债计息", async () => {
    const body = "前半段平静推进。临别前他低声起誓：他必须在天亮前找到真相，绝不会让秘密沉入海底。"
    const { sessionId } = await seedAcceptedReadyDraftWithChaseDebt(body)

    const accepted = await acceptDeepChapterDraft({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
      sessionId,
      formalChapterPath: `${normalizedProjectPath}/wiki/chapters/chapter-003.md`,
      finalChapterContent: formalDoc(3, body),
      writeVerifiedChapter: noopVerifiedWriter(),
    })

    const ledger = accepted.chase_debt
    expect(ledger).toBeDefined()
    expect(ledger!.debts).toHaveLength(2)
    expect(ledger!.debts[0]!.id).toBe("d-old-1")
    expect(ledger!.debts[1]).toMatchObject({
      id: "chase-3-2",
      debt_type: "hook_strength",
      source_chapter: 3,
      due_chapter: 6,
      status: "active",
      ref: "ending-hook",
    })
    expect(ledger!.debt_events).toEqual(expect.arrayContaining([
      expect.objectContaining({ debt_id: "chase-3-2", event_type: "created", chapter: 3 }),
      expect.objectContaining({ debt_id: "d-old-1", event_type: "interest_accrued", amount: 0.1, chapter: 3 }),
    ]))
    // 同步核对落盘的 status.json 与返回值同批次一致。
    const persisted = await loadNovelSessionStatus(projectPath)
    expect(persisted?.chase_debt).toEqual(ledger)
  })

  it("正式写回或持久化失败回滚时 chase_debt 原样保留不被污染", async () => {
    const body = "危局骤至，三天后他必须回来救出同伴。"
    const { sessionId, initialChaseDebt } = await seedAcceptedReadyDraftWithChaseDebt(body)

    // 场景 1：正式写回阶段抛错
    await expect(acceptDeepChapterDraft({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
      sessionId,
      formalChapterPath: `${normalizedProjectPath}/wiki/chapters/chapter-003.md`,
      finalChapterContent: formalDoc(3, body),
      writeVerifiedChapter: vi.fn(async () => {
        throw new Error("formal write failed")
      }),
    })).rejects.toThrow("formal write failed")

    const afterWriteFailure = await loadNovelSessionStatus(projectPath)
    expect(afterWriteFailure?.chase_debt).toEqual(initialChaseDebt)

    // 场景 2：批量持久化阶段失败并触发正式写回滚
    const rollback = vi.fn(async () => {})
    fsState.writeFilesAtomic.mockRejectedValueOnce(new Error("batch persist failed"))
    await expect(acceptDeepChapterDraft({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 3",
      chapterNumber: 3,
      sessionId,
      formalChapterPath: `${normalizedProjectPath}/wiki/chapters/chapter-003.md`,
      finalChapterContent: formalDoc(3, body),
      writeVerifiedChapter: vi.fn(async () => rollback),
    })).rejects.toThrow("batch persist failed")

    expect(rollback).toHaveBeenCalledOnce()
    const afterPersistFailure = await loadNovelSessionStatus(projectPath)
    expect(afterPersistFailure?.chase_debt).toEqual(initialChaseDebt)
  })

  it("损坏草稿 JSON 下 loadNovelDraftArtifact 记 warn 降级 null，写入口经 loadDraftForWrite fail-loud 拒绝覆盖", async () => {
    const brokenRaw = "{ broken"
    fsState.fileMap.set(draftPath, brokenRaw)
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
    try {
      await expect(loadNovelDraftArtifact(projectPath, "conv-1")).resolves.toBeNull()
      expect(warnSpy).toHaveBeenCalledWith(
        "Novel Session",
        expect.stringContaining("parse draft artifact JSON failed"),
        expect.objectContaining({ error: expect.any(String) }),
      )

      // 写入口 1：acceptDeepChapterDraft -> loadDraftForWrite 拒绝覆盖损坏草稿
      await expect(acceptDeepChapterDraft({
        projectPath,
        conversationId: "conv-1",
        userRequest: "generate chapter 3",
        chapterNumber: 3,
        formalChapterPath: `${normalizedProjectPath}/wiki/chapters/chapter-003.md`,
        finalChapterContent: formalDoc(3, "正文"),
        writeVerifiedChapter: noopVerifiedWriter(),
      })).rejects.toThrow("Cannot overwrite an invalid draft artifact")

      // 写入口 2：startDeepChapterSession(resumeCheckpoint) -> loadDraftForWrite 同样拒绝覆盖
      await expect(startDeepChapterSession({
        projectPath,
        conversationId: "conv-1",
        userRequest: "generate chapter 3",
        chapterNumber: 3,
        resumeCheckpoint: {
          version: 1,
          originalRequest: "generate chapter 3",
          chapterNumber: 3,
          stage: "after_draft",
          draftContent: "正文",
        },
      })).rejects.toThrow("Cannot overwrite an invalid draft artifact")

      expect(fsState.fileMap.get(draftPath)).toBe(brokenRaw)
    } finally {
      warnSpy.mockRestore()
    }
  })

  it("W2-2: completeDeepChapterSession 持久化 llm_cache_telemetry，经 load/accept 与 schema 校验正确 round-trip", async () => {
    const telemetry: LlmSessionCacheTelemetry = {
      requests: 4,
      hits: 3,
      misses: 1,
      hitRatePct: 75,
      inputTokens: 2_000,
      cachedInputTokens: 1_500,
      savedTokens: 1_500,
      savedInputPct: 75,
      totalRequests: 4,
      outputTokens: 500,
      cacheWriteTokens: 100,
      totalTokens: 2_500,
      byProvider: {},
      recordedAt: "2026-11-30T00:00:00.000Z",
    }
    const session = await startDeepChapterSession({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 8",
      chapterNumber: 8,
    })
    const completed = await completeDeepChapterSession({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 8",
      chapterNumber: 8,
      sessionId: session.session_id,
      finalContent: "chapter 8 content",
      decisionGates: buildDecisionGates([], 0),
      finalConsistencyReviewed: true,
      llmCacheTelemetry: telemetry,
    })
    expect(completed.llm_cache_telemetry).toEqual(telemetry)

    const loaded = await loadNovelSessionStatus(projectPath)
    expect(loaded?.llm_cache_telemetry).toEqual(telemetry)

    await acceptDeepChapterDraft({
      projectPath,
      conversationId: "conv-1",
      userRequest: "generate chapter 8",
      chapterNumber: 8,
      sessionId: session.session_id,
      formalChapterPath: `${normalizedProjectPath}/wiki/chapters/chapter-008.md`,
      finalChapterContent: formalDoc(8, "chapter 8 content"),
      writeVerifiedChapter: noopVerifiedWriter(),
    })
    const afterAccept = readJson(statusPath)
    expect(afterAccept.llm_cache_telemetry).toEqual(telemetry)

    expect(
      validateAndBackfillNovelSessionStatus({
        ...afterAccept,
        llm_cache_telemetry: { ...telemetry, inputTokens: -1 },
      }),
    ).toBeNull()
  })

  it("W2-2: pauseDeepChapterSession 与 blockDeepChapterSession 同样持久化 llm_cache_telemetry", async () => {
    const telemetry: LlmSessionCacheTelemetry = {
      requests: 2,
      hits: 1,
      misses: 1,
      hitRatePct: 50,
      inputTokens: 800,
      cachedInputTokens: 400,
      savedTokens: 400,
      savedInputPct: 50,
      totalRequests: 2,
      outputTokens: 160,
      cacheWriteTokens: 0,
      totalTokens: 960,
      byProvider: {},
      recordedAt: "2026-11-30T01:00:00.000Z",
    }
    const pausedSession = await startDeepChapterSession({
      projectPath,
      conversationId: "conv-pause",
      userRequest: "generate chapter 9",
      chapterNumber: 9,
    })
    const paused = await pauseDeepChapterSession({
      projectPath,
      conversationId: "conv-pause",
      userRequest: "generate chapter 9",
      chapterNumber: 9,
      sessionId: pausedSession.session_id,
      errorMessage: "timeout",
      llmCacheTelemetry: telemetry,
    })
    expect(paused.llm_cache_telemetry).toEqual(telemetry)
    expect(readJson(statusPath).llm_cache_telemetry).toEqual(telemetry)

    const blocked = await blockDeepChapterSession({
      projectPath,
      conversationId: "conv-pause",
      userRequest: "generate chapter 9",
      chapterNumber: 9,
      sessionId: pausedSession.session_id,
      errorMessage: "MANUAL_REVIEW_REQUIRED",
      llmCacheTelemetry: { ...telemetry, requests: 3, totalRequests: 3 },
    })
    expect(blocked.llm_cache_telemetry?.totalRequests).toBe(3)
    expect((readJson(statusPath).llm_cache_telemetry as { totalRequests: number }).totalRequests).toBe(3)
  })

  it("W17: subscribeStatusJson 覆盖非 Tauri 降级、事件重载通知与回调异常 non-fatal warn", async () => {
    tauriEventMocks.isTauri.mockReturnValue(false)
    const noopUnsub = await subscribeStatusJson(projectPath, vi.fn())
    expect(tauriEventMocks.listen).not.toHaveBeenCalled()
    noopUnsub()

    let listener: (() => void) | undefined
    const unlisten = vi.fn()
    tauriEventMocks.isTauri.mockReturnValue(true)
    tauriEventMocks.listen.mockImplementationOnce(async (_event, cb) => {
      listener = () => (cb as (ev: unknown) => void)({ payload: null })
      return unlisten
    })

    const onStatus = vi.fn<(_: NovelSessionStatus | null) => Promise<void>>()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("watcher callback boom"))
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
    try {
      const unsub = await subscribeStatusJson(projectPath, onStatus)
      expect(listener).toBeTypeOf("function")
      listener?.()
      await vi.waitFor(() => expect(onStatus).toHaveBeenCalledTimes(1))

      listener?.()
      await vi.waitFor(() =>
        expect(warnSpy).toHaveBeenCalledWith(
          "Novel Session",
          "status.json watcher onStatus failed (non-fatal)",
          { error: "watcher callback boom" },
        ),
      )
      unsub()
      expect(unlisten).toHaveBeenCalledTimes(1)
    } finally {
      warnSpy.mockRestore()
      tauriEventMocks.isTauri.mockReturnValue(false)
    }
  })

  it("D2.1: migrateNovelSessionStatus 支持 v0/unversioned 向前迁移且对未来 schema_version=2 拒绝覆写且不误标 corrupt", async () => {
    expect(migrateNovelSessionStatus(null)).toEqual({ status: "invalid" })
    expect(migrateNovelSessionStatus({ schema_version: true })).toEqual({ status: "invalid" })
    expect(migrateNovelSessionStatus({ schema_version: "1", session_id: "s1" })).toEqual({
      status: "ok",
      data: { schema_version: "1", session_id: "s1" },
    })
    expect(migrateNovelSessionStatus({ schema_version: "0", session_id: "s0" })).toEqual({
      status: "ok",
      data: { schema_version: "1", session_id: "s0" },
      migratedFrom: "0",
    })
    expect(migrateNovelSessionStatus({ session_id: "su" })).toEqual({
      status: "ok",
      data: { schema_version: "1", session_id: "su" },
      migratedFrom: "unversioned",
    })
    expect(migrateNovelSessionStatus({ schema_version: "2", session_id: "s2" })).toEqual({
      status: "unsupported_version",
      foundVersion: "2",
      supportedVersion: "1",
    })

    // 未来 schema_version="2" 加载返回 null、不落 .corrupt-* 备份文件，且写操作直接拒绝
    const futureRaw = JSON.stringify({
      schema_version: "2",
      session_id: "novel-future-1",
      created_at: "2026-12-18T00:00:00.000Z",
      updated_at: "2026-12-18T00:00:00.000Z",
      status: "running",
      active_step_index: 1,
      current_task: { conversation_id: "c1", user_request: "req", status: "running" },
      draft: { draft_id: "c1", file_path: "p", draft_status: "pending" },
    })
    fsState.fileMap.set(statusPath, futureRaw)
    expect(await loadNovelSessionStatus(projectPath)).toBeNull()
    expect([...fsState.fileMap.keys()].some((k) => k.includes("status.corrupt-"))).toBe(false)
    await expect(
      updateNovelSessionStatus(projectPath, (cur) => cur),
    ).rejects.toThrow(/schema_version=2/)
    await expect(
      acceptDeepChapterDraft({
        projectPath,
        conversationId: "c1",
        userRequest: "req",
        formalChapterPath: `${normalizedProjectPath}/wiki/chapters/ch1.md`,
        finalChapterContent: "body",
        writeVerifiedChapter: async () => async () => {},
      }),
    ).rejects.toThrow(/schema_version=2/)
  })

  it("D2.1: persist/complete/pause/reject 四个生命周期写入口均传递 CAS expectedContents 至 writeFilesAtomic", async () => {
    const session = await startDeepChapterSession({
      projectPath,
      conversationId: "conv-cas",
      userRequest: "write ch1",
      chapterNumber: 1,
    })
    const checkpoint: DeepChapterGenerationResumeCheckpoint = {
      version: 1,
      stage: "after_draft",
      originalRequest: "write ch1",
      taskBrief: "brief",
      draftContent: "正文草稿",
      reviewResults: [],
      retryCount: 0,
      chapterNumber: 1,
      decisionGates: buildDecisionGates([], 0),
    }

    fsState.writeFilesAtomic.mockClear()
    await persistDeepChapterCheckpoint({
      projectPath,
      conversationId: "conv-cas",
      userRequest: "write ch1",
      chapterNumber: 1,
      sessionId: session.session_id,
      checkpoint,
    })
    expect(fsState.writeFilesAtomic).toHaveBeenCalledWith(
      expect.any(Array),
      expect.arrayContaining([expect.stringContaining(session.session_id)]),
    )

    fsState.writeFilesAtomic.mockClear()
    await pauseDeepChapterSession({
      projectPath,
      conversationId: "conv-cas",
      userRequest: "write ch1",
      chapterNumber: 1,
      sessionId: session.session_id,
      checkpoint,
      errorMessage: "paused by user",
    })
    expect(fsState.writeFilesAtomic).toHaveBeenCalledWith(
      expect.any(Array),
      expect.arrayContaining([expect.stringContaining(session.session_id)]),
    )

    fsState.writeFilesAtomic.mockClear()
    await completeDeepChapterSession({
      projectPath,
      conversationId: "conv-cas",
      userRequest: "write ch1",
      chapterNumber: 1,
      sessionId: session.session_id,
      checkpoint,
      finalContent: "完稿正文",
      reviewResults: [],
      decisionGates: buildDecisionGates([], 0),
      finalConsistencyReviewed: true,
    })
    expect(fsState.writeFilesAtomic).toHaveBeenCalledWith(
      expect.any(Array),
      expect.arrayContaining([expect.stringContaining(session.session_id)]),
    )

    fsState.writeFilesAtomic.mockClear()
    await rejectDeepChapterDraft({
      projectPath,
      conversationId: "conv-cas",
      userRequest: "write ch1",
      chapterNumber: 1,
      sessionId: session.session_id,
    })
    expect(fsState.writeFilesAtomic).toHaveBeenCalledWith(
      expect.any(Array),
      expect.arrayContaining([expect.stringContaining(session.session_id)]),
    )
  })

  it("D2.1: startDeepChapterSession 与 saveNovelSessionStatus 遇未来版本或空串 schema_version 均 fail-closed 拒写", async () => {
    const futureRaw = JSON.stringify({
      schema_version: "2",
      session_id: "future-sess",
      created_at: "2026-12-01T00:00:00.000Z",
      updated_at: "2026-12-01T00:00:00.000Z",
      status: "running",
      active_step_index: 1,
      current_task: { task_id: "t", conversation_id: "c", user_request: "r", status: "running" },
      draft: { draft_id: "c", file_path: "/d.json", draft_status: "pending" },
      decision_gates: buildDecisionGates([], 0),
    })
    fsState.fileMap.set(novelSessionStatusPath(projectPath), futureRaw)
    await expect(startDeepChapterSession({
      projectPath,
      conversationId: "conv-new",
      userRequest: "write ch2",
      chapterNumber: 2,
    })).rejects.toThrow(/schema_version=2/)
    expect(fsState.fileMap.get(novelSessionStatusPath(projectPath))).toBe(futureRaw)

    const emptyVerRaw = JSON.stringify({ schema_version: "", session_id: "empty-ver" })
    fsState.fileMap.set(novelSessionStatusPath(projectPath), emptyVerRaw)
    await expect(startDeepChapterSession({
      projectPath,
      conversationId: "conv-empty",
      userRequest: "write ch2",
      chapterNumber: 2,
    })).rejects.toThrow(/schema_version=/)
    expect(fsState.fileMap.get(novelSessionStatusPath(projectPath))).toBe(emptyVerRaw)
  })

  it("D2.1: 损坏 status.json 备份超过 10 份时自动修剪最旧备份并容忍 deleteFile/listDirectory 异常", async () => {
    const dir = `${normalizedProjectPath}/.novel`
    for (let i = 0; i < 11; i++) {
      const idx = String(i).padStart(2, "0")
      fsState.fileMap.set(`${dir}/status.corrupt-2026-01-01T00-00-${idx}-000Z.json`, "{bad")
    }
    fsState.fileMap.set(novelSessionStatusPath(projectPath), "{corrupt-trigger")

    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
    const errSpy = vi.spyOn(logger, "error").mockImplementation(() => {})
    try {
      // 首次触发：11 + 1 = 12 份，应删除最旧 2 份（00 与 01），其中 00 模拟 deleteFile 失败记 warn
      fsState.deleteFile.mockRejectedValueOnce(new Error("EPERM unlink"))
      const loaded = await loadNovelSessionStatus(projectPath)
      expect(loaded).toBeNull()
      expect(warnSpy).toHaveBeenCalledWith(
        "Novel Session",
        "failed to prune aged corrupt status backup",
        expect.objectContaining({ error: "EPERM unlink" }),
      )
      expect(fsState.fileMap.has(`${dir}/status.corrupt-2026-01-01T00-00-01-000Z.json`)).toBe(false)

      // listDirectory 失败时优雅降级记 warn
      fsState.listDirectory.mockRejectedValueOnce(new Error("EACCES list"))
      await loadNovelSessionStatus(projectPath)
      expect(warnSpy).toHaveBeenCalledWith(
        "Novel Session",
        "pruneOldCorruptStatusBackups skipped",
        { error: "EACCES list" },
      )
    } finally {
      warnSpy.mockRestore()
      errSpy.mockRestore()
    }
  })

  it("D2.1: finding-rewrite 草稿状态冲突拒绝反转，且 subscribeStatusJson 忽略异项目事件", async () => {
    await writeFindingRewriteDraft(projectPath, "fr-conflict", {
      chapterId: "ch1",
      originalText: "旧句",
      replacementText: "新句",
      findingId: "f-1",
    })
    await acceptFindingRewriteDraft(projectPath, "fr-conflict")
    // 幂等重复 accept 通过
    await acceptFindingRewriteDraft(projectPath, "fr-conflict")
    // 已 accept 再 reject 触发冲突拒绝
    await expect(rejectFindingRewriteDraft(projectPath, "fr-conflict")).rejects.toThrow(
      "Finding rewrite draft status conflict: accepted -> rejected",
    )

    let rawListener: ((ev: { payload?: { projectId?: string } }) => void) | undefined
    tauriEventMocks.isTauri.mockReturnValue(true)
    tauriEventMocks.listen.mockImplementationOnce(async (_event, cb) => {
      rawListener = cb as (ev: { payload?: { projectId?: string } }) => void
      return () => {}
    })
    const onStatus = vi.fn()
    try {
      const unsub = await subscribeStatusJson(projectPath, onStatus)
      // 异项目事件直接忽略，不触发重载回调
      rawListener?.({ payload: { projectId: "E:/OtherNovel" } })
      await new Promise((r) => setTimeout(r, 20))
      expect(onStatus).not.toHaveBeenCalled()
      unsub()
    } finally {
      tauriEventMocks.isTauri.mockReturnValue(false)
    }
  })

  it("bridges external draft sync, acceptance, canon migration mode, and arc settlement wrappers", async () => {
    const wrapProjectPath = "E:/TestNovelWrap"
    await startDeepChapterSession({
      projectPath: wrapProjectPath,
      conversationId: "conv-wrap",
      userRequest: "write chapter 1",
      chapterNumber: 1,
    })

    const synced = await syncExternalDraftToSessionStatus({
      projectPath: wrapProjectPath,
      draftId: "ext_d1",
      draftPath: `${wrapProjectPath}/.qm-drafts/ext_d1.md`,
      chapterName: "第1章",
      chapterNumber: 1,
      nowIso: "2026-12-20T00:00:00.000Z",
    })
    expect(synced).not.toBeNull()

    const accepted = await markExternalDraftAcceptedInStatus({
      projectPath: wrapProjectPath,
      draftId: "ext_d1",
      formalChapterPath: `${wrapProjectPath}/wiki/chapters/第1章.md`,
      chapterNumber: 1,
      chapterName: "第1章",
      nowIso: "2026-12-20T00:05:00.000Z",
    })
    expect(accepted).not.toBeNull()

    const migrated = await setCanonMigrationMode(wrapProjectPath, "sqlite_primary", {
      createIfMissing: true,
      now: "2026-12-20T00:10:00.000Z",
    })
    expect(migrated?.canon_migration).toBe("sqlite_primary")

    const settled = await recordArcSettlement({
      projectPath: wrapProjectPath,
      settlementKey: "arc-1",
      arcReview: true,
      arcSummary: true,
      now: "2026-12-20T00:15:00.000Z",
    })
    expect(settled?.arc_settlement_completed?.["arc-1"]?.arc_review).toBe(true)
  })
})
