// @vitest-environment jsdom
// SPDX-License-Identifier: MIT
// Wave 2 高覆盖单测：settings-view / settings-widgets / external-control-trusted-roots-card /
// McpServerOverridesSection / mcp-remote-credential-control

import type { ButtonHTMLAttributes } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import { act, fireEvent, render, screen, waitFor } from "@/test-helpers/component-test-utils"
import { DEFAULT_MAX_CONTEXT_TOKENS } from "@/lib/llm-context-limits"
import type {
  EmbeddingConfig,
  LlmConfig,
  MultimodalConfig,
  NovelConfig,
  ProxyConfig,
  RerankConfig,
  ScheduledImportConfig,
  SourceWatchConfig,
} from "@/stores/wiki-store"
import type { WikiProject } from "@/types/wiki"
import type { RevisionFeedbackWindowConfig } from "@/lib/project-store"
import type { DraftSetter, SettingsDraft } from "./settings-types"
import type { ServerTransportOverride, TransportConfig } from "@/lib/mcp/remote-transport"

type SettingsWikiState = {
  project: WikiProject | null
  activeSettingsCategory: string | null
  llmConfig: Partial<LlmConfig>
  embeddingConfig: EmbeddingConfig
  rerankConfig: RerankConfig
  multimodalConfig: MultimodalConfig
  outputLanguage: string
  proxyConfig: ProxyConfig
  scheduledImportConfig: ScheduledImportConfig
  sourceWatchConfig: SourceWatchConfig
  revisionFeedbackWindowConfig: RevisionFeedbackWindowConfig
  novelConfig: Partial<NovelConfig>
  aiWorkflowMode: "fast" | "standard" | "strict"
  uiFontSizeScale: number
  setActiveSettingsCategory: ReturnType<typeof vi.fn>
  setSettingsDraftDirty: ReturnType<typeof vi.fn>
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

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (err: unknown) => void
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (err: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const mocks = vi.hoisted(() => {
  const defaultSourceWatch = (): SourceWatchConfig => ({
    enabled: false,
    autoIngest: false,
    includeExtensions: [],
    excludeExtensions: [],
    excludeDirs: [],
    excludeGlobs: [],
    maxFileSizeMb: 10,
  })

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
    scheduledImportConfig: { enabled: false, path: "", interval: 60, lastScan: 0 },
    sourceWatchConfig: defaultSourceWatch(),
    revisionFeedbackWindowConfig: {
      currentChapterIncludeShouldImprove: true,
      previousChapterCarryEnabled: false,
      lookbackChapterCount: 1,
      lookbackIncludeMustFixOnly: true,
    },
    novelConfig: {
      contextTokenBudget: 50000,
      recentSummaryWindow: 8,
      searchTopK: 5,
      chapterTargetChars: 3000,
      autoIngestOnSave: false,
      autoExtractOnImport: true,
      reviewBeforeSave: true,
      deepPreviousChaptersAnalysis: false,
      deepChapterReview: true,
    },
    aiWorkflowMode: "standard",
    uiFontSizeScale: 1,
    setActiveSettingsCategory: vi.fn(),
    setSettingsDraftDirty: vi.fn(),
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

  const chatState = {
    maxHistoryMessages: 50,
    setMaxHistoryMessages: vi.fn(),
  }

  let latestDraft: SettingsDraft | null = null
  let latestSetDraft: DraftSetter | null = null

  const t = vi.fn((key: string, opts?: Record<string, unknown>) => {
    if (opts && typeof opts.defaultValue === "string") return opts.defaultValue
    return key
  })
  const i18nObj = {
    language: "zh-CN",
    changeLanguage: vi.fn<(lang: string) => Promise<void>>(async (lang) => {
      i18nObj.language = lang
    }),
  }

  return {
    wikiState,
    chatState,
    defaultSourceWatch,
    getLatestDraft: () => latestDraft,
    setLatestDraft: (d: SettingsDraft | null) => {
      latestDraft = d
    },
    getLatestSetDraft: () => latestSetDraft,
    setLatestSetDraft: (fn: DraftSetter | null) => {
      latestSetDraft = fn
    },
    t,
    i18nObj,
    isTauri: vi.fn(() => false),
    pickDirectory: vi.fn<() => Promise<string | null>>(async () => null),
    toastError: vi.fn(),
    invoke: vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<string>>(async () => "applied"),
    loadSourceWatchConfig: vi.fn<(projectId?: string) => Promise<SourceWatchConfig>>(async () => defaultSourceWatch()),
    loadNovelConfig: vi.fn<(projectId?: string, projectPath?: string) => Promise<NovelConfig | null>>(async () => null),
    loadRerankConfig: vi.fn<(projectId?: string, projectPath?: string) => Promise<RerankConfig | null>>(async () => null),
    saveLlmConfig: vi.fn<(...args: unknown[]) => Promise<void>>(async () => {}),
    saveEmbeddingConfig: vi.fn<(...args: unknown[]) => Promise<void>>(async () => {}),
    saveRerankConfig: vi.fn<(...args: unknown[]) => Promise<void>>(async () => {}),
    saveMultimodalConfig: vi.fn<(...args: unknown[]) => Promise<void>>(async () => {}),
    saveProxyConfig: vi.fn<(...args: unknown[]) => Promise<void>>(async () => {}),
    saveScheduledImportConfig: vi.fn<(...args: unknown[]) => Promise<void>>(async () => {}),
    saveSourceWatchConfig: vi.fn<(...args: unknown[]) => Promise<void>>(async () => {}),
    saveRevisionFeedbackWindowConfig: vi.fn<(...args: unknown[]) => Promise<void>>(async () => {}),
    saveNovelConfig: vi.fn<(...args: unknown[]) => Promise<void>>(async () => {}),
    saveAiWorkflowMode: vi.fn<(...args: unknown[]) => Promise<void>>(async () => {}),
    saveMaxHistoryMessages: vi.fn<(...args: unknown[]) => Promise<void>>(async () => {}),
    saveOutputLanguage: vi.fn<(...args: unknown[]) => Promise<void>>(async () => {}),
    saveUiFontSizeScale: vi.fn<(...args: unknown[]) => Promise<void>>(async () => {}),
    saveLanguage: vi.fn<(...args: unknown[]) => Promise<void>>(async () => {}),
    startProjectFileSync: vi.fn<(...args: unknown[]) => Promise<void>>(async () => {}),
    stopProjectFileSync: vi.fn<(...args: unknown[]) => Promise<void>>(async () => {}),
    startScheduledImport: vi.fn(),
    stopScheduledImport: vi.fn(),
    getTrustedWorkspaceRoots: vi.fn<() => Promise<string[]>>(async () => []),
    addTrustedWorkspaceRoot: vi.fn<(path: string) => Promise<string[]>>(async (p) => [p]),
    removeTrustedWorkspaceRoot: vi.fn<(path: string) => Promise<string[]>>(async () => []),
    setServerTransportOverride: vi.fn<
      (projectPath: string, serverId: string, override: ServerTransportOverride | null) => Promise<TransportConfig>
    >(async () => ({ transport: "stdio", allow_http: false, allow_loopback: false, allow_plaintext_http: false, servers: {} })),
    hasRemoteCredential: vi.fn<(serverId: string) => Promise<boolean>>(async () => false),
    setRemoteCredential: vi.fn<(serverId: string, token: string) => Promise<boolean>>(async () => true),
    deleteRemoteCredential: vi.fn<(serverId: string) => Promise<boolean>>(async () => true),
    buttonHandlers: new Map<string, () => void>(),
  }
})

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: mocks.t }),
}))

vi.mock("@/i18n", () => ({
  default: mocks.i18nObj,
}))

vi.mock("@/stores/wiki-store", () => {
  const useWikiStore = Object.assign(
    (selector: (s: SettingsWikiState) => unknown) => selector(mocks.wikiState),
    { getState: () => mocks.wikiState },
  )
  return { useWikiStore }
})

vi.mock("@/stores/chat-store", () => ({
  useChatStore: (selector: (s: typeof mocks.chatState) => unknown) => selector(mocks.chatState),
}))

vi.mock("@/lib/platform", () => ({
  isTauri: () => mocks.isTauri(),
  pickDirectory: () => mocks.pickDirectory(),
}))

vi.mock("@/lib/toast", () => ({
  toast: {
    error: (...args: unknown[]) => mocks.toastError(...args),
  },
}))

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (cmd: string, args?: Record<string, unknown>) => mocks.invoke(cmd, args),
}))

