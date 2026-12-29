// SPDX-License-Identifier: GPL-3.0-only
/**
 * Web search abstraction supporting Tavily, SerpApi, and SearXNG providers.
 */
import type {
  SearchApiConfig,
  SearchProvider,
  SearchProviderConfigs,
  SearXngCategory,
  SerpApiEngine,
} from "@/stores/wiki-store"
import { getHttpFetch, isFetchNetworkError } from "@/lib/tauri-fetch"
import { logger, toErrorMessage } from "@/lib/utils"

export interface WebSearchResult {
  title: string
  url: string
  snippet: string
  source: string
}

/** Available SerpApi engine options for the settings UI. */
export const SERPAPI_ENGINE_OPTIONS: { value: SerpApiEngine; label: string; hint: string }[] = [
  { value: "google", label: "Google Web", hint: "SerpApi Google Search API organic results" },
  { value: "google_news", label: "Google News", hint: "News-focused results" },
  { value: "google_scholar", label: "Google Scholar", hint: "Academic papers and citations" },
  { value: "google_patents", label: "Google Patents", hint: "Patent search results" },
  { value: "bing", label: "Bing", hint: "Bing organic results" },
  { value: "duckduckgo", label: "DuckDuckGo", hint: "DuckDuckGo organic results" },
  { value: "google_images", label: "Google Images", hint: "Image search results" },
  { value: "google_videos", label: "Google Videos", hint: "Video search results" },
  { value: "youtube", label: "YouTube", hint: "YouTube video results" },
]

/** Available SearXNG category options for the settings UI. */
export const SEARXNG_CATEGORY_OPTIONS: { value: SearXngCategory; label: string; hint: string }[] = [
  { value: "general", label: "General", hint: "Default web results" },
  { value: "news", label: "News", hint: "News engines" },
  { value: "science", label: "Science", hint: "Academic and science-focused engines" },
  { value: "it", label: "IT", hint: "Developer and technology engines" },
  { value: "images", label: "Images", hint: "Image search results" },
  { value: "videos", label: "Videos", hint: "Video search results" },
  { value: "files", label: "Files", hint: "File and document search" },
  { value: "map", label: "Map", hint: "Map and location results" },
  { value: "music", label: "Music", hint: "Music engines" },
  { value: "social media", label: "Social", hint: "Social media engines" },
]

/**
 * Resolve the active search provider configuration, merging per-provider
 * overrides with top-level defaults.
 */
export function resolveSearchConfig(config: SearchApiConfig): SearchApiConfig {
  const providerConfigs: SearchProviderConfigs = config.providerConfigs ?? {
    ...(config.provider !== "none" && config.apiKey
      ? {
          [config.provider]: {
            apiKey: config.apiKey,
            serpApiEngine: config.serpApiEngine,
            searXngUrl: config.searXngUrl,
            searXngCategories: config.searXngCategories,
          },
        }
      : {}),
    ...(config.provider === "searxng" && config.searXngUrl
      ? {
          searxng: {
            searXngUrl: config.searXngUrl,
            searXngCategories: config.searXngCategories,
          },
        }
      : {}),
  }

  const active = config.provider as SearchProvider
  if (active === "none") {
    return {
      ...config,
      provider: "none",
      apiKey: "",
      serpApiEngine: config.serpApiEngine ?? providerConfigs.serpapi?.serpApiEngine ?? "google",
      searXngUrl: config.searXngUrl ?? providerConfigs.searxng?.searXngUrl ?? "",
      searXngCategories: config.searXngCategories ?? providerConfigs.searxng?.searXngCategories ?? ["general"],
      providerConfigs,
    }
  }

  const override = providerConfigs[active]
  return {
    ...config,
    provider: active,
    apiKey: override?.apiKey ?? config.apiKey ?? "",
    serpApiEngine: override?.serpApiEngine ?? config.serpApiEngine ?? "google",
    searXngUrl: override?.searXngUrl ?? config.searXngUrl ?? "",
    searXngCategories: override?.searXngCategories ?? config.searXngCategories ?? ["general"],
    providerConfigs,
  }
}

/**
 * Execute a web search using the configured provider.
 *
 * @throws When no provider is configured or required credentials are missing.
 */
export async function webSearch(
  query: string,
  config: SearchApiConfig,
  maxResults: number = 10,
): Promise<WebSearchResult[]> {
  const resolved = resolveSearchConfig(config)

  if (resolved.provider === "none") {
    throw new Error("Web search not configured. Select a search provider in Settings.")
  }
  if ((resolved.provider === "tavily" || resolved.provider === "serpapi") && !resolved.apiKey) {
    throw new Error("Web search not configured. Add a Tavily and SerpApi API key in Settings.")
  }
  if (resolved.provider === "searxng" && !resolved.searXngUrl?.trim()) {
    throw new Error("Web search not configured. Add a SearXNG instance URL in Settings.")
  }

  switch (resolved.provider) {
    case "tavily":
      return tavilySearch(query, resolved.apiKey, maxResults)
    case "serpapi":
      return serpApiSearch(query, resolved.apiKey, maxResults, resolved.serpApiEngine ?? "google")
    case "searxng":
      return searxngSearch(query, resolved.searXngUrl ?? "", maxResults, resolved.searXngCategories ?? ["general"])
    default:
      throw new Error(`Unknown search provider: ${resolved.provider}`)
  }
}

