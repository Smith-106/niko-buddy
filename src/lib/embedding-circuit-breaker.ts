// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * Embedding 端点连续失败熔断器与退避状态（Issue #215-5）。
 *
 * 防止端点持续不可达时每章反复全量重试并产出无向量效用的僵尸产物：
 * - 连续失败达到阈值后进入 `open` 冷却期（默认 5 分钟，指数退避上限 30 分钟）；
 * - 冷却期满后进入 `half_open`，由调用方先做单次轻量健康探测再决定恢复或续熔断。
 */

import { logger } from "@/lib/utils"
import type { EmbeddingConfig } from "@/types/app-config"
import { isDashScopeEmbeddingUrl, isGoogleEmbeddingUrl, resolveOpenAiEmbeddingUrl } from "./embedding-http-attempt"

const EMBEDDING_CIRCUIT_FAILURE_THRESHOLD = 3
const EMBEDDING_CIRCUIT_BASE_COOLDOWN_MS = 5 * 60 * 1000
const EMBEDDING_CIRCUIT_MAX_COOLDOWN_MS = 30 * 60 * 1000

interface EmbeddingCircuitRecord {
  endpoint: string
  consecutiveFailures: number
  openUntil: number
  lastError: string
}

export interface EmbeddingCircuitCheck {
  state: "closed" | "open" | "half_open"
  endpoint: string
  consecutiveFailures: number
  remainingMs: number
  lastError: string
}

const circuitByEndpoint = new Map<string, EmbeddingCircuitRecord>()

function normalizeEndpointKey(cfg?: Pick<EmbeddingConfig, "endpoint" | "model"> | null): string {
  const raw = cfg?.endpoint?.trim()
  if (!raw) return ""
  if (isGoogleEmbeddingUrl(raw) || isDashScopeEmbeddingUrl(raw)) {
    return raw.replace(/\/+$/, "").toLowerCase()
  }
  return resolveOpenAiEmbeddingUrl(raw).toLowerCase()
}

export function checkEmbeddingCircuit(
  cfg?: Pick<EmbeddingConfig, "endpoint" | "model"> | null,
  nowMs: number = Date.now(),
): EmbeddingCircuitCheck {
  const endpoint = normalizeEndpointKey(cfg)
  if (!endpoint) {
    return { state: "closed", endpoint: "", consecutiveFailures: 0, remainingMs: 0, lastError: "" }
  }
  const rec = circuitByEndpoint.get(endpoint)
  if (!rec || rec.consecutiveFailures < EMBEDDING_CIRCUIT_FAILURE_THRESHOLD) {
    return {
      state: "closed",
      endpoint,
      consecutiveFailures: rec?.consecutiveFailures ?? 0,
      remainingMs: 0,
      lastError: rec?.lastError ?? "",
    }
  }
  if (nowMs < rec.openUntil) {
    return {
      state: "open",
      endpoint,
      consecutiveFailures: rec.consecutiveFailures,
      remainingMs: rec.openUntil - nowMs,
      lastError: rec.lastError,
    }
  }
  return {
    state: "half_open",
    endpoint,
    consecutiveFailures: rec.consecutiveFailures,
    remainingMs: 0,
    lastError: rec.lastError,
  }
}

export function isEmbeddingCircuitOpen(
  cfg?: Pick<EmbeddingConfig, "endpoint" | "model"> | null,
  nowMs: number = Date.now(),
): boolean {
  return checkEmbeddingCircuit(cfg, nowMs).state === "open"
}

export function formatEmbeddingCircuitOpenError(status: EmbeddingCircuitCheck): string {
  const retrySec = Math.max(1, Math.ceil(status.remainingMs / 1000))
  const detail = status.lastError ? ` Last error: ${status.lastError}` : ""
  return `Embedding circuit breaker open for ${status.endpoint} (${status.consecutiveFailures} consecutive failures; retry in ${retrySec}s; degraded to fts_only).${detail}`
}

export function recordEmbeddingSuccess(
  cfg?: Pick<EmbeddingConfig, "endpoint" | "model"> | null,
): void {
  const endpoint = normalizeEndpointKey(cfg)
  if (!endpoint) return
  const prev = circuitByEndpoint.get(endpoint)
  if (prev && prev.consecutiveFailures >= EMBEDDING_CIRCUIT_FAILURE_THRESHOLD) {
    logger.info("Embedding", "Embedding endpoint recovered; circuit breaker closed", {
      endpoint,
      previousFailures: prev.consecutiveFailures,
    })
  }
  circuitByEndpoint.delete(endpoint)
}

export function recordEmbeddingFailure(
  cfg: Pick<EmbeddingConfig, "endpoint" | "model"> | null | undefined,
  reason: string,
  nowMs: number = Date.now(),
): EmbeddingCircuitCheck {
  const endpoint = normalizeEndpointKey(cfg)
  if (!endpoint) {
    return { state: "closed", endpoint: "", consecutiveFailures: 0, remainingMs: 0, lastError: reason }
  }
  const prev = circuitByEndpoint.get(endpoint)
  const consecutiveFailures = (prev?.consecutiveFailures ?? 0) + 1
  const lastError = reason.trim() || prev?.lastError || "unknown embedding failure"
  let openUntil = prev?.openUntil ?? 0
  if (consecutiveFailures >= EMBEDDING_CIRCUIT_FAILURE_THRESHOLD) {
    const exp = consecutiveFailures - EMBEDDING_CIRCUIT_FAILURE_THRESHOLD
    const cooldownMs = Math.min(
      EMBEDDING_CIRCUIT_MAX_COOLDOWN_MS,
      EMBEDDING_CIRCUIT_BASE_COOLDOWN_MS * 2 ** exp,
    )
    openUntil = nowMs + cooldownMs
    logger.warn("Embedding", "Embedding endpoint consecutive failure circuit breaker tripped; degrading to fts_only", {
      endpoint,
      consecutiveFailures,
      cooldownMs,
      lastError,
    })
  }
  circuitByEndpoint.set(endpoint, { endpoint, consecutiveFailures, openUntil, lastError })
  return checkEmbeddingCircuit(cfg, nowMs)
}

export function resetEmbeddingCircuitBreaker(
  cfg?: Pick<EmbeddingConfig, "endpoint" | "model"> | null,
): void {
  if (!cfg) {
    circuitByEndpoint.clear()
    return
  }
  const endpoint = normalizeEndpointKey(cfg)
  if (endpoint) circuitByEndpoint.delete(endpoint)
}
