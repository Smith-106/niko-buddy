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

import { invoke } from "@tauri-apps/api/core"
import { listen, type UnlistenFn } from "@tauri-apps/api/event"

import { STATE_REQUEST_EVENT, type StateRequestPayload } from "./state-bridge-types"

let stateBridgeModulePromise: Promise<typeof import("./state-bridge")> | null = null

function loadStateBridgeModule(): Promise<typeof import("./state-bridge")> {
  if (!stateBridgeModulePromise) {
    stateBridgeModulePromise = import("./state-bridge")
  }
  return stateBridgeModulePromise
}

/**
 * 安装状态桥监听器。应用启动时调用一次，返回卸载函数。
 */
export async function installStateBridge(): Promise<UnlistenFn> {
  return listen<StateRequestPayload>(STATE_REQUEST_EVENT, async (event) => {
    const payload = event.payload
    const { handleStateRequest } = await loadStateBridgeModule()
    const response = await handleStateRequest(payload)
    try {
      // 命令名写成字面量，不抽常量：`ipc-surface-contract.spec.ts` 对账只认调用点字面量。
      await invoke("mcp_state_respond", {
        id: payload?.id ?? "",
        ok: response.ok,
        value: response.value ?? null,
        error: response.error ?? null,
      })
    } catch (error) {
      console.error("[mcp-state-bridge] 回传响应失败", error)
    }
  })
}
