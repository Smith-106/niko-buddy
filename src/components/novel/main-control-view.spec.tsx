/**
 * main-control-view.spec — 主控 Agent 面板（jsdom）。
 * 覆盖：空目标不触发运行 / 运行后轨迹与草稿渲染 / 错误提示 / 跳热力图入口 /
 * Draft-first 提示可见。
 */
// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"

const runMainControlAgent = vi.fn()
const resolveWikiPath = vi.fn(async () => "/proj/wiki")
// R03=a：深章入口的两步路径（resolveDeepChapterRunner → runDeepChapterGeneration）全程 mock，
// 不碰真实 LLM / 文件系统。默认：resolve 返回同一个 runner（与生产的两步形态一致）。
const runDeepChapterGeneration = vi.fn()
const resolveDeepChapterRunner = vi.fn(async () => runDeepChapterGeneration)
const setActiveView = vi.fn()
const listChapterDrafts = vi.fn(async (): Promise<unknown[]> => [])
const adoptMainControlDraft = vi.fn()
const rerunMainControlGates = vi.fn()
const writeDraft = vi.fn(async () => ({ id: "draft_auto_default" }))
const invalidateChapterCache = vi.fn()
const bumpDataVersion = vi.fn()
const setActiveSettingsCategory = vi.fn()

const listDirectory = vi.fn(async (_path: string): Promise<unknown[]> => [])

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return { ...actual, fileExists: vi.fn(async () => true), listDirectory }
})

const saveTraceSnapshot = vi.fn(async (_projectPath: string, _snapshot: unknown) => true)
// TASK-014：回放读回端（磁盘快照 → 面板）。默认「没有快照」，与旧行为（真实实现读不到文件返回 null）一致。
const loadTraceSnapshot = vi.fn(async (_projectPath: string): Promise<unknown | null> => null)
// W5 增补：计划读盘入口可控替身。默认行为 = 真实实现（vi.importActual 绕开 mock），
// 旧用例零感知；新用例用 mockRejectedValueOnce / mockResolvedValueOnce 注入读失败与读成功。
const loadConfirmedPlanRecordMock = vi.fn(
  async (projectPath: string, chapterNumber: number) => {
    const actual = await vi.importActual<typeof import("@/lib/novel/control-plane")>("@/lib/novel/control-plane")
    return actual.loadConfirmedPlanRecord(projectPath, chapterNumber)
  },
)
const persistNovelConfigPatchMock = vi.fn(
  async (input: Parameters<typeof import("@/lib/novel/control-plane").persistNovelConfigPatch>[0]) => {
    const actual = await vi.importActual<typeof import("@/lib/novel/control-plane")>("@/lib/novel/control-plane")
    return actual.persistNovelConfigPatch(input)
  },
)

vi.mock("@/lib/novel/chapter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/chapter")>()
  return {
    ...actual,
    listChapterDrafts,
    writeDraft,
    invalidateChapterCache,
    beginDraftConfirmation: vi.fn(async () => ({})),
    cancelDraftConfirmation: vi.fn(async () => undefined),
  }
})
vi.mock("@/lib/novel/control-plane", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/control-plane")>()
  return {
    ...actual,
    runMainControlAgent,
    resolveWikiPath,
    resolveDeepChapterRunner,
    adoptMainControlDraft,
    rerunMainControlGates,
    saveTraceSnapshot,
    loadTraceSnapshot,
    loadConfirmedPlanRecord: loadConfirmedPlanRecordMock,
    persistNovelConfigPatch: persistNovelConfigPatchMock,
  }
})

// 真实设置块由 main-control-settings-block.spec.tsx 覆盖（避免 ChatModelSelector 读 providerConfigs 在 jsdom 抛错）。
vi.mock("./main-control-settings-block", () => ({
  MainControlSettingsBlock: () => <div data-testid="main-control-settings" />,
}))

// 真实弹窗由各自 spec 与 main-control-autonomy-bar.spec.tsx 覆盖。
vi.mock("./campaign-dashboard-dialog", () => ({
  CampaignDashboardDialog: ({ open }: { open: boolean }) => (
    <div data-testid="main-control-campaign-dialog" data-open={String(open)} />
  ),
}))

vi.mock("./autonomous-incubator-dialog", () => ({
  AutonomousIncubatorDialog: ({ open }: { open: boolean }) => (
    <div data-testid="main-control-incubator-dialog" data-open={String(open)} />
  ),
}))

const wikiState = vi.hoisted(() => ({
  project: { id: "p1", path: "/proj" } as { id: string; path: string } | null,
  selectedFile: null as string | null,
  fileTree: [] as Array<{ name: string; path: string; is_dir: boolean; children?: unknown[] }>,
  llmConfig: { provider: "openai", model: "gpt-test", apiKey: "k", baseUrl: "" } as Record<string, unknown>,
  aiWorkflowMode: "standard",
  novelConfig: {
    stageJournalEnabled: true as boolean | undefined,
    journalTtlMs: 3_600_000,
    chapterTargetChars: 3000,
    preWriteGateMode: "warn" as "warn" | "block" | undefined,
    reviewModel: "",
    sceneBreakdownEnabled: false,
    literaryPolishAfterGate: false,
    autoIngestOnSave: false,
    enableProjectLifecycleTools: false as boolean | undefined,
    enableAntigravitySubagentTool: false as boolean | undefined,
    enableUserMcpTools: false as boolean | undefined,
  } as Record<string, unknown>,
  dataVersion: 1,
  offlineMode: false,
  setNovelConfig: undefined as ((patch: Record<string, unknown>) => void) | undefined,
  setSelectedFile: vi.fn((p: string | null) => {
    wikiState.selectedFile = p
  }),
  setFileTree: vi.fn((tree: Array<{ name: string; path: string; is_dir: boolean; children?: unknown[] }>) => {
    wikiState.fileTree = tree
  }),
}))

vi.mock("@/stores/wiki-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/wiki-store")>()
  const state = {
    get project() {
      return wikiState.project
    },
    get selectedFile() {
      return wikiState.selectedFile
    },
    get llmConfig() {
      return wikiState.llmConfig
    },
    get aiWorkflowMode() {
      return wikiState.aiWorkflowMode
    },
    get novelConfig() {
      return wikiState.novelConfig
    },
    get novelMode() {
      return true
    },
    get offlineMode() {
      return wikiState.offlineMode
    },
    get dataVersion() {
      return wikiState.dataVersion
    },
    get fileTree() {
      return wikiState.fileTree
    },
    get setNovelConfig() {
      return wikiState.setNovelConfig
    },
    setSelectedFile: wikiState.setSelectedFile,
    setFileTree: wikiState.setFileTree,
    setActiveView,
    setActiveSettingsCategory,
    bumpDataVersion,
  }
  const useWikiStore = Object.assign(
    <T,>(selector: (s: typeof state) => T) => selector(state),
    { getState: () => state },
  )
  return { ...actual, useWikiStore }
})

const { MainControlView } = await import("./main-control-view")
const { useMainControlRuntimeStore } = await import("@/stores/main-control-runtime-store")

afterEach(() => {
  cleanup()
  useMainControlRuntimeStore.getState().reset()
  wikiState.project = { id: "p1", path: "/proj" }
  wikiState.selectedFile = null
  wikiState.fileTree = []
  wikiState.offlineMode = false
  wikiState.setNovelConfig = undefined
  wikiState.novelConfig = {
    stageJournalEnabled: true,
    journalTtlMs: 3_600_000,
    chapterTargetChars: 3000,
    preWriteGateMode: "warn",
    reviewModel: "",
    sceneBreakdownEnabled: false,
    literaryPolishAfterGate: false,
    autoIngestOnSave: false,
    enableProjectLifecycleTools: false,
    enableAntigravitySubagentTool: false,
    enableUserMcpTools: false,
  }
  wikiState.setSelectedFile.mockClear()
  persistNovelConfigPatchMock.mockReset()
  persistNovelConfigPatchMock.mockImplementation(async (input) => {
    const actual = await vi.importActual<typeof import("@/lib/novel/control-plane")>("@/lib/novel/control-plane")
    return actual.persistNovelConfigPatch(input)
  })
  wikiState.setFileTree.mockClear()
  listDirectory.mockReset()
  listDirectory.mockResolvedValue([])
  runMainControlAgent.mockReset()
  resolveDeepChapterRunner.mockReset()
  resolveDeepChapterRunner.mockResolvedValue(runDeepChapterGeneration)
  runDeepChapterGeneration.mockReset()
  setActiveView.mockReset()
  setActiveSettingsCategory.mockReset()
  bumpDataVersion.mockReset()
  listChapterDrafts.mockReset()
  listChapterDrafts.mockResolvedValue([])
  adoptMainControlDraft.mockReset()
  rerunMainControlGates.mockReset()
  writeDraft.mockReset()
  writeDraft.mockResolvedValue({ id: "draft_auto_default" })
  invalidateChapterCache.mockReset()
  saveTraceSnapshot.mockReset()
  saveTraceSnapshot.mockResolvedValue(true)
  loadTraceSnapshot.mockReset()
  loadTraceSnapshot.mockResolvedValue(null)
})

describe("MainControlView 管线动态挂载", () => {
  it("跑流程 Tab 内含可折叠管线动态区块（默认展开实况拓扑）", () => {
    render(<MainControlView />)
    expect(screen.getByTestId("main-control-tab-run").getAttribute("aria-selected")).toBe("true")
    const block = screen.getByTestId("main-control-motion")
    expect(block).toBeTruthy()
    const toggle = screen.getByTestId("main-control-motion-toggle")
    expect(toggle.getAttribute("aria-expanded")).toBe("true")
    // 默认展开：直接装载实况视图；收起后卸载。
    expect(screen.getByTestId("pipeline-motion-view")).toBeTruthy()
    fireEvent.click(toggle)
    expect(toggle.getAttribute("aria-expanded")).toBe("false")
    expect(screen.queryByTestId("pipeline-motion-view")).toBeNull()
  })
})

describe("MainControlView", () => {
  it("跑流程 Tab 挂载运行设置块，且 aiWorkflowMode 取自 store（R-02）", async () => {
    runMainControlAgent.mockResolvedValue({
      ok: true,
      finalText: "完成",
      roundsUsed: 1,
      steps: [],
      drafts: [],
    })
    render(<MainControlView />)
    expect(screen.getByTestId("main-control-settings")).toBeTruthy()
    fireEvent.change(screen.getByTestId("main-control-goal"), { target: { value: "任意目标" } })
    fireEvent.click(screen.getByTestId("main-control-run"))
    await waitFor(() => expect(runMainControlAgent).toHaveBeenCalled())
    expect(runMainControlAgent).toHaveBeenCalledWith(
      expect.objectContaining({ aiWorkflowMode: "standard" }),
    )
  })

  it("运行时装配 stageJournal 并透传（G3）", async () => {
    runMainControlAgent.mockResolvedValue({
      ok: true,
      finalText: "完成",
      roundsUsed: 1,
      steps: [],
      drafts: [],
    })
    render(<MainControlView />)
    fireEvent.change(screen.getByTestId("main-control-goal"), { target: { value: "任意目标" } })
    fireEvent.click(screen.getByTestId("main-control-run"))
    await waitFor(() =>
      expect(runMainControlAgent).toHaveBeenCalledWith(
        expect.objectContaining({ stageJournal: expect.anything() }),
      ),
    )
  })

  it("阶段日志关闭时显示诚实说明而非空面板（G3）", () => {
    wikiState.novelConfig = { ...wikiState.novelConfig, stageJournalEnabled: false }
    try {
      render(<MainControlView />)
      expect(screen.getByTestId("main-control-stage-journal-off")).toBeTruthy()
    } finally {
      wikiState.novelConfig = { ...wikiState.novelConfig, stageJournalEnabled: true }
    }
  })

  it("渲染目标输入与空态轨迹（默认跑流程 Tab）", () => {
    render(<MainControlView />)
    expect(screen.getByTestId("main-control-view")).toBeTruthy()
    expect(screen.getByTestId("main-control-tabs")).toBeTruthy()
    expect(screen.getByTestId("main-control-tab-run").getAttribute("aria-selected")).toBe("true")
    expect(screen.getByTestId("main-control-goal")).toBeTruthy()
    expect(screen.getByTestId("main-control-steps").textContent).toContain("还没有工具调用")
    // 草稿在收草稿 Tab，不在默认 Tab 堆叠
    expect(screen.queryByTestId("main-control-drafts")).toBeNull()
    fireEvent.click(screen.getByTestId("main-control-tab-drafts"))
    expect(screen.getByTestId("main-control-drafts").textContent).toContain("Draft-first")
    expect(screen.queryByTestId("main-control-steps")).toBeNull()
  })

  it("空目标点击运行不会调用 Agent", () => {
    render(<MainControlView />)
    fireEvent.click(screen.getByTestId("main-control-run"))
    expect(runMainControlAgent).not.toHaveBeenCalled()
  })

  it("运行后渲染轨迹、草稿与终稿", async () => {
    runMainControlAgent.mockResolvedValue({
      ok: true,
      finalText: "已读完上下文并产出草稿。",
      roundsUsed: 3,
      steps: [
        { callId: "c1", name: "read_chapter", params: { name: "第12章" }, status: "done", result: "正文", at: 1 },
      ],
      drafts: [{ id: "draft_1_abc", chapterName: "第12章 旧梦", words: 1800 }],
    })
    render(<MainControlView />)
    fireEvent.change(screen.getByTestId("main-control-goal"), { target: { value: "给第12章写开头" } })
    fireEvent.click(screen.getByTestId("main-control-run"))
    await waitFor(() => expect(screen.getByTestId("main-control-step-read_chapter")).toBeTruthy())
    expect(screen.getByTestId("main-control-final").textContent).toContain("已读完上下文并产出草稿")
    // 草稿在收草稿 Tab
    fireEvent.click(screen.getByTestId("main-control-tab-drafts"))
    expect(screen.getByTestId("main-control-drafts").textContent).toContain("第12章 旧梦")
    expect(screen.getByTestId("main-control-drafts").textContent).toContain("1800")
    expect(runMainControlAgent).toHaveBeenCalledWith(
      expect.objectContaining({ projectPath: "/proj", wikiPath: "/proj/wiki", goal: "给第12章写开头" }),
    )
  })

  it("跑流程 Tab 渲染阶段观测块：有 activities 时按类别展示", async () => {
    runMainControlAgent.mockResolvedValue({
      ok: true,
      finalText: "完成",
      roundsUsed: 1,
      steps: [],
      drafts: [],
      activities: [
        { id: "a1", stageId: "s1", kind: "stage_output", title: "阶段产出", content: "正文片段", timestamp: 1 },
      ],
    })
    render(<MainControlView />)
    fireEvent.change(screen.getByTestId("main-control-goal"), { target: { value: "任意目标" } })
    fireEvent.click(screen.getByTestId("main-control-run"))
    await waitFor(() => expect(screen.getByTestId("main-control-activity-stage_output")).toBeTruthy())
    const block = screen.getByTestId("main-control-activities")
    expect(block.textContent).toContain("阶段观测")
    expect(block.textContent).toContain("正文片段")
  })

  it("跑流程 Tab 无 activities 时显示「没有阶段事件」而不伪造", () => {
    render(<MainControlView />)
    const block = screen.getByTestId("main-control-activities")
    expect(block.textContent).toContain("本次运行没有阶段事件")
  })

  it("Agent 返回错误时显示错误提示", async () => {
    runMainControlAgent.mockResolvedValue({
      ok: false,
      finalText: "",
      roundsUsed: 0,
      steps: [],
      drafts: [],
      error: "模型不支持工具调用",
    })
    render(<MainControlView />)
    fireEvent.change(screen.getByTestId("main-control-goal"), { target: { value: "任意目标" } })
    fireEvent.click(screen.getByTestId("main-control-run"))
    await waitFor(() => expect(screen.getByTestId("main-control-error")).toBeTruthy())
    expect(screen.getByTestId("main-control-error").textContent).toContain("模型不支持工具调用")
  })

  it("可以跳转到热力图", () => {
    render(<MainControlView />)
    fireEvent.click(screen.getByTestId("main-control-heatmap"))
    expect(setActiveView).toHaveBeenCalledWith("moduleHeatmap")
  })

  it("亲手中止后显示已取消态而不是红字失败（生产契约：resolve + error）", async () => {
    // 生产路径不抛：runner abort 时 onError("操作已取消") 后 resolve，error 经返回值回来。
    runMainControlAgent.mockImplementation(
      ({ signal }: { signal?: AbortSignal }) =>
        new Promise((resolve) => {
          signal?.addEventListener("abort", () =>
            resolve({
              ok: false,
              finalText: "",
              roundsUsed: 0,
              steps: [],
              drafts: [],
              error: "操作已取消",
            }),
          )
        }),
    )
    render(<MainControlView />)
    fireEvent.change(screen.getByTestId("main-control-goal"), { target: { value: "任意目标" } })
    fireEvent.click(screen.getByTestId("main-control-run"))
    await waitFor(() => expect(screen.getByTestId("main-control-stop")).toBeTruthy())
    fireEvent.click(screen.getByTestId("main-control-stop"))
    await waitFor(() => expect(screen.getByTestId("main-control-cancelled")).toBeTruthy())
    expect(screen.queryByTestId("main-control-error")).toBeNull()
  })

  it("某一步 90 秒无返回提示可能卡住", async () => {
    runMainControlAgent.mockImplementation(
      ({ onStep }: { onStep: (s: unknown) => void }) => {
        onStep({
          callId: "c1",
          name: "slow_tool",
          params: {},
          status: "running",
          at: Date.now() - 200_000,
        })
        return new Promise(() => {})
      },
    )
    render(<MainControlView />)
    fireEvent.change(screen.getByTestId("main-control-goal"), { target: { value: "任意目标" } })
    fireEvent.click(screen.getByTestId("main-control-run"))
    await waitFor(() => expect(screen.getByTestId("main-control-stuck")).toBeTruthy())
    expect(screen.getByTestId("main-control-stuck").textContent).toContain("slow_tool")
  })
})

describe("MainControlView 运行轨迹与证据", () => {
  it("每步显示输入摘要，展开后可见原始证据", async () => {
    runMainControlAgent.mockResolvedValue({
      ok: true,
      finalText: "完成",
      roundsUsed: 2,
      steps: [
        {
          callId: "c1",
          name: "read_chapter",
          params: { name: "第12章" },
          status: "done",
          result: "第12章正文全文……",
          at: 1000,
          finishedAt: 1420,
        },
      ],
      drafts: [],
    })
    render(<MainControlView />)
    fireEvent.change(screen.getByTestId("main-control-goal"), { target: { value: "读第12章" } })
    fireEvent.click(screen.getByTestId("main-control-run"))
    await waitFor(() => expect(screen.getByTestId("main-control-trace-entry-read_chapter")).toBeTruthy())
    expect(screen.getByTestId("main-control-trace-input-read_chapter").textContent).toContain("第12章")
    expect(screen.getByTestId("main-control-trace").textContent).toContain("420")
    expect(screen.queryByTestId("main-control-trace-raw-read_chapter")).toBeNull()
    fireEvent.click(screen.getByTestId("main-control-trace-toggle-read_chapter"))
    expect(screen.getByTestId("main-control-trace-raw-read_chapter").textContent).toContain("第12章正文全文")
  })

  it("失败步骤显示失败原因", async () => {
    runMainControlAgent.mockResolvedValue({
      ok: false,
      finalText: "",
      roundsUsed: 1,
      steps: [
        { callId: "c9", name: "write_chapter", params: {}, status: "error", error: "磁盘只读", at: 5 },
      ],
      drafts: [],
      error: "磁盘只读",
    })
    render(<MainControlView />)
    fireEvent.change(screen.getByTestId("main-control-goal"), { target: { value: "写第2章" } })
    fireEvent.click(screen.getByTestId("main-control-run"))
    await waitFor(() => expect(screen.getByTestId("main-control-trace-entry-write_chapter")).toBeTruthy())
    expect(screen.getByTestId("main-control-trace-entry-write_chapter").textContent).toContain("磁盘只读")
  })
})

vi.mock("./live-execution-view", () => ({
  LiveExecutionView: ({ projectPath }: { projectPath: string }) => <div data-testid="live-execution-stub">{projectPath}</div>,
}))

describe("批次三·12：AI 实况并入主控", () => {
  it("第四个页签「AI 实况」挂载实况视图，传项目磁盘路径", () => {
    render(<MainControlView />)
    expect(screen.queryByTestId("main-control-live")).toBeNull()
    fireEvent.click(screen.getByTestId("main-control-tab-live"))
    expect(screen.getByTestId("main-control-tab-live").getAttribute("aria-selected")).toBe("true")
    expect(screen.getByTestId("live-execution-stub").textContent).toBeTruthy()
    expect(screen.queryByTestId("main-control-goal")).toBeNull()
  })
})

describe("主控面板挂载：章节目录 + 伏笔看板（grok 计划审查要求：新断言，不复用旧 spec）", () => {
  it("两个区块都挂载在 main-control-view 内，且无项目时不静默消失", async () => {
    render(<MainControlView />)
    expect(screen.getByTestId("main-control-view")).toBeTruthy()
    // 本章上下文 Tab：目录 + 伏笔并列收纳，不再与跑流程堆叠
    fireEvent.click(screen.getByTestId("main-control-tab-context"))
    expect(screen.getByTestId("main-control-chapter-directory")).toBeTruthy()
    expect(screen.getByTestId("main-control-foreshadowing")).toBeTruthy()
    // 有项目：走有项目分支
    expect(screen.getByTestId("chapter-directory")).toBeTruthy()
    expect(screen.getByTestId("foreshadowing-panel")).toBeTruthy()
    expect(screen.queryByTestId("chapter-directory-no-project")).toBeNull()
    expect(screen.queryByTestId("foreshadowing-panel-no-project")).toBeNull()
  })
})

describe("无项目不得静默消失（可失败断言：把无项目分支改回 return null 必红）", () => {
  it("project=null 时两个面板都渲染显式空态", async () => {
    wikiState.project = null
    render(<MainControlView />)
    fireEvent.click(screen.getByTestId("main-control-tab-context"))
    await waitFor(() => expect(screen.getByTestId("chapter-directory-no-project")).toBeTruthy())
    expect(screen.getByTestId("foreshadowing-panel-no-project")).toBeTruthy()
    // 章节目录根节点仍在，但不得出现「有项目」才有的汇总/表格
    expect(screen.queryByTestId("chapter-directory-total")).toBeNull()
    // 伏笔面板必须换到无项目分支：有项目分支的根节点不得存在（改回 return null → 本断言变红）
    expect(screen.queryByTestId("foreshadowing-panel")).toBeNull()
    wikiState.project = { id: "p1", path: "/proj" }
  })
})

