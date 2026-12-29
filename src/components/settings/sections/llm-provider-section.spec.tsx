// @vitest-environment jsdom
// MIT License - Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT
//
// 100% coverage spec for src/components/settings/sections/llm-provider-section.tsx

import { describe, expect, it, beforeEach, afterEach, vi } from "vitest"
import { cleanup, configure } from "@testing-library/react"
// 全量负载下持久化链变慢：放宽 waitFor 默认超时，避免时序偶发
configure({ asyncUtilTimeout: 5000 })
import {
  render,
  screen,
  fireEvent,
  waitFor,
  within,
  act,
  setupDomGlobals,
} from "@/test-helpers/component-test-utils"
import { LlmProviderSection } from "./llm-provider-section"
import { selectLlmSlice } from "@/stores/store-config-slices"
import { HttpTimeoutControls, ReasoningControls } from "./llm-provider-widgets"
import type { LlmPreset } from "@/lib/llm-config/llm-presets"
import zhLocale from "@/i18n/zh.json"

function lookupZhOrPending(key: string): string {
  return lookupZhLocale(key) ?? key
}

function lookupZhLocale(key: string): string | undefined {
  let o: unknown = zhLocale
  for (const p of key.split(".")) {
    if (o == null || typeof o !== "object") return undefined
    o = (o as Record<string, unknown>)[p]
  }
  return typeof o === "string" ? o : undefined
}

// ── hoisted mocks ────────────────────────────────────────────────────────────

const mocks = vi.hoisted(() => {
  const state: {
    project: { id: string; name: string; path: string } | null
    providerConfigs: Record<string, any>
    activePresetId: string | null
    llmConfig: Record<string, unknown>
    aiChatModel: string
    defaultLlmModel: string
    setProviderConfigs: (c: Record<string, any>) => void
    setActivePresetId: (id: string | null) => void
    setLlmConfig: ReturnType<typeof vi.fn>
    setAiChatModel: ReturnType<typeof vi.fn>
    setDefaultLlmModel: ReturnType<typeof vi.fn>
    setActiveView: ReturnType<typeof vi.fn>
    setActiveSettingsCategory: ReturnType<typeof vi.fn>
  } = {
    project: { id: "proj-demo", name: "Demo Novel", path: "C:\\books\\demo" },
    providerConfigs: {},
    activePresetId: null,
    llmConfig: {
      provider: "openai",
      apiKey: "",
      model: "",
      ollamaUrl: "http://localhost:11434",
      customEndpoint: "",
      maxContextSize: 204800,
      reasoning: { mode: "auto" },
      localCliIsolation: false,
    },
    aiChatModel: "",
    defaultLlmModel: "",
    setProviderConfigs: (configs) => {
      state.providerConfigs = configs
    },
    setActivePresetId: (id) => {
      state.activePresetId = id
    },
    setLlmConfig: vi.fn(),
    setAiChatModel: vi.fn((m: string) => {
      state.aiChatModel = m
    }),
    setDefaultLlmModel: vi.fn((m: string) => {
      state.defaultLlmModel = m
    }),
    setActiveView: vi.fn(),
    setActiveSettingsCategory: vi.fn(),
  }
  const store = {
    data: {} as Record<string, unknown>,
    get: vi.fn(async (key: string) => store.data[key] ?? null),
    set: vi.fn(async (key: string, value: unknown) => {
      store.data[key] = value
    }),
    save: vi.fn(async () => {}),
  }
  const useWikiStore = Object.assign(
    vi.fn((selector: (s: typeof state) => unknown) => selector(state)),
    { getState: () => state },
  )
  return {
    state,
    useWikiStore,
    store,
    t: vi.fn((key: string, params?: Record<string, unknown>) => {
      const base = lookupZhOrPending(key)
      // keep interpolations visible for {model}/{message} labels
      if (params && typeof params.model === "string") return `${base}:${params.model}`
      if (params && typeof params.message === "string") return params.message
      if (params && typeof params.name === "string") return base.replace("{{name}}", params.name)
      return base
    }),
    LLM_PRESETS: [] as LlmPreset[],
    resolveConfig: vi.fn((_preset?: LlmPreset) => ({
      provider: "openai",
      apiKey: "",
      model: "",
      ollamaUrl: "http://localhost:11434",
      customEndpoint: "",
      maxContextSize: 204800,
      reasoning: { mode: "auto" },
      localCliIsolation: false,
    })),
    normalizeEndpoint: vi.fn((raw: string) => ({ normalized: raw, changed: false })),
    isTauri: vi.fn(() => false),
    invoke: vi.fn<() => Promise<{ installed: boolean; version: string | null; path: string | null; error: string | null }>>(async () => ({ installed: true, version: "2.1.0", path: "/usr/bin/claude", error: null })),
    fetchLlmModelList: vi.fn(async () => ({ models: ["m-alpha", "m-beta"] })),
    batch: {
      state: {
        loading: false,
        success: false,
        message: "",
        failedModels: undefined as string[] | undefined,
      },
      // invoke the buildConfig callback so the source arrows are executed
      runBatchTest: vi.fn(async (models: string[], buildConfig: (m: string) => unknown) => {
        ;(models ?? []).forEach((m) => buildConfig(m))
      }),
      retryFailed: vi.fn(async (buildConfig: (m: string) => unknown) => {
        buildConfig("m-alpha")
      }),
    },
    recordModelOptions: vi.fn(),
    setLlmConfig: vi.fn(),
    getCursorProxyStatus: vi.fn(),
    stopCursorProxy: vi.fn(),
    toastError: vi.fn(),
    migrateAllSecretsToVault: vi.fn<() => Promise<{ vaultAvailable: boolean; migratedCount: number; failedCount: number }>>(),
    isOsVaultAvailable: vi.fn<() => Promise<boolean>>(),
    vaultDegradationState: null as { degraded: boolean; reason: string; failedKeyCount: number; lastDegradedAt: string | null } | null,
  }
})

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({ t: mocks.t }),
}))

vi.mock("@/stores/wiki-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/wiki-store")>()
  return {
    ...actual,
      useWikiStore: mocks.useWikiStore,
      DEFAULT_NOVEL_CONFIG: {},
      DEFAULT_RERANK_CONFIG: {},
    
  }
})

vi.mock("@/lib/llm-config/llm-presets", () => ({
  LLM_PRESETS: mocks.LLM_PRESETS,
}))

// 只替换 resolveConfig；clampHttpTimeoutMs / HTTP_TIMEOUT_LIMITS 用真实实现
// （纯函数且与断言直接相关：超时钳制用例要验真实上下限，替身会失去意义）。
vi.mock("@/lib/llm-config/preset-resolver", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/llm-config/preset-resolver")>()
  return { ...actual, resolveConfig: mocks.resolveConfig }
})

vi.mock("@/lib/endpoint-normalizer", () => ({
  normalizeEndpoint: mocks.normalizeEndpoint,
}))

vi.mock("@/lib/platform", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/platform")>()
  return {
    ...actual,
      isTauri: mocks.isTauri,
    
  }
})

vi.mock("@/lib/cursor-cli-proxy", () => ({
  getCursorProxyStatus: mocks.getCursorProxyStatus,
  stopCursorProxy: mocks.stopCursorProxy,
}))

vi.mock("@/lib/azure-openai", () => ({
  AZURE_OPENAI_API_VERSION: "2024-10-21",
}))

vi.mock("@tauri-apps/api/core", () => ({
  invoke: mocks.invoke,
}))

vi.mock("@/lib/toast", () => ({
  toast: { success: vi.fn(), error: mocks.toastError, info: vi.fn() },
}))

vi.mock("@/lib/settings-model-list", () => ({
  fetchLlmModelList: mocks.fetchLlmModelList,
}))

vi.mock("../hooks/use-batch-model-test", () => ({
  useBatchModelTest: () => ({
    modelTestState: mocks.batch.state,
    runBatchTest: mocks.batch.runBatchTest,
    retryFailed: mocks.batch.retryFailed,
  }),
}))

vi.mock("../model-select-input", () => ({
  ModelSelectInput: (props: {
    value: string
    options: string[]
    onChange: (v: string) => void
    inputPlaceholder?: string
    selectPlaceholder?: string
  }) => {
    mocks.recordModelOptions(props.options)
    return (
      <input
        data-testid="model-select-input"
        value={props.value}
        placeholder={props.inputPlaceholder}
        onChange={(e) => props.onChange(e.target.value)}
      />
    )
  },
}))

vi.mock("./saved-models-manager", () => ({
  SavedModelsManager: (props: {
    savedModels: { model: string; id: string }[]
    onChange: (m: unknown[]) => void
  }) => (
    <div>
      <span data-testid="saved-models-count">{props.savedModels.length}</span>
      <button data-testid="saved-models-clear" onClick={() => props.onChange([])}>
        clear-all
      </button>
    </div>
  ),
}))

vi.mock("./custom-provider-cards", () => ({
  CustomProviderCards: () => <div data-testid="custom-provider-cards">cards</div>,
}))

vi.mock("@/lib/web-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/web-store")>()
  return {
    ...actual,
      getStore: async () => mocks.store,
    
  }
})

vi.mock("@/lib/project-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/project-store")>()
  return {
    ...actual,
    migrateAllSecretsToVault: (...args: Parameters<typeof actual.migrateAllSecretsToVault>) =>
      mocks.migrateAllSecretsToVault.getMockImplementation()
        ? mocks.migrateAllSecretsToVault(...args)
        : actual.migrateAllSecretsToVault(...args),
  }
})

vi.mock("@/lib/credential-ref-helpers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/credential-ref-helpers")>()
  return {
    ...actual,
    getVaultDegradationState: () => mocks.vaultDegradationState ?? actual.getVaultDegradationState(),
    isOsVaultAvailable: () =>
      mocks.isOsVaultAvailable.getMockImplementation()
        ? mocks.isOsVaultAvailable()
        : actual.isOsVaultAvailable(),
  }
})

