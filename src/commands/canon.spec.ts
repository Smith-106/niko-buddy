import { beforeEach, describe, expect, it, vi } from "vitest"
import { invoke } from "@tauri-apps/api/core"
import {
  canonGetRevision,
  canonIngestEpisode,
  canonLoadDivergenceTrace,
  canonQuery,
  canonQueryBatch,
  canonSaveDivergenceTrace,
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
})
