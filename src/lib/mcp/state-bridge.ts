/**
 * Rust ⇄ WebView 状态桥（方案 d23eb1df P0 只读 / P1 增加单键写入）。
 *
 * 拆分架构：
 * - `state-bridge-types.ts`：公共类型、常量、`StateBridgeDeps` 与共享正则。
 * - `state-bridge-rules.ts`：`rules-get` 只读规则快照聚合器。
 * - `state-bridge-ops.ts`：章节选择、草稿元数据、大纲写入与内部只读辅助。
 * - `state-bridge-handlers.ts`：`handleStateRequest` 分组请求路由器。
 * - 本文件：`defaultDeps`、`handleStateRequest`、`installStateBridge` 入口与显式具名重导出。
 */

import { invokeTyped } from "@/lib/tauri-ipc-contracts.generated"
import { listen, type UnlistenFn } from "@tauri-apps/api/event"
import { isTauri } from "@/lib/platform"

import { readFile } from "@/commands/fs"
import { listChapterDrafts, readChapterDraftById } from "@/lib/novel/chapter"
import { listScopeFiles } from "@/lib/novel/tools"
import { loadNovelSessionStatus } from "@/lib/novel/control-plane"
import { logger, redactLogText, toErrorMessage } from "@/lib/utils"
import { getWikiStorePort } from "@/lib/novel/host-port"

import {
  runKnowledgeList,
  runKnowledgeRead,
  runKnowledgeSearch,
  runWebReadPage,
  runWebSearch,
} from "./knowledge-web-tools"
import { resolveFormalPath, writeChapterDraft } from "./draft-actions"
import {
  getPipelineTask,
  startDirectorAdvanceTask,
  startOutlineGenerationTask,
  startPipelineBatch,
  startPipelineTask,
} from "./pipeline-tasks"
import { SETTINGS_BY_KEY } from "./settings-catalog"
import { getWriter } from "./settings-writers"
import { dispatchStateRequest } from "./state-bridge-handlers"
import {
  readLocalStorage,
  selectChapter,
  upsertCharacterEntityFromParams,
} from "./state-bridge-ops"
import {
  BRIDGE_READY_SIGNAL_ID,
  BRIDGE_UNLOADING_SIGNAL_ID,
  DEFAULT_CHAPTER_LIMIT,
  MAX_CHAPTER_LIMIT,
  MAX_MECHANICAL_GATE_TEXT_CHARS,
  MAX_OUTLINE_WRITE_CHARS,
  PROJECT_DRIFT_ERROR_PREFIX,
  PROJECT_DRIFT_EXEMPT_OPS,
  RULES_SECTIONS,
  STATE_REQUEST_EVENT,
  checkExpectedProjectDrift,
  type RulesSection,
  type StateBridgeDeps,
  type StateOp,
  type StateRequestPayload,
  type StateResponse,
} from "./state-bridge-types"

export {
  DEFAULT_CHAPTER_LIMIT,
  MAX_CHAPTER_LIMIT,
  MAX_MECHANICAL_GATE_TEXT_CHARS,
  MAX_OUTLINE_WRITE_CHARS,
  PROJECT_DRIFT_ERROR_PREFIX,
  PROJECT_DRIFT_EXEMPT_OPS,
  RULES_SECTIONS,
  STATE_REQUEST_EVENT,
  checkExpectedProjectDrift,
  selectChapter,
  type RulesSection,
  type StateBridgeDeps,
  type StateOp,
  type StateRequestPayload,
  type StateResponse,
}

