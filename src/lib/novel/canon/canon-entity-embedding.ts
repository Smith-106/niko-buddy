import type { EmbeddingConfig } from "@/types/app-config"
import type { fetchEmbedding } from "@/lib/embedding"
import { logger, toErrorMessage } from "@/lib/utils"
import type { CanonEntityUpsertDto } from "./canon-wire-types"

/** Issue #93：Canon 索引模式显式声明，禁止向量禁用/失败时静默伪装全量成功。 */
export type CanonIndexMode = "vector" | "fts_only" | "skipped"

export interface CanonEntityEmbeddingReport {
  entities: CanonEntityUpsertDto[]
  indexMode: CanonIndexMode
  reason?: string
  warning?: string
  embeddedCount: number
  totalCount: number
}

export interface ResolveCanonIndexModeInput {
  embeddingConfig?: EmbeddingConfig
  offlineMode?: boolean
  hasCustomFetcher?: boolean
  embeddedCount?: number
  totalCount?: number
  failedCount?: number
  loadError?: string
}

export interface EnrichCanonEntitiesEmbeddingOptions {
  embeddingConfig?: EmbeddingConfig
  offlineMode?: boolean
  fetcher?: typeof fetchEmbedding
}

function hasValidEmbedding(vec: unknown): vec is number[] {
  return Array.isArray(vec) && vec.length > 0 && vec.every((v) => typeof v === "number" && Number.isFinite(v))
}

/** 根据嵌入配置、离线态与实际向量结果，诚实判定 Canon 索引模式。 */
export function resolveCanonIndexMode(
  input: ResolveCanonIndexModeInput,
): { indexMode: CanonIndexMode; reason?: string; warning?: string } {
  const totalCount = input.totalCount ?? 0
  if (totalCount === 0) {
    return { indexMode: "skipped", reason: "no_entities" }
  }
  if (input.offlineMode) {
    return {
      indexMode: "fts_only",
      reason: "offline_mode",
      warning: "离线模式下已跳过向量嵌入，Canon 仅按 FTS 词法索引写入。",
    }
  }
  if (!input.embeddingConfig?.enabled) {
    return {
      indexMode: "fts_only",
      reason: "embedding_disabled",
      warning: "未启用向量嵌入配置，Canon 仅按 FTS 词法索引写入。",
    }
  }
  const hasEndpointOrModel = Boolean(
    input.embeddingConfig.model?.trim() || input.embeddingConfig.endpoint?.trim(),
  )
  if (!input.hasCustomFetcher && !hasEndpointOrModel) {
    return {
      indexMode: "fts_only",
      reason: "embedding_unconfigured",
      warning: "向量嵌入端点与模型均未配置，Canon 降级为 FTS-only 索引。",
    }
  }
  if (input.loadError) {
    return {
      indexMode: "fts_only",
      reason: "embedding_module_unavailable",
      warning: `向量嵌入模块加载失败（${input.loadError}），Canon 降级为 FTS-only 索引。`,
    }
  }
  const embeddedCount = input.embeddedCount ?? 0
  if (embeddedCount === 0) {
    return {
      indexMode: "fts_only",
      reason: (input.failedCount ?? 0) > 0 ? "embedding_failed" : "embedding_empty",
      warning: "Canon 实体向量计算失败或返回空向量，已诚实降级为 FTS-only 索引。",
    }
  }
  if (embeddedCount < totalCount) {
    return {
      indexMode: "vector",
      reason: "partial_vector_degraded",
      warning: `部分 Canon 实体向量计算失败（${embeddedCount}/${totalCount} 成功），其余实体仅支持 FTS 检索。`,
    }
  }
  return { indexMode: "vector" }
}

export function formatCanonEntityEmbeddingText(
  entity: Pick<CanonEntityUpsertDto, "canonical_name" | "type" | "significant_details">,
): string {
  const details = (entity.significant_details ?? []).map((s) => s.trim()).filter(Boolean)
  return details.length > 0
    ? `${entity.canonical_name} (${entity.type}): ${details.join("; ")}`
    : `${entity.canonical_name} (${entity.type})`
}

/**
 * Issue #93：为 Canon 实体补全语义嵌入并返回显式 `indexMode`（`vector` / `fts_only` / `skipped`）与降级原因。
 */
