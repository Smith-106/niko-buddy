// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ChatMessage } from "@/lib/llm-providers"
import type { StreamCallbacks } from "@/lib/llm-client"
import type { LlmConfig } from "@/types/app-config"
import type { FileNode } from "@/types/wiki"
import type { ChapterSnapshot } from "../chapter/chapter-ingest"
import type { DeAiBatchDraftArtifact, DeAiBatchState } from "../de-ai-batch/types"
import type { FactCheckResult } from "../memory/fact-snapshot"
import type { FtsIndex, WikiFtsHit, WikiFtsStats } from "../fts-index"
import type { StructuralSignature } from "../planning/narrative-echo-detector"
import type { NovelSessionStatus } from "../novel-session-status"
import type { NumericFactFinding } from "../canon/numeric-fact-checker"
import type { NovelReviewResult } from "./review-adapter"
import type { Per1kTargetProfile } from "../character/voiceprint-target-profile"

interface VfsEntry {
  content: string
  mtimeMs?: number
}

interface VfsState {
  files: Map<string, VfsEntry>
  dirs: Map<string, FileNode[]>
  readErrors: Map<string, unknown>
  writeErrors: Map<string, unknown>
  listErrors: Map<string, unknown>
  mtimeErrors: Map<string, unknown>
  deleteErrors: Map<string, unknown>
  statusByProject: Map<string, NovelSessionStatus | null>
  statusWriteError: unknown
}

function normVfsPath(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "")
}

function makeEnoent(path: string): NodeJS.ErrnoException {
  const err: NodeJS.ErrnoException = new Error(`ENOENT: no such file or directory, open '${path}'`)
  err.code = "ENOENT"
  return err
}

const vfs = vi.hoisted((): VfsState => ({
  files: new Map<string, VfsEntry>(),
  dirs: new Map<string, FileNode[]>(),
  readErrors: new Map<string, unknown>(),
  writeErrors: new Map<string, unknown>(),
  listErrors: new Map<string, unknown>(),
  mtimeErrors: new Map<string, unknown>(),
  deleteErrors: new Map<string, unknown>(),
  statusByProject: new Map<string, NovelSessionStatus | null>(),
  statusWriteError: null,
}))

const fsMocks = vi.hoisted(() => ({
  readFile: vi.fn(),
  writeFile: vi.fn(),
  writeFileAtomic: vi.fn(),
  listDirectory: vi.fn(),
  createDirectory: vi.fn(),
  deleteFile: vi.fn(),
  fileExists: vi.fn(),
  getFileModifiedTime: vi.fn(),
  getFileSize: vi.fn(),
}))

const ftsNativeMocks = vi.hoisted(() => ({
  searchWikiFtsNative: vi.fn<
    (projectPath: string, query: string, topK?: number) => Promise<WikiFtsHit[] | null>
  >(),
  getWikiFtsStatsNative: vi.fn<(projectPath: string) => Promise<WikiFtsStats | null>>(),
}))

const llmStreamMocks = vi.hoisted(() => ({
  streamChatManaged: vi.fn(),
}))

const wikiFtsSyncMocks = vi.hoisted(() => ({
  syncWikiFtsAfterWrite: vi.fn<
    (projectPath: string, paths: readonly string[]) => Promise<void>
  >(),
}))

const deAiAdapterMocks = vi.hoisted(() => ({
  resolveUnifiedDeAiRuntime: vi.fn(),
}))

const reviewAdapterMocks = vi.hoisted(() => ({
  runAuditTriadPreflight: vi.fn<
    (
      projectPath: string,
      chapterNumber: number,
      opts?: { chapterText?: string },
    ) => Promise<NovelReviewResult[]>
  >(),
}))

const statusMocks = vi.hoisted(() => ({
  loadNovelSessionStatus: vi.fn(),
  updateNovelSessionStatus: vi.fn(),
  buildNextStatus: vi.fn(),
}))

const snapshotIoOverrides = vi.hoisted(() => ({
  listSnapshots: null as ((projectPath: string) => Promise<number[]>) | null,
  loadSnapshot: null as
    | ((projectPath: string, chapterNumber: number) => Promise<ChapterSnapshot | null>)
    | null,
}))

const tauriInvokeMock = vi.hoisted(() => vi.fn())

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    readFile: fsMocks.readFile,
    writeFile: fsMocks.writeFile,
    writeFileAtomic: fsMocks.writeFileAtomic,
    listDirectory: fsMocks.listDirectory,
    createDirectory: fsMocks.createDirectory,
    deleteFile: fsMocks.deleteFile,
    fileExists: fsMocks.fileExists,
    getFileModifiedTime: fsMocks.getFileModifiedTime,
    getFileSize: fsMocks.getFileSize,
  }
})

vi.mock("@tauri-apps/api/core", () => ({
  invoke: tauriInvokeMock,
}))

vi.mock("../fts-index", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../fts-index")>()
  return {
    ...actual,
    searchWikiFtsNative: ftsNativeMocks.searchWikiFtsNative,
    getWikiFtsStatsNative: ftsNativeMocks.getWikiFtsStatsNative,
  }
})

vi.mock("@/lib/llm-stream", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/llm-stream")>()
  return {
    ...actual,
    streamChatManaged: llmStreamMocks.streamChatManaged,
  }
})

vi.mock("@/lib/wiki-fts-sync", () => ({
  syncWikiFtsAfterWrite: wikiFtsSyncMocks.syncWikiFtsAfterWrite,
}))

vi.mock("../de-ai/de-ai-adapter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../de-ai/de-ai-adapter")>()
  return {
    ...actual,
    resolveUnifiedDeAiRuntime: deAiAdapterMocks.resolveUnifiedDeAiRuntime,
  }
})

vi.mock("../de-ai-batch/concurrency", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../de-ai-batch/concurrency")>()
  return {
    ...actual,
    runWithBackoff: <T>(
      task: () => Promise<T>,
      options?: Parameters<typeof actual.runWithBackoff<T>>[1],
    ): Promise<T> => actual.runWithBackoff(task, { ...options, sleep: async () => undefined }),
  }
})

vi.mock("./review-adapter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./review-adapter")>()
  return {
    ...actual,
    runAuditTriadPreflight: reviewAdapterMocks.runAuditTriadPreflight,
  }
})

vi.mock("../novel-session-status", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../novel-session-status")>()
  return {
    ...actual,
    loadNovelSessionStatus: statusMocks.loadNovelSessionStatus,
    updateNovelSessionStatus: statusMocks.updateNovelSessionStatus,
    buildNextStatus: statusMocks.buildNextStatus,
  }
})

vi.mock("../chapter/chapter-ingest-snapshot-io", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../chapter/chapter-ingest-snapshot-io")>()
  return {
    ...actual,
    listSnapshots: (
      ...args: Parameters<typeof actual.listSnapshots>
    ): ReturnType<typeof actual.listSnapshots> =>
      snapshotIoOverrides.listSnapshots
        ? snapshotIoOverrides.listSnapshots(args[0])
        : actual.listSnapshots(...args),
    loadSnapshot: (
      ...args: Parameters<typeof actual.loadSnapshot>
    ): ReturnType<typeof actual.loadSnapshot> =>
      snapshotIoOverrides.loadSnapshot
        ? snapshotIoOverrides.loadSnapshot(args[0], args[1])
        : actual.loadSnapshot(...args),
  }
})

import {
  __getTemporalFactsInFlightSizeForTests,
  __resetTemporalFactsCacheForTests,
  attachBuildReadCache,
  clearDriftSampleCache,
  clearTemporalFactsCache,
  committedSnapshotFactsCache,
  createBuildReadCache,
  getBuildReadCache,
  listSnapshotEntriesWithMtime,
  loadAllSnapshots,
  loadCommittedSnapshotFactsCached,
  loadTemporalFactsCached,
  runWithConcurrency,
  sampleTruthFoldDriftCached,
  searchWikiViaFtsOrFallback,
  setTemporalFactsCache,
  TEMPORAL_FACTS_CACHE_MAX,
  temporalFactsCache,
} from "../context/context-engine-temporal"
import {
  createDeAiBatchState,
  createDeAiChapterStatePersister,
  DeAiBatchUnacceptedDraftsError,
  deriveRemainingQueue,
  loadDeAiBatchState,
  persistInitialDeAiBatchState,
  resumeDeAiBatchState,
  sanitizeDeAiBatchState,
  saveDeAiBatchState,
  updateDeAiBatchState,
} from "../de-ai-batch/resume"
import {
  acceptAllDeAiBatchDrafts,
  acceptDeAiBatchDraft,
  discardDeAiBatch,
  isAllowedDeAiBatchChapterPath,
  rejectDeAiBatchDraft,
  runDeAiBatch,
} from "../de-ai-batch/scheduler"
import { DE_AI_BATCH_SCHEMA } from "../de-ai-batch/types"
import {
  clearOpenKbLinterCache,
  lintOpenKbWiki,
  lintProjectOpenKbWiki,
} from "../canon/openkb-linter"
import {
  deleteTimelineEntry,
  formatTimelineFileForContext,
  getTimelineEvents,
  loadTimeline,
  mergeSnapshotTimeline,
  removeChapterTimelineEvents,
  saveTimelineCalendar,
  upsertTimelineEntry,
  type TimelineFile,
} from "../planning/timeline"
import {
  loadProjectChaptersForFactCheck,
  numericFindingsToReviewResults,
  runFactCheckMechanicalPreflight,
  snapshotFactCheckToReviewResults,
} from "./fact-check-preflight"
import {
  createMainControlMcpTools,
  createMainControlMcpWriteTools,
} from "../control-plane/main-control-mcp-tools"
import {
  buildPlotForecastHint,
  checkContinuityCritical,
  loadChapterPhysicalSnapshots,
  runContinuityPreCheck,
} from "../chapter/deep-chapter-continuity"
import { buildFtsIndex, ftsIndexPath } from "../fts-index"
import { invalidateChapterCache } from "../chapter/chapter-utils"
import type { WorldPowerSystemSpec } from "../planning/world-blueprint"
import type { ProjectionStatusLedger } from "../projection-status-ledger"

function buildDirectoryTreeFromFiles(dirPath: string, maxDepth?: number): FileNode[] | null {
  const prefix = `${normVfsPath(dirPath)}/`
  const directChildren = new Map<string, FileNode>()
  const subDirPaths = new Set<string>()
  let foundAny = false

  for (const [filePath, entry] of vfs.files.entries()) {
    if (!filePath.startsWith(prefix)) continue
    foundAny = true
    const rest = filePath.slice(prefix.length)
    const slashIdx = rest.indexOf("/")
    if (slashIdx === -1) {
      directChildren.set(rest, {
        name: rest,
        path: filePath,
        is_dir: false,
        mtime_ms: entry.mtimeMs,
      })
    } else {
      const subName = rest.slice(0, slashIdx)
      const subPath = `${normVfsPath(dirPath)}/${subName}`
      subDirPaths.add(subPath)
      if (!directChildren.has(subName)) {
        directChildren.set(subName, {
          name: subName,
          path: subPath,
          is_dir: true,
        })
      }
    }
  }

  if (!foundAny) return null
  if (maxDepth === undefined || maxDepth > 1) {
    const nextDepth = maxDepth === undefined ? undefined : maxDepth - 1
    for (const subPath of subDirPaths) {
      const name = subPath.slice(subPath.lastIndexOf("/") + 1)
      const node = directChildren.get(name)
      if (node && node.is_dir) {
        node.children = buildDirectoryTreeFromFiles(subPath, nextDepth) ?? []
      }
    }
  }
  return [...directChildren.values()].sort((a, b) => a.name.localeCompare(b.name))
}

function resetVfsAndMocks(): void {
  vfs.files.clear()
  vfs.dirs.clear()
  vfs.readErrors.clear()
  vfs.writeErrors.clear()
  vfs.listErrors.clear()
  vfs.mtimeErrors.clear()
  vfs.deleteErrors.clear()
  vfs.statusByProject.clear()
  vfs.statusWriteError = null
  snapshotIoOverrides.listSnapshots = null
  snapshotIoOverrides.loadSnapshot = null

  vi.clearAllMocks()
  __resetTemporalFactsCacheForTests()
  clearOpenKbLinterCache()
  invalidateChapterCache()

  fsMocks.readFile.mockImplementation(async (rawPath: string) => {
    const p = normVfsPath(rawPath)
    if (vfs.readErrors.has(p)) {
      throw vfs.readErrors.get(p)
    }
    const entry = vfs.files.get(p)
    if (!entry) throw makeEnoent(p)
    return entry.content
  })

  fsMocks.writeFile.mockImplementation(async (rawPath: string, content: string) => {
    const p = normVfsPath(rawPath)
    if (vfs.writeErrors.has(p)) throw vfs.writeErrors.get(p)
    vfs.files.set(p, { content, mtimeMs: Date.now() })
  })

  fsMocks.writeFileAtomic.mockImplementation(async (rawPath: string, content: string) => {
    const p = normVfsPath(rawPath)
    if (vfs.writeErrors.has(p)) throw vfs.writeErrors.get(p)
    vfs.files.set(p, { content, mtimeMs: Date.now() })
  })

  fsMocks.listDirectory.mockImplementation(
    async (rawPath: string, opts?: { maxDepth?: number }): Promise<FileNode[]> => {
      const p = normVfsPath(rawPath)
      if (vfs.listErrors.has(p)) throw vfs.listErrors.get(p)
      if (vfs.dirs.has(p)) return vfs.dirs.get(p)!
      const derived = buildDirectoryTreeFromFiles(p, opts?.maxDepth)
      if (derived !== null) return derived
      throw makeEnoent(p)
    },
  )

  fsMocks.createDirectory.mockResolvedValue(undefined)

  fsMocks.deleteFile.mockImplementation(async (rawPath: string) => {
    const p = normVfsPath(rawPath)
    if (vfs.deleteErrors.has(p)) throw vfs.deleteErrors.get(p)
    vfs.files.delete(p)
  })

  fsMocks.fileExists.mockImplementation(async (rawPath: string) => {
    const p = normVfsPath(rawPath)
    return vfs.files.has(p) || vfs.dirs.has(p)
  })

  fsMocks.getFileModifiedTime.mockImplementation(async (rawPath: string) => {
    const p = normVfsPath(rawPath)
    if (vfs.mtimeErrors.has(p)) throw vfs.mtimeErrors.get(p)
    const entry = vfs.files.get(p)
    if (!entry) throw makeEnoent(p)
    return entry.mtimeMs ?? 1000
  })

  fsMocks.getFileSize.mockImplementation(async (rawPath: string) => {
    const p = normVfsPath(rawPath)
    const entry = vfs.files.get(p)
    if (!entry) throw makeEnoent(p)
    return entry.content.length
  })

  ftsNativeMocks.searchWikiFtsNative.mockResolvedValue(null)
  ftsNativeMocks.getWikiFtsStatsNative.mockResolvedValue(null)

  llmStreamMocks.streamChatManaged.mockImplementation(
    async (_cfg: LlmConfig, _msgs: ChatMessage[], callbacks: StreamCallbacks) => {
      callbacks.onToken("改写后的章节正文，动作干脆，语言平实。")
      callbacks.onDone()
    },
  )

  wikiFtsSyncMocks.syncWikiFtsAfterWrite.mockResolvedValue(undefined)
  deAiAdapterMocks.resolveUnifiedDeAiRuntime.mockResolvedValue(null)
  reviewAdapterMocks.runAuditTriadPreflight.mockResolvedValue([])
  tauriInvokeMock.mockRejectedValue(new Error("tauri unavailable"))

  statusMocks.buildNextStatus.mockImplementation(
    (base: NovelSessionStatus, overrides: Partial<NovelSessionStatus>) => ({
      ...base,
      ...overrides,
    }),
  )
  statusMocks.loadNovelSessionStatus.mockImplementation(async (projectPath: string) => {
    const key = normVfsPath(projectPath)
    const val = vfs.statusByProject.get(key)
    return val ? structuredClone(val) : null
  })
  statusMocks.updateNovelSessionStatus.mockImplementation(
    async (
      projectPath: string,
      mutator: (
        current: NovelSessionStatus | null,
      ) => NovelSessionStatus | null | Promise<NovelSessionStatus | null>,
    ) => {
      const key = normVfsPath(projectPath)
      const current = vfs.statusByProject.get(key) ?? null
      const next = await mutator(current ? structuredClone(current) : null)
      if (!next) return null
      if (vfs.statusWriteError) throw vfs.statusWriteError
      vfs.statusByProject.set(key, structuredClone(next))
      return structuredClone(next)
    },
  )
}

function seedFile(path: string, content: string, mtimeMs = 1000): void {
  vfs.files.set(normVfsPath(path), { content, mtimeMs })
}

