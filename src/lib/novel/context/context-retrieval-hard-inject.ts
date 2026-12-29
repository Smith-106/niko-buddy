import type { NovelConfig } from "@/types/app-config"
import { resolveNovelRetrieval } from "@/lib/novel-config-defaults"
import { logger } from "@/lib/utils"
import { retrieveDualTrack, type DualTrackResult } from "./search-adapter"
import { logDegradation } from "./context-engine-gaps"
import { resolveChapterPovCharacter } from "../character/character-cognition"
import type { ContextRetrievalOptions } from "./context-retrieval"
import type { TrustGrade } from "../review/trust-grader"

export async function loadHardInjectForContextBuildImpl(
  params: {
    pp: string
    task: string
    chapterNumber?: number
    novelConfig: NovelConfig
    options: ContextRetrievalOptions
    hardInjectCapChars?: number
    resolvedReferencePackPath?: string
    resolveReferencePackPath: (projectPath: string, explicit?: string) => Promise<string | undefined>
  },
  resolveTrustGrades: (
    novelConfig: NovelConfig,
    explicit?: Record<string, TrustGrade>,
  ) => Record<string, TrustGrade> | undefined,
): Promise<DualTrackResult | null> {
  const {
    pp,
    task,
    chapterNumber,
    novelConfig,
    options,
    hardInjectCapChars,
    resolvedReferencePackPath,
    resolveReferencePackPath,
  } = params
  try {
    const povCharacter =
      options.povCharacter ??
      (await resolveChapterPovCharacter(pp, chapterNumber ?? 0).catch((err: unknown) => {
        logger.warn("ContextRetrieval", "resolveChapterPovCharacter failed during hard-inject build", {
          chapterNumber,
          error: String(err),
        })
        return null
      })) ??
      undefined
    const projectGenre = options.projectGenre ?? (novelConfig.genre?.trim() || undefined)
    return await retrieveDualTrack({
      projectPath: pp,
      query: task,
      chapterNumber,
      povCharacter,
      ...(projectGenre ? { projectGenre } : {}),
      intent: "draft",
      topK: novelConfig.searchTopK > 0 ? novelConfig.searchTopK : 5,
      skipChannelBRanked: true,
      hardInjectCapChars,
      trustFilterEnabled: resolveNovelRetrieval(novelConfig).trustFilterEnabled,
      trustGrades: resolveTrustGrades(novelConfig, options.trustGrades),
      ...(options.embeddingConfig !== undefined ? { embCfg: options.embeddingConfig } : {}),
      ...(options.offlineMode !== undefined ? { offlineMode: options.offlineMode } : {}),
      ...(options.rerankConfig !== undefined ? { rerankConfig: options.rerankConfig } : {}),
      ...(options.llmConfig !== undefined ? { llmConfig: options.llmConfig } : {}),
      referencePackPath:
        resolvedReferencePackPath ??
        (await resolveReferencePackPath(pp, options.referencePackPath)),
    })
  } catch (error) {
    logDegradation("hard-inject build failed, skipping injection", error, { retrievalFailed: true })
    return null
  }
}

export async function enrichCandidatesForLocalRerank<
  T extends { title: string; snippet: string; embedding?: number[] },
>(
  dedupedCandidates: T[],
  queryEmbedding: number[] | undefined,
  embeddingConfig: ContextRetrievalOptions["embeddingConfig"],
  limit: number,
  resolveEmbedding: (text: string) => Promise<number[] | undefined>,
  resolveBatchEmbeddings?: (texts: readonly string[]) => Promise<Array<number[] | undefined>>,
): Promise<T[]> {
  if (!queryEmbedding || !embeddingConfig?.enabled || !embeddingConfig.model) {
    return dedupedCandidates
  }
  const embedBudget = Math.min(dedupedCandidates.length, Math.max(limit * 2, limit), 12)
  const head = dedupedCandidates.slice(0, embedBudget)
  const missingIndices: number[] = []
  const missingTexts: string[] = []
  for (let i = 0; i < head.length; i += 1) {
    const candidate = head[i]!
    if (candidate.embedding?.length !== queryEmbedding.length) {
      missingIndices.push(i)
      missingTexts.push(`${candidate.title}\n${candidate.snippet.slice(0, 300)}`)
    }
  }
  if (missingIndices.length === 0) return dedupedCandidates

  const resolvedVecs = resolveBatchEmbeddings
    ? await resolveBatchEmbeddings(missingTexts)
    : await Promise.all(missingTexts.map((text) => resolveEmbedding(text)))

  const embeddedHead = [...head]
  for (let k = 0; k < missingIndices.length; k += 1) {
    const idx = missingIndices[k]!
    const vec = resolvedVecs[k]
    if (vec?.length === queryEmbedding.length) {
      embeddedHead[idx] = { ...embeddedHead[idx]!, embedding: vec }
    }
  }
  return [...embeddedHead, ...dedupedCandidates.slice(embedBudget)]
}
