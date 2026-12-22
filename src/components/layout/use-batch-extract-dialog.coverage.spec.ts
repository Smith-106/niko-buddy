// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, renderHook } from "@testing-library/react"
import type { TFunction } from "i18next"
import zhLocale from "@/i18n/zh.json"
import type {
  BatchBudgetLedger,
  BatchExtractBudgetPlan,
  BatchExtractQueueState,
  SnapshotScanResult,
} from "@/lib/novel/memory"
import {
  relocateDuplicateChapter,
  runBatchAcceptAction,
  runBatchStartAction,
  useBatchExtractActions,
  type BatchExtractPreviewData,
  type BatchExtractScanScope,
  type SnapshotScannerModule,
} from "./use-batch-extract-dialog"

const mocks = vi.hoisted(() => ({
  readFile: vi.fn<() => Promise<string>>(async () => "# 第1章 冲突\n正文"),
  writeFileAtomic: vi.fn<() => Promise<void>>(async () => {}),
  deleteFile: vi.fn<() => Promise<void>>(async () => {}),
  listDirectory: vi.fn<() => Promise<unknown[]>>(async () => []),
  getNextChapterNumber: vi.fn<() => Promise<number>>(async () => 4),
  invalidateChapterCache: vi.fn(),
  syncMovedFts: vi.fn(),
  getChapterWriteCoordinator: vi.fn(() => ({
    captureIntent: vi.fn(() => ({ id: 1, kind: "tree-rename", path: "/proj/wiki/chapters/ch1.md" })),
  })),
  coordinateChapterRelocation: vi.fn(async (params: {
    run: (ctx: { markRelocated: () => void }) => Promise<void>
  }) => {
    await params.run({ markRelocated: vi.fn() })
    return { status: "committed" as "committed" | "relocated" | "fenced" }
  }),
  getDirName: vi.fn((p: string) => p.slice(0, Math.max(0, p.lastIndexOf("/")))),
  getUniquePagePath: vi.fn(async (_dir: string, fileName: string) => `/proj/wiki/chapters/${fileName}`),
  parsePageInfo: vi.fn((): { title: string } | null => ({ title: "重逢" })),
  updatePageTitleContent: vi.fn((content: string, title: string, ch: number) => `# 第${ch}章 ${title}\n${content}`),
  runBatchMemoryExtraction: vi.fn(async () => ({
    taskId: "t-1",
    admitted: [1, 2],
    skippedByBudget: [],
    ledger: { budget: 20, requested: 2, admitted: 2, skipped: 0, exhausted: false },
    drafts: [],
    completed: 2,
    failed: 0,
    cancelled: false,
    errors: [] as string[],
  })),
  acceptBatchExtractionDrafts: vi.fn(async () => ({
    accepted: [{ path: "/proj/wiki/chapters/ch1.md", chapterNumber: 1, status: "verified" as const }],
    failed: [] as Array<{ path: string; chapterNumber: number; status: "uncertain"; reason: string }>,
  })),
  getBatchExtractQueue: vi.fn((): BatchExtractQueueState | null => null),
  discardBatchExtractionDrafts: vi.fn(async (): Promise<boolean> => true),
  resetCorruptBatchExtractionDrafts: vi.fn(async () => "/proj/.novel/corrupt.bak.json"),
  setAsideUncertainBatchDrafts: vi.fn(async (): Promise<boolean> => true),
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
  },
  wikiState: {
    selectedFile: "/proj/wiki/chapters/ch1.md" as string | null,
    setSelectedFile: vi.fn<(path: string) => void>(),
    setFileTree: vi.fn<(nodes: unknown[]) => void>(),
    bumpDataVersion: vi.fn(),
  },
}))

vi.mock("@/commands/fs", () => ({
  readFile: mocks.readFile,
  writeFileAtomic: mocks.writeFileAtomic,
  deleteFile: mocks.deleteFile,
  listDirectory: mocks.listDirectory,
}))

vi.mock("@/lib/novel/chapter", () => ({
  getNextChapterNumber: mocks.getNextChapterNumber,
  invalidateChapterCache: mocks.invalidateChapterCache,
}))

