// @vitest-environment jsdom
// SPDX-License-Identifier: GPL-3.0-only

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as jestDomMatchers from "@testing-library/jest-dom/matchers"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { useRef, useState } from "react"

expect.extend(jestDomMatchers)

const mocks = vi.hoisted(() => ({
  readFile: vi.fn(async (_p: string) => ""),
  writeFileAtomic: vi.fn(async (_p: string, _c: string) => {}),
  listDirectory: vi.fn(async (_p: string) => [] as unknown[]),
  deleteFile: vi.fn(async (_p: string) => {}),
  fileExists: vi.fn(async (_p: string) => false),
  requestConfirm: vi.fn(async (_msg: string) => true),
  loadCognitionState: vi.fn(async () => null),
  loadEmotionLedger: vi.fn(async () => ({ entries: [] })),
  loadDashboardIssueState: vi.fn(async () => ({})),
  exportEvidenceChainForReview: vi.fn(() => ({ json: "{}" })),
  startNovelReviewRun: vi.fn(async () => {}),
  startSixDimensionReviewRun: vi.fn(async () => {}),
  findChapterFileByNumber: vi.fn(async (_pp: string, _num: number) => null as string | null),
  listChapterDrafts: vi.fn(async () => [] as unknown[]),
  recoverInterruptedDrafts: vi.fn(async () => {}),
  resolveChapterDraftAdoptionTarget: vi.fn(async () => "C:/books/demo/chapters/ch01.md"),
  beginDraftConfirmation: vi.fn(async () => {}),
  cancelDraftConfirmation: vi.fn(async () => {}),
  discardChapterDraft: vi.fn(async () => {}),
  writeDraft: vi.fn(async () => {}),
  adoptMainControlDraft: vi.fn(async () => ({
    formalChapterPath: "C:/books/demo/chapters/ch01.md",
    ingest: { status: "skipped" },
  })),
  prepareInteractiveChapterSnapshot: vi.fn(),
  commitInteractiveChapterSnapshot: vi.fn(),
  removeStagedSnapshot: vi.fn(async () => {}),
  buildInteractiveIngestPrompt: vi.fn(() => "extract prompt"),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    readFile: (p: string) => mocks.readFile(p),
    writeFileAtomic: (p: string, c: string) => mocks.writeFileAtomic(p, c),
    listDirectory: (p: string) => mocks.listDirectory(p),
    deleteFile: (p: string) => mocks.deleteFile(p),
    fileExists: (p: string) => mocks.fileExists(p),
  }
})

vi.mock("@/lib/confirm-dialog", () => ({
  requestConfirm: (msg: string) => mocks.requestConfirm(msg),
}))

vi.mock("@/lib/novel/character", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/character")>()
  return {
    ...actual,
    loadCognitionState: () => mocks.loadCognitionState(),
    loadEmotionLedger: () => mocks.loadEmotionLedger(),
  }
})

vi.mock("@/lib/dashboard-issue-actions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/dashboard-issue-actions")>()
  return {
    ...actual,
    loadDashboardIssueState: () => mocks.loadDashboardIssueState(),
  }
})

vi.mock("@/lib/novel/export-kit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/export-kit")>()
  return {
    ...actual,
    exportEvidenceChainForReview: () => mocks.exportEvidenceChainForReview(),
  }
})

vi.mock("@/lib/novel/review", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/review")>()
  return {
    ...actual,
    startNovelReviewRun: () => mocks.startNovelReviewRun(),
    startSixDimensionReviewRun: () => mocks.startSixDimensionReviewRun(),
  }
})

vi.mock("@/lib/novel/chapter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/chapter")>()
  return {
    ...actual,
    findChapterFileByNumber: (pp: string, n: number) => mocks.findChapterFileByNumber(pp, n),
    listChapterDrafts: () => mocks.listChapterDrafts(),
    recoverInterruptedDrafts: () => mocks.recoverInterruptedDrafts(),
    resolveChapterDraftAdoptionTarget: () => mocks.resolveChapterDraftAdoptionTarget(),
    beginDraftConfirmation: () => mocks.beginDraftConfirmation(),
    cancelDraftConfirmation: () => mocks.cancelDraftConfirmation(),
    discardChapterDraft: () => mocks.discardChapterDraft(),
    writeDraft: () => mocks.writeDraft(),
  }
})

vi.mock("@/lib/novel/control-plane", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/control-plane")>()
  return {
    ...actual,
    adoptMainControlDraft: () => mocks.adoptMainControlDraft(),
  }
})

vi.mock("@/lib/novel/pipeline", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/pipeline")>()
  return {
    ...actual,
    buildIngestActivity: () => ({ id: "act-1", kind: "ingest", summary: "ok", timestamp: Date.now() }),
    formatDraftAdoptNote: () => "adopted ok",
  }
})

