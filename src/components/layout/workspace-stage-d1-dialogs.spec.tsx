// @vitest-environment jsdom
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import { fireEvent, render, screen, setupDomGlobals, waitFor } from "@/test-helpers/component-test-utils"
import {
  WorkspaceStageD1Dialogs,
  WorkspaceStageD1MenuItems,
  type WorkspaceStageD1DialogId,
} from "./workspace-stage-d1-dialogs"
import type { CrashRecoveryEntry, WorkspaceLockNotice } from "@/lib/editor-crash-recovery"

const mocks = vi.hoisted(() => {
  const storeState = {
    fileContent: "# 第一章 启程\n\n主角推开石门，眼前一片漆黑。[待补]",
    finalChapterSave: null as null | {
      projectPath: string
      filePath: string
      saving: boolean
      phase: "saving" | "saved" | "ingested" | null
    },
    setFileContent: vi.fn((next: string) => {
      storeState.fileContent = next
    }),
    setPendingEditorHighlight: vi.fn(),
    bumpDataVersion: vi.fn(),
  }
  const cleanLock: WorkspaceLockNotice = {
    acquired: true,
    lockPath: "/proj/.novel/.workspace.lock",
    warning: null,
  }
  return {
    storeState,
    isTauri: vi.fn(() => true),
    writeFile: vi.fn(async (..._args: unknown[]) => {}),
    loadPendingCrashRecoveries: vi.fn(async (..._args: unknown[]) => ({
      entries: [] as CrashRecoveryEntry[],
      workspaceLock: cleanLock,
    })),
    scanCloudConflictCopies: vi.fn(async (..._args: unknown[]) => ({
      conflicts: [],
      scannedFiles: 3,
      truncated: false,
    })),
    scheduleCrashRecoveryWrite: vi.fn((..._args: unknown[]) => ({
      cancel: vi.fn(),
      flush: vi.fn(async () => null),
    })),
    clearCrashRecovery: vi.fn(async (..._args: unknown[]) => ({
      clearedCount: 1,
      removedIds: ["entry-1"],
    })),
    listChapterDrafts: vi.fn(async (..._args: unknown[]) => []),
    loadCharacterStates: vi.fn(async (..._args: unknown[]) => ({ version: "1.0", characters: [] })),
    lazyMountCounts: {
      cliffhanger: 0,
      refactor: 0,
      platformCopy: 0,
      crashBanner: 0,
      cherryPick: 0,
      proofread: 0,
    },
  }
})

vi.mock("@/stores/wiki-store", () => ({
  useWikiStore: Object.assign(
    (selector: (s: typeof mocks.storeState) => unknown) => selector(mocks.storeState),
    { getState: () => mocks.storeState },
  ),
}))

vi.mock("@/lib/platform", () => ({
  isTauri: () => mocks.isTauri(),
}))

vi.mock("@/commands/fs", () => ({
  writeFile: (...args: unknown[]) => mocks.writeFile(...args),
}))

vi.mock("@/lib/editor-crash-recovery", () => ({
  loadPendingCrashRecoveries: (...args: unknown[]) => mocks.loadPendingCrashRecoveries(...args),
  scanCloudConflictCopies: (...args: unknown[]) => mocks.scanCloudConflictCopies(...args),
  scheduleCrashRecoveryWrite: (...args: unknown[]) => mocks.scheduleCrashRecoveryWrite(...args),
  clearCrashRecovery: (...args: unknown[]) => mocks.clearCrashRecovery(...args),
}))

vi.mock("@/lib/novel/chapter", () => ({
  listChapterDrafts: (...args: unknown[]) => mocks.listChapterDrafts(...args),
}))

vi.mock("@/lib/novel/character", () => ({
  loadCharacterStates: (...args: unknown[]) => mocks.loadCharacterStates(...args),
}))

vi.mock("@/components/novel/cliffhanger-slicer-dialog", () => ({
  CliffhangerSlicerDialog: ({ open }: { open: boolean }) => {
    if (open) mocks.lazyMountCounts.cliffhanger += 1
    return open ? <div data-testid="mock-cliffhanger-slicer-dialog">slicer</div> : null
  },
}))

