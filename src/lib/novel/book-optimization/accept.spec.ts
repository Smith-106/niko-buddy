// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ChapterSnapshot, IngestResult } from "../chapter/chapter-ingest-types"

const memFs = new Map<string, string>()

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    readFile: vi.fn(async (path: string) => {
      const key = path.replace(/\\/g, "/")
      const val = memFs.get(key)
      if (val === undefined) throw new Error(`ENOENT: ${key}`)
      return val
    }),
    writeFileAtomic: vi.fn(async (path: string, content: string) => {
      memFs.set(path.replace(/\\/g, "/"), content)
    }),
    writeFilesAtomic: vi.fn(async (files: Array<[string, string]>) => {
      for (const [p, c] of files) memFs.set(p.replace(/\\/g, "/"), c)
    }),
    deleteFile: vi.fn(async (path: string) => {
      memFs.delete(path.replace(/\\/g, "/"))
    }),
    createDirectory: vi.fn(async () => {}),
    fileExists: vi.fn(async (path: string) => memFs.has(path.replace(/\\/g, "/"))),
    listDirectory: vi.fn(async (dirPath: string) => {
      const normDir = dirPath.replace(/\\/g, "/").replace(/\/+$/, "")
      const prefix = `${normDir}/`
      const entries: Array<{ name: string; path: string; is_dir: boolean }> = []
      for (const key of memFs.keys()) {
        if (!key.startsWith(prefix)) continue
        const rest = key.slice(prefix.length)
        if (!rest.includes("/")) entries.push({ name: rest, path: key, is_dir: false })
      }
      return entries
    }),
  }
})

import { saveBookOptimizationDraft } from "./drafts"
import { loadBookOptimizationState, saveBookOptimizationState } from "./resume"
import { acceptBookOptimizationDrafts } from "./scheduler-accept"
import {
  BOOK_OPTIMIZATION_SCHEMA,
  createBookOptimizationPresetPolicy,
  type BookOptimizationGateSnapshot,
  type BookOptimizationState,
} from "./types"

const PROJECT = "/accept-abort-book"

function makeSnap(overallPassed = true): BookOptimizationGateSnapshot {
  return {
    p0Passed: true,
    p0ErrorCount: 0,
    p1Passed: true,
    p1ErrorCount: 0,
    slopPenalty: 1.0,
    slopPer1k: 0.4,
    slopHitCount: 0,
    p2Passed: overallPassed,
    p2Evaluated: true,
    sixDimMedian: overallPassed ? 8.8 : 7.0,
    minDimensionScore: overallPassed ? 8.2 : 6.8,
    overallPassed,
    failedReasons: overallPassed ? [] : ["P2 偏低"],
    weakestDimensions: overallPassed ? [] : ["pacing"],
  }
}

async function seedTwoReadyChapters(batchId = "batch-abort") {
  const ch1Path = `${PROJECT}/wiki/chapters/001.md`
  const ch2Path = `${PROJECT}/wiki/chapters/002.md`
  const orig1 = "# 第一章 初见\n\n旧文一。"
  const orig2 = "# 第二章 续战\n\n旧文二。"
  memFs.set(ch1Path, orig1)
  memFs.set(ch2Path, orig2)

  const state: BookOptimizationState = {
    schemaVersion: BOOK_OPTIMIZATION_SCHEMA,
    batchId,
    phase: "completed",
    policy: createBookOptimizationPresetPolicy("serial_threshold_repair"),
    queue: [1, 2],
    perChapter: {
      1: { status: "ready", attempts: 1, retriesUsed: 1 },
      2: { status: "ready", attempts: 1, retriesUsed: 1 },
    },
    startedAt: "2026-12-10T00:00:00.000Z",
    updatedAt: "2026-12-10T00:01:00.000Z",
  }
  await saveBookOptimizationState(PROJECT, state)
  await saveBookOptimizationDraft(PROJECT, {
    schemaVersion: BOOK_OPTIMIZATION_SCHEMA,
    batchId,
    chapterNumber: 1,
    sourcePath: ch1Path,
    title: "初见",
    originalContent: orig1,
    candidateContent: "新文一。",
    before: makeSnap(false),
    after: makeSnap(true),
    retriesUsed: 1,
    status: "ready",
    degradedRollbackCount: 0,
    preserveMissing: [],
    repairNotes: [],
    createdAt: "2026-12-10T00:00:00.000Z",
    updatedAt: "2026-12-10T00:01:00.000Z",
  })
  await saveBookOptimizationDraft(PROJECT, {
    schemaVersion: BOOK_OPTIMIZATION_SCHEMA,
    batchId,
    chapterNumber: 2,
    sourcePath: ch2Path,
    title: "续战",
    originalContent: orig2,
    candidateContent: "新文二。",
    before: makeSnap(false),
    after: makeSnap(true),
    retriesUsed: 1,
    status: "ready",
    degradedRollbackCount: 0,
    preserveMissing: [],
    repairNotes: [],
    createdAt: "2026-12-10T00:00:00.000Z",
    updatedAt: "2026-12-10T00:01:00.000Z",
  })
  return { ch1Path, ch2Path }
}