export async function enrichCanonEntitiesWithEmbeddingsDetailed(
  entities: readonly CanonEntityUpsertDto[],
  options?: EnrichCanonEntitiesEmbeddingOptions,
): Promise<CanonEntityEmbeddingReport> {
  if (entities.length === 0) {
    return { entities: [], indexMode: "skipped", reason: "no_entities", embeddedCount: 0, totalCount: 0 }
  }
  const embeddingConfig = options?.embeddingConfig
  const offlineMode = options?.offlineMode ?? false
  const precheck = resolveCanonIndexMode({
    embeddingConfig,
    offlineMode,
    hasCustomFetcher: Boolean(options?.fetcher),
    totalCount: entities.length,
    embeddedCount: entities.length,
  })
  if (precheck.indexMode !== "vector") {
    return {
      entities: entities.map((e) => ({ ...e })),
      ...precheck,
      embeddedCount: entities.filter((e) => hasValidEmbedding(e.embedding)).length,
      totalCount: entities.length,
    }
  }

  let computeEmbedding = options?.fetcher
  if (!computeEmbedding) {
    try {
      ({ fetchEmbedding: computeEmbedding } = await import("@/lib/embedding"))
    } catch (err) {
      const detail = toErrorMessage(err)
      logger.warn("canon-entity-embedding", "embedding module load failed, degrading to fts_only", { error: detail })
      const degraded = resolveCanonIndexMode({
        embeddingConfig,
        offlineMode,
        totalCount: entities.length,
        loadError: detail,
      })
      return {
        entities: entities.map((e) => ({ ...e })),
        ...degraded,
        embeddedCount: entities.filter((e) => hasValidEmbedding(e.embedding)).length,
        totalCount: entities.length,
      }
    }
  }

  const out: CanonEntityUpsertDto[] = []
  let embeddedCount = 0
  let failedCount = 0
  for (const entity of entities) {
    if (hasValidEmbedding(entity.embedding)) {
      embeddedCount += 1
      out.push({ ...entity })
      continue
    }
    try {
      const vec = await computeEmbedding(
        formatCanonEntityEmbeddingText(entity),
        embeddingConfig!,
        3,
        undefined,
        { offlineMode },
      )
      if (hasValidEmbedding(vec)) {
        embeddedCount += 1
        out.push({
          ...entity,
          embedding: vec,
          embedding_model: embeddingConfig?.model || entity.embedding_model || null,
        })
        continue
      }
    } catch (err) {
      failedCount += 1
      logger.warn("canon-entity-embedding", "single entity embedding failed, falling back to FTS-only for entity", {
        entity: entity.canonical_name,
        error: toErrorMessage(err),
      })
    }
    out.push({ ...entity })
  }

  const finalMode = resolveCanonIndexMode({
    embeddingConfig,
    offlineMode,
    hasCustomFetcher: Boolean(options?.fetcher),
    embeddedCount,
    totalCount: entities.length,
    failedCount,
  })
  return {
    entities: out,
    ...finalMode,
    embeddedCount,
    totalCount: entities.length,
  }
}

/**
 * 为缺失向量注解的 Canon 实体按需补全语义嵌入（兼容旧调用方，返回实体数组）。
 */
export async function enrichCanonEntitiesWithEmbeddings(
  entities: readonly CanonEntityUpsertDto[],
  options?: EnrichCanonEntitiesEmbeddingOptions,
): Promise<CanonEntityUpsertDto[]> {
  const report = await enrichCanonEntitiesWithEmbeddingsDetailed(entities, options)
  return report.entities
}

export interface CanonEntityEmbeddingDiagnostics {
  indexMode?: CanonIndexMode
  indexModeReason?: string
  indexModeWarning?: string
  embeddedCount?: number
  totalCount?: number
}

/**
 * Issue #148：先通过 `enrichCanonEntitiesWithEmbeddingsDetailed` 计算真实向量并记录降级诊断，
 * 再调用外部写入器入库（避免重复请求嵌入接口，并把诚实 `indexMode` 回传给双写/回填编排器）。
 */
export async function upsertCanonEntitiesWithEmbeddingDiagnostics<
  TOutcome extends { ok: boolean; upserted: number },
>(
  projectPath: string,
  entities: CanonEntityUpsertDto[],
  upsertFn: (projectPath: string, payload: CanonEntityUpsertDto[]) => Promise<TOutcome>,
  options?: EnrichCanonEntitiesEmbeddingOptions,
): Promise<TOutcome & CanonEntityEmbeddingDiagnostics> {
  if (entities.length === 0) {
    const empty = await upsertFn(projectPath, [])
    return {
      ...empty,
      indexMode: "skipped",
      indexModeReason: "no_entities",
      embeddedCount: 0,
      totalCount: 0,
    }
  }
  const embeddingReport = await enrichCanonEntitiesWithEmbeddingsDetailed(entities, options)
  if (embeddingReport.warning) {
    logger.warn("canon-dual-write", embeddingReport.warning, {
      projectPath,
      indexMode: embeddingReport.indexMode,
      reason: embeddingReport.reason,
      embeddedCount: embeddingReport.embeddedCount,
      totalCount: embeddingReport.totalCount,
    })
  }
  const outcome = await upsertFn(projectPath, embeddingReport.entities)
  return {
    ...outcome,
    indexMode: embeddingReport.indexMode,
    ...(embeddingReport.reason ? { indexModeReason: embeddingReport.reason } : {}),
    ...(embeddingReport.warning ? { indexModeWarning: embeddingReport.warning } : {}),
    embeddedCount: embeddingReport.embeddedCount,
    totalCount: embeddingReport.totalCount,
  }
}
