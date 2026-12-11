// @vitest-environment jsdom
// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { ReactNode } from "react"
import zhLocale from "@/i18n/zh.json"
import {
  BOOK_OPTIMIZATION_SCHEMA,
  createBookOptimizationPresetPolicy,
  type BookOptimizationDraftArtifact,
  type BookOptimizationPreflightReport,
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
    project: { id: "p1", name: "测试长篇", path: "/book" } as { id: string; name: string; path: string } | null,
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
  loadBookOptimizationState: vi.fn(async (): Promise<BookOptimizationState | null> => null),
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

vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({ open, children }: { open: boolean; children: ReactNode }) =>
    open ? <div data-testid="mock-diff-dialog">{children}</div> : null,
  DialogContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: ReactNode }) => <h3>{children}</h3>,
  DialogDescription: ({ children }: { children: ReactNode }) => <p>{children}</p>,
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

import { BookOptimizationPanel } from "./book-optimization-panel"
import { useBookOptimization, type UseBookOptimizationResult } from "./use-book-optimization"

describe("BookOptimizationPanel", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.storeState.project = { id: "p1", name: "测试长篇", path: "/book" }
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

  it("支持双模式预设切换、承接旧书导入快捷预设并展示 Stage 1 零 LLM 初筛与缺失快照提示", async () => {
    mocks.storeState.pendingBookOptimizationPreset = "legacy_polish"
    // 即使磁盘上已有旧的 serial_threshold_repair 历史批次，快捷入口注入的 legacy_polish 也不得被覆盖
    mocks.loadBookOptimizationState.mockResolvedValue({
      schemaVersion: BOOK_OPTIMIZATION_SCHEMA,
      batchId: "old-serial-batch",
      phase: "completed",
      policy: createBookOptimizationPresetPolicy("serial_threshold_repair"),
      queue: [1],
      perChapter: {
        1: { status: "passed", attempts: 1, retriesUsed: 0 },
      },
      startedAt: "2026-12-09T00:00:00.000Z",
      updatedAt: "2026-12-09T00:01:00.000Z",
    })
    const report: BookOptimizationPreflightReport = {
      projectPath: "/book",
      generatedAt: "2026-12-10T00:00:00.000Z",
      totalChapters: 3,
      flaggedChapters: 2,
      missingSnapshotChapters: [2, 3],
      openKbErrorCount: 1,
      openKbWarnCount: 0,
      longformHealthWarnings: ["高危伏笔未回收 1 项"],
      items: [
        {
          chapterNumber: 1,
          filePath: "/book/wiki/chapters/001.md",
          title: "初遇",
          wordCount: 2200,
          hasSnapshot: true,
          bookRulesErrors: 0,
          bookRulesWarnings: 0,
          slopPenalty: 1.0,
          slopPer1k: 0.4,
          slopHitCount: 0,
          flagged: false,
          reasons: [],
        },
        {
          chapterNumber: 2,
          filePath: "/book/wiki/chapters/002.md",
          title: "夜战",
          wordCount: 2400,
          hasSnapshot: false,
          bookRulesErrors: 1,
          bookRulesWarnings: 0,
          slopPenalty: 5.2,
          slopPer1k: 3.1,
          slopHitCount: 6,
          flagged: true,
          reasons: ["书籍硬规则违规 1 项", "缺少记忆快照（建议先提取基线）"],
        },
      ],
    }
    mocks.runBookOptimizationPreflight.mockResolvedValue(report)

    render(<BookOptimizationPanel />)

    await waitFor(() => {
      expect(mocks.storeState.consumePendingBookOptimizationPreset).toHaveBeenCalledTimes(1)
    })
    expect(screen.getByTestId("book-opt-preset-legacy").getAttribute("aria-checked")).toBe("true")

    fireEvent.click(screen.getByTestId("book-opt-preflight-btn"))
    await waitFor(() => {
      expect(screen.getByTestId("book-opt-preflight-section")).toBeTruthy()
    })
    expect(screen.getByText(/检测到 2 章缺少记忆快照/)).toBeTruthy()
    expect(screen.getByText(/高危伏笔未回收 1 项/)).toBeTruthy()

    // 切换到连载自定义门槛模式
    fireEvent.click(screen.getByTestId("book-opt-preset-serial"))
    expect(screen.getByTestId("book-opt-preset-serial").getAttribute("aria-checked")).toBe("true")
  })

  it("支持草稿审阅 Diff 预览与 Draft-first 二次确认采纳", async () => {
    const policy = createBookOptimizationPresetPolicy("serial_threshold_repair")
    const persistedState: BookOptimizationState = {
      schemaVersion: BOOK_OPTIMIZATION_SCHEMA,
      batchId: "batch-1",
      phase: "completed",
      policy,
      queue: [1],
      perChapter: {
        1: {
          status: "ready",
          attempts: 1,
          retriesUsed: 1,
          before: {
            p0Passed: true,
            p0ErrorCount: 0,
            p1Passed: true,
            p1ErrorCount: 0,
            slopPenalty: 3.8,
            slopPer1k: 2.0,
            slopHitCount: 3,
            p2Passed: false,
            p2Evaluated: true,
            sixDimMedian: 7.5,
            minDimensionScore: 7.0,
            overallPassed: false,
            failedReasons: ["P2 低于门槛"],
            weakestDimensions: ["pacing"],
          },
          after: {
            p0Passed: true,
            p0ErrorCount: 0,
            p1Passed: true,
            p1ErrorCount: 0,
            slopPenalty: 1.1,
            slopPer1k: 0.6,
            slopHitCount: 1,
            p2Passed: true,
            p2Evaluated: true,
            sixDimMedian: 8.9,
            minDimensionScore: 8.2,
            overallPassed: true,
            failedReasons: [],
            weakestDimensions: [],
          },
        },
      },
      startedAt: "2026-12-10T00:00:00.000Z",
      updatedAt: "2026-12-10T00:01:00.000Z",
    }
    const draft: BookOptimizationDraftArtifact = {
      schemaVersion: BOOK_OPTIMIZATION_SCHEMA,
      batchId: "batch-1",
      chapterNumber: 1,
      sourcePath: "/book/wiki/chapters/001.md",
      title: "初遇",
      originalContent: "# 第一章 初遇\n\n旧正文内容。",
      candidateContent: "优化后的凝练正文内容。",
      before: persistedState.perChapter[1].before!,
      after: persistedState.perChapter[1].after!,
      retriesUsed: 1,
      status: "ready",
      degradedRollbackCount: 0,
      preserveMissing: [],
      repairNotes: ["第 1 轮：已达到全部质量门标准"],
      createdAt: "2026-12-10T00:00:00.000Z",
      updatedAt: "2026-12-10T00:01:00.000Z",
    }

    mocks.loadBookOptimizationState.mockResolvedValue(persistedState)
    mocks.listBookOptimizationDrafts.mockResolvedValue([draft])
    mocks.acceptBookOptimizationDrafts.mockResolvedValue({
      accepted: 1,
      skipped: 0,
      conflicts: [],
      ingestResults: [{ chapterNumber: 1, status: "ok" }],
    })

    render(<BookOptimizationPanel />)

    await waitFor(() => {
      expect(screen.getByTestId("book-opt-draft-list")).toBeTruthy()
    })

    // 打开 Diff 预览
    fireEvent.click(screen.getByText("对照 Diff"))
    expect(screen.getByTestId("mock-diff-dialog")).toBeTruthy()
    expect(screen.getByTestId("mock-diff-dialog").textContent).toContain("优化后的凝练正文内容")

    // 一键采纳达标草稿需要二次确认（防误操作），且符合内联 alertdialog 契约
    fireEvent.click(screen.getByTestId("book-opt-accept-ready-btn"))
    expect(mocks.acceptBookOptimizationDrafts).not.toHaveBeenCalled()
    const confirmBar = screen.getByTestId("book-opt-confirm-bar")
    expect(confirmBar.getAttribute("role")).toBe("alertdialog")
    expect(confirmBar.getAttribute("data-inline-alert")).toBe("true")
    expect(confirmBar.hasAttribute("aria-modal")).toBe(false)
    fireEvent.click(screen.getByTestId("book-opt-confirm-execute"))

    await waitFor(() => {
      expect(mocks.acceptBookOptimizationDrafts).toHaveBeenCalledWith("/book", {
        chapterNumbers: undefined,
        allowManualReview: false,
        ingestAfterAccept: true,
        signal: expect.any(AbortSignal),
      })
    })
  })

  it("单章采纳与驳回不可绕过确认，且支持 Escape 取消", async () => {
    const policy = createBookOptimizationPresetPolicy("serial_threshold_repair")
    const persistedState: BookOptimizationState = {
      schemaVersion: BOOK_OPTIMIZATION_SCHEMA,
      batchId: "batch-single",
      phase: "completed",
      policy,
      queue: [1],
      perChapter: {
        1: { status: "manual_review", attempts: 1, retriesUsed: 2 },
      },
      startedAt: "2026-12-10T00:00:00.000Z",
      updatedAt: "2026-12-10T00:01:00.000Z",
    }
    const draft: BookOptimizationDraftArtifact = {
      schemaVersion: BOOK_OPTIMIZATION_SCHEMA,
      batchId: "batch-single",
      chapterNumber: 1,
      sourcePath: "/book/wiki/chapters/001.md",
      title: "初遇",
      originalContent: "旧文。",
      candidateContent: "新文。",
      before: {
        p0Passed: true, p0ErrorCount: 0, p1Passed: true, p1ErrorCount: 0,
        slopPenalty: 2, slopPer1k: 1, slopHitCount: 1, p2Passed: false, p2Evaluated: true,
        overallPassed: false, failedReasons: ["P2"], weakestDimensions: ["pacing"],
      },
      after: {
        p0Passed: true, p0ErrorCount: 0, p1Passed: true, p1ErrorCount: 0,
        slopPenalty: 1, slopPer1k: 0.5, slopHitCount: 0, p2Passed: false, p2Evaluated: true,
        overallPassed: false, failedReasons: ["P2"], weakestDimensions: ["pacing"],
      },
      retriesUsed: 2,
      status: "manual_review",
      degradedRollbackCount: 0,
      preserveMissing: [],
      repairNotes: [],
      createdAt: "2026-12-10T00:00:00.000Z",
      updatedAt: "2026-12-10T00:01:00.000Z",
    }
    mocks.loadBookOptimizationState.mockResolvedValue(persistedState)
    mocks.listBookOptimizationDrafts.mockResolvedValue([draft])
    mocks.acceptBookOptimizationDrafts.mockResolvedValue({
      accepted: 1, skipped: 0, conflicts: [], ingestResults: [],
    })

    render(<BookOptimizationPanel />)
    await waitFor(() => expect(screen.getByTestId("book-opt-accept-single-1")).toBeTruthy())

    fireEvent.click(screen.getByTestId("book-opt-accept-single-1"))
    expect(mocks.acceptBookOptimizationDrafts).not.toHaveBeenCalled()
    expect(screen.getByTestId("book-opt-confirm-bar").textContent).toContain("待人工审阅")

    fireEvent.keyDown(window, { key: "Escape" })
    expect(screen.queryByTestId("book-opt-confirm-bar")).toBeNull()

    fireEvent.click(screen.getByTestId("book-opt-accept-single-1"))
    fireEvent.click(screen.getByTestId("book-opt-confirm-execute"))
    await waitFor(() => {
      expect(mocks.acceptBookOptimizationDrafts).toHaveBeenCalledWith("/book", {
        chapterNumbers: [1],
        allowManualReview: true,
        ingestAfterAccept: true,
        signal: expect.any(AbortSignal),
      })
    })
  })

  it("REV-036: 切换项目时立即中止旧批次、丢弃迟到进度与结果，并保持动作回调引用稳定", async () => {
    let capturedSignal: AbortSignal | undefined
    let capturedOnProgress: ((p: { done: number; total: number; current?: { chapterNumber: number; message: string } }) => void) | undefined
    let resolveRun!: (value: unknown) => void
    mocks.runBookOptimization.mockImplementationOnce(
      (_pp: string, opts: { signal?: AbortSignal; onProgress?: typeof capturedOnProgress }) => {
        capturedSignal = opts.signal
        capturedOnProgress = opts.onProgress
        return new Promise((resolve) => {
          resolveRun = resolve
        })
      },
    )

    const snapshots: UseBookOptimizationResult[] = []
    function HookProbe() {
      const model = useBookOptimization()
      snapshots.push(model)
      return (
        <div>
          <span data-testid="probe-busy">{model.busyAction ?? "idle"}</span>
          <span data-testid="probe-status">{model.statusMessage}</span>
          <span data-testid="probe-progress">{model.progress?.done ?? -1}</span>
          <button type="button" data-testid="probe-start" onClick={() => void model.handleStartBatch(true)}>
            start
          </button>
        </div>
      )
    }

    const { rerender } = render(<HookProbe />)
    await waitFor(() => expect(mocks.loadBookOptimizationState).toHaveBeenCalledWith("/book"))
    const initial = snapshots[snapshots.length - 1]!

    fireEvent.click(screen.getByTestId("probe-start"))
    await waitFor(() => expect(screen.getByTestId("probe-busy").textContent).toBe("run"))
    expect(capturedSignal?.aborted).toBe(false)

    // 进度跳动期间动作回调保持引用稳定
    capturedOnProgress?.({ done: 1, total: 3, current: { chapterNumber: 1, message: "处理中" } })
    await waitFor(() => expect(screen.getByTestId("probe-progress").textContent).toBe("1"))
    const duringProgress = snapshots[snapshots.length - 1]!
    expect(duringProgress.handlePreflight).toBe(initial.handlePreflight)
    expect(duringProgress.handleStartBatch).toBe(initial.handleStartBatch)
    expect(duringProgress.handleAbortBatch).toBe(initial.handleAbortBatch)
    expect(duringProgress.handleAcceptChapters).toBe(initial.handleAcceptChapters)
    expect(duringProgress.handleRejectChapter).toBe(initial.handleRejectChapter)
    expect(duringProgress.handleDiscardBatch).toBe(initial.handleDiscardBatch)

    // 切换项目 -> 立即中止旧批次并清理状态
    mocks.storeState.project = { id: "p2", name: "新书", path: "/book-b" }
    rerender(<HookProbe />)
    await waitFor(() => expect(mocks.loadBookOptimizationState).toHaveBeenCalledWith("/book-b"))
    expect(capturedSignal?.aborted).toBe(true)
    expect(screen.getByTestId("probe-busy").textContent).toBe("idle")
    expect(screen.getByTestId("probe-progress").textContent).toBe("-1")

    // 旧项目迟到的 onProgress 与 Promise resolve 不得污染新项目 UI 状态
    capturedOnProgress?.({ done: 2, total: 3, current: { chapterNumber: 2, message: "旧书迟到进度" } })
    resolveRun({
      batchId: "old-batch",
      phase: "completed",
      passed: 2,
      ready: 1,
      manualReview: 0,
      failed: [],
      skippedByBudget: 0,
      aborted: false,
      durationMs: 100,
    })
    await Promise.resolve()
    await Promise.resolve()

    expect(screen.getByTestId("probe-progress").textContent).toBe("-1")
    expect(screen.getByTestId("probe-status").textContent).toBe("")
  })

  it("REV2-030: 阶段切换 tablist 具备配对 tabpanel、roving tabIndex 与键盘导航", async () => {
    render(<BookOptimizationPanel />)
    await waitFor(() => expect(screen.getByTestId("book-opt-stage-pills")).toBeTruthy())

    const tablist = screen.getByRole("tablist")
    expect(tablist.getAttribute("aria-label")).toBeTruthy()
    expect(tablist.getAttribute("aria-orientation")).toBe("horizontal")

    const allTab = screen.getByTestId("book-opt-stage-all")
    const policyTab = screen.getByTestId("book-opt-stage-policy")
    const conflictsTab = screen.getByTestId("book-opt-stage-conflicts")
    const panel = screen.getByRole("tabpanel")

    expect(allTab.getAttribute("aria-selected")).toBe("true")
    expect(allTab.getAttribute("tabindex")).toBe("0")
    expect(allTab.getAttribute("aria-controls")).toBe(panel.id)
    expect(panel.getAttribute("aria-labelledby")).toBe(allTab.id)
    expect(policyTab.getAttribute("tabindex")).toBe("-1")
    expect(policyTab.hasAttribute("aria-controls")).toBe(false)

    // ArrowRight -> policy
    fireEvent.keyDown(allTab, { key: "ArrowRight" })
    expect(document.activeElement).toBe(policyTab)
    expect(policyTab.getAttribute("aria-selected")).toBe("true")
    const policyPanel = screen.getByRole("tabpanel")
    expect(policyTab.getAttribute("aria-controls")).toBe(policyPanel.id)
    expect(policyPanel.getAttribute("aria-labelledby")).toBe(policyTab.id)

    // End -> conflicts
    fireEvent.keyDown(policyTab, { key: "End" })
    expect(document.activeElement).toBe(conflictsTab)
    expect(conflictsTab.getAttribute("aria-selected")).toBe("true")

    // Home -> all
    fireEvent.keyDown(conflictsTab, { key: "Home" })
    expect(document.activeElement).toBe(allTab)
    expect(allTab.getAttribute("aria-selected")).toBe("true")

    // ArrowLeft 环绕 -> conflicts
    fireEvent.keyDown(allTab, { key: "ArrowLeft" })
    expect(document.activeElement).toBe(conflictsTab)
    expect(conflictsTab.getAttribute("aria-selected")).toBe("true")
  })

  it("REV2-052: 当前筛选页签下列表行数为 0 时，从质量图表打开 Diff 触发的确认条仍可达并可执行采纳", async () => {
    const policy = createBookOptimizationPresetPolicy("serial_threshold_repair")
    const persistedState: BookOptimizationState = {
      schemaVersion: BOOK_OPTIMIZATION_SCHEMA,
      batchId: "batch-zero-rows",
      phase: "completed",
      policy,
      queue: [1],
      perChapter: {
        1: {
          status: "ready",
          attempts: 1,
          retriesUsed: 0,
          before: {
            p0Passed: true, p0ErrorCount: 0, p1Passed: true, p1ErrorCount: 0,
            slopPenalty: 3.5, slopPer1k: 1.8, slopHitCount: 2,
            p2Passed: false, p2Evaluated: true, sixDimMedian: 7.4, minDimensionScore: 7.0,
            overallPassed: false, failedReasons: ["P2"], weakestDimensions: ["pacing"],
          },
          after: {
            p0Passed: true, p0ErrorCount: 0, p1Passed: true, p1ErrorCount: 0,
            slopPenalty: 0.9, slopPer1k: 0.5, slopHitCount: 0,
            p2Passed: true, p2Evaluated: true, sixDimMedian: 9.1, minDimensionScore: 8.6,
            overallPassed: true, failedReasons: [], weakestDimensions: [],
          },
        },
      },
      startedAt: "2026-12-10T00:00:00.000Z",
      updatedAt: "2026-12-10T00:01:00.000Z",
    }
    const draft: BookOptimizationDraftArtifact = {
      schemaVersion: BOOK_OPTIMIZATION_SCHEMA,
      batchId: "batch-zero-rows",
      chapterNumber: 1,
      sourcePath: "/book/wiki/chapters/001.md",
      title: "初遇",
      originalContent: "# 第一章 初遇\n\n旧文。",
      candidateContent: "新文。",
      before: persistedState.perChapter[1].before!,
      after: persistedState.perChapter[1].after!,
      retriesUsed: 0,
      status: "ready",
      degradedRollbackCount: 0,
      preserveMissing: [],
      repairNotes: [],
      createdAt: "2026-12-10T00:00:00.000Z",
      updatedAt: "2026-12-10T00:01:00.000Z",
    }

    mocks.loadBookOptimizationState.mockResolvedValue(persistedState)
    mocks.listBookOptimizationDrafts.mockResolvedValue([draft])
    mocks.acceptBookOptimizationDrafts.mockResolvedValue({
      accepted: 1, skipped: 0, conflicts: [], ingestResults: [{ chapterNumber: 1, status: "ok" }],
    })

    render(<BookOptimizationPanel />)
    await waitFor(() => expect(screen.getByTestId("book-quality-chapter-chip-1")).toBeTruthy())

    // 切到「冲突」页签（0 条匹配行 -> book-opt-draft-list 列表区块不渲染）
    fireEvent.click(screen.getByTestId("book-opt-stage-conflicts"))
    expect(screen.queryByTestId("book-opt-draft-list")).toBeNull()

    // 从质量图表打开第 1 章 Diff 对照弹窗并点击采纳
    fireEvent.click(screen.getByTestId("book-quality-chapter-chip-1"))
    expect(screen.getByTestId("mock-diff-dialog")).toBeTruthy()
    fireEvent.click(screen.getByTestId("book-opt-diff-accept"))

    // 即使列表行数为 0，BookOptimizationConfirmBar 必须渲染且可点击执行
    const confirmBar = screen.getByTestId("book-opt-confirm-bar")
    expect(confirmBar.getAttribute("role")).toBe("alertdialog")
    fireEvent.click(screen.getByTestId("book-opt-confirm-execute"))

    await waitFor(() => {
      expect(mocks.acceptBookOptimizationDrafts).toHaveBeenCalledWith("/book", {
        chapterNumbers: [1],
        allowManualReview: false,
        ingestAfterAccept: true,
        signal: expect.any(AbortSignal),
      })
    })
  })
})
