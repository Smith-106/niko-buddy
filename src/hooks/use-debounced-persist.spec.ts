// @vitest-environment jsdom
// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { act, renderHook } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { useDebouncedPersist, useKeyedDebouncedPersist } from "./use-debounced-persist"

afterEach(() => {
  vi.useRealTimers()
})

describe("useDebouncedPersist", () => {
  it("coalesces rapid updates into a single trailing call", () => {
    vi.useFakeTimers()
    const onPersist = vi.fn()
    const { result } = renderHook(() => useDebouncedPersist(onPersist, 150))

    act(() => {
      result.current.schedule("a")
      result.current.schedule("ab")
      result.current.schedule("abc")
    })
    expect(onPersist).not.toHaveBeenCalled()

    act(() => {
      vi.advanceTimersByTime(150)
    })
    expect(onPersist).toHaveBeenCalledTimes(1)
    expect(onPersist).toHaveBeenCalledWith("abc")
  })

  it("flushes pending snapshot immediately on unmount", () => {
    vi.useFakeTimers()
    const onPersist = vi.fn()
    const { result, unmount } = renderHook(() => useDebouncedPersist(onPersist, 150))

    act(() => {
      result.current.schedule("latest")
    })
    expect(onPersist).not.toHaveBeenCalled()

    unmount()
    expect(onPersist).toHaveBeenCalledTimes(1)
    expect(onPersist).toHaveBeenCalledWith("latest")
  })

  it("cancels pending write when superseded by discrete save", () => {
    vi.useFakeTimers()
    const onPersist = vi.fn()
    const { result } = renderHook(() => useDebouncedPersist(onPersist, 150))

    act(() => {
      result.current.schedule("stale")
      result.current.cancel()
      vi.advanceTimersByTime(200)
    })
    expect(onPersist).not.toHaveBeenCalled()
  })
})

describe("useKeyedDebouncedPersist", () => {
  it("coalesces independently per key and flushes all on unmount", () => {
    vi.useFakeTimers()
    const onPersist = vi.fn()
    const { result, unmount } = renderHook(() => useKeyedDebouncedPersist(onPersist, 150))

    act(() => {
      result.current.schedule("c1", "v1")
      result.current.schedule("c1", "v2")
      result.current.schedule("c2", "x1")
    })
    expect(onPersist).not.toHaveBeenCalled()

    unmount()
    expect(onPersist).toHaveBeenCalledTimes(2)
    expect(onPersist).toHaveBeenCalledWith("c1", "v2")
    expect(onPersist).toHaveBeenCalledWith("c2", "x1")
  })
})
