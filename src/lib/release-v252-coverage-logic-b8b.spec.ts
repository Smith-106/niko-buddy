// SPDX-License-Identifier: GPL-3.0-only

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  isTauri: vi.fn(() => true),
  upsertWikiFtsNative: vi.fn(),
  deleteWikiFtsNative: vi.fn(),
  getHttpFetch: vi.fn(),
  ensureCloudAiConsentForUrl: vi.fn(async (..._args: unknown[]) => undefined),
  resolveEmbeddingOfflineMode: vi.fn((..._args: unknown[]) => false),
}))

vi.mock("@/lib/platform", () => ({
  isTauri: () => mocks.isTauri(),
}))

vi.mock("@/lib/novel/kernel", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/kernel")>()
  return {
    ...actual,
    upsertWikiFtsNative: (...args: unknown[]) => mocks.upsertWikiFtsNative(...args),
    deleteWikiFtsNative: (...args: unknown[]) => mocks.deleteWikiFtsNative(...args),
  }
})

vi.mock("@/lib/tauri-fetch", () => ({
  getHttpFetch: () => mocks.getHttpFetch(),
}))

vi.mock("@/lib/privacy-consent", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/privacy-consent")>()
  return {
    ...actual,
    ensureCloudAiConsentForUrl: (...args: unknown[]) => mocks.ensureCloudAiConsentForUrl(...args),
  }
})

vi.mock("@/lib/embedding-http-attempt", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/embedding-http-attempt")>()
  return {
    ...actual,
    resolveEmbeddingOfflineMode: (...args: unknown[]) => mocks.resolveEmbeddingOfflineMode(...args),
  }
})

import {
  clearWikiFtsSyncFailures,
  getWikiFtsSyncStats,
  retryFailedWikiFtsSync,
  startWikiFtsRetryScheduler,
  stopWikiFtsRetryScheduler,
  syncWikiFtsAfterDelete,
  syncWikiFtsAfterWrite,
} from "@/lib/wiki-fts-sync"
import {
  clearEmbeddingBatchCache,
  fetchEmbeddingsBatch,
  getEmbeddingBatchCacheSize,
} from "@/lib/embedding-batch"
import { CloudAiConsentDeclinedError } from "@/lib/privacy-consent"
import {
  ChapterAdoptionUnavailableError,
  createChapterWriteCoordinator,
} from "@/components/layout/preview-panel-helpers"
import type { EmbeddingConfig } from "@/types/app-config"

const EMB_CFG: EmbeddingConfig = {
  enabled: true,
  endpoint: "https://api.openai.com/v1",
  apiKey: "sk-test",
  model: "text-embedding-3-small",
  outputDimensionality: 2,
}

