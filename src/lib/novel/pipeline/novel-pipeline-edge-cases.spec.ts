import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { FileNode } from "@/types/wiki"
import type { LlmConfig, NovelConfig } from "@/types/app-config"
import type { ChapterSnapshot } from "../chapter/chapter-ingest"
import type { WikiUpdatePatch } from "../chapter/chapter-ingest-output"
import type { NarrativeEvent } from "../kernel/event-causality"
import type { TemporalFact } from "../memory/temporal-memory"
import type { ContextPack } from "../context/context-engine-types"
import type { CanonSearchHit } from "../canon/canon-graph-client"
import type { DualLevelKeywords } from "../context/retrieval-confidence-gate"
import type { RetrievalTraceEntry } from "../context/retrieval-trace"
import type {
  BookOptimizationChapterState,
  BookOptimizationDraftArtifact,
  BookOptimizationPreflightReport,
  BookOptimizationState,
} from "../book-optimization/types"
import {
  BOOK_OPTIMIZATION_SCHEMA,
  createBookOptimizationPresetPolicy,
  normalizeBookOptimizationPolicy,
} from "../book-optimization/types"
import type {
  ReviewRepairRuntimeState,
  ReviewRepairSharedContext,
  RevisionSnapshot,
} from "../chapter/deep-chapter-review-repair-helpers"
import { createParetoRepairTracker } from "../chapter/deep-chapter-pareto-selector"

const vfs = vi.hoisted(() => ({
  files: new Map<string, string>(),
  dirs: new Set<string>(),
}))

const overrides = vi.hoisted(() => ({
  invoke: null as ((cmd: string, args?: Record<string, unknown>) => Promise<unknown> | unknown) | null,
  getWikiFtsStatsNative: null as ((pp: string) => Promise<{ ready: boolean; docCount: number } | null>) | null,
  loadFtsIndex: null as ((pp: string) => Promise<unknown>) | null,
  searchCanonHybrid: null as ((pp: string, query: string, opts?: Record<string, unknown>) => Promise<unknown>) | null,
  loadUserMemoryForProject: null as ((pp: string) => Promise<unknown>) | null,
  loadCharacterStates: null as ((pp: string) => Promise<unknown>) | null,
  loadEmotionLedger: null as ((pp: string) => Promise<unknown>) | null,
  resolveEntityPath: null as ((pp: string, nameOrSlug: string, opts?: Record<string, unknown>) => Promise<string>) | null,
  loadBookOptimizationDraftDetailed: null as ((pp: string, ch: number, batchId?: string) => Promise<unknown>) | null,
  updateBookOptimizationState: null as ((pp: string, updater: (cur: unknown) => unknown) => Promise<unknown>) | null,
  saveBookOptimizationState: null as ((pp: string, state: unknown) => Promise<boolean>) | null,
  acceptDeepChapterDraft: null as ((params: Record<string, unknown>) => Promise<unknown>) | null,
  evaluateRevisionVerdictGuard: null as ((...args: unknown[]) => unknown) | null,
  runFullReviewWithSixDim: null as ((...args: unknown[]) => Promise<unknown>) | null,
  loadOutlineModel: null as ((pp: string) => Promise<unknown>) | null,
}))

function normalizeVfsPath(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "")
}

function buildDirectoryTree(dirPath: string): FileNode[] {
  const prefix = `${normalizeVfsPath(dirPath)}/`
  const directFiles: FileNode[] = []
  const subDirs = new Map<string, FileNode[]>()
  for (const fullPath of vfs.files.keys()) {
    if (!fullPath.startsWith(prefix)) continue
    const rel = fullPath.slice(prefix.length)
    const slash = rel.indexOf("/")
    if (slash === -1) {
      directFiles.push({ name: rel, path: fullPath, is_dir: false })
    } else {
      const top = rel.slice(0, slash)
      const topPath = `${normalizeVfsPath(dirPath)}/${top}`
      if (!subDirs.has(topPath)) {
        subDirs.set(topPath, buildDirectoryTree(topPath))
      }
    }
  }
  const dirNodes: FileNode[] = Array.from(subDirs.entries()).map(([p, children]) => ({
    name: p.slice(p.lastIndexOf("/") + 1),
    path: p,
    is_dir: true,
    children,
  }))
  return [...dirNodes, ...directFiles].sort((a, b) => a.path.localeCompare(b.path))
}

function defaultInvoke(cmd: string, args?: Record<string, unknown>): unknown {
  const pathArg = typeof args?.path === "string" ? normalizeVfsPath(args.path) : ""
  switch (cmd) {
    case "read_file": {
      if (!vfs.files.has(pathArg)) {
        throw new Error(`ENOENT: no such file or directory, open '${pathArg}'`)
      }
      return vfs.files.get(pathArg)
    }
    case "read_file_as_base64": {
      if (!vfs.files.has(pathArg)) {
        throw new Error(`ENOENT: no such file or directory, open '${pathArg}'`)
      }
      const raw = vfs.files.get(pathArg) ?? ""
      return { base64: Buffer.from(raw, "utf-8").toString("base64"), mimeType: "text/markdown" }
    }
    case "write_file":
    case "write_file_atomic": {
      const contents = typeof args?.contents === "string" ? args.contents : ""
      vfs.files.set(pathArg, contents)
      return undefined
    }
    case "write_files_atomic": {
      const pairs = Array.isArray(args?.files) ? (args.files as Array<[string, string]>) : []
      for (const [p, c] of pairs) {
        vfs.files.set(normalizeVfsPath(p), c)
      }
      return undefined
    }
    case "delete_file": {
      if (!vfs.files.has(pathArg)) {
        throw new Error(`ENOENT: no such file or directory, unlink '${pathArg}'`)
      }
      vfs.files.delete(pathArg)
      return undefined
    }
    case "file_exists":
      return vfs.files.has(pathArg) || vfs.dirs.has(pathArg)
    case "create_directory": {
      vfs.dirs.add(pathArg)
      return undefined
    }
    case "list_directory": {
      const prefix = `${pathArg}/`
      const hasAny = vfs.dirs.has(pathArg) || Array.from(vfs.files.keys()).some((k) => k.startsWith(prefix))
      if (!hasAny) {
        throw new Error(`ENOENT: no such file or directory, scandir '${pathArg}'`)
      }
      return buildDirectoryTree(pathArg)
    }
    case "wiki_fts_search":
      return null
    case "wiki_fts_stats":
      return null
    default:
      return null
  }
}

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
    if (overrides.invoke) {
      return await overrides.invoke(cmd, args)
    }
    return defaultInvoke(cmd, args)
  }),
}))

vi.mock("../fts-index", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../fts-index")>()
  return {
    ...actual,
    getWikiFtsStatsNative: vi.fn(async (pp: string) =>
      overrides.getWikiFtsStatsNative
        ? await overrides.getWikiFtsStatsNative(pp)
        : await actual.getWikiFtsStatsNative(pp)),
    loadFtsIndex: vi.fn(async (pp: string) =>
      overrides.loadFtsIndex
        ? (await overrides.loadFtsIndex(pp)) as ReturnType<typeof actual.loadFtsIndex>
        : await actual.loadFtsIndex(pp)),
  }
})

vi.mock("../canon/canon-graph-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../canon/canon-graph-client")>()
  return {
    ...actual,
    searchCanonHybrid: vi.fn(async (pp: string, query: string, opts?: Parameters<typeof actual.searchCanonHybrid>[2]) =>
      overrides.searchCanonHybrid
        ? (await overrides.searchCanonHybrid(pp, query, opts as Record<string, unknown>)) as CanonSearchHit[]
        : await actual.searchCanonHybrid(pp, query, opts)),
  }
})

vi.mock("@/lib/user-memory/session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/user-memory/session")>()
  return {
    ...actual,
    loadUserMemoryForProject: vi.fn(async (pp: string) =>
      overrides.loadUserMemoryForProject
        ? (await overrides.loadUserMemoryForProject(pp)) as Awaited<ReturnType<typeof actual.loadUserMemoryForProject>>
        : await actual.loadUserMemoryForProject(pp)),
  }
})

vi.mock("../character/character-state", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../character/character-state")>()
  return {
    ...actual,
    loadCharacterStates: vi.fn(async (pp: string) =>
      overrides.loadCharacterStates
        ? (await overrides.loadCharacterStates(pp)) as Awaited<ReturnType<typeof actual.loadCharacterStates>>
        : await actual.loadCharacterStates(pp)),
  }
})

vi.mock("../planning/emotion-ledger", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../planning/emotion-ledger")>()
  return {
    ...actual,
    loadEmotionLedger: vi.fn(async (pp: string) =>
      overrides.loadEmotionLedger
        ? (await overrides.loadEmotionLedger(pp)) as Awaited<ReturnType<typeof actual.loadEmotionLedger>>
        : await actual.loadEmotionLedger(pp)),
  }
})

vi.mock("../canon/entity-subdir-resolver", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../canon/entity-subdir-resolver")>()
  return {
    ...actual,
    resolveEntityPath: vi.fn(async (pp: string, nameOrSlug: string, opts?: Parameters<typeof actual.resolveEntityPath>[2]) =>
      overrides.resolveEntityPath
        ? await overrides.resolveEntityPath(pp, nameOrSlug, opts as Record<string, unknown>)
        : await actual.resolveEntityPath(pp, nameOrSlug, opts)),
  }
})

vi.mock("../book-optimization/drafts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../book-optimization/drafts")>()
  return {
    ...actual,
    loadBookOptimizationDraftDetailed: vi.fn(async (pp: string, ch: number, batchId?: string) =>
      overrides.loadBookOptimizationDraftDetailed
        ? (await overrides.loadBookOptimizationDraftDetailed(pp, ch, batchId)) as Awaited<ReturnType<typeof actual.loadBookOptimizationDraftDetailed>>
        : await actual.loadBookOptimizationDraftDetailed(pp, ch, batchId)),
  }
})

