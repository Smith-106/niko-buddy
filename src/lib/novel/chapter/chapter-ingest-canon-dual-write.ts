import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import type { EmbeddingConfig } from "@/types/app-config"
import type {
  BuildCanonDualWriteOpsOptions,
  ChapterSnapshot,
} from "./chapter-ingest-types"
import type { CanonDualWriteOutcome } from "./chapter-ingest-commit"
import {
  collectSnapshotKnownBy,
  findMatchingPriorEdgeIds,
  isCanonDualWriteEligible,
  parseCanonFactTriple,
} from "./chapter-ingest-utils"
import {
  queryCanonFactsByEvidenceSpan,
  type CanonEdgeFilter,
  type CanonFact,
  type EvidenceSpanQuery,
  type RawCanonEdge,
} from "../canon/canon-graph-client"
import { computeCheckpointDigestOf } from "../pipeline/checkpoint-digest"
import type {
  CanonDualWriteDeps,
  CanonDualWriteOp,
  CanonUpsertEntitiesDetailedOutcome,
  ShadowWriteCanonOptions,
} from "../canon/canon-dual-write"
import {
  attachEvidenceSpanToOp,
  buildCanonEntitiesFromSnapshot,
  canonPendingQueuePath,
  loadPendingQueue,
  resolvePriorEdgesForSupersede,
  shadowWriteCanon,
} from "../canon/canon-dual-write"
import { retractCanonTransaction } from "../canon"
import { getWikiStorePort } from "../host-port"
import { setCanonMigrationMode } from "../novel-session-status"

interface SupersedeDraft {
  digest: string
  content: Record<string, unknown>
  legacyPayload: Record<string, unknown>
  edge: {
    id: string
    source_id: string
    target_id: string
    predicate: string
    edge_kind: "world_fact"
    valid_at: number
    source_chapter: number
    revealed_at: number
    known_by: string[]
    modality: "assertive" | "belief" | "hypothesis"
    digest: string
  }
}

function attachOpsEvidenceSpans(
  ops: CanonDualWriteOp[],
  chapterNumber: number,
  chapterText?: string,
): CanonDualWriteOp[] {
  if (!chapterText || !chapterText.trim()) return ops
  return ops.map((op) => {
    const factHint =
      op.content && typeof op.content === "object" && "fact" in op.content
        ? (op.content as { fact?: unknown }).fact
        : undefined
    return attachEvidenceSpanToOp(op, chapterText, chapterNumber, typeof factHint === "string" ? factHint : undefined)
  })
}

async function buildEpisodeDualWriteOps(
  chapterNumber: number,
  chapterId: string,
  facts: readonly string[],
): Promise<CanonDualWriteOp[]> {
  if (facts.length === 0) return []
  return Promise.all(
    facts.map(async (fact) => {
      const content = { chapter: chapterNumber, fact }
      const digest = await computeCheckpointDigestOf(content)
      return {
        digest,
        content,
        legacyPayload: { kind: "snapshot_fact", chapterNumber, fact },
        canonPayload: {
          kind: "episode" as const,
          episode: {
            id: `ch${chapterNumber}-ep-${digest.slice(0, 12)}`,
            chapter_number: chapterNumber,
            entity_id: chapterId,
            summary: fact,
            digest,
          },
        },
      }
    }),
  )
}

async function buildWorldFactDrafts(
  snapshot: ChapterSnapshot,
  snapshotKnownBy: string[],
): Promise<SupersedeDraft[]> {
  const facts = snapshot.newCanonFacts ?? []
  if (facts.length === 0) return []
  return Promise.all(
    facts.map(async (fact) => {
      const { sourceId, predicate, targetId } = parseCanonFactTriple(fact, snapshot.chapterId)
      const content = {
        chapter: snapshot.chapterNumber,
        kind: "world_fact" as const,
        fact,
        sourceId,
        predicate,
        targetId,
      }
      const digest = await computeCheckpointDigestOf(content)
      const edge = {
        id: `ch${snapshot.chapterNumber}-wf-${digest.slice(0, 12)}`,
        source_id: sourceId,
        target_id: targetId,
        predicate,
        edge_kind: "world_fact" as const,
        valid_at: snapshot.chapterNumber,
        source_chapter: snapshot.chapterNumber,
        revealed_at: snapshot.chapterNumber,
        known_by: snapshotKnownBy,
        modality: "assertive" as const,
        digest,
      }
      return {
        digest,
        content,
        legacyPayload: {
          kind: "snapshot_world_fact",
          chapterNumber: snapshot.chapterNumber,
          fact,
          subject: sourceId,
          predicate,
          object: targetId,
        },
        edge,
      }
    }),
  )
}

