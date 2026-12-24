// SPDX-License-Identifier: GPL-3.0-only

import { invokeTyped } from "@/lib/tauri-ipc-contracts.generated"
import { toLockState, type LockState } from "@/lib/app-lock/lock-client"
import { logger, toErrorMessage } from "@/lib/utils"

/** 闲置自动锁屏时长（分钟）在 localStorage 中的存储键。 */
const APP_LOCK_IDLE_STORAGE_KEY = "niko.appLock.idleMinutes"

/** 触发主动/闲置立即锁屏的自定义窗口事件名。 */
export const APP_LOCK_NOW_EVENT = "niko:app-lock-now"

/** 闲置自动锁屏配置变更通知事件名（用于已挂载监听器立即重武装定时器）。 */
const APP_LOCK_IDLE_CONFIG_CHANGED_EVENT = "niko:app-lock-idle-config-changed"

/** 应用锁状态变更通知事件名（用于设置页与全屏遮罩层实时同步状态）。 */
export const APP_LOCK_STATE_CHANGED_EVENT = "niko:app-lock-state-changed"

/** 允许的闲置锁屏分钟档位：`0` 表示关闭。 */
export const APP_LOCK_IDLE_OPTIONS = [0, 5, 15, 30] as const

export type AppLockIdleMinutes = (typeof APP_LOCK_IDLE_OPTIONS)[number]

const ACTIVITY_EVENTS = ["pointerdown", "keydown", "wheel"] as const
const DEFAULT_THROTTLE_MS = 1000
const MS_PER_MINUTE = 60_000

/** 将任意输入归一为受支持的闲置分钟档位，未知或非法值安全回退为 `0`（关闭）。 */
export function normalizeAppLockIdleMinutes(raw: unknown): AppLockIdleMinutes {
  const num = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw.trim()) : Number.NaN
  for (const option of APP_LOCK_IDLE_OPTIONS) {
    if (num === option) return option
  }
  return 0
}

/** 读取已保存的闲置自动锁屏分钟数（默认 `0` 表示关闭，保持向后兼容）。 */
export function getAppLockIdleMinutes(): AppLockIdleMinutes {
  if (typeof localStorage === "undefined") return 0
  try {
    return normalizeAppLockIdleMinutes(localStorage.getItem(APP_LOCK_IDLE_STORAGE_KEY))
  } catch (err) {
    logger.warn("AppLockIdle", "failed to read idle lock minutes from localStorage", {
      error: toErrorMessage(err),
    })
    return 0
  }
}

/** 写入闲置自动锁屏分钟数，并通知运行中监听器立即重新计算超时定时器。 */
export function setAppLockIdleMinutes(minutes: AppLockIdleMinutes): AppLockIdleMinutes {
  const normalized = normalizeAppLockIdleMinutes(minutes)
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.setItem(APP_LOCK_IDLE_STORAGE_KEY, String(normalized))
    } catch (err) {
      logger.warn("AppLockIdle", "failed to persist idle lock minutes to localStorage", {
        error: toErrorMessage(err),
      })
    }
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(
      new CustomEvent<AppLockIdleMinutes>(APP_LOCK_IDLE_CONFIG_CHANGED_EVENT, {
        detail: normalized,
      }),
    )
  }
  return normalized
}

/** 向当前窗口派发主动立即锁屏事件（由 `AppLockOverlay` 接管执行后端锁屏并切回遮罩）。 */
export function dispatchAppLockNow(): void {
  if (typeof window === "undefined") return
  window.dispatchEvent(new CustomEvent(APP_LOCK_NOW_EVENT))
}

/** 广播应用锁状态变更，供设置页与遮罩层保持同步。 */
export function notifyAppLockStateChanged(state: LockState): void {
  if (typeof window === "undefined") return
  window.dispatchEvent(
    new CustomEvent<LockState>(APP_LOCK_STATE_CHANGED_EVENT, {
      detail: state,
    }),
  )
}

