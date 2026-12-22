import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Conversation, DisplayMessage } from "@/stores/chat-store"
import type { ReviewItem } from "@/stores/review-store"
import type { FileNode, WikiProject } from "@/types/wiki"
import type { GraphEdge, GraphNode } from "./wiki-graph"

const vfs = new Map<string, string>()

const mockReadFile = vi.fn<(path: string) => Promise<string>>()
const mockWriteFile = vi.fn<(path: string, content: string) => Promise<void>>()
const mockWriteFileAtomic = vi.fn<(path: string, content: string) => Promise<void>>()
const mockCreateDirectory = vi.fn<(path: string) => Promise<void>>()
const mockListDirectory = vi.fn<(path: string) => Promise<FileNode[]>>()
const mockFileExists = vi.fn<(path: string) => Promise<boolean>>()
const mockPathIsDirectory = vi.fn<(path: string) => Promise<boolean>>()
const mockOpenProject = vi.fn<(path: string) => Promise<WikiProject>>()
const mockIsTauri = vi.fn<() => boolean>()

const mockToastError = vi.fn<(msg: string) => void>()

// Host ports (used by auto-save & search)
interface MockReviewPortState {
  items: ReviewItem[]
}
interface MockChatPortState {
  conversations: Conversation[]
  messages: DisplayMessage[]
  maxHistoryMessages?: number
  streamingContents: Record<string, string>
}
const reviewListeners = new Set<(state: MockReviewPortState, prev?: MockReviewPortState) => void>()
const chatListeners = new Set<(state: MockChatPortState, prev?: MockChatPortState) => void>()
let reviewPortState: MockReviewPortState = { items: [] }
let chatPortState: MockChatPortState = {
  conversations: [],
  messages: [],
  maxHistoryMessages: 100,
  streamingContents: {},
}
const mockGetOptionalWikiState = vi.fn<
  () => {
    project: { path: string } | null
    dataVersion: number
    offlineMode?: boolean
    embeddingConfig?: { enabled: boolean; endpoint: string; apiKey: string; model: string }
  } | null
>()

// Embedding & Rerank mocks
const mockSearchByEmbedding = vi.fn<
  (pp: string, query: string, cfg: unknown, topK: number, opts?: unknown) => Promise<Array<{ id: string; score: number }>>
>()
const mockTriggerIdleCompaction = vi.fn<(pp: string) => Promise<unknown>>()
const mockListExpectedVectorPageIds = vi.fn<(pp: string) => Promise<string[]>>()
const mockVectorReconcilePages = vi.fn<
  (
    pp: string,
    expected: string[],
    opts?: unknown,
  ) => Promise<{ skipped?: boolean; missing_pages?: string[]; deleted_pages?: string[]; failed_pages?: string[] }>
>()
const mockReconcileStartupVectorsOnOpen = vi.fn<(pp: string) => Promise<void>>()
const mockRerankCandidates = vi.fn()

// PDF client mock
const mockExportPdf = vi.fn()

// Novel / doctor / startup mocks
const mockLoadNovelSessionStatus = vi.fn()
const mockMarkSessionInterrupted = vi.fn()
const mockLoadTaskSummaries = vi.fn()
const mockAttachTaskPersistence = vi.fn()
const mockApplyAntiAiTelemetryConsentOnProjectOpen = vi.fn()
const mockShutdownAntiAiTelemetrySink = vi.fn()
const mockGetCanonRevision = vi.fn()
const mockLoadFanficMergeProposal = vi.fn()
const mockActivateCanonDualMigration = vi.fn()
const mockGetWikiFtsStatsNative = vi.fn()
const mockLoadFtsIndex = vi.fn()
const mockRebuildWikiFtsIndex = vi.fn()
const mockLoadInteractiveGraph = vi.fn()
const mockLintProjectOpenKbWiki = vi.fn()
const mockGetChapterVolumes = vi.fn()

// Web store mock (for project-identity)
const webStoreData = new Map<string, unknown>()
const mockStoreGet = vi.fn<(key: string) => Promise<unknown>>()
const mockStoreSet = vi.fn<(key: string, val: unknown) => Promise<void>>()
const mockGetStore = vi.fn<() => Promise<{ get: typeof mockStoreGet; set: typeof mockStoreSet }>>()

// Composition-root mocks
const mockEnsureLanguageLoaded = vi.fn()
const mockChangeLanguage = vi.fn()
const mockSetMetricsFilePath = vi.fn()
const mockFlushMetrics = vi.fn()
const mockSetContinuityMetricsFilePath = vi.fn()
const mockFlushContinuityMetrics = vi.fn()
const mockCleanupStaleProjectsAndConfigs = vi.fn()
const mockRegisterNovelHostPortsFromStores = vi.fn()
const mockCheckForAppUpdate = vi.fn()
const mockInitAnalytics = vi.fn()
const mockResetProjectState = vi.fn()
const mockLoadEnvLlmDefault = vi.fn()
const mockApplyTheme = vi.fn()
const mockRestoreIngestQueue = vi.fn()
const mockRestoreDedupQueue = vi.fn()
const mockStartProjectFileSync = vi.fn()
const mockStopProjectFileSync = vi.fn()
const mockStartScheduledImport = vi.fn()
const mockHydrateChatHistoryWithInterruptedDeepChapter = vi.fn()

const projectStoreMocks = {
  getLastProject: vi.fn(),
  saveLastProject: vi.fn(),
  loadLlmConfig: vi.fn(),
  loadAiChatModel: vi.fn(),
  loadDefaultLlmModel: vi.fn(),
  loadLanguage: vi.fn(),
  loadEmbeddingConfig: vi.fn(),
  loadProviderConfigs: vi.fn(),
  loadActivePresetId: vi.fn(),
  loadProxyConfig: vi.fn(),
  loadScheduledImportConfig: vi.fn(),
  loadSourceWatchConfig: vi.fn(),
  loadNovelMode: vi.fn(),
  loadNovelConfig: vi.fn(),
  loadRevisionFeedbackWindowConfig: vi.fn(),
  loadTheme: vi.fn(),
  loadMaxHistoryMessages: vi.fn(),
  saveLlmConfig: vi.fn(),
  saveProviderConfigs: vi.fn(),
  saveActivePresetId: vi.fn(),
  migratePlaintextApiKeys: vi.fn(),
  loadAiWorkflowMode: vi.fn(),
}

const wikiStoreState = {
  theme: "system" as string,
  llmConfig: { provider: "openai", apiKey: "", model: "gpt-4o", ollamaUrl: "", customEndpoint: "" },
  novelMode: undefined as boolean | undefined,
  scheduledImportConfig: { enabled: false, path: "", interval: 60, lastScan: null as number | null },
  setTheme: vi.fn((t: string) => { wikiStoreState.theme = t }),
  setLlmConfig: vi.fn((c: typeof wikiStoreState.llmConfig) => { wikiStoreState.llmConfig = c }),
  setAiChatModel: vi.fn(),
  setDefaultLlmModel: vi.fn(),
  setProviderConfigs: vi.fn(),
  setActivePresetId: vi.fn(),
  setEmbeddingConfig: vi.fn(),
  setProxyConfig: vi.fn(),
  setNovelMode: vi.fn((v: boolean) => { wikiStoreState.novelMode = v }),
  setRevisionFeedbackWindowConfig: vi.fn(),
  setNovelConfig: vi.fn(),
  setAiWorkflowMode: vi.fn(),
  setSourceWatchConfig: vi.fn(),
  setScheduledImportConfig: vi.fn((c: typeof wikiStoreState.scheduledImportConfig) => {
    wikiStoreState.scheduledImportConfig = c
  }),
  setChatExpanded: vi.fn(),
  setFileTree: vi.fn(),
  setProject: vi.fn(),
  clearTransientTaskState: vi.fn(),
  setSelectedFile: vi.fn(),
  setActiveView: vi.fn(),
  bumpDataVersion: vi.fn(),
}

const reviewStoreState = {
  clearNovelReviewEntries: vi.fn(),
  setItems: vi.fn(),
}

const chatStoreState = {
  setMaxHistoryMessages: vi.fn(),
  setConversations: vi.fn(),
  setMessages: vi.fn(),
  setActiveConversation: vi.fn(),
}

const bookAnalysisStoreState = {
  hydrateTasks: vi.fn(),
}

vi.mock("@/commands/fs", () => ({
  FsError: class FsError extends Error {
    readonly code: string
    readonly command: string
    readonly details: unknown
    constructor(command: string, message: string, details: unknown) {
      super(message)
      this.name = "FsError"
      this.code = `fs/${command}`
      this.command = command
      this.details = details
    }
  },
  toFsError: (_cmd: string, err: unknown) => (err instanceof Error ? err : new Error(String(err))),
  readFile: (path: string) => mockReadFile(path),
  writeFile: (path: string, content: string) => mockWriteFile(path, content),
  writeFileAtomic: (path: string, content: string) => mockWriteFileAtomic(path, content),
  writeFilesAtomic: async (entries: Array<{ path: string; contents: string }>) => {
    for (const e of entries) await mockWriteFileAtomic(e.path, e.contents)
  },
  createDirectory: (path: string) => mockCreateDirectory(path),
  listDirectory: (path: string) => mockListDirectory(path),
  fileExists: (path: string) => mockFileExists(path),
  pathIsDirectory: (path: string) => mockPathIsDirectory(path),
  openProject: (path: string) => mockOpenProject(path),
  deleteFile: vi.fn(async () => undefined),
  copyFile: vi.fn(async () => undefined),
  copyDirectory: vi.fn(async () => undefined),
  preprocessFile: vi.fn(async () => ""),
  findRelatedWikiPages: vi.fn(async () => []),
  getFileModifiedTime: vi.fn(async () => 0),
  getFileSize: vi.fn(async () => 0),
  getFileMd5: vi.fn(async () => ""),
  readFileAsBase64: vi.fn(async () => ({ base64: "", mime_type: "" })),
  createProject: vi.fn(),
  openProjectFolder: vi.fn(async () => undefined),
  openFileLocation: vi.fn(async () => undefined),
  getExecutableDir: vi.fn(async () => ""),
  getResourceDir: vi.fn(async () => ""),
  pickOpen: vi.fn(async () => null),
  pickSave: vi.fn(async () => null),
}))

vi.mock("@/lib/platform", () => ({
  isTauri: () => mockIsTauri(),
}))

vi.mock("@/lib/toast", () => ({
  toast: { error: (msg: string) => mockToastError(msg) },
}))

vi.mock("@/lib/novel/host-port", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/host-port")>()
  return {
    ...actual,
    getOptionalWikiState: () => mockGetOptionalWikiState(),
    getReviewStorePort: () => ({
      getState: () => reviewPortState,
      subscribe: (listener: (state: MockReviewPortState, prev?: MockReviewPortState) => void) => {
        reviewListeners.add(listener)
        return () => { reviewListeners.delete(listener) }
      },
    }),
    getChatStorePort: () => ({
      getState: () => chatPortState,
      subscribe: (listener: (state: MockChatPortState, prev?: MockChatPortState) => void) => {
        chatListeners.add(listener)
        return () => { chatListeners.delete(listener) }
      },
    }),
  }
})

vi.mock("@/lib/embedding", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/embedding")>()
  return {
    ...actual,
    searchByEmbedding: (pp: string, q: string, cfg: unknown, topK: number, opts?: unknown) =>
      mockSearchByEmbedding(pp, q, cfg, topK, opts),
    triggerIdleCompaction: (pp: string) => mockTriggerIdleCompaction(pp),
    listExpectedVectorPageIds: (pp: string) => mockListExpectedVectorPageIds(pp),
    vectorReconcilePages: (pp: string, expected: string[], opts?: unknown) =>
      mockVectorReconcilePages(pp, expected, opts),
    reconcileStartupVectorsOnOpen: (pp: string) => mockReconcileStartupVectorsOnOpen(pp),
  }
})

vi.mock("@/lib/rerank", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/rerank")>()
  return {
    ...actual,
    rerankCandidates: (...args: unknown[]) => mockRerankCandidates(...args),
  }
})

vi.mock("./export/pdf-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./export/pdf-client")>()
  return {
    ...actual,
    exportPdf: (...args: unknown[]) => mockExportPdf(...args),
  }
})

vi.mock("@/lib/novel/control-plane", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/control-plane")>()
  return {
    ...actual,
    loadNovelSessionStatus: (pp: string) => mockLoadNovelSessionStatus(pp),
  }
})

vi.mock("@/lib/novel/novel-session-status", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/novel-session-status")>()
  return {
    ...actual,
    loadNovelSessionStatus: (pp: string) => mockLoadNovelSessionStatus(pp),
    markSessionInterrupted: (pp: string) => mockMarkSessionInterrupted(pp),
  }
})

vi.mock("@/lib/novel/book-analysis/task-persistence", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/book-analysis/task-persistence")>()
  return {
    ...actual,
    loadTaskSummaries: (pp: string) => mockLoadTaskSummaries(pp),
    attachTaskPersistence: (pp: string) => mockAttachTaskPersistence(pp),
  }
})

vi.mock("@/lib/novel/de-ai/anti-ai-telemetry-wiring", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/de-ai/anti-ai-telemetry-wiring")>()
  return {
    ...actual,
    applyAntiAiTelemetryConsentOnProjectOpen: (pp: string) => mockApplyAntiAiTelemetryConsentOnProjectOpen(pp),
  }
})

vi.mock("@/lib/novel/de-ai/anti-ai-telemetry-sink", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/de-ai/anti-ai-telemetry-sink")>()
  return {
    ...actual,
    shutdownAntiAiTelemetrySink: () => mockShutdownAntiAiTelemetrySink(),
  }
})

vi.mock("@/lib/novel/startup", () => ({
  loadNovelSessionStatus: (pp: string) => mockLoadNovelSessionStatus(pp),
  markSessionInterrupted: (pp: string) => mockMarkSessionInterrupted(pp),
  loadTaskSummaries: (pp: string) => mockLoadTaskSummaries(pp),
  attachTaskPersistence: (pp: string) => mockAttachTaskPersistence(pp),
  applyAntiAiTelemetryConsentOnProjectOpen: (pp: string) => mockApplyAntiAiTelemetryConsentOnProjectOpen(pp),
  shutdownAntiAiTelemetrySink: () => mockShutdownAntiAiTelemetrySink(),
}))

vi.mock("@/lib/novel/canon/canon-backfill", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/canon/canon-backfill")>()
  return {
    ...actual,
    activateCanonDualMigration: (pp: string) => mockActivateCanonDualMigration(pp),
  }
})

vi.mock("@/lib/novel/canon", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/canon")>()
  return {
    ...actual,
    getCanonRevision: (pp: string) => mockGetCanonRevision(pp),
    loadFanficMergeProposal: (pp: string) => mockLoadFanficMergeProposal(pp),
    activateCanonDualMigration: (pp: string) => mockActivateCanonDualMigration(pp),
  }
})

vi.mock("@/lib/novel/context", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/context")>()
  return {
    ...actual,
    getWikiFtsStatsNative: (pp: string) => mockGetWikiFtsStatsNative(pp),
    loadFtsIndex: (pp: string) => mockLoadFtsIndex(pp),
    rebuildWikiFtsIndex: (pp: string) => mockRebuildWikiFtsIndex(pp),
  }
})

vi.mock("@/lib/novel/export-kit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/export-kit")>()
  return {
    ...actual,
    loadInteractiveGraph: (pp: string) => mockLoadInteractiveGraph(pp),
  }
})

vi.mock("@/lib/novel/governance", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/governance")>()
  return {
    ...actual,
    lintProjectOpenKbWiki: (pp: string) => mockLintProjectOpenKbWiki(pp),
  }
})

vi.mock("@/lib/novel/director", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/director")>()
  return {
    ...actual,
    getChapterVolumes: (pp: string, ch: number) => mockGetChapterVolumes(pp, ch),
  }
})

vi.mock("@/lib/web-store", () => ({
  getStore: () => mockGetStore(),
}))

vi.mock("@/i18n", () => ({
  default: {
    t: (key: string, params?: Record<string, unknown>) => `${key}:${String(params?.error ?? "")}`,
    changeLanguage: (lang: string) => mockChangeLanguage(lang),
  },
  ensureLanguageLoaded: (lang: string) => mockEnsureLanguageLoaded(lang),
}))

vi.mock("@/stores/wiki-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/wiki-store")>()
  return {
    ...actual,
    useWikiStore: { getState: () => wikiStoreState },
  }
})

vi.mock("@/stores/review-store", () => ({
  useReviewStore: { getState: () => reviewStoreState },
}))

vi.mock("@/stores/chat-store", () => ({
  useChatStore: { getState: () => chatStoreState },
}))

vi.mock("@/stores/book-analysis-store", () => ({
  useBookAnalysisStore: { getState: () => bookAnalysisStoreState },
}))

vi.mock("@/stores/register-novel-host", () => ({
  registerNovelHostPortsFromStores: () => mockRegisterNovelHostPortsFromStores(),
}))

vi.mock("@/lib/llm-metrics", () => ({
  setMetricsFilePath: (p: string) => mockSetMetricsFilePath(p),
  flushMetrics: () => mockFlushMetrics(),
  setContinuityMetricsFilePath: (p: string) => mockSetContinuityMetricsFilePath(p),
  flushContinuityMetrics: () => mockFlushContinuityMetrics(),
}))

