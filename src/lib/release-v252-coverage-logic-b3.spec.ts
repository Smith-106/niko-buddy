// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors
// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { renderHook, act } from "@testing-library/react"
import type { KeyboardEvent as ReactKeyboardEvent } from "react"
import type { EmbeddingConfig } from "@/types/app-config"

const platformMocks = vi.hoisted(() => ({
  isTauri: vi.fn(() => true),
}))

const tauriFetchMocks = vi.hoisted(() => ({
  getHttpFetch: vi.fn(),
  setRustAirGapMode: vi.fn(async () => {}),
}))

const ftsKernelMocks = vi.hoisted(() => ({
  upsertWikiFtsNative: vi.fn(),
  deleteWikiFtsNative: vi.fn(),
}))

vi.mock("@/lib/platform", () => ({
  isTauri: platformMocks.isTauri,
}))

vi.mock("@/lib/tauri-fetch", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri-fetch")>()
  return {
    ...actual,
    getHttpFetch: tauriFetchMocks.getHttpFetch,
    setRustAirGapMode: tauriFetchMocks.setRustAirGapMode,
  }
})

vi.mock("@/lib/novel/kernel", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/kernel")>()
  return {
    ...actual,
    upsertWikiFtsNative: ftsKernelMocks.upsertWikiFtsNative,
    deleteWikiFtsNative: ftsKernelMocks.deleteWikiFtsNative,
  }
})

import {
  CloudAiConsentDeclinedError,
  ensureCloudAiConsentForUrl,
  getCloudAiConsentRecord,
  grantCloudAiConsent,
  isCloudAiEndpointUrl,
  markCloudAiConsentHostMounted,
  registerCloudAiConsentPromptHandler,
  revokeCloudAiConsent,
  syncAirGapModeToRust,
} from "@/lib/privacy-consent"
import {
  dispatchAppLockNow,
  getAppLockIdleMinutes,
  notifyAppLockStateChanged,
  setAppLockIdleMinutes,
  startAppLockIdleMonitor,
} from "@/lib/app-lock-idle"
import {
  clearWikiFtsSyncFailures,
  retryFailedWikiFtsSync,
  startWikiFtsRetryScheduler,
  stopWikiFtsRetryScheduler,
  syncWikiFtsAfterWrite,
} from "@/lib/wiki-fts-sync"
import {
  clearChapterUndoHistory,
  useWritingUndoHistory,
} from "@/components/editor/writing-undo-history"
import { fetchEmbeddingsBatch } from "@/lib/embedding-batch"
import { filterByPinyin } from "@/lib/pinyin-matcher"
import { rankScopedCanonDocsWithPrf } from "@/lib/novel/context/bm25-ranking"

