// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import { emptyDecisionGates, type DeepChapterDecisionGates } from "@/lib/novel/chapter"
import type { ChapterDraft, NovelSessionStatus } from "@/lib/novel/control-plane"
import { createDirectorPipeline, type OutlineModel } from "@/lib/novel/director"
import { runWorkflowNext, type WorkflowNextDeps } from "./workflow-next-tool"

function makeStatus(overrides: Partial<NovelSessionStatus> = {}): NovelSessionStatus {
  return {
    schema_version: "1",
    session_id: "novel-20261208-000001",
    source: "deep_chapter_generation",
    created_at: "2026-12-08T00:00:00Z",
    updated_at: "2026-12-08T00:00:00Z",
    status: "running",
    active_step_index: 1,
    current_task: {
      task_id: "tsk-1",
      conversation_id: "conv-1",
      user_request: "写章节",
      chapter_number: 1,
      checkpoint_stage: "after_draft",
      status: "running",
    },
    draft: {
      draft_id: "draft_1",
      file_path: "/proj/.qm-drafts/draft_1.md",
      draft_status: "pending",
      updated_at: "2026-12-08T00:00:00Z",
    },
    decision_gates: emptyDecisionGates(),
    evidence_refs: [],
    ...overrides,
  }
}

function makeDeps(overrides: Partial<WorkflowNextDeps> = {}): Partial<WorkflowNextDeps> {
  return {
    loadStatus: async () => null,
    listChapters: async () => [],
    listDrafts: async () => [],
    hasPersistedDirectorState: async () => false,
    loadDirectorPersisted: async () => ({
      fileVersion: 1,
      state: createDirectorPipeline(),
      ideaInput: { title: "", genre: "", coreConflict: "" },
    }),
    loadWorldBlueprint: async () => null,
    collectProjectSnapshot: async (_pp, idea) => ({
      idea,
      worldComplete: true,
      protagonistNamed: true,
      antagonistNamed: true,
      frameworkChosen: true,
      volumesPlanned: true,
      firstChapterReady: true,
    }),
    loadOutlineModel: async () => ({ model: null, migratedFrom: null }),
    loadSegmentSummaries: async () => ({}),
    loadStoryCompass: async () => null,
    getChapterVolumes: async () => [],
    ...overrides,
  }
}

function makeOutlineChapter(volume: number, chapter: number, arc = "") {
  return {
    id: `v0${volume}c00${chapter}`,
    volume,
    chapter,
    title: `第${chapter}章`,
    pov: "",
    arc,
    entities: [],
    foreshadow: { plant: [], payoff: [] },
    constraints: [],
    prose: { goal: "", scenes: [], emotion: "" },
    updatedAt: "",
  }
}

const passGate = { status: "passed" as const, verdict: "pass" as const, findings: [], repair_suggestions: [], retry_count: 0 }
const failGate = { status: "failed" as const, verdict: "fail" as const, findings: [], repair_suggestions: [], retry_count: 1 }

