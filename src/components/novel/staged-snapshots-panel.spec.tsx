// @vitest-environment jsdom
// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as jestDomMatchers from "@testing-library/jest-dom/matchers"
import { cleanup } from "@testing-library/react"
import { act, fireEvent, render, screen, waitFor } from "@/test-helpers/component-test-utils"
import type { StagedSnapshotSummary } from "@/lib/mcp/snapshot-staging-tool"
import { logger } from "@/lib/utils"
import type { FileNode } from "@/types/wiki"

expect.extend(jestDomMatchers)

const mocks = vi.hoisted(() => ({
  listStagedSnapshots: vi.fn<(projectPath: string) => Promise<StagedSnapshotSummary[]>>(),
  removeStagedSnapshot: vi.fn<(projectPath: string, chapterNumber: number) => Promise<void>>(),
  storeState: {
    dataVersion: 1,
    fileTree: [{ name: "chapter-01.md", path: "E:/Novel/wiki/chapters/chapter-01.md", is_dir: false }] as
      | FileNode[]
      | undefined,
    selectedFile: "E:/Novel/wiki/chapters/chapter-01.md" as string | null,
    bumpDataVersion: vi.fn(),
  },
  lastDialogProps: null as null | {
    open: boolean
    onOpenChange: (nextOpen: boolean) => void
    projectPath: string
    fileTree: FileNode[]
    defaultChapterPath?: string | null
    initialRawJson?: string | null
    initialChapterNumber?: number | null
    autoPreview?: boolean
    onPrefillPrompt: (prompt: string) => void
    onCommitted?: (result: unknown) => void
  },
}))

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts?.defaultValue ? `${key}:${String(opts.defaultValue)}` : key,
  }),
}))

vi.mock("@/lib/mcp/snapshot-staging-tool", () => ({
  listStagedSnapshots: mocks.listStagedSnapshots,
  removeStagedSnapshot: mocks.removeStagedSnapshot,
}))

vi.mock("@/stores/wiki-store", () => ({
  useWikiStore: (selector: (s: typeof mocks.storeState) => unknown) => selector(mocks.storeState),
}))

vi.mock("./antigravity-snapshot-ingest-dialog", () => ({
  AntigravitySnapshotIngestDialog: (props: NonNullable<typeof mocks.lastDialogProps>) => {
    mocks.lastDialogProps = props
    return (
      <div data-testid="mock-ingest-dialog" data-chapter={String(props.initialChapterNumber ?? "")}>
        <button type="button" data-testid="mock-dialog-keep-open" onClick={() => props.onOpenChange(true)}>
          keep
        </button>
        <button type="button" data-testid="mock-dialog-close" onClick={() => props.onOpenChange(false)}>
          close
        </button>
        <button type="button" data-testid="mock-dialog-prefill" onClick={() => props.onPrefillPrompt("extract")}>
          prefill
        </button>
        <button type="button" data-testid="mock-dialog-commit" onClick={() => props.onCommitted?.({ ok: true })}>
          commit
        </button>
      </div>
    )
  },
}))

import { StagedSnapshotsPanel } from "./staged-snapshots-panel"

function makeEntry(overrides: Partial<StagedSnapshotSummary> = {}): StagedSnapshotSummary {
  return {
    chapterNumber: 5,
    path: "E:/Novel/.novel/staging/snapshots/ch-5.json",
    stagedAt: "2026-12-20T00:00:00.000Z",
    sha256: "abc123",
    summaryPreview: "林清潜入档案室发现旧名单。",
    rawSnapshotJson: '{"chapterNumber":5,"summary":"林清潜入档案室发现旧名单。"}',
    ...overrides,
  }
}

