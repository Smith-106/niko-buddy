// SPDX-License-Identifier: GPL-3.0-only
// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

type StoreListener<T> = (state: T, prevState: T) => void

const mocks = vi.hoisted(() => {
  const reviewListeners = new Set<StoreListener<{ items: unknown[] }>>()
  const chatListeners = new Set<StoreListener<{
    conversations: unknown[]
    messages: unknown[]
    maxHistoryMessages?: number
    streamingContents: Record<string, string>
  }>>()
  let reviewState: { items: unknown[] } = { items: [] }
  let chatState: {
    conversations: unknown[]
    messages: unknown[]
    maxHistoryMessages?: number
    streamingContents: Record<string, string>
  } = {
    conversations: [],
    messages: [],
    maxHistoryMessages: 50,
    streamingContents: {},
  }
  return {
    isTauri: vi.fn(() => true),
    invokeTyped: vi.fn(),
    readFile: vi.fn(),
    fileExists: vi.fn(),
    listDirectory: vi.fn(),
    saveReviewItems: vi.fn(async (..._args: unknown[]) => undefined),
    saveChatHistory: vi.fn(async (..._args: unknown[]) => undefined),
    clearPersistCaches: vi.fn(),
    toastError: vi.fn(),
    executeSingleEmbeddingAttempt: vi.fn(),
    resolveEmbeddingOfflineMode: vi.fn((..._args: unknown[]) => false),
    loadCharacterStates: vi.fn(),
    loadWorldBlueprint: vi.fn(),
    listSnapshots: vi.fn(),
    loadSnapshot: vi.fn(),
    runFactCheck: vi.fn(),
    listEntityFiles: vi.fn(),
    resolveEntityPath: vi.fn(async (...args: unknown[]) => `/proj/wiki/entities/${String(args[1] ?? "")}.md`),
    reviewListeners,
    chatListeners,
    getReviewState: () => reviewState,
    setReviewState: (next: { items: unknown[] }) => {
      const prev = reviewState
      reviewState = next
      for (const fn of reviewListeners) fn(next, prev)
    },
    getChatState: () => chatState,
    setChatState: (next: typeof chatState) => {
      const prev = chatState
      chatState = next
      for (const fn of chatListeners) fn(next, prev)
    },
  }
})

vi.mock("@/lib/platform", () => ({
  isTauri: () => mocks.isTauri(),
}))

vi.mock("@/lib/tauri-ipc-contracts.generated", () => ({
  invokeTyped: (...args: unknown[]) => mocks.invokeTyped(...args),
}))

vi.mock("@/commands/fs", () => ({
  readFile: (...args: unknown[]) => mocks.readFile(...args),
  fileExists: (...args: unknown[]) => mocks.fileExists(...args),
  listDirectory: (...args: unknown[]) => mocks.listDirectory(...args),
}))

vi.mock("@/lib/persist", () => ({
  saveReviewItems: (...args: unknown[]) => mocks.saveReviewItems(...args),
  saveChatHistory: (...args: unknown[]) => mocks.saveChatHistory(...args),
  clearPersistCaches: () => mocks.clearPersistCaches(),
}))

vi.mock("@/lib/novel/host-port", () => ({
  getReviewStorePort: () => ({
    getState: () => mocks.getReviewState(),
    subscribe: (fn: StoreListener<{ items: unknown[] }>) => {
      mocks.reviewListeners.add(fn)
      return () => mocks.reviewListeners.delete(fn)
    },
  }),
  getChatStorePort: () => ({
    getState: () => mocks.getChatState(),
    subscribe: (fn: StoreListener<ReturnType<typeof mocks.getChatState>>) => {
      mocks.chatListeners.add(fn)
      return () => mocks.chatListeners.delete(fn)
    },
  }),
  getOptionalWikiState: () => ({ project: { path: "/proj" }, offlineMode: false }),
}))

vi.mock("@/lib/toast", () => ({
  toast: { error: (...args: unknown[]) => mocks.toastError(...args) },
}))

