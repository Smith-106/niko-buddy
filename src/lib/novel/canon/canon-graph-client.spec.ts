// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors
//
// v2.8 P1-2：canon_query_episodes 分页 + query_batch 筛选构造器（buildCanonEdgeFilter）。
// 纯函数/契约测试：不 invoke 真实 Tauri 命令，只验证参数构造与类型契约。

import { describe, expect, it, vi } from "vitest"
import {
  buildCanonEdgeFilter,
  assertNoHandleLeak,
  getFactsKnownBy,
  getFactsKnownByPaged,
  projectEdge,
  queryCanonFactsByEvidenceSpan,
  queryEpisodesByChapter,
  retractCanonTransaction,
  searchCanonHybrid,
} from "./canon-graph-client"

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}))

import { invoke } from "@tauri-apps/api/core"
import { logger } from "@/lib/utils"

describe("buildCanonEdgeFilter (v2.8 P1-2 批量筛选构造器)", () => {
  it("空选项 → 全量 filter（所有字段 null）", () => {
    expect(buildCanonEdgeFilter({})).toEqual({
      known_by: null,
      valid_at_chapter: null,
      include_invalidated: null,
      include_txn_retracted: null,
      as_of_txn_time: null,
      edge_kinds: null,
      predicates: null,
      entity_ids: null,
      archived: null,
      digest: null,
      limit: null,
      offset: null,
      max_recorded_revision: null,
    })
  })

  it("camelCase 意图 → snake_case 契约（与 Rust CanonEdgeFilter 对齐）", () => {
    const filter = buildCanonEdgeFilter({
      edgeKinds: ["world_fact", "arc"],
      predicates: ["causes"],
      entityIds: ["alice"],
      knownBy: "narrator",
      validAtChapter: 3,
      includeInvalidated: true,
      includeTxnRetracted: true,
      asOfTxnTime: 1_700_000_500,
      archived: false,
      digest: ["d1", "d2"],
      limit: 50,
      offset: 100,
      maxRecordedRevision: 5,
    })
    expect(filter).toEqual({
      known_by: "narrator",
      valid_at_chapter: 3,
      include_invalidated: true,
      include_txn_retracted: true,
      as_of_txn_time: 1_700_000_500,
      edge_kinds: ["world_fact", "arc"],
      predicates: ["causes"],
      entity_ids: ["alice"],
      archived: false,
      digest: ["d1", "d2"],
      limit: 50,
      offset: 100,
      max_recorded_revision: 5,
    })
  })

  it("部分选项 → 未提供字段为 null（不泄漏旧值）", () => {
    const filter = buildCanonEdgeFilter({ predicates: ["knows"] })
    expect(filter.predicates).toEqual(["knows"])
    expect(filter.known_by).toBeNull()
    expect(filter.include_txn_retracted).toBeNull()
    expect(filter.as_of_txn_time).toBeNull()
    expect(filter.edge_kinds).toBeNull()
    expect(filter.limit).toBeNull()
    expect(filter.offset).toBeNull()
  })
})

describe("queryEpisodesByChapter 分页 (v2.8 P1-2)", () => {
  it("无分页参数 → offset/limit 传 null（旧行为全量）", async () => {
    vi.mocked(invoke).mockResolvedValue({ episodes: [], total: 0, max_revision: 0 })
    await queryEpisodesByChapter("proj-1", 2)
    expect(invoke).toHaveBeenCalledWith("canon_query_episodes", {
      projectId: "proj-1",
      chapterNumber: 2,
      offset: null,
      limit: null,
    })
  })

  it("分页参数 → offset/limit 透传", async () => {
    vi.mocked(invoke).mockResolvedValue({ episodes: [], total: 7, max_revision: 3 })
    const res = await queryEpisodesByChapter("proj-1", 2, { offset: 5, limit: 5 })
    expect(invoke).toHaveBeenCalledWith("canon_query_episodes", {
      projectId: "proj-1",
      chapterNumber: 2,
      offset: 5,
      limit: 5,
    })
    expect(res.total).toBe(7)
  })
})

