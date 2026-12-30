// SPDX-License-Identifier: GPL-3.0-only
// Central application store — project state, LLM config, UI preferences and task lifecycle.

import { create } from "zustand"
import type { McpConfig } from "@/lib/mcp/config"
import type { WikiProject, FileNode } from "@/types/wiki"
import { DEFAULT_SOURCE_WATCH_CONFIG } from "@/lib/source-watch-config"
import { DEFAULT_MAX_CONTEXT_TOKENS } from "@/lib/llm-context-limits"
import { normalizePath } from "@/lib/path-utils"
import { markProjectSessionActive, registerProjectResetCallback } from "@/lib/project-reset-registry"
import type { TrashItem } from "@/lib/trash"
import { CHAT_DOCK_POSITION_KEY, FOCUS_MODE_KEY, OFFLINE_MODE_KEY, UI_FONT_SIZE_SCALE_KEY } from "./wiki-store-config"
import { DEFAULT_AI_WORKFLOW_MODE, type AiWorkflowMode } from "@/lib/agent/workflow-mode"
import { hasUsableLlm } from "@/lib/has-usable-llm"
import { recordOnboardingMilestone } from "@/lib/onboarding-funnel"
import { syncAirGapModeToRust } from "@/lib/privacy-consent"
import {
  DEFAULT_MULTIMODAL_CONCURRENCY,
  DEFAULT_OLLAMA_URL,
  foldLegacyNovelConfigPatch,
} from "@/lib/novel-config-defaults"

import type { AppActiveView } from "@/types/app-config"
import { resolveCanonicalView, type SkillLibrarySubTab } from "@/lib/canonical-view"
import type {
  ChatDockPosition, SettingsCategoryId,
  RerankConfig, NovelConfig,
  RevisionFeedbackWindowConfig, ProviderConfigs,
  FinalChapterSaveState, LintRunState, ReviewRunState, PendingEditorHighlight,
  LlmConfig, SearchApiConfig, EmbeddingConfig, MultimodalConfig, OutputLanguage, ProxyConfig,
  ScheduledImportConfig, SourceWatchConfig, LintRunFinishState, ReviewRunFinishState,
} from "./wiki-store-config"
import {
  DEFAULT_RERANK_CONFIG, DEFAULT_NOVEL_CONFIG,
  readStoredChatDockPosition, readStoredUiFontSizeScale, readStoredFocusMode, readStoredGraphLabelDisplayMode,
  readStoredGraphEdgeColorHex, readStoredGraphEdgeStrengthPercent, readStoredGraphEdgeStyle,
  readStoredGraphEdgeLabelsAlways, confirmDiscardSkillLibraryDraft, confirmDiscardSettingsDraft,
} from "./wiki-store-config"
export type { AppActiveView, SkillLibrarySubTab }
export type BackupExportTab = "backup" | "manuscript"
export type {
  ChatDockPosition, SettingsCategoryId, CustomApiMode, AzureModelFamily, ReasoningMode, ReasoningConfig, PromptCacheTtl,
  SearchProvider, SerpApiEngine, SearXngCategory, SearchProviderOverride, SearchProviderConfigs, RerankConfig, SearchRecipeId,
  TaskPromptKey, NovelConfig, RevisionFeedbackWindowConfig, SavedModel, ProviderOverride, ProviderConfigs,
  FinalChapterSavePhase, FinalChapterSaveState, LintRunState, ReviewRunState, PendingEditorHighlight,
  LlmConfig, SearchApiConfig, EmbeddingConfig, MultimodalConfig, OutputLanguage, ProxyConfig,
  ScheduledImportConfig, SourceWatchConfig,
} from "./wiki-store-config"
export {
  DEFAULT_RERANK_CONFIG, TASK_PROMPT_KEYS, DEFAULT_NOVEL_CONFIG, confirmDiscardSkillLibraryDraft,
  confirmDiscardSettingsDraft, SEARCH_RECIPE_IDS, isSearchRecipeId,
} from "./wiki-store-config"


