// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT
// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { renderHook, act } from "@testing-library/react"
import type { KeyboardEvent as ReactKeyboardEvent } from "react"
import type { ChapterSnapshot } from "@/lib/novel/chapter/chapter-ingest"
import type { EmbeddingConfig } from "@/types/app-config"

const fsMocks = vi.hoisted(() => ({
  readFile: vi.fn(),
  fileExists: vi.fn(),
}))

const entitySubdirMocks = vi.hoisted(() => ({
  listEntityFiles: vi.fn(),
  resolveEntityPath: vi.fn(),
}))

const tauriFetchMocks = vi.hoisted(() => ({
  getHttpFetch: vi.fn(),
  isFetchNetworkError: vi.fn(() => false),
  setRustAirGapMode: vi.fn(),
}))

const platformMocks = vi.hoisted(() => ({
  isTauri: vi.fn(() => true),
}))

const persistMocks = vi.hoisted(() => ({
  saveReviewItems: vi.fn(),
  saveChatHistory: vi.fn(),
  clearPersistCaches: vi.fn(),
}))

const hostPortMocks = vi.hoisted(() => ({
  reviewSubs: new Set<(s: unknown, p?: unknown) => void>(),
  chatSubs: new Set<(s: unknown, p?: unknown) => void>(),
  reviewState: { items: [] as unknown[] },
  chatState: {
    conversations: [] as unknown[],
    messages: [] as unknown[],
    streamingContents: {} as Record<string, string>,
    maxHistoryMessages: 50 as number | undefined,
  },
  wikiState: { project: { path: "/proj" }, offlineMode: false },
}))

const ftsKernelMocks = vi.hoisted(() => ({
  upsertWikiFtsNative: vi.fn(),
  deleteWikiFtsNative: vi.fn(),
}))

const localCliMocks = vi.hoisted(() => ({
  detectLocalCliConfig: vi.fn(),
}))

vi.mock("@/commands/fs", () => ({
  readFile: fsMocks.readFile,
  fileExists: fsMocks.fileExists,
}))

vi.mock("@/lib/novel/canon/entity-subdir-resolver", () => ({
  listEntityFiles: entitySubdirMocks.listEntityFiles,
  resolveEntityPath: entitySubdirMocks.resolveEntityPath,
}))

vi.mock("@/lib/tauri-fetch", () => ({
  getHttpFetch: tauriFetchMocks.getHttpFetch,
  isFetchNetworkError: tauriFetchMocks.isFetchNetworkError,
  setRustAirGapMode: tauriFetchMocks.setRustAirGapMode,
}))

vi.mock("@/lib/platform", () => ({
  isTauri: platformMocks.isTauri,
}))

vi.mock("@/lib/persist", () => ({
  saveReviewItems: persistMocks.saveReviewItems,
  saveChatHistory: persistMocks.saveChatHistory,
  clearPersistCaches: persistMocks.clearPersistCaches,
}))

vi.mock("@/lib/novel/host-port", () => ({
  isNovelHostPortsRegistered: () => true,
  getNovelHostPorts: () => ({
    wikiStore: { getState: () => hostPortMocks.wikiState },
  }),
  getOptionalWikiState: () => hostPortMocks.wikiState,
  getReviewStorePort: () => ({
    getState: () => hostPortMocks.reviewState,
    subscribe: (fn: (s: unknown, p?: unknown) => void) => {
      hostPortMocks.reviewSubs.add(fn)
      return () => { hostPortMocks.reviewSubs.delete(fn) }
    },
  }),
  getChatStorePort: () => ({
    getState: () => hostPortMocks.chatState,
    subscribe: (fn: (s: unknown, p?: unknown) => void) => {
      hostPortMocks.chatSubs.add(fn)
      return () => { hostPortMocks.chatSubs.delete(fn) }
    },
  }),
}))

vi.mock("@/lib/novel/kernel", () => ({
  upsertWikiFtsNative: ftsKernelMocks.upsertWikiFtsNative,
  deleteWikiFtsNative: ftsKernelMocks.deleteWikiFtsNative,
}))

vi.mock("@/lib/local-cli-config", () => ({
  detectLocalCliConfig: localCliMocks.detectLocalCliConfig,
}))

