import { streamChatManaged } from "@/lib/llm-stream"
import type { LlmConfig, RerankConfig } from "@/stores/wiki-store"
import { getOptionalWikiState } from "@/lib/novel/host-port"
import { isRerankCapableEndpoint, requestDirectRerank } from "@/lib/rerank-api"
import { resolveDefaultModel } from "@/lib/novel/kernel"
import { isTauri } from "@/lib/platform"
import { canonRerankLocal } from "@/commands/canon"
import { logger, toErrorMessage } from "@/lib/utils"

/** 分数语义 / provider 隔离枚举（互不混用原始分数尺度）。 */
export const RANK_SCORE_PROVIDERS = {
  LOCAL_LEXICAL: "local_lexical",
  LOCAL_HYBRID_SEMANTIC: "local_hybrid_semantic",
  DIRECT_HTTP: "direct_http",
  LLM_JSON: "llm_json",
  RRF_FALLBACK: "rrf_fallback",
} as const

export type RankScoreProvider =
  (typeof RANK_SCORE_PROVIDERS)[keyof typeof RANK_SCORE_PROVIDERS]

export interface RerankCandidate {
  id: string
  title: string
  snippet: string
  source?: string
  path?: string
  embedding?: number[]
}

interface RerankResponseItem {
  id: string
  score?: number
}

interface RerankResponse {
  order?: RerankResponseItem[]
}

export interface RerankOptions {
  topK?: number
  purpose?: string
  /** 显式离线开关；传入时优先于全局 useWikiStore.getState().offlineMode。 */
  offlineMode?: boolean
  /** 显式 LLM 配置；缺省回退全局 store。 */
  llmConfig?: LlmConfig
  /** 显式重排配置；缺省回退全局 store。 */
  rerankConfig?: RerankConfig
  /** 显式启用或禁用 Rust 同进程本地重排（Tauri 宿主可用时）。 */
  useLocalRustRerank?: boolean
  /** 本地模型权重或目录路径（仅本地探针，绝不触发网络请求）。 */
  localModelPath?: string
  /** 本地重排超时预算（毫秒）。 */
  localTimeoutMs?: number
  /** 强制仅使用本地文件探针（offlineMode 下强制为 true）。 */
  localFilesOnly?: boolean
  /** 可选查询稠密向量（存在时触发本地混合语义+BM25 重排）。 */
  queryEmbedding?: number[]
  /** DEF-048: 可选元信息回调，供上层感知 partial / degraded 回退状态而不改变 rerankCandidates 返回类型。 */
  onResultMeta?: (
    meta: Pick<RankedRerankResult<RerankCandidate>, "provider" | "partial" | "scoredCount" | "degraded" | "diagnostics">,
  ) => void
}

/** #177.2: 重排模式结构化诊断信息（显式区分 `local_hybrid_semantic` vs `local_lexical`）。 */
export interface RerankDiagnostics {
  mode: RankScoreProvider
  hasQueryEmbedding: boolean
  matchedCandidateEmbeddings: number
  candidateCount: number
}

export interface RankedRerankResult<T extends RerankCandidate = RerankCandidate> {
  candidates: T[]
  provider: RankScoreProvider
  partial: boolean
  scoredCount: number
  /** 仅包含当前 `provider` 同源分数尺度下的原始/模型得分。 */
  scoresById: Record<string, number>
  /** DEF-048: 当本地/远端重排发生异常回退 RRF 或局部评分降级时为 true。 */
  degraded?: boolean
  /** #177.2: 本地/重排执行模式诊断明细（显式标记 `local_hybrid_semantic` vs `local_lexical`）。 */
  diagnostics?: RerankDiagnostics
}

function extractJsonObject(raw: string): RerankResponse {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1]
  const candidate = fenced?.match(/\{[\s\S]*\}/)?.[0] ?? raw.match(/\{[\s\S]*\}/)?.[0]
  if (!candidate) {
    throw new Error("Rerank response did not contain JSON")
  }
  return JSON.parse(candidate) as RerankResponse
}