vi.mock("@/lib/project-store", () => ({
  getLastProject: () => projectStoreMocks.getLastProject(),
  saveLastProject: (p: WikiProject) => projectStoreMocks.saveLastProject(p),
  loadLlmConfig: () => projectStoreMocks.loadLlmConfig(),
  loadAiChatModel: () => projectStoreMocks.loadAiChatModel(),
  loadDefaultLlmModel: () => projectStoreMocks.loadDefaultLlmModel(),
  loadLanguage: () => projectStoreMocks.loadLanguage(),
  loadEmbeddingConfig: () => projectStoreMocks.loadEmbeddingConfig(),
  loadProviderConfigs: () => projectStoreMocks.loadProviderConfigs(),
  loadActivePresetId: () => projectStoreMocks.loadActivePresetId(),
  loadProxyConfig: () => projectStoreMocks.loadProxyConfig(),
  loadScheduledImportConfig: (pp: string) => projectStoreMocks.loadScheduledImportConfig(pp),
  loadSourceWatchConfig: (id: string, pp: string) => projectStoreMocks.loadSourceWatchConfig(id, pp),
  loadNovelMode: () => projectStoreMocks.loadNovelMode(),
  loadNovelConfig: (id: string, pp: string) => projectStoreMocks.loadNovelConfig(id, pp),
  loadRevisionFeedbackWindowConfig: (id?: string, pp?: string) =>
    projectStoreMocks.loadRevisionFeedbackWindowConfig(id, pp),
  loadTheme: () => projectStoreMocks.loadTheme(),
  loadMaxHistoryMessages: () => projectStoreMocks.loadMaxHistoryMessages(),
  saveLlmConfig: (c: unknown) => projectStoreMocks.saveLlmConfig(c),
  saveProviderConfigs: (c: unknown) => projectStoreMocks.saveProviderConfigs(c),
  saveActivePresetId: (id: string) => projectStoreMocks.saveActivePresetId(id),
  migratePlaintextApiKeys: () => projectStoreMocks.migratePlaintextApiKeys(),
  loadAiWorkflowMode: () => projectStoreMocks.loadAiWorkflowMode(),
}))

vi.mock("@/lib/project-config-gc", () => ({
  cleanupStaleProjectsAndConfigs: () => mockCleanupStaleProjectsAndConfigs(),
}))

vi.mock("@/lib/app-updater", () => ({
  checkForAppUpdate: (opts?: unknown) => mockCheckForAppUpdate(opts),
}))

vi.mock("@/lib/analytics", () => ({
  initAnalytics: () => mockInitAnalytics(),
}))

vi.mock("@/lib/reset-project-state", () => ({
  resetProjectState: () => mockResetProjectState(),
}))

vi.mock("@/lib/env-llm-defaults", () => ({
  loadEnvLlmDefault: () => mockLoadEnvLlmDefault(),
}))

vi.mock("@/lib/theme-utils", () => ({
  applyTheme: (t: string) => mockApplyTheme(t),
}))

vi.mock("@/lib/ingest-queue", () => ({
  restoreQueue: (id: string, pp: string) => mockRestoreIngestQueue(id, pp),
}))

vi.mock("@/lib/dedup-queue", () => ({
  restoreQueue: (id: string, pp: string) => mockRestoreDedupQueue(id, pp),
}))

vi.mock("@/lib/project-file-sync", () => ({
  startProjectFileSync: (proj: WikiProject, cfg: unknown) => mockStartProjectFileSync(proj, cfg),
  stopProjectFileSync: () => mockStopProjectFileSync(),
}))

vi.mock("@/lib/scheduled-import", () => ({
  startScheduledImport: (proj: WikiProject, cfg: unknown) => mockStartScheduledImport(proj, cfg),
}))

vi.mock("@/lib/chat/resume", () => ({
  hydrateChatHistoryWithInterruptedDeepChapter: (chat: unknown, status: unknown) =>
    mockHydrateChatHistoryWithInterruptedDeepChapter(chat, status),
}))

import { runLifecycleFlushes } from "@/lib/lifecycle-flush"
import { LLM_PRESETS } from "@/lib/llm-config/llm-presets"
import { runRegisteredProjectResetCallbacks } from "@/lib/project-reset-registry"
import { flushAutoSave, runWithAutoSaveSuspended, setupAutoSave } from "./auto-save"
import { hydrateProjectOnOpen, initializeApp } from "./composition-root"
import {
  collectDoctorExtras,
  collectUserAuthorizedDiagnosticBundle,
  safeRebuildFtsIndex,
  safeRunVectorReconcile,
  safeTriggerVectorCompaction,
} from "./doctor-extras"
import {
  appendManuscriptExportHistory,
  assertChapterFinalForExport,
  deriveVerifiedExportParagraphs,
  exportConfirmedChapterPdf,
  exportHistoryPath,
  loadManuscriptExportHistory,
  loadPdfExportHistory,
  markExportHistorySourceMissing,
  type ManuscriptExportHistoryEntry,
} from "./export/pdf-export-gate"
import {
  clampLouvainResolution,
  computeNodeHops,
  computePageRank,
  findSharedNeighbors,
  findShortestPath,
  runLouvainClustering,
} from "./graph-algorithms"
import {
  appendRelationToMarkdown,
  connectGraphNodesInWiki,
  formatRelationMarkdownEntry,
  resolveRelationDisplayLabel,
} from "./graph-relation-writer"
import {
  buildRetrievalGraph,
  calculateRelevance,
  clearGraphCache,
  getRelatedNodes,
} from "./graph-relevance"
import {
  consumeSseStreamLine,
  createResponsesTextParser,
  createResponsesToolDeltaParser,
  createSseStreamTracker,
  extractAnthropicUsage,
  extractOpenAiUsage,
  extractResponsesUsage,
  extractSseErrorEvent,
  getSseStreamEndError,
  parseAnthropicLine,
  parseAnthropicThinkingDelta,
  parseAnthropicToolDelta,
  parseGoogleToolDelta,
  parseOpenAiLine,
  parseOpenAiToolDelta,
  parseSseDataPayload,
  readSseByteStream,
} from "./llm-stream-parsers"
import {
  __resetPersistCorruptionGuardsForTest,
  clearPersistCaches,
  loadChatHistory,
  loadReviewItems,
  saveChatHistory,
  saveReviewItems,
} from "./persist"
import {
  canonicalProjectPath,
  ensureProjectId,
  getProjectIdByPath,
  getProjectPathById,
  loadRegistry,
  pruneStaleProjects,
  removeProjectFromRegistry,
  upsertProjectInfo,
} from "./project-identity"
import {
  invalidateWikiSearchCache,
  readWikiFileCached,
  searchWiki,
  tokenizeQuery,
} from "./search"

function makeGraphNode(id: string, overrides: Partial<GraphNode> = {}): GraphNode {
  return {
    id,
    label: overrides.label ?? id,
    path: overrides.path ?? `wiki/entities/${id}.md`,
    type: overrides.type ?? "entity",
    linkCount: overrides.linkCount ?? 1,
    ...overrides,
  } as GraphNode
}

function makeGraphEdge(source: string, target: string, overrides: Partial<GraphEdge> = {}): GraphEdge {
  return {
    source,
    target,
    weight: overrides.weight ?? 1,
    relation: overrides.relation,
    ...overrides,
  } as GraphEdge
}

function makeConv(id: string, title = "会话", updatedAt = 1000): Conversation {
  return { id, title, createdAt: 1000, updatedAt, deAiMode: false }
}

function makeMsg(id: string, conversationId: string, content = "hi"): DisplayMessage {
  return { id, conversationId, role: "user", content, timestamp: 1000 } as DisplayMessage
}

function makeReviewItem(id: string): ReviewItem {
  return { id, title: `item-${id}`, status: "pending" } as unknown as ReviewItem
}

function makeReader(chunks: string[], opts?: { cancelError?: unknown; omitCancel?: boolean }) {
  const enc = new TextEncoder()
  let idx = 0
  const reader: {
    read: () => Promise<{ done: boolean; value?: Uint8Array }>
    cancel?: () => Promise<void>
  } = {
    read: async () => {
      if (idx < chunks.length) {
        return { done: false, value: enc.encode(chunks[idx++]!) }
      }
      return { done: true, value: undefined }
    },
  }
  if (!opts?.omitCancel) {
    reader.cancel = async () => {
      if (opts?.cancelError !== undefined) throw opts.cancelError
    }
  }
  return reader as unknown as ReadableStreamDefaultReader<Uint8Array>
}

