// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"

const memFs = new Map<string, string>()

function norm(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "")
}

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    readFile: vi.fn(async (path: string) => {
      const key = norm(path)
      const val = memFs.get(key)
      if (val === undefined) throw new Error(`ENOENT: no such file: ${key}`)
      return val
    }),
    writeFile: vi.fn(async (path: string, content: string) => {
      memFs.set(norm(path), content)
    }),
    writeFileAtomic: vi.fn(async (path: string, content: string) => {
      memFs.set(norm(path), content)
    }),
    writeFilesAtomic: vi.fn(async (entries: Array<[string, string]>) => {
      for (const [p, c] of entries) memFs.set(norm(p), c)
    }),
    createDirectory: vi.fn(async () => undefined),
    fileExists: vi.fn(async (path: string) => memFs.has(norm(path))),
    deleteFile: vi.fn(async (path: string) => {
      const key = norm(path)
      if (!memFs.has(key)) throw new Error(`ENOENT: no such file: ${key}`)
      memFs.delete(key)
    }),
    listDirectory: vi.fn(async (dir: string) => {
      const prefix = `${norm(dir)}/`
      const names = new Set<string>()
      for (const key of memFs.keys()) {
        if (!key.startsWith(prefix)) continue
        const rest = key.slice(prefix.length)
        if (!rest.includes("/")) names.add(rest)
      }
      if (names.size === 0) throw new Error(`ENOENT: directory not found: ${norm(dir)}`)
      return [...names].sort().map((name) => ({ name, path: `${prefix}${name}`, is_dir: false }))
    }),
    getFileSize: vi.fn(async (path: string) => {
      const key = norm(path)
      const val = memFs.get(key)
      if (val === undefined) throw new Error(`ENOENT: no such file: ${key}`)
      return new TextEncoder().encode(val).length
    }),
    copyFile: vi.fn(async (src: string, dst: string) => {
      const val = memFs.get(norm(src))
      if (val === undefined) throw new Error(`ENOENT: ${src}`)
      memFs.set(norm(dst), val)
    }),
    readFileAsBase64: vi.fn(async (path: string) => {
      const val = memFs.get(norm(path))
      if (val === undefined) throw new Error(`ENOENT: ${path}`)
      return { base64: Buffer.from(val, "utf8").toString("base64") }
    }),
  }
})

vi.mock("../context/context-engine", () => ({
  clearTemporalFactsCache: vi.fn(),
}))

vi.mock("../chapter/chapter-ingest-entity-validation", () => ({
  linkSnapshotEntities: vi.fn(async () => []),
  validateEntityReferences: vi.fn(async () => []),
  validateCanonConflicts: vi.fn(async () => []),
}))

vi.mock("../kernel/truth-authority-adapter", () => ({
  runTruthAuthorityCheck: vi.fn(() => []),
}))

vi.mock("../context/wiki-fts-native", () => ({
  upsertChunkKgRefsNative: vi.fn(async () => undefined),
}))

import { canonicalizeForHash } from "../projection-store"
import {
  appendMeetingEdge,
  compactEncounterMatrixFile,
  createEmptyEncounterMatrixStore,
  decodeEncounterMatrixCompact,
  encodeEncounterMatrixCompact,
  foldMeetingEdges,
  loadEncounterMatrix,
  migrateEncounterMatrixV1ToV2,
  type EncounterMatrixStore,
} from "../character/encounter-matrix"
import {
  compactCharacterStateSnapshots,
  loadCharacterStates,
  type CharacterState,
  type CharacterStateStore,
} from "../character/character-state"
import {
  compactCharacterChapterSnapshots,
  recordCharacterStateChapterSnapshot,
} from "../character/character-state-slice"
import {
  addFact,
  emptyFactsFile,
  loadFactsFile,
  removeChapterFacts,
  saveFactsFile,
  summarizeFactsStore,
  supersedeFact,
} from "../canon/facts-store"
import {
  enrichCanonEntitiesWithEmbeddingsDetailed,
} from "../canon/canon-entity-embedding"
import type { CanonEntityUpsertDto } from "../canon/canon-wire-types"
import { shadowWriteCanon, type CanonDualWriteDeps, type CanonDualWriteOp } from "../canon/canon-dual-write"
import { commitIngestSnapshot } from "../chapter/chapter-ingest-commit"
import { pruneChapterIngestOutputs } from "../chapter/chapter-ingest-snapshot-io"
import {
  compactProjectionStatusLedger,
  emptyLedger,
  loadProjectionStatusLedger,
  recordProjectionStatus,
  saveProjectionStatusLedger,
} from "../projection-status-ledger"
import {
  bindChapterSourceReceipt,
  buildChapterSourceRefsFromSnapshot,
  compactSourceTaintLedger,
  createEmptySourceTaintLedger,
  isChapterSourceTainted,
  loadSourceTaintLedger,
  recordIngestSourceReceipt,
  type SourceTaintLedger,
} from "../memory/source-taint-tracker"
import {
  compactPromotionRecords,
  type PromotionRecord,
  type PromotionStore,
} from "../memory/promotion-bridge"
import { buildCanonIndexReconciliation } from "../control-plane/status-dashboard-extras"
import type { ChapterSnapshot } from "../chapter/chapter-ingest"

