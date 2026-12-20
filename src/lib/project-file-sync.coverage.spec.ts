import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { WikiProject } from "@/types/wiki"

const mocks = vi.hoisted(() => ({
  listen: vi.fn(),
  readFile: vi.fn(),
  listDirectory: vi.fn(),
  startProjectFileWatcher: vi.fn(),
  stopProjectFileWatcher: vi.fn(),
  rescanProjectFiles: vi.fn(),
  cleanupDeletedWikiPages: vi.fn(),
  deleteSourceFiles: vi.fn(),
  enqueueSourceIngest: vi.fn(),
  isIngestableSourcePath: vi.fn(() => true),
  isPathAllowedBySourceWatch: vi.fn(() => true),
  wikiState: {
    project: null as WikiProject | null,
    selectedFile: null as string | null,
    fileContent: "",
    llmConfig: { model: "gpt" },
    sourceWatchConfig: { enabled: true, autoIngest: true },
    setFileTree: vi.fn(),
    bumpDataVersion: vi.fn(),
    setFileContent: vi.fn(),
    setSelectedFile: vi.fn(),
  },
  fsyncState: {
    clear: vi.fn(),
    setRunning: vi.fn(),
    setLastError: vi.fn(),
    setTasks: vi.fn(),
  },
}))

vi.mock("@tauri-apps/api/event", () => ({
  listen: mocks.listen,
}))

vi.mock("@/commands/fs", () => ({
  readFile: mocks.readFile,
  listDirectory: mocks.listDirectory,
}))

vi.mock("@/commands/file-sync", () => ({
  startProjectFileWatcher: mocks.startProjectFileWatcher,
  stopProjectFileWatcher: mocks.stopProjectFileWatcher,
  rescanProjectFiles: mocks.rescanProjectFiles,
}))

vi.mock("@/lib/novel/host-port", () => ({
  getFileSyncStorePort: () => ({ getState: () => mocks.fsyncState }),
  getWikiStorePort: () => ({ getState: () => mocks.wikiState }),
}))

vi.mock("@/lib/source-lifecycle", () => ({
  cleanupDeletedWikiPages: mocks.cleanupDeletedWikiPages,
  deleteSourceFiles: mocks.deleteSourceFiles,
  enqueueSourceIngest: mocks.enqueueSourceIngest,
  isIngestableSourcePath: mocks.isIngestableSourcePath,
}))

vi.mock("@/lib/source-watch-config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/source-watch-config")>()
  return {
    ...actual,
    isPathAllowedBySourceWatch: mocks.isPathAllowedBySourceWatch,
  }
})

import {
  rescanProjectFileSync,
  startProjectFileSync,
  stopProjectFileSync,
} from "./project-file-sync"

const PROJECT: WikiProject = { id: "p1", name: "Book", path: "/proj/book" } as WikiProject

