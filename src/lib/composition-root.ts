import i18n from "@/i18n"
import { useWikiStore, type WikiState } from "@/stores/wiki-store"
import { useReviewStore } from "@/stores/review-store"
import { isTauri } from "@/lib/platform"
import { useChatStore } from "@/stores/chat-store"
import { listDirectory, openProject, createDirectory } from "@/commands/fs"
import { normalizePath, joinPath } from "@/lib/path-utils"
import { setMetricsFilePath, flushMetrics, setContinuityMetricsFilePath, flushContinuityMetrics } from "@/lib/llm-client"
import { registerLifecycleFlush, runLifecycleFlushes } from "@/lib/lifecycle-flush"
import { getLastProject, saveLastProject, loadLlmConfig, loadAiChatModel, loadDefaultLlmModel, loadLanguage, loadEmbeddingConfig, loadProviderConfigs, loadActivePresetId, loadProxyConfig, loadScheduledImportConfig, loadSourceWatchConfig, loadNovelMode, loadNovelConfig, loadRevisionFeedbackWindowConfig, loadTheme, loadMaxHistoryMessages, saveLlmConfig, saveProviderConfigs, saveActivePresetId, migratePlaintextApiKeys, loadAiWorkflowMode } from "@/lib/project-store"
import { cleanupStaleProjectsAndConfigs } from "@/lib/project-config-gc"
import { resolveAiWorkflowMode } from "@/lib/agent/workflow-mode"
import { loadReviewItems, loadChatHistory } from "@/lib/persist"
import { useBookAnalysisStore } from "@/stores/book-analysis-store"
import { registerNovelHostPortsFromStores } from "@/stores/register-novel-host"
import { checkForAppUpdate } from "@/lib/app-updater"
import { initAnalytics } from "@/lib/analytics"
import { resetProjectState } from "@/lib/reset-project-state"
import { LLM_PRESETS } from "@/lib/llm-config/llm-presets"
import { resolveConfig } from "@/lib/llm-config/preset-resolver"
import { loadEnvLlmDefault } from "@/lib/env-llm-defaults"
import { applyTheme } from "@/lib/theme-utils"
import type { WikiProject } from "@/types/wiki"
import { logger, todayStamp, toErrorMessage } from "./utils"

/**
 * 应用启动编排（组合根）。
 * 抽取自 App.tsx 的 init useEffect：加载全部持久化配置并把结果写入各 store，
 * 最后静默检查应用更新并初始化分析。App.tsx 仅负责调用与 loading 状态切换。
 */

/** Holds the unsubscribe handle for the current project's task persistence subscription. */
let detachTaskPersistence: (() => void) | null = null

/**
 * Per-day date stamp (YYYY-MM-DD, UTC) for the LLM metrics JSONL filename so
 * the sink rotates daily with zero extra logic (mirrors the metric `ts` stamp,
 * which is also UTC, so the validation query reads `llm-metrics-<today>.jsonl`).
 */
function llmMetricsDateStamp(d: Date = new Date()): string {
  return todayStamp(d)
}

let inFlightInit: Promise<void> | null = null
let boundPagehideWindow: unknown = null