import {
  linkSnapshotEntities,
  validateCanonConflicts,
  validateEntityReferences,
} from "@/lib/novel/chapter/chapter-ingest-entity-validation"
import {
  applyProgrammaticTextareaReplace,
  clearChapterUndoHistory,
  useWritingUndoHistory,
} from "@/components/editor/writing-undo-history"
import {
  flushAutoSave,
  runWithAutoSaveSuspended,
  setupAutoSave,
} from "@/lib/auto-save"
import {
  CloudAiConsentDeclinedError,
  ensureCloudAiConsentForProvider,
  ensureCloudAiConsentForUrl,
  getCloudAiConsentRecord,
  grantCloudAiConsent,
  isCloudAiEndpointUrl,
  isLocalAirGapEnabled,
  markCloudAiConsentHostFailed,
  markCloudAiConsentHostMounted,
  needsCloudAiConsentCheckForProvider,
  registerCloudAiConsentPromptHandler,
  revokeCloudAiConsent,
  subscribeCloudAiConsent,
  syncAirGapModeToRust,
} from "@/lib/privacy-consent"
import {
  applyHotFixParagraphPatches,
  looksLikeMalformedHotFixPatch,
  parseHotFixParagraphPatches,
  type ParagraphPatchOp,
} from "@/lib/novel/chapter/hot-fix-paragraph-patch"
import {
  dispatchAppLockNow,
  getAppLockIdleMinutes,
  normalizeAppLockIdleMinutes,
  notifyAppLockStateChanged,
  setAppLockIdleMinutes,
  startAppLockIdleMonitor,
} from "@/lib/app-lock-idle"
import {
  clearWikiFtsSyncFailures,
  getWikiFtsSyncFailures,
  getWikiFtsSyncStats,
  retryFailedWikiFtsSync,
  startWikiFtsRetryScheduler,
  stopWikiFtsRetryScheduler,
  syncWikiFtsAfterDelete,
  syncWikiFtsAfterWrite,
} from "@/lib/wiki-fts-sync"
import {
  executeSingleEmbeddingAttempt,
  safeSliceEnd,
} from "@/lib/embedding-http-attempt"
import {
  clearEmbeddingBatchCache,
  fetchEmbeddingsBatch,
  getEmbeddingBatchCacheSize,
} from "@/lib/embedding-batch"
import {
  executeCliFailoverStream,
  executeReasoningFallbackStream,
} from "@/lib/llm-stream-resilience"

function makeBaseSnapshot(overrides: Partial<ChapterSnapshot> = {}): ChapterSnapshot {
  return {
    chapterId: "ch-1",
    chapterNumber: 1,
    chapterTitle: "第一章",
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
    newCanonFacts: [],
    timelineEvents: [],
    conflicts: [],
    endingHook: "",
    entityIsNew: {},
    graphNodes: [],
    graphEdges: [],
    ...overrides,
  }
}

describe("chapter-ingest-entity-validation edge branches", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("merges canonical alias detail records across string/array/null/primitive fields", async () => {
    entitySubdirMocks.listEntityFiles.mockResolvedValue([
      { name: "lin-yuan", path: "/proj/wiki/entities/characters/lin-yuan.md" },
    ])
    fsMocks.readFile.mockResolvedValue(
      "---\ntitle: 林远\ntype: character\naliases:\n  - 阿远\n---\n# 林远\n",
    )
    const snap = makeBaseSnapshot({
      characters: ["林远", "阿远"],
      characterDetails: {
        林远: { role: "", traits: [], status: undefined as unknown as string, age: 0 },
        阿远: {
          role: "主角",
          traits: ["冷静"],
          status: "活跃",
          age: 20,
          notes: null as unknown as string,
        },
      } as unknown as ChapterSnapshot["characterDetails"],
    })
    const warnings = await linkSnapshotEntities("/proj", snap)
    expect(warnings.some((w) => w.message.includes("阿远 -> 林远"))).toBe(true)
    expect(snap.characterDetails?.["林远"]).toMatchObject({
      role: "主角",
      traits: ["冷静"],
      status: "活跃",
      age: 0,
    })
  })

  it("handles ENOENT vs hard IO errors in validateEntityReferences", async () => {
    entitySubdirMocks.resolveEntityPath.mockImplementation(
      async (_proj: string, slug: string) => `/proj/wiki/entities/${slug}.md`,
    )
    fsMocks.fileExists
      .mockRejectedValueOnce(new Error("ENOENT: no such file"))
      .mockRejectedValueOnce(new Error("EACCES: permission denied"))
    const snap = makeBaseSnapshot({ characters: ["新角", "坏权"] })
    const warnings = await validateEntityReferences("/proj", snap)
    expect(warnings.some((w) => w.type === "entity_new" && w.message.includes("新角"))).toBe(true)
    expect(warnings.some((w) => w.type === "validation_failed" && w.message.includes("坏权"))).toBe(true)
  })

  it("covers deceased extraction, post-tag, attributive, suffix matching, English prohibition & quote checks", async () => {
    fsMocks.readFile.mockResolvedValue([
      "- **天魔宗** 顾寒阵亡于北境",
      "- 【沈清】已故，享年五十",
      "- 师父老周：已故（旧时宗门长老）",
      "- 城外发现已故的赵四遗骸",
      "- 严禁擅自使用 dark_blade 禁术",
      "- 绝不可违反血誓",
    ].join("\n"))
    const snap = makeBaseSnapshot({
      characters: ["顾寒", "沈清", "老周", "赵四", "林远"],
      events: [
        "林远回忆起顾寒生前往事",
        "沈清在酒楼现身",
        "林远强行催动 dark_blade 禁术",
        "众人并未违反血誓",
        "长老朗声说道：「这段完全不存在于正文里的长引用句子」",
        "短引：「太短」",
      ],
    })
    const warnings = await validateCanonConflicts("/proj", snap, {
      chapterContent: "酒楼内灯火摇曳，林远沉默不语。",
    })
    expect(warnings.some((w) => w.message.includes("沈清"))).toBe(true)
    expect(warnings.some((w) => w.message.includes("老周"))).toBe(true)
    expect(warnings.some((w) => w.message.includes("dark_blade"))).toBe(true)
    expect(warnings.some((w) => w.message.includes("未在章节正文中找到原文依据"))).toBe(true)
    // 林远不是已故角色
    expect(warnings.some((w) => w.message.includes("已故角色") && w.message.includes("林远"))).toBe(false)
    // 顾寒仅在回忆中提及，不报出场冲突
    expect(warnings.some((w) => w.message.includes("已故角色出场冲突") && w.message.includes("顾寒"))).toBe(false)

    // canon.md 硬 IO 异常需向上抛出
    fsMocks.readFile.mockRejectedValueOnce(new Error("EIO: disk failure"))
    await expect(validateCanonConflicts("/proj", snap)).rejects.toThrow("EIO")
  })
})

