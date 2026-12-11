// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"
import type { FileNode } from "@/types/wiki"
import type { BookOptimizationDraftArtifact, BookOptimizationGateSnapshot } from "./types"

const fsMocks = vi.hoisted(() => ({
  createDirectory: vi.fn<(...args: [string]) => Promise<void>>(),
  deleteFile: vi.fn<(...args: [string]) => Promise<void>>(),
  fileExists: vi.fn<(...args: [string]) => Promise<boolean>>(),
  listDirectory: vi.fn<(...args: [string]) => Promise<FileNode[]>>(),
  readFile: vi.fn<(...args: [string]) => Promise<string>>(),
  writeFileAtomic: vi.fn<(...args: [string, string]) => Promise<void>>(),
}))

vi.mock("@/commands/fs", () => ({
  createDirectory: fsMocks.createDirectory,
  deleteFile: fsMocks.deleteFile,
  fileExists: fsMocks.fileExists,
  listDirectory: fsMocks.listDirectory,
  readFile: fsMocks.readFile,
  writeFileAtomic: fsMocks.writeFileAtomic,
}))

import { logger } from "@/lib/utils"
import {
  assertValidBookOptimizationChapterNumber,
  bookOptimizationDraftPath,
  clearBookOptimizationDrafts,
  deleteBookOptimizationDraft,
  loadBookOptimizationDraftDetailed,
  saveBookOptimizationDraft,
} from "./drafts"
import { BOOK_OPTIMIZATION_SCHEMA_LITERAL } from "./schema"

function makeGateSnapshot(overrides: Partial<BookOptimizationGateSnapshot> = {}): BookOptimizationGateSnapshot {
  return {
    p0Passed: true,
    p0ErrorCount: 0,
    p1Passed: true,
    p1ErrorCount: 0,
    slopPenalty: 0.8,
    slopPer1k: 0.4,
    slopHitCount: 1,
    p2Passed: true,
    p2Evaluated: true,
    overallPassed: true,
    failedReasons: [],
    weakestDimensions: [],
    ...overrides,
  }
}

function makeDraftArtifact(chapterNumber: number): BookOptimizationDraftArtifact {
  return {
    schemaVersion: BOOK_OPTIMIZATION_SCHEMA_LITERAL,
    batchId: "batch-1",
    chapterNumber,
    sourcePath: `/book/wiki/chapters/00${chapterNumber}.md`,
    title: `第${chapterNumber}章`,
    originalContent: "原文",
    candidateContent: "返修稿",
    before: makeGateSnapshot({ overallPassed: false }),
    after: makeGateSnapshot({ overallPassed: true }),
    retriesUsed: 1,
    status: "ready",
    degradedRollbackCount: 0,
    preserveMissing: [],
    repairNotes: [],
    createdAt: "2026-12-11T00:00:00.000Z",
    updatedAt: "2026-12-11T00:00:00.000Z",
  }
}