describe("Batch 3: privacy-consent deep storage/concurrency/IPv6 edge branches", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    platformMocks.isTauri.mockReturnValue(true)
    revokeCloudAiConsent()
    markCloudAiConsentHostMounted(false)
  })

  afterEach(() => {
    markCloudAiConsentHostMounted(false)
    vi.restoreAllMocks()
  })

  it("handles inaccessible localStorage, setItem/removeItem throws, memory fallback, coalesced prompt & non-Tauri air-gap", async () => {
    // 1. localStorage getter 抛异常 -> memoryFallbackRecord 兜底
    const origDesc = Object.getOwnPropertyDescriptor(window, "localStorage")
    const origGlobalDesc = Object.getOwnPropertyDescriptor(globalThis, "localStorage")
    Object.defineProperty(window, "localStorage", {
      get() {
        throw new Error("SecurityError: storage blocked")
      },
      configurable: true,
    })
    try {
      const granted = grantCloudAiConsent("fallback.example.com")
      expect(granted.lastEndpointHost).toBe("fallback.example.com")
      expect(getCloudAiConsentRecord()?.lastEndpointHost).toBe("fallback.example.com")
      revokeCloudAiConsent()
      expect(getCloudAiConsentRecord()).toBeNull()
    } finally {
      if (origDesc) Object.defineProperty(window, "localStorage", origDesc)
      if (origGlobalDesc) Object.defineProperty(globalThis, "localStorage", origGlobalDesc)
    }

    // 2. setItem / removeItem 抛错走容错分支
    const setSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError")
    })
    const removeSpy = vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {
      throw new Error("RemoveFailed")
    })
    grantCloudAiConsent("quota.example.com")
    revokeCloudAiConsent()
    setSpy.mockRestore()
    removeSpy.mockRestore()

    // 3. IPv6 映射非本地或格式错误 + 非 Tauri syncAirGapModeToRust 提前返回
    expect(isCloudAiEndpointUrl("http://[::ffff:8.8.8.8]/v1")).toBe(true)
    expect(isCloudAiEndpointUrl("http://[::ffff:0808:0808]/v1")).toBe(true)
    expect(isCloudAiEndpointUrl("http://[::]/v1")).toBe(false)
    expect(isCloudAiEndpointUrl("   ")).toBe(false)

    platformMocks.isTauri.mockReturnValue(false)
    await syncAirGapModeToRust(true)
    expect(tauriFetchMocks.setRustAirGapMode).not.toHaveBeenCalled()
    await syncAirGapModeToRust(false)

    // 4. 并发去重 inFlightConsentPrompt + handler 抛错走 fail-closed
    let resolvePrompt!: (v: boolean) => void
    const promptSpy = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolvePrompt = resolve
        }),
    )
    const unreg1 = registerCloudAiConsentPromptHandler(promptSpy)
    try {
      const p1 = ensureCloudAiConsentForUrl("https://api.example.com/v1/chat")
      const p2 = ensureCloudAiConsentForUrl("https://api.example.com/v1/chat")
      await Promise.resolve()
      resolvePrompt(true)
      await Promise.all([p1, p2])
      expect(promptSpy).toHaveBeenCalledTimes(1)
    } finally {
      unreg1()
    }

    revokeCloudAiConsent()
    const unreg2 = registerCloudAiConsentPromptHandler(async () => {
      throw new Error("dialog crashed")
    })
    await expect(ensureCloudAiConsentForUrl("https://api.example.com/v1/chat")).rejects.toBeInstanceOf(
      CloudAiConsentDeclinedError,
    )
    unreg2()
  })
})

describe("Batch 3: app-lock-idle timer expiry, disposed guards & headless fallbacks", () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("handles undefined window/localStorage, zero-minute arm/wake, natural timer fire, config change & post-stop listeners", () => {
    // 1. 无 window / localStorage 环境下全部导出函数安全退化
    vi.stubGlobal("window", undefined)
    vi.stubGlobal("localStorage", undefined)
    expect(getAppLockIdleMinutes()).toBe(0)
    expect(setAppLockIdleMinutes(5)).toBe(5)
    dispatchAppLockNow()
    notifyAppLockStateChanged("unlocked")
    const noopStop = startAppLockIdleMonitor({ getIdleMinutes: () => 5, onIdleLock: vi.fn() })
    expect(noopStop()).toBeUndefined()
    vi.unstubAllGlobals()

    // 2. 自定义 target 捕获回调，用于覆盖自然到期、minutes<=0、配置变更与 disposed 后回调
    vi.useFakeTimers()
    const listeners = new Map<string, Set<EventListenerOrEventListenerObject>>()
    const customTarget: Pick<Window, "addEventListener" | "removeEventListener"> = {
      addEventListener(type: string, fn: EventListenerOrEventListenerObject) {
        if (!listeners.has(type)) listeners.set(type, new Set())
        listeners.get(type)!.add(fn)
      },
      removeEventListener() {
        // 刻意保留引用以便在 stop() 后手动调用，验证 disposed 守卫
      },
    }
    const emit = (type: string) => {
      for (const fn of listeners.get(type) ?? []) {
        if (typeof fn === "function") fn(new Event(type))
      }
    }

    let mins = 0
    const onIdleLock = vi.fn()
    const stop0 = startAppLockIdleMonitor({
      getIdleMinutes: () => mins,
      onIdleLock,
      target: customTarget,
    })
    // minutes=0 时 wakeCheck / configChanged 均不触发锁屏
    emit("focus")
    mins = 5
    emit("niko:app-lock-idle-config-changed")
    // 自然到期（5 分钟）触发 onIdleLock + 自动 stop
    vi.advanceTimersByTime(5 * 60_000 + 50)
    expect(onIdleLock).toHaveBeenCalledTimes(1)

    // stop 后触发残留监听均命中 if (disposed) return
    stop0()
    emit("keydown")
    emit("focus")
    emit("niko:app-lock-idle-config-changed")
    expect(onIdleLock).toHaveBeenCalledTimes(1)
  })
})