// ── SearXNG ────────────────────────────────────────────────────────

function buildSearXngEndpoint(instanceUrl: string): URL {
  const trimmed = instanceUrl.trim()
  const withProto = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`
  const url = new URL(withProto)
  const base = url.pathname.replace(/\/+$/, "")
  url.pathname = base.endsWith("/search") || base === "/search" ? base : `${base}/search`
  url.search = ""
  url.hash = ""
  return url
}

// ── 搜索请求错误处理（tavily/searxng/serpApi 三处同模板收敛） ───────────────
// 仅收敛“网络错重抛 + 非 OK 拼串”两段式；各 provider 的文案、请求体、结果归一化保留原样。
function rethrowSearchNetworkError(err: unknown, message: string): never {
  if (isFetchNetworkError(err)) throw new Error(message)
  throw err
}

async function throwIfSearchFailed(response: Response, provider: string): Promise<void> {
  if (!response.ok) {
    const errorText = await response.text().catch((err) => { logger.warn("web-search", "read error response text failed", { provider, error: toErrorMessage(err) }); return "Unknown error" })
    throw new Error(`${provider} search failed (${response.status}): ${errorText}`)
  }
}

async function searxngSearch(
  query: string,
  instanceUrl: string,
  maxResults: number,
  categories: SearXngCategory[],
): Promise<WebSearchResult[]> {
  let endpoint: URL
  try {
    endpoint = buildSearXngEndpoint(instanceUrl)
  } catch {
    throw new Error("Invalid SearXNG instance URL. Use a valid http(s) URL, for example https://search.example.com.")
  }

  endpoint.searchParams.set("q", query)
  endpoint.searchParams.set("format", "json")
  endpoint.searchParams.set("categories", (categories.length > 0 ? categories : ["general"]).join(","))

  const httpFetch = await getHttpFetch()
  let response: Response
  try {
    response = await httpFetch(endpoint.toString(), {
      method: "GET",
      headers: { Accept: "application/json" },
    })
  } catch (err) {
    rethrowSearchNetworkError(err, "Network error reaching the SearXNG instance. Check the instance URL and whether JSON search is enabled.")
  }

  await throwIfSearchFailed(response, "SearXNG")

  const data = await response.json()
  return normaliseSearXngResults(data, maxResults)
}

function normaliseSearXngResults(data: { results?: unknown[] }, limit: number): WebSearchResult[] {
  return (data.results ?? [])
    .slice(0, limit)
    .map((item) => {
      const r = item as { title?: string; url?: string; content?: string; engine?: string; category?: string }
      const url = r.url ?? ""
      return {
        title: r.title ?? "Untitled",
        url,
        snippet: r.content ?? "",
        source: hostname(url) || r.engine || r.category || "",
      }
    })
    .filter((item) => item.url.length > 0)
}

// ── Tavily ─────────────────────────────────────────────────────────

async function tavilySearch(query: string, apiKey: string, maxResults: number): Promise<WebSearchResult[]> {
  const httpFetch = await getHttpFetch()
  let response: Response
  try {
    response = await httpFetch("https://api.tavily.com/search", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        api_key: apiKey,
        query,
        max_results: maxResults,
        search_depth: "advanced",
        include_answer: false,
      }),
    })
  } catch (err) {
    rethrowSearchNetworkError(err, "Network error reaching api.tavily.com. Check your connectivity and whether the Tavily API key is still valid.")
  }

  await throwIfSearchFailed(response, "Tavily")

  const data = await response.json()
  return (data.results ?? []).map((r: { title: string; url: string; content: string }) => ({
    title: r.title ?? "Untitled",
    url: r.url ?? "",
    snippet: r.content ?? "",
    source: hostname(r.url ?? ""),
  }))
}

// ── SerpApi ────────────────────────────────────────────────────────

async function serpApiSearch(
  query: string,
  apiKey: string,
  maxResults: number,
  engine: SerpApiEngine,
): Promise<WebSearchResult[]> {
  const params = new URLSearchParams({ engine, q: query, api_key: apiKey, num: String(maxResults) })

  const httpFetch = await getHttpFetch()
  let response: Response
  try {
    response = await httpFetch(`https://serpapi.com/search?${params.toString()}`, {
      method: "GET",
      headers: { Accept: "application/json" },
    })
  } catch (err) {
    rethrowSearchNetworkError(err, "Network error reaching serpapi.com. Check your connectivity and whether the SerpApi API key is still valid.")
  }

  await throwIfSearchFailed(response, "SerpApi")

  const data = await response.json()
  if (typeof data.error === "string" && data.error.trim()) {
    throw new Error(`SerpApi search failed: ${data.error}`)
  }

  return normaliseSerpApiResults(data, maxResults)
}