describe("getFactsKnownByPaged 分页 + 投影防泄密 (P1-1)", () => {
  const rawEdge = {
    id: "e1",
    source_id: "ent:alice",
    target_id: "ent:bob",
    predicate: "KNOWS",
    edge_kind: "world_fact",
    known_by: ["pov:alpha"],
    digest: "abc123",
  }

  it("分页参数 → offset/limit 透传，返回 {facts,total,maxRevision}", async () => {
    vi.mocked(invoke).mockResolvedValue({ edges: [rawEdge], total: 42, max_revision: 7 })
    const res = await getFactsKnownByPaged("proj-1", "pov:alpha", 3, true, {
      offset: 0,
      limit: 200,
    })
    expect(invoke).toHaveBeenCalledWith("canon_facts_known_by", {
      projectId: "proj-1",
      pov: "pov:alpha",
      atChapter: 3,
      includeInvalidated: true,
      offset: 0,
      limit: 200,
    })
    expect(res.total).toBe(42)
    expect(res.maxRevision).toBe(7)
    expect(res.facts).toHaveLength(1)
  })

  it("无分页参数 → offset/limit 传 null（旧行为全量）", async () => {
    vi.mocked(invoke).mockResolvedValue({ edges: [], total: 0, max_revision: 0 })
    await getFactsKnownByPaged("proj-1", "pov:alpha")
    expect(invoke).toHaveBeenCalledWith("canon_facts_known_by", {
      projectId: "proj-1",
      pov: "pov:alpha",
      atChapter: null,
      includeInvalidated: null,
      offset: null,
      limit: null,
    })
  })

  it("投影层剥离 known_by/digest（禁句柄外泄）", async () => {
    vi.mocked(invoke).mockResolvedValue({ edges: [rawEdge], total: 1, max_revision: 7 })
    const res = await getFactsKnownByPaged("proj-1", "pov:alpha", undefined, undefined, {
      offset: 0,
      limit: 200,
    })
    expect(res.facts[0]).not.toHaveProperty("known_by")
    expect(res.facts[0]).not.toHaveProperty("digest")
    expect(res.facts[0].sourceId).toBe("ent:alice")
    expect(res.facts[0].targetId).toBe("ent:bob")
  })

  it("getFactsKnownBy 委托 getFactsKnownByPaged 并只返回 facts", async () => {
    vi.mocked(invoke).mockResolvedValue({ edges: [rawEdge], total: 1, max_revision: 7 })
    const facts = await getFactsKnownBy("proj-1", "pov:alpha")
    expect(invoke).toHaveBeenCalledWith("canon_facts_known_by", {
      projectId: "proj-1",
      pov: "pov:alpha",
      atChapter: null,
      includeInvalidated: null,
      offset: null,
      limit: null,
    })
    expect(Array.isArray(facts)).toBe(true)
    expect(facts).toHaveLength(1)
    expect(facts[0]).not.toHaveProperty("known_by")
  })
})

describe("normalizeEdgeKind / normalizeModality 未知值回退（四-4）", () => {
  it("已知字面量原样通过，未知 edge_kind 收敛 world_fact", async () => {
    const { normalizeEdgeKind, normalizeModality, projectEdge } = await import("./canon-graph-client")
    expect(normalizeEdgeKind("arc")).toBe("arc")
    expect(normalizeEdgeKind("future_variant")).toBe("world_fact")
    expect(normalizeEdgeKind(null)).toBe("world_fact")
    expect(normalizeModality("belief")).toBe("belief")
    expect(normalizeModality("future_modality")).toBeNull()
    expect(normalizeModality(undefined)).toBeNull()
    const fact = projectEdge({
      id: "e1", source_id: "s", target_id: "t", predicate: "p",
      edge_kind: "future_variant", modality: "future_modality",
    } as unknown as import("./canon-graph-client").RawCanonEdge)
    expect(fact.edgeKind).toBe("world_fact")
    expect(fact.modality).toBeNull()
  })
})

describe("assertNoHandleLeak（POV 防泄密兜底）", () => {
  it("null / 数组 / 非对象一律抛错，不做静默放过", () => {
    expect(() => assertNoHandleLeak(null)).toThrow(/不是普通对象/)
    expect(() => assertNoHandleLeak([])).toThrow(/不是普通对象/)
    expect(() => assertNoHandleLeak("轩辕剑")).toThrow(/不是普通对象/)
  })

  it("普通对象通过断言", () => {
    const fact = { id: "e1", sourceId: "甲", targetId: "乙", predicate: "OWNS" }
    expect(() => assertNoHandleLeak(fact)).not.toThrow()
  })
})