async function runInitializeApp(): Promise<void> {
  registerNovelHostPortsFromStores()
  performance.mark("app-init-start") // bench: startup latency anchor
  try {
    // 独立读取类 IPC 并发执行，仅按依赖顺序回填 store 与派生预设解析
    const [
      savedTheme,
      savedConfig,
      savedAiChatModel,
      savedDefaultLlmModel,
      savedProviderConfigs,
      savedActivePreset,
      savedEmbeddingConfig,
      savedProxy,
      savedLang,
      savedNovelMode,
      savedMaxHistoryMessages,
      savedRevisionFeedbackWindowConfig,
      lastProject,
    ] = await Promise.all([
      loadTheme(),
      loadLlmConfig(),
      loadAiChatModel(),
      loadDefaultLlmModel(),
      loadProviderConfigs(),
      loadActivePresetId(),
      loadEmbeddingConfig(),
      loadProxyConfig(),
      loadLanguage(),
      loadNovelMode(),
      loadMaxHistoryMessages(),
      loadRevisionFeedbackWindowConfig(),
      getLastProject(),
    ])

    const themeToUse = savedTheme ?? "system"
    useWikiStore.getState().setTheme(themeToUse)
    applyTheme(themeToUse)

    const envLlmDefault = loadEnvLlmDefault()
    if (savedConfig) {
      useWikiStore.getState().setLlmConfig(savedConfig)
    } else if (envLlmDefault) {
      useWikiStore.getState().setLlmConfig(envLlmDefault.config)
      await saveLlmConfig(envLlmDefault.config)
    }
    if (savedAiChatModel) {
      useWikiStore.getState().setAiChatModel(savedAiChatModel)
    }
    if (savedDefaultLlmModel) {
      useWikiStore.getState().setDefaultLlmModel(savedDefaultLlmModel)
    }
    if (savedProviderConfigs) {
      useWikiStore.getState().setProviderConfigs(savedProviderConfigs)
    } else if (envLlmDefault) {
      useWikiStore.getState().setProviderConfigs(envLlmDefault.providerConfigs)
      await saveProviderConfigs(envLlmDefault.providerConfigs)
    }
    if (savedActivePreset) {
      useWikiStore.getState().setActivePresetId(savedActivePreset)
      // Re-resolve the active preset's LlmConfig from (preset defaults
      // + saved overrides). Without this, preset default updates
      // (e.g. a corrected Anthropic model ID shipped in a release)
      // never reach users who are relying on defaults — their stored
      // `llmConfig` snapshot from a previous launch would keep the
      // old value. Overrides still win, so an explicit user choice
      // is preserved.
      const preset = LLM_PRESETS.find((p) => p.id === savedActivePreset)
      if (preset) {
        const currentFallback = useWikiStore.getState().llmConfig
        const override = (savedProviderConfigs ?? {})[savedActivePreset]
        const resolved = resolveConfig(preset, override, currentFallback)
        useWikiStore.getState().setLlmConfig(resolved)
        await saveLlmConfig(resolved)
      }
    } else if (envLlmDefault) {
      useWikiStore.getState().setActivePresetId(envLlmDefault.activePresetId)
      await saveActivePresetId(envLlmDefault.activePresetId)
    }
    if (savedEmbeddingConfig) {
      useWikiStore.getState().setEmbeddingConfig(savedEmbeddingConfig)
    }
    if (savedProxy) {
      useWikiStore.getState().setProxyConfig(savedProxy)
    }
    if (savedLang) {
      await i18n.changeLanguage(savedLang)
    }
    if (savedNovelMode !== null) {
      useWikiStore.getState().setNovelMode(savedNovelMode)
    }
    if (savedMaxHistoryMessages !== null) {
      useChatStore.getState().setMaxHistoryMessages(savedMaxHistoryMessages)
    }
    useWikiStore.getState().setRevisionFeedbackWindowConfig(savedRevisionFeedbackWindowConfig)
    if (lastProject) {
      try {
        const proj = await openProject(lastProject.path)
        await hydrateProjectOnOpen(proj)
      } catch (err) {
        console.error("打开上次项目失败:", err)
      }
    }
    // #34 退出 flush：webview 关闭/刷新时通过统一协调器 flush 遥测缓冲 + 90 天清理（非致命）。
    registerLifecycleFlush("composition-root:telemetry", async () => {
      await Promise.allSettled([
        import("@/lib/novel/startup").then(({ shutdownAntiAiTelemetrySink }) =>
          shutdownAntiAiTelemetrySink(),
        ),
        flushMetrics(),
        flushContinuityMetrics(),
      ])
    })
    if (typeof window !== "undefined" && boundPagehideWindow !== window) {
      boundPagehideWindow = window
      window.addEventListener("pagehide", () => runLifecycleFlushes())
    }
    // One-time plaintext→encrypted apiKey migration (re-saves any plaintext values encrypted).
    await migratePlaintextApiKeys()
  } catch (err) {
    console.error("应用初始化失败:", err)
  } finally {
    performance.mark("app-init-end") // bench: startup latency anchor
    void checkForAppUpdate({ mode: "silent" })
    // Strict opt-in: initAnalytics() no-ops unless the user explicitly enabled telemetry.
    void initAnalytics()
    void cleanupStaleProjectsAndConfigs().catch((err) => { logger.warn("composition-root", "cleanupStaleProjectsAndConfigs failed", { error: toErrorMessage(err) }) })
  }
}

export function initializeApp(): Promise<void> {
  if (inFlightInit) return inFlightInit
  inFlightInit = runInitializeApp().finally(() => {
    inFlightInit = null
  })
  return inFlightInit
}

function scheduleStartupVectorReconcile(projectPath: string): void {
  import("@/lib/embedding")
    .then(({ reconcileStartupVectorsOnOpen }) => reconcileStartupVectorsOnOpen(projectPath))
    .catch((err) => console.warn("[composition-root] 启动向量对账失败（非阻断）:", err))
}