function resolveRerankModel(
  baseConfig: LlmConfig,
  rerankConfig: RerankConfig,
): LlmConfig | null {
  if (!rerankConfig.enabled) return null
  if (rerankConfig.useMainLlm) {
    return { ...baseConfig, reasoning: { mode: "off" } }
  }
  if (!rerankConfig.model.trim()) return null
  return {
    provider: rerankConfig.provider,
    apiKey: rerankConfig.apiKey,
    model: rerankConfig.model,
    ollamaUrl: rerankConfig.ollamaUrl,
    customEndpoint: rerankConfig.customEndpoint,
    apiMode: rerankConfig.provider === "custom" ? rerankConfig.apiMode : undefined,
    maxContextSize: Math.min(baseConfig.maxContextSize ?? 65536, 65536),
    reasoning: { mode: "off" },
  }
}

function buildPrompt(
  query: string,
  candidates: RerankCandidate[],
  purpose?: string,
): string {
  const serialized = candidates.map((candidate, index) => ({
    id: candidate.id,
    rank: index + 1,
    title: candidate.title,
    source: candidate.source ?? "",
    path: candidate.path ?? "",
    snippet: candidate.snippet.slice(0, 500),
  }))

  return [
    "你是一个检索结果重排助手。",
    "你的任务是根据查询意图，把候选结果按最相关到最不相关重新排序。",
    "不要生成新条目，不要修改 id，不要解释过程。",
    "优先考虑：与查询目标的直接相关性、对当前任务的可执行价值、事实约束和记忆一致性。",
    purpose ? `当前用途：${purpose}` : "",
    "",
    `查询：${query}`,
    "",
    "候选结果 JSON：",
    JSON.stringify(serialized, null, 2),
    "",
    "只返回 JSON，对象格式必须是：",
    '{"order":[{"id":"候选id","score":0.0}]}',
  ].filter(Boolean).join("\n")
}

export function isRerankEnabled(rerankConfig: RerankConfig): boolean {
  return rerankConfig.enabled
}

// ── rerank 结果缓存 (G8, 39 号修复) ───────────────────────────────
const RERANK_CACHE_TTL_MS = 60_000
const RERANK_CACHE_MAX_ENTRIES = 50

interface RerankCacheEntry<T extends RerankCandidate> {
  candidatesKey: string
  result: RankedRerankResult<T>
  cachedAt: number
}

const rerankCache = new Map<string, RerankCacheEntry<RerankCandidate>>()
let rerankCacheDataVersion = -1

export function invalidateRerankCache(): void {
  rerankCache.clear()
}

function writeCacheEntry<T extends RerankCandidate>(
  cacheKey: string,
  candidatesKey: string,
  result: RankedRerankResult<T>,
): void {
  if (result.partial) return
  if (rerankCache.size >= RERANK_CACHE_MAX_ENTRIES) {
    const oldest = rerankCache.keys().next().value
    if (oldest !== undefined) rerankCache.delete(oldest)
  }
  rerankCache.set(cacheKey, { candidatesKey, result, cachedAt: Date.now() })
}

function buildRrfFallbackResult<T extends RerankCandidate>(
  candidates: T[],
  topK?: number,
  degraded = false,
): RankedRerankResult<T> {
  const sliced = candidates.slice(0, topK ?? candidates.length)
  const scoresById: Record<string, number> = {}
  sliced.forEach((candidate, index) => {
    scoresById[candidate.id] = 1 / (60 + index + 1)
  })
  return {
    candidates: sliced,
    provider: RANK_SCORE_PROVIDERS.RRF_FALLBACK,
    partial: false,
    scoredCount: sliced.length,
    scoresById,
    ...(degraded ? { degraded: true } : {}),
  }
}

function buildLocalRerankDiagnostics<T extends RerankCandidate>(
  provider: RankScoreProvider,
  queryEmbedding: readonly number[] | undefined,
  candidates: readonly T[],
): RerankDiagnostics {
  const qLen = queryEmbedding?.length ?? 0
  const matchedCandidateEmbeddings = qLen > 0
    ? candidates.filter((c) => Array.isArray(c.embedding) && c.embedding.length === qLen).length
    : 0
  return {
    mode: provider,
    hasQueryEmbedding: qLen > 0,
    matchedCandidateEmbeddings,
    candidateCount: candidates.length,
  }
}

