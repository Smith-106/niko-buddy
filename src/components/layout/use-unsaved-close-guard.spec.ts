// @vitest-environment jsdom
// MIT License - Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, renderHook } from "@testing-library/react"
import {
  clearAllEditorUnsaved,
  hasRegisteredUnsavedEdits,
  markEditorUnsaved,
  useEditorUnsavedSignal,
  useUnsavedCloseGuard,
  useUnsavedRegistryDirty,
  type ClosableWindowHandle,
  type CloseRequestedEventLike,
} from "./use-unsaved-close-guard"
import { __resetLifecycleFlushesForTest, registerLifecycleFlush } from "@/lib/lifecycle-flush"

describe("useUnsavedCloseGuard", () => {
  beforeEach(() => {
    clearAllEditorUnsaved()
    __resetLifecycleFlushesForTest()
  })

  afterEach(() => {
    cleanup()
    clearAllEditorUnsaved()
    __resetLifecycleFlushesForTest()
    vi.restoreAllMocks()
  })

  it("beforeunload：仅在 hasUnsavedChanges 为 true 时拦截并置空 returnValue", () => {
    const { rerender } = renderHook(
      ({ dirty }) => useUnsavedCloseGuard({ hasUnsavedChanges: dirty }),
      { initialProps: { dirty: false } },
    )

    const cleanEvent = new Event("beforeunload", { cancelable: true }) as BeforeUnloadEvent
    window.dispatchEvent(cleanEvent)
    expect(cleanEvent.defaultPrevented).toBe(false)

    rerender({ dirty: true })
    const dirtyEvent = new Event("beforeunload", { cancelable: true }) as BeforeUnloadEvent
    window.dispatchEvent(dirtyEvent)
    expect(dirtyEvent.defaultPrevented).toBe(true)
  })

  it("非 Tauri 环境安全降级：无报错且 requestClose 可正常收尾", async () => {
    const onConfirmClose = vi.fn()
    const { result, rerender } = renderHook(
      ({ dirty }) =>
        useUnsavedCloseGuard({
          hasUnsavedChanges: dirty,
          isTauriEnv: () => false,
          onConfirmClose,
        }),
      { initialProps: { dirty: true } },
    )

    await act(async () => {
      await result.current.requestClose()
    })
    expect(result.current.closeConfirmOpen).toBe(true)
    expect(onConfirmClose).not.toHaveBeenCalled()

    act(() => {
      result.current.cancelClose()
    })
    expect(result.current.closeConfirmOpen).toBe(false)

    rerender({ dirty: false })
    await act(async () => {
      await result.current.requestClose()
    })
    expect(onConfirmClose).toHaveBeenCalledTimes(1)
  })

  it("Tauri onCloseRequested：脏态拦截弹窗；取消留原地；确认放行再关闭不重复拦截", async () => {
    let registeredHandler: ((event: CloseRequestedEventLike) => void | Promise<void>) | null = null
    const unlisten = vi.fn()
    const close = vi.fn(async () => {
      const reentrantEvent = { preventDefault: vi.fn() }
      await registeredHandler?.(reentrantEvent)
      expect(reentrantEvent.preventDefault).not.toHaveBeenCalled()
    })
    const fakeWindow: ClosableWindowHandle = {
      onCloseRequested: vi.fn(async (handler) => {
        registeredHandler = handler
        return unlisten
      }),
      close,
    }
    const onConfirmClose = vi.fn()

    const { result, unmount } = renderHook(() =>
      useUnsavedCloseGuard({
        hasUnsavedChanges: true,
        isTauriEnv: () => true,
        getWindow: () => fakeWindow,
        onConfirmClose,
      }),
    )

    await act(async () => {
      await Promise.resolve()
    })
    expect(fakeWindow.onCloseRequested).toHaveBeenCalledTimes(1)
    expect(registeredHandler).not.toBeNull()

    // 触发第一次关闭请求 → 阻止默认关闭并弹出确认框
    const firstEvent = { preventDefault: vi.fn() }
    act(() => {
      void registeredHandler?.(firstEvent)
    })
    expect(firstEvent.preventDefault).toHaveBeenCalledTimes(1)
    expect(result.current.closeConfirmOpen).toBe(true)

    // 取消关闭 → 对话框关闭、窗口未关
    act(() => {
      result.current.cancelClose()
    })
    expect(result.current.closeConfirmOpen).toBe(false)
    expect(close).not.toHaveBeenCalled()

    // 再次请求关闭 → 弹窗；点击确认退出 → 执行回调并放行关闭
    const secondEvent = { preventDefault: vi.fn() }
    act(() => {
      void registeredHandler?.(secondEvent)
    })
    expect(secondEvent.preventDefault).toHaveBeenCalledTimes(1)
    expect(result.current.closeConfirmOpen).toBe(true)

    await act(async () => {
      await result.current.confirmClose()
    })
    expect(result.current.closeConfirmOpen).toBe(false)
    expect(onConfirmClose).toHaveBeenCalledTimes(1)
    expect(close).toHaveBeenCalledTimes(1)

    unmount()
    expect(unlisten).toHaveBeenCalledTimes(1)
  })

  it("异步 getWindow 在卸载后才完成时自动执行 unlisten 防止泄漏", async () => {
    const unlisten = vi.fn()
    let resolveWindow: (win: ClosableWindowHandle) => void = () => {}
    const { unmount } = renderHook(() =>
      useUnsavedCloseGuard({
        hasUnsavedChanges: true,
        isTauriEnv: () => true,
        getWindow: () =>
          new Promise<ClosableWindowHandle>((resolve) => {
            resolveWindow = resolve
          }),
      }),
    )

    unmount()
    await act(async () => {
      resolveWindow({
        onCloseRequested: async () => unlisten,
        close: async () => {},
      })
      await Promise.resolve()
    })
    expect(unlisten).toHaveBeenCalledTimes(1)
  })

  it("markEditorUnsaved 与 useEditorUnsavedSignal 正确同步注册表、DOM 属性与 dataVersion 复位", () => {
    const { result: registryHook } = renderHook(() => useUnsavedRegistryDirty())
    expect(registryHook.current).toBe(false)
    expect(hasRegisteredUnsavedEdits()).toBe(false)

    act(() => {
      markEditorUnsaved("manual-1", true)
    })
    expect(registryHook.current).toBe(true)
    expect(document.body.dataset.unsavedChanges).toBe("true")

    act(() => {
      markEditorUnsaved("manual-1", false)
    })
    expect(registryHook.current).toBe(false)
    expect(document.body.dataset.unsavedChanges).toBeUndefined()

    const { result: signalHook, rerender, unmount } = renderHook(
      ({ version }) => useEditorUnsavedSignal(version),
      { initialProps: { version: 1 } },
    )
    act(() => {
      signalHook.current.markDirty()
    })
    expect(registryHook.current).toBe(true)

    // dataVersion 推进（模拟落盘完成）自动清脏
    rerender({ version: 2 })
    expect(registryHook.current).toBe(false)

    // 再次标脏后卸载，也应自动清理
    act(() => {
      signalHook.current.markDirty()
    })
    expect(registryHook.current).toBe(true)
    unmount()
    expect(registryHook.current).toBe(false)
  })

  it("R4-A10 清洁关闭与确认关闭均等待统一生命周期 flush 完成后再放行", async () => {
    let cleanHandler: ((event: CloseRequestedEventLike) => void | Promise<void>) | null = null
    const cleanWin: ClosableWindowHandle = {
      onCloseRequested: vi.fn(async (handler) => {
        cleanHandler = handler
        return () => undefined
      }),
      close: vi.fn(async () => undefined),
    }

    let resolveFlush!: () => void
    const flushOrder: string[] = []
    registerLifecycleFlush(
      "test-flush",
      () =>
        new Promise<void>((resolve) => {
          flushOrder.push("flush-start")
          resolveFlush = () => {
            flushOrder.push("flush-end")
            resolve()
          }
        }),
    )

    const { unmount } = renderHook(() =>
      useUnsavedCloseGuard({
        hasUnsavedChanges: false,
        isTauriEnv: () => true,
        getWindow: () => cleanWin,
      }),
    )
    await act(async () => {
      await Promise.resolve()
    })
    const cleanEvent = { preventDefault: vi.fn() }
    const closingPromise = cleanHandler!(cleanEvent)
    expect(cleanEvent.preventDefault).not.toHaveBeenCalled()
    expect(flushOrder).toEqual(["flush-start"])
    resolveFlush()
    await closingPromise
    expect(flushOrder).toEqual(["flush-start", "flush-end"])
    unmount()

    flushOrder.length = 0
    __resetLifecycleFlushesForTest()
    const failingConfirm = vi.fn().mockRejectedValue(new Error("confirm boom"))
    const closeSpy = vi.fn(async () => undefined)
    registerLifecycleFlush("confirm-flush", () => {
      flushOrder.push("confirm-flush-ran")
    })
    const { result } = renderHook(() =>
      useUnsavedCloseGuard({
        hasUnsavedChanges: true,
        isTauriEnv: () => true,
        getWindow: () => ({ onCloseRequested: async () => () => undefined, close: closeSpy }),
        onConfirmClose: failingConfirm,
      }),
    )
    await act(async () => {
      await result.current.confirmClose()
    })
    expect(flushOrder).toEqual(["confirm-flush-ran"])
    expect(closeSpy).not.toHaveBeenCalled()
  })

  it("confirmClose 调用 win.close 重入 onCloseRequested 时仅执行一次 lifecycle flush（flushedForCloseRef 去重）", async () => {
    let registeredHandler: ((event: CloseRequestedEventLike) => Promise<void> | void) | null = null
    const flushSpy = vi.fn()
    registerLifecycleFlush("reentrant-dedup", flushSpy)
    const win: ClosableWindowHandle = {
      onCloseRequested: vi.fn(async (handler) => {
        registeredHandler = handler
        return () => undefined
      }),
      close: vi.fn(async () => {
        await registeredHandler?.({ preventDefault: vi.fn() })
      }),
    }

    const { result } = renderHook(() =>
      useUnsavedCloseGuard({
        hasUnsavedChanges: true,
        isTauriEnv: () => true,
        getWindow: () => win,
      }),
    )
    await act(async () => {
      await Promise.resolve()
    })

    const promptEvent = { preventDefault: vi.fn() }
    act(() => {
      void registeredHandler?.(promptEvent)
    })
    expect(promptEvent.preventDefault).toHaveBeenCalledTimes(1)
    expect(flushSpy).not.toHaveBeenCalled()

    await act(async () => {
      await result.current.confirmClose()
    })
    expect(win.close).toHaveBeenCalledTimes(1)
    expect(flushSpy).toHaveBeenCalledTimes(1)
  })

  it("DEF-039: 清洁关闭路径若 lifecycle flush 失败则阻止静默关闭并打开确认弹窗", async () => {
    let cleanHandler: ((event: CloseRequestedEventLike) => void | Promise<void>) | null = null
    const cleanWin: ClosableWindowHandle = {
      onCloseRequested: vi.fn(async (handler) => {
        cleanHandler = handler
        return () => undefined
      }),
      close: vi.fn(async () => undefined),
    }
    registerLifecycleFlush("failing-autosave", async () => {
      throw new Error("disk full")
    })
    const { result } = renderHook(() =>
      useUnsavedCloseGuard({
        hasUnsavedChanges: false,
        isTauriEnv: () => true,
        getWindow: () => cleanWin,
      }),
    )
    await act(async () => {
      await Promise.resolve()
    })
    const cleanEvent = { preventDefault: vi.fn() }
    await act(async () => {
      await cleanHandler!(cleanEvent)
    })
    expect(cleanEvent.preventDefault).toHaveBeenCalledTimes(1)
    expect(result.current.closeConfirmOpen).toBe(true)
  })
})
