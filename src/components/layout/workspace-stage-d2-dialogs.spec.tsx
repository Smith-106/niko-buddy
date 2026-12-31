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
import { clearAllEditorUnsaved, markEditorUnsaved } from "./use-unsaved-close-guard"
import type { PreviewPanelWriteGate } from "./use-preview-chapter-lifecycle"
import type { PromoteStoryBranchResult } from "@/lib/novel/branches"

const mocks = vi.hoisted(() => {
  const storeState = {
    fileContent: "---\nchapter_number: 5\n---\n\n# 第五章 破局\n\n主角缓缓推开铁门，心中暗惊。",
    fileContentPath: "/proj/wiki/chapters/ch05.md" as string | null,
    finalChapterSave: null as null | {
      projectPath: string
      filePath: string
      saving: boolean
      phase: "saving" | "saved" | "ingested" | "ingest_no_llm" | "ingest_incomplete" | null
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
      runWithWriteGate?: (
        targetChapterPath: string,
        execute: () => Promise<PromoteStoryBranchResult>,
      ) => Promise<PromoteStoryBranchResult>
    },
    recordSessionEditDelta: vi.fn((..._args: unknown[]) => [
      { id: "cand-1" },
    ]),
    clearSessionEditDeltaBuffer: vi.fn(),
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
  clearSessionEditDeltaBuffer: (...args: unknown[]) => mocks.clearSessionEditDeltaBuffer(...args),
}))