vi.mock("@/components/novel/chapter-refactor-preview-dialog", () => ({
  ChapterRefactorPreviewDialog: ({ open }: { open: boolean }) => {
    if (open) mocks.lazyMountCounts.refactor += 1
    return open ? <div data-testid="mock-chapter-refactor-dialog">refactor</div> : null
  },
}))

vi.mock("@/components/editor/platform-copy-dialog", () => ({
  PlatformCopyDialog: ({ open }: { open: boolean }) => {
    if (open) mocks.lazyMountCounts.platformCopy += 1
    return open ? <div data-testid="mock-platform-copy-dialog">platform-copy</div> : null
  },
}))

vi.mock("@/components/editor/crash-recovery-banner", () => ({
  CrashRecoveryBanner: ({
    entries,
    onConfirmRestore,
  }: {
    entries: readonly CrashRecoveryEntry[]
    onConfirmRestore: (entry: CrashRecoveryEntry) => void
  }) => {
    mocks.lazyMountCounts.crashBanner += 1
    return (
      <div data-testid="mock-crash-recovery-banner">
        <span>entries:{entries.length}</span>
        {entries[0] ? (
          <button
            type="button"
            data-testid="mock-confirm-restore"
            onClick={() => onConfirmRestore(entries[0]!)}
          >
            restore
          </button>
        ) : null}
      </div>
    )
  },
}))

vi.mock("@/components/editor/draft-cherry-pick-dialog", () => ({
  DraftCherryPickDialog: ({ open }: { open: boolean }) => {
    if (open) mocks.lazyMountCounts.cherryPick += 1
    return open ? <div data-testid="mock-draft-cherry-pick-dialog">cherry-pick</div> : null
  },
}))

vi.mock("@/components/editor/proofread-panel", () => ({
  ProofreadPanel: ({ open, onClose }: { open?: boolean; onClose?: () => void }) => {
    if (open) mocks.lazyMountCounts.proofread += 1
    return open ? (
      <div data-testid="mock-proofread-panel">
        <button type="button" data-testid="mock-proofread-close" onClick={onClose}>
          close
        </button>
      </div>
    ) : null
  },
}))

