// @vitest-environment jsdom
// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import type { TFunction } from "i18next"
import { act, fireEvent, render, screen, setupDomGlobals, waitFor } from "@/test-helpers/component-test-utils"
import type { FileNode, WikiProject } from "@/types/wiki"
import type {
  BatchAcceptOutcome,
  BatchExtractQueueState,
  SnapshotScanResult,
} from "@/lib/novel/snapshot-scanner"
import type { ImportProgressTask } from "@/stores/import-progress-store"
import { ChapterAdoptionUnavailableError } from "./preview-panel-helpers"

const ktMocks = vi.hoisted(() => {
  const wikiState = {
    project: { id: "p1", name: "测试书", path: "/proj" } as WikiProject | null,
    fileTree: [] as FileNode[],
    selectedFile: null as string | null,
    dataVersion: 0,
    setSelectedFile: vi.fn(),
    setFileTree: vi.fn(),
    bumpDataVersion: vi.fn(),
    clearFinalChapterSaveForPath: vi.fn(),
    openBookOptimization: vi.fn(),
  }

  const importProgressState = {
    tasks: [] as ImportProgressTask[],
    cancelTask: vi.fn(),
  }

  return {
    wikiState,
    importProgressState,
    listDirectory: vi.fn<(path: string) => Promise<FileNode[]>>(async () => []),
    readFile: vi.fn<(path: string) => Promise<string>>(async () => ""),
    writeFileAtomic: vi.fn(async () => {}),
    deleteFile: vi.fn(async () => {}),
    copyFile: vi.fn(async () => {}),
    fileExists: vi.fn<(path: string) => Promise<boolean>>(async () => false),
    openFileLocation: vi.fn(async () => {}),
    requestConfirm: vi.fn(async () => true),
    toast: {
      error: vi.fn(),
      success: vi.fn(),
      info: vi.fn(),
    },
    moveFileToTrash: vi.fn(async () => {}),
    syncWikiFtsAfterWrite: vi.fn(async () => {}),
    syncWikiFtsAfterDelete: vi.fn(async () => {}),
    rebindChapterSourceTaintInStore: vi.fn(async () => {}),
    deleteNovelSourceMemory: vi.fn(async () => {}),
    getBatchExtractQueue: vi.fn<(projectPath: string) => BatchExtractQueueState | null>(() => null),
    restoreBatchExtractQueue: vi.fn<(projectPath: string) => Promise<BatchExtractQueueState | null>>(async () => null),
    runBatchMemoryExtraction: vi.fn(async () => ({
      admitted: [1],
      completed: 1,
      failed: 0,
      cancelled: false,
    })),
    acceptBatchExtractionDrafts: vi.fn(async () => ({ accepted: 0, failed: 0, outcomes: [] })),
    discardBatchExtractionDrafts: vi.fn(async () => {}),
    resetCorruptBatchExtractionDrafts: vi.fn(async () => {}),
    setAsideUncertainBatchDrafts: vi.fn(async () => {}),
    scanFinalChapterBackfill: vi.fn<(projectPath: string) => Promise<SnapshotScanResult>>(),
  }
})

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts ? `${key}:${JSON.stringify(opts)}` : key,
  }),
}))

vi.mock("@/stores/wiki-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/wiki-store")>()
  return {
    ...actual,
    useWikiStore: Object.assign(
      (selector: (s: typeof ktMocks.wikiState) => unknown) => selector(ktMocks.wikiState),
      { getState: () => ktMocks.wikiState },
    ),
  }
})

vi.mock("@/stores/import-progress-store", () => ({
  useImportProgressStore: Object.assign(
    (selector: (s: typeof ktMocks.importProgressState) => unknown) => selector(ktMocks.importProgressState),
    { getState: () => ktMocks.importProgressState },
  ),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    listDirectory: (path: string) => ktMocks.listDirectory(path),
    readFile: (path: string) => ktMocks.readFile(path),
    writeFileAtomic: ktMocks.writeFileAtomic,
    deleteFile: ktMocks.deleteFile,
    copyFile: ktMocks.copyFile,
    fileExists: (path: string) => ktMocks.fileExists(path),
    openFileLocation: ktMocks.openFileLocation,
  }
})

vi.mock("@/lib/confirm-dialog", () => ({
  requestConfirm: ktMocks.requestConfirm,
}))

vi.mock("@/lib/toast", () => ({
  toast: ktMocks.toast,
}))

vi.mock("@/lib/trash", () => ({
  moveFileToTrash: ktMocks.moveFileToTrash,
}))

