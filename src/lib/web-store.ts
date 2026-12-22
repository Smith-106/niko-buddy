// SPDX-License-Identifier: GPL-3.0-only
/**
 * Application state persistence.
 * Desktop uses the Tauri store; a plain browser keeps the same key-value
 * contract in localStorage so startup and settings do not crash.
 */
import { isTauri } from "@/lib/platform"

interface AppStateStore {
  get<T>(key: string): Promise<T | null>
  set(key: string, value: unknown): Promise<void>
  delete(key: string): Promise<void>
  keys(): Promise<string[]>
  save(): Promise<void>
}

const BROWSER_STORE_KEY = "niko-buddy.app-state"

let tauriStorePromise: Promise<AppStateStore> | null = null
let browserStoreSingleton: AppStateStore | null = null
let browserStateCache: Record<string, unknown> | null = null
let browserStateRawSnapshot: string | null | undefined = undefined
let storageListenerBound = false

function invalidateBrowserStateCache(): void {
  browserStateCache = null
  browserStateRawSnapshot = undefined
}

function ensureBrowserStorageListener(): void {
  if (storageListenerBound) return
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") return
  window.addEventListener("storage", (event) => {
    if (!event.key || event.key === BROWSER_STORE_KEY) {
      invalidateBrowserStateCache()
    }
  })
  storageListenerBound = true
}

function readBrowserState(): Record<string, unknown> {
  if (typeof localStorage === "undefined") {
    invalidateBrowserStateCache()
    return {}
  }
  ensureBrowserStorageListener()
  try {
    const raw = localStorage.getItem(BROWSER_STORE_KEY)
    if (browserStateCache !== null && raw === browserStateRawSnapshot) {
      return browserStateCache
    }
    const parsed = raw ? (JSON.parse(raw) as unknown) : {}
    const next =
      parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {}
    browserStateCache = next
    browserStateRawSnapshot = raw
    return next
  } catch {
    invalidateBrowserStateCache()
    return {}
  }
}

function writeBrowserState(next: Record<string, unknown>): void {
  const serialized = JSON.stringify(next)
  localStorage.setItem(BROWSER_STORE_KEY, serialized)
  browserStateCache = next
  browserStateRawSnapshot = serialized
}

function browserStore(): AppStateStore {
  return {
    async get<T>(key: string): Promise<T | null> {
      const value = readBrowserState()[key]
      return value === undefined ? null : (value as T)
    },
    async set(key: string, value: unknown): Promise<void> {
      if (typeof localStorage === "undefined") return
      const next = { ...readBrowserState(), [key]: value }
      writeBrowserState(next)
    },
    async delete(key: string): Promise<void> {
      if (typeof localStorage === "undefined") return
      const next = { ...readBrowserState() }
      delete next[key]
      writeBrowserState(next)
    },
    async keys(): Promise<string[]> {
      return Object.keys(readBrowserState())
    },
    async save(): Promise<void> {},
  }
}

/** 仅用于测试重置模块级单例与内存镜像缓存。 */
export function resetWebStoreCacheForTests(): void {
  tauriStorePromise = null
  browserStoreSingleton = null
  invalidateBrowserStateCache()
}

/**
 * Loads the application state store with automatic persistence.
 * Tauri 路径使用模块级单例 Promise 缓存（失败自动清空以便重试），
 * 浏览器路径复用单例与内存镜像缓存以消除高频 JSON.parse。
 * @returns Promise resolving to the store instance
 */
export async function getStore(): Promise<AppStateStore> {
  if (!isTauri()) {
    if (!browserStoreSingleton) {
      browserStoreSingleton = browserStore()
    }
    return browserStoreSingleton
  }
  if (!tauriStorePromise) {
    tauriStorePromise = import("@tauri-apps/plugin-store")
      .then(({ load }) => load("app-state.json", { autoSave: true, defaults: {} }))
      .then(
        (inner): AppStateStore => ({
          // Adapt the plugin Store to our narrower contract: normalize `undefined`
          // gets to `null`, and expose `delete` on the interface (callers already
          // use it; the Tauri Store provides it).
          get: async <T>(key: string): Promise<T | null> => (await inner.get<T>(key)) ?? null,
          set: async (key: string, value: unknown): Promise<void> => { await inner.set(key, value) },
          delete: async (key: string): Promise<void> => { await inner.delete(key) },
          keys: async (): Promise<string[]> =>
            typeof inner.keys === "function" ? await inner.keys() : [],
          save: async (): Promise<void> => { await inner.save() },
        }),
      )
      .catch((err) => {
        tauriStorePromise = null
        throw err
      })
  }
  return tauriStorePromise
}
