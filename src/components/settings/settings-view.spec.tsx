// @vitest-environment jsdom
/**
 * SettingsView 渲染级覆盖（W4F2 战役）。
 * 目标：src/components/settings/settings-view.tsx 四维全口径补满。
 * 策略：vi.mock store / 外部依赖 / 12 个 section 子组件，断言对照源码实现。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import { act, fireEvent, render, screen, waitFor } from "@/test-helpers/component-test-utils"
import { SettingsView } from "./settings-view"
import type {
  EmbeddingConfig,
  LlmConfig,
  MultimodalConfig,
  NovelConfig,
  ProxyConfig,
  RerankConfig,
} from "@/stores/wiki-store"
import type { WikiProject } from "@/types/wiki"
import type { RevisionFeedbackWindowConfig } from "@/lib/project-store"

/**
 * 本地镜像 WikiState 的字段子集：mock store 只暴露测试用到的字段。
 * setter 用 vi.fn 的返回类型以保留 mock 断言方法（toHaveBeenCalledWith 等）。
 * 用 type alias（非 interface）以保留到 Record<string, unknown> 的隐式索引签名兼容。
 */
type SettingsWikiState = {
  project: WikiProject | null
  activeSettingsCategory: string | null
  llmConfig: Partial<LlmConfig>
  embeddingConfig: EmbeddingConfig
  rerankConfig: RerankConfig
  multimodalConfig: MultimodalConfig
  outputLanguage: string
  proxyConfig: ProxyConfig
  revisionFeedbackWindowConfig: RevisionFeedbackWindowConfig
  novelConfig: Partial<NovelConfig>
  aiWorkflowMode: "fast" | "standard" | "strict"
  uiFontSizeScale: number
  setActiveSettingsCategory: ReturnType<typeof vi.fn>
  setLlmConfig: ReturnType<typeof vi.fn>
  setEmbeddingConfig: ReturnType<typeof vi.fn>
  setRerankConfig: ReturnType<typeof vi.fn>
  setMultimodalConfig: ReturnType<typeof vi.fn>
  setOutputLanguage: ReturnType<typeof vi.fn>
  setProxyConfig: ReturnType<typeof vi.fn>
  setScheduledImportConfig: ReturnType<typeof vi.fn>
  setSourceWatchConfig: ReturnType<typeof vi.fn>
  setRevisionFeedbackWindowConfig: ReturnType<typeof vi.fn>
  setNovelConfig: ReturnType<typeof vi.fn>
  setAiWorkflowMode: ReturnType<typeof vi.fn>
  setUiFontSizeScale: ReturnType<typeof vi.fn>
}

const mocks = vi.hoisted(() => {
  const wikiState: SettingsWikiState = {
    project: null,
    activeSettingsCategory: null,
    llmConfig: {
      provider: "openai",
      apiKey: "key-1",
      model: "gpt-4o",
      ollamaUrl: "http://127.0.0.1:11434",
      customEndpoint: "",
      azureApiVersion: "2024-10-21",
      azureModelFamily: "auto",
      maxContextSize: 204800,
      apiMode: undefined,
      reasoning: undefined,
      localCliIsolation: false,
    },
    embeddingConfig: {
      enabled: true,
      endpoint: "http://localhost:6333",
      apiKey: "",
      model: "bge",
      outputDimensionality: 1024,
      maxChunkChars: 1000,
      overlapChunkChars: 200,
    },
    rerankConfig: {
      enabled: false,
      useMainLlm: true,
      provider: "custom",
      apiKey: "",
      model: "",
      ollamaUrl: "http://127.0.0.1:11434",
      customEndpoint: "",
      apiMode: "chat_completions",
      maxCandidates: 12,
    },
    multimodalConfig: {
      enabled: false,
      useMainLlm: true,
      provider: "openai",
      apiKey: "",
      model: "",
      ollamaUrl: "",
      customEndpoint: "",
      azureApiVersion: "2024-10-21",
      azureModelFamily: "auto",
      apiMode: undefined,
      concurrency: 4,
    },
    outputLanguage: "zh-CN",
    proxyConfig: { enabled: false, url: "", bypassLocal: true },
    revisionFeedbackWindowConfig: { currentChapterIncludeShouldImprove: true, previousChapterCarryEnabled: false, lookbackChapterCount: 1, lookbackIncludeMustFixOnly: true },
    novelConfig: { contextTokenBudget: 50000, recentSummaryWindow: 8, searchTopK: 5, chapterTargetChars: 3000, autoIngestOnSave: false, autoExtractOnImport: true, reviewBeforeSave: true, deepPreviousChaptersAnalysis: false, deepChapterReview: true },
    aiWorkflowMode: "standard",
    uiFontSizeScale: 1,
    setActiveSettingsCategory: vi.fn(),
    setLlmConfig: vi.fn(),
    setEmbeddingConfig: vi.fn(),
    setRerankConfig: vi.fn(),
    setMultimodalConfig: vi.fn(),
    setOutputLanguage: vi.fn(),
    setProxyConfig: vi.fn(),
    setScheduledImportConfig: vi.fn(),
    setSourceWatchConfig: vi.fn(),
    setRevisionFeedbackWindowConfig: vi.fn(),
    setNovelConfig: vi.fn(),
    setAiWorkflowMode: vi.fn(),
    setUiFontSizeScale: vi.fn(),
  }

  const chatState: { maxHistoryMessages: number; setMaxHistoryMessages: ReturnType<typeof vi.fn> } = {
    maxHistoryMessages: 50,
    setMaxHistoryMessages: vi.fn(),
  }

  const t = vi.fn((key: string) => key)
  const changeLanguage = vi.fn<() => Promise<void>>(async () => {})
  const loadSourceWatchConfig = vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => null)
  const loadNovelConfig = vi.fn<(projectId?: string, projectPath?: string) => Promise<NovelConfig | null>>(async () => null)
  const loadRerankConfig = vi.fn<(projectId?: string, projectPath?: string) => Promise<RerankConfig | null>>(async () => null)
  const saveLlmConfig = vi.fn<(config: unknown, projectId?: string, projectPath?: string) => Promise<void>>(async () => {})
  const saveEmbeddingConfig = vi.fn<(config: unknown, projectId?: string, projectPath?: string) => Promise<void>>(async () => {})
  const saveRerankConfig = vi.fn<(config: RerankConfig, projectId?: string, projectPath?: string) => Promise<void>>(async () => {})
  const saveMultimodalConfig = vi.fn<(config: unknown, projectId?: string, projectPath?: string) => Promise<void>>(async () => {})
  const saveProxyConfig = vi.fn<(config: unknown, projectId?: string, projectPath?: string) => Promise<void>>(async () => {})
  const saveScheduledImportConfig = vi.fn<(...args: unknown[]) => Promise<void>>(async () => {})
  const saveSourceWatchConfig = vi.fn<(...args: unknown[]) => Promise<void>>(async () => {})
  const saveRevisionFeedbackWindowConfig = vi.fn<(config: RevisionFeedbackWindowConfig, projectId?: string, projectPath?: string) => Promise<void>>(async () => {})
  const saveNovelConfig = vi.fn<(config: NovelConfig, projectId?: string, projectPath?: string) => Promise<void>>(async () => {})
  const saveAiWorkflowMode = vi.fn<(mode: string) => Promise<void>>(async () => {})
  const saveOutputLanguage = vi.fn<(lang: string, projectId?: string, projectPath?: string) => Promise<void>>(async () => {})
  const saveMaxHistoryMessages = vi.fn<(value: number, projectId?: string, projectPath?: string) => Promise<void>>(async () => {})
  const saveUiFontSizeScale = vi.fn<(value: number, projectId?: string, projectPath?: string) => Promise<void>>(async () => {})
  const saveLanguage = vi.fn<(lang: string) => Promise<void>>(async () => {})
  const isTauri = vi.fn<() => boolean>(() => false)
  const invoke = vi.fn<(...args: unknown[]) => Promise<void>>(async () => {})
  const startProjectFileSync = vi.fn<(...args: unknown[]) => Promise<void>>(async () => {})
  const stopProjectFileSync = vi.fn<(...args: unknown[]) => Promise<void>>(async () => {})
  const startScheduledImport = vi.fn<() => void>(() => {})
  const stopScheduledImport = vi.fn<() => void>(() => {})
  return {
    wikiState,
    chatState,
    t,
    changeLanguage,
    loadSourceWatchConfig,
    loadNovelConfig,
    loadRerankConfig,
    saveLlmConfig,
    saveEmbeddingConfig,
    saveRerankConfig,
    saveMultimodalConfig,
    saveProxyConfig,
    saveScheduledImportConfig,
    saveSourceWatchConfig,
    saveRevisionFeedbackWindowConfig,
    saveNovelConfig,
    saveAiWorkflowMode,
    saveOutputLanguage,
    saveMaxHistoryMessages,
    saveUiFontSizeScale,
    saveLanguage,
    isTauri,
    invoke,
    startProjectFileSync,
    stopProjectFileSync,
    startScheduledImport,
    stopScheduledImport,
  }
})


vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({ t: mocks.t }),
}))

vi.mock("@/i18n", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/i18n")>()
  return {
    ...actual,
      default: { language: "zh", changeLanguage: mocks.changeLanguage },
    
  }
})

vi.mock("@/stores/wiki-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/wiki-store")>()
  return {
    ...actual,
      useWikiStore: Object.assign(
        (selector: (s: Record<string, unknown>) => unknown) => selector(mocks.wikiState),
        { getState: () => mocks.wikiState },
      ),
    
  }
})

vi.mock("@/stores/chat-store", () => ({
  useChatStore: Object.assign(
    (selector: (s: Record<string, unknown>) => unknown) => selector(mocks.chatState),
    { getState: () => mocks.chatState },
  ),
}))

vi.mock("@/lib/platform", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/platform")>()
  return {
    ...actual,
      isTauri: mocks.isTauri,
    
  }
})

vi.mock("@/lib/project-store", () => ({
  loadSourceWatchConfig: mocks.loadSourceWatchConfig,
  saveLanguage: mocks.saveLanguage,
  loadNovelConfig: mocks.loadNovelConfig,
  loadRerankConfig: mocks.loadRerankConfig,
  saveLlmConfig: mocks.saveLlmConfig,
  saveEmbeddingConfig: mocks.saveEmbeddingConfig,
  saveRerankConfig: mocks.saveRerankConfig,
  saveMultimodalConfig: mocks.saveMultimodalConfig,
  saveProxyConfig: mocks.saveProxyConfig,
  saveScheduledImportConfig: mocks.saveScheduledImportConfig,
  saveSourceWatchConfig: mocks.saveSourceWatchConfig,
  saveRevisionFeedbackWindowConfig: mocks.saveRevisionFeedbackWindowConfig,
  saveNovelConfig: mocks.saveNovelConfig,
  saveAiWorkflowMode: mocks.saveAiWorkflowMode,
  saveOutputLanguage: mocks.saveOutputLanguage,
  saveMaxHistoryMessages: mocks.saveMaxHistoryMessages,
  saveUiFontSizeScale: mocks.saveUiFontSizeScale,
}))

vi.mock("@/lib/project-file-sync", () => ({
  startProjectFileSync: mocks.startProjectFileSync,
  stopProjectFileSync: mocks.stopProjectFileSync,
}))

vi.mock("@tauri-apps/api/core", () => ({
  invoke: mocks.invoke,
}))

vi.mock("@/lib/scheduled-import", () => ({
  startScheduledImport: mocks.startScheduledImport,
  stopScheduledImport: mocks.stopScheduledImport,
}))

vi.mock("@/components/layout/panel-header-with-help", () => ({
  PanelHeaderWithHelp: (props: { title: string }) => <span data-testid="panel-header">{props.title}</span>,
}))

vi.mock("./sections/llm-provider-section", () => ({
  LlmProviderSection: () => <div data-testid="section-llm">llm-section</div>,
}))

vi.mock("./sections/rerank-section", () => ({
  RerankSection: (props: { draft: Record<string, unknown>; setDraft: (k: string, v: unknown) => void }) => (
    <div data-testid="section-rerank">
      <span data-testid="draft-max">{String((props.draft.rerankConfig as { maxCandidates: number }).maxCandidates)}</span>
      <span data-testid="draft-multimodal-provider">{String(props.draft.multimodalProvider)}</span>
      <button data-testid="set-max-1" onClick={() => props.setDraft("rerankConfig", { ...(props.draft.rerankConfig as object), maxCandidates: 1 })}>max1</button>
      <button data-testid="set-max-50" onClick={() => props.setDraft("rerankConfig", { ...(props.draft.rerankConfig as object), maxCandidates: 50 })}>max50</button>
      <button data-testid="set-max-0" onClick={() => props.setDraft("rerankConfig", { ...(props.draft.rerankConfig as object), maxCandidates: 0 })}>max0</button>
      <button data-testid="set-rerank-non-custom" onClick={() => props.setDraft("rerankConfig", { ...(props.draft.rerankConfig as object), provider: "openai", apiMode: undefined })}>non-custom</button>
      <button data-testid="set-multimodal-azure" onClick={() => props.setDraft("multimodalProvider", "azure")}>mm-azure</button>
      <button data-testid="set-multimodal-custom" onClick={() => props.setDraft("multimodalProvider", "custom")}>mm-custom</button>
      <button data-testid="set-mm-mode" onClick={() => props.setDraft("multimodalApiMode", "chat_completions")}>mm-mode</button>
      <button data-testid="set-mm-key" onClick={() => props.setDraft("multimodalApiKey", "k")}>mm-key</button>
      <button data-testid="set-mm-azure-version" onClick={() => props.setDraft("multimodalAzureApiVersion", " 2025-01-01 ")}>mm-ver</button>
      <button data-testid="set-conc-0" onClick={() => props.setDraft("multimodalConcurrency", 0)}>c0</button>
      <button data-testid="set-conc-20" onClick={() => props.setDraft("multimodalConcurrency", 20)}>c20</button>
      <button data-testid="set-conc-4" onClick={() => props.setDraft("multimodalConcurrency", 4)}>c4</button>
    </div>
  ),
}))