vi.mock("@/components/novel/story-branch-panel", () => ({
  StoryBranchPanel: (props: {
    projectPath: string
    defaultSourceChapterPath?: string
    defaultChapterNumber?: number
    defaultBranchContent?: string
    runWithWriteGate?: (
      targetChapterPath: string,
      execute: () => Promise<PromoteStoryBranchResult>,
    ) => Promise<PromoteStoryBranchResult>
    onPromoted?: (result: PromoteStoryBranchResult) => void
    onClose?: () => void
  }) => {
    mocks.storyBranchMountCount += 1
    mocks.lastStoryBranchProps = {
      projectPath: props.projectPath,
      defaultSourceChapterPath: props.defaultSourceChapterPath,
      defaultChapterNumber: props.defaultChapterNumber,
      defaultBranchContent: props.defaultBranchContent,
      runWithWriteGate: props.runWithWriteGate,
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
    clearAllEditorUnsaved()
    mocks.storyBranchMountCount = 0
    mocks.lastStoryBranchProps = null
    mocks.storeState.fileContent =
      "---\nchapter_number: 5\n---\n\n# 第五章 破局\n\n主角缓缓推开铁门，心中暗惊。"
    mocks.storeState.fileContentPath = "/proj/wiki/chapters/ch05.md"
    mocks.storeState.finalChapterSave = null
    mocks.recordSessionEditDelta.mockReturnValue([{ id: "cand-1" }])
  })

  afterEach(() => {
    cleanup()
    clearAllEditorUnsaved()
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
    mocks.storeState.fileContentPath = "/proj-a/wiki/chapters/ch05.md"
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

    // #209-8：同一正文的 saved -> ingested 状态推进必须去重，不重复触发挖掘
    mocks.recordSessionEditDelta.mockClear()
    mocks.storeState.finalChapterSave = {
      projectPath: "/proj-a",
      filePath: "/proj-a/wiki/chapters/ch05.md",
      saving: false,
      phase: "ingested",
    }
    rerender(
      <WorkspaceStageD2Dialogs
        projectPath="/proj-a"
        selectedFile="/proj-a/wiki/chapters/ch05.md"
        activeDialog={null}
        onCloseDialog={vi.fn()}
      />,
    )
    await Promise.resolve()
    expect(mocks.recordSessionEditDelta).not.toHaveBeenCalled()

    // #209-8：同章二次 Ctrl+S（同样字数、不同内容）必须相对章节初始基线 initialBody 对比，
    // 经 FNV-1a 哈希识别而不被去重跳过，且绝不清零前次挖掘的删改模式
    const sameLengthEdit = "# 第五章 破局\n\n修订正文：暴雨倾盆。"
    expect(sameLengthEdit.length).toBe(revisedBody.length)
    mocks.storeState.fileContent = sameLengthEdit
    mocks.storeState.finalChapterSave = {
      projectPath: "/proj-a",
      filePath: "/proj-a/wiki/chapters/ch05.md",
      saving: false,
      phase: "ingest_no_llm",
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
        sameLengthEdit,
      )
    })

    // 切换项目后基线重置、前项目缓冲被主动清理，旧项目的保存事件不会误喂给新项目
    mocks.recordSessionEditDelta.mockClear()
    mocks.storeState.fileContent = "# 新书第一章\n\n新书基线。"
    mocks.storeState.fileContentPath = "/proj-b/wiki/chapters/ch01.md"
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
    await waitFor(() => {
      expect(mocks.clearSessionEditDeltaBuffer).toHaveBeenCalledWith("/proj-a")
    })
    expect(mocks.recordSessionEditDelta).not.toHaveBeenCalled()
  })

  it("never contaminates ch2 baseline when selectedFile switches before fileContentPath updates", async () => {
    const ch1Body = "# 第一章 旧章\n\n第一章原文内容。"
    const ch2Initial = "# 第二章 新章\n\n第二章初始内容。"
    const ch2Revised = "# 第二章 新章\n\n第二章修订内容。"

    mocks.storeState.fileContent = ch1Body
    mocks.storeState.fileContentPath = "/proj/wiki/chapters/ch01.md"
    const { rerender } = render(
      <WorkspaceStageD2Dialogs
        projectPath="/proj"
        selectedFile="/proj/wiki/chapters/ch01.md"
        activeDialog={null}
        onCloseDialog={vi.fn()}
      />,
    )

    // 切到 ch02 瞬间：selectedFile 已变，但 fileContentPath 仍为 ch01（旧章正文）
    rerender(
      <WorkspaceStageD2Dialogs
        projectPath="/proj"
        selectedFile="/proj/wiki/chapters/ch02.md"
        activeDialog={null}
        onCloseDialog={vi.fn()}
      />,
    )

    // 随后 ch02 真实内容加载完成，建立 ch02 正确基线
    mocks.storeState.fileContent = ch2Initial
    mocks.storeState.fileContentPath = "/proj/wiki/chapters/ch02.md"
    rerender(
      <WorkspaceStageD2Dialogs
        projectPath="/proj"
        selectedFile="/proj/wiki/chapters/ch02.md"
        activeDialog={null}
        onCloseDialog={vi.fn()}
      />,
    )

    // 保存 ch02 修订稿时，beforeText 必须是 ch2Initial，绝不可串台为 ch1Body
    mocks.storeState.fileContent = ch2Revised
    mocks.storeState.finalChapterSave = {
      projectPath: "/proj",
      filePath: "/proj/wiki/chapters/ch02.md",
      saving: false,
      phase: "ingest_incomplete",
    }
    rerender(
      <WorkspaceStageD2Dialogs
        projectPath="/proj"
        selectedFile="/proj/wiki/chapters/ch02.md"
        activeDialog={null}
        onCloseDialog={vi.fn()}
      />,
    )

    await waitFor(() => {
      expect(mocks.recordSessionEditDelta).toHaveBeenCalledWith(
        "/proj",
        "wiki/chapters/ch02.md",
        ch2Initial,
        ch2Revised,
      )
    })
  })

  it("gates story branch promotion via PreviewPanelWriteGate, blocks dirty target chapter, and invokes onChapterAdopted on success", async () => {
    const gateBegin = vi.fn(async () => ({ status: "idle" as const, lease: null }))
    const gateAbort = vi.fn()
    const previewWriteGateRef = {
      current: {
        begin: gateBegin,
        abort: gateAbort,
      } as PreviewPanelWriteGate,
    }
    const onChapterAdopted = vi.fn()

    render(
      <WorkspaceStageD2Dialogs
        projectPath="/proj"
        selectedFile="/proj/wiki/chapters/ch05.md"
        activeDialog="storyBranch"
        previewWriteGateRef={previewWriteGateRef}
        onChapterAdopted={onChapterAdopted}
        onCloseDialog={vi.fn()}
      />,
    )

    await screen.findByTestId("mock-story-branch-panel")
    const runWithWriteGate = mocks.lastStoryBranchProps?.runWithWriteGate
    expect(runWithWriteGate).toBeDefined()

    // 1. 目标章存在未保存脏稿时：立即 fail-closed 拦截，绝不触发 execute 写盘
    markEditorUnsaved("editor-1", true)
    const executeBlocked = vi.fn(async (): Promise<PromoteStoryBranchResult> => ({
      ok: true,
      code: "promoted",
      branchId: "br-1",
      targetChapterPath: "wiki/chapters/ch05.md",
    }))
    const dirtyRes = await runWithWriteGate!("wiki/chapters/ch05.md", executeBlocked)
    expect(dirtyRes.ok).toBe(false)
    expect(executeBlocked).not.toHaveBeenCalled()
    expect(onChapterAdopted).not.toHaveBeenCalled()
    clearAllEditorUnsaved()

    // 2. 门禁返回 blocked 时：绝不触发 execute 写盘
    gateBegin.mockResolvedValueOnce({ status: "blocked", reason: "busy" } as never)
    const busyRes = await runWithWriteGate!("wiki/chapters/ch05.md", executeBlocked)
    expect(busyRes.ok).toBe(false)
    expect(executeBlocked).not.toHaveBeenCalled()

    // 3. 干净态经门禁成功合流：调用 execute 并在释放门禁后调用 onChapterAdopted 刷新编辑器
    const okRes = await runWithWriteGate!("wiki/chapters/ch05.md", executeBlocked)
    expect(okRes.ok).toBe(true)
    expect(executeBlocked).toHaveBeenCalledTimes(1)
    expect(onChapterAdopted).toHaveBeenCalledWith("/proj/wiki/chapters/ch05.md")
  })

  it("#209-2: remounts StoryBranchPanel via key on project/chapter switch and prevents stale fileContent leak", async () => {
    const { rerender } = render(
      <WorkspaceStageD2Dialogs
        projectPath="/proj-a"
        selectedFile="/proj-a/wiki/chapters/ch05.md"
        activeDialog="storyBranch"
        onCloseDialog={vi.fn()}
      />,
    )

    await screen.findByTestId("mock-story-branch-panel")
    expect(mocks.storyBranchMountCount).toBe(1)
    // fileContentPath 与 selectedFile 不匹配时，绝不把旧书/旧章内容透传给 defaultBranchContent
    expect(mocks.lastStoryBranchProps?.defaultBranchContent).toBe("")

    // 切章并对齐 fileContentPath：key 变化触发 StoryBranchPanel 重新挂载
    mocks.storeState.fileContentPath = "/proj-a/wiki/chapters/ch06.md"
    mocks.storeState.fileContent = "# 第六章\n\n第六章正文。"
    rerender(
      <WorkspaceStageD2Dialogs
        projectPath="/proj-a"
        selectedFile="/proj-a/wiki/chapters/ch06.md"
        activeDialog="storyBranch"
        onCloseDialog={vi.fn()}
      />,
    )
    await waitFor(() => {
      expect(mocks.storyBranchMountCount).toBe(2)
    })
    expect(mocks.lastStoryBranchProps?.defaultBranchContent).toBe("# 第六章\n\n第六章正文。")
  })
})
