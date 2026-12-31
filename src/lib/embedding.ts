/**
 * Embedding pipeline — standard RAG flow.
 *
 *   1. chunkMarkdown(content)        (src/lib/text-chunker.ts)
 *   2. for each chunk:
 *        fetchEmbedding(title + heading_path + chunk_text)
 *        with auto-halve retry on "input too long" errors
 *   3. vector_upsert_chunks(page_id, [{chunk_index, chunk_text,
 *      heading_path, embedding}, …])
 *
 * Search:
 *   1. fetchEmbedding(query)
 *   2. vector_search_chunks(query_emb, topK × 3)
 *   3. group by page_id, max-pool primary score + weighted tail sum
 *   4. return top-K pages, outer API-compatible with the old per-page
 *      `{id, score}[]` shape; matched chunks available on the
 *      optional `matchedChunks` field for future UI surfacing.
 *
 * HTTP goes through the Tauri plugin (`src/lib/tauri-fetch.ts`) so
 * CORS-unfriendly endpoints work the same as the LLM path.
 */

import { readFile, listDirectory } from "@/commands/fs"
import { parseFrontmatter } from "./frontmatter"
import { invokeTyped } from "@/lib/tauri-ipc-contracts.generated"
import type { EmbeddingConfig } from "@/stores/wiki-store"
import type { FileNode } from "@/types/wiki"
import { normalizePath } from "@/lib/path-utils"
import { registerProjectResetCallback } from "@/lib/project-reset-registry"
import { CloudAiConsentDeclinedError, ensureCloudAiConsentForUrl } from "@/lib/privacy-consent"
import type { Chunk } from "@/lib/text-chunker"
import { chunkPageViaSimdOrJs } from "./embedding-simd-bridge"
import { ChunkFingerprintIndex, chunkFingerprint } from "@/lib/chunk-fingerprint"
import {
  isExcludedVectorPageId,
  isExcludedVectorSubdir,
  isLocalDraftFilename,
  resolveEmbeddingTargetDim,
} from "@/lib/vector-index-filter"
import { logger, toErrorMessage } from "@/lib/utils"
import {
  executeSingleEmbeddingAttempt,
  isDashScopeEmbeddingUrl,
  isGoogleEmbeddingUrl,
  resolveEmbeddingOfflineMode,
  resolveOpenAiEmbeddingUrl,
  safeSliceEnd,
} from "./embedding-http-attempt"
import {
  appendManifestChunkEntries,
  runStartupReconcileWithDriftRepair,
  upsertPageChunksAllowingDimRebuild,
  type EmbeddingReconcileOutcome,
  type ExpectedChunkInputWire,
  type PageReconcileReport,
  type VectorReconcileReport,
} from "./embedding-reconcile-helper"
import {
  checkEmbeddingCircuit,
  formatEmbeddingCircuitOpenError,
  recordEmbeddingFailure,
  recordEmbeddingSuccess,
  resetEmbeddingCircuitBreaker,
} from "./embedding-circuit-breaker"

export type { VectorReconcileReport, PageReconcileReport, EmbeddingReconcileOutcome }

// ── Error surfacing ──────────────────────────────────────────────────────

/**
 * Most recent embedding failure description, so Settings → Embedding
 * can show the user WHY vector search fell back to BM25 instead of
 * silently dropping to keyword match. Cleared on any successful
 * embed.
 */
let lastEmbeddingError: string | null = null

export function getLastEmbeddingError(): string | null {
  return lastEmbeddingError
}

// ── Embedding provider adapters ─────────────────────────────────────────

/**
 * A provider owns the provider-specific differences of the embedding
 * request: endpoint resolution, auth headers, request-body shape,
 * response payload shape, and the JSON path used in error messages.
 * `fetchEmbedding` deals only with this interface, so adding a provider
 * never touches the retry/error pipeline.
 *
 * Dispatch is by fixed order: Google → DashScope → Generic. `matches` is
 * asked in that order and the first to win is used, which reproduces the
 * previous string-sniffing precedence byte-for-byte (Google used to be
 * checked first, then DashScope, then the OpenAI-compatible fallback).
 */
export interface EmbeddingProviderAdapter {
  /** Does this provider own `cfg`? Called in ADAPTERS order, first match wins. */
  matches(cfg: EmbeddingConfig): boolean
  /** Resolve the final POST URL (Google normalises its endpoint here). */
  resolveEndpoint(cfg: EmbeddingConfig): string
  /** Request headers, including auth. */
  buildHeaders(cfg: EmbeddingConfig): Record<string, string>
  /** Request body for `text` (raw object; fetchEmbedding stringifies it once). */
  buildRequest(cfg: EmbeddingConfig, text: string): unknown
  /**
   * Extract the embedding vector from a 2xx payload, or null/undefined
   * when the payload doesn't carry it. The shared pipeline additionally
   * validates it is a non-empty finite-number array.
   */
  parseResponse(payload: unknown): number[] | null | undefined
  /** Human-readable JSON path to the embedding, used in "missing" errors. */
  expectedShapeName: string
}

/** Walk a dotted/index path over an unknown object, tolerating missing nodes. */
function readPath(root: unknown, path: Array<string | number>): unknown {
  let cur = root
  for (const key of path) {
    if (cur === null || cur === undefined) return undefined
    if (typeof cur !== "object") return undefined
    cur = (cur as Record<string | number, unknown>)[key]
  }
  return cur
}

/** Google Gemini / AI Studio native endpoints. */
const googleEmbeddingAdapter: EmbeddingProviderAdapter = {
  matches: (cfg) => isGoogleEmbeddingConfig(cfg),
  resolveEndpoint: (cfg) => googleEmbeddingEndpoint(cfg),
  buildHeaders: (cfg) => {
    const headers: Record<string, string> = { "Content-Type": "application/json" }
    if (cfg.apiKey) headers["x-goog-api-key"] = cfg.apiKey
    return headers
  },
  buildRequest: (cfg, text) => googleEmbeddingBody(cfg.model, text, cfg.outputDimensionality),
  parseResponse: (payload) => readPath(payload, ["embedding", "values"]) as number[] | null | undefined,
  expectedShapeName: "embedding.values",
}