describe("主控页内分层与运行反馈", () => {
  it("三 Tab 互斥：同一时间只渲染当前 Tab 区块", () => {
    render(<MainControlView />)
    // 默认跑流程 Tab：目标 + 步骤可见，草稿与上下文不堆叠
    expect(screen.getByTestId("main-control-steps")).toBeTruthy()
    expect(screen.queryByTestId("main-control-drafts")).toBeNull()
    expect(screen.queryByTestId("main-control-chapter-directory")).toBeNull()
    fireEvent.click(screen.getByTestId("main-control-tab-context"))
    expect(screen.getByTestId("main-control-chapter-directory")).toBeTruthy()
    expect(screen.getByTestId("main-control-work-heatmap")).toBeTruthy()
    expect(screen.queryByTestId("main-control-steps")).toBeNull()
    expect(screen.queryByTestId("main-control-drafts")).toBeNull()
  })

  it("运行时显示已运行秒数与当前步骤（诚实反馈，无假进度）", async () => {
    runMainControlAgent.mockImplementation(
      ({ onStep }: { onStep: (s: unknown) => void }) => {
        onStep({ callId: "c1", name: "read_chapter", params: {}, status: "running", at: Date.now() })
        return new Promise(() => {})
      },
    )
    render(<MainControlView />)
    fireEvent.change(screen.getByTestId("main-control-goal"), { target: { value: "任意目标" } })
    fireEvent.click(screen.getByTestId("main-control-run"))
    await waitFor(() => expect(screen.getByTestId("main-control-elapsed")).toBeTruthy())
    expect(screen.getByTestId("main-control-elapsed").textContent).toContain("已运行")
    expect(screen.getByTestId("main-control-elapsed").textContent).toContain("read_chapter")
    expect(screen.getByTestId("main-control-elapsed").textContent).toContain("0/1")
  })
})

/**
 * F1a：主控 drafts 页签真的能采纳（不再只是提示文案）。
 *
 * 关键断言（对应 post-execute 门判 fix 项）：第一步「采纳」只展开确认面板、
 * 不调用采纳通道（未确认 ⇒ 不写正式正文）；第二步「确认采纳」才带 confirmed:true
 * 调 adoptMainControlDraft（accept seam = acceptChapterDraft）。
 */
describe("F1a 主控 drafts 页签采纳（两步确认）", () => {
  const draftRow = { id: "draft_1_abc", chapterName: "第3章 旧梦", content: "正文", createdAt: 1, status: "draft" }

  it("第一步不写盘，第二步才调采纳通道（confirmed:true）并显示回填结论", async () => {
    listChapterDrafts.mockResolvedValue([draftRow])
    adoptMainControlDraft.mockResolvedValue({
      formalChapterPath: "/proj/wiki/chapters/第3章 旧梦.md",
      ingest: "skipped-config",
    })
    render(<MainControlView />)
    fireEvent.click(screen.getByTestId("main-control-tab-drafts"))
    await waitFor(() => expect(screen.getByTestId("main-control-draft-adopt-draft_1_abc")).toBeTruthy())

    fireEvent.click(screen.getByTestId("main-control-draft-adopt-draft_1_abc"))
    await waitFor(() => expect(screen.getByTestId("main-control-draft-adopt-confirm")).toBeTruthy())
    // 第一步确认：只展开面板，采纳通道零调用（未确认不写正式正文）。
    expect(adoptMainControlDraft).not.toHaveBeenCalled()
    expect(screen.getByTestId("main-control-draft-adopt-confirm").textContent).toContain(
      "/proj/wiki/chapters/第3章 旧梦.md",
    )

    fireEvent.click(screen.getByTestId("main-control-draft-adopt-confirm-accept"))
    await waitFor(() => expect(adoptMainControlDraft).toHaveBeenCalledTimes(1))
    expect(adoptMainControlDraft).toHaveBeenCalledWith(
      expect.objectContaining({ draftId: "draft_1_abc", chapterName: "第3章 旧梦", confirmed: true }),
    )
    await waitFor(() =>
      expect(screen.getByTestId("main-control-draft-adopt-note").textContent).toContain("已写入正式章"),
    )
  })

  it("取消确认面板后仍不写盘", async () => {
    listChapterDrafts.mockResolvedValue([draftRow])
    render(<MainControlView />)
    fireEvent.click(screen.getByTestId("main-control-tab-drafts"))
    await waitFor(() => expect(screen.getByTestId("main-control-draft-adopt-draft_1_abc")).toBeTruthy())
    fireEvent.click(screen.getByTestId("main-control-draft-adopt-draft_1_abc"))
    await waitFor(() => expect(screen.getByTestId("main-control-draft-adopt-confirm-cancel")).toBeTruthy())
    fireEvent.click(screen.getByTestId("main-control-draft-adopt-confirm-cancel"))
    expect(screen.queryByTestId("main-control-draft-adopt-confirm")).toBeNull()
    expect(adoptMainControlDraft).not.toHaveBeenCalled()
  })

  it("记忆回填结果进同一 activities 列表与快照（RV-002 ②）", async () => {
    runMainControlAgent.mockResolvedValue({
      ok: true,
      finalText: "完成",
      roundsUsed: 1,
      steps: [],
      drafts: [],
      activities: [
        { id: "a1", stageId: "run_chapter_workflow", kind: "stage_output", title: "深章阶段产出", content: "正文片段", timestamp: 1 },
      ],
    })
    listChapterDrafts.mockResolvedValue([draftRow])
    adoptMainControlDraft.mockResolvedValue({
      formalChapterPath: "/proj/wiki/chapters/第3章 旧梦.md",
      ingest: "ok",
    })
    render(<MainControlView />)

    fireEvent.change(screen.getByTestId("main-control-goal"), { target: { value: "任意目标" } })
    fireEvent.click(screen.getByTestId("main-control-run"))
    await waitFor(() => expect(screen.getByTestId("main-control-activity-stage_output")).toBeTruthy())

    fireEvent.click(screen.getByTestId("main-control-tab-drafts"))
    await waitFor(() => expect(screen.getByTestId("main-control-draft-adopt-draft_1_abc")).toBeTruthy())
    fireEvent.click(screen.getByTestId("main-control-draft-adopt-draft_1_abc"))
    await waitFor(() => expect(screen.getByTestId("main-control-draft-adopt-confirm-accept")).toBeTruthy())
    fireEvent.click(screen.getByTestId("main-control-draft-adopt-confirm-accept"))
    await waitFor(() => expect(adoptMainControlDraft).toHaveBeenCalledTimes(1))

    // 同一个观测列表：运行产出 + 采纳后回填两条源
    fireEvent.click(screen.getByTestId("main-control-tab-run"))
    await waitFor(() => expect(screen.getByTestId("main-control-activity-extract_result")).toBeTruthy())
    const block = screen.getByTestId("main-control-activities")
    expect(block.textContent).toContain("正文片段")
    expect(block.textContent).toContain("第3章 旧梦.md")
    expect(block.textContent).toContain("记忆回填")

    // 快照也要真的消费这条通道（最后一次落盘含 ingest 事件）
    await waitFor(() => expect(saveTraceSnapshot).toHaveBeenCalled())
    // 快照里的 activities 是投影（kind/title/summary/at，R-08 体积纪律）。
    const calls = saveTraceSnapshot.mock.calls
    const lastSnapshot = calls[calls.length - 1]?.[1] as { activities?: { kind: string }[] }
    expect(lastSnapshot.activities?.map((a) => a.kind)).toEqual(["stage_output", "extract_result"])
  })
})

/**
 * F1b：live 页签挂「重跑门控」，结果行由 rerunMainControlGates（→ evaluateChapterGates）产出。
 */
describe("F1b 主控 live 页签重跑门控", () => {
  it("点「重跑门控」调用 rerunMainControlGates，并渲染三门结果与契约未评估提示", async () => {
    listChapterDrafts.mockResolvedValue([
      { id: "draft_1_abc", chapterName: "第3章 旧梦", content: "正文", createdAt: 1, status: "draft" },
    ])
    rerunMainControlGates.mockResolvedValue({
      draftId: "draft_1_abc",
      chapterNumber: 3,
      rows: [
        { key: "consistency", status: "pass", verdict: "pass", findings: 0 },
        { key: "anti_ai", status: "skipped", verdict: "pending", findings: 0 },
        { key: "quality", status: "fail", verdict: "fail", findings: 1 },
      ],
      overall: "fail",
      contractEvaluated: false,
      llmMediated: true,
      unassessedDimensions: ["chapter_contract"],
    })
    render(<MainControlView />)
    fireEvent.click(screen.getByTestId("main-control-tab-live"))
    await waitFor(() => expect(screen.getByTestId("main-control-gate-rerun-draft_1_abc")).toBeTruthy())
    fireEvent.click(screen.getByTestId("main-control-gate-rerun-draft_1_abc"))
    await waitFor(() => expect(rerunMainControlGates).toHaveBeenCalledTimes(1))
    expect(rerunMainControlGates).toHaveBeenCalledWith(expect.objectContaining({ draftId: "draft_1_abc" }))
    await waitFor(() => expect(screen.getByTestId("main-control-gate-rerun-result")).toBeTruthy())
    // 未评估门呈现「未评估」，绝不呈现为通过
    expect(screen.getByTestId("main-control-gate-row-anti_ai").textContent).toContain("未评估")
    expect(screen.getByTestId("main-control-gate-row-quality").textContent).toContain("未通过")
    expect(screen.getByTestId("main-control-gate-rerun-contract").textContent).toContain("章节契约维度未评估")
  })
})

/**
 * 前端验收（--frontend-verify）补充：activities 三类事件同通道展示。
 *
 * 三类来源：
 * - stage_output  → 深章阶段产出（run-chapter-workflow onThinking）
 * - analysis      → 共识写作轨迹（run-chapter-workflow buildConsensusActivity，stageId=consensus_writing）
 * - extract_result → 采纳后记忆回填（buildIngestActivity，stageId=memory_ingest）
 * 三者必须都进 `main-control-activities` 同一列表（同一 activities 通道），不各开一块。
 */
describe("前端验收：activities 列表显示三类阶段事件", () => {
  it("stage_output / consensus / ingest 三类事件都进同一 activities 列表", async () => {
    runMainControlAgent.mockResolvedValue({
      ok: true,
      finalText: "完成",
      roundsUsed: 1,
      steps: [],
      drafts: [],
      activities: [
        {
          id: "stage_output:1",
          stageId: "run_chapter_workflow",
          kind: "stage_output",
          title: "深章阶段产出",
          content: "阶段正文片段",
          timestamp: 1,
        },
        {
          id: "consensus_writing:2",
          stageId: "consensus_writing",
          kind: "analysis",
          title: "共识写作",
          content: "席位: 3 · 辩论轮次: 2 · 胜者: seat-1",
          timestamp: 2,
        },
      ],
    })
    listChapterDrafts.mockResolvedValue([
      { id: "draft_1_abc", chapterName: "第3章 旧梦", content: "正文", createdAt: 1, status: "draft" },
    ])
    adoptMainControlDraft.mockResolvedValue({
      formalChapterPath: "/proj/wiki/chapters/第3章 旧梦.md",
      ingest: "ok",
    })
    render(<MainControlView />)

    fireEvent.change(screen.getByTestId("main-control-goal"), { target: { value: "任意目标" } })
    fireEvent.click(screen.getByTestId("main-control-run"))
    await waitFor(() => expect(screen.getByTestId("main-control-activity-stage_output")).toBeTruthy())
    // 共识轨迹走同一条通道（kind=analysis，stageId=consensus_writing）
    expect(screen.getByTestId("main-control-activity-analysis")).toBeTruthy()
    const afterRun = screen.getByTestId("main-control-activities").textContent ?? ""
    expect(afterRun).toContain("阶段正文片段")
    expect(afterRun).toContain("共识写作")
    expect(afterRun).toContain("seat-1")
    // 计数也是同一通道的真实条数（2 条，不伪造）
    expect(afterRun).toContain("2")

    // 第三类：采纳后记忆回填
    fireEvent.click(screen.getByTestId("main-control-tab-drafts"))
    await waitFor(() => expect(screen.getByTestId("main-control-draft-adopt-draft_1_abc")).toBeTruthy())
    fireEvent.click(screen.getByTestId("main-control-draft-adopt-draft_1_abc"))
    await waitFor(() => expect(screen.getByTestId("main-control-draft-adopt-confirm-accept")).toBeTruthy())
    fireEvent.click(screen.getByTestId("main-control-draft-adopt-confirm-accept"))
    await waitFor(() => expect(adoptMainControlDraft).toHaveBeenCalledTimes(1))

    fireEvent.click(screen.getByTestId("main-control-tab-run"))
    await waitFor(() => expect(screen.getByTestId("main-control-activity-extract_result")).toBeTruthy())
    const block = screen.getByTestId("main-control-activities")
    // 三类事件同时在列表里（同一通道，顺序：运行产出 → 共识 → 回填）
    expect(screen.getByTestId("main-control-activity-stage_output")).toBeTruthy()
    expect(screen.getByTestId("main-control-activity-analysis")).toBeTruthy()
    expect(screen.getByTestId("main-control-activity-extract_result")).toBeTruthy()
    expect(block.textContent).toContain("阶段正文片段")
    expect(block.textContent).toContain("共识写作")
    expect(block.textContent).toContain("第3章 旧梦.md")
  })
})

/**
 * 前端验收补充：采纳块的两步确认之外的边界态。
 * - 已写入正式库的草稿不给「采纳」按钮（只显示已保存标记），避免二次覆盖；
 * - 无草稿时显式空态，不静默消失。
 */
describe("前端验收：采纳块边界态", () => {
  it("status=saved 的草稿不出现采纳按钮，只显示已写入标记", async () => {
    listChapterDrafts.mockResolvedValue([
      { id: "draft_9_saved", chapterName: "第9章 已收", content: "正文", createdAt: 1, status: "saved" },
    ])
    render(<MainControlView />)
    fireEvent.click(screen.getByTestId("main-control-tab-drafts"))
    await waitFor(() => expect(screen.getByTestId("main-control-draft-saved-draft_9_saved")).toBeTruthy())
    expect(screen.queryByTestId("main-control-draft-adopt-draft_9_saved")).toBeNull()
  })

  it("无草稿时采纳块显示显式空态（不静默消失）", async () => {
    listChapterDrafts.mockResolvedValue([])
    render(<MainControlView />)
    fireEvent.click(screen.getByTestId("main-control-tab-drafts"))
    await waitFor(() => expect(screen.getByTestId("main-control-draft-adopt-empty")).toBeTruthy())
    expect(screen.getByTestId("main-control-draft-adopt")).toBeTruthy()
  })
})

/**
 * 前端验收补充：live 页签重跑门控的「不给绿色结论」分支与失败提示。
 */
describe("前端验收：重跑门控结果呈现边界", () => {
  it("AI 审稿关闭（llmMediated=false）时显式提示门控为未评估", async () => {
    listChapterDrafts.mockResolvedValue([
      { id: "draft_1_abc", chapterName: "第3章 旧梦", content: "正文", createdAt: 1, status: "draft" },
    ])
    rerunMainControlGates.mockResolvedValue({
      draftId: "draft_1_abc",
      chapterNumber: 3,
      rows: [
        { key: "consistency", status: "pass", verdict: "pass", findings: 0 },
        { key: "anti_ai", status: "skipped", verdict: "pending", findings: 0 },
        { key: "quality", status: "skipped", verdict: "pending", findings: 0 },
      ],
      overall: "manual_review",
      contractEvaluated: true,
      llmMediated: false,
      unassessedDimensions: [],
    })
    render(<MainControlView />)
    fireEvent.click(screen.getByTestId("main-control-tab-live"))
    await waitFor(() => expect(screen.getByTestId("main-control-gate-rerun-draft_1_abc")).toBeTruthy())
    fireEvent.click(screen.getByTestId("main-control-gate-rerun-draft_1_abc"))
    await waitFor(() => expect(screen.getByTestId("main-control-gate-rerun-result")).toBeTruthy())
    expect(screen.getByTestId("main-control-gate-rerun-no-review")).toBeTruthy()
    // 契约已评估 ⇒ 不再提示未评估
    expect(screen.queryByTestId("main-control-gate-rerun-contract")).toBeNull()
    // 两门未评估仍是「未评估」，不得呈现为通过
    expect(screen.getByTestId("main-control-gate-row-anti_ai").textContent).toContain("未评估")
    expect(screen.getByTestId("main-control-gate-row-quality").textContent).toContain("未评估")
    // 整体结论进 note 文案
    const note = screen.getByTestId("main-control-gate-rerun-note").textContent ?? ""
    expect(note).toContain("门控重跑完成")
    expect(note).toContain("转人工")
  })

  it("重跑失败时显示失败原因且不渲染结果块", async () => {
    listChapterDrafts.mockResolvedValue([
      { id: "draft_1_abc", chapterName: "第3章 旧梦", content: "正文", createdAt: 1, status: "draft" },
    ])
    rerunMainControlGates.mockRejectedValue(new Error("找不到草稿正文"))
    render(<MainControlView />)
    fireEvent.click(screen.getByTestId("main-control-tab-live"))
    await waitFor(() => expect(screen.getByTestId("main-control-gate-rerun-draft_1_abc")).toBeTruthy())
    fireEvent.click(screen.getByTestId("main-control-gate-rerun-draft_1_abc"))
    await waitFor(() => expect(screen.getByTestId("main-control-gate-rerun-note")).toBeTruthy())
    expect(screen.getByTestId("main-control-gate-rerun-note").textContent).toContain("门控重跑失败")
    expect(screen.getByTestId("main-control-gate-rerun-note").textContent).toContain("找不到草稿正文")
    expect(screen.queryByTestId("main-control-gate-rerun-result")).toBeNull()
  })

  it("无草稿时门控块显示显式空态", async () => {
    listChapterDrafts.mockResolvedValue([])
    render(<MainControlView />)
    fireEvent.click(screen.getByTestId("main-control-tab-live"))
    await waitFor(() => expect(screen.getByTestId("main-control-gate-rerun-empty")).toBeTruthy())
    expect(screen.getByTestId("main-control-gate-rerun")).toBeTruthy()
  })
})

/**
 * R03=a（TASK-008）：显式「跑深章」入口。
 *
 * 验收（task.test.unit）：
 * - 按钮可渲染；
 * - 点击后真的走 `resolveDeepChapterRunner(novelConfig)` → `runDeepChapterGeneration`，
 *   输入带当前章号 + 当前 novelConfig（目标字数就在 novelConfig 里）；
 * - 深章运行中按钮 loading + disabled（防重入）；
 * - 点击路径零写盘：不碰采纳通道（draft-manager 的 `!confirmed` 护栏原样保留）。
 */
describe("R03=a 显式「跑深章」入口", () => {
  const passGate = { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 0 }
  const deepResult = {
    finalContent: "深章正文片段",
    taskBrief: "任务书",
    draftContent: "草稿正文",
    reviewResults: [],
    revised: false,
    decisionGates: { consistency: passGate, anti_ai: passGate, quality: passGate, overall: "pass" },
    manualReviewRequired: false,
    retryCount: 0,
    partial: false,
    partialReason: null,
  }

  it("跑流程 Tab 渲染「跑深章」按钮（小说模式）", () => {
    render(<MainControlView />)
    expect(screen.getByTestId("main-control-deep-run").textContent).toContain("跑深章")
  })

  it("点击后走 resolveDeepChapterRunner + runDeepChapterGeneration，输入带章号与 novelConfig", async () => {
    runDeepChapterGeneration.mockImplementation(async (_input: unknown, callbacks?: { onThinking?: (s: string) => void }) => {
      callbacks?.onThinking?.("深章阶段产出片段")
      return deepResult
    })
    render(<MainControlView />)
    fireEvent.change(screen.getByTestId("main-control-goal"), { target: { value: "给第12章写开头" } })
    fireEvent.click(screen.getByTestId("main-control-deep-run"))

    await waitFor(() => expect(runDeepChapterGeneration).toHaveBeenCalledTimes(1))
    // 第一步：入口按开关解析（与 start() 同一 helper，不另开生成路径）
    expect(resolveDeepChapterRunner).toHaveBeenCalledWith(
      expect.objectContaining({ chapterTargetChars: 3000 }),
    )
    const [input] = runDeepChapterGeneration.mock.calls[0]
    expect(input).toEqual(
      expect.objectContaining({
        projectPath: "/proj",
        userRequest: "给第12章写开头",
        chapterNumber: 12,
        novelConfig: expect.objectContaining({ chapterTargetChars: 3000 }),
      }),
    )
    // 这条入口不是「拼目标再跑模型」：主控 Agent 零调用（不依赖模型自觉）
    expect(runMainControlAgent).not.toHaveBeenCalled()

    await waitFor(() => expect(screen.getByTestId("main-control-deep-output")).toBeTruthy())
    expect(screen.getByTestId("main-control-deep-output").textContent).toContain("深章正文片段")
    expect(screen.getByTestId("main-control-deep-verdict").textContent).toContain("通过")
    expect(screen.getByTestId("main-control-deep-chapter").textContent).toContain("12")
    // 深章完成后自动落入草稿箱（.qm-drafts/），正式章未写入，仍需在草稿区两步确认
    await waitFor(() => expect(writeDraft).toHaveBeenCalledTimes(1))
    expect(screen.getByTestId("main-control-deep-output-hint").textContent).toContain("尚未写入正式章")
    expect(adoptMainControlDraft).not.toHaveBeenCalled()
    // 深章阶段产出进主控同一条 activities 通道
    expect(screen.getByTestId("main-control-activity-stage_output").textContent).toContain("深章阶段产出片段")
  })

  it("深章运行中按钮 loading + disabled（防重入：再点也只跑一次）", async () => {
    runDeepChapterGeneration.mockImplementation(() => new Promise(() => {}))
    render(<MainControlView />)
    fireEvent.click(screen.getByTestId("main-control-deep-run"))
    await waitFor(() =>
      expect(screen.getByTestId("main-control-deep-run").textContent).toContain("深章生成中"),
    )
    const button = screen.getByTestId("main-control-deep-run") as HTMLButtonElement
    expect(button.disabled).toBe(true)
    fireEvent.click(button)
    fireEvent.click(button)
    expect(runDeepChapterGeneration).toHaveBeenCalledTimes(1)
    // 长跑必须有中止出口（与主控 Agent 共用「中止」按钮）
    expect(screen.getByTestId("main-control-stop")).toBeTruthy()
  })

  it("空目标也能跑：用兜底请求，且不把「3000 字」误当章号", async () => {
    runDeepChapterGeneration.mockResolvedValue(deepResult)
    render(<MainControlView />)
    fireEvent.click(screen.getByTestId("main-control-deep-run"))
    await waitFor(() => expect(runDeepChapterGeneration).toHaveBeenCalledTimes(1))
    const [input] = runDeepChapterGeneration.mock.calls[0]
    expect(input.userRequest).toBe("续写下一章，按当前设置的目标字数写完整一章")
    expect(input.chapterNumber).toBeUndefined()
  })

  it("点击路径零写盘：不调用采纳通道（!confirmed 护栏原样保留）", async () => {
    runDeepChapterGeneration.mockResolvedValue(deepResult)
    render(<MainControlView />)
    fireEvent.click(screen.getByTestId("main-control-deep-run"))
    await waitFor(() => expect(screen.getByTestId("main-control-deep-output")).toBeTruthy())
    expect(adoptMainControlDraft).not.toHaveBeenCalled()
  })

  it("深章失败时显示失败原因，且不渲染产出块", async () => {
    runDeepChapterGeneration.mockRejectedValue(new Error("模型不可用"))
    render(<MainControlView />)
    fireEvent.click(screen.getByTestId("main-control-deep-run"))
    await waitFor(() => expect(screen.getByTestId("main-control-error")).toBeTruthy())
    expect(screen.getByTestId("main-control-error").textContent).toContain("深章生成失败")
    expect(screen.getByTestId("main-control-error").textContent).toContain("模型不可用")
    expect(screen.queryByTestId("main-control-deep-output")).toBeNull()
  })
})

