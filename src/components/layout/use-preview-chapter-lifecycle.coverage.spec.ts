// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, renderHook, waitFor } from "@testing-library/react"
import type { TFunction } from "i18next"
import {
  ChapterAdoptionUnavailableError,
  createChapterWriteCoordinator,
  type ChapterAdoptionLease,
} from "./preview-panel-helpers"
import {
  usePreviewChapterLifecycle,
  type PreviewPanelWriteGateSnapshot,
  type UsePreviewChapterLifecycleParams,
} from "./use-preview-chapter-lifecycle"

const mocks = vi.hoisted(() => ({
  wikiState: {
    selectedFile: "/proj/wiki/chapters/第1章.md" as string | null,
    setSelectedFile: vi.fn<(path: string | null) => void>(),
  },
  readFile: vi.fn<() => Promise<string>>(async () => "# 第1章 启程\n正文内容"),
  writeFileAtomic: vi.fn<() => Promise<void>>(async () => {}),
  deleteFile: vi.fn<() => Promise<void>>(async () => {}),
  listDirectory: vi.fn<() => Promise<unknown[]>>(async () => []),
  fileExists: vi.fn<() => Promise<boolean>>(async () => false),
  syncWikiFtsAfterWrite: vi.fn(async () => {}),
  syncWikiFtsAfterDelete: vi.fn(async () => {}),
}))

vi.mock("@/stores/wiki-store", () => ({
  useWikiStore: {
    getState: () => mocks.wikiState,
  },
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    readFile: mocks.readFile,
    writeFileAtomic: mocks.writeFileAtomic,
    deleteFile: mocks.deleteFile,
    listDirectory: mocks.listDirectory,
    fileExists: mocks.fileExists,
  }
})

vi.mock("@/lib/wiki-fts-sync", () => ({
  syncWikiFtsAfterWrite: mocks.syncWikiFtsAfterWrite,
  syncWikiFtsAfterDelete: mocks.syncWikiFtsAfterDelete,
}))

const fakeT = ((key: string, fallback?: string) => fallback ?? key) as unknown as TFunction

function makeParams(
  coordinator: ReturnType<typeof createChapterWriteCoordinator>,
  overrides: Partial<UsePreviewChapterLifecycleParams> = {},
): UsePreviewChapterLifecycleParams {
  return {
    adoptionLeaseRef: { current: null },
    adoptionRefreshPath: "",
    adoptionRefreshToken: 0,
    adoptionRefreshTokenRef: { current: 0 },
    adoptionStartsRef: {
      current: new Map<
        ChapterAdoptionLease,
        {
          snapshot: PreviewPanelWriteGateSnapshot | null
          admittedTail: Promise<void>
          handedOff: boolean
        }
      >(),
    },
    bumpDataVersion: vi.fn(),
    chapterTitleInputRef: {
      current: {
        path: null,
        draft: "",
        editing: false,
        dirty: false,
        revision: 0,
      },
    },
    clearFinalChapterSaveForPath: vi.fn(),
    committedInputPathRef: { current: mocks.wikiState.selectedFile },
    deAiAbortRef: { current: null },
    deAiGenerationRef: { current: 0 },
    fileContent: "# 第1章 启程\n正文内容",
    finalChapterSave: null,
    loadGenerationRef: { current: 0 },
    loadedFilePathRef: { current: mocks.wikiState.selectedFile },
    loadedPathSeqRef: { current: null },
    loadingGuardWaitersRef: { current: [] },
    mountedRef: { current: true },
    observedSeqFor: () => 0,
    project: { id: "p1", name: "测试", path: "/proj" },
    recoveredInputRef: { current: null },
    recoveryReloadToken: 0,
    saveTimerRef: { current: null },
    selectedFile: mocks.wikiState.selectedFile,
    setChapterTitleDraft: vi.fn(),
    setChapterTitleEditing: vi.fn(),
    setDeAiPreviewOpen: vi.fn(),
    setDeAiProcessing: vi.fn(),
    setFileContent: vi.fn(),
    setFileTree: vi.fn(),
    setLoadedFilePath: vi.fn(),
    setRecoveryReloadToken: vi.fn(),
    setSaveStatus: vi.fn(),
    setSelectionTransformOpen: vi.fn(),
    setShowCognition: vi.fn(),
    setShowPersona: vi.fn(),
    showCognition: false,
    showPersona: false,
    t: fakeT,
    tRef: { current: fakeT },
    writeCoordinator: coordinator,
    writeOwnerRef: { current: {} },
    ...overrides,
  }
}