/** DashScope / Alibaba Cloud embedding endpoints. */
const dashScopeEmbeddingAdapter: EmbeddingProviderAdapter = {
  matches: (cfg) => isDashScopeEmbeddingConfig(cfg),
  resolveEndpoint: (cfg) => cfg.endpoint,
  buildHeaders: (cfg) => bearerHeaders(cfg),
  buildRequest: (cfg, text) => dashScopeEmbeddingBody(cfg.model, text, resolveEmbeddingTargetDim(cfg)),
  parseResponse: (payload) => readPath(payload, ["output", "embeddings", 0, "embedding"]) as number[] | null | undefined,
  expectedShapeName: "output.embeddings[0].embedding",
}

/** Generic OpenAI-compatible fallback ({ model, input } / data[0].embedding). */
const genericEmbeddingAdapter: EmbeddingProviderAdapter = {
  // Matches everything: always the final fallback, so dispatch never falls through.
  matches: () => true,
  // A bare OpenAI-style base (`…/v1`) is auto-suffixed with `/embeddings`;
  // an explicit `…/embeddings` URL is used verbatim.
  resolveEndpoint: (cfg) => resolveGenericEmbeddingUrl(cfg.endpoint),
  buildHeaders: (cfg) => bearerHeaders(cfg),
  buildRequest: (cfg, text) => {
    const dim = resolveEmbeddingTargetDim(cfg)
    return dim !== undefined
      ? { model: cfg.model, input: text, dimensions: dim }
      : { model: cfg.model, input: text }
  },
  parseResponse: (payload) => readPath(payload, ["data", 0, "embedding"]) as number[] | null | undefined,
  expectedShapeName: "data[0].embedding",
}

/**
 * Resolve the final POST URL for an OpenAI-compatible embedding endpoint.
 * Users commonly paste the provider base (`https://api.siliconflow.cn/v1`)
 * instead of the full `…/embeddings` path — auto-suffix so the base works.
 * An endpoint already ending in `/embeddings` is returned unchanged.
 */
export function resolveGenericEmbeddingUrl(endpoint: string): string {
  return resolveOpenAiEmbeddingUrl(endpoint)
}

/** Bearer auth headers for DashScope and the generic OpenAI-compatible path. */
function bearerHeaders(cfg: EmbeddingConfig): Record<string, string> {
  const headers: Record<string, string> = { "Content-Type": "application/json" }
  if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`
  return headers
}

const ADAPTERS: EmbeddingProviderAdapter[] = [
  googleEmbeddingAdapter,
  dashScopeEmbeddingAdapter,
  genericEmbeddingAdapter,
]

/**
 * Pick the adapter for a config. Hard-coded order Google → DashScope →
 * Generic keeps dispatch byte-identical to the old three-way string sniff.
 */
export function getEmbeddingAdapter(cfg: EmbeddingConfig): EmbeddingProviderAdapter {
  for (const adapter of ADAPTERS) {
    if (adapter.matches(cfg)) return adapter
  }
  // Unreachable: genericEmbeddingAdapter.matches is always true.
  return genericEmbeddingAdapter
}

// ── fetchEmbedding with auto-halve retry ────────────────────────────────

/**
 * Heuristic: does this error body look like an "input too long /
 * exceeds model context / payload too large" rejection? True for all
 * the phrasings we've seen from OpenAI, LM Studio, llama.cpp,
 * Ollama, and Azure. Safer to over-match than under-match — a false
 * positive just means a retry at half size, which will still succeed
 * on a real auth/model-id error (it won't) or just log the same error.
 */
export function looksLikeOversizeError(httpStatus: number, body: string): boolean {
  if (httpStatus === 413) return true
  const lower = body.toLowerCase()
  return (
    lower.includes("too long") ||
    lower.includes("maximum context") ||
    lower.includes("max_tokens") ||
    lower.includes("max tokens") ||
    lower.includes("context length") ||
    lower.includes("token limit") ||
    lower.includes("exceeds") ||
    lower.includes("input length")
  )
}

export interface FetchEmbeddingOptions {
  offlineMode?: boolean
  signal?: AbortSignal
  timeoutMs?: number
  retryBaseDelayMs?: number
  retryOn503?: boolean
}

const EMBEDDING_DEFAULT_TIMEOUT_MS = 30_000
const EMBEDDING_RETRY_BASE_DELAY_MS = 1_000

function waitForEmbeddingRetry(delayMs: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false)
  if (delayMs <= 0) return Promise.resolve(true)
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve(true)
    }, delayMs)
    const onAbort = () => {
      clearTimeout(timer)
      resolve(false)
    }
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

/**
 * POST one embedding request; on an oversize rejection, halve the text
 * and retry up to `maxRetries` times. Returns null on definitive
 * failure (auth, network, dim mismatch, retries exhausted) with a
 * human-readable reason left in `lastEmbeddingError`.
 *
 * The returned vector represents the (possibly truncated) text that
 * actually got through. Chunker config should be tuned to minimise
 * truncation — this is a safety net, not the main line of defence.
 */
export async function fetchEmbedding(
  text: string,
  cfg: EmbeddingConfig,
  maxRetries = 3,
  onError?: (message: string | null) => void,
  options?: FetchEmbeddingOptions,
): Promise<number[] | null> {
  const report = (message: string | null): void => {
    if (onError) onError(message)
    else lastEmbeddingError = message
  }
  const reportError = (message: string): void => {
    report(message)
    console.warn(`[Embedding] ${message}`)
  }
  if (resolveEmbeddingOfflineMode(options?.offlineMode) || !cfg.endpoint) return null
  if (options?.signal?.aborted) {
    reportError("Embedding request cancelled")
    return null
  }

  const adapter = getEmbeddingAdapter(cfg)
  const endpoint = adapter.resolveEndpoint(cfg)
  const headers = adapter.buildHeaders(cfg)
  const timeoutMs = options?.timeoutMs ?? EMBEDDING_DEFAULT_TIMEOUT_MS
  const retryBaseDelayMs = options?.retryBaseDelayMs ?? EMBEDDING_RETRY_BASE_DELAY_MS

  if (!(await ensureEmbeddingCloudConsent(endpoint, reportError))) {
    return null
  }

  let current = text
  let attempts = 0
  while (attempts <= maxRetries) {
    attempts += 1
    const outcome = await executeSingleEmbeddingAttempt({
      endpoint,
      headers,
      requestBody: adapter.buildRequest(cfg, current),
      cfg,
      parseResponse: (payload) => adapter.parseResponse(payload),
      expectedShapeName: adapter.expectedShapeName,
      timeoutMs,
      attempt: attempts,
      maxRetries,
      retryBaseDelayMs,
      retryOn503: options?.retryOn503,
      signal: options?.signal,
      looksLikeOversize: looksLikeOversizeError,
    })

    if (outcome.kind === "ok") {
      report(null)
      return outcome.vector
    }
    if (outcome.kind === "fatal") {
      reportError(outcome.message)
      return null
    }
    if (outcome.kind === "retry_transient") {
      const ok = await waitForEmbeddingRetry(outcome.delayMs, options?.signal)
      if (!ok) {
        reportError("Embedding request cancelled")
        return null
      }
      continue
    }
    if (current.length > 64 && attempts <= maxRetries) {
      const prev = current.length
      current = safeSliceEnd(current, Math.floor(current.length / 2))
      console.warn(
        `[Embedding] auto-halving after HTTP ${outcome.status} at ${prev} chars → retrying at ${current.length} chars (attempt ${attempts}/${maxRetries + 1})`,
      )
      continue
    }
    reportError(`Endpoint rejected input even at ${current.length} chars — server context smaller than expected. Lower Settings → Embedding → Max Chunk Chars (${outcome.bodyText.slice(0, 160)}).`)
    return null
  }

  // Exhausted retries (only reachable if every halving round triggered
  // the retry branch and then the loop condition ended).
  reportError(`Embedding endpoint rejected every size down to ${current.length} chars — the server's context is smaller than ${current.length * 2}. Lower Settings → Embedding → Max Chunk Chars.`)
  return null
}