/**
 * TASK-014（F10 + F11 + NF-05）：轨迹快照读回端。
 *
 * 快照共 9 个字段，旧实现只恢复 entries / savedAt，activities / finalText / goal /
 * ok / stopReason / roundsUsed 六项全被丢弃 → 回放面板显示「假空态」（明明有阶段事件，
 * 却说本次运行没有）。本组断言逐项钉住这 6 个字段「读回后可观测」，
 * 以及空态文案必须区分「没有快照」与「快照存在但那次没有阶段事件」。
 */
describe("TASK-014 回放：快照 6 个字段全部读回（不再假空态）", () => {
  const snapshot = {
    fileVersion: 2 as const,
    goal: "上次的目标：给第12章写开头",
    savedAt: 1_700_000_000_000,
    ok: false,
    stopReason: "模型不支持工具调用",
    roundsUsed: 4,
    finalText: "上次运行的终稿正文",
    entries: [
      {
        callId: "c1",
        name: "read_chapter",
        input: '{"name":"第12章"}',
        result: "正文",
        status: "done" as const,
        startedAt: 1,
        finishedAt: 421,
        durationMs: 420,
        title: "读取章节",
        summary: "读了第12章",
        details: [],
      },
    ],
    activities: [
      { kind: "stage_output" as const, title: "深章阶段产出", summary: "快照里的阶段产出片段", at: 11 },
      { kind: "analysis" as const, title: "共识写作", summary: "席位: 3", at: 12 },
    ],
  }

  it("activities / finalText / goal / ok / stopReason / roundsUsed 六项读回后都可观测", async () => {
    loadTraceSnapshot.mockResolvedValue(snapshot)
    render(<MainControlView />)

    // ③ goal：回放把上次目标填回输入框（空目标时才填）
    await waitFor(() =>
      expect((screen.getByTestId("main-control-goal") as HTMLTextAreaElement).value).toBe(snapshot.goal),
    )

    // ① activities：快照投影进同一条阶段观测通道，而不是「本次运行没有阶段事件」
    await waitFor(() => expect(screen.getByTestId("main-control-activity-stage_output")).toBeTruthy())
    expect(screen.getByTestId("main-control-activity-analysis").textContent).toContain("共识写作")
    expect(screen.getByTestId("main-control-activities").textContent).toContain("快照里的阶段产出片段")
    expect(screen.getByTestId("main-control-activities-replay")).toBeTruthy()
    expect(screen.getByTestId("main-control-activities").textContent).not.toContain("本次运行没有阶段事件")

    // ② finalText + ⑥ roundsUsed：结论块读回上次运行的终稿与轮数
    const finalBlock = screen.getByTestId("main-control-final")
    expect(finalBlock.textContent).toContain("上次运行的终稿正文")
    expect(finalBlock.textContent).toContain("4 轮")
    expect(screen.getByTestId("main-control-final-replay")).toBeTruthy()

    // ④ ok + ⑤ stopReason：结论里能看出上次没成功、以及中断原因
    expect(screen.getByTestId("main-control-replay-verdict").textContent).toContain("上次运行未成功")
    expect(screen.getByTestId("main-control-replay-stop-reason").textContent).toContain("模型不支持工具调用")

    // 原有 2 项不得回退：entries / savedAt
    expect(screen.getByTestId("main-control-trace-entry-read_chapter")).toBeTruthy()
    expect(screen.getByTestId("main-control-trace-replay")).toBeTruthy()
  })

  it("快照 ok=true 时结论标为成功，且不渲染中断原因", async () => {
    loadTraceSnapshot.mockResolvedValue({ ...snapshot, ok: true, stopReason: undefined, finalText: "完成" })
    render(<MainControlView />)
    await waitFor(() => expect(screen.getByTestId("main-control-replay-verdict")).toBeTruthy())
    expect(screen.getByTestId("main-control-replay-verdict").textContent).toContain("上次运行成功")
    expect(screen.queryByTestId("main-control-replay-stop-reason")).toBeNull()
    expect(screen.getByTestId("main-control-final").textContent).toContain("完成")
  })

  it("快照存在但没有 activities：空态说「快照里没有阶段事件」，不冒充本次运行空", async () => {
    loadTraceSnapshot.mockResolvedValue({ ...snapshot, activities: undefined })
    render(<MainControlView />)
    await waitFor(() =>
      expect(screen.getByTestId("main-control-activities-empty").textContent).toContain(
        "上次运行的快照里没有阶段事件",
      ),
    )
    expect(screen.getByTestId("main-control-activities-empty").textContent).not.toContain(
      "本次运行没有阶段事件",
    )
    // 快照在：回放标识仍在（证明这是「快照空」而不是「没有快照」）
    expect(screen.getByTestId("main-control-activities-replay")).toBeTruthy()
  })

  it("没有快照：空态说「本次运行没有阶段事件」，不得冒充快照空", async () => {
    loadTraceSnapshot.mockResolvedValue(null)
    render(<MainControlView />)
    await waitFor(() => expect(loadTraceSnapshot).toHaveBeenCalledWith("/proj"))
    const empty = screen.getByTestId("main-control-activities-empty").textContent ?? ""
    expect(empty).toContain("本次运行没有阶段事件")
    expect(empty).not.toContain("上次运行的快照里没有阶段事件")
    expect(screen.queryByTestId("main-control-activities-replay")).toBeNull()
    expect(screen.queryByTestId("main-control-trace-replay")).toBeNull()
  })

  it("TASK-015：两种空态渲染不同文案 —— 快照不存在 vs 快照存在但无 activities", async () => {
    // ① 「快照不存在」：读回端返回 null
    loadTraceSnapshot.mockResolvedValue(null)
    render(<MainControlView />)
    await waitFor(() => expect(loadTraceSnapshot).toHaveBeenCalledWith("/proj"))
    const noSnapshotActivitiesEmpty = screen.getByTestId("main-control-activities-empty").textContent ?? ""
    const noSnapshotTraceEmpty = screen.getByTestId("main-control-trace-empty").textContent ?? ""
    cleanup()

    // ② 「快照存在但那次没有 activities」：快照在（回放标识出现），只是字段为空
    loadTraceSnapshot.mockResolvedValue({ ...snapshot, entries: [], activities: undefined })
    render(<MainControlView />)
    await waitFor(() => expect(screen.getByTestId("main-control-trace-replay")).toBeTruthy())
    const snapshotActivitiesEmpty = screen.getByTestId("main-control-activities-empty").textContent ?? ""
    const snapshotTraceEmpty = screen.getByTestId("main-control-trace-empty").textContent ?? ""

    // 两段文案必须「真的不一样」——同一句话就是假空态回归（本次要防的那件事）
    expect(noSnapshotActivitiesEmpty.length).toBeGreaterThan(0)
    expect(snapshotActivitiesEmpty.length).toBeGreaterThan(0)
    expect(snapshotActivitiesEmpty).not.toBe(noSnapshotActivitiesEmpty)
    // 且各自指向正确的那件事
    expect(noSnapshotActivitiesEmpty).toContain("本次运行没有阶段事件")
    expect(noSnapshotActivitiesEmpty).not.toContain("上次运行的快照里没有阶段事件")
    expect(snapshotActivitiesEmpty).toContain("上次运行的快照里没有阶段事件")
    expect(snapshotActivitiesEmpty).not.toContain("本次运行没有阶段事件")

    // 轨迹空态同样区分两种「空」
    expect(snapshotTraceEmpty).not.toBe(noSnapshotTraceEmpty)
    expect(noSnapshotTraceEmpty).toContain("还没有轨迹")
    expect(snapshotTraceEmpty).toContain("上次运行的快照里没有工具调用记录")
  })

  it("章节页交接的目标不被回放覆盖（回放只填空目标）", async () => {
    const handoff = await import("./main-control-handoff")
    handoff.setMainControlGoalHandoff("为「第7章」生成本章草稿", "/proj")
    try {
      loadTraceSnapshot.mockResolvedValue(snapshot)
      render(<MainControlView />)
      await waitFor(() => expect(screen.getByTestId("main-control-trace-replay")).toBeTruthy())
      expect((screen.getByTestId("main-control-goal") as HTMLTextAreaElement).value).toBe(
        "为「第7章」生成本章草稿",
      )
    } finally {
      handoff.clearMainControlGoalHandoff("/proj")
    }
  })

  it("本次运行开始后旧快照不再冒充当前状态（回放标识消失）", async () => {
    loadTraceSnapshot.mockResolvedValue(snapshot)
    runMainControlAgent.mockResolvedValue({
      ok: true,
      finalText: "本次终稿",
      roundsUsed: 1,
      steps: [],
      drafts: [],
      activities: [{ id: "a1", stageId: "s1", kind: "stage_output", title: "本次产出", content: "本次片段", timestamp: 1 }],
    })
    render(<MainControlView />)
    await waitFor(() => expect(screen.getByTestId("main-control-trace-replay")).toBeTruthy())
    fireEvent.change(screen.getByTestId("main-control-goal"), { target: { value: "本次目标" } })
    fireEvent.click(screen.getByTestId("main-control-run"))
    await waitFor(() => expect(screen.getByTestId("main-control-final")).toBeTruthy())
    expect(screen.getByTestId("main-control-final").textContent).toContain("本次终稿")
    expect(screen.queryByTestId("main-control-final-replay")).toBeNull()
    expect(screen.queryByTestId("main-control-replay-verdict")).toBeNull()
    expect(screen.getByTestId("main-control-activities").textContent).toContain("本次片段")
    expect(screen.queryByTestId("main-control-activities-replay")).toBeNull()
  })
})

/**
 * W5 增补①：normalizeTraceReplay 判别 / 读回竞争 / upsert 更新 / persist 守卫。
 */
describe("W5 增补：回放读回判别与轨迹更新", () => {
  const readySnapshot = {
    fileVersion: 2 as const,
    goal: "回填目标：给第12章写开头",
    savedAt: 1_700_000_000_000,
    ok: true as const,
    roundsUsed: 2,
    finalText: "回放终稿",
    entries: [
      {
        callId: "c1",
        name: "read_chapter",
        input: '{"name":"第12章"}',
        result: "正文",
        status: "done" as const,
        startedAt: 1,
        finishedAt: 421,
        durationMs: 420,
        title: "读取章节",
        summary: "读了第12章",
        details: [],
      },
    ],
    activities: [
      { kind: "stage_output" as const, title: "回放产出", summary: "回放片段", at: 11 },
    ],
  }

  it("ready 判别：快照回填轨迹 + 目标", async () => {
    loadTraceSnapshot.mockResolvedValue({ status: "ready", snapshot: readySnapshot })
    render(<MainControlView />)
    await waitFor(() =>
      expect((screen.getByTestId("main-control-goal") as HTMLTextAreaElement).value).toBe(
        readySnapshot.goal,
      ),
    )
    expect(screen.getByTestId("main-control-trace-entry-read_chapter")).toBeTruthy()
  })

  it("corrupt 判别：损坏横幅带原因，不回填目标", async () => {
    loadTraceSnapshot.mockResolvedValue({ status: "corrupt", reason: "read_failed" })
    render(<MainControlView />)
    await waitFor(() =>
      expect(screen.getByTestId("main-control-trace-corrupt")).toBeTruthy(),
    )
    expect(screen.getByTestId("main-control-trace-corrupt").textContent).toContain("读不出来")
    expect(screen.getByTestId("main-control-trace-corrupt").textContent).toContain("快照文件读取失败")
    expect((screen.getByTestId("main-control-goal") as HTMLTextAreaElement).value).toBe("")
  })

  it("未知 status 判别：按 missing 处理（不冒充轨迹）", async () => {
    loadTraceSnapshot.mockResolvedValue({ status: "weird" })
    render(<MainControlView />)
    await waitFor(() => expect(loadTraceSnapshot).toHaveBeenCalledWith("/proj"))
    await waitFor(() =>
      expect(screen.getByTestId("main-control-activities-empty").textContent).toContain(
        "本次运行没有阶段事件",
      ),
    )
    expect((screen.getByTestId("main-control-goal") as HTMLTextAreaElement).value).toBe("")
  })

  it("读回中途卸载：迟到结果不再回填", async () => {
    let resolveLoad!: (v: unknown | null) => void
    loadTraceSnapshot.mockResolvedValue(
      new Promise<unknown | null>((resolve) => {
        resolveLoad = resolve
      }),
    )
    const { unmount } = render(<MainControlView />)
    unmount()
    resolveLoad({ status: "ready", snapshot: readySnapshot })
    await new Promise((r) => setTimeout(r, 30))
    expect(document.body.textContent).toBe("")
  })

  it("同 callId 步骤更新：原地合并，不追加第二条", async () => {
    runMainControlAgent.mockImplementationOnce(
      ({ onStep }: { onStep: (s: unknown) => void }) => {
        const base = { callId: "c1", name: "slow_tool", params: {}, at: Date.now() }
        onStep({ ...base, status: "running" })
        onStep({ ...base, status: "done", result: "最终产出", finishedAt: Date.now() })
        return new Promise(() => {})
      },
    )
    render(<MainControlView />)
    fireEvent.change(screen.getByTestId("main-control-goal"), { target: { value: "任意目标" } })
    fireEvent.click(screen.getByTestId("main-control-run"))
    // 合并后只有 1 步且已完成 → 「1/1」；若误追加会是「1/2」
    await waitFor(() =>
      expect(screen.getByTestId("main-control-elapsed").textContent).toContain("1/1"),
    )
    expect(screen.getByTestId("main-control-elapsed").textContent).not.toContain("/2")
  })

  it("persistSnapshot 无项目守卫：project 丢失后不再落快照", async () => {
    // 先让主控跑完（result 就绪），再用深章补一条 extras：effect 基线落盘一次。
    runMainControlAgent.mockResolvedValueOnce({
      ok: true,
      finalText: "本次终稿",
      roundsUsed: 1,
      steps: [],
      drafts: [],
    })
    render(<MainControlView />)
    fireEvent.change(screen.getByTestId("main-control-goal"), { target: { value: "本次目标" } })
    fireEvent.click(screen.getByTestId("main-control-run"))
    await waitFor(() => expect(screen.getByTestId("main-control-final")).toBeTruthy())
    const passGate = { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 0 }
    runDeepChapterGeneration.mockImplementationOnce(
      async (_input: unknown, callbacks?: { onThinking?: (s: string) => void }) => {
        callbacks?.onThinking?.("深章进展")
        return {
          finalContent: "深章正文",
          taskBrief: "tb",
          draftContent: "dc",
          reviewResults: [],
          revised: false,
          decisionGates: { consistency: passGate, anti_ai: passGate, quality: passGate, overall: "pass" },
          manualReviewRequired: false,
          retryCount: 0,
          partial: false,
          partialReason: null,
        }
      },
    )
    fireEvent.click(screen.getByTestId("main-control-deep-run"))
    await waitFor(() => expect(screen.getByTestId("main-control-deep-output")).toBeTruthy())
    const prevProject = wikiState.project
    wikiState.project = null
    try {
      // 强制重渲染（store mock 无订阅，只能靠交互触发）：此时 projectPath 已空，
      // effect 重跑 → persistSnapshot("") → 守卫早退，不再落盘。
      fireEvent.change(screen.getByTestId("main-control-goal"), { target: { value: "本次目标2" } })
      await waitFor(() =>
        expect((screen.getByTestId("main-control-goal") as HTMLTextAreaElement).value).toBe("本次目标2"),
      )
      // 断言不变量而非绝对调用次数：守卫存在时任何一次落盘都必须带非空 projectPath。
      // 运行完成后的迟到异步落盘会让「次数不变」在 4 worker 并发下假红（与守卫无关）。
      expect(
        saveTraceSnapshot.mock.calls.every(([p]) => typeof p === "string" && p.length > 0),
      ).toBe(true)
    } finally {
      wikiState.project = prevProject
    }
  })
})

/**
 * W5 增补②：回放确认流（二次确认 / 清除）与无项目守卫、计划读盘分支。
 */
describe("W5 增补：回放确认与计划读盘", () => {
  const replaySnapshot = {
    fileVersion: 2 as const,
    goal: "回填旧目标：给第12章写开头",
    savedAt: 1_700_000_000_000,
    ok: true as const,
    roundsUsed: 1,
    finalText: "回放终稿",
    entries: [],
    activities: [],
  }

  it("以回填目标直接启动：先弹二次确认，不调模型", async () => {
    loadTraceSnapshot.mockResolvedValue(replaySnapshot)
    render(<MainControlView />)
    await waitFor(() =>
      expect((screen.getByTestId("main-control-goal") as HTMLTextAreaElement).value).toBe(
        replaySnapshot.goal,
      ),
    )
    fireEvent.click(screen.getByTestId("main-control-run"))
    await waitFor(() =>
      expect(screen.getByTestId("main-control-goal-replay-confirm")).toBeTruthy(),
    )
    expect(runMainControlAgent).not.toHaveBeenCalled()
  })

  it("二次确认后执行：唯一入口放行并透传回填目标", async () => {
    loadTraceSnapshot.mockResolvedValue(replaySnapshot)
    runMainControlAgent.mockResolvedValueOnce({
      ok: true,
      finalText: "跑完",
      roundsUsed: 1,
      steps: [],
      drafts: [],
    })
    render(<MainControlView />)
    await waitFor(() =>
      expect((screen.getByTestId("main-control-goal") as HTMLTextAreaElement).value).toBe(
        replaySnapshot.goal,
      ),
    )
    fireEvent.click(screen.getByTestId("main-control-run"))
    await waitFor(() =>
      expect(screen.getByTestId("main-control-goal-replay-confirm-run")).toBeTruthy(),
    )
    fireEvent.click(screen.getByTestId("main-control-goal-replay-confirm-run"))
    await waitFor(() => expect(runMainControlAgent).toHaveBeenCalledTimes(1))
    expect(runMainControlAgent).toHaveBeenCalledWith(
      expect.objectContaining({ goal: replaySnapshot.goal }),
    )
  })

  it("二次确认可取消：面板关闭且不调模型", async () => {
    loadTraceSnapshot.mockResolvedValue(replaySnapshot)
    render(<MainControlView />)
    await waitFor(() =>
      expect((screen.getByTestId("main-control-goal") as HTMLTextAreaElement).value).toBe(
        replaySnapshot.goal,
      ),
    )
    fireEvent.click(screen.getByTestId("main-control-run"))
    await waitFor(() =>
      expect(screen.getByTestId("main-control-goal-replay-confirm-cancel")).toBeTruthy(),
    )
    fireEvent.click(screen.getByTestId("main-control-goal-replay-confirm-cancel"))
    await waitFor(() =>
      expect(screen.queryByTestId("main-control-goal-replay-confirm")).toBeNull(),
    )
    expect(runMainControlAgent).not.toHaveBeenCalled()
  })

  it("回填角标可清除：目标清空且标记消失", async () => {
    loadTraceSnapshot.mockResolvedValue(replaySnapshot)
    render(<MainControlView />)
    await waitFor(() =>
      expect(screen.getByTestId("main-control-goal-replay")).toBeTruthy(),
    )
    fireEvent.click(screen.getByTestId("main-control-goal-replay-clear"))
    expect((screen.getByTestId("main-control-goal") as HTMLTextAreaElement).value).toBe("")
    expect(screen.queryByTestId("main-control-goal-replay")).toBeNull()
  })

  it("无项目时启动与深章都报 noProject 且不调任何入口", async () => {
    const prev = wikiState.project
    wikiState.project = null
    try {
      render(<MainControlView />)
      fireEvent.change(screen.getByTestId("main-control-goal"), { target: { value: "任意目标" } })
      fireEvent.click(screen.getByTestId("main-control-run"))
      await waitFor(() => expect(screen.getByTestId("main-control-error")).toBeTruthy())
      expect(screen.getByTestId("main-control-error").textContent).toContain("请先打开一个项目")
      expect(runMainControlAgent).not.toHaveBeenCalled()
      fireEvent.click(screen.getByTestId("main-control-deep-run"))
      await new Promise((r) => setTimeout(r, 30))
      expect(runDeepChapterGeneration).not.toHaveBeenCalled()
      expect(screen.getByTestId("main-control-error").textContent).toContain("请先打开一个项目")
    } finally {
      wikiState.project = prev
    }
  })

  it("计划读盘失败：warn 后降级为不带计划继续", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    loadConfirmedPlanRecordMock.mockRejectedValueOnce(new Error("EACCES"))
    let captured: { getPlanBlueprint?: () => unknown; getFallbackParams?: () => unknown } = {}
    runMainControlAgent.mockImplementationOnce(async (input: typeof captured) => {
      captured = input
      return { ok: true, finalText: "跑完", roundsUsed: 1, steps: [], drafts: [] }
    })
    try {
      render(<MainControlView />)
      fireEvent.change(screen.getByTestId("main-control-goal"), { target: { value: "给第12章写开头" } })
      fireEvent.click(screen.getByTestId("main-control-run"))
      await waitFor(() => expect(runMainControlAgent).toHaveBeenCalledTimes(1))
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("Failed to load saved plan for chapter 12"),
        expect.anything(),
      )
      // 降级：不带计划原文，但章号仍从结构化来源透传
      expect(captured.getPlanBlueprint?.()).toBeUndefined()
      expect(captured.getFallbackParams?.()).toEqual({ chapterNumber: 12 })
    } finally {
      warnSpy.mockRestore()
    }
  })

  it("计划读到：原文与章号透传，面板出中性标识（含格式化时间）", async () => {
    loadConfirmedPlanRecordMock.mockResolvedValueOnce({
      plan: "计划原文甲",
      source: "model",
      savedAt: "2026-01-02T03:04:05",
    })
    let captured: { getPlanBlueprint?: () => unknown; getFallbackParams?: () => unknown } = {}
    runMainControlAgent.mockImplementationOnce(async (input: typeof captured) => {
      captured = input
      return { ok: true, finalText: "跑完", roundsUsed: 1, steps: [], drafts: [] }
    })
    render(<MainControlView />)
    fireEvent.change(screen.getByTestId("main-control-goal"), { target: { value: "给第12章写开头" } })
    fireEvent.click(screen.getByTestId("main-control-run"))
    await waitFor(() => expect(runMainControlAgent).toHaveBeenCalledTimes(1))
    expect(captured.getPlanBlueprint?.()).toBe("计划原文甲")
    expect(captured.getFallbackParams?.()).toEqual({ chapterNumber: 12, planBlueprint: "计划原文甲" })
    const notice = await screen.findByTestId("main-control-plan-blueprint-notice")
    expect(notice.textContent).toContain("12")
    expect(notice.textContent).toContain("2026")
    expect(notice.textContent).not.toContain("未知")
  })

  it("计划时间缺失或非法：标识显示未知而非伪造时间", async () => {
    loadConfirmedPlanRecordMock.mockResolvedValueOnce({ plan: "甲", source: "model", savedAt: "" })
    runMainControlAgent.mockResolvedValueOnce({ ok: true, finalText: "x", roundsUsed: 1, steps: [], drafts: [] })
    render(<MainControlView />)
    fireEvent.change(screen.getByTestId("main-control-goal"), { target: { value: "给第12章写开头" } })
    fireEvent.click(screen.getByTestId("main-control-run"))
    await waitFor(() => expect(runMainControlAgent).toHaveBeenCalledTimes(1))
    expect((await screen.findByTestId("main-control-plan-blueprint-notice")).textContent).toContain(
      "未知",
    )
    cleanup()
    loadConfirmedPlanRecordMock.mockResolvedValueOnce({ plan: "乙", source: "model", savedAt: "not-a-date" })
    runMainControlAgent.mockResolvedValueOnce({ ok: true, finalText: "y", roundsUsed: 1, steps: [], drafts: [] })
    render(<MainControlView />)
    fireEvent.change(screen.getByTestId("main-control-goal"), { target: { value: "给第12章写开头" } })
    fireEvent.click(screen.getByTestId("main-control-run"))
    await waitFor(() => expect(runMainControlAgent).toHaveBeenCalledTimes(2))
    expect((await screen.findByTestId("main-control-plan-blueprint-notice")).textContent).toContain(
      "未知",
    )
  })
})