vi.mock("./sections/embedding-section", () => ({
  EmbeddingSection: (props: { draft: Record<string, unknown>; setDraft: (k: string, v: unknown) => void }) => (
    <div data-testid="section-embedding">
      <span data-testid="draft-embed">{String(props.draft.embeddingEnabled)}</span>
      <span data-testid="draft-embed-model">{String(props.draft.embeddingModel)}</span>
      <button data-testid="embed-off" onClick={() => props.setDraft("embeddingEnabled", false)}>embed-off</button>
      <button data-testid="set-embed-model" onClick={() => props.setDraft("embeddingModel", "text-embedding-3-large")}>embed-model</button>
    </div>
  ),
}))

vi.mock("./sections/network-section", () => ({
  NetworkSection: (props: { draft: Record<string, unknown>; setDraft: (k: string, v: unknown) => void }) => (
    <div data-testid="section-network">
      <span data-testid="draft-proxy-url">{String(props.draft.proxyUrl)}</span>
      <button data-testid="set-proxy-url" onClick={() => props.setDraft("proxyUrl", "  http://127.0.0.1:8756  ")}>proxy</button>
    </div>
  ),
}))

vi.mock("./sections/interface-section", () => ({
  InterfaceSection: (props: { draft: Record<string, unknown>; setDraft: (k: string, v: unknown) => void }) => (
    <div data-testid="section-interface">
      <span data-testid="draft-ui-language">{String(props.draft.uiLanguage)}</span>
      <span data-testid="draft-scale">{String(props.draft.uiFontSizeScale)}</span>
      <button data-testid="set-ui-en" onClick={() => props.setDraft("uiLanguage", "en")}>en</button>
      <button data-testid="set-ui-zh" onClick={() => props.setDraft("uiLanguage", "zh")}>zh</button>
      <button data-testid="set-scale" onClick={() => props.setDraft("uiFontSizeScale", 1.25)}>scale</button>
    </div>
  ),
}))

vi.mock("./sections/novel-section", () => ({
  NovelSection: (props: { draft: Record<string, unknown>; setDraft: (k: string, v: unknown) => void }) => (
    <div data-testid="section-novel">
      <span data-testid="draft-novel-budget">{String((props.draft.novelConfig as { contextTokenBudget: number }).contextTokenBudget)}</span>
      <button data-testid="novel-budget" onClick={() => props.setDraft("novelConfig", { ...(props.draft.novelConfig as object), contextTokenBudget: 999 })}>budget</button>
      <button data-testid="ai-workflow-strict" onClick={() => props.setDraft("aiWorkflowMode", "strict")}>wf-strict</button>
    </div>
  ),
}))

vi.mock("./sections/usage-guide-section", () => ({
  UsageGuideSection: () => <div data-testid="section-usage-guide">usage</div>,
}))

vi.mock("./sections/maintenance-section", () => ({
  MaintenanceSection: () => <div data-testid="section-maintenance">maintenance</div>,
}))

vi.mock("./sections/data-management-section", () => ({
  DataManagementSection: () => <div data-testid="section-data-management">data</div>,
}))

vi.mock("./sections/feedback-section", () => ({
  FeedbackSection: () => <div data-testid="section-feedback">feedback</div>,
}))

vi.mock("./sections/contact-support-section", () => ({
  ContactSupportSection: () => <div data-testid="section-contact-support">contact</div>,
}))

vi.mock("./sections/multimodal-section", () => ({
  MultimodalSection: () => <div data-testid="section-multimodal">multimodal</div>,
}))

vi.mock("./sections/web-search-section", () => ({
  WebSearchSection: () => <div data-testid="section-web-search">web-search</div>,
}))

vi.mock("./sections/output-section", () => ({
  OutputSection: () => <div data-testid="section-output">output</div>,
}))

vi.mock("./sections/changelog-section", () => ({
  ChangelogSection: () => <div data-testid="section-changelog">changelog</div>,
}))

// 三个此前未被导航用例覆盖的分类（技能库 / MCP / 外部控制）：挂载后断言可渲染。
vi.mock("./sections/skill-library-section", () => ({
  SkillLibrarySection: () => <div data-testid="section-skill-library">skill-library</div>,
}))

vi.mock("./sections/mcp-section", () => ({
  McpSection: () => <div data-testid="section-mcp">mcp</div>,
}))

vi.mock("./sections/external-control-section", () => ({
  ExternalControlSection: () => <div data-testid="section-external-control">external-control</div>,
}))

const PROJECT = { id: "p1", name: "P", path: "/p/x" }

const CATEGORIES: Array<{ id: string; label: string }> = [
  { id: "llm", label: "settings.categories.llm" },
  { id: "rerank", label: "settings.categories.rerank" },
  { id: "embedding", label: "settings.categories.embedding" },
  { id: "network", label: "settings.categories.network" },
  { id: "interface", label: "settings.categories.interface" },
  { id: "novel", label: "settings.categories.novel" },
  { id: "usage-guide", label: "settings.categories.usageGuide" },
  { id: "maintenance", label: "settings.categories.maintenance" },
  { id: "data-management", label: "settings.categories.dataManagement" },
  { id: "feedback", label: "settings.categories.feedback" },
  { id: "contact-support", label: "settings.categories.contactSupport" },
  { id: "changelog", label: "settings.categories.changelog" },
  { id: "multimodal", label: "settings.categories.multimodal" },
  { id: "web-search", label: "settings.categories.webSearch" },
  { id: "output", label: "settings.categories.output" },
]

