/**
 * canon-backfill.ts — Canon 历史回填（T30b / F-14 / A-05.3）。
 *
 * ## 职责（蓝图 §6 T30b）
 *   既有项目（canon 迁移前已积累章节快照的项目）第 1..N-1 章**离线摄取**回填 canon，
 *   使迁移前事实经 canon 读出口可查询。回填是 T16 实时双写钩子的**离线重放**：
 *
 *   1. **快照发现**：扫描 `.novel/snapshots/NNN.snapshot.json`（正文章；outline-
 *      前缀 / .snapshot.md / history 子目录等非正文名一律不匹配），派生可回填
 *      章节集（升序、去重）。
 *   2. **操作派生**：逐章读快照 JSON → `normalizeChapterSnapshot` 规范化 → 逐条
 *      `newCanonFacts` 派生 `CanonDualWriteOp`。digest 契约与 T16
 *      `buildCanonDualWriteOps` **逐字节同构**（`SHA-256(stable({chapter, fact}))`，
 *      episode id = `ch{n}-fact{i}`）——同一事实无论实时写入还是离线回填，
 *      落库键完全一致，canon_store 的 `(chapter_number, digest)` 幂等去重天然收敛。
 *   3. **影子双写编排复用**：逐章调 T15 `shadowWriteCanon`（旧 view 影子 + canon_store
 *      并行写 + 对账；写失败落 `.novel/canon-pending.jsonl` 持久队列，digest 幂等 +
 *      指数退避封顶）。本模块**不复制任何双写/队列/重放逻辑**——失败恢复由既有
 *      T15 `replayPendingQueue` / T17 两阶段重放原语承接。
 *   4. **可查询审计**：`auditPreMigrationFacts` 以 T14 投影读出口 `CanonFact[]`
 *      （`queryCanonEdges` 等封装的返回物）为输入，按章核对迁移前事实是否可查，
 *      作为「迁移前事实经 canon_query 可查」的验收 seam。
 *
 * ## P1-5/F-006 源感知合并硬保证 —— 设计评估（本任务只评估，不承诺实现）
 *   蓝图增强注记（2026-08-19，32 仓库报告）：记忆回填时源感知合并须保证
 *   「用户手工编辑永不覆盖」（StoryForge 资产回流模式）。本任务的评估结论见
 *   `SOURCE_AWARE_MERGE_EVALUATION` 常量 + `classifyBackfillMerge` 纯分类器：
 *   回填路径上该保证由三个**已在位机制**结构性成立（store 幂等去重 / append-only /
 *   wiki 写面隔离），无需新实现；唯一缺口（用户手改历史事实后的 supersede 路由）
 *   明确记为 designed-not-implemented，不在本任务承诺范围。
 *
 * ## Draft-first / ADR-19
 *   纯控制/机械编排（零 LLM、零网络）：只读本地快照 JSON + 经注入依赖写 canon。
 *   Draft-first 不适用；digest 全部走 T07 `computeCheckpointDigestOf` 纯 crypto。
 *
 * 遵循 Niko Buddy CLAUDE.md：T30b 新增锚点，落 `src/lib/novel/`；运行期数据在 `.novel/`
 * （ADR-16）；模式提取而非代码融合（ADR-20）。
 */

import { listDirectory, readFile } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { computeCheckpointDigestOf } from "../pipeline/checkpoint-digest"
import {
  buildCanonEntitiesFromSnapshot,
  canonPendingQueuePath,
  defaultCanonDualWriteDeps,
  loadPendingQueue,
  reconcileOutcomes,
  resolvePriorEdgesForSupersede,
  shadowWriteCanon,
  type CanonDualWriteDeps,
  type CanonDualWriteOp,
  type CanonPendingRecord,
  type CanonUpsertEntitiesDetailedOutcome,
  type CanonWriteOutcome,
  type ShadowWriteCanonOptions,
} from "./canon-dual-write"
import type { CanonIndexMode } from "./canon-entity-embedding"
import type { ChapterSnapshot } from "../chapter/chapter-ingest"
import { collectSnapshotKnownBy } from "../chapter/chapter-ingest-utils"
import { normalizeChapterSnapshot } from "../chapter/chapter-snapshot-normalize"
import type { RawCanonEdge } from "./canon-graph-client"
import { queryEpisodesByChapter } from "./canon-graph-client"
import {
  loadNovelSessionStatus,
  setCanonMigrationMode,
  type CanonMigrationMode,
  type NovelSessionStatus,
} from "../novel-session-status"
import type { EmbeddingConfig } from "@/types/app-config"
import { getWikiStorePort } from "../host-port"
import { promote, promotionAudit } from "../memory/promotion-bridge"
import { logger, toErrorMessage } from "@/lib/utils"
import {
  SNAPSHOTS_DIR_SEGMENT,
  SOURCE_AWARE_MERGE_EVALUATION,
  applySupersedeOutcomesToActiveEdges,
  auditPreMigrationFacts,
  buildEpisodeBackfillOps,
  buildModalityDrafts,
  buildWorldFactDrafts,
  chapterSnapshotPath,
  classifyBackfillMerge,
  collectSnapshotCandidateKeys,
  computeFactSemanticKey,
  createOldEdgeIdResolver,
  filterBackfillRange,
  parseChapterSnapshotFileName,
  parseDiscoveredChapters,
  snapshotsDir,
  wrapDraftsAsSupersedeOps,
  type BackfillMergeDecision,
  type BackfillMergeDecisionReport,
  type CanonBackfillOptions,
  type PreMigrationAuditExpectation,
  type PreMigrationAuditReport,
  type PreMigrationAuditResult,
  type SnapshotsDirEntry,
} from "./canon-backfill-ops"

