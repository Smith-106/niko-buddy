/**
 * canon-backfill-ops.ts — Canon 历史回填纯辅助模块（快照发现、操作派生、合并分类、审计与活跃边更新）。
 */

import { normalizePath } from "@/lib/path-utils"
import type { EmbeddingConfig } from "@/types/app-config"
import type { CanonDualWriteOp, CanonWriteOutcome } from "./canon-dual-write"
import type { CanonFact, RawCanonEdge } from "./canon-graph-client"
import type { ChapterSnapshot } from "../chapter/chapter-ingest"
import {
  collectSnapshotKnownBy,
  findMatchingPriorEdgeIds,
  parseCanonFactTriple,
} from "../chapter/chapter-ingest-utils"
import { computeCheckpointDigestOf } from "../pipeline/checkpoint-digest"

// ──────────────────────────────────────────────────────────────────────────
// 快照发现（路径 + 文件名契约）
// ──────────────────────────────────────────────────────────────────────────

/** 章节快照目录段（ADR-16：每项目运行期数据在 `.novel/`）。 */
export const SNAPSHOTS_DIR_SEGMENT = ".novel/snapshots"

/** 项目快照目录：`{projectPath}/.novel/snapshots`。 */
export function snapshotsDir(projectPath: string): string {
  return `${normalizePath(projectPath)}/${SNAPSHOTS_DIR_SEGMENT}`
}

/**
 * 正文章快照文件名匹配（严格 `^(\d{3,})\.snapshot\.json$`，支持 >=1000 章）：
 * - `001.snapshot.json` → 1、`1000.snapshot.json` → 1000 … 匹配；
 * - `outline-001.snapshot.json`（大纲）、`.snapshot.md`（人读版）、history/ 子目录
 *   内带时间戳文件名、任何含路径分隔符/父目录片段的名字 → 一律不匹配。
 * 返回 null 表示非可回填条目。
 */
export function parseChapterSnapshotFileName(name: string): number | null {
  const m = /^(\d{3,})\.snapshot\.json$/.exec(name)
  if (!m) return null
  const n = Number(m[1])
  return Number.isSafeInteger(n) && n >= 1 ? n : null
}

/** 快照目录条目（结构化最小面；兼容 fs `FileNode`）。 */
export interface SnapshotsDirEntry {
  name: string
}

/** 从目录条目解析可回填章节号集合（升序、去重；忽略目录与非快照条目）。 */
export function parseDiscoveredChapters(entries: readonly SnapshotsDirEntry[]): number[] {
  const found = new Set<number>()
  for (const e of entries) {
    const ch = parseChapterSnapshotFileName(e.name)
    if (ch != null) found.add(ch)
  }
  return [...found].sort((a, b) => a - b)
}

/** 回填范围选项：闭区间下界（默认 1）+ **排他**上界 N（回填 `< N`，即「第 1..N-1 章」）。 */
export interface CanonBackfillOptions {
  /** 下界（含），默认 1。 */
  firstChapter?: number
  /**
   * 排他上界 N：仅回填 `chapter < N`。缺省 = 发现的所有章节全量回填
   * （既有项目当前写作位置 N 尚无快照，故发现集天然 ≤ N-1）。
   */
  exclusiveUpperBound?: number
  /** 可选：用于 `upsertEntities` 实体嵌入增强；缺省读 store `embeddingConfig`。 */
  embeddingConfig?: EmbeddingConfig
}

/** 按选项过滤章节集（保持升序）。 */
export function filterBackfillRange(
  chapters: readonly number[],
  options: CanonBackfillOptions = {},
): number[] {
  const first = options.firstChapter ?? 1
  const bound = options.exclusiveUpperBound
  return chapters.filter((c) => c >= first && (bound == null || c < bound))
}

/** 单章快照完整路径。 */
export function chapterSnapshotPath(projectPath: string, chapter: number): string {
  const prefix = String(chapter).padStart(3, "0")
  return `${snapshotsDir(projectPath)}/${prefix}.snapshot.json`
}

// ──────────────────────────────────────────────────────────────────────────
// 操作派生纯辅助（T16 buildCanonDualWriteOps digest 契约镜像）
// ──────────────────────────────────────────────────────────────────────────

