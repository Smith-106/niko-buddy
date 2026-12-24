// SPDX-License-Identifier: GPL-3.0-only
/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  APP_LOCK_IDLE_OPTIONS,
  APP_LOCK_NOW_EVENT,
  dispatchAppLockNow,
  getAppLockIdleMinutes,
  lockAppNow,
  normalizeAppLockIdleMinutes,
  setAppLockIdleMinutes,
  startAppLockIdleMonitor,
} from "./app-lock-idle"

const APP_LOCK_IDLE_STORAGE_KEY = "niko.appLock.idleMinutes"
const APP_LOCK_IDLE_CONFIG_CHANGED_EVENT = "niko:app-lock-idle-config-changed"

const invokeTypedMock = vi.hoisted(() => vi.fn())

vi.mock("@/lib/tauri-ipc-contracts.generated", () => ({
  invokeTyped: (...args: unknown[]) => invokeTypedMock(...args),
}))

beforeEach(() => {
  vi.clearAllMocks()
  localStorage.clear()
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe("app-lock-idle 配置读写", () => {
  it("默认返回 0 且仅接受 0 / 5 / 15 / 30 分钟档位", () => {
    expect(APP_LOCK_IDLE_OPTIONS).toEqual([0, 5, 15, 30])
    expect(getAppLockIdleMinutes()).toBe(0)
    expect(normalizeAppLockIdleMinutes("5")).toBe(5)
    expect(normalizeAppLockIdleMinutes(15)).toBe(15)
    expect(normalizeAppLockIdleMinutes("30")).toBe(30)
    expect(normalizeAppLockIdleMinutes("10")).toBe(0)
    expect(normalizeAppLockIdleMinutes("invalid")).toBe(0)
    expect(normalizeAppLockIdleMinutes(null)).toBe(0)
  })

  it("setAppLockIdleMinutes 持久化到 localStorage 并派发配置变更事件", () => {
    const onConfigChanged = vi.fn()
    window.addEventListener(APP_LOCK_IDLE_CONFIG_CHANGED_EVENT, onConfigChanged)

    expect(setAppLockIdleMinutes(15)).toBe(15)
    expect(localStorage.getItem(APP_LOCK_IDLE_STORAGE_KEY)).toBe("15")
    expect(getAppLockIdleMinutes()).toBe(15)
    expect(onConfigChanged).toHaveBeenCalledTimes(1)

    window.removeEventListener(APP_LOCK_IDLE_CONFIG_CHANGED_EVENT, onConfigChanged)
  })

  it("localStorage 异常时降级返回 0 而不抛错", () => {
    const getSpy = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("storage blocked")
    })
    const setSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("quota exceeded")
    })
    expect(getAppLockIdleMinutes()).toBe(0)
    expect(setAppLockIdleMinutes(5)).toBe(5)
    getSpy.mockRestore()
    setSpy.mockRestore()
  })

  it("dispatchAppLockNow 派发 niko:app-lock-now 事件，lockAppNow 调用 app_lock_lock_now", async () => {
    const listener = vi.fn()
    window.addEventListener(APP_LOCK_NOW_EVENT, listener)
    dispatchAppLockNow()
    expect(listener).toHaveBeenCalledTimes(1)
    window.removeEventListener(APP_LOCK_NOW_EVENT, listener)

    invokeTypedMock.mockResolvedValueOnce("locked")
    await expect(lockAppNow()).resolves.toBe("locked")
    expect(invokeTypedMock).toHaveBeenCalledWith("app_lock_lock_now")
  })
})