vi.mock("@/lib/project-store", () => ({
  loadSourceWatchConfig: (id?: string) => mocks.loadSourceWatchConfig(id),
  loadNovelConfig: (id?: string, path?: string) => mocks.loadNovelConfig(id, path),
  loadRerankConfig: (id?: string, path?: string) => mocks.loadRerankConfig(id, path),
  saveLlmConfig: (...args: unknown[]) => mocks.saveLlmConfig(...args),
  saveEmbeddingConfig: (...args: unknown[]) => mocks.saveEmbeddingConfig(...args),
  saveRerankConfig: (...args: unknown[]) => mocks.saveRerankConfig(...args),
  saveMultimodalConfig: (...args: unknown[]) => mocks.saveMultimodalConfig(...args),
  saveProxyConfig: (...args: unknown[]) => mocks.saveProxyConfig(...args),
  saveScheduledImportConfig: (...args: unknown[]) => mocks.saveScheduledImportConfig(...args),
  saveSourceWatchConfig: (...args: unknown[]) => mocks.saveSourceWatchConfig(...args),
  saveRevisionFeedbackWindowConfig: (...args: unknown[]) => mocks.saveRevisionFeedbackWindowConfig(...args),
  saveNovelConfig: (...args: unknown[]) => mocks.saveNovelConfig(...args),
  saveAiWorkflowMode: (...args: unknown[]) => mocks.saveAiWorkflowMode(...args),
  saveMaxHistoryMessages: (...args: unknown[]) => mocks.saveMaxHistoryMessages(...args),
  saveOutputLanguage: (...args: unknown[]) => mocks.saveOutputLanguage(...args),
  saveUiFontSizeScale: (...args: unknown[]) => mocks.saveUiFontSizeScale(...args),
  saveLanguage: (...args: unknown[]) => mocks.saveLanguage(...args),
}))

vi.mock("@/lib/project-file-sync", () => ({
  startProjectFileSync: (...args: unknown[]) => mocks.startProjectFileSync(...args),
  stopProjectFileSync: (...args: unknown[]) => mocks.stopProjectFileSync(...args),
}))

vi.mock("@/lib/scheduled-import", () => ({
  startScheduledImport: (...args: unknown[]) => mocks.startScheduledImport(...args),
  stopScheduledImport: (...args: unknown[]) => mocks.stopScheduledImport(...args),
}))

vi.mock("@/commands/mcp-server", () => ({
  getTrustedWorkspaceRoots: () => mocks.getTrustedWorkspaceRoots(),
  addTrustedWorkspaceRoot: (p: string) => mocks.addTrustedWorkspaceRoot(p),
  removeTrustedWorkspaceRoot: (p: string) => mocks.removeTrustedWorkspaceRoot(p),
}))

vi.mock("@/lib/mcp/remote-transport", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/mcp/remote-transport")>()
  return {
    ...actual,
    setServerTransportOverride: (projectPath: string, serverId: string, override: ServerTransportOverride | null) =>
      mocks.setServerTransportOverride(projectPath, serverId, override),
    hasRemoteCredential: (serverId: string) => mocks.hasRemoteCredential(serverId),
    setRemoteCredential: (serverId: string, token: string) => mocks.setRemoteCredential(serverId, token),
    deleteRemoteCredential: (serverId: string) => mocks.deleteRemoteCredential(serverId),
  }
})

vi.mock("@/components/ui/button", () => ({
  Button: ({
    variant: _variant,
    size: _size,
    children,
    ...props
  }: ButtonHTMLAttributes<HTMLButtonElement> & {
    variant?: string
    size?: string
    "data-testid"?: string
  }) => {
    const testId = props["data-testid"]
    if (testId && typeof props.onClick === "function") {
      const clickHandler = props.onClick
      mocks.buttonHandlers.set(testId, () => {
        const syntheticEvent = {} as Parameters<NonNullable<ButtonHTMLAttributes<HTMLButtonElement>["onClick"]>>[0]
        clickHandler(syntheticEvent)
      })
    }
    return <button {...props}>{children}</button>
  },
}))

vi.mock("@/components/layout/panel-header-with-help", () => ({
  PanelHeaderWithHelp: ({ title }: { title: string }) => <div data-testid="panel-help">{title}</div>,
}))

function captureDraftSection(testId: string) {
  return ({ draft, setDraft }: { draft: SettingsDraft; setDraft: DraftSetter }) => {
    mocks.setLatestDraft(draft)
    mocks.setLatestSetDraft(setDraft)
    return <div data-testid={testId}>{testId}</div>
  }
}

vi.mock("./sections/llm-provider-section", () => ({ LlmProviderSection: () => <div data-testid="sec-llm" /> }))
vi.mock("./sections/rerank-section", () => ({ RerankSection: captureDraftSection("sec-rerank") }))
vi.mock("./sections/embedding-section", () => ({ EmbeddingSection: captureDraftSection("sec-embedding") }))
vi.mock("./sections/network-section", () => ({ NetworkSection: captureDraftSection("sec-network") }))
vi.mock("./sections/interface-section", () => ({ InterfaceSection: captureDraftSection("sec-interface") }))
vi.mock("./sections/novel-section", () => ({ NovelSection: captureDraftSection("sec-novel") }))
vi.mock("./sections/multimodal-section", () => ({ MultimodalSection: captureDraftSection("sec-multimodal") }))
vi.mock("./sections/output-section", () => ({
  OutputSection: ({ draft, setDraft, showHistory }: { draft: SettingsDraft; setDraft: DraftSetter; showHistory?: boolean }) => {
    mocks.setLatestDraft(draft)
    mocks.setLatestSetDraft(setDraft)
    return <div data-testid="sec-output" data-show-history={String(showHistory)} />
  },
}))
vi.mock("./sections/usage-guide-section", () => ({ UsageGuideSection: () => <div data-testid="sec-usage-guide" /> }))
vi.mock("./sections/skill-library-section", () => ({ SkillLibrarySection: () => <div data-testid="sec-skill-library" /> }))
vi.mock("./sections/mcp-section", () => ({ McpSection: () => <div data-testid="sec-mcp" /> }))
vi.mock("./sections/external-control-section", () => ({ ExternalControlSection: () => <div data-testid="sec-external-control" /> }))
vi.mock("./sections/web-search-section", () => ({ WebSearchSection: () => <div data-testid="sec-web-search" /> }))
vi.mock("./sections/maintenance-section", () => ({ MaintenanceSection: () => <div data-testid="sec-maintenance" /> }))
vi.mock("./sections/data-management-section", () => ({ DataManagementSection: () => <div data-testid="sec-data-management" /> }))
vi.mock("./sections/app-lock-section", () => ({ AppLockSection: () => <div data-testid="sec-app-lock" /> }))
vi.mock("./sync-settings", () => ({ SyncSettingsSection: () => <div data-testid="sec-sync-settings" /> }))
vi.mock("./sections/feedback-section", () => ({ FeedbackSection: () => <div data-testid="sec-feedback" /> }))
vi.mock("./sections/contact-support-section", () => ({ ContactSupportSection: () => <div data-testid="sec-contact-support" /> }))
vi.mock("./sections/changelog-section", () => ({ ChangelogSection: () => <div data-testid="sec-changelog" /> }))

import { SETTINGS_DOMAIN_OF, SettingsView, settingsDomainOf } from "./settings-view"
import {
  CommitCsvInput,
  CommitNumberInput,
  CommitTextInput,
  CommitTextarea,
  SettingsSwitch,
  parseClampedInt,
} from "./settings-widgets"
import { ExternalControlTrustedRootsCard } from "./sections/external-control-trusted-roots-card"
import { McpServerOverridesSection } from "./McpServerOverridesSection"
import { McpRemoteCredentialControl } from "./mcp-remote-credential-control"

