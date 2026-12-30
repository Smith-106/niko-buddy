import type { VerifiedRebuildReceipt } from "@/lib/novel/chapter"
import type { MeasurementFingerprint } from "@/lib/novel/pipeline"
import type { NovelReviewResult, DimensionReviewResult, SixReviewDimensionKey } from "@/lib/novel/review"
import i18n from "@/i18n"

export interface LintResult {
  type: "orphan" | "broken-link" | "no-outlinks" | "semantic"
  severity: "warning" | "info"
  page: string
  detail: string
  affectedPages?: string[]
}
import { requestConfirm } from "@/lib/confirm-dialog"
import type {
  ChatDockPosition,
  SettingsCategoryId,
  CustomApiMode,
  AzureModelFamily,
  ReasoningMode,
  ReasoningConfig,
  PromptCacheTtl,
  LlmConfig,
  SearchProvider,
  SerpApiEngine,
  SearXngCategory,
  SearchProviderOverride,
  SearchProviderConfigs,
  SearchApiConfig,
  EmbeddingConfig,
  SearchRecipeId,
  RerankConfig,
  ProxyConfig,
  ScheduledImportConfig,
  SourceWatchConfig,
  TaskPromptKey,
  NovelConfig,
  RevisionFeedbackWindowConfig,
  MultimodalConfig,
  OutputLanguage,
  SavedModel,
  ProviderOverride,
  ProviderConfigs,
  FinalChapterSavePhase,
  PendingEditorHighlight,
} from "@/types/app-config"

export type {
  ChatDockPosition,
  SettingsCategoryId,
  CustomApiMode,
  AzureModelFamily,
  ReasoningMode,
  ReasoningConfig,
  PromptCacheTtl,
  LlmConfig,
  SearchProvider,
  SerpApiEngine,
  SearXngCategory,
  SearchProviderOverride,
  SearchProviderConfigs,
  SearchApiConfig,
  EmbeddingConfig,
  SearchRecipeId,
  RerankConfig,
  ProxyConfig,
  ScheduledImportConfig,
  SourceWatchConfig,
  TaskPromptKey,
  NovelConfig,
  RevisionFeedbackWindowConfig,
  MultimodalConfig,
  OutputLanguage,
  SavedModel,
  ProviderOverride,
  ProviderConfigs,
  FinalChapterSavePhase,
  PendingEditorHighlight,
}
export {
  SEARCH_RECIPE_IDS,
  isSearchRecipeId,
  DEFAULT_RERANK_CONFIG,
  TASK_PROMPT_KEYS,
  DEFAULT_NOVEL_CONFIG,
} from "@/lib/novel-config-defaults"
export const CHAT_DOCK_POSITION_KEY = "niko-buddy-chat-dock-position"
export const OFFLINE_MODE_KEY = "niko-buddy-offline-mode"
export const UI_FONT_SIZE_SCALE_KEY = "niko-buddy-ui-font-size-scale"
/** 写作专注模式开关（开 = "1"，默认关闭）。 */
export const FOCUS_MODE_KEY = "niko-buddy-focus-mode"

const GRAPH_LABEL_MODE_KEY = "lk-graph-label-display-mode"
const GRAPH_EDGE_COLOR_KEY = "lk-graph-edge-color"
// v2：边宽基准整体下调（大图 0.36~2.16px → 0.12~0.75px），旧键里的数值是
// 按旧基准调出来的，沿用会让存量用户永远停在旧观感上。换键后统一落到新默认，
// 需要更粗的用户在「线条设置」里重调即可。
const GRAPH_EDGE_STRENGTH_KEY = "lk-graph-edge-strength-v2"
const GRAPH_EDGE_STYLE_KEY = "lk-graph-edge-style"
const GRAPH_EDGE_LABELS_ALWAYS_KEY = "lk-graph-edge-labels-always"

// ── Moved pure types & constants live in @/types/app-config and @/lib/novel-config-defaults ──

// ── localStorage reader helpers ────────────────────────────────────────────────

/** Reads the persisted chat dock position, falling back to "bottom". */
export const readStoredChatDockPosition = (): ChatDockPosition => {
  if (typeof localStorage === "undefined") return "bottom"
  const saved = localStorage.getItem(CHAT_DOCK_POSITION_KEY)
  return saved === "right" || saved === "bottom" ? saved : "bottom"
}

