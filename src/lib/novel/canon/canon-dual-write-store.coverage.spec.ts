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

vi.mock("../host-port", () => ({
  getWikiStorePort: mockedStoreFns.getWikiStorePort,
}))

vi.mock("../memory/promotion-bridge", () => ({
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

  it("resolvePreWriteGateMode returns block, warn, and fail-closed block on throw", () => {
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
    expect(resolvePreWriteGateMode()).toBe("block")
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
    await expect(
      resolvePriorEdgesForSupersede("/proj", [{ source_id: "s", predicate: "p" }]),
    ).rejects.toThrow("db fail")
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

describe("canon-dual-write-store — w30 complementary coverage", () => {
  it("buildCanonEntitiesFromSnapshot 覆盖缺省 characters 与 details 字段为非字符串/undefined", () => {
    const entities = buildCanonEntitiesFromSnapshot({
      chapterNumber: 2,
      locations: ["老街"],
      locationDetails: {
        老街: {
          region: undefined,
          type: undefined,
          controller: undefined,
          hiddenInfo: undefined,
        } as unknown as NonNullable<Parameters<typeof buildCanonEntitiesFromSnapshot>[0]["locationDetails"]>[string],
      },
      organizations: ["青云社"],
      organizationDetails: {
        青云社: {} as unknown as NonNullable<Parameters<typeof buildCanonEntitiesFromSnapshot>[0]["organizationDetails"]>[string],
      },
      items: ["铜镜"],
      itemDetails: {
        铜镜: {} as unknown as NonNullable<Parameters<typeof buildCanonEntitiesFromSnapshot>[0]["itemDetails"]>[string],
      },
    })
    expect(entities.map((e) => e.id)).toEqual(["location:老街", "faction:青云社", "item:铜镜"])
    expect(entities[0]?.significant_details).toBeUndefined()
  })

  it("resolvePriorEdgesForSupersede 与 canonStoreWriter 覆盖 edges 缺省、valid_at 缺省、capChapter 虚拟封顶与 WARN subject 回退", async () => {
    const write = (payload: Parameters<typeof canonStoreWriter>[1]) => canonStoreWriter("/proj", payload)

    // resolvePriorEdgesForSupersede: res.edges 非数组 -> []
    mockedStoreFns.canonQuery.mockResolvedValueOnce({})
    expect(await resolvePriorEdgesForSupersede("/proj", [{ source_id: "s", predicate: "p" }])).toEqual([])

    // supersede_by_digest: queryRes.edges 缺省 -> 幂等跳过
    mockedStoreFns.canonQuery.mockResolvedValueOnce({})
    expect(
      await write({
        kind: "supersede_by_digest",
        request: { oldDigest: "d-empty", capChapter: 3, newDigest: "nd" },
      }),
    ).toEqual({ ok: true })

    // supersede: new_edges / old_edge_ids 缺省回退 []（随后校验抛错 -> ok: false）
    const missingNewEdges = await write({
      kind: "supersede",
      request: { cap_chapter: 5, old_edge_ids: [] } as unknown as Extract<
        Parameters<typeof canonStoreWriter>[1],
        { kind: "supersede" }
      >["request"],
    })
    expect(missingNewEdges.ok).toBe(false)

    const missingOldEdges = await write({
      kind: "supersede",
      request: { cap_chapter: 5, new_edges: [] } as unknown as Extract<
        Parameters<typeof canonStoreWriter>[1],
        { kind: "supersede" }
      >["request"],
    })
    expect(missingOldEdges.ok).toBe(false)

    // queryCandidateEdgesForPreWrite: res.edges 缺省
    mockedStoreFns.canonQuery.mockResolvedValueOnce({})
    mockedStoreFns.canonSupersedeEdges.mockResolvedValueOnce({ result: { capped: 0, inserted: 1 }, max_revision: 21 })
    const noEdgesRes = await write({
      kind: "supersede",
      request: {
        old_edge_ids: [],
        cap_chapter: 4,
        new_edges: [{ id: "e-no-prior", source_id: "s", target_id: "t", predicate: "p", valid_at: 4 }],
      },
    })
    expect(noEdgesRes).toEqual({ ok: true, revision: 21 })

    // old_edge_ids 含既有边且 existing.invalid_at != null -> Math.min(invalidAt, capChapter)，且 valid_at 缺省 -> null
    mockedStoreFns.canonQuery.mockResolvedValueOnce({
      edges: [
        { id: "ex-capped", source_id: "s", target_id: "t-old", predicate: "rel", edge_kind: "world_fact", invalid_at: 10 },
      ],
      max_revision: 22,
    })
    mockedStoreFns.canonSupersedeEdges.mockResolvedValueOnce({ result: { capped: 1, inserted: 1 }, max_revision: 23 })
    const cappedRes = await write({
      kind: "supersede",
      request: {
        old_edge_ids: ["ex-capped"],
        cap_chapter: 5,
        new_edges: [{ id: "n-after", source_id: "s", target_id: "t-new", predicate: "rel", valid_at: 6 }],
      },
    })
    expect(cappedRes).toEqual({ ok: true, revision: 23, gate: "pre_write_warn" })

    // WARN 且 cap_chapter 缺省（capChapter=undefined + chapter="?"），批内含 duplicate("dup-edge") + 空 id 冲突边("")
    // -> filteredNewEdges.map(id).join(",") === ""，subject 回退 newEdges.map(id).join(",") === "dup-edge,"
    mockedStoreFns.appendFoldConflictLog.mockClear()
    mockedStoreFns.canonQuery.mockResolvedValueOnce({
      edges: [
        { id: "ex-dup", source_id: "s", target_id: "t1", predicate: "rel", edge_kind: "world_fact", digest: "same", valid_at: 1 },
        { id: "ex-conf", source_id: "s", target_id: "t2", predicate: "rel", edge_kind: "world_fact", digest: "diff", valid_at: 1 },
      ],
      max_revision: 24,
    })
    const warnDupRes = await write({
      kind: "supersede",
      request: {
        old_edge_ids: [],
        new_edges: [
          { id: "dup-edge", source_id: "s", target_id: "t1", predicate: "rel", digest: "same", valid_at: 2 },
          { id: "", source_id: "s", target_id: "t3", predicate: "rel", digest: "other", valid_at: 2 },
        ],
      } as unknown as Extract<Parameters<typeof canonStoreWriter>[1], { kind: "supersede" }>["request"],
    })
    expect(warnDupRes.ok).toBe(false)
    expect(mockedStoreFns.appendFoldConflictLog).toHaveBeenCalledWith(
      "/proj",
      expect.objectContaining({ chapter: "?", subject: "dup-edge," }),
    )

    // WARN 且唯一新边 id 为 "" -> filteredNewEdges 与 newEdges 拼接均为空串，subject 回退 "supersede"
    mockedStoreFns.appendFoldConflictLog.mockClear()
    mockedStoreFns.canonQuery.mockResolvedValueOnce({
      edges: [
        { id: "ex-conf", source_id: "s", target_id: "t2", predicate: "rel", edge_kind: "world_fact", digest: "diff", valid_at: 1 },
      ],
      max_revision: 25,
    })
    const warnBlankIdRes = await write({
      kind: "supersede",
      request: {
        old_edge_ids: [],
        cap_chapter: 6,
        new_edges: [{ id: "", source_id: "s", target_id: "t3", predicate: "rel", digest: "other", valid_at: 2 }],
      },
    })
    expect(warnBlankIdRes.ok).toBe(false)
    expect(mockedStoreFns.appendFoldConflictLog).toHaveBeenCalledWith(
      "/proj",
      expect.objectContaining({ chapter: "6", subject: "supersede" }),
    )
  })

  it("buildCanonEntitiesFromSnapshot 与 canonStoreWriter 补充覆盖 location/org/item 缺省与原始键详情、edge_kind 过滤、warn 读错降级与未封顶旧边", async () => {
    // 1) 无 details -> significant_details 回退 []；原始带空白键 -> fallback snapshot.*Details[raw]
    const entities = buildCanonEntitiesFromSnapshot({
      chapterNumber: 3,
      locations: [" 青云山 ", " 落霞谷 "],
      locationDetails: { " 落霞谷 ": { region: "南域" } },
      organizations: [" 天剑宗 ", " 血煞阁 "],
      organizationDetails: { " 血煞阁 ": { leader: "厉老魔" } },
      items: [" 玄铁剑 ", " 青玉佩 "],
      itemDetails: { " 青玉佩 ": { holder: "林澈" } },
    })
    expect(entities.find((e) => e.canonical_name === "青云山")?.significant_details).toBeUndefined()
    expect(entities.find((e) => e.canonical_name === "落霞谷")?.significant_details).toEqual(["南域"])
    expect(entities.find((e) => e.canonical_name === "天剑宗")?.significant_details).toBeUndefined()
    expect(entities.find((e) => e.canonical_name === "血煞阁")?.significant_details).toEqual(["厉老魔"])
    expect(entities.find((e) => e.canonical_name === "玄铁剑")?.significant_details).toBeUndefined()
    expect(entities.find((e) => e.canonical_name === "青玉佩")?.significant_details).toEqual(["林澈"])

    // 2) 全量合法 edge_kind 过滤 + 未在 old_edge_ids 的现存边保留 + invalid_at 为 null 虚拟封顶 + new_edge 缺省 valid_at
    mockedStoreFns.canonQuery.mockResolvedValueOnce({
      edges: [
        { id: "ex-untouched", source_id: "other", target_id: "t0", predicate: "rel", edge_kind: "world_fact", valid_at: 1 },
        { id: "ex-open", source_id: "s1", target_id: "t-old", predicate: "rel", edge_kind: "world_fact", valid_at: 1, invalid_at: null },
      ],
      max_revision: 30,
    })
    mockedStoreFns.canonSupersedeEdges.mockResolvedValueOnce({ result: { capped: 1, inserted: 1 }, max_revision: 31 })
    const ekRes = await canonStoreWriter("/proj", {
      kind: "supersede",
      request: {
        old_edge_ids: ["ex-open"],
        cap_chapter: 5,
        new_edges: [
          { id: "ek1", source_id: "s1", target_id: "t-new", predicate: "rel", edge_kind: "world_fact" },
        ],
      },
    })
    expect(ekRes.ok).toBe(true)
    expect(mockedStoreFns.canonQuery).toHaveBeenLastCalledWith("/proj", {
      archived: false,
      entity_ids: ["s1"],
      predicates: ["rel"],
      edge_kinds: ["world_fact"],
    })

    // 3) source_id/predicate 为空 + 非法 edge_kind 字符串 + warn 模式下 canonQuery 抛错降级空数组
    mockedStoreFns.canonQuery.mockRejectedValueOnce(new Error("transient read err"))
    const blankFilterRes = await canonStoreWriter("/proj", {
      kind: "supersede",
      request: {
        old_edge_ids: [],
        cap_chapter: 5,
        new_edges: [
          {
            id: "blank-sp",
            source_id: "",
            target_id: "t1",
            predicate: "",
            edge_kind: "not_a_kind" as unknown as "world_fact",
          },
        ],
      },
    })
    expect(blankFilterRes.ok).toBe(false)
    expect(mockedStoreFns.canonQuery).toHaveBeenLastCalledWith("/proj", { archived: false })
  })
})
