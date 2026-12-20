// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as jestDomMatchers from "@testing-library/jest-dom/matchers"
import { cleanup } from "@testing-library/react"
import type { TFunction } from "i18next"
import { act, fireEvent, render, screen, waitFor } from "@/test-helpers/component-test-utils"
import type {
  CommitInteractiveSnapshotResult,
  PreparedInteractiveChapterSnapshot,
} from "@/lib/novel/memory"
import {
  SnapshotIngestPreviewSection,
  collectPartialCommitDetails,
} from "./antigravity-snapshot-ingest-sections"

expect.extend(jestDomMatchers)

const trainingMocks = vi.hoisted(() => ({
  listPendingTrainingProposalRules: vi.fn(),
  reviewPendingTrainingProposalRules: vi.fn(),
}))

vi.mock("@/lib/novel/control-plane", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/control-plane")>()
  return {
    ...actual,
    listPendingTrainingProposalRules: (...args: unknown[]) =>
      trainingMocks.listPendingTrainingProposalRules(...args),
    reviewPendingTrainingProposalRules: (...args: unknown[]) =>
      trainingMocks.reviewPendingTrainingProposalRules(...args),
  }
})

import { MainControlTrainingRulesPanel } from "./main-control-training-rules-panel"

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const mockT = ((key: string, opts?: Record<string, unknown>) =>
  opts ? `${key}:${JSON.stringify(opts)}` : key) as unknown as TFunction

function makeIngestBase(): NonNullable<CommitInteractiveSnapshotResult["ingestResult"]> {
  return {
    snapshotPath: "wiki/snapshots/1.snapshot.md",
    updatedFiles: [],
    factsStoreFailed: false,
    ledgerSaveFailed: false,
    failedProjections: [],
    pendingProjections: [],
  } as unknown as NonNullable<CommitInteractiveSnapshotResult["ingestResult"]>
}

function makeMemoryBase(
  overrides: Partial<NonNullable<CommitInteractiveSnapshotResult["memoryStatus"]>> = {},
): NonNullable<CommitInteractiveSnapshotResult["memoryStatus"]> {
  return {
    ingest: "ok",
    factsStoreFailed: false,
    ledgerSaveFailed: false,
    failedProjections: [],
    pendingProjections: [],
    ...overrides,
  } as NonNullable<CommitInteractiveSnapshotResult["memoryStatus"]>
}