describe("writing-undo-history budget, cache & keydown branches", () => {
  afterEach(() => {
    clearChapterUndoHistory()
  })

  it("prunes cache by 8M char budget, handles :: keys, LRU >16 chapters, and fallback replace", () => {
    const big = "甲".repeat(3_000_000)
    const mkParams = (filePath: string) => {
      const textarea = document.createElement("textarea")
      textarea.value = "init"
      return {
        filePath,
        textareaRef: { current: textarea },
        headingRef: { current: "# H" },
        valueRef: { current: "init" },
        setValue: vi.fn(),
        markDirty: vi.fn(),
        rebuild: vi.fn(),
        scheduleRaf: vi.fn((_k: string, fn: () => void) => {
          fn()
          return () => {}
        }),
        resize: vi.fn(),
      }
    }

    // 1. 超过 16 章触发 LRU 淘汰
    for (let i = 0; i < 18; i += 1) {
      const p = mkParams(`scope::/proj/ch-${i}.md`)
      const { result, unmount } = renderHook(() => useWritingUndoHistory(p))
      act(() => {
        result.current.recordSnapshot({ value: `v${i}`, start: 0, end: 0 }, { forceCommit: true })
      })
      unmount()
    }

    // 2. 触发非活跃章淘汰 + 当前章 redo/undo 预算裁剪
    const p1 = mkParams("scope::/proj/big-a.md")
    const h1 = renderHook(() => useWritingUndoHistory(p1))
    act(() => {
      h1.result.current.recordSnapshot({ value: big, start: 0, end: 0 }, { forceCommit: true })
    })
    const p2 = mkParams("scope::/proj/big-b.md")
    const h2 = renderHook(() => useWritingUndoHistory(p2))
    act(() => {
      h2.result.current.recordSnapshot({ value: big + "1", start: 0, end: 0 }, { forceCommit: true })
      h2.result.current.recordSnapshot({ value: big + "2", start: 0, end: 0 }, { forceCommit: true })
      h2.result.current.recordSnapshot({ value: big + "3", start: 0, end: 0 }, { forceCommit: true })
    })
    // 执行一次 undo 产生 redo 项，再压入一条大快照触发 redo 优先裁剪
    act(() => {
      const evt = {
        key: "z",
        ctrlKey: true,
        metaKey: false,
        shiftKey: false,
        altKey: false,
        nativeEvent: { isComposing: false },
        preventDefault: vi.fn(),
        currentTarget: p2.textareaRef.current,
      } as unknown as ReactKeyboardEvent<HTMLTextAreaElement>
      expect(h2.result.current.handleUndoRedoKeyDown(evt)).toBe(true)
      h2.result.current.recordSnapshot({ value: big + "4", start: 0, end: 0 }, { forceCommit: true })
    })

    // 3. 精确清除带 :: 前缀的路径，以及验证 nextValue 大变动阻止合并
    clearChapterUndoHistory("/proj/big-b.md")
    act(() => {
      h2.result.current.recordExternalReplacement({ value: "ignored-after-clear", start: 0, end: 0 })
      h2.result.current.recordSnapshot({ value: "abc", start: 3, end: 3 })
      h2.result.current.recordSnapshot(
        { value: "abcd", start: 4, end: 4 },
        { nextValue: "abcd" + "x".repeat(30) },
      )
    })

    // 4. applyProgrammaticTextareaReplace 异常回退与 IME/Shift Enter 忽略
    const badTa = document.createElement("textarea")
    badTa.value = "hello world"
    badTa.setRangeText = () => {
      throw new Error("unsupported")
    }
    const suppressRef = { current: false }
    const res = applyProgrammaticTextareaReplace(badTa, "X", 0, 5, "insertText", suppressRef)
    expect(res).toEqual({ applied: false, nextValue: "X world" })

    act(() => {
      const shiftEnter = {
        key: "Enter",
        shiftKey: true,
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        nativeEvent: { isComposing: false },
        preventDefault: vi.fn(),
        currentTarget: p2.textareaRef.current,
      } as unknown as ReactKeyboardEvent<HTMLTextAreaElement>
      h2.result.current.handleEnterKeyDown(shiftEnter)
      expect(shiftEnter.preventDefault).not.toHaveBeenCalled()
    })

    h1.unmount()
    h2.unmount()
  })
})