/** Reads the persisted UI font scale, clamping to [0.85, 1.3]. */
export const readStoredUiFontSizeScale = (): number => {
  if (typeof localStorage === "undefined") return 1
  const saved = Number(localStorage.getItem(UI_FONT_SIZE_SCALE_KEY) ?? "1")
  return Number.isFinite(saved) ? Math.max(0.85, Math.min(1.3, Number(saved.toFixed(2)))) : 1
}

/** Reads the persisted focus mode, defaulting to false (off). */
export const readStoredFocusMode = (): boolean => {
  if (typeof localStorage === "undefined") return false
  return localStorage.getItem(FOCUS_MODE_KEY) === "1"
}

/** Reads the persisted graph label display mode, defaulting to "all". */
export const readStoredGraphLabelDisplayMode = (): string => {
  if (typeof localStorage === "undefined") return "all"
  const saved = localStorage.getItem(GRAPH_LABEL_MODE_KEY)
  return saved === "auto" || saved === "focused" || saved === "all" ? saved : "all"
}

/** Reads the persisted graph edge colour hex, validating format. */
export const readStoredGraphEdgeColorHex = (): string => {
  if (typeof localStorage === "undefined") return "#7f8ea3"
  const saved = localStorage.getItem(GRAPH_EDGE_COLOR_KEY)
  return saved && /^#[0-9a-fA-F]{6}$/.test(saved) ? saved : "#7f8ea3"
}

/** Reads the persisted graph edge strength percent, clamping to [40, 200]. */
export const readStoredGraphEdgeStrengthPercent = (): number => {
  if (typeof localStorage === "undefined") return 100
  const saved = Number(localStorage.getItem(GRAPH_EDGE_STRENGTH_KEY) ?? "100")
  return Number.isFinite(saved) ? Math.max(40, Math.min(200, saved)) : 100
}

/** Reads the persisted graph edge style, defaulting to "curve". */
export const readStoredGraphEdgeStyle = (): string => {
  if (typeof localStorage === "undefined") return "curve"
  const saved = localStorage.getItem(GRAPH_EDGE_STYLE_KEY)
  return saved === "curve" || saved === "arrow" || saved === "line" ? saved : "curve"
}

/** Reads whether graph edge labels should always be shown. */
export const readStoredGraphEdgeLabelsAlways = (): boolean => {
  if (typeof localStorage === "undefined") return false
  return localStorage.getItem(GRAPH_EDGE_LABELS_ALWAYS_KEY) === "true"
}

// ── Async task state types ───────────────────────────────────────────────────────

interface BaseTaskState {
  projectPath: string
  filePath?: string
}

interface AsyncTaskState extends BaseTaskState {
  runId: string
  running: boolean
  error?: string
}



export interface FinalChapterSaveState extends BaseTaskState {
  filePath: string
  saving: boolean
  phase: FinalChapterSavePhase | null
  params?: Record<string, string | number>
  reingestReceipt?: VerifiedRebuildReceipt
}

export interface LintRunState extends AsyncTaskState {
  hasRun: boolean
  results: LintResult[]
}

export interface ReviewRunState extends AsyncTaskState {
  results: NovelReviewResult[]
  thinking?: string
  dimensionResults?: Partial<Record<SixReviewDimensionKey, DimensionReviewResult>>
  dimensionThinking?: Partial<Record<SixReviewDimensionKey, string>>
  activeDimension?: SixReviewDimensionKey
  dimensionProgress?: string
  /** M0: pack+text fingerprint for Track B score interpretation (not product gate). */
  measurementFingerprint?: MeasurementFingerprint | null
  /** 53 号报告 P1-3 additive: critic 防伪完成门状态 (suspect/incomplete 不宣称完成态)。 */
  gateStatus?: "completed" | "incomplete" | "suspect"
}

// PendingEditorHighlight moved to @/types/app-config

export type LintRunFinishState = Omit<Partial<LintRunState>, "runId" | "projectPath" | "filePath">
export type ReviewRunFinishState = Omit<Partial<ReviewRunState>, "runId" | "projectPath" | "filePath">

// ── WikiState interface ──────────────────────────────────────────────────────────

export function confirmDiscardSkillLibraryDraft(): Promise<boolean> {
  return requestConfirm(i18n.t("stores.wikiConfig.unsavedSkillConfirm"))
}

export function confirmDiscardSettingsDraft(): Promise<boolean> {
  return requestConfirm(i18n.t("stores.wikiConfig.unsavedSettingsConfirm"))
}