describe("antigravity-snapshot-ingest-sections ratchet w2", () => {
  afterEach(() => {
    cleanup()
  })

  it("collectPartialCommitDetails covers canonFailed with/without reason, canonUnreconciled queued fallback, and fallback memoryStatus branches", () => {
    const baseIngest = makeIngestBase()

    // canonFailed with reason
    const canonWithReason = collectPartialCommitDetails({
      committedIngest: baseIngest,
      committedMemoryStatus: makeMemoryBase({ ingest: "partial" }),
      effectiveCanonOutcome: { status: "failed", reason: "  lock busy  " },
      t: mockT,
    })
    expect(canonWithReason).toEqual(["mainControl.draftIngestCanonFailed (lock busy)"])

    // canonFailed without reason
    const canonNoReason = collectPartialCommitDetails({
      committedIngest: baseIngest,
      committedMemoryStatus: makeMemoryBase({ ingest: "partial" }),
      effectiveCanonOutcome: { status: "failed", reason: "   " },
      t: mockT,
    })
    expect(canonNoReason).toEqual(["mainControl.draftIngestCanonFailed"])

    // canonUnreconciled when report.reconcile.consistent === false and report.queued is undefined (?? 0 fallback)
    const canonUnreconciled = collectPartialCommitDetails({
      committedIngest: baseIngest,
      committedMemoryStatus: makeMemoryBase({ ingest: "partial" }),
      effectiveCanonOutcome: {
        status: "completed",
        report: {
          reconcile: { consistent: false },
        },
      } as NonNullable<CommitInteractiveSnapshotResult["ingestResult"]>["canonOutcome"],
      t: mockT,
    })
    expect(canonUnreconciled[0]).toContain('{"queued":0}')

    // ingest !== ok, failReason === "ingest_error"
    const ingestErr = collectPartialCommitDetails({
      committedIngest: baseIngest,
      committedMemoryStatus: makeMemoryBase({
        ingest: "failed",
        failReason: "ingest_error",
      }),
      effectiveCanonOutcome: undefined,
      t: mockT,
    })
    expect(ingestErr).toEqual(["mainControl.draftIngestUnexpectedError"])

    // ingest === "failed" with explicit custom failReason
    const failedCustom = collectPartialCommitDetails({
      committedIngest: baseIngest,
      committedMemoryStatus: makeMemoryBase({
        ingest: "failed",
        failReason: "disk_full" as never,
      }),
      effectiveCanonOutcome: undefined,
      t: mockT,
    })
    expect(failedCustom[0]).toContain("disk_full")

    // ingest === "partial" (else branch) with missing / memory_incomplete failReason
    const incompleteMissing = collectPartialCommitDetails({
      committedIngest: baseIngest,
      committedMemoryStatus: makeMemoryBase({
        ingest: "partial",
        failReason: undefined,
      }),
      effectiveCanonOutcome: undefined,
      t: mockT,
    })
    expect(incompleteMissing[0]).toContain("mainControl.draftIngestMissingEvidence (partial)")

    const incompleteMem = collectPartialCommitDetails({
      committedIngest: baseIngest,
      committedMemoryStatus: makeMemoryBase({
        ingest: "partial",
        failReason: "memory_incomplete",
      }),
      effectiveCanonOutcome: undefined,
      t: mockT,
    })
    expect(incompleteMem[0]).toContain("mainControl.draftIngestMissingEvidence (partial)")

    // ingest === "partial" (else branch) with custom failReason
    const incompleteCustom = collectPartialCommitDetails({
      committedIngest: baseIngest,
      committedMemoryStatus: makeMemoryBase({
        ingest: "pending",
        failReason: "queue_delayed" as never,
      }),
      effectiveCanonOutcome: undefined,
      t: mockT,
    })
    expect(incompleteCustom[0]).toContain("queue_delayed (pending)")
  })

  it("SnapshotIngestPreviewSection renders empty summary/characters, undefined warning arrays, and degraded notices list", () => {
    const snapshot = {
      chapterId: "chapter-2",
      chapterNumber: 2,
      summary: "   ",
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
      graphNodes: [],
      graphEdges: [],
    }
    const preparedWithoutOptionalArrays = {
      prepared: {
        snapshot,
        source: {
          readPath: "wiki/chapters/ch02.md",
          chapterNumber: 2,
          bodySha256: "a".repeat(64),
          contentSha256: "b".repeat(64),
        },
      },
      snapshot,
      preview: "preview",
      chapterPath: "wiki/chapters/ch02.md",
      chapterNumber: 2,
    } as unknown as PreparedInteractiveChapterSnapshot

    const { rerender } = render(
      <SnapshotIngestPreviewSection
        t={mockT}
        chapterNumber={2}
        chapterPath="wiki/chapters/ch02.md"
        prepared={preparedWithoutOptionalArrays}
      />,
    )
    expect(screen.getByTestId("snapshot-ingest-preview")).toBeInTheDocument()
    expect(
      screen.getAllByText("antigravityAcp.snapshotIngest.preview.emptyValue").length,
    ).toBeGreaterThanOrEqual(5)

    // Now render with degraded notices (`warnings`)
    const preparedWithDegraded: PreparedInteractiveChapterSnapshot = {
      ...preparedWithoutOptionalArrays,
      validationWarnings: [],
      warnings: ["索引已降级", "跳过向量同步"],
    }
    rerender(
      <SnapshotIngestPreviewSection
        t={mockT}
        chapterNumber={2}
        chapterPath="wiki/chapters/ch02.md"
        prepared={preparedWithDegraded}
      />,
    )
    expect(screen.getByText("索引已降级")).toBeInTheDocument()
    expect(screen.getByText("跳过向量同步")).toBeInTheDocument()
  })
})