describe("startAppLockIdleMonitor", () => {
  it("闲置时间为 0 时不触发锁屏", () => {
    vi.useFakeTimers()
    const onIdleLock = vi.fn()
    const stop = startAppLockIdleMonitor({
      getIdleMinutes: () => 0,
      onIdleLock,
    })

    vi.advanceTimersByTime(60 * 60_000)
    expect(onIdleLock).not.toHaveBeenCalled()
    stop()
  })

  it("到达闲置时长后触发 onIdleLock 并自动清理定时器与事件监听器", () => {
    vi.useFakeTimers()
    const onIdleLock = vi.fn()
    const removeSpy = vi.spyOn(window, "removeEventListener")
    startAppLockIdleMonitor({
      getIdleMinutes: () => 5,
      onIdleLock,
    })

    vi.advanceTimersByTime(5 * 60_000 - 1)
    expect(onIdleLock).not.toHaveBeenCalled()

    vi.advanceTimersByTime(1)
    expect(onIdleLock).toHaveBeenCalledTimes(1)
    expect(removeSpy).toHaveBeenCalledWith("pointerdown", expect.any(Function))
    expect(removeSpy).toHaveBeenCalledWith("keydown", expect.any(Function))
    expect(removeSpy).toHaveBeenCalledWith("wheel", expect.any(Function))

    // 触发后再次产生用户事件与推进时间不再重复触发
    window.dispatchEvent(new Event("keydown"))
    vi.advanceTimersByTime(10 * 60_000)
    expect(onIdleLock).toHaveBeenCalledTimes(1)
  })

  it("节流响应 pointerdown / keydown / wheel 重置超时计时", () => {
    vi.useFakeTimers()
    const onIdleLock = vi.fn()
    const stop = startAppLockIdleMonitor({
      getIdleMinutes: () => 5,
      onIdleLock,
      throttleMs: 1000,
    })

    // 3 分钟后按下按键（超出节流窗）→ 计时器重设为 +5 分钟（总第 8 分钟）
    vi.advanceTimersByTime(3 * 60_000)
    window.dispatchEvent(new Event("keydown"))

    // 200ms 后滚动滚轮（仍在 1000ms 节流窗内）→ 不再延后计时器
    vi.advanceTimersByTime(200)
    window.dispatchEvent(new Event("wheel"))

    // 推进至第 7 分 59.8 秒：尚不应锁屏（原 5 分钟点已安全跨过）
    vi.advanceTimersByTime(5 * 60_000 - 400)
    expect(onIdleLock).not.toHaveBeenCalled()

    // 200ms 后到达第 8 分钟：触发锁屏
    vi.advanceTimersByTime(200)
    expect(onIdleLock).toHaveBeenCalledTimes(1)
    stop()
  })

  it("配置动态变更时立即重武装或取消定时器，stop() 幂等取消", () => {
    vi.useFakeTimers()
    const onIdleLock = vi.fn()
    const stop = startAppLockIdleMonitor({
      getIdleMinutes: getAppLockIdleMinutes,
      onIdleLock,
    })

    // 初始 0 分钟关闭
    vi.advanceTimersByTime(10 * 60_000)
    expect(onIdleLock).not.toHaveBeenCalled()

    // 动态改为 5 分钟后立即开始计时
    setAppLockIdleMinutes(5)
    vi.advanceTimersByTime(4 * 60_000)
    expect(onIdleLock).not.toHaveBeenCalled()

    // 手动停止后不再触发
    stop()
    stop()
    vi.advanceTimersByTime(10 * 60_000)
    expect(onIdleLock).not.toHaveBeenCalled()
  })

  it("系统休眠唤醒（visibilitychange / focus）时若 wall-clock 已超时立即锁屏，未超时则按剩余时间重武装", () => {
    vi.useFakeTimers()
    let wallNow = 1_000_000
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => wallNow)
    const onIdleLock = vi.fn()
    const origVisDesc = Object.getOwnPropertyDescriptor(document, "visibilityState")

    try {
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        value: "visible",
      })
      const stop = startAppLockIdleMonitor({
        getIdleMinutes: () => 5,
        onIdleLock,
      })

      // 模拟休眠 2 分钟（timer 冻结未推进，但 wall-clock 前进 2 分钟）→ focus 唤醒后仅需再过 3 分钟锁屏
      wallNow += 2 * 60_000
      window.dispatchEvent(new Event("focus"))
      expect(onIdleLock).not.toHaveBeenCalled()

      // 再推进 2 分 59 秒仍未到剩余 3 分钟
      wallNow += 3 * 60_000 - 1_000
      vi.advanceTimersByTime(3 * 60_000 - 1_000)
      expect(onIdleLock).not.toHaveBeenCalled()

      // 模拟再次休眠跨过 5 分钟阈值 → visibilitychange 切回 visible 立即触发锁屏
      wallNow += 60_000
      document.dispatchEvent(new Event("visibilitychange"))
      expect(onIdleLock).toHaveBeenCalledTimes(1)

      stop()
    } finally {
      nowSpy.mockRestore()
      if (origVisDesc) {
        Object.defineProperty(document, "visibilityState", origVisDesc)
      } else {
        delete (document as { visibilityState?: DocumentVisibilityState }).visibilityState
      }
    }
  })
})