vi.mock("@/lib/wiki-fts-sync", () => ({
  syncWikiFtsAfterWrite: ktMocks.syncWikiFtsAfterWrite,
  syncWikiFtsAfterDelete: ktMocks.syncWikiFtsAfterDelete,
}))

vi.mock("@/lib/novel/governance", () => ({
  rebindChapterSourceTaintInStore: ktMocks.rebindChapterSourceTaintInStore,
}))

vi.mock("@/lib/novel/delete-source-memory", () => ({
  deleteNovelSourceMemory: ktMocks.deleteNovelSourceMemory,
}))

vi.mock("./sidebar-panel-import", () => ({
  getBatchExtractQueue: (projectPath: string) => ktMocks.getBatchExtractQueue(projectPath),
  restoreBatchExtractQueue: (projectPath: string) => ktMocks.restoreBatchExtractQueue(projectPath),
  runBatchMemoryExtraction: ktMocks.runBatchMemoryExtraction,
  acceptBatchExtractionDrafts: ktMocks.acceptBatchExtractionDrafts,
  discardBatchExtractionDrafts: ktMocks.discardBatchExtractionDrafts,
  resetCorruptBatchExtractionDrafts: ktMocks.resetCorruptBatchExtractionDrafts,
  setAsideUncertainBatchDrafts: ktMocks.setAsideUncertainBatchDrafts,
}))

vi.mock("@/lib/novel/snapshot-scanner", () => ({
  DEFAULT_BATCH_EXTRACT_SCOPE: "missing",
  DEFAULT_BATCH_SKIP_EXISTING: true,
  DEFAULT_BATCH_FORCE: false,
  BATCH_EXTRACT_BUDGET_DEFAULT: 10,
  BATCH_EXTRACT_BUDGET_MAX: 50,
  CorruptBatchDraftArtifactError: class extends Error {
    fingerprint = "fp-corrupt"
  },
  scanFinalChapterBackfill: (projectPath: string) => ktMocks.scanFinalChapterBackfill(projectPath),
  resolveBatchExtractScope: (scan: SnapshotScanResult) => ({
    chapters: scan.pending.map((entry) => entry.chapter),
  }),
  applyDesktopBatchExtractBudget: (chapters: number[], budget: number) => {
    const admitted = chapters.slice(0, Math.max(0, budget))
    const skippedByBudget = chapters.slice(Math.max(0, budget))
    return {
      admitted,
      skippedByBudget,
      budget,
      exhausted: skippedByBudget.length > 0,
    }
  },
  buildBatchBudgetLedger: (plan: {
    admitted: number[]
    skippedByBudget: number[]
    budget: number
    exhausted: boolean
  }) => ({
    requested: plan.admitted.length + plan.skippedByBudget.length,
    admitted: plan.admitted.length,
    skipped: plan.skippedByBudget.length,
    budget: plan.budget,
    exhausted: plan.exhausted,
  }),
}))

import {
  BatchExtractDialogBody,
  parseOptionalChapterBound,
  type BatchExtractDialogBodyProps,
} from "./batch-extract-scope-dialog"
import { KnowledgeTree } from "./knowledge-tree"
import { deleteFolderCore, loadWikiTreePages } from "./knowledge-tree-actions"
import {
  chapterStatusDotClass,
  coordinateChapterDelete,
  coordinateChapterRelocation,
  coordinateChapterReorder,
  getChapterWriteCoordinator,
  parseChineseNumber,
  resetChapterWriteCoordinatorForTests,
} from "./knowledge-tree-helpers"

setupDomGlobals()

const fakeT = ((key: string, opts?: Record<string, unknown>) =>
  opts?.defaultValue ? String(opts.defaultValue) : key) as unknown as TFunction

function makeVerifiedOutcome(path: string, chapterNumber: number): BatchAcceptOutcome {
  return {
    path,
    chapterNumber,
    status: "verified",
    receipt: {
      readPath: path,
      chapterNumber,
      bodySha256: "body-sha",
      contentSha256: "content-sha",
      snapshotIdAtExtractionCommit: "snap-1",
      snapshotRevisionAtExtractionCommit: 1,
      snapshotJsonSha256AtExtractionCommit: "snap-sha-1",
      canonOutcome: { status: "skipped", reason: "no_facts" },
    },
    projectionReceipt: {
      extractionHistoryPath: `/proj/.novel/snapshots/history/ch-${String(chapterNumber).padStart(3, "0")}/snap-1.snapshot.json`,
      snapshotId: "snap-2",
      revision: 2,
      snapshotJsonSha256: "snap-sha-2",
    },
  }
}

