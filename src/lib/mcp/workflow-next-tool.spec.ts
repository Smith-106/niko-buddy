// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"
import type { FileNode } from "@/types/wiki"
import { emptyDecisionGates, type DeepChapterDecisionGates } from "@/lib/novel/chapter"
import type { ChapterDraft, NovelSessionStatus } from "@/lib/novel/control-plane"
import { createDirectorPipeline } from "@/lib/novel/director"
import { createEmptyPacingBlueprintStore, type PacingBlueprintStore } from "@/lib/novel/planning"

const fsMocks = vi.hoisted(() => {
  const files = new Map<string, string>()
  return {
    files,
    readFile: vi.fn(async (p: string) => {
      const val = files.get(p)
      if (val === undefined) throw Object.assign(new Error(`ENOENT: no such file ${p}`), { code: "ENOENT" })
      return val
    }),
    listDirectory: vi.fn(async (_dir?: string): Promise<FileNode[]> => []),
  }
})

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    readFile: (p: string) => fsMocks.readFile(p),
    listDirectory: (dir: string) => fsMocks.listDirectory(dir),
  }
})

import { runWorkflowNext, type WorkflowNextDeps } from "./workflow-next-tool"

function makeDeps(overrides: Partial<WorkflowNextDeps> = {}): Partial<WorkflowNextDeps> {
  return {
    loadStatus: async () => null,
    listChapters: async () => [
      { name: "第001章.md", path: "/proj/QM/chapters/第001章.md" },
      { name: "第002章.md", path: "/proj/QM/chapters/第002章.md" },
    ],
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
    loadFrameworks: async () => [],
    ...overrides,
  }
}

