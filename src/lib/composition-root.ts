import i18n, { ensureLanguageLoaded } from "@/i18n"
import { useWikiStore, type WikiState } from "@/stores/wiki-store"
import { isTauri } from "@/lib/platform"
import { listDirectory, openProject, createDirectory } from "@/commands/fs"
import { normalizePath, joinPath } from "@/lib/path-utils"
import { registerLifecycleFlush, runLifecycleFlushes } from "@/lib/lifecycle-flush"
import { getLastProject, saveLastProject, loadLlmConfig, loadAiChatModel, loadDefaultLlmModel, loadLanguage, loadEmbeddingConfig, loadProviderConfigs, loadActivePresetId, loadProxyConfig, loadScheduledImportConfig, loadSourceWatchConfig, loadNovelMode, loadNovelConfig, loadRevisionFeedbackWindowConfig, loadTheme, loadMaxHistoryMessages, saveLlmConfig, saveProviderConfigs, saveActivePresetId, migratePlaintextApiKeys, loadAiWorkflowMode } from "@/lib/project-store"
import {
  advanceProjectGeneration,
  getProjectGeneration,
  markProjectSubsystemActive,
  registerProjectResetCallback,
} from "@/lib/project-reset-registry"
import { applyTheme } from "@/lib/theme-utils"
import { syncAirGapModeToRust } from "@/lib/privacy-consent"
import type { WikiProject } from "@/types/wiki"
import { logger, todayStamp, toErrorMessage } from "./utils"

/**
 * 应用启动编排（组合根）。
 * 抽取自 App.tsx 的 init useEffect：加载全部持久化配置并把结果写入各 store，
 * 最后静默检查应用更新并初始化分析。App.tsx 仅负责调用与 loading 状态切换。
 */

/** Holds the unsubscribe handle for the current project's task persistence subscription. */
let detachTaskPersistence: (() => void) | null = null

/** 缓存已按需加载的 wiki-fts-sync 模块句柄，避免欢迎屏入口静态拉入并保持重置回调同步停止。 */
let loadedWikiFtsSync: typeof import("@/lib/wiki-fts-sync") | null = null

/** #196.11: 启动期向量补嵌与空闲压实取消句柄（项目切换/退出时立即中止，杜绝跨项目残留）。 */
let startupVectorMaintenanceController: AbortController | null = null
let cancelIdleVectorCompaction: (() => void) | null = null

function stopStartupVectorMaintenance(): void {
  startupVectorMaintenanceController?.abort()
  startupVectorMaintenanceController = null
  cancelIdleVectorCompaction?.()
  cancelIdleVectorCompaction = null
}

/** 单调递增的项目水合代际号，用于拦截项目切换/退回欢迎屏后才完成的后台任务。 */
let currentHydrateGeneration = 0

interface HydrateToken {
  readonly hydrateGeneration: number
  readonly projectGeneration: number
}

function beginHydrateToken(): HydrateToken {
  const hydrateGeneration = ++currentHydrateGeneration
  const projectGeneration = advanceProjectGeneration()
  return { hydrateGeneration, projectGeneration }
}

function isHydrateTokenCurrent(token: HydrateToken): boolean {
  return (
    token.hydrateGeneration === currentHydrateGeneration &&
    token.projectGeneration === getProjectGeneration()
  )
}

registerProjectResetCallback("composition-root:task-persistence", () => {
  detachTaskPersistence?.()
  detachTaskPersistence = null
})

registerProjectResetCallback("composition-root:wiki-fts-retry-scheduler", () => {
  loadedWikiFtsSync?.stopWikiFtsRetryScheduler()
})

registerProjectResetCallback("composition-root:vector-maintenance", () => {
  stopStartupVectorMaintenance()
})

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

function isDeepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") {
    return false
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) {
      if (!isDeepEqual(a[i], b[i])) return false
    }
    return true
  }
  const aObj = a as Record<string, unknown>
  const bObj = b as Record<string, unknown>
  const aKeys = Object.keys(aObj).filter((k) => aObj[k] !== undefined)
  const bKeys = Object.keys(bObj).filter((k) => bObj[k] !== undefined)
  if (aKeys.length !== bKeys.length) return false
  for (const key of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(bObj, key)) return false
    if (!isDeepEqual(aObj[key], bObj[key])) return false
  }
  return true
}

function scheduleIdleTask(task: () => void): void {
  const win =
    typeof window !== "undefined"
      ? (window as unknown as {
          requestIdleCallback?: (cb: () => void, options?: { timeout?: number }) => number
        })
      : null
  if (win && typeof win.requestIdleCallback === "function") {
    win.requestIdleCallback(() => task(), { timeout: 2000 })
    return
  }
  task()
}

function runNonBlockingTask(label: string, fn: () => unknown): void {
  try {
    void Promise.resolve(fn()).catch((err) => {
      logger.warn("composition-root", `${label} failed`, { error: toErrorMessage(err) })
    })
  } catch (err) {
    logger.warn("composition-root", `${label} failed`, { error: toErrorMessage(err) })
  }
}

async function runSilentStartupUpdateCheck(): Promise<void> {
  const offline = Boolean(useWikiStore.getState().offlineMode)
  if (offline) {
    return
  }
  const { getRustAirGapMode } = await import("@/lib/tauri-fetch")
  if (await getRustAirGapMode()) {
    return
  }
  const { checkForAppUpdate } = await import("@/lib/app-updater")
  const result = await checkForAppUpdate({ mode: "silent" })
  if (
    result &&
    (result.status === "update_available" || result.status === "portable_redirect") &&
    result.version
  ) {
    const { useUpdaterStore } = await import("@/stores/updater-store")
    useUpdaterStore.getState().setAvailableUpdate({
      version: result.version,
      releaseNotes: result.releaseNotes ?? null,
      isPortable: result.status === "portable_redirect",
    })
  }
}

async function applySavedLlmAndPresetConfig(params: {
  savedConfig: Awaited<ReturnType<typeof loadLlmConfig>>
  savedAiChatModel: Awaited<ReturnType<typeof loadAiChatModel>>
  savedDefaultLlmModel: Awaited<ReturnType<typeof loadDefaultLlmModel>>
  savedProviderConfigs: Awaited<ReturnType<typeof loadProviderConfigs>>
  savedActivePreset: Awaited<ReturnType<typeof loadActivePresetId>>
}): Promise<void> {
  const {
    savedConfig,
    savedAiChatModel,
    savedDefaultLlmModel,
    savedProviderConfigs,
    savedActivePreset,
  } = params
  const needsEnvLlmDefault = !savedConfig || !savedProviderConfigs || !savedActivePreset
  const envLlmDefault = needsEnvLlmDefault
    ? (await import("@/lib/env-llm-defaults")).loadEnvLlmDefault()
    : null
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
    const [{ LLM_PRESETS }, { resolveConfig }] = await Promise.all([
      import("@/lib/llm-config/llm-presets"),
      import("@/lib/llm-config/preset-resolver"),
    ])
    const preset = LLM_PRESETS.find((p) => p.id === savedActivePreset)
    if (preset) {
      const currentFallback = useWikiStore.getState().llmConfig
      const override = (savedProviderConfigs ?? {})[savedActivePreset]
      const resolved = resolveConfig(preset, override, currentFallback)
      useWikiStore.getState().setLlmConfig(resolved)
      // 仅当重新解析结果与持久化快照存在字段差异时才落盘，避免每次冷启动无条件写盘与 vault 往返。
      if (!isDeepEqual(resolved, savedConfig)) {
        await saveLlmConfig(resolved)
      }
    }
  } else if (envLlmDefault) {
    useWikiStore.getState().setActivePresetId(envLlmDefault.activePresetId)
    await saveActivePresetId(envLlmDefault.activePresetId)
  }
}

