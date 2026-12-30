// @vitest-environment jsdom
// MIT License - Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT
//
// DEBT-20261104-residual-04「告知」回归：旧写作模型配置被丢弃时，设置页要显示**原值**。
//
// 背景：`writingModel` 已按 DEC-R2=A 真删除，旧配置里的非空值会被丢弃、写作改走 AI 会话
// 当前模型。这是对用户有意义的行为变化，不能只留在 console 里；用户已拍板「留痕 + 告知」，
// 故本 spec 钉住三件事：有非空丢弃值才显示、显示的是原值、关闭后不再显示。
//
// 刻意**不 mock** `@/lib/project-store` 与 `@/stores/wiki-store`：留痕登记表与项目路径都走
// 真实实现，这样测的是接线本身，而不是我自己的桩。

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, within } from "@testing-library/react"
import { render, screen, waitFor } from "@/test-helpers/component-test-utils"
import {
  __resetDiscardedWritingConfigForTest,
  noteDiscardedWritingConfig,
} from "@/lib/discarded-writing-config-notice"
import { resolveAdaptiveChapterBudgetLimits } from "@/lib/novel/chapter"
import { createDefaultWorkflowConfig } from "@/lib/novel/pipeline"
import { toast } from "@/lib/toast"
import { useWikiStore } from "@/stores/wiki-store"
import { NovelBaseSettingsSection } from "./novel-base-settings-section"

const passthroughMocks = vi.hoisted(() => ({
  saveAiWorkflowMode: vi.fn(),
  loadWorkflowConfig: vi.fn(),
  realSaveAiWorkflowMode: undefined as ((mode: "fast" | "standard" | "strict") => Promise<void>) | undefined,
  realLoadWorkflowConfig: undefined as ((projectPath: string) => Promise<unknown>) | undefined,
}))

vi.mock("@/lib/project-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/project-store")>()
  passthroughMocks.realSaveAiWorkflowMode = actual.saveAiWorkflowMode
  return {
    ...actual,
    saveAiWorkflowMode: (...args: Parameters<typeof actual.saveAiWorkflowMode>) =>
      passthroughMocks.saveAiWorkflowMode(...args),
  }
})

vi.mock("@/lib/novel/pipeline", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/pipeline")>()
  passthroughMocks.realLoadWorkflowConfig = actual.loadWorkflowConfig
  return {
    ...actual,
    loadWorkflowConfig: (...args: Parameters<typeof actual.loadWorkflowConfig>) =>
      passthroughMocks.loadWorkflowConfig(...args),
  }
})

const t = vi.fn((key: string, options?: Record<string, unknown>) =>
  options && typeof options.value === "string" ? `${key}::${options.value}` : key,
)

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({ t }),
}))

const BANNER = "novel-writing-model-discarded-notice"
const DISMISS = "novel-writing-model-discarded-notice-dismiss"
const PROJECT_PATH = "/proj"
// 关闭态 key 带作用域后缀（RV-006）：关闭是「某个项目看过了」，不是「所有项目都别提示」。
const DISMISSED_KEY = `niko-buddy.discarded-writing-config-notice.dismissed.${PROJECT_PATH}`

function setProject(path: string | null) {
  useWikiStore.setState({ project: path === null ? null : ({ path } as never) })
}

function renderSection() {
  return render(
    <NovelBaseSettingsSection
      draft={{ novelConfig: {} } as never}
      setDraft={(() => undefined) as never}
      updateNovelConfig={async () => undefined}
    />,
  )
}

beforeEach(() => {
  t.mockClear()
  passthroughMocks.saveAiWorkflowMode.mockReset()
  passthroughMocks.loadWorkflowConfig.mockReset()
  passthroughMocks.saveAiWorkflowMode.mockImplementation((mode: "fast" | "standard" | "strict") =>
    passthroughMocks.realSaveAiWorkflowMode
      ? passthroughMocks.realSaveAiWorkflowMode(mode)
      : Promise.resolve(),
  )
  passthroughMocks.loadWorkflowConfig.mockImplementation((path: string) =>
    passthroughMocks.realLoadWorkflowConfig
      ? passthroughMocks.realLoadWorkflowConfig(path)
      : Promise.resolve(createDefaultWorkflowConfig()),
  )
  useWikiStore.setState({ aiWorkflowMode: "standard", activeView: "settings" })
  __resetDiscardedWritingConfigForTest()
  localStorage.clear()
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  __resetDiscardedWritingConfigForTest()
  setProject(null)
  useWikiStore.setState({ aiWorkflowMode: "standard", activeView: "settings" })
  localStorage.clear()
})