describe("workflow-next-tool — Issue #111 pacing_cadence wiring & single-read hygiene", () => {
  beforeEach(() => {
    fsMocks.files.clear()
    fsMocks.readFile.mockClear()
    fsMocks.listDirectory.mockReset()
    fsMocks.listDirectory.mockResolvedValue([])
  })

  it("reads .novel/pacing-blueprint.json ONCE and scans chNum <= targetChapter so FUSE-06 sees real chapter word counts", async () => {
    const bp: PacingBlueprintStore = {
      ...createEmptyPacingBlueprintStore("2026-12-29T00:00:00Z"),
      plannedTotalChapters: 500,
      volumes: [{ volumeNumber: 1, startChapter: 1, plannedEndChapter: 60 }],
    }
    fsMocks.files.set("/proj/.novel/pacing-blueprint.json", JSON.stringify(bp))
    fsMocks.listDirectory.mockImplementation(async (dir?: string): Promise<FileNode[]> => {
      if (dir === "/proj/QM/chapters") {
        return [
          { name: "第001章.md", path: "/proj/QM/chapters/第001章.md", is_dir: false },
          { name: "第002章.md", path: "/proj/QM/chapters/第002章.md", is_dir: false },
          { name: "第005章.md", path: "/proj/QM/chapters/第005章.md", is_dir: false },
        ]
      }
      throw Object.assign(new Error(`ENOENT: ${dir}`), { code: "ENOENT" })
    })
    fsMocks.files.set("/proj/QM/chapters/第001章.md", `---\nchapter_number: 1\n---\n${"字".repeat(5000)}`)
    fsMocks.files.set("/proj/QM/chapters/第002章.md", `---\nchapter_number: 2\n---\n${"字".repeat(5000)}`)
    // Future chapter 5 (> targetChapter 3) must NOT be included
    fsMocks.files.set("/proj/QM/chapters/第005章.md", `---\nchapter_number: 5\n---\n${"字".repeat(1000)}`)

    const res = await runWorkflowNext("/proj", {}, makeDeps())

    // Verify .novel/pacing-blueprint.json was read EXACTLY ONCE
    const blueprintReads = fsMocks.readFile.mock.calls.filter(
      ([p]) => p === "/proj/.novel/pacing-blueprint.json",
    )
    expect(blueprintReads).toHaveLength(1)

    // FUSE-06 saw real chapter word counts (5000 avg * 500 chapters = 2,500,000 > 2,000,000)
    expect(res.pacingCadence).toBeDefined()
    expect(res.pacingCadence?.metrics.averageChapterWords).toBe(5000)
    expect(res.pacingCadence?.metrics.projectedTotalWords).toBe(2_500_000)
    expect(res.pacingCadence?.fuses.find((f) => f.id === "FUSE-06")?.tripped).toBe(true)
    expect(res.pacingCadence?.status).toBe("yellow")
    expect(res.hardFuseTripped).toBe(false)
    expect(res.pacingCadenceError).toBeUndefined()
  })

  it("surfaces JSON parse and non-ENOENT errors from .novel/pacing-blueprint.json instead of silently swallowing", async () => {
    fsMocks.files.set("/proj/.novel/pacing-blueprint.json", "{ broken json")
    const parseErrRes = await runWorkflowNext("/proj", {}, makeDeps())
    expect(parseErrRes.pacingCadence).toBeUndefined()
    expect(parseErrRes.pacingCadenceError).toMatch(/Failed to parse pacing-blueprint\.json/)
    expect(parseErrRes.workflowHint).toContain("商业节奏蓝图异常")

    fsMocks.readFile.mockImplementationOnce(async (p: string) => {
      if (p === "/proj/.novel/pacing-blueprint.json") {
        throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" })
      }
      throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" })
    })
    const permErrRes = await runWorkflowNext("/proj", {}, makeDeps())
    expect(permErrRes.pacingCadenceError).toContain("EACCES")
    expect(permErrRes.workflowHint).toContain("商业节奏蓝图异常")
  })

  it("sets hardFuseTripped=true, routes arbitrate, and syncs recommendedAction when pacingCadence.status === 'red'", async () => {
    const redBlueprint: PacingBlueprintStore = {
      ...createEmptyPacingBlueprintStore("2026-12-29T00:00:00Z"),
      volumes: [{ volumeNumber: 1, startChapter: 1, plannedEndChapter: 60 }],
      chapterTelemetry: {
        "1": { chapterNumber: 1, tone: "suppress", deltaDimensions: [] },
        "2": { chapterNumber: 2, tone: "suppress", deltaDimensions: [] },
        "3": { chapterNumber: 3, tone: "suppress", deltaDimensions: [] },
      },
    }
    fsMocks.files.set("/proj/.novel/pacing-blueprint.json", JSON.stringify(redBlueprint))

    // Even if an active draft is marked ready/passed, red P0 pacing fuse must trip hardFuse & manual_decision_required
    const readyDraft: ChapterDraft = {
      id: "draft_ready",
      chapterName: "第3章",
      content: "正文",
      createdAt: 1000,
      status: "draft",
      adoptionGate: { status: "passed" },
    }
    const status: NovelSessionStatus = {
      schema_version: "1",
      session_id: "novel-20261229-000001",
      source: "deep_chapter_generation",
      created_at: "2026-12-29T00:00:00Z",
      updated_at: "2026-12-29T00:00:00Z",
      status: "running",
      active_step_index: 1,
      current_task: {
        task_id: "t1",
        conversation_id: "c1",
        user_request: "写第3章",
        chapter_number: 3,
        checkpoint_stage: "after_draft",
        status: "running",
      },
      draft: {
        draft_id: "draft_ready",
        file_path: "/proj/.qm-drafts/draft_ready.md",
        draft_status: "ready",
        updated_at: "2026-12-29T00:00:00Z",
      },
      decision_gates: {
        consistency: { ...emptyDecisionGates().consistency, status: "passed", verdict: "pass" },
        anti_ai: { ...emptyDecisionGates().anti_ai, status: "passed", verdict: "pass" },
        quality: { ...emptyDecisionGates().quality, status: "passed", verdict: "pass" },
        overall: "pass",
      } as DeepChapterDecisionGates,
      evidence_refs: [],
    }

    const res = await runWorkflowNext(
      "/proj",
      { targetChapter: 3 },
      makeDeps({
        listDrafts: async () => [readyDraft],
        loadStatus: async () => status,
      }),
    )
    expect(res.pacingCadence?.status).toBe("red")
    expect(res.hardFuseTripped).toBe(true)
    expect(res.instruction.action).toBe("arbitrate")
    expect(res.requiresHumanAccept).toBe(true)
    expect(res.recommendedAction).toBe("manual_decision_required")
    expect(res.convergenceHint).toBeNull()
    expect(res.workflowHint).toContain("商业节奏熔断(RED)")
  })
})