describe("usePreviewChapterLifecycle branch coverage", () => {
  const originalVisibilityStateDescriptor = Object.getOwnPropertyDescriptor(document, "visibilityState")

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.wikiState.setSelectedFile.mockReset()
    mocks.wikiState.selectedFile = "/proj/wiki/chapters/第1章.md"
    mocks.readFile.mockReset()
    mocks.readFile.mockResolvedValue("---\ntitle: 第1章 启程\nchapter_number: 1\n---\n\n# 第1章 启程\n正文内容")
    mocks.writeFileAtomic.mockReset()
    mocks.writeFileAtomic.mockResolvedValue(undefined)
    mocks.deleteFile.mockReset()
    mocks.deleteFile.mockResolvedValue(undefined)
    mocks.listDirectory.mockReset()
    mocks.listDirectory.mockResolvedValue([])
    mocks.fileExists.mockReset()
    mocks.fileExists.mockResolvedValue(false)
    mocks.syncWikiFtsAfterWrite.mockReset()
    mocks.syncWikiFtsAfterWrite.mockResolvedValue(undefined)
    mocks.syncWikiFtsAfterDelete.mockReset()
    mocks.syncWikiFtsAfterDelete.mockResolvedValue(undefined)
  })

  afterEach(() => {
    vi.useRealTimers()
    if (originalVisibilityStateDescriptor) {
      Object.defineProperty(document, "visibilityState", originalVisibilityStateDescriptor)
    } else {
      delete (document as { visibilityState?: DocumentVisibilityState }).visibilityState
    }
  })

  it("covers setTitleInput sync, restoreRecovery branches, writeGate begin/abort and release events", async () => {
    const coordinator = createChapterWriteCoordinator()
    const path = "/proj/wiki/chapters/第1章.md"
    mocks.wikiState.selectedFile = path
    const params = makeParams(coordinator, { selectedFile: path })

    const { result, rerender, unmount } = renderHook(
      (p: UsePreviewChapterLifecycleParams) => usePreviewChapterLifecycle(p),
      { initialProps: params },
    )

    await waitFor(() => {
      expect(params.setLoadedFilePath).toHaveBeenCalledWith(path)
    })

    // setTitleInput with userIntent and existing non-fenced recovery: drop when !editing & !buffer vs retain when editing
    coordinator.retainRecovery({
      path,
      buffer: undefined,
      titleDraft: "旧标题",
      titleEditing: true,
    })
    act(() => {
      result.current.setTitleInput("新标题", true, true)
    })
    expect(coordinator.peekRecovery(path)?.titleDraft).toBe("新标题")

    act(() => {
      result.current.setTitleInput("", false, true)
    })
    expect(coordinator.peekRecovery(path)).toBeNull()

    // Non-chapter restoreRecovery (restoredDisplayTitle = "") with adoptionCommitted true & false
    const readmePath = "/proj/README.md"
    mocks.wikiState.selectedFile = readmePath
    rerender(makeParams(coordinator, { selectedFile: readmePath, setSaveStatus: params.setSaveStatus }))
    await waitFor(() => {
      expect(mocks.readFile).toHaveBeenCalledWith(readmePath)
    })

    act(() => {
      result.current.restoreRecovery({
        path: readmePath,
        titleDraft: "自定义",
        titleEditing: true,
        adoptionCommitted: true,
      })
    })
    expect(params.setSaveStatus).toHaveBeenCalled()

    act(() => {
      result.current.restoreRecovery({
        path: readmePath,
        titleDraft: "未确认",
        titleEditing: false,
        adoptionCommitted: false,
      })
    })

    // writeGate.begin when already busy -> blocked, plus abort branches
    mocks.wikiState.selectedFile = path
    params.committedInputPathRef.current = path
    rerender(makeParams(coordinator, {
      selectedFile: path,
      committedInputPathRef: params.committedInputPathRef,
      adoptionLeaseRef: params.adoptionLeaseRef,
      adoptionStartsRef: params.adoptionStartsRef,
      loadingGuardWaitersRef: params.loadingGuardWaitersRef,
      mountedRef: params.mountedRef,
      saveTimerRef: params.saveTimerRef,
      setSaveStatus: params.setSaveStatus,
    }))
    await waitFor(() => {
      expect(mocks.readFile).toHaveBeenCalledWith(path)
    })

    // Simulate committed input awaiting loading guard resolution inside begin
    const beginPromise = result.current.writeGate.begin(path)
    await waitFor(() => {
      expect(params.loadingGuardWaitersRef.current.length).toBeGreaterThan(0)
    })
    // User updates title & content while waiting before DOM commit
    act(() => {
      result.current.setTitleInput("编排中标题", true, true)
    })
    // Second begin on same path while first holds lease -> blocked/busy
    const secondBegin = await result.current.writeGate.begin(path)
    expect(secondBegin).toEqual({ status: "blocked", reason: "busy" })

    // Resolve DOM guard waiters -> first begin returns ready
    for (const w of params.loadingGuardWaitersRef.current) w.resolve()
    params.loadingGuardWaitersRef.current = []
    const start1 = await beginPromise
    expect(start1.status).toBe("ready")

    // Abort restores recovery & ignores blocked start
    act(() => {
      result.current.writeGate.abort(secondBegin)
      result.current.writeGate.abort(start1)
    })

    // Coordinator lease & release events (orphaned lease + recovery reload token + restoreRecovery)
    const owner2 = {}
    const lease2 = coordinator.beginAdoption(path, owner2)
    expect(lease2.ok).toBe(true)
    if (lease2.ok && lease2.lease) {
      params.adoptionStartsRef.current.set(lease2.lease, {
        snapshot: null,
        admittedTail: lease2.admittedTail,
        handedOff: false,
      })
      params.adoptionLeaseRef.current = lease2.lease
      coordinator.releaseAdoption(lease2.lease)
    }

    // Begin another lease where unmount/cancel triggers cancelled branch
    const pendingLeasePromise = result.current.writeGate.begin(path)
    await waitFor(() => {
      expect(params.loadingGuardWaitersRef.current.length).toBeGreaterThan(0)
    })
    params.mountedRef.current = false
    for (const w of params.loadingGuardWaitersRef.current) w.resolve()
    const cancelledStart = await pendingLeasePromise
    expect(cancelledStart).toEqual({ status: "blocked", reason: "cancelled" })

    // Active timer cleared on unmount & writeGate abort with null lease ready snapshot
    params.saveTimerRef.current = setTimeout(() => {}, 5000)
    act(() => {
      result.current.writeGate.abort({
        status: "ready",
        lease: null,
        snapshot: { path, buffer: "draft", titleDraft: "t", titleEditing: false },
      })
    })
    unmount()
  })

  it("covers commitChapter relocation, tree warning, final-save recovery drop, failure and leave-flush errors", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    const coordinator = createChapterWriteCoordinator()
    const path = "/proj/wiki/chapters/第1章.md"
    mocks.wikiState.selectedFile = path
    mocks.readFile.mockResolvedValue("---\ntitle: 第1章 启程\nchapter_number: 1\n---\n\n# 第1章 启程\n正文内容")

    const params = makeParams(coordinator, { selectedFile: path })
    const { result, rerender, unmount } = renderHook(
      (p: UsePreviewChapterLifecycleParams) => usePreviewChapterLifecycle(p),
      { initialProps: params },
    )
    await waitFor(() => {
      expect(params.setLoadedFilePath).toHaveBeenCalledWith(path)
    })

    // commitChapter with relocation (title changed -> new canonical path) + listDirectory failure warning
    mocks.listDirectory.mockRejectedValueOnce(new Error("list warn"))
    coordinator.retainRecovery({ path, buffer: "draft", titleDraft: "t", titleEditing: false })
    params.saveTimerRef.current = setTimeout(() => {}, 5000)
    const intentTitle = coordinator.captureIntent("title", path, 0)
    const relocatedRes = await result.current.commitChapter(
      intentTitle,
      path,
      "---\ntitle: 第1章 改名后\nchapter_number: 1\n---\n\n# 第1章 改名后\n新正文",
    )
    expect(relocatedRes.status).toBe("committed")
    expect(warnSpy).toHaveBeenCalledWith("章节目录刷新失败:", expect.stringContaining("list warn"))

    // commitChapter fenced when adoption holds lock
    const relocatedPath = relocatedRes.status === "committed" ? relocatedRes.targetPath : path
    mocks.wikiState.selectedFile = relocatedPath
    const externalBegin = coordinator.beginAdoption(relocatedPath, {})
    expect(externalBegin.ok).toBe(true)
    const intentFenced = coordinator.captureIntent("debounce-save", relocatedPath, 0)
    const fencedRes = await result.current.commitChapter(intentFenced, relocatedPath, "正文")
    expect(fencedRes.status).toBe("fenced")
    if (externalBegin.ok && externalBegin.lease) coordinator.releaseAdoption(externalBegin.lease)

    // commitChapter failure inside writeFileAtomic -> status failed
    mocks.writeFileAtomic.mockRejectedValueOnce(new Error("write broken"))
    const intentFail = coordinator.captureIntent("final-save", relocatedPath, 0)
    const failRes = await result.current.commitChapter(intentFail, relocatedPath, "正文")
    expect(failRes.status).toBe("failed")

    // Leave flush error path: relocated chapter (skip) + failed write during chapter switch
    const otherChapter = "/proj/wiki/chapters/第2章.md"
    mocks.wikiState.selectedFile = otherChapter
    rerender(makeParams(coordinator, {
      selectedFile: otherChapter,
      committedInputPathRef: params.committedInputPathRef,
      mountedRef: params.mountedRef,
      setSaveStatus: params.setSaveStatus,
      setLoadedFilePath: params.setLoadedFilePath,
      saveTimerRef: params.saveTimerRef,
    }))
    await waitFor(() => {
      expect(params.setLoadedFilePath).toHaveBeenCalledWith(otherChapter)
    })

    // Make leave-flush run on switch away from otherChapter with modified content & failing write
    act(() => {
      params.mountedRef.current = true
      params.committedInputPathRef.current = otherChapter
      result.current.handleSave("# 第2章\n改动后未落盘正文", true)
    })
    mocks.writeFileAtomic.mockRejectedValueOnce(new Error("leave flush fail"))
    mocks.wikiState.selectedFile = "/proj/README.md"
    rerender(makeParams(coordinator, {
      selectedFile: "/proj/README.md",
      committedInputPathRef: params.committedInputPathRef,
      mountedRef: params.mountedRef,
      setSaveStatus: params.setSaveStatus,
      setLoadedFilePath: params.setLoadedFilePath,
      saveTimerRef: params.saveTimerRef,
    }))
    await waitFor(() => {
      expect(errSpy).toHaveBeenCalledWith("切换章节前同步文件失败:", expect.any(Error))
    })

    // ChapterAdoptionUnavailableError("relocated") inside leave-flush is ignored silently
    errSpy.mockClear()
    const ch3 = "/proj/wiki/chapters/第3章.md"
    mocks.wikiState.selectedFile = ch3
    rerender(makeParams(coordinator, {
      selectedFile: ch3,
      committedInputPathRef: params.committedInputPathRef,
      mountedRef: params.mountedRef,
      setSaveStatus: params.setSaveStatus,
      setLoadedFilePath: params.setLoadedFilePath,
      saveTimerRef: params.saveTimerRef,
    }))
    await waitFor(() => {
      expect(params.setLoadedFilePath).toHaveBeenCalledWith(ch3)
    })
    act(() => {
      result.current.fileContentRef.current = "# 第3章\n未落盘内容"
    })
    const writeCallsBefore = mocks.writeFileAtomic.mock.calls.length
    mocks.writeFileAtomic.mockRejectedValueOnce(new ChapterAdoptionUnavailableError("relocated"))
    mocks.wikiState.selectedFile = null
    rerender(makeParams(coordinator, {
      selectedFile: null,
      committedInputPathRef: params.committedInputPathRef,
      mountedRef: params.mountedRef,
      setSaveStatus: params.setSaveStatus,
      setLoadedFilePath: params.setLoadedFilePath,
      saveTimerRef: params.saveTimerRef,
    }))
    await waitFor(() => {
      expect(mocks.writeFileAtomic.mock.calls.length).toBeGreaterThan(writeCallsBefore)
      expect(params.setSaveStatus).toHaveBeenLastCalledWith("")
    })
    expect(errSpy).not.toHaveBeenCalled()

    unmount()
    errSpy.mockRestore()
    warnSpy.mockRestore()
  })

  it("covers scheduleSave errors, handleSave guards, visibilitychange, adoption refresh, and coordinator tail rejection", async () => {
    const coordinator = createChapterWriteCoordinator()
    const path = "/proj/wiki/chapters/第1章.md"
    mocks.wikiState.selectedFile = path
    mocks.readFile.mockResolvedValue("# 第1章\n初始正文")

    const params = makeParams(coordinator, {
      selectedFile: path,
      showCognition: true,
      showPersona: true,
    })

    const { result, rerender, unmount } = renderHook(
      (p: UsePreviewChapterLifecycleParams) => usePreviewChapterLifecycle(p),
      { initialProps: params },
    )
    await waitFor(() => {
      expect(params.setLoadedFilePath).toHaveBeenCalledWith(path)
    })

    // Esc key closes persona then cognition
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))
    })
    expect(params.setShowPersona).toHaveBeenCalledWith(false)
    rerender(makeParams(coordinator, { selectedFile: path, showPersona: false, showCognition: true, setShowCognition: params.setShowCognition, setShowPersona: params.setShowPersona }))
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))
    })
    expect(params.setShowCognition).toHaveBeenCalledWith(false)

    // visibilitychange hidden triggers flush
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" })
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"))
    })

    // handleSave with matching recoveredBuffer & !explicitSave -> early return, and when fenced -> early return
    coordinator.retainRecovery({
      path,
      buffer: "# 第1章\n初始正文",
      titleDraft: "",
      titleEditing: false,
    })
    act(() => {
      result.current.handleSave("# 第1章\n初始正文", false)
    })

    // handleSave while lease held (isFenced) -> returns after updating snapshot buffer
    const leaseRes = coordinator.beginAdoption(path, {})
    expect(leaseRes.ok).toBe(true)
    if (leaseRes.ok && leaseRes.lease) {
      params.adoptionStartsRef.current.set(leaseRes.lease, {
        snapshot: { path, buffer: "old", titleDraft: "", titleEditing: false },
        admittedTail: leaseRes.admittedTail,
        handedOff: false,
      })
      act(() => {
        result.current.handleSave("# 第1章\n栅栏中编辑", true)
      })
      coordinator.releaseAdoption(leaseRes.lease)
    }

    // adoptionRefreshToken mismatch (other path) vs same-file refresh with read error + recovery retain
    rerender(makeParams(coordinator, {
      selectedFile: path,
      adoptionRefreshToken: 1,
      adoptionRefreshPath: "/proj/wiki/chapters/第9章.md",
      adoptionRefreshTokenRef: params.adoptionRefreshTokenRef,
      committedInputPathRef: params.committedInputPathRef,
      mountedRef: params.mountedRef,
      writeOwnerRef: params.writeOwnerRef,
      setSaveStatus: params.setSaveStatus,
      setLoadedFilePath: params.setLoadedFilePath,
    }))

    // scheduleSave debounce error (fake timers just for handleSave -> 1000ms)
    vi.useFakeTimers()
    coordinator.dropRecovery(path)
    mocks.writeFileAtomic.mockRejectedValueOnce(new Error("debounce write err"))
    act(() => {
      result.current.handleSave("# 第1章\n触发定时器失败正文", true)
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1100)
    })
    expect(params.setSaveStatus).toHaveBeenCalledWith(expect.stringContaining("debounce write err"))
    vi.useRealTimers()

    // tailOf rejection triggers load().catch setSaveStatus
    vi.spyOn(coordinator, "tailOf").mockRejectedValueOnce(new Error("tail failure"))
    rerender(makeParams(coordinator, {
      selectedFile: path,
      recoveryReloadToken: 2,
      setSaveStatus: params.setSaveStatus,
      tRef: params.tRef,
    }))
    await waitFor(() => {
      expect(params.setSaveStatus).toHaveBeenCalledWith(expect.stringContaining("tail failure"))
    })

    // Binary file path short-circuits before load()
    const binPath = "/proj/assets/cover.png"
    mocks.wikiState.selectedFile = binPath
    rerender(makeParams(coordinator, {
      selectedFile: binPath,
      setLoadedFilePath: params.setLoadedFilePath,
    }))
    expect(params.setLoadedFilePath).toHaveBeenCalledWith(binPath)

    // Recover writeRecovery fallback branch on null selectedFile unmount
    unmount()
  })
})
