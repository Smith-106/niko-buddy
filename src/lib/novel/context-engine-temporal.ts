/**
 * context-engine-temporal.ts — 时序事实派生视图 memo（纯搬迁，零逻辑变更）
 *
 * 从 context-engine.ts 抽出（P1 巨文件拆分，swarm ts-bloat-20261017 裁决）。
 * 边界：derived-view memo（ANL-013 C4），非持久层；ledger 仍是唯一真源。
 */
import {
  type ChapterSnapshot,
  listSnapshots,
  loadSnapshot,
} from "./chapter-ingest"
import {
  loadProjectionStatusLedger,
} from "./projection-status-ledger"
import {
  factsFromCommittedSnapshots,
  factsFromFactsFile,
} from "./temporal-memory"
import type {
  TemporalFact,
} from "./temporal-memory"
import {
  FTS_INDEX_VERSION,
  ftsIndexPath,
  getWikiFtsStatsNative,
  searchFtsIndex,
  searchWikiFtsNative,
  type FtsIndex,
} from "./fts-index"
import {
  getFileModifiedTime,
  listDirectory,
  readFile,
} from "@/commands/fs"
import {
  normalizePath,
} from "@/lib/path-utils"
import { isFileNotFoundError, logger, toErrorMessage } from "@/lib/utils"
import type {
  FileNode,
} from "@/types/wiki"

/**
 * PERF-001 (ISS-010): in-memory memo for the temporal-facts fold.
 *
 * Keyed by projectPath, the value records the `latestRevision` string the
 * cache was built against (`${maxSnapshotNumber}:${maxSnapshotMtime}`) plus
 * the folded `TemporalFact[]`. A cache hit skips reloading every snapshot
 * file; a miss reloads + re-folds. The cache is additive — on any miss the
 * original loadAllSnapshots + factsFromCommittedSnapshots path runs, so
 * behavior is identical to the uncached path (backward compatible).
 *
 * Boundary: this is a derived-view memo (ANL-013 C4), NOT a persistence
 * layer — nothing is written to disk, the ledger remains the single source
 * of truth for projection commit state. Single-user desktop rarely exceeds
 * ~10 projects, so unbounded growth is acceptable for this patch.
 */
export const temporalFactsCache = new Map<string, { latestRevision: string; facts: TemporalFact[] }>()

// PERF/ARCH (odyssey-review): bound the cache to avoid unbounded growth when
// the user opens many projects. Map preserves insertion order, so on a set
// beyond the cap we evict the oldest entry (LRU-ish; access does not promote,
// but projects are rarely revisited after switching away). 16 comfortably
// exceeds the "~10 projects" assumption while still capping worst case.
export const TEMPORAL_FACTS_CACHE_MAX = 16

function setBoundedFactsCache(
  cache: Map<string, { latestRevision: string; facts: TemporalFact[] }>,
  pp: string,
  entry: { latestRevision: string; facts: TemporalFact[] },
): void {
  // delete first so re-setting an existing key moves it to the end of insertion order (most-recent).
  cache.delete(pp)
  cache.set(pp, entry)
  while (cache.size > TEMPORAL_FACTS_CACHE_MAX) {
    const oldest = cache.keys().next().value
    /* v8 ignore next */
    if (oldest === undefined) break
    cache.delete(oldest)
  }
}

/** Set a cache entry, evicting the oldest (first-inserted) entry when over cap. */
export function setTemporalFactsCache(pp: string, entry: { latestRevision: string; facts: TemporalFact[] }): void {
  setBoundedFactsCache(temporalFactsCache, pp, entry)
}

/**
 * ISS-20260709-030 (F-004): singleflight for cold-cache builds.
 * Concurrent loadTemporalFactsCached calls for the same project on a cold
 * cache would each miss and each reload + refold the full snapshot chain
 * (N x loadSnapshot + fold). The map holds the in-progress build promise per
 * project; concurrent callers share it, so a cold-cache stampede builds once.
 * Entries are deleted on settle.
 */
const temporalFactsInFlight = new Map<string, Promise<TemporalFact[]>>()
export const committedSnapshotFactsCache = new Map<
  string,
  { latestRevision: string; facts: TemporalFact[] }
>()
const committedSnapshotFactsInFlight = new Map<string, Promise<TemporalFact[]>>()

function setCommittedSnapshotFactsCache(
  pp: string,
  entry: { latestRevision: string; facts: TemporalFact[] },
): void {
  setBoundedFactsCache(committedSnapshotFactsCache, pp, entry)
}

const DEFAULT_IO_CONCURRENCY = 16

