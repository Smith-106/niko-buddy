// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  buildCanonEntitiesFromSnapshot,
  buildCanonEpisodeDto,
  buildCanonSupersedeRequestDto,
  canonStoreWriter,
  resolvePreWriteGateMode,
  resolvePriorEdgesForSupersede,
  sanitizeCanonWriteEdge,
  upsertCanonEntities,
} from "./canon-dual-write-store"

const mockedStoreFns = vi.hoisted(() => ({
  canonIngestEpisode: vi.fn(),
  canonQuery: vi.fn(),
  canonSupersedeEdges: vi.fn(),
  canonUpsertEntities: vi.fn(),
  enrichCanonEntitiesWithEmbeddings: vi.fn(),
  getWikiStorePort: vi.fn(),
  appendFoldConflictLog: vi.fn(),
}))

vi.mock("@/commands/canon", () => ({
  canonIngestEpisode: mockedStoreFns.canonIngestEpisode,
  canonQuery: mockedStoreFns.canonQuery,
  canonSupersedeEdges: mockedStoreFns.canonSupersedeEdges,
  canonUpsertEntities: mockedStoreFns.canonUpsertEntities,
}))

vi.mock("./canon-entity-embedding", () => ({
  enrichCanonEntitiesWithEmbeddings: mockedStoreFns.enrichCanonEntitiesWithEmbeddings,
}))

vi.mock("./host-port", () => ({
  getWikiStorePort: mockedStoreFns.getWikiStorePort,
}))

vi.mock("./promotion-bridge", () => ({
  appendFoldConflictLog: mockedStoreFns.appendFoldConflictLog,
}))

beforeEach(() => {
  for (const fn of Object.values(mockedStoreFns)) fn.mockReset()
  mockedStoreFns.getWikiStorePort.mockReturnValue({
    getState: () => ({ novelConfig: { preWriteGateMode: "warn" } }),
  })
  mockedStoreFns.appendFoldConflictLog.mockResolvedValue(undefined)
})