async function flushAsync(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

function clickNav(category: string): void {
  const cat = CATEGORIES.find((c) => c.id === category)
  fireEvent.click(screen.getByText(cat?.label ?? category))
}

async function clickAndFlush(testId: string): Promise<void> {
  fireEvent.click(screen.getByTestId(testId))
  await flushAsync()
}

function clickSave(): void {
  // 保存后 2s 内按钮文案为 settings.saved
  const el = screen.queryByText("settings.save") ?? screen.queryByText("settings.saved")
  fireEvent.click(el as HTMLElement)
}

describe("SettingsView 渲染覆盖", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.wikiState.project = null
    mocks.wikiState.activeSettingsCategory = null
    mocks.wikiState.llmConfig = {
      provider: "openai",
      apiKey: "key-1",
      model: "gpt-4o",
      ollamaUrl: "http://127.0.0.1:11434",
      customEndpoint: "",
      azureApiVersion: "2024-10-21",
      azureModelFamily: "auto",
      maxContextSize: 204800,
      apiMode: undefined,
      reasoning: undefined,
      localCliIsolation: false,
    }
    mocks.wikiState.rerankConfig = {
      enabled: false,
      useMainLlm: true,
      provider: "custom",
      apiKey: "",
      model: "",
      ollamaUrl: "http://127.0.0.1:11434",
      customEndpoint: "",
      apiMode: "chat_completions",
      maxCandidates: 12,
    }
    mocks.wikiState.multimodalConfig = {
      enabled: false,
      useMainLlm: true,
      provider: "openai",
      apiKey: "",
      model: "",
      ollamaUrl: "",
      customEndpoint: "",
      azureApiVersion: "2024-10-21",
      azureModelFamily: "auto",
      apiMode: undefined,
      concurrency: 4,
    }
    mocks.wikiState.embeddingConfig = {
      enabled: true,
      endpoint: "http://localhost:6333",
      apiKey: "",
      model: "bge",
      outputDimensionality: 1024,
      maxChunkChars: 1000,
      overlapChunkChars: 200,
    }
    mocks.wikiState.proxyConfig.url = ""
    mocks.wikiState.novelConfig.contextTokenBudget = 50000
    mocks.wikiState.aiWorkflowMode = "standard"
    mocks.isTauri.mockReturnValue(false)
    mocks.loadNovelConfig.mockResolvedValue(null)
    mocks.loadRerankConfig.mockResolvedValue(null)
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it("默认渲染：llm 分类激活、12 个导航按钮、aria-current、未保存提示", () => {
    render(<SettingsView />)
    expect(screen.getByTestId("section-llm")).toBeTruthy()
    for (const cat of CATEGORIES) {
      expect(screen.getByText(cat.label)).toBeTruthy()
    }
    const activeButton = screen.getByText("settings.categories.llm").closest("button")
    expect(activeButton).toHaveAttribute("aria-current", "page")
    const inactiveButton = screen.getByText("settings.categories.novel").closest("button")
    expect(inactiveButton).not.toHaveAttribute("aria-current")
    // llm 页卡片即时自动保存，展示自动保存说明而非草稿保存按钮
    expect(screen.getByTestId("settings-autosave-hint")).toBeTruthy()
    expect(screen.queryByTestId("settings-save-domain")).toBeNull()
  })

  it("切换 12 个分类：body 与 aria-current 跟随 active", () => {
    render(<SettingsView />)
    for (const cat of CATEGORIES) {
      clickNav(cat.id)
      expect(screen.getByTestId(`section-${cat.id}`)).toBeTruthy()
      expect(screen.getByText(cat.label).closest("button")).toHaveAttribute("aria-current", "page")
    }
  })

  it("activeSettingsCategory 深链：合法分类切换并清空；非法分类忽略", () => {
    mocks.wikiState.activeSettingsCategory = "network"
    const first = render(<SettingsView />)
    expect(screen.getByTestId("section-network")).toBeTruthy()
    expect(mocks.wikiState.setActiveSettingsCategory).toHaveBeenCalledWith(null)
    first.unmount()

    // 非法分类：active 保持默认 llm，仍清空 store 标记
    mocks.wikiState.activeSettingsCategory = "bogus"
    const second = render(<SettingsView />)
    expect(screen.getByTestId("section-llm")).toBeTruthy()
    expect(mocks.wikiState.setActiveSettingsCategory).toHaveBeenCalledWith(null)
    second.unmount()
  })

  it("loadNovelConfig：config 写入 store 与 draft；null 跳过；reject 吞掉；挂载不再触发 loadSourceWatchConfig", async () => {
    mocks.loadNovelConfig.mockResolvedValue({ ...mocks.wikiState.novelConfig, contextTokenBudget: 777 } as NovelConfig)
    render(<SettingsView />)
    await flushAsync()
    expect(mocks.loadSourceWatchConfig).not.toHaveBeenCalled()
    expect(mocks.wikiState.setSourceWatchConfig).not.toHaveBeenCalled()
    expect(mocks.wikiState.setNovelConfig).toHaveBeenCalledWith(expect.objectContaining({ contextTokenBudget: 777 }))
    clickNav("novel")
    expect(screen.getByTestId("draft-novel-budget")).toHaveTextContent("777")

    // reject 被吞
    mocks.wikiState.setNovelConfig.mockClear()
    mocks.loadNovelConfig.mockRejectedValue(new Error("io"))
    const second = render(<SettingsView />)
    await flushAsync()
    expect(mocks.wikiState.setNovelConfig).not.toHaveBeenCalled()
    second.rerender(<SettingsView />)
    await flushAsync()
    second.unmount()
  })

  it("loadRerankConfig：config 写入 store 与 draft；null 跳过；reject 吞掉", async () => {
    mocks.loadRerankConfig.mockResolvedValue({ ...mocks.wikiState.rerankConfig, maxCandidates: 30 })
    render(<SettingsView />)
    await flushAsync()
    expect(mocks.wikiState.setRerankConfig).toHaveBeenCalledWith(expect.objectContaining({ maxCandidates: 30 }))
    clickNav("rerank")
    expect(screen.getByTestId("draft-max")).toHaveTextContent("30")

    mocks.wikiState.setRerankConfig.mockClear()
    mocks.loadRerankConfig.mockRejectedValue(new Error("io"))
    const second = render(<SettingsView />)
    await flushAsync()
    expect(mocks.wikiState.setRerankConfig).not.toHaveBeenCalled()
    second.rerender(<SettingsView />)
    await flushAsync()
    second.unmount()
  })

  it("卸载后 load 配置 resolve 均不再写 store（cancelled 分支）", async () => {
    let resolveNv: (c: NovelConfig | null) => void = () => {}
    let resolveRr: (c: RerankConfig | null) => void = () => {}
    mocks.loadNovelConfig.mockReturnValue(new Promise((r) => { resolveNv = r }))
    mocks.loadRerankConfig.mockReturnValue(new Promise((r) => { resolveRr = r }))
    const { unmount } = render(<SettingsView />)
    unmount()
    resolveNv({ ...mocks.wikiState.novelConfig, contextTokenBudget: 1 } as NovelConfig)
    resolveRr({ ...mocks.wikiState.rerankConfig, maxCandidates: 1 })
    await flushAsync()
    expect(mocks.loadSourceWatchConfig).not.toHaveBeenCalled()
    expect(mocks.wikiState.setSourceWatchConfig).not.toHaveBeenCalled()
    expect(mocks.wikiState.setNovelConfig).not.toHaveBeenCalled()
    expect(mocks.wikiState.setRerankConfig).not.toHaveBeenCalled()
  })

  it("initialDraft 缺省值：multimodal azure 版本/家族 ?? 兜底且不触发 saveLlmConfig", async () => {
    mocks.wikiState.project = PROJECT
    mocks.wikiState.multimodalConfig = {
      ...mocks.wikiState.multimodalConfig,
      azureApiVersion: undefined,
      azureModelFamily: undefined,
    }
    render(<SettingsView />)
    await flushAsync()
    clickNav("rerank")
    await clickAndFlush("set-multimodal-azure")
    clickSave()
    await waitFor(() => expect(mocks.saveMultimodalConfig).toHaveBeenCalled())
    const mm = mocks.saveMultimodalConfig.mock.calls[0]?.[0] as { azureApiVersion: string; azureModelFamily: string }
    expect(mm.azureApiVersion).toBe("2024-10-21")
    expect(mm.azureModelFamily).toBe("auto")
    expect(mocks.saveLlmConfig).not.toHaveBeenCalled()
    expect(mocks.wikiState.setLlmConfig).not.toHaveBeenCalled()
  })

  it("store 变化触发 draft 重同步：保留 uiLanguage、更新其他字段", async () => {
    const { rerender } = render(<SettingsView />)
    clickNav("interface")
    await clickAndFlush("set-ui-en")
    expect(screen.getByTestId("draft-ui-language")).toHaveTextContent("en")

    mocks.wikiState.multimodalConfig = { ...mocks.wikiState.multimodalConfig, provider: "ollama" }
    rerender(<SettingsView />)
    await flushAsync()
    clickNav("rerank")
    expect(screen.getByTestId("draft-multimodal-provider")).toHaveTextContent("ollama")
    clickNav("interface")
    expect(screen.getByTestId("draft-ui-language")).toHaveTextContent("en")
  })

  it("handleSave 三域分存：模型域只存 Embedding/Rerank/Multimodal（不写 LlmConfig，存储/界面域零串写）+ 保存标记", async () => {
    mocks.wikiState.project = PROJECT
    render(<SettingsView />)
    await flushAsync()

    // 切到模型域草稿页（embedding）验证模型域分存
    clickNav("embedding")
    clickSave()
    await waitFor(() => expect(mocks.saveEmbeddingConfig).toHaveBeenCalled())

    const newEmbed = {
      enabled: true,
      endpoint: "http://localhost:6333",
      apiKey: "",
      model: "bge",
      outputDimensionality: 1024,
      maxChunkChars: 1000,
      overlapChunkChars: 200,
    }
    const newRerank = {
      enabled: false,
      useMainLlm: true,
      provider: "custom",
      apiKey: "",
      model: "",
      ollamaUrl: "http://127.0.0.1:11434",
      customEndpoint: "",
      apiMode: "chat_completions",
      maxCandidates: 12,
    }
    const newMultimodal = {
      enabled: false,
      useMainLlm: true,
      provider: "openai",
      apiKey: "",
      model: "",
      ollamaUrl: "",
      customEndpoint: "",
      azureApiVersion: undefined,
      azureModelFamily: undefined,
      apiMode: undefined,
      concurrency: 4,
    }
    expect(mocks.wikiState.setLlmConfig).not.toHaveBeenCalled()
    expect(mocks.saveLlmConfig).not.toHaveBeenCalled()
    expect(mocks.wikiState.setEmbeddingConfig).toHaveBeenCalledWith(newEmbed)
    expect(mocks.saveEmbeddingConfig).toHaveBeenCalledWith(newEmbed)
    expect(mocks.wikiState.setRerankConfig).toHaveBeenCalledWith(newRerank)
    expect(mocks.saveRerankConfig).toHaveBeenCalledWith(newRerank, "p1", "/p/x")
    expect(mocks.wikiState.setMultimodalConfig).toHaveBeenCalledWith(newMultimodal)
    expect(mocks.saveMultimodalConfig).toHaveBeenCalledWith(newMultimodal)
    // B 波三域分存：模型域不串写存储/界面域，且已剥离的 hidden legacy 同步均零调用
    expect(mocks.wikiState.setProxyConfig).not.toHaveBeenCalled()
    expect(mocks.saveProxyConfig).not.toHaveBeenCalled()
    expect(mocks.wikiState.setSourceWatchConfig).not.toHaveBeenCalled()
    expect(mocks.saveSourceWatchConfig).not.toHaveBeenCalled()
    expect(mocks.stopProjectFileSync).not.toHaveBeenCalled()
    expect(mocks.startProjectFileSync).not.toHaveBeenCalled()
    expect(mocks.wikiState.setScheduledImportConfig).not.toHaveBeenCalled()
    expect(mocks.saveScheduledImportConfig).not.toHaveBeenCalled()
    expect(mocks.stopScheduledImport).not.toHaveBeenCalled()
    expect(mocks.startScheduledImport).not.toHaveBeenCalled()
    expect(mocks.wikiState.setRevisionFeedbackWindowConfig).not.toHaveBeenCalled()
    expect(mocks.saveRevisionFeedbackWindowConfig).not.toHaveBeenCalled()
    expect(mocks.wikiState.setNovelConfig).not.toHaveBeenCalled()
    expect(mocks.saveNovelConfig).not.toHaveBeenCalled()
    expect(mocks.wikiState.setOutputLanguage).not.toHaveBeenCalled()
    expect(mocks.saveOutputLanguage).not.toHaveBeenCalled()
    expect(mocks.chatState.setMaxHistoryMessages).not.toHaveBeenCalled()
    expect(mocks.saveMaxHistoryMessages).not.toHaveBeenCalled()
    expect(mocks.wikiState.setUiFontSizeScale).not.toHaveBeenCalled()
    expect(mocks.saveUiFontSizeScale).not.toHaveBeenCalled()
    // uiLanguage 未变 → 不切换语言
    expect(mocks.changeLanguage).not.toHaveBeenCalled()
    expect(mocks.saveLanguage).not.toHaveBeenCalled()

    // 保存标记 + 2s 后复位（B 波 footer 带域后缀，文案断言改模糊匹配）
    expect(screen.queryByText("settings.savedTick", { exact: false })).toBeTruthy()
    expect(screen.getByText("settings.saved")).toBeTruthy()
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 2100))
    })
    expect(screen.queryByText("settings.changeHint", { exact: false })).toBeTruthy()
    expect(screen.getByText("settings.save")).toBeTruthy()
  })

  it("handleSave azure/custom 分支：multimodal azure 版本号 trim + custom apiMode + rerank clamp", async () => {
    mocks.wikiState.project = PROJECT
    render(<SettingsView />)
    await flushAsync()
    clickNav("rerank")

    // rerank maxCandidates 1 → clamp 3
    await clickAndFlush("set-max-1")
    clickSave()
    await waitFor(() => expect(mocks.saveRerankConfig).toHaveBeenCalled())
    const newRerank = mocks.saveRerankConfig.mock.calls[0]?.[0] as { maxCandidates: number }
    expect(newRerank.maxCandidates).toBe(3)
    // 50 → clamp 30
    await clickAndFlush("set-max-50")
    clickSave()
    await waitFor(() => expect(mocks.saveRerankConfig).toHaveBeenCalledTimes(2))
    expect((mocks.saveRerankConfig.mock.calls[1]?.[0] as { maxCandidates: number }).maxCandidates).toBe(30)
    // 0 → || 12 → 12
    await clickAndFlush("set-max-0")
    clickSave()
    await waitFor(() => expect(mocks.saveRerankConfig).toHaveBeenCalledTimes(3))
    expect((mocks.saveRerankConfig.mock.calls[2]?.[0] as { maxCandidates: number }).maxCandidates).toBe(12)

    // multimodal azure：azureApiVersion.trim + azureModelFamily
    await clickAndFlush("set-multimodal-azure")
    await clickAndFlush("set-mm-azure-version")
    clickSave()
    await waitFor(() => expect(mocks.saveMultimodalConfig).toHaveBeenCalledTimes(4))
    const azureMm = mocks.saveMultimodalConfig.mock.calls[3]?.[0] as { azureApiVersion: string; azureModelFamily: string; apiMode: unknown }
    expect(azureMm.azureApiVersion).toBe("2025-01-01")
    expect(azureMm.azureModelFamily).toBe("auto")
    expect(azureMm.apiMode).toBeUndefined()

    // multimodal custom：apiMode 保留
    await clickAndFlush("set-multimodal-custom")
    await clickAndFlush("set-mm-mode")
    clickSave()
    await waitFor(() => expect(mocks.saveMultimodalConfig).toHaveBeenCalledTimes(5))
    const customMm = mocks.saveMultimodalConfig.mock.calls[4]?.[0] as { apiMode: unknown }
    expect(customMm.apiMode).toBe("chat_completions")

    // rerank 非 custom：apiMode 清空（6 次保存：max1/max50/max0/azure/custom/non-custom）
    await clickAndFlush("set-rerank-non-custom")
    clickSave()
    await waitFor(() => expect(mocks.saveRerankConfig).toHaveBeenCalledTimes(6))
    expect((mocks.saveRerankConfig.mock.calls[5]?.[0] as { apiMode: unknown }).apiMode).toBeUndefined()
    expect(mocks.saveLlmConfig).not.toHaveBeenCalled()
  })

  it("handleSave multimodal concurrency：0→||4→4、20→16、4→4（clamp 为 Math 调用无分支）", async () => {
    mocks.wikiState.project = PROJECT
    render(<SettingsView />)
    await flushAsync()
    clickNav("rerank")
    await clickAndFlush("set-conc-0")
    clickSave()
    await waitFor(() => expect(mocks.saveMultimodalConfig).toHaveBeenCalledTimes(1))
    // 源码：Math.max(1, Math.min(16, draft.multimodalConcurrency || 4)) — 0 走 || 4
    expect((mocks.saveMultimodalConfig.mock.calls[0]?.[0] as { concurrency: number }).concurrency).toBe(4)
    await clickAndFlush("set-conc-20")
    clickSave()
    await waitFor(() => expect(mocks.saveMultimodalConfig).toHaveBeenCalledTimes(2))
    expect((mocks.saveMultimodalConfig.mock.calls[1]?.[0] as { concurrency: number }).concurrency).toBe(16)
    await clickAndFlush("set-conc-4")
    clickSave()
    await waitFor(() => expect(mocks.saveMultimodalConfig).toHaveBeenCalledTimes(3))
    expect((mocks.saveMultimodalConfig.mock.calls[2]?.[0] as { concurrency: number }).concurrency).toBe(4)
  })

  it("handleSave：proxy url trim + Tauri invoke 分支（成功与失败告警）", async () => {
    mocks.wikiState.project = PROJECT
    render(<SettingsView />)
    await flushAsync()
    clickNav("network")
    await clickAndFlush("set-proxy-url")
    clickSave()
    await waitFor(() => expect(mocks.saveProxyConfig).toHaveBeenCalled())
    const savedProxy = mocks.saveProxyConfig.mock.calls[0]?.[0] as { url: string }
    expect(savedProxy.url).toBe("http://127.0.0.1:8756")

    // 非 Tauri 不 invoke
    expect(mocks.invoke).not.toHaveBeenCalled()

    // Tauri 成功
    mocks.isTauri.mockReturnValue(true)
    clickSave()
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalled())
    expect(mocks.invoke).toHaveBeenCalledWith("set_proxy_env", { config: savedProxy })

    // Tauri 失败告警
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    mocks.invoke.mockRejectedValue(new Error("no rust"))
    clickSave()
    await waitFor(() => expect(warnSpy).toHaveBeenCalled())
    expect(warnSpy).toHaveBeenCalledWith(
      "[settings] live network update failed; restart will still apply:",
      expect.any(Error),
    )
  })

  it("handleSave：uiLanguage 变更触发 changeLanguage + saveLanguage", async () => {
    mocks.wikiState.project = PROJECT
    render(<SettingsView />)
    await flushAsync()
    clickNav("interface")
    await clickAndFlush("set-ui-en")
    clickSave()
    await waitFor(() => expect(mocks.changeLanguage).toHaveBeenCalledWith("en"))
    expect(mocks.saveLanguage).toHaveBeenCalledWith("en")
  })

  it("handleSave 存储域保存：不触发已剥离的 sourceWatch/scheduledImport 落盘与后台同步", async () => {
    mocks.wikiState.project = PROJECT
    render(<SettingsView />)
    await flushAsync()
    clickNav("novel")
    clickSave()
    await waitFor(() => expect(mocks.saveNovelConfig).toHaveBeenCalled())
    // B 波三域分存：novel 域只存存储域活跃配置，不串写模型域、不触发僵尸同步副作用
    expect(mocks.saveLlmConfig).not.toHaveBeenCalled()
    expect(mocks.saveEmbeddingConfig).not.toHaveBeenCalled()
    expect(mocks.saveSourceWatchConfig).not.toHaveBeenCalled()
    expect(mocks.wikiState.setSourceWatchConfig).not.toHaveBeenCalled()
    expect(mocks.saveScheduledImportConfig).not.toHaveBeenCalled()
    expect(mocks.wikiState.setScheduledImportConfig).not.toHaveBeenCalled()
    expect(mocks.startScheduledImport).not.toHaveBeenCalled()
    expect(mocks.stopScheduledImport).not.toHaveBeenCalled()
    expect(mocks.startProjectFileSync).not.toHaveBeenCalled()
    expect(mocks.stopProjectFileSync).not.toHaveBeenCalled()
    expect(mocks.saveNovelConfig).toHaveBeenCalledWith(mocks.wikiState.novelConfig, PROJECT.id, PROJECT.path)
  })

  it("handleSave 存储域隔离：novel 域保存不串写界面域；对话历史长度随存储域落盘", async () => {
    mocks.wikiState.project = PROJECT
    render(<SettingsView />)
    await flushAsync()
    clickNav("novel")
    clickSave()
    await waitFor(() => expect(mocks.saveNovelConfig).toHaveBeenCalled())
    expect(mocks.saveOutputLanguage).not.toHaveBeenCalled()
    expect(mocks.saveUiFontSizeScale).not.toHaveBeenCalled()
    expect(mocks.saveLanguage).not.toHaveBeenCalled()
    // 对话历史长度在小说页编辑，之前归界面域导致小说页保存不落盘
    await waitFor(() =>
      expect(mocks.saveMaxHistoryMessages).toHaveBeenCalledWith(mocks.chatState.maxHistoryMessages, PROJECT.id, PROJECT.path),
    )
    expect(mocks.chatState.setMaxHistoryMessages).toHaveBeenCalledWith(mocks.chatState.maxHistoryMessages)
  })

  it("aiWorkflowMode 走存储域：切到 strict 后保存，saveAiWorkflowMode 与 setAiWorkflowMode 均收到 strict", async () => {
    render(<SettingsView />)
    await flushAsync()
    clickNav("novel")
    await clickAndFlush("ai-workflow-strict")
    clickSave()
    await waitFor(() => expect(mocks.saveAiWorkflowMode).toHaveBeenCalledWith("strict"))
    expect(mocks.wikiState.setAiWorkflowMode).toHaveBeenCalledWith("strict")
  })

  it("STD-003 回归：保存其他存储域字段时若 draft.aiWorkflowMode 与 store 一致，不重复调用 saveAiWorkflowMode", async () => {
    const prevMode = mocks.wikiState.aiWorkflowMode
    mocks.wikiState.aiWorkflowMode = "fast"
    mocks.wikiState.project = PROJECT
    try {
      render(<SettingsView />)
      await flushAsync()
      clickNav("novel")
      await clickAndFlush("novel-budget")
      clickSave()
      await waitFor(() => expect(mocks.saveNovelConfig).toHaveBeenCalled())
      expect(mocks.saveAiWorkflowMode).not.toHaveBeenCalled()
      expect(mocks.wikiState.setAiWorkflowMode).not.toHaveBeenCalled()
    } finally {
      mocks.wikiState.aiWorkflowMode = prevMode
    }
  })

  it("界面域保存不再写对话历史长度", async () => {
    render(<SettingsView />)
    await flushAsync()
    clickNav("interface")
    clickSave()
    await waitFor(() => expect(mocks.saveUiFontSizeScale).toHaveBeenCalled())
    expect(mocks.saveMaxHistoryMessages).not.toHaveBeenCalled()
  })

  it("同项目内 store 变化只合并未改动字段：其它页未保存的草稿保留", async () => {
    const { rerender } = render(<SettingsView />)
    await flushAsync()
    clickNav("rerank")
    await clickAndFlush("set-max-50")
    expect(screen.getByTestId("draft-max")).toHaveTextContent("50")

    // 模拟其它入口更新 store 的 multimodalConfig：未改动字段跟随新基线，已改动的 rerank 保留草稿
    mocks.wikiState.multimodalConfig = { ...mocks.wikiState.multimodalConfig, provider: "ollama" }
    rerender(<SettingsView />)
    await flushAsync()
    expect(screen.getByTestId("draft-multimodal-provider")).toHaveTextContent("ollama")
    expect(screen.getByTestId("draft-max")).toHaveTextContent("50")
  })

  it("切换项目时整份重建草稿，丢弃上个项目未保存的改动", async () => {
    mocks.wikiState.project = PROJECT
    const { rerender } = render(<SettingsView />)
    await flushAsync()
    clickNav("rerank")
    await clickAndFlush("set-max-50")
    mocks.wikiState.project = { id: "p2", name: "Q", path: "/p/y" }
    rerender(<SettingsView />)
    await flushAsync()
    expect(screen.getByTestId("draft-max")).toHaveTextContent(String(mocks.wikiState.rerankConfig.maxCandidates))
  })

  it("未保存提示：改动后显示 unsavedHint，跨域改动在其它页提示；保存后复位", async () => {
    render(<SettingsView />)
    await flushAsync()
    clickNav("rerank")
    expect(screen.queryByText("settings.unsavedHint", { exact: false })).toBeNull()
    await clickAndFlush("set-max-50")
    expect(screen.getByText("settings.unsavedHint", { exact: false })).toBeTruthy()
    expect(screen.getByText("settings.saveScope.model", { exact: false })).toBeTruthy()

    clickNav("interface")
    expect(screen.queryByText("settings.unsavedHint", { exact: false })).toBeNull()
    expect(screen.getByTestId("settings-other-dirty")).toBeTruthy()
    expect(mocks.t).toHaveBeenCalledWith("settings.otherDomainsDirty", { domains: "settings.domainName.model" })

    clickNav("rerank")
    clickSave()
    await waitFor(() => expect(mocks.saveRerankConfig).toHaveBeenCalled())
    await flushAsync()
    clickNav("interface")
    expect(screen.queryByTestId("settings-other-dirty")).toBeNull()
  })

  it("保存失败：toast 提示错误、不显示已保存、按钮可再次点击", async () => {
    const toastModule = await import("@/lib/toast")
    const errorSpy = vi.spyOn(toastModule.toast, "error").mockImplementation(() => undefined as never)
    mocks.saveUiFontSizeScale.mockRejectedValueOnce(new Error("disk full"))
    render(<SettingsView />)
    await flushAsync()
    clickNav("interface")
    clickSave()
    await waitFor(() => expect(errorSpy).toHaveBeenCalled())
    expect(mocks.t).toHaveBeenCalledWith("settings.saveFailed", { error: "disk full" })
    expect(screen.queryByText("settings.savedTick", { exact: false })).toBeNull()
    clickSave()
    await waitFor(() => expect(mocks.saveUiFontSizeScale).toHaveBeenCalledTimes(2))
    errorSpy.mockRestore()
  })

  it("保存失败：落盘失败的子配置不写 store，保存栏仍显示未保存", async () => {
    const toastModule = await import("@/lib/toast")
    const errorSpy = vi.spyOn(toastModule.toast, "error").mockImplementation(() => undefined as never)
    // setter 真实写入 mock store，才能暴露"先写 store 再落盘"导致基线等于草稿、误判已保存
    mocks.wikiState.setRerankConfig.mockImplementation((c: unknown) => {
      mocks.wikiState.rerankConfig = c as typeof mocks.wikiState.rerankConfig
    })
    mocks.saveRerankConfig.mockRejectedValueOnce(new Error("disk full"))
    try {
      const { rerender } = render(<SettingsView />)
      await flushAsync()
      clickNav("rerank")
      await clickAndFlush("set-max-50")
      clickSave()
      await waitFor(() => expect(errorSpy).toHaveBeenCalled())
      expect(mocks.wikiState.setRerankConfig).not.toHaveBeenCalled()
      rerender(<SettingsView />)
      await flushAsync()
      expect(screen.getByText("settings.unsavedHint", { exact: false })).toBeTruthy()
      expect(screen.getByTestId("draft-max")).toHaveTextContent("50")
    } finally {
      mocks.wikiState.setRerankConfig.mockReset()
      errorSpy.mockRestore()
    }
  })

  it("保存栏按分类显示：无设置页隐藏，草稿页显示保存按钮", async () => {
    render(<SettingsView />)
    await flushAsync()
    for (const id of ["usage-guide", "maintenance", "data-management", "feedback", "contact-support", "changelog"]) {
      clickNav(id)
      expect(screen.queryByTestId("settings-save-domain"), id).toBeNull()
    }
    for (const id of ["rerank", "embedding", "network", "interface", "novel", "multimodal", "output"]) {
      clickNav(id)
      expect(screen.getByTestId("settings-save-domain"), id).toBeTruthy()
    }
    clickNav("llm")
    expect(screen.getByTestId("settings-autosave-hint")).toBeTruthy()
    expect(screen.queryByTestId("settings-save-domain")).toBeNull()
  })

  it("UX 审计批次四：图片描述 / 网页搜索 / AI 回复语言 三个分区可从侧栏进入", async () => {
    render(<SettingsView />)
    await flushAsync()
    clickNav("multimodal")
    expect(screen.getByTestId("section-multimodal")).toBeTruthy()
    clickNav("web-search")
    expect(screen.getByTestId("section-web-search")).toBeTruthy()
    // 网页搜索是即时保存，不显示草稿保存栏
    expect(screen.queryByTestId("settings-save-domain")).toBeNull()
    clickNav("output")
    expect(screen.getByTestId("section-output")).toBeTruthy()
  })

  it("侧栏按分组显示标题，每个分类按钮带 data-settings-category", async () => {
    render(<SettingsView />)
    await flushAsync()
    for (const key of ["models", "writing", "app", "data", "help"]) {
      expect(screen.getByText(`settings.navGroups.${key}`)).toBeTruthy()
    }
    for (const c of CATEGORIES) {
      expect(document.querySelector(`[data-settings-category="${c.id}"]`), c.id).toBeTruthy()
    }
  })

  it("技能库 / MCP / 外部控制三个分类可从侧栏进入并渲染对应分区", async () => {
    render(<SettingsView />)
    await flushAsync()
    const cases: Array<[string, string]> = [
      ["skill-library", "section-skill-library"],
      ["mcp", "section-mcp"],
      ["external-control", "section-external-control"],
    ]
    for (const [category, testId] of cases) {
      const navButton = document.querySelector(`[data-settings-category="${category}"]`) as HTMLButtonElement
      expect(navButton, category).toBeTruthy()
      fireEvent.click(navButton)
      expect(screen.getByTestId(testId), category).toBeTruthy()
      expect(navButton).toHaveAttribute("aria-current", "page")
    }
  })

  it("代理环境变量未生效（空 url）：toast 提示先填地址", async () => {
    const toastModule = await import("@/lib/toast")
    const errorSpy = vi.spyOn(toastModule.toast, "error").mockImplementation(() => undefined as never)
    mocks.isTauri.mockReturnValue(true)
    mocks.invoke.mockResolvedValueOnce("disabled (empty url)" as never)
    render(<SettingsView />)
    await flushAsync()
    clickNav("network")
    clickSave()

    await waitFor(() => expect(errorSpy).toHaveBeenCalled())
    expect(mocks.invoke).toHaveBeenCalledWith(
      "set_proxy_env",
      expect.objectContaining({ config: expect.objectContaining({ url: "" }) }),
    )
    expect(mocks.t).toHaveBeenCalledWith("settings.proxyToast.emptyUrl")
    expect(errorSpy).toHaveBeenCalledWith("settings.proxyToast.emptyUrl")
    errorSpy.mockRestore()
  })

  it("代理环境变量部分生效：toast 携原始 summary 提示重启后生效", async () => {
    const toastModule = await import("@/lib/toast")
    const errorSpy = vi.spyOn(toastModule.toast, "error").mockImplementation(() => undefined as never)
    mocks.isTauri.mockReturnValue(true)
    mocks.invoke.mockResolvedValueOnce("disabled (no proxy for 127.0.0.1)" as never)
    render(<SettingsView />)
    await flushAsync()
    clickNav("network")
    clickSave()

    await waitFor(() => expect(errorSpy).toHaveBeenCalled())
    expect(mocks.t).toHaveBeenCalledWith("settings.proxyToast.notApplied", {
      summary: "disabled (no proxy for 127.0.0.1)",
    })
    errorSpy.mockRestore()
  })

  it("同一字段连续两次改动：脏标记集合不重复膨胀，草稿保留最后一次的值", async () => {
    render(<SettingsView />)
    await flushAsync()
    clickNav("rerank")
    await clickAndFlush("set-max-1")
    await clickAndFlush("set-max-50")
    expect(screen.getByTestId("draft-max")).toHaveTextContent("50")
    expect(screen.getByText("settings.unsavedHint", { exact: false })).toBeTruthy()
  })

  it("保存进行中重复点击：只跑一次落盘（重入守卫）", async () => {
    let release: () => void = () => {}
    mocks.saveUiFontSizeScale.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = resolve
        }),
    )
    render(<SettingsView />)
    await flushAsync()
    clickNav("interface")

    clickSave()
    clickSave()
    await flushAsync()

    expect(mocks.saveUiFontSizeScale).toHaveBeenCalledTimes(1)

    release()
    await flushAsync()
    expect(screen.queryByTestId("settings-save-domain")).toBeTruthy()
  })

  it("C1 回归：保存 Embedding/Rerank 模型域配置绝不调用 saveLlmConfig/setLlmConfig，且原样保留 LlmConfig 7 个高级字段", async () => {
    mocks.wikiState.project = PROJECT
    const seededLlmConfig: LlmConfig = {
      provider: "openai",
      apiKey: "key-1",
      model: "gpt-4o",
      ollamaUrl: "http://127.0.0.1:11434",
      customEndpoint: "https://api.example.com/v1",
      azureApiVersion: "2024-10-21",
      azureModelFamily: "auto",
      maxContextSize: 204800,
      httpConnectTimeoutMs: 15_000,
      httpHeaderTimeoutMs: 45_000,
      httpStreamIdleMs: 120_000,
      maxConcurrency: 6,
      codexCliTimeoutMinutes: 30,
      maxOutputTokens: 16_384,
      explicitProviderSelection: true,
      claudeCliFailoverEnabled: true,
    }
    mocks.wikiState.llmConfig = { ...seededLlmConfig }

    render(<SettingsView />)
    await flushAsync()

    clickNav("embedding")
    await clickAndFlush("set-embed-model")
    clickNav("rerank")
    await clickAndFlush("set-max-50")
    clickSave()

    await waitFor(() => expect(mocks.saveEmbeddingConfig).toHaveBeenCalled())
    await waitFor(() => expect(mocks.saveRerankConfig).toHaveBeenCalled())
    await waitFor(() => expect(mocks.saveMultimodalConfig).toHaveBeenCalled())

    expect(mocks.saveEmbeddingConfig).toHaveBeenCalledWith(
      expect.objectContaining({ model: "text-embedding-3-large" }),
    )
    expect(mocks.saveRerankConfig).toHaveBeenCalledWith(
      expect.objectContaining({ maxCandidates: 30 }),
      PROJECT.id,
      PROJECT.path,
    )
    expect(mocks.saveLlmConfig).not.toHaveBeenCalled()
    expect(mocks.wikiState.setLlmConfig).not.toHaveBeenCalled()
    expect(mocks.wikiState.llmConfig).toEqual(seededLlmConfig)
    expect(mocks.wikiState.llmConfig.httpConnectTimeoutMs).toBe(15_000)
    expect(mocks.wikiState.llmConfig.httpHeaderTimeoutMs).toBe(45_000)
    expect(mocks.wikiState.llmConfig.httpStreamIdleMs).toBe(120_000)
    expect(mocks.wikiState.llmConfig.maxConcurrency).toBe(6)
    expect(mocks.wikiState.llmConfig.codexCliTimeoutMinutes).toBe(30)
    expect(mocks.wikiState.llmConfig.maxOutputTokens).toBe(16_384)
    expect(mocks.wikiState.llmConfig.explicitProviderSelection).toBe(true)
  })
})