async function ensureEmbeddingCloudConsent(
  endpoint: string,
  reportError: (msg: string) => void,
): Promise<boolean> {
  try {
    await ensureCloudAiConsentForUrl(endpoint)
    return true
  } catch (err) {
    if (err instanceof CloudAiConsentDeclinedError) {
      logger.info("Embedding", "cloud AI consent declined; skipping embedding request", { endpoint })
    }
    reportError(toErrorMessage(err))
    return false
  }
}

function isGoogleEmbeddingConfig(cfg: EmbeddingConfig): boolean {
  return isGoogleEmbeddingUrl(cfg.endpoint)
}

function isDashScopeEmbeddingConfig(cfg: EmbeddingConfig): boolean {
  return isDashScopeEmbeddingUrl(cfg.endpoint)
}

function dashScopeEmbeddingBody(model: string, text: string, dimension?: number): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: model.trim(),
    input: {
      texts: [text],
    },
  }
  if (dimension !== undefined) {
    body.parameters = { dimension }
  }
  return body
}

function googleEmbeddingEndpoint(cfg: EmbeddingConfig): string {
  const raw = stripGoogleApiKeyQuery(cfg.endpoint.trim()).replace(/\/+$/, "")
  if (/:batchEmbedContents(\?|$)/i.test(raw)) {
    return raw.replace(/:batchEmbedContents/i, ":embedContent")
  }
  if (/:embedContent(\?|$)/i.test(raw)) return raw

  const modelPath = googleModelPath(cfg.model)
  if (/\/models\/[^/?]+$/i.test(raw)) {
    return `${raw}:embedContent`
  }
  return `${raw}/models/${encodeURIComponent(modelPath.replace(/^models\//, ""))}:embedContent`
}

function stripGoogleApiKeyQuery(endpoint: string): string {
  if (!endpoint.includes("?")) return endpoint
  try {
    const url = new URL(endpoint)
    url.searchParams.delete("key")
    return url.toString()
  } catch (err) {
    logger.warn("Embedding", "invalid Google endpoint URL when stripping key", { error: toErrorMessage(err) })
    return endpoint.replace(/([?&])key=[^&]*&?/i, (_, prefix: string) => prefix === "?" ? "?" : "&")
      .replace(/[?&]$/, "")
      .replace("?&", "?")
  }
}

function googleModelPath(model: string): string {
  const trimmed = model.trim()
  if (trimmed.startsWith("models/")) return trimmed
  return `models/${trimmed}`
}

function googleEmbeddingBody(
  model: string,
  text: string,
  outputDimensionality?: number,
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: googleModelPath(model),
    content: {
      parts: [{ text }],
    },
  }
  if (typeof outputDimensionality === "number" && Number.isFinite(outputDimensionality) && outputDimensionality > 0) {
    body.output_dimensionality = Math.floor(outputDimensionality)
  }
  return body
}

// ── LanceDB v2 operations (via Rust Tauri commands) ──────────────────────

interface ChunkUpsertInput {
  chunkIndex: number
  chunkText: string
  headingPath: string
  embedding: number[]
}

