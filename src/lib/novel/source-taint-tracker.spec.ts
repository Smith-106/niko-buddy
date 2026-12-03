import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ChapterSnapshot } from "./chapter-ingest"

const fsMocks = vi.hoisted(() => ({
  readFile: vi.fn(),
  writeFileAtomic: vi.fn(),
  createDirectory: vi.fn(),
}))

vi.mock("@/commands/fs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/commands/fs")>()),
  readFile: (...args: unknown[]) => fsMocks.readFile(...args),
  writeFileAtomic: (...args: unknown[]) => fsMocks.writeFileAtomic(...args),
  createDirectory: (...args: unknown[]) => fsMocks.createDirectory(...args),
}))

import {
  bindChapterSourceReceipt,
  buildChapterSourceRefsFromSnapshot,
  computeSourceReceiptHash,
  createEmptySourceTaintLedger,
  isChapterSourceTainted,
  loadSourceTaintLedger,
  propagateCanonSourceTaint,
  recordIngestSourceReceipt,
  saveSourceTaintLedger,
} from "./source-taint-tracker"

beforeEach(() => {
  fsMocks.readFile.mockReset()
  fsMocks.writeFileAtomic.mockReset().mockResolvedValue(undefined)
  fsMocks.createDirectory.mockReset().mockResolvedValue(undefined)
})

