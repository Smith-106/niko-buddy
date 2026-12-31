// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ChapterSnapshot } from "../chapter/chapter-ingest"

const mocks = vi.hoisted(() => ({
  getFileModifiedTime: vi.fn<(path: string) => Promise<number>>(),
  listSnapshots: vi.fn<(projectPath: string) => Promise<number[]>>(),
  loadSnapshot: vi.fn<(projectPath: string, chapterNumber: number) => Promise<ChapterSnapshot | null>>(),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    getFileModifiedTime: mocks.getFileModifiedTime,
  }
})

vi.mock("../chapter/chapter-ingest", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../chapter/chapter-ingest")>()
  return {
    ...actual,
    listSnapshots: mocks.listSnapshots,
    loadSnapshot: mocks.loadSnapshot,
  }
})

vi.mock("../planning/foreshadowing-tracker", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../planning/foreshadowing-tracker")>()
  return { ...actual, loadForeshadowingTracker: vi.fn(async () => ({ items: [] })) }
})

vi.mock("../planning/subplot-board", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../planning/subplot-board")>()
  return { ...actual, loadSubplotBoard: vi.fn(async () => ({ items: [] })) }
})

vi.mock("../character/character-state", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../character/character-state")>()
  return { ...actual, loadCharacterStates: vi.fn(async () => ({ characters: [] })) }
})

vi.mock("./continuity-overrides-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./continuity-overrides-store")>()
  return { ...actual, loadContinuityOverrides: vi.fn(async () => ({ overrides: [] })) }
})

vi.mock("./review-audit-triad", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./review-audit-triad")>()
  return {
    ...actual,
    runAuditTriadPreflight: vi.fn(async () => []),
  }
})

import { runContinuityMechanicalPreflight } from "./review-adapter"

function makeSnapshot(chapterNumber: number): ChapterSnapshot {
  return {
    chapterId: `chapter-${chapterNumber}`,
    chapterNumber,
    summary: `第${chapterNumber}章摘要`,
    characters: [],
    events: [],
    foreshadowing: [],
    createdAt: "2026-10-01T00:00:00Z",
  } as unknown as ChapterSnapshot
}

describe("Issue #217-1: review-adapter snapshot read cache", () => {
  beforeEach(() => {
    mocks.getFileModifiedTime.mockReset()
    mocks.listSnapshots.mockReset()
    mocks.loadSnapshot.mockReset()
  })

  it("caches historical snapshots by mtime across preflight calls and invalidates immediately when mtime changes", async () => {
    const projectPath = "/cache-test-155"
    const mtimes = new Map<string, number>([
      [`${projectPath}/.novel/snapshots/001.snapshot.json`, 1_700_000_001_000],
      [`${projectPath}/.novel/snapshots/002.snapshot.json`, 1_700_000_002_000],
      [`${projectPath}/.novel/snapshots/003.snapshot.json`, 1_700_000_003_000],
    ])
    mocks.listSnapshots.mockResolvedValue([1, 2, 3])
    mocks.getFileModifiedTime.mockImplementation(async (p) => mtimes.get(p) ?? 0)
    mocks.loadSnapshot.mockImplementation(async (_pp, ch) => makeSnapshot(ch))

    // 首次预检：读取 1..3 全部快照
    await runContinuityMechanicalPreflight(projectPath, 3, {
      chapterText: "林渊走入寒潭。",
      readOnly: true,
      includeNonBlockingAudit: false,
    })
    expect(mocks.loadSnapshot).toHaveBeenCalledTimes(3)

    // 二次预检（mtime 未变）：全部命中缓存，零新增 loadSnapshot 读盘
    await runContinuityMechanicalPreflight(projectPath, 3, {
      chapterText: "林渊走入寒潭。",
      readOnly: true,
      includeNonBlockingAudit: false,
    })
    expect(mocks.loadSnapshot).toHaveBeenCalledTimes(3)

    // 仅第 2 章快照 mtime 更新：只重读第 2 章，1 与 3 仍命中缓存
    mtimes.set(`${projectPath}/.novel/snapshots/002.snapshot.json`, 1_700_000_999_000)
    await runContinuityMechanicalPreflight(projectPath, 3, {
      chapterText: "林渊走入寒潭。",
      readOnly: true,
      includeNonBlockingAudit: false,
    })
    expect(mocks.loadSnapshot).toHaveBeenCalledTimes(4)
    expect(mocks.loadSnapshot).toHaveBeenLastCalledWith(projectPath, 2)
  })
})
