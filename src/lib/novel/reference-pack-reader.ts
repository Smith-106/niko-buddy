/**
 * reference-pack-reader.ts — 本地只读 SQLite FTS5 参考包检索客户端（Phase 1A / G1）。
 *
 * 经 Rust `reference_pack_inspect` / `reference_pack_search` 读取离线参考包（如 `weknora-wiki-v1.sqlite`
 * 或 `corpus-165k-bm25.sqlite`），并在 TS 侧叠加 MMR (`mmrRerank`) 多样性重排与 K-11 `assertNoTechLeak` 防线。
 */
import { invoke } from "@tauri-apps/api/core"
import { fileExists, getExecutableDir, getResourceDir } from "@/commands/fs"
import { isFileNotFoundError, logger, toErrorMessage } from "@/lib/utils"
import { assertNoTechLeak } from "./kb-routing-pure"
import { mmrRerank } from "./search-strategy"

export const DEFAULT_165K_PACK_ID = "corpus-165k-bm25"
export const DEFAULT_WEKNORA_PACK_ID = "weknora-wiki-v1"
export const DEFAULT_REFERENCE_PACK_IDS = [
  DEFAULT_165K_PACK_ID,
  DEFAULT_WEKNORA_PACK_ID,
] as const
export const DEFAULT_LEGACY_DEV_REF_PACK_DIR = "D:/writing/_reference-packs"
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

export interface BuildReferencePackCandidatesOptions {
  projectPath?: string | null
  resourceDir?: string | null
  executableDir?: string | null
  userAssetsDir?: string | null
  packIds?: readonly string[]
  includeLegacyDevFallback?: boolean
}

export interface ResolveReferencePackPathOptions extends BuildReferencePackCandidatesOptions {
  packPath?: string
  fileExists?: (path: string) => Promise<boolean>
  inspectPack?: (packPath: string, options?: { strict?: boolean }) => Promise<ReferencePackInspectResult | null>
  loadAppDirs?: () => Promise<{
    resourceDir?: string | null
    executableDir?: string | null
    userAssetsDir?: string | null
  }>
}

