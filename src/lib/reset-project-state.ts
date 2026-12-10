/**
 * Centralized reset of all per-project state.
 * MUST be called (and AWAITED) both when leaving a project and when opening a
 * new one, to prevent cross-project data contamination.
 *
 * Returns once every store/cache has actually been cleared so the caller can
 * trust that downstream project-opening steps will not race with lingering
 * cleanup.
 */

import { runWithAutoSaveSuspended } from "@/lib/auto-save"
import {
  getActivityStorePort,
  getChatStorePort,
  getNovelHostPorts,
  getReviewStorePort,
  isNovelHostPortsRegistered,
  type NovelChatStatePort,
} from "@/lib/novel/host-port"
import type { BookAnalysisState } from "@/stores/book-analysis-store"
import {
  clearProjectSessionActive,
  consumeColdStartResetSkip,
  markProjectSessionActive,
  runRegisteredProjectResetCallbacks,
} from "@/lib/project-reset-registry"
// clearTemporalFactsCache 与 MCP 清理均经函数内动态 import（与本文件其他 background
// subsystem 一致）：context-engine / pipeline-tasks 依赖链极深，静态 import 会把其
// 传递闭包（llm-client/wiki-store/graph-adapter/novel/chapter…）拉进本模块与冷启动
// 加载图；延迟到 reset 执行时才按需加载，冷启动零成本。

type ChatStoreResetPatch = Partial<NovelChatStatePort> & {
  inputDraftsById: Record<string, string>
}

interface ResettableBookAnalysisStorePort {
  getState?: () => Partial<BookAnalysisState>
  setState?: (partial: Partial<BookAnalysisState>) => void
}

function resetBookAnalysisStore(): void {
  if (!isNovelHostPortsRegistered()) return
  const bookAnalysisStore = getNovelHostPorts().bookAnalysisStore as
    | ResettableBookAnalysisStorePort
    | undefined
  if (!bookAnalysisStore) return

  const currentState =
    typeof bookAnalysisStore.getState === "function" ? bookAnalysisStore.getState() : undefined
  if (Array.isArray(currentState?.tasks)) {
    for (const task of currentState.tasks) {
      task.abortController?.abort()
    }
  }

  if (typeof bookAnalysisStore.setState === "function") {
    bookAnalysisStore.setState({
      tasks: [],
      currentTaskId: null,
      selectedResultPath: null,
      currentResult: null,
      showResultViewer: false,
      selectedLibraryBookId: null,
      recognitionStatus: "idle",
      recognizedCharacters: [],
      selectedCharacterIds: [],
      recognitionError: undefined,
      pendingRecognitionTaskId: null,
    })
    return
  }

  currentState?.hydrateTasks?.([])
  currentState?.clearRecognition?.()
}

export function resetProjectStores(): void {
  runWithAutoSaveSuspended(() => {
    const chatResetPatch: ChatStoreResetPatch = {
      conversations: [],
      inputDraftsById: {},
      messages: [],
      activeConversationId: null,
      mode: "chat",
      ingestSource: null,
      streamingContents: {},
      lastContextPack: null,
    }
    getChatStorePort().setState(chatResetPatch)

    getReviewStorePort().setState({
      items: [],
    })

    getActivityStorePort().setState({
      items: [],
    })

    resetBookAnalysisStore()
  })
}

async function runDynamicSubsystemReset<TModule>(
  loadModule: () => Promise<TModule>,
  loadLabel: string,
  runCleanup: (mod: TModule) => void | Promise<void>,
  runLabel: string,
): Promise<boolean> {
  let mod: TModule
  try {
    mod = await loadModule()
  } catch (err) {
    console.warn(`[Reset Project State] Failed to load ${loadLabel}:`, err)
    return false
  }
  try {
    await runCleanup(mod)
    return true
  } catch (err) {
    console.warn(`[Reset Project State] ${runLabel} failed:`, err)
    return false
  }
}