function resetAllMocks(): void {
  mocks.setLatestDraft(null)
  mocks.setLatestSetDraft(null)
  mocks.i18nObj.language = "zh-CN"
  mocks.i18nObj.changeLanguage.mockClear()
  mocks.t.mockClear()
  mocks.isTauri.mockReset().mockReturnValue(false)
  mocks.pickDirectory.mockReset().mockResolvedValue(null)
  mocks.toastError.mockReset()
  mocks.invoke.mockReset().mockResolvedValue("applied")
  mocks.loadSourceWatchConfig.mockReset().mockResolvedValue(mocks.defaultSourceWatch())
  mocks.loadNovelConfig.mockReset().mockResolvedValue(null)
  mocks.loadRerankConfig.mockReset().mockResolvedValue(null)
  mocks.saveLlmConfig.mockReset().mockResolvedValue(undefined)
  mocks.saveEmbeddingConfig.mockReset().mockResolvedValue(undefined)
  mocks.saveRerankConfig.mockReset().mockResolvedValue(undefined)
  mocks.saveMultimodalConfig.mockReset().mockResolvedValue(undefined)
  mocks.saveProxyConfig.mockReset().mockResolvedValue(undefined)
  mocks.saveScheduledImportConfig.mockReset().mockResolvedValue(undefined)
  mocks.saveSourceWatchConfig.mockReset().mockResolvedValue(undefined)
  mocks.saveRevisionFeedbackWindowConfig.mockReset().mockResolvedValue(undefined)
  mocks.saveNovelConfig.mockReset().mockResolvedValue(undefined)
  mocks.saveAiWorkflowMode.mockReset().mockResolvedValue(undefined)
  mocks.saveMaxHistoryMessages.mockReset().mockResolvedValue(undefined)
  mocks.saveOutputLanguage.mockReset().mockResolvedValue(undefined)
  mocks.saveUiFontSizeScale.mockReset().mockResolvedValue(undefined)
  mocks.saveLanguage.mockReset().mockResolvedValue(undefined)
  mocks.startProjectFileSync.mockReset().mockResolvedValue(undefined)
  mocks.stopProjectFileSync.mockReset().mockResolvedValue(undefined)
  mocks.startScheduledImport.mockReset()
  mocks.stopScheduledImport.mockReset()
  mocks.getTrustedWorkspaceRoots.mockReset().mockResolvedValue([])
  mocks.addTrustedWorkspaceRoot.mockReset().mockImplementation(async (p) => [p])
  mocks.removeTrustedWorkspaceRoot.mockReset().mockResolvedValue([])
  mocks.setServerTransportOverride.mockReset().mockResolvedValue({
    transport: "stdio",
    allow_http: false,
    allow_loopback: false,
    allow_plaintext_http: false,
    servers: {},
  })
  mocks.hasRemoteCredential.mockReset().mockResolvedValue(false)
  mocks.setRemoteCredential.mockReset().mockResolvedValue(true)
  mocks.deleteRemoteCredential.mockReset().mockResolvedValue(true)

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
  mocks.wikiState.embeddingConfig = {
    enabled: true,
    endpoint: "http://localhost:6333",
    apiKey: "",
    model: "bge",
    outputDimensionality: 1024,
    maxChunkChars: 1000,
    overlapChunkChars: 200,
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
  mocks.wikiState.outputLanguage = "zh-CN"
  mocks.wikiState.proxyConfig = { enabled: false, url: "", bypassLocal: true }
  mocks.wikiState.scheduledImportConfig = { enabled: false, path: "", interval: 60, lastScan: 0 }
  mocks.wikiState.sourceWatchConfig = mocks.defaultSourceWatch()
  mocks.wikiState.revisionFeedbackWindowConfig = {
    currentChapterIncludeShouldImprove: true,
    previousChapterCarryEnabled: false,
    lookbackChapterCount: 1,
    lookbackIncludeMustFixOnly: true,
  }
  mocks.wikiState.novelConfig = {
    contextTokenBudget: 50000,
    recentSummaryWindow: 8,
    searchTopK: 5,
    chapterTargetChars: 3000,
    autoIngestOnSave: false,
    autoExtractOnImport: true,
    reviewBeforeSave: true,
    deepPreviousChaptersAnalysis: false,
    deepChapterReview: true,
  }
  mocks.wikiState.aiWorkflowMode = "standard"
  mocks.wikiState.uiFontSizeScale = 1
  mocks.wikiState.setActiveSettingsCategory.mockReset()
  mocks.wikiState.setSettingsDraftDirty.mockReset()
  mocks.wikiState.setLlmConfig.mockReset()
  mocks.wikiState.setEmbeddingConfig.mockReset()
  mocks.wikiState.setRerankConfig.mockReset()
  mocks.wikiState.setMultimodalConfig.mockReset()
  mocks.wikiState.setOutputLanguage.mockReset()
  mocks.wikiState.setProxyConfig.mockReset()
  mocks.wikiState.setScheduledImportConfig.mockReset()
  mocks.wikiState.setSourceWatchConfig.mockReset()
  mocks.wikiState.setRevisionFeedbackWindowConfig.mockReset()
  mocks.wikiState.setNovelConfig.mockReset()
  mocks.wikiState.setAiWorkflowMode.mockReset()
  mocks.wikiState.setUiFontSizeScale.mockReset()
  mocks.chatState.maxHistoryMessages = 50
  mocks.chatState.setMaxHistoryMessages.mockReset()
}

beforeEach(() => {
  vi.useRealTimers()
  resetAllMocks()
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

// ── 1. SettingsView ─────────────────────────────────────────────────────────────

describe("SettingsView", () => {
  it("导出的域映射准确，且全部 18 个分类与侧栏搜索、空态、外部跳转正常渲染", async () => {
    expect(SETTINGS_DOMAIN_OF.llm).toBe("model")
    expect(settingsDomainOf("network")).toBe("storage")
    expect(settingsDomainOf("interface")).toBe("interface")

    mocks.wikiState.activeSettingsCategory = "unknown-category-ignored"
    const { rerender } = render(<SettingsView />)
    expect(mocks.wikiState.setActiveSettingsCategory).toHaveBeenCalledWith(null)
    expect(screen.getByTestId("sec-llm")).toBeInTheDocument()

    // 合法 activeSettingsCategory 自动切换
    mocks.wikiState.activeSettingsCategory = "output"
    rerender(<SettingsView />)
    await waitFor(() => expect(screen.getByTestId("sec-output")).toHaveAttribute("data-show-history", "false"))

    // 逐一切换其余 17 个分类确保全部分支挂载
    const categories: Array<[string, string]> = [
      ["llm", "sec-llm"],
      ["rerank", "sec-rerank"],
      ["embedding", "sec-embedding"],
      ["network", "sec-network"],
      ["interface", "sec-interface"],
      ["novel", "sec-novel"],
      ["usage-guide", "sec-usage-guide"],
      ["skill-library", "sec-skill-library"],
      ["mcp", "sec-mcp"],
      ["external-control", "sec-external-control"],
      ["multimodal", "sec-multimodal"],
      ["web-search", "sec-web-search"],
      ["maintenance", "sec-maintenance"],
      ["data-management", "sec-data-management"],
      ["feedback", "sec-feedback"],
      ["contact-support", "sec-contact-support"],
      ["changelog", "sec-changelog"],
    ]
    for (const [cat, testId] of categories) {
      const btn = document.querySelector<HTMLButtonElement>(`[data-settings-category="${cat}"]`)
      expect(btn).not.toBeNull()
      fireEvent.click(btn!)
      expect(screen.getByTestId(testId)).toBeInTheDocument()
    }
    // data-management 同页包含 AppLockSection 与 SyncSettingsSection
    fireEvent.click(document.querySelector<HTMLButtonElement>('[data-settings-category="data-management"]')!)
    expect(screen.getByTestId("sec-app-lock")).toBeInTheDocument()
    expect(screen.getByTestId("sec-sync-settings")).toBeInTheDocument()
    // none 模式不渲染底部保存栏
    expect(screen.queryByTestId("settings-save-domain")).toBeNull()
    expect(screen.queryByTestId("settings-autosave-hint")).toBeNull()

    // 侧栏搜索：命中别名、命中 id、命中空态并清空恢复
    const searchInput = screen.getByTestId("settings-nav-search")
    fireEvent.change(searchInput, { target: { value: "socks" } })
    expect(document.querySelector('[data-settings-category="network"]')).not.toBeNull()
    fireEvent.change(searchInput, { target: { value: "changelog" } })
    expect(document.querySelector('[data-settings-category="changelog"]')).not.toBeNull()
    fireEvent.change(searchInput, { target: { value: "zzzz-no-match-999" } })
    expect(screen.getByText("settings.searchNoMatches")).toBeInTheDocument()
    fireEvent.change(searchInput, { target: { value: "" } })
    expect(document.querySelector('[data-settings-category="llm"]')).not.toBeNull()
  })

  it("initialDraft 路径归一化与可选默认值、项目配置同步（成功/空/失败/卸载取消）", async () => {
    // 测试缺省字段 fallback 与相对/绝对 scheduledImport 路径
    mocks.wikiState.project = { id: "p1", name: "Book", path: "E:/Book" }
    mocks.wikiState.llmConfig = {
      provider: "azure",
      apiKey: "k",
      model: "m",
      ollamaUrl: "",
      customEndpoint: "",
      azureApiVersion: undefined,
      azureModelFamily: undefined,
      maxContextSize: undefined,
      localCliIsolation: true,
    }
    mocks.wikiState.multimodalConfig = {
      ...mocks.wikiState.multimodalConfig,
      azureApiVersion: undefined,
      azureModelFamily: undefined,
    }
    mocks.wikiState.scheduledImportConfig = { enabled: false, path: "", interval: 60, lastScan: 0 }

    const swDeferred = createDeferred<SourceWatchConfig>()
    const novelDeferred = createDeferred<NovelConfig | null>()
    const rerankDeferred = createDeferred<RerankConfig | null>()
    mocks.loadSourceWatchConfig.mockReturnValueOnce(swDeferred.promise)
    mocks.loadNovelConfig.mockReturnValueOnce(novelDeferred.promise)
    mocks.loadRerankConfig.mockReturnValueOnce(rerankDeferred.promise)

    const { unmount } = render(<SettingsView />)
    fireEvent.click(document.querySelector<HTMLButtonElement>('[data-settings-category="embedding"]')!)
    expect(mocks.getLatestDraft()?.scheduledImportPath).toBe("E:/Book/raw/sources")
    expect(mocks.getLatestDraft()?.maxContextSize).toBe(DEFAULT_MAX_CONTEXT_TOKENS)
    expect(mocks.getLatestDraft()?.azureApiVersion).toBe("2024-10-21")
    expect(mocks.getLatestDraft()?.multimodalAzureApiVersion).toBe("2024-10-21")
    expect(mocks.getLatestDraft()?.localCliIsolation).toBe(true)

    // 先卸载再 resolve/reject，覆盖 cancelled 分支
    unmount()
    swDeferred.resolve({ ...mocks.defaultSourceWatch(), enabled: true })
    novelDeferred.resolve({ ...mocks.wikiState.novelConfig, chapterTargetChars: 5555 } as NovelConfig)
    rerankDeferred.resolve({ ...mocks.wikiState.rerankConfig, enabled: true })
    await Promise.resolve()
    expect(mocks.wikiState.setSourceWatchConfig).not.toHaveBeenCalled()

    // 卸载前 reject 的 cancelled 分支
    const swRejectDeferred = createDeferred<SourceWatchConfig>()
    mocks.loadSourceWatchConfig.mockReturnValueOnce(swRejectDeferred.promise)
    const { unmount: unmount2 } = render(<SettingsView />)
    unmount2()
    swRejectDeferred.reject(new Error("cancelled sw err"))
    await Promise.resolve()
    expect(mocks.wikiState.setSourceWatchConfig).not.toHaveBeenCalled()

    // 相对路径、Windows 绝对路径与成功/失败加载
    mocks.wikiState.scheduledImportConfig = { enabled: false, path: "inbox/notes", interval: 60, lastScan: 0 }
    mocks.loadSourceWatchConfig.mockRejectedValueOnce(new Error("sw fail"))
    mocks.loadNovelConfig.mockResolvedValueOnce({ ...mocks.wikiState.novelConfig, chapterTargetChars: 4444 } as NovelConfig)
    mocks.loadRerankConfig.mockResolvedValueOnce({ ...mocks.wikiState.rerankConfig, enabled: true })

    const { rerender } = render(<SettingsView />)
    fireEvent.click(document.querySelector<HTMLButtonElement>('[data-settings-category="embedding"]')!)
    expect(mocks.getLatestDraft()?.scheduledImportPath).toBe("E:/Book/inbox/notes")
    await waitFor(() => {
      expect(mocks.wikiState.setSourceWatchConfig).toHaveBeenCalled()
      expect(mocks.wikiState.setNovelConfig).toHaveBeenCalled()
      expect(mocks.wikiState.setRerankConfig).toHaveBeenCalled()
    })

    // 切换项目触发 projectChanged 分支与 novel/rerank reject 分支
    mocks.loadNovelConfig.mockRejectedValueOnce(new Error("novel load err"))
    mocks.loadRerankConfig.mockRejectedValueOnce(new Error("rerank load err"))
    mocks.wikiState.project = { id: "p2", name: "Book2", path: "E:/Book2" }
    mocks.wikiState.scheduledImportConfig = { enabled: false, path: "D:/AbsDir", interval: 60, lastScan: 0 }
    rerender(<SettingsView />)
    await waitFor(() => expect(mocks.getLatestDraft()?.scheduledImportPath).toBe("D:/AbsDir"))

    // 同项目仅 store base 变化触发 mergeResyncedDraft
    mocks.wikiState.outputLanguage = "English"
    rerender(<SettingsView />)
    await waitFor(() => expect(mocks.getLatestDraft()?.outputLanguage).toBe("English"))
  })

  it("三域分存（model/storage/interface）、快捷键 Ctrl+S、跨域跳转、防重入与报错吐司", async () => {
    mocks.wikiState.project = { id: "p1", name: "Book", path: "E:/Book" }
    mocks.isTauri.mockReturnValue(true)

    const { unmount } = render(<SettingsView />)
    await waitFor(() => expect(mocks.wikiState.setSourceWatchConfig).toHaveBeenCalledTimes(1))

    // 切到 embedding (model 域) 改写 model 域草稿，包括 azure/custom/clamp/claudeCliFailoverEnabled
    fireEvent.click(document.querySelector<HTMLButtonElement>('[data-settings-category="embedding"]')!)
    act(() => {
      const setDraft = mocks.getLatestSetDraft()!
      setDraft("provider", "azure")
      setDraft("provider", "azure") // 覆盖 touched.has(key) === true
      setDraft("azureApiVersion", " 2025-01-01 ")
      setDraft("claudeCliFailoverEnabled", true)
      setDraft("rerankConfig", { ...mocks.wikiState.rerankConfig, provider: "custom", maxCandidates: 0 })
      setDraft("multimodalProvider", "azure")
      setDraft("multimodalAzureApiVersion", " 2025-02-02 ")
      setDraft("multimodalConcurrency", 0)
    })

    // 同时把 storage 域改脏，测试 dirty dot 与跨域跳转（先在 draft footer 跳，再在 auto footer 跳）
    fireEvent.click(document.querySelector<HTMLButtonElement>('[data-settings-category="network"]')!)
    act(() => {
      const setDraft = mocks.getLatestSetDraft()!
      setDraft("proxyEnabled", true)
      setDraft("proxyUrl", " http://127.0.0.1:7890 ")
      setDraft("sourceWatchConfig", { ...mocks.defaultSourceWatch(), enabled: true })
      setDraft("scheduledImportEnabled", true)
      setDraft("scheduledImportPath", "E:/Book/in")
      setDraft("scheduledImportInterval", 0)
    })

    expect(screen.getByTestId("settings-dirty-dot-embedding")).toBeInTheDocument()
    expect(screen.getByTestId("settings-dirty-dot-network")).toBeInTheDocument()
    expect(mocks.wikiState.setSettingsDraftDirty).toHaveBeenLastCalledWith(true)

    // 在 draft 模式（network）看到 otherDirty (model) 并点击跳转 -> 跳到 embedding
    const draftJumpBtn = screen.getByTestId("settings-other-dirty").querySelector("button")!
    fireEvent.click(draftJumpBtn)
    expect(screen.getByTestId("sec-embedding")).toBeInTheDocument()

    // 在 auto 模式（llm）看到 otherDirty (storage) 并点击跳转 -> 跳到 novel
    fireEvent.click(document.querySelector<HTMLButtonElement>('[data-settings-category="llm"]')!)
    expect(screen.getByTestId("settings-autosave-hint")).toBeInTheDocument()
    const autoJumpBtn = screen.getByTestId("settings-other-dirty").querySelector("button")!
    fireEvent.click(autoJumpBtn)
    expect(screen.getByTestId("sec-novel")).toBeInTheDocument()

    // keydown 拦截分支：isComposing / keyCode=229 / 无修饰键 / altKey / shiftKey / 非 s 键 / 非 draft 页
    fireEvent.click(document.querySelector<HTMLButtonElement>('[data-settings-category="llm"]')!)
    fireEvent.keyDown(window, { key: "s", ctrlKey: true }) // auto 模式忽略
    fireEvent.click(document.querySelector<HTMLButtonElement>('[data-settings-category="embedding"]')!)
    fireEvent.keyDown(window, { key: "s", ctrlKey: true, isComposing: true })
    fireEvent.keyDown(window, { key: "s", ctrlKey: true, keyCode: 229 })
    fireEvent.keyDown(window, { key: "s" })
    fireEvent.keyDown(window, { key: "s", ctrlKey: true, altKey: true })
    fireEvent.keyDown(window, { key: "s", ctrlKey: true, shiftKey: true })
    fireEvent.keyDown(window, { key: "a", ctrlKey: true })
    expect(mocks.saveLlmConfig).not.toHaveBeenCalled()

    // 测试 model 域保存：防重入 + saving 中态 UI + Ctrl+S 触发
    const saveLlmDeferred = createDeferred<void>()
    mocks.saveLlmConfig.mockReturnValueOnce(saveLlmDeferred.promise)
    fireEvent.keyDown(window, { key: "s", ctrlKey: true })
    await waitFor(() => expect(screen.getByTestId("settings-save-domain")).toBeDisabled())
    expect(screen.getByText(/settings\.saving/)).toBeInTheDocument()
    // 保存期间再次按 Meta+S 命中 savingRef 防重入早退
    fireEvent.keyDown(window, { key: "S", metaKey: true })
    expect(mocks.saveLlmConfig).toHaveBeenCalledTimes(1)

    await act(async () => {
      saveLlmDeferred.resolve()
      await saveLlmDeferred.promise
    })
    await waitFor(() => expect(screen.getByText("settings.saved")).toBeInTheDocument())
    expect(mocks.saveLlmConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "azure",
        azureApiVersion: "2025-01-01",
        claudeCliFailoverEnabled: true,
      }),
    )

    // 再切到 custom provider + non-custom rerank 保存一次（也覆盖清除前一个 savedTimerRef）
    act(() => {
      const setDraft = mocks.getLatestSetDraft()!
      setDraft("provider", "custom")
      setDraft("apiMode", "chat_completions")
      setDraft("claudeCliFailoverEnabled", undefined)
      setDraft("rerankConfig", { ...mocks.wikiState.rerankConfig, provider: "openai", maxCandidates: 99 })
      setDraft("multimodalProvider", "custom")
      setDraft("multimodalApiMode", "responses")
      setDraft("multimodalConcurrency", 50)
    })
    fireEvent.click(screen.getByTestId("settings-save-domain"))
    await waitFor(() => expect(mocks.saveMultimodalConfig).toHaveBeenCalledTimes(2))

    // 保存 storage 域：先测 startProjectFileSync 失败 + Tauri set_proxy_env "disabled (empty url)" + startScheduledImport
    fireEvent.click(document.querySelector<HTMLButtonElement>('[data-settings-category="network"]')!)
    mocks.startProjectFileSync.mockRejectedValueOnce(new Error("watch start boom"))
    mocks.invoke.mockResolvedValueOnce("disabled (empty url)")
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})

    fireEvent.click(screen.getByTestId("settings-save-domain"))
    await waitFor(() => expect(mocks.saveMaxHistoryMessages).toHaveBeenCalledTimes(1))
    expect(mocks.startProjectFileSync).toHaveBeenCalledTimes(1)
    expect(mocks.startScheduledImport).toHaveBeenCalledTimes(1)
    expect(mocks.toastError).toHaveBeenCalledWith("settings.proxyToast.emptyUrl")

    // 再测 storage 域：关闭 sourceWatch/scheduledImport + set_proxy_env "disabled (bad scheme)"
    act(() => {
      const setDraft = mocks.getLatestSetDraft()!
      setDraft("sourceWatchConfig", { ...mocks.defaultSourceWatch(), enabled: false })
      setDraft("scheduledImportEnabled", false)
    })
    mocks.invoke.mockResolvedValueOnce("disabled (bad scheme)")
    fireEvent.click(screen.getByTestId("settings-save-domain"))
    await waitFor(() => expect(mocks.stopProjectFileSync).toHaveBeenCalledTimes(1))
    expect(mocks.stopScheduledImport).toHaveBeenCalledTimes(1)
    expect(mocks.toastError).toHaveBeenCalledWith("settings.proxyToast.notApplied")

    // 再测 Tauri invoke 抛错
    mocks.invoke.mockRejectedValueOnce(new Error("ipc fail"))
    fireEvent.click(screen.getByTestId("settings-save-domain"))
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith("settings.proxyToast.applyFailed"))

    // 切到 interface 域：先保存同语言（不调 changeLanguage），再保存切换语言（调 changeLanguage + saveLanguage）
    fireEvent.click(document.querySelector<HTMLButtonElement>('[data-settings-category="interface"]')!)
    fireEvent.click(screen.getByTestId("settings-save-domain"))
    await waitFor(() => expect(mocks.saveUiFontSizeScale).toHaveBeenCalledTimes(1))
    expect(mocks.i18nObj.changeLanguage).not.toHaveBeenCalled()

    act(() => {
      mocks.getLatestSetDraft()!("uiLanguage", "en-US")
    })
    fireEvent.click(screen.getByTestId("settings-save-domain"))
    await waitFor(() => expect(mocks.saveLanguage).toHaveBeenCalledWith("en-US"))

    // 保存失败走 catch toast
    mocks.saveOutputLanguage.mockRejectedValueOnce(new Error("disk error"))
    fireEvent.click(screen.getByTestId("settings-save-domain"))
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith("settings.saveFailed"))

    // 卸载清除 savedTimerRef 与 setSettingsDraftDirty(false)
    unmount()
    expect(mocks.wikiState.setSettingsDraftDirty).toHaveBeenLastCalledWith(false)
    errSpy.mockRestore()
    warnSpy.mockRestore()
  })

  it("保存成功 2000ms 后自动清除已保存提示，且无项目时 storage 域不调用项目文件同步", async () => {
    vi.useFakeTimers()
    mocks.wikiState.project = null
    mocks.isTauri.mockReturnValue(false)

    render(<SettingsView />)
    fireEvent.click(document.querySelector<HTMLButtonElement>('[data-settings-category="network"]')!)
    await act(async () => {
      fireEvent.click(screen.getByTestId("settings-save-domain"))
      await Promise.resolve()
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10)
    })
    expect(screen.getByText("settings.saved")).toBeInTheDocument()
    expect(mocks.startProjectFileSync).not.toHaveBeenCalled()
    expect(mocks.saveScheduledImportConfig).not.toHaveBeenCalled()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2100)
    })
    expect(screen.getByText("settings.save")).toBeInTheDocument()
  })
})