export interface WikiState {
  project: WikiProject | null
  fileTree: FileNode[]
  /** 记录最近一次成功写入 fileTree 时的规范化项目根路径，避免 AppLayout 挂载重复 listDirectory。 */
  fileTreeProjectPath: string | null
  selectedFile: string | null
  selectedTrashItem: TrashItem | null
  fileContent: string
  /** 与 `fileContent` 成对记录的规范化归属路径，防止切章瞬态把旧章正文误归属到新章。 */
  fileContentPath: string | null
  pendingEditorHighlight: PendingEditorHighlight | null
  /**
   * One-shot scroll target for the markdown preview image jump.
   * Consumed on next render and cleared back to null.
   */
  pendingScrollImageSrc: string | null
  selectedMemoryCenterEntry: string | null
  chatExpanded: boolean
  chatDockPosition: ChatDockPosition
  searchPanelOpen: boolean
  /** 写作专注模式（additive）：开时隐藏图标侧边栏与侧边面板，编辑区全宽。默认 false。 */
  focusMode: boolean
  activeView: AppActiveView
  backupExportTab: BackupExportTab
  activeSettingsCategory: SettingsCategoryId | null
  skillLibraryTab: SkillLibrarySubTab
  selectedSoulId: string | null
  selectedSoulTab: "project" | "character" | "workstation"
  selectedSoulSection: "builtIn" | "custom"
  returnContext: { view: AppActiveView; filePath: string | null; label?: string } | null
  worldLibraryTarget: { sectionId?: string; layerKey?: string } | null
  selectedReviewDimension: string | null
  pendingBookOptimizationPreset: "legacy_polish" | "serial_threshold_repair" | null
  mcpConfig: McpConfig | null
  selectedReviewFilePath: string
  /** Per-chapter thril soft-gate explicit acknowledge ("0" if unknown). Not a FIX-1 bypass. */
  thrilSoftGateAcknowledgedByChapter: Record<string, boolean>
  selectedDismantlingProjectId: string | null
  graphMode: string
  graphDisplayMode: string
  graphColorMode: string
  graphLabelDisplayMode: string
  graphShowFilters: boolean
  graphShowEdgeControls: boolean
  graphEdgeStyle: string
  graphEdgeColorHex: string
  graphEdgeStrengthPercent: number
  graphEdgeLabelsAlwaysVisible: boolean
  graphStats: { nodeCount: number; edgeCount: number; hiddenCount: number; filteredNodeCount: number; filteredEdgeCount: number }
  refreshGraph: (() => void) | null
  llmConfig: LlmConfig
  aiChatModel: string
  /** Default model for background tasks (format: "providerId/modelId"). */
  defaultLlmModel: string
  providerConfigs: ProviderConfigs
  activePresetId: string | null
  searchApiConfig: SearchApiConfig
  embeddingConfig: EmbeddingConfig
  rerankConfig: RerankConfig
  multimodalConfig: MultimodalConfig
  outputLanguage: OutputLanguage
  /** D1=A：工作流强度（应用级偏好，全局单键落盘，不随项目覆盖） */
  aiWorkflowMode: AiWorkflowMode
  proxyConfig: ProxyConfig
  scheduledImportConfig: ScheduledImportConfig
  sourceWatchConfig: SourceWatchConfig
  novelMode: boolean
  chatEditModeEnabled: boolean
  novelConfig: NovelConfig
  /** Community summary error message for UI toast display. */
  communitySummaryError: string | null
  searchHistory: string[]
  searchTrigger: { query: string; ts: number } | null
  revisionFeedbackWindowConfig: RevisionFeedbackWindowConfig
  finalChapterSave: FinalChapterSaveState | null
  lintRun: LintRunState | null
  reviewRun: ReviewRunState | null
  /** G4 (39 号修复): 当前六维审查的 AbortController, 供 cancelReviewRun 级联 abort。 */
  reviewRunAbortController: AbortController | null
  theme: "light" | "dark" | "deep-blue" | "eye-care" | "paper-ink" | "system"
  uiFontSizeScale: number
  dataVersion: number
  /** 空态「新建章节」跨面板触发：preview 空态按钮 +1，sidebar 订阅后调已有 handleCreateNextChapter。 */
  chapterCreateNonce: number

