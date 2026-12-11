// @vitest-environment jsdom
// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, render, waitFor } from "@testing-library/react"
import zhLocale from "@/i18n/zh.json"
import {
  BOOK_OPTIMIZATION_SCHEMA,
  createBookOptimizationPresetPolicy,
  type BookOptimizationDraftArtifact,
  type BookOptimizationGateSnapshot,
  type BookOptimizationState,
} from "@/lib/novel/book-optimization"

function lookupLocale(locale: unknown, key: string): string | undefined {
  let cur: unknown = locale
  for (const part of key.split(".")) {
    if (cur == null || typeof cur !== "object") return undefined
    cur = (cur as Record<string, unknown>)[part]
  }
  return typeof cur === "string" ? cur : undefined
}

const mocks = vi.hoisted(() => ({
  storeState: {
    project: { id: "p1", name: "测试长篇", path: "/book-a" } as { id: string; name: string; path: string } | null,
    llmConfig: {
      provider: "openai" as const,
      apiKey: "k",
      model: "m",
      ollamaUrl: "",
      customEndpoint: "https://example.invalid",
      maxContextSize: 128000,
    },
    novelConfig: { genre: "玄幻" },
    pendingBookOptimizationPreset: null as "legacy_polish" | "serial_threshold_repair" | null,
    consumePendingBookOptimizationPreset: vi.fn(),
  },
  loadBookOptimizationState: vi.fn(
    async (_projectPath: string): Promise<BookOptimizationState | null> => null,
  ),
  listBookOptimizationDrafts: vi.fn(async (): Promise<BookOptimizationDraftArtifact[]> => []),
  runBookOptimizationPreflight: vi.fn(),
  runBookOptimization: vi.fn(),
  acceptBookOptimizationDrafts: vi.fn(),
  rejectBookOptimizationDraft: vi.fn(),
  discardBookOptimizationBatch: vi.fn(),
}))

const translateZh = (key: string, opts?: Record<string, unknown>) => {
  const tpl = lookupLocale(zhLocale, key) ?? key
  if (!opts) return tpl
  return tpl.replace(/\{\{(\w+)\}\}/g, (_m, k) => String(opts[k] ?? ""))
}

vi.mock("react-i18next", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-i18next")>()
  return {
    ...actual,
    useTranslation: () => ({ t: translateZh }),
  }
})

vi.mock("@/stores/wiki-store", () => ({
  useWikiStore: (selector: (s: typeof mocks.storeState) => unknown) => selector(mocks.storeState),
}))

vi.mock("@/lib/novel/book-optimization", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/book-optimization")>()
  return {
    ...actual,
    loadBookOptimizationState: mocks.loadBookOptimizationState,
    listBookOptimizationDrafts: mocks.listBookOptimizationDrafts,
    runBookOptimizationPreflight: mocks.runBookOptimizationPreflight,
    runBookOptimization: mocks.runBookOptimization,
    acceptBookOptimizationDrafts: mocks.acceptBookOptimizationDrafts,
    rejectBookOptimizationDraft: mocks.rejectBookOptimizationDraft,
    discardBookOptimizationBatch: mocks.discardBookOptimizationBatch,
  }
})

import { useBookOptimization, type UseBookOptimizationResult } from "./use-book-optimization"

function makeSnapshot(overallPassed = true): BookOptimizationGateSnapshot {
  return {
    p0Passed: true,
    p0ErrorCount: 0,
    p1Passed: true,
    p1ErrorCount: 0,
    slopPenalty: 1.0,
    slopPer1k: 0.5,
    slopHitCount: 0,
    p2Passed: overallPassed,
    p2Evaluated: true,
    sixDimMedian: overallPassed ? 8.8 : 7.1,
    minDimensionScore: overallPassed ? 8.2 : 6.8,
    overallPassed,
    failedReasons: overallPassed ? [] : ["P2 低于门槛"],
    weakestDimensions: overallPassed ? [] : ["pacing"],
  }
}

