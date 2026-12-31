// @vitest-environment node
/**
 * chapter-ingest-commit.spec.ts — 提交点（commit-then-project 的 commit 段）单元契约。
 *
 * 母模块 chapter-ingest.ts 的测试都从 `ingestChapter` 顶端正向驱动，facts-store
 * 段落里「既有 facts.json 可读」与「facts 段任一步骤抛错 → 外层 non-fatal 降级」
 * 两个面从未被单独钉住。本文件直接调用 `commitIngestSnapshot`，在模块边界 mock
 * IO 与各校验器，专测这两条降级/续读路径：
 *   - 111：facts.json 存在且合法 → 复用既有表（不重建空表）
 *   - 143-147：facts 段落内 throw → warn 降级，但后续 canon 双写钩子照常执行
 */
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ChapterSnapshot } from "./chapter-ingest"
import { ensureSnapshotIdentity, normalizeChapterSnapshot } from "./chapter-snapshot-normalize"
import { computeCheckpointDigest } from "../pipeline/checkpoint-digest"
import { addFact, emptyFactsFile, loadFactsFile, recordEpisode, saveFactsFile } from "../canon/facts-store"
import type { ShadowWriteReport } from "../canon/canon-dual-write"
import type {
  CommitIngestSnapshotParams,
  IngestSourceRead,
} from "./chapter-ingest-commit"
import { recordEmbeddingFailure, resetEmbeddingCircuitBreaker } from "@/lib/embedding-circuit-breaker"

const fsMocks = vi.hoisted(() => ({
  readFile: vi.fn(),
  writeFileAtomic: vi.fn(),
}))

const ioMocks = vi.hoisted(() => ({
  saveSnapshot: vi.fn(),
  saveChapterIngestOutput: vi.fn(),
  readSnapshotForReplacement: vi.fn(),
  archiveSnapshotJson: vi.fn(),
  removeChapterVectorIndexFile: vi.fn(),
}))

const validationMocks = vi.hoisted(() => ({
  linkSnapshotEntities: vi.fn(),
  validateEntityReferences: vi.fn(),
  validateCanonConflicts: vi.fn(),
  clearTemporalFactsCache: vi.fn(),
}))

const loggerMocks = vi.hoisted(() => ({
  warn: vi.fn(),
  info: vi.fn(),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return { ...actual, readFile: fsMocks.readFile, writeFileAtomic: fsMocks.writeFileAtomic }
})

vi.mock("@/lib/utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/utils")>()
  return {
    ...actual,
    logger: { ...actual.logger, warn: loggerMocks.warn, info: loggerMocks.info },
  }
})

vi.mock("./chapter-ingest-snapshot-io", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./chapter-ingest-snapshot-io")>()
  return {
    ...actual,
    saveSnapshot: ioMocks.saveSnapshot,
    saveChapterIngestOutput: ioMocks.saveChapterIngestOutput,
    readSnapshotForReplacement: ioMocks.readSnapshotForReplacement,
    archiveSnapshotJson: ioMocks.archiveSnapshotJson,
    removeChapterVectorIndexFile: ioMocks.removeChapterVectorIndexFile,
    withSnapshotWriteLock: <T>(_pp: string, _chapterNumber: number, fn: () => Promise<T>) => fn(),
  }
})

vi.mock("./chapter-ingest-entity-validation", () => ({
  linkSnapshotEntities: validationMocks.linkSnapshotEntities,
  validateEntityReferences: validationMocks.validateEntityReferences,
  validateCanonConflicts: validationMocks.validateCanonConflicts,
}))

vi.mock("../kernel/truth-authority-adapter", () => ({
  runTruthAuthorityCheck: () => [],
}))

vi.mock("../context/context-engine", () => ({
  clearTemporalFactsCache: validationMocks.clearTemporalFactsCache,
}))

import {
  backfillLegacyFactsAndPromotions,
  backfillLegacyPromotionIndexModes,
  commitIngestSnapshot,
  extractEnrichedFactEntry,
  sanitizeAndSupersedeLegacyFacts,
  sanitizeFactSubject,
} from "./chapter-ingest-commit"

function mkSnapshot(overrides: Partial<ChapterSnapshot> = {}): ChapterSnapshot {
  return {
    chapterId: "ch-0012",
    chapterNumber: 12,
    summary: "第十二章摘要",
    characters: ["林烬"],
    locations: ["旧城"],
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
    endingHook: "钩子",
    graphNodes: [],
    graphEdges: [],
    ...overrides,
  } as ChapterSnapshot
}

function mkParams(snapshot: ChapterSnapshot, overrides: Partial<CommitIngestSnapshotParams> = {}) {
  const runCanonDualWriteHook = vi.fn(async () => ({ status: "skipped" as const, reason: "no_deps" as const }))
  return {
    params: {
      pp: "E:/Novel",
      snapshot,
      fm: { title: "第十二章 雪夜" },
      canonDualWriteDeps: undefined,
      runCanonDualWriteHook,
      ...overrides,
    } as CommitIngestSnapshotParams,
    runCanonDualWriteHook,
  }
}

/** 真实 saver 的 normalized 产出（canonicalize 在无别名的 mkSnapshot 上为恒等）。 */
function normalizeAsSaver(snapshot: ChapterSnapshot): ChapterSnapshot {
  const normalized = normalizeChapterSnapshot(ensureSnapshotIdentity(snapshot), {
    chapterId: snapshot.chapterId,
    chapterNumber: snapshot.chapterNumber,
  })
  if (!normalized) throw new Error("Invalid snapshot data.")
  return normalized
}

const CHAPTER_SOURCE = "---\ntype: chapter\nchapter_number: 12\nchapter_status: final\n---\n\n# 第十二章\n\n正文内容……"

function mkSourceRead(overrides: Partial<IngestSourceRead> = {}): IngestSourceRead {
  return {
    readPath: "E:/Novel/wiki/chapters/chapter-012.md",
    chapterNumber: 12,
    originalContent: CHAPTER_SOURCE,
    bodySha256: "body-sha-012",
    contentSha256: "content-sha-012",
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  fsMocks.readFile.mockReset()
  fsMocks.readFile.mockRejectedValue(new Error("ENOENT: no facts.json"))
  fsMocks.writeFileAtomic.mockReset()
  fsMocks.writeFileAtomic.mockResolvedValue(undefined)
  ioMocks.saveSnapshot.mockReset()
  ioMocks.saveSnapshot.mockImplementation(async (_pp: string, snapshot: ChapterSnapshot) => normalizeAsSaver(snapshot))
  ioMocks.saveChapterIngestOutput.mockReset()
  ioMocks.saveChapterIngestOutput.mockResolvedValue(undefined)
  ioMocks.readSnapshotForReplacement.mockReset()
  ioMocks.readSnapshotForReplacement.mockResolvedValue(null)
  ioMocks.archiveSnapshotJson.mockReset()
  ioMocks.archiveSnapshotJson.mockResolvedValue("E:/Novel/.novel/snapshots/history/012/archived.snapshot.json")
  validationMocks.linkSnapshotEntities.mockReset()
  validationMocks.linkSnapshotEntities.mockResolvedValue([])
  validationMocks.validateEntityReferences.mockReset()
  validationMocks.validateEntityReferences.mockResolvedValue([])
  validationMocks.validateCanonConflicts.mockReset()
  validationMocks.validateCanonConflicts.mockResolvedValue([])
  validationMocks.clearTemporalFactsCache.mockReset()
  loggerMocks.warn.mockReset()
  loggerMocks.info.mockReset()
})