vi.mock("@/lib/embedding-http-attempt", async () => {
  const actual = await vi.importActual<typeof import("@/lib/embedding-http-attempt")>(
    "@/lib/embedding-http-attempt",
  )
  return {
    ...actual,
    executeSingleEmbeddingAttempt: (...args: unknown[]) => mocks.executeSingleEmbeddingAttempt(...args),
    resolveEmbeddingOfflineMode: (...args: unknown[]) => mocks.resolveEmbeddingOfflineMode(...args),
  }
})

vi.mock("@/lib/novel/character/character-state", () => ({
  loadCharacterStates: (...args: unknown[]) => mocks.loadCharacterStates(...args),
}))

vi.mock("@/lib/novel/planning/world-blueprint", () => ({
  loadWorldBlueprint: (...args: unknown[]) => mocks.loadWorldBlueprint(...args),
}))

vi.mock("@/lib/novel/chapter/chapter-ingest", () => ({
  listSnapshots: (...args: unknown[]) => mocks.listSnapshots(...args),
  loadSnapshot: (...args: unknown[]) => mocks.loadSnapshot(...args),
}))

vi.mock("@/lib/novel/memory/fact-snapshot", () => ({
  runFactCheck: (...args: unknown[]) => mocks.runFactCheck(...args),
}))

vi.mock("@/lib/novel/canon/entity-subdir-resolver", () => ({
  listEntityFiles: (...args: unknown[]) => mocks.listEntityFiles(...args),
  resolveEntityPath: (...args: unknown[]) => mocks.resolveEntityPath(...args),
}))

import {
  flushAutoSave,
  runWithAutoSaveSuspended,
  setupAutoSave,
} from "@/lib/auto-save"
import {
  embedAllPages,
  getLastReconcileOutcome,
  searchByEmbedding,
  triggerIdleCompaction,
} from "@/lib/embedding"
import {
  loadEntityLinkIndex,
  validateCanonConflicts,
} from "@/lib/novel/chapter/chapter-ingest-entity-validation"
import {
  loadProjectChaptersForFactCheck,
  numericFindingsToReviewResults,
  runFactCheckMechanicalPreflight,
  snapshotFactCheckToReviewResults,
} from "@/lib/novel/review/fact-check-preflight"
import type { ChapterSnapshot } from "@/lib/novel/chapter/chapter-ingest"
import type { EmbeddingConfig } from "@/types/app-config"

const EMB_CFG: EmbeddingConfig = {
  enabled: true,
  endpoint: "http://127.0.0.1:11434/v1",
  apiKey: "",
  model: "bge-m3",
  outputDimensionality: 2,
}

