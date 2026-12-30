import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { LlmConfig, ScheduledImportConfig } from "@/stores/wiki-store"
import type { WikiProject } from "@/types/wiki"

/**
 * Coverage for the application composition root (startup orchestration).
 * Every dependency is mocked; the store accessors return the shared hoisted
 * state objects so tests can both pre-seed state and assert mutations.
 */

const mocks = vi.hoisted(() => {
  const wikiState: Record<string, unknown> = {
    llmConfig: null,
    offlineMode: false,
    scheduledImportConfig: null,
    setTheme: vi.fn(),
    setLlmConfig: vi.fn(),
    setAiChatModel: vi.fn(),
    setDefaultLlmModel: vi.fn(),
    setProviderConfigs: vi.fn(),
    setActivePresetId: vi.fn(),
    setEmbeddingConfig: vi.fn(),
    setProxyConfig: vi.fn(),
    setNovelMode: vi.fn(),
    setRevisionFeedbackWindowConfig: vi.fn(),
    setProject: vi.fn(),
    clearTransientTaskState: vi.fn(),
    setNovelConfig: vi.fn(),
    setAiWorkflowMode: vi.fn(),
    setSelectedFile: vi.fn(),
    setActiveView: vi.fn(),
    bumpDataVersion: vi.fn(),
    setScheduledImportConfig: vi.fn(),
    setFileTree: vi.fn(),
    setChatExpanded: vi.fn(),
    setSourceWatchConfig: vi.fn(),
  }
  const chatState = {
    setMaxHistoryMessages: vi.fn(),
    setConversations: vi.fn(),
    setMessages: vi.fn(),
    setActiveConversation: vi.fn(),
  }
  const reviewState = {
    setItems: vi.fn(),
    clearNovelReviewEntries: vi.fn(),
  }
  const bookAnalysisState = {
    hydrateTasks: vi.fn(),
  }
  return {
    wikiState,
    chatState,
    reviewState,
    bookAnalysisState,
    changeLanguage: vi.fn(),
    isTauri: vi.fn(),
    listDirectory: vi.fn(),
    openProject: vi.fn(),
    loadTheme: vi.fn(),
    loadLlmConfig: vi.fn(),
    loadAiChatModel: vi.fn(),
    loadDefaultLlmModel: vi.fn(),
    loadProviderConfigs: vi.fn(),
    loadActivePresetId: vi.fn(),
    loadEmbeddingConfig: vi.fn(),
    loadProxyConfig: vi.fn(),
    loadLanguage: vi.fn(),
    loadNovelMode: vi.fn(),
    loadMaxHistoryMessages: vi.fn(),
    loadRevisionFeedbackWindowConfig: vi.fn(),
    getLastProject: vi.fn(),
    saveLastProject: vi.fn(),
    loadNovelConfig: vi.fn(),
    loadAiWorkflowMode: vi.fn(),
    loadScheduledImportConfig: vi.fn(),
    loadSourceWatchConfig: vi.fn(),
    saveLlmConfig: vi.fn(),
    saveProviderConfigs: vi.fn(),
    saveActivePresetId: vi.fn(),
    migratePlaintextApiKeys: vi.fn(),
    loadReviewItems: vi.fn(),
    loadChatHistory: vi.fn(),
    checkForAppUpdate: vi.fn(),
    initAnalytics: vi.fn(),
    syncAirGapModeToRust: vi.fn(async () => {}),
    getRustAirGapMode: vi.fn(async () => false),
    restoreIngestQueue: vi.fn(),
    hydrateChat: vi.fn(),
    resetProjectState: vi.fn(),
    LLM_PRESETS: [{ id: "claude-code" }] as Array<{ id: string }>,
    resolveConfig: vi.fn(),
    loadEnvLlmDefault: vi.fn(),
    loadNovelSessionStatus: vi.fn(),
    markSessionInterrupted: vi.fn(async () => null),
    applyAntiAiTelemetryConsentOnProjectOpen: vi.fn(),
    shutdownAntiAiTelemetrySink: vi.fn(),
    createDirectory: vi.fn(),
    setMetricsFilePath: vi.fn(),
    flushMetrics: vi.fn(),
    setContinuityMetricsFilePath: vi.fn(),
    flushContinuityMetrics: vi.fn(),
    applyTheme: vi.fn(),
    restoreDedupQueue: vi.fn(),
    startScheduledImport: vi.fn(),
    startProjectFileSync: vi.fn(),
    stopProjectFileSync: vi.fn(),
    startWikiFtsRetryScheduler: vi.fn(() => () => {}),
    stopWikiFtsRetryScheduler: vi.fn(),
    loadTaskSummaries: vi.fn(),
    attachTaskPersistence: vi.fn(),
    activateCanonDualMigration: vi.fn(async () => ({ activated: false, reason: "already_dual" })),
    cleanupStaleProjectsAndConfigs: vi.fn(async () => ({ prunedProjectIds: [], prunedConfigKeys: [] })),
    reconcileStartupVectorsOnOpen: vi.fn(async () => ({
      deleted_pages: [],
      missing_pages: [],
      unchanged_pages: [],
      failed_pages: [],
      drifted: 0,
      pending_consumed: 0,
      skipped: false,
    })),
  }
})

vi.mock("@/i18n", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/i18n")>()
  return {
    ...actual, default: { changeLanguage: mocks.changeLanguage } 
  }
})
vi.mock("@/stores/wiki-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/wiki-store")>()
  return {
    ...actual, useWikiStore: { getState: () => mocks.wikiState } 
  }
})
vi.mock("@/stores/review-store", () => ({ useReviewStore: { getState: () => mocks.reviewState } }))
vi.mock("@/stores/chat-store", () => ({ useChatStore: { getState: () => mocks.chatState } }))
vi.mock("@/lib/platform", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/platform")>()
  return {
    ...actual, isTauri: mocks.isTauri 
  }
})
vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
      listDirectory: mocks.listDirectory,
      openProject: mocks.openProject,
      createDirectory: mocks.createDirectory,
    
  }
})
vi.mock("@/lib/project-store", () => ({
  getLastProject: mocks.getLastProject,
  saveLastProject: mocks.saveLastProject,
  loadLlmConfig: mocks.loadLlmConfig,
  loadAiChatModel: mocks.loadAiChatModel,
  loadDefaultLlmModel: mocks.loadDefaultLlmModel,
  loadLanguage: mocks.loadLanguage,
  loadEmbeddingConfig: mocks.loadEmbeddingConfig,
  loadProviderConfigs: mocks.loadProviderConfigs,
  loadActivePresetId: mocks.loadActivePresetId,
  loadProxyConfig: mocks.loadProxyConfig,
  loadScheduledImportConfig: mocks.loadScheduledImportConfig,
  loadSourceWatchConfig: mocks.loadSourceWatchConfig,
  loadNovelMode: mocks.loadNovelMode,
  loadNovelConfig: mocks.loadNovelConfig,
  loadAiWorkflowMode: mocks.loadAiWorkflowMode,
  loadRevisionFeedbackWindowConfig: mocks.loadRevisionFeedbackWindowConfig,
  loadTheme: mocks.loadTheme,
  loadMaxHistoryMessages: mocks.loadMaxHistoryMessages,
  saveLlmConfig: mocks.saveLlmConfig,
  saveProviderConfigs: mocks.saveProviderConfigs,
  saveActivePresetId: mocks.saveActivePresetId,
  migratePlaintextApiKeys: mocks.migratePlaintextApiKeys,
}))
vi.mock("@/lib/persist", () => ({
  loadReviewItems: mocks.loadReviewItems,
  loadChatHistory: mocks.loadChatHistory,
}))
vi.mock("@/lib/app-updater", () => ({ checkForAppUpdate: mocks.checkForAppUpdate }))
vi.mock("@/lib/analytics", () => ({ initAnalytics: mocks.initAnalytics }))
vi.mock("@/lib/privacy-consent", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/privacy-consent")>()
  return {
    ...actual,
    syncAirGapModeToRust: mocks.syncAirGapModeToRust,
  }
})
vi.mock("@/lib/tauri-fetch", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri-fetch")>()
  return {
    ...actual,
    getRustAirGapMode: mocks.getRustAirGapMode,
  }
})
vi.mock("@/lib/ingest-queue", () => ({ restoreQueue: mocks.restoreIngestQueue }))
vi.mock("@/lib/chat/resume", () => ({
  hydrateChatHistoryWithInterruptedDeepChapter: mocks.hydrateChat,
}))
vi.mock("@/lib/reset-project-state", () => ({ resetProjectState: mocks.resetProjectState }))
vi.mock("@/lib/llm-config/llm-presets", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/llm-config/llm-presets")>()
  return {
    ...actual, LLM_PRESETS: mocks.LLM_PRESETS 
  }
})
vi.mock("@/lib/llm-config/preset-resolver", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/llm-config/preset-resolver")>()
  return {
    ...actual,
      resolveConfig: mocks.resolveConfig,
      hasAnthropicApiKey: () => false,
    
  }
})
vi.mock("@/lib/env-llm-defaults", () => ({ loadEnvLlmDefault: mocks.loadEnvLlmDefault }))
vi.mock("@/lib/novel/novel-session-status", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/novel-session-status")>()
  return {
    ...actual, loadNovelSessionStatus: mocks.loadNovelSessionStatus,
    markSessionInterrupted: mocks.markSessionInterrupted 
  }
})
vi.mock("@/lib/novel/de-ai/anti-ai-telemetry-wiring", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/de-ai/anti-ai-telemetry-wiring")>()
  return {
    ...actual, applyAntiAiTelemetryConsentOnProjectOpen: mocks.applyAntiAiTelemetryConsentOnProjectOpen 
  }
})
vi.mock("@/lib/novel/de-ai/anti-ai-telemetry-sink", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/de-ai/anti-ai-telemetry-sink")>()
  return {
    ...actual, shutdownAntiAiTelemetrySink: mocks.shutdownAntiAiTelemetrySink 
  }
})
vi.mock("@/lib/novel/canon/canon-backfill", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/canon/canon-backfill")>()
  return {
    ...actual,
    activateCanonDualMigration: mocks.activateCanonDualMigration,
  }
})
vi.mock("@/lib/novel/canon", () => ({
  activateCanonDualMigration: mocks.activateCanonDualMigration,
}))
vi.mock("@/lib/llm-metrics", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/llm-metrics")>()
  return {
    ...actual,
      setMetricsFilePath: mocks.setMetricsFilePath,
      flushMetrics: mocks.flushMetrics,
      setContinuityMetricsFilePath: mocks.setContinuityMetricsFilePath,
      flushContinuityMetrics: mocks.flushContinuityMetrics,
    
  }
})
vi.mock("@/lib/theme-utils", () => ({ applyTheme: mocks.applyTheme }))
vi.mock("@/lib/dedup-queue", () => ({ restoreQueue: mocks.restoreDedupQueue }))
vi.mock("@/lib/scheduled-import", () => ({ startScheduledImport: mocks.startScheduledImport }))
vi.mock("@/lib/project-file-sync", () => ({
  startProjectFileSync: mocks.startProjectFileSync,
  stopProjectFileSync: mocks.stopProjectFileSync,
}))
vi.mock("@/lib/wiki-fts-sync", () => ({
  startWikiFtsRetryScheduler: mocks.startWikiFtsRetryScheduler,
  stopWikiFtsRetryScheduler: mocks.stopWikiFtsRetryScheduler,
}))
vi.mock("@/lib/novel/book-analysis/task-persistence", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/book-analysis/task-persistence")>()
  return {
    ...actual,
      loadTaskSummaries: mocks.loadTaskSummaries,
      attachTaskPersistence: mocks.attachTaskPersistence,
    
  }
})
vi.mock("@/stores/book-analysis-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/book-analysis-store")>()
  return {
    ...actual,
      useBookAnalysisStore: { getState: () => mocks.bookAnalysisState },
    
  }
})

