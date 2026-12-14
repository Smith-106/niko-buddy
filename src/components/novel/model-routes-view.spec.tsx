// @vitest-environment jsdom
/**
 * model-routes-view.spec.tsx — 模型分工视图契约（P1-02 响应式订阅 + 4 条核心写作路由 + 快捷设置入口）。
 */
import "@testing-library/jest-dom/vitest"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"

const routeMocks = vi.hoisted(() => ({
  saveNovelConfig: vi.fn(async () => {}),
  testNovelModel: vi.fn(async () => ({ model: "m", content: "ok", usedFallbackModel: false })),
  toastError: vi.fn(),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return { ...actual, readFile: vi.fn(), listDirectory: vi.fn() }
})

vi.mock("@/lib/project-store", () => ({
  saveNovelConfig: routeMocks.saveNovelConfig,
}))

vi.mock("@/lib/novel/tools", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/tools")>()
  return { ...actual, testNovelModel: routeMocks.testNovelModel }
})

vi.mock("@/lib/toast", () => ({
  toast: { success: vi.fn(), error: routeMocks.toastError, info: vi.fn() },
}))

vi.mock("@/components/chat/chat-model-selector", () => ({
  ChatModelSelector: (props: { value: string; onChange: (m: string) => void; disabled?: boolean }) => (
    <select
      aria-label="mock-route-model-selector"
      value={props.value}
      disabled={props.disabled}
      onChange={(e) => props.onChange(e.target.value)}
    >
      <option value="">（跟随）</option>
      <option value="ollama/qwen2.5:7b">ollama/qwen2.5:7b</option>
      <option value="deepseek/deepseek-chat">deepseek/deepseek-chat</option>
    </select>
  ),
}))

import { readFile } from "@/commands/fs"
import { useAntigravityAcpStore } from "@/stores/antigravity-acp-store"
import { useWikiStore } from "@/stores/wiki-store"
import { ModelRoutesView, loadModelRoutesSnapshot } from "./model-routes-view"

const readFileMock = vi.mocked(readFile)

function resetModelStore() {
  const prevNovel = useWikiStore.getState().novelConfig
  const prevLlm = useWikiStore.getState().llmConfig
  useWikiStore.setState({
    defaultLlmModel: "",
    aiChatModel: "",
    providerConfigs: {},
    activeView: "modelRoutes",
    activeSettingsCategory: null,
    llmConfig: { ...prevLlm, model: "" },
    novelConfig: {
      ...prevNovel,
      reviewModel: "",
      summaryModel: "",
      extractModel: "",
      plannerModel: "",
      polishModel: "",
      canonAuditModel: "",
      reviewBeforeSave: false,
      autoIngestOnSave: true,
      consensusEnabled: false,
      consensusWritingModels: [],
      consensusReviewModels: {},
    },
  })
  useAntigravityAcpStore.setState({ activeSlot: "writer" })
}

afterEach(cleanup)

beforeEach(() => {
  readFileMock.mockReset()
  routeMocks.saveNovelConfig.mockReset()
  routeMocks.saveNovelConfig.mockResolvedValue(undefined)
  routeMocks.testNovelModel.mockReset()
  routeMocks.testNovelModel.mockResolvedValue({ model: "m", content: "ok", usedFallbackModel: false })
  routeMocks.toastError.mockReset()
  resetModelStore()
})

