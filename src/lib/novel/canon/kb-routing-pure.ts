/**
 * KB 路由与 Channel-B 检索纯函数层（零副作用叶子模块）。
 *
 * 运行时导入严格限于 `zod`、`./bm25-ranking` 与 `./canon-scope-policy`，禁止任何静态 `.json`、
 * `@/` 路径别名、Store、Tauri IPC 或 `node:fs` 导入，确保同时运行在
 * Vite/Vitest 浏览器构建与 Node 24 原生 ESM/TS 类型剥离环境中。
 */
import { z } from "zod"
import { tokenizeForBm25 } from "../context/bm25-ranking"
import { isCrossGenreAtmosphereMismatch } from "./canon-scope-policy"

const KB_ROUTING_AGENT_SCHEMA = z.record(
  z.string(),
  z.array(z.string()),
)

const KB_COLLECTION_COUNTS_SCHEMA = z.record(z.string(), z.number())

export interface KbRoutingMatrix {
  /** intent → collection allowlist（routing.agent，写作 Agent 面零 tech）。 */
  agent: Record<string, string[]>
}

export interface KbGap {
  collection: string
  impactedIntents: string[]
  message: string
}

export interface KbReferenceEntryPure {
  collection: string
  name: string
  title: string
  summary?: string
  path: string
  trust: string
  query_intent: string[]
}

export interface RetrieveKbReferencesParams {
  query: string
  intent: string
  referenceBudget?: number
  projectGenre?: string
}

export interface RetrieveKbReferencesResult {
  kbReferences: KbReferenceEntryPure[]
  routed: {
    collections: string[]
    gaps: KbGap[]
    blocked: string[]
  }
}

/** 从外部传入的 KB 视图对象解析并校验 `routing.agent` 矩阵。 */
export function loadKbRoutingMatrix(kbRoutingView: unknown): KbRoutingMatrix {
  const raw = (kbRoutingView as { routing?: { agent?: unknown } } | null | undefined)?.routing?.agent
  if (raw === undefined) {
    throw new Error("REFERENCE-KB-VIEW.json 缺少 routing.agent (E-01 产物缺失或 schema 变更)")
  }
  const parsed = KB_ROUTING_AGENT_SCHEMA.parse(raw)
  return { agent: parsed }
}

/** 从外部传入的 KB 视图对象读取并校验 `builtFrom` 指纹。 */
export function loadKbRoutingViewBuiltFrom(kbRoutingView: unknown): string {
  const raw = (kbRoutingView as { builtFrom?: unknown } | null | undefined)?.builtFrom
  if (typeof raw !== "string" || raw.length === 0) {
    throw new Error(
      "kb-routing-view.generated.json 缺少 builtFrom (P1-IMP-08 新鲜度断言失败 — " +
        "重跑 node scripts/sync-kb-view-to-niko-buddy.mjs 并重新入 git)",
    )
  }
  return raw
}

/** 从外部传入的 KB 视图对象读取并校验 `collectionCounts` 计数映射。 */
export function loadKbCollectionCounts(kbRoutingView: unknown): Record<string, number> {
  const raw = (kbRoutingView as { collectionCounts?: unknown } | null | undefined)?.collectionCounts
  if (raw === undefined) {
    throw new Error(
      "kb-routing-view.generated.json 缺少 collectionCounts (P1-IMP-08 消费面 schema 变更)",
    )
  }
  return KB_COLLECTION_COUNTS_SCHEMA.parse(raw)
}

/** K-11 写作 Agent 检索面严禁出现的保留/阻断分区（与 Rust `reference_pack.rs` 同口径）。 */
export const K11_BLOCKED_COLLECTIONS = ["tech", "blocked"] as const

/** 归一化判定 collection 分区名是否命中 K-11 禁区（trim + 小写：`tech` / `blocked`）。 */
export function isK11BlockedCollection(value: unknown): boolean {
  if (typeof value !== "string") return false
  const normalized = value.trim().toLowerCase()
  return (K11_BLOCKED_COLLECTIONS as readonly string[]).includes(normalized)
}

/** 归一化判定 trust 档位是否命中 K-11 阻断档位（trim + 小写：`blocked`）。 */
export function isK11BlockedTrust(value: unknown): boolean {
  return typeof value === "string" && value.trim().toLowerCase() === "blocked"
}

/** 断言检索结果或路由项中绝不含 `tech` / `blocked` 仓或 `trust="blocked"` 条目（K-11 安全不变量）。 */
export function assertNoTechLeak(items: readonly unknown[]): void {
  for (const item of items) {
    const obj = (typeof item === "object" && item !== null ? item : {}) as Record<string, unknown>
    if (isK11BlockedCollection(obj["collection"]) || isK11BlockedTrust(obj["trust"])) {
      throw new Error(
        `tech 隔离断言失败: 检索结果含 ${obj["collection"] ?? "?"} (trust=${obj["trust"] ?? "?"}) — ` +
        `写作 Agent 检索面 tech 零出现是安全不变量 (K-11)`,
      )
    }
  }
}