// ── 2. SettingsWidgets ──────────────────────────────────────────────────────────

describe("settings-widgets", () => {
  it("parseClampedInt 与 SettingsSwitch 全属性及切换分支", () => {
    expect(parseClampedInt("42", 1, 100)).toBe(42)

    const onCheckedChange = vi.fn()
    const { rerender } = render(
      <SettingsSwitch
        checked={false}
        onCheckedChange={onCheckedChange}
        label="Enable feature"
        describedBy="desc-1"
        id="sw-1"
        data-testid="sw-test"
      />,
    )
    const sw = screen.getByTestId("sw-test")
    expect(sw).toHaveAttribute("aria-checked", "false")
    expect(sw).toHaveAttribute("aria-label", "Enable feature")
    fireEvent.click(sw)
    expect(onCheckedChange).toHaveBeenCalledWith(true)

    rerender(
      <SettingsSwitch
        checked={true}
        onCheckedChange={onCheckedChange}
        label="Ignored"
        labelledBy="heading-1"
        disabled
        data-testid="sw-test"
      />,
    )
    expect(sw).toHaveAttribute("aria-checked", "true")
    expect(sw).not.toHaveAttribute("aria-label")
    expect(sw).toHaveAttribute("aria-labelledby", "heading-1")
    expect(sw).toBeDisabled()
  })

  it("CommitNumberInput 覆盖 undefined/onClear/decimal/越界/聚焦保护/Enter/Escape/无效还原", () => {
    const onCommit = vi.fn()
    const onClear = vi.fn()

    const { rerender } = render(
      <CommitNumberInput
        value={undefined}
        min={1}
        max={10}
        onCommit={onCommit}
        onClear={onClear}
        data-testid="num-1"
      />,
    )
    const input = screen.getByTestId("num-1") as HTMLInputElement
    expect(input.value).toBe("")
    expect(input).toHaveAttribute("inputmode", "numeric")

    // value 已为 undefined 时清空不触发 onClear
    fireEvent.blur(input)
    expect(onClear).not.toHaveBeenCalled()

    // 聚焦编辑期间外部 value 变更不覆盖输入
    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: "99" } })
    expect(input).toHaveAttribute("aria-invalid", "true")
    rerender(
      <CommitNumberInput
        value={5}
        min={1}
        max={10}
        onCommit={onCommit}
        onClear={onClear}
        data-testid="num-1"
      />,
    )
    expect(input.value).toBe("99")

    // Escape 恢复为当前 shown (5)；非 Enter/Escape 按键无操作
    fireEvent.keyDown(input, { key: "a" })
    fireEvent.keyDown(input, { key: "Escape" })
    expect(input.value).toBe("5")

    // 同值 Enter 不触发 onCommit
    fireEvent.keyDown(input, { key: "Enter" })
    expect(onCommit).not.toHaveBeenCalled()

    // 改值后 Enter 触发夹值提交
    fireEvent.change(input, { target: { value: "12" } })
    fireEvent.keyDown(input, { key: "Enter" })
    expect(onCommit).toHaveBeenCalledWith(10)
    expect(input.value).toBe("10")

    // 非空 value 清空后 blur 调用 onClear
    fireEvent.change(input, { target: { value: "   " } })
    fireEvent.blur(input)
    expect(onClear).toHaveBeenCalledTimes(1)

    // 无 onClear + decimal 模式：清空/无效输入还原为原值，合法小数提交
    const onDecimalCommit = vi.fn()
    rerender(
      <CommitNumberInput
        value={2.5}
        min={0}
        max={5}
        decimal
        onCommit={onDecimalCommit}
        data-testid="num-1"
      />,
    )
    expect(input).toHaveAttribute("inputmode", "decimal")
    expect(input.value).toBe("2.5")
    fireEvent.change(input, { target: { value: "" } })
    fireEvent.blur(input)
    expect(input.value).toBe("2.5")
    fireEvent.change(input, { target: { value: "3.25" } })
    fireEvent.blur(input)
    expect(onDecimalCommit).toHaveBeenCalledWith(3.25)
  })

  it("CommitTextInput 覆盖防抖、debounceMs=0、聚焦保护、Enter、Escape、blur 与卸载清理", () => {
    vi.useFakeTimers()
    const onCommit = vi.fn()
    const { rerender, unmount } = render(
      <CommitTextInput value="init" onCommit={onCommit} data-testid="txt-1" />,
    )
    const input = screen.getByTestId("txt-1") as HTMLInputElement

    // 连续输入触发 clearTimer 与防抖提交
    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: "a" } })
    fireEvent.change(input, { target: { value: "ab" } })
    // 聚焦期间外部 prop 变更不覆写 text
    rerender(<CommitTextInput value="ext" onCommit={onCommit} data-testid="txt-1" />)
    expect(input.value).toBe("ab")

    act(() => {
      vi.advanceTimersByTime(400)
    })
    expect(onCommit).toHaveBeenCalledWith("ab")

    // blur 且未改变时不重复提交
    fireEvent.blur(input)
    expect(onCommit).toHaveBeenCalledTimes(1)

    // 失焦后外部 value 同步生效
    rerender(<CommitTextInput value="synced" onCommit={onCommit} data-testid="txt-1" />)
    expect(input.value).toBe("synced")

    // Enter 提交 + Escape 撤销
    fireEvent.change(input, { target: { value: "entered" } })
    fireEvent.keyDown(input, { key: "Enter" })
    expect(onCommit).toHaveBeenCalledWith("entered")

    fireEvent.change(input, { target: { value: "temp" } })
    fireEvent.keyDown(input, { key: "Escape" })
    expect(input.value).toBe("synced")

    // debounceMs=0 不启定时器，仅 blur 提交
    rerender(<CommitTextInput value="zero" onCommit={onCommit} debounceMs={0} data-testid="txt-1" />)
    fireEvent.change(input, { target: { value: "manual" } })
    act(() => {
      vi.advanceTimersByTime(1000)
    })
    expect(onCommit).not.toHaveBeenCalledWith("manual")
    fireEvent.blur(input)
    expect(onCommit).toHaveBeenCalledWith("manual")

    // 卸载时清理待执行防抖定时器
    rerender(<CommitTextInput value="bye" onCommit={onCommit} debounceMs={300} data-testid="txt-1" />)
    fireEvent.change(input, { target: { value: "pending" } })
    unmount()
    act(() => {
      vi.advanceTimersByTime(500)
    })
    expect(onCommit).not.toHaveBeenCalledWith("pending")
  })

  it("CommitCsvInput 与 CommitTextarea 全交互分支", () => {
    vi.useFakeTimers()
    const onCsvCommit = vi.fn()
    const { rerender, unmount } = render(
      <CommitCsvInput values={["a", "b"]} onCommit={onCsvCommit} data-testid="csv-1" />,
    )
    const csv = screen.getByTestId("csv-1") as HTMLInputElement
    expect(csv.value).toBe("a, b")

    // 聚焦期间外部 values 变化不覆写文本；防抖保留末尾逗号并解析中英文逗号
    fireEvent.focus(csv)
    fireEvent.change(csv, { target: { value: "a， b, c, " } })
    rerender(<CommitCsvInput values={["x"]} onCommit={onCsvCommit} data-testid="csv-1" />)
    expect(csv.value).toBe("a， b, c, ")

    act(() => {
      vi.advanceTimersByTime(400)
    })
    expect(onCsvCommit).toHaveBeenCalledWith(["a", "b", "c"])
    expect(csv.value).toBe("a， b, c, ") // 防抖提交 normalizeDisplay=false

    // blur 规范化显示，内容与上次相同不重复提交
    fireEvent.blur(csv)
    expect(csv.value).toBe("a, b, c")
    expect(onCsvCommit).toHaveBeenCalledTimes(1)

    // 失焦状态同步外部 values
    rerender(<CommitCsvInput values={["m", "n"]} onCommit={onCsvCommit} data-testid="csv-1" />)
    expect(csv.value).toBe("m, n")

    // Enter 提交 + Escape 还原 + debounceMs=0
    fireEvent.change(csv, { target: { value: "p, q" } })
    fireEvent.keyDown(csv, { key: "Enter" })
    expect(onCsvCommit).toHaveBeenCalledWith(["p", "q"])

    fireEvent.change(csv, { target: { value: "discard" } })
    fireEvent.keyDown(csv, { key: "Escape" })
    expect(csv.value).toBe("m, n")

    rerender(<CommitCsvInput values={["only"]} onCommit={onCsvCommit} debounceMs={0} data-testid="csv-1" />)
    fireEvent.change(csv, { target: { value: "one, two" } })
    act(() => {
      vi.advanceTimersByTime(1000)
    })
    expect(onCsvCommit).not.toHaveBeenCalledWith(["one", "two"])
    fireEvent.blur(csv)
    expect(onCsvCommit).toHaveBeenCalledWith(["one", "two"])
    unmount()

    // CommitTextarea
    const onAreaCommit = vi.fn()
    const areaView = render(
      <CommitTextarea value="line1" onCommit={onAreaCommit} data-testid="area-1" />,
    )
    const area = screen.getByTestId("area-1") as HTMLTextAreaElement
    expect(area.rows).toBe(2)

    fireEvent.focus(area)
    fireEvent.change(area, { target: { value: "line1" } })
    fireEvent.change(area, { target: { value: "line1\nline2" } })
    areaView.rerender(<CommitTextarea value="ext" onCommit={onAreaCommit} rows={4} data-testid="area-1" />)
    expect(area.value).toBe("line1\nline2")
    expect(area.rows).toBe(4)

    act(() => {
      vi.advanceTimersByTime(400)
    })
    expect(onAreaCommit).toHaveBeenCalledWith("line1\nline2")
    fireEvent.blur(area)
    expect(onAreaCommit).toHaveBeenCalledTimes(1)

    areaView.rerender(<CommitTextarea value="sync2" onCommit={onAreaCommit} debounceMs={0} data-testid="area-1" />)
    expect(area.value).toBe("sync2")
    fireEvent.change(area, { target: { value: "blur-val" } })
    act(() => {
      vi.advanceTimersByTime(600)
    })
    expect(onAreaCommit).not.toHaveBeenCalledWith("blur-val")
    fireEvent.blur(area)
    expect(onAreaCommit).toHaveBeenCalledWith("blur-val")
    areaView.unmount()
  })
})