  setProject: (project: WikiProject | null) => void
  setFileTree: (tree: FileNode[]) => void
  setSelectedFile: (path: string | null) => void
  setSelectedTrashItem: (item: TrashItem | null) => void
  setFileContent: (content: string, path?: string | null) => void
  setPendingEditorHighlight: (highlight: PendingEditorHighlight | null) => void
  setPendingScrollImageSrc: (src: string | null) => void
  setSelectedMemoryCenterEntry: (entry: string | null) => void
  setChatExpanded: (expanded: boolean) => void
  setChatDockPosition: (position: ChatDockPosition) => void
  setSearchPanelOpen: (open: boolean) => void
  setFocusMode: (enabled: boolean) => void
  setActiveView: (view: WikiState["activeView"]) => void
  setBackupExportTab: (tab: BackupExportTab) => void
  setActiveSettingsCategory: (category: SettingsCategoryId | null) => void
  setSkillLibraryTab: (tab: SkillLibrarySubTab) => void
  setSelectedSoulId: (id: string | null) => void
  setSelectedSoulTab: (tab: "project" | "character" | "workstation") => void
  setSelectedSoulSection: (section: "builtIn" | "custom") => void
  setReturnContext: (ctx: { view: AppActiveView; filePath: string | null; label?: string } | null) => void
  setWorldLibraryTarget: (target: { sectionId?: string; layerKey?: string } | null) => void
  navigateWithReturn: (
    targetView: AppActiveView,
    options?: {
      label?: string
      worldLibraryTarget?: { sectionId?: string; layerKey?: string } | null
      soulTab?: "project" | "character" | "workstation"
    },
  ) => void
  returnToOrigin: () => void
  selectedSkillLibrarySkillId: string | null
  skillLibraryDraftDirty: boolean
  selectedWritingSkillLibrarySkillId: string | null
  writingSkillLibraryDraftDirty: boolean
  settingsDraftDirty: boolean
  setSelectedSkillLibrarySkillId: (id: string | null) => void
  setSkillLibraryDraftDirty: (dirty: boolean) => void
  setSelectedWritingSkillLibrarySkillId: (id: string | null) => void
  setWritingSkillLibraryDraftDirty: (dirty: boolean) => void
  setSettingsDraftDirty: (dirty: boolean) => void
  bindingVersion: number
  bumpBindingVersion: () => void
  setMcpConfig: (mcpConfig: McpConfig) => void
  setSelectedReviewDimension: (dimension: string | null) => void
  openBookOptimization: (preset?: "legacy_polish" | "serial_threshold_repair") => void
  consumePendingBookOptimizationPreset: () => void
  setSelectedReviewFilePath: (path: string) => void
  setThrillSoftGateAcknowledged: (chapter: number | null | undefined, acknowledged: boolean) => void
  clearThrillSoftGateAcknowledged: (chapter?: number | null) => void
  setSelectedDismantlingProjectId: (id: string | null) => void
  setGraphMode: (mode: string) => void
  setGraphDisplayMode: (mode: string) => void
  setGraphColorMode: (mode: string) => void
  setGraphLabelDisplayMode: (mode: string) => void
  setGraphShowFilters: (v: boolean) => void
  setGraphShowEdgeControls: (v: boolean) => void
  setGraphEdgeStyle: (style: string) => void
  setGraphEdgeColorHex: (hex: string) => void
  setGraphEdgeStrengthPercent: (pct: number) => void
  setGraphEdgeLabelsAlwaysVisible: (v: boolean) => void
  setGraphStats: (stats: WikiState["graphStats"]) => void
  setRefreshGraph: (refreshGraph: (() => void) | null) => void
  setLlmConfig: (config: LlmConfig) => void
  setAiChatModel: (model: string) => void
  setDefaultLlmModel: (model: string) => void
  setProviderConfigs: (configs: ProviderConfigs) => void
  setActivePresetId: (id: string | null) => void
  setSearchApiConfig: (config: SearchApiConfig) => void
  setEmbeddingConfig: (config: EmbeddingConfig) => void
  setRerankConfig: (config: Partial<RerankConfig>) => void
  setMultimodalConfig: (config: MultimodalConfig) => void
  setOutputLanguage: (lang: OutputLanguage) => void
  setAiWorkflowMode: (mode: AiWorkflowMode) => void
  setProxyConfig: (config: ProxyConfig) => void
  setScheduledImportConfig: (config: ScheduledImportConfig) => void
  setSourceWatchConfig: (sourceWatchConfig: SourceWatchConfig) => void
  setNovelMode: (novelMode: boolean) => void
  setChatEditModeEnabled: (enabled: boolean) => void
  setNovelConfig: (config: Partial<NovelConfig>) => void
  setCommunitySummaryError: (error: string | null) => void
  setSearchHistory: (history: string[]) => void
  setSearchTrigger: (trigger: { query: string; ts: number } | null) => void
  setRevisionFeedbackWindowConfig: (revisionFeedbackWindowConfig: RevisionFeedbackWindowConfig) => void
  setFinalChapterSave: (finalChapterSave: FinalChapterSaveState | null) => void
  clearFinalChapterSaveForPath: (path: string) => void
  setLintRun: (lintRun: LintRunState | null) => void
  finishLintRun: (runId: string, lintRun: LintRunFinishState) => void
  setReviewRun: (reviewRun: ReviewRunState | null) => void
  finishReviewRun: (runId: string, reviewRun: ReviewRunFinishState) => void
  /** G4 (39 号修复): 取消当前六维审查 (abort 级联到 streamChat)。 */
  cancelReviewRun: () => void
  clearTransientTaskState: () => void
  setTheme: (theme: "light" | "dark" | "deep-blue" | "eye-care" | "paper-ink" | "system") => void
  setUiFontSizeScale: (scale: number) => void
  /** G10 (39 号修复): 统一离线模式 — 短路 embedding/rerank 等可选网络依赖。 */
  offlineMode: boolean
  setOfflineMode: (enabled: boolean) => void
  bumpDataVersion: () => void
  requestChapterCreate: () => void
}

// ── Store initialisation ─────────────────────────────────────────────────────────

/**
 * Central Zustand store for the entire application. Holds project state,
 * LLM/embedding/search configuration, UI preferences, and transient
 * async task state (lint runs, review runs, final chapter saves).
 *
 * UI preferences (chat dock position, font scale, graph settings) are
 * round-tripped through `localStorage` so they survive app restarts.
 */
let activeViewConfirmSeq = 0
let skillSelectionConfirmSeq = 0
let writingSkillSelectionConfirmSeq = 0

