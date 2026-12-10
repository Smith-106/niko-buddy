// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from "react"
import { isTauri } from "@/lib/platform"
import { runLifecycleFlushes } from "@/lib/lifecycle-flush"
import { logger, toErrorMessage } from "@/lib/utils"
import { safeUnlisten } from "@/lib/safe-unlisten"

export interface CloseRequestedEventLike {
  preventDefault: () => void
}

export interface ClosableWindowHandle {
  onCloseRequested: (
    handler: (event: CloseRequestedEventLike) => void | Promise<void>,
  ) => Promise<() => void> | (() => void)
  close: () => Promise<void>
}

export interface UnsavedCloseGuardOptions {
  hasUnsavedChanges: boolean
  /** 测试或自定义环境注入：覆盖默认 Tauri 运行时判断 */
  isTauriEnv?: () => boolean
  /** 测试注入：模拟或替代 `@tauri-apps/api/window` 的当前窗口句柄 */
  getWindow?: () => Promise<ClosableWindowHandle> | ClosableWindowHandle
  /** 确认退出后执行的可选收尾回调 */
  onConfirmClose?: () => void | Promise<void>
}

export interface UnsavedCloseGuardState {
  closeConfirmOpen: boolean
  requestClose: () => Promise<void>
  cancelClose: () => void
  confirmClose: () => Promise<void>
}

// ── 纯内存跨组件脏标记注册表（供 WikiEditor 与 AppLayout 无侵入同步） ──

const dirtySources = new Set<string>()
const registryListeners = new Set<() => void>()
let registryDirtySnapshot = false

function syncDomDirtySignal(dirty: boolean): void {
  if (typeof document === "undefined" || !document.body) return
  if (dirty) {
    document.body.dataset.unsavedChanges = "true"
  } else {
    delete document.body.dataset.unsavedChanges
  }
}

function notifyRegistryIfChanged(): void {
  const next = dirtySources.size > 0
  if (next === registryDirtySnapshot) return
  registryDirtySnapshot = next
  syncDomDirtySignal(next)
  for (const listener of registryListeners) {
    listener()
  }
}

/** 登记或清除指定编辑实例的未保存脏状态，并同步 DOM 信号。 */
export function markEditorUnsaved(sourceId: string, dirty: boolean): void {
  if (!sourceId) return
  if (dirty) {
    dirtySources.add(sourceId)
  } else {
    dirtySources.delete(sourceId)
  }
  notifyRegistryIfChanged()
}

/** 清空所有已登记的未保存编辑状态（主要供单测隔离清理）。 */
export function clearAllEditorUnsaved(): void {
  dirtySources.clear()
  notifyRegistryIfChanged()
}

export function hasRegisteredUnsavedEdits(): boolean {
  return registryDirtySnapshot
}

function subscribeUnsavedRegistry(listener: () => void): () => void {
  registryListeners.add(listener)
  return () => {
    registryListeners.delete(listener)
  }
}

/** 订阅全局编辑器未保存注册表状态。 */
export function useUnsavedRegistryDirty(): boolean {
  return useSyncExternalStore(
    subscribeUnsavedRegistry,
    hasRegisteredUnsavedEdits,
    () => false,
  )
}

/** 为单个编辑器挂载实例提供隔离的脏状态标记与卸载/保存自动复位。 */
export function useEditorUnsavedSignal(dataVersion = 0): {
  markDirty: () => void
  markClean: () => void
} {
  const sourceId = useId()
  const prevVersionRef = useRef(dataVersion)

  useEffect(() => {
    if (dataVersion !== prevVersionRef.current) {
      prevVersionRef.current = dataVersion
      markEditorUnsaved(sourceId, false)
    }
  }, [dataVersion, sourceId])

  useEffect(() => {
    return () => {
      markEditorUnsaved(sourceId, false)
    }
  }, [sourceId])

  const markDirty = useCallback(() => {
    markEditorUnsaved(sourceId, true)
  }, [sourceId])

  const markClean = useCallback(() => {
    markEditorUnsaved(sourceId, false)
  }, [sourceId])

  return { markDirty, markClean }
}

async function resolveCurrentWindow(
  getWindow?: () => Promise<ClosableWindowHandle> | ClosableWindowHandle,
): Promise<ClosableWindowHandle> {
  if (getWindow) return getWindow()
  const { getCurrentWindow } = await import("@tauri-apps/api/window")
  return getCurrentWindow()
}

/**
 * 窗口退出未保存防丢保护 Hook：
 * - 浏览器环境监听 `beforeunload`，在 `hasUnsavedChanges` 为真时触发原生防丢拦截；
 * - Tauri 环境监听 `getCurrentWindow().onCloseRequested(...)`，拦截关闭并打开应用内确认弹窗；
 * - 非 Tauri / Vitest 环境下安全降级为空操作，同时支持注入 `getWindow` 开展确定性测试。
 */
