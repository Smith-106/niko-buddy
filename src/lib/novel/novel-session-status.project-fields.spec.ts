import { beforeEach, describe, expect, it, vi } from "vitest"
import { createBookOptimizationState, saveBookOptimizationState } from "./book-optimization/resume"
import { createBookOptimizationPresetPolicy } from "./book-optimization/types"
import { DE_AI_BATCH_SCHEMA } from "./de-ai-batch/types"
import { buildDecisionGates } from "./chapter/deep-chapter-decision-gates"
import type { DeepChapterGenerationResumeCheckpoint } from "./chapter/deep-chapter-generation"
import {
  acceptDeepChapterDraft,
  blockDeepChapterSession,
  completeDeepChapterSession,
  digestManagedDraftBody,
  loadNovelSessionStatus,
  novelDraftArtifactPath,
  novelSessionStatusPath,
  pauseDeepChapterSession,
  persistDeepChapterCheckpoint,
  rejectDeepChapterDraft,
  startDeepChapterSession,
  updateNovelSessionStatus,
  type NovelSessionStatus,
} from "./novel-session-status"
import {
  PROJECT_SCOPED_STATUS_KEYS,
  carryProjectScopedStatusFields,
  createBaseStatus,
  type ProjectScopedStatusKey,
} from "./kernel/novel-status-construction"
import { WRITE_REVIEW_SPLIT_SCHEMA } from "./chapter/write-review-split"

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
      if (content === undefined) throw new Error(`ENOENT: ${path}`)
      return content
    }),
    writeFileAtomic: vi.fn<typeof import("@/commands/fs").writeFileAtomic>(async (path, content) => {
      fileMap.set(path, content)
    }),
    writeFilesAtomic: vi.fn<typeof import("@/commands/fs").writeFilesAtomic>(
      async (files, expectedContents) => {
        if (expectedContents) {
          for (let i = 0; i < files.length; i++) {
            const current = fileMap.get(files[i][0]) ?? null
            if (current !== expectedContents[i]) {
              throw new Error(`expected bytes mismatch on '${files[i][0]}'`)
            }
          }
        }
        for (const [path, content] of files) {
          fileMap.set(path, content)
        }
      },
    ),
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
  }
})

const projectPath = "E:\\NovelProjectFields"
const normalizedProjectPath = "E:/NovelProjectFields"
const statusPath = novelSessionStatusPath(projectPath)

function formalDoc(chapterNumber: number, body: string): string {
  return `---\ntype: chapter\nchapter_number: ${chapterNumber}\nchapter_status: final\n---\n${body}`
}

function noopVerifiedWriter(): () => Promise<() => Promise<void>> {
  return vi.fn(async () => vi.fn(async () => {}))
}

