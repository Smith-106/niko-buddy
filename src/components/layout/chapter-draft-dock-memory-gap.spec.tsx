// @vitest-environment jsdom
// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react"
import type { ChapterDraft, FormalMemoryGapWarning } from "@/lib/novel/control-plane"

const mocks = vi.hoisted(() => ({
  listScopeFiles: vi.fn(),
  listSnapshots: vi.fn(),
  loadEmotionalArcs: vi.fn(),
  loadNovelSessionStatus: vi.fn(),
}))

vi.mock("@/lib/novel/tools", () => ({
  listScopeFiles: (...args: unknown[]) => mocks.listScopeFiles(...args),
}))

vi.mock("@/lib/novel/chapter", () => ({
  listSnapshots: (...args: unknown[]) => mocks.listSnapshots(...args),
  readDraftChapterNumber: (name: string) => {
    const m = /第(\d+)章/.exec(name)
    return m ? Number(m[1]) : undefined
  },
}))

vi.mock("@/lib/novel/character", () => ({
  loadEmotionalArcs: (...args: unknown[]) => mocks.loadEmotionalArcs(...args),
}))

vi.mock("@/lib/novel/control-plane", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/control-plane")>()
  return {
    ...actual,
    loadNovelSessionStatus: (...args: unknown[]) => mocks.loadNovelSessionStatus(...args),
  }
})

import {
  ChapterDraftDockMemoryGapWarning,
  useDraftDockMemoryGapProbe,
} from "./chapter-draft-dock-memory-gap"

afterEach(() => {
  cleanup()
  mocks.listScopeFiles.mockReset()
  mocks.listSnapshots.mockReset()
  mocks.loadEmotionalArcs.mockReset()
  mocks.loadNovelSessionStatus.mockReset()
})

const sampleWarning: FormalMemoryGapWarning = {
  severity: "high",
  code: "FORMAL_MEMORY_GAP",
  readyDraftCount: 3,
  finalChapterCount: 0,
  snapshotCount: 0,
  arcBeatCount: 0,
  affectedSystems: ["lancedb_vector_index", "chapter_snapshots", "emotional_arcs"],
  message: "断层预警",
  recommendedAction: "去批量采纳",
}

const readyDrafts: ChapterDraft[] = [
  { id: "r1", chapterName: "第01章", content: "1", createdAt: 1, status: "draft", adoptionGate: { status: "passed" } },
  { id: "r2", chapterName: "第02章", content: "2", createdAt: 2, status: "draft", adoptionGate: { status: "passed" } },
]
const singleReady: ChapterDraft[] = [readyDrafts[0]!]

describe("ChapterDraftDockMemoryGapWarning", () => {
  it("renders nothing when warning is null", () => {
    render(<ChapterDraftDockMemoryGapWarning warning={null} />)
    expect(screen.queryByTestId("chapter-draft-memory-gap-warning")).toBeNull()
  })

  it("renders prominent alert banner and triggers quick guidance actions", () => {
    const onOpenMemory = vi.fn()
    const onOpenSnapshotIngest = vi.fn()
    render(
      <ChapterDraftDockMemoryGapWarning
        warning={sampleWarning}
        onOpenMemory={onOpenMemory}
        onOpenSnapshotIngest={onOpenSnapshotIngest}
      />,
    )
    expect(screen.getByTestId("chapter-draft-memory-gap-warning")).toBeTruthy()
    fireEvent.click(screen.getByTestId("chapter-draft-memory-gap-snapshot"))
    fireEvent.click(screen.getByTestId("chapter-draft-memory-gap-memory"))
    expect(onOpenSnapshotIngest).toHaveBeenCalledTimes(1)
    expect(onOpenMemory).toHaveBeenCalledTimes(1)
  })

  it("renders nullable snapshot/arc counts without optional action callbacks", () => {
    render(
      <ChapterDraftDockMemoryGapWarning
        warning={{ ...sampleWarning, snapshotCount: null, arcBeatCount: null }}
      />,
    )
    expect(screen.getByTestId("chapter-draft-memory-gap-warning")).toBeTruthy()
    expect(screen.queryByTestId("chapter-draft-memory-gap-snapshot")).toBeNull()
    expect(screen.queryByTestId("chapter-draft-memory-gap-memory")).toBeNull()
  })

  it("probes memory gap lazily and degrades cleanly on disabled, under-threshold, or rejected reads", async () => {
    const disabled = renderHook(() => useDraftDockMemoryGapProbe("/proj", readyDrafts, 0, false))
    expect(disabled.result.current.warning).toBeNull()

    const emptyPath = renderHook(() => useDraftDockMemoryGapProbe("", readyDrafts, 0, true))
    expect(emptyPath.result.current.warning).toBeNull()

    const under = renderHook(() => useDraftDockMemoryGapProbe("/proj", singleReady, 0, true))
    expect(under.result.current.warning).toBeNull()

    mocks.listScopeFiles.mockResolvedValueOnce([{ name: "第01章.md" }, { name: "readme.md" }])
    mocks.listSnapshots.mockResolvedValueOnce([])
    mocks.loadEmotionalArcs.mockResolvedValueOnce({ beats: [], lastUpdated: "" })
    mocks.loadNovelSessionStatus.mockResolvedValueOnce(null)
    const active = renderHook(() => useDraftDockMemoryGapProbe("/proj", readyDrafts, 1, true))
    await waitFor(() => expect(active.result.current.warning?.code).toBe("FORMAL_MEMORY_GAP"))
    expect(active.result.current.formalChapterNumbers.has(1)).toBe(true)

    mocks.listScopeFiles.mockRejectedValueOnce(new Error("fs err"))
    mocks.listSnapshots.mockRejectedValueOnce(new Error("snap err"))
    mocks.loadEmotionalArcs.mockRejectedValueOnce(new Error("arc err"))
    mocks.loadNovelSessionStatus.mockRejectedValueOnce(new Error("status err"))
    const degraded = renderHook(() => useDraftDockMemoryGapProbe("/proj", readyDrafts, 2, true))
    await waitFor(() => expect(degraded.result.current.warning?.code).toBe("FORMAL_MEMORY_GAP"))

    let resolvePending!: (v: unknown[]) => void
    mocks.listScopeFiles.mockReturnValueOnce(new Promise((r) => { resolvePending = r }))
    mocks.listSnapshots.mockResolvedValueOnce([])
    mocks.loadEmotionalArcs.mockResolvedValueOnce({ beats: [], lastUpdated: "" })
    mocks.loadNovelSessionStatus.mockResolvedValueOnce(null)
    const unmounted = renderHook(() => useDraftDockMemoryGapProbe("/proj", readyDrafts, 3, true))
    unmounted.unmount()
    resolvePending([])
  })
})
