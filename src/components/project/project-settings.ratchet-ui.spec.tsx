// @vitest-environment jsdom
// MIT License - Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

import type { ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import "@testing-library/jest-dom/vitest"
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react"
import "@/i18n"
import { TASK_PROMPT_KEYS, useWikiStore, type NovelConfig } from "@/stores/wiki-store"
import { DEFAULT_NOVEL_CONFIG } from "@/lib/novel-config-defaults"
import type { SettingsDraft, DraftSetter } from "@/components/settings/settings-types"
import { WRITER_DEPTH_PROFILES } from "@/lib/novel/skills"
import type { CommunityInfo, GraphEdge, GraphNode } from "@/lib/wiki-graph"
import type { PageRankEntry, PageRankResult } from "@/lib/graph-algorithms"

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  isTauri: vi.fn(() => true),
  getCursorProxyStatus: vi.fn(),
  stopCursorProxy: vi.fn(),
  loadNovelConfig: vi.fn<(projectId?: string, projectPath?: string) => Promise<NovelConfig | null>>(),
  saveNovelConfig: vi.fn(async () => {}),
  loadAntiAiTelemetryConsent: vi.fn(async () => false),
  saveAntiAiTelemetryConsent: vi.fn(async () => {}),
  applyAntiAiTelemetryConsentOnProjectOpen: vi.fn(async () => {}),
  runKbShadowArmsIfConsented: vi.fn(async () => ({ written: 0, failed: 0, skipped: true })),
}))

vi.mock("@tauri-apps/api/core", () => ({
  invoke: mocks.invoke,
}))

vi.mock("@/lib/platform", () => ({
  isTauri: () => mocks.isTauri(),
}))

vi.mock("@/lib/cursor-cli-proxy", () => ({
  getCursorProxyStatus: () => mocks.getCursorProxyStatus(),
  stopCursorProxy: () => mocks.stopCursorProxy(),
}))

vi.mock("@/lib/project-store", () => ({
  loadNovelConfig: mocks.loadNovelConfig,
  saveNovelConfig: mocks.saveNovelConfig,
}))

vi.mock("@/lib/novel/de-ai", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/de-ai")>()
  return {
    ...actual,
    loadAntiAiTelemetryConsent: mocks.loadAntiAiTelemetryConsent,
    saveAntiAiTelemetryConsent: mocks.saveAntiAiTelemetryConsent,
    applyAntiAiTelemetryConsentOnProjectOpen: mocks.applyAntiAiTelemetryConsentOnProjectOpen,
  }
})

vi.mock("@/lib/novel/memory", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/memory")>()
  return {
    ...actual,
    runKbShadowArmsIfConsented: mocks.runKbShadowArmsIfConsented,
  }
})

vi.mock("@/components/settings/sections/novel-craft-preset-panel", () => ({
  useProjectAvailableWritingSkills: () => [],
  TaskSkillChipPicker: ({
    taskKey,
    onChange,
  }: {
    taskKey: string
    onChange: (nextNames: string[]) => void
  }) => (
    <button
      type="button"
      data-testid={`mock-skill-chip-${taskKey}`}
      onClick={() => onChange(["节奏强化"])}
    >
      chip-{taskKey}
    </button>
  ),
  NovelCraftPresetPanel: ({
    novelConfig,
    onPresetApplied,
    onRollbackApplied,
  }: {
    novelConfig: NovelConfig
    onPresetApplied: (next: NovelConfig) => void
    onRollbackApplied: () => Promise<void>
  }) => (
    <div>
      <button
        type="button"
        data-testid="mock-apply-preset"
        onClick={() => onPresetApplied({ ...novelConfig, chapterTargetChars: 4200 })}
      >
        apply-preset
      </button>
      <button
        type="button"
        data-testid="mock-rollback-preset"
        onClick={() => {
          void onRollbackApplied()
        }}
      >
        rollback-preset
      </button>
    </div>
  ),
}))