function makeProjectScopedFixture(): Required<Pick<NovelSessionStatus, ProjectScopedStatusKey>> {
  const bookOpt = createBookOptimizationState({
    batchId: "book-opt-rev2-002",
    queue: [1, 2, 3],
    policy: createBookOptimizationPresetPolicy("serial_threshold_repair"),
    now: () => "2026-12-10T01:00:00.000Z",
  })
  bookOpt.perChapter[1] = {
    status: "ready",
    attempts: 1,
    retriesUsed: 0,
    draftPath: ".novel/book-optimization-drafts/1.json",
    updatedAt: "2026-12-10T01:05:00.000Z",
  }

  return {
    stage_metrics: [
      { stage: "scene_breakdown", tokenCost: 420, latencyMs: 1200, timestamp: "2026-12-10T00:10:00.000Z" },
    ],
    review_job: {
      schemaVersion: WRITE_REVIEW_SPLIT_SCHEMA,
      phase: "running",
      chapterNumber: 4,
      writeReadyAt: "2026-12-10T00:30:00.000Z",
      reviewQueuedAt: "2026-12-10T00:30:01.000Z",
      reviewStartedAt: "2026-12-10T00:30:05.000Z",
      blocksWrite: false,
      productHardGate: false,
      note: "six-dim worker in flight",
    },
    chase_debt: {
      debts: [
        {
          id: "debt-existing-1",
          debt_type: "hook_strength",
          original_amount: 1,
          current_amount: 1.1,
          interest_rate: 0.1,
          source_chapter: 2,
          due_chapter: 6,
          status: "active",
        },
      ],
      debt_events: [
        { debt_id: "debt-existing-1", event_type: "created", amount: 1, chapter: 2 },
      ],
      updated_at: "2026-12-10T00:20:00.000Z",
    },
    de_ai_batch: {
      schemaVersion: DE_AI_BATCH_SCHEMA,
      batchId: "deai-batch-1",
      phase: "paused",
      concurrency: 2,
      genre: "玄幻",
      startedAt: "2026-12-10T00:15:00.000Z",
      updatedAt: "2026-12-10T00:25:00.000Z",
      queue: [2, 3],
      perChapter: {
        1: { status: "ready", attempts: 1, draftPath: ".novel/de-ai-batch-drafts/1.json" },
      },
    },
    book_optimization: bookOpt,
    route_shell_mode: "route",
    canon_migration: "dual",
    anti_ai_mode: "block",
    external_draft_revisions: { "chapter:5": 2 },
    external_draft_states: {
      "ext-ch-5": {
        draft_id: "ext-ch-5",
        file_path: `${normalizedProjectPath}/.qm-drafts/ext-ch-5.md`,
        chapter_name: "第5章",
        chapter_number: 5,
        target_key: "chapter:5",
        draft_status: "pending",
        decision_gates: buildDecisionGates([], 0),
        revision_round: 2,
        updated_at: "2026-12-10T00:40:00.000Z",
      },
    },
    external_draft_fuse_extensions: { "chapter:5": 5 },
    external_draft_review_history: {
      "chapter:5": [
        { round: 1, p0Passed: true, overallScore: 8.6, updatedAt: "2026-12-10T00:41:00.000Z" },
      ],
    },
    pending_rewrites: [2, 4],
    review_interval: 5,
    last_global_review_chapter: 10,
    arc_settlement_completed: {
      "chapter:10": {
        arc_review: true,
        arc_summary: true,
        updated_at: "2026-12-10T00:45:00.000Z",
      },
    },
    book_completed: false,
  }
}

function makeTransientFieldsFixture(): Pick<
  NovelSessionStatus,
  "dimension_results" | "llm_cache_telemetry" | "avoid_ai_summary" | "step_digest" | "draft_auto_arm"
> {
  return {
    dimension_results: {
      character: {
        dimensionKey: "character",
        score: 8.6,
        status: "pass",
        summary: "stale session character review",
        thinking: "",
        issues: [],
      },
    },
    llm_cache_telemetry: {
      requests: 3,
      hits: 2,
      misses: 1,
      hitRatePct: 66.7,
      inputTokens: 1200,
      cachedInputTokens: 800,
      savedTokens: 800,
      savedInputPct: 66.7,
      totalRequests: 3,
      outputTokens: 300,
      cacheWriteTokens: 0,
      totalTokens: 1500,
      byProvider: {},
      recordedAt: "2026-12-10T00:50:00.000Z",
    },
    avoid_ai_summary: {
      score: 0.25,
      label: "Clean",
      issueCount: 1,
      issueTypes: ["filler"],
      updatedAt: "2026-12-10T00:50:00.000Z",
    },
    step_digest: "stale-step-digest-sha256",
    draft_auto_arm: {
      armed: true,
      target: "ready",
      reason: "gates_passed",
      decidedAt: "2026-12-10T00:50:00.000Z",
      gateSnapshot: { consistency: "pass", anti_ai: "pass", quality: "pass" },
    },
  }
}