async function vectorUpsertChunks(
  projectPath: string,
  pageId: string,
  chunks: ChunkUpsertInput[],
): Promise<void> {
  const pp = normalizePath(projectPath)
  await invokeTyped("vector_upsert_chunks", {
    projectPath: pp,
    pageId,
    chunks: chunks.map((c) => ({
      chunk_index: c.chunkIndex,
      chunk_text: c.chunkText,
      heading_path: c.headingPath,
      embedding: c.embedding.map((v) => Math.fround(v)),
    })),
  })
}

/** 摘要槽位互相隔离，不参与 Wiki 页的共享指纹索引。 */
export async function indexCommunitySummary(
  projectPath: string,
  pageId: string,
  title: string,
  summary: string,
  cfg: EmbeddingConfig,
): Promise<void> {
  const vector = await fetchEmbedding(`${title}\n${summary}`, cfg)
  if (!vector) throw new Error("Community summary embedding unavailable.")
  await vectorUpsertChunks(projectPath, pageId, [{
    chunkIndex: 0, chunkText: summary, headingPath: "", embedding: vector,
  }])
}

interface ChunkSearchResult {
  chunk_id: string
  page_id: string
  chunk_index: number
  chunk_text: string
  heading_path: string
  score: number
  embedding?: number[]
}

async function vectorSearchChunks(
  projectPath: string,
  queryEmbedding: number[],
  topK: number,
): Promise<ChunkSearchResult[]> {
  const pp = normalizePath(projectPath)
  return await invokeTyped("vector_search_chunks", {
    projectPath: pp,
    queryEmbedding: queryEmbedding.map((v) => Math.fround(v)),
    topK,
  })
}

async function vectorDeletePage(projectPath: string, pageId: string): Promise<void> {
  const pp = normalizePath(projectPath)
  await invokeTyped("vector_delete_page", {
    projectPath: pp,
    pageId,
  })
}

export async function countVectorChunks(projectPath: string): Promise<number> {
  const pp = normalizePath(projectPath)
  return await invokeTyped("vector_count_chunks", {
    projectPath: pp,
  })
}

export interface IdleCompactionReport {
  chunks_compacted: number
  old_fragments_cleared: number
  fragments_removed?: number
  fragments_added?: number
  files_removed?: number
  files_added?: number
  bytes_removed?: number
  old_versions_removed?: number
}

/**
 * 触发 Rust 后端低优先级闲时自适应压实机制 (Idle-Time Adaptive Compaction)。
 * 将 Rust `ChunkCompactionReport` 适配为前端统计视图（并向后兼容旧 mock 字段）。
 */
export async function triggerIdleCompaction(projectPath: string): Promise<IdleCompactionReport | null> {
  const pp = normalizePath(projectPath)
  const raw = await invokeTyped("vector_trigger_idle_compaction", {
    projectPath: pp,
  })
  if (!raw) return null
  const legacy = raw as Partial<IdleCompactionReport>
  const fragmentsRemoved = typeof raw.fragments_removed === "number" ? raw.fragments_removed : undefined
  const oldVersionsRemoved = typeof raw.old_versions_removed === "number" ? raw.old_versions_removed : undefined
  if (typeof legacy.chunks_compacted === "number" && fragmentsRemoved === undefined) {
    return {
      chunks_compacted: legacy.chunks_compacted,
      old_fragments_cleared: typeof legacy.old_fragments_cleared === "number" ? legacy.old_fragments_cleared : 0,
    }
  }
  return {
    ...raw,
    chunks_compacted: fragmentsRemoved ?? 0,
    old_fragments_cleared: oldVersionsRemoved ?? 0,
  }
}

export async function legacyVectorRowCount(projectPath: string): Promise<number> {
  try {
    const pp = normalizePath(projectPath)
    return await invokeTyped("vector_legacy_row_count", {
      projectPath: pp,
    })
  } catch (err) {
    logger.warn("Embedding", "legacyVectorRowCount failed", { error: toErrorMessage(err) })
    return 0
  }
}

export async function dropLegacyVectorTable(projectPath: string): Promise<void> {
  const pp = normalizePath(projectPath)
  await invokeTyped("vector_drop_legacy", {
    projectPath: pp,
  })
}

// ── Chunk enrichment ─────────────────────────────────────────────────────

/**
 * Build the text we actually embed for a chunk: page title + heading
 * breadcrumb + chunk content. The breadcrumb is the most important
 * context for a short chunk — a 300-char excerpt about "Mixture of
 * Experts" is far more findable when the embedded text explicitly
 * names its containing sections.
 */
function enrichChunkForEmbedding(
  pageTitle: string,
  chunk: Chunk,
): string {
  const parts: string[] = []
  if (pageTitle.trim().length > 0) parts.push(pageTitle.trim())
  if (chunk.headingPath.trim().length > 0) parts.push(chunk.headingPath.trim())
  parts.push(chunk.text.trim())
  return parts.join("\n\n")
}

// ── Public API: embedPage / embedAllPages / searchByEmbedding ────────────

/**
 * Embed a wiki page: chunk → per-chunk embed → replace the page's
 * vectors in LanceDB in one batch. Every transient failure leaves the
 * existing v2 rows intact (empty upsert is a no-op Rust-side).
 *
 * Called by ingest.ts after writing a page to disk.
 */
/** 每页嵌入的原始产出：`embedPage`（写入）与重索引对账（B4）共用同一条管线。 */
interface EmbedPageRows {
  rows: ChunkUpsertInput[]
  /** 嵌入失败（fetchEmbedding 返回 null）的 chunk 数。 */
  failedChunks: number
  /** 因跨页指纹已存在而跳过的 chunk 数。 */
  dedupedChunks: number
  /** 切分出的 chunk 总数（0 = 空页，不产生任何写入/告警）。 */
  chunksTotal: number
}

/**
 * 页内 embedding HTTP 并发度：只并行 `fetchEmbedding` 网络段。
 * 指纹 `has`/`add`/`save` 与行集组装仍单线程串行（单写者），
 * 页与页仍串行（每页独占 load→removeByPage→save），禁止无锁 Promise.all 包住指纹读写。
 */
