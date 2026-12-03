/**
 * reference-pack-reader.ts — 本地只读 SQLite FTS5 参考包检索客户端（Phase 1A / G1）。
 *
 * 经 Rust `reference_pack_inspect` / `reference_pack_search` 读取离线参考包（如 `weknora-wiki-v1.sqlite`
 * 或 `corpus-165k-bm25.sqlite`），并在 TS 侧叠加 MMR (`mmrRerank`) 多样性重排与 K-11 `assertNoTechLeak` 防线。
 */
import { invoke } from "@tauri-apps/api/core"
import { assertNoTechLeak } from "./kb-routing-pure"
import { mmrRerank } from "./search-strategy"

export const DEFAULT_WEKNORA_PACK_ID = "weknora-wiki-v1"
export const DEFAULT_REFERENCE_LIMIT = 8
export const MAX_REFERENCE_LIMIT = 25

export interface ReferencePackInspectResult {
  packPath: string
  packId: string
  schemaVersion: string
  totalPages: number
  sizeBytes: number
  collectionCounts: Record<string, number>
  builtAt?: string | null
}

export interface ReferencePackHitRaw {
  id: string
  collection: string
  title: string
  slug: string
  wikiPath: string
  pageType: string
  status: string
  summary: string
  snippet: string
  score: number
  trust: string
}

export interface ReferencePackHit extends ReferencePackHitRaw {
  /** 与 `mmrRerank` 对齐的正向相关性分数。 */
  relevance: number
  path: string
}

export interface ReferencePackSearchIpcResponse {
  packPath: string
  query: string
  matchMode: string
  elapsedMs: number
  hits: ReferencePackHitRaw[]
}

export interface SearchReferencePackOptions {
  packPath: string
  query: string
  collections?: string[]
  limit?: number
  includeDrafts?: boolean
  useMmr?: boolean
  mmrLambda?: number
  /** 为 true 时在非 Tauri 宿主异常下直接抛错而非降级空结果。 */
  strict?: boolean
}

export interface ReferencePackSearchOutput {
  packPath: string
  query: string
  matchMode: string
  elapsedMs: number
  rerankedWithMmr: boolean
  degraded: boolean
  hits: ReferencePackHit[]
}

function isSecurityOrDomainError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "")
  return (
    msg.includes("FS_SCOPE_DENIED") ||
    msg.includes("REFERENCE_PACK_") ||
    msg.includes("tech 隔离断言失败")
  )
}

function validateRequestedCollections(collections?: readonly string[]): string[] | undefined {
  if (!collections || collections.length === 0) return undefined
  const cleaned: string[] = []
  for (const col of collections) {
    const norm = col.trim().toLowerCase()
    if (!norm) continue
    assertNoTechLeak([{ collection: norm, trust: norm === "blocked" ? "blocked" : "reference_only" }])
    if (!cleaned.includes(norm)) cleaned.push(norm)
  }
  return cleaned.length > 0 ? cleaned : undefined
}

/** 查询本地参考包元信息与集合分布（非 Tauri 宿主降级返回 null；安全/领域错误透传）。 */
export async function inspectReferencePack(
  packPath: string,
  options: { strict?: boolean } = {},
): Promise<ReferencePackInspectResult | null> {
  const trimmed = packPath.trim()
  if (!trimmed) {
    throw new Error("REFERENCE_PACK_INVALID_PATH: packPath must not be empty")
  }
  try {
    const result = await invoke<ReferencePackInspectResult>("reference_pack_inspect", {
      packPath: trimmed,
    })
    if (result && result.collectionCounts) {
      for (const key of Object.keys(result.collectionCounts)) {
        const lower = key.trim().toLowerCase()
        if (lower === "tech" || lower === "blocked") {
          assertNoTechLeak([{ collection: lower, trust: lower === "blocked" ? "blocked" : "reference_only" }])
        }
      }
    }
    return result
  } catch (err) {
    if (options.strict || isSecurityOrDomainError(err)) {
      throw err
    }
    console.warn("[reference-pack-reader] reference_pack_inspect 不可用，降级返回 null:", err)
    return null
  }
}

/** 检索本地只读参考包，并在 TS 层执行 K-11 校验与 MMR 去冗重排。 */
export async function searchReferencePack(
  options: SearchReferencePackOptions,
): Promise<ReferencePackSearchOutput> {
  const packPath = options.packPath.trim()
  if (!packPath) {
    throw new Error("REFERENCE_PACK_INVALID_PATH: packPath must not be empty")
  }
  const safeCollections = validateRequestedCollections(options.collections)
  const limit = Math.max(
    1,
    Math.min(MAX_REFERENCE_LIMIT, Math.trunc(options.limit ?? DEFAULT_REFERENCE_LIMIT)),
  )
  const useMmr = options.useMmr ?? true
  const fetchLimit = useMmr ? Math.min(50, Math.max(limit * 2, limit + 4)) : limit

  let rawResponse: ReferencePackSearchIpcResponse
  try {
    rawResponse = await invoke<ReferencePackSearchIpcResponse>("reference_pack_search", {
      packPath,
      query: options.query,
      collections: safeCollections,
      limit: fetchLimit,
      includeDrafts: options.includeDrafts ?? false,
    })
  } catch (err) {
    if (options.strict || isSecurityOrDomainError(err)) {
      throw err
    }
    console.warn("[reference-pack-reader] reference_pack_search 不可用，降级返回空集:", err)
    return {
      packPath,
      query: options.query,
      matchMode: "degraded",
      elapsedMs: 0,
      rerankedWithMmr: false,
      degraded: true,
      hits: [],
    }
  }

  const rawHits = Array.isArray(rawResponse?.hits) ? rawResponse.hits : []
  assertNoTechLeak(rawHits)

  const candidates: ReferencePackHit[] = rawHits.map((hit) => ({
    ...hit,
    relevance: typeof hit.score === "number" && Number.isFinite(hit.score) ? hit.score : 0,
    path: `reference-pack/${hit.collection}/${hit.wikiPath || hit.slug || hit.id}`,
  }))

  const finalHits = useMmr && candidates.length > 1
    ? mmrRerank(candidates, {
        k: limit,
        lambda: options.mmrLambda ?? 0.7,
        textOf: (item) => `${item.title} ${item.snippet || item.summary}`.trim(),
      })
    : candidates.slice(0, limit)

  assertNoTechLeak(finalHits)
  return {
    packPath: rawResponse?.packPath || packPath,
    query: rawResponse?.query ?? options.query,
    matchMode: rawResponse?.matchMode ?? "and",
    elapsedMs: typeof rawResponse?.elapsedMs === "number" ? rawResponse.elapsedMs : 0,
    rerankedWithMmr: useMmr && candidates.length > 1,
    degraded: false,
    hits: finalHits,
  }
}