describe("MainControlTrainingRulesPanel ratchet w2", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    cleanup()
  })

  it("renders rule without dimension, diffScore, or confidence (formatRuleScore returns null)", async () => {
    trainingMocks.listPendingTrainingProposalRules.mockResolvedValue({
      proposalPath: ".novel/post-accept-proposals.json",
      status: "pending",
      totalRules: 1,
      pendingRules: [
        {
          id: "rule-bare",
          directive: "保持节奏紧凑",
          sourceChapter: 4,
          dimension: "",
          confidence: Number.NaN,
        },
      ],
    })

    render(<MainControlTrainingRulesPanel projectPath="C:/proj-a" />)
    expect(await screen.findByTestId("main-control-training-rule-rule-bare")).toBeInTheDocument()
    expect(screen.getByText("保持节奏紧凑")).toBeInTheDocument()
  })

  it("displays load error when active and ignores stale rejections on unmount or project switch", async () => {
    // 1. Active rejection displays feedback alert
    trainingMocks.listPendingTrainingProposalRules.mockRejectedValueOnce(new Error("read failed"))
    const { rerender, unmount } = render(<MainControlTrainingRulesPanel projectPath="C:/proj-err" />)
    const alertEl = await screen.findByTestId("main-control-training-rules-feedback")
    expect(alertEl).toHaveAttribute("role", "alert")
    expect(alertEl.textContent).toContain("read failed")

    // 2. Project switch before rejection settles -> cancelled guard suppresses error
    const loadDef1 = deferred<unknown>()
    const loadDef2 = deferred<unknown>()
    trainingMocks.listPendingTrainingProposalRules
      .mockReturnValueOnce(loadDef1.promise)
      .mockReturnValueOnce(loadDef2.promise)

    rerender(<MainControlTrainingRulesPanel projectPath="C:/proj-1" />)
    rerender(<MainControlTrainingRulesPanel projectPath="C:/proj-2" />)

    await act(async () => {
      loadDef1.reject(new Error("stale switch error"))
      await Promise.resolve()
    })
    expect(screen.queryByTestId("main-control-training-rules-feedback")).not.toBeInTheDocument()

    // 3. Unmount before rejection settles -> mountedRef/cancelled guard suppresses error
    unmount()
    await act(async () => {
      loadDef2.reject(new Error("unmount error"))
      await Promise.resolve()
    })
  })

  it("ignores stale review resolution and rejection after unmount or projectPath switch", async () => {
    const rule = {
      id: "rule-1",
      directive: "减少解释性旁白",
      sourceChapter: 2,
      dimension: "pacing",
      confidence: 0.9,
    }
    trainingMocks.listPendingTrainingProposalRules.mockResolvedValue({
      proposalPath: ".novel/post-accept-proposals.json",
      status: "pending",
      totalRules: 1,
      pendingRules: [rule],
    })

    // Case A: review resolves after project switch -> stale guard hits L262 & L279
    const revResolve = deferred<{
      acceptedRules: unknown[]
      rejectedIds: string[]
      pendingCount: number
    }>()
    trainingMocks.reviewPendingTrainingProposalRules.mockReturnValueOnce(revResolve.promise)

    const onReviewed = vi.fn()
    const { rerender, unmount } = render(
      <MainControlTrainingRulesPanel projectPath="C:/proj-a" onReviewed={onReviewed} />,
    )
    const acceptBtn = await screen.findByTestId("main-control-training-rule-accept-rule-1")
    fireEvent.click(acceptBtn)

    rerender(<MainControlTrainingRulesPanel projectPath="C:/proj-b" onReviewed={onReviewed} />)
    await act(async () => {
      revResolve.resolve({ acceptedRules: [rule], rejectedIds: [], pendingCount: 0 })
      await Promise.resolve()
    })
    expect(onReviewed).not.toHaveBeenCalled()

    // Case B: review rejects after unmount -> stale guard hits L275 & L279 false branch
    const revReject = deferred<unknown>()
    trainingMocks.reviewPendingTrainingProposalRules.mockReturnValueOnce(revReject.promise)
    const rejectBtn = await screen.findByTestId("main-control-training-rule-reject-rule-1")
    fireEvent.click(rejectBtn)
    unmount()
    await act(async () => {
      revReject.reject(new Error("network lost"))
      await Promise.resolve()
    })
    await waitFor(() => {
      expect(trainingMocks.reviewPendingTrainingProposalRules).toHaveBeenCalledTimes(2)
    })
  })
})