// ── 3. ExternalControlTrustedRootsCard ──────────────────────────────────────────

describe("ExternalControlTrustedRootsCard", () => {
  it("loadEnabled=false 不触发加载；加载成功/非数组/失败与卸载竞态全覆盖", async () => {
    const { rerender, unmount } = render(<ExternalControlTrustedRootsCard loadEnabled={false} />)
    expect(mocks.getTrustedWorkspaceRoots).not.toHaveBeenCalled()
    expect(screen.getByTestId("trusted-roots-empty")).toBeInTheDocument()

    // 启用加载并观察 loading 态与非数组返回降级为空列表
    const loadDeferred = createDeferred<string[]>()
    mocks.getTrustedWorkspaceRoots.mockReturnValueOnce(loadDeferred.promise)
    rerender(<ExternalControlTrustedRootsCard loadEnabled={true} />)
    expect(screen.getByTestId("trusted-roots-loading")).toBeInTheDocument()

    await act(async () => {
      loadDeferred.resolve(null as unknown as string[])
      await loadDeferred.promise
    })
    expect(screen.getByTestId("trusted-roots-empty")).toBeInTheDocument()
    unmount()

    // 加载失败显示 alert
    mocks.getTrustedWorkspaceRoots.mockRejectedValueOnce(new Error("ipc offline"))
    const viewErr = render(<ExternalControlTrustedRootsCard />)
    await waitFor(() => expect(screen.getByTestId("trusted-roots-error")).toHaveTextContent("ipc offline"))
    viewErr.unmount()

    // 卸载后 resolve 与 reject 均静默丢弃
    const dRes = createDeferred<string[]>()
    mocks.getTrustedWorkspaceRoots.mockReturnValueOnce(dRes.promise)
    const v1 = render(<ExternalControlTrustedRootsCard />)
    v1.unmount()
    dRes.resolve(["D:/Novels"])

    const dRej = createDeferred<string[]>()
    mocks.getTrustedWorkspaceRoots.mockReturnValueOnce(dRej.promise)
    const v2 = render(<ExternalControlTrustedRootsCard />)
    v2.unmount()
    dRej.reject(new Error("late err"))
    await Promise.resolve()
  })

  it("手动添加、校验错误、浏览选择、删除二次确认与卸载竞态全覆盖", async () => {
    mocks.getTrustedWorkspaceRoots.mockResolvedValueOnce(["D:/Novels"])
    const mainView = render(<ExternalControlTrustedRootsCard />)
    await waitFor(() => expect(screen.getByTestId("trusted-root-path-0")).toHaveTextContent("D:/Novels"))

    const input = screen.getByTestId("trusted-roots-input")
    const addBtn = screen.getByTestId("trusted-roots-add")
    const browseBtn = screen.getByTestId("trusted-roots-browse")

    // 空输入与非法路径校验
    fireEvent.click(addBtn)
    expect(screen.getByTestId("trusted-roots-error")).toHaveTextContent("Please enter a directory path")

    fireEvent.change(input, { target: { value: "relative/path" } })
    fireEvent.click(addBtn)
    expect(screen.getByTestId("trusted-roots-error")).toHaveTextContent("non-root absolute directory")

    // 合法添加成功（含两端空格与进行中按钮文案）
    const addDeferred = createDeferred<string[]>()
    mocks.addTrustedWorkspaceRoot.mockReturnValueOnce(addDeferred.promise)
    fireEvent.change(input, { target: { value: "  D:/Stories  " } })
    fireEvent.click(addBtn)
    expect(addBtn).toHaveTextContent("Adding...")
    // busy 期间强行调用 browse 覆盖 if (busy) return
    ;(browseBtn as HTMLButtonElement).disabled = false
    fireEvent.click(browseBtn)
    expect(mocks.pickDirectory).not.toHaveBeenCalled()

    await act(async () => {
      addDeferred.resolve(["D:/Novels", "D:/Stories"])
      await addDeferred.promise
    })
    expect(screen.getByTestId("trusted-root-path-1")).toHaveTextContent("D:/Stories")

    // 添加返回非数组与添加抛错
    mocks.addTrustedWorkspaceRoot.mockResolvedValueOnce(null as unknown as string[])
    fireEvent.change(input, { target: { value: "D:/Fallback" } })
    fireEvent.click(addBtn)
    await waitFor(() => expect(screen.getByTestId("trusted-roots-empty")).toBeInTheDocument())

    mocks.addTrustedWorkspaceRoot.mockRejectedValueOnce(new Error("add boom"))
    fireEvent.change(input, { target: { value: "D:/Fail" } })
    fireEvent.click(addBtn)
    await waitFor(() => expect(screen.getByTestId("trusted-roots-error")).toHaveTextContent("add boom"))

    // 浏览：取消返回 null、抛错、选中后自动添加
    mocks.pickDirectory.mockResolvedValueOnce(null)
    fireEvent.click(browseBtn)
    await waitFor(() => expect(mocks.pickDirectory).toHaveBeenCalledTimes(1))

    mocks.pickDirectory.mockRejectedValueOnce(new Error("dialog failed"))
    fireEvent.click(browseBtn)
    await waitFor(() => expect(screen.getByTestId("trusted-roots-error")).toHaveTextContent("dialog failed"))

    mocks.pickDirectory.mockResolvedValueOnce("D:/Picked")
    mocks.addTrustedWorkspaceRoot.mockResolvedValueOnce(["D:/Picked"])
    fireEvent.click(browseBtn)
    await waitFor(() => expect(screen.getByTestId("trusted-root-path-0")).toHaveTextContent("D:/Picked"))

    // 删除：点移除 -> 点取消 -> 再点移除 -> 点确认失败 -> 再点确认成功（含非数组）
    fireEvent.click(screen.getByTestId("trusted-root-remove-0"))
    fireEvent.click(screen.getByTestId("trusted-root-remove-cancel-0"))
    expect(screen.getByTestId("trusted-root-remove-0")).toBeInTheDocument()

    fireEvent.click(screen.getByTestId("trusted-root-remove-0"))
    mocks.removeTrustedWorkspaceRoot.mockRejectedValueOnce(new Error("rm boom"))
    fireEvent.click(screen.getByTestId("trusted-root-remove-confirm-0"))
    await waitFor(() => expect(screen.getByTestId("trusted-roots-error")).toHaveTextContent("rm boom"))

    mocks.removeTrustedWorkspaceRoot.mockResolvedValueOnce(null as unknown as string[])
    fireEvent.click(screen.getByTestId("trusted-root-remove-confirm-0"))
    await waitFor(() => expect(screen.getByTestId("trusted-roots-empty")).toBeInTheDocument())
    mainView.unmount()

    // 各异步操作在卸载后 resolve/reject 静默返回
    const dAddOk = createDeferred<string[]>()
    mocks.addTrustedWorkspaceRoot.mockReturnValueOnce(dAddOk.promise)
    const u1 = render(<ExternalControlTrustedRootsCard loadEnabled={false} />)
    fireEvent.change(u1.getByTestId("trusted-roots-input"), { target: { value: "D:/U1" } })
    fireEvent.click(u1.getByTestId("trusted-roots-add"))
    u1.unmount()
    dAddOk.resolve(["D:/U1"])

    const dAddErr = createDeferred<string[]>()
    mocks.addTrustedWorkspaceRoot.mockReturnValueOnce(dAddErr.promise)
    const u2 = render(<ExternalControlTrustedRootsCard loadEnabled={false} />)
    fireEvent.change(u2.getByTestId("trusted-roots-input"), { target: { value: "D:/U2" } })
    fireEvent.click(u2.getByTestId("trusted-roots-add"))
    u2.unmount()
    dAddErr.reject(new Error("late add err"))

    const dPickErr = createDeferred<string | null>()
    mocks.pickDirectory.mockReturnValueOnce(dPickErr.promise)
    const u3 = render(<ExternalControlTrustedRootsCard loadEnabled={false} />)
    fireEvent.click(u3.getByTestId("trusted-roots-browse"))
    u3.unmount()
    dPickErr.reject(new Error("late pick err"))

    const dRmOk = createDeferred<string[]>()
    mocks.getTrustedWorkspaceRoots.mockResolvedValueOnce(["D:/R1"])
    mocks.removeTrustedWorkspaceRoot.mockReturnValueOnce(dRmOk.promise)
    const u4 = render(<ExternalControlTrustedRootsCard />)
    await waitFor(() => expect(u4.getByTestId("trusted-root-remove-0")).toBeInTheDocument())
    fireEvent.click(u4.getByTestId("trusted-root-remove-0"))
    fireEvent.click(u4.getByTestId("trusted-root-remove-confirm-0"))
    u4.unmount()
    dRmOk.resolve([])

    const dRmErr = createDeferred<string[]>()
    mocks.getTrustedWorkspaceRoots.mockResolvedValueOnce(["D:/R2"])
    mocks.removeTrustedWorkspaceRoot.mockReturnValueOnce(dRmErr.promise)
    const u5 = render(<ExternalControlTrustedRootsCard />)
    await waitFor(() => expect(u5.getByTestId("trusted-root-remove-0")).toBeInTheDocument())
    fireEvent.click(u5.getByTestId("trusted-root-remove-0"))
    fireEvent.click(u5.getByTestId("trusted-root-remove-confirm-0"))
    u5.unmount()
    dRmErr.reject(new Error("late rm err"))
    await Promise.resolve()
  })
})

