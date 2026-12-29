// @vitest-environment jsdom
/**
 * novel-antigravity-hybrid-card.spec.tsx — AGY 黄金混合就绪卡片与审稿合规提示单测。
 */
import "@testing-library/jest-dom/vitest"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { useAntigravityAcpStore } from "@/stores/antigravity-acp-store"
import type { LlmConfig, NovelConfig, ProviderConfigs } from "@/stores/wiki-store"
import {
  NovelAntigravityHybridCard,
  NovelModelRoutesSummaryCard,
  NovelReviewAntigravityNotice,
  countEnabledSavedModels,
  openAntigravityAcpReviewerSlot,
  resolveFirstSavedModelKey,
  resolveRecommendedHybridModelKey,
} from "./novel-antigravity-hybrid-card"

const EMPTY_LLM: LlmConfig = {
  provider: "openai",
  apiKey: "",
  model: "",
  ollamaUrl: "",
  customEndpoint: "",
  maxContextSize: 128000,
}

const ACTIVE_LLM: LlmConfig = {
  provider: "openai",
  apiKey: "sk-live-key",
  model: "gpt-4o",
  ollamaUrl: "",
  customEndpoint: "",
  maxContextSize: 128000,
}

const BASE_NOVEL_CONFIG = {
  reviewModel: "",
  summaryModel: "",
  extractModel: "",
  autoIngestOnSave: true,
} as NovelConfig

afterEach(cleanup)

beforeEach(() => {
  useAntigravityAcpStore.setState({ activeSlot: "writer" })
})

describe("resolveFirstSavedModelKey & countEnabledSavedModels", () => {
  it("空值或空对象返回 null / 0", () => {
    expect(resolveFirstSavedModelKey(null)).toBeNull()
    expect(resolveFirstSavedModelKey(undefined)).toBeNull()
    expect(resolveFirstSavedModelKey({})).toBeNull()
    expect(countEnabledSavedModels(null)).toBe(0)
    expect(countEnabledSavedModels(undefined)).toBe(0)
    expect(countEnabledSavedModels({})).toBe(0)
  })

  it("忽略未启用内置源与空白模型，优先返回已启用内置源，再回退未禁用自定义源", () => {
    const configs: ProviderConfigs = {
      openai: {
        enabled: false,
        savedModels: [{ id: "m0", name: "gpt", model: "gpt-4o", createdAt: 1 }],
      },
      ollama: {
        enabled: true,
        savedModels: [
          { id: "m-blank", name: "blank", model: "   ", createdAt: 1 },
          { id: "m1", name: "qwen", model: " qwen2.5:7b ", createdAt: 2 },
        ],
      },
      "custom-disabled": {
        enabled: false,
        savedModels: [{ id: "c0", name: "x", model: "x", createdAt: 1 }],
      },
      "custom-open": {
        savedModels: [{ id: "c1", name: "ds", model: "deepseek-chat", createdAt: 2 }],
      },
    }
    expect(resolveFirstSavedModelKey(configs)).toBe("ollama/qwen2.5:7b")
    expect(countEnabledSavedModels(configs)).toBe(2)

    const customOnly: ProviderConfigs = {
      openai: { enabled: true, savedModels: [{ id: "b", name: "b", model: "", createdAt: 1 }] },
      "custom-disabled": {
        enabled: false,
        savedModels: [{ id: "c0", name: "x", model: "x", createdAt: 1 }],
      },
      "custom-open": {
        savedModels: [{ id: "c1", name: "ds", model: "deepseek-chat", createdAt: 2 }],
      },
    }
    expect(resolveFirstSavedModelKey(customOnly)).toBe("custom-open/deepseek-chat")
    expect(countEnabledSavedModels(customOnly)).toBe(1)

    const emptyAll: ProviderConfigs = {
      openai: { enabled: true },
      "custom-empty": { enabled: true, savedModels: [{ id: "e", name: "e", model: " ", createdAt: 1 }] },
    }
    ;(emptyAll as Record<string, unknown>)["ghost"] = undefined
    expect(resolveFirstSavedModelKey(emptyAll)).toBeNull()
    expect(countEnabledSavedModels(emptyAll)).toBe(0)
  })
})