async function buildModalityFactDrafts(snapshot: ChapterSnapshot): Promise<SupersedeDraft[]> {
  const beliefFacts = snapshot.beliefFacts ?? []
  const hypothesisFacts = snapshot.hypothesisFacts ?? []
  const tagged = [
    ...beliefFacts.map((f) => ({ ...f, modality: "belief" as const })),
    ...hypothesisFacts.map((f) => ({ ...f, modality: "hypothesis" as const })),
  ]
  if (tagged.length === 0) return []
  return Promise.all(
    tagged.map(async (mf) => {
      const content = {
        chapter: snapshot.chapterNumber,
        modality: mf.modality,
        fact: `${mf.subject}${mf.predicate}${mf.object}`,
      }
      const digest = await computeCheckpointDigestOf(content)
      const edge = {
        id: `ch${snapshot.chapterNumber}-mod-${digest.slice(0, 12)}`,
        source_id: mf.subject,
        target_id: mf.object,
        predicate: mf.predicate,
        edge_kind: "world_fact" as const,
        valid_at: snapshot.chapterNumber,
        source_chapter: snapshot.chapterNumber,
        revealed_at: snapshot.chapterNumber,
        known_by: collectSnapshotKnownBy(snapshot, [mf.subject]),
        modality: mf.modality,
        digest,
      }
      return {
        digest,
        content,
        legacyPayload: {
          kind: "snapshot_modality_fact",
          chapterNumber: snapshot.chapterNumber,
          modality: mf.modality,
          subject: mf.subject,
          predicate: mf.predicate,
          object: mf.object,
        },
        edge,
      }
    }),
  )
}

function buildSupersedeDualWriteOps(
  drafts: readonly SupersedeDraft[],
  priorEdges: readonly RawCanonEdge[],
  chapterNumber: number,
  causedBy: string,
): CanonDualWriteOp[] {
  return drafts.map((d) => ({
    digest: d.digest,
    content: d.content,
    legacyPayload: d.legacyPayload,
    canonPayload: {
      kind: "supersede" as const,
      request: {
        old_edge_ids: findMatchingPriorEdgeIds(priorEdges, chapterNumber, d.edge),
        cap_chapter: chapterNumber,
        caused_by: causedBy,
        new_edges: [d.edge],
      },
    },
  }))
}

/**
 * T16 / F-14 + v2.35: 从 snapshot.newCanonFacts / beliefFacts / hypothesisFacts 派生 episode 与 supersede 边操作。
 */
export async function buildCanonDualWriteOps(
  snapshot: ChapterSnapshot,
  options?: BuildCanonDualWriteOpsOptions,
): Promise<CanonDualWriteOp[]> {
  const facts = snapshot.newCanonFacts ?? []
  const beliefFacts = snapshot.beliefFacts ?? []
  const hypothesisFacts = snapshot.hypothesisFacts ?? []
  if (facts.length === 0 && beliefFacts.length === 0 && hypothesisFacts.length === 0) return []

  const snapshotKnownBy = collectSnapshotKnownBy(snapshot)
  const episodeOps = await buildEpisodeDualWriteOps(snapshot.chapterNumber, snapshot.chapterId, facts)
  const worldFactDrafts = await buildWorldFactDrafts(snapshot, snapshotKnownBy)
  const modalityDrafts = await buildModalityFactDrafts(snapshot)

  let priorEdges: readonly RawCanonEdge[] = []
  const candidateEdges = [
    ...worldFactDrafts.map((d) => d.edge),
    ...modalityDrafts.map((d) => d.edge),
  ]
  if (candidateEdges.length > 0) {
    if (options?.existingEdges) {
      priorEdges = options.existingEdges
    } else if (options?.projectPath) {
      priorEdges = await resolvePriorEdgesForSupersede(options.projectPath, candidateEdges)
    }
  }

  const worldFactOps = buildSupersedeDualWriteOps(worldFactDrafts, priorEdges, snapshot.chapterNumber, "snapshot-world-facts")
  const modalityOps = buildSupersedeDualWriteOps(modalityDrafts, priorEdges, snapshot.chapterNumber, "snapshot-modality-facts")
  return attachOpsEvidenceSpans([...episodeOps, ...worldFactOps, ...modalityOps], snapshot.chapterNumber, options?.chapterText)
}