function expectProjectFieldsPreserved(
  actual: NovelSessionStatus | null,
  expected: Required<Pick<NovelSessionStatus, ProjectScopedStatusKey>>,
  options: { skipChaseDebt?: boolean; skipReviewJob?: boolean } = {},
): void {
  expect(actual).not.toBeNull()
  expect(actual!.stage_metrics).toEqual(expected.stage_metrics)
  if (!options.skipReviewJob) {
    expect(actual!.review_job).toEqual(expected.review_job)
  }
  if (!options.skipChaseDebt) {
    expect(actual!.chase_debt).toEqual(expected.chase_debt)
  }
  expect(actual!.de_ai_batch).toEqual(expected.de_ai_batch)
  expect(actual!.book_optimization).toEqual(expected.book_optimization)
  expect(actual!.route_shell_mode).toBe(expected.route_shell_mode)
  expect(actual!.canon_migration).toBe(expected.canon_migration)
  expect(actual!.anti_ai_mode).toBe(expected.anti_ai_mode)
  expect(actual!.external_draft_revisions).toEqual(expected.external_draft_revisions)
  expect(actual!.external_draft_states).toEqual(expected.external_draft_states)
  expect(actual!.external_draft_fuse_extensions).toEqual(expected.external_draft_fuse_extensions)
  expect(actual!.external_draft_review_history).toEqual(expected.external_draft_review_history)
  expect(actual!.pending_rewrites).toEqual(expected.pending_rewrites)
  expect(actual!.review_interval).toBe(expected.review_interval)
  expect(actual!.last_global_review_chapter).toBe(expected.last_global_review_chapter)
  expect(actual!.arc_settlement_completed).toEqual(expected.arc_settlement_completed)
  expect(actual!.book_completed).toBe(expected.book_completed)
}

function expectTransientFieldsCleared(actual: NovelSessionStatus | null): void {
  expect(actual).not.toBeNull()
  expect(actual!.dimension_results).toBeUndefined()
  expect(actual!.llm_cache_telemetry).toBeUndefined()
  expect(actual!.avoid_ai_summary).toBeUndefined()
  expect(actual!.step_digest).toBeUndefined()
  expect(actual!.draft_auto_arm).toBeUndefined()
}

describe("REV2-002: carryProjectScopedStatusFields & createBaseStatus unit contracts", () => {
  it("returns base without adding undefined project keys when existing is null or undefined", () => {
    const fresh = createBaseStatus(
      { projectPath, conversationId: "conv-new", userRequest: "写第1章", chapterNumber: 1 },
      "sess-new",
      "2026-12-11T00:00:00.000Z",
      novelDraftArtifactPath(projectPath, "conv-new"),
      null,
    )
    for (const key of PROJECT_SCOPED_STATUS_KEYS) {
      expect(Object.prototype.hasOwnProperty.call(fresh, key)).toBe(false)
    }
    expect(carryProjectScopedStatusFields(undefined, fresh)).toBe(fresh)
    expect(carryProjectScopedStatusFields(null, fresh)).toBe(fresh)
  })

  it("carries every PROJECT_SCOPED_STATUS_KEYS field without leaking session-scoped transient fields", () => {
    const projectFields = makeProjectScopedFixture()
    const transientFields = makeTransientFieldsFixture()
    const existing: NovelSessionStatus = {
      ...createBaseStatus(
        { projectPath, conversationId: "conv-old", userRequest: "旧任务", chapterNumber: 2 },
        "sess-old",
        "2026-12-10T00:00:00.000Z",
        novelDraftArtifactPath(projectPath, "conv-old"),
      ),
      status: "completed",
      active_step_index: 5,
      evidence_refs: ["/old/evidence.md"],
      ...projectFields,
      ...transientFields,
    }

    const fresh = createBaseStatus(
      { projectPath, conversationId: "conv-next", userRequest: "写第6章", chapterNumber: 6 },
      "sess-next",
      "2026-12-11T00:00:00.000Z",
      novelDraftArtifactPath(projectPath, "conv-next"),
      existing,
    )

    expect(fresh.session_id).toBe("sess-next")
    expect(fresh.status).toBe("running")
    expect(fresh.current_task.conversation_id).toBe("conv-next")
    expect(fresh.current_task.chapter_number).toBe(6)
    expect(fresh.draft.draft_id).toBe("conv-next")
    expect(fresh.draft.draft_status).toBe("pending")
    expect(fresh.evidence_refs).toEqual([])
    expectProjectFieldsPreserved(fresh, projectFields)
    expectTransientFieldsCleared(fresh)
  })

  it("preserves explicit base overrides (including falsy 0 / false / []) over existing values", () => {
    const projectFields = makeProjectScopedFixture()
    projectFields.book_completed = true
    const existing: NovelSessionStatus = {
      ...createBaseStatus(
        { projectPath, conversationId: "conv-old", userRequest: "旧任务", chapterNumber: 2 },
        "sess-old",
        "2026-12-10T00:00:00.000Z",
        novelDraftArtifactPath(projectPath, "conv-old"),
      ),
      ...projectFields,
    }
    const baseWithOverrides: NovelSessionStatus = {
      ...createBaseStatus(
        { projectPath, conversationId: "conv-override", userRequest: "写第7章", chapterNumber: 7 },
        "sess-override",
        "2026-12-11T00:00:00.000Z",
        novelDraftArtifactPath(projectPath, "conv-override"),
      ),
      book_completed: false,
      review_interval: 0,
      last_global_review_chapter: 0,
      pending_rewrites: [],
      anti_ai_mode: "warn",
    }

    const merged = carryProjectScopedStatusFields(existing, baseWithOverrides)
    expect(merged.book_completed).toBe(false)
    expect(merged.review_interval).toBe(0)
    expect(merged.last_global_review_chapter).toBe(0)
    expect(merged.pending_rewrites).toEqual([])
    expect(merged.anti_ai_mode).toBe("warn")
    expect(merged.book_optimization).toEqual(projectFields.book_optimization)
    expect(merged.route_shell_mode).toBe("route")
    expect(merged.canon_migration).toBe("dual")
  })
})