vi.mock("@/components/ui/tooltip", () => ({
  TooltipProvider: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  Tooltip: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  TooltipTrigger: (props: { render?: ReactNode; children?: ReactNode }) => (
    <span>{props.render ?? props.children}</span>
  ),
  TooltipContent: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}))

vi.mock("@/components/graph/graph-algo-panel", () => ({
  GraphAlgoPanel: () => <div data-testid="mock-graph-algo-panel" />,
}))

vi.mock("@/components/graph/node-inspector-drawer", () => ({
  NodeInspectorDrawer: ({
    node,
    communityInfo,
    pageRank,
  }: {
    node: GraphNode
    communityInfo: CommunityInfo | null
    pageRank: PageRankEntry | null
  }) => (
    <div data-testid="mock-node-inspector">
      {node.label}|{communityInfo?.id ?? "none"}|{pageRank?.normalizedScore ?? "none"}
    </div>
  ),
}))

vi.mock("@/components/graph/graph-connect-modal", () => ({
  GraphConnectModal: ({ onClose }: { onClose: () => void }) => (
    <div data-testid="mock-graph-connect-modal">
      <button type="button" data-testid="mock-close-connect-modal" onClick={onClose}>
        close
      </button>
    </div>
  ),
}))

import {
  WELCOME_WIZARD_DEPTH_PROFILE_KEY,
  WELCOME_WIZARD_STEP_KEY,
  WELCOME_WIZARD_TONE_KEY,
  WelcomeWizard,
  resetWelcomeWizardStorage,
} from "./welcome-wizard"
import { useCreateProjectOutOfBoxSelections } from "./create-project-depth-profile-picker"
import { NovelSection } from "@/components/settings/sections/novel-section"
import {
  ClaudeCliStatusPill,
  CodexCliStatusPill,
  CursorProxyStatusBadge,
} from "@/components/settings/sections/llm-provider-cli-pills"
import { GraphRightWorkbench } from "@/components/graph/graph-right-workbench"

function makeSettingsDraft(overrides: Partial<NovelConfig> = {}): SettingsDraft {
  return {
    llmConfig: { provider: "openai", apiKey: "k", model: "gpt-4o", baseUrl: "", maxContextSize: 32000 },
    embeddingConfig: { provider: "local", model: "", baseUrl: "", apiKey: "" },
    providerConfigs: {},
    defaultLlmModel: "",
    aiChatModel: "",
    novelMode: true,
    novelConfig: {
      ...DEFAULT_NOVEL_CONFIG,
      ...overrides,
    },
    revisionFeedbackWindowConfig: {
      lookbackChapterCount: 2,
      currentChapterIncludeShouldImprove: true,
      previousChapterCarryEnabled: true,
      lookbackIncludeMustFixOnly: false,
    },
    uiLanguage: "zh-CN",
    theme: "light",
    aiWorkflowMode: "standard",
  } as unknown as SettingsDraft
}

