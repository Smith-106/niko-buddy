// @vitest-environment jsdom
// MIT License - Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

import type { ComponentType, ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import "@testing-library/jest-dom/vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import "@/i18n"
import type { ChapterDraft } from "@/lib/novel/control-plane"
import type { InteractiveStoryGraph } from "@/lib/novel/export-kit"
import type { WorkflowDraftForm } from "./workflow-canvas-helpers"
import { useWikiStore } from "@/stores/wiki-store"

const mocks = vi.hoisted(() => ({
  fileExists: vi.fn(async (_path: string) => true),
  readFile: vi.fn(async (_path: string) => "旧第一行\n旧第二行"),
  listDirectory: vi.fn(async () => []),
  pickOpen: vi.fn(async () => null),
  pickSave: vi.fn(async () => null),
  listChapterDrafts: vi.fn(async (): Promise<ChapterDraft[]> => []),
  writeDraft: vi.fn(async () => ({ id: "draft-merged" })),
  adoptMainControlDraft: vi.fn(),
  discardChapterDraft: vi.fn(async () => {}),
  listPendingTrainingProposalRules: vi.fn(async () => ({
    proposalPath: "/proj/.novel/post-accept-proposals.json",
    status: "empty",
    pendingRules: [],
    totalRules: 0,
  })),
  invoke: vi.fn(async () => ({ success: true })),
  ask: vi.fn(async () => true),
  listen: vi.fn(async () => () => {}),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    fileExists: mocks.fileExists,
    readFile: mocks.readFile,
    listDirectory: mocks.listDirectory,
    pickOpen: mocks.pickOpen,
    pickSave: mocks.pickSave,
  }
})

vi.mock("@/lib/novel/chapter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/chapter")>()
  return {
    ...actual,
    listChapterDrafts: mocks.listChapterDrafts,
    writeDraft: mocks.writeDraft,
    discardChapterDraft: mocks.discardChapterDraft,
    beginDraftConfirmation: vi.fn(async () => ({})),
    cancelDraftConfirmation: vi.fn(async () => undefined),
  }
})
vi.mock("@/lib/novel/control-plane", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/control-plane")>()
  return {
    ...actual,
    adoptMainControlDraft: mocks.adoptMainControlDraft,
    listPendingTrainingProposalRules: mocks.listPendingTrainingProposalRules,
  }
})

vi.mock("@tauri-apps/api/core", () => ({
  invoke: mocks.invoke,
}))

vi.mock("@tauri-apps/plugin-dialog", () => ({
  ask: mocks.ask,
}))

vi.mock("@tauri-apps/api/event", () => ({
  listen: mocks.listen,
}))

vi.mock("@/components/backup/CloudBackupPanel", () => ({
  CloudBackupPanel: () => <div data-testid="mock-cloud-panel" />,
}))

vi.mock("@/components/timemachine/SnapshotTimeline", () => ({
  SnapshotTimeline: () => <div data-testid="mock-snapshot-panel" />,
}))

vi.mock("@xyflow/react", () => ({
  Position: { Left: "left", Right: "right", Top: "top", Bottom: "bottom" },
  Handle: () => null,
  Background: () => null,
  Controls: () => null,
  MiniMap: () => null,
  ReactFlow: ({
    nodes,
    nodeTypes,
    onNodeClick,
    children,
  }: {
    nodes: Array<{ id: string; type?: string; data: Record<string, unknown> }>
    nodeTypes?: Record<string, ComponentType<{ id: string; data: Record<string, unknown>; selected?: boolean }>>
    onNodeClick?: (event: unknown, node: { id: string }) => void
    children?: ReactNode
  }) => (
    <div data-testid="mock-react-flow">
      {nodes.map((node, index) => {
        const Card = node.type && nodeTypes ? nodeTypes[node.type] : null
        return (
          <div key={node.id}>
            {Card ? <Card id={node.id} data={node.data} selected={index === 1} /> : null}
            <button
              type="button"
              data-testid={`mock-rf-click-${node.id}`}
              onClick={() => onNodeClick?.({}, { id: node.id })}
            >
              rf-click-{node.id}
            </button>
          </div>
        )
      })}
      <button
        type="button"
        data-testid="mock-rf-click-missing"
        onClick={() => onNodeClick?.({}, { id: "__non_existent_node__" })}
      >
        rf-click-missing
      </button>
      {children}
    </div>
  ),
}))