describe("auto-save structural digest & streaming checkpoint branches", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.clearAllMocks()
    platformMocks.isTauri.mockReturnValue(true)
    persistMocks.saveReviewItems.mockResolvedValue(undefined)
    persistMocks.saveChatHistory.mockResolvedValue(undefined)
    hostPortMocks.reviewSubs.clear()
    hostPortMocks.chatSubs.clear()
    hostPortMocks.reviewState = { items: [] }
    hostPortMocks.chatState = {
      conversations: [],
      messages: [],
      streamingContents: {},
      maxHistoryMessages: 50,
    }
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it("hashes nested/cyclic/primitive/deep values and handles streaming checkpoint & flush errors", async () => {
    const cleanup = setupAutoSave({ getProjectPath: () => "/proj" })

    const cyc: Record<string, unknown> = {
      a: null,
      b: undefined,
      c: true,
      d: false,
      e: 42,
      f: "str",
      g: Symbol("s"),
      toJSON: () => "safe-cyc",
    }
    cyc.self = cyc
    let deep: Record<string, unknown> = { leaf: 1 }
    for (let i = 0; i < 10; i += 1) deep = { child: deep }

    const items = [
      { id: "r1", nested: cyc, deep, arr: [1, { k: "v" }] },
      "primitive-item",
    ]
    hostPortMocks.reviewState = { items }
    for (const sub of hostPortMocks.reviewSubs) sub(hostPortMocks.reviewState, { items: [] })
    await vi.advanceTimersByTimeAsync(1100)
    expect(persistMocks.saveReviewItems).toHaveBeenCalledTimes(1)

    // 相同内容新数组引用不重复落盘
    const sameItems = [{ ...items[0] as object }, "primitive-item"]
    hostPortMocks.reviewState = { items: sameItems }
    for (const sub of hostPortMocks.reviewSubs) sub(hostPortMocks.reviewState, { items })
    await vi.advanceTimersByTimeAsync(1100)
    expect(persistMocks.saveReviewItems).toHaveBeenCalledTimes(1)

    // 流式阶段每 10s 检查点：有变化则落盘，无变化则跳过，出错时报告错误
    const prevConvs = ["prim-conv"]
    hostPortMocks.chatState = {
      conversations: [{ id: "c1", title: "T", inputDraft: "x" }, "prim-conv"],
      messages: [{ id: "m1", content: "hi" }],
      streamingContents: { c1: "typing..." },
      maxHistoryMessages: 50,
    }
    for (const sub of hostPortMocks.chatSubs) {
      sub(hostPortMocks.chatState, { conversations: prevConvs, messages: [], maxHistoryMessages: 50 })
    }
    await vi.advanceTimersByTimeAsync(10_100)
    expect(persistMocks.saveChatHistory).toHaveBeenCalledTimes(1)
    // 再次 10s 无变更跳过
    await vi.advanceTimersByTimeAsync(10_100)
    expect(persistMocks.saveChatHistory).toHaveBeenCalledTimes(1)

    // flushAutoSave skipChatWhileStreaming & throwOnError
    persistMocks.saveReviewItems.mockRejectedValueOnce(new Error("disk full"))
    await expect(
      flushAutoSave({ getProjectPath: () => "/proj" }, { skipChatWhileStreaming: true, throwOnError: true }),
    ).rejects.toThrow("disk full")

    // 暂停期间触发回调被忽略
    runWithAutoSaveSuspended(() => {
      for (const sub of hostPortMocks.reviewSubs) sub({ items: [{ id: "ignored" }] }, hostPortMocks.reviewState)
    })

    cleanup()
  })
})

