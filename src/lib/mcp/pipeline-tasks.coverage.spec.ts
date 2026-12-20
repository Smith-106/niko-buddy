// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT
// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from "vitest"
import type { DeepChapterGenerationResult } from "@/lib/novel/chapter"
import { createDirectorPipeline } from "@/lib/novel/director"
import type { WorkflowConfig } from "@/lib/novel/control-plane/workflow-config-store"

const mocked = vi.hoisted(() => ({
  runDeepChapterGeneration: vi.fn(),
  loadWorkflowConfig: vi.fn<() => Promise<WorkflowConfig | null>>(async () => null),
  decideDraftAdoptionGate: vi.fn(() => "passed" as const),
  loadDirectorPersisted: vi.fn(),
  saveDirectorPersisted: vi.fn(async () => {}),
  buildStageJournalRuntime: vi.fn(() => ({ record: vi.fn() })),
  advanceDirectorToStall: vi.fn(),
  generateOutlineFile: vi.fn(),
  generateOutlineFileMultiAgent: vi.fn(),
  refreshProjectState: vi.fn(async () => {}),
  writeChapterDraft: vi.fn(async (pp: string, params: { chapterName: string; content: string }) => ({
    draftId: "draft_cov",
    chapterName: params.chapterName,
    path: `${pp}/.qm-drafts/draft_cov.md`,
    chars: params.content.length,
    note: "",
  })),
  getState: vi.fn(),
}))

vi.mock("@/lib/novel/chapter", () => ({
  runDeepChapterGeneration: mocked.runDeepChapterGeneration,
  decideDraftAdoptionGate: mocked.decideDraftAdoptionGate,
}))

vi.mock("@/lib/novel/pipeline", async () => {
  const wf = await import("@/lib/novel/control-plane/workflow-config-store")
  return {
    loadWorkflowConfig: mocked.loadWorkflowConfig,
    resolveEffectiveWorkflowNovelConfig: wf.resolveEffectiveWorkflowNovelConfig,
    buildStageJournalRuntime: mocked.buildStageJournalRuntime,
  }
})

vi.mock("@/lib/novel/director", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/director")>()
  return {
    ...actual,
    loadDirectorPersisted: mocked.loadDirectorPersisted,
    saveDirectorPersisted: mocked.saveDirectorPersisted,
    advanceDirectorToStall: mocked.advanceDirectorToStall,
    generateOutlineFile: mocked.generateOutlineFile,
    generateOutlineFileMultiAgent: mocked.generateOutlineFileMultiAgent,
  }
})

vi.mock("@/lib/project-refresh", () => ({
  refreshProjectState: mocked.refreshProjectState,
}))

vi.mock("./draft-actions", () => ({
  writeChapterDraft: mocked.writeChapterDraft,
}))

vi.mock("@/lib/novel/host-port", () => ({
  getWikiStorePort: () => ({ getState: mocked.getState }),
}))

import {
  getPipelineTask,
  resetPipelineTasks,
  startDirectorAdvanceTask,
  startOutlineGenerationTask,
  startPipelineBatch,
  startPipelineTask,
} from "./pipeline-tasks"

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 10))

function makeDoneResult(finalContent = "章节正文"): DeepChapterGenerationResult {
  const gate = {
    status: "passed" as const,
    verdict: "pass" as const,
    findings: [],
    repair_suggestions: [],
    retry_count: 0,
  }
  return {
    finalContent,
    taskBrief: "brief",
    draftContent: "draft",
    reviewResults: [],
    revised: false,
    decisionGates: { consistency: gate, anti_ai: gate, quality: gate, overall: "pass" },
    manualReviewRequired: false,
    retryCount: 0,
    partial: false,
    partialReason: null,
    finalConsistencyReviewed: true,
  }
}