// ── 4. McpServerOverridesSection ────────────────────────────────────────────────

describe("McpServerOverridesSection", () => {
  it("空列表、已持久化列表、编辑回填、全字段保存、空覆写保存、清除重置与错误处理全覆盖", async () => {
    const onUpdated = vi.fn()
    const { rerender } = render(
      <McpServerOverridesSection projectPath="E:/Book" servers={{}} onUpdated={onUpdated} />,
    )
    expect(screen.getByTestId("mcp-override-empty")).toBeInTheDocument()

    // 空 serverId 保存报校验错误
    fireEvent.click(screen.getByTestId("mcp-override-save"))
    expect(screen.getByTestId("mcp-override-status")).toHaveAttribute("data-status", "error")
    expect(screen.getByTestId("mcp-override-status")).toHaveTextContent("mcp.transport.override.needServerId")

    // 传入包含完整字段与仅继承字段的两条覆写
    const servers: Record<string, ServerTransportOverride> = {
      srvFull: {
        transport: "http",
        allow_http: true,
        allow_loopback: true,
        allow_plaintext_http: true,
        endpoint: "http://127.0.0.1:9000",
      },
      srvMinimal: {},
    }
    rerender(<McpServerOverridesSection projectPath="E:/Book" servers={servers} onUpdated={onUpdated} />)
    expect(screen.getByTestId("mcp-override-list")).toBeInTheDocument()
    expect(screen.getByTestId("mcp-override-row-srvFull")).toHaveTextContent("http · allow_http · loopback · http · http://127.0.0.1:9000")
    expect(screen.getByTestId("mcp-override-row-srvMinimal")).toHaveTextContent("mcp.transport.override.inherit")

    // 点击编辑回填 srvMinimal（覆盖 ?? "" 与 false 分支）再回填 srvFull
    fireEvent.click(screen.getByTestId("mcp-override-edit-srvMinimal"))
    expect(screen.getByTestId("mcp-override-server-id")).toHaveValue("srvMinimal")
    expect(screen.getByTestId("mcp-override-transport")).toHaveValue("")
    expect(screen.getByTestId("mcp-override-endpoint")).toHaveValue("")
    expect(screen.getByTestId("mcp-override-allow-http")).not.toBeChecked()

    fireEvent.click(screen.getByTestId("mcp-override-edit-srvFull"))
    expect(screen.getByTestId("mcp-override-server-id")).toHaveValue("srvFull")
    expect(screen.getByTestId("mcp-override-transport")).toHaveValue("http")
    expect(screen.getByTestId("mcp-override-endpoint")).toHaveValue("http://127.0.0.1:9000")
    expect(screen.getByTestId("mcp-override-allow-http")).toBeChecked()
    expect(screen.getByTestId("mcp-override-allow-loopback")).toBeChecked()
    expect(screen.getByTestId("mcp-override-allow-plaintext")).toBeChecked()

    // 保存全部勾选项
    fireEvent.click(screen.getByTestId("mcp-override-save"))
    await waitFor(() => expect(screen.getByTestId("mcp-override-status")).toHaveAttribute("data-status", "ok"))
    expect(mocks.setServerTransportOverride).toHaveBeenLastCalledWith("E:/Book", "srvFull", {
      transport: "http",
      allow_http: true,
      allow_loopback: true,
      allow_plaintext_http: true,
      endpoint: "http://127.0.0.1:9000",
    })
    expect(onUpdated).toHaveBeenCalledTimes(1)

    // 修改全部表单控件为空覆写并保存
    fireEvent.change(screen.getByTestId("mcp-override-server-id"), { target: { value: " srvEmpty " } })
    fireEvent.change(screen.getByTestId("mcp-override-transport"), { target: { value: "" } })
    fireEvent.change(screen.getByTestId("mcp-override-endpoint"), { target: { value: "   " } })
    fireEvent.click(screen.getByTestId("mcp-override-allow-http"))
    fireEvent.click(screen.getByTestId("mcp-override-allow-loopback"))
    fireEvent.click(screen.getByTestId("mcp-override-allow-plaintext"))
    fireEvent.click(screen.getByTestId("mcp-override-save"))
    await waitFor(() => expect(mocks.setServerTransportOverride).toHaveBeenLastCalledWith("E:/Book", "srvEmpty", {}))

    // 保存抛错
    mocks.setServerTransportOverride.mockRejectedValueOnce(new Error("save override fail"))
    fireEvent.click(screen.getByTestId("mcp-override-save"))
    await waitFor(() => expect(screen.getByTestId("mcp-override-status")).toHaveTextContent("save override fail"))

    // 清除不匹配当前表单的条目 -> 保留表单
    fireEvent.click(screen.getByTestId("mcp-override-clear-srvMinimal"))
    await waitFor(() => expect(screen.getByTestId("mcp-override-status")).toHaveAttribute("data-status", "ok"))
    expect(screen.getByTestId("mcp-override-server-id")).toHaveValue(" srvEmpty ")

    // 清除匹配当前表单的条目 -> 重置表单所有字段
    fireEvent.click(screen.getByTestId("mcp-override-edit-srvFull"))
    fireEvent.click(screen.getByTestId("mcp-override-clear-srvFull"))
    await waitFor(() => expect(screen.getByTestId("mcp-override-server-id")).toHaveValue(""))
    expect(screen.getByTestId("mcp-override-allow-http")).not.toBeChecked()

    // 清除抛错
    mocks.setServerTransportOverride.mockRejectedValueOnce(new Error("clear fail"))
    fireEvent.click(screen.getByTestId("mcp-override-clear-srvFull"))
    await waitFor(() => expect(screen.getByTestId("mcp-override-status")).toHaveTextContent("clear fail"))
  })
})

