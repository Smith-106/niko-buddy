// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest"
import * as jestDomMatchers from "@testing-library/jest-dom/matchers"
import { cleanup } from "@testing-library/react"
import type { TFunction } from "i18next"
import { render, screen } from "@/test-helpers/component-test-utils"
import type {
  CommitInteractiveSnapshotResult,
  PreparedInteractiveChapterSnapshot,
} from "@/lib/novel/memory"
import {
  SnapshotIngestPreviewSection,
  collectPartialCommitDetails,
} from "./antigravity-snapshot-ingest-sections"

expect.extend(jestDomMatchers)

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