export interface BackfillCandidateEdge {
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

export interface BackfillEdgeDraft {
  digest: string
  content: Record<string, unknown>
  legacyPayload: Record<string, unknown>
  edge: BackfillCandidateEdge
}

/** 提取快照内全部候选 `(source_id, predicate)` 键，用于先序活跃边种子查询。 */
export function collectSnapshotCandidateKeys(
  snapshot: ChapterSnapshot,
): Array<{ source_id: string; predicate: string }> {
  const keys: Array<{ source_id: string; predicate: string }> = []
  for (const fact of snapshot.newCanonFacts ?? []) {
    const { sourceId, predicate } = parseCanonFactTriple(fact, snapshot.chapterId)
    keys.push({ source_id: sourceId, predicate })
  }
  for (const mf of snapshot.beliefFacts ?? []) {
    keys.push({ source_id: mf.subject, predicate: mf.predicate })
  }
  for (const mf of snapshot.hypothesisFacts ?? []) {
    keys.push({ source_id: mf.subject, predicate: mf.predicate })
  }
  return keys
}

/** 从 assertive 事实列表派生 episode 双写操作。 */
export async function buildEpisodeBackfillOps(
  snapshot: ChapterSnapshot,
  facts: readonly string[],
): Promise<CanonDualWriteOp[]> {
  if (facts.length === 0) return []
  return Promise.all(
    facts.map(async (fact) => {
      const content = { chapter: snapshot.chapterNumber, fact }
      const digest = await computeCheckpointDigestOf(content)
      return {
        digest,
        content,
        legacyPayload: { kind: "snapshot_fact", chapterNumber: snapshot.chapterNumber, fact },
        canonPayload: {
          kind: "episode" as const,
          episode: {
            id: `ch${snapshot.chapterNumber}-ep-${digest.slice(0, 12)}`,
            chapter_number: snapshot.chapterNumber,
            entity_id: snapshot.chapterId, // DEBT-20260820-16: ChapterSnapshot 无 entityId 字段，以 chapterId 作 entity_id（章节级实体）。
            summary: fact,
            digest,
          },
        },
      }
    }),
  )
}

/** 从 assertive 事实列表派生 world_fact 边草稿。 */
export async function buildWorldFactDrafts(
  snapshot: ChapterSnapshot,
  facts: readonly string[],
  snapshotKnownBy: string[],
): Promise<BackfillEdgeDraft[]> {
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
      const edge: BackfillCandidateEdge = {
        id: `ch${snapshot.chapterNumber}-wf-${digest.slice(0, 12)}`,
        source_id: sourceId,
        target_id: targetId,
        predicate,
        edge_kind: "world_fact",
        valid_at: snapshot.chapterNumber,
        source_chapter: snapshot.chapterNumber,
        revealed_at: snapshot.chapterNumber,
        known_by: snapshotKnownBy,
        modality: "assertive",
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

/** 从 beliefFacts / hypothesisFacts 派生模态边草稿。 */
export async function buildModalityDrafts(
  snapshot: ChapterSnapshot,
  beliefFacts: NonNullable<ChapterSnapshot["beliefFacts"]>,
  hypothesisFacts: NonNullable<ChapterSnapshot["hypothesisFacts"]>,
): Promise<BackfillEdgeDraft[]> {
  const combined = [
    ...beliefFacts.map((f) => ({ ...f, modality: "belief" as const })),
    ...hypothesisFacts.map((f) => ({ ...f, modality: "hypothesis" as const })),
  ]
  if (combined.length === 0) return []
  return Promise.all(
    combined.map(async (mf) => {
      const content = {
        chapter: snapshot.chapterNumber,
        modality: mf.modality,
        fact: `${mf.subject}${mf.predicate}${mf.object}`,
      }
      const digest = await computeCheckpointDigestOf(content)
      const edge: BackfillCandidateEdge = {
        id: `ch${snapshot.chapterNumber}-mod-${digest.slice(0, 12)}`,
        source_id: mf.subject,
        target_id: mf.object,
        predicate: mf.predicate,
        edge_kind: "world_fact",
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

/** 构造冲突旧边 ID 解析器（支持跨章冲突与显式 supersededFacts 同章封顶）。 */
export function createOldEdgeIdResolver(params: {
  snapshot: ChapterSnapshot
  priorEdges: readonly RawCanonEdge[]
  currentSnapshotEdgeIds: ReadonlySet<string>
  includeSameChapter: boolean
  supersededFacts?: ReadonlySet<string>
}): (edge: BackfillCandidateEdge) => string[] {
  const { snapshot, priorEdges, currentSnapshotEdgeIds, includeSameChapter, supersededFacts } = params
  let supersededTriples: Array<{ sourceId: string; predicate: string; targetId: string }> | null = null

  return (edge: BackfillCandidateEdge): string[] => {
    const baseIds = findMatchingPriorEdgeIds(priorEdges, snapshot.chapterNumber, edge, {
      includeSameChapterConflict: includeSameChapter,
      excludeEdgeIds: currentSnapshotEdgeIds,
    })
    if (includeSameChapter || !supersededFacts || supersededFacts.size === 0 || priorEdges.length === 0) {
      return baseIds
    }
    if (supersededTriples === null) {
      supersededTriples = [...supersededFacts].map((raw) => parseCanonFactTriple(raw, snapshot.chapterId))
    }
    const matched = new Set<string>(baseIds)
    const sameChapterIds = findMatchingPriorEdgeIds(priorEdges, snapshot.chapterNumber, edge, {
      includeSameChapterConflict: true,
      excludeEdgeIds: currentSnapshotEdgeIds,
    })
    for (const edgeId of sameChapterIds) {
      if (matched.has(edgeId)) continue
      const prior = priorEdges.find((e) => e.id === edgeId)
      if (!prior) continue
      const isExplicitlySuperseded =
        supersededFacts.has(prior.id) ||
        (typeof prior.digest === "string" && supersededFacts.has(prior.digest)) ||
        supersededTriples.some(
          (t) =>
            t.sourceId === prior.source_id &&
            t.predicate === prior.predicate &&
            t.targetId === prior.target_id,
        )
      if (isExplicitlySuperseded) {
        matched.add(edgeId)
      }
    }
    return [...matched]
  }
}

/** 将边草稿包装为 `supersede` 双写操作。 */
export function wrapDraftsAsSupersedeOps(
  drafts: readonly BackfillEdgeDraft[],
  chapterNumber: number,
  causedBy: string,
  resolveOldEdgeIds: (edge: BackfillCandidateEdge) => string[],
): CanonDualWriteOp[] {
  return drafts.map((d) => ({
    digest: d.digest,
    content: d.content,
    legacyPayload: d.legacyPayload,
    canonPayload: {
      kind: "supersede" as const,
      request: {
        old_edge_ids: resolveOldEdgeIds(d.edge),
        cap_chapter: chapterNumber,
        caused_by: causedBy,
        new_edges: [d.edge],
      },
    },
  }))
}

/** 维护升序跨章活跃边集：仅对写入 canon 成功的 supersede / supersede_by_digest 更新内存状态。 */
export function applySupersedeOutcomesToActiveEdges(
  allOps: readonly CanonDualWriteOp[],
  results: readonly CanonWriteOutcome[],
  chapter: number,
  accumulatedActiveEdges: Map<string, RawCanonEdge>,
  invalidatedEdgeIds: Set<string>,
): void {
  for (let i = 0; i < allOps.length; i++) {
    const outcome = results[i]
    if (!outcome?.canon.ok) continue
    const op = allOps[i]!
    if (op.canonPayload.kind === "supersede") {
      const req = op.canonPayload.request as {
        old_edge_ids?: readonly string[]
        new_edges?: ReadonlyArray<{
          id?: string
          source_id?: string
          target_id?: string
          predicate?: string
          edge_kind?: RawCanonEdge["edge_kind"]
          valid_at?: number | null
          invalid_at?: number | null
          source_chapter?: number | null
          revealed_at?: number | null
          known_by?: string[] | null
          modality?: RawCanonEdge["modality"]
          digest?: string | null
        }>
      }
      for (const oldId of req.old_edge_ids ?? []) {
        accumulatedActiveEdges.delete(oldId)
        invalidatedEdgeIds.add(oldId)
      }
      for (const ne of req.new_edges ?? []) {
        if (
          typeof ne.id !== "string" ||
          !ne.id ||
          typeof ne.source_id !== "string" ||
          typeof ne.target_id !== "string" ||
          typeof ne.predicate !== "string"
        ) {
          continue
        }
        invalidatedEdgeIds.delete(ne.id)
        accumulatedActiveEdges.set(ne.id, {
          id: ne.id,
          source_id: ne.source_id,
          target_id: ne.target_id,
          predicate: ne.predicate,
          edge_kind: ne.edge_kind ?? "world_fact",
          valid_at: ne.valid_at ?? chapter,
          invalid_at: ne.invalid_at ?? null,
          source_chapter: ne.source_chapter ?? chapter,
          revealed_at: ne.revealed_at ?? chapter,
          known_by: ne.known_by ?? [],
          modality: ne.modality ?? "assertive",
          digest: ne.digest ?? op.digest ?? null,
          archived: false,
        })
      }
    } else if (op.canonPayload.kind === "supersede_by_digest") {
      const oldDigest = op.canonPayload.request.oldDigest
      for (const [edgeId, edge] of accumulatedActiveEdges.entries()) {
        if (edge.digest === oldDigest) {
          accumulatedActiveEdges.delete(edgeId)
          invalidatedEdgeIds.add(edgeId)
        }
      }
    }
  }
}

// ──────────────────────────────────────────────────────────────────────────
// 事实语义键对齐（消除 fact 槽位索引漂移假阳性与多事实盲配）
// ──────────────────────────────────────────────────────────────────────────

const SEMANTIC_PUNCT_RE = /[\s,.;:!?'"`~()[\]{}<>《》【】（）「」『』、，。；：！？—\-]+/g

function normalizeSemanticToken(raw: string): string {
  return raw.trim().replace(SEMANTIC_PUNCT_RE, "").toLowerCase()
}

/**
 * 为正史事实计算确定性语义对齐键：
 * - 结构化三元组（`predicate !== "world_fact"`）：`triple:<norm(sourceId)>::<norm(predicate)>`，
 *   使同一主体同一属性/关系的值变更（如「林澈持有铁剑」→「林澈持有玄剑」）自然配对；
 * - 非结构化陈述：回退 `text:<norm(factText)>` 内容指纹，避免将无关自由文本错误归并。
 */
export function computeFactSemanticKey(factText: string, chapterId: string): string | null {
  const trimmed = factText.trim()
  if (!trimmed) return null
  const { sourceId, predicate } = parseCanonFactTriple(trimmed, chapterId)
  const normPred = normalizeSemanticToken(predicate)
  const normSource = normalizeSemanticToken(sourceId)
  if (normPred && normPred !== "world_fact" && normSource) {
    return `triple:${normSource}::${normPred}`
  }
  const normText = normalizeSemanticToken(trimmed)
  return normText ? `text:${normText}` : null
}

// ──────────────────────────────────────────────────────────────────────────
// P1-5/F-006 源感知合并硬保证 —— 设计评估与已落地保障
// ──────────────────────────────────────────────────────────────────────────

/**
 * 源感知合并硬保证的设计评估与已落地保障清单（蓝图 T30b，语义键对齐已补齐）。
 *
 * 保证由 `mechanismsInPlace` 所列的四个已在位机制结构性成立；
 * 曾遗留的「fact 槽位位置索引漂移」已通过 content-digest 集合差 + 语义键对齐消除。
 */
export const SOURCE_AWARE_MERGE_EVALUATION = {
  requirementRefs: ["P1-5", "F-006"],
  hardGuarantee: "用户手工编辑永不覆盖（StoryForge 资产回流模式的源感知合并）",
  evaluatedDesignOnly: true,
  mechanismsInPlace: [
    "store 幂等去重：canon_store ingest 按 (chapter_number, digest) 去重（T11/T13），同一事实重放/回填不复制也不覆盖",
    "append-only 回填：episode 摄取仅追加新 digest；分歧检测产出 supersede_by_digest 封顶旧边而不覆写手工记录",
    "wiki 写面隔离：回填只经 shadowWriteCanon（canon + legacy 影子负载），不触达 graph-adapter 的 mergeExistingPage / writePatchFieldsToWiki（F-006 用户编辑保护面）——结构上不可达即不可破坏",
    "fact 语义键对齐与移位免疫：detectSupersedeDivergences 统一按 digest 集合差豁免重排/插删保留事实，并通过 computeFactSemanticKey（归一化主语+谓词/内容指纹）精准配对失效旧事实与新增事实",
  ],
  designedNotImplemented: [] as readonly string[],
  /** DEBT-20260621-30b 偿还注记：supersede 路由 + 语义键对齐均已实现。
   *  detectSupersedeDivergences 在 buildBackfillOps 后查询已存 episodes，
   *  按 digest 集合差排除插删移位假阳性，并按语义键精准配对旧/新 digest 生成 supersede_by_digest op
   *  （digest={chapter,slot,oldDigest,newDigest}），经 shadowWriteCanon
   *  封顶旧边（先写新 episode 再封旧边，避免事实暂时消失）。 */
  debtRepaid: {
    debtId: "DEBT-20260621-30b",
    repaidAt: "2026-12-22",
    summary: "supersede 路由与 fact 语义键对齐均已实现：digest 集合差免移位误报 + 主语/谓词语义键精准配对 → supersede_by_digest 封顶旧边",
  },
} as const

/** 合并决策分类（纯投影，不做任何写）。 */
export type BackfillMergeDecision = "skip-existing" | "append-new"

/** 单条事实的源感知合并分类结果。 */
export interface BackfillMergeDecisionReport {
  /** 传入事实的幂等键。 */
  digest: string
  /** skip-existing = 已存在（去重跳过）；append-new = 不存在（追加新行）。 */
  decision: BackfillMergeDecision
  /**
   * P1-5/F-006 硬保证不变量：两种 decision 下用户手工编辑都永不覆盖
   * （skip 不触碰任何行；append 只增不改）。恒为 true。
   */
  userEditsPreserved: true
  rationale: string
}

/**
 * 对一条待回填事实做源感知合并分类（设计评估的可执行投影）。
 *
 * 这是**分类器不是执行器**：真正的去重在 canon_store `(chapter_number, digest)`
 * 写路径幂等层发生；本函数把「会发生什么」显式化，供回填报告与未来
 * supersede 路由（designed-not-implemented）消费。
 */
export function classifyBackfillMerge(
  existingDigests: ReadonlySet<string>,
  digest: string,
): BackfillMergeDecisionReport {
  if (existingDigests.has(digest)) {
    return {
      digest,
      decision: "skip-existing",
      userEditsPreserved: true,
      rationale: "(chapter,digest) 已存在于 canon，重放幂等跳过，不触碰任何既有行",
    }
  }
  return {
    digest,
    decision: "append-new",
    userEditsPreserved: true,
    rationale: "新 digest 追加为新行；既有行（含用户手改产生的变体）全部保留，永不覆盖",
  }
}

// ──────────────────────────────────────────────────────────────────────────
// 迁移前事实可查询审计（T14 投影读出口验收 seam）
// ──────────────────────────────────────────────────────────────────────────

/** 单章可查询期望：该章至少应有 `minFacts` 条事实可查（缺省 1）。 */
export interface PreMigrationAuditExpectation {
  chapter: number
  minFacts?: number
}

export interface PreMigrationAuditResult {
  chapter: number
  found: number
  meets: boolean
}

export interface PreMigrationAuditReport {
  /** 所有期望章均达标才为 true。 */
  queryable: boolean
  results: PreMigrationAuditResult[]
}

/**
 * 核对迁移前事实是否经 canon 读出口可查。
 *
 * 输入是 T14 `canon-graph-client` 投影产物 `CanonFact[]`（如 `queryCanonEdges`
 * / `getFactsKnownBy` 的返回值，已经 allowlist 投影 + 禁句柄外泄守护）。按
 * `sourceChapter` 分组计数并与期望比较。空期望集视为 trivially queryable。
 */
export function auditPreMigrationFacts(
  facts: readonly CanonFact[],
  expectations: readonly PreMigrationAuditExpectation[],
): PreMigrationAuditReport {
  const counts = new Map<number, number>()
  for (const f of facts) {
    if (f.sourceChapter == null || f.archived) continue
    counts.set(f.sourceChapter, (counts.get(f.sourceChapter) ?? 0) + 1)
  }
  const results = expectations.map((e) => {
    const found = counts.get(e.chapter) ?? 0
    return { chapter: e.chapter, found, meets: found >= (e.minFacts ?? 1) }
  })
  return { queryable: results.every((r) => r.meets), results }
}