export {
  SNAPSHOTS_DIR_SEGMENT,
  SOURCE_AWARE_MERGE_EVALUATION,
  auditPreMigrationFacts,
  classifyBackfillMerge,
  filterBackfillRange,
  parseChapterSnapshotFileName,
  parseDiscoveredChapters,
  snapshotsDir,
  type BackfillMergeDecision,
  type BackfillMergeDecisionReport,
  type CanonBackfillOptions,
  type PreMigrationAuditExpectation,
  type PreMigrationAuditReport,
  type PreMigrationAuditResult,
  type SnapshotsDirEntry,
}

// ──────────────────────────────────────────────────────────────────────────
// 回填依赖（全部副作用注入；默认实现见 `defaultCanonBackfillDeps`）
// ──────────────────────────────────────────────────────────────────────────

/**
 * 历史回填依赖。快照 IO 与双写分离注入：单测可全内存 mock（无 Tauri/fs），
 * 运行期由 `defaultCanonBackfillDeps()` 接真实 fs + T15 默认双写依赖。
 */
export interface CanonBackfillDeps {
  /** 列快照目录条目（不存在/失败应返回空数组而非抛错）。 */
  listSnapshotsDir: (dir: string) => Promise<SnapshotsDirEntry[]>
  /** 读单个快照文件原始文本（抛错由调用方容错处理）。 */
  readSnapshotText: (path: string) => Promise<string>
  /** T15 双写依赖（旧 view 影子 + canon 写 + 持久待写队列）。 */
  dualWrite: CanonDualWriteDeps
  /** 可选：查询 `canon.db` 中既有活跃边以种子化先序冲突 `old_edge_ids`（缺省走安全非致命 `resolvePriorEdgesForSupersede`）。 */
  queryExistingEdges?: (
    projectPath: string,
    candidateEdges: ReadonlyArray<{ source_id: string; predicate: string }>,
  ) => Promise<RawCanonEdge[]>
}

/**
 * 默认回填依赖：真实 fs（IPC）+ T15 默认双写依赖（真实 IPC + 原子队列写）。
 * 目录缺失/权限失败视为空项目（空回填），不阻断调用方。
 */
export function defaultCanonBackfillDeps(): CanonBackfillDeps {
  return {
    dualWrite: defaultCanonDualWriteDeps(),
    listSnapshotsDir: async (dir: string): Promise<SnapshotsDirEntry[]> => {
      try {
        return await listDirectory(dir)
      } catch (err) {
        logger.warn("canon-backfill", "listSnapshotsDir failed, treating as empty", {
          dir,
          error: toErrorMessage(err),
        })
        return []
      }
    },
    readSnapshotText: (path: string): Promise<string> => readFile(path),
  }
}

// ──────────────────────────────────────────────────────────────────────────
// 快照加载（规范化 + 容错）
// ──────────────────────────────────────────────────────────────────────────

/**
 * 读并规范化单章快照；任何失败（IO 抛错 / 非 JSON / 非对象）→ null（跳过该章，
 * 绝不让单个坏快照中断整批回填）。
 *
 * 章节号以**文件名派生值**为准（强制覆盖 raw.chapterNumber）：离线重放的权威键是
 * 快照在磁盘上的位置，raw 字段缺失或漂移都不改变 digest 键的确定性。
 */
export async function loadBackfillSnapshot(
  deps: Pick<CanonBackfillDeps, "readSnapshotText">,
  projectPath: string,
  chapter: number,
): Promise<ChapterSnapshot | null> {
  try {
    const raw = await deps.readSnapshotText(chapterSnapshotPath(projectPath, chapter))
    const parsed = normalizeChapterSnapshot(JSON.parse(raw), {
      chapterId: `chapter-${chapter}`,
      chapterNumber: chapter,
    })
    if (!parsed) return null
    return { ...parsed, chapterNumber: chapter }
  } catch (err) {
    logger.warn("canon-backfill", "loadBackfillSnapshot failed, skipping chapter", {
      chapter,
      error: toErrorMessage(err),
    })
    return null
  }
}

// ──────────────────────────────────────────────────────────────────────────
// 操作派生（T16 buildCanonDualWriteOps digest 契约镜像）
// ──────────────────────────────────────────────────────────────────────────

/**
 * 从历史快照派生双写操作集 —— 与 T16 `buildCanonDualWriteOps` 逐字段同构：
 *
 * - assertive 事实：`content = { chapter: snapshot.chapterNumber, fact }`，
 *   `digest = SHA-256(stableStringify(content))`，
 *   `episode.id = ch{n}-ep-{digest.slice(0, 12)}`（content-digest ID，消除槽位漂移）。
 * - 模态事实（`beliefFacts` / `hypothesisFacts`）：派生 `supersede` new_edges 边 ops，
 *   `edge.id = ch{n}-mod-{digest.slice(0, 12)}`、`modality = belief | hypothesis`。
 *
 * 同构的意义：实时双写与离线回填对同一事实产出**相同幂等键与内容 ID**，
 * canon_store 去重后两路来源收敛为单行——重放回填绝不产生重复事实。
 */
export interface BuildBackfillOpsOptions {
  /** 可选：用于按目标实体/谓词查询先序活跃 world_fact 边以填充 `old_edge_ids`（IPC 不可用时非致命回退 `[]`）。 */
  projectPath?: string
  /** 可选：直接注入现存活跃边快照（优先于 `projectPath` IPC 查询，用于离线计算、单测与多章顺序累计）。 */
  existingEdges?: readonly RawCanonEdge[]
  /**
   * 可选：本轮被修订替换的同章旧事实集合（可为旧事实原文、旧 edge id 或旧 edge digest）。
   * 命中时允许封顶对应同章旧 `world_fact` / 模态边（绝不自封同快照新边）。
   */
  supersededFacts?: ReadonlySet<string>
  /**
   * 可选：修订章重跑回填时为 `true`，允许同章既有活跃冲突边（`valid_at === chapterNumber`
   * 且不在当前快照新边集合内）并入 `old_edge_ids`。默认 `false`。
   */
  includeSameChapterConflict?: boolean
}