// ── default preset set (provider-branch coverage) ────────────────────────────

const DEFAULT_PRESETS: LlmPreset[] = [
  {
    id: "my-custom",
    label: "MyCustom",
    provider: "custom",
    apiMode: "chat_completions",
    baseUrl: "https://api.example.com/v1",
    baseUrlByMode: {
      chat_completions: "https://api.example.com/v1",
      anthropic_messages: "https://api.example.com/anthropic",
    },
    suggestedModels: ["m1", "m2"],
    suggestedContextSize: 131072,
    defaultModel: "dm",
    hint: "custom hint",
  },
  { id: "ollama-local", label: "OllamaLocal", provider: "ollama", baseUrl: "http://localhost:11434" },
  {
    id: "azure-prod",
    label: "AzureProd",
    provider: "azure",
    baseUrl: "https://x.openai.azure.com",
    azureApiVersion: "2024-10-21",
    suggestedModels: ["dep-a"],
  },
  {
    id: "claude-cli",
    label: "ClaudeCli",
    provider: "claude-code",
    defaultModel: "claude-sonnet-4-6",
    suggestedModels: ["claude-opus-4-7"],
  },
  { id: "codex-cli", label: "CodexCli", provider: "codex-cli", defaultModel: "gpt-5.4-mini" },
  { id: "cursor-cli", label: "CursorCli", provider: "cursor-cli", defaultModel: "claude-sonnet-4-6" },
  {
    id: "openai-main",
    label: "OpenAI",
    provider: "openai",
    defaultModel: "gpt-4o",
    suggestedModels: ["gpt-4o", "gpt-4o-mini"],
    suggestedContextSize: 128000,
  },
  // No baseUrl → EndpointField renders its default placeholder; also no
  // suggestedModels → ModelPicker renders input-only.
  {
    id: "custom-nobase",
    label: "CustomNoBase",
    provider: "custom",
    apiMode: "chat_completions",
    defaultModel: "nobase-model",
  },
]

const EXPAND = "展开配置"
const FETCH_BTN = "拉取模型"
const TEST_BTN = "测试模型"

// ── helpers ──────────────────────────────────────────────────────────────────

/** Find the card container (rounded-lg border row) for the given label text. */
function cardByLabel(label: string): HTMLElement {
  const el = screen.getByText(label)
  let node: HTMLElement | null = el
  while (node && !String(node.className).includes("rounded-lg border")) {
    node = node.parentElement
  }
  return node as HTMLElement
}

function expandCard(card: HTMLElement) {
  fireEvent.click(within(card).getByTitle(EXPAND))
}

function modelInput(card: HTMLElement): HTMLInputElement {
  return within(card).getByTestId("model-select-input") as HTMLInputElement
}

beforeEach(() => {
  setupDomGlobals()
  mocks.state.project = { id: "proj-demo", name: "Demo Novel", path: "C:\\books\\demo" }
  mocks.state.providerConfigs = {}
  mocks.state.activePresetId = null
  mocks.state.aiChatModel = ""
  mocks.state.defaultLlmModel = ""
  mocks.state.llmConfig = {
    provider: "openai",
    apiKey: "",
    model: "",
    ollamaUrl: "http://localhost:11434",
    customEndpoint: "",
    maxContextSize: 204800,
    reasoning: { mode: "auto" },
    localCliIsolation: false,
  }
  mocks.state.setAiChatModel.mockClear()
  mocks.state.setDefaultLlmModel.mockClear()
  // The vi.mock factory captured the ORIGINAL array reference at import
  // time, so mutate in place rather than reassign.
  mocks.LLM_PRESETS.splice(0, mocks.LLM_PRESETS.length, ...DEFAULT_PRESETS.map((p) => ({ ...p })))
  mocks.batch.state = { loading: false, success: false, message: "", failedModels: undefined }
  mocks.batch.runBatchTest.mockClear()
  mocks.batch.retryFailed.mockClear()
  mocks.resolveConfig.mockClear()
  mocks.setLlmConfig = vi.fn()
  mocks.state.setLlmConfig = vi.fn()
  mocks.normalizeEndpoint.mockClear()
  mocks.normalizeEndpoint.mockImplementation((raw: string) => ({ normalized: raw, changed: false }))
  mocks.fetchLlmModelList.mockClear()
  mocks.fetchLlmModelList.mockResolvedValue({ models: ["m-alpha", "m-beta"] })
  mocks.invoke.mockClear()
  mocks.invoke.mockResolvedValue({ installed: true, version: "2.1.0", path: "/usr/bin/claude", error: null })
  mocks.isTauri.mockClear()
  mocks.isTauri.mockReturnValue(false)
  mocks.store.get.mockClear()
  mocks.store.set.mockClear()
  mocks.store.save.mockClear()
  mocks.store.data = {}
  mocks.recordModelOptions.mockClear()
  mocks.toastError.mockClear()
  mocks.migrateAllSecretsToVault.mockReset()
  mocks.isOsVaultAvailable.mockReset()
  mocks.vaultDegradationState = null
  mocks.useWikiStore.mockClear()
  mocks.getCursorProxyStatus.mockClear()
  mocks.stopCursorProxy.mockClear()
  mocks.getCursorProxyStatus.mockResolvedValue({
    healthy: true,
    base_url: "http://127.0.0.1:8765",
    managed: true,
    error: null,
  })
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

// ── tests ────────────────────────────────────────────────────────────────────

describe("LlmProviderSection — section shell & row header", () => {
  it("renders title/description, custom provider cards and one row per preset (custom preset excluded)", () => {
    const { rerender } = render(<LlmProviderSection />)
    expect(screen.getByText("大语言/LLM模型")).toBeInTheDocument()
    expect(screen.getByText("配置不同大语言模型服务商的 API Key、模型和连接方式。自定义模型保留在最上方，LLM Wiki 预设模型在下方可单独启用。")).toBeInTheDocument()
    expect(screen.getByTestId("custom-provider-cards")).toBeInTheDocument()
    for (const p of DEFAULT_PRESETS) {
      expect(screen.getByText(p.label)).toBeInTheDocument()
    }
    // the `custom` preset id is filtered out by the section itself
    mocks.LLM_PRESETS.push({ id: "custom", label: "HiddenCustom", provider: "custom" })
    rerender(<LlmProviderSection />)
    expect(screen.queryByText("HiddenCustom")).not.toBeInTheDocument()
  })

  it("shows configuredBadge when override has config but provider is not enabled", () => {
    mocks.state.providerConfigs = { "openai-main": { apiKey: "sk-x" } }
    render(<LlmProviderSection />)
    const card = cardByLabel("OpenAI")
    expect(within(card).getByText("已配置")).toBeInTheDocument()
    expect(within(card).queryByText(/enabledBadge/)).not.toBeInTheDocument()
  })

  it("shows enabledBadge with saved-model count when enabled with saved models", () => {
    mocks.state.providerConfigs = {
      "openai-main": {
        enabled: true,
        savedModels: [{ id: "m0", name: "gpt-4o", model: "gpt-4o", createdAt: 1 }],
      },
    }
    render(<LlmProviderSection />)
    const card = cardByLabel("OpenAI")
    expect(within(card).getByText("已启用 {{count}} 个模型")).toBeInTheDocument()
    expect(within(card).queryByText("已配置")).not.toBeInTheDocument()
  })

  it("expand/collapse toggles the config panel and chevron title", () => {
    const { rerender } = render(<LlmProviderSection />)
    const card = cardByLabel("OpenAI")
    expandCard(card)
    rerender(<LlmProviderSection />)
    expect(within(card).getByTitle("收起配置")).toBeInTheDocument()
    expect(within(card).queryByLabelText("settings.sections.llm.apiKey")).not.toBeInTheDocument()
    // collapse again
    fireEvent.click(within(card).getByTitle("收起配置"))
    rerender(<LlmProviderSection />)
    expect(within(card).getByTitle(EXPAND)).toBeInTheDocument()
  })

  it("toggleEnabled flips enabled state and persists (activePresetId null → no llm save)", async () => {
    const { rerender } = render(<LlmProviderSection />)
    let card = cardByLabel("OpenAI")
    fireEvent.click(within(card).getByTitle("启用此模型"))
    expect(mocks.state.providerConfigs["openai-main"]?.enabled).toBe(true)
    await waitFor(() => {
      expect(mocks.store.set).toHaveBeenCalledWith("providerConfigs", expect.anything())
      expect(mocks.store.set).toHaveBeenCalledWith("activePresetId", null)
    })
    expect(mocks.store.set).not.toHaveBeenCalledWith("llmConfig", expect.anything())

    // flip back (mock store is not reactive → force a re-render)
    mocks.state.providerConfigs = { "openai-main": { enabled: true } }
    rerender(<LlmProviderSection />)
    card = cardByLabel("OpenAI")
    fireEvent.click(within(card).getByTitle("停用此模型"))
    expect(mocks.state.providerConfigs["openai-main"]?.enabled).toBe(false)
  })

  it("toggleActive updates activePresetId and persists (via updateOverride path)", async () => {
    // toggleActive is never wired into PresetRow (prop is dropped), so the
    // active-preset flow is driven through updateOverride below; here we
    // assert the persist side of an active preset refresh.
    mocks.state.activePresetId = "openai-main"
    render(<LlmProviderSection />)
    const card = cardByLabel("OpenAI")
    expandCard(card)
    const keyInput = within(card).getByPlaceholderText("输入 API Key")
    fireEvent.change(keyInput, { target: { value: "sk-live" } })
    expect(mocks.state.providerConfigs["openai-main"].apiKey).toBe("sk-live")
    // live refresh: id === activePresetId && preset found → resolveConfig + setLlmConfig
    expect(mocks.resolveConfig).toHaveBeenCalled()
    expect(mocks.state.setLlmConfig).toHaveBeenCalled()
    // persist: saveProviderConfigs + saveActivePresetId + saveLlmConfig
    await waitFor(() => {
      expect(mocks.store.set).toHaveBeenCalledWith("providerConfigs", expect.anything())
      expect(mocks.store.set).toHaveBeenCalledWith("activePresetId", "openai-main")
      expect(mocks.store.set).toHaveBeenCalledWith("llmConfig", expect.anything())
    })
    // saved badge appears
    expect(within(card).getByText("已保存")).toBeInTheDocument()
  })

  it("updateOverride with an unknown active preset skips live refresh and llm save", async () => {
    mocks.state.activePresetId = "ghost-preset"
    render(<LlmProviderSection />)
    const card = cardByLabel("OpenAI")
    expandCard(card)
    const keyInput = within(card).getByPlaceholderText("输入 API Key")
    fireEvent.change(keyInput, { target: { value: "sk-x" } })
    expect(mocks.state.providerConfigs["openai-main"].apiKey).toBe("sk-x")
    // preset not found → no live refresh (setLlmConfig), no llm config save;
    // resolveConfig itself is called by each row's useMemo, so assert setLlmConfig.
    expect(mocks.state.setLlmConfig).not.toHaveBeenCalled()
    await waitFor(() => {
      expect(mocks.store.set).toHaveBeenCalledWith("providerConfigs", expect.anything())
      expect(mocks.store.set).toHaveBeenCalledWith("activePresetId", "ghost-preset")
    })
    expect(mocks.store.set).not.toHaveBeenCalledWith("llmConfig", expect.anything())
  })

  it("saved badge timeout with overlapping updates to different presets (cur !== id branch)", async () => {
    vi.useFakeTimers()
    render(<LlmProviderSection />)
    const openai = cardByLabel("OpenAI")
    expandCard(openai)
    const azure = cardByLabel("AzureProd")
    expandCard(azure)
    const keyOpenai = within(openai).getByPlaceholderText("输入 API Key")
    const keyAzure = within(azure).getByPlaceholderText("输入 API Key")
    fireEvent.change(keyOpenai, { target: { value: "sk-1" } })
    await act(async () => { await vi.advanceTimersByTimeAsync(10) })
    fireEvent.change(keyAzure, { target: { value: "sk-2" } })
    await act(async () => {
      // first timeout (openai) fires while savedId is azure-prod → cur !== id
      await vi.advanceTimersByTimeAsync(1600)
    })
    expect(within(openai).queryByText("已保存")).not.toBeInTheDocument()
    expect(within(azure).queryByText("已保存")).not.toBeInTheDocument()
  })

  it("persist rejection surfaces toast.error", async () => {
    render(<LlmProviderSection />)
    const card = cardByLabel("OpenAI")
    expandCard(card)
    // updateOverride path: saveProviderConfigs rejects → catch 调 toast.error
    mocks.store.set.mockRejectedValueOnce(new Error("save-boom"))
    const keyInput = within(card).getByPlaceholderText("输入 API Key")
    fireEvent.change(keyInput, { target: { value: "sk-x" } })
    await waitFor(() => {
      expect(mocks.state.providerConfigs["openai-main"].apiKey).toBe("sk-x")
    })
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalled())
    // toggleEnabled path: persist rejects → catch 调 toast.error
    mocks.toastError.mockClear()
    mocks.store.set.mockRejectedValueOnce(new Error("save-boom-2"))
    fireEvent.click(within(card).getByTitle("启用此模型"))
    expect(mocks.state.providerConfigs["openai-main"]?.enabled).toBe(true)
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalled())
  })

  it("enabled preset without savedModels evaluates the enabledBadge guard with empty list", () => {
    mocks.state.providerConfigs = { "openai-main": { enabled: true } }
    render(<LlmProviderSection />)
    expect(screen.queryByText("settings.sections.llm.enabledBadge")).not.toBeInTheDocument()
    const card = cardByLabel("OpenAI")
    expect(within(card).queryByText(/enabledBadge/)).not.toBeInTheDocument()
  })

  it("ModelSelectInput falls back to the model placeholder when inputPlaceholder is empty", () => {
    mocks.t.mockImplementation((key: string, params?: Record<string, unknown>) => {
      if (key === "settings.sections.shared.modelManualPlaceholder") return ""
      if (params && typeof params.model === "string") return `${lookupZhOrPending(key)}:${params.model}`
      if (params && typeof params.message === "string") return params.message
      const base = lookupZhOrPending(key)
      return params && typeof params.name === "string" ? base.replace("{{name}}", params.name) : base
    })
    render(<LlmProviderSection />)
    const card = cardByLabel("OpenAI")
    expandCard(card)
    expect(modelInput(card).placeholder).toBe("gpt-4o")
  })
})

