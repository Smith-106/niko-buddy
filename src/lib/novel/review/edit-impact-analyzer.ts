/**
 * 51 号报告 G4: 编辑影响分析（事前冲击面预测）.
 *
 * 语义: 在编辑保存前，对「编辑前后候选文本 diff」预测受影响实体集合
 * （canon 边 / 伏笔 / 支线 / 角色），供调用方决定是否需人工确认。
 * 纯函数、零写入零 IO（守 ADR-19/29）——预测发生在保存前，不产生副作用。
 *
 * 检测规则（additive，不触碰既有编辑链路行为）:
 * - 实体名/伏笔名/支线标题在 after 文本中消失（before 有 after 无）→ 标记 removed。
 * - 受影响集合 = 命中实体 + 其关联边（source/target/predicate 含实体名）。
 * - riskLevel: 命中 world_fact/arc 边 → high；仅 attribute/foreshadow → medium；其余 → low。
 */

import type { RawCanonEdge as CanonEdge } from "../canon/canon-wire-types"
import type { Foreshadowing } from "../planning/foreshadowing-tracker"

export interface EditDiff {
  before: string
  after: string
  /** 可选：本次被修改的章节号（下游大于该章号的章节参与 stale 判定）。 */
  editedChapterNumber?: number
}

export interface DownstreamChapterRef {
  chapterNumber: number
  chapterId?: string
  title?: string
  summary?: string
  content?: string
  entities?: readonly string[]
}

export interface StaleChapterMark {
  chapterNumber: number
  chapterId?: string
  title?: string
  stale: true
  reason: string
  affectedEntities: string[]
}

export interface ReplanChapterDraftItem {
  chapterNumber: number
  chapterId?: string
  title?: string
  action: "recheck_continuity" | "replan_outline"
  reason: string
  affectedEntities: string[]
  suggestedPrompts: string[]
}

export interface BoundedReplanDraft {
  status: "pending_draft"
  draftOnly: true
  riskLevel: EditRiskLevel
  totalStaleChapters: number
  boundedCount: number
  truncated: boolean
  items: ReplanChapterDraftItem[]
  summary: string
}

export interface EditImpactStores {
  canonEdges?: readonly CanonEdge[]
  foreshadows?: readonly Foreshadowing[]
  subplots?: readonly { id: string; title: string }[]
  characters?: readonly { id: string; characterName: string }[]
  /** 可选：下游章节摘要/实体引用清单，用于标记受波及下游章节 stale=true。 */
  downstreamChapters?: readonly DownstreamChapterRef[]
  editedChapterNumber?: number
  changedTerms?: readonly string[]
}

export type EditImpactCategory = "canon_edge" | "foreshadowing" | "subplot" | "character"

export interface AffectedEntity {
  ref: string
  category: EditImpactCategory
  kind: "removed" | "retained"
  name: string
}

export type EditRiskLevel = "low" | "medium" | "high"

export interface EditImpactResult {
  affectedEntities: AffectedEntity[]
  affectedEdges: CanonEdge[]
  affectedForeshadows: Foreshadowing[]
  affectedSubplots: { id: string; title: string }[]
  affectedCharacters: { id: string; characterName: string }[]
  riskLevel: EditRiskLevel
  rationale: string[]
  staleChapters: StaleChapterMark[]
}

/** 从文本中提取实体提及（子串匹配，大小写不敏感）。 */
function mentions(text: string, name: string): boolean {
  if (!name) return false
  return text.toLowerCase().includes(name.toLowerCase())
}

/**
 * 事前冲击面预测：比较编辑前后文本，返回受影响实体集合与风险分级。
 * before === after → 空 affected 集（零冲击）。
 */
export function analyzeEditImpact(diff: EditDiff, stores: EditImpactStores = {}): EditImpactResult {
  const { before, after } = diff
  const affected: AffectedEntity[] = []
  const affectedEdges: CanonEdge[] = []
  const affectedForeshadows: Foreshadowing[] = []
  const affectedSubplots: { id: string; title: string }[] = []
  const affectedCharacters: { id: string; characterName: string }[] = []
  const rationale: string[] = []

  if (before === after) {
    return {
      affectedEntities: [],
      affectedEdges: [],
      affectedForeshadows: [],
      affectedSubplots: [],
      affectedCharacters: [],
      riskLevel: "low",
      rationale: ["编辑前后文本一致，零冲击。"],
      staleChapters: [],
    }
  }

  const removed = (name: string): boolean => mentions(before, name) && !mentions(after, name)

  // 角色
  for (const c of stores.characters ?? []) {
    if (removed(c.characterName)) {
      affectedCharacters.push(c)
      affected.push({ ref: `character:${c.characterName}`, category: "character", kind: "removed", name: c.characterName })
      rationale.push(`角色「${c.characterName}」的提及在编辑后消失。`)
    }
  }

  // 伏笔
  for (const f of stores.foreshadows ?? []) {
    if (removed(f.name)) {
      affectedForeshadows.push(f)
      affected.push({ ref: `foreshadowing:${f.id}`, category: "foreshadowing", kind: "removed", name: f.name })
      rationale.push(`伏笔「${f.name}」的引用在编辑后消失。`)
    }
  }

  // 支线
  for (const s of stores.subplots ?? []) {
    if (removed(s.title)) {
      affectedSubplots.push(s)
      affected.push({ ref: `subplot:${s.id}`, category: "subplot", kind: "removed", name: s.title })
      rationale.push(`支线「${s.title}」的标题在编辑后消失。`)
    }
  }

  // canon 边：source/target/predicate 任一实体名在 after 中消失 → 受影响
  for (const e of stores.canonEdges ?? []) {
    const names = [e.source_id, e.target_id, e.predicate].filter(Boolean)
    const hit = names.some((n) => removed(n))
    if (hit) {
      affectedEdges.push(e)
      affected.push({ ref: `canon_edge:${e.id}`, category: "canon_edge", kind: "removed", name: e.predicate })
      rationale.push(`canon 边 ${e.source_id} -[${e.predicate}]-> ${e.target_id} 的实体提及在编辑后消失。`)
    }
  }

  // 风险分级
  let riskLevel: EditRiskLevel = "low"
  if (affectedEdges.some((e) => e.edge_kind === "world_fact" || e.edge_kind === "arc")) {
    riskLevel = "high"
  } else if (affected.length > 0 || (stores.changedTerms?.length ?? 0) > 0) {
    riskLevel = "medium"
  }

  const impactedNames = collectImpactedEntityNames(
    affectedCharacters,
    affectedForeshadows,
    affectedSubplots,
    affectedEdges,
    stores.changedTerms,
  )
  const editedChapter = diff.editedChapterNumber ?? stores.editedChapterNumber ?? 0
  const staleChapters = computeStaleDownstreamChapters(stores.downstreamChapters, impactedNames, editedChapter)

  return {
    affectedEntities: affected,
    affectedEdges,
    affectedForeshadows,
    affectedSubplots,
    affectedCharacters,
    riskLevel,
    rationale,
    staleChapters,
  }
}