describe("lib-infra-wave2 coverage", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vfs.clear()
    webStoreData.clear()
    reviewListeners.clear()
    chatListeners.clear()
    reviewPortState = { items: [] }
    chatPortState = { conversations: [], messages: [], maxHistoryMessages: 100, streamingContents: {} }
    clearGraphCache()
    __resetPersistCorruptionGuardsForTest()
    invalidateWikiSearchCache()

    mockReadFile.mockReset()
    mockWriteFile.mockReset()
    mockWriteFileAtomic.mockReset()
    mockCreateDirectory.mockReset()
    mockListDirectory.mockReset()
    mockFileExists.mockReset()
    mockPathIsDirectory.mockReset()
    mockOpenProject.mockReset()
    mockLoadNovelSessionStatus.mockReset()
    mockMarkSessionInterrupted.mockReset()
    mockExportPdf.mockReset()
    mockIsTauri.mockReturnValue(true)
    mockReadFile.mockImplementation(async (p) => {
      if (vfs.has(p)) return vfs.get(p)!
      throw new Error(`ENOENT: no such file ${p}`)
    })
    mockWriteFile.mockImplementation(async (p, c) => { vfs.set(p, c) })
    mockWriteFileAtomic.mockImplementation(async (p, c) => { vfs.set(p, c) })
    mockCreateDirectory.mockResolvedValue(undefined)
    mockListDirectory.mockResolvedValue([])
    mockFileExists.mockImplementation(async (p) => vfs.has(p))
    mockPathIsDirectory.mockResolvedValue(true)
    mockGetOptionalWikiState.mockReturnValue({ project: { path: "/proj" }, dataVersion: 1, offlineMode: false })
    mockStoreGet.mockImplementation(async (k) => webStoreData.get(k))
    mockStoreSet.mockImplementation(async (k, v) => { webStoreData.set(k, v) })
    mockGetStore.mockResolvedValue({ get: mockStoreGet, set: mockStoreSet })
  })

  afterEach(() => {
    vi.useRealTimers()
    Reflect.deleteProperty(globalThis, "window")
  })

  describe("llm-stream-parsers.ts", () => {
    it("covers parseSseDataPayload, extractSseErrorEvent, tracker, and readSseByteStream", async () => {
      expect(parseSseDataPayload("event: message")).toEqual({ ok: false, skipped: true })
      expect(parseSseDataPayload("data:   ")).toEqual({ ok: false, skipped: true })
      expect(parseSseDataPayload("data: [DONE]")).toEqual({ ok: false, skipped: true })
      expect(parseSseDataPayload('data:{"a":1}')).toEqual({ ok: true, value: { a: 1 } })
      expect(parseSseDataPayload("data: {bad").ok).toBe(false)

      // extractSseErrorEvent: array, primitive, error string/object, type=error, response.failed, errorEvent fallback
      expect(extractSseErrorEvent([{ error: "boom" }])).toBe("SSE stream error: boom")
      expect(extractSseErrorEvent([{ ok: 1 }])).toBeNull()
      expect(extractSseErrorEvent([{ ok: 1 }], "error")).toBe("SSE stream error (error)")
      expect(extractSseErrorEvent("raw text", "error")).toBe("SSE stream error (error): raw text")
      expect(extractSseErrorEvent(123, "response.error")).toBe("SSE stream error (response.error)")
      expect(extractSseErrorEvent(123)).toBeNull()
      expect(extractSseErrorEvent({ error: "rate limited", code: 429 })).toBe(
        "SSE stream error (HTTP 429): rate limited",
      )
      expect(extractSseErrorEvent({ error: "bad", code: 9999 })).toBe("SSE stream error (9999): bad")
      expect(extractSseErrorEvent({ error: "bad", type: "error" })).toBe("SSE stream error: bad")
      expect(extractSseErrorEvent({ error: "bad", type: "overloaded" })).toBe(
        "SSE stream error (overloaded): bad",
      )
      expect(extractSseErrorEvent({ error: { code: "E1", status: 500, type: "api", detail: "down" } })).toBe(
        "SSE stream error (E1, HTTP 500, api): down",
      )
      expect(extractSseErrorEvent({ error: { reason: "quota" } })).toBe("SSE stream error: quota")
      expect(extractSseErrorEvent({ error: { error: "nested" } })).toBe("SSE stream error: nested")
      expect(extractSseErrorEvent({ error: { type: "only_tag" } })).toBe("SSE stream error (only_tag)")
      expect(extractSseErrorEvent({ error: {} })).toBe("SSE stream error: upstream error payload")
      expect(extractSseErrorEvent({ error: false })).toBeNull()
      expect(extractSseErrorEvent({ type: "error", message: "anthropic fail" })).toBe(
        "SSE stream error (error): anthropic fail",
      )
      expect(extractSseErrorEvent({ type: "error" })).toBe("SSE stream error (error)")
      expect(
        extractSseErrorEvent({ type: "response.failed", response: { error: { code: "bad", message: "oops" } } }),
      ).toBe("SSE stream error (response.failed, bad): oops")
      expect(
        extractSseErrorEvent({ type: "response.failed", response: { error: {} } }),
      ).toBe("SSE stream error (response.failed)")
      expect(
        extractSseErrorEvent({ type: "response.error", response: { error: "str fail" } }),
      ).toBe("SSE stream error (response.error): str fail")
      expect(
        extractSseErrorEvent({ response: { status: "failed", incomplete_details: { reason: "max_tokens" } } }),
      ).toBe("SSE stream error (response.failed): max_tokens")
      expect(extractSseErrorEvent({ response: { status: "failed" } })).toBe(
        "SSE stream error (response.failed)",
      )
      expect(extractSseErrorEvent({ message: "evt msg" }, "error")).toBe("SSE stream error (error): evt msg")
      expect(extractSseErrorEvent({ custom: 1 }, "error")).toBe("SSE stream error (error)")
      const circular: Record<string, unknown> = {}
      circular.self = circular
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
      expect(extractSseErrorEvent(circular, "error")).toBe("SSE stream error (error)")

      // consumeSseStreamLine & getSseStreamEndError
      const tr = createSseStreamTracker()
      expect(consumeSseStreamLine(tr, "")).toEqual({ kind: "ignore" })
      expect(consumeSseStreamLine(tr, ": ping")).toEqual({ kind: "ignore" })
      expect(consumeSseStreamLine(tr, "id: 1")).toEqual({ kind: "ignore" })
      expect(consumeSseStreamLine(tr, "retry: 100")).toEqual({ kind: "ignore" })
      expect(consumeSseStreamLine(tr, "event:   ")).toEqual({ kind: "ignore" })
      expect(consumeSseStreamLine(tr, "data: ")).toEqual({ kind: "ignore" })
      expect(consumeSseStreamLine(tr, "data: [DONE]")).toEqual({ kind: "ignore" })
      expect(consumeSseStreamLine(tr, "data: {not-json").kind).toBe("bad_json")
      expect(getSseStreamEndError(tr, false)?.message).toContain("failed JSON parsing")
      tr.lastBadJsonError = undefined
      expect(getSseStreamEndError(tr, false)?.message).toBe(
        "SSE stream parse error: all 1 data frame(s) failed JSON parsing with no valid output",
      )
      expect(getSseStreamEndError(tr, true)).toBeNull()

      expect(consumeSseStreamLine(tr, "event: error")).toEqual({ kind: "ignore" })
      expect(consumeSseStreamLine(tr, "data: raw gateway err")).toEqual({
        kind: "stream_error",
        message: "SSE stream error (error): raw gateway err",
      })
      expect(consumeSseStreamLine(tr, "")).toEqual({ kind: "ignore" })
      expect(consumeSseStreamLine(tr, '{"error":"bare json err"}')).toEqual({
        kind: "stream_error",
        message: "SSE stream error: bare json err",
      })
      expect(consumeSseStreamLine(tr, '[{"error":"arr err"}]')).toEqual({
        kind: "stream_error",
        message: "SSE stream error: arr err",
      })
      expect(consumeSseStreamLine(tr, "{bad bare}")).toEqual({ kind: "ignore" })
      expect(consumeSseStreamLine(tr, "plain ignored")).toEqual({ kind: "ignore" })

      // readSseByteStream: split lines, bad json, trailing data buffer, mid-stream error with cancel error, trailing error
      const badJsonCb = vi.fn()
      const onChunkCb = vi.fn()
      const resEof = await readSseByteStream({
        reader: makeReader(['data: {"a":', '1}\ndata: {bad\ndata: {"b":2}']),
        decoder: new TextDecoder(),
        onChunk: onChunkCb,
        onBadJson: badJsonCb,
        onData: (_line, parsed) => Boolean((parsed as { a?: number }).a),
      })
      expect(resEof.kind).toBe("eof")
      if (resEof.kind === "eof") {
        expect(resEof.hasMeaningfulOutput).toBe(true)
        expect(resEof.tracker.validDataFrames).toBe(2)
        expect(resEof.tracker.badJsonFrames).toBe(1)
      }
      expect(badJsonCb).toHaveBeenCalledTimes(1)
      expect(onChunkCb).toHaveBeenCalled()

      const cancelErrCb = vi.fn()
      const resMidErr = await readSseByteStream({
        reader: makeReader(['data: {"error":"mid"}\n'], { cancelError: new Error("cancel boom") }),
        decoder: new TextDecoder(),
        onData: () => false,
        onCancelError: cancelErrCb,
      })
      expect(resMidErr.kind).toBe("stream_error")
      expect(cancelErrCb).toHaveBeenCalledTimes(1)

      const resTailErr = await readSseByteStream({
        reader: makeReader(['data: {"error":"tail"}'], { cancelError: "str cancel err" }),
        decoder: new TextDecoder(),
        onData: () => false,
      })
      expect(resTailErr.kind).toBe("stream_error")

      const resNoCancel = await readSseByteStream({
        reader: makeReader(['data: {"error":"nocancel"}\n'], { omitCancel: true }),
        decoder: new TextDecoder(),
        onData: () => false,
      })
      expect(resNoCancel.kind).toBe("stream_error")
      warnSpy.mockRestore()
    })

    it("covers OpenAI, Responses, Anthropic, and Google line/tool/usage/thinking parsers", () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})

      // OpenAI chat
      expect(parseOpenAiLine('data: {"choices":[{"delta":{"content":"hi"}}]}')).toBe("hi")
      expect(parseOpenAiLine("data: {bad")).toBeNull()
      expect(parseOpenAiLine("event: ping")).toBeNull()
      expect(parseOpenAiLine("", { choices: [{}] })).toBeNull()

      expect(
        parseOpenAiToolDelta('data: {"choices":[{"delta":{"tool_calls":[{"index":2,"id":"c1","function":{"name":"fn","arguments":"{}"}},{"function":{}}]}}]}'),
      ).toEqual([{ index: 2, id: "c1", name: "fn", arguments: "{}" }, { index: 1 }])
      expect(parseOpenAiToolDelta("", { choices: [{ delta: { tool_calls: [] } }] })).toBeNull()
      expect(parseOpenAiToolDelta("event: x")).toBeNull()

      expect(
        extractOpenAiUsage("", {
          usage: { prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 30 } },
        }),
      ).toEqual({ input: 100, output: 20, cachedInput: 30 })
      expect(
        extractOpenAiUsage("", {
          usage: { input_tokens: 50, output_tokens: 10, input_tokens_details: { cached_tokens: 5 } },
        }),
      ).toEqual({ input: 50, output: 10, cachedInput: 5 })
      expect(
        extractOpenAiUsage("", {
          usage: { prompt_cache_hit_tokens: 40, prompt_cache_miss_tokens: 10 },
        }),
      ).toEqual({ input: 50, output: 0, cachedInput: 40 })
      expect(extractOpenAiUsage("", { usage: {} })).toEqual({ input: 0, output: 0 })
      expect(extractOpenAiUsage("event: x")).toBeNull()

      // Responses text parser
      const rText1 = createResponsesTextParser()
      expect(rText1("event: x")).toBeNull()
      expect(rText1("", { type: "response.output_text.delta", delta: "" })).toBeNull()
      expect(rText1("", { type: "response.output_text.delta", delta: "hel" })).toBe("hel")
      expect(rText1("", { type: "response.completed", response: { output_text: "hello" } })).toBeNull()
      expect(rText1("", { type: "other" })).toBeNull()

      const rText2 = createResponsesTextParser()
      expect(
        rText2("", {
          type: "response.completed",
          response: { output: [{ content: [{ type: "output_text", text: "from-out" }] }] },
        }),
      ).toBe("from-out")
      expect(rText2("", { type: "response.output_text.delta", delta: "late" })).toBeNull()
      expect(rText2("", { type: "response.completed", response: { output_text: "dup" } })).toBeNull()

      const rText3 = createResponsesTextParser()
      expect(rText3("", { type: "response.completed", response: { output_text: "" } })).toBeNull()
      expect(rText3("", { type: "response.completed", response: { output_text: "fallback-text" } })).toBe(
        "fallback-text",
      )

      // Responses tool delta parser
      const rTool = createResponsesToolDeltaParser()
      expect(rTool("event: x")).toBeNull()
      expect(
        rTool("", {
          type: "response.output_item.added",
          output_index: 1,
          item: { type: "function_call", id: "it1", call_id: "call1", name: "search", arguments: '{"q":' },
        }),
      ).toEqual([{ index: 1, id: "call1", name: "search", arguments: '{"q":' }])
      // 别名命中 + delta + done 被抑制（因为已有 sawDelta）
      expect(rTool("", { type: "response.function_call_arguments.delta", item_id: "call1", delta: '"a"}' })).toEqual([
        { index: 1, arguments: '"a"}' },
      ])
      expect(rTool("", { type: "response.function_call_arguments.delta", item_id: "call1", delta: "" })).toBeNull()
      expect(rTool("", { type: "response.function_call_arguments.done", item_id: "it1", arguments: '{"q":"a"}' })).toBeNull()
      // 终态后迟到 delta 丢弃
      expect(rTool("", { type: "response.function_call_arguments.delta", item_id: "it1", delta: "extra" })).toBeNull()
      // 匿名 added（无 id/call_id/output_index）与仅 done 路径
      expect(rTool("", { type: "response.output_item.added", item: { type: "function_call", name: "anon" } })).toEqual([
        { index: 2, name: "anon" },
      ])
      expect(rTool("", { type: "response.function_call_arguments.done", arguments: '{"x":1}' })).toEqual([
        { index: 2, arguments: '{"x":1}' },
      ])
      expect(rTool("", { type: "response.function_call_arguments.done", arguments: "" })).toBeNull()
      // 全新 item_id 无 output_index + 仅 item.id
      expect(rTool("", { type: "response.output_item.added", item: { type: "function_call", id: "only-id" } })).toEqual([
        { index: 3, id: "only-id" },
      ])
      expect(rTool("", { type: "response.function_call_arguments.delta", item_id: "brand-new", delta: "{" })).toEqual([
        { index: 4, arguments: "{" },
      ])
      expect(rTool("", { type: "unrelated" })).toBeNull()

      // Responses usage
      expect(
        extractResponsesUsage("", {
          type: "response.completed",
          response: { usage: { input_tokens: 80, output_tokens: 15, input_tokens_details: { cached_tokens: 20 } } },
        }),
      ).toEqual({ input: 80, output: 15, cachedInput: 20 })
      expect(
        extractResponsesUsage("", { type: "response.completed", response: { usage: {} } }),
      ).toEqual({ input: 0, output: 0 })
      expect(extractResponsesUsage("", { type: "other" })).toBeNull()

      // Anthropic text, usage, tool, thinking
      expect(parseAnthropicLine("", { type: "content_block_delta", delta: { type: "text_delta", text: "你好" } })).toBe("你好")
      expect(parseAnthropicLine("", { type: "content_block_delta", delta: { type: "text_delta" } })).toBeNull()
      expect(parseAnthropicLine("", { type: "ping" })).toBeNull()

      expect(
        extractAnthropicUsage("", {
          type: "message_start",
          message: {
            usage: { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 5, cache_creation_input_tokens: 3 },
          },
        }),
      ).toEqual({ input: 18, output: 2, cachedInput: 5, cacheWriteInput: 3 })
      expect(
        extractAnthropicUsage("", { type: "message_start", message: { usage: {} } }),
      ).toEqual({ input: 0, output: 0 })
      expect(extractAnthropicUsage("", { type: "message_delta", usage: { output_tokens: 9 } })).toEqual({
        input: 0,
        output: 9,
      })
      expect(extractAnthropicUsage("", { type: "ping" })).toBeNull()
      expect(extractAnthropicUsage("event: x")).toBeNull()

      expect(
        parseAnthropicToolDelta("", {
          type: "content_block_start",
          index: 1,
          content_block: { type: "tool_use", id: "tu1", name: "read" },
        }),
      ).toEqual([{ index: 1, id: "tu1", name: "read", arguments: "" }])
      expect(
        parseAnthropicToolDelta("", {
          type: "content_block_start",
          content_block: { type: "tool_use", name: "no_id" },
        }),
      ).toEqual([{ index: 0, name: "no_id", arguments: "" }])
      expect(
        parseAnthropicToolDelta("", { type: "content_block_start", content_block: { type: "tool_use" } }),
      ).toBeNull()
      expect(
        parseAnthropicToolDelta("", {
          type: "content_block_delta",
          delta: { type: "input_json_delta", partial_json: '{"k":1}' },
        }),
      ).toEqual([{ index: 0, arguments: '{"k":1}' }])
      expect(parseAnthropicToolDelta("", { type: "ping" })).toBeNull()
      expect(parseAnthropicToolDelta("event: x")).toBeNull()

      // Google tool delta
      expect(
        parseGoogleToolDelta("", {
          candidates: [
            {
              content: {
                parts: [
                  { functionCall: { name: "f1", args: { a: 1 } } },
                  { functionCall: {} },
                  { functionCall: { name: "f2" } },
                ],
              },
            },
          ],
        }),
      ).toEqual([
        { index: 0, name: "f1", arguments: '{"a":1}' },
        { index: 1, name: "f2", arguments: "{}" },
      ])
      expect(parseGoogleToolDelta("", { candidates: [{ content: { parts: [{}] } }] })).toBeNull()
      expect(parseGoogleToolDelta("", { candidates: [] })).toBeNull()
      expect(parseGoogleToolDelta("event: x")).toBeNull()

      // Anthropic thinking delta
      expect(
        parseAnthropicThinkingDelta("", {
          type: "content_block_start",
          index: 2,
          content_block: { type: "thinking", thinking: "hmm" },
        }),
      ).toEqual([{ kind: "block_start", index: 2, block: { type: "thinking", thinking: "hmm" } }])
      expect(
        parseAnthropicThinkingDelta("", {
          type: "content_block_start",
          content_block: { type: "redacted_thinking", data: "enc" },
        }),
      ).toEqual([{ kind: "block_start", index: 0, block: { type: "redacted_thinking", data: "enc" } }])
      expect(
        parseAnthropicThinkingDelta("", { type: "content_block_start", content_block: { type: "text" } }),
      ).toBeNull()
      expect(
        parseAnthropicThinkingDelta("", {
          type: "content_block_delta",
          delta: { type: "thinking_delta", thinking: "step" },
        }),
      ).toEqual([{ kind: "text", index: 0, text: "step" }])
      expect(
        parseAnthropicThinkingDelta("", {
          type: "content_block_delta",
          delta: { type: "signature_delta", signature: "sig1" },
        }),
      ).toEqual([{ kind: "signature", index: 0, signature: "sig1" }])
      expect(
        parseAnthropicThinkingDelta("", { type: "content_block_delta", delta: { type: "text_delta" } }),
      ).toBeNull()
      expect(parseAnthropicThinkingDelta("", { type: "ping" })).toBeNull()
      expect(parseAnthropicThinkingDelta("event: x")).toBeNull()

      warnSpy.mockRestore()
    })
  })

  describe("graph-algorithms.ts", () => {
    it("covers Louvain clustering, PageRank, shortest path, shared neighbors, and node hops", () => {
      expect(clampLouvainResolution(Number.NaN)).toBe(1.0)
      expect(clampLouvainResolution(0.01)).toBe(0.1)
      expect(clampLouvainResolution(9.9)).toBe(3.0)
      expect(clampLouvainResolution(1.26)).toBe(1.3)

      expect(runLouvainClustering([], []).communities).toEqual([])
      expect(computePageRank([], []).ranked).toEqual([])

      const nodes = [
        makeGraphNode("a", { label: "甲", linkCount: 5 }),
        makeGraphNode("a", { label: "甲dup", linkCount: 5 }),
        makeGraphNode("b", { label: "乙", linkCount: 3 }),
        makeGraphNode("c", { label: "", linkCount: 2 }),
        makeGraphNode("d", { label: "丁", linkCount: undefined as unknown as number }),
        makeGraphNode("x", { label: "戊", linkCount: 1 }),
        makeGraphNode("y", { label: "己", linkCount: 1 }),
        makeGraphNode("iso", { label: "孤岛", linkCount: 0 }),
      ]
      const edges = [
        makeGraphEdge("a", "a", { weight: 2 }),
        makeGraphEdge("a", "ghost", { weight: 1 }),
        makeGraphEdge("a", "b", { weight: 0, relation: " 结盟 " }),
        makeGraphEdge("a", "b", { weight: 1, relation: "结盟" }),
        makeGraphEdge("b", "a", { weight: 2, relation: "结盟" }),
        makeGraphEdge("b", "c", { weight: Number.NaN, relation: undefined }),
        makeGraphEdge("d", "c", { weight: 1.5, relation: "敌对" }),
        makeGraphEdge("a", "d", { weight: 1, relation: "认识" }),
        makeGraphEdge("a", "x", { weight: 1, relation: "提及" }),
        makeGraphEdge("x", "y", { weight: 1, relation: "提及" }),
      ]

      const clustered = runLouvainClustering(nodes, edges, 1.2)
      expect(clustered.resolution).toBe(1.2)
      expect(clustered.communities.length).toBeGreaterThanOrEqual(2)
      expect(clustered.assignments.get("a")).toBeTypeOf("number")

      // 两个等大社区测试 cohesion 二级排序（L136）与缺 linkCount 排序回退（L130），加 3 节点链覆盖同社区无直连边（L124 if:1）
      const equalCommNodes = [
        makeGraphNode("e1", { linkCount: undefined as unknown as number }),
        makeGraphNode("e2", { linkCount: undefined as unknown as number }),
        makeGraphNode("f1", { linkCount: 2 }),
        makeGraphNode("f2", { linkCount: 1 }),
      ]
      const equalCommEdges = [
        makeGraphEdge("e1", "e2", { weight: 5 }),
        makeGraphEdge("f1", "f2", { weight: 5 }),
      ]
      expect(runLouvainClustering(equalCommNodes, equalCommEdges).communities.length).toBe(2)
      const chainNodes = [makeGraphNode("p1"), makeGraphNode("p2"), makeGraphNode("p3")]
      const chainEdges = [
        makeGraphEdge("p1", "p2", { weight: 10 }),
        makeGraphEdge("p2", "p3", { weight: 10 }),
      ]
      expect(runLouvainClustering(chainNodes, chainEdges, 0.5).communities.length).toBe(1)

      // computePageRank：默认参数（L164-165）、自定义参数、对称节点同分字母序（L218）、NaN 阻尼（L215 safeMax=1）
      const prDefault = computePageRank(nodes, edges)
      expect(prDefault.ranked.length).toBe(7)
      const pr = computePageRank(nodes, edges, { damping: 0.85, iterations: 10 })
      expect(pr.ranked.length).toBe(7)
      expect(pr.entries.get("iso")?.isHighImpact).toBe(false)
      expect(pr.ranked.some((e) => e.isHighImpact)).toBe(true)
      const prTie = computePageRank(equalCommNodes, equalCommEdges)
      expect(prTie.ranked.map((r) => r.nodeId)).toEqual(["e1", "e2", "f1", "f2"])
      const prNan = computePageRank(equalCommNodes, equalCommEdges, { damping: Number.NaN, iterations: 5 })
      expect(prNan.ranked.length).toBe(4)

      // Shortest path（含孤立起点 L300）
      expect(findShortestPath(nodes, edges, "", "b").found).toBe(false)
      expect(findShortestPath(nodes, edges, "missing", "b").found).toBe(false)
      expect(findShortestPath(nodes, edges, "a", "a")).toMatchObject({ found: true, nodeIds: ["a"], hops: [] })
      expect(findShortestPath(nodes, edges, "a", "iso").found).toBe(false)
      expect(findShortestPath(nodes, edges, "iso", "a").found).toBe(false)
      const sp = findShortestPath(nodes, edges, "a", "c")
      expect(sp.found).toBe(true)
      expect(sp.hops.length).toBe(2)
      const spRev = findShortestPath(nodes, edges, "c", "d")
      expect(spRev.hops[0]?.direction).toBe("incoming")

      // Shared neighbors（x 只连 a 不连 c，覆盖 rest.every false 分支）
      expect(findSharedNeighbors(edges, ["a"])).toEqual([])
      expect(findSharedNeighbors(edges, ["a", "a"])).toEqual([])
      expect(findSharedNeighbors(edges, ["iso", "a"])).toEqual([])
      expect(findSharedNeighbors(edges, ["a", "c"])).toEqual(["b", "d"])

      // Node hops（含孤立原点 L396 + 多跳闭环重访 L397）
      expect(computeNodeHops(edges, null).size).toBe(0)
      expect(computeNodeHops(edges, "iso", 2).size).toBe(1)
      const hops = computeNodeHops(edges, "a", 1)
      expect(hops.get("a")).toBe(0)
      expect(hops.get("b")).toBe(1)
      expect(hops.has("c")).toBe(false)
      const deepHops = computeNodeHops(edges, "a", 3)
      expect(deepHops.get("c")).toBe(2)
    })
  })

  describe("graph-relation-writer.ts", () => {
    it("formats labels/entries, appends idempotently to markdown sections, and writes wiki files", async () => {
      expect(resolveRelationDisplayLabel("  ")).toBe("影响")
      expect(resolveRelationDisplayLabel("enemy_of")).toBe("敌对")
      expect(resolveRelationDisplayLabel("敌对")).toBe("敌对")
      expect(resolveRelationDisplayLabel("自定义关系")).toBe("自定义关系")

      expect(() => formatRelationMarkdownEntry("  ", "ALLY_OF", undefined, " ")).toThrow("cannot both be empty")
      expect(formatRelationMarkdownEntry("林烬", "ALLY_OF", "并肩作战", "lin-jin")).toEqual({
        mainLine: "- [[lin-jin|林烬]] — 合作",
        block: "- [[lin-jin|林烬]] — 合作\n  - 关联说明：并肩作战",
      })
      expect(formatRelationMarkdownEntry("林烬", "自定义", "备注", "林烬").block).toContain("自定义 — 备注")
      expect(formatRelationMarkdownEntry("林烬", "自定义").block).toContain("关联说明：自定义")
      expect(formatRelationMarkdownEntry("林烬", "", "原因").mainLine).toBe("- [[林烬]] — 影响")

      // 幂等去重
      const dup = appendRelationToMarkdown("## 关联关系\n\n- [[lin-jin]] — 敌对\n", "林烬", "ENEMY_OF", undefined, "lin-jin")
      expect(dup.alreadyExists).toBe(true)

      // 已有章节 + 占位符 `- ` + 后续 `##`
      const withPlaceholder = appendRelationToMarkdown(
        "# 角色\n\n## 人物关系\n\n-\n## 背景\n内容",
        "苏青",
        "ALLY_OF",
      )
      expect(withPlaceholder.alreadyExists).toBe(false)
      expect(withPlaceholder.content).toContain("- [[苏青]] — 合作\n\n## 背景")

      // 已有内容紧接下一 ## 标题
      const withItems = appendRelationToMarkdown(
        "# 角色\n\n## 关系\n- [[甲]] — 认识\n## 备注\n",
        "乙",
        "ENEMY_OF",
      )
      expect(withItems.content).toContain("- [[甲]] — 认识\n- [[乙]] — 敌对\n\n## 备注")

      // 空关系节无空行紧接下一 ## 标题
      const tightEmpty = appendRelationToMarkdown("# 角色\n## Relations\n## Notes\n", "丙", "KNOWS")
      expect(tightEmpty.content).toContain("## Relations\n\n- [[丙]] — 知道\n\n## Notes")

      // 无关系段落追加到文末
      const appended = appendRelationToMarkdown("# 角色\n正文内容", "丁", "AFFECTS")
      expect(appended.content).toContain("## 关联关系\n\n- [[丁]] — 影响")

      // connectGraphNodesInWiki 校验与创建/更新/幂等
      const src = makeGraphNode("src", { label: "源", path: "/proj/wiki/entities/src.md" })
      const tgt = makeGraphNode("tgt", { label: "目标", path: "/proj/wiki/entities/tgt.md" })
      await expect(
        connectGraphNodesInWiki({ projectPath: "/proj", sourceNode: src, targetNode: src, relation: "ALLY_OF" }),
      ).rejects.toThrow("Cannot connect a node to itself")
      await expect(
        connectGraphNodesInWiki({
          projectPath: "   ",
          sourceNode: makeGraphNode("rel", { path: "wiki/entities/rel.md" }),
          targetNode: tgt,
          relation: "ALLY_OF",
        }),
      ).rejects.toThrow("Project path is required")

      const created = await connectGraphNodesInWiki({
        projectPath: "",
        sourceNode: src,
        targetNode: tgt,
        relation: "ALLY_OF",
        reason: "初遇",
      })
      expect(created.createdFile).toBe(true)
      expect(created.alreadyExists).toBe(false)

      const updated = await connectGraphNodesInWiki({
        projectPath: "/proj",
        sourceNode: src,
        targetNode: makeGraphNode("tgt2", { label: "目标2" }),
        relation: "ENEMY_OF",
      })
      expect(updated.createdFile).toBe(false)
      expect(updated.alreadyExists).toBe(false)

      mockWriteFileAtomic.mockClear()
      const idem = await connectGraphNodesInWiki({
        projectPath: "/proj",
        sourceNode: src,
        targetNode: tgt,
        relation: "ALLY_OF",
      })
      expect(idem.alreadyExists).toBe(true)
      expect(mockWriteFileAtomic).not.toHaveBeenCalled()
    })
  })

  describe("graph-relevance.ts", () => {
    it("builds graphs (versioned & auto), caches/evicts, parses links/relations, and computes relevance", async () => {
      const files: FileNode[] = [
        {
          name: "entities",
          path: "/proj/wiki/entities",
          is_dir: true,
          children: [
            { name: "lin-jin.md", path: "/proj/wiki/entities/lin-jin.md", is_dir: false, mtime_ms: 100 },
            { name: "su-qing.md", path: "/proj/wiki/entities/su-qing.md", is_dir: false, mtime_ms: 100 },
            { name: "old-hist.md", path: "/proj/wiki/entities/old-hist.md", is_dir: false, mtime_ms: 100 },
            { name: "broken.md", path: "/proj/wiki/entities/broken.md", is_dir: false, mtime_ms: 100 },
            { name: "note.txt", path: "/proj/wiki/entities/note.txt", is_dir: false },
          ],
        },
        { name: "jade-seal.md", path: "/proj/wiki/jade-seal.md", is_dir: false, mtime_ms: 100 },
        { name: "JADE-SEAL.md", path: "/proj/wiki/JADE-SEAL.md", is_dir: false, mtime_ms: 100 },
        { name: "plain.md", path: "/proj/wiki/plain.md", is_dir: false, mtime_ms: 100 },
      ]
      vfs.set(
        "/proj/wiki/entities/lin-jin.md",
        "---\ntitle: [\"林烬\"]\ntype: entity\nsources:\n  - src1\n  - src2\n---\n[[Su Qing]] 与 [[jade-seal|玉印]] 及 [[lin-jin]] [[missing]]\n- [[苏青]] — 合作\n- [[苏青]] — 影响\n- [[lin-jin]] — 合作\n- [[ghost-rel]] — 敌对\n- [[jade-seal]] : 未知关系",
      )
      vfs.set(
        "/proj/wiki/entities/su-qing.md",
        "---\ntype: []\nsources: [src1, , \"src3\"]\n---\n# 苏青\n提到 [[林烬]] 和 [[jade-seal]]\n- [[lin-jin]] — 敌对",
      )
      vfs.set("/proj/wiki/entities/old-hist.md", "---\nis_historical: true\n---\n# 历史")
      vfs.set(
        "/proj/wiki/jade-seal.md",
        "---\nbroken_yaml: [unclosed\nsources:\n  - \"raw-src1\"\n  - raw-src2\n  not-an-item\n---\n无标题正文，链接 [[lin-jin]]",
      )
      vfs.set("/proj/wiki/JADE-SEAL.md", "---\ntitle: []\n---\n# 林烬\n重复大小写与重名标题")
      vfs.set("/proj/wiki/plain.md", "纯正文无 frontmatter")

      mockListDirectory.mockResolvedValue(files)
      // broken.md 不在 vfs 中，触发 readFile catch 分支
      const g1 = await buildRetrievalGraph("/proj", 1)
      expect(g1.nodes.size).toBe(5)
      expect(g1.nodes.get("jade-seal")?.title).toBe("jade seal")
      expect(g1.nodes.get("jade-seal")?.sources).toEqual(["raw-src1", "raw-src2"])
      // 同一 dataVersion 命中缓存
      expect(await buildRetrievalGraph("/proj", 1)).toBe(g1)
      // 升级 dataVersion 淘汰旧版本
      const g2 = await buildRetrievalGraph("/proj", 2)
      expect(g2.dataVersion).toBe(2)

      const lin = g1.nodes.get("lin-jin")!
      const su = g1.nodes.get("su-qing")!
      expect(calculateRelevance(lin, lin, g1)).toBe(0)
      expect(calculateRelevance(lin, su, g1)).toBeGreaterThan(0)
      expect(getRelatedNodes("missing", g1)).toEqual([])
      const related = getRelatedNodes("lin-jin", g1, 2)
      expect(related.length).toBe(2)
      expect(related[0]!.node.id).toBe("su-qing")

      // 合成节点覆盖：未知关系权重回退 ?? 0.5、单向出/入链、悬空邻居（L468/L500）、非目标关系边（L479/L480）、孤立无链节点
      const synthA = {
        id: "sa",
        title: "SA",
        type: "alien",
        path: "/p/sa.md",
        sources: [],
        outLinks: new Set(["sb", "ghost-nb"]),
        inLinks: new Set<string>(),
        relationEdges: [
          { target: "sb", relation: "UNKNOWN_REL" },
          { target: "sb", relation: "UNKNOWN_REL" },
          { target: "si", relation: "ALLY_OF" },
        ],
      }
      const synthB = {
        id: "sb",
        title: "SB",
        type: "entity",
        path: "/p/sb.md",
        sources: [],
        outLinks: new Set(["ghost-nb"]),
        inLinks: new Set(["sa"]),
        relationEdges: [
          { target: "sa", relation: "UNKNOWN_REL" },
          { target: "si", relation: "ALLY_OF" },
        ],
      }
      const synthIso = {
        id: "si",
        title: "SI",
        type: "entity",
        path: "/p/si.md",
        sources: [],
        outLinks: new Set<string>(),
        inLinks: new Set<string>(),
        relationEdges: [],
      }
      const synthGraph = {
        nodes: new Map([
          ["sa", synthA],
          ["sb", synthB],
          ["si", synthIso],
        ]),
        dataVersion: 1,
      }
      expect(calculateRelevance(synthA, synthB, synthGraph)).toBeGreaterThan(0)
      expect(calculateRelevance(synthB, synthA, synthGraph)).toBeGreaterThan(0)
      expect(getRelatedNodes("sa", synthGraph).length).toBe(2)
      expect(getRelatedNodes("sb", synthGraph).length).toBe(2)
      expect(getRelatedNodes("si", synthGraph).length).toBe(2)

      // 空 wiki 目录触发 readMdFilesBounded([]) 早退（L353）
      mockListDirectory.mockResolvedValueOnce([])
      expect((await buildRetrievalGraph("/proj-empty", 1)).nodes.size).toBe(0)

      // 畸形 FileNode 使 buildGraphInternal 抛错，覆盖 L333-335 失败删缓存分支
      mockListDirectory.mockResolvedValueOnce([{ is_dir: false } as unknown as FileNode])
      await expect(buildRetrievalGraph("/proj-throw", 1)).rejects.toThrow()

      // Auto mode：并发复用 + mtime 缓存命中 + 无 mtime TTL 过期重建 + 容量淘汰
      const [ga1, ga2] = await Promise.all([buildRetrievalGraph("/proj"), buildRetrievalGraph("/proj")])
      expect(ga1).toBe(ga2)
      expect(await buildRetrievalGraph("/proj")).toBe(ga1)

      // 无 mtime 场景（超过 5s TTL 重建）
      mockListDirectory.mockResolvedValue([{ name: "jade-seal.md", path: "/proj/wiki/jade-seal.md", is_dir: false }])
      const noMtime1 = await buildRetrievalGraph("/proj-nomtime")
      const noMtime2 = await buildRetrievalGraph("/proj-nomtime")
      expect(noMtime2).toBe(noMtime1)
      const origNow = Date.now
      Date.now = () => origNow() + 10_000
      try {
        const noMtime3 = await buildRetrievalGraph("/proj-nomtime")
        expect(noMtime3.dataVersion).toBeGreaterThan(noMtime1.dataVersion)
      } finally {
        Date.now = origNow
      }

      // 超过 MAX_GRAPH_CACHE_ENTRIES (8) 触发 LRU 淘汰（版本化 + auto）
      for (let i = 0; i < 10; i += 1) {
        await buildRetrievalGraph(`/cap-${i}`, 1)
        await buildRetrievalGraph(`/cap-auto-${i}`)
      }

      // listDirectory 失败降级空图（auto 与 versioned）
      mockListDirectory.mockRejectedValueOnce(new Error("no wiki"))
      expect((await buildRetrievalGraph("/fail-auto")).nodes.size).toBe(0)
      mockListDirectory.mockRejectedValueOnce(new Error("no wiki"))
      expect((await buildRetrievalGraph("/fail-ver", 1)).nodes.size).toBe(0)
    })
  })

  describe("persist.ts", () => {
    it("covers review/chat persistence, corruption guards, quarantine, concurrency, and legacy migration", async () => {
      clearPersistCaches("")
      clearPersistCaches("/proj")
      clearPersistCaches()

      // Review: ENOENT -> [], valid -> data, corrupt JSON / non-array / non-ENOENT -> guard blocks empty save
      expect(await loadReviewItems("/proj")).toEqual([])
      vfs.set("/proj/.niko-buddy/review.json", "{bad json")
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
      expect(await loadReviewItems("/proj")).toEqual([])
      await expect(saveReviewItems("/proj", [])).rejects.toThrow("Refusing to overwrite")
      // 非空写入触发 quarantine 后恢复正常
      await saveReviewItems("/proj", [makeReviewItem("r1")])
      expect(Array.from(vfs.keys()).some((k) => k.includes(".corrupt-"))).toBe(true)
      expect(await loadReviewItems("/proj")).toHaveLength(1)

      // 非数组 JSON 与非 ENOENT 错误
      vfs.set("/proj/.niko-buddy/review.json", '{"not":"array"}')
      expect(await loadReviewItems("/proj")).toEqual([])
      // 若坏文件已被删除，quarantine 走 ENOENT 返回
      vfs.delete("/proj/.niko-buddy/review.json")
      await saveReviewItems("/proj", [makeReviewItem("r2")])

      mockReadFile.mockRejectedValueOnce(new Error("EACCES denied"))
      expect(await loadReviewItems("/proj")).toEqual([])
      mockReadFile.mockRejectedValueOnce(new Error("EACCES denied"))
      await expect(saveReviewItems("/proj", [makeReviewItem("r3")])).rejects.toThrow("EACCES")
      __resetPersistCorruptionGuardsForTest()

      // createDirectory 失败告警 + writeFileAtomic 失败清理 dir cache
      mockCreateDirectory.mockRejectedValueOnce(new Error("mkdir1")).mockRejectedValueOnce(new Error("mkdir2"))
      await saveReviewItems("/proj-dir", [makeReviewItem("r4")])
      mockWriteFileAtomic.mockRejectedValueOnce(new Error("disk full"))
      await expect(saveReviewItems("/proj-dir", [makeReviewItem("r5")])).rejects.toThrow("disk full")

      // Chat: 8 个会话触发 concurrency=6、指纹命中跳过、陈旧会话清理、截断
      const convs = Array.from({ length: 8 }, (_, i) => makeConv(`c${i}`, `对话${i}`))
      const msgs = convs.flatMap((c) => [makeMsg(`m1-${c.id}`, c.id), makeMsg(`m2-${c.id}`, c.id)])
      await saveChatHistory("/proj-chat", convs, msgs, 1)
      const writeCountAfterFirst = mockWriteFileAtomic.mock.calls.length
      // 再次保存完全相同数据 -> 全部命中指纹缓存，0 次写盘
      await saveChatHistory("/proj-chat", convs, msgs, 1)
      expect(mockWriteFileAtomic.mock.calls.length).toBe(writeCountAfterFirst)
      // 删掉一个会话后保存 -> pruneStaleConversationCache 清理
      await saveChatHistory("/proj-chat", convs.slice(0, 1), msgs.slice(0, 1), 1)
      const loadedChat = await loadChatHistory("/proj-chat")
      expect(loadedChat.conversations).toHaveLength(1)
      expect(loadedChat.messages).toHaveLength(1)

      // 写入回读失败 / 非法 JSON / 校验失败
      __resetPersistCorruptionGuardsForTest()
      mockReadFile.mockRejectedValueOnce(new Error("readback err"))
      await expect(saveChatHistory("/proj-rb", [makeConv("c1")], [])).rejects.toThrow("写入后回读失败")

      mockReadFile.mockResolvedValueOnce("{bad")
      await expect(saveChatHistory("/proj-rb", [makeConv("c1")], [])).rejects.toThrow("不是有效 JSON")

      mockReadFile.mockResolvedValueOnce('[{"id":"wrong","title":"x"}]')
      await expect(saveChatHistory("/proj-rb", [makeConv("c1")], [])).rejects.toThrow("写入后校验失败")

      // 会话消息分片写失败触发 runWithConcurrencyLimit 短路
      mockWriteFileAtomic.mockImplementationOnce(async (p, c) => { vfs.set(p, c) })
      mockWriteFileAtomic.mockRejectedValueOnce(new Error("slice write fail"))
      await expect(
        saveChatHistory("/proj-slice", [makeConv("c1"), makeConv("c2")], [makeMsg("m1", "c1"), makeMsg("m2", "c2")]),
      ).rejects.toThrow("slice write fail")

      // loadChatHistory 损坏守护、非 ENOENT、分片缺失/损坏、旧版 chat-history.json 迁移（数组 / 对象 / 非法格式 / 缺失 / 错误）
      vfs.set("/proj-c1/.niko-buddy/conversations.json", "{corrupt")
      expect(await loadChatHistory("/proj-c1")).toEqual({ conversations: [], messages: [] })
      await expect(saveChatHistory("/proj-c1", [], [])).rejects.toThrow("Refusing to overwrite")
      await saveChatHistory("/proj-c1", [makeConv("c1")], [makeMsg("m1", "c1")])

      // 分片文件损坏/缺失时安全跳过
      vfs.set("/proj-c1/.niko-buddy/conversations.json", JSON.stringify([makeConv("ok"), makeConv("bad"), makeConv("miss")]))
      vfs.set("/proj-c1/.niko-buddy/chats/ok.json", JSON.stringify([makeMsg("m1", "ok")]))
      vfs.set("/proj-c1/.niko-buddy/chats/bad.json", "{corrupt")
      const partialLoaded = await loadChatHistory("/proj-c1")
      expect(partialLoaded.messages).toHaveLength(1)

      mockReadFile.mockRejectedValueOnce(new Error("EPERM"))
      expect(await loadChatHistory("/proj-eperm")).toEqual({ conversations: [], messages: [] })

      // Legacy array format
      vfs.set("/proj-leg1/.niko-buddy/chat-history.json", JSON.stringify([makeMsg("m1", "old")]))
      const leg1 = await loadChatHistory("/proj-leg1")
      expect(leg1.conversations[0]?.id).toBe("default")
      expect(leg1.messages[0]?.conversationId).toBe("default")

      // Legacy object format
      vfs.set(
        "/proj-leg2/.niko-buddy/chat-history.json",
        JSON.stringify({ conversations: [makeConv("x")], messages: [makeMsg("mx", "x")] }),
      )
      expect((await loadChatHistory("/proj-leg2")).conversations[0]?.id).toBe("x")

      // Legacy primitive invalid format & missing & corrupt
      vfs.set("/proj-leg3/.niko-buddy/chat-history.json", "123")
      expect(await loadChatHistory("/proj-leg3")).toEqual({ conversations: [], messages: [] })
      expect(await loadChatHistory("/proj-leg4")).toEqual({ conversations: [], messages: [] })
      vfs.set("/proj-leg5/.niko-buddy/chat-history.json", "{bad")
      expect(await loadChatHistory("/proj-leg5")).toEqual({ conversations: [], messages: [] })

      errSpy.mockRestore()
      warnSpy.mockRestore()
    })
  })

  describe("auto-save.ts", () => {
    it("covers setupAutoSave subscriptions, debouncing, streaming checkpoints, suspension, pagehide, and flushAutoSave", async () => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date("2026-06-01T00:00:00Z"))
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})

      const listeners = new Map<string, Set<() => void>>()
      Object.defineProperty(globalThis, "window", {
        value: {
          addEventListener: (ev: string, fn: () => void) => {
            const set = listeners.get(ev) ?? new Set()
            set.add(fn)
            listeners.set(ev, set)
          },
          removeEventListener: (ev: string, fn: () => void) => {
            listeners.get(ev)?.delete(fn)
          },
        },
        configurable: true,
      })

      let currentPath: string | undefined = "/proj-as"
      const teardown = setupAutoSave({ getProjectPath: () => currentPath })

      // 1. Review subscription: 相同引用跳过、重复 observed 跳过、防抖覆盖、liveItems 空回退、flush 命中指纹跳过、epoch 变化早退
      const r1 = [makeReviewItem("1")]
      reviewPortState = { items: r1 }
      for (const l of reviewListeners) l(reviewPortState, { items: r1 }) // same ref ignored
      for (const l of reviewListeners) l(reviewPortState, { items: [] })
      for (const l of reviewListeners) l(reviewPortState) // lastObservedReviewItems === state.items (L276)
      // 在 1000ms 窗口内二次更新覆盖 reviewTimer (L284)，且 liveItems 清空回退到 state.items (L290)
      const r1b = [makeReviewItem("1b")]
      reviewPortState = { items: [] }
      for (const l of reviewListeners) l({ items: r1b }, { items: r1 })
      await vi.advanceTimersByTimeAsync(1000)
      expect(vfs.has("/proj-as/.niko-buddy/review.json")).toBe(true)

      // projectPath 为空时触发 reviewListener（覆盖 L278 cond-expr:1）
      currentPath = undefined
      for (const l of reviewListeners) l({ items: [makeReviewItem("no-proj")] }, { items: [] })
      await vi.advanceTimersByTimeAsync(1000)
      currentPath = "/proj-as"

      // 再次触发相同指纹但不同数组引用 -> 指纹匹配早退
      for (const l of reviewListeners) l({ items: [makeReviewItem("1b")] }, { items: [] })
      // 防抖待触发期间 flushAutoSave 先落盘同指纹 -> 定时器到点命中 L292 早退
      const rFlush = [makeReviewItem("flush-dedup")]
      reviewPortState = { items: rFlush }
      for (const l of reviewListeners) l(reviewPortState, { items: [] })
      await flushAutoSave({ getProjectPath: () => currentPath })
      await vi.advanceTimersByTimeAsync(1000)

      // 触发失败 -> reportError + 10s toast 冷却
      mockWriteFileAtomic.mockRejectedValueOnce(new Error("review save err"))
      reviewPortState = { items: [makeReviewItem("2")] }
      for (const l of reviewListeners) l(reviewPortState, { items: rFlush })
      await vi.advanceTimersByTimeAsync(1000)
      expect(mockToastError).toHaveBeenCalledTimes(1)

      // reviewTimer 异步落盘期间 epoch 变化（覆盖 L296 成功与 L300 失败）
      let resolveSlowReview!: () => void
      mockWriteFileAtomic.mockImplementationOnce(
        (p, c) => new Promise<void>((resolve) => {
          resolveSlowReview = () => {
            vfs.set(p, c)
            resolve()
          }
        }),
      )
      reviewPortState = { items: [makeReviewItem("epoch-rev")] }
      for (const l of reviewListeners) l(reviewPortState, { items: [] })
      await vi.advanceTimersByTimeAsync(1000)
      runWithAutoSaveSuspended(() => {})
      resolveSlowReview()
      await Promise.resolve()

      let rejectSlowReview!: (e: Error) => void
      mockWriteFileAtomic.mockImplementationOnce(
        () => new Promise<void>((_res, rej) => { rejectSlowReview = rej }),
      )
      reviewPortState = { items: [makeReviewItem("epoch-rev-err")] }
      for (const l of reviewListeners) l(reviewPortState, { items: [] })
      await vi.advanceTimersByTimeAsync(1000)
      runWithAutoSaveSuspended(() => {})
      rejectSlowReview(new Error("stale rev err"))
      await Promise.resolve()

      // 2. Chat subscription: arePersistedConversationsEqual 各分支（!prev / prev===next / 长度不等 / 元素同引用 / 非对象元素）
      vfs.delete("/proj-as/.niko-buddy/conversations.json")
      const convSame = makeConv("c0", "不变")
      const convA = { ...makeConv("c1"), inputDraft: "a" } as Conversation & { inputDraft?: string }
      const convB = { ...makeConv("c1"), inputDraft: "b" } as Conversation & { inputDraft?: string }
      const sharedMsgs = [makeMsg("m1", "c1")]
      chatPortState = {
        conversations: [convSame, convB],
        messages: sharedMsgs,
        maxHistoryMessages: undefined,
        streamingContents: {},
      }
      // 元素同引用 + inputDraft 变更 -> 视为相等（L65）
      for (const l of chatListeners) {
        l(chatPortState, {
          conversations: [convSame, convA],
          messages: sharedMsgs,
          maxHistoryMessages: undefined,
          streamingContents: {},
        })
      }
      // prev.conversations === next.conversations -> 视为相等（L62）
      for (const l of chatListeners) {
        l(chatPortState, {
          conversations: chatPortState.conversations,
          messages: sharedMsgs,
          maxHistoryMessages: undefined,
          streamingContents: {},
        })
      }
      await vi.advanceTimersByTimeAsync(2500)
      expect(vfs.has("/proj-as/.niko-buddy/conversations.json")).toBe(false)

      // 同长但持久化字段不同 -> arePersistedConversationsEqual 返回 false（L66-67）
      for (const l of chatListeners) {
        l(
          { conversations: [makeConv("c0", "改动")], messages: sharedMsgs, maxHistoryMessages: undefined, streamingContents: {} },
          { conversations: [convSame], messages: sharedMsgs, maxHistoryMessages: undefined, streamingContents: {} },
        )
      }
      // projectPath 为空时触发 chatListener（覆盖 L337 if:1 与 L355 if:1）
      currentPath = undefined
      for (const l of chatListeners) {
        l(
          { conversations: [makeConv("c-nopath")], messages: sharedMsgs, maxHistoryMessages: 100, streamingContents: {} },
          { conversations: [], messages: [], maxHistoryMessages: 100, streamingContents: {} },
        )
      }
      await vi.advanceTimersByTimeAsync(2000)
      currentPath = "/proj-as"

      // prev.conversations 为 undefined (L61) + 长度不等 (L63) + 非对象元素 (L47) + chatTimer 覆盖 (L349) + 落盘错误回调 (L382-387)
      for (const l of chatListeners) {
        l(
          {
            conversations: [null as unknown as Conversation],
            messages: sharedMsgs,
            maxHistoryMessages: undefined,
            streamingContents: {},
          },
          {
            conversations: undefined as unknown as Conversation[],
            messages: sharedMsgs,
            maxHistoryMessages: undefined,
            streamingContents: {},
          },
        )
      }
      chatPortState = {
        conversations: [makeConv("c1", "新标题")],
        messages: sharedMsgs,
        maxHistoryMessages: 100,
        streamingContents: {},
      }
      // 长度不等（2 vs 1 -> L63）并覆盖已有 chatTimer（L349）
      for (const l of chatListeners) {
        l(chatPortState, {
          conversations: [convSame, convA],
          messages: sharedMsgs,
          maxHistoryMessages: 100,
          streamingContents: {},
        })
      }
      // 同指纹重入（pendingChatFingerprint 命中）
      for (const l of chatListeners) {
        l(chatPortState, { conversations: [], messages: [], maxHistoryMessages: 100, streamingContents: {} })
      }
      await vi.advanceTimersByTimeAsync(2000)
      expect(vfs.has("/proj-as/.niko-buddy/conversations.json")).toBe(true)

      // 相同指纹但新数组且 prevState 不同 -> 命中 lastSavedChatFingerprint 早退（L344）
      for (const l of chatListeners) {
        l(
          {
            conversations: [makeConv("c1", "新标题")],
            messages: [makeMsg("m1", "c1")],
            maxHistoryMessages: 100,
            streamingContents: {},
          },
          { conversations: [], messages: [], maxHistoryMessages: 100, streamingContents: {} },
        )
      }

      // chatTimer 触发时 latestChat 为空回退到 state（L359/L362）且写入失败触发 L382-387 回调
      const fallbackConv = [makeConv("c-fb", "回退")]
      const fallbackMsg = [makeMsg("m-fb", "c-fb")]
      chatPortState = { conversations: [], messages: [], maxHistoryMessages: 100, streamingContents: {} }
      mockWriteFileAtomic.mockRejectedValueOnce(new Error("chat timer err"))
      for (const l of chatListeners) {
        l(
          { conversations: fallbackConv, messages: fallbackMsg, maxHistoryMessages: 100, streamingContents: {} },
          { conversations: [], messages: [], maxHistoryMessages: 100, streamingContents: {} },
        )
      }
      await vi.advanceTimersByTimeAsync(2000)

      // chatTimer 触发前已通过 flushAutoSave 落盘 -> L369 早退；且 chatTimer 异步完成期间 epoch 变化 -> L378
      chatPortState = {
        conversations: [makeConv("c-ok", "正常")],
        messages: [makeMsg("m-ok", "c-ok")],
        maxHistoryMessages: 100,
        streamingContents: {},
      }
      for (const l of chatListeners) l(chatPortState, { conversations: [], messages: [], maxHistoryMessages: 100, streamingContents: {} })
      await vi.advanceTimersByTimeAsync(2000) // 清除 dirtyWhileStreaming

      chatPortState = {
        conversations: [makeConv("c-dedup", "去重")],
        messages: [makeMsg("m-dedup", "c-dedup")],
        maxHistoryMessages: 100,
        streamingContents: {},
      }
      for (const l of chatListeners) l(chatPortState, { conversations: [], messages: [], maxHistoryMessages: 100, streamingContents: {} })
      await flushAutoSave({ getProjectPath: () => currentPath })
      await vi.advanceTimersByTimeAsync(2000)

      // chatTimer 异步落盘期间 epoch 变化（L378）
      let resolveSlowChat!: () => void
      chatPortState = {
        conversations: [makeConv("c-ep", "纪元")],
        messages: [],
        maxHistoryMessages: 100,
        streamingContents: {},
      }
      mockWriteFileAtomic.mockImplementationOnce(
        (p, c) => new Promise<void>((resolve) => {
          resolveSlowChat = () => {
            vfs.set(p, c)
            resolve()
          }
        }),
      )
      for (const l of chatListeners) l(chatPortState, { conversations: [], messages: [], maxHistoryMessages: 100, streamingContents: {} })
      await vi.advanceTimersByTimeAsync(2000)
      runWithAutoSaveSuspended(() => {})
      resolveSlowChat()
      await Promise.resolve()
      await Promise.resolve()

      // pending reviewTimer + chatTimer 被 runWithAutoSaveSuspended 取消（L221-226）
      for (const l of reviewListeners) l({ items: [makeReviewItem("cancel-r")] }, { items: [] })
      for (const l of chatListeners) {
        l(
          { conversations: [makeConv("cancel-c")], messages: [], maxHistoryMessages: 100, streamingContents: {} },
          { conversations: [], messages: [], maxHistoryMessages: 100, streamingContents: {} },
        )
      }
      runWithAutoSaveSuspended(() => {})

      // 3. Streaming checkpoint：pending chatTimer 被 streaming 取消（L316-317）、projectPath 空跳过（L99）、
      //    未变跳过、变更保存、失败告警、store 侧流式清空触发 checkpoint 自清理（L102-103）、停止流式后 500ms 快速落盘
      for (const l of chatListeners) {
        l(
          { conversations: [makeConv("pre-stream")], messages: [], maxHistoryMessages: 100, streamingContents: {} },
          { conversations: [], messages: [], maxHistoryMessages: 100, streamingContents: {} },
        )
      }
      chatPortState = {
        ...chatPortState,
        streamingContents: { c1: "streaming..." },
      }
      for (const l of chatListeners) l(chatPortState)
      for (const l of chatListeners) l({ ...chatPortState, streamingContents: { c1: "streaming more..." } }) // 已有 checkpoint timer（L319 if:1）
      currentPath = undefined
      await vi.advanceTimersByTimeAsync(10_000) // 无 projectPath 早退 (L99)
      currentPath = "/proj-as"
      await vi.advanceTimersByTimeAsync(10_000) // 首次流式保存
      await vi.advanceTimersByTimeAsync(10_000) // 指纹未变跳过
      chatPortState = {
        ...chatPortState,
        messages: [...sharedMsgs, makeMsg("m2", "c1", "committed")],
      }
      await vi.advanceTimersByTimeAsync(10_000) // 变更落盘
      chatPortState = {
        ...chatPortState,
        messages: [...chatPortState.messages, makeMsg("m3", "c1", "fail")],
      }
      mockWriteFileAtomic.mockRejectedValueOnce(new Error("cp fail"))
      await vi.advanceTimersByTimeAsync(10_000) // 冷却过后弹出 toast
      expect(mockToastError.mock.calls.length).toBeGreaterThanOrEqual(2)

      // 静默清空 streamingContents，由 checkpoint interval 自行清理（L102-103）
      chatPortState = { ...chatPortState, streamingContents: {} }
      await vi.advanceTimersByTimeAsync(10_000)

      // 流式结束 -> 500ms 防抖
      chatPortState = { ...chatPortState, streamingContents: { c1: "again" } }
      for (const l of chatListeners) l(chatPortState)
      chatPortState = { ...chatPortState, streamingContents: {} }
      for (const l of chatListeners) l(chatPortState)
      await vi.advanceTimersByTimeAsync(500)

      // 4. runWithAutoSaveSuspended 暂停期间变更忽略
      runWithAutoSaveSuspended(() => {
        for (const l of reviewListeners) l({ items: [makeReviewItem("sus")] }, { items: [] })
        for (const l of chatListeners) l(chatPortState)
      })

      // 5. flushAutoSave: epoch 中途变更（成功 + 失败 throwOnError，覆盖 L172-175）、skipChatWhileStreaming、error + throwOnError、non-Tauri、defaultGetProjectPath
      await flushAutoSave()
      mockWriteFileAtomic.mockImplementationOnce(async () => {
        runWithAutoSaveSuspended(() => {})
      })
      await flushAutoSave({ getProjectPath: () => currentPath })

      mockWriteFileAtomic.mockImplementationOnce(async () => {
        runWithAutoSaveSuspended(() => {})
        throw new Error("epoch flush err")
      })
      await expect(
        flushAutoSave({ getProjectPath: () => currentPath }, { throwOnError: true }),
      ).rejects.toThrow("epoch flush err")

      chatPortState = { ...chatPortState, streamingContents: { c1: "live" } }
      await flushAutoSave({ getProjectPath: () => currentPath }, { skipChatWhileStreaming: true })
      // 流式中不传 skipChatWhileStreaming -> 正常落盘且保留 dirtyWhileStreaming（覆盖 L196 if:1）
      await flushAutoSave({ getProjectPath: () => currentPath })

      // flushAutoSave 的 saveChatHistory 期间 epoch 变化（成功 L189 if:1 与失败 L201 if:1）
      chatPortState = { ...chatPortState, streamingContents: {}, conversations: [makeConv("c-fl1")], messages: [] }
      mockWriteFileAtomic
        .mockImplementationOnce(async (p, c) => { vfs.set(p, c) })
        .mockImplementationOnce(async (p, c) => {
          vfs.set(p, c)
          runWithAutoSaveSuspended(() => {})
        })
      await flushAutoSave({ getProjectPath: () => currentPath })

      chatPortState = { ...chatPortState, conversations: [makeConv("c-fl2")], messages: [] }
      mockWriteFileAtomic
        .mockImplementationOnce(async (p, c) => { vfs.set(p, c) })
        .mockImplementationOnce(async () => {
          runWithAutoSaveSuspended(() => {})
          throw new Error("flush chat epoch err")
        })
      await flushAutoSave({ getProjectPath: () => currentPath })

      chatPortState = { ...chatPortState, streamingContents: { c1: "live" } }
      mockWriteFileAtomic.mockRejectedValueOnce(new Error("flush rev fail"))
      await expect(
        flushAutoSave({ getProjectPath: () => currentPath }, { skipChatWhileStreaming: true, throwOnError: true }),
      ).rejects.toThrow("flush rev fail")

      chatPortState = { ...chatPortState, streamingContents: {}, conversations: [makeConv("c-flush-fail")], messages: [] }
      mockWriteFileAtomic.mockResolvedValueOnce(undefined)
      mockWriteFileAtomic.mockRejectedValueOnce(new Error("flush chat fail"))
      await expect(
        flushAutoSave({ getProjectPath: () => currentPath }, { throwOnError: true }),
      ).rejects.toThrow("flush chat fail")

      // pagehide 触发 lifecycle flush + 无 deps 的 setupAutoSave 覆盖 defaultGetProjectPath（L272）
      for (const h of listeners.get("pagehide") ?? []) h()
      await Promise.resolve()

      mockIsTauri.mockReturnValue(false)
      await flushAutoSave({ getProjectPath: () => currentPath })

      teardown()
      Reflect.deleteProperty(globalThis, "window")
      const teardownDefault = setupAutoSave()
      teardownDefault()
      errSpy.mockRestore()
    })
  })

  describe("search.ts", () => {
    it("tokenizes queries, caches wiki reads, scores lexical+vector RRF fusion, and runs rerank with degradation", async () => {
      expect(tokenizeQuery("the is a 默会知识 与 AI")).toEqual(
        expect.arrayContaining(["默会", "会知", "知识", "默", "会", "知", "识", "默会知识", "ai"]),
      )
      expect(tokenizeQuery("古剑")).toEqual(["古剑"])
      expect(await searchWiki("/proj", "   ")).toEqual([])

      const wikiTree: FileNode[] = [
        {
          name: "entities",
          path: "/proj/wiki/entities",
          is_dir: true,
          children: [
            { name: "dragon.md", path: "/proj/wiki/entities/dragon.md", is_dir: false },
            { name: "broken.md", path: "/proj/wiki/entities/broken.md", is_dir: false },
          ],
        },
        {
          name: "chapters",
          path: "/proj/wiki/chapters",
          is_dir: true,
          children: [
            { name: "chapter-003.md", path: "/proj/wiki/chapters/chapter-003.md", is_dir: false },
            { name: "chapter-003.draft.md", path: "/proj/wiki/chapters/chapter-003.draft.md", is_dir: false },
            {
              name: "vol1",
              path: "/proj/wiki/chapters/vol1",
              is_dir: true,
              children: [{ name: "ep1.md", path: "/proj/wiki/chapters/vol1/ep1.md", is_dir: false }],
            },
          ],
        },
        {
          name: "misc",
          path: "/proj/wiki/misc",
          is_dir: true,
          children: [{ name: "note.md", path: "/proj/wiki/misc/note.md", is_dir: false }],
        },
        { name: "top.md", path: "/proj/wiki/top.md", is_dir: false },
        { name: "outside.md", path: "/other/outside.md", is_dir: false },
      ]
      vfs.set(
        "/proj/wiki/entities/dragon.md",
        `---\ntitle: 龙渊\n---\n${"前文铺垫内容。".repeat(30)}龙渊是一把古剑。${"后文延展剧情。".repeat(30)}![图1](img/a.png) ![重复](img/a.png)`,
      )
      vfs.set("/proj/wiki/chapters/chapter-003.md", "# 第三章\n主角拔出长剑，龙渊震鸣，古剑无锋。")
      vfs.set("/proj/wiki/chapters/vol1/ep1.md", "分卷第一章没有标题，包含远程向量语义与古剑残影")
      vfs.set("/proj/wiki/misc/note.md", "杂项笔记")
      vfs.set("/proj/wiki/top.md", "顶层档案")
      vfs.set("/other/outside.md", "外部路径文档")
      vfs.set("/proj/wiki/concepts/fallback-hit.md", "# 兜底命中\n向量路径探测成功")
      vfs.set("/proj/wiki/chapters/chapter-009.md", "# 第九章\n纯数字兜底命中")

      mockListDirectory.mockResolvedValue(wikiTree)

      // readWikiFileCached 并发去重（L318）+ 在途失效含异项目过滤（L264/L267）+ dataVersion 变更失效
      let resolveSlowRead!: (v: string) => void
      let resolveOtherRead!: (v: string) => void
      mockReadFile
        .mockImplementationOnce(() => new Promise<string>((resolve) => { resolveSlowRead = resolve }))
        .mockImplementationOnce(() => new Promise<string>((resolve) => { resolveOtherRead = resolve }))
      const slow1 = readWikiFileCached("/proj/wiki/slow.md")
      const slow2 = readWikiFileCached("/proj/wiki/slow.md")
      const otherSlow = readWikiFileCached("/other-p/wiki/keep.md")
      expect(slow1).toBe(slow2)
      vfs.set("/other-p/wiki/keep2.md", "keep2")
      expect(await readWikiFileCached("/other-p/wiki/keep2.md")).toBe("keep2")
      invalidateWikiSearchCache("/proj")
      resolveSlowRead("slow-content")
      resolveOtherRead("other-content")
      expect(await slow1).toBe("slow-content")
      expect(await otherSlow).toBe("other-content")

      expect(await readWikiFileCached("/proj/wiki/top.md")).toBe("顶层档案")
      expect(await readWikiFileCached("/proj/wiki/top.md")).toBe("顶层档案")
      mockGetOptionalWikiState.mockReturnValue({ project: { path: "/proj" }, dataVersion: 2, offlineMode: false })
      expect(await readWikiFileCached("/proj/wiki/top.md")).toBe("顶层档案")
      invalidateWikiSearchCache("/proj")

      // 并发 listWikiFiles 去重（L344）
      let resolveTree!: (v: FileNode[]) => void
      mockListDirectory.mockImplementationOnce(
        () => new Promise<FileNode[]>((resolve) => { resolveTree = resolve }),
      )
      const par1 = searchWiki("/proj-par", "龙渊", { includeVector: false })
      const par2 = searchWiki("/proj-par", "古剑", { includeVector: false })
      resolveTree(wikiTree)
      await Promise.all([par1, par2])

      // 词法 + 向量 RRF 融合 + knownIds 跳过（dragon / 003）+ mappedFile 成功物化（note，L567-579）+ RRF 同分字母序（L646-647）+
      // mappedFile 读取失败降级探测（broken）+ 数字别名兜底（009）+ rerank（normal/degraded/partial 回调 + titleMatch source L433）
      mockSearchByEmbedding.mockResolvedValueOnce([
        { id: "003", score: 0.99 },
        { id: "dragon", score: 0.98 },
        { id: "note", score: 0.95 },
        { id: "broken", score: 0.88 },
        { id: "fallback-hit", score: 0.85 },
        { id: "009", score: 0.8 },
        { id: "chapter-003.draft", score: 0.99 },
      ])
      mockRerankCandidates.mockImplementationOnce(
        async (
          _q: string,
          items: Array<Record<string, unknown>>,
          opts: { onResultMeta?: (m: { provider: string; partial: boolean; degraded?: boolean; scoredCount: number }) => void },
        ) => {
          opts.onResultMeta?.({ provider: "llm", partial: false, degraded: false, scoredCount: 2 })
          opts.onResultMeta?.({ provider: "llm", partial: true, degraded: undefined, scoredCount: 1 })
          opts.onResultMeta?.({ provider: "llm", partial: false, degraded: true, scoredCount: 1 })
          return items.slice(0, 3)
        },
      )
      const onDegraded = vi.fn()
      const res = await searchWiki("/proj", "龙渊", {
        rerank: true,
        embeddingConfig: { enabled: true, endpoint: "http://e", apiKey: "k", model: "m" },
        onDegraded,
      })
      expect(res.length).toBeGreaterThanOrEqual(2)
      expect(onDegraded).toHaveBeenCalledWith({ stage: "rerank", reason: "partial_rerank" })
      expect(onDegraded).toHaveBeenCalledWith({ stage: "rerank", reason: "rerank_fallback" })

      // RRF 完全同分触发 path.localeCompare（L647）：向量排名与词法排名互换 + Error 实例 vector 失败（L615 cond-expr:0）
      mockSearchByEmbedding.mockResolvedValueOnce([
        { id: "chapter-003", score: 0.99 },
        { id: "dragon", score: 0.98 },
      ])
      const tieRes = await searchWiki("/proj", "龙渊", {
        embeddingConfig: { enabled: true, endpoint: "http://e", apiKey: "k", model: "m" },
      })
      expect(tieRes.length).toBeGreaterThanOrEqual(2)

      mockSearchByEmbedding.mockRejectedValueOnce(new Error("vec err obj"))
      await searchWiki("/proj", "top", {
        embeddingConfig: { enabled: true, endpoint: "http://e", apiKey: "k", model: "m" },
        onDegraded,
      })
      expect(onDegraded).toHaveBeenCalledWith({ stage: "vector", reason: "vec err obj" })

      // filenameExact（top -> L758）与多词短语未命中回退 snippetAnchor（tokens.find + ?? query，L769）
      expect((await searchWiki("/proj", "top", { includeVector: false })).length).toBeGreaterThanOrEqual(1)
      expect((await searchWiki("/proj", "龙渊 火星", { includeVector: false })).length).toBeGreaterThanOrEqual(1)
      expect((await searchWiki("/proj", "top 火星", { includeVector: false })).length).toBeGreaterThanOrEqual(1)

      // scope="chapters" + >=2 条结果触发 rerank 失败降级（L459-462、FN L516）+ 非 Error vector 失败（L615）
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
      mockSearchByEmbedding.mockRejectedValueOnce("vec string err")
      mockRerankCandidates.mockRejectedValueOnce(new Error("rerank down"))
      const resDegraded = await searchWiki("/proj", "古剑", {
        scope: "chapters",
        rerank: true,
        topK: 5,
        offlineMode: false,
        embeddingConfig: { enabled: true, endpoint: "http://e", apiKey: "k", model: "m" },
        llmConfig: {
          provider: "openai",
          apiKey: "k",
          model: "m",
          ollamaUrl: "",
          customEndpoint: "",
          maxContextSize: 128_000,
        },
        rerankConfig: {
          enabled: true,
          useMainLlm: false,
          provider: "openai",
          apiKey: "",
          model: "",
          ollamaUrl: "",
          customEndpoint: "",
          maxCandidates: 20,
        },
        onDegraded,
      })
      expect(resDegraded.length).toBeGreaterThanOrEqual(2)
      expect(onDegraded).toHaveBeenCalledWith({ stage: "vector", reason: "not available" })
      expect(onDegraded).toHaveBeenCalledWith({ stage: "rerank", reason: "rerank down" })

      // 纯标点查询（queryPhrase="" -> countOccurrences L163）+ optionalWikiState=null（L274/L526/L529）
      mockGetOptionalWikiState.mockReturnValueOnce(null).mockReturnValueOnce(null).mockReturnValueOnce(null)
      expect(await searchWiki("/proj", "。。。", { includeVector: true })).toEqual([])

      // pathPrefix 相对路径、已含前缀且带尾斜杠路径（L295/L297）与 offlineMode=true 跳过向量；搜正文词 "古剑" 覆盖 snippet 前后省略号（L416-417）
      const prefixRes = await searchWiki("/proj", "古剑", { pathPrefix: "wiki/entities", offlineMode: true })
      expect(prefixRes.every((r) => r.path.includes("/wiki/entities/"))).toBe(true)
      expect(prefixRes[0]?.images).toEqual([{ url: "img/a.png", alt: "图1" }])
      expect(prefixRes[0]?.snippet.startsWith("...")).toBe(true)
      expect(prefixRes[0]?.snippet.endsWith("...")).toBe(true)

      const fullPrefixRes = await searchWiki("/proj", "龙渊", { pathPrefix: "/proj/wiki/entities/", offlineMode: true })
      expect(fullPrefixRes.length).toBe(1)

      // 超过 WIKI_CACHE_MAX_ENTRIES (2000) 触发 LRU 淘汰（L323-325）
      mockReadFile.mockImplementation(async () => "cached-body")
      for (let i = 0; i <= 2002; i += 1) {
        await readWikiFileCached(`/proj-cap/wiki/f-${i}.md`)
      }
      mockReadFile.mockImplementation(async (p) => {
        if (vfs.has(p)) return vfs.get(p)!
        throw new Error(`ENOENT: no such file ${p}`)
      })

      // listDirectory 异常安全降级
      invalidateWikiSearchCache()
      mockListDirectory.mockRejectedValueOnce(new Error("no wiki dir"))
      expect(await searchWiki("/proj-nowiki", "龙渊", { includeVector: false })).toEqual([])

      errSpy.mockRestore()
      warnSpy.mockRestore()
    })
  })

  describe("export/pdf-export-gate.ts", () => {
    it("enforces final gate, TOCTOU, idempotency, history strict/non-strict read, manuscript history, and sourceMissing", async () => {
      const pp = "/proj/book"
      const target = "/exports/ch1.pdf"
      expect(exportHistoryPath(pp)).toBe("/proj/book/.novel/export-history.json")
      expect(deriveVerifiedExportParagraphs("# 标题\n\n第一段\n\n## 小节\n第二段")).toEqual([
        "标题",
        "第一段",
        "小节",
        "第二段",
      ])

      // 历史缺失与损坏降级（非 strict）
      expect(await loadPdfExportHistory(pp)).toEqual([])
      expect(await loadManuscriptExportHistory(pp)).toEqual([])

      vfs.set(exportHistoryPath(pp), "{bad")
      expect(await loadPdfExportHistory(pp)).toEqual([])
      await expect(markExportHistorySourceMissing({ projectPath: pp, chapterPath: "a.md" })).rejects.toThrow("JSON 损坏")

      vfs.set(exportHistoryPath(pp), "[]")
      expect(await loadPdfExportHistory(pp)).toEqual([])
      await expect(markExportHistorySourceMissing({ projectPath: pp, chapterPath: "a.md" })).rejects.toThrow("根节点不是对象")

      vfs.set(exportHistoryPath(pp), JSON.stringify({ version: 1, entries: "bad" }))
      expect(await loadPdfExportHistory(pp)).toEqual([])
      await expect(markExportHistorySourceMissing({ projectPath: pp, chapterPath: "a.md" })).rejects.toThrow("entries 字段无效")

      vfs.set(
        exportHistoryPath(pp),
        JSON.stringify({
          version: 1,
          entries: [],
          manuscriptExports: [
            null,
            {
              id: "ms-pdf",
              format: "PDF",
              path: "/exports/book.pdf",
              chapterCount: 2,
              draftCount: 0,
              includeDrafts: false,
              startChapter: null,
              endChapter: null,
              success: true,
              message: "ok",
              exportedAt: "2026-06-01T00:00:00Z",
            },
            {
              id: "ms-bad-fmt",
              format: "HTML",
              path: "/exports/book.html",
              chapterCount: 2,
              draftCount: 0,
              includeDrafts: false,
              startChapter: null,
              endChapter: null,
              success: true,
              message: "ok",
              exportedAt: "2026-06-01T00:00:00Z",
            },
          ],
        }),
      )
      expect((await loadManuscriptExportHistory(pp)).map((m) => m.id)).toEqual(["ms-pdf"])

      vfs.set(exportHistoryPath(pp), JSON.stringify({ version: 1, entries: [], manuscriptExports: "bad" }))
      await expect(markExportHistorySourceMissing({ projectPath: pp, chapterPath: "a.md" })).rejects.toThrow("manuscriptExports 字段无效")

      mockReadFile.mockRejectedValueOnce(new Error("EPERM"))
      expect(await loadPdfExportHistory(pp)).toEqual([])
      mockReadFile.mockRejectedValueOnce(new Error("EPERM"))
      await expect(markExportHistorySourceMissing({ projectPath: pp, chapterPath: "a.md" })).rejects.toThrow("EPERM")
      vfs.delete(exportHistoryPath(pp))

      // 目标路径非法、非 final、TOCTOU 变更、空正文
      const finalMd = "---\nchapter_status: final\nchapter_number: \"1\"\n---\n# 第一章\n正文段落一。"
      await expect(
        exportConfirmedChapterPdf({
          projectPath: pp,
          chapterPath: "wiki/chapters/ch1.md",
          chapterTitle: "第一章",
          target: "/proj/book/.novel/inside.pdf",
          readChapterContent: async () => finalMd,
        }),
      ).rejects.toThrow("PDF_EXPORT_INVALID_TARGET")

      await expect(
        assertChapterFinalForExport(async () => "---\nchapter_status: draft\n---\n草稿"),
      ).rejects.toThrow("PDF_EXPORT_NOT_CONFIRMED")

      // TOCTOU: 第一次 final，第二次变 draft
      let readCount = 0
      await expect(
        exportConfirmedChapterPdf({
          projectPath: pp,
          chapterPath: "wiki/chapters/ch1.md",
          chapterTitle: "第一章",
          target,
          readChapterContent: async () => (++readCount === 1 ? finalMd : "---\nchapter_status: draft\n---\n改"),
        }),
      ).rejects.toThrow("不再为 final")

      // TOCTOU: 内容变化
      readCount = 0
      await expect(
        exportConfirmedChapterPdf({
          projectPath: pp,
          chapterPath: "wiki/chapters/ch1.md",
          chapterTitle: "第一章",
          target,
          readChapterContent: async () =>
            ++readCount === 1 ? finalMd : "---\nchapter_status: final\n---\n内容已改",
        }),
      ).rejects.toThrow("PDF_EXPORT_CONTENT_CHANGED")

      // 空正文
      await expect(
        exportConfirmedChapterPdf({
          projectPath: pp,
          chapterPath: "wiki/chapters/ch1.md",
          chapterTitle: "第一章",
          target,
          readChapterContent: async () => "---\nchapter_status: final\n---\n   \n",
        }),
      ).rejects.toThrow("PDF_EXPORT_EMPTY_BODY")

      // 首次成功导出（带会话溯源）+ 重试幂等 deduped=true
      mockLoadNovelSessionStatus.mockResolvedValueOnce({
        session_id: "sess-1",
        current_task: { conversation_id: "conv-1", user_request: "导出" },
      })
      mockExportPdf.mockResolvedValueOnce({
        target,
        pages: 3,
        paragraphs: 2,
        font: "NotoSerif",
        line_height_ratio: 1.6,
        bytes_written: 12_345,
      })
      const exp1 = await exportConfirmedChapterPdf({
        projectPath: pp,
        chapterPath: "wiki/chapters/ch1.md",
        chapterTitle: "第一章",
        target,
        readChapterContent: async () => finalMd,
      })
      expect(exp1.entry.chapterNumber).toBe(1)
      expect(exp1.entry.sessionId).toBe("sess-1")
      expect(exp1.entry.deduped).toBeUndefined()

      const expDedup = await exportConfirmedChapterPdf({
        projectPath: pp,
        chapterPath: "wiki/chapters/ch1.md",
        chapterTitle: "第一章",
        target,
        readChapterContent: async () => finalMd,
      })
      expect(expDedup.entry.deduped).toBe(true)
      expect(mockExportPdf).toHaveBeenCalledTimes(1)

      // 第二次导出不同目标且 status 读取失败 -> 溯源留空
      mockLoadNovelSessionStatus.mockRejectedValueOnce(new Error("no status"))
      mockExportPdf.mockResolvedValueOnce({
        target: "/exports/ch2.pdf",
        pages: 2,
        paragraphs: 1,
        font: "NotoSerif",
        line_height_ratio: 1.6,
        bytes_written: 2048,
      })
      const exp2 = await exportConfirmedChapterPdf({
        projectPath: pp,
        chapterPath: "wiki/chapters/ch2.md",
        chapterTitle: "第二章",
        target: "/exports/ch2.pdf",
        readChapterContent: async () => "---\nchapter_status: final\nchapter_number: 2\n---\n第二章内容",
      })
      expect(exp2.entry.sessionId).toBe("")
      expect(exp2.entry.chapterNumber).toBe(2)

      // 第三次导出：无 chapter_number（L327 null）、status 缺省字段（L354-356）、并发锁内同 id 已存在（L389）
      mockLoadNovelSessionStatus.mockResolvedValueOnce({})
      mockExportPdf.mockImplementationOnce(async () => {
        const curRaw = vfs.get(exportHistoryPath(pp))!
        const curObj = JSON.parse(curRaw) as { version: number; entries: Array<{ id: string; target: string }> }
        const preCheck = await assertChapterFinalForExport(async () => "---\nchapter_status: final\n---\n第三章内容")
        curObj.entries.push({ id: `/exports/ch3.pdf::${preCheck.confirmedDigest}`, target: "/exports/ch3.pdf" })
        vfs.set(exportHistoryPath(pp), JSON.stringify(curObj))
        return {
          target: "/exports/ch3.pdf",
          pages: 1,
          paragraphs: 1,
          font: "NotoSerif",
          line_height_ratio: 1.6,
          bytes_written: 1024,
        }
      })
      const exp3 = await exportConfirmedChapterPdf({
        projectPath: pp,
        chapterPath: "wiki/chapters/ch3.md",
        chapterTitle: "第三章",
        target: "/exports/ch3.pdf",
        readChapterContent: async () => "---\nchapter_status: final\n---\n第三章内容",
      })
      expect(exp3.entry.chapterNumber).toBeNull()
      expect(exp3.entry.sessionId).toBe("")

      // appendManuscriptExportHistory & loadManuscriptExportHistory
      const msEntry: ManuscriptExportHistoryEntry = {
        id: "ms-1",
        format: "EPUB",
        path: "/exports/book.epub",
        chapterCount: 10,
        draftCount: 0,
        includeDrafts: false,
        startChapter: 1,
        endChapter: 10,
        success: true,
        message: "ok",
        exportedAt: "2026-06-01T00:00:00Z",
      }
      await appendManuscriptExportHistory(pp, msEntry)
      await appendManuscriptExportHistory(pp, { ...msEntry, message: "updated" })
      const msList = await loadManuscriptExportHistory(pp)
      expect(msList).toHaveLength(1)
      expect(msList[0]?.message).toBe("updated")

      // markExportHistorySourceMissing：首次标记 1 条，再次标记 0 条
      expect(await markExportHistorySourceMissing({ projectPath: pp, chapterPath: "wiki/chapters/ch1.md" })).toBe(1)
      expect(await markExportHistorySourceMissing({ projectPath: pp, chapterPath: "wiki/chapters/ch1.md" })).toBe(0)
      expect(await markExportHistorySourceMissing({ projectPath: "/proj/empty", chapterPath: "x.md" })).toBe(0)
    })
  })

  describe("doctor-extras.ts", () => {
    it("collects all doctor extras (happy path + fallback/error path), safe maintenance ops, and authorized diagnostic bundle", async () => {
      mockGetCanonRevision.mockResolvedValueOnce(3)
      mockGetWikiFtsStatsNative.mockResolvedValueOnce({ ready: true })
      mockLoadNovelSessionStatus.mockResolvedValueOnce({
        current_task: { task_id: "t1", status: "completed", chapter_number: 4 },
        stage_metrics: [
          { tokenCost: 100, latencyMs: 250 },
          { tokenCost: Number.NaN, latencyMs: 50 },
        ],
      })
      mockGetChapterVolumes.mockResolvedValueOnce([
        { volumeNumber: 1, chapterRangeStart: 1, chapterRangeEnd: 10 },
      ])
      mockLoadFanficMergeProposal.mockResolvedValueOnce({ sourceBookId: "src-book", mode: "append" })
      mockListDirectory
        .mockResolvedValueOnce([
          { name: "en.md", path: "/proj/.novel/translation-drafts/en.md", is_dir: false },
          { name: "dir", path: "/proj/.novel/translation-drafts/dir", is_dir: true },
        ])
        .mockResolvedValueOnce([
          { name: "bak1.md", path: "/proj/.niko-buddy/chapter-backups/bak1.md", is_dir: false },
        ])
      mockLoadInteractiveGraph.mockResolvedValueOnce({ startNodeId: "missing", nodes: [], edges: [] })
      mockLintProjectOpenKbWiki.mockResolvedValueOnce({
        issueCount: 2,
        scannedPages: 12,
        errorCount: 1,
        warnCount: 1,
        byDimension: { frontmatter: 1, links: 1, structure: 0, freshness: 0 },
      })

      const full = await collectDoctorExtras("/proj")
      expect(full.statusJsonExists).toBe(true)
      expect(full.backupsPresent).toBe(true)
      expect(full.canonDualWriteEnabled).toBe(true)
      expect(full.ftsIndexReady).toBe(true)
      expect(full.budgetCompleted).toEqual(["t1"])
      expect(full.budgetTotals).toEqual({ tokenCost: 100, latencyMs: 300, entries: 2 })
      expect(full.volumeArc?.volumeNumber).toBe(1)
      expect(full.fanficMergePending).toEqual({ sourceBookId: "src-book", mode: "append" })
      expect(full.translationDraftCount).toBe(1)
      expect(full.playGraphErrors).toBeGreaterThanOrEqual(1)
      expect(full.openKbLintIssues).toBe(2)

      // 全部异步源报错 + FTS fallback 到 loadFtsIndex 报错
      mockGetCanonRevision.mockRejectedValueOnce(new Error("rev err"))
      mockGetWikiFtsStatsNative.mockRejectedValueOnce(new Error("native fts err"))
      mockLoadFtsIndex.mockRejectedValueOnce(new Error("json fts err"))
      mockLoadNovelSessionStatus.mockRejectedValueOnce(new Error("status err"))
      mockLoadFanficMergeProposal.mockRejectedValueOnce(new Error("fanfic err"))
      mockListDirectory.mockRejectedValueOnce(new Error("drafts err")).mockRejectedValueOnce(new Error("bak err"))
      mockLoadInteractiveGraph.mockRejectedValueOnce(new Error("graph err"))
      mockLintProjectOpenKbWiki.mockRejectedValueOnce(new Error("lint err"))

      const degraded = await collectDoctorExtras("/proj")
      expect(degraded.statusJsonExists).toBeUndefined()
      expect(degraded.ftsIndexReady).toBe(false)
      expect(degraded.backupsPresent).toBe(false)
      expect(degraded.volumeArc).toBeNull()

      // getChapterVolumes 空数组（L83）与缺省起止章号（L85-86）+ 异常分支 + loadFtsIndex 返回非空
      mockGetCanonRevision.mockResolvedValueOnce(0)
      mockGetWikiFtsStatsNative.mockResolvedValueOnce({ ready: false })
      mockLoadFtsIndex.mockResolvedValueOnce({ docs: [] })
      mockLoadNovelSessionStatus.mockResolvedValueOnce({ current_task: { task_id: "t2", status: "running", chapter_number: 2 } })
      mockGetChapterVolumes.mockResolvedValueOnce([])
      mockLoadFanficMergeProposal.mockResolvedValueOnce(null)
      mockListDirectory.mockResolvedValue([])
      mockLoadInteractiveGraph.mockResolvedValueOnce(null)
      mockLintProjectOpenKbWiki.mockResolvedValueOnce(null)
      expect((await collectDoctorExtras("/proj")).volumeArc).toBeNull()

      mockGetCanonRevision.mockResolvedValueOnce(0)
      mockGetWikiFtsStatsNative.mockResolvedValueOnce({ ready: true })
      mockLoadNovelSessionStatus.mockResolvedValueOnce({ current_task: { task_id: "t2b", status: "running", chapter_number: 5 } })
      mockGetChapterVolumes.mockResolvedValueOnce([{ volumeNumber: 2 }])
      mockLoadFanficMergeProposal.mockResolvedValueOnce(null)
      mockListDirectory.mockResolvedValue([])
      mockLoadInteractiveGraph.mockResolvedValueOnce(null)
      mockLintProjectOpenKbWiki.mockResolvedValueOnce(null)
      expect((await collectDoctorExtras("/proj")).volumeArc?.volumeNumber).toBe(2)

      mockGetCanonRevision.mockResolvedValueOnce(0)
      mockGetWikiFtsStatsNative.mockResolvedValueOnce({ ready: false })
      mockLoadFtsIndex.mockResolvedValueOnce({ docs: [] })
      mockLoadNovelSessionStatus.mockResolvedValueOnce({ current_task: { task_id: "t2", status: "running", chapter_number: 2 } })
      mockGetChapterVolumes.mockRejectedValueOnce(new Error("vol err"))
      mockLoadFanficMergeProposal.mockResolvedValueOnce(null)
      mockListDirectory.mockResolvedValue([])
      mockLoadInteractiveGraph.mockResolvedValueOnce(null)
      mockLintProjectOpenKbWiki.mockResolvedValueOnce(null)
      const volErr = await collectDoctorExtras("/proj")
      expect(volErr.ftsIndexReady).toBe(true)
      expect(volErr.volumeArc).toBeNull()

      // safeRebuildFtsIndex / safeTriggerVectorCompaction / safeRunVectorReconcile
      mockRebuildWikiFtsIndex.mockResolvedValueOnce({ indexed: 5, errors: [] })
      expect(await safeRebuildFtsIndex("/proj")).toEqual({ indexed: 5, errors: [] })
      mockRebuildWikiFtsIndex.mockRejectedValueOnce(new Error("fts fail"))
      expect(await safeRebuildFtsIndex("/proj")).toEqual({ indexed: 0, errors: ["fts fail"] })

      mockTriggerIdleCompaction.mockResolvedValueOnce({ compacted: true })
      expect(await safeTriggerVectorCompaction("/proj")).toEqual({ ok: true, detail: "ok" })
      mockTriggerIdleCompaction.mockResolvedValueOnce(null)
      expect(await safeTriggerVectorCompaction("/proj")).toEqual({ ok: true, detail: "no report" })
      mockTriggerIdleCompaction.mockRejectedValueOnce(new Error("compact err"))
      expect(await safeTriggerVectorCompaction("/proj")).toEqual({ ok: false, detail: "compact err" })

      mockListExpectedVectorPageIds.mockResolvedValueOnce(["a", "b", "c"])
      mockVectorReconcilePages.mockResolvedValueOnce({ skipped: true })
      expect(await safeRunVectorReconcile("/proj")).toEqual({
        ok: true,
        skipped: true,
        detail: "skipped_no_manifest",
      })
      mockListExpectedVectorPageIds.mockResolvedValueOnce(["a", "b", "c"])
      mockVectorReconcilePages.mockResolvedValueOnce({
        missing_pages: ["b"],
        deleted_pages: ["old"],
        failed_pages: ["c"],
      })
      const rec = await safeRunVectorReconcile("/proj")
      expect(rec.ok).toBe(true)
      expect(rec.detail).toBe("deleted=1,missing=1,failed=1")
      expect(rec.pathStats).toEqual({
        expectedCount: 3,
        presentCount: 1,
        missingCount: 1,
        deletedCount: 1,
        failedCount: 1,
        inSync: false,
      })
      // 缺省数组字段 + inSync 完整短路分支（L204-206、L214）
      mockListExpectedVectorPageIds.mockResolvedValueOnce(["a"])
      mockVectorReconcilePages.mockResolvedValueOnce({})
      expect((await safeRunVectorReconcile("/proj")).pathStats?.inSync).toBe(true)
      mockListExpectedVectorPageIds.mockResolvedValueOnce(["a"])
      mockVectorReconcilePages.mockResolvedValueOnce({ deleted_pages: ["old"] })
      expect((await safeRunVectorReconcile("/proj")).pathStats?.inSync).toBe(false)
      mockListExpectedVectorPageIds.mockResolvedValueOnce(["a"])
      mockVectorReconcilePages.mockResolvedValueOnce({ failed_pages: ["a"] })
      expect((await safeRunVectorReconcile("/proj")).pathStats?.inSync).toBe(false)
      mockListExpectedVectorPageIds.mockRejectedValueOnce(new Error("vec err"))
      expect(await safeRunVectorReconcile("/proj")).toEqual({ ok: false, detail: "vec err" })

      // collectUserAuthorizedDiagnosticBundle: 未授权拒绝 + 授权通过
      await expect(
        collectUserAuthorizedDiagnosticBundle("/proj", { userAuthorized: false }),
      ).rejects.toThrow()
      mockGetCanonRevision.mockResolvedValue(0)
      mockGetWikiFtsStatsNative.mockResolvedValue(null)
      mockLoadFtsIndex.mockResolvedValue(null)
      mockLoadNovelSessionStatus.mockResolvedValue(null)
      mockLoadFanficMergeProposal.mockResolvedValue(null)
      mockListDirectory.mockResolvedValue([])
      mockLoadInteractiveGraph.mockResolvedValue(null)
      mockLintProjectOpenKbWiki.mockResolvedValue(null)
      const bundle1 = await collectUserAuthorizedDiagnosticBundle("/proj", { userAuthorized: true })
      expect(bundle1.schemaVersion).toBeTruthy()
      const bundle2 = await collectUserAuthorizedDiagnosticBundle("", { userAuthorized: true })
      expect(bundle2.schemaVersion).toBeTruthy()
    })
  })

  describe("project-identity.ts", () => {
    it("covers canonicalProjectPath, ensureProjectId, registry CRUD, and pruneStaleProjects", async () => {
      expect(canonicalProjectPath("   ")).toBe("")
      expect(canonicalProjectPath("///")).toBe("/")
      expect(canonicalProjectPath("C:\\Books\\A///")).toBe("C:/Books/A")

      // Non-Tauri ensureProjectId
      mockIsTauri.mockReturnValue(false)
      expect(await ensureProjectId("/a/b")).toBe("web-_a_b")
      expect(await pruneStaleProjects()).toEqual([])

      // Tauri ensureProjectId: ENOENT -> mint, existing -> reuse, corrupt -> regenerate, non-ENOENT -> throw, write err -> warn
      mockIsTauri.mockReturnValue(true)
      const id1 = await ensureProjectId("/proj/p1")
      expect(id1).toBeTruthy()
      expect(await ensureProjectId("/proj/p1")).toBe(id1)

      vfs.set("/proj/p1/.niko-buddy/project.json", "{corrupt")
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
      mockCreateDirectory.mockRejectedValueOnce(new Error("mkdir warn"))
      mockWriteFile.mockRejectedValueOnce(new Error("write warn"))
      const id2 = await ensureProjectId("/proj/p1")
      expect(id2).not.toBe(id1)
      warnSpy.mockRestore()

      mockReadFile.mockRejectedValueOnce(new Error("系统找不到指定文件"))
      expect(await ensureProjectId("/proj/p2")).toBeTruthy()

      mockReadFile.mockRejectedValueOnce(new Error("EACCES permission denied"))
      await expect(ensureProjectId("/proj/p3")).rejects.toThrow("EACCES")

      // Registry load (non-strict fallback vs strict throw)
      mockStoreGet.mockRejectedValueOnce(new Error("store down"))
      expect(await loadRegistry()).toEqual({})
      mockStoreGet.mockRejectedValueOnce(new Error("store down"))
      await expect(loadRegistry({ strict: true })).rejects.toThrow("store down")

      // Upsert, deduplication by canonical path, lookup, remove
      await upsertProjectInfo("id-old", "/proj/book/", "OldBook")
      await upsertProjectInfo("id-new", "/proj/book", "NewBook")
      expect(await getProjectPathById("id-old")).toBeNull()
      expect(await getProjectPathById("id-new")).toBe("/proj/book")
      expect(await getProjectIdByPath("/proj/book/")).toBe("id-new")
      expect(await getProjectIdByPath("/proj/other")).toBeNull()

      await upsertProjectInfo("id-2", "/proj/two", "Two")
      expect(await removeProjectFromRegistry("id-missing")).toEqual([])
      expect(await removeProjectFromRegistry({ path: "/proj/two/" })).toHaveLength(1)
      expect(await removeProjectFromRegistry("id-new")).toHaveLength(1)

      // pruneStaleProjects: empty, default pathIsDirectory (true/false/error), custom existsCheck throw, duplicate path keep newest
      expect(await pruneStaleProjects()).toEqual([])
      webStoreData.set("projectRegistry", {
        a: { id: "a", path: "/p/missing", name: "M", lastOpened: 10 },
        b: { id: "b", path: "/p/dup", name: "D1", lastOpened: 10 },
        c: { id: "c", path: "/p/dup/", name: "D2", lastOpened: 30 },
        d: { id: "d", path: "/p/dup///", name: "D3", lastOpened: 20 },
        e: { id: "e", path: "/p/err", name: "E", lastOpened: 5 },
      })
      mockPathIsDirectory.mockImplementation(async (p) => {
        if (p === "/p/missing") return false
        if (p === "/p/err") throw new Error("stat fail")
        return true
      })
      const pruned1 = await pruneStaleProjects()
      expect(pruned1.map((x) => x.id).sort()).toEqual(["a", "b", "d"])

      const pruned2 = await pruneStaleProjects(async () => {
        throw new Error("custom check fail")
      })
      expect(pruned2).toEqual([])
    })
  })

  describe("composition-root.ts", () => {
    function setupDefaultProjectStoreMocks() {
      projectStoreMocks.loadTheme.mockResolvedValue("dark")
      projectStoreMocks.loadLlmConfig.mockResolvedValue(null)
      projectStoreMocks.loadAiChatModel.mockResolvedValue("gpt-chat")
      projectStoreMocks.loadDefaultLlmModel.mockResolvedValue("gpt-default")
      projectStoreMocks.loadProviderConfigs.mockResolvedValue(null)
      projectStoreMocks.loadActivePresetId.mockResolvedValue(null)
      projectStoreMocks.loadEmbeddingConfig.mockResolvedValue({ enabled: false, endpoint: "", apiKey: "", model: "" })
      projectStoreMocks.loadProxyConfig.mockResolvedValue({ enabled: false, url: "" })
      projectStoreMocks.loadLanguage.mockResolvedValue("zh-CN")
      projectStoreMocks.loadNovelMode.mockResolvedValue(true)
      projectStoreMocks.loadMaxHistoryMessages.mockResolvedValue(80)
      projectStoreMocks.loadRevisionFeedbackWindowConfig.mockResolvedValue({
        currentChapterIncludeShouldImprove: true,
        previousChapterCarryEnabled: true,
        lookbackChapterCount: 3,
        lookbackIncludeMustFixOnly: false,
      })
      projectStoreMocks.getLastProject.mockResolvedValue(null)
      projectStoreMocks.saveLastProject.mockResolvedValue(undefined)
      projectStoreMocks.saveLlmConfig.mockResolvedValue(undefined)
      projectStoreMocks.saveProviderConfigs.mockResolvedValue(undefined)
      projectStoreMocks.saveActivePresetId.mockResolvedValue(undefined)
      projectStoreMocks.migratePlaintextApiKeys.mockResolvedValue(undefined)
      projectStoreMocks.loadNovelConfig.mockResolvedValue(null)
      projectStoreMocks.loadAiWorkflowMode.mockResolvedValue("standard")
      projectStoreMocks.loadSourceWatchConfig.mockResolvedValue({ enabled: false })
      projectStoreMocks.loadScheduledImportConfig.mockResolvedValue(null)
      mockLoadEnvLlmDefault.mockReturnValue(null)
      mockResetProjectState.mockResolvedValue(undefined)
      mockApplyAntiAiTelemetryConsentOnProjectOpen.mockResolvedValue(undefined)
      mockShutdownAntiAiTelemetrySink.mockResolvedValue(undefined)
      mockFlushMetrics.mockResolvedValue(undefined)
      mockFlushContinuityMetrics.mockResolvedValue(undefined)
      mockCheckForAppUpdate.mockResolvedValue(undefined)
      mockInitAnalytics.mockResolvedValue(undefined)
      mockCleanupStaleProjectsAndConfigs.mockResolvedValue(undefined)
      mockRestoreIngestQueue.mockResolvedValue(undefined)
      mockRestoreDedupQueue.mockResolvedValue(undefined)
      mockStartProjectFileSync.mockResolvedValue(undefined)
      mockStopProjectFileSync.mockResolvedValue(undefined)
      mockReconcileStartupVectorsOnOpen.mockResolvedValue(undefined)
      mockLoadNovelSessionStatus.mockResolvedValue(null)
      mockMarkSessionInterrupted.mockResolvedValue(undefined)
      mockActivateCanonDualMigration.mockResolvedValue(undefined)
      mockLoadTaskSummaries.mockResolvedValue([])
      mockAttachTaskPersistence.mockReturnValue(vi.fn())
      mockHydrateChatHistoryWithInterruptedDeepChapter.mockImplementation((chat: unknown) => chat)
    }

    it("covers initializeApp with env defaults, preset resolution, pagehide/idle callbacks, concurrency, and error handling", async () => {
      setupDefaultProjectStoreMocks()
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})

      const pagehideHandlers: Array<() => void> = []
      Object.defineProperty(globalThis, "window", {
        value: {
          requestIdleCallback: (cb: () => void) => {
            cb()
            return 1
          },
          addEventListener: (ev: string, fn: () => void) => {
            if (ev === "pagehide") pagehideHandlers.push(fn)
          },
        },
        configurable: true,
      })

      // envLlmDefault 回退 + lastProject 打开失败捕获 + 并发 initializeApp 去重
      mockLoadEnvLlmDefault.mockReturnValueOnce({
        config: { provider: "openai", apiKey: "env-k", model: "env-m", ollamaUrl: "", customEndpoint: "" },
        providerConfigs: { openai: { apiKey: "env-k" } },
        activePresetId: "openai",
      })
      projectStoreMocks.getLastProject.mockResolvedValueOnce({ id: "p0", path: "/proj/last", name: "Last" })
      mockOpenProject.mockRejectedValueOnce(new Error("open last failed"))
      mockCheckForAppUpdate.mockRejectedValueOnce(new Error("update net err"))
      mockInitAnalytics.mockImplementationOnce(() => {
        throw new Error("sync analytics err")
      })

      const p1 = initializeApp()
      const p2 = initializeApp()
      expect(p1).toBe(p2)
      await p1
      expect(projectStoreMocks.saveLlmConfig).toHaveBeenCalled()
      expect(projectStoreMocks.saveProviderConfigs).toHaveBeenCalled()
      expect(projectStoreMocks.saveActivePresetId).toHaveBeenCalled()
      expect(mockEnsureLanguageLoaded).toHaveBeenCalledWith("zh-CN")
      expect(mockChangeLanguage).toHaveBeenCalledWith("zh-CN")

      // 触发 pagehide -> 执行注册的 telemetry lifecycle flush
      for (const h of pagehideHandlers) h()
      await runLifecycleFlushes()
      expect(mockShutdownAntiAiTelemetrySink).toHaveBeenCalled()

      // savedActivePreset 重解析 + isDeepEqual 全分支（null、相等跳过落盘、键名不等、数组相等/长度不等/元素不等、类型不等）+ 无 requestIdleCallback 回退 + 顶层 catch
      Reflect.deleteProperty(globalThis, "window")
      const preset = LLM_PRESETS[0]!
      // 1) savedConfig=null + savedProviderConfigs=null（覆盖 L81-82、L197）
      projectStoreMocks.loadTheme.mockResolvedValueOnce(null)
      projectStoreMocks.loadLlmConfig.mockResolvedValueOnce(null)
      projectStoreMocks.loadProviderConfigs.mockResolvedValueOnce(null)
      projectStoreMocks.loadActivePresetId.mockResolvedValueOnce(preset.id)
      projectStoreMocks.getLastProject.mockResolvedValueOnce({ id: "p1", path: "/proj/ok", name: "Ok" })
      mockOpenProject.mockResolvedValueOnce({ id: "p1", path: "/proj/ok", name: "Ok" } as WikiProject)
      await initializeApp()
      const resolvedBaseline = { ...wikiStoreState.llmConfig }

      // 2) savedConfig 与 resolved 完全深相等（跳过 saveLlmConfig，覆盖 L80、L96-100）
      projectStoreMocks.saveLlmConfig.mockClear()
      projectStoreMocks.loadLlmConfig.mockResolvedValueOnce({ ...resolvedBaseline })
      projectStoreMocks.loadProviderConfigs.mockResolvedValueOnce({})
      projectStoreMocks.loadActivePresetId.mockResolvedValueOnce(preset.id)
      await initializeApp()
      expect(projectStoreMocks.saveLlmConfig).not.toHaveBeenCalled()

      // 3) 同键数但键名不同（覆盖 L97）
      const renamedKeyCfg = { ...resolvedBaseline } as Record<string, unknown>
      delete renamedKeyCfg["model"]
      renamedKeyCfg["otherKey"] = "x"
      projectStoreMocks.loadLlmConfig.mockResolvedValueOnce(renamedKeyCfg)
      projectStoreMocks.loadProviderConfigs.mockResolvedValueOnce({})
      projectStoreMocks.loadActivePresetId.mockResolvedValueOnce(preset.id)
      await initializeApp()
      expect(projectStoreMocks.saveLlmConfig).toHaveBeenCalledTimes(1)

      // 4) 同键但值不同（覆盖 L98）+ 数组相等/元素不等/长度不等/数组与非数组对比（覆盖 L84-89）
      projectStoreMocks.loadLlmConfig.mockResolvedValueOnce({ ...resolvedBaseline, model: "different-model" })
      projectStoreMocks.loadProviderConfigs.mockResolvedValueOnce({})
      projectStoreMocks.loadActivePresetId.mockResolvedValueOnce(preset.id)
      await initializeApp()

      const arrOverride = { apiKey: ["k1", "k2"] }
      projectStoreMocks.loadLlmConfig.mockResolvedValueOnce({ ...resolvedBaseline, apiKey: ["k1", "k2"] })
      projectStoreMocks.loadProviderConfigs.mockResolvedValueOnce({ [preset.id]: arrOverride })
      projectStoreMocks.loadActivePresetId.mockResolvedValueOnce(preset.id)
      await initializeApp()

      projectStoreMocks.loadLlmConfig.mockResolvedValueOnce({ ...resolvedBaseline, apiKey: ["k1", "k3"] })
      projectStoreMocks.loadProviderConfigs.mockResolvedValueOnce({ [preset.id]: arrOverride })
      projectStoreMocks.loadActivePresetId.mockResolvedValueOnce(preset.id)
      await initializeApp()

      projectStoreMocks.loadLlmConfig.mockResolvedValueOnce({ ...resolvedBaseline, apiKey: ["k1"] })
      projectStoreMocks.loadProviderConfigs.mockResolvedValueOnce({ [preset.id]: arrOverride })
      projectStoreMocks.loadActivePresetId.mockResolvedValueOnce(preset.id)
      await initializeApp()

      projectStoreMocks.loadLlmConfig.mockResolvedValueOnce({ ...resolvedBaseline, apiKey: { a: 1 } })
      projectStoreMocks.loadProviderConfigs.mockResolvedValueOnce({ [preset.id]: arrOverride })
      projectStoreMocks.loadActivePresetId.mockResolvedValueOnce(preset.id)
      await initializeApp()

      // 顶层 Promise.all 抛错 -> 捕获日志
      projectStoreMocks.loadTheme.mockRejectedValueOnce(new Error("init boom"))
      await initializeApp()

      errSpy.mockRestore()
      warnSpy.mockRestore()
    })

    it("covers hydrateProjectOnOpen across Tauri/non-Tauri, queues, sync, scheduledImport, chat/tasks/reviews, and stale tokens", async () => {
      setupDefaultProjectStoreMocks()
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})

      const proj: WikiProject = { id: "p1", path: "/proj/novel", name: "Novel" } as WikiProject
      wikiStoreState.novelMode = undefined

      // 完整 Tauri 路径：fromCreate=true -> director，开启 sourceWatch、scheduledImport、中断会话、拆书任务恢复、审查项
      projectStoreMocks.loadNovelConfig.mockResolvedValueOnce({ chapterTargetChars: 3000 })
      projectStoreMocks.loadSourceWatchConfig.mockResolvedValueOnce({ enabled: true })
      projectStoreMocks.loadScheduledImportConfig.mockResolvedValueOnce({
        enabled: true,
        path: "raw/incoming",
        interval: 30,
        lastScan: null,
      })
      vfs.set("/proj/novel/.niko-buddy/review.json", JSON.stringify([makeReviewItem("rev1")]))
      vfs.set("/proj/novel/.niko-buddy/conversations.json", JSON.stringify([makeConv("c1", "A", 10), makeConv("c2", "B", 20)]))
      vfs.set("/proj/novel/.niko-buddy/chats/c1.json", JSON.stringify([makeMsg("m1", "c1")]))
      mockLoadNovelSessionStatus.mockResolvedValueOnce({ status: "running" })
      mockHydrateChatHistoryWithInterruptedDeepChapter.mockReturnValueOnce({
        conversations: [makeConv("c1", "A", 10), makeConv("c2", "B", 20)],
        messages: [makeMsg("m1", "c1")],
        focusConversationId: "c1",
      })
      mockLoadTaskSummaries.mockResolvedValueOnce([
        { id: "tk1", status: "running" },
        { id: "tk2", status: "completed" },
      ])
      const detachSpy = vi.fn()
      mockAttachTaskPersistence.mockReturnValueOnce(detachSpy)

      await hydrateProjectOnOpen(proj, { fromCreate: true })
      await Promise.resolve()
      await Promise.resolve()

      expect(wikiStoreState.setNovelMode).toHaveBeenCalledWith(true)
      expect(wikiStoreState.setActiveView).toHaveBeenCalledWith("director")
      expect(mockSetMetricsFilePath).toHaveBeenCalled()
      expect(mockSetContinuityMetricsFilePath).toHaveBeenCalled()
      expect(mockStartProjectFileSync).toHaveBeenCalled()
      expect(mockStartScheduledImport).toHaveBeenCalled()
      expect(mockMarkSessionInterrupted).toHaveBeenCalledWith("/proj/novel")
      await vi.waitFor(() => {
        expect(mockActivateCanonDualMigration).toHaveBeenCalledWith("/proj/novel")
      })
      expect(chatStoreState.setActiveConversation).toHaveBeenCalledWith("c1")
      expect(wikiStoreState.setChatExpanded).toHaveBeenCalledWith(true)
      expect(bookAnalysisStoreState.hydrateTasks).toHaveBeenCalledWith([
        { id: "tk1", status: "error", error: "应用重启，任务已中断" },
        { id: "tk2", status: "completed" },
      ])
      expect(reviewStoreState.setItems).toHaveBeenCalled()

      // 触发项目重置回调，释放 task persistence
      runRegisteredProjectResetCallbacks()
      expect(detachSpy).toHaveBeenCalledTimes(1)

      // 各项失败降级分支（createDirectory、queues、dedup 同步抛错、fileSync start/stop/config、scheduledImport start、canon、markInterrupted、chat/reviews/tasks 异常）
      mockCreateDirectory.mockRejectedValueOnce(new Error("metrics mkdir err"))
      mockRestoreIngestQueue.mockRejectedValueOnce(new Error("ingest err"))
      mockRestoreDedupQueue.mockRejectedValueOnce(new Error("dedup err"))
      projectStoreMocks.loadSourceWatchConfig.mockResolvedValueOnce({ enabled: false })
      mockStopProjectFileSync.mockRejectedValueOnce(new Error("stop sync err"))
      mockReconcileStartupVectorsOnOpen.mockRejectedValueOnce(new Error("vec rec err"))
      projectStoreMocks.loadScheduledImportConfig.mockRejectedValueOnce(new Error("sched err"))
      mockListDirectory.mockRejectedValueOnce(new Error("tree err"))
      mockLoadNovelSessionStatus.mockRejectedValueOnce(new Error("status err"))
      mockLoadTaskSummaries.mockRejectedValueOnce(new Error("tasks err"))

      await hydrateProjectOnOpen(proj, { landingView: "wiki" })
      await Promise.resolve()
      await Promise.resolve()

      // 补充：dedup 同步抛错（L343）、startProjectFileSync 失败（L355）、startScheduledImport 抛错（L404）、
      //       activateCanonDualMigration 失败（L443）、paused + markSessionInterrupted 失败（L450-455）、chat/review 异常（L472/L517）
      wikiStoreState.novelMode = true
      mockRestoreDedupQueue.mockImplementationOnce(() => {
        throw new Error("dedup sync throw")
      })
      projectStoreMocks.loadSourceWatchConfig.mockResolvedValueOnce({ enabled: true })
      mockStartProjectFileSync.mockRejectedValueOnce(new Error("start sync err"))
      projectStoreMocks.loadScheduledImportConfig.mockResolvedValueOnce({
        enabled: true,
        path: "/abs/incoming",
        interval: 30,
        lastScan: null,
      })
      mockStartScheduledImport.mockImplementationOnce(() => {
        throw new Error("start sched err")
      })
      mockLoadNovelSessionStatus.mockResolvedValueOnce({ status: "paused" })
      mockActivateCanonDualMigration.mockRejectedValueOnce(new Error("canon fail"))
      mockMarkSessionInterrupted.mockRejectedValueOnce(new Error("mark fail"))
      reviewStoreState.clearNovelReviewEntries.mockImplementationOnce(() => {
        throw new Error("review store boom")
      })
      await hydrateProjectOnOpen(proj, { landingView: "wiki" })
      await Promise.resolve()
      await Promise.resolve()

      // loadSourceWatchConfig 拒绝（L365）+ hydrateChatHistory 抛错（L472）
      projectStoreMocks.loadSourceWatchConfig.mockRejectedValueOnce(new Error("watch cfg err"))
      mockHydrateChatHistoryWithInterruptedDeepChapter.mockImplementationOnce(() => {
        throw new Error("chat hydrate boom")
      })
      await hydrateProjectOnOpen(proj, { landingView: "wiki" })
      await Promise.resolve()
      await Promise.resolve()

      // 阶段 2 各异步边界的 stale HydrateToken 早退（L276/290/311/325/337/350/372/394/400/423/430/458/480/499/509/549）
      const staleResolvers: Array<() => void> = []
      const defer = <T,>(val: T): Promise<T> =>
        new Promise<T>((resolve) => {
          staleResolvers.push(() => resolve(val))
        })

      // 批次 A：阶段 2 起始即失效（bumpDataVersion 内抢发新 open -> 覆盖 dynamic import L276/325/337/549 及各初始 await L290/311/350/372/423/480/499/509）
      mockCreateDirectory.mockImplementationOnce(() => defer(undefined))
      projectStoreMocks.loadNovelConfig.mockImplementationOnce(() => defer(null))
      projectStoreMocks.loadSourceWatchConfig.mockImplementationOnce(() => defer({ enabled: false }))
      projectStoreMocks.loadScheduledImportConfig.mockImplementationOnce(() => defer(null))
      mockLoadTaskSummaries.mockImplementationOnce(() => defer([]))
      mockListDirectory.mockImplementationOnce(() => defer([]))
      mockReadFile.mockImplementationOnce(() => defer("[]")).mockImplementationOnce(() => defer("[]"))
      let triggeredNewer = false
      let newerPromise: Promise<void> | null = null
      wikiStoreState.bumpDataVersion.mockImplementationOnce(() => {
        if (!triggeredNewer) {
          triggeredNewer = true
          newerPromise = hydrateProjectOnOpen({ id: "p-win1", path: "/proj/win1", name: "Win1" } as WikiProject)
        }
      })
      const staleA = hydrateProjectOnOpen({ id: "p-staleA", path: "/proj/staleA", name: "StaleA" } as WikiProject)
      await vi.waitFor(() => {
        expect(staleResolvers.length).toBeGreaterThanOrEqual(6)
      })
      for (const r of staleResolvers.splice(0)) r()
      await Promise.all([staleA, newerPromise])

      // 批次 B：链式 await 中途失效（scheduledImport catch -> L394、scheduledImport start -> L400、loadNovelSessionStatus -> L430、markSessionInterrupted -> L458）
      let releaseStatusB!: (v: unknown) => void
      let markStatusBEntered!: () => void
      const statusBEntered = new Promise<void>((r) => { markStatusBEntered = r })
      mockLoadNovelSessionStatus.mockImplementationOnce(
        () => new Promise((resolve) => {
          releaseStatusB = resolve
          markStatusBEntered()
        }),
      )
      let rejectSchedB!: (e: Error) => void
      let markSchedBEntered!: () => void
      const schedBEntered = new Promise<void>((r) => { markSchedBEntered = r })
      projectStoreMocks.loadScheduledImportConfig.mockImplementationOnce(
        () => new Promise((_, reject) => {
          rejectSchedB = reject
          markSchedBEntered()
        }),
      )
      const staleB = hydrateProjectOnOpen({ id: "p-staleB", path: "/proj/staleB", name: "StaleB" } as WikiProject)
      await Promise.all([statusBEntered, schedBEntered])
      const winB = hydrateProjectOnOpen({ id: "p-winB", path: "/proj/winB", name: "WinB" } as WikiProject)
      releaseStatusB({ status: "running" })
      rejectSchedB(new Error("sched stale err"))
      await Promise.all([staleB, winB])

      let releaseMarkC!: () => void
      let markCEntered!: () => void
      const cEntered = new Promise<void>((r) => { markCEntered = r })
      mockLoadNovelSessionStatus.mockResolvedValueOnce({ status: "running", canon_migration: "dual" })
      mockMarkSessionInterrupted.mockImplementationOnce(
        () => new Promise<void>((resolve) => {
          releaseMarkC = resolve
          markCEntered()
        }),
      )
      projectStoreMocks.loadScheduledImportConfig.mockResolvedValueOnce({
        enabled: true,
        path: "/abs/c",
        interval: 15,
        lastScan: null,
      })
      const staleC = hydrateProjectOnOpen({ id: "p-staleC", path: "/proj/staleC", name: "StaleC" } as WikiProject)
      await cEntered
      const winC = hydrateProjectOnOpen({ id: "p-winC", path: "/proj/winC", name: "WinC" } as WikiProject)
      releaseMarkC()
      await Promise.all([staleC, winC])

      // 非 Tauri 模式 + 竞态 token 失效提前退出（L528）
      mockIsTauri.mockReturnValue(false)
      let releaseReset!: () => void
      mockResetProjectState.mockImplementationOnce(
        () => new Promise<void>((resolve) => { releaseReset = resolve }),
      )
      const staleOpen = hydrateProjectOnOpen({ id: "p-old", path: "/proj/old", name: "Old" } as WikiProject)
      const newerOpen = hydrateProjectOnOpen({ id: "p-new", path: "/proj/new", name: "New" } as WikiProject)
      releaseReset()
      await Promise.all([staleOpen, newerOpen])

      errSpy.mockRestore()
      warnSpy.mockRestore()
    })
  })
})