describe("openAntigravityAcpReviewerSlot", () => {
  it("切换到 reviewer 槽位并跳转 antigravityAcp 视图，且兼容未传 setActiveView", () => {
    const setActiveView = vi.fn()
    openAntigravityAcpReviewerSlot(setActiveView)
    expect(useAntigravityAcpStore.getState().activeSlot).toBe("reviewer")
    expect(setActiveView).toHaveBeenCalledWith("antigravityAcp")

    useAntigravityAcpStore.setState({ activeSlot: "writer" })
    expect(() => openAntigravityAcpReviewerSlot(undefined)).not.toThrow()
    expect(useAntigravityAcpStore.getState().activeSlot).toBe("reviewer")
  })
})

describe("NovelAntigravityHybridCard", () => {
  it("pure_subscription 模式：展示 4 项清单、禁用无项目审校槽按钮并触发各设置快捷入口", () => {
    const onUpdateNovelConfig = vi.fn()
    const onOpenSettingsCategory = vi.fn()
    const onOpenAntigravityReviewer = vi.fn()

    render(
      <NovelAntigravityHybridCard
        llmConfig={EMPTY_LLM}
        novelConfig={{ ...BASE_NOVEL_CONFIG, autoIngestOnSave: false }}
        embeddingConfig={{ enabled: false }}
        providerConfigs={{}}
        hasProject={false}
        showNovelSettingsLink
        onUpdateNovelConfig={onUpdateNovelConfig}
        onOpenSettingsCategory={onOpenSettingsCategory}
        onOpenAntigravityReviewer={onOpenAntigravityReviewer}
      />,
    )

    const card = screen.getByTestId("novel-antigravity-hybrid-card")
    expect(card).toHaveAttribute("data-memory-mode", "pure_subscription")
    expect(screen.getByTestId("hybrid-check-provider")).toHaveAttribute("data-ready", "false")
    expect(screen.getByTestId("hybrid-check-extract-summary")).toHaveAttribute("data-ready", "false")
    expect(screen.getByTestId("hybrid-check-auto-ingest")).toHaveAttribute("data-ready", "false")
    expect(screen.getByTestId("hybrid-check-embedding")).toHaveAttribute("data-ready", "false")

    const reviewerBtn = screen.getByTestId("hybrid-open-acp-reviewer")
    expect(reviewerBtn).toBeDisabled()
    expect(reviewerBtn).toHaveAttribute("title")

    fireEvent.click(screen.getByTestId("hybrid-open-llm-settings"))
    expect(onOpenSettingsCategory).toHaveBeenCalledWith("llm")

    fireEvent.click(screen.getByTestId("hybrid-open-embedding-settings"))
    expect(onOpenSettingsCategory).toHaveBeenCalledWith("embedding")

    fireEvent.click(screen.getByTestId("hybrid-open-external-control"))
    expect(onOpenSettingsCategory).toHaveBeenCalledWith("external-control")

    fireEvent.click(screen.getByTestId("hybrid-open-novel-settings"))
    expect(onOpenSettingsCategory).toHaveBeenCalledWith("novel")

    fireEvent.click(screen.getByTestId("hybrid-toggle-auto-ingest"))
    expect(onUpdateNovelConfig).toHaveBeenCalledWith({ autoIngestOnSave: true })
  })

  it("golden_hybrid 模式：支持仅填一项的部分态与双全就绪态、开启审校槽按钮与关闭自动提取", () => {
    const onUpdateNovelConfig = vi.fn()
    const onOpenSettingsCategory = vi.fn()
    const onOpenAntigravityReviewer = vi.fn()
    const providerConfigs: ProviderConfigs = {
      ollama: {
        enabled: true,
        baseUrl: "http://127.0.0.1:11434",
        savedModels: [{ id: "m1", name: "qwen", model: "qwen2.5:7b", createdAt: 1 }],
      },
    }

    const { rerender } = render(
      <NovelAntigravityHybridCard
        llmConfig={EMPTY_LLM}
        novelConfig={{ ...BASE_NOVEL_CONFIG, extractModel: "ollama/qwen2.5:7b", summaryModel: "" }}
        embeddingConfig={{ enabled: true }}
        providerConfigs={providerConfigs}
        hasProject
        onUpdateNovelConfig={onUpdateNovelConfig}
        onOpenSettingsCategory={onOpenSettingsCategory}
        onOpenAntigravityReviewer={onOpenAntigravityReviewer}
      />,
    )

    expect(screen.getByTestId("novel-antigravity-hybrid-card")).toHaveAttribute(
      "data-memory-mode",
      "golden_hybrid",
    )
    expect(screen.getByTestId("hybrid-check-provider")).toHaveAttribute("data-ready", "true")
    expect(screen.getByTestId("hybrid-check-extract-summary")).toHaveAttribute("data-ready", "false")
    expect(screen.getByTestId("hybrid-check-extract-summary").textContent).toContain("ollama/qwen2.5:7b")
    expect(screen.getByTestId("hybrid-check-auto-ingest")).toHaveAttribute("data-ready", "true")
    expect(screen.getByTestId("hybrid-check-embedding")).toHaveAttribute("data-ready", "true")
    expect(screen.queryByTestId("hybrid-open-novel-settings")).toBeNull()

    // 另一侧部分态（仅 summaryModel 非空）
    rerender(
      <NovelAntigravityHybridCard
        llmConfig={EMPTY_LLM}
        novelConfig={{ ...BASE_NOVEL_CONFIG, extractModel: "", summaryModel: "ollama/qwen2.5:7b" }}
        embeddingConfig={{ enabled: true }}
        providerConfigs={providerConfigs}
        hasProject
        onUpdateNovelConfig={onUpdateNovelConfig}
        onOpenSettingsCategory={onOpenSettingsCategory}
        onOpenAntigravityReviewer={onOpenAntigravityReviewer}
      />,
    )
    expect(screen.getByTestId("hybrid-check-extract-summary")).toHaveAttribute("data-ready", "false")
    expect(screen.getByTestId("hybrid-check-extract-summary").textContent).toContain("ollama/qwen2.5:7b")

    // extract + summary 双全
    rerender(
      <NovelAntigravityHybridCard
        llmConfig={EMPTY_LLM}
        novelConfig={{
          ...BASE_NOVEL_CONFIG,
          extractModel: "ollama/qwen2.5:7b",
          summaryModel: "ollama/qwen2.5:7b",
        }}
        embeddingConfig={{ enabled: true }}
        providerConfigs={providerConfigs}
        hasProject
        onUpdateNovelConfig={onUpdateNovelConfig}
        onOpenSettingsCategory={onOpenSettingsCategory}
        onOpenAntigravityReviewer={onOpenAntigravityReviewer}
      />,
    )
    expect(screen.getByTestId("hybrid-check-extract-summary")).toHaveAttribute("data-ready", "true")

    const reviewerBtn = screen.getByTestId("hybrid-open-acp-reviewer")
    expect(reviewerBtn).not.toBeDisabled()
    fireEvent.click(reviewerBtn)
    expect(onOpenAntigravityReviewer).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByTestId("hybrid-toggle-auto-ingest"))
    expect(onUpdateNovelConfig).toHaveBeenCalledWith({ autoIngestOnSave: false })
  })

  it("full_api 模式与凭据缺失/无下方路由分支：精准反映 canAutoExtract 状态与步骤 2 引导", () => {
    const { rerender } = render(
      <NovelAntigravityHybridCard
        llmConfig={ACTIVE_LLM}
        novelConfig={{} as NovelConfig}
        providerConfigs={{}}
        hasProject
        hasInlineRoutesBelow={false}
        testId="custom-hybrid"
        onUpdateNovelConfig={vi.fn()}
        onOpenSettingsCategory={vi.fn()}
        onOpenAntigravityReviewer={vi.fn()}
      />,
    )
    expect(screen.getByTestId("custom-hybrid")).toHaveAttribute("data-memory-mode", "full_api")
    expect(screen.getByTestId("custom-hybrid-mode-badge")).toBeTruthy()
    expect(screen.getByTestId("hybrid-check-extract-summary").textContent).toContain("步骤 1")

    // 已填 extractModel + summaryModel 但对应服务商缺 API Key（canAutoExtract=false）→ 步骤 2 必须标未就绪
    rerender(
      <NovelAntigravityHybridCard
        llmConfig={EMPTY_LLM}
        novelConfig={{
          ...BASE_NOVEL_CONFIG,
          extractModel: "openai/gpt-4o-mini",
          summaryModel: "openai/gpt-4o-mini",
        }}
        providerConfigs={{
          openai: {
            enabled: true,
            apiKey: "",
            savedModels: [{ id: "m1", name: "4o-mini", model: "gpt-4o-mini", createdAt: 1 }],
          },
        }}
        hasProject
        testId="custom-hybrid"
        onUpdateNovelConfig={vi.fn()}
        onOpenSettingsCategory={vi.fn()}
        onOpenAntigravityReviewer={vi.fn()}
      />,
    )
    expect(screen.getByTestId("custom-hybrid")).toHaveAttribute(
      "data-memory-mode",
      "pure_subscription",
    )
    expect(screen.getByTestId("hybrid-check-extract-summary")).toHaveAttribute("data-ready", "false")
    expect(screen.getByTestId("hybrid-check-extract-summary").textContent).toContain("未激活")
  })
})

