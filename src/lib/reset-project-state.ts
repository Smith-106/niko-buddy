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
import { runRegisteredProjectResetCallbacks } from "@/lib/project-reset-registry"
import {
  getActivityStorePort,
  getChatStorePort,
  getReviewStorePort,
} from "@/lib/novel/host-port"
// clearTemporalFactsCache 经函数内动态 import（与本文件其他 background
// subsystem 一致）：context-engine 是巨型模块，静态 import 会把它的传递闭包
// （llm-client/wiki-store/graph-adapter/projection-status-ledger…）拉进本模块
// 的加载图，全量并发下冷 transform 可击穿测试超时；生产侧延迟到 reset 执行时
// 才加载（reset 本就是项目切换时的后台动作，无首屏成本）。

export function resetProjectStores(): void {
  runWithAutoSaveSuspended(() => {
    getChatStorePort().setState({
      conversations: [],
      messages: [],
      activeConversationId: null,
      mode: "chat",
      ingestSource: null,
      streamingContents: {},
    })

    getReviewStorePort().setState({
      items: [],
    })

    getActivityStorePort().setState({
      items: [],
    })
  })
}

export async function resetProjectState(): Promise<void> {
  resetProjectStores()

  const [ingestQueueMod, dedupQueueMod, graphMod, fileSyncMod, scheduledImportMod] = await Promise.allSettled([
    import("@/lib/ingest-queue"),
    import("@/lib/dedup-queue"),
    import("@/lib/graph-relevance"),
    import("@/lib/project-file-sync"),
    import("@/lib/scheduled-import"),
  ])

  if (scheduledImportMod.status === "fulfilled") {
    try {
      scheduledImportMod.value.stopScheduledImport()
    } catch (err) {
      console.warn("[Reset Project State] stopScheduledImport failed:", err)
    }
  } else {
    console.warn("[Reset Project State] Failed to load scheduled-import:", scheduledImportMod.reason)
  }

  if (ingestQueueMod.status === "fulfilled") {
    try {
      // Flush active ingest work to disk before the next project restores its own queue.
      await ingestQueueMod.value.pauseQueue()
    } catch (err) {
      console.warn("[Reset Project State] pauseQueue failed:", err)
    }
  } else {
    console.warn("[Reset Project State] Failed to load ingest-queue:", ingestQueueMod.reason)
  }

  if (dedupQueueMod.status === "fulfilled") {
    try {
      await dedupQueueMod.value.pauseQueue()
    } catch (err) {
      console.warn("[Reset Project State] dedup pauseQueue failed:", err)
    }
  } else {
    console.warn("[Reset Project State] Failed to load dedup-queue:", dedupQueueMod.reason)
  }

  if (graphMod.status === "fulfilled") {
    try {
      graphMod.value.clearGraphCache()
    } catch (err) {
      console.warn("[Reset Project State] clearGraphCache failed:", err)
    }
  } else {
    console.warn("[Reset Project State] Failed to load graph-relevance:", graphMod.reason)
  }

  // PAT-S2 (odyssey sibling): clearGraphCache must be paired with
  // clearTemporalFactsCache on project switch. temporalFactsCache is a
  // module-level Map keyed by project path; without this clear, the previous
  // project's folded canon facts linger and are re-injected when the user
  // switches back to that project (cross-project contamination). No
  // projectPath is available here (switch context), so clear the whole cache.
  try {
    const { clearTemporalFactsCache } = await import("@/lib/novel/context-engine")
    clearTemporalFactsCache()
  } catch (err) {
    console.warn("[Reset Project State] clearTemporalFactsCache failed:", err)
  }

  if (fileSyncMod.status === "fulfilled") {
    try {
      await fileSyncMod.value.stopProjectFileSync()
    } catch (err) {
      console.warn("[Reset Project State] stopProjectFileSync failed:", err)
    }
  } else {
    console.warn("[Reset Project State] Failed to load project-file-sync:", fileSyncMod.reason)
  }

  runRegisteredProjectResetCallbacks()
}