describe("searchCanonHybrid（S2-PR3 Canon 混合检索）", () => {
  it("空项目路径或空查询直接返回 [] 且不调用 invoke", async () => {
    vi.mocked(invoke).mockClear()
    expect(await searchCanonHybrid("", "林渊")).toEqual([])
    expect(await searchCanonHybrid("proj-1", "   ")).toEqual([])
    expect(invoke).not.toHaveBeenCalled()
  })

  it("正常投影 snake_case 响应为 CanonSearchHit 并透传过滤参数", async () => {
    vi.mocked(invoke).mockResolvedValueOnce({
      cache_hit: true,
      max_revision: 4,
      hits: [
        {
          id: "ep-1",
          kind: "episode",
          entity_type: "episode",
          title: "第3章 · 林渊",
          snippet: "夜探藏经阁",
          reference_chapter: 3,
          score: 0.92,
        },
      ],
    })
    const hits = await searchCanonHybrid("proj-1", "  林渊  ", {
      entityType: "episode",
      chapterMin: 1,
      chapterMax: 5,
      limit: 6,
    })
    expect(invoke).toHaveBeenCalledWith("canon_search", {
      projectId: "proj-1",
      query: "林渊",
      entityType: "episode",
      chapterMin: 1,
      chapterMax: 5,
      limit: 6,
    })
    expect(hits).toEqual([
      {
        id: "ep-1",
        kind: "episode",
        entityType: "episode",
        title: "第3章 · 林渊",
        snippet: "夜探藏经阁",
        referenceChapter: 3,
        score: 0.92,
      },
    ])
  })

  it("支持透传可选 queryEmbedding 与 budgetMs 至 canon_search", async () => {
    vi.mocked(invoke).mockResolvedValueOnce({
      cache_hit: false,
      max_revision: 6,
      hits: [],
    })
    await searchCanonHybrid("proj-1", "林渊", {
      limit: 4,
      budgetMs: 300,
      queryEmbedding: [0.1, 0.2, 0.3],
    })
    expect(invoke).toHaveBeenCalledWith("canon_search", {
      projectId: "proj-1",
      query: "林渊",
      entityType: null,
      chapterMin: null,
      chapterMax: null,
      limit: 4,
      budgetMs: 300,
      queryEmbedding: [0.1, 0.2, 0.3],
    })
  })

  it("仅在 povCharacter 非空时 trim 并透传至 canon_search，空白值不写入实参对象", async () => {
    vi.mocked(invoke).mockClear()
    vi.mocked(invoke).mockResolvedValueOnce({ cache_hit: false, max_revision: 7, hits: [] })
    await searchCanonHybrid("proj-1", "密信", { limit: 5, povCharacter: "  林渊  " })
    expect(invoke).toHaveBeenCalledWith("canon_search", {
      projectId: "proj-1",
      query: "密信",
      entityType: null,
      chapterMin: null,
      chapterMax: null,
      limit: 5,
      povCharacter: "林渊",
    })

    vi.mocked(invoke).mockClear()
    vi.mocked(invoke).mockResolvedValueOnce({ cache_hit: false, max_revision: 7, hits: [] })
    await searchCanonHybrid("proj-1", "密信", { limit: 5, povCharacter: "   " })
    expect(invoke).toHaveBeenCalledWith("canon_search", {
      projectId: "proj-1",
      query: "密信",
      entityType: null,
      chapterMin: null,
      chapterMax: null,
      limit: 5,
    })
  })

  it("W0-8: 透传 includeStoryInvalidated/strictBitemporal 并向命中与 onMeta 传播 temporal_index_status=unavailable", async () => {
    const onMeta = vi.fn()
    vi.mocked(invoke).mockResolvedValueOnce({
      cache_hit: false,
      max_revision: 9,
      degraded: true,
      graph_truncated: true,
      truncation_reason: "graph neighborhood store fallback: io error",
      temporal_index_status: "unavailable",
      hits: [
        {
          id: "e-1",
          kind: "edge",
          entity_type: "world_fact",
          title: "林渊 持有 玄铁剑",
          snippet: "林渊 -> 玄铁剑 (持有)",
          reference_chapter: 2,
          score: 0.85,
          temporal_status: "active",
        },
      ],
    })
    const hits = await searchCanonHybrid("proj-1", "玄铁剑", {
      chapterMax: 5,
      includeStoryInvalidated: true,
      strictBitemporal: false,
      onMeta,
    })
    expect(invoke).toHaveBeenCalledWith("canon_search", {
      projectId: "proj-1",
      query: "玄铁剑",
      entityType: null,
      chapterMin: null,
      chapterMax: 5,
      limit: 8,
      includeStoryInvalidated: true,
      strictBitemporal: false,
    })
    expect(hits[0]?.temporalStatus).toBe("active")
    expect(hits[0]?.temporalIndexUnavailable).toBe(true)
    expect(onMeta).toHaveBeenCalledWith({
      degraded: true,
      graphTruncated: true,
      truncationReason: "graph neighborhood store fallback: io error",
      temporalIndexStatus: "unavailable",
    })
  })

  it("非 Tauri 宿主 invoke 抛错时通过 logger.warn 告警并优雅降级返回 []", async () => {
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
    try {
      vi.mocked(invoke).mockRejectedValueOnce(new Error("tauri unavailable"))
      await expect(searchCanonHybrid("proj-1", "林渊")).resolves.toEqual([])
      expect(warnSpy).toHaveBeenCalledWith(
        "canon-graph-client",
        "canon_search unavailable; falling back to empty result",
        { command: "canon_search", error: "tauri unavailable" },
      )
    } finally {
      warnSpy.mockRestore()
    }
  })

  it("B-15: 仅在 degraded 或 graph_truncated 为 true 时触发 onMeta 回调", async () => {
    const onMeta = vi.fn()
    vi.mocked(invoke).mockResolvedValueOnce({
      cache_hit: false,
      max_revision: 8,
      graph_truncated: false,
      degraded: false,
      hits: [],
    })
    await searchCanonHybrid("proj-1", "林渊", { onMeta })
    expect(onMeta).not.toHaveBeenCalled()

    vi.mocked(invoke).mockResolvedValueOnce({
      cache_hit: false,
      max_revision: 8,
      graph_truncated: true,
      truncation_reason: "edge_budget",
      degraded: false,
      hits: [],
    })
    await searchCanonHybrid("proj-1", "林渊", { onMeta })
    expect(onMeta).toHaveBeenLastCalledWith({
      degraded: false,
      graphTruncated: true,
      truncationReason: "edge_budget",
    })

    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
    try {
      vi.mocked(invoke).mockResolvedValueOnce({
        cache_hit: false,
        max_revision: 8,
        graph_truncated: false,
        degraded: true,
        hits: [],
      })
      await searchCanonHybrid("proj-1", "林渊", { onMeta })
      expect(onMeta).toHaveBeenLastCalledWith({
        degraded: true,
        graphTruncated: false,
        truncationReason: null,
      })
    } finally {
      warnSpy.mockRestore()
    }
  })

  it("DEF-009: Tauri 运行时宿主下 invoke 抛错必须 fail-closed 向上抛错", async () => {
    const origWindow = (globalThis as Record<string, unknown>).window
    ;(globalThis as Record<string, unknown>).window = { __TAURI_INTERNALS__: {} }
    const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {})
    try {
      vi.mocked(invoke).mockRejectedValueOnce(new Error("canon db locked"))
      await expect(searchCanonHybrid("proj-1", "林渊")).rejects.toThrow("canon db locked")
      expect(errorSpy).toHaveBeenCalledWith(
        "canon-graph-client",
        "canon_search failed in Tauri runtime",
        { command: "canon_search", error: "canon db locked" },
      )
    } finally {
      errorSpy.mockRestore()
      if (origWindow === undefined) {
        delete (globalThis as Record<string, unknown>).window
      } else {
        ;(globalThis as Record<string, unknown>).window = origWindow
      }
    }
  })
})