describe("NovelReviewAntigravityNotice", () => {
  it("无项目且 reviewBeforeSave=false 时禁用 ACP 按钮且隐藏防重审提示", () => {
    const onOpenAntigravityReviewer = vi.fn()
    const onOpenExternalControl = vi.fn()
    const onDisableReviewBeforeSave = vi.fn()

    render(
      <NovelReviewAntigravityNotice
        hasProject={false}
        reviewBeforeSave={false}
        onOpenAntigravityReviewer={onOpenAntigravityReviewer}
        onOpenExternalControl={onOpenExternalControl}
        onDisableReviewBeforeSave={onDisableReviewBeforeSave}
      />,
    )

    expect(screen.getByTestId("novel-review-antigravity-notice")).toBeTruthy()
    expect(screen.getByTestId("review-open-acp-reviewer")).toBeDisabled()
    expect(screen.queryByTestId("review-before-save-acp-hint")).toBeNull()

    fireEvent.click(screen.getByTestId("review-open-external-control"))
    expect(onOpenExternalControl).toHaveBeenCalledTimes(1)
  })

  it("有项目且 reviewBeforeSave=true 时允许打开 ACP 审校槽并一键关闭保存前自动审稿", () => {
    const onOpenAntigravityReviewer = vi.fn()
    const onOpenExternalControl = vi.fn()
    const onDisableReviewBeforeSave = vi.fn()

    render(
      <NovelReviewAntigravityNotice
        hasProject
        reviewBeforeSave
        onOpenAntigravityReviewer={onOpenAntigravityReviewer}
        onOpenExternalControl={onOpenExternalControl}
        onDisableReviewBeforeSave={onDisableReviewBeforeSave}
      />,
    )

    expect(screen.getByTestId("review-before-save-acp-hint")).toBeTruthy()
    fireEvent.click(screen.getByTestId("review-open-acp-reviewer"))
    expect(onOpenAntigravityReviewer).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByTestId("review-disable-before-save"))
    expect(onDisableReviewBeforeSave).toHaveBeenCalledTimes(1)
  })
})

