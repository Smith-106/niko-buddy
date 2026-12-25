// SPDX-License-Identifier: GPL-3.0-only
// @vitest-environment jsdom

import { useRef, useState } from "react"
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { MilkdownProseMirrorSurfaceProps } from "@/components/editor/milkdown-prosemirror-surface"

const uiMocks = vi.hoisted(() => ({
  loadBookRules: vi.fn(),
  saveBookRules: vi.fn(),
  listDirectory: vi.fn(),
  readFile: vi.fn(),
  writeFileAtomic: vi.fn(),
  buildEntityRenamePreview: vi.fn(),
  applyEntityRenameBundle: vi.fn(),
  richSurfaceProps: null as MilkdownProseMirrorSurfaceProps | null,
}))

vi.mock("@/components/editor/milkdown-prosemirror-surface", () => ({
  MilkdownProseMirrorSurface: (props: MilkdownProseMirrorSurfaceProps) => {
    uiMocks.richSurfaceProps = props
    return <div data-testid="mock-milkdown-rich-surface">{props.content}</div>
  },
}))

vi.mock("@/lib/novel/canon", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/canon")>()
  return {
    ...actual,
    loadBookRules: (...args: unknown[]) => uiMocks.loadBookRules(...args),
    saveBookRules: (...args: unknown[]) => uiMocks.saveBookRules(...args),
  }
})

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    listDirectory: (...args: unknown[]) => uiMocks.listDirectory(...args),
    readFile: (...args: unknown[]) => uiMocks.readFile(...args),
    writeFileAtomic: (...args: unknown[]) => uiMocks.writeFileAtomic(...args),
  }
})

vi.mock("@/lib/novel/memory", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/memory")>()
  return {
    ...actual,
    buildEntityRenamePreview: (...args: unknown[]) => uiMocks.buildEntityRenamePreview(...args),
    applyEntityRenameBundle: (...args: unknown[]) => uiMocks.applyEntityRenameBundle(...args),
  }
})

vi.mock("@/lib/wiki-fts-sync", () => ({
  syncWikiFtsAfterWrite: vi.fn().mockResolvedValue(undefined),
}))

import { MilkdownWysiwygEditor } from "@/components/editor/milkdown-wysiwyg-editor"
import {
  clearChapterUndoHistory,
  useWritingUndoHistory,
} from "@/components/editor/writing-undo-history"
import {
  EditorFindReplaceBar,
  useEditorFindReplace,
} from "@/components/editor/editor-find-replace-bar"
import { BookRulesPanel } from "@/components/canon-editor/book-rules-panel"
import { EntityRenameDialog } from "@/components/novel/entity-rename-dialog"
import { EMPTY_BOOK_RULES } from "@/lib/novel/canon"

function FindReplaceHarness({ initialValue }: { initialValue: string }) {
  const [value, setValue] = useState(initialValue)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const headingRef = useRef("# 标题")
  const valueRef = useRef(initialValue)
  const suppressNextChangeRef = useRef(false)
  const controller = useEditorFindReplace({
    value,
    textareaRef,
    headingRef,
    valueRef,
    setValue: (next) => {
      valueRef.current = next
      setValue(next)
    },
    markDirty: vi.fn(),
    rebuild: vi.fn(),
    recordSnapshot: vi.fn(),
    suppressNextChangeRef,
    scheduleRaf: (_k, task) => {
      task()
      return () => {}
    },
    resize: vi.fn(),
    scrollToRange: vi.fn(),
  })
  return (
    <div>
      <textarea
        ref={textareaRef}
        data-testid="fr-textarea"
        value={value}
        onChange={(e) => {
          valueRef.current = e.target.value
          setValue(e.target.value)
        }}
        onKeyDown={(e) => {
          controller.handleTextareaKeyDown(e)
        }}
      />
      <EditorFindReplaceBar controller={controller} />
    </div>
  )
}