describe("v2.52.0 coverage logic batch 7b", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useRealTimers()
    mocks.isTauri.mockReturnValue(true)
    mocks.saveReviewItems.mockResolvedValue(undefined)
    mocks.saveChatHistory.mockResolvedValue(undefined)
    mocks.resolveEmbeddingOfflineMode.mockReturnValue(false)
    mocks.reviewListeners.clear()
    mocks.chatListeners.clear()
    mocks.setReviewState({ items: [] })
    mocks.setChatState({
      conversations: [],
      messages: [],
      maxHistoryMessages: 50,
      streamingContents: {},
    })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it("covers auto-save suspension, inherited prototype keys, circular digests, and streaming checkpoints", async () => {
    vi.useFakeTimers()
    const cleanup = setupAutoSave({ getProjectPath: () => "/proj" })
    try {
      // Prototype-inherited property + circular nested object + primitive items
      const proto = { inheritedProp: "skip-me" }
      const nested: Record<string, unknown> = Object.create(proto)
      nested.id = "r1"
      nested.flag = true
      nested.num = 42
      nested.nil = null
      nested.undef = undefined
      nested.arr = [1, "two", { deep: true }]
      nested.deepObj = { l1: { l2: { l3: { l4: { l5: { l6: { l7: { l8: { l9: "leaf" } } } } } } } } }
      mocks.setReviewState({ items: [nested, null, "scalar"] })
      await vi.advanceTimersByTimeAsync(1100)
      expect(mocks.saveReviewItems).toHaveBeenCalledTimes(1)

      // Suspended depth skips review and chat listeners
      runWithAutoSaveSuspended(() => {
        mocks.setReviewState({ items: [{ id: "r-suspended" }] })
        mocks.setChatState({
          conversations: [null, { id: "c1", title: "T", inputDraft: "x" }],
          messages: [{ id: "m1", content: "hi" }],
          maxHistoryMessages: 50,
          streamingContents: { c1: "chunk" },
        })
      })
      await vi.advanceTimersByTimeAsync(2500)
      expect(mocks.saveReviewItems).toHaveBeenCalledTimes(1)

      // Streaming checkpoint triggers save + handles error + clears when streaming ends
      mocks.saveChatHistory.mockRejectedValueOnce(new Error("disk full"))
      mocks.setChatState({
        conversations: [{ id: "c1", title: "Chat1" }],
        messages: [{ id: "m1", content: "v1" }],
        maxHistoryMessages: 50,
        streamingContents: { c1: "streaming..." },
      })
      await vi.advanceTimersByTimeAsync(10_500)
      expect(mocks.saveChatHistory).toHaveBeenCalledTimes(1)

      // Checkpoint while streaming ends inside timer callback
      mocks.setChatState({
        conversations: [{ id: "c1", title: "Chat1" }],
        messages: [{ id: "m2", content: "v2" }],
        maxHistoryMessages: 50,
        streamingContents: { c1: "still..." },
      })
      // Manually mutate state to empty streaming before next checkpoint
      mocks.getChatState().streamingContents = {}
      await vi.advanceTimersByTimeAsync(10_500)

      // flushAutoSave skipChatWhileStreaming + throwOnError
      mocks.setChatState({
        conversations: [{ id: "c1", title: "Chat1" }],
        messages: [{ id: "m3", content: "v3" }],
        maxHistoryMessages: 50,
        streamingContents: { c1: "active" },
      })
      mocks.saveReviewItems.mockRejectedValueOnce(new Error("review fail"))
      await expect(
        flushAutoSave({ getProjectPath: () => "/proj" }, { skipChatWhileStreaming: true, throwOnError: true }),
      ).rejects.toThrow("review fail")
    } finally {
      cleanup()
    }
  })

  it("covers embedding idle compaction variants, aborted embedAllPages, and searchByEmbedding topEmbedding", async () => {
    mocks.invokeTyped.mockResolvedValueOnce(null)
    expect(await triggerIdleCompaction("/proj")).toBeNull()

    mocks.invokeTyped.mockResolvedValueOnce({ fragments_removed: 3, old_versions_removed: 2 })
    expect(await triggerIdleCompaction("/proj")).toMatchObject({
      chunks_compacted: 3,
      old_fragments_cleared: 2,
    })

    mocks.invokeTyped.mockResolvedValueOnce({ chunks_compacted: 5, old_fragments_cleared: 1 })
    expect(await triggerIdleCompaction("/proj")).toEqual({
      chunks_compacted: 5,
      old_fragments_cleared: 1,
    })

    mocks.invokeTyped.mockResolvedValueOnce({})
    expect(await triggerIdleCompaction("/proj")).toMatchObject({
      chunks_compacted: 0,
      old_fragments_cleared: 0,
    })

    const ac = new AbortController()
    ac.abort()
    expect(await embedAllPages("/proj", EMB_CFG, undefined, { signal: ac.signal })).toBe(0)
    expect(getLastReconcileOutcome()).toEqual({ status: "skipped", failedPageIds: [] })

    mocks.executeSingleEmbeddingAttempt.mockResolvedValueOnce({ kind: "ok", vector: [0.5, 0.5] })
    mocks.invokeTyped.mockResolvedValueOnce([
      {
        page_id: "p1",
        chunk_index: 0,
        chunk_text: "hello",
        heading_path: "H1",
        score: 0.9,
        embedding: [0.1, 0.2],
      },
      {
        page_id: "p2",
        chunk_index: 0,
        chunk_text: "world",
        heading_path: "H2",
        score: 0.7,
        embedding: [],
      },
    ])
    const results = await searchByEmbedding("/proj", "hello", EMB_CFG, 5)
    expect(results).toHaveLength(2)
    expect(results[0]?.embedding).toEqual([0.1, 0.2])
    expect(results[1]?.embedding).toBeUndefined()
  })

  it("covers chapter-ingest-entity-validation deceased bracket/postTag/stopwords, empty prohibition actions, and quotes", async () => {
    mocks.listEntityFiles.mockRejectedValueOnce(new Error("ENOENT: missing"))
    const emptyIdx = await loadEntityLinkIndex("/proj")
    expect(emptyIdx).toBeDefined()

    mocks.listEntityFiles.mockRejectedValueOnce(new Error("EACCES: denied"))
    await expect(loadEntityLinkIndex("/proj")).rejects.toThrow("EACCES")

    mocks.readFile.mockResolvedValueOnce(
      [
        "- 【角色】已故",
        "- **林远** 已故",
        "- [北境] 顾寒阵亡",
        "- 赵明在城外安葬了已故的师父老周",
        "- 主角严禁 规则",
        "- 严禁使用禁术秘法",
        "- 苏瑶不得踏入禁地",
      ].join("\n"),
    )

    const snapshot: ChapterSnapshot = {
      chapterId: "ch-4",
      chapterNumber: 4,
      characters: ["林远", "顾寒", "赵明", "苏瑶"],
      locations: [],
      organizations: [],
      items: [],
      events: [
        "林远现身客栈",
        "回忆往事中的顾寒",
        "苏瑶踏入禁地并施展禁术秘法",
        "旁白提到「这是一段完全不在正文中的超长虚构引用语句」",
      ],
      characterStateChanges: [],
      relationshipChanges: [],
      knowledgeChanges: [],
      newCanonFacts: [],
      foreshadowingChanges: [],
      timelineEvents: [],
      conflicts: [],
      endingHook: "",
      graphNodes: [],
      graphEdges: [],
      summary: "摘要",
    }

    const warnings = await validateCanonConflicts("/proj", snapshot, {
      chapterContent: "本章正文仅有简短场景描写。",
    })
    expect(warnings.some((w) => w.message.includes("林远"))).toBe(true)
    expect(warnings.some((w) => w.message.includes("违反正典禁令"))).toBe(true)
    expect(warnings.some((w) => w.message.includes("引用片段未在章节正文中找到原文依据"))).toBe(true)

    // Whitespace chapterContent returns no quote warnings
    mocks.readFile.mockResolvedValueOnce("- 普通条文")
    const wsWarnings = await validateCanonConflicts("/proj", { ...snapshot, characters: [], events: [] }, {
      chapterContent: "   ",
    })
    expect(wsWarnings).toEqual([])

    // Non-ENOENT error rethrows
    mocks.readFile.mockRejectedValueOnce(new Error("EIO: disk error"))
    await expect(validateCanonConflicts("/proj", snapshot)).rejects.toThrow("EIO")
  })

  it("covers fact-check-preflight failLoud I/O paths, powerSystems without prior chapters, and draftSnapshot", async () => {
    // failLoud=true throws on non-missing listDirectory error for .novel/chapters
    mocks.listDirectory
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new Error("EACCES: chapters denied"))
    await expect(loadProjectChaptersForFactCheck("/proj", { failLoud: true })).rejects.toThrow("EACCES")

    // failLoud=false warns & returns [] when draft read fails
    mocks.listDirectory
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ name: "1", path: "/proj/.novel/chapters/1", is_dir: true }])
    mocks.readFile.mockRejectedValueOnce(new Error("EIO: read draft failed"))
    expect(await loadProjectChaptersForFactCheck("/proj", { failLoud: false })).toEqual([])

    // Empty projectPath/chapterText -> empty result
    expect((await runFactCheckMechanicalPreflight("  ", 1, { chapterText: "abc" })).checkedChapterCount).toBe(0)

    // PowerSystems with no priorChapters & chapterNumber undefined -> targetCh=1, characterStates failLoud -> P0 error
    mocks.listDirectory.mockResolvedValue([])
    mocks.loadWorldBlueprint.mockResolvedValueOnce({
      powerSystems: [{ name: "境界", tiers: [{ name: "练气", order: 1, forbidKeywords: ["御剑"] }] }],
    })
    mocks.loadCharacterStates.mockRejectedValueOnce(new Error("EIO: char state corrupt"))
    mocks.listSnapshots.mockRejectedValueOnce(new Error("EIO: snapshot corrupt"))
    const failClosed = await runFactCheckMechanicalPreflight("/proj", undefined, {
      chapterText: "林远此时只是练气一层，却直接御剑飞行。",
    })
    expect(failClosed.blockingCount).toBe(2)

    // draftSnapshot with existing snapshot -> runs runFactCheck
    mocks.listDirectory.mockResolvedValue([])
    mocks.loadWorldBlueprint.mockResolvedValueOnce(null)
    mocks.listSnapshots.mockResolvedValueOnce([1])
    const snap1: ChapterSnapshot = {
      chapterId: "ch-1",
      chapterNumber: 1,
      characters: ["林远"],
      locations: ["青云宗"],
      organizations: [],
      items: [],
      events: [],
      characterStateChanges: [],
      relationshipChanges: [],
      knowledgeChanges: [],
      newCanonFacts: [],
      foreshadowingChanges: [],
      timelineEvents: [],
      conflicts: [],
      endingHook: "",
      graphNodes: [],
      graphEdges: [],
      summary: "第一章",
    }
    const draftSnap: ChapterSnapshot = {
      ...snap1,
      chapterNumber: 2,
      locations: ["幽冥谷"],
      summary: "第二章",
    }
    mocks.loadSnapshot.mockResolvedValueOnce(snap1)
    mocks.runFactCheck.mockResolvedValueOnce({
      results: [
        {
          type: "location",
          severity: "high",
          chapters: [1, 2],
          message: "地点突变",
          evidenceA: "青云宗",
          evidenceB: "幽冥谷",
          suggestion: "",
        },
      ],
    })
    const snapRes = await runFactCheckMechanicalPreflight("/proj", undefined, {
      chapterText: "正文",
      draftSnapshot: draftSnap,
    })
    expect(snapRes.checkedSnapshotCount).toBe(2)
    expect(snapRes.warningCount).toBe(1)

    expect(
      numericFindingsToReviewResults(
        [
          {
            type: "numeric_drift",
            subtype: "consistency_mechanical",
            severity: "warning",
            verdict: "candidate_conflict",
            chapter: 2,
            ref: "power:境界",
            message: "越阶能力",
            evidence: "ch2=练气; forbid=御剑",
          },
          {
            type: "numeric_drift",
            subtype: "consistency_mechanical",
            severity: "warning",
            verdict: "candidate_conflict",
            chapter: 3,
            ref: "num:1",
            message: "序数类只允许递增",
            evidence: "ch2=3 -> ch3=1",
          },
        ],
        2,
      ),
    ).toHaveLength(2)

    expect(
      snapshotFactCheckToReviewResults(
        [
          { type: "timeline_conflict", severity: "blocking", chapters: [1, 2], message: "冲突", evidenceA: "a", evidenceB: "b", confidence: 0.9, suggestion: "" },
          { type: "timeline_conflict", severity: "low", chapters: [3, 4], message: "无关", evidenceA: "c", evidenceB: "d", confidence: 0.9, suggestion: "" },
        ],
        2,
      ),
    ).toHaveLength(1)
  })
})
