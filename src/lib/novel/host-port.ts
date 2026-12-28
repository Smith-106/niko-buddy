import type { FileChangeTask } from "@/commands/file-sync"
import type { McpConfig } from "@/lib/mcp/config"
import type {
  AppActiveView,
  ChatDockPosition,
  EmbeddingConfig,
  LlmConfig,
  MultimodalConfig,
  NovelConfig,
  OutputLanguage,
  ProviderConfigs,
  ProxyConfig,
  RerankConfig,
  RevisionFeedbackWindowConfig,
  ScheduledImportConfig,
  SearchApiConfig,
  SettingsCategoryId,
  SourceWatchConfig,
} from "@/types/app-config"
import type { AiWorkflowMode } from "@/lib/agent/workflow-mode"
import type { SkillLibrarySubTab } from "@/lib/canonical-view"
import type { AppTheme } from "@/lib/theme-utils"
import type { FileNode, WikiProject } from "@/types/wiki"
import type { BookAnalysisTask } from "./book-analysis/types"
import type { ContextPack } from "./context"
import type { DimensionReviewResult, SixReviewDimensionKey } from "./review/dimension-review-adapter"
import type { MeasurementFingerprint } from "./pipeline/measurement-fingerprint"
import type { NovelReviewResult } from "./review/review-adapter"

export interface NovelReviewRunState {
  projectPath: string
  filePath?: string
  runId: string
  running: boolean
  error?: string
  results: NovelReviewResult[]
  thinking?: string
  dimensionResults?: Partial<Record<SixReviewDimensionKey, DimensionReviewResult>>
  dimensionThinking?: Partial<Record<SixReviewDimensionKey, string>>
  activeDimension?: SixReviewDimensionKey
  dimensionProgress?: string
  measurementFingerprint?: MeasurementFingerprint | null
  gateStatus?: "completed" | "incomplete" | "suspect"
}

export type NovelReviewRunFinishState = Omit<
  Partial<NovelReviewRunState>,
  "runId" | "projectPath" | "filePath"
>

export interface NovelWikiStatePort {
  project: WikiProject | null
  activeView?: AppActiveView
  activeSettingsCategory?: SettingsCategoryId | null
  fileTree: FileNode[]
  selectedFile: string | null
  fileContent: string
  dataVersion: number
  chatDockPosition: ChatDockPosition
  focusMode: boolean
  theme: AppTheme
  uiFontSizeScale: number
  aiChatModel: string
  defaultLlmModel: string
  activePresetId?: string | null
  offlineMode: boolean
  novelMode: boolean
  outputLanguage: OutputLanguage
  aiWorkflowMode?: AiWorkflowMode
  graphLabelDisplayMode?: string
  graphEdgeStyle?: string
  graphEdgeColorHex?: string
  graphEdgeStrengthPercent?: number
  graphEdgeLabelsAlwaysVisible?: boolean
  llmConfig: LlmConfig
  embeddingConfig: EmbeddingConfig
  rerankConfig: RerankConfig
  searchApiConfig: SearchApiConfig
  multimodalConfig: MultimodalConfig
  proxyConfig: ProxyConfig
  scheduledImportConfig: ScheduledImportConfig
  sourceWatchConfig: SourceWatchConfig
  novelConfig: NovelConfig
  revisionFeedbackWindowConfig: RevisionFeedbackWindowConfig
  providerConfigs: ProviderConfigs
  mcpConfig: McpConfig | null
  reviewRun: NovelReviewRunState | null
  reviewRunAbortController: AbortController | null
  thrilSoftGateAcknowledgedByChapter: Record<string, boolean>
  setFileTree: (tree: FileNode[]) => void
  setActiveView: (view: AppActiveView) => void
  setActiveSettingsCategory?: (category: SettingsCategoryId | null) => void
  setSkillLibraryTab?: (tab: SkillLibrarySubTab) => void
  setSelectedFile: (path: string | null) => void
  setFileContent: (content: string) => void
  setChatDockPosition: (position: ChatDockPosition) => void
  setFocusMode: (enabled: boolean) => void
  setTheme: (theme: AppTheme) => void
  setUiFontSizeScale: (scale: number) => void
  setOfflineMode: (enabled: boolean) => void
  setDefaultLlmModel: (model: string) => void
  setAiChatModel: (model: string) => void
  setActivePresetId?: (id: string | null) => void
  setOutputLanguage?: (lang: OutputLanguage) => void
  setAiWorkflowMode?: (mode: AiWorkflowMode) => void
  setNovelMode?: (novelMode: boolean) => void
  setGraphLabelDisplayMode?: (mode: string) => void
  setGraphEdgeStyle?: (style: string) => void
  setGraphEdgeColorHex?: (hex: string) => void
  setGraphEdgeStrengthPercent?: (pct: number) => void
  setGraphEdgeLabelsAlwaysVisible?: (v: boolean) => void
  setScheduledImportConfig: (config: ScheduledImportConfig) => void
  setNovelConfig: (config: Partial<NovelConfig>) => void
  setCommunitySummaryError: (error: string | null) => void
  setReviewRun: (reviewRun: NovelReviewRunState | null) => void
  finishReviewRun: (runId: string, reviewRun: NovelReviewRunFinishState) => void
  bumpDataVersion: () => void
}