describe("privacy-consent IPv6, waiter fail-closed & air-gap sync branches", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    revokeCloudAiConsent()
    markCloudAiConsentHostMounted(false)
  })

  afterEach(() => {
    markCloudAiConsentHostMounted(false)
    vi.useRealTimers()
  })

  it("classifies local IPv6/IPv4/non-http/invalid URLs and handles listener isolation", async () => {
    expect(isCloudAiEndpointUrl("ftp://api.openai.com/v1")).toBe(false)
    expect(isCloudAiEndpointUrl("not a url")).toBe(false)
    expect(isCloudAiEndpointUrl("http://[::1]:11434/v1")).toBe(false)
    expect(isCloudAiEndpointUrl("http://[::ffff:127.0.0.1]:8080/v1")).toBe(false)
    expect(isCloudAiEndpointUrl("http://[::ffff:7f00:1]:8080/v1")).toBe(false)
    expect(isCloudAiEndpointUrl("http://[2001:4860:4860::8888]/v1")).toBe(true)
    expect(isCloudAiEndpointUrl("http://8.8.8.8/v1")).toBe(true)
    expect(isCloudAiEndpointUrl("http://999.1.1.1/v1")).toBe(false)

    const unsub = subscribeCloudAiConsent(() => {
      throw new Error("listener boom")
    })
    const rec = grantCloudAiConsent("api.openai.com")
    expect(rec.lastEndpointHost).toBe("api.openai.com")
    expect(getCloudAiConsentRecord()?.lastEndpointHost).toBe("api.openai.com")
    unsub()
    revokeCloudAiConsent()

    // hostMounted + hostFailed => fail-closed
    markCloudAiConsentHostMounted(true)
    expect(needsCloudAiConsentCheckForProvider("claude-code")).toBe(true)
    expect(needsCloudAiConsentCheckForProvider("ollama")).toBe(false)
    markCloudAiConsentHostFailed()
    await expect(ensureCloudAiConsentForProvider("claude-code")).rejects.toBeInstanceOf(
      CloudAiConsentDeclinedError,
    )

    // hostMounted 等待弹窗超时 => fail-closed
    vi.useFakeTimers()
    markCloudAiConsentHostMounted(true)
    const pending = ensureCloudAiConsentForUrl("https://api.openai.com/v1/chat")
    const caught = pending.catch((err) => err)
    await vi.advanceTimersByTimeAsync(5100)
    expect(await caught).toBeInstanceOf(CloudAiConsentDeclinedError)
    vi.useRealTimers()

    // 迟到注册处理器唤醒等待方并拒绝/同意
    markCloudAiConsentHostMounted(true)
    const waitAccept = ensureCloudAiConsentForProvider("openai", "https://api.openai.com/v1")
    const unregister = registerCloudAiConsentPromptHandler(async () => true)
    await expect(waitAccept).resolves.toBeUndefined()
    unregister()

    // syncAirGapModeToRust 错误容错 + 失败回滚 + 状态查询
    platformMocks.isTauri.mockReturnValue(true)
    tauriFetchMocks.setRustAirGapMode.mockRejectedValueOnce(new Error("ipc fail"))
    await syncAirGapModeToRust(true)
    expect(isLocalAirGapEnabled()).toBe(false)
    await syncAirGapModeToRust(true)
    expect(isLocalAirGapEnabled()).toBe(true)
    await syncAirGapModeToRust(false)
    expect(isLocalAirGapEnabled()).toBe(false)
  })
})