describe("LlmProviderSection — custom provider panel (apiMode / endpoint / model)", () => {
  it("switches apiMode and flips baseUrl when baseUrlByMode declares a per-wire URL", () => {
    const { rerender } = render(<LlmProviderSection />)
    const card = cardByLabel("MyCustom")
    expandCard(card)
    fireEvent.click(within(card).getByText("OpenAI 兼容"))
    expect(mocks.state.providerConfigs["my-custom"].apiMode).toBe("chat_completions")
    // anthropic mode flips the URL (declared in baseUrlByMode)
    rerender(<LlmProviderSection />)
    fireEvent.click(within(card).getByText("Anthropic 兼容"))
    expect(mocks.state.providerConfigs["my-custom"].apiMode).toBe("anthropic_messages")
    expect(mocks.state.providerConfigs["my-custom"].baseUrl).toBe("https://api.example.com/anthropic")
    // responses mode has no per-wire URL → only apiMode changes
    rerender(<LlmProviderSection />)
    fireEvent.click(within(card).getByText("Responses API"))
    expect(mocks.state.providerConfigs["my-custom"].apiMode).toBe("responses")
    expect(mocks.state.providerConfigs["my-custom"].baseUrl).toBe("https://api.example.com/anthropic")
  })

  it("edits the endpoint field and auto-applies normalization on blur", async () => {
    mocks.normalizeEndpoint.mockImplementation(() => ({
      normalized: "https://cleaned.example.com/v1",
      changed: true,
      warning: "warn-msg",
    }))
    render(<LlmProviderSection />)
    const card = cardByLabel("MyCustom")
    expandCard(card)
    const input = within(card).getByPlaceholderText("https://api.example.com/v1")
    fireEvent.change(input, { target: { value: "https://api.example.com/v1/chat/completions" } })
    // hint block: AlertCircle path + will-use code + auto-apply + warning
    expect(within(card).getByText("将使用")).toBeInTheDocument()
    expect(within(card).getByText("，失焦后自动应用")).toBeInTheDocument()
    expect(within(card).getByText("https://cleaned.example.com/v1")).toBeInTheDocument()
    expect(within(card).getByText("warn-msg")).toBeInTheDocument()
    expect(mocks.state.providerConfigs["my-custom"].baseUrl).toBe("https://api.example.com/v1/chat/completions")
    // blur applies the normalized value
    fireEvent.blur(input)
    expect(mocks.state.providerConfigs["my-custom"].baseUrl).toBe("https://cleaned.example.com/v1")
  })

  it("endpoint hint renders warning-only (blue) state and does not auto-apply on blur", () => {
    mocks.normalizeEndpoint.mockImplementation((raw: string) => ({
      normalized: raw,
      changed: false,
      warning: "only-warn",
    }))
    render(<LlmProviderSection />)
    const card = cardByLabel("MyCustom")
    expandCard(card)
    const input = within(card).getByPlaceholderText("https://api.example.com/v1")
    fireEvent.change(input, { target: { value: "https://api.example.com/v1" } })
    expect(within(card).getByText("only-warn")).toBeInTheDocument()
    expect(within(card).queryByText("将使用")).not.toBeInTheDocument()
    fireEvent.blur(input)
    // unchanged value → not auto-applied (no onChange for baseUrl)
    expect(mocks.state.providerConfigs["my-custom"]?.baseUrl).toBeUndefined()
  })

  it("endpoint hint hidden when value empty or unchanged without warning", () => {
    render(<LlmProviderSection />)
    const card = cardByLabel("MyCustom")
    expandCard(card)
    const input = within(card).getByPlaceholderText("https://api.example.com/v1")
    expect(within(card).queryByText("将使用")).not.toBeInTheDocument()
    fireEvent.change(input, { target: { value: "https://api.example.com/v1" } })
    expect(within(card).queryByText("将使用")).not.toBeInTheDocument()
  })

  it("endpoint hint shows the emptyValue fallback when normalized value is empty", () => {
    mocks.normalizeEndpoint.mockImplementation(() => ({
      normalized: "",
      changed: true,
      warning: "warn-empty",
    }))
    render(<LlmProviderSection />)
    const card = cardByLabel("MyCustom")
    expandCard(card)
    const input = within(card).getByPlaceholderText("https://api.example.com/v1")
    fireEvent.change(input, { target: { value: "https://x.example.com" } })
    expect(within(card).getByText("未填写")).toBeInTheDocument()
    expect(within(card).getByText("warn-empty")).toBeInTheDocument()
  })

  it("endpoint placeholder falls back to the default when preset has no baseUrl", () => {
    render(<LlmProviderSection />)
    const card = cardByLabel("CustomNoBase")
    expandCard(card)
    expect(within(card).getByPlaceholderText("https://your-api.example.com/v1")).toBeInTheDocument()
    // no suggestedModels → ModelPicker renders the input alone
    expect(within(card).queryByTitle(/useModel/)).not.toBeInTheDocument()
  })

  it("ollama panel shows endpoint field but no apiKey field", () => {
    render(<LlmProviderSection />)
    const card = cardByLabel("OllamaLocal")
    expandCard(card)
    expect(within(card).getByPlaceholderText("http://localhost:11434")).toBeInTheDocument()
    expect(within(card).queryByLabelText("settings.sections.llm.apiKey")).not.toBeInTheDocument()
    const input = within(card).getByPlaceholderText("http://localhost:11434")
    fireEvent.change(input, { target: { value: "http://127.0.0.1:11434" } })
    expect(mocks.state.providerConfigs["ollama-local"].baseUrl).toBe("http://127.0.0.1:11434")
  })
})

