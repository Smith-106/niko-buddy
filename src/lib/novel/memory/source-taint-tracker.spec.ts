import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ChapterSnapshot } from "../chapter/chapter-ingest"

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
  evaluateSourceLivenessForPendingAndApplied,
  isChapterSourceTainted,
  loadSourceTaintLedger,
  propagateCanonSourceTaint,
  propagateDeletedChapterSourceTaintInStore,
  rebindChapterSourceTaint,
  rebindChapterSourceTaintInStore,
  recordIngestSourceReceipt,
  saveSourceTaintLedger,
  sourceTaintLockKey,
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
    // 模拟第 1 章绑定时的旧版事实哈希（当第 2 章带来真实修订版本哈希时触发传播）
    const staleCh1Refs = ch1Refs.map((ref) =>
      ref.sourceId === sharedFactRef.sourceId
        ? { ...ref, versionOrHash: "stale_prior_fact_hash" }
        : ref,
    )

    let existingLedger = bindChapterSourceReceipt(createEmptySourceTaintLedger(), {
      chapterNumber: 1,
      chapterId: "chapter-001",
      path: "/proj/wiki/chapters/chapter-001.md",
      summary: ch1Snapshot.summary,
      sourceRefs: [...staleCh1Refs, { sourceId: "canon:旧宗门", versionOrHash: "stable_sect_hash" }],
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

  it("#139.3: 跨章复述同一 canon_fact 生成一致 versionOrHash（不含 chN: 前缀），绝不虚假染脏先序章", () => {
    const baseSnap: ChapterSnapshot = {
      chapterId: "chapter-001",
      chapterNumber: 1,
      summary: "初提事实",
      characters: [],
      locations: [],
      organizations: [],
      items: [],
      events: [],
      characterStateChanges: [],
      relationshipChanges: [],
      knowledgeChanges: [],
      foreshadowingChanges: [],
      newCanonFacts: ["玄铁剑由寒渊石铸造"],
      timelineEvents: [],
      conflicts: [],
      endingHook: "",
      graphNodes: [],
      graphEdges: [],
      revision: 1,
      snapshotId: "ch1-r1",
    }
    const ch1Fact = buildChapterSourceRefsFromSnapshot(baseSnap).find((r) => r.sourceId.startsWith("canon_fact:"))!
    const ch20Fact = buildChapterSourceRefsFromSnapshot({
      ...baseSnap,
      chapterId: "chapter-020",
      chapterNumber: 20,
      snapshotId: "ch20-r1",
    }).find((r) => r.sourceId.startsWith("canon_fact:"))!
    expect(ch1Fact.sourceId).toBe(ch20Fact.sourceId)
    expect(ch1Fact.versionOrHash).toBe(ch20Fact.versionOrHash)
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

  it("OBS-STD-2 / OBS-TAINT-MODALITY-HASH-1: 跨章重复同一 beliefFacts/hypothesisFacts 三元组不触发虚假 hashMismatch", async () => {
    const baseSnap: ChapterSnapshot = {
      chapterId: "chapter-001",
      chapterNumber: 1,
      summary: "第1章模态认知",
      characters: ["林渊"],
      locations: [],
      organizations: [],
      items: [],
      events: [],
      characterStateChanges: [],
      relationshipChanges: [],
      knowledgeChanges: [],
      foreshadowingChanges: [],
      newCanonFacts: [],
      beliefFacts: [{ subject: "林渊", predicate: "怀疑", object: "掌门隐瞒真相" }],
      hypothesisFacts: [{ subject: "林渊", predicate: "猜测", object: "密室藏有古剑" }],
      timelineEvents: [],
      conflicts: [],
      endingHook: "",
      graphNodes: [],
      graphEdges: [],
      revision: 1,
      snapshotId: "chapter-001-r1",
    }
    const ch2Snap: ChapterSnapshot = {
      ...baseSnap,
      chapterId: "chapter-002",
      chapterNumber: 2,
      summary: "第2章沿用同一认知与假设",
      snapshotId: "chapter-002-r1",
    }

    const ledger = bindChapterSourceReceipt(createEmptySourceTaintLedger(), {
      chapterNumber: 1,
      chapterId: "chapter-001",
      path: "/proj/wiki/chapters/chapter-001.md",
      sourceRefs: buildChapterSourceRefsFromSnapshot(baseSnap),
    }).ledger

    const directPropagate = propagateCanonSourceTaint(ledger, buildChapterSourceRefsFromSnapshot(ch2Snap), {
      onlyCheckProvidedRefs: true,
    })
    expect(directPropagate.taintedChapters).toEqual([])
    expect(directPropagate.ledger.entries["1"]?.needs_review).toBe(false)

    fsMocks.readFile.mockResolvedValue(JSON.stringify(ledger))
    await recordIngestSourceReceipt("/proj", "/proj/wiki/chapters/chapter-002.md", ch2Snap, "2026-12-03T03:00:00.000Z")
    const writeCalls = fsMocks.writeFileAtomic.mock.calls
    const saved = JSON.parse(String(writeCalls[writeCalls.length - 1]?.[1] ?? "{}")) as {
      entries: Record<string, { needs_review: boolean; taintReasons: string[] }>
    }
    expect(saved.entries["1"]?.needs_review).toBe(false)
    expect(saved.entries["1"]?.taintReasons).toEqual([])
    expect(saved.entries["2"]?.needs_review).toBe(false)
  })

  it("OBS-STD-3: 支持 removedSourceIds 增量删除传播、重命名重绑与路径数字边界匹配", async () => {
    let ledger = bindChapterSourceReceipt(createEmptySourceTaintLedger(), {
      chapterNumber: 1,
      chapterId: "chapter-1",
      path: "/proj/wiki/chapters/chapter-001.md",
      sourceRefs: [
        { sourceId: "canon:ring", versionOrHash: "v1" },
        { sourceId: "canon:keep", versionOrHash: "k1" },
      ],
    }).ledger

    const deleted = propagateCanonSourceTaint(ledger, [{ sourceId: "canon:keep", versionOrHash: "k1" }], {
      onlyCheckProvidedRefs: true,
      removedSourceIds: ["canon:ring"],
    })
    expect(deleted.taintedChapters).toEqual([1])
    expect(deleted.ledger.entries["1"]?.dirtySources).toContain("canon:ring")

    // 路径数字边界：第1章被污染时不得误伤 chapter-0010.md / chapter-10.md / 第10章.md
    expect(isChapterSourceTainted(deleted.ledger, "/proj/wiki/chapters/chapter-0010.md")).toBeNull()
    expect(isChapterSourceTainted(deleted.ledger, "/proj/wiki/chapters/chapter-10.md")).toBeNull()
    expect(isChapterSourceTainted(deleted.ledger, "/proj/wiki/chapters/第10章.md")).toBeNull()
    expect(isChapterSourceTainted(deleted.ledger, "/proj/wiki/chapters/chapter-001-alt.md")?.chapterNumber).toBe(1)

    // 重命名至不含章号的新文件名时经 rebindChapterSourceTaint 保留污点
    const rebound = rebindChapterSourceTaint(deleted.ledger, {
      oldPath: "/proj/wiki/chapters/chapter-001.md",
      newPath: "/proj/wiki/chapters/序章_风起青云.md",
    })
    expect(rebound.updated).toBe(true)
    const renamedHit = isChapterSourceTainted(rebound.ledger, "/proj/wiki/chapters/序章_风起青云.md")
    expect(renamedHit?.needs_review).toBe(true)
    expect(renamedHit?.dirtySources).toContain("canon:ring")

    // re-ingest 静默移除先前声明的正史条目 + 快照删除传播
    const prevLedger = bindChapterSourceReceipt(createEmptySourceTaintLedger(), {
      chapterNumber: 1,
      chapterId: "chapter-001",
      path: "/proj/wiki/chapters/chapter-001.md",
      sourceRefs: [
        { sourceId: "canon_fact:deadbeef", versionOrHash: "h1" },
        { sourceId: "canon:ring", versionOrHash: "v1" },
      ],
    }).ledger
    const downstreamLedger = bindChapterSourceReceipt(prevLedger, {
      chapterNumber: 2,
      chapterId: "chapter-002",
      path: "/proj/wiki/chapters/chapter-002.md",
      sourceRefs: [{ sourceId: "canon_fact:deadbeef", versionOrHash: "h1" }],
    }).ledger
    fsMocks.readFile.mockResolvedValueOnce(JSON.stringify(downstreamLedger))
    await recordIngestSourceReceipt("/proj", "/proj/wiki/chapters/chapter-001.md", {
      chapterId: "chapter-001",
      chapterNumber: 1,
      summary: "修订后移除该正史事实",
      characters: [],
      locations: [],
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
      endingHook: "",
      graphNodes: [],
      graphEdges: [],
      revision: 2,
      snapshotId: "chapter-001-r2",
    })
    const reingestCalls = fsMocks.writeFileAtomic.mock.calls
    const reingestSaved = JSON.parse(String(reingestCalls[reingestCalls.length - 1]?.[1] ?? "{}")) as {
      entries: Record<string, { needs_review: boolean; dirtySources: string[] }>
    }
    expect(reingestSaved.entries["2"]?.needs_review).toBe(true)
    expect(reingestSaved.entries["2"]?.dirtySources).toContain("canon_fact:deadbeef")

    fsMocks.readFile.mockResolvedValueOnce(JSON.stringify(downstreamLedger))
    const deletedPropagated = await propagateDeletedChapterSourceTaintInStore("/proj", 1, ["canon_fact:deadbeef"])
    expect(deletedPropagated).toBe(true)
    const deletedCalls = fsMocks.writeFileAtomic.mock.calls
    const deletedSaved = JSON.parse(String(deletedCalls[deletedCalls.length - 1]?.[1] ?? "{}")) as {
      entries: Record<string, { needs_review: boolean; dirtySources: string[] }>
    }
    expect(deletedSaved.entries["1"]).toBeUndefined()
    expect(deletedSaved.entries["2"]?.needs_review).toBe(true)
    expect(deletedSaved.entries["2"]?.dirtySources).toContain("canon_fact:deadbeef")
  })

  it("Axis B #2: 并发 recordIngestSourceReceipt / rebind / propagateDeleted 经 source-taint 锁串行化不丢更新", async () => {
    const files = new Map<string, string>()
    fsMocks.readFile.mockImplementation(async (p: unknown) => {
      const key = String(p)
      await Promise.resolve()
      if (!files.has(key)) throw new Error("ENOENT")
      return files.get(key)!
    })
    fsMocks.writeFileAtomic.mockImplementation(async (p: unknown, content: unknown) => {
      await Promise.resolve()
      files.set(String(p), String(content))
    })

    const mkSnap = (chapterNumber: number, facts: string[]): ChapterSnapshot => ({
      chapterId: `chapter-${chapterNumber}`,
      chapterNumber,
      summary: `第${chapterNumber}章`,
      characters: ["林渊"],
      locations: [],
      organizations: [],
      items: [],
      events: [],
      characterStateChanges: [],
      relationshipChanges: [],
      knowledgeChanges: [],
      foreshadowingChanges: [],
      newCanonFacts: facts,
      timelineEvents: [],
      conflicts: [],
      endingHook: "",
      graphNodes: [],
      graphEdges: [],
      revision: 1,
      snapshotId: `chapter-${chapterNumber}-r1`,
    })

    expect(sourceTaintLockKey("E:\\Proj\\")).toBe("source-taint:E:/Proj")

    await recordIngestSourceReceipt("E:/Proj", "E:/Proj/wiki/chapters/chapter-001.md", mkSnap(1, ["剑诀初成"]))
    const [r2, r3, rebound] = await Promise.all([
      recordIngestSourceReceipt("E:/Proj", "E:/Proj/wiki/chapters/chapter-002.md", mkSnap(2, ["秘境开启"])),
      recordIngestSourceReceipt("E:/Proj", "E:/Proj/wiki/chapters/chapter-003.md", mkSnap(3, ["宗门大比"])),
      rebindChapterSourceTaintInStore("E:/Proj", {
        chapterNumber: 1,
        oldPath: "E:/Proj/wiki/chapters/chapter-001.md",
        newPath: "E:/Proj/wiki/chapters/renamed-001.md",
      }),
    ])
    expect(r2).toHaveLength(64)
    expect(r3).toHaveLength(64)
    expect(rebound).toBe(true)

    const loadedAfterParallel = await loadSourceTaintLedger("E:/Proj")
    expect(Object.keys(loadedAfterParallel.entries).sort()).toEqual(["1", "2", "3"])
    expect(loadedAfterParallel.entries["1"]?.path).toBe("E:/Proj/wiki/chapters/renamed-001.md")

    const deleted = await propagateDeletedChapterSourceTaintInStore("E:/Proj", 2, [])
    expect(deleted).toBe(true)
    const afterDelete = await loadSourceTaintLedger("E:/Proj")
    expect(afterDelete.entries["2"]).toBeUndefined()
    expect(afterDelete.entries["1"]).toBeDefined()
    expect(afterDelete.entries["3"]).toBeDefined()
  })

  it("Axis B #2: 加载/删除/落盘台账过滤 __proto__ / constructor / prototype 防原型污染", async () => {
    const poisonedJson = `{
      "version": 1,
      "entries": {
        "__proto__": { "chapterNumber": 99, "polluted": true, "needs_review": true },
        "constructor": { "chapterNumber": 98, "needs_review": true },
        "prototype": { "chapterNumber": 97, "needs_review": true },
        "1": {
          "chapterNumber": 1,
          "path": "/proj/wiki/chapters/chapter-001.md",
          "sourceRefs": [],
          "sourceReceiptHash": "abc",
          "needs_review": false,
          "taintReasons": [],
          "dirtySources": []
        },
        "badEntry": { "notChapterNumber": "oops" }
      }
    }`

    fsMocks.readFile.mockResolvedValue(poisonedJson)
    const loaded = await loadSourceTaintLedger("/proj")
    expect(Object.keys(loaded.entries)).toEqual(["1"])
    expect(Object.prototype.hasOwnProperty.call(loaded.entries, "__proto__")).toBe(false)
    expect(Object.prototype.hasOwnProperty.call(loaded.entries, "constructor")).toBe(false)
    expect(Object.prototype.hasOwnProperty.call(loaded.entries, "prototype")).toBe(false)
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()

    const purged = await propagateDeletedChapterSourceTaintInStore("/proj", 1, [])
    expect(purged).toBe(true)
    const written = String(fsMocks.writeFileAtomic.mock.calls[fsMocks.writeFileAtomic.mock.calls.length - 1]?.[1] ?? "")
    expect(written).not.toContain("__proto__")
    expect(written).not.toContain("\"constructor\"")
    expect(written).not.toContain("\"prototype\"")
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
  })

  it("Low #2: 清洗 sourceRefs / taintReasons / dirtySources 内的 null 与畸形元素防止传播与落盘崩溃", async () => {
    const poisonedJson = JSON.stringify({
      version: 1,
      entries: {
        "1": {
          chapterNumber: 1,
          path: "/proj/wiki/chapters/chapter-001.md",
          sourceRefs: [
            null,
            123,
            {},
            { sourceId: "", versionOrHash: "v1" },
            { sourceId: "canon:hero", versionOrHash: "h1", chapterNumber: "bad", label: 42 },
          ],
          sourceReceiptHash: "abc",
          needs_review: false,
          taintReasons: [null, 123, "stale"],
          dirtySources: [null, 99, "canon:hero"],
        },
      },
    })

    fsMocks.readFile.mockResolvedValue(poisonedJson)
    const loaded = await loadSourceTaintLedger("/proj")
    expect(loaded.entries["1"]?.sourceRefs).toEqual([{ sourceId: "canon:hero", versionOrHash: "h1" }])
    expect(loaded.entries["1"]?.taintReasons).toEqual(["stale"])
    expect(loaded.entries["1"]?.dirtySources).toEqual(["canon:hero"])

    const propagated = propagateCanonSourceTaint(loaded, [{ sourceId: "canon:hero", versionOrHash: "h2" }])
    expect(propagated.taintedChapters).toEqual([1])

    const snapshot: ChapterSnapshot = {
      chapterId: "chapter-002",
      chapterNumber: 2,
      summary: "第二章摘要",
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
    await recordIngestSourceReceipt("/proj", "/proj/wiki/chapters/chapter-002.md", snapshot, "2026-12-03T14:00:00Z", {
      changedSourceIds: ["canon:hero"],
    })
    expect(fsMocks.writeFileAtomic).toHaveBeenCalledTimes(1)
    const saved = JSON.parse(String(fsMocks.writeFileAtomic.mock.calls[0]?.[1] ?? "{}")) as {
      entries: Record<string, { sourceRefs: unknown[]; taintReasons: string[]; dirtySources: string[] }>
    }
    expect(saved.entries["1"]?.sourceRefs).toEqual([{ sourceId: "canon:hero", versionOrHash: "h1" }])
    expect(saved.entries["1"]?.dirtySources).toEqual(["canon:hero"])
    expect(saved.entries["2"]).toBeDefined()
  })

  it("W2-2: sourceKind 绑定与来源活性判定（pending 自动失效、applied 生成 source_changed 撤回建议）", async () => {
    const bound = bindChapterSourceReceipt(createEmptySourceTaintLedger(), {
      chapterNumber: 3,
      sourceRefs: [
        { sourceId: "outline:vol1", versionOrHash: "h-out-1", sourceKind: "outline" },
        { sourceId: "body:ch3", versionOrHash: "h-body-1", sourceKind: "body" },
      ],
    })
    expect(bound.entry.sourceRefs[0]?.sourceKind).toBe("outline")
    expect(bound.entry.sourceRefs[1]?.sourceKind).toBe("body")

    fsMocks.readFile.mockResolvedValueOnce(JSON.stringify(bound.ledger))
    const reloaded = await loadSourceTaintLedger("/proj")
    expect(reloaded.entries["3"]?.sourceRefs[0]?.sourceKind).toBe("outline")

    const report = evaluateSourceLivenessForPendingAndApplied(
      [
        { id: "chg-1", sourceId: "outline:vol1", sourceKind: "outline", sourceHash: "h-out-1", state: "pending" },
        { id: "chg-2", sourceId: "body:ch3", sourceKind: "body", sourceHash: "h-body-1", state: "applied" },
        { id: "chg-3", sourceId: "outline:vol2", sourceKind: "outline", sourceHash: "h-out-2", state: "pending" },
        { id: "chg-4", sourceId: "body:deleted", sourceKind: "body", sourceHash: "h-del", state: "applied" },
      ],
      {
        "outline:vol1": "h-out-1-updated",
        "body:ch3": "h-body-1-updated",
        "outline:vol2": "h-out-2",
      },
    )

    expect(report.invalidatedPendingIds).toEqual(["chg-1"])
    expect(report.advisedRollbackIds).toEqual(["chg-2", "chg-4"])
    expect(report.decisions[0]).toMatchObject({ action: "auto_invalidate", reason: "source_changed" })
    expect(report.decisions[1]).toMatchObject({ action: "review_rollback_advised", reason: "source_changed" })
    expect(report.decisions[2]).toMatchObject({ action: "valid", currentHash: "h-out-2" })
    expect(report.decisions[3]).toMatchObject({ action: "review_rollback_advised", currentHash: null })
  })
})
