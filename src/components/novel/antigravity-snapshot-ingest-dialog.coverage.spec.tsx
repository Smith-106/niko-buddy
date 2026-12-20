// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as jestDomMatchers from "@testing-library/jest-dom/matchers"
import { cleanup } from "@testing-library/react"
import { act, fireEvent, render, screen, waitFor } from "@/test-helpers/component-test-utils"
import type { FileNode } from "@/types/wiki"
import type {
  CommitInteractiveSnapshotResult,
  PreparedInteractiveChapterSnapshot,
  PrepareInteractiveSnapshotResult,
} from "@/lib/novel/memory"
import {
  AntigravitySnapshotIngestDialog,
  collectFormalChapterCandidates,
} from "./antigravity-snapshot-ingest-dialog"

expect.extend(jestDomMatchers)

const mocks = vi.hoisted(() => ({
  prepareInteractiveChapterSnapshot: vi.fn(),
  commitInteractiveChapterSnapshot: vi.fn(),
}))

vi.mock("@/lib/novel/memory", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/memory")>()
  return {
    ...actual,
    prepareInteractiveChapterSnapshot: (...args: unknown[]) =>
      mocks.prepareInteractiveChapterSnapshot(...args),
    commitInteractiveChapterSnapshot: (...args: unknown[]) =>
      mocks.commitInteractiveChapterSnapshot(...args),
  }
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const FILE_TREE: FileNode[] = [
  {
    name: "wiki",
    path: "wiki",
    is_dir: true,
    children: [
      {
        name: "chapters",
        path: "wiki/chapters",
        is_dir: true,
        children: [
          { name: "ch01.md", path: "wiki/chapters/ch01.md", is_dir: false },
          { name: "ch03.md", path: "wiki/chapters/ch03.md", is_dir: false },
        ],
      },
    ],
  },
]

function makePrepared(
  chapterNumber = 3,
  chapterPath = "wiki/chapters/ch03.md",
): PreparedInteractiveChapterSnapshot {
  const snapshot = {
    chapterId: `chapter-${chapterNumber}`,
    chapterNumber,
    summary: "摘要内容",
    characters: ["林川"],
    locations: ["旧宅"],
    organizations: [],
    items: [],
    events: ["调查"],
    characterStateChanges: [],
    relationshipChanges: [],
    knowledgeChanges: [],
    foreshadowingChanges: [],
    newCanonFacts: [],
    timelineEvents: [],
    conflicts: [],
    endingHook: "尾声",
    graphNodes: [],
    graphEdges: [],
  }
  return {
    prepared: {
      snapshot,
      source: {
        readPath: chapterPath,
        chapterNumber,
        bodySha256: "a".repeat(64),
        contentSha256: "b".repeat(64),
      },
    },
    snapshot,
    preview: "preview",
    validationWarnings: [],
    warnings: [],
    chapterPath,
    chapterNumber,
  }
}

async function prepareValidPreview() {
  const prepared = makePrepared(3, "wiki/chapters/ch03.md")
  mocks.prepareInteractiveChapterSnapshot.mockResolvedValueOnce({
    ok: true,
    prepared,
  } satisfies PrepareInteractiveSnapshotResult)
  fireEvent.change(screen.getByTestId("snapshot-ingest-json-input"), {
    target: { value: '{"chapterNumber":3}' },
  })
  fireEvent.click(screen.getByTestId("snapshot-ingest-validate-btn"))
  await screen.findByTestId("snapshot-ingest-preview")
  return prepared
}

beforeEach(() => {
  mocks.prepareInteractiveChapterSnapshot.mockReset()
  mocks.commitInteractiveChapterSnapshot.mockReset()
})

afterEach(() => {
  cleanup()
})

describe("collectFormalChapterCandidates coverage", () => {
  it("handles empty dirs, blank stems, zero/invalid chapter ordinals, duplicate normalized paths, and same-number path sorting", () => {
    const tree: FileNode[] = [
      { name: "empty-dir", path: "empty-dir", is_dir: true, children: [] },
      {
        name: "wiki",
        path: "wiki",
        is_dir: true,
        children: [
          {
            name: "chapters",
            path: "wiki/chapters",
            is_dir: true,
            children: [
              { name: "   .md", path: "wiki/chapters/   .md", is_dir: false },
              { name: "ch0.md", path: "wiki/chapters/ch0.md", is_dir: false },
              { name: "000.md", path: "wiki/chapters/000.md", is_dir: false },
              { name: "prologue-notes.md", path: "wiki/chapters/prologue-notes.md", is_dir: false },
              { name: "ch02.md", path: "wiki/chapters/ch02.md", is_dir: false },
              { name: "ch02.md", path: "wiki\\chapters\\ch02.md", is_dir: false },
            ],
          },
        ],
      },
      {
        name: "chapters",
        path: "chapters",
        is_dir: true,
        children: [
          { name: "02-alt.md", path: "chapters/02-alt.md", is_dir: false },
        ],
      },
    ]

    const result = collectFormalChapterCandidates(tree)
    expect(result.map((c) => c.path)).toEqual([
      "chapters/02-alt.md",
      "wiki/chapters/ch02.md",
    ])
    expect(result.map((c) => c.chapterNumber)).toEqual([2, 2])
  })
})

describe("AntigravitySnapshotIngestDialog coverage", () => {
  it("handles unmatched initialChapterNumber/defaultChapterPath, non-HTMLElement activeElement, detached trigger, non-Escape key, close button, and preset clear on reopen", () => {
    const onOpenChange = vi.fn()
    const onPrefillPrompt = vi.fn()

    // Mock document.activeElement as null when first opening -> L265 false branch
    const activeElSpy = vi.spyOn(document, "activeElement", "get").mockReturnValueOnce(null)
    const { rerender } = render(
      <AntigravitySnapshotIngestDialog
        open={true}
        onOpenChange={onOpenChange}
        projectPath="C:/books/demo"
        fileTree={FILE_TREE}
        initialChapterNumber={999}
        defaultChapterPath="wiki/chapters/nonexistent.md"
        initialRawJson='{"preset":true}'
        onPrefillPrompt={onPrefillPrompt}
      />,
    )
    activeElSpy.mockRestore()

    // Falls back to last candidate when neither initialChapterNumber nor defaultChapterPath matches
    expect((screen.getByTestId("snapshot-ingest-chapter-select") as HTMLSelectElement).value).toBe(
      "wiki/chapters/ch03.md",
    )
    expect((screen.getByTestId("snapshot-ingest-json-input") as HTMLTextAreaElement).value).toBe(
      '{"preset":true}',
    )

    // Non-Escape key does not close
    fireEvent.keyDown(window, { key: "Enter" })
    expect(onOpenChange).not.toHaveBeenCalled()

    // Explicit header close button invokes handleClose
    fireEvent.click(screen.getByTestId("snapshot-ingest-close-btn"))
    expect(onOpenChange).toHaveBeenCalledWith(false)

    // Close then reopen with initialRawJson={null} -> clears previously preset rawJsonText
    rerender(
      <AntigravitySnapshotIngestDialog
        open={false}
        onOpenChange={onOpenChange}
        projectPath="C:/books/demo"
        fileTree={FILE_TREE}
        initialRawJson={null}
        onPrefillPrompt={onPrefillPrompt}
      />,
    )

    // Focus a detached button before reopening so closing skips focus restoration (prevEl.isConnected === false)
    const detached = document.createElement("button")
    document.body.appendChild(detached)
    detached.focus()

    rerender(
      <AntigravitySnapshotIngestDialog
        open={true}
        onOpenChange={onOpenChange}
        projectPath="C:/books/demo"
        fileTree={FILE_TREE}
        initialRawJson={null}
        onPrefillPrompt={onPrefillPrompt}
      />,
    )
    expect((screen.getByTestId("snapshot-ingest-json-input") as HTMLTextAreaElement).value).toBe("")

    detached.remove()
    rerender(
      <AntigravitySnapshotIngestDialog
        open={false}
        onOpenChange={onOpenChange}
        projectPath="C:/books/demo"
        fileTree={FILE_TREE}
        initialRawJson={null}
        onPrefillPrompt={onPrefillPrompt}
      />,
    )
    expect(document.activeElement).not.toBe(detached)

    // Reopen with prefill button click -> sets suppressFocusRestoreRef.current = true on close
    const trigger = document.createElement("button")
    document.body.appendChild(trigger)
    trigger.focus()
    rerender(
      <AntigravitySnapshotIngestDialog
        open={true}
        onOpenChange={onOpenChange}
        projectPath="C:/books/demo"
        fileTree={FILE_TREE}
        onPrefillPrompt={onPrefillPrompt}
      />,
    )
    fireEvent.click(screen.getByTestId("snapshot-ingest-prefill-btn"))
    rerender(
      <AntigravitySnapshotIngestDialog
        open={false}
        onOpenChange={onOpenChange}
        projectPath="C:/books/demo"
        fileTree={FILE_TREE}
        onPrefillPrompt={onPrefillPrompt}
      />,
    )
    expect(document.activeElement).not.toBe(trigger)
    trigger.remove()

    // Open with initialRawJson on empty fileTree -> targetCandidate falls back to null
    rerender(
      <AntigravitySnapshotIngestDialog
        open={true}
        onOpenChange={onOpenChange}
        projectPath="C:/books/demo"
        fileTree={[]}
        initialRawJson='{"empty":true}'
        autoPreview={true}
        onPrefillPrompt={onPrefillPrompt}
      />,
    )
    expect(screen.getByTestId("snapshot-ingest-no-chapters")).toBeInTheDocument()
    expect(mocks.prepareInteractiveChapterSnapshot).not.toHaveBeenCalled()
  })

  it("formats validation rejections (Error with message, empty Error message, plain string) and ignores stale rejections on close & unmount", async () => {
    const { rerender, unmount } = render(
      <AntigravitySnapshotIngestDialog
        open={true}
        onOpenChange={vi.fn()}
        projectPath="C:/books/demo"
        fileTree={FILE_TREE}
        defaultChapterPath="wiki/chapters/ch03.md"
        onPrefillPrompt={vi.fn()}
      />,
    )

    fireEvent.change(screen.getByTestId("snapshot-ingest-json-input"), {
      target: { value: '{"chapterNumber":3}' },
    })

    // Error with non-empty message
    mocks.prepareInteractiveChapterSnapshot.mockRejectedValueOnce(new Error("timeout boom"))
    fireEvent.click(screen.getByTestId("snapshot-ingest-validate-btn"))
    expect((await screen.findByTestId("snapshot-ingest-error")).textContent).toContain("timeout boom")

    // Error with empty message -> falls back to String(err) ("Error")
    mocks.prepareInteractiveChapterSnapshot.mockRejectedValueOnce(new Error(""))
    fireEvent.click(screen.getByTestId("snapshot-ingest-validate-btn"))
    expect((await screen.findByTestId("snapshot-ingest-error")).textContent).toBe("Error")

    // Non-Error rejection -> String(err)
    mocks.prepareInteractiveChapterSnapshot.mockRejectedValueOnce("raw failure")
    fireEvent.click(screen.getByTestId("snapshot-ingest-validate-btn"))
    expect((await screen.findByTestId("snapshot-ingest-error")).textContent).toContain("raw failure")

    // Stale rejection after closing dialog (mountedRef true, opGen mismatched)
    const defClose = deferred<PrepareInteractiveSnapshotResult>()
    mocks.prepareInteractiveChapterSnapshot.mockReturnValueOnce(defClose.promise)
    fireEvent.click(screen.getByTestId("snapshot-ingest-validate-btn"))
    rerender(
      <AntigravitySnapshotIngestDialog
        open={false}
        onOpenChange={vi.fn()}
        projectPath="C:/books/demo"
        fileTree={FILE_TREE}
        defaultChapterPath="wiki/chapters/ch03.md"
        onPrefillPrompt={vi.fn()}
      />,
    )
    await act(async () => {
      defClose.reject(new Error("stale close err"))
      await Promise.resolve()
    })

    // Reopen and trigger stale rejection after unmount (mountedRef false)
    rerender(
      <AntigravitySnapshotIngestDialog
        open={true}
        onOpenChange={vi.fn()}
        projectPath="C:/books/demo"
        fileTree={FILE_TREE}
        defaultChapterPath="wiki/chapters/ch03.md"
        onPrefillPrompt={vi.fn()}
      />,
    )
    const defUnmount = deferred<PrepareInteractiveSnapshotResult>()
    mocks.prepareInteractiveChapterSnapshot.mockReturnValueOnce(defUnmount.promise)
    fireEvent.click(screen.getByTestId("snapshot-ingest-validate-btn"))
    unmount()
    await act(async () => {
      defUnmount.reject(new Error("stale unmount err"))
      await Promise.resolve()
    })
  })

  it("handles commit failReason undefined/source_unavailable, commit rejection, and stale commit resolve/reject on close & unmount", async () => {
    const { rerender, unmount } = render(
      <AntigravitySnapshotIngestDialog
        open={true}
        onOpenChange={vi.fn()}
        projectPath="C:/books/demo"
        fileTree={FILE_TREE}
        defaultChapterPath="wiki/chapters/ch03.md"
        onPrefillPrompt={vi.fn()}
      />,
    )

    await prepareValidPreview()

    // 1) snapshot === null with failReason undefined -> unknown fail reason, keeps preview
    mocks.commitInteractiveChapterSnapshot.mockResolvedValueOnce({
      ingestResult: { snapshot: null },
      memoryStatus: { ingest: "failed" },
    } as CommitInteractiveSnapshotResult)
    fireEvent.click(screen.getByTestId("snapshot-ingest-commit-btn"))
    expect(await screen.findByTestId("snapshot-ingest-error")).toBeInTheDocument()
    expect(screen.getByTestId("snapshot-ingest-preview")).toBeInTheDocument()

    // 2) commit throws Error while mounted -> displays error message
    mocks.commitInteractiveChapterSnapshot.mockRejectedValueOnce(new Error("disk io error"))
    fireEvent.click(screen.getByTestId("snapshot-ingest-commit-btn"))
    expect((await screen.findByTestId("snapshot-ingest-error")).textContent).toContain("disk io error")

    // 3) snapshot === null with failReason source_unavailable -> clears preview
    mocks.commitInteractiveChapterSnapshot.mockResolvedValueOnce({
      ingestResult: { snapshot: null, failReason: "source_unavailable" },
      memoryStatus: { ingest: "failed" },
    } as CommitInteractiveSnapshotResult)
    fireEvent.click(screen.getByTestId("snapshot-ingest-commit-btn"))
    await waitFor(() => {
      expect(screen.queryByTestId("snapshot-ingest-preview")).toBeNull()
    })
    expect(screen.getByTestId("snapshot-ingest-error")).toBeInTheDocument()

    // 4) Stale commit resolve after closing dialog (bumps opGen while mounted)
    const prepared4 = await prepareValidPreview()
    const defCommitResolve = deferred<CommitInteractiveSnapshotResult>()
    mocks.commitInteractiveChapterSnapshot.mockReturnValueOnce(defCommitResolve.promise)
    fireEvent.click(screen.getByTestId("snapshot-ingest-commit-btn"))
    rerender(
      <AntigravitySnapshotIngestDialog
        open={false}
        onOpenChange={vi.fn()}
        projectPath="C:/books/demo"
        fileTree={FILE_TREE}
        defaultChapterPath="wiki/chapters/ch03.md"
        onPrefillPrompt={vi.fn()}
      />,
    )
    await act(async () => {
      defCommitResolve.resolve({
        ingestResult: { snapshot: prepared4.snapshot },
        memoryStatus: { ingest: "ok" },
      } as CommitInteractiveSnapshotResult)
      await Promise.resolve()
    })

    // 5) Stale commit reject after closing dialog (mounted true, opGen changed)
    rerender(
      <AntigravitySnapshotIngestDialog
        open={true}
        onOpenChange={vi.fn()}
        projectPath="C:/books/demo"
        fileTree={FILE_TREE}
        defaultChapterPath="wiki/chapters/ch03.md"
        onPrefillPrompt={vi.fn()}
      />,
    )
    const defCommitCloseRej = deferred<CommitInteractiveSnapshotResult>()
    mocks.commitInteractiveChapterSnapshot.mockReturnValueOnce(defCommitCloseRej.promise)
    fireEvent.click(screen.getByTestId("snapshot-ingest-commit-btn"))
    rerender(
      <AntigravitySnapshotIngestDialog
        open={false}
        onOpenChange={vi.fn()}
        projectPath="C:/books/demo"
        fileTree={FILE_TREE}
        defaultChapterPath="wiki/chapters/ch03.md"
        onPrefillPrompt={vi.fn()}
      />,
    )
    await act(async () => {
      defCommitCloseRej.reject(new Error("late close commit err"))
      await Promise.resolve()
    })

    // 6) Stale commit reject after unmount (mounted false)
    rerender(
      <AntigravitySnapshotIngestDialog
        open={true}
        onOpenChange={vi.fn()}
        projectPath="C:/books/demo"
        fileTree={FILE_TREE}
        defaultChapterPath="wiki/chapters/ch03.md"
        onPrefillPrompt={vi.fn()}
      />,
    )
    const defCommitUnmountRej = deferred<CommitInteractiveSnapshotResult>()
    mocks.commitInteractiveChapterSnapshot.mockReturnValueOnce(defCommitUnmountRej.promise)
    fireEvent.click(screen.getByTestId("snapshot-ingest-commit-btn"))
    unmount()
    await act(async () => {
      defCommitUnmountRej.reject(new Error("late unmount commit err"))
      await Promise.resolve()
    })
  })
})