describe("LlmProviderSection — azure panel", () => {
  it("renders azure endpoint, apiVersion input, model family select and api key", () => {
    render(<LlmProviderSection />)
    const card = cardByLabel("AzureProd")
    expandCard(card)
    const endpoint = within(card).getByPlaceholderText("https://x.openai.azure.com")
    fireEvent.change(endpoint, { target: { value: "https://my.openai.azure.com" } })
    expect(mocks.state.providerConfigs["azure-prod"].baseUrl).toBe("https://my.openai.azure.com")
    // azure mode feeds the endpoint normalizer as mode="azure"
    expect(mocks.normalizeEndpoint).toHaveBeenCalledWith("https://my.openai.azure.com", "azure")

    const versionInput = within(card).getByDisplayValue("2024-10-21")
    fireEvent.change(versionInput, { target: { value: "2024-12-01" } })
    expect(mocks.state.providerConfigs["azure-prod"].azureApiVersion).toBe("2024-12-01")

    const select = card.querySelector("select") as HTMLSelectElement
    fireEvent.change(select, { target: { value: "gpt5" } })
    expect(mocks.state.providerConfigs["azure-prod"].azureModelFamily).toBe("gpt5")

    const keyInput = within(card).getByPlaceholderText("输入 API Key")
    fireEvent.change(keyInput, { target: { value: "az-key" } })
    expect(mocks.state.providerConfigs["azure-prod"].apiKey).toBe("az-key")
  })

  it("falls back to AZURE_OPENAI_API_VERSION default when override is empty", () => {
    render(<LlmProviderSection />)
    const card = cardByLabel("AzureProd")
    expandCard(card)
    expect(within(card).getByDisplayValue("2024-10-21")).toBeInTheDocument()
    const select = card.querySelector("select") as HTMLSelectElement
    expect(select.value).toBe("auto")
  })
})

describe("LlmProviderSection — local CLI pills", () => {
  it("claude pill: non-Tauri → error state with desktop-only message", async () => {
    mocks.isTauri.mockReturnValue(false)
    render(<LlmProviderSection />)
    const card = cardByLabel("ClaudeCli")
    expandCard(card)
    await waitFor(() => {
      expect(within(card).getByText("仅桌面应用可检测 CLI 状态。")).toBeInTheDocument()
    })
    expect(within(card).getByText(/可执行/)).toBeInTheDocument()
    expect(within(card).getByText(/安装后再重新检查/)).toBeInTheDocument()
    expect(within(card).getByText("npm i -g @anthropic-ai/claude-code")).toBeInTheDocument()
  })

  it("claude pill: Tauri + installed → ok state with version/path and recheck", async () => {
    mocks.isTauri.mockReturnValue(true)
    mocks.invoke.mockResolvedValue({ installed: true, version: "2.1.0", path: "/usr/bin/claude", error: null })
    render(<LlmProviderSection />)
    const card = cardByLabel("ClaudeCli")
    expandCard(card)
    await waitFor(() => {
      expect(within(card).getByText(/Claude CLI 可用/)).toBeInTheDocument()
    })
    expect(within(card).getByText("此为模型运输层：ContextPack 与草稿由 Niko Buddy 装配。写小说不是在 Claude Code 交互会话里跑 agent。")).toBeInTheDocument()
    expect(within(card).getByText("/usr/bin/claude")).toBeInTheDocument()
    expect(within(card).getByText(/如果运行时报认证错误/)).toBeInTheDocument()
    // recheck with no version → versionSuffix falsy branch
    mocks.invoke.mockResolvedValue({ installed: true, version: null, path: null, error: null })
    fireEvent.click(within(card).getByText("重新检查"))
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("claude_cli_detect"))
  })

  it("claude pill: invoke reports not-installed → error state with claudeUnavailable", async () => {
    mocks.isTauri.mockReturnValue(true)
    mocks.invoke.mockResolvedValue({ installed: false, version: null, path: null, error: null })
    render(<LlmProviderSection />)
    const card = cardByLabel("ClaudeCli")
    expandCard(card)
    await waitFor(() => {
      expect(within(card).getByText("未检测到 Claude CLI。")).toBeInTheDocument()
    })
  })

  it("claude pill: invoke rejects — Error message then plain-string String(e)", async () => {
    // CliProbeStrip 同页挂载并行抢占 claude_cli_detect：Once 只够一次消费，改持续拒绝保证 pill 可达。
    mocks.isTauri.mockReturnValue(true)
    mocks.invoke.mockRejectedValue(new Error("detect-boom"))
    render(<LlmProviderSection />)
    const card = cardByLabel("ClaudeCli")
    expandCard(card)
    await waitFor(() => {
      expect(within(card).getByText("detect-boom")).toBeInTheDocument()
    })
    mocks.invoke.mockRejectedValue("detect-boom-plain")
    fireEvent.click(within(card).getByText("重新检查"))
    await waitFor(() => {
      expect(within(card).getByText("detect-boom-plain")).toBeInTheDocument()
    })
  })

  it("claude pill: pending invoke → loading state with disabled recheck", () => {
    mocks.isTauri.mockReturnValue(true)
    mocks.invoke.mockReturnValue(new Promise(() => {}))
    render(<LlmProviderSection />)
    const card = cardByLabel("ClaudeCli")
    expandCard(card)
    expect(within(card).getByText("检查中...")).toBeInTheDocument()
    expect(within(card).getByText("正在检查 claude 命令...")).toBeInTheDocument()
    const recheck = within(card).getByText("检查中...").closest("button")
    expect(recheck).toBeDisabled()
  })

  it("codex pill: ok and err states (codex_cli_detect)", async () => {
    mocks.isTauri.mockReturnValue(true)
    mocks.invoke.mockResolvedValue({ installed: true, version: "0.1.0", path: "/usr/local/bin/codex", error: null })
    render(<LlmProviderSection />)
    const card = cardByLabel("CodexCli")
    expandCard(card)
    await waitFor(() => {
      expect(within(card).getByText(/Codex CLI 可用/)).toBeInTheDocument()
    })
    expect(within(card).getByText("/usr/local/bin/codex")).toBeInTheDocument()
    expect(within(card).getByText(/完成 Codex 登录/)).toBeInTheDocument()

    // recheck with no version → versionSuffix falsy branch
    mocks.invoke.mockResolvedValueOnce({ installed: true, version: null, path: null, error: null })
    fireEvent.click(within(card).getByText("重新检查"))
    await waitFor(() => {
      expect(within(card).getByText(/Codex CLI 可用/)).toBeInTheDocument()
    })
    // mock t 无插值：versionSuffix 为空时渲染模板原文，仅断言旧版本号消失
    expect(within(card).queryByText("2.1.0")).not.toBeInTheDocument()

    // not installed → r.installed falsy → err state with codexUnavailable fallback
    mocks.invoke.mockResolvedValueOnce({ installed: false, version: null, path: null, error: null })
    fireEvent.click(within(card).getByText("重新检查"))
    await waitFor(() => {
      expect(within(card).getByText("未检测到 Codex CLI。")).toBeInTheDocument()
    })

    // Error rejection → e.message branch
    mocks.invoke.mockRejectedValueOnce(new Error("codex-boom"))
    fireEvent.click(within(card).getByText("重新检查"))
    await waitFor(() => {
      expect(within(card).getByText("codex-boom")).toBeInTheDocument()
    })

    // plain-string rejection → String(e) message
    mocks.invoke.mockRejectedValueOnce("codex-boom-plain")
    fireEvent.click(within(card).getByText("重新检查"))
    await waitFor(() => {
      expect(within(card).getByText("codex-boom-plain")).toBeInTheDocument()
    })
  })

  it("localCliIsolation toggle flips override and text", () => {
    const { rerender } = render(<LlmProviderSection />)
    const card = cardByLabel("ClaudeCli")
    expandCard(card)
    expect(within(card).getByText("未隔离：使用本机 CLI 登录状态与全部本地配置。")).toBeInTheDocument()
    fireEvent.click(within(card).getByLabelText("隔离本地 CLI 配置"))
    expect(mocks.state.providerConfigs["claude-cli"].localCliIsolation).toBe(true)
    rerender(<LlmProviderSection />)
    expect(within(card).getByText("已隔离（部分）：本机 CLI 登录仍生效，Claude Code 仍读取用户设置与 CLAUDE.md。")).toBeInTheDocument()
    fireEvent.click(within(card).getByLabelText("隔离本地 CLI 配置"))
    expect(mocks.state.providerConfigs["claude-cli"].localCliIsolation).toBe(false)
  })

  it("localCliIsolation toggle is offered for Claude/Codex only, not cursor-cli or ollama cards", async () => {
    mocks.getCursorProxyStatus.mockResolvedValue({
      healthy: true,
      base_url: "http://127.0.0.1:8765",
      managed: false,
      error: null,
    })
    render(<LlmProviderSection />)
    const codex = cardByLabel("CodexCli")
    expandCard(codex)
    expect(within(codex).getByLabelText("隔离本地 CLI 配置")).toBeInTheDocument()

    const cursor = cardByLabel("CursorCli")
    expandCard(cursor)
    await waitFor(() => {
      expect(mocks.getCursorProxyStatus).toHaveBeenCalled()
    })
    expect(within(cursor).getByTestId("model-select-input")).toBeInTheDocument()
    expect(within(cursor).queryByLabelText("隔离本地 CLI 配置")).not.toBeInTheDocument()

    const ollama = cardByLabel("OllamaLocal")
    expandCard(ollama)
    expect(within(ollama).getByTestId("model-select-input")).toBeInTheDocument()
    expect(within(ollama).queryByLabelText("隔离本地 CLI 配置")).not.toBeInTheDocument()
  })

  it("codex-cli timeout input: numeric clamp, NaN → undefined, out-of-range clamp", () => {
    const { rerender } = render(<LlmProviderSection />)
    const card = cardByLabel("CodexCli")
    expandCard(card)
    const timeoutInput = within(card).getByDisplayValue("10")
    // 失焦才提交：输入中途不夹值
    fireEvent.change(timeoutInput, { target: { value: "30" } })
    expect(mocks.state.providerConfigs["codex-cli"]?.codexCliTimeoutMinutes).toBeUndefined()
    fireEvent.blur(timeoutInput)
    expect(mocks.state.providerConfigs["codex-cli"].codexCliTimeoutMinutes).toBe(30)
    // 非数字在 number 输入里被清成 ""：失焦还原，不写入
    fireEvent.change(timeoutInput, { target: { value: "abc" } })
    fireEvent.blur(timeoutInput)
    expect(mocks.state.providerConfigs["codex-cli"].codexCliTimeoutMinutes).toBe(30)
    fireEvent.change(timeoutInput, { target: { value: "500" } })
    fireEvent.blur(timeoutInput)
    expect(mocks.state.providerConfigs["codex-cli"].codexCliTimeoutMinutes).toBe(240)
    fireEvent.change(timeoutInput, { target: { value: "0" } })
    fireEvent.keyDown(timeoutInput, { key: "Enter" })
    expect(mocks.state.providerConfigs["codex-cli"].codexCliTimeoutMinutes).toBe(1)
    // override present → derived value uses it
    mocks.state.providerConfigs["codex-cli"].codexCliTimeoutMinutes = 42
    rerender(<LlmProviderSection />)
    expect(within(card).getByDisplayValue("42")).toBeInTheDocument()
  })
})