/** 根据意图路由到允许的 KB 收藏列表，并标出计数为 0 的缺口集合。 */
export function routeByQueryIntent(
  kbRoutingView: unknown,
  intent: string,
): {
  collections: string[]
  gaps: KbGap[]
  blocked: string[]
} {
  const matrix = loadKbRoutingMatrix(kbRoutingView)
  loadKbRoutingViewBuiltFrom(kbRoutingView)
  const counts = loadKbCollectionCounts(kbRoutingView)
  const allowlist = matrix.agent[intent] ?? []
  assertNoTechLeak(allowlist.map((collection) => ({ collection })))
  const collections: string[] = []
  const gaps: KbGap[] = []
  const blocked: string[] = []
  for (const collection of allowlist) {
    const count = counts[collection] ?? 0
    if (count === 0) {
      gaps.push({
        collection,
        impactedIntents: [intent],
        message: `【收藏缺失】意图「${intent}」路由面缺 ${collection} 收藏 (0 条), 已阻断该收藏检索, 禁止用 tech 工具仓冒充`,
      })
      blocked.push(collection)
      continue
    }
    collections.push(collection)
  }
  return { collections, gaps, blocked }
}

/** 提取长度 >= 2 的去重 BM25 词元，用于 Channel-B 轻量关键词匹配。 */
export function tokensForKbMatch(query: string, cap = 32): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const t of tokenizeForBm25(query)) {
    if (t.length < 2) continue
    if (seen.has(t)) continue
    seen.add(t)
    out.push(t)
    if (out.length >= cap) break
  }
  return out
}

export function isEntryCrossGenreMismatch(
  entry: Record<string, unknown>,
  projectGenre: string | undefined,
): boolean {
  const pg = projectGenre?.trim()
  if (!pg) return false
  const single = entry["genre"]
  if (typeof single === "string" && single.trim().length > 0) {
    return isCrossGenreAtmosphereMismatch(pg, single)
  }
  const multi = entry["genres"]
  if (Array.isArray(multi)) {
    const genres = multi.filter((g): g is string => typeof g === "string" && g.trim().length > 0)
    if (genres.length > 0) {
      return genres.every((g) => isCrossGenreAtmosphereMismatch(pg, g))
    }
  }
  return false
}

/** 基于显式传入的 KB 视图执行纯函数版 Channel-B 参考条目检索。 */
export function retrieveKbReferences(
  kbRoutingView: unknown,
  params: RetrieveKbReferencesParams,
): RetrieveKbReferencesResult {
  const routed = routeByQueryIntent(kbRoutingView, params.intent)
  const referenceBudget = params.referenceBudget ?? 2048
  let refChars = 0
  const tokens = tokensForKbMatch(params.query)
  const cols =
    (kbRoutingView as { collections?: Record<string, Array<Record<string, unknown>>> } | null | undefined)
      ?.collections ?? {}
  const kbReferences: KbReferenceEntryPure[] = []
  for (const collection of routed.collections) {
    const entries = cols[collection] ?? []
    for (const entry of entries) {
      if (isEntryCrossGenreMismatch(entry, params.projectGenre)) continue
      const name = String(entry["name"] ?? "")
      const title = String(entry["title"] ?? "")
      const domain = Array.isArray(entry["domain"]) ? (entry["domain"] as string[]).join(" ") : ""
      const hay = `${name} ${title} ${domain}`.toLowerCase()
      const hit = tokens.some((t) => hay.includes(t))
      if (!hit) continue
      const summary = entry["purpose"] ? String(entry["purpose"]).slice(0, 200) : undefined
      const entryText = `${title} ${summary ?? ""}`
      if (refChars + entryText.length > referenceBudget) break
      const rawTrust = entry["trust"]
      // 缺省字段回落 Channel-B 非正史参考级 reference_only（绝不视为 trusted）；
      // 显式空串/非法类型或 blocked 则按 fail-closed 标记 blocked 由 assertNoTechLeak 拦截。
      const trust =
        rawTrust === undefined || rawTrust === null
          ? "reference_only"
          : typeof rawTrust === "string" && rawTrust.trim().length > 0
            ? rawTrust.trim()
            : "blocked"
      kbReferences.push({
        collection,
        name,
        title,
        summary,
        path: `reference/${collection}/${name}`,
        trust,
        query_intent: Array.isArray(entry["query_intent"]) ? (entry["query_intent"] as string[]) : [],
      })
      refChars += entryText.length
    }
  }
  assertNoTechLeak(kbReferences)
  return { kbReferences, routed }
}
