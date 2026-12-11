// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

import { describe, expect, it, vi } from "vitest"
import type { NovelSessionStatus } from "@/lib/novel/control-plane"
import { logger } from "@/lib/utils"
import type { FileNode } from "@/types/wiki"
import {
  classifyBookOptimizationChapterGate,
  countWorkbenchContentMdFiles,
  deriveWorkbenchStatusProjection,
  hasActiveBookOptimizationBaseline,
  isWorkbenchContentMdFile,
  loadWorkbenchStatusProjection,
  parseWorkbenchChapterNumber,
  summarizeWorkbenchReviewStatus,
} from "./workbench-status-projection"
import { deriveWorkbenchCreationProgress } from "./workbench-creation-stepper"

describe("deriveWorkbenchStatusProjection", () => {
  it("returns no_project when no project is open", () => {
    const res = deriveWorkbenchStatusProjection({
      hasProject: false,
      status: null,
      chapterFileNames: [],
      loaded: true,
    })
    expect(res.stage).toBe("no_project")
    expect(res.chapterCount).toBe(0)
  })

  it("returns new_book when project has 0 formal chapters", () => {
    const res = deriveWorkbenchStatusProjection({
      hasProject: true,
      status: null,
      chapterFileNames: ["index.md", "README.md"],
      loaded: true,
    })
    expect(res.stage).toBe("new_book")
    expect(res.chapterCount).toBe(0)
  })

  it("returns imported_book when chapters exist without active serial status", () => {
    const res = deriveWorkbenchStatusProjection({
      hasProject: true,
      status: null,
      chapterFileNames: ["ch-001.md", "ch-002.md", "ch-012.md"],
      loaded: true,
    })
    expect(res.stage).toBe("imported_book")
    expect(res.chapterCount).toBe(3)
    expect(res.latestChapterNumber).toBe(12)
  })

  it("returns active_serial when chapters exist alongside status.json session signals", () => {
    const mockStatus = {
      status: "completed",
      current_task: { chapter_number: 15 },
      draft: { draft_status: "pending" },
      book_optimization: { runId: "opt-1" },
    } as unknown as NovelSessionStatus
    const res = deriveWorkbenchStatusProjection({
      hasProject: true,
      status: mockStatus,
      chapterFileNames: ["ch-001.md", "ch-014.md"],
      loaded: true,
    })
    expect(res.stage).toBe("active_serial")
    expect(res.chapterCount).toBe(2)
    expect(res.latestChapterNumber).toBe(15)
    expect(res.hasPendingDraft).toBe(true)
    expect(res.hasOptimizationBaseline).toBe(true)
  })

  it("REV2-031: unifies hasPendingDraft when book_optimization.perChapter[n].status === 'ready'", () => {
    const status = {
      schema_version: 1,
      session_id: "s-ready",
      updated_at: "2026-12-11T00:00:00Z",
      status: "idle",
      book_optimization: {
        mode: "legacy_polish",
        phase: "paused",
        queue: [2],
        perChapter: {
          2: {
            chapterNumber: 2,
            status: "ready",
            attempts: 1,
            updatedAt: "2026-12-11T00:00:00Z",
          },
        },
      },
    } as unknown as NovelSessionStatus

    const statusProjection = deriveWorkbenchStatusProjection({
      hasProject: true,
      status,
      chapterFileNames: ["ch-001.md", "ch-002.md"],
      loaded: true,
    })
    const stepperProgress = deriveWorkbenchCreationProgress({
      hasProject: true,
      loaded: true,
      entityCount: 0,
      characterCount: 0,
      outlineCount: 0,
      chapterCount: 2,
      openForeshadowingCount: 0,
      totalForeshadowingCount: 0,
      status,
    })

    expect(statusProjection.hasPendingDraft).toBe(true)
    expect(statusProjection.pendingDraftStatus).toBe("ready")
    expect(statusProjection.hasPendingDraft).toBe(stepperProgress.hasPendingDraft)
    expect(statusProjection.pendingDraftStatus).toBe(stepperProgress.pendingDraftStatus)
  })

  it("REV2-031: does not treat discarded/empty idle book_optimization as an active serial baseline", () => {
    const discardedStatus = {
      schema_version: 1,
      session_id: "s-discarded",
      updated_at: "2026-12-11T00:00:00Z",
      status: "idle",
      book_optimization: {
        mode: "legacy_polish",
        phase: "idle",
        queue: [],
        perChapter: {},
        updatedAt: "2026-12-11T00:00:00Z",
      },
    } as unknown as NovelSessionStatus

    expect(hasActiveBookOptimizationBaseline(discardedStatus.book_optimization)).toBe(false)
    expect(hasActiveBookOptimizationBaseline({} as unknown as NovelSessionStatus["book_optimization"])).toBe(false)
    expect(hasActiveBookOptimizationBaseline(undefined)).toBe(false)

    const res = deriveWorkbenchStatusProjection({
      hasProject: true,
      status: discardedStatus,
      chapterFileNames: ["第十二章.md", "ch-001.md"],
      loaded: true,
    })
    expect(res.stage).toBe("imported_book")
    expect(res.hasOptimizationBaseline).toBe(false)
    expect(res.hasPendingDraft).toBe(false)
    expect(res.latestChapterNumber).toBe(12)
  })

  it("REV2-031: shared chapter filter, ordinal parser, and gate classifier stay consistent", () => {
    expect(isWorkbenchContentMdFile("index.md")).toBe(false)
    expect(isWorkbenchContentMdFile("README.md")).toBe(false)
    expect(isWorkbenchContentMdFile("notes.txt")).toBe(false)
    expect(isWorkbenchContentMdFile("第十二章.md")).toBe(true)
    expect(countWorkbenchContentMdFiles(["index.md", "README.md", "ch-001.md", "第十二章.md"])).toBe(2)

    expect(parseWorkbenchChapterNumber("第十二章.md")).toBe(12)
    expect(parseWorkbenchChapterNumber("第03章-雨夜.md")).toBe(3)
    expect(parseWorkbenchChapterNumber("第5话.md")).toBe(5)
    expect(parseWorkbenchChapterNumber("vol2-ch01.md")).toBe(1)
    expect(parseWorkbenchChapterNumber("c-07.md")).toBe(7)
    expect(parseWorkbenchChapterNumber("012-序幕.md")).toBe(12)
    expect(parseWorkbenchChapterNumber("ch-000.md")).toBeNull()
    expect(parseWorkbenchChapterNumber("index.md")).toBeNull()

    expect(classifyBookOptimizationChapterGate({
      chapterNumber: 1,
      status: "accepted",
      attempts: 1,
      updatedAt: "2026-12-11T00:00:00Z",
      after: { overallPassed: true, sixDimMedian: 8.8 },
    } as never)).toEqual({ gateState: "pass", score: 8.8 })
    expect(classifyBookOptimizationChapterGate({
      chapterNumber: 2,
      status: "ready",
      attempts: 1,
      updatedAt: "2026-12-11T00:00:00Z",
    } as never)).toEqual({ gateState: "draft", score: null })
    expect(classifyBookOptimizationChapterGate({
      chapterNumber: 3,
      status: "passed",
      attempts: 1,
      updatedAt: "2026-12-11T00:00:00Z",
      after: { overallPassed: false, sixDimMedian: 6.4 },
    } as never)).toEqual({ gateState: "repair", score: 6.4 })

    const summary = summarizeWorkbenchReviewStatus({
      book_optimization: {
        phase: "paused",
        queue: [],
        perChapter: {
          1: { status: "accepted", after: { overallPassed: true, sixDimMedian: 8.8 } },
          2: { status: "ready" },
          3: { status: "manual_review", after: { overallPassed: false, sixDimMedian: 6.1 } },
        },
      },
    } as unknown as NovelSessionStatus)
    expect(summary).toEqual({
      passedChapters: 1,
      pendingDraftChapters: 1,
      repairChapters: 1,
      hasPendingDraft: true,
      pendingDraftStatus: "ready",
    })
  })
})

