// @vitest-environment jsdom
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import { fireEvent, render, screen, setupDomGlobals, waitFor } from "@/test-helpers/component-test-utils"
import {
  WorkspaceStageD2Dialogs,
  WorkspaceStageD2MenuItems,
  type WorkspaceStageD2DialogId,
} from "./workspace-stage-d2-dialogs"
import type { PromoteStoryBranchResult } from "@/lib/novel/branches"

const mocks = vi.hoisted(() => {
  const storeState = {
    fileContent: "---\nchapter_number: 5\n---\n\n# 第五章 破局\n\n主角缓缓推开铁门，心中暗惊。",
    finalChapterSave: null as null | {
      projectPath: string
      filePath: string
      saving: boolean
      phase: "saving" | "saved" | "ingested" | null
    },
  }
  return {
    storeState,
    storyBranchMountCount: 0,
    lastStoryBranchProps: null as null | {
      projectPath: string
      defaultSourceChapterPath?: string
      defaultChapterNumber?: number
      defaultBranchContent?: string
    },
    recordSessionEditDelta: vi.fn((..._args: unknown[]) => [
      { id: "cand-1" },
    ]),
    loggerWarn: vi.fn(),
  }
})

vi.mock("@/stores/wiki-store", () => ({
  useWikiStore: Object.assign(
    (selector: (s: typeof mocks.storeState) => unknown) => selector(mocks.storeState),
    { getState: () => mocks.storeState },
  ),
}))

vi.mock("@/lib/utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/utils")>()
  return {
    ...actual,
    logger: {
      ...actual.logger,
      warn: (...args: unknown[]) => mocks.loggerWarn(...args),
    },
  }
})

vi.mock("@/lib/user-memory/edit-delta-session-buffer", () => ({
  recordSessionEditDelta: (...args: unknown[]) => mocks.recordSessionEditDelta(...args),
}))

vi.mock("@/components/novel/story-branch-panel", () => ({
  StoryBranchPanel: (props: {
    projectPath: string
    defaultSourceChapterPath?: string
    defaultChapterNumber?: number
    defaultBranchContent?: string
    onPromoted?: (result: PromoteStoryBranchResult) => void
    onClose?: () => void
  }) => {
    mocks.storyBranchMountCount += 1
    mocks.lastStoryBranchProps = {
      projectPath: props.projectPath,
      defaultSourceChapterPath: props.defaultSourceChapterPath,
      defaultChapterNumber: props.defaultChapterNumber,
      defaultBranchContent: props.defaultBranchContent,
    }
    return (
      <div
        data-testid="mock-story-branch-panel"
        data-project={props.projectPath}
        data-source={props.defaultSourceChapterPath ?? ""}
        data-chapter={String(props.defaultChapterNumber ?? "")}
      >
        <button
          type="button"
          data-testid="mock-story-branch-promote"
          onClick={() =>
            props.onPromoted?.({
              ok: true,
              code: "promoted",
              branchId: "br-1",
              targetChapterPath: props.defaultSourceChapterPath ?? "wiki/chapters/ch05.md",
              baseSnapshotHash: "sha-old",
              promotedHash: "sha-new",
            })
          }
        >
          promote
        </button>
        <button
          type="button"
          data-testid="mock-story-branch-close"
          onClick={() => props.onClose?.()}
        >
          close
        </button>
      </div>
    )
  },
}))