vi.mock("@/lib/project-config-gc", () => ({
  cleanupStaleProjectsAndConfigs: mocks.cleanupStaleProjectsAndConfigs,
}))
vi.mock("@/lib/embedding", () => ({
  reconcileStartupVectorsOnOpen: mocks.reconcileStartupVectorsOnOpen,
}))

import { hydrateProjectOnOpen, initializeApp, waitForBackgroundProjectHydration } from "./composition-root"
import { runRegisteredProjectResetCallbacks } from "@/lib/project-reset-registry"

function llmConfig(overrides: Partial<LlmConfig> = {}): LlmConfig {
  return {
    provider: "anthropic",
    apiKey: "sk-test",
    model: "claude-opus-4-1",
    ollamaUrl: "",
    customEndpoint: "",
    maxContextSize: 128000,
    apiMode: "chat_completions",
    reasoning: { mode: "off" },
    ...overrides,
  }
}

const proj: WikiProject = {
  id: "proj-1",
  name: "Test Project",
  path: "C:/projects/test",
} as WikiProject

const flushDynamicImports = async () => {
  await waitForBackgroundProjectHydration()
  await new Promise((r) => setTimeout(r, 0))
  await new Promise((r) => setTimeout(r, 0))
}

beforeEach(() => {
  vi.resetAllMocks()
  mocks.wikiState.llmConfig = null
  mocks.wikiState.offlineMode = false
  mocks.wikiState.novelMode = undefined
  mocks.wikiState.scheduledImportConfig = null
  mocks.isTauri.mockReturnValue(false)
  mocks.syncAirGapModeToRust.mockResolvedValue(undefined)
  mocks.getRustAirGapMode.mockResolvedValue(false)
  mocks.loadTaskSummaries.mockResolvedValue([])
  mocks.attachTaskPersistence.mockReturnValue(() => {})
  mocks.reconcileStartupVectorsOnOpen.mockResolvedValue({
    deleted_pages: [],
    missing_pages: [],
    unchanged_pages: [],
    failed_pages: [],
    drifted: 0,
    pending_consumed: 0,
    skipped: false,
  })
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe("initializeApp", () => {
  it("loads all persisted configuration into the stores", async () => {
    const savedConfig = llmConfig({ model: "claude-sonnet-4-5" })
    const savedProviders = { anthropic: { apiKey: "sk-1" }, "claude-code": { apiKey: "sk-2" } }
    const resolved = llmConfig({ model: "claude-opus-4-1" })
    const rfw = { windowSize: 3, enabled: true }
    mocks.loadTheme.mockResolvedValue("dark")
    mocks.loadLlmConfig.mockResolvedValue(savedConfig)
    mocks.wikiState.llmConfig = savedConfig
    mocks.loadAiChatModel.mockResolvedValue("claude-sonnet-4-5")
    mocks.loadDefaultLlmModel.mockResolvedValue("claude-opus-4-1")
    mocks.loadProviderConfigs.mockResolvedValue(savedProviders)
    mocks.loadActivePresetId.mockResolvedValue("claude-code")
    mocks.resolveConfig.mockReturnValue(resolved)
    mocks.loadEmbeddingConfig.mockResolvedValue({ enabled: true, endpoint: "http://x", apiKey: "", model: "m" })
    mocks.loadProxyConfig.mockResolvedValue({ enabled: true, url: "http://proxy" })
    mocks.loadLanguage.mockResolvedValue("zh-CN")
    mocks.loadNovelMode.mockResolvedValue(false)
    mocks.loadMaxHistoryMessages.mockResolvedValue(20)
    mocks.loadRevisionFeedbackWindowConfig.mockResolvedValue(rfw)
    mocks.getLastProject.mockResolvedValue(null)
    mocks.saveLlmConfig.mockResolvedValue(undefined)
    mocks.saveProviderConfigs.mockResolvedValue(undefined)
    mocks.saveActivePresetId.mockResolvedValue(undefined)
    mocks.checkForAppUpdate.mockResolvedValue(undefined)
    mocks.initAnalytics.mockResolvedValue(undefined)

    await initializeApp()

    expect(mocks.wikiState.setTheme).toHaveBeenCalledWith("dark")
    expect(mocks.applyTheme).toHaveBeenCalledWith("dark")
    expect(mocks.wikiState.setLlmConfig).toHaveBeenCalledWith(savedConfig)
    expect(mocks.wikiState.setAiChatModel).toHaveBeenCalledWith("claude-sonnet-4-5")
    expect(mocks.wikiState.setDefaultLlmModel).toHaveBeenCalledWith("claude-opus-4-1")
    expect(mocks.wikiState.setProviderConfigs).toHaveBeenCalledWith(savedProviders)
    expect(mocks.wikiState.setActivePresetId).toHaveBeenCalledWith("claude-code")
    // The preset is re-resolved against saved overrides and persisted.
    expect(mocks.resolveConfig).toHaveBeenCalledWith(
      { id: "claude-code" },
      savedProviders["claude-code"],
      savedConfig,
    )
    expect(mocks.wikiState.setLlmConfig).toHaveBeenCalledWith(resolved)
    expect(mocks.saveLlmConfig).toHaveBeenCalledWith(resolved)
    expect(mocks.wikiState.setEmbeddingConfig).toHaveBeenCalledWith(expect.objectContaining({ model: "m" }))
    expect(mocks.wikiState.setProxyConfig).toHaveBeenCalledWith(expect.objectContaining({ url: "http://proxy" }))
    expect(mocks.changeLanguage).toHaveBeenCalledWith("zh-CN")
    expect(mocks.wikiState.setNovelMode).toHaveBeenCalledWith(false)
    expect(mocks.chatState.setMaxHistoryMessages).toHaveBeenCalledWith(20)
    expect(mocks.wikiState.setRevisionFeedbackWindowConfig).toHaveBeenCalledWith(rfw)
    expect(mocks.getLastProject).toHaveBeenCalledTimes(1)
    await vi.waitFor(() => {
      expect(mocks.checkForAppUpdate).toHaveBeenCalledWith({ mode: "silent" })
      expect(mocks.initAnalytics).toHaveBeenCalledTimes(1)
    })
  })

  it("falls back to env LLM defaults when nothing is stored", async () => {
    const envConfig = llmConfig({ model: "env-model" })
    const envProviders = { anthropic: { apiKey: "env-key" } }
    mocks.loadTheme.mockResolvedValue(null)
    mocks.loadLlmConfig.mockResolvedValue(null)
    mocks.loadEnvLlmDefault.mockReturnValue({
      config: envConfig,
      providerConfigs: envProviders,
      activePresetId: "claude-code",
    })
    mocks.loadProviderConfigs.mockResolvedValue(null)
    mocks.loadActivePresetId.mockResolvedValue(null)
    mocks.getLastProject.mockResolvedValue(null)
    mocks.checkForAppUpdate.mockResolvedValue(undefined)
    mocks.initAnalytics.mockResolvedValue(undefined)

    await initializeApp()

    expect(mocks.wikiState.setTheme).toHaveBeenCalledWith("system")
    expect(mocks.applyTheme).toHaveBeenCalledWith("system")
    expect(mocks.wikiState.setLlmConfig).toHaveBeenCalledWith(envConfig)
    expect(mocks.saveLlmConfig).toHaveBeenCalledWith(envConfig)
    expect(mocks.wikiState.setProviderConfigs).toHaveBeenCalledWith(envProviders)
    expect(mocks.saveProviderConfigs).toHaveBeenCalledWith(envProviders)
    expect(mocks.wikiState.setActivePresetId).toHaveBeenCalledWith("claude-code")
    expect(mocks.saveActivePresetId).toHaveBeenCalledWith("claude-code")
    // No stored preset → no re-resolution.
    expect(mocks.resolveConfig).not.toHaveBeenCalled()
  })

  it("leaves optional configuration unset when nothing is stored", async () => {
    mocks.loadTheme.mockResolvedValue(null)
    mocks.loadLlmConfig.mockResolvedValue(null)
    mocks.loadEnvLlmDefault.mockReturnValue(null)
    mocks.loadProviderConfigs.mockResolvedValue(null)
    mocks.loadActivePresetId.mockResolvedValue(null)
    mocks.getLastProject.mockResolvedValue(null)
    mocks.checkForAppUpdate.mockResolvedValue(undefined)
    mocks.initAnalytics.mockResolvedValue(undefined)

    await initializeApp()

    expect(mocks.wikiState.setAiChatModel).not.toHaveBeenCalled()
    expect(mocks.wikiState.setDefaultLlmModel).not.toHaveBeenCalled()
    expect(mocks.wikiState.setEmbeddingConfig).not.toHaveBeenCalled()
    expect(mocks.wikiState.setProxyConfig).not.toHaveBeenCalled()
    expect(mocks.changeLanguage).not.toHaveBeenCalled()
  })

  it("re-resolves the preset with an undefined override when provider configs are absent", async () => {
    const resolved = llmConfig({ model: "claude-opus-4-1" })
    mocks.loadTheme.mockResolvedValue(null)
    mocks.loadLlmConfig.mockResolvedValue(null)
    mocks.loadEnvLlmDefault.mockReturnValue(null)
    mocks.loadProviderConfigs.mockResolvedValue(null)
    mocks.loadActivePresetId.mockResolvedValue("claude-code")
    mocks.resolveConfig.mockReturnValue(resolved)
    mocks.getLastProject.mockResolvedValue(null)
    mocks.checkForAppUpdate.mockResolvedValue(undefined)
    mocks.initAnalytics.mockResolvedValue(undefined)

    await initializeApp()

    expect(mocks.resolveConfig).toHaveBeenCalledWith({ id: "claude-code" }, undefined, null)
    expect(mocks.wikiState.setLlmConfig).toHaveBeenCalledWith(resolved)
    expect(mocks.saveLlmConfig).toHaveBeenCalledWith(resolved)
  })

  it("skips preset re-resolution when the saved preset id is unknown", async () => {
    mocks.loadTheme.mockResolvedValue("light")
    mocks.loadLlmConfig.mockResolvedValue(null)
    mocks.loadEnvLlmDefault.mockReturnValue(null)
    mocks.loadProviderConfigs.mockResolvedValue(null)
    mocks.loadActivePresetId.mockResolvedValue("no-such-preset")
    mocks.getLastProject.mockResolvedValue(null)
    mocks.checkForAppUpdate.mockResolvedValue(undefined)
    mocks.initAnalytics.mockResolvedValue(undefined)

    await initializeApp()

    expect(mocks.wikiState.setActivePresetId).toHaveBeenCalledWith("no-such-preset")
    expect(mocks.resolveConfig).not.toHaveBeenCalled()
  })

  it("leaves novel mode and history limits untouched when no values are stored", async () => {
    mocks.loadTheme.mockResolvedValue("system")
    mocks.loadLlmConfig.mockResolvedValue(null)
    mocks.loadEnvLlmDefault.mockReturnValue(null)
    mocks.loadProviderConfigs.mockResolvedValue(null)
    mocks.loadActivePresetId.mockResolvedValue(null)
    mocks.loadNovelMode.mockResolvedValue(null)
    mocks.loadMaxHistoryMessages.mockResolvedValue(null)
    mocks.getLastProject.mockResolvedValue(null)
    mocks.checkForAppUpdate.mockResolvedValue(undefined)
    mocks.initAnalytics.mockResolvedValue(undefined)

    await initializeApp()

    expect(mocks.wikiState.setNovelMode).not.toHaveBeenCalled()
    expect(mocks.chatState.setMaxHistoryMessages).not.toHaveBeenCalled()
  })

  it("opens and hydrates the last project", async () => {
    mocks.loadTheme.mockResolvedValue(null)
    mocks.loadLlmConfig.mockResolvedValue(null)
    mocks.loadEnvLlmDefault.mockReturnValue(null)
    mocks.loadProviderConfigs.mockResolvedValue(null)
    mocks.loadActivePresetId.mockResolvedValue(null)
    mocks.getLastProject.mockResolvedValue({ path: "C:/projects/test" })
    mocks.openProject.mockResolvedValue(proj)
    mocks.resetProjectState.mockResolvedValue(undefined)
    mocks.loadNovelConfig.mockResolvedValue(null)
    mocks.loadRevisionFeedbackWindowConfig.mockResolvedValue(null)
    mocks.loadScheduledImportConfig.mockResolvedValue(null)
    mocks.listDirectory.mockResolvedValue([])
    mocks.loadReviewItems.mockResolvedValue([])
    mocks.loadChatHistory.mockResolvedValue({ conversations: [], messages: [] })
    mocks.loadNovelSessionStatus.mockResolvedValue(null)
    mocks.hydrateChat.mockReturnValue({ conversations: [], messages: [], focusConversationId: null })
    mocks.checkForAppUpdate.mockResolvedValue(undefined)
    mocks.initAnalytics.mockResolvedValue(undefined)

    await initializeApp()
    await waitForBackgroundProjectHydration()

    expect(mocks.openProject).toHaveBeenCalledWith("C:/projects/test")
    expect(mocks.wikiState.setProject).toHaveBeenCalledWith(proj)
    expect(mocks.wikiState.bumpDataVersion).toHaveBeenCalledTimes(1)
  })

  it("catches last-project open failures without blocking startup checks", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    mocks.loadTheme.mockResolvedValue(null)
    mocks.loadLlmConfig.mockResolvedValue(null)
    mocks.loadEnvLlmDefault.mockReturnValue(null)
    mocks.loadProviderConfigs.mockResolvedValue(null)
    mocks.loadActivePresetId.mockResolvedValue(null)
    mocks.getLastProject.mockResolvedValue({ path: "/broken" })
    mocks.openProject.mockRejectedValue(new Error("permission denied"))
    mocks.checkForAppUpdate.mockResolvedValue(undefined)
    mocks.initAnalytics.mockResolvedValue(undefined)

    await expect(initializeApp()).resolves.toBeUndefined()
    expect(errorSpy).toHaveBeenCalledWith("打开上次项目失败:", expect.any(Error))
    await vi.waitFor(() => {
      expect(mocks.checkForAppUpdate).toHaveBeenCalledWith({ mode: "silent" })
      expect(mocks.initAnalytics).toHaveBeenCalledTimes(1)
    })
  })

  it("flushes LLM metrics and anti-AI telemetry on pagehide", async () => {
    mocks.loadTheme.mockResolvedValue(null)
    mocks.loadLlmConfig.mockResolvedValue(null)
    mocks.loadEnvLlmDefault.mockReturnValue(null)
    mocks.loadProviderConfigs.mockResolvedValue(null)
    mocks.loadActivePresetId.mockResolvedValue(null)
    mocks.getLastProject.mockResolvedValue(null)
    mocks.checkForAppUpdate.mockResolvedValue(undefined)
    mocks.initAnalytics.mockResolvedValue(undefined)
    mocks.flushMetrics.mockResolvedValue(0)
    mocks.flushContinuityMetrics.mockResolvedValue(0)

    const addEventListener = vi.fn()
    vi.stubGlobal("window", { addEventListener })

    await initializeApp()

    const pagehideCall = addEventListener.mock.calls.find((c) => c[0] === "pagehide")
    expect(pagehideCall).toBeDefined()
    const handler = pagehideCall![1] as () => void
    handler()
    await vi.waitFor(() => {
      expect(mocks.shutdownAntiAiTelemetrySink).toHaveBeenCalledTimes(1)
      expect(mocks.flushMetrics).toHaveBeenCalledTimes(1)
      expect(mocks.flushContinuityMetrics).toHaveBeenCalledTimes(1)
    })

    vi.unstubAllGlobals()
  })

  it("swallows initialization errors and still runs the silent checks", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    mocks.loadTheme.mockRejectedValue(new Error("store broken"))
    mocks.checkForAppUpdate.mockResolvedValue(undefined)
    mocks.initAnalytics.mockResolvedValue(undefined)

    await expect(initializeApp()).resolves.toBeUndefined()
    expect(errorSpy).toHaveBeenCalledWith("应用初始化失败:", expect.any(Error))
    await vi.waitFor(() => {
      expect(mocks.checkForAppUpdate).toHaveBeenCalledWith({ mode: "silent" })
      expect(mocks.initAnalytics).toHaveBeenCalledTimes(1)
      expect(mocks.cleanupStaleProjectsAndConfigs).toHaveBeenCalledTimes(1)
    })
  })

  it("swallows non-blocking cleanupStaleProjectsAndConfigs errors during initializeApp", async () => {
    mocks.cleanupStaleProjectsAndConfigs.mockRejectedValueOnce(new Error("gc transient error"))
    mocks.checkForAppUpdate.mockResolvedValue(undefined)
    mocks.initAnalytics.mockResolvedValue(undefined)

    await expect(initializeApp()).resolves.toBeUndefined()
    await vi.waitFor(() => {
      expect(mocks.cleanupStaleProjectsAndConfigs).toHaveBeenCalledTimes(1)
    })
  })

  it("skips saveLlmConfig on cold start when resolved preset config matches savedConfig", async () => {
    const savedConfig = llmConfig({ model: "claude-opus-4-1" })
    mocks.loadTheme.mockResolvedValue("light")
    mocks.loadLlmConfig.mockResolvedValue(savedConfig)
    mocks.loadProviderConfigs.mockResolvedValue({})
    mocks.loadActivePresetId.mockResolvedValue("claude-code")
    mocks.resolveConfig.mockReturnValue({ ...savedConfig })
    mocks.getLastProject.mockResolvedValue(null)
    mocks.checkForAppUpdate.mockResolvedValue(undefined)
    mocks.initAnalytics.mockResolvedValue(undefined)

    await initializeApp()

    expect(mocks.wikiState.setLlmConfig).toHaveBeenCalledWith(savedConfig)
    expect(mocks.saveLlmConfig).not.toHaveBeenCalled()
  })

  it("defers non-critical startup tail via requestIdleCallback when available", async () => {
    const idleCallbacks: Array<() => void> = []
    vi.stubGlobal("window", {
      addEventListener: vi.fn(),
      requestIdleCallback: vi.fn((cb: () => void) => {
        idleCallbacks.push(cb)
        return idleCallbacks.length
      }),
    })
    try {
      mocks.loadTheme.mockResolvedValue(null)
      mocks.loadLlmConfig.mockResolvedValue(null)
      mocks.loadEnvLlmDefault.mockReturnValue(null)
      mocks.loadProviderConfigs.mockResolvedValue(null)
      mocks.loadActivePresetId.mockResolvedValue(null)
      mocks.getLastProject.mockResolvedValue(null)
      mocks.checkForAppUpdate.mockResolvedValue(undefined)
      mocks.initAnalytics.mockResolvedValue(undefined)

      await initializeApp()

      expect(mocks.migratePlaintextApiKeys).not.toHaveBeenCalled()
      expect(mocks.checkForAppUpdate).not.toHaveBeenCalled()
      expect(mocks.initAnalytics).not.toHaveBeenCalled()
      expect(mocks.cleanupStaleProjectsAndConfigs).not.toHaveBeenCalled()
      expect(idleCallbacks.length).toBeGreaterThanOrEqual(2)

      for (const cb of idleCallbacks) cb()
      expect(mocks.migratePlaintextApiKeys).toHaveBeenCalledTimes(1)
      await vi.waitFor(() => {
        expect(mocks.checkForAppUpdate).toHaveBeenCalledWith({ mode: "silent" })
      })
      expect(mocks.initAnalytics).toHaveBeenCalledTimes(1)
      expect(mocks.cleanupStaleProjectsAndConfigs).toHaveBeenCalledTimes(1)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("SEC-P0-1: awaits syncAirGapModeToRust before any startup work and skips silent update check in offline/air-gap mode", async () => {
    const order: string[] = []
    let releaseAirGapSync!: () => void
    mocks.wikiState.offlineMode = true
    mocks.syncAirGapModeToRust.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          order.push("syncAirGap:start")
          releaseAirGapSync = () => {
            order.push("syncAirGap:done")
            resolve()
          }
        }),
    )
    mocks.loadTheme.mockImplementationOnce(async () => {
      order.push("loadTheme")
      return "light"
    })
    mocks.getLastProject.mockResolvedValue(null)
    mocks.checkForAppUpdate.mockResolvedValue(undefined)
    mocks.initAnalytics.mockResolvedValue(undefined)

    const initPromise = initializeApp()
    await Promise.resolve()
    // 未完成 Rust Air-Gap 同步前，不允许继续初始化读取或更新检查
    expect(mocks.syncAirGapModeToRust).toHaveBeenCalledWith(true)
    expect(mocks.loadTheme).not.toHaveBeenCalled()
    expect(mocks.checkForAppUpdate).not.toHaveBeenCalled()

    releaseAirGapSync()
    await initPromise

    expect(order).toEqual(["syncAirGap:start", "syncAirGap:done", "loadTheme"])
    expect(mocks.checkForAppUpdate).not.toHaveBeenCalled()

    // 即使前端 offlineMode=false，只要 Rust Air-Gap 生效也必须跳过静默更新检查
    mocks.wikiState.offlineMode = false
    mocks.getRustAirGapMode.mockResolvedValueOnce(true)
    await initializeApp()
    await Promise.resolve()
    expect(mocks.checkForAppUpdate).not.toHaveBeenCalled()
  })
})

