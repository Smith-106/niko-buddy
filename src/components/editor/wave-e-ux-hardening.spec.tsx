// MIT License - Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT
// @vitest-environment jsdom

import { useRef, useState } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { isFlushableMarkdownPath } from "@/components/layout/preview-chapter-lifecycle-helpers"
import { usePreviewChapterLifecycle } from "@/components/layout/use-preview-chapter-lifecycle"
import { getChapterWriteCoordinator } from "@/components/layout/preview-panel-helpers"
import { hasRegisteredUnsavedEdits } from "@/components/layout/use-unsaved-close-guard"
import { MilkdownWysiwygEditor } from "./milkdown-wysiwyg-editor"
import { WikiEditor } from "./wiki-editor"
import { getTextareaSelectionToolbarPosition } from "./textarea-measure-mirror"
import { EditorFindReplaceBar, useEditorFindReplace } from "./editor-find-replace-bar"
import { EditorShortcutsDialog, useEditorShortcutsHotkey } from "./editor-shortcuts-dialog"
import { EditorSplitReferencePane } from "./editor-split-reference-pane"
import { CommitTextInput } from "@/components/settings/settings-widgets"
import { useWikiStore } from "@/stores/wiki-store"
import type { FileNode } from "@/types/wiki"
import { estimateChapterGenerationBudget } from "@/lib/novel/chapter"
import { NovelBaseSettingsSection } from "@/components/settings/sections/novel-base-settings-section"

const fsMocks = vi.hoisted(() => ({
  readFile: vi.fn<(path: string) => Promise<string>>(),
  writeFileAtomic: vi.fn<(path: string, content: string) => Promise<void>>(async () => undefined),
  deleteFile: vi.fn<(path: string) => Promise<void>>(async () => undefined),
  isTauri: vi.fn(() => false),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    readFile: fsMocks.readFile,
    writeFileAtomic: fsMocks.writeFileAtomic,
    deleteFile: fsMocks.deleteFile,
  }
})

vi.mock("@/lib/platform", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/platform")>()
  return {
    ...actual,
    isTauri: fsMocks.isTauri,
  }
})

vi.mock("./wiki-reader", () => ({
  WikiReader: ({ body }: { body: string }) => <div data-testid="mock-wiki-reader">{body}</div>,
}))

vi.mock("./milkdown-prosemirror-surface", () => ({
  MilkdownProseMirrorSurface: ({ content }: { content: string }) => (
    <div data-testid="mock-milkdown-rich">{content}</div>
  ),
}))

