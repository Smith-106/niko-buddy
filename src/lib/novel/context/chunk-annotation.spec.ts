import { describe, expect, it, vi, beforeEach } from "vitest"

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
  annotationBoost,
  applyHitlChunkAnnotation,
  createEmptyChunkAnnotationStore,
  getAnnotationHistory,
  getChunkAnnotationSummary,
  loadChunkAnnotations,
  mergeAnnotationTagAliases,
  pruneStaleAnnotations,
  saveChunkAnnotations,
  type ChunkAnnotation,
} from "./chunk-annotation"
import { chunkFingerprint } from "@/lib/chunk-fingerprint"

beforeEach(() => {
  fsMocks.writeFileAtomic.mockClear()
  fsMocks.readFile.mockReset()
  fsMocks.readFile.mockImplementation(async () => {
    throw new Error("ENOENT")
  })
})

describe("chunk-annotation (64 号实施：hit-rag 标注回注闭环)", () => {
  const fp = (text: string) => chunkFingerprint(text)
  const ann = (chunkId: string, polarity: "positive" | "negative", chapter = 1, weight: 1 | -1 = polarity === "positive" ? 1 : -1): ChunkAnnotation => ({
    chunkId,
    polarity,
    chapter,
    weight,
    createdAt: "2026-09-06T00:00:00.000Z",
  })

  it("幂等：同 chunkId+polarity+chapter 全等跳过", () => {
    const store = createEmptyChunkAnnotationStore()
    const s1 = annotateChunk(store, ann(fp("A"), "positive"))
    const s2 = annotateChunk(s1, ann(fp("A"), "positive"))
    expect(s2.annotations).toHaveLength(1)
  })

  it("正负各自累加不互删：同一 chunk 正+负 → boost 0", () => {
    const id = fp("B")
    let store = createEmptyChunkAnnotationStore()
    store = annotateChunk(store, ann(id, "positive"))
    store = annotateChunk(store, ann(id, "negative"))
    expect(store.annotations).toHaveLength(2)
    expect(annotationBoost(id, store)).toBe(0)
  })

  it("boost 边界 clamp：多正标注封顶 1", () => {
    const id = fp("C")
    let store = createEmptyChunkAnnotationStore()
    for (let i = 0; i < 5; i++) {
      store = annotateChunk(store, ann(id, "positive", 1 + i))
    }
    expect(annotationBoost(id, store)).toBe(1)
  })

  it("pruneStaleAnnotations：指纹失配剔除，live 保留", () => {
    const liveId = fp("live")
    const staleId = fp("stale")
    let store = createEmptyChunkAnnotationStore()
    store = annotateChunk(store, ann(liveId, "positive"))
    store = annotateChunk(store, ann(staleId, "negative"))
    const pruned = pruneStaleAnnotations(store, new Set([liveId]))
    expect(pruned.annotations).toHaveLength(1)
    expect(pruned.annotations[0].chunkId).toBe(liveId)
  })

  it("prune 无失效时返回原 store（引用相等）", () => {
    const id = fp("D")
    const store = annotateChunk(createEmptyChunkAnnotationStore(), ann(id, "positive"))
    expect(pruneStaleAnnotations(store, new Set([id]))).toBe(store)
  })

  it("内容变更 → 指纹变 → 旧标注失效（版本化语义）", () => {
    const idOld = fp("原文本")
    const store = annotateChunk(createEmptyChunkAnnotationStore(), ann(idOld, "positive"))
    const idNew = fp("改后文本")
    expect(idOld).not.toBe(idNew)
    expect(annotationBoost(idNew, store)).toBe(0)
  })

  it("store 持久化 round-trip：save → load 一致", async () => {
    const store = annotateChunk(createEmptyChunkAnnotationStore(), ann(fp("E"), "positive"))
    let captured = ""
    fsMocks.writeFileAtomic.mockImplementation(async (_p: string, content: string) => {
      captured = content
    })
    await saveChunkAnnotations("/proj", store)
    expect(fsMocks.writeFileAtomic).toHaveBeenCalledTimes(1)
    fsMocks.readFile.mockImplementation(async () => captured)
    const loaded = await loadChunkAnnotations("/proj")
    expect(loaded.annotations).toHaveLength(1)
    expect(loaded.annotations[0].chunkId).toBe(store.annotations[0].chunkId)
  })

  it("损坏 JSON 降级为空库", async () => {
    fsMocks.readFile.mockImplementation(async () => "{ not json")
    const loaded = await loadChunkAnnotations("/proj")
    expect(loaded.annotations).toEqual([])
  })

  it("纯函数：annotateChunk 不改输入 store", () => {
    const store = createEmptyChunkAnnotationStore()
    const next = annotateChunk(store, ann(fp("F"), "positive"))
    expect(store.annotations).toHaveLength(0)
    expect(next.annotations).toHaveLength(1)
  })

  it("MOD-05 HITL：支持 reason 修订原因、tags 标签、history 审计日志与极性切换", async () => {
    const id = fp("林澈拔出轩辕剑")
    let store = createEmptyChunkAnnotationStore()
    store = applyHitlChunkAnnotation(store, {
      chunkId: id,
      polarity: "positive",
      chapter: 5,
      reason: "关键兵器首次觉醒",
      tags: ["阿澈", " 伏笔 ", "阿澈"],
      now: "2026-12-03T01:00:00.000Z",
    })
    expect(annotationBoost(id, store)).toBe(1)

    // 切换极性 + 修订原因 + 更新标签
    store = applyHitlChunkAnnotation(store, {
      chunkId: id,
      polarity: "negative",
      chapter: 5,
      reason: "属于草稿误标片段",
      tags: ["阿澈", "误召回"],
      now: "2026-12-03T02:00:00.000Z",
    })
    expect(annotationBoost(id, store)).toBe(-1)

    const summary = getChunkAnnotationSummary(id, store)
    expect(summary.polarity).toBe("negative")
    expect(summary.reason).toBe("属于草稿误标片段")
    expect(summary.tags).toEqual(["阿澈", "误召回"])
    expect(summary.history.map((h) => h.action)).toEqual([
      "create",
      "polarity_change",
      "revise_reason",
      "tags_update",
    ])

    // 别名标签合并归一化 + 持久化 round-trip
    store = mergeAnnotationTagAliases(store, { 阿澈: "林澈" }, "2026-12-03T03:00:00.000Z")
    expect(getChunkAnnotationSummary(id, store).tags).toEqual(["林澈", "误召回"])
    expect(getAnnotationHistory(store, id).some((h) => h.action === "tag_alias_merge")).toBe(true)

    let saved = ""
    fsMocks.writeFileAtomic.mockImplementation(async (_p: string, content: string) => {
      saved = content
    })
    await saveChunkAnnotations("/proj", store)
    fsMocks.readFile.mockImplementation(async () => saved)
    const reloaded = await loadChunkAnnotations("/proj")
    expect(reloaded.tagAliases).toEqual({ 阿澈: "林澈" })
    expect(getAnnotationHistory(reloaded, id).length).toBe(5)
    expect(getAnnotationHistory(reloaded).length).toBeGreaterThanOrEqual(6)

    // annotateChunk 就地修订 reason/tags + 旧版无 history 标注兼容
    const legacyStore = {
      version: 1 as const,
      annotations: [{ chunkId: fp("旧文本"), polarity: "positive" as const, chapter: 1, weight: 1 as const, createdAt: "2026-01-01T00:00:00.000Z" }],
      lastUpdated: "2026-01-01T00:00:00.000Z",
    }
    const updatedLegacy = annotateChunk(legacyStore, {
      chunkId: fp("旧文本"),
      polarity: "positive",
      chapter: 1,
      weight: 1,
      reason: "补充原因",
      tags: ["旧标签"],
      createdAt: "2026-01-01T00:00:00.000Z",
    })
    expect(updatedLegacy.annotations[0]!.reason).toBe("补充原因")
    expect(getAnnotationHistory(legacyStore, fp("旧文本"))).toHaveLength(1)

    const unchangedAlias = mergeAnnotationTagAliases(updatedLegacy, { "": "无效", emptycanon: "", 同名: "同名" }, "2026-12-03T04:00:00.000Z")
    expect(unchangedAlias).toBe(updatedLegacy)
    const noTagAnnStore = {
      version: 1 as const,
      annotations: [{ chunkId: fp("无标签"), polarity: "positive" as const, chapter: 2, weight: 1 as const, createdAt: "2026-01-01T00:00:00.000Z" }],
      lastUpdated: "2026-01-01T00:00:00.000Z",
    }
    const mergedExistingAlias = mergeAnnotationTagAliases(noTagAnnStore, { 旧Alias: "新Norm" }, "2026-12-03T05:00:00.000Z")
    expect(mergeAnnotationTagAliases(mergedExistingAlias, { 旧Alias: "新Norm" }, "2026-12-03T06:00:00.000Z")).toBe(mergedExistingAlias)
    expect(getAnnotationHistory(updatedLegacy, "nonexistent-chunk")).toEqual([])
  })
})