describe("workflow-next-tool — 路由阶段、规划缺项、草稿排序与卷/弧边界覆盖", () => {
  it("覆盖 write_draft（after_context / after_task_brief）、anti_ai_mode 与 route_shell_mode 规范化", async () => {
    const resAfterCtx = await runWorkflowNext(
      "/proj",
      {},
      makeDeps({
        listChapters: async () => [
          { name: "第3章.md", path: "/proj/wiki/chapters/第3章.md" },
          { name: "第1章.md", path: "/proj/wiki/chapters/第1章.md" },
          { name: "序言.md", path: "/proj/wiki/chapters/序言.md" },
        ],
        loadStatus: async () =>
          makeStatus({
            anti_ai_mode: "warn",
            route_shell_mode: "consult",
            current_task: {
              task_id: "t1",
              conversation_id: "c1",
              user_request: "写第4章",
              chapter_number: 4,
              checkpoint_stage: "after_context",
              status: "running",
            },
          }),
      }),
    )
    expect(resAfterCtx.instruction.action).toBe("write_draft")
    expect(resAfterCtx.recommendedTools).toContain("chapter.write")
    expect(resAfterCtx.workflowHint).toContain("第4章")

    const resAfterBrief = await runWorkflowNext(
      "/proj",
      { targetChapter: 2 },
      makeDeps({
        listChapters: async () => [{ name: "第1章.md", path: "/proj/wiki/chapters/第1章.md" }],
        loadStatus: async () =>
          makeStatus({
            anti_ai_mode: "off",
            route_shell_mode: "authoritative",
            current_task: {
              task_id: "t2",
              conversation_id: "c1",
              user_request: "写第2章",
              chapter_number: 2,
              checkpoint_stage: "after_task_brief",
              status: "running",
            },
          }),
      }),
    )
    expect(resAfterBrief.instruction.action).toBe("write_draft")
  })

  it("覆盖 activeDrafts 排序平局（createdAt 与 revisionRound 缺省/非缺省）及显式 targetChapter 匹配草稿", async () => {
    const drafts: ChapterDraft[] = [
      { id: "d_old", chapterName: "第1章", content: "a", createdAt: 100, status: "draft" },
      { id: "d_tie_undef_a", chapterName: "第2章", content: "b", createdAt: 200, status: "draft" },
      { id: "d_tie_undef_b", chapterName: "第2章", content: "c", createdAt: 200, status: "draft" },
      { id: "d_tie_rev1", chapterName: "第3章", content: "d", createdAt: 300, status: "draft", revisionRound: 1 },
      { id: "d_tie_rev2", chapterName: "第3章", content: "e", createdAt: 300, status: "draft", revisionRound: 2 },
    ]
    const picked = await runWorkflowNext("/proj", { targetChapter: 2 }, makeDeps({ listDrafts: async () => drafts }))
    expect(picked.activeDraftId).toBe("d_tie_undef_a")
  })

  it("覆盖缺失门控对象、partial+fail 提示、anti_ai block 失败与仅 quality fail 路由 revision", async () => {
    const partialDraft: ChapterDraft = {
      id: "d_part",
      chapterName: "第1章",
      content: "残稿",
      createdAt: 100,
      status: "draft",
      partial: true,
    }
    const partialRes = await runWorkflowNext(
      "/proj",
      {},
      makeDeps({
        listDrafts: async () => [partialDraft],
        loadStatus: async () =>
          makeStatus({
            draft: {
              draft_id: "d_part",
              file_path: "/proj/.qm-drafts/d_part.md",
              draft_status: undefined as unknown as "pending",
              updated_at: "2026-12-08T00:00:00Z",
            },
            decision_gates: {
              consistency: failGate,
              anti_ai: passGate,
              quality: undefined,
              overall: "fail",
            } as unknown as DeepChapterDecisionGates,
          }),
      }),
    )
    expect(partialRes.instruction.action).toBe("revise")
    expect(partialRes.workflowHint).toContain("首要阻塞：consistency")

    // consistency=pass + anti_ai=fail + antiAiMode=block
    const normalDraft: ChapterDraft = {
      id: "d_norm",
      chapterName: "第2章",
      content: "正文",
      createdAt: 100,
      status: "draft",
    }
    const antiAiFailRes = await runWorkflowNext(
      "/proj",
      {},
      makeDeps({
        listDrafts: async () => [normalDraft],
        loadStatus: async () =>
          makeStatus({
            anti_ai_mode: "block",
            draft: {
              draft_id: "d_norm",
              file_path: "/proj/.qm-drafts/d_norm.md",
              draft_status: "ready",
              updated_at: "2026-12-08T00:00:00Z",
            },
            decision_gates: {
              consistency: passGate,
              anti_ai: failGate,
              quality: passGate,
              overall: "warning",
            },
          }),
      }),
    )
    expect(antiAiFailRes.instruction.action).toBe("revise")

    // overall=fail + quality=fail + consistency=pass + anti_ai=pass -> stage="revision"
    const qualityOnlyFail = await runWorkflowNext(
      "/proj",
      {},
      makeDeps({
        listDrafts: async () => [normalDraft],
        loadStatus: async () =>
          makeStatus({
            draft: {
              draft_id: "d_norm",
              file_path: "/proj/.qm-drafts/d_norm.md",
              draft_status: "pending",
              updated_at: "2026-12-08T00:00:00Z",
            },
            decision_gates: {
              consistency: passGate,
              anti_ai: passGate,
              quality: failGate,
              overall: "fail",
            },
          }),
      }),
    )
    expect(qualityOnlyFail.instruction.action).toBe("revise")
    expect(qualityOnlyFail.workflowHint).toContain("未通过门控")
  })

  it("覆盖 detectFoundationMissing（hasDirector 仅缺 genre、frameworkChosen 经 outlineModel 满足、snapshot 失败降级与 0 章无缺项）", async () => {
    const nonEmptyOutline: OutlineModel = {
      schemaVersion: 2,
      volumes: [{ number: 1, title: "卷一", arc: "", chapters: [makeOutlineChapter(1, 1)] }],
      updatedAt: "",
    }

    // 1. hasDirector=true, 仅缺 genre；frameworkChosen=false 但 outlineModel 有卷
    const missGenre = await runWorkflowNext(
      "/proj",
      {},
      makeDeps({
        hasPersistedDirectorState: async () => true,
        loadDirectorPersisted: async () => ({
          fileVersion: 1,
          state: createDirectorPipeline(),
          ideaInput: { title: "书名", genre: "   ", coreConflict: "核心冲突" },
        }),
        collectProjectSnapshot: async (_pp, idea) => ({
          idea,
          worldComplete: true,
          protagonistNamed: true,
          antagonistNamed: false,
          frameworkChosen: false,
          volumesPlanned: false,
          firstChapterReady: false,
        }),
        loadOutlineModel: async () => ({ model: nonEmptyOutline, migratedFrom: null }),
      }),
    )
    expect(missGenre.instruction.action).toBe("foundation_fill")
    expect(missGenre.controlState.foundationMissing).toEqual(["genre"])

    // 2. hasDirector=true 且 collectProjectSnapshot 抛错 -> directorSnapshot=null -> 命中 else if (!hasDirector) false 分支 + lastCompletedChapter=0
    const snapFail = await runWorkflowNext(
      "/proj",
      {},
      makeDeps({
        hasPersistedDirectorState: async () => true,
        collectProjectSnapshot: async () => {
          throw new Error("snapshot err")
        },
      }),
    )
    expect(snapFail.controlState.foundationMissing).toEqual([])
    expect(snapFail.instruction.action).toBe("context_assembly")

    // 3. hasDirector=false 且 world/protagonist/outlineModel 均已齐备
    const noDirReady = await runWorkflowNext(
      "/proj",
      {},
      makeDeps({
        hasPersistedDirectorState: async () => false,
        collectProjectSnapshot: async (_pp, idea) => ({
          idea,
          worldComplete: true,
          protagonistNamed: true,
          antagonistNamed: false,
          frameworkChosen: false,
          volumesPlanned: false,
          firstChapterReady: false,
        }),
        loadOutlineModel: async () => ({ model: nonEmptyOutline, migratedFrom: null }),
      }),
    )
    expect(noDirReady.controlState.foundationMissing).toEqual([])
  })

  it("覆盖多卷 chIdx=-1 跳过、卷内空 arcLabel、前章空 arc 跳过、arc_review=false 与 chapterVolumes 兜底探测", async () => {
    // 1. 卷一不含第3章（chIdx=-1 continue）；卷二 2 章且均无 arc（vol.arc="" -> arcLabel=""）；arc_review=false
    const multiVolEmptyArc: OutlineModel = {
      schemaVersion: 2,
      volumes: [
        { number: 1, title: "第一卷", arc: "上卷", chapters: [makeOutlineChapter(1, 1, "启")] },
        { number: 2, title: "第二卷", arc: "", chapters: [makeOutlineChapter(2, 2, ""), makeOutlineChapter(2, 3, "")] },
      ],
      updatedAt: "",
    }
    const volEndRes = await runWorkflowNext(
      "/proj",
      {},
      makeDeps({
        listChapters: async () => [
          { name: "第1章.md", path: "/proj/wiki/chapters/第1章.md" },
          { name: "第2章.md", path: "/proj/wiki/chapters/第2章.md" },
          { name: "第3章.md", path: "/proj/wiki/chapters/第3章.md" },
        ],
        loadOutlineModel: async () => ({ model: multiVolEmptyArc, migratedFrom: null }),
        loadStatus: async () =>
          makeStatus({
            arc_settlement_completed: {
              "chapter:3": { arc_review: false, arc_summary: true },
            },
          }),
      }),
    )
    expect(volEndRes.instruction.action).toBe("arc_transition")

    // 2. 卷内弧末且前置章节 arc=""（命中 if (name) false）
    const intraVolModel: OutlineModel = {
      schemaVersion: 2,
      volumes: [
        {
          number: 1,
          title: "第一卷",
          arc: "卷弧",
          chapters: [
            makeOutlineChapter(1, 1, ""),
            makeOutlineChapter(1, 2, "前篇"),
            makeOutlineChapter(1, 3, "后篇"),
          ],
        },
      ],
      updatedAt: "",
    }
    const intraRes = await runWorkflowNext(
      "/proj",
      {},
      makeDeps({
        listChapters: async () => [
          { name: "第1章.md", path: "/proj/wiki/chapters/第1章.md" },
          { name: "第2章.md", path: "/proj/wiki/chapters/第2章.md" },
        ],
        loadOutlineModel: async () => ({ model: intraVolModel, migratedFrom: null }),
      }),
    )
    expect(intraRes.instruction.action).toBe("arc_transition")

    // 3. outlineModel 不含 lastCompletedChapter=5，但含 volume 2，经 chapterVolumes 兜底命中 L295 volumes.some
    const fallbackVolModel: OutlineModel = {
      schemaVersion: 2,
      volumes: [{ number: 2, title: "第二卷", arc: "", chapters: [makeOutlineChapter(2, 10, "新篇")] }],
      updatedAt: "",
    }
    const fallbackRes = await runWorkflowNext(
      "/proj",
      {},
      makeDeps({
        listChapters: async () => [{ name: "第5章.md", path: "/proj/wiki/chapters/第5章.md" }],
        loadOutlineModel: async () => ({ model: fallbackVolModel, migratedFrom: null }),
        getChapterVolumes: async () => [
          {
            volumeNumber: 1,
            title: "第一卷",
            path: "/proj/wiki/chapters/v1",
            chapterRangeStart: 1,
            chapterRangeEnd: 5,
            chapterCount: 5,
            summary: "",
          },
        ],
      }),
    )
    expect(fallbackRes.instruction.action).toBe("arc_transition")
    expect(fallbackRes.controlState.arcBoundary?.isVolumeEnd).toBe(true)
    expect(fallbackRes.controlState.arcBoundary?.needsNewVolume).toBe(false)
  })

  it("Wave D: 暴露同章并发预警、达标即停收敛提示与超前造卡饱和标记", async () => {
    const now = Date.now()
    const d1: ChapterDraft = {
      id: "d1",
      chapterName: "第2章",
      content: "older draft",
      createdAt: now - 60_000,
      status: "draft",
      adoptionGate: { status: "passed" },
    }
    const d2: ChapterDraft = {
      id: "d2",
      chapterName: "第2章",
      content: "newer draft",
      createdAt: now - 5_000,
      status: "draft",
      adoptionGate: { status: "passed" },
    }
    const res = await runWorkflowNext(
      "/proj",
      { draftId: "d2" },
      makeDeps({
        listChapters: async () => [{ name: "第1章.md", path: "/proj/wiki/chapters/第1章.md" }],
        listDrafts: async () => [d1, d2],
        loadStatus: async () =>
          makeStatus({
            draft: {
              draft_id: "d2",
              file_path: "/proj/.qm-drafts/d2.md",
              draft_status: "ready",
              updated_at: "2026-12-27T00:00:00Z",
            },
            decision_gates: {
              consistency: { status: "passed", verdict: "pass", findings: [] },
              anti_ai: { status: "passed", verdict: "pass", findings: [] },
              quality: { status: "passed", verdict: "pass", findings: [] },
            } as unknown as DeepChapterDecisionGates,
          }),
        loadFrameworks: async () => [
          {
            id: "fw-ch15",
            title: "第15章作战卡",
            premise: "",
            targetWords: 3000,
            simulationMode: "event-driven",
            sourceChapters: 10,
            nodes: [],
            createdAt: "2026-12-27T00:00:00Z",
          },
        ],
      }),
    )
    expect(res.convergenceHint).toBe("threshold_met_stop_polishing")
    expect(res.recommendedAction).toBe("finalize_ready")
    expect(res.sameChapterActiveDraftCount).toBe(2)
    expect(res.concurrencyWarning?.detected).toBe(true)
    expect(res.lookaheadSaturated).toBe(true)
    expect(res.lookaheadStatus.leadChapters).toBe(14)
    expect(res.workflowHint).toContain("threshold_met_stop_polishing")
    expect(res.workflowHint).toContain("并发预警")
    expect(res.workflowHint).toContain("造卡节流")
  })
})