describe("source-taint-tracker（MOD-09 源绑定收据与污点传播）", () => {
  it("computeSourceReceiptHash 对同源引用顺序无关且版本变更后哈希变化", () => {
    const h1 = computeSourceReceiptHash([
      { sourceId: "canon:sword", versionOrHash: "v1" },
      { sourceId: "canon:city", versionOrHash: "v2" },
    ])
    const h2 = computeSourceReceiptHash([
      { sourceId: "canon:city", versionOrHash: "v2" },
      { sourceId: "canon:sword", versionOrHash: "v1" },
    ])
    const h3 = computeSourceReceiptHash([
      { sourceId: "canon:sword", versionOrHash: "v2" },
      { sourceId: "canon:city", versionOrHash: "v2" },
    ])
    expect(h1).toHaveLength(64)
    expect(h1).toBe(h2)
    expect(h1).not.toBe(h3)
  })

  it("上游正史变更使收据失效时自动标记章节为 needs_review 并附脏源清单", () => {
    let ledger = createEmptySourceTaintLedger()
    ledger = bindChapterSourceReceipt(ledger, {
      chapterNumber: 3,
      chapterId: "chapter-003",
      path: "/proj/wiki/chapters/chapter-003.md",
      summary: "林渊接过黑剑。",
      sourceRefs: [
        { sourceId: "canon:weapon", versionOrHash: "h1" },
        { sourceId: "canon:sect", versionOrHash: "s1" },
      ],
    }).ledger
    ledger = bindChapterSourceReceipt(ledger, {
      chapterNumber: 4,
      chapterId: "chapter-004",
      path: "/proj/wiki/chapters/chapter-004.md",
      summary: "林渊离开城镇。",
      sourceRefs: [{ sourceId: "canon:city", versionOrHash: "c1" }],
    }).ledger

    expect(isChapterSourceTainted(ledger, 3)).toBeNull()

    const propagated = propagateCanonSourceTaint(ledger, [
      { sourceId: "canon:weapon", versionOrHash: "h2" },
      { sourceId: "canon:sect", versionOrHash: "s1" },
      { sourceId: "canon:city", versionOrHash: "c1" },
    ])

    expect(propagated.taintedChapters).toEqual([3])
    expect(propagated.report.dirtySourceIds).toEqual(["canon:weapon"])
    const ch3 = isChapterSourceTainted(propagated.ledger, "/proj/wiki/chapters/chapter-003.md")
    expect(ch3?.needs_review).toBe(true)
    expect(ch3?.dirtySources).toContain("canon:weapon")
    expect(ch3?.taintReasons[0]).toContain("canon:weapon")
    expect(isChapterSourceTainted(propagated.ledger, 4)).toBeNull()
  })

  it("buildChapterSourceRefsFromSnapshot 与 recordIngestSourceReceipt 非致命持久化", async () => {
    const snapshot: ChapterSnapshot = {
      chapterId: "chapter-002",
      chapterNumber: 2,
      summary: "摘要",
      characters: ["林渊"],
      locations: [],
      organizations: [],
      items: [],
      events: [],
      characterStateChanges: [],
      relationshipChanges: [],
      knowledgeChanges: [],
      foreshadowingChanges: [],
      newCanonFacts: ["林渊觉醒灵脉"],
      timelineEvents: [],
      conflicts: [],
      endingHook: "",
      graphNodes: [],
      graphEdges: [],
      revision: 1,
      snapshotId: "chapter-002-r1",
    }

    const refs = buildChapterSourceRefsFromSnapshot(snapshot)
    expect(refs.length).toBeGreaterThanOrEqual(2)

    fsMocks.readFile.mockRejectedValue(new Error("ENOENT"))
    const hash = await recordIngestSourceReceipt("/proj", "/proj/wiki/chapters/chapter-002.md", snapshot, "2026-12-03T00:00:00.000Z")
    expect(hash).toHaveLength(64)
    expect(fsMocks.writeFileAtomic).toHaveBeenCalledTimes(1)

    // 损坏 JSON 加载时安全降级为空台账
    fsMocks.readFile.mockResolvedValue("{corrupt")
    const fallback = await loadSourceTaintLedger("/proj")
    expect(fallback.entries).toEqual({})

    await saveSourceTaintLedger("/proj", createEmptySourceTaintLedger())
    expect(fsMocks.createDirectory).toHaveBeenCalledWith("/proj/.novel")
  })

  it("SPEC-1: recordIngestSourceReceipt 在共享正史引用哈希变化时自动污染先序依赖章节且不误伤无关章节", async () => {
    const sharedFact = "林渊掌控玄铁剑"
    const ch1Snapshot: ChapterSnapshot = {
      chapterId: "chapter-001",
      chapterNumber: 1,
      summary: "第1章首次确立玄铁剑正史",
      characters: ["林渊"],
      locations: [],
      organizations: [],
      items: [],
      events: [],
      characterStateChanges: [],
      relationshipChanges: [],
      knowledgeChanges: [],
      foreshadowingChanges: [],
      newCanonFacts: [sharedFact],
      timelineEvents: [],
      conflicts: [],
      endingHook: "",
      graphNodes: [],
      graphEdges: [],
      revision: 1,
      snapshotId: "chapter-001-r1",
    }
    const ch1Refs = buildChapterSourceRefsFromSnapshot(ch1Snapshot)
    const sharedFactRef = ch1Refs.find((r) => r.sourceId.startsWith("canon_fact:"))!

    let existingLedger = bindChapterSourceReceipt(createEmptySourceTaintLedger(), {
      chapterNumber: 1,
      chapterId: "chapter-001",
      path: "/proj/wiki/chapters/chapter-001.md",
      summary: ch1Snapshot.summary,
      sourceRefs: [...ch1Refs, { sourceId: "canon:旧宗门", versionOrHash: "stable_sect_hash" }],
    }).ledger
    existingLedger = bindChapterSourceReceipt(existingLedger, {
      chapterNumber: 3,
      chapterId: "chapter-003",
      path: "/proj/wiki/chapters/chapter-003.md",
      summary: "第3章仅引用独立地点",
      sourceRefs: [{ sourceId: "canon:北境山谷", versionOrHash: "valley_v1" }],
    }).ledger

    fsMocks.readFile.mockResolvedValue(JSON.stringify(existingLedger))
    const ch2Snapshot: ChapterSnapshot = {
      ...ch1Snapshot,
      chapterId: "chapter-002",
      chapterNumber: 2,
      summary: "第2章修订共享正史条目版本",
      revision: 2,
      snapshotId: "chapter-002-r2",
    }

    await recordIngestSourceReceipt("/proj", "/proj/wiki/chapters/chapter-002.md", ch2Snapshot, "2026-12-03T01:00:00.000Z")
    const writeCalls = fsMocks.writeFileAtomic.mock.calls
    const savedRaw = String(writeCalls[writeCalls.length - 1]?.[1] ?? "")
    const saved = JSON.parse(savedRaw) as { entries: Record<string, { needs_review: boolean; dirtySources: string[] }> }
    expect(saved.entries["1"]?.needs_review).toBe(true)
    expect(saved.entries["1"]?.dirtySources).toContain(sharedFactRef.sourceId)
    expect(saved.entries["2"]?.needs_review).toBe(false)
    expect(saved.entries["3"]?.needs_review).toBe(false)
  })

  it("NEW-STD-2: 多章共享同一 canon_fact 时后续无关章节入库不会误污已有章节", async () => {
    const sharedFact = "林渊掌控玄铁剑"
    const ch1Snap: ChapterSnapshot = {
      chapterId: "chapter-001",
      chapterNumber: 1,
      summary: "第1章共享正史",
      characters: ["林渊"],
      locations: [],
      organizations: [],
      items: [],
      events: [],
      characterStateChanges: [],
      relationshipChanges: [],
      knowledgeChanges: [],
      foreshadowingChanges: [],
      newCanonFacts: [sharedFact],
      timelineEvents: [],
      conflicts: [],
      endingHook: "",
      graphNodes: [],
      graphEdges: [],
      revision: 1,
      snapshotId: "chapter-001-r1",
    }
    const ch2Snap: ChapterSnapshot = {
      ...ch1Snap,
      chapterId: "chapter-002",
      chapterNumber: 2,
      summary: "第2章再次提及共享正史",
      snapshotId: "chapter-002-r1",
    }
    const ch3Snap: ChapterSnapshot = {
      ...ch1Snap,
      chapterId: "chapter-003",
      chapterNumber: 3,
      summary: "第3章完全无关支线",
      characters: ["韩立"],
      newCanonFacts: ["韩立抵达七玄门"],
      snapshotId: "chapter-003-r1",
    }

    let ledger = bindChapterSourceReceipt(createEmptySourceTaintLedger(), {
      chapterNumber: 1,
      chapterId: "chapter-001",
      path: "/proj/wiki/chapters/chapter-001.md",
      sourceRefs: buildChapterSourceRefsFromSnapshot(ch1Snap),
    }).ledger
    ledger = bindChapterSourceReceipt(ledger, {
      chapterNumber: 2,
      chapterId: "chapter-002",
      path: "/proj/wiki/chapters/chapter-002.md",
      sourceRefs: buildChapterSourceRefsFromSnapshot(ch2Snap),
    }).ledger

    fsMocks.readFile.mockResolvedValue(JSON.stringify(ledger))
    await recordIngestSourceReceipt("/proj", "/proj/wiki/chapters/chapter-003.md", ch3Snap, "2026-12-03T02:00:00.000Z")

    const writeCalls = fsMocks.writeFileAtomic.mock.calls
    const saved = JSON.parse(String(writeCalls[writeCalls.length - 1]?.[1] ?? "{}")) as {
      entries: Record<string, { needs_review: boolean; dirtySources: string[] }>
    }
    expect(saved.entries["1"]?.needs_review).toBe(false)
    expect(saved.entries["2"]?.needs_review).toBe(false)
    expect(saved.entries["3"]?.needs_review).toBe(false)
  })
})