/** 受控并发池（保序）：避免数百章节/快照同时触发无界 IPC 风暴。 */
export async function runWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return []
  const limit = Math.max(1, Math.min(Math.floor(concurrency) || 1, items.length))
  const results = new Array<R>(items.length)
  let nextIndex = 0
  const runWorker = async (): Promise<void> => {
    while (nextIndex < items.length) {
      const current = nextIndex
      nextIndex += 1
      results[current] = await worker(items[current], current)
    }
  }
  await Promise.all(Array.from({ length: limit }, () => runWorker()))
  return results
}

type CachedOutcome<T> = { ok: true; value: T } | { ok: false; error: unknown }

const INVALID_UTF8_ERROR_RE = /INVALID_UTF8|invalid\s+utf-?8/i

function isInvalidUtf8Error(error: unknown): boolean {
  return INVALID_UTF8_ERROR_RE.test(toErrorMessage(error))
}

/** 单次 buildContextPack 请求级共享读缓存：消除同次 build 内重复 readFile / listDirectory IPC。 */
export interface BuildReadCache {
  readFile: (path: string, opts?: { exactUtf8?: boolean }) => Promise<string>
  readFileOrNull: (path: string, opts?: { exactUtf8?: boolean }) => Promise<string | null>
  listDirectory: (path: string, opts?: { maxDepth?: number }) => Promise<FileNode[]>
  formalChapterCache: Map<string, Promise<unknown>>
  isNativeFtsIndexed: (projectPath: string) => Promise<boolean>
  getFtsIndex: (projectPath: string) => Promise<FtsIndex | null>
}

const buildReadCacheByContext = new WeakMap<object, BuildReadCache>()

export function createBuildReadCache(): BuildReadCache {
  const filePromises = new Map<string, Promise<CachedOutcome<string>>>()
  const dirPromises = new Map<string, Promise<CachedOutcome<FileNode[]>>>()
  const formalChapterCache = new Map<string, Promise<unknown>>()
  const nativeFtsIndexedPromises = new Map<string, Promise<boolean>>()
  const ftsIndexPromises = new Map<string, Promise<FtsIndex | null>>()

  const readFileCached = async (path: string, opts?: { exactUtf8?: boolean }): Promise<string> => {
    const normPath = normalizePath(path)
    const exactKey = `exact:${normPath}`
    const rawKey = `raw:${normPath}`
    const wantsExact = Boolean(opts?.exactUtf8)
    const key = wantsExact ? exactKey : rawKey

    if (!wantsExact) {
      const exactPending = filePromises.get(exactKey)
      if (exactPending) {
        const outcome = await exactPending
        if (outcome.ok) return outcome.value
        // 严格 UTF-8 校验失败不应阻断常规 lossy 读取，回退走 rawKey 路径
        if (!isInvalidUtf8Error(outcome.error)) throw outcome.error
      }
    } else if (!filePromises.has(exactKey)) {
      const rawPending = filePromises.get(rawKey)
      if (rawPending) {
        const rawOutcome = await rawPending
        // from_utf8_lossy 遇非法 UTF-8 必产生 U+FFFD；无 U+FFFD 时 raw 与 exactUtf8 字节等价
        if (rawOutcome.ok && !rawOutcome.value.includes("\uFFFD")) {
          return rawOutcome.value
        }
      }
    }

    let pending = filePromises.get(key)
    if (!pending) {
      pending = (async (): Promise<CachedOutcome<string>> => {
        try {
          const value = opts ? await readFile(path, opts) : await readFile(path)
          return { ok: true, value }
        } catch (error) {
          if (!isFileNotFoundError(error)) {
            filePromises.delete(key)
          }
          return { ok: false, error }
        }
      })()
      filePromises.set(key, pending)
    }
    const outcome = await pending
    if (!outcome.ok) throw outcome.error
    return outcome.value
  }

  const readFileOrNull = async (path: string, opts?: { exactUtf8?: boolean }): Promise<string | null> => {
    try {
      return await readFileCached(path, opts)
    } catch (error) {
      if (!isFileNotFoundError(error)) {
        logger.warn("ContextEngineTemporal", "BuildReadCache.readFileOrNull failed", {
          path,
          error: toErrorMessage(error),
        })
      }
      return null
    }
  }

  const listDirectoryCached = async (path: string, opts?: { maxDepth?: number }): Promise<FileNode[]> => {
    const key = `${opts?.maxDepth ?? "all"}:${normalizePath(path)}`
    let pending = dirPromises.get(key)
    if (!pending) {
      pending = (async (): Promise<CachedOutcome<FileNode[]>> => {
        try {
          const value = opts ? await listDirectory(path, opts) : await listDirectory(path)
          return { ok: true, value }
        } catch (error) {
          if (!isFileNotFoundError(error)) {
            dirPromises.delete(key)
          }
          return { ok: false, error }
        }
      })()
      dirPromises.set(key, pending)
    }
    const outcome = await pending
    if (!outcome.ok) throw outcome.error
    return outcome.value
  }

  const isNativeFtsIndexed = (projectPath: string): Promise<boolean> => {
    const pp = normalizePath(projectPath)
    let pending = nativeFtsIndexedPromises.get(pp)
    if (!pending) {
      pending = getWikiFtsStatsNative(pp)
        .then((stats) => Boolean(stats?.ready && stats.docCount > 0))
        .catch((err) => {
          logger.warn("ContextEngineTemporal", "getWikiFtsStatsNative failed in BuildReadCache", {
            projectPath: pp,
            error: toErrorMessage(err),
          })
          return false
        })
      nativeFtsIndexedPromises.set(pp, pending)
    }
    return pending
  }

  const getFtsIndex = (projectPath: string): Promise<FtsIndex | null> => {
    const pp = normalizePath(projectPath)
    let pending = ftsIndexPromises.get(pp)
    if (!pending) {
      pending = (async (): Promise<FtsIndex | null> => {
        const raw = await readFileOrNull(ftsIndexPath(pp))
        if (!raw) return null
        try {
          const parsed = JSON.parse(raw) as Partial<FtsIndex>
          if (parsed && parsed.version === FTS_INDEX_VERSION && parsed.docs && parsed.postings) {
            return parsed as FtsIndex
          }
        } catch (err) {
          logger.warn("ContextEngineTemporal", "parse fts-index.json failed in BuildReadCache", {
            projectPath: pp,
            error: toErrorMessage(err),
          })
        }
        return null
      })()
      ftsIndexPromises.set(pp, pending)
    }
    return pending
  }

  return {
    readFile: readFileCached,
    readFileOrNull,
    listDirectory: listDirectoryCached,
    formalChapterCache,
    isNativeFtsIndexed,
    getFtsIndex,
  }
}