async function configureProjectMetricsPaths(projectPath: string): Promise<void> {
  // R1: 确保 .novel/metrics 目录存在并按日落盘 LLM 指标，避免 flushMetrics 早退。
  const metricsDir = normalizePath(joinPath(projectPath, ".novel", "metrics"))
  try {
    await createDirectory(metricsDir)
  } catch (err) {
    console.error("创建 LLM 指标目录失败:", err)
  }
  setMetricsFilePath(
    normalizePath(joinPath(metricsDir, `llm-metrics-${llmMetricsDateStamp()}.jsonl`)),
  )
  setContinuityMetricsFilePath(
    normalizePath(joinPath(projectPath, ".novel", "continuity-metrics.jsonl")),
  )
}

/**
 * 项目打开后的项目级加载（组合根）。
 * 抽取自 App.tsx 的 handleProjectOpened：重置项目状态、写入项目相关 store、
 * 恢复队列/定时导入/文件同步、加载文件树/审查项/聊天历史（含中断深度章节恢复）。
 */
async function hydrateProjectCoreSettings(
  proj: WikiProject,
  opts?: { fromCreate?: boolean; landingView?: WikiState["activeView"] },
): Promise<void> {
  await resetProjectState()

  useWikiStore.getState().setProject(proj)
  // #34 反 AI 影子遥测：按 F-34 显式同意（默认关）在项目打开处接线；
  // 切换项目前会先 flush 上一项目残留缓冲（applyAntiAiTelemetryConsentOnProjectOpen 内部）。
  const { applyAntiAiTelemetryConsentOnProjectOpen } = await import("@/lib/novel/startup")
  await applyAntiAiTelemetryConsentOnProjectOpen(proj.path)
  await configureProjectMetricsPaths(proj.path)
  useWikiStore.getState().clearTransientTaskState()
  // 保留用户已持久化的 novelMode 偏好；仅在尚未初始化（undefined）时默认开启小说模式
  if (useWikiStore.getState().novelMode === undefined) {
    useWikiStore.getState().setNovelMode(true)
  }
  const projectNovelConfig = await loadNovelConfig(proj.id, proj.path)
  if (projectNovelConfig) {
    useWikiStore.getState().setNovelConfig(projectNovelConfig)
  }
  // D1=A：工作流强度是全局单键（不随项目覆盖），每次打开项目都重新载入全局值；
  // 缺失/非法值由 resolveAiWorkflowMode 归一为 "standard"。
  const savedAiWorkflowMode = await loadAiWorkflowMode()
  useWikiStore.getState().setAiWorkflowMode(resolveAiWorkflowMode(savedAiWorkflowMode))
  const projectRevisionFeedbackWindowConfig = await loadRevisionFeedbackWindowConfig(proj.id, proj.path)
  useWikiStore.getState().setRevisionFeedbackWindowConfig(projectRevisionFeedbackWindowConfig)
  useWikiStore.getState().setSelectedFile(null)
  // J01-T02 (F-005): 仅新建项目进 director，打开已有项目一律落 wiki（防 ISS-20260927-001 回归）。
  const landingView: WikiState["activeView"] =
    opts?.landingView ??
    (opts?.fromCreate && useWikiStore.getState().novelMode ? "director" : "wiki")
  useWikiStore.getState().setActiveView(landingView)
  useWikiStore.getState().bumpDataVersion()
  await saveLastProject(proj)
}

async function hydrateProjectBackgroundSync(proj: WikiProject): Promise<void> {
  if (isTauri()) {
    try {
      const { restoreQueue: restoreIngestQueue } = await import("@/lib/ingest-queue")
      await restoreIngestQueue(proj.id, proj.path)
    } catch (err) {
      console.error("恢复摄取队列失败:", err)
    }
    import("@/lib/dedup-queue").then(({ restoreQueue }) => {
      restoreQueue(proj.id, proj.path).catch((err) =>
        console.error("恢复去重队列失败:", err)
      )
    })
  }

  try {
    const savedScheduledImport = await loadScheduledImportConfig(proj.path)
    if (savedScheduledImport) {
      let path = savedScheduledImport.path
      if (path && !path.startsWith("/") && !path.match(/^[a-zA-Z]:[/\\]/)) {
        path = `${proj.path}/${path}`
      }
      useWikiStore.getState().setScheduledImportConfig({
        ...savedScheduledImport,
        path,
      })
    } else {
      useWikiStore.getState().setScheduledImportConfig({
        enabled: false,
        path: `${proj.path}/raw/sources`,
        interval: 60,
        lastScan: null,
      })
    }
  } catch (err) {
    console.error("加载定时导入配置失败:", err)
  }

  if (isTauri()) {
    const scheduledImportConfig = useWikiStore.getState().scheduledImportConfig
    if (scheduledImportConfig.enabled && scheduledImportConfig.path && scheduledImportConfig.interval > 0) {
      import("@/lib/scheduled-import").then(({ startScheduledImport }) => {
        startScheduledImport(proj, scheduledImportConfig)
      }).catch((err) =>
        console.error("启动定时导入失败:", err)
      )
    }

    import("@/lib/project-file-sync").then(async ({ startProjectFileSync, stopProjectFileSync }) => {
      const config = await loadSourceWatchConfig(proj.id, proj.path)
      useWikiStore.getState().setSourceWatchConfig(config)
      if (config.enabled) {
        startProjectFileSync(proj, config).catch((err) =>
          console.error("启动项目文件同步失败:", err)
        )
      } else {
        stopProjectFileSync().catch((err) => { logger.warn("composition-root", "stopProjectFileSync failed", { error: toErrorMessage(err) }) })
      }
    }).catch((err) => console.error("配置项目文件同步失败:", err))
    scheduleStartupVectorReconcile(proj.path)
  }
}