const PROJECT_PATH = "E:/NovelWave1B"

function makeSnapshot(chapterNumber: number, overrides: Partial<ChapterSnapshot> = {}): ChapterSnapshot {
  return {
    chapterId: `chapter-${chapterNumber}`,
    chapterNumber,
    summary: `第${chapterNumber}章长篇摘要内容：主角林澈在青云山经历重大事件并获得关键线索。`,
    characters: ["林澈", "苏晚"],
    locations: ["青云山"],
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

beforeEach(() => {
  memFs.clear()
})

// ============================================================================
// Issue #91: encounter-matrix.json v1→v2 迁移与团退化修复
// ============================================================================

describe("Issue #91 — encounter-matrix compact v2 + edgeOverrides + migration", () => {
  it("stores standard clique with sparse context/revisedAt/witnessedBy/swapped overrides without exploding customEdges", () => {
    const snap = makeSnapshot(7, { characters: ["甲", "乙", "丙", "丁", "戊"] })
    let store = createEmptyEncounterMatrixStore()
    for (const edge of foldMeetingEdges(snap)) {
      store = appendMeetingEdge(store, edge, { now: "2026-12-01T00:00:00Z" })
    }
    // 修订两条边：一条带 context + revisedAt，一条翻转 (b, a) 并改 witnessedBy
    store = appendMeetingEdge(
      store,
      { a: "甲", b: "乙", chapter: 7, context: "密室密谈", witnessedBy: ["丙", "丁", "戊"] },
      { now: "2026-12-02T00:00:00Z" },
    )
    store = appendMeetingEdge(
      store,
      { a: "戊", b: "丙", chapter: 7, context: "比武过招", witnessedBy: ["甲"] },
      { now: "2026-12-03T00:00:00Z" },
    )

    const encoded = encodeEncounterMatrixCompact(store) as {
      formatVersion: number
      chapterScenes: Array<{ chapter: number; participants: string[] }>
      edgeOverrides?: Array<{ chapter: number; a: string; b: string }>
      customEdges: unknown[]
    }

    expect(encoded.formatVersion).toBe(2)
    expect(encoded.chapterScenes).toEqual([{ chapter: 7, participants: ["甲", "乙", "丙", "丁", "戊"] }])
    expect(encoded.customEdges).toEqual([])
    expect(encoded.edgeOverrides).toHaveLength(2)

    const decoded = decodeEncounterMatrixCompact(encoded as Record<string, unknown>)
    expect(decoded.edges).toEqual(store.edges)
    expect(JSON.stringify(canonicalizeForHash(decoded))).toBe(JSON.stringify(canonicalizeForHash(store)))
  })

  it("idempotently migrates legacy v1 and bloated v2 encounter-matrix.json to compact v2", async () => {
    const snap = makeSnapshot(3, { characters: ["林澈", "苏晚", "周守业", "赵无极"] })
    const v1Store: EncounterMatrixStore = {
      edges: foldMeetingEdges(snap),
      lastUpdated: "2026-12-01T00:00:00Z",
    }
    const matrixPath = `${PROJECT_PATH}/.novel/encounter-matrix.json`
    memFs.set(matrixPath, JSON.stringify(v1Store, null, 2))

    const first = await migrateEncounterMatrixV1ToV2(PROJECT_PATH)
    expect(first.migrated).toBe(true)
    expect(first.previousFormatVersion).toBe(1)
    expect(first.sceneCount).toBe(1)
    expect(first.customEdgeCount).toBe(0)
    expect(first.bytesAfter).toBeLessThan(first.bytesBefore)

    // 幂等二次运行：零重写
    const second = await compactEncounterMatrixFile(PROJECT_PATH)
    expect(second.migrated).toBe(false)
    expect(second.previousFormatVersion).toBe(2)

    const reloaded = await loadEncounterMatrix(PROJECT_PATH)
    expect(reloaded.edges).toEqual(v1Store.edges)
  })

  it("450-chapter stress test stays well under 150 KB even with per-chapter revisions and contexts", () => {
    let store = createEmptyEncounterMatrixStore()
    for (let ch = 1; ch <= 450; ch++) {
      const cast = [
        "林澈",
        "苏晚",
        "周守业",
        `长老${(ch % 12) + 1}`,
        `弟子${(ch % 20) + 1}`,
        `客卿${(ch % 10) + 1}`,
        `掌门${(ch % 5) + 1}`,
        `护法${(ch % 8) + 1}`,
      ]
      const edges = foldMeetingEdges(makeSnapshot(ch, { characters: cast }))
      // 每章 2 条边带 revisedAt/context 覆写（模拟修订场景）
      edges[0] = { ...edges[0]!, context: `第${ch}章议事`, revisedAt: "2026-12-10T00:00:00Z" }
      edges[1] = { ...edges[1]!, revisedAt: "2026-12-11T00:00:00Z" }
      store.edges.push(...edges)
    }
    store.lastUpdated = "2026-12-12T00:00:00Z"

    const encoded = encodeEncounterMatrixCompact(store) as {
      chapterScenes: unknown[]
      edgeOverrides?: unknown[]
      customEdges: unknown[]
    }
    const serialized = JSON.stringify(encoded)
    const byteSize = new TextEncoder().encode(serialized).length

    expect(store.edges.length).toBe(450 * 28) // 12,600 edges
    expect(encoded.chapterScenes).toHaveLength(450)
    expect(encoded.customEdges).toHaveLength(0)
    expect(encoded.edgeOverrides).toHaveLength(900)
    expect(byteSize).toBeLessThan(150 * 1024)

    const decoded = decodeEncounterMatrixCompact(JSON.parse(serialized))
    expect(decoded.edges).toHaveLength(12_600)
    expect(decoded.edges[0]).toEqual(store.edges[0])
    expect(decoded.edges[12_599]).toEqual(store.edges[12_599])
  })
})

// ============================================================================
// Issue #93: facts.json supersession + honest indexMode + reconciliation
// ============================================================================

describe("Issue #93 — facts supersession, honest indexMode, and reconciliation", () => {
  it("supersedeFact sets invalid_at + supersededBy and removeChapterFacts restores both cleanly", () => {
    let state = emptyFactsFile()
    state = addFact(state, {
      subject: "周守业",
      predicate: "官职",
      object: "知府",
      valid_at: 1,
      source: "chapter-ingest newCanonFacts",
    })
    state = supersedeFact(
      state,
      "fact-1",
      {
        subject: "周守业",
        predicate: "官职",
        object: "巡抚",
        valid_at: 10,
        source: "chapter-ingest newCanonFacts",
      },
      10,
    )
    expect(state.facts[0]?.invalid_at).toBe(10)
    expect(state.facts[0]?.supersededBy).toBe("fact-2")
    expect(state.facts[1]?.supersedes).toEqual(["fact-1"])
    expect(summarizeFactsStore(state)).toEqual({ total: 2, active: 1, superseded: 1, expired: 0 })

    const restored = removeChapterFacts(state, 10)
    expect(restored.facts).toHaveLength(1)
    expect(restored.facts[0]?.invalid_at).toBeUndefined()
    expect(restored.facts[0]?.supersededBy).toBeUndefined()
  })

  it("commitIngestSnapshot supersedes prior structured and legacy facts with accurate superseded count", async () => {
    let seeded = emptyFactsFile()
    // 既有结构化事实
    seeded = addFact(seeded, {
      subject: "周守业",
      predicate: "官职",
      object: "知府",
      valid_at: 2,
      source: "chapter-ingest newCanonFacts",
    })
    // 既有遗留 predicate="状态" 事实
    seeded = addFact(seeded, {
      subject: "林澈",
      predicate: "状态",
      object: "林澈：位于：青云山",
      valid_at: 3,
      source: "chapter-ingest newCanonFacts",
    })
    memFs.set(`${PROJECT_PATH}/.novel/facts.json`, saveFactsFile(seeded))

    const snap = makeSnapshot(8, {
      newCanonFacts: ["周守业：官职：巡抚", "林澈：位于：黑塔", "城门夜禁"],
    })
    const res = await commitIngestSnapshot({
      pp: PROJECT_PATH,
      snapshot: snap,
      fm: { title: "第八章" },
      runCanonDualWriteHook: vi.fn(async () => ({ status: "skipped" as const, reason: "no_deps" as const })),
    })
    expect(res.status).toBe("committed")
    if (res.status !== "committed") throw new Error("expected committed")
    expect(res.factsStoreFailed).toBe(false)
    expect(res.factsSupersededCount).toBe(2)

    const updated = loadFactsFile(memFs.get(`${PROJECT_PATH}/.novel/facts.json`)!)
    const summary = summarizeFactsStore(updated)
    expect(summary.superseded).toBe(2)
    expect(summary.active).toBe(3)
    expect(updated.facts[0]?.invalid_at).toBe(8)
    expect(updated.facts[0]?.supersededBy).toBe("fact-3")
    expect(updated.facts[1]?.invalid_at).toBe(8)
    expect(updated.facts[1]?.supersededBy).toBe("fact-4")
  })

  it("enrichCanonEntitiesWithEmbeddingsDetailed reports honest indexMode for disabled/offline/failed/vector", async () => {
    const sampleEntities: CanonEntityUpsertDto[] = [
      { id: "e1", canonical_name: "林澈", type: "character", first_seen_chapter: 1, significant_details: ["青云宗弟子"] },
      { id: "e2", canonical_name: "霜刃", type: "item", first_seen_chapter: 1, significant_details: ["灵剑"] },
    ]

    const skipped = await enrichCanonEntitiesWithEmbeddingsDetailed([])
    expect(skipped.indexMode).toBe("skipped")

    const disabled = await enrichCanonEntitiesWithEmbeddingsDetailed(sampleEntities, {
      embeddingConfig: { enabled: false, endpoint: "", model: "", apiKey: "" },
    })
    expect(disabled.indexMode).toBe("fts_only")
    expect(disabled.reason).toBe("embedding_disabled")

    const offline = await enrichCanonEntitiesWithEmbeddingsDetailed(sampleEntities, {
      embeddingConfig: { enabled: true, endpoint: "http://localhost:11434", model: "bge-m3", apiKey: "" },
      offlineMode: true,
    })
    expect(offline.indexMode).toBe("fts_only")
    expect(offline.reason).toBe("offline_mode")

    const failed = await enrichCanonEntitiesWithEmbeddingsDetailed(sampleEntities, {
      embeddingConfig: { enabled: true, endpoint: "http://localhost:11434", model: "bge-m3", apiKey: "" },
      fetcher: vi.fn(async () => {
        throw new Error("network down")
      }),
    })
    expect(failed.indexMode).toBe("fts_only")
    expect(failed.reason).toBe("embedding_failed")

    const ok = await enrichCanonEntitiesWithEmbeddingsDetailed(sampleEntities, {
      embeddingConfig: { enabled: true, endpoint: "http://localhost:11434", model: "bge-m3", apiKey: "" },
      fetcher: vi.fn(async () => [0.1, 0.2, 0.3]),
    })
    expect(ok.indexMode).toBe("vector")
    expect(ok.embeddedCount).toBe(2)
  })

  it("shadowWriteCanon records honest indexMode in report and promotions.json instead of faking vector success", async () => {
    const deps: CanonDualWriteDeps = {
      writeLegacy: vi.fn(async () => ({ ok: true })),
      writeCanon: vi.fn(async () => ({ ok: true })),
      queueRead: vi.fn(async () => ""),
      queueWrite: vi.fn(async () => undefined),
    }
    const ops: CanonDualWriteOp[] = [
      {
        digest: "abcdef0123456789",
        legacyPayload: { chapter: 4 },
        canonPayload: {
          kind: "episode",
          episode: {
            id: "ep-ch4-1",
            entity_id: "chapter-4",
            chapter_number: 4,
            summary: "第四章",
          },
        },
      },
    ]

    const report = await shadowWriteCanon(deps, PROJECT_PATH, ops, Date.now(), "canon-dual-write", 1, {
      embeddingConfig: { enabled: false, endpoint: "", model: "", apiKey: "" },
    })
    expect(report.indexMode).toBe("fts_only")
    expect(report.indexModeReason).toBe("embedding_disabled")

    const rawPromotions = memFs.get(`${PROJECT_PATH}/.novel/promotions.json`)
    expect(rawPromotions).toBeDefined()
    const parsed = JSON.parse(rawPromotions!) as { records: Record<string, PromotionRecord> }
    const recs = Object.values(parsed.records)
    expect(recs).toHaveLength(1)
    expect(recs[0]?.indexMode).toBe("fts_only")
    expect(recs[0]?.indexModeReason).toBe("embedding_disabled")
  })

  it("buildCanonIndexReconciliation surfaces mismatch warnings when facts > 0 and lancedb == 0, and healthy when aligned", async () => {
    let facts = emptyFactsFile()
    facts = addFact(facts, { subject: "林澈", predicate: "位于", object: "青云山", valid_at: 1, source: "ingest" })
    facts = supersedeFact(
      facts,
      "fact-1",
      { subject: "林澈", predicate: "位于", object: "黑塔", valid_at: 2, source: "ingest" },
      2,
    )
    memFs.set(`${PROJECT_PATH}/.novel/facts.json`, saveFactsFile(facts))

    const mismatch = await buildCanonIndexReconciliation(PROJECT_PATH, {
      probeCanonQuery: async () => ({ total: 0, max_revision: 0 }),
    })
    expect(mismatch.factsCount).toBe(2)
    expect(mismatch.activeFactsCount).toBe(1)
    expect(mismatch.supersededFactsCount).toBe(1)
    expect(mismatch.lancedbIndexedCount).toBe(0)
    expect(mismatch.healthy).toBe(false)
    expect(mismatch.warnings.some((w) => w.includes("LanceDB/Canon 索引条目为 0"))).toBe(true)

    const alignedPromos: PromotionStore = {
      records: {
        "canon-dual-write:ch-2:ep-1:1": {
          channel: "canon-dual-write",
          sourceRef: { chapterId: "ch-2", chapterNumber: 2, revision: 1 },
          targetRef: { entryId: "prom-1" },
          acceptTimestamp: "2026-12-01T00:00:00Z",
          replayKey: "canon-dual-write:ch-2:ep-1:1",
          gatePass: { decisionGates: true, consistencyP0: true, manualFinal: false, evaluatedAt: "2026-12-01T00:00:00Z" },
          finalSnapshot: { chapterId: "ch-2", contentDigestPrefix: "abcd", extractedAt: "2026-12-01T00:00:00Z" },
          trustSource: { adrTrust: "full", license: "MIT" },
          status: "promoted",
          recordedAt: "2026-12-01T00:00:00Z",
          indexMode: "vector",
        },
      },
    }
    memFs.set(`${PROJECT_PATH}/.novel/promotions.json`, JSON.stringify(alignedPromos))

    const healthy = await buildCanonIndexReconciliation(PROJECT_PATH, {
      probeCanonQuery: async () => ({ total: 1, max_revision: 2 }),
    })
    expect(healthy.healthy).toBe(true)
    expect(healthy.indexMode).toBe("vector")
    expect(healthy.warnings).toEqual([])
  })
})

// ============================================================================
// Issue #98: 450-ch .novel/ 5 大热点压缩与向后兼容
// ============================================================================

describe("Issue #98 — 450-ch scaling across all 5 hotspots", () => {
  it("Hotspot 1: pruneChapterIngestOutputs retains latest 6 chapters + failed/pending retry chapters", async () => {
    // 构造 15 章 ingest output，第 2 章在 ledger 中为 failed，第 4 章为 pending
    for (let ch = 1; ch <= 15; ch++) {
      const p = `${PROJECT_PATH}/.novel/chapter-ingest-output/${String(ch).padStart(3, "0")}`
      memFs.set(`${p}.output.json`, "{}")
      memFs.set(`${p}.wiki-patch.json`, "{}")
      memFs.set(`${p}.search-index.json`, "{}")
      memFs.set(`${p}.vector-index.json`, "{}")
    }
    let ledger = emptyLedger()
    ledger = recordProjectionStatus(ledger, 2, "community_summary", "failed", "timeout")
    ledger = recordProjectionStatus(ledger, 4, "vector", "pending")
    ledger = recordProjectionStatus(ledger, 1, "vector", "committed")
    await saveProjectionStatusLedger(PROJECT_PATH, ledger)

    const res = await pruneChapterIngestOutputs(PROJECT_PATH)
    expect(res.prunedChapters).toEqual([1, 3, 5, 6, 7, 8, 9])
    expect(res.skippedProtectedChapters).toEqual([2, 4])
    expect(res.retainedChapters).toEqual([2, 4, 10, 11, 12, 13, 14, 15])
    expect(res.prunedFiles).toHaveLength(28)
    expect(memFs.has(`${PROJECT_PATH}/.novel/chapter-ingest-output/001.output.json`)).toBe(false)
    expect(memFs.has(`${PROJECT_PATH}/.novel/chapter-ingest-output/002.output.json`)).toBe(true)
    expect(memFs.has(`${PROJECT_PATH}/.novel/chapter-ingest-output/004.output.json`)).toBe(true)
    expect(memFs.has(`${PROJECT_PATH}/.novel/chapter-ingest-output/009.output.json`)).toBe(false)
    expect(memFs.has(`${PROJECT_PATH}/.novel/chapter-ingest-output/010.output.json`)).toBe(true)
  })

  it("Hotspot 2: character-state enforces <= 12 snapshots on write and retroactively compacts bloated store", async () => {
    let char: CharacterState = {
      characterName: "林澈",
      currentLocation: "青云山",
      status: "正常",
      equipment: ["木剑"],
      abilities: [],
      relationships: {},
      lastUpdatedChapter: 1,
      lastUpdatedAt: "2026-12-01T00:00:00Z",
    }
    for (let ch = 1; ch <= 30; ch++) {
      const next = { ...char, currentLocation: `地点${ch}`, lastUpdatedChapter: ch }
      char = recordCharacterStateChapterSnapshot(char, next, ch).state
    }
    expect(Object.keys(char.chapterSnapshots ?? {}).length).toBeLessThanOrEqual(12)
    expect(Object.keys(compactCharacterChapterSnapshots(char, 1).chapterSnapshots ?? {})).toHaveLength(1)

    // 模拟历史膨胀文件（每角色 40 个快照 + pretty-print）
    const bloatedSnapshots: NonNullable<CharacterState["chapterSnapshots"]> = {}
    for (let ch = 1; ch <= 40; ch++) {
      bloatedSnapshots[String(ch)] = {
        chapterNumber: ch,
        currentLocation: `城池${ch}`,
        status: `状态${ch}`,
        equipment: [`法器${ch}`],
        abilities: [],
      }
    }
    const bloatedStore: CharacterStateStore = {
      characters: [{ ...char, chapterSnapshots: bloatedSnapshots }],
      lastUpdated: "2026-12-01T00:00:00Z",
    }
    memFs.set(`${PROJECT_PATH}/.novel/character-states.json`, JSON.stringify(bloatedStore, null, 2))

    const compacted = await compactCharacterStateSnapshots(PROJECT_PATH)
    expect(compacted.compacted).toBe(true)
    expect(compacted.charactersCompacted).toBe(1)
    expect(compacted.snapshotsRemoved).toBe(28)
    expect(compacted.bytesAfter).toBeLessThan(compacted.bytesBefore)

    const reloaded = await loadCharacterStates(PROJECT_PATH)
    expect(Object.keys(reloaded.characters[0]?.chapterSnapshots ?? {})).toHaveLength(12)
  })

  it("Hotspot 3: projection-status-ledger writes compact JSON, folds old completed chapters, retains failed/pending & v2/v3 compat", async () => {
    let ledger = emptyLedger()
    for (let ch = 1; ch <= 35; ch++) {
      ledger = recordProjectionStatus(ledger, ch, "vector", "committed")
      ledger = recordProjectionStatus(ledger, ch, "character", "committed")
    }
    // 历史第 5 章存在 failed，第 10 章存在 pending — 必须保留
    ledger = recordProjectionStatus(ledger, 5, "community_summary", "failed", "boom")
    ledger = recordProjectionStatus(ledger, 10, "graph_entity_pages", "pending")
    // 以遗留 pretty-print v3 形态落盘验证向后兼容
    const v3Pretty = JSON.stringify({ ...ledger, schemaVersion: "3" }, null, 2)
    memFs.set(`${PROJECT_PATH}/.novel/projection-status.json`, v3Pretty)

    const loadedV3 = await loadProjectionStatusLedger(PROJECT_PATH)
    expect(Object.keys(loadedV3.chapters)).toHaveLength(35)

    const res = await compactProjectionStatusLedger(PROJECT_PATH)
    expect(res.compacted).toBe(true)
    expect(res.foldedChapters).toBe(13) // 1..15 除 5 和 10 共 13 章
    expect(res.retainedChapters).toBe(22) // 最新 20 章(16..35) + ch5 + ch10
    expect(res.archivedRangeCount).toBe(3) // [1..4], [6..9], [11..15]
    expect(res.bytesAfter).toBeLessThan(res.bytesBefore)

    const savedRaw = memFs.get(`${PROJECT_PATH}/.novel/projection-status.json`)!
    expect(savedRaw.includes("\n  ")).toBe(false)

    const reloaded = await loadProjectionStatusLedger(PROJECT_PATH)
    expect(reloaded.chapters["5"]?.community_summary?.status).toBe("failed")
    expect(reloaded.chapters["10"]?.graph_entity_pages?.status).toBe("pending")
    expect(reloaded.chapters["16"]).toBeDefined()
    expect(reloaded.chapters["1"]).toBeUndefined()
    expect(reloaded.archivedCompletedRanges).toHaveLength(3)
  })

  it("Hotspot 4: source-taint-tracker writes compact refs/summaryHash and retroactively strips legacy bloat preserving receipt hash", async () => {
    const snap = makeSnapshot(12, {
      summary: "非常冗长的章节正文摘要".repeat(30),
      newCanonFacts: ["周守业：官职：知府（包含大量上下文描述的冗长事实文本）"],
    })
    const refs = buildChapterSourceRefsFromSnapshot(snap)
    const canonRef = refs.find((r) => r.sourceId.startsWith("canon_fact:"))
    expect(canonRef?.label).toBeUndefined()
    expect(canonRef?.factId).toBe(canonRef?.sourceId)
    expect(canonRef?.contentHash).toBeTruthy()

    await recordIngestSourceReceipt(PROJECT_PATH, `${PROJECT_PATH}/ch12.md`, snap)
    const rawNew = memFs.get(`${PROJECT_PATH}/.novel/source-taint-ledger.json`)!
    expect(rawNew.includes("\n  ")).toBe(false)
    const parsedNew = JSON.parse(rawNew) as SourceTaintLedger
    expect(parsedNew.entries["12"]?.summary).toBeUndefined()
    expect(parsedNew.entries["12"]?.summaryHash).toBeTruthy()

    // 构造遗留膨胀台账（含大段 summary + sourceRefs[].label + pretty-print + tainted 标志）
    const legacyBound = bindChapterSourceReceipt(createEmptySourceTaintLedger(), {
      chapterNumber: 3,
      path: `${PROJECT_PATH}/ch03.md`,
      summary: "历史遗留大段摘要".repeat(40),
      sourceRefs: [
        {
          sourceId: "canon_fact:112233445566",
          versionOrHash: "hash-v1",
          chapterNumber: 3,
          label: "历史遗留完整句子事实标签".repeat(10),
        },
      ],
    })
    legacyBound.ledger.entries["3"]!.needs_review = true
    legacyBound.ledger.entries["3"]!.taintReasons = ["上游变更"]
    const originalHash = legacyBound.entry.sourceReceiptHash
    memFs.set(`${PROJECT_PATH}/.novel/source-taint-ledger.json`, JSON.stringify(legacyBound.ledger, null, 2))

    const compacted = await compactSourceTaintLedger(PROJECT_PATH)
    expect(compacted.compacted).toBe(true)
    expect(compacted.summariesStripped).toBe(1)
    expect(compacted.labelsStripped).toBe(1)
    expect(compacted.bytesAfter).toBeLessThan(compacted.bytesBefore)

    const reloaded = await loadSourceTaintLedger(PROJECT_PATH)
    expect(reloaded.entries["3"]?.summary).toBeUndefined()
    expect(reloaded.entries["3"]?.summaryHash).toBeTruthy()
    expect(reloaded.entries["3"]?.sourceRefs[0]?.label).toBeUndefined()
    expect(reloaded.entries["3"]?.sourceRefs[0]?.contentHash).toBeTruthy()
    expect(reloaded.entries["3"]?.sourceReceiptHash).toBe(originalHash)
    expect(isChapterSourceTainted(reloaded, 3)?.needs_review).toBe(true)
  })

  it("Hotspot 5: compactPromotionRecords retroactively prunes excess terminal records while preserving active records", async () => {
    const records: Record<string, PromotionRecord> = {}
    for (let i = 1; i <= 250; i++) {
      const key = `canon-dual-write:ch-${i}:ep-${i}:1`
      records[key] = {
        channel: "canon-dual-write",
        sourceRef: { chapterId: `ch-${i}`, chapterNumber: i, revision: 1 },
        targetRef: { entryId: `prom-${i}` },
        acceptTimestamp: `2026-12-01T00:00:${String(i % 60).padStart(2, "0")}Z`,
        replayKey: key,
        gatePass: { decisionGates: true, consistencyP0: true, manualFinal: false, evaluatedAt: "2026-12-01T00:00:00Z" },
        finalSnapshot: { chapterId: `ch-${i}`, contentDigestPrefix: "abcd", extractedAt: "2026-12-01T00:00:00Z" },
        trustSource: { adrTrust: "full", license: "MIT" },
        status: "promoted",
        recordedAt: `2026-12-${String(Math.floor(i / 25) + 1).padStart(2, "0")}T${String(i % 24).padStart(2, "0")}:00:00Z`,
      }
    }
    records["formal-writeback:ch-999:ch-999:1"] = {
      ...records["canon-dual-write:ch-1:ep-1:1"]!,
      channel: "formal-writeback",
      replayKey: "formal-writeback:ch-999:ch-999:1",
      status: "accepted",
    }
    memFs.set(`${PROJECT_PATH}/.novel/promotions.json`, JSON.stringify({ _schemaVersion: 1, records }, null, 2))

    const res = await compactPromotionRecords(PROJECT_PATH)
    expect(res.compacted).toBe(true)
    expect(res.recordsBefore).toBe(251)
    expect(res.recordsAfter).toBe(201)
    expect(res.prunedCount).toBe(50)
    expect(res.bytesAfter).toBeLessThan(res.bytesBefore)

    const saved = JSON.parse(memFs.get(`${PROJECT_PATH}/.novel/promotions.json`)!) as {
      records: Record<string, PromotionRecord>
    }
    expect(saved.records["formal-writeback:ch-999:ch-999:1"]?.status).toBe("accepted")
  })
})