describe("WorkspaceStageD2Dialogs", () => {
  beforeEach(() => {
    setupDomGlobals()
    vi.clearAllMocks()
    mocks.storyBranchMountCount = 0
    mocks.lastStoryBranchProps = null
    mocks.storeState.fileContent =
      "---\nchapter_number: 5\n---\n\n# 第五章 破局\n\n主角缓缓推开铁门，心中暗惊。"
    mocks.storeState.finalChapterSave = null
    mocks.recordSessionEditDelta.mockReturnValue([{ id: "cand-1" }])
  })

  afterEach(() => {
    cleanup()
  })

  it("has zero initial render overhead and does not mount StoryBranchPanel when activeDialog is null", () => {
    const { container } = render(
      <WorkspaceStageD2Dialogs
        projectPath="/proj"
        selectedFile="/proj/wiki/chapters/ch05.md"
        activeDialog={null}
        onCloseDialog={vi.fn()}
      />,
    )

    expect(container.firstChild).toBeNull()
    expect(mocks.storyBranchMountCount).toBe(0)
  })

  it("wires WorkspaceStageD2MenuItems trigger and lazily mounts StoryBranchPanel with chapter context", async () => {
    const onOpenDialog = vi.fn<(id: WorkspaceStageD2DialogId) => void>()
    render(<WorkspaceStageD2MenuItems activeDialog={null} onOpenDialog={onOpenDialog} />)

    fireEvent.click(screen.getByTestId("workspace-d2-open-story-branch"))
    expect(onOpenDialog).toHaveBeenCalledWith("storyBranch")

    const onCloseDialog = vi.fn()
    const onPromoted = vi.fn()
    render(
      <WorkspaceStageD2Dialogs
        projectPath="/proj"
        selectedFile="/proj/wiki/chapters/ch05.md"
        activeDialog="storyBranch"
        onCloseDialog={onCloseDialog}
        onPromoted={onPromoted}
      />,
    )

    const panel = await screen.findByTestId("mock-story-branch-panel")
    expect(panel.getAttribute("data-project")).toBe("/proj")
    expect(panel.getAttribute("data-source")).toBe("wiki/chapters/ch05.md")
    expect(panel.getAttribute("data-chapter")).toBe("5")
    expect(mocks.lastStoryBranchProps?.defaultBranchContent).toBe(mocks.storeState.fileContent)

    fireEvent.click(screen.getByTestId("mock-story-branch-promote"))
    expect(onPromoted).toHaveBeenCalledWith(
      expect.objectContaining({
        ok: true,
        code: "promoted",
        branchId: "br-1",
        targetChapterPath: "wiki/chapters/ch05.md",
      }),
    )

    fireEvent.click(screen.getByTestId("mock-story-branch-close"))
    expect(onCloseDialog).toHaveBeenCalledTimes(1)
  })

  it("degrades gracefully with logger.warn when dynamic edit-delta buffer throws, and skips unchanged saves", async () => {
    const initialBody = "# 第五章 破局\n\n基线正文：微风拂过。"
    mocks.storeState.fileContent = initialBody
    const { rerender } = render(
      <WorkspaceStageD2Dialogs
        projectPath="/proj"
        selectedFile="/proj/wiki/chapters/ch05.md"
        activeDialog={null}
        onCloseDialog={vi.fn()}
      />,
    )

    // 未变更正文保存时直接跳过
    mocks.storeState.finalChapterSave = {
      projectPath: "/proj",
      filePath: "/proj/wiki/chapters/ch05.md",
      saving: false,
      phase: "saved",
    }
    rerender(
      <WorkspaceStageD2Dialogs
        projectPath="/proj"
        selectedFile="/proj/wiki/chapters/ch05.md"
        activeDialog={null}
        onCloseDialog={vi.fn()}
      />,
    )
    await Promise.resolve()
    expect(mocks.recordSessionEditDelta).not.toHaveBeenCalled()

    // 动态模块抛出异常时仅记录 logger.warn，不中断宿主渲染
    mocks.recordSessionEditDelta.mockImplementationOnce(() => {
      throw new Error("buffer exploded")
    })
    mocks.storeState.fileContent = "# 第五章 破局\n\n修订正文：风雪交加。"
    mocks.storeState.finalChapterSave = {
      projectPath: "/proj",
      filePath: "/proj/wiki/chapters/ch05.md",
      saving: false,
      phase: "ingested",
    }
    rerender(
      <WorkspaceStageD2Dialogs
        projectPath="/proj"
        selectedFile="/proj/wiki/chapters/ch05.md"
        activeDialog={null}
        onCloseDialog={vi.fn()}
      />,
    )
    await waitFor(() => {
      expect(mocks.loggerWarn).toHaveBeenCalledWith(
        "workspace-d2-dialogs",
        "recordSessionEditDelta bypass failed",
        expect.objectContaining({ error: expect.stringContaining("buffer exploded") }),
      )
    })
  })

  it("observes finalChapterSave phase transitions to feed #190 buffer and resets baseline on project switch", async () => {
    const initialBody = "# 第五章 破局\n\n基线正文：微风拂过。"
    mocks.storeState.fileContent = initialBody
    const { rerender } = render(
      <WorkspaceStageD2Dialogs
        projectPath="/proj-a"
        selectedFile="/proj-a/wiki/chapters/ch05.md"
        activeDialog={null}
        onCloseDialog={vi.fn()}
      />,
    )

    const revisedBody = "# 第五章 破局\n\n修订正文：朔风呼啸。"
    mocks.storeState.fileContent = revisedBody
    mocks.storeState.finalChapterSave = {
      projectPath: "/proj-a",
      filePath: "/proj-a/wiki/chapters/ch05.md",
      saving: false,
      phase: "saved",
    }
    rerender(
      <WorkspaceStageD2Dialogs
        projectPath="/proj-a"
        selectedFile="/proj-a/wiki/chapters/ch05.md"
        activeDialog={null}
        onCloseDialog={vi.fn()}
      />,
    )

    await waitFor(() => {
      expect(mocks.recordSessionEditDelta).toHaveBeenCalledWith(
        "/proj-a",
        "wiki/chapters/ch05.md",
        initialBody,
        revisedBody,
      )
    })

    // 切换项目后基线重置，旧项目的保存事件不会误喂给新项目
    mocks.recordSessionEditDelta.mockClear()
    mocks.storeState.fileContent = "# 新书第一章\n\n新书基线。"
    mocks.storeState.finalChapterSave = {
      projectPath: "/proj-a",
      filePath: "/proj-a/wiki/chapters/ch05.md",
      saving: false,
      phase: "ingested",
    }
    rerender(
      <WorkspaceStageD2Dialogs
        projectPath="/proj-b"
        selectedFile="/proj-b/wiki/chapters/ch01.md"
        activeDialog={null}
        onCloseDialog={vi.fn()}
      />,
    )
    await Promise.resolve()
    expect(mocks.recordSessionEditDelta).not.toHaveBeenCalled()
  })
})
