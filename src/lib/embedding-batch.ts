// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * Single-request batch embedding + bounded LRU cache (D2.2).
 *
 * Eliminates N-way query-time embedding HTTP fan-out during local hybrid reranking:
 *   1. Repeated candidate texts hit the bounded in-memory LRU cache (0 HTTP calls).
 *   2. Missing texts on OpenAI-compatible endpoints are sent in ONE `POST /embeddings`
 *      batch (`input: string[]`) instead of up to 12 parallel HTTP requests.
 *   3. Providers that do not accept array `input` (or reject a batch request) fall back
 *      gracefully to bounded-concurrency single-text embedding and still populate the cache.
 */

import { getHttpFetch } from "@/lib/tauri-fetch"
import { CloudAiConsentDeclinedError, ensureCloudAiConsentForUrl } from "@/lib/privacy-consent"
import { logger, toErrorMessage } from "@/lib/utils"
import { normalizeMatryoshkaVector, resolveEmbeddingTargetDim } from "@/lib/vector-index-filter"
import type { EmbeddingConfig } from "@/types/app-config"
import {
  isDashScopeEmbeddingUrl,
  isGoogleEmbeddingUrl,
  isValidEmbeddingVector,
  resolveEmbeddingOfflineMode,
  resolveOpenAiEmbeddingUrl,
} from "./embedding-http-attempt"

const MAX_EMBEDDING_CACHE_ENTRIES = 256
const FALLBACK_CONCURRENCY = 3
const BATCH_TIMEOUT_MS = 20_000

const embeddingLruCache = new Map<string, number[]>()

export interface FetchEmbeddingsBatchOptions {
  offlineMode?: boolean
  signal?: AbortSignal
  timeoutMs?: number
  fallbackSingle?: (text: string) => Promise<number[] | undefined>
}

export function clearEmbeddingBatchCache(): void {
  embeddingLruCache.clear()
}

export function getEmbeddingBatchCacheSize(): number {
  return embeddingLruCache.size
}

function supportsOpenAiBatchInput(cfg: EmbeddingConfig): boolean {
  const endpoint = cfg.endpoint.toLowerCase()
  if (isGoogleEmbeddingUrl(cfg.endpoint) || endpoint.includes("embedcontent")) {
    return false
  }
  if (isDashScopeEmbeddingUrl(cfg.endpoint)) {
    return false
  }
  return true
}

function buildCacheKey(cfg: EmbeddingConfig, text: string): string {
  const dim = resolveEmbeddingTargetDim(cfg)
  return `${cfg.endpoint.trim().toLowerCase()}|${cfg.model.trim()}|${dim ?? ""}|${text}`
}

function readCache(key: string): number[] | undefined {
  const hit = embeddingLruCache.get(key)
  if (!hit) return undefined
  embeddingLruCache.delete(key)
  embeddingLruCache.set(key, hit)
  return hit
}

function writeCache(key: string, vec: number[]): void {
  if (embeddingLruCache.has(key)) {
    embeddingLruCache.delete(key)
  } else if (embeddingLruCache.size >= MAX_EMBEDDING_CACHE_ENTRIES) {
    const oldest = embeddingLruCache.keys().next().value
    if (oldest !== undefined) embeddingLruCache.delete(oldest)
  }
  embeddingLruCache.set(key, vec)
}

