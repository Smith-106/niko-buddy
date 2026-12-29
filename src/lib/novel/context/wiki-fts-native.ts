import {
  invokeTyped,
  type ChunkKgRefInput,
  type WikiDeleteChunkKgRefsPreview,
  type WikiScopedKgIdsResult,
  type WikiUpsertChunkKgRefsResult,
} from "@/lib/tauri-ipc-contracts.generated"
import { normalizePath } from "@/lib/path-utils"
import { isTauri } from "@/lib/platform"
import { logger, toErrorMessage } from "@/lib/utils"

export type {
  ChunkKgRefInput,
  WikiDeleteChunkKgRefsPreview,
  WikiScopedKgIdsResult,
  WikiUpsertChunkKgRefsResult,
}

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
    const raw = await invokeTyped("wiki_fts_rebuild", {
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
    const raw = await invokeTyped("wiki_fts_search", {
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
    const raw = await invokeTyped("wiki_fts_upsert", {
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
    const raw = await invokeTyped("wiki_fts_delete", {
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
    const raw = await invokeTyped("wiki_fts_stats", {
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

/** W2-1: 批量写入/替换 SQLite `chunk_kg_refs` 切片与 Canon 实体/边双向血缘。 */
export async function upsertChunkKgRefsNative(
  projectPath: string,
  refs: ChunkKgRefInput[],
  docRelPathsToReplace?: string[],
): Promise<WikiUpsertChunkKgRefsResult | null> {
  if (!isTauri()) return null
  try {
    const raw = await invokeTyped("wiki_upsert_chunk_kg_refs", {
      projectPath: normalizePath(projectPath),
      docRelPathsToReplace: docRelPathsToReplace ?? null,
      refs,
    })
    const rec = asRecord(raw)
    if (!rec || typeof rec.upserted !== "number") return null
    return {
      upserted: rec.upserted,
      replacedDocs: typeof rec.replacedDocs === "number" ? rec.replacedDocs : 0,
      healed: Boolean(rec.healed),
      lineageLost: Boolean(rec.lineageLost),
    }
  } catch (err) {
    logger.warn("wiki-fts", "wiki_upsert_chunk_kg_refs failed, fallback null", {
      error: toErrorMessage(err),
    })
    return null
  }
}

/** W2-1: 预览（或执行）删章波及的孤儿实体/边与连带手工边 `removedWithEndpointRelations`。 */
export async function previewDeleteChunkKgRefsNative(
  projectPath: string,
  docRelPaths: string[],
  chapterNum?: number,
  applyDelete = false,
): Promise<WikiDeleteChunkKgRefsPreview | null> {
  if (!isTauri()) return null
  try {
    const raw = await invokeTyped("wiki_preview_delete_chunk_kg_refs", {
      projectPath: normalizePath(projectPath),
      docRelPaths,
      chapterNum: chapterNum ?? null,
      applyDelete,
    })
    const rec = asRecord(raw)
    if (!rec || typeof rec.lineageAvailable !== "boolean") return null
    return {
      docRelPaths: Array.isArray(rec.docRelPaths) ? rec.docRelPaths.map(String) : [],
      removedEntityIds: Array.isArray(rec.removedEntityIds) ? rec.removedEntityIds.map(String) : [],
      removedEdgeIds: Array.isArray(rec.removedEdgeIds) ? rec.removedEdgeIds.map(String) : [],
      retainedEntityIds: Array.isArray(rec.retainedEntityIds) ? rec.retainedEntityIds.map(String) : [],
      removedWithEndpointRelations: Array.isArray(rec.removedWithEndpointRelations)
        ? rec.removedWithEndpointRelations.map(String)
        : [],
      lineageAvailable: rec.lineageAvailable,
      healed: Boolean(rec.healed),
      lineageLost: Boolean(rec.lineageLost),
    }
  } catch (err) {
    logger.warn("wiki-fts", "wiki_preview_delete_chunk_kg_refs failed, fallback null", {
      error: toErrorMessage(err),
    })
    return null
  }
}

/**
 * W2-1 / #127.2 (CF-09 保护出口，供 Stage C #177 接线):
 * 防剧透局部子图查询；旧库或空表按 Fail-Closed 返回 `lineageAvailable: false` + 告警。
 * 与 Rust 端 `wiki_query_scoped_kg_ids` 契约对齐：`chunk_kg_refs` 中 `chapter_num IS NULL`
 * 的手工设定行在 `maxChapter` 防剧透查询时遵循 Rust 端手工行策略，不再被全表扫描静默丢弃。
 */
export async function queryScopedKgIdsNative(
  projectPath: string,
  options: { maxChapter?: number; docPaths?: string[] } = {},
): Promise<WikiScopedKgIdsResult | null> {
  if (!isTauri()) return null
  try {
    const raw = await invokeTyped("wiki_query_scoped_kg_ids", {
      projectPath: normalizePath(projectPath),
      maxChapter: options.maxChapter ?? null,
      docPaths: options.docPaths ?? null,
    })
    const rec = asRecord(raw)
    if (!rec || typeof rec.lineageAvailable !== "boolean") return null
    return {
      entityIds: Array.isArray(rec.entityIds) ? rec.entityIds.map(String) : [],
      edgeIds: Array.isArray(rec.edgeIds) ? rec.edgeIds.map(String) : [],
      matchedChunkCount: typeof rec.matchedChunkCount === "number" ? rec.matchedChunkCount : 0,
      lineageAvailable: rec.lineageAvailable,
      warning: typeof rec.warning === "string" ? rec.warning : null,
    }
  } catch (err) {
    logger.warn("wiki-fts", "wiki_query_scoped_kg_ids failed, fallback null", {
      error: toErrorMessage(err),
    })
    return null
  }
}
