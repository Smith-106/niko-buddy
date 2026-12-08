import { beforeEach, describe, expect, it, vi } from "vitest"

const fsMocks = vi.hoisted(() => ({
  files: new Map<string, string>(),
  readFile: vi.fn(),
  writeFileAtomic: vi.fn(),
  createDirectory: vi.fn(),
  fileExists: vi.fn(),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    readFile: (path: string) => fsMocks.readFile(path),
    writeFileAtomic: (path: string, content: string) => fsMocks.writeFileAtomic(path, content),
    createDirectory: (path: string) => fsMocks.createDirectory(path),
    fileExists: (path: string) => fsMocks.fileExists(path),
  }
})

import {
  enqueuePromotionRetry,
  promotionRetryPath,
  replayPromotionRetryQueue,
  resolveNextPromotionRevision,
  type CapabilitySink,
  type PromoteInput,
} from "./promotion-bridge"

const PROJECT = "/tmp/pb-cov"
const PROMOTIONS_JSON = `${PROJECT}/.novel/promotions.json`

function makeEnoent(p: string): NodeJS.ErrnoException {
  const err: NodeJS.ErrnoException = new Error(`ENOENT: no such file or directory, open '${p}'`)
  err.code = "ENOENT"
  return err
}

function resetStatefulFs() {
  fsMocks.files.clear()
  fsMocks.createDirectory.mockReset().mockResolvedValue(undefined)
  fsMocks.fileExists.mockReset().mockImplementation(async (p: string) => fsMocks.files.has(p))
  fsMocks.readFile.mockReset().mockImplementation(async (p: string) => {
    const val = fsMocks.files.get(p)
    if (val === undefined) throw makeEnoent(p)
    return val
  })
  fsMocks.writeFileAtomic.mockReset().mockImplementation(async (p: string, content: string) => {
    fsMocks.files.set(p, content)
  })
}