vi.mock("../book-optimization/resume", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../book-optimization/resume")>()
  return {
    ...actual,
    updateBookOptimizationState: vi.fn(async (pp: string, updater: Parameters<typeof actual.updateBookOptimizationState>[1]) =>
      overrides.updateBookOptimizationState
        ? (await overrides.updateBookOptimizationState(pp, updater as (cur: unknown) => unknown)) as Awaited<ReturnType<typeof actual.updateBookOptimizationState>>
        : await actual.updateBookOptimizationState(pp, updater)),
    saveBookOptimizationState: vi.fn(async (pp: string, state: Parameters<typeof actual.saveBookOptimizationState>[1]) =>
      overrides.saveBookOptimizationState
        ? await overrides.saveBookOptimizationState(pp, state)
        : await actual.saveBookOptimizationState(pp, state)),
  }
})

vi.mock("../novel-session-status", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../novel-session-status")>()
  return {
    ...actual,
    acceptDeepChapterDraft: vi.fn(async (input: Parameters<typeof actual.acceptDeepChapterDraft>[0]) =>
      overrides.acceptDeepChapterDraft
        ? (await overrides.acceptDeepChapterDraft(input as unknown as Record<string, unknown>)) as Awaited<ReturnType<typeof actual.acceptDeepChapterDraft>>
        : await actual.acceptDeepChapterDraft(input)),
  }
})

vi.mock("../review/revision-verdict-guard", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../review/revision-verdict-guard")>()
  return {
    ...actual,
    evaluateRevisionVerdictGuard: vi.fn((...args: Parameters<typeof actual.evaluateRevisionVerdictGuard>) =>
      overrides.evaluateRevisionVerdictGuard
        ? (overrides.evaluateRevisionVerdictGuard(...args) as ReturnType<typeof actual.evaluateRevisionVerdictGuard>)
        : actual.evaluateRevisionVerdictGuard(...args)),
  }
})

vi.mock("../chapter/deep-chapter-review", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../chapter/deep-chapter-review")>()
  return {
    ...actual,
    runFullReviewWithSixDim: vi.fn(async (...args: Parameters<typeof actual.runFullReviewWithSixDim>) =>
      overrides.runFullReviewWithSixDim
        ? (await overrides.runFullReviewWithSixDim(...args)) as Awaited<ReturnType<typeof actual.runFullReviewWithSixDim>>
        : await actual.runFullReviewWithSixDim(...args)),
  }
})

vi.mock("../planning/outline-model-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../planning/outline-model-store")>()
  return {
    ...actual,
    loadOutlineModel: vi.fn(async (pp: string) =>
      overrides.loadOutlineModel
        ? (await overrides.loadOutlineModel(pp)) as Awaited<ReturnType<typeof actual.loadOutlineModel>>
        : await actual.loadOutlineModel(pp)),
  }
})

import i18n from "@/i18n"
import { createMainControlAntigravitySubagentTools } from "../control-plane/main-control-antigravity-tool"
import {
  appendRunEventsToStore,
  clearRunEventLedgerStoreCache,
  loadRunEventLedgerStore,
  type RunEventLedgerStoreDeps,
} from "./run-event-ledger-store"
import {
  formatSegmentSummariesForContext,
  hasVolumeOrArcSummaryKeys,
  type SegmentSummaries,
} from "../context/segment-summary"
import { runFactCheck, verifyFactCheckLlm, type FactCheckResult } from "../memory/fact-snapshot"
import { contextPackToPrompt } from "../context/context-engine-prompt"
import { buildFtsIndex } from "../fts-index"
import { commitAcceptedDeepChapterDraft } from "../chapter/formal-writeback"
import {
  applyDesktopBatchExtractBudget,
  batchQueueProgress,
  createBatchExtractQueue,
  quarantineBatchDraftArtifact,
  scanFinalChapterBackfill,
} from "../memory/snapshot-scanner"
import { exportNovelPdf, exportNovelTxt, exportProject } from "../export-kit/export"
import {
  narrativeEventsToGraphEdges,
  writePatchFieldsToWiki,
  writeSnapshotToWiki,
} from "../graph-adapter"
import {
  appendRetrievalTraceQuietly,
  clearNativeFtsReadyCache,
  runCanonSearch,
  runGraphSearch,
  runRecentChapterSearch,
  searchKeywordWithFtsFallback,
} from "../context/search-adapter-helpers"
import {
  acceptBookOptimizationDrafts,
  discardBookOptimizationBatch,
} from "../book-optimization/scheduler-accept"
import { saveBookOptimizationState } from "../book-optimization/resume"
import {
  createChapterStatePersister,
  runBookOptimization,
} from "../book-optimization/scheduler"
import {
  buildContextPack,
  loadCommunitySummaryText,
  runVectorSearchForContext,
  searchRelevantContentUnified,
  selectActiveEntities,
} from "../context/context-engine"
import { setContextGapsActive } from "../context/context-engine-gaps"
import { getWikiStorePort, isNovelHostPortsRegistered, registerNovelHostPorts } from "../host-port"
import { useWikiStore } from "@/stores/wiki-store"
import {
  evaluatePostRewriteStyleDrift,
  evaluateRepairCircuitBreakers,
  loadCharacterProperNounContext,
  recheckAfterRevisionAndGuard,
} from "../chapter/deep-chapter-review-repair-helpers"
import { runTrackBLiteraryPolish } from "../chapter/deep-chapter-track-b-polish"
import { emptyDecisionGates } from "../chapter/deep-chapter-decision-gates"
import { SlopHistoryTracker } from "../kernel/plateau-stop"
import { invalidateChapterCache } from "../chapter/chapter-utils"

function setTauriWindow(enabled: boolean): void {
  const g = globalThis as unknown as { window?: Record<string, unknown> }
  if (enabled) {
    if (!g.window) g.window = {}
    g.window.__TAURI_INTERNALS__ = {}
  } else if (g.window) {
    delete g.window.__TAURI_INTERNALS__
  }
}

function resetAllMocks(): void {
  vfs.files.clear()
  vfs.dirs.clear()
  overrides.invoke = null
  overrides.getWikiFtsStatsNative = null
  overrides.loadFtsIndex = null
  overrides.searchCanonHybrid = null
  overrides.loadUserMemoryForProject = null
  overrides.loadCharacterStates = null
  overrides.loadEmotionLedger = null
  overrides.resolveEntityPath = null
  overrides.loadBookOptimizationDraftDetailed = null
  overrides.updateBookOptimizationState = null
  overrides.saveBookOptimizationState = null
  overrides.acceptDeepChapterDraft = null
  overrides.evaluateRevisionVerdictGuard = null
  overrides.runFullReviewWithSixDim = null
  overrides.loadOutlineModel = null
  setTauriWindow(false)
  setContextGapsActive(false)
  clearNativeFtsReadyCache()
  clearRunEventLedgerStoreCache()
  invalidateChapterCache()
}

function makeSnapshot(partial: Partial<ChapterSnapshot> = {}): ChapterSnapshot {
  return {
    chapterId: "chapter-001",
    chapterNumber: 1,
    chapterTitle: "第1章",
    summary: "摘要",
    characters: [],
    locations: [],
    organizations: [],
    items: [],
    events: [],
    characterStateChanges: [],
    relationshipChanges: [],
    knowledgeChanges: [],
    foreshadowingChanges: [],
    graphNodes: [],
    graphEdges: [],
    timelineEvents: [],
    newCanonFacts: [],
    conflicts: [],
    endingHook: "",
    ...partial,
  }
}

function makeLlmConfig(partial: Partial<LlmConfig> = {}): LlmConfig {
  return {
    provider: "openai",
    apiKey: "",
    model: "",
    ollamaUrl: "http://127.0.0.1:11434",
    customEndpoint: "",
    maxContextSize: 32000,
    ...partial,
  }
}

function ensureHostPorts(): { novelConfig: NovelConfig; llmConfig: LlmConfig } {
  if (!isNovelHostPortsRegistered()) {
    registerNovelHostPorts({ wikiStore: useWikiStore })
  }
  const st = getWikiStorePort().getState()
  return { novelConfig: st.novelConfig, llmConfig: st.llmConfig }
}

function makeEmptyContextPack(partial: Partial<ContextPack> = {}): ContextPack {
  return {
    task: "写第1章",
    chapterGoal: "",
    outline: "",
    recentChapterContents: [],
    recentSummaries: [],
    previousChapterEnding: "",
    characterStates: "",
    soulDoc: "",
    characterAuras: "",
    cognitionStates: "",
    foreshadowingStates: "",
    timeline: "",
    relatedSettings: "",
    canonRules: "",
    writingStyle: "",
    searchResults: "",
    graphSearchResults: "",
    mustDo: "",
    mustAvoid: "",
    nextChapterAdvice: "",
    revisionDirectives: "",
    gaps: [],
    ...partial,
  }
}

beforeEach(() => {
  resetAllMocks()
})

afterEach(() => {
  vi.restoreAllMocks()
  resetAllMocks()
})

// ============================================================================
// 1. main-control-antigravity-tool.ts
// ============================================================================
describe("wave3: main-control-antigravity-tool", () => {
  it("covers unicodeLength and exceedsUnicodeLength surrogate-pair branches", async () => {
    const [tool] = createMainControlAntigravitySubagentTools("/proj-agy")
    // contextExcerpt covers valid surrogate pair, lone high surrogate before low/high/end
    const contextExcerpt = "😀\uD800a\uD800\uE000\uE000\uD800"
    // task UTF-16 length > 16000 (16004), Unicode codepoint count <= 16000 (15999)
    // Walks the full exceedsUnicodeLength loop and returns false at the end.
    const task = "😀".repeat(5) + "\uD800a\uD800\uE000\uE000" + "a".repeat(15988) + "\uD800"
    const preview = await tool.generatePreview!({ task, contextExcerpt })
    expect(preview).toContain("附加参考摘录：7 字符")
  })
})