describe("ModelRoutesView", () => {
  it("空 projectPath → 空态，不读磁盘", () => {
    render(<ModelRoutesView projectPath="" />)
    expect(screen.getByTestId("model-routes-view")).toBeTruthy()
    expect(screen.getByTestId("model-routes-empty").textContent).toContain("未指定项目路径")
    expect(readFileMock).not.toHaveBeenCalled()
  })

  it("响应式订阅 store：4 条核心写作路由真实解析，且设置变更立即同步刷新", () => {
    useWikiStore.setState({
      defaultLlmModel: "openai/gpt-4o",
      aiChatModel: "openai/gpt-4o-mini",
      novelConfig: {
        ...useWikiStore.getState().novelConfig,
        reviewModel: "anthropic/claude-sonnet",
        summaryModel: "",
        extractModel: "deepseek/deepseek-chat",
      },
    })
    render(<ModelRoutesView projectPath="C:/proj" />)
    expect(screen.getByTestId("model-routes-base-id").textContent).toContain("openai/gpt-4o-mini")

    expect(screen.getByTestId("model-route-writing").textContent).toContain("跟随主模型")
    expect(screen.getByTestId("model-route-review").textContent).toContain("anthropic/claude-sonnet")
    expect(screen.getByTestId("model-route-review").textContent).toContain("专用覆盖")
    expect(screen.getByTestId("model-route-summary").textContent).toContain("跟随主模型")
    expect(screen.getByTestId("model-route-extract").textContent).toContain("deepseek/deepseek-chat")
    expect(screen.getByTestId("model-route-extract").textContent).toContain("专用覆盖")
    expect(screen.getByTestId("model-routes-no-providers").textContent).toContain("尚未保存任何模型服务配置")

    // 动态修改 store：组件无需重挂载即刻同步
    act(() => {
      useWikiStore.setState({
        novelConfig: {
          ...useWikiStore.getState().novelConfig,
          summaryModel: "openai/gpt-4o",
        },
      })
    })
    expect(screen.getByTestId("model-route-summary").textContent).toContain("专用覆盖")
    expect(screen.getByTestId("model-route-summary").textContent).toContain("openai/gpt-4o")
  })

  it("store 全空 → 诚实「尚未配置可用模型」文案", () => {
    render(<ModelRoutesView projectPath="C:/proj" />)
    expect(screen.getByTestId("model-routes-empty").textContent).toContain("尚未配置可用模型")
    expect(screen.queryByTestId("model-routes-base")).toBeNull()
  })

  it("多模型协同开启时展示写作/审稿席位，并支持跳转模型设置与写作路由设置", () => {
    useWikiStore.setState({
      defaultLlmModel: "openai/gpt-4o",
      novelConfig: {
        ...useWikiStore.getState().novelConfig,
        consensusEnabled: true,
        consensusWritingModels: ["openai/gpt-4o", "anthropic/claude-sonnet"],
        consensusReviewModels: { consistency: ["deepseek/deepseek-r1"] },
      },
      providerConfigs: {
        openai: {
          label: "OpenAI",
          savedModels: [
            { id: "m1", name: "gpt-4o", model: "gpt-4o", createdAt: 0 },
            { id: "m2", name: "o3", model: "o3", createdAt: 0 },
          ],
        },
        deepseek: { savedModels: [] },
      },
    })
    render(<ModelRoutesView projectPath="C:/proj" />)

    const consensus = screen.getByTestId("model-routes-consensus")
    expect(consensus.textContent).toContain("openai/gpt-4o")
    expect(consensus.textContent).toContain("anthropic/claude-sonnet")
    expect(consensus.textContent).toContain("deepseek/deepseek-r1")

    expect(screen.queryByTestId("model-routes-no-providers")).toBeNull()
    expect(screen.getByTestId("model-routes-providers").textContent).toContain("共 2 个")
    expect(screen.getByTestId("model-provider-openai").textContent).toContain("已保存模型 2 个")
    expect(screen.getByTestId("model-provider-deepseek").textContent).toContain("已保存模型 0 个")

    fireEvent.click(screen.getByTestId("model-routes-open-llm-settings"))
    expect(useWikiStore.getState().activeSettingsCategory).toBe("llm")
    expect(useWikiStore.getState().activeView).toBe("settings")

    const openNovelBtn = screen.getByTestId("model-routes-open-novel-settings")
    expect(openNovelBtn.textContent).toContain("前往写作规则设置")
    fireEvent.click(openNovelBtn)
    expect(useWikiStore.getState().activeSettingsCategory).toBe("novel")
    expect(useWikiStore.getState().activeView).toBe("settings")
  })

  it("loadModelRoutesSnapshot：纯装载返回 4 条任务路由与来源摘要", () => {
    const state = useWikiStore.getState()
    const snapshot = loadModelRoutesSnapshot({
      llmConfig: { ...state.llmConfig, model: "" },
      novelConfig: { ...state.novelConfig, reviewModel: "anthropic/claude-x", summaryModel: "", extractModel: "" },
      defaultLlmModel: "openai/gpt-4o",
      aiChatModel: "",
      providerConfigs: {
        openai: {
          label: "OpenAI",
          savedModels: [{ id: "m1", name: "gpt-4o", model: "gpt-4o", createdAt: 0 }],
        },
      },
    })
    expect(snapshot).not.toBeNull()
    expect(snapshot?.routes).toHaveLength(4)
    expect(snapshot?.routes.find((r) => r.task === "writing")?.lockedTemperature).toBe(0.8)
    expect(snapshot?.routes.find((r) => r.task === "review")?.lockedTemperature).toBe(0.15)
    expect(snapshot?.routes.find((r) => r.task === "review")?.isOverride).toBe(true)
    expect(snapshot?.routes.find((r) => r.task === "writing")?.isOverride).toBe(false)
    expect(snapshot?.roleRoutes).toHaveLength(3)
    expect(snapshot?.roleRoutes.find((r) => r.task === "planner")).toMatchObject({
      isOverride: false,
      lockedTemperature: 0.5,
      fallbackTarget: "primary",
    })
    expect(snapshot?.roleRoutes.find((r) => r.task === "polish")).toMatchObject({
      isOverride: false,
      lockedTemperature: 0.6,
      fallbackTarget: "primary",
    })
    expect(snapshot?.roleRoutes.find((r) => r.task === "canon_audit")).toMatchObject({
      isOverride: false,
      lockedTemperature: 0.15,
      fallbackTarget: "review",
      resolvedModel: "anthropic/claude-x",
    })
    expect(snapshot?.sources).toEqual([{ id: "openai", label: "OpenAI", savedModelCount: 1 }])

    expect(
      loadModelRoutesSnapshot({
        llmConfig: { ...state.llmConfig, model: "" },
        novelConfig: {
          ...state.novelConfig,
          reviewModel: "",
          summaryModel: "",
          extractModel: "",
          plannerModel: "",
          polishModel: "",
          canonAuditModel: "",
        },
        defaultLlmModel: "  ",
        aiChatModel: "",
        providerConfigs: {},
      }),
    ).toBeNull()
  })

  it("Phase 3: 展示分角色温度锁定条与三条可选角色路由（canon_audit 跟随审稿模型并支持独立覆盖）", () => {
    useWikiStore.setState({
      defaultLlmModel: "openai/gpt-4o",
      aiChatModel: "openai/gpt-4o-mini",
      novelConfig: {
        ...useWikiStore.getState().novelConfig,
        reviewModel: "anthropic/claude-sonnet",
        plannerModel: "google/gemini-2.5-pro",
        polishModel: "",
        canonAuditModel: "",
      },
    })
    render(<ModelRoutesView projectPath="C:/proj" />)

    const tempLocks = screen.getByTestId("model-routes-temp-locks")
    expect(tempLocks.textContent).toContain("0.5")
    expect(tempLocks.textContent).toContain("0.8")
    expect(tempLocks.textContent).toContain("0.6")
    expect(tempLocks.textContent).toContain("0.15")

    expect(screen.getByTestId("model-route-temp-writing").textContent).toContain("0.8")
    expect(screen.getByTestId("model-route-temp-review").textContent).toContain("0.15")

    const optionalSection = screen.getByTestId("model-routes-optional-roles")
    expect(optionalSection).toBeTruthy()
    expect(screen.getByTestId("model-route-planner").textContent).toContain("google/gemini-2.5-pro")
    expect(screen.getByTestId("model-route-planner").textContent).toContain("专用覆盖")
    expect(screen.getByTestId("model-route-temp-planner").textContent).toContain("0.5")

    expect(screen.getByTestId("model-route-polish").textContent).toContain("跟随主模型")
    expect(screen.getByTestId("model-route-temp-polish").textContent).toContain("0.6")

    expect(screen.getByTestId("model-route-canon_audit").textContent).toContain("anthropic/claude-sonnet")
    expect(screen.getByTestId("model-route-canon_audit").textContent).toContain("跟随审稿模型")
    expect(screen.getByTestId("model-route-temp-canon_audit").textContent).toContain("0.15")

    act(() => {
      useWikiStore.setState({
        novelConfig: {
          ...useWikiStore.getState().novelConfig,
          canonAuditModel: "deepseek/deepseek-reasoner",
        },
      })
    })
    expect(screen.getByTestId("model-route-canon_audit").textContent).toContain("deepseek/deepseek-reasoner")
    expect(screen.getByTestId("model-route-canon_audit").textContent).toContain("专用覆盖")
  })

  it("支持页内直接编辑 extract/summary/canon_audit 路由、智能回填已保存模型、保存失败回滚与 AGY 快捷入口", async () => {
    useWikiStore.setState({
      project: { id: "p-route", path: "C:/proj" } as ReturnType<typeof useWikiStore.getState>["project"],
      defaultLlmModel: "",
      aiChatModel: "",
      providerConfigs: {
        ollama: {
          enabled: true,
          label: "Ollama",
          savedModels: [{ id: "m1", name: "qwen", model: "qwen2.5:7b", createdAt: 1 }],
        },
      },
      novelConfig: {
        ...useWikiStore.getState().novelConfig,
        reviewModel: "anthropic/claude-sonnet",
        reviewBeforeSave: true,
      },
    })

    render(<ModelRoutesView projectPath="C:/proj" />)

    // 1. 取消 extract 跟随 → aiChatModel 为空时智能选用已启用保存模型 ollama/qwen2.5:7b
    fireEvent.click(screen.getByTestId("model-route-follow-extract"))
    await waitFor(() => {
      expect(useWikiStore.getState().novelConfig.extractModel).toBe("ollama/qwen2.5:7b")
      expect(routeMocks.saveNovelConfig).toHaveBeenCalled()
    })

    // 2. 通过下拉选择 deepseek/deepseek-chat 并再次勾选跟随清空
    const extractRow = screen.getByTestId("model-route-extract")
    const extractSelect = extractRow.querySelector("select") as HTMLSelectElement
    fireEvent.change(extractSelect, { target: { value: "deepseek/deepseek-chat" } })
    await waitFor(() => {
      expect(useWikiStore.getState().novelConfig.extractModel).toBe("deepseek/deepseek-chat")
    })
    fireEvent.click(screen.getByTestId("model-route-follow-extract"))
    await waitFor(() => {
      expect(useWikiStore.getState().novelConfig.extractModel).toBe("")
    })

    // 3. canon_audit 取消跟随 → 优先回填 reviewModel
    fireEvent.click(screen.getByTestId("model-route-follow-canon_audit"))
    await waitFor(() => {
      expect(useWikiStore.getState().novelConfig.canonAuditModel).toBe("anthropic/claude-sonnet")
    })

    // 4. 持久化失败 → 回滚字段并 toast.error
    routeMocks.saveNovelConfig.mockRejectedValueOnce(new Error("disk write denied"))
    fireEvent.click(screen.getByTestId("model-route-follow-summary"))
    await waitFor(() => {
      expect(routeMocks.toastError).toHaveBeenCalledWith("disk write denied")
      expect(useWikiStore.getState().novelConfig.summaryModel).toBe("")
    })

    // 5. 快捷入口：顶栏与 extract 旁的向量设置、黄金混合卡片自动提取切换、审稿卡片内的关闭自动审稿 / 外部控制 / ACP 审校槽
    fireEvent.click(screen.getByTestId("hybrid-toggle-auto-ingest"))
    await waitFor(() => {
      expect(useWikiStore.getState().novelConfig.autoIngestOnSave).toBe(false)
    })

    fireEvent.click(screen.getByTestId("model-routes-open-embedding-settings"))
    expect(useWikiStore.getState().activeSettingsCategory).toBe("embedding")
    expect(useWikiStore.getState().activeView).toBe("settings")

    fireEvent.click(screen.getByTestId("model-route-open-embedding"))
    expect(useWikiStore.getState().activeSettingsCategory).toBe("embedding")

    fireEvent.click(screen.getByTestId("review-disable-before-save"))
    await waitFor(() => {
      expect(useWikiStore.getState().novelConfig.reviewBeforeSave).toBe(false)
    })

    fireEvent.click(screen.getByTestId("review-open-external-control"))
    expect(useWikiStore.getState().activeSettingsCategory).toBe("external-control")
    expect(useWikiStore.getState().activeView).toBe("settings")

    fireEvent.click(screen.getByTestId("review-open-acp-reviewer"))
    expect(useAntigravityAcpStore.getState().activeSlot).toBe("reviewer")
    expect(useWikiStore.getState().activeView).toBe("antigravityAcp")
  })

  it("支持行内逐任务测试模型（直接命中、审稿回退、主模型回退与失败报错）", async () => {
    useWikiStore.setState({
      defaultLlmModel: "openai/gpt-4o",
      novelConfig: {
        ...useWikiStore.getState().novelConfig,
        reviewModel: "anthropic/claude-sonnet",
        extractModel: "ollama/qwen2.5:7b",
      },
    })

    let resolvePending!: (v: { model: string; content: string; usedFallbackModel: boolean }) => void
    routeMocks.testNovelModel
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolvePending = resolve
          }),
      )
      .mockResolvedValueOnce({ model: "claude-sonnet", content: "ok", usedFallbackModel: true })
      .mockResolvedValueOnce({ model: "gpt-4o", content: "ok", usedFallbackModel: true })
      .mockRejectedValueOnce(new Error("401 unauthorized"))

    render(<ModelRoutesView projectPath="C:/proj" />)

    const extractBtn = screen.getByTestId("model-route-test-extract")
    fireEvent.click(extractBtn)
    expect(extractBtn).toBeDisabled()
    expect(screen.getByTestId("model-route-test-result-extract").textContent).toContain("测试中")

    await act(async () => {
      resolvePending({ model: "qwen2.5:7b", content: "ok", usedFallbackModel: false })
    })
    await waitFor(() => {
      expect(screen.getByTestId("model-route-test-result-extract").textContent).toContain("qwen2.5:7b")
    })

    fireEvent.click(screen.getByTestId("model-route-test-canon_audit"))
    await waitFor(() => {
      expect(screen.getByTestId("model-route-test-result-canon_audit").textContent).toContain(
        "claude-sonnet",
      )
    })

    fireEvent.click(screen.getByTestId("model-route-test-summary"))
    await waitFor(() => {
      expect(screen.getByTestId("model-route-test-result-summary").textContent).toContain("gpt-4o")
    })

    fireEvent.click(screen.getByTestId("model-route-test-review"))
    await waitFor(() => {
      expect(screen.getByTestId("model-route-test-result-review").textContent).toContain("401 unauthorized")
    })
  })

  it("零 API Key 空态仍展示 AGY 黄金混合状态卡片并支持一键切换自动提取与跳转", async () => {
    render(<ModelRoutesView projectPath="C:/proj" />)
    expect(screen.getByTestId("model-routes-hybrid-card")).toHaveAttribute(
      "data-memory-mode",
      "pure_subscription",
    )

    fireEvent.click(screen.getByTestId("hybrid-toggle-auto-ingest"))
    await waitFor(() => {
      expect(useWikiStore.getState().novelConfig.autoIngestOnSave).toBe(false)
    })

    fireEvent.click(screen.getByTestId("hybrid-open-novel-settings"))
    expect(useWikiStore.getState().activeSettingsCategory).toBe("novel")

    fireEvent.click(screen.getByTestId("hybrid-open-acp-reviewer"))
    expect(useAntigravityAcpStore.getState().activeSlot).toBe("reviewer")
    expect(useAntigravityAcpStore.getState().pendingSlotHandoff).toBe("reviewer")
    expect(useWikiStore.getState().activeView).toBe("antigravityAcp")
  })

  it("黄金混合首配（仅已启用 savedModels、无主模型）直接渲染页内路由编辑器而不锁死空态", () => {
    useWikiStore.setState({
      defaultLlmModel: "",
      aiChatModel: "",
      llmConfig: { ...useWikiStore.getState().llmConfig, model: "" },
      providerConfigs: {
        ollama: {
          enabled: true,
          label: "Ollama",
          savedModels: [{ id: "m1", name: "qwen", model: "qwen2.5:7b", createdAt: 1 }],
        },
      },
    })

    render(<ModelRoutesView projectPath="C:/proj" />)
    expect(screen.queryByTestId("model-routes-empty")).toBeNull()
    expect(screen.getByTestId("model-route-extract")).toBeInTheDocument()
    expect(screen.getByTestId("model-route-follow-extract")).toBeChecked()
  })

  it("无 aiChatModel 与 savedModels 时取消跟随仅本地展开选择器，不向磁盘写脏空格且不弹回", () => {
    useWikiStore.setState({
      defaultLlmModel: "",
      aiChatModel: "",
      llmConfig: { ...useWikiStore.getState().llmConfig, model: "legacy-gpt" },
      providerConfigs: {},
    })

    render(<ModelRoutesView projectPath="C:/proj" />)
    const followBox = screen.getByTestId("model-route-follow-extract") as HTMLInputElement
    const extractRow = screen.getByTestId("model-route-extract")
    const select = extractRow.querySelector("select") as HTMLSelectElement

    expect(followBox.checked).toBe(true)
    expect(select.disabled).toBe(true)

    fireEvent.click(followBox)
    expect(followBox.checked).toBe(false)
    expect(select.disabled).toBe(false)
    expect(routeMocks.saveNovelConfig).not.toHaveBeenCalled()

    // 勾回跟随同样不触发无效落盘
    fireEvent.click(followBox)
    expect(followBox.checked).toBe(true)
    expect(routeMocks.saveNovelConfig).not.toHaveBeenCalled()
  })

  it("串行队列前序保存失败后，后续成功写入绝不复活前序失败字段", async () => {
    useWikiStore.setState({
      project: { id: "p-queue", path: "C:/proj" } as ReturnType<typeof useWikiStore.getState>["project"],
      defaultLlmModel: "",
      aiChatModel: "",
      providerConfigs: {
        ollama: {
          enabled: true,
          savedModels: [{ id: "m1", name: "qwen", model: "qwen2.5:7b", createdAt: 1 }],
        },
      },
    })

    let rejectFirst!: (err: Error) => void
    routeMocks.saveNovelConfig
      .mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectFirst = reject
          }),
      )
      .mockResolvedValueOnce(undefined)

    render(<ModelRoutesView projectPath="C:/proj" />)

    // 连续触发更新 A（extractModel，稍后失败）与更新 B（summaryModel，随后成功）
    fireEvent.click(screen.getByTestId("model-route-follow-extract"))
    fireEvent.click(screen.getByTestId("model-route-follow-summary"))

    await waitFor(() => {
      expect(routeMocks.saveNovelConfig).toHaveBeenCalledTimes(1)
    })

    await act(async () => {
      rejectFirst(new Error("first write failed"))
    })

    await waitFor(() => {
      expect(routeMocks.saveNovelConfig).toHaveBeenCalledTimes(2)
    })
    const secondSaved = (
      routeMocks.saveNovelConfig.mock.calls[1] as unknown[]
    )[0] as { extractModel: string; summaryModel: string }
    expect(secondSaved.extractModel).toBe("")
    expect(secondSaved.summaryModel).toBe("ollama/qwen2.5:7b")
    expect(useWikiStore.getState().novelConfig.extractModel).toBe("")
    expect(useWikiStore.getState().novelConfig.summaryModel).toBe("ollama/qwen2.5:7b")
  })

  it("C2 单源文案：全跟随摘要指向本页下方直配，返回链接明确标注「前往写作规则设置」", () => {
    // 1. 空态（零 API Key）下的返回链接与 AGY 卡片提示指向本页直接配置
    const { rerender } = render(<ModelRoutesView projectPath="C:/proj" />)
    expect(screen.getByTestId("model-routes-open-novel-settings").textContent).toContain("前往写作规则设置")
    expect(screen.getByTestId("hybrid-check-extract-summary").textContent).toContain(
      "在此页直接指定提取与摘要模型",
    )
    expect(screen.getByTestId("hybrid-check-extract-summary").textContent).not.toContain("或小说设置中")

    // 2. 已配主模型且全部环节跟随主模型 → 状态摘要引导在下方直接指定，不再指向写作设置
    act(() => {
      useWikiStore.setState({
        defaultLlmModel: "openai/gpt-4o",
      })
    })
    rerender(<ModelRoutesView projectPath="C:/proj" />)
    const viewText = screen.getByTestId("model-routes-view").textContent ?? ""
    expect(viewText).toContain("可直接在下方为审稿、摘要、提取或可选角色单独指定模型")
    expect(viewText).not.toContain("可在写作设置中")
    expect(screen.getByTestId("model-routes-open-novel-settings").textContent).toContain("前往写作规则设置")
  })
})