export function useUnsavedCloseGuard({
  hasUnsavedChanges,
  isTauriEnv,
  getWindow,
  onConfirmClose,
}: UnsavedCloseGuardOptions): UnsavedCloseGuardState {
  const [closeConfirmOpen, setCloseConfirmOpen] = useState(false)
  const hasUnsavedRef = useRef(hasUnsavedChanges)
  hasUnsavedRef.current = hasUnsavedChanges
  const allowCloseRef = useRef(false)
  const flushedForCloseRef = useRef(false)
  const isTauriEnvRef = useRef(isTauriEnv)
  isTauriEnvRef.current = isTauriEnv
  const getWindowRef = useRef(getWindow)
  getWindowRef.current = getWindow
  const onConfirmCloseRef = useRef(onConfirmClose)
  onConfirmCloseRef.current = onConfirmClose

  useEffect(() => {
    if (hasUnsavedChanges) {
      allowCloseRef.current = false
      flushedForCloseRef.current = false
    } else {
      setCloseConfirmOpen(false)
    }
  }, [hasUnsavedChanges])

  useEffect(() => {
    if (typeof window === "undefined") return
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!hasUnsavedRef.current || allowCloseRef.current) return
      event.preventDefault()
      event.returnValue = ""
    }
    window.addEventListener("beforeunload", handleBeforeUnload)
    return () => {
      window.removeEventListener("beforeunload", handleBeforeUnload)
    }
  }, [])

  const hasCustomWindow = Boolean(getWindow)
  useEffect(() => {
    const runningInTauri = isTauriEnvRef.current ? isTauriEnvRef.current() : isTauri()
    if (!runningInTauri && !hasCustomWindow) return

    let disposed = false
    let unlisten: (() => void) | undefined

    void resolveCurrentWindow(getWindowRef.current)
      .then((win) =>
        win.onCloseRequested(async (event) => {
          if (allowCloseRef.current || !hasUnsavedRef.current) {
            if (allowCloseRef.current && flushedForCloseRef.current) {
              flushedForCloseRef.current = false
              return
            }
            const flushResult = await runLifecycleFlushes()
            if (!allowCloseRef.current && (flushResult.failed > 0 || flushResult.timedOut)) {
              logger.warn("UnsavedCloseGuard", "lifecycle flush incomplete on close; blocking window close", {
                failed: flushResult.failed,
                timedOut: flushResult.timedOut,
              })
              event.preventDefault()
              setCloseConfirmOpen(true)
              return
            }
            return
          }
          event.preventDefault()
          setCloseConfirmOpen(true)
        }),
      )
      .then((stop) => {
        if (disposed) {
          safeUnlisten(stop)
        } else {
          unlisten = stop
        }
      })
      .catch((err) => {
        /* 非桌面环境或测试窗口桩未就绪时安全降级 */
        logger.warn("UnsavedCloseGuard", "onCloseRequested registration degraded", {
          error: toErrorMessage(err),
        })
      })

    return () => {
      disposed = true
      safeUnlisten(unlisten)
    }
  }, [hasCustomWindow])

  const executeAllowedClose = useCallback(async () => {
    allowCloseRef.current = true
    flushedForCloseRef.current = true
    setCloseConfirmOpen(false)
    try {
      const [confirmResult] = await Promise.allSettled([
        Promise.resolve().then(() => onConfirmCloseRef.current?.()),
        runLifecycleFlushes(),
      ])
      if (confirmResult.status === "rejected") {
        throw confirmResult.reason
      }
      const runningInTauri = isTauriEnvRef.current ? isTauriEnvRef.current() : isTauri()
      if (runningInTauri || getWindowRef.current) {
        const win = await resolveCurrentWindow(getWindowRef.current)
        await win.close()
      }
    } catch (err) {
      logger.warn("UnsavedCloseGuard", "confirmClose failed, reverting allowClose guard", {
        error: toErrorMessage(err),
      })
      allowCloseRef.current = false
      flushedForCloseRef.current = false
    }
  }, [])

  const requestClose = useCallback(async () => {
    if (hasUnsavedRef.current && !allowCloseRef.current) {
      setCloseConfirmOpen(true)
      return
    }
    await executeAllowedClose()
  }, [executeAllowedClose])

  const cancelClose = useCallback(() => {
    allowCloseRef.current = false
    flushedForCloseRef.current = false
    setCloseConfirmOpen(false)
  }, [])

  return {
    closeConfirmOpen,
    requestClose,
    cancelClose,
    confirmClose: executeAllowedClose,
  }
}
