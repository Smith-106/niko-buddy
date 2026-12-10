import { readFile, writeFileAtomic, fileExists } from "@/commands/fs"
import { normalizePath, isAbsolutePath } from "@/lib/path-utils"
import { withProjectLock } from "@/lib/project-mutex"
import { bytesToHex, isFileNotFoundError, logger, toErrorMessage } from "@/lib/utils"

/**
 * SHA256-based ingest cache.
 * Stores hash of source file content → skips re-ingest if unchanged.
 * Cache file: .niko-buddy/ingest-cache.json
 */

interface CacheEntry {
  hash: string
  timestamp: number
  filesWritten: string[]
}

interface CacheData {
  entries: Record<string, CacheEntry> // keyed by source filename
}

async function sha256(content: string): Promise<string> {
  const encoder = new TextEncoder()
  const data = encoder.encode(content)
  const hashBuffer = await crypto.subtle.digest("SHA-256", data)
  const hashArray = Array.from(new Uint8Array(hashBuffer))
  return bytesToHex(hashArray)
}

function cachePath(projectPath: string): string {
  return `${normalizePath(projectPath)}/.niko-buddy/ingest-cache.json`
}

function cacheLockKey(projectPath: string): string {
  return `ingest-cache:${normalizePath(projectPath).replace(/\/+$/, "")}`
}

async function loadCache(
  projectPath: string,
  options?: { strict?: boolean },
): Promise<CacheData> {
  const strict = options?.strict === true
  let raw: string
  try {
    raw = await readFile(cachePath(projectPath))
  } catch (err) {
    if (isFileNotFoundError(err)) {
      return { entries: {} }
    }
    if (strict) {
      throw err
    }
    logger.warn("ingest-cache", "Failed to load ingest cache; treating as cold cache", {
      error: toErrorMessage(err),
    })
    return { entries: {} }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    if (strict) {
      throw new Error(`ingest-cache.json JSON 损坏，拒绝覆写：${toErrorMessage(err)}`)
    }
    logger.warn("ingest-cache", "Corrupt ingest cache JSON; treating as cold cache", {
      error: toErrorMessage(err),
    })
    return { entries: {} }
  }
  const entries = (parsed as { entries?: unknown } | null)?.entries
  if (!entries || typeof entries !== "object" || Array.isArray(entries)) {
    if (strict) {
      throw new Error("ingest-cache.json 缺少有效的 entries 对象，拒绝覆写")
    }
    logger.warn("ingest-cache", "Invalid ingest cache entries payload; treating as cold cache")
    return { entries: {} }
  }
  return { entries: entries as Record<string, CacheEntry> }
}

async function saveCache(projectPath: string, cache: CacheData): Promise<void> {
  try {
    await writeFileAtomic(cachePath(projectPath), JSON.stringify(cache, null, 2))
  } catch (err) {
    logger.warn("ingest-cache", "Failed to save ingest cache", {
      error: toErrorMessage(err),
    })
    throw err
  }
}

/**
 * Check if a source file has already been ingested with the same content.
 * Returns the list of previously written files if cached, or null if ingest
 * is needed.
 *
 * IMPORTANT: a cache hit is only returned if every previously-written file
 * still exists on disk. Otherwise we treat the cache as stale and fall
 * through to a full re-ingest. Historically we returned the cached list
 * blindly, which surfaced ghost entries in the activity panel — clicking
 * them gave the preview panel a missing file, and the auto-save path then
 * materialized a `[Binary file: ...]` stub at the now-empty location.
 */
export async function checkIngestCache(
  projectPath: string,
  sourceFileName: string,
  sourceContent: string,
): Promise<string[] | null> {
  const cache = await loadCache(projectPath)
  const entry = cache.entries[sourceFileName]
  if (!entry) return null

  const currentHash = await sha256(sourceContent)
  if (entry.hash !== currentHash) return null

  const pp = normalizePath(projectPath)
  for (const filePath of entry.filesWritten) {
    const fullPath = isAbsolutePath(filePath)
      ? normalizePath(filePath)
      : `${pp}/${filePath}`
    try {
      if (!(await fileExists(fullPath))) {
        return null
      }
    } catch {
      // If the existence check itself fails, fall back to re-ingest —
      // safer than trusting a stale cache entry.
      return null
    }
  }

  return entry.filesWritten
}

/**
 * Save ingest result to cache after successful ingest.
 */
export async function saveIngestCache(
  projectPath: string,
  sourceFileName: string,
  sourceContent: string,
  filesWritten: string[],
): Promise<void> {
  await withProjectLock(cacheLockKey(projectPath), async () => {
    const cache = await loadCache(projectPath, { strict: true })
    const hash = await sha256(sourceContent)
    const newEntries = { ...cache.entries }
    newEntries[sourceFileName] = {
      hash,
      timestamp: Date.now(),
      filesWritten,
    }
    await saveCache(projectPath, { entries: newEntries })
  })
}

/**
 * Remove a source file entry from cache (e.g., when source is deleted).
 */
export async function removeFromIngestCache(
  projectPath: string,
  sourceFileName: string,
): Promise<void> {
  await withProjectLock(cacheLockKey(projectPath), async () => {
    const cache = await loadCache(projectPath, { strict: true })
    const newEntries = { ...cache.entries }
    delete newEntries[sourceFileName]
    await saveCache(projectPath, { entries: newEntries })
  })
}