vi.mock("./knowledge-tree-actions", () => ({
  syncMovedFts: mocks.syncMovedFts,
}))

vi.mock("./knowledge-tree-helpers", () => ({
  coordinateChapterRelocation: mocks.coordinateChapterRelocation,
  getChapterWriteCoordinator: mocks.getChapterWriteCoordinator,
  getDirName: mocks.getDirName,
  getUniquePagePath: mocks.getUniquePagePath,
  parsePageInfo: mocks.parsePageInfo,
  updatePageTitleContent: mocks.updatePageTitleContent,
}))

vi.mock("./sidebar-panel-import", () => ({
  runBatchMemoryExtraction: mocks.runBatchMemoryExtraction,
  acceptBatchExtractionDrafts: mocks.acceptBatchExtractionDrafts,
  getBatchExtractQueue: mocks.getBatchExtractQueue,
  discardBatchExtractionDrafts: mocks.discardBatchExtractionDrafts,
  resetCorruptBatchExtractionDrafts: mocks.resetCorruptBatchExtractionDrafts,
  setAsideUncertainBatchDrafts: mocks.setAsideUncertainBatchDrafts,
}))

vi.mock("@/lib/toast", () => ({
  toast: mocks.toast,
}))

vi.mock("@/stores/wiki-store", () => ({
  useWikiStore: {
    getState: () => mocks.wikiState,
  },
}))

function lookupZhLocale(key: string): string | undefined {
  let cur: unknown = zhLocale
  for (const part of key.split(".")) {
    if (cur == null || typeof cur !== "object") return undefined
    cur = (cur as Record<string, unknown>)[part]
  }
  return typeof cur === "string" ? cur : undefined
}

const fakeT = ((key: string, opts?: Record<string, unknown> | string) => {
  if (key.startsWith("components.")) {
    const raw =
      lookupZhLocale(key) ??
      (typeof opts === "string"
        ? opts
        : typeof opts?.defaultValue === "string"
          ? opts.defaultValue
          : key)
    if (opts && typeof opts === "object") {
      return raw.replace(/\{\{(\w+)\}\}/g, (_match, name: string) =>
        opts[name] !== undefined ? String(opts[name]) : `{{${name}}}`,
      )
    }
    return raw
  }
  if (typeof opts === "string") return `${key}:${opts}`
  return opts ? `${key}:${JSON.stringify(opts)}` : key
}) as unknown as TFunction

function makeScan(overrides: Partial<SnapshotScanResult> = {}): SnapshotScanResult {
  return {
    total: 2,
    chapters: [1, 2],
    pending: [],
    errors: [],
    paths: { 1: "/proj/wiki/chapters/ch1.md" },
    ...overrides,
  }
}

function makePreview(admitted: number[] = [1, 2]): BatchExtractPreviewData {
  const plan: BatchExtractBudgetPlan = {
    budget: 20,
    admitted,
    skippedByBudget: [],
    exhausted: false,
  }
  const ledger: BatchBudgetLedger = {
    budget: 20,
    requested: admitted.length,
    admitted: admitted.length,
    skipped: 0,
    exhausted: false,
  }
  return { plan, ledger, chapters: admitted }
}

function makeQueue(overrides: Partial<BatchExtractQueueState> = {}): BatchExtractQueueState {
  return {
    projectPath: "/proj",
    status: "done",
    budget: 20,
    admitted: [1],
    skippedByBudget: [],
    drafts: [{ chapter: 1, status: "ready", updatedAt: 1000 }],
    completed: 1,
    failed: 0,
    ...overrides,
  }
}

