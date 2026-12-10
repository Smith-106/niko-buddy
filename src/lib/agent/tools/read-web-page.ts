import { safeFetchWebPageViaRust } from "@/commands/web-fetch"
import type { Tool } from "../types"
import { getHttpFetch, isPrivateOrReservedHostname } from "@/lib/tauri-fetch"
import { toErrorMessage } from "@/lib/utils"

interface FetchResponseLike {
  ok: boolean
  status: number
  type?: ResponseType | string
  headers?: {
    get(name: string): string | null
  }
  text(): Promise<string>
}

interface ReadWebPageDeps {
  fetchPage?: (url: string, init?: RequestInit) => Promise<FetchResponseLike>
}


interface ReadWebPageToolResult {
  status: "ok" | "error"
  url: string
  title?: string
  content: string
  truncated: boolean
  message?: string
}

const MAX_WEB_FETCH_REDIRECTS = 5
const WEB_FETCH_TIMEOUT_MS = 20_000
const MIN_HTML_PRESLICE_CHARS = 120_000

function createTimedFetchSignal(
  outerSignal?: AbortSignal,
  timeoutMs = WEB_FETCH_TIMEOUT_MS,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController()
  const onOuterAbort = () => {
    controller.abort(outerSignal?.reason ?? new Error("网页读取已取消"))
  }
  if (outerSignal?.aborted) {
    onOuterAbort()
    return { signal: controller.signal, cleanup: () => {} }
  }
  outerSignal?.addEventListener("abort", onOuterAbort, { once: true })
  const timer = setTimeout(() => {
    controller.abort(new Error(`网页读取超时（>${Math.round(timeoutMs / 1000)}s）`))
  }, timeoutMs)
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer)
      outerSignal?.removeEventListener("abort", onOuterAbort)
    },
  }
}

function raceWithAbortSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(
      signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason || "网页读取已取消")),
    )
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(
        signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason || "网页读取已取消")),
      )
    }
    signal.addEventListener("abort", onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort)
        resolve(value)
      },
      (err) => {
        signal.removeEventListener("abort", onAbort)
        reject(err)
      },
    )
  })
}

const hasTauriBridge = (): boolean =>
  typeof window !== "undefined" && "__TAURI_INTERNALS__" in window

function toPositiveInteger(value: unknown, fallback: number, max: number): number {
  const n = typeof value === "number" ? value : Number(value)
  if (!Number.isFinite(n) || n <= 0) return fallback
  return Math.min(max, Math.floor(n))
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
}

function extractTitle(html: string): string | undefined {
  const match = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)
  return match ? decodeHtmlEntities(match[1].replace(/\s+/g, " ").trim()) : undefined
}

function stripHtml(html: string): string {
  return decodeHtmlEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim(),
  )
}

function parseHttpUrl(rawUrl: string): URL | null {
  try {
    const url = new URL(rawUrl)
    return url.protocol === "http:" || url.protocol === "https:" ? url : null
  } catch {
    return null
  }
}

/**
 * 严格公网 SSRF 校验（零私网例外：禁用 LL-1 本地代理豁免）。
 */
function assertStrictPublicWebUrl(url: URL): string | null {
  if (url.username || url.password) {
    return "禁止访问携带用户名或密码的网页地址（SSRF 拦截）。"
  }
  if (isPrivateOrReservedHostname(url.hostname)) {
    return `禁止访问内网或保留地址 ${url.hostname}（SSRF 拦截）。`
  }
  return null
}

function formatSuccessResult(
  finalUrl: string,
  contentType: string,
  rawText: string,
  maxChars: number,
): string {
  const preSliceLimit = Math.max(maxChars * 12, MIN_HTML_PRESLICE_CHARS)
  const wasPreSliced = rawText.length > preSliceLimit
  const workingText = wasPreSliced ? rawText.slice(0, preSliceLimit) : rawText
  const looksHtml = /html/i.test(contentType) || /<html|<title|<body/i.test(workingText)
  // 优先从裁剪窗口提取 <title>；极端情况下 <title> 位于窗口外时仅扫描正文头部，避免整页正则卡顿。
  const title = looksHtml
    ? (extractTitle(workingText) ?? (wasPreSliced ? extractTitle(rawText) : undefined))
    : undefined
  const cleaned = looksHtml ? stripHtml(workingText) : workingText.replace(/\s+/g, " ").trim()
  const truncated = cleaned.length > maxChars || wasPreSliced
  const content = cleaned.length > maxChars ? cleaned.slice(0, maxChars) : cleaned

  const result: ReadWebPageToolResult = {
    status: "ok",
    url: finalUrl,
    title,
    content,
    truncated,
    message: truncated ? `网页正文超过 ${maxChars} 字符，已截断。` : undefined,
  }
  return JSON.stringify(result)
}

function formatErrorResult(url: string, message: string): string {
  const result: ReadWebPageToolResult = {
    status: "error",
    url,
    content: "",
    truncated: false,
    message,
  }
  return JSON.stringify(result)
}

