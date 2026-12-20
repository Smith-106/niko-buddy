import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { FileNode } from "@/types/wiki"
import { computeCheckpointDigest } from "../pipeline/checkpoint-digest"

const fsMocks = vi.hoisted(() => ({
  readFile: vi.fn(),
  listDirectory: vi.fn(),
  writeFilesAtomic: vi.fn(),
  fileExists: vi.fn(),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    readFile: fsMocks.readFile,
    listDirectory: fsMocks.listDirectory,
    writeFilesAtomic: fsMocks.writeFilesAtomic,
    fileExists: fsMocks.fileExists,
  }
})

import {
  CorruptBatchDraftArtifactError,
  SNAPSHOT_BACKFILL_REASONS,
  applyDesktopBatchExtractBudget,
  assertUniqueFinalChapterSource,
  createBatchExtractQueue,
  loadBatchDraftArtifact,
  quarantineBatchDraftArtifact,
  recordBatchAcceptIssue,
  resolveBatchExtractScope,
  scanSnapshotBackfill,
  type BatchAcceptOutcome,
  type SnapshotScanResult,
} from "./snapshot-scanner"

const PROJECT = "/tmp/snap-cov"
const SCHEMA_VERSION = 1

describe("snapshot-scanner branch coverage", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    fsMocks.fileExists.mockResolvedValue(false)
    fsMocks.writeFilesAtomic.mockResolvedValue(undefined)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("assertUniqueFinalChapterSource maps QM/chapters physical prefix and handles missing chapter", async () => {
    const ch1Virtual = `${PROJECT}/wiki/chapters/ch1.md`
    const noFmVirtual = `${PROJECT}/wiki/chapters/notes.md`
    fsMocks.listDirectory.mockResolvedValue([
      { name: "ch1.md", path: ch1Virtual, is_dir: false },
      { name: "notes.md", path: noFmVirtual, is_dir: false },
    ] satisfies FileNode[])
    fsMocks.readFile.mockImplementation(async (p: string) => {
      if (p === ch1Virtual) return "---\ntype: chapter\nchapter_number: 1\nchapter_status: final\n---\n正文"
      return "没有 frontmatter 的普通笔记"
    })

    await expect(
      assertUniqueFinalChapterSource(PROJECT, `${PROJECT}/QM/chapters/ch1.md`, 1),
    ).resolves.toBeUndefined()

    await expect(
      assertUniqueFinalChapterSource(PROJECT, `${PROJECT}/wiki/chapters/ch9.md`, 9),
    ).rejects.toThrow("未找到对应的唯一正式章文件")
  })

  it("covers includeOutlines, undefined snapshot raw fallback, and non-positive chapter scope bounds", async () => {
    fsMocks.readFile.mockResolvedValue(undefined as unknown as string)
    const scan = await scanSnapshotBackfill(PROJECT, { chapters: [0, 1], includeOutlines: true })
    expect(scan.chapters).toEqual([0, 1])
    expect(scan.pending).toHaveLength(2)

    const fakeScan: SnapshotScanResult = {
      total: 2,
      chapters: [1, 2],
      pending: [{ chapter: 2, reason: SNAPSHOT_BACKFILL_REASONS.unreadable, missingFields: [], revision: null }],
      errors: [],
    }
    const scoped = resolveBatchExtractScope(fakeScan, {
      mode: "all",
      force: true,
      startChapter: 0,
      endChapter: -2,
    })
    expect(scoped.chapters).toEqual([1, 2])
  })

  it("quarantineBatchDraftArtifact detects concurrent drift and rethrows non-missing backup read error", async () => {
    const badRaw = "{corrupt-1"
    const fp = await computeCheckpointDigest(badRaw)

    // 1. 两次读取字节不一致 -> changed error
    let calls = 0
    fsMocks.readFile.mockImplementation(async () => {
      calls += 1
      return calls === 1 ? badRaw : "{corrupt-2"
    })
    await expect(quarantineBatchDraftArtifact(PROJECT, fp)).rejects.toThrow("changed")

    // 2. 读取 backup 遇到 EACCES（非缺失）-> rethrow
    fsMocks.fileExists.mockResolvedValue(true)
    fsMocks.readFile.mockImplementation(async (p: string) => {
      if (p.endsWith("/batch-extraction.json")) return badRaw
      throw new Error("EACCES: cannot read backup")
    })
    await expect(quarantineBatchDraftArtifact(PROJECT, fp)).rejects.toThrow("EACCES")
  })

  it("loadBatchDraftArtifact covers non-missing IO error, non-SyntaxError JSON.parse, invalid status/outcomes, and interrupted-acceptance upgrade", async () => {
    // 非缺失 IO 错误
    fsMocks.fileExists.mockResolvedValue(true)
    fsMocks.readFile.mockRejectedValueOnce(new Error("EIO: disk failure"))
    await expect(loadBatchDraftArtifact(PROJECT)).rejects.toThrow("EIO")

    // JSON.parse 抛非 SyntaxError
    fsMocks.readFile.mockResolvedValueOnce("{}")
    vi.spyOn(JSON, "parse").mockImplementationOnce(() => {
      throw new RangeError("parse trap")
    })
    await expect(loadBatchDraftArtifact(PROJECT)).rejects.toThrow(RangeError)

    const makeSigned = async (batch: Record<string, unknown>) =>
      JSON.stringify({
        schemaVersion: SCHEMA_VERSION,
        batch,
        sha256: await computeCheckpointDigest(JSON.stringify(batch)),
      })

    const baseBatch = {
      status: "done",
      budget: 5,
      admitted: [],
      skippedByBudget: [],
      drafts: [],
      completed: 0,
      failed: 0,
      startedAt: 1,
      updatedAt: 2,
    }

    // 非 done/cancelled status -> corrupt
    fsMocks.readFile.mockResolvedValueOnce(await makeSigned({ ...baseBatch, status: "running" }))
    await expect(loadBatchDraftArtifact(PROJECT)).rejects.toBeInstanceOf(CorruptBatchDraftArtifactError)

    // previousOutcomes: non-object receipt -> corrupt
    fsMocks.readFile.mockResolvedValueOnce(
      await makeSigned({
        ...baseBatch,
        previousOutcomes: [{ path: "a.md", chapterNumber: 1, status: "failed", reason: "e", receipt: "bad" }],
      }),
    )
    await expect(loadBatchDraftArtifact(PROJECT)).rejects.toBeInstanceOf(CorruptBatchDraftArtifactError)

    // previousOutcomes: non-object projectionReceipt -> corrupt
    fsMocks.readFile.mockResolvedValueOnce(
      await makeSigned({
        ...baseBatch,
        previousOutcomes: [{ path: "a.md", chapterNumber: 1, status: "failed", reason: "e", projectionReceipt: 42 }],
      }),
    )
    await expect(loadBatchDraftArtifact(PROJECT)).rejects.toBeInstanceOf(CorruptBatchDraftArtifactError)

    // previousOutcomes: chapterNumber=null + status=uncertain -> corrupt
    fsMocks.readFile.mockResolvedValueOnce(
      await makeSigned({
        ...baseBatch,
        previousOutcomes: [{ path: "a.md", chapterNumber: null, status: "uncertain", reason: "e" }],
      }),
    )
    await expect(loadBatchDraftArtifact(PROJECT)).rejects.toBeInstanceOf(CorruptBatchDraftArtifactError)

    // previousOutcomes: 合法 chapterNumber=null + skipped，且 draft status=failed + Acceptance interrupted; 自动升级为 uncertain
    const upgradeBatch = {
      ...baseBatch,
      status: "cancelled",
      admitted: [1],
      drafts: [
        {
          chapter: 1,
          status: "failed",
          updatedAt: 10,
          outcome: {
            path: "wiki/chapters/ch1.md",
            chapterNumber: 1,
            status: "failed",
            reason: "Acceptance interrupted; restart",
          },
        },
      ],
      previousOutcomes: [
        { path: "wiki/chapters/x.md", chapterNumber: null, status: "skipped", reason: "non-final" },
      ],
    }
    fsMocks.readFile.mockResolvedValueOnce(await makeSigned(upgradeBatch))
    const loaded = await loadBatchDraftArtifact(PROJECT)
    expect(loaded?.queue.drafts[0]?.status).toBe("uncertain")
    expect(loaded?.queue.drafts[0]?.outcome?.status).toBe("uncertain")
  })

  it("recordBatchAcceptIssue returns original state when outcome has no reason field", () => {
    const queue = createBatchExtractQueue({
      projectPath: PROJECT,
      plan: applyDesktopBatchExtractBudget([1]),
    })
    const noReasonOutcome = { path: "ch1.md", chapterNumber: 1, status: "verified" } as unknown as BatchAcceptOutcome
    expect(recordBatchAcceptIssue(queue, 1, noReasonOutcome, "failed")).toBe(queue)
  })
})