describe("acceptBookOptimizationDrafts AbortSignal propagation (REV2-010)", () => {
  beforeEach(() => {
    memFs.clear()
    vi.clearAllMocks()
  })

  it("预中止的 AbortSignal 立即短路，不写任何章节也不触发记忆摄取", async () => {
    const { ch1Path, ch2Path } = await seedTwoReadyChapters()
    const controller = new AbortController()
    controller.abort()
    const writeSpy = vi.fn()
    const ingestSpy = vi.fn()

    const res = await acceptBookOptimizationDrafts(PROJECT, {
      chapterNumbers: [1, 2],
      ingestAfterAccept: true,
      signal: controller.signal,
      deps: {
        findChapterFileByNumber: async (_pp, n) => (n === 1 ? ch1Path : ch2Path),
        writeFileAtomic: writeSpy,
        ingestChapter: ingestSpy,
        invalidateChapterCache: vi.fn(),
        syncWikiFtsAfterWrite: vi.fn(async () => {}),
      },
    })

    expect(res.accepted).toBe(0)
    expect(writeSpy).not.toHaveBeenCalled()
    expect(ingestSpy).not.toHaveBeenCalled()
    expect(memFs.get(ch1Path)).toContain("旧文一")
    expect(memFs.get(ch2Path)).toContain("旧文二")
  })

  it("写盘循环中途触发 AbortSignal 时停止写入后续章节，但仍持久化已写章节并跳过后续 ingest", async () => {
    const { ch1Path, ch2Path } = await seedTwoReadyChapters()
    const controller = new AbortController()
    const invalidateSpy = vi.fn()
    const ftsSpy = vi.fn(async () => {})
    const ingestSpy = vi.fn()

    const res = await acceptBookOptimizationDrafts(PROJECT, {
      chapterNumbers: [1, 2],
      ingestAfterAccept: true,
      signal: controller.signal,
      deps: {
        findChapterFileByNumber: async (_pp, n) => (n === 1 ? ch1Path : ch2Path),
        writeFileAtomic: async (p, c) => {
          memFs.set(p.replace(/\\/g, "/"), c)
          if (p.endsWith("001.md")) {
            controller.abort()
          }
        },
        ingestChapter: ingestSpy,
        invalidateChapterCache: invalidateSpy,
        syncWikiFtsAfterWrite: ftsSpy,
      },
    })

    expect(res.accepted).toBe(1)
    expect(res.skipped).toBe(1)
    expect(memFs.get(ch1Path)).toContain("新文一")
    expect(memFs.get(ch2Path)).toContain("旧文二")
    expect(invalidateSpy).toHaveBeenCalledTimes(1)
    expect(ftsSpy).toHaveBeenCalledWith(PROJECT, [ch1Path])
    expect(ingestSpy).not.toHaveBeenCalled()
    expect(res.ingestResults).toEqual([
      { chapterNumber: 1, status: "skipped", message: "已中止后续记忆同步" },
    ])

    const persisted = await loadBookOptimizationState(PROJECT)
    expect(persisted?.perChapter[1]?.status).toBe("accepted")
    expect(persisted?.perChapter[2]?.status).toBe("ready")
  })

  it("post-accept 顺序 ingest 阶段透传 AbortSignal，中止时标记 skipped 且不继续摄取后续章节", async () => {
    const { ch1Path, ch2Path } = await seedTwoReadyChapters()
    const controller = new AbortController()
    const ingestSpy = vi.fn(
      async (_pp: string, filePath: string, _model?: string, signal?: AbortSignal): Promise<IngestResult> => {
        expect(signal).toBe(controller.signal)
        if (filePath === ch1Path) {
          controller.abort()
          throw new Error("AbortError")
        }
        return { snapshot: { chapterNumber: 2 } as ChapterSnapshot }
      },
    )

    const res = await acceptBookOptimizationDrafts(PROJECT, {
      chapterNumbers: [1, 2],
      ingestAfterAccept: true,
      signal: controller.signal,
      deps: {
        findChapterFileByNumber: async (_pp, n) => (n === 1 ? ch1Path : ch2Path),
        ingestChapter: ingestSpy,
        invalidateChapterCache: vi.fn(),
        syncWikiFtsAfterWrite: vi.fn(async () => {}),
      },
    })

    expect(res.accepted).toBe(2)
    expect(ingestSpy).toHaveBeenCalledTimes(1)
    expect(res.ingestResults).toEqual([
      { chapterNumber: 1, status: "skipped", message: "已中止后续记忆同步" },
      { chapterNumber: 2, status: "skipped", message: "已中止后续记忆同步" },
    ])
    const persisted = await loadBookOptimizationState(PROJECT)
    expect(persisted?.perChapter[1]?.ingestStatus).toBeUndefined()
    expect(persisted?.perChapter[2]?.ingestStatus).toBeUndefined()
  })
})
