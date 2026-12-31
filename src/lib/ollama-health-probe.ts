// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * 本地 Ollama（严格回环 127.0.0.1 / localhost / [::1]）一键健康探测与能力聚合模块。
 * 位于共享层 `src/lib/`，复用 `getHttpFetch()`（底层 `safe_http_fetch`）与
 * `probeOllamaModelCapabilities`，严禁任何外网或局域网出站请求及跨主机重定向。
 */

import {
  probeOllamaModelCapabilities,
  type OllamaModelCapabilities,
} from "@/lib/ollama-model-capabilities"
import { getHttpFetch } from "@/lib/tauri-fetch"
import { toErrorMessage } from "@/lib/utils"

export const DEFAULT_LOCAL_OLLAMA_BASE_URL = "http://127.0.0.1:11434"

const DEFAULT_TAGS_TIMEOUT_MS = 3000
const DEFAULT_CAPABILITY_TIMEOUT_MS = 2000
const DEFAULT_TOTAL_TIMEOUT_MS = 6000
const DEFAULT_MAX_CAPABILITY_PROBES = 24
const CAPABILITY_PROBE_CONCURRENCY = 4

function createAbortError(message = "The operation was aborted."): Error {
  const err = new Error(message)
  err.name = "AbortError"
  return err
}

function isExternalSignalAborted(signal?: AbortSignal): boolean {
  return Boolean(signal?.aborted)
}

function getExternalAbortError(signal?: AbortSignal): Error {
  const reason = signal?.reason
  if (reason instanceof Error && reason.name === "AbortError") {
    return reason
  }
  return createAbortError(
    reason instanceof Error && reason.message ? reason.message : "The operation was aborted.",
  )
}

async function raceWithRemainingBudget<T>(
  task: Promise<T>,
  remainingMs: number,
  externalSignal: AbortSignal | undefined,
  fallback: () => T,
): Promise<T> {
  if (isExternalSignalAborted(externalSignal)) {
    throw getExternalAbortError(externalSignal)
  }
  if (remainingMs <= 0) {
    return fallback()
  }
  return await new Promise<T>((resolve, reject) => {
    let settled = false
    const onExternalAbort = (): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(getExternalAbortError(externalSignal))
    }
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      externalSignal?.removeEventListener("abort", onExternalAbort)
      resolve(fallback())
    }, remainingMs)
    if (externalSignal) {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true })
    }
    task.then(
      (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        externalSignal?.removeEventListener("abort", onExternalAbort)
        resolve(value)
      },
      (err) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        externalSignal?.removeEventListener("abort", onExternalAbort)
        reject(err)
      },
    )
  })
}

const STRICT_LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"])
const STRICT_RAW_AUTHORITY_RE = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::(\d{1,5}))?$/i
const EMBEDDING_MODEL_NAME_RE =
  /(?:embed|embedding|bge-|gte-|e5-|minilm|paraphrase-multilingual|snowflake-arctic-embed)/i
const EMBEDDING_FAMILY_RE = /(?:bert|nomic-bert|xlm-roberta|embed)/i

export type OllamaCapabilityBadge = "embedding" | "tools" | "thinking" | "vision"

export interface LocalOllamaModelInfo {
  name: string
  sizeBytes: number | null
  parameterSize: string | null
  quantizationLevel: string | null
  family: string | null
  contextLength: number
  capabilities: {
    embedding: boolean
    tools: boolean
    thinking: boolean
    vision: boolean
  }
  capabilityBadges: OllamaCapabilityBadge[]
  capabilitySource: OllamaModelCapabilities["source"]
}

export type LocalOllamaHealthStatus = "online" | "offline" | "blocked"

export type LocalOllamaHealthErrorCode =
  | "invalid_url"
  | "non_loopback"
  | "redirect_blocked"
  | "timeout"
  | "http_error"
  | "network_error"

export interface LocalOllamaHealthResult {
  status: LocalOllamaHealthStatus
  baseUrl: string
  latencyMs: number | null
  models: LocalOllamaModelInfo[]
  errorCode?: LocalOllamaHealthErrorCode
  errorMessage?: string
}

export interface ProbeLocalOllamaOptions {
  timeoutMs?: number
  capabilityTimeoutMs?: number
  /** 整次健康探测（含 /api/tags 与全部 /api/show）的共享总超时预算（毫秒）。 */
  totalTimeoutMs?: number
  bypassCapabilityCache?: boolean
  maxCapabilityProbes?: number
  signal?: AbortSignal
}

interface ParsedTagModel {
  name: string
  sizeBytes: number | null
  parameterSize: string | null
  quantizationLevel: string | null
  family: string | null
  families: string[]
}