function makeSnapshot(overrides: Partial<ChapterSnapshot> = {}): ChapterSnapshot {
  return {
    chapterId: `chapter-${overrides.chapterNumber ?? 1}`,
    chapterNumber: 1,
    summary: "第1章摘要。",
    characters: ["林默"],
    locations: ["北城门"],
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

function makeBaseSessionStatus(
  deAiBatch?: DeAiBatchState,
): NovelSessionStatus {
  const base = {
    schema_version: "1" as const,
    session_id: "sess-1",
    source: "deep_chapter_generation" as const,
    created_at: "2026-08-01T00:00:00.000Z",
    updated_at: "2026-08-01T00:00:00.000Z",
    status: "completed" as const,
    active_step_index: null,
    current_task: {
      task_id: "task-1",
      conversation_id: "conv-1",
      user_request: "写一章",
      checkpoint_stage: "completed" as const,
      status: "completed" as const,
    },
    draft: {
      draft_id: "conv-1",
      file_path: ".novel/drafts/conv-1.json",
      draft_status: "accepted" as const,
      updated_at: "2026-08-01T00:00:00.000Z",
    },
    ...(deAiBatch ? { de_ai_batch: deAiBatch } : {}),
  }
  return base as NovelSessionStatus
}

function makeBatchState(overrides: Partial<DeAiBatchState> = {}): DeAiBatchState {
  return {
    schemaVersion: DE_AI_BATCH_SCHEMA,
    batchId: "de-ai-batch-1",
    phase: "running",
    concurrency: 2,
    startedAt: "2026-08-19T00:00:00.000Z",
    updatedAt: "2026-08-19T00:00:00.000Z",
    queue: [1, 2],
    perChapter: {},
    ...overrides,
  }
}

const MOCK_LLM_CONFIG: LlmConfig = {
  provider: "openai",
  apiKey: "test-key",
  model: "mock-model",
  ollamaUrl: "",
  customEndpoint: "https://example.invalid/v1",
  maxContextSize: 128_000,
}

function makeEchoSig(seed = 1): StructuralSignature {
  return {
    paragraphBuckets: [seed, seed + 1, 0, 0],
    sentenceLengthHash: seed * 1000,
    transitionDensityBucket: seed % 4,
    length: 500 + seed * 10,
    ngramHashes: [seed * 100, seed * 200],
  }
}

// ============================================================================
// 1. context-engine-temporal.ts
// ============================================================================
describe("wave2-a: context-engine-temporal.ts", () => {
  beforeEach(() => {
    resetVfsAndMocks()
  })

  it("setTemporalFactsCache bounds eviction and promotes re-set keys", () => {
    for (let i = 0; i <= TEMPORAL_FACTS_CACHE_MAX + 1; i += 1) {
      setTemporalFactsCache(`/p-${i}`, { latestRevision: `r-${i}`, facts: [] })
    }
    expect(temporalFactsCache.size).toBe(TEMPORAL_FACTS_CACHE_MAX)
    expect(temporalFactsCache.has("/p-0")).toBe(false)
    expect(temporalFactsCache.has("/p-1")).toBe(false)
    // Re-setting oldest remaining promotes it
    setTemporalFactsCache("/p-2", { latestRevision: "r-2b", facts: [] })
    setTemporalFactsCache("/p-extra", { latestRevision: "r-ex", facts: [] })
    expect(temporalFactsCache.has("/p-2")).toBe(true)
    expect(temporalFactsCache.has("/p-3")).toBe(false)
  })

  it("runWithConcurrency handles empty list, non-positive concurrency, and preserves order", async () => {
    expect(await runWithConcurrency([], 4, async () => 1)).toEqual([])
    const seq = await runWithConcurrency([10, 20, 30], 0, async (x, idx) => x + idx)
    expect(seq).toEqual([10, 21, 32])
    const par = await runWithConcurrency([1, 2, 3, 4], 2, async (x) => x * 2)
    expect(par).toEqual([2, 4, 6, 8])
  })

  it("createBuildReadCache handles exact/raw sharing, UTF-8 fallback, error caching, listDirectory, native FTS, and JSON FTS", async () => {
    const cache = createBuildReadCache()

    // (a) exactUtf8 in-flight succeeds -> non-exact reuses exact value
    let resolveExact!: (v: string) => void
    fsMocks.readFile.mockImplementationOnce(
      () => new Promise<string>((resolve) => { resolveExact = resolve }),
    )
    const pExact = cache.readFile("/proj/a.md", { exactUtf8: true })
    const pRaw = cache.readFile("/proj/a.md")
    resolveExact("hello-utf8")
    expect(await pExact).toBe("hello-utf8")
    expect(await pRaw).toBe("hello-utf8")
    expect(fsMocks.readFile).toHaveBeenCalledTimes(1)

    // (b) exactUtf8 fails with INVALID_UTF8 -> non-exact falls back to lossy raw read
    let rejectExactUtf8!: (e: unknown) => void
    fsMocks.readFile
      .mockImplementationOnce(() => new Promise<string>((_, rej) => { rejectExactUtf8 = rej }))
      .mockResolvedValueOnce("lossy-\uFFFD-text")
    const pExactBad = cache.readFile("/proj/b.md", { exactUtf8: true })
    const pRawFallback = cache.readFile("/proj/b.md")
    rejectExactUtf8(new Error("INVALID_UTF8: invalid utf-8"))
    await expect(pExactBad).rejects.toThrow("INVALID_UTF8")
    expect(await pRawFallback).toBe("lossy-\uFFFD-text")

    // (c) exactUtf8 fails with ENOENT -> non-exact rethrows immediately without 2nd call
    let rejectExactEnoent!: (e: unknown) => void
    fsMocks.readFile.mockImplementationOnce(
      () => new Promise<string>((_, rej) => { rejectExactEnoent = rej }),
    )
    const pExactMissing = cache.readFile("/proj/missing.md", { exactUtf8: true })
    const pRawMissing = cache.readFile("/proj/missing.md")
    rejectExactEnoent(makeEnoent("/proj/missing.md"))
    await expect(pExactMissing).rejects.toThrow("ENOENT")
    await expect(pRawMissing).rejects.toThrow("ENOENT")
    // Cached ENOENT returns null silently via readFileOrNull
    expect(await cache.readFileOrNull("/proj/missing.md", { exactUtf8: true })).toBeNull()

    // (d) raw read succeeds cleanly (no U+FFFD) -> exactUtf8 reuses raw value
    seedFile("/proj/clean.md", "clean-content")
    expect(await cache.readFile("/proj/clean.md")).toBe("clean-content")
    const callsBefore = fsMocks.readFile.mock.calls.length
    expect(await cache.readFile("/proj/clean.md", { exactUtf8: true })).toBe("clean-content")
    expect(fsMocks.readFile.mock.calls.length).toBe(callsBefore)

    // (e) raw read contains U+FFFD -> exactUtf8 still calls readFile with exactUtf8
    seedFile("/proj/lossy.md", "bad\uFFFDchar")
    expect(await cache.readFile("/proj/lossy.md")).toBe("bad\uFFFDchar")
    fsMocks.readFile.mockRejectedValueOnce(new Error("INVALID_UTF8"))
    await expect(cache.readFile("/proj/lossy.md", { exactUtf8: true })).rejects.toThrow("INVALID_UTF8")

    // (f) readFileOrNull logs warn on non-ENOENT error and deletes cache entry so retry works
    vfs.readErrors.set("/proj/eacces.md", new Error("EACCES: permission denied"))
    expect(await cache.readFileOrNull("/proj/eacces.md")).toBeNull()
    vfs.readErrors.delete("/proj/eacces.md")
    seedFile("/proj/eacces.md", "recovered")
    expect(await cache.readFileOrNull("/proj/eacces.md")).toBe("recovered")

    // (g) listDirectory caching + ENOENT cached + non-ENOENT evicted
    seedFile("/proj/dir/f1.md", "x")
    const d1 = await cache.listDirectory("/proj/dir", { maxDepth: 1 })
    const d2 = await cache.listDirectory("/proj/dir", { maxDepth: 1 })
    expect(d1).toEqual(d2)
    await expect(cache.listDirectory("/proj/no-dir")).rejects.toThrow("ENOENT")
    vfs.listErrors.set("/proj/flaky-dir", new Error("EIO: disk error"))
    await expect(cache.listDirectory("/proj/flaky-dir")).rejects.toThrow("EIO")
    vfs.listErrors.delete("/proj/flaky-dir")
    seedFile("/proj/flaky-dir/ok.md", "ok")
    expect((await cache.listDirectory("/proj/flaky-dir")).length).toBe(1)

    // (h) isNativeFtsIndexed: true, false, error
    ftsNativeMocks.getWikiFtsStatsNative.mockResolvedValueOnce({
      ready: true,
      docCount: 5,
      wikiDir: "/p1/wiki",
      dbPath: "/p1/fts.db",
      updatedAt: 1,
    })
    expect(await cache.isNativeFtsIndexed("/p1")).toBe(true)
    expect(await cache.isNativeFtsIndexed("/p1")).toBe(true) // cached
    ftsNativeMocks.getWikiFtsStatsNative.mockRejectedValueOnce(new Error("sqlite busy"))
    expect(await cache.isNativeFtsIndexed("/p2")).toBe(false)

    // (i) getFtsIndex: valid, invalid schema, malformed JSON, missing
    const validIndex: FtsIndex = buildFtsIndex(
      [{ id: "d1", title: "青铜剑", text: "青铜剑", path: "wiki/items/sword.md" }],
      { now: "2026-08-01" },
    )
    seedFile(ftsIndexPath("/p-valid"), JSON.stringify(validIndex))
    expect(await cache.getFtsIndex("/p-valid")).toEqual(validIndex)
    expect(await cache.getFtsIndex("/p-valid")).toEqual(validIndex) // cached

    seedFile(ftsIndexPath("/p-badver"), JSON.stringify({ version: 999, docs: {}, postings: {} }))
    expect(await cache.getFtsIndex("/p-badver")).toBeNull()

    seedFile(ftsIndexPath("/p-badjson"), "{broken")
    expect(await cache.getFtsIndex("/p-badjson")).toBeNull()

    expect(await cache.getFtsIndex("/p-missing")).toBeNull()
  })

  it("searchWikiViaFtsOrFallback covers no-cache, native hits, native indexed empty, native throw, JSON FTS hits, and fallback", async () => {
    const fallback = vi.fn(async () => [{ path: "fb.md", title: "Fallback", snippet: "s" }])
    expect(await searchWikiViaFtsOrFallback("/p", "青铜剑", 5, undefined, fallback)).toHaveLength(1)
    expect(fallback).toHaveBeenCalledTimes(1)

    const cache = createBuildReadCache()
    ftsNativeMocks.searchWikiFtsNative.mockResolvedValueOnce([
      { path: "wiki/a.md", relPath: "a.md", title: "A", snippet: "hit", score: 1 },
    ])
    const nativeRes = await searchWikiViaFtsOrFallback("/p-nat", "青铜剑", 5, cache, fallback)
    expect(nativeRes).toEqual([{ path: "wiki/a.md", title: "A", snippet: "hit" }])

    // Native returns [] and isNativeFtsIndexed -> true => returns [] without fallback
    ftsNativeMocks.searchWikiFtsNative.mockResolvedValueOnce([])
    ftsNativeMocks.getWikiFtsStatsNative.mockResolvedValueOnce({
      ready: true,
      docCount: 3,
      wikiDir: "/p-empty/wiki",
      dbPath: "/p-empty/fts.db",
      updatedAt: 1,
    })
    expect(await searchWikiViaFtsOrFallback("/p-empty", "青铜剑", 5, cache, fallback)).toEqual([])

    // Native throws -> falls back to JSON FTS index
    const jsonIdx: FtsIndex = buildFtsIndex(
      [{ id: "d1", title: "青铜剑", text: "青铜剑", path: "wiki/items/sword.md" }],
      { now: "2026-08-01" },
    )
    seedFile(ftsIndexPath("/p-json"), JSON.stringify(jsonIdx))
    ftsNativeMocks.searchWikiFtsNative.mockRejectedValueOnce(new Error("native err"))
    const jsonRes = await searchWikiViaFtsOrFallback("/p-json", "青铜剑", 5, cache, fallback)
    expect(jsonRes[0]?.path).toBe("wiki/items/sword.md")

    // Native returns [] and not indexed + no JSON FTS -> calls fallback
    ftsNativeMocks.searchWikiFtsNative.mockResolvedValueOnce([])
    ftsNativeMocks.getWikiFtsStatsNative.mockResolvedValueOnce({
      ready: false,
      docCount: 0,
      wikiDir: "/p-fb/wiki",
      dbPath: "/p-fb/fts.db",
      updatedAt: 0,
    })
    expect(await searchWikiViaFtsOrFallback("/p-fb", "青铜剑", 5, cache, fallback)).toHaveLength(1)
    expect(fallback).toHaveBeenCalledTimes(2)

    // attachBuildReadCache / getBuildReadCache
    const ctxObj = {}
    expect(getBuildReadCache(undefined)).toBeUndefined()
    expect(getBuildReadCache(ctxObj)).toBeUndefined()
    attachBuildReadCache(ctxObj, cache)
    expect(getBuildReadCache(ctxObj)).toBe(cache)
  })

  it("sampleTruthFoldDriftCached handles cache hit, TTL, in-flight dedupe, ENOENT snapshots, invalid mtimes, null sample, eviction, and clear", async () => {
    seedFile("/drift/.novel/status.json", "{}", 100)
    seedFile("/drift/.novel/snapshots/002.snapshot.json", "{}", 210)
    seedFile("/drift/.novel/snapshots/001.snapshot.json", "{}", 200)
    const sampleFn = vi.fn(async () => ({ driftCount: 1, driftedFiles: ["a.md"] }))
    const readCache = createBuildReadCache()

    // In-flight dedupe + clearDriftSampleCache while in-flight
    const firstGate: { release: (() => void) | null } = { release: null }
    const slowSample = vi.fn(
      () =>
        new Promise<{ driftCount: number; driftedFiles: string[] }>((resolve) => {
          firstGate.release = () => resolve({ driftCount: 2, driftedFiles: ["b.md"] })
        }),
    )
    const f1 = sampleTruthFoldDriftCached("/drift", slowSample, { readCache })
    const f2 = sampleTruthFoldDriftCached("/drift", slowSample, { readCache })
    for (let i = 0; i < 20 && !firstGate.release; i += 1) {
      await Promise.resolve()
    }
    firstGate.release?.()
    expect(await f1).toEqual({ driftCount: 2, driftedFiles: ["b.md"] })
    expect(await f2).toEqual({ driftCount: 2, driftedFiles: ["b.md"] })
    expect(slowSample).toHaveBeenCalledTimes(1)

    // Clear specific project while another request is still in-flight
    seedFile("/drift-inflight/.novel/status.json", "{}", 100)
    const inFlightGate: { release: (() => void) | null } = { release: null }
    const pendingDrift = sampleTruthFoldDriftCached(
      "/drift-inflight",
      () =>
        new Promise<{ driftCount: number; driftedFiles: string[] }>((resolve) => {
          inFlightGate.release = () => resolve({ driftCount: 0, driftedFiles: [] })
        }),
    )
    for (let i = 0; i < 20 && !inFlightGate.release; i += 1) {
      await Promise.resolve()
    }
    clearDriftSampleCache("/drift-inflight")
    inFlightGate.release?.()
    expect(await pendingDrift).toEqual({ driftCount: 0, driftedFiles: [] })

    // Cache hit within TTL
    expect(await sampleTruthFoldDriftCached("/drift", sampleFn, { readCache })).toEqual({
      driftCount: 2,
      driftedFiles: ["b.md"],
    })
    expect(sampleFn).not.toHaveBeenCalled()

    // Expired TTL re-samples
    expect(await sampleTruthFoldDriftCached("/drift", sampleFn, { readCache, ttlMs: -1 })).toEqual({
      driftCount: 1,
      driftedFiles: ["a.md"],
    })
    expect(sampleFn).toHaveBeenCalledTimes(1)

    // Clear specific project vs all
    clearDriftSampleCache("/drift")
    expect(await sampleTruthFoldDriftCached("/drift", sampleFn)).toEqual({
      driftCount: 1,
      driftedFiles: ["a.md"],
    })
    expect(sampleFn).toHaveBeenCalledTimes(2)

    // Null sample result must NOT be cached
    clearDriftSampleCache()
    const nullSample = vi.fn(async () => null)
    expect(await sampleTruthFoldDriftCached("/drift", nullSample)).toBeNull()
    expect(await sampleTruthFoldDriftCached("/drift", nullSample)).toBeNull()
    expect(nullSample).toHaveBeenCalledTimes(2)

    // Snapshots missing (ENOENT) still computes valid fingerprint
    seedFile("/drift-nosnap/.novel/status.json", "{}", 150)
    expect(await sampleTruthFoldDriftCached("/drift-nosnap", sampleFn)).toEqual({
      driftCount: 1,
      driftedFiles: ["a.md"],
    })

    // Non-ENOENT on snapshots or .novel -> fingerprint null (always calls sampleFn)
    seedFile("/drift-err/.novel/status.json", "{}", 150)
    vfs.listErrors.set("/drift-err/.novel/snapshots", new Error("EACCES"))
    expect(await sampleTruthFoldDriftCached("/drift-err", sampleFn)).toEqual({
      driftCount: 1,
      driftedFiles: ["a.md"],
    })
    vfs.listErrors.set("/drift-err2/.novel", new Error("EIO"))
    expect(await sampleTruthFoldDriftCached("/drift-err2", sampleFn)).toEqual({
      driftCount: 1,
      driftedFiles: ["a.md"],
    })

    // Invalid mtime (0 or missing) -> fingerprint null
    vfs.dirs.set("/drift-badmtime/.novel", [
      { name: "status.json", path: "/drift-badmtime/.novel/status.json", is_dir: false, mtime_ms: 0 },
    ])
    expect(await sampleTruthFoldDriftCached("/drift-badmtime", sampleFn)).toEqual({
      driftCount: 1,
      driftedFiles: ["a.md"],
    })

    // Eviction beyond DRIFT_SAMPLE_CACHE_MAX (16)
    for (let i = 0; i < 18; i += 1) {
      seedFile(`/ev-${i}/.novel/status.json`, "{}", 100 + i)
      await sampleTruthFoldDriftCached(`/ev-${i}`, sampleFn)
    }
    clearDriftSampleCache("/ev-1")
    clearDriftSampleCache()
  })

  it("listSnapshotEntriesWithMtime, loadAllSnapshots, loadCommittedSnapshotFactsCached, and loadTemporalFactsCached cover all paths", async () => {
    // listSnapshotEntriesWithMtime: dedupe duplicate path, fallback getFileModifiedTime, ignore outline/0/NaN
    vfs.dirs.set("/snap/.novel/snapshots", [
      { name: "001.snapshot.json", path: "/snap/.novel/snapshots/001.snapshot.json", is_dir: false, mtime_ms: 100 },
      { name: "001.snapshot.json", path: "/snap/.novel/snapshots/001.snapshot.json", is_dir: false, mtime_ms: 100 },
      { name: "002.snapshot.json", path: "/snap/.novel/snapshots/002.snapshot.json", is_dir: false },
      { name: "003.snapshot.json", path: "/snap/.novel/snapshots/003.snapshot.json", is_dir: false },
      { name: "outline-001.snapshot.json", path: "/snap/.novel/snapshots/outline-001.snapshot.json", is_dir: false, mtime_ms: 50 },
      { name: "000.snapshot.json", path: "/snap/.novel/snapshots/000.snapshot.json", is_dir: false, mtime_ms: 50 },
      { name: "readme.md", path: "/snap/.novel/snapshots/readme.md", is_dir: false, mtime_ms: 50 },
      { name: "sub", path: "/snap/.novel/snapshots/sub", is_dir: true },
    ])
    seedFile("/snap/.novel/snapshots/002.snapshot.json", JSON.stringify(makeSnapshot({ chapterNumber: 2 })), 250)
    vfs.mtimeErrors.set("/snap/.novel/snapshots/003.snapshot.json", new Error("EACCES"))
    const entries = await listSnapshotEntriesWithMtime("/snap")
    expect(entries).toEqual([
      { number: 1, snapshotMtime: 100 },
      { number: 1, snapshotMtime: 100 },
      { number: 2, snapshotMtime: 250 },
      { number: 3, snapshotMtime: 0 },
    ])

    // loadAllSnapshots concurrent in-flight dedupe
    seedFile("/all/.novel/snapshots/001.snapshot.json", JSON.stringify(makeSnapshot({ chapterNumber: 1, newCanonFacts: ["林默 位于 北城"] })), 100)
    seedFile("/all/.novel/snapshots/002.snapshot.json", JSON.stringify(makeSnapshot({ chapterNumber: 2, newCanonFacts: ["林默 持有 玄铁剑"] })), 200)
    const [snapsA, snapsB] = await Promise.all([loadAllSnapshots("/all"), loadAllSnapshots("/all")])
    expect(snapsA).toHaveLength(2)
    expect(snapsB).toHaveLength(2)

    // loadCommittedSnapshotFactsCached: singleflight, cache hit, empty entries, degraded read skips cache
    seedFile("/all/.novel/projection-status.json", JSON.stringify({
      schemaVersion: "2",
      projections: {},
      chapters: {
        "1": {
          snapshot: {
            projection: "snapshot",
            category: "single_snapshot_idempotent",
            status: "committed",
            updated_at: "2026-08-01T00:00:00Z",
            last_error: "",
          },
        },
        "2": {
          snapshot: {
            projection: "snapshot",
            category: "single_snapshot_idempotent",
            status: "committed",
            updated_at: "2026-08-01T00:00:00Z",
            last_error: "",
          },
        },
      },
    }), 300)
    const [cf1, cf2] = await Promise.all([
      loadCommittedSnapshotFactsCached("/all"),
      loadCommittedSnapshotFactsCached("/all"),
    ])
    expect(cf1.length).toBeGreaterThanOrEqual(2)
    expect(cf2).toBe(cf1)
    // Cache hit on second call
    expect(await loadCommittedSnapshotFactsCached("/all")).toBe(cf1)
    expect(committedSnapshotFactsCache.has("/all")).toBe(true)

    // Degraded: invalid projection-status.json skips cache write
    seedFile("/bad-ledger/.novel/snapshots/001.snapshot.json", JSON.stringify(makeSnapshot({ chapterNumber: 1, newCanonFacts: ["甲：位于 东"] })), 100)
    seedFile("/bad-ledger/.novel/projection-status.json", JSON.stringify({ schemaVersion: "2", chapters: "invalid" }), 200)
    expect((await loadCommittedSnapshotFactsCached("/bad-ledger")).length).toBeGreaterThanOrEqual(1)
    expect(committedSnapshotFactsCache.has("/bad-ledger")).toBe(false)

    // Empty entries non-degraded caches []
    seedFile("/empty-proj/.novel/status.json", "{}", 100)
    expect(await loadCommittedSnapshotFactsCached("/empty-proj")).toEqual([])
    expect(committedSnapshotFactsCache.has("/empty-proj")).toBe(true)

    // Degraded: .novel listDirectory non-ENOENT error -> skips cache write
    vfs.listErrors.set("/deg-proj/.novel", new Error("EIO"))
    expect(await loadCommittedSnapshotFactsCached("/deg-proj")).toEqual([])
    expect(committedSnapshotFactsCache.has("/deg-proj")).toBe(false)

    // Degraded: direct .novel/snapshots listDirectory non-ENOENT error without fallback children -> directRes.degraded
    seedFile("/deg-snapdir/.novel/status.json", "{}", 100)
    vfs.listErrors.set("/deg-snapdir/.novel/snapshots", new Error("EACCES"))
    expect(await loadCommittedSnapshotFactsCached("/deg-snapdir")).toEqual([])
    expect(committedSnapshotFactsCache.has("/deg-snapdir")).toBe(false)

    // Degraded: loadAllSnapshots rejects inside loadCommittedSnapshotFactsCached
    seedFile("/snap-reject/.novel/snapshots/001.snapshot.json", JSON.stringify(makeSnapshot({ chapterNumber: 1 })), 100)
    snapshotIoOverrides.listSnapshots = async () => {
      throw new Error("listSnapshots io failure")
    }
    expect(await loadCommittedSnapshotFactsCached("/snap-reject")).toEqual([])
    expect(committedSnapshotFactsCache.has("/snap-reject")).toBe(false)
    snapshotIoOverrides.listSnapshots = null

    // Degraded: snapshots.length < rev.entriesCount (corrupt snapshot json)
    seedFile("/corrupt-snap/.novel/snapshots/001.snapshot.json", "{not-json", 100)
    await loadCommittedSnapshotFactsCached("/corrupt-snap")
    expect(committedSnapshotFactsCache.has("/corrupt-snap")).toBe(false)

    // Degraded: loadProjectionStatusLedger non-ENOENT error
    seedFile("/bad-ledger/.novel/snapshots/001.snapshot.json", JSON.stringify(makeSnapshot({ chapterNumber: 1, newCanonFacts: ["林默 位于 北城"] })), 100)
    vfs.readErrors.set("/bad-ledger/.novel/projection-status.json", new Error("EACCES"))
    await loadCommittedSnapshotFactsCached("/bad-ledger")
    expect(committedSnapshotFactsCache.has("/bad-ledger")).toBe(false)

    // probeTemporalRevision fallback snapshotsDir.children & resolveFileNodeMtime fallback
    vfs.listErrors.set("/fallback-children/.novel/snapshots", makeEnoent("/fallback-children/.novel/snapshots"))
    vfs.dirs.set("/fallback-children/.novel", [
      { name: "facts.json", path: "/fallback-children/.novel/facts.json", is_dir: false },
      { name: "projection-status.json", path: "/fallback-children/.novel/projection-status.json", is_dir: false },
      {
        name: "snapshots",
        path: "/fallback-children/.novel/snapshots",
        is_dir: true,
        children: [
          { name: "001.snapshot.json", path: "/fallback-children/.novel/snapshots/001.snapshot.json", is_dir: false, mtime_ms: 111 },
        ],
      },
    ])
    seedFile("/fallback-children/.novel/facts.json", JSON.stringify({
      schema_version: "facts/1.0",
      facts: [{ id: "f1", subject: "林默", predicate: "位于", object: "南城", valid_at: 1 }],
      episodes: [],
      next_id: 2,
    }), 500)
    vfs.mtimeErrors.set("/fallback-children/.novel/projection-status.json", new Error("EACCES"))
    const fbFacts = await loadTemporalFactsCached("/fallback-children")
    expect(fbFacts.length).toBeGreaterThanOrEqual(1)
    expect(temporalFactsCache.has("/fallback-children")).toBe(false) // degraded ledger mtime

    // loadTemporalFactsCached: entriesCount === 0 with valid facts.json, cache hit, corrupt facts.json, read error
    seedFile("/facts-only/.novel/facts.json", JSON.stringify({
      schema_version: "facts/1.0",
      facts: [{ id: "f1", subject: "林默", predicate: "手持", object: "长枪", valid_at: 1 }],
      episodes: [],
      next_id: 2,
    }), 400)
    const pTf1 = loadTemporalFactsCached("/facts-only")
    expect(__getTemporalFactsInFlightSizeForTests()).toBe(1)
    const pTf2 = loadTemporalFactsCached("/facts-only")
    const [tf1, tf2] = await Promise.all([pTf1, pTf2])
    expect(__getTemporalFactsInFlightSizeForTests()).toBe(0)
    expect(tf1).toBe(tf2)
    expect(tf1).toHaveLength(1)
    // Cache hit on entriesCount === 0
    expect(await loadTemporalFactsCached("/facts-only")).toBe(tf1)

    // Corrupt facts.json with entriesCount === 0
    seedFile("/facts-bad/.novel/facts.json", "{broken", 400)
    expect(await loadTemporalFactsCached("/facts-bad")).toEqual([])
    expect(temporalFactsCache.has("/facts-bad")).toBe(false)

    // Non-ENOENT read error on facts.json with entriesCount === 0
    seedFile("/facts-eacces/.novel/status.json", "{}", 400)
    vfs.readErrors.set("/facts-eacces/.novel/facts.json", new Error("EACCES"))
    expect(await loadTemporalFactsCached("/facts-eacces")).toEqual([])
    expect(temporalFactsCache.has("/facts-eacces")).toBe(false)

    // entriesCount > 0: facts.json missing -> snapshot fallback & cache hit
    const snapFoldFacts = await loadTemporalFactsCached("/all")
    expect(snapFoldFacts.length).toBeGreaterThanOrEqual(2)
    expect(await loadTemporalFactsCached("/all")).toBe(snapFoldFacts)

    // entriesCount > 0: facts.json corrupt -> fallback to snapshots & degraded (no cache write)
    seedFile("/all-badfacts/.novel/snapshots/001.snapshot.json", JSON.stringify(makeSnapshot({ chapterNumber: 1, newCanonFacts: ["林默 位于 东城"] })), 100)
    seedFile("/all-badfacts/.novel/facts.json", "{corrupt", 200)
    const recoveredFromSnap = await loadTemporalFactsCached("/all-badfacts")
    expect(recoveredFromSnap.length).toBeGreaterThanOrEqual(1)
    expect(temporalFactsCache.has("/all-badfacts")).toBe(false)

    // entriesCount > 0: facts.json read fails non-ENOENT -> fallback to snapshots & degraded
    seedFile("/all-errfacts/.novel/snapshots/001.snapshot.json", JSON.stringify(makeSnapshot({ chapterNumber: 1, newCanonFacts: ["林默 位于 西城"] })), 100)
    vfs.readErrors.set("/all-errfacts/.novel/facts.json", new Error("EIO"))
    const errFactsFallback = await loadTemporalFactsCached("/all-errfacts")
    expect(errFactsFallback.length).toBeGreaterThanOrEqual(1)
    expect(temporalFactsCache.has("/all-errfacts")).toBe(false)

    // clearTemporalFactsCache single vs all
    clearTemporalFactsCache("/all")
    expect(temporalFactsCache.has("/all")).toBe(false)
    expect(temporalFactsCache.has("/facts-only")).toBe(true)
    clearTemporalFactsCache()
    expect(temporalFactsCache.size).toBe(0)
  })
})

// ============================================================================
// 2. de-ai-batch/resume.ts
// ============================================================================
describe("wave2-a: de-ai-batch/resume.ts", () => {
  beforeEach(() => {
    resetVfsAndMocks()
  })

  it("sanitizeDeAiBatchState, load/update/save, create, deriveRemainingQueue, resumeDeAiBatchState, and error formatting", async () => {
    const clean = makeBatchState({
      queue: [1, 2],
      perChapter: { 1: { status: "ready", attempts: 1 } },
      echoSignatures: { 1: makeEchoSig(1) },
    })
    // Already normalized -> exact same reference
    expect(sanitizeDeAiBatchState(clean)).toBe(clean)

    // Dirty fields get normalized and invalid echoSignatures removed
    const dirty = {
      ...clean,
      concurrency: 99,
      queue: [2, 2, -1, 1],
      perChapter: {
        "0": { status: "ready", attempts: 1 },
        "abc": { status: "ready", attempts: 1 },
        "1": null,
        "2": { status: "running", attempts: 1 },
      },
      echoSignatures: { "0": makeEchoSig(1), "bad": null },
    } as unknown as DeAiBatchState
    const sanitized = sanitizeDeAiBatchState(dirty)
    expect(sanitized.concurrency).toBe(5)
    expect(sanitized.queue).toEqual([2, 1])
    expect(Object.keys(sanitized.perChapter)).toEqual(["2"])
    expect("echoSignatures" in sanitized).toBe(false)

    // Concurrency normalized while valid echoSignatures preserved
    const sanitizedKeepEcho = sanitizeDeAiBatchState({
      ...clean,
      concurrency: 99,
      echoSignatures: { 1: makeEchoSig(1) },
    })
    expect(sanitizedKeepEcho.concurrency).toBe(5)
    expect(sanitizedKeepEcho.echoSignatures?.[1]).toEqual(makeEchoSig(1))

    // Non-object perChapter / echoSignatures
    const nonObj = {
      ...clean,
      perChapter: null,
      echoSignatures: "bad",
    } as unknown as DeAiBatchState
    const sanitizedNonObj = sanitizeDeAiBatchState(nonObj)
    expect(sanitizedNonObj.perChapter).toEqual({})
    expect("echoSignatures" in sanitizedNonObj).toBe(false)

    // loadDeAiBatchState null / non-object / valid
    expect(await loadDeAiBatchState("/p")).toBeNull()
    vfs.statusByProject.set("/p", makeBaseSessionStatus())
    expect(await loadDeAiBatchState("/p")).toBeNull()
    vfs.statusByProject.set("/p", makeBaseSessionStatus(clean))
    expect((await loadDeAiBatchState("/p"))?.batchId).toBe(clean.batchId)

    // updateDeAiBatchState & saveDeAiBatchState
    expect(await saveDeAiBatchState("/no-status", clean)).toBe(false)
    expect(await updateDeAiBatchState("/p", () => null)).toBeNull()
    expect(await saveDeAiBatchState("/p", makeBatchState({ batchId: "b-new" }))).toBe(true)
    expect((await loadDeAiBatchState("/p"))?.batchId).toBe("b-new")

    // createDeAiBatchState with default and custom now
    const createdDefault = createDeAiBatchState({ batchId: "b1", queue: [3, 1, 3], concurrency: 0 })
    expect(createdDefault.concurrency).toBe(1)
    expect(createdDefault.queue).toEqual([3, 1])
    const createdCustom = createDeAiBatchState({
      batchId: "b2",
      queue: [1],
      concurrency: 3,
      genre: "悬疑",
      now: () => "2026-08-20T00:00:00.000Z",
    })
    expect(createdCustom.startedAt).toBe("2026-08-20T00:00:00.000Z")

    // deriveRemainingQueue with non-object perChapter and all statuses
    expect(
      deriveRemainingQueue({
        ...clean,
        perChapter: null as unknown as DeAiBatchState["perChapter"],
      }),
    ).toEqual([1, 2])
    expect(
      deriveRemainingQueue(
        makeBatchState({
          queue: [1, 2, 3, 4, 5, 6, 7],
          perChapter: {
            1: { status: "pending", attempts: 0 },
            2: { status: "failed", attempts: 1 },
            3: { status: "running", attempts: 1 },
            4: { status: "ready", attempts: 1 },
            5: { status: "accepted", attempts: 1 },
            6: { status: "rejected", attempts: 1 },
            7: { status: "skipped", attempts: 1 },
          },
        }),
      ),
    ).toEqual([1, 2, 3])

    // resumeDeAiBatchState resets running -> pending, keeps valid echo, deletes empty echo
    const resumedWithEcho = resumeDeAiBatchState(
      makeBatchState({
        phase: "paused",
        perChapter: { 1: { status: "running", attempts: 1 }, 2: { status: "ready", attempts: 1 } },
        echoSignatures: { 1: makeEchoSig(1) },
      }),
    )
    expect(resumedWithEcho.perChapter[1]?.status).toBe("pending")
    expect(resumedWithEcho.echoSignatures?.[1]).toBeDefined()

    const resumedBadEcho = resumeDeAiBatchState(
      {
        ...makeBatchState({ phase: "paused" }),
        echoSignatures: { "0": makeEchoSig(1) },
      } as unknown as DeAiBatchState,
      () => "2026-08-20T01:00:00.000Z",
    )
    expect("echoSignatures" in resumedBadEcho).toBe(false)

    // DeAiBatchUnacceptedDraftsError <= 5 and > 5 chapters
    const errSmall = new DeAiBatchUnacceptedDraftsError([3, 1, 3])
    expect(errSmall.chapters).toEqual([1, 3])
    expect(errSmall.message).toContain("共 2 章")
    const errLarge = new DeAiBatchUnacceptedDraftsError([6, 5, 4, 3, 2, 1])
    expect(errLarge.chapters).toEqual([1, 2, 3, 4, 5, 6])
    expect(errLarge.message).toContain("等 6 章")
  })

  it("persistInitialDeAiBatchState covers all resume/fresh concurrency guards and fail-closed branches", async () => {
    const now = () => "2026-08-20T02:00:00.000Z"

    // canResume=false, empty queue -> returns immediately
    const emptyState = makeBatchState({ queue: [] })
    expect(
      await persistInitialDeAiBatchState({
        projectPath: "/p",
        state: emptyState,
        canResume: false,
        initialPhase: null,
        initialBatchId: null,
        forceFresh: false,
        concurrency: 2,
        now,
      }),
    ).toBe(emptyState)

    // canResume=false, forceFresh=false: blocked by concurrent running batch
    vfs.statusByProject.set("/p", makeBaseSessionStatus(makeBatchState({ batchId: "other", phase: "running" })))
    await expect(
      persistInitialDeAiBatchState({
        projectPath: "/p",
        state: makeBatchState({ batchId: "mine" }),
        canResume: false,
        initialPhase: null,
        initialBatchId: null,
        forceFresh: false,
        concurrency: 2,
        now,
      }),
    ).rejects.toThrow("已有运行中的并发批次")

    // canResume=false, forceFresh=false: blocked by unaccepted ready chapters in different batch
    vfs.statusByProject.set(
      "/p",
      makeBaseSessionStatus(
        makeBatchState({
          batchId: "other",
          phase: "completed",
          perChapter: { 1: { status: "ready", attempts: 1 } },
        }),
      ),
    )
    await expect(
      persistInitialDeAiBatchState({
        projectPath: "/p",
        state: makeBatchState({ batchId: "mine" }),
        canResume: false,
        initialPhase: null,
        initialBatchId: "prev-mine",
        forceFresh: false,
        concurrency: 2,
        now,
      }),
    ).rejects.toBeInstanceOf(DeAiBatchUnacceptedDraftsError)

    // canResume=false, forceFresh=true overwrites unconditionally
    const forced = await persistInitialDeAiBatchState({
      projectPath: "/p",
      state: makeBatchState({ batchId: "forced-1" }),
      canResume: false,
      initialPhase: null,
      initialBatchId: null,
      forceFresh: true,
      concurrency: 2,
      now,
    })
    expect(forced.batchId).toBe("forced-1")

    // canResume=false, forceFresh=false succeeds when no conflict
    vfs.statusByProject.set(
      "/p",
      makeBaseSessionStatus(makeBatchState({ batchId: "old", phase: "completed", perChapter: {} })),
    )
    const freshOk = await persistInitialDeAiBatchState({
      projectPath: "/p",
      state: makeBatchState({ batchId: "fresh-2" }),
      canResume: false,
      initialPhase: "completed",
      initialBatchId: "old",
      forceFresh: false,
      concurrency: 2,
      now,
    })
    expect(freshOk.batchId).toBe("fresh-2")

    // canResume=true branches:
    // (1) batch discarded (phase === "idle") -> returns discarded snapshot
    vfs.statusByProject.set("/p", makeBaseSessionStatus(makeBatchState({ batchId: "b1", phase: "idle" })))
    const resIdle = await persistInitialDeAiBatchState({
      projectPath: "/p",
      state: makeBatchState({ batchId: "b1" }),
      canResume: true,
      initialPhase: "paused",
      initialBatchId: "b1",
      forceFresh: false,
      concurrency: 2,
      now,
    })
    expect(resIdle.phase).toBe("idle")

    // (2) initialPhase !== "running" && current.phase === "running" -> blocked by concurrent running
    vfs.statusByProject.set("/p", makeBaseSessionStatus(makeBatchState({ batchId: "b1", phase: "running" })))
    await expect(
      persistInitialDeAiBatchState({
        projectPath: "/p",
        state: makeBatchState({ batchId: "b1" }),
        canResume: true,
        initialPhase: "paused",
        initialBatchId: "b1",
        forceFresh: false,
        concurrency: 2,
        now,
      }),
    ).rejects.toThrow("已有运行中的并发批次")

    // (3) remaining === 0 & phase === "completed" -> returns alreadyCompletedSnapshot
    vfs.statusByProject.set(
      "/p",
      makeBaseSessionStatus(
        makeBatchState({
          batchId: "b1",
          phase: "completed",
          queue: [1],
          perChapter: { 1: { status: "ready", attempts: 1 } },
        }),
      ),
    )
    const resCompleted = await persistInitialDeAiBatchState({
      projectPath: "/p",
      state: makeBatchState({ batchId: "b1", queue: [1] }),
      canResume: true,
      initialPhase: "paused",
      initialBatchId: "b1",
      forceFresh: false,
      concurrency: 2,
      now,
    })
    expect(resCompleted.phase).toBe("completed")

    // (4) remaining === 0 & phase === "paused" -> marks completed and persists
    vfs.statusByProject.set(
      "/p",
      makeBaseSessionStatus(
        makeBatchState({
          batchId: "b1",
          phase: "paused",
          queue: [1],
          perChapter: { 1: { status: "ready", attempts: 1 } },
        }),
      ),
    )
    const resDone = await persistInitialDeAiBatchState({
      projectPath: "/p",
      state: makeBatchState({ batchId: "b1", queue: [1] }),
      canResume: true,
      initialPhase: "paused",
      initialBatchId: "b1",
      forceFresh: false,
      concurrency: 2,
      now,
    })
    expect(resDone.phase).toBe("completed")

    // (5) different batchId running -> blocked by concurrent running
    vfs.statusByProject.set("/p", makeBaseSessionStatus(makeBatchState({ batchId: "other", phase: "running" })))
    await expect(
      persistInitialDeAiBatchState({
        projectPath: "/p",
        state: makeBatchState({ batchId: "b1" }),
        canResume: true,
        initialPhase: "paused",
        initialBatchId: "b1",
        forceFresh: false,
        concurrency: 2,
        now,
      }),
    ).rejects.toThrow("已有运行中的并发批次")

    // (6) different batchId with unaccepted ready chapters -> DeAiBatchUnacceptedDraftsError
    vfs.statusByProject.set(
      "/p",
      makeBaseSessionStatus(
        makeBatchState({
          batchId: "other",
          phase: "paused",
          perChapter: {
            3: { status: "ready", attempts: 1 },
            1: { status: "ready", attempts: 1 },
            2: { status: "failed", attempts: 1 },
          },
        }),
      ),
    )
    await expect(
      persistInitialDeAiBatchState({
        projectPath: "/p",
        state: makeBatchState({ batchId: "b1" }),
        canResume: true,
        initialPhase: "paused",
        initialBatchId: "b1",
        forceFresh: false,
        concurrency: 2,
        now,
      }),
    ).rejects.toBeInstanceOf(DeAiBatchUnacceptedDraftsError)

    // (7) different batchId without ready chapters -> blocked by replaced batch
    vfs.statusByProject.set("/p", makeBaseSessionStatus(makeBatchState({ batchId: "other", phase: "idle" })))
    await expect(
      persistInitialDeAiBatchState({
        projectPath: "/p",
        state: makeBatchState({ batchId: "b1" }),
        canResume: true,
        initialPhase: "paused",
        initialBatchId: "b1",
        forceFresh: false,
        concurrency: 2,
        now,
      }),
    ).rejects.toThrow("已被并发替换或清理")

    // (8) status.json missing -> mutator never invoked -> throws replaced batch
    await expect(
      persistInitialDeAiBatchState({
        projectPath: "/no-status-proj",
        state: makeBatchState({ batchId: "b1" }),
        canResume: true,
        initialPhase: "paused",
        initialBatchId: "b1",
        forceFresh: false,
        concurrency: 2,
        now,
      }),
    ).rejects.toThrow("已被并发替换或清理")

    // (9) normal resume succeeds
    vfs.statusByProject.set(
      "/p",
      makeBaseSessionStatus(
        makeBatchState({
          batchId: "b1",
          phase: "paused",
          queue: [1, 2],
          perChapter: { 1: { status: "running", attempts: 1 } },
        }),
      ),
    )
    const resumed = await persistInitialDeAiBatchState({
      projectPath: "/p",
      state: makeBatchState({ batchId: "b1", queue: [1, 2] }),
      canResume: true,
      initialPhase: "paused",
      initialBatchId: "b1",
      forceFresh: false,
      concurrency: 3,
      now,
    })
    expect(resumed.phase).toBe("running")
    expect(resumed.perChapter[1]?.status).toBe("pending")
    expect(resumed.concurrency).toBe(3)
  })

  it("createDeAiChapterStatePersister protects accepted/rejected, retries transient failures, and reconciles final state", async () => {
    const initial = makeBatchState({
      batchId: "b-persister",
      queue: [1, 2, 3],
      perChapter: {
        1: { status: "accepted", attempts: 1 },
        2: { status: "pending", attempts: 0 },
      },
      echoSignatures: { 1: makeEchoSig(1) },
    })
    vfs.statusByProject.set("/p", makeBaseSessionStatus(initial))

    // Use default nowIso parameter too
    const persister = createDeAiChapterStatePersister("/p", "b-persister")
    // Invalid chapter number & already-accepted chapter must be skipped (applyDeAiBatchPatchBatch returns null)
    persister.persistChapter(0, { status: "ready", attempts: 1 })
    persister.persistChapter(1, { status: "ready", attempts: 2 })
    await persister.flush()
    expect((await loadDeAiBatchState("/p"))?.perChapter[1]?.status).toBe("accepted")

    // Transient write failure retains failedChapters & failedEchos, then flush retries once
    vfs.statusWriteError = new Error("disk busy")
    persister.persistChapter(2, { status: "ready", attempts: 1 })
    persister.persistEchoSignature(2, makeEchoSig(2))
    persister.persistEchoSignature(0, makeEchoSig(9))
    await persister.flush()
    expect((await loadDeAiBatchState("/p"))?.perChapter[2]?.status).toBe("pending")

    // Next write succeeds on flushAndFinalize (reconciles failed patches + fallbackState)
    vfs.statusWriteError = null
    const fallback = makeBatchState({
      batchId: "b-persister",
      phase: "completed",
      queue: [1, 2, 3],
      perChapter: {
        1: { status: "ready", attempts: 1 }, // must NOT overwrite accepted
        2: { status: "ready", attempts: 1 },
        3: { status: "skipped", attempts: 1 },
      },
      echoSignatures: {
        1: makeEchoSig(99), // already exists -> preserved
        3: makeEchoSig(3), // missing -> backfilled
      },
    })
    const finalized = await persister.flushAndFinalize("completed", fallback)
    expect(finalized.phase).toBe("completed")
    expect(finalized.perChapter[1]?.status).toBe("accepted")
    expect(finalized.perChapter[2]?.status).toBe("ready")
    expect(finalized.perChapter[3]?.status).toBe("skipped")
    expect(finalized.echoSignatures?.[1]).toEqual(makeEchoSig(1))
    expect(finalized.echoSignatures?.[2]).toEqual(makeEchoSig(2))
    expect(finalized.echoSignatures?.[3]).toEqual(makeEchoSig(3))

    // Test retry directly inside flush() when statusWriteError clears before flush
    const persister2 = createDeAiChapterStatePersister("/p", "b-persister", () => "2026-08-20T05:00:00.000Z")
    vfs.statusByProject.set("/p", makeBaseSessionStatus(makeBatchState({ batchId: "b-persister", queue: [1, 2] })))
    let failCount = 0
    const origImpl = statusMocks.updateNovelSessionStatus.getMockImplementation()
    statusMocks.updateNovelSessionStatus.mockImplementation(async (pp, mut) => {
      if (failCount === 0) {
        failCount += 1
        throw new Error("transient io")
      }
      return origImpl ? origImpl(pp, mut) : null
    })
    persister2.persistChapter(1, { status: "ready", attempts: 1, updatedAt: "2026-08-20T06:00:00.000Z" })
    persister2.persistEchoSignature(1, makeEchoSig(5))
    await persister2.flush()
    expect((await loadDeAiBatchState("/p"))?.perChapter[1]?.status).toBe("ready")

    // When batch is idle/mismatch -> drain skips & flushAndFinalize returns fallbackState
    vfs.statusByProject.set("/p", makeBaseSessionStatus(makeBatchState({ batchId: "b-persister", phase: "idle" })))
    persister2.persistChapter(2, { status: "ready", attempts: 1 })
    await persister2.flush()
    const fallbackRes = await persister2.flushAndFinalize("paused", fallback)
    expect(fallbackRes).toBe(fallback)

    // Keep failedChapters & failedEchos populated across flush() into reconcileFinalDeAiBatchState
    const persister3 = createDeAiChapterStatePersister("/p3", "b-reconcile", () => "2026-08-20T07:00:00.000Z")
    vfs.statusByProject.set(
      "/p3",
      makeBaseSessionStatus(
        makeBatchState({
          batchId: "b-reconcile",
          queue: [1, 2, 3],
          perChapter: {
            1: { status: "accepted", attempts: 1 },
            2: { status: "pending", attempts: 0 },
          },
        }),
      ),
    )
    vfs.statusWriteError = new Error("persistent disk busy")
    persister3.persistChapter(0, { status: "ready", attempts: 1 })
    persister3.persistChapter(1, { status: "ready", attempts: 2 })
    persister3.persistChapter(2, { status: "ready", attempts: 1 })
    persister3.persistEchoSignature(0, makeEchoSig(9))
    persister3.persistEchoSignature(2, makeEchoSig(2))
    await persister3.flush()
    vfs.statusWriteError = null

    let reconcileCalls = 0
    statusMocks.updateNovelSessionStatus.mockImplementation(async (pp, mut) => {
      reconcileCalls += 1
      // First call inside flushAndFinalize is its internal flush() retry -> fail to preserve failedChapters/failedEchos; 2nd call (reconcile) succeeds
      if (reconcileCalls === 1) {
        throw new Error("flush retry failed")
      }
      return origImpl ? origImpl(pp, mut) : null
    })
    const fallbackWithInvalidKeys = {
      ...makeBatchState({
        batchId: "b-reconcile",
        phase: "completed",
        queue: [1, 2, 3],
        perChapter: { 3: { status: "skipped", attempts: 1 } },
      }),
      perChapter: {
        0: { status: "ready", attempts: 1 },
        3: { status: "skipped", attempts: 1 },
      },
      echoSignatures: {
        0: makeEchoSig(8),
        3: makeEchoSig(3),
      },
    } as DeAiBatchState
    const reconciled = await persister3.flushAndFinalize("completed", fallbackWithInvalidKeys)
    expect(reconciled.perChapter[1]?.status).toBe("accepted")
    expect(reconciled.perChapter[2]?.status).toBe("ready")
    expect(reconciled.perChapter[3]?.status).toBe("skipped")
    expect(reconciled.echoSignatures?.[2]).toEqual(makeEchoSig(2))
    expect(reconciled.echoSignatures?.[3]).toEqual(makeEchoSig(3))
    if (origImpl) statusMocks.updateNovelSessionStatus.mockImplementation(origImpl)
  })
})

// ============================================================================
// 3. de-ai-batch/scheduler.ts
// ============================================================================
describe("wave2-a: de-ai-batch/scheduler.ts", () => {
  beforeEach(() => {
    resetVfsAndMocks()
  })

  it("isAllowedDeAiBatchChapterPath enforces CWE-22 whitelist", () => {
    expect(isAllowedDeAiBatchChapterPath("/proj", "/proj/wiki/chapters/第1章.md")).toBe(true)
    expect(isAllowedDeAiBatchChapterPath("/proj", "/proj/QM/chapters/vol1/ch2.MD")).toBe(true)
    expect(isAllowedDeAiBatchChapterPath("/proj", "")).toBe(false)
    expect(isAllowedDeAiBatchChapterPath("", "/proj/wiki/chapters/1.md")).toBe(false)
    expect(isAllowedDeAiBatchChapterPath("/proj", "/proj/wiki/chapters/1\x00.md")).toBe(false)
    expect(isAllowedDeAiBatchChapterPath("/proj", "/proj/wiki/chapters/%2e%2e/x.md")).toBe(false)
    expect(isAllowedDeAiBatchChapterPath("/proj", "/proj/wiki/chapters/1.md/")).toBe(false)
    expect(isAllowedDeAiBatchChapterPath("/proj", "/proj/wiki/chapters/../x.md")).toBe(false)
    expect(isAllowedDeAiBatchChapterPath("/", "/wiki/chapters/1.md")).toBe(false)
    expect(isAllowedDeAiBatchChapterPath("/proj", "/proj/wiki/chapters/.md")).toBe(false)
    expect(isAllowedDeAiBatchChapterPath("/proj", "/proj/wiki/chapters/1.txt")).toBe(false)
    expect(isAllowedDeAiBatchChapterPath("/proj", "/proj/wiki/chapters")).toBe(false)
    expect(isAllowedDeAiBatchChapterPath("/proj", "/proj/wiki/other/1.md")).toBe(false)
    expect(
      isAllowedDeAiBatchChapterPath(
        123 as unknown as string,
        "/proj/wiki/chapters/1.md",
      ),
    ).toBe(false)
  })

  it("runDeAiBatch covers full pipeline, unified runtime, voiceprint targetProfile, echo detection, skipClean, onProgress error, transient retry, blank LLM, and abort", async () => {
    // Empty wiki/chapters -> throws
    vfs.dirs.set("/empty/wiki/chapters", [])
    await expect(runDeAiBatch("/empty", { llmConfig: MOCK_LLM_CONFIG })).rejects.toThrow("未找到可处理的章节")

    // Seed project with meta, user memory, 3 chapters
    const slopText =
      "---\nchapter_number: 1\ntitle: 第一章\n---\n\n" +
      "他不禁深吸一口气，仿佛整个世界都安静了。仿佛时间都停止了，他不禁感到一阵恍惚。命运的齿轮缓缓转动，空气中弥漫着难以言喻的气息，林默心中涌起一丝淡淡的违和感。忌词出现一次，忌词再出现一次。"
    const cleanText = "---\nchapter_number: 2\ntitle: 第二章\n---\n\n雨停了。他推开门走到院里，拿起扫帚扫干净台阶上的落叶。"
    const echoText =
      "---\nchapter_number: 3\ntitle: 第三章\n---\n\n" +
      "他不禁深吸一口气，仿佛整个世界都安静了。仿佛时间都停止了，他不禁感到一阵恍惚。命运的齿轮缓缓转动，空气中弥漫着难以言喻的气息，林默心中涌起一丝淡淡的违和感。"

    seedFile("/book/.novel/project-meta.json", JSON.stringify({ genre: "玄幻" }))
    seedFile(
      "/book/.novel/user-memory.json",
      JSON.stringify({
        version: "user-memory/1.0",
        preferences: [
          {
            id: "u1",
            category: "vocabulary",
            key: "avoid_words",
            value: "忌词",
            source: "manual",
            updatedAt: "2026-08-01",
          },
        ],
        deAiWeights: {
          categoryBoosts: { slop: 1.5 },
          severityThreshold: "high",
          genreOverrides: {},
        },
        reviewCalibration: {
          dimensionWeights: {},
          severityDeductions: {},
        },
        updatedAt: "2026-08-01",
      }),
    )
    seedFile("/book/wiki/chapters/第1章.md", slopText)
    seedFile("/book/wiki/chapters/第2章.md", cleanText)
    seedFile("/book/wiki/chapters/第3章.md", echoText)
    vfs.statusByProject.set("/book", makeBaseSessionStatus())

    deAiAdapterMocks.resolveUnifiedDeAiRuntime.mockResolvedValueOnce({
      skillPrompt: "自定义去AI技能",
      tieredTable: undefined,
    })

    const targetProfile: Per1kTargetProfile = {
      targets: { short_sentence_ratio: 20, dialogue_ratio: 15 },
      tolerance: 0.2,
      minSampleChars: 10,
    }

    let progressCalls = 0
    const summary = await runDeAiBatch("/book", {
      llmConfig: MOCK_LLM_CONFIG,
      concurrency: 1,
      skipCleanChapters: true,
      targetProfile,
      onProgress: () => {
        progressCalls += 1
        if (progressCalls === 1) throw new Error("ui callback error")
      },
    })

    expect(summary.phase).toBe("completed")
    expect(summary.total).toBe(3)
    expect(summary.processed).toBe(2)
    expect(summary.skipped).toBe(1)
    expect(summary.failed).toHaveLength(0)

    // Verify draft 3 recorded echoChapters referencing chapter 1 and recoveryDeltas
    const draft3Raw = vfs.files.get("/book/.novel/de-ai-batch-drafts/3.json")?.content
    expect(draft3Raw).toBeDefined()
    const draft3 = JSON.parse(draft3Raw!) as DeAiBatchDraftArtifact
    expect(draft3.recoveryDeltas?.length).toBeGreaterThan(0)

    // Test resolveUnifiedDeAiRuntime failure fallback + missing chapter + empty chapter + transient retry + blank LLM + business error
    seedFile("/errbook/wiki/chapters/第1章.md", "   \n  ")
    seedFile("/errbook/wiki/chapters/第2章.md", slopText)
    seedFile("/errbook/wiki/chapters/第3章.md", slopText)
    seedFile("/errbook/wiki/chapters/第4章.md", slopText)
    vfs.statusByProject.set("/errbook", makeBaseSessionStatus())
    deAiAdapterMocks.resolveUnifiedDeAiRuntime.mockRejectedValueOnce(new Error("runtime fail"))

    let ch2Attempt = 0
    llmStreamMocks.streamChatManaged.mockImplementation(
      async (_cfg: LlmConfig, msgs: ChatMessage[], callbacks: StreamCallbacks) => {
        const userText = msgs.map((m) => m.content).join("\n")
        if (ch2Attempt === 0) {
          ch2Attempt += 1
          callbacks.onError(new Error("429 rate limit"))
          return
        }
        if (ch2Attempt === 1) {
          ch2Attempt += 1
          callbacks.onToken("   ") // blank response rejected
          callbacks.onDone()
          return
        }
        if (ch2Attempt === 2) {
          ch2Attempt += 1
          callbacks.onError(new Error("400 invalid argument")) // non-transient
          return
        }
        expect(userText.length).toBeGreaterThan(0)
        callbacks.onToken("成功改写正文。")
        callbacks.onDone()
      },
    )

    const errSummary = await runDeAiBatch("/errbook", {
      llmConfig: MOCK_LLM_CONFIG,
      chapterNumbers: [1, 2, 3, 4, 99],
      avoidWords: ["", "忌词"],
      concurrency: 1,
      forceFresh: true,
    })
    expect(errSummary.failed.length).toBeGreaterThanOrEqual(3)
    expect(errSummary.processed).toBe(1)

    // Test AbortSignal: transport finishes onDone after signal aborted -> chapter resets to pending, phase="paused"
    seedFile("/abortbook/wiki/chapters/第1章.md", slopText)
    vfs.statusByProject.set("/abortbook", makeBaseSessionStatus())
    const ac = new AbortController()
    llmStreamMocks.streamChatManaged.mockImplementationOnce(
      async (_cfg: LlmConfig, _msgs: ChatMessage[], callbacks: StreamCallbacks) => {
        ac.abort()
        callbacks.onToken("partial")
        callbacks.onDone()
      },
    )
    const abortSummary = await runDeAiBatch("/abortbook", {
      llmConfig: MOCK_LLM_CONFIG,
      chapterNumbers: [1],
      signal: ac.signal,
    })
    expect(abortSummary.phase).toBe("paused")
    expect((await loadDeAiBatchState("/abortbook"))?.perChapter[1]?.status).toBe("pending")

    // Test early return when resumed batch is already idle/completed (effectiveRemaining === 0)
    vfs.statusByProject.set(
      "/abortbook",
      makeBaseSessionStatus(
        makeBatchState({
          batchId: "b-already-done",
          phase: "paused",
          queue: [1],
          perChapter: { 1: { status: "ready", attempts: 1 } },
        }),
      ),
    )
    const earlySummary = await runDeAiBatch("/abortbook", { llmConfig: MOCK_LLM_CONFIG })
    expect(earlySummary.phase).toBe("completed")
    expect(earlySummary.processed).toBe(1)

    // Resume a paused batch carrying persisted echoSignatures with remaining pending chapter + custom tieredTable
    deAiAdapterMocks.resolveUnifiedDeAiRuntime.mockResolvedValueOnce({
      skillPrompt: "自定义去AI技能",
      tieredTable: [],
    })
    seedFile("/resumeecho/wiki/chapters/第1章.md", slopText)
    seedFile("/resumeecho/wiki/chapters/第2章.md", slopText)
    vfs.statusByProject.set(
      "/resumeecho",
      makeBaseSessionStatus(
        makeBatchState({
          batchId: "b-resume-echo",
          phase: "paused",
          queue: [1, 2],
          perChapter: {
            1: { status: "ready", attempts: 1 },
            2: { status: "pending", attempts: 0 },
          },
          echoSignatures: { 1: makeEchoSig(1) },
        }),
      ),
    )
    const resumeEchoSummary = await runDeAiBatch("/resumeecho", { llmConfig: MOCK_LLM_CONFIG })
    expect(resumeEchoSummary.phase).toBe("completed")
    expect(resumeEchoSummary.processed).toBe(2)
  })

  it("acceptAllDeAiBatchDrafts, acceptDeAiBatchDraft, rejectDeAiBatchDraft, and discardDeAiBatch cover all error/conflict/partial-write branches", async () => {
    // Missing state -> empty result / false
    expect(await acceptAllDeAiBatchDrafts("/no-state")).toEqual({
      accepted: 0,
      skipped: 0,
      conflicts: [],
      errors: [],
    })
    expect(await rejectDeAiBatchDraft("/no-state", 1)).toBe(false)
    expect(await rejectDeAiBatchDraft("/no-state", 0)).toBe(false)
    expect(await discardDeAiBatch("/no-state")).toBe(false)
    // Status exists without de_ai_batch -> mutator sees current=null
    vfs.statusByProject.set("/no-batch", makeBaseSessionStatus())
    expect(await rejectDeAiBatchDraft("/no-batch", 1)).toBe(false)
    expect(await discardDeAiBatch("/no-batch")).toBe(false)

    const batchId = "b-accept"
    const orig1 = "---\ntitle: 第一章\n---\n\n旧正文1。"
    const orig2 = "---\ntitle: 第二章\n---\n\n旧正文2。"
    const orig3 = "---\ntitle: 第三章\n---\n\n磁盘已被改写。"
    const orig4 = "---\ntitle: 第四章\n---\n\n旧正文4。"

    seedFile("/acc/wiki/chapters/第1章.md", orig1)
    seedFile("/acc/wiki/chapters/第2章.md", orig2)
    seedFile("/acc/wiki/chapters/第3章.md", orig3)
    seedFile("/acc/wiki/chapters/第4章.md", orig4)

    const makeDraft = (ch: number, overrides: Partial<DeAiBatchDraftArtifact> = {}): DeAiBatchDraftArtifact => ({
      schemaVersion: DE_AI_BATCH_SCHEMA,
      batchId,
      chapterNumber: ch,
      sourcePath: `/acc/wiki/chapters/第${ch}章.md`,
      originalContent: orig1,
      candidateContent: `新正文${ch}。`,
      dualPassScore: 5,
      avoidWordsHits: [],
      skillVersion: "v1",
      createdAt: "2026-08-20T00:00:00.000Z",
      updatedAt: "2026-08-20T00:00:00.000Z",
      ...overrides,
    })

    // ch1: valid ready -> accepted
    seedFile("/acc/.novel/de-ai-batch-drafts/1.json", JSON.stringify(makeDraft(1, { originalContent: orig1 })))
    // ch2: chapter read error inside lock
    seedFile("/acc/.novel/de-ai-batch-drafts/2.json", JSON.stringify(makeDraft(2, { originalContent: orig2 })))
    // ch3: conflict (changed on disk)
    seedFile("/acc/.novel/de-ai-batch-drafts/3.json", JSON.stringify(makeDraft(3, { originalContent: "旧版本不同" })))
    // ch4: unsafe sourcePath in artifact
    seedFile(
      "/acc/.novel/de-ai-batch-drafts/4.json",
      JSON.stringify(makeDraft(4, { sourcePath: "/acc/outside/第4章.md" })),
    )
    // ch5: draft corrupt JSON
    seedFile("/acc/.novel/de-ai-batch-drafts/5.json", "{broken")
    // ch6: draft schema mismatch
    seedFile("/acc/.novel/de-ai-batch-drafts/6.json", JSON.stringify({ schemaVersion: "wrong" }))
    // ch7: draft batch mismatch
    seedFile("/acc/.novel/de-ai-batch-drafts/7.json", JSON.stringify(makeDraft(7, { batchId: "other-batch" })))
    // ch8: draft read error
    vfs.readErrors.set("/acc/.novel/de-ai-batch-drafts/8.json", new Error("EACCES"))
    // ch9: draft missing -> skipped
    // ch10: draft valid but chapter file missing on disk -> skipped
    seedFile("/acc/.novel/de-ai-batch-drafts/10.json", JSON.stringify(makeDraft(10)))
    // ch11: not ready -> skipped

    vfs.statusByProject.set(
      "/acc",
      makeBaseSessionStatus(
        makeBatchState({
          batchId,
          phase: "completed",
          queue: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
          perChapter: {
            1: { status: "ready", attempts: 1 },
            2: { status: "ready", attempts: 1 },
            3: { status: "ready", attempts: 1 },
            4: { status: "ready", attempts: 1 },
            5: { status: "ready", attempts: 1 },
            6: { status: "ready", attempts: 1 },
            7: { status: "ready", attempts: 1 },
            8: { status: "ready", attempts: 1 },
            9: { status: "ready", attempts: 1 },
            10: { status: "ready", attempts: 1 },
            11: { status: "failed", attempts: 1 },
          },
        }),
      ),
    )

    vfs.readErrors.set("/acc/wiki/chapters/第2章.md", new Error("EIO"))
    wikiFtsSyncMocks.syncWikiFtsAfterWrite.mockRejectedValueOnce(new Error("fts sync err"))

    const res = await acceptAllDeAiBatchDrafts("/acc")
    expect(res.accepted).toBe(1)
    expect(res.conflicts).toEqual([{ chapterNumber: 3, reason: "changed" }])
    expect(res.errors.map((e) => e.reason).sort()).toEqual([
      "chapter_read_error",
      "draft_batch_mismatch",
      "draft_corrupt",
      "draft_read_error",
      "draft_schema_mismatch",
      "invalid_chapter_path",
    ])
    expect(res.skipped).toBe(4) // ch3 conflict + ch9 missing draft + ch10 missing chapter + ch11 non-ready

    // Single acceptDeAiBatchDraft returns false for already accepted ch1, invalid chapter number skips without persisting
    expect(await acceptDeAiBatchDraft("/acc", 1)).toBe(false)
    expect((await acceptAllDeAiBatchDrafts("/acc", { chapterNumbers: [-1] })).skipped).toBe(1)

    // Unsafe chapter file path returned by findChapterFileByNumber -> rejected invalid_chapter_path
    vfs.dirs.set("/unsafe-ch/wiki/chapters", [
      { name: "第1章.md", path: "/outside/第1章.md", is_dir: false },
    ])
    seedFile(
      "/unsafe-ch/.novel/de-ai-batch-drafts/1.json",
      JSON.stringify(
        makeDraft(1, {
          sourcePath: "/unsafe-ch/wiki/chapters/第1章.md",
          originalContent: orig1,
        }),
      ),
    )
    vfs.statusByProject.set(
      "/unsafe-ch",
      makeBaseSessionStatus(
        makeBatchState({
          batchId,
          phase: "completed",
          queue: [1],
          perChapter: { 1: { status: "ready", attempts: 1 } },
        }),
      ),
    )
    const unsafeRes = await acceptAllDeAiBatchDrafts("/unsafe-ch")
    expect(unsafeRes.errors).toHaveLength(1)
    expect(unsafeRes.errors[0]?.reason).toBe("invalid_chapter_path")

    // Concurrent status flip during accept write: (a) becomes idle, (b) chapter entry removed from perChapter
    seedFile("/acc-flip/wiki/chapters/第1章.md", orig1)
    seedFile(
      "/acc-flip/.novel/de-ai-batch-drafts/1.json",
      JSON.stringify(makeDraft(1, { sourcePath: "/acc-flip/wiki/chapters/第1章.md", originalContent: orig1 })),
    )
    vfs.statusByProject.set(
      "/acc-flip",
      makeBaseSessionStatus(
        makeBatchState({ batchId, phase: "completed", queue: [1], perChapter: { 1: { status: "ready", attempts: 1 } } }),
      ),
    )
    const baseWriteAtomic = fsMocks.writeFileAtomic.getMockImplementation()
    fsMocks.writeFileAtomic.mockImplementationOnce(async (p: string, c: string) => {
      if (baseWriteAtomic) await baseWriteAtomic(p, c)
      vfs.statusByProject.set(
        "/acc-flip",
        makeBaseSessionStatus(makeBatchState({ batchId, phase: "idle", queue: [], perChapter: {} })),
      )
    })
    expect((await acceptAllDeAiBatchDrafts("/acc-flip")).accepted).toBe(1)

    seedFile("/acc-drop/wiki/chapters/第1章.md", orig1)
    seedFile(
      "/acc-drop/.novel/de-ai-batch-drafts/1.json",
      JSON.stringify(makeDraft(1, { sourcePath: "/acc-drop/wiki/chapters/第1章.md", originalContent: orig1 })),
    )
    vfs.statusByProject.set(
      "/acc-drop",
      makeBaseSessionStatus(
        makeBatchState({ batchId, phase: "completed", queue: [1], perChapter: { 1: { status: "ready", attempts: 1 } } }),
      ),
    )
    fsMocks.writeFileAtomic.mockImplementationOnce(async (p: string, c: string) => {
      if (baseWriteAtomic) await baseWriteAtomic(p, c)
      vfs.statusByProject.set(
        "/acc-drop",
        makeBaseSessionStatus(makeBatchState({ batchId, phase: "completed", queue: [1], perChapter: {} })),
      )
    })
    expect((await acceptAllDeAiBatchDrafts("/acc-drop")).accepted).toBe(1)

    // Partial write failure: ch12 succeeds then ch13 writeFileAtomic throws, AND status persist fails
    seedFile("/acc2/wiki/chapters/第12章.md", "---\ntitle: 12\n---\n\n旧12")
    seedFile("/acc2/wiki/chapters/第13章.md", "---\ntitle: 13\n---\n\n旧13")
    seedFile(
      "/acc2/.novel/de-ai-batch-drafts/12.json",
      JSON.stringify(
        makeDraft(12, {
          sourcePath: "/acc2/wiki/chapters/第12章.md",
          originalContent: "---\ntitle: 12\n---\n\n旧12",
        }),
      ),
    )
    seedFile(
      "/acc2/.novel/de-ai-batch-drafts/13.json",
      JSON.stringify(
        makeDraft(13, {
          sourcePath: "/acc2/wiki/chapters/第13章.md",
          originalContent: "---\ntitle: 13\n---\n\n旧13",
        }),
      ),
    )
    vfs.statusByProject.set(
      "/acc2",
      makeBaseSessionStatus(
        makeBatchState({
          batchId,
          phase: "completed",
          queue: [12, 13],
          perChapter: {
            12: { status: "ready", attempts: 1 },
            13: { status: "ready", attempts: 1 },
          },
        }),
      ),
    )
    vfs.writeErrors.set("/acc2/wiki/chapters/第13章.md", new Error("ENOSPC"))
    vfs.statusWriteError = new Error("status write fail")
    await expect(acceptAllDeAiBatchDrafts("/acc2", { chapterNumbers: [12, 13] })).rejects.toThrow("ENOSPC")
    vfs.statusWriteError = null

    // rejectDeAiBatchDraft: non-ready -> false, ready -> true
    expect(await rejectDeAiBatchDraft("/acc2", 99)).toBe(false)
    expect(await rejectDeAiBatchDraft("/acc2", 12)).toBe(true)
    expect((await loadDeAiBatchState("/acc2"))?.perChapter[12]?.status).toBe("rejected")

    // discardDeAiBatch deletes drafts, skips invalid chapter key 0, & ignores deleteFile error
    const currentAcc2 = vfs.statusByProject.get("/acc2")
    if (currentAcc2?.de_ai_batch) {
      currentAcc2.de_ai_batch.perChapter[0] = { status: "ready", attempts: 1 }
    }
    vfs.deleteErrors.set("/acc2/.novel/de-ai-batch-drafts/12.json", new Error("EACCES"))
    expect(await discardDeAiBatch("/acc2")).toBe(true)
    expect((await loadDeAiBatchState("/acc2"))?.phase).toBe("idle")
  })
})

// ============================================================================
// 4. openkb-linter.ts
// ============================================================================
describe("wave2-a: openkb-linter.ts", () => {
  beforeEach(() => {
    resetVfsAndMocks()
  })

  it("lintOpenKbWiki detects all 5 dimensions + unreadablePages + inbound links + exempt indexes", () => {
    const report = lintOpenKbWiki(
      [
        {
          path: "wiki/index.md",
          content: "总目录 [[林默]] [[broken-page]] `[[ignored-inline]]`\n```\n[[ignored-fenced]]\n```\n[[unreadable-doc|别名#节]]",
        },
        {
          path: "wiki/characters/linmo.md",
          content: [
            "---",
            "type: character",
            "title: [林默]",
            "aliases: 默哥，小默",
            "related: [北城, 不存在的关联, wiki/characters/linmo.md]",
            "valid_from: 10",
            "valid_until: 5",
            "first_appearance: 8",
            "last_appearance: 3",
            "status: alive",
            "is_alive: false",
            "created: 2026-08-10",
            "updated: 2026-08-05",
            "---",
            "自链接 [[linmo]]",
          ].join("\n"),
        },
        {
          path: "wiki/characters/villain.md",
          content: [
            "---",
            "type: character",
            "title: 林·默",
            "aliases: '   '",
            "status: dead",
            "is_alive: true",
            "updated: 2026-02-30",
            "---",
            "正文无链接",
          ].join("\n"),
        },
        {
          path: "wiki/world/north-city.md",
          content: [
            "---",
            "type: location",
            "title: 北城",
            "status: superseded",
            "updated: 2026-09-01",
            "---",
            "被引用条目",
          ].join("\n"),
        },
        {
          path: "wiki/world/stale-draft.md",
          content: [
            "---",
            "type: lore",
            "title: 陈旧草案",
            "status: draft",
            "updated: 2025-01-01",
            "---",
            "被外部章节引用",
          ].join("\n"),
        },
        {
          path: "wiki/world/no-fm.md",
          content: "没有任何 frontmatter 的孤立页",
        },
        {
          path: "wiki/world/missing-fields.md",
          content: "---\ntitle: 缺字段页\n---\n内容",
        },
        {
          path: "wiki/world/punct-only.md",
          content: "---\ntype: lore\ntitle: '---'\nupdated: 2026-08-01\n---\n[[北城]]",
        },
        {
          path: "wiki/world/bad-dates.md",
          content: "---\ntype: lore\ntitle: 坏日期\ncreated: not-a-date\nupdated: 2026-13-45\n---\n[[北城]]",
        },
      ],
      {
        today: "2026-08-15",
        staleDays: 180,
        inboundSourcePages: [
          {
            path: "wiki/chapters/ch1.md",
            content: "---\nrelated: [陈旧草案, 不存在关联]\n---\n提及 [[北城]] [[不存在]]",
          },
        ],
        unreadablePages: [{ path: "wiki/lore/unreadable-doc.md", error: "EACCES" }],
      },
    )

    expect(report.scannedPages).toBe(9)
    expect(report.byDimension.broken_wikilink).toBe(1) // broken-page only (unreadable-doc is registered!)
    expect(report.byDimension.alias_collision).toBe(1) // 林默 vs 林·默
    expect(report.byDimension.orphan_entry).toBeGreaterThanOrEqual(2)
    expect(report.byDimension.missing_frontmatter).toBeGreaterThanOrEqual(3)
    expect(report.byDimension.contradictory_metadata).toBeGreaterThanOrEqual(7)
    expect(report.byDimension.read_error).toBe(1)
    expect(report.unreadablePaths).toEqual(["wiki/lore/unreadable-doc.md"])
  })

  it("lintProjectOpenKbWiki handles missing wiki dir, non-ENOENT error, empty wiki, cache hits, non-string read, read errors, and chapter/source routing", async () => {
    // Missing wiki/ -> empty report
    expect((await lintProjectOpenKbWiki("/no-wiki")).scannedPages).toBe(0)

    // Non-ENOENT listDirectory error -> throws
    vfs.listErrors.set("/err-wiki/wiki", new Error("EACCES"))
    await expect(lintProjectOpenKbWiki("/err-wiki")).rejects.toThrow("EACCES")

    // Only dotfiles / non-md -> empty report
    vfs.dirs.set("/only-dot/wiki", [
      { name: ".hidden.md", path: "/only-dot/wiki/.hidden.md", is_dir: false },
      { name: "notes.txt", path: "/only-dot/wiki/notes.txt", is_dir: false },
      { name: "empty-sub", path: "/only-dot/wiki/empty-sub", is_dir: true },
    ])
    expect((await lintProjectOpenKbWiki("/only-dot")).scannedPages).toBe(0)

    // Full project scan with nested dirs, chapters, sources, unreadable file, non-string read, mtime cache
    seedFile(
      "/kb/wiki/characters/hero.md",
      "---\ntype: character\ntitle: 主角\nupdated: 2026-08-01\n---\n[[sources-note]]",
      500,
    )
    seedFile("/kb/wiki/chapters/ch1.md", "第一章提及 [[主角]]", 500)
    seedFile("/kb/wiki/sources/ref1.md", "---\ntype: source\ntitle: 资料\nupdated: 2026-08-01\n---\n[[主角]]", 500)
    seedFile("/kb/wiki/broken.md", "placeholder", 500)
    vfs.readErrors.set("/kb/wiki/broken.md", new Error("EIO"))

    // Also include a file without mtime_ms and one returning non-string
    vfs.dirs.set("/kb/wiki", [
      { name: "characters", path: "/kb/wiki/characters", is_dir: true, children: [
        { name: "hero.md", path: "/kb/wiki/characters/hero.md", is_dir: false, mtime_ms: 500 },
      ] },
      { name: "chapters", path: "/kb/wiki/chapters", is_dir: true, children: [
        { name: "ch1.md", path: "/kb/wiki/chapters/ch1.md", is_dir: false, mtime_ms: 500 },
      ] },
      { name: "sources", path: "/kb/wiki/sources", is_dir: true, children: [
        { name: "ref1.md", path: "/kb/wiki/sources/ref1.md", is_dir: false }, // no mtime_ms
      ] },
      { name: "broken.md", path: "/kb/wiki/broken.md", is_dir: false, mtime_ms: 500 },
      { name: "weird.md", path: "/outside/weird.md", is_dir: false, mtime_ms: 500 },
    ])
    const baseRead = fsMocks.readFile.getMockImplementation()
    fsMocks.readFile.mockImplementation(async (p: string) => {
      if (normVfsPath(p) === "/outside/weird.md") {
        return undefined as unknown as string
      }
      return baseRead ? baseRead(p) : ""
    })

    const r1 = await lintProjectOpenKbWiki("/kb", {
      today: "2026-08-10",
      inboundSourcePages: [
        { path: "wiki/chapters/extra.md", content: "---\nrelated: [主角, missing-rel]\n---\n[[主角]]" },
      ],
    })
    expect(r1.scannedPages).toBe(1) // hero.md (chapters & sources routed to inbound, broken unreadable, weird skipped)
    expect(r1.byDimension.read_error).toBe(1)

    // Second run hits cache for hero.md & ch1.md
    const readCountBefore = fsMocks.readFile.mock.calls.length
    const r2 = await lintProjectOpenKbWiki("/kb", { today: "2026-08-10" })
    expect(r2.scannedPages).toBe(1)
    // hero.md & ch1.md were cached, so fewer reads than 5
    expect(fsMocks.readFile.mock.calls.length - readCountBefore).toBeLessThan(5)

    // Clear cache forces re-read
    clearOpenKbLinterCache()
    await lintProjectOpenKbWiki("/kb", { today: "2026-08-10" })
  })
})

// ============================================================================
// 5. timeline.ts
// ============================================================================
describe("wave2-a: timeline.ts", () => {
  beforeEach(() => {
    resetVfsAndMocks()
  })

  it("loadTimeline handles missing, BOM, valid calendar, non-missing read error, and all invalid schema rejections", async () => {
    // Missing -> empty
    expect(await loadTimeline("/tl")).toEqual({ version: 1, entries: [], serial: 0, updatedAt: "" })

    // Non-missing error -> rethrows
    vfs.readErrors.set("/tl-err/.novel/timeline.json", new Error("EACCES"))
    await expect(loadTimeline("/tl-err")).rejects.toThrow("EACCES")

    // Valid with UTF-8 BOM + calendar + importance
    const validDoc: TimelineFile = {
      version: 1,
      entries: [
        { chapterNumber: 2, event: "大战", calendarLabel: "秋", era: "天元", importance: "turning_point" },
        { chapterNumber: 1, event: "启程", importance: "minor" },
      ],
      serial: 2,
      updatedAt: "2026-08-01",
      calendar: {
        calendarName: "天元历",
        epochLabel: "天元",
        chapterUnitLabel: "章",
        anchors: [{ chapterNumber: 1, calendarDate: "元年春", era: "天元", note: "开端" }],
      },
    }
    seedFile("/tl/.novel/timeline.json", `\uFEFF${JSON.stringify(validDoc)}`)
    const loaded = await loadTimeline("/tl")
    expect(loaded.entries).toHaveLength(2)
    expect((await getTimelineEvents("/tl")).map((e) => e.chapterNumber)).toEqual([1, 2])

    // Invalid schema cases
    const invalidDocs: unknown[] = [
      { version: 2, entries: [], serial: 0, updatedAt: "" },
      { version: 1, entries: "bad", serial: 0, updatedAt: "" },
      { version: 1, entries: [], serial: -1, updatedAt: "" },
      { version: 1, entries: [], serial: 0, updatedAt: 123 },
      { version: 1, entries: [null], serial: 0, updatedAt: "" },
      { version: 1, entries: [{ chapterNumber: 1.5, event: "a" }], serial: 0, updatedAt: "" },
      { version: 1, entries: [{ chapterNumber: 1, event: "a", calendarLabel: 1 }], serial: 0, updatedAt: "" },
      { version: 1, entries: [{ chapterNumber: 1, event: "a", era: 1 }], serial: 0, updatedAt: "" },
      { version: 1, entries: [{ chapterNumber: 1, event: "a", importance: "huge" }], serial: 0, updatedAt: "" },
      { version: 1, entries: [], serial: 0, updatedAt: "", calendar: null },
      { version: 1, entries: [], serial: 0, updatedAt: "", calendar: { calendarName: 1, epochLabel: "", chapterUnitLabel: "", anchors: [] } },
      { version: 1, entries: [], serial: 0, updatedAt: "", calendar: { calendarName: "c", epochLabel: "e", chapterUnitLabel: "u", anchors: [null] } },
      { version: 1, entries: [], serial: 0, updatedAt: "", calendar: { calendarName: "c", epochLabel: "e", chapterUnitLabel: "u", anchors: [{ chapterNumber: 0, calendarDate: "d" }] } },
    ]
    for (let i = 0; i < invalidDocs.length; i += 1) {
      seedFile(`/tl-bad-${i}/.novel/timeline.json`, JSON.stringify(invalidDocs[i]))
      await expect(loadTimeline(`/tl-bad-${i}`)).rejects.toThrow("Invalid timeline document")
    }
  })

  it("mergeSnapshotTimeline, removeChapterTimelineEvents, saveTimelineCalendar, upsertTimelineEntry, deleteTimelineEntry, and serial exhaustion", async () => {
    // Empty events -> no-op
    await mergeSnapshotTimeline("/tl-ops", 1, [])
    expect(vfs.files.has("/tl-ops/.novel/timeline.json")).toBe(false)

    // Merge & deduplicate
    await mergeSnapshotTimeline("/tl-ops", 1, ["事件A", "事件A", "事件B"])
    await mergeSnapshotTimeline("/tl-ops", 2, ["事件C"])
    expect((await getTimelineEvents("/tl-ops"))).toHaveLength(3)

    // removeChapterTimelineEvents: miss -> false; hit -> true
    expect(await removeChapterTimelineEvents("/tl-ops", 99)).toBe(false)
    expect(await removeChapterTimelineEvents("/tl-ops", 2)).toBe(true)

    // saveTimelineCalendar: sanitize + dedupe + sort, then delete with null
    const withCal = await saveTimelineCalendar("/tl-ops", {
      calendarName: " 星历 ",
      epochLabel: " 新纪元 ",
      chapterUnitLabel: " 节 ",
      anchors: [
        { chapterNumber: 5, calendarDate: "5年", era: " 乙 ", note: " 备注 " },
        { chapterNumber: 0, calendarDate: "无效" },
        { chapterNumber: 2, calendarDate: "   " },
        { chapterNumber: 1, calendarDate: "1年" },
        { chapterNumber: 5, calendarDate: "5年修订" },
      ],
    })
    expect(withCal.calendar?.calendarName).toBe("星历")
    expect(withCal.calendar?.anchors).toEqual([
      { chapterNumber: 1, calendarDate: "1年" },
      { chapterNumber: 5, calendarDate: "5年修订" },
    ])
    const noCal = await saveTimelineCalendar("/tl-ops", null)
    expect(noCal.calendar).toBeUndefined()

    // upsertTimelineEntry validation errors
    await expect(upsertTimelineEntry("/tl-ops", { chapterNumber: 0, event: "x" })).rejects.toThrow("positive safe integer")
    await expect(upsertTimelineEntry("/tl-ops", { chapterNumber: 1, event: "   " })).rejects.toThrow("cannot be empty")

    // upsert: insert new, update duplicate by exact key, update by originalMatch + dedupe
    const u1 = await upsertTimelineEntry("/tl-ops", {
      chapterNumber: 3,
      event: " 结盟 ",
      calendarLabel: " 冬 ",
      era: " 初元 ",
      importance: "major",
    })
    expect(u1.entries.find((e) => e.chapterNumber === 3)?.importance).toBe("major")

    // Updating same (3, 结盟) with minor strips importance
    const u2 = await upsertTimelineEntry("/tl-ops", {
      chapterNumber: 3,
      event: "结盟",
      importance: "minor",
    })
    expect(u2.entries.find((e) => e.chapterNumber === 3)?.importance).toBeUndefined()

    // originalMatch renames (1, 事件A) to (1, 事件B) and deduplicates pre-existing (1, 事件B)
    const u3 = await upsertTimelineEntry(
      "/tl-ops",
      { chapterNumber: 1, event: "事件B", importance: "turning_point" },
      { chapterNumber: 1, event: "事件A" },
    )
    expect(u3.entries.filter((e) => e.chapterNumber === 1 && e.event === "事件B")).toHaveLength(1)

    // deleteTimelineEntry: miss -> false; hit -> true
    expect(await deleteTimelineEntry("/tl-ops", 99, "none")).toBe(false)
    expect(await deleteTimelineEntry("/tl-ops", 1, "事件B")).toBe(true)

    // Serial exhaustion guards on all write operations
    seedFile(
      "/tl-max/.novel/timeline.json",
      JSON.stringify({
        version: 1,
        entries: [{ chapterNumber: 1, event: "E1" }],
        serial: Number.MAX_SAFE_INTEGER,
        updatedAt: "2026-08-01",
      }),
    )
    await expect(mergeSnapshotTimeline("/tl-max", 2, ["E2"])).rejects.toThrow("exhausted")
    await expect(removeChapterTimelineEvents("/tl-max", 1)).rejects.toThrow("exhausted")
    await expect(saveTimelineCalendar("/tl-max", null)).rejects.toThrow("exhausted")
    await expect(upsertTimelineEntry("/tl-max", { chapterNumber: 2, event: "E2" })).rejects.toThrow("exhausted")
    await expect(deleteTimelineEntry("/tl-max", 1, "E1")).rejects.toThrow("exhausted")
  })

  it("formatTimelineFileForContext formats calendar headers, anchors, beforeChapter gating, major+recent dedupe", () => {
    expect(formatTimelineFileForContext(null)).toBe("")
    expect(formatTimelineFileForContext(undefined)).toBe("")

    const file: TimelineFile = {
      version: 1,
      serial: 1,
      updatedAt: "2026-08-01",
      calendar: {
        calendarName: "星历",
        epochLabel: "第一纪",
        chapterUnitLabel: "回",
        anchors: [
          { chapterNumber: 3, calendarDate: "三年", era: "初" },
          { chapterNumber: 1, calendarDate: "一年" },
          { chapterNumber: 10, calendarDate: "十年" },
        ],
      },
      entries: [
        { chapterNumber: 1, event: "开端", importance: "turning_point", era: "初", calendarLabel: "春" },
        { chapterNumber: 2, event: "发展", importance: "major" },
        { chapterNumber: 3, event: "   " },
        { chapterNumber: 4, event: "日常" },
        { chapterNumber: 8, event: "未来剧透", importance: "turning_point" },
      ],
    }
    const gated = formatTimelineFileForContext(file, 5)
    expect(gated).toContain("历法：星历；纪元：第一纪；章单位：回")
    expect(gated).toContain("第1章=一年 / 第3章=初·三年")
    expect(gated).not.toContain("第10章")
    expect(gated).toContain("第1章[初·春]：开端")
    expect(gated).toContain("第4章：日常")
    expect(gated).not.toContain("未来剧透")

    // Empty header parts + ungated
    const ungated = formatTimelineFileForContext({
      version: 1,
      serial: 1,
      updatedAt: "",
      calendar: { calendarName: "", epochLabel: "", chapterUnitLabel: "", anchors: [] },
      entries: [{ chapterNumber: 2, event: "全量可见" }],
    })
    expect(ungated).toBe("第2章：全量可见")
  })
})

// ============================================================================
// 6. fact-check-preflight.ts
// ============================================================================
describe("wave2-a: fact-check-preflight.ts", () => {
  beforeEach(() => {
    resetVfsAndMocks()
  })

  it("loadProjectChaptersForFactCheck reads wiki/chapters with frontmatter fallback and .novel/chapters fallback", async () => {
    expect(await loadProjectChaptersForFactCheck("   ")).toEqual([])

    // Formal chapters: filters draft, parses frontmatter or filename, skips empty body & read errors
    seedFile("/fc/wiki/chapters/ch2.md", "---\nchapter_number: 2\n---\n第二章正文")
    seedFile("/fc/wiki/chapters/第1章.md", "第一章无frontmatter正文")
    seedFile("/fc/wiki/chapters/第3章.draft.md", "草稿应忽略")
    seedFile("/fc/wiki/chapters/第4章.md", "---\nchapter_number: 4\n---\n   ")
    seedFile("/fc/wiki/chapters/第5章.md", "err")
    vfs.readErrors.set("/fc/wiki/chapters/第5章.md", new Error("EIO"))

    const formal = await loadProjectChaptersForFactCheck("/fc")
    expect(formal).toEqual([
      { chapter: 1, text: "第一章无frontmatter正文" },
      { chapter: 2, text: "第二章正文" },
    ])

    // Fallback to .novel/chapters/{n}/draft.md when wiki/chapters missing
    seedFile("/fc-draft/.novel/chapters/2/draft.md", "草稿二")
    seedFile("/fc-draft/.novel/chapters/1/draft.md", "草稿一")
    seedFile("/fc-draft/.novel/chapters/3/draft.md", "err")
    vfs.readErrors.set("/fc-draft/.novel/chapters/3/draft.md", new Error("EIO"))
    const drafts = await loadProjectChaptersForFactCheck("/fc-draft")
    expect(drafts).toEqual([
      { chapter: 1, text: "草稿一" },
      { chapter: 2, text: "草稿二" },
    ])

    // Both dirs missing -> []
    expect(await loadProjectChaptersForFactCheck("/fc-empty")).toEqual([])
  })

  it("numericFindingsToReviewResults and snapshotFactCheckToReviewResults map all severities and subtypes", () => {
    const numFindings: NumericFactFinding[] = [
      {
        type: "numeric_drift",
        subtype: "consistency_mechanical",
        severity: "warning",
        ref: "numeric:林默",
        message: "林默的层从第 1 章 (五) 回退到第 2 章 (三)，序数类只允许递增。",
        chapter: 2,
        evidence: "ch1=5; ch2=3",
        verdict: "candidate_conflict",
      },
      {
        type: "numeric_drift",
        subtype: "consistency_mechanical",
        severity: "warning",
        ref: "power:cultivation:林默",
        message: "林默越阶使用御剑飞行。",
        chapter: 2,
        evidence: "system=修仙; subject=林默; rank=练气; forbid=御剑飞行",
        verdict: "candidate_conflict",
      },
      {
        type: "numeric_drift",
        subtype: "consistency_mechanical",
        severity: "warning",
        ref: "numeric:林默",
        message: "林默的数量跨章不一致。",
        chapter: 2,
        evidence: "values=3,5",
        verdict: "candidate_conflict",
      },
      {
        type: "numeric_drift",
        subtype: "consistency_mechanical",
        severity: "warning",
        ref: "numeric:旧",
        message: "第1章旧问题",
        chapter: 1,
        evidence: "old",
        verdict: "candidate_conflict",
      },
    ]
    const mappedNum = numericFindingsToReviewResults(numFindings, 2)
    expect(mappedNum).toHaveLength(3)
    expect(mappedNum[0]?.severity).toBe("error")
    expect(mappedNum[0]?.continuityMeta?.subtype).toBe("fact_check_ordinal_regression")
    expect(mappedNum[1]?.severity).toBe("warning")
    expect(mappedNum[1]?.relatedMemory).toBe(".novel/world-blueprint.json")
    expect(mappedNum[1]?.continuityMeta?.subtype).toBe("fact_check_power_forbid_ability")
    expect(mappedNum[2]?.continuityMeta?.subtype).toBe("fact_check_numeric_drift")
    // Without targetChapter keeps all 4
    expect(numericFindingsToReviewResults(numFindings)).toHaveLength(4)

    const snapResults: FactCheckResult[] = [
      {
        severity: "blocking",
        type: "location_conflict",
        message: "位置冲突",
        evidenceA: "北城",
        evidenceB: "南城",
        chapters: [1, 2],
        confidence: 0.9,
        suggestion: "",
      },
      {
        severity: "high",
        type: "item_holder_change",
        message: "道具冲突",
        evidenceA: "剑毁",
        evidenceB: "剑在",
        chapters: [2, 3],
        confidence: 0.8,
        suggestion: "核对道具",
      },
      {
        severity: "low",
        type: "timeline_conflict",
        message: "轻微时间线提示",
        evidenceA: "早",
        evidenceB: "晚",
        chapters: [2, 4],
        confidence: 0.5,
        suggestion: "检查",
      },
      {
        severity: "medium",
        type: "timeline_conflict",
        message: "无关章",
        evidenceA: "a",
        evidenceB: "b",
        chapters: [5, 6],
        confidence: 0.5,
        suggestion: "x",
      },
    ]
    const mappedSnap = snapshotFactCheckToReviewResults(snapResults, 2)
    expect(mappedSnap).toHaveLength(3)
    expect(mappedSnap[0]?.severity).toBe("error")
    expect(mappedSnap[0]?.suggestion).toContain("修正当前章正文")
    expect(mappedSnap[1]?.severity).toBe("warning")
    expect(mappedSnap[2]?.severity).toBe("info")
    expect(snapshotFactCheckToReviewResults(snapResults)).toHaveLength(4)
  })

  it("runFactCheckMechanicalPreflight handles empty input, powerSystems without prior chapters, character-states resolve/fail, snapshots, and fail-closed errors", async () => {
    expect((await runFactCheckMechanicalPreflight("", 1, { chapterText: "hi" })).checkedChapterCount).toBe(0)
    expect((await runFactCheckMechanicalPreflight("/p", 1, { chapterText: "  " })).checkedChapterCount).toBe(0)

    // PowerSystem check with NO prior chapters + character-states load + snapshot check with draftSnapshot
    const powerSystems: WorldPowerSystemSpec[] = [
      {
        id: "cult",
        name: "修仙",
        direction: "ascending",
        ranks: [
          { id: "lianqi", name: "练气", order: 1, forbidAbilityTerms: ["御剑飞行"] },
          { id: "zhuji", name: "筑基", order: 2 },
        ],
      },
    ]
    seedFile("/pf/.novel/world-blueprint.json", JSON.stringify({ powerSystems }))
    seedFile(
      "/pf/.novel/character-states.json",
      JSON.stringify({ characters: [{ characterName: "林默" }], lastUpdated: "" }),
    )
    seedFile(
      "/pf/.novel/snapshots/001.snapshot.json",
      JSON.stringify(
        makeSnapshot({
          chapterNumber: 1,
          characters: ["林默"],
          characterStateChanges: ["林默：死亡"],
        }),
      ),
    )

    const draftSnap = makeSnapshot({
      chapterNumber: 2,
      characters: ["林默"],
      characterStateChanges: ["林默：北城→南城"],
    })
    const res1 = await runFactCheckMechanicalPreflight("/pf", 2, {
      chapterText: "林默仍是练气一层，却施展御剑飞行横渡海峡。",
      draftSnapshot: draftSnap,
    })
    expect(res1.checkedChapterCount).toBe(1)
    expect(res1.checkedSnapshotCount).toBe(2)
    expect(res1.warningCount).toBeGreaterThanOrEqual(1)

    // Without chapterNumber (undefined) + prior chapters + on-disk snapshots + character-states read error (degrades to [])
    seedFile("/pf2/wiki/chapters/第1章.md", "他已经练气五层。")
    vfs.readErrors.set("/pf2/.novel/character-states.json", new Error("EACCES"))
    seedFile("/pf2/.novel/snapshots/001.snapshot.json", JSON.stringify(makeSnapshot({ chapterNumber: 1 })))
    seedFile("/pf2/.novel/snapshots/002.snapshot.json", JSON.stringify(makeSnapshot({ chapterNumber: 2 })))
    const res2 = await runFactCheckMechanicalPreflight("/pf2", undefined, {
      chapterText: "他退回到练气三层。",
    })
    expect(res2.blockingCount).toBeGreaterThanOrEqual(1)

    // On-disk target snapshot when validTargetChapter=2 and no draftSnapshot
    const resOnDisk = await runFactCheckMechanicalPreflight("/pf2", 2, {
      chapterText: "普通正文。",
      knownSubjects: ["林默"],
    })
    expect(resOnDisk.checkedSnapshotCount).toBe(2)

    // Fail-closed: corrupt world-blueprint.json & non-ENOENT snapshot listDirectory error
    seedFile("/pf-fail/.novel/world-blueprint.json", "{corrupt")
    vfs.listErrors.set("/pf-fail/.novel/snapshots", new Error("EACCES"))
    const resFail = await runFactCheckMechanicalPreflight("/pf-fail", 2, { chapterText: "正文" })
    expect(resFail.blockingCount).toBe(2)
    expect(resFail.reviewResults.some((r) => r.evidence === "fact_check_preflight_failed:numeric")).toBe(true)
    expect(resFail.reviewResults.some((r) => r.evidence === "fact_check_preflight_failed:snapshot")).toBe(true)

    // Expected missing error ("window is not defined") -> fail-open
    vfs.readErrors.set("/pf-win/.novel/world-blueprint.json", new Error("window is not defined"))
    vfs.listErrors.set("/pf-win/.novel/snapshots", new Error("__TAURI_INTERNALS__ missing"))
    const resWin = await runFactCheckMechanicalPreflight("/pf-win", 2, { chapterText: "正文" })
    expect(resWin.blockingCount).toBe(0)
  })
})

// ============================================================================
// 7. main-control-mcp-tools.ts
// ============================================================================
describe("wave2-a: main-control-mcp-tools.ts", () => {
  beforeEach(() => {
    resetVfsAndMocks()
  })

  it("all 8 read tools handle happy paths, validation errors, exceptions, canon_query branches, and dynamic fallback imports", async () => {
    const project = "/mcp-proj"
    const toolsInjected = createMainControlMcpTools(project, {
      maxOutputChars: 8000,
      runMechanicalGateForMcp: vi.fn(async (input) => ({
        detailLevel: input.detailLevel ?? "compact",
        verdict: "ok",
        chapterNumber: input.chapterNumber,
        genre: input.genre,
      })) as unknown as NonNullable<Parameters<typeof createMainControlMcpTools>[1]>["runMechanicalGateForMcp"],
      runAuditLongformHealth: vi.fn(async () => ({ ok: true })) as unknown as NonNullable<
        Parameters<typeof createMainControlMcpTools>[1]
      >["runAuditLongformHealth"],
      queryCanonEdges: vi.fn(async () => [
        {
          id: "e1",
          sourceId: "林默",
          predicate: "位于",
          targetId: "北城",
          edgeKind: "world_fact",
          validFromChapter: 1,
          validUntilChapter: null,
        },
      ]) as unknown as NonNullable<Parameters<typeof createMainControlMcpTools>[1]>["queryCanonEdges"],
      runForeshadowingList: vi.fn(async () => ({ total: 0 })) as unknown as NonNullable<
        Parameters<typeof createMainControlMcpTools>[1]
      >["runForeshadowingList"],
      runCharacterRead: vi.fn(async () => ({ total: 1 })) as unknown as NonNullable<
        Parameters<typeof createMainControlMcpTools>[1]
      >["runCharacterRead"],
      runWorkflowNext: vi.fn(async () => ({ nextAction: "draft" })) as unknown as NonNullable<
        Parameters<typeof createMainControlMcpTools>[1]
      >["runWorkflowNext"],
      runSkillsList: vi.fn(async () => ({ skills: [] })) as unknown as NonNullable<
        Parameters<typeof createMainControlMcpTools>[1]
      >["runSkillsList"],
      runSkillsGet: vi.fn(async () => ({ skills: [] })) as unknown as NonNullable<
        Parameters<typeof createMainControlMcpTools>[1]
      >["runSkillsGet"],
    })
    const byName = (list: ReturnType<typeof createMainControlMcpTools>, name: string) =>
      list.find((t) => t.name === name)!

    // gate_check_mechanical empty text + full params
    expect(await byName(toolsInjected, "gate_check_mechanical").execute({ text: "  " })).toContain("需要非空的 text")
    const gateOut = await byName(toolsInjected, "gate_check_mechanical").execute({
      text: "正文",
      chapterNumber: 3,
      genre: "悬疑",
      targetChars: 3000,
      detailLevel: "full",
    })
    expect(gateOut).toContain('"detailLevel":"full"')

    // Other injected read tools
    expect(await byName(toolsInjected, "audit_longform_health").execute({ topK: 5 })).toContain('"ok":true')
    expect(await byName(toolsInjected, "canon_query").execute({ subject: "林默" })).toContain('"source":"canon_graph"')
    expect(await byName(toolsInjected, "foreshadowing_list").execute({ status: "active" })).toContain('"total":0')
    expect(await byName(toolsInjected, "character_read").execute({ name: "林默" })).toContain('"total":1')
    expect(await byName(toolsInjected, "workflow_next").execute({ targetChapter: 2 })).toContain('"nextAction"')
    expect(await byName(toolsInjected, "skills_list").execute({ kind: "all" })).toContain('"skills"')
    expect(await byName(toolsInjected, "skills_get").execute({ ids: ["s1"] })).toContain('"skills"')

    // Error paths on all 8 read tools
    const failingTools = createMainControlMcpTools(project, {
      runMechanicalGateForMcp: async () => { throw new Error("gate boom") },
      runAuditLongformHealth: async () => { throw new Error("audit boom") },
      queryCanonEdges: async () => { throw new Error("canon boom") },
      loadAllSnapshots: async () => { throw new Error("snap boom") },
      runForeshadowingList: async () => { throw new Error("fs boom") },
      runCharacterRead: async () => { throw new Error("char boom") },
      runWorkflowNext: async () => { throw new Error("wf boom") },
      runSkillsList: async () => { throw new Error("sl boom") },
      runSkillsGet: async () => { throw new Error("sg boom") },
    })
    expect(await byName(failingTools, "gate_check_mechanical").execute({ text: "abc" })).toContain("gate boom")
    expect(await byName(failingTools, "audit_longform_health").execute({})).toContain("audit boom")
    expect(await byName(failingTools, "canon_query").execute({})).toContain("snap boom")
    expect(await byName(failingTools, "foreshadowing_list").execute({})).toContain("fs boom")
    expect(await byName(failingTools, "character_read").execute({})).toContain("char boom")
    expect(await byName(failingTools, "workflow_next").execute({})).toContain("wf boom")
    expect(await byName(failingTools, "skills_list").execute({})).toContain("sl boom")
    expect(await byName(failingTools, "skills_get").execute({})).toContain("sg boom")

    // canon_query POV isolation: knownBy with empty canon (no error) AND with canon error
    const povEmpty = createMainControlMcpTools(project, {
      queryCanonEdges: async () => [],
    })
    const povEmptyOut = await byName(povEmpty, "canon_query").execute({ knownBy: "林默" })
    expect(povEmptyOut).toContain('"source":"canon_graph"')
    expect(povEmptyOut).toContain('"knownBy":"林默"')

    const povErr = createMainControlMcpTools(project, {
      queryCanonEdges: async () => { throw new Error("graph offline") },
    })
    const povErrOut = await byName(povErr, "canon_query").execute({ knownBy: "林默" })
    expect(povErrOut).toContain('"source":"canon_graph_unavailable"')
    expect(povErrOut).toContain("POV isolation")

    // canon_query snapshot fallback:
    // (a) injected loadAllSnapshots + throwing loadProjectionStatusLedger + substring subject fallback + predicates + edgeKinds
    const snapA = makeSnapshot({
      chapterNumber: 1,
      newCanonFacts: ["林默在北城拾得玄铁断剑", "苏青：位于 南城"],
    })
    const snapTools = createMainControlMcpTools(project, {
      queryCanonEdges: async () => [],
      loadAllSnapshots: async () => [snapA],
      loadProjectionStatusLedger: async () => { throw new Error("ledger fail") },
    })
    const subFallback = await byName(snapTools, "canon_query").execute({
      subject: "玄铁断剑",
      predicates: ["玄铁"],
      edgeKinds: ["world_fact"],
      limit: 10,
      offset: 0,
    })
    expect(subFallback).toContain('"source":"committed_snapshots_fallback"')
    expect(subFallback).toContain("不支持 edgeKinds 过滤")

    // (b) multi entityIds filter + default ledger import fallback (without loadProjectionStatusLedger dep)
    const snapOnlyTools = createMainControlMcpTools(project, {
      queryCanonEdges: async () => [],
      loadAllSnapshots: async () => [snapA],
    })
    const multiEntityOut = await byName(snapOnlyTools, "canon_query").execute({
      entityIds: ["苏青", "南城"],
    })
    expect(multiEntityOut).toContain("苏青")

    // (b2) default ledger import throws when projection-status.json is corrupt -> catches and falls back to undefined
    seedFile("/mcp-bad-ledger/.novel/projection-status.json", JSON.stringify({ schemaVersion: "2", chapters: "bad" }))
    const badLedgerTools = createMainControlMcpTools("/mcp-bad-ledger", {
      queryCanonEdges: async () => [],
      loadAllSnapshots: async () => [snapA],
    })
    expect(await byName(badLedgerTools, "canon_query").execute({ subject: "苏青" })).toContain("苏青")

    // (c) loadProjectionStatusLedger dep WITHOUT loadAllSnapshots (hits dynamic loadAllSnapshots)
    seedFile(
      "/mcp-ledger-only/.novel/snapshots/001.snapshot.json",
      JSON.stringify(makeSnapshot({ chapterNumber: 1, newCanonFacts: ["林默 持有 玉佩"] })),
    )
    const ledgerOnlyTools = createMainControlMcpTools("/mcp-ledger-only", {
      queryCanonEdges: async () => [],
      loadProjectionStatusLedger: async (): Promise<ProjectionStatusLedger | undefined> => undefined,
    })
    expect(await byName(ledgerOnlyTools, "canon_query").execute({ subject: "林默" })).toContain("玉佩")

    // (d) Dynamic default imports (no deps at all!) for all 8 read tools
    seedFile(
      "/mcp-default/.novel/snapshots/001.snapshot.json",
      JSON.stringify(makeSnapshot({ chapterNumber: 1, newCanonFacts: ["林默 位于 北城"] })),
      100,
    )
    const defaultReadTools = createMainControlMcpTools("/mcp-default")
    expect(await byName(defaultReadTools, "gate_check_mechanical").execute({ text: "第一章正文内容。" })).toBeTruthy()
    expect(await byName(defaultReadTools, "audit_longform_health").execute({})).toBeTruthy()
    expect(await byName(defaultReadTools, "canon_query").execute({ subject: "林默" })).toContain("北城")
    expect(await byName(defaultReadTools, "foreshadowing_list").execute({})).toBeTruthy()
    expect(await byName(defaultReadTools, "character_read").execute({})).toBeTruthy()
    expect(await byName(defaultReadTools, "workflow_next").execute({})).toBeTruthy()
    expect(await byName(defaultReadTools, "skills_list").execute({})).toBeTruthy()
    expect(await byName(defaultReadTools, "skills_get").execute({ stage: "drafting" })).toBeTruthy()
  })

  it("createMainControlMcpWriteTools exercises DEFAULT_WRITE_LOADERS (parsers, planning-write-tools, director-auto-advance)", async () => {
    const writeTools = createMainControlMcpWriteTools("/mcp-write-proj")
    expect(writeTools.length).toBe(7)

    const compassTool = writeTools.find((t) => t.name === "compass_update")!
    const preview = await compassTool.generatePreview?.({ endingDirection: "北境决战" })
    expect(preview).toBeTruthy()
    const execCompass = await compassTool.execute({ endingDirection: "北境决战" })
    expect(execCompass).toBeTruthy()

    const directorTool = writeTools.find((t) => t.name === "director_commit_phase")!
    const execDirector = await directorTool.execute({})
    expect(execDirector).toBeTruthy()

    const characterTool = writeTools.find((t) => t.name === "character_upsert")!
    const execCharacter = await characterTool.execute({
      name: "林清",
      role: "protagonist",
      desire: "复仇",
      flaw: "多疑",
    })
    expect(execCharacter).toContain("林清")
  })
})

// ============================================================================
// 8. deep-chapter-continuity.ts
// ============================================================================
describe("wave2-a: deep-chapter-continuity.ts", () => {
  beforeEach(() => {
    resetVfsAndMocks()
  })

  it("loadChapterPhysicalSnapshots filters negative/maxChapter and degrades on list/load failures", async () => {
    expect(await loadChapterPhysicalSnapshots("  ")).toEqual([])

    vfs.listErrors.set("/cont-err/.novel/snapshots", new Error("EIO"))
    expect(await loadChapterPhysicalSnapshots("/cont-err")).toEqual([])

    seedFile("/cont/.novel/snapshots/outline-001.snapshot.json", JSON.stringify(makeSnapshot({ chapterNumber: -1 })))
    seedFile("/cont/.novel/snapshots/001.snapshot.json", JSON.stringify(makeSnapshot({ chapterNumber: 1 })))
    seedFile("/cont/.novel/snapshots/002.snapshot.json", "{corrupt")
    seedFile("/cont/.novel/snapshots/003.snapshot.json", JSON.stringify(makeSnapshot({ chapterNumber: 3 })))

    // maxChapter=2 filters out 3 and 2 degrades to null
    const capped = await loadChapterPhysicalSnapshots("/cont", 2)
    expect(capped.map((s) => s.chapterNumber)).toEqual([1])

    // Without maxChapter returns 1 and 3
    const all = await loadChapterPhysicalSnapshots("/cont")
    expect(all.map((s) => s.chapterNumber)).toEqual([1, 3])

    // listSnapshots rejects, loadSnapshot rejects, and synchronous throw -> all degrade gracefully to []
    snapshotIoOverrides.listSnapshots = async () => {
      throw new Error("list reject")
    }
    expect(await loadChapterPhysicalSnapshots("/cont")).toEqual([])

    snapshotIoOverrides.listSnapshots = async () => [1]
    snapshotIoOverrides.loadSnapshot = async () => {
      throw new Error("load reject")
    }
    expect(await loadChapterPhysicalSnapshots("/cont")).toEqual([])

    snapshotIoOverrides.loadSnapshot = null
    snapshotIoOverrides.listSnapshots = () => {
      throw new Error("sync boom")
    }
    expect(await loadChapterPhysicalSnapshots("/cont")).toEqual([])
    snapshotIoOverrides.listSnapshots = null
  })

  it("runContinuityPreCheck covers overrides, store degradation, canonChange forecast, and outer catch degradation", async () => {
    seedFile(
      "/pre/.novel/subplot-board.json",
      JSON.stringify({
        items: [
          {
            id: "sp-1",
            title: "玄铁密室",
            status: "active",
            targetResolutionChapter: 3,
          },
          {
            id: "sp-done",
            title: "已完结",
            status: "resolved",
            targetResolutionChapter: 1,
          },
        ],
        lastUpdated: "",
      }),
    )
    seedFile(
      "/pre/.novel/character-states.json",
      JSON.stringify({
        characters: [
          {
            characterId: "c1",
            characterName: "林默",
            isAlive: false,
            lastSeenChapter: 5,
            currentStatus: "active",
            lastUpdatedChapter: 5,
          },
        ],
        lastUpdated: "",
      }),
    )
    seedFile(
      "/pre/.novel/continuity-overrides.json",
      JSON.stringify({
        version: 1,
        overrides: [{ id: "ov1", ref: "other", reason: "ok", createdAt: "2026-08-01" }],
      }),
    )

    const hint = await runContinuityPreCheck(
      "/pre",
      6,
      {
        snapshots: [makeSnapshot({ chapterNumber: 1, summary: "第1天北城门紧闭。" })],
        currentText: "林默打开铁箱取出五枚铜钱，北城门紧闭封锁，林默强行穿过北城门。",
        priorTexts: [{ chapter: 1, text: "铁箱内有十枚铜钱。" }],
      },
      {
        changedEntities: ["玄铁密室"],
      },
    )
    expect(hint).toContain("## 支线推进预检")

    // Store load errors degrade gracefully in non-strict runContinuityPreCheck
    vfs.readErrors.set("/pre-deg/.novel/foreshadowing-tracker.json", new Error("EIO"))
    vfs.readErrors.set("/pre-deg/.novel/subplot-board.json", new Error("EIO"))
    vfs.readErrors.set("/pre-deg/.novel/character-states.json", new Error("EIO"))
    vfs.readErrors.set("/pre-deg/.novel/continuity-overrides.json", new Error("EIO"))
    const degraded = await runContinuityPreCheck("/pre-deg", undefined)
    expect(degraded).toBe("")

    // Trigger outer catch in runContinuityPreCheck via getter throwing inside options
    const badOpts = {
      get snapshots(): ChapterSnapshot[] {
        throw new Error("getter boom")
      },
    }
    expect(await runContinuityPreCheck("/pre-deg", 2, badOpts)).toBe("")
  })

  it("checkContinuityCritical covers clean pass, mechanical critical, auditCritical with/without continuityMeta, ENOENT degrade, and fail-closed errors", async () => {
    // Clean pass
    const clean = await checkContinuityCritical("/cc-clean", 1, "普通剧情推进。")
    expect(clean).toEqual({ tripped: false, reason: "" })

    // Mechanical critical via barrier_state
    const barrierTrip = await checkContinuityCritical(
      "/cc-clean",
      2,
      "北城门紧闭封锁。林默强行穿过北城门。",
      { snapshots: [makeSnapshot({ chapterNumber: 1, summary: "第1天北城外。" })] },
    )
    expect(barrierTrip.tripped).toBe(true)
    expect(barrierTrip.reason).toContain("barrier_state")

    // auditCritical returned by runAuditTriadPreflight (with and without continuityMeta)
    reviewAdapterMocks.runAuditTriadPreflight.mockResolvedValueOnce([
      {
        severity: "error",
        type: "consistency_mechanical",
        message: "审计三口诀错误A",
        evidence: "",
        relatedMemory: "",
        suggestion: "",
        continuityMeta: { subtype: "triad", ref: "triad:1", chapter: 2 },
      },
      {
        severity: "error",
        type: "consistency_mechanical",
        message: "审计三口诀错误B",
        evidence: "",
        relatedMemory: "",
        suggestion: "",
      },
      {
        severity: "warning",
        type: "consistency_mechanical",
        message: "非阻断告警",
        evidence: "",
        relatedMemory: "",
        suggestion: "",
      },
    ])
    const auditTrip = await checkContinuityCritical("/cc-clean", 2, "正文")
    expect(auditTrip.tripped).toBe(true)
    expect(auditTrip.reason).toContain("triad:1")
    expect(auditTrip.reason).toContain("审计三口诀错误B")

    // runAuditTriadPreflight throws ENOENT -> degrades cleanly without tripping
    reviewAdapterMocks.runAuditTriadPreflight.mockRejectedValueOnce(makeEnoent("/cc-clean/.novel/x"))
    const auditEnoent = await checkContinuityCritical("/cc-clean", 2, "正文")
    expect(auditEnoent.tripped).toBe(false)

    // runAuditTriadPreflight throws non-ENOENT non-Error string -> fail-closed
    reviewAdapterMocks.runAuditTriadPreflight.mockRejectedValueOnce("triad fatal string")
    const auditFatal = await checkContinuityCritical("/cc-clean", 2, "正文")
    expect(auditFatal.tripped).toBe(true)
    expect(auditFatal.degraded).toBe(true)
    expect(auditFatal.reason).toContain("triad fatal string")

    // Strict store error (non-ENOENT) -> fail-closed
    vfs.readErrors.set("/cc-fail/.novel/character-states.json", "store non-error failure")
    const storeFatal = await checkContinuityCritical("/cc-fail", 2, "正文")
    expect(storeFatal.tripped).toBe(true)
    expect(storeFatal.degraded).toBe(true)
  })

  it("buildPlotForecastHint handles empty, all-resolved, no-targetResolutionChapter, overdue, healthy, and canonChange stale", () => {
    expect(buildPlotForecastHint({ items: [] }, 5)).toBe("")
    expect(
      buildPlotForecastHint(
        {
          items: [
            { id: "1", title: "A", status: "resolved" },
            { id: "2", title: "B", status: "done" },
            { id: "3", title: "C", status: "active", abandoned: true },
          ],
        },
        5,
      ),
    ).toBe("")
    // Healthy without targetResolutionChapter (defaults to currentChapter + 2)
    expect(
      buildPlotForecastHint(
        { items: [{ id: "h1", title: "日常支线", status: "active" }] },
        5,
      ),
    ).toBe("")
    // Overdue + canonChange stale
    const out = buildPlotForecastHint(
      {
        items: [
          { id: "s1", title: "密信", status: "active", targetResolutionChapter: 2 },
        ],
      },
      6,
      {
        canonChange: {
          changedEntities: ["密信"],
        },
      },
    )
    expect(out).toContain("[支线预检]")
    expect(out).toContain("[支线过期]")
  })
})
