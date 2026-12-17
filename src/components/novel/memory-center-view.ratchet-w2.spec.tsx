// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as jestDomMatchers from "@testing-library/jest-dom/matchers"
import { cleanup } from "@testing-library/react"
import { act, fireEvent, render, screen, setupDomGlobals, waitFor } from "@/test-helpers/component-test-utils"
import type { MemoryCenterData, MemoryCenterSnapshotCard } from "@/lib/novel/memory"

expect.extend(jestDomMatchers)

const mocks = vi.hoisted(() => {
  const wikiState: Record<string, unknown> = {
    project: { id: "p1", name: "Novel", path: "E:/Novel" },
    selectedMemoryCenterEntry: null as string | null,
    dataVersion: 1,
    setSelectedMemoryCenterEntry: vi.fn((val: string | null) => {
      wikiState.selectedMemoryCenterEntry = val
    }),
    setActiveView: vi.fn(),
    bumpDataVersion: vi.fn(),
  }
  return {
    wikiState,
    t: vi.fn((key: string, opts?: Record<string, unknown>) =>
      opts ? `${key}::${JSON.stringify(opts)}` : key,
    ),
    readFile: vi.fn(),
    writeFile: vi.fn(async () => {}),
    deleteFile: vi.fn(async () => {}),
    loadMemoryCenterData: vi.fn(),
    deleteChapterSnapshots: vi.fn(async () => {}),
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
      (selector: (s: Record<string, unknown>) => unknown) => selector(mocks.wikiState),
      { getState: () => mocks.wikiState },
    ),
  }
})

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    readFile: mocks.readFile,
    writeFile: mocks.writeFile,
    deleteFile: mocks.deleteFile,
  }
})

vi.mock("@/lib/novel/memory", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/memory")>()
  return {
    ...actual,
    loadMemoryCenterData: mocks.loadMemoryCenterData,
  }
})

vi.mock("@/lib/novel/chapter-ingest", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/chapter-ingest")>()
  return {
    ...actual,
    deleteChapterSnapshots: mocks.deleteChapterSnapshots,
  }
})

vi.mock("@/components/editor/wiki-reader", () => ({
  WikiReader: ({ body }: { body: string }) => <div data-testid="wiki-reader">{body}</div>,
}))

import { MemoryCenterView } from "./memory-center-view"

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const sampleCard: MemoryCenterSnapshotCard = {
  chapterNumber: 3,
  chapterTitle: "第三章 夜宴",
  summary: "夜宴交锋",
  endingHook: "叩门声",
  memorySynced: true,
  memorySyncedAt: "2026-07-25T10:00:00.000Z",
  snapshotPath: "3.snapshot.md",
  characterStateChanges: [],
  hasMoreCharacterStateChanges: false,
  knowledgeChanges: [],
  hasMoreKnowledgeChanges: false,
  foreshadowingChanges: [],
  hasMoreForeshadowingChanges: false,
  timelineEvents: [],
  hasMoreTimelineEvents: false,
}

const sampleMemoryData: MemoryCenterData = {
  snapshots: [sampleCard],
  files: [{ key: "timeline", path: "E:/Novel/.novel/timeline.md", exists: true } as never],
} as unknown as MemoryCenterData

