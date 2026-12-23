import { beforeEach, describe, expect, it, vi } from "vitest"
import { invoke } from "@tauri-apps/api/core"
import {
  canonGetRevision,
  canonIngestEpisode,
  canonLoadDivergenceTrace,
  canonQuery,
  canonQueryBatch,
  canonRerankLocal,
  canonSaveDivergenceTrace,
  canonSearch,
  canonSupersedeEdges,
  canonUpsertEntities,
  type CanonEdgeDto,
  type CanonEdgeFilterDto,
  type CanonEntityUpsertDto,
  type CanonEpisodeDto,
  type CanonQueryBatchResponse,
  type CanonQueryResponse,
  type CanonSupersedeRequestDto,
  type CanonSupersedeResponse,
  type RawCanonEdge,
} from "./canon"

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}))

const invokeMock = vi.mocked(invoke)

describe("src/commands/canon IPC 包装层", () => {
  beforeEach(() => {
    invokeMock.mockReset()
  })

  it("canonUpsertEntities 透传 projectId 与 entities 并返回结果", async () => {
    const entities: CanonEntityUpsertDto[] = [
      {
        id: "character:林澈",
        type: "character",
        canonical_name: "林澈",
        first_seen_chapter: 1,
      },
    ]
    const expected = { upserted: 1, max_revision: 5 }
    invokeMock.mockResolvedValueOnce(expected)

    const res = await canonUpsertEntities("E:/Novel", entities)

    expect(invokeMock).toHaveBeenCalledWith("canon_upsert_entities", {
      projectId: "E:/Novel",
      entities,
    })
    expect(res).toEqual(expected)
  })

  it("canonGetRevision 调用 canon_get_revision", async () => {
    const expected = { edges: [], total: 0, max_revision: 12 }
    invokeMock.mockResolvedValueOnce(expected)

    const res = await canonGetRevision("E:/Novel")

    expect(invokeMock).toHaveBeenCalledWith("canon_get_revision", {
      projectId: "E:/Novel",
    })
    expect(res).toEqual(expected)
  })

  it("canonSaveDivergenceTrace 调用 canon_save_divergence_trace", async () => {
    invokeMock.mockResolvedValueOnce(undefined)

    await canonSaveDivergenceTrace("E:/Novel", '{"ok":true}')

    expect(invokeMock).toHaveBeenCalledWith("canon_save_divergence_trace", {
      projectId: "E:/Novel",
      traceJson: '{"ok":true}',
    })
  })

  it("canonLoadDivergenceTrace 调用 canon_load_divergence_trace", async () => {
    invokeMock.mockResolvedValueOnce('{"entries":[]}')

    const res = await canonLoadDivergenceTrace("E:/Novel")

    expect(invokeMock).toHaveBeenCalledWith("canon_load_divergence_trace", {
      projectId: "E:/Novel",
    })
    expect(res).toBe('{"entries":[]}')
  })

  it("canonQuery 调用 canon_query 并传递 filter（校验 Rust 对齐边字段）", async () => {
    const filter: CanonEdgeFilterDto = {
      archived: false,
      edge_kinds: ["world_fact"],
      modalities: ["assertive"],
      entity_ids: ["character:林澈"],
    }
    const edge: CanonEdgeDto = {
      id: "e1",
      source_id: "character:林澈",
      target_id: "location:青云观",
      predicate: "在",
      edge_kind: "world_fact",
      valid_at: 1,
      invalid_at: null,
      known_by: ["character:林澈"],
      source_chapter: 1,
      digest: "d-e1",
      modality: "assertive",
      archived: false,
      recorded_revision: 8,
    }
    const expected: CanonQueryResponse = { edges: [edge], total: 1, max_revision: 8 }
    invokeMock.mockResolvedValueOnce(expected)

    const res = await canonQuery("E:/Novel", filter)

    expect(invokeMock).toHaveBeenCalledWith("canon_query", {
      projectId: "E:/Novel",
      filter,
    })
    expect(res).toEqual(expected)
    expect(res.edges[0]?.source_chapter).toBe(1)
    expect(res.edges[0]?.recorded_revision).toBe(8)
    expect(res.edges[0]?.edge_kind).toBe("world_fact")
  })

  it("canonQueryBatch 调用 canon_query_batch 并透传 filters", async () => {
    const filters: CanonEdgeFilterDto[] = [
      { archived: false, edge_kinds: ["world_fact"], offset: 0, limit: 100 },
    ]
    const edge: CanonEdgeDto = {
      id: "e-batch-1",
      source_id: "character:林澈",
      target_id: "location:青云观",
      predicate: "在",
      edge_kind: "world_fact",
      valid_at: 2,
      invalid_at: null,
      known_by: null,
      digest: null,
      modality: null,
      archived: null,
      recorded_revision: null,
    }
    const expected: CanonQueryBatchResponse = {
      results: [[edge]],
      totals: [1],
      max_revision: 11,
    }
    invokeMock.mockResolvedValueOnce(expected)

    const res = await canonQueryBatch("E:/Novel", filters)

    expect(invokeMock).toHaveBeenCalledWith("canon_query_batch", {
      projectId: "E:/Novel",
      filters,
    })
    expect(res).toEqual(expected)
    expect(res.totals).toEqual([1])
  })

  it("canonIngestEpisode 调用 canon_ingest_episode", async () => {
    const episode: CanonEpisodeDto = {
      id: "ep-1",
      chapter_number: 3,
      entity_id: "character:林澈",
      summary: "进城",
      digest: "d-ep-1",
    }
    const expected = { inserted: true, max_revision: 9 }
    invokeMock.mockResolvedValueOnce(expected)

    const res = await canonIngestEpisode("E:/Novel", episode)

    expect(invokeMock).toHaveBeenCalledWith("canon_ingest_episode", {
      projectId: "E:/Novel",
      episode,
    })
    expect(res).toEqual(expected)
  })

  it("canonSupersedeEdges 调用 canon_supersede_edges 并使用真实 SupersedeResult / CanonEdge 结构", async () => {
    const newEdge: CanonEdgeDto = {
      id: "e2",
      source_id: "character:林澈",
      target_id: "item:玄铁剑",
      predicate: "持有",
      edge_kind: "world_fact",
      valid_at: 5,
      invalid_at: null,
      known_by: ["character:林澈"],
      source_chapter: 5,
      digest: "d-e2",
      modality: "assertive",
      archived: false,
      recorded_revision: null,
    }
    const request: CanonSupersedeRequestDto = {
      old_edge_ids: ["e1"],
      cap_chapter: 5,
      new_edges: [newEdge],
      caused_by: "manual-correction",
    }
    const expected: CanonSupersedeResponse = {
      result: {
        capped: 1,
        inserted: 0,
        missing: [],
        duplicate_skipped: 0,
        conflict_notes: [],
      },
      max_revision: 10,
    }
    invokeMock.mockResolvedValueOnce(expected)

    const res = await canonSupersedeEdges("E:/Novel", request)

    expect(invokeMock).toHaveBeenCalledWith("canon_supersede_edges", {
      projectId: "E:/Novel",
      request,
    })
    expect(res).toEqual(expected)
    expect(res.result.capped).toBe(1)
    expect(res.result.inserted).toBe(0)
    expect(res.result.missing).toEqual([])
    expect(res.result.duplicate_skipped).toBe(0)
    expect(res.result.conflict_notes).toEqual([])
  })

  it("RawCanonEdge / CanonEdgeDto 支持双时态 expired_at (number | null | undefined)", () => {
    const activeEdge: RawCanonEdge = {
      id: "e-bi-1",
      source_id: "林渊",
      target_id: "玄铁剑",
      predicate: "持有",
      edge_kind: "world_fact",
      valid_at: 1,
      invalid_at: 5,
      expired_at: null,
    }
    const retractedEdge: RawCanonEdge = {
      ...activeEdge,
      id: "e-bi-2",
      expired_at: 1_700_000_999,
    }
    expect(activeEdge.expired_at).toBeNull()
    expect(retractedEdge.expired_at).toBe(1_700_000_999)
  })

  it("canonSearch 透传 budgetMs 并正确归一 graph_truncated 与 truncation_reason null -> undefined", async () => {
    invokeMock.mockResolvedValueOnce({
      hits: [
        {
          id: "ent-1",
          kind: "entity",
          entity_type: "character",
          title: "林渊",
          snippet: "主角",
          reference_chapter: null,
          score: 0.9,
        },
      ],
      cache_hit: false,
      max_revision: 3,
      graph_truncated: false,
      truncation_reason: null,
    })

    const res = await canonSearch("E:/Novel", "林渊", { budgetMs: 500, limit: 8 })
    expect(invokeMock).toHaveBeenCalledWith("canon_search", {
      projectId: "E:/Novel",
      query: "林渊",
      entityType: null,
      chapterMin: null,
      chapterMax: null,
      limit: 8,
      budgetMs: 500,
    })
    expect(res.graph_truncated).toBe(false)
    expect(res.truncation_reason).toBeUndefined()
    expect(res.hits[0]?.reference_chapter).toBeUndefined()

    invokeMock.mockResolvedValueOnce({
      hits: [],
      cache_hit: false,
      max_revision: 3,
      graph_truncated: true,
      truncation_reason: "graph neighborhood search exceeded 0ms budget",
    })
    const degraded = await canonSearch("E:/Novel", "林渊", { budgetMs: 0 })
    expect(degraded.graph_truncated).toBe(true)
    expect(degraded.truncation_reason).toBe("graph neighborhood search exceeded 0ms budget")
  })

  it("canonRerankLocal 透传参数并将 model_path: null 归一为 undefined", async () => {
    invokeMock.mockResolvedValueOnce({
      ordered_ids: ["b", "a"],
      items: [
        { id: "b", score: 0.92, scored: true, best_window_index: 1 },
        { id: "a", score: 0.15, scored: true, best_window_index: 0 },
      ],
      partial: false,
      scored_count: 2,
      provider: "local_lexical",
      model_probe: {
        local_files_only: true,
        model_path: null,
        model_exists: false,
        manifest_exists: false,
        backend: "rust_sliding_window_lexical",
        onnx_runtime_available: false,
        note: null,
      },
    })

    const res = await canonRerankLocal({
      query: "青铜钥匙",
      candidates: [
        { id: "a", title: "A", snippet: "普通文本" },
        { id: "b", title: "B", snippet: "林渊找到青铜钥匙", source: "wiki" },
      ],
      timeoutMs: 1200,
      localFilesOnly: true,
    })

    expect(invokeMock).toHaveBeenCalledWith("canon_rerank_local", {
      query: "青铜钥匙",
      candidates: [
        { id: "a", title: "A", snippet: "普通文本", source: null, path: null },
        { id: "b", title: "B", snippet: "林渊找到青铜钥匙", source: "wiki", path: null },
      ],
      modelPath: null,
      timeoutMs: 1200,
      localFilesOnly: true,
    })
    expect(res.ordered_ids).toEqual(["b", "a"])
    expect(res.provider).toBe("local_lexical")
    expect(res.model_probe.model_path).toBeUndefined()
    expect(res.model_probe.onnx_runtime_available).toBe(false)
    expect(res.model_probe.note).toBeUndefined()
  })

  it("canonSearch 支持可选 queryEmbedding 透传至 Rust canon_search 向量 RRF 通道", async () => {
    invokeMock.mockResolvedValueOnce({
      hits: [
        {
          id: "ent-vec-1",
          kind: "entity",
          entity_type: "character",
          title: "沈鸢",
          snippet: "青铜钥匙持有者",
          reference_chapter: 2,
          score: 0.88,
        },
      ],
      cache_hit: false,
      max_revision: 5,
      graph_truncated: false,
      truncation_reason: null,
    })

    const res = await canonSearch("E:/Novel", "青铜钥匙", {
      limit: 6,
      budgetMs: 400,
      queryEmbedding: [0.25, 0.5, 0.75],
    })
    expect(invokeMock).toHaveBeenCalledWith("canon_search", {
      projectId: "E:/Novel",
      query: "青铜钥匙",
      entityType: null,
      chapterMin: null,
      chapterMax: null,
      limit: 6,
      budgetMs: 400,
      queryEmbedding: [0.25, 0.5, 0.75],
    })
    expect(res.hits[0]?.id).toBe("ent-vec-1")
  })

  it("覆盖可选实体字段、完整 episode 字段、空查询响应与 rerank 边界归一", async () => {
    invokeMock.mockResolvedValueOnce({ upserted: 1, max_revision: 6 })
    await canonUpsertEntities("E:/Novel", [
      {
        id: "character:沈鸢",
        type: "character",
        canonical_name: "沈鸢",
        first_seen_chapter: 2,
        arc_fundamentals: { lie: "独自承担", want: "找到钥匙", need: "信任同伴" },
        craft_meta: { archetype: "反英雄" },
      },
    ])
    expect(invokeMock).toHaveBeenLastCalledWith("canon_upsert_entities", {
      projectId: "E:/Novel",
      entities: [
        expect.objectContaining({
          arc_fundamentals: { lie: "独自承担", want: "找到钥匙", need: "信任同伴" },
          craft_meta: { archetype: "反英雄" },
        }),
      ],
    })

    invokeMock.mockResolvedValueOnce({ inserted: true, max_revision: 7 })
    await canonIngestEpisode("E:/Novel", {
      id: "ep-full",
      chapter_number: 4,
      entity_id: "character:沈鸢",
      narrative_stage: "rising",
      summary: "潜入藏经阁",
      digest: "d-ep-full",
      beat_hits: [{ beat_type: "turning_point", intensity: 0.9, position_ratio: 0.5, arc_id: "arc-1", closure_state: "open" }],
      tension_curve: [0.3, 0.7, 0.9],
      arc_closure: [{ arc_id: "arc-1", state: "open" }],
      narrative_mode: "snyder_commercial",
      archived: false,
    })
    expect(invokeMock).toHaveBeenLastCalledWith("canon_ingest_episode", {
      projectId: "E:/Novel",
      episode: expect.objectContaining({
        narrative_stage: "rising",
        beat_hits: [{ beat_type: "turning_point", intensity: 0.9, position_ratio: 0.5, arc_id: "arc-1", closure_state: "open" }],
        tension_curve: [0.3, 0.7, 0.9],
        arc_closure: [{ arc_id: "arc-1", state: "open" }],
        narrative_mode: "snyder_commercial",
        archived: false,
      }),
    })

    // fromWireQueryResponse 空响应兜底
    invokeMock.mockResolvedValueOnce({} as unknown as CanonQueryResponse)
    const emptyRev = await canonGetRevision("E:/Novel")
    expect(emptyRev).toEqual({ edges: [], total: 0, max_revision: 0 })

    // canonSearch 默认 options 与缺失 hits/truncation_reason 归一
    invokeMock.mockResolvedValueOnce({
      hits: undefined,
      cache_hit: true,
      max_revision: 8,
    })
    const emptySearch = await canonSearch("E:/Novel", "空命中")
    expect(emptySearch).toEqual({
      hits: [],
      cache_hit: true,
      max_revision: 8,
      graph_truncated: false,
      truncation_reason: undefined,
      degraded: false,
    })

    // canonRerankLocal 透传 embedding / queryEmbedding / modelPath 且兼容缺失 model_probe
    invokeMock.mockResolvedValueOnce({
      ordered_ids: undefined,
      items: undefined,
      partial: true,
      scored_count: undefined,
      provider: "hybrid",
      model_probe: {
        local_files_only: false,
        model_path: "/models/reranker",
        model_exists: true,
        manifest_exists: true,
        backend: undefined,
        onnx_runtime_available: true,
        note: "ready",
      },
    })
    const rerank = await canonRerankLocal({
      query: "钥匙",
      candidates: [
        { id: "c1", title: "C1", snippet: "s1", path: "ch1.md", embedding: [0.1, 0.2] },
      ],
      modelPath: "/models/reranker",
      queryEmbedding: [0.3, 0.4],
    })
    expect(rerank).toEqual({
      ordered_ids: [],
      items: [],
      partial: true,
      scored_count: 0,
      provider: "hybrid",
      model_probe: {
        local_files_only: false,
        model_path: "/models/reranker",
        model_exists: true,
        manifest_exists: true,
        backend: "rust_sliding_window_lexical",
        onnx_runtime_available: true,
        note: "ready",
      },
    })
  })
})