import { MainControlDraftAdoptBlock } from "./main-control-draft-adopt-block"
import { BackupExportView } from "./backup-export-view"
import { WorkflowDagCanvas } from "./workflow-dag-canvas"
import { DraftHunkDiffPanel } from "./draft-hunk-diff-panel"

function makeDraft(overrides: Partial<ChapterDraft> = {}): ChapterDraft {
  return {
    id: "draft-hunk-1",
    chapterName: "第1章",
    content: "旧第一行\n新第二行",
    status: "pending",
    createdAt: Date.now(),
    gateVerdict: {
      consistencyPassed: true,
      antiAiPassed: true,
      overallPassed: true,
      checkedAt: Date.now(),
    },
    ...overrides,
  } as ChapterDraft
}

function makeWorkflowDraft(overrides: Partial<WorkflowDraftForm> = {}): WorkflowDraftForm {
  return {
    workflowModeOverride: "",
    consensusEnabled: "inherit",
    literaryPolishAfterGate: "inherit",
    disabledSkillStages: ["pre_write_prompt"],
    disabledHookIds: [],
    customDisabledHookIdsText: "",
    chapterExtraInstructions: "",
    volumeExtraInstructions: "",
    customChapterSectionsText: "",
    customVolumeSectionsText: "",
    updatedAt: "",
    ...overrides,
  }
}

describe("MainControlDraftAdoptBlock hunk-merge ratchet coverage", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.fileExists.mockResolvedValue(true)
    mocks.readFile.mockResolvedValue("旧第一行\n旧第二行")
    useWikiStore.setState({
      project: { id: "p1", name: "测试书", path: "/proj" },
      dataVersion: 1,
    })
  })

  afterEach(() => {
    cleanup()
  })

  it("逐块审阅保存合并草稿调用 writeDraft（含无 revisionRound 与已有 revisionRound），且空 projectPath 不透传回调", async () => {
    const draftWithoutRound = makeDraft({ id: "d-r0", revisionRound: undefined })
    const draftWithRound = makeDraft({ id: "d-r2", revisionRound: 2, sourceConversationId: "conv-1" })
    mocks.listChapterDrafts.mockResolvedValue([draftWithoutRound, draftWithRound])

    const { rerender } = render(<MainControlDraftAdoptBlock projectPath="/proj" />)

    // 对无 revisionRound 草稿打开覆盖对比 -> 切到逐块审阅 -> 保存合并草稿
    const adoptBtn0 = await screen.findByTestId("main-control-draft-adopt-d-r0")
    fireEvent.click(adoptBtn0)
    const diffBtn = await screen.findByTestId("main-control-draft-adopt-confirm-diff")
    fireEvent.click(diffBtn)

    const hunkTab = await screen.findByTestId("draft-diff-tab-hunk")
    fireEvent.click(hunkTab)
    const saveMergedBtn = await screen.findByTestId("draft-hunk-save-merged")
    fireEvent.click(saveMergedBtn)

    await waitFor(() => {
      expect(mocks.writeDraft).toHaveBeenCalledWith(
        "/proj",
        "第1章",
        "旧第一行\n新第二行",
        expect.objectContaining({ parentDraftId: "d-r0", revisionRound: 1 }),
      )
    })

    // 取消当前确认面板，换有 revisionRound=2 的草稿再走一次
    fireEvent.click(screen.getByTestId("main-control-draft-adopt-confirm-cancel"))
    const adoptBtn2 = await screen.findByTestId("main-control-draft-adopt-d-r2")
    fireEvent.click(adoptBtn2)
    fireEvent.click(await screen.findByTestId("main-control-draft-adopt-confirm-diff"))
    fireEvent.click(await screen.findByTestId("draft-hunk-save-merged"))

    await waitFor(() => {
      expect(mocks.writeDraft).toHaveBeenCalledWith(
        "/proj",
        "第1章",
        "旧第一行\n新第二行",
        expect.objectContaining({
          parentDraftId: "d-r2",
          revisionRound: 3,
          sourceConversationId: "conv-1",
        }),
      )
    })

    // 空 projectPath 分支（onSaveMergedDraft 为 undefined）
    rerender(<MainControlDraftAdoptBlock projectPath="" />)
    expect(screen.getByTestId("main-control-draft-adopt")).toBeInTheDocument()
  })
})