function makeScan(overrides: Partial<SnapshotScanResult> = {}): SnapshotScanResult {
  return {
    total: 2,
    chapters: [1, 2],
    pending: [
      { chapter: 1, reason: "missing_optional_field", missingFields: ["povCharacter"], revision: 1 },
      { chapter: 2, reason: "missing_optional_field", missingFields: ["povCharacter"], revision: 1 },
    ],
    paths: {
      1: "/proj/wiki/chapters/ch-001.md",
      2: "/proj/wiki/chapters/ch-002.md",
    },
    excluded: {
      invalid: 0,
      nonFinal: 0,
      unreadable: 0,
      duplicateChapters: [],
      duplicateChapterPaths: {},
    },
    errors: [],
    ...overrides,
  }
}

function makeDialogProps(overrides: Partial<BatchExtractDialogBodyProps> = {}): BatchExtractDialogBodyProps {
  return {
    open: true,
    seedChapter: 1,
    scanError: null,
    corruptFingerprint: null,
    scanning: false,
    busy: false,
    running: null,
    relocatingPath: null,
    scan: makeScan(),
    preview: {
      plan: { admitted: [1, 2], skippedByBudget: [], budget: 10, exhausted: false },
      ledger: { requested: 2, admitted: 2, skipped: 0, budget: 10, exhausted: false },
      chapters: [1, 2],
    },
    mode: "all",
    setMode: vi.fn(),
    skipExisting: true,
    setSkipExisting: vi.fn(),
    force: false,
    setForce: vi.fn(),
    startChapterInput: "",
    setStartChapterInput: vi.fn(),
    endChapterInput: "",
    setEndChapterInput: vi.fn(),
    rangeInvalid: false,
    budget: 10,
    budgetMax: 50,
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
    onOpenBookOptimization: vi.fn(),
    ...overrides,
  }
}

function dispatchPointer(
  target: EventTarget,
  type: "pointerdown" | "pointermove" | "pointerup",
  init: { pointerId: number; pointerType?: string; button?: number; clientX?: number; clientY?: number },
) {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    button: init.button ?? 0,
    clientX: init.clientX ?? 0,
    clientY: init.clientY ?? 0,
  })
  Object.defineProperty(event, "pointerId", { value: init.pointerId })
  Object.defineProperty(event, "pointerType", { value: init.pointerType ?? "mouse" })
  target.dispatchEvent(event)
  return event
}