describe("book-optimization/drafts (REV2-051 & REV2-034)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    fsMocks.listDirectory.mockResolvedValue([])
    fsMocks.deleteFile.mockResolvedValue(undefined)
  })

  it("REV2-051: clearBookOptimizationDrafts returns 0 when drafts directory is missing (ENOENT)", async () => {
    fsMocks.listDirectory.mockRejectedValueOnce(new Error("ENOENT: no such file or directory"))
    await expect(clearBookOptimizationDrafts("/book")).resolves.toBe(0)

    fsMocks.listDirectory.mockRejectedValueOnce(new Error("系统找不到指定的路径 (os error 3)"))
    await expect(clearBookOptimizationDrafts("/book")).resolves.toBe(0)
  })

  it("REV2-051: clearBookOptimizationDrafts logs and rethrows non-ENOENT listDirectory errors", async () => {
    const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {})
    try {
      const eacces = new Error("EACCES: permission denied")
      fsMocks.listDirectory.mockRejectedValueOnce(eacces)

      await expect(clearBookOptimizationDrafts("/book")).rejects.toThrow("EACCES: permission denied")
      expect(errorSpy).toHaveBeenCalledWith(
        "book-optimization-drafts",
        "clear drafts directory list failed",
        expect.objectContaining({ error: "EACCES: permission denied" }),
      )
    } finally {
      errorSpy.mockRestore()
    }
  })

  it("REV2-051: clearBookOptimizationDrafts ignores ENOENT during concurrent deleteFile", async () => {
    fsMocks.listDirectory.mockResolvedValueOnce([
      { name: "1.json", path: "/book/.novel/book-optimization-drafts/1.json", is_dir: false },
      { name: "2.json", path: "/book/.novel/book-optimization-drafts/2.json", is_dir: false },
      { name: "notes.txt", path: "/book/.novel/book-optimization-drafts/notes.txt", is_dir: false },
    ])
    fsMocks.deleteFile.mockImplementation(async (targetPath: string) => {
      if (targetPath.endsWith("/2.json")) {
        throw new Error("ENOENT: already removed")
      }
    })

    const removed = await clearBookOptimizationDrafts("/book")
    expect(removed).toBe(1)
    expect(fsMocks.deleteFile).toHaveBeenCalledTimes(2)
  })

  it("REV2-051: clearBookOptimizationDrafts logs and rethrows non-ENOENT deleteFile errors (single and multiple)", async () => {
    const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {})
    try {
      // Single delete failure preserves original error
      fsMocks.listDirectory.mockResolvedValueOnce([
        { name: "1.json", path: "/book/.novel/book-optimization-drafts/1.json", is_dir: false },
        { name: "2.json", path: "/book/.novel/book-optimization-drafts/2.json", is_dir: false },
      ])
      fsMocks.deleteFile.mockImplementation(async (targetPath: string) => {
        if (targetPath.endsWith("/2.json")) {
          throw new Error("EPERM: file locked")
        }
      })

      await expect(clearBookOptimizationDrafts("/book")).rejects.toThrow("EPERM: file locked")
      expect(errorSpy).toHaveBeenCalledWith(
        "book-optimization-drafts",
        "failed to delete stale draft file",
        expect.objectContaining({
          path: "/book/.novel/book-optimization-drafts/2.json",
          error: "EPERM: file locked",
        }),
      )

      // Multiple delete failures aggregate details and throw
      errorSpy.mockClear()
      fsMocks.listDirectory.mockResolvedValueOnce([
        { name: "3.json", path: "/book/.novel/book-optimization-drafts/3.json", is_dir: false },
        { name: "4.json", path: "/book/.novel/book-optimization-drafts/4.json", is_dir: false },
      ])
      fsMocks.deleteFile.mockRejectedValue(new Error("EIO: disk failure"))

      await expect(clearBookOptimizationDrafts("/book")).rejects.toThrow("清理整书优化草稿失败（2 个文件）")
      expect(errorSpy).toHaveBeenCalledTimes(2)
    } finally {
      errorSpy.mockRestore()
    }
  })

  it("REV2-034: loadBookOptimizationDraftDetailed validates before/after snapshots via SSOT schema", async () => {
    const valid = makeDraftArtifact(1)
    fsMocks.readFile.mockResolvedValueOnce(JSON.stringify(valid))
    const okResult = await loadBookOptimizationDraftDetailed("/book", 1, "batch-1")
    expect(okResult.artifact?.chapterNumber).toBe(1)

    const corrupted = {
      ...valid,
      after: {
        ...valid.after,
        slopPenalty: -5,
      },
    }
    fsMocks.readFile.mockResolvedValueOnce(JSON.stringify(corrupted))
    const badResult = await loadBookOptimizationDraftDetailed("/book", 1, "batch-1")
    expect(badResult.artifact).toBeNull()
    expect(badResult.reason).toBe("schema_mismatch")
    expect(fsMocks.readFile).toHaveBeenLastCalledWith(bookOptimizationDraftPath("/book", 1))
  })
})

