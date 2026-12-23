// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

import { describe, expect, it, vi } from "vitest"

const fsMocks = vi.hoisted(() => ({
  readFile: vi.fn<(...args: unknown[]) => Promise<string>>(async () => ""),
  createDirectory: vi.fn<(...args: unknown[]) => Promise<void>>(async () => {}),
  fileExists: vi.fn<(...args: unknown[]) => Promise<boolean>>(async () => false),
  writeJsonlWithRotation: vi.fn<(...args: unknown[]) => Promise<void>>(async () => {}),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    readFile: fsMocks.readFile,
    createDirectory: fsMocks.createDirectory,
    fileExists: fsMocks.fileExists,
  }
})

vi.mock("../jsonl-rotation", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../jsonl-rotation")>()
  return {
    ...actual,
    writeJsonlWithRotation: fsMocks.writeJsonlWithRotation,
  }
})

import {
  applyDeterministicConsolidation,
  clearConsolidatedObservationsCache,
  getCachedConsolidatedObservations,
  resolveCharacterAliasAlignment,
  type ConsolidationFactRecord,
} from "./memory-consolidation-policy"
import { renderTemporalCanonBlock, type TemporalFact } from "./temporal-memory"
import {
  MAX_PENDING_QUEUE,
  canonDeadletterPath,
  computeConsolidationWatermark,
  replayPendingQueue,
  shadowWriteCanon,
  type CanonDualWriteDeps,
  type CanonPendingRecord,
} from "../canon/canon-dual-write"

