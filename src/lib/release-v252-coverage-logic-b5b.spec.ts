// SPDX-License-Identifier: GPL-3.0-only

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  isTauri: vi.fn(() => true),
  upsertWikiFtsNative: vi.fn(),
  deleteWikiFtsNative: vi.fn(),
  invokeTyped: vi.fn(),
  saveReviewItems: vi.fn(),
  saveChatHistory: vi.fn(),
  clearPersistCaches: vi.fn(),
  reviewListeners: new Set<(s: { items: unknown[] }, p?: { items: unknown[] }) => void>(),
  chatListeners: new Set<(s: Record<string, unknown>, p?: Record<string, unknown>) => void>(),
  reviewState: { items: [] as unknown[] },
  chatState: {
    conversations: [] as unknown[],
    messages: [] as unknown[],
    streamingContents: {} as Record<string, string>,
    maxHistoryMessages: 50 as number | undefined,
  },
}))

vi.mock("@/lib/platform", () => ({
  isTauri: () => mocks.isTauri(),
}))

vi.mock("@/lib/novel/kernel", () => ({
  upsertWikiFtsNative: (...args: unknown[]) => mocks.upsertWikiFtsNative(...args),
  deleteWikiFtsNative: (...args: unknown[]) => mocks.deleteWikiFtsNative(...args),
}))

vi.mock("@/lib/tauri-ipc-contracts.generated", () => ({
  invokeTyped: (...args: unknown[]) => mocks.invokeTyped(...args),
}))

vi.mock("@/lib/persist", () => ({
  saveReviewItems: (...args: unknown[]) => mocks.saveReviewItems(...args),
  saveChatHistory: (...args: unknown[]) => mocks.saveChatHistory(...args),
  clearPersistCaches: () => mocks.clearPersistCaches(),
}))

vi.mock("@/lib/novel/host-port", () => ({
  getReviewStorePort: () => ({
    getState: () => mocks.reviewState,
    subscribe: (fn: (s: { items: unknown[] }, p?: { items: unknown[] }) => void) => {
      mocks.reviewListeners.add(fn)
      return () => {
        mocks.reviewListeners.delete(fn)
      }
    },
  }),
  getChatStorePort: () => ({
    getState: () => mocks.chatState,
    subscribe: (fn: (s: Record<string, unknown>, p?: Record<string, unknown>) => void) => {
      mocks.chatListeners.add(fn)
      return () => {
        mocks.chatListeners.delete(fn)
      }
    },
  }),
  getOptionalWikiState: () => ({ project: { path: "/proj/auto" } }),
}))

import {
  clearWikiFtsSyncFailures,
  getWikiFtsSyncFailures,
  retryFailedWikiFtsSync,
  startWikiFtsRetryScheduler,
  stopWikiFtsRetryScheduler,
  syncWikiFtsAfterDelete,
  syncWikiFtsAfterWrite,
} from "@/lib/wiki-fts-sync"
import {
  appendManifestChunkEntries,
  runStartupReconcileWithDriftRepair,
  upsertPageChunksAllowingDimRebuild,
  type ExpectedChunkInputWire,
} from "@/lib/embedding-reconcile-helper"
import {
  flushAutoSave,
  runWithAutoSaveSuspended,
  setupAutoSave,
} from "@/lib/auto-save"