describe("WelcomeWizard ratchet coverage", () => {
  const originalSetNovelMode = useWikiStore.getState().setNovelMode

  beforeEach(() => {
    resetWelcomeWizardStorage()
    useWikiStore.setState({ novelMode: true, setNovelMode: originalSetNovelMode })
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    useWikiStore.setState({ novelMode: true, setNovelMode: originalSetNovelMode })
    resetWelcomeWizardStorage()
    vi.restoreAllMocks()
  })

  it("支持点击小说模式、深度档位、Step 1/2 标签页及预存合法偏好恢复", () => {
    const firstProfile = WRITER_DEPTH_PROFILES[0]
    const lastProfile = WRITER_DEPTH_PROFILES[WRITER_DEPTH_PROFILES.length - 1]
    localStorage.setItem(WELCOME_WIZARD_TONE_KEY, "scifi")
    localStorage.setItem(WELCOME_WIZARD_DEPTH_PROFILE_KEY, firstProfile.id)
    localStorage.setItem(WELCOME_WIZARD_STEP_KEY, "2")

    render(<WelcomeWizard onCreateProject={vi.fn()} onOpenProject={vi.fn()} />)

    // Step 3 -> 通过 tab-1 跳 Step 2，再通过 tab-0 跳 Step 1
    expect(screen.getByTestId("welcome-wizard-panel-step-3")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("welcome-wizard-tab-1"))
    expect(screen.getByTestId("welcome-wizard-panel-step-2")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("welcome-wizard-tab-0"))
    expect(screen.getByTestId("welcome-wizard-panel-step-1")).toBeInTheDocument()

    // 预存 tone 与 depthProfile 生效
    expect(screen.getByTestId("welcome-wizard-tone-scifi")).toHaveAttribute("aria-pressed", "true")
    expect(screen.getByTestId(`welcome-wizard-depth-${firstProfile.id}`)).toHaveAttribute("aria-pressed", "true")

    // 切换深度档位并持久化
    fireEvent.click(screen.getByTestId(`welcome-wizard-depth-${lastProfile.id}`))
    expect(localStorage.getItem(WELCOME_WIZARD_DEPTH_PROFILE_KEY)).toBe(lastProfile.id)

    // 切换 wiki 模式后再切回 novel 模式
    fireEvent.click(screen.getByTestId("welcome-wizard-mode-wiki"))
    expect(useWikiStore.getState().novelMode).toBe(false)
    fireEvent.click(screen.getByTestId("welcome-wizard-mode-novel"))
    expect(useWikiStore.getState().novelMode).toBe(true)
  })

  it("localStorage 不可用且 store 缺少 setNovelMode 时降级为本地状态并安全完成全部操作", () => {
    vi.stubGlobal("localStorage", undefined)
    useWikiStore.setState({
      novelMode: true,
      setNovelMode: undefined as unknown as typeof originalSetNovelMode,
    })

    // resetWelcomeWizardStorage 在无 localStorage 下安全返回
    expect(() => resetWelcomeWizardStorage()).not.toThrow()

    const onToneChange = vi.fn()
    render(
      <WelcomeWizard
        onCreateProject={vi.fn()}
        onOpenProject={vi.fn()}
        onToneChange={onToneChange}
      />,
    )

    const targetProfile = WRITER_DEPTH_PROFILES[0]
    fireEvent.click(screen.getByTestId(`welcome-wizard-depth-${targetProfile.id}`))
    fireEvent.click(screen.getByTestId("welcome-wizard-tone-realistic"))
    expect(onToneChange).toHaveBeenCalledWith("realistic")

    // 本地模式切换
    fireEvent.click(screen.getByTestId("welcome-wizard-mode-wiki"))
    expect(screen.queryByTestId(`welcome-wizard-depth-${targetProfile.id}`)).not.toBeInTheDocument()
    fireEvent.click(screen.getByTestId("welcome-wizard-mode-novel"))
    expect(screen.getByTestId(`welcome-wizard-depth-${targetProfile.id}`)).toBeInTheDocument()

    // 无 localStorage 时切换步骤、完成隐藏、重新展开
    fireEvent.click(screen.getByTestId("welcome-wizard-next"))
    expect(screen.getByTestId("welcome-wizard-panel-step-2")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("welcome-wizard-next"))
    expect(screen.getByTestId("welcome-wizard-panel-step-3")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("welcome-wizard-finish"))
    expect(screen.getByTestId("welcome-wizard-expand")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("welcome-wizard-expand"))
    expect(screen.getByTestId("welcome-wizard")).toBeInTheDocument()
  })
})

