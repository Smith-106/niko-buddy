import type { EmbeddingConfig } from "@/stores/wiki-store"
import type { fetchEmbedding } from "@/lib/embedding"
import type { CanonEntityUpsertDto } from "./canon-wire-types"

export interface EnrichCanonEntitiesEmbeddingOptions {
  embeddingConfig?: EmbeddingConfig
  offlineMode?: boolean
  fetcher?: typeof fetchEmbedding
}

function hasValidEmbedding(vec: unknown): vec is number[] {
  return Array.isArray(vec) && vec.length > 0 && vec.every((v) => typeof v === "number" && Number.isFinite(v))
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
 * 为缺失向量注解的 Canon 实体按需补全语义嵌入（非阻断；离线/关闭/异常时静默降级）。
 */
export async function enrichCanonEntitiesWithEmbeddings(
  entities: readonly CanonEntityUpsertDto[],
  options?: EnrichCanonEntitiesEmbeddingOptions,
): Promise<CanonEntityUpsertDto[]> {
  if (entities.length === 0) return []
  const embeddingConfig = options?.embeddingConfig
  const offlineMode = options?.offlineMode ?? false
  if (!embeddingConfig?.enabled || offlineMode) {
    return entities.map((e) => ({ ...e }))
  }

  let computeEmbedding = options?.fetcher
  if (!computeEmbedding) {
    try {
      ({ fetchEmbedding: computeEmbedding } = await import("@/lib/embedding"))
    } catch {
      return entities.map((e) => ({ ...e }))
    }
  }

  const out: CanonEntityUpsertDto[] = []
  for (const entity of entities) {
    if (hasValidEmbedding(entity.embedding)) {
      out.push({ ...entity })
      continue
    }
    try {
      const vec = await computeEmbedding(
        formatCanonEntityEmbeddingText(entity),
        embeddingConfig,
        3,
        undefined,
        { offlineMode },
      )
      if (hasValidEmbedding(vec)) {
        out.push({
          ...entity,
          embedding: vec,
          embedding_model: embeddingConfig.model || entity.embedding_model || null,
        })
        continue
      }
    } catch {
      // 非致命：单实体向量计算失败时静默降级，不阻断 canon_upsert_entities 写入
    }
    out.push({ ...entity })
  }
  return out
}
