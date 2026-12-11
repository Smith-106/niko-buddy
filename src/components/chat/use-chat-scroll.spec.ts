// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useChatAutoScroll } from "./use-chat-scroll"

type Params = {
  activeMessages: unknown[]
  streamingContent: string
  isStreaming: boolean
  activeConversationId: string | null
}

const baseDeps: Params = {
  activeMessages: [],
  streamingContent: "",
  isStreaming: false,
  activeConversationId: null,
}

/** Build a container with jsdom-overridable scroll metrics. */
function makeContainer(scrollTop = 0, scrollHeight = 500, clientHeight = 100): HTMLDivElement {
  const el = document.createElement("div")
  Object.defineProperty(el, "scrollHeight", { configurable: true, value: scrollHeight })
  Object.defineProperty(el, "clientHeight", { configurable: true, value: clientHeight })
  el.scrollTop = scrollTop
  return el
}

let nextRafId = 1
const pendingRafCallbacks = new Map<number, FrameRequestCallback>()
let rafSpy: ReturnType<typeof vi.spyOn>
let cancelRafSpy: ReturnType<typeof vi.spyOn>

function flushAnimationFrames(): void {
  const entries = [...pendingRafCallbacks.entries()]
  pendingRafCallbacks.clear()
  for (const [, cb] of entries) {
    cb(16)
  }
}

function scrollTo(el: HTMLDivElement, top: number): void {
  el.scrollTop = top
  act(() => {
    el.dispatchEvent(new Event("scroll"))
    flushAnimationFrames()
  })
}

