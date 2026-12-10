import { invoke } from "@tauri-apps/api/core"
import { normalizePath } from "@/lib/path-utils"
import { isTauri } from "@/lib/platform"
import { logger, toErrorMessage } from "@/lib/utils"

export interface WikiFtsRebuildResult {
  indexed: number
  skippedDrafts: number
  errors: string[]
  elapsedMs: number
  dbPath: string
}

export interface WikiFtsHit {
  path: string
  relPath: string
  title: string
  snippet: string
  score: number
}

export interface WikiFtsStats {
  ready: boolean
  docCount: number
  wikiDir: string
  dbPath: string
  updatedAt: number
}

export interface WikiFtsUpsertResult {
  updated: boolean
  skippedDraft: boolean
  relPath: string
  virtualPath: string
}

export interface WikiFtsDeleteResult {
  deleted: boolean
  relPath: string
}

function asRecord(raw: unknown): Record<string, unknown> | null {
  return raw !== null && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : null
}

/**
 * 触发 Rust SQLite FTS5 全量重建；非 Tauri、mock 占位响应或 IPC 异常均返回 null，
 * 以便上层无缝回退纯 JS `.niko-buddy/fts-index.json`。
 */
export async function rebuildWikiFtsNative(
  projectPath: string,
): Promise<WikiFtsRebuildResult | null> {
  if (!isTauri()) return null
  try {
    const raw = await invoke<unknown>("wiki_fts_rebuild", {
      projectPath: normalizePath(projectPath),
    })
    const rec = asRecord(raw)
    if (
      !rec
      || typeof rec.indexed !== "number"
      || !Number.isFinite(rec.indexed)
      || !Array.isArray(rec.errors)
    ) {
      return null
    }
    return {
      indexed: rec.indexed,
      skippedDrafts: typeof rec.skippedDrafts === "number" ? rec.skippedDrafts : 0,
      errors: rec.errors.map((e) => String(e)),
      elapsedMs: typeof rec.elapsedMs === "number" ? rec.elapsedMs : 0,
      dbPath: typeof rec.dbPath === "string" ? rec.dbPath : "",
    }
  } catch (err) {
    logger.warn("wiki-fts", "wiki_fts_rebuild failed, fallback null", { error: toErrorMessage(err) })
    return null
  }
}

export async function searchWikiFtsNative(
  projectPath: string,
  query: string,
  limit = 20,
): Promise<WikiFtsHit[] | null> {
  if (!isTauri()) return null
  try {
    const raw = await invoke<unknown>("wiki_fts_search", {
      projectPath: normalizePath(projectPath),
      query,
      limit,
    })
    if (!Array.isArray(raw)) return null
    const hits: WikiFtsHit[] = []
    for (const item of raw) {
      const rec = asRecord(item)
      if (
        !rec
        || typeof rec.path !== "string"
        || typeof rec.title !== "string"
        || typeof rec.snippet !== "string"
        || typeof rec.score !== "number"
      ) {
        continue
      }
      hits.push({
        path: rec.path,
        relPath: typeof rec.relPath === "string" ? rec.relPath : rec.path,
        title: rec.title,
        snippet: rec.snippet,
        score: rec.score,
      })
    }
    return hits
  } catch (err) {
    logger.warn("wiki-fts", "wiki_fts_search failed, fallback null", { error: toErrorMessage(err) })
    return null
  }
}

export interface WikiFtsMutationOptions {
  /** 为 true 时在 IPC 失败或返回畸形结果时向上抛出异常，供失败重试队列感知。 */
  throwOnError?: boolean
}

export async function upsertWikiFtsNative(
  projectPath: string,
  filePath: string,
  options?: WikiFtsMutationOptions,
): Promise<WikiFtsUpsertResult | null> {
  if (!isTauri()) return null
  try {
    const raw = await invoke<unknown>("wiki_fts_upsert", {
      projectPath: normalizePath(projectPath),
      filePath: normalizePath(filePath),
    })
    const rec = asRecord(raw)
    if (!rec || typeof rec.updated !== "boolean" || typeof rec.relPath !== "string") {
      if (options?.throwOnError) {
        throw new Error("wiki_fts_upsert returned invalid response")
      }
      return null
    }
    return {
      updated: rec.updated,
      skippedDraft: typeof rec.skippedDraft === "boolean" ? rec.skippedDraft : false,
      relPath: rec.relPath,
      virtualPath: typeof rec.virtualPath === "string" ? rec.virtualPath : rec.relPath,
    }
  } catch (err) {
    console.warn("[wiki-fts] wiki_fts_upsert failed:", toErrorMessage(err))
    if (options?.throwOnError) {
      throw err instanceof Error ? err : new Error(toErrorMessage(err))
    }
    return null
  }
}

export async function deleteWikiFtsNative(
  projectPath: string,
  filePath: string,
  options?: WikiFtsMutationOptions,
): Promise<WikiFtsDeleteResult | null> {
  if (!isTauri()) return null
  try {
    const raw = await invoke<unknown>("wiki_fts_delete", {
      projectPath: normalizePath(projectPath),
      filePath: normalizePath(filePath),
    })
    const rec = asRecord(raw)
    if (!rec || typeof rec.deleted !== "boolean" || typeof rec.relPath !== "string") {
      if (options?.throwOnError) {
        throw new Error("wiki_fts_delete returned invalid response")
      }
      return null
    }
    return {
      deleted: rec.deleted,
      relPath: rec.relPath,
    }
  } catch (err) {
    logger.warn("wiki-fts", "wiki_fts_delete failed, fallback null", { error: toErrorMessage(err) })
    if (options?.throwOnError) {
      throw err instanceof Error ? err : new Error(toErrorMessage(err))
    }
    return null
  }
}

export async function getWikiFtsStatsNative(
  projectPath: string,
): Promise<WikiFtsStats | null> {
  if (!isTauri()) return null
  try {
    const raw = await invoke<unknown>("wiki_fts_stats", {
      projectPath: normalizePath(projectPath),
    })
    const rec = asRecord(raw)
    if (
      !rec
      || typeof rec.ready !== "boolean"
      || typeof rec.docCount !== "number"
      || !Number.isFinite(rec.docCount)
    ) {
      return null
    }
    return {
      ready: rec.ready,
      docCount: rec.docCount,
      wikiDir: typeof rec.wikiDir === "string" ? rec.wikiDir : "wiki",
      dbPath: typeof rec.dbPath === "string" ? rec.dbPath : "",
      updatedAt: typeof rec.updatedAt === "number" ? rec.updatedAt : 0,
    }
  } catch (err) {
    logger.warn("wiki-fts", "wiki_fts_stats failed, fallback null", { error: toErrorMessage(err) })
    return null
  }
}