function collectImpactedEntityNames(
  characters: readonly { characterName: string }[],
  foreshadows: readonly Foreshadowing[],
  subplots: readonly { title: string }[],
  edges: readonly CanonEdge[],
  changedTerms?: readonly string[],
): string[] {
  const names = new Set<string>()
  for (const c of characters) if (c.characterName.trim()) names.add(c.characterName.trim())
  for (const f of foreshadows) if (f.name.trim()) names.add(f.name.trim())
  for (const s of subplots) if (s.title.trim()) names.add(s.title.trim())
  for (const e of edges) {
    if (e.source_id.trim()) names.add(e.source_id.trim())
    if (e.target_id.trim()) names.add(e.target_id.trim())
  }
  for (const t of changedTerms ?? []) if (t.trim()) names.add(t.trim())
  return [...names]
}

function computeStaleDownstreamChapters(
  downstream: readonly DownstreamChapterRef[] | undefined,
  impactedNames: readonly string[],
  editedChapter: number,
): StaleChapterMark[] {
  if (!downstream || downstream.length === 0 || impactedNames.length === 0) return []
  const marks: StaleChapterMark[] = []
  const sorted = [...downstream].sort((a, b) => a.chapterNumber - b.chapterNumber)
  for (const ch of sorted) {
    if (ch.chapterNumber <= editedChapter) continue
    const corpus = [ch.title ?? "", ch.summary ?? "", ch.content ?? "", ...(ch.entities ?? [])].join("\n")
    const hits = impactedNames.filter(
      (name) => (ch.entities ?? []).some((e) => e.toLowerCase() === name.toLowerCase()) || mentions(corpus, name),
    )
    if (hits.length === 0) continue
    marks.push({
      chapterNumber: ch.chapterNumber,
      ...(ch.chapterId ? { chapterId: ch.chapterId } : {}),
      ...(ch.title ? { title: ch.title } : {}),
      stale: true,
      reason: `上游设定/前章变更波及实体：${hits.join("、")}`,
      affectedEntities: hits,
    })
  }
  return marks
}

/**
 * MOD-03 Draft-first 有界重规划草案生成器：只产待审草案（status="pending_draft"），
 * 绝不直接覆写正式章节或正式大纲。
 */
export function buildBoundedReplanDraft(
  impactResult: EditImpactResult,
  options?: { maxChapters?: number },
): BoundedReplanDraft {
  const maxChapters = Math.max(1, Math.min(20, options?.maxChapters ?? 5))
  const sortedStale = [...impactResult.staleChapters].sort((a, b) => a.chapterNumber - b.chapterNumber)
  const bounded = sortedStale.slice(0, maxChapters)
  const action: ReplanChapterDraftItem["action"] =
    impactResult.riskLevel === "high" ? "replan_outline" : "recheck_continuity"

  const items: ReplanChapterDraftItem[] = bounded.map((mark) => ({
    chapterNumber: mark.chapterNumber,
    ...(mark.chapterId ? { chapterId: mark.chapterId } : {}),
    ...(mark.title ? { title: mark.title } : {}),
    action,
    reason: mark.reason,
    affectedEntities: [...mark.affectedEntities],
    suggestedPrompts: [
      `核查第 ${mark.chapterNumber} 章中「${mark.affectedEntities.join("、")}」的承接因果是否仍与上游新设定一致。`,
      action === "replan_outline"
        ? `仅在草案层调整第 ${mark.chapterNumber} 章章纲衔接，待用户 accept 后再落正式稿。`
        : `保留既定主线走向，仅补齐受影响实体引用的衔接细节草案。`,
    ],
  }))

  const summary =
    items.length === 0
      ? "下游无 stale 章节，无需生成重规划草案。"
      : `已生成 ${items.length}/${sortedStale.length} 章有界重规划草案（Draft-first 待审，风险等级 ${impactResult.riskLevel}）。`

  return {
    status: "pending_draft",
    draftOnly: true,
    riskLevel: impactResult.riskLevel,
    totalStaleChapters: sortedStale.length,
    boundedCount: items.length,
    truncated: sortedStale.length > items.length,
    items,
    summary,
  }
}