describe("MemoryCenterView ratchet w2", () => {
  beforeEach(() => {
    setupDomGlobals({ scrollTo: true })
    vi.clearAllMocks()
    mocks.wikiState.project = { id: "p1", name: "Novel", path: "E:/Novel" }
    mocks.wikiState.selectedMemoryCenterEntry = null
    mocks.wikiState.dataVersion = 1
    mocks.readFile.mockResolvedValue("# 内容\n正文")
    mocks.loadMemoryCenterData.mockResolvedValue(sampleMemoryData)
  })

  afterEach(() => {
    cleanup()
  })

  it("covers handleGoToWriting (L474) and NaN dataVersion skip (L346)", () => {
    mocks.wikiState.dataVersion = Number.NaN
    render(<MemoryCenterView />)

    expect(mocks.loadMemoryCenterData).not.toHaveBeenCalled()
    fireEvent.click(screen.getByTestId("memory-center-goto-writing"))
    expect(mocks.wikiState.setActiveView).toHaveBeenCalledWith("wiki")
  })

  it("covers slash-less snapshot path (L69#1), stale openSnapshotDetail rejection (L394#1), and restoreMemoryCenterPosition with missing focus target (L207)", async () => {
    let rafQueue: FrameRequestCallback[] = []
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafQueue.push(cb)
      return rafQueue.length
    })

    mocks.wikiState.selectedMemoryCenterEntry = "snapshots"
    const { rerender, unmount } = render(<MemoryCenterView />)

    // Open snapshot whose snapshotPath has NO slash ("3.snapshot.md") -> hits L69#1
    const openBtn = await screen.findByText("novel.memoryCenter.snapshots.openSnapshot")
    fireEvent.click(openBtn)
    await screen.findByTestId("wiki-reader")

    // Close snapshot detail back to snapshotList, then close snapshotList so shouldRestorePosition fires
    // while the focusId button is no longer in DOM -> hits L207!
    fireEvent.click(screen.getByText("novel.memoryCenter.closeDetail"))
    fireEvent.click(screen.getByText("novel.memoryCenter.closeDetail"))
    mocks.wikiState.selectedMemoryCenterEntry = null
    rerender(<MemoryCenterView />)
    act(() => {
      const cbs = rafQueue
      rafQueue = []
      cbs.forEach((cb) => cb(0))
    })

    // Re-open snapshots, trigger openSnapshotDetail that rejects after unmount -> hits L394#1
    mocks.wikiState.selectedMemoryCenterEntry = "snapshots"
    rerender(<MemoryCenterView />)
    const openBtn2 = await screen.findByText("novel.memoryCenter.snapshots.openSnapshot")
    const readDef = deferred<string>()
    mocks.readFile.mockReturnValueOnce(readDef.promise)
    fireEvent.click(openBtn2)
    unmount()
    await act(async () => {
      readDef.reject(new Error("late read fail"))
      await Promise.resolve()
    })
    rafSpy.mockRestore()
  })

  it("covers stale refresh guards (L305, L326, L339#1, L341#1) and loading spinner in empty header (L502#0)", async () => {
    // 1. loadMemoryCenterData resolves after unmount -> L305 & L341#1
    {
      const dataDef = deferred<MemoryCenterData>()
      mocks.loadMemoryCenterData.mockReturnValueOnce(dataDef.promise)
      mocks.wikiState.selectedMemoryCenterEntry = "snapshots"
      const { rerender, unmount } = render(<MemoryCenterView />)

      // Switch selectedMemoryCenterEntry to null while loading is true -> renders header RefreshCw with animate-spin (L502#0)
      mocks.wikiState.selectedMemoryCenterEntry = null
      rerender(<MemoryCenterView />)

      unmount()
      await act(async () => {
        dataDef.resolve(sampleMemoryData)
        await Promise.resolve()
      })
    }

    // 2. loadMemoryCenterData rejects after unmount -> L339#1 & L341#1
    {
      const dataDef = deferred<MemoryCenterData>()
      mocks.loadMemoryCenterData.mockReturnValueOnce(dataDef.promise)
      mocks.wikiState.selectedMemoryCenterEntry = "snapshots"
      const { unmount } = render(<MemoryCenterView />)
      unmount()
      await act(async () => {
        dataDef.reject(new Error("stale refresh fail"))
        await Promise.resolve()
      })
    }

    // 3. readFile inside refresh resolves after unmount -> L326
    {
      const readDef = deferred<string>()
      mocks.loadMemoryCenterData.mockResolvedValueOnce(sampleMemoryData)
      mocks.readFile.mockReturnValueOnce(readDef.promise)
      mocks.wikiState.selectedMemoryCenterEntry = "timeline"
      const { unmount } = render(<MemoryCenterView />)
      await waitFor(() => {
        expect(mocks.readFile).toHaveBeenCalledTimes(1)
      })
      unmount()
      await act(async () => {
        readDef.resolve("late content")
        await Promise.resolve()
      })
    }
  })

  it("covers DeleteMemoryConfirmDialog Escape while deleting (L752#1)", async () => {
    mocks.wikiState.selectedMemoryCenterEntry = "timeline"
    const delDef = deferred<void>()
    mocks.deleteFile.mockReturnValueOnce(delDef.promise)

    render(<MemoryCenterView />)
    const deleteBtn = await screen.findByText("novel.memoryCenter.delete")
    fireEvent.click(deleteBtn)

    const confirmBtn = await screen.findByText("novel.memoryCenter.deleteConfirmAction")
    fireEvent.click(confirmBtn)

    // Dialog is now deleting=true; pressing Escape triggers onEscapeKeyDown (preventDefault)
    await waitFor(() => {
      expect(screen.getByText("novel.memoryCenter.deleting")).toBeInTheDocument()
    })
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" })
    expect(screen.getByText("novel.memoryCenter.deleting")).toBeInTheDocument()

    await act(async () => {
      delDef.resolve()
      await Promise.resolve()
    })
  })
})
