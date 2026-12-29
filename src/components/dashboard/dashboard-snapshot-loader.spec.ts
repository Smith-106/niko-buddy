// SPDX-License-Identifier: GPL-3.0-only
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { FileNode } from "@/types/wiki"
import type { ChapterSnapshot } from "@/lib/novel/chapter"
import { runRegisteredProjectResetCallbacks } from "@/lib/project-reset-registry"
import {
  __clearDashboardSnapshotCacheForTests,
  countChapterFilesInTree,
  loadDashboardSnapshotsCached,
} from "./dashboard-snapshot-loader"

const mocks = vi.hoisted(() => ({
  listDirectory: vi.fn(),
  listSnapshots: vi.fn(),
  loadSnapshot: vi.fn(),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return { ...actual, listDirectory: mocks.listDirectory }
})

vi.mock("@/lib/novel/chapter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/chapter")>()
  return { ...actual, listSnapshots: mocks.listSnapshots, loadSnapshot: mocks.loadSnapshot }
})

function makeSnap(ch: number): ChapterSnapshot {
  return { chapterNumber: ch, chapterId: `chapter-${ch}` } as unknown as ChapterSnapshot
}

describe("dashboard-snapshot-loader (#126.5)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    __clearDashboardSnapshotCacheForTests()
  })

  it("counts chapter markdown files across both wiki/chapters and QM/chapters", () => {
    const tree: FileNode[] = [
      {
        name: "QM",
        path: "E:/Book/QM",
        is_dir: true,
        children: [
          {
            name: "chapters",
            path: "E:/Book/QM/chapters",
            is_dir: true,
            children: [
              { name: "ch01.md", path: "E:/Book/QM/chapters/ch01.md", is_dir: false },
              { name: "ch02.md", path: "E:/Book/QM/chapters/ch02.md", is_dir: false },
              { name: "notes.txt", path: "E:/Book/QM/chapters/notes.txt", is_dir: false },
            ],
          },
          {
            name: "characters",
            path: "E:/Book/QM/characters",
            is_dir: true,
            children: [{ name: "hero.md", path: "E:/Book/QM/characters/hero.md", is_dir: false }],
          },
        ],
      },
    ]
    expect(countChapterFilesInTree(tree)).toBe(2)
    expect(countChapterFilesInTree([])).toBe(0)
  })

  it("reuses mtime-cached snapshots across refreshes and clears cache on project reset", async () => {
    mocks.listSnapshots.mockResolvedValue([1, 2])
    mocks.listDirectory.mockResolvedValue([
      { name: "001.snapshot.json", path: "E:/Book/.novel/snapshots/001.snapshot.json", is_dir: false, mtime_ms: 1000 },
      { name: "002.snapshot.json", path: "E:/Book/.novel/snapshots/002.snapshot.json", is_dir: false, mtime_ms: 2000 },
    ])
    mocks.loadSnapshot.mockImplementation(async (_p: string, ch: number) => makeSnap(ch))

    const first = await loadDashboardSnapshotsCached("E:/Book")
    expect(first.map((s) => s.chapterNumber)).toEqual([1, 2])
    expect(mocks.loadSnapshot).toHaveBeenCalledTimes(2)

    // Same mtime -> 0 loadSnapshot IPC calls
    const second = await loadDashboardSnapshotsCached("E:/Book")
    expect(second.map((s) => s.chapterNumber)).toEqual([1, 2])
    expect(mocks.loadSnapshot).toHaveBeenCalledTimes(2)

    // Project reset clears cache -> reloads both
    runRegisteredProjectResetCallbacks()
    await loadDashboardSnapshotsCached("E:/Book")
    expect(mocks.loadSnapshot).toHaveBeenCalledTimes(4)
  })
})
