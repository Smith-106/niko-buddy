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

/** Set a cache entry, evicting the oldest (first-inserted) entry when over cap. */
export function setTemporalFactsCache(pp: string, entry: { latestRevision: string; facts: TemporalFact[] }): void {
  // delete first so re-setting an existing key moves it to the end of insertion order (most-recent).
  temporalFactsCache.delete(pp)
  temporalFactsCache.set(pp, entry)
  while (temporalFactsCache.size > TEMPORAL_FACTS_CACHE_MAX) {
    const oldest = temporalFactsCache.keys().next().value
    /* v8 ignore next */
    if (oldest === undefined) break
    temporalFactsCache.delete(oldest)
  }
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

async function loadTemporalFactsCachedInner(pp: string): Promise<TemporalFact[]> {
  // K-6 / R2-P1-2：并行浅层列举 .novel（maxDepth: 1，仅读顶层 facts.json / projection-status.json 的 mtime_ms，
  // 免疫 snapshots/ 或其它深层子目录触碰 Rust MAX_TREE_NODES=20_000 截断）+ 直接列举 .novel/snapshots
  // （独享 20,000 节点配额）。若 snapshots 直读为空但 .novel 树含 snapshots.children（兼容旧 mock），
  // 仍回退提取 snapshotsDir.children；仅节点存在但缺 mtime_ms 时回退 getFileModifiedTime。
  // DEF-045: 追踪任意非 ENOENT 读取/stat/解析降级；只要 degraded === true，禁止写入 temporalFactsCache，
  // 防止将不完整或虚构 mtime=0 的降级结果钉死在缓存中污染后续章节上下文。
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
    // No snapshots → nothing to fold. Still cache the empty result (ONLY when not degraded) so
    // repeated builds don't re-readdir, and include facts.json & ledger mtime in the 6-segment
    // revision token (`0:0:0:0:factsMtime:ledgerMtime`).
    const emptyRevision = `0:0:0:0:${factsMtime}:${ledgerMtime}`
    if (!degraded) {
      const cached = temporalFactsCache.get(pp)
      if (cached && cached.latestRevision === emptyRevision) return cached.facts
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
      setTemporalFactsCache(pp, { latestRevision: emptyRevision, facts })
    } else {
      logger.warn("ContextEngineTemporal", "skipping temporal facts cache write due to degraded read (empty entries)", {
        projectPath: pp,
      })
    }
    return facts
  }
  const maxSnapshotNumber = entries.reduce((m, e) => Math.max(m, e.number), -Infinity)
  const maxSnapshotMtime = entries.reduce((m, e) => Math.max(m, e.snapshotMtime), 0)
  // DC-6 (odyssey-improve, REG-001 同形) + K-6：6 段 revision 覆盖任意快照增删改
  // 以及 facts.json / projection-status.json 变更，避免真源或台账变动后返回陈旧缓存。
  const snapshotCount = entries.length
  const sumSnapshotMtime = entries.reduce((s, e) => s + e.snapshotMtime, 0)
  const latestRevision = `${maxSnapshotNumber}:${maxSnapshotMtime}:${snapshotCount}:${sumSnapshotMtime}:${factsMtime}:${ledgerMtime}`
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
      facts = factsFromCommittedSnapshots(await loadAllSnapshots(pp), await loadProjectionStatusLedger(pp))
    }
  } else {
    const snapshots = await loadAllSnapshots(pp)
    const ledger = await loadProjectionStatusLedger(pp)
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
    snapshotsInFlight.clear()
    return
  }
  const pp = normalizePath(projectPath)
  temporalFactsCache.delete(pp)
  temporalFactsInFlight.delete(pp)
  snapshotsInFlight.delete(pp)
}

/**
 * Test-only: clear the temporal-facts cache. Lets tests assert cold-cache
 * behavior without leaking state across cases. Not for production use.
 */
export function __resetTemporalFactsCacheForTests(): void {
  clearTemporalFactsCache()
  temporalFactsInFlight.clear()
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
    const loaded = await Promise.all(numbers.map((n) => loadSnapshot(pp, n)))
    return loaded.filter((s): s is ChapterSnapshot => s !== null && s.chapterNumber > 0)
  })()
  snapshotsInFlight.set(pp, load)
  try {
    return await load
  } finally {
    if (snapshotsInFlight.get(pp) === load) snapshotsInFlight.delete(pp)
  }
}