async function runLocalRustRerank<T extends RerankCandidate>(
  query: string,
  candidates: T[],
  candidateLimit: number,
  options: RerankOptions,
  offlineMode: boolean,
): Promise<RankedRerankResult<T> | null> {
  const candidateSlice = candidates.slice(0, candidateLimit)
  try {
    const resp = await canonRerankLocal({
      query,
      candidates: candidateSlice.map((c) => ({
        id: c.id,
        title: c.title,
        snippet: c.snippet,
        source: c.source ?? null,
        path: c.path ?? null,
        ...(c.embedding ? { embedding: c.embedding } : {}),
      })),
      ...(options.queryEmbedding ? { queryEmbedding: options.queryEmbedding } : {}),
      modelPath: options.localModelPath,
      timeoutMs: options.localTimeoutMs,
      localFilesOnly: offlineMode ? true : (options.localFilesOnly ?? true),
    })
    const byId = new Map(candidateSlice.map((candidate) => [candidate.id, candidate]))
    const ordered: T[] = []
    const used = new Set<string>()
    for (const id of resp.ordered_ids) {
      if (!id || used.has(id)) continue
      const match = byId.get(id)
      if (!match) continue
      used.add(id)
      ordered.push(match)
    }
    for (const candidate of candidateSlice) {
      if (used.has(candidate.id)) continue
      ordered.push(candidate)
    }
    const merged = [...ordered, ...candidates.slice(candidateLimit)]
    const finalCandidates = merged.slice(0, options.topK ?? merged.length)
    const scoresById: Record<string, number> = {}
    for (const item of resp.items) {
      if (item.scored && typeof item.score === "number") {
        scoresById[item.id] = item.score
      }
    }
    const provider =
      resp.provider === RANK_SCORE_PROVIDERS.LOCAL_HYBRID_SEMANTIC
        ? RANK_SCORE_PROVIDERS.LOCAL_HYBRID_SEMANTIC
        : RANK_SCORE_PROVIDERS.LOCAL_LEXICAL
    const diagnostics = buildLocalRerankDiagnostics(provider, options.queryEmbedding, candidateSlice)
    logger.info("rerank", `local rust rerank mode=${diagnostics.mode}`, {
      mode: diagnostics.mode,
      hasQueryEmbedding: diagnostics.hasQueryEmbedding,
      matchedCandidateEmbeddings: diagnostics.matchedCandidateEmbeddings,
      candidateCount: diagnostics.candidateCount,
      partial: resp.partial,
      scoredCount: resp.scored_count,
    })
    return {
      candidates: finalCandidates,
      provider,
      partial: resp.partial,
      scoredCount: resp.scored_count,
      scoresById,
      diagnostics,
      ...(resp.partial ? { degraded: true } : {}),
    }
  } catch (error) {
    console.warn("[rerank] local rust rerank failed, falling back to RRF order:", toErrorMessage(error))
    return null
  }
}

async function runDirectHttpRerank<T extends RerankCandidate>(
  modelConfig: LlmConfig,
  query: string,
  candidates: T[],
  candidateLimit: number,
  topK?: number,
): Promise<RankedRerankResult<T> | null> {
  const candidateSlice = candidates.slice(0, candidateLimit)
  try {
    const directResults = await requestDirectRerank(
      modelConfig,
      query,
      candidateSlice.map((candidate) => [candidate.title, candidate.snippet, candidate.source, candidate.path].filter(Boolean).join("\n")),
      AbortSignal.timeout(45000),
    )
    const ordered: T[] = []
    const used = new Set<number>()
    const scoresById: Record<string, number> = {}
    for (const item of directResults) {
      if (!Number.isInteger(item.index) || item.index < 0 || item.index >= candidateSlice.length || used.has(item.index)) continue
      used.add(item.index)
      const matched = candidateSlice[item.index] as T
      ordered.push(matched)
      scoresById[matched.id] = item.relevanceScore
    }
    for (let index = 0; index < candidateSlice.length; index += 1) {
      if (used.has(index)) continue
      ordered.push(candidateSlice[index] as T)
    }
    const merged = [...ordered, ...candidates.slice(candidateLimit)]
    return {
      candidates: merged.slice(0, topK ?? merged.length),
      provider: RANK_SCORE_PROVIDERS.DIRECT_HTTP,
      partial: false,
      scoredCount: used.size,
      scoresById,
    }
  } catch (error) {
    console.warn("[rerank] direct rerank endpoint failed, using original order:", toErrorMessage(error))
    return null
  }
}

