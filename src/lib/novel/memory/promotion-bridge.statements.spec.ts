/**
 * promotion-bridge.statements.spec.ts — 覆盖率战役增量（statements/branches 尾段）。
 *
 * 只补既有 promotion-bridge.spec.ts 未触达的行为面：
 *   - evaluateGate 的 condition 求值抛错落点（歧义 → BLOCK，BND-PRM-10 兜底）
 *   - resolvePromotionEntity 两条分支（事实主语解析 / chapterId 兜底）
 *   - inMemoryCapabilitySink.fingerprint（无持久状态声明）
 *   - appendFoldConflictLog 写失败的非致命语义（不落盘、不抛出）
 *   - enqueuePromotionRetry / promote 缺省 entity 的 replayKey 兜底
 *   - promote 缺省 contentDigestPrefix → 空串（不伪造摘要）
 *   - promotionReplaySuccessRate 空 store 的平凡取值（rate=1）
 *
 * @license MIT © Niko Buddy
 */
import { describe, it, expect, vi } from "vitest"

const fsMocks = vi.hoisted(() => ({
  readFile: vi.fn(),
  writeFileAtomic: vi.fn(),
  createDirectory: vi.fn(),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    readFile: (...args: unknown[]) => fsMocks.readFile(...args),
    writeFileAtomic: (...args: unknown[]) => fsMocks.writeFileAtomic(...args),
    createDirectory: (...args: unknown[]) => fsMocks.createDirectory(...args),
  }
})

import {
  appendFoldConflictLog,
  appendPromotionEvent,
  enqueuePromotionRetry,
  evaluateGate,
  inMemoryCapabilitySink,
  promote,
  promotionReplaySuccessRate,
  replayPromotionRetryQueue,
  resolveNextPromotionRevision,
  resolvePromotionEntity,
  sha256Prefix,
  type CapabilitySink,
  type GateContext,
  type PromoteInput,
} from "./promotion-bridge"

const PROJECT = "/tmp/promo-gap"

function resetFs() {
  fsMocks.readFile.mockReset()
  fsMocks.writeFileAtomic.mockReset()
  fsMocks.createDirectory.mockReset()
  fsMocks.writeFileAtomic.mockResolvedValue(undefined)
  fsMocks.createDirectory.mockResolvedValue(undefined)
}

/** 空 store（promotions.json 不存在）+ 落盘可观测。 */
function emptyStoreFs() {
  resetFs()
  fsMocks.readFile.mockRejectedValue(new Error("ENOENT: promotions.json"))
}

function makeInput(overrides: Partial<PromoteInput> = {}): PromoteInput {
  return {
    channel: "formal-writeback",
    projectPath: PROJECT,
    chapterId: "chapter-5",
    chapterNumber: 5,
    revision: 1,
    acceptTimestamp: "2026-09-04T08:00:00.000Z",
    gateContext: { draftStatus: "accepted", decisionGatesPass: true },
    ...overrides,
  }
}

describe("promotion-bridge / evaluateGate 求值异常落点", () => {
  it("condition 求值抛错 → BLOCK + gate-ambiguous（异常不当作放行）", () => {
    const hostile = {
      channel: "canon-backfill",
      get rangeValid(): boolean {
        throw new Error("ctx eval failed")
      },
    } as unknown as GateContext
    const verdict = evaluateGate("canon-backfill", hostile)
    expect(verdict.verdict).toBe("BLOCK")
    expect(verdict.reason).toBe("gate-ambiguous: ctx eval failed")
  })
})

describe("promotion-bridge / resolvePromotionEntity", () => {
  it("有事实陈述 → 解析主语", () => {
    expect(resolvePromotionEntity("白砚是剑主", "chapter-9")).toBe("白砚")
    expect(resolvePromotionEntity("轩辕剑：封印真相", "chapter-9")).toBe("轩辕剑")
  })

  it("无事实（undefined / 空串）→ chapterId 兜底", () => {
    expect(resolvePromotionEntity(undefined, "chapter-9")).toBe("chapter-9")
    expect(resolvePromotionEntity("", "chapter-9")).toBe("chapter-9")
  })
})

describe("promotion-bridge / inMemoryCapabilitySink 指纹", () => {
  it("无持久状态 → 恒定 noop 指纹（不含条目）", async () => {
    await expect(inMemoryCapabilitySink.fingerprint(PROJECT)).resolves.toBe("in-memory-sink:noop")
  })

  it("reset 为 noop（无持久状态）→ 指纹不变", async () => {
    const before = await inMemoryCapabilitySink.fingerprint(PROJECT)
    await expect(inMemoryCapabilitySink.reset(PROJECT)).resolves.toBeUndefined()
    expect(await inMemoryCapabilitySink.fingerprint(PROJECT)).toBe(before)
  })
})