describe("StagedSnapshotsPanel", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.lastDialogProps = null
    mocks.storeState.dataVersion = 1
    mocks.storeState.fileTree = [
      { name: "chapter-01.md", path: "E:/Novel/wiki/chapters/chapter-01.md", is_dir: false },
    ]
    mocks.storeState.selectedFile = "E:/Novel/wiki/chapters/chapter-01.md"
    mocks.listStagedSnapshots.mockResolvedValue([])
    mocks.removeStagedSnapshot.mockResolvedValue(undefined)
  })

  afterEach(() => {
    cleanup()
  })

  it("returns null and skips loading when closed or projectPath is blank", async () => {
    const { container, rerender } = render(<StagedSnapshotsPanel open={false} projectPath="E:/Novel" />)
    expect(container.firstChild).toBeNull()
    expect(mocks.listStagedSnapshots).not.toHaveBeenCalled()

    rerender(<StagedSnapshotsPanel open={true} projectPath="   " />)
    expect(container.firstChild).toBeNull()
    expect(mocks.listStagedSnapshots).not.toHaveBeenCalled()
  })

  it("renders entries with default acp prefix and custom prefix/className, and hides empty summaryPreview", async () => {
    mocks.listStagedSnapshots.mockResolvedValue([
      makeEntry({ chapterNumber: 8, summaryPreview: "第八章摘要" }),
      makeEntry({ chapterNumber: 3, summaryPreview: "" }),
    ])

    const { rerender } = render(<StagedSnapshotsPanel open={true} projectPath="  E:/Novel  " />)
    const defaultBox = await screen.findByTestId("acp-draft-drawer-staged-snapshots")
    expect(defaultBox).toBeInTheDocument()
    expect(screen.getByTestId("acp-staged-snapshot-ch-8")).toHaveTextContent("第八章摘要")
    expect(screen.getByTestId("acp-staged-snapshot-ch-3").querySelector("p")).toBeNull()
    expect(mocks.listStagedSnapshots).toHaveBeenCalledWith("E:/Novel")

    rerender(
      <StagedSnapshotsPanel
        open={true}
        projectPath="E:/Novel"
        testIdPrefix="memory-center"
        className="custom-staged-box"
      />,
    )
    const customBox = await screen.findByTestId("memory-center-staged-snapshots")
    expect(customBox.className).toContain("custom-staged-box")
  })

  it("delegates preview to onPreviewStagedSnapshot when provided", async () => {
    const entry = makeEntry({ chapterNumber: 6 })
    mocks.listStagedSnapshots.mockResolvedValueOnce([entry])
    const onPreviewStagedSnapshot = vi.fn()

    render(
      <StagedSnapshotsPanel
        open={true}
        projectPath="E:/Novel"
        onPreviewStagedSnapshot={onPreviewStagedSnapshot}
      />,
    )
    const previewBtn = await screen.findByTestId("acp-staged-snapshot-preview-6")
    fireEvent.click(previewBtn)
    expect(onPreviewStagedSnapshot).toHaveBeenCalledWith(entry.rawSnapshotJson, 6)
    expect(screen.queryByTestId("mock-ingest-dialog")).not.toBeInTheDocument()
  })

  it("opens inline AntigravitySnapshotIngestDialog and handles keep-open, commit, prefill, close, and empty entries", async () => {
    const entry = makeEntry({ chapterNumber: 9 })
    mocks.listStagedSnapshots.mockResolvedValue([entry])
    mocks.storeState.fileTree = undefined
    const onOpenSnapshotIngest = vi.fn()

    render(
      <StagedSnapshotsPanel
        open={true}
        projectPath="E:/Novel"
        testIdPrefix="dock"
        onOpenSnapshotIngest={onOpenSnapshotIngest}
      />,
    )
    fireEvent.click(await screen.findByTestId("dock-staged-snapshot-preview-9"))
    expect(await screen.findByTestId("mock-ingest-dialog")).toBeInTheDocument()
    expect(mocks.lastDialogProps?.fileTree).toEqual([])
    expect(mocks.lastDialogProps?.autoPreview).toBe(true)
    expect(mocks.lastDialogProps?.initialRawJson).toBe(entry.rawSnapshotJson)

    // onOpenChange(true) leaves dialog mounted
    fireEvent.click(screen.getByTestId("mock-dialog-keep-open"))
    expect(screen.getByTestId("mock-ingest-dialog")).toBeInTheDocument()

    // onCommitted bumps dataVersion and triggers reload (returning empty list while dialog remains open!)
    mocks.listStagedSnapshots.mockResolvedValueOnce([])
    fireEvent.click(screen.getByTestId("mock-dialog-commit"))
    await waitFor(() => {
      expect(mocks.storeState.bumpDataVersion).toHaveBeenCalledTimes(1)
      expect(mocks.listStagedSnapshots).toHaveBeenCalledTimes(2)
    })
    expect(screen.queryByTestId("dock-staged-snapshots")).not.toBeInTheDocument()
    expect(screen.getByTestId("mock-ingest-dialog")).toBeInTheDocument()

    // onPrefillPrompt closes dialog and notifies parent
    fireEvent.click(screen.getByTestId("mock-dialog-prefill"))
    expect(onOpenSnapshotIngest).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId("mock-ingest-dialog")).not.toBeInTheDocument()

    // Re-open via fresh entry and verify onOpenChange(false) closes dialog
    mocks.listStagedSnapshots.mockResolvedValueOnce([entry])
    mocks.storeState.dataVersion = 2
    cleanup()
    render(<StagedSnapshotsPanel open={true} projectPath="E:/Novel" testIdPrefix="dock" />)
    fireEvent.click(await screen.findByTestId("dock-staged-snapshot-preview-9"))
    expect(await screen.findByTestId("mock-ingest-dialog")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("mock-dialog-close"))
    expect(screen.queryByTestId("mock-ingest-dialog")).not.toBeInTheDocument()
  })

  it("dismisses an entry, guards against concurrent dismisses, and supports manual refresh with spinner", async () => {
    let resolveRemove!: () => void
    mocks.removeStagedSnapshot.mockImplementationOnce(
      () => new Promise<void>((resolve) => { resolveRemove = resolve }),
    )
    mocks.listStagedSnapshots.mockResolvedValue([
      makeEntry({ chapterNumber: 10 }),
      makeEntry({ chapterNumber: 9 }),
    ])

    render(<StagedSnapshotsPanel open={true} projectPath="E:/Novel" />)
    const dismiss10 = await screen.findByTestId("acp-staged-snapshot-dismiss-10")
    const dismiss9 = screen.getByTestId("acp-staged-snapshot-dismiss-9")

    fireEvent.click(dismiss10)
    expect(dismiss10).toBeDisabled()
    // Second dismiss while first is in-flight is ignored by removingChapter guard
    fireEvent.click(dismiss9)
    expect(mocks.removeStagedSnapshot).toHaveBeenCalledTimes(1)

    await act(async () => {
      resolveRemove()
      await Promise.resolve()
    })
    await waitFor(() => {
      expect(screen.queryByTestId("acp-staged-snapshot-ch-10")).not.toBeInTheDocument()
    })
    expect(mocks.storeState.bumpDataVersion).toHaveBeenCalledTimes(1)

    // Manual refresh disables button while pending
    let resolveReload!: (items: StagedSnapshotSummary[]) => void
    mocks.listStagedSnapshots.mockImplementationOnce(
      () => new Promise<StagedSnapshotSummary[]>((resolve) => { resolveReload = resolve }),
    )
    const refreshBtn = screen.getByTestId("acp-staged-snapshots-refresh")
    fireEvent.click(refreshBtn)
    expect(refreshBtn).toBeDisabled()
    await act(async () => {
      resolveReload([makeEntry({ chapterNumber: 9 })])
      await Promise.resolve()
    })
    await waitFor(() => {
      expect(refreshBtn).not.toBeDisabled()
    })
  })

  it("logs a warning on load failure and ignores late settlements after unmount", async () => {
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
    try {
      mocks.listStagedSnapshots.mockRejectedValueOnce(new Error("io failure"))
      const { container, unmount } = render(<StagedSnapshotsPanel open={true} projectPath="E:/Novel" />)
      await waitFor(() => {
        expect(warnSpy).toHaveBeenCalledWith(
          "StagedSnapshotsPanel",
          "failed to load staged snapshots",
          { error: "io failure" },
        )
      })
      expect(container.firstChild).toBeNull()
      unmount()

      // Late resolve after unmount
      let resolveLate!: (items: StagedSnapshotSummary[]) => void
      mocks.listStagedSnapshots.mockImplementationOnce(
        () => new Promise<StagedSnapshotSummary[]>((resolve) => { resolveLate = resolve }),
      )
      const view1 = render(<StagedSnapshotsPanel open={true} projectPath="E:/Novel" />)
      view1.unmount()
      await act(async () => {
        resolveLate([makeEntry({ chapterNumber: 1 })])
        await Promise.resolve()
      })

      // Late reject after unmount
      let rejectLate!: (err: unknown) => void
      mocks.listStagedSnapshots.mockImplementationOnce(
        () => new Promise<StagedSnapshotSummary[]>((_resolve, reject) => { rejectLate = reject }),
      )
      const view2 = render(<StagedSnapshotsPanel open={true} projectPath="E:/Novel" />)
      view2.unmount()
      await act(async () => {
        rejectLate(new Error("late fail"))
        await Promise.resolve()
      })
    } finally {
      warnSpy.mockRestore()
    }
  })
})