/**
 * W5 增补③：启动异常分支 / 深章回调全集与重入 / 心跳 tick / 轨迹折叠。
 */
describe("W5 增补：异常分支与深章通道", () => {
  it("启动后用户中止再抛错：走已取消态而非红字", async () => {
    let rejectRun!: (e: Error) => void
    runMainControlAgent.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectRun = reject
        }),
    )
    render(<MainControlView />)
    fireEvent.change(screen.getByTestId("main-control-goal"), { target: { value: "任意目标" } })
    fireEvent.click(screen.getByTestId("main-control-run"))
    await waitFor(() => expect(screen.getByTestId("main-control-stop")).toBeTruthy())
    fireEvent.click(screen.getByTestId("main-control-stop"))
    rejectRun(new Error("abort"))
    await waitFor(() => expect(screen.getByTestId("main-control-cancelled")).toBeTruthy())
    expect(screen.queryByTestId("main-control-error")).toBeNull()
  })

  it("启动抛错：红字展示原因", async () => {
    runMainControlAgent.mockRejectedValueOnce(new Error("网络中断"))
    render(<MainControlView />)
    fireEvent.change(screen.getByTestId("main-control-goal"), { target: { value: "任意目标" } })
    fireEvent.click(screen.getByTestId("main-control-run"))
    await waitFor(() => expect(screen.getByTestId("main-control-error")).toBeTruthy())
    expect(screen.getByTestId("main-control-error").textContent).toContain("网络中断")
  })

  it("主控运行时点深章：防重入守卫直接返回", async () => {
    runMainControlAgent.mockImplementationOnce(() => new Promise(() => {}))
    render(<MainControlView />)
    fireEvent.change(screen.getByTestId("main-control-goal"), { target: { value: "任意目标" } })
    fireEvent.click(screen.getByTestId("main-control-run"))
    await waitFor(() => expect(screen.getByTestId("main-control-stop")).toBeTruthy())
    const deepBtn = screen.getByTestId("main-control-deep-run") as HTMLButtonElement
    expect(deepBtn.disabled).toBe(true)
    deepBtn.removeAttribute("disabled")
    // 注：jsdom 对 disabled 按钮的合成 click 不会触发 React onClick（真实浏览器同），
    // 这里直接调用当前渲染的 onClick，以回归「守卫本身」——即使 disabled 被绕过，
    // 运行时重复进入深章也必须被拦下。
    const fiberKey = Object.keys(deepBtn).find((k) => k.startsWith('__reactFiber$'))
    const onClick = (deepBtn as unknown as Record<string, { memoizedProps?: { onClick?: () => void } }>)[fiberKey ?? '']?.memoizedProps?.onClick
    expect(onClick).toBeDefined()
    onClick?.()
    await new Promise((r) => setTimeout(r, 30))
    expect(runDeepChapterGeneration).not.toHaveBeenCalled()
  })

  it("深章回调全集：空思考被过滤、长文本截断、共识轨迹进通道", async () => {
    const passGate = { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 0 }
    let releaseDeep!: () => void
    const deepGate = new Promise<void>((resolve) => {
      releaseDeep = resolve
    })
    runDeepChapterGeneration.mockImplementationOnce(
      async (
        _input: unknown,
        callbacks?: { onThinking?: (s: string) => void },
        _u?: unknown,
        _signal?: AbortSignal,
        onTrace?: (t: { seatCount: number; debateRounds: number; winner: string }) => void,
      ) => {
        // 与 deepStartAt 拉开毫秒差：deepLastProgressAt 取「> 起点」的严格大于分支
        await new Promise((r) => setTimeout(r, 5))
        callbacks?.onThinking?.("   ")
        callbacks?.onThinking?.(`y${"y".repeat(300)}`)
        onTrace?.({ seatCount: 3, debateRounds: 2, winner: "共识A" })
        // 挂起：让进展在 deepRunning=true 时先渲染一帧
        await deepGate
        return {
          finalContent: "深章正文片段",
          taskBrief: "tb",
          draftContent: "dc",
          reviewResults: [],
          revised: false,
          decisionGates: { consistency: passGate, anti_ai: passGate, quality: passGate, overall: "pass" },
          manualReviewRequired: false,
          retryCount: 0,
          partial: false,
          partialReason: null,
        }
      },
    )
    render(<MainControlView />)
    fireEvent.click(screen.getByTestId("main-control-deep-run"))
    // 深章仍在跑时，进展已进同一条 activities 通道
    await waitFor(() =>
      expect(screen.getAllByTestId("main-control-activity-stage_output")).toHaveLength(1),
    )
    expect(screen.getByTestId("main-control-activity-analysis").textContent).toContain("共识A")
    releaseDeep()
    await waitFor(() => expect(screen.getByTestId("main-control-deep-output")).toBeTruthy())
    // 空思考被过滤：只有一条 stage_output
    const stages = screen.getAllByTestId("main-control-activity-stage_output")
    expect(stages).toHaveLength(1)
    // 长文本截断到 240 字 + 省略号（卡片含标题，共 301 字原文不可能完整出现）
    expect(stages[0].textContent?.endsWith("…")).toBe(true)
    expect(stages[0].textContent).not.toContain("y".repeat(250))
    // 共识轨迹进同一条通道
    expect(screen.getByTestId("main-control-activity-analysis").textContent).toContain("共识A")
  })

  it("深章运行中中止：已取消态而非失败", async () => {
    let rejectDeep!: (e: Error) => void
    runDeepChapterGeneration.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectDeep = reject
        }),
    )
    render(<MainControlView />)
    fireEvent.click(screen.getByTestId("main-control-deep-run"))
    await waitFor(() => expect(screen.getByTestId("main-control-stop")).toBeTruthy())
    fireEvent.click(screen.getByTestId("main-control-stop"))
    rejectDeep(new Error("abort"))
    await waitFor(() => expect(screen.getByTestId("main-control-cancelled")).toBeTruthy())
    expect(screen.queryByTestId("main-control-error")).toBeNull()
  })

  it("心跳 tick：运行 10 秒后已运行秒数推进", async () => {
    // 假时钟必须在运行开始前启用，否则 setInterval 落到真时钟上 advance 不到
    vi.useFakeTimers()
    try {
      runMainControlAgent.mockImplementationOnce(() => new Promise(() => {}))
      render(<MainControlView />)
      fireEvent.change(screen.getByTestId("main-control-goal"), { target: { value: "任意目标" } })
      fireEvent.click(screen.getByTestId("main-control-run"))
      expect(screen.getByTestId("main-control-stop")).toBeTruthy()
      expect(screen.getByTestId("main-control-elapsed").textContent).toContain("0")
      act(() => {
        vi.advanceTimersByTime(10_000)
      })
      expect(screen.getByTestId("main-control-elapsed").textContent).toContain("10")
    } finally {
      vi.useRealTimers()
    }
  })

  it("轨迹条目可收起：二次点击后原始证据消失", async () => {
    runMainControlAgent.mockResolvedValueOnce({
      ok: true,
      finalText: "完成",
      roundsUsed: 1,
      steps: [
        {
          callId: "c1",
          name: "read_chapter",
          params: { name: "第12章" },
          status: "done",
          result: "第12章正文全文……",
          at: 1000,
          finishedAt: 1420,
        },
      ],
      drafts: [],
    })
    render(<MainControlView />)
    fireEvent.change(screen.getByTestId("main-control-goal"), { target: { value: "读第12章" } })
    fireEvent.click(screen.getByTestId("main-control-run"))
    await waitFor(() =>
      expect(screen.getByTestId("main-control-trace-toggle-read_chapter")).toBeTruthy(),
    )
    fireEvent.click(screen.getByTestId("main-control-trace-toggle-read_chapter"))
    await waitFor(() =>
      expect(screen.getByTestId("main-control-trace-raw-read_chapter")).toBeTruthy(),
    )
    fireEvent.click(screen.getByTestId("main-control-trace-toggle-read_chapter"))
    await waitFor(() =>
      expect(screen.queryByTestId("main-control-trace-raw-read_chapter")).toBeNull(),
    )
  })
})

describe("MainControlView 分支覆盖补齐（20261105-ralph-coverage-100）", () => {
  it("corrupt 快照缺 reason 回退 read_failed（123 行 ??）", async () => {
    loadTraceSnapshot.mockResolvedValue({ status: "corrupt" })
    render(<MainControlView />)
    await waitFor(() =>
      expect(screen.getByTestId("main-control-trace-corrupt")).toBeTruthy(),
    )
    expect(screen.getByTestId("main-control-trace-corrupt").textContent).toContain("读不出来")
  })

  it("第0章不被认作有效章号（156 行 value>0 false）", async () => {
    const passGate = { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 0 }
    runDeepChapterGeneration.mockResolvedValue({
      finalContent: "深章正文片段",
      taskBrief: "任务书",
      draftContent: "草稿正文",
      reviewResults: [],
      revised: false,
      decisionGates: { consistency: passGate, anti_ai: passGate, quality: passGate, overall: "pass" },
      manualReviewRequired: false,
      retryCount: 0,
      partial: false,
      partialReason: null,
    })
    render(<MainControlView />)
    fireEvent.change(screen.getByTestId("main-control-goal"), { target: { value: "第0章 测试" } })
    fireEvent.click(screen.getByTestId("main-control-deep-run"))
    await waitFor(() => expect(runDeepChapterGeneration).toHaveBeenCalledTimes(1))
    const [input] = runDeepChapterGeneration.mock.calls[0] as [{ chapterNumber?: number }]
    // 第0章非法 → parseChapterNumber 回退 undefined，输入不带有效章号
    expect(input.chapterNumber).toBeUndefined()
  })

  it("回放快照缺 ok 字段渲染未知态（347 行 :unknown）", async () => {
    loadTraceSnapshot.mockResolvedValue({
      fileVersion: 2,
      goal: "上次目标",
      savedAt: 1700000000000,
      roundsUsed: 2,
      finalText: "终稿",
      entries: [],
      activities: [],
    })
    render(<MainControlView />)
    await waitFor(() =>
      expect(screen.getByTestId("main-control-activities-empty").textContent).toContain("快照里没有阶段事件"),
    )
    expect(screen.getByTestId("main-control-goal")).toBeTruthy()
  })
})

describe("MainControlView P0-04 切页保活与产出闭环操作", () => {
  it("同项目卸载再挂载保留深章产出；切换项目后立即清零", async () => {
    const passGate = { status: "passed" as const, verdict: "pass" as const, findings: [], repair_suggestions: [], retry_count: 0 }
    runDeepChapterGeneration.mockResolvedValueOnce({
      finalContent: "切页保活的正文内容",
      taskBrief: "任务书",
      draftContent: "切页保活的正文内容",
      reviewResults: [],
      revised: false,
      finalConsistencyReviewed: true,
      decisionGates: { consistency: passGate, anti_ai: passGate, quality: passGate, overall: "pass" },
      manualReviewRequired: false,
      retryCount: 0,
      partial: false,
      partialReason: null,
    })

    const first = render(<MainControlView />)
    fireEvent.change(screen.getByTestId("main-control-goal"), { target: { value: "写第7章" } })
    fireEvent.click(screen.getByTestId("main-control-deep-run"))
    await waitFor(() => expect(screen.getByTestId("main-control-deep-output")).toBeTruthy())
    first.unmount()

    // 同项目重挂载 → 产出仍在
    const second = render(<MainControlView />)
    expect(screen.getByTestId("main-control-deep-output").textContent).toContain("切页保活的正文内容")

    // 切换项目 → 产出立即清零
    wikiState.project = { id: "p2", path: "/proj-other" }
    second.rerender(<MainControlView />)
    await waitFor(() => expect(screen.queryByTestId("main-control-deep-output")).toBeNull())
  })

  it("深章完成后幂等自动按真实门控落盘一次（绝不伪造 passed / 绝不调 adoptMainControlDraft），锁定重复保存并支持一键直达收草稿页签", async () => {
    const writeText = vi.fn(async () => {})
    Object.defineProperty(globalThis.navigator, "clipboard", {
      value: { writeText },
      configurable: true,
      writable: true,
    })
    const failGate = {
      status: "failed" as const,
      verdict: "fail" as const,
      findings: [
        {
          severity: "error" as const,
          type: "timeline_consistency",
          message: "时间线矛盾",
          evidence: "",
          relatedMemory: "",
          suggestion: "改为次日清晨",
        },
      ],
      repair_suggestions: ["改为次日清晨"],
      retry_count: 1,
    }
    const passGate = { status: "passed" as const, verdict: "pass" as const, findings: [], repair_suggestions: [], retry_count: 0 }
    runDeepChapterGeneration.mockResolvedValueOnce({
      finalContent: "需要复核的深章正文",
      taskBrief: "任务书",
      draftContent: "需要复核的深章正文",
      reviewResults: failGate.findings,
      revised: false,
      finalConsistencyReviewed: false,
      decisionGates: { consistency: failGate, anti_ai: passGate, quality: passGate, overall: "fail" },
      manualReviewRequired: false,
      retryCount: 1,
      partial: false,
      partialReason: null,
    })
    writeDraft.mockResolvedValueOnce({ id: "draft_real_1" })

    const view = render(<MainControlView />)
    fireEvent.change(screen.getByTestId("main-control-goal"), { target: { value: "写第8章" } })
    fireEvent.click(screen.getByTestId("main-control-deep-run"))
    await waitFor(() => expect(screen.getByTestId("main-control-deep-output")).toBeTruthy())

    // 完成后自动落 .qm-drafts/ 一次，按真实失败门控落 blocked，绝不伪造 passed、绝不调 adoptMainControlDraft
    await waitFor(() => expect(writeDraft).toHaveBeenCalledTimes(1))
    expect(writeDraft).toHaveBeenCalledWith(
      "/proj",
      "第8章",
      "需要复核的深章正文",
      { partial: false, adoptionGate: "blocked", sourceConversationId: "main-control:deep-chapter" },
    )
    expect(adoptMainControlDraft).not.toHaveBeenCalled()
    expect(bumpDataVersion).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId("main-control-deep-save-status").textContent).toContain("draft_real_1")

    // 已保存后锁定手动保存按钮，重复点击不得再触发 writeDraft
    const saveBtn = screen.getByTestId("main-control-deep-save-draft") as HTMLButtonElement
    expect(saveBtn.disabled).toBe(true)
    fireEvent.click(saveBtn)
    expect(writeDraft).toHaveBeenCalledTimes(1)

    // 复制全文
    fireEvent.click(screen.getByTestId("main-control-deep-copy"))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("需要复核的深章正文"))

    // 展开门控明细（P0 > P1 > P2）
    fireEvent.click(screen.getByTestId("main-control-deep-gates-toggle"))
    const panel = screen.getByTestId("main-control-deep-gates-panel")
    expect(panel.textContent).toContain("时间线矛盾")
    expect(panel.textContent).toContain("改为次日清晨")

    // 一键跳转至「收草稿」页签
    fireEvent.click(screen.getByTestId("main-control-deep-goto-drafts"))
    expect(screen.getByTestId("main-control-tab-drafts").getAttribute("aria-selected")).toBe("true")

    // 同项目切页重挂载仍保持已保存锁，不重复调用 writeDraft
    view.unmount()
    render(<MainControlView />)
    expect((screen.getByTestId("main-control-deep-save-draft") as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByTestId("main-control-deep-goto-drafts")).toBeTruthy()
    expect(writeDraft).toHaveBeenCalledTimes(1)
  })

  it("自动存草稿失败时保留深章正文并解锁手动重试按钮，重试成功后锁定并展示直达草稿箱入口", async () => {
    const passGate = { status: "passed" as const, verdict: "pass" as const, findings: [], repair_suggestions: [], retry_count: 0 }
    runDeepChapterGeneration.mockResolvedValueOnce({
      finalContent: "自动保存失败但正文需保留",
      taskBrief: "任务书",
      draftContent: "自动保存失败但正文需保留",
      reviewResults: [],
      revised: false,
      finalConsistencyReviewed: true,
      decisionGates: { consistency: passGate, anti_ai: passGate, quality: passGate, overall: "pass" },
      manualReviewRequired: false,
      retryCount: 0,
      partial: false,
      partialReason: null,
    })
    writeDraft
      .mockRejectedValueOnce(new Error("ENOSPC: disk full"))
      .mockResolvedValueOnce({ id: "draft_retry_ok" })

    render(<MainControlView />)
    fireEvent.change(screen.getByTestId("main-control-goal"), { target: { value: "写第9章" } })
    fireEvent.click(screen.getByTestId("main-control-deep-run"))

    await waitFor(() => expect(screen.getByTestId("main-control-deep-output")).toBeTruthy())
    await waitFor(() => {
      const status = screen.getByTestId("main-control-deep-save-status")
      expect(status.getAttribute("role")).toBe("alert")
      expect(status.textContent).toContain("ENOSPC: disk full")
    })
    expect(screen.getByTestId("main-control-deep-output").textContent).toContain("自动保存失败但正文需保留")
    expect(screen.queryByTestId("main-control-deep-goto-drafts")).toBeNull()

    // 手动重试按钮解锁
    const retryBtn = screen.getByTestId("main-control-deep-save-draft") as HTMLButtonElement
    expect(retryBtn.disabled).toBe(false)
    fireEvent.click(retryBtn)

    await waitFor(() => {
      expect(screen.getByTestId("main-control-deep-save-status").textContent).toContain("draft_retry_ok")
    })
    expect(writeDraft).toHaveBeenCalledTimes(2)
    expect(bumpDataVersion).toHaveBeenCalledTimes(1)
    expect((screen.getByTestId("main-control-deep-save-draft") as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByTestId("main-control-deep-goto-drafts")).toBeTruthy()
    expect(adoptMainControlDraft).not.toHaveBeenCalled()
  })
})

