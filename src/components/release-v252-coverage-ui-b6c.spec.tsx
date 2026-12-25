// @vitest-environment jsdom
// SPDX-License-Identifier: GPL-3.0-only

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as jestDomMatchers from "@testing-library/jest-dom/matchers"
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react"
import { useRef } from "react"

expect.extend(jestDomMatchers)

const mocks = vi.hoisted(() => ({
  getClipperTokenStatus: vi.fn(),
  getClipperAllowedExtensions: vi.fn(),
  getClipperPairingToken: vi.fn(),
  rotateClipperToken: vi.fn(),
  addClipperAllowedExtension: vi.fn(),
  removeClipperAllowedExtension: vi.fn(),
  listDirectory: vi.fn(),
  readFile: vi.fn(),
  writeFileAtomic: vi.fn(),
  fileExists: vi.fn(),
  openFileLocation: vi.fn(),
  openProjectFolder: vi.fn(),
  syncWikiFtsAfterWrite: vi.fn(async (..._args: unknown[]) => {}),
  inspectExportableChapters: vi.fn(),
  toastError: vi.fn(),
  isTauri: vi.fn(() => true),
}))

vi.mock("@/lib/platform", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/platform")>()
  return {
    ...actual,
    isTauri: () => mocks.isTauri(),
  }
})

vi.mock("@/commands/mcp-server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/mcp-server")>()
  return {
    ...actual,
    getClipperTokenStatus: () => mocks.getClipperTokenStatus(),
    getClipperAllowedExtensions: () => mocks.getClipperAllowedExtensions(),
    getClipperPairingToken: () => mocks.getClipperPairingToken(),
    rotateClipperToken: () => mocks.rotateClipperToken(),
    addClipperAllowedExtension: (id: string) => mocks.addClipperAllowedExtension(id),
    removeClipperAllowedExtension: (id: string) => mocks.removeClipperAllowedExtension(id),
  }
})

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    listDirectory: (...args: unknown[]) => mocks.listDirectory(...args),
    readFile: (...args: unknown[]) => mocks.readFile(...args),
    writeFileAtomic: (...args: unknown[]) => mocks.writeFileAtomic(...args),
    fileExists: (...args: unknown[]) => mocks.fileExists(...args),
    openFileLocation: (...args: unknown[]) => mocks.openFileLocation(...args),
    openProjectFolder: (...args: unknown[]) => mocks.openProjectFolder(...args),
  }
})

vi.mock("@/lib/wiki-fts-sync", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/wiki-fts-sync")>()
  return {
    ...actual,
    syncWikiFtsAfterWrite: (...args: unknown[]) => mocks.syncWikiFtsAfterWrite(...args),
  }
})

vi.mock("@/lib/novel/export-kit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/export-kit")>()
  return {
    ...actual,
    inspectExportableChapters: (...args: unknown[]) => mocks.inspectExportableChapters(...args),
  }
})

vi.mock("@/lib/toast", () => ({
  toast: { error: (...args: unknown[]) => mocks.toastError(...args), success: vi.fn(), info: vi.fn() },
}))

vi.mock("@/components/export/PdfExportDialog", () => ({
  PdfExportDialog: ({ title }: { title: string }) => <div data-testid="mock-pdf-export-dialog">{title}</div>,
}))

import { ExternalControlClipperCard } from "@/components/settings/sections/external-control-clipper-card"
import { EntityRenameDialog } from "@/components/novel/entity-rename-dialog"
import { ExportCenterView } from "@/components/novel/export-center-view"
import { usePreviewChapterLifecycle } from "@/components/layout/use-preview-chapter-lifecycle"
import { getChapterWriteCoordinator } from "@/components/layout/preview-panel-helpers"
import { useWikiStore } from "@/stores/wiki-store"