type WikiStoreSet = (
  partial: Partial<WikiState> | ((state: WikiState) => Partial<WikiState>),
) => void

interface ViewTransitionOptions {
  readonly nextReturnContext?: WikiState["returnContext"]
  readonly extraPatch?: Partial<WikiState>
  readonly onCancel?: () => void
  readonly allowSameViewPatch?: boolean
}

function buildViewTransitionPatch(
  state: WikiState,
  targetView: WikiState["activeView"],
  options?: ViewTransitionOptions,
): Partial<WikiState> {
  const hasExplicitPreset = Boolean(
    options?.extraPatch && "pendingBookOptimizationPreset" in options.extraPatch,
  )
  return {
    activeView: targetView,
    skillLibraryDraftDirty: targetView === "settings" ? state.skillLibraryDraftDirty : false,
    writingSkillLibraryDraftDirty:
      targetView === "settings" ? state.writingSkillLibraryDraftDirty : false,
    settingsDraftDirty: targetView === "settings" ? state.settingsDraftDirty : false,
    returnContext: options?.nextReturnContext ?? null,
    ...(targetView !== "reviewCenter" && !hasExplicitPreset
      ? { pendingBookOptimizationPreset: null }
      : {}),
    ...(options?.extraPatch ?? {}),
  }
}

function transitionActiveView(
  get: () => WikiState,
  set: WikiStoreSet,
  rawTargetView: WikiState["activeView"] | string,
  options?: ViewTransitionOptions,
): void {
  const current = get()
  const resolved = resolveCanonicalView(String(rawTargetView))
  const targetView: AppActiveView = resolved?.view ?? "wiki"
  const mergedExtraPatch: Partial<WikiState> = {
    ...(resolved?.settingsCategory ? { activeSettingsCategory: resolved.settingsCategory } : {}),
    ...(resolved?.skillLibraryTab ? { skillLibraryTab: resolved.skillLibraryTab } : {}),
    ...(options?.extraPatch ?? {}),
  }
  const hasRedirectSideEffects = Boolean(resolved?.settingsCategory || resolved?.skillLibraryTab)
  const resolvedOptions: ViewTransitionOptions = {
    ...options,
    extraPatch: Object.keys(mergedExtraPatch).length > 0 ? mergedExtraPatch : options?.extraPatch,
    allowSameViewPatch: options?.allowSameViewPatch || hasRedirectSideEffects,
  }
  const leavingDirtySkill =
    current.activeView === "settings"
    && targetView !== "settings"
    && (current.skillLibraryDraftDirty || current.writingSkillLibraryDraftDirty)
  const leavingDirtySettings =
    current.activeView === "settings"
    && targetView !== "settings"
    && current.settingsDraftDirty
  const needsConfirm = leavingDirtySkill || leavingDirtySettings
  const seq = ++activeViewConfirmSeq
  if (!needsConfirm) {
    set((state) => buildViewTransitionPatch(state, targetView, resolvedOptions))
    return
  }
  const confirmPromise = leavingDirtySettings
    ? confirmDiscardSettingsDraft()
    : confirmDiscardSkillLibraryDraft()
  void confirmPromise.then((confirmed) => {
    if (seq !== activeViewConfirmSeq) return
    if (!confirmed) {
      options?.onCancel?.()
      return
    }
    set((state) => {
      if (!resolvedOptions.allowSameViewPatch && state.activeView === targetView) return {}
      return buildViewTransitionPatch(state, targetView, resolvedOptions)
    })
  })
}

function buildProjectTransientResetPatch(): Partial<WikiState> {
  return {
    fileTreeProjectPath: null,
    fileContent: "",
    fileContentPath: null,
    pendingEditorHighlight: null,
    pendingScrollImageSrc: null,
    selectedTrashItem: null,
    selectedMemoryCenterEntry: null,
    selectedSoulId: null,
    finalChapterSave: null,
    lintRun: null,
    reviewRun: null,
    reviewRunAbortController: null,
    returnContext: null,
    worldLibraryTarget: null,
    backupExportTab: "backup",
    pendingBookOptimizationPreset: null,
    selectedReviewDimension: null,
    selectedReviewFilePath: "",
    thrilSoftGateAcknowledgedByChapter: {},
    selectedDismantlingProjectId: null,
    searchTrigger: null,
    communitySummaryError: null,
  }
}

function buildSetProjectPatch(state: WikiState, project: WikiProject | null): Partial<WikiState> {
  const prevPath = state.project?.path ? normalizePath(state.project.path) : null
  const nextPath = project?.path ? normalizePath(project.path) : null
  if (prevPath === nextPath) return { project }
  state.reviewRunAbortController?.abort()
  return {
    project,
    // 切项目/关项目时立即重置项目级权限与总管配置，杜绝高危 opt-in 权限跨项目泄漏
    novelConfig:
      prevPath !== null
        ? foldLegacyNovelConfigPatch(DEFAULT_NOVEL_CONFIG, {})
        : {
            ...state.novelConfig,
            enableProjectLifecycleTools: false,
            enableAntigravitySubagentTool: false,
            enableUserMcpTools: false,
            mainControlAutonomyMode: "standard",
          },
    ...buildProjectTransientResetPatch(),
  }
}