export interface CanonDualWriteHookOptions {
  embeddingConfig?: EmbeddingConfig
  offlineMode?: boolean
  /** #196.10：同章重摄覆盖时在写入新正典边前先回滚该章旧现实事务边（非阻断）。 */
  retractPriorChapterTransaction?: boolean
}

function resolveHookEmbeddingState(hookOptions?: CanonDualWriteHookOptions): {
  embeddingConfig?: EmbeddingConfig
  offlineMode?: boolean
  upsertArgs: [] | [{ embeddingConfig: EmbeddingConfig; offlineMode?: boolean }]
} {
  const state = getWikiStorePort().getState()
  const storeEmb = state?.embeddingConfig
  const storeOffline = typeof state?.offlineMode === "boolean" ? state.offlineMode : undefined
  const embeddingConfig = hookOptions?.embeddingConfig ?? storeEmb
  const offlineMode = hookOptions?.offlineMode ?? storeOffline
  if (embeddingConfig?.enabled) {
    const explicitOffline =
      hookOptions?.offlineMode !== undefined
        ? hookOptions.offlineMode
        : storeOffline === true
          ? true
          : undefined
    return {
      embeddingConfig,
      offlineMode,
      upsertArgs: [
        explicitOffline !== undefined
          ? { embeddingConfig, offlineMode: explicitOffline }
          : { embeddingConfig },
      ],
    }
  }
  return { embeddingConfig, offlineMode, upsertArgs: [] }
}

function buildShadowWriteOptions(
  resolved: { embeddingConfig?: EmbeddingConfig; offlineMode?: boolean },
  entityIndexDiag?: Pick<ShadowWriteCanonOptions, "indexMode" | "indexModeReason" | "indexModeWarning">,
): ShadowWriteCanonOptions | undefined {
  if (!entityIndexDiag && resolved.embeddingConfig === undefined && resolved.offlineMode === undefined) {
    return undefined
  }
  return {
    ...(resolved.embeddingConfig !== undefined ? { embeddingConfig: resolved.embeddingConfig } : {}),
    ...(resolved.offlineMode !== undefined ? { offlineMode: resolved.offlineMode } : {}),
    ...(entityIndexDiag ?? {}),
  }
}

export async function runCanonDualWriteHook(
  deps: CanonDualWriteDeps | undefined,
  projectPath: string,
  fm: Record<string, unknown>,
  snapshot: ChapterSnapshot,
  now: number,
  chapterText?: string,
  hookOptions?: CanonDualWriteHookOptions,
): Promise<void> {
  await runCanonDualWriteHookOutcome(deps, projectPath, fm, snapshot, now, chapterText, hookOptions)
}

async function maybeUpsertCanonHookEntities(
  deps: CanonDualWriteDeps,
  projectPath: string,
  snapshot: ChapterSnapshot,
  upsertArgs: [] | [{ embeddingConfig: EmbeddingConfig; offlineMode?: boolean }],
): Promise<Pick<ShadowWriteCanonOptions, "indexMode" | "indexModeReason" | "indexModeWarning"> | undefined> {
  if (!deps.upsertEntities) return undefined
  const entities = buildCanonEntitiesFromSnapshot(snapshot)
  if (entities.length === 0) return undefined
  try {
    const entityOutcome = (await deps.upsertEntities(
      projectPath,
      entities,
      ...upsertArgs,
    )) as CanonUpsertEntitiesDetailedOutcome
    if (!entityOutcome.ok && entityOutcome.error) {
      logger.warn("Chapter Ingest", `Canon entity upsert failed (non-fatal): ${entityOutcome.error}`)
    }
    if (entityOutcome.indexMode && entityOutcome.indexMode !== "skipped") {
      return {
        indexMode: entityOutcome.indexMode,
        ...(entityOutcome.indexModeReason ? { indexModeReason: entityOutcome.indexModeReason } : {}),
        ...(entityOutcome.indexModeWarning ? { indexModeWarning: entityOutcome.indexModeWarning } : {}),
      }
    }
  } catch (entityErr) {
    logger.warn("Chapter Ingest", "Canon entity upsert threw (non-fatal)", {
      error: toErrorMessage(entityErr),
    })
  }
  return undefined
}

async function maybePromoteCanonDualWriteMode(
  deps: CanonDualWriteDeps,
  projectPath: string,
  now: number,
): Promise<void> {
  try {
    const pending = await loadPendingQueue(deps, canonPendingQueuePath(projectPath))
    if (pending.length === 0) {
      await setCanonMigrationMode(projectPath, "dual", {
        onlyIfUnset: true,
        createIfMissing: true,
        now: new Date(now).toISOString(),
      })
    }
  } catch (promoteErr) {
    logger.warn("Chapter Ingest", "Canon dual-write: canon_migration auto-promotion failed (non-fatal)", {
      error: toErrorMessage(promoteErr),
    })
  }
}