describe("NovelModelRoutesSummaryCard", () => {
  it("实时展示 AGY 模式徽章、主模型回退、6 角色覆盖计数与一键打开模型路由回调", () => {
    const onOpenModelRoutes = vi.fn()
    const { rerender } = render(
      <NovelModelRoutesSummaryCard
        llmConfig={EMPTY_LLM}
        novelConfig={{ ...BASE_NOVEL_CONFIG, reviewModel: " " }}
        embeddingConfig={{ enabled: false }}
        providerConfigs={{}}
        aiChatModel=""
        defaultLlmModel=""
        onOpenModelRoutes={onOpenModelRoutes}
      />,
    )

    const card = screen.getByTestId("novel-model-routes-summary-card")
    expect(card).toHaveAttribute("data-memory-mode", "pure_subscription")
    expect(screen.getByTestId("novel-model-routes-summary-card-mode-badge")).toBeInTheDocument()
    expect(screen.getByTestId("novel-model-routes-summary-primary").textContent).toContain("未配置")
    // 脏空格不当作覆盖，6 个分环节均跟随
    expect(screen.getByTestId("novel-model-routes-summary-count").textContent).toContain("均跟随")

    fireEvent.click(screen.getByTestId("novel-open-model-routes"))
    expect(onOpenModelRoutes).toHaveBeenCalledTimes(1)

    // 切换为 golden_hybrid 且设置 reviewModel + extractModel（canon_audit 自动跟随审稿模型）
    rerender(
      <NovelModelRoutesSummaryCard
        llmConfig={EMPTY_LLM}
        novelConfig={{
          ...BASE_NOVEL_CONFIG,
          reviewModel: "anthropic/claude-sonnet",
          extractModel: "ollama/qwen2.5:7b",
          summaryModel: "",
          plannerModel: "",
          polishModel: "",
          canonAuditModel: "",
        }}
        embeddingConfig={{ enabled: true }}
        providerConfigs={{
          ollama: {
            enabled: true,
            baseUrl: "http://127.0.0.1:11434",
            savedModels: [{ id: "m1", name: "qwen", model: "qwen2.5:7b", createdAt: 1 }],
          },
        }}
        aiChatModel="openai/gpt-4o"
        defaultLlmModel="openai/gpt-4o-mini"
        onOpenModelRoutes={onOpenModelRoutes}
      />,
    )

    expect(screen.getByTestId("novel-model-routes-summary-card")).toHaveAttribute(
      "data-memory-mode",
      "golden_hybrid",
    )
    expect(screen.getByTestId("novel-model-routes-summary-primary").textContent).toContain("openai/gpt-4o")
    expect(screen.getByTestId("novel-model-routes-summary-count").textContent).toContain("2 / 6")
    expect(screen.getByTestId("novel-model-routes-summary-route-review").textContent).toContain(
      "anthropic/claude-sonnet",
    )
    expect(screen.getByTestId("novel-model-routes-summary-route-extract").textContent).toContain(
      "ollama/qwen2.5:7b",
    )
    expect(screen.getByTestId("novel-model-routes-summary-route-canon_audit").textContent).toContain(
      "跟随审稿模型",
    )

    // 切至 full_api 并验证 defaultLlmModel 回退
    rerender(
      <NovelModelRoutesSummaryCard
        llmConfig={ACTIVE_LLM}
        novelConfig={BASE_NOVEL_CONFIG}
        embeddingConfig={{ enabled: false }}
        providerConfigs={{}}
        aiChatModel=""
        defaultLlmModel="openai/gpt-4o-default"
        onOpenModelRoutes={onOpenModelRoutes}
      />,
    )
    expect(screen.getByTestId("novel-model-routes-summary-card")).toHaveAttribute(
      "data-memory-mode",
      "full_api",
    )
    expect(screen.getByTestId("novel-model-routes-summary-primary").textContent).toContain(
      "openai/gpt-4o-default",
    )
  })
})