const EMBEDDING_FETCH_CONCURRENCY = 5

/**
 * K-5：按归一化 projectPath 串行化 ChunkFingerprintIndex 读-改-写（FIFO）。
 * 防止同项目并发 embedPage / removePageEmbedding 交错 load→save 导致丢写，
 * 同时保持跨项目互不阻塞；单任务抛错不影响后续任务且尾部自清理无内存泄漏。
 */
const fingerprintIndexQueues = new Map<string, Promise<void>>()

function withFingerprintIndexQueue<T>(projectPath: string, task: () => Promise<T>): Promise<T> {
  const key = normalizePath(projectPath).replace(/\/+$/, "")
  const prev = fingerprintIndexQueues.get(key) ?? Promise.resolve()
  const run = prev.then(task)
  const settled = run.then(
    () => undefined,
    (err) => { logger.warn("Embedding", "fingerprint index queue task failed", { error: toErrorMessage(err) }); return undefined },
  )
  const tail = settled.finally(() => {
    if (fingerprintIndexQueues.get(key) === tail) {
      fingerprintIndexQueues.delete(key)
    }
  })
  fingerprintIndexQueues.set(key, tail)
  return run
}

/**
 * 有界并发 map：保持输入顺序。`fn` 只允许做 HTTP 取数，
 * 不得触碰指纹索引/行集等共享可变状态（由调用方串行收尾）。
 */
async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const workerCount = Math.min(Math.max(concurrency, 1), items.length)
  const workers = Array.from({ length: workerCount }, async () => {
    while (true) {
      const i = next++
      if (i >= items.length) return
      results[i] = await fn(items[i], i)
    }
  })
  await Promise.all(workers)
  return results
}

/**
 * chunk → per-chunk embed → 页级行集（不做 upsert）。
 * 与 `embedPage`/`embedAllPages` 共用，保证「实际写入的行集」与「对账清单」同源，
 * 对账不会凭另一套推断去删写。
 */
const FINGERPRINT_BATCH_FLUSH_EVERY = 25
type FingerprintBatchSession = { index: ChunkFingerprintIndex | null; dirty: boolean; pendingPages: number }

async function collectPageChunkRows(
  projectPath: string,
  pageId: string,
  title: string,
  content: string,
  cfg: EmbeddingConfig,
  options?: { signal?: AbortSignal; offlineMode?: boolean; fingerprintBatch?: FingerprintBatchSession },
): Promise<EmbedPageRows> {
  if (!cfg.enabled || !cfg.model) return { rows: [], failedChunks: 0, dedupedChunks: 0, chunksTotal: 0 }
  const maxChunkChars = cfg.maxChunkChars ?? 1000
  const chunks = await chunkPageViaSimdOrJs(pageId, content, {
    targetChars: maxChunkChars,
    maxChars: maxChunkChars,
    overlapChars: cfg.overlapChunkChars ?? 200,
  })
  if (chunks.length === 0) return { rows: [], failedChunks: 0, dedupedChunks: 0, chunksTotal: 0 }
  const runWithIndex = async (fingerprintIndex: ChunkFingerprintIndex): Promise<EmbedPageRows> => {
    const rows: ChunkUpsertInput[] = []
    let failedChunks = 0
    let dedupedChunks = 0
    // 单写者阶段 1（串行）：仅剔除已被其他存活页拥有的 chunk（跨页去重，暂不删除本页旧指纹以便全败回滚）。
    const pending: { chunk: Chunk; fp: string; embedText: string }[] = []
    for (const chunk of chunks) {
      const fp = chunkFingerprint(chunk.text)
      if (fingerprintIndex.hasOwnedByOtherPage(fp, pageId)) {
        // 已被另一存活页拥有——跳过，不取数。
        dedupedChunks++
        continue
      }
      pending.push({ chunk, fp, embedText: enrichChunkForEmbedding(title, chunk) })
    }
    // 并行阶段（仅 HTTP）：并发取回向量，不触碰指纹索引、行集与全局错误。
    // 每个 chunk 的错误归因按下标采集，收尾按原 chunk 序优先保留最后一条非 null 错误；
    // 仅全成功且至少上报一次时清空 lastEmbeddingError（全部早退未上报时保持原值不动）。
    const pendingErrors = new Array<string | null | undefined>(pending.length)
    const vecs = await mapWithConcurrency(pending, EMBEDDING_FETCH_CONCURRENCY, (t, i) =>
      fetchEmbedding(
        t.embedText,
        cfg,
        3,
        (message) => {
          pendingErrors[i] = message
        },
        options,
      ),
    )
    // 单写者阶段 3（串行）：按原 chunk 顺序组装行集 + 延迟提交指纹（BZ-09：全失败且无新行时不清除旧指纹）。
    const coveredFingerprints = new Set(pending.flatMap(({ fp }, i) => vecs[i] ? [fp] : []))
    const addedInPage = new Set<string>()
    for (let i = 0; i < pending.length; i++) {
      const vec = vecs[i]
      const fp = pending[i].fp
      if (vec && !fingerprintIndex.hasOwnedByOtherPage(fp, pageId) && !addedInPage.has(fp)) {
        rows.push({
          chunkIndex: pending[i].chunk.index,
          chunkText: pending[i].chunk.text,
          headingPath: pending[i].chunk.headingPath,
          embedding: vec,
        })
        addedInPage.add(fp)
      } else if (!coveredFingerprints.has(fp)) {
        failedChunks++
      } else {
        dedupedChunks++
      }
    }
    let lastFailure: string | undefined
    let hasReported = false
    for (let i = 0; i < pendingErrors.length; i++) {
      const err = pendingErrors[i]
      if (err === undefined) continue
      hasReported = true
      if (err !== null) lastFailure = err
    }
    if (lastFailure !== undefined) {
      lastEmbeddingError = lastFailure
    } else if (hasReported) {
      lastEmbeddingError = null
    }
    const allFailedWithoutRows = rows.length === 0 && failedChunks > 0
    if (!allFailedWithoutRows) {
      fingerprintIndex.removeByPage(pageId)
      for (const fp of addedInPage) {
        fingerprintIndex.add(fp, pageId)
      }
      if (options?.fingerprintBatch) {
        options.fingerprintBatch.dirty = true
        options.fingerprintBatch.pendingPages++
      } else {
        await fingerprintIndex.save(projectPath)
      }
    }
    return { rows, failedChunks, dedupedChunks, chunksTotal: chunks.length }
  }
  if (options?.fingerprintBatch) {
    options.fingerprintBatch.index ??= await ChunkFingerprintIndex.load(projectPath)
    return runWithIndex(options.fingerprintBatch.index)
  }
  return withFingerprintIndexQueue(projectPath, async () => runWithIndex(await ChunkFingerprintIndex.load(projectPath)))
}