function registerStartupTelemetryLifecycle(): void {
  // #34 退出 flush：webview 关闭/刷新时通过统一协调器 flush 遥测缓冲 + 90 天清理（非致命）。
  registerLifecycleFlush("composition-root:telemetry", async () => {
    loadedWikiFtsSync?.stopWikiFtsRetryScheduler()
    stopStartupVectorMaintenance()
    await Promise.allSettled([
      import("@/lib/novel/startup").then(({ shutdownAntiAiTelemetrySink }) =>
        shutdownAntiAiTelemetrySink(),
      ),
      import("@/lib/llm-metrics").then(async ({ flushMetrics, flushContinuityMetrics }) => {
        await Promise.allSettled([flushMetrics(), flushContinuityMetrics()])
      }),
    ])
  })
  if (typeof window !== "undefined" && boundPagehideWindow !== window) {
    boundPagehideWindow = window
    window.addEventListener("pagehide", () => {
      void runLifecycleFlushes()
    })
  }
}

async function runInitializeApp(): Promise<void> {
  // SEC-P0-1：在任何可能发起网络请求的初始化任务前，先将离线/Air-Gap 状态同步至 Rust 传输层。
  await syncAirGapModeToRust(Boolean(useWikiStore.getState().offlineMode))
  performance.mark("app-init-start") // bench: startup latency anchor
  try {
    // 独立读取类 IPC 与宿主端口注册并发执行，仅按依赖顺序回填 store 与派生预设解析
    const [
      ,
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
      import("@/stores/register-novel-host").then(({ registerNovelHostPortsFromStores }) => {
        registerNovelHostPortsFromStores()
      }),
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

    await applySavedLlmAndPresetConfig({
      savedConfig,
      savedAiChatModel,
      savedDefaultLlmModel,
      savedProviderConfigs,
      savedActivePreset,
    })
    if (savedEmbeddingConfig) {
      useWikiStore.getState().setEmbeddingConfig(savedEmbeddingConfig)
    }
    if (savedProxy) {
      useWikiStore.getState().setProxyConfig(savedProxy)
    }
    if (savedLang) {
      await ensureLanguageLoaded(savedLang)
      await i18n.changeLanguage(savedLang)
    }
    if (savedNovelMode !== null) {
      useWikiStore.getState().setNovelMode(savedNovelMode)
    }
    if (savedMaxHistoryMessages !== null) {
      const { useChatStore } = await import("@/stores/chat-store")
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
    registerStartupTelemetryLifecycle()
    // One-time plaintext→encrypted apiKey migration（空闲非阻塞执行，不拉长首屏启动时间）。
    scheduleIdleTask(() => {
      runNonBlockingTask("migratePlaintextApiKeys", () => migratePlaintextApiKeys())
    })
  } catch (err) {
    console.error("应用初始化失败:", err)
  } finally {
    performance.mark("app-init-end") // bench: startup latency anchor
    scheduleIdleTask(() => {
      runNonBlockingTask("checkForAppUpdate", () => runSilentStartupUpdateCheck())
      // Strict opt-in: initAnalytics() no-ops unless the user explicitly enabled telemetry.
      runNonBlockingTask("initAnalytics", () =>
        import("@/lib/analytics").then(({ initAnalytics }) => initAnalytics()),
      )
      runNonBlockingTask("cleanupStaleProjectsAndConfigs", () =>
        import("@/lib/project-config-gc").then(({ cleanupStaleProjectsAndConfigs }) =>
          cleanupStaleProjectsAndConfigs(),
        ),
      )
    })
  }
}

export function initializeApp(): Promise<void> {
  if (inFlightInit) return inFlightInit
  inFlightInit = runInitializeApp().finally(() => {
    inFlightInit = null
  })
  return inFlightInit
}

function scheduleStartupVectorReconcile(projectPath: string, token: HydrateToken): void {
  stopStartupVectorMaintenance()
  const controller = new AbortController()
  startupVectorMaintenanceController = controller
  import("@/lib/embedding")
    .then(async (embeddingMod) => {
      if (!isHydrateTokenCurrent(token) || controller.signal.aborted) return
      const report = await embeddingMod.reconcileStartupVectorsOnOpen(projectPath)
      if (!isHydrateTokenCurrent(token) || controller.signal.aborted) return
      const missingPages = Array.isArray(report?.missing_pages) ? report.missing_pages : []
      const state = useWikiStore.getState()
      const offlineMode = Boolean(state.offlineMode)
      const embeddingConfig = state.embeddingConfig
      const shouldBackfill =
        missingPages.length > 0 &&
        Boolean(embeddingConfig?.enabled) &&
        Boolean(embeddingConfig?.model) &&
        !offlineMode
      const triggerIdleCompactionFn =
        "triggerIdleCompaction" in embeddingMod &&
        typeof embeddingMod.triggerIdleCompaction === "function"
          ? embeddingMod.triggerIdleCompaction
          : null
      const canCompact = triggerIdleCompactionFn !== null
      if (!shouldBackfill && !canCompact) return
      const { backfillMissingPages, scheduleIdleVectorCompaction } = await import(
        "@/lib/embedding-reconcile-helper"
      )
      if (!isHydrateTokenCurrent(token) || controller.signal.aborted) return
      if (shouldBackfill && embeddingConfig) {
        scheduleIdleTask(() => {
          if (!isHydrateTokenCurrent(token) || controller.signal.aborted) return
          runNonBlockingTask("backfillMissingPages", () =>
            backfillMissingPages({
              projectPath,
              missingPageIds: missingPages,
              embeddingConfig,
              offlineMode,
              signal: controller.signal,
            }),
          )
        })
      }
      if (triggerIdleCompactionFn) {
        const handle = scheduleIdleVectorCompaction({
          projectPath,
          signal: controller.signal,
          runCompaction: (pp) => triggerIdleCompactionFn(pp),
        })
        cancelIdleVectorCompaction = handle.cancel
      }
    })
    .catch((err) => console.warn("[composition-root] 启动向量对账失败（非阻断）:", err))
}

async function configureProjectMetricsPaths(projectPath: string, token: HydrateToken): Promise<void> {
  // R1: 确保 .novel/metrics 目录存在并按日落盘 LLM 指标，避免 flushMetrics 早退。
  const metricsDir = normalizePath(joinPath(projectPath, ".novel", "metrics"))
  try {
    await createDirectory(metricsDir)
  } catch (err) {
    console.error("创建 LLM 指标目录失败:", err)
  }
  if (!isHydrateTokenCurrent(token)) return
  const {
    setMetricsFilePath,
    setContinuityMetricsFilePath,
    pruneLlmMetricsFiles,
  } = await import("@/lib/llm-metrics")
  if (!isHydrateTokenCurrent(token)) return
  const todayFileName = `llm-metrics-${llmMetricsDateStamp()}.jsonl`
  setMetricsFilePath(
    normalizePath(joinPath(metricsDir, todayFileName)),
  )
  setContinuityMetricsFilePath(
    normalizePath(joinPath(projectPath, ".novel", "continuity-metrics.jsonl")),
  )
  runNonBlockingTask("prune-llm-metrics", () =>
    pruneLlmMetricsFiles(metricsDir, { activeFileName: todayFileName }),
  )
}

/**
 * 项目打开后的项目级加载（组合根）。
 * 抽取自 App.tsx 的 handleProjectOpened：阶段 1 重置旧状态并同步写入项目壳层基础态，
 * 阶段 2 将配置读取、遥测/指标路径、后台同步、文件树、审查项与聊天/拆书任务最大并发水合。
 */
async function hydrateProjectCoreSettings(proj: WikiProject, token: HydrateToken): Promise<void> {
  const [
    projectNovelConfig,
    savedAiWorkflowMode,
    projectRevisionFeedbackWindowConfig,
    { resolveAiWorkflowMode },
  ] = await Promise.all([
    loadNovelConfig(proj.id, proj.path),
    loadAiWorkflowMode(),
    loadRevisionFeedbackWindowConfig(proj.id, proj.path),
    import("@/lib/agent/workflow-mode"),
  ])
  if (!isHydrateTokenCurrent(token)) return
  if (projectNovelConfig) {
    useWikiStore.getState().setNovelConfig(projectNovelConfig)
  }
  // D1=A：工作流强度是全局单键（不随项目覆盖），每次打开项目都重新载入全局值；
  // 缺失/非法值由 resolveAiWorkflowMode 归一为 "standard"。
  useWikiStore.getState().setAiWorkflowMode(resolveAiWorkflowMode(savedAiWorkflowMode))
  useWikiStore.getState().setRevisionFeedbackWindowConfig(projectRevisionFeedbackWindowConfig)
}

async function hydrateProjectBackgroundSync(proj: WikiProject, token: HydrateToken): Promise<void> {
  const ingestPromise = isTauri()
    ? import("@/lib/ingest-queue")
        .then(({ restoreQueue: restoreIngestQueue }) => {
          if (!isHydrateTokenCurrent(token)) return
          markProjectSubsystemActive("ingest-queue")
          return restoreIngestQueue(proj.id, proj.path)
        })
        .catch((err) => {
          console.error("恢复摄取队列失败:", err)
        })
    : Promise.resolve()

  if (isTauri()) {
    import("@/lib/dedup-queue")
      .then(({ restoreQueue }) => {
        if (!isHydrateTokenCurrent(token)) return
        markProjectSubsystemActive("dedup-queue")
        restoreQueue(proj.id, proj.path).catch((err) =>
          console.error("恢复去重队列失败:", err),
        )
      })
      .catch((err) => {
        console.error("加载去重队列模块失败:", err)
      })

    import("@/lib/project-file-sync")
      .then(async ({ startProjectFileSync, stopProjectFileSync }) => {
        const config = await loadSourceWatchConfig(proj.id, proj.path)
        if (!isHydrateTokenCurrent(token)) return
        useWikiStore.getState().setSourceWatchConfig(config)
        if (config.enabled) {
          markProjectSubsystemActive("project-file-sync")
          startProjectFileSync(proj, config).catch((err) =>
            console.error("启动项目文件同步失败:", err),
          )
        } else {
          stopProjectFileSync().catch((err) => {
            logger.warn("composition-root", "stopProjectFileSync failed", {
              error: toErrorMessage(err),
            })
          })
        }
      })
      .catch((err) => console.error("配置项目文件同步失败:", err))
    scheduleStartupVectorReconcile(proj.path, token)
  }

  const scheduledImportPromise = (async () => {
    try {
      const savedScheduledImport = await loadScheduledImportConfig(proj.path)
      if (!isHydrateTokenCurrent(token)) return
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

    if (!isHydrateTokenCurrent(token)) return
    if (isTauri()) {
      const scheduledImportConfig = useWikiStore.getState().scheduledImportConfig
      if (scheduledImportConfig.enabled && scheduledImportConfig.path && scheduledImportConfig.interval > 0) {
        import("@/lib/scheduled-import")
          .then(({ startScheduledImport }) => {
            if (!isHydrateTokenCurrent(token)) return
            markProjectSubsystemActive("scheduled-import")
            startScheduledImport(proj, scheduledImportConfig)
          })
          .catch((err) => console.error("启动定时导入失败:", err))
      }
    }
  })()

  await Promise.all([ingestPromise, scheduledImportPromise])
}

async function hydrateProjectChatHistory(proj: WikiProject, token: HydrateToken): Promise<void> {
  try {
    const [
      { loadChatHistory },
      { loadNovelSessionStatus, markSessionInterrupted },
      { hydrateChatHistoryWithInterruptedDeepChapter },
      { useChatStore },
    ] = await Promise.all([
      import("@/lib/persist"),
      import("@/lib/novel/startup"),
      import("@/lib/chat/resume"),
      import("@/stores/chat-store"),
    ])
    const savedChat = await loadChatHistory(proj.path)
    if (!isHydrateTokenCurrent(token)) return
    const interruptedStatus = await loadNovelSessionStatus(proj.path).catch((err) => {
      logger.warn("composition-root", "loadNovelSessionStatus fallback null", {
        error: toErrorMessage(err),
      })
      return null
    })
    if (!isHydrateTokenCurrent(token)) return
    // S2-PR3: 未显式配置 canon_migration 的小说项目打开时非阻断自动触发双写激活
    // 直接按需动态导入 @/lib/novel/canon，避免 startup 轻量入口静态关联重型 canon 图。
    if (
      isTauri() &&
      useWikiStore.getState().novelMode &&
      interruptedStatus?.canon_migration === undefined
    ) {
      void import("@/lib/novel/canon")
        .then(({ activateCanonDualMigration }) => {
          if (!isHydrateTokenCurrent(token)) return
          return activateCanonDualMigration(proj.path)
        })
        .catch((err) => {
          console.warn("[composition-root] 自动激活 Canon 双写迁移失败（非阻断）:", err)
        })
    }
    const hydratedChat = hydrateChatHistoryWithInterruptedDeepChapter(savedChat, interruptedStatus)
    // J10-02: 重启发现 running/paused 残留 → 回写 status.json 标 interrupted 持久态，
    // 防止幽灵 running 跨重启复活（落盘态=读回态=UI语义一致）。
    if (interruptedStatus && (interruptedStatus.status === "running" || interruptedStatus.status === "paused")) {
      await markSessionInterrupted(proj.path).catch((err) => {
        logger.warn("composition-root", "markSessionInterrupted failed", {
          error: toErrorMessage(err),
        })
        return null
      })
    }
    if (!isHydrateTokenCurrent(token)) return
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
}

async function hydrateProjectTaskSummaries(proj: WikiProject, token: HydrateToken): Promise<void> {
  try {
    const [{ loadTaskSummaries, attachTaskPersistence }, { useBookAnalysisStore }] = await Promise.all([
      import("@/lib/novel/startup"),
      import("@/stores/book-analysis-store"),
    ])
    const persistedTasks = await loadTaskSummaries(proj.path)
    if (!isHydrateTokenCurrent(token)) return
    // Restart recovery: running/paused tasks could not survive the process restart.
    // 即使新项目无持久化拆书任务（[]），也必须显式 hydrateTasks([]) 覆盖旧项目残留态。
    const restored = persistedTasks.map((t) =>
      t.status === "running" || t.status === "paused"
        ? { ...t, status: "error" as const, error: "应用重启，任务已中断" }
        : t,
    )
    useBookAnalysisStore.getState().hydrateTasks(restored)
    detachTaskPersistence?.()
    detachTaskPersistence = attachTaskPersistence(proj.path)
  } catch (err) {
    console.error("加载拆书任务失败:", err)
  }
}

async function hydrateProjectFileTree(proj: WikiProject, token: HydrateToken): Promise<void> {
  try {
    const tree = await listDirectory(proj.path)
    if (!isHydrateTokenCurrent(token)) return
    useWikiStore.getState().setFileTree(tree)
  } catch (err) {
    console.error("加载文件树失败:", err)
  }
}

async function hydrateProjectReviews(proj: WikiProject, token: HydrateToken): Promise<void> {
  try {
    const [{ loadReviewItems }, { useReviewStore }] = await Promise.all([
      import("@/lib/persist"),
      import("@/stores/review-store"),
    ])
    const savedReview = await loadReviewItems(proj.path)
    if (!isHydrateTokenCurrent(token)) return
    const reviewStore = useReviewStore.getState()
    // 清理跨项目残留的章节审查记录，避免旧项目的审查条目渗入新项目视图
    reviewStore.clearNovelReviewEntries()
    if (savedReview.length > 0) {
      reviewStore.setItems(savedReview)
    }
  } catch (err) {
    console.error("加载审查项失败:", err)
  }
}

let pendingBackgroundHydration: Promise<void> | null = null

/** #204.14：等待当前最近一次首帧后后台水合完成（供测试与需要全量就绪的调用方使用）。 */
export async function waitForBackgroundProjectHydration(): Promise<void> {
  if (pendingBackgroundHydration) {
    await pendingBackgroundHydration
  }
}

export async function hydrateProjectOnOpen(
  proj: WikiProject,
  opts?: { fromCreate?: boolean; landingView?: WikiState["activeView"] },
): Promise<void> {
  const token = beginHydrateToken()
  // 阶段 1：清空旧项目态并同步建立新项目壳层视图状态，让后续全部 IO 并发展开
  const { resetProjectState } = await import("@/lib/reset-project-state")
  await resetProjectState()
  if (!isHydrateTokenCurrent(token)) return

  const wikiStore = useWikiStore.getState()
  wikiStore.setProject(proj)
  wikiStore.clearTransientTaskState()
  // 保留用户已持久化的 novelMode 偏好；仅在尚未初始化（undefined）时默认开启小说模式
  if (useWikiStore.getState().novelMode === undefined) {
    wikiStore.setNovelMode(true)
  }
  wikiStore.setSelectedFile(null)
  // J01-T02 (F-005): 仅新建项目进 director，打开已有项目一律落 wiki（防 ISS-20260927-001 回归）。
  const landingView: WikiState["activeView"] =
    opts?.landingView ??
    (opts?.fromCreate && useWikiStore.getState().novelMode ? "director" : "wiki")
  wikiStore.setActiveView(landingView)
  wikiStore.bumpDataVersion()

  // #204.14 阶段 2A（首屏关键路径）：仅等待 coreSettings + fileTree，就绪后立即释放 App loading 栅栏
  const [wikiFtsSyncMod] = await Promise.all([
    import("@/lib/wiki-fts-sync"),
    hydrateProjectCoreSettings(proj, token),
    hydrateProjectFileTree(proj, token),
  ])
  if (!isHydrateTokenCurrent(token)) return
  loadedWikiFtsSync = wikiFtsSyncMod
  wikiFtsSyncMod.startWikiFtsRetryScheduler(proj.path)

  // #204.14 阶段 2B（首帧后非阻塞后台水合）：其余 7 项非首屏 IO 不再阻塞骨架屏解除
  const backgroundTask = Promise.allSettled([
    import("@/lib/novel/startup").then(({ applyAntiAiTelemetryConsentOnProjectOpen }) => {
      if (!isHydrateTokenCurrent(token)) return
      return applyAntiAiTelemetryConsentOnProjectOpen(proj.path)
    }),
    configureProjectMetricsPaths(proj.path, token),
    saveLastProject(proj),
    hydrateProjectBackgroundSync(proj, token),
    hydrateProjectReviews(proj, token),
    hydrateProjectChatHistory(proj, token),
    hydrateProjectTaskSummaries(proj, token),
  ]).then((outcomes) => {
    for (const outcome of outcomes) {
      if (outcome.status === "rejected") {
        console.warn("[CompositionRoot] background hydration task failed (non-fatal):", outcome.reason)
      }
    }
  })
  pendingBackgroundHydration = backgroundTask
  void backgroundTask.finally(() => {
    if (pendingBackgroundHydration === backgroundTask) {
      pendingBackgroundHydration = null
    }
  })
}