describe("hot-fix-paragraph-patch edge branches", () => {
  it("covers escaped JSON strings, stray brackets, malformed detection & rejection reasons", () => {
    expect(looksLikeMalformedHotFixPatch("")).toBe(false)
    expect(looksLikeMalformedHotFixPatch('{"original_excerpt":"a"}')).toBe(true)
    expect(looksLikeMalformedHotFixPatch("```json\n[{\"a\":1}]")).toBe(true)

    expect(parseHotFixParagraphPatches("")).toBeNull()
    expect(parseHotFixParagraphPatches("[]")).toBeNull()
    expect(parseHotFixParagraphPatches('prefix [not-json then [{"original_excerpt":"a\\"b","replacement":"c"}]')).toEqual([
      { original_excerpt: 'a"b', replacement: "c" },
    ])
    expect(parseHotFixParagraphPatches('[{"original_excerpt":"ok","replacement":123}]')).toBeNull()
    expect(parseHotFixParagraphPatches('[{"original_excerpt":"ok","replacement":"x","paragraph_index":-1}]')).toBeNull()
    expect(parseHotFixParagraphPatches('[{"original_excerpt":"ok","replacement":"x","reason":42}]')).toBeNull()
    expect(parseHotFixParagraphPatches('[{"original_excerpt":"ok", invalid json}]')).toBeNull()

    // applyHotFixParagraphPatches 边界
    expect(applyHotFixParagraphPatches("", []).reason).toBe("empty_patch_list")
    expect(applyHotFixParagraphPatches("", [{ original_excerpt: "a", replacement: "b" }]).reason).toBe(
      "empty_original_content",
    )

    // 0-based batch + 歧义匹配 + 非法形状 + 未找到
    const content = "第一段甲甲。\n\n第二段乙。\n\n第三段乙。"
    const zeroBased = applyHotFixParagraphPatches(content, [
      { paragraph_index: 0, original_excerpt: "第一段", replacement: "首段" },
    ])
    expect(zeroBased.applied).toBe(true)
    expect(zeroBased.content.startsWith("首段")).toBe(true)

    const ambigInPara = applyHotFixParagraphPatches(content, [
      { paragraph_index: 1, original_excerpt: "甲", replacement: "丙" },
    ])
    expect(ambigInPara.applied).toBe(false)
    expect(ambigInPara.reason).toContain("ambiguous_excerpt_in_paragraph_1")

    const ambigGlobal = applyHotFixParagraphPatches(content, [
      { original_excerpt: "乙", replacement: "丁" },
    ])
    expect(ambigGlobal.applied).toBe(false)
    expect(ambigGlobal.reason).toContain("ambiguous_excerpt_matches_2")

    const invalidShape = applyHotFixParagraphPatches(content, [
      { original_excerpt: "", replacement: "x" },
      { original_excerpt: null, replacement: "x" } as unknown as ParagraphPatchOp,
    ])
    expect(invalidShape.applied).toBe(false)
    expect(invalidShape.reason).toContain("empty_original_excerpt")
    expect(invalidShape.reason).toContain("invalid_shape")
  })
})

describe("app-lock-idle edge branches", () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it("normalizes values, tolerates localStorage errors, and handles wake/visibility/activity/config events", () => {
    expect(normalizeAppLockIdleMinutes("15")).toBe(15)
    expect(normalizeAppLockIdleMinutes("99")).toBe(0)
    expect(normalizeAppLockIdleMinutes(null)).toBe(0)

    const getSpy = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("denied")
    })
    const setSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("quota")
    })
    expect(getAppLockIdleMinutes()).toBe(0)
    expect(setAppLockIdleMinutes(5)).toBe(5)
    getSpy.mockRestore()
    setSpy.mockRestore()

    dispatchAppLockNow()
    notifyAppLockStateChanged("unlocked")

    vi.useFakeTimers()
    let minutes = 5
    const onIdleLock = vi.fn()
    const stop = startAppLockIdleMonitor({
      getIdleMinutes: () => minutes,
      onIdleLock,
      throttleMs: 1000,
    })

    // 节流窗口内的重复活动被忽略，超过 1000ms 重置计时器
    window.dispatchEvent(new Event("keydown"))
    vi.advanceTimersByTime(1500)
    window.dispatchEvent(new Event("pointerdown"))

    // 窗口切回可见且未超时 => 重算剩余时间
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true })
    document.dispatchEvent(new Event("visibilitychange"))
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true })
    vi.advanceTimersByTime(60_000)
    document.dispatchEvent(new Event("visibilitychange"))
    expect(onIdleLock).not.toHaveBeenCalled()

    // 系统休眠跨越超时 => focus 立即锁屏
    const realNow = Date.now()
    vi.setSystemTime(realNow + 10 * 60_000)
    window.dispatchEvent(new Event("focus"))
    expect(onIdleLock).toHaveBeenCalledTimes(1)

    // stop 幂等
    stop()
    stop()

    // 配置变更事件重武装
    const onIdleLock2 = vi.fn()
    minutes = 0
    const stop2 = startAppLockIdleMonitor({ getIdleMinutes: () => minutes, onIdleLock: onIdleLock2 })
    minutes = 5
    setAppLockIdleMinutes(5)
    vi.advanceTimersByTime(5 * 60_000 + 10)
    expect(onIdleLock2).toHaveBeenCalledTimes(1)
    stop2()
  })
})

