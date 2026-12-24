// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * MCP 状态桥冷启动轻量引导器（AUD-P01）。
 *
 * 仅静态依赖 Tauri IPC 与纯类型/事件名常量，避免启动路径静态拉起 `state-bridge`
 * 及其下游的整张 `pipeline-tasks` / `novel` 运行时模块图；首次收到 Rust MCP 请求时
 * 再按需动态加载完整处理器。
 */

import { invokeTyped } from "@/lib/tauri-ipc-contracts.generated"
import { listen, type UnlistenFn } from "@tauri-apps/api/event"
import { isTauri } from "@/lib/platform"

import { getWikiStorePort } from "@/lib/novel/host-port"
import { redactLogText } from "@/lib/redact-log-text"

import {
  BRIDGE_READY_SIGNAL_ID,
  BRIDGE_UNLOADING_SIGNAL_ID,
  PROJECT_DRIFT_EXEMPT_OPS,
  STATE_REQUEST_EVENT,
  checkExpectedProjectDrift,
  type StateRequestPayload,
  type StateResponse,
} from "./state-bridge-types"

let stateBridgeModulePromise: Promise<typeof import("./state-bridge")> | null = null

function loadStateBridgeModule(): Promise<typeof import("./state-bridge")> {
  if (!stateBridgeModulePromise) {
    stateBridgeModulePromise = import("./state-bridge").catch((error) => {
      // 清除失败缓存，避免瞬时导入异常永久锁死状态桥。
      stateBridgeModulePromise = null
      throw error
    })
  }
  return stateBridgeModulePromise
}

/** 格式化并脱敏引导期异常：复用零依赖叶子脱敏器，维持冷启动隔离（AUD-P01 / CWE-532）。 */
function formatBootstrapError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return redactLogText(message)
}

function tryHandleFastPath(payload: StateRequestPayload): StateResponse | null {
  if (!payload || typeof payload.id !== "string" || payload.id.length === 0) {
    return { ok: false, error: "请求缺少 id" }
  }
  if (payload.op === "project") {
    try {
      const projectPath = getWikiStorePort().getState().project?.path ?? ""
      if (!projectPath || projectPath.trim() === "") {
        return { ok: false, error: "未打开项目：请先在应用中打开一个项目" }
      }
      return { ok: true, value: { projectPath } }
    } catch (error) {
      return { ok: false, error: formatBootstrapError(error) }
    }
  }
  const expectedProjectPath =
    typeof payload.expectedProjectPath === "string" ? payload.expectedProjectPath.trim() : ""
  if (expectedProjectPath.length > 0 && !PROJECT_DRIFT_EXEMPT_OPS.has(payload.op)) {
    try {
      const driftError = checkExpectedProjectDrift(
        getWikiStorePort().getState().project?.path,
        expectedProjectPath,
      )
      if (driftError) {
        return { ok: false, error: driftError }
      }
    } catch (error) {
      return { ok: false, error: formatBootstrapError(error) }
    }
  }
  return null
}

function emitBridgeLifecycleSignal(signalId: string): void {
  void Promise.resolve(
    invokeTyped("mcp_state_respond", {
      id: signalId,
      ok: true,
      value: null,
      error: null,
    }),
  ).catch((error) => {
    console.warn("[mcp-state-bridge] 生命周期信号回传跳过", formatBootstrapError(error))
  })
}

/**
 * 安装状态桥监听器。应用启动时调用一次，返回卸载函数。
 */
export async function installStateBridge(): Promise<UnlistenFn> {
  const unlisten = await listen<StateRequestPayload>(STATE_REQUEST_EVENT, (event) => {
    void (async () => {
      const payload = event.payload
      let response: StateResponse
      const fastResponse = tryHandleFastPath(payload)
      if (fastResponse !== null) {
        response = fastResponse
      } else {
        try {
          const { handleStateRequest } = await loadStateBridgeModule()
          response = await handleStateRequest(payload)
        } catch (error) {
          response = { ok: false, error: formatBootstrapError(error) }
        }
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
        console.error("[mcp-state-bridge] 回传响应失败", formatBootstrapError(error))
      }
    })()
  })

  let removeUnloadListeners: (() => void) | null = null
  if (isTauri()) {
    emitBridgeLifecycleSignal(BRIDGE_READY_SIGNAL_ID)
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      let unloadSent = false
      const onUnload = (): void => {
        if (unloadSent) return
        unloadSent = true
        emitBridgeLifecycleSignal(BRIDGE_UNLOADING_SIGNAL_ID)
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
