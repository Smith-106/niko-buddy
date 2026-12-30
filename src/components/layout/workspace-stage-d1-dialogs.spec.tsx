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
    listChapterDrafts: vi.fn(
      async (
        ..._args: unknown[]
      ): Promise<
        Array<{ id: string; chapterName: string; content: string; createdAt: number; status: string }>
      > => [],
    ),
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

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    writeFile: (...args: unknown[]) => mocks.writeFile(...args),
  }
})

vi.mock("@/lib/editor-crash-recovery", () => ({
  loadPendingCrashRecoveries: (...args: unknown[]) => mocks.loadPendingCrashRecoveries(...args),
  scanCloudConflictCopies: (...args: unknown[]) => mocks.scanCloudConflictCopies(...args),
  scheduleCrashRecoveryWrite: (...args: unknown[]) => mocks.scheduleCrashRecoveryWrite(...args),
  clearCrashRecovery: (...args: unknown[]) => mocks.clearCrashRecovery(...args),
}))

vi.mock("@/lib/novel/chapter", async () => {
  const { extractChapterNumber } = await import("@/lib/novel/chapter/chapter-utils")
  return {
    extractChapterNumber,
    listChapterDrafts: (...args: unknown[]) => mocks.listChapterDrafts(...args),
  }
})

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
  DraftCherryPickDialog: ({
    open,
    drafts,
  }: {
    open: boolean
    drafts: ReadonlyArray<{ id: string; chapterName: string; status: string }>
  }) => {
    if (open) mocks.lazyMountCounts.cherryPick += 1
    return open ? (
      <div data-testid="mock-draft-cherry-pick-dialog" data-draft-ids={drafts.map((d) => d.id).join(",")}>
        cherry-pick:{drafts.map((d) => d.chapterName).join("|")}
      </div>
    ) : null
  },
}))