describe("MOD-16 evidenceSpan 投影与偏移查询辅助", () => {
  it("projectEdge 透传规范化 evidenceSpan 且守卫禁句柄，queryCanonFactsByEvidenceSpan 按章/段检索", async () => {
    vi.mocked(invoke).mockResolvedValueOnce({
      max_revision: 10,
      edges: [
        {
          id: "e-span-1",
          source_id: "林渊",
          target_id: "青铜钥匙",
          predicate: "持有",
          edge_kind: "world_fact",
          known_by: ["林渊"],
          digest: "d-span-1",
          evidence_span: {
            chapter_number: 4,
            paragraph_index: 2,
            char_start: 12,
            char_end: 24,
            quote: "林渊取出青铜钥匙",
          },
        },
        {
          id: "e-span-2",
          source_id: "沈鸢",
          target_id: "旧屋",
          predicate: "前往",
          edge_kind: "world_fact",
          evidence_span: {
            chapter_number: 5,
            paragraph_index: 1,
            char_start: 0,
            char_end: 10,
          },
        },
      ],
    })

    const facts = await queryCanonFactsByEvidenceSpan("proj-1", {}, { chapterNumber: 4, paragraphIndex: 2 })
    expect(facts).toHaveLength(1)
    expect(facts[0]?.id).toBe("e-span-1")
    expect(facts[0]?.evidenceSpan).toEqual({
      chapterNumber: 4,
      paragraphIndex: 2,
      charStart: 12,
      charEnd: 24,
      quote: "林渊取出青铜钥匙",
    })
    expect(facts[0]).not.toHaveProperty("known_by")
    expect(facts[0]).not.toHaveProperty("digest")

    const directFact = projectEdge({
      id: "e-direct",
      source_id: "林渊",
      target_id: "黑剑",
      predicate: "持有",
      edge_kind: "world_fact",
      evidence_span: {
        chapter_number: 2,
        paragraph_index: 3,
        char_start: 10,
        char_end: 25,
        quote: "黑剑出鞘",
      },
    })
    expect(directFact.evidenceSpan).toEqual({
      chapterNumber: 2,
      paragraphIndex: 3,
      charStart: 10,
      charEnd: 25,
      quote: "黑剑出鞘",
    })
  })
})