describe("DiscardedWritingConfigNoticeBanner", () => {
  it("有非空丢弃值时显示横幅，且带上原值", () => {
    setProject(PROJECT_PATH)
    noteDiscardedWritingConfig({ projectPath: PROJECT_PATH, raw: "deepseek/muse-spark-1.3-contributor-free" })
    renderSection()
    const banner = screen.queryByTestId(BANNER)
    expect(banner).not.toBeNull()
    expect(banner!.textContent).toContain("deepseek/muse-spark-1.3-contributor-free")
  })

  it("没有留痕时不显示横幅", () => {
    setProject(PROJECT_PATH)
    renderSection()
    expect(screen.queryByTestId(BANNER)).toBeNull()
  })

  it("丢弃值为空串（旧版本主动落盘的空值）时不显示，避免无意义提示", () => {
    setProject(PROJECT_PATH)
    noteDiscardedWritingConfig({ projectPath: PROJECT_PATH, raw: "" })
    renderSection()
    expect(screen.queryByTestId(BANNER)).toBeNull()
  })

  it("留痕作用域与当前项目不匹配时不显示（不会串项目）", () => {
    setProject(PROJECT_PATH)
    noteDiscardedWritingConfig({ projectPath: "/another-project", raw: "some-model" })
    renderSection()
    expect(screen.queryByTestId(BANNER)).toBeNull()
  })

  it("关闭后不再显示，并把关闭态落到 localStorage", () => {
    setProject(PROJECT_PATH)
    noteDiscardedWritingConfig({ projectPath: PROJECT_PATH, raw: "some-model" })
    renderSection()
    fireEvent.click(screen.getByTestId(DISMISS))
    expect(screen.queryByTestId(BANNER)).toBeNull()
    expect(localStorage.getItem(DISMISSED_KEY)).toBe("1")
  })

  it("已关闭过的用户再进来不再看到横幅", () => {
    setProject(PROJECT_PATH)
    noteDiscardedWritingConfig({ projectPath: PROJECT_PATH, raw: "some-model" })
    localStorage.setItem(DISMISSED_KEY, "1")
    renderSection()
    expect(screen.queryByTestId(BANNER)).toBeNull()
  })

  it("RV-006：在 A 项目关掉不影响 B 项目的告知（关闭态按作用域隔离）", () => {
    setProject(PROJECT_PATH)
    noteDiscardedWritingConfig({ projectPath: PROJECT_PATH, raw: "proj-a-model" })
    noteDiscardedWritingConfig({ projectPath: "/proj-b", raw: "proj-b-model" })
    localStorage.setItem(DISMISSED_KEY, "1")

    renderSection()
    expect(screen.queryByTestId(BANNER)).toBeNull() // A 已关，静默

    cleanup()
    setProject("/proj-b")
    renderSection()
    const banner = screen.queryByTestId(BANNER)
    expect(banner).not.toBeNull() // B 未关，仍告知
    expect(banner!.textContent).toContain("proj-b-model")
  })

  it("RV-002：留痕晚于首次渲染写入时，横幅仍会出现（响应式订阅）", () => {
    setProject(PROJECT_PATH)
    renderSection()
    expect(screen.queryByTestId(BANNER)).toBeNull()
    // 首次渲染之后才写留痕：上一版直接读 Map，不会重渲染，横幅永远不出现
    act(() => {
      noteDiscardedWritingConfig({ projectPath: PROJECT_PATH, raw: "late-model" })
    })
    expect(screen.queryByTestId(BANNER)).not.toBeNull()
  })
})

