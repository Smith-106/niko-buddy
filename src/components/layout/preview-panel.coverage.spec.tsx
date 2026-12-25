/** @vitest-environment jsdom */
import type React from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { FileNode, WikiProject } from "@/types/wiki"
import type { TrashItem } from "@/lib/trash"
import type { PreviewPanelWriteGate } from "./preview-panel"

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason?: unknown) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

interface CapturedLifecycleParams {
  selectedFile: string | null
  fileContent: string
  setLoadedFilePath: (path: string | null) => void
  loadedPathSeqRef: React.MutableRefObject<{ path: string; seq: number } | null>
  observedSeqFor: (path: string) => number | undefined
  loadingGuardWaitersRef: React.MutableRefObject<Array<{ path: string; resolve: () => void }>>
  recoveredInputRef: React.MutableRefObject<{ path: string } | null>
  chapterTitleInputRef: React.MutableRefObject<{
    draft: string
    editing: boolean
    userIntent: boolean
    dirty: boolean
  }>
  setChapterTitleDraft: (draft: string) => void
  setChapterTitleEditing: (editing: boolean) => void
}

interface CapturedToolbarProps {
  chapterMeta: React.ReactNode
  onTitleFocus: () => void
  onTitleChange: (value: string) => void
  onToggleMoreOpen?: () => void
  onCloseMoreMenu?: () => void
  onToggleChat?: () => void
  onDeAiProcess?: () => void
  onDeAiBatchStart?: () => void
  onIngestOutline?: () => void
  onOpenUnpackOutline?: () => void
  onShowOutlineSnapshot?: () => void
  onSaveAsFinal?: () => void
  onReingest?: () => void
  onFormatWriting?: () => void
  onShowSnapshot?: () => void
  onShowCognition?: () => void
  onShowPersona?: () => void
  onClosePreview?: () => void
  onTitleCommit?: () => void
  onTitleCancel?: () => void
  onToggleSplitReference?: () => void
  onOpenShortcuts?: () => void
}

const pvMocks = vi.hoisted(() => {
  const writeGate = {
    snapshot: vi.fn(),
    beginAdoption: vi.fn(),
    endAdoption: vi.fn(),
  } as unknown as PreviewPanelWriteGate

  const chapterToolbarRef = { current: null as HTMLDivElement | null }
  const titleMeasureRef = { current: null as HTMLSpanElement | null }
  const fileContentRef = { current: "" }
  const handleSave = vi.fn<(markdown: string, explicitSave?: boolean) => void>()

  const holder = {
    lastLifecycleParams: null as CapturedLifecycleParams | null,
    lastToolbarProps: null as CapturedToolbarProps | null,
    lastTransformDialogProps: null as { onSecondaryAction?: () => void } | null,
    diskConflict: null as { path: string; diskContent: string; localContent: string; detectedAt: number } | null,
    diskConflictResolving: false,
    resolveDiskConflictKeepLocal: vi.fn(async () => {}),
    resolveDiskConflictReloadDisk: vi.fn(async () => {}),
    handleCopySelectionTransform: vi.fn(async () => {}),
    writeGate,
    chapterToolbarRef,
    titleMeasureRef,
    fileContentRef,
    handleSave,
    setTitleInput: vi.fn(),
    fileExists: vi.fn<(path: string) => Promise<boolean>>(async () => false),
    listDirectory: vi.fn<(path: string) => Promise<FileNode[]>>(async () => []),
    restoreTrashItem: vi.fn<
      (projectPath: string, id: string) => Promise<{ item: { kind: string }; restoredPath: string }>
    >(),
    wikiState: {
      project: { id: "p1", name: "Book", path: "/proj" } as WikiProject | null,
      selectedFile: null as string | null,
      selectedTrashItem: null as TrashItem | null,
      setSelectedTrashItem: vi.fn(),
      setActiveView: vi.fn(),
      fileContent: "",
      novelMode: true,
      chatExpanded: false,
      setChatExpanded: vi.fn(),
      setFileContent: vi.fn(),
      setFileTree: vi.fn(),
      setSelectedFile: vi.fn(),
      fileTree: [] as FileNode[] | undefined,
      pendingEditorHighlight: null as { path: string } | null,
      setPendingEditorHighlight: vi.fn(),
      bumpDataVersion: vi.fn(),
      finalChapterSave: null,
      setFinalChapterSave: vi.fn(),
      clearFinalChapterSaveForPath: vi.fn(),
    },
    outlineTasks: [] as unknown[],
  }

  holder.setTitleInput = vi.fn(
    (draft: string, editing: boolean, userIntent = false, nextDirty = false) => {
      const params = holder.lastLifecycleParams
      if (!params) return
      params.chapterTitleInputRef.current = {
        draft,
        editing,
        userIntent,
        dirty: nextDirty,
      }
      params.setChapterTitleDraft(draft)
      params.setChapterTitleEditing(editing)
    },
  )

  return holder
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
  const useWikiStore = (selector: (s: typeof pvMocks.wikiState) => unknown) =>
    selector(pvMocks.wikiState)
  Object.assign(useWikiStore, { getState: () => pvMocks.wikiState })
  return { ...actual, useWikiStore }
})