describe("retractCanonTransaction (#196.10 双时态回滚 IPC)", () => {
  it("成功回滚：清洗 edgeIds、取整 chapterNumber/txnTimeSecs 并映射 camelCase 响应", async () => {
    vi.mocked(invoke).mockClear()
    vi.mocked(invoke).mockResolvedValueOnce({
      retracted: 3,
      already_retracted: 1,
      expired_at: 1_700_000_999,
      max_revision: 42,
    })

    const res = await retractCanonTransaction("proj-1", {
      edgeIds: ["  e-1  ", "", "e-2"],
      chapterNumber: 12.9,
      txnTimeSecs: 1_700_000_999.7,
    })

    expect(invoke).toHaveBeenCalledWith("canon_retract_transaction", {
      projectId: "proj-1",
      edgeIds: ["e-1", "e-2"],
      chapterNumber: 12,
      txnTimeSecs: 1_700_000_999,
    })
    expect(res).toEqual({
      retracted: 3,
      alreadyRetracted: 1,
      expiredAt: 1_700_000_999,
      maxRevision: 42,
    })
  })

  it("无效入参（空 projectId 或缺少有效 edgeIds/chapterNumber）时直接跳过不触发 IPC", async () => {
    vi.mocked(invoke).mockClear()
    const emptyProj = await retractCanonTransaction("   ", { chapterNumber: 5 })
    const noScope = await retractCanonTransaction("proj-1", { edgeIds: ["  ", ""] })
    expect(emptyProj).toEqual({ retracted: 0, alreadyRetracted: 0, expiredAt: 0, maxRevision: 0 })
    expect(noScope).toEqual({ retracted: 0, alreadyRetracted: 0, expiredAt: 0, maxRevision: 0 })
    expect(invoke).not.toHaveBeenCalled()
  })

  it("非 Tauri 宿主 IPC 失败时优雅降级返回零值并记录 warn", async () => {
    vi.mocked(invoke).mockClear()
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
    vi.mocked(invoke).mockRejectedValueOnce(new Error("tauri ipc unavailable"))
    try {
      const res = await retractCanonTransaction("proj-1", { chapterNumber: 8 })
      expect(res).toEqual({ retracted: 0, alreadyRetracted: 0, expiredAt: 0, maxRevision: 0 })
      expect(warnSpy).toHaveBeenCalledWith(
        "canon-graph-client",
        "canon_retract_transaction unavailable; returning noop result",
        expect.objectContaining({ projectId: "proj-1", error: "tauri ipc unavailable" }),
      )
    } finally {
      warnSpy.mockRestore()
    }
  })

  it("Tauri 宿主 IPC 异常时 fail-closed 记录 error 并原样上抛", async () => {
    vi.mocked(invoke).mockClear()
    const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {})
    const hadWindow = "window" in globalThis
    const prevWindow = (globalThis as Record<string, unknown>).window
    ;(globalThis as Record<string, unknown>).window = { __TAURI_INTERNALS__: { invoke } }
    vi.mocked(invoke).mockRejectedValueOnce(new Error("db locked"))
    try {
      await expect(retractCanonTransaction("proj-1", { chapterNumber: 8 })).rejects.toThrow("db locked")
      expect(errorSpy).toHaveBeenCalledWith(
        "canon-graph-client",
        "canon_retract_transaction failed in Tauri runtime",
        expect.objectContaining({ projectId: "proj-1", error: "db locked" }),
      )
    } finally {
      if (hadWindow) {
        ;(globalThis as Record<string, unknown>).window = prevWindow
      } else {
        delete (globalThis as Record<string, unknown>).window
      }
      errorSpy.mockRestore()
    }
  })
})
