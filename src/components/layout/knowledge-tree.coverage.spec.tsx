/** @vitest-environment jsdom */
import type React from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, render, screen, waitFor } from "@testing-library/react"
import type { BatchExtractQueueState, SnapshotScanResult } from "@/lib/novel/snapshot-scanner"
import type { WikiPageInfo } from "./knowledge-tree-helpers"
import type { FileNode, WikiProject } from "@/types/wiki"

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

const ktMocks = vi.hoisted(() => ({
  wikiState: {
    project: { id: "p1", name: "Book", path: "/proj" } as WikiProject | null,
    fileTree: [] as FileNode[],
    selectedFile: null as string | null,
    dataVersion: 0,
    setSelectedFile: vi.fn(),
    setFileTree: vi.fn(),
    bumpDataVersion: vi.fn(),
  },
  importTasks: [] as Array<{ kind: string; projectPath: string; status: string }>,
  loadWikiTreePages: vi.fn<(projectPath: string) => Promise<WikiPageInfo[]>>(async () => []),
  restoreBatchExtractQueue: vi.fn<(projectPath: string) => Promise<BatchExtractQueueState | null>>(
    async () => null,
  ),
  getBatchExtractQueue: vi.fn<(projectPath: string) => BatchExtractQueueState | null>(() => null),
  scanFinalChapterBackfill: vi.fn<(projectPath: string) => Promise<SnapshotScanResult>>(),
  capturedOpenCreateMenu: null as
    | ((event: React.MouseEvent, parentDir?: string, targetFolderName?: string) => void)
    | null,
  capturedPageContextMenu: null as
    | ((event: React.MouseEvent, pagePath: string) => void)
    | null,
  lastDialogProps: null as { open: boolean; seedChapter: number | null; outcomes: unknown[] } | null,
}))

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts ? `${key}:${JSON.stringify(opts)}` : key,
  }),
}))

vi.mock("@/stores/wiki-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/wiki-store")>()
  const useWikiStore = (selector: (s: typeof ktMocks.wikiState) => unknown) =>
    selector(ktMocks.wikiState)
  Object.assign(useWikiStore, { getState: () => ktMocks.wikiState })
  return { ...actual, useWikiStore }
})

vi.mock("@/stores/import-progress-store", () => ({
  useImportProgressStore: (
    selector: (s: { tasks: typeof ktMocks.importTasks }) => unknown,
  ) => selector({ tasks: ktMocks.importTasks }),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    listDirectory: vi.fn(async () => []),
    openFileLocation: vi.fn(async () => {}),
  }
})

vi.mock("./sidebar-panel-import", () => ({
  getBatchExtractQueue: (pp: string) => ktMocks.getBatchExtractQueue(pp),
  restoreBatchExtractQueue: (pp: string) => ktMocks.restoreBatchExtractQueue(pp),
}))

vi.mock("@/lib/novel/snapshot-scanner", () => ({
  DEFAULT_BATCH_EXTRACT_SCOPE: "missing",
  DEFAULT_BATCH_SKIP_EXISTING: true,
  DEFAULT_BATCH_FORCE: false,
  BATCH_EXTRACT_BUDGET_DEFAULT: 10,
  BATCH_EXTRACT_BUDGET_MAX: 50,
  CorruptBatchDraftArtifactError: class extends Error {
    fingerprint = "fp-1"
  },
  scanFinalChapterBackfill: (pp: string) => ktMocks.scanFinalChapterBackfill(pp),
  resolveBatchExtractScope: () => ({ chapters: [] }),
  applyDesktopBatchExtractBudget: () => ({ admitted: [], skipped: [] }),
  buildBatchBudgetLedger: () => ({ used: 0, limit: 10, exhausted: false }),
}))

vi.mock("./knowledge-tree-actions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./knowledge-tree-actions")>()
  return {
    ...actual,
    loadWikiTreePages: (pp: string) => ktMocks.loadWikiTreePages(pp),
    useKnowledgeTreeDerived: () => ({
      sectionNodes: [
        { name: "outline-1.md", path: "/proj/wiki/outlines/outline-1.md", is_dir: false },
      ],
      pageInfoByPath: new Map<string, WikiPageInfo>([
        [
          "/proj/wiki/outlines/outline-1.md",
          {
            path: "/proj/wiki/outlines/outline-1.md",
            name: "outline-1.md",
            title: "大纲一",
            type: "outline",
          } as unknown as WikiPageInfo,
        ],
      ]),
      sortedChapterPages: [],
      effectivePages: [],
      volumeFolders: [],
    }),
  }
})