vi.mock("@/stores/outline-generation-store", () => ({
  useOutlineGenerationStore: (selector: (s: { tasks: unknown[] }) => unknown) =>
    selector({ tasks: pvMocks.outlineTasks }),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    fileExists: (path: string) => pvMocks.fileExists(path),
    listDirectory: (path: string) => pvMocks.listDirectory(path),
  }
})

vi.mock("@/lib/trash", () => ({
  restoreTrashItem: (pp: string, id: string) => pvMocks.restoreTrashItem(pp, id),
}))

vi.mock("./use-preview-chapter-lifecycle", () => ({
  usePreviewChapterLifecycle: (params: CapturedLifecycleParams) => {
    pvMocks.lastLifecycleParams = params
    pvMocks.fileContentRef.current = params.fileContent
    return {
      chapterToolbarRef: pvMocks.chapterToolbarRef,
      titleMeasureRef: pvMocks.titleMeasureRef,
      fileContentRef: pvMocks.fileContentRef,
      setTitleInput: pvMocks.setTitleInput,
      handleSave: pvMocks.handleSave,
      writeGate: pvMocks.writeGate,
      diskConflict: pvMocks.diskConflict,
      diskConflictResolving: pvMocks.diskConflictResolving,
      resolveDiskConflictKeepLocal: pvMocks.resolveDiskConflictKeepLocal,
      resolveDiskConflictReloadDisk: pvMocks.resolveDiskConflictReloadDisk,
    }
  },
}))

vi.mock("./use-preview-chapter-actions", () => ({
  usePreviewChapterActions: () => ({
    handleIngestOutline: vi.fn(),
    handleSaveAsFinal: vi.fn(async () => {}),
    handleReingest: vi.fn(async () => {}),
    handleFormatWriting: vi.fn(async () => {}),
    commitChapterTitleDraft: vi.fn(async () => {}),
    cancelChapterTitleEditing: vi.fn(),
  }),
}))

vi.mock("./use-preview-de-ai", () => ({
  usePreviewDeAi: () => ({
    handleDeAiProcess: vi.fn(async () => {}),
    handleDeAiModeChange: vi.fn(async () => {}),
    handleDeAiApply: vi.fn(),
    handleDeAiSaveDraft: vi.fn(async () => {}),
    handleDeAiClose: vi.fn(),
    handleDeAiBatchStart: vi.fn(async () => {}),
    handleDeAiBatchCancel: vi.fn(),
    handleDeAiBatchAcceptAll: vi.fn(async () => {}),
    handleDeAiBatchAcceptChapter: vi.fn(async () => {}),
    handleDeAiBatchRejectChapter: vi.fn(async () => {}),
    handleDeAiBatchClose: vi.fn(),
  }),
}))

vi.mock("./use-preview-selection-transform", () => ({
  usePreviewSelectionTransform: () => ({
    handleSelectionAction: vi.fn(),
    handleSelectionActionCancel: vi.fn(),
    handleApplySelectionTransform: vi.fn(),
    handleCloseSelectionTransform: vi.fn(),
    handleCopySelectionTransform: pvMocks.handleCopySelectionTransform,
  }),
}))

vi.mock("@/components/layout/trash-preview", () => ({
  TrashPreview: (props: { onRestore: () => void; onClose: () => void; restoring: boolean }) => (
    <div data-testid="stub-trash-preview" data-restoring={String(props.restoring)}>
      <button type="button" data-testid="stub-trash-restore" onClick={props.onRestore}>
        restore
      </button>
    </div>
  ),
}))

