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
import { redactLogText, toErrorMessage } from "@/lib/utils"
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
  inspectContext: async (request) => (await import("./context-inspection")).inspectContext(request),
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

/**
 * 处理一条桥请求。除 `handleStateRequest` 的写入分支外全部只读。
 *
 * @throws 不会抛出——所有异常都转成 `{ok:false, error}`。
 */
export async function handleStateRequest(
  payload: StateRequestPayload,
  deps: StateBridgeDeps = defaultDeps,
): Promise<StateResponse> {
  try {
    if (!payload || typeof payload.id !== "string" || payload.id.length === 0) {
      return { ok: false, error: "请求缺少 id" }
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
    return await dispatchStateRequest(payload, deps, defaultDeps.listDrafts!)
  } catch (error) {
    return { ok: false, error: toErrorMessage(error) }
  }
}

/**
 * 安装状态桥监听器。应用启动时调用一次，返回卸载函数。
 */
export async function installStateBridge(): Promise<UnlistenFn> {
  const unlisten = await listen<StateRequestPayload>(STATE_REQUEST_EVENT, (event) => {
    void (async () => {
      const payload = event.payload
      const response = await handleStateRequest(payload)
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
    removeUnloadListeners?.()
    unlisten()
  }
}