export interface NovelWikiStorePort {
  getState: () => NovelWikiStatePort
  setState: (
    partial:
      | Partial<NovelWikiStatePort>
      | ((state: NovelWikiStatePort) => Partial<NovelWikiStatePort>),
  ) => void
}

export interface NovelBookAnalysisStatePort {
  tasks: BookAnalysisTask[]
  reset: () => void
}

export interface NovelBookAnalysisStorePort {
  getState: () => NovelBookAnalysisStatePort
  subscribe: (listener: (state: NovelBookAnalysisStatePort) => void) => () => void
}

export interface NovelOutlineChatMessagePort {
  role: string
  content: string
}

export interface NovelOutlineChatConversationPort {
  id: string
  title: string
  createdAt: number
  messages: NovelOutlineChatMessagePort[]
}

export interface NovelOutlineChatStatePort {
  loaded: boolean
  loadedProjectPath?: string | null
  loadFromDisk: () => Promise<void>
  conversations: NovelOutlineChatConversationPort[]
}

export interface NovelOutlineChatStorePort {
  getState: () => NovelOutlineChatStatePort
}

export interface NovelOutlineGenerationTaskPort {
  id: string
  projectPath: string
  kind: "outline" | "refine" | "ingest"
  genre: string
  scale: string
  premise: string
  prompt: string
  userRequest: string
  selectedSectionKey: string | null
  displayTitle: string | null
  writeMode: string | null
  targetPath: string | null
  outlinePath: string | null
  status: "generating" | "generated" | "ingesting" | "done" | "error"
  message: string
  error: string | null
  createdAt: number
  updatedAt: number
}

export interface NovelCreateOutlineTaskInputPort {
  projectPath: string
  kind?: "outline" | "refine" | "ingest"
  genre?: string
  scale?: string
  premise?: string
  prompt?: string
  userRequest?: string
  selectedSectionKey?: string | null
  displayTitle?: string | null
  writeMode?: string | null
  targetPath?: string | null
  outlinePath?: string | null
  status?: "generating" | "generated" | "ingesting" | "done" | "error"
  message?: string
  error?: string | null
}

export interface NovelOutlineGenerationStatePort {
  tasks: NovelOutlineGenerationTaskPort[]
  createTask: (input: NovelCreateOutlineTaskInputPort) => string
  updateTask: (taskId: string, patch: Partial<NovelOutlineGenerationTaskPort>) => void
}

export interface NovelOutlineGenerationStorePort {
  getState: () => NovelOutlineGenerationStatePort
}

export type NovelImportProgressKind =
  | "chapter"
  | "outline"
  | "outline_generation"
  | "outline_refinement"
  | "batch_extraction"

export type NovelImportProgressStatus =
  | "running"
  | "done"
  | "cancelled"
  | "error"
  | "pending"
  | "skipped"

export interface NovelImportProgressTaskPort {
  id: string
  projectPath: string
  kind: NovelImportProgressKind
  status: NovelImportProgressStatus
  completed: number
  total: number
  currentTitle: string
  message?: string
  error?: string
  cancelling: boolean
  createdAt: number
  updatedAt: number
  abortController?: AbortController
}

export interface NovelStartImportProgressTaskInputPort {
  projectPath: string
  kind: NovelImportProgressKind
  total: number
  currentTitle?: string
  message?: string
  abortController?: AbortController
}