/**
 * 严格白名单校验本地 Ollama 端点：
 * 仅允许 `http://127.0.0.1[:port]`、`http://localhost[:port]`、`http://[::1][:port]`，
 * 拒绝任何非 http 协议、userinfo 凭据、公网域名/IP、局域网 RFC1918 / `0.0.0.0` / `*.local`、
 * 以及十六进制/整数/短段 IP 伪装；返回规范化后的 origin（去除尾部路径如 `/v1`）。
 */
export function assertLoopbackOllamaBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim()
  if (!trimmed) {
    throw new Error("[OLLAMA-LOOPBACK] Local Ollama URL is empty.")
  }

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch (err) {
    console.warn("[ollama-health-probe] invalid URL syntax:", err)
    throw new Error("[OLLAMA-LOOPBACK] Invalid local Ollama URL.")
  }

  if (parsed.protocol !== "http:") {
    throw new Error(
      `[OLLAMA-LOOPBACK] Blocked non-http protocol "${parsed.protocol}". Only http:// loopback endpoints are allowed.`,
    )
  }

  if (parsed.username || parsed.password) {
    throw new Error("[OLLAMA-LOOPBACK] Blocked URL with embedded credentials (userinfo).")
  }

  if (parsed.search || parsed.hash) {
    throw new Error("[OLLAMA-LOOPBACK] Query strings and fragments are not allowed in local Ollama URL.")
  }

  const afterScheme = trimmed.slice("http://".length)
  const rawAuthority = afterScheme.split(/[/?#]/, 1)[0] ?? ""
  if (rawAuthority.includes("@")) {
    throw new Error("[OLLAMA-LOOPBACK] Blocked URL with embedded credentials (userinfo).")
  }

  const authorityMatch = STRICT_RAW_AUTHORITY_RE.exec(rawAuthority)
  if (!authorityMatch) {
    throw new Error(
      `[OLLAMA-LOOPBACK] Blocked non-loopback host "${rawAuthority}". Only 127.0.0.1, localhost, and [::1] are allowed.`,
    )
  }

  const rawPort = authorityMatch[1]
  if (rawPort !== undefined) {
    const portNum = Number.parseInt(rawPort, 10)
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      throw new Error(
        `[OLLAMA-LOOPBACK] Blocked invalid port "${rawPort}". Only ports 1..65535 are allowed.`,
      )
    }
  }

  const normalizedHost = parsed.hostname.toLowerCase()
  if (!STRICT_LOOPBACK_HOSTS.has(normalizedHost)) {
    throw new Error(
      `[OLLAMA-LOOPBACK] Blocked non-loopback hostname "${parsed.hostname}". Only 127.0.0.1, localhost, and [::1] are allowed.`,
    )
  }

  return `${parsed.protocol}//${parsed.host}`
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null
}

function asPositiveFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null
}

function parseSingleTagItem(item: unknown): ParsedTagModel | null {
  if (!item || typeof item !== "object") return null
  const record = item as Record<string, unknown>
  const name = asNonEmptyString(record.name) ?? asNonEmptyString(record.model)
  if (!name) return null

  const details =
    record.details && typeof record.details === "object"
      ? (record.details as Record<string, unknown>)
      : null
  const families = Array.isArray(details?.families)
    ? details.families.filter((f): f is string => typeof f === "string" && f.trim().length > 0)
    : []

  return {
    name,
    sizeBytes: asPositiveFiniteNumber(record.size),
    parameterSize: asNonEmptyString(details?.parameter_size),
    quantizationLevel: asNonEmptyString(details?.quantization_level),
    family: asNonEmptyString(details?.family),
    families,
  }
}

function parseOllamaTagsPayload(payload: unknown): ParsedTagModel[] {
  if (!payload || typeof payload !== "object") return []
  const rawModels = (payload as { models?: unknown }).models
  if (!Array.isArray(rawModels)) return []

  const seen = new Set<string>()
  const parsed: ParsedTagModel[] = []
  for (const item of rawModels) {
    const model = parseSingleTagItem(item)
    if (!model || seen.has(model.name)) continue
    seen.add(model.name)
    parsed.push(model)
  }
  return parsed.sort((a, b) => a.name.localeCompare(b.name))
}

function inferEmbeddingCapability(model: ParsedTagModel): boolean {
  if (EMBEDDING_MODEL_NAME_RE.test(model.name)) return true
  if (model.family && EMBEDDING_FAMILY_RE.test(model.family)) return true
  return model.families.some((fam) => EMBEDDING_FAMILY_RE.test(fam))
}