describe("promotion-bridge / appendFoldConflictLog 非致命写失败", () => {
  it("目录创建失败 → 不抛出且不写文件（报告工件可丢）", async () => {
    resetFs()
    fsMocks.createDirectory.mockRejectedValue(new Error("EACCES: .novel"))
    await expect(
      appendFoldConflictLog(PROJECT, {
        ts: "2026-09-04T08:00:00.000Z",
        source: "promotion-gate",
        chapter: "5",
        subject: "edge-1",
        shouldSide: "canon",
        actualSide: "actual-first",
        resolution: "actual-first",
      }),
    ).resolves.toBeUndefined()
    expect(fsMocks.writeFileAtomic).not.toHaveBeenCalled()
  })
})

describe("promotion-bridge / 缺省 entity 与 digest 兜底", () => {
  it("enqueuePromotionRetry 缺省 entity → replayKey 第三段用 chapterId", async () => {
    emptyStoreFs()
    await enqueuePromotionRetry(
      PROJECT,
      makeInput({ chapterId: "chapter-7", chapterNumber: 7, entity: undefined }),
      "gate-blocked",
    )
    const written = fsMocks.writeFileAtomic.mock.calls
      .map((c) => ({ path: String(c[0]), body: String(c[1]) }))
      .find((w) => w.path.endsWith("promotion-retry.jsonl"))
    expect(written).toBeDefined()
    const line = JSON.parse(written!.body.trim().split("\n").pop()!)
    expect(line.replayKey).toBe("formal-writeback:chapter-7:chapter-7:1")
    expect(line.reason).toBe("gate-blocked")
  })

  it("promote 缺省 entity + contentDigestPrefix → replayKey 与摘要各自兜底", async () => {
    emptyStoreFs()
    const result = await promote(
      makeInput({ chapterId: "chapter-6", chapterNumber: 6, entity: undefined, contentDigestPrefix: undefined }),
    )
    expect(result.replayed).toBe(false)
    expect(result.record?.replayKey).toBe("formal-writeback:chapter-6:chapter-6:1")
    // 无摘要输入 → 空串，绝不从正文推导（铁律③：只存引用不存全文）
    expect(result.record?.finalSnapshot.contentDigestPrefix).toBe("")
  })
})

describe("promotion-bridge / 重放成功率空口径", () => {
  it("空 store → total 0 / success 0 / rate 平凡 1", async () => {
    resetFs()
    fsMocks.readFile.mockResolvedValue(JSON.stringify({ records: {} }))
    await expect(promotionReplaySuccessRate(PROJECT)).resolves.toEqual({
      success: 0,
      total: 0,
      rate: 1,
    })
  })
})

