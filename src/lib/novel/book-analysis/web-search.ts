/**
 * 拆书 6 维度分析 - 角色外部资料搜索客户端（精简版，复用主链 `@/lib/web-search` 的
 * `withHttpRetry` / `fetchWithHttpRetry` 重试与超时原语，消除重复 HTTP 管线）。
 *
 * 无需 API key，失败返回 null 由调用方执行 LLM 兜底。
 */

import { fetchWithHttpRetry, withHttpRetry, type HttpRetryOptions } from "@/lib/web-search"
import { logger, toErrorMessage } from "@/lib/utils"

const DDG_ENDPOINT = "https://api.duckduckgo.com/"
const WIKIPEDIA_ENDPOINTS = [
  "https://zh.wikipedia.org/api/rest_v1/page/summary/",
  "https://en.wikipedia.org/api/rest_v1/page/summary/",
] as const

const DEFAULT_TIMEOUT_MS = 6000

/** 测试可注入：把 timeout 强制设成很小（或 null 恢复默认） */
const TEST_TIMEOUT_OVERRIDE: { ms: number | null } = { ms: null }
export function __setWebSearchTimeoutForTest(ms: number | null) {
  TEST_TIMEOUT_OVERRIDE.ms = ms
}

/** 测试可注入：替换 fetch 实现 */
const TEST_FETCH_OVERRIDE: {
  fn: ((input: RequestInfo | URL, init?: RequestInit) => Promise<Response>) | null
} = { fn: null }
export function __setWebSearchFetchForTest(
  fn: ((input: RequestInfo | URL, init?: RequestInit) => Promise<Response>) | null
) {
  TEST_FETCH_OVERRIDE.fn = fn
}

/** 测试可注入：替换退避 sleep（默认是真实 setTimeout） */
const TEST_SLEEP_OVERRIDE: {
  fn: ((ms: number) => Promise<void>) | null
} = { fn: null }
export function __setWebSearchSleepForTest(
  fn: ((ms: number) => Promise<void>) | null
) {
  TEST_SLEEP_OVERRIDE.fn = fn
}

export interface WebSearchResult {
  source: "duckduckgo" | "wikipedia-zh" | "wikipedia-en"
  title: string
  abstract: string
  url: string
}

function withRetry<T>(
  fn: () => Promise<T>,
  options: Omit<HttpRetryOptions, "sleep"> = {},
): Promise<T> {
  return withHttpRetry(fn, {
    ...options,
    ...(TEST_SLEEP_OVERRIDE.fn ? { sleep: TEST_SLEEP_OVERRIDE.fn } : {}),
  })
}

function requestWithRetry(
  url: string,
  init: RequestInit | undefined,
  label: string,
  signal: AbortSignal | undefined,
): Promise<Response> {
  return fetchWithHttpRetry(url, init, {
    label,
    signal,
    timeoutMs: TEST_TIMEOUT_OVERRIDE.ms ?? DEFAULT_TIMEOUT_MS,
    ...(TEST_FETCH_OVERRIDE.fn ? { fetchFn: TEST_FETCH_OVERRIDE.fn } : {}),
    ...(TEST_SLEEP_OVERRIDE.fn ? { sleep: TEST_SLEEP_OVERRIDE.fn } : {}),
  })
}

/**
 * DuckDuckGo Instant Answer 抓取；返回首个有内容的摘要，没有则返回 null。
 */
export async function searchDuckDuckGo(
  characterName: string,
  bookTitle: string,
  signal?: AbortSignal
): Promise<WebSearchResult | null> {
  const query = `${characterName} ${bookTitle} 角色`
  const url = `${DDG_ENDPOINT}?q=${encodeURIComponent(query)}&format=json&no_redirects=1&t=character-aura`
  try {
    const resp = await requestWithRetry(url, { method: "GET", signal }, "duckduckgo", signal)
    if (!resp.ok) return null
    const data = (await resp.json()) as {
      Abstract?: string
      AbstractURL?: string
      Heading?: string
    }
    if (data.Abstract && data.Abstract.length > 20) {
      return {
        source: "duckduckgo",
        title: data.Heading || characterName,
        abstract: data.Abstract,
        url: data.AbstractURL || `https://duckduckgo.com/?q=${encodeURIComponent(query)}`,
      }
    }
    return null
  } catch (err) {
    logger.warn("book-analysis:web-search", "DuckDuckGo search failed, degrading to null", {
      characterName,
      error: toErrorMessage(err),
    })
    return null
  }
}

/**
 * Wikipedia summary 抓取（中英双端依次回退）。
 */
export async function searchWikipedia(
  characterName: string,
  signal?: AbortSignal
): Promise<WebSearchResult | null> {
  for (const base of WIKIPEDIA_ENDPOINTS) {
    const url = `${base}${encodeURIComponent(characterName)}`
    try {
      const resp = await requestWithRetry(
        url,
        { method: "GET", headers: { Accept: "application/json" }, signal },
        "wikipedia",
        signal,
      )
      if (!resp.ok) continue
      const data = (await resp.json()) as {
        title?: string
        extract?: string
        content_urls?: { desktop?: { page?: string } }
      }
      if (data.extract && data.extract.length > 30) {
        return {
          source: base.includes("/zh.") ? "wikipedia-zh" : "wikipedia-en",
          title: data.title || characterName,
          abstract: data.extract,
          url: data.content_urls?.desktop?.page || url,
        }
      }
    } catch (err) {
      logger.warn("book-analysis:web-search", "Wikipedia endpoint failed, trying next", {
        characterName,
        base,
        error: toErrorMessage(err),
      })
    }
  }
  return null
}

/**
 * 一站式获取角色外部资料（DuckDuckGo → Wikipedia 兜底）；全部失败返回 null。
 */
export async function fetchCharacterExternalMaterial(
  characterName: string,
  bookTitle: string,
  signal?: AbortSignal
): Promise<WebSearchResult | null> {
  const ddg = await searchDuckDuckGo(characterName, bookTitle, signal)
  if (ddg) return ddg
  return searchWikipedia(characterName, signal)
}

/**
 * 内部使用：暴露 withRetry 供测试。
 * @internal
 */
export const __internal = { withRetry }
