import { beforeEach, describe, expect, it, vi } from "vitest"

const fsMocks = vi.hoisted(() => ({
  listDirectory: vi.fn(async () => [] as Array<{ name: string; path: string; is_dir: boolean }>),
  readFile: vi.fn(async (_path: string): Promise<string> => {
    const err: NodeJS.ErrnoException = new Error("ENOENT")
    err.code = "ENOENT"
    throw err
  }),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    listDirectory: fsMocks.listDirectory,
    readFile: fsMocks.readFile,
  }
})

import {
  runContinuityPreCheck,
  checkContinuityCritical,
  buildPlotForecastHint,
  loadChapterPhysicalSnapshots,
} from "./deep-chapter-continuity"
import type { ChapterSnapshot } from "./chapter-ingest"

describe("deep-chapter-continuity.ts smoke & MOD-01 physical integration", () => {
  beforeEach(() => {
    fsMocks.listDirectory.mockResolvedValue([])
    fsMocks.readFile.mockRejectedValue(Object.assign(new Error("ENOENT"), { code: "ENOENT" }))
  })

  it("exports runContinuityPreCheck", () => {
    expect(runContinuityPreCheck).toBeDefined()
  })
  it("exports checkContinuityCritical", () => {
    expect(checkContinuityCritical).toBeDefined()
  })
  it("exports buildPlotForecastHint", () => {
    expect(buildPlotForecastHint).toBeDefined()
  })

  it("loadChapterPhysicalSnapshots 过滤大纲负章号(-1)并在空项目下优雅降级", async () => {
    expect(await loadChapterPhysicalSnapshots("/EmptyProj", 5)).toEqual([])

    fsMocks.listDirectory.mockResolvedValue([
      { name: "outline-001.snapshot.json", path: "/Proj/.novel/snapshots/outline-001.snapshot.json", is_dir: false },
      { name: "001.snapshot.json", path: "/Proj/.novel/snapshots/001.snapshot.json", is_dir: false },
    ])
    fsMocks.readFile.mockImplementation(async (p) => {
      if (p.includes("001.snapshot.json")) {
        return JSON.stringify({
          chapterId: "chapter-1",
          chapterNumber: 1,
          summary: "第1天抵达北城门。",
          characters: ["林默"],
          locations: ["北城门"],
          organizations: [],
          items: [],
          events: [],
          characterStateChanges: [],
          relationshipChanges: [],
          knowledgeChanges: [],
          foreshadowingChanges: [],
          newCanonFacts: [],
          timelineEvents: [],
          conflicts: [],
          endingHook: "",
          graphNodes: [],
          graphEdges: [],
        })
      }
      throw new Error("ENOENT")
    })
    const loaded = await loadChapterPhysicalSnapshots("/Proj", 2)
    expect(loaded).toHaveLength(1)
    expect(loaded[0]?.chapterNumber).toBe(1)
  })

  it("checkContinuityCritical 消费 snapshots 与正文唤醒 barrier_state critical 阻断", async () => {
    const snap1: ChapterSnapshot = {
      chapterId: "chapter-1",
      chapterNumber: 1,
      summary: "第1天在北城外。",
      characters: ["林默"],
      locations: ["北城外"],
      organizations: [],
      items: [],
      events: [],
      characterStateChanges: [],
      relationshipChanges: [],
      knowledgeChanges: [],
      foreshadowingChanges: [],
      newCanonFacts: [],
      timelineEvents: [],
      conflicts: [],
      endingHook: "",
      graphNodes: [],
      graphEdges: [],
    }
    const res = await checkContinuityCritical(
      "/Proj",
      2,
      "北城门紧闭封锁。林默强行穿过北城门。",
      { snapshots: [snap1] },
    )
    expect(res.tripped).toBe(true)
    expect(res.reason).toContain("barrier_state")
  })

  it("SPEC-4(c): buildPlotForecastHint 接入 forecastFutureBranches，去重单支线自动补全错误提示并透传正史变更过期告警", () => {
    const empty = buildPlotForecastHint({ items: [] }, 5)
    expect(empty).toBe("")

    const overdue = buildPlotForecastHint(
      {
        items: [
          {
            id: "sub-1",
            title: "北境密信",
            status: "active",
            targetResolutionChapter: 4,
          },
        ],
      },
      6,
    )
    expect(overdue).toContain("## 支线推进预检")
    expect(overdue.match(/\[支线预检\]/g)).toHaveLength(1)
    expect(overdue).toContain("超出目标回收章 4")

    const healthy = buildPlotForecastHint(
      {
        items: [
          {
            id: "sub-healthy",
            title: "常规支线",
            status: "active",
            targetResolutionChapter: 12,
          },
        ],
      },
      5,
    )
    expect(healthy).toBe("")

    const staleByCanon = buildPlotForecastHint(
      {
        items: [
          {
            id: "sub-2",
            title: "玄铁密室",
            status: "active",
            targetResolutionChapter: 12,
          },
        ],
      },
      5,
      { canonChange: { changedEntities: ["玄铁密室"] } },
    )
    expect(staleByCanon).toContain("[支线过期]")
    expect(staleByCanon).toContain("玄铁密室")
  })

  it("runContinuityPreCheck 将 canonChange 透传至 buildPlotForecastHint / forecastFutureBranches", async () => {
    fsMocks.readFile.mockImplementation(async (p: string) => {
      if (p.endsWith(".novel/subplot-board.json")) {
        return JSON.stringify({
          items: [
            {
              id: "sub-canon",
              title: "玄铁密室",
              status: "active",
              targetResolutionChapter: 12,
            },
          ],
          lastUpdated: "2026-12-01T00:00:00.000Z",
        })
      }
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" })
    })

    const viaOptions = await runContinuityPreCheck("/Proj", 5, {
      snapshots: [],
      canonChange: { changedEntities: ["玄铁密室"] },
    })
    expect(viaOptions).toContain("## 支线推进预检")
    expect(viaOptions).toContain("[支线过期]")
    expect(viaOptions).toContain("玄铁密室")

    const viaPositional = await runContinuityPreCheck(
      "/Proj",
      5,
      { snapshots: [] },
      { changedEntities: ["玄铁密室"] },
    )
    expect(viaPositional).toContain("[支线过期]")
    expect(viaPositional).toContain("玄铁密室")
  })
})