function normaliseSerpApiResults(data: {
  organic_results?: unknown[]
  news_results?: unknown[]
  images_results?: unknown[]
  video_results?: unknown[]
  videos_results?: unknown[]
  shopping_results?: unknown[]
}, limit: number): WebSearchResult[] {
  const raw =
    data.organic_results ??
    data.news_results ??
    data.images_results ??
    data.video_results ??
    data.videos_results ??
    data.shopping_results ??
    []

  return raw.slice(0, limit).map((item) => {
    const r = item as {
      title?: string; link?: string; url?: string; source?: string
      snippet?: string; summary?: string; description?: string
      thumbnail?: string; original?: string; displayed_link?: string
    }
    const url = r.link ?? r.url ?? r.original ?? r.thumbnail ?? ""
    return {
      title: r.title ?? "Untitled",
      url,
      snippet: r.snippet ?? r.summary ?? r.description ?? "",
      source: hostname(url) || r.source || r.displayed_link || "",
    }
  })
}

// ── Utility ────────────────────────────────────────────────────────

function hostname(url: string): string {
  try { return new URL(url).hostname.replace("www.", "") } catch (err) { logger.warn("web-search", "invalid URL in hostname", { url, error: toErrorMessage(err) }); return "" }
}

export function providerRequiresApiKey(provider: string): boolean {
  return provider !== "none" && provider !== "local"
}

// ── Shared HTTP retry + timeout fetch primitive (Phase 3 Wave 3C) ──────────

export interface HttpRetryOptions {
  maxAttempts?: number
  baseMs?: number
  maxMs?: number
  jitterMs?: number
  signal?: AbortSignal
  sleep?: (ms: number) => Promise<void>
  onRetry?: (attempt: number, error: unknown, delayMs: number) => void
}

const DEFAULT_HTTP_MAX_ATTEMPTS = 3
const DEFAULT_HTTP_BASE_BACKOFF_MS = 200
const DEFAULT_HTTP_MAX_BACKOFF_MS = 2000
const DEFAULT_HTTP_JITTER_MS = 50
const DEFAULT_HTTP_TIMEOUT_MS = 6000

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function withPromiseTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`${label} timeout ${timeoutMs}ms`)),
      timeoutMs,
    )
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (err) => {
        clearTimeout(timer)
        reject(err)
      },
    )
  })
}

/**
 * 主链共享的指数退避重试原语（供主搜索与拆书外部资料抓取共用）：
 * - 默认最多 3 次，退避 `min(baseMs * 2^(attempt-1), maxMs) + jitter`
 * - 收到 AbortSignal 立即停止不重试
 */
export async function withHttpRetry<T>(
  fn: () => Promise<T>,
  options: HttpRetryOptions = {},
): Promise<T> {
  const {
    maxAttempts = DEFAULT_HTTP_MAX_ATTEMPTS,
    baseMs = DEFAULT_HTTP_BASE_BACKOFF_MS,
    maxMs = DEFAULT_HTTP_MAX_BACKOFF_MS,
    jitterMs = DEFAULT_HTTP_JITTER_MS,
    signal,
    sleep = defaultSleep,
    onRetry,
  } = options

  let attempt = 0
  while (true) {
    attempt++
    if (signal?.aborted) {
      throw new Error("aborted")
    }
    try {
      return await fn()
    } catch (err) {
      if (signal?.aborted || attempt >= maxAttempts) {
        throw err
      }
      const exp = Math.min(baseMs * 2 ** (attempt - 1), maxMs)
      const jitter = Math.random() * jitterMs
      const delayMs = Math.floor(exp + jitter)
      onRetry?.(attempt, err, delayMs)
      await sleep(delayMs)
    }
  }
}

export interface FetchWithHttpRetryOptions extends HttpRetryOptions {
  label?: string
  timeoutMs?: number
  fetchFn?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
}

/**
 * 主链共享的带超时与 5xx/429 重试 HTTP 请求原语（4xx 除 429 外不重试）。
 */
export async function fetchWithHttpRetry(
  url: string,
  init?: RequestInit,
  options: FetchWithHttpRetryOptions = {},
): Promise<Response> {
  const {
    label = "web-search",
    timeoutMs = DEFAULT_HTTP_TIMEOUT_MS,
    fetchFn,
    ...retryOptions
  } = options
  return withHttpRetry(
    async () => {
      const runner = fetchFn ?? (await getHttpFetch())
      const resp = await withPromiseTimeout(runner(url, init), timeoutMs, label)
      if (resp.status >= 500 || resp.status === 429) {
        throw new Error(`${label} HTTP ${resp.status}`)
      }
      return resp
    },
    retryOptions,
  )
}
