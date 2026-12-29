// SPDX-License-Identifier: GPL-3.0-only
import { listDirectory } from "@/commands/fs"
import { listSnapshots, loadSnapshot, type ChapterSnapshot } from "@/lib/novel/chapter"
import { normalizePath } from "@/lib/path-utils"
import { registerProjectResetCallback } from "@/lib/project-reset-registry"
import { logger, toErrorMessage } from "@/lib/utils"
import type { FileNode } from "@/types/wiki"

const SNAPSHOT_LOAD_CONCURRENCY = 8
const CHAPTER_PATH_RE = /(?:^|\/)(?:wiki|qm)\/chapters\/.+\.md$/i

interface CachedSnapshotEntry {
  mtimeMs: number
  snapshot: ChapterSnapshot | null
}

const snapshotCache = new Map<string, CachedSnapshotEntry>()

registerProjectResetCallback("dashboard-snapshot-cache", () => {
  snapshotCache.clear()
})

export function __clearDashboardSnapshotCacheForTests(): void {
  snapshotCache.clear()
}

/** 从项目文件树统计真实章节文件数（兼容 wiki/chapters 与 QM/chapters）。 */
export function countChapterFilesInTree(nodes: readonly FileNode[] | undefined | null): number {
  if (!Array.isArray(nodes) || nodes.length === 0) return 0
  let count = 0
  const stack: FileNode[] = [...nodes]
  while (stack.length > 0) {
    const node = stack.pop()!
    if (node.is_dir) {
      if (Array.isArray(node.children)) {
        for (const child of node.children) stack.push(child)
      }
      continue
    }
    if (CHAPTER_PATH_RE.test(normalizePath(node.path))) {
      count += 1
    }
  }
  return count
}

function snapshotFileNameForKey(file: number | string): string {
  if (typeof file === "string") {
    return file.endsWith(".json") ? file : `${file}.snapshot.json`
  }
  const prefix = file < 0
    ? `outline-${String(Math.abs(file)).padStart(3, "0")}`
    : String(file).padStart(3, "0")
  return `${prefix}.snapshot.json`
}

async function mapWithBoundedConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return []
  const results = new Array<R>(items.length)
  let nextIdx = 0
  const workers = Math.min(Math.max(1, limit), items.length)
  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (nextIdx < items.length) {
        const idx = nextIdx
        nextIdx += 1
        results[idx] = await worker(items[idx], idx)
      }
    }),
  )
  return results
}

async function scanSnapshotMtimes(normProject: string): Promise<Map<string, number>> {
  const mtimeByName = new Map<string, number>()
  if (typeof listDirectory !== "function") return mtimeByName
  try {
    const entries = await listDirectory(`${normProject}/.novel/snapshots`)
    if (!Array.isArray(entries)) return mtimeByName
    for (const entry of entries) {
      if (!entry.is_dir && typeof entry.mtime_ms === "number" && Number.isFinite(entry.mtime_ms) && entry.mtime_ms > 0) {
        mtimeByName.set(entry.name, entry.mtime_ms)
      }
    }
  } catch (err) {
    logger.warn("DashboardView", "snapshot directory mtime scan skipped", { error: toErrorMessage(err) })
  }
  return mtimeByName
}

async function loadSingleCachedSnapshot(
  projectPath: string,
  normProject: string,
  file: number,
  mtimeByName: ReadonlyMap<string, number>,
  activeCacheKeys: Set<string>,
): Promise<ChapterSnapshot | null> {
  const fileName = snapshotFileNameForKey(file)
  const cacheKey = `${normProject}::${fileName}`
  activeCacheKeys.add(cacheKey)
  const mtimeMs = mtimeByName.get(fileName) ?? (typeof file === "string" ? mtimeByName.get(file) : undefined)
  if (mtimeMs !== undefined) {
    const cached = snapshotCache.get(cacheKey)
    if (cached && cached.mtimeMs === mtimeMs) return cached.snapshot
  }
  const snap = await loadSnapshot(projectPath, file)
  if (mtimeMs !== undefined) {
    snapshotCache.set(cacheKey, { mtimeMs, snapshot: snap })
  }
  return snap
}

/** #126.5: 受控并发 + mtime 缓存加载章节快照，避免 450 章串行 IPC 风暴。 */
export async function loadDashboardSnapshotsCached(projectPath: string): Promise<ChapterSnapshot[]> {
  const normProject = normalizePath(projectPath)
  const snapshotFiles = await listSnapshots(projectPath)
  if (snapshotFiles.length === 0) return []

  const mtimeByName = await scanSnapshotMtimes(normProject)
  const activeCacheKeys = new Set<string>()
  const loaded = await mapWithBoundedConcurrency(
    snapshotFiles,
    SNAPSHOT_LOAD_CONCURRENCY,
    (file) => loadSingleCachedSnapshot(projectPath, normProject, file, mtimeByName, activeCacheKeys),
  )

  const projectPrefix = `${normProject}::`
  for (const key of snapshotCache.keys()) {
    if (key.startsWith(projectPrefix) && !activeCacheKeys.has(key)) {
      snapshotCache.delete(key)
    }
  }

  return loaded.filter((snap): snap is ChapterSnapshot => snap !== null)
}
