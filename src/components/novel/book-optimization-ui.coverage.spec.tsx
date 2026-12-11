// @vitest-environment jsdom
// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { ReactNode } from "react"
import zhLocale from "@/i18n/zh.json"
import {
  BOOK_OPTIMIZATION_SCHEMA,
  createBookOptimizationPresetPolicy,
  type acceptBookOptimizationDrafts,
  type BookOptimizationAcceptResult,
  type BookOptimizationDraftArtifact,
  type BookOptimizationGateSnapshot,
  type BookOptimizationPolicy,
  type BookOptimizationPreflightReport,
  type BookOptimizationProgress,
  type BookOptimizationState,
  type BookOptimizationSummary,
} from "@/lib/novel/book-optimization"

type BookOptimizationAcceptExtended = Awaited<ReturnType<typeof acceptBookOptimizationDrafts>>

function lookupLocale(locale: unknown, key: string): string | undefined {
  let cur: unknown = locale
  for (const part of key.split(".")) {
    if (cur == null || typeof cur !== "object") return undefined
    cur = (cur as Record<string, unknown>)[part]
  }
  return typeof cur === "string" ? cur : undefined
}

const mocks = vi.hoisted(() => ({
  useIdentitySeparator: false,
  warn: vi.fn(),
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
  loadBookOptimizationState: vi.fn<(projectPath: string) => Promise<BookOptimizationState | null>>(
    async () => null,
  ),
  listBookOptimizationDrafts: vi.fn<(projectPath: string, batchId?: string) => Promise<BookOptimizationDraftArtifact[]>>(
    async () => [],
  ),
  runBookOptimizationPreflight: vi.fn<(projectPath: string, policy: BookOptimizationPolicy) => Promise<BookOptimizationPreflightReport>>(),
  runBookOptimization: vi.fn<
    (
      projectPath: string,
      opts: {
        policy: BookOptimizationPolicy
        forceFresh?: boolean
        signal?: AbortSignal
        onProgress?: (next: BookOptimizationProgress) => void
      },
    ) => Promise<BookOptimizationSummary>
  >(),
  acceptBookOptimizationDrafts: vi.fn<
    (
      projectPath: string,
      opts: {
        chapterNumbers?: number[]
        allowManualReview?: boolean
        ingestAfterAccept?: boolean
        signal?: AbortSignal
      },
    ) => Promise<BookOptimizationAcceptExtended>
  >(),
  rejectBookOptimizationDraft: vi.fn<(projectPath: string, chapterNumber: number) => Promise<boolean>>(),
  discardBookOptimizationBatch: vi.fn<(projectPath: string) => Promise<void>>(),
}))

const translateZh = (key: string, opts?: Record<string, unknown>) => {
  if (mocks.useIdentitySeparator && key === "reviewCenter.bookOptimization.listSeparator") {
    return key
  }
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
  useWikiStore: <T,>(selector: (s: typeof mocks.storeState) => T) => selector(mocks.storeState),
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

vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({
    open,
    onOpenChange,
    children,
  }: {
    open: boolean
    onOpenChange?: (next: boolean) => void
    children: ReactNode
  }) =>
    open ? (
      <div data-testid="mock-diff-dialog">
        <button type="button" data-testid="mock-dialog-close" onClick={() => onOpenChange?.(false)}>
          close
        </button>
        <button type="button" data-testid="mock-dialog-keep-open" onClick={() => onOpenChange?.(true)}>
          keep
        </button>
        {children}
      </div>
    ) : null,
  DialogContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: ReactNode }) => <h3>{children}</h3>,
  DialogDescription: ({ children }: { children: ReactNode }) => <p>{children}</p>,
}))

vi.mock("./book-quality-charts", () => ({
  BookQualityCharts: ({ onSelectChapter }: { onSelectChapter?: (chapterNumber: number) => void }) => (
    <div data-testid="mock-quality-charts">
      <button type="button" data-testid="chart-pick-1" onClick={() => onSelectChapter?.(1)}>
        pick-1
      </button>
      <button type="button" data-testid="chart-pick-99" onClick={() => onSelectChapter?.(99)}>
        pick-99
      </button>
    </div>
  ),
}))

vi.mock("@/lib/novel/book-optimization", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/book-optimization")>()
  return {
    ...actual,
    loadBookOptimizationState: (projectPath: string) => mocks.loadBookOptimizationState(projectPath),
    listBookOptimizationDrafts: (projectPath: string, batchId?: string) =>
      mocks.listBookOptimizationDrafts(projectPath, batchId),
    runBookOptimizationPreflight: (projectPath: string, policy: BookOptimizationPolicy) =>
      mocks.runBookOptimizationPreflight(projectPath, policy),
    runBookOptimization: (
      projectPath: string,
      opts: {
        policy: BookOptimizationPolicy
        forceFresh?: boolean
        signal?: AbortSignal
        onProgress?: (next: BookOptimizationProgress) => void
      },
    ) => mocks.runBookOptimization(projectPath, opts),
    acceptBookOptimizationDrafts: (
      projectPath: string,
      opts: {
        chapterNumbers?: number[]
        allowManualReview?: boolean
        ingestAfterAccept?: boolean
        signal?: AbortSignal
      },
    ) => mocks.acceptBookOptimizationDrafts(projectPath, opts),
    rejectBookOptimizationDraft: (projectPath: string, chapterNumber: number) =>
      mocks.rejectBookOptimizationDraft(projectPath, chapterNumber),
    discardBookOptimizationBatch: (projectPath: string) =>
      mocks.discardBookOptimizationBatch(projectPath),
  }
})

import { BookOptimizationPolicyCard } from "./book-optimization-policy-card"
import { BookOptimizationDraftList } from "./book-optimization-draft-list"
import { BookOptimizationPanel } from "./book-optimization-panel"
import { useBookOptimization, type UseBookOptimizationResult } from "./use-book-optimization"

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeProgress(overrides: Partial<BookOptimizationProgress> = {}): BookOptimizationProgress {
  return {
    phase: "running",
    done: 0,
    total: 0,
    passed: 0,
    ready: 0,
    manualReview: 0,
    failed: 0,
    skipped: 0,
    current: null,
    updatedAt: "2026-12-10T00:01:00.000Z",
    ...overrides,
  }
}