describe("promotion-bridge / sha256Prefix 与 replayPromotionRetryQueue 全分支", () => {
  const retryPath = `${PROJECT}/.novel/promotion-retry.jsonl`
  const promotionsPath = `${PROJECT}/.novel/promotions.json`

  it("sha256Prefix 支持默认 16 位与自定义长度", async () => {
    const full16 = await sha256Prefix("chapter final prose")
    const short8 = await sha256Prefix("chapter final prose", 8)
    expect(full16).toHaveLength(16)
    expect(short8).toBe(full16.slice(0, 8))
  })

  it("replayPromotionRetryQueue 覆盖空白队列、Phase A 非缺失异常与 blocked/incomplete/catch/deferred/Phase C 路径", async () => {
    resetFs()
    fsMocks.readFile.mockRejectedValueOnce(new Error("EACCES: read retry"))
    await expect(replayPromotionRetryQueue(PROJECT)).rejects.toThrow("EACCES")

    resetFs()
    fsMocks.readFile.mockResolvedValueOnce("   \n  ")
    await expect(replayPromotionRetryQueue(PROJECT)).resolves.toEqual({
      attempted: 0, succeeded: 0, failed: 0, deferred: 0, deadLettered: 0, remaining: 0,
    })

    const now = 1_700_000_000_000
    const mkLine = (
      replaySuffix: string,
      opts: { attempts?: number; nextRetryAt?: number; draftStatus?: string } = {},
    ) => JSON.stringify({
      replayKey: `formal-writeback:${replaySuffix}:e:1`,
      input: makeInput({
        chapterId: replaySuffix,
        entity: "e",
        gateContext: { draftStatus: opts.draftStatus ?? "accepted", decisionGatesPass: true },
      }),
      attempts: opts.attempts ?? 1,
      nextRetryAt: opts.nextRetryAt ?? 0,
      enqueuedAt: 100,
    })

    const queueBody = [
      mkLine("c-predead", { attempts: 3 }),
      mkLine("c-deferred", { attempts: 1, nextRetryAt: now + 60_000 }),
      mkLine("c-blocked", { attempts: 1, draftStatus: "draft" }),
      mkLine("c-incomp-resched", { attempts: 1 }),
      mkLine("c-incomp-dead", { attempts: 2 }),
      mkLine("c-throw-resched", { attempts: 1 }),
      mkLine("c-throw-dead", { attempts: 2 }),
    ].join("\n")

    const partialSink: CapabilitySink = {
      async write(_pp, record) {
        if (record.sourceRef.chapterId.startsWith("c-incomp")) return { entryId: "", hash: "h" }
        throw new Error("sink down")
      },
      async reset() {},
      async fingerprint() { return "partial-sink" },
    }

    resetFs()
    let retryReads = 0
    fsMocks.readFile.mockImplementation(async (p: unknown) => {
      if (String(p) === retryPath) {
        retryReads += 1
        if (retryReads === 1) return queueBody
        throw new Error("ENOENT: removed by peer")
      }
      if (String(p) === promotionsPath) return JSON.stringify({ records: {} })
      throw new Error(`ENOENT: ${String(p)}`)
    })

    const report = await replayPromotionRetryQueue(PROJECT, partialSink, { now, maxAttempts: 3 })
    expect(report).toEqual({
      attempted: 5,
      succeeded: 0,
      failed: 4,
      deferred: 1,
      deadLettered: 4,
      remaining: 3,
    })

    resetFs()
    let phaseCReads = 0
    fsMocks.readFile.mockImplementation(async (p: unknown) => {
      if (String(p) === retryPath) {
        phaseCReads += 1
        if (phaseCReads === 1) return mkLine("c-reread-fail", { attempts: 1, draftStatus: "draft" })
        throw new Error("EACCES: locked")
      }
      if (String(p) === promotionsPath) return JSON.stringify({ records: {} })
      throw new Error(`ENOENT: ${String(p)}`)
    })
    await expect(replayPromotionRetryQueue(PROJECT, partialSink, { now, maxAttempts: 3 })).rejects.toThrow("EACCES")
  })

  it("W17: appendPromotionEvent 失败降级、enqueuePromotionRetry 缺省嵌套、resolveNextPromotionRevision 筛选与 Stage3 save 失败入队", async () => {
    resetFs()
    fsMocks.readFile.mockRejectedValue(new Error("EACCES: event log denied"))
    await appendPromotionEvent(PROJECT, {
      type: "promote_success",
      replayKey: "k1",
      channel: "canon-backfill",
      ts: "2026-12-07T00:00:00Z",
    })

    resetFs()
    fsMocks.readFile.mockRejectedValue(Object.assign(new Error("ENOENT"), { code: "ENOENT" }))
    await enqueuePromotionRetry(
      PROJECT,
      {
        channel: "canon-backfill",
        chapterId: "ch-1",
        chapterNumber: 1,
        projectPath: PROJECT,
        revision: 1,
      },
      "manual-enqueue",
    )
    expect(fsMocks.writeFileAtomic).toHaveBeenCalledTimes(1)

    resetFs()
    const promotionsPath = `${PROJECT}/.novel/promotions.json`
    fsMocks.readFile.mockImplementation(async (p: unknown) => {
      if (String(p) === promotionsPath) {
        return JSON.stringify({
          records: {
            otherChan: {
              channel: "formal-writeback",
              replayKey: "formal-writeback:ch-2:entityA:1",
              sourceRef: { revision: 9 },
              finalSnapshot: { contentDigestPrefix: "abc" },
            },
            otherEntity: {
              channel: "canon-backfill",
              replayKey: "canon-backfill:ch-9:entityB:5",
              sourceRef: { revision: 5 },
              finalSnapshot: { contentDigestPrefix: "abc" },
            },
            oldRev: {
              channel: "canon-backfill",
              replayKey: "canon-backfill:ch-2:entityA:2",
              sourceRef: { revision: 2 },
              finalSnapshot: { contentDigestPrefix: "old-digest" },
            },
          },
        })
      }
      throw new Error(`ENOENT: ${String(p)}`)
    })
    const nextRev = await resolveNextPromotionRevision(PROJECT, "canon-backfill", "ch-2", "entityA", "new-digest")
    expect(nextRev).toBe(3)

    // promote Stage 3 保存失败 → non-fatal 入重试队列，且覆盖缺省 acceptTimestamp 分支
    resetFs()
    let storeWrites = 0
    fsMocks.readFile.mockRejectedValue(Object.assign(new Error("ENOENT"), { code: "ENOENT" }))
    fsMocks.writeFileAtomic.mockImplementation(async (p: unknown) => {
      if (String(p) === promotionsPath) {
        storeWrites += 1
        if (storeWrites >= 2) throw new Error("EACCES: stage3 write denied")
      }
    })
    const okSink: CapabilitySink = {
      async write() { return { entryId: "entry-stage3", hash: "h" } },
      async reset() {},
      async fingerprint() { return "ok-sink" },
    }
    const stage3FailRes = await promote(
      {
        channel: "canon-backfill",
        chapterId: "ch-3",
        chapterNumber: 3,
        projectPath: PROJECT,
        revision: 1,
        gateContext: { consistencyP0: true, decisionGatesPass: true },
      },
      okSink,
    )
    expect(stage3FailRes.replayed).toBe(false)
    expect(stage3FailRes.record?.status).toBe("promoted")
    const retryWritten = fsMocks.writeFileAtomic.mock.calls.find((c) => String(c[0]).endsWith("promotion-retry.jsonl"))
    expect(retryWritten).toBeDefined()
    expect(String(retryWritten![1])).toContain("sink-ref-save-failed")
  })
})