describe("TASK-008：主控顶部自治启动条（Campaign + Incubator）与 4 个 Tab 契约", () => {
  it("顶部渲染 Campaign 与 Incubator 启动按钮且保持原有 4 个 role=tab 完整不变", () => {
    render(<MainControlView />)
    expect(screen.getByTestId("main-control-launch-campaign")).toBeTruthy()
    expect(screen.getByTestId("main-control-launch-incubator")).toBeTruthy()
    const tabs = screen.getAllByRole("tab")
    expect(tabs).toHaveLength(4)
    expect(tabs.map((el) => el.getAttribute("data-testid"))).toEqual([
      "main-control-tab-run",
      "main-control-tab-drafts",
      "main-control-tab-context",
      "main-control-tab-live",
    ])

    fireEvent.click(screen.getByTestId("main-control-launch-campaign"))
    expect(screen.getByTestId("main-control-campaign-dialog").getAttribute("data-open")).toBe("true")
    fireEvent.click(screen.getByTestId("main-control-launch-incubator"))
    expect(screen.getByTestId("main-control-incubator-dialog").getAttribute("data-open")).toBe("true")
  })

  it("经 Ctrl+K 预设 pendingLaunchDialog 后切入主控立即弹出对应自治弹窗", async () => {
    useMainControlRuntimeStore.getState().requestLaunchDialog("incubator")
    render(<MainControlView />)
    await waitFor(() => {
      expect(screen.getByTestId("main-control-incubator-dialog").getAttribute("data-open")).toBe("true")
    })
    expect(useMainControlRuntimeStore.getState().pendingLaunchDialog).toBeNull()
  })

  it("project=null 时顶部自治启动按钮禁用且不崩溃", () => {
    wikiState.project = null
    render(<MainControlView />)
    expect((screen.getByTestId("main-control-launch-campaign") as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId("main-control-launch-incubator") as HTMLButtonElement).disabled).toBe(true)
  })
})

describe("TASK-003：MainControlView 通过 intentToolMask 委托主控派生固定意图掩码", () => {
  it("向 runMainControlAgent 传递 intentToolMask: true 且不直接传递 enabledToolNames（避免越界深层导入）", async () => {
    runMainControlAgent.mockResolvedValue({
      ok: true,
      finalText: "完成",
      roundsUsed: 1,
      steps: [],
      drafts: [],
    })

    render(<MainControlView />)

    fireEvent.change(screen.getByTestId("main-control-goal"), { target: { value: "审稿第 3 章" } })
    fireEvent.click(screen.getByTestId("main-control-run"))
    await waitFor(() => expect(runMainControlAgent).toHaveBeenCalledTimes(1))
    const call1 = runMainControlAgent.mock.calls[0]?.[0] as Record<string, unknown>
    expect(call1).toEqual(expect.objectContaining({ intentToolMask: true }))
    expect(call1).not.toHaveProperty("enabledToolNames")

    fireEvent.change(screen.getByTestId("main-control-goal"), { target: { value: "写第 5 章" } })
    fireEvent.click(screen.getByTestId("main-control-run"))
    await waitFor(() => expect(runMainControlAgent).toHaveBeenCalledTimes(2))
    const call2 = runMainControlAgent.mock.calls[1]?.[0] as Record<string, unknown>
    expect(call2).toEqual(expect.objectContaining({ intentToolMask: true }))
    expect(call2).not.toHaveProperty("enabledToolNames")
  })
})