describe("Batch 5B: mocked pure-logic coverage (wiki-fts-sync, embedding-reconcile-helper, auto-save)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.isTauri.mockReturnValue(true)
    mocks.reviewListeners.clear()
    mocks.chatListeners.clear()
    mocks.reviewState = { items: [] }
    mocks.chatState = {
      conversations: [],
      messages: [],
      streamingContents: {},
      maxHistoryMessages: 50,
    }
    mocks.saveReviewItems.mockResolvedValue(undefined)
    mocks.saveChatHistory.mockResolvedValue(undefined)
  })

  afterEach(() => {
    stopWikiFtsRetryScheduler()
    clearWikiFtsSyncFailures()
    vi.useRealTimers()
  })

  it("covers wiki-fts-sync scheduler backoff, exhaustion warning, retry grouping & non-unref timer", async () => {
    vi.useFakeTimers()
    mocks.upsertWikiFtsNative.mockRejectedValue(new Error("fts busy"))
    mocks.deleteWikiFtsNative.mockRejectedValue(new Error("fts del busy"))

    await syncWikiFtsAfterWrite("/proj/fts", ["a.md", "b.md"])
    await syncWikiFtsAfterDelete("/proj/fts", ["c.md"])
    expect(getWikiFtsSyncFailures("/proj/fts")).toHaveLength(3)

    // Empty project returns no-op stop fn
    const noopStop = startWikiFtsRetryScheduler("   ")
    noopStop()

    // Retry scheduler with maxAttemptsPerEntry=2: runs immediate cycle (attempts -> 2, exhausted), then schedules next tick
    const stop = startWikiFtsRetryScheduler("/proj/fts", {
      baseIntervalMs: 50,
      maxBackoffMs: 200,
      maxAttemptsPerEntry: 2,
    })
    await vi.advanceTimersByTimeAsync(10)
    // Next tick sees all entries exhausted (retryable=0, allEntries>0)
    await vi.advanceTimersByTimeAsync(150)

    // Now clear failures and tick again -> resets currentDelayMs & warnedExhaustedKeys
    expect(clearWikiFtsSyncFailures("/proj/fts")).toBe(3)
    await vi.advanceTimersByTimeAsync(150)
    stop()

    // Test retryFailedWikiFtsSync on empty queue + recovery
    expect(await retryFailedWikiFtsSync("/proj/fts")).toEqual({
      attempted: 0,
      succeeded: 0,
      remaining: 0,
    })

    // Add 2 entries for same (project, op), then succeed on retry
    await syncWikiFtsAfterWrite("/proj/fts2", ["x.md", "y.md"])
    mocks.upsertWikiFtsNative.mockResolvedValue({ ok: true })
    const retried = await retryFailedWikiFtsSync("/proj/fts2")
    expect(retried.attempted).toBe(2)
    expect(retried.succeeded).toBe(2)
    expect(retried.remaining).toBe(0)
  })

  it("covers embedding-reconcile-helper dim rebuild, drift repair, abort & error paths", async () => {
    const manifest: ExpectedChunkInputWire[] = []
    appendManifestChunkEntries(manifest, "p1", [{ chunkIndex: 0 }, { chunkIndex: 1 }])
    appendManifestChunkEntries(manifest, "p2", [{ chunkIndex: 0 }])
    expect(manifest).toHaveLength(3)

    // upsertPageChunksAllowingDimRebuild: non-dim error rethrows, dim mismatch triggers reconcile
    const nonDimUpsert = vi.fn().mockRejectedValue(new Error("disk full"))
    await expect(
      upsertPageChunksAllowingDimRebuild("/proj", "p1", [], nonDimUpsert),
    ).rejects.toThrow("disk full")

    const dimUpsert = vi.fn().mockRejectedValue(new Error("vector does not match existing Float16 table dim"))
    mocks.invokeTyped.mockResolvedValueOnce({ skipped: false, failed_pages: [] })
    await upsertPageChunksAllowingDimRebuild(
      "/proj",
      "p1",
      [{ chunkIndex: 0, chunkText: "t", headingPath: "h", embedding: [0.1, 0.2] }],
      dimUpsert,
    )
    expect(mocks.invokeTyped).toHaveBeenCalledWith(
      "vector_run_startup_reconcile",
      expect.objectContaining({ projectPath: "/proj" }),
    )

    // runStartupReconcileWithDriftRepair: failed_pages not in map -> returns initial report
    mocks.invokeTyped.mockResolvedValueOnce({
      upserted_pages: [],
      deleted_pages: [],
      unchanged_pages: [],
      failed_pages: ["unknown-page"],
      drifted: 1,
      pending_consumed: 0,
      skipped: false,
    })
    const resUnknown = await runStartupReconcileWithDriftRepair({
      projectPath: "/proj",
      expected: manifest,
      pagePathById: new Map([["p1", "/proj/p1.md"]]),
      repairPage: vi.fn(),
    })
    expect(resUnknown.status).toBe("ran")

    // failed_pages repair: one succeeds, one throws -> settled second reconcile
    mocks.invokeTyped
      .mockResolvedValueOnce({
        upserted_pages: [],
        deleted_pages: [],
        unchanged_pages: [],
        failed_pages: ["p1", "p2"],
        drifted: 2,
        pending_consumed: 0,
        skipped: false,
      })
      .mockResolvedValueOnce({
        upserted_pages: ["p1"],
        deleted_pages: [],
        unchanged_pages: [],
        failed_pages: [],
        drifted: 0,
        pending_consumed: 0,
        skipped: false,
      })
    const repairPage = vi.fn(async (pageId: string) => {
      if (pageId === "p2") throw new Error("read broken")
      return [0, 1, 2]
    })
    const resRepaired = await runStartupReconcileWithDriftRepair({
      projectPath: "/proj",
      expected: manifest,
      pagePathById: new Map([
        ["p1", "/proj/p1.md"],
        ["p2", "/proj/p2.md"],
      ]),
      repairPage,
    })
    expect(resRepaired.status).toBe("ran")
    expect(repairPage).toHaveBeenCalledTimes(2)

    // Signal aborted before repair finishes -> returns initialReport without second reconcile
    const ac = new AbortController()
    mocks.invokeTyped.mockResolvedValueOnce({
      upserted_pages: [],
      deleted_pages: [],
      unchanged_pages: [],
      failed_pages: ["p1"],
      drifted: 1,
      pending_consumed: 0,
      skipped: false,
    })
    const resAborted = await runStartupReconcileWithDriftRepair({
      projectPath: "/proj",
      expected: manifest,
      pagePathById: new Map([["p1", "/proj/p1.md"]]),
      signal: ac.signal,
      repairPage: async () => {
        ac.abort()
        return [0]
      },
    })
    expect(resAborted.status).toBe("ran")

    // Reconcile IPC failure -> status: "failed"
    mocks.invokeTyped.mockRejectedValueOnce(new Error("ipc offline"))
    const resFailed = await runStartupReconcileWithDriftRepair({
      projectPath: "/proj",
      expected: manifest,
      pagePathById: new Map(),
      repairPage: vi.fn(),
    })
    expect(resFailed.status).toBe("failed")
  })

  it("covers auto-save structural digest edge types, streaming checkpoint, skipChatWhileStreaming & error propagation", async () => {
    vi.useFakeTimers()
    const cleanup = setupAutoSave({ getProjectPath: () => "/proj/auto" })
    try {
      // Nested & non-primitive items exercise mixStructuralValue & itemDigestCache
      const deep: Record<string, unknown> = { a: 1 }
      let cur = deep
      for (let i = 0; i < 10; i += 1) {
        const next: Record<string, unknown> = { lvl: i, flag: i % 2 === 0, nil: null, undef: undefined }
        cur.child = next
        cur = next
      }
      mocks.reviewState = {
        items: [
          null,
          "raw-str",
          { id: "r1", extraArr: [1, true, false, null, undefined, deep], sym: Symbol("s") },
        ],
      }
      mocks.chatState = {
        conversations: [
          "raw-conv",
          { id: "c1", title: "对话1", createdAt: 1, updatedAt: 2, deAiMode: "off", inputDraft: "草稿" },
        ],
        messages: [{ id: "m1", role: "user", content: "hi" }],
        streamingContents: { c1: "streaming..." },
        maxHistoryMessages: undefined,
      }

      // Trigger chat subscription while streaming -> starts streaming checkpoint interval
      for (const listener of mocks.chatListeners) {
        listener(mocks.chatState, { ...mocks.chatState, streamingContents: {} })
      }
      await vi.advanceTimersByTimeAsync(10_500)
      expect(mocks.saveChatHistory).toHaveBeenCalledTimes(1)

      // Second tick with unchanged fingerprint skips save
      await vi.advanceTimersByTimeAsync(10_500)
      expect(mocks.saveChatHistory).toHaveBeenCalledTimes(1)

      // Streaming finishes before next tick -> clears interval
      mocks.chatState = { ...mocks.chatState, streamingContents: {} }
      await vi.advanceTimersByTimeAsync(10_500)

      // flushAutoSave with skipChatWhileStreaming + throwOnError
      mocks.chatState = { ...mocks.chatState, streamingContents: { c1: "still" } }
      mocks.saveReviewItems.mockRejectedValueOnce(new Error("review write fail"))
      await expect(
        flushAutoSave(
          { getProjectPath: () => "/proj/auto" },
          { skipChatWhileStreaming: true, throwOnError: true },
        ),
      ).rejects.toThrow("review write fail")

      // flushAutoSave during epoch reset mid-flight
      mocks.saveReviewItems.mockImplementationOnce(async () => {
        runWithAutoSaveSuspended(() => {})
      })
      await flushAutoSave({ getProjectPath: () => "/proj/auto" })

      // Review & chat subscriber error paths
      mocks.saveReviewItems.mockRejectedValueOnce(new Error("sub review err"))
      const nextReview = { items: [{ id: "r2", title: "new" }] }
      mocks.reviewState = nextReview
      for (const listener of mocks.reviewListeners) {
        listener(nextReview, { items: [] })
      }
      await vi.advanceTimersByTimeAsync(1_200)

      mocks.saveChatHistory.mockRejectedValueOnce(new Error("sub chat err"))
      const nextChat = {
        conversations: [{ id: "c1", title: "改名", createdAt: 1, updatedAt: 3, deAiMode: "on" }],
        messages: [{ id: "m2", role: "assistant", content: "ok" }],
        streamingContents: {},
        maxHistoryMessages: 50,
      }
      mocks.chatState = nextChat
      for (const listener of mocks.chatListeners) {
        listener(nextChat, { ...nextChat, conversations: [] })
      }
      await vi.advanceTimersByTimeAsync(2_200)
    } finally {
      cleanup()
    }
  })
})