describe("book-optimization/drafts (REV2-057: chapterNumber path-traversal guard)", () => {
  const invalidChapterNumbers: readonly unknown[] = [
    "../status",
    "1",
    "",
    0,
    -1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
  ]

  beforeEach(() => {
    vi.clearAllMocks()
    fsMocks.createDirectory.mockResolvedValue(undefined)
    fsMocks.writeFileAtomic.mockResolvedValue(undefined)
    fsMocks.fileExists.mockResolvedValue(true)
    fsMocks.deleteFile.mockResolvedValue(undefined)
  })

  it("REV2-057: assertValidBookOptimizationChapterNumber & bookOptimizationDraftPath fail closed on invalid inputs", () => {
    for (const invalid of invalidChapterNumbers) {
      expect(() => assertValidBookOptimizationChapterNumber(invalid)).toThrow(/非法整书优化章节号/)
      expect(() => bookOptimizationDraftPath("/book", invalid as number)).toThrow(/非法整书优化章节号/)
    }
    expect(bookOptimizationDraftPath("/book", 1)).toBe("/book/.novel/book-optimization-drafts/1.json")
    expect(bookOptimizationDraftPath("/book", 42)).toBe("/book/.novel/book-optimization-drafts/42.json")
  })

  it("REV2-057: saveBookOptimizationDraft rejects invalid chapterNumber before touching filesystem", async () => {
    for (const invalid of invalidChapterNumbers) {
      const artifact = {
        ...makeDraftArtifact(1),
        chapterNumber: invalid as number,
      }
      await expect(saveBookOptimizationDraft("/book", artifact)).rejects.toThrow(/非法整书优化章节号/)
    }
    expect(fsMocks.createDirectory).not.toHaveBeenCalled()
    expect(fsMocks.writeFileAtomic).not.toHaveBeenCalled()

    const savedPath = await saveBookOptimizationDraft("/book", makeDraftArtifact(3))
    expect(savedPath).toBe("/book/.novel/book-optimization-drafts/3.json")
    expect(fsMocks.createDirectory).toHaveBeenCalledWith("/book/.novel/book-optimization-drafts")
    expect(fsMocks.writeFileAtomic).toHaveBeenCalledTimes(1)
  })

  it("REV2-057: deleteBookOptimizationDraft rejects invalid chapterNumber before touching filesystem", async () => {
    for (const invalid of invalidChapterNumbers) {
      await expect(deleteBookOptimizationDraft("/book", invalid as number)).rejects.toThrow(/非法整书优化章节号/)
    }
    expect(fsMocks.fileExists).not.toHaveBeenCalled()
    expect(fsMocks.deleteFile).not.toHaveBeenCalled()

    await expect(deleteBookOptimizationDraft("/book", 3)).resolves.toBe(true)
    expect(fsMocks.fileExists).toHaveBeenCalledWith("/book/.novel/book-optimization-drafts/3.json")
    expect(fsMocks.deleteFile).toHaveBeenCalledWith("/book/.novel/book-optimization-drafts/3.json")
  })

  it("REV2-057: loadBookOptimizationDraftDetailed degrades invalid chapterNumber without reading filesystem", async () => {
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
    try {
      const traversalRes = await loadBookOptimizationDraftDetailed("/book", "../status" as unknown as number)
      expect(traversalRes.artifact).toBeNull()
      expect(traversalRes.reason).toBe("schema_mismatch")

      const zeroRes = await loadBookOptimizationDraftDetailed("/book", 0)
      expect(zeroRes.artifact).toBeNull()
      expect(zeroRes.reason).toBe("schema_mismatch")
      expect(fsMocks.readFile).not.toHaveBeenCalled()
    } finally {
      warnSpy.mockRestore()
    }
  })
})