const initialOfflineMode =
  typeof localStorage !== "undefined" && localStorage.getItem(OFFLINE_MODE_KEY) === "1"

export const useWikiStore = create<WikiState>((set, get) => ({
  // ── Project & file state ───────────────────────────────────────────────────────
  project: null,
  fileTree: [],
  fileTreeProjectPath: null,
  selectedFile: null,
  selectedTrashItem: null,
  fileContent: "",
  fileContentPath: null,
  pendingEditorHighlight: null,
  pendingScrollImageSrc: null,
  selectedMemoryCenterEntry: null,
  chatExpanded: false,
  chatDockPosition: readStoredChatDockPosition(),
  searchPanelOpen: false,
  focusMode: readStoredFocusMode(),
  activeView: "wiki",
  backupExportTab: "backup",
  bindingVersion: 0,
  selectedSkillLibrarySkillId: null,
  skillLibraryDraftDirty: false,
  selectedWritingSkillLibrarySkillId: null,
  writingSkillLibraryDraftDirty: false,
  settingsDraftDirty: false,
  activeSettingsCategory: null,
  skillLibraryTab: "de-ai",
  selectedSoulId: null,
  selectedSoulTab: "project",
  selectedSoulSection: "builtIn",
  returnContext: null,
  worldLibraryTarget: null,
  selectedReviewDimension: null,
  pendingBookOptimizationPreset: null,
  selectedReviewFilePath: "",
  thrilSoftGateAcknowledgedByChapter: {},
  selectedDismantlingProjectId: null,

  // ── Graph view state ───────────────────────────────────────────────────────────
  graphMode: "overview",
  graphDisplayMode: "graph",
  graphColorMode: "type",
  graphLabelDisplayMode: readStoredGraphLabelDisplayMode(),
  graphShowFilters: false,
  graphShowEdgeControls: false,
  graphEdgeStyle: readStoredGraphEdgeStyle(),
  graphEdgeColorHex: readStoredGraphEdgeColorHex(),
  graphEdgeStrengthPercent: readStoredGraphEdgeStrengthPercent(),
  graphEdgeLabelsAlwaysVisible: readStoredGraphEdgeLabelsAlways(),
  graphStats: { nodeCount: 0, edgeCount: 0, hiddenCount: 0, filteredNodeCount: 0, filteredEdgeCount: 0 },
  refreshGraph: null,

  // ── LLM / provider state ───────────────────────────────────────────────────────
  llmConfig: {
    provider: "openai",
    apiKey: "",
    maxContextSize: DEFAULT_MAX_CONTEXT_TOKENS,
    model: "",
    ollamaUrl: DEFAULT_OLLAMA_URL,
    customEndpoint: "",
    azureApiVersion: "2024-10-21",
    azureModelFamily: "auto",
    reasoning: { mode: "auto" },
    localCliIsolation: false,
  },
  aiChatModel: "",
  defaultLlmModel: "",
  providerConfigs: {},
  activePresetId: null,
  dataVersion: 0,
  chapterCreateNonce: 0,

  // ── Search / embedding / rerank ────────────────────────────────────────────────
  searchApiConfig: {
    provider: "none",
    apiKey: "",
    serpApiEngine: "google",
    searXngUrl: "",
    searXngCategories: ["general"],
    providerConfigs: {},
  },
  embeddingConfig: {
    enabled: false,
    endpoint: "",
    apiKey: "",
    model: "",
  },
  rerankConfig: { ...DEFAULT_RERANK_CONFIG },
  mcpConfig: null,
  multimodalConfig: {
    enabled: false,
    useMainLlm: true,
    provider: "custom",
    apiKey: "",
    model: "",
    ollamaUrl: DEFAULT_OLLAMA_URL,
    customEndpoint: "",
    azureApiVersion: "2024-10-21",
    azureModelFamily: "auto",
    apiMode: "chat_completions",
    concurrency: DEFAULT_MULTIMODAL_CONCURRENCY,
  },
  outputLanguage: "Chinese",
  aiWorkflowMode: DEFAULT_AI_WORKFLOW_MODE,

  // ── Proxy / import / source-watch ──────────────────────────────────────────────
  proxyConfig: { enabled: false, url: "", bypassLocal: true },
  scheduledImportConfig: { enabled: false, path: "", interval: 60, lastScan: null },
  sourceWatchConfig: DEFAULT_SOURCE_WATCH_CONFIG,

  // ── Novel / UI state ───────────────────────────────────────────────────────────
  novelMode: true,
  chatEditModeEnabled: false,
  novelConfig: foldLegacyNovelConfigPatch(DEFAULT_NOVEL_CONFIG, {}),
  communitySummaryError: null,
  searchHistory: [],
  searchTrigger: null,
  revisionFeedbackWindowConfig: {
    currentChapterIncludeShouldImprove: true,
    previousChapterCarryEnabled: true,
    lookbackChapterCount: 2,
    lookbackIncludeMustFixOnly: true,
  },
  finalChapterSave: null,
  lintRun: null,
  reviewRun: null,
  reviewRunAbortController: null,
  theme: "system",
  uiFontSizeScale: readStoredUiFontSizeScale(),

  // ── Simple setters ─────────────────────────────────────────────────────────────
  setProject: (project) => {
    if (project !== null) markProjectSessionActive()
    set((state) => buildSetProjectPatch(state, project))
  },
  setFileTree: (fileTree) =>
    set((state) => ({
      fileTree,
      fileTreeProjectPath: state.project?.path ? normalizePath(state.project.path) : null,
    })),
  setSelectedFile: (selectedFile) => set({ selectedFile, selectedTrashItem: null }),
  setSelectedTrashItem: (selectedTrashItem) => set({ selectedTrashItem, selectedFile: null }),
  setFileContent: (fileContent, path) =>
    set((state) => ({
      fileContent,
      fileContentPath:
        path === undefined
          ? state.fileContentPath
          : path
            ? normalizePath(path)
            : null,
    })),
  setPendingEditorHighlight: (pendingEditorHighlight) => set({ pendingEditorHighlight }),
  setPendingScrollImageSrc: (pendingScrollImageSrc) => set({ pendingScrollImageSrc }),
  setSelectedMemoryCenterEntry: (selectedMemoryCenterEntry) => set({ selectedMemoryCenterEntry }),
  setChatExpanded: (chatExpanded) => set({ chatExpanded }),
  setChatDockPosition: (chatDockPosition) => {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(CHAT_DOCK_POSITION_KEY, chatDockPosition)
    }
    set({ chatDockPosition })
  },
  setSearchPanelOpen: (searchPanelOpen) => set({ searchPanelOpen }),
  setFocusMode: (focusMode) => {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(FOCUS_MODE_KEY, focusMode ? "1" : "0")
    }
    set({ focusMode })
  },
  setActiveView: (activeView) => {
    transitionActiveView(get, set, activeView)
  },
  setBackupExportTab: (backupExportTab) => set({ backupExportTab }),
  setActiveSettingsCategory: (activeSettingsCategory) => set({ activeSettingsCategory }),
  setSkillLibraryTab: (tab) => {
    const current = get()
    if (current.skillLibraryTab === tab) return
    const leavingDirty =
      (current.skillLibraryTab === "de-ai" && current.skillLibraryDraftDirty) ||
      (current.skillLibraryTab === "writing" && current.writingSkillLibraryDraftDirty)
    if (!leavingDirty) {
      set({ skillLibraryTab: tab })
      return
    }
    const seq = ++activeViewConfirmSeq
    void confirmDiscardSkillLibraryDraft().then((confirmed) => {
      if (!confirmed || seq !== activeViewConfirmSeq) return
      set({
        skillLibraryTab: tab,
        skillLibraryDraftDirty: tab === "de-ai" ? get().skillLibraryDraftDirty : false,
        writingSkillLibraryDraftDirty: tab === "writing" ? get().writingSkillLibraryDraftDirty : false,
      })
    })
  },
  setSelectedSoulId: (selectedSoulId) => set({ selectedSoulId }),
  setSelectedSoulTab: (selectedSoulTab) => set({ selectedSoulTab }),
  setSelectedSoulSection: (selectedSoulSection) => set({ selectedSoulSection }),
  setReturnContext: (returnContext) => set({ returnContext }),
  setWorldLibraryTarget: (worldLibraryTarget) => set({ worldLibraryTarget }),
  navigateWithReturn: (targetView, options) => {
    const current = get()
    const nextReturnContext: WikiState["returnContext"] = {
      view: current.activeView,
      filePath: current.selectedFile,
      label: options?.label,
    }
    const extraPatch: Partial<WikiState> = {
      ...(options?.worldLibraryTarget !== undefined ? { worldLibraryTarget: options.worldLibraryTarget } : {}),
      ...(options?.soulTab ? { selectedSoulTab: options.soulTab } : {}),
    }
    transitionActiveView(get, set, targetView, {
      nextReturnContext,
      extraPatch,
      allowSameViewPatch: true,
    })
  },
  returnToOrigin: () => {
    const ctx = get().returnContext
    if (!ctx) return
    const extraPatch: Partial<WikiState> | undefined = ctx.filePath
      ? { selectedFile: ctx.filePath, selectedTrashItem: null }
      : undefined
    transitionActiveView(get, set, ctx.view, {
      nextReturnContext: null,
      extraPatch,
      allowSameViewPatch: true,
    })
  },
  setSelectedSkillLibrarySkillId: (selectedSkillLibrarySkillId) => {
    const current = get()
    if (current.selectedSkillLibrarySkillId === selectedSkillLibrarySkillId) return
    const seq = ++skillSelectionConfirmSeq
    if (!current.skillLibraryDraftDirty) {
      set({
        selectedSkillLibrarySkillId,
        skillLibraryDraftDirty: false,
      })
      return
    }
    void confirmDiscardSkillLibraryDraft().then((confirmed) => {
      if (!confirmed || seq !== skillSelectionConfirmSeq) return
      set((state) => {
        if (state.selectedSkillLibrarySkillId === selectedSkillLibrarySkillId) return {}
        return {
          selectedSkillLibrarySkillId,
          skillLibraryDraftDirty: false,
        }
      })
    })
  },
  setSkillLibraryDraftDirty: (skillLibraryDraftDirty) => set({ skillLibraryDraftDirty }),
  setSelectedWritingSkillLibrarySkillId: (selectedWritingSkillLibrarySkillId) => {
    const current = get()
    if (current.selectedWritingSkillLibrarySkillId === selectedWritingSkillLibrarySkillId) return
    const seq = ++writingSkillSelectionConfirmSeq
    if (!current.writingSkillLibraryDraftDirty) {
      set({
        selectedWritingSkillLibrarySkillId,
        writingSkillLibraryDraftDirty: false,
      })
      return
    }
    void confirmDiscardSkillLibraryDraft().then((confirmed) => {
      if (!confirmed || seq !== writingSkillSelectionConfirmSeq) return
      set((state) => {
        if (state.selectedWritingSkillLibrarySkillId === selectedWritingSkillLibrarySkillId) return {}
        return {
          selectedWritingSkillLibrarySkillId,
          writingSkillLibraryDraftDirty: false,
        }
      })
    })
  },
  setWritingSkillLibraryDraftDirty: (writingSkillLibraryDraftDirty) => set({ writingSkillLibraryDraftDirty }),
  setSettingsDraftDirty: (settingsDraftDirty) => set({ settingsDraftDirty }),
  bumpBindingVersion: () => set((state) => ({ bindingVersion: state.bindingVersion + 1 })),
  setSelectedReviewDimension: (selectedReviewDimension) =>
    set((state) => ({
      selectedReviewDimension,
      pendingBookOptimizationPreset:
        selectedReviewDimension === "book-optimization"
          ? state.pendingBookOptimizationPreset
          : null,
    })),
  openBookOptimization: (preset) => {
    transitionActiveView(get, set, "reviewCenter", {
      nextReturnContext: null,
      extraPatch: {
        selectedReviewDimension: "book-optimization",
        pendingBookOptimizationPreset: preset ?? null,
      },
      onCancel: () => set({ pendingBookOptimizationPreset: null }),
      allowSameViewPatch: true,
    })
  },
  consumePendingBookOptimizationPreset: () => set({ pendingBookOptimizationPreset: null }),
  setMcpConfig: (mcpConfig) => set({ mcpConfig }),
  setSelectedReviewFilePath: (selectedReviewFilePath) => set({ selectedReviewFilePath }),
  setThrillSoftGateAcknowledged: (chapter, acknowledged) => set((prev) => {
    const key = chapter == null || !Number.isFinite(chapter) ? "0" : String(Math.trunc(chapter))
    const next = { ...prev.thrilSoftGateAcknowledgedByChapter }
    if (acknowledged) next[key] = true
    else delete next[key]
    return { thrilSoftGateAcknowledgedByChapter: next }
  }),
  clearThrillSoftGateAcknowledged: (chapter) => set((prev) => {
    if (chapter === undefined) return { thrilSoftGateAcknowledgedByChapter: {} }
    const key = chapter == null || !Number.isFinite(chapter) ? "0" : String(Math.trunc(chapter))
    const next = { ...prev.thrilSoftGateAcknowledgedByChapter }
    delete next[key]
    return { thrilSoftGateAcknowledgedByChapter: next }
  }),
  setSelectedDismantlingProjectId: (selectedDismantlingProjectId) => set({ selectedDismantlingProjectId }),
  setGraphMode: (graphMode) => set({ graphMode }),
  setGraphDisplayMode: (graphDisplayMode) => set({ graphDisplayMode }),
  setGraphColorMode: (graphColorMode) => set({ graphColorMode }),
  setGraphLabelDisplayMode: (graphLabelDisplayMode) => set({ graphLabelDisplayMode }),
  setGraphShowFilters: (graphShowFilters) => set({ graphShowFilters }),
  setGraphShowEdgeControls: (graphShowEdgeControls) => set({ graphShowEdgeControls }),
  setGraphEdgeStyle: (graphEdgeStyle) => set({ graphEdgeStyle }),
  setGraphEdgeColorHex: (graphEdgeColorHex) => set({ graphEdgeColorHex }),
  setGraphEdgeStrengthPercent: (graphEdgeStrengthPercent) => set({ graphEdgeStrengthPercent }),
  setGraphEdgeLabelsAlwaysVisible: (graphEdgeLabelsAlwaysVisible: boolean) => set({ graphEdgeLabelsAlwaysVisible }),
  setGraphStats: (graphStats) => set({ graphStats }),
  setRefreshGraph: (refreshGraph) => set({ refreshGraph }),
  setLlmConfig: (llmConfig) => {
    set({ llmConfig })
    if (hasUsableLlm(llmConfig)) {
      recordOnboardingMilestone("llmConfiguredAt")
    }
  },
  setAiChatModel: (aiChatModel) => set({ aiChatModel }),
  setDefaultLlmModel: (defaultLlmModel) => set({ defaultLlmModel }),
  setProviderConfigs: (providerConfigs) => set({ providerConfigs }),
  setActivePresetId: (activePresetId) => set({ activePresetId }),
  setSearchApiConfig: (searchApiConfig) => set({ searchApiConfig }),
  setEmbeddingConfig: (embeddingConfig) => set({ embeddingConfig }),
  setRerankConfig: (rerankConfig) => set((prev) => ({ rerankConfig: { ...prev.rerankConfig, ...rerankConfig } })),
  setMultimodalConfig: (multimodalConfig) => set({ multimodalConfig }),
  setOutputLanguage: (outputLanguage) => set({ outputLanguage }),
  setProxyConfig: (proxyConfig) => set({ proxyConfig }),
  setScheduledImportConfig: (scheduledImportConfig) => set({ scheduledImportConfig }),
  setSourceWatchConfig: (sourceWatchConfig) => set({ sourceWatchConfig }),
  setNovelMode: (novelMode) => set({ novelMode }),
  setChatEditModeEnabled: (chatEditModeEnabled) => set({ chatEditModeEnabled }),
  setNovelConfig: (config) =>
    set((prev) => ({ novelConfig: foldLegacyNovelConfigPatch(prev.novelConfig, config) })),
  setAiWorkflowMode: (aiWorkflowMode) => set({ aiWorkflowMode }),
  setCommunitySummaryError: (communitySummaryError) => set({ communitySummaryError }),
  setSearchHistory: (searchHistory) => set({ searchHistory }),
  setSearchTrigger: (searchTrigger) => set({ searchTrigger }),
  setRevisionFeedbackWindowConfig: (revisionFeedbackWindowConfig) => set({ revisionFeedbackWindowConfig }),
  setFinalChapterSave: (finalChapterSave) => set({ finalChapterSave }),
  clearFinalChapterSaveForPath: (path) => set((state) => {
    const current = state.finalChapterSave
    if (!current || current.phase === "saving" || current.saving) return {}
    if (normalizePath(current.filePath) !== normalizePath(path)) return {}
    return { finalChapterSave: null }
  }),
  setLintRun: (lintRun) => set({ lintRun }),
  finishLintRun: (runId, lintRun) => set((prev) => {
    if (prev.lintRun?.runId !== runId) return {}
    return { lintRun: { ...prev.lintRun, ...lintRun } }
  }),
  setReviewRun: (reviewRun) => set({ reviewRun }),
  finishReviewRun: (runId, reviewRun) => set((prev) => {
    if (prev.reviewRun?.runId !== runId) return {}
    return { reviewRun: { ...prev.reviewRun, ...reviewRun } }
  }),
  cancelReviewRun: () => set((prev) => {
    if (!prev.reviewRun?.running) return prev
    prev.reviewRunAbortController?.abort()
    return { reviewRun: { ...prev.reviewRun, running: false, error: undefined } }
  }),
  clearTransientTaskState: () =>
    set((prev) => {
      prev.reviewRunAbortController?.abort()
      return {
        finalChapterSave: null,
        lintRun: null,
        reviewRun: null,
        reviewRunAbortController: null,
        pendingBookOptimizationPreset: null,
        selectedReviewDimension: null,
      }
    }),
  setTheme: (theme) => set({ theme }),
  setUiFontSizeScale: (scale) => {
    const clamped = Math.max(0.85, Math.min(1.3, Number(scale.toFixed(2))))
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(UI_FONT_SIZE_SCALE_KEY, String(clamped))
    }
    set({ uiFontSizeScale: clamped })
  },
  offlineMode: initialOfflineMode,
  setOfflineMode: (enabled) => {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(OFFLINE_MODE_KEY, enabled ? "1" : "0")
    }
    set({ offlineMode: enabled })
    void syncAirGapModeToRust(enabled)
  },
  bumpDataVersion: () => set((prev) => ({ dataVersion: prev.dataVersion + 1 })),
  requestChapterCreate: () => set((prev) => ({ chapterCreateNonce: prev.chapterCreateNonce + 1 })),
}))

if (initialOfflineMode) {
  void syncAirGapModeToRust(true)
}

registerProjectResetCallback("stores:wiki-project-state", () => {
  useWikiStore.setState((state) => {
    state.reviewRunAbortController?.abort()
    return buildProjectTransientResetPatch()
  })
})