// ── 5. McpRemoteCredentialControl ───────────────────────────────────────────────

describe("McpRemoteCredentialControl", () => {
  it("空 serverId、凭据探测（成功/失败/切换竞态/卸载竞态）、保存、清除、错误与防御守卫全覆盖", async () => {
    const onCredentialChange = vi.fn()

    // 空 serverId 不发起探测，控件禁用；同时覆盖防御守卫（!trimmedServerId）
    const { rerender, unmount } = render(
      <McpRemoteCredentialControl serverId="   " onCredentialChange={onCredentialChange} />,
    )
    expect(mocks.hasRemoteCredential).not.toHaveBeenCalled()
    expect(screen.getByTestId("mcp-remote-credential-status")).toHaveTextContent("mcp.transport.credential.absent")
    const saveBtn = screen.getByTestId("mcp-remote-credential-save") as HTMLButtonElement
    const clearBtn = screen.getByTestId("mcp-remote-credential-clear") as HTMLButtonElement
    expect(saveBtn).toBeDisabled()
    expect(clearBtn).toBeDisabled()
    await act(async () => {
      mocks.buttonHandlers.get("mcp-remote-credential-save")?.()
    })
    expect(screen.getByTestId("mcp-remote-credential-notice")).toHaveAttribute("role", "alert")
    expect(screen.getByTestId("mcp-remote-credential-notice")).toHaveTextContent("mcp.transport.credential.needServerId")
    await act(async () => {
      mocks.buttonHandlers.get("mcp-remote-credential-clear")?.()
    })
    expect(screen.getByTestId("mcp-remote-credential-notice")).toHaveTextContent("mcp.transport.credential.needServerId")

    // 切换到有效 serverId，先测切换时的过期探测被丢弃（resolve & reject 两条）
    const staleOk = createDeferred<boolean>()
    mocks.hasRemoteCredential.mockReturnValueOnce(staleOk.promise)
    rerender(<McpRemoteCredentialControl serverId="srv-1" idPrefix="custom" onCredentialChange={onCredentialChange} />)

    const staleErr = createDeferred<boolean>()
    mocks.hasRemoteCredential.mockReturnValueOnce(staleErr.promise)
    rerender(<McpRemoteCredentialControl serverId="srv-2" idPrefix="custom" onCredentialChange={onCredentialChange} />)

    mocks.hasRemoteCredential.mockResolvedValueOnce(true)
    rerender(<McpRemoteCredentialControl serverId="srv-3" idPrefix="custom" onCredentialChange={onCredentialChange} />)
    await waitFor(() =>
      expect(screen.getByTestId("custom-credential-status")).toHaveTextContent("mcp.transport.credential.present"),
    )
    staleOk.resolve(false)
    staleErr.reject(new Error("stale probe err"))
    await Promise.resolve()
    expect(screen.getByTestId("custom-credential-status")).toHaveTextContent("mcp.transport.credential.present")

    // 探测失败回退为 absent
    mocks.hasRemoteCredential.mockRejectedValueOnce(new Error("probe fail"))
    rerender(<McpRemoteCredentialControl serverId="srv-4" idPrefix="custom" onCredentialChange={onCredentialChange} />)
    await waitFor(() =>
      expect(screen.getByTestId("custom-credential-status")).toHaveTextContent("mcp.transport.credential.absent"),
    )

    // 空 token 下覆盖 handleSave 的 !token 防御守卫
    const cSaveBtn = screen.getByTestId("custom-credential-save") as HTMLButtonElement
    const cClearBtn = screen.getByTestId("custom-credential-clear") as HTMLButtonElement
    await act(async () => {
      mocks.buttonHandlers.get("custom-credential-save")?.()
    })
    expect(mocks.setRemoteCredential).not.toHaveBeenCalled()

    // 正常保存 token，验证保存期间控件禁用及 busy 守卫
    const saveDeferred = createDeferred<boolean>()
    mocks.setRemoteCredential.mockReturnValueOnce(saveDeferred.promise)
    const input = document.getElementById("custom-credential-input") as HTMLInputElement
    fireEvent.change(input, { target: { value: "  secret-tok  " } })
    fireEvent.click(cSaveBtn)
    expect(mocks.setRemoteCredential).toHaveBeenCalledWith("srv-4", "secret-tok")
    expect(cSaveBtn).toBeDisabled()
    expect(cClearBtn).toBeDisabled()
    await act(async () => {
      mocks.buttonHandlers.get("custom-credential-save")?.()
      mocks.buttonHandlers.get("custom-credential-clear")?.()
    })
    expect(mocks.setRemoteCredential).toHaveBeenCalledTimes(1)
    expect(mocks.deleteRemoteCredential).not.toHaveBeenCalled()

    await act(async () => {
      saveDeferred.resolve(true)
      await saveDeferred.promise
    })
    expect(screen.getByTestId("custom-credential-status")).toHaveTextContent("mcp.transport.credential.present")
    expect(screen.getByTestId("custom-credential-notice")).toHaveAttribute("role", "status")
    expect(onCredentialChange).toHaveBeenCalledWith(true)

    // 保存失败显示 alert
    mocks.setRemoteCredential.mockRejectedValueOnce(new Error("keyring locked"))
    fireEvent.change(input, { target: { value: "tok-2" } })
    fireEvent.click(cSaveBtn)
    await waitFor(() => expect(screen.getByTestId("custom-credential-notice")).toHaveAttribute("role", "alert"))

    // 清除成功与清除失败
    mocks.deleteRemoteCredential.mockRejectedValueOnce(new Error("delete err"))
    fireEvent.click(cClearBtn)
    await waitFor(() => expect(screen.getByTestId("custom-credential-notice")).toHaveAttribute("role", "alert"))

    mocks.deleteRemoteCredential.mockResolvedValueOnce(true)
    fireEvent.click(cClearBtn)
    await waitFor(() =>
      expect(screen.getByTestId("custom-credential-status")).toHaveTextContent("mcp.transport.credential.absent"),
    )
    expect(onCredentialChange).toHaveBeenCalledWith(false)
    unmount()

    // 卸载期间保存/清除完成或报错不更新状态
    const dSaveUnmount = createDeferred<boolean>()
    mocks.hasRemoteCredential.mockResolvedValueOnce(false)
    mocks.setRemoteCredential.mockReturnValueOnce(dSaveUnmount.promise)
    const v1 = render(<McpRemoteCredentialControl serverId="srv-u1" />)
    fireEvent.change(document.getElementById("mcp-remote-credential-input")!, { target: { value: "abc" } })
    fireEvent.click(v1.getByTestId("mcp-remote-credential-save"))
    v1.unmount()
    dSaveUnmount.resolve(true)

    const dSaveUnmountErr = createDeferred<boolean>()
    mocks.hasRemoteCredential.mockResolvedValueOnce(false)
    mocks.setRemoteCredential.mockReturnValueOnce(dSaveUnmountErr.promise)
    const v2 = render(<McpRemoteCredentialControl serverId="srv-u2" />)
    fireEvent.change(document.getElementById("mcp-remote-credential-input")!, { target: { value: "abc" } })
    fireEvent.click(v2.getByTestId("mcp-remote-credential-save"))
    v2.unmount()
    dSaveUnmountErr.reject(new Error("late save err"))
    await Promise.resolve()
  })
})