beforeEach(() => {
  vi.clearAllMocks()
  resetChapterWriteCoordinatorForTests()
  Object.assign(ktMocks.wikiState, {
    project: { id: "p1", name: "测试书", path: "/proj" },
    fileTree: [],
    selectedFile: null,
    dataVersion: 0,
  })
  ktMocks.importProgressState.tasks = []
  ktMocks.listDirectory.mockResolvedValue([])
  ktMocks.readFile.mockResolvedValue("")
  ktMocks.fileExists.mockResolvedValue(false)
  ktMocks.requestConfirm.mockResolvedValue(true)
  ktMocks.deleteFile.mockResolvedValue(undefined)
  ktMocks.getBatchExtractQueue.mockReturnValue(null)
  ktMocks.restoreBatchExtractQueue.mockResolvedValue(null)
  ktMocks.scanFinalChapterBackfill.mockResolvedValue(makeScan())
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("BatchExtractDialogBody wave2 uncovered branches", () => {
  it("handles scope radio switches, skipExisting/force checkboxes, and inline confirm Escape key guards", () => {
    expect(parseOptionalChapterBound("")).toBeNull()
    expect(parseOptionalChapterBound("0")).toBeNull()
    expect(parseOptionalChapterBound("12")).toBe(12)

    const setMode = vi.fn()
    const setSkipExisting = vi.fn()
    const setForce = vi.fn()
    const setPendingConfirm = vi.fn()
    const onDiscard = vi.fn()

    const props = makeDialogProps({
      mode: "all",
      skipExisting: true,
      force: false,
      setMode,
      setSkipExisting,
      setForce,
      readyCount: 1,
      activeConfirm: "discard",
      activeConfirmText: "确认丢弃草稿？",
      setPendingConfirm,
      onDiscard,
      busy: false,
    })

    const { rerender } = render(<BatchExtractDialogBody {...props} />)

    // Radio switches: missing (L154) and all (L163)
    const radios = screen.getAllByRole("radio") as HTMLInputElement[]
    fireEvent.click(radios[0])
    expect(setMode).toHaveBeenCalledWith("missing")

    rerender(<BatchExtractDialogBody {...props} mode="missing" />)
    const radiosAfterMissing = screen.getAllByRole("radio") as HTMLInputElement[]
    fireEvent.click(radiosAfterMissing[1])
    expect(setMode).toHaveBeenCalledWith("all")

    // Checkboxes when mode === "all": skipExisting (L173) and force (L182)
    rerender(<BatchExtractDialogBody {...props} mode="all" />)
    const checkboxes = screen.getAllByRole("checkbox") as HTMLInputElement[]
    fireEvent.click(checkboxes[0])
    expect(setSkipExisting).toHaveBeenCalledWith(false)
    fireEvent.click(checkboxes[1])
    expect(setForce).toHaveBeenCalledWith(true)

    // Inline confirm onKeyDown: non-Escape ignored, Escape when !busy clears pendingConfirm
    const confirmBox = screen.getByTestId("batch-extract-inline-confirm")
    fireEvent.keyDown(confirmBox, { key: "Enter" })
    expect(setPendingConfirm).not.toHaveBeenCalled()

    fireEvent.keyDown(confirmBox, { key: "Escape" })
    expect(setPendingConfirm).toHaveBeenCalledWith(null)

    // Inline confirm Escape when busy === true does NOT clear
    setPendingConfirm.mockClear()
    rerender(<BatchExtractDialogBody {...props} busy />)
    fireEvent.keyDown(screen.getByTestId("batch-extract-inline-confirm"), { key: "Escape" })
    expect(setPendingConfirm).not.toHaveBeenCalled()
  })

  it("handles progress bar cancel button, duplicate receipts, and confirm actions for resetCorrupt and setAside", () => {
    const onResetCorrupt = vi.fn()
    const onSetAside = vi.fn()
    const onCopyReceipts = vi.fn()
    const onOpenBookOptimization = vi.fn()

    const outcomes: BatchAcceptOutcome[] = [
      makeVerifiedOutcome("/proj/wiki/chapters/ch-001.md", 1),
      makeVerifiedOutcome("/proj/wiki/chapters/ch-001.md", 1),
    ]

    const batchTask: ImportProgressTask = {
      id: "task-1",
      kind: "batch_extraction",
      projectPath: "/proj",
      status: "running",
      total: 4,
      completed: 2,
      currentTitle: "第 2 章",
      cancelling: false,
      createdAt: 1,
      updatedAt: 2,
    }

    const { rerender } = render(
      <BatchExtractDialogBody
        {...makeDialogProps({
          corruptFingerprint: "fp-1",
          uncertainCount: 1,
          activeConfirm: "resetCorrupt",
          activeConfirmText: "重置损坏草稿",
          outcomes,
          batchTask,
          queue: {
            projectPath: "/proj",
            status: "running",
            budget: 10,
            admitted: [1, 2],
            skippedByBudget: [],
            completed: 1,
            failed: 1,
            drafts: [],
            previousOutcomes: [],
          },
          onResetCorrupt,
          onSetAside,
          onCopyReceipts,
          onOpenBookOptimization,
        })}
      />,
    )

    // Cancel running batch task
    fireEvent.click(screen.getByTestId("batch-extract-cancel"))
    expect(ktMocks.importProgressState.cancelTask).toHaveBeenCalledWith("task-1")

    // Copy receipts & open book optimization
    fireEvent.click(screen.getByText("extract.batchCopyReceipts"))
    expect(onCopyReceipts).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByTestId("batch-extract-open-book-optimization"))
    expect(onOpenBookOptimization).toHaveBeenCalledTimes(1)

    // Confirm resetCorrupt & setAside
    fireEvent.click(screen.getByText("common.confirm"))
    expect(onResetCorrupt).toHaveBeenCalledTimes(1)

    rerender(
      <BatchExtractDialogBody
        {...makeDialogProps({
          uncertainCount: 1,
          activeConfirm: "setAside",
          activeConfirmText: "搁置中断草稿",
          onSetAside,
        })}
      />,
    )
    fireEvent.click(screen.getByText("common.confirm"))
    expect(onSetAside).toHaveBeenCalledTimes(1)
  })
})

describe("KnowledgeTree wave2 uncovered branches", () => {
  const ch1 = "/proj/wiki/chapters/ch-001.md"
  const ch2 = "/proj/wiki/chapters/ch-002.md"

  function setupTwoChapters() {
    const chapterFiles: FileNode[] = [
      { name: "ch-001.md", path: ch1, is_dir: false, mtime_ms: 100 },
      { name: "ch-002.md", path: ch2, is_dir: false, mtime_ms: 200 },
    ]
    ktMocks.wikiState.fileTree = [
      {
        name: "wiki",
        path: "/proj/wiki",
        is_dir: true,
        children: [
          {
            name: "chapters",
            path: "/proj/wiki/chapters",
            is_dir: true,
            children: chapterFiles,
          },
        ],
      },
    ]
    ktMocks.wikiState.selectedFile = ch1
    ktMocks.listDirectory.mockImplementation(async (dir: string) => {
      if (dir === "/proj/wiki") {
        return [{ name: "chapters", path: "/proj/wiki/chapters", is_dir: true, children: chapterFiles }]
      }
      return ktMocks.wikiState.fileTree
    })
    ktMocks.readFile.mockImplementation(async (path: string) => {
      if (path === ch1) return "---\ntitle: \"第1章 起航\"\nchapter_number: 1\nstatus: final\n---\n# 第1章 起航\n正文一"
      if (path === ch2) return "---\ntitle: \"第2章 风暴\"\nchapter_number: 2\nstatus: revised\n---\n# 第2章 风暴\n正文二"
      return ""
    })
  }

  it("opens BatchExtractScopeDialog from CreateContextMenu and PageContextMenu, closes it, and triggers onStart, onCopyReceipts, and openBookOptimization", async () => {
    setupTwoChapters()
    ktMocks.restoreBatchExtractQueue.mockResolvedValue({
      projectPath: "/proj",
      status: "idle",
      budget: 10,
      admitted: [],
      skippedByBudget: [],
      completed: 0,
      failed: 0,
      drafts: [],
      previousOutcomes: [makeVerifiedOutcome(ch1, 1)],
    })
    const writeText = vi.fn(async () => {})
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true })

    render(<KnowledgeTree filterType="chapter" />)
    await waitFor(() => {
      expect(document.querySelector(`[data-page-path="${ch1}"]`)).toBeTruthy()
    })

    // 1. Open CreateContextMenu via blank tree area contextmenu -> click batch extract (L803)
    const treeRoot = document.querySelector(`[data-page-path="${ch1}"]`)!.closest(".relative") as HTMLElement
    fireEvent.contextMenu(treeRoot, { clientX: 20, clientY: 20 })
    const createBatchBtn = screen.getByTestId("knowledge-tree-batch-extract")
    fireEvent.click(createBatchBtn)
    await waitFor(() => {
      expect(screen.getByTestId("batch-extract-scope-dialog")).toBeTruthy()
    })
    // Close dialog (L822)
    fireEvent.click(screen.getAllByRole("button", { name: "common.close" })[0])
    await waitFor(() => {
      expect(screen.queryByTestId("batch-extract-scope-dialog")).toBeNull()
    })

    // 2. Open PageContextMenu on ch1 -> click batch extract (L812)
    fireEvent.contextMenu(document.querySelector(`[data-page-path="${ch1}"]`)!, { clientX: 30, clientY: 30 })
    fireEvent.click(screen.getByTestId("knowledge-tree-batch-extract"))
    await waitFor(() => {
      expect(screen.getByText("extract.batchStart")).toBeTruthy()
    })

    // Trigger onCopyReceipts (L1007), onStart (L1007), and onOpenBookOptimization (L1008-1011)
    fireEvent.click(screen.getByText("extract.batchCopyReceipts"))
    await waitFor(() => {
      expect(writeText).toHaveBeenCalled()
    })

    fireEvent.click(screen.getByText("extract.batchStart"))
    await waitFor(() => {
      expect(ktMocks.runBatchMemoryExtraction).toHaveBeenCalled()
    })

    fireEvent.click(screen.getByTestId("batch-extract-open-book-optimization"))
    expect(ktMocks.wikiState.openBookOptimization).toHaveBeenCalledWith("legacy_polish")
    await waitFor(() => {
      expect(screen.queryByTestId("batch-extract-scope-dialog")).toBeNull()
    })
  })

  it("handles drag rAF scheduling, stale rAF callback, unmount cancellation, sync fallback without rAF, and fenced chapter reorder early return", async () => {
    setupTwoChapters()

    const rafQueue: Array<{ id: number; cb: FrameRequestCallback }> = []
    let nextRafId = 1
    const cancelSpy = vi.fn()
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      const id = nextRafId++
      rafQueue.push({ id, cb })
      return id
    })
    vi.stubGlobal("cancelAnimationFrame", cancelSpy)

    const { unmount } = render(<KnowledgeTree filterType="chapter" />)
    await waitFor(() => {
      expect(document.querySelector(`[data-page-path="${ch2}"]`)).toBeTruthy()
    })

    const ch1El = document.querySelector(`[data-page-path="${ch1}"]`) as HTMLElement
    const ch2El = document.querySelector(`[data-page-path="${ch2}"]`) as HTMLElement
    vi.spyOn(ch2El, "getBoundingClientRect").mockReturnValue({
      x: 0, y: 100, width: 200, height: 40, top: 100, left: 0, right: 200, bottom: 140, toJSON: () => ({}),
    })
    Object.defineProperty(document, "elementFromPoint", {
      value: vi.fn(() => ch2El),
      configurable: true,
    })

    // Hold an adoption lease on ch1 so executeChapterReorderCore returns committed=false (hits L328 early return)
    const adoption = getChapterWriteCoordinator().beginAdoption(ch1, {})
    expect(adoption.ok).toBe(true)

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    act(() => {
      fireEvent.pointerDown(ch1El, { pointerId: 1, pointerType: "mouse", button: 0, clientX: 10, clientY: 10 })
      vi.advanceTimersByTime(350)
    })

    // Move pointer twice -> second move hits moveRafRef.current !== null coalesce; running rAF executes L452-458
    act(() => {
      dispatchPointer(window, "pointermove", { pointerId: 1, clientX: 15, clientY: 130 })
      dispatchPointer(window, "pointermove", { pointerId: 1, clientX: 15, clientY: 135 })
    })
    expect(rafQueue).toHaveLength(1)
    act(() => {
      rafQueue.shift()?.cb(16)
    })

    // Queue another rAF, finish drag via pointerup (triggers executeChapterReorder -> fenced -> L328), then invoke captured stale rAF callback (hits !dragSourceRef.current at L454)
    act(() => {
      dispatchPointer(window, "pointermove", { pointerId: 1, clientX: 15, clientY: 138 })
    })
    const staleRaf = rafQueue.shift()
    await act(async () => {
      dispatchPointer(window, "pointerup", { pointerId: 1, clientX: 15, clientY: 138 })
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(ktMocks.syncWikiFtsAfterWrite).not.toHaveBeenCalled()
    act(() => {
      staleRaf?.cb(32)
    })

    // Start another drag with pending rAF and unmount to verify cancelAnimationFrame cleanup (L374-377)
    act(() => {
      fireEvent.pointerDown(ch1El, { pointerId: 2, pointerType: "mouse", button: 0, clientX: 10, clientY: 10 })
      vi.advanceTimersByTime(350)
      dispatchPointer(window, "pointermove", { pointerId: 2, clientX: 15, clientY: 130 })
    })
    unmount()
    expect(cancelSpy).toHaveBeenCalled()
    if (adoption.ok && adoption.lease) getChapterWriteCoordinator().releaseAdoption(adoption.lease)

    // Sync path when requestAnimationFrame is undefined (L446-449)
    vi.useRealTimers()
    vi.stubGlobal("requestAnimationFrame", undefined)
    render(<KnowledgeTree filterType="chapter" />)
    await waitFor(() => {
      expect(document.querySelector(`[data-page-path="${ch1}"]`)).toBeTruthy()
    })
    const ch1SyncEl = document.querySelector(`[data-page-path="${ch1}"]`) as HTMLElement
    const ch2SyncEl = document.querySelector(`[data-page-path="${ch2}"]`) as HTMLElement
    vi.spyOn(ch2SyncEl, "getBoundingClientRect").mockReturnValue({
      x: 0, y: 100, width: 200, height: 40, top: 100, left: 0, right: 200, bottom: 140, toJSON: () => ({}),
    })
    Object.defineProperty(document, "elementFromPoint", {
      value: vi.fn(() => ch2SyncEl),
      configurable: true,
    })

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    act(() => {
      fireEvent.pointerDown(ch1SyncEl, { pointerId: 3, pointerType: "mouse", button: 0, clientX: 10, clientY: 10 })
      vi.advanceTimersByTime(350)
      dispatchPointer(window, "pointermove", { pointerId: 3, clientX: 15, clientY: 130 })
      dispatchPointer(window, "pointerup", { pointerId: 3, clientX: 15, clientY: 130 })
    })
  })
})