export interface NovelImportProgressStatePort {
  startTask: (input: NovelStartImportProgressTaskInputPort) => string
  finishTask: (
    taskId: string,
    status: Exclude<NovelImportProgressStatus, "running">,
    patch?: Partial<NovelImportProgressTaskPort>,
  ) => void
}

export interface NovelImportProgressStorePort {
  getState: () => NovelImportProgressStatePort
}

export interface NovelReviewOptionPort {
  label: string
  action: string
}

export interface NovelReviewItemPort {
  id: string
  type: "contradiction" | "duplicate" | "missing-page" | "confirm" | "suggestion"
  title: string
  description: string
  sourcePath?: string
  affectedPages?: string[]
  searchQueries?: string[]
  options: NovelReviewOptionPort[]
  resolved: boolean
  resolvedAction?: string
  createdAt: number
}

export interface NovelReviewEntryPort {
  id: string
  chapterNumber: number
  results: NovelReviewResult[]
  createdAt: string
  resolved: boolean
}

export interface NovelReviewStatePort {
  items: NovelReviewItemPort[]
  novelReviewEntries: NovelReviewEntryPort[]
  addItem: (item: Omit<NovelReviewItemPort, "id" | "resolved" | "createdAt">) => void
  addItems: (items: Omit<NovelReviewItemPort, "id" | "resolved" | "createdAt">[]) => void
  setItems: (items: NovelReviewItemPort[]) => void
  resolveItem: (id: string, action: string) => void
  dismissItem: (id: string) => void
  clearResolved: () => void
  addNovelReviewEntry: (entry: NovelReviewEntryPort) => void
  dismissNovelReviewEntry: (id: string) => void
  clearNovelReviewEntries: () => void
}

export interface NovelReviewStorePort {
  getState: () => NovelReviewStatePort
  setState: (
    partial:
      | Partial<NovelReviewStatePort>
      | ((state: NovelReviewStatePort) => Partial<NovelReviewStatePort>),
  ) => void
  subscribe: (listener: (state: NovelReviewStatePort, prevState: NovelReviewStatePort) => void) => () => void
}

export interface NovelChatConversationPort {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  deAiMode: boolean
  inputDraft?: string
}

export interface NovelMessageReferencePort {
  title: string
  path: string
}

export interface NovelChatDisplayMessagePort {
  id: string
  role: "user" | "assistant" | "system"
  content: string
  timestamp: number
  conversationId: string
  references?: NovelMessageReferencePort[]
  discarded?: boolean
}

export interface NovelChatStatePort {
  conversations: NovelChatConversationPort[]
  activeConversationId: string | null
  messages: NovelChatDisplayMessagePort[]
  streamingContents: Record<string, string>
  mode: "chat" | "ingest"
  ingestSource: string | null
  maxHistoryMessages: number
  lastContextPack?: ContextPack | null
  setMode: (mode: "chat" | "ingest") => void
  setIngestSource: (path: string | null) => void
  clearMessages: () => void
  clearStreaming: (conversationId: string) => void
  addMessage: (role: "user" | "assistant" | "system", content: string) => void
  startStreaming: (conversationId: string) => void
  appendStreamToken: (token: string, conversationId: string) => void
  finalizeStream: (content: string, references?: NovelMessageReferencePort[] | undefined, targetConvId?: string) => void
  setMessages: (messages: NovelChatDisplayMessagePort[]) => void
  setConversations: (conversations: NovelChatConversationPort[]) => void
}

export interface NovelChatStorePort {
  getState: () => NovelChatStatePort
  setState: (
    partial:
      | Partial<NovelChatStatePort>
      | ((state: NovelChatStatePort) => Partial<NovelChatStatePort>),
  ) => void
  subscribe: (listener: (state: NovelChatStatePort, prevState: NovelChatStatePort) => void) => () => void
}

export interface NovelActivityItemPort {
  id: string
  type: "ingest" | "lint" | "query"
  title: string
  status: "running" | "done" | "error"
  detail: string
  filesWritten: string[]
  createdAt: number
}

export interface NovelActivityStatePort {
  items: NovelActivityItemPort[]
  addItem: (item: Omit<NovelActivityItemPort, "id" | "createdAt">) => string
  updateItem: (id: string, updates: Partial<Pick<NovelActivityItemPort, "status" | "detail" | "filesWritten">>) => void
  appendDetail: (id: string, text: string) => void
  clearDone: () => void
}

