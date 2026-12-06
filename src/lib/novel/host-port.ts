import type { McpConfig } from "@/lib/mcp/config"
import type {
  AppActiveView,
  EmbeddingConfig,
  LlmConfig,
  NovelConfig,
  OutputLanguage,
  ProviderConfigs,
  RerankConfig,
  RevisionFeedbackWindowConfig,
  SearchApiConfig,
} from "@/types/app-config"
import type { BookAnalysisTask } from "./book-analysis/types"
import type { DimensionReviewResult, SixReviewDimensionKey } from "./dimension-review-adapter"
import type { MeasurementFingerprint } from "./measurement-fingerprint"
import type { NovelReviewResult } from "./review-adapter"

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
  aiChatModel: string
  defaultLlmModel: string
  offlineMode: boolean
  novelMode: boolean
  outputLanguage: OutputLanguage
  llmConfig: LlmConfig
  embeddingConfig: EmbeddingConfig
  rerankConfig: RerankConfig
  searchApiConfig: SearchApiConfig
  novelConfig: NovelConfig
  revisionFeedbackWindowConfig: RevisionFeedbackWindowConfig
  providerConfigs: ProviderConfigs
  mcpConfig: McpConfig | null
  reviewRun: NovelReviewRunState | null
  reviewRunAbortController: AbortController | null
  thrilSoftGateAcknowledgedByChapter: Record<string, boolean>
  setActiveView: (view: AppActiveView) => void
  setSelectedFile: (path: string | null) => void
  setFileContent: (content: string) => void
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

export interface NovelHostPorts {
  wikiStore: NovelWikiStorePort
  bookAnalysisStore: NovelBookAnalysisStorePort
  outlineChatStore: NovelOutlineChatStorePort
  outlineGenerationStore: NovelOutlineGenerationStorePort
  importProgressStore: NovelImportProgressStorePort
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