describe("canon-dual-write-store — entity & DTO builders", () => {
  it("buildCanonEntitiesFromSnapshot normalizes chapterNumber, deduplicates ids, skips blanks, and attaches all entity details", () => {
    const entities = buildCanonEntitiesFromSnapshot({
      chapterNumber: -5.4,
      characters: ["  林澈 ", "", "林澈"],
      characterAliases: { 林澈: [" 小林 ", "", "小林"] },
      characterDetails: {
        林澈: {
          identity: "侦探",
          faction: "警局",
          goals: "查清旧案",
          arcChange: "沉稳",
        },
      },
      locations: ["老街", " "],
      locationDetails: {
        老街: {
          region: "城南",
          type: "街区",
          controller: "巡防署",
          hiddenInfo: "密道入口",
        },
      },
      organizations: ["青云社", ""],
      organizationDetails: {
        青云社: {
          leader: "沈老板",
          members: "若干",
          goals: "控盘",
          resources: "码头",
        },
      },
      items: ["铜镜", "  "],
      itemDetails: {
        铜镜: {
          holder: "林澈",
          previousHolders: "沈老板",
          abilities: "映照残影",
        },
      },
    })

    expect(entities.map((e) => e.id)).toEqual([
      "character:林澈",
      "location:老街",
      "faction:青云社",
      "item:铜镜",
    ])
    const linChe = entities[0]
    expect(linChe?.first_seen_chapter).toBe(0)
    expect(linChe?.wish).toEqual(["查清旧案"])
    expect(linChe?.significant_details).toContain("小林")
    expect(linChe?.significant_details).toContain("侦探")
    expect(entities[1]?.significant_details).toContain("城南")
    expect(entities[2]?.significant_details).toContain("沈老板")
    expect(entities[3]?.significant_details).toContain("林澈")

    const posChap = buildCanonEntitiesFromSnapshot({
      chapterNumber: 3.9,
      characters: ["苏晴"],
    })
    expect(posChap[0]?.first_seen_chapter).toBe(3)
  })

  it("upsertCanonEntities handles empty list, embedding enrichment, success without revision, and error throws", async () => {
    expect(await upsertCanonEntities("/proj", [])).toEqual({ ok: true, upserted: 0 })
    expect(mockedStoreFns.canonUpsertEntities).not.toHaveBeenCalled()

    mockedStoreFns.enrichCanonEntitiesWithEmbeddings.mockResolvedValueOnce([
      { id: "c:1", type: "character", canonical_name: "甲", first_seen_chapter: 1, embedding: [0.1] },
    ])
    mockedStoreFns.canonUpsertEntities.mockResolvedValueOnce({ upserted: 1, max_revision: 12 })

    const withEmbed = await upsertCanonEntities(
      "/proj",
      [{ id: "c:1", type: "character", canonical_name: "甲", first_seen_chapter: 1 }],
      {
        embeddingConfig: {
          enabled: true,
          endpoint: "http://localhost",
          apiKey: "k",
          model: "text-embedding-3-small",
        },
      },
    )
    expect(withEmbed).toEqual({ ok: true, upserted: 1, maxRevision: 12 })
    expect(mockedStoreFns.enrichCanonEntitiesWithEmbeddings).toHaveBeenCalledTimes(1)

    mockedStoreFns.canonUpsertEntities.mockRejectedValueOnce(new Error("upsert crash"))
    const failed = await upsertCanonEntities("/proj", [
      { id: "c:2", type: "character", canonical_name: "乙", first_seen_chapter: 2 },
    ])
    expect(failed.ok).toBe(false)
    expect(failed.upserted).toBe(0)
    expect(failed.error).toContain("upsert crash")
  })

  it("resolvePreWriteGateMode returns block, warn, and safe fallback on throw", () => {
    mockedStoreFns.getWikiStorePort.mockReturnValueOnce({
      getState: () => ({ novelConfig: { preWriteGateMode: "block" } }),
    })
    expect(resolvePreWriteGateMode()).toBe("block")

    mockedStoreFns.getWikiStorePort.mockReturnValueOnce({
      getState: () => ({ novelConfig: { preWriteGateMode: "other" } }),
    })
    expect(resolvePreWriteGateMode()).toBe("warn")

    mockedStoreFns.getWikiStorePort.mockImplementationOnce(() => {
      throw new Error("store not ready")
    })
    expect(resolvePreWriteGateMode()).toBe("warn")
  })

  it("sanitizeCanonWriteEdge validates required fields and preserves all Option/default fields + entity_a/b fallback", () => {
    expect(() => sanitizeCanonWriteEdge(null as never)).toThrow("edge payload must be an object")
    expect(() => sanitizeCanonWriteEdge({ id: " ", source_id: "s", target_id: "t", predicate: "p" })).toThrow("missing or blank edge.id")
    expect(() => sanitizeCanonWriteEdge({ id: "e1", source_id: "", target_id: "t", predicate: "p" })).toThrow("missing or blank edge.source_id")
    expect(() => sanitizeCanonWriteEdge({ id: "e1", source_id: "s", target_id: "", predicate: "p" })).toThrow("missing or blank edge.target_id")
    expect(() => sanitizeCanonWriteEdge({ id: "e1", source_id: "s", target_id: "t", predicate: " " })).toThrow("missing or blank edge.predicate")

    const rich = sanitizeCanonWriteEdge({
      id: "e1",
      entity_a: "char_a",
      entity_b: "char_b",
      predicate: "allies_with",
      edge_kind: "world_fact",
      valid_at: 2,
      invalid_at: 10,
      reference_time: 5,
      known_by: ["char_a", 123 as never],
      revealed_at: 3,
      confidence: 0.9,
      source_chapter: 2,
      digest: "dig-1",
      beat_label: "setup",
      modality: "belief",
      beat_hit: true,
      foreshadow_planted_at: 1,
      hook_type: "mystery",
      payoff_chapter: 9,
      archived: true,
      recorded_revision: 4,
      created_at: 100,
      expired_at: null,
      evidence_span: { chapter_number: 2, paragraph_index: 1, char_start: 0, char_end: 5, quote: "原文" },
    } as unknown as Parameters<typeof sanitizeCanonWriteEdge>[0])

    expect(rich.source_id).toBe("char_a")
    expect(rich.target_id).toBe("char_b")
    expect(rich.known_by).toEqual(["char_a"])
    expect(rich.digest).toBe("dig-1")
    expect(rich.modality).toBe("belief")
    expect(rich.archived).toBe(true)
    expect(rich.beat_label).toBe("setup")
    expect(rich.beat_hit).toBe(true)
    expect(rich.foreshadow_planted_at).toBe(1)
    expect(rich.hook_type).toBe("mystery")
    expect(rich.payoff_chapter).toBe(9)
    expect(rich.recorded_revision).toBe(4)
    expect(rich.created_at).toBe(100)
    expect(rich.expired_at).toBeNull()
    expect(rich.evidence_span?.quote).toBe("原文")
  })

  it("buildCanonEpisodeDto and buildCanonSupersedeRequestDto validate required/optional/default fields", () => {
    expect(() => buildCanonEpisodeDto(null as never)).toThrow("episode payload must be an object")
    expect(() => buildCanonEpisodeDto({ id: "", chapter_number: 1, entity_id: "e" })).toThrow("missing or blank episode.id")
    expect(() => buildCanonEpisodeDto({ id: "ep1", chapter_number: 1, entity_id: " " })).toThrow("missing or blank episode.entity_id")
    expect(() => buildCanonEpisodeDto({ id: "ep1", chapter_number: Number.NaN, entity_id: "e" })).toThrow("episode.chapter_number must be a finite number")

    const ep = buildCanonEpisodeDto({
      id: "ep1",
      chapter_number: 4,
      entity_id: "char:1",
      narrative_stage: "climax",
      reference_time: 10,
      summary: "决战",
      digest: "d1",
      beat_hits: [{ beat_type: "climax", intensity: 0.9, position_ratio: 0.8, arc_id: "arc1", closure_state: "closed" }],
      tension_curve: [0.3, Number.NaN, 0.9],
      arc_closure: [{ arc_id: "arc1", state: "closed" }],
      hook_type: "cliffhanger",
      conflict_caliber: "edgerton",
      craft_meta: { pace: "fast" },
      narrative_mode: "snyder_commercial",
      archived: false,
      embedding_model: "m1",
      embedding_version: "v1",
      evidence_span: { chapter_number: 4, paragraph_index: 1, char_start: 0, char_end: 8 },
    })

    expect(ep.tension_curve).toEqual([0.3, 0.9])
    expect(ep.narrative_mode).toBe("snyder_commercial")
    expect(ep.conflict_caliber).toBe("edgerton")
    expect(ep.embedding_model).toBe("m1")
    expect(ep.evidence_span?.chapter_number).toBe(4)

    expect(() => buildCanonSupersedeRequestDto(null as never)).toThrow("supersede request must be an object")
    expect(() => buildCanonSupersedeRequestDto({ cap_chapter: Number.NaN, old_edge_ids: [], new_edges: [] } as never)).toThrow("supersede.cap_chapter must be a finite number")
    expect(() => buildCanonSupersedeRequestDto({ cap_chapter: 5, old_edge_ids: "bad" as never, new_edges: [] })).toThrow("supersede.old_edge_ids must be an array")
    expect(() => buildCanonSupersedeRequestDto({ cap_chapter: 5, old_edge_ids: [], new_edges: "bad" as never })).toThrow("supersede.new_edges must be an array")

    const sup = buildCanonSupersedeRequestDto({
      old_edge_ids: ["e0", 123 as never],
      cap_chapter: 5,
      new_edges: [{ id: "e1", source_id: "s", target_id: "t", predicate: "knows" }],
      caused_by: "ch5",
    })
    expect(sup.old_edge_ids).toEqual(["e0"])
    expect(sup.caused_by).toBe("ch5")
  })
})