describe("useCreateProjectOutOfBoxSelections ratchet coverage", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem(WELCOME_WIZARD_DEPTH_PROFILE_KEY)
    }
  })

  it("读取有效/无效 localStorage 深度档位与无 localStorage 降级", () => {
    const target = WRITER_DEPTH_PROFILES[WRITER_DEPTH_PROFILES.length - 1]
    localStorage.setItem(WELCOME_WIZARD_DEPTH_PROFILE_KEY, target.id)
    const { result: validResult, unmount: unmountValid } = renderHook(() =>
      useCreateProjectOutOfBoxSelections(true, true, "fantasy"),
    )
    expect(validResult.current.selectedDepthProfileId).toBe(target.id)
    unmountValid()

    localStorage.setItem(WELCOME_WIZARD_DEPTH_PROFILE_KEY, "not-a-valid-profile")
    const { result: invalidResult, unmount: unmountInvalid } = renderHook(() =>
      useCreateProjectOutOfBoxSelections(true, true, "fantasy"),
    )
    expect(invalidResult.current.selectedDepthProfileId).toBe(
      invalidResult.current.recommendedDepthProfileId,
    )
    unmountInvalid()

    vi.stubGlobal("localStorage", undefined)
    const { result: noStorageResult } = renderHook(() =>
      useCreateProjectOutOfBoxSelections(true, true, "mystery"),
    )
    expect(noStorageResult.current.selectedDepthProfileId).toBe(
      noStorageResult.current.recommendedDepthProfileId,
    )
  })
})

describe("NovelSection ratchet coverage", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useWikiStore.setState({
      project: { id: "p1", name: "测试书", path: "/book" },
      defaultLlmModel: undefined as unknown as string,
      novelConfig: { ...DEFAULT_NOVEL_CONFIG },
    })
  })

  afterEach(() => {
    cleanup()
  })

  it("覆盖技能芯片回写、流派预设应用与回滚重载（含命中与空返回值）", async () => {
    const setDraft = vi.fn() as unknown as DraftSetter
    const draft = makeSettingsDraft()

    render(<NovelSection draft={draft} setDraft={setDraft} />)

    // 展开渐进披露折叠分组，使流派预设与任务技能芯片进入 DOM
    for (const toggle of document.querySelectorAll<HTMLButtonElement>('[data-settings-disclosure="true"]')) {
      if (toggle.getAttribute("aria-expanded") !== "true") {
        fireEvent.click(toggle)
      }
    }

    // 1) TaskSkillChipPicker onChange 回调
    const firstTaskKey = TASK_PROMPT_KEYS[0]
    fireEvent.click(screen.getByTestId(`mock-skill-chip-${firstTaskKey}`))
    await waitFor(() => {
      expect(setDraft).toHaveBeenCalledWith(
        "novelConfig",
        expect.objectContaining({
          taskSkillNames: expect.objectContaining({ [firstTaskKey]: ["节奏强化"] }),
        }),
      )
    })

    // 2) onPresetApplied 回调
    fireEvent.click(screen.getByTestId("mock-apply-preset"))
    expect(setDraft).toHaveBeenCalledWith(
      "novelConfig",
      expect.objectContaining({ chapterTargetChars: 4200 }),
    )
    expect(useWikiStore.getState().novelConfig.chapterTargetChars).toBe(4200)

    // 3) onRollbackApplied 返回非空配置
    mocks.loadNovelConfig.mockResolvedValueOnce({
      ...DEFAULT_NOVEL_CONFIG,
      chapterTargetChars: 3333,
    })
    fireEvent.click(screen.getByTestId("mock-rollback-preset"))
    await waitFor(() => {
      expect(useWikiStore.getState().novelConfig.chapterTargetChars).toBe(3333)
    })

    // 4) onRollbackApplied 返回 null（不覆写）
    mocks.loadNovelConfig.mockResolvedValueOnce(null)
    fireEvent.click(screen.getByTestId("mock-rollback-preset"))
    await waitFor(() => {
      expect(mocks.loadNovelConfig).toHaveBeenCalledTimes(2)
    })
    expect(useWikiStore.getState().novelConfig.chapterTargetChars).toBe(3333)
  })
})