vi.mock("./knowledge-tree-nodes", () => ({
  KnowledgeTreeNodes: (props: {
    onOpenCreateMenu: (event: React.MouseEvent, parentDir?: string, targetFolderName?: string) => void
    onPageContextMenu: (event: React.MouseEvent, pagePath: string) => void
  }) => {
    ktMocks.capturedOpenCreateMenu = props.onOpenCreateMenu
    ktMocks.capturedPageContextMenu = props.onPageContextMenu
    return <div data-testid="stub-tree-nodes" />
  },
}))

vi.mock("./knowledge-tree-menus", () => ({
  CreateContextMenu: (props: { menu: { x: number; y: number } }) => (
    <div data-testid="stub-create-menu">{`${props.menu.x},${props.menu.y}`}</div>
  ),
  PageContextMenu: (props: { menu: { x: number; y: number; path: string } }) => (
    <div data-testid="stub-page-menu">{`${props.menu.x},${props.menu.y}`}</div>
  ),
}))

vi.mock("./batch-extract-scope-dialog", () => ({
  parseOptionalChapterBound: () => null,
  BatchExtractDialogBody: (props: {
    open: boolean
    seedChapter: number | null
    outcomes: unknown[]
  }) => {
    ktMocks.lastDialogProps = {
      open: props.open,
      seedChapter: props.seedChapter,
      outcomes: props.outcomes,
    }
    return props.open ? (
      <div data-testid="stub-batch-dialog" data-outcomes={String(props.outcomes.length)}>
        {String(props.seedChapter)}
      </div>
    ) : null
  },
}))

vi.mock("./use-batch-extract-dialog", () => ({
  useBatchExtractActions: () => ({
    handleLocateDuplicate: vi.fn(),
    handleRelocateDuplicate: vi.fn(async () => {}),
    handleAccept: vi.fn(async () => {}),
    handleDiscard: vi.fn(async () => {}),
    handleResetCorruptArtifact: vi.fn(async () => {}),
    handleSetAside: vi.fn(async () => {}),
    handleCopyReceipts: vi.fn(async () => {}),
    handleStart: vi.fn(async () => {}),
  }),
}))

import { BatchExtractScopeDialog, KnowledgeTree } from "./knowledge-tree"

function makeMouseEvent(target: EventTarget | null, currentTarget: EventTarget | null): React.MouseEvent {
  return {
    target,
    currentTarget,
    clientX: 42,
    clientY: 84,
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
  } as unknown as React.MouseEvent
}

beforeEach(() => {
  vi.clearAllMocks()
  ktMocks.capturedOpenCreateMenu = null
  ktMocks.capturedPageContextMenu = null
  ktMocks.lastDialogProps = null
  ktMocks.importTasks = []
  ktMocks.wikiState.project = { id: "p1", name: "Book", path: "/proj" }
  ktMocks.restoreBatchExtractQueue.mockResolvedValue(null)
  ktMocks.scanFinalChapterBackfill.mockResolvedValue({
    chapters: [],
    pending: [],
    duplicates: [],
  } as unknown as SnapshotScanResult)
})

afterEach(() => cleanup())

