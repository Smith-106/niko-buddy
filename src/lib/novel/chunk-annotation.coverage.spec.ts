import { beforeEach, describe, expect, it, vi } from "vitest"

const fsMocks = vi.hoisted(() => ({
  writeFileAtomic: vi.fn(async (_p: string, _content: string) => {}),
  readFile: vi.fn<(path: string) => Promise<string>>(async () => {
    throw new Error("ENOENT")
  }),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    writeFileAtomic: fsMocks.writeFileAtomic,
    readFile: fsMocks.readFile,
  }
})

import {
  annotateChunk,
  applyHitlChunkAnnotation,
  chunkAnnotationsPath,
  createEmptyChunkAnnotationStore,
  getAnnotationHistory,
  getChunkAnnotationSummary,
  loadChunkAnnotations,
  mergeAnnotationTagAliases,
  normalizeAnnotationTags,
  pruneStaleAnnotations,
  saveChunkAnnotations,
  type ChunkAnnotation,
  type ChunkAnnotationStore,
} from "./chunk-annotation"

describe("chunk-annotation coverage", () => {
  beforeEach(() => {
    fsMocks.writeFileAtomic.mockClear()
    fsMocks.readFile.mockReset()
    fsMocks.readFile.mockImplementation(async () => {
      throw new Error("ENOENT")
    })
  })

  it("normalizeAnnotationTags handles non-strings, cyclic aliases, empty and duplicate tags", () => {
    expect(normalizeAnnotationTags(undefined)).toEqual([])
    expect(normalizeAnnotationTags([])).toEqual([])
    const aliases = { a: "b", b: "a", old: "canon" }
    const out = normalizeAnnotationTags(
      [123 as unknown as string, "  ", "old", "canon", "a"],
      aliases,
    )
    expect(out).toEqual(["canon", "a"])
  })

  it("annotateChunk handles existing revisions, unchanged skip, multi-entry index, prebuilt history & blank timestamps", () => {
    let store = createEmptyChunkAnnotationStore()
    const a1: ChunkAnnotation = {
      chunkId: "c1",
      polarity: "positive",
      chapter: 1,
      weight: 1,
      reason: "  初始原因  ",
      tags: ["节奏好", "冲突强"],
      createdAt: "",
    }
    const a2: ChunkAnnotation = {
      chunkId: "c2",
      polarity: "negative",
      chapter: 2,
      weight: -1,
      history: [{ at: "2026-01-01T00:00:00.000Z", action: "create", polarity: "negative", weight: -1 }],
      createdAt: "2026-01-01T00:00:00.000Z",
    }
    store = annotateChunk(store, a1)
    store = annotateChunk(store, a2)
    expect(store.annotations[0].history?.[0]?.at).toBe("")
    expect(store.annotations[1].history).toHaveLength(1)

    const defaulted = annotateChunk(createEmptyChunkAnnotationStore(), {
      chunkId: "c-def",
      polarity: "positive",
      chapter: 1,
      weight: 1,
      createdAt: undefined as unknown as string,
    })
    expect(defaulted.annotations[0].history?.[0]?.at).toBeTruthy()

    // Unchanged same length+elements hits sameTags true branch & returns identical store reference
    const sameRef = annotateChunk(store, {
      chunkId: "c1",
      polarity: "positive",
      chapter: 1,
      weight: 1,
      reason: "初始原因",
      tags: ["节奏好", "冲突强"],
      createdAt: "2026-01-02T00:00:00.000Z",
    })
    expect(sameRef).toBe(store)

    // Same-length different tag edits tags only; also exercises non-matching index branch
    const tagsEdited = annotateChunk(store, {
      chunkId: "c2",
      polarity: "negative",
      chapter: 2,
      weight: -1,
      tags: ["拖沓"],
      createdAt: "2026-01-02T00:00:00.000Z",
    })
    expect(tagsEdited.annotations[1].history?.some((h) => h.action === "tags_update")).toBe(true)

    // Edit reason only without touching tags
    const reasonEdited = annotateChunk(tagsEdited, {
      chunkId: "c1",
      polarity: "positive",
      chapter: 1,
      weight: 1,
      reason: "修订后原因",
      createdAt: "2026-01-03T00:00:00.000Z",
    })
    expect(reasonEdited.annotations[0].reason).toBe("修订后原因")
    expect(reasonEdited.annotations[0].tags).toEqual(["节奏好", "冲突强"])
  })

  it("applyHitlChunkAnnotation merges legacy entries without history, toggles polarity, and preserves unrelated chunks", () => {
    // New chunk with minimal optional fields
    const minStore = applyHitlChunkAnnotation(createEmptyChunkAnnotationStore(), {
      chunkId: "min",
      polarity: "negative",
    })
    expect(minStore.annotations[0].chapter).toBe(0)
    expect(minStore.annotations[0].weight).toBe(-1)

    // New chunk with traceId, reason, tags & now
    const fullNew = applyHitlChunkAnnotation(minStore, {
      chunkId: "new1",
      polarity: "positive",
      chapter: 3,
      traceId: "tr-1",
      reason: "  亮眼对话 ",
      tags: ["对话"],
      now: "2026-02-01T00:00:00.000Z",
    })
    expect(fullNew.annotations[1].traceId).toBe("tr-1")

    // Existing legacy entries without history + unrelated chunk preserved in store
    const seeded: ChunkAnnotationStore = {
      version: 1,
      annotations: [
        {
          chunkId: "other",
          polarity: "positive",
          chapter: 1,
          weight: 1,
          createdAt: "2026-01-01T00:00:00.000Z",
        },
        {
          chunkId: "target",
          polarity: "positive",
          chapter: 4,
          weight: 1,
          createdAt: "2026-01-02T00:00:00.000Z",
        },
        {
          chunkId: "target",
          polarity: "negative",
          chapter: 5,
          weight: -1,
          reason: "旧理由",
          tags: ["伏笔"],
          note: "legacy-note",
          traceId: "base-tr",
          createdAt: "2026-01-03T00:00:00.000Z",
        },
      ],
      lastUpdated: "2026-01-03T00:00:00.000Z",
    }

    // Toggle to positive without reason/tags preserves base metadata, then revise clearing reason & tags
    const merged = applyHitlChunkAnnotation(seeded, {
      chunkId: "target",
      polarity: "positive",
      now: "2026-01-04T00:00:00.000Z",
    })
    expect(merged.annotations).toHaveLength(2)
    expect(merged.annotations[0].chunkId).toBe("other")
    expect(merged.annotations[1].traceId).toBe("base-tr")
    expect(merged.annotations[1].note).toBe("legacy-note")
    expect(merged.annotations[1].history?.length).toBeGreaterThanOrEqual(3)

    const cleared = applyHitlChunkAnnotation(merged, {
      chunkId: "target",
      polarity: "negative",
      chapter: 6,
      reason: "   ",
      tags: [],
      now: "2026-01-05T00:00:00.000Z",
    })
    expect(cleared.annotations[1].reason).toBeUndefined()
    expect(cleared.annotations[1].tags).toBeUndefined()
    expect(cleared.annotations[1].chapter).toBe(6)
  })

  it("mergeAnnotationTagAliases handles no-ops, normalized annotations, missing history & repeated merges", () => {
    const base: ChunkAnnotationStore = {
      version: 1,
      annotations: [
        { chunkId: "no-tags", polarity: "positive", chapter: 1, weight: 1, createdAt: "2026-01-01T00:00:00.000Z" },
        { chunkId: "already", polarity: "positive", chapter: 1, weight: 1, tags: ["正史"], createdAt: "2026-01-01T00:00:00.000Z" },
        { chunkId: "stale", polarity: "negative", chapter: 2, weight: -1, tags: ["老别名"], createdAt: "2026-01-01T00:00:00.000Z" },
      ],
      lastUpdated: "2026-01-01T00:00:00.000Z",
    }

    // Empty / self-mapping returns same store
    expect(mergeAnnotationTagAliases(base, { "": "x", same: "same", "  ": " " })).toBe(base)

    // Merge updates only "stale", keeps "no-tags" and "already", initializes history when missing
    const merged = mergeAnnotationTagAliases(base, { 老别名: "正史", 空目标: "" }, "2026-03-01T00:00:00.000Z")
    expect(merged.annotations[2].tags).toEqual(["正史"])
    expect(merged.annotations[2].history).toHaveLength(1)
    expect(merged.history?.[0]?.action).toBe("tag_alias_merge")

    // Re-applying identical alias map when no tags changed returns identical store reference
    expect(mergeAnnotationTagAliases(merged, { 老别名: "正史" })).toBe(merged)
  })

  it("getAnnotationHistory & getChunkAnnotationSummary cover fallback fields, sort branches & neutral/empty boost", () => {
    const store: ChunkAnnotationStore = {
      version: 1,
      annotations: [
        {
          chunkId: "a",
          polarity: "positive",
          chapter: 1,
          weight: 1,
          note: "备注回退",
          createdAt: "2026-01-03T00:00:00.000Z",
        },
        {
          chunkId: "a",
          polarity: "negative",
          chapter: 2,
          weight: -1,
          tags: ["t1"],
          reason: "原因2",
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-02T00:00:00.000Z",
        },
        {
          chunkId: "neg",
          polarity: "negative",
          chapter: 3,
          weight: -1,
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      ],
      history: [{ at: "2026-01-01T00:00:00.000Z", action: "tag_alias_merge", note: "old->new" }],
      lastUpdated: "2026-01-03T00:00:00.000Z",
    }

    const allHist = getAnnotationHistory(store)
    expect(allHist.length).toBe(4)

    const tiedSummary = getChunkAnnotationSummary("a", store)
    expect(tiedSummary.boost).toBe(0)
    expect(tiedSummary.polarity).toBe("negative")
    expect(tiedSummary.reason).toBe("原因2")
    expect(tiedSummary.latestUpdatedAt).toBe("2026-01-02T00:00:00.000Z")

    const negSummary = getChunkAnnotationSummary("neg", store)
    expect(negSummary.polarity).toBe("negative")

    const missingSummary = getChunkAnnotationSummary("missing", store)
    expect(missingSummary.polarity).toBeNull()
    expect(missingSummary.reason).toBe("")

    const noteFallback: ChunkAnnotationStore = {
      version: 1,
      annotations: [
        { chunkId: "n", polarity: "positive", chapter: 1, weight: 1, note: "仅备注", createdAt: "2026-01-01T00:00:00.000Z" },
      ],
      lastUpdated: "2026-01-01T00:00:00.000Z",
    }
    expect(getChunkAnnotationSummary("n", noteFallback).reason).toBe("仅备注")
    expect(pruneStaleAnnotations(noteFallback, new Set(["n"]))).toBe(noteFallback)
  })

  it("loadChunkAnnotations & saveChunkAnnotations cover defaults, tagAliases/history hydration & invalid shape", async () => {
    expect(chunkAnnotationsPath("E:\\Proj")).toBe("E:/Proj/.niko-buddy/chunk-annotations.json")
    const empty = createEmptyChunkAnnotationStore()
    await saveChunkAnnotations("/proj", empty)
    expect(fsMocks.writeFileAtomic).toHaveBeenCalledTimes(1)

    fsMocks.readFile.mockResolvedValueOnce(
      JSON.stringify({
        annotations: [
          { chunkId: "ok", polarity: "positive", chapter: 1, weight: 1, createdAt: "2026-01-01T00:00:00.000Z" },
          { chunkId: "bad", polarity: "neutral", chapter: 1, weight: 0 },
        ],
        tagAliases: { old: "new" },
        history: [{ at: "2026-01-01T00:00:00.000Z", action: "tag_alias_merge" }],
      }),
    )
    const loaded = await loadChunkAnnotations("/proj")
    expect(loaded.version).toBe(1)
    expect(loaded.annotations).toHaveLength(1)
    expect(loaded.tagAliases).toEqual({ old: "new" })
    expect(loaded.history).toHaveLength(1)

    fsMocks.readFile.mockResolvedValueOnce(JSON.stringify({ version: 1, annotations: "invalid" }))
    const fallback = await loadChunkAnnotations("/proj")
    expect(fallback.annotations).toEqual([])
  })
})