vi.mock("./preview-chapter-toolbar", () => ({
  ChapterToolbarHeader: (props: CapturedToolbarProps) => {
    pvMocks.lastToolbarProps = props
    return <div data-testid="stub-toolbar">{props.chapterMeta}</div>
  },
}))

vi.mock("@/components/editor/wiki-editor", () => ({
  WikiEditor: () => <div data-testid="stub-wiki-editor" tabIndex={0} />,
}))

vi.mock("@/components/editor/file-preview", () => ({
  FilePreview: () => <div data-testid="stub-file-preview" />,
}))

vi.mock("./chapter-empty-state", () => ({
  ChapterEmptyState: (props: { recentChapters: unknown[] }) => (
    <div data-testid="stub-empty-state" data-count={String(props.recentChapters.length)} />
  ),
}))

vi.mock("./preview-outline-overlays", () => ({
  PreviewOutlineOverlays: () => null,
}))

vi.mock("./preview-cognition-overlays", () => ({
  PreviewCognitionOverlays: () => null,
}))

vi.mock("@/components/novel/de-ai-preview-dialog", () => ({
  DeAiPreviewDialog: () => null,
}))

vi.mock("@/components/novel/de-ai-batch-dialog", () => ({
  DeAiBatchDialog: () => null,
}))

vi.mock("@/components/novel/text-transform-preview-dialog", () => ({
  TextTransformPreviewDialog: (props: { onSecondaryAction?: () => void }) => {
    pvMocks.lastTransformDialogProps = props
    return null
  },
}))

import { PreviewPanel } from "./preview-panel"

const CHAPTER_PATH = "/proj/wiki/chapters/ch1.md"
const NOTE_PATH = "/proj/wiki/notes/note1.md"
const OUTLINE_PATH = "/proj/wiki/outlines/o1.md"

const REVISED_CHAPTER_MD = [
  "---",
  "type: chapter",
  'title: "第一章"',
  "chapter_number: 1",
  "chapter_status: revised",
  "---",
  "",
  "# 第一章",
  "",
  "修订正文。",
].join("\n")

beforeEach(() => {
  vi.clearAllMocks()
  pvMocks.lastLifecycleParams = null
  pvMocks.lastToolbarProps = null
  pvMocks.fileExists.mockResolvedValue(false)
  pvMocks.listDirectory.mockResolvedValue([])
  pvMocks.outlineTasks = []
  pvMocks.wikiState.project = { id: "p1", name: "Book", path: "/proj" }
  pvMocks.wikiState.selectedFile = null
  pvMocks.wikiState.selectedTrashItem = null
  pvMocks.wikiState.fileContent = ""
  pvMocks.wikiState.novelMode = true
  pvMocks.wikiState.fileTree = []
  pvMocks.wikiState.pendingEditorHighlight = null
  pvMocks.wikiState.finalChapterSave = null
})

afterEach(() => cleanup())