describe("Wave E UX / Editor / IME Hardening Regressions", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useWikiStore.setState({
      project: { id: "p1", name: "测试书", path: "/proj" },
      selectedFile: "/proj/wiki/chapters/chapter-001.md",
      fileTree: [],
      dataVersion: 1,
      focusMode: false,
    })
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it("UX-01: isFlushableMarkdownPath includes non-chapter markdown docs and excludes binaries/non-md", () => {
    expect(isFlushableMarkdownPath("/proj/wiki/characters/hero.md")).toBe(true)
    expect(isFlushableMarkdownPath("/proj/wiki/outline.md")).toBe(true)
    expect(isFlushableMarkdownPath("/proj/wiki/chapters/chapter-001.md")).toBe(true)
    expect(isFlushableMarkdownPath("/proj/cover.png")).toBe(false)
    expect(isFlushableMarkdownPath("/proj/data.json")).toBe(false)
    expect(isFlushableMarkdownPath(null)).toBe(false)
  })

  it("UX-01: Milkdown Source mode registers unsaved edits with close guard and Ctrl+S triggers immediate onExplicitSave", () => {
    const onSave = vi.fn()
    const onExplicitSave = vi.fn()
    render(
      <MilkdownWysiwygEditor
        content="原始内容"
        onSave={onSave}
        onExplicitSave={onExplicitSave}
        defaultSurfaceMode="source"
      />,
    )
    expect(hasRegisteredUnsavedEdits()).toBe(false)
    const ta = screen.getByTestId("milkdown-editor-textarea") as HTMLTextAreaElement
    fireEvent.change(ta, { target: { value: "修改后设定正文" } })
    expect(hasRegisteredUnsavedEdits()).toBe(true)

    fireEvent.keyDown(ta, { key: "s", ctrlKey: true })
    expect(onExplicitSave).toHaveBeenCalledWith("修改后设定正文")
  })

  it("UX-01 & UX-04: WritingTextarea Ctrl+S saves immediately and IME composition defers onSave until compositionEnd", () => {
    const onSave = vi.fn()
    render(
      <WikiEditor
        content={"# 第1章 启程\n\n初始正文"}
        onSave={onSave}
        immersiveWriting
      />,
    )
    const ta = screen.getByRole("textbox") as HTMLTextAreaElement
    onSave.mockClear()

    // IME 组合期间不触发 onSave 写盘
    fireEvent.compositionStart(ta)
    fireEvent.change(ta, { target: { value: "初始正文nihao" } })
    expect(onSave).not.toHaveBeenCalled()

    // 组合完成一次提交
    fireEvent.change(ta, { target: { value: "初始正文你好" } })
    fireEvent.compositionEnd(ta)
    expect(onSave).toHaveBeenCalledTimes(1)
    expect(onSave).toHaveBeenLastCalledWith("# 第1章 启程\n\n初始正文你好")

    // Ctrl+S 走 immediate 立即写盘
    fireEvent.keyDown(ta, { key: "s", ctrlKey: true })
    expect(onSave).toHaveBeenLastCalledWith("# 第1章 启程\n\n初始正文你好", true, { immediate: true })
  })

  it("UX-04: CommitTextInput ignores Enter during IME composition", () => {
    const onCommit = vi.fn()
    render(<CommitTextInput value="原值" onCommit={onCommit} aria-label="test-input" />)
    const input = screen.getByLabelText("test-input") as HTMLInputElement
    fireEvent.change(input, { target: { value: "新值" } })
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229 })
    expect(onCommit).not.toHaveBeenCalled()

    fireEvent.keyDown(input, { key: "Enter" })
    expect(onCommit).toHaveBeenCalledWith("新值")
  })

  it("UX-08: getTextareaSelectionToolbarPosition caches relative mirror geometry across scroll ticks", () => {
    const ta = document.createElement("textarea")
    ta.value = "第一行测试正文\n第二行选区内容"
    document.body.appendChild(ta)
    try {
      const first = getTextareaSelectionToolbarPosition(ta, 0, 4)
      expect(first).not.toBeNull()
      const mirror = document.querySelector("[data-qmai-measure-mirror='true']") as HTMLDivElement
      expect(mirror).not.toBeNull()
      const rectSpy = vi.spyOn(mirror, "getBoundingClientRect")

      // 相同选区与文本下滚动触发重新定位，应命中缓存不触发明文镜像回流
      ta.scrollTop = 120
      const second = getTextareaSelectionToolbarPosition(ta, 0, 4)
      expect(second).not.toBeNull()
      expect(rectSpy).not.toHaveBeenCalled()
    } finally {
      ta.remove()
    }
  })

  it("UX-10: EditorFindReplaceBar supports lookbehind regex replacement and shows 10000+ badge when truncated", () => {
    const onCommitted = vi.fn()

    function Harness({ initial }: { initial: string }) {
      const [val, setVal] = useState(initial)
      const textareaRef = { current: null as HTMLTextAreaElement | null }
      const headingRef = { current: "" }
      const valueRef = { current: val }
      const suppressNextChangeRef = { current: false }
      const ctrl = useEditorFindReplace({
        value: val,
        textareaRef,
        headingRef,
        valueRef,
        setValue: (next) => {
          valueRef.current = next
          setVal(next)
        },
        markDirty: vi.fn(),
        rebuild: (_h, b) => onCommitted(b),
        recordSnapshot: vi.fn(),
        suppressNextChangeRef,
        scheduleRaf: () => () => {},
        resize: vi.fn(),
        scrollToRange: vi.fn(),
      })
      return (
        <div>
          <textarea
            data-testid="find-host-ta"
            value={val}
            onChange={(e) => setVal(e.target.value)}
            onKeyDown={ctrl.handleTextareaKeyDown}
          />
          <EditorFindReplaceBar controller={ctrl} />
          <div data-testid="val-out">{val}</div>
        </div>
      )
    }

    render(<Harness initial="第1章 与 第2章" />)
    fireEvent.keyDown(screen.getByTestId("find-host-ta"), { key: "h", ctrlKey: true })
    fireEvent.click(screen.getByTestId("find-replace-regex-btn"))
    fireEvent.change(screen.getByTestId("find-replace-query-input"), { target: { value: "(?<=第)\\d+" } })
    fireEvent.change(screen.getByTestId("find-replace-replacement-input"), { target: { value: "9" } })
    fireEvent.click(screen.getByTestId("find-replace-all-btn"))
    expect(screen.getByTestId("val-out").textContent).toBe("第9章 与 第9章")

    cleanup()
    // 超过 10_000 命中时展示截断标记 `10000+`
    render(<Harness initial={"a".repeat(10_050)} />)
    fireEvent.keyDown(screen.getByTestId("find-host-ta"), { key: "h", ctrlKey: true })
    fireEvent.change(screen.getByTestId("find-replace-query-input"), { target: { value: "a" } })
    expect(screen.getByTestId("find-replace-count").textContent).toContain("10000+")
  })

  it("UX-11: EditorSplitReferencePane clears stale preview when filter matches zero documents", async () => {
    const tree: FileNode[] = [
      {
        name: "wiki",
        path: "/proj/wiki",
        is_dir: true,
        children: [{ name: "outline.md", path: "/proj/wiki/outline.md", is_dir: false }],
      },
    ]
    useWikiStore.setState({ fileTree: tree })
    fsMocks.readFile.mockResolvedValue("# 卷纲正文")

    render(<EditorSplitReferencePane currentFilePath="/proj/wiki/chapters/ch1.md" onClose={vi.fn()} />)
    await waitFor(() => {
      expect(screen.getByTestId("mock-wiki-reader").textContent).toContain("卷纲正文")
    })

    fireEvent.change(screen.getByTestId("split-reference-filter-input"), {
      target: { value: "not-matching-anything" },
    })
    await waitFor(() => {
      expect(screen.getByTestId("split-reference-empty")).toBeTruthy()
      expect(screen.queryByTestId("mock-wiki-reader")).toBeNull()
    })
  })

  it("UX-11: EditorShortcutsDialog blocks Ctrl+/ and Shift+? while app lock or another dialog is open and shows Ctrl+\\ for focus", () => {
    const onToggle = vi.fn()

    function LockHarness() {
      useEditorShortcutsHotkey({ onToggle })
      return (
        <div>
          <div data-testid="app-lock-overlay" role="dialog" aria-modal="true" />
          <EditorShortcutsDialog open={true} onOpenChange={vi.fn()} />
        </div>
      )
    }

    render(<LockHarness />)
    fireEvent.keyDown(window, { key: "/", ctrlKey: true })
    fireEvent.keyDown(window, { key: "?", shiftKey: true })
    expect(onToggle).not.toHaveBeenCalled()

    const dialog = screen.getByTestId("editor-shortcuts-dialog")
    expect(dialog.textContent).toContain("\\")
    expect(dialog.textContent).toContain("/")
  })

  it("UX-12: NovelBaseSettingsSection chapter budget estimate updates with literaryPolishAfterGate", () => {
    const offEstimate = estimateChapterGenerationBudget({
      targetWords: 3000,
      deepChapterReview: false,
      enableStage6Polish: false,
      enableL9Lift: false,
      l9MaxRounds: 3,
    })
    const onEstimate = estimateChapterGenerationBudget({
      targetWords: 3000,
      deepChapterReview: false,
      enableStage6Polish: true,
      enableL9Lift: false,
      l9MaxRounds: 3,
    })
    expect(onEstimate.effectiveMaxCalls).toBeGreaterThan(offEstimate.effectiveMaxCalls)

    const baseDraft = {
      maxHistoryMessages: 4,
      aiWorkflowMode: "standard",
      novelConfig: {
        chapterTargetChars: 3000,
        deepChapterReview: false,
        literaryPolishAfterGate: false,
        l9AutoLiftEnabled: false,
      },
    }
    const { rerender } = render(
      <NovelBaseSettingsSection
        draft={baseDraft as never}
        setDraft={vi.fn() as never}
        updateNovelConfig={vi.fn(async () => {})}
      />,
    )
    const textOff = screen.getByTestId("novel-chapter-budget-estimate").textContent

    act(() => {
      rerender(
        <NovelBaseSettingsSection
          draft={{
            ...baseDraft,
            novelConfig: { ...baseDraft.novelConfig, literaryPolishAfterGate: true },
          } as never}
          setDraft={vi.fn() as never}
          updateNovelConfig={vi.fn(async () => {})}
        />,
      )
    })
    const textOn = screen.getByTestId("novel-chapter-budget-estimate").textContent
    expect(textOn).not.toBe(textOff)
  })

  it("STD-002 & STD-005: Milkdown Source auto-saves on blur/unmount and focused Ctrl+S invokes onExplicitSave only once", () => {
    const onSave = vi.fn()
    const onChange = vi.fn()
    const onExplicitSave = vi.fn()
    const { unmount } = render(
      <MilkdownWysiwygEditor
        content="原始设定"
        onSave={onSave}
        onChange={onChange}
        onExplicitSave={onExplicitSave}
        defaultSurfaceMode="source"
      />,
    )
    const ta = screen.getByTestId("milkdown-editor-textarea") as HTMLTextAreaElement
    fireEvent.change(ta, { target: { value: "修改后设定" } })

    // STD-005 & STD-R2-003：textarea 真实聚焦态 Ctrl+S 只触发一次 onExplicitSave，不与全局 window 监听器双触发
    ta.focus()
    fireEvent.keyDown(ta, { key: "s", ctrlKey: true })
    expect(onExplicitSave).toHaveBeenCalledTimes(1)
    expect(onExplicitSave).toHaveBeenCalledWith("修改后设定")

    // STD-002：失焦、切后台 visibilitychange(hidden) 与卸载时自动刷盘触发 onSave（防源码态编辑切页/关闭丢稿）
    fireEvent.change(ta, { target: { value: "失焦刷盘设定" } })
    fireEvent.blur(ta)
    expect(onSave).toHaveBeenCalledWith("失焦刷盘设定")
    expect(onChange).toHaveBeenCalledWith("失焦刷盘设定")

    fireEvent.change(ta, { target: { value: "切后台刷盘设定" } })
    const origVis = Object.getOwnPropertyDescriptor(document, "visibilityState")
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" })
    document.dispatchEvent(new Event("visibilitychange"))
    if (origVis) Object.defineProperty(document, "visibilityState", origVis)
    else delete (document as { visibilityState?: string }).visibilityState
    expect(onSave).toHaveBeenCalledWith("切后台刷盘设定")

    fireEvent.change(ta, { target: { value: "卸载刷盘设定" } })
    unmount()
    expect(onSave).toHaveBeenLastCalledWith("卸载刷盘设定")
    expect(onChange).toHaveBeenLastCalledWith("卸载刷盘设定")
  })

  it("STD-006: WritingTextarea deduplicates post-compositionEnd onChange and resets composingRef on blur", () => {
    const onSave = vi.fn()
    render(
      <WikiEditor
        content={"# 第1章 启程\n\n初始正文"}
        onSave={onSave}
        immersiveWriting
      />,
    )
    const ta = screen.getByRole("textbox") as HTMLTextAreaElement
    onSave.mockClear()

    // 组合结束且随后浏览器紧跟一次同值 onChange：只应提交一次，不重复记录快照
    fireEvent.compositionStart(ta)
    fireEvent.change(ta, { target: { value: "初始正文你好" } })
    fireEvent.compositionEnd(ta)
    fireEvent.change(ta, { target: { value: "初始正文你好" } })
    expect(onSave).toHaveBeenCalledTimes(1)
    expect(onSave).toHaveBeenLastCalledWith("# 第1章 启程\n\n初始正文你好")

    // 组合途中 blur 必须重置 composingRef，后续正常输入仍可触发保存
    onSave.mockClear()
    fireEvent.compositionStart(ta)
    fireEvent.blur(ta)
    fireEvent.change(ta, { target: { value: "初始正文你好，继续写" } })
    expect(onSave).toHaveBeenCalledTimes(1)
    expect(onSave).toHaveBeenLastCalledWith("# 第1章 启程\n\n初始正文你好，继续写")
  })

  it("STD-008: getTextareaSelectionToolbarPosition invalidates WeakMap cache when mirrored typography changes", () => {
    const ta = document.createElement("textarea")
    ta.value = "第一行测试正文\n第二行选区内容"
    ta.style.letterSpacing = "0px"
    document.body.appendChild(ta)
    try {
      const first = getTextareaSelectionToolbarPosition(ta, 0, 4)
      expect(first).not.toBeNull()
      const mirror = document.querySelector("[data-qmai-measure-mirror='true']") as HTMLDivElement
      const rectSpy = vi.spyOn(mirror, "getBoundingClientRect")

      // 样式未变命中缓存
      getTextareaSelectionToolbarPosition(ta, 0, 4)
      expect(rectSpy).not.toHaveBeenCalled()

      // 字距变更必须使缓存失效并重新测量
      ta.style.letterSpacing = "2px"
      getTextareaSelectionToolbarPosition(ta, 0, 4)
      expect(rectSpy).toHaveBeenCalled()
    } finally {
      ta.remove()
    }
  })

  it("STD-001 & STD-003: non-chapter keep-local writes in place without delete/relocate and background write failure after leave retains recovery", async () => {
    const origTauri = fsMocks.isTauri.getMockImplementation()
    fsMocks.isTauri.mockReturnValue(true)
    const coord = getChapterWriteCoordinator()
    const docPath = "/proj/wiki/characters/hero.md"
    const otherPath = "/proj/wiki/outline.md"
    coord.dropRecovery(docPath)
    fsMocks.readFile.mockImplementation(async (path: string) => {
      if (path === docPath) return "# 主角档案\n初始设定"
      if (path === otherPath) return "# 总纲"
      return ""
    })
    useWikiStore.setState({ selectedFile: docPath })

    const stableProject = { id: "p1", name: "测试书", path: "/proj" }
    const stableBump = vi.fn()
    const stableClearFinal = vi.fn()
    const stableSetFileTree = vi.fn()
    const stableObservedSeqFor = () => 0
    const stableT = ((key: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? key) as never

    let captured!: ReturnType<typeof usePreviewChapterLifecycle>
    function LifecycleHarness({ selectedFile }: { selectedFile: string | null }) {
      const [fileContent, setFileContent] = useState("")
      const [, setLoadedFilePath] = useState<string | null>(null)
      const [, setSaveStatus] = useState("")
      const [, setChapterTitleDraft] = useState("")
      const [, setChapterTitleEditing] = useState(false)
      const [, setDeAiPreviewOpen] = useState(false)
      const [, setDeAiProcessing] = useState(false)
      const [, setSelectionTransformOpen] = useState(false)
      const [, setShowCognition] = useState(false)
      const [, setShowPersona] = useState(false)
      const [, setRecoveryReloadToken] = useState(0)
      const adoptionLeaseRef = useRef(null)
      const adoptionRefreshTokenRef = useRef(0)
      const adoptionStartsRef = useRef(new Map())
      const chapterTitleInputRef = useRef({ path: null, draft: "", editing: false, dirty: false, revision: 0 })
      const committedInputPathRef = useRef<string | null>(selectedFile)
      committedInputPathRef.current = selectedFile
      const deAiAbortRef = useRef<AbortController | null>(null)
      const deAiGenerationRef = useRef(0)
      const loadGenerationRef = useRef(0)
      const loadedFilePathRef = useRef<string | null>(selectedFile)
      const loadedPathSeqRef = useRef<{ path: string; seq: number } | null>(null)
      const loadingGuardWaitersRef = useRef<Array<{ path: string; resolve: () => void }>>([])
      const mountedRef = useRef(true)
      const recoveredInputRef = useRef(null)
      const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
      const tRef = useRef(stableT)
      const writeOwnerRef = useRef({})
      captured = usePreviewChapterLifecycle({
        adoptionLeaseRef,
        adoptionRefreshPath: "",
        adoptionRefreshToken: 0,
        adoptionRefreshTokenRef,
        adoptionStartsRef,
        bumpDataVersion: stableBump,
        chapterTitleInputRef,
        clearFinalChapterSaveForPath: stableClearFinal,
        committedInputPathRef,
        deAiAbortRef,
        deAiGenerationRef,
        fileContent,
        finalChapterSave: null,
        loadGenerationRef,
        loadedFilePathRef,
        loadedPathSeqRef,
        loadingGuardWaitersRef,
        mountedRef,
        observedSeqFor: stableObservedSeqFor,
        project: stableProject,
        recoveredInputRef,
        recoveryReloadToken: 0,
        saveTimerRef,
        selectedFile,
        setChapterTitleDraft,
        setChapterTitleEditing,
        setDeAiPreviewOpen,
        setDeAiProcessing,
        setFileContent,
        setFileTree: stableSetFileTree,
        setLoadedFilePath,
        setRecoveryReloadToken,
        setSaveStatus,
        setSelectionTransformOpen,
        setShowCognition,
        setShowPersona,
        showCognition: false,
        showPersona: false,
        t: stableT,
        tRef,
        writeCoordinator: coord,
        writeOwnerRef,
      })
      return null
    }

    try {
      const { rerender } = render(<LifecycleHarness selectedFile={docPath} />)
      await waitFor(() => {
        expect(captured.lastLoadedRef.current).toContain("初始设定")
      })

      // 模拟外部修改磁盘文件触发冲突
      fsMocks.readFile.mockResolvedValueOnce("# 主角档案\n外部磁盘修改版本")
      act(() => {
        captured.handleSave("# 第12章 误含章号标题的设定\n本地最新设定", true, { immediate: true })
      })
      await waitFor(() => {
        expect(captured.diskConflict?.path).toBe(docPath)
      })

      // STD-001：点击「保留本地修改」对非章节设定页必须原路径直写，绝不触发章节迁移或删除
      await act(async () => {
        await captured.resolveDiskConflictKeepLocal()
      })
      expect(fsMocks.writeFileAtomic).toHaveBeenCalledWith(docPath, "# 第12章 误含章号标题的设定\n本地最新设定")
      expect(fsMocks.deleteFile).not.toHaveBeenCalled()
      expect(captured.diskConflict).toBeNull()

      // STD-003：离页后后台写盘失败（非冲突 IO 错）必须将未保存正文写入 recovery 防丢稿
      let rejectWrite!: (err: Error) => void
      fsMocks.writeFileAtomic.mockImplementationOnce(
        () => new Promise<void>((_res, rej) => { rejectWrite = rej }),
      )
      fsMocks.readFile.mockResolvedValueOnce("# 第12章 误含章号标题的设定\n本地最新设定")
      act(() => {
        captured.handleSave("# 主角档案\n离页前后台写入内容", true, { immediate: true })
      })
      await waitFor(() => {
        expect(typeof rejectWrite).toBe("function")
      })
      useWikiStore.setState({ selectedFile: otherPath })
      rerender(<LifecycleHarness selectedFile={otherPath} />)
      await act(async () => {
        rejectWrite(new Error("EACCES disk full"))
      })
      await waitFor(() => {
        expect(coord.peekRecovery(docPath)?.buffer).toBe("# 主角档案\n离页前后台写入内容")
      })
    } finally {
      coord.dropRecovery(docPath)
      if (origTauri) fsMocks.isTauri.mockImplementation(origTauri)
      else fsMocks.isTauri.mockReturnValue(false)
    }
  })
})