describe("v2.52.0 coverage logic batch 8b", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useRealTimers()
    stopWikiFtsRetryScheduler()
    clearWikiFtsSyncFailures()
    clearEmbeddingBatchCache()
    mocks.isTauri.mockReturnValue(true)
    mocks.resolveEmbeddingOfflineMode.mockReturnValue(false)
    mocks.ensureCloudAiConsentForUrl.mockResolvedValue(undefined)
  })

  afterEach(() => {
    stopWikiFtsRetryScheduler()
    clearWikiFtsSyncFailures()
    clearEmbeddingBatchCache()
    vi.useRealTimers()
  })

  it("covers wiki-fts-sync scheduler backoff, delete retry, timer clear, and empty retry", async () => {
    expect(await retryFailedWikiFtsSync("/proj")).toEqual({ attempted: 0, succeeded: 0, remaining: 0 })

    // Queue one write failure and one delete failure
    mocks.upsertWikiFtsNative.mockRejectedValueOnce(new Error("fts locked"))
    mocks.deleteWikiFtsNative.mockRejectedValueOnce(new Error("fts del fail"))
    await syncWikiFtsAfterWrite("/proj", ["/proj/wiki/a.md"])
    await syncWikiFtsAfterDelete("/proj", ["/proj/wiki/b.md"])
    expect(getWikiFtsSyncStats().pendingFailureCount).toBe(2)

    vi.useFakeTimers()
    // Next retry cycle fails again -> doubles backoff; then succeeds on subsequent tick
    mocks.upsertWikiFtsNative.mockRejectedValueOnce(new Error("still locked")).mockResolvedValueOnce(1)
    mocks.deleteWikiFtsNative.mockRejectedValueOnce(new Error("still del fail")).mockResolvedValueOnce(1)

    const stop = startWikiFtsRetryScheduler("/proj", {
      baseIntervalMs: 50,
      maxBackoffMs: 200,
      maxAttemptsPerEntry: 4,
    })
    await vi.advanceTimersByTimeAsync(10)
    await vi.advanceTimersByTimeAsync(120)
    expect(getWikiFtsSyncStats().pendingFailureCount).toBe(0)

    // Starting a new scheduler while stopped/restarted clears existing timer safely
    const stop2 = startWikiFtsRetryScheduler("/proj", { baseIntervalMs: 50 })
    stop()
    stop2()
    expect(clearWikiFtsSyncFailures("/proj")).toBe(0)
  })

  it("covers embedding-batch concurrent cache overwrite, timeoutMs=0, and consent error propagation", async () => {
    // Two concurrent batch fetches for same text hit writeCache duplicate-key delete branch (L74-75)
    let resolveFetch!: (v: unknown) => void
    const sharedFetchPromise = new Promise((res) => {
      resolveFetch = res
    })
    mocks.getHttpFetch.mockResolvedValue(async () => sharedFetchPromise)
    const p1 = fetchEmbeddingsBatch(["same-text"], EMB_CFG, { timeoutMs: 0 })
    const p2 = fetchEmbeddingsBatch(["same-text"], EMB_CFG, { timeoutMs: 0 })
    await Promise.resolve()
    await Promise.resolve()
    resolveFetch({
      ok: true,
      json: async () => ({ data: [{ index: 0, embedding: [0.6, 0.8] }] }),
    })
    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1[0]).toHaveLength(2)
    expect(r2[0]).toHaveLength(2)
    expect(getEmbeddingBatchCacheSize()).toBe(1)

    // Non-consent unexpected error on outer ensureCloudAiConsentForUrl rethrows (L224)
    clearEmbeddingBatchCache()
    mocks.ensureCloudAiConsentForUrl.mockRejectedValueOnce(new Error("storage broken"))
    await expect(fetchEmbeddingsBatch(["x1"], EMB_CFG)).rejects.toThrow("storage broken")

    // Outer consent passes, inner runBatchHttpPost throws CloudAiConsentDeclinedError (L122-123 & L233-234)
    mocks.ensureCloudAiConsentForUrl
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new CloudAiConsentDeclinedError("api.openai.com"))
    expect(await fetchEmbeddingsBatch(["x2"], EMB_CFG)).toEqual([undefined])

    // Outer consent passes, inner runBatchHttpPost consent throws unexpected error -> rethrows (L236)
    mocks.ensureCloudAiConsentForUrl
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("inner consent bug"))
    await expect(fetchEmbeddingsBatch(["x3"], EMB_CFG)).rejects.toThrow("inner consent bug")
  })

  it("covers preview-panel-helpers coordinator stale leases, listener-deferred release, and adoptionSettled fallback", async () => {
    const coord = createChapterWriteCoordinator()
    const path = "/proj/wiki/chapters/ch01.md"

    // Subscribe listener before adoption so releaseAdoption defers releaseAfterIo until unsubscribe
    const events: string[] = []
    const unsub = coord.subscribe(path, (evt) => {
      events.push(evt)
    })

    const owner = { id: "owner-1" }
    const began = coord.beginAdoption(path, owner)
    expect(began.ok).toBe(true)
    if (!began.ok || !began.lease) throw new Error("expected lease")
    const lease = began.lease

    await coord.runAdoption(lease, async () => "written")
    // Request release while listener is still subscribed -> sets releaseAfterIo=true
    coord.releaseAdoption(lease)
    // Unsubscribing last listener triggers deferred releaseCoordinatorAdoption (L612-613)
    unsub()
    expect(coord.isFenced(path)).toBe(false)

    // Stale lease paths: runAdoption, markAdoptionCommitted, runAdoptionReload, adoptionSettled
    await expect(coord.runAdoption(lease, async () => "late")).rejects.toBeInstanceOf(
      ChapterAdoptionUnavailableError,
    )
    coord.markAdoptionCommitted(lease)
    await expect(coord.runAdoptionReload(lease, async () => undefined)).rejects.toBeInstanceOf(
      ChapterAdoptionUnavailableError,
    )
    await expect(coord.adoptionSettled({ id: 9999, path, owner: { id: "ghost" } })).resolves.toBeUndefined()
  })
})
