// SPDX-License-Identifier: MIT

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { EmbeddingConfig } from "@/stores/wiki-store"
import type { FileNode } from "@/types/wiki"

const mocks = vi.hoisted(() => ({
  readFile: vi.fn<(path: string) => Promise<string>>(),
  listDirectory: vi.fn<(path: string) => Promise<FileNode[]>>(),
  invokeTyped: vi.fn(),
  getRustAirGapMode: vi.fn<() => Promise<boolean>>(),
  embedPage: vi.fn(),
  triggerIdleCompaction: vi.fn(),
  warn: vi.fn(),
}))

vi.mock("@/commands/fs", () => ({
  readFile: (path: string) => mocks.readFile(path),
  listDirectory: (path: string) => mocks.listDirectory(path),
}))

vi.mock("@/lib/tauri-ipc-contracts.generated", () => ({
  invokeTyped: (...args: unknown[]) => mocks.invokeTyped(...args),
}))

vi.mock("@/lib/tauri-fetch", () => ({
  getRustAirGapMode: () => mocks.getRustAirGapMode(),
}))

vi.mock("./embedding", () => ({
  embedPage: (...args: unknown[]) => mocks.embedPage(...args),
  triggerIdleCompaction: (...args: unknown[]) => mocks.triggerIdleCompaction(...args),
}))

vi.mock("@/lib/utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/utils")>()
  return {
    ...actual,
    logger: {
      ...actual.logger,
      warn: (...args: unknown[]) => mocks.warn(...args),
    },
  }
})

import {
  appendManifestChunkEntries,
  backfillMissingPages,
  runStartupReconcileWithDriftRepair,
  scheduleIdleVectorCompaction,
  upsertPageChunksAllowingDimRebuild,
  type ExpectedChunkInputWire,
  type VectorReconcileReport,
} from "./embedding-reconcile-helper"

function makeEmbeddingConfig(overrides: Partial<EmbeddingConfig> = {}): EmbeddingConfig {
  return {
    enabled: true,
    endpoint: "http://127.0.0.1:1234/v1/embeddings",
    apiKey: "sk-local",
    model: "bge-m3",
    ...overrides,
  }
}