function buildCapabilityBadges(caps: {
  embedding: boolean
  tools: boolean
  thinking: boolean
  vision: boolean
}): OllamaCapabilityBadge[] {
  const badges: OllamaCapabilityBadge[] = []
  if (caps.embedding) badges.push("embedding")
  if (caps.tools) badges.push("tools")
  if (caps.thinking) badges.push("thinking")
  if (caps.vision) badges.push("vision")
  return badges
}

function isRedirectResponseBlocked(response: Response, expectedOrigin: string): boolean {
  if (response.type === "opaqueredirect" || response.redirected) {
    return true
  }
  if (response.status >= 300 && response.status < 400) {
    return true
  }
  if (response.url) {
    try {
      const resolvedOrigin = assertLoopbackOllamaBaseUrl(response.url)
      if (resolvedOrigin !== expectedOrigin) {
        return true
      }
    } catch (err) {
      console.warn("[ollama-health-probe] response url failed loopback check:", err)
      return true
    }
  }
  return false
}

function classifyProbeError(err: unknown): {
  status: "offline" | "blocked"
  errorCode: LocalOllamaHealthErrorCode
  errorMessage: string
} {
  const message = toErrorMessage(err)
  if (/redirect|opaqueredirect/i.test(message)) {
    return { status: "blocked", errorCode: "redirect_blocked", errorMessage: message }
  }
  if (
    (err instanceof Error && err.name === "AbortError")
    || /aborted|timeout|timed out/i.test(message)
  ) {
    return { status: "offline", errorCode: "timeout", errorMessage: message }
  }
  return { status: "offline", errorCode: "network_error", errorMessage: message }
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  mapper: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let nextIndex = 0
  const workerCount = Math.min(Math.max(1, concurrency), items.length)

  const runWorker = async (): Promise<void> => {
    while (nextIndex < items.length) {
      const current = nextIndex
      nextIndex += 1
      results[current] = await mapper(items[current]!, current)
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => runWorker()))
  return results
}

function buildCombinedAbortSignal(
  timeoutMs: number,
  externalSignal?: AbortSignal,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const onExternalAbort = (): void => {
    controller.abort()
  }
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort()
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true })
    }
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer)
      if (externalSignal) {
        externalSignal.removeEventListener("abort", onExternalAbort)
      }
    },
  }
}

async function enrichModelsWithCapabilities(
  parsedModels: readonly ParsedTagModel[],
  normalizedBaseUrl: string,
  deadlineMs: number,
  options?: ProbeLocalOllamaOptions,
): Promise<LocalOllamaModelInfo[]> {
  const capabilityTimeoutMs = options?.capabilityTimeoutMs ?? DEFAULT_CAPABILITY_TIMEOUT_MS
  const maxProbes = Math.max(0, options?.maxCapabilityProbes ?? DEFAULT_MAX_CAPABILITY_PROBES)
  const bypassCache = options?.bypassCapabilityCache === true
  const externalSignal = options?.signal

  if (isExternalSignalAborted(externalSignal)) {
    throw getExternalAbortError(externalSignal)
  }

  const staticFallback = (): OllamaModelCapabilities => ({
    tools: false,
    thinking: false,
    vision: false,
    contextLength: 8192,
    source: "static_fallback",
  })

  return await mapWithConcurrency(
    parsedModels,
    CAPABILITY_PROBE_CONCURRENCY,
    async (item, index): Promise<LocalOllamaModelInfo> => {
      if (isExternalSignalAborted(externalSignal)) {
        throw getExternalAbortError(externalSignal)
      }
      const remainingMs = deadlineMs - Date.now()
      const shouldProbeShow = index < maxProbes && remainingMs > 0
      const effectiveTimeoutMs = Math.max(1, Math.min(capabilityTimeoutMs, remainingMs))
      const probed = shouldProbeShow
        ? await raceWithRemainingBudget(
            probeOllamaModelCapabilities(item.name, normalizedBaseUrl, effectiveTimeoutMs, {
              bypassCache,
              signal: externalSignal,
            }),
            remainingMs,
            externalSignal,
            staticFallback,
          )
        : staticFallback()

      const embedding = inferEmbeddingCapability(item)
      const capabilities = {
        embedding,
        tools: probed.tools,
        thinking: probed.thinking,
        vision: probed.vision,
      }

      return {
        name: item.name,
        sizeBytes: item.sizeBytes,
        parameterSize: item.parameterSize,
        quantizationLevel: item.quantizationLevel,
        family: item.family,
        contextLength: probed.contextLength,
        capabilities,
        capabilityBadges: buildCapabilityBadges(capabilities),
        capabilitySource: probed.source,
      }
    },
  )
}