const EMBEDDING_HEALTH_PROBE_TIMEOUT_MS = 5_000

async function probeEmbeddingEndpointHealth(
  cfg: EmbeddingConfig,
  options?: { signal?: AbortSignal; nowMs?: number },
): Promise<{ healthy: true } | { healthy: false; reason: string }> {
  let probeError: string | null = null
  const vec = await fetchEmbedding(
    "healthcheck",
    cfg,
    0,
    (msg) => {
      probeError = msg
    },
    {
      timeoutMs: EMBEDDING_HEALTH_PROBE_TIMEOUT_MS,
      ...(options?.signal ? { signal: options.signal } : {}),
    },
  )
  if (vec && vec.length > 0) {
    lastEmbeddingError = null
    recordEmbeddingSuccess(cfg)
    return { healthy: true }
  }
  const reason = probeError ?? lastEmbeddingError ?? "Embedding health probe returned no vector"
  lastEmbeddingError = reason
  recordEmbeddingFailure(cfg, reason, options?.nowMs)
  return { healthy: false, reason }
}

/**
 * Embed a wiki page: chunk → per-chunk embed → replace the page's
 * vectors in LanceDB in one batch. Every transient failure leaves the
 * existing v2 rows intact (empty upsert is a no-op Rust-side).
 *
 * Called by ingest.ts after writing a page to disk.
 */
export async function embedPage(
  projectPath: string,
  pageId: string,
  title: string,
  content: string,
  cfg: EmbeddingConfig,
  onFailure?: (error: unknown) => void,
  options?: { signal?: AbortSignal; nowMs?: number },
): Promise<void> {
  if (!cfg.enabled || !cfg.model) return
  if (isExcludedVectorPageId(pageId)) return

  const circuit = checkEmbeddingCircuit(cfg, options?.nowMs)
  if (circuit.state === "open") {
    const message = formatEmbeddingCircuitOpenError(circuit)
    lastEmbeddingError = message
    logger.warn("Embedding", message, { pageId, endpoint: circuit.endpoint })
    onFailure?.(new Error(message))
    return
  }
  if (circuit.state === "half_open") {
    const probe = await probeEmbeddingEndpointHealth(cfg, options)
    if (!probe.healthy) {
      const message = `Embedding health probe failed for ${circuit.endpoint}; degrading to fts_only. Reason: ${probe.reason}`
      logger.warn("Embedding", message, { pageId, endpoint: circuit.endpoint })
      onFailure?.(new Error(message))
      return
    }
  }

  const page = await collectPageChunkRows(
    projectPath,
    pageId,
    title,
    content,
    cfg,
    options?.signal ? { signal: options.signal } : undefined,
  )
  if (page.chunksTotal === 0) return

  if (page.rows.length === 0) {
    if (page.failedChunks > 0) {
      const detail = lastEmbeddingError ?? "embedding endpoint returned empty vector"
      recordEmbeddingFailure(cfg, detail, options?.nowMs)
      onFailure?.(
        new Error(`Embedding failed for ${page.failedChunks} of ${page.chunksTotal} chunks. Reason: ${detail}`),
      )
    }
    console.warn(
      `[Embedding] Indexed nothing for "${pageId}" — ${page.failedChunks} chunks failed, ${page.dedupedChunks} deduped. See getLastEmbeddingError().`,
    )
    return
  }

  recordEmbeddingSuccess(cfg)
  if (page.failedChunks > 0) {
    const suffix = lastEmbeddingError ? ` Reason: ${lastEmbeddingError}` : ""
    onFailure?.(new Error(`Embedding failed for ${page.failedChunks} of ${page.chunksTotal} chunks.${suffix}`))
  }

  await vectorUpsertChunks(projectPath, pageId, page.rows)
}

// ── 重索引对账（B4）：embedAllPages 尾部对账 ──────────────────────────────

function collectWikiContentFiles(nodes: FileNode[], out: Array<{ id: string; path: string }>): void {
  for (const node of nodes) {
    if (node.is_dir && node.children) {
      if (!isExcludedVectorSubdir(node.name)) {
        collectWikiContentFiles(node.children, out)
      }
    } else if (!node.is_dir && node.name.endsWith(".md") && !isLocalDraftFilename(node.name)) {
      const id = node.name.replace(/\.md$/, "")
      if (!isExcludedVectorPageId(id)) {
        out.push({ id, path: node.path })
      }
    }
  }
}

async function listActiveWikiTree(pp: string): Promise<FileNode[] | null> {
  try {
    const wikiTree = await listDirectory(`${pp}/wiki`)
    if (Array.isArray(wikiTree) && wikiTree.length > 0) return wikiTree
  } catch (err) {
    // Fall back to external QM/ root when internal wiki/ is absent or empty.
    logger.warn("Embedding", "listDirectory wiki root failed, falling back to QM/", { error: toErrorMessage(err) })
  }
  try {
    const qmTree = await listDirectory(`${pp}/QM`)
    if (Array.isArray(qmTree) && qmTree.length > 0) return qmTree
  } catch (err) {
    logger.warn("Embedding", "listDirectory QM root failed", { error: toErrorMessage(err) })
  }
  return null
}