beforeEach(() => {
  resetPipelineTasks()
  vi.clearAllMocks()
  mocked.getState.mockReturnValue({
    project: { path: "/proj" },
    llmConfig: { apiKey: "sk-test" },
    novelConfig: {},
  })
  mocked.loadWorkflowConfig.mockResolvedValue(null)
  mocked.loadDirectorPersisted.mockResolvedValue({
    fileVersion: 1,
    state: createDirectorPipeline(),
    ideaInput: { title: "书", genre: "悬疑", coreConflict: "冲突" },
  })
  mocked.generateOutlineFile.mockResolvedValue({
    outlinePath: "/proj/wiki/outlines/main.md",
    content: "# 大纲",
  })
  mocked.generateOutlineFileMultiAgent.mockResolvedValue({
    outlinePath: "/proj/wiki/outlines/multi.md",
    content: "# 多智能体大纲",
  })
})

describe("pipeline-tasks — checkpoint 缺省 stage、批量边界、导演推进与大纲生成覆盖", () => {
  it("onCheckpoint 缺省 stage 时保留当前阶段，且批量接口覆盖非数组、null 项、无章号与中途上下文失效", async () => {
    mocked.runDeepChapterGeneration.mockImplementationOnce(
      async (_input: unknown, opts: { onCheckpoint?: (cp: { stage?: string }) => void }) => {
        opts.onCheckpoint?.({})
        return makeDoneResult("正文A")
      },
    )
    const single = startPipelineTask({ userRequest: "写序章" })
    expect(single.ok).toBe(true)
    await flush()
    if (single.ok) {
      expect(getPipelineTask(single.taskId)?.status).toBe("done")
    }

    expect(startPipelineBatch({ requests: "bad" }).ok).toBe(false)
    const nullItem = startPipelineBatch({ requests: [null] })
    expect(nullItem.ok).toBe(false)
    if (!nullItem.ok) expect(nullItem.error).toContain("requests[0]")

    // 正常批量且省略 chapterNumber -> 返回 chapterNumber: null
    mocked.runDeepChapterGeneration.mockResolvedValue(makeDoneResult("批量正文"))
    const batchOk = startPipelineBatch({ requests: [{ userRequest: "无章号章节" }] })
    expect(batchOk.ok).toBe(true)
    if (batchOk.ok) {
      expect(batchOk.tasks[0]?.chapterNumber).toBeNull()
    }
    await flush()

    // 批内第 2 项起任务时 apiKey 失效 -> 触发 !started.ok 分支
    const validState = { project: { path: "/proj" }, llmConfig: { apiKey: "sk-test" }, novelConfig: {} }
    const noKeyState = { project: { path: "/proj" }, llmConfig: null, novelConfig: {} }
    mocked.getState
      .mockReturnValueOnce(validState) // startPipelineBatch 预检
      .mockReturnValueOnce(validState) // 第 1 个 startPipelineTask
      .mockReturnValueOnce(noKeyState) // 第 2 个 startPipelineTask
    const midFail = startPipelineBatch({
      requests: [{ userRequest: "第一章", chapterNumber: 1 }, { userRequest: "第二章", chapterNumber: 2 }],
    })
    expect(midFail.ok).toBe(false)
    if (!midFail.ok) expect(midFail.error).toContain("已启动 1 个")
    await flush()
  })

  it("startDirectorAdvanceTask 覆盖字符串数字参数、brief/targetVolumes 透传、四类 steps 终态与容量上限", async () => {
    expect(startDirectorAdvanceTask({ maxPhases: "5" }).ok).toBe(false)
    expect(startDirectorAdvanceTask({ targetVolumes: "31" }).ok).toBe(false)

    // 1. 含 brief 与 targetVolumes，且成功推进 1 步
    mocked.advanceDirectorToStall.mockResolvedValueOnce({
      state: { ...createDirectorPipeline(), currentPhase: "world" },
      steps: [{ advanced: true, completed: false }],
    })
    const t1 = startDirectorAdvanceTask({
      maxPhases: "2",
      brief: "  强化悬疑氛围  ",
      targetVolumes: "6",
    })
    expect(t1.ok).toBe(true)
    await flush()
    expect(mocked.advanceDirectorToStall).toHaveBeenCalledWith(
      "/proj",
      expect.any(Object),
      expect.objectContaining({ brief: "强化悬疑氛围", targetVolumes: 6 }),
      expect.objectContaining({ maxSteps: 2 }),
    )
    if (t1.ok) {
      expect(getPipelineTask(t1.taskId)).toMatchObject({
        status: "done",
        phase: "world",
        advanced: true,
        advancedCount: 1,
      })
    }

    // 2. 空白 brief / 省略 targetVolumes，steps 为空（!last）
    mocked.advanceDirectorToStall.mockResolvedValueOnce({
      state: createDirectorPipeline(),
      steps: [],
    })
    const t2 = startDirectorAdvanceTask({ brief: "   " })
    expect(t2.ok).toBe(true)
    await flush()
    if (t2.ok) {
      expect(getPipelineTask(t2.taskId)).toMatchObject({ status: "done", advanced: false, advancedCount: 0 })
    }

    // 3. last.completed === true 且 last.advanced === false -> 仍视为 done
    mocked.advanceDirectorToStall.mockResolvedValueOnce({
      state: createDirectorPipeline(),
      steps: [{ advanced: false, completed: true }],
    })
    const t3 = startDirectorAdvanceTask({})
    expect(t3.ok).toBe(true)
    await flush()
    if (t3.ok) {
      expect(getPipelineTask(t3.taskId)?.status).toBe("done")
    }

    // 4. last 存在且未完成未推进 -> PipelineTaskError（阶段门未通过）
    mocked.advanceDirectorToStall.mockResolvedValueOnce({
      state: createDirectorPipeline(),
      steps: [{ advanced: false, completed: false }],
    })
    const t4 = startDirectorAdvanceTask({})
    expect(t4.ok).toBe(true)
    await flush()
    if (t4.ok) {
      const snap = getPipelineTask(t4.taskId)
      expect(snap?.status).toBe("failed")
      expect(snap?.error).toContain("阶段门未通过")
    }
  })

  it("startOutlineGenerationTask 覆盖非字符串 prompt、单/多智能体分支，以及 32 并发任务容量拒绝", async () => {
    expect(startOutlineGenerationTask({ prompt: 123 }).ok).toBe(false)

    const single = startOutlineGenerationTask({ prompt: "生成悬疑大纲" })
    expect(single.ok).toBe(true)
    const multi = startOutlineGenerationTask({ prompt: "生成多线大纲", multiAgent: true })
    expect(multi.ok).toBe(true)
    await flush()
    expect(mocked.generateOutlineFile).toHaveBeenCalledTimes(1)
    expect(mocked.generateOutlineFileMultiAgent).toHaveBeenCalledTimes(1)
    expect(mocked.refreshProjectState).toHaveBeenCalledTimes(2)
    if (single.ok) {
      expect(getPipelineTask(single.taskId)).toMatchObject({
        status: "done",
        artifactPath: "/proj/wiki/outlines/main.md",
      })
    }
    if (multi.ok) {
      expect(getPipelineTask(multi.taskId)).toMatchObject({
        status: "done",
        artifactPath: "/proj/wiki/outlines/multi.md",
      })
    }

    // 占满 32 个运行中任务，验证 director 与 outline 容量守卫
    resetPipelineTasks()
    const resolvers: Array<() => void> = []
    mocked.runDeepChapterGeneration.mockImplementation(
      () =>
        new Promise<DeepChapterGenerationResult>((resolve) => {
          resolvers.push(() => resolve(makeDoneResult("完成")))
        }),
    )
    for (let i = 0; i < 32; i += 1) {
      expect(startPipelineTask({ userRequest: `任务${i}` }).ok).toBe(true)
    }
    expect(startDirectorAdvanceTask({}).ok).toBe(false)
    expect(startOutlineGenerationTask({ prompt: "满载大纲" }).ok).toBe(false)

    for (const done of resolvers) done()
    await flush()
  })
})