async function runLlmJsonRerank<T extends RerankCandidate>(
  modelConfig: LlmConfig,
  query: string,
  candidates: T[],
  candidateLimit: number,
  options: RerankOptions,
): Promise<RankedRerankResult<T> | null> {
  const candidateSlice = candidates.slice(0, candidateLimit)
  const prompt = buildPrompt(query, candidateSlice, options.purpose)
  let content = ""
  let streamErrorMessage: string | null = null

  await streamChatManaged(modelConfig, [{ role: "user", content: prompt }], {
    onToken: (token) => {
      content += token
    },
    onDone: () => {},
    onError: (error) => {
      streamErrorMessage = toErrorMessage(error)
    },
  }, AbortSignal.timeout(45000), {
    temperature: 0,
    max_tokens: 1200,
    utilityRole: "rerank",
  }, {
    source: "Rerank",
  })

  if (streamErrorMessage) {
    console.warn("[rerank] falling back to original order:", streamErrorMessage)
    return null
  }

  let parsed: RerankResponse
  try {
    parsed = extractJsonObject(content)
  } catch (error) {
    console.warn("[rerank] could not parse response, using original order:", error)
    return null
  }

  const byId = new Map(candidateSlice.map((candidate) => [candidate.id, candidate]))
  const ordered: T[] = []
  const used = new Set<string>()
  const scoresById: Record<string, number> = {}

  for (const item of parsed.order ?? []) {
    if (!item?.id || used.has(item.id)) continue
    const candidate = byId.get(item.id)
    if (!candidate) continue
    used.add(item.id)
    ordered.push(candidate)
    if (typeof item.score === "number") {
      scoresById[item.id] = item.score
    }
  }

  for (const candidate of candidateSlice) {
    if (used.has(candidate.id)) continue
    ordered.push(candidate)
  }

  const merged = [...ordered, ...candidates.slice(candidateLimit)]
  return {
    candidates: merged.slice(0, options.topK ?? merged.length),
    provider: RANK_SCORE_PROVIDERS.LLM_JSON,
    partial: false,
    scoredCount: used.size,
    scoresById,
  }
}

function emitRerankResultMeta<T extends RerankCandidate>(
  options: RerankOptions,
  result: RankedRerankResult<T>,
): RankedRerankResult<T> {
  options.onResultMeta?.({
    provider: result.provider,
    partial: result.partial,
    scoredCount: result.scoredCount,
    degraded: result.degraded,
    ...(result.diagnostics ? { diagnostics: result.diagnostics } : {}),
  })
  return result
}

function shouldUseLocalRustRerank(
  options: RerankOptions,
  rerankConfig: ReturnType<typeof getOptionalWikiState> extends infer S
    ? S extends { rerankConfig?: infer R } ? R : undefined
    : undefined,
  tauriRuntime: boolean,
  offlineMode: boolean,
): boolean {
  if (options.useLocalRustRerank === true) return true
  return (
    options.useLocalRustRerank !== false &&
    tauriRuntime &&
    (offlineMode || rerankConfig?.recipe === "local" || Boolean(options.localModelPath))
  )
}

function buildRerankCacheSignature<T extends RerankCandidate>(
  wantsLocalRust: boolean,
  tauriRuntime: boolean,
  query: string,
  candidates: T[],
  options: RerankOptions,
  rerankConfig?: RerankConfig,
): { cacheKey: string; candidatesKey: string } {
  const modeTag = wantsLocalRust && tauriRuntime ? "local_rust" : "remote"
  const mainLlm = rerankConfig?.useMainLlm ? (options.llmConfig ?? getOptionalWikiState()?.llmConfig) : undefined
  const cfgTag = rerankConfig
    ? rerankConfig.useMainLlm
      ? `main:${mainLlm?.provider ?? ""}:${mainLlm?.model ?? ""}:${mainLlm?.customEndpoint ?? ""}`
      : `own:${rerankConfig.provider}:${rerankConfig.model}:${rerankConfig.customEndpoint ?? ""}`
    : "default"
  const qLen = options.queryEmbedding?.length ?? 0
  const matchedEmbeds = qLen > 0
    ? candidates.filter((c) => c.embedding?.length === qLen).length
    : 0
  const embedTag = qLen > 0 ? `q${qLen}:c${matchedEmbeds}` : "lex"
  const candidatesKey = candidates.map((c) => c.path ?? c.title).join("|")
  const cacheKey = `${modeTag}::${cfgTag}::${embedTag}::${query}::${candidatesKey}::${options.purpose ?? ""}::${options.topK ?? "all"}`
  return { cacheKey, candidatesKey }
}