describe("W1-5: memory consolidation policy, cached temporal render & dual-write deadletter/watermark", () => {
  it("restricts alias alignment strictly to character entities", () => {
    expect(
      resolveCharacterAliasAlignment({ entityType: "character", canonicalName: "林渊", alias: "林公子" }),
    ).toEqual({
      allowed: true,
      canonicalName: "林渊",
      alias: "林公子",
      reason: "character_alias_accepted",
    })
    expect(
      resolveCharacterAliasAlignment({ entityType: "item", canonicalName: "玄铁剑", alias: "断剑" }),
    ).toEqual({ allowed: false, reason: "non_character_entity_blocked" })
    expect(
      resolveCharacterAliasAlignment({ entityType: "location", canonicalName: "青云宗", alias: "主峰" }),
    ).toEqual({ allowed: false, reason: "non_character_entity_blocked" })
    expect(
      resolveCharacterAliasAlignment({ entityType: "character", canonicalName: "林渊", alias: "林渊" }),
    ).toEqual({ allowed: false, reason: "invalid_alias_input" })
    expect(
      resolveCharacterAliasAlignment({ entityType: "character", canonicalName: " ", alias: "x" }),
    ).toEqual({ allowed: false, reason: "invalid_alias_input" })
  })

  it("enforces deterministic (chapterNumber, revisionSeq) overwrite guard for repeat/supersede/retract and prunes prior history", () => {
    const base: ConsolidationFactRecord[] = [
      {
        id: "f1",
        subject: "林渊",
        predicate: "持有",
        object: "玄铁剑",
        chapterNumber: 10,
        revisionSeq: 2,
        proofCount: 1,
      },
    ]

    // repeat: 累加 proofCount，不覆写
    const rep = applyDeterministicConsolidation(base, {
      action: "repeat",
      targetFactId: "f1",
      incomingFact: {
        id: "f2",
        subject: "林渊",
        predicate: "持有",
        object: "玄铁剑",
        chapterNumber: 8,
        revisionSeq: 1,
      },
    })
    expect(rep.decision).toBe("applied_repeat")
    expect(rep.facts[0]?.proofCount).toBe(2)

    // supersede 被旧章倒写拒绝（第 5 章回忆不得覆盖第 10 章现行事实）
    const staleCh = applyDeterministicConsolidation(base, {
      action: "supersede",
      incomingFact: {
        id: "f-old",
        subject: "林渊",
        predicate: "持有",
        object: "木剑",
        chapterNumber: 5,
        revisionSeq: 9,
      },
      aliasAlignment: { entityType: "item", canonicalName: "玄铁剑", alias: "木剑" },
    })
    expect(staleCh.decision).toBe("rejected_stale_order")
    expect(staleCh.aliasDecision?.allowed).toBe(false)
    expect(staleCh.facts).toHaveLength(1)

    // 同章旧修订也被拒绝
    const staleRev = applyDeterministicConsolidation(base, {
      action: "supersede",
      incomingFact: {
        id: "f-old-rev",
        subject: "林渊",
        predicate: "持有",
        object: "旧剑",
        chapterNumber: 10,
        revisionSeq: 1,
      },
    })
    expect(staleRev.decision).toBe("rejected_stale_order")

    // 新章合法 supersede + 历史前态上限裁剪（maxPriorHistoryPerKey = 1）
    const sup1 = applyDeterministicConsolidation(
      base,
      {
        action: "supersede",
        incomingFact: {
          id: "f-ch12",
          subject: "林渊",
          predicate: "持有",
          object: "霜华剑",
          chapterNumber: 12,
          revisionSeq: 1,
        },
      },
      { maxPriorHistoryPerKey: 1 },
    )
    expect(sup1.decision).toBe("applied_supersede")
    expect(sup1.prunedPriorCount).toBe(0)
    expect(sup1.facts.find((f) => f.id === "f1")?.former).toBe(true)
    expect(sup1.facts.find((f) => f.id === "f1")?.validUntil).toBe(12)

    const sup2 = applyDeterministicConsolidation(
      sup1.facts,
      {
        action: "supersede",
        incomingFact: {
          id: "f-ch15",
          subject: "林渊",
          predicate: "持有",
          object: "青冥剑",
          chapterNumber: 15,
          revisionSeq: 1,
        },
      },
      { maxPriorHistoryPerKey: 1 },
    )
    expect(sup2.decision).toBe("applied_supersede")
    expect(sup2.prunedPriorCount).toBe(1)
    expect(sup2.facts.filter((f) => f.former)).toHaveLength(1)
    expect(sup2.facts.find((f) => f.id === "f-ch12")?.former).toBe(true)

    // retract 合法撤回 & 不存在目标的 retract 拒绝 & 新事实插入
    const ret = applyDeterministicConsolidation(sup2.facts, {
      action: "retract",
      targetFactId: "f-ch15",
      incomingFact: {
        id: "f-ret",
        subject: "林渊",
        predicate: "持有",
        object: "青冥剑",
        chapterNumber: 15,
        revisionSeq: 2,
      },
    })
    expect(ret.decision).toBe("applied_retract")
    expect(ret.facts.find((f) => f.id === "f-ch15")?.retracted).toBe(true)

    const missingRet = applyDeterministicConsolidation([], {
      action: "retract",
      incomingFact: { id: "x", subject: "甲", predicate: "位于", object: "乙", chapterNumber: 1, revisionSeq: 1 },
    })
    expect(missingRet.decision).toBe("rejected_stale_order")

    const ins = applyDeterministicConsolidation([], {
      action: "supersede",
      incomingFact: { id: "new1", subject: "苏晚", predicate: "位于", object: "京城", chapterNumber: 1, revisionSeq: 1 },
    })
    expect(ins.decision).toBe("inserted_new")
    expect(ins.facts).toHaveLength(1)
  })

  it("caches consolidated observations for renderTemporalCanonBlock and accepts preConsolidated views", () => {
    clearConsolidatedObservationsCache()
    const facts: TemporalFact[] = [
      { id: "e1", subject: "林渊", predicate: "持有", object: "玄铁剑", validFrom: 1, source: "ch1", modality: "assertive" },
      { id: "e2", subject: "林渊", predicate: "持有", object: "玄铁剑", validFrom: 3, source: "ch3", modality: "assertive" },
    ]
    const first = getCachedConsolidatedObservations(facts, { minProofCount: 2 })
    const second = getCachedConsolidatedObservations(facts, { minProofCount: 2 })
    expect(second).toBe(first)

    // 带 aliasMap + former + validUntil + 默认 opts 指纹分支
    const withAlias = getCachedConsolidatedObservations(
      [
        { id: "e-former", subject: "林渊", predicate: "位于", object: "京城", validFrom: 1, validUntil: 4, former: true, source: "ch1" },
      ],
      { aliasMap: { canonical: "林渊", aliases: ["小渊"] } },
    )
    expect(withAlias.observations).toHaveLength(0)
    expect(getCachedConsolidatedObservations(facts)).toBe(first)

    const rendered = renderTemporalCanonBlock(5, facts)
    expect(rendered).toContain("证据×2")
    const renderedPre = renderTemporalCanonBlock(5, facts, undefined, { preConsolidated: null })
    expect(renderedPre).not.toContain("证据×2")
    expect(renderedPre).toContain("玄铁剑")

    // 缓存超过 128 条触发 FIFO/LRU 淘汰
    for (let i = 0; i < 130; i += 1) {
      getCachedConsolidatedObservations(
        [{ id: `k-${i}`, subject: `角色${i}`, predicate: "持有", object: "令牌", validFrom: 1, source: "ch1" }],
        { minProofCount: 2 },
      )
    }
    clearConsolidatedObservationsCache()
  })

  it("enforces consolidation watermark clamp, deadletter isolation on maxRetries & queue high watermark", async () => {
    expect(canonDeadletterPath("C:\\proj\\demo")).toBe("C:/proj/demo/.novel/canon-deadletter.jsonl")
    expect(computeConsolidationWatermark(10_000, [])).toBe(10_000)
    expect(
      computeConsolidationWatermark(10_000, [{ createdAt: 9_500 }, { createdAt: 8_000 }]),
    ).toBe(7_999)
    expect(computeConsolidationWatermark(5_000, [{ createdAt: 8_000 }])).toBe(5_000)
    expect(MAX_PENDING_QUEUE).toBe(500)

    // replayPendingQueue: 超过 maxRetries 隔离至 deadletter 并从 pending 移除
    const rec: CanonPendingRecord = {
      digest: "dead-digest-1",
      createdAt: 1000,
      attempts: 2,
      nextRetryAt: 1000,
      lastError: "canon:timeout",
      legacyPayload: { chapter: 1 },
      canonPayload: {
        kind: "episode",
        episode: { id: "ep1", chapter_number: 1, entity_id: "ch1", summary: "s", narrative_stage: "rise" },
      },
    }
    let queueContent = `${JSON.stringify(rec)}\n`
    const deadletterLines: string[] = []
    const deps: CanonDualWriteDeps = {
      writeLegacy: vi.fn(async () => ({ ok: true })),
      writeCanon: vi.fn(async () => ({ ok: false, error: "persistent_failure" })),
      queueRead: vi.fn(async () => queueContent),
      queueWrite: vi.fn(async (_p, c) => {
        queueContent = c
      }),
    }
    const report = await replayPendingQueue(deps, "/proj/demo", 5000, {
      maxRetries: 2,
      deadletterWriter: async (_p, lines) => {
        deadletterLines.push(...lines)
      },
    })
    expect(report.deadLettered).toBe(1)
    expect(report.remaining).toBe(0)
    expect(deadletterLines).toHaveLength(1)
    expect(deadletterLines[0]).toContain("max_retries_exceeded:2")

    // shadowWriteCanon 在单条正常双写一致时保持零死信
    const okDeps: CanonDualWriteDeps = {
      writeLegacy: vi.fn(async () => ({ ok: true })),
      writeCanon: vi.fn(async () => ({ ok: true })),
      queueRead: vi.fn(async () => ""),
      queueWrite: vi.fn(async () => {}),
    }
    const sw = await shadowWriteCanon(
      okDeps,
      "/proj/demo",
      [{ legacyPayload: {}, canonPayload: rec.canonPayload }],
      6000,
    )
    expect(sw.written).toBe(1)
    expect(sw.overflowDeadLettered).toBeUndefined()

    // 覆盖 > MAX_PENDING_QUEUE (500) 溢出高水位线死信分流及默认 deadletter 文件读写/异常分支
    const baseExisting = Array.from({ length: MAX_PENDING_QUEUE }, (_, idx) => ({
      digest: `old-${String(idx).padStart(4, "0")}`,
      createdAt: 100 + (idx % 2 === 0 ? idx : idx), // 含相同时间戳触发 digest 比较分支
      attempts: 1,
      nextRetryAt: 999_999,
      lastError: "canon:err",
      legacyPayload: { i: idx },
      canonPayload: rec.canonPayload,
    }))
    // 构造 2 条相同 createdAt 的最旧记录，覆盖 sort 次键 digest.localeCompare 分支
    baseExisting[0]!.createdAt = 50
    baseExisting[1]!.createdAt = 50
    const overflowExistingJsonl = `${baseExisting.map((r) => JSON.stringify(r)).join("\n")}\n`

    // 分支 A: 已有 deadletter 日志文件非空 -> 读取并追加
    fsMocks.readFile.mockResolvedValueOnce('{"digest":"prev-dl"}\n')
    fsMocks.createDirectory.mockResolvedValueOnce(undefined)
    fsMocks.writeJsonlWithRotation.mockResolvedValueOnce(undefined)
    let ovQueue = overflowExistingJsonl
    const ovDeps: CanonDualWriteDeps = {
      writeLegacy: vi.fn(async () => ({ ok: true })),
      writeCanon: vi.fn(async () => ({ ok: false, error: "canon_down" })),
      queueRead: vi.fn(async () => ovQueue),
      queueWrite: vi.fn(async (_p, c) => {
        ovQueue = c
      }),
    }
    const ov1 = await shadowWriteCanon(
      ovDeps,
      "/proj/overflow-a",
      [{ digest: "new-overflow-1", legacyPayload: {}, canonPayload: rec.canonPayload }],
      7000,
    )
    expect(ov1.overflowDeadLettered).toBe(1)
    expect(fsMocks.writeJsonlWithRotation).toHaveBeenCalledTimes(1)

    // 分支 B: deadletter 文件缺失 (ENOENT + fileExists=false) -> 静默新建
    fsMocks.readFile.mockRejectedValueOnce(new Error("ENOENT: no such file"))
    fsMocks.fileExists.mockResolvedValueOnce(false)
    fsMocks.createDirectory.mockResolvedValueOnce(undefined)
    fsMocks.writeJsonlWithRotation.mockResolvedValueOnce(undefined)
    ovQueue = overflowExistingJsonl
    const ov2 = await shadowWriteCanon(
      ovDeps,
      "/proj/overflow-b",
      [{ digest: "new-overflow-2", legacyPayload: {}, canonPayload: rec.canonPayload }],
      7100,
    )
    expect(ov2.overflowDeadLettered).toBe(1)

    // 分支 C: deadletter 读取遭遇权限错 (非缺失) + createDirectory 失败 -> 记录 warn 但继续写入
    fsMocks.readFile.mockRejectedValueOnce(new Error("EACCES: permission denied"))
    fsMocks.fileExists.mockResolvedValueOnce(true)
    fsMocks.createDirectory.mockRejectedValueOnce(new Error("mkdir denied"))
    fsMocks.writeJsonlWithRotation.mockResolvedValueOnce(undefined)
    ovQueue = overflowExistingJsonl
    const ov3 = await shadowWriteCanon(
      ovDeps,
      "/proj/overflow-c",
      [{ digest: "new-overflow-3", legacyPayload: {}, canonPayload: rec.canonPayload }],
      7200,
    )
    expect(ov3.overflowDeadLettered).toBe(1)

    // 覆盖 applyDeterministicConsolidation targetFactId 命中 + 默认 opts + repeat 缺省 proofCount 分支
    const repDefault = applyDeterministicConsolidation(
      [{ id: "f-tid", subject: "甲", predicate: "持有", object: "玉佩", chapterNumber: 1, revisionSeq: 1 }],
      {
        action: "repeat",
        targetFactId: "f-tid",
        incomingFact: { id: "f-tid-2", subject: "甲", predicate: "持有", object: "玉佩", chapterNumber: 2, revisionSeq: 1 },
      },
    )
    expect(repDefault.decision).toBe("applied_repeat")
    expect(repDefault.facts[0]?.proofCount).toBe(2)
  })
})
