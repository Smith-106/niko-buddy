// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"
import { createBookOptimizationPresetPolicy } from "./types"

const DEFAULT_TEST_POLICY = createBookOptimizationPresetPolicy("serial_threshold_repair")

const statusMocks = vi.hoisted(() => ({
  loadNovelSessionStatus: vi.fn(),
  updateNovelSessionStatus: vi.fn(),
}))

vi.mock("../novel-session-status", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../novel-session-status")>()
  return {
    ...actual,
    loadNovelSessionStatus: statusMocks.loadNovelSessionStatus,
    updateNovelSessionStatus: statusMocks.updateNovelSessionStatus,
  }
})

import {
  createBookOptimizationState,
  deriveRemainingOptimizationQueue,
  loadBookOptimizationState,
  resumeBookOptimizationState,
  saveBookOptimizationState,
  updateBookOptimizationState,
} from "./resume"

describe("book-optimization/resume", () => {
  beforeEach(() => {
    statusMocks.loadNovelSessionStatus.mockReset()
    statusMocks.updateNovelSessionStatus.mockReset()
  })

  it("createBookOptimizationState / resumeBookOptimizationState 覆盖默认时钟与 running 复位", () => {
    const state = createBookOptimizationState({
      batchId: "b-1",
      queue: [3, 1, 2, 1],
      policy: DEFAULT_TEST_POLICY,
    })
    expect(state.queue).toEqual([3, 1, 2])
    expect(state.startedAt).toBeTruthy()

    const withChapters = {
      ...state,
      phase: "paused" as const,
      perChapter: {
        1: { chapterNumber: 1, status: "running" as const, attempts: 1, retriesUsed: 0 },
        2: { chapterNumber: 2, status: "passed" as const, attempts: 1, retriesUsed: 0 },
        3: { chapterNumber: 3, status: "failed" as const, attempts: 1, retriesUsed: 0 },
      },
    }
    expect(deriveRemainingOptimizationQueue(withChapters)).toEqual([3, 1])
    const resumed = resumeBookOptimizationState(withChapters)
    expect(resumed.phase).toBe("running")
    expect(resumed.perChapter[1]?.status).toBe("pending")
    expect(resumed.perChapter[2]?.status).toBe("passed")
    expect(resumed.perChapter[3]?.status).toBe("failed")
  })

  it("load/update/saveBookOptimizationState 覆盖空 status 初始化、mutator 返回 null 与持久化失败", async () => {
    statusMocks.loadNovelSessionStatus.mockResolvedValueOnce(null)
    expect(await loadBookOptimizationState("/proj")).toBeNull()

    const state = createBookOptimizationState({
      batchId: "b-2",
      queue: [1],
      policy: DEFAULT_TEST_POLICY,
      now: () => "2026-12-23T00:00:00.000Z",
    })
    statusMocks.loadNovelSessionStatus.mockResolvedValueOnce({ book_optimization: state })
    expect(await loadBookOptimizationState("/proj")).toEqual(state)

    // mutator returns null → skip write
    statusMocks.updateNovelSessionStatus.mockImplementationOnce(async (_p, mutator) => {
      const next = await mutator(null)
      return next
    })
    expect(await updateBookOptimizationState("/proj", () => null)).toBeNull()

    // currentStatus is null → createBootstrapSessionStatus path
    statusMocks.updateNovelSessionStatus.mockImplementationOnce(async (_p, mutator) => {
      const next = await mutator(null)
      expect(next?.book_optimization).toEqual(state)
      expect(next?.current_task.task_id).toBe("book-optimization-bootstrap")
      return next
    })
    expect(await saveBookOptimizationState("/proj", state)).toBe(true)

    // updateNovelSessionStatus returns null → save returns false
    statusMocks.updateNovelSessionStatus.mockResolvedValueOnce(null)
    expect(await saveBookOptimizationState("/proj", state)).toBe(false)
  })
})