describe("REV2-002: deep chapter session creation & fallback paths preserve project-scoped fields", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    fsState.fileMap.clear()
    fsState.createdDirs.clear()
  })

  async function seedBookOptimizationBootstrapWithProjectFields(): Promise<
    Required<Pick<NovelSessionStatus, ProjectScopedStatusKey>>
  > {
    const projectFields = makeProjectScopedFixture()
    const transientFields = makeTransientFieldsFixture()

    // 1. 真实走 book-optimization-bootstrap 路径初始化 idle status.json
    const saved = await saveBookOptimizationState(projectPath, projectFields.book_optimization)
    expect(saved).toBe(true)

    const bootstrapped = await loadNovelSessionStatus(projectPath)
    expect(bootstrapped?.status).toBe("idle")
    expect(bootstrapped?.current_task.conversation_id).toBe("book-optimization-bootstrap")
    expect(bootstrapped?.draft.draft_id).toBe("book-optimization-bootstrap")

    // 2. 在同一份 .novel/status.json 上补齐其余项目级字段与待隔离的旧会话瞬时字段
    await updateNovelSessionStatus(projectPath, (current) => {
      if (!current) return null
      return {
        ...current,
        ...projectFields,
        ...transientFields,
      }
    })
    return projectFields
  }

  it("book-optimization-bootstrap -> startDeepChapterSession (fresh & resumeCheckpoint) preserves all project-scoped fields", async () => {
    const projectFields = await seedBookOptimizationBootstrapWithProjectFields()

    // 无 resumeCheckpoint 路径（走 writeNovelSessionStatusUnlocked）
    const started = await startDeepChapterSession({
      projectPath,
      conversationId: "conv-ch-6",
      userRequest: "撰写第6章",
      chapterNumber: 6,
    })
    expect(started.status).toBe("running")
    expect(started.current_task.conversation_id).toBe("conv-ch-6")
    expectProjectFieldsPreserved(started, projectFields)
    expectTransientFieldsCleared(started)

    const persistedAfterStart = await loadNovelSessionStatus(projectPath)
    expectProjectFieldsPreserved(persistedAfterStart, projectFields)
    expectTransientFieldsCleared(persistedAfterStart)

    // 带 resumeCheckpoint 路径（走 persistCheckpointBaseWithinLock）
    const resumeCheckpoint: DeepChapterGenerationResumeCheckpoint = {
      version: 1,
      originalRequest: "撰写第7章",
      chapterNumber: 7,
      stage: "after_draft",
      draftContent: "第七章初稿正文",
    }
    const startedWithResume = await startDeepChapterSession({
      projectPath,
      conversationId: "conv-ch-7",
      userRequest: "撰写第7章",
      chapterNumber: 7,
      resumeCheckpoint,
    })
    expect(startedWithResume.status).toBe("running")
    expect(startedWithResume.current_task.chapter_number).toBe(7)
    expectProjectFieldsPreserved(startedWithResume, projectFields)
    expectTransientFieldsCleared(startedWithResume)

    const persistedAfterResume = await loadNovelSessionStatus(projectPath)
    expectProjectFieldsPreserved(persistedAfterResume, projectFields)
    expectTransientFieldsCleared(persistedAfterResume)
  })

  it("persistDeepChapterCheckpoint with !isSameSessionBase preserves all project-scoped fields", async () => {
    const projectFields = await seedBookOptimizationBootstrapWithProjectFields()
    const checkpoint: DeepChapterGenerationResumeCheckpoint = {
      version: 1,
      originalRequest: "撰写第6章",
      chapterNumber: 6,
      stage: "after_draft",
      draftContent: "第六章初稿内容",
    }

    const next = await persistDeepChapterCheckpoint({
      projectPath,
      conversationId: "conv-persist-fallback",
      userRequest: "撰写第6章",
      chapterNumber: 6,
      sessionId: "sess-foreign-persist",
      checkpoint,
    })

    expect(next.session_id).toBe("sess-foreign-persist")
    expect(next.status).toBe("running")
    expectProjectFieldsPreserved(next, projectFields)
    expectTransientFieldsCleared(next)

    const reloaded = await loadNovelSessionStatus(projectPath)
    expectProjectFieldsPreserved(reloaded, projectFields)
    expectTransientFieldsCleared(reloaded)
  })

  it("completeDeepChapterSession with !isSameSessionBase preserves all project-scoped fields", async () => {
    const projectFields = await seedBookOptimizationBootstrapWithProjectFields()

    const completed = await completeDeepChapterSession({
      projectPath,
      conversationId: "conv-complete-fallback",
      userRequest: "撰写第6章",
      chapterNumber: 6,
      sessionId: "sess-foreign-complete",
      finalContent: "第六章成稿正文",
      decisionGates: buildDecisionGates([], 0),
      finalConsistencyReviewed: true,
    })

    expect(completed.session_id).toBe("sess-foreign-complete")
    expect(completed.status).toBe("completed")
    expect(completed.draft.draft_status).toBe("ready")
    expectProjectFieldsPreserved(completed, projectFields, { skipReviewJob: true })
    // review_job 在结转后的基线上推进为新章 queued，而不是从空态凭空重建丢弃历史时间戳
    expect(completed.review_job).toMatchObject({
      phase: "queued",
      chapterNumber: 6,
      reviewStartedAt: projectFields.review_job.reviewStartedAt,
    })
    expectTransientFieldsCleared(completed)

    const reloaded = await loadNovelSessionStatus(projectPath)
    expectProjectFieldsPreserved(reloaded, projectFields, { skipReviewJob: true })
    expectTransientFieldsCleared(reloaded)
  })

  it("pauseDeepChapterSession and blockDeepChapterSession with !isSameSessionBase preserve all project-scoped fields", async () => {
    const projectFields = await seedBookOptimizationBootstrapWithProjectFields()

    const paused = await pauseDeepChapterSession({
      projectPath,
      conversationId: "conv-pause-fallback",
      userRequest: "撰写第6章",
      chapterNumber: 6,
      sessionId: "sess-foreign-pause",
      errorMessage: "temporary timeout",
    })
    expect(paused.session_id).toBe("sess-foreign-pause")
    expect(paused.status).toBe("paused")
    expectProjectFieldsPreserved(paused, projectFields)
    expectTransientFieldsCleared(paused)
    expectProjectFieldsPreserved(await loadNovelSessionStatus(projectPath), projectFields)

    const blocked = await blockDeepChapterSession({
      projectPath,
      conversationId: "conv-block-fallback",
      userRequest: "撰写第6章",
      chapterNumber: 6,
      sessionId: "sess-foreign-block",
      errorMessage: "MANUAL_REVIEW_REQUIRED",
    })
    expect(blocked.session_id).toBe("sess-foreign-block")
    expect(blocked.status).toBe("blocked")
    expectProjectFieldsPreserved(blocked, projectFields)
    expectTransientFieldsCleared(blocked)
    expectProjectFieldsPreserved(await loadNovelSessionStatus(projectPath), projectFields)
  })

  it("resolveDecisionBaseStatus fallback on acceptDeepChapterDraft & rejectDeepChapterDraft preserves project-scoped fields", async () => {
    const projectFields = await seedBookOptimizationBootstrapWithProjectFields()
    const body = "第六章终稿正文。临走前他起誓：三日内必将真相公之于众。"
    const gates = buildDecisionGates([], 0)
    const acceptDraftPath = novelDraftArtifactPath(projectPath, "conv-accept-fallback")
    const rejectDraftPath = novelDraftArtifactPath(projectPath, "conv-reject-fallback")

    // 写入两份归属不同历史 session_id 的 ready 草稿（与当前 status.json 的 bootstrap session_id 不匹配）
    fsState.fileMap.set(
      acceptDraftPath,
      JSON.stringify({
        draft_id: "conv-accept-fallback",
        session_id: "sess-old-draft-accept",
        conversation_id: "conv-accept-fallback",
        source_task_id: "tsk-conv-accept-fallback",
        user_request: "撰写第6章",
        chapter_number: 6,
        draft_status: "ready",
        content: body,
        review_results: [],
        decision_gates: gates,
        adoption_gate: {
          status: "passed",
          bodySha256: await digestManagedDraftBody(6, body),
        },
        created_at: "2026-12-10T00:00:00.000Z",
        updated_at: "2026-12-10T00:00:00.000Z",
      }),
    )

    const accepted = await acceptDeepChapterDraft({
      projectPath,
      conversationId: "conv-accept-fallback",
      userRequest: "撰写第6章",
      chapterNumber: 6,
      formalChapterPath: `${normalizedProjectPath}/wiki/chapters/chapter-006.md`,
      finalChapterContent: formalDoc(6, body),
      writeVerifiedChapter: noopVerifiedWriter(),
    })

    expect(accepted.session_id).toBe("sess-old-draft-accept")
    expect(accepted.draft.draft_status).toBe("accepted")
    expectProjectFieldsPreserved(accepted, projectFields, { skipChaseDebt: true })
    // 原有 chase_debt 必须被结转并在其上计息，而非清空重建
    expect(accepted.chase_debt?.debts.some((d) => d.id === "debt-existing-1")).toBe(true)
    expectTransientFieldsCleared(accepted)

    const persistedAfterAccept = await loadNovelSessionStatus(projectPath)
    expectProjectFieldsPreserved(persistedAfterAccept, projectFields, { skipChaseDebt: true })
    expect(persistedAfterAccept?.chase_debt?.debts.some((d) => d.id === "debt-existing-1")).toBe(true)

    // 再用另一份不匹配当前 session_id 的草稿触发 rejectDeepChapterDraft 的 resolveDecisionBaseStatus 兜底
    fsState.fileMap.set(
      rejectDraftPath,
      JSON.stringify({
        draft_id: "conv-reject-fallback",
        session_id: "sess-old-draft-reject",
        conversation_id: "conv-reject-fallback",
        source_task_id: "tsk-conv-reject-fallback",
        user_request: "撰写第7章",
        chapter_number: 7,
        draft_status: "ready",
        content: "第七章待拒稿正文",
        review_results: [],
        decision_gates: gates,
        created_at: "2026-12-10T00:00:00.000Z",
        updated_at: "2026-12-10T00:00:00.000Z",
      }),
    )

    const expectedAfterAccept = persistedAfterAccept!
    const rejected = await rejectDeepChapterDraft({
      projectPath,
      conversationId: "conv-reject-fallback",
      userRequest: "撰写第7章",
      chapterNumber: 7,
    })

    expect(rejected.session_id).toBe("sess-old-draft-reject")
    expect(rejected.draft.draft_status).toBe("rejected")
    expectProjectFieldsPreserved(rejected, {
      ...projectFields,
      chase_debt: expectedAfterAccept.chase_debt!,
    })
    expectTransientFieldsCleared(rejected)

    const persistedAfterReject = await loadNovelSessionStatus(projectPath)
    expectProjectFieldsPreserved(persistedAfterReject, {
      ...projectFields,
      chase_debt: expectedAfterAccept.chase_debt!,
    })
    expectTransientFieldsCleared(persistedAfterReject)
    expect(fsState.fileMap.has(statusPath)).toBe(true)
  })
})