describe("LlmProviderSection — api key, model picker, context & reasoning", () => {
  it("apiKey field edits override and is hidden for CLI/ollama providers", () => {
    render(<LlmProviderSection />)
    const card = cardByLabel("OpenAI")
    expandCard(card)
    const keyInput = within(card).getByPlaceholderText("输入 API Key")
    fireEvent.change(keyInput, { target: { value: "sk-123" } })
    expect(mocks.state.providerConfigs["openai-main"].apiKey).toBe("sk-123")
    // claude-code panel: no apiKey field
    const cliCard = cardByLabel("ClaudeCli")
    expandCard(cliCard)
    expect(within(cliCard).queryByLabelText("settings.sections.llm.apiKey")).not.toBeInTheDocument()
  })

  it("ModelPicker: chip click fills model, custom badge shows for unlisted value, clear resets", () => {
    const { rerender } = render(<LlmProviderSection />)
    const card = cardByLabel("OpenAI")
    expandCard(card)
    fireEvent.click(within(card).getByTitle("使用 {{model}}:gpt-4o"))
    expect(mocks.state.providerConfigs["openai-main"].model).toBe("gpt-4o")
    rerender(<LlmProviderSection />)
    // type an unlisted model → custom badge (t returns key:model)
    fireEvent.change(modelInput(card), { target: { value: "gpt-custom" } })
    expect(mocks.state.providerConfigs["openai-main"].model).toBe("gpt-custom")
    rerender(<LlmProviderSection />)
    expect(within(card).getByText("自定义：{{model}}:gpt-custom")).toBeInTheDocument()
    // click the custom-model chip → clears the model
    fireEvent.click(within(card).getByTitle("输入自定义模型 ID"))
    expect(mocks.state.providerConfigs["openai-main"].model).toBe("")
  })

  it("ModelPicker without suggestions renders input only (ollama)", () => {
    render(<LlmProviderSection />)
    const card = cardByLabel("OllamaLocal")
    expandCard(card)
    expect(within(card).queryByTitle(/useModel/)).not.toBeInTheDocument()
    fireEvent.change(modelInput(card), { target: { value: "llama3" } })
    expect(mocks.state.providerConfigs["ollama-local"].model).toBe("llama3")
  })

  it("context window selector writes maxContextSize", () => {
    render(<LlmProviderSection />)
    const card = cardByLabel("OpenAI")
    expandCard(card)
    fireEvent.click(within(card).getByText("256K"))
    expect(mocks.state.providerConfigs["openai-main"].maxContextSize).toBe(262144)
  })

  it("54 W3: maxOutputTokens 输入框读写 override（空=undefined，低于下限抬到 256）", () => {
    const { rerender } = render(<LlmProviderSection />)
    const card = cardByLabel("OpenAI")
    expandCard(card)
    const input = within(card).getByPlaceholderText("4096") as HTMLInputElement
    // 初始：无配置 → 空
    expect(input.value).toBe("")
    // 输入合法值 → 写入 override
    // 失焦才提交：敲 "4" 时不会被抬到 256
    fireEvent.change(input, { target: { value: "4" } })
    expect(mocks.state.providerConfigs["openai-main"]?.maxOutputTokens).toBeUndefined()
    fireEvent.change(input, { target: { value: "8192" } })
    fireEvent.blur(input)
    expect(mocks.state.providerConfigs["openai-main"].maxOutputTokens).toBe(8192)
    // 重渲染回读
    rerender(<LlmProviderSection />)
    expect((within(card).getByPlaceholderText("4096") as HTMLInputElement).value).toBe("8192")
    // 低于下限 → 提交时抬到 256
    const field = () => within(card).getByPlaceholderText("4096")
    fireEvent.change(field(), { target: { value: "100" } })
    fireEvent.blur(field())
    expect(mocks.state.providerConfigs["openai-main"].maxOutputTokens).toBe(256)
    // number 输入对非法字符在浏览器层过滤（abc → ""）→ 清空 → undefined（回到默认）
    fireEvent.change(field(), { target: { value: "abc" } })
    fireEvent.blur(field())
    expect(mocks.state.providerConfigs["openai-main"].maxOutputTokens).toBeUndefined()
    // 已为空时再清空：不写入
    fireEvent.change(field(), { target: { value: "" } })
    fireEvent.blur(field())
    expect(mocks.state.providerConfigs["openai-main"].maxOutputTokens).toBeUndefined()
  })

  it("ReasoningControls (exported): mode buttons + custom budget edge cases", () => {
    const onChange = vi.fn()
    const { rerender } = render(<ReasoningControls value={{ mode: "auto" }} onChange={onChange} />)
    const MODE_LABEL: Record<string, string> = { auto: "自动", off: "关闭", low: "低", medium: "中", high: "高", max: "最大", custom: "自定义" }
    for (const mode of ["off", "low", "medium", "high", "max", "custom"] as const) {
      fireEvent.click(screen.getByText(MODE_LABEL[mode]))
      expect(onChange).toHaveBeenLastCalledWith({ mode })
    }
    rerender(<ReasoningControls value={{ mode: "custom", budgetTokens: 0 }} onChange={onChange} />)
    const budget = screen.getByPlaceholderText("1024")
    fireEvent.change(budget, { target: { value: "2048" } })
    expect(onChange).toHaveBeenLastCalledWith({ mode: "custom", budgetTokens: 2048 })
    fireEvent.change(budget, { target: { value: "" } })
    expect(onChange).toHaveBeenLastCalledWith({ mode: "custom", budgetTokens: undefined })
    fireEvent.change(budget, { target: { value: "abc" } })
    expect(onChange).toHaveBeenLastCalledWith({ mode: "custom", budgetTokens: undefined })
    fireEvent.change(budget, { target: { value: "-5" } })
    expect(onChange).toHaveBeenLastCalledWith({ mode: "custom", budgetTokens: 0 })
  })

  it("reasoning controls inside a card write override.reasoning (incl. custom budget empty value)", () => {
    const { rerender } = render(<LlmProviderSection />)
    const card = cardByLabel("OpenAI")
    expandCard(card)
    fireEvent.click(within(card).getByText("关闭"))
    expect(mocks.state.providerConfigs["openai-main"].reasoning).toEqual({ mode: "off" })
    // custom mode with no budgetTokens → input value falls back to ""
    fireEvent.click(within(card).getByText("自定义"))
    expect(mocks.state.providerConfigs["openai-main"].reasoning).toEqual({ mode: "custom" })
    rerender(<LlmProviderSection />)
    expect((within(card).getByPlaceholderText("1024") as HTMLInputElement).value).toBe("")
  })
})