export async function buildBackfillOps(
  snapshot: ChapterSnapshot,
  options?: BuildBackfillOpsOptions,
): Promise<CanonDualWriteOp[]> {
  const facts = snapshot.newCanonFacts ?? []
  const beliefFacts = snapshot.beliefFacts ?? []
  const hypothesisFacts = snapshot.hypothesisFacts ?? []
  if (facts.length === 0 && beliefFacts.length === 0 && hypothesisFacts.length === 0) return []

  const snapshotKnownBy = collectSnapshotKnownBy(snapshot)
  const [episodeOps, worldFactDrafts, modalityDrafts] = await Promise.all([
    buildEpisodeBackfillOps(snapshot, facts),
    buildWorldFactDrafts(snapshot, facts, snapshotKnownBy),
    buildModalityDrafts(snapshot, beliefFacts, hypothesisFacts),
  ])

  const candidateEdges = [
    ...worldFactDrafts.map((d) => d.edge),
    ...modalityDrafts.map((d) => d.edge),
  ]
  let priorEdges: readonly RawCanonEdge[] = []
  if (candidateEdges.length > 0 && options) {
    if (options.existingEdges) {
      priorEdges = options.existingEdges
    } else if (options.projectPath) {
      priorEdges = await resolvePriorEdgesForSupersede(options.projectPath, candidateEdges)
    }
  }

  const resolveOldEdgeIds = createOldEdgeIdResolver({
    snapshot,
    priorEdges,
    currentSnapshotEdgeIds: new Set<string>(candidateEdges.map((e) => e.id)),
    includeSameChapter: options?.includeSameChapterConflict === true,
    supersededFacts: options?.supersededFacts,
  })

  const worldFactOps = wrapDraftsAsSupersedeOps(
    worldFactDrafts,
    snapshot.chapterNumber,
    "snapshot-world-facts",
    resolveOldEdgeIds,
  )
  const modalityOps = wrapDraftsAsSupersedeOps(
    modalityDrafts,
    snapshot.chapterNumber,
    "snapshot-modality-facts",
    resolveOldEdgeIds,
  )

  return [...episodeOps, ...worldFactOps, ...modalityOps]
}

// ──────────────────────────────────────────────────────────────────────────
// DEBT-20260621-30b：supersede 分歧检测（回填时检测已存 episode 的 digest 变更）
// ──────────────────────────────────────────────────────────────────────────

/** 单条分歧检测结果。 */
export interface SupersedeDivergence {
  /** 事实槽位索引（ch{n}-fact{i} 中的 i）。 */
  slot: number
  /** 已存 episode 的旧 digest。 */
  oldDigest: string
  /** 新回填的 digest。 */
  newDigest: string
}

interface ExistingEpisodeRecord {
  id: string
  digest: string
  summary: string
}

interface NewEpisodeCandidate {
  slot: number
  digest: string
  semanticKey: string | null
}

function extractEpisodeFactText(op: CanonDualWriteOp): string {
  if (op.canonPayload.kind === "episode" && typeof op.canonPayload.episode.summary === "string") {
    return op.canonPayload.episode.summary
  }
  if (op.content && typeof op.content === "object" && "fact" in op.content) {
    const rawFact = (op.content as { fact?: unknown }).fact
    return typeof rawFact === "string" ? rawFact : ""
  }
  return ""
}

function collectNewEpisodeCandidates(
  episodeOps: readonly CanonDualWriteOp[],
  chapterKey: string,
): {
  candidates: NewEpisodeCandidate[]
  bySlot: Map<number, NewEpisodeCandidate>
  digestSet: Set<string>
} {
  const candidates: NewEpisodeCandidate[] = []
  const bySlot = new Map<number, NewEpisodeCandidate>()
  const digestSet = new Set<string>()
  for (let i = 0; i < episodeOps.length; i++) {
    const op = episodeOps[i]!
    if (!op.digest) continue
    const candidate: NewEpisodeCandidate = {
      slot: i,
      digest: op.digest,
      semanticKey: computeFactSemanticKey(extractEpisodeFactText(op), chapterKey),
    }
    candidates.push(candidate)
    bySlot.set(i, candidate)
    digestSet.add(op.digest)
  }
  return { candidates, bySlot, digestSet }
}