export async function runCanonDualWriteHookOutcome(
  deps: CanonDualWriteDeps | undefined,
  projectPath: string,
  fm: Record<string, unknown>,
  snapshot: ChapterSnapshot,
  now: number,
  chapterText?: string,
  hookOptions?: CanonDualWriteHookOptions,
): Promise<CanonDualWriteOutcome> {
  if (!deps) return { status: "skipped", reason: "no_deps" }
  if (!isCanonDualWriteEligible(fm)) return { status: "skipped", reason: "not_eligible" }

  try {
    if (hookOptions?.retractPriorChapterTransaction === true && snapshot.chapterNumber > 0) {
      try {
        await retractCanonTransaction(projectPath, { chapterNumber: snapshot.chapterNumber })
      } catch (retractErr) {
        logger.warn("Chapter Ingest", "Canon dual-write: retractCanonTransaction before reingest failed (non-fatal)", {
          chapterNumber: snapshot.chapterNumber,
          error: toErrorMessage(retractErr),
        })
      }
    }
    const resolvedEmbedding = resolveHookEmbeddingState(hookOptions)
    const entityIndexDiag = await maybeUpsertCanonHookEntities(
      deps,
      projectPath,
      snapshot,
      resolvedEmbedding.upsertArgs,
    )
    const ops = await buildCanonDualWriteOps(snapshot, { projectPath, ...(chapterText ? { chapterText } : {}) })
    if (ops.length === 0) return { status: "skipped", reason: "no_facts" }

    const snapshotRevision =
      typeof snapshot.revision === "number" &&
      Number.isInteger(snapshot.revision) &&
      snapshot.revision >= 1
        ? snapshot.revision
        : 1
    const shadowOptions = buildShadowWriteOptions(resolvedEmbedding, entityIndexDiag)
    const report = await shadowWriteCanon(
      deps,
      projectPath,
      ops,
      now,
      "canon-dual-write",
      snapshotRevision,
      shadowOptions,
    )
    if (report.indexModeWarning) {
      logger.warn(
        "Chapter Ingest",
        `Canon dual-write indexMode=${report.indexMode}: ${report.indexModeWarning}`,
        { indexModeReason: report.indexModeReason },
      )
    }
    if (report.queued > 0) {
      logger.warn("Chapter Ingest", `Canon dual-write: ${report.queued}/${ops.length} ops queued (non-fatal)`)
    }
    if (report.reconcile && report.reconcile.consistent === false) {
      logger.warn("Chapter Ingest", "Canon dual-write: reconcile divergences remain after replay", {
        divergences: report.reconcile.divergences,
      })
    }
    if (report.written > 0 && report.queued === 0 && report.reconcile?.consistent === true) {
      await maybePromoteCanonDualWriteMode(deps, projectPath, now)
    }
    return { status: "completed", report }
  } catch (err) {
    logger.warn("Chapter Ingest", "Canon dual-write hook failed (non-fatal)", {
      error: toErrorMessage(err),
    })
    return { status: "failed", reason: toErrorMessage(err) }
  }
}

/** MOD-16：按章节与段落偏移范围回读已落库正典事实的原文溯源视图。 */
export async function readBackChapterCanonEvidence(
  projectPath: string,
  chapterNumber: number,
  spanQuery: Omit<EvidenceSpanQuery, "chapterNumber"> = {},
  filterOverrides: Partial<CanonEdgeFilter> = {},
): Promise<CanonFact[]> {
  const pp = normalizePath(projectPath)
  return queryCanonFactsByEvidenceSpan(
    pp,
    { valid_at_chapter: chapterNumber, archived: false, ...filterOverrides },
    { chapterNumber, ...spanQuery },
  )
}

export async function maybeReadBackCanonEvidenceCount(
  pp: string,
  chapterNumber: number,
  canonOutcome: CanonDualWriteOutcome,
): Promise<number | undefined> {
  if (canonOutcome.status !== "completed" || !canonOutcome.report.results.some((r) => r.evidenceSpan !== undefined)) {
    return undefined
  }
  try {
    const facts = await readBackChapterCanonEvidence(pp, chapterNumber)
    return facts.length
  } catch (err) {
    logger.warn("Chapter Ingest", "Canon evidenceSpan read-back skipped (non-fatal)", { error: toErrorMessage(err) })
    return undefined
  }
}