async function runBatchHttpPost(
  missTexts: readonly string[],
  cfg: EmbeddingConfig,
  options?: FetchEmbeddingsBatchOptions,
): Promise<Map<number, number[]>> {
  const out = new Map<number, number[]>()
  const targetUrl = resolveOpenAiEmbeddingUrl(cfg.endpoint)
  await ensureCloudAiConsentForUrl(targetUrl)
  const controller = new AbortController()
  const timeoutMs = options?.timeoutMs ?? BATCH_TIMEOUT_MS
  const timer = timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : undefined
  const onCallerAbort = () => controller.abort()
  options?.signal?.addEventListener("abort", onCallerAbort, { once: true })
  try {
    const httpFetch = await getHttpFetch()
    const dim = resolveEmbeddingTargetDim(cfg)
    const headers: Record<string, string> = { "Content-Type": "application/json" }
    if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`
    const body = dim !== undefined
      ? { model: cfg.model, input: missTexts, dimensions: dim }
      : { model: cfg.model, input: missTexts }
    const resp = await httpFetch(targetUrl, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    })
    if (!resp.ok) return out
    const payload = (await resp.json()) as { data?: Array<{ index?: number; embedding?: unknown }> }
    if (!Array.isArray(payload?.data)) return out
    for (let i = 0; i < payload.data.length; i += 1) {
      const row = payload.data[i]
      const idx = typeof row?.index === "number" ? row.index : i
      if (idx >= 0 && idx < missTexts.length && isValidEmbeddingVector(row?.embedding)) {
        out.set(idx, normalizeMatryoshkaVector(row.embedding, dim))
      }
    }
    return out
  } catch (err) {
    if (err instanceof CloudAiConsentDeclinedError) {
      throw err
    }
    logger.warn("EmbeddingBatch", "batch POST /embeddings failed, falling back to bounded single requests", {
      count: missTexts.length,
      error: toErrorMessage(err),
    })
    return out
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    options?.signal?.removeEventListener("abort", onCallerAbort)
  }
}

export async function runBoundedEmbeddingFallback(
  texts: readonly string[],
  resolver: (text: string) => Promise<number[] | undefined>,
  signal?: AbortSignal,
): Promise<Array<number[] | undefined>> {
  const results = new Array<number[] | undefined>(texts.length).fill(undefined)
  let cursor = 0
  const workerCount = Math.min(FALLBACK_CONCURRENCY, texts.length)
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < texts.length && !signal?.aborted) {
        const idx = cursor
        cursor += 1
        const vec = await resolver(texts[idx]!)
        if (!signal?.aborted && isValidEmbeddingVector(vec)) results[idx] = vec
      }
    }),
  )
  return results
}

function partitionCacheHitsAndMisses(
  texts: readonly string[],
  cfg: EmbeddingConfig,
): {
  out: Array<number[] | undefined>
  uniqueMisses: string[]
  missIndicesByText: Map<string, number[]>
} {
  const out = new Array<number[] | undefined>(texts.length).fill(undefined)
  const uniqueMisses: string[] = []
  const missIndicesByText = new Map<string, number[]>()
  for (let i = 0; i < texts.length; i += 1) {
    const trimmed = texts[i]!.trim()
    if (!trimmed) continue
    const cached = readCache(buildCacheKey(cfg, trimmed))
    if (cached) {
      out[i] = cached
      continue
    }
    const bucket = missIndicesByText.get(trimmed)
    if (bucket) {
      bucket.push(i)
    } else {
      uniqueMisses.push(trimmed)
      missIndicesByText.set(trimmed, [i])
    }
  }
  return { out, uniqueMisses, missIndicesByText }
}

function writeResolvedVector(
  text: string,
  vec: number[],
  cfg: EmbeddingConfig,
  missIndicesByText: Map<string, number[]>,
  out: Array<number[] | undefined>,
): void {
  writeCache(buildCacheKey(cfg, text), vec)
  for (const outIdx of missIndicesByText.get(text)!) out[outIdx] = vec
}

function isBatchRequestSkipped(cfg: EmbeddingConfig, options?: FetchEmbeddingsBatchOptions): boolean {
  return resolveEmbeddingOfflineMode(options?.offlineMode) || !cfg.endpoint || !cfg.model || Boolean(options?.signal?.aborted)
}

export async function fetchEmbeddingsBatch(
  texts: readonly string[],
  cfg: EmbeddingConfig,
  options?: FetchEmbeddingsBatchOptions,
): Promise<Array<number[] | undefined>> {
  if (texts.length === 0) return []
  if (isBatchRequestSkipped(cfg, options)) return texts.map(() => undefined)

  const { out, uniqueMisses, missIndicesByText } = partitionCacheHitsAndMisses(texts, cfg)
  if (uniqueMisses.length === 0) return out

  const useOpenAiBatch = supportsOpenAiBatchInput(cfg)
  const consentUrl = useOpenAiBatch ? resolveOpenAiEmbeddingUrl(cfg.endpoint) : cfg.endpoint
  try {
    await ensureCloudAiConsentForUrl(consentUrl)
  } catch (err) {
    if (err instanceof CloudAiConsentDeclinedError) {
      logger.info("EmbeddingBatch", "cloud AI consent declined; skipping batch embedding", {
        endpointHost: err.endpointHost,
      })
      return out
    }
    throw err
  }

  let resolvedByMiss: Map<number, number[]>
  try {
    resolvedByMiss = useOpenAiBatch
      ? await runBatchHttpPost(uniqueMisses, cfg, options)
      : new Map<number, number[]>()
  } catch (err) {
    if (err instanceof CloudAiConsentDeclinedError) {
      return out
    }
    throw err
  }

  const fallbackTexts: string[] = []
  for (let m = 0; m < uniqueMisses.length; m += 1) {
    const text = uniqueMisses[m]!
    const vec = resolvedByMiss.get(m)
    if (vec) writeResolvedVector(text, vec, cfg, missIndicesByText, out)
    else fallbackTexts.push(text)
  }

  if (fallbackTexts.length > 0 && options?.fallbackSingle && !options?.signal?.aborted) {
    const fallbackVecs = await runBoundedEmbeddingFallback(
      fallbackTexts,
      options.fallbackSingle,
      options.signal,
    )
    for (let k = 0; k < fallbackTexts.length; k += 1) {
      const vec = fallbackVecs[k]
      if (vec) writeResolvedVector(fallbackTexts[k]!, vec, cfg, missIndicesByText, out)
    }
  }

  return out
}