export interface WikiSearchHitLite {
  path: string
  title: string
  snippet: string
}

/**
 * 在具备请求级 BuildReadCache 的 buildContextPack 热路径中，优先经由原生 SQLite FTS5
 * 或单次缓存的 `.niko-buddy/fts-index.json` 检索，避免 6+ 个降级数据源重复触发全盘 wiki 扫描。
 * 无缓存或无可用索引时 100% 透传 fallbackSearch（`searchWiki`）。
 */
export async function searchWikiViaFtsOrFallback(
  projectPath: string,
  query: string,
  topK: number,
  readCache: BuildReadCache | undefined,
  fallbackSearch: () => Promise<ReadonlyArray<WikiSearchHitLite>>,
): Promise<ReadonlyArray<WikiSearchHitLite>> {
  if (!readCache) {
    return fallbackSearch()
  }
  const pp = normalizePath(projectPath)
  try {
    const nativeHits = await searchWikiFtsNative(pp, query, topK)
    if (nativeHits !== null) {
      if (nativeHits.length > 0) {
        return nativeHits.map((h) => ({ path: h.path, title: h.title, snippet: h.snippet }))
      }
      if (await readCache.isNativeFtsIndexed(pp)) {
        return []
      }
    }
  } catch (err) {
    logger.warn("ContextEngineTemporal", "searchWikiFtsNative failed, falling back to JSON FTS / wiki scan", {
      projectPath: pp,
      error: toErrorMessage(err),
    })
  }

  const ftsIndex = await readCache.getFtsIndex(pp)
  if (ftsIndex && Object.keys(ftsIndex.docs).length > 0) {
    const hits = searchFtsIndex(ftsIndex, query, topK)
    return hits.map((h) => ({ path: h.path, title: h.title, snippet: "" }))
  }
  return fallbackSearch()
}

export function attachBuildReadCache(context: object, cache: BuildReadCache): BuildReadCache {
  buildReadCacheByContext.set(context, cache)
  return cache
}

export function getBuildReadCache(context: object | undefined): BuildReadCache | undefined {
  return context ? buildReadCacheByContext.get(context) : undefined
}

export interface DriftSampleResult {
  driftCount: number
  driftedFiles: string[]
}

const DRIFT_SAMPLE_CACHE_MAX = 16
const DEFAULT_DRIFT_SAMPLE_TTL_MS = 60_000
const driftSampleCache = new Map<string, { fingerprint: string; sampledAt: number; value: DriftSampleResult }>()
const driftSampleInFlight = new Map<string, Promise<DriftSampleResult | null>>()