describe("BackupExportView passphrase UX ratchet coverage", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useWikiStore.setState({
      project: { id: "p1", name: "测试书", path: "/proj" },
    })
  })

  afterEach(() => {
    cleanup()
  })

  it("口令框支持显示/隐藏切换与 Caps Lock 按键提示及失焦清除", () => {
    render(<BackupExportView />)

    const input = document.getElementById("backup-passphrase") as HTMLInputElement
    expect(input).not.toBeNull()
    expect(input.type).toBe("password")

    // 切换显示明文与隐藏密文
    const toggleBtn = screen.getByTestId("backup-passphrase-toggle")
    fireEvent.click(toggleBtn)
    expect(input.type).toBe("text")
    expect(toggleBtn).toHaveAttribute("aria-pressed", "true")

    fireEvent.click(toggleBtn)
    expect(input.type).toBe("password")
    expect(toggleBtn).toHaveAttribute("aria-pressed", "false")

    // 模拟 CapsLock 开启与关闭（自定义 KeyboardEvent.getModifierState，经 fireEvent 触发 React 合成事件）
    const downEvent = new KeyboardEvent("keydown", { key: "A", bubbles: true, cancelable: true })
    Object.defineProperty(downEvent, "getModifierState", { value: (k: string) => k === "CapsLock" })
    fireEvent(input, downEvent)
    expect(screen.getByTestId("backup-passphrase-capslock")).toBeInTheDocument()

    // 失焦清除 CapsLock 提示
    fireEvent.blur(input)
    expect(screen.queryByTestId("backup-passphrase-capslock")).not.toBeInTheDocument()

    // keyup 关闭 CapsLock
    const upEvent = new KeyboardEvent("keyup", { key: "A", bubbles: true, cancelable: true })
    Object.defineProperty(upEvent, "getModifierState", { value: () => false })
    fireEvent(input, upEvent)
    expect(screen.queryByTestId("backup-passphrase-capslock")).not.toBeInTheDocument()
  })
})