/** 调用 Rust `app_lock_lock_now` 命令将当前进程切回锁定态。 */
export async function lockAppNow(): Promise<LockState> {
  return toLockState(await invokeTyped("app_lock_lock_now"))
}

export interface AppLockIdleMonitorOptions {
  /** 动态获取当前闲置锁屏分钟数（返回 `<= 0` 表示关闭）。 */
  getIdleMinutes: () => number
  /** 超时到达时的回调（调用前已自动清理定时器与事件监听器）。 */
  onIdleLock: () => void
  /** 用户活动事件的节流时间窗（毫秒），默认 `1000`。 */
  throttleMs?: number
  /** 可选自定义事件监听目标（默认全局 `window`）。 */
  target?: Pick<Window, "addEventListener" | "removeEventListener">
}

/**
 * 启动应用锁闲置超时监听器：
 * 节流监听 `pointerdown` / `keydown` / `wheel` 与配置变更事件，
 * 超时到达时自动清理定时器和监听器并触发 `onIdleLock`。
 */
export function startAppLockIdleMonitor(options: AppLockIdleMonitorOptions): () => void {
  const target = options.target ?? (typeof window !== "undefined" ? window : null)
  if (!target) {
    return () => undefined
  }

  const throttleMs = Math.max(0, options.throttleMs ?? DEFAULT_THROTTLE_MS)
  const docTarget = typeof document !== "undefined" ? document : null
  let disposed = false
  let timerId: ReturnType<typeof setTimeout> | null = null
  let lastResetAt = Date.now()
  let lastActivityAt = lastResetAt

  const clearTimer = () => {
    if (timerId !== null) {
      clearTimeout(timerId)
      timerId = null
    }
  }

  const stop = () => {
    if (disposed) return
    disposed = true
    clearTimer()
    for (const eventName of ACTIVITY_EVENTS) {
      target.removeEventListener(eventName, handleActivity)
    }
    target.removeEventListener(APP_LOCK_IDLE_CONFIG_CHANGED_EVENT, handleConfigChanged)
    target.removeEventListener("focus", handleWakeCheck)
    docTarget?.removeEventListener("visibilitychange", handleVisibilityChange)
  }

  const armTimerWithDelay = (delayMs: number) => {
    clearTimer()
    if (disposed) return
    timerId = setTimeout(() => {
      timerId = null
      if (disposed) return
      stop()
      options.onIdleLock()
    }, Math.max(0, delayMs))
  }

  const armTimer = () => {
    clearTimer()
    if (disposed) return
    const minutes = options.getIdleMinutes()
    if (!Number.isFinite(minutes) || minutes <= 0) return
    armTimerWithDelay(Math.round(minutes * MS_PER_MINUTE))
  }

  const handleWakeCheck = () => {
    if (disposed) return
    const minutes = options.getIdleMinutes()
    if (!Number.isFinite(minutes) || minutes <= 0) return
    const timeoutMs = Math.round(minutes * MS_PER_MINUTE)
    const elapsed = Date.now() - lastActivityAt
    if (elapsed >= timeoutMs) {
      stop()
      options.onIdleLock()
      return
    }
    armTimerWithDelay(timeoutMs - elapsed)
  }

  const handleVisibilityChange = () => {
    if (docTarget && docTarget.visibilityState === "hidden") return
    handleWakeCheck()
  }

  const handleActivity = () => {
    if (disposed) return
    const now = Date.now()
    if (now - lastResetAt < throttleMs) return
    lastResetAt = now
    lastActivityAt = now
    armTimer()
  }

  const handleConfigChanged = () => {
    if (disposed) return
    const now = Date.now()
    lastResetAt = now
    lastActivityAt = now
    armTimer()
  }

  for (const eventName of ACTIVITY_EVENTS) {
    target.addEventListener(eventName, handleActivity, { passive: true })
  }
  target.addEventListener(APP_LOCK_IDLE_CONFIG_CHANGED_EVENT, handleConfigChanged)
  target.addEventListener("focus", handleWakeCheck)
  docTarget?.addEventListener("visibilitychange", handleVisibilityChange)
  armTimer()

  return stop
}
