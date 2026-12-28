// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 采纳后判官吻合率统计、Draft-first 候选写作规则提炼与盲续写训练规则暂存/审阅。
 *
 * 从 `accept-draft-with-ingest.ts` 拆出，保持采纳主流程与规则草案持久化解耦，
 * 并通过原模块 re-export 维持对外接口完全兼容。
 */

import { normalizePath } from "@/lib/path-utils"
import type { BoundedReplanDraft } from "../review/edit-impact-analyzer"
import {
  acceptPendingTrainingRule,
  assertSafeTrainingRulePayload,
  rejectPendingTrainingRule,
  type AcceptedLearnedTrainingRule,
  type PendingTrainingRuleCandidate,
  type RejectedTrainingRuleCandidate,
} from "../pipeline/continuation-training"
import { createLearnedTrainingRulePack, type RulePackDefinition } from "../governance/rule-stack"

export type StagedTrainingRuleRecord =
  | PendingTrainingRuleCandidate
  | AcceptedLearnedTrainingRule
  | RejectedTrainingRuleCandidate

export interface PostAcceptProposalEntry {
  id: string
  status: "pending_review" | "reviewed"
  draftOnly: boolean
  createdAt: string
  formalChapterPath?: string
  chapterNumber?: number
  kind?: "continuation_training_rules" | "mixed_post_accept"
  replanDraft?: BoundedReplanDraft
  judgeAgreement?: JudgeHumanAgreementReport
  candidateWritingRules?: CandidateWritingRulesDraft
  continuationTrainingRules?: StagedTrainingRuleRecord[]
}

export interface AgreementFindingInput {
  severity?: string
  type?: string
  message: string
  evidence?: string
  suggestion?: string
}

export interface HumanEditedDiffInput {
  before: string
  after: string
  chapterNumber?: number
}

export interface FindingAgreementItem {
  message: string
  type: string
  severity: string
  agreed: boolean
  matchedAnchors: string[]
  reason: string
}

export interface JudgeHumanAgreementReport {
  totalFindings: number
  agreedCount: number
  overriddenCount: number
  agreementRate: number
  hasHumanEdits: boolean
  removedSegments: string[]
  addedSegments: string[]
  unflaggedHumanEdits: string[]
  items: FindingAgreementItem[]
}

export interface CandidateWritingRuleDraft {
  ruleId: string
  status: "pending"
  category: string
  ruleText: string
  rationale: string
  confidence: number
  supportCount: number
  sourceTypes: string[]
}

export interface CandidateWritingRulesDraft {
  status: "pending"
  draftOnly: true
  targetLayer: "pending_writing_rules"
  agreementRate: number
  rules: CandidateWritingRuleDraft[]
  createdFromFindings: number
}

const KNOWN_SLOP_RECURRENCES = [
  "显然",
  "事实上",
  "总而言之",
  "综上所述",
  "与此同时",
  "仿佛",
  "不由自主地",
  "心中五味杂陈",
  "空气仿佛凝固",
] as const


export function computePostAcceptProposalSignature(raw: unknown): string | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const formalChapterPath = typeof r.formalChapterPath === "string" ? normalizePath(r.formalChapterPath) : ""
  const chapterKey = typeof r.chapterNumber === "number" && Number.isFinite(r.chapterNumber) ? String(r.chapterNumber) : ""
  const rawReplan = r.replanDraft && typeof r.replanDraft === "object" ? (r.replanDraft as Record<string, unknown>) : null
  const itemSigs = (Array.isArray(rawReplan?.items) ? rawReplan.items : [])
    .filter((x): x is Record<string, unknown> => Boolean(x) && typeof x === "object" && !Array.isArray(x))
    .map((it) => `${String(it.chapterNumber ?? "")}:${String(it.action ?? "")}:${String(it.reason ?? "")}:${Array.isArray(it.affectedEntities) ? it.affectedEntities.filter((e): e is string => typeof e === "string").slice().sort().join(",") : ""}`)
    .sort()
  const rawRulesObj = r.candidateWritingRules && typeof r.candidateWritingRules === "object" ? (r.candidateWritingRules as Record<string, unknown>) : null
  const ruleSigs = (Array.isArray(rawRulesObj?.rules) ? rawRulesObj.rules : [])
    .filter((x): x is Record<string, unknown> => Boolean(x) && typeof x === "object" && !Array.isArray(x))
    .map((rl) => `${String(rl.category ?? "")}:${String(rl.ruleText ?? "")}`)
    .sort()
  const trainingSigs = (Array.isArray(r.continuationTrainingRules) ? r.continuationTrainingRules : [])
    .filter((x): x is Record<string, unknown> => Boolean(x) && typeof x === "object" && !Array.isArray(x))
    .map((tr) => `${String(tr.id ?? "")}:${String(tr.dimension ?? tr.category ?? "")}:${String(tr.pattern ?? tr.rule ?? tr.ruleText ?? tr.summary ?? "")}:${String(tr.directive ?? "")}:${String(tr.status ?? "")}`)
    .sort()
  if (!formalChapterPath && !chapterKey && itemSigs.length === 0 && ruleSigs.length === 0 && trainingSigs.length === 0) return null
  return JSON.stringify(trainingSigs.length > 0 ? [formalChapterPath, chapterKey, itemSigs, ruleSigs, trainingSigs] : [formalChapterPath, chapterKey, itemSigs, ruleSigs])
}

