// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as jestDomMatchers from "@testing-library/jest-dom/matchers"
import { cleanup } from "@testing-library/react"
import { act, fireEvent, render, screen, waitFor, setupDomGlobals } from "@/test-helpers/component-test-utils"
import type { ChapterDraft } from "@/lib/novel/control-plane"

expect.extend(jestDomMatchers)

const mocks = vi.hoisted(() => {
  const t = vi.fn((key: string, opts?: Record<string, unknown>) =>
    opts ? `${key}::${JSON.stringify(opts)}` : key,
  )
  return {
    t,
    wikiState: {
      project: { id: "p1", name: "Novel", path: "/proj" } as { id: string; name: string; path: string } | null,
      sourceWatchConfig: { enabled: true },
      dataVersion: 1,
      setSelectedFile: vi.fn(),
      setActiveView: vi.fn(),
      bumpDataVersion: vi.fn(),
    },
    activityState: {
      items: [] as Array<{
        id: string
        type: string
        title: string
        status: "running" | "done" | "error"
        detail: string
        filesWritten: string[]
        createdAt: number
      }>,
      clearDone: vi.fn(),
    },
    fileSyncState: {
      tasks: [] as Array<Record<string, unknown>>,
      lastError: null as string | null,
      setTasks: vi.fn(),
      setLastError: vi.fn(),
    },
    getQueue: vi.fn(() => [] as Array<Record<string, unknown>>),
    getQueueSummary: vi.fn(() => ({ pending: 0, processing: 0, failed: 0, total: 0 })),
    retryTask: vi.fn(),
    cancelTask: vi.fn(),
    cancelAllTasks: vi.fn(),
    rescanProjectFiles: vi.fn(),
    retryFileChangeTask: vi.fn(),
    ignoreFileChangeTask: vi.fn(),
  }
})

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({ t: mocks.t }),
}))

vi.mock("@/stores/wiki-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/wiki-store")>()
  return {
    ...actual,
    useWikiStore: Object.assign(
      (selector: (s: unknown) => unknown) => selector(mocks.wikiState),
      { getState: () => mocks.wikiState },
    ),
  }
})

vi.mock("@/stores/activity-store", () => ({
  useActivityStore: Object.assign(
    (selector: (s: unknown) => unknown) => selector(mocks.activityState),
    { getState: () => mocks.activityState },
  ),
}))

vi.mock("@/stores/file-sync-store", () => ({
  useFileSyncStore: Object.assign(
    (selector: (s: unknown) => unknown) => selector(mocks.fileSyncState),
    { getState: () => mocks.fileSyncState },
  ),
}))

vi.mock("@/lib/ingest-queue", () => ({
  getQueue: mocks.getQueue,
  getQueueSummary: mocks.getQueueSummary,
  retryTask: mocks.retryTask,
  cancelTask: mocks.cancelTask,
  cancelAllTasks: mocks.cancelAllTasks,
}))

vi.mock("@/commands/file-sync", () => ({
  rescanProjectFiles: mocks.rescanProjectFiles,
  retryFileChangeTask: mocks.retryFileChangeTask,
  ignoreFileChangeTask: mocks.ignoreFileChangeTask,
}))

const dockMocks = vi.hoisted(() => ({
  draftNeedsGateReviewOverride: null as ((draft: ChapterDraft) => boolean) | null,
}))

vi.mock("@/lib/novel/chapter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/chapter")>()
  return {
    ...actual,
    draftNeedsGateReview: (draft: ChapterDraft) =>
      dockMocks.draftNeedsGateReviewOverride
        ? dockMocks.draftNeedsGateReviewOverride(draft)
        : actual.draftNeedsGateReview(draft),
  }
})

vi.mock("@/components/novel/draft-preview-diff-dialog", () => ({
  DraftPreviewDiffDialog: () => null,
}))

import { ActivityPanel } from "./activity-panel"
import { ChapterDraftDock } from "./chapter-draft-dock"