describe("knowledge-tree-actions wave2 uncovered branches", () => {
  it("handles empty page list, mtime cache hit/update/stale cleanup, parsePageInfo error catch, and LRU cache eviction (>2000 entries)", async () => {
    // 1. Empty pageFiles (only index.md and log.md) exercises mapWithConcurrency([]) at L57
    ktMocks.listDirectory.mockResolvedValueOnce([
      { name: "index.md", path: "/proj-empty/wiki/index.md", is_dir: false },
      { name: "log.md", path: "/proj-empty/wiki/log.md", is_dir: false },
    ])
    expect(await loadWikiTreePages("/proj-empty")).toEqual([])

    // 2. mtime cache populate -> hit -> update -> stale deletion
    const chA = "/proj-cache/wiki/chapters/ch-a.md"
    const chB = "/proj-cache/wiki/chapters/ch-b.md"
    ktMocks.readFile.mockImplementation(async (path: string) => {
      if (path === chA) return "# 第1章 甲\n正文"
      if (path === chB) return "# 第2章 乙\n正文"
      return "# 默认\n正文"
    })
    ktMocks.listDirectory.mockResolvedValueOnce([
      { name: "ch-a.md", path: chA, is_dir: false, mtime_ms: 1000 },
      { name: "ch-b.md", path: chB, is_dir: false, mtime_ms: 2000 },
    ])
    const first = await loadWikiTreePages("/proj-cache")
    expect(first).toHaveLength(2)
    expect(ktMocks.readFile).toHaveBeenCalledTimes(2)

    // Same mtime -> cache hit (0 new readFile calls)
    ktMocks.readFile.mockClear()
    ktMocks.listDirectory.mockResolvedValueOnce([
      { name: "ch-a.md", path: chA, is_dir: false, mtime_ms: 1000 },
      { name: "ch-b.md", path: chB, is_dir: false, mtime_ms: 2000 },
    ])
    const second = await loadWikiTreePages("/proj-cache")
    expect(second).toHaveLength(2)
    expect(ktMocks.readFile).not.toHaveBeenCalled()

    // Updated mtime on chA + removed chB -> hits cache update (L74) and stale cleanup (L129-133)
    ktMocks.listDirectory.mockResolvedValueOnce([
      { name: "ch-a.md", path: chA, is_dir: false, mtime_ms: 1500 },
    ])
    const third = await loadWikiTreePages("/proj-cache")
    expect(third).toHaveLength(1)
    expect(ktMocks.readFile).toHaveBeenCalledTimes(1)

    // 3. parsePageInfo throwing inside loadWikiTreePages catch (L122-126)
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    const badPath = "/proj-parse/wiki/chapters/bad.md"
    ktMocks.listDirectory.mockResolvedValueOnce([
      { name: "bad.md", path: badPath, is_dir: false, mtime_ms: 500 },
    ])
    ktMocks.readFile.mockResolvedValueOnce(undefined as unknown as string)
    const parsedErrResult = await loadWikiTreePages("/proj-parse")
    expect(parsedErrResult).toEqual([])
    expect(warnSpy).toHaveBeenCalled()

    // 4. Exceed WIKI_PAGE_CACHE_LIMIT (2000) to cover LRU eviction at L75-78
    const bulkFiles: FileNode[] = Array.from({ length: 2005 }, (_, i) => ({
      name: `c-${i + 1}.md`,
      path: `/proj-bulk/wiki/chapters/c-${i + 1}.md`,
      is_dir: false,
      mtime_ms: 100 + i,
    }))
    ktMocks.listDirectory.mockResolvedValueOnce(bulkFiles)
    ktMocks.readFile.mockResolvedValue("# 章节\n正文")
    const bulkPages = await loadWikiTreePages("/proj-bulk")
    expect(bulkPages).toHaveLength(2005)
  })

  it("logs cleanup warning when deleteFolderCore deleteFile throws", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    ktMocks.listDirectory.mockResolvedValue([])
    ktMocks.deleteFile.mockRejectedValueOnce(new Error("dir already removed"))

    const folderPath = "/proj/wiki/chapters/vol-empty"
    await deleteFolderCore({
      project: { id: "p1", name: "测试书", path: "/proj" },
      folderPath,
      sectionNodes: [{ name: "vol-empty", path: folderPath, is_dir: true, children: [] }],
      filterType: "chapter",
      selectedFile: null,
      t: fakeT,
      setArmedPath: vi.fn(),
      setDeletingPath: vi.fn(),
      setSelectedFile: vi.fn(),
      loadPages: vi.fn(async () => {}),
      setFileTree: vi.fn(),
      bumpDataVersion: vi.fn(),
    })

    expect(warnSpy).toHaveBeenCalledWith(
      "[KnowledgeTree] delete folder cleanup warning:",
      folderPath,
      "dir already removed",
    )
  })
})