async function hydrateProjectChatAndTasks(proj: WikiProject): Promise<void> {
  try {
    const [
      savedChat,
      { loadNovelSessionStatus, markSessionInterrupted },
      { hydrateChatHistoryWithInterruptedDeepChapter },
    ] = await Promise.all([
      loadChatHistory(proj.path),
      import("@/lib/novel/startup"),
      import("@/lib/chat/resume"),
    ])
    const interruptedStatus = await loadNovelSessionStatus(proj.path).catch((err) => { logger.warn("composition-root", "loadNovelSessionStatus fallback null", { error: toErrorMessage(err) }); return null })
    // S2-PR3: 未显式配置 canon_migration 的小说项目打开时非阻断自动触发双写激活
    if (
      isTauri() &&
      useWikiStore.getState().novelMode &&
      interruptedStatus?.canon_migration === undefined
    ) {
      void import("@/lib/novel/startup")
        .then(({ activateCanonDualMigration }) => activateCanonDualMigration(proj.path))
        .catch((err) => {
          console.warn("[composition-root] 自动激活 Canon 双写迁移失败（非阻断）:", err)
        })
    }
    const hydratedChat = hydrateChatHistoryWithInterruptedDeepChapter(savedChat, interruptedStatus)
    // J10-02: 重启发现 running/paused 残留 → 回写 status.json 标 interrupted 持久态，
    // 防止幽灵 running 跨重启复活（落盘态=读回态=UI语义一致）。
    if (interruptedStatus && (interruptedStatus.status === "running" || interruptedStatus.status === "paused")) {
      await markSessionInterrupted(proj.path).catch((err) => { logger.warn("composition-root", "markSessionInterrupted failed", { error: toErrorMessage(err) }); return null })
    }
    if (hydratedChat.conversations.length > 0) {
      useChatStore.getState().setConversations(hydratedChat.conversations)
      useChatStore.getState().setMessages(hydratedChat.messages)
      const sorted = [...hydratedChat.conversations].sort((a, b) => b.updatedAt - a.updatedAt)
      const preferredConversationId = hydratedChat.focusConversationId ?? sorted[0]?.id
      if (preferredConversationId) {
        useChatStore.getState().setActiveConversation(preferredConversationId)
      }
      if (hydratedChat.focusConversationId) {
        useWikiStore.getState().setChatExpanded(true)
      }
    }
  } catch (err) {
    console.error("加载聊天历史失败:", err)
  }
  try {
    const { loadTaskSummaries, attachTaskPersistence } = await import("@/lib/novel/startup")
    const persistedTasks = await loadTaskSummaries(proj.path)
    if (persistedTasks.length > 0) {
      // Restart recovery: running/paused tasks could not survive the process restart.
      const restored = persistedTasks.map((t) =>
        t.status === "running" || t.status === "paused"
          ? { ...t, status: "error" as const, error: "应用重启，任务已中断" }
          : t,
      )
      useBookAnalysisStore.getState().hydrateTasks(restored)
    }
    detachTaskPersistence?.()
    detachTaskPersistence = attachTaskPersistence(proj.path)
  } catch (err) {
    console.error("加载拆书任务失败:", err)
  }
}

export async function hydrateProjectOnOpen(
  proj: WikiProject,
  opts?: { fromCreate?: boolean; landingView?: WikiState["activeView"] },
): Promise<void> {
  await hydrateProjectCoreSettings(proj, opts)
  await hydrateProjectBackgroundSync(proj)
  try {
    const tree = await listDirectory(proj.path)
    useWikiStore.getState().setFileTree(tree)
  } catch (err) {
    console.error("加载文件树失败:", err)
  }
  try {
    const savedReview = await loadReviewItems(proj.path)
    if (savedReview.length > 0) {
      useReviewStore.getState().setItems(savedReview)
    }
  } catch (err) {
    console.error("加载审查项失败:", err)
  }
  await hydrateProjectChatAndTasks(proj)
}