describe("ActivityPanel ratchet w2", () => {
  let hiddenValue = false

  beforeEach(() => {
    setupDomGlobals({ scrollTo: true })
    vi.clearAllMocks()
    hiddenValue = false
    Object.defineProperty(document, "hidden", {
      configurable: true,
      get: () => hiddenValue,
    })
    mocks.wikiState.project = { id: "p1", name: "Novel", path: "/proj" }
    mocks.activityState.items = []
    mocks.fileSyncState.tasks = []
    mocks.fileSyncState.lastError = null
    mocks.getQueue.mockReturnValue([])
    mocks.getQueueSummary.mockReturnValue({ pending: 0, processing: 0, failed: 0, total: 0 })
  })

  afterEach(() => {
    vi.useRealTimers()
    cleanup()
  })

  it("covers __TAURI_INTERNALS__ error mapping, superseded/conflict rows, and non-array file sync responses", async () => {
    mocks.fileSyncState.lastError = "TypeError: Cannot read properties of undefined (__TAURI_INTERNALS__)"
    mocks.fileSyncState.tasks = [
      { id: "fs-sup", path: "/proj/wiki/a.md", kind: "modified", status: "superseded" },
      { id: "fs-conf", path: "/proj/wiki/b.md", kind: "created", status: "processing", needsRerun: true },
      { id: "fs-fail", path: "/proj/wiki/c.md", kind: "deleted", status: "failed", error: "TypeError: boom" },
    ]
    mocks.rescanProjectFiles.mockResolvedValue({ queue: { tasks: null } })
    mocks.retryFileChangeTask.mockResolvedValue({ tasks: null })
    mocks.ignoreFileChangeTask.mockResolvedValue({ tasks: null })

    render(<ActivityPanel />)

    // Mapped error banner and row
    expect(screen.getAllByText("activity.fileSyncUnavailable").length).toBeGreaterThanOrEqual(2)
    // Superseded and conflict notices
    expect(screen.getByText("activity.fileSyncSuperseded")).toBeInTheDocument()
    expect(screen.getByText("activity.fileSyncConflict")).toBeInTheDocument()

    // Trigger rescan, retry, ignore returning non-array -> hits fallback [] branches
    fireEvent.click(screen.getByText("activity.rescan"))
    fireEvent.click(screen.getByRole("button", { name: "activity.retry" }))
    fireEvent.click(screen.getByRole("button", { name: "activity.ignore" }))

    await waitFor(() => {
      expect(mocks.fileSyncState.setTasks).toHaveBeenCalledTimes(3)
    })
    expect(mocks.fileSyncState.setTasks).toHaveBeenCalledWith([])
  })

  it("covers visibilitychange pause/resume, initial hidden mount, signature updates, duplicate processing filename, and done status tasks", async () => {
    vi.useFakeTimers()
    // Start with document hidden -> hits L146#1
    hiddenValue = true
    mocks.getQueue.mockReturnValue([
      { id: "q1", status: "processing", sourcePath: "/proj/dup.md" },
      { id: "q2", status: "processing", sourcePath: "/proj/sub/dup.md" },
      { id: "q3", status: "done", sourcePath: "/proj/finished.md" },
    ])
    mocks.getQueueSummary.mockReturnValue({ pending: 0, processing: 2, failed: 0, total: 3 })

    render(<ActivityPanel />)

    // Fire visibilitychange while still hidden -> hits L138#0 and stopPolling with intervalId===null (L126#1)
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"))
    })

    // Become visible -> syncQueue (L141) + startPolling (L142)
    hiddenValue = false
    mocks.getQueue.mockReturnValue([
      { id: "q1", status: "processing", sourcePath: "/proj/dup.md", folderContext: "ctx" },
    ])
    mocks.getQueueSummary.mockReturnValue({ pending: 0, processing: 1, failed: 0, total: 1 })
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"))
    })

    // Fire visibilitychange while already visible & polling -> hits startPolling early return (L133)
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"))
    })

    // Advance interval tick after queue changes -> hits setState signature-changed branch (L122#1)
    mocks.getQueue.mockReturnValue([
      { id: "q1", status: "failed", sourcePath: "/proj/dup.md", error: "bad" },
    ])
    mocks.getQueueSummary.mockReturnValue({ pending: 0, processing: 0, failed: 1, total: 1 })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1100)
    })
    expect(screen.getByText("bad")).toBeInTheDocument()

    // Hide again while interval is active -> hits L139 (stopPolling with intervalId !== null)
    hiddenValue = true
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"))
    })
  })
})

