/** @vitest-environment jsdom */
import type { ReactNode } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import type { TFunction } from "i18next"
import type { BatchAcceptOutcome } from "@/lib/novel/snapshot-scanner"
import type { BatchExtractPreviewData } from "./use-batch-extract-dialog"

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
      <div data-testid="mock-dialog">
        <button type="button" data-testid="mock-dialog-open-true" onClick={() => onOpenChange?.(true)}>
          keep
        </button>
        <button type="button" data-testid="mock-dialog-open-false" onClick={() => onOpenChange?.(false)}>
          close
        </button>
        {children}
      </div>
    ) : null,
  DialogContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
  DialogDescription: ({ children }: { children: ReactNode }) => <p>{children}</p>,
}))

vi.mock("./knowledge-tree-menus", () => ({
  BatchDuplicateConflictCard: () => <div data-testid="mock-dup-card" />,
}))

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts ? `${key}:${JSON.stringify(opts)}` : key,
  }),
}))

import {
  BatchExtractDialogBody,
  formatBatchOutcomeText,
  parseOptionalChapterBound,
  type BatchExtractDialogBodyProps,
} from "./batch-extract-scope-dialog"

const fakeT = ((key: string, opts?: Record<string, unknown>) =>
  opts ? `${key}:${JSON.stringify(opts)}` : key) as unknown as TFunction

function makePreview(overrides: Partial<BatchExtractPreviewData> = {}): BatchExtractPreviewData {
  return {
    chapters: [1, 2, 3],
    plan: {
      admitted: [1, 2],
      skippedByBudget: [3],
      exhausted: true,
    } as unknown as BatchExtractPreviewData["plan"],
    ledger: {
      budget: 2,
      requested: 3,
      admitted: 2,
      skipped: 1,
      exhausted: true,
    },
    ...overrides,
  }
}

function makeBodyProps(overrides: Partial<BatchExtractDialogBodyProps> = {}): BatchExtractDialogBodyProps {
  return {
    open: true,
    seedChapter: 2,
    scanError: null,
    corruptFingerprint: null,
    scanning: false,
    busy: false,
    running: null,
    relocatingPath: null,
    scan: null,
    preview: makePreview(),
    mode: "all",
    setMode: vi.fn(),
    skipExisting: false,
    setSkipExisting: vi.fn(),
    force: false,
    setForce: vi.fn(),
    startChapterInput: "",
    setStartChapterInput: vi.fn(),
    endChapterInput: "",
    setEndChapterInput: vi.fn(),
    rangeInvalid: false,
    budget: 2,
    budgetMax: 10,
    setBudget: vi.fn(),
    readyCount: 0,
    uncertainCount: 0,
    activeConfirm: null,
    activeConfirmText: "",
    setPendingConfirm: vi.fn(),
    outcomes: [],
    batchTask: undefined,
    queue: null,
    statusMessage: "",
    onClose: vi.fn(),
    onLocateDuplicate: vi.fn(),
    onRelocateDuplicate: vi.fn(),
    onAccept: vi.fn(),
    onDiscard: vi.fn(),
    onResetCorrupt: vi.fn(),
    onSetAside: vi.fn(),
    onCopyReceipts: vi.fn(),
    onStart: vi.fn(),
    ...overrides,
  }
}

afterEach(() => cleanup())