describe("LlmProviderSection — model list fetch & selection", () => {
  it("fetch succeeds → options render, selection toggles savedModels, textarea shows saved", async () => {
    const { rerender } = render(<LlmProviderSection />)
    const card = cardByLabel("OpenAI")
    expandCard(card)
    fireEvent.click(within(card).getByText(FETCH_BTN))
    await waitFor(() => {
      expect(within(card).getByText("点击模型标签选择/取消选择")).toBeInTheDocument()
    })
    expect(mocks.fetchLlmModelList).toHaveBeenCalled()
    expect(within(card).getByText("已拉取 {{count}} 个模型。")).toBeInTheDocument()
    expect(within(card).getByText("已拉取 {{count}} 个模型")).toBeInTheDocument()

    // select m-alpha
    fireEvent.click(within(card).getByRole("button", { name: "m-alpha" }))
    expect(mocks.state.providerConfigs["openai-main"].savedModels.map((m: any) => m.model)).toEqual(["m-alpha"])
    rerender(<LlmProviderSection />)
    expect(within(card).getByText("已选择 {{count}} 个")).toBeInTheDocument()
    // textarea lists the saved model
    expect(within(card).getByDisplayValue("m-alpha")).toBeInTheDocument()

    // collapse the selection area, then re-expand
    fireEvent.click(within(card).getByText("已拉取 {{count}} 个模型"))
    rerender(<LlmProviderSection />)
    expect(within(card).queryByText("点击模型标签选择/取消选择")).not.toBeInTheDocument()
    fireEvent.click(within(card).getByText("已拉取 {{count}} 个模型"))
    rerender(<LlmProviderSection />)

    // deselect m-alpha
    fireEvent.click(within(card).getByRole("button", { name: "m-alpha" }))
    expect(mocks.state.providerConfigs["openai-main"].savedModels).toEqual([])
    rerender(<LlmProviderSection />)
    expect(within(card).queryByDisplayValue("m-alpha")).not.toBeInTheDocument()
  })

  it("saved-models manager onChange writes savedModels override", async () => {
    mocks.state.providerConfigs = {
      "openai-main": {
        enabled: true,
        savedModels: [{ id: "m0", name: "gpt-4o", model: "gpt-4o", createdAt: 1 }],
      },
    }
    const { rerender } = render(<LlmProviderSection />)
    const card = cardByLabel("OpenAI")
    expandCard(card)
    fireEvent.click(within(card).getByTestId("saved-models-clear"))
    expect(mocks.state.providerConfigs["openai-main"].savedModels).toEqual([])
    rerender(<LlmProviderSection />)
    // enabledBadge count disappears with zero saved models
    expect(within(card).queryByText("settings.sections.llm.enabledBadge")).not.toBeInTheDocument()
  })

  it("fetch failure shows error message with exception text (Error and plain-string paths)", async () => {
    mocks.fetchLlmModelList.mockRejectedValueOnce(new Error("list-boom"))
    render(<LlmProviderSection />)
    const card = cardByLabel("OpenAI")
    expandCard(card)
    fireEvent.click(within(card).getByText(FETCH_BTN))
    await waitFor(() => {
      // t() interpolates {message} → the exception text is the message body
      expect(within(card).getByText("list-boom")).toBeInTheDocument()
    })
    expect(within(card).queryByText("settings.sections.shared.modelListFailed")).toBeNull()
    // plain-string rejection → String(error)
    mocks.fetchLlmModelList.mockRejectedValueOnce("string-list-error")
    fireEvent.click(within(card).getByText(FETCH_BTN))
    await waitFor(() => {
      expect(within(card).getByText("string-list-error")).toBeInTheDocument()
    })
  })

  it("fetch pending → loading label + both buttons disabled", () => {
    mocks.fetchLlmModelList.mockReturnValueOnce(new Promise(() => {}))
    render(<LlmProviderSection />)
    const card = cardByLabel("OpenAI")
    expandCard(card)
    fireEvent.click(within(card).getByText(FETCH_BTN))
    expect(within(card).getByText("拉取中...")).toBeInTheDocument()
    expect(within(card).getByText("拉取中...").closest("button")).toBeDisabled()
    expect(within(card).getByText(TEST_BTN).closest("button")).toBeDisabled()
  })

  it("changing endpoint/apiKey resets fetched model options (useEffect cleanup)", async () => {
    render(<LlmProviderSection />)
    const card = cardByLabel("OpenAI")
    expandCard(card)
    fireEvent.click(within(card).getByText(FETCH_BTN))
    await waitFor(() => {
      expect(within(card).getByText("点击模型标签选择/取消选择")).toBeInTheDocument()
    })
    // typing a new apiKey triggers the reset effect → options cleared
    const keyInput = within(card).getByPlaceholderText("输入 API Key")
    fireEvent.change(keyInput, { target: { value: "sk-2" } })
    expect(within(card).queryByText("点击模型标签选择/取消选择")).not.toBeInTheDocument()
    expect(within(card).queryByText(FETCH_BTN)).not.toBeNull()
  })

  it("runSelectedModelTest uses saved models when present, else the current model", () => {
    mocks.state.providerConfigs = {
      "openai-main": {
        savedModels: [{ id: "m0", name: "saved-x", model: "saved-x", createdAt: 1 }],
      },
    }
    render(<LlmProviderSection />)
    const card = cardByLabel("OpenAI")
    expandCard(card)
    fireEvent.click(within(card).getByText(TEST_BTN))
    expect(mocks.batch.runBatchTest).toHaveBeenCalledWith(["saved-x"], expect.any(Function))
  })

  it("runSelectedModelTest falls back to preset default model when override model empty", () => {
    render(<LlmProviderSection />)
    const card = cardByLabel("OpenAI")
    expandCard(card)
    fireEvent.click(within(card).getByText(TEST_BTN))
    expect(mocks.batch.runBatchTest).toHaveBeenCalledWith(["gpt-4o"], expect.any(Function))
  })

  it("batch test loading → test button disabled and shows testing label", () => {
    mocks.batch.state.loading = true
    render(<LlmProviderSection />)
    const card = cardByLabel("OpenAI")
    expandCard(card)
    fireEvent.click(within(card).getByText("测试中..."))
    expect(mocks.batch.runBatchTest).not.toHaveBeenCalled()
  })

  it("failed models render retry UI and retryFailed fires", () => {
    mocks.batch.state = {
      loading: false,
      success: false,
      message: "part-fail",
      failedModels: ["m-alpha"],
    }
    render(<LlmProviderSection />)
    const card = cardByLabel("OpenAI")
    expandCard(card)
    expect(within(card).getByText("失败模型：")).toBeInTheDocument()
    expect(within(card).getByText("part-fail")).toBeInTheDocument()
    fireEvent.click(within(card).getByText("重试失败模型"))
    expect(mocks.batch.retryFailed).toHaveBeenCalledTimes(1)
    expect(mocks.batch.retryFailed).toHaveBeenCalledWith(expect.any(Function))
  })

  it("batch test success message renders (emerald state)", () => {
    mocks.batch.state = { loading: false, success: true, message: "all-good", failedModels: undefined }
    render(<LlmProviderSection />)
    const card = cardByLabel("OpenAI")
    expandCard(card)
    expect(within(card).getByText("all-good")).toBeInTheDocument()
  })
})

describe("cursor proxy status badge (audit ①-2 / ③-13)", () => {
    function cursorCard() {
      const card = cardByLabel("CursorCli")
      expandCard(card)
      return card
    }

    it("healthy managed proxy shows endpoint and a stop button", async () => {
      render(<LlmProviderSection />)
      const card = cursorCard()
      await waitFor(() => {
        expect(mocks.getCursorProxyStatus).toHaveBeenCalled()
      })
      expect(mocks.t).toHaveBeenCalledWith(
        "settings.sections.llm.cursorProxy.healthy",
        expect.objectContaining({ endpoint: "127.0.0.1:8765" }),
      )
      expect(within(card).getByText("停止代理")).toBeInTheDocument()
    })

    it("stop button invokes stopCursorProxy and refreshes the status", async () => {
      render(<LlmProviderSection />)
      const card = cursorCard()
      await waitFor(() => {
        expect(within(card).getByText("停止代理")).toBeInTheDocument()
      })
      fireEvent.click(within(card).getByText("停止代理"))
      await waitFor(() => {
        expect(mocks.stopCursorProxy).toHaveBeenCalled()
      })
      // refresh after stop
      expect(mocks.getCursorProxyStatus.mock.calls.length).toBeGreaterThanOrEqual(2)
    })

    it("unhealthy managed proxy shows the error, kept stop button for zombie cleanup", async () => {
      mocks.getCursorProxyStatus.mockResolvedValue({
        healthy: false,
        base_url: "http://127.0.0.1:8765",
        managed: true,
        error: "cursor-api-proxy is not reachable",
      })
      render(<LlmProviderSection />)
      const card = cursorCard()
      await waitFor(() => {
        expect(within(card).getByText("cursor-api-proxy is not reachable")).toBeInTheDocument()
      })
      // managed proxy stays stoppable even when unhealthy (zombie cleanup)
      expect(within(card).getByText("停止代理")).toBeInTheDocument()
    })

    it("external (unmanaged) healthy proxy hides the stop button", async () => {
      mocks.getCursorProxyStatus.mockResolvedValue({
        healthy: true,
        base_url: "http://127.0.0.1:9000",
        managed: false,
        error: null,
      })
      render(<LlmProviderSection />)
      const card = cursorCard()
      await waitFor(() => {
        expect(mocks.getCursorProxyStatus).toHaveBeenCalled()
      })
      expect(within(card).queryByText("停止代理")).not.toBeInTheDocument()
    })
  })

describe("LlmProviderSection a11y", () => {
  it("PresetRow：单一展开按钮 + 固定名称 switch（状态走 aria-checked）", () => {
    mocks.state.providerConfigs = {}
    render(<LlmProviderSection />)
    const card = cardByLabel("OpenAI")
    const sw = within(card).getByRole("switch", { name: "启用 OpenAI" })
    expect(sw).toHaveAttribute("aria-checked", "false")
    const toggle = within(card).getByTitle("展开配置")
    expect(toggle).toHaveAttribute("aria-expanded", "false")
    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute("aria-expanded", "true")
    expect(document.getElementById(toggle.getAttribute("aria-controls")!)).toBeInTheDocument()
    // 字段 label 通过 htmlFor 关联
    expect(within(card).getByLabelText("API 密钥")).toHaveAttribute("type", "password")
  })
})