function buildNodeFingerprint(nodes: readonly FileNode[], suffix: string): { sig: string; validMtime: boolean } {
  const matched = nodes
    .filter((n) => !n.is_dir && n.name.endsWith(suffix))
    .sort((a, b) => a.name.localeCompare(b.name))
  let hasPositiveMtime = false
  const parts: string[] = []
  for (const node of matched) {
    if (typeof node.mtime_ms !== "number" || !Number.isFinite(node.mtime_ms) || node.mtime_ms <= 0) {
      return { sig: "", validMtime: false }
    }
    hasPositiveMtime = true
    parts.push(`${node.name}@${node.mtime_ms}`)
  }
  return { sig: `${matched.length}:${parts.join(",")}`, validMtime: hasPositiveMtime }
}

async function computeDriftStateFingerprint(
  pp: string,
  readCache?: BuildReadCache,
): Promise<string | null> {
  const listDir = readCache ? readCache.listDirectory : listDirectory
  let novelNodes: FileNode[]
  let snapNodes: FileNode[]
  try {
    novelNodes = await listDir(`${pp}/.novel`, { maxDepth: 1 })
  } catch (err) {
    if (!isFileNotFoundError(err)) {
      logger.warn("ContextEngineTemporal", "computeDriftStateFingerprint list .novel failed", { error: toErrorMessage(err) })
    }
    return null
  }
  try {
    snapNodes = await listDir(`${pp}/.novel/snapshots`)
  } catch (err) {
    if (!isFileNotFoundError(err)) {
      logger.warn("ContextEngineTemporal", "computeDriftStateFingerprint list snapshots failed", { error: toErrorMessage(err) })
      return null
    }
    snapNodes = []
  }
  const novelSig = buildNodeFingerprint(novelNodes, ".json")
  const snapSig = snapNodes.length > 0 ? buildNodeFingerprint(snapNodes, ".snapshot.json") : { sig: "0:", validMtime: true }
  if (!novelSig.validMtime || !snapSig.validMtime) return null
  return `${novelSig.sig}|${snapSig.sig}`
}

/**
 * buildContextPack 热路径漂移采样缓存（指纹 + TTL + in-flight 去重）：
 * 仅当 `.novel/*.json` 与 `.novel/snapshots/*.snapshot.json` 均携带有效正 mtime 且指纹未变时复用；
 * 采样返回 null/抛错绝不写缓存（DEF-045）。
 */
export async function sampleTruthFoldDriftCached(
  projectPath: string,
  sampleFn: (pp: string) => Promise<DriftSampleResult | null>,
  options?: { readCache?: BuildReadCache; ttlMs?: number },
): Promise<DriftSampleResult | null> {
  const pp = normalizePath(projectPath)
  const ttlMs = options?.ttlMs ?? DEFAULT_DRIFT_SAMPLE_TTL_MS
  const fingerprint = await computeDriftStateFingerprint(pp, options?.readCache)
  if (fingerprint !== null) {
    const cached = driftSampleCache.get(pp)
    if (cached && cached.fingerprint === fingerprint && Date.now() - cached.sampledAt <= ttlMs) {
      return cached.value
    }
  }
  const flightKey = fingerprint ? `${pp}::${fingerprint}` : null
  if (flightKey) {
    const existing = driftSampleInFlight.get(flightKey)
    if (existing) return existing
  }
  const run = (async (): Promise<DriftSampleResult | null> => {
    const sampled = await sampleFn(pp)
    if (sampled !== null && fingerprint !== null) {
      driftSampleCache.delete(pp)
      driftSampleCache.set(pp, { fingerprint, sampledAt: Date.now(), value: sampled })
      while (driftSampleCache.size > DRIFT_SAMPLE_CACHE_MAX) {
        const oldest = driftSampleCache.keys().next().value
        if (oldest === undefined) break
        driftSampleCache.delete(oldest)
      }
    }
    return sampled
  })()
  if (flightKey) {
    driftSampleInFlight.set(flightKey, run)
    try {
      return await run
    } finally {
      if (driftSampleInFlight.get(flightKey) === run) driftSampleInFlight.delete(flightKey)
    }
  }
  return run
}

export function clearDriftSampleCache(projectPath?: string): void {
  if (projectPath === undefined) {
    driftSampleCache.clear()
    driftSampleInFlight.clear()
    return
  }
  const pp = normalizePath(projectPath)
  driftSampleCache.delete(pp)
  for (const key of driftSampleInFlight.keys()) {
    if (key.startsWith(`${pp}::`)) driftSampleInFlight.delete(key)
  }
}

/**
 * ISS-20260709-030（F-004）第二层：snapshot 全量加载的 in-flight 去重。
 * 同一次 buildContextPack 里 relatedChapters 与 temporal facts 各自调
 * loadAllSnapshots，两者共享同一次 list+load，避免同批 snapshot 读两遍。
 * 不持久化，settle 即删。
 */