function createSemanticDigestClaimer(
  candidates: readonly NewEpisodeCandidate[],
  bySlot: ReadonlyMap<number, NewEpisodeCandidate>,
  existingAllDigests: ReadonlySet<string>,
  chapterKey: string,
): (oldSummary: string, preferredSlot?: number) => string {
  const addedCandidates = candidates.filter((c) => !existingAllDigests.has(c.digest))
  const consumedAddedIndices = new Set<number>()
  const addedBySemanticKey = new Map<string, number[]>()
  for (let idx = 0; idx < addedCandidates.length; idx++) {
    const key = addedCandidates[idx]!.semanticKey
    if (!key) continue
    const bucket = addedBySemanticKey.get(key)
    if (bucket) bucket.push(idx)
    else addedBySemanticKey.set(key, [idx])
  }

  return (oldSummary: string, preferredSlot?: number): string => {
    const oldKey = computeFactSemanticKey(oldSummary, chapterKey)
    const bucket = oldKey ? addedBySemanticKey.get(oldKey) : undefined
    const semanticIdx = bucket?.find((idx) => !consumedAddedIndices.has(idx))
    if (semanticIdx !== undefined) {
      consumedAddedIndices.add(semanticIdx)
      return addedCandidates[semanticIdx]!.digest
    }
    if (preferredSlot !== undefined) {
      const slotCandidate = bySlot.get(preferredSlot)
      if (slotCandidate) {
        const addedIdx = addedCandidates.findIndex(
          (c, idx) => !consumedAddedIndices.has(idx) && c.digest === slotCandidate.digest,
        )
        if (addedIdx >= 0) consumedAddedIndices.add(addedIdx)
        return slotCandidate.digest
      }
    }
    const nextIdx = addedCandidates.findIndex((_c, idx) => !consumedAddedIndices.has(idx))
    if (nextIdx >= 0) {
      consumedAddedIndices.add(nextIdx)
      return addedCandidates[nextIdx]!.digest
    }
    return candidates[0]!.digest
  }
}

function partitionExistingEpisodes(existing: readonly ExistingEpisodeRecord[]): {
  legacyEntries: Array<{ slot: number; digest: string; summary: string }>
  digestEntries: ExistingEpisodeRecord[]
  allDigests: Set<string>
} {
  const legacyEntries: Array<{ slot: number; digest: string; summary: string }> = []
  const digestEntries: ExistingEpisodeRecord[] = []
  const allDigests = new Set<string>()
  for (const ep of existing) {
    if (ep.digest) allDigests.add(ep.digest)
    const legacyMatch = /^ch\d+-fact(\d+)$/.exec(ep.id)
    if (legacyMatch) {
      legacyEntries.push({ slot: Number(legacyMatch[1]), digest: ep.digest, summary: ep.summary })
    } else if (/^ch\d+-ep-[0-9a-f]{12}$/i.test(ep.id)) {
      digestEntries.push(ep)
    }
  }
  return { legacyEntries, digestEntries, allDigests }
}

/**
 * 检测回填 ops 与已存 episodes 的 digest 分歧。
 *
 * 逻辑：
 * 1. 查询该章已存 episodes（经 canon_query_episodes IPC）
 * 2. 无论旧格式（`ch{n}-fact{i}`）还是新格式（`ch{n}-ep-{hash12}`），凡旧 `digest` 仍存在于
 *    本次新 ops 的 `newEpisodeDigestSet` 中的记录一律视为移位保留，彻底消除插删重排导致的假阳性
 * 3. 对真正失效的旧 episode，优先通过 `computeFactSemanticKey` 按归一化 `(subject, predicate)`
 *    语义键与未配对的新增 episode digest 精准对齐；仅在旧 summary 缺失或无同语义键命中时，
 *    回退旧槽位 / 新增顺序 / 首个新 digest
 * 4. 返回分歧列表（旧行与新行语义并存但需封顶旧边）
 *
 * @param projectPath 项目路径（canon DB projectId）
 * @param chapter    章节号
 * @param ops        新回填 episode ops（buildBackfillOps 产物）
 * @returns 分歧列表；空数组 = 无分歧（全量幂等或首次回填）
 */
export async function detectSupersedeDivergences(
  projectPath: string,
  chapter: number,
  ops: CanonDualWriteOp[],
): Promise<SupersedeDivergence[]> {
  const episodeOps = ops.filter((op) => op.canonPayload.kind === "episode")
  if (episodeOps.length === 0) return []

  let existing: ExistingEpisodeRecord[]
  try {
    const res = await queryEpisodesByChapter(projectPath, chapter)
    existing = res.episodes.map((ep) => ({
      id: ep.id,
      digest: ep.digest,
      summary: typeof ep.summary === "string" ? ep.summary : "",
    }))
  } catch (err) {
    logger.warn("canon-backfill", "queryEpisodesByChapter failed, skipping divergence check", {
      chapter,
      error: toErrorMessage(err),
    })
    return []
  }
  if (existing.length === 0) return []

  const chapterKey = `ch${chapter}`
  const { legacyEntries, digestEntries, allDigests } = partitionExistingEpisodes(existing)
  const { candidates, bySlot, digestSet } = collectNewEpisodeCandidates(episodeOps, chapterKey)
  if (candidates.length === 0) return []

  const claimPairedNewDigest = createSemanticDigestClaimer(candidates, bySlot, allDigests, chapterKey)
  const divergences: SupersedeDivergence[] = []
  const recordedOldDigests = new Set<string>()
  const shouldInspect = (digest: string) =>
    Boolean(digest) && !digestSet.has(digest) && !recordedOldDigests.has(digest)

  // 1) 历史兼容：旧格式 ch{n}-fact{i}（先按 digest 集合差豁免移位保留事实，再优先按语义键/槽位配对）
  for (const ep of legacyEntries) {
    if (!shouldInspect(ep.digest)) continue
    const pairedNewDigest = claimPairedNewDigest(ep.summary, ep.slot)
    if (pairedNewDigest !== ep.digest) {
      divergences.push({ slot: ep.slot, oldDigest: ep.digest, newDigest: pairedNewDigest })
      recordedOldDigests.add(ep.digest)
    }
  }

  // 2) 新格式 content-digest ID（ch{n}-ep-{hash12}）：按 digest 集合差检测失效旧事实，并按语义键精准配对
  for (let idx = 0; idx < digestEntries.length; idx++) {
    const ep = digestEntries[idx]!
    if (!shouldInspect(ep.digest)) continue
    divergences.push({ slot: idx, oldDigest: ep.digest, newDigest: claimPairedNewDigest(ep.summary) })
    recordedOldDigests.add(ep.digest)
  }

  return divergences
}