describe("commitIngestSnapshot — facts-store 段", () => {
  it("既有 facts.json 可读 → 在既有表上追加，不重建空表（原 fact id 保留）", async () => {
    fsMocks.readFile.mockResolvedValue(
      JSON.stringify({
        schema_version: "facts/1.0",
        facts: [
          { id: "f1", subject: "林烬", predicate: "状态", object: "仍在旧城", valid_at: 3, source: "chapter-ingest newCanonFacts" },
        ],
        episodes: [{ chapter: 3, fact_ids: ["f1"] }],
        next_id: 2,
      }),
    )

    const snapshot = mkSnapshot({ newCanonFacts: ["林烬左手受伤"] })
    const { params, runCanonDualWriteHook } = mkParams(snapshot)
    await commitIngestSnapshot(params)

    // 写入真源是 .novel/facts.json，一次写、内容为「旧 fact + 新 fact」
    expect(fsMocks.writeFileAtomic).toHaveBeenCalledTimes(1)
    const [factsPath, raw] = fsMocks.writeFileAtomic.mock.calls[0] as [string, string]
    expect(factsPath).toBe("E:/Novel/.novel/facts.json")
    const written = JSON.parse(raw) as { facts: Array<{ id: string; object: string }>; next_id: number }
    expect(written.facts.map((f) => f.id)).toEqual(["f1", "fact-2"])
    expect(written.facts[1]!.object).toBe("林烬左手受伤")
    // 读侧接线：facts 表变更后失效 temporal cache
    expect(validationMocks.clearTemporalFactsCache).toHaveBeenCalledWith("E:/Novel")
    // 未走「文件缺失 → 空表重建」的 warn 分支
    expect(loggerMocks.warn).not.toHaveBeenCalledWith(
      "Chapter Ingest",
      "facts file missing, rebuild empty (non-fatal)",
      expect.anything(),
    )
    expect(runCanonDualWriteHook).toHaveBeenCalledTimes(1)
  })

  it("facts.json 缺失 → 空表重建后写入（零迁移成本路径）", async () => {
    const snapshot = mkSnapshot({ newCanonFacts: ["旧城被洪水淹没"] })
    const { params } = mkParams(snapshot)
    await commitIngestSnapshot(params)

    expect(loggerMocks.warn).toHaveBeenCalledWith(
      "Chapter Ingest",
      "facts file missing, rebuild empty (non-fatal)",
      expect.objectContaining({ error: expect.stringContaining("ENOENT") }),
    )
    const raw = fsMocks.writeFileAtomic.mock.calls[0]![1] as string
    const written = JSON.parse(raw) as { facts: Array<{ id: string }> }
    expect(written.facts.map((f) => f.id)).toEqual(["fact-1"])
  })

  it("facts 段写入失败 → 仅 warn，提交点不抛错且 canon 钩子照常执行", async () => {
    fsMocks.readFile.mockRejectedValue(new Error("ENOENT: no facts.json"))
    fsMocks.writeFileAtomic.mockRejectedValue(new Error("EROFS: read-only fs"))

    const snapshot = mkSnapshot({ newCanonFacts: ["旧城被洪水淹没"] })
    const { params, runCanonDualWriteHook } = mkParams(snapshot)

    const result = await commitIngestSnapshot(params)

    expect(loggerMocks.warn).toHaveBeenCalledWith(
      "Chapter Ingest",
      "facts-store write skipped",
      expect.objectContaining({ error: expect.stringContaining("EROFS") }),
    )
    // 吞错边界不得中断提交后链路：facts 写入失败后 Canon 钩子仍按原语义执行。
    expect(result.status).toBe("committed")
    if (result.status !== "committed") throw new Error("expected committed result")
    expect(result.factsStoreFailed).toBe(true)
    expect(result.snapshot.revision).toBe(1)
    expect(result.snapshot.snapshotId).toBe("ch-0012-r1")
    expect(result.sourceBinding).toBeNull()
    expect(result.receipt).toBeNull()
    expect(result.canonOutcome).toEqual({ status: "skipped", reason: "no_deps" })
    expect(runCanonDualWriteHook).toHaveBeenCalledTimes(1)
    expect(validationMocks.clearTemporalFactsCache).not.toHaveBeenCalled()
  })

  it("legacy 无 sourceRead：不额外读章节源，sourceBinding/receipt 为 null（不得读作 bound）", async () => {
    const snapshot = mkSnapshot({ newCanonFacts: [] })
    const { params } = mkParams(snapshot)

    const result = await commitIngestSnapshot(params)

    expect(result.status).toBe("committed")
    if (result.status !== "committed") throw new Error("expected committed result")
    expect(result.sourceBinding).toBeNull()
    expect(result.receipt).toBeNull()
    // 唯一一次 readFile 是 facts.json（无 facts 段会跳过写入）；从未读章节源。
    expect(fsMocks.readFile).toHaveBeenCalledTimes(1)
    expect((fsMocks.readFile.mock.calls[0] as unknown[])[0]).toBe("E:/Novel/.novel/facts.json")
    expect(ioMocks.saveSnapshot).toHaveBeenCalledTimes(1)
    expect(ioMocks.saveChapterIngestOutput).toHaveBeenCalledWith(
      "E:/Novel",
      result.snapshot,
      { title: "第十二章 雪夜" },
    )
  })

  it("sourceRead：校验后同路径严格相等才提交；output/Canon/receipt 共用 saver 返回的 normalized snapshot", async () => {
    const snapshot = mkSnapshot({
      newCanonFacts: [],
      revision: 7,
      snapshotId: "ch-0012-r7",
      supersedes: "ch-0012-r6",
      memorySyncedAt: "2020-01-01T00:00:00.000Z",
      isHistorical: true,
    })
    const sourceRead = mkSourceRead()
    fsMocks.readFile.mockImplementation(async (path: string) => {
      if (String(path) === sourceRead.readPath) return CHAPTER_SOURCE
      throw new Error("ENOENT: no facts.json")
    })
    const canonReport: ShadowWriteReport = {
      written: 1,
      queued: 0,
      results: [{ digest: "op-digest", legacy: { ok: true }, canon: { ok: true, revision: 23 }, consistent: true }],
      reconcile: { consistent: true, divergences: [] },
    }
    const canonOutcome = { status: "completed" as const, report: canonReport }
    const runCanonDualWriteHook = vi.fn(
      async (
        _deps: unknown,
        _projectPath: string,
        _fm: Record<string, unknown>,
        _snapshot: ChapterSnapshot,
        _now: number,
      ) => canonOutcome,
    )
    const { params } = mkParams(snapshot, { sourceRead, runCanonDualWriteHook })

    const result = await commitIngestSnapshot(params)

    expect(result.status).toBe("committed")
    if (result.status !== "committed") throw new Error("expected committed result")
    // 可信身份重置：saver 收到的是重置 revision/identity 的 candidate（非输入引用；
    // 输入上伪造的 revision/snapshotId/supersedes/isHistorical/memorySyncedAt 一律不采信）。
    // output/Canon/receipt 仍共用 saver 返回值。
    const saverInput = ioMocks.saveSnapshot.mock.calls[0]![1]
    expect(saverInput).not.toBe(snapshot)
    expect(saverInput.revision).toBeUndefined()
    expect(saverInput.snapshotId).toBeUndefined()
    expect(saverInput.supersedes).toBeUndefined()
    expect(saverInput.memorySyncedAt).toBeUndefined()
    expect(saverInput.isHistorical).toBe(false)
    expect(saverInput.sourceType).toBe("chapter")
    expect(saverInput.sourceSequence).toBe(12)
    expect(result.snapshot).not.toBe(snapshot)
    expect(result.snapshot.snapshotId).toBe("ch-0012-r1")
    expect(ioMocks.saveChapterIngestOutput).toHaveBeenCalledTimes(1)
    expect(ioMocks.saveChapterIngestOutput.mock.calls[0]![1]).toBe(result.snapshot)
    expect(ioMocks.saveChapterIngestOutput.mock.calls[0]![2]).toEqual(
      expect.objectContaining({ draftText: sourceRead.body ?? sourceRead.originalContent }),
    )
    expect(runCanonDualWriteHook).toHaveBeenCalledTimes(1)
    expect(runCanonDualWriteHook.mock.calls[0]![3]).toBe(result.snapshot)
    expect(result.canonOutcome).toBe(canonOutcome)

    expect(result.sourceBinding).toEqual({
      readPath: sourceRead.readPath,
      chapterNumber: 12,
      bodySha256: sourceRead.bodySha256,
      contentSha256: sourceRead.contentSha256,
    })
    expect(result.receipt).toEqual({
      readPath: sourceRead.readPath,
      chapterNumber: 12,
      bodySha256: sourceRead.bodySha256,
      contentSha256: sourceRead.contentSha256,
      snapshotIdAtExtractionCommit: "ch-0012-r1",
      snapshotRevisionAtExtractionCommit: 1,
      snapshotJsonSha256AtExtractionCommit: await computeCheckpointDigest(
        JSON.stringify(result.snapshot, null, 2),
      ),
      canonOutcome,
    })
    // 无正文/无 originalContent 进入可发布结果。
    expect(Object.keys(result.sourceBinding!)).not.toContain("originalContent")
    expect(JSON.stringify(result.receipt)).not.toContain("正文内容")
  })

  it("提交顺序：同路径源复查 → 严格相等 → saveSnapshot → output/Canon（同一 signal 在 save 前检查）", async () => {
    const snapshot = mkSnapshot({ newCanonFacts: [] })
    const sourceRead = mkSourceRead()
    fsMocks.readFile.mockImplementation(async (path: string) => {
      if (String(path) === sourceRead.readPath) return CHAPTER_SOURCE
      throw new Error("ENOENT: no facts.json")
    })
    const { params, runCanonDualWriteHook } = mkParams(snapshot, { sourceRead })

    const result = await commitIngestSnapshot(params)
    expect(result.status).toBe("committed")

    const sourceReadOrder = fsMocks.readFile.mock.invocationCallOrder[0]!
    const saveOrder = ioMocks.saveSnapshot.mock.invocationCallOrder[0]!
    const outputOrder = ioMocks.saveChapterIngestOutput.mock.invocationCallOrder[0]!
    const canonOrder = runCanonDualWriteHook.mock.invocationCallOrder[0]!
    expect(sourceReadOrder).toBeLessThan(saveOrder)
    expect(saveOrder).toBeLessThan(outputOrder)
    expect(outputOrder).toBeLessThan(canonOrder)
  })

  it("同路径内容变化 → source_changed；本次 saveSnapshot/output/facts/Canon 全部未开始", async () => {
    const snapshot = mkSnapshot({ newCanonFacts: [] })
    const sourceRead = mkSourceRead()
    fsMocks.readFile.mockImplementation(async (path: string) => {
      if (String(path) === sourceRead.readPath) return `${CHAPTER_SOURCE}外部改写`
      throw new Error("ENOENT: no facts.json")
    })
    const { params, runCanonDualWriteHook } = mkParams(snapshot, { sourceRead })

    const result = await commitIngestSnapshot(params)

    expect(result).toEqual({
      status: "source_changed",
      sourceReadRef: {
        readPath: sourceRead.readPath,
        chapterNumber: 12,
        bodySha256: sourceRead.bodySha256,
        contentSha256: sourceRead.contentSha256,
      },
    })
    expect(ioMocks.saveSnapshot).not.toHaveBeenCalled()
    expect(ioMocks.saveChapterIngestOutput).not.toHaveBeenCalled()
    expect(fsMocks.writeFileAtomic).not.toHaveBeenCalled()
    expect(runCanonDualWriteHook).not.toHaveBeenCalled()
    // 只做了源复查一次读；未进入 facts 段。
    expect(fsMocks.readFile).toHaveBeenCalledTimes(1)
  })

  it("同路径不可读 → source_unavailable（不当成匹配），零 save/output/facts/Canon", async () => {
    const snapshot = mkSnapshot({ newCanonFacts: [] })
    const sourceRead = mkSourceRead()
    fsMocks.readFile.mockImplementation(async (path: string) => {
      if (String(path) === sourceRead.readPath) throw new Error("EACCES: permission denied")
      throw new Error("ENOENT: no facts.json")
    })
    const { params, runCanonDualWriteHook } = mkParams(snapshot, { sourceRead })

    const result = await commitIngestSnapshot(params)

    expect(result.status).toBe("source_unavailable")
    if (result.status !== "source_unavailable") throw new Error("expected source_unavailable")
    expect(result.reason).toContain("EACCES")
    expect(result.sourceReadRef?.readPath).toBe(sourceRead.readPath)
    expect(ioMocks.saveSnapshot).not.toHaveBeenCalled()
    expect(ioMocks.saveChapterIngestOutput).not.toHaveBeenCalled()
    expect(fsMocks.writeFileAtomic).not.toHaveBeenCalled()
    expect(runCanonDualWriteHook).not.toHaveBeenCalled()
  })

  it("同一 AbortSignal 在 saveSnapshot 前已取消 → cancelled，零 save/output/facts/Canon", async () => {
    const snapshot = mkSnapshot({ newCanonFacts: [] })
    const sourceRead = mkSourceRead()
    const controller = new AbortController()
    // 源复查这一步完成后才取消 → 只能由紧跟 saveSnapshot 前的同一 signal 检查拦住。
    fsMocks.readFile.mockImplementation(async (path: string) => {
      if (String(path) === sourceRead.readPath) {
        controller.abort()
        return CHAPTER_SOURCE
      }
      throw new Error("ENOENT: no facts.json")
    })
    const { params, runCanonDualWriteHook } = mkParams(snapshot, { sourceRead, signal: controller.signal })

    const result = await commitIngestSnapshot(params)

    expect(result.status).toBe("cancelled")
    if (result.status !== "cancelled") throw new Error("expected cancelled")
    expect(result.sourceReadRef?.readPath).toBe(sourceRead.readPath)
    expect(ioMocks.saveSnapshot).not.toHaveBeenCalled()
    expect(ioMocks.saveChapterIngestOutput).not.toHaveBeenCalled()
    expect(fsMocks.writeFileAtomic).not.toHaveBeenCalled()
    expect(runCanonDualWriteHook).not.toHaveBeenCalled()
  })

  it("实体校验异常被非致命 catch 吸收后，源守卫仍在 catch 外执行：变化仍拒绝", async () => {
    validationMocks.linkSnapshotEntities.mockRejectedValueOnce(new Error("link boom"))
    const snapshot = mkSnapshot({ newCanonFacts: [] })
    const sourceRead = mkSourceRead()
    fsMocks.readFile.mockImplementation(async (path: string) => {
      if (String(path) === sourceRead.readPath) return `${CHAPTER_SOURCE}改`
      throw new Error("ENOENT: no facts.json")
    })
    const { params } = mkParams(snapshot, { sourceRead })

    const result = await commitIngestSnapshot(params)

    expect(loggerMocks.warn).toHaveBeenCalledWith(
      "Chapter Ingest",
      "Validation failed",
      expect.objectContaining({ error: expect.stringContaining("link boom") }),
    )
    expect(result.status).toBe("source_changed")
    expect(ioMocks.saveSnapshot).not.toHaveBeenCalled()
  })

  it.each([
    { name: "读拒绝（权限类）", arrange: () => fsMocks.readFile.mockRejectedValue(new Error("EACCES: permission denied")) },
    { name: "损坏 JSON", arrange: () => fsMocks.readFile.mockResolvedValue("{{{corrupt not json") },
    { name: "facts 非数组", arrange: () => fsMocks.readFile.mockResolvedValue(JSON.stringify({ schema_version: "facts/1.0", facts: "not-array", episodes: [], next_id: 5 })) },
    { name: "episodes 形状非法", arrange: () => fsMocks.readFile.mockResolvedValue(JSON.stringify({ schema_version: "facts/1.0", facts: [], episodes: [{ chapter: "x" }], next_id: 1 })) },
    { name: "next_id 非法", arrange: () => fsMocks.readFile.mockResolvedValue(JSON.stringify({ schema_version: "facts/1.0", facts: [], episodes: [], next_id: 0 })) },
  ])("facts.json $name → committed + factsStoreFailed，绝不以空表覆写旧表且 facts 零写", async ({ arrange }) => {
    arrange()

    const snapshot = mkSnapshot({ newCanonFacts: ["旧城被洪水淹没"] })
    const { params, runCanonDualWriteHook } = mkParams(snapshot)

    const result = await commitIngestSnapshot(params)

    expect(result.status).toBe("committed")
    if (result.status !== "committed") throw new Error("expected committed result")
    expect(result.factsStoreFailed).toBe(true)
    expect(loggerMocks.warn).toHaveBeenCalledWith(
      "Chapter Ingest",
      "facts-store write skipped",
      expect.anything(),
    )
    // 损坏旧表绝不被当空表覆写：facts.json 一次都未写。
    expect(fsMocks.writeFileAtomic).not.toHaveBeenCalled()
    expect(runCanonDualWriteHook).toHaveBeenCalledTimes(1)
  })

  it("真实 facts-store：#162.4 同章改删重提交替换旧事实并清理已删项；完全重复零写且不复活 retired 行", async () => {
    // 1) 同章完全一致重放（含 active + retired 行）→ 零写盘幂等跳过，retired 行不复活。
    let exactSeeded = emptyFactsFile()
    exactSeeded = addFact(exactSeeded, { subject: "林烬", predicate: "状态", object: "林烬：持剑", valid_at: 12, source: "chapter-ingest newCanonFacts" })
    exactSeeded = addFact(exactSeeded, { subject: "旧城", predicate: "状态", object: "旧城：无恙", valid_at: 12, source: "chapter-ingest newCanonFacts" })
    exactSeeded = { ...exactSeeded, facts: exactSeeded.facts.map(f => f.id === "fact-2" ? { ...f, invalid_at: 12, expired_at: 12 } : f) }
    exactSeeded = recordEpisode(exactSeeded, 12, ["fact-1", "fact-2"])
    fsMocks.readFile.mockResolvedValue(saveFactsFile(exactSeeded))
    const exactRes = await commitIngestSnapshot(mkParams(mkSnapshot({ newCanonFacts: ["林烬：持剑", "旧城：无恙"] })).params)
    if (exactRes.status !== "committed") throw new Error("expected committed result")
    expect(exactRes.factsStoreFailed).toBe(false)
    expect(fsMocks.writeFileAtomic).not.toHaveBeenCalled()

    // 2) 种表：fact-1 active 同章 / fact-2 retired 同章 / fact-3 同章将被移除 /
    // fact-4 同 wording 异章（valid_at 11）；episode(12) 已含 fact-1/fact-2。
    let seeded = emptyFactsFile()
    seeded = addFact(seeded, { subject: "林烬", predicate: "状态", object: "林烬：持剑", valid_at: 12, source: "chapter-ingest newCanonFacts" })
    seeded = addFact(seeded, { subject: "旧城", predicate: "状态", object: "旧城：无恙", valid_at: 12, source: "chapter-ingest newCanonFacts" })
    seeded = { ...seeded, facts: seeded.facts.map(f => f.id === "fact-2" ? { ...f, invalid_at: 12, expired_at: 12 } : f) }
    seeded = addFact(seeded, { subject: "路人", predicate: "状态", object: "路人：旁观", valid_at: 12, source: "chapter-ingest newCanonFacts" })
    seeded = addFact(seeded, { subject: "林烬", predicate: "状态", object: "林烬：持剑", valid_at: 11, source: "chapter-ingest newCanonFacts" })
    seeded = recordEpisode(seeded, 12, ["fact-1", "fact-2"])
    fsMocks.readFile.mockResolvedValue(saveFactsFile(seeded))

    const snapshot = mkSnapshot({ newCanonFacts: ["林烬：持剑", "旧城：无恙", "林烬：新伤"] })
    const { params, runCanonDualWriteHook } = mkParams(snapshot)
    const r1 = await commitIngestSnapshot(params)
    if (r1.status !== "committed") throw new Error("expected committed result")
    expect(r1.factsStoreFailed).toBe(false)

    // #162.4：同章改删 newCanonFacts 时清除该章旧事实（含已删 fact-3），异章 fact-4 保留，按新集合重建 chapter 12 事实与 episode。
    expect(fsMocks.writeFileAtomic).toHaveBeenCalledTimes(1)
    const written1 = loadFactsFile(fsMocks.writeFileAtomic.mock.calls[0]![1] as string)
    expect(written1.facts.map(f => f.id)).toEqual(["fact-4", "fact-5", "fact-6", "fact-7"])
    expect(written1.next_id).toBe(8)
    expect(written1.facts.find(f => f.id === "fact-4")?.valid_at).toBe(11)
    expect(written1.facts.filter(f => f.valid_at === 12).map(f => f.object)).toEqual([
      "林烬：持剑",
      "旧城：无恙",
      "林烬：新伤",
    ])
    const ep12 = written1.episodes.find(e => e.chapter === 12)
    expect(ep12?.fact_ids).toEqual(["fact-5", "fact-6", "fact-7"])

    // 完全重复第二次：以第一次落盘内容为输入重放 → 零追加零写盘。
    fsMocks.readFile.mockResolvedValue(fsMocks.writeFileAtomic.mock.calls[0]![1] as string)
    fsMocks.writeFileAtomic.mockClear()
    const r2 = await commitIngestSnapshot(mkParams(mkSnapshot({ newCanonFacts: ["林烬：持剑", "旧城：无恙", "林烬：新伤"] })).params)
    if (r2.status !== "committed") throw new Error("expected committed result")
    expect(r2.factsStoreFailed).toBe(false)
    expect(fsMocks.writeFileAtomic).not.toHaveBeenCalled()

    // 同 wording 异章：新 valid_at 不复用同章键，独立追加。
    fsMocks.writeFileAtomic.mockClear()
    const r3 = await commitIngestSnapshot(mkParams(mkSnapshot({ chapterNumber: 13, newCanonFacts: ["林烬：持剑"] })).params)
    if (r3.status !== "committed") throw new Error("expected committed result")
    const written3 = loadFactsFile(fsMocks.writeFileAtomic.mock.calls[0]![1] as string)
    const ch13 = written3.facts.filter(f => f.object === "林烬：持剑" && f.valid_at === 13)
    expect(ch13).toHaveLength(1)
    expect(ch13[0]!.id).not.toBe("fact-5")
    expect(runCanonDualWriteHook).toHaveBeenCalled()
  })

  it("DEF-034: 实体/正史校验抛错时在落盘快照中持久化 validation_failed 告警（不清空为 []）", async () => {
    validationMocks.validateCanonConflicts.mockRejectedValueOnce(new Error("canon db offline"))
    const snapshot = mkSnapshot({ newCanonFacts: [] })
    const { params } = mkParams(snapshot)
    const result = await commitIngestSnapshot(params)
    expect(result.status).toBe("committed")
    if (result.status !== "committed") throw new Error("expected committed result")
    expect(result.snapshot.validationWarnings).toEqual([
      expect.objectContaining({
        type: "validation_failed",
        message: expect.stringContaining("canon db offline"),
      }),
    ])
  })

  it("AI-P1-6: 传入 sourceRead 时将章节正文透传给 validateCanonConflicts 执行原文引用接地校验", async () => {
    const snapshot = mkSnapshot({ newCanonFacts: [] })
    const sourceRead = {
      ...mkSourceRead(),
      body: "林渊按住刀柄，冷声道：今夜谁也不许越过石桥。",
    }
    fsMocks.readFile.mockImplementation(async (path: string) => {
      if (String(path) === sourceRead.readPath) return sourceRead.originalContent
      throw new Error("ENOENT: no facts.json")
    })
    const { params } = mkParams(snapshot, { sourceRead })
    const result = await commitIngestSnapshot(params)
    expect(result.status).toBe("committed")
    expect(validationMocks.validateCanonConflicts).toHaveBeenCalledWith(
      params.pp,
      snapshot,
      { chapterContent: sourceRead.body },
    )
  })
})