describe("promotion-bridge branch coverage", () => {
  beforeEach(() => {
    resetStatefulFs()
  })

  it("enqueuePromotionRetry clones explicit trustSource and resolveNextPromotionRevision ignores lower revision records", async () => {
    const input: PromoteInput = {
      channel: "formal-writeback",
      projectPath: PROJECT,
      chapterId: "ch1",
      chapterNumber: 1,
      revision: 1,
      entity: "e1",
      trustSource: { adrTrust: "blocked", license: "unknown" },
      gateContext: { isFinalChapter: true, decisionGatesPass: true, consistencyP0: true, manualFinal: true },
    }
    await enqueuePromotionRetry(PROJECT, input, "transient-err", 1000)
    const raw = fsMocks.files.get(promotionRetryPath(PROJECT)) ?? ""
    expect(raw).toContain('"adrTrust":"blocked"')

    fsMocks.files.set(
      PROMOTIONS_JSON,
      JSON.stringify({
        records: {
          "formal-writeback:ch1:e1:3": {
            channel: "formal-writeback",
            replayKey: "formal-writeback:ch1:e1:3",
            sourceRef: { chapterId: "ch1", chapterNumber: 1, revision: 3 },
            finalSnapshot: { chapterId: "ch1", contentDigestPrefix: "aaa", extractedAt: "2026-01-01T00:00:00Z" },
          },
          "formal-writeback:ch1:e1:1": {
            channel: "formal-writeback",
            replayKey: "formal-writeback:ch1:e1:1",
            sourceRef: { chapterId: "ch1", chapterNumber: 1, revision: 1 },
            finalSnapshot: { chapterId: "ch1", contentDigestPrefix: "bbb", extractedAt: "2026-01-01T00:00:00Z" },
          },
        },
      }),
    )
    const nextRev = await resolveNextPromotionRevision(PROJECT, "formal-writeback", "ch1", "e1", "ccc")
    expect(nextRev).toBe(4)
  })

  it("replayPromotionRetryQueue parses legacy/malformed lines, fills default numbers/projectPath, and merges concurrent entries", async () => {
    const retryFile = promotionRetryPath(PROJECT)
    const lines = [
      JSON.stringify({}),
      JSON.stringify({ replayKey: "k-invalid-no-fields" }),
      JSON.stringify({
        replayKey: "formal-writeback:ch1:e-leg:1",
        channel: "formal-writeback",
        chapterId: "ch1",
        chapterNumber: 1,
        revision: 1,
        entity: "e-leg",
      }),
      JSON.stringify({
        replayKey: "formal-writeback:ch2:e-empty-pp:1",
        input: {
          channel: "formal-writeback",
          projectPath: "",
          chapterId: "ch2",
          chapterNumber: 2,
          revision: 1,
          entity: "e-empty-pp",
          acceptTimestamp: "2026-12-08T00:00:00Z",
          gateContext: {
            draftStatus: "accepted",
            isFinalChapter: true,
            decisionGatesPass: true,
            consistencyP0: true,
            manualFinal: true,
          },
        },
        attempts: 0,
        nextRetryAt: "bad",
        enqueuedAt: null,
      }),
    ]
    fsMocks.files.set(retryFile, `${lines.join("\n")}\n`)

    const sink: CapabilitySink = {
      write: async (_pp, rec) => {
        // Phase B 期间并发追加一条全新 replayKey 与一条更新时间戳的同 replayKey
        const concurrentNew = JSON.stringify({
          replayKey: "formal-writeback:ch9:new:1",
          input: {
            channel: "formal-writeback",
            projectPath: PROJECT,
            chapterId: "ch9",
            chapterNumber: 9,
            revision: 1,
          },
          attempts: 1,
          nextRetryAt: 999999,
          enqueuedAt: 5000,
        })
        const concurrentNewer = JSON.stringify({
          replayKey: rec.replayKey,
          input: {
            channel: "formal-writeback",
            projectPath: PROJECT,
            chapterId: rec.sourceRef.chapterId,
            chapterNumber: rec.sourceRef.chapterNumber,
            revision: rec.sourceRef.revision,
          },
          attempts: 1,
          nextRetryAt: 999999,
          enqueuedAt: 6000,
        })
        fsMocks.files.set(retryFile, `${concurrentNew}\n${concurrentNewer}\n`)
        return { entryId: `entry-${rec.sourceRef.chapterNumber}`, hash: "h1" }
      },
      reset: async () => {},
      fingerprint: async () => "fp",
    }

    const report = await replayPromotionRetryQueue(PROJECT, sink, { now: 10_000, maxAttempts: 5 })
    expect(report.attempted).toBe(2)
    expect(report.succeeded).toBe(1)
    expect(report.deadLettered).toBe(1)
    expect(report.remaining).toBe(2)
  })

  it("replayPromotionRetryQueue handles phase-1 save failures (reschedule + deadLetter), phase-3 ref save failure, and blank Phase C file", async () => {
    const retryFile = promotionRetryPath(PROJECT)
    const mkLine = (ch: number, attempts: number) =>
      JSON.stringify({
        replayKey: `formal-writeback:ch${ch}:e:1`,
        input: {
          channel: "formal-writeback",
          projectPath: PROJECT,
          chapterId: `ch${ch}`,
          chapterNumber: ch,
          revision: 1,
          entity: "e",
          acceptTimestamp: "2026-12-08T00:00:00Z",
          gateContext: {
            draftStatus: "accepted",
            isFinalChapter: true,
            decisionGatesPass: true,
            consistencyP0: true,
            manualFinal: true,
          },
        },
        attempts,
        nextRetryAt: 0,
        enqueuedAt: 10,
      })

    // 1. phase-1 save 抛错（enqueueRetryOnFailure=false）：ch1 转死信，ch2 重新调度，且 Phase C 读到空白队列
    fsMocks.files.set(retryFile, `${mkLine(1, 2)}\n${mkLine(2, 1)}\n`)
    fsMocks.writeFileAtomic.mockImplementation(async (p: string, content: string) => {
      if (p === PROMOTIONS_JSON) {
        fsMocks.files.set(retryFile, "   \n")
        throw new Error("disk full phase1")
      }
      fsMocks.files.set(p, content)
    })
    const dummySink: CapabilitySink = {
      write: async (_pp, rec) => ({ entryId: `e-${rec.sourceRef.chapterNumber}`, hash: "h" }),
      reset: async () => {},
      fingerprint: async () => "fp",
    }
    const resPhase1 = await replayPromotionRetryQueue(PROJECT, dummySink, { now: 1000, maxAttempts: 3 })
    expect(resPhase1.failed).toBe(2)
    expect(resPhase1.deadLettered).toBe(1)
    expect(resPhase1.remaining).toBe(1)

    // 2. phase-1 save 成功、sink.write 成功、phase-3 targetRef.entryId save 抛错（enqueueRetryOnFailure=false）
    resetStatefulFs()
    fsMocks.files.set(retryFile, `${mkLine(3, 1)}\n`)
    let promoSaves = 0
    fsMocks.writeFileAtomic.mockImplementation(async (p: string, content: string) => {
      if (p === PROMOTIONS_JSON) {
        promoSaves += 1
        if (promoSaves === 2) throw new Error("disk full phase3")
      }
      fsMocks.files.set(p, content)
    })
    const resPhase3 = await replayPromotionRetryQueue(PROJECT, dummySink, { now: 1000, maxAttempts: 3 })
    expect(resPhase3.attempted).toBe(1)
    expect(resPhase3.failed).toBe(1)
  })
})