beforeEach(() => {
  vi.clearAllMocks()
  mocks.getClipperTokenStatus.mockResolvedValue({ configured: true, maskedPreview: "clip_***1234", fingerprint: "abcd1234" })
  mocks.getClipperAllowedExtensions.mockResolvedValue([])
  mocks.getClipperPairingToken.mockResolvedValue("pair-secret-token")
  mocks.rotateClipperToken.mockResolvedValue({ configured: true, maskedPreview: "clip_***5678", fingerprint: "efgh5678" })
  mocks.addClipperAllowedExtension.mockResolvedValue(["abcdefghijklmnop"])
  mocks.removeClipperAllowedExtension.mockResolvedValue([])
  mocks.listDirectory.mockResolvedValue([])
  mocks.readFile.mockResolvedValue("")
  mocks.writeFileAtomic.mockResolvedValue(undefined)
  mocks.fileExists.mockResolvedValue(false)
  mocks.openFileLocation.mockResolvedValue(undefined)
  mocks.openProjectFolder.mockResolvedValue(undefined)
  mocks.inspectExportableChapters.mockResolvedValue({
    finalCount: 1,
    draftCount: 0,
    minChapter: 1,
    maxChapter: 1,
    totalWords: 1200,
    finalChapters: [{ chapterNumber: 1, title: "第一章", path: "wiki/chapters/ch01.md" }],
  })
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe("release v2.52 coverage UI batch 6C — Clipper, EntityRename, ExportCenter, PreviewLifecycle", () => {
  it("covers ExternalControlClipperCard loadEnabled=false, non-array/invalid status, legacy copy, timer reset, rotate/add/remove errors & unmounts", async () => {
    // 1. loadEnabled=false skips initial fetch
    const r0 = render(<ExternalControlClipperCard loadEnabled={false} />)
    expect(mocks.getClipperTokenStatus).not.toHaveBeenCalled()
    r0.unmount()

    // 2. Unmount before initial fetch resolves & rejects
    let resolveStatus!: (v: unknown) => void
    mocks.getClipperTokenStatus.mockImplementationOnce(() => new Promise((r) => { resolveStatus = r }))
    const rUnmount = render(<ExternalControlClipperCard loadEnabled />)
    rUnmount.unmount()
    await act(async () => { resolveStatus({ configured: false }); await Promise.resolve() })

    let rejectStatus!: (e: Error) => void
    mocks.getClipperTokenStatus.mockImplementationOnce(() => new Promise((_, rej) => { rejectStatus = rej }))
    const rUnmountErr = render(<ExternalControlClipperCard loadEnabled />)
    rUnmountErr.unmount()
    await act(async () => { rejectStatus(new Error("late err")); await Promise.resolve() })

    // 3. Initial load fails -> shows alert
    mocks.getClipperTokenStatus.mockRejectedValueOnce(new Error("load failed"))
    render(<ExternalControlClipperCard loadEnabled />)
    await waitFor(() => {
      expect(screen.getByTestId("clipper-card-error")).toHaveTextContent("load failed")
    })
    cleanup()

    // 4. Invalid status shape & non-array allowlist -> graceful fallback
    mocks.getClipperTokenStatus.mockResolvedValueOnce({ bad: true })
    mocks.getClipperAllowedExtensions.mockResolvedValueOnce("not-an-array")
    render(<ExternalControlClipperCard loadEnabled />)
    await waitFor(() => {
      expect(screen.getByTestId("clipper-token-preview")).toHaveTextContent("—")
    })

    // 5. Copy token: clipboard fails -> legacy execCommand succeeds, click again resets timer, then timer fires
    vi.useFakeTimers()
    const origClipboard = navigator.clipboard
    const writeText = vi.fn().mockRejectedValue(new Error("no clipboard"))
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true })
    const origExec = document.execCommand
    document.execCommand = vi.fn(() => true)
    try {
      await act(async () => {
        fireEvent.click(screen.getByTestId("clipper-copy-token"))
        await Promise.resolve()
        await Promise.resolve()
      })
      // Second copy while timer active clears previous timer
      await act(async () => {
        fireEvent.click(screen.getByTestId("clipper-copy-token"))
        await Promise.resolve()
        await Promise.resolve()
      })
      act(() => { vi.advanceTimersByTime(1600) })

      // Legacy execCommand returns false -> shows clipboard error
      document.execCommand = vi.fn(() => false)
      await act(async () => {
        fireEvent.click(screen.getByTestId("clipper-copy-token"))
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(screen.getByTestId("clipper-card-error")).toHaveTextContent("no clipboard")

      // Legacy execCommand unavailable -> returns false -> error
      ;(document as unknown as Record<string, unknown>).execCommand = undefined
      await act(async () => {
        fireEvent.click(screen.getByTestId("clipper-copy-token"))
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(screen.getByTestId("clipper-card-error")).toBeInTheDocument()
    } finally {
      Object.defineProperty(navigator, "clipboard", { value: origClipboard, configurable: true })
      document.execCommand = origExec
      vi.useRealTimers()
    }

    // 6. Rotate returns invalid status, then rejects
    mocks.rotateClipperToken.mockResolvedValueOnce({ invalid: true })
    fireEvent.click(screen.getByTestId("clipper-rotate-token"))
    await waitFor(() => {
      expect(mocks.rotateClipperToken).toHaveBeenCalledTimes(1)
      expect(screen.getByTestId("clipper-rotate-token")).not.toBeDisabled()
    })
    mocks.rotateClipperToken.mockRejectedValueOnce(new Error("rotate boom"))
    fireEvent.click(screen.getByTestId("clipper-rotate-token"))
    await waitFor(() => {
      expect(screen.getByTestId("clipper-card-error")).toHaveTextContent("rotate boom")
    })

    // 7. Add invalid extension -> error; add valid extension (non-array fallback & real array) -> remove fails & succeeds
    fireEvent.change(screen.getByTestId("clipper-extension-input"), { target: { value: "bad" } })
    fireEvent.click(screen.getByTestId("clipper-extension-add"))
    await waitFor(() => {
      expect(screen.getByTestId("clipper-card-error")).toBeInTheDocument()
    })

    mocks.addClipperAllowedExtension.mockRejectedValueOnce(new Error("add boom"))
    fireEvent.change(screen.getByTestId("clipper-extension-input"), { target: { value: "abcdefghijklmnop1234" } })
    fireEvent.click(screen.getByTestId("clipper-extension-add"))
    await waitFor(() => {
      expect(screen.getByTestId("clipper-card-error")).toHaveTextContent("add boom")
    })

    mocks.addClipperAllowedExtension.mockResolvedValueOnce("not-array")
    fireEvent.click(screen.getByTestId("clipper-extension-add"))
    await waitFor(() => {
      expect(screen.getByTestId("clipper-extension-empty")).toBeInTheDocument()
    })

    mocks.addClipperAllowedExtension.mockResolvedValueOnce(["abcdefghijklmnop1234"])
    fireEvent.change(screen.getByTestId("clipper-extension-input"), { target: { value: "abcdefghijklmnop1234" } })
    fireEvent.click(screen.getByTestId("clipper-extension-add"))
    await waitFor(() => {
      expect(screen.getByTestId("clipper-extension-item-0")).toBeInTheDocument()
    })

    mocks.removeClipperAllowedExtension.mockRejectedValueOnce(new Error("remove boom"))
    fireEvent.click(screen.getByTestId("clipper-extension-remove-0"))
    await waitFor(() => {
      expect(screen.getByTestId("clipper-card-error")).toHaveTextContent("remove boom")
    })

    mocks.removeClipperAllowedExtension.mockResolvedValueOnce("not-array")
    fireEvent.click(screen.getByTestId("clipper-extension-remove-0"))
    await waitFor(() => {
      expect(screen.getByTestId("clipper-extension-empty")).toBeInTheDocument()
    })
  })

  it("covers EntityRenameDialog excluded paths, unreadable/oversized skips, scan errors, apply conflicts/write-fail, and unmount guards", async () => {
    const onOpenChange = vi.fn()
    const onRenamed = vi.fn()

    // Tree with excluded dirs/files, json, chapter, entity, unreadable, oversized, and external path
    mocks.listDirectory.mockResolvedValue([
      { name: ".git", path: "C:/books/demo/.git", is_dir: true, children: [{ name: "a.md", path: "C:/books/demo/.git/a.md", is_dir: false }] },
      { name: ".novel", path: "C:/books/demo/.novel", is_dir: true, children: [
        { name: "cache", path: "C:/books/demo/.novel/cache", is_dir: true, children: [{ name: "x.json", path: "C:/books/demo/.novel/cache/x.json", is_dir: false }] },
        { name: "status.json", path: "C:/books/demo/.novel/status.json", is_dir: false },
        { name: "characters.json", path: "C:/books/demo/.novel/characters.json", is_dir: false },
      ] },
      { name: "wiki", path: "C:/books/demo/wiki", is_dir: true, children: [
        { name: "notes.txt", path: "C:/books/demo/wiki/notes.txt", is_dir: false },
        { name: "ch01.md", path: "C:/books/demo/wiki/chapters/ch01.md", is_dir: false },
        { name: "hero.md", path: "C:/books/demo/wiki/characters/hero.md", is_dir: false },
        { name: "unreadable.md", path: "C:/books/demo/wiki/unreadable.md", is_dir: false },
        { name: "huge.md", path: "C:/books/demo/wiki/huge.md", is_dir: false },
        { name: "emptyDir", path: "C:/books/demo/wiki/emptyDir", is_dir: true },
      ] },
    ])

    let callRound = 0
    mocks.readFile.mockImplementation(async (p: string) => {
      if (p.endsWith("unreadable.md")) throw new Error("eperm")
      if (p.endsWith("huge.md")) return "林渊".repeat(300_000)
      if (p.endsWith("characters.json")) {
        // First read (preview) matches; second read (apply verification) throws read_failed
        callRound += 1
        if (callRound > 1) throw new Error("vanished")
        return JSON.stringify({ name: "林渊" })
      }
      if (p.endsWith("ch01.md")) {
        // Return modified content on apply verification -> external conflict!
        return mocks.readFile.mock.calls.filter((c) => String(c[0]).endsWith("ch01.md")).length > 1
          ? "外部已被修改的林渊正文"
          : "林渊踏入青霜阁"
      }
      return "林渊角色卡"
    })

    // First apply: writeFileAtomic rejects on hero.md -> conflict path
    mocks.writeFileAtomic.mockRejectedValueOnce(new Error("disk full"))

    render(
      <EntityRenameDialog
        open
        onOpenChange={onOpenChange}
        projectPath="C:/books/demo"
        initialOldName="林渊"
        onRenamed={onRenamed}
      />,
    )

    fireEvent.change(screen.getByTestId("entity-rename-new-input"), { target: { value: "林玄" } })
    fireEvent.click(screen.getByTestId("entity-rename-preview-btn"))
    await waitFor(() => {
      expect(screen.getByTestId("entity-rename-apply-btn")).not.toBeDisabled()
    })

    fireEvent.click(screen.getByTestId("entity-rename-apply-btn"))
    await waitFor(() => {
      expect(onRenamed).toHaveBeenCalled()
    })
    const summary = onRenamed.mock.calls[0]![0]
    expect(summary.conflicts.length).toBeGreaterThanOrEqual(2)

    // Preview scan failure -> error banner
    mocks.listDirectory.mockRejectedValueOnce(new Error("scan crashed"))
    fireEvent.change(screen.getByTestId("entity-rename-new-input"), { target: { value: "林尘" } })
    fireEvent.click(screen.getByTestId("entity-rename-preview-btn"))
    await waitFor(() => {
      expect(screen.getByTestId("entity-rename-dialog")).toHaveTextContent("scan crashed")
    })

    // Close button calls onOpenChange(false)
    fireEvent.click(screen.getByTestId("entity-rename-close-btn"))
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it("covers ExportCenterView snapshot reject, fileExists throw, history append throw, openFolder fallback + error, and single-chapter PDF read fail", async () => {
    // 1. Snapshot load failure -> empty snapshot + empty history
    mocks.inspectExportableChapters.mockRejectedValueOnce(new Error("inspect fail"))
    const failingHistoryStore = {
      load: vi.fn(async () => []),
      append: vi.fn(async () => { throw new Error("history disk full") }),
    }
    const rErr = render(
      <ExportCenterView
        projectPath="C:/books/demo"
        projectName="Demo"
        historyStore={failingHistoryStore}
        fileExists={async () => { throw new Error("stat fail") }}
      />,
    )
    await waitFor(() => {
      expect(screen.getByTestId("export-history-empty")).toBeInTheDocument()
    })
    rErr.unmount()

    // 2. Loaded snapshot with fileExists throw -> overwrite confirm -> confirm export -> history.append throws -> in-memory record -> openFolder fallback & error
    const historyStore = {
      load: vi.fn(async () => [
        {
          id: "rec-1",
          format: "TXT" as const,
          path: "C:/books/demo/exports/Demo.txt",
          chapterCount: 1,
          draftCount: 0,
          includeDrafts: false,
          startChapter: null,
          endChapter: null,
          success: true,
          message: "ok",
          exportedAt: "2026-12-25T00:00:00.000Z",
        },
      ]),
      append: vi.fn(async () => { throw new Error("append fail") }),
    }
    mocks.openFileLocation.mockRejectedValueOnce(new Error("explorer fail"))
    mocks.openProjectFolder.mockRejectedValueOnce(new Error("folder fail"))
    mocks.readFile.mockRejectedValueOnce(new Error("chapter read fail"))

    render(
      <ExportCenterView
        projectPath="C:/books/demo"
        projectName="Demo"
        historyStore={historyStore}
        fileExists={async () => { throw new Error("stat boom") }}
        actions={{
          exportTxt: async () => ({
            exportedPath: "C:/books/demo/exports/Demo.txt",
            chapterCount: 1,
            draftCount: 0,
            success: true,
            message: "ok",
          }),
          exportDocx: vi.fn() as never,
          exportEpub: vi.fn() as never,
          exportPdf: vi.fn() as never,
        }}
      />,
    )

    await waitFor(() => {
      expect(screen.getByTestId("export-single-pdf-button")).toBeInTheDocument()
    })

    // Trigger fileExists throw -> overwrite confirm -> confirm -> historyStore.append throws (kept in memory)
    fireEvent.click(screen.getByTestId("export-txt-button"))
    await waitFor(() => {
      expect(screen.getByTestId("export-overwrite-confirm")).toBeInTheDocument()
    })
    fireEvent.click(screen.getByTestId("export-overwrite-confirm-button"))
    await waitFor(() => {
      expect(historyStore.append).toHaveBeenCalled()
    })

    // Open folder: openFileLocation fails -> openProjectFolder fails -> toast.error
    const openBtns = screen.getAllByTestId("export-open-folder-button")
    fireEvent.click(openBtns[0]!)
    await waitFor(() => {
      expect(mocks.toastError).toHaveBeenCalled()
    })

    // Single chapter PDF: readFile fails -> toast.error; then succeeds with absolute path
    fireEvent.click(screen.getByTestId("export-single-pdf-button"))
    await waitFor(() => {
      expect(mocks.toastError.mock.calls.length).toBeGreaterThanOrEqual(2)
    })

    mocks.readFile.mockResolvedValueOnce("---\ntitle: 第一章\n---\n\n# 第一章\n\n正文段落一\n\n正文段落二")
    fireEvent.click(screen.getByTestId("export-single-pdf-button"))
    await waitFor(() => {
      expect(screen.getByTestId("mock-pdf-export-dialog")).toBeInTheDocument()
    })
  })

  it("covers usePreviewChapterLifecycle disk-conflict keepLocal/reloadDisk fallbacks, plain-md leaveFlush, and handleSave/adoption guards", async () => {
    const projectPath = "C:/books/demo"
    const plainPath = "C:/books/demo/wiki/notes.md"
    const chapterPath = "C:/books/demo/wiki/chapters/ch01.md"
    useWikiStore.setState({
      project: { id: "p1", name: "Demo", path: projectPath } as never,
      selectedFile: plainPath,
    })
    const coordinator = getChapterWriteCoordinator()

    mocks.readFile.mockImplementation(async (p: string) => {
      if (p === plainPath) return "磁盘旧笔记"
      return "# 第1章\n\n磁盘旧正文"
    })

    const setFileContent = vi.fn()
    const setSaveStatus = vi.fn()
    const bumpDataVersion = vi.fn()
    const tFn = ((k: string) => k) as never
    const projectObj = { id: "p1", name: "Demo", path: projectPath } as never

    const { result, rerender } = renderHook(
      ({ selectedFile }: { selectedFile: string }) => {
        const mountedRef = useRef(true)
        const loadGenerationRef = useRef(0)
        const loadedFilePathRef = useRef<string | null>(selectedFile)
        const loadedPathSeqRef = useRef<{ path: string; seq: number } | null>(null)
        const committedInputPathRef = useRef<string | null>(selectedFile)
        const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
        const adoptionLeaseRef = useRef(null)
        const adoptionRefreshTokenRef = useRef(0)
        const adoptionStartsRef = useRef(new Map())
        const chapterTitleInputRef = useRef({ path: null as string | null, draft: "", editing: false, dirty: false, revision: 0 })
        const deAiAbortRef = useRef<AbortController | null>(null)
        const deAiGenerationRef = useRef(0)
        const loadingGuardWaitersRef = useRef<Array<{ path: string; resolve: () => void }>>([])
        const recoveredInputRef = useRef(null)
        const tRef = useRef(tFn)
        const writeOwnerRef = useRef({})
        const observedSeqFor = () => coordinator.currentSequence()
        return usePreviewChapterLifecycle({
          adoptionLeaseRef,
          adoptionRefreshPath: "",
          adoptionRefreshToken: 0,
          adoptionRefreshTokenRef,
          adoptionStartsRef,
          bumpDataVersion,
          chapterTitleInputRef,
          clearFinalChapterSaveForPath: vi.fn(),
          committedInputPathRef,
          deAiAbortRef,
          deAiGenerationRef,
          fileContent: "本地修改内容",
          finalChapterSave: null,
          loadGenerationRef,
          loadedFilePathRef,
          loadedPathSeqRef,
          loadingGuardWaitersRef,
          mountedRef,
          observedSeqFor,
          project: projectObj,
          recoveredInputRef,
          recoveryReloadToken: 0,
          saveTimerRef,
          selectedFile,
          setChapterTitleDraft: vi.fn(),
          setChapterTitleEditing: vi.fn(),
          setDeAiPreviewOpen: vi.fn(),
          setDeAiProcessing: vi.fn(),
          setFileContent,
          setFileTree: vi.fn(),
          setLoadedFilePath: vi.fn(),
          setRecoveryReloadToken: vi.fn(),
          setSaveStatus,
          setSelectionTransformOpen: vi.fn(),
          setShowCognition: vi.fn(),
          setShowPersona: vi.fn(),
          showCognition: false,
          showPersona: false,
          t: tFn,
          tRef,
          writeCoordinator: coordinator,
          writeOwnerRef,
        })
      },
      { initialProps: { selectedFile: plainPath } },
    )

    // Wait for initial load
    await waitFor(() => {
      expect(setFileContent).toHaveBeenCalledWith("磁盘旧笔记")
    })

    // Plain markdown immediate save with external disk change -> diskConflict, then keepLocal (fenced & failed) & reloadDisk (readFile fallback)!
    mocks.readFile.mockResolvedValueOnce("外部已被修改的磁盘笔记")
    await act(async () => {
      result.current.handleSave("本地新笔记内容", true, { immediate: true })
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    await waitFor(() => {
      expect(result.current.diskConflict).not.toBeNull()
    })
    // resolveDiskConflictKeepLocal while fenced by active adoption
    const plainLeaseRes = coordinator.beginAdoption(plainPath, {})
    expect(plainLeaseRes.ok).toBe(true)
    await act(async () => {
      await result.current.resolveDiskConflictKeepLocal()
    })
    if (plainLeaseRes.ok && plainLeaseRes.lease) coordinator.releaseAdoption(plainLeaseRes.lease)
    // resolveDiskConflictKeepLocal with writeFileAtomic rejecting -> failed branch
    mocks.writeFileAtomic.mockRejectedValueOnce(new Error("plain force write fail"))
    await act(async () => {
      await result.current.resolveDiskConflictKeepLocal()
    })
    // resolveDiskConflictReloadDisk with readFile throwing -> fallback to snapshot
    mocks.readFile.mockRejectedValueOnce(new Error("reload read fail"))
    await act(async () => {
      await result.current.resolveDiskConflictReloadDisk()
    })
    expect(result.current.diskConflict).toBeNull()

    // Switch from modified plain markdown to chapterPath -> triggers flushChapterBeforeLeave on plain markdown
    result.current.fileContentRef.current = "离开前未保存的笔记改动"
    mocks.readFile.mockResolvedValueOnce("外部已被修改的磁盘笔记")
    mocks.writeFileAtomic.mockRejectedValueOnce(new Error("plain leave write fail"))
    useWikiStore.setState({ selectedFile: chapterPath })
    rerender({ selectedFile: chapterPath })
    await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve() })

    const leaseRes = coordinator.beginAdoption(chapterPath, {})
    expect(leaseRes.ok).toBe(true)
    act(() => {
      result.current.handleSave("# 第1章\n\n被围栏拦住的编辑", false)
    })
    if (leaseRes.ok && leaseRes.lease) coordinator.releaseAdoption(leaseRes.lease)
  })
})