describe("Issue #93 / #114 — facts subject sanitization, enriched predicates & idempotent backfill", () => {
  it("cleans dirty/truncated subjects and extracts enriched predicates from Chinese narrative facts", () => {
    expect(sanitizeFactSubject("1. 《林澈》的，随后离开")).toBe("林澈")
    expect(sanitizeFactSubject("- 【周守业】在")).toBe("周守业")

    const loc = extractEnrichedFactEntry("林澈抵达黑塔", "ch-5")
    expect(loc).toEqual({ subject: "林澈", predicate: "位置", object: "黑塔", structured: true })

    const realm = extractEnrichedFactEntry("林澈突破至金丹中期", "ch-8")
    expect(realm).toEqual({ subject: "林澈", predicate: "修为", object: "金丹中期", structured: true })

    const life = extractEnrichedFactEntry("赵无极战死于青石岭", "ch-9")
    expect(life).toEqual({ subject: "赵无极", predicate: "生命状态", object: "战死于青石岭", structured: true })
  })

  it("commitIngestSnapshot supersedes prior legacy unstructured narrative facts across chapters", async () => {
    let seeded = emptyFactsFile()
    seeded = addFact(seeded, {
      subject: "1. 林澈在，青云",
      predicate: "状态",
      object: "林澈来到青云山",
      valid_at: 2,
      source: "chapter-ingest newCanonFacts",
    })
    fsMocks.readFile.mockResolvedValue(saveFactsFile(seeded))

    const res = await commitIngestSnapshot(
      mkParams(mkSnapshot({ chapterNumber: 9, newCanonFacts: ["林澈抵达黑塔"] })).params,
    )
    expect(res.status).toBe("committed")
    if (res.status !== "committed") throw new Error("expected committed")
    expect(res.factsSupersededCount).toBe(1)

    const written = loadFactsFile(fsMocks.writeFileAtomic.mock.calls[0]![1] as string)
    expect(written.facts[0]?.invalid_at).toBe(9)
    expect(written.facts[0]?.supersededBy).toBe("fact-2")
    expect(written.facts[1]).toMatchObject({ subject: "林澈", predicate: "位置", object: "黑塔" })
  })

  it("sanitizeAndSupersedeLegacyFacts and backfillLegacyFactsAndPromotions are idempotent and respect promotions single-writer boundary", async () => {
    let legacyFacts = emptyFactsFile()
    legacyFacts = addFact(legacyFacts, {
      subject: "- 林澈的",
      predicate: "状态",
      object: "林澈来到青云山",
      valid_at: 1,
      source: "chapter-ingest newCanonFacts",
    })
    legacyFacts = addFact(legacyFacts, {
      subject: "林澈",
      predicate: "状态",
      object: "林澈抵达黑塔",
      valid_at: 6,
      source: "chapter-ingest newCanonFacts",
    })
    const firstPure = sanitizeAndSupersedeLegacyFacts(legacyFacts)
    expect(firstPure.changed).toBe(true)
    expect(firstPure.predicatesEnriched).toBe(2)
    expect(firstPure.supersededCount).toBe(1)
    expect(firstPure.next.facts[0]).toMatchObject({
      subject: "林澈",
      predicate: "位置",
      object: "青云山",
      invalid_at: 6,
      supersededBy: "fact-2",
    })
    expect(sanitizeAndSupersedeLegacyFacts(firstPure.next).changed).toBe(false)

    const legacyPromoStore = {
      records: {
        "canon-dual-write:ch-1:ep-1:1": {
          channel: "canon-dual-write" as const,
          sourceRef: { chapterId: "ch-1", chapterNumber: 1, revision: 1 },
          targetRef: { entryId: "e-1" },
          acceptTimestamp: "2026-12-01T00:00:00Z",
          replayKey: "canon-dual-write:ch-1:ep-1:1",
          gatePass: { decisionGates: true, consistencyP0: true, manualFinal: false, evaluatedAt: "2026-12-01T00:00:00Z" },
          finalSnapshot: { chapterId: "ch-1", contentDigestPrefix: "abcd", extractedAt: "2026-12-01T00:00:00Z" },
          trustSource: { adrTrust: "full" as const, license: "MIT" },
          status: "promoted" as const,
          recordedAt: "2026-12-01T00:00:00Z",
        },
      },
    }
    const promoFilled = backfillLegacyPromotionIndexModes(legacyPromoStore)
    expect(promoFilled.changed).toBe(true)
    expect(promoFilled.backfilledCount).toBe(1)
    expect(promoFilled.next.records["canon-dual-write:ch-1:ep-1:1"]?.indexMode).toBe("fts_only")
    expect(backfillLegacyPromotionIndexModes(promoFilled.next).changed).toBe(false)

    const memFiles = new Map<string, string>([
      ["E:/Novel/.novel/facts.json", saveFactsFile(legacyFacts)],
      ["E:/Novel/.novel/promotions.json", JSON.stringify(legacyPromoStore)],
    ])
    fsMocks.readFile.mockImplementation(async (p: string) => {
      const hit = memFiles.get(String(p))
      if (hit === undefined) throw new Error("ENOENT")
      return hit
    })
    fsMocks.writeFileAtomic.mockImplementation(async (p: string, c: string) => {
      memFiles.set(String(p), c)
    })

    // Without writePromotionsStore callback: writes facts.json ONLY, never directly writes promotions.json
    const run1 = await backfillLegacyFactsAndPromotions("E:/Novel")
    expect(run1.factsUpdated).toBe(true)
    expect(run1.supersededCount).toBe(1)
    expect(run1.promotionsBackfilledCount).toBe(1)
    expect(run1.promotionsPersisted).toBe(false)
    expect(run1.promotionsPendingWrite).toBe(true)
    expect(fsMocks.writeFileAtomic).toHaveBeenCalledTimes(1)
    expect(fsMocks.writeFileAtomic.mock.calls[0]![0]).toBe("E:/Novel/.novel/facts.json")

    // Second run with callback: facts.json is already clean (no rewrite), promotions delegated via callback
    fsMocks.writeFileAtomic.mockClear()
    const writePromotionsStore = vi.fn(async (_pp: string, store: unknown) => {
      memFiles.set("E:/Novel/.novel/promotions.json", JSON.stringify(store))
    })
    const run2 = await backfillLegacyFactsAndPromotions("E:/Novel", { writePromotionsStore })
    expect(run2.factsUpdated).toBe(false)
    expect(fsMocks.writeFileAtomic).not.toHaveBeenCalled()
    expect(run2.promotionsPersisted).toBe(true)
    expect(writePromotionsStore).toHaveBeenCalledTimes(1)
  })

  it("P1-1 & P1-2: distinguishes reverse verbs, filters cognitive subjects, and never auto-supersedes multi-value 持有/能力/关系", () => {
    // 反向动词区分对象前缀，避免与正向到达/加入/结盟混同
    expect(extractEnrichedFactEntry("林澈离开青云山", "ch-3")).toEqual({
      subject: "林澈",
      predicate: "位置",
      object: "已离开:青云山",
      structured: true,
    })
    expect(extractEnrichedFactEntry("林澈叛出玄天宗", "ch-4")).toEqual({
      subject: "林澈",
      predicate: "身份",
      object: "已脱离:玄天宗",
      structured: true,
    })
    expect(extractEnrichedFactEntry("韩立背叛血煞盟", "ch-5")).toEqual({
      subject: "韩立",
      predicate: "关系",
      object: "已背叛:血煞盟",
      structured: true,
    })
    // 认知嵌套句不应被误抽为 "陈凡得知林玄" 身亡
    const nested = extractEnrichedFactEntry("陈凡得知林玄身亡", "ch-6")
    expect(nested.predicate).not.toBe("生命状态")

    // 多值谓词（持有 / 能力 / 关系）跨章新增不同对象时不互相覆盖；仅反向前缀闭合对应原对象
    let multi = emptyFactsFile()
    multi = addFact(multi, { subject: "林澈", predicate: "持有", object: "玄铁剑", valid_at: 1, source: "s" })
    multi = addFact(multi, { subject: "林澈", predicate: "持有", object: "护心玉", valid_at: 2, source: "s" })
    multi = addFact(multi, { subject: "林澈", predicate: "持有", object: "已失去:玄铁剑", valid_at: 4, source: "s" })
    multi = addFact(multi, { subject: "林澈", predicate: "能力", object: "御剑术", valid_at: 1, source: "s" })
    multi = addFact(multi, { subject: "林澈", predicate: "能力", object: "炼丹术", valid_at: 3, source: "s" })
    multi = addFact(multi, { subject: "林澈", predicate: "关系", object: "青岚宗", valid_at: 1, source: "s" })
    multi = addFact(multi, { subject: "林澈", predicate: "关系", object: "玄武阁", valid_at: 2, source: "s" })
    multi = addFact(multi, { subject: "林澈", predicate: "关系", object: "已背叛:青岚宗", valid_at: 5, source: "s" })

    const cleaned = sanitizeAndSupersedeLegacyFacts(multi)
    const byObj = (obj: string) => cleaned.next.facts.find((f) => f.object === obj)
    expect(byObj("玄铁剑")?.invalid_at).toBe(4)
    expect(byObj("护心玉")?.invalid_at).toBeUndefined()
    expect(byObj("御剑术")?.invalid_at).toBeUndefined()
    expect(byObj("炼丹术")?.invalid_at).toBeUndefined()
    expect(byObj("青岚宗")?.invalid_at).toBe(5)
    expect(byObj("玄武阁")?.invalid_at).toBeUndefined()
  })

  it("Issue #148: extracts business/dividend/contract/revenue/pricing predicates (including long & colon-prefixed sentences) and supersedes cross-chapter changes", async () => {
    expect(extractEnrichedFactEntry("沈青分红比例调整为四成", "ch-10")).toEqual({
      subject: "沈青",
      predicate: "分红份额",
      object: "四成",
      structured: true,
    })
    expect(extractEnrichedFactEntry("经过三轮谈判后，沈青分红改为五成", "ch-20")).toEqual({
      subject: "沈青",
      predicate: "分红份额",
      object: "五成",
      structured: true,
    })
    expect(extractEnrichedFactEntry("沈青签订三七分红供货契约", "ch-12")).toEqual({
      subject: "沈青",
      predicate: "契约",
      object: "三七分红供货契约",
      structured: true,
    })
    expect(extractEnrichedFactEntry("沈青解除三七分红供货契约", "ch-30")).toEqual({
      subject: "沈青",
      predicate: "契约",
      object: "已解除:三七分红供货契约",
      structured: true,
    })
    expect(extractEnrichedFactEntry("外门丹房：月营收突破五千灵石", "ch-15")).toEqual({
      subject: "外门丹房",
      predicate: "营收账目",
      object: "五千灵石",
      structured: true,
    })
    expect(extractEnrichedFactEntry("回气丹售价定为五灵石", "ch-16")).toEqual({
      subject: "回气丹",
      predicate: "定价",
      object: "五灵石",
      structured: true,
    })

    // 1. 存量未结构化商战/分红/契约/营收/定价 + 保守非结构化状态取代
    let legacy = emptyFactsFile()
    legacy = addFact(legacy, { subject: "沈青", predicate: "状态", object: "沈青分红比例定为三成", valid_at: 10, source: "s" })
    legacy = addFact(legacy, { subject: "沈青", predicate: "状态", object: "沈青分红比例调整为五成", valid_at: 20, source: "s" })
    legacy = addFact(legacy, { subject: "沈青", predicate: "状态", object: "沈青签订灵药供货契约", valid_at: 10, source: "s" })
    legacy = addFact(legacy, { subject: "沈青", predicate: "状态", object: "沈青签订丹炉租赁契约", valid_at: 15, source: "s" })
    legacy = addFact(legacy, { subject: "沈青", predicate: "状态", object: "沈青改签灵药供货契约（五五分）", valid_at: 25, source: "s" })
    legacy = addFact(legacy, { subject: "外门丹房", predicate: "状态", object: "外门丹房月营收突破五千灵石", valid_at: 12, source: "s" })
    legacy = addFact(legacy, { subject: "外门丹房", predicate: "状态", object: "外门丹房月营收增至一万灵石", valid_at: 28, source: "s" })
    legacy = addFact(legacy, { subject: "外门账房", predicate: "状态", object: "外门账房：库存灵石三百枚", valid_at: 5, source: "s" })
    legacy = addFact(legacy, { subject: "外门账房", predicate: "状态", object: "外门账房：库存灵石仅剩五十枚", valid_at: 18, source: "s" })
    // 无关多属性状态不得误取代
    legacy = addFact(legacy, { subject: "林烬", predicate: "状态", object: "林烬：持剑", valid_at: 5, source: "s" })
    legacy = addFact(legacy, { subject: "林烬", predicate: "状态", object: "林烬：新伤", valid_at: 18, source: "s" })

    const res = sanitizeAndSupersedeLegacyFacts(legacy)
    expect(res.changed).toBe(true)
    expect(res.supersededCount).toBe(4)
    expect(res.next.facts[0]?.invalid_at).toBe(20) // 三成 -> 五成
    expect(res.next.facts[2]?.invalid_at).toBe(25) // 灵药供货契约 -> 改签灵药供货契约
    expect(res.next.facts[3]?.invalid_at).toBeUndefined() // 丹炉租赁契约未受影响
    expect(res.next.facts[5]?.invalid_at).toBe(28) // 五千灵石 -> 一万灵石
    expect(res.next.facts[7]?.invalid_at).toBe(18) // 库存灵石三百枚 -> 仅剩五十枚
    expect(res.next.facts[9]?.invalid_at).toBeUndefined() // 林烬：持剑 不被 林烬：新伤 误取代
    expect(sanitizeAndSupersedeLegacyFacts(res.next).changed).toBe(false)

    // 2. applyChapterFactsToStore 实时摄取路径对非结构化同类指标冲突也能触发 supersedeFacts
    let liveSeeded = emptyFactsFile()
    liveSeeded = addFact(liveSeeded, {
      subject: "外门账房",
      predicate: "状态",
      object: "外门账房：库存灵石三百枚",
      valid_at: 5,
      source: "chapter-ingest newCanonFacts",
    })
    fsMocks.readFile.mockResolvedValue(saveFactsFile(liveSeeded))
    fsMocks.writeFileAtomic.mockClear()

    const liveCommit = await commitIngestSnapshot(
      mkParams(mkSnapshot({ chapterNumber: 18, newCanonFacts: ["外门账房：库存灵石仅剩五十枚"] })).params,
    )
    expect(liveCommit.status).toBe("committed")
    if (liveCommit.status !== "committed") throw new Error("expected committed")
    expect(liveCommit.factsSupersededCount).toBe(1)
    const liveWritten = loadFactsFile(fsMocks.writeFileAtomic.mock.calls[0]![1] as string)
    expect(liveWritten.facts[0]?.invalid_at).toBe(18)
    expect(liveWritten.facts[0]?.supersededBy).toBe("fact-2")
  })

  it("SPEC-C-002 (#196.10): 存在既有快照重摄覆盖时向 runCanonDualWriteHook 透传 retractPriorChapterTransaction=true，首次摄取不传", async () => {
    const normalizedSnap = normalizeChapterSnapshot(mkSnapshot({ chapterNumber: 12, revision: 1 }))
    expect(normalizedSnap).not.toBeNull()
    const existingSnap = ensureSnapshotIdentity(normalizedSnap!)
    ioMocks.readSnapshotForReplacement.mockResolvedValueOnce({
      raw: JSON.stringify(existingSnap),
      snapshot: existingSnap,
    })

    const reingest = mkParams(mkSnapshot({ chapterNumber: 12 }))
    const res = await commitIngestSnapshot(reingest.params)
    expect(res.status).toBe("committed")
    expect(reingest.runCanonDualWriteHook).toHaveBeenCalledWith(
      undefined,
      "E:/Novel",
      expect.any(Object),
      expect.objectContaining({ chapterNumber: 12 }),
      expect.any(Number),
      undefined,
      expect.objectContaining({ retractPriorChapterTransaction: true }),
    )

    // 首次摄取（readSnapshotForReplacement 返回 null）不带 retractPriorChapterTransaction
    ioMocks.readSnapshotForReplacement.mockResolvedValueOnce(null)
    const first = mkParams(mkSnapshot({ chapterNumber: 13 }))
    await commitIngestSnapshot(first.params)
    const firstHookCall = first.runCanonDualWriteHook.mock.calls[0] as unknown[] | undefined
    expect(firstHookCall?.[6]).toBeUndefined()
  })

  it("#207.5: buildIngestOutputOptions 按 fm.title -> 正文首行 H1 -> snapshot.chapterTitle 级联提取标题", async () => {
    // 1. fm.title 缺失时从正文首行 H1 提取
    const h1Source = mkSourceRead({
      body: "# 第十二章 暗潮涌动\n\n夜雨落满石阶。",
      originalContent: "---\ntype: chapter\nchapter_number: 12\n---\n\n# 第十二章 暗潮涌动\n\n夜雨落满石阶。",
    })
    fsMocks.readFile.mockImplementation(async (p: string) => {
      if (p === h1Source.readPath) return h1Source.originalContent
      throw new Error("ENOENT: no facts.json")
    })
    const fromH1 = mkParams(mkSnapshot({ chapterNumber: 12, chapterTitle: "快照兜底标题" }), {
      fm: {},
      sourceRead: h1Source,
    })
    const resH1 = await commitIngestSnapshot(fromH1.params)
    expect(resH1.status).toBe("committed")
    expect(ioMocks.saveChapterIngestOutput).toHaveBeenLastCalledWith(
      "E:/Novel",
      expect.objectContaining({ chapterNumber: 12 }),
      expect.objectContaining({ title: "第十二章 暗潮涌动" }),
    )

    // 2. fm.title 与正文 H1 均缺失时回退到 snapshot.chapterTitle
    const plainSource = mkSourceRead({
      body: "没有 H1 标题的正文首段。",
      originalContent: "---\ntype: chapter\nchapter_number: 12\n---\n\n没有 H1 标题的正文首段。",
    })
    fsMocks.readFile.mockImplementation(async (p: string) => {
      if (p === plainSource.readPath) return plainSource.originalContent
      throw new Error("ENOENT: no facts.json")
    })
    const fromSnapshot = mkParams(mkSnapshot({ chapterNumber: 12, chapterTitle: "快照兜底标题" }), {
      fm: {},
      sourceRead: plainSource,
    })
    const resSnap = await commitIngestSnapshot(fromSnapshot.params)
    expect(resSnap.status).toBe("committed")
    expect(ioMocks.saveChapterIngestOutput).toHaveBeenLastCalledWith(
      "E:/Novel",
      expect.objectContaining({ chapterNumber: 12 }),
      expect.objectContaining({ title: "快照兜底标题" }),
    )
  })

  it("Issue #215-5: 嵌入熔断开启跳过 *.vector-index.json，Canon 降级 fts_only (embedding_empty) 清理僵尸文件", async () => {
    resetEmbeddingCircuitBreaker()
    ioMocks.removeChapterVectorIndexFile.mockReset().mockResolvedValue(true)
    const deadEmbCfg = {
      enabled: true,
      endpoint: "http://127.0.0.1:18888/v1/embeddings",
      apiKey: "k",
      model: "bge-m3",
    }

    // 1) 未熔断但 Canon 返回 fts_only (embedding_empty) -> 清理僵尸 vector-index.json
    const ftsOnlyHook = vi.fn(async () => ({
      status: "completed" as const,
      report: {
        written: 1,
        queued: 0,
        results: [],
        reconcile: { consistent: true, divergences: [] },
        indexMode: "fts_only" as const,
        indexModeReason: "embedding_empty",
      },
    }))
    const first = mkParams(mkSnapshot({ chapterNumber: 12 }), {
      embeddingConfig: deadEmbCfg,
      runCanonDualWriteHook: ftsOnlyHook,
    })
    const res1 = await commitIngestSnapshot(first.params)
    expect(res1.status).toBe("committed")
    expect(ioMocks.removeChapterVectorIndexFile).toHaveBeenCalledWith("E:/Novel", 12)

    // 2) 连续 3 次失败触发熔断器 open -> 直接传 skipVectorIndex: true 跳过落盘
    for (let i = 0; i < 3; i++) {
      recordEmbeddingFailure(deadEmbCfg, "Network error reaching endpoint")
    }
    ioMocks.removeChapterVectorIndexFile.mockClear()
    const second = mkParams(mkSnapshot({ chapterNumber: 13 }), {
      embeddingConfig: deadEmbCfg,
      runCanonDualWriteHook: ftsOnlyHook,
    })
    const res2 = await commitIngestSnapshot(second.params)
    expect(res2.status).toBe("committed")
    expect(ioMocks.saveChapterIngestOutput).toHaveBeenLastCalledWith(
      "E:/Novel",
      expect.objectContaining({ chapterNumber: 13 }),
      expect.objectContaining({ skipVectorIndex: true }),
    )
    expect(ioMocks.removeChapterVectorIndexFile).not.toHaveBeenCalled()
    resetEmbeddingCircuitBreaker()
  })
})