describe("Batch 3: wiki-fts-sync empty retry, blank scheduler & backoff reset", () => {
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

  it("handles empty retry queue, blank project scheduler noop, unref timer and recovery backoff reset", async () => {
    expect(await retryFailedWikiFtsSync("/proj-empty")).toEqual({
      attempted: 0,
      succeeded: 0,
      remaining: 0,
    })
    const blankStop = startWikiFtsRetryScheduler("   ")
    blankStop()

    // 先制造 1 条失败记录，再启动调度器 -> 首轮恢复成功并重置退避，后续空轮次触发空队列分支
    ftsKernelMocks.upsertWikiFtsNative.mockRejectedValueOnce(new Error("sqlite busy"))
    await syncWikiFtsAfterWrite("/proj-fts", ["/proj-fts/wiki/a.md"])

    ftsKernelMocks.upsertWikiFtsNative.mockResolvedValue({ ok: true })
    const stop = startWikiFtsRetryScheduler("/proj-fts", {
      baseIntervalMs: 500,
      maxBackoffMs: 2000,
      maxAttemptsPerEntry: 3,
    })
    await vi.advanceTimersByTimeAsync(100)
    // 下一周期队列已空 -> 命中 allEntries.length === 0 重置分支
    await vi.advanceTimersByTimeAsync(600)
    stop()
  })
})