describe("canon-dual-write-store — resolvePriorEdgesForSupersede & canonStoreWriter", () => {
  it("resolvePriorEdgesForSupersede handles empty candidates, query success, and query error fallback", async () => {
    expect(await resolvePriorEdgesForSupersede("/proj", [])).toEqual([])
    expect(await resolvePriorEdgesForSupersede("/proj", [{ source_id: " ", predicate: "p" }])).toEqual([])

    mockedStoreFns.canonQuery.mockResolvedValueOnce({
      edges: [
        { id: "old1", source_id: "s", target_id: "t", predicate: "p", edge_kind: "world_fact" },
      ],
      max_revision: 3,
    })
    const ok = await resolvePriorEdgesForSupersede("/proj", [{ source_id: "s", predicate: "p" }])
    expect(ok).toHaveLength(1)

    mockedStoreFns.canonQuery.mockRejectedValueOnce(new Error("db fail"))
    const err = await resolvePriorEdgesForSupersede("/proj", [{ source_id: "s", predicate: "p" }])
    expect(err).toEqual([])
  })

  it("canonStoreWriter executes episode, entities, supersede_by_digest, supersede pre-write gates, and unknown fallback", async () => {
    const write = (payload: Parameters<typeof canonStoreWriter>[1]) => canonStoreWriter("/proj", payload)

    // episode ok & error
    mockedStoreFns.canonIngestEpisode.mockResolvedValueOnce({ inserted: true, max_revision: 2 })
    expect(await write({ kind: "episode", episode: { id: "ep1", chapter_number: 1, entity_id: "a" } })).toEqual({ ok: true, revision: 2 })
    mockedStoreFns.canonIngestEpisode.mockRejectedValueOnce(new Error("ep err"))
    expect((await write({ kind: "episode", episode: { id: "ep1", chapter_number: 1, entity_id: "a" } })).ok).toBe(false)

    // entities ok (with and without maxRevision) & error
    mockedStoreFns.canonUpsertEntities.mockResolvedValueOnce({ upserted: 1, max_revision: 5 })
    expect(
      await write({
        kind: "entities",
        entities: [{ id: "c:1", type: "character", canonical_name: "甲", first_seen_chapter: 1 }],
      }),
    ).toEqual({ ok: true, revision: 5 })
    mockedStoreFns.canonUpsertEntities.mockResolvedValueOnce({ upserted: 1 })
    expect(
      await write({
        kind: "entities",
        entities: [{ id: "c:1", type: "character", canonical_name: "甲", first_seen_chapter: 1 }],
      }),
    ).toEqual({ ok: true })
    mockedStoreFns.canonUpsertEntities.mockRejectedValueOnce(new Error("ent err"))
    expect(
      (
        await write({
          kind: "entities",
          entities: [{ id: "c:1", type: "character", canonical_name: "甲", first_seen_chapter: 1 }],
        })
      ).ok,
    ).toBe(false)

    // supersede_by_digest: empty edges idempotent skip vs matching edges vs query error
    mockedStoreFns.canonQuery.mockResolvedValueOnce({ edges: [], max_revision: 6 })
    const noDig = await write({
      kind: "supersede_by_digest",
      request: { oldDigest: " ", capChapter: 3, newDigest: "nd", causedBy: "reason" },
    })
    expect(noDig).toEqual({ ok: true })

    mockedStoreFns.canonQuery.mockResolvedValueOnce({
      edges: [{ id: "prior-1", source_id: "s", target_id: "t", predicate: "p", edge_kind: "world_fact" }],
      max_revision: 7,
    })
    mockedStoreFns.canonSupersedeEdges.mockResolvedValueOnce({ result: { capped: 1, inserted: 0 }, max_revision: 8 })
    const withDig = await write({
      kind: "supersede_by_digest",
      request: { oldDigest: "old-dig", capChapter: 3, newDigest: "nd", knownBy: ["a"], revealedAt: 3 },
    })
    expect(withDig).toEqual({ ok: true, revision: 8 })

    mockedStoreFns.canonQuery.mockRejectedValueOnce(new Error("q fail"))
    const digQueryErr = await write({
      kind: "supersede_by_digest",
      request: { oldDigest: "d2", capChapter: 4, newDigest: "nd2" },
    })
    expect(digQueryErr).toEqual({ ok: false, error: "q fail" })

    // supersede: mode="block" + canonQuery fail-closed rethrows into { ok: false, error }
    mockedStoreFns.getWikiStorePort.mockReturnValue({
      getState: () => ({ novelConfig: { preWriteGateMode: "block" } }),
    })
    mockedStoreFns.canonQuery.mockRejectedValueOnce(new Error("query down"))
    const blockFailClosed = await write({
      kind: "supersede",
      request: {
        old_edge_ids: [],
        cap_chapter: 5,
        new_edges: [{ id: "n1", source_id: "s", target_id: "t", predicate: "rel" }],
      },
    })
    expect(blockFailClosed).toEqual({ ok: false, error: "query down" })

    // supersede: BLOCK in block mode -> blocks without calling canonSupersedeEdges
    mockedStoreFns.canonQuery.mockResolvedValueOnce({
      edges: [{ id: "ex1", source_id: "s", target_id: "t2", predicate: "rel", edge_kind: "world_fact", valid_at: 1 }],
      max_revision: 10,
    })
    const blockHit = await write({
      kind: "supersede",
      request: {
        old_edge_ids: [],
        cap_chapter: 5,
        new_edges: [{ id: "n1", source_id: "s", target_id: "t", predicate: "rel", valid_at: 2 }],
      },
    })
    expect(blockHit.ok).toBe(false)
    expect(blockHit.gate).toBe("pre_write_block")

    // supersede: BLOCK downgraded in warn mode -> logs conflict & continues
    mockedStoreFns.getWikiStorePort.mockReturnValue({
      getState: () => ({ novelConfig: { preWriteGateMode: "warn" } }),
    })
    mockedStoreFns.canonQuery.mockResolvedValueOnce({
      edges: [{ id: "ex1", source_id: "s", target_id: "t2", predicate: "rel", edge_kind: "world_fact", valid_at: 1 }],
      max_revision: 11,
    })
    mockedStoreFns.canonSupersedeEdges.mockResolvedValueOnce({ result: { capped: 0, inserted: 1 }, max_revision: 12 })
    const warnHit = await write({
      kind: "supersede",
      request: {
        old_edge_ids: [],
        cap_chapter: 5,
        new_edges: [{ id: "n1", source_id: "s", target_id: "t", predicate: "rel", valid_at: 2 }],
      },
    })
    expect(warnHit).toEqual({ ok: true, revision: 12, gate: "pre_write_warn" })
    expect(mockedStoreFns.appendFoldConflictLog).toHaveBeenCalled()

    // supersede: all duplicate edges + empty old_edge_ids -> idempotent skip
    mockedStoreFns.canonSupersedeEdges.mockClear()
    mockedStoreFns.canonQuery.mockResolvedValueOnce({
      edges: [{ id: "ex_dup", source_id: "s", target_id: "t", predicate: "rel", edge_kind: "world_fact", digest: "same_dig", valid_at: 1 }],
      max_revision: 13,
    })
    const allDup = await write({
      kind: "supersede",
      request: {
        old_edge_ids: [],
        cap_chapter: 5,
        new_edges: [{ id: "n_dup", source_id: "s", target_id: "t", predicate: "rel", digest: "same_dig", valid_at: 1 }],
      },
    })
    expect(allDup).toEqual({ ok: true, gate: "pre_write_duplicate" })
    expect(mockedStoreFns.canonSupersedeEdges).not.toHaveBeenCalled()

    // supersede: partial duplicate (1 duplicate filtered, 1 novel written)
    mockedStoreFns.canonQuery.mockResolvedValueOnce({
      edges: [{ id: "ex_dup", source_id: "s", target_id: "t", predicate: "rel", edge_kind: "world_fact", digest: "same_dig", valid_at: 1 }],
      max_revision: 14,
    })
    mockedStoreFns.canonSupersedeEdges.mockResolvedValueOnce({ result: { capped: 0, inserted: 1 }, max_revision: 15 })
    const partialDup = await write({
      kind: "supersede",
      request: {
        old_edge_ids: [],
        cap_chapter: 5,
        new_edges: [
          { id: "n_dup", source_id: "s", target_id: "t", predicate: "rel", digest: "same_dig", valid_at: 1 },
          { id: "n_new", source_id: "s2", target_id: "t2", predicate: "rel2", digest: "new_dig", valid_at: 2 },
        ],
      },
    })
    expect(partialDup).toEqual({ ok: true, revision: 15, gate: "pre_write_duplicate" })

    // Unknown payload kind fallback (valid legacy request vs invalid request)
    mockedStoreFns.canonSupersedeEdges.mockResolvedValueOnce({ result: { capped: 0, inserted: 0 }, max_revision: 16 })
    const legacyOk = await write({
      kind: "legacy",
      request: { old_edge_ids: [], cap_chapter: 1, new_edges: [] },
    } as never)
    expect(legacyOk).toEqual({ ok: true, revision: 16 })

    const unknownMissingReq = await write({ kind: "unknown_payload" } as never)
    expect(unknownMissingReq.ok).toBe(false)
    expect(unknownMissingReq.error).toContain("must be an object")
  })
})
