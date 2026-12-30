// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * W2-3: Ollama 本地模型能力发现（`POST /api/show`，2s 短超时 + 内存缓存 + 静态回退）。
 * 位于共享层 `src/lib/`，供设置页模型列表与端侧 SLM 适配器共用，避免跨层边界违规。
 */

import { getHttpFetch } from "@/lib/tauri-fetch"
import { logger, toErrorMessage } from "@/lib/utils"

const DEFAULT_OLLAMA_BASE_URL = "http://localhost:11434"
const OLLAMA_CAPABILITIES_CACHE_TTL_MS = 5 * 60 * 1000

export interface OllamaModelCapabilities {
  tools: boolean
  thinking: boolean
  vision: boolean
  contextLength: number
  source: "ollama_show" | "static_fallback"
}

const ollamaCapabilitiesCache = new Map<
  string,
  { value: OllamaModelCapabilities; expiresAt: number }
>()

function inferStaticOllamaModelCapabilities(model: string): OllamaModelCapabilities {
  const lower = model.trim().toLowerCase()
  const thinking = /(?:deepseek-r1|qwq|qwen3|gpt-oss|o1|o3|thinking|r1)/.test(lower)
  const vision = /(?:llava|vision|vl\b|-vl|minicpm-v|moondream|gemma3|pixtral)/.test(lower)
  const tools =
    /(?:qwen2\.5|qwen3|llama3\.[1-9]|mistral|mixtral|command-r|firefunction|hermes|glm4|gemma3)/.test(
      lower,
    )
  const contextLength = /(?:qwen2\.5|qwen3|llama3\.[1-9]|gemma3)/.test(lower) ? 32768 : 8192
  return { tools, thinking, vision, contextLength, source: "static_fallback" }
}

function extractContextLengthFromShowResponse(data: {
  model_info?: Record<string, unknown>
  parameters?: string
}): number | null {
  if (data.model_info && typeof data.model_info === "object") {
    for (const [key, val] of Object.entries(data.model_info)) {
      if (
        key.endsWith(".context_length")
        && typeof val === "number"
        && Number.isFinite(val)
        && val > 0
      ) {
        return Math.floor(val)
      }
    }
  }
  if (typeof data.parameters === "string") {
    const m = data.parameters.match(/\bnum_ctx\s+(\d+)/i)
    if (m) {
      const parsed = Number.parseInt(m[1]!, 10)
      if (Number.isFinite(parsed) && parsed > 0) return parsed
    }
  }
  return null
}

/**
 * 通过 Ollama `POST /api/show`（2s 短超时 + 5 分钟内存缓存）探测模型真实能力
 * （`tools` / `thinking` / `vision` / `contextLength`）；离线或超时透明回退静态推断。
 */
export async function probeOllamaModelCapabilities(
  model: string,
  baseUrl = DEFAULT_OLLAMA_BASE_URL,
  timeoutMs = 2000,
  options?: { bypassCache?: boolean; signal?: AbortSignal },
): Promise<OllamaModelCapabilities> {
  const trimmedModel = model.trim()
  const cleanUrl = baseUrl.replace(/\/+$/, "")
  if (!trimmedModel) {
    return inferStaticOllamaModelCapabilities("")
  }
  const cacheKey = `${cleanUrl}::${trimmedModel}`
  const now = Date.now()
  if (!options?.bypassCache) {
    const cached = ollamaCapabilitiesCache.get(cacheKey)
    if (cached && cached.expiresAt > now) {
      return cached.value
    }
  }

  const fallback = inferStaticOllamaModelCapabilities(trimmedModel)
  const externalSignal = options?.signal
  if (externalSignal?.aborted) {
    return fallback
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const onExternalAbort = (): void => {
    controller.abort()
  }
  if (externalSignal) {
    externalSignal.addEventListener("abort", onExternalAbort, { once: true })
  }

  try {
    const httpFetch = await getHttpFetch()
    const resp = await httpFetch(`${cleanUrl}/api/show`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: trimmedModel }),
      redirect: "error",
      signal: controller.signal,
    })
    if (
      resp.type === "opaqueredirect"
      || resp.redirected
      || (resp.status >= 300 && resp.status < 400)
    ) {
      logger.warn("ollama-capabilities", "blocked redirect on /api/show, using static fallback", {
        model: trimmedModel,
        status: resp.status,
      })
      return fallback
    }
    if (!resp.ok) {
      return fallback
    }
    const data = (await resp.json()) as {
      capabilities?: unknown
      model_info?: Record<string, unknown>
      parameters?: string
    }
    const caps = Array.isArray(data.capabilities)
      ? new Set(
          data.capabilities
            .filter((c): c is string => typeof c === "string")
            .map((c) => c.toLowerCase()),
        )
      : null
    const ctxLen = extractContextLengthFromShowResponse(data)
    const resolved: OllamaModelCapabilities = {
      tools: caps ? caps.has("tools") : fallback.tools,
      thinking: caps ? caps.has("thinking") : fallback.thinking,
      vision: caps ? caps.has("vision") : fallback.vision,
      contextLength: ctxLen ?? fallback.contextLength,
      source: "ollama_show",
    }
    ollamaCapabilitiesCache.set(cacheKey, {
      value: resolved,
      expiresAt: now + OLLAMA_CAPABILITIES_CACHE_TTL_MS,
    })
    return resolved
  } catch (err) {
    logger.warn("ollama-capabilities", "probe /api/show failed, using static fallback", {
      model: trimmedModel,
      error: toErrorMessage(err),
    })
    return fallback
  } finally {
    clearTimeout(timer)
    if (externalSignal) {
      externalSignal.removeEventListener("abort", onExternalAbort)
    }
  }
}