describe("Batch 5 UI: Milkdown, writing-undo-history, find-replace, book-rules & entity-rename", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    uiMocks.richSurfaceProps = null
    clearChapterUndoHistory()
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
  })

  it("covers MilkdownWysiwygEditor preview markdown syntax, source keyboard/autosave & rich slash/format handlers", () => {
    vi.useFakeTimers()
    const onSave = vi.fn()
    const onExplicitSave = vi.fn()
    const onChange = vi.fn()

    const richMarkdown = [
      "# Heading 1",
      "## Heading 2",
      "### Heading 3",
      "#### Heading 4",
      "",
      "---",
      "- [x] Done task",
      "- [ ] Open task",
      "1. Ordered item",
      "- Bullet dash",
      "* Bullet star",
      "> Blockquote `code` **bold** *italic* ~~strike~~ [[WikiPage]] [Good](https://example.com) [Bad](javascript:alert(1))",
      "```ts",
      "const x = 1",
      "```",
      "| ColA | ColB |",
      "| --- | --- |",
      "| **A1** | B1 |",
      "```",
      "unclosed fence",
    ].join("\n")

    const { rerender } = render(
      <MilkdownWysiwygEditor
        content={richMarkdown}
        onSave={onSave}
        onExplicitSave={onExplicitSave}
        onChange={onChange}
        defaultSurfaceMode="preview"
      />,
    )
    expect(screen.getByTestId("milkdown-preview-surface")).toBeTruthy()

    // Toggle preview -> source mode
    fireEvent.click(screen.getByTestId("milkdown-toggle-preview"))
    const ta = screen.getByTestId("milkdown-editor-textarea") as HTMLTextAreaElement

    // Source typing, clean revert, autosave debounce, visibilitychange, pagehide & shortcuts
    fireEvent.change(ta, { target: { value: `${richMarkdown}\n/` } })
    expect(onChange).toHaveBeenCalled()
    // Open slash menu via trigger button, navigate ArrowDown/ArrowUp/Escape, re-open & Enter
    fireEvent.click(screen.getByTestId("milkdown-slash-trigger"))
    fireEvent.keyDown(ta, { key: "ArrowDown" })
    fireEvent.keyDown(ta, { key: "ArrowUp" })
    fireEvent.keyDown(ta, { key: "Escape" })
    fireEvent.click(screen.getByTestId("milkdown-slash-trigger"))
    fireEvent.keyDown(ta, { key: "Enter" })
    // IME composing ignored & Ctrl+S explicit save
    fireEvent.keyDown(ta, { key: "s", ctrlKey: true, keyCode: 229 })
    fireEvent.keyDown(ta, { key: "s", ctrlKey: true })
    expect(onExplicitSave).toHaveBeenCalled()

    // Global window Ctrl+S while textarea focused
    ta.focus()
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "s", ctrlKey: true, cancelable: true }))

    // Dirty -> debounce autosave & pagehide/visibilitychange
    fireEvent.change(ta, { target: { value: "changed draft" } })
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" })
    document.dispatchEvent(new Event("visibilitychange"))
    window.dispatchEvent(new Event("pagehide"))
    vi.advanceTimersByTime(300)

    // Revert back to original content marks clean
    fireEvent.change(ta, { target: { value: richMarkdown } })
    // Toolbar format wrap in source mode
    const boldBtn = screen.getByLabelText(/Bold|加粗/i)
    fireEvent.click(boldBtn)

    // Switch to WYSIWYG mode
    fireEvent.click(screen.getByTestId("milkdown-toggle-wysiwyg"))
    expect(uiMocks.richSurfaceProps).not.toBeNull()

    // Rich surface without handle -> fallback text insertion for wrap & slash
    act(() => {
      uiMocks.richSurfaceProps?.onSlashKey?.()
    })
    const slashHandler = uiMocks.richSurfaceProps!.onSlashKeyDown!
    const mkEvt = (key: string, extra: Record<string, unknown> = {}) =>
      ({
        key,
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        preventDefault: vi.fn(),
        nativeEvent: { isComposing: false },
        ...extra,
      }) as unknown as React.KeyboardEvent<HTMLDivElement>

    act(() => {
      expect(slashHandler(mkEvt("ArrowDown"))).toBe(true)
      expect(slashHandler(mkEvt("ArrowUp"))).toBe(true)
      expect(slashHandler(mkEvt("a"))).toBe(true)
    })
    act(() => {
      expect(uiMocks.richSurfaceProps!.onSlashKeyDown!(mkEvt("Backspace"))).toBe(true)
    })
    act(() => {
      expect(uiMocks.richSurfaceProps!.onSlashKeyDown!(mkEvt("Backspace"))).toBe(true)
    })
    // Closed slash returns false
    act(() => {
      expect(uiMocks.richSurfaceProps!.onSlashKeyDown!(mkEvt("ArrowDown"))).toBe(false)
    })

    // Re-open slash, test unknown key -> false, Enter -> fallback insertMarkdown (handle null)
    act(() => {
      uiMocks.richSurfaceProps?.onSlashKey?.()
    })
    act(() => {
      expect(uiMocks.richSurfaceProps!.onSlashKeyDown!(mkEvt("Tab"))).toBe(false)
      expect(uiMocks.richSurfaceProps!.onSlashKeyDown!(mkEvt("Enter"))).toBe(true)
    })

    // Rich wrap without handle -> fallback append; then with handle returning true
    fireEvent.mouseDown(screen.getByLabelText(/Bold|加粗/i))
    fireEvent.click(screen.getByLabelText(/Bold|加粗/i))
    const applyFormat = vi.fn(() => true)
    const insertMarkdown = vi.fn(() => true)
    act(() => {
      uiMocks.richSurfaceProps?.onHandleReady?.({ applyFormat, insertMarkdown })
    })
    fireEvent.click(screen.getByLabelText(/Bold|加粗/i))
    expect(applyFormat).toHaveBeenCalledWith("bold")

    // Rich save & change callbacks + external content prop sync
    act(() => {
      uiMocks.richSurfaceProps?.onChange?.("rich edit")
      uiMocks.richSurfaceProps?.onSave?.("rich saved")
    })
    rerender(
      <MilkdownWysiwygEditor
        content="external updated content"
        onSave={onSave}
        readOnly
        defaultSurfaceMode="wysiwyg"
      />,
    )
    expect(onSave).toHaveBeenCalled()
  })

  it("covers writing-undo-history char budget pruning, >16 chapter LRU, >500 stack cap, coalesce nextValue & IME Enter", () => {
    const ta = document.createElement("textarea")
    ta.value = "init"
    const textareaRef = { current: ta }
    const headingRef = { current: "# H" }
    const valueRef = { current: "init" }
    const setValue = vi.fn((v: string) => {
      valueRef.current = v
    })
    const markDirty = vi.fn()
    const rebuild = vi.fn()
    const resize = vi.fn()
    const scheduleRaf = (_k: string, task: () => void) => {
      task()
      return () => {}
    }

    const { result, rerender } = renderHook(
      ({ filePath }: { filePath: string }) =>
        useWritingUndoHistory({
          filePath,
          textareaRef,
          headingRef,
          valueRef,
          setValue,
          markDirty,
          rebuild,
          scheduleRaf: scheduleRaf as never,
          resize,
        }),
      { initialProps: { filePath: "proj::ch-01.md" } },
    )

    // Coalesce with options.nextValue (small delta vs large delta)
    act(() => {
      result.current.recordSnapshot({ value: "abc", start: 3, end: 3 }, { forceCommit: true })
      result.current.recordSnapshot({ value: "abcd", start: 4, end: 4 }, { nextValue: "abcde" })
      result.current.recordSnapshot(
        { value: "abcde", start: 5, end: 5 },
        { nextValue: "abcde" + "x".repeat(30) },
      )
    })

    // IME Enter ignored
    act(() => {
      result.current.handleEnterKeyDown({
        key: "Enter",
        keyCode: 229,
        nativeEvent: { isComposing: true },
        preventDefault: vi.fn(),
        currentTarget: ta,
      } as unknown as React.KeyboardEvent<HTMLTextAreaElement>)
    })

    // Fill > 16 chapters to trigger MAX_CACHED_UNDO_CHAPTERS LRU eviction
    for (let i = 2; i <= 19; i += 1) {
      rerender({ filePath: `proj::ch-${i}.md` })
      act(() => {
        result.current.recordSnapshot(
          { value: `chapter-${i}`, start: 0, end: 0 },
          { forceCommit: true },
        )
      })
    }

    // Trigger 8MB char budget pruning across inactive chapter + active redo + active undo
    const big1 = "A".repeat(3_200_000)
    const big2 = "B".repeat(3_200_000)
    const big3 = "C".repeat(3_200_000)
    rerender({ filePath: "proj::big-inactive.md" })
    act(() => {
      result.current.recordSnapshot({ value: big1, start: 0, end: 0 }, { forceCommit: true })
    })
    rerender({ filePath: "proj::big-active.md" })
    act(() => {
      result.current.recordSnapshot({ value: big1, start: 0, end: 0 }, { forceCommit: true })
      result.current.recordSnapshot({ value: big2, start: 0, end: 0 }, { forceCommit: true })
      valueRef.current = big3
      ta.value = big3
      // Undo once so redo stack has big3 (3.2MB)
      result.current.handleUndoRedoKeyDown({
        key: "z",
        ctrlKey: true,
        shiftKey: false,
        altKey: false,
        metaKey: false,
        nativeEvent: { isComposing: false },
        preventDefault: vi.fn(),
        currentTarget: ta,
      } as unknown as React.KeyboardEvent<HTMLTextAreaElement>)
      // Push another huge snapshot -> evicts inactive, redo & older undo entries
      result.current.recordSnapshot({ value: big3 + "D", start: 0, end: 0 }, { forceCommit: true })
      result.current.recordSnapshot({ value: big3 + "E", start: 0, end: 0 }, { forceCommit: true })
      result.current.recordSnapshot({ value: big3 + "F", start: 0, end: 0 }, { forceCommit: true })
    })

    // Exceed MAX_WRITING_UNDO_ENTRIES (500)
    rerender({ filePath: "proj::many.md" })
    act(() => {
      for (let i = 0; i <= 505; i += 1) {
        result.current.recordSnapshot({ value: `v${i}`, start: 0, end: 0 }, { forceCommit: true })
      }
    })

    clearChapterUndoHistory("ch-19.md")
    expect(setValue).toHaveBeenCalled()
  })

  it("covers EditorFindReplaceBar regex expansion ($12/$<name>/$$/$&/$`/$'), invalid regex, replaceAll & Escape/IME", () => {
    render(<FindReplaceHarness initialValue={"foo123 bar456\nfoo789"} />)
    const ta = screen.getByTestId("fr-textarea") as HTMLTextAreaElement
    ta.setSelectionRange(0, 3)
    // Ctrl+H opens find+replace with selected query
    fireEvent.keyDown(ta, { key: "h", ctrlKey: true })
    const queryInput = screen.getByTestId("find-replace-query-input") as HTMLInputElement
    const replaceInput = screen.getByTestId("find-replace-replacement-input") as HTMLInputElement

    // Enable regex + case sensitive
    fireEvent.click(screen.getByTestId("find-replace-regex-btn"))
    fireEvent.click(screen.getByTestId("find-replace-case-btn"))

    // Invalid regex displays alert banner
    fireEvent.change(queryInput, { target: { value: "[" } })
    expect(screen.getByTestId("find-replace-regex-error")).toBeTruthy()

    // Named & numbered groups including $12 2-digit fallback, $<missing>, $99, $$, $&, $`, $'
    fireEvent.change(queryInput, { target: { value: "(?<word>foo)(\\d+)" } })
    fireEvent.change(replaceInput, { target: { value: "$$|$&|$`|$'|$<word>|$<missing>|$12|$99" } })
    fireEvent.click(screen.getByTestId("find-replace-next-btn"))
    fireEvent.click(screen.getByTestId("find-replace-prev-btn"))
    fireEvent.click(screen.getByTestId("find-replace-one-btn"))
    expect(ta.value).toContain("$|foo123|")

    // Zero-width regex replaceAll (exercises empty match & cursor guard)
    fireEvent.change(queryInput, { target: { value: "^" } })
    fireEvent.change(replaceInput, { target: { value: ">" } })
    fireEvent.click(screen.getByTestId("find-replace-all-btn"))
    expect(ta.value.startsWith(">")).toBe(true)

    // IME Escape ignored, normal Escape closes
    const bar = screen.getByTestId("editor-find-replace-bar")
    fireEvent.keyDown(bar, { key: "Escape", keyCode: 229 })
    expect(screen.getByTestId("editor-find-replace-bar")).toBeTruthy()
    fireEvent.keyDown(bar, { key: "Escape" })
    expect(screen.queryByTestId("editor-find-replace-bar")).toBeNull()
  })

  it("covers BookRulesPanel era severity select, save error & unmount-mid-request guards", async () => {
    let resolveLoad!: (v: typeof EMPTY_BOOK_RULES) => void
    uiMocks.loadBookRules.mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolveLoad = r
        }),
    )
    const { unmount } = render(<BookRulesPanel projectPath="/proj/rules" />)
    // Unmount before load resolves -> cancelled guard
    unmount()
    await act(async () => {
      resolveLoad(EMPTY_BOOK_RULES)
    })

    // Second render: loaded cleanly, toggle era severity warn <-> error, save fails then unmounts mid-save
    uiMocks.loadBookRules.mockResolvedValueOnce(EMPTY_BOOK_RULES)
    uiMocks.saveBookRules.mockRejectedValueOnce(new Error("save boom"))
    render(<BookRulesPanel projectPath="/proj/rules" />)
    const severitySelect = await screen.findByTestId("book-rules-era-severity")
    fireEvent.change(severitySelect, { target: { value: "error" } })
    fireEvent.change(severitySelect, { target: { value: "warn" } })
    fireEvent.change(screen.getByTestId("book-rules-genre-forbidden"), { target: { value: "禁止系统" } })
    fireEvent.change(screen.getByTestId("book-rules-personality-lock"), { target: { value: "冷静" } })
    const saveBtn = screen.getByTestId("book-rules-save")
    fireEvent.click(saveBtn)
    await waitFor(() => {
      expect(uiMocks.saveBookRules).toHaveBeenCalledTimes(1)
    })

    // Empty projectPath render -> save button disabled
    cleanup()
    uiMocks.loadBookRules.mockResolvedValueOnce(EMPTY_BOOK_RULES)
    render(<BookRulesPanel projectPath="" />)
    await waitFor(() => {
      expect((screen.getByTestId("book-rules-save") as HTMLButtonElement).disabled).toBe(true)
    })
  })

  it("covers EntityRenameDialog validation errors, scan/apply failures, applying close guard & unmount race", async () => {
    const onOpenChange = vi.fn()
    const onRenamed = vi.fn()

    // 1. Scan failure + apply failure + block close while applying
    uiMocks.listDirectory.mockRejectedValueOnce(new Error("fs scan denied"))
    const { rerender } = render(
      <EntityRenameDialog
        open
        onOpenChange={onOpenChange}
        projectPath="/proj/rename"
        initialOldName="旧名"
        onRenamed={onRenamed}
      />,
    )
    const newInput = screen.getByTestId("entity-rename-new-input")
    const oldInput = screen.getByTestId("entity-rename-old-input")
    fireEvent.change(oldInput, { target: { value: "旧主角" } })
    fireEvent.change(newInput, { target: { value: "新主角" } })
    fireEvent.click(screen.getByTestId("entity-rename-preview-btn"))
    await waitFor(() => {
      expect(uiMocks.listDirectory).toHaveBeenCalledTimes(1)
    })

    // 2. Preview succeeds, apply fails
    uiMocks.listDirectory.mockResolvedValueOnce([
      { name: "ch1.md", path: "/proj/rename/wiki/ch1.md", is_dir: false },
    ])
    uiMocks.readFile.mockResolvedValueOnce("旧主角拔剑。")
    uiMocks.buildEntityRenamePreview.mockReturnValueOnce({
      oldName: "旧主角",
      newName: "新主角",
      fileChanges: [
        {
          path: "/proj/rename/wiki/ch1.md",
          kind: "wiki",
          matchCount: 1,
          originalContent: "旧主角拔剑。",
          updatedContent: "新主角拔剑。",
          hunks: [{ line: 1, before: "旧主角拔剑。", after: "新主角拔剑。" }],
        },
      ],
      totalMatches: 1,
      conflicts: [],
    })
    fireEvent.click(screen.getByTestId("entity-rename-preview-btn"))
    const applyBtn = await screen.findByTestId("entity-rename-apply-btn")
    await waitFor(() => {
      expect((applyBtn as HTMLButtonElement).disabled).toBe(false)
    })

    uiMocks.applyEntityRenameBundle.mockRejectedValueOnce(new Error("atomic write fail"))
    fireEvent.click(applyBtn)
    await waitFor(() => {
      expect(uiMocks.applyEntityRenameBundle).toHaveBeenCalledTimes(1)
    })

    // 3. Re-render closed -> resets state
    rerender(
      <EntityRenameDialog
        open={false}
        onOpenChange={onOpenChange}
        projectPath=""
        initialOldName="旧主角"
        onRenamed={onRenamed}
      />,
    )
    expect(onOpenChange).not.toHaveBeenCalled()
  })
})