describe("ChapterDraftDock ratchet w2", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    dockMocks.draftNeedsGateReviewOverride = null
  })

  afterEach(() => {
    dockMocks.draftNeedsGateReviewOverride = null
    cleanup()
  })

  it("handles Escape/non-Escape keys in confirm dialog, partial draft confirmation hint, confirm gate re-check, and discarding the currently pending draft", async () => {
    const partialDraft: ChapterDraft = {
      id: "d-partial",
      chapterName: "第02章",
      content: "截断正文内容",
      createdAt: 1700000000000,
      status: "draft",
      partial: true,
    }

    // Allow adopt button to render for partialDraft so we can inspect partial warning & discard-while-pending
    dockMocks.draftNeedsGateReviewOverride = () => false

    const listDrafts = vi.fn().mockResolvedValue([partialDraft])
    const discardDraft = vi.fn().mockResolvedValue(undefined)
    const acceptDraft = vi.fn().mockResolvedValue({ formalChapterPath: "C:/proj/wiki/chapters/第02章.md" })
    const pathExists = vi.fn().mockResolvedValue(false)

    render(
      <ChapterDraftDock
        projectPath="C:/proj"
        selectedFile={null}
        listDrafts={listDrafts}
        discardDraft={discardDraft}
        acceptDraft={acceptDraft}
        pathExists={pathExists}
      />,
    )

    // Open confirm panel for partialDraft with non-HTMLElement activeElement -> hits L629#1
    const activeSpy = vi.spyOn(document, "activeElement", "get").mockReturnValueOnce(null)
    const adoptBtn = await screen.findByTestId("chapter-draft-adopt-d-partial")
    fireEvent.click(adoptBtn)
    activeSpy.mockRestore()

    // Confirm panel opens with partial hint (L668#0); wait for passive useEffect focus+keydown binding
    expect(await screen.findByTestId("chapter-draft-confirm")).toBeInTheDocument()
    expect(screen.getByTestId("chapter-draft-confirm-partial")).toBeInTheDocument()
    await waitFor(() => {
      expect(screen.getByTestId("chapter-draft-confirm-cancel")).toHaveFocus()
    })

    // Press non-Escape key (Enter) -> confirm stays open (L632#1)
    fireEvent.keyDown(window, { key: "Enter" })
    expect(screen.getByTestId("chapter-draft-confirm")).toBeInTheDocument()

    // Flip draftNeedsGateReview to true right before clicking confirm -> hits L263 guard!
    dockMocks.draftNeedsGateReviewOverride = () => true
    fireEvent.click(screen.getByTestId("chapter-draft-confirm-accept"))
    expect(acceptDraft).not.toHaveBeenCalled()

    // Reset override before Escape re-renders so Adopt button reappears for the discard-while-pending check
    dockMocks.draftNeedsGateReviewOverride = () => false

    // Press Escape -> confirm closes (L632#0, L633-635)
    fireEvent.keyDown(window, { key: "Escape" })
    await waitFor(() => {
      expect(screen.queryByTestId("chapter-draft-confirm")).not.toBeInTheDocument()
    })

    // Re-open confirm panel, then discard the SAME pending draft -> hits L390
    fireEvent.click(screen.getByTestId("chapter-draft-adopt-d-partial"))
    await screen.findByTestId("chapter-draft-confirm")
    fireEvent.click(screen.getByTestId("chapter-draft-discard-d-partial"))
    await waitFor(() => {
      expect(discardDraft).toHaveBeenCalledWith("C:/proj", "d-partial")
      expect(screen.queryByTestId("chapter-draft-confirm")).not.toBeInTheDocument()
    })
  })
})