function shouldUseDirectHttpRerank(
  rerankConfig: RerankConfig | undefined,
  modelConfig: LlmConfig,
): boolean {
  return !rerankConfig?.useMainLlm && isRerankCapableEndpoint(modelConfig)
}

export async function rerankCandidatesWithMeta<T extends RerankCandidate>(
  query: string,
  candidates: T[],
  options: RerankOptions = {},
): Promise<RankedRerankResult<T>> {
  if (candidates.length <= 1) return emitRerankResultMeta(options, buildRrfFallbackResult(candidates, options.topK))

  const offlineMode = options.offlineMode ?? getOptionalWikiState()?.offlineMode ?? false
  const storeState = options.llmConfig && options.rerankConfig ? null : (getOptionalWikiState() ?? null)
  const rerankConfig = options.rerankConfig ?? storeState?.rerankConfig
  const tauriRuntime = isTauri()

  if (options.useLocalRustRerank !== true && rerankConfig?.enabled === false) {
    return emitRerankResultMeta(options, buildRrfFallbackResult(candidates, options.topK))
  }

  const wantsLocalRust = shouldUseLocalRustRerank(options, rerankConfig, tauriRuntime, offlineMode)
  if (offlineMode && !(wantsLocalRust && tauriRuntime)) {
    return emitRerankResultMeta(options, buildRrfFallbackResult(candidates, options.topK))
  }

  const dataVersion = getOptionalWikiState()?.dataVersion ?? 0
  if (dataVersion !== rerankCacheDataVersion) {
    invalidateRerankCache()
    rerankCacheDataVersion = dataVersion
  }

  const { cacheKey, candidatesKey } = buildRerankCacheSignature(
    wantsLocalRust,
    tauriRuntime,
    query,
    candidates,
    options,
    rerankConfig,
  )
  const cached = rerankCache.get(cacheKey)
  if (cached && Date.now() - cached.cachedAt < RERANK_CACHE_TTL_MS) {
    const cachedResult = cached.result as RankedRerankResult<T>
    return emitRerankResultMeta(options, {
      ...cachedResult,
      candidates: cachedResult.candidates.slice(0, options.topK ?? cachedResult.candidates.length),
    })
  }

  const maxCandidates = rerankConfig?.maxCandidates ?? candidates.length
  const candidateLimit = Math.min(candidates.length, Math.max(options.topK ?? 0, maxCandidates))

  if (wantsLocalRust && tauriRuntime) {
    const localResult = await runLocalRustRerank(query, candidates, candidateLimit, options, offlineMode)
    if (localResult) {
      writeCacheEntry(cacheKey, candidatesKey, localResult)
      return emitRerankResultMeta(options, localResult)
    }
    return emitRerankResultMeta(options, buildRrfFallbackResult(candidates, options.topK, true))
  }

  if (offlineMode) {
    return emitRerankResultMeta(options, buildRrfFallbackResult(candidates, options.topK))
  }

  const llmConfig = resolveDefaultModel(options.llmConfig ?? storeState!.llmConfig)
  const modelConfig = rerankConfig ? resolveRerankModel(llmConfig, rerankConfig) : null
  if (!modelConfig) {
    return emitRerankResultMeta(options, buildRrfFallbackResult(candidates, options.topK))
  }

  const remoteResult = shouldUseDirectHttpRerank(rerankConfig, modelConfig)
    ? await runDirectHttpRerank(modelConfig, query, candidates, candidateLimit, options.topK)
    : await runLlmJsonRerank(modelConfig, query, candidates, candidateLimit, options)

  if (!remoteResult) {
    return emitRerankResultMeta(options, buildRrfFallbackResult(candidates, options.topK, true))
  }
  writeCacheEntry(cacheKey, candidatesKey, remoteResult)
  return emitRerankResultMeta(options, remoteResult)
}

export async function rerankCandidates<T extends RerankCandidate>(
  query: string,
  candidates: T[],
  options: RerankOptions = {},
): Promise<T[]> {
  const result = await rerankCandidatesWithMeta(query, candidates, options)
  return result.candidates
}
