import { beforeEach, describe, expect, it, vi } from "vitest"
import type { EvidenceSpan } from "../review/projection-audit"

const promoteMock = vi.hoisted(() => ({
  promoteBatch: vi.fn(async (inputs: unknown[]) =>
    inputs.map(() => ({ record: {} as never, replayed: false })),
  ),
}))

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }))
vi.mock("@/lib/embedding", () => ({ fetchEmbedding: vi.fn() }))
vi.mock("../memory/promotion-bridge", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../memory/promotion-bridge")>()
  return {
    ...actual,
    promoteBatch: promoteMock.promoteBatch,
  }
})

import {
  attachEvidenceSpanToOp,
  replayPendingQueue,
  shadowWriteCanon,
  snapshotLegacyBatchWriter,
  snapshotLegacyWriter,
  type CanonDualWriteDeps,
  type CanonDualWriteOp,
  type CanonPendingRecord,
} from "./canon-dual-write"

function makeMemoryQueueDeps(
  initialQueue = "",
  overrides: Partial<CanonDualWriteDeps> = {},
): { deps: CanonDualWriteDeps; getQueue: () => string; setQueue: (text: string) => void } {
  let queueText = initialQueue
  const deps: CanonDualWriteDeps = {
    writeLegacy: async () => ({ ok: true }),
    writeCanon: async () => ({ ok: true }),
    queueRead: async () => queueText,
    queueWrite: async (_path, contents) => {
      queueText = contents
    },
    ...overrides,
  }
  return {
    deps,
    getQueue: () => queueText,
    setQueue: (text: string) => {
      queueText = text
    },
  }
}