describe("batch-extract-scope-dialog coverage", () => {
  it("parses optional chapter bounds including blank, NaN, non-positive, and float inputs", () => {
    expect(parseOptionalChapterBound("   ")).toBeNull()
    expect(parseOptionalChapterBound("abc")).toBeNull()
    expect(parseOptionalChapterBound("0")).toBeNull()
    expect(parseOptionalChapterBound("-5")).toBeNull()
    expect(parseOptionalChapterBound("4.9")).toBe(4)
  })

  it("formats uncertain, verified, partial-receipt, failed-with-reason, and failed-without-reason outcomes", () => {
    const uncertain: BatchAcceptOutcome = {
      path: "/proj/ch1.md",
      chapterNumber: 1,
      status: "uncertain",
      reason: "interrupted",
    }
    expect(formatBatchOutcomeText(uncertain, fakeT)).toContain("extract.batchReceiptUncertain")

    const verified = {
      path: "/proj/ch2.md",
      chapterNumber: 2,
      status: "verified",
    } as unknown as BatchAcceptOutcome
    expect(formatBatchOutcomeText(verified, fakeT)).toContain("extract.batchReceiptVerified")

    const partial = {
      path: "/proj/ch3.md",
      chapterNumber: 3,
      status: "failed",
      receipt: { chapterNumber: 3 },
    } as unknown as BatchAcceptOutcome
    expect(formatBatchOutcomeText(partial, fakeT)).toContain("extract.batchReceiptPartial")

    const failedWithReason = {
      path: "/proj/ch4.md",
      chapterNumber: 4,
      status: "failed",
      receipt: undefined,
      reason: "disk full",
    } as unknown as BatchAcceptOutcome
    expect(formatBatchOutcomeText(failedWithReason, fakeT)).toContain("（disk full）")

    const failedNoReason = {
      path: "/proj/ch5.md",
      chapterNumber: 5,
      status: "failed",
    } as unknown as BatchAcceptOutcome
    expect(formatBatchOutcomeText(failedNoReason, fakeT)).not.toContain("（")
  })

  it("covers null scan fallback, seedChapter hint, mode=all, exhausted budget, progress fallbacks, outcomes without reason, and dialog onOpenChange guard", () => {
    const onClose = vi.fn()
    const verifiedOutcome = {
      path: "/proj/ch1.md",
      chapterNumber: 1,
      status: "verified",
    } as unknown as BatchAcceptOutcome

    const { rerender } = render(
      <BatchExtractDialogBody
        {...makeBodyProps({
          scan: null,
          seedChapter: 2,
          mode: "all",
          running: "extract",
          busy: true,
          batchTask: undefined,
          outcomes: [verifiedOutcome],
          onClose,
        })}
      />,
    )

    expect(screen.getByText(/extract\.batchPendingCount:\{"count":0\}/)).toBeTruthy()
    expect(screen.getByText(/extract\.batchSeedHint:\{"chapter":2\}/)).toBeTruthy()
    expect(screen.getByText(/extract\.batchBudgetExceeded:\{"budget":2\}/)).toBeTruthy()
    expect(screen.getByText("extract.batchRunningShort")).toBeTruthy()

    // busy === true or next === true should NOT call onClose
    fireEvent.click(screen.getByTestId("mock-dialog-open-true"))
    fireEvent.click(screen.getByTestId("mock-dialog-open-false"))
    expect(onClose).not.toHaveBeenCalled()

    // Progress bar with both batchTask and preview null -> progressTotal=0, progressPercent=0, no cancel button
    rerender(
      <BatchExtractDialogBody
        {...makeBodyProps({
          preview: null,
          running: "extract",
          busy: false,
          batchTask: undefined,
          onClose,
        })}
      />,
    )
    const bar = screen.getByRole("progressbar")
    expect(bar.getAttribute("aria-valuemax")).toBe("1")
    expect(bar.getAttribute("aria-valuenow")).toBe("0")
    expect(screen.queryByTestId("batch-extract-cancel")).toBeNull()

    // busy === false and next === false -> calls onClose
    fireEvent.click(screen.getByTestId("mock-dialog-open-false"))
    expect(onClose).toHaveBeenCalledTimes(1)

    // seedChapter not in preview.chapters
    rerender(
      <BatchExtractDialogBody
        {...makeBodyProps({
          seedChapter: 99,
          preview: makePreview(),
        })}
      />,
    )
    expect(screen.queryByText(/extract\.batchSeedHint/)).toBeNull()
  })
})