/**
 * 从分歧列表派生 supersede ops（DEBT-20260621-30b）。
 *
 * 每条 supersede op：
 * - digest = SHA-256({chapter, slot, oldDigest, newDigest})（队列幂等键）
 * - canonPayload.kind = "supersede_by_digest"
 * - canonPayload.request = { oldDigest, capChapter: chapter, newDigest }
 *
 * supersede_by_digest 由 canonStoreWriter 处理：按 oldDigest 查边 →
 * canon_supersede_edges 封顶旧边。new_edges 为空——新 episode 已由 episode
 * ops 先写入（先写新再封旧，避免事实暂时消失）。
 */
export async function buildSupersedeOps(
  chapter: number,
  divergences: SupersedeDivergence[],
): Promise<CanonDualWriteOp[]> {
  return Promise.all(
    divergences.map(async (d) => {
      const content = { chapter, slot: d.slot, oldDigest: d.oldDigest, newDigest: d.newDigest }
      const digest = await computeCheckpointDigestOf(content)
      return {
        digest,
        content,
        legacyPayload: { kind: "supersede_snapshot", chapter, slot: d.slot },
        canonPayload: {
          kind: "supersede_by_digest" as const,
          request: { oldDigest: d.oldDigest, capChapter: chapter, newDigest: d.newDigest },
        },
      }
    }),
  )
}

// ──────────────────────────────────────────────────────────────────────────
// 编排入口
// ──────────────────────────────────────────────────────────────────────────

/** 单章回填状态。 */
export type CanonBackfillChapterStatus =
  | "backfilled"
  | "no-facts"
  | "snapshot-unreadable"

export interface CanonBackfillChapterReport {
  chapter: number
  status: CanonBackfillChapterStatus
  factCount: number
  written: number
  queued: number
}

/** 整批回填报告。 */
export interface CanonBackfillReport {
  projectPath: string
  /** 快照目录发现的全部章节（未过滤）。 */
  discoveredChapters: number[]
  /** 实际尝试回填的章节（范围过滤后，升序）。 */
  selectedChapters: number[]
  factsTotal: number
  factsWritten: number
  factsQueued: number
  consistent: boolean
  divergences: { digest: string; reasons: string[] }[]
  perChapter: CanonBackfillChapterReport[]
  /** Issue #148：回填路径诚实索引模式摘要（存在已回填章节时填充）。 */
  indexMode?: CanonIndexMode
  indexModeReason?: string
  indexModeWarning?: string
}

type BackfillRuntimeOptions = CanonBackfillOptions & { offlineMode?: boolean }