describe("hydrateProjectOnOpen", () => {
  it("wires the LLM metrics sink to a per-day per-project JSONL file", async () => {
    mocks.resetProjectState.mockResolvedValue(undefined)
    mocks.loadNovelConfig.mockResolvedValue(null)
    mocks.loadRevisionFeedbackWindowConfig.mockResolvedValue(null)
    mocks.saveLastProject.mockResolvedValue(undefined)
    mocks.loadScheduledImportConfig.mockResolvedValue(null)
    mocks.listDirectory.mockResolvedValue([])
    mocks.loadReviewItems.mockResolvedValue([])
    mocks.loadChatHistory.mockResolvedValue({ conversations: [], messages: [] })
    mocks.loadNovelSessionStatus.mockResolvedValue(null)
    mocks.hydrateChat.mockReturnValue({ conversations: [], messages: [], focusConversationId: null })

    await hydrateProjectOnOpen(proj)
    await waitForBackgroundProjectHydration()

    expect(mocks.createDirectory).toHaveBeenCalledWith("C:/projects/test/.novel/metrics")
    expect(mocks.setMetricsFilePath).toHaveBeenCalledWith(
      `C:/projects/test/.novel/metrics/llm-metrics-${new Date().toISOString().slice(0, 10)}.jsonl`,
    )
    expect(mocks.setContinuityMetricsFilePath).toHaveBeenCalledWith(
      "C:/projects/test/.novel/continuity-metrics.jsonl",
    )
  })

  it("载入全局 aiWorkflowMode：strict 原样生效，缺失与非法值回落 standard", async () => {
    mocks.resetProjectState.mockResolvedValue(undefined)
    mocks.loadNovelConfig.mockResolvedValue(null)
    mocks.loadRevisionFeedbackWindowConfig.mockResolvedValue(null)
    mocks.saveLastProject.mockResolvedValue(undefined)
    mocks.loadScheduledImportConfig.mockResolvedValue(null)
    mocks.listDirectory.mockResolvedValue([])
    mocks.loadReviewItems.mockResolvedValue([])
    mocks.loadChatHistory.mockResolvedValue({ conversations: [], messages: [] })
    mocks.loadNovelSessionStatus.mockResolvedValue(null)
    mocks.hydrateChat.mockReturnValue({ conversations: [], messages: [], focusConversationId: null })

    mocks.loadAiWorkflowMode.mockResolvedValue("strict")
    await hydrateProjectOnOpen(proj)
    expect(mocks.loadAiWorkflowMode).toHaveBeenCalledTimes(1)
    expect(mocks.wikiState.setAiWorkflowMode).toHaveBeenCalledWith("strict")

    // 未设置 → 归一为 standard（「未设置」与「standard」的区别由 load 保留，消费端归一）
    ;(mocks.wikiState.setAiWorkflowMode as ReturnType<typeof vi.fn>).mockClear()
    mocks.loadAiWorkflowMode.mockResolvedValue(null)
    await hydrateProjectOnOpen(proj)
    expect(mocks.wikiState.setAiWorkflowMode).toHaveBeenCalledWith("standard")

    // 非法持久值 → 同样回落 standard
    ;(mocks.wikiState.setAiWorkflowMode as ReturnType<typeof vi.fn>).mockClear()
    mocks.loadAiWorkflowMode.mockResolvedValue("bogus")
    await hydrateProjectOnOpen(proj)
    expect(mocks.wikiState.setAiWorkflowMode).toHaveBeenCalledWith("standard")
  })

  it("resets state, loads project config and restores all Tauri queues", async () => {
    const novelConfig = { sceneBreakdownEnabled: true }
    const rfw = { windowSize: 5, enabled: false }
    mocks.resetProjectState.mockResolvedValue(undefined)
    mocks.isTauri.mockReturnValue(true)
    mocks.loadNovelConfig.mockResolvedValue(novelConfig)
    mocks.loadRevisionFeedbackWindowConfig.mockResolvedValue(rfw)
    mocks.saveLastProject.mockResolvedValue(undefined)
    mocks.restoreIngestQueue.mockResolvedValue(undefined)
    mocks.restoreDedupQueue.mockResolvedValue(undefined)
    mocks.loadScheduledImportConfig.mockResolvedValue({ enabled: true, path: "raw/imports", interval: 30, lastScan: null })
    mocks.wikiState.scheduledImportConfig = { enabled: true, path: "C:/projects/test/raw/imports", interval: 30, lastScan: null }
    mocks.startScheduledImport.mockResolvedValue(undefined)
    mocks.loadSourceWatchConfig.mockResolvedValue({ enabled: true, extensions: [".md"] })
    mocks.startProjectFileSync.mockResolvedValue(undefined)
    mocks.listDirectory.mockResolvedValue(["a.md", "b.md"])
    mocks.loadReviewItems.mockResolvedValue([{ id: "r1" }])
    const conversations = [
      { id: "c1", updatedAt: 100 },
      { id: "c2", updatedAt: 200 },
    ]
    mocks.loadChatHistory.mockResolvedValue({ conversations, messages: [{ id: "m1" }] })
    mocks.loadNovelSessionStatus.mockResolvedValue(null)
    mocks.hydrateChat.mockReturnValue({
      conversations,
      messages: [{ id: "m1" }],
      focusConversationId: "c2",
    })

    await hydrateProjectOnOpen(proj)
    await flushDynamicImports()

    expect(mocks.resetProjectState).toHaveBeenCalledTimes(1)
    expect(mocks.wikiState.setProject).toHaveBeenCalledWith(proj)
    expect(mocks.wikiState.clearTransientTaskState).toHaveBeenCalledTimes(1)
    expect(mocks.wikiState.setNovelMode).toHaveBeenCalledWith(true)
    expect(mocks.wikiState.setNovelConfig).toHaveBeenCalledWith(novelConfig)
    expect(mocks.wikiState.setRevisionFeedbackWindowConfig).toHaveBeenCalledWith(rfw)
    expect(mocks.wikiState.setSelectedFile).toHaveBeenCalledWith(null)
    expect(mocks.wikiState.setActiveView).toHaveBeenCalledWith("wiki")
    expect(mocks.wikiState.bumpDataVersion).toHaveBeenCalledTimes(1)
    expect(mocks.saveLastProject).toHaveBeenCalledWith(proj)
    expect(mocks.restoreIngestQueue).toHaveBeenCalledWith(proj.id, proj.path)
    expect(mocks.restoreDedupQueue).toHaveBeenCalledWith(proj.id, proj.path)
    // Relative scheduled-import path is prefixed with the project path.
    expect(mocks.wikiState.setScheduledImportConfig).toHaveBeenCalledWith({
      enabled: true,
      path: "C:/projects/test/raw/imports",
      interval: 30,
      lastScan: null,
    })
    expect(mocks.startScheduledImport).toHaveBeenCalledWith(proj, mocks.wikiState.scheduledImportConfig)
    expect(mocks.wikiState.setSourceWatchConfig).toHaveBeenCalledWith({ enabled: true, extensions: [".md"] })
    expect(mocks.startProjectFileSync).toHaveBeenCalledWith(proj, { enabled: true, extensions: [".md"] })
    expect(mocks.wikiState.setFileTree).toHaveBeenCalledWith(["a.md", "b.md"])
    expect(mocks.reviewState.setItems).toHaveBeenCalledWith([{ id: "r1" }])
    expect(mocks.chatState.setConversations).toHaveBeenCalledWith(conversations)
    expect(mocks.chatState.setMessages).toHaveBeenCalledWith([{ id: "m1" }])
    expect(mocks.chatState.setActiveConversation).toHaveBeenCalledWith("c2")
    expect(mocks.wikiState.setChatExpanded).toHaveBeenCalledWith(true)
  })

  it("lands novel-mode projects on the director view on create (J01-T02 F-005)", async () => {
    mocks.resetProjectState.mockResolvedValue(undefined)
    mocks.loadNovelConfig.mockResolvedValue(null)
    mocks.loadRevisionFeedbackWindowConfig.mockResolvedValue(null)
    mocks.saveLastProject.mockResolvedValue(undefined)
    mocks.listDirectory.mockResolvedValue([])
    mocks.loadReviewItems.mockResolvedValue([])
    mocks.hydrateChat.mockReturnValue({ conversations: [], messages: [], focusConversationId: null })
    mocks.wikiState.novelMode = true

    await hydrateProjectOnOpen(proj, { fromCreate: true })

    // novelMode=true → 写作生产台，非 wiki 知识库
    expect(mocks.wikiState.setActiveView).toHaveBeenCalledWith("director")
  })

  it("lands opened projects on the wiki view even in novel mode (ISS-20260927-001)", async () => {
    mocks.resetProjectState.mockResolvedValue(undefined)
    mocks.loadNovelConfig.mockResolvedValue(null)
    mocks.loadRevisionFeedbackWindowConfig.mockResolvedValue(null)
    mocks.saveLastProject.mockResolvedValue(undefined)
    mocks.listDirectory.mockResolvedValue([])
    mocks.loadReviewItems.mockResolvedValue([])
    mocks.hydrateChat.mockReturnValue({ conversations: [], messages: [], focusConversationId: null })
    mocks.wikiState.novelMode = true

    await hydrateProjectOnOpen(proj)

    // 打开≠创建：打开已有项目一律落 wiki，否则 wiki 视图永不出现
    expect(mocks.wikiState.setActiveView).toHaveBeenCalledWith("wiki")
  })

  it("J10-02: 重启发现 running/paused 残留 → 调 markSessionInterrupted 降级", async () => {
    mocks.resetProjectState.mockResolvedValue(undefined)
    mocks.loadNovelConfig.mockResolvedValue(null)
    mocks.loadRevisionFeedbackWindowConfig.mockResolvedValue(null)
    mocks.saveLastProject.mockResolvedValue(undefined)
    mocks.listDirectory.mockResolvedValue([])
    mocks.loadReviewItems.mockResolvedValue([])
    mocks.loadChatHistory.mockResolvedValue({ conversations: [], messages: [] })
    mocks.loadNovelSessionStatus.mockResolvedValue({ status: "running", session_id: "s1" })
    mocks.hydrateChat.mockReturnValue({ conversations: [], messages: [], focusConversationId: null })

    await hydrateProjectOnOpen(proj)
    await flushDynamicImports()

    expect(mocks.markSessionInterrupted).toHaveBeenCalledWith(proj.path)
  })

  it("J10-02: status 非 running/paused → 不调 markSessionInterrupted", async () => {
    mocks.resetProjectState.mockResolvedValue(undefined)
    mocks.loadNovelConfig.mockResolvedValue(null)
    mocks.loadRevisionFeedbackWindowConfig.mockResolvedValue(null)
    mocks.saveLastProject.mockResolvedValue(undefined)
    mocks.listDirectory.mockResolvedValue([])
    mocks.loadReviewItems.mockResolvedValue([])
    mocks.loadChatHistory.mockResolvedValue({ conversations: [], messages: [] })
    mocks.loadNovelSessionStatus.mockResolvedValue({ status: "interrupted", session_id: "s1" })
    mocks.hydrateChat.mockReturnValue({ conversations: [], messages: [], focusConversationId: null })

    await hydrateProjectOnOpen(proj)
    await flushDynamicImports()

    expect(mocks.markSessionInterrupted).not.toHaveBeenCalled()
  })

  it("lands non-novel projects on the wiki view on create (J01-T02 F-005)", async () => {
    mocks.resetProjectState.mockResolvedValue(undefined)
    mocks.loadNovelConfig.mockResolvedValue(null)
    mocks.loadRevisionFeedbackWindowConfig.mockResolvedValue(null)
    mocks.saveLastProject.mockResolvedValue(undefined)
    mocks.listDirectory.mockResolvedValue([])
    mocks.loadReviewItems.mockResolvedValue([])
    mocks.hydrateChat.mockReturnValue({ conversations: [], messages: [], focusConversationId: null })
    mocks.wikiState.novelMode = false

    await hydrateProjectOnOpen(proj, { fromCreate: true })

    // novelMode=false → 保持 wiki 落点（非小说项目不受影响）
    expect(mocks.wikiState.setActiveView).toHaveBeenCalledWith("wiki")
  })

  it("lands created projects directly on antigravityAcp when landingView is explicitly requested", async () => {
    mocks.resetProjectState.mockResolvedValue(undefined)
    mocks.loadNovelConfig.mockResolvedValue(null)
    mocks.loadRevisionFeedbackWindowConfig.mockResolvedValue(null)
    mocks.saveLastProject.mockResolvedValue(undefined)
    mocks.listDirectory.mockResolvedValue([])
    mocks.loadReviewItems.mockResolvedValue([])
    mocks.hydrateChat.mockReturnValue({ conversations: [], messages: [], focusConversationId: null })
    mocks.wikiState.novelMode = true

    await hydrateProjectOnOpen(proj, { fromCreate: true, landingView: "antigravityAcp" })

    expect(mocks.wikiState.setActiveView).toHaveBeenCalledTimes(1)
    expect(mocks.wikiState.setActiveView).toHaveBeenCalledWith("antigravityAcp")
  })

  it("keeps absolute and Windows drive scheduled-import paths unchanged", async () => {
    mocks.resetProjectState.mockResolvedValue(undefined)
    mocks.loadNovelConfig.mockResolvedValue(null)
    mocks.loadRevisionFeedbackWindowConfig.mockResolvedValue(null)
    mocks.saveLastProject.mockResolvedValue(undefined)
    mocks.listDirectory.mockResolvedValue([])
    mocks.loadReviewItems.mockResolvedValue([])
    mocks.loadChatHistory.mockResolvedValue({ conversations: [], messages: [] })
    mocks.loadNovelSessionStatus.mockResolvedValue(null)
    mocks.hydrateChat.mockReturnValue({ conversations: [], messages: [], focusConversationId: null })

    mocks.loadScheduledImportConfig
      .mockResolvedValueOnce({ enabled: true, path: "/absolute/path", interval: 10, lastScan: null })
      .mockResolvedValueOnce({ enabled: true, path: "D:\\data\\in", interval: 10, lastScan: null })

    await hydrateProjectOnOpen(proj)
    expect(mocks.wikiState.setScheduledImportConfig).toHaveBeenNthCalledWith(1, {
      enabled: true,
      path: "/absolute/path",
      interval: 10,
      lastScan: null,
    })

    await hydrateProjectOnOpen(proj)
    expect(mocks.wikiState.setScheduledImportConfig).toHaveBeenNthCalledWith(2, {
      enabled: true,
      path: "D:\\data\\in",
      interval: 10,
      lastScan: null,
    })
  })

  it("installs a disabled default scheduled-import config when nothing is saved", async () => {
    mocks.resetProjectState.mockResolvedValue(undefined)
    mocks.loadNovelConfig.mockResolvedValue(null)
    mocks.loadRevisionFeedbackWindowConfig.mockResolvedValue(null)
    mocks.saveLastProject.mockResolvedValue(undefined)
    mocks.loadScheduledImportConfig.mockResolvedValue(null)
    mocks.listDirectory.mockResolvedValue([])
    mocks.loadReviewItems.mockResolvedValue([])
    mocks.loadChatHistory.mockResolvedValue({ conversations: [], messages: [] })
    mocks.loadNovelSessionStatus.mockResolvedValue(null)
    mocks.hydrateChat.mockReturnValue({ conversations: [], messages: [], focusConversationId: null })

    await hydrateProjectOnOpen(proj)

    expect(mocks.wikiState.setScheduledImportConfig).toHaveBeenCalledWith({
      enabled: false,
      path: "C:/projects/test/raw/sources",
      interval: 60,
      lastScan: null,
    })
  })

  it("skips Tauri-only queue and file-sync work outside the Tauri runtime", async () => {
    mocks.resetProjectState.mockResolvedValue(undefined)
    mocks.isTauri.mockReturnValue(false)
    mocks.loadNovelConfig.mockResolvedValue(null)
    mocks.loadRevisionFeedbackWindowConfig.mockResolvedValue(null)
    mocks.saveLastProject.mockResolvedValue(undefined)
    mocks.loadScheduledImportConfig.mockResolvedValue(null)
    mocks.listDirectory.mockResolvedValue([])
    mocks.loadReviewItems.mockResolvedValue([])
    mocks.loadChatHistory.mockResolvedValue({ conversations: [], messages: [] })
    mocks.loadNovelSessionStatus.mockResolvedValue(null)
    mocks.hydrateChat.mockReturnValue({ conversations: [], messages: [], focusConversationId: null })

    await hydrateProjectOnOpen(proj)
    await flushDynamicImports()

    expect(mocks.restoreIngestQueue).not.toHaveBeenCalled()
    expect(mocks.restoreDedupQueue).not.toHaveBeenCalled()
    expect(mocks.startScheduledImport).not.toHaveBeenCalled()
    expect(mocks.startProjectFileSync).not.toHaveBeenCalled()
    expect(mocks.stopProjectFileSync).not.toHaveBeenCalled()
  })

  it("logs queue restore failures", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    mocks.resetProjectState.mockResolvedValue(undefined)
    mocks.isTauri.mockReturnValue(true)
    mocks.loadNovelConfig.mockResolvedValue(null)
    mocks.loadRevisionFeedbackWindowConfig.mockResolvedValue(null)
    mocks.saveLastProject.mockResolvedValue(undefined)
    mocks.restoreIngestQueue.mockRejectedValue(new Error("ingest queue corrupt"))
    mocks.restoreDedupQueue.mockRejectedValue(new Error("dedup queue corrupt"))
    mocks.loadScheduledImportConfig.mockResolvedValue(null)
    // Mirrors the disabled default that the mock store would receive from setScheduledImportConfig.
    mocks.wikiState.scheduledImportConfig = { enabled: false, path: "C:/projects/test/raw/sources", interval: 60, lastScan: null }
    mocks.listDirectory.mockResolvedValue([])
    mocks.loadReviewItems.mockResolvedValue([])
    mocks.loadChatHistory.mockResolvedValue({ conversations: [], messages: [] })
    mocks.loadNovelSessionStatus.mockResolvedValue(null)
    mocks.hydrateChat.mockReturnValue({ conversations: [], messages: [], focusConversationId: null })

    await hydrateProjectOnOpen(proj)
    await flushDynamicImports()

    expect(errorSpy).toHaveBeenCalledWith("恢复摄取队列失败:", expect.any(Error))
    expect(errorSpy).toHaveBeenCalledWith("恢复去重队列失败:", expect.any(Error))
  })

  it("logs scheduled-import start failures and stops the watcher when file sync is disabled", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    mocks.resetProjectState.mockResolvedValue(undefined)
    mocks.isTauri.mockReturnValue(true)
    mocks.loadNovelConfig.mockResolvedValue(null)
    mocks.loadRevisionFeedbackWindowConfig.mockResolvedValue(null)
    mocks.saveLastProject.mockResolvedValue(undefined)
    mocks.restoreIngestQueue.mockResolvedValue(undefined)
    mocks.restoreDedupQueue.mockResolvedValue(undefined)
    const scheduledImportConfig: ScheduledImportConfig = {
      enabled: true,
      path: "C:/projects/test/raw/imports",
      interval: 60,
      lastScan: null,
    }
    mocks.loadScheduledImportConfig.mockResolvedValue(scheduledImportConfig)
    mocks.wikiState.scheduledImportConfig = scheduledImportConfig
    mocks.startScheduledImport.mockImplementation(() => {
      throw new Error("start failed")
    })
    mocks.loadSourceWatchConfig.mockResolvedValue({ enabled: false })
    mocks.stopProjectFileSync.mockRejectedValue(new Error("stop failed"))
    mocks.listDirectory.mockResolvedValue([])
    mocks.loadReviewItems.mockResolvedValue([])
    mocks.loadChatHistory.mockResolvedValue({ conversations: [], messages: [] })
    mocks.loadNovelSessionStatus.mockResolvedValue(null)
    mocks.hydrateChat.mockReturnValue({ conversations: [], messages: [], focusConversationId: null })

    await hydrateProjectOnOpen(proj)
    await flushDynamicImports()

    expect(errorSpy).toHaveBeenCalledWith("启动定时导入失败:", expect.any(Error))
    expect(mocks.stopProjectFileSync).toHaveBeenCalledTimes(1)
  })

  it("logs scheduled-import config load failures", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    mocks.resetProjectState.mockResolvedValue(undefined)
    mocks.loadNovelConfig.mockResolvedValue(null)
    mocks.loadRevisionFeedbackWindowConfig.mockResolvedValue(null)
    mocks.saveLastProject.mockResolvedValue(undefined)
    mocks.loadScheduledImportConfig.mockRejectedValue(new Error("config store broken"))
    mocks.listDirectory.mockResolvedValue([])
    mocks.loadReviewItems.mockResolvedValue([])
    mocks.loadChatHistory.mockResolvedValue({ conversations: [], messages: [] })
    mocks.loadNovelSessionStatus.mockResolvedValue(null)
    mocks.hydrateChat.mockReturnValue({ conversations: [], messages: [], focusConversationId: null })

    await expect(hydrateProjectOnOpen(proj)).resolves.toBeUndefined()

    expect(errorSpy).toHaveBeenCalledWith("加载定时导入配置失败:", expect.any(Error))
    // The catch only logs — no default config is installed on load failure.
    expect(mocks.wikiState.setScheduledImportConfig).not.toHaveBeenCalled()
  })

  it("logs project file-sync configuration failures", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    mocks.resetProjectState.mockResolvedValue(undefined)
    mocks.isTauri.mockReturnValue(true)
    mocks.loadNovelConfig.mockResolvedValue(null)
    mocks.loadRevisionFeedbackWindowConfig.mockResolvedValue(null)
    mocks.saveLastProject.mockResolvedValue(undefined)
    mocks.restoreIngestQueue.mockResolvedValue(undefined)
    mocks.restoreDedupQueue.mockResolvedValue(undefined)
    mocks.loadScheduledImportConfig.mockResolvedValue(null)
    mocks.wikiState.scheduledImportConfig = { enabled: false, path: "C:/projects/test/raw/sources", interval: 60, lastScan: null }
    mocks.loadSourceWatchConfig.mockRejectedValue(new Error("watch config broken"))
    mocks.listDirectory.mockResolvedValue([])
    mocks.loadReviewItems.mockResolvedValue([])
    mocks.loadChatHistory.mockResolvedValue({ conversations: [], messages: [] })
    mocks.loadNovelSessionStatus.mockResolvedValue(null)
    mocks.hydrateChat.mockReturnValue({ conversations: [], messages: [], focusConversationId: null })

    await hydrateProjectOnOpen(proj)
    await flushDynamicImports()

    expect(errorSpy).toHaveBeenCalledWith("配置项目文件同步失败:", expect.any(Error))
  })

  it("logs project file-sync start failures", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    mocks.resetProjectState.mockResolvedValue(undefined)
    mocks.isTauri.mockReturnValue(true)
    mocks.loadNovelConfig.mockResolvedValue(null)
    mocks.loadRevisionFeedbackWindowConfig.mockResolvedValue(null)
    mocks.saveLastProject.mockResolvedValue(undefined)
    mocks.restoreIngestQueue.mockResolvedValue(undefined)
    mocks.restoreDedupQueue.mockResolvedValue(undefined)
    mocks.loadScheduledImportConfig.mockResolvedValue(null)
    mocks.wikiState.scheduledImportConfig = { enabled: false, path: "C:/projects/test/raw/sources", interval: 60, lastScan: null }
    mocks.loadSourceWatchConfig.mockResolvedValue({ enabled: true })
    mocks.startProjectFileSync.mockRejectedValue(new Error("sync start failed"))
    mocks.listDirectory.mockResolvedValue([])
    mocks.loadReviewItems.mockResolvedValue([])
    mocks.loadChatHistory.mockResolvedValue({ conversations: [], messages: [] })
    mocks.loadNovelSessionStatus.mockResolvedValue(null)
    mocks.hydrateChat.mockReturnValue({ conversations: [], messages: [], focusConversationId: null })

    await hydrateProjectOnOpen(proj)
    await flushDynamicImports()

    expect(errorSpy).toHaveBeenCalledWith("启动项目文件同步失败:", expect.any(Error))
  })

  it("logs file-tree, review and chat load failures without aborting", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    mocks.resetProjectState.mockResolvedValue(undefined)
    mocks.loadNovelConfig.mockResolvedValue(null)
    mocks.loadRevisionFeedbackWindowConfig.mockResolvedValue(null)
    mocks.saveLastProject.mockResolvedValue(undefined)
    mocks.loadScheduledImportConfig.mockResolvedValue(null)
    mocks.listDirectory.mockRejectedValue(new Error("fs broken"))
    mocks.loadReviewItems.mockRejectedValue(new Error("review broken"))
    mocks.loadChatHistory.mockRejectedValue(new Error("chat broken"))
    mocks.loadNovelSessionStatus.mockResolvedValue(null)

    await expect(hydrateProjectOnOpen(proj)).resolves.toBeUndefined()
    await waitForBackgroundProjectHydration()

    expect(errorSpy).toHaveBeenCalledWith("加载文件树失败:", expect.any(Error))
    expect(errorSpy).toHaveBeenCalledWith("加载审查项失败:", expect.any(Error))
    expect(errorSpy).toHaveBeenCalledWith("加载聊天历史失败:", expect.any(Error))
  })

  it("activates the most recently updated conversation when there is no focus", async () => {
    mocks.resetProjectState.mockResolvedValue(undefined)
    mocks.loadNovelConfig.mockResolvedValue(null)
    mocks.loadRevisionFeedbackWindowConfig.mockResolvedValue(null)
    mocks.saveLastProject.mockResolvedValue(undefined)
    mocks.loadScheduledImportConfig.mockResolvedValue(null)
    mocks.listDirectory.mockResolvedValue([])
    mocks.loadReviewItems.mockResolvedValue([])
    const conversations = [
      { id: "old", updatedAt: 100 },
      { id: "new", updatedAt: 900 },
    ]
    mocks.loadChatHistory.mockResolvedValue({ conversations, messages: [] })
    mocks.loadNovelSessionStatus.mockResolvedValue(null)
    mocks.hydrateChat.mockReturnValue({ conversations, messages: [], focusConversationId: null })

    await hydrateProjectOnOpen(proj)
    await waitForBackgroundProjectHydration()

    expect(mocks.chatState.setActiveConversation).toHaveBeenCalledWith("new")
    expect(mocks.wikiState.setChatExpanded).not.toHaveBeenCalled()
  })

  it("skips activation when the preferred conversation id is empty", async () => {
    mocks.resetProjectState.mockResolvedValue(undefined)
    mocks.loadNovelConfig.mockResolvedValue(null)
    mocks.loadRevisionFeedbackWindowConfig.mockResolvedValue(null)
    mocks.saveLastProject.mockResolvedValue(undefined)
    mocks.loadScheduledImportConfig.mockResolvedValue(null)
    mocks.listDirectory.mockResolvedValue([])
    mocks.loadReviewItems.mockResolvedValue([])
    const conversations = [{ id: "", updatedAt: 5 }]
    mocks.loadChatHistory.mockResolvedValue({ conversations, messages: [] })
    mocks.loadNovelSessionStatus.mockResolvedValue(null)
    mocks.hydrateChat.mockReturnValue({ conversations, messages: [], focusConversationId: null })

    await hydrateProjectOnOpen(proj)
    await waitForBackgroundProjectHydration()

    expect(mocks.chatState.setConversations).toHaveBeenCalledWith(conversations)
    expect(mocks.chatState.setActiveConversation).not.toHaveBeenCalled()
  })

  it("tolerates a rejecting novel session status lookup", async () => {
    mocks.resetProjectState.mockResolvedValue(undefined)
    mocks.loadNovelConfig.mockResolvedValue(null)
    mocks.loadRevisionFeedbackWindowConfig.mockResolvedValue(null)
    mocks.saveLastProject.mockResolvedValue(undefined)
    mocks.loadScheduledImportConfig.mockResolvedValue(null)
    mocks.listDirectory.mockResolvedValue([])
    mocks.loadReviewItems.mockResolvedValue([])
    mocks.loadChatHistory.mockResolvedValue({ conversations: [], messages: [] })
    mocks.loadNovelSessionStatus.mockRejectedValue(new Error("status broken"))
    mocks.hydrateChat.mockReturnValue({ conversations: [], messages: [], focusConversationId: null })

    await expect(hydrateProjectOnOpen(proj)).resolves.toBeUndefined()
    await waitForBackgroundProjectHydration()
    expect(mocks.hydrateChat).toHaveBeenCalledWith({ conversations: [], messages: [] }, null)
  })

  it("does not restore chat when the hydrated conversation list is empty", async () => {
    mocks.resetProjectState.mockResolvedValue(undefined)
    mocks.loadNovelConfig.mockResolvedValue(null)
    mocks.loadRevisionFeedbackWindowConfig.mockResolvedValue(null)
    mocks.saveLastProject.mockResolvedValue(undefined)
    mocks.loadScheduledImportConfig.mockResolvedValue(null)
    mocks.listDirectory.mockResolvedValue([])
    mocks.loadReviewItems.mockResolvedValue([])
    mocks.loadChatHistory.mockResolvedValue({ conversations: [], messages: [] })
    mocks.loadNovelSessionStatus.mockResolvedValue(null)
    mocks.hydrateChat.mockReturnValue({ conversations: [], messages: [], focusConversationId: null })

    await hydrateProjectOnOpen(proj)

    expect(mocks.chatState.setConversations).not.toHaveBeenCalled()
    expect(mocks.chatState.setActiveConversation).not.toHaveBeenCalled()
  })

  it("does not restore review items when none are loaded", async () => {
    mocks.resetProjectState.mockResolvedValue(undefined)
    mocks.loadNovelConfig.mockResolvedValue(null)
    mocks.loadRevisionFeedbackWindowConfig.mockResolvedValue(null)
    mocks.saveLastProject.mockResolvedValue(undefined)
    mocks.loadScheduledImportConfig.mockResolvedValue(null)
    mocks.listDirectory.mockResolvedValue([])
    mocks.loadReviewItems.mockResolvedValue([])
    mocks.loadChatHistory.mockResolvedValue({ conversations: [], messages: [] })
    mocks.loadNovelSessionStatus.mockResolvedValue(null)
    mocks.hydrateChat.mockReturnValue({ conversations: [], messages: [], focusConversationId: null })

    await hydrateProjectOnOpen(proj)
    await waitForBackgroundProjectHydration()

    expect(mocks.reviewState.clearNovelReviewEntries).toHaveBeenCalledTimes(1)
    expect(mocks.reviewState.setItems).not.toHaveBeenCalled()
  })

  it("REV2-003: clears novelReviewEntries during review hydration and guards stale project-switch tokens", async () => {
    let resolveFirst!: (items: unknown[]) => void
    let markFirstReviewStarted!: () => void
    const firstReviewStarted = new Promise<void>((resolve) => {
      markFirstReviewStarted = resolve
    })
    const firstItemsPromise = new Promise<unknown[]>((resolve) => {
      resolveFirst = resolve
    })
    mocks.resetProjectState.mockResolvedValue(undefined)
    mocks.loadNovelConfig.mockResolvedValue(null)
    mocks.loadRevisionFeedbackWindowConfig.mockResolvedValue(null)
    mocks.saveLastProject.mockResolvedValue(undefined)
    mocks.loadScheduledImportConfig.mockResolvedValue(null)
    mocks.listDirectory.mockResolvedValue([])
    mocks.loadChatHistory.mockResolvedValue({ conversations: [], messages: [] })
    mocks.loadNovelSessionStatus.mockResolvedValue(null)
    mocks.hydrateChat.mockReturnValue({ conversations: [], messages: [], focusConversationId: null })
    mocks.loadReviewItems
      .mockImplementationOnce(() => {
        markFirstReviewStarted()
        return firstItemsPromise
      })
      .mockResolvedValueOnce([{ id: "rev-b", title: "B", resolved: false }])

    const p1 = hydrateProjectOnOpen(proj)
    await firstReviewStarted
    const projB: WikiProject = { ...proj, name: "ProjB", path: "/proj-b" }
    const p2 = hydrateProjectOnOpen(projB)
    await p2
    await waitForBackgroundProjectHydration()

    expect(mocks.reviewState.clearNovelReviewEntries).toHaveBeenCalledTimes(1)
    expect(mocks.reviewState.setItems).toHaveBeenCalledTimes(1)
    expect(mocks.reviewState.setItems).toHaveBeenCalledWith([{ id: "rev-b", title: "B", resolved: false }])

    // 旧项目 A 迟到返回时，token 已过期，不得重复清空或覆盖项目 B 的审查项
    resolveFirst([{ id: "rev-a", title: "A", resolved: false }])
    await p1
    expect(mocks.reviewState.clearNovelReviewEntries).toHaveBeenCalledTimes(1)
    expect(mocks.reviewState.setItems).toHaveBeenCalledTimes(1)
  })

  it("propagates a resetProjectState failure to the caller", async () => {
    mocks.resetProjectState.mockRejectedValue(new Error("reset exploded"))

    await expect(hydrateProjectOnOpen(proj)).rejects.toThrow("reset exploded")
  })

  it("restart recovery: running/paused tasks are marked error and rehydrated", async () => {
    mocks.resetProjectState.mockResolvedValue(undefined)
    mocks.loadNovelConfig.mockResolvedValue(null)
    mocks.loadRevisionFeedbackWindowConfig.mockResolvedValue(null)
    mocks.saveLastProject.mockResolvedValue(undefined)
    mocks.loadScheduledImportConfig.mockResolvedValue(null)
    mocks.listDirectory.mockResolvedValue([])
    mocks.loadReviewItems.mockResolvedValue([])
    mocks.loadChatHistory.mockResolvedValue({ conversations: [], messages: [] })
    mocks.loadNovelSessionStatus.mockResolvedValue(null)
    mocks.hydrateChat.mockReturnValue({ conversations: [], messages: [], focusConversationId: null })
    mocks.loadTaskSummaries.mockResolvedValue([
      { id: "t1", status: "running" },
      { id: "t2", status: "paused" },
      { id: "t3", status: "done" },
    ] as never)

    await hydrateProjectOnOpen(proj)
    await waitForBackgroundProjectHydration()

    expect(mocks.bookAnalysisState.hydrateTasks).toHaveBeenCalledWith([
      { id: "t1", status: "error", error: "应用重启，任务已中断" },
      { id: "t2", status: "error", error: "应用重启，任务已中断" },
      { id: "t3", status: "done" },
    ])
    expect(mocks.attachTaskPersistence).toHaveBeenCalledWith(proj.path)
  })

  it("logs task summary load failures without aborting", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    mocks.resetProjectState.mockResolvedValue(undefined)
    mocks.loadNovelConfig.mockResolvedValue(null)
    mocks.loadRevisionFeedbackWindowConfig.mockResolvedValue(null)
    mocks.saveLastProject.mockResolvedValue(undefined)
    mocks.loadScheduledImportConfig.mockResolvedValue(null)
    mocks.listDirectory.mockResolvedValue([])
    mocks.loadReviewItems.mockResolvedValue([])
    mocks.loadChatHistory.mockResolvedValue({ conversations: [], messages: [] })
    mocks.loadNovelSessionStatus.mockResolvedValue(null)
    mocks.hydrateChat.mockReturnValue({ conversations: [], messages: [], focusConversationId: null })
    mocks.loadTaskSummaries.mockRejectedValue(new Error("tasks broken"))

    await expect(hydrateProjectOnOpen(proj)).resolves.toBeUndefined()
    await waitForBackgroundProjectHydration()
    expect(errorSpy).toHaveBeenCalledWith("加载拆书任务失败:", expect.any(Error))
  })

  it("#204.14: unblocks first-frame hydration after coreSettings + fileTree without waiting for slow background tasks", async () => {
    let releaseChat!: () => void
    const hangingChat = new Promise<{ conversations: unknown[]; messages: unknown[] }>((resolve) => {
      releaseChat = () => resolve({ conversations: [], messages: [] })
    })
    mocks.resetProjectState.mockResolvedValue(undefined)
    mocks.loadNovelConfig.mockResolvedValue(null)
    mocks.loadRevisionFeedbackWindowConfig.mockResolvedValue(null)
    mocks.saveLastProject.mockResolvedValue(undefined)
    mocks.loadScheduledImportConfig.mockResolvedValue(null)
    mocks.listDirectory.mockResolvedValue([{ name: "wiki", path: "C:/projects/test/wiki", is_dir: true }])
    mocks.loadReviewItems.mockResolvedValue([])
    mocks.loadChatHistory.mockReturnValue(hangingChat)
    mocks.loadNovelSessionStatus.mockResolvedValue(null)
    mocks.hydrateChat.mockReturnValue({ conversations: [], messages: [], focusConversationId: null })

    // 即使聊天历史加载挂起，hydrateProjectOnOpen 仍必须在 coreSettings + fileTree 完成后立刻返回
    await hydrateProjectOnOpen(proj)
    expect(mocks.wikiState.setFileTree).toHaveBeenCalledTimes(1)
    expect(mocks.chatState.setConversations).not.toHaveBeenCalled()

    releaseChat()
    await waitForBackgroundProjectHydration()
  })
})