function makeSummary(overrides: Partial<BookOptimizationSummary> = {}): BookOptimizationSummary {
  return {
    schemaVersion: BOOK_OPTIMIZATION_SCHEMA,
    batchId: "batch-1",
    phase: "completed",
    total: 0,
    passed: 0,
    ready: 0,
    manualReview: 0,
    failed: [],
    skipped: 0,
    skippedByBudget: 0,
    durationMs: 10,
    startedAt: "2026-12-10T00:00:00.000Z",
    finishedAt: "2026-12-10T00:01:00.000Z",
    ...overrides,
  }
}

function makeSnapshot(overrides: Partial<BookOptimizationGateSnapshot> = {}): BookOptimizationGateSnapshot {
  return {
    p0Passed: true,
    p0ErrorCount: 0,
    p1Passed: true,
    p1ErrorCount: 0,
    slopPenalty: 1.5,
    slopPer1k: 0.7,
    slopHitCount: 1,
    p2Passed: true,
    p2Evaluated: true,
    sixDimMedian: 8.8,
    minDimensionScore: 8.2,
    overallPassed: true,
    failedReasons: [],
    weakestDimensions: [],
    ...overrides,
  }
}

function makeDraft(
  chapterNumber: number,
  overrides: Partial<BookOptimizationDraftArtifact> = {},
): BookOptimizationDraftArtifact {
  return {
    schemaVersion: BOOK_OPTIMIZATION_SCHEMA,
    batchId: "batch-1",
    chapterNumber,
    sourcePath: `/book-a/wiki/chapters/${String(chapterNumber).padStart(3, "0")}.md`,
    title: `第${chapterNumber}章`,
    originalContent: `---\ntitle: 第${chapterNumber}章\n---\n# 第${chapterNumber}章\n\n旧正文 ${chapterNumber}`,
    candidateContent: `新正文 ${chapterNumber}`,
    before: makeSnapshot({ slopPenalty: 3.4, sixDimMedian: 7.4, p2Passed: false, overallPassed: false }),
    after: makeSnapshot({ slopPenalty: 1.1, sixDimMedian: 8.9 }),
    retriesUsed: 1,
    status: "ready",
    degradedRollbackCount: 0,
    preserveMissing: [],
    repairNotes: ["第 1 轮已达标"],
    createdAt: "2026-12-10T00:00:00.000Z",
    updatedAt: "2026-12-10T00:01:00.000Z",
    ...overrides,
  }
}

function makePreflight(overrides: Partial<BookOptimizationPreflightReport> = {}): BookOptimizationPreflightReport {
  return {
    projectPath: "/book-a",
    generatedAt: "2026-12-10T00:00:00.000Z",
    totalChapters: 2,
    flaggedChapters: 1,
    missingSnapshotChapters: [2],
    openKbErrorCount: 1,
    openKbWarnCount: 2,
    longformHealthWarnings: ["伏笔未回收"],
    items: [
      {
        chapterNumber: 1,
        filePath: "/book-a/wiki/chapters/001.md",
        title: "初见",
        wordCount: 2000,
        hasSnapshot: true,
        bookRulesErrors: 0,
        bookRulesWarnings: 0,
        slopPenalty: 0.8,
        slopPer1k: 0.4,
        slopHitCount: 0,
        flagged: false,
        reasons: [],
      },
      {
        chapterNumber: 2,
        filePath: "/book-a/wiki/chapters/002.md",
        title: "风起",
        wordCount: 2500,
        hasSnapshot: false,
        bookRulesErrors: 1,
        bookRulesWarnings: 0,
        slopPenalty: 4.5,
        slopPer1k: 1.8,
        slopHitCount: 4,
        flagged: true,
        reasons: ["硬规则违规", "缺快照"],
      },
    ],
    ...overrides,
  }
}

