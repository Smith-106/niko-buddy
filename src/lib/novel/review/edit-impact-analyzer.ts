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
  /** 可选：Canon 内部实体 ID -> 显示名映射表（避免用 source_id/target_id 内部 ID 直匹中文正文）。 */
  entityDisplayNames?: Readonly<Record<string, string>>
  /** 可选：下游章节摘要/实体引用清单，用于标记受波及下游章节 stale=true。 */
  downstreamChapters?: readonly DownstreamChapterRef[]
  editedChapterNumber?: number
  changedTerms?: readonly string[]
}

export type EditImpactCategory = "canon_edge" | "foreshadowing" | "subplot" | "character"

export interface AffectedEntity {
  ref: string
  category: EditImpactCategory
  kind: "removed" | "retained" | "mutated"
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

function countMentions(text: string, name: string): number {
  if (!name) return 0
  const hay = text.toLowerCase()
  const needle = name.toLowerCase()
  let count = 0
  let idx = hay.indexOf(needle)
  while (idx !== -1) {
    count += 1
    idx = hay.indexOf(needle, idx + needle.length)
  }
  return count
}

const MORTALITY_DEAD_RE = /(?:身亡|陨落|死了|死去|毙命|气绝|丧命|阵亡|殉道|被杀|死亡|断气)/
const MORTALITY_ALIVE_RE = /(?:复活|重生|还活着|苏醒|死而复生|生还)/
const REALM_TOKEN_RE =
  /(?:炼气|筑基|金丹|元婴|化神|炼虚|合体|大乘|渡劫|结丹|凝气|先天|宗师|大宗师|圣境|帝境|神境)(?:[一二三四五六七八九十百]+[层重阶品级段]|初期|中期|后期|巅峰|圆满)?/g

function extractEntityContexts(text: string, name: string, radius = 32): string[] {
  const contexts: string[] = []
  const hay = text.toLowerCase()
  const needle = name.toLowerCase()
  let idx = hay.indexOf(needle)
  while (idx !== -1) {
    contexts.push(text.slice(Math.max(0, idx - radius), Math.min(text.length, idx + needle.length + radius)))
    idx = hay.indexOf(needle, idx + needle.length)
  }
  return contexts
}

function extractRealmSignature(contexts: readonly string[]): string {
  const realms = new Set<string>()
  for (const ctx of contexts) {
    for (const m of ctx.matchAll(REALM_TOKEN_RE)) {
      if (m[0]) realms.add(m[0])
    }
  }
  return [...realms].sort().join("|")
}

/** 检测实体在正文中的生死反转、境界属性变更或提及频次锐减（弥补仅判完全消失的漏报）。 */
function detectEntityMutationReason(before: string, after: string, name: string): string | null {
  const beforeCount = countMentions(before, name)
  const afterCount = countMentions(after, name)
  if (beforeCount === 0 || afterCount === 0) return null

  const beforeCtx = extractEntityContexts(before, name)
  const afterCtx = extractEntityContexts(after, name)
  const beforeDead = beforeCtx.some((c) => MORTALITY_DEAD_RE.test(c))
  const afterDead = afterCtx.some((c) => MORTALITY_DEAD_RE.test(c))
  const beforeAlive = beforeCtx.some((c) => MORTALITY_ALIVE_RE.test(c))
  const afterAlive = afterCtx.some((c) => MORTALITY_ALIVE_RE.test(c))
  if (beforeDead !== afterDead || beforeAlive !== afterAlive) {
    return "生死状态反转"
  }

  const beforeRealms = extractRealmSignature(beforeCtx)
  const afterRealms = extractRealmSignature(afterCtx)
  if (beforeRealms && afterRealms && beforeRealms !== afterRealms) {
    return `境界/属性变更（${beforeRealms} -> ${afterRealms}）`
  }

  if (beforeCount >= 3 && afterCount <= Math.floor(beforeCount / 2)) {
    return `提及频次锐减（${beforeCount} -> ${afterCount}）`
  }

  return null
}

const INTERNAL_ENTITY_PREFIX_RE = /^(?:character|entity|item|location|faction|org|organization|event|subplot|foreshadowing|concept|secret):/i
const CJK_CHAR_RE = /[\u4e00-\u9fff]/

function buildDisplayNameLookup(stores: EditImpactStores): Map<string, string> {
  const map = new Map<string, string>()
  const add = (key: string | undefined, value: string | undefined) => {
    const k = key?.trim()
    const v = value?.trim()
    if (!k || !v) return
    map.set(k, v)
    map.set(k.toLowerCase(), v)
  }
  for (const c of stores.characters ?? []) add(c.id, c.characterName)
  for (const f of stores.foreshadows ?? []) add(f.id, f.name)
  for (const s of stores.subplots ?? []) add(s.id, s.title)
  for (const [k, v] of Object.entries(stores.entityDisplayNames ?? {})) add(k, v)
  return map
}

function resolveEdgeDisplayNames(
  edge: CanonEdge,
  displayLookup: ReadonlyMap<string, string>,
): { sourceName: string; targetName: string; matchCandidates: string[] } {
  const resolveId = (raw: string): string => {
    const trimmed = raw.trim()
    if (!trimmed) return ""
    const direct = displayLookup.get(trimmed) ?? displayLookup.get(trimmed.toLowerCase())
    if (direct) return direct
    const stripped = trimmed.replace(INTERNAL_ENTITY_PREFIX_RE, "").trim()
    const fromStripped = displayLookup.get(stripped) ?? displayLookup.get(stripped.toLowerCase())
    return fromStripped ?? stripped
  }

  const sourceName = resolveId(edge.source_id)
  const targetName = resolveId(edge.target_id)
  const candidates = new Set<string>()
  if (sourceName) candidates.add(sourceName)
  if (targetName) candidates.add(targetName)
  // 英文谓词（如 HAS_ITEM / LOCATED_AT）不会出现在中文正文，仅在谓词含非纯 ASCII/CJK 时纳入匹配
  if (edge.predicate && CJK_CHAR_RE.test(edge.predicate)) {
    candidates.add(edge.predicate.trim())
  }
  return { sourceName, targetName, matchCandidates: [...candidates] }
}

function collectAffectedCharacters(
  characters: readonly { id: string; characterName: string }[],
  before: string,
  after: string,
  removed: (name: string) => boolean,
  affected: AffectedEntity[],
  rationale: string[],
): { id: string; characterName: string }[] {
  const out: { id: string; characterName: string }[] = []
  for (const c of characters) {
    if (removed(c.characterName)) {
      out.push(c)
      affected.push({ ref: `character:${c.characterName}`, category: "character", kind: "removed", name: c.characterName })
      rationale.push(`角色「${c.characterName}」的提及在编辑后消失。`)
      continue
    }
    const mutationReason = detectEntityMutationReason(before, after, c.characterName)
    if (mutationReason) {
      out.push(c)
      affected.push({ ref: `character:${c.characterName}`, category: "character", kind: "mutated", name: c.characterName })
      rationale.push(`角色「${c.characterName}」发生关键变更：${mutationReason}。`)
    }
  }
  return out
}

function collectAffectedForeshadows(
  foreshadows: readonly Foreshadowing[],
  before: string,
  after: string,
  removed: (name: string) => boolean,
  affected: AffectedEntity[],
  rationale: string[],
): Foreshadowing[] {
  const out: Foreshadowing[] = []
  for (const f of foreshadows) {
    if (removed(f.name)) {
      out.push(f)
      affected.push({ ref: `foreshadowing:${f.id}`, category: "foreshadowing", kind: "removed", name: f.name })
      rationale.push(`伏笔「${f.name}」的引用在编辑后消失。`)
      continue
    }
    const mutationReason = detectEntityMutationReason(before, after, f.name)
    if (mutationReason) {
      out.push(f)
      affected.push({ ref: `foreshadowing:${f.id}`, category: "foreshadowing", kind: "mutated", name: f.name })
      rationale.push(`伏笔「${f.name}」发生关键变更：${mutationReason}。`)
    }
  }
  return out
}

function collectAffectedCanonEdges(
  canonEdges: readonly CanonEdge[],
  displayLookup: ReadonlyMap<string, string>,
  before: string,
  after: string,
  removed: (name: string) => boolean,
  affected: AffectedEntity[],
  rationale: string[],
): { affectedEdges: CanonEdge[]; resolvedEdgeNames: string[] } {
  const affectedEdges: CanonEdge[] = []
  const resolvedEdgeNames: string[] = []
  for (const e of canonEdges) {
    const { sourceName, targetName, matchCandidates } = resolveEdgeDisplayNames(e, displayLookup)
    const removedHit = matchCandidates.some((n) => removed(n))
    const mutatedHit = !removedHit && matchCandidates.some((n) => detectEntityMutationReason(before, after, n) !== null)
    if (!removedHit && !mutatedHit) continue
    affectedEdges.push(e)
    affected.push({
      ref: `canon_edge:${e.id}`,
      category: "canon_edge",
      kind: removedHit ? "removed" : "mutated",
      name: e.predicate,
    })
    const displaySrc = sourceName || e.source_id
    const displayTgt = targetName || e.target_id
    if (displaySrc) resolvedEdgeNames.push(displaySrc)
    if (displayTgt) resolvedEdgeNames.push(displayTgt)
    rationale.push(
      removedHit
        ? `canon 边 ${displaySrc} -[${e.predicate}]-> ${displayTgt} 的实体提及在编辑后消失。`
        : `canon 边 ${displaySrc} -[${e.predicate}]-> ${displayTgt} 的关联实体发生关键属性变更。`,
    )
  }
  return { affectedEdges, resolvedEdgeNames }
}

function resolveEditRiskLevel(
  affectedEdges: readonly CanonEdge[],
  affectedCount: number,
  changedTermsCount: number,
): EditRiskLevel {
  if (affectedEdges.some((e) => e.edge_kind === "world_fact" || e.edge_kind === "arc")) return "high"
  if (affectedCount > 0 || changedTermsCount > 0) return "medium"
  return "low"
}

/**
 * 事前冲击面预测：比较编辑前后文本，返回受影响实体集合与风险分级。
 * before === after → 空 affected 集（零冲击）。
 */
export function analyzeEditImpact(diff: EditDiff, stores: EditImpactStores = {}): EditImpactResult {
  const { before, after } = diff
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

  const affected: AffectedEntity[] = []
  const affectedSubplots: { id: string; title: string }[] = []
  const rationale: string[] = []
  const removed = (name: string): boolean => mentions(before, name) && !mentions(after, name)
  const displayLookup = buildDisplayNameLookup(stores)

  const affectedCharacters = collectAffectedCharacters(stores.characters ?? [], before, after, removed, affected, rationale)
  const affectedForeshadows = collectAffectedForeshadows(stores.foreshadows ?? [], before, after, removed, affected, rationale)
  for (const s of stores.subplots ?? []) {
    if (!removed(s.title)) continue
    affectedSubplots.push(s)
    affected.push({ ref: `subplot:${s.id}`, category: "subplot", kind: "removed", name: s.title })
    rationale.push(`支线「${s.title}」的标题在编辑后消失。`)
  }
  const { affectedEdges, resolvedEdgeNames } = collectAffectedCanonEdges(
    stores.canonEdges ?? [],
    displayLookup,
    before,
    after,
    removed,
    affected,
    rationale,
  )

  const riskLevel = resolveEditRiskLevel(affectedEdges, affected.length, stores.changedTerms?.length ?? 0)
  const impactedNames = collectImpactedEntityNames(
    affectedCharacters,
    affectedForeshadows,
    affectedSubplots,
    resolvedEdgeNames,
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
  edgeDisplayNames: readonly string[],
  changedTerms?: readonly string[],
): string[] {
  const names = new Set<string>()
  for (const c of characters) if (c.characterName.trim()) names.add(c.characterName.trim())
  for (const f of foreshadows) if (f.name.trim()) names.add(f.name.trim())
  for (const s of subplots) if (s.title.trim()) names.add(s.title.trim())
  for (const name of edgeDisplayNames) if (name.trim()) names.add(name.trim())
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