describe("project-file-sync extra branch coverage", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.clearAllMocks()
    mocks.wikiState.project = PROJECT
    mocks.wikiState.selectedFile = null
    mocks.wikiState.fileContent = ""
    mocks.stopProjectFileWatcher.mockResolvedValue(undefined)
    mocks.listDirectory.mockResolvedValue([])
  })

  afterEach(async () => {
    await stopProjectFileSync()
    vi.useRealTimers()
  })

  it("handles stale start after second listen, stopProjectFileWatcher rejection, and non-array payloads", async () => {
    const unlisten1 = vi.fn()
    const unlisten2 = vi.fn()
    let listenCall = 0
    mocks.listen.mockImplementation(async () => {
      listenCall += 1
      if (listenCall === 2) {
        mocks.wikiState.project = { id: "other", name: "Other", path: "/other" } as WikiProject
        return unlisten2
      }
      return unlisten1
    })

    await startProjectFileSync(PROJECT)
    expect(unlisten1).toHaveBeenCalled()
    expect(unlisten2).toHaveBeenCalled()

    // Race after startProjectFileWatcher with stopProjectFileWatcher rejection
    mocks.wikiState.project = PROJECT
    const listeners = new Map<string, (e: { payload?: unknown }) => void>()
    mocks.listen.mockImplementation(async (event: string, cb: (e: { payload?: unknown }) => void) => {
      listeners.set(event, cb)
      return vi.fn()
    })
    mocks.startProjectFileWatcher.mockImplementationOnce(async () => {
      mocks.wikiState.project = null
      return { tasks: null }
    })
    mocks.stopProjectFileWatcher.mockRejectedValueOnce(new Error("stop fail"))
    await startProjectFileSync(PROJECT)
    expect(mocks.stopProjectFileWatcher).toHaveBeenCalled()

    // Normal start with non-array queue.tasks + non-array event payloads + empty scheduleRefresh
    mocks.wikiState.project = PROJECT
    mocks.startProjectFileWatcher.mockResolvedValueOnce({ tasks: "not-array" })
    await startProjectFileSync(PROJECT)
    expect(mocks.fsyncState.setTasks).toHaveBeenCalledWith([])

    listeners.get("file-sync://queue-updated")?.({ payload: { projectId: "p1", tasks: null } })
    listeners.get("file-sync://changed")?.({ payload: { projectId: "p1", tasks: null } })
    mocks.listDirectory.mockRejectedValueOnce(new Error("tree fail"))
    await vi.advanceTimersByTimeAsync(300)
  })

  it("covers rescanProjectFileSync non-array fields, project switches during refreshTree, and non-Error catches", async () => {
    mocks.rescanProjectFiles.mockResolvedValueOnce({ queue: { tasks: null }, changedTasks: null })
    await rescanProjectFileSync(PROJECT)
    expect(mocks.fsyncState.setTasks).toHaveBeenCalledWith([])

    // Non-Error throws in cleanupDeleted + enqueueRawChanges
    mocks.deleteSourceFiles.mockRejectedValueOnce("raw-del-str")
    mocks.cleanupDeletedWikiPages.mockRejectedValueOnce("wiki-del-str")
    mocks.enqueueSourceIngest.mockRejectedValueOnce("ingest-str")
    mocks.rescanProjectFiles.mockResolvedValueOnce({
      queue: { tasks: [] },
      changedTasks: [
        { projectId: "p1", path: "raw/sources/a.md", kind: "deleted" },
        { projectId: "p1", path: "wiki/ch1.md", kind: "deleted" },
        { projectId: "p1", path: "raw/sources/b.md", kind: "created" },
      ],
    })
    await rescanProjectFileSync(PROJECT, { enabled: true, autoIngest: true } as never)

    // Switch project inside listDirectory -> hits L203
    mocks.listDirectory.mockImplementationOnce(async () => {
      mocks.wikiState.project = null
      return []
    })
    mocks.rescanProjectFiles.mockResolvedValueOnce({ queue: { tasks: [] }, changedTasks: [] })
    await rescanProjectFileSync(PROJECT)

    // Switch project inside readFile -> hits L221
    mocks.wikiState.project = PROJECT
    mocks.wikiState.selectedFile = "/proj/book/wiki/ch1.md"
    mocks.readFile.mockImplementationOnce(async () => {
      mocks.wikiState.project = null
      return "content"
    })
    mocks.rescanProjectFiles.mockResolvedValueOnce({
      queue: { tasks: [] },
      changedTasks: [{ projectId: "p1", path: "wiki/ch1.md", kind: "modified" }],
    })
    await rescanProjectFileSync(PROJECT)

    // Switch project on ENOENT -> hits L237
    mocks.wikiState.project = PROJECT
    mocks.wikiState.selectedFile = "/proj/book/wiki/ch1.md"
    mocks.readFile.mockImplementationOnce(async () => {
      mocks.wikiState.project = null
      throw new Error("ENOENT: no such file")
    })
    mocks.rescanProjectFiles.mockResolvedValueOnce({
      queue: { tasks: [] },
      changedTasks: [{ projectId: "p1", path: "wiki/ch1.md", kind: "modified" }],
    })
    await rescanProjectFileSync(PROJECT)
  })
})