const defaultDeps: StateBridgeDeps = {
  readProjectPath: () => getWikiStorePort().getState().project?.path ?? "",
  loadStatus: (projectPath) => loadNovelSessionStatus(projectPath),
  listChapters: (projectPath) => listScopeFiles(projectPath, "chapters"),
  readFileText: (path) => readFile(path),
  readSetting: (key) => {
    const writer = getWriter(key)
    if (writer) return writer.read()
    const entry = SETTINGS_BY_KEY.get(key)
    return entry?.storage === "localStorage" ? readLocalStorage(key) : null
  },
  startPipeline: (params) => startPipelineTask(params),
  startPipelineBatch: (params) => startPipelineBatch(params),
  startDirectorAdvance: (params) => startDirectorAdvanceTask(params),
  startOutlineGeneration: (params) => startOutlineGenerationTask(params),
  upsertCharacter: (projectPath, params) => upsertCharacterEntityFromParams(projectPath, params),
  readPipeline: (taskId) => getPipelineTask(taskId),
  writeChapterDraft: (projectPath, params) => writeChapterDraft(projectPath, params),
  onDraftWritten: () => getWikiStorePort().getState().bumpDataVersion(),
  listDrafts: (projectPath) => listChapterDrafts(projectPath),
  readDraft: (projectPath, draftId) => readChapterDraftById(projectPath, draftId),
  resolveFormalPath: (projectPath, params) => resolveFormalPath(projectPath, params),
  knowledgeSearch: (projectPath, params) =>
    runKnowledgeSearch(projectPath, params, { readFileText: readFile }),
  knowledgeList: (projectPath, params) =>
    runKnowledgeList(projectPath, params, { readFileText: readFile }),
  knowledgeRead: (projectPath, params) =>
    runKnowledgeRead(projectPath, params, { readFileText: readFile }),
  webSearch: (params) => runWebSearch(params),
  webReadPage: (params) => runWebReadPage(params),
  writeSetting: (key, value) => {
    const writer = getWriter(key)
    if (!writer) {
      throw new Error(`${key} 没有注册写入器，拒绝写入`)
    }
    return writer.write(value)
  },
  recordPipelineTelemetry: async (projectPath, input) => {
    const { recordPipelineTelemetryEvent } = await import("@/lib/novel/telemetry")
    return recordPipelineTelemetryEvent(projectPath, input)
  },
}

interface StateCancelPayload {
  id: string
  op?: string
  reason?: string
}

const inFlightControllers = new Map<string, AbortController>()
let activeCancelListenerCount = 0
let lazyCancelUnlistenPromise: Promise<UnlistenFn> | null = null

function buildCancelError(reason?: string): Error {
  const detail = typeof reason === "string" && reason.trim() ? `: ${reason.trim()}` : ""
  return new Error(`请求已取消（state-bridge-cancel${detail}）`)
}

function cancelInFlightStateRequest(payload: StateCancelPayload | null | undefined): boolean {
  if (!payload || typeof payload.id !== "string" || payload.id.length === 0) return false
  const controller = inFlightControllers.get(payload.id)
  if (!controller || controller.signal.aborted) return false
  const reason = typeof payload.reason === "string" && payload.reason.trim() ? payload.reason.trim() : "cancelled"
  logger.warn("mcp-state-bridge", "收到 state-bridge-cancel 取消信号，中止在途任务", {
    id: payload.id,
    ...(payload.op ? { op: payload.op } : {}),
    reason,
  })
  controller.abort(buildCancelError(reason))
  return true
}

function ensureLazyCancelListener(): void {
  if (!isTauri() || activeCancelListenerCount > 0 || lazyCancelUnlistenPromise) return
  // 事件名字面量供 scripts/check-consistency.mjs events/listen-has-emitter 静态校验
  lazyCancelUnlistenPromise = listen<StateCancelPayload>("state-bridge-cancel", (event) => {
    cancelInFlightStateRequest(event.payload)
  }).catch((error) => {
    lazyCancelUnlistenPromise = null
    logger.warn("mcp-state-bridge", "懒挂载 state-bridge-cancel 监听失败", {
      error: redactLogText(toErrorMessage(error)),
    })
    return () => {}
  })
}

function linkExternalAbortSignal(external: AbortSignal | undefined, controller: AbortController): () => void {
  if (!external) return () => {}
  if (external.aborted) {
    controller.abort(external.reason instanceof Error ? external.reason : buildCancelError())
    return () => {}
  }
  const onAbort = () => {
    controller.abort(external.reason instanceof Error ? external.reason : buildCancelError())
  }
  external.addEventListener("abort", onAbort, { once: true })
  return () => external.removeEventListener("abort", onAbort)
}

function raceWithAbortSignal<T>(task: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(signal.reason instanceof Error ? signal.reason : buildCancelError())
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(signal.reason instanceof Error ? signal.reason : buildCancelError())
    }
    signal.addEventListener("abort", onAbort, { once: true })
    task.then(
      (value) => {
        signal.removeEventListener("abort", onAbort)
        resolve(value)
      },
      (err) => {
        signal.removeEventListener("abort", onAbort)
        reject(err)
      },
    )
  })
}