const snapshotsInFlight = new Map<string, Promise<ChapterSnapshot[]>>()

export function __getTemporalFactsInFlightSizeForTests(): number {
  return temporalFactsInFlight.size
}

/**
 * 从已列举的快照目录 FileNode 列表提取 `{ number, snapshotMtime }[]`。
 * 复用 `listDirectory` 返回的 `mtime_ms`；仅节点缺 `mtime_ms` 时按去重后的 path 回退
 * `getFileModifiedTime`，并按输入序回填。
 */
async function extractSnapshotEntriesWithMtimeWithStatus(
  tree: readonly FileNode[],
): Promise<{ entries: { number: number; snapshotMtime: number }[]; degraded: boolean }> {
  const entries = tree
    .filter((f) => !f.is_dir && f.name.endsWith(".snapshot.json"))
    .map((f) => {
      const stem = f.name.split(".")[0]
      const outlineMatch = stem.match(/^outline-(\d+)$/)
      const num = outlineMatch ? -parseInt(outlineMatch[1], 10) : parseInt(stem, 10)
      return { file: f, num }
    })
    // 仅计正文章快照（排除负数大纲快照与 0）
    .filter((e) => !isNaN(e.num) && e.num > 0)
  // ISS-20260709-026: merge duplicate key computation. Multiple entries
  // can reference the same absolute file path (duplicate readdir rows /
  // case-alias twins); fetching mtime per entry would issue N getters for
  // the same key. Dedupe by file.path → one fetch per unique key, then
  // backfill by index so result order matches input order.
  const mtimeByPath = new Map<string, number>()
  const fallbackPaths: string[] = []
  for (const e of entries) {
    if (mtimeByPath.has(e.file.path)) continue
    if (typeof e.file.mtime_ms === "number") {
      mtimeByPath.set(e.file.path, e.file.mtime_ms)
    } else if (!fallbackPaths.includes(e.file.path)) {
      fallbackPaths.push(e.file.path)
    }
  }
  let degraded = false
  // 仅未携带 mtime 的节点走回退路径（正常项目上为空）。
  await Promise.all(
    fallbackPaths.map(async (filePath) => {
      const mtime = await getFileModifiedTime(filePath).catch((err) => {
        logger.warn("ContextEngineTemporal", "getFileModifiedTime failed", { filePath, error: toErrorMessage(err) })
        if (!isFileNotFoundError(err)) degraded = true
        return 0
      })
      mtimeByPath.set(filePath, mtime)
    }),
  )
  return {
    entries: entries.map((e) => ({
      number: e.num,
      snapshotMtime: mtimeByPath.get(e.file.path) ?? 0,
    })),
    degraded,
  }
}

async function resolveFileNodeMtimeWithStatus(
  node: FileNode | undefined,
): Promise<{ mtime: number; degraded: boolean }> {
  if (!node || node.is_dir) return { mtime: 0, degraded: false }
  if (typeof node.mtime_ms === "number") return { mtime: node.mtime_ms, degraded: false }
  try {
    return { mtime: await getFileModifiedTime(node.path), degraded: false }
  } catch (err) {
    logger.warn("ContextEngineTemporal", "resolveFileNodeMtime failed", { path: node.path, error: toErrorMessage(err) })
    return { mtime: 0, degraded: !isFileNotFoundError(err) }
  }
}

async function listSnapshotEntriesWithMtimeInner(
  projectPath: string,
): Promise<{ entries: { number: number; snapshotMtime: number }[]; degraded: boolean }> {
  const pp = normalizePath(projectPath)
  const snapshotDir = `${pp}/.novel/snapshots`
  try {
    const tree = await listDirectory(snapshotDir)
    return await extractSnapshotEntriesWithMtimeWithStatus(tree)
  } catch (err) {
    logger.warn("ContextEngineTemporal", "listDirectory snapshots failed", { snapshotDir, error: toErrorMessage(err) })
    return { entries: [], degraded: !isFileNotFoundError(err) }
  }
}

/**
 * List snapshot files directly (mirrors chapter-ingest.listSnapshots naming)
 * while also collecting each file's mtime(ms) in the same readdir pass.
 *
 * ISS-20260709-032：`listDirectory` 的 FileNode 已携带 `mtime_ms`，直接复用同一趟
 * readdir 的元数据，不再逐文件发 `getFileModifiedTime` IPC（N 次 → 0 次）。仅当
 * 后端未提供 mtime（旧版本/非文件节点）时，才回退到逐个获取。
 */
export async function listSnapshotEntriesWithMtime(
  projectPath: string,
): Promise<{ number: number; snapshotMtime: number }[]> {
  return (await listSnapshotEntriesWithMtimeInner(projectPath)).entries
}