describe("Batch 3: writing-undo-history redo, null-path, Enter break & non-matching keydown", () => {
  afterEach(() => {
    clearChapterUndoHistory()
  })

  it("covers null filePath stacks, Ctrl+Y / Ctrl+Shift+Z redo, unmatched keys & plain Enter break", () => {
    const textarea = document.createElement("textarea")
    textarea.value = "第一段内容"
    textarea.setSelectionRange(5, 5)
    const setValue = vi.fn()
    const markDirty = vi.fn()
    const rebuild = vi.fn()
    const resize = vi.fn()
    const valueRef = { current: "第一段内容" }

    // 1. filePath=null 触发 getOrCreateChapterStacks(null) & touchChapterCache(null)
    const { result: nullHook, unmount: unmountNull } = renderHook(() =>
      useWritingUndoHistory({
        filePath: null,
        textareaRef: { current: textarea },
        headingRef: { current: "# H" },
        valueRef,
        setValue,
        markDirty,
        rebuild,
        scheduleRaf: (_k, fn) => {
          fn()
          return () => {}
        },
        resize,
      }),
    )
    act(() => {
      nullHook.current.recordSnapshot({ value: "旧值", start: 0, end: 0 }, { forceCommit: true })
    })
    unmountNull()

    // 2. 正常路径：Ctrl+Z -> Ctrl+Y -> Ctrl+Z -> Ctrl+Shift+Z + 空栈/非绑定键/普通 Enter
    const { result, unmount } = renderHook(() =>
      useWritingUndoHistory({
        filePath: "/proj/ch1.md",
        textareaRef: { current: textarea },
        headingRef: { current: "# H" },
        valueRef,
        setValue,
        markDirty,
        rebuild,
        scheduleRaf: (_k, fn) => {
          fn()
          return () => {}
        },
        resize,
      }),
    )

    const mkEvt = (overrides: Record<string, unknown>) =>
      ({
        key: "z",
        ctrlKey: true,
        metaKey: false,
        shiftKey: false,
        altKey: false,
        nativeEvent: { isComposing: false },
        preventDefault: vi.fn(),
        currentTarget: textarea,
        ...overrides,
      }) as unknown as ReactKeyboardEvent<HTMLTextAreaElement>

    act(() => {
      // 空栈 undo / redo、Alt+Z、Ctrl+K 均返回 false
      expect(result.current.handleUndoRedoKeyDown(mkEvt({ key: "z" }))).toBe(false)
      expect(result.current.handleUndoRedoKeyDown(mkEvt({ key: "y" }))).toBe(false)
      expect(result.current.handleUndoRedoKeyDown(mkEvt({ key: "z", altKey: true }))).toBe(false)
      expect(result.current.handleUndoRedoKeyDown(mkEvt({ key: "k" }))).toBe(false)

      // 压栈并走 undo -> Ctrl+Y redo -> undo -> Ctrl+Shift+Z redo
      result.current.recordSnapshot({ value: "版本1", start: 0, end: 0 }, { forceCommit: true })
      valueRef.current = "版本2"
      textarea.value = "版本2"
      expect(result.current.handleUndoRedoKeyDown(mkEvt({ key: "z" }))).toBe(true)
      expect(result.current.handleUndoRedoKeyDown(mkEvt({ key: "y" }))).toBe(true)
      expect(result.current.handleUndoRedoKeyDown(mkEvt({ key: "z" }))).toBe(true)
      expect(result.current.handleUndoRedoKeyDown(mkEvt({ key: "z", shiftKey: true }))).toBe(true)

      // 非 Enter 键忽略 + 普通 Enter 插入首行缩进换行
      const nonEnter = mkEvt({ key: "a", ctrlKey: false })
      result.current.handleEnterKeyDown(nonEnter)
      expect(nonEnter.preventDefault).not.toHaveBeenCalled()

      textarea.value = "第一段"
      valueRef.current = "第一段"
      textarea.setSelectionRange(3, 3)
      const plainEnter = mkEvt({ key: "Enter", ctrlKey: false })
      result.current.handleEnterKeyDown(plainEnter)
      expect(plainEnter.preventDefault).toHaveBeenCalledTimes(1)
    })

    // clearChapterUndoHistory 非匹配路径与全量清理
    clearChapterUndoHistory("/proj/not-matching.md")
    clearChapterUndoHistory()
    unmount()
  })
})

describe("Batch 3: embedding-batch fallback, cache hits, consent decline & abort branches", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    revokeCloudAiConsent()
    markCloudAiConsentHostMounted(false)
  })

  it("handles empty/offline/aborted skips, cache hit dedup, non-ok fallbackSingle & consent decline", async () => {
    const cfg: EmbeddingConfig = {
      enabled: true,
      endpoint: "http://127.0.0.1:11434/v1",
      model: "bge-m3",
      apiKey: "sk-local",
    }

    expect(await fetchEmbeddingsBatch([], cfg)).toEqual([])
    expect(await fetchEmbeddingsBatch(["a"], cfg, { offlineMode: true })).toEqual([undefined])

    const ac = new AbortController()
    ac.abort()
    expect(await fetchEmbeddingsBatch(["a"], cfg, { signal: ac.signal })).toEqual([undefined])

    // non-ok HTTP 响应 + 重复文本 + 空白文本 -> fallbackSingle 并发补齐并写入缓存
    tauriFetchMocks.getHttpFetch.mockResolvedValue(
      vi.fn().mockResolvedValue({ ok: false, status: 500, json: async () => ({}) }),
    )
    const fallbackSingle = vi.fn(async (t: string) => (t === "dup" ? [0.6, 0.8] : undefined))
    const first = await fetchEmbeddingsBatch(["   ", "dup", "dup", "miss"], cfg, { fallbackSingle })
    expect(first[0]).toBeUndefined()
    expect(first[1]).toEqual([0.6, 0.8])
    expect(first[2]).toEqual([0.6, 0.8])
    expect(first[3]).toBeUndefined()

    // 第二次请求全量命中缓存，不发 HTTP
    tauriFetchMocks.getHttpFetch.mockClear()
    const cached = await fetchEmbeddingsBatch(["dup"], cfg)
    expect(cached).toEqual([[0.6, 0.8]])
    expect(tauriFetchMocks.getHttpFetch).not.toHaveBeenCalled()

    // 云端端点拒绝知情同意 -> 静默返回 undefined 数组而不抛出
    const unreg = registerCloudAiConsentPromptHandler(async () => false)
    const declined = await fetchEmbeddingsBatch(["cloud-text"], {
      ...cfg,
      endpoint: "https://api.openai.com/v1",
    })
    expect(declined).toEqual([undefined])
    unreg()
  })
})