async function handleStateRequestWithController(
  payload: StateRequestPayload,
  deps: StateBridgeDeps,
  controller: AbortController,
): Promise<StateResponse> {
  const hasId = Boolean(payload && typeof payload.id === "string" && payload.id.length > 0)
  if (hasId) {
    ensureLazyCancelListener()
    inFlightControllers.set(payload.id, controller)
  }
  try {
    if (!hasId) {
      return { ok: false, error: "请求缺少 id" }
    }
    if (controller.signal.aborted) {
      return { ok: false, error: toErrorMessage(controller.signal.reason ?? buildCancelError()) }
    }
    if (payload.op === "project") {
      const projectPath = (deps.readProjectPath() ?? "").trim()
      if (!projectPath) {
        return { ok: false, error: "未打开项目：请先在应用中打开一个项目" }
      }
      return { ok: true, value: { projectPath } }
    }
    const expectedProjectPath =
      typeof payload.expectedProjectPath === "string" ? payload.expectedProjectPath.trim() : ""
    if (expectedProjectPath.length > 0 && !PROJECT_DRIFT_EXEMPT_OPS.has(payload.op)) {
      const driftError = checkExpectedProjectDrift(deps.readProjectPath(), expectedProjectPath)
      if (driftError) {
        return { ok: false, error: driftError }
      }
    }
    return await raceWithAbortSignal(
      dispatchStateRequest(payload, deps, defaultDeps.listDrafts!),
      controller.signal,
    )
  } catch (error) {
    return { ok: false, error: toErrorMessage(error) }
  } finally {
    if (hasId && inFlightControllers.get(payload.id) === controller) {
      inFlightControllers.delete(payload.id)
    }
  }
}

/**
 * 处理一条桥请求。除 `handleStateRequest` 的写入分支外全部只读。
 *
 * @throws 不会抛出——所有异常都转成 `{ok:false, error}`。
 */
export async function handleStateRequest(
  payload: StateRequestPayload,
  deps: StateBridgeDeps = defaultDeps,
  signal?: AbortSignal,
): Promise<StateResponse> {
  const controller = new AbortController()
  const unlink = linkExternalAbortSignal(signal, controller)
  try {
    return await handleStateRequestWithController(payload, deps, controller)
  } finally {
    unlink()
  }
}

/**
 * 安装状态桥监听器。应用启动时调用一次，返回卸载函数。
 */
export async function installStateBridge(): Promise<UnlistenFn> {
  const ownedControllers = new Set<AbortController>()
  const unlisten = await listen<StateRequestPayload>(STATE_REQUEST_EVENT, (event) => {
    void (async () => {
      const payload = event.payload
      const controller = new AbortController()
      ownedControllers.add(controller)
      let response: StateResponse
      try {
        response = await handleStateRequestWithController(payload, defaultDeps, controller)
      } finally {
        ownedControllers.delete(controller)
      }
      // Issue #215-1：已被 Rust `state-bridge-cancel` 中止的在途任务不再回传僵尸响应。
      if (controller.signal.aborted) {
        return
      }
      try {
        // 命令名写成字面量，不抽常量：`ipc-surface-contract.spec.ts` 对账只认调用点字面量。
        await invokeTyped("mcp_state_respond", {
          id: payload?.id ?? "",
          ok: response.ok,
          value: response.value ?? null,
          error: response.error ?? null,
        })
      } catch (error) {
        console.error("[mcp-state-bridge] 回传响应失败", redactLogText(toErrorMessage(error)))
      }
    })()
  })
  const unlistenCancel = await listen<StateCancelPayload>("state-bridge-cancel", (event) => {
    cancelInFlightStateRequest(event.payload)
  })
  activeCancelListenerCount += 1
  let removeUnloadListeners: (() => void) | null = null
  if (isTauri()) {
    const emitSignal = (id: string): void => {
      void Promise.resolve(
        invokeTyped("mcp_state_respond", { id, ok: true, value: null, error: null }),
      ).catch((error) => {
        console.warn("[mcp-state-bridge] 生命周期信号回传异常", redactLogText(toErrorMessage(error)))
      })
    }
    emitSignal(BRIDGE_READY_SIGNAL_ID)
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      let unloadSent = false
      const onUnload = (): void => {
        if (unloadSent) return
        unloadSent = true
        emitSignal(BRIDGE_UNLOADING_SIGNAL_ID)
      }
      window.addEventListener("beforeunload", onUnload, { once: true })
      window.addEventListener("pagehide", onUnload, { once: true })
      removeUnloadListeners = () => {
        if (typeof window.removeEventListener === "function") {
          window.removeEventListener("beforeunload", onUnload)
          window.removeEventListener("pagehide", onUnload)
        }
      }
    }
  }
  return () => {
    activeCancelListenerCount = Math.max(0, activeCancelListenerCount - 1)
    for (const controller of ownedControllers) {
      if (!controller.signal.aborted) {
        controller.abort(buildCancelError("bridge_unmounted"))
      }
    }
    ownedControllers.clear()
    removeUnloadListeners?.()
    unlistenCancel?.()
    unlisten()
  }
}