function splitClauses(text: string): string[] {
  return text
    .split(/[\r\n。！？；]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
}

function extractFindingAnchors(finding: AgreementFindingInput): string[] {
  const anchors = new Set<string>()
  const sources = [finding.evidence ?? "", finding.message]
  for (const src of sources) {
    for (const m of src.matchAll(/[「“"『]([^」”"』]{2,40})[」”"』]/g)) {
      const span = m[1]?.trim()
      if (span) anchors.add(span)
    }
    const cleanEvidence = src.replace(/第\s*\d+\s*段[:：]?/g, "").trim()
    if (cleanEvidence.length >= 2 && cleanEvidence.length <= 40 && src === (finding.evidence ?? "")) {
      anchors.add(cleanEvidence)
    }
    for (const part of cleanEvidence.split(/[，。！？；：、\s()（）]+/)) {
      const p = part.trim()
      if (p.length >= 2 && p.length <= 24 && !/^(阻断|警告|建议|正文|修改|需要|存在)$/.test(p)) {
        anchors.add(p)
      }
    }
  }
  return [...anchors]
}

function countLiteralOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0
  let count = 0
  let idx = haystack.indexOf(needle)
  while (idx !== -1) {
    count += 1
    idx = haystack.indexOf(needle, idx + needle.length)
  }
  return count
}

/**
 * MOD-03 确定性判官命中与人改吻合率统计（零 LLM / 零 IO）。
 */
export function computeJudgeHumanAgreement(
  reviewFindings: readonly AgreementFindingInput[],
  humanEditedDiff: HumanEditedDiffInput,
): JudgeHumanAgreementReport {
  const { before, after } = humanEditedDiff
  const hasHumanEdits = before !== after
  const beforeClauses = splitClauses(before)
  const afterClauses = splitClauses(after)
  const afterSet = new Set(afterClauses)
  const beforeSet = new Set(beforeClauses)
  const removedSegments = hasHumanEdits ? beforeClauses.filter((c) => !afterSet.has(c)) : []
  const addedSegments = hasHumanEdits ? afterClauses.filter((c) => !beforeSet.has(c)) : []
  const beforeParas = before.split(/\n+/).map((p) => p.trim()).filter(Boolean)
  const afterParas = after.split(/\n+/).map((p) => p.trim()).filter(Boolean)

  const items: FindingAgreementItem[] = []
  const matchedRemovedIndices = new Set<number>()

  for (const finding of reviewFindings) {
    const anchors = extractFindingAnchors(finding)
    const matchedAnchors: string[] = []
    let paraMatched = false

    if (hasHumanEdits) {
      for (const anchor of anchors) {
        const beforeCount = countLiteralOccurrences(before, anchor)
        const afterCount = countLiteralOccurrences(after, anchor)
        const hitRemoved = removedSegments.some((seg, idx) => {
          const hit = seg.includes(anchor)
          if (hit) matchedRemovedIndices.add(idx)
          return hit
        })
        if ((beforeCount > 0 && afterCount < beforeCount) || hitRemoved) {
          matchedAnchors.push(anchor)
        }
      }
      const paraMatch = (finding.evidence ?? finding.message).match(/第\s*(\d+)\s*段/)
      if (paraMatch?.[1]) {
        const idx = Number(paraMatch[1]) - 1
        if (idx >= 0 && beforeParas[idx] !== undefined && beforeParas[idx] !== afterParas[idx]) {
          paraMatched = true
          matchedAnchors.push(`第${idx + 1}段`)
        }
      }
    }

    const agreed = matchedAnchors.length > 0 || paraMatched
    items.push({
      message: finding.message,
      type: finding.type ?? "general",
      severity: finding.severity ?? "warning",
      agreed,
      matchedAnchors: [...new Set(matchedAnchors)],
      reason: agreed ? "人工修订命中了审稿定位线索" : hasHumanEdits ? "人工修订未改动该问题线索" : "正文无人工改动",
    })
  }

  const agreedCount = items.filter((it) => it.agreed).length
  const totalFindings = items.length
  const overriddenCount = totalFindings - agreedCount
  const agreementRate =
    totalFindings > 0 ? Math.round((agreedCount / totalFindings) * 1000) / 1000 : hasHumanEdits ? 0 : 1
  const unflaggedHumanEdits = removedSegments.filter((_, idx) => !matchedRemovedIndices.has(idx))

  return {
    totalFindings,
    agreedCount,
    overriddenCount,
    agreementRate,
    hasHumanEdits,
    removedSegments,
    addedSegments,
    unflaggedHumanEdits,
    items,
  }
}

/**
 * MOD-03 Draft-first 通用写作规则草案提炼：仅产出 `status: "pending"` 候选规则，
 * 绝不直接写入正式定稿或覆盖正式规则库。
 */
export function extractCandidateWritingRulesFromAgreement(
  agreement: JudgeHumanAgreementReport,
  options?: { minSupport?: number; sourceChapter?: number },
): CandidateWritingRulesDraft {
  const minSupport = Math.max(1, options?.minSupport ?? 1)
  const grouped = new Map<string, FindingAgreementItem[]>()
  for (const item of agreement.items) {
    if (!item.agreed) continue
    const key = item.type || "general"
    const bucket = grouped.get(key) ?? []
    bucket.push(item)
    grouped.set(key, bucket)
  }

  const rules: CandidateWritingRuleDraft[] = []
  let seq = 1
  for (const [category, list] of grouped.entries()) {
    if (list.length < minSupport) continue
    const sampleMsgs = list.slice(0, 2).map((x) => x.message.replace(/^(阻断|警告|提示)[:：]\s*/, "").trim())
    const anchors = [...new Set(list.flatMap((x) => x.matchedAnchors))].slice(0, 4)
    rules.push({
      ruleId: `pending-rule-${seq++}`,
      status: "pending",
      category,
      ruleText: `避免在正文中重复出现「${category}」类瑕疵（如：${sampleMsgs.join("；")}）`,
      rationale: `基于判官与人工修订吻合统计（支持样本 ${list.length} 条${anchors.length > 0 ? `，命中线索：${anchors.join("、")}` : ""}）`,
      confidence: Math.min(0.95, 0.55 + list.length * 0.12 + agreement.agreementRate * 0.2),
      supportCount: list.length,
      sourceTypes: [category],
    })
  }

  const deletedSlops = KNOWN_SLOP_RECURRENCES.filter((kw) =>
    agreement.unflaggedHumanEdits.some((seg) => seg.includes(kw)),
  )
  if (deletedSlops.length > 0 && agreement.unflaggedHumanEdits.length >= minSupport) {
    rules.push({
      ruleId: `pending-rule-${seq++}`,
      status: "pending",
      category: "anti_ai_human_preference",
      ruleText: `作者人工删改倾向：尽量去除模板/AI 腔表达（${deletedSlops.join("、")}）`,
      rationale: `作者在未触发判官告警的段落中主动删除了 ${deletedSlops.length} 类模板词`,
      confidence: 0.72,
      supportCount: agreement.unflaggedHumanEdits.length,
      sourceTypes: ["human_unflagged_edit"],
    })
  }

  return {
    status: "pending",
    draftOnly: true,
    targetLayer: "pending_writing_rules",
    agreementRate: agreement.agreementRate,
    rules,
    createdFromFindings: agreement.totalFindings,
  }
}

/** 校验并构造待暂存的训练规则草案条目（纯变换，零文件系统 IO）。 */
export function prepareStagedTrainingProposalEntry(
  candidates: readonly PendingTrainingRuleCandidate[],
  meta?: { readonly formalChapterPath?: string; readonly chapterNumber?: number },
): { stagedCount: number; entry?: PostAcceptProposalEntry } {
  const staged: PendingTrainingRuleCandidate[] = candidates.map((candidate) => {
    if (candidate.status !== "pending") {
      throw new Error(`仅允许暂存 status="pending" 的训练规则（收到 ${String(candidate.status)}）`)
    }
    const clean = assertSafeTrainingRulePayload(candidate)
    return { ...candidate, pattern: clean.pattern, directive: clean.directive, status: "pending" }
  })
  if (staged.length === 0) return { stagedCount: 0 }
  return {
    stagedCount: staged.length,
    entry: {
      id: `proposal:training:${Date.now()}:${meta?.chapterNumber ?? "batch"}`,
      status: "pending_review",
      draftOnly: true,
      createdAt: new Date().toISOString(),
      kind: "continuation_training_rules",
      ...(meta?.formalChapterPath ? { formalChapterPath: meta.formalChapterPath } : {}),
      ...(meta?.chapterNumber !== undefined ? { chapterNumber: meta.chapterNumber } : {}),
      continuationTrainingRules: staged,
    },
  }
}

function hasPendingCandidateWritingRules(entry: PostAcceptProposalEntry): boolean {
  const draft = entry.candidateWritingRules
  if (!draft) return false
  if (Array.isArray(draft.rules) && draft.rules.length === 0) return false
  return (draft.status as string) === "pending"
}

function hasPendingReplanDraft(entry: PostAcceptProposalEntry): boolean {
  const replan = entry.replanDraft
  if (!replan) return false
  if (Array.isArray(replan.items) && replan.items.length === 0) return false
  const status = replan.status as string
  return status === "pending_draft" || status === "pending"
}

/** 根据人工审阅决策纯计算待写回的提案条目列表与已采纳 RulePackDefinition。 */
export function applyTrainingRuleReviewDecisions(
  prevEntries: readonly PostAcceptProposalEntry[],
  decisions: { readonly acceptIds?: readonly string[]; readonly rejectIds?: readonly string[]; readonly rejectionReason?: string },
): {
  nextEntries?: PostAcceptProposalEntry[]
  result: {
    readonly acceptedRules: readonly AcceptedLearnedTrainingRule[]
    readonly rejectedIds: readonly string[]
    readonly pendingCount: number
    readonly rulePack: RulePackDefinition
  }
} {
  const acceptSet = new Set(decisions.acceptIds ?? [])
  const rejectSet = new Set(decisions.rejectIds ?? [])
  const newlyAccepted: AcceptedLearnedTrainingRule[] = []
  const rejectedIds: string[] = []
  let changed = false
  const nextEntries = prevEntries.map((entry) => {
    if (!Array.isArray(entry.continuationTrainingRules)) return entry
    const updated = entry.continuationTrainingRules.map((item) => {
      if (item.status !== "pending") return item
      if (acceptSet.has(item.id)) {
        changed = true
        const acc = acceptPendingTrainingRule(item)
        newlyAccepted.push(acc)
        return acc
      }
      if (rejectSet.has(item.id)) {
        changed = true
        rejectedIds.push(item.id)
        return rejectPendingTrainingRule(item, decisions.rejectionReason)
      }
      return item
    })
    const stillPending =
      updated.some((r) => r.status === "pending")
      || hasPendingCandidateWritingRules(entry)
      || hasPendingReplanDraft(entry)
    return {
      ...entry,
      status: stillPending ? ("pending_review" as const) : ("reviewed" as const),
      continuationTrainingRules: updated,
    }
  })
  const allAccepted = nextEntries
    .flatMap((e) => e.continuationTrainingRules ?? [])
    .filter((r): r is AcceptedLearnedTrainingRule => r.status === "accepted")
    .map((r) => {
      const clean = assertSafeTrainingRulePayload(r)
      return { ...r, pattern: clean.pattern, directive: clean.directive, layer: "learned_training" as const, gate: "quality" as const }
    })
  const pendingCount = nextEntries.flatMap((e) => e.continuationTrainingRules ?? []).filter((r) => r.status === "pending").length
  return {
    ...(changed ? { nextEntries } : {}),
    result: { acceptedRules: newlyAccepted, rejectedIds, pendingCount, rulePack: createLearnedTrainingRulePack(allAccepted) },
  }
}

export interface PostAcceptProposalSummary {
  id: string
  status: "pending_review" | "reviewed"
  draftOnly: boolean
  createdAt: string
  formalChapterPath?: string
  chapterNumber?: number
  kind?: "continuation_training_rules" | "mixed_post_accept"
  replanItemCount: number
  candidateRuleCount: number
  trainingRuleTotal: number
  trainingRulePendingCount: number
  trainingRuleAcceptedCount: number
  trainingRuleRejectedCount: number
  agreementRate: number | null
  reviewedAt?: string
  resolutionAction?: "accepted" | "rejected"
}

export interface PostAcceptProposalListResult {
  total: number
  pendingCount: number
  reviewedCount: number
  entries: PostAcceptProposalSummary[]
}

export interface ResolvePostAcceptProposalsInput {
  action: "accept" | "reject" | "prune"
  ids?: readonly string[]
  acceptAllPending?: boolean
  rejectAllPending?: boolean
  keepLatestReviewed?: number
  rejectionReason?: string
}

export interface ResolvePostAcceptProposalsResult {
  action: "accept" | "reject" | "prune"
  beforeCount: number
  afterCount: number
  affectedIds: string[]
  prunedCount: number
  preservedAcceptedRuleEntries: number
  pendingCount: number
  reviewedCount: number
}

export function summarizePostAcceptProposalEntry(
  entry: PostAcceptProposalEntry,
): PostAcceptProposalSummary {
  const training = Array.isArray(entry.continuationTrainingRules)
    ? entry.continuationTrainingRules
    : []
  let trainingRulePendingCount = 0
  let trainingRuleAcceptedCount = 0
  let trainingRuleRejectedCount = 0
  for (const item of training) {
    if (item.status === "pending") trainingRulePendingCount += 1
    else if (item.status === "accepted") trainingRuleAcceptedCount += 1
    else if (item.status === "rejected") trainingRuleRejectedCount += 1
  }
  const extra = entry as PostAcceptProposalEntry & {
    reviewedAt?: string
    resolutionAction?: "accepted" | "rejected"
  }
  return {
    id: entry.id,
    status: entry.status,
    draftOnly: entry.draftOnly,
    createdAt: entry.createdAt,
    ...(entry.formalChapterPath ? { formalChapterPath: entry.formalChapterPath } : {}),
    ...(entry.chapterNumber !== undefined ? { chapterNumber: entry.chapterNumber } : {}),
    ...(entry.kind ? { kind: entry.kind } : {}),
    replanItemCount: Array.isArray(entry.replanDraft?.items) ? entry.replanDraft!.items.length : 0,
    candidateRuleCount: Array.isArray(entry.candidateWritingRules?.rules)
      ? entry.candidateWritingRules!.rules.length
      : 0,
    trainingRuleTotal: training.length,
    trainingRulePendingCount,
    trainingRuleAcceptedCount,
    trainingRuleRejectedCount,
    agreementRate:
      typeof entry.judgeAgreement?.agreementRate === "number"
        ? entry.judgeAgreement.agreementRate
        : null,
    ...(extra.reviewedAt ? { reviewedAt: extra.reviewedAt } : {}),
    ...(extra.resolutionAction ? { resolutionAction: extra.resolutionAction } : {}),
  }
}

function hasAcceptedTrainingRules(entry: PostAcceptProposalEntry): boolean {
  return (
    Array.isArray(entry.continuationTrainingRules)
    && entry.continuationTrainingRules.some((r) => r.status === "accepted")
  )
}

function prunePostAcceptProposals(
  prevEntries: readonly PostAcceptProposalEntry[],
  targetIdSet: ReadonlySet<string>,
  rawKeepLatestReviewed?: number,
): {
  nextEntries?: PostAcceptProposalEntry[]
  result: ResolvePostAcceptProposalsResult
} {
  const beforeCount = prevEntries.length
  const keepLatestReviewed = Math.max(
    0,
    Math.min(200, Number.isFinite(rawKeepLatestReviewed) ? Math.floor(rawKeepLatestReviewed!) : 0),
  )
  const preserved: PostAcceptProposalEntry[] = []
  const prunableReviewed: PostAcceptProposalEntry[] = []
  const removedIds: string[] = []
  let preservedAcceptedRuleEntries = 0

  for (const entry of prevEntries) {
    if (hasAcceptedTrainingRules(entry)) {
      preserved.push(entry)
      preservedAcceptedRuleEntries += 1
      continue
    }
    if (targetIdSet.size > 0) {
      if (targetIdSet.has(entry.id)) removedIds.push(entry.id)
      else preserved.push(entry)
      continue
    }
    if (entry.status === "reviewed") prunableReviewed.push(entry)
    else preserved.push(entry)
  }

  if (targetIdSet.size === 0 && prunableReviewed.length > 0) {
    const keptReviewedIds = new Set(
      keepLatestReviewed > 0 ? prunableReviewed.slice(-keepLatestReviewed).map((e) => e.id) : [],
    )
    for (const item of prunableReviewed) {
      if (keptReviewedIds.has(item.id)) preserved.push(item)
      else removedIds.push(item.id)
    }
  }

  const pendingCount = preserved.filter((e) => e.status === "pending_review").length
  return {
    ...(removedIds.length > 0 ? { nextEntries: preserved } : {}),
    result: {
      action: "prune",
      beforeCount,
      afterCount: preserved.length,
      affectedIds: removedIds,
      prunedCount: removedIds.length,
      preservedAcceptedRuleEntries,
      pendingCount,
      reviewedCount: preserved.length - pendingCount,
    },
  }
}

function resolveSingleProposalEntry(
  entry: PostAcceptProposalEntry,
  action: "accept" | "reject",
  nowIso: string,
  rejectionReason?: string,
): PostAcceptProposalEntry {
  const nextTrainingRules = Array.isArray(entry.continuationTrainingRules)
    ? entry.continuationTrainingRules.map((rule) => {
        if (rule.status !== "pending") return rule
        return action === "accept"
          ? acceptPendingTrainingRule(rule)
          : rejectPendingTrainingRule(rule, rejectionReason)
      })
    : entry.continuationTrainingRules
  return {
    ...entry,
    status: "reviewed" as const,
    ...(nextTrainingRules !== undefined ? { continuationTrainingRules: nextTrainingRules } : {}),
    reviewedAt: nowIso,
    resolutionAction: action === "accept" ? ("accepted" as const) : ("rejected" as const),
  } as PostAcceptProposalEntry
}

/**
 * 纯函数：对 `.novel/post-accept-proposals.json` 条目执行 `accept` / `reject` / `prune` 闭环处理。
 * - `accept` / `reject`：标记匹配提案为 `reviewed`，同步更新待审训练规则状态（绝不绕过安全载荷校验）；
 * - `prune`：清理已审阅或过期积压条目，永久保留含 `accepted` 训练规则的条目以防学习规则丢失。
 */
export function applyPostAcceptProposalResolution(
  prevEntries: readonly PostAcceptProposalEntry[],
  input: ResolvePostAcceptProposalsInput,
  nowIso: string = new Date().toISOString(),
): {
  nextEntries?: PostAcceptProposalEntry[]
  result: ResolvePostAcceptProposalsResult
} {
  const targetIdSet = new Set((input.ids ?? []).map((id) => id.trim()).filter(Boolean))
  if (input.action === "prune") {
    return prunePostAcceptProposals(prevEntries, targetIdSet, input.keepLatestReviewed)
  }

  const action: "accept" | "reject" = input.action
  const resolveAllPending =
    (action === "accept" && input.acceptAllPending === true)
    || (action === "reject" && input.rejectAllPending === true)
  const affectedIds: string[] = []
  let changed = false

  const nextEntries: PostAcceptProposalEntry[] = prevEntries.map((entry) => {
    const matched =
      (targetIdSet.size > 0 && targetIdSet.has(entry.id))
      || (resolveAllPending && entry.status === "pending_review")
    if (!matched) return entry
    changed = true
    affectedIds.push(entry.id)
    return resolveSingleProposalEntry(entry, action, nowIso, input.rejectionReason)
  })

  const pendingCount = nextEntries.filter((e) => e.status === "pending_review").length
  return {
    ...(changed ? { nextEntries } : {}),
    result: {
      action: input.action,
      beforeCount: prevEntries.length,
      afterCount: nextEntries.length,
      affectedIds,
      prunedCount: 0,
      preservedAcceptedRuleEntries: nextEntries.filter(hasAcceptedTrainingRules).length,
      pendingCount,
      reviewedCount: nextEntries.length - pendingCount,
    },
  }
}

/** 从提案条目集合中提取全部已人工采纳的学习规则为 `RulePackDefinition`（纯变换，零文件系统 IO）。 */
export function extractAcceptedTrainingRulePack(entries: readonly PostAcceptProposalEntry[]): RulePackDefinition {
  const accepted: AcceptedLearnedTrainingRule[] = []
  for (const entry of entries) {
    if (!Array.isArray(entry.continuationTrainingRules)) continue
    for (const rule of entry.continuationTrainingRules) {
      if (rule.status !== "accepted") continue
      const clean = assertSafeTrainingRulePayload(rule)
      accepted.push({ ...rule, pattern: clean.pattern, directive: clean.directive, layer: "learned_training", gate: "quality" })
    }
  }
  return createLearnedTrainingRulePack(accepted)
}