/**
 * Enumerate expected vector page IDs from `<project>/wiki/**\/*.md` or `<project>/QM/**\/*.md`,
 * excluding structural aggregate views, rolling `memory/*` trackers, and draft chapter files.
 */
export async function listExpectedVectorPageIds(projectPath: string): Promise<string[]> {
  const pp = normalizePath(projectPath)
  const tree = await listActiveWikiTree(pp)
  if (!tree) return []
  const mdFiles: Array<{ id: string; path: string }> = []
  collectWikiContentFiles(tree, mdFiles)
  return Array.from(new Set(mdFiles.map((f) => f.id))).sort()
}

/**
 * Reconcile LanceDB chunk page_ids against expected live wiki page IDs without re-embedding.
 */
export async function vectorReconcilePages(
  projectPath: string,
  expectedPageIds: string[],
  options?: { pruneStale?: boolean },
): Promise<PageReconcileReport> {
  return invokeTyped("vector_reconcile_pages", {
    projectPath: normalizePath(projectPath),
    expectedPageIds,
    ...(options?.pruneStale !== undefined ? { pruneStale: options.pruneStale } : {}),
  })
}

/** 启动期零 HTTP 向量对账：仅依据磁盘 live wiki 页面清单清理 LanceDB 陈旧分片与待办清单。 */
export async function reconcileStartupVectorsOnOpen(
  projectPath: string,
): Promise<PageReconcileReport> {
  const pp = normalizePath(projectPath).replace(/\/+$/, "")
  const expectedPageIds = await listExpectedVectorPageIds(pp)
  return vectorReconcilePages(pp, expectedPageIds, { pruneStale: true })
}

let lastReconcileOutcome: EmbeddingReconcileOutcome | null = null

// ARCH-06：切换项目时清空模块级嵌入诊断，杜绝跨项目残留错误提示。
registerProjectResetCallback("embedding:diagnostics", () => {
  lastEmbeddingError = null
  lastReconcileOutcome = null
  resetEmbeddingCircuitBreaker()
})

/** 最近一次 `embedAllPages` 的对账结果（无则 null）；供设置页展示，失败不静默。 */
export function getLastReconcileOutcome(): EmbeddingReconcileOutcome | null {
  return lastReconcileOutcome
}

async function repairDriftedPage(
  pp: string,
  pageId: string,
  filePath: string,
  cfg: EmbeddingConfig,
  options?: { signal?: AbortSignal; offlineMode?: boolean },
): Promise<number[] | null> {
  if (options?.signal?.aborted) return null
  const content = await readFile(filePath)
  if (options?.signal?.aborted) return null
  const { frontmatter } = parseFrontmatter(content)
  const title = (frontmatter?.title as string | undefined)?.trim() || pageId
  const page = await collectPageChunkRows(pp, pageId, title, content, cfg, options)
  if (options?.signal?.aborted || page.failedChunks > 0 || page.rows.length === 0) return null
  await upsertPageChunksAllowingDimRebuild(pp, pageId, page.rows, vectorUpsertChunks)
  return page.rows.map((row) => row.chunkIndex)
}

export async function embedAllPages(
  projectPath: string,
  cfg: EmbeddingConfig,
  onProgress?: (done: number, total: number) => void,
  options?: { signal?: AbortSignal; offlineMode?: boolean },
): Promise<number> {
  lastReconcileOutcome = null
  if (!cfg.enabled || !cfg.model) return 0
  if (options?.signal?.aborted) {
    lastReconcileOutcome = { status: "skipped", failedPageIds: [] }
    return 0
  }

  const pp = normalizePath(projectPath)
  const tree = await listActiveWikiTree(pp)
  if (!tree) return 0

  const mdFiles: { id: string; path: string }[] = []
  collectWikiContentFiles(tree, mdFiles)

  const expected: ExpectedChunkInputWire[] = []
  const pagePathById = new Map<string, string>()
  const failedPageIds: string[] = []
  let aborted = false
  let done = 0
  await withFingerprintIndexQueue(pp, async () => {
    const fingerprintBatch: FingerprintBatchSession = { index: null, dirty: false, pendingPages: 0 }
    try {
      for (const file of mdFiles) {
        if (options?.signal?.aborted) { aborted = true; break }
        pagePathById.set(file.id, file.path)
        try {
          const content = await readFile(file.path)
          const { frontmatter } = parseFrontmatter(content)
          const title = (frontmatter?.title as string | undefined)?.trim() || file.id
          const page = await collectPageChunkRows(pp, file.id, title, content, cfg, { ...options, fingerprintBatch })
          if (options?.signal?.aborted) { aborted = true; break }
          if (page.failedChunks > 0) failedPageIds.push(file.id)
          if (page.chunksTotal > 0 && page.rows.length === 0) {
            console.warn(
              `[Embedding] Indexed nothing for "${file.id}" — ${page.failedChunks} chunks failed, ${page.dedupedChunks} deduped. See getLastEmbeddingError().`,
            )
          } else if (page.rows.length > 0) {
            appendManifestChunkEntries(expected, file.id, page.rows)
            await upsertPageChunksAllowingDimRebuild(pp, file.id, page.rows, vectorUpsertChunks)
          }
          if (fingerprintBatch.index && fingerprintBatch.pendingPages >= FINGERPRINT_BATCH_FLUSH_EVERY) {
            await fingerprintBatch.index.save(pp)
            fingerprintBatch.dirty = false
            fingerprintBatch.pendingPages = 0
          }
        } catch (err) {
          logger.warn("Embedding", "reconcile page embedding failed", { pageId: file.id, error: toErrorMessage(err) })
          failedPageIds.push(file.id)
        }
        done++
        if (onProgress) onProgress(done, mdFiles.length)
      }
    } finally {
      if (fingerprintBatch.dirty && fingerprintBatch.index) await fingerprintBatch.index.save(pp)
    }
  })

  if (failedPageIds.length > 0 || aborted) {
    // 清单不完整（失败页或中止批可能只是暂时不可用）→ 本批不对账，避免误删其向量。
    lastReconcileOutcome = { status: "skipped", failedPageIds: failedPageIds.slice().sort() }
  } else {
    lastReconcileOutcome = await runStartupReconcileWithDriftRepair({
      projectPath: pp,
      expected,
      pagePathById,
      signal: options?.signal,
      repairPage: (pageId, filePath) => repairDriftedPage(pp, pageId, filePath, cfg, options),
    })
  }

  return done
}