describe("hydrateProjectOnOpen 非致命降级分支", () => {
  function seedHappyPath() {
    mocks.resetProjectState.mockResolvedValue(undefined)
    mocks.loadNovelConfig.mockResolvedValue(null)
    mocks.loadRevisionFeedbackWindowConfig.mockResolvedValue(null)
    mocks.saveLastProject.mockResolvedValue(undefined)
    mocks.loadScheduledImportConfig.mockResolvedValue(null)
    mocks.listDirectory.mockResolvedValue([])
    mocks.loadReviewItems.mockResolvedValue([])
    mocks.loadChatHistory.mockResolvedValue({ conversations: [], messages: [] })
    mocks.loadNovelSessionStatus.mockResolvedValue(null)
    mocks.hydrateChat.mockReturnValue({ conversations: [], messages: [], focusConversationId: null })
  }

  it("创建 metrics 目录失败 → 记录错误但不中断打开项目（仍指向当日 JSONL）", async () => {
    seedHappyPath()
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
    mocks.createDirectory.mockRejectedValue(new Error("EACCES: metrics dir"))

    await expect(hydrateProjectOnOpen(proj)).resolves.toBeUndefined()
    await waitForBackgroundProjectHydration()

    expect(consoleError).toHaveBeenCalledWith("创建 LLM 指标目录失败:", expect.any(Error))
    expect(mocks.setMetricsFilePath).toHaveBeenCalledWith(
      `C:/projects/test/.novel/metrics/llm-metrics-${new Date().toISOString().slice(0, 10)}.jsonl`,
    )
    expect(mocks.setContinuityMetricsFilePath).toHaveBeenCalledWith(
      "C:/projects/test/.novel/continuity-metrics.jsonl",
    )
  })

  it("回写 interrupted 失败（磁盘只读）→ 吞错，不阻断项目打开与聊天水合", async () => {
    seedHappyPath()
    mocks.loadNovelSessionStatus.mockResolvedValue({ status: "running", session_id: "s1" })
    mocks.markSessionInterrupted.mockRejectedValue(new Error("EROFS: read-only file system"))

    await expect(hydrateProjectOnOpen(proj)).resolves.toBeUndefined()
    await flushDynamicImports()

    expect(mocks.markSessionInterrupted).toHaveBeenCalledWith(proj.path)
    // 残留在内存里的 running 会话仍被标记为 interrupted 后再水合（不因回写失败丢历史）
    expect(mocks.hydrateChat).toHaveBeenCalled()
    expect(mocks.wikiState.setActiveView).toHaveBeenCalledWith("wiki")
  })

  function seedTauriHappyPath() {
    seedHappyPath()
    mocks.isTauri.mockReturnValue(true)
    mocks.restoreIngestQueue.mockResolvedValue(undefined)
    mocks.restoreDedupQueue.mockResolvedValue(undefined)
    mocks.wikiState.scheduledImportConfig = { enabled: false, path: "C:/projects/test/raw/sources", interval: 60, lastScan: null }
    mocks.loadSourceWatchConfig.mockResolvedValue({ enabled: false })
    mocks.stopProjectFileSync.mockResolvedValue(undefined)
    mocks.wikiState.novelMode = true
  }

  it("S2-PR3: Tauri + novelMode 且 canon_migration 未配置时自动非阻断激活双写迁移", async () => {
    seedTauriHappyPath()
    mocks.loadNovelSessionStatus.mockResolvedValue({ status: "idle" })
    mocks.activateCanonDualMigration.mockClear()

    await expect(hydrateProjectOnOpen(proj)).resolves.toBeUndefined()
    await flushDynamicImports()

    expect(mocks.activateCanonDualMigration).toHaveBeenCalledWith(proj.path)
  })

  it("S2-PR3: canon_migration 已设置 (dual/legacy) 时跳过启动全量回填；激活抛错亦不阻断打开", async () => {
    seedTauriHappyPath()
    mocks.activateCanonDualMigration.mockClear()
    mocks.loadNovelSessionStatus.mockResolvedValueOnce({ status: "idle", canon_migration: "dual" })
    await expect(hydrateProjectOnOpen(proj)).resolves.toBeUndefined()
    await waitForBackgroundProjectHydration()
    expect(mocks.activateCanonDualMigration).not.toHaveBeenCalled()

    seedTauriHappyPath()
    mocks.loadNovelSessionStatus.mockResolvedValueOnce({ status: "idle" })
    mocks.activateCanonDualMigration.mockRejectedValueOnce(new Error("migration failed"))
    await expect(hydrateProjectOnOpen(proj)).resolves.toBeUndefined()
    await flushDynamicImports()
    expect(mocks.activateCanonDualMigration).toHaveBeenCalledTimes(1)
  })

  it("Tauri 打开项目触发启动向量对账，对账抛错仅记 warn 不阻断打开", async () => {
    seedTauriHappyPath()
    mocks.loadNovelSessionStatus.mockResolvedValue({ status: "idle", canon_migration: "dual" })
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    mocks.reconcileStartupVectorsOnOpen.mockRejectedValueOnce(new Error("lancedb locked"))

    await expect(hydrateProjectOnOpen(proj)).resolves.toBeUndefined()
    await flushDynamicImports()

    expect(mocks.reconcileStartupVectorsOnOpen).toHaveBeenCalledWith(proj.path)
    expect(warnSpy).toHaveBeenCalledWith(
      "[composition-root] 启动向量对账失败（非阻断）:",
      expect.any(Error),
    )
  })
})

