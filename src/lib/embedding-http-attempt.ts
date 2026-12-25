// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * Shared HTTP attempt, URL/provider detection, and UTF-16-safe truncation helpers
 * for single-text (`embedding.ts`) and batch (`embedding-batch.ts`) embedding pipelines.
 */

import { getNovelHostPorts, isNovelHostPortsRegistered } from "@/lib/novel/host-port"
import { getHttpFetch, isFetchNetworkError } from "@/lib/tauri-fetch"
import { logger, toErrorMessage } from "@/lib/utils"
import { normalizeMatryoshkaVector, resolveEmbeddingTargetDim } from "@/lib/vector-index-filter"
import type { EmbeddingConfig } from "@/types/app-config"

const EMBEDDING_MAX_RETRY_DELAY_MS = 15_000

/**
 * Slice a UTF-16 JS string to at most `maxLen` code units without splitting
 * a surrogate pair (avoids lone high surrogates that corrupt JSON/UTF-8 payloads).
 */
export function safeSliceEnd(text: string, maxLen: number): string {
  if (maxLen <= 0) return ""
  if (maxLen >= text.length) return text
  const code = text.charCodeAt(maxLen - 1)
  if (code >= 0xd800 && code <= 0xdbff) {
    return text.slice(0, maxLen - 1)
  }
  return text.slice(0, maxLen)
}

export function isValidEmbeddingVector(value: unknown): value is number[] {
  return Array.isArray(value)
    && value.length > 0
    && value.every((item) => typeof item === "number" && Number.isFinite(item))
}

export function isGoogleEmbeddingUrl(endpoint: string): boolean {
  const lower = endpoint.toLowerCase()
  return lower.includes("generativelanguage.googleapis.com")
    || /:embedcontent(\?|$)/i.test(lower)
}

export function isDashScopeEmbeddingUrl(endpoint: string): boolean {
  const lower = endpoint.toLowerCase()
  return lower.includes("dashscope.aliyuncs.com") && lower.includes("/embeddings/")
}

export function resolveOpenAiEmbeddingUrl(endpoint: string): string {
  const trimmed = endpoint.trim().replace(/\/+$/, "")
  if (/\/embeddings$/i.test(trimmed)) return trimmed
  return `${trimmed}/embeddings`
}

export function resolveEmbeddingOfflineMode(explicitOfflineMode?: boolean): boolean {
  if (explicitOfflineMode !== undefined) return explicitOfflineMode
  return isNovelHostPortsRegistered()
    ? (getNovelHostPorts().wikiStore?.getState().offlineMode ?? false)
    : false
}

function computeTransientBackoffMs(resp: Response, attempt: number, baseDelayMs: number): number {
  const rawRetryAfter = resp.headers?.get?.("Retry-After")?.trim()
  if (rawRetryAfter) {
    const secs = Number(rawRetryAfter)
    if (Number.isFinite(secs) && secs >= 0) {
      return Math.min(EMBEDDING_MAX_RETRY_DELAY_MS, Math.max(0, secs * 1000))
    }
    const targetMs = Date.parse(rawRetryAfter)
    if (Number.isFinite(targetMs)) {
      return Math.min(EMBEDDING_MAX_RETRY_DELAY_MS, Math.max(0, targetMs - Date.now()))
    }
  }
  const exp = Math.max(0, attempt - 1)
  return Math.min(EMBEDDING_MAX_RETRY_DELAY_MS, Math.max(0, baseDelayMs * 2 ** exp))
}

function shouldRetryTransientStatus(resp: Response, retryOn503?: boolean): boolean {
  if (resp.status === 429) return true
  if (resp.status === 503) {
    return Boolean(retryOn503 || resp.headers?.get?.("Retry-After"))
  }
  return false
}

export interface SingleEmbeddingAttemptParams {
  endpoint: string
  headers: Record<string, string>
  requestBody: unknown
  cfg: EmbeddingConfig
  parseResponse: (payload: unknown) => number[] | null | undefined
  expectedShapeName: string
  timeoutMs: number
  attempt: number
  maxRetries: number
  retryBaseDelayMs: number
  retryOn503?: boolean
  signal?: AbortSignal
  looksLikeOversize: (status: number, body: string) => boolean
}

export type SingleEmbeddingAttemptOutcome =
  | { kind: "ok"; vector: number[] }
  | { kind: "oversize"; status: number; bodyText: string }
  | { kind: "retry_transient"; delayMs: number }
  | { kind: "fatal"; message: string }

async function readNonOkResponseBody(resp: Response): Promise<string> {
  try {
    return await resp.text()
  } catch (err) {
    logger.warn("Embedding", "failed to read non-OK response body", {
      status: resp.status,
      error: toErrorMessage(err),
    })
    return ""
  }
}

function classifyNonOkResponse(
  resp: Response,
  bodyText: string,
  params: SingleEmbeddingAttemptParams,
): SingleEmbeddingAttemptOutcome {
  if (params.looksLikeOversize(resp.status, bodyText)) {
    return { kind: "oversize", status: resp.status, bodyText }
  }
  if (shouldRetryTransientStatus(resp, params.retryOn503) && params.attempt <= params.maxRetries) {
    return {
      kind: "retry_transient",
      delayMs: computeTransientBackoffMs(resp, params.attempt, params.retryBaseDelayMs),
    }
  }
  const suffix = bodyText ? ` — ${bodyText.slice(0, 200)}` : ""
  return {
    kind: "fatal",
    message: `API ${resp.status} ${resp.statusText}${suffix} at ${params.endpoint}`,
  }
}

export async function executeSingleEmbeddingAttempt(
  params: SingleEmbeddingAttemptParams,
): Promise<SingleEmbeddingAttemptOutcome> {
  const attemptController = new AbortController()
  let timedOut = false
  const timer = params.timeoutMs > 0
    ? setTimeout(() => {
        timedOut = true
        attemptController.abort()
      }, params.timeoutMs)
    : undefined
  const onCallerAbort = () => attemptController.abort()
  params.signal?.addEventListener("abort", onCallerAbort, { once: true })
  if (params.signal?.aborted) {
    attemptController.abort()
  }

  try {
    const httpFetch = await getHttpFetch()
    const resp = await httpFetch(params.endpoint, {
      method: "POST",
      headers: params.headers,
      body: JSON.stringify(params.requestBody),
      signal: attemptController.signal,
    })

    if (resp.ok) {
      const data = await resp.json()
      const embedding = params.parseResponse(data)
      if (isValidEmbeddingVector(embedding)) {
        return {
          kind: "ok",
          vector: normalizeMatryoshkaVector(embedding, resolveEmbeddingTargetDim(params.cfg)),
        }
      }
      return {
        kind: "fatal",
        message: `Embedding response missing ${params.expectedShapeName} (got ${JSON.stringify(data).slice(0, 200)})`,
      }
    }

    const bodyText = await readNonOkResponseBody(resp)
    return classifyNonOkResponse(resp, bodyText, params)
  } catch (err) {
    if (params.signal?.aborted) {
      return { kind: "fatal", message: "Embedding request cancelled" }
    }
    if (timedOut) {
      return {
        kind: "fatal",
        message: `Embedding request timed out after ${params.timeoutMs}ms at ${params.endpoint}`,
      }
    }
    return {
      kind: "fatal",
      message: isFetchNetworkError(err)
        ? `Network error reaching ${params.endpoint}. Check endpoint URL, API key, and connectivity.`
        : toErrorMessage(err),
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    params.signal?.removeEventListener("abort", onCallerAbort)
  }
}