/**
 * PERF-001 (ISS-010): load + fold the temporal facts for `projectPath`,
 * memoized per project-revision. Cache key combines the highest snapshot
 * number, the latest mtime among snapshot files, the snapshot COUNT, and the
 * SUM of all snapshot mtimes — so any single-file rewrite (including a
 * NON-max snapshot, e.g. rewriting chapter 5 in a 100-chapter project)
 * invalidates the cache (DC-6, REG-001 同形 fix). On cache miss the full
 * snapshot chain is loaded and folded via factsFromCommittedSnapshots; the
 * result is cached and returned. On failure returns [] (backward compatible).
 *
 * Exported for test instrumentation (cache-hit / mtime-invalidation tests).
 */
export function loadTemporalFactsCached(projectPath: string): Promise<TemporalFact[]> {
  const pp = normalizePath(projectPath)
  // ISS-20260709-030: singleflight — a cold-cache stampede (two builds
  // racing before the first populates the cache) shares one build promise
  // instead of loading + folding twice. Synchronous map check before the
  // first await guarantees the second concurrent caller observes it.
  const inFlight = temporalFactsInFlight.get(pp)
  if (inFlight !== undefined) return inFlight
  const build = loadTemporalFactsCachedInner(pp).finally(() => {
    if (temporalFactsInFlight.get(pp) === build) temporalFactsInFlight.delete(pp)
  })
  temporalFactsInFlight.set(pp, build)
  return build
}

interface TemporalRevisionProbe {
  latestRevision: string
  entriesCount: number
  degraded: boolean
}

async function probeTemporalRevision(pp: string): Promise<TemporalRevisionProbe> {
  // K-6 / R2-P1-2：并行浅层列举 .novel（maxDepth: 1）+ 直接列举 .novel/snapshots，
  // 并遵循 DEF-045：追踪任意非 ENOENT 读取/stat/解析降级，降级时严禁写入缓存。
  let degraded = false
  const [novelTree, directRes] = await Promise.all([
    listDirectory(`${pp}/.novel`, { maxDepth: 1 }).catch((err) => {
      logger.warn("ContextEngineTemporal", "listDirectory .novel failed", { error: toErrorMessage(err) })
      if (!isFileNotFoundError(err)) degraded = true
      return null
    }),
    listSnapshotEntriesWithMtimeInner(pp),
  ])

  let factsMtime = 0
  let ledgerMtime = 0
  let entries = directRes.entries
  let usedFallbackChildren = false

  if (Array.isArray(novelTree)) {
    const factsNode = novelTree.find((n) => !n.is_dir && n.name === "facts.json")
    const ledgerNode = novelTree.find((n) => !n.is_dir && n.name === "projection-status.json")
    const snapshotsDir = novelTree.find((n) => n.is_dir && n.name === "snapshots")

    const [resolvedFacts, resolvedLedger, fallbackRes] = await Promise.all([
      resolveFileNodeMtimeWithStatus(factsNode),
      resolveFileNodeMtimeWithStatus(ledgerNode),
      entries.length === 0 && Array.isArray(snapshotsDir?.children)
        ? extractSnapshotEntriesWithMtimeWithStatus(snapshotsDir.children)
        : Promise.resolve(null),
    ])
    factsMtime = resolvedFacts.mtime
    ledgerMtime = resolvedLedger.mtime
    if (resolvedFacts.degraded || resolvedLedger.degraded) degraded = true
    if (fallbackRes !== null) {
      entries = fallbackRes.entries
      usedFallbackChildren = true
      if (fallbackRes.degraded) degraded = true
    }
  }
  if (!usedFallbackChildren && directRes.degraded) {
    degraded = true
  }

  if (entries.length === 0) {
    return {
      latestRevision: `0:0:0:0:${factsMtime}:${ledgerMtime}`,
      entriesCount: 0,
      degraded,
    }
  }
  const maxSnapshotNumber = entries.reduce((m, e) => Math.max(m, e.number), -Infinity)
  const maxSnapshotMtime = entries.reduce((m, e) => Math.max(m, e.snapshotMtime), 0)
  const snapshotCount = entries.length
  const sumSnapshotMtime = entries.reduce((s, e) => s + e.snapshotMtime, 0)
  return {
    latestRevision: `${maxSnapshotNumber}:${maxSnapshotMtime}:${snapshotCount}:${sumSnapshotMtime}:${factsMtime}:${ledgerMtime}`,
    entriesCount: snapshotCount,
    degraded,
  }
}