describe("TASK-002：confirm 步骤状态渲染、批准/拒绝交互与中止收缩", () => {
  it("渲染 approval_required 预览与确认/拒绝按钮，点击批准转为 done 并触发数据版本刷新", async () => {
    bumpDataVersion.mockClear()
    const approveToolCall = vi.fn(async (callId: string) => ({
      ok: true,
      approved: true,
      step: {
        callId,
        name: "write_chapter",
        params: { name: "第6章" },
        status: "done" as const,
        result: "草稿ID: draft_6\n字数：200字",
        at: 100,
        finishedAt: 200,
      },
      drafts: [{ id: "draft_6", chapterName: "第6章", words: 200 }],
    }))
    const rejectToolCall = vi.fn(() => true)

    runMainControlAgent.mockImplementation(async ({ onStep }: { onStep?: (s: unknown) => void }) => {
      const pendingStep = {
        callId: "call_w6",
        name: "write_chapter",
        params: { name: "第6章" },
        status: "approval_required",
        preview: "即将写入草稿「第6章」（200 字）",
        result: "尚未执行",
        at: 100,
        finishedAt: 120,
      }
      onStep?.(pendingStep)
      return {
        ok: true,
        finalText: "请确认写入第6章草稿",
        roundsUsed: 1,
        steps: [pendingStep],
        drafts: [],
        approveToolCall,
        rejectToolCall,
      }
    })

    render(<MainControlView />)
    fireEvent.change(screen.getByTestId("main-control-goal"), { target: { value: "写第 6 章" } })
    fireEvent.click(screen.getByTestId("main-control-run"))

    await waitFor(() => expect(screen.getByTestId("main-control-step-status-call_w6")).toBeTruthy())
    expect(screen.getByTestId("main-control-step-status-call_w6").getAttribute("data-status")).toBe("approval_required")
    expect(screen.getByTestId("main-control-trace-status-call_w6").getAttribute("data-status")).toBe("approval_required")
    expect(screen.getByTestId("main-control-step-approval-call_w6").textContent).toContain("即将写入草稿「第6章」")
    expect(screen.getByTestId("main-control-stop")).toBeTruthy()
    const snapshotCallsBeforeApprove = saveTraceSnapshot.mock.calls.length

    fireEvent.click(screen.getByTestId("main-control-step-approve-call_w6"))
    await waitFor(() => expect(approveToolCall).toHaveBeenCalledWith("call_w6", expect.any(AbortSignal)))
    await waitFor(() =>
      expect(screen.getByTestId("main-control-step-status-call_w6").getAttribute("data-status")).toBe("done"),
    )
    expect(screen.getByTestId("main-control-trace-status-call_w6").getAttribute("data-status")).toBe("done")
    expect(saveTraceSnapshot.mock.calls.length).toBeGreaterThan(snapshotCallsBeforeApprove)
    expect(bumpDataVersion).toHaveBeenCalledTimes(1)
  })

  it("点击拒绝按钮或点击停止中止待确认步骤均将其状态设为 cancelled（不伪装 done）", async () => {
    const rejectToolCall = vi.fn(() => true)

    runMainControlAgent.mockImplementation(async ({ onStep }: { onStep?: (s: unknown) => void }) => {
      const stepReject = {
        callId: "call_rej",
        name: "write_chapter",
        params: { name: "第7章" },
        status: "approval_required",
        preview: "预览7",
        at: 10,
      }
      const stepStop = {
        callId: "call_stop",
        name: "write_outline_node",
        params: { id: "o1" },
        status: "approval_required",
        preview: "预览大纲",
        at: 20,
      }
      onStep?.(stepReject)
      onStep?.(stepStop)
      return {
        ok: true,
        finalText: "等待确认",
        roundsUsed: 1,
        steps: [stepReject, stepStop],
        drafts: [],
        approveToolCall: vi.fn(),
        rejectToolCall,
      }
    })

    render(<MainControlView />)
    fireEvent.change(screen.getByTestId("main-control-goal"), { target: { value: "写第 7 章" } })
    fireEvent.click(screen.getByTestId("main-control-run"))

    await waitFor(() => expect(screen.getByTestId("main-control-step-reject-call_rej")).toBeTruthy())
    const snapshotCallsInitial = saveTraceSnapshot.mock.calls.length
    fireEvent.click(screen.getByTestId("main-control-step-reject-call_rej"))
    expect(rejectToolCall).toHaveBeenCalledWith("call_rej", expect.any(String))
    expect(screen.getByTestId("main-control-step-status-call_rej").getAttribute("data-status")).toBe("cancelled")
    expect(screen.getByTestId("main-control-trace-status-call_rej").getAttribute("data-status")).toBe("cancelled")
    expect(saveTraceSnapshot.mock.calls.length).toBeGreaterThan(snapshotCallsInitial)

    // 另一待确认步骤仍在，stop 按钮仍可点；点击停止将其一并收缩为 cancelled
    const snapshotCallsAfterReject = saveTraceSnapshot.mock.calls.length
    expect(screen.getByTestId("main-control-stop")).toBeTruthy()
    fireEvent.click(screen.getByTestId("main-control-stop"))
    expect(rejectToolCall).toHaveBeenCalledWith("call_stop", expect.any(String))
    expect(screen.getByTestId("main-control-step-status-call_stop").getAttribute("data-status")).toBe("cancelled")
    expect(screen.getByTestId("main-control-trace-status-call_stop").getAttribute("data-status")).toBe("cancelled")
    expect(saveTraceSnapshot.mock.calls.length).toBeGreaterThan(snapshotCallsAfterReject)
  })

  it("[UI-observable] STD-009：多步审批流程批完首步时其余步骤仍待批且快照不提前置 ok=true，全批完后转 ok=true", async () => {
    const step1 = {
      callId: "call_step_1",
      name: "write_chapter",
      params: { name: "第1章" },
      status: "approval_required" as const,
      preview: "第一步草稿预览",
      result: "尚未执行",
      at: 100,
      finishedAt: 110,
    }
    const step2 = {
      callId: "call_step_2",
      name: "write_chapter",
      params: { name: "第2章" },
      status: "approval_required" as const,
      preview: "第二步草稿预览",
      result: "尚未执行",
      at: 120,
      finishedAt: 130,
    }
    const approveToolCall = vi.fn(async (callId: string) => {
      if (callId === "call_step_1") {
        return {
          ok: true,
          approved: true,
          step: { ...step1, status: "done" as const, result: "第一步已落盘", finishedAt: 200 },
          drafts: [],
        }
      }
      return {
        ok: true,
        approved: true,
        step: { ...step2, status: "done" as const, result: "第二步已落盘", finishedAt: 300 },
        drafts: [{ id: "draft_s2", chapterName: "第2章", words: 120 }],
      }
    })

    runMainControlAgent.mockImplementationOnce(async ({ onStep }: { onStep?: (s: unknown) => void }) => {
      onStep?.(step1)
      onStep?.(step2)
      return {
        ok: true,
        finalText: "等待确认两步写入",
        roundsUsed: 1,
        steps: [step1, step2],
        drafts: [],
        approveToolCall,
        rejectToolCall: vi.fn(() => true),
      }
    })

    render(<MainControlView />)
    fireEvent.change(screen.getByTestId("main-control-goal"), { target: { value: "写两章草稿" } })
    fireEvent.click(screen.getByTestId("main-control-run"))

    await waitFor(() => {
      expect(screen.getByTestId("main-control-step-approval-call_step_1")).toBeTruthy()
      expect(screen.getByTestId("main-control-step-approval-call_step_2")).toBeTruthy()
    })
    expect(screen.getByTestId("main-control-stop")).toBeTruthy()
    expect(screen.queryByTestId("main-control-run")).toBeNull()
    expect(screen.getByTestId("main-control-trace-status-call_step_1").getAttribute("data-status")).toBe("approval_required")
    expect(screen.getByTestId("main-control-trace-status-call_step_2").getAttribute("data-status")).toBe("approval_required")
    const initialSnap = saveTraceSnapshot.mock.calls[
      saveTraceSnapshot.mock.calls.length - 1
    ]?.[1] as { ok?: boolean }
    expect(initialSnap?.ok).toBe(false)

    const countBeforeFirst = saveTraceSnapshot.mock.calls.length
    fireEvent.click(screen.getByTestId("main-control-step-approve-call_step_1"))
    await waitFor(() => {
      expect(screen.getByTestId("main-control-step-status-call_step_1").getAttribute("data-status")).toBe("done")
      expect(saveTraceSnapshot.mock.calls.length).toBeGreaterThan(countBeforeFirst)
    })
    expect(screen.getByTestId("main-control-trace-status-call_step_1").getAttribute("data-status")).toBe("done")
    expect(screen.queryByTestId("main-control-step-approval-call_step_1")).toBeNull()
    expect(
      screen.getByTestId("main-control-step-status-call_step_2").getAttribute("data-status"),
    ).toBe("approval_required")
    expect(
      screen.getByTestId("main-control-trace-status-call_step_2").getAttribute("data-status"),
    ).toBe("approval_required")
    expect(screen.getByTestId("main-control-stop")).toBeTruthy()
    expect(screen.queryByTestId("main-control-run")).toBeNull()
    const afterFirstSnap = saveTraceSnapshot.mock.calls[
      saveTraceSnapshot.mock.calls.length - 1
    ]?.[1] as { ok?: boolean }
    expect(afterFirstSnap?.ok).toBe(false)

    const countBeforeSecond = saveTraceSnapshot.mock.calls.length
    fireEvent.click(screen.getByTestId("main-control-step-approve-call_step_2"))
    await waitFor(() => {
      expect(screen.getByTestId("main-control-step-status-call_step_2").getAttribute("data-status")).toBe("done")
      expect(saveTraceSnapshot.mock.calls.length).toBeGreaterThan(countBeforeSecond)
    })
    expect(screen.getByTestId("main-control-trace-status-call_step_2").getAttribute("data-status")).toBe("done")
    expect(screen.queryByTestId("main-control-step-approval-call_step_2")).toBeNull()
    expect(screen.getByTestId("main-control-run")).toBeTruthy()
    expect(screen.queryByTestId("main-control-stop")).toBeNull()
    fireEvent.click(screen.getByTestId("main-control-tab-drafts"))
    expect(screen.getByTestId("main-control-drafts").textContent).toContain("第2章")
    const afterSecondSnap = saveTraceSnapshot.mock.calls[
      saveTraceSnapshot.mock.calls.length - 1
    ]?.[1] as { ok?: boolean }
    expect(afterSecondSnap?.ok).toBe(true)
  })

  it("[UI-observable] STD-009：存在另一 running 步骤时，批完待确认步骤后快照仍保持 ok=false", async () => {
    const pendingStep = {
      callId: "call_confirm_run",
      name: "write_chapter",
      params: { name: "第3章" },
      status: "approval_required" as const,
      preview: "待确认草稿",
      result: "尚未执行",
      at: 100,
    }
    const runningStep = {
      callId: "call_bg_running",
      name: "read_chapter",
      params: { name: "第2章" },
      status: "running" as const,
      result: "",
      at: 110,
    }
    const approveToolCall = vi.fn(async () => ({
      ok: true,
      approved: true,
      step: { ...pendingStep, status: "done" as const, result: "已落盘", finishedAt: 200 },
      drafts: [{ id: "draft_s3", chapterName: "第3章", words: 150 }],
    }))

    runMainControlAgent.mockImplementationOnce(async () => ({
      ok: true,
      finalText: "执行中",
      roundsUsed: 1,
      steps: [pendingStep, runningStep],
      drafts: [],
      approveToolCall,
      rejectToolCall: vi.fn(() => true),
    }))

    render(<MainControlView />)
    fireEvent.change(screen.getByTestId("main-control-goal"), { target: { value: "并发校验" } })
    fireEvent.click(screen.getByTestId("main-control-run"))

    await waitFor(() => {
      expect(screen.getByTestId("main-control-step-approve-call_confirm_run")).toBeTruthy()
    })
    const callsBeforeApprove = saveTraceSnapshot.mock.calls.length
    fireEvent.click(screen.getByTestId("main-control-step-approve-call_confirm_run"))
    await waitFor(() => {
      expect(screen.getByTestId("main-control-step-status-call_confirm_run").getAttribute("data-status")).toBe("done")
      expect(saveTraceSnapshot.mock.calls.length).toBeGreaterThan(callsBeforeApprove)
    })
    const snap = saveTraceSnapshot.mock.calls[saveTraceSnapshot.mock.calls.length - 1]?.[1] as { ok?: boolean }
    expect(snap?.ok).toBe(false)
  })

  it("异步批准执行期间保持 Stop 按钮不回切 Run，且重新执行时清除上次取消横幅", async () => {
    let resolveApprove: ((v: unknown) => void) | undefined
    const approveToolCall = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveApprove = resolve
        }),
    )

    let runCount = 0
    runMainControlAgent.mockImplementation(
      async ({ onStep, signal }: { onStep?: (s: unknown) => void; signal?: AbortSignal }) => {
        runCount += 1
        if (runCount === 1) {
          const step = {
            callId: "call_async",
            name: "write_chapter",
            params: { name: "第8章" },
            status: "approval_required",
            preview: "即将写入第8章",
            at: 100,
          }
          onStep?.(step)
          return {
            ok: true,
            finalText: "",
            steps: [step],
            drafts: [],
            roundsUsed: 1,
            approveToolCall,
            rejectToolCall: vi.fn(() => true),
          }
        }
        if (runCount === 2) {
          return new Promise((resolve) => {
            const finish = () => {
              resolve({
                ok: false,
                finalText: "",
                steps: [],
                drafts: [],
                roundsUsed: 1,
                error: "已中止",
              })
            }
            if (signal?.aborted) {
              finish()
              return
            }
            signal?.addEventListener("abort", finish, { once: true })
          })
        }
      return {
        ok: true,
        finalText: "第三轮完成",
        steps: [],
        drafts: [],
        roundsUsed: 1,
      }
    })

    render(<MainControlView />)
    fireEvent.change(screen.getByTestId("main-control-goal"), { target: { value: "写第 8 章" } })
    fireEvent.click(screen.getByTestId("main-control-run"))

    await waitFor(() => expect(screen.getByTestId("main-control-step-approve-call_async")).toBeTruthy())
    fireEvent.click(screen.getByTestId("main-control-step-approve-call_async"))

    // 异步批准期间 busyApprovalCallId !== null，不能闪烁出 Run 按钮
    expect(screen.getByTestId("main-control-stop")).toBeTruthy()
    expect(screen.queryByTestId("main-control-run")).toBeNull()

    resolveApprove?.({
      ok: true,
      approved: true,
      step: {
        callId: "call_async",
        name: "write_chapter",
        params: { name: "第8章" },
        status: "done",
        result: "草稿ID: draft_8",
        at: 100,
        finishedAt: 200,
      },
      drafts: [{ id: "draft_8", chapterName: "第8章", words: 300 }],
    })

    await waitFor(() => expect(screen.getByTestId("main-control-run")).toBeTruthy())
    // 启动第二轮运行并手动点停止产生 cancelled 横幅，再次点 Run 后清除上次取消横幅
    fireEvent.change(screen.getByTestId("main-control-goal"), { target: { value: "第二轮将被中止" } })
    fireEvent.click(screen.getByTestId("main-control-run"))
    await waitFor(() => expect(screen.getByTestId("main-control-stop")).toBeTruthy())
    fireEvent.click(screen.getByTestId("main-control-stop"))
    await waitFor(() => expect(screen.getByTestId("main-control-cancelled")).toBeTruthy())

    fireEvent.change(screen.getByTestId("main-control-goal"), { target: { value: "第三轮任务" } })
    fireEvent.click(screen.getByTestId("main-control-run"))
    await waitFor(() => expect(screen.queryByTestId("main-control-cancelled")).toBeNull())
  })

  it("W2-3: 启动主控传入 enableStage2WriteTools: true，且批准非草稿写工具时仍触发 bumpDataVersion", async () => {
    const stepStage2 = {
      callId: "call_world_2",
      name: "director_upsert_world",
      params: { worldType: "悬疑" },
      status: "approval_required" as const,
      preview: "即将更新世界观蓝图",
      at: 100,
      finishedAt: 110,
    }
    const approveToolCall = vi.fn(async () => ({
      ok: true,
      approved: true,
      step: { ...stepStage2, status: "done" as const, result: "已更新", finishedAt: 200 },
      drafts: [],
    }))
    runMainControlAgent.mockImplementationOnce(async ({ onStep }: { onStep?: (s: unknown) => void }) => {
      onStep?.(stepStage2)
      return {
        ok: true,
        finalText: "等待确认世界观写入",
        roundsUsed: 1,
        steps: [stepStage2],
        drafts: [],
        approveToolCall,
        rejectToolCall: vi.fn(() => true),
      }
    })

    render(<MainControlView />)
    fireEvent.change(screen.getByTestId("main-control-goal"), { target: { value: "更新世界观蓝图" } })
    fireEvent.click(screen.getByTestId("main-control-run"))

    await waitFor(() =>
      expect(runMainControlAgent).toHaveBeenCalledWith(
        expect.objectContaining({ enableStage2WriteTools: true }),
      ),
    )
    await waitFor(() => expect(screen.getByTestId("main-control-step-approve-call_world_2")).toBeTruthy())

    bumpDataVersion.mockClear()
    fireEvent.click(screen.getByTestId("main-control-step-approve-call_world_2"))
    await waitFor(() => expect(approveToolCall).toHaveBeenCalledWith("call_world_2", expect.any(AbortSignal)))
    await waitFor(() => expect(bumpDataVersion).toHaveBeenCalledTimes(1))
  })

  it("[UI-observable] SPEC-W2-03: 订阅 wiki-store.offlineMode 并透传 buildContextOptions.offlineMode 至 runMainControlAgent", async () => {
    runMainControlAgent.mockResolvedValue({
      ok: true,
      finalText: "完成",
      roundsUsed: 1,
      steps: [],
      drafts: [],
    })

    wikiState.offlineMode = false
    render(<MainControlView />)
    fireEvent.change(screen.getByTestId("main-control-goal"), { target: { value: "在线上下文检查" } })
    fireEvent.click(screen.getByTestId("main-control-run"))
    await waitFor(() =>
      expect(runMainControlAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          buildContextOptions: { offlineMode: false },
        }),
      ),
    )

    cleanup()
    useMainControlRuntimeStore.getState().reset()
    runMainControlAgent.mockClear()

    wikiState.offlineMode = true
    render(<MainControlView />)
    fireEvent.change(screen.getByTestId("main-control-goal"), { target: { value: "离线上下文检查" } })
    fireEvent.click(screen.getByTestId("main-control-run"))
    await waitFor(() =>
      expect(runMainControlAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          buildContextOptions: { offlineMode: true },
        }),
      ),
    )
  })

  it("W3-4: 项目生命周期工具默认关闭，显式勾选后透传 enableProjectLifecycleTools 并在确认区展示目标工作区路径", async () => {
    const approveToolCall = vi.fn(async () => ({
      ok: true,
      step: {
        callId: "call_proj_switch_1",
        name: "project_switch",
        params: { path: "D:/Trusted/BookB" },
        status: "done" as const,
        result: "已切换至 D:/Trusted/BookB",
      },
    }))
    runMainControlAgent
      .mockResolvedValueOnce({
        ok: true,
        finalText: "ok",
        roundsUsed: 1,
        steps: [],
        drafts: [],
      })
      .mockResolvedValueOnce({
        ok: false,
        finalText: "",
        roundsUsed: 1,
        steps: [
          {
            callId: "call_proj_switch_1",
            name: "project_switch",
            params: { path: "D:/Trusted/BookB" },
            status: "approval_required" as const,
            preview: "切换并激活项目（需要用户确认后生效）\n目标工作区路径：D:/Trusted/BookB",
          },
        ],
        drafts: [],
        approveToolCall,
        rejectToolCall: vi.fn(),
      })

    render(<MainControlView />)
    const optInToggle = screen.getByTestId("main-control-project-lifecycle-toggle") as HTMLInputElement
    expect(optInToggle.checked).toBe(false)

    // 先不勾选运行一次，确认默认关闭
    fireEvent.change(screen.getByTestId("main-control-goal"), { target: { value: "检查现状" } })
    fireEvent.click(screen.getByTestId("main-control-run"))
    await waitFor(() =>
      expect(runMainControlAgent).toHaveBeenCalledWith(
        expect.objectContaining({ enableProjectLifecycleTools: false }),
      ),
    )

    // 勾选 opt-in 开关后再运行
    runMainControlAgent.mockClear()
    fireEvent.click(optInToggle)
    expect(optInToggle.checked).toBe(true)

    fireEvent.change(screen.getByTestId("main-control-goal"), { target: { value: "切换到 BookB" } })
    fireEvent.click(screen.getByTestId("main-control-run"))
    await waitFor(() =>
      expect(runMainControlAgent).toHaveBeenCalledWith(
        expect.objectContaining({ enableProjectLifecycleTools: true }),
      ),
    )

    const approvalCard = await waitFor(() =>
      screen.getByTestId("main-control-step-approval-call_proj_switch_1"),
    )
    expect(approvalCard.textContent).toContain("D:/Trusted/BookB")
    expect(
      screen.getByTestId("main-control-step-target-workspace-call_proj_switch_1").textContent,
    ).toContain("D:/Trusted/BookB")

    fireEvent.click(screen.getByTestId("main-control-step-approve-call_proj_switch_1"))
    await waitFor(() =>
      expect(approveToolCall).toHaveBeenCalledWith("call_proj_switch_1", expect.any(AbortSignal)),
    )
  })

  it("A-10: userMcpToolsOptIn 开关默认关闭，勾选后向 runMainControlAgent 透传 enableUserMcpTools: true", async () => {
    runMainControlAgent.mockResolvedValue({
      ok: true,
      finalText: "ok",
      roundsUsed: 1,
      steps: [],
      drafts: [],
    })

    render(<MainControlView />)
    const mcpToggle = screen.getByTestId("main-control-user-mcp-toggle") as HTMLInputElement
    expect(mcpToggle.checked).toBe(false)

    fireEvent.change(screen.getByTestId("main-control-goal"), { target: { value: "默认不注入 MCP" } })
    fireEvent.click(screen.getByTestId("main-control-run"))
    await waitFor(() =>
      expect(runMainControlAgent).toHaveBeenCalledWith(
        expect.objectContaining({ enableUserMcpTools: false }),
      ),
    )

    runMainControlAgent.mockClear()
    fireEvent.click(mcpToggle)
    expect(mcpToggle.checked).toBe(true)

    fireEvent.change(screen.getByTestId("main-control-goal"), { target: { value: "启用用户 MCP" } })
    fireEvent.click(screen.getByTestId("main-control-run"))
    await waitFor(() =>
      expect(runMainControlAgent).toHaveBeenCalledWith(
        expect.objectContaining({ enableUserMcpTools: true }),
      ),
    )
  })

  it("TASK-W3-09：MainControlView 在 drafts 页签接入 skipped-no-model 引导并可直达设置与手动快照回填", async () => {
    const sampleDraft = {
      id: "draft_w309",
      chapterName: "第3章 旧梦",
      content: "正文",
      createdAt: 1,
      status: "ready",
    }
    listChapterDrafts.mockResolvedValue([sampleDraft])
    adoptMainControlDraft.mockResolvedValueOnce({
      formalChapterPath: "/proj/wiki/chapters/第3章 旧梦.md",
      ingest: "skipped-no-model",
    })

    render(<MainControlView />)
    fireEvent.click(screen.getByTestId("main-control-tab-drafts"))
    fireEvent.click(await screen.findByTestId("main-control-draft-adopt-draft_w309"))
    fireEvent.click(await screen.findByTestId("main-control-draft-adopt-confirm-accept"))

    expect(await screen.findByTestId("chapter-draft-ingest-guidance")).toBeTruthy()
    const openSettingsBtn = document.getElementById("chapter-draft-open-extract-settings")
    const openIngestBtn = document.getElementById("chapter-draft-open-snapshot-ingest")
    expect(openSettingsBtn).toBeTruthy()
    expect(openIngestBtn).toBeTruthy()

    // 打开手动快照回填弹窗
    fireEvent.click(openIngestBtn!)
    expect(await screen.findByTestId("acp-snapshot-ingest-dialog")).toBeTruthy()
    fireEvent.click(screen.getByTestId("snapshot-ingest-close-btn"))
    expect(screen.queryByTestId("acp-snapshot-ingest-dialog")).toBeNull()

    // 跳转到小说提取模型设置
    fireEvent.click(openSettingsBtn!)
    expect(setActiveSettingsCategory).toHaveBeenCalledWith("novel")
    expect(setActiveView).toHaveBeenCalledWith("settings")
  })

  it("TASK-W3-09 回归：采纳新建章节同步 selectedFile 与 listDirectory 刷新 fileTree，打开快照回填即可选中新章", async () => {
    ;(globalThis as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {}
    try {
      const updatedTree = [
        {
          name: "wiki",
          path: "/proj/wiki",
          is_dir: true,
          children: [
            {
              name: "chapters",
              path: "/proj/wiki/chapters",
              is_dir: true,
              children: [
                {
                  name: "第4章 新篇.md",
                  path: "/proj/wiki/chapters/第4章 新篇.md",
                  is_dir: false,
                },
              ],
            },
          ],
        },
      ]
      listChapterDrafts.mockResolvedValue([
        {
          id: "draft_w309_new",
          chapterName: "第4章 新篇",
          content: "新章正文",
          createdAt: 1,
          status: "ready",
        },
      ])
      adoptMainControlDraft.mockResolvedValueOnce({
        formalChapterPath: "/proj/wiki/chapters/第4章 新篇.md",
        ingest: "skipped-no-model",
      })
      listDirectory.mockResolvedValueOnce(updatedTree)

      const { rerender } = render(<MainControlView />)
      fireEvent.click(screen.getByTestId("main-control-tab-drafts"))
      fireEvent.click(await screen.findByTestId("main-control-draft-adopt-draft_w309_new"))
      fireEvent.click(await screen.findByTestId("main-control-draft-adopt-confirm-accept"))

      await waitFor(() => {
        expect(wikiState.setSelectedFile).toHaveBeenCalledWith("/proj/wiki/chapters/第4章 新篇.md")
        expect(listDirectory).toHaveBeenCalledWith("/proj")
        expect(wikiState.setFileTree).toHaveBeenCalledWith(updatedTree)
      })

      // 模拟 Zustand 订阅刷新后点击手动快照回填，新建章应直接可选且默认选中
      rerender(<MainControlView />)
      const openIngestBtn = document.getElementById("chapter-draft-open-snapshot-ingest")
      expect(openIngestBtn).toBeTruthy()
      fireEvent.click(openIngestBtn!)
      expect(await screen.findByTestId("acp-snapshot-ingest-dialog")).toBeTruthy()
      const chapterSelect = screen.getByTestId("snapshot-ingest-chapter-select") as HTMLSelectElement
      expect(chapterSelect.value).toBe("/proj/wiki/chapters/第4章 新篇.md")
    } finally {
      delete (globalThis as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__
    }
  })

  it("TASK-W3-09 回归：MainControlView 卸载或切换项目后晚到的 listDirectory 不覆盖新项目 fileTree", async () => {
    ;(globalThis as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {}
    try {
      let resolveTreeA!: (tree: unknown[]) => void
      let resolveTreeB!: (tree: unknown[]) => void
      listDirectory
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveTreeA = resolve
            }),
        )
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveTreeB = resolve
            }),
        )

      listChapterDrafts.mockResolvedValue([
        {
          id: "draft_race_1",
          chapterName: "第4章 新篇",
          content: "新章正文",
          createdAt: 1,
          status: "ready",
        },
      ])
      adoptMainControlDraft
        .mockResolvedValueOnce({
          formalChapterPath: "/proj/wiki/chapters/第4章 新篇.md",
          ingest: "skipped-no-model",
        })
        .mockResolvedValueOnce({
          formalChapterPath: "/proj-b/wiki/chapters/第4章 新篇.md",
          ingest: "skipped-no-model",
        })

      // 1) 切项目竞态：listDirectory(/proj) 挂起期间切到 /proj-b
      const { rerender, unmount } = render(<MainControlView />)
      fireEvent.click(screen.getByTestId("main-control-tab-drafts"))
      fireEvent.click(await screen.findByTestId("main-control-draft-adopt-draft_race_1"))
      fireEvent.click(await screen.findByTestId("main-control-draft-adopt-confirm-accept"))
      await waitFor(() => expect(listDirectory).toHaveBeenCalledWith("/proj"))

      wikiState.project = { id: "p2", path: "/proj-b" }
      rerender(<MainControlView />)
      await act(async () => {
        resolveTreeA([{ name: "stale.md", path: "/proj/stale.md", is_dir: false }])
      })
      expect(wikiState.setFileTree).not.toHaveBeenCalled()

      // 2) 卸载竞态：在 /proj-b 发起 listDirectory 后立即卸载
      fireEvent.click(await screen.findByTestId("main-control-draft-adopt-draft_race_1"))
      fireEvent.click(await screen.findByTestId("main-control-draft-adopt-confirm-accept"))
      await waitFor(() => expect(listDirectory).toHaveBeenCalledWith("/proj-b"))
      unmount()
      await act(async () => {
        resolveTreeB([{ name: "stale-b.md", path: "/proj-b/stale-b.md", is_dir: false }])
      })
      expect(wikiState.setFileTree).not.toHaveBeenCalled()
    } finally {
      delete (globalThis as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__
    }
  })

  it("TASK-W3-09 回归：非空项目已有第1章时，采纳新建第4章命中 skipped-no-model 后点开快照回填预选第4章", async () => {
    ;(globalThis as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {}
    try {
      const initialTree = [
        {
          name: "wiki",
          path: "/proj/wiki",
          is_dir: true,
          children: [
            {
              name: "chapters",
              path: "/proj/wiki/chapters",
              is_dir: true,
              children: [
                {
                  name: "ch01.md",
                  path: "/proj/wiki/chapters/ch01.md",
                  is_dir: false,
                },
              ],
            },
          ],
        },
      ]
      const updatedTree = [
        {
          name: "wiki",
          path: "/proj/wiki",
          is_dir: true,
          children: [
            {
              name: "chapters",
              path: "/proj/wiki/chapters",
              is_dir: true,
              children: [
                {
                  name: "ch01.md",
                  path: "/proj/wiki/chapters/ch01.md",
                  is_dir: false,
                },
                {
                  name: "第4章 新篇.md",
                  path: "/proj/wiki/chapters/第4章 新篇.md",
                  is_dir: false,
                },
              ],
            },
          ],
        },
      ]
      wikiState.fileTree = initialTree
      wikiState.selectedFile = "/proj/wiki/chapters/ch01.md"

      listChapterDrafts.mockResolvedValue([
        {
          id: "draft_w309_nonempty_ch4",
          chapterName: "第4章 新篇",
          content: "新章正文",
          createdAt: 1,
          status: "ready",
        },
      ])
      adoptMainControlDraft.mockResolvedValueOnce({
        formalChapterPath: "/proj/wiki/chapters/第4章 新篇.md",
        ingest: "skipped-no-model",
      })
      listDirectory.mockResolvedValueOnce(updatedTree)

      const { rerender } = render(<MainControlView />)
      fireEvent.click(screen.getByTestId("main-control-tab-drafts"))
      fireEvent.click(await screen.findByTestId("main-control-draft-adopt-draft_w309_nonempty_ch4"))
      fireEvent.click(await screen.findByTestId("main-control-draft-adopt-confirm-accept"))

      await waitFor(() => {
        expect(invalidateChapterCache).toHaveBeenCalledWith("/proj")
        expect(wikiState.setSelectedFile).toHaveBeenCalledWith("/proj/wiki/chapters/第4章 新篇.md")
        expect(listDirectory).toHaveBeenCalledWith("/proj")
        expect(wikiState.setFileTree).toHaveBeenCalledWith(updatedTree)
      })

      rerender(<MainControlView />)
      const openIngestBtn = document.getElementById("chapter-draft-open-snapshot-ingest")
      expect(openIngestBtn).toBeTruthy()
      fireEvent.click(openIngestBtn!)
      expect(await screen.findByTestId("acp-snapshot-ingest-dialog")).toBeTruthy()
      const chapterSelect = screen.getByTestId("snapshot-ingest-chapter-select") as HTMLSelectElement
      expect(chapterSelect.value).toBe("/proj/wiki/chapters/第4章 新篇.md")
    } finally {
      delete (globalThis as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__
    }
  })

  it("受控 Antigravity 子智能体工具默认关闭，显式勾选后透传 enableAntigravitySubagentTool 并在确认区展示审核卡片", async () => {
    const approveToolCall = vi.fn(async () => ({
      ok: true,
      step: {
        callId: "call_agy_sub_1",
        name: "delegate_antigravity_subagent",
        params: { task: "审校第 12 章连续性", role: "reviewer" },
        status: "done" as const,
        result: "已返回结构化审校建议",
      },
    }))
    runMainControlAgent
      .mockResolvedValueOnce({
        ok: true,
        finalText: "ok",
        roundsUsed: 1,
        steps: [],
        drafts: [],
      })
      .mockResolvedValueOnce({
        ok: false,
        finalText: "",
        roundsUsed: 1,
        steps: [
          {
            callId: "call_agy_sub_1",
            name: "delegate_antigravity_subagent",
            params: { task: "审校第 12 章连续性", role: "reviewer" },
            status: "approval_required" as const,
            preview: "委派受控 Antigravity 子智能体（需要用户确认后执行）",
          },
        ],
        drafts: [],
        approveToolCall,
        rejectToolCall: vi.fn(),
      })

    render(<MainControlView />)
    const subagentToggle = screen.getByTestId("main-control-antigravity-subagent-toggle") as HTMLInputElement
    expect(subagentToggle.checked).toBe(false)

    fireEvent.change(screen.getByTestId("main-control-goal"), { target: { value: "检查现状" } })
    fireEvent.click(screen.getByTestId("main-control-run"))
    await waitFor(() =>
      expect(runMainControlAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          enableAntigravitySubagentTool: false,
          continueAfterApproval: false,
        }),
      ),
    )

    runMainControlAgent.mockClear()
    fireEvent.click(subagentToggle)
    expect(subagentToggle.checked).toBe(true)

    fireEvent.change(screen.getByTestId("main-control-goal"), { target: { value: "委派审校第 12 章" } })
    fireEvent.click(screen.getByTestId("main-control-run"))
    await waitFor(() =>
      expect(runMainControlAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          enableAntigravitySubagentTool: true,
          continueAfterApproval: true,
        }),
      ),
    )

    const approvalCard = await waitFor(() =>
      screen.getByTestId("main-control-step-approval-call_agy_sub_1"),
    )
    expect(approvalCard.textContent).toContain("委派受控 Antigravity 子智能体")

    fireEvent.click(screen.getByTestId("main-control-step-approve-call_agy_sub_1"))
    await waitFor(() =>
      expect(approveToolCall).toHaveBeenCalledWith("call_agy_sub_1", expect.any(AbortSignal)),
    )
  })

  it("[UI-observable] 批准 delegate_antigravity_subagent 返回 continuationFinalText 后实时渲染续推正文并更新步态与快照", async () => {
    const approveToolCall = vi.fn(async (callId: string, signal?: AbortSignal) => {
      expect(signal).toBeInstanceOf(AbortSignal)
      return {
        ok: true,
        approved: true,
        step: {
          callId,
          name: "delegate_antigravity_subagent",
          params: { task: "审校第 12 章连续性", role: "reviewer" },
          status: "done" as const,
          result: '{"ok":true,"response":"第 3 段存在时间线冲突"}',
          at: 100,
          finishedAt: 220,
        },
        drafts: [],
        continuationFinalText: "## 第 12 章审校汇总\n\n已合并子智能体核查结果：第 3 段存在时间线冲突。",
        continuationRoundsUsed: 2,
        continuationSteps: [
          {
            callId: "call_cont_read_1",
            name: "read_chapter",
            params: { name: "第12章" },
            status: "done" as const,
            result: "章节正文摘录",
            at: 230,
            finishedAt: 250,
          },
        ],
        continuationActivities: [
          {
            id: "act_cont_1",
            stageId: "continuation",
            kind: "analysis" as const,
            title: "续推汇总",
            content: "已汇总第 12 章连续性结论",
            timestamp: 240,
          },
        ],
      }
    })

    runMainControlAgent.mockResolvedValueOnce({
      ok: false,
      finalText: "",
      roundsUsed: 1,
      steps: [
        {
          callId: "call_agy_cont_1",
          name: "delegate_antigravity_subagent",
          params: { task: "审校第 12 章连续性", role: "reviewer" },
          status: "approval_required" as const,
          preview: "委派受控 Antigravity 子智能体（需要用户确认后执行）",
          at: 100,
          finishedAt: 110,
        },
      ],
      drafts: [],
      approveToolCall,
      rejectToolCall: vi.fn(),
    })

    render(<MainControlView enableAntigravitySubagentTool />)
    fireEvent.change(screen.getByTestId("main-control-goal"), { target: { value: "请子智能体审校第 12 章" } })
    fireEvent.click(screen.getByTestId("main-control-run"))

    await waitFor(() =>
      expect(screen.getByTestId("main-control-step-approve-call_agy_cont_1")).toBeTruthy(),
    )

    fireEvent.click(screen.getByTestId("main-control-step-approve-call_agy_cont_1"))
    await waitFor(() =>
      expect(approveToolCall).toHaveBeenCalledWith("call_agy_cont_1", expect.any(AbortSignal)),
    )

    await waitFor(() =>
      expect(screen.getByTestId("main-control-step-status-call_agy_cont_1").getAttribute("data-status")).toBe("done"),
    )
    const finalPanel = await waitFor(() => screen.getByTestId("main-control-final"))
    expect(finalPanel.textContent).toContain("第 12 章审校汇总")
    expect(finalPanel.textContent).toContain("第 3 段存在时间线冲突")
    expect(screen.getByTestId("main-control-step-status-call_cont_read_1").getAttribute("data-status")).toBe("done")

    const latestSnap = saveTraceSnapshot.mock.calls[saveTraceSnapshot.mock.calls.length - 1]?.[1] as {
      ok?: boolean
      finalText?: string
      roundsUsed?: number
      activities?: Array<{ title?: string }>
    }
    expect(latestSnap?.ok).toBe(true)
    expect(latestSnap?.finalText).toContain("第 12 章审校汇总")
    expect(latestSnap?.roundsUsed).toBe(3)
    expect(latestSnap?.activities?.some((a) => a.title === "续推汇总")).toBe(true)
  })

  it("PERF-001：卸载或切换项目时中止挂起的 approveToolCall，并拦截迟到结果落盘", async () => {
    let capturedSignal: AbortSignal | undefined
    let resolveApproval: ((value: unknown) => void) | undefined
    const approveToolCall = vi.fn(
      (_callId: string, signal?: AbortSignal) =>
        new Promise((resolve) => {
          capturedSignal = signal
          resolveApproval = resolve
        }),
    )

    runMainControlAgent.mockResolvedValueOnce({
      ok: false,
      finalText: "",
      roundsUsed: 1,
      steps: [
        {
          callId: "call_unmount_sub",
          name: "delegate_antigravity_subagent",
          params: { task: "审校第 5 章" },
          status: "approval_required" as const,
          preview: "预览子智能体",
        },
      ],
      drafts: [],
      approveToolCall,
      rejectToolCall: vi.fn(),
    })

    const { unmount } = render(<MainControlView enableAntigravitySubagentTool />)
    fireEvent.change(screen.getByTestId("main-control-goal"), { target: { value: "运行卸载中止测试" } })
    fireEvent.click(screen.getByTestId("main-control-run"))

    await waitFor(() =>
      expect(screen.getByTestId("main-control-step-approve-call_unmount_sub")).toBeTruthy(),
    )
    fireEvent.click(screen.getByTestId("main-control-step-approve-call_unmount_sub"))
    await waitFor(() => expect(capturedSignal).toBeInstanceOf(AbortSignal))
    expect(capturedSignal?.aborted).toBe(false)

    saveTraceSnapshot.mockClear()
    bumpDataVersion.mockClear()

    // 卸载后必须立即中止 approveController
    unmount()
    expect(capturedSignal?.aborted).toBe(true)

    // 迟到的 approveToolCall resolve 不得写入快照或刷新数据版本
    await act(async () => {
      resolveApproval?.({
        ok: true,
        approved: true,
        step: {
          callId: "call_unmount_sub",
          name: "delegate_antigravity_subagent",
          params: {},
          status: "done",
          result: "late result",
        },
        drafts: [],
      })
    })
    expect(saveTraceSnapshot).not.toHaveBeenCalled()
    expect(bumpDataVersion).not.toHaveBeenCalled()
  })

  it("CORR-004：approveToolCall 产出的 outcome.activities 与 deepActivities 共同持久化进轨迹快照", async () => {
    const { useMainControlRuntimeStore } = await import("@/stores/main-control-runtime-store")
    const deepController = new AbortController()
    act(() => {
      useMainControlRuntimeStore.getState().syncProject("/proj")
      useMainControlRuntimeStore.getState().beginDeepRun({
        projectPath: "/proj",
        controller: deepController,
      })
      useMainControlRuntimeStore.getState().appendDeepActivity(deepController, {
        id: "deep_act_only_1",
        stageId: "run_chapter_workflow",
        kind: "stage_output",
        title: "深章活动",
        content: "第 1 节草稿完成",
        timestamp: 50,
      })
      useMainControlRuntimeStore.getState().finishDeepRunCancelled(deepController)
    })

    const approveToolCall = vi.fn(async (callId: string) => ({
      ok: true,
      approved: true,
      step: {
        callId,
        name: "delegate_antigravity_subagent",
        params: {},
        status: "done" as const,
        result: '{"ok":true}',
      },
      drafts: [],
      activities: [
        {
          id: "act_confirm_exec_1",
          stageId: "approval",
          kind: "tool_call" as const,
          title: "批准阶段活动",
          content: "子智能体执行完成",
          timestamp: 120,
        },
      ],
    }))

    runMainControlAgent.mockResolvedValueOnce({
      ok: false,
      finalText: "",
      roundsUsed: 1,
      steps: [
        {
          callId: "call_act_1",
          name: "delegate_antigravity_subagent",
          params: {},
          status: "approval_required" as const,
          preview: "预览",
        },
      ],
      drafts: [],
      approveToolCall,
      rejectToolCall: vi.fn(),
    })

    try {
      render(<MainControlView enableAntigravitySubagentTool />)
      fireEvent.change(screen.getByTestId("main-control-goal"), { target: { value: "测试活动快照持久化" } })
      fireEvent.click(screen.getByTestId("main-control-run"))

      await waitFor(() =>
        expect(screen.getByTestId("main-control-step-approve-call_act_1")).toBeTruthy(),
      )
      fireEvent.click(screen.getByTestId("main-control-step-approve-call_act_1"))

      await waitFor(() =>
        expect(screen.getByTestId("main-control-step-status-call_act_1").getAttribute("data-status")).toBe("done"),
      )

      const latestSnap = saveTraceSnapshot.mock.calls[saveTraceSnapshot.mock.calls.length - 1]?.[1] as {
        activities?: Array<{ id?: string; title?: string }>
      }
      expect(latestSnap?.activities?.some((a) => a.title === "批准阶段活动")).toBe(true)
      expect(latestSnap?.activities?.some((a) => a.title === "深章活动")).toBe(true)
    } finally {
      act(() => {
        useMainControlRuntimeStore.getState().reset()
      })
    }
  })
})