/**
 * Vector search over the v2 chunk store, shaped to stay API-compatible
 * with the pre-0.3.11 per-page interface. Under the hood:
 *   1. Embed the query.
 *   2. Over-fetch top-K × 3 chunks.
 *   3. Group by page_id; score each page as max(chunk_scores) plus
 *      0.3 × sum of the other chunks' scores (bounded — capped at
 *      1.0 - max_score), so a page with two good chunks outranks a
 *      page with one equally-good chunk and a weaker one.
 *   4. Sort pages by score, return top-K.
 *
 * The optional `matchedChunks` field gives callers the raw chunk
 * context when they want to surface "matched in this section" in
 * the UI. Existing callers can ignore it.
 */
export interface PageSearchResult {
  id: string
  score: number
  matchedChunks?: Array<{ text: string; headingPath: string; score: number }>
  /** 主命中分块在 LanceDB 中的存储向量（供本地混合重排复用，避免 N+1 远端嵌入调用）。 */
  embedding?: number[]
}

export async function searchByEmbedding(
  projectPath: string,
  query: string,
  cfg: EmbeddingConfig,
  topK: number = 10,
  options?: {
    offlineMode?: boolean
    onError?: (err: unknown) => void
    throwOnError?: boolean
    onQueryEmbedding?: (embedding: number[]) => void
  },
): Promise<PageSearchResult[]> {
  if (!cfg.enabled || !cfg.model) return []

  const queryEmb = await fetchEmbedding(
    query,
    cfg,
    3,
    undefined,
    options?.offlineMode !== undefined ? { offlineMode: options.offlineMode } : undefined,
  )
  if (!queryEmb) return []
  options?.onQueryEmbedding?.(queryEmb)

  let rawChunks: ChunkSearchResult[] = []
  try {
    rawChunks = await vectorSearchChunks(projectPath, queryEmb, Math.max(topK * 3, 30))
  } catch (err) {
    // ISS-20260709-050: 脱敏 — 只记名与 message。
    // DEF-048: 支持向上层暴露错误回调或显式抛错，避免调用方无法区分"零命中"与"向量检索故障"。
    const searchErrMsg = err instanceof Error ? `${err.name}: ${err.message}` : toErrorMessage(err)
    lastEmbeddingError = searchErrMsg
    console.error(`[Embedding] LanceDB chunk search failed: ${searchErrMsg}`)
    options?.onError?.(err)
    if (options?.throwOnError) {
      throw err
    }
    return []
  }
  if (rawChunks.length === 0) return []

  // Group by page; keep every matched chunk's score so we can compute
  // a blended per-page score.
  const byPage = new Map<string, ChunkSearchResult[]>()
  for (const c of rawChunks) {
    const bucket = byPage.get(c.page_id)
    if (bucket) bucket.push(c)
    else byPage.set(c.page_id, [c])
  }

  const ranked: PageSearchResult[] = []
  for (const [pageId, chunks] of byPage.entries()) {
    chunks.sort((a, b) => b.score - a.score)
    const top = chunks[0].score
    const tail = chunks.slice(1).reduce((sum, c) => sum + c.score, 0)
    const blended = top + Math.min(tail * 0.3, Math.max(0, 1 - top))
    const topEmbedding = Array.isArray(chunks[0].embedding) && chunks[0].embedding.length > 0 ? chunks[0].embedding : undefined
    ranked.push({
      id: pageId, score: blended,
      matchedChunks: chunks.slice(0, 3).map((c) => ({ text: c.chunk_text, headingPath: c.heading_path, score: c.score })),
      ...(topEmbedding ? { embedding: topEmbedding } : {}),
    })
  }
  ranked.sort((a, b) => b.score - a.score)
  return ranked.slice(0, topK)
}

/** Remove a page's embeddings from the v2 index and clear its fingerprints. */
export async function removePageEmbedding(projectPath: string, pageId: string): Promise<void> {
  try { await vectorDeletePage(projectPath, pageId) } catch (err) {
    logger.warn("Embedding", "vectorDeletePage failed", { pageId, error: toErrorMessage(err) })
  }
  try {
    await withFingerprintIndexQueue(projectPath, async () => {
      const index = await ChunkFingerprintIndex.load(projectPath)
      index.removeByPage(pageId)
      await index.save(projectPath)
    })
  } catch (err) { logger.warn("Embedding", "fingerprint index removeByPage failed", { pageId, error: toErrorMessage(err) }) }
}

export { fetchEmbeddingsBatch, clearEmbeddingBatchCache, getEmbeddingBatchCacheSize } from "./embedding-batch"
/** Total chunks in the v2 index. */
export async function getEmbeddingCount(projectPath: string): Promise<number> {
  try {
    return await countVectorChunks(projectPath)
  } catch (err) {
    logger.warn("Embedding", "getEmbeddingCount failed", { error: toErrorMessage(err) })
    return 0
  }
}