describe("HttpTimeoutControls 超时三档", () => {
  const connectLabel = () => lookupZhOrPending("settings.sections.llm.httpConnectTimeout")
  const headerLabel = () => lookupZhOrPending("settings.sections.llm.httpHeaderTimeout")
  const idleLabel = () => lookupZhOrPending("settings.sections.llm.httpStreamIdleMs")

  it("PresetRow 超时输入经 HttpTimeoutControls 写回 override（patch 透传）", () => {
    render(<LlmProviderSection />)
    const card = cardByLabel("OpenAI")
    expandCard(card)
    // OpenAI 是 HTTP provider：三档超时输入渲染，且初始为空（沿用默认）
    const input = within(card).getByLabelText(connectLabel()) as HTMLInputElement
    expect(input.value).toBe("")
    fireEvent.change(input, { target: { value: "15" } })
    expect(mocks.state.providerConfigs["openai-main"].httpConnectTimeoutMs).toBe(15000)
  })

  it("HttpTimeoutControls (exported)：三档读写 + 空=undefined + 已有值回显 + 超限钳制", () => {
    const onChange = vi.fn()
    const { rerender } = render(
      <HttpTimeoutControls
        value={{ httpConnectTimeoutMs: 10000, httpHeaderTimeoutMs: undefined, httpStreamIdleMs: 90000 }}
        onChange={onChange}
      />,
    )
    // 已有值回显为秒；空档回退空串
    expect((screen.getByLabelText(connectLabel()) as HTMLInputElement).value).toBe("10")
    expect((screen.getByLabelText(idleLabel()) as HTMLInputElement).value).toBe("90")
    expect((screen.getByLabelText(headerLabel()) as HTMLInputElement).value).toBe("")
    // header 写入 30s → 30000ms
    fireEvent.change(screen.getByLabelText(headerLabel()), { target: { value: "30" } })
    expect(onChange).toHaveBeenLastCalledWith({ httpHeaderTimeoutMs: 30000 })
    // idle 清空 → undefined（沿用默认）
    fireEvent.change(screen.getByLabelText(idleLabel()), { target: { value: "" } })
    expect(onChange).toHaveBeenLastCalledWith({ httpStreamIdleMs: undefined })
    // 非法输入 → undefined
    fireEvent.change(screen.getByLabelText(connectLabel()), { target: { value: "abc" } })
    expect(onChange).toHaveBeenLastCalledWith({ httpConnectTimeoutMs: undefined })
    // 超上限钳制：connect 1000s → 300s = 300000ms
    fireEvent.change(screen.getByLabelText(connectLabel()), { target: { value: "1000" } })
    expect(onChange).toHaveBeenLastCalledWith({ httpConnectTimeoutMs: 300000 })
    // 全空回显
    rerender(<HttpTimeoutControls value={{}} onChange={onChange} />)
    expect((screen.getByLabelText(connectLabel()) as HTMLInputElement).value).toBe("")
  })
})

describe("LlmProviderSection — ClaudeCliFailoverCard (W10)", () => {
  it("默认关闭并显示未开启状态；点击后调用 setLlmConfig({ claudeCliFailoverEnabled: true }) 并落盘", async () => {
    render(<LlmProviderSection />)
    const card = screen.getByTestId("claude-cli-failover-card")
    const sw = within(card).getByRole("switch")
    expect(sw).toHaveAttribute("aria-checked", "false")
    expect(card.textContent).toContain("已关闭")

    fireEvent.click(sw)
    await waitFor(() =>
      expect(mocks.state.setLlmConfig).toHaveBeenCalledWith(
        expect.objectContaining({ claudeCliFailoverEnabled: true }),
      ),
    )
    await waitFor(() =>
      expect(mocks.store.set).toHaveBeenCalledWith(
        "llmConfig",
        expect.objectContaining({ claudeCliFailoverEnabled: true }),
      ),
    )
  })

  it("已开启时显示已开启文案，再次点击关闭 claudeCliFailoverEnabled", () => {
    mocks.state.llmConfig = { ...mocks.state.llmConfig, claudeCliFailoverEnabled: true }
    render(<LlmProviderSection />)
    const card = screen.getByTestId("claude-cli-failover-card")
    const sw = within(card).getByRole("switch")
    expect(sw).toHaveAttribute("aria-checked", "true")
    expect(card.textContent).toContain("已开启")

    fireEvent.click(sw)
    expect(mocks.state.setLlmConfig).toHaveBeenCalledWith(
      expect.objectContaining({ claudeCliFailoverEnabled: false }),
    )
  })
})