vi.mock("@/lib/novel/memory", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/memory")>()
  return {
    ...actual,
    prepareInteractiveChapterSnapshot: (...a: unknown[]) => mocks.prepareInteractiveChapterSnapshot(...a),
    commitInteractiveChapterSnapshot: (...a: unknown[]) => mocks.commitInteractiveChapterSnapshot(...a),
    buildInteractiveIngestPrompt: () => mocks.buildInteractiveIngestPrompt(),
  }
})

vi.mock("@/lib/mcp/snapshot-staging-tool", () => ({
  removeStagedSnapshot: () => mocks.removeStagedSnapshot(),
}))

vi.mock("@/components/editor/milkdown-wysiwyg-editor", () => ({
  default: ({ content, onSave, onExplicitSave }: { content: string; onSave: (s: string) => void; onExplicitSave?: (s: string) => void }) => (
    <div data-testid="mock-milkdown-editor">
      <span>{content}</span>
      <button type="button" data-testid="mock-milkdown-save" onClick={() => onSave("md-save")}>save</button>
      <button type="button" data-testid="mock-milkdown-explicit-save" onClick={() => onExplicitSave?.("md-explicit")}>explicit</button>
    </div>
  ),
}))

vi.mock("@/components/editor/backlinks-panel", () => ({
  BacklinksPanel: () => <div data-testid="mock-backlinks" />,
}))

vi.mock("@/components/editor/wiki-editor-inline-hints", () => ({
  WikiEditorInlineHints: ({ onLocateHint }: { onLocateHint?: (h: { line: number; startOffset: number; endOffset: number }) => void }) => (
    <button
      type="button"
      data-testid="mock-locate-hint-btn"
      onClick={() => onLocateHint?.({ line: 2, startOffset: 0, endOffset: 3 })}
    >
      locate
    </button>
  ),
}))

import { useWikiStore } from "@/stores/wiki-store"
import { WikiEditor } from "@/components/editor/wiki-editor"
import {
  clearChapterUndoHistory,
  useWritingUndoHistory,
  type WritingRafKey,
} from "@/components/editor/writing-undo-history"
import {
  EditorFindReplaceBar,
  useEditorFindReplace,
} from "@/components/editor/editor-find-replace-bar"
import {
  computeReviewDimensionMeters,
  executeReviewItemAction,
  exportReviewEvidenceChain,
  openNovelReviewChapterAction,
  runNovelReviewAction,
  useReviewBatchControls,
  useReviewProjectEffects,
} from "@/components/review/review-view-helpers"
import { MainControlDraftAdoptBlock } from "@/components/novel/main-control-draft-adopt-block"
import { getChapterWriteCoordinator } from "@/components/layout/preview-panel-helpers"
import {
  AntigravitySnapshotIngestDialog,
  collectFormalChapterCandidates,
} from "@/components/novel/antigravity-snapshot-ingest-dialog"

function UndoHistoryHarness({ filePath, initial }: { filePath: string; initial: string }) {
  const [value, setValue] = useState(initial)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const headingRef = useRef("第一章")
  const valueRef = useRef(value)
  valueRef.current = value
  const hook = useWritingUndoHistory({
    filePath,
    textareaRef,
    headingRef,
    valueRef,
    setValue,
    markDirty: vi.fn(),
    rebuild: vi.fn(),
    scheduleRaf: (_k: WritingRafKey, fn: () => void) => { fn(); return () => {} },
    resize: vi.fn(),
  })
  return (
    <div>
      <textarea
        ref={textareaRef}
        data-testid="undo-harness-ta"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          if (!hook.handleUndoRedoKeyDown(e)) hook.handleEnterKeyDown(e)
        }}
      />
      <button
        type="button"
        data-testid="undo-record-5mb"
        onClick={() => {
          const big = "X".repeat(5_000_000)
          hook.recordSnapshot({ value: big, start: 0, end: 0 }, { forceCommit: true })
          valueRef.current = "Y".repeat(5_000_000)
          setValue("Y".repeat(5_000_000))
        }}
      >
        big
      </button>
      <button
        type="button"
        data-testid="undo-record-2x5mb"
        onClick={() => {
          hook.recordSnapshot({ value: "A".repeat(5_000_000), start: 0, end: 0 }, { forceCommit: true })
          hook.recordSnapshot({ value: "B".repeat(5_000_000), start: 0, end: 0 }, { forceCommit: true })
        }}
      >
        big2
      </button>
      <button
        type="button"
        data-testid="undo-coalesce-tests"
        onClick={() => {
          hook.recordSnapshot({ value: "abc", start: 3, end: 3 })
          hook.recordSnapshot({ value: "abcd", start: 4, end: 4 }, { nextValue: "abcd" + "z".repeat(20) })
          hook.recordSnapshot({ value: "abcd。", start: 5, end: 5 })
          hook.recordExternalReplacement({ value: "ext", start: 0, end: 0 })
        }}
      >
        coalesce
      </button>
      <button
        type="button"
        data-testid="undo-fill-501"
        onClick={() => {
          for (let i = 0; i < 502; i += 1) {
            hook.recordSnapshot({ value: `v-${i}`, start: 0, end: 0 }, { forceCommit: true })
          }
        }}
      >
        fill501
      </button>
    </div>
  )
}