describe("W7-1 initializeApp single-flight 与 pagehide 单次绑定", () => {
  it("并发 initializeApp() 合并为同一次冷启动加载，结束后允许再次调用", async () => {
    let releaseTheme!: (value: string | null) => void
    mocks.loadTheme.mockImplementationOnce(
      () => new Promise<string | null>((resolve) => { releaseTheme = resolve }),
    )
    mocks.checkForAppUpdate.mockResolvedValue(undefined)
    mocks.initAnalytics.mockResolvedValue(undefined)

    const p1 = initializeApp()
    const p2 = initializeApp()
    await vi.waitFor(() => {
      expect(mocks.loadTheme).toHaveBeenCalledTimes(1)
    })

    releaseTheme("dark")
    await Promise.all([p1, p2])
    expect(mocks.loadTheme).toHaveBeenCalledTimes(1)

    mocks.loadTheme.mockResolvedValueOnce("light")
    await initializeApp()
    expect(mocks.loadTheme).toHaveBeenCalledTimes(2)
  })

  it("同一 window 上重复 initializeApp() 只绑定一次 pagehide 监听器", async () => {
    mocks.checkForAppUpdate.mockResolvedValue(undefined)
    mocks.initAnalytics.mockResolvedValue(undefined)
    const addEventListener = vi.fn()
    vi.stubGlobal("window", { addEventListener })

    await initializeApp()
    await initializeApp()

    const pagehideCalls = addEventListener.mock.calls.filter((c) => c[0] === "pagehide")
    expect(pagehideCalls).toHaveLength(1)
    vi.unstubAllGlobals()
  })

  it("hydrateProjectOnOpen 启动项目级 FTS 重试调度器，项目重置与 pagehide 均停止调度器", async () => {
    mocks.resetProjectState.mockResolvedValue(undefined)
    mocks.loadNovelConfig.mockResolvedValue(null)
    mocks.loadRevisionFeedbackWindowConfig.mockResolvedValue(null)
    mocks.saveLastProject.mockResolvedValue(undefined)
    mocks.loadScheduledImportConfig.mockResolvedValue(null)
    mocks.listDirectory.mockResolvedValue([])
    mocks.loadReviewItems.mockResolvedValue([])
    mocks.loadChatHistory.mockResolvedValue({ conversations: [], messages: [] })
    mocks.loadNovelSessionStatus.mockResolvedValue(null)
    mocks.hydrateChat.mockReturnValue({ conversations: [], messages: [], focusConversationId: null })

    await hydrateProjectOnOpen(proj)
    expect(mocks.startWikiFtsRetryScheduler).toHaveBeenCalledWith(proj.path)

    runRegisteredProjectResetCallbacks()
    expect(mocks.stopWikiFtsRetryScheduler).toHaveBeenCalled()
  })
})