describe("REV-MC-01 / REV-MC-02 / REV-002 / REV-003：切项目本地状态隔离与并发竞争保护", () => {
  it("REV-MC-01：已结束运行与待审批卡片在无卸载切项目时立即清空，且允许加载新项目快照并禁止跨项目写快照", async () => {
    const pendingStepA = {
      callId: "call_proj1",
      name: "write_chapter",
      params: { name: "第1章" },
      status: "approval_required" as const,
      preview: "项目A待确认草稿",
      result: "尚未执行",
      at: 100,
      finishedAt: 120,
    }
    runMainControlAgent.mockResolvedValueOnce({
      ok: true,
      finalText: "项目A结论",
      roundsUsed: 1,
      steps: [pendingStepA],
      drafts: [],
      approveToolCall: vi.fn(),
      rejectToolCall: vi.fn(() => true),
    })

    const { rerender } = render(<MainControlView />)
    fireEvent.change(screen.getByTestId("main-control-goal"), { target: { value: "项目A任务" } })
    fireEvent.click(screen.getByTestId("main-control-run"))

    await waitFor(() => expect(screen.getByTestId("main-control-step-status-call_proj1")).toBeTruthy())
    expect(screen.getByTestId("main-control-final").textContent).toContain("项目A结论")
    saveTraceSnapshot.mockClear()

    // 1) 切到无快照的项目 B：项目 A 的待审批卡片 / 结论 / 轨迹 / 输入目标必须立即归零（REV-MC-01 / REV-MC-03）
    wikiState.project = { id: "p2", path: "/proj-other" }
    rerender(<MainControlView />)

    await waitFor(() => expect(loadTraceSnapshot).toHaveBeenCalledWith("/proj-other"))
    expect(screen.queryByTestId("main-control-step-status-call_proj1")).toBeNull()
    expect(screen.queryByTestId("main-control-final")).toBeNull()
    expect(screen.queryByTestId("main-control-trace-status-call_proj1")).toBeNull()
    expect((screen.getByTestId("main-control-goal") as HTMLTextAreaElement).value).toBe("")
    expect(screen.getByTestId("main-control-trace-empty")).toBeTruthy()
    expect(saveTraceSnapshot.mock.calls.filter(([p]) => p === "/proj-other")).toHaveLength(0)

    // 2) 切到已有快照的项目 C：goalRef 已被清零，允许正常回填 C 的快照目标与回放提示
    loadTraceSnapshot.mockImplementation(async (projectPath: string) => {
      if (projectPath === "/proj-third") {
        return {
          status: "ready",
          snapshot: {
            fileVersion: 2 as const,
            goal: "项目C目标",
            savedAt: 1_700_000_000_200,
            ok: true,
            roundsUsed: 2,
            finalText: "项目C历史结论",
            entries: [
              {
                callId: "call_c",
                name: "read_chapter",
                input: '{"name":"第1章"}',
                result: "正文",
                status: "done" as const,
                startedAt: 1,
                finishedAt: 201,
                durationMs: 200,
                title: "读取章节",
                summary: "项目C快照条目",
                details: [],
              },
            ],
            activities: [
              { kind: "stage_output" as const, title: "项目C活动", summary: "C产出", at: 11 },
            ],
          },
        }
      }
      return null
    })
    wikiState.project = { id: "p3", path: "/proj-third" }
    rerender(<MainControlView />)

    await waitFor(() =>
      expect(screen.getByTestId("main-control-final").textContent).toContain("项目C历史结论"),
    )
    expect((screen.getByTestId("main-control-goal") as HTMLTextAreaElement).value).toBe("项目C目标")
    expect(screen.getByTestId("main-control-goal-replay")).toBeTruthy()
    expect(screen.getByTestId("main-control-trace-entry-read_chapter")).toBeTruthy()
    expect(screen.queryByTestId("main-control-step-status-call_proj1")).toBeNull()
    expect(saveTraceSnapshot.mock.calls.filter(([p]) => p === "/proj-third")).toHaveLength(0)

    // 3) 从带回放目标的项目 C 再切到无快照项目 D：goalFromReplay 与回放目标也必须清空
    wikiState.project = { id: "p4", path: "/proj-fourth" }
    rerender(<MainControlView />)

    await waitFor(() => expect(loadTraceSnapshot).toHaveBeenCalledWith("/proj-fourth"))
    expect((screen.getByTestId("main-control-goal") as HTMLTextAreaElement).value).toBe("")
    expect(screen.queryByTestId("main-control-goal-replay")).toBeNull()
  })

  it("REV-MC-01 + REV-003：运行中无卸载切项目立即 abort 原控制器、忽略延迟结果并阻止跨项目写快照", async () => {
    let capturedSignal: AbortSignal | undefined
    let resolveRun!: (value: unknown) => void
    runMainControlAgent.mockImplementationOnce(
      ({ signal }: { signal?: AbortSignal }) =>
        new Promise((resolve) => {
          capturedSignal = signal
          resolveRun = resolve
        }),
    )

    const { rerender } = render(<MainControlView />)
    fireEvent.change(screen.getByTestId("main-control-goal"), { target: { value: "运行中切项目" } })
    fireEvent.click(screen.getByTestId("main-control-run"))

    await waitFor(() => expect(runMainControlAgent).toHaveBeenCalledTimes(1))
    expect(capturedSignal?.aborted).toBe(false)
    expect(screen.getByTestId("main-control-stop")).toBeTruthy()
    saveTraceSnapshot.mockClear()

    // 切项目到 B：必须立刻 abort 原 running controller 并收敛 running 状态
    wikiState.project = { id: "p2", path: "/proj-other" }
    rerender(<MainControlView />)

    await waitFor(() => expect(loadTraceSnapshot).toHaveBeenCalledWith("/proj-other"))
    expect(capturedSignal?.aborted).toBe(true)
    expect(screen.queryByTestId("main-control-stop")).toBeNull()

    // 旧项目 A 的运行在切换后延迟返回：结果与步骤不得污染项目 B UI，也不得写任何快照
    await act(async () => {
      resolveRun({
        ok: true,
        finalText: "项目A延迟完成",
        roundsUsed: 1,
        steps: [
          {
            callId: "call_stale_a",
            name: "read_chapter",
            params: {},
            status: "done",
            at: 100,
            finishedAt: 150,
          },
        ],
        drafts: [],
      })
      await Promise.resolve()
    })

    expect(screen.queryByTestId("main-control-final")).toBeNull()
    expect(screen.queryByTestId("main-control-trace-status-call_stale_a")).toBeNull()
    expect(saveTraceSnapshot).not.toHaveBeenCalled()
  })

  it("REV-MC-02 + REV-003：批准 project_switch 期间发生 projectPath 切换时不中止自身、只写源项目快照并保留新项目轨迹", async () => {
    const switchStep = {
      callId: "call_ps",
      name: "project_switch",
      params: { projectPath: "/proj-other" },
      status: "approval_required" as const,
      preview: "切换到项目 /proj-other",
      result: "尚未执行",
      at: 100,
      finishedAt: 110,
    }
    let approveSignal: AbortSignal | undefined
    let resolveApprove!: (value: unknown) => void
    const approveToolCall = vi.fn(
      (_callId: string, signal?: AbortSignal) =>
        new Promise((resolve) => {
          approveSignal = signal
          resolveApprove = resolve
        }),
    )

    runMainControlAgent.mockResolvedValueOnce({
      ok: true,
      finalText: "请确认切换项目",
      roundsUsed: 1,
      steps: [switchStep],
      drafts: [],
      approveToolCall,
      rejectToolCall: vi.fn(() => true),
    })

    const { rerender } = render(<MainControlView />)
    fireEvent.change(screen.getByTestId("main-control-goal"), { target: { value: "切换项目" } })
    fireEvent.click(screen.getByTestId("main-control-run"))

    await waitFor(() => expect(screen.getByTestId("main-control-step-approve-call_ps")).toBeTruthy())
    fireEvent.click(screen.getByTestId("main-control-step-approve-call_ps"))

    await waitFor(() => expect(approveToolCall).toHaveBeenCalledWith("call_ps", expect.any(AbortSignal)))
    expect(approveSignal?.aborted).toBe(false)

    // 准备项目 B 的回放快照，然后模拟 project_switch 在途切到 /proj-other
    loadTraceSnapshot.mockImplementation(async (projectPath: string) => {
      if (projectPath === "/proj-other") {
        return {
          status: "ready",
          snapshot: {
            fileVersion: 2 as const,
            goal: "项目B目标",
            savedAt: 1_700_000_000_300,
            ok: true,
            roundsUsed: 3,
            finalText: "项目B快照结论",
            entries: [
              {
                callId: "call_b_read",
                name: "read_chapter",
                input: '{"name":"第2章"}',
                result: "正文",
                status: "done" as const,
                startedAt: 1,
                finishedAt: 101,
                durationMs: 100,
                title: "读取章节",
                summary: "项目B条目",
                details: [],
              },
            ],
            activities: [],
          },
        }
      }
      return null
    })
    saveTraceSnapshot.mockClear()

    wikiState.project = { id: "p2", path: "/proj-other" }
    rerender(<MainControlView />)

    // activeApprovalToolRef === "project_switch"，切换后 approveSignal 不被 abort
    await waitFor(() =>
      expect(screen.getByTestId("main-control-final").textContent).toContain("项目B快照结论"),
    )
    expect(approveSignal?.aborted).toBe(false)

    // 完成批准：仅能归档回源项目 /proj，绝不能覆盖 /proj-other 的轨迹或结果
    await act(async () => {
      resolveApprove({
        ok: true,
        approved: true,
        step: {
          ...switchStep,
          status: "done",
          result: "已切换到 /proj-other",
          finishedAt: 220,
        },
        drafts: [],
      })
      await Promise.resolve()
    })

    expect(saveTraceSnapshot).toHaveBeenCalledWith(
      "/proj",
      expect.objectContaining({
        entries: expect.arrayContaining([
          expect.objectContaining({ callId: "call_ps", status: "done" }),
        ]),
      }),
    )
    expect(saveTraceSnapshot.mock.calls.filter(([p]) => p === "/proj-other")).toHaveLength(0)
    expect(screen.getByTestId("main-control-final").textContent).toContain("项目B快照结论")
    expect(screen.getByTestId("main-control-trace-entry-read_chapter")).toBeTruthy()
    expect(screen.queryByTestId("main-control-step-status-call_ps")).toBeNull()
  })

  it("REV-002：同项目点击 stop 后立刻发起第二次 start，首次过期结果不得覆盖第二次运行状态", async () => {
    let resolveFirst!: (value: unknown) => void
    runMainControlAgent
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve
          }),
      )
      .mockResolvedValueOnce({
        ok: true,
        finalText: "第二次运行结论",
        roundsUsed: 1,
        steps: [
          {
            callId: "call_second",
            name: "read_chapter",
            params: {},
            status: "done",
            at: 200,
            finishedAt: 250,
          },
        ],
        drafts: [],
      })

    render(<MainControlView />)
    fireEvent.change(screen.getByTestId("main-control-goal"), { target: { value: "目标1" } })
    fireEvent.click(screen.getByTestId("main-control-run"))

    await waitFor(() => expect(runMainControlAgent).toHaveBeenCalledTimes(1))
    fireEvent.click(screen.getByTestId("main-control-stop"))

    fireEvent.change(screen.getByTestId("main-control-goal"), { target: { value: "目标2" } })
    fireEvent.click(screen.getByTestId("main-control-run"))

    await waitFor(() =>
      expect(screen.getByTestId("main-control-final").textContent).toContain("第二次运行结论"),
    )
    expect(screen.getByTestId("main-control-trace-status-call_second")).toBeTruthy()

    // 首次 controller 过期返回：被 abortRef !== controller 拦截，不得篡改当前界面
    await act(async () => {
      resolveFirst({
        ok: true,
        finalText: "第一次过期结论",
        roundsUsed: 9,
        steps: [
          {
            callId: "call_first_stale",
            name: "write_chapter",
            params: {},
            status: "done",
            at: 100,
            finishedAt: 150,
          },
        ],
        drafts: [],
      })
      await Promise.resolve()
    })

    expect(screen.getByTestId("main-control-final").textContent).toContain("第二次运行结论")
    expect(screen.getByTestId("main-control-final").textContent).not.toContain("第一次过期结论")
    expect(screen.queryByTestId("main-control-trace-status-call_first_stale")).toBeNull()
    expect(screen.getByTestId("main-control-trace-status-call_second")).toBeTruthy()
  })

  it("REV-MC-04：project_create 在途切项目后在新项目点击 stop 仅中止原审批、禁止向新项目写快照且保留新项目回放", async () => {
    const createStep = {
      callId: "call_pc",
      name: "project_create",
      params: { projectPath: "/proj-created" },
      status: "approval_required" as const,
      preview: "创建并切换项目 /proj-created",
      result: "尚未执行",
      at: 100,
      finishedAt: 110,
    }
    let approveSignal: AbortSignal | undefined
    let rejectApprove!: (err: Error) => void
    const approveToolCall = vi.fn(
      (_callId: string, signal?: AbortSignal) =>
        new Promise((_resolve, reject) => {
          approveSignal = signal
          rejectApprove = reject
        }),
    )

    runMainControlAgent.mockResolvedValueOnce({
      ok: true,
      finalText: "请确认创建项目",
      roundsUsed: 1,
      steps: [createStep],
      drafts: [],
      approveToolCall,
      rejectToolCall: vi.fn(() => true),
    })

    const { rerender } = render(<MainControlView />)
    fireEvent.change(screen.getByTestId("main-control-goal"), { target: { value: "创建新项目" } })
    fireEvent.click(screen.getByTestId("main-control-run"))

    await waitFor(() => expect(screen.getByTestId("main-control-step-approve-call_pc")).toBeTruthy())
    fireEvent.click(screen.getByTestId("main-control-step-approve-call_pc"))

    await waitFor(() => expect(approveToolCall).toHaveBeenCalledWith("call_pc", expect.any(AbortSignal)))
    loadTraceSnapshot.mockImplementation(async (projectPath: string) => {
      if (projectPath === "/proj-created") {
        return {
          status: "ready",
          snapshot: {
            fileVersion: 2 as const,
            goal: "新建项目目标",
            savedAt: 1_700_000_000_400,
            ok: true,
            roundsUsed: 1,
            finalText: "新建项目历史结论",
            entries: [
              {
                callId: "call_created_read",
                name: "read_chapter",
                input: "{}",
                result: "ok",
                status: "done" as const,
                startedAt: 1,
                finishedAt: 51,
                durationMs: 50,
                title: "读取章节",
                summary: "新建项目回放",
                details: [],
              },
            ],
            activities: [],
          },
        }
      }
      return null
    })
    saveTraceSnapshot.mockClear()

    wikiState.project = { id: "p_created", path: "/proj-created" }
    rerender(<MainControlView />)

    await waitFor(() =>
      expect(screen.getByTestId("main-control-final").textContent).toContain("新建项目历史结论"),
    )
    // busyApprovalCallId 在途使 stop 按钮在新项目可见；点击 stop 后仅 abort 源批准并阻止写新项目快照
    fireEvent.click(screen.getByTestId("main-control-stop"))
    expect(approveSignal?.aborted).toBe(true)

    await act(async () => {
      rejectApprove(new Error("aborted by stop"))
      await Promise.resolve()
    })

    expect(saveTraceSnapshot).not.toHaveBeenCalled()
    expect(screen.queryByTestId("main-control-error")).toBeNull()
    expect(screen.getByTestId("main-control-final").textContent).toContain("新建项目历史结论")
    expect(screen.getByTestId("main-control-trace-entry-read_chapter")).toBeTruthy()
  })

  it("REV-MC-04：有待拒绝步骤时无卸载切项目不触发旧项目 rejectToolCall 也不写跨项目快照", async () => {
    const rejectToolCall = vi.fn(() => true)
    runMainControlAgent.mockResolvedValueOnce({
      ok: true,
      finalText: "待拒绝步骤",
      roundsUsed: 1,
      steps: [
        {
          callId: "call_rej_guard",
          name: "write_chapter",
          params: { name: "第4章" },
          status: "approval_required" as const,
          preview: "待拒绝",
          result: "尚未执行",
          at: 10,
          finishedAt: 20,
        },
      ],
      drafts: [],
      approveToolCall: vi.fn(),
      rejectToolCall,
    })

    const { rerender } = render(<MainControlView />)
    fireEvent.change(screen.getByTestId("main-control-goal"), { target: { value: "写第4章" } })
    fireEvent.click(screen.getByTestId("main-control-run"))

    await waitFor(() => expect(screen.getByTestId("main-control-step-reject-call_rej_guard")).toBeTruthy())
    saveTraceSnapshot.mockClear()

    wikiState.project = { id: "p2", path: "/proj-other" }
    rerender(<MainControlView />)

    await waitFor(() => expect(loadTraceSnapshot).toHaveBeenCalledWith("/proj-other"))
    expect(screen.queryByTestId("main-control-step-reject-call_rej_guard")).toBeNull()
    expect(rejectToolCall).not.toHaveBeenCalled()
    expect(saveTraceSnapshot).not.toHaveBeenCalled()
  })

  it("REV-MC-05：切项目重置深章提示与门控展开状态，且延迟失败的深章手动保存不得污染新项目 UI", async () => {
    const originalClipboard = navigator.clipboard
    const writeText = vi.fn(async () => {})
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true })

    try {
      const passGate = { status: "passed" as const, verdict: "pass" as const, findings: [], repair_suggestions: [], retry_count: 0 }
      runDeepChapterGeneration.mockResolvedValueOnce({
        finalContent: "项目A深章正文",
        taskBrief: "任务书",
        draftContent: "项目A深章正文",
        reviewResults: [],
        revised: false,
        finalConsistencyReviewed: true,
        decisionGates: { consistency: passGate, anti_ai: passGate, quality: passGate, overall: "pass" },
        manualReviewRequired: false,
        retryCount: 0,
        partial: false,
        partialReason: null,
      })

      let rejectManualRetry!: (err: Error) => void
      writeDraft
        .mockRejectedValueOnce(new Error("auto save busy"))
        .mockImplementationOnce(
          () =>
            new Promise((_resolve, reject) => {
              rejectManualRetry = reject
            }),
        )

      const { rerender } = render(<MainControlView />)
      fireEvent.change(screen.getByTestId("main-control-goal"), { target: { value: "写第8章" } })
      fireEvent.click(screen.getByTestId("main-control-deep-run"))

      await waitFor(() => expect(screen.getByTestId("main-control-deep-output")).toBeTruthy())
      await waitFor(() =>
        expect(screen.getByTestId("main-control-deep-save-status").textContent).toContain("auto save busy"),
      )

      // 触发 copy 提示与展开门控面板，并发起手动重试（挂起中）
      fireEvent.click(screen.getByTestId("main-control-deep-gates-toggle"))
      expect(screen.getByTestId("main-control-deep-gates-panel")).toBeTruthy()
      fireEvent.click(screen.getByTestId("main-control-deep-copy"))
      await waitFor(() => expect(screen.getByTestId("main-control-deep-copy-status")).toBeTruthy())

      fireEvent.click(screen.getByTestId("main-control-deep-save-draft"))
      await waitFor(() => expect(writeDraft).toHaveBeenCalledTimes(2))

      // 在手动重试挂起期间无卸载切换到项目 B：所有深章 UI 提示/展开状态立即归零
      wikiState.project = { id: "p2", path: "/proj-other" }
      rerender(<MainControlView />)

      await waitFor(() => expect(loadTraceSnapshot).toHaveBeenCalledWith("/proj-other"))
      expect(screen.queryByTestId("main-control-deep-output")).toBeNull()
      expect(screen.queryByTestId("main-control-deep-gates-panel")).toBeNull()
      expect(screen.queryByTestId("main-control-deep-copy-status")).toBeNull()

      // 旧项目手动保存随后 reject：禁止写入新项目状态
      await act(async () => {
        rejectManualRetry(new Error("Project A delayed failure"))
        await Promise.resolve()
      })

      expect(screen.queryByTestId("main-control-deep-save-status")).toBeNull()
      expect(screen.queryByText(/Project A delayed failure/)).toBeNull()
    } finally {
      Object.defineProperty(navigator, "clipboard", { value: originalClipboard, configurable: true })
    }
  })

  it("主控标签页支持 ArrowRight / ArrowLeft / Home / End 键盘焦点循环导航", () => {
    render(<MainControlView />)
    const runTab = screen.getByTestId("main-control-tab-run")
    const draftsTab = screen.getByTestId("main-control-tab-drafts")
    const liveTab = screen.getByTestId("main-control-tab-live")

    fireEvent.keyDown(runTab, { key: "Enter" })
    expect(runTab.getAttribute("aria-selected")).toBe("true")

    fireEvent.keyDown(runTab, { key: "ArrowRight" })
    expect(draftsTab.getAttribute("aria-selected")).toBe("true")

    fireEvent.keyDown(draftsTab, { key: "ArrowLeft" })
    expect(runTab.getAttribute("aria-selected")).toBe("true")

    fireEvent.keyDown(runTab, { key: "End" })
    expect(liveTab.getAttribute("aria-selected")).toBe("true")

    fireEvent.keyDown(liveTab, { key: "Home" })
    expect(runTab.getAttribute("aria-selected")).toBe("true")
  })

  it("总管家默认开启 enableStewardTools，触及轮次上限时展示续推按钮并一键继续推进", async () => {
    runMainControlAgent
      .mockResolvedValueOnce({
        finalContent: "第一阶段进度完成，触及上限",
        steps: [],
        drafts: [],
        aborted: false,
        hitMaxRounds: true,
        maxRounds: 24,
      })
      .mockResolvedValueOnce({
        finalContent: "续推阶段全部完成",
        steps: [],
        drafts: [],
        aborted: false,
        hitMaxRounds: false,
        maxRounds: 24,
      })

    render(<MainControlView />)
    fireEvent.change(screen.getByTestId("main-control-goal"), {
      target: { value: "梳理全书伏笔并补全第 5 章细纲" },
    })
    fireEvent.click(screen.getByTestId("main-control-run"))

    await waitFor(() => expect(runMainControlAgent).toHaveBeenCalledTimes(1))
    const firstCall = runMainControlAgent.mock.calls[0][0] as {
      enableStewardTools?: boolean
      maxRounds?: number
      stewardAutonomyMode?: string
    }
    expect(firstCall.enableStewardTools).toBe(true)
    expect(firstCall.maxRounds).toBe(24)
    expect(firstCall.stewardAutonomyMode).toBe("standard")

    // 触及上限提示条与「继续推进」按钮出现
    await waitFor(() => expect(screen.getByTestId("main-control-max-rounds-banner")).toBeTruthy())
    fireEvent.click(screen.getByTestId("main-control-continue-max-rounds"))

    await waitFor(() => expect(runMainControlAgent).toHaveBeenCalledTimes(2))
    const secondCall = runMainControlAgent.mock.calls[1][0] as { goal: string }
    expect(secondCall.goal).toContain("梳理全书伏笔并补全第 5 章细纲")
  })

  it("后台作业进度条实时展示总管家作业、支持跳转目标视图与取消作业", async () => {
    const { startStewardJob, resetStewardJobs } = await import("@/lib/novel/control-plane")
    try {
      let release!: () => void
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      const job = startStewardJob({
        kind: "book_optimization",
        projectPath: "/proj",
        title: "整书质量门优化（测试）",
        targetView: "reviewCenter",
        progressTotal: 10,
        progressLabel: "第 3 章优化中",
        run: async ({ signal }) => {
          signal.addEventListener("abort", () => release())
          await gate
          return { summary: "done" }
        },
      })

      render(<MainControlView />)
      await waitFor(() => expect(screen.getByTestId("main-control-jobs-strip")).toBeTruthy())
      expect(screen.getByTestId(`main-control-job-${job.id}`).textContent).toContain("整书质量门优化（测试）")

      // 跳转目标视图
      fireEvent.click(screen.getByTestId(`main-control-job-open-${job.id}`))
      expect(setActiveView).toHaveBeenCalledWith("reviewCenter")

      // 取消在途作业
      fireEvent.click(screen.getByTestId(`main-control-job-cancel-${job.id}`))
      await waitFor(() => expect(screen.queryByTestId(`main-control-job-cancel-${job.id}`)).toBeNull())
    } finally {
      resetStewardJobs()
    }
  })

  it("maintenance_ops_studio 桥接 project_create 审批卡同样展示目标工作区路径并支持确认批准", async () => {
    const approveToolCall = vi.fn(async () => ({
      ok: true,
      approved: true,
      drafts: [],
      step: {
        callId: "call_ops_create_1",
        name: "maintenance_ops_studio",
        params: { action: "project_create", name: "BookC", parentDir: "D:/Trusted" },
        status: "done" as const,
        result: "已创建并激活 D:/Trusted/BookC",
      },
    }))
    runMainControlAgent.mockResolvedValueOnce({
      ok: false,
      finalText: "",
      roundsUsed: 1,
      steps: [
        {
          callId: "call_ops_create_1",
          name: "maintenance_ops_studio",
          params: { action: "project_create", name: "BookC", parentDir: "D:/Trusted" },
          status: "approval_required" as const,
          preview: "新建并激活项目「BookC」（需要用户确认后生效）\n目标工作区路径：D:/Trusted/BookC",
        },
      ],
      drafts: [],
      approveToolCall,
      rejectToolCall: vi.fn(),
    })

    render(<MainControlView />)
    fireEvent.change(screen.getByTestId("main-control-goal"), { target: { value: "在受信任目录新建 BookC" } })
    fireEvent.click(screen.getByTestId("main-control-run"))

    await waitFor(() =>
      expect(screen.getByTestId("main-control-step-target-workspace-call_ops_create_1").textContent).toContain(
        "D:/Trusted/BookC",
      ),
    )
    fireEvent.click(screen.getByTestId("main-control-step-approve-call_ops_create_1"))
    await waitFor(() =>
      expect(approveToolCall).toHaveBeenCalledWith("call_ops_create_1", expect.any(AbortSignal)),
    )
  })

  it("P2-1 & REV-MC-04: 审批待决期禁用 opt-in 开关，且 maintenance_ops_studio(project_create) 在途切书不中断审批并归档至原项目", async () => {
    let approvalSignalAborted = false
    let releaseApproval!: () => void
    const approveToolCall = vi.fn(async (_callId: string, signal?: AbortSignal) => {
      signal?.addEventListener("abort", () => {
        approvalSignalAborted = true
      })
      await new Promise<void>((resolve) => {
        releaseApproval = resolve
      })
      return {
        ok: true,
        approved: true,
        drafts: [],
        step: {
          callId: "call_ops_create_2",
          name: "maintenance_ops_studio",
          params: { action: "project_create", name: "BookC", parentDir: "D:/Trusted" },
          status: "done" as const,
          result: "已创建并激活 D:/Trusted/BookC",
        },
      }
    })
    runMainControlAgent.mockResolvedValueOnce({
      ok: false,
      finalText: "",
      roundsUsed: 1,
      steps: [
        {
          callId: "call_ops_create_2",
          name: "maintenance_ops_studio",
          params: { action: "project_create", name: "BookC", parentDir: "D:/Trusted" },
          status: "approval_required" as const,
          preview: "新建并激活项目「BookC」\n目标工作区路径：D:/Trusted/BookC",
        },
      ],
      drafts: [],
      approveToolCall,
      rejectToolCall: vi.fn(),
    })

    const { rerender } = render(<MainControlView />)
    fireEvent.change(screen.getByTestId("main-control-goal"), { target: { value: "创建并切换到 BookC" } })
    fireEvent.click(screen.getByTestId("main-control-run"))

    await waitFor(() => expect(screen.getByTestId("main-control-step-approve-call_ops_create_2")).toBeTruthy())
    // P2-1: 有待审批步骤期间，三个 opt-in 开关全部禁用
    expect((screen.getByTestId("main-control-project-lifecycle-toggle") as HTMLInputElement).disabled).toBe(true)
    expect((screen.getByTestId("main-control-antigravity-subagent-toggle") as HTMLInputElement).disabled).toBe(true)
    expect((screen.getByTestId("main-control-user-mcp-toggle") as HTMLInputElement).disabled).toBe(true)

    fireEvent.click(screen.getByTestId("main-control-step-approve-call_ops_create_2"))
    await waitFor(() => expect(approveToolCall).toHaveBeenCalledTimes(1))

    // 在审批执行过程中切换至新项目（模拟 createProject + activateProject 触发切书）
    wikiState.project = { id: "p-bookc", path: "D:/Trusted/BookC" }
    rerender(<MainControlView />)
    expect(approvalSignalAborted).toBe(false)

    await act(async () => {
      releaseApproval()
      await Promise.resolve()
    })

    // 快照落盘归档回原项目 /proj，不得写入新项目 D:/Trusted/BookC
    await waitFor(() => expect(saveTraceSnapshot).toHaveBeenCalledWith("/proj", expect.anything()))
    expect(saveTraceSnapshot).not.toHaveBeenCalledWith("D:/Trusted/BookC", expect.anything())
  })

  it("P1-6: 持久化 store 模式下连点双开关串行落盘且合并最新 prev，切书排队任务与失败回滚不串写新项目", async () => {
    const appliedPatches: Array<{ projectPath: string; patch: Record<string, unknown> }> = []
    wikiState.setNovelConfig = (patch: Record<string, unknown>) => {
      appliedPatches.push({ projectPath: wikiState.project?.path ?? "", patch })
      wikiState.novelConfig = { ...wikiState.novelConfig, ...patch }
    }

    let releaseFirst!: () => void
    let rejectThird!: (err: Error) => void
    const seenPrevs: Array<Record<string, unknown>> = []
    persistNovelConfigPatchMock
      .mockImplementationOnce(async (input) => {
        seenPrevs.push({ ...input.prev } as Record<string, unknown>)
        input.apply(input.patch)
        await new Promise<void>((resolve) => {
          releaseFirst = resolve
        })
        return { next: { ...input.prev, ...input.patch } }
      })
      .mockImplementationOnce(async (input) => {
        seenPrevs.push({ ...input.prev } as Record<string, unknown>)
        input.apply(input.patch)
        return { next: { ...input.prev, ...input.patch } }
      })
      .mockImplementationOnce(async (input) => {
        input.apply(input.patch)
        try {
          await new Promise<void>((_resolve, reject) => {
            rejectThird = reject
          })
          return { next: { ...input.prev, ...input.patch } }
        } catch (err) {
          input.apply({ enableUserMcpTools: false })
          throw err
        }
      })

    const { rerender } = render(<MainControlView />)
    const lifecycleToggle = screen.getByTestId("main-control-project-lifecycle-toggle") as HTMLInputElement
    const subagentToggle = screen.getByTestId("main-control-antigravity-subagent-toggle") as HTMLInputElement
    const mcpToggle = screen.getByTestId("main-control-user-mcp-toggle") as HTMLInputElement

    // 快速连续勾选两个开关：必须串行落盘，第二次落盘读到的 prev 必须已包含第一次写入
    fireEvent.click(lifecycleToggle)
    fireEvent.click(subagentToggle)
    await waitFor(() => expect(persistNovelConfigPatchMock).toHaveBeenCalledTimes(1))

    await act(async () => {
      releaseFirst()
      await Promise.resolve()
    })
    await waitFor(() => expect(persistNovelConfigPatchMock).toHaveBeenCalledTimes(2))
    expect(seenPrevs[1].enableProjectLifecycleTools).toBe(true)
    expect(wikiState.novelConfig.enableProjectLifecycleTools).toBe(true)
    expect(wikiState.novelConfig.enableAntigravitySubagentTool).toBe(true)

    rerender(<MainControlView />)
    expect(lifecycleToggle.checked).toBe(true)
    expect(subagentToggle.checked).toBe(true)

    // 发起第 3 次落盘（未完成时切到项目 B + 再排队一次旧项写入）→ 回滚与旧项目排队写入均不得污染项目 B
    fireEvent.click(mcpToggle)
    await waitFor(() => expect(persistNovelConfigPatchMock).toHaveBeenCalledTimes(3))
    fireEvent.click(lifecycleToggle) // 此时仍在 /proj，排队等待第 3 次结束

    // 在途切到项目 B（项目 B 独立配置，MCP 默认关闭但生命周期开关已设 true）
    wikiState.project = { id: "p2", path: "/proj-b" }
    wikiState.novelConfig = {
      ...wikiState.novelConfig,
      enableProjectLifecycleTools: true,
      enableUserMcpTools: true,
    }
    rerender(<MainControlView />)

    await act(async () => {
      rejectThird(new Error("disk busy"))
      await Promise.resolve()
      await Promise.resolve()
    })
    // 第 3 次回滚不得覆盖项目 B 的 enableUserMcpTools，第 4 次旧项目排队任务也被跳过
    expect(persistNovelConfigPatchMock).toHaveBeenCalledTimes(3)
    expect(wikiState.novelConfig.enableUserMcpTools).toBe(true)
    expect(appliedPatches.filter((entry) => entry.projectPath === "/proj-b")).toHaveLength(0)
  })

  it("主控 CLI 与能力断层横幅：正常 HTTP 模型不渲染，claude-code/antigravity-cli/无可用模型/工具关闭均呈现对应显式引导与一键修复入口", () => {
    const originalLlm = wikiState.llmConfig
    try {
      // 1) 正常可用 HTTP 模型：不渲染断层横幅
      wikiState.llmConfig = { provider: "openai", model: "gpt-4o", apiKey: "sk-ok", customEndpoint: "", ollamaUrl: "" }
      const { rerender } = render(<MainControlView />)
      expect(screen.queryByTestId("main-control-provider-gap-banner")).toBeNull()

      // 2) claude-code CLI 通道：显式断层横幅 + 跳转 LLM / 外部 MCP / ACP 面板
      wikiState.llmConfig = { provider: "claude-code", model: "", apiKey: "", customEndpoint: "", ollamaUrl: "" }
      rerender(<MainControlView />)
      const cliBanner = screen.getByTestId("main-control-provider-gap-banner")
      expect(cliBanner.getAttribute("data-gap-kind")).toBe("cli_no_tools")
      setActiveView.mockClear()
      setActiveSettingsCategory.mockClear()
      fireEvent.click(screen.getByTestId("main-control-gap-open-external-control"))
      expect(setActiveSettingsCategory).toHaveBeenCalledWith("external-control")
      expect(setActiveView).toHaveBeenCalledWith("settings")

      fireEvent.click(screen.getByTestId("main-control-gap-open-acp"))
      expect(setActiveView).toHaveBeenCalledWith("antigravityAcp")

      // 3) antigravity-cli 已下线通道
      wikiState.llmConfig = { provider: "antigravity-cli", model: "", apiKey: "", customEndpoint: "", ollamaUrl: "" }
      rerender(<MainControlView />)
      expect(screen.getByTestId("main-control-provider-gap-banner").getAttribute("data-gap-kind")).toBe(
        "antigravity_cli_retired",
      )

      // 4) 无可用 LLM（缺少 API key）：提供模型路由 / 黄金混合跳转
      wikiState.llmConfig = { provider: "openai", model: "gpt-4o", apiKey: "", customEndpoint: "", ollamaUrl: "" }
      rerender(<MainControlView />)
      expect(screen.getByTestId("main-control-provider-gap-banner").getAttribute("data-gap-kind")).toBe(
        "no_usable_llm",
      )
      setActiveView.mockClear()
      fireEvent.click(screen.getByTestId("main-control-gap-open-model-routes"))
      expect(setActiveView).toHaveBeenCalledWith("modelRoutes")

      // 5) 工具调用被显式关闭 / 模型不支持工具调用
      wikiState.llmConfig = {
        provider: "openai",
        model: "gpt-4o",
        apiKey: "sk-ok",
        customEndpoint: "",
        ollamaUrl: "",
        functionCallingEnabled: false,
      }
      rerender(<MainControlView />)
      expect(screen.getByTestId("main-control-provider-gap-banner").getAttribute("data-gap-kind")).toBe(
        "function_calling_disabled",
      )

      wikiState.llmConfig = {
        provider: "openai",
        model: "deepseek-reasoner",
        apiKey: "sk-ok",
        customEndpoint: "",
        ollamaUrl: "",
      }
      rerender(<MainControlView />)
      expect(screen.getByTestId("main-control-provider-gap-banner").getAttribute("data-gap-kind")).toBe(
        "model_no_tools",
      )
      setActiveSettingsCategory.mockClear()
      setActiveView.mockClear()
      fireEvent.click(screen.getByTestId("main-control-gap-open-llm"))
      expect(setActiveSettingsCategory).toHaveBeenCalledWith("llm")
      expect(setActiveView).toHaveBeenCalledWith("settings")
    } finally {
      wikiState.llmConfig = originalLlm
    }
  })

  it("主控内嵌本机 AGY ACP 引擎切换：保持 4-Tab 契约不变，无 Key 横幅可原地切至本机 ACP 并与收草稿页签双向打通", async () => {
    const originalLlm = wikiState.llmConfig
    try {
      window.localStorage.removeItem("niko-buddy:main-control-engine-mode:v1")
      wikiState.llmConfig = { provider: "openai", model: "gpt-4o", apiKey: "", customEndpoint: "", ollamaUrl: "" }
      render(<MainControlView />)

      // 4-Tab 契约完好 + 引擎切换器就绪
      expect(screen.getAllByRole("tab")).toHaveLength(4)
      expect(screen.getByTestId("main-control-engine-builtin").getAttribute("aria-pressed")).toBe("true")

      // 在无 API Key 横幅直接原地启用本机 AGY ACP
      fireEvent.click(screen.getByTestId("main-control-gap-use-inline-acp"))
      expect(screen.getByTestId("main-control-engine-acp").getAttribute("aria-pressed")).toBe("true")
      expect(screen.getByTestId("main-control-acp-embedded-pane")).toBeTruthy()
      expect(screen.queryByTestId("main-control-provider-gap-banner")).toBeNull()

      // 点击「独立全屏」可跳独立 ACP 视图
      setActiveView.mockClear()
      fireEvent.click(screen.getByTestId("main-control-acp-open-standalone"))
      expect(setActiveView).toHaveBeenCalledWith("antigravityAcp")

      // 切去草稿页签后，再点顶部「本机 AGY ACP」自动回到跑流程页签
      fireEvent.click(screen.getByTestId("main-control-tab-drafts"))
      expect(screen.getByTestId("main-control-tab-drafts").getAttribute("aria-selected")).toBe("true")
      fireEvent.click(screen.getByTestId("main-control-engine-acp"))
      expect(screen.getByTestId("main-control-tab-run").getAttribute("aria-selected")).toBe("true")

      // 切回内置 API 引擎
      fireEvent.click(screen.getByTestId("main-control-engine-builtin"))
      expect(screen.getByTestId("main-control-engine-builtin").getAttribute("aria-pressed")).toBe("true")
      expect(screen.getByTestId("main-control-provider-gap-banner")).toBeTruthy()
    } finally {
      window.localStorage.removeItem("niko-buddy:main-control-engine-mode:v1")
      wikiState.llmConfig = originalLlm
    }
  })

  it("Wave 3A：常规主控运行中切页（unmount）不再 abort，重新挂载继续展示实时步骤且可主动中止", async () => {
    let capturedSignal: AbortSignal | undefined
    let capturedOnStep: ((step: {
      callId: string
      name: string
      params: Record<string, unknown>
      status: "running" | "done" | "error" | "cancelled" | "approval_required"
      at?: number
    }) => void) | undefined
    let resolveRun: ((value: unknown) => void) | undefined

    runMainControlAgent.mockImplementationOnce(
      (opts: {
        signal?: AbortSignal
        onStep?: typeof capturedOnStep
      }) =>
        new Promise((resolve) => {
          capturedSignal = opts.signal
          capturedOnStep = opts.onStep
          resolveRun = resolve
        }),
    )

    const view1 = render(<MainControlView />)
    fireEvent.change(screen.getByTestId("main-control-goal"), { target: { value: "撰写第 6 章草稿" } })
    fireEvent.click(screen.getByTestId("main-control-run"))

    await waitFor(() => expect(capturedSignal).toBeInstanceOf(AbortSignal))
    expect(capturedSignal?.aborted).toBe(false)

    // 作者切去查看大纲/人设（MainControlView 卸载）：常规任务绝不被静默中止
    view1.unmount()
    expect(capturedSignal?.aborted).toBe(false)

    // 卸载期间后台推送实时步骤
    act(() => {
      capturedOnStep?.({
        callId: "bg_step_outline",
        name: "read_outline",
        params: {},
        status: "running",
        at: Date.now(),
      })
    })

    // 作者切回主控台：仍显示运行态、目标与后台最新步骤，并保留「停止」按钮
    const view2 = render(<MainControlView />)
    expect((screen.getByTestId("main-control-goal") as HTMLTextAreaElement).value).toBe("撰写第 6 章草稿")
    expect(screen.getByTestId("main-control-stop")).toBeTruthy()
    expect(screen.getAllByText(/read_outline/).length).toBeGreaterThan(0)

    // 切回后点击停止，中止同一个后台 AbortController
    fireEvent.click(screen.getByTestId("main-control-stop"))
    expect(capturedSignal?.aborted).toBe(true)

    await act(async () => {
      resolveRun?.({
        ok: false,
        finalText: "",
        roundsUsed: 1,
        steps: [],
        drafts: [],
        error: "aborted",
      })
    })
    view2.unmount()
  })

  it("Wave 3A：常规主控在卸载期间完成时，自动写入运行态与轨迹快照并在切回后直接展示结果", async () => {
    let resolveRun: ((value: unknown) => void) | undefined
    runMainControlAgent.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRun = resolve
        }),
    )

    const view1 = render(<MainControlView />)
    fireEvent.change(screen.getByTestId("main-control-goal"), { target: { value: "后台完成第 7 章" } })
    fireEvent.click(screen.getByTestId("main-control-run"))
    await waitFor(() => expect(resolveRun).toBeTypeOf("function"))

    // 卸载后再完成
    view1.unmount()
    await act(async () => {
      resolveRun?.({
        ok: true,
        finalText: "第 7 章后台生成完毕",
        roundsUsed: 2,
        steps: [{ callId: "done_step_7", name: "write_chapter", params: {}, status: "done", at: Date.now() }],
        drafts: [],
      })
    })
    expect(saveTraceSnapshot).toHaveBeenCalled()

    // 切回主控台直接看到结果，且不被旧回放覆盖
    const view2 = render(<MainControlView />)
    expect(screen.getByText("第 7 章后台生成完毕")).toBeTruthy()
    view2.unmount()
  })
})