/**
 * 探测本地严格回环 Ollama 服务健康状态：
 * 1. 先执行 `assertLoopbackOllamaBaseUrl`，非回环 URL 立即阻断且不发起任何网络请求；
 * 2. 经 `getHttpFetch()` 请求 `GET /api/tags`（`redirect: "error"` 拒绝跨主机重定向）；
 * 3. 解析已安装模型清单，并复用 `probeOllamaModelCapabilities` 聚合上下文窗口与能力徽章。
 */
export async function probeLocalOllamaHealth(
  rawBaseUrl: string = DEFAULT_LOCAL_OLLAMA_BASE_URL,
  options?: ProbeLocalOllamaOptions,
): Promise<LocalOllamaHealthResult> {
  let normalizedBaseUrl: string
  try {
    normalizedBaseUrl = assertLoopbackOllamaBaseUrl(rawBaseUrl)
  } catch (err) {
    console.warn("[ollama-health-probe] rejected non-loopback endpoint:", err)
    const errorMessage = toErrorMessage(err)
    const errorCode: LocalOllamaHealthErrorCode = /empty|Invalid local Ollama URL/i.test(errorMessage)
      ? "invalid_url"
      : "non_loopback"
    return {
      status: "blocked",
      baseUrl: rawBaseUrl.trim(),
      latencyMs: null,
      models: [],
      errorCode,
      errorMessage,
    }
  }

  if (isExternalSignalAborted(options?.signal)) {
    throw getExternalAbortError(options?.signal)
  }

  const startedAt = Date.now()
  const requestedTagsTimeoutMs = options?.timeoutMs ?? DEFAULT_TAGS_TIMEOUT_MS
  const capabilityTimeoutMs = options?.capabilityTimeoutMs ?? DEFAULT_CAPABILITY_TIMEOUT_MS
  const totalBudgetMs =
    typeof options?.totalTimeoutMs === "number" &&
    Number.isFinite(options.totalTimeoutMs) &&
    options.totalTimeoutMs > 0
      ? Math.floor(options.totalTimeoutMs)
      : Math.max(DEFAULT_TOTAL_TIMEOUT_MS, requestedTagsTimeoutMs + capabilityTimeoutMs)
  const deadlineMs = startedAt + totalBudgetMs
  const tagsTimeoutMs = Math.max(1, Math.min(requestedTagsTimeoutMs, totalBudgetMs))
  const { signal, cleanup } = buildCombinedAbortSignal(tagsTimeoutMs, options?.signal)

  try {
    const httpFetch = await getHttpFetch()
    const response = await httpFetch(`${normalizedBaseUrl}/api/tags`, {
      method: "GET",
      headers: { Accept: "application/json" },
      redirect: "error",
      signal,
    })
    const latencyMs = Math.max(0, Date.now() - startedAt)

    if (isRedirectResponseBlocked(response, normalizedBaseUrl)) {
      return {
        status: "blocked",
        baseUrl: normalizedBaseUrl,
        latencyMs,
        models: [],
        errorCode: "redirect_blocked",
        errorMessage: "[OLLAMA-LOOPBACK] Blocked redirect response from local Ollama probe.",
      }
    }

    if (!response.ok) {
      return {
        status: "offline",
        baseUrl: normalizedBaseUrl,
        latencyMs,
        models: [],
        errorCode: "http_error",
        errorMessage: `HTTP ${response.status}`,
      }
    }

    const payload: unknown = await response.json()
    const parsedModels = parseOllamaTagsPayload(payload)
    const models = await enrichModelsWithCapabilities(
      parsedModels,
      normalizedBaseUrl,
      deadlineMs,
      options,
    )

    return {
      status: "online",
      baseUrl: normalizedBaseUrl,
      latencyMs,
      models,
    }
  } catch (err) {
    // 外部 AbortSignal 主动取消时严禁吞掉 AbortError，原样向上抛出由调用方处理。
    if (isExternalSignalAborted(options?.signal)) {
      throw err instanceof Error && err.name === "AbortError"
        ? err
        : getExternalAbortError(options?.signal)
    }
    console.warn("[ollama-health-probe] local probe failed:", err)
    const classified = classifyProbeError(err)
    return {
      status: classified.status,
      baseUrl: normalizedBaseUrl,
      latencyMs: Math.max(0, Date.now() - startedAt),
      models: [],
      errorCode: classified.errorCode,
      errorMessage: classified.errorMessage,
    }
  } finally {
    cleanup()
  }
}