describe("LlmProviderSection Antigravity 合规迁移引导", () => {
  it("检测到旧版 antigravity-cli 配置时展示迁移横幅并彻底清除旧模型引用", async () => {
    mocks.state.activePresetId = "antigravity-cli"
    mocks.state.providerConfigs = {
      "antigravity-cli": { enabled: true, savedModels: [{ id: "m1", model: "gemini-3-pro" }] },
    }
    mocks.state.llmConfig = {
      ...mocks.state.llmConfig,
      provider: "antigravity-cli",
    }
    mocks.state.aiChatModel = "antigravity-cli/gemini-3-pro"
    mocks.state.defaultLlmModel = "antigravity-cli/claude-sonnet-4-6"
    mocks.state.setActiveView.mockReset()
    mocks.state.setActiveSettingsCategory.mockReset()
    mocks.state.setLlmConfig.mockReset()

    render(<LlmProviderSection />)
    const banner = screen.getByTestId("antigravity-legacy-migration-banner")
    expect(banner).toBeInTheDocument()

    fireEvent.click(screen.getByTestId("antigravity-migration-open-acp"))
    expect(mocks.state.setActiveView).toHaveBeenCalledWith("antigravityAcp")

    fireEvent.click(screen.getByTestId("antigravity-migration-open-mcp"))
    expect(mocks.state.setActiveSettingsCategory).toHaveBeenCalledWith("external-control")

    fireEvent.click(screen.getByTestId("antigravity-migration-clear"))
    await waitFor(() => {
      expect(mocks.state.activePresetId).toBeNull()
      expect(mocks.state.providerConfigs["antigravity-cli"]).toBeUndefined()
      expect(mocks.state.aiChatModel).toBe("")
      expect(mocks.state.defaultLlmModel).toBe("")
      expect(mocks.state.setLlmConfig).toHaveBeenCalledWith(
        expect.objectContaining({ provider: "openai", apiKey: "", model: "" }),
      )
      expect(mocks.store.data.aiChatModel).toBe("")
      expect(mocks.store.data.defaultLlmModel).toBe("")
    })
  })

  it("存在其他合法活跃预设时，清除旧版 antigravity-cli 不得把已保存的合法凭据覆盖为空", async () => {
    mocks.state.activePresetId = "openai-main"
    mocks.state.providerConfigs = {
      "openai-main": { enabled: true, apiKey: "sk-real-key", model: "gpt-4o" },
      "antigravity-cli": { enabled: true },
    }
    mocks.state.llmConfig = {
      ...mocks.state.llmConfig,
      provider: "antigravity-cli",
    }
    mocks.resolveConfig.mockReturnValue({
      provider: "openai",
      apiKey: "sk-real-key",
      model: "gpt-4o",
      ollamaUrl: "http://localhost:11434",
      customEndpoint: "",
      maxContextSize: 128000,
      reasoning: { mode: "auto" },
      localCliIsolation: false,
    })

    render(<LlmProviderSection />)
    expect(screen.getByTestId("antigravity-legacy-migration-banner")).toBeInTheDocument()

    fireEvent.click(screen.getByTestId("antigravity-migration-clear"))
    await waitFor(() => {
      expect(mocks.state.activePresetId).toBe("openai-main")
      expect(mocks.state.providerConfigs["antigravity-cli"]).toBeUndefined()
      expect(mocks.state.setLlmConfig).toHaveBeenCalledWith(
        expect.objectContaining({ provider: "openai", apiKey: "sk-real-key", model: "gpt-4o" }),
      )
      expect(mocks.store.data.llmConfig).toEqual(
        expect.objectContaining({
          provider: "openai",
          apiKey: expect.stringMatching(/^enc::v2::/),
          model: "gpt-4o",
        }),
      )
    })
  })

  it("无旧版 antigravity-cli 配置时展示合规官方订阅引导卡，支持跳转 ACP 与官方 MCP", () => {
    mocks.state.setActiveView.mockReset()
    mocks.state.setActiveSettingsCategory.mockReset()

    render(<LlmProviderSection />)
    expect(screen.queryByTestId("antigravity-legacy-migration-banner")).toBeNull()
    expect(screen.getByTestId("antigravity-subscription-info-card")).toBeInTheDocument()

    fireEvent.click(screen.getByTestId("antigravity-guide-open-acp"))
    expect(mocks.state.setActiveView).toHaveBeenCalledWith("antigravityAcp")

    fireEvent.click(screen.getByTestId("antigravity-guide-open-mcp"))
    expect(mocks.state.setActiveSettingsCategory).toHaveBeenCalledWith("external-control")
  })

  it("project 为 null 时禁用官方引导卡与迁移横幅的跳转按钮并给出清晰提示（清除旧配置仍可用）", () => {
    mocks.state.project = null
    mocks.state.setActiveView.mockReset()
    mocks.state.setActiveSettingsCategory.mockReset()

    const { rerender } = render(<LlmProviderSection />)
    expect(screen.getByTestId("antigravity-guide-open-acp")).toBeDisabled()
    expect(screen.getByTestId("antigravity-guide-open-mcp")).toBeDisabled()
    expect(screen.getByTestId("antigravity-guide-requires-project-hint")).toBeInTheDocument()

    // 切换到存在旧版配置的状态：迁移横幅跳转按钮同样禁用，但清除按钮保持可用
    mocks.state.activePresetId = "antigravity-cli"
    rerender(<LlmProviderSection />)
    expect(screen.getByTestId("antigravity-migration-open-acp")).toBeDisabled()
    expect(screen.getByTestId("antigravity-migration-open-mcp")).toBeDisabled()
    expect(screen.getByTestId("antigravity-migration-clear")).not.toBeDisabled()
    expect(screen.getByTestId("antigravity-migration-requires-project-hint")).toBeInTheDocument()
  })

  it("project 为 null 时展示全局配置作用域说明横幅，且允许直接配置并持久化全局模型", async () => {
    mocks.state.project = null
    mocks.state.activePresetId = null
    render(<LlmProviderSection />)

    const banner = screen.getByTestId("llm-global-config-banner")
    expect(banner).toBeTruthy()
    expect(banner.getAttribute("role")).toBe("status")
    expect(banner.textContent).toMatch(/全局模型服务|noProjectGlobalTitle/)

    // 在无项目状态下仍可直接启用预设并持久化到全局 store 而不崩溃
    const card = cardByLabel("OpenAI")
    fireEvent.click(within(card).getByTitle("启用此模型"))
    expect(mocks.state.providerConfigs["openai-main"]?.enabled).toBe(true)
    await waitFor(() => {
      expect(mocks.store.set).toHaveBeenCalledWith("providerConfigs", expect.anything())
    })
  })

  it("通过 selectLlmSlice 只读切片订阅 llmConfig 并透传至 resolveConfig（不修改原切片）", async () => {
    const initialSlice = { ...mocks.state.llmConfig }
    mocks.state.llmConfig = initialSlice
    mocks.state.activePresetId = "openai-main"

    render(<LlmProviderSection />)
    expect(mocks.useWikiStore).toHaveBeenCalledWith(selectLlmSlice)

    const card = cardByLabel("OpenAI")
    expandCard(card)
    fireEvent.change(within(card).getByPlaceholderText("输入 API Key"), { target: { value: "sk-slice" } })

    expect(mocks.resolveConfig).toHaveBeenCalledWith(
      expect.objectContaining({ id: "openai-main" }),
      expect.objectContaining({ apiKey: "sk-slice" }),
      initialSlice,
    )
    expect(mocks.state.llmConfig).toBe(initialSlice)
    expect(initialSlice.apiKey).toBe("")
    await waitFor(() => {
      expect(mocks.store.set).toHaveBeenCalledWith("llmConfig", expect.anything())
    })
  })

  it("清理旧版 antigravity-cli 时经 selectLlmSlice 读取只读切片并通过 setLlmConfig 写入新对象", async () => {
    const legacySlice = { ...mocks.state.llmConfig, provider: "antigravity-cli", apiKey: "old-k", model: "old-m" }
    mocks.state.llmConfig = legacySlice
    mocks.state.activePresetId = null

    render(<LlmProviderSection />)
    expect(mocks.useWikiStore).toHaveBeenCalledWith(selectLlmSlice)
    expect(screen.getByTestId("antigravity-legacy-migration-banner")).toBeInTheDocument()

    fireEvent.click(screen.getByTestId("antigravity-migration-clear"))
    await waitFor(() => {
      expect(mocks.state.setLlmConfig).toHaveBeenCalledWith(
        expect.objectContaining({ provider: "openai", apiKey: "", model: "" }),
      )
    })
    expect(legacySlice.provider).toBe("antigravity-cli")
    expect(legacySlice.apiKey).toBe("old-k")
  })

  it("停用当前激活预设：存在可用备选预设时回退至备选并刷新 llmConfig，无备选时回退为 null", async () => {
    mocks.LLM_PRESETS.push({ id: "custom", label: "HiddenCustom", provider: "custom" })
    mocks.state.activePresetId = "openai-main"
    mocks.state.providerConfigs = {
      "openai-main": { enabled: true, apiKey: "sk-1", model: "gpt-4o" },
      "my-custom": { enabled: true, apiKey: "sk-2", model: "dm", baseUrl: "https://api.example.com/v1" },
    }
    mocks.resolveConfig.mockImplementation((preset?: LlmPreset) => ({
      provider: preset?.provider === "custom" ? "custom" : "openai",
      apiKey: preset?.id === "my-custom" ? "sk-2" : "sk-1",
      model: preset?.id === "my-custom" ? "dm" : "gpt-4o",
      ollamaUrl: "http://localhost:11434",
      customEndpoint: preset?.id === "my-custom" ? "https://api.example.com/v1" : "",
      maxContextSize: 204800,
      reasoning: { mode: "auto" },
      localCliIsolation: false,
    }))

    const { rerender } = render(<LlmProviderSection />)
    fireEvent.click(within(cardByLabel("OpenAI")).getByTitle("停用此模型"))
    expect(mocks.state.activePresetId).toBe("my-custom")
    expect(mocks.state.setLlmConfig).toHaveBeenCalled()

    // 停用最后一个已启用且激活的预设 → 无备选，activePresetId 归 null
    rerender(<LlmProviderSection />)
    fireEvent.click(within(cardByLabel("MyCustom")).getByTitle("停用此模型"))
    expect(mocks.state.activePresetId).toBeNull()
  })

  it("清理旧版 antigravity-cli 持久化失败时触发 toast.error", async () => {
    mocks.state.llmConfig = { ...mocks.state.llmConfig, provider: "antigravity-cli" }
    mocks.store.set.mockRejectedValueOnce(new Error("legacy-clear-boom"))
    render(<LlmProviderSection />)
    fireEvent.click(screen.getByTestId("antigravity-migration-clear"))
    await waitFor(() => {
      expect(mocks.toastError).toHaveBeenCalled()
    })
  })

  it("VaultStatusBanner onRetryMigrate 覆盖全成功与部分失败（failedCount > 0）两条分支", async () => {
    mocks.vaultDegradationState = {
      degraded: true,
      reason: "keyring locked",
      failedKeyCount: 1,
      lastDegradedAt: "2026-12-23T00:00:00.000Z",
    }
    mocks.isOsVaultAvailable.mockResolvedValue(true)

    render(<LlmProviderSection />)
    const retryBtn = screen.getByTestId("vault-degradation-retry-btn")

    // 1) failedCount > 0 → 抛错并提示 toast.error
    mocks.migrateAllSecretsToVault.mockResolvedValueOnce({
      vaultAvailable: true,
      migratedCount: 0,
      failedCount: 2,
    })
    fireEvent.click(retryBtn)
    await waitFor(() => {
      expect(mocks.migrateAllSecretsToVault).toHaveBeenCalledTimes(1)
      expect(mocks.toastError).toHaveBeenCalled()
    })

    // 2) failedCount === 0 → 迁移成功
    mocks.toastError.mockClear()
    mocks.migrateAllSecretsToVault.mockResolvedValueOnce({
      vaultAvailable: true,
      migratedCount: 1,
      failedCount: 0,
    })
    fireEvent.click(retryBtn)
    await waitFor(() => {
      expect(mocks.migrateAllSecretsToVault).toHaveBeenCalledTimes(2)
    })
    expect(mocks.toastError).not.toHaveBeenCalled()
  })

  it("#195.6: debounced persist reads fresh store state rather than stale render closure", async () => {
    mocks.state.activePresetId = "openai-main"
    mocks.state.providerConfigs = {
      "openai-main": { enabled: true, apiKey: "sk-initial", model: "gpt-4o" },
    }
    mocks.state.llmConfig = {
      ...mocks.state.llmConfig,
      provider: "openai",
      apiKey: "sk-initial",
      model: "gpt-4o",
      claudeCliFailoverEnabled: false,
    }

    vi.useFakeTimers()
    try {
      render(<LlmProviderSection />)
      const card = cardByLabel("OpenAI")
      expandCard(card)
      fireEvent.change(within(card).getByPlaceholderText("输入 API Key"), { target: { value: "sk-typed" } })

      // 在 150ms 防抖触发前，外部状态发生更新（不触发重渲染）
      const fresherSlice = {
        ...mocks.state.llmConfig,
        claudeCliFailoverEnabled: true,
      }
      mocks.state.llmConfig = fresherSlice
      mocks.state.providerConfigs = {
        ...mocks.state.providerConfigs,
        "openai-main": { enabled: true, apiKey: "sk-fresher", model: "gpt-4o-fresher" },
      }
      mocks.resolveConfig.mockClear()

      vi.advanceTimersByTime(200)
    } finally {
      vi.useRealTimers()
    }

    await waitFor(() => {
      expect(mocks.store.set).toHaveBeenCalledWith("llmConfig", expect.anything())
    })
    const savedProviderCalls = mocks.store.set.mock.calls.filter(([k]) => k === "providerConfigs")
    const lastSavedProviders = savedProviderCalls[savedProviderCalls.length - 1]?.[1] as Record<
      string,
      { model?: string }
    >
    expect(lastSavedProviders?.["openai-main"]?.model).toBe("gpt-4o-fresher")
    expect(mocks.resolveConfig).toHaveBeenCalledWith(
      expect.objectContaining({ id: "openai-main" }),
      expect.objectContaining({ apiKey: "sk-fresher", model: "gpt-4o-fresher" }),
      expect.objectContaining({ claudeCliFailoverEnabled: true }),
    )
  })

  it("#195.6: dismissLegacyAntigravityConfig cancels pending debounced persist so legacy config cannot be resurrected", async () => {
    mocks.state.activePresetId = "openai-main"
    mocks.state.providerConfigs = {
      "openai-main": { enabled: true, apiKey: "sk-1", model: "gpt-4o" },
      "antigravity-cli": { enabled: true, savedModels: ["legacy-model"] },
    }

    vi.useFakeTimers()
    try {
      render(<LlmProviderSection />)
      const card = cardByLabel("OpenAI")
      expandCard(card)
      // 1) 触发输入变更，入队一个 150ms 防抖持久化（此时 store 尚未清理 antigravity-cli）
      fireEvent.change(within(card).getByPlaceholderText("输入 API Key"), { target: { value: "sk-2" } })
      // 2) 在防抖触发前点击清理旧版 antigravity-cli
      fireEvent.click(screen.getByTestId("antigravity-migration-clear"))
      // 3) 推进计时器越过 150ms 防抖窗口，确认被取消的防抖不会复活旧配置
      vi.advanceTimersByTime(300)
    } finally {
      vi.useRealTimers()
    }

    await waitFor(() => {
      expect(mocks.store.set).toHaveBeenCalledWith("providerConfigs", expect.anything())
    })
    const providerWrites = mocks.store.set.mock.calls.filter(([k]) => k === "providerConfigs")
    expect(providerWrites).toHaveLength(1)
    const persisted = providerWrites[0]?.[1] as Record<string, unknown>
    expect(persisted).not.toHaveProperty("antigravity-cli")
    expect(mocks.state.providerConfigs).not.toHaveProperty("antigravity-cli")
  })
})