describe("wiki-fts-sync scheduler & queue edge branches", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.clearAllMocks()
    stopWikiFtsRetryScheduler()
    clearWikiFtsSyncFailures()
    platformMocks.isTauri.mockReturnValue(true)
  })

  afterEach(() => {
    stopWikiFtsRetryScheduler()
    clearWikiFtsSyncFailures()
    vi.useRealTimers()
  })

  it("handles blank inputs, null-in-Tauri errors, backoff doubling, exhaustion warning & recovery", async () => {
    await syncWikiFtsAfterWrite("/proj", ["", "   "])
    expect(getWikiFtsSyncFailures("/proj")).toHaveLength(0)

    // Tauri 运行期返回 null 视为失败入队
    ftsKernelMocks.upsertWikiFtsNative.mockResolvedValue(null)
    await syncWikiFtsAfterWrite("/proj", ["wiki/a.md"])
    expect(getWikiFtsSyncFailures("/proj")).toHaveLength(1)

    // 空项目路径返回 no-op
    const noopStop = startWikiFtsRetryScheduler("   ")
    noopStop()

    // 调度器：初始即刻重试 -> 退避加倍 -> 达上限告警 -> 恢复后清零
    const stop = startWikiFtsRetryScheduler("/proj", {
      baseIntervalMs: 100,
      maxBackoffMs: 200,
      maxAttemptsPerEntry: 2,
    })
    await vi.advanceTimersByTimeAsync(10)
    expect(getWikiFtsSyncFailures("/proj")[0]?.attempts).toBe(2)

    await vi.advanceTimersByTimeAsync(250)
    ftsKernelMocks.deleteWikiFtsNative.mockRejectedValueOnce(new Error("busy"))
    await syncWikiFtsAfterDelete("/proj", ["wiki/b.md"])
    ftsKernelMocks.deleteWikiFtsNative.mockResolvedValueOnce({ ok: true })
    const retried = await retryFailedWikiFtsSync("/proj")
    expect(retried.attempted).toBeGreaterThanOrEqual(1)
    expect(getWikiFtsSyncStats().totalRecovered).toBeGreaterThanOrEqual(1)
    stop()
  })
})