export interface SearchReferencePackOptions {
  packPath?: string
  projectPath?: string
  resolveOptions?: ResolveReferencePackPathOptions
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

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/
const ALLOWED_PACK_EXT_RE = /\.(?:sqlite|sqlite3|db)$/i

function normalizeSlashPath(raw: string): string {
  return raw.trim().replace(/\\/g, "/").replace(/\/+$/, "")
}

export function isSafeReferencePackPath(rawPath: string): boolean {
  const trimmed = rawPath.trim()
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return false
  const normalized = trimmed.replace(/\\/g, "/")
  const segments = normalized.split("/")
  for (const seg of segments) {
    if (seg === "..") return false
    const cleaned = seg.trim().replace(/[. ]+$/, "").toLowerCase()
    if (cleaned === ".git") return false
  }
  return ALLOWED_PACK_EXT_RE.test(normalized)
}

function isSafeDirPrefix(rawDir: string | null | undefined): rawDir is string {
  if (typeof rawDir !== "string") return false
  const trimmed = rawDir.trim()
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return false
  const normalized = trimmed.replace(/\\/g, "/")
  return !normalized.split("/").some((seg) => {
    if (seg === "..") return true
    return seg.trim().replace(/[. ]+$/, "").toLowerCase() === ".git"
  })
}

/** 构造标准工作区 / 用户资产 / 随包资源 / 可执行目录 / 开发兜底的参考包候选路径（165k 优先）。 */
export function buildDefaultReferencePackCandidates(
  options: BuildReferencePackCandidatesOptions = {},
): string[] {
  const packIds = (options.packIds && options.packIds.length > 0
    ? options.packIds
    : DEFAULT_REFERENCE_PACK_IDS
  )
    .map((id) => id.trim())
    .filter((id) => id.length > 0 && !/[\\/]/.test(id) && !CONTROL_CHAR_RE.test(id))

  const subDirs: string[] = []
  if (isSafeDirPrefix(options.projectPath)) {
    const proj = normalizeSlashPath(options.projectPath)
    if (proj) {
      subDirs.push(`${proj}/.niko-buddy/reference-packs`, `${proj}/_reference-packs`, `${proj}/reference-packs`)
    }
  }
  if (isSafeDirPrefix(options.userAssetsDir)) {
    const assets = normalizeSlashPath(options.userAssetsDir)
    if (assets) {
      subDirs.push(`${assets}/reference-packs`, `${assets}/_reference-packs`)
    }
  }
  if (isSafeDirPrefix(options.resourceDir)) {
    const res = normalizeSlashPath(options.resourceDir)
    if (res) {
      subDirs.push(`${res}/reference-packs`, `${res}/_reference-packs`, res)
    }
  }
  if (isSafeDirPrefix(options.executableDir)) {
    const exe = normalizeSlashPath(options.executableDir)
    if (exe) {
      subDirs.push(`${exe}/reference-packs`, `${exe}/_reference-packs`)
    }
  }
  if (options.includeLegacyDevFallback === true) {
    subDirs.push(DEFAULT_LEGACY_DEV_REF_PACK_DIR)
  }

  const candidates: string[] = []
  const seen = new Set<string>()
  for (const dir of subDirs) {
    for (const packId of packIds) {
      const full = `${dir}/${packId}.sqlite`
      if (!isSafeReferencePackPath(full) || seen.has(full)) continue
      seen.add(full)
      candidates.push(full)
    }
  }
  return candidates
}

interface ReferenceAppDirs {
  resourceDir: string | null
  executableDir: string | null
  userAssetsDir: string | null
}

const REFERENCE_PACK_PATH_CACHE_TTL_MS = 30_000
let referenceAppDirsInFlight: Promise<ReferenceAppDirs> | null = null
const resolvedReferencePackPathCache = new Map<
  string,
  { path: string | null; expiresAt: number; projectKey: string }
>()

/** 清除参考包路径解析 TTL 缓存（按项目或全局），用于参考包被移除/替换后的即时重探测。 */
export function invalidateReferencePackPathCache(projectPath?: string): void {
  if (projectPath === undefined) {
    resolvedReferencePackPathCache.clear()
    return
  }
  const normalized = normalizeSlashPath(projectPath).toLowerCase()
  for (const [key, entry] of resolvedReferencePackPathCache.entries()) {
    if (
      entry.projectKey === normalized ||
      (entry.path !== null && normalizeSlashPath(entry.path).toLowerCase() === normalized)
    ) {
      resolvedReferencePackPathCache.delete(key)
    }
  }
}

/** 清理参考包应用目录 singleflight 与路径缓存（测试或重置用）。 */
export function clearReferencePackCaches(): void {
  referenceAppDirsInFlight = null
  resolvedReferencePackPathCache.clear()
}

function buildResolvedPathCacheKey(options: ResolveReferencePackPathOptions): {
  key: string
  projectKey: string
} {
  const projectKey = options.projectPath ? normalizeSlashPath(options.projectPath).toLowerCase() : ""
  const packIdsKey = options.packIds ? options.packIds.join(",") : ""
  const key = [
    projectKey,
    options.resourceDir === undefined ? "<auto>" : String(options.resourceDir ?? ""),
    options.executableDir === undefined ? "<auto>" : String(options.executableDir ?? ""),
    options.userAssetsDir === undefined ? "<auto>" : String(options.userAssetsDir ?? ""),
    packIdsKey,
    options.includeLegacyDevFallback === true ? "1" : "0",
  ].join("|")
  return { key, projectKey }
}

function isPackMissingError(err: unknown): boolean {
  if (isFileNotFoundError(err)) return true
  const msg = toErrorMessage(err)
  return msg.includes("REFERENCE_PACK_NOT_FOUND") || /not\s+found|no\s+such\s+file|不存在/i.test(msg)
}

async function defaultLoadReferenceAppDirs(): Promise<ReferenceAppDirs> {
  if (referenceAppDirsInFlight) return referenceAppDirsInFlight
  const pending = (async (): Promise<ReferenceAppDirs> => {
    const [resOutcome, exeOutcome, appDataOutcome] = await Promise.allSettled([
      getResourceDir(),
      getExecutableDir(),
      import("@tauri-apps/api/path").then(async ({ appDataDir, join }) => {
        const base = await appDataDir()
        return join(base, ".niko-buddy", "user-assets")
      }),
    ])
    const resolved: ReferenceAppDirs = {
      resourceDir: resOutcome.status === "fulfilled" ? resOutcome.value : null,
      executableDir: exeOutcome.status === "fulfilled" ? exeOutcome.value : null,
      userAssetsDir: appDataOutcome.status === "fulfilled" ? appDataOutcome.value : null,
    }
    if (
      resolved.resourceDir === null &&
      resolved.executableDir === null &&
      resolved.userAssetsDir === null
    ) {
      referenceAppDirsInFlight = null
    }
    return resolved
  })()
  referenceAppDirsInFlight = pending
  return pending
}

async function safeProbePackExists(
  candidate: string,
  probeFn: (path: string) => Promise<boolean>,
): Promise<boolean> {
  try {
    return await probeFn(candidate)
  } catch (err) {
    // 非 Tauri 环境或未授权回退路径触发 FS_SCOPE_DENIED 时安全跳过继续探测下一个候选
    logger.warn("reference-pack-reader", "safeProbePackExists skipped candidate", {
      candidate,
      error: toErrorMessage(err),
    })
    return false
  }
}

/** 解析并自动探测默认离线 SQLite 参考包路径；显式传入 `packPath` 时严格优先。 */
export async function resolveReferencePackPath(
  options: ResolveReferencePackPathOptions = {},
): Promise<string | null> {
  if (options.packPath !== undefined) {
    const explicit = options.packPath.trim()
    if (!explicit || !isSafeReferencePackPath(explicit)) {
      throw new Error("REFERENCE_PACK_INVALID_PATH: packPath must be a safe .sqlite/.sqlite3/.db path")
    }
    return explicit.replace(/\\/g, "/")
  }

  const canUsePathCache =
    options.fileExists === undefined &&
    options.loadAppDirs === undefined &&
    options.inspectPack === undefined
  const cacheMeta = canUsePathCache ? buildResolvedPathCacheKey(options) : null
  if (cacheMeta) {
    const cached = resolvedReferencePackPathCache.get(cacheMeta.key)
    if (cached && cached.expiresAt > Date.now()) {
      return cached.path
    }
  }

  const needAppDirs =
    options.resourceDir === undefined ||
    options.executableDir === undefined ||
    options.userAssetsDir === undefined
  const loadedDirs = needAppDirs
    ? await (options.loadAppDirs ?? defaultLoadReferenceAppDirs)()
    : undefined

  const candidates = buildDefaultReferencePackCandidates({
    projectPath: options.projectPath,
    resourceDir: options.resourceDir !== undefined ? options.resourceDir : loadedDirs?.resourceDir,
    executableDir: options.executableDir !== undefined ? options.executableDir : loadedDirs?.executableDir,
    userAssetsDir: options.userAssetsDir !== undefined ? options.userAssetsDir : loadedDirs?.userAssetsDir,
    packIds: options.packIds,
    includeLegacyDevFallback: options.includeLegacyDevFallback,
  })
  const probeFn = options.fileExists ?? fileExists
  // 并行探测全部候选路径，随后严格按原始优先级顺序选取首个命中项。
  const existsFlags = await Promise.all(
    candidates.map((candidate) => safeProbePackExists(candidate, probeFn)),
  )
  let resolvedPath: string | null = null
  for (let i = 0; i < candidates.length; i += 1) {
    if (!existsFlags[i]) continue
    const candidate = candidates[i]!
    if (options.inspectPack) {
      try {
        const meta = await options.inspectPack(candidate, { strict: true })
        if (!meta) continue
        if (meta.collectionCounts) {
          for (const key of Object.keys(meta.collectionCounts)) {
            const lower = key.trim().toLowerCase()
            if (lower === "tech" || lower === "blocked") {
              assertNoTechLeak([{ collection: lower, trust: lower === "blocked" ? "blocked" : "reference_only" }])
            }
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err ?? "")
        if (msg.includes("tech 隔离断言失败") || msg.includes("REFERENCE_PACK_BLOCKED_COLLECTION")) {
          throw err
        }
        continue
      }
    }
    resolvedPath = candidate
    break
  }
  if (cacheMeta) {
    resolvedReferencePackPathCache.set(cacheMeta.key, {
      path: resolvedPath,
      expiresAt: Date.now() + REFERENCE_PACK_PATH_CACHE_TTL_MS,
      projectKey: cacheMeta.projectKey,
    })
  }
  return resolvedPath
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

/** 查询本地参考包元信息与集合分布（未传路径时自动探测；非 Tauri 宿主或未找到时降级返回 null；安全/领域错误透传）。 */
export async function inspectReferencePack(
  packPath?: string,
  options: { strict?: boolean; projectPath?: string; resolveOptions?: ResolveReferencePackPathOptions } = {},
): Promise<ReferencePackInspectResult | null> {
  let targetPath: string | null
  if (packPath !== undefined) {
    const trimmed = packPath.trim()
    if (!trimmed) {
      throw new Error("REFERENCE_PACK_INVALID_PATH: packPath must not be empty")
    }
    targetPath = trimmed
  } else {
    targetPath = await resolveReferencePackPath({
      projectPath: options.projectPath,
      ...options.resolveOptions,
    })
    if (!targetPath) return null
  }
  try {
    const result = await invoke<ReferencePackInspectResult>("reference_pack_inspect", {
      packPath: targetPath,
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
    if (isPackMissingError(err)) {
      invalidateReferencePackPathCache(options.projectPath ?? targetPath)
    }
    if (options.strict || isSecurityOrDomainError(err)) {
      throw err
    }
    console.warn("[reference-pack-reader] reference_pack_inspect 不可用，降级返回 null:", err)
    return null
  }
}

/** 检索本地只读参考包，并在 TS 层执行 K-11 校验与 MMR 去冗重排（支持缺省 `packPath` 自动探测）。 */
export async function searchReferencePack(
  options: SearchReferencePackOptions,
): Promise<ReferencePackSearchOutput> {
  let packPath: string
  if (options.packPath !== undefined) {
    const trimmed = options.packPath.trim()
    if (!trimmed) {
      throw new Error("REFERENCE_PACK_INVALID_PATH: packPath must not be empty")
    }
    packPath = trimmed
  } else {
    const discovered = await resolveReferencePackPath({
      projectPath: options.projectPath,
      ...options.resolveOptions,
    })
    if (!discovered) {
      return {
        packPath: "",
        query: options.query,
        matchMode: "degraded",
        elapsedMs: 0,
        rerankedWithMmr: false,
        degraded: true,
        hits: [],
      }
    }
    packPath = discovered
  }
  const safeCollections = validateRequestedCollections(options.collections)
  const rawLimit = options.limit ?? DEFAULT_REFERENCE_LIMIT
  const safeLimit =
    typeof rawLimit === "number" && Number.isFinite(rawLimit)
      ? Math.trunc(rawLimit)
      : DEFAULT_REFERENCE_LIMIT
  const limit = Math.max(1, Math.min(MAX_REFERENCE_LIMIT, safeLimit))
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
    if (isPackMissingError(err)) {
      invalidateReferencePackPathCache(options.projectPath ?? packPath)
    }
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