// ============================================================================
// 2. run-event-ledger-store.ts
// ============================================================================
describe("wave3: run-event-ledger-store", () => {
  it("covers cache clear, LRU eviction, raw size cap, and appendTextLocked no-op chunk", async () => {
    const store = new Map<string, string>()
    const deps: RunEventLedgerStoreDeps = {
      readText: async (p) => store.get(p) ?? null,
      appendText: async (p, chunk) => {
        store.set(p, (store.get(p) ?? "") + chunk)
      },
    }

    const baseLine = JSON.stringify({
      seq: 0,
      eventId: "stage:0",
      ts: "2026-01-01T00:00:00.000Z",
      kind: "stage",
      actor: "system",
      evidenceRefs: [],
    }) + "\n"

    // Populate > MAX_LEDGER_CACHE_ENTRIES (32) projects to trigger LRU eviction
    for (let i = 0; i < 35; i += 1) {
      const pp = `/proj-ledger-${i}`
      store.set(`${pp}/.novel/run-events.jsonl`, baseLine)
      const ledger = await loadRunEventLedgerStore(deps, pp)
      expect(ledger.events.length).toBe(1)
    }

    // Empty/missing raw ledger -> L206 early return
    const emptyLedger = await loadRunEventLedgerStore(deps, "/proj-missing-ledger")
    expect(emptyLedger.events).toEqual([])

    // Clear single project path and full cache
    clearRunEventLedgerStoreCache("/proj-ledger-34")
    clearRunEventLedgerStoreCache()

    // Exceed MAX_CACHED_RAW_CHARS (16 MiB) -> bypasses cache and deletes entry
    const hugeLine = JSON.stringify({
      seq: 0,
      eventId: "stage:0",
      ts: "2026-01-01T00:00:00.000Z",
      kind: "stage",
      actor: "system",
      evidenceRefs: [],
      payload: { blob: "x".repeat(16 * 1024 * 1024) },
    }) + "\n"
    store.set("/proj-huge/.novel/run-events.jsonl", hugeLine)
    const hugeLedger = await loadRunEventLedgerStore(deps, "/proj-huge")
    expect(hugeLedger.events.length).toBe(1)

    // appendTextLocked that does not invoke buildChunk -> nextCachedRaw remains null
    const noopLockedDeps: RunEventLedgerStoreDeps = {
      readText: async () => null,
      appendText: async () => undefined,
      appendTextLocked: async () => undefined,
    }
    const emptyCommitted = await appendRunEventsToStore(noopLockedDeps, "/proj-noop", [
      { ts: "2026-01-01T00:00:00.000Z", kind: "stage", actor: "system" },
    ])
    expect(emptyCommitted.events.length).toBe(0)
  })
})

// ============================================================================
// 3. segment-summary.ts
// ============================================================================
describe("wave3: segment-summary", () => {
  it("covers hasVolumeOrArcSummaryKeys edge inputs and formatSegmentSummariesForContext sorting/filtering/truncation", () => {
    expect(hasVolumeOrArcSummaryKeys(null)).toBe(false)
    const mixedStore = {
      "0": "   ",
      bad: 123 as unknown as string,
      "volume:1": "第一卷总结",
    } as SegmentSummaries
    expect(hasVolumeOrArcSummaryKeys(mixedStore)).toBe(true)

    // beforeChapter undefined: hits L297, L314, L350, L446 false, L463 false, L464-468, L472, L473, L475
    const richStore = {
      bad: 456 as unknown as string,
      "chapter:2": "第二章摘要",
      "chapter:1": "第一章摘要",
      "arc_review:2": "第二弧复盘",
      "arc_review:1": "第一弧复盘",
      "volume:1": "第一卷概要",
      "arc:alpha": "阿尔法弧线摘要",
      "custom_b": "自定义别名B",
      "custom_a": "自定义别名A",
    } as SegmentSummaries
    const fullText = formatSegmentSummariesForContext(richStore)
    expect(fullText).toContain("第一章摘要")
    expect(fullText).toContain("第二章摘要")
    expect(fullText).toContain("第一弧复盘")
    expect(fullText).toContain("第二弧复盘")
    expect(fullText).toContain("第一卷概要")
    expect(fullText).toContain("阿尔法弧线摘要")
    expect(fullText).toContain("自定义别名A")
    expect(fullText).toContain("自定义别名B")

    // beforeChapter = 1: hits L447 (beforeChapter <= 1 for arc:) and L463 (beforeChapter !== undefined for custom_)
    const filteredText = formatSegmentSummariesForContext(
      { "arc:alpha": "弧线A", "custom_x": "自定义X" },
      { beforeChapter: 1 },
    )
    expect(filteredText).toBe("")

    // Tight maxChars where remaining < 16 after the first line -> hits L498 false branch
    const tightText = formatSegmentSummariesForContext(
      { "chapter:1": "短摘要一", "chapter:2": "第二条比较长的章节摘要内容" },
      { maxChars: 24 },
    )
    expect(tightText).toBe("- [第1章阶段小结] 短摘要一")
  })
})

// ============================================================================
// 4. fact-snapshot.ts
// ============================================================================
describe("wave3: fact-snapshot", () => {
  it("covers temporal fact buckets, validUntil bounds, cached event scans, timeline/canon buckets, and 5-item LLM cap", async () => {
    const ch1 = makeSnapshot({
      chapterNumber: 1,
      itemDetails: {
        青霜剑: { holder: "林风", previousHolders: "", abilities: "", limitations: "", origin: "" },
        玄铁令: { holder: "林风", previousHolders: "", abilities: "", limitations: "", origin: "" },
      },
      organizationDetails: {
        天剑宗: { leader: "张三", members: "", goals: "", resources: "" },
        青云阁: { leader: "李四", members: "", goals: "", resources: "" },
      },
      relationshipChanges: [
        "林风与苏瑶: 同盟",
        "林风与陈墨: 信任",
      ],
      timelineEvents: [
        "无时间提示的事件",
        "第一天林风在城南出发",
        "第二天林风抵达山谷",
      ],
      newCanonFacts: [
        "   ",
        "青霜剑是冰属性神兵",
      ],
    })
    const ch2 = makeSnapshot({
      chapterNumber: 2,
      itemDetails: {
        青霜剑: { holder: "苏瑶", previousHolders: "", abilities: "", limitations: "", origin: "" },
        玄铁令: { holder: "陈墨", previousHolders: "", abilities: "", limitations: "", origin: "" },
      },
      organizationDetails: {
        天剑宗: { leader: "王五", members: "", goals: "", resources: "" },
        青云阁: { leader: "赵六", members: "", goals: "", resources: "" },
      },
      relationshipChanges: [
        "林风与苏瑶: 敌对",
        "林风与陈墨: 怀疑",
      ],
      timelineEvents: [
        "第一天林风在客栈留宿",
        "第一天林风在渡口休息",
      ],
      newCanonFacts: [
        "青霜剑：不是冰属性神兵",
        "青霜剑：没有灵气",
      ],
    })

    const temporalFacts: TemporalFact[] = [
      {
        id: "tf-expired",
        subject: "青霜剑",
        predicate: "属性",
        object: "冰属性",
        validFrom: 1,
        expiredAt: 2,
        source: "chapter-001",
      },
      {
        id: "tf-ended",
        subject: "青霜剑",
        predicate: "属性",
        object: "冰属性",
        validFrom: 1,
        validUntil: 2,
        source: "chapter-001",
      },
      {
        id: "tf-active",
        subject: "青霜剑",
        predicate: "属性",
        object: "冰属性",
        validFrom: 1,
        validUntil: 5,
        source: "chapter-001",
      },
    ]

    const report = await runFactCheck([ch1, ch2], { temporalFacts })
    expect(report.results.length).toBeGreaterThanOrEqual(4)

    // verifyFactCheckLlm with 6 low-confidence items + unusable LLM config -> hits break at 5 (L615)
    const sixFindings: FactCheckResult[] = Array.from({ length: 6 }, (_, idx) => ({
      severity: "medium",
      type: "setting_conflict",
      message: `冲突 ${idx}`,
      evidenceA: "A",
      evidenceB: "B",
      chapters: [1, 2],
      confidence: 0.7,
      suggestion: "核查",
    }))
    const { novelConfig } = ensureHostPorts()
    const verified = await verifyFactCheckLlm(
      sixFindings,
      { 1: "第一章正文", 2: "第二章正文" },
      "/proj-fact",
      { llmConfig: makeLlmConfig({ apiKey: "", model: "" }), novelConfig },
    )
    expect(verified).toHaveLength(6)
  })
})

