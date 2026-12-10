// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { useCallback, useEffect, useRef } from "react"

/**
 * Debounces frequent text-input persistence callbacks while guaranteeing that
 * any pending snapshot is flushed immediately on unmount or explicit `flush()`.
 */
export function useDebouncedPersist<T>(fn: (value: T) => void, delayMs = 150) {
  const fnRef = useRef(fn)
  fnRef.current = fn
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pendingRef = useRef<{ hasValue: boolean; value?: T }>({ hasValue: false })

  const flush = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
    if (pendingRef.current.hasValue) {
      const value = pendingRef.current.value as T
      pendingRef.current = { hasValue: false }
      fnRef.current(value)
    }
  }, [])

  const cancel = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
    pendingRef.current = { hasValue: false }
  }, [])

  const schedule = useCallback(
    (value: T) => {
      pendingRef.current = { hasValue: true, value }
      if (timerRef.current !== null) clearTimeout(timerRef.current)
      timerRef.current = setTimeout(() => {
        timerRef.current = null
        if (!pendingRef.current.hasValue) return
        const next = pendingRef.current.value as T
        pendingRef.current = { hasValue: false }
        fnRef.current(next)
      }, delayMs)
    },
    [delayMs],
  )

  useEffect(() => flush, [flush])

  return { schedule, flush, cancel }
}

/**
 * Per-key debounced persistence helper (e.g. character workstation drafts)
 * that coalesces rapid keystrokes per entity key and flushes all pending keys on unmount.
 */
export function useKeyedDebouncedPersist<T>(fn: (key: string, value: T) => void, delayMs = 150) {
  const fnRef = useRef(fn)
  fnRef.current = fn
  const timersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map())
  const pendingRef = useRef<Map<string, T>>(new Map())

  const flushAll = useCallback(() => {
    for (const timer of timersRef.current.values()) clearTimeout(timer)
    timersRef.current.clear()
    const entries = Array.from(pendingRef.current.entries())
    pendingRef.current.clear()
    for (const [key, value] of entries) {
      fnRef.current(key, value)
    }
  }, [])

  const schedule = useCallback(
    (key: string, value: T) => {
      pendingRef.current.set(key, value)
      const prev = timersRef.current.get(key)
      if (prev !== undefined) clearTimeout(prev)
      timersRef.current.set(
        key,
        setTimeout(() => {
          timersRef.current.delete(key)
          if (!pendingRef.current.has(key)) return
          const next = pendingRef.current.get(key) as T
          pendingRef.current.delete(key)
          fnRef.current(key, next)
        }, delayMs),
      )
    },
    [delayMs],
  )

  useEffect(() => flushAll, [flushAll])

  return { schedule, flushAll }
}