describe("NovelBaseSettingsSection 基础控件（覆盖战役补齐）", () => {
  const updateNovelConfig = vi.fn(async (_patch: unknown) => undefined)
  const setDraft = vi.fn((_key: unknown, _value: unknown) => undefined)

  function buildDraft(): Record<string, unknown> {
    return {
      maxHistoryMessages: 4,
      aiWorkflowMode: "standard",
      novelConfig: {
        recentSummaryWindow: 8,
        searchTopK: 5,
        contextTokenBudget: 4000,
        genre: undefined,
        chapterTargetChars: 3000,
        autoIngestOnSave: true,
        reviewBeforeSave: false,
        deepPreviousChaptersAnalysis: false,
        deepChapterReview: false,
        literaryPolishAfterGate: false,
        autoGenerateChapterTitle: true,
        autoPlanningEnabled: true,
        stageJournalEnabled: true,
        journalTtlMs: undefined,
        reviewReasoningEffort: "high",
        communitySummaryEnabled: false,
        communitySummaryInterval: 7,
        communitySummaryAsync: false,
        temporalFactsEnabled: true,
        entityBoostEnabled: true,
        entityBoostWeight: 0.4,
        stateDeltaLightCheckEnabled: true,
        outlineThrillSoftGateEnabled: true,
        dualKbRoutingEnabled: false,
        usefulnessRerankEnabled: false,
        hardInjectEnabled: true,
        exemplarEnabled: true,
        relatedChaptersEnabled: true,
        referenceEnabled: true,
        sceneBreakdownEnabled: false,
        conditionalRoutingEnabled: true,
        inspectorEnabled: true,
        stateDeltaBlocksTrackA: false,
        trustFilterEnabled: true,
        residualCampaignEnabled: false,
        residualCampaignIncludeFreezeChapters: false,
      },
    }
  }

  function renderFull(draft?: Record<string, unknown>) {
    return render(
      <NovelBaseSettingsSection
        draft={(draft ?? buildDraft()) as never}
        setDraft={setDraft as never}
        updateNovelConfig={updateNovelConfig as never}
      />,
    )
  }

  beforeEach(() => {
    updateNovelConfig.mockClear()
    setDraft.mockClear()
    setProject(null)
  })

  it("体裁选择：选具体体裁写入 code；选空/通用回退 undefined", () => {
    renderFull()
    const select = screen.getByTestId("novel-genre-select") as HTMLSelectElement
    fireEvent.change(select, { target: { value: "xianxia" } })
    expect(updateNovelConfig).toHaveBeenLastCalledWith({ genre: "xianxia" })
    fireEvent.change(select, { target: { value: "" } })
    expect(updateNovelConfig).toHaveBeenLastCalledWith({ genre: undefined })
    fireEvent.change(select, { target: { value: "general" } })
    expect(updateNovelConfig).toHaveBeenLastCalledWith({ genre: undefined })
  })

  it("工作流强度按钮：点击 fast 立即落盘并同步 store 与 draft", async () => {
    passthroughMocks.saveAiWorkflowMode.mockResolvedValueOnce(undefined)
    renderFull()
    fireEvent.click(screen.getByTestId("novel-ai-workflow-mode-fast"))
    await waitFor(() => {
      expect(passthroughMocks.saveAiWorkflowMode).toHaveBeenCalledWith("fast")
    })
    expect(useWikiStore.getState().aiWorkflowMode).toBe("fast")
    expect(setDraft).toHaveBeenCalledWith("aiWorkflowMode", "fast")
    expect(updateNovelConfig).not.toHaveBeenCalled()
  })

  it("工作流强度按钮：落盘失败时弹错误提示且不改 store 与 draft", async () => {
    const errorSpy = vi.spyOn(toast, "error").mockImplementation(() => {})
    passthroughMocks.saveAiWorkflowMode.mockRejectedValueOnce(new Error("permission denied"))
    renderFull()
    fireEvent.click(screen.getByTestId("novel-ai-workflow-mode-strict"))
    await waitFor(() => {
      expect(errorSpy).toHaveBeenCalled()
    })
    expect(useWikiStore.getState().aiWorkflowMode).toBe("standard")
    expect(setDraft).not.toHaveBeenCalled()
  })

  it("STD-003 回归：连续快速点击 fast -> strict 时串行落盘且最终稳定在 strict，不被旧结果回退", async () => {
    let resolveFast!: () => void
    let resolveStrict!: () => void
    const fastPromise = new Promise<void>((res) => {
      resolveFast = res
    })
    const strictPromise = new Promise<void>((res) => {
      resolveStrict = res
    })
    passthroughMocks.saveAiWorkflowMode
      .mockImplementationOnce(() => fastPromise)
      .mockImplementationOnce(() => strictPromise)

    renderFull()
    fireEvent.click(screen.getByTestId("novel-ai-workflow-mode-fast"))
    await waitFor(() => {
      expect(passthroughMocks.saveAiWorkflowMode).toHaveBeenCalledTimes(1)
      expect(passthroughMocks.saveAiWorkflowMode).toHaveBeenLastCalledWith("fast")
    })

    // 首次保存尚未完成时再点 strict：串行队列等待 fast 结束再发起 strict
    fireEvent.click(screen.getByTestId("novel-ai-workflow-mode-strict"))
    await Promise.resolve()
    expect(passthroughMocks.saveAiWorkflowMode).toHaveBeenCalledTimes(1)

    await act(async () => {
      resolveFast()
      await fastPromise
    })
    await waitFor(() => {
      expect(passthroughMocks.saveAiWorkflowMode).toHaveBeenCalledTimes(2)
      expect(passthroughMocks.saveAiWorkflowMode).toHaveBeenLastCalledWith("strict")
    })
    // 过期的 fast 完成不得提交到 store 或 draft
    expect(useWikiStore.getState().aiWorkflowMode).toBe("standard")
    expect(setDraft).not.toHaveBeenCalledWith("aiWorkflowMode", "fast")

    await act(async () => {
      resolveStrict()
      await strictPromise
    })
    await waitFor(() => {
      expect(useWikiStore.getState().aiWorkflowMode).toBe("strict")
    })
    expect(setDraft).toHaveBeenCalledWith("aiWorkflowMode", "strict")
    expect(setDraft).not.toHaveBeenCalledWith("aiWorkflowMode", "fast")
  })

  it("STD-003 回归：旧请求在更新请求排队后失败时不弹过期错误 toast，后续请求正常提交", async () => {
    const errorSpy = vi.spyOn(toast, "error").mockImplementation(() => {})
    let rejectFast!: (err: Error) => void
    const fastPromise = new Promise<void>((_res, rej) => {
      rejectFast = rej
    })
    passthroughMocks.saveAiWorkflowMode
      .mockImplementationOnce(() => fastPromise)
      .mockResolvedValueOnce(undefined)

    renderFull()
    fireEvent.click(screen.getByTestId("novel-ai-workflow-mode-fast"))
    await waitFor(() => expect(passthroughMocks.saveAiWorkflowMode).toHaveBeenCalledTimes(1))

    fireEvent.click(screen.getByTestId("novel-ai-workflow-mode-strict"))
    await act(async () => {
      rejectFast(new Error("stale disk busy"))
      await Promise.resolve()
    })
    await waitFor(() => {
      expect(useWikiStore.getState().aiWorkflowMode).toBe("strict")
    })
    expect(errorSpy).not.toHaveBeenCalled()
    expect(setDraft).toHaveBeenCalledWith("aiWorkflowMode", "strict")
  })

  it("项目存在 WorkflowEditor 覆写时展示提示横幅并支持一键跳转工作流编排台", async () => {
    setProject(PROJECT_PATH)
    passthroughMocks.loadWorkflowConfig.mockResolvedValueOnce({
      ...createDefaultWorkflowConfig(),
      workflowModeOverride: "strict",
      stageSettings: {
        literaryPolishAfterGate: false,
      },
    })
    renderFull()
    const notice = await screen.findByTestId("novel-workflow-override-notice")
    expect(notice.textContent).toContain("novel.settings.workflowOverrideNotice")
    expect(notice.textContent).toContain("novel.workflowEditor.modeLabel")
    expect(notice.textContent).toContain("novel.workflowEditor.modeStrict")
    expect(notice.textContent).toContain("novel.workflowEditor.polishLabel")

    expect(screen.queryByTestId("novel-open-workflow-editor")).toBeNull()
  })

  it("项目无 WorkflowEditor 覆写或加载失败时不渲染覆写横幅", async () => {
    setProject(PROJECT_PATH)
    passthroughMocks.loadWorkflowConfig.mockResolvedValueOnce(createDefaultWorkflowConfig())
    renderFull()
    await waitFor(() => {
      expect(passthroughMocks.loadWorkflowConfig).toHaveBeenCalledWith(PROJECT_PATH)
    })
    expect(screen.queryByTestId("novel-workflow-override-notice")).toBeNull()

    cleanup()
    passthroughMocks.loadWorkflowConfig.mockRejectedValueOnce(new Error("read failed"))
    renderFull()
    await waitFor(() => {
      expect(passthroughMocks.loadWorkflowConfig).toHaveBeenCalledTimes(2)
    })
    expect(screen.queryByTestId("novel-workflow-override-notice")).toBeNull()
  })

  it("实验性检索开关三连：dualKb/usefulness/hardInject 取反写入嵌套 retrieval", () => {
    renderFull()
    fireEvent.click(screen.getByRole("switch", { name: "novel.settings.dualKbRoutingEnabled" }))
    expect(updateNovelConfig).toHaveBeenLastCalledWith(
      expect.objectContaining({
        retrieval: expect.objectContaining({ dualKbRoutingEnabled: true }),
      }),
    )
    fireEvent.click(screen.getByRole("switch", { name: "novel.settings.usefulnessRerankEnabled" }))
    expect(updateNovelConfig).toHaveBeenLastCalledWith(
      expect.objectContaining({
        retrieval: expect.objectContaining({ usefulnessRerankEnabled: true }),
      }),
    )
    fireEvent.click(screen.getByRole("switch", { name: "novel.settings.hardInjectEnabled" }))
    expect(updateNovelConfig).toHaveBeenLastCalledWith(
      expect.objectContaining({
        retrieval: expect.objectContaining({ hardInjectEnabled: false }),
      }),
    )
  })

  it("实体加权小数：改值失焦提交 onCommit 到嵌套 retrieval", () => {
    renderFull()
    const input = screen.getByLabelText("novel.settings.entityBoostWeight") as HTMLInputElement
    fireEvent.change(input, { target: { value: "0.5" } })
    fireEvent.blur(input)
    expect(updateNovelConfig).toHaveBeenLastCalledWith(
      expect.objectContaining({
        retrieval: expect.objectContaining({ entityBoostWeight: 0.5 }),
      }),
    )
  })

  it("内容组装开关（计算键）：exemplar 取反写入嵌套 retrieval", () => {
    renderFull()
    fireEvent.click(screen.getByRole("switch", { name: "novel.settings.exemplarEnabled" }))
    expect(updateNovelConfig).toHaveBeenLastCalledWith(
      expect.objectContaining({
        retrieval: expect.objectContaining({ exemplarEnabled: false }),
      }),
    )
  })

  it("W10 自主编排开关：enableMultiAgentOutline 与 enableUserMcpTools 默认关闭且切换透传 updateNovelConfig", () => {
    const updateNovelConfig = vi.fn()
    render(
      <NovelBaseSettingsSection
        draft={{ novelConfig: {} } as never}
        setDraft={vi.fn() as never}
        updateNovelConfig={updateNovelConfig}
      />,
    )
    const multiAgent = screen.getByRole("switch", { name: "novel.settings.enableMultiAgentOutline" })
    const userMcp = screen.getByRole("switch", { name: "novel.settings.enableUserMcpTools" })
    expect(multiAgent).toHaveAttribute("aria-checked", "false")
    expect(userMcp).toHaveAttribute("aria-checked", "false")

    fireEvent.click(multiAgent)
    expect(updateNovelConfig).toHaveBeenLastCalledWith({ enableMultiAgentOutline: true })
    fireEvent.click(userMcp)
    expect(updateNovelConfig).toHaveBeenLastCalledWith({ enableUserMcpTools: true })
  })

  it("无 localStorage 环境（SSR/隐私模式）：effect 提前返回，不崩", () => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage")
    vi.stubGlobal("localStorage", undefined)
    try {
      renderFull()
      // 组件正常渲染：体裁选择器仍在，关闭态读不到存储即视为未关闭。
      expect(screen.getByTestId("novel-genre-select")).toBeInTheDocument()
    } finally {
      vi.unstubAllGlobals()
      if (descriptor) Object.defineProperty(globalThis, "localStorage", descriptor)
    }
  })

  it("留痕值为 null（非字符串 raw）：横幅仍展示，body 走 ?? 空串分支", () => {
    setProject(PROJECT_PATH)
    noteDiscardedWritingConfig({ projectPath: PROJECT_PATH, raw: null })
    renderFull()
    // value 为 null：守卫 notice.value === "" 放行 null，展示时 ?? "" 兜底。
    expect(screen.getByTestId("novel-writing-model-discarded-notice")).toBeInTheDocument()
  })

  it("DEF-058: sceneBreakdownEnabled 与 stateDeltaBlocksTrackA 缺省时与 DEFAULT_NOVEL_CONFIG 运行时默认（开启）一致", () => {
    const updateNovelConfig = vi.fn()
    render(
      <NovelBaseSettingsSection
        draft={{ novelConfig: {} } as never}
        setDraft={vi.fn() as never}
        updateNovelConfig={updateNovelConfig}
      />,
    )
    const sceneSwitch = screen.getByRole("switch", { name: "novel.settings.sceneBreakdownEnabled" })
    const deltaSwitch = screen.getByRole("switch", { name: "novel.settings.stateDeltaBlocksTrackA" })
    expect(sceneSwitch).toHaveAttribute("aria-checked", "true")
    expect(deltaSwitch).toHaveAttribute("aria-checked", "true")
    fireEvent.click(sceneSwitch)
    expect(updateNovelConfig).toHaveBeenLastCalledWith({ sceneBreakdownEnabled: false })
  })

  it("Wave 6A: 写前成本预估徽章展示调用次数与 Token 区间，并随审稿/L9 开关变化动态更新", () => {
    const lowDraft = buildDraft()
    renderFull(lowDraft)
    expect(screen.getByTestId("novel-chapter-budget-estimate")).toBeInTheDocument()
    const lowCall = t.mock.calls.find(([key]) => key === "novel.settings.chapterBudgetEstimateRange")
    expect(lowCall).toBeDefined()
    const lowOpts = lowCall?.[1] as { minCalls: number; maxCalls: number; minTokens: number; maxTokens: number }

    cleanup()
    t.mockClear()
    const highDraft = buildDraft()
    renderFull({
      ...highDraft,
      novelConfig: {
        ...(highDraft.novelConfig as Record<string, unknown>),
        deepChapterReview: true,
        l9AutoLiftEnabled: true,
        l9MaxLiftRounds: 4,
      },
    })
    expect(screen.getByTestId("novel-chapter-budget-estimate")).toBeInTheDocument()
    const highCall = t.mock.calls.find(([key]) => key === "novel.settings.chapterBudgetEstimateRange")
    const highOpts = highCall?.[1] as {
      minCalls: number
      maxCalls: number
      minTokens: number
      maxTokens: number
      capCalls: number
      capTokens: number
    }
    const expectedL9Limits = resolveAdaptiveChapterBudgetLimits({
      enableL9Lift: true,
      l9MaxRounds: 4,
    })
    const expectedCapCalls = expectedL9Limits.maxLlmCalls!
    const expectedCapTokensK = Math.round(expectedL9Limits.maxTotalTokens! / 1000)
    expect(highOpts.minCalls).toBeGreaterThan(lowOpts.minCalls)
    expect(highOpts.maxCalls).toBeGreaterThan(lowOpts.maxCalls)
    expect(highOpts.maxTokens).toBeGreaterThan(lowOpts.maxTokens)
    expect(highOpts.maxCalls).toBeLessThanOrEqual(expectedCapCalls)
    expect(highOpts.maxTokens).toBeLessThanOrEqual(expectedCapTokensK)
    expect(highOpts.capCalls).toBe(expectedCapCalls)
    expect(highOpts.capTokens).toBe(expectedCapTokensK)
  })

  it("AI-P1-7: contextTokenBudget=0（自动模式）回退默认估算而非极小底值，且显著高于显式低预算", () => {
    const autoZeroDraft = buildDraft()
    renderFull({
      ...autoZeroDraft,
      novelConfig: {
        ...(autoZeroDraft.novelConfig as Record<string, unknown>),
        contextTokenBudget: 0,
      },
    })
    const zeroCall = t.mock.calls.find(([key]) => key === "novel.settings.chapterBudgetEstimateRange")
    const zeroOpts = zeroCall?.[1] as { minTokens: number; maxTokens: number }

    cleanup()
    t.mockClear()
    const autoUndefDraft = buildDraft()
    renderFull({
      ...autoUndefDraft,
      novelConfig: {
        ...(autoUndefDraft.novelConfig as Record<string, unknown>),
        contextTokenBudget: undefined,
      },
    })
    const undefCall = t.mock.calls.find(([key]) => key === "novel.settings.chapterBudgetEstimateRange")
    const undefOpts = undefCall?.[1] as { minTokens: number; maxTokens: number }
    expect(zeroOpts.minTokens).toBe(undefOpts.minTokens)
    expect(zeroOpts.maxTokens).toBe(undefOpts.maxTokens)

    cleanup()
    t.mockClear()
    const tinyBudgetDraft = buildDraft()
    renderFull({
      ...tinyBudgetDraft,
      novelConfig: {
        ...(tinyBudgetDraft.novelConfig as Record<string, unknown>),
        contextTokenBudget: 1000,
      },
    })
    const tinyCall = t.mock.calls.find(([key]) => key === "novel.settings.chapterBudgetEstimateRange")
    const tinyOpts = tinyCall?.[1] as { minTokens: number; maxTokens: number }
    expect(zeroOpts.minTokens).toBeGreaterThan(tinyOpts.minTokens)
  })

  it("Issue #154：低频专家与治理设置收进默认折叠的高级设置区，点击可展开与收起，核心写作控件保持外露", () => {
    renderFull()
    const advDetails = screen.getByTestId("novel-advanced-settings-details") as HTMLDetailsElement
    const advToggle = screen.getByTestId("novel-advanced-settings-details-toggle")
    expect(advDetails.tagName).toBe("DETAILS")
    expect(advDetails.open).toBe(false)
    expect(advToggle).toHaveAttribute("aria-expanded", "false")

    // 低频专家与治理控件收进高级折叠区
    expect(within(advDetails).getByText("novel.settings.reviewReasoningEffort")).toBeInTheDocument()
    expect(within(advDetails).getByText("novel.settings.communitySummaryEnabled")).toBeInTheDocument()
    expect(within(advDetails).getByText("novel.settings.temporalFactsEnabled")).toBeInTheDocument()
    expect(within(advDetails).getByText("novel.settings.entityBoostEnabled")).toBeInTheDocument()
    expect(within(advDetails).getByText("novel.settings.stateDeltaLightCheckEnabled")).toBeInTheDocument()
    expect(within(advDetails).getByText("novel.settings.outlineThrillSoftGateEnabled")).toBeInTheDocument()
    expect(within(advDetails).getByTestId("novel-experimental-details")).toBeInTheDocument()

    // 日常核心控件保留在主视图外露
    expect(within(advDetails).queryByTestId("novel-genre-select")).toBeNull()
    expect(within(advDetails).queryByText("novel.settings.autoIngestOnSave")).toBeNull()

    // 点击展开与收起
    fireEvent.click(advToggle)
    expect(advDetails.open).toBe(true)
    expect(advToggle).toHaveAttribute("aria-expanded", "true")

    // 嵌套实验性折叠区同样支持展开与收起
    const expDetails = screen.getByTestId("novel-experimental-details") as HTMLDetailsElement
    const expToggle = screen.getByTestId("novel-experimental-details-toggle")
    expect(expDetails.open).toBe(false)
    expect(expToggle).toHaveAttribute("aria-expanded", "false")
    fireEvent.click(expToggle)
    expect(expDetails.open).toBe(true)
    expect(expToggle).toHaveAttribute("aria-expanded", "true")
    fireEvent.click(expToggle)
    expect(expDetails.open).toBe(false)
    expect(expToggle).toHaveAttribute("aria-expanded", "false")

    fireEvent.click(advToggle)
    expect(advDetails.open).toBe(false)
    expect(advToggle).toHaveAttribute("aria-expanded", "false")
  })

  it("Issue #184 F-06：高耗能/自动化开关收进默认折叠的高级区，支持查看成本提示并随时关闭旧项目遗留开启项", () => {
    // 1. 默认态：折叠且无高耗能激活徽章，三大开关可交互写入 updateNovelConfig
    renderFull()
    const autoDetails = screen.getByTestId("novel-advanced-automation-details") as HTMLDetailsElement
    const autoToggle = screen.getByTestId("novel-advanced-automation-details-toggle")
    expect(autoDetails.tagName).toBe("DETAILS")
    expect(autoDetails.open).toBe(false)
    expect(autoToggle).toHaveAttribute("aria-expanded", "false")
    expect(screen.queryByTestId("novel-advanced-automation-active-badge")).toBeNull()
    expect(within(autoDetails).getByTestId("novel-advanced-automation-cost-notice")).toBeInTheDocument()

    // 不干扰主视图核心控件
    expect(within(autoDetails).queryByTestId("novel-genre-select")).toBeNull()

    fireEvent.click(autoToggle)
    expect(autoDetails.open).toBe(true)
    expect(autoToggle).toHaveAttribute("aria-expanded", "true")

    const l9Switch = within(autoDetails).getByRole("switch", { name: "novel.settings.l9AutoLiftEnabled" })
    const residualSwitch = within(autoDetails).getByRole("switch", { name: "novel.settings.residualCampaignEnabled" })
    const journalSwitch = within(autoDetails).getByRole("switch", { name: "novel.settings.stageJournalEnabled" })

    expect(l9Switch).toHaveAttribute("aria-checked", "false")
    expect(residualSwitch).toHaveAttribute("aria-checked", "false")
    expect(journalSwitch).toHaveAttribute("aria-checked", "true")

    fireEvent.click(l9Switch)
    expect(updateNovelConfig).toHaveBeenLastCalledWith({ l9AutoLiftEnabled: true })
    fireEvent.click(residualSwitch)
    expect(updateNovelConfig).toHaveBeenLastCalledWith({ residualCampaignEnabled: true })
    fireEvent.click(journalSwitch)
    expect(updateNovelConfig).toHaveBeenLastCalledWith({ stageJournalEnabled: false })

    // 2. 遗留旧配置已开启高耗能开关：折叠态即显示激活徽章，展开后可直接关闭
    cleanup()
    updateNovelConfig.mockClear()
    const legacyHighCostDraft = buildDraft()
    renderFull({
      ...legacyHighCostDraft,
      novelConfig: {
        ...(legacyHighCostDraft.novelConfig as Record<string, unknown>),
        l9AutoLiftEnabled: true,
        residualCampaignEnabled: true,
        stageJournalEnabled: false,
      },
    })

    const legacyDetails = screen.getByTestId("novel-advanced-automation-details") as HTMLDetailsElement
    expect(legacyDetails.open).toBe(false)
    expect(screen.getByTestId("novel-advanced-automation-active-badge")).toBeInTheDocument()

    fireEvent.click(screen.getByTestId("novel-advanced-automation-details-toggle"))
    const legacyL9 = within(legacyDetails).getByRole("switch", { name: "novel.settings.l9AutoLiftEnabled" })
    const legacyResidual = within(legacyDetails).getByRole("switch", { name: "novel.settings.residualCampaignEnabled" })
    const legacyJournal = within(legacyDetails).getByRole("switch", { name: "novel.settings.stageJournalEnabled" })
    expect(legacyL9).toHaveAttribute("aria-checked", "true")
    expect(legacyResidual).toHaveAttribute("aria-checked", "true")
    expect(legacyJournal).toHaveAttribute("aria-checked", "false")

    fireEvent.click(legacyL9)
    expect(updateNovelConfig).toHaveBeenLastCalledWith({ l9AutoLiftEnabled: false })
    fireEvent.click(legacyResidual)
    expect(updateNovelConfig).toHaveBeenLastCalledWith({ residualCampaignEnabled: false })
    fireEvent.click(legacyJournal)
    expect(updateNovelConfig).toHaveBeenLastCalledWith({ stageJournalEnabled: true })
  })

  it("Issue #171.3c & #178.2：高级折叠区展开渲染 antiAiMode / l9TargetOverall / reviewStageTimeoutMs / mainControlAutonomyMode 与 antigravitySubagent 开关并正确写回", () => {
    renderFull()
    const advDetails = screen.getByTestId("novel-advanced-settings-details") as HTMLDetailsElement
    const advToggle = screen.getByTestId("novel-advanced-settings-details-toggle")
    expect(advDetails.open).toBe(false)

    fireEvent.click(advToggle)
    expect(advDetails.open).toBe(true)

    // 1. antiAiMode（默认 block，切换 warn / off 写回）
    expect(within(advDetails).getByTestId("novel-anti-ai-mode-block")).toHaveAttribute("aria-pressed", "true")
    fireEvent.click(within(advDetails).getByTestId("novel-anti-ai-mode-warn"))
    expect(updateNovelConfig).toHaveBeenLastCalledWith({ antiAiMode: "warn" })
    fireEvent.click(within(advDetails).getByTestId("novel-anti-ai-mode-off"))
    expect(updateNovelConfig).toHaveBeenLastCalledWith({ antiAiMode: "off" })

    // 2. l9TargetOverall（默认 9.0，失焦提交写回）
    const l9Input = within(advDetails).getByLabelText("novel.settings.l9TargetOverall") as HTMLInputElement
    expect(l9Input.value).toBe("9")
    fireEvent.change(l9Input, { target: { value: "9.3" } })
    fireEvent.blur(l9Input)
    expect(updateNovelConfig).toHaveBeenLastCalledWith({ l9TargetOverall: 9.3 })

    // 3. reviewStageTimeoutMs（默认 300000，失焦提交写回）
    const timeoutInput = within(advDetails).getByLabelText("novel.settings.reviewStageTimeoutMs") as HTMLInputElement
    expect(timeoutInput.value).toBe("300000")
    fireEvent.change(timeoutInput, { target: { value: "420000" } })
    fireEvent.blur(timeoutInput)
    expect(updateNovelConfig).toHaveBeenLastCalledWith({ reviewStageTimeoutMs: 420000 })

    // 4. mainControlAutonomyMode（默认 standard，切换 high_autonomy 写回）
    expect(within(advDetails).getByTestId("novel-main-control-autonomy-standard")).toHaveAttribute("aria-pressed", "true")
    fireEvent.click(within(advDetails).getByTestId("novel-main-control-autonomy-high_autonomy"))
    expect(updateNovelConfig).toHaveBeenLastCalledWith({ mainControlAutonomyMode: "high_autonomy" })

    // 5. antigravitySubagent 开关（默认 false，点击写回 true）
    const subagentSwitch = within(advDetails).getByRole("switch", {
      name: "novel.settings.enableAntigravitySubagentTool",
    })
    expect(subagentSwitch).toHaveAttribute("aria-checked", "false")
    fireEvent.click(subagentSwitch)
    expect(updateNovelConfig).toHaveBeenLastCalledWith({ enableAntigravitySubagentTool: true })
  })
})