export function createReadWebPageTool(deps: ReadWebPageDeps = {}): Tool {
  return {
    name: "read_web_page",
    description: "读取指定网页正文。仅支持公网 http/https 地址，用于在 web_search 返回结果后读取页面内容。",
    category: "read",
    parameters: {
      url: { type: "string", description: "要读取的网页 URL", required: true },
      maxChars: { type: "integer", description: "最多返回字符数，默认 6000，最大 20000" },
    },
    execute: async (params, signal) => {
      const rawUrl = String(params.url ?? "").trim()
      const url = parseHttpUrl(rawUrl)
      const maxChars = toPositiveInteger(params.maxChars, 6000, 20000)

      if (!url) {
        return formatErrorResult(rawUrl, "网页地址无效，只支持 http 或 https URL。")
      }
      const initialSsrfErr = assertStrictPublicWebUrl(url)
      if (initialSsrfErr) {
        return formatErrorResult(url.toString(), initialSsrfErr)
      }

      const timed = createTimedFetchSignal(signal, WEB_FETCH_TIMEOUT_MS)
      try {
        if (timed.signal.aborted) {
          throw timed.signal.reason instanceof Error
            ? timed.signal.reason
            : new Error("网页读取已取消")
        }
        if (!deps.fetchPage && hasTauriBridge()) {
          const safeResp = await raceWithAbortSignal(
            safeFetchWebPageViaRust(url.toString(), MAX_WEB_FETCH_REDIRECTS),
            timed.signal,
          )
          if (safeResp.status < 200 || safeResp.status >= 300) {
            return formatErrorResult(
              safeResp.finalUrl || url.toString(),
              `网页读取失败，HTTP 状态码：${safeResp.status}`,
            )
          }
          return formatSuccessResult(
            safeResp.finalUrl || url.toString(),
            safeResp.contentType ?? "",
            safeResp.body ?? "",
            maxChars,
          )
        }

        const fetchPage = deps.fetchPage ?? await getHttpFetch()
        let currentUrl = url
        for (let hop = 0; hop <= MAX_WEB_FETCH_REDIRECTS; hop += 1) {
          const hopSsrfErr = assertStrictPublicWebUrl(currentUrl)
          if (hopSsrfErr) {
            return formatErrorResult(currentUrl.toString(), hopSsrfErr)
          }

          const response = await fetchPage(currentUrl.toString(), {
            method: "GET",
            headers: { Accept: "text/html,text/plain;q=0.9,*/*;q=0.8" },
            redirect: "manual",
            signal: timed.signal,
          })

          if (response.type === "opaqueredirect") {
            return formatErrorResult(
              currentUrl.toString(),
              "网页读取被拦截：收到不可审查的 opaqueredirect 重定向响应（SSRF fail-closed）。",
            )
          }

          if (response.status >= 300 && response.status < 400) {
            if (hop >= MAX_WEB_FETCH_REDIRECTS) {
              return formatErrorResult(
                currentUrl.toString(),
                `网页重定向次数超过上限（${MAX_WEB_FETCH_REDIRECTS}），已中止。`,
              )
            }
            const location = response.headers?.get("location")?.trim() ?? ""
            if (!location) {
              return formatErrorResult(
                currentUrl.toString(),
                "网页读取被拦截：收到 3xx 重定向但缺少 Location 响应头（SSRF fail-closed）。",
              )
            }
            let nextUrl: URL
            try {
              nextUrl = new URL(location, currentUrl)
            } catch {
              return formatErrorResult(
                currentUrl.toString(),
                `网页重定向目标无效：${location}`,
              )
            }
            if (nextUrl.protocol !== "http:" && nextUrl.protocol !== "https:") {
              return formatErrorResult(
                nextUrl.toString(),
                "网页重定向目标协议无效，只支持 http 或 https URL（SSRF 拦截）。",
              )
            }
            const redirectSsrfErr = assertStrictPublicWebUrl(nextUrl)
            if (redirectSsrfErr) {
              return formatErrorResult(nextUrl.toString(), redirectSsrfErr)
            }
            currentUrl = nextUrl
            continue
          }

          if (!response.ok) {
            return formatErrorResult(
              currentUrl.toString(),
              `网页读取失败，HTTP 状态码：${response.status}`,
            )
          }

          const contentType = response.headers?.get("content-type") ?? ""
          const rawText = await raceWithAbortSignal(response.text(), timed.signal)
          return formatSuccessResult(currentUrl.toString(), contentType, rawText, maxChars)
        }

        return formatErrorResult(
          currentUrl.toString(),
          `网页重定向次数超过上限（${MAX_WEB_FETCH_REDIRECTS}），已中止。`,
        )
      } catch (error) {
        return formatErrorResult(url.toString(), `网页读取失败：${toErrorMessage(error)}`)
      } finally {
        timed.cleanup()
      }
    },
  }
}