describe("WorkspaceStageD1Dialogs", () => {
  beforeEach(() => {
    setupDomGlobals()
    vi.clearAllMocks()
    mocks.isTauri.mockReturnValue(true)
    mocks.storeState.fileContent = "# 第一章 启程\n\n主角推开石门，眼前一片漆黑。[待补]"
    mocks.storeState.finalChapterSave = null
    mocks.lazyMountCounts.cliffhanger = 0
    mocks.lazyMountCounts.refactor = 0
    mocks.lazyMountCounts.platformCopy = 0
    mocks.lazyMountCounts.crashBanner = 0
    mocks.lazyMountCounts.cherryPick = 0
    mocks.lazyMountCounts.proofread = 0
    mocks.loadPendingCrashRecoveries.mockResolvedValue({
      entries: [],
      workspaceLock: {
        acquired: true,
        lockPath: "/proj/.novel/.workspace.lock",
        warning: null,
      },
    })
    mocks.scanCloudConflictCopies.mockResolvedValue({
      conflicts: [],
      scannedFiles: 3,
      truncated: false,
    })
  })

  afterEach(() => {
    cleanup()
  })

  it("has zero initial render overhead when no dialog is active and crash state is clean", async () => {
    const { container } = render(
      <WorkspaceStageD1Dialogs
        projectPath="/proj"
        selectedFile="/proj/wiki/chapters/ch01.md"
        activeDialog={null}
        onCloseDialog={vi.fn()}
        onReloadDrafts={vi.fn()}
      />,
    )

    await waitFor(() => expect(mocks.loadPendingCrashRecoveries).toHaveBeenCalledWith("/proj"))
    expect(container.firstChild).toBeNull()
    expect(mocks.lazyMountCounts).toEqual({
      cliffhanger: 0,
      refactor: 0,
      platformCopy: 0,
      crashBanner: 0,
      cherryPick: 0,
      proofread: 0,
    })
  })

  it("lazily mounts each of the 5 D1 dialogs/panels on demand and wires menu triggers", async () => {
    const onOpenDialog = vi.fn()
    render(<WorkspaceStageD1MenuItems activeDialog={null} onOpenDialog={onOpenDialog} />)

    const cases: Array<{ id: WorkspaceStageD1DialogId; btnId: string; dialogTestId: string }> = [
      { id: "cliffhangerSlicer", btnId: "workspace-d1-open-cliffhanger-slicer", dialogTestId: "mock-cliffhanger-slicer-dialog" },
      { id: "chapterRefactor", btnId: "workspace-d1-open-chapter-refactor", dialogTestId: "mock-chapter-refactor-dialog" },
      { id: "platformCopy", btnId: "workspace-d1-open-platform-copy", dialogTestId: "mock-platform-copy-dialog" },
      { id: "cherryPick", btnId: "workspace-d1-open-cherry-pick", dialogTestId: "mock-draft-cherry-pick-dialog" },
      { id: "proofread", btnId: "workspace-d1-open-proofread", dialogTestId: "mock-proofread-panel" },
    ]

    for (const item of cases) {
      fireEvent.click(screen.getByTestId(item.btnId))
      expect(onOpenDialog).toHaveBeenCalledWith(item.id)
    }

    for (const item of cases) {
      cleanup()
      render(
        <WorkspaceStageD1Dialogs
          projectPath="/proj"
          selectedFile="/proj/wiki/chapters/ch01.md"
          activeDialog={item.id}
          onCloseDialog={vi.fn()}
          onReloadDrafts={vi.fn()}
        />,
      )
      expect(await screen.findByTestId(item.dialogTestId)).toBeTruthy()
    }
  })

  it("renders CrashRecoveryBanner when pending recovery exists, restores on explicit confirm, and schedules 5s writes on edit", async () => {
    const entry: CrashRecoveryEntry = {
      entryId: "entry-1",
      targetRelPath: "wiki/chapters/ch01.md",
      content: "# 第一章 启程\n\n已恢复热稿内容",
      updatedAtMs: 1_700_000_000_000,
      baseMtimeMs: 1_699_999_990_000,
      diskMtimeMs: 1_699_999_990_000,
      diskContent: "# 第一章 启程\n\n旧磁盘内容",
      isNewerThanDisk: true,
      contentSha256: "abc123",
      recoveryFilePath: "/proj/.novel/.crash-recovery/entry-1.tmp",
    }
    mocks.loadPendingCrashRecoveries.mockResolvedValueOnce({
      entries: [entry],
      workspaceLock: {
        acquired: false,
        lockPath: "/proj/.novel/.workspace.lock",
        warning: "held by another instance",
      },
    })

    const { rerender } = render(
      <WorkspaceStageD1Dialogs
        projectPath="/proj"
        selectedFile="/proj/wiki/chapters/ch01.md"
        activeDialog={null}
        onCloseDialog={vi.fn()}
        onReloadDrafts={vi.fn()}
      />,
    )

    expect(await screen.findByTestId("mock-crash-recovery-banner")).toBeTruthy()
    fireEvent.click(screen.getByTestId("mock-confirm-restore"))

    await waitFor(() => {
      expect(mocks.writeFile).toHaveBeenCalledWith("/proj/wiki/chapters/ch01.md", entry.content)
      expect(mocks.clearCrashRecovery).toHaveBeenCalledWith("/proj", {
        entryId: "entry-1",
        targetRelPath: "wiki/chapters/ch01.md",
      })
    })
    expect(mocks.storeState.setFileContent).toHaveBeenCalledWith(entry.content)

    mocks.storeState.fileContent = "# 第一章 启程\n\n新的手打内容"
    rerender(
      <WorkspaceStageD1Dialogs
        projectPath="/proj"
        selectedFile="/proj/wiki/chapters/ch01.md"
        activeDialog={null}
        onCloseDialog={vi.fn()}
        onReloadDrafts={vi.fn()}
      />,
    )
    expect(mocks.scheduleCrashRecoveryWrite).toHaveBeenCalledWith({
      projectPath: "/proj",
      targetRelPath: "wiki/chapters/ch01.md",
      content: "# 第一章 启程\n\n新的手打内容",
    })
  })
})