function FindReplaceHarness({ initial }: { initial: string }) {
  const [value, setValue] = useState(initial)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const headingRef = useRef("")
  const valueRef = useRef(value)
  valueRef.current = value
  const suppressNextChangeRef = useRef(false)
  const controller = useEditorFindReplace({
    value,
    textareaRef,
    headingRef,
    valueRef,
    setValue,
    markDirty: vi.fn(),
    rebuild: vi.fn(),
    recordSnapshot: vi.fn(),
    suppressNextChangeRef,
    scheduleRaf: (_k: WritingRafKey, fn: () => void) => { fn(); return () => {} },
    resize: vi.fn(),
    scrollToRange: vi.fn(),
  })
  return (
    <div>
      <EditorFindReplaceBar controller={controller} />
      <textarea
        ref={textareaRef}
        data-testid="fr-ta"
        value={value}
        onChange={(e) => { valueRef.current = e.target.value; setValue(e.target.value) }}
        onKeyDown={(e) => { controller.handleTextareaKeyDown(e) }}
      />
      <button type="button" data-testid="fr-replace-one-direct" onClick={() => controller.replaceCurrent()}>one</button>
      <button type="button" data-testid="fr-replace-all-direct" onClick={() => controller.replaceAll()}>all</button>
      <button
        type="button"
        data-testid="fr-mutate-live"
        onClick={() => { valueRef.current = "alpha beta alpha"; controller.replaceAll() }}
      >
        live
      </button>
    </div>
  )
}

function ReviewHooksHarness({ projectPath }: { projectPath: string }) {
  const [items, setItems] = useState<Array<{
    id: string
    title: string
    description: string
    type: string
    resolved: boolean
    resolvedAction?: string
    options: Array<{ label: string; action: string }>
  }>>([
    { id: "side", title: "Del", description: "", type: "consistency", resolved: false, options: [{ label: "D", action: "delete:/tmp/x" }] },
    { id: "safe", title: "Safe", description: "", type: "consistency", resolved: false, options: [{ label: "OK", action: "plain" }] },
  ])
  const resolveItem = vi.fn((id: string, action: string) => {
    setItems((prev) => prev.map((it) => (it.id === id ? { ...it, resolved: true, resolvedAction: action } : it)))
  })
  const effects = useReviewProjectEffects({
    novelMode: true,
    project: { id: "p1", name: "Demo", path: projectPath } as never,
    dataVersion: 1,
    novelReviewResults: [],
  })
  const batch = useReviewBatchControls({
    items: items as never,
    setItems: setItems as never,
    resolveItem,
    t: ((k: string) => k) as never,
  })
  return (
    <div>
      <span data-testid="review-effects-cognition">{String(effects.cognitionState)}</span>
      <span data-testid="review-batch-skipped">{batch.skippedSideEffectCount}</span>
      <button type="button" data-testid="review-batch-accept" onClick={() => void batch.handleBatchAccept()}>accept</button>
      <button type="button" data-testid="review-batch-undo" onClick={() => batch.handleBatchUndo()}>undo</button>
    </div>
  )
}