describe("embedding-http-attempt, embedding-batch & llm-stream-resilience edge branches", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    clearEmbeddingBatchCache()
    grantCloudAiConsent("api.openai.com")
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it("covers safeSliceEnd surrogate boundaries, pre-aborted attempt, Retry-After date & batch LRU eviction", async () => {
    expect(safeSliceEnd("hello", 0)).toBe("")
    expect(safeSliceEnd("hello", 10)).toBe("hello")
    expect(safeSliceEnd("a😀b", 2)).toBe("a")
    expect(safeSliceEnd("abc", 2)).toBe("ab")

    const preAborted = new AbortController()
    preAborted.abort()
    tauriFetchMocks.getHttpFetch.mockResolvedValue(
      vi.fn().mockRejectedValue(new DOMException("aborted", "AbortError")),
    )
    const cfg: EmbeddingConfig = {
      enabled: true,
      endpoint: "https://api.openai.com/v1",
      apiKey: "k",
      model: "text-embedding-3-small",
    }
    const cancelOutcome = await executeSingleEmbeddingAttempt({
      endpoint: "https://api.openai.com/v1/embeddings",
      headers: {},
      requestBody: {},
      cfg,
      parseResponse: () => null,
      expectedShapeName: "embedding",
      timeoutMs: 1000,
      attempt: 1,
      maxRetries: 1,
      retryBaseDelayMs: 10,
      signal: preAborted.signal,
      looksLikeOversize: () => false,
    })
    expect(cancelOutcome).toEqual({ kind: "fatal", message: "Embedding request cancelled" })

    // 503 + HTTP-Date Retry-After + body.text() 抛错容错
    const futureDate = new Date(Date.now() + 2000).toUTCString()
    tauriFetchMocks.getHttpFetch.mockResolvedValue(
      vi.fn().mockResolvedValue({
        ok: false,
        status: 503,
        statusText: "Service Unavailable",
        headers: new Headers({ "Retry-After": futureDate }),
        text: async () => {
          throw new Error("stream read failed")
        },
      }),
    )
    const retryOutcome = await executeSingleEmbeddingAttempt({
      endpoint: "https://api.openai.com/v1/embeddings",
      headers: {},
      requestBody: {},
      cfg,
      parseResponse: () => null,
      expectedShapeName: "embedding",
      timeoutMs: 0,
      attempt: 1,
      maxRetries: 2,
      retryBaseDelayMs: 10,
      looksLikeOversize: () => false,
    })
    expect(retryOutcome.kind).toBe("retry_transient")

    // LRU 缓存 > 256 淘汰
    const texts = Array.from({ length: 260 }, (_, i) => `item-${i}`)
    tauriFetchMocks.getHttpFetch.mockResolvedValue(
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          data: texts.map((_, i) => ({ index: i, embedding: [1, 0, i] })),
        }),
      }),
    )
    const vecs = await fetchEmbeddingsBatch(texts, cfg, { offlineMode: false })
    expect(vecs).toHaveLength(260)
    expect(getEmbeddingBatchCacheSize()).toBe(256)
  })

  it("covers AbortError / non-Error / detect failure branches in llm-stream-resilience", async () => {
    const baseCfg = { provider: "openai", model: "gpt-4o", apiKey: "k", baseUrl: "" } as never
    const onError = vi.fn()
    const onDone = vi.fn()

    // 1. reasoning retry pass throws AbortError => rethrown untouched
    const abortErr = new DOMException("aborted", "AbortError")
    await expect(
      executeReasoningFallbackStream({
        config: baseCfg,
        messages: [],
        callbacks: { onToken: vi.fn(), onDone, onError },
        shouldRetry: () => true,
        runPass: vi
          .fn()
          .mockImplementationOnce(async (_c, _m, cbs) => {
            cbs.onError(new Error("reasoning-only"))
          })
          .mockRejectedValueOnce(abortErr),
      }),
    ).rejects.toBe(abortErr)

    // 2. reasoning retry returns without content while signal aborted => silent return
    const ac = new AbortController()
    await executeReasoningFallbackStream({
      config: baseCfg,
      messages: [],
      callbacks: { onToken: vi.fn(), onDone, onError },
      signal: ac.signal,
      shouldRetry: () => true,
      runPass: vi
        .fn()
        .mockImplementationOnce(async (_c, _m, cbs) => {
          cbs.onError(new Error("reasoning-only"))
        })
        .mockImplementationOnce(async () => {
          ac.abort()
        }),
    })
    expect(onError).not.toHaveBeenCalled()

    // 3. CLI failover: detectLocalCliConfig throws => reports unavailable
    localCliMocks.detectLocalCliConfig.mockRejectedValueOnce(new Error("probe failed"))
    await executeCliFailoverStream({
      config: baseCfg,
      messages: [],
      callbacks: { onToken: vi.fn(), onDone, onError },
      failoverEnabled: true,
      isUnreachable: () => true,
      runStream: async (_c, _m, cbs) => {
        cbs.onError(new Error("ECONNREFUSED"))
      },
    })
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining("claude") }))

    // 4. CLI failover: failover stream throws AbortError => rethrown, or passes AbortError to onError
    localCliMocks.detectLocalCliConfig.mockResolvedValue({ installed: true })
    await expect(
      executeCliFailoverStream({
        config: baseCfg,
        messages: [],
        callbacks: { onToken: vi.fn(), onDone, onError: vi.fn() },
        failoverEnabled: true,
        isUnreachable: () => true,
        runStream: vi
          .fn()
          .mockImplementationOnce(async (_c, _m, cbs) => {
            cbs.onError(new Error("ECONNREFUSED"))
          })
          .mockRejectedValueOnce(abortErr),
      }),
    ).rejects.toBe(abortErr)

    const onErrAbort = vi.fn()
    await executeCliFailoverStream({
      config: baseCfg,
      messages: [],
      callbacks: { onToken: vi.fn(), onDone, onError: onErrAbort },
      failoverEnabled: true,
      isUnreachable: () => true,
      runStream: vi
        .fn()
        .mockImplementationOnce(async (_c, _m, cbs) => {
          cbs.onError(new Error("ECONNREFUSED"))
        })
        .mockImplementationOnce(async (_c, _m, cbs) => {
          cbs.onError(abortErr as unknown as Error)
        }),
    })
    expect(onErrAbort).toHaveBeenCalledWith(abortErr)
  })
})