describe("WorkflowDagCanvas ratchet coverage", () => {
  const originalResizeObserver = globalThis.ResizeObserver

  afterEach(() => {
    cleanup()
    if (originalResizeObserver) {
      vi.stubGlobal("ResizeObserver", originalResizeObserver)
    } else {
      vi.stubGlobal("ResizeObserver", undefined)
    }
    vi.unstubAllGlobals()
  })

  it("Workflow 模式：ReactFlow 节点渲染（含选中/禁用态）、节点点击、入口/终态/空检查器分支", () => {
    class MockResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", MockResizeObserver)

    const onSelectStageFocus = vi.fn()
    const onToggleSkillStage = vi.fn()
    render(
      <WorkflowDagCanvas
        mode="workflow"
        draft={makeWorkflowDraft({ disabledSkillStages: ["pre_write_prompt"] })}
        onSelectStageFocus={onSelectStageFocus}
        onToggleSkillStage={onToggleSkillStage}
      />,
    )

    // 节点卡片已通过 ReactFlow 渲染（包含禁用态 pre_write_prompt）
    expect(screen.getByTestId("workflow-flow-card-pre_write_prompt")).toBeInTheDocument()

    // 1) 通过 ReactFlow onNodeClick 选中入口节点（无上游依赖）
    fireEvent.click(screen.getByTestId("mock-rf-click-context-pack"))
    expect(onSelectStageFocus).toHaveBeenCalledWith("context-pack")
    expect(screen.getByTestId("workflow-dag-inspector")).toBeInTheDocument()

    // 2) 选中非锁定自由阶段节点（命中 lockReason ?? defaultHint）
    fireEvent.click(screen.getByTestId("mock-rf-click-pre_write_prompt"))
    expect(onSelectStageFocus).toHaveBeenCalledWith("pre_write_prompt")

    // 3) 选中终态节点（无下游去向）
    fireEvent.click(screen.getByTestId("mock-rf-click-draft-first-pending"))
    expect(onSelectStageFocus).toHaveBeenCalledWith("draft-first-pending")

    // 4) 点击不存在的节点 ID，覆盖 selectedNode === null 分支（隐藏检查器）
    fireEvent.click(screen.getByTestId("mock-rf-click-missing"))
    expect(screen.queryByTestId("workflow-dag-inspector")).not.toBeInTheDocument()
  })

  it("Film 模式：覆盖 ReactFlow 节点点击、列表节点点击、无 nodeId 诊断、空节点图与无 ResizeObserver 降级", () => {
    class MockResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", MockResizeObserver)

    // 1) 带无 nodeId 诊断告警的自定义影游图（startId 不存在会触发诊断告警）
    const emptyGraph: InteractiveStoryGraph = {
      version: 1,
      startId: "missing-start",
      nodes: [],
      edges: [],
    }
    const { rerender } = render(
      <WorkflowDagCanvas
        mode="film"
        draft={makeWorkflowDraft()}
        storyGraph={emptyGraph}
      />,
    )
    expect(screen.getByTestId("film-diagnostics-panel")).toBeInTheDocument()

    // 切回内置示例并点击 ReactFlow 节点与列表节点
    fireEvent.click(screen.getByTestId("film-toggle-sample"))
    const firstFilmBtn = screen.getByTestId("film-dag-node-list").querySelector("button")
    expect(firstFilmBtn).not.toBeNull()
    const nodeTestId = firstFilmBtn?.getAttribute("data-testid") ?? ""
    const nodeId = nodeTestId.replace(/^film-node-/, "")
    fireEvent.click(firstFilmBtn as HTMLButtonElement)
    fireEvent.click(screen.getByTestId(`mock-rf-click-${nodeId}`))

    // 2) 无 ResizeObserver 降级分支
    vi.stubGlobal("ResizeObserver", undefined)
    rerender(
      <WorkflowDagCanvas
        mode="film"
        draft={makeWorkflowDraft()}
        storyGraph={null}
      />,
    )
    expect(screen.queryByTestId("mock-react-flow")).not.toBeInTheDocument()
  })
})

describe("DraftHunkDiffPanel ratchet coverage", () => {
  const originalClipboard = navigator.clipboard

  afterEach(() => {
    cleanup()
    Object.defineProperty(navigator, "clipboard", {
      value: originalClipboard,
      configurable: true,
    })
  })

  it("支持单块拒绝后重新接受，以及无 clipboard 时安全忽略复制", () => {
    Object.defineProperty(navigator, "clipboard", {
      value: undefined,
      configurable: true,
    })

    render(
      <DraftHunkDiffPanel
        original={"第一段\n旧内容\n尾段"}
        modified={"第一段\n新内容\n尾段"}
        onSaveMergedDraft={vi.fn()}
      />,
    )

    const rejectBtn = document.querySelector<HTMLButtonElement>('[data-testid^="draft-hunk-reject-"]:not([data-testid="draft-hunk-reject-all"])')
    const acceptBtn = document.querySelector<HTMLButtonElement>('[data-testid^="draft-hunk-accept-"]:not([data-testid="draft-hunk-accept-all"])')
    expect(rejectBtn).not.toBeNull()
    expect(acceptBtn).not.toBeNull()

    fireEvent.click(rejectBtn as HTMLButtonElement)
    expect(rejectBtn).toHaveAttribute("aria-pressed", "true")
    expect(acceptBtn).toHaveAttribute("aria-pressed", "false")

    // 重新点击单块接受，覆盖 onChangeDecision(hunk.id, "accept")
    fireEvent.click(acceptBtn as HTMLButtonElement)
    expect(acceptBtn).toHaveAttribute("aria-pressed", "true")

    // 无 clipboard 时点击复制直接返回，不出现状态条
    fireEvent.click(screen.getByTestId("draft-hunk-copy-merged"))
    expect(screen.queryByTestId("draft-hunk-status")).not.toBeInTheDocument()
  })
})
