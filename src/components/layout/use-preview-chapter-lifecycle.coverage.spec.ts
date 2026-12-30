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
import { toast } from "@/lib/toast"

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
  clearChapterUndoHistory: vi.fn(),
}))

vi.mock("@/components/editor/writing-undo-history", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/editor/writing-undo-history")>()
  return {
    ...actual,
    clearChapterUndoHistory: mocks.clearChapterUndoHistory,
  }
})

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
    showCognition: false,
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
    })

    const { result, rerender, unmount } = renderHook(
      (p: UsePreviewChapterLifecycleParams) => usePreviewChapterLifecycle(p),
      { initialProps: params },
    )
    await waitFor(() => {
      expect(params.setLoadedFilePath).toHaveBeenCalledWith(path)
    })

    // Esc key closes cognition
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

  it("covers remaining relocation, release reload token, snapshot update, non-chapter flush/timer, and debounce edge branches", async () => {
    const coordinator = createChapterWriteCoordinator()
    const path = "/proj/wiki/chapters/第1章.md"
    const otherPath = "/proj/wiki/chapters/第9章.md"
    mocks.wikiState.selectedFile = path
    mocks.readFile.mockResolvedValue("# 第1章 启程\n初始正文")

    const setSaveStatus = vi.fn()
    const setRecoveryReloadToken = vi.fn((updater: number | ((prev: number) => number)) =>
      typeof updater === "function" ? updater(0) : updater,
    )
    const params = makeParams(coordinator, {
      selectedFile: path,
      setRecoveryReloadToken,
      setSaveStatus,
    })

    const { result, rerender, unmount } = renderHook(
      (p: UsePreviewChapterLifecycleParams) => usePreviewChapterLifecycle(p),
      { initialProps: params },
    )
    await waitFor(() => {
      expect(params.setLoadedFilePath).toHaveBeenCalledWith(path)
    })

    // L182: writeGate.begin on current target when committedInputPathRef !== path -> immediate resolve & idle
    params.committedInputPathRef.current = null
    const idleBegin = await result.current.writeGate.begin(path)
    expect(idleBegin.status).toBe("idle")
    act(() => {
      result.current.writeGate.abort(idleBegin)
      // L779 cond-expr#1 & L782 if#1: abort idle start with null lease -> no recovery
      result.current.writeGate.abort({ status: "idle", lease: null })
    })

    // L205 cond-expr#1: setTitleInput editing=true when prev.path !== path and nextDirty undefined
    params.chapterTitleInputRef.current = {
      path: otherPath,
      draft: "old",
      editing: true,
      dirty: true,
      revision: 0,
    }
    params.committedInputPathRef.current = path
    act(() => {
      result.current.setTitleInput("新章题", true, false)
    })
    expect(params.chapterTitleInputRef.current.dirty).toBe(false)

    // L222 cond-expr#1 & L223 if#1: active snapshot in adoptionStartsRef without coordinator lease
    const orphanLease = { id: 999, path, owner: {} } as unknown as ChapterAdoptionLease
    params.adoptionStartsRef.current.set(orphanLease, {
      snapshot: { path, buffer: "buf", titleDraft: "", titleEditing: false },
      admittedTail: Promise.resolve(),
      handedOff: false,
    })
    act(() => {
      result.current.setTitleInput("无租约标题", true, true)
    })
    expect(params.adoptionStartsRef.current.get(orphanLease)?.snapshot?.titleDraft).toBe("无租约标题")
    params.adoptionStartsRef.current.delete(orphanLease)

    // L226 cond-expr#1: setTitleInput userIntent when selectedFile & committedInputPathRef are both null
    mocks.wikiState.selectedFile = null
    params.committedInputPathRef.current = null
    act(() => {
      result.current.setTitleInput("", false, true)
    })
    mocks.wikiState.selectedFile = path
    params.committedInputPathRef.current = path

    // L429 if#1, L431 if#1, L438 if#0 (+ anonymous_17@440), L442 if#0 (+ anonymous_18@444)
    const otherLeaseRes = coordinator.beginAdoption(otherPath, {})
    expect(otherLeaseRes.ok).toBe(true)
    const sameLeaseRes1 = coordinator.beginAdoption(path, {})
    expect(sameLeaseRes1.ok).toBe(true)
    if (otherLeaseRes.ok && otherLeaseRes.lease && sameLeaseRes1.ok && sameLeaseRes1.lease) {
      params.adoptionStartsRef.current.set(otherLeaseRes.lease, {
        snapshot: null,
        admittedTail: otherLeaseRes.admittedTail,
        handedOff: false,
      })
      params.adoptionStartsRef.current.set(sameLeaseRes1.lease, {
        snapshot: null,
        admittedTail: sameLeaseRes1.admittedTail,
        handedOff: false,
      })
      // adoptionLeaseRef points elsewhere -> L431 if#1
      params.adoptionLeaseRef.current = otherLeaseRes.lease
      params.loadedFilePathRef.current = null
      coordinator.retainRecovery({
        path,
        buffer: "pending",
        titleDraft: "t",
        titleEditing: false,
        adoptionCommitted: true,
      })
      act(() => {
        coordinator.releaseAdoption(sameLeaseRes1.lease!)
      })
      expect(setRecoveryReloadToken).toHaveBeenCalledTimes(1)

      // release without recovery while loadedFilePathRef !== path -> L442 + anonymous_18@444
      coordinator.dropRecovery(path)
      const sameLeaseRes2 = coordinator.beginAdoption(path, {})
      if (sameLeaseRes2.ok && sameLeaseRes2.lease) {
        act(() => {
          coordinator.releaseAdoption(sameLeaseRes2.lease!)
        })
      }
      expect(setRecoveryReloadToken).toHaveBeenCalledTimes(2)
      coordinator.releaseAdoption(otherLeaseRes.lease)
      params.adoptionStartsRef.current.clear()
      params.adoptionLeaseRef.current = null
    }

    // L725 & L728 (both with and without adoption recovery)
    const fencedWithRec = coordinator.beginAdoption(path, {})
    expect(fencedWithRec.ok).toBe(true)
    if (fencedWithRec.ok && fencedWithRec.lease) {
      params.adoptionStartsRef.current.set(fencedWithRec.lease, {
        snapshot: { path, buffer: "old", titleDraft: "", titleEditing: false },
        admittedTail: fencedWithRec.admittedTail,
        handedOff: false,
      })
      coordinator.retainRecovery({
        path,
        buffer: "old",
        titleDraft: "",
        titleEditing: false,
        adoptionId: fencedWithRec.lease.id,
      })
      act(() => {
        result.current.handleSave("# 第1章 启程\n租约中更新1", true)
      })
      expect(coordinator.recoveryForAdoption(fencedWithRec.lease)?.buffer).toContain("租约中更新1")

      // drop recovery -> L728 false branch
      coordinator.dropRecovery(path)
      act(() => {
        result.current.handleSave("# 第1章 启程\n租约中更新2", true)
      })
      expect(params.adoptionStartsRef.current.get(fencedWithRec.lease)?.snapshot?.buffer).toContain("租约中更新2")
      coordinator.releaseAdoption(fencedWithRec.lease)
      params.adoptionStartsRef.current.clear()
    }

    // L354 cond-expr#0: commitChapter relocation where deleteFile rejects after writeFileAtomic
    mocks.deleteFile.mockRejectedValueOnce(new Error("unlink failed"))
    const intentDelFail = coordinator.captureIntent("title", path, 0)
    const delFailRes = await result.current.commitChapter(
      intentDelFail,
      path,
      "---\ntitle: 第1章 删除失败\nchapter_number: 1\n---\n\n# 第1章 删除失败\n正文",
    )
    expect(delFailRes.status).toBe("failed")
    if (delFailRes.status === "failed") {
      expect(delFailRes.recoveryPath).not.toBe(path)
    }

    // L506 cond-expr#0: switch away with dirty editing title AND modified previousContent
    params.chapterTitleInputRef.current = {
      path,
      draft: "未提交标题",
      editing: true,
      dirty: true,
      revision: 1,
    }
    act(() => {
      result.current.fileContentRef.current = "# 第1章 启程\n未落盘正文改动"
    })
    coordinator.dropRecovery(path)
    const ch4 = "/proj/wiki/chapters/第4章.md"
    mocks.wikiState.selectedFile = ch4
    params.committedInputPathRef.current = ch4
    params.loadedFilePathRef.current = ch4
    rerender({ ...params, selectedFile: ch4 })
    expect(coordinator.peekRecovery(path)?.buffer).toBe("# 第1章 启程\n未落盘正文改动")
    await waitFor(() => {
      expect(params.setLoadedFilePath).toHaveBeenCalledWith(ch4)
    })

    // L672 binary-expr#1 (observedSeqFor returns undefined), L677 (relocated before timer fires),
    // L691 (fenced when timer fires), L693 (relocated error ignored), L694 (unmounted/switched on error)
    vi.useFakeTimers()
    const ch5 = "/proj/wiki/chapters/第5章.md"
    mocks.wikiState.selectedFile = ch5
    const paramsSeqUndef = makeParams(coordinator, {
      selectedFile: ch5,
      observedSeqFor: () => undefined,
      saveTimerRef: params.saveTimerRef,
      committedInputPathRef: { current: ch5 },
      loadedFilePathRef: { current: ch5 },
      mountedRef: params.mountedRef,
      setSaveStatus: params.setSaveStatus,
      setLoadedFilePath: params.setLoadedFilePath,
    })
    rerender(paramsSeqUndef)
    await act(async () => {
      await Promise.resolve()
    })

    // L691: fenced when debounce timer fires
    act(() => {
      result.current.handleSave("# 第5章\n待防抖1", true)
    })
    const fenceForTimer = coordinator.beginAdoption(ch5, {})
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000)
    })
    if (fenceForTimer.ok && fenceForTimer.lease) coordinator.releaseAdoption(fenceForTimer.lease)

    // L693: ChapterAdoptionUnavailableError("relocated") inside debounce timer
    setSaveStatus.mockClear()
    mocks.writeFileAtomic.mockRejectedValueOnce(new ChapterAdoptionUnavailableError("relocated"))
    act(() => {
      result.current.handleSave("# 第5章\n待防抖2", true)
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000)
    })
    expect(setSaveStatus).not.toHaveBeenCalled()

    // L694: error inside debounce timer after unmount/mountedRef=false
    mocks.writeFileAtomic.mockRejectedValueOnce(new Error("late write error"))
    act(() => {
      result.current.handleSave("# 第5章\n待防抖3", true)
    })
    params.mountedRef.current = false
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000)
    })
    expect(setSaveStatus).not.toHaveBeenCalled()
    params.mountedRef.current = true

    // L677: relocated AFTER timer scheduled, BEFORE timer fires
    const ch6 = "/proj/wiki/chapters/第6章.md"
    mocks.wikiState.selectedFile = ch6
    const paramsCh6 = makeParams(coordinator, {
      selectedFile: ch6,
      observedSeqFor: () => 0,
      saveTimerRef: params.saveTimerRef,
      committedInputPathRef: { current: ch6 },
      loadedFilePathRef: { current: ch6 },
      mountedRef: params.mountedRef,
      setSaveStatus: params.setSaveStatus,
      setLoadedFilePath: params.setLoadedFilePath,
    })
    rerender(paramsCh6)
    await act(async () => {
      await Promise.resolve()
    })
    act(() => {
      result.current.handleSave("# 第6章\n迁移前编辑", true)
    })
    const relocIntent = coordinator.captureIntent("title", ch6, 0)
    const callsBeforeReloc = mocks.writeFileAtomic.mock.calls.length
    // 暂避 subscribe relocation 广播清理 timer，使 1000ms 回调命中 L677 守卫
    result.current.selectedFileRef.current = "/proj/other.md"
    coordinator.noteRelocation(relocIntent, ch6, "/proj/wiki/chapters/第6章_新.md")
    result.current.selectedFileRef.current = ch6
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000)
    })
    expect(mocks.writeFileAtomic.mock.calls.length).toBe(callsBeforeReloc)

    // L707 & L708 (both with and without saveTimerRef) on relocated chapter
    params.saveTimerRef.current = setTimeout(() => {}, 5000)
    act(() => {
      result.current.handleSave("# 第6章\n迁移后带timer", true)
    })
    expect(params.saveTimerRef.current).toBeNull()
    act(() => {
      result.current.handleSave("# 第6章\n迁移后无timer", true)
    })

    // L368: flushChapterBeforeLeave on pagehide skips relocated chapter
    act(() => {
      window.dispatchEvent(new Event("pagehide"))
    })

    // L490: switch away from relocated chapter while saveTimerRef is active
    params.saveTimerRef.current = setTimeout(() => {}, 5000)
    const readme = "/proj/README.md"
    mocks.wikiState.selectedFile = readme
    // L605 if#1: tailOf rejects after read is cancelled by unmount
    let rejectTail!: (err: unknown) => void
    const pendingTail = new Promise<void>((_res, rej) => {
      rejectTail = rej
    })
    vi.spyOn(coordinator, "tailOf").mockReturnValueOnce(pendingTail)
    rerender({ ...paramsCh6, selectedFile: readme })
    expect(params.saveTimerRef.current).toBeNull()

    // L647 if#1: pagehide on non-chapter; L653 if#1: visibilitychange when visible
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" })
    act(() => {
      window.dispatchEvent(new Event("pagehide"))
      document.dispatchEvent(new Event("visibilitychange"))
    })

    // L638 if#0: unmount on non-chapter with active saveTimerRef
    params.saveTimerRef.current = setTimeout(() => {}, 5000)
    unmount()
    rejectTail(new Error("cancelled tail rejection"))
    await act(async () => {
      await Promise.resolve()
    })
    vi.useRealTimers()
  })

  it("blocks silent overwrite when disk file was modified externally in Tauri runtime and supports Keep Local & Reload Disk", async () => {
    const win = window as unknown as Record<string, unknown>
    win.__TAURI_INTERNALS__ = {}
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const coordinator = createChapterWriteCoordinator()
      const path = "/proj/wiki/chapters/第1章.md"
      const initialDisk = "# 第1章\n\n初始磁盘内容"
      const externalDisk = "# 第1章\n\n外部编辑器改动内容"
      mocks.wikiState.selectedFile = path
      mocks.readFile.mockResolvedValueOnce(initialDisk)

      const params = makeParams(coordinator, { selectedFile: path })
      const { result, unmount } = renderHook(
        (p: UsePreviewChapterLifecycleParams) => usePreviewChapterLifecycle(p),
        { initialProps: params },
      )
      await waitFor(() => {
        expect(params.setLoadedFilePath).toHaveBeenCalledWith(path)
      })

      // 1) 磁盘与基线一致时允许正常 commitChapter 写盘
      mocks.readFile.mockResolvedValueOnce(initialDisk)
      const okIntent = coordinator.captureIntent("title", path, 0)
      const okOutcome = await result.current.commitChapter(okIntent, path, "# 第1章\n\n本地首次保存")
      expect(okOutcome.status).toBe("committed")
      expect(mocks.writeFileAtomic).toHaveBeenCalledTimes(1)
      expect(result.current.diskConflict).toBeNull()

      // 2) 磁盘被外部改写后，commitChapter 阻止静默覆盖并弹出冲突状态
      mocks.readFile.mockResolvedValueOnce(externalDisk)
      const conflictIntent = coordinator.captureIntent("title", path, 0)
      const blockedOutcome = await result.current.commitChapter(conflictIntent, path, "# 第1章\n\n本地二次修改")
      expect(blockedOutcome.status).toBe("failed")
      expect(mocks.writeFileAtomic).toHaveBeenCalledTimes(1)
      await waitFor(() => {
        expect(result.current.diskConflict).not.toBeNull()
      })
      expect(result.current.diskConflict?.diskContent).toBe(externalDisk)

      // 3) 选择「保留我的版本并覆盖」强制写盘并清除冲突
      await act(async () => {
        await result.current.resolveDiskConflictKeepLocal()
      })
      expect(mocks.writeFileAtomic).toHaveBeenCalledTimes(2)
      expect(result.current.diskConflict).toBeNull()

      // 4) 再次触发防抖自动保存冲突，验证拦截并通过「重载磁盘版本」恢复
      vi.useFakeTimers()
      const externalDisk2 = "# 第1章\n\n云同步最新版本"
      mocks.readFile.mockResolvedValueOnce(externalDisk2)
      act(() => {
        result.current.handleSave("# 第1章\n\n防抖未落盘修改", true)
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1100)
      })
      vi.useRealTimers()
      expect(mocks.writeFileAtomic).toHaveBeenCalledTimes(2)
      expect(result.current.diskConflict?.diskContent).toBe(externalDisk2)

      mocks.readFile.mockResolvedValueOnce(externalDisk2)
      mocks.clearChapterUndoHistory.mockClear()
      await act(async () => {
        await result.current.resolveDiskConflictReloadDisk()
      })
      expect(result.current.diskConflict).toBeNull()
      expect(params.setFileContent).toHaveBeenLastCalledWith(externalDisk2, path)
      expect(mocks.clearChapterUndoHistory).toHaveBeenCalledWith(path)

      // 5) #120.3: pre-check readFile 非 ENOENT 异常 fail-closed 拦截写盘；仅明确 ENOENT 放行写盘
      mocks.readFile.mockRejectedValueOnce(new Error("transient read err"))
      const readErrIntent = coordinator.captureIntent("title", path, 0)
      const readErrOutcome = await result.current.commitChapter(readErrIntent, path, "# 第1章\n\n读盘失败拦截写入")
      expect(readErrOutcome.status).toBe("failed")
      expect(mocks.writeFileAtomic).toHaveBeenCalledTimes(2)

      mocks.readFile.mockRejectedValueOnce(new Error("ENOENT: no such file"))
      const fallbackIntent = coordinator.captureIntent("title", path, 0)
      const fallbackOutcome = await result.current.commitChapter(fallbackIntent, path, "# 第1章\n\n新建文件放行写入")
      expect(fallbackOutcome.status).toBe("committed")
      expect(mocks.writeFileAtomic).toHaveBeenCalledTimes(3)

      unmount()
    } finally {
      delete win.__TAURI_INTERNALS__
      warnSpy.mockRestore()
      vi.useRealTimers()
    }
  })

  it("AI-P1-3 & AI-P1-4: leave-flush disk conflict retains recovery + toasts error, and concurrent V1/V2 debounced saves isolate disk baselines", async () => {
    const win = window as unknown as Record<string, unknown>
    win.__TAURI_INTERNALS__ = {}
    const toastErrorSpy = vi.spyOn(toast, "error").mockImplementation(() => "")
    try {
      const coordinator = createChapterWriteCoordinator()
      const pathA = "/proj/wiki/chapters/第1章.md"
      const pathB = "/proj/wiki/chapters/第2章.md"
      const initialDisk = "# 第1章\n\n初始磁盘内容"
      const v1Content = "# 第1章\n\n防抖版本V1"
      const v2Content = "# 第1章\n\n防抖版本V2"
      mocks.wikiState.selectedFile = pathA
      mocks.readFile.mockResolvedValueOnce(initialDisk)

      const params = makeParams(coordinator, { selectedFile: pathA })
      const { result, rerender, unmount } = renderHook(
        (p: UsePreviewChapterLifecycleParams) => usePreviewChapterLifecycle(p),
        { initialProps: params },
      )
      await waitFor(() => {
        expect(params.setLoadedFilePath).toHaveBeenCalledWith(pathA)
      })

      // 1) 并发防抖 V1/V2 基线隔离：V1 在途写盘期间排期 V2，V1 完成后记录的基线必须是 V1（绝不能误记为 V2）
      vi.useFakeTimers()
      let releaseV1Write!: () => void
      mocks.readFile.mockResolvedValueOnce(initialDisk)
      mocks.writeFileAtomic.mockImplementationOnce(
        () => new Promise<void>((resolve) => { releaseV1Write = resolve }),
      )

      act(() => {
        result.current.handleSave(v1Content, true)
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1050)
      })
      expect(mocks.writeFileAtomic).toHaveBeenCalledTimes(1)

      // V1 尚未完成时用户输入 V2（旧单槽 ref 会把 pending 覆盖为 V2）
      act(() => {
        result.current.handleSave(v2Content, true)
      })

      // V1 完成写盘：此时磁盘基线应记录为 V1，而非 V2
      await act(async () => {
        releaseV1Write()
        await Promise.resolve()
        await Promise.resolve()
      })

      // 触发 V2 写盘前：模拟外部工具把磁盘改成了与 V2 相同的文本（但相对基线 V1 已变化）
      // 若 V1 误记 V2 为基线则会漏检冲突；基线隔离正确时会检出 disk(V2) !== baseline(V1) 并阻断覆盖！
      mocks.readFile.mockResolvedValueOnce(v2Content)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1050)
      })
      vi.useRealTimers()
      expect(mocks.writeFileAtomic).toHaveBeenCalledTimes(1)
      expect(result.current.diskConflict?.diskContent).toBe(v2Content)

      // 2) 离开章节刷盘命中 ExternalDiskConflictError：必须 retainRecovery 并弹出 toast.error
      await act(async () => {
        await result.current.resolveDiskConflictKeepLocal()
      })
      expect(result.current.diskConflict).toBeNull()

      const unsavedBeforeLeave = "# 第1章\n\n离开前未保存修改"
      const externalBeforeLeave = "# 第1章\n\n离开瞬间外部修改"
      act(() => {
        result.current.fileContentRef.current = unsavedBeforeLeave
      })
      mocks.readFile.mockImplementation(async (targetPath?: string) =>
        targetPath === pathB ? "# 第2章\n\n第二章磁盘内容" : externalBeforeLeave,
      )
      mocks.wikiState.selectedFile = pathB
      rerender({ ...params, selectedFile: pathB })

      await waitFor(() => {
        expect(toastErrorSpy).toHaveBeenCalledTimes(1)
      })
      const retained = coordinator.peekRecovery(pathA)
      expect(retained).not.toBeNull()
      expect(retained?.buffer).toBe(unsavedBeforeLeave)

      unmount()
    } finally {
      delete win.__TAURI_INTERNALS__
      toastErrorSpy.mockRestore()
      vi.useRealTimers()
    }
  })

  it("covers verifyBeforeWrite read-error/equal-content, relocation target conflict, conflict resolvers (plain/fenced/failed/reload fallback) & plain leave-flush", async () => {
    const win = window as unknown as { __TAURI_INTERNALS__?: Record<string, unknown> }
    win.__TAURI_INTERNALS__ = {}
    const toastErrorSpy = vi.spyOn(toast, "error").mockImplementation(() => "")
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      const coordinator = createChapterWriteCoordinator()
      const notePath = "/proj/wiki/notes/setting.md"
      const otherNote = "/proj/wiki/notes/other.md"
      mocks.wikiState.selectedFile = notePath
      mocks.readFile.mockResolvedValue("# 设定初稿")

      const params = makeParams(coordinator, { selectedFile: notePath })
      const { result, rerender, unmount } = renderHook(
        (p: UsePreviewChapterLifecycleParams) => usePreviewChapterLifecycle(p),
        { initialProps: params },
      )
      await waitFor(() => {
        expect(params.setLoadedFilePath).toHaveBeenCalledWith(notePath)
      })

      // 1) 无冲突时 resolveDiskConflictKeepLocal / ReloadDisk 提前返回
      await act(async () => {
        await result.current.resolveDiskConflictKeepLocal()
        await result.current.resolveDiskConflictReloadDisk()
      })

      // 2) verifyBeforeWrite (#120.3): 非 ENOENT 读盘异常 fail-closed 拦截保存；显式 ENOENT 与 diskContent === localContent 放行
      params.committedInputPathRef.current = notePath
      mocks.readFile.mockRejectedValueOnce(new Error("EACCES: transient read err"))
      const writesBeforeBlocked = mocks.writeFileAtomic.mock.calls.length
      act(() => {
        result.current.handleSave("# 设定修改-读错拦截", true, { immediate: true })
      })
      await waitFor(() => {
        expect(params.setSaveStatus).toHaveBeenCalled()
      })
      expect(mocks.writeFileAtomic.mock.calls.length).toBe(writesBeforeBlocked)

      mocks.readFile.mockRejectedValueOnce(new Error("ENOENT: no such file"))
      const writesBefore = mocks.writeFileAtomic.mock.calls.length
      act(() => {
        result.current.handleSave("# 设定修改1", true, { immediate: true })
      })
      await waitFor(() => {
        expect(mocks.writeFileAtomic.mock.calls.length).toBeGreaterThan(writesBefore)
      })

      mocks.readFile.mockResolvedValueOnce("# 设定修改2")
      const writesBefore2 = mocks.writeFileAtomic.mock.calls.length
      act(() => {
        result.current.handleSave("# 设定修改2", true, { immediate: true })
      })
      await waitFor(() => {
        expect(mocks.writeFileAtomic.mock.calls.length).toBeGreaterThan(writesBefore2)
      })

      // 3) 触发普通 Markdown 磁盘冲突 -> fenced -> failed -> reloadDisk fallback
      mocks.readFile.mockResolvedValueOnce("# 外部改动版本")
      act(() => {
        result.current.handleSave("# 本地冲突版本", true, { immediate: true })
      })
      await waitFor(() => {
        expect(result.current.diskConflict?.diskContent).toBe("# 外部改动版本")
      })

      // fenced 分支
      const hold = coordinator.beginAdoption(notePath, {})
      expect(hold.ok).toBe(true)
      await act(async () => {
        await result.current.resolveDiskConflictKeepLocal()
      })
      if (hold.ok && hold.lease) coordinator.releaseAdoption(hold.lease)

      // failed 分支
      mocks.writeFileAtomic.mockRejectedValueOnce(new Error("EACCES force write"))
      await act(async () => {
        await result.current.resolveDiskConflictKeepLocal()
      })
      expect(result.current.diskConflict).not.toBeNull()

      // reloadDisk: readFile 失败回退快照并清冲突
      mocks.readFile.mockRejectedValueOnce(new Error("reload read fail"))
      await act(async () => {
        await result.current.resolveDiskConflictReloadDisk()
      })
      expect(result.current.diskConflict).toBeNull()
      expect(mocks.clearChapterUndoHistory).toHaveBeenCalledWith(notePath)

      // 再次触发冲突后切换 selectedFile -> useEffect 自动清除 diskConflict + plain leave-flush 命中 ExternalDiskConflictError
      mocks.readFile.mockResolvedValueOnce("# 再次外部冲突")
      act(() => {
        result.current.handleSave("# 本地未存内容", true, { immediate: true })
      })
      await waitFor(() => {
        expect(result.current.diskConflict).not.toBeNull()
      })

      // 离开普通 Markdown 命中 ExternalDiskConflictError -> retainRecovery + toast.error
      act(() => {
        result.current.fileContentRef.current = "# 离开前普通文档改动"
      })
      mocks.readFile.mockImplementation(async (p?: string) =>
        p === otherNote ? "# 另一笔记" : "# 外部瞬间修改",
      )
      mocks.wikiState.selectedFile = otherNote
      rerender({ ...params, selectedFile: otherNote })
      await waitFor(() => {
        expect(toastErrorSpy).toHaveBeenCalled()
        expect(result.current.diskConflict).toBeNull()
      })

      // 离开普通 Markdown 命中普通写入错误 -> console.error
      await waitFor(() => {
        expect(params.setLoadedFilePath).toHaveBeenCalledWith(otherNote)
      })
      act(() => {
        result.current.fileContentRef.current = "# 另一笔记本地改动"
      })
      mocks.readFile.mockResolvedValue("# 另一笔记")
      mocks.writeFileAtomic.mockRejectedValueOnce(new Error("plain leave io err"))
      mocks.wikiState.selectedFile = null
      rerender({ ...params, selectedFile: null })
      await waitFor(() => {
        expect(errSpy).toHaveBeenCalledWith("切换章节前同步文件失败:", expect.any(Error))
      })

      unmount()
    } finally {
      delete win.__TAURI_INTERNALS__
      toastErrorSpy.mockRestore()
      errSpy.mockRestore()
    }
  })
})