describe("loadWorkbenchStatusProjection (REV2-031)", () => {
  it("short-circuits when !isTauri() without touching fs or status loader", async () => {
    const fetchStatus = vi.fn(async () => null)
    const fetchDir = vi.fn(async () => [] as FileNode[])
    const res = await loadWorkbenchStatusProjection("/books/demo", undefined, {
      isTauri: () => false,
      loadNovelSessionStatus: fetchStatus,
      listDirectory: fetchDir,
    })
    expect(res.loaded).toBe(false)
    expect(res.chapterCount).toBe(0)
    expect(fetchStatus).not.toHaveBeenCalled()
    expect(fetchDir).not.toHaveBeenCalled()
  })

  it("supports mockable deps override and catches rejected preloaded promises with logger.warn", async () => {
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
    try {
      const rejectedStatus = Promise.reject(new Error("preloaded status boom"))
      const rejectedChapters = Promise.reject(new Error("preloaded chapters boom"))
      const res = await loadWorkbenchStatusProjection(
        "/books/demo",
        { status: rejectedStatus, chapterEntries: rejectedChapters },
        { isTauri: () => true },
      )
      expect(res.loaded).toBe(true)
      expect(res.stage).toBe("new_book")
      expect(res.chapterCount).toBe(0)
      expect(warnSpy).toHaveBeenCalledWith("[workbench-status] preloaded status failed", "preloaded status boom")
      expect(warnSpy).toHaveBeenCalledWith("[workbench-status] preloaded chapterEntries failed", "preloaded chapters boom")
    } finally {
      warnSpy.mockRestore()
    }
  })
})