/**
 * 已提交章节快照折叠事实缓存（供 canon_query 快照回退复用）：
 * 复用 6 段 mtime 指纹 + singleflight + DEF-045 降级永不写缓存不变量，
 * 不读取 facts.json，保持与 factsFromCommittedSnapshots(snapshots, ledger) 完全一致的语义。
 */
export function loadCommittedSnapshotFactsCached(projectPath: string): Promise<TemporalFact[]> {
  const pp = normalizePath(projectPath)
  const inFlight = committedSnapshotFactsInFlight.get(pp)
  if (inFlight !== undefined) return inFlight
  const build = loadCommittedSnapshotFactsCachedInner(pp).finally(() => {
    if (committedSnapshotFactsInFlight.get(pp) === build) {
      committedSnapshotFactsInFlight.delete(pp)
    }
  })
  committedSnapshotFactsInFlight.set(pp, build)
  return build
}

async function loadCommittedSnapshotFactsCachedInner(pp: string): Promise<TemporalFact[]> {
  const rev = await probeTemporalRevision(pp)
  let degraded = rev.degraded
  if (!degraded) {
    const cached = committedSnapshotFactsCache.get(pp)
    if (cached && cached.latestRevision === rev.latestRevision) {
      return cached.facts
    }
  }
  if (rev.entriesCount === 0) {
    if (!degraded) {
      setCommittedSnapshotFactsCache(pp, { latestRevision: rev.latestRevision, facts: [] })
    }
    return []
  }
  const [snapshots, ledger] = await Promise.all([
    loadAllSnapshots(pp).catch((err) => {
      logger.warn("ContextEngineTemporal", "loadAllSnapshots failed in committed snapshot cache", {
        projectPath: pp,
        error: toErrorMessage(err),
      })
      degraded = true
      return [] as ChapterSnapshot[]
    }),
    loadProjectionStatusLedger(pp).catch((err) => {
      logger.warn(
        "ContextEngineTemporal",
        "loadProjectionStatusLedger failed in committed snapshot cache, fallback undefined",
        {
          projectPath: pp,
          error: toErrorMessage(err),
        },
      )
      if (!isFileNotFoundError(err)) degraded = true
      return undefined
    }),
  ])
  if (snapshots.length < rev.entriesCount) {
    degraded = true
  }
  const facts = factsFromCommittedSnapshots(snapshots, ledger)
  if (!degraded) {
    setCommittedSnapshotFactsCache(pp, { latestRevision: rev.latestRevision, facts })
  } else {
    logger.warn(
      "ContextEngineTemporal",
      "skipping committed snapshot facts cache write due to degraded read",
      { projectPath: pp },
    )
  }
  return facts
}

async function loadTemporalFactsCachedInner(pp: string): Promise<TemporalFact[]> {
  const rev = await probeTemporalRevision(pp)
  let degraded = rev.degraded
  const { latestRevision } = rev

  if (rev.entriesCount === 0) {
    if (!degraded) {
      const cached = temporalFactsCache.get(pp)
      if (cached && cached.latestRevision === latestRevision) return cached.facts
    }
    // 54 ③ 读侧：无 snapshots 但 facts.json 存在（如快照被清理）→ 仍投影事实表
    const factsPath = `${pp}/.novel/facts.json`
    const factsRaw =
      typeof readFile === "function"
        ? await Promise.resolve(readFile(factsPath)).catch((err) => {
            logger.warn("ContextEngineTemporal", "readFile facts.json failed (empty entries)", { error: toErrorMessage(err) })
            if (!isFileNotFoundError(err)) degraded = true
            return null
          })
        : null
    let facts: TemporalFact[] = []
    if (factsRaw != null && factsRaw.trim().length > 0) {
      try {
        const { loadFactsFile } = await import("./facts-store")
        facts = factsFromFactsFile(loadFactsFile(factsRaw))
      } catch (err) {
        logger.warn("ContextEngineTemporal", "loadFactsFile failed (empty entries)", { error: toErrorMessage(err) })
        degraded = true
        facts = []
      }
    }
    if (!degraded) {
      setTemporalFactsCache(pp, { latestRevision, facts })
    } else {
      logger.warn("ContextEngineTemporal", "skipping temporal facts cache write due to degraded read (empty entries)", {
        projectPath: pp,
      })
    }
    return facts
  }
  if (!degraded) {
    const cached = temporalFactsCache.get(pp)
    if (cached && cached.latestRevision === latestRevision) {
      return cached.facts
    }
  }
  // 54 号设计 ③ 读侧接线：facts.json（ADR-26 真源）存在 → 优先投影；
  // ENOENT（legacy 项目 / 尚未 ingest）→ 回退 snapshot 折叠（零行为变更）。
  const factsPath = `${pp}/.novel/facts.json`
  let facts: TemporalFact[]
  // perf/mock 环境可能未注入 readFile → 防御式降级到 snapshot 折叠
  const factsRaw =
    typeof readFile === "function"
      ? await Promise.resolve(readFile(factsPath)).catch((err) => {
          logger.warn("ContextEngineTemporal", "readFile facts.json failed", { error: toErrorMessage(err) })
          if (!isFileNotFoundError(err)) degraded = true
          return null
        })
      : null
  if (factsRaw != null && factsRaw.trim().length > 0) {
    try {
      const { loadFactsFile } = await import("./facts-store")
      facts = factsFromFactsFile(loadFactsFile(factsRaw))
    } catch (err) {
      // 解析失败/损坏 → 回退 snapshot 折叠（additive 安全，不因坏表阻断，但标记 degraded 禁止缓存）
      logger.warn("ContextEngineTemporal", "loadFactsFile failed, falling back to snapshots", { error: toErrorMessage(err) })
      degraded = true
      const [snapshots, ledger] = await Promise.all([loadAllSnapshots(pp), loadProjectionStatusLedger(pp)])
      facts = factsFromCommittedSnapshots(snapshots, ledger)
    }
  } else {
    const [snapshots, ledger] = await Promise.all([loadAllSnapshots(pp), loadProjectionStatusLedger(pp)])
    facts = factsFromCommittedSnapshots(snapshots, ledger)
  }
  if (!degraded) {
    setTemporalFactsCache(pp, { latestRevision, facts })
  } else {
    logger.warn("ContextEngineTemporal", "skipping temporal facts cache write due to degraded read", {
      projectPath: pp,
    })
  }
  return facts
}