function makeDraft(batchId: string, chapterNumber: number): BookOptimizationDraftArtifact {
  return {
    schemaVersion: BOOK_OPTIMIZATION_SCHEMA,
    batchId,
    chapterNumber,
    sourcePath: `/book-a/wiki/chapters/${String(chapterNumber).padStart(3, "0")}.md`,
    title: `第${chapterNumber}章`,
    originalContent: `旧正文 ${chapterNumber}`,
    candidateContent: `新正文 ${chapterNumber}`,
    before: makeSnapshot(false),
    after: makeSnapshot(true),
    retriesUsed: 1,
    status: "ready",
    degradedRollbackCount: 0,
    preserveMissing: [],
    repairNotes: [],
    createdAt: "2026-12-10T00:00:00.000Z",
    updatedAt: "2026-12-10T00:01:00.000Z",
  }
}

function makeState(
  batchId: string,
  overrides: Partial<BookOptimizationState> = {},
): BookOptimizationState {
  return {
    schemaVersion: BOOK_OPTIMIZATION_SCHEMA,
    batchId,
    phase: "completed",
    policy: createBookOptimizationPresetPolicy("serial_threshold_repair"),
    queue: [1, 2],
    perChapter: {
      1: { status: "ready", attempts: 1, retriesUsed: 1 },
      2: { status: "ready", attempts: 1, retriesUsed: 1 },
    },
    startedAt: "2026-12-10T00:00:00.000Z",
    updatedAt: "2026-12-10T00:01:00.000Z",
    ...overrides,
  }
}

function renderUseBookOptimization() {
  const latest: { current: UseBookOptimizationResult | null } = { current: null }
  function Probe() {
    latest.current = useBookOptimization()
    return null
  }
  const rendered = render(<Probe />)
  return {
    latest,
    rerender: () => rendered.rerender(<Probe />),
    unmount: () => rendered.unmount(),
  }
}

