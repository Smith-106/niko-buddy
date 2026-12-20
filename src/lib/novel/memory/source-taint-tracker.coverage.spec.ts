import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ChapterSnapshot } from "../chapter/chapter-ingest"

const fsMocks = vi.hoisted(() => ({
  readFile: vi.fn<(path: string) => Promise<string>>(),
  writeFileAtomic: vi.fn<(path: string, content: string) => Promise<void>>(),
  createDirectory: vi.fn<(path: string) => Promise<void>>(),
}))

vi.mock("@/commands/fs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/commands/fs")>()),
  readFile: (...args: [string]) => fsMocks.readFile(...args),
  writeFileAtomic: (...args: [string, string]) => fsMocks.writeFileAtomic(...args),
  createDirectory: (...args: [string]) => fsMocks.createDirectory(...args),
}))

import {
  bindChapterSourceReceipt,
  buildChapterSourceRefsFromSnapshot,
  computeSourceReceiptHash,
  createEmptySourceTaintLedger,
  isChapterSourceTainted,
  loadSourceTaintLedger,
  propagateCanonSourceTaint,
  propagateDeletedChapterSourceTaintInStore,
  rebindChapterSourceTaint,
  rebindChapterSourceTaintInStore,
  recordIngestSourceReceipt,
} from "./source-taint-tracker"

function makeSnapshot(overrides: Partial<ChapterSnapshot> = {}): ChapterSnapshot {
  return {
    chapterId: "ch-1",
    chapterNumber: 1,
    summary: "摘要",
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
    ...overrides,
  }
}