describe("canon-dual-write branch coverage", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("snapshotLegacyBatchWriter returns empty array for empty payloads", async () => {
    await expect(snapshotLegacyBatchWriter("/proj", [])).resolves.toEqual([])
  })

  it("attachEvidenceSpanToOp covers implicit episode summary hint, unmatched span, and non-episode op without hint", () => {
    const chapterText = "夜色渐深，林默在青石桥头发现了半块断玉。\n\n远处传来更夫的梆子声。"
    const episodeOp: CanonDualWriteOp = {
      legacyPayload: { kind: "noop" },
      canonPayload: {
        kind: "episode",
        episode: { chapter_number: 1, summary: "林默在青石桥头发现了半块断玉" },
      },
    }
    const attached = attachEvidenceSpanToOp(episodeOp, chapterText, 1)
    expect(attached.evidenceSpan).toBeDefined()

    const unmatchedEpisodeOp: CanonDualWriteOp = {
      legacyPayload: { kind: "noop" },
      canonPayload: {
        kind: "episode",
        episode: { chapter_number: 1, summary: "完全不存在的剧情摘要XYZ999" },
      },
    }
    expect(attachEvidenceSpanToOp(unmatchedEpisodeOp, chapterText, 1)).toBe(unmatchedEpisodeOp)

    const supersedeOp: CanonDualWriteOp = {
      legacyPayload: { kind: "noop" },
      canonPayload: {
        kind: "supersede",
        request: { old_edge_ids: [], cap_chapter: 1, new_edges: [] },
      },
    }
    expect(attachEvidenceSpanToOp(supersedeOp, chapterText, 1)).toBe(supersedeOp)
  })

  it("shadowWriteCanon covers missing legacy batch outcomes, auto digest derivation, evidenceSpan passthrough, and episode promote fallbacks", async () => {
    // 1. writeLegacyBatch 返回长度不足时补齐 legacy batch outcome missing
    const shortBatch = makeMemoryQueueDeps("", {
      writeLegacyBatch: async () => [],
      writeLegacy: async () => ({ ok: false, error: "still-failing" }),
    })
    const shortReport = await shadowWriteCanon(
      shortBatch.deps,
      "/proj-short",
      [
        {
          legacyPayload: { kind: "noop" },
          canonPayload: { kind: "episode", episode: { chapter_number: 1, summary: "s1" } },
        },
      ],
      1000,
    )
    expect(shortReport.results[0]?.legacy).toEqual({
      ok: false,
      error: "legacy batch outcome missing",
    })

    // 2. writeLegacyBatch 正常返回：无 digest 时分别从 content 与 canonPayload 派生 + evidenceSpan 透传 + promote 实体 ID 降级
    const span: EvidenceSpan = {
      chapterNumber: 1,
      paragraphIndex: 1,
      charStart: 0,
      charEnd: 5,
      quote: "测试片段。",
    }
    const fullBatch = makeMemoryQueueDeps("", {
      writeLegacyBatch: async (_p, payloads) => payloads.map(() => ({ ok: true })),
    })
    const report = await shadowWriteCanon(
      fullBatch.deps,
      "/proj-batch",
      [
        {
          content: "explicit-content-for-digest",
          evidenceSpan: span,
          legacyPayload: { kind: "noop" },
          canonPayload: { kind: "episode", episode: { id: "   ", entity_id: "ch1", chapter_number: 1, summary: "a" } },
        },
        {
          legacyPayload: { kind: "noop" },
          canonPayload: { kind: "episode", episode: { id: "", entity_id: "ch1", chapter_number: 1, summary: "b" } },
        },
        {
          digest: "",
          legacyPayload: { kind: "noop" },
          canonPayload: { kind: "episode", episode: { id: "", entity_id: "ch1-fallback", chapter_number: 1, summary: "c" } },
        },
      ],
      2000,
      "canon-dual-write",
      1,
    )
    expect(report.written).toBe(3)
    expect(report.results[0]?.evidenceSpan).toEqual(span)
    expect(promoteMock.promoteBatch).toHaveBeenCalledTimes(1)
    const batchInputs = promoteMock.promoteBatch.mock.calls[0]![0]
    expect(batchInputs).toHaveLength(3)
    expect(batchInputs).toContainEqual(
      expect.objectContaining({
        entity: "ch1-fallback",
        contentDigestPrefix: undefined,
      }),
    )
  })

  it("replayPendingQueue handles undefined legacyPayload signature and concurrent overwrite on failed replay", async () => {
    const rec: CanonPendingRecord = {
      digest: "d-overwrite-1",
      legacyPayload: undefined,
      canonPayload: { kind: "episode", episode: { chapter_number: 2, summary: "v1" } },
      attempts: 1,
      createdAt: 100,
      nextRetryAt: 200,
      lastError: "prev",
    }
    const overwrittenRec: CanonPendingRecord = {
      ...rec,
      legacyPayload: { kind: "updated-during-phase-b" },
      attempts: 1,
      nextRetryAt: 250,
    }

    const holder = makeMemoryQueueDeps(`${JSON.stringify(rec)}\n`)
    const deps: CanonDualWriteDeps = {
      ...holder.deps,
      writeCanon: async () => {
        // Phase B 锁外执行期间模拟并发写入覆写了同 digest 的 payload
        holder.setQueue(`${JSON.stringify(overwrittenRec)}\n`)
        return { ok: false, error: "transient-fail" }
      },
    }

    const replay = await replayPendingQueue(deps, "/proj-replay", 500)
    expect(replay.rescheduled).toBe(1)
    expect(replay.remaining).toBe(1)
    const saved = JSON.parse(holder.getQueue().trim()) as CanonPendingRecord
    expect(saved.legacyPayload).toEqual({ kind: "updated-during-phase-b" })
    expect(saved.attempts).toBeGreaterThanOrEqual(2)
  })

  it("attachEvidenceSpanToOp covers missing hint, unmatched snippet, matched snippet, and snapshotLegacyWriter single-item delegation", async () => {
    const entityOp: CanonDualWriteOp = {
      legacyPayload: { kind: "noop" },
      canonPayload: { kind: "entity", entity: { id: "e1", kind: "character", name: "林澈" } } as never,
    }
    expect(attachEvidenceSpanToOp(entityOp, "第一章正文内容", 1)).toBe(entityOp)

    const epOp: CanonDualWriteOp = {
      legacyPayload: { kind: "noop" },
      canonPayload: { kind: "episode", episode: { chapter_number: 1, summary: "暴雨夜钟楼钟声响起" } },
    }
    const unmatched = attachEvidenceSpanToOp(epOp, "晴朗的午后花园", 1)
    expect(unmatched.evidenceSpan).toBeUndefined()

    const matched = attachEvidenceSpanToOp(epOp, "第一段。\n\n暴雨夜钟楼钟声响起，林澈推开了铁门。", 1)
    expect(matched.evidenceSpan?.chapterNumber).toBe(1)

    const singleOut = await snapshotLegacyWriter("/proj-single", { kind: "noop" })
    expect(singleOut.ok).toBe(true)
  })
})