describe("knowledge-tree-helpers wave2 uncovered branches", () => {
  it("covers coordinateChapterRelocation, coordinateChapterReorder, and coordinateChapterDelete edge cases", async () => {
    const ch1 = "/proj/wiki/chapters/ch-001.md"
    const ch2 = "/proj/wiki/chapters/ch-002.md"

    // 1. coordinateChapterRelocation: default intent, double markRelocated(), same from/to, rebindTaint without chapterNumber
    const sameResult = await coordinateChapterRelocation({
      kind: "tree-rename",
      fromPath: ch1,
      toPath: ch1,
      run: async ({ markRelocated }) => {
        markRelocated()
        markRelocated()
        return "same"
      },
    })
    expect(sameResult).toEqual({ status: "committed", value: "same" })

    const movedResult = await coordinateChapterRelocation({
      kind: "tree-move",
      fromPath: ch1,
      toPath: ch2,
      rebindTaint: { projectPath: "/proj" },
      run: async ({ markRelocated }) => {
        markRelocated()
        markRelocated()
        return "moved"
      },
    })
    expect(movedResult).toEqual({ status: "committed", value: "moved" })
    expect(ktMocks.rebindChapterSourceTaintInStore).toHaveBeenCalledWith("/proj", {
      oldPath: ch1,
      newPath: ch2,
    })

    // 2. coordinateChapterReorder: empty paths, fenced admission, relocated error, and rethrown non-relocated error
    const emptyReorder = await coordinateChapterReorder({
      paths: [],
      run: async () => "empty-ok",
    })
    expect(emptyReorder).toEqual({ status: "committed", value: "empty-ok" })

    const adoption = getChapterWriteCoordinator().beginAdoption(ch1, {})
    expect(adoption.ok).toBe(true)
    const fencedReorder = await coordinateChapterReorder({
      paths: [ch1],
      run: async () => "unreachable",
    })
    expect(fencedReorder).toEqual({ status: "fenced" })
    if (adoption.ok && adoption.lease) getChapterWriteCoordinator().releaseAdoption(adoption.lease)

    const relocatedReorder = await coordinateChapterReorder({
      paths: [ch1],
      run: async () => {
        throw new ChapterAdoptionUnavailableError("relocated", null)
      },
    })
    expect(relocatedReorder).toEqual({ status: "relocated" })

    await expect(
      coordinateChapterReorder({
        paths: [ch1],
        run: async () => {
          throw new Error("boom-reorder")
        },
      }),
    ).rejects.toThrow("boom-reorder")

    // 3. coordinateChapterDelete: double markDeleted(), relocated error, and rethrown non-relocated error
    const delOk = await coordinateChapterDelete({
      path: ch2,
      run: async ({ markDeleted }) => {
        markDeleted()
        markDeleted()
        return "deleted"
      },
    })
    expect(delOk).toEqual({ status: "committed", value: "deleted" })

    resetChapterWriteCoordinatorForTests()
    const delRelocated = await coordinateChapterDelete({
      path: ch2,
      run: async () => {
        throw new ChapterAdoptionUnavailableError("relocated", null)
      },
    })
    expect(delRelocated).toEqual({ status: "relocated" })

    await expect(
      coordinateChapterDelete({
        path: ch2,
        run: async () => {
          throw new Error("boom-delete")
        },
      }),
    ).rejects.toThrow("boom-delete")
  })

  it("covers parseChineseNumber edge cases and all chapterStatusDotClass branches", () => {
    expect(parseChineseNumber("十")).toBe(10)
    expect(parseChineseNumber("十五")).toBe(15)
    expect(parseChineseNumber("二十")).toBe(20)
    expect(parseChineseNumber("二十三")).toBe(23)
    expect(parseChineseNumber("X十Y")).toBe(0)

    expect(chapterStatusDotClass("final")).toBe("bg-success")
    expect(chapterStatusDotClass("revised")).toBe("bg-warning")
    expect(chapterStatusDotClass("draft")).toBe("bg-muted-foreground/60")
    expect(chapterStatusDotClass("archived")).toBe("bg-muted-foreground/30")
    expect(chapterStatusDotClass(undefined)).toBe("bg-muted-foreground/40")
  })
})
