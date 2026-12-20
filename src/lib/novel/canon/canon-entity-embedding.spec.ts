import { describe, expect, it, vi } from "vitest"
import type { EmbeddingConfig } from "@/stores/wiki-store"
import type { CanonEntityUpsertDto } from "./canon-wire-types"
import {
  enrichCanonEntitiesWithEmbeddings,
  formatCanonEntityEmbeddingText,
} from "./canon-entity-embedding"

const enabledConfig: EmbeddingConfig = {
  enabled: true,
  endpoint: "https://embed.example.test/v1/embeddings",
  apiKey: "sk-embed",
  model: "text-embedding-3-small",
}

function sampleEntities(): CanonEntityUpsertDto[] {
  return [
    {
      id: "character:林澈",
      type: "character",
      canonical_name: "林澈",
      first_seen_chapter: 1,
      significant_details: ["青云宗弟子", "剑修"],
    },
    {
      id: "location:黑塔",
      type: "location",
      canonical_name: "黑塔",
      first_seen_chapter: 2,
    },
  ]
}

describe("canon-entity-embedding", () => {
  it("formatCanonEntityEmbeddingText 按规范拼接名称、类型与显著细节", () => {
    expect(formatCanonEntityEmbeddingText(sampleEntities()[0]!)).toBe("林澈 (character): 青云宗弟子; 剑修")
    expect(formatCanonEntityEmbeddingText(sampleEntities()[1]!)).toBe("黑塔 (location)")
  })

  it("启用 embedding 且非离线时为缺失向量的实体填充 embedding 与 embedding_model", async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce([0.1, 0.2, 0.3])
      .mockResolvedValueOnce([0.4, 0.5, 0.6])

    const enriched = await enrichCanonEntitiesWithEmbeddings(sampleEntities(), {
      embeddingConfig: enabledConfig,
      offlineMode: false,
      fetcher,
    })

    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(fetcher).toHaveBeenNthCalledWith(
      1,
      "林澈 (character): 青云宗弟子; 剑修",
      enabledConfig,
      3,
      undefined,
      { offlineMode: false },
    )
    expect(fetcher).toHaveBeenNthCalledWith(
      2,
      "黑塔 (location)",
      enabledConfig,
      3,
      undefined,
      { offlineMode: false },
    )
    expect(enriched[0]?.embedding).toEqual([0.1, 0.2, 0.3])
    expect(enriched[0]?.embedding_model).toBe("text-embedding-3-small")
    expect(enriched[1]?.embedding).toEqual([0.4, 0.5, 0.6])
    expect(enriched[1]?.embedding_model).toBe("text-embedding-3-small")
  })

  it("offlineMode: true 或 embeddingConfig 关闭时跳过计算且不修改实体", async () => {
    const fetcher = vi.fn()

    const offlineOut = await enrichCanonEntitiesWithEmbeddings(sampleEntities(), {
      embeddingConfig: enabledConfig,
      offlineMode: true,
      fetcher,
    })
    expect(fetcher).not.toHaveBeenCalled()
    expect(offlineOut[0]?.embedding).toBeUndefined()

    const disabledOut = await enrichCanonEntitiesWithEmbeddings(sampleEntities(), {
      embeddingConfig: { ...enabledConfig, enabled: false },
      offlineMode: false,
      fetcher,
    })
    expect(fetcher).not.toHaveBeenCalled()
    expect(disabledOut[0]?.embedding).toBeUndefined()
  })

  it("保留已有非空 embedding，不重复请求计算", async () => {
    const fetcher = vi.fn().mockResolvedValueOnce([0.9, 0.8])
    const entities = sampleEntities()
    entities[0] = { ...entities[0]!, embedding: [0.5, 0.5], embedding_model: "preset-model" }

    const enriched = await enrichCanonEntitiesWithEmbeddings(entities, {
      embeddingConfig: enabledConfig,
      offlineMode: false,
      fetcher,
    })

    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(enriched[0]?.embedding).toEqual([0.5, 0.5])
    expect(enriched[0]?.embedding_model).toBe("preset-model")
    expect(enriched[1]?.embedding).toEqual([0.9, 0.8])
  })

  it("单个或全部向量请求异常/返回非法向量时静默降级而不抛出", async () => {
    const fetcher = vi.fn()
      .mockRejectedValueOnce(new Error("embedding timeout"))
      .mockResolvedValueOnce([Number.NaN, 0.2])

    const enriched = await enrichCanonEntitiesWithEmbeddings(sampleEntities(), {
      embeddingConfig: enabledConfig,
      offlineMode: false,
      fetcher,
    })

    expect(enriched).toHaveLength(2)
    expect(enriched[0]?.embedding).toBeUndefined()
    expect(enriched[1]?.embedding).toBeUndefined()
  })
})