describe("release v2.52 coverage UI batch 6B — editor, undo, find-replace, review helpers, draft adopt", () => {
  const initialWikiState = useWikiStore.getState()

  beforeEach(() => {
    vi.clearAllMocks()
    clearChapterUndoHistory()
    useWikiStore.setState(initialWikiState, true)
  })

  afterEach(() => {
    cleanup()
    clearChapterUndoHistory()
    vi.useRealTimers()
  })

  it("covers WikiEditor immersive composition/blur/Ctrl+S/selection-custom-rewrite/locateHint/highlight-null and bare math blocks", async () => {
    const onSave = vi.fn()
    const onSelectionAction = vi.fn()
    const onHighlightHandled = vi.fn()
    useWikiStore.setState({
      project: { id: "p1", name: "Demo", path: "C:/books/demo" } as never,
      selectedFile: "chapters/ch01.md",
    })

    const { rerender } = render(
      <WikiEditor
        content={"# 第一章\n\n第一行文本\n第二行文本"}
        onSave={onSave}
        immersiveWriting
        onSelectionAction={onSelectionAction}
        highlightRequest={{ path: "chapters/ch01.md", text: "不存在的文本", nonce: 1 }}
        onHighlightHandled={onHighlightHandled}
      />,
    )

    await waitFor(() => {
      expect(onHighlightHandled).toHaveBeenCalled()
    })

    const ta = screen.getByRole("textbox") as HTMLTextAreaElement
    // Simulate fast-path resize expansion (scrollHeight > clientHeight on same line count)
    Object.defineProperty(ta, "clientHeight", { value: 20, configurable: true })
    Object.defineProperty(ta, "scrollHeight", { value: 120, configurable: true })

    // Composition start -> onChange while composing -> compositionEnd unchanged -> duplicate onChange
    fireEvent.compositionStart(ta)
    fireEvent.change(ta, { target: { value: "第一行文本\n第二行文本" } })
    fireEvent.compositionEnd(ta, { target: { value: "第一行文本\n第二行文本" } })
    fireEvent.change(ta, { target: { value: "第一行文本\n第二行文本" } })

    // Composition start -> blur while still composing (changed value commits!)
    fireEvent.compositionStart(ta)
    fireEvent.change(ta, { target: { value: "第一行改写\n第二行文本" } })
    fireEvent.blur(ta)

    // Ctrl+S immediate save
    fireEvent.keyDown(ta, { key: "s", ctrlKey: true })
    expect(onSave).toHaveBeenCalledWith(expect.any(String), true, { immediate: true })

    // Selection + click custom rewrite button (hits SelectionFloatingToolbar onOpenInlineAi!)
    ta.focus()
    ta.setSelectionRange(0, 4)
    fireEvent.select(ta)
    const customBtn = await screen.findByTestId("selection-toolbar-custom-rewrite")
    fireEvent.mouseDown(customBtn)
    fireEvent.click(customBtn)

    // Locate hint triggers scrollWritingTextareaToLine (including without scrollTo)
    const scrollParent = ta.closest(".immersive-scroll-container") as HTMLElement | null
    if (scrollParent) {
      Object.defineProperty(scrollParent, "scrollTo", { value: undefined, configurable: true })
    }
    fireEvent.click(screen.getByTestId("mock-locate-hint-btn"))

    // Active element formatted-equivalent prop sync + external replacement on same file
    rerender(
      <WikiEditor
        content={"# 第一章\n\n外部替换的新内容"}
        onSave={onSave}
        immersiveWriting
        onSelectionAction={onSelectionAction}
      />,
    )
    cleanup()

    // Non-immersive edit mode wraps bare \begin{align}...\end{align} math blocks & explicit Milkdown save
    render(
      <WikiEditor
        content={"---\ntitle: Math\n---\n\\begin{align}x=1\\end{align}"}
        onSave={onSave}
        defaultMode="edit"
      />,
    )
    expect(await screen.findByTestId("mock-milkdown-editor")).toHaveTextContent("$$")
    fireEvent.click(screen.getByTestId("mock-milkdown-save"))
    fireEvent.click(screen.getByTestId("mock-milkdown-explicit-save"))
    expect(onSave).toHaveBeenCalledWith(expect.stringContaining("md-explicit"), true, { immediate: true })
  })

  it("covers writing-undo-history redo/undo 8MB budget eviction, :: cache key, >16 chapters LRU, coalescing, and IME enter", () => {
    // Seed 18 chapters to hit MAX_CACHED_UNDO_CHAPTERS (16) eviction
    const { rerender } = render(<UndoHistoryHarness filePath="proj::ch-0.md" initial="start" />)
    for (let i = 1; i <= 18; i += 1) {
      rerender(<UndoHistoryHarness filePath={`proj::ch-${i}.md`} initial={`s-${i}`} />)
    }

    // Clear via suffix matching ::
    clearChapterUndoHistory("ch-18.md")
    fireEvent.click(screen.getByTestId("undo-coalesce-tests"))

    // 5MB undo + 5MB current -> Ctrl+Z pushes 5MB into redo (>8MB total!) -> prunes redo stack!
    fireEvent.click(screen.getByTestId("undo-record-5mb"))
    const ta = screen.getByTestId("undo-harness-ta") as HTMLTextAreaElement
    fireEvent.keyDown(ta, { key: "z", ctrlKey: true })

    // 2x5MB undo -> prunes oldest undo entry
    fireEvent.click(screen.getByTestId("undo-record-2x5mb"))

    // IME composing Enter ignored
    fireEvent.keyDown(ta, { key: "Enter", isComposing: true })

    // >500 entries + undo pushes into destStack
    clearChapterUndoHistory()
    rerender(<UndoHistoryHarness filePath="proj::big500.md" initial="init" />)
    fireEvent.click(screen.getByTestId("undo-fill-501"))
    for (let i = 0; i < 501; i += 1) {
      fireEvent.keyDown(screen.getByTestId("undo-harness-ta"), { key: "z", ctrlKey: true })
    }
  })

  it("covers EditorFindReplaceBar regex expansion ($12, $<name>, $$, $&, $`, $', zero-length, invalid), live replace, and keys", () => {
    render(<FindReplaceHarness initial="cat1 cat2 foo cat3" />)
    const ta = screen.getByTestId("fr-ta") as HTMLTextAreaElement
    // Non-matching & IME ignored
    fireEvent.keyDown(ta, { key: "f", ctrlKey: true, isComposing: true })
    fireEvent.keyDown(ta, { key: "a", ctrlKey: true })
    // Open with Ctrl+H
    fireEvent.keyDown(ta, { key: "h", ctrlKey: true })

    const qInput = screen.getByTestId("find-replace-query-input")
    const rInput = screen.getByTestId("find-replace-replacement-input")

    // Empty query -> direct replaceCurrent / replaceAll no-op
    fireEvent.click(screen.getByTestId("fr-replace-one-direct"))
    fireEvent.click(screen.getByTestId("fr-replace-all-direct"))

    // Enable regex + case sensitive
    fireEvent.click(screen.getByTestId("find-replace-regex-btn"))
    fireEvent.click(screen.getByTestId("find-replace-case-btn"))

    // Invalid regex error banner
    fireEvent.change(qInput, { target: { value: "[unclosed" } })
    expect(screen.getByTestId("find-replace-regex-error")).toBeInTheDocument()

    // Valid regex with named group + numbered group + 2-digit fallback $12 + unknown $99 + $$ + $& + $` + $' + $<missing>
    fireEvent.change(qInput, { target: { value: "(?<word>cat)(\\d)" } })
    fireEvent.change(rInput, { target: { value: "$$-$&-$`-$'-$<word>-$<missing>-$12-$99" } })
    fireEvent.keyDown(qInput, { key: "Enter" })
    fireEvent.keyDown(qInput, { key: "Enter", shiftKey: true })
    fireEvent.keyDown(rInput, { key: "Enter" })

    // Zero-length match regex
    fireEvent.change(qInput, { target: { value: "(?=foo)" } })
    fireEvent.change(rInput, { target: { value: "PRE-" } })
    fireEvent.click(screen.getByTestId("find-replace-all-btn"))

    // Live value mismatch before deferred update
    fireEvent.change(qInput, { target: { value: "alpha" } })
    fireEvent.click(screen.getByTestId("fr-mutate-live"))

    // Escape closes bar
    fireEvent.keyDown(screen.getByTestId("editor-find-replace-bar"), { key: "Escape" })
    expect(screen.queryByTestId("editor-find-replace-bar")).not.toBeInTheDocument()
  })

  it("covers review-view-helpers hooks, executeReviewItemAction branches, evidence export, and novel review actions", async () => {
    expect(computeReviewDimensionMeters(undefined)).toEqual([])
    expect(
      computeReviewDimensionMeters({
        pacing: { score: 8.5 },
        hook: { score: Number.NaN },
      } as never, (k) => k),
    ).toHaveLength(1)

    // useReviewProjectEffects catch branches + useReviewBatchControls accept/undo
    mocks.loadCognitionState.mockRejectedValueOnce(new Error("cog fail"))
    mocks.loadEmotionLedger.mockRejectedValueOnce(new Error("emo fail"))
    mocks.loadDashboardIssueState.mockRejectedValueOnce(new Error("issue fail"))
    render(<ReviewHooksHarness projectPath="C:/books/demo" />)
    await waitFor(() => {
      expect(screen.getByTestId("review-effects-cognition")).toHaveTextContent("null")
    })
    mocks.requestConfirm.mockResolvedValueOnce(false)
    fireEvent.click(screen.getByTestId("review-batch-accept"))
    mocks.requestConfirm.mockResolvedValueOnce(true)
    fireEvent.click(screen.getByTestId("review-batch-accept"))
    await waitFor(() => {
      expect(screen.getByTestId("review-batch-skipped")).toHaveTextContent("1")
    })
    fireEvent.click(screen.getByTestId("review-batch-undo"))
    cleanup()

    const setFileTree = vi.fn()
    const resolveItem = vi.fn()
    const t = ((k: string) => k) as never
    const proj = { path: "C:/books/demo" }

    // save: ok & fail
    mocks.readFile.mockRejectedValueOnce(new Error("no index")).mockRejectedValueOnce(new Error("no log"))
    const encoded = btoa(encodeURIComponent("# Saved Title\nbody"))
    await executeReviewItemAction({ id: "1", action: `save:${encoded}`, project: proj, items: [], setFileTree, resolveItem, t })
    await executeReviewItemAction({ id: "2", action: "save:%%%badbase64%%%", project: proj, items: [], setFileTree, resolveItem, t })

    // open: fail first candidate, succeed second; then fail both
    mocks.readFile.mockRejectedValueOnce(new Error("miss1")).mockResolvedValueOnce("page body")
    await executeReviewItemAction({ id: "3", action: "open:concepts/magic", project: proj, items: [], setFileTree, resolveItem, t })
    mocks.readFile.mockRejectedValueOnce(new Error("miss1")).mockRejectedValueOnce(new Error("miss2"))
    await executeReviewItemAction({ id: "4", action: "open:concepts/none", project: proj, items: [], setFileTree, resolveItem, t })

    // delete: cancel, ok, throw
    mocks.requestConfirm.mockResolvedValueOnce(false)
    await executeReviewItemAction({ id: "5", action: "delete:C:/books/demo/a.md", project: proj, items: [], setFileTree, resolveItem, t })
    mocks.requestConfirm.mockResolvedValueOnce(true)
    await executeReviewItemAction({ id: "6", action: "delete:C:/books/demo/a.md", project: proj, items: [], setFileTree, resolveItem, t })
    mocks.requestConfirm.mockResolvedValueOnce(true)
    mocks.deleteFile.mockRejectedValueOnce(new Error("eperm"))
    await executeReviewItemAction({ id: "7", action: "delete:C:/books/demo/a.md", project: proj, items: [], setFileTree, resolveItem, t })

    // __create_page__: missing item, valid entity/concept, write error
    await executeReviewItemAction({ id: "missing", action: "__create_page__:create entity", project: proj, items: [], setFileTree, resolveItem, t })
    mocks.readFile.mockResolvedValue("# Wiki Index\n## Entities\n")
    await executeReviewItemAction({
      id: "8",
      action: "__create_page__:create entity",
      project: proj,
      items: [{ id: "8", title: "Hero", description: "desc", type: "entity" } as never],
      setFileTree,
      resolveItem,
      t,
    })
    mocks.writeFileAtomic.mockRejectedValueOnce(new Error("disk err"))
    await executeReviewItemAction({
      id: "9",
      action: "__create_page__:create concept",
      project: proj,
      items: [{ id: "9", title: "Magic", description: "desc", type: "concept" } as never],
      setFileTree,
      resolveItem,
      t,
    })

    // plain action with preservePlainAction true & false
    await executeReviewItemAction({ id: "10", action: "custom-act", project: null, items: [], setFileTree, resolveItem, t, preservePlainAction: true })
    await executeReviewItemAction({ id: "11", action: "custom-act", project: null, items: [], setFileTree, resolveItem, t })
    expect(resolveItem).toHaveBeenCalledWith("10", "custom-act")

    // exportReviewEvidenceChain ok & catch
    exportReviewEvidenceChain([{ type: "consistency", severity: "warning", message: "m" } as never])
    mocks.exportEvidenceChainForReview.mockImplementationOnce(() => { throw new Error("export boom") })
    exportReviewEvidenceChain([{ type: "consistency", severity: "warning", message: "m" } as never])

    // runNovelReviewAction & openNovelReviewChapterAction
    const setErr = vi.fn()
    await runNovelReviewAction({ project: proj as never, selectedReviewFilePath: "", selectedFile: "ch1.md", fileContent: "   ", t, loadReviewHistory: vi.fn(async () => {}), setReviewActionError: setErr })
    await runNovelReviewAction({ project: proj as never, selectedReviewFilePath: "ch1.md", selectedFile: "ch1.md", fileContent: "text", dimensionKey: "pacing", t, loadReviewHistory: vi.fn(async () => {}), setReviewActionError: setErr })
    mocks.startNovelReviewRun.mockRejectedValueOnce(new Error("llm fail"))
    await runNovelReviewAction({ project: proj as never, selectedReviewFilePath: "ch1.md", selectedFile: "ch1.md", fileContent: "text", t, loadReviewHistory: vi.fn(async () => {}), setReviewActionError: setErr })
    expect(setErr).toHaveBeenCalled()

    mocks.findChapterFileByNumber.mockResolvedValueOnce(null)
    await openNovelReviewChapterAction({ project: proj as never, chapterNumber: 9, t, setReviewActionError: setErr, setSelectedFile: vi.fn(), setFileContent: vi.fn(), setActiveView: vi.fn() })
    mocks.findChapterFileByNumber.mockResolvedValueOnce("C:/books/demo/ch09.md")
    mocks.readFile.mockResolvedValueOnce("# Ch 9")
    await openNovelReviewChapterAction({ project: proj as never, chapterNumber: 9, t, setReviewActionError: setErr, setSelectedFile: vi.fn(), setFileContent: vi.fn(), setActiveView: vi.fn() })
    mocks.findChapterFileByNumber.mockRejectedValueOnce(new Error("fs err"))
    await openNovelReviewChapterAction({ project: proj as never, chapterNumber: 9, t, setReviewActionError: setErr, setSelectedFile: vi.fn(), setFileContent: vi.fn(), setActiveView: vi.fn() })
  })

  it("covers MainControlDraftAdoptBlock startup recovery warn, switch-draft cancel warn, busy coordinator, diff error, and discard", async () => {
    const draft1 = {
      id: "d1",
      chapterName: "第一章",
      content: "正文一",
      status: "confirming",
      createdAt: 0,
      adoptionGate: { status: "passed" },
    }
    const draft2 = {
      id: "d2",
      chapterName: "第二章",
      content: "正文二",
      status: "ready",
      createdAt: Date.now(),
      adoptionGate: { status: "passed" },
    }
    const partialDraft = {
      id: "d3",
      chapterName: "第三章",
      content: "截断正文",
      status: "ready",
      partial: true,
      createdAt: Number.NaN,
      adoptionGate: { status: "partial" },
    }

    mocks.listChapterDrafts.mockResolvedValue([draft1, draft2, partialDraft])
    mocks.recoverInterruptedDrafts.mockRejectedValueOnce(new Error("recover err"))
    mocks.fileExists.mockResolvedValue(true)

    const onAdopted = vi.fn().mockRejectedValueOnce(new Error("parent refresh fail"))
    render(<MainControlDraftAdoptBlock projectPath="C:/books/demo" onAdopted={onAdopted} />)
    await waitFor(() => {
      expect(screen.getByTestId("main-control-draft-row-d1")).toBeInTheDocument()
    })

    // Edit & discard partial draft (error then ok)
    fireEvent.click(screen.getByTestId("main-control-draft-edit-d3"))
    mocks.discardChapterDraft.mockRejectedValueOnce(new Error("discard fail"))
    fireEvent.click(screen.getByTestId("main-control-draft-discard-d3"))
    await waitFor(() => {
      expect(screen.getByTestId("main-control-draft-adopt-note")).toBeInTheDocument()
    })
    mocks.discardChapterDraft.mockResolvedValueOnce(undefined)
    fireEvent.click(screen.getByTestId("main-control-draft-discard-d3"))

    // Ask adopt d1 -> open diff with readFile error
    fireEvent.click(screen.getByTestId("main-control-draft-adopt-d1"))
    await waitFor(() => {
      expect(screen.getByTestId("main-control-draft-adopt-confirm")).toBeInTheDocument()
    })
    mocks.readFile.mockRejectedValueOnce(new Error("read diff fail"))
    fireEvent.click(screen.getByTestId("main-control-draft-adopt-confirm-diff"))

    // Switch pending to d2 when cancelDraftConfirmation throws (non-fatal) & beginDraftConfirmation fails
    mocks.cancelDraftConfirmation.mockRejectedValueOnce(new Error("cancel prev fail"))
    mocks.beginDraftConfirmation.mockRejectedValueOnce(new Error("begin confirm fail"))
    fireEvent.click(screen.getByTestId("main-control-draft-adopt-d2"))
    await waitFor(() => {
      expect(screen.getByTestId("main-control-draft-adopt-note")).toBeInTheDocument()
    })

    // Ask adopt d2 cleanly, lock coordinator to hit busy branch, then release and confirm with onAdopted throw
    mocks.beginDraftConfirmation.mockResolvedValue(undefined)
    fireEvent.click(screen.getByTestId("main-control-draft-adopt-d2"))
    await waitFor(() => {
      expect(screen.getByTestId("main-control-draft-adopt-confirm-accept")).toBeInTheDocument()
    })
    const coord = getChapterWriteCoordinator()
    const blockerOwner = {}
    const blocker = coord.beginAdoption("C:/books/demo/chapters/ch01.md", blockerOwner)
    fireEvent.click(screen.getByTestId("main-control-draft-adopt-confirm-accept"))
    await waitFor(() => {
      expect(screen.getByTestId("main-control-draft-adopt-note")).toBeInTheDocument()
    })
    if (blocker.ok && blocker.lease) coord.releaseAdoption(blocker.lease)

    // Adopt succeeds even when onAdopted throws
    fireEvent.click(screen.getByTestId("main-control-draft-adopt-confirm-accept"))
    await waitFor(() => {
      expect(onAdopted).toHaveBeenCalled()
    })
  })

  it("covers AntigravitySnapshotIngestDialog autoPreview, backdrop/Escape, validation/commit failure reasons, stale preview, and prefill", async () => {
    const fileTree = [
      {
        name: "chapters",
        path: "C:/books/demo/wiki/chapters",
        is_dir: true,
        children: [
          { name: "ch01.md", path: "C:/books/demo/wiki/chapters/ch01.md", is_dir: false },
          { name: "002_extra.md", path: "C:/books/demo/wiki/chapters/002_extra.md", is_dir: false },
          { name: "ch03.draft.md", path: "C:/books/demo/wiki/chapters/ch03.draft.md", is_dir: false },
          { name: "notes.md", path: "C:/books/demo/wiki/chapters/notes.md", is_dir: false },
        ],
      },
    ] as never[]
    expect(collectFormalChapterCandidates(fileTree)).toHaveLength(2)

    const preparedObj = {
      chapterNumber: 1,
      chapterPath: "C:/books/demo/wiki/chapters/ch01.md",
      snapshot: {
        chapterNumber: 1,
        summary: "s",
        characters: [],
        newCanonFacts: [],
        foreshadowingChanges: [],
        timelineEvents: [],
      },
    }
    mocks.prepareInteractiveChapterSnapshot.mockResolvedValueOnce({ ok: true, prepared: preparedObj })

    const onOpenChange = vi.fn()
    const onPrefillPrompt = vi.fn()
    const onCommitted = vi.fn()
    const { rerender } = render(
      <AntigravitySnapshotIngestDialog
        open
        onOpenChange={onOpenChange}
        projectPath="C:/books/demo"
        fileTree={fileTree}
        initialRawJson='{"summary":"s"}'
        initialChapterNumber={1}
        autoPreview
        onPrefillPrompt={onPrefillPrompt}
        onCommitted={onCommitted}
      />,
    )
    await waitFor(() => {
      expect(screen.getByTestId("snapshot-ingest-preview")).toBeInTheDocument()
    })

    // Commit with known failReason ("source_changed") clears preparedState
    mocks.commitInteractiveChapterSnapshot.mockResolvedValueOnce({
      ingestResult: { snapshot: null, failReason: "source_changed" },
      memoryStatus: { ingest: "failed" },
    })
    fireEvent.click(screen.getByTestId("snapshot-ingest-commit-btn"))
    await waitFor(() => {
      expect(screen.getByTestId("snapshot-ingest-error")).toBeInTheDocument()
    })

    // Re-validate (throw -> error, then ok -> commit with unknown failReason -> commit ok with partial warnings)
    mocks.prepareInteractiveChapterSnapshot.mockRejectedValueOnce(new Error("validate crash"))
    fireEvent.click(screen.getByTestId("snapshot-ingest-validate-btn"))
    await waitFor(() => {
      expect(screen.getByTestId("snapshot-ingest-error")).toHaveTextContent("validate crash")
    })

    mocks.prepareInteractiveChapterSnapshot.mockResolvedValueOnce({ ok: true, prepared: preparedObj })
    fireEvent.click(screen.getByTestId("snapshot-ingest-validate-btn"))
    await waitFor(() => {
      expect(screen.getByTestId("snapshot-ingest-preview")).toBeInTheDocument()
    })

    // Commit with unknown failReason
    mocks.commitInteractiveChapterSnapshot.mockResolvedValueOnce({
      ingestResult: { snapshot: null, failReason: "weird_custom_reason" },
      memoryStatus: { ingest: "failed" },
    })
    fireEvent.click(screen.getByTestId("snapshot-ingest-commit-btn"))
    await waitFor(() => {
      expect(screen.getByTestId("snapshot-ingest-error")).toBeInTheDocument()
    })

    // Commit throws
    mocks.commitInteractiveChapterSnapshot.mockRejectedValueOnce(new Error("commit crash"))
    fireEvent.click(screen.getByTestId("snapshot-ingest-commit-btn"))
    await waitFor(() => {
      expect(screen.getByTestId("snapshot-ingest-error")).toHaveTextContent("commit crash")
    })

    // Commit succeeds with skipped canonOutcome
    mocks.commitInteractiveChapterSnapshot.mockResolvedValueOnce({
      ingestResult: {
        snapshot: { chapterNumber: 1 },
        canonOutcome: { status: "skipped", reason: "dry" },
      },
      memoryStatus: { ingest: "partial" },
    })
    fireEvent.click(screen.getByTestId("snapshot-ingest-commit-btn"))
    await waitFor(() => {
      expect(screen.getByTestId("snapshot-ingest-result")).toBeInTheDocument()
    })
    expect(onCommitted).toHaveBeenCalled()

    // Change chapter selection -> stale notice & prefill prompt
    fireEvent.change(screen.getByTestId("snapshot-ingest-chapter-select"), {
      target: { value: "C:/books/demo/wiki/chapters/002_extra.md" },
    })
    expect(screen.getByTestId("snapshot-ingest-stale-notice")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("snapshot-ingest-prefill-btn"))
    expect(onPrefillPrompt).toHaveBeenCalled()

    // Escape & backdrop close
    fireEvent.keyDown(window, { key: "Escape" })
    fireEvent.mouseDown(screen.getByTestId("acp-snapshot-ingest-backdrop"))
    expect(onOpenChange).toHaveBeenCalledWith(false)

    // Close and reopen with initialRawJson: null clears preset
    rerender(
      <AntigravitySnapshotIngestDialog
        open={false}
        onOpenChange={onOpenChange}
        projectPath="C:/books/demo"
        fileTree={fileTree}
        initialRawJson={null}
        onPrefillPrompt={onPrefillPrompt}
      />,
    )
    rerender(
      <AntigravitySnapshotIngestDialog
        open
        onOpenChange={onOpenChange}
        projectPath="C:/books/demo"
        fileTree={[]}
        initialRawJson={null}
        onPrefillPrompt={onPrefillPrompt}
      />,
    )
    expect(screen.getByTestId("snapshot-ingest-no-chapters")).toBeInTheDocument()
  })
})