/**
 * Clear the temporal-facts cache. Pass projectPath to clear a single project's
 * entry; omit it to clear the whole cache. Production callers (e.g.
 * deleteChapterSnapshots) MUST clear after deleting a non-max snapshot — the
 * cache key `${maxSnapshotNumber}:${maxSnapshotMtime}` is unchanged by such a
 * delete, so a stale hit would inject deleted-chapter canon facts into the
 * next context build.
 */
export function clearTemporalFactsCache(projectPath?: string): void {
  if (projectPath === undefined) {
    temporalFactsCache.clear()
    temporalFactsInFlight.clear()
    committedSnapshotFactsCache.clear()
    committedSnapshotFactsInFlight.clear()
    snapshotsInFlight.clear()
    clearDriftSampleCache()
    return
  }
  const pp = normalizePath(projectPath)
  temporalFactsCache.delete(pp)
  temporalFactsInFlight.delete(pp)
  committedSnapshotFactsCache.delete(pp)
  committedSnapshotFactsInFlight.delete(pp)
  snapshotsInFlight.delete(pp)
  clearDriftSampleCache(pp)
}

/**
 * Test-only: clear the temporal-facts cache. Lets tests assert cold-cache
 * behavior without leaking state across cases. Not for production use.
 */
export function __resetTemporalFactsCacheForTests(): void {
  clearTemporalFactsCache()
  temporalFactsInFlight.clear()
  committedSnapshotFactsInFlight.clear()
}

/**
 * TASK-004: load every committed snapshot for the temporal-memory fold.
 * Uses listSnapshots + loadSnapshot (already imported). Returns an empty
 * array on failure so the temporal block is skipped (backward compatible).
 *
 * ISS-20260709-030（F-004）：cold-cache 单次 buildContextPack 会同时触发
 * relatedChapters（loadAllSnapshots）与 temporal facts（loadAllSnapshots）
 * 两条全量加载链，同批 snapshot 被 readFile 两次（100 章项目 = N×2 IPC）。
 * 这里做 **in-flight 去重**：并发同项目共享同一次加载，settle 后立即释放，
 * 不做持久缓存 —— 不引入陈旧风险，也不改变任何调用方的时序语义。
 */
export async function loadAllSnapshots(projectPath: string): Promise<ChapterSnapshot[]> {
  const pp = normalizePath(projectPath)
  const inFlight = snapshotsInFlight.get(pp)
  if (inFlight) return inFlight
  const load = (async (): Promise<ChapterSnapshot[]> => {
    const numbers = (await listSnapshots(pp)).filter((n) => n > 0)
    const loaded = await runWithConcurrency(numbers, DEFAULT_IO_CONCURRENCY, (n) => loadSnapshot(pp, n))
    return loaded.filter((s): s is ChapterSnapshot => s !== null && s.chapterNumber > 0)
  })()
  snapshotsInFlight.set(pp, load)
  try {
    return await load
  } finally {
    if (snapshotsInFlight.get(pp) === load) snapshotsInFlight.delete(pp)
  }
}