describe("KnowledgeTree & BatchExtractScopeDialog complementary branch coverage", () => {
  it("handles non-HTMLElement targets, currentTarget fallback, and detached containerRef in create/page context menus", () => {
    const { unmount } = render(<KnowledgeTree filterType="outline" />)
    const openCreate = ktMocks.capturedOpenCreateMenu
    const openPage = ktMocks.capturedPageContextMenu
    expect(openCreate).not.toBeNull()
    expect(openPage).not.toBeNull()

    const svgEl = document.createElementNS("http://www.w3.org/2000/svg", "svg")
    const hostDiv = document.createElement("div")

    // L514 false, L515 fallback -> currentTarget HTMLElement
    act(() => {
      openCreate?.(makeMouseEvent(svgEl, hostDiv), "/proj/wiki/outlines", "outlines")
    })
    expect(screen.getByTestId("stub-create-menu")).toBeTruthy()

    // L531 false, L532 fallback -> currentTarget HTMLElement
    act(() => {
      openPage?.(makeMouseEvent(svgEl, hostDiv), "/proj/wiki/outlines/outline-1.md")
    })
    expect(screen.getByTestId("stub-page-menu")).toBeTruthy()

    // Unmount detaches containerRef.current -> L515/L532 null currentTarget and L521/L522/L536/L537 raw clientX/Y
    unmount()
    act(() => {
      openCreate?.(makeMouseEvent(svgEl, null))
      openPage?.(makeMouseEvent(svgEl, null), "/proj/wiki/outlines/outline-1.md")
    })
  })

  it("deduplicates batchExtractTrigger by key and opens BatchExtractScopeDialog", async () => {
    const { rerender } = render(
      <KnowledgeTree filterType="chapter" batchExtractTrigger={{ key: 7, seedChapter: 2 }} />,
    )
    const dlg = await screen.findByTestId("stub-batch-dialog")
    expect(dlg.textContent).toBe("2")

    // Same key with different seedChapter object -> ignored (L618)
    rerender(
      <KnowledgeTree filterType="chapter" batchExtractTrigger={{ key: 7, seedChapter: 9 }} />,
    )
    expect(screen.getByTestId("stub-batch-dialog").textContent).toBe("2")
  })

  it("handles closed dialog, cancelled restore resolve/reject on unmount, and draft.outcome flattening", async () => {
    // L822 & L828: open=false short-circuits effects
    const closedView = render(
      <BatchExtractScopeDialog open={false} projectPath="/proj" seedChapter={null} onClose={vi.fn()} />,
    )
    expect(screen.queryByTestId("stub-batch-dialog")).toBeNull()
    expect(ktMocks.restoreBatchExtractQueue).not.toHaveBeenCalled()
    closedView.unmount()

    // L843: restoreBatchExtractQueue resolves after unmount
    const restoreOk = deferred<BatchExtractQueueState | null>()
    ktMocks.restoreBatchExtractQueue.mockReturnValueOnce(restoreOk.promise)
    const vOk = render(
      <BatchExtractScopeDialog open projectPath="/proj" seedChapter={1} onClose={vi.fn()} />,
    )
    await waitFor(() => expect(ktMocks.restoreBatchExtractQueue).toHaveBeenCalledTimes(1))
    vOk.unmount()
    await act(async () => {
      restoreOk.resolve(null)
    })
    expect(ktMocks.scanFinalChapterBackfill).not.toHaveBeenCalled()

    // L855 implicit-else: restoreBatchExtractQueue rejects after unmount
    const restoreErr = deferred<BatchExtractQueueState | null>()
    ktMocks.restoreBatchExtractQueue.mockReturnValueOnce(restoreErr.promise)
    const vErr = render(
      <BatchExtractScopeDialog open projectPath="/proj" seedChapter={1} onClose={vi.fn()} />,
    )
    await waitFor(() => expect(ktMocks.restoreBatchExtractQueue).toHaveBeenCalledTimes(2))
    vErr.unmount()
    await act(async () => {
      restoreErr.reject(new Error("late restore fail"))
    })

    // L931: draft.outcome truthy included in outcomes list
    const queueWithOutcome = {
      projectPath: "/proj",
      previousOutcomes: [],
      drafts: [
        {
          path: "/proj/wiki/chapters/ch1.md",
          chapterNumber: 1,
          status: "ready",
          outcome: {
            path: "/proj/wiki/chapters/ch1.md",
            chapterNumber: 1,
            status: "verified",
          },
        },
        {
          path: "/proj/wiki/chapters/ch2.md",
          chapterNumber: 2,
          status: "uncertain",
        },
      ],
    } as unknown as BatchExtractQueueState
    ktMocks.restoreBatchExtractQueue.mockResolvedValueOnce(queueWithOutcome)
    render(
      <BatchExtractScopeDialog open projectPath="/proj" seedChapter={1} onClose={vi.fn()} />,
    )
    await waitFor(() => expect(ktMocks.lastDialogProps?.outcomes).toHaveLength(1))
  })
})
