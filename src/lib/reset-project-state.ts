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
import { isTauri } from "@/lib/platform"
import {
  getActivityStorePort,
  getChatStorePort,
  getNovelHostPorts,
  getReviewStorePort,
  isNovelHostPortsRegistered,
  type NovelChatStatePort,
} from "@/lib/novel/host-port"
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

function resetBookAnalysisStore(): void {
  if (!isNovelHostPortsRegistered()) return
  const bookAnalysisStore = getNovelHostPorts().bookAnalysisStore
  if (!bookAnalysisStore || typeof bookAnalysisStore.getState !== "function") return

  const currentState = bookAnalysisStore.getState()
  if (typeof currentState?.reset === "function") {
    currentState.reset()
  }
}

export function resetProjectStores(): void {
  // 先执行同步重置回调（如摘除旧项目任务持久化订阅、取消 chat/outline-chat 流式批刷定时器并清空模块缓冲），
  // 再清空各 store，避免防抖落盘覆写磁盘状态或旧项目在途流式内容延迟刷入新项目（REV2-024）。
  runRegisteredProjectResetCallbacks()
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
      novelReviewEntries: [],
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
  // 先执行同步重置回调与各 store 清空，再并发清理后台子系统。
  resetProjectStores()

  // 冷启动首次打开项目且尚未有任何活跃项目或后台子系统时，消费一次性跳过资格（0 模块加载、0 IPC）。
  if (consumeColdStartResetSkip()) {
    return
  }

  // 并发执行全部后台子系统清理，消除串行等待瓶颈；任一失败则保留活跃态以供下次重试。
  const cleanupTasks: Promise<boolean>[] = [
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
      () => import("@/lib/novel/context"),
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
  ]

  // Tauri 桌面环境下同步停止旧项目 Rust 后台调度器与 ACP 子进程会话（均经 invokeTyped 幂等清理）。
  if (isTauri()) {
    cleanupTasks.push(
      runDynamicSubsystemReset(
        () => import("@/commands/sync"),
        "sync-scheduler",
        async (mod) => {
          await mod.syncSchedulerStopCommand()
        },
        "syncSchedulerStopCommand",
      ),
      runDynamicSubsystemReset(
        () => import("@/lib/antigravity-acp-client"),
        "antigravity-acp-client",
        (mod) => mod.disconnectAntigravityAcp(),
        "disconnectAntigravityAcp",
      ),
    )
  }

  const results = await Promise.all(cleanupTasks)

  if (results.every(Boolean)) {
    clearProjectSessionActive()
  } else {
    markProjectSessionActive()
  }
}
