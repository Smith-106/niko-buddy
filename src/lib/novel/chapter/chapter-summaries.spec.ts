/** C4 冒烟覆盖：src/lib/novel/chapter/chapter-summaries.ts（自动生成，核心行为由专项 spec 加深） */
import { describe, expect, it } from "vitest"
import { createEmptyChapterSummariesStore, saveChapterSummaries, loadChapterSummaries, foldChapterSummary, upsertChapterSummary, recentChapterSummaries, chapterSummariesToContextText } from "./chapter-summaries"
describe("chapter-summaries.ts smoke", () => {
  it("createEmptyChapterSummariesStore() executes", async () => {
    await (createEmptyChapterSummariesStore() as unknown as Promise<unknown>)
  })
  it("exports saveChapterSummaries", () => {
    expect(saveChapterSummaries).toBeDefined()
  })
  it("exports loadChapterSummaries", () => {
    expect(loadChapterSummaries).toBeDefined()
  })
  it("exports foldChapterSummary", () => {
    expect(foldChapterSummary).toBeDefined()
  })
  it("exports upsertChapterSummary", () => {
    expect(upsertChapterSummary).toBeDefined()
  })
  it("exports recentChapterSummaries", () => {
    expect(recentChapterSummaries).toBeDefined()
  })
  it("exports chapterSummariesToContextText", () => {
    expect(chapterSummariesToContextText).toBeDefined()
  })
})

describe("chapter-summaries.ts real folding & context rendering", () => {
  type SnapshotInput = Parameters<typeof foldChapterSummary>[0]

  it("foldChapterSummary covers populated deltas, empty entity prefixes, empty holder, and omitted optional lists", () => {
    const fullSnapshot = {
      chapterNumber: 3,
      summary: "主角抵达北境",
      endingHook: "黑雾逼近",
      characterStateChanges: ["林远：受伤", "：匿名变化"],
      relationshipChanges: ["林远-苏黎:和解", ":破裂"],
      knowledgeChanges: ["真相：发现密信", ":线索"],
      foreshadowingChanges: ["古镜：裂纹加深", ":异响"],
      newCanonFacts: ["北境终年积雪"],
      itemDetails: {
        青铜镜: { holder: "林远" },
        旧玉佩: { holder: "" },
      },
    } as unknown as SnapshotInput

    const full = foldChapterSummary(fullSnapshot)
    expect(full.chapter).toBe(3)
    expect(full.happened).toBe("主角抵达北境")
    expect(full.endingHook).toBe("黑雾逼近")
    expect(full.stateChanges).toHaveLength(10)
    expect(full.stateChanges.some((c) => c.kind === "character" && c.entity === "?")).toBe(true)
    expect(full.stateChanges.some((c) => c.kind === "item" && c.entity === "旧玉佩" && c.change === "归属 → ?")).toBe(true)
    expect(full.keyReveals).toEqual(["真相：发现密信", ":线索", "北境终年积雪"])

    const sparseSnapshot = {
      chapterNumber: 1,
      summary: "序章",
      endingHook: "悬念",
    } as unknown as SnapshotInput
    const sparse = foldChapterSummary(sparseSnapshot)
    expect(sparse.stateChanges).toEqual([])
    expect(sparse.keyReveals).toEqual([])
  })

  it("upsertChapterSummary, recentChapterSummaries, and chapterSummariesToContextText cover ordering, ctx.now, empty, and no-delta rendering", () => {
    const empty = createEmptyChapterSummariesStore()
    expect(chapterSummariesToContextText(empty)).toBe("")

    const ch2 = { chapter: 2, happened: "第二章事件", stateChanges: [{ kind: "character", entity: "林远", change: "林远：升级" }], keyReveals: [], endingHook: "" }
    const ch1 = { chapter: 1, happened: "第一章事件", stateChanges: [], keyReveals: [], endingHook: "" }
    const ch2Updated = { ...ch2, happened: "第二章修订" }

    let store = upsertChapterSummary(empty, ch2, { now: "2026-12-21T00:00:00Z" })
    expect(store.lastUpdated).toBe("2026-12-21T00:00:00Z")
    store = upsertChapterSummary(store, ch1)
    expect(store.lastUpdated).toBe("2026-12-21T00:00:00Z")
    store = upsertChapterSummary(store, ch2Updated)
    expect(store.entries.map((e) => e.chapter)).toEqual([1, 2])
    expect(store.entries[1]?.happened).toBe("第二章修订")
    expect(recentChapterSummaries(store, 1)).toEqual([ch2Updated])

    const ctx = chapterSummariesToContextText(store)
    expect(ctx).toContain("【近 2 章摘要】")
    expect(ctx).toContain("（无状态变更）")
    expect(ctx).toContain("[character] 林远: 林远：升级")
  })
})