function resolveBackfillEmbeddingState(options: BackfillRuntimeOptions): {
  embeddingConfig?: EmbeddingConfig
  offlineMode?: boolean
  upsertArgs: [] | [{ embeddingConfig: EmbeddingConfig; offlineMode?: boolean }]
} {
  const state = getWikiStorePort().getState()
  const storeEmb = state?.embeddingConfig
  const storeOffline = typeof state?.offlineMode === "boolean" ? state.offlineMode : undefined
  const embeddingConfig = options.embeddingConfig ?? storeEmb
  const offlineMode = options.offlineMode ?? storeOffline
  if (embeddingConfig?.enabled) {
    const explicitOffline =
      options.offlineMode !== undefined
        ? options.offlineMode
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

function buildBackfillRuntimeOptions(
  options?: BackfillRuntimeOptions & { now?: number; force?: boolean },
): BackfillRuntimeOptions {
  return {
    ...(options?.firstChapter !== undefined ? { firstChapter: options.firstChapter } : {}),
    ...(options?.exclusiveUpperBound !== undefined ? { exclusiveUpperBound: options.exclusiveUpperBound } : {}),
    ...(options?.embeddingConfig ? { embeddingConfig: options.embeddingConfig } : {}),
    ...(options?.offlineMode !== undefined ? { offlineMode: options.offlineMode } : {}),
  }
}

async function upsertSnapshotEntitiesBestEffort(
  deps: CanonBackfillDeps,
  projectPath: string,
  snapshot: ChapterSnapshot,
  upsertArgs: [] | [{ embeddingConfig: EmbeddingConfig; offlineMode?: boolean }],
): Promise<Pick<ShadowWriteCanonOptions, "indexMode" | "indexModeReason" | "indexModeWarning"> | undefined> {
  if (!deps.dualWrite.upsertEntities) return undefined
  const entities = buildCanonEntitiesFromSnapshot(snapshot)
  if (entities.length === 0) return undefined
  try {
    const outcome = (await deps.dualWrite.upsertEntities(
      projectPath,
      entities,
      ...upsertArgs,
    )) as CanonUpsertEntitiesDetailedOutcome | undefined
    if (outcome?.indexMode && outcome.indexMode !== "skipped") {
      return {
        indexMode: outcome.indexMode,
        ...(outcome.indexModeReason ? { indexModeReason: outcome.indexModeReason } : {}),
        ...(outcome.indexModeWarning ? { indexModeWarning: outcome.indexModeWarning } : {}),
      }
    }
  } catch (err) {
    // 非致命：实体 FTS 同步失败不中断历史回填
    logger.warn("canon-backfill", "upsertEntities failed (non-fatal)", {
      chapter: snapshot.chapterNumber,
      error: toErrorMessage(err),
    })
  }
  return undefined
}

async function seedActiveEdgesFromStore(
  deps: CanonBackfillDeps,
  projectPath: string,
  chapter: number,
  candidateKeys: ReadonlyArray<{ source_id: string; predicate: string }>,
  accumulatedActiveEdges: Map<string, RawCanonEdge>,
  invalidatedEdgeIds: ReadonlySet<string>,
): Promise<void> {
  // 种子化该章目标实体/谓词在 canon.db 中的既有活跃边（过滤本轮已封顶旧边；离线/mock 非致命降级）
  try {
    const existingFromStore = deps.queryExistingEdges
      ? await deps.queryExistingEdges(projectPath, candidateKeys)
      : await resolvePriorEdgesForSupersede(projectPath, candidateKeys)
    if (!Array.isArray(existingFromStore)) return
    for (const edge of existingFromStore) {
      if (!edge?.id || edge.archived === true || edge.invalid_at != null) continue
      if (invalidatedEdgeIds.has(edge.id)) continue
      if (!accumulatedActiveEdges.has(edge.id)) {
        accumulatedActiveEdges.set(edge.id, edge)
      }
    }
  } catch (err) {
    // 非致命：沿用当前内存累计活跃边集
    logger.warn("canon-backfill", "queryExistingEdges failed, continuing with in-memory active edges", {
      chapter,
      error: toErrorMessage(err),
    })
  }
}

async function promoteBackfilledChapterEpisodes(
  projectPath: string,
  chapter: number,
  snapshot: ChapterSnapshot,
  ops: readonly CanonDualWriteOp[],
  indexInfo?: { indexMode?: CanonIndexMode; indexModeReason?: string },
): Promise<void> {
  // E-05 (C-4/C-6): canon-backfill 通道晋升接线。
  // 逐章 backfilled 成功后批量晋升（凭证层落盘 + 事件日志）；
  // revision 取 ChapterSnapshot.revision（C-2 权威字段，单调修订链）。
  // 失败/歧义 → promote 内部入 promotion-retry 队列 + warn（非致命，幂等重放收敛）。
  const revision =
    typeof snapshot.revision === "number" &&
    Number.isInteger(snapshot.revision) &&
    snapshot.revision >= 1
      ? snapshot.revision
      : 1
  for (const op of ops) {
    if (op.canonPayload.kind !== "episode") continue
    const ep = op.canonPayload.episode
    const chapterId =
      typeof ep.entity_id === "string" ? ep.entity_id : `ch${ep.chapter_number}`
    // DEBUG#8 / defensive D1：corrupt persisted chapter_number must not silently
    // substitute the fallback chapter into a canon credential write. Validate first.
    const parsedChapter = Number(ep.chapter_number)
    const chapterNumber =
      Number.isFinite(parsedChapter) && Number.isInteger(parsedChapter) && parsedChapter >= 1
        ? parsedChapter
        : chapter
    if (chapterNumber !== parsedChapter) {
      /* v8 ignore next -- 台账 canon-backfill.ts L571-574：chapter_number 由 parseChapterSnapshotFileName 正则保证 1..999 且 loadBackfillSnapshot 末尾强制覆盖，恒相等 */
      logger.warn(
        "promotion-bridge",
        `canon-backfill invalid chapter_number ${JSON.stringify(ep.chapter_number)} -> fallback chapter ${chapter}`,
      )
    }
    const episodeEntity =
      typeof ep.id === "string" && ep.id.trim().length > 0
        ? ep.id.trim()
        : (op.digest ? `ch${chapterNumber}-ep-${op.digest.slice(0, 12)}` : chapterId)
    try {
      await promote({
        channel: "canon-backfill",
        projectPath,
        chapterId,
        chapterNumber,
        revision,
        entity: episodeEntity,
        gateContext: { rangeValid: true, snapshotReadable: true },
        contentDigestPrefix: op.digest ? op.digest.slice(0, 16) : undefined,
        ...(indexInfo?.indexMode ? { indexMode: indexInfo.indexMode } : {}),
        ...(indexInfo?.indexModeReason ? { indexModeReason: indexInfo.indexModeReason } : {}),
      })
    } catch (err) {
      logger.warn(
        "promotion-bridge",
        `canon-backfill promote failed (non-fatal, chapter ${chapter}): ${toErrorMessage(err)}`,
      )
    }
  }
}

async function runPostBackfillPromotionAudit(projectPath: string): Promise<void> {
  // E-05 (C-4): 回填后 promotionAudit 对账（凭证与库状态一致性，BND-CON-03）。
  // 只读审计 + 日志，不阻断回填主流程；不一致由重放/backfill 兜底收敛。
  try {
    const audit = await promotionAudit(projectPath)
    if (!audit.consistent) {
      logger.warn(
        "promotion-bridge",
        `canon-backfill promotionAudit inconsistent: recordWithoutEntry=${audit.recordWithoutEntry.length} entryWithoutRecord=${audit.entryWithoutRecord.length}`,
      )
    }
  } catch (err) {
    logger.warn(
      "promotion-bridge",
      `canon-backfill promotionAudit failed (non-fatal): ${toErrorMessage(err)}`,
    )
  }
}

export async function backfillCanonHistory(
  deps: CanonBackfillDeps,
  projectPath: string,
  options: BackfillRuntimeOptions = {},
  now: number = Date.now(),
): Promise<CanonBackfillReport> {
  const pp = normalizePath(projectPath)
  const entries = await deps.listSnapshotsDir(snapshotsDir(pp))
  const discoveredChapters = parseDiscoveredChapters(entries)
  const selectedChapters = filterBackfillRange(discoveredChapters, options)
  const resolvedEmbedding = resolveBackfillEmbeddingState(options)

  const perChapter: CanonBackfillChapterReport[] = []
  const allResults: CanonWriteOutcome[] = []
  const accumulatedActiveEdges = new Map<string, RawCanonEdge>()
  const invalidatedEdgeIds = new Set<string>()
  let lastIndexMode: CanonIndexMode | undefined
  let lastIndexModeReason: string | undefined
  let lastIndexModeWarning: string | undefined

  for (const chapter of selectedChapters) {
    const snapshot = await loadBackfillSnapshot(deps, pp, chapter)
    if (!snapshot) {
      perChapter.push({ chapter, status: "snapshot-unreadable", factCount: 0, written: 0, queued: 0 })
      continue
    }
    const entityIndexDiag = await upsertSnapshotEntitiesBestEffort(
      deps,
      pp,
      snapshot,
      resolvedEmbedding.upsertArgs,
    )
    const candidateKeys = collectSnapshotCandidateKeys(snapshot)
    if (candidateKeys.length === 0) {
      perChapter.push({ chapter, status: "no-facts", factCount: 0, written: 0, queued: 0 })
      continue
    }
    await seedActiveEdgesFromStore(deps, pp, chapter, candidateKeys, accumulatedActiveEdges, invalidatedEdgeIds)
    const ops = await buildBackfillOps(snapshot, {
      projectPath: pp,
      existingEdges: [...accumulatedActiveEdges.values()],
      includeSameChapterConflict: true,
    })
    if (ops.length === 0) {
      perChapter.push({ chapter, status: "no-facts", factCount: 0, written: 0, queued: 0 })
      continue
    }
    // DEBT-20260621-30b：supersede 分歧检测（buildBackfillOps 后、shadowWriteCanon 前）
    const divergences = await detectSupersedeDivergences(pp, chapter, ops)
    const supersedeOps = divergences.length > 0 ? await buildSupersedeOps(chapter, divergences) : []
    // op 顺序 = [...episodeOps, ...worldFactOps, ...modalityOps, ...supersedeOps]（先写新再封旧，避免事实暂时消失）
    const allOps = [...ops, ...supersedeOps]
    const snapshotRevision =
      typeof snapshot.revision === "number" &&
      Number.isInteger(snapshot.revision) &&
      snapshot.revision >= 1
        ? snapshot.revision
        : 1
    const shadowOptions: ShadowWriteCanonOptions | undefined =
      entityIndexDiag ||
      resolvedEmbedding.embeddingConfig !== undefined ||
      resolvedEmbedding.offlineMode !== undefined
        ? {
            ...(resolvedEmbedding.embeddingConfig !== undefined
              ? { embeddingConfig: resolvedEmbedding.embeddingConfig }
              : {}),
            ...(resolvedEmbedding.offlineMode !== undefined
              ? { offlineMode: resolvedEmbedding.offlineMode }
              : {}),
            ...(entityIndexDiag ?? {}),
          }
        : undefined
    const report = await shadowWriteCanon(
      deps.dualWrite,
      pp,
      allOps,
      now,
      undefined,
      snapshotRevision,
      shadowOptions,
    )
    lastIndexMode = report.indexMode
    lastIndexModeReason = report.indexModeReason
    lastIndexModeWarning = report.indexModeWarning
    if (report.indexModeWarning) {
      logger.warn(
        "canon-backfill",
        `Canon backfill chapter ${chapter} indexMode=${report.indexMode}: ${report.indexModeWarning}`,
        { indexModeReason: report.indexModeReason },
      )
    }
    applySupersedeOutcomesToActiveEdges(allOps, report.results, chapter, accumulatedActiveEdges, invalidatedEdgeIds)
    if (report.reconcile.consistent) {
      await promoteBackfilledChapterEpisodes(pp, chapter, snapshot, ops, {
        indexMode: report.indexMode,
        indexModeReason: report.indexModeReason,
      })
    }
    allResults.push(...report.results)
    perChapter.push({
      chapter,
      status: "backfilled",
      factCount: ops.length,
      written: report.written,
      queued: report.queued,
    })
  }

  const reconcile = reconcileOutcomes(allResults)
  await runPostBackfillPromotionAudit(pp)
  return {
    projectPath: pp,
    discoveredChapters,
    selectedChapters,
    factsTotal: allResults.length,
    factsWritten: allResults.filter((r) => r.consistent).length,
    factsQueued: allResults.filter((r) => !r.consistent).length,
    consistent: reconcile.consistent,
    divergences: reconcile.divergences,
    perChapter,
    ...(lastIndexMode ? { indexMode: lastIndexMode } : {}),
    ...(lastIndexModeReason ? { indexModeReason: lastIndexModeReason } : {}),
    ...(lastIndexModeWarning ? { indexModeWarning: lastIndexModeWarning } : {}),
  }
}

/**
 * 当前项目入口：回填该项目快照目录里已发现的全部章节。
 * 不传 exclusiveUpperBound，因此不会停在「第 N-1 章」。
 * 不写章节正文，也不制造审查门、运行事件或 scenes.json。
 */
export async function runCanonHistoryBackfill(
  projectPath: string,
  deps: CanonBackfillDeps = defaultCanonBackfillDeps(),
  now: number = Date.now(),
  options: CanonBackfillOptions = {},
): Promise<CanonBackfillReport> {
  const trimmed = projectPath.trim()
  if (!trimmed) {
    throw new Error("canon backfill requires an open project path")
  }
  return backfillCanonHistory(deps, trimmed, options, now)
}

/** 受控 `canon_migration='dual'` 激活编排依赖（全部可注入，默认走真实 fs/canon/status 实现）。 */
export interface ActivateCanonDualMigrationDeps {
  backfill: CanonBackfillDeps
  loadStatus: (projectPath: string) => Promise<NovelSessionStatus | null>
  setMigrationMode: (
    projectPath: string,
    mode: CanonMigrationMode,
    options?: { onlyIfUnset?: boolean; createIfMissing?: boolean; now?: string },
  ) => Promise<NovelSessionStatus | null>
  loadPending: (dualWrite: CanonDualWriteDeps, queuePath: string) => Promise<CanonPendingRecord[]>
}

export type CanonDualMigrationActivationReason =
  | "activated"
  | "already_dual"
  | "explicit_legacy_preserved"
  | "backfill_inconsistent"
  | "pending_queue_non_empty"
  | "status_persist_skipped"

/** 受控 `canon_migration='dual'` 激活结果报告。 */
export interface CanonDualMigrationActivationReport {
  projectPath: string
  /** 是否已完成或确认处于 `'dual'` 模式。 */
  activated: boolean
  /** 激活门控结论原因码。 */
  reason: CanonDualMigrationActivationReason
  previousMode: CanonMigrationMode | undefined
  currentMode: CanonMigrationMode | undefined
  /** 回填报告（若因显式 `'legacy'` 拒绝而跳过回填，则为 `null`）。 */
  backfillReport: CanonBackfillReport | null
  /** 回填后检查的 `.novel/canon-pending.jsonl` 残留待写条目数。 */
  pendingQueueLength: number
}

/**
 * 受控激活 `canon_migration='dual'` 读路径（TASK-006）：
 *
 * 1. 读取当前 `.novel/status.json` 的 `canon_migration`；若显式为 `'legacy'` 且未传 `force: true`，
 *    直接拒绝覆盖并返回 `explicit_legacy_preserved`；
 * 2. 执行 `backfillCanonHistory` 离线回填历史章节快照（同时物化 `episode` 与 `world_fact` 边）；
 * 3. 核验零差异（`consistent && factsQueued === 0 && divergences.length === 0`）且待写队列为空；
 * 4. 仅在全部门控通过后，经 `setCanonMigrationMode(pp, 'dual', { onlyIfUnset: !force, createIfMissing: true })`
 *    原子写入 `.novel/status.json`（若已为 `'dual'` 则幂等不重复写盘）。
 */
export async function activateCanonDualMigration(
  projectPath: string,
  deps?: Partial<ActivateCanonDualMigrationDeps>,
  options?: BackfillRuntimeOptions & { now?: number; force?: boolean },
): Promise<CanonDualMigrationActivationReport> {
  const trimmed = projectPath.trim()
  if (!trimmed) {
    throw new Error("activateCanonDualMigration requires an open project path")
  }
  const pp = normalizePath(trimmed)
  const now = options?.now ?? Date.now()
  const force = options?.force === true

  const backfillDeps = deps?.backfill ?? defaultCanonBackfillDeps()
  const loadStatusFn = deps?.loadStatus ?? loadNovelSessionStatus
  const setModeFn = deps?.setMigrationMode ?? setCanonMigrationMode
  const loadPendingFn = deps?.loadPending ?? loadPendingQueue

  const existingStatus = await loadStatusFn(pp)
  const previousMode = existingStatus?.canon_migration

  if (previousMode === "legacy" && !force) {
    return {
      projectPath: pp,
      activated: false,
      reason: "explicit_legacy_preserved",
      previousMode,
      currentMode: previousMode,
      backfillReport: null,
      pendingQueueLength: 0,
    }
  }

  const backfillOptions = buildBackfillRuntimeOptions(options)
  const backfillReport = await backfillCanonHistory(backfillDeps, pp, backfillOptions, now)

  const zeroDiff =
    backfillReport.consistent &&
    backfillReport.factsQueued === 0 &&
    backfillReport.divergences.length === 0

  if (!zeroDiff) {
    const pendingQueueLength = await loadPendingFn(backfillDeps.dualWrite, canonPendingQueuePath(pp))
      .then(
        (records) => records.length,
        (err) => {
          logger.warn("canon-backfill", "loadPendingQueue failed during inconsistent backfill report", {
            error: toErrorMessage(err),
          })
          return backfillReport.factsQueued
        },
      )
    return {
      projectPath: pp,
      activated: false,
      reason: "backfill_inconsistent",
      previousMode,
      currentMode: previousMode,
      backfillReport,
      pendingQueueLength,
    }
  }

  const pendingRecords = await loadPendingFn(backfillDeps.dualWrite, canonPendingQueuePath(pp))
  const pendingQueueLength = pendingRecords.length

  if (pendingQueueLength > 0) {
    return {
      projectPath: pp,
      activated: false,
      reason: "pending_queue_non_empty",
      previousMode,
      currentMode: previousMode,
      backfillReport,
      pendingQueueLength,
    }
  }

  const updated = await setModeFn(pp, "dual", {
    onlyIfUnset: !force,
    createIfMissing: true,
    now: new Date(now).toISOString(),
  })

  if (updated) {
    return {
      projectPath: pp,
      activated: true,
      reason: "activated",
      previousMode,
      currentMode: updated.canon_migration,
      backfillReport,
      pendingQueueLength: 0,
    }
  }

  if (previousMode === "dual") {
    return {
      projectPath: pp,
      activated: true,
      reason: "already_dual",
      previousMode,
      currentMode: "dual",
      backfillReport,
      pendingQueueLength: 0,
    }
  }

  const latestMode = (await loadStatusFn(pp))?.canon_migration
  return {
    projectPath: pp,
    activated: latestMode === "dual",
    reason:
      latestMode === "dual"
        ? "already_dual"
        : latestMode === "legacy"
          ? "explicit_legacy_preserved"
          : "status_persist_skipped",
    previousMode,
    currentMode: latestMode,
    backfillReport,
    pendingQueueLength: 0,
  }
}