function makeReport(overrides: Partial<VectorReconcileReport> = {}): VectorReconcileReport {
  return {
    upserted_pages: [],
    deleted_pages: [],
    unchanged_pages: [],
    failed_pages: [],
    drifted: 0,
    pending_consumed: 0,
    skipped: false,
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.getRustAirGapMode.mockResolvedValue(false)
  mocks.embedPage.mockResolvedValue(undefined)
  mocks.triggerIdleCompaction.mockResolvedValue({ compacted: true })
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe("appendManifestChunkEntries", () => {
  it("appends lightweight zero-vector entries and leaves manifest unchanged for empty rows", () => {
    const manifest: ExpectedChunkInputWire[] = []
    appendManifestChunkEntries(manifest, "empty-page", [])
    expect(manifest).toEqual([])

    appendManifestChunkEntries(manifest, "ch-01", [{ chunkIndex: 0 }, { chunkIndex: 2 }])
    expect(manifest).toEqual([
      { page_id: "ch-01", chunk_index: 0, chunk_text: "", heading_path: "", embedding: [] },
      { page_id: "ch-01", chunk_index: 2, chunk_text: "", heading_path: "", embedding: [] },
    ])
  })
})

describe("upsertPageChunksAllowingDimRebuild", () => {
  const sampleRows = [
    { chunkIndex: 0, chunkText: "alpha", headingPath: "# A", embedding: [0.1, 0.25] },
    { chunkIndex: 1, chunkText: "beta", headingPath: "# A > B", embedding: [0.3, 0.75] },
  ]

  it("succeeds directly without invoking reconcile when upsertChunks resolves", async () => {
    const upsertChunks = vi.fn().mockResolvedValue(undefined)
    await upsertPageChunksAllowingDimRebuild("/proj", "p1", sampleRows, upsertChunks)
    expect(upsertChunks).toHaveBeenCalledWith("/proj", "p1", sampleRows)
    expect(mocks.invokeTyped).not.toHaveBeenCalled()
  })

  it("rethrows non-dimension errors from upsertChunks without calling reconcile", async () => {
    const upsertChunks = vi.fn().mockRejectedValue(new Error("permission denied"))
    await expect(
      upsertPageChunksAllowingDimRebuild("/proj", "p1", sampleRows, upsertChunks),
    ).rejects.toThrow("permission denied")
    expect(mocks.invokeTyped).not.toHaveBeenCalled()
    expect(mocks.warn).not.toHaveBeenCalled()
  })

  it("rebuilds table via vector_run_startup_reconcile with fround embeddings on Float16/Float32 dim mismatch", async () => {
    const upsertFloat16 = vi
      .fn()
      .mockRejectedValue(new Error("Vector dim 768 does not match existing Float16 table dim 1024"))
    mocks.invokeTyped.mockResolvedValue(makeReport())

    await upsertPageChunksAllowingDimRebuild("/proj", "p1", sampleRows, upsertFloat16)

    expect(mocks.warn).toHaveBeenCalledWith(
      "Embedding",
      "向量维度与现有表不一致，触发单页原子重建表结构",
      expect.objectContaining({ pageId: "p1" }),
    )
    expect(mocks.invokeTyped).toHaveBeenCalledWith("vector_run_startup_reconcile", {
      projectPath: "/proj",
      expected: [
        {
          page_id: "p1",
          chunk_index: 0,
          chunk_text: "alpha",
          heading_path: "# A",
          embedding: [Math.fround(0.1), Math.fround(0.25)],
        },
        {
          page_id: "p1",
          chunk_index: 1,
          chunk_text: "beta",
          heading_path: "# A > B",
          embedding: [Math.fround(0.3), Math.fround(0.75)],
        },
      ],
    })

    const upsertFloat32 = vi
      .fn()
      .mockRejectedValue(new Error("DOES NOT MATCH EXISTING Float32 table dim 1536"))
    await upsertPageChunksAllowingDimRebuild("/proj", "p2", [sampleRows[0]], upsertFloat32)
    expect(mocks.invokeTyped).toHaveBeenCalledTimes(2)
  })
})

describe("runStartupReconcileWithDriftRepair", () => {
  it("returns initial report immediately when failed_pages is empty or missing", async () => {
    const reportEmpty = makeReport({ unchanged_pages: ["p1"] })
    mocks.invokeTyped.mockResolvedValueOnce(reportEmpty)
    const repairPage = vi.fn()

    const out1 = await runStartupReconcileWithDriftRepair({
      projectPath: "/proj",
      expected: [],
      pagePathById: new Map([["p1", "/proj/wiki/p1.md"]]),
      repairPage,
    })
    expect(out1).toEqual({ status: "ran", report: reportEmpty })
    expect(repairPage).not.toHaveBeenCalled()

    const malformedReport = { ...makeReport(), failed_pages: undefined } as unknown as VectorReconcileReport
    mocks.invokeTyped.mockResolvedValueOnce(malformedReport)
    const out2 = await runStartupReconcileWithDriftRepair({
      projectPath: "/proj",
      expected: [],
      pagePathById: new Map([["p1", "/proj/wiki/p1.md"]]),
      repairPage,
    })
    expect(out2).toEqual({ status: "ran", report: malformedReport })
    expect(repairPage).not.toHaveBeenCalled()
  })

  it("skips drift repair when signal is already aborted or no failed_pages exist in pagePathById", async () => {
    const report = makeReport({ failed_pages: ["p1"], drifted: 1 })
    mocks.invokeTyped.mockResolvedValueOnce(report)
    const ac = new AbortController()
    ac.abort()
    const repairPage = vi.fn()

    const abortedOut = await runStartupReconcileWithDriftRepair({
      projectPath: "/proj",
      expected: [],
      pagePathById: new Map([["p1", "/proj/wiki/p1.md"]]),
      signal: ac.signal,
      repairPage,
    })
    expect(abortedOut).toEqual({ status: "ran", report })
    expect(repairPage).not.toHaveBeenCalled()

    const reportUnknown = makeReport({ failed_pages: ["deleted-elsewhere"], drifted: 1 })
    mocks.invokeTyped.mockResolvedValueOnce(reportUnknown)
    const unknownOut = await runStartupReconcileWithDriftRepair({
      projectPath: "/proj",
      expected: [],
      pagePathById: new Map([["p1", "/proj/wiki/p1.md"]]),
      repairPage,
    })
    expect(unknownOut).toEqual({ status: "ran", report: reportUnknown })
    expect(repairPage).not.toHaveBeenCalled()
  })

  it("repairs drifted pages, replaces multi-chunk manifest entries while keeping unaffected pages, and runs second reconcile", async () => {
    const expected: ExpectedChunkInputWire[] = []
    appendManifestChunkEntries(expected, "keep-me", [{ chunkIndex: 0 }])
    appendManifestChunkEntries(expected, "drift-ok", [{ chunkIndex: 0 }, { chunkIndex: 1 }])
    appendManifestChunkEntries(expected, "drift-null", [{ chunkIndex: 0 }])
    appendManifestChunkEntries(expected, "drift-throw", [{ chunkIndex: 0 }])

    const initialReport = makeReport({
      failed_pages: ["drift-ok", "drift-ok", "drift-null", "drift-throw", "not-in-map"],
      drifted: 3,
    })
    const settledReport = makeReport({
      unchanged_pages: ["keep-me", "drift-ok"],
      failed_pages: ["drift-null", "drift-throw"],
      drifted: 2,
    })
    mocks.invokeTyped.mockResolvedValueOnce(initialReport).mockResolvedValueOnce(settledReport)

    const repairPage = vi.fn(async (pageId: string) => {
      if (pageId === "drift-ok") return [0, 1, 2]
      if (pageId === "drift-null") return null
      throw new Error("embed quota")
    })

    const outcome = await runStartupReconcileWithDriftRepair({
      projectPath: "/proj",
      expected,
      pagePathById: new Map([
        ["keep-me", "/proj/wiki/keep-me.md"],
        ["drift-ok", "/proj/wiki/drift-ok.md"],
        ["drift-null", "/proj/wiki/drift-null.md"],
        ["drift-throw", "/proj/wiki/drift-throw.md"],
      ]),
      repairPage,
    })

    expect(outcome).toEqual({ status: "ran", report: settledReport })
    expect(repairPage).toHaveBeenCalledTimes(3)
    expect(mocks.warn).toHaveBeenCalledWith(
      "Embedding",
      "漂移页定向重嵌补写失败",
      expect.objectContaining({ pageId: "drift-throw", error: "embed quota" }),
    )
    expect(mocks.invokeTyped).toHaveBeenCalledTimes(2)
    const secondCall = mocks.invokeTyped.mock.calls[1]
    expect(secondCall[0]).toBe("vector_run_startup_reconcile")
    const secondPayload = secondCall[1] as { expected: ExpectedChunkInputWire[] }
    expect(secondPayload.expected.map((e) => `${e.page_id}:${e.chunk_index}`)).toEqual([
      "keep-me:0",
      "drift-ok:0",
      "drift-ok:1",
      "drift-ok:2",
      "drift-null:0",
      "drift-throw:0",
    ])
  })

  it("returns initial report without second reconcile when all repairs return empty/null or abort mid-flight", async () => {
    const initialReport = makeReport({ failed_pages: ["p1", "p2"], drifted: 2 })
    mocks.invokeTyped.mockResolvedValueOnce(initialReport)

    const emptyRepair = vi.fn(async () => [] as number[])
    const outEmpty = await runStartupReconcileWithDriftRepair({
      projectPath: "/proj",
      expected: [],
      pagePathById: new Map([
        ["p1", "/proj/wiki/p1.md"],
        ["p2", "/proj/wiki/p2.md"],
      ]),
      repairPage: emptyRepair,
    })
    expect(outEmpty).toEqual({ status: "ran", report: initialReport })
    expect(mocks.invokeTyped).toHaveBeenCalledTimes(1)

    // Mid-flight abort: 1st repair succeeds and aborts signal -> skips remaining items & skips 2nd reconcile
    const ac = new AbortController()
    const reportAbort = makeReport({
      failed_pages: ["p1", "p2", "p3", "p4", "p5", "p6"],
      drifted: 6,
    })
    mocks.invokeTyped.mockResolvedValueOnce(reportAbort)
    const abortingRepair = vi.fn(async (pageId: string) => {
      if (pageId === "p1") {
        ac.abort()
      }
      return [0]
    })
    const outAbort = await runStartupReconcileWithDriftRepair({
      projectPath: "/proj",
      expected: [{ page_id: "p1", chunk_index: 0, chunk_text: "", heading_path: "", embedding: [] }],
      pagePathById: new Map([
        ["p1", "/proj/wiki/p1.md"],
        ["p2", "/proj/wiki/p2.md"],
        ["p3", "/proj/wiki/p3.md"],
        ["p4", "/proj/wiki/p4.md"],
        ["p5", "/proj/wiki/p5.md"],
        ["p6", "/proj/wiki/p6.md"],
      ]),
      signal: ac.signal,
      repairPage: abortingRepair,
    })
    expect(outAbort).toEqual({ status: "ran", report: reportAbort })
    expect(mocks.invokeTyped).toHaveBeenCalledTimes(2) // only initial calls for the two sub-cases
  })

  it("caps drift repair candidates at 50 pages and returns failed outcome when reconcile IPC throws", async () => {
    const pagePathById = new Map<string, string>()
    const failedPages: string[] = []
    for (let i = 1; i <= 55; i += 1) {
      const id = `page-${i}`
      pagePathById.set(id, `/proj/wiki/${id}.md`)
      failedPages.push(id)
    }
    mocks.invokeTyped
      .mockResolvedValueOnce(makeReport({ failed_pages: failedPages, drifted: 55 }))
      .mockRejectedValueOnce(new Error("second reconcile crashed"))

    const repairPage = vi.fn(async () => [0])
    const outFailed = await runStartupReconcileWithDriftRepair({
      projectPath: "/proj",
      expected: [{ page_id: "page-1", chunk_index: 0, chunk_text: "", heading_path: "", embedding: [] }],
      pagePathById,
      repairPage,
    })

    expect(repairPage).toHaveBeenCalledTimes(50)
    expect(outFailed).toEqual({ status: "failed", error: "second reconcile crashed" })
    expect(mocks.warn).toHaveBeenCalledWith(
      "Embedding",
      "vector_run_startup_reconcile 执行失败",
      { error: "second reconcile crashed" },
    )
  })
})

describe("backfillMissingPages", () => {
  it("short-circuits for aborted, disabled config, offlineMode, and air_gap guards", async () => {
    const ac = new AbortController()
    ac.abort()
    expect(
      await backfillMissingPages({
        projectPath: "/proj",
        missingPageIds: ["a"],
        embeddingConfig: makeEmbeddingConfig(),
        signal: ac.signal,
      }),
    ).toEqual({ attempted: 0, succeeded: 0, failed: 0, skippedReason: "aborted" })

    expect(
      await backfillMissingPages({
        projectPath: "/proj",
        missingPageIds: ["a"],
        embeddingConfig: makeEmbeddingConfig({ enabled: false }),
      }),
    ).toEqual({ attempted: 0, succeeded: 0, failed: 0, skippedReason: "disabled" })

    expect(
      await backfillMissingPages({
        projectPath: "/proj",
        missingPageIds: ["a"],
        embeddingConfig: makeEmbeddingConfig({ model: "   " }),
      }),
    ).toEqual({ attempted: 0, succeeded: 0, failed: 0, skippedReason: "disabled" })

    expect(
      await backfillMissingPages({
        projectPath: "/proj",
        missingPageIds: ["a"],
        embeddingConfig: makeEmbeddingConfig({ endpoint: "" }),
      }),
    ).toEqual({ attempted: 0, succeeded: 0, failed: 0, skippedReason: "disabled" })

    expect(
      await backfillMissingPages({
        projectPath: "/proj",
        missingPageIds: ["a"],
        embeddingConfig: makeEmbeddingConfig(),
        offlineMode: true,
      }),
    ).toEqual({ attempted: 0, succeeded: 0, failed: 0, skippedReason: "offline" })

    // Default getRustAirGapMode returns true
    mocks.getRustAirGapMode.mockResolvedValueOnce(true)
    expect(
      await backfillMissingPages({
        projectPath: "/proj",
        missingPageIds: ["a"],
        embeddingConfig: makeEmbeddingConfig(),
      }),
    ).toEqual({ attempted: 0, succeeded: 0, failed: 0, skippedReason: "air_gap" })

    // Signal aborted while awaiting isAirGapEnabled
    const ac2 = new AbortController()
    expect(
      await backfillMissingPages({
        projectPath: "/proj",
        missingPageIds: ["a"],
        embeddingConfig: makeEmbeddingConfig(),
        signal: ac2.signal,
        isAirGapEnabled: async () => {
          ac2.abort()
          return false
        },
      }),
    ).toEqual({ attempted: 0, succeeded: 0, failed: 0, skippedReason: "aborted" })
  })

  it("returns empty when all missingPageIds are blank/excluded or tree is unavailable or no targets match", async () => {
    expect(
      await backfillMissingPages({
        projectPath: "/proj",
        missingPageIds: ["", "index", "timeline", "chapter-snapshots"],
        embeddingConfig: makeEmbeddingConfig(),
      }),
    ).toEqual({ attempted: 0, succeeded: 0, failed: 0, skippedReason: "empty" })

    // Default listActiveWikiTreeForBackfill: both wiki/ and QM/ throw -> returns null -> empty
    mocks.listDirectory
      .mockRejectedValueOnce(new Error("no wiki dir"))
      .mockRejectedValueOnce(new Error("no QM dir"))
    expect(
      await backfillMissingPages({
        projectPath: "C:\\novel\\proj\\",
        missingPageIds: ["hero"],
        embeddingConfig: makeEmbeddingConfig(),
      }),
    ).toEqual({ attempted: 0, succeeded: 0, failed: 0, skippedReason: "empty" })
    expect(mocks.listDirectory).toHaveBeenNthCalledWith(1, "C:/novel/proj/wiki")
    expect(mocks.listDirectory).toHaveBeenNthCalledWith(2, "C:/novel/proj/QM")
    expect(mocks.warn).toHaveBeenCalledTimes(2)

    // Abort while listing tree
    const ac = new AbortController()
    expect(
      await backfillMissingPages({
        projectPath: "/proj",
        missingPageIds: ["hero"],
        embeddingConfig: makeEmbeddingConfig(),
        signal: ac.signal,
        listWikiTree: async () => {
          ac.abort()
          return [{ name: "hero.md", path: "/proj/wiki/hero.md", is_dir: false }]
        },
      }),
    ).toEqual({ attempted: 0, succeeded: 0, failed: 0, skippedReason: "aborted" })

    // Tree exists but missingPageIds do not match any indexable markdown node
    expect(
      await backfillMissingPages({
        projectPath: "/proj",
        missingPageIds: ["missing-one"],
        embeddingConfig: makeEmbeddingConfig(),
        listWikiTree: async () => [
          {
            name: "memory",
            path: "/proj/wiki/memory",
            is_dir: true,
            children: [{ name: "missing-one.md", path: "/proj/wiki/memory/missing-one.md", is_dir: false }],
          },
          { name: "missing-one.draft.md", path: "/proj/wiki/missing-one.draft.md", is_dir: false },
          { name: "missing-one.txt", path: "/proj/wiki/missing-one.txt", is_dir: false },
          { name: "empty-dir", path: "/proj/wiki/empty-dir", is_dir: true },
        ],
      }),
    ).toEqual({ attempted: 0, succeeded: 0, failed: 0, skippedReason: "empty" })
  })

  it("falls back from empty wiki/ to QM/, deduplicates tree nodes, parses frontmatter title, and uses default readFile + embedPage", async () => {
    mocks.listDirectory.mockResolvedValueOnce([]).mockResolvedValueOnce([
      {
        name: "entities",
        path: "/proj/QM/entities",
        is_dir: true,
        children: [
          { name: "hero.md", path: "/proj/QM/entities/hero.md", is_dir: false },
          { name: "villain.md", path: "/proj/QM/entities/villain.md", is_dir: false },
        ],
      },
      {
        name: "other",
        path: "/proj/QM/other",
        is_dir: true,
        children: [
          // Duplicate id should keep the first path (/proj/QM/entities/hero.md)
          { name: "hero.md", path: "/proj/QM/other/hero.md", is_dir: false },
          { name: "index.md", path: "/proj/QM/other/index.md", is_dir: false },
        ],
      },
    ])
    mocks.readFile.mockImplementation(async (filePath: string) => {
      if (filePath === "/proj/QM/entities/hero.md") {
        return "---\ntitle:  林渊  \n---\n正文内容"
      }
      return "# 无 Frontmatter 标题\n正文"
    })

    const cfg = makeEmbeddingConfig()
    const res = await backfillMissingPages({
      projectPath: "/proj///",
      missingPageIds: ["hero", "hero", "villain"],
      embeddingConfig: cfg,
      concurrency: 1,
      yieldMs: 0,
    })

    expect(mocks.embedPage.mock.calls.length).toBe(2)
    expect(mocks.warn.mock.calls).toEqual([])
    expect(res).toEqual({ attempted: 2, succeeded: 2, failed: 0 })
    expect(mocks.embedPage).toHaveBeenCalledWith(
      "/proj",
      "hero",
      "林渊",
      "---\ntitle:  林渊  \n---\n正文内容",
      cfg,
    )
    expect(mocks.embedPage).toHaveBeenCalledWith(
      "/proj",
      "villain",
      "villain",
      "# 无 Frontmatter 标题\n正文",
      cfg,
    )
  })

  it("handles read/embed errors, wiki/ direct hit, yieldMs timer + abort during yield, and abort after readContent", async () => {
    vi.useFakeTimers()
    mocks.listDirectory.mockResolvedValueOnce([
      { name: "p1.md", path: "/proj/wiki/p1.md", is_dir: false },
      { name: "p2.md", path: "/proj/wiki/p2.md", is_dir: false },
      { name: "p3.md", path: "/proj/wiki/p3.md", is_dir: false },
    ])

    const embedSinglePage = vi.fn(async (_pp: string, pageId: string) => {
      if (pageId === "p2") throw new Error("upstream 503")
    })
    const readPageContent = vi.fn(async (filePath: string) => `content:${filePath}`)

    const promise = backfillMissingPages({
      projectPath: "/proj",
      missingPageIds: ["p1", "p2", "p3"],
      embeddingConfig: makeEmbeddingConfig(),
      maxPages: 100,
      concurrency: 1,
      yieldMs: 50,
      readPageContent,
      embedSinglePage,
    })

    await vi.advanceTimersByTimeAsync(200)
    const res = await promise
    expect(res).toEqual({ attempted: 3, succeeded: 2, failed: 1 })
    expect(mocks.warn).toHaveBeenCalledWith(
      "Embedding",
      "missing_pages 后台补嵌失败（非阻断）",
      { pageId: "p2", error: "upstream 503" },
    )

    // Abort during waitAbortable yield window between p1 and p2
    const acYield = new AbortController()
    const embedYield = vi.fn(async () => undefined)
    const yieldPromise = backfillMissingPages({
      projectPath: "/proj",
      missingPageIds: ["p1", "p2"],
      embeddingConfig: makeEmbeddingConfig(),
      concurrency: 1,
      yieldMs: 500,
      signal: acYield.signal,
      listWikiTree: async () => [
        { name: "p1.md", path: "/proj/wiki/p1.md", is_dir: false },
        { name: "p2.md", path: "/proj/wiki/p2.md", is_dir: false },
      ],
      readPageContent: async () => "ok",
      embedSinglePage: embedYield,
    })
    await vi.advanceTimersByTimeAsync(10)
    acYield.abort()
    const yieldRes = await yieldPromise
    expect(yieldRes).toEqual({ attempted: 1, succeeded: 1, failed: 0 })

    // Abort while reading page content -> returns before calling embedSinglePage
    const acRead = new AbortController()
    const embedAfterRead = vi.fn(async () => undefined)
    const readAbortRes = await backfillMissingPages({
      projectPath: "/proj",
      missingPageIds: ["p1"],
      embeddingConfig: makeEmbeddingConfig(),
      concurrency: 1,
      yieldMs: 50,
      signal: acRead.signal,
      listWikiTree: async () => [{ name: "p1.md", path: "/proj/wiki/p1.md", is_dir: false }],
      readPageContent: async () => {
        acRead.abort()
        return "body"
      },
      embedSinglePage: embedAfterRead,
    })
    expect(readAbortRes).toEqual({ attempted: 1, succeeded: 0, failed: 0 })
    expect(embedAfterRead).not.toHaveBeenCalled()

    // Default maxPages, concurrency (2), and yieldMs (120ms) with injected embedSinglePage
    const defaultEmbed = vi.fn(async () => undefined)
    const defaultPromise = backfillMissingPages({
      projectPath: "/proj",
      missingPageIds: ["d1", "d2"],
      embeddingConfig: makeEmbeddingConfig(),
      listWikiTree: async () => [
        { name: "d1.md", path: "/proj/wiki/d1.md", is_dir: false },
        { name: "d2.md", path: "/proj/wiki/d2.md", is_dir: false },
      ],
      readPageContent: async () => "default body",
      embedSinglePage: defaultEmbed,
    })
    await vi.advanceTimersByTimeAsync(200)
    expect(await defaultPromise).toEqual({ attempted: 2, succeeded: 2, failed: 0 })
    expect(defaultEmbed).toHaveBeenCalledTimes(2)
  })
})

describe("scheduleIdleVectorCompaction", () => {
  it("resolves false immediately when signal is already aborted and cancel is idempotent", async () => {
    const ac = new AbortController()
    ac.abort()
    const runCompaction = vi.fn()
    const handle = scheduleIdleVectorCompaction({
      projectPath: "/proj",
      signal: ac.signal,
      runCompaction,
    })
    handle.cancel()
    expect(await handle.promise).toBe(false)
    expect(runCompaction).not.toHaveBeenCalled()
  })

  it("executes default triggerIdleCompaction after delay when requestIdleCallback is unavailable", async () => {
    vi.useFakeTimers()
    vi.stubGlobal("window", {})
    const handle = scheduleIdleVectorCompaction({
      projectPath: "/proj",
    })
    await vi.advanceTimersByTimeAsync(14_999)
    expect(mocks.triggerIdleCompaction).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1)
    expect(await handle.promise).toBe(true)
    expect(mocks.triggerIdleCompaction).toHaveBeenCalledWith("/proj")
  })

  it("schedules via window.requestIdleCallback and supports cancel/abort before timer and during idle wait", async () => {
    vi.useFakeTimers()
    const idleCallbacks = new Map<number, () => void>()
    let nextIdleId = 10
    const requestIdleCallback = vi.fn((cb: () => void) => {
      const id = nextIdleId++
      idleCallbacks.set(id, cb)
      return id
    })
    const cancelIdleCallback = vi.fn((id: number) => {
      idleCallbacks.delete(id)
    })
    vi.stubGlobal("window", { requestIdleCallback, cancelIdleCallback })

    // 1. Happy path through requestIdleCallback
    const runOk = vi.fn().mockResolvedValue(undefined)
    const h1 = scheduleIdleVectorCompaction({
      projectPath: "/proj-1",
      delayMs: 100,
      runCompaction: runOk,
    })
    await vi.advanceTimersByTimeAsync(100)
    expect(requestIdleCallback).toHaveBeenCalledWith(expect.any(Function), { timeout: 5_000 })
    expect(runOk).not.toHaveBeenCalled()
    idleCallbacks.get(10)?.()
    expect(await h1.promise).toBe(true)
    expect(runOk).toHaveBeenCalledWith("/proj-1")

    // 2. Cancel before delayMs fires
    const runNever = vi.fn()
    const h2 = scheduleIdleVectorCompaction({
      projectPath: "/proj-2",
      delayMs: 200,
      runCompaction: runNever,
    })
    h2.cancel()
    h2.cancel()
    await vi.advanceTimersByTimeAsync(300)
    expect(await h2.promise).toBe(false)
    expect(runNever).not.toHaveBeenCalled()

    // 3. Cancel while waiting in requestIdleCallback -> invokes cancelIdleCallback
    const h3 = scheduleIdleVectorCompaction({
      projectPath: "/proj-3",
      delayMs: 50,
      runCompaction: runNever,
    })
    await vi.advanceTimersByTimeAsync(50)
    h3.cancel()
    expect(cancelIdleCallback).toHaveBeenCalledWith(11)
    expect(await h3.promise).toBe(false)

    // 4. AbortSignal fires while waiting in requestIdleCallback
    const ac = new AbortController()
    const h4 = scheduleIdleVectorCompaction({
      projectPath: "/proj-4",
      delayMs: 50,
      signal: ac.signal,
      runCompaction: runNever,
    })
    await vi.advanceTimersByTimeAsync(50)
    ac.abort()
    expect(cancelIdleCallback).toHaveBeenCalledWith(12)
    expect(await h4.promise).toBe(false)
  })

  it("handles missing cancelIdleCallback, late callback after cancel, and compaction errors gracefully", async () => {
    vi.useFakeTimers()
    const capturedCbs: Array<() => void> = []
    vi.stubGlobal("window", {
      requestIdleCallback: (cb: () => void) => {
        capturedCbs.push(cb)
        return 77
      },
    })

    // Cancel without window.cancelIdleCallback present, then manually fire stale callback
    const runNever = vi.fn()
    const hCancel = scheduleIdleVectorCompaction({
      projectPath: "/proj-stale",
      delayMs: 20,
      runCompaction: runNever,
    })
    await vi.advanceTimersByTimeAsync(20)
    hCancel.cancel()
    capturedCbs[0]?.()
    expect(await hCancel.promise).toBe(false)
    expect(runNever).not.toHaveBeenCalled()

    // Compaction throws error -> logs warn and resolves false
    vi.stubGlobal("window", undefined)
    const runFail = vi.fn().mockRejectedValue(new Error("lancedb locked"))
    const hFail = scheduleIdleVectorCompaction({
      projectPath: "/proj-err",
      delayMs: 10,
      runCompaction: runFail,
    })
    await vi.advanceTimersByTimeAsync(10)
    expect(await hFail.promise).toBe(false)
    expect(mocks.warn).toHaveBeenCalledWith(
      "Embedding",
      "空闲向量压实失败（非阻断）",
      { projectPath: "/proj-err", error: "lancedb locked" },
    )
  })
})