function makeState(overrides: Partial<BookOptimizationState> = {}): BookOptimizationState {
  return {
    schemaVersion: BOOK_OPTIMIZATION_SCHEMA,
    batchId: "batch-1",
    phase: "completed",
    policy: createBookOptimizationPresetPolicy("serial_threshold_repair"),
    queue: [1, 2, 3, 4, 5, 6],
    perChapter: {
      1: {
        status: "ready",
        attempts: 1,
        retriesUsed: 1,
        before: makeSnapshot({ sixDimMedian: 7.2, slopPenalty: 3.6 }),
        after: makeSnapshot({ sixDimMedian: 8.9, slopPenalty: 1.0 }),
      },
      2: {
        status: "manual_review",
        attempts: 2,
        retriesUsed: 2,
        before: makeSnapshot({ sixDimMedian: 7.0, slopPenalty: 3.0 }),
        after: makeSnapshot({
          p0ErrorCount: 1,
          p0Passed: false,
          slopPenalty: 4.0,
          sixDimMedian: undefined,
          overallPassed: false,
          failedReasons: ["P0 冲突", "P2 不达标"],
        }),
      },
      3: {
        status: "passed",
        attempts: 1,
        retriesUsed: 0,
        before: makeSnapshot({ sixDimMedian: undefined, slopPenalty: 1.0 }),
      },
      4: {
        status: "accepted",
        attempts: 1,
        retriesUsed: 1,
        ingestStatus: "ok",
      },
      5: {
        status: "failed",
        attempts: 1,
        retriesUsed: 0,
        lastError: "模型超时",
      },
      6: {
        status: "pending",
        attempts: 0,
        retriesUsed: 0,
      },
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

describe("BookOptimizationPolicyCard coverage", () => {
  afterEach(() => {
    cleanup()
  })

  it("handles preset radios, keyboard navigation, P0/P1/P2 thresholds, dimension floors, range scope, budget, and extra instructions", () => {
    const onApplyPreset = vi.fn()
    const onUpdatePolicy = vi.fn()
    const basePolicy: BookOptimizationPolicy = {
      ...createBookOptimizationPresetPolicy("legacy_polish"),
      scope: "range",
      startChapter: 2,
      endChapter: 8,
      p0: { requireZeroErrors: true, factLockMode: "consistency_repair" },
      p1: { mode: "warn", maxSlopPenalty: undefined, useDeAiSkill: true },
      p2: {
        enabled: true,
        targetMedianScore: 8.5,
        minDimensionScore: 7.8,
        dimensionFloors: { pacing: 8.0 },
      },
      extraInstruction: undefined,
    }

    const { rerender } = render(
      <BookOptimizationPolicyCard
        policy={basePolicy}
        disabled={false}
        onApplyPreset={onApplyPreset}
        onUpdatePolicy={onUpdatePolicy}
      />,
    )

    // Radio click & keyboard navigation from legacy_polish -> serial_threshold_repair
    const legacyRadio = screen.getByTestId("book-opt-preset-legacy")
    const serialRadio = screen.getByTestId("book-opt-preset-serial")
    fireEvent.click(legacyRadio)
    expect(onApplyPreset).toHaveBeenCalledWith("legacy_polish")
    fireEvent.click(serialRadio)
    expect(onApplyPreset).toHaveBeenCalledWith("serial_threshold_repair")

    onApplyPreset.mockClear()
    fireEvent.keyDown(legacyRadio, { key: "Enter" })
    expect(onApplyPreset).not.toHaveBeenCalled()
    fireEvent.keyDown(legacyRadio, { key: "ArrowRight" })
    expect(onApplyPreset).toHaveBeenCalledWith("serial_threshold_repair")

    // P0 factLockMode select & consistency_repair hint
    expect(screen.getByText(translateZh("reviewCenter.bookOptimization.serialForcedHint"))).toBeTruthy()
    fireEvent.change(screen.getByLabelText(translateZh("reviewCenter.bookOptimization.factLockLabel")), {
      target: { value: "strict" },
    })
    expect(onUpdatePolicy).toHaveBeenCalledWith({
      p0: { requireZeroErrors: true, factLockMode: "strict" },
    })

    // P1 mode & maxSlopPenalty
    fireEvent.change(screen.getByLabelText(translateZh("reviewCenter.bookOptimization.p1ModeLabel")), {
      target: { value: "block" },
    })
    expect(onUpdatePolicy).toHaveBeenCalledWith(
      expect.objectContaining({ p1: expect.objectContaining({ mode: "block" }) }),
    )
    const slopInput = screen.getByLabelText(translateZh("reviewCenter.bookOptimization.maxSlopLabel"))
    fireEvent.change(slopInput, { target: { value: "3.5" } })
    expect(onUpdatePolicy).toHaveBeenCalledWith(
      expect.objectContaining({ p1: expect.objectContaining({ maxSlopPenalty: 3.5 }) }),
    )

    // P2 checkbox, targetMedian, minDimensionScore, and P2DimensionFloorsGrid expand + edit + delete
    const p2Checkbox = screen.getByLabelText(translateZh("reviewCenter.bookOptimization.p2Enable"))
    fireEvent.click(p2Checkbox)
    expect(onUpdatePolicy).toHaveBeenCalledWith(
      expect.objectContaining({ p2: expect.objectContaining({ enabled: false }) }),
    )
    fireEvent.change(screen.getByLabelText(translateZh("reviewCenter.bookOptimization.targetMedian")), {
      target: { value: "9.0" },
    })
    fireEvent.change(screen.getByLabelText(translateZh("reviewCenter.bookOptimization.minDimFloor")), {
      target: { value: "8.1" },
    })

    // Expand dimension floors, edit a floor, then clear it to delete key
    const dimToggle = screen.getByRole("button", {
      name: translateZh("reviewCenter.bookOptimization.dimFloorsToggle"),
    })
    fireEvent.click(dimToggle)
    const pacingInput = screen.getByLabelText(translateZh("reviewCenter.dimension.pacing"))
    fireEvent.change(pacingInput, { target: { value: "8.4" } })
    expect(onUpdatePolicy).toHaveBeenCalledWith(
      expect.objectContaining({
        p2: expect.objectContaining({ dimensionFloors: expect.objectContaining({ pacing: 8.4 }) }),
      }),
    )
    fireEvent.change(pacingInput, { target: { value: "" } })
    expect(onUpdatePolicy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        p2: expect.objectContaining({ dimensionFloors: {} }),
      }),
    )

    // Scope & range start/end chapter inputs (set value + clear to undefined) + budget + retries + failure action
    fireEvent.change(screen.getByLabelText(translateZh("reviewCenter.bookOptimization.scopeLabel")), {
      target: { value: "all" },
    })
    const startInput = screen.getByLabelText(translateZh("reviewCenter.bookOptimization.startChapter"))
    const endInput = screen.getByLabelText(translateZh("reviewCenter.bookOptimization.endChapter"))
    fireEvent.change(startInput, { target: { value: "5" } })
    fireEvent.change(startInput, { target: { value: "" } })
    fireEvent.change(endInput, { target: { value: "12" } })
    fireEvent.change(endInput, { target: { value: "" } })
    fireEvent.change(screen.getByLabelText(translateZh("reviewCenter.bookOptimization.budgetCap")), {
      target: { value: "10" },
    })
    fireEvent.change(screen.getByLabelText(translateZh("reviewCenter.bookOptimization.maxRetries")), {
      target: { value: "3" },
    })
    fireEvent.change(screen.getByLabelText(translateZh("reviewCenter.bookOptimization.onGateFailure")), {
      target: { value: "pause_batch" },
    })

    // Ingest checkbox & extraInstruction text input
    fireEvent.click(screen.getByLabelText(translateZh("reviewCenter.bookOptimization.ingestAfterAccept")))
    const extraInput = screen.getByPlaceholderText(
      translateZh("reviewCenter.bookOptimization.extraInstructionPlaceholder"),
    )
    fireEvent.change(extraInput, { target: { value: "保留伏笔细节" } })
    expect(onUpdatePolicy).toHaveBeenCalledWith({ extraInstruction: "保留伏笔细节" })

    // Rerender with serial_threshold_repair, P1 off, P2 disabled, scope flagged, and disabled keyboard guard
    const serialPolicy: BookOptimizationPolicy = {
      ...createBookOptimizationPresetPolicy("serial_threshold_repair"),
      scope: "flagged",
      p1: { mode: "off", maxSlopPenalty: 2.5, useDeAiSkill: false },
      p2: { enabled: false, targetMedianScore: 8.5, minDimensionScore: 7.5 },
      extraInstruction: "已有提示",
    }
    rerender(
      <BookOptimizationPolicyCard
        policy={serialPolicy}
        disabled={false}
        onApplyPreset={onApplyPreset}
        onUpdatePolicy={onUpdatePolicy}
      />,
    )
    onApplyPreset.mockClear()
    fireEvent.keyDown(screen.getByTestId("book-opt-preset-serial"), { key: "ArrowLeft" })
    expect(onApplyPreset).toHaveBeenCalledWith("legacy_polish")

    // Disabled state blocks keyboard preset toggle
    onApplyPreset.mockClear()
    rerender(
      <BookOptimizationPolicyCard
        policy={serialPolicy}
        disabled={true}
        onApplyPreset={onApplyPreset}
        onUpdatePolicy={onUpdatePolicy}
      />,
    )
    fireEvent.keyDown(screen.getByTestId("book-opt-preset-serial"), { key: "ArrowDown" })
    expect(onApplyPreset).not.toHaveBeenCalled()
  })
})

describe("BookOptimizationDraftList coverage", () => {
  afterEach(() => {
    cleanup()
  })

  it("renders preflight diagnostics, conflict alerts, all chapter status badges, stage filters, confirm bars, and diff dialog actions", () => {
    const onPreviewDraft = vi.fn()
    const onRequestConfirm = vi.fn()
    const onAcceptChapters = vi.fn()
    const onRejectChapter = vi.fn()
    const onDiscardBatch = vi.fn()

    const state = makeState()
    const draft1 = makeDraft(1, { status: "ready" })
    const draft2 = makeDraft(2, {
      status: "manual_review",
      originalContent: "# 只有标题没有正文",
      before: makeSnapshot({ slopPenalty: 2.0, sixDimMedian: undefined }),
      after: makeSnapshot({ p0ErrorCount: 2, p0Passed: false, slopPenalty: 4.2, sixDimMedian: undefined }),
      repairNotes: [],
    })
    const draft4 = makeDraft(4, { status: "ready" })

    const acceptWithConflict: BookOptimizationAcceptResult = {
      accepted: 1,
      skipped: 0,
      conflicts: [{ chapterNumber: 2, reason: "changed" }],
      ingestResults: [],
    }

    const baseProps = {
      preflight: makePreflight(),
      state,
      drafts: [draft1, draft2, draft4],
      lastAcceptResult: acceptWithConflict,
      busy: false,
      readyCount: 1,
      manualReviewCount: 1,
      previewDraft: null as BookOptimizationDraftArtifact | null,
      pendingConfirm: null as ReturnType<typeof useBookOptimization>["pendingConfirm"],
      stageFilter: "all" as const,
      onPreviewDraft,
      onRequestConfirm,
      onAcceptChapters,
      onRejectChapter,
      onDiscardBatch,
    }

    const { rerender } = render(<BookOptimizationDraftList {...baseProps} />)

    expect(screen.getByTestId("book-opt-preflight-section")).toBeTruthy()
    expect(screen.getByRole("alert").textContent).toContain("#2")
    expect(screen.getByText("模型超时")).toBeTruthy()
    expect(screen.getByText(/P0 冲突/)).toBeTruthy()

    // Click View Diff, Accept Single, Reject Single, Accept Ready, Accept With Manual, Discard Batch
    const viewDiffButtons = screen.getAllByRole("button", {
      name: translateZh("reviewCenter.bookOptimization.viewDiff"),
    })
    fireEvent.click(viewDiffButtons[0]!)
    expect(onPreviewDraft).toHaveBeenCalledWith(draft1)

    fireEvent.click(screen.getByTestId("book-opt-accept-single-1"))
    expect(onRequestConfirm).toHaveBeenCalledWith({
      kind: "accept_single",
      chapterNumber: 1,
      allowManualReview: false,
    })

    fireEvent.click(screen.getByTestId("book-opt-reject-single-2"))
    expect(onRequestConfirm).toHaveBeenCalledWith({
      kind: "reject_single",
      chapterNumber: 2,
    })

    fireEvent.click(screen.getByTestId("book-opt-accept-ready-btn"))
    expect(onRequestConfirm).toHaveBeenCalledWith("accept_ready")

    fireEvent.click(
      screen.getByRole("button", {
        name: translateZh("reviewCenter.bookOptimization.acceptWithManual", { count: 2 }),
      }),
    )
    expect(onRequestConfirm).toHaveBeenCalledWith("accept_with_manual")

    fireEvent.click(
      screen.getByRole("button", {
        name: translateZh("reviewCenter.bookOptimization.discardBatch"),
      }),
    )
    expect(onRequestConfirm).toHaveBeenCalledWith("discard")

    // Test stage filters: ready, manual, conflicts
    rerender(<BookOptimizationDraftList {...baseProps} stageFilter="ready" />)
    expect(screen.queryByTestId("book-opt-preflight-section")).toBeNull()
    expect(screen.getByTestId("book-opt-accept-single-1")).toBeTruthy()
    expect(screen.queryByTestId("book-opt-accept-single-2")).toBeNull()

    rerender(<BookOptimizationDraftList {...baseProps} stageFilter="manual" />)
    expect(screen.getByTestId("book-opt-accept-single-2")).toBeTruthy()
    expect(screen.queryByTestId("book-opt-accept-single-1")).toBeNull()

    rerender(<BookOptimizationDraftList {...baseProps} stageFilter="conflicts" />)
    // #2 is in conflictSet and #5 is failed
    expect(screen.getAllByText(/#2/).length).toBeGreaterThanOrEqual(1)
    expect(screen.getByText(/#5/)).toBeTruthy()

    // Test all pendingConfirm variants + cancel button + non-Escape keydown
    rerender(<BookOptimizationDraftList {...baseProps} pendingConfirm="accept_ready" />)
    fireEvent.keyDown(window, { key: "Enter" })
    fireEvent.click(screen.getByTestId("book-opt-confirm-cancel"))
    expect(onRequestConfirm).toHaveBeenCalledWith(null)
    fireEvent.click(screen.getByTestId("book-opt-confirm-execute"))
    expect(onAcceptChapters).toHaveBeenCalledWith(undefined, false)

    rerender(<BookOptimizationDraftList {...baseProps} pendingConfirm="accept_with_manual" />)
    fireEvent.click(screen.getByTestId("book-opt-confirm-execute"))
    expect(onAcceptChapters).toHaveBeenCalledWith(undefined, true)

    rerender(<BookOptimizationDraftList {...baseProps} pendingConfirm="discard" />)
    fireEvent.click(screen.getByTestId("book-opt-confirm-execute"))
    expect(onDiscardBatch).toHaveBeenCalledTimes(1)

    rerender(
      <BookOptimizationDraftList
        {...baseProps}
        pendingConfirm={{ kind: "accept_single", chapterNumber: 1, allowManualReview: false }}
      />,
    )
    fireEvent.click(screen.getByTestId("book-opt-confirm-execute"))
    expect(onAcceptChapters).toHaveBeenCalledWith([1], false)

    rerender(
      <BookOptimizationDraftList
        {...baseProps}
        pendingConfirm={{ kind: "accept_single", chapterNumber: 2, allowManualReview: true }}
      />,
    )
    fireEvent.click(screen.getByTestId("book-opt-confirm-execute"))
    expect(onAcceptChapters).toHaveBeenCalledWith([2], true)

    rerender(
      <BookOptimizationDraftList
        {...baseProps}
        pendingConfirm={{ kind: "reject_single", chapterNumber: 2 }}
      />,
    )
    fireEvent.click(screen.getByTestId("book-opt-confirm-execute"))
    expect(onRejectChapter).toHaveBeenCalledWith(2)

    // Test DraftDiffDialog: manual_review (no median, p0 error, higher slop, heading-only original), close, accept, reject
    rerender(<BookOptimizationDraftList {...baseProps} previewDraft={draft2} />)
    fireEvent.click(screen.getByTestId("mock-dialog-keep-open"))
    fireEvent.click(screen.getByTestId("mock-dialog-close"))
    expect(onPreviewDraft).toHaveBeenCalledWith(null)

    fireEvent.click(screen.getByTestId("book-opt-diff-reject"))
    expect(onRequestConfirm).toHaveBeenCalledWith({ kind: "reject_single", chapterNumber: 2 })

    fireEvent.click(screen.getByTestId("book-opt-diff-accept"))
    expect(onRequestConfirm).toHaveBeenCalledWith({
      kind: "accept_single",
      chapterNumber: 2,
      allowManualReview: true,
    })

    // Accepted draft hides diff action buttons
    rerender(<BookOptimizationDraftList {...baseProps} previewDraft={draft4} />)
    expect(screen.queryByTestId("book-opt-diff-accept")).toBeNull()
    expect(screen.queryByTestId("book-opt-diff-reject")).toBeNull()

    // Null state -> renders without draft list
    rerender(<BookOptimizationDraftList {...baseProps} state={null} preflight={null} />)
    expect(screen.queryByTestId("book-opt-draft-list")).toBeNull()
  })
})

describe("useBookOptimization & BookOptimizationPanel full coverage", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.useIdentitySeparator = false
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

  it("covers BookOptimizationPanel empty project, resumable batch, running progress & abort, preflight loading, charts click, and confirm actions", async () => {
    // 1. No project state
    mocks.storeState.project = null
    const rendered = render(<BookOptimizationPanel />)
    expect(screen.getByText(translateZh("reviewCenter.bookOptimization.noProject"))).toBeTruthy()

    // 2. Resumable batch (pending chapter #6 in queue) with serial preset & errors
    mocks.storeState.project = { id: "p1", name: "测试长篇", path: "/book-a" }
    mocks.storeState.pendingBookOptimizationPreset = "serial_threshold_repair"
    mocks.loadBookOptimizationState.mockResolvedValue(makeState({ phase: "paused" }))
    mocks.listBookOptimizationDrafts.mockResolvedValue([makeDraft(1)])
    mocks.rejectBookOptimizationDraft.mockResolvedValue(true)
    mocks.discardBookOptimizationBatch.mockResolvedValue(undefined)

    rendered.rerender(<BookOptimizationPanel />)
    await waitFor(() => expect(screen.getByTestId("book-opt-resume-btn")).toBeTruthy())

    // Click chart item: existing draft opens diff dialog, missing chapter no-ops
    fireEvent.click(screen.getByTestId("chart-pick-99"))
    expect(screen.queryByTestId("mock-diff-dialog")).toBeNull()
    fireEvent.click(screen.getByTestId("chart-pick-1"))
    expect(screen.getByTestId("mock-diff-dialog")).toBeTruthy()
    fireEvent.click(screen.getByTestId("mock-dialog-close"))

    // Accept single chapter via panel flow (exercises BookOptimizationPanel.handleAcceptChapters)
    mocks.acceptBookOptimizationDrafts.mockResolvedValueOnce({
      accepted: 1,
      skipped: 0,
      conflicts: [],
      ingestResults: [{ chapterNumber: 1, status: "ok" }],
    })
    fireEvent.click(screen.getByTestId("book-opt-accept-single-1"))
    fireEvent.click(screen.getByTestId("book-opt-confirm-execute"))
    await waitFor(() => expect(mocks.acceptBookOptimizationDrafts).toHaveBeenCalledWith("/book-a", expect.objectContaining({ chapterNumbers: [1] })))

    // Reject single chapter via panel flow
    fireEvent.click(screen.getByTestId("book-opt-reject-single-1"))
    fireEvent.click(screen.getByTestId("book-opt-confirm-execute"))
    await waitFor(() => expect(mocks.rejectBookOptimizationDraft).toHaveBeenCalledWith("/book-a", 1))

    // Discard batch via panel flow
    fireEvent.click(
      screen.getByRole("button", { name: translateZh("reviewCenter.bookOptimization.discardBatch") }),
    )
    fireEvent.click(screen.getByTestId("book-opt-confirm-execute"))
    await waitFor(() => expect(mocks.discardBookOptimizationBatch).toHaveBeenCalledWith("/book-a"))

    // Running batch with progress (message present, message absent with total=0) and abort button
    const runDef = deferred<BookOptimizationSummary>()
    let capturedOnProgress: ((next: BookOptimizationProgress) => void) | undefined
    mocks.runBookOptimization.mockImplementationOnce((_pp, opts) => {
      capturedOnProgress = opts.onProgress
      return runDef.promise
    })

    // Click Resume button (forceFresh=false)
    fireEvent.click(screen.getByTestId("book-opt-resume-btn"))
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: translateZh("reviewCenter.bookOptimization.abortBatch") }),
      ).toBeTruthy(),
    )

    // Progress with custom message
    act(() => {
      capturedOnProgress?.(
        makeProgress({
          done: 1,
          total: 4,
          current: { chapterNumber: 1, status: "running", message: "润色第 1 章" },
        }),
      )
    })
    expect(screen.getByText("润色第 1 章")).toBeTruthy()

    // Progress without current message and total = 0
    act(() => {
      capturedOnProgress?.(makeProgress({ done: 0, total: 0, current: null }))
    })
    expect(screen.getByText("0/0")).toBeTruthy()

    // Click Abort
    fireEvent.click(
      screen.getByRole("button", { name: translateZh("reviewCenter.bookOptimization.abortBatch") }),
    )
    expect(screen.getByText(translateZh("reviewCenter.bookOptimization.abortRequested"))).toBeTruthy()

    await act(async () => {
      runDef.resolve(
        makeSummary({
          batchId: "batch-1",
          phase: "paused",
          durationMs: 20,
        }),
      )
      await runDef.promise
    })

    // Also test Start Fresh button from resumable state & preflight loading spinner + error message + P2 disabled "—"
    const preflightDef = deferred<BookOptimizationPreflightReport>()
    mocks.runBookOptimizationPreflight.mockReturnValueOnce(preflightDef.promise)
    fireEvent.click(screen.getByTestId("book-opt-preflight-btn"))
    await act(async () => {
      preflightDef.reject(new Error("preflight exploded"))
      await preflightDef.promise.catch(() => undefined)
    })
    await waitFor(() => expect(screen.getByText("preflight exploded")).toBeTruthy())

    // Disable P2 to exercise targetMedian "—" branch in right rail
    fireEvent.click(screen.getByLabelText(translateZh("reviewCenter.bookOptimization.p2Enable")))
    expect(screen.getByText("—")).toBeTruthy()

    // Start Fresh button
    mocks.runBookOptimization.mockResolvedValueOnce(
      makeSummary({
        batchId: "batch-fresh",
        phase: "completed",
        total: 1,
        passed: 1,
        durationMs: 10,
      }),
    )
    fireEvent.click(
      screen.getByRole("button", { name: translateZh("reviewCenter.bookOptimization.startFresh") }),
    )
    await waitFor(() =>
      expect(mocks.runBookOptimization).toHaveBeenLastCalledWith(
        "/book-a",
        expect.objectContaining({ forceFresh: true }),
      ),
    )

    // Non-resumable state renders Start Batch button
    mocks.loadBookOptimizationState.mockResolvedValue(null)
    mocks.storeState.project = { id: "p2", name: "新书", path: "/book-fresh" }
    rendered.rerender(<BookOptimizationPanel />)
    await waitFor(() => expect(screen.getByTestId("book-opt-start-btn")).toBeTruthy())
    mocks.runBookOptimization.mockResolvedValueOnce(
      makeSummary({
        batchId: "b2",
        phase: "completed",
        durationMs: 5,
      }),
    )
    fireEvent.click(screen.getByTestId("book-opt-start-btn"))
    await waitFor(() => expect(mocks.runBookOptimization).toHaveBeenCalledWith("/book-fresh", expect.anything()))
  })

  it("covers useBookOptimization error paths, stale guards, accept error formatting, reject previewDraft keep/clear, and discard failure", async () => {
    // Load persisted errors (state + drafts) logged cleanly
    mocks.loadBookOptimizationState.mockRejectedValueOnce(new Error("state read fail"))
    const { latest, rerender, unmount } = renderUseBookOptimization()
    await waitFor(() =>
      expect(mocks.warn).toHaveBeenCalledWith(
        "use-book-optimization",
        "loadBookOptimizationState failed",
        expect.objectContaining({ error: "state read fail" }),
      ),
    )

    mocks.loadBookOptimizationState.mockResolvedValue(makeState())
    mocks.listBookOptimizationDrafts.mockRejectedValueOnce(new Error("drafts read fail"))
    await act(async () => {
      await latest.current!.refreshPersisted()
    })
    expect(mocks.warn).toHaveBeenCalledWith(
      "use-book-optimization",
      "listBookOptimizationDrafts failed",
      expect.objectContaining({ error: "drafts read fail" }),
    )

    // updatePolicy merging p0, p1, p2
    act(() => {
      latest.current!.updatePolicy({
        p0: { requireZeroErrors: true, factLockMode: "consistency_repair" },
        p1: { mode: "warn", maxSlopPenalty: 2.0, useDeAiSkill: true },
        p2: { enabled: true, targetMedianScore: 9.0, minDimensionScore: 8.2 },
      })
    })
    expect(latest.current?.policy.p0.factLockMode).toBe("consistency_repair")
    expect(latest.current?.policy.p1.mode).toBe("warn")

    // handleStartBatch error path
    mocks.runBookOptimization.mockRejectedValueOnce(new Error("batch llm crash"))
    await act(async () => {
      await latest.current!.handleStartBatch(true)
    })
    expect(latest.current?.errorMessage).toBe("batch llm crash")

    // handleAcceptChapters with empty error text (falls back to reason) & fallback separator "; "
    mocks.useIdentitySeparator = true
    mocks.acceptBookOptimizationDrafts.mockResolvedValueOnce({
      accepted: 1,
      skipped: 0,
      conflicts: [],
      ingestResults: [{ chapterNumber: 1, status: "ok" }],
      errors: [
        { chapterNumber: 2, reason: "draft_read_error", error: "   " },
        { chapterNumber: 3, reason: "chapter_read_error", error: "EACCES" },
      ],
    })
    await act(async () => {
      await latest.current!.handleAcceptChapters([1, 2, 3], false)
    })
    expect(latest.current?.errorMessage).toBe("#2 (draft_read_error): draft_read_error; #3 (chapter_read_error): EACCES")

    // handleRejectChapter keeps previewDraft for another chapter and clears for matching chapter
    const draft2 = makeDraft(2)
    act(() => {
      latest.current!.setPreviewDraft(draft2)
    })
    mocks.rejectBookOptimizationDraft.mockResolvedValue(true)
    await act(async () => {
      await latest.current!.handleRejectChapter(1)
    })
    expect(latest.current?.previewDraft?.chapterNumber).toBe(2)

    await act(async () => {
      await latest.current!.handleRejectChapter(2)
    })
    expect(latest.current?.previewDraft).toBeNull()

    // handleDiscardBatch error path
    mocks.discardBookOptimizationBatch.mockRejectedValueOnce(new Error("discard io error"))
    await act(async () => {
      await latest.current!.handleDiscardBatch()
    })
    expect(latest.current?.errorMessage).toBe("discard io error")

    // Stale action guards on preflight, batch, reject, discard when switching project or unmounting mid-flight
    const preflightDef = deferred<BookOptimizationPreflightReport>()
    mocks.runBookOptimizationPreflight.mockReturnValueOnce(preflightDef.promise)
    let pPre!: Promise<void>
    act(() => {
      pPre = latest.current!.handlePreflight()
    })
    // Project switch invalidates preflight
    mocks.storeState.project = { id: "p2", name: "书2", path: "/book-b" }
    rerender()
    await act(async () => {
      preflightDef.reject(new Error("stale preflight error"))
      await pPre
    })
    expect(latest.current?.errorMessage).toBe("")

    // Stale reject + stale discard on unmount
    const rejectDef = deferred<boolean>()
    mocks.rejectBookOptimizationDraft.mockReturnValueOnce(rejectDef.promise)
    let pRej!: Promise<void>
    act(() => {
      pRej = latest.current!.handleRejectChapter(1)
    })
    unmount()
    await act(async () => {
      rejectDef.resolve(true)
      await pRej
    })

    // Empty project blocks all actions via tryBeginBusyAction
    mocks.storeState.project = null
    const emptyHook = renderUseBookOptimization()
    await act(async () => {
      await emptyHook.latest.current!.handlePreflight()
      await emptyHook.latest.current!.handleStartBatch(true)
      await emptyHook.latest.current!.handleAcceptChapters([1], false)
      await emptyHook.latest.current!.handleRejectChapter(1)
      await emptyHook.latest.current!.handleDiscardBatch()
    })
    expect(emptyHook.latest.current?.busyAction).toBeNull()
    emptyHook.unmount()
  })

  it("covers applyPreset, legacy pending preset, preflight success, accept/reject errors, policy restore, and stale guards", async () => {
    // 1. Initial load restores persisted policy when no pendingPreset is active
    const persistedPolicy = createBookOptimizationPresetPolicy("legacy_polish")
    mocks.loadBookOptimizationState.mockResolvedValueOnce(makeState({ policy: persistedPolicy }))
    mocks.listBookOptimizationDrafts.mockResolvedValueOnce([
      makeDraft(1, { batchId: "batch-1" }),
      makeDraft(9, { batchId: "other-batch" }),
    ])
    const { latest, rerender, unmount } = renderUseBookOptimization()
    await waitFor(() => expect(latest.current?.policy.preset).toBe("legacy_polish"))
    expect(latest.current?.drafts.map((d) => d.chapterNumber)).toEqual([1])

    // 2. applyPreset resets policy and clears errorMessage
    mocks.runBookOptimizationPreflight.mockRejectedValueOnce(new Error("boom"))
    await act(async () => {
      await latest.current!.handlePreflight()
    })
    expect(latest.current?.errorMessage).toBe("boom")
    act(() => {
      latest.current!.applyPreset("serial_threshold_repair")
    })
    expect(latest.current?.policy.preset).toBe("serial_threshold_repair")
    expect(latest.current?.errorMessage).toBe("")

    // 3. handlePreflight success
    mocks.runBookOptimizationPreflight.mockResolvedValueOnce(makePreflight())
    await act(async () => {
      await latest.current!.handlePreflight()
    })
    expect(latest.current?.preflight?.totalChapters).toBe(2)
    expect(latest.current?.statusMessage).toContain("2")

    // 4. handleAcceptChapters with translated separator and with rejection error
    mocks.useIdentitySeparator = false
    mocks.loadBookOptimizationState.mockResolvedValue(makeState())
    mocks.listBookOptimizationDrafts.mockResolvedValue([])
    mocks.acceptBookOptimizationDrafts.mockResolvedValueOnce({
      accepted: 0,
      skipped: 0,
      conflicts: [],
      ingestResults: [],
      errors: [
        { chapterNumber: 1, reason: "chapter_read_error", error: "EPERM" },
        { chapterNumber: 2, reason: "draft_corrupt", error: "ENOENT" },
      ],
    })
    await act(async () => {
      await latest.current!.handleAcceptChapters([1, 2], true)
    })
    expect(latest.current?.errorMessage).toContain("#1 (chapter_read_error): EPERM")
    expect(latest.current?.errorMessage).toContain("#2 (draft_corrupt): ENOENT")

    mocks.acceptBookOptimizationDrafts.mockRejectedValueOnce(new Error("accept crashed"))
    await act(async () => {
      await latest.current!.handleAcceptChapters([1], false)
    })
    expect(latest.current?.errorMessage).toBe("accept crashed")

    // 5. handleRejectChapter error path
    mocks.rejectBookOptimizationDraft.mockRejectedValueOnce(new Error("reject crashed"))
    await act(async () => {
      await latest.current!.handleRejectChapter(1)
    })
    expect(latest.current?.errorMessage).toBe("reject crashed")

    // 6. Legacy pending preset effect & project switch with pending preset set
    mocks.storeState.pendingBookOptimizationPreset = "legacy_polish"
    mocks.storeState.project = { id: "p3", name: "旧书", path: "/book-legacy" }
    rerender()
    await waitFor(() => expect(latest.current?.policy.preset).toBe("legacy_polish"))
    expect(latest.current?.statusMessage).toBe(
      translateZh("reviewCenter.bookOptimization.presetAppliedLegacy"),
    )

    // 7. Stale preflight resolve + stale batch progress/resolve/reject + stale accept resolve/reject + stale discard resolve/reject + stale loadPersisted
    const preOk = deferred<BookOptimizationPreflightReport>()
    mocks.runBookOptimizationPreflight.mockReturnValueOnce(preOk.promise)
    let p1!: Promise<void>
    act(() => {
      p1 = latest.current!.handlePreflight()
    })
    // Calling a second action while busy is ignored by tryBeginBusyAction
    await act(async () => {
      await latest.current!.handleStartBatch(true)
    })
    mocks.storeState.project = { id: "p4", name: "切书1", path: "/book-s1" }
    rerender()
    await act(async () => {
      preOk.resolve(makePreflight())
      await p1
    })

    const batchDef = deferred<BookOptimizationSummary>()
    let onProg: ((p: BookOptimizationProgress) => void) | undefined
    mocks.runBookOptimization.mockImplementationOnce((_pp, opts) => {
      onProg = opts.onProgress
      return batchDef.promise
    })
    let p2!: Promise<void>
    act(() => {
      p2 = latest.current!.handleStartBatch(false)
    })
    mocks.storeState.project = { id: "p5", name: "切书2", path: "/book-s2" }
    rerender()
    act(() => {
      onProg?.(makeProgress({ done: 1, total: 2, current: null }))
    })
    await act(async () => {
      batchDef.resolve(
        makeSummary({
          batchId: "b-stale",
          phase: "completed",
          total: 1,
          passed: 1,
          durationMs: 1,
        }),
      )
      await p2
    })

    const batchErrDef = deferred<BookOptimizationSummary>()
    mocks.runBookOptimization.mockReturnValueOnce(batchErrDef.promise)
    let p2b!: Promise<void>
    act(() => {
      p2b = latest.current!.handleStartBatch(true)
    })
    mocks.storeState.project = { id: "p6", name: "切书3", path: "/book-s3" }
    rerender()
    await act(async () => {
      batchErrDef.reject(new Error("stale batch err"))
      await p2b
    })

    const accDef = deferred<BookOptimizationAcceptResult>()
    mocks.acceptBookOptimizationDrafts.mockReturnValueOnce(accDef.promise)
    let p3!: Promise<void>
    act(() => {
      p3 = latest.current!.handleAcceptChapters([1], false)
    })
    mocks.storeState.project = { id: "p7", name: "切书4", path: "/book-s4" }
    rerender()
    await act(async () => {
      accDef.resolve({ accepted: 1, skipped: 0, conflicts: [], ingestResults: [] })
      await p3
    })

    const accErrDef = deferred<BookOptimizationAcceptResult>()
    mocks.acceptBookOptimizationDrafts.mockReturnValueOnce(accErrDef.promise)
    let p3b!: Promise<void>
    act(() => {
      p3b = latest.current!.handleAcceptChapters([1], false)
    })
    mocks.storeState.project = { id: "p8", name: "切书5", path: "/book-s5" }
    rerender()
    await act(async () => {
      accErrDef.reject(new Error("stale accept err"))
      await p3b
    })

    const rejErrDef = deferred<boolean>()
    mocks.rejectBookOptimizationDraft.mockReturnValueOnce(rejErrDef.promise)
    let p4!: Promise<void>
    act(() => {
      p4 = latest.current!.handleRejectChapter(1)
    })
    mocks.storeState.project = { id: "p9", name: "切书6", path: "/book-s6" }
    rerender()
    await act(async () => {
      rejErrDef.reject(new Error("stale reject err"))
      await p4
    })

    const discDef = deferred<void>()
    mocks.discardBookOptimizationBatch.mockReturnValueOnce(discDef.promise)
    let p5!: Promise<void>
    act(() => {
      p5 = latest.current!.handleDiscardBatch()
    })
    mocks.storeState.project = { id: "p10", name: "切书7", path: "/book-s7" }
    rerender()
    await act(async () => {
      discDef.resolve()
      await p5
    })

    const discErrDef = deferred<void>()
    mocks.discardBookOptimizationBatch.mockReturnValueOnce(discErrDef.promise)
    let p5b!: Promise<void>
    act(() => {
      p5b = latest.current!.handleDiscardBatch()
    })
    unmount()
    await act(async () => {
      discErrDef.reject(new Error("stale discard err"))
      await p5b
    })
  })
})