describe("use-batch-extract-dialog branch coverage", () => {
  const originalClipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard")

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.wikiState.selectedFile = "/proj/wiki/chapters/ch1.md"
    mocks.readFile.mockResolvedValue("# 第1章 冲突\n正文")
    mocks.listDirectory.mockResolvedValue([])
    mocks.getNextChapterNumber.mockResolvedValue(4)
    mocks.getUniquePagePath.mockImplementation(async (_dir: string, fileName: string) => `/proj/wiki/chapters/${fileName}`)
    mocks.parsePageInfo.mockReturnValue({ title: "重逢" })
    mocks.coordinateChapterRelocation.mockImplementation(async (params: {
      run: (ctx: { markRelocated: () => void }) => Promise<void>
    }) => {
      await params.run({ markRelocated: vi.fn() })
      return { status: "committed" }
    })
  })

  afterEach(() => {
    if (originalClipboardDescriptor) {
      Object.defineProperty(navigator, "clipboard", originalClipboardDescriptor)
    }
  })

  it("relocateDuplicateChapter covers guards, selectedFile sync, warnings, non-committed outcomes, stale scope and errors", async () => {
    const scope: BatchExtractScanScope = { open: true, projectPath: "/proj" }
    const scanScopeRef = { current: scope }
    const setRelocatingPath = vi.fn()
    const setStatusMessage = vi.fn()
    const setScanGeneration = vi.fn()

    // Early guard when busy or scanning
    await relocateDuplicateChapter({
      projectPath: "/proj",
      filePath: "/proj/wiki/chapters/ch1.md",
      currentChapter: 1,
      scan: null,
      busy: true,
      scanning: false,
      scanScopeRef,
      setRelocatingPath,
      setStatusMessage,
      setScanGeneration,
      t: fakeT,
    })
    expect(mocks.coordinateChapterRelocation).not.toHaveBeenCalled()

    // getNextChapterNumber throws + listDirectory throws + selectedFile matches normalizedFrom -> committed
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    mocks.getNextChapterNumber.mockRejectedValueOnce(new Error("no next"))
    mocks.listDirectory.mockRejectedValueOnce(new Error("tree failed"))
    mocks.parsePageInfo.mockReturnValueOnce(null)
    await relocateDuplicateChapter({
      projectPath: "/proj",
      filePath: "/proj/wiki/chapters/ch1.md",
      currentChapter: 2,
      scan: null,
      busy: false,
      scanning: false,
      scanScopeRef,
      setRelocatingPath,
      setStatusMessage,
      setScanGeneration,
      t: fakeT,
    })
    expect(warnSpy).toHaveBeenCalledTimes(2)
    expect(mocks.wikiState.setSelectedFile).toHaveBeenCalledTimes(1)
    expect(mocks.toast.success).toHaveBeenCalledTimes(1)
    expect(setScanGeneration).toHaveBeenCalledTimes(1)
    warnSpy.mockRestore()

    // outcome relocated vs fenced, and scanScope change during relocation
    mocks.coordinateChapterRelocation.mockResolvedValueOnce({ status: "relocated" })
    await relocateDuplicateChapter({
      projectPath: "/proj",
      filePath: "/proj/wiki/chapters/ch1.md",
      currentChapter: 1,
      scan: makeScan({ excluded: { invalid: 0, nonFinal: 0, unreadable: 0, duplicateChapters: [3] } }),
      busy: false,
      scanning: false,
      scanScopeRef,
      setRelocatingPath,
      setStatusMessage,
      setScanGeneration,
      t: fakeT,
    })
    expect(mocks.toast.error).toHaveBeenLastCalledWith("该章节已发生重命名或移动，请刷新后重试")

    mocks.coordinateChapterRelocation.mockResolvedValueOnce({ status: "fenced" })
    await relocateDuplicateChapter({
      projectPath: "/proj",
      filePath: "/proj/wiki/chapters/ch1.md",
      currentChapter: 1,
      scan: makeScan(),
      busy: false,
      scanning: false,
      scanScopeRef,
      setRelocatingPath,
      setStatusMessage,
      setScanGeneration,
      t: fakeT,
    })
    expect(mocks.toast.error).toHaveBeenLastCalledWith("该章节正在被保存或采纳，请稍后重试")

    // Target path equals normalizedFrom (skips deleteFile) + stale scope after resolve
    mocks.deleteFile.mockClear()
    mocks.getUniquePagePath.mockResolvedValueOnce("/proj/wiki/chapters/ch1.md")
    mocks.coordinateChapterRelocation.mockImplementationOnce(async (params: {
      run: (ctx: { markRelocated: () => void }) => Promise<void>
    }) => {
      await params.run({ markRelocated: vi.fn() })
      scanScopeRef.current = { open: false, projectPath: "/other" }
      return { status: "committed" }
    })
    await relocateDuplicateChapter({
      projectPath: "/proj",
      filePath: "/proj/wiki/chapters/ch1.md",
      currentChapter: 1,
      scan: makeScan(),
      busy: false,
      scanning: false,
      scanScopeRef,
      setRelocatingPath,
      setStatusMessage,
      setScanGeneration,
      t: fakeT,
    })
    expect(mocks.deleteFile).not.toHaveBeenCalled()

    // Error branch when scope matches vs scope mismatches
    const activeScope: BatchExtractScanScope = { open: true, projectPath: "/proj" }
    scanScopeRef.current = activeScope
    mocks.readFile.mockRejectedValueOnce(new Error("read boom"))
    await relocateDuplicateChapter({
      projectPath: "/proj",
      filePath: "/proj/wiki/chapters/ch1.md",
      currentChapter: 1,
      scan: makeScan(),
      busy: false,
      scanning: false,
      scanScopeRef,
      setRelocatingPath,
      setStatusMessage,
      setScanGeneration,
      t: fakeT,
    })
    expect(mocks.toast.error).toHaveBeenCalled()
    expect(setRelocatingPath).toHaveBeenLastCalledWith(null)

    setRelocatingPath.mockClear()
    mocks.readFile.mockImplementationOnce(async () => {
      scanScopeRef.current = { open: false, projectPath: "/proj" }
      throw new Error("stale boom")
    })
    await relocateDuplicateChapter({
      projectPath: "/proj",
      filePath: "/proj/wiki/chapters/ch1.md",
      currentChapter: 1,
      scan: makeScan(),
      busy: false,
      scanning: false,
      scanScopeRef,
      setRelocatingPath,
      setStatusMessage,
      setScanGeneration,
      t: fakeT,
    })
    expect(setRelocatingPath).toHaveBeenCalledTimes(1)
  })

  it("runBatchStartAction and runBatchAcceptAction cover early returns, outcome variants, rescan errors and stale scope", async () => {
    const scope: BatchExtractScanScope = { open: true, projectPath: "/proj" }
    const scanScopeRef = { current: scope }
    const setPendingConfirm = vi.fn()
    const setStatusMessage = vi.fn()
    const setRunning = vi.fn()
    const setQueue = vi.fn()
    const setScan = vi.fn()
    const setScanError = vi.fn()
    const setScanning = vi.fn()

    // Guards
    await runBatchStartAction({
      projectPath: "/proj",
      preview: null,
      busy: false,
      readyCount: 0,
      uncertainCount: 0,
      budget: 20,
      scan: null,
      scanScopeRef,
      setPendingConfirm,
      setStatusMessage,
      setRunning,
      setQueue,
      t: fakeT,
    })
    await runBatchStartAction({
      projectPath: "/proj",
      preview: makePreview([]),
      busy: false,
      readyCount: 0,
      uncertainCount: 0,
      budget: 20,
      scan: null,
      scanScopeRef,
      setPendingConfirm,
      setStatusMessage,
      setRunning,
      setQueue,
      t: fakeT,
    })
    expect(mocks.runBatchMemoryExtraction).not.toHaveBeenCalled()

    // Success (failed === 0 & cancelled === false -> toast.success), scan null
    await runBatchStartAction({
      projectPath: "/proj",
      preview: makePreview([1, 2]),
      busy: false,
      readyCount: 0,
      uncertainCount: 0,
      budget: 20,
      scan: null,
      scanScopeRef,
      setPendingConfirm,
      setStatusMessage,
      setRunning,
      setQueue,
      t: fakeT,
    })
    expect(mocks.toast.success).toHaveBeenCalledTimes(1)

    // Cancelled & failed > 0 -> toast.info
    mocks.runBatchMemoryExtraction.mockResolvedValueOnce({
      taskId: "t-2",
      admitted: [1],
      skippedByBudget: [],
      ledger: { budget: 20, requested: 1, admitted: 1, skipped: 0, exhausted: false },
      drafts: [],
      completed: 0,
      failed: 0,
      cancelled: true,
      errors: [],
    })
    await runBatchStartAction({
      projectPath: "/proj",
      preview: makePreview([1]),
      busy: false,
      readyCount: 0,
      uncertainCount: 0,
      budget: 20,
      scan: makeScan(),
      scanScopeRef,
      setPendingConfirm,
      setStatusMessage,
      setRunning,
      setQueue,
      t: fakeT,
    })
    mocks.runBatchMemoryExtraction.mockResolvedValueOnce({
      taskId: "t-3",
      admitted: [1, 2],
      skippedByBudget: [],
      ledger: { budget: 20, requested: 2, admitted: 2, skipped: 0, exhausted: false },
      drafts: [],
      completed: 1,
      failed: 1,
      cancelled: false,
      errors: ["err"],
    })
    await runBatchStartAction({
      projectPath: "/proj",
      preview: makePreview([1, 2]),
      busy: false,
      readyCount: 0,
      uncertainCount: 0,
      budget: 20,
      scan: makeScan(),
      scanScopeRef,
      setPendingConfirm,
      setStatusMessage,
      setRunning,
      setQueue,
      t: fakeT,
    })
    expect(mocks.toast.info).toHaveBeenCalledTimes(2)

    // Error with fresh scope vs stale scope
    mocks.runBatchMemoryExtraction.mockRejectedValueOnce(new Error("batch fail"))
    await runBatchStartAction({
      projectPath: "/proj",
      preview: makePreview([1]),
      busy: false,
      readyCount: 0,
      uncertainCount: 0,
      budget: 20,
      scan: makeScan(),
      scanScopeRef,
      setPendingConfirm,
      setStatusMessage,
      setRunning,
      setQueue,
      t: fakeT,
    })
    expect(mocks.toast.error).toHaveBeenCalled()

    setRunning.mockClear()
    mocks.runBatchMemoryExtraction.mockImplementationOnce(async () => {
      scanScopeRef.current = { open: false, projectPath: "/proj" }
      throw new Error("stale fail")
    })
    await runBatchStartAction({
      projectPath: "/proj",
      preview: makePreview([1]),
      busy: false,
      readyCount: 0,
      uncertainCount: 0,
      budget: 20,
      scan: makeScan(),
      scanScopeRef,
      setPendingConfirm,
      setStatusMessage,
      setRunning,
      setQueue,
      t: fakeT,
    })
    expect(setRunning).toHaveBeenCalledTimes(1)

    // runBatchAcceptAction checks
    const freshScope: BatchExtractScanScope = { open: true, projectPath: "/proj" }
    scanScopeRef.current = freshScope
    const scannerMock = {
      scanFinalChapterBackfill: vi.fn(async () => makeScan()),
    } as unknown as SnapshotScannerModule
    const scannerRef = { current: scannerMock as SnapshotScannerModule | null }

    // Guard when readyCount === 0
    await runBatchAcceptAction({
      projectPath: "/proj",
      busy: false,
      scanning: false,
      readyCount: 0,
      queue: makeQueue(),
      scannerRef,
      scanScopeRef,
      scopeAtStart: freshScope,
      setPendingConfirm,
      setStatusMessage,
      setRunning,
      setQueue,
      setScan,
      setScanError,
      setScanning,
      t: fakeT,
    })
    expect(mocks.acceptBatchExtractionDrafts).not.toHaveBeenCalled()

    // Failed items -> toast.info, scanner throws -> setScanError
    mocks.acceptBatchExtractionDrafts.mockResolvedValueOnce({
      accepted: [],
      failed: [{ path: "/p", chapterNumber: 1, status: "uncertain", reason: "io" }],
    })
    vi.mocked(scannerMock.scanFinalChapterBackfill).mockRejectedValueOnce(new Error("rescan err"))
    await runBatchAcceptAction({
      projectPath: "/proj",
      busy: false,
      scanning: false,
      readyCount: 1,
      queue: makeQueue(),
      scannerRef,
      scanScopeRef,
      scopeAtStart: freshScope,
      setPendingConfirm,
      setStatusMessage,
      setRunning,
      setQueue,
      setScan,
      setScanError,
      setScanning,
      t: fakeT,
    })
    expect(setScanError).toHaveBeenCalledWith("rescan err")

    // Zero accepted & zero failed -> toast.info; null scannerRef
    mocks.acceptBatchExtractionDrafts.mockResolvedValueOnce({ accepted: [], failed: [] })
    await runBatchAcceptAction({
      projectPath: "/proj",
      busy: false,
      scanning: false,
      readyCount: 1,
      queue: makeQueue(),
      scannerRef: { current: null },
      scanScopeRef,
      scopeAtStart: freshScope,
      setPendingConfirm,
      setStatusMessage,
      setRunning,
      setQueue,
      setScan,
      setScanError,
      setScanning,
      t: fakeT,
    })
    expect(mocks.toast.info).toHaveBeenCalled()

    // accept throws + stale scope during rescan
    mocks.acceptBatchExtractionDrafts.mockRejectedValueOnce(new Error("accept fail"))
    await runBatchAcceptAction({
      projectPath: "/proj",
      busy: false,
      scanning: false,
      readyCount: 1,
      queue: makeQueue(),
      scannerRef,
      scanScopeRef,
      scopeAtStart: freshScope,
      setPendingConfirm,
      setStatusMessage,
      setRunning,
      setQueue,
      setScan,
      setScanError,
      setScanning,
      t: fakeT,
    })
    expect(mocks.toast.error).toHaveBeenCalled()

    setQueue.mockClear()
    mocks.acceptBatchExtractionDrafts.mockImplementationOnce(async () => {
      scanScopeRef.current = { open: false, projectPath: "/proj" }
      return { accepted: [], failed: [] }
    })
    await runBatchAcceptAction({
      projectPath: "/proj",
      busy: false,
      scanning: false,
      readyCount: 1,
      queue: makeQueue(),
      scannerRef,
      scanScopeRef,
      scopeAtStart: freshScope,
      setPendingConfirm,
      setStatusMessage,
      setRunning,
      setQueue,
      setScan,
      setScanError,
      setScanning,
      t: fakeT,
    })
    expect(setQueue).not.toHaveBeenCalled()
  })

  it("useBatchExtractActions covers discard, setAside, resetCorruptArtifact, start, accept, locate and copyReceipts", async () => {
    const scope: BatchExtractScanScope = { open: true, projectPath: "/proj" }
    const scanScopeRef = { current: scope }
    const onClose = vi.fn()
    const setScan = vi.fn()
    const setScanError = vi.fn()
    const setScanning = vi.fn()
    const setRelocatingPath = vi.fn()
    const setRunning = vi.fn()
    const setPendingConfirm = vi.fn()
    const setScanGeneration = vi.fn()
    const setQueue = vi.fn()
    const setStatusMessage = vi.fn()
    const scannerRef = { current: null as SnapshotScannerModule | null }

    const writeText = vi.fn(async () => {})
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    })

    const { result, rerender } = renderHook(
      (props: { busy: boolean; readyCount: number; uncertainCount: number; corruptFingerprint: string | null }) =>
        useBatchExtractActions({
          projectPath: "/proj",
          onClose,
          scan: makeScan(),
          preview: makePreview([1]),
          queue: makeQueue(),
          budget: 20,
          busy: props.busy,
          scanning: false,
          readyCount: props.readyCount,
          uncertainCount: props.uncertainCount,
          corruptFingerprint: props.corruptFingerprint,
          outcomes: [{ path: "/proj/wiki/chapters/ch1.md", chapterNumber: 1, status: "uncertain", reason: "conflict" }],
          scannerRef,
          scanScopeRef,
          setScan,
          setScanError,
          setScanning,
          setRelocatingPath,
          setRunning,
          setPendingConfirm,
          setScanGeneration,
          setQueue,
          setStatusMessage,
          t: fakeT,
        }),
      { initialProps: { busy: false, readyCount: 1, uncertainCount: 1, corruptFingerprint: "fp-1" as string | null } },
    )

    // Locate
    act(() => {
      result.current.handleLocateDuplicate("/proj/wiki/chapters/ch1.md")
    })
    expect(mocks.wikiState.setSelectedFile).toHaveBeenCalled()
    expect(onClose).toHaveBeenCalled()

    // Start & Accept wrappers
    await act(async () => {
      await result.current.handleStart()
      await result.current.handleAccept()
    })

    // Discard: changed true vs false vs error vs stale scope
    mocks.discardBatchExtractionDrafts.mockResolvedValueOnce(false)
    await act(async () => {
      await result.current.handleDiscard()
    })
    expect(setStatusMessage).toHaveBeenCalledWith("extract.batchQueueChanged")

    mocks.discardBatchExtractionDrafts.mockRejectedValueOnce(new Error("discard err"))
    await act(async () => {
      await result.current.handleDiscard()
    })
    expect(setStatusMessage).toHaveBeenLastCalledWith(expect.stringContaining("discard err"))

    // Reset corrupt: success, stale scope, error, and guard when fingerprint null
    await act(async () => {
      await result.current.handleResetCorruptArtifact()
    })
    expect(mocks.toast.success).toHaveBeenCalled()
    expect(setScanGeneration).toHaveBeenCalled()

    mocks.resetCorruptBatchExtractionDrafts.mockRejectedValueOnce(new Error("corrupt err"))
    await act(async () => {
      await result.current.handleResetCorruptArtifact()
    })
    expect(setScanError).toHaveBeenCalledWith("corrupt err")

    // Stale scope during resetCorrupt and setAside
    const activeScope: BatchExtractScanScope = { open: true, projectPath: "/proj" }
    scanScopeRef.current = activeScope
    mocks.resetCorruptBatchExtractionDrafts.mockImplementationOnce(async () => {
      scanScopeRef.current = { open: false, projectPath: "/proj" }
      return "/bak"
    })
    await act(async () => {
      await result.current.handleResetCorruptArtifact()
    })

    scanScopeRef.current = activeScope
    mocks.setAsideUncertainBatchDrafts.mockResolvedValueOnce(true)
    await act(async () => {
      await result.current.handleSetAside()
    })
    expect(setStatusMessage).toHaveBeenLastCalledWith("extract.batchSetAsideDone")

    scanScopeRef.current = activeScope
    mocks.setAsideUncertainBatchDrafts.mockImplementationOnce(async () => {
      scanScopeRef.current = { open: false, projectPath: "/proj" }
      return true
    })
    await act(async () => {
      await result.current.handleSetAside()
    })

    // Guards: readyCount === 0, uncertainCount === 0, corruptFingerprint === null
    scanScopeRef.current = activeScope
    rerender({ busy: false, readyCount: 0, uncertainCount: 0, corruptFingerprint: null })
    mocks.discardBatchExtractionDrafts.mockClear()
    mocks.setAsideUncertainBatchDrafts.mockClear()
    mocks.resetCorruptBatchExtractionDrafts.mockClear()
    await act(async () => {
      await result.current.handleDiscard()
      await result.current.handleSetAside()
      await result.current.handleResetCorruptArtifact()
    })
    expect(mocks.discardBatchExtractionDrafts).not.toHaveBeenCalled()
    expect(mocks.setAsideUncertainBatchDrafts).not.toHaveBeenCalled()
    expect(mocks.resetCorruptBatchExtractionDrafts).not.toHaveBeenCalled()

    // Copy receipts: success & error
    await act(async () => {
      await result.current.handleCopyReceipts()
    })
    expect(setStatusMessage).toHaveBeenLastCalledWith("extract.batchReceiptsCopied")

    writeText.mockRejectedValueOnce(new Error("clipboard denied"))
    await act(async () => {
      await result.current.handleCopyReceipts()
    })
    expect(setStatusMessage).toHaveBeenLastCalledWith(expect.stringContaining("clipboard denied"))
  })
})