describe("Batch 3: pinyin-matcher & bm25-ranking edge branches", () => {
  it("covers pinyin exact, prefix, substring, native pinyin, initials start/mid, fullPinyin, blank target & alias", () => {
    const items = [
      { id: "blank", label: "   " },
      { id: "1", label: "章节大纲", aliases: ["大纲总览"], keywords: ["outline"] },
      { id: "2", label: "人物设定", aliases: ["角色档案"] },
      { id: "3", label: "暗影星辰剑诀" },
      { id: "4", label: "A星辰B" },
    ]
    // 空查询返回全量
    expect(filterByPinyin(items, "", 10)).toHaveLength(5)
    // 精确、前缀、子串、别名、全拼与首字母匹配
    expect(filterByPinyin(items, "章节大纲")[0]?.matchSource).toBe("exact")
    expect(filterByPinyin(items, "章节")[0]?.matchSource).toBe("prefix")
    expect(filterByPinyin(items, "星辰")[0]?.matchSource).toBe("substring")
    expect(filterByPinyin(items, "outline")[0]?.matchSource).toBe("alias")
    expect(filterByPinyin(items, "zj")[0]?.item.id).toBe("1")
    // 命中 initials 非开头子串 / fullPinyin 子串分支
    expect(filterByPinyin(items, "yxc").some((r) => r.item.id === "3")).toBe(true)
    expect(filterByPinyin(items, "ingchen").some((r) => r.item.id === "3")).toBe(true)
    expect(filterByPinyin(items, "axcb").some((r) => r.item.id === "4")).toBe(true)
  })

  it("covers rankScopedCanonDocsWithPrf empty/no-hit/hapax/idf tie-break & includeZeroScoreSameChapter", () => {
    const docs = [
      { id: "d1", text: "北境雪原 寒霜剑诀 青莲剑宗", scope: "chapter", chapterNumber: 3 },
      { id: "d2", text: "青莲剑宗 寒霜剑诀 苍穹古殿", scope: "chapter", chapterNumber: 3 },
      { id: "d3", text: "苍穹古殿 玄天宝库 灵石矿脉", scope: "chapter", chapterNumber: 5 },
      { id: "d4", text: "完全无关文本内容", scope: "chapter", chapterNumber: 3 },
    ]
    expect(rankScopedCanonDocsWithPrf("", docs)).toHaveLength(4)
    expect(rankScopedCanonDocsWithPrf("不存在词汇xyz", docs)).toHaveLength(4)

    const ranked = rankScopedCanonDocsWithPrf("北境雪原", docs, {
      includeZeroScoreSameChapter: true,
    })
    expect(ranked[0]?.id).toBe("d1")
    expect(ranked.some((r) => r.id === "d4")).toBe(true)
  })
})