describe("useBookOptimization regression tests (REV2-010..REV2-013)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.storeState.project = { id: "p1", name: "测试长篇", path: "/book-a" }
    mocks.storeState.pendingBookOptimizationPreset = null
    mocks.storeState.consumePendingBookOptimizationPreset.mockImplementation(() => {
      mocks.storeState.pendingBookOptimizationPreset = null
    })
    mocks.loadBookOptimizationState.mockResolvedValue(null)
    mocks.listBookOptimizationDrafts.mockResolvedValue([])
  })

  afterEach(() => {
    cleanup()
  })

  describe("REV2-010: handleAcceptChapters AbortSignal, error surfacing & catch refresh", () => {
    it("卸载时立即中止 acceptBookOptimizationDrafts 的 AbortSignal 并忽略迟到结果", async () => {
      let capturedSignal: AbortSignal | undefined
      let resolveAccept!: (value: unknown) => void
      mocks.acceptBookOptimizationDrafts.mockImplementationOnce(
        (_pp: string, opts: { signal?: AbortSignal }) => {
          capturedSignal = opts.signal
          return new Promise((resolve) => {
            resolveAccept = resolve
          })
        },
      )

      const { latest, unmount } = renderUseBookOptimization()
      await waitFor(() => expect(mocks.loadBookOptimizationState).toHaveBeenCalledTimes(1))

      let acceptPromise!: Promise<void>
      act(() => {
        acceptPromise = latest.current!.handleAcceptChapters([1], false)
      })
      expect(capturedSignal).toBeInstanceOf(AbortSignal)
      expect(capturedSignal?.aborted).toBe(false)
      expect(latest.current?.busyAction).toBe("accept")

      unmount()
      expect(capturedSignal?.aborted).toBe(true)

      const loadsBeforeResolve = mocks.loadBookOptimizationState.mock.calls.length
      resolveAccept({ accepted: 1, skipped: 0, conflicts: [], ingestResults: [], errors: [] })
      await acceptPromise
      expect(mocks.loadBookOptimizationState).toHaveBeenCalledTimes(loadsBeforeResolve)
    })

    it("切换项目时立即中止旧 accept AbortSignal，且旧项目迟到异常不得污染新项目或触发旧刷新", async () => {
      let capturedSignal: AbortSignal | undefined
      let rejectAccept!: (err: Error) => void
      mocks.acceptBookOptimizationDrafts.mockImplementationOnce(
        (_pp: string, opts: { signal?: AbortSignal }) => {
          capturedSignal = opts.signal
          return new Promise((_resolve, reject) => {
            rejectAccept = reject
          })
        },
      )

      const { latest, rerender } = renderUseBookOptimization()
      await waitFor(() => expect(mocks.loadBookOptimizationState).toHaveBeenCalledWith("/book-a"))

      let acceptPromise!: Promise<void>
      act(() => {
        acceptPromise = latest.current!.handleAcceptChapters([1, 2], false)
      })
      expect(capturedSignal?.aborted).toBe(false)
      expect(latest.current?.busyAction).toBe("accept")

      // 切换项目
      mocks.storeState.project = { id: "p2", name: "新书", path: "/book-b" }
      rerender()
      await waitFor(() => expect(mocks.loadBookOptimizationState).toHaveBeenCalledWith("/book-b"))
      expect(capturedSignal?.aborted).toBe(true)
      expect(latest.current?.busyAction).toBeNull()

      const loadsAfterSwitch = mocks.loadBookOptimizationState.mock.calls.length
      rejectAccept(new Error("old project disk full"))
      await acceptPromise

      expect(latest.current?.errorMessage).toBe("")
      expect(latest.current?.busyAction).toBeNull()
      expect(mocks.loadBookOptimizationState).toHaveBeenCalledTimes(loadsAfterSwitch)
    })

    it("将 acceptBookOptimizationDrafts 返回的 result.errors 显式呈现到 errorMessage", async () => {
      mocks.loadBookOptimizationState.mockResolvedValue(makeState("batch-ok"))
      mocks.listBookOptimizationDrafts.mockResolvedValue([makeDraft("batch-ok", 1)])
      mocks.acceptBookOptimizationDrafts.mockResolvedValueOnce({
        accepted: 1,
        skipped: 0,
        conflicts: [],
        ingestResults: [{ chapterNumber: 1, status: "ok" }],
        errors: [
          { chapterNumber: 2, reason: "draft_batch_mismatch", error: "草稿批次不匹配" },
          { chapterNumber: 3, reason: "draft_corrupt", error: "JSON 解析失败" },
        ],
      })

      const { latest } = renderUseBookOptimization()
      await waitFor(() => expect(latest.current?.state?.batchId).toBe("batch-ok"))

      await act(async () => {
        await latest.current!.handleAcceptChapters([1, 2, 3], false)
      })

      expect(latest.current?.statusMessage).toContain("已写回 1 章")
      expect(latest.current?.errorMessage).toContain("#2 (draft_batch_mismatch): 草稿批次不匹配")
      expect(latest.current?.errorMessage).toContain("#3 (draft_corrupt): JSON 解析失败")
      expect(latest.current?.busyAction).toBeNull()
    })

    it("acceptBookOptimizationDrafts 中途抛出异常（部分写入）时在 catch 中刷新持久化状态并展示错误", async () => {
      const initialState = makeState("batch-partial")
      const afterPartialState = makeState("batch-partial", {
        perChapter: {
          1: { status: "accepted", attempts: 1, retriesUsed: 1 },
          2: { status: "ready", attempts: 1, retriesUsed: 1 },
        },
      })
      mocks.loadBookOptimizationState
        .mockResolvedValueOnce(initialState)
        .mockResolvedValueOnce(afterPartialState)
      mocks.listBookOptimizationDrafts
        .mockResolvedValueOnce([makeDraft("batch-partial", 1), makeDraft("batch-partial", 2)])
        .mockResolvedValueOnce([makeDraft("batch-partial", 2)])
      mocks.acceptBookOptimizationDrafts.mockRejectedValueOnce(new Error("disk full on chapter 2"))

      const { latest } = renderUseBookOptimization()
      await waitFor(() => expect(latest.current?.readyCount).toBe(2))

      await act(async () => {
        await latest.current!.handleAcceptChapters([1, 2], false)
      })

      expect(mocks.loadBookOptimizationState).toHaveBeenCalledTimes(2)
      expect(latest.current?.errorMessage).toBe("disk full on chapter 2")
      expect(latest.current?.statusMessage).toBe("")
      expect(latest.current?.state?.perChapter[1]?.status).toBe("accepted")
      expect(latest.current?.readyCount).toBe(1)
      expect(latest.current?.busyAction).toBeNull()
    })
  })

  describe("REV2-011: handleRejectChapter 并发互斥锁（busyActionRef + busyAction='reject'）与异常刷新", () => {
    it("同一 tick 并发触发 reject/accept/discard/preflight 时严格互斥且不跳过 UI 刷新", async () => {
      let resolveReject!: (val: boolean) => void
      mocks.rejectBookOptimizationDraft.mockImplementationOnce(
        () => new Promise<boolean>((resolve) => {
          resolveReject = resolve
        }),
      )
      const initialState = makeState("batch-rej")
      const afterRejectState = makeState("batch-rej", {
        perChapter: {
          1: { status: "rejected", attempts: 1, retriesUsed: 1 },
          2: { status: "ready", attempts: 1, retriesUsed: 1 },
        },
      })
      mocks.loadBookOptimizationState
        .mockResolvedValueOnce(initialState)
        .mockResolvedValueOnce(afterRejectState)
      mocks.listBookOptimizationDrafts.mockResolvedValue([makeDraft("batch-rej", 1), makeDraft("batch-rej", 2)])

      const { latest } = renderUseBookOptimization()
      await waitFor(() => expect(latest.current?.readyCount).toBe(2))

      let p1!: Promise<void>
      let p2!: Promise<void>
      let p3!: Promise<void>
      let p4!: Promise<void>
      let p5!: Promise<void>
      act(() => {
        // 同一同步 tick 内连续调用多个动作，busyActionRef 必须立即挡住并发竞态
        p1 = latest.current!.handleRejectChapter(1)
        p2 = latest.current!.handleRejectChapter(2)
        p3 = latest.current!.handleAcceptChapters([2], false)
        p4 = latest.current!.handleDiscardBatch()
        p5 = latest.current!.handlePreflight()
      })

      expect(latest.current?.busyAction).toBe("reject")
      expect(mocks.rejectBookOptimizationDraft).toHaveBeenCalledTimes(1)
      expect(mocks.rejectBookOptimizationDraft).toHaveBeenCalledWith("/book-a", 1)
      expect(mocks.acceptBookOptimizationDrafts).not.toHaveBeenCalled()
      expect(mocks.discardBookOptimizationBatch).not.toHaveBeenCalled()
      expect(mocks.runBookOptimizationPreflight).not.toHaveBeenCalled()

      await act(async () => {
        resolveReject(true)
        await Promise.all([p1, p2, p3, p4, p5])
      })

      expect(mocks.loadBookOptimizationState).toHaveBeenCalledTimes(2)
      expect(latest.current?.state?.perChapter[1]?.status).toBe("rejected")
      expect(latest.current?.busyAction).toBeNull()
      expect(latest.current?.statusMessage).toContain("第 1 章")
    })

    it("rejectBookOptimizationDraft 抛错时仍刷新持久化状态并释放 busyAction", async () => {
      const initialState = makeState("batch-rej-err")
      mocks.loadBookOptimizationState
        .mockResolvedValueOnce(initialState)
        .mockResolvedValueOnce(initialState)
      mocks.listBookOptimizationDrafts.mockResolvedValue([makeDraft("batch-rej-err", 1)])
      mocks.rejectBookOptimizationDraft.mockRejectedValueOnce(new Error("lock timeout"))

      const { latest } = renderUseBookOptimization()
      await waitFor(() => expect(latest.current?.state?.batchId).toBe("batch-rej-err"))

      await act(async () => {
        await latest.current!.handleRejectChapter(1)
      })

      expect(mocks.loadBookOptimizationState).toHaveBeenCalledTimes(2)
      expect(latest.current?.errorMessage).toBe("lock timeout")
      expect(latest.current?.busyAction).toBeNull()
    })
  })

  describe("REV2-012: refreshPersisted 按 loadedState.batchId 过滤草稿", () => {
    it("向 listBookOptimizationDrafts 透传 loadedState.batchId 并过滤异批次残留草稿", async () => {
      mocks.loadBookOptimizationState.mockResolvedValue(makeState("batch-new"))
      // 模拟底层返回包含旧批次草稿的场景，hook 端也应防御性按 batchId 过滤
      mocks.listBookOptimizationDrafts.mockResolvedValue([
        makeDraft("batch-old", 1),
        makeDraft("batch-new", 2),
      ])

      const { latest } = renderUseBookOptimization()
      await waitFor(() => expect(latest.current?.state?.batchId).toBe("batch-new"))

      expect(mocks.listBookOptimizationDrafts).toHaveBeenCalledWith("/book-a", "batch-new")
      expect(latest.current?.drafts.map((d) => `${d.batchId}#${d.chapterNumber}`)).toEqual(["batch-new#2"])
    })

    it("当持久化状态为 null 或 idle 时不拉取历史草稿并置空 drafts", async () => {
      mocks.loadBookOptimizationState.mockResolvedValueOnce(null)
      const { latest } = renderUseBookOptimization()
      await waitFor(() => expect(mocks.loadBookOptimizationState).toHaveBeenCalledTimes(1))
      expect(mocks.listBookOptimizationDrafts).not.toHaveBeenCalled()
      expect(latest.current?.drafts).toEqual([])

      mocks.loadBookOptimizationState.mockResolvedValueOnce(
        makeState("discarded-batch", { phase: "idle", queue: [], perChapter: {} }),
      )
      await act(async () => {
        await latest.current!.refreshPersisted()
      })
      expect(mocks.listBookOptimizationDrafts).not.toHaveBeenCalled()
      expect(latest.current?.drafts).toEqual([])
    })
  })

  describe("REV2-013: updatePolicy 设置 suppressPolicyRestoreRef 防止被 refreshPersisted 覆盖", () => {
    it("初始水合完成前用户修改策略，后续迟到的 refreshPersisted 不得覆盖用户配置", async () => {
      let resolveState!: (value: BookOptimizationState | null) => void
      mocks.loadBookOptimizationState.mockImplementationOnce(
        () => new Promise((resolve) => {
          resolveState = resolve
        }),
      )

      const { latest } = renderUseBookOptimization()
      act(() => {
        latest.current!.updatePolicy({
          maxChaptersPerRun: 7,
          p2: {
            ...latest.current!.policy.p2,
            targetMedianScore: 9.1,
          },
        })
      })
      expect(latest.current?.policy.maxChaptersPerRun).toBe(7)
      expect(latest.current?.policy.p2.targetMedianScore).toBe(9.1)

      const persisted = makeState("batch-hydrated", {
        policy: createBookOptimizationPresetPolicy("legacy_polish"),
      })
      await act(async () => {
        resolveState(persisted)
        await Promise.resolve()
      })
      await waitFor(() => expect(latest.current?.state?.batchId).toBe("batch-hydrated"))

      expect(latest.current?.policy.maxChaptersPerRun).toBe(7)
      expect(latest.current?.policy.p2.targetMedianScore).toBe(9.1)
      expect(latest.current?.policy.preset).toBe("serial_threshold_repair")
    })

    it("用户编辑后触发 refreshPersisted 不覆盖，切换项目后重置 suppressPolicyRestoreRef 以恢复新项目策略", async () => {
      const stateA = makeState("batch-a", {
        policy: {
          ...createBookOptimizationPresetPolicy("serial_threshold_repair"),
          maxChaptersPerRun: 15,
        },
      })
      const stateB = makeState("batch-b", {
        policy: {
          ...createBookOptimizationPresetPolicy("legacy_polish"),
          maxChaptersPerRun: 9,
        },
      })
      mocks.loadBookOptimizationState.mockImplementation(async (pp: string) =>
        pp === "/book-a" ? stateA : stateB,
      )

      const { latest, rerender } = renderUseBookOptimization()
      await waitFor(() => expect(latest.current?.policy.maxChaptersPerRun).toBe(15))

      // 在项目 A 中手动编辑策略
      act(() => {
        latest.current!.updatePolicy({ maxChaptersPerRun: 6 })
      })
      expect(latest.current?.policy.maxChaptersPerRun).toBe(6)

      // 并发/再次刷新项目 A 持久化状态不得覆写用户修改
      await act(async () => {
        await latest.current!.refreshPersisted()
      })
      expect(latest.current?.policy.maxChaptersPerRun).toBe(6)

      // 切换到项目 B -> 必须恢复项目 B 持久化策略
      mocks.storeState.project = { id: "p2", name: "新书", path: "/book-b" }
      rerender()
      await waitFor(() => expect(latest.current?.state?.batchId).toBe("batch-b"))
      expect(latest.current?.policy.preset).toBe("legacy_polish")
      expect(latest.current?.policy.maxChaptersPerRun).toBe(9)
    })
  })
})