describe("LLM CLI pills invalid payload ratchet coverage", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.isTauri.mockReturnValue(true)
  })

  afterEach(() => {
    cleanup()
  })

  it("Claude / Codex / CursorProxy 收到非法返回值时降级为 invalidResponse", async () => {
    mocks.invoke.mockResolvedValue(null)
    mocks.getCursorProxyStatus.mockResolvedValue({ bad: true })

    render(
      <div>
        <ClaudeCliStatusPill />
        <CodexCliStatusPill />
        <CursorProxyStatusBadge />
      </div>,
    )

    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith("claude_cli_detect")
      expect(mocks.invoke).toHaveBeenCalledWith("codex_cli_detect")
      expect(mocks.getCursorProxyStatus).toHaveBeenCalled()
    })

    // 非法负载均应进入 err 展示
    await waitFor(() => {
      expect(screen.getAllByText(/返回|invalid|格式/i).length).toBeGreaterThanOrEqual(1)
    })
  })
})

describe("GraphRightWorkbench ratchet coverage", () => {
  const NODES: GraphNode[] = [
    { id: "a", label: "陈砚", path: "/book/wiki/a.md", type: "character", community: 0, linkCount: 4 },
    { id: "b", label: "苏晚", path: "/book/wiki/b.md", type: "unknownType", community: 0, linkCount: 3 },
    { id: "c", label: "玄铁剑", path: "/book/wiki/c.md", type: "item", community: 1, linkCount: 2 },
  ]
  const EDGES: GraphEdge[] = [
    { source: "a", target: "c", relation: "OWNS", weight: 1 },
    { source: "b", target: "c", relation: "SEEKS", weight: 1 },
    { source: "a", target: "ghost", relation: "LINKS", weight: 1 },
    { source: "b", target: "ghost", relation: "LINKS", weight: 1 },
  ]
  const COMMUNITIES: CommunityInfo[] = [
    { id: 0, nodeCount: 2, cohesion: 0.85, topNodes: ["陈砚", "苏晚"] },
  ]

  function baseProps() {
    return {
      open: true,
      activeTab: "inspection" as const,
      projectPath: "/book",
      inspectorNode: null as GraphNode | null,
      selectedNodeIds: [] as string[],
      nodes: NODES,
      edges: EDGES,
      communities: COMMUNITIES,
      nodeTypeLabels: { character: "角色" } as Record<string, string>,
      visibleNodeIds: new Set(["a", "b", "c"]),
      pageRankResult: null as PageRankResult | null,
      louvainResolution: 1,
      hasCustomClustering: false,
      showBubbles: false,
      colorByCommunity: false,
      activeCommunityId: null,
      scaleByPageRank: false,
      pathStartId: "",
      pathEndId: "",
      shortestPath: null,
      surprisingConns: [],
      knowledgeGaps: [],
      connectModalOpen: false,
      onChangeTab: vi.fn(),
      onSelectNode: vi.fn(),
      onOpenWiki: vi.fn(),
      onCloseInspector: vi.fn(),
      onExpandNeighbors: vi.fn(),
      onOpenConnectModal: vi.fn(),
      onCloseConnectModal: vi.fn(),
      onConnectedRelation: vi.fn(),
      onFindPathFromNode: vi.fn(),
      onFindPathBetweenSelected: vi.fn(),
      onClearMultiSelect: vi.fn(),
      onSelectCommunityCluster: vi.fn(),
      onChangeResolution: vi.fn(),
      onComputeClustering: vi.fn(),
      onClearClustering: vi.fn(),
      onToggleShowBubbles: vi.fn(),
      onToggleColorByCommunity: vi.fn(),
      onComputePageRank: vi.fn(),
      onClearPageRank: vi.fn(),
      onToggleScaleByPageRank: vi.fn(),
      onChangePathStart: vi.fn(),
      onChangePathEnd: vi.fn(),
      onComputeShortestPath: vi.fn(),
      onClearShortestPath: vi.fn(),
      onHighlightNodeIds: vi.fn(),
      onHideNode: vi.fn(),
    }
  }

  afterEach(() => {
    cleanup()
  })

  it("覆盖空选态切到算法页、单选态（含 PageRank/社区/连线弹窗）以及多选态共同邻居交互", () => {
    const p1 = baseProps()
    const { rerender } = render(<GraphRightWorkbench {...p1} />)

    // 1) 空选态点击切换到算法页
    const emptyGuide = screen.getByTestId("graph-inspection-empty")
    const algoBtn = emptyGuide.querySelector("button")
    expect(algoBtn).not.toBeNull()
    fireEvent.click(algoBtn as HTMLButtonElement)
    expect(p1.onChangeTab).toHaveBeenCalledWith("algo")

    // 2) 单选态：命中 PageRank + 社区 + 打开 connectModalOpen
    const entryA: PageRankEntry = {
      nodeId: "a",
      rawScore: 0.72,
      normalizedScore: 1,
      percent: 100,
      isHighImpact: true,
    }
    const pageRankHit: PageRankResult = {
      entries: new Map([["a", entryA]]),
      ranked: [entryA],
    }
    rerender(
      <GraphRightWorkbench
        {...p1}
        inspectorNode={NODES[0]}
        pageRankResult={pageRankHit}
        connectModalOpen
      />,
    )
    expect(screen.getByTestId("mock-node-inspector").textContent).toBe("陈砚|0|1")
    expect(screen.getByTestId("mock-graph-connect-modal")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("mock-close-connect-modal"))
    expect(p1.onCloseConnectModal).toHaveBeenCalledTimes(1)

    // 3) 单选态：PageRank 未命中 + 社区未命中
    rerender(
      <GraphRightWorkbench
        {...p1}
        inspectorNode={NODES[2]}
        pageRankResult={pageRankHit}
        connectModalOpen={false}
      />,
    )
    expect(screen.getByTestId("mock-node-inspector").textContent).toBe("玄铁剑|none|none")

    // 4) 多选态：有共同邻居（包含节点表内 c 和表外 ghost）
    rerender(
      <GraphRightWorkbench
        {...p1}
        inspectorNode={null}
        selectedNodeIds={["a", "b"]}
      />,
    )
    expect(screen.getByTestId("graph-multiselect-inspector")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("graph-multiselect-shortest-path-btn"))
    expect(p1.onFindPathBetweenSelected).toHaveBeenCalledWith("a", "b")

    // 点击已选节点项与共同邻居芯片（含 ghost fallback）
    fireEvent.click(screen.getByText("苏晚"))
    expect(p1.onSelectNode).toHaveBeenCalledWith("b")
    fireEvent.click(screen.getByText("玄铁剑"))
    expect(p1.onSelectNode).toHaveBeenCalledWith("c")
    fireEvent.click(screen.getByText("ghost"))
    expect(p1.onSelectNode).toHaveBeenCalledWith("ghost")

    // 5) 多选态：无共同邻居 + 仅 1 个有效节点（覆盖 selectedNodes.length < 2 分支）
    rerender(
      <GraphRightWorkbench
        {...p1}
        inspectorNode={null}
        selectedNodeIds={["a", "missing-id"]}
        edges={[]}
      />,
    )
    expect(screen.queryByTestId("graph-multiselect-shortest-path-btn")).not.toBeInTheDocument()

    // 清除多选
    const clearBtn = screen.getByTestId("graph-multiselect-inspector").querySelector("button")
    expect(clearBtn).not.toBeNull()
    fireEvent.click(clearBtn as HTMLButtonElement)
    expect(p1.onClearMultiSelect).toHaveBeenCalledTimes(1)

    // act 占位以避免多余未收敛状态
    act(() => {})
  })
})
