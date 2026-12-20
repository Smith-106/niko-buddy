// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

import { useSyncExternalStore } from "react"
import { toErrorMessage } from "@/lib/utils"

/** Error name thrown when a remote LLM request is short-circuited due to confirmed offline status. */
export const NETWORK_OFFLINE_ERROR_NAME = "NetworkOfflineError"

/**
 * 判断目标 URL 是否指向本机回环地址（如本地 Ollama、本地代理或回环 MCP）。
 * 离线时仅短路远端云端请求，本机回环服务应继续正常放行。
 */
export function isLocalLoopbackUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim()
  if (!trimmed) return false
  if (typeof URL.canParse === "function" && !URL.canParse(trimmed)) {
    return false
  }
  try {
    const parsed = new URL(trimmed)
    const host = parsed.hostname.toLowerCase()
    return (
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "::1" ||
      host === "[::1]" ||
      host.endsWith(".localhost")
    )
  } catch (err) {
    console.warn("[network-status] invalid endpoint URL while checking loopback:", toErrorMessage(err))
    return false
  }
}

/** 当前运行环境是否处于已确认的离线状态（`navigator.onLine === false`）。 */
export function isNetworkOffline(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === false
}

/** 当前是否在线（非浏览器环境默认视为在线，避免单测/Node 环境误报离线）。 */
export function isNetworkOnline(): boolean {
  return !isNetworkOffline()
}

/** 订阅浏览器 online / offline 事件，返回取消订阅函数。 */
export function subscribeNetworkStatus(listener: (online: boolean) => void): () => void {
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") {
    return () => {}
  }
  const onOnline = () => listener(true)
  const onOffline = () => listener(false)
  window.addEventListener("online", onOnline)
  window.addEventListener("offline", onOffline)
  return () => {
    window.removeEventListener("online", onOnline)
    window.removeEventListener("offline", onOffline)
  }
}

function subscribeOnlineStore(onStoreChange: () => void): () => void {
  return subscribeNetworkStatus(() => onStoreChange())
}

/** React Hook：响应式订阅当前网络在线状态。 */
export function useNetworkOnline(): boolean {
  return useSyncExternalStore(subscribeOnlineStore, isNetworkOnline, () => true)
}