async function runDynamicSubsystemResetGroup<TModule>(
  loadModule: () => Promise<TModule>,
  loadLabel: string,
  tasks: Array<{
    run: (mod: TModule) => void | Promise<void>
    label: string
  }>,
): Promise<boolean> {
  let mod: TModule
  try {
    mod = await loadModule()
  } catch (err) {
    console.warn(`[Reset Project State] Failed to load ${loadLabel}:`, err)
    return false
  }
  const outcomes = await Promise.all(
    tasks.map(async ({ run, label }) => {
      try {
        await run(mod)
        return true
      } catch (err) {
        console.warn(`[Reset Project State] ${label} failed:`, err)
        return false
      }
    }),
  )
  return outcomes.every(Boolean)
}

export async function resetProjectState(): Promise<void> {
  // 先执行同步重置回调（如摘除旧项目任务持久化订阅与缓存），再清空各 store，
  // 避免清空 store 触发旧项目的防抖落盘回调覆写磁盘状态。
  runRegisteredProjectResetCallbacks()
  resetProjectStores()

  // 冷启动首次打开项目且尚未有任何活跃项目或后台子系统时，消费一次性跳过资格（0 模块加载、0 IPC）。
  if (consumeColdStartResetSkip()) {
    return
  }

  // 并发执行全部后台子系统清理，消除串行等待瓶颈；任一失败则保留活跃态以供下次重试。
  const results = await Promise.all([
    runDynamicSubsystemReset(
      () => import("@/lib/scheduled-import"),
      "scheduled-import",
      (mod) => mod.stopScheduledImport(),
      "stopScheduledImport",
    ),
    runDynamicSubsystemReset(
      () => import("@/lib/ingest-queue"),
      "ingest-queue",
      // Flush active ingest work to disk before the next project restores its own queue.
      (mod) => mod.pauseQueue(),
      "pauseQueue",
    ),
    runDynamicSubsystemReset(
      () => import("@/lib/dedup-queue"),
      "dedup-queue",
      (mod) => mod.pauseQueue(),
      "dedup pauseQueue",
    ),
    runDynamicSubsystemReset(
      () => import("@/lib/graph-relevance"),
      "graph-relevance",
      (mod) => mod.clearGraphCache(),
      "clearGraphCache",
    ),
    // PAT-S2 (odyssey sibling): clearGraphCache must be paired with
    // clearTemporalFactsCache on project switch to prevent cross-project contamination.
    runDynamicSubsystemReset(
      () => import("@/lib/novel/context-engine"),
      "context-engine",
      (mod) => mod.clearTemporalFactsCache(),
      "clearTemporalFactsCache",
    ),
    runDynamicSubsystemReset(
      () => import("@/lib/project-file-sync"),
      "project-file-sync",
      (mod) => mod.stopProjectFileSync(),
      "stopProjectFileSync",
    ),
    runDynamicSubsystemReset(
      () => import("@/lib/mcp/pipeline-tasks"),
      "pipeline-tasks",
      (mod) => mod.resetPipelineTasks(),
      "resetPipelineTasks",
    ),
    runDynamicSubsystemReset(
      () => import("@/lib/mcp/real-connector"),
      "real-connector",
      (mod) => mod.closeAllPooledMcpConnectors(),
      "closeAllPooledMcpConnectors",
    ),
    runDynamicSubsystemReset(
      () => import("@/lib/agent/tools/outline-list-helpers"),
      "outline-list-helpers",
      (mod) => mod.clearOutlineFrontmatterCache(),
      "clearOutlineFrontmatterCache",
    ),
    runDynamicSubsystemResetGroup(
      () => import("@/lib/novel/review"),
      "novel-review",
      [
        {
          run: (mod) => mod.clearOpenKbLinterCache(),
          label: "clearOpenKbLinterCache",
        },
        {
          run: (mod) => mod.flushClosureTelemetry(),
          label: "flushClosureTelemetry",
        },
      ],
    ),
  ])

  if (results.every(Boolean)) {
    clearProjectSessionActive()
  } else {
    markProjectSessionActive()
  }
}