export interface NovelActivityStorePort {
  getState: () => NovelActivityStatePort
  setState: (
    partial:
      | Partial<NovelActivityStatePort>
      | ((state: NovelActivityStatePort) => Partial<NovelActivityStatePort>),
  ) => void
}

export interface NovelFileSyncStatePort {
  tasks: FileChangeTask[]
  running: boolean
  lastError: string | null
  setTasks: (tasks: FileChangeTask[]) => void
  setRunning: (running: boolean) => void
  setLastError: (error: string | null) => void
  clear: () => void
}

export interface NovelFileSyncStorePort {
  getState: () => NovelFileSyncStatePort
}

export interface NovelHostPorts {
  wikiStore: NovelWikiStorePort
  bookAnalysisStore: NovelBookAnalysisStorePort
  outlineChatStore: NovelOutlineChatStorePort
  outlineGenerationStore: NovelOutlineGenerationStorePort
  importProgressStore: NovelImportProgressStorePort
  chatStore: NovelChatStorePort
  reviewStore: NovelReviewStorePort
  activityStore: NovelActivityStorePort
  fileSyncStore: NovelFileSyncStorePort
}

const HOST_PORTS_SYMBOL = Symbol.for("qmai.novelHostPorts")

type GlobalWithHostPorts = typeof globalThis & {
  [HOST_PORTS_SYMBOL]?: Partial<NovelHostPorts>
}

/** Register host store ports onto a shared global symbol surviving module resets. */
export function registerNovelHostPorts(ports: Partial<NovelHostPorts>): void {
  const g = globalThis as GlobalWithHostPorts
  g[HOST_PORTS_SYMBOL] = { ...ports }
}

/** Clear registered host ports (primarily for isolated port unit tests). */
export function resetNovelHostPortsForTest(): void {
  const g = globalThis as GlobalWithHostPorts
  delete g[HOST_PORTS_SYMBOL]
}

/** Whether at least one host port registry has been installed. */
export function isNovelHostPortsRegistered(): boolean {
  const g = globalThis as GlobalWithHostPorts
  return g[HOST_PORTS_SYMBOL] !== undefined
}

/** Return the registered host port bag or fail fast with a contextual error. */
export function getNovelHostPorts(): Partial<NovelHostPorts> {
  const g = globalThis as GlobalWithHostPorts
  const ports = g[HOST_PORTS_SYMBOL]
  if (!ports) {
    throw new Error(
      "NovelHostPorts has not been registered. Call registerNovelHostPortsFromStores() before invoking novel workflows.",
    )
  }
  return ports
}

function requirePort<K extends keyof NovelHostPorts>(key: K): NovelHostPorts[K] {
  const ports = getNovelHostPorts()
  const entry = ports[key]
  if (!entry) {
    throw new Error(
      `NovelHostPorts.${String(key)} is not registered. Call registerNovelHostPortsFromStores() before invoking novel workflows.`,
    )
  }
  return entry
}

export function getWikiStorePort(): NovelWikiStorePort {
  return requirePort("wikiStore")
}

export function getBookAnalysisStorePort(): NovelBookAnalysisStorePort {
  return requirePort("bookAnalysisStore")
}

export function getOutlineChatStorePort(): NovelOutlineChatStorePort {
  return requirePort("outlineChatStore")
}

export function getOutlineGenerationStorePort(): NovelOutlineGenerationStorePort {
  return requirePort("outlineGenerationStore")
}

export function getImportProgressStorePort(): NovelImportProgressStorePort {
  return requirePort("importProgressStore")
}

export function getOptionalWikiState(): NovelWikiStatePort | undefined {
  if (!isNovelHostPortsRegistered()) return undefined
  const wikiStore = getNovelHostPorts().wikiStore
  return typeof wikiStore?.getState === "function" ? wikiStore.getState() : undefined
}

export function getChatStorePort(): NovelChatStorePort {
  return requirePort("chatStore")
}

export function getReviewStorePort(): NovelReviewStorePort {
  return requirePort("reviewStore")
}

export function getActivityStorePort(): NovelActivityStorePort {
  return requirePort("activityStore")
}

export function getFileSyncStorePort(): NovelFileSyncStorePort {
  return requirePort("fileSyncStore")
}