describe("source-taint-tracker coverage", () => {
  beforeEach(() => {
    fsMocks.readFile.mockReset()
    fsMocks.writeFileAtomic.mockReset().mockResolvedValue(undefined)
    fsMocks.createDirectory.mockReset().mockResolvedValue(undefined)
  })

  it("loadSourceTaintLedger sanitizes invalid entries, malformed sourceRefs, and non-string arrays", async () => {
    fsMocks.readFile.mockResolvedValueOnce(
      JSON.stringify({
        version: 1,
        entries: [1, 2],
      }),
    )
    expect((await loadSourceTaintLedger("/proj")).entries).toEqual({})

    fsMocks.readFile.mockResolvedValueOnce(
      JSON.stringify({
        version: 1,
        entries: {
          badArr: [],
          badNum: { chapterNumber: Number.NaN },
          ok: {
            chapterNumber: 3,
            sourceRefs: [
              null,
              { sourceId: "", versionOrHash: "v1" },
              { sourceId: "k1", versionOrHash: 123 },
              { sourceId: "k2", versionOrHash: "v2", chapterNumber: 3, label: "标签" },
            ],
            sourceReceiptHash: 42,
            needs_review: true,
            taintReasons: ["r1", 99],
            dirtySources: "bad",
          },
        },
      }),
    )
    const loaded = await loadSourceTaintLedger("/proj")
    expect(Object.keys(loaded.entries)).toEqual(["ok"])
    expect(loaded.entries.ok.sourceRefs).toEqual([
      { sourceId: "k2", versionOrHash: "v2", chapterNumber: 3, label: "标签" },
    ])
    expect(loaded.entries.ok.sourceReceiptHash).toBe("")
    expect(loaded.entries.ok.taintReasons).toEqual(["r1"])
    expect(loaded.entries.ok.dirtySources).toEqual([])
  })

  it("computeSourceReceiptHash, bindChapterSourceReceipt & buildChapterSourceRefsFromSnapshot cover string/object normalization & blank fact skips", () => {
    const hPlain = computeSourceReceiptHash(["   ", "plainId", "id@v1"])
    const hObj = computeSourceReceiptHash([
      { sourceId: "   ", versionOrHash: "ignored" },
      { sourceId: "plainId", versionOrHash: "plainId" },
      { sourceId: "id", versionOrHash: "v1" },
      { sourceId: "opt", versionOrHash: undefined as unknown as string, chapterNumber: 2, label: "lbl" },
    ])
    expect(hPlain).toHaveLength(64)
    expect(hObj).toHaveLength(64)

    const minBound = bindChapterSourceReceipt(createEmptySourceTaintLedger(), {
      chapterNumber: 1,
      sourceRefs: ["canon:a@1", "   ", { sourceId: "", versionOrHash: "v" }],
    })
    expect(minBound.entry.chapterId).toBeUndefined()
    expect(minBound.entry.path).toBeUndefined()
    expect(minBound.entry.sourceRefs).toHaveLength(1)

    const snap = makeSnapshot({
      chapterNumber: 2,
      newCanonFacts: ["   ", "剑名玄霜"],
      beliefFacts: [
        { subject: " ", predicate: " ", object: "" } as NonNullable<ChapterSnapshot["beliefFacts"]>[number],
        { subject: "林渊", predicate: "持有", object: "玄霜" } as NonNullable<ChapterSnapshot["beliefFacts"]>[number],
      ],
      hypothesisFacts: [
        { subject: "", predicate: "", object: "  " } as NonNullable<ChapterSnapshot["hypothesisFacts"]>[number],
        { subject: "韩立", predicate: "疑似", object: "内鬼" } as NonNullable<ChapterSnapshot["hypothesisFacts"]>[number],
      ],
    })
    const refs = buildChapterSourceRefsFromSnapshot(snap)
    expect(refs.some((r) => r.sourceId.startsWith("chapter:2:snapshot") && r.versionOrHash === "r1")).toBe(true)
    expect(refs.some((r) => r.sourceId.startsWith("canon_fact:"))).toBe(true)
    expect(refs.some((r) => r.sourceId.startsWith("belief:"))).toBe(true)
    expect(refs.some((r) => r.sourceId.startsWith("hypothesis:"))).toBe(true)
  })

  it("propagateCanonSourceTaint covers changedSourceIds, removed fallback when currentRefs non-empty, and pure hashMismatch", () => {
    let ledger = bindChapterSourceReceipt(createEmptySourceTaintLedger(), {
      chapterNumber: 1,
      sourceRefs: [
        { sourceId: "canon:keep", versionOrHash: "v1" },
        { sourceId: "canon:gone", versionOrHash: "v1" },
      ],
      updatedAt: "2026-01-01T00:00:00.000Z",
    }).ledger

    // 1. Removed ref detected via non-empty currentRefs when onlyCheckProvidedRefs is false
    const removedRes = propagateCanonSourceTaint(ledger, [{ sourceId: "canon:keep", versionOrHash: "v1" }], {
      changedSourceIds: ["canon:keep"],
    })
    expect(removedRes.taintedChapters).toEqual([1])
    expect(removedRes.report.reasonsByChapter[1].some((r) => r.includes("已被移除或失效"))).toBe(true)
    expect(removedRes.report.reasonsByChapter[1].some((r) => r.includes("已变更"))).toBe(true)

    // 2. Corrupted stored sourceReceiptHash triggers hashMismatch while dirtyForEntry is empty
    const corrupted: typeof ledger = {
      version: 1,
      entries: {
        "2": {
          ...bindChapterSourceReceipt(createEmptySourceTaintLedger(), {
            chapterNumber: 2,
            sourceRefs: [{ sourceId: "canon:ok", versionOrHash: "v1" }],
          }).entry,
          sourceReceiptHash: "0".repeat(64),
        },
      },
    }
    const mismatchRes = propagateCanonSourceTaint(corrupted, [{ sourceId: "canon:ok", versionOrHash: "v1" }])
    expect(mismatchRes.taintedChapters).toEqual([2])
    expect(mismatchRes.report.reasonsByChapter[2]).toContain("章节来源正史收据哈希失效")

    const customMismatch = propagateCanonSourceTaint(
      corrupted,
      [{ sourceId: "canon:ok", versionOrHash: "v1" }],
      { reason: "自定义哈希校验失败", updatedAt: "2026-01-02T00:00:00.000Z" },
    )
    expect(customMismatch.report.reasonsByChapter[2]).toContain("自定义哈希校验失败")
    expect(customMismatch.ledger.entries["2"]?.updatedAt).toBe("2026-01-02T00:00:00.000Z")
    ledger = customMismatch.ledger
    expect(ledger.version).toBe(1)
  })

  it("rebindChapterSourceTaint, isChapterSourceTainted & store helpers cover misses, regex boundaries & non-fatal IO errors", async () => {
    const ledger = bindChapterSourceReceipt(createEmptySourceTaintLedger(), {
      chapterNumber: 7,
      chapterId: "arc-alpha",
      path: "/proj/wiki/chapters/chapter-007.md",
      sourceRefs: [{ sourceId: "canon:a", versionOrHash: "v1" }],
    }).ledger
    ledger.entries["7"] = {
      ...ledger.entries["7"],
      needs_review: true,
      taintReasons: ["dirty"],
      dirtySources: ["canon:a"],
    }

    expect(rebindChapterSourceTaint(ledger, { chapterNumber: 7, newPath: "" }).updated).toBe(false)
    expect(rebindChapterSourceTaint(ledger, { oldPath: "/missing", newPath: "/proj/new.md" }).updated).toBe(false)
    const byOld = rebindChapterSourceTaint(ledger, {
      oldPath: "/PROJ/wiki/chapters/chapter-007.md",
      newPath: "/proj/renamed.md",
      chapterId: "arc-beta",
      updatedAt: "2026-02-01T00:00:00.000Z",
    })
    expect(byOld.updated).toBe(true)
    expect(byOld.entry?.chapterId).toBe("arc-beta")

    expect(isChapterSourceTainted(null, 7)).toBeNull()
    expect(isChapterSourceTainted(ledger, 999)).toBeNull()

    const cleanAndDirty = {
      version: 1 as const,
      entries: {
        "1": bindChapterSourceReceipt(createEmptySourceTaintLedger(), {
          chapterNumber: 1,
          path: "/proj/clean.md",
          sourceRefs: [],
        }).entry,
        "7": ledger.entries["7"],
      },
    }
    expect(isChapterSourceTainted(cleanAndDirty, "/proj/clean.md")).toBeNull()
    expect(isChapterSourceTainted(cleanAndDirty, "/other.md", { chapterNumber: 7 })?.chapterNumber).toBe(7)
    expect(isChapterSourceTainted(cleanAndDirty, "/other.md", { chapterId: "ARC-ALPHA" })?.chapterNumber).toBe(7)
    expect(isChapterSourceTainted(cleanAndDirty, "/proj/notes/arc-alpha-draft.md")?.chapterNumber).toBe(7)

    // Store error / noop cases
    fsMocks.readFile.mockResolvedValueOnce(JSON.stringify(ledger))
    expect(await rebindChapterSourceTaintInStore("/proj", { chapterNumber: 99, newPath: "/x.md" })).toBe(false)

    fsMocks.readFile.mockResolvedValueOnce(JSON.stringify(ledger))
    fsMocks.writeFileAtomic.mockRejectedValueOnce(new Error("disk full"))
    expect(await rebindChapterSourceTaintInStore("/proj", { chapterNumber: 7, newPath: "/x.md" })).toBe(false)

    fsMocks.readFile.mockResolvedValueOnce(JSON.stringify({ version: 1, entries: [] }))
    expect(await propagateDeletedChapterSourceTaintInStore("/proj", 7, [])).toBe(false)

    fsMocks.readFile.mockRejectedValueOnce(new Error("ENOENT"))
    expect(await propagateDeletedChapterSourceTaintInStore("/proj", 7, [])).toBe(false)

    const cleanLedger = bindChapterSourceReceipt(createEmptySourceTaintLedger(), {
      chapterNumber: 7,
      path: "/proj/clean-7.md",
      sourceRefs: [{ sourceId: "canon:a", versionOrHash: "v1" }],
    }).ledger
    fsMocks.readFile.mockResolvedValueOnce(JSON.stringify(cleanLedger))
    expect(await propagateDeletedChapterSourceTaintInStore("/proj", 99, ["unused-ref"])).toBe(false)

    fsMocks.readFile.mockResolvedValueOnce(JSON.stringify(ledger))
    fsMocks.writeFileAtomic.mockRejectedValueOnce(new Error("write fail"))
    expect(await propagateDeletedChapterSourceTaintInStore("/proj", 7, [])).toBe(false)
  })

  it("recordIngestSourceReceipt incrementally propagates dropped & changed sources when other chapters exist", async () => {
    const files = new Map<string, string>()
    fsMocks.readFile.mockImplementation(async (p) => {
      const content = files.get(p)
      if (content === undefined) throw new Error("ENOENT")
      return content
    })
    fsMocks.writeFileAtomic.mockImplementation(async (p, c) => {
      files.set(p, c)
    })

    const snap1 = makeSnapshot({ chapterNumber: 1, newCanonFacts: ["法则一", "法则二"] })
    const snap2 = makeSnapshot({ chapterNumber: 2, newCanonFacts: ["法则一"] })
    await recordIngestSourceReceipt("/proj", "/proj/ch1.md", snap1)
    await recordIngestSourceReceipt("/proj", "/proj/ch2.md", snap2)

    // Re-ingest ch1 dropping "法则二" and specifying changedSourceIds on other chapter's snapshot
    const snap1Updated = makeSnapshot({ chapterNumber: 1, newCanonFacts: ["法则一"], revision: 2 })
    const hash = await recordIngestSourceReceipt("/proj", "/proj/ch1.md", snap1Updated, "2026-03-01T00:00:00.000Z", {
      changedSourceIds: ["chapter:2:snapshot"],
      reason: "第1章修订引发复核",
    })
    expect(hash).toHaveLength(64)
    const after = await loadSourceTaintLedger("/proj")
    expect(after.entries["2"]?.needs_review).toBe(true)
    expect(after.entries["2"]?.taintReasons).toContain("第1章修订引发复核")
  })
})