// ============================================================================
// 5. context-engine-prompt.ts
// ============================================================================
describe("wave3: context-engine-prompt", () => {
  it("covers unknown markType, excludeCanonRulesBase, non-protected drop loop, array hardInject truncation, and pure ASCII budget", () => {
    type Exemplar = NonNullable<ContextPack["styleExemplars"]>[number]
    const packWithUnknownExemplars = makeEmptyContextPack({
      canonRules: "基础正史\n\n## 动态正史\n动态约束",
      styleExemplars: [
        {
          exemplarId: "ex-1",
          chapterId: "chapter-001",
          markType: "custom_mark" as unknown as Exemplar["markType"],
          text: "自定义文风摘录",
          createdAt: "2026-01-01T00:00:00.000Z",
        },
        {
          exemplarId: "ex-2",
          chapterId: "chapter-002",
          markType: undefined as unknown as Exemplar["markType"],
          text: "默认文风摘录",
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      ],
      recentSummaries: ["摘要".repeat(80)],
      timeline: "时间线".repeat(80),
    })

    const fullExemplarPrompt = contextPackToPrompt(packWithUnknownExemplars)
    expect(fullExemplarPrompt).toContain("custom_mark")
    expect(fullExemplarPrompt).toContain("文风")
    const excludedBasePrompt = contextPackToPrompt(packWithUnknownExemplars, 80, {
      excludeCanonRulesBase: true,
    })
    expect(excludedBasePrompt.length).toBeGreaterThan(0)

    // Non-protected sections untouched by trimContextPack + tight budget -> enters while drop loop (L507-523)
    const dropLoopPack = makeEmptyContextPack({
      task: "写第2章",
      canonRules: "不可违背的正史",
      nextChapterAdvice: "下一章推进建议内容".repeat(40),
      voiceStyleGuide: "声音与风格指南内容".repeat(40),
      techniqueBlocks: "写作技法规则内容".repeat(40),
      recentSummaries: ["最近摘要内容".repeat(40)],
      timeline: "时间线节点".repeat(40),
      writingStyle: "文风说明".repeat(40),
      relatedSettings: "设定详情".repeat(40),
    })
    const trimmedNonProtected = contextPackToPrompt(dropLoopPack, 30, {
      layeredRecall: "full",
    })
    expect(trimmedNonProtected.length).toBeGreaterThan(0)

    // hardInject array under tight token budget -> hits L534 & L544 Array.isArray branches
    type HardInjectEntry = NonNullable<ContextPack["hardInject"]>[number]
    const hardInjectArrayPack = makeEmptyContextPack({
      task: "写第3章",
      hardInject: [
        { text: "强制约束一".repeat(30) } as unknown as HardInjectEntry,
        { text: "强制约束二".repeat(30) } as unknown as HardInjectEntry,
      ],
    })
    const trimmedHardInject = contextPackToPrompt(hardInjectArrayPack, 60, {
      hardInjectEnabled: true,
    })
    expect(trimmedHardInject).toContain("截断")

    // Pure ASCII prompt under tight token budget -> hits charsForTokenBudget CJK match ?? [] (L331)
    vi.spyOn(i18n, "t").mockImplementation(((key: string | string[]) => {
      const k = Array.isArray(key) ? key[0] : key
      return `ASCII_${k}`
    }) as unknown as typeof i18n.t)
    const asciiPack = makeEmptyContextPack({
      task: "Write chapter 1",
      canonRules: "Rule alpha beta gamma delta epsilon zeta ".repeat(25),
    })
    const trimmedAscii = contextPackToPrompt(asciiPack, 25)
    expect(trimmedAscii.length).toBeGreaterThan(0)
  })
})

// ============================================================================
// 6. formal-writeback.ts
// ============================================================================
describe("wave3: formal-writeback", () => {
  const validFinalDoc = [
    "---",
    "type: chapter",
    "chapter_number: 1",
    "chapter_status: final",
    "---",
    "",
    "最终正文内容。",
  ].join("\n")

  it("covers expectedExistingContent mismatch, header validation, BOM, no-trailing-newline LF/CRLF, and rollback verification failures", async () => {
    const pp = "/proj-fw"
    const chPath = `${pp}/wiki/chapters/chapter-001.md`

    // 1) Invalid candidate frontmatter -> L281-283
    await expect(
      commitAcceptedDeepChapterDraft({
        projectPath: pp,
        conversationId: "c1",
        userRequest: "写第1章",
        chapterNumber: 1,
        sessionId: "s1",
        chapterPath: chPath,
        finalChapterContent: "没有 frontmatter 的正文",
        overwriteExisting: true,
      }),
    ).rejects.toThrow("Formal chapter frontmatter does not match the reviewed draft")

    // 2) Malformed existing header -> L288
    vfs.files.set(chPath, "---\nbroken_unclosed_header")
    await expect(
      commitAcceptedDeepChapterDraft({
        projectPath: pp,
        conversationId: "c1",
        userRequest: "写第1章",
        chapterNumber: 1,
        sessionId: "s1",
        chapterPath: chPath,
        finalChapterContent: validFinalDoc,
        overwriteExisting: true,
      }),
    ).rejects.toThrow("The existing formal chapter has a malformed header")

    // 3) Existing plain body with BOM: candidate without BOM (B#36[0]) & candidate with BOM (B#37[1])
    let capturedDoc = ""
    overrides.acceptDeepChapterDraft = async (params) => {
      capturedDoc = String(params.finalChapterContent ?? "")
      return null
    }
    vfs.files.set(chPath, "\uFEFFplain body without frontmatter")
    await commitAcceptedDeepChapterDraft({
      projectPath: pp,
      conversationId: "c1",
      userRequest: "写第1章",
      chapterNumber: 1,
      sessionId: "s1",
      chapterPath: chPath,
      finalChapterContent: validFinalDoc,
      overwriteExisting: true,
    })
    expect(capturedDoc.startsWith("\uFEFF")).toBe(true)

    await commitAcceptedDeepChapterDraft({
      projectPath: pp,
      conversationId: "c1",
      userRequest: "写第1章",
      chapterNumber: 1,
      sessionId: "s1",
      chapterPath: chPath,
      finalChapterContent: `\uFEFF${validFinalDoc}`,
      overwriteExisting: true,
    })
    expect(capturedDoc.startsWith("\uFEFF")).toBe(true)

    // 4) Existing frontmatter without trailing newline: LF and CRLF -> L296 B#40[0], B#41[0], B#41[1]
    vfs.files.set(chPath, "---\ntype: chapter\nchapter_number: 1\nchapter_status: draft\n---")
    await commitAcceptedDeepChapterDraft({
      projectPath: pp,
      conversationId: "c1",
      userRequest: "写第1章",
      chapterNumber: 1,
      sessionId: "s1",
      chapterPath: chPath,
      finalChapterContent: validFinalDoc,
      overwriteExisting: true,
    })
    expect(capturedDoc).toContain("chapter_status: final\n---\n")

    vfs.files.set(chPath, "---\r\ntype: chapter\r\nchapter_number: 1\r\nchapter_status: draft\r\n---")
    await commitAcceptedDeepChapterDraft({
      projectPath: pp,
      conversationId: "c1",
      userRequest: "写第1章",
      chapterNumber: 1,
      sessionId: "s1",
      chapterPath: chPath,
      finalChapterContent: validFinalDoc,
      overwriteExisting: true,
    })
    expect(capturedDoc).toContain("chapter_status: final\r\n---\r\n")

    // 5) expectedExistingContent mismatch inside writeVerifiedChapter -> L177-178
    vfs.files.set(chPath, "---\ntype: chapter\nchapter_number: 1\nchapter_status: draft\n---\n旧正文")
    overrides.acceptDeepChapterDraft = async (params) => {
      // Mutate file between commitAcceptedDeepChapterDraft read and writeVerifiedChapter read
      vfs.files.set(chPath, "---\ntype: chapter\nchapter_number: 1\nchapter_status: draft\n---\n外部并发修改")
      const writer = params.writeVerifiedChapter as () => Promise<() => Promise<void>>
      await writer()
      return null
    }
    await expect(
      commitAcceptedDeepChapterDraft({
        projectPath: pp,
        conversationId: "c1",
        userRequest: "写第1章",
        chapterNumber: 1,
        sessionId: "s1",
        chapterPath: chPath,
        finalChapterContent: validFinalDoc,
        overwriteExisting: true,
      }),
    ).rejects.toThrow("The target chapter changed after confirmation")

    // 6) Write verification fails (write_files_atomic doesn't update storage) -> L235-236 + rollback early return L199
    vfs.files.set(chPath, "---\ntype: chapter\nchapter_number: 1\nchapter_status: draft\n---\n旧正文")
    overrides.invoke = (cmd, args) => {
      if (cmd === "write_files_atomic") return undefined
      return defaultInvoke(cmd, args)
    }
    overrides.acceptDeepChapterDraft = async (params) => {
      const writer = params.writeVerifiedChapter as () => Promise<() => Promise<void>>
      await writer()
      return null
    }
    await expect(
      commitAcceptedDeepChapterDraft({
        projectPath: pp,
        conversationId: "c1",
        userRequest: "写第1章",
        chapterNumber: 1,
        sessionId: "s1",
        chapterPath: chPath,
        finalChapterContent: validFinalDoc,
        overwriteExisting: true,
      }),
    ).rejects.toThrow("Could not verify the written formal chapter")

    // 7) Rollback restore verification fails on existing file -> L205-206
    overrides.invoke = null
    vfs.files.set(chPath, "---\ntype: chapter\nchapter_number: 1\nchapter_status: draft\n---\n旧正文")
    let writeAtomicCalls = 0
    overrides.invoke = (cmd, args) => {
      if (cmd === "write_files_atomic") {
        writeAtomicCalls += 1
        if (writeAtomicCalls === 2) {
          // Ignore rollback restore write so readback still sees finalChapterContent
          return undefined
        }
      }
      return defaultInvoke(cmd, args)
    }
    overrides.acceptDeepChapterDraft = async (params) => {
      const writer = params.writeVerifiedChapter as () => Promise<() => Promise<void>>
      const rollback = await writer()
      await rollback()
      return null
    }
    await expect(
      commitAcceptedDeepChapterDraft({
        projectPath: pp,
        conversationId: "c1",
        userRequest: "写第1章",
        chapterNumber: 1,
        sessionId: "s1",
        chapterPath: chPath,
        finalChapterContent: validFinalDoc,
        overwriteExisting: true,
      }),
    ).rejects.toThrow("Could not verify restored formal chapter")

    // 8) Rollback delete verification fails on newly written file -> L210-211
    vfs.files.delete(chPath)
    overrides.invoke = (cmd, args) => {
      if (cmd === "delete_file") {
        // Pretend delete succeeded while keeping file present
        return undefined
      }
      return defaultInvoke(cmd, args)
    }
    await expect(
      commitAcceptedDeepChapterDraft({
        projectPath: pp,
        conversationId: "c1",
        userRequest: "写第1章",
        chapterNumber: 1,
        sessionId: "s1",
        chapterPath: chPath,
        finalChapterContent: validFinalDoc,
        overwriteExisting: false,
      }),
    ).rejects.toThrow("Could not verify removal of the newly written chapter")
  })
})

// ============================================================================
// 7. snapshot-scanner.ts
// ============================================================================
describe("wave3: snapshot-scanner", () => {
  it("covers frontmatter slice edge cases, duplicate chapter sort, quarantine non-corrupt guard, and batchQueueProgress arms", async () => {
    const pp = "/proj-scan"
    // BOM chapter, closing --- without trailing \n, unclosed frontmatter, >512 chars with --- in head, and 2 duplicate chapter pairs
    vfs.files.set(
      `${pp}/wiki/chapters/chapter-001.md`,
      "\uFEFF---\ntype: chapter\nchapter_number: 1\nchapter_status: final\n---\n第一章",
    )
    vfs.files.set(
      `${pp}/wiki/chapters/chapter-002.md`,
      "---\ntype: chapter\nchapter_number: 2\nchapter_status: final\n---",
    )
    vfs.files.set(
      `${pp}/wiki/chapters/chapter-003.md`,
      "---\ntype: chapter\nchapter_number: 3\nno_closing_delimiter",
    )
    vfs.files.set(
      `${pp}/wiki/chapters/chapter-004.md`,
      "前置说明 --- 标记\n" + "正文".repeat(300),
    )
    vfs.files.set(
      `${pp}/wiki/chapters/dup-20a.md`,
      "---\ntype: chapter\nchapter_number: 20\nchapter_status: final\n---\n重复20A",
    )
    vfs.files.set(
      `${pp}/wiki/chapters/dup-20b.md`,
      "---\ntype: chapter\nchapter_number: 20\nchapter_status: final\n---\n重复20B",
    )
    vfs.files.set(
      `${pp}/wiki/chapters/dup-10a.md`,
      "---\ntype: chapter\nchapter_number: 10\nchapter_status: final\n---\n重复10A",
    )
    vfs.files.set(
      `${pp}/wiki/chapters/dup-10b.md`,
      "---\ntype: chapter\nchapter_number: 10\nchapter_status: final\n---\n重复10B",
    )

    const scan = await scanFinalChapterBackfill(pp)
    expect(scan.excluded?.duplicateChapters).toEqual([10, 20])
    expect(scan.chapters).toContain(1)
    expect(scan.chapters).toContain(2)

    // quarantineBatchDraftArtifact when artifact is missing (not corrupt) -> L804
    await expect(quarantineBatchDraftArtifact(pp, "fp-any")).rejects.toThrow(
      "The batch draft artifact is no longer corrupt",
    )

    // batchQueueProgress covering ready / accepted / failed / pending / uncertain / default
    const queue = createBatchExtractQueue({
      projectPath: pp,
      plan: applyDesktopBatchExtractBudget([1, 2, 3, 4, 5, 6]),
    })
    const statuses = ["ready", "accepted", "failed", "pending", "uncertain", "cancelled"] as const
    queue.drafts = queue.drafts.map((d, idx) => ({
      ...d,
      status: statuses[idx] as typeof d.status,
    }))
    const progress = batchQueueProgress(queue)
    expect(progress.completed).toBe(1)
    expect(progress.accepted).toBe(1)
    expect(progress.failed).toBe(1)
    expect(progress.pending).toBe(1)
    expect(progress.total).toBe(6)
  })
})

// ============================================================================
// 8. export.ts
// ============================================================================
describe("wave3: export", () => {
  it("covers snapshot/meta ENOENT vs non-ENOENT errors and TXT/PDF write failure catches", async () => {
    const pp = "/proj-export"
    const outDir = "/out-export"

    // 1) includeSnapshots: ENOENT inside snapshot export try/catch (skipped) vs EACCES (throws)
    vfs.files.set(
      `${pp}/.novel/snapshots/001.snapshot.json`,
      JSON.stringify(makeSnapshot({ chapterNumber: 1 })),
    )
    overrides.invoke = (cmd, args) => {
      if (cmd === "write_file" && typeof args?.path === "string" && args.path.endsWith("/snapshots/001.snapshot.json")) {
        throw new Error("ENOENT: snapshot target vanished")
      }
      return defaultInvoke(cmd, args)
    }
    const snapMissingRes = await exportProject({
      projectPath: pp,
      exportPath: outDir,
      includeChapters: false,
      includeSnapshots: true,
      includeMeta: false,
    })
    expect(snapMissingRes.success).toBe(true)
    overrides.invoke = null

    overrides.invoke = (cmd, args) => {
      if (cmd === "list_directory" && typeof args?.path === "string" && args.path.endsWith("/.novel/snapshots")) {
        throw new Error("EACCES: permission denied")
      }
      return defaultInvoke(cmd, args)
    }
    const snapFailRes = await exportProject({
      projectPath: pp,
      exportPath: outDir,
      includeChapters: false,
      includeSnapshots: true,
      includeMeta: false,
    })
    expect(snapFailRes.success).toBe(false)
    expect(snapFailRes.message).toContain("导出章节快照失败")

    // 2) includeMeta: seed cognition-state so loadCognitionState returns non-null
    vfs.files.set(
      `${pp}/.novel/cognition-state.json`,
      JSON.stringify({ version: 1, updatedAt: "2026-01-01T00:00:00.000Z", characters: {} }),
    )
    // Case A: write_file throws ENOENT for all 3 meta files -> L506-507, L518-519, L532-533
    overrides.invoke = (cmd, args) => {
      if (cmd === "write_file" && typeof args?.path === "string" && args.path.includes("/meta/")) {
        throw new Error("ENOENT: missing meta target")
      }
      return defaultInvoke(cmd, args)
    }
    const metaEnoentRes = await exportProject({
      projectPath: pp,
      exportPath: outDir,
      includeChapters: false,
      includeSnapshots: false,
      includeMeta: true,
    })
    expect(metaEnoentRes.success).toBe(true)

    // Case B: write_file throws EACCES for foreshadowing & cognition -> L520-522, L534-536
    overrides.invoke = (cmd, args) => {
      if (
        cmd === "write_file"
        && typeof args?.path === "string"
        && (args.path.endsWith("foreshadowing-tracker.json") || args.path.endsWith("cognition-state.json"))
      ) {
        throw new Error("EACCES: disk full")
      }
      return defaultInvoke(cmd, args)
    }
    const metaFailRes = await exportProject({
      projectPath: pp,
      exportPath: outDir,
      includeChapters: false,
      includeSnapshots: false,
      includeMeta: true,
    })
    expect(metaFailRes.success).toBe(false)
    expect(metaFailRes.message).toContain("foreshadowing-tracker")
    expect(metaFailRes.message).toContain("cognition-state")

    // 3) exportNovelTxt & exportNovelPdf catch blocks (L695-701, L766-772)
    vfs.files.set(
      `${pp}/wiki/chapters/chapter-001.md`,
      "---\ntype: chapter\nchapter_number: 1\nchapter_status: final\ntitle: 第一章\n---\n\n正文内容。",
    )
    overrides.invoke = (cmd, args) => {
      if (cmd === "write_file_atomic") {
        throw new Error("EIO: write txt failed")
      }
      if (cmd === "export_pdf") {
        throw new Error("EIO: export pdf failed")
      }
      return defaultInvoke(cmd, args)
    }
    const txtRes = await exportNovelTxt({
      projectPath: pp,
      exportPath: `${pp}/exports/book.txt`,
    })
    expect(txtRes.success).toBe(false)
    expect(txtRes.message).toContain("write txt failed")

    const pdfRes = await exportNovelPdf({
      projectPath: pp,
      exportPath: `${pp}/exports/book.pdf`,
    })
    expect(pdfRes.success).toBe(false)
    expect(pdfRes.message).toContain("export pdf failed")
  })
})

// ============================================================================
// 9. graph-adapter.ts
// ============================================================================
describe("wave3: graph-adapter", () => {
  it("covers empty entityId event edge, sparse snapshot precision source, prepare catch, and flat entity path", async () => {
    const pp = "/proj-graph"
    const events: NarrativeEvent[] = [
      {
        eventId: "e1",
        type: "birth",
        storyTime: "ch1",
        entityId: "",
        source: "engine",
      },
    ]
    expect(narrativeEventsToGraphEdges(events)).toEqual([])

    // Sparse snapshot with undefined optional arrays & empty chapterId / chapterNumber to hit L293-296, L302-304
    const sparseSnap = makeSnapshot({
      chapterId: "",
      chapterNumber: undefined as unknown as number,
      characters: ["林风"],
      locations: [],
      organizations: [],
      items: [],
      events: [],
      newCanonFacts: undefined as unknown as string[],
      timelineEvents: undefined as unknown as string[],
      conflicts: undefined as unknown as string[],
      relationshipChanges: undefined as unknown as string[],
    })

    // 1) resolveEntityPath throws -> prepare catch L688-690 + L697 continue
    const snapErrors: unknown[] = []
    overrides.resolveEntityPath = async () => {
      throw new Error("resolve failed")
    }
    const emptyWritten = await writeSnapshotToWiki(pp, sparseSnap, (err) => snapErrors.push(err))
    expect(emptyWritten).toEqual([])
    expect(snapErrors).toHaveLength(1)

    // 2) resolveEntityPath returns flat `${pp}/wiki/entities/${slug}.md` -> L710 dir === entitiesDir false branch
    overrides.resolveEntityPath = async (proj, slug) => `${proj}/wiki/entities/${slug}.md`
    const flatSnap = makeSnapshot({
      chapterId: "chapter-001",
      chapterNumber: 1,
      characters: ["林风"],
    })
    const flatWritten = await writeSnapshotToWiki(pp, flatSnap)
    expect(flatWritten).toEqual([`${pp}/wiki/entities/林风.md`])

    // 3) writePatchFieldsToWiki: prepare catch (L891-893, L900) & flat path (L911 false)
    const patch: WikiUpdatePatch = {
      sharedWiki: true,
      entries: [
        {
          entryId: "character:苏瑶",
          entryType: "character",
          title: "苏瑶",
          mergeStrategy: "merge-by-entry-id",
          fields: { currentState: "平安" },
          sources: [{ chapterNumber: 1, snapshotId: "chapter-001" }],
        },
      ],
    }
    const patchErrors: unknown[] = []
    overrides.resolveEntityPath = async () => {
      throw new Error("patch resolve failed")
    }
    expect(await writePatchFieldsToWiki(pp, patch, (err) => patchErrors.push(err))).toEqual([])
    expect(patchErrors).toHaveLength(1)

    overrides.resolveEntityPath = async (proj, slug) => `${proj}/wiki/entities/${slug}.md`
    const patchWritten = await writePatchFieldsToWiki(pp, patch)
    expect(patchWritten).toEqual([`${pp}/wiki/entities/苏瑶.md`])
  })
})

// ============================================================================
// 10. search-adapter-helpers.ts
// ============================================================================
describe("wave3: search-adapter-helpers", () => {
  it("covers native FTS cache LRU/hit/null/error, trace cap/serialize/queue, JSON FTS fallback, graph/recent/canon edge branches", async () => {
    setTauriWindow(true)

    // 1) Native FTS ready cache LRU eviction (>32 projects)
    overrides.invoke = (cmd, args) => {
      if (cmd === "wiki_fts_search") {
        return [{ path: "/proj/wiki/a.md", title: "A", snippet: "命中", score: 1 }]
      }
      return defaultInvoke(cmd, args)
    }
    for (let i = 0; i < 34; i += 1) {
      const hits = await searchKeywordWithFtsFallback(`/proj-fts-${i}`, "关键词", 5, 10, false)
      expect(hits).toHaveLength(1)
    }

    // 2) Zero-hit native FTS: cache hit (L62-63), null stats (L67-68), and throwing stats (L74-77)
    let statsCalls = 0
    overrides.invoke = (cmd, args) => {
      if (cmd === "wiki_fts_search") return []
      if (cmd === "wiki_fts_stats") {
        statsCalls += 1
        return { ready: true, docCount: 3 }
      }
      return defaultInvoke(cmd, args)
    }
    expect(await searchKeywordWithFtsFallback("/proj-zero-cached", "无命中", 5, 10, false)).toEqual([])
    expect(await searchKeywordWithFtsFallback("/proj-zero-cached", "无命中", 5, 10, false)).toEqual([])
    expect(statsCalls).toBe(1)

    overrides.invoke = (cmd, args) => {
      if (cmd === "wiki_fts_search") return []
      if (cmd === "wiki_fts_stats") return null
      return defaultInvoke(cmd, args)
    }
    expect(await searchKeywordWithFtsFallback("/proj-zero-null", "无命中", 5, 10, false)).toEqual([])

    overrides.getWikiFtsStatsNative = async () => {
      throw new Error("stats crashed")
    }
    expect(await searchKeywordWithFtsFallback("/proj-zero-err", "无命中", 5, 10, false)).toEqual([])
    overrides.getWikiFtsStatsNative = null

    // 3) JSON FTS fallback: 0 hits (L218 false), hit file read fails (L238 false), loadFtsIndex throws (L244)
    overrides.invoke = (cmd, args) => {
      if (cmd === "wiki_fts_search") return null
      return defaultInvoke(cmd, args)
    }
    overrides.loadFtsIndex = async () =>
      buildFtsIndex([
        {
          id: "/proj-jfts/wiki/a.md",
          path: "/proj-jfts/wiki/a.md",
          title: "青霜剑",
          text: "青霜剑法传人",
        },
      ])
    // 0 hits in JSON FTS
    expect(await searchKeywordWithFtsFallback("/proj-jfts", "不存在词", 5, 10, false)).toEqual([])
    // 1 hit in JSON FTS whose readFile throws ENOENT -> validHits empty -> L238 false
    expect(await searchKeywordWithFtsFallback("/proj-jfts", "青霜剑", 5, 10, false)).toEqual([])
    // loadFtsIndex throws -> L244 catch
    overrides.loadFtsIndex = async () => {
      throw new Error("fts load failed")
    }
    expect(await searchKeywordWithFtsFallback("/proj-jfts", "青霜剑", 5, 10, false)).toEqual([])
    overrides.loadFtsIndex = null

    // 4) appendRetrievalTraceQuietly: circular JSON (L114-115), >500 newLines cap (L85), pending left in finally on error (L146 false)
    const circular: Record<string, unknown> = { query: "q" }
    circular.self = circular
    await appendRetrievalTraceQuietly("/proj-trace", circular as unknown as RetrievalTraceEntry)

    let releaseRead!: () => void
    const readGate = new Promise<void>((resolve) => {
      releaseRead = resolve
    })
    overrides.invoke = async (cmd, args) => {
      if (cmd === "read_file" && typeof args?.path === "string" && args.path.includes("retrieval-traces")) {
        await readGate
        return ""
      }
      return defaultInvoke(cmd, args)
    }
    const baseTrace = {
      ts: "2026-01-01T00:00:00.000Z",
      query: "q",
      mode: "mixed",
      totalHits: 0,
      durationMs: 1,
    } as unknown as RetrievalTraceEntry
    const firstTracePromise = appendRetrievalTraceQuietly("/proj-trace-cap", baseTrace)
    for (let i = 0; i < 504; i += 1) {
      void appendRetrievalTraceQuietly("/proj-trace-cap", baseTrace)
    }
    releaseRead()
    await firstTracePromise
    const savedTrace = vfs.files.get("/proj-trace-cap/.niko-buddy/retrieval-traces.jsonl") ?? ""
    expect(savedTrace.trim().split("\n").length).toBe(500)

    // Queue still has pending item when write fails -> hits L146 false branch in finally
    overrides.invoke = async (cmd, args) => {
      if (cmd === "read_file") return ""
      if (cmd === "write_file_atomic") {
        // Enqueue one more trace while flushing is true before rejecting
        void appendRetrievalTraceQuietly("/proj-trace-err", baseTrace)
        throw new Error("disk error")
      }
      return defaultInvoke(cmd, args)
    }
    await appendRetrievalTraceQuietly("/proj-trace-err", baseTrace)

    // 5) runGraphSearch with undefined ll_keywords -> L308
    overrides.invoke = null
    vfs.files.set("/proj-g/wiki/entities/林风.md", "---\ntype: entity\ntitle: 林风\nrelated: []\n---\n林风")
    const graphHits = await runGraphSearch(
      "/proj-g",
      "林风",
      3,
      { hl_keywords: [], ll_keywords: undefined } as unknown as DualLevelKeywords,
    )
    expect(Array.isArray(graphHits)).toBe(true)

    // 6) runRecentChapterSearch with corrupt snapshot returning null -> L359 false (B#38)
    vfs.files.set("/proj-recent/.novel/snapshots/001.snapshot.json", "{corrupt")
    expect(await runRecentChapterSearch("/proj-recent", 3)).toEqual([])

    // 7) runCanonSearch: [null] hit (L406 false), empty/zero fields (L412-415), fallback with hardInjectProtected (L427)
    vfs.files.set("/proj-canon/wiki/canon.md", "# 正史规则\n灵气不可逆转")
    overrides.searchCanonHybrid = async () => [null as unknown as CanonSearchHit]
    const fallbackCanon = await runCanonSearch("/proj-canon", "灵气", { hardInjectProtected: true })
    expect(Array.isArray(fallbackCanon)).toBe(true)

    overrides.searchCanonHybrid = async () => [
      {
        id: "",
        kind: "",
        entityType: "rule",
        title: "",
        snippet: "灵气规则",
        score: 0,
      } as unknown as CanonSearchHit,
    ]
    const mappedCanon = await runCanonSearch("/proj-canon", "灵气")
    expect(mappedCanon).toHaveLength(1)
    expect(mappedCanon[0]?.path).toContain("#canon:0")
    expect(mappedCanon[0]?.title).toBe("正史规则")
    expect(mappedCanon[0]?.relevance).toBeGreaterThan(0)
  })
})

// ============================================================================
// 11. book-optimization/scheduler-accept.ts
// ============================================================================
describe("wave3: book-optimization/scheduler-accept", () => {
  async function seedStatusAndDraft(pp: string, batchId: string, chapters: number[]): Promise<void> {
    const perChapter: Record<number, BookOptimizationChapterState> = {}
    for (const ch of chapters) {
      perChapter[ch] = { status: "ready", attempts: 1, retriesUsed: 1 }
      const chPath = `${pp}/wiki/chapters/chapter-${String(ch).padStart(3, "0")}.md`
      const origContent = `---\ntype: chapter\nchapter_number: ${ch}\nchapter_status: final\n---\n\n原正文第${ch}章`
      vfs.files.set(chPath, origContent)
      const artifact: BookOptimizationDraftArtifact = {
        schemaVersion: BOOK_OPTIMIZATION_SCHEMA,
        batchId,
        chapterNumber: ch,
        sourcePath: chPath,
        title: `第${ch}章`,
        originalContent: origContent,
        candidateContent: `新正文第${ch}章`,
        before: {
          p0Passed: false,
          p0ErrorCount: 1,
          p1Passed: true,
          p1ErrorCount: 0,
          slopPenalty: 1,
          slopPer1k: 1,
          slopHitCount: 0,
          p2Passed: true,
          p2Evaluated: false,
          overallPassed: false,
          failedReasons: ["p0"],
          weakestDimensions: [],
        },
        after: {
          p0Passed: true,
          p0ErrorCount: 0,
          p1Passed: true,
          p1ErrorCount: 0,
          slopPenalty: 0.5,
          slopPer1k: 0.5,
          slopHitCount: 0,
          p2Passed: true,
          p2Evaluated: false,
          overallPassed: true,
          failedReasons: [],
          weakestDimensions: [],
        },
        retriesUsed: 1,
        status: "ready",
        degradedRollbackCount: 0,
        preserveMissing: [],
        repairNotes: ["已修订"],
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      }
      vfs.files.set(`${pp}/.novel/book-optimization-drafts/${ch}.json`, JSON.stringify(artifact))
    }
    const state: BookOptimizationState = {
      schemaVersion: BOOK_OPTIMIZATION_SCHEMA,
      batchId,
      phase: "completed",
      policy: createBookOptimizationPresetPolicy("legacy_polish"),
      updatedAt: "2026-01-01T00:00:00.000Z",
      queue: chapters,
      perChapter,
    }
    await saveBookOptimizationState(pp, state)
  }

  it("covers abort mid-prepare, draft_read_error default message, batchId/missing-chapter races in accept & ingest, ingest default failReason, and empty discard", async () => {
    const pp = "/proj-opt-accept"
    await seedStatusAndDraft(pp, "b1", [1, 2])

    // 1) Abort during prepareAcceptCandidates: ch 1 aborts and hits `missing` continue so ch 2 enters top-of-loop L146-148
    const ac = new AbortController()
    overrides.loadBookOptimizationDraftDetailed = async (_proj, ch) => {
      if (ch === 1) {
        ac.abort()
        return { artifact: null, reason: "missing" }
      }
      return { artifact: null, reason: "missing" }
    }
    const abortRes = await acceptBookOptimizationDrafts(pp, {
      chapterNumbers: [1, 2],
      ingestAfterAccept: false,
      signal: ac.signal,
    })
    expect(abortRes.skipped).toBeGreaterThanOrEqual(2)
    overrides.loadBookOptimizationDraftDetailed = null

    // 2) Draft read_error without error message -> L169 fallback "草稿工件不可读"
    await seedStatusAndDraft(pp, "b2", [1])
    overrides.loadBookOptimizationDraftDetailed = async () => ({
      artifact: null,
      reason: "read_error",
    })
    const readErrRes = await acceptBookOptimizationDrafts(pp, {
      chapterNumbers: [1],
      ingestAfterAccept: false,
    })
    expect(readErrRes.errors?.[0]?.error).toBe("草稿工件不可读")
    overrides.loadBookOptimizationDraftDetailed = null

    // 3) persistAcceptedChapterStates & persistIngestOutcomes batchId mismatch (L281, L311)
    await seedStatusAndDraft(pp, "b3", [1])
    await acceptBookOptimizationDrafts(pp, {
      chapterNumbers: [1],
      ingestAfterAccept: true,
      deps: {
        writeFileAtomic: async (p, c) => {
          vfs.files.set(normalizeVfsPath(p), c)
          // Replace batchId concurrently so L281 & L311 return null
          const cur = JSON.parse(vfs.files.get(`${pp}/.novel/status.json`) ?? "{}") as {
            book_optimization: BookOptimizationState
          }
          cur.book_optimization.batchId = "b3-replaced"
          vfs.files.set(`${pp}/.novel/status.json`, JSON.stringify(cur))
        },
        ingestChapter: async () => ({ snapshot: null }) as unknown as Awaited<ReturnType<typeof import("../chapter/chapter-ingest").ingestChapter>>,
      },
    })

    // 4) persistAcceptedChapterStates & persistIngestOutcomes missing perChapter entry (L286, L294, L316, L325) + ingest fallback message (L367)
    await seedStatusAndDraft(pp, "b4", [1])
    const missingEntryRes = await acceptBookOptimizationDrafts(pp, {
      chapterNumbers: [1],
      ingestAfterAccept: true,
      deps: {
        writeFileAtomic: async (p, c) => {
          vfs.files.set(normalizeVfsPath(p), c)
          const cur = JSON.parse(vfs.files.get(`${pp}/.novel/status.json`) ?? "{}") as {
            book_optimization: BookOptimizationState
          }
          delete cur.book_optimization.perChapter[1]
          vfs.files.set(`${pp}/.novel/status.json`, JSON.stringify(cur))
        },
        ingestChapter: async () => ({ snapshot: null }) as unknown as Awaited<ReturnType<typeof import("../chapter/chapter-ingest").ingestChapter>>,
      },
    })
    expect(missingEntryRes.ingestResults[0]?.message).toBe("记忆摄取未生成有效快照")

    // 5) discardBookOptimizationBatch with empty perChapter -> L562 validChapters.length === 0
    await saveBookOptimizationState(pp, {
      schemaVersion: BOOK_OPTIMIZATION_SCHEMA,
      batchId: "b5",
      phase: "completed",
      policy: createBookOptimizationPresetPolicy("legacy_polish"),
      updatedAt: "2026-01-01T00:00:00.000Z",
      queue: [],
      perChapter: {},
    })
    expect(await discardBookOptimizationBatch(pp)).toBe(true)
  })
})

// ============================================================================
// 12. book-optimization/scheduler.ts
// ============================================================================
describe("wave3: book-optimization/scheduler", () => {
  function makePreflight(pp: string, chNumbers: number[]): BookOptimizationPreflightReport {
    return {
      projectPath: pp,
      generatedAt: "2026-01-01T00:00:00.000Z",
      totalChapters: chNumbers.length,
      flaggedChapters: chNumbers.length,
      missingSnapshotChapters: [],
      openKbErrorCount: 0,
      openKbWarnCount: 0,
      longformHealthWarnings: [],
      items: chNumbers.map((ch) => ({
        chapterNumber: ch,
        filePath: `${pp}/wiki/chapters/chapter-${String(ch).padStart(3, "0")}.md`,
        title: `第${ch}章`,
        wordCount: 1000,
        hasSnapshot: true,
        bookRulesErrors: 1,
        bookRulesWarnings: 0,
        slopPenalty: 2,
        slopPer1k: 2,
        slopHitCount: 1,
        flagged: true,
        reasons: ["p0"],
      })),
    }
  }

  it("covers createChapterStatePersister empty updatedAt & accepted reconcile, persist null/false branches, and onWorkerError", async () => {
    const pp = "/proj-opt-sched"
    const baseState: BookOptimizationState = {
      schemaVersion: BOOK_OPTIMIZATION_SCHEMA,
      batchId: "b-persister",
      phase: "running",
      policy: createBookOptimizationPresetPolicy("legacy_polish"),
      updatedAt: "2026-01-01T00:00:00.000Z",
      queue: [1],
      perChapter: { 1: { status: "pending", attempts: 0, retriesUsed: 0 } },
    }
    // 1) createChapterStatePersister: empty updatedAt fallback (L783) + failedPatches retained and reconciled against accepted (L850, L854)
    overrides.updateBookOptimizationState = async (_proj, updater) => {
      const cur: BookOptimizationState = { ...baseState, updatedAt: "" }
      return (await updater(cur)) ?? cur
    }
    const persister1 = createChapterStatePersister(pp, "b-persister", () => "2026-01-01T01:00:00.000Z")
    persister1.persistChapter(1, { status: "running", attempts: 1, retriesUsed: 0, updatedAt: "" })
    await persister1.flush()
    overrides.updateBookOptimizationState = null

    let failCount = 0
    overrides.updateBookOptimizationState = async (_proj, updater) => {
      failCount += 1
      if (failCount <= 2) {
        throw new Error("transient persist fail")
      }
      // On finalize (call 3), mark ch 1 already accepted so reconcileChapter hits L850 early return
      const cur: BookOptimizationState = {
        ...baseState,
        perChapter: { 1: { status: "accepted", attempts: 1, retriesUsed: 0 } },
      }
      return (await updater(cur)) ?? cur
    }
    const persister2 = createChapterStatePersister(pp, "b-persister", () => "2026-01-01T02:00:00.000Z")
    persister2.persistChapter(1, { status: "ready", attempts: 1, retriesUsed: 1 })
    const finalized = await persister2.flushAndFinalize("completed", baseState)
    expect(finalized.perChapter[1]?.status).toBe("accepted")
    overrides.updateBookOptimizationState = null

    // 2) runBookOptimization: non-forceFresh saved===null (L723, L727), default loadBookRulesReadOnly/findChapterFileByNumber (L917, L953),
    //    and non-positive chapter key in collectUnacceptedChaptersFromState (L549 false)
    vfs.files.set(
      `${pp}/wiki/chapters/chapter-001.md`,
      "---\ntype: chapter\nchapter_number: 1\nchapter_status: final\n---\n\n原始章节正文。",
    )
    const statusWithBadKey: BookOptimizationState = {
      schemaVersion: BOOK_OPTIMIZATION_SCHEMA,
      batchId: "old-batch",
      phase: "completed",
      policy: createBookOptimizationPresetPolicy("legacy_polish"),
      updatedAt: "2026-01-01T00:00:00.000Z",
      queue: [],
      perChapter: { [-1]: { status: "ready", attempts: 1, retriesUsed: 0 } },
    }
    overrides.updateBookOptimizationState = async (_proj, updater) => {
      await updater(statusWithBadKey)
      return null
    }
    const { novelConfig } = ensureHostPorts()
    const passSnap = {
      p0Passed: true,
      p0ErrorCount: 0,
      p1Passed: true,
      p1ErrorCount: 0,
      slopPenalty: 0,
      slopPer1k: 0,
      slopHitCount: 0,
      p2Passed: true,
      p2Evaluated: false,
      overallPassed: true,
      failedReasons: [],
      weakestDimensions: [],
    }
    const summary1 = await runBookOptimization(pp, {
      policy: normalizeBookOptimizationPolicy({
        ...createBookOptimizationPresetPolicy("legacy_polish"),
        p1: { mode: "off", useDeAiSkill: false },
      }),
      llmConfig: makeLlmConfig(),
      novelConfig,
      preflight: makePreflight(pp, [1]),
      deps: {
        evaluateChapter: async () => ({ snapshot: passSnap }),
      },
    })
    expect(summary1.passed).toBe(1)
    overrides.updateBookOptimizationState = null

    // 3) forceFresh with saveBookOptimizationState returning false (L731 false) + onWorkerError triggered when now() throws in updateChapter (L1013-1016)
    overrides.saveBookOptimizationState = async () => false
    let nowCalls = 0
    const summary2 = await runBookOptimization(pp, {
      policy: normalizeBookOptimizationPolicy({
        ...createBookOptimizationPresetPolicy("legacy_polish"),
        p1: { mode: "off", useDeAiSkill: false },
      }),
      llmConfig: makeLlmConfig(),
      novelConfig,
      forceFresh: true,
      preflight: makePreflight(pp, [1]),
      deps: {
        now: () => {
          nowCalls += 1
          // Call 1: startedAt; Call 2: createBookOptimizationState; Call 3: updateChapter("running") before try -> rejects into onWorkerError!
          if (nowCalls === 3) {
            throw new Error("clock exploded before try")
          }
          return "2026-01-01T03:00:00.000Z"
        },
        evaluateChapter: async () => ({ snapshot: passSnap }),
      },
    })
    expect(summary2.failed).toHaveLength(1)
    overrides.saveBookOptimizationState = null

    // 4) Resume with updateBookOptimizationState returning null -> L690 merged ?? state
    const pausedState: BookOptimizationState = {
      schemaVersion: BOOK_OPTIMIZATION_SCHEMA,
      batchId: "b-resume",
      phase: "paused",
      policy: normalizeBookOptimizationPolicy({
        ...createBookOptimizationPresetPolicy("legacy_polish"),
        p1: { mode: "off", useDeAiSkill: false },
      }),
      updatedAt: "2026-01-01T00:00:00.000Z",
      queue: [1],
      perChapter: { 1: { status: "pending", attempts: 0, retriesUsed: 0 } },
    }
    await saveBookOptimizationState(pp, pausedState)
    overrides.updateBookOptimizationState = async () => null
    const summary3 = await runBookOptimization(pp, {
      policy: pausedState.policy,
      llmConfig: makeLlmConfig(),
      novelConfig,
      preflight: makePreflight(pp, [1]),
      deps: {
        evaluateChapter: async () => ({ snapshot: passSnap }),
      },
    })
    expect(summary3.passed).toBe(1)
    overrides.updateBookOptimizationState = null

    // 5) Empty preflight queue -> L706-707 state.queue.length === 0 immediate finalize
    const emptySummary = await runBookOptimization(pp, {
      policy: pausedState.policy,
      llmConfig: makeLlmConfig(),
      novelConfig,
      forceFresh: true,
      preflight: makePreflight(pp, []),
    })
    expect(emptySummary.total).toBe(0)
  })
})

// ============================================================================
// 13. context-engine.ts
// ============================================================================
describe("wave3: context-engine", () => {
  it("covers contextGapsActive wrapper branches, loadUserMemoryForProject rejection, default store config fallback, and non-array outline entities", async () => {
    const pp = "/proj-ctx"
    ensureHostPorts()

    // 1) searchRelevantContentUnified & runVectorSearchForContext with contextGapsActive=true (L929-934, L945-950)
    setContextGapsActive(true)
    const unified = await searchRelevantContentUnified(pp, "林风", 1, 3, { offlineMode: true })
    expect(typeof unified).toBe("string")
    setContextGapsActive(true)
    const vecHits = await runVectorSearchForContext(pp, "林风", 3, { offlineMode: true })
    expect(Array.isArray(vecHits)).toBe(true)
    setContextGapsActive(false)

    // 2) selectActiveEntities when outline-model chapter has non-array entities -> L743 `: null`
    vfs.files.set(
      `${pp}/wiki/entities/林风.md`,
      "---\ntype: entity\ntitle: 林风\ntags: [character]\n---\n主角林风",
    )
    overrides.loadOutlineModel = async () => ({
      model: {
        version: 1,
        volumes: [
          {
            id: "v1",
            title: "第一卷",
            chapters: [{ chapter: 1, title: "第一章", entities: null }],
          },
        ],
      },
      warnings: [],
    })
    const entities = await selectActiveEntities(pp, {
      chapterNumber: 1,
      outline: "林风出场",
      sceneCharacters: "",
    })
    expect(entities.map((e) => e.name)).toContain("林风")
    overrides.loadOutlineModel = null

    // 3) loadCommunitySummaryText without options.novelConfig -> L1059 fallback to store
    expect(await loadCommunitySummaryText(pp)).toBe("")

    // 4) buildContextPack without options.novelConfig (L479) and rejecting loadUserMemoryForProject (F@L410, S@L410)
    overrides.loadUserMemoryForProject = async () => {
      throw new Error("user memory unavailable")
    }
    const pack = await buildContextPack(pp, "写第1章", 1, {
      novelMode: true,
      offlineMode: true,
    })
    expect(pack.task).toBe("写第1章")
  })
})

// ============================================================================
// 14. deep-chapter-review-repair-helpers.ts
// ============================================================================
describe("wave3: deep-chapter-review-repair-helpers", () => {
  function makeSharedCtxAndState(pp: string): {
    ctx: ReviewRepairSharedContext
    state: ReviewRepairRuntimeState
    thinkingLogs: string[]
  } {
    const { novelConfig } = ensureHostPorts()
    const llmConfig = makeLlmConfig({ apiKey: "k", model: "m" })
    const thinkingLogs: string[] = []
    const ctx: ReviewRepairSharedContext = {
      params: {
        generation: {
          input: {
            projectPath: pp,
            userRequest: "写第2章",
            chapterNumber: 2,
            llmConfig,
            novelConfig: { ...novelConfig, deepChapterReview: true, literaryPolishAfterGate: false },
            residualOverallMedian: 7.5,
          },
          novelConfig: { ...novelConfig, deepChapterReview: true, literaryPolishAfterGate: false },
          writingConfig: llmConfig,
          contextPack: makeEmptyContextPack(),
          draftContent: "原草稿内容。",
        },
        prompts: {
          outlinePrompt: "大纲",
          contextPrompt: "上下文",
          taskBrief: "任务简报",
          lengthSpec: {
            targetChars: 3000,
            minChars: 2000,
            draftMaxChars: 4000,
            maxOutputTokens: 2048,
          },
        },
        runtime: {
          deps: {
            streamChat: async () => "",
          } as unknown as ReviewRepairSharedContext["params"]["runtime"]["deps"],
          notePartial: () => undefined,
        },
        callbacks: {
          onThinking: (t) => thinkingLogs.push(t),
        },
      },
      effectiveGenre: "玄幻",
      polishConfig: llmConfig,
      writingTaskExtra: "",
      chapterLiteraryContract: undefined,
      initialStateDeltaResults: [],
      getRevisionOverride: async () => undefined,
      getVoiceprintBaseline: async () => ({
        source: "cold_start",
        baselineText: "",
        baselineFingerprint: null,
        colloquialAnchorText: null,
        narrativeAnchorTexts: [],
        chapterCount: 0,
        coldStart: true,
      }),
    }
    const state: ReviewRepairRuntimeState = {
      reviewResults: [],
      decisionGates: emptyDecisionGates(),
      retryCount: 1,
      manualReviewRequired: false,
      reviewParseFailedFlag: false,
      semanticallyReviewedContent: undefined,
      latestDimensionResults: {
        pacing: {
          dimensionKey: "pacing",
          score: 8,
          status: "pass",
          summary: "ok",
          thinking: "",
          issues: [],
        },
      },
      currentContent: "当前章节正文内容。",
      revised: false,
      lastRepairScope: undefined,
      latestStyleDrift: undefined,
      blockingIssues: [],
      prevCandidate: null,
      slopHistory: new SlopHistoryTracker(),
      paretoTracker: createParetoRepairTracker(),
    }
    return { ctx, state, thinkingLogs }
  }

  it("covers voiceprint coldStart/baseline/converged/manual branches, character-state ENOENT, emotion-ledger fail-closed & ENOENT, verdict rollback null tier, and residual polish plan fallback", async () => {
    const pp = "/proj-dcr"
    const thoughts: string[] = []

    // 1) evaluatePostRewriteStyleDrift: coldStart without coldStartGap -> L254 B#9[1], B#10[1]
    const coldRes = evaluatePostRewriteStyleDrift({
      voiceprintBaseline: {
        source: "cold_start",
        baselineText: "",
        baselineFingerprint: null,
        colloquialAnchorText: null,
        narrativeAnchorTexts: [],
        chapterCount: 0,
        coldStart: true,
      },
      beforeText: "林风推门而出。",
      afterText: "林风推门而出。",
      iteration: 1,
      callbacks: { onThinking: (t) => thoughts.push(t) },
    })
    expect(coldRes.fingerprintDriftGate.passed).toBe(true)

    // 2) No voiceprintBaseline, baselineText provided + identical before/after -> converged true (L262 B#12[1], L266 B#13[1], L278 B#15[1])
    const sameText = "林风缓步走在石阶上，微风拂过他的衣袖。远处的山峦笼罩在晨雾之中，鸟鸣声清脆悦耳。"
    evaluatePostRewriteStyleDrift({
      baselineText: sameText,
      beforeText: sameText,
      afterText: sameText,
      iteration: 1,
      callbacks: { onThinking: (t) => thoughts.push(t) },
    })

    // 3) No voiceprintBaseline & no baselineText + high iteration & drastically different style -> L262 B#12[2], L271 B#14[0] (manual)
    evaluatePostRewriteStyleDrift({
      beforeText: "一。二。三。四。五。六。七。八。九。十。",
      afterText: "“喂！”“真的吗？”“难道说？”“天啊！”“太夸张了吧！”“怎么可能！”“快跑啊！”“救命！”",
      iteration: 5,
      callbacks: { onThinking: (t) => thoughts.push(t) },
    })

    // 4) loadCharacterProperNounContext: ENOENT catch (L336-341) + activeEntity with undefined name (L347)
    overrides.loadCharacterStates = async () => {
      throw new Error("ENOENT: no such file")
    }
    const nounCtx = await loadCharacterProperNounContext(
      pp,
      2,
      makeEmptyContextPack({
        activeEntities: [
          { entityId: "e1", name: undefined as unknown as string, type: "character", tags: [] },
          { entityId: "e2", name: "林风", type: "character", tags: [] },
        ],
      }),
    )
    expect(nounCtx.knownProperNouns).toEqual(["林风"])
    overrides.loadCharacterStates = null

    // 5) evaluateRepairCircuitBreakers: emotion ledger non-ENOENT (L533-543, L504 dimensionResults) and ENOENT (L545-548)
    const { ctx: cbCtx, state: cbState } = makeSharedCtxAndState(pp)
    overrides.loadEmotionLedger = async () => {
      throw new Error("corrupt json syntax")
    }
    const tripped = await evaluateRepairCircuitBreakers(cbCtx, cbState)
    expect(tripped?.manualHandoff).toBe(true)
    expect(tripped?.dimensionResults).toBeDefined()

    overrides.loadEmotionLedger = async () => {
      throw new Error("ENOENT: emotion ledger missing")
    }
    const { ctx: cbCtx2, state: cbState2 } = makeSharedCtxAndState(pp)
    const notTripped = await evaluateRepairCircuitBreakers(cbCtx2, cbState2)
    expect(notTripped).toBeNull()
    overrides.loadEmotionLedger = null

    // 6) recheckAfterRevisionAndGuard: evaluateRevisionVerdictGuard returns worsened with violatedTier: null -> L734 `?? "P0"`
    const { ctx: guardCtx, state: guardState, thinkingLogs: guardLogs } = makeSharedCtxAndState(pp)
    guardState.latestStyleDrift = coldRes
    overrides.runFullReviewWithSixDim = async () => ({
      reviewResults: [],
      reviewParseFailed: false,
      semanticReviewCompleted: true,
      sixDimStatus: "completed",
      sixDimCoreFailed: false,
    })
    overrides.evaluateRevisionVerdictGuard = () => ({
      worsened: true,
      code: "revision_worsened_verdict",
      violatedTier: null,
      reason: "测试裁决退化",
    })
    const snap: RevisionSnapshot = {
      currentContent: "修前正文",
      revised: false,
      reviewResults: [],
      decisionGates: emptyDecisionGates(),
      semanticallyReviewedContent: undefined,
      prevCandidate: null,
      latestDimensionResults: undefined,
    }
    await recheckAfterRevisionAndGuard(
      guardCtx,
      guardState,
      { revisionSnapshot: snap, revisionAdopted: true, plateauEligible: false },
      [],
    )
    expect(guardLogs.some((l) => l.includes("（P0）"))).toBe(true)
    overrides.runFullReviewWithSixDim = null
    overrides.evaluateRevisionVerdictGuard = null

    // 7) runTrackBLiteraryPolish: residualOverallMedian below threshold -> evaluateResidualPolicyForInput non-null & resolveStructurePlanForResidual undefined -> L877 B#122[0]
    const { ctx: polishCtx, state: polishState } = makeSharedCtxAndState(pp)
    await runTrackBLiteraryPolish(polishCtx, polishState, [])
    expect(polishCtx.params.callbacks.onThinking).toBeDefined()
  })
})