describe("resolveRecommendedHybridModelKey & 一键启用黄金混合", () => {
  it("优先推荐本地 Ollama，其次轻量模型（flash/mini/haiku/deepseek-chat），并跳过 CLI-only 服务商", () => {
    expect(
      resolveRecommendedHybridModelKey({
        "claude-code": { enabled: true, savedModels: [{ id: "c", name: "claude", model: "claude-sonnet", createdAt: 1 }] },
        openai: {
          enabled: true,
          savedModels: [
            { id: "m1", name: "gpt-4o", model: "gpt-4o", createdAt: 1 },
            { id: "m2", name: "gpt-4o-mini", model: "gpt-4o-mini", createdAt: 2 },
          ],
        },
        ollama: {
          enabled: true,
          savedModels: [{ id: "o1", name: "qwen", model: "qwen2.5:7b", createdAt: 3 }],
        },
      }),
    ).toBe("ollama/qwen2.5:7b")

    expect(
      resolveRecommendedHybridModelKey({
        openai: {
          enabled: true,
          savedModels: [
            { id: "m1", name: "gpt-4o", model: "gpt-4o", createdAt: 1 },
            { id: "m2", name: "gpt-4o-mini", model: "gpt-4o-mini", createdAt: 2 },
          ],
        },
      }),
    ).toBe("openai/gpt-4o-mini")

    expect(
      resolveRecommendedHybridModelKey({
        "claude-code": { enabled: true, savedModels: [{ id: "c", name: "c", model: "sonnet", createdAt: 1 }] },
      }),
    ).toBeNull()
  })

  it("存在推荐轻量模型且未配齐时渲染一键启用横幅，点击仅补全空槽并开启 autoIngestOnSave", () => {
    const onUpdateNovelConfig = vi.fn()
    const providerConfigs: ProviderConfigs = {
      openai: {
        enabled: true,
        apiKey: "sk-lite",
        savedModels: [{ id: "m1", name: "mini", model: "gpt-4o-mini", createdAt: 1 }],
      },
    }
    const { rerender } = render(
      <NovelAntigravityHybridCard
        llmConfig={EMPTY_LLM}
        novelConfig={{ ...BASE_NOVEL_CONFIG, extractModel: "custom/my-ext", summaryModel: "", autoIngestOnSave: false }}
        providerConfigs={providerConfigs}
        hasProject
        onUpdateNovelConfig={onUpdateNovelConfig}
        onOpenSettingsCategory={vi.fn()}
        onOpenAntigravityReviewer={vi.fn()}
      />,
    )

    expect(screen.getByTestId("hybrid-one-click-banner")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("hybrid-one-click-enable"))
    expect(onUpdateNovelConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        taskModels: expect.objectContaining({
          extract: "custom/my-ext",
          summary: "openai/gpt-4o-mini",
        }),
        autoIngestOnSave: true,
      }),
    )

    // 双全且 autoIngestOnSave=true 时自动隐藏一键启用横幅
    rerender(
      <NovelAntigravityHybridCard
        llmConfig={EMPTY_LLM}
        novelConfig={{
          ...BASE_NOVEL_CONFIG,
          extractModel: "openai/gpt-4o-mini",
          summaryModel: "openai/gpt-4o-mini",
          autoIngestOnSave: true,
        }}
        providerConfigs={providerConfigs}
        hasProject
        onUpdateNovelConfig={onUpdateNovelConfig}
        onOpenSettingsCategory={vi.fn()}
        onOpenAntigravityReviewer={vi.fn()}
      />,
    )
    expect(screen.queryByTestId("hybrid-one-click-banner")).toBeNull()
  })
})