describe("PreviewPanel complementary branch coverage", () => {
  it("handles undefined fileTree fallback in empty state (L1033)", () => {
    pvMocks.wikiState.fileTree = undefined
    pvMocks.wikiState.selectedFile = null
    render(<PreviewPanel />)
    expect(screen.getByTestId("stub-empty-state").getAttribute("data-count")).toBe("0")
  })

  it("ignores outline snapshot fileExists resolve and reject after unmount (L366, L369)", async () => {
    pvMocks.wikiState.selectedFile = OUTLINE_PATH
    pvMocks.wikiState.novelMode = true

    const existsOk = deferred<boolean>()
    pvMocks.fileExists.mockReturnValueOnce(existsOk.promise)
    const v1 = render(<PreviewPanel />)
    await waitFor(() => expect(pvMocks.fileExists).toHaveBeenCalledTimes(1))
    v1.unmount()
    await act(async () => {
      existsOk.resolve(true)
    })

    const existsErr = deferred<boolean>()
    pvMocks.fileExists.mockReturnValueOnce(existsErr.promise)
    const v2 = render(<PreviewPanel />)
    await waitFor(() => expect(pvMocks.fileExists).toHaveBeenCalledTimes(2))
    v2.unmount()
    await act(async () => {
      existsErr.reject(new Error("io fail"))
    })
  })

  it("covers trash restore guards (no project, in-flight re-entry) and chapter vs history outcomes (L651, L663)", async () => {
    const trashItem = {
      id: "trash-1",
      originalPath: CHAPTER_PATH,
      kind: "chapter",
      title: "第一章",
      deletedAt: "2026-12-08T00:00:00Z",
    } as unknown as TrashItem

    // !store.project early return
    pvMocks.wikiState.project = null
    pvMocks.wikiState.selectedTrashItem = trashItem
    const { rerender } = render(<PreviewPanel />)
    fireEvent.click(screen.getByTestId("stub-trash-restore"))
    expect(pvMocks.restoreTrashItem).not.toHaveBeenCalled()

    // In-flight re-entry + non-history restore
    pvMocks.wikiState.project = { id: "p1", name: "Book", path: "/proj" }
    rerender(<PreviewPanel />)
    const dChapter = deferred<{ item: { kind: string }; restoredPath: string }>()
    pvMocks.restoreTrashItem.mockReturnValueOnce(dChapter.promise)
    fireEvent.click(screen.getByTestId("stub-trash-restore"))
    await waitFor(() =>
      expect(screen.getByTestId("stub-trash-preview").getAttribute("data-restoring")).toBe("true"),
    )
    fireEvent.click(screen.getByTestId("stub-trash-restore"))
    expect(pvMocks.restoreTrashItem).toHaveBeenCalledTimes(1)
    await act(async () => {
      dChapter.resolve({ item: { kind: "chapter" }, restoredPath: CHAPTER_PATH })
    })
    expect(pvMocks.wikiState.setActiveView).toHaveBeenCalledWith("wiki")
    expect(pvMocks.wikiState.setSelectedFile).toHaveBeenCalledWith(CHAPTER_PATH)

    // History restore skips switching view/selectedFile
    pvMocks.wikiState.setActiveView.mockClear()
    pvMocks.wikiState.setSelectedFile.mockClear()
    pvMocks.restoreTrashItem.mockResolvedValueOnce({
      item: { kind: "history" },
      restoredPath: "/proj/.novel/history/h1.md",
    })
    await act(async () => {
      fireEvent.click(screen.getByTestId("stub-trash-restore"))
    })
    await waitFor(() => expect(pvMocks.restoreTrashItem).toHaveBeenCalledTimes(2))
    expect(pvMocks.wikiState.setActiveView).not.toHaveBeenCalled()
    expect(pvMocks.wikiState.setSelectedFile).not.toHaveBeenCalled()
  })

  it("covers observedSeqFor mismatch, loadingGuardWaiters filtering, writeGateRef replacement, revised/null ChapterStatusMeta, Meta+S shortcut, and dirty title refocus", () => {
    const writeGateRef: React.MutableRefObject<PreviewPanelWriteGate | null> = { current: null }
    pvMocks.wikiState.selectedFile = NOTE_PATH
    pvMocks.wikiState.fileContent = "# 笔记"
    const { rerender, unmount } = render(<PreviewPanel writeGateRef={writeGateRef} />)

    // Mark note loaded -> L703: ChapterStatusMeta renders null when chapterHeader is null
    act(() => {
      pvMocks.lastLifecycleParams?.setLoadedFilePath(NOTE_PATH)
    })
    expect(screen.getByTestId("stub-toolbar").textContent).toBe("")

    // Switch to revised chapter -> L709: revised status title
    pvMocks.wikiState.selectedFile = CHAPTER_PATH
    pvMocks.wikiState.fileContent = REVISED_CHAPTER_MD
    rerender(<PreviewPanel writeGateRef={writeGateRef} />)
    act(() => {
      pvMocks.lastLifecycleParams?.setLoadedFilePath(CHAPTER_PATH)
    })
    expect(screen.getByTitle("preview.revisedStatusTitle")).toBeTruthy()

    // L188: observedSeqFor matching vs mismatching path
    const params = pvMocks.lastLifecycleParams
    expect(params).not.toBeNull()
    if (params) {
      params.loadedPathSeqRef.current = { path: CHAPTER_PATH, seq: 9 }
      expect(params.observedSeqFor(CHAPTER_PATH)).toBe(9)
      expect(params.observedSeqFor("/proj/wiki/chapters/other.md")).toBeUndefined()
    }

    // L198: loadingGuardWaiters keeps matching waiter and resolves non-matching waiter
    const stayResolve = vi.fn()
    const resolveOther = vi.fn()
    params?.loadingGuardWaitersRef.current.push(
      { path: CHAPTER_PATH, resolve: stayResolve },
      { path: "/proj/wiki/chapters/other.md", resolve: resolveOther },
    )
    rerender(<PreviewPanel writeGateRef={writeGateRef} />)
    expect(stayResolve).not.toHaveBeenCalled()
    expect(resolveOther).toHaveBeenCalledTimes(1)

    // L772: Meta+S without recovery (implicit else) and with matching recovery (calls handleSave)
    const editor = screen.getByTestId("stub-wiki-editor")
    fireEvent.keyDown(editor, { key: "s", metaKey: true, ctrlKey: false })
    expect(pvMocks.handleSave).not.toHaveBeenCalled()
    if (params) {
      params.recoveredInputRef.current = { path: CHAPTER_PATH }
    }
    fireEvent.keyDown(editor, { key: "s", metaKey: true, ctrlKey: false })
    expect(pvMocks.handleSave).toHaveBeenCalledWith(REVISED_CHAPTER_MD, true)

    // L971: onTitleFocus while already editing & dirty preserves draft and dirty flag
    act(() => {
      pvMocks.lastToolbarProps?.onTitleFocus()
    })
    act(() => {
      pvMocks.lastToolbarProps?.onTitleChange("修改后的标题")
    })
    pvMocks.setTitleInput.mockClear()
    act(() => {
      pvMocks.lastToolbarProps?.onTitleFocus()
    })
    expect(pvMocks.setTitleInput).toHaveBeenCalledWith("修改后的标题", true, false, true)

    // L521: unmount does not overwrite writeGateRef when replaced by another gate
    const replacementGate = { snapshot: vi.fn() } as unknown as PreviewPanelWriteGate
    writeGateRef.current = replacementGate
    unmount()
    expect(writeGateRef.current).toBe(replacementGate)
    expect(stayResolve).toHaveBeenCalledTimes(1)
  })

  it("exercises toolbar action callbacks, transform secondary copy, and disk conflict banner actions", () => {
    pvMocks.wikiState.selectedFile = CHAPTER_PATH
    pvMocks.wikiState.fileContent = REVISED_CHAPTER_MD
    pvMocks.diskConflict = {
      path: CHAPTER_PATH,
      diskContent: "disk line",
      localContent: "local line",
      detectedAt: 1700000000000,
    }
    pvMocks.diskConflictResolving = false
    pvMocks.resolveDiskConflictKeepLocal.mockClear()
    pvMocks.resolveDiskConflictReloadDisk.mockClear()
    pvMocks.handleCopySelectionTransform.mockClear()

    render(<PreviewPanel />)
    act(() => {
      pvMocks.lastLifecycleParams?.setLoadedFilePath(CHAPTER_PATH)
    })

    const tb = pvMocks.lastToolbarProps
    expect(tb).not.toBeNull()
    act(() => {
      tb?.onToggleMoreOpen?.()
      tb?.onCloseMoreMenu?.()
      tb?.onToggleChat?.()
      tb?.onDeAiProcess?.()
      tb?.onDeAiBatchStart?.()
      tb?.onIngestOutline?.()
      tb?.onOpenUnpackOutline?.()
      tb?.onShowOutlineSnapshot?.()
      tb?.onSaveAsFinal?.()
      tb?.onReingest?.()
      tb?.onFormatWriting?.()
      tb?.onShowSnapshot?.()
      tb?.onShowCognition?.()
      tb?.onShowPersona?.()
      tb?.onTitleCommit?.()
      tb?.onTitleCancel?.()
      tb?.onToggleSplitReference?.()
      tb?.onOpenShortcuts?.()
      pvMocks.lastTransformDialogProps?.onSecondaryAction?.()
    })
    expect(pvMocks.handleCopySelectionTransform).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByTestId("disk-conflict-keep-local"))
    fireEvent.click(screen.getByTestId("disk-conflict-reload-disk"))
    expect(pvMocks.resolveDiskConflictKeepLocal).toHaveBeenCalledTimes(1)
    expect(pvMocks.resolveDiskConflictReloadDisk).toHaveBeenCalledTimes(1)

    act(() => {
      tb?.onClosePreview?.()
    })
    expect(pvMocks.wikiState.setSelectedFile).toHaveBeenCalledWith(null)
    pvMocks.diskConflict = null
  })
})