vi.mock("@/components/editor/proofread-panel", () => ({
  ProofreadPanel: ({
    open,
    text,
    onJumpToRange,
    onReplaceRange,
    onClose,
  }: {
    open?: boolean
    text: string
    onJumpToRange?: (start: number, end: number) => void
    onReplaceRange?: (payload: {
      start: number
      end: number
      originalText: string
      replacement: string
      issue: Record<string, unknown>
    }) => void
    onClose?: () => void
  }) => {
    if (open) mocks.lazyMountCounts.proofread += 1
    return open ? (
      <div data-testid="mock-proofread-panel" data-proofread-text={text}>
        <button
          type="button"
          data-testid="mock-proofread-jump-second"
          onClick={() => {
            const first = text.indexOf("旧词")
            const second = text.indexOf("旧词", first + 2)
            if (second >= 0) onJumpToRange?.(second, second + 2)
          }}
        >
          jump-second
        </button>
        <button
          type="button"
          data-testid="mock-proofread-replace-first"
          onClick={() => {
            const at = text.indexOf("旧词")
            if (at >= 0) {
              onReplaceRange?.({
                start: at,
                end: at + 2,
                originalText: "旧词",
                replacement: "新词",
                issue: { id: "i1" },
              })
            }
          }}
        >
          replace-first
        </button>
        <button
          type="button"
          data-testid="mock-proofread-replace-second"
          onClick={() => {
            const first = text.indexOf("旧词")
            const second = text.indexOf("旧词", first + 2)
            if (second >= 0) {
              onReplaceRange?.({
                start: second,
                end: second + 2,
                originalText: "旧词",
                replacement: "佳词",
                issue: { id: "i2" },
              })
            }
          }}
        >
          replace-second
        </button>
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

  it("strips YAML frontmatter and heading for ProofreadPanel, aligns body jump offsets, and routes rapid replacements through controlled save without bare writeFile", async () => {
    const frontmatter = "---\nchapter_number: 1\nchapter_status: draft\n---\n\n"
    const body = "第一处旧词出现，隔几个字后第二处旧词再次出现。"
    mocks.storeState.fileContent = `${frontmatter}# 第一章 启程\n\n${body}`

    const controlledApply = vi.fn((_path: string, nextMarkdown: string) => {
      mocks.storeState.setFileContent(nextMarkdown)
      return true
    })
    const previewWriteGateRef = {
      current: {
        begin: vi.fn(),
        abort: vi.fn(),
        applyEditorContent: controlledApply,
      },
    }

    render(
      <WorkspaceStageD1Dialogs
        projectPath="/proj"
        selectedFile="/proj/wiki/chapters/ch01.md"
        previewWriteGateRef={previewWriteGateRef}
        activeDialog="proofread"
        onCloseDialog={vi.fn()}
        onReloadDrafts={vi.fn()}
      />,
    )

    const panel = await screen.findByTestId("mock-proofread-panel")
    expect(panel.getAttribute("data-proofread-text")).toBe(body)

    // 跳转到第 2 处同词，验证传递的 charStart/charEnd 是相对 body 的精确偏移
    fireEvent.click(screen.getByTestId("mock-proofread-jump-second"))
    const expectedSecondStart = body.indexOf("旧词", body.indexOf("旧词") + 2)
    expect(mocks.storeState.setPendingEditorHighlight).toHaveBeenCalledWith(
      expect.objectContaining({
        path: "/proj/wiki/chapters/ch01.md",
        text: "旧词",
        charStart: expectedSecondStart,
        charEnd: expectedSecondStart + 2,
      }),
    )

    // 快速连续点击 2 次替换（同一轮渲染内连点），必须基于最新状态串行生效、保留 Frontmatter 且严禁裸调 writeFile
    fireEvent.click(screen.getByTestId("mock-proofread-replace-first"))
    fireEvent.click(screen.getByTestId("mock-proofread-replace-second"))

    expect(mocks.writeFile).not.toHaveBeenCalled()
    expect(controlledApply).toHaveBeenCalledTimes(2)
    expect(mocks.storeState.fileContent).toBe(
      `${frontmatter}# 第一章 启程\n\n第一处新词出现，隔几个字后第二处佳词再次出现。`,
    )
  })

  it("filters cherry-pick drafts to current chapter only and excludes discarded drafts", async () => {
    mocks.storeState.fileContent = "---\nchapter_number: 1\n---\n\n# 第一章 启程\n\n正文。"
    mocks.listChapterDrafts.mockResolvedValueOnce([
      { id: "d-ch1-ok", chapterName: "第1章 启程", content: "A", createdAt: 1000, status: "draft" },
      { id: "d-ch1-discard", chapterName: "第1章 启程", content: "B", createdAt: 1100, status: "discarded" },
      { id: "d-ch2-other", chapterName: "第2章 暗潮", content: "C", createdAt: 1200, status: "draft" },
    ])

    const { rerender } = render(
      <WorkspaceStageD1Dialogs
        projectPath="/proj"
        selectedFile="/proj/wiki/chapters/ch01.md"
        activeDialog="cherryPick"
        onCloseDialog={vi.fn()}
        onReloadDrafts={vi.fn()}
      />,
    )

    await waitFor(() => {
      const dialog = screen.getByTestId("mock-draft-cherry-pick-dialog")
      expect(dialog.getAttribute("data-draft-ids")).toBe("d-ch1-ok")
    })

    // 当前章无匹配草稿时必须返回空数组，绝不混入其他章节草稿
    mocks.storeState.fileContent = "# 第三章 迷雾\n\n正文。"
    mocks.listChapterDrafts.mockResolvedValueOnce([
      { id: "d-ch9-only", chapterName: "第9章 尾声", content: "Z", createdAt: 2000, status: "draft" },
    ])
    rerender(
      <WorkspaceStageD1Dialogs
        projectPath="/proj"
        selectedFile="/proj/wiki/chapters/ch03.md"
        activeDialog="cherryPick"
        onCloseDialog={vi.fn()}
        onReloadDrafts={vi.fn()}
      />,
    )
    await waitFor(() => {
      expect(screen.getByTestId("mock-draft-cherry-pick-dialog").getAttribute("data-draft-ids")).toBe("")
    })
  })

  it("blocks unsafe crash recovery paths and ignores stale restore completion after project switch", async () => {
    const unsafeEntry: CrashRecoveryEntry = {
      entryId: "entry-unsafe",
      targetRelPath: "../outside.md",
      content: "evil",
      updatedAtMs: 1_700_000_000_000,
      baseMtimeMs: null,
      diskMtimeMs: null,
      diskContent: null,
      isNewerThanDisk: true,
      contentSha256: "fff",
      recoveryFilePath: "/proj/.novel/.crash-recovery/entry-unsafe.tmp",
    }
    mocks.loadPendingCrashRecoveries.mockResolvedValueOnce({
      entries: [unsafeEntry],
      workspaceLock: { acquired: true, lockPath: "/proj/.novel/.workspace.lock", warning: null },
    })

    const { rerender } = render(
      <WorkspaceStageD1Dialogs
        projectPath="/proj-a"
        selectedFile="/proj-a/wiki/chapters/ch01.md"
        activeDialog={null}
        onCloseDialog={vi.fn()}
        onReloadDrafts={vi.fn()}
      />,
    )

    expect(await screen.findByTestId("mock-crash-recovery-banner")).toBeTruthy()
    fireEvent.click(screen.getByTestId("mock-confirm-restore"))
    expect(mocks.writeFile).not.toHaveBeenCalled()

    // 切换项目期间旧 restore 完成，不得把旧项目恢复结果写入新项目
    let resolveWrite!: () => void
    mocks.writeFile.mockImplementationOnce(
      () => new Promise<void>((resolve) => { resolveWrite = resolve }),
    )
    const validEntry: CrashRecoveryEntry = {
      ...unsafeEntry,
      entryId: "entry-valid",
      targetRelPath: "wiki/chapters/ch01.md",
      content: "project A restored body",
    }
    mocks.loadPendingCrashRecoveries.mockResolvedValueOnce({
      entries: [validEntry],
      workspaceLock: { acquired: true, lockPath: "/proj-a2/.novel/.workspace.lock", warning: null },
    })
    rerender(
      <WorkspaceStageD1Dialogs
        projectPath="/proj-a2"
        selectedFile="/proj-a2/wiki/chapters/ch01.md"
        activeDialog={null}
        onCloseDialog={vi.fn()}
        onReloadDrafts={vi.fn()}
      />,
    )
    expect(await screen.findByTestId("mock-crash-recovery-banner")).toBeTruthy()
    fireEvent.click(screen.getByTestId("mock-confirm-restore"))
    expect(mocks.writeFile).toHaveBeenCalledTimes(1)

    mocks.loadPendingCrashRecoveries.mockResolvedValueOnce({
      entries: [],
      workspaceLock: { acquired: true, lockPath: "/proj-b/.novel/.workspace.lock", warning: null },
    })
    rerender(
      <WorkspaceStageD1Dialogs
        projectPath="/proj-b"
        selectedFile="/proj-b/wiki/chapters/ch01.md"
        activeDialog={null}
        onCloseDialog={vi.fn()}
        onReloadDrafts={vi.fn()}
      />,
    )

    resolveWrite()
    await Promise.resolve()
    await Promise.resolve()
    expect(mocks.clearCrashRecovery).not.toHaveBeenCalled()
    expect(mocks.storeState.setFileContent).not.toHaveBeenCalledWith("project A restored body")
  })
})