describe("useChatAutoScroll", () => {
  beforeEach(() => {
    nextRafId = 1
    pendingRafCallbacks.clear()
    rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb: FrameRequestCallback) => {
      const id = nextRafId++
      pendingRafCallbacks.set(id, cb)
      return id
    })
    cancelRafSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id: number) => {
      pendingRafCallbacks.delete(id)
    })
  })

  afterEach(() => {
    pendingRafCallbacks.clear()
    vi.restoreAllMocks()
  })

  it("无容器时所有 effect 提前返回，状态保持默认", () => {
    const { result, rerender } = renderHook((p: Params) => useChatAutoScroll(p), {
      initialProps: baseDeps,
    })
    expect(result.current.scrollContainerRef.current).toBeNull()
    expect(result.current.bottomRef.current).toBeNull()
    expect(result.current.showScrollToBottom).toBe(false)

    // 触发依赖变化：activeMessages / activeConversationId / isStreaming 三个 effect 重跑
    rerender({ ...baseDeps, activeMessages: ["m1"] })
    rerender({ ...baseDeps, activeConversationId: "c1" })
    rerender({ ...baseDeps, isStreaming: true })
    expect(result.current.showScrollToBottom).toBe(false)
  })

  it("新消息到达且未手动上滑时自动滚动到底部", () => {
    const { result, rerender } = renderHook((p: Params) => useChatAutoScroll(p), {
      initialProps: baseDeps,
    })
    const container = makeContainer(0, 500, 100)
    act(() => {
      result.current.scrollContainerRef.current = container
    })
    rerender({ ...baseDeps, activeMessages: ["m1"] })
    expect(container.scrollTop).toBe(500)
  })

  it("手动上滑后停止自动滚动；回到底部后恢复", () => {
    const { result, rerender } = renderHook((p: Params) => useChatAutoScroll(p), {
      initialProps: baseDeps,
    })
    // scrollTop=490 必须在监听器挂载前设置：effect 快照 lastScrollTop=490
    const container = makeContainer(490, 500, 100)
    act(() => {
      result.current.scrollContainerRef.current = container
    })
    rerender({ ...baseDeps, activeConversationId: "c1" })
    // 上滑到 10：10 < 490-1 → userScrolledUp=true
    scrollTo(container, 10)
    expect(result.current.showScrollToBottom).toBe(true)

    // 已上滑：新消息不自动滚动
    rerender({ ...baseDeps, activeConversationId: "c1", activeMessages: ["m1"] })
    expect(container.scrollTop).toBe(10)

    // 回到底部（490：500-490-100 = -90 < 50）→ 恢复自动滚动
    scrollTo(container, 490)
    expect(result.current.showScrollToBottom).toBe(false)
    rerender({ ...baseDeps, activeConversationId: "c1", activeMessages: ["m1", "m2"] })
    expect(container.scrollTop).toBe(500)
  })

  it("滚动到中部（非上滑、非底部）时保持当前滚动锁状态", () => {
    const { result, rerender } = renderHook((p: Params) => useChatAutoScroll(p), {
      initialProps: baseDeps,
    })
    const container = makeContainer(400, 1000, 100)
    act(() => {
      result.current.scrollContainerRef.current = container
    })
    rerender({ ...baseDeps, activeConversationId: "c1" })
    // 先上滑锁定：10 < 400-1
    scrollTo(container, 10)
    expect(result.current.showScrollToBottom).toBe(true)
    // 中部：400 >= 10-1 且 1000-400-100=500 >= 50 → 两个条件都不成立，保持锁定
    scrollTo(container, 400)
    expect(result.current.showScrollToBottom).toBe(true)
  })

  it("streaming 结束后重置滚动锁并隐藏 FAB", () => {
    const { result, rerender } = renderHook((p: Params) => useChatAutoScroll(p), {
      initialProps: baseDeps,
    })
    const container = makeContainer(490, 500, 100)
    act(() => {
      result.current.scrollContainerRef.current = container
    })
    rerender({ ...baseDeps, activeConversationId: "c1" })
    scrollTo(container, 10)
    expect(result.current.showScrollToBottom).toBe(true)

    // streaming 进行中（不重置）
    rerender({ ...baseDeps, activeConversationId: "c1", isStreaming: true })
    expect(result.current.showScrollToBottom).toBe(true)
    // 结束 → 重置
    rerender({ ...baseDeps, activeConversationId: "c1", isStreaming: false })
    expect(result.current.showScrollToBottom).toBe(false)
  })

  it("会话切换时重置滚动锁", () => {
    const { result, rerender } = renderHook((p: Params) => useChatAutoScroll(p), {
      initialProps: baseDeps,
    })
    const container = makeContainer(490, 500, 100)
    act(() => {
      result.current.scrollContainerRef.current = container
    })
    rerender({ ...baseDeps, activeConversationId: "c1" })
    scrollTo(container, 10)
    expect(result.current.showScrollToBottom).toBe(true)
    rerender({ ...baseDeps, activeConversationId: "c2" })
    expect(result.current.showScrollToBottom).toBe(false)
  })

  it("会话切换时旧 scroll 监听被移除（cleanup）", () => {
    const { result, rerender, unmount } = renderHook((p: Params) => useChatAutoScroll(p), {
      initialProps: baseDeps,
    })
    const container = makeContainer(0, 500, 100)
    act(() => {
      result.current.scrollContainerRef.current = container
    })
    const removeSpy = vi.fn(container.removeEventListener.bind(container))
    container.removeEventListener = removeSpy as typeof container.removeEventListener
    rerender({ ...baseDeps, activeConversationId: "c1" })
    expect(removeSpy).not.toHaveBeenCalled()
    rerender({ ...baseDeps, activeConversationId: "c2" })
    expect(removeSpy).toHaveBeenCalledWith("scroll", expect.any(Function))
    unmount()
    expect(removeSpy).toHaveBeenCalledWith("scroll", expect.any(Function))
  })

  it("scrollToBottom：无容器安全返回；有容器滚动到底并解锁", () => {
    const { result, rerender } = renderHook((p: Params) => useChatAutoScroll(p), {
      initialProps: baseDeps,
    })
    // 无容器 → 提前返回
    act(() => {
      result.current.scrollToBottom()
    })

    const container = makeContainer(10, 500, 100)
    act(() => {
      result.current.scrollContainerRef.current = container
    })
    act(() => {
      result.current.scrollToBottom()
    })
    expect(container.scrollTop).toBe(500)
    expect(result.current.showScrollToBottom).toBe(false)

    // 上滑锁定后手动回底 → 解锁
    rerender({ ...baseDeps, activeConversationId: "c1" })
    scrollTo(container, 10)
    expect(result.current.showScrollToBottom).toBe(true)
    act(() => {
      result.current.scrollToBottom()
    })
    expect(container.scrollTop).toBe(500)
    expect(result.current.showScrollToBottom).toBe(false)
  })

  it("DISC-012：以 passive 监听 scroll，合并同帧高频事件为单次 rAF 布局读取，卸载/切换时 cancelAnimationFrame", () => {
    const { result, rerender, unmount } = renderHook((p: Params) => useChatAutoScroll(p), {
      initialProps: baseDeps,
    })
    let scrollHeightReads = 0
    let clientHeightReads = 0
    const container = document.createElement("div")
    Object.defineProperty(container, "scrollHeight", {
      configurable: true,
      get: () => {
        scrollHeightReads += 1
        return 1000
      },
    })
    Object.defineProperty(container, "clientHeight", {
      configurable: true,
      get: () => {
        clientHeightReads += 1
        return 200
      },
    })
    container.scrollTop = 800

    const addSpy = vi.spyOn(container, "addEventListener")
    act(() => {
      result.current.scrollContainerRef.current = container
    })
    rerender({ ...baseDeps, activeConversationId: "c1" })

    expect(addSpy).toHaveBeenCalledWith("scroll", expect.any(Function), { passive: true })

    // 同一动画帧内连续触发 5 次 scroll：不立即读取布局，仅调度 1 次 rAF
    rafSpy.mockClear()
    scrollHeightReads = 0
    clientHeightReads = 0
    act(() => {
      for (const top of [700, 600, 500, 400, 100]) {
        container.scrollTop = top
        container.dispatchEvent(new Event("scroll"))
      }
    })
    expect(rafSpy).toHaveBeenCalledTimes(1)
    expect(scrollHeightReads).toBe(0)
    expect(clientHeightReads).toBe(0)
    expect(result.current.showScrollToBottom).toBe(false)

    // rAF 触发后仅执行一次布局读取并更新状态
    act(() => {
      flushAnimationFrames()
    })
    expect(scrollHeightReads).toBe(1)
    expect(clientHeightReads).toBe(1)
    expect(result.current.showScrollToBottom).toBe(true)

    // 挂起一个待执行 rAF 后立即卸载：必须取消 rAF，避免卸载后残留回调
    cancelRafSpy.mockClear()
    act(() => {
      container.scrollTop = 800
      container.dispatchEvent(new Event("scroll"))
    })
    expect(pendingRafCallbacks.size).toBe(1)
    const pendingId = [...pendingRafCallbacks.keys()][0]
    unmount()
    expect(cancelRafSpy).toHaveBeenCalledWith(pendingId)
    expect(pendingRafCallbacks.size).toBe(0)
  })
})
