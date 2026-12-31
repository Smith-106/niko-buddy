// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

/**
 * 零 LLM Track L9 诊断与单调草稿回滚 MCP 工具实现。
 *
 * 严格复用 `novel/chapter` 的纯函数检测与多目标护栏，绝不发起内部 LLM 调用，
 * 且回滚仅写入 `.qm-drafts/` 待审区（Draft-first）。
 */

import {
  buildL9DebtTargetedDirective,
  computeSixDimL9Snapshot,
  detectL9StructuralSignals,
  evaluateL9CandidateAcceptance,
  readDraftChapterNumber,
} from "@/lib/novel/chapter"
import type { ChapterDraft, NovelSessionStatus } from "@/lib/novel/control-plane"
import { createDefaultTrackBMultiObjectivePolicy } from "@/lib/novel/kernel"
import { computeCheckpointDigest } from "@/lib/novel/pipeline"
import type { DimensionReviewResult, SixReviewDimensionKey } from "@/lib/novel/review/dimension-review-adapter"
import { logger, toErrorMessage } from "@/lib/utils"

import type { MechanicalGateAnyReport, MechanicalGateInput } from "./mechanical-gate"
import { selectChapter } from "./state-bridge-ops"
import { DRAFT_ID_PATTERN, MAX_MECHANICAL_GATE_TEXT_CHARS, type StateBridgeDeps } from "./state-bridge-types"

const SIX_DIM_KEYS: readonly SixReviewDimensionKey[] = [
  "consistency",
  "continuity",
  "character",
  "thrill",
  "pacing",
  "pull",
]

type DraftLister = (projectPath: string) => Promise<ChapterDraft[]>

export interface L9ToolDeps {
  listDrafts: DraftLister
  readDraft?: (projectPath: string, draftId: string) => Promise<ChapterDraft | null>
  listChapters: StateBridgeDeps["listChapters"]
  readFileText: StateBridgeDeps["readFileText"]
  loadStatus?: (projectPath: string) => Promise<NovelSessionStatus | null>
  loadCharacterNames?: (projectPath: string) => Promise<string[]>
  runMechanicalGate?: (input: MechanicalGateInput) => Promise<MechanicalGateAnyReport>
  writeChapterDraft?: StateBridgeDeps["writeChapterDraft"]
  writeRollbackDraft?: (
    projectPath: string,
    params: { chapterName: string; content: string; parentDraftId: string },
  ) => Promise<unknown>
}

async function resolveProjectCastNames(
  projectPath: string,
  explicit: unknown,
  deps: L9ToolDeps,
): Promise<{ names: string[]; source: "caller" | "auto_project_cast" | "none" }> {
  if (Array.isArray(explicit)) {
    const cleaned = explicit
      .filter((n): n is string => typeof n === "string" && n.trim().length > 0)
      .map((n) => n.trim())
    if (cleaned.length > 0) return { names: cleaned, source: "caller" }
  }
  try {
    if (deps.loadCharacterNames) {
      const loaded = await deps.loadCharacterNames(projectPath)
      const cleaned = [...new Set(loaded.map((n) => n.trim()).filter((n) => n.length >= 2))]
      return { names: cleaned, source: cleaned.length > 0 ? "auto_project_cast" : "none" }
    }
    const { listBindableNovelCharacters, loadCharacterStates } = await import("@/lib/novel/character")
    const [bindable, stateStore] = await Promise.all([
      listBindableNovelCharacters(projectPath).catch((err) => {
        logger.warn("mcp:l9-diagnose", "listBindableNovelCharacters fallback to empty", { error: toErrorMessage(err) })
        return [] as string[]
      }),
      loadCharacterStates(projectPath).catch((err) => {
        logger.warn("mcp:l9-diagnose", "loadCharacterStates fallback to empty", { error: toErrorMessage(err) })
        return { characters: [] as Array<{ characterName: string }> }
      }),
    ])
    const merged = [...new Set([
      ...bindable,
      ...stateStore.characters.map((c) => c.characterName),
    ].map((n) => n.trim()).filter((n) => n.length >= 2))]
    return { names: merged, source: merged.length > 0 ? "auto_project_cast" : "none" }
  } catch (err) {
    logger.warn("mcp:l9-diagnose", "auto cast name resolution failed, falling back to empty", {
      error: toErrorMessage(err),
    })
    return { names: [], source: "none" }
  }
}

function extractPersistedScoresFromStatus(
  status: NovelSessionStatus | null,
  draftId: string | undefined,
): Record<string, number> | undefined {
  if (!status || !draftId) return undefined
  const entry = status.external_draft_states?.[draftId]
  const raw =
    entry?.dimension_results
    ?? (status.draft?.draft_id === draftId ? status.dimension_results : undefined)
  if (!raw || typeof raw !== "object") return undefined
  const out: Record<string, number> = {}
  let count = 0
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (
        item
        && typeof item.dimensionKey === "string"
        && typeof item.score === "number"
        && Number.isFinite(item.score)
        && (SIX_DIM_KEYS as readonly string[]).includes(item.dimensionKey)
      ) {
        out[item.dimensionKey] = item.score
        count += 1
      }
    }
  } else {
    for (const key of SIX_DIM_KEYS) {
      const item = (raw as Record<string, { score?: unknown } | undefined>)[key]
      if (item && typeof item.score === "number" && Number.isFinite(item.score)) {
        out[key] = item.score
        count += 1
      }
    }
  }
  return count > 0 ? out : undefined
}

async function safeLoadStatusForL9(
  projectPath: string,
  deps: L9ToolDeps,
): Promise<NovelSessionStatus | null> {
  if (!deps.loadStatus) return null
  try {
    return await deps.loadStatus(projectPath)
  } catch (err) {
    logger.warn("mcp:l9-diagnose", "loadStatus fallback to null", { error: toErrorMessage(err) })
    return null
  }
}

function extractSlopPenalty(report: MechanicalGateAnyReport): number {
  if ("metricsSummary" in report && report.metricsSummary) {
    return report.metricsSummary.slopPenalty
  }
  if ("metrics" in report && report.metrics?.slop) {
    return report.metrics.slop.penalty
  }
  return 0
}

function parseDimensionResults(
  raw: unknown,
): Partial<Record<SixReviewDimensionKey, DimensionReviewResult>> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined
  const record = raw as Record<string, unknown>
  const out: Partial<Record<SixReviewDimensionKey, DimensionReviewResult>> = {}
  let count = 0
  for (const key of SIX_DIM_KEYS) {
    const val = record[key]
    if (typeof val === "number" && Number.isFinite(val)) {
      const score = Math.max(0, Math.min(10, val))
      out[key] = {
        dimensionKey: key,
        score,
        status: score >= 9 ? "pass" : score >= 7 ? "medium" : "high",
        summary: "",
        thinking: "",
        issues: [],
      }
      count += 1
    }
  }
  return count > 0 ? out : undefined
}

async function resolveDraftById(
  projectPath: string,
  draftId: string,
  deps: L9ToolDeps,
): Promise<ChapterDraft | null> {
  if (deps.readDraft) return deps.readDraft(projectPath, draftId)
  const drafts = await deps.listDrafts(projectPath)
  return drafts.find((d) => d.id === draftId) ?? null
}

async function resolveTargetProse(
  projectPath: string,
  params: Record<string, unknown>,
  deps: L9ToolDeps,
): Promise<{ text: string; target: Record<string, unknown>; chapterNumber?: number }> {
  const rawDraftId = typeof params.draftId === "string" && params.draftId.trim() ? params.draftId.trim() : null
  if (rawDraftId && !DRAFT_ID_PATTERN.test(rawDraftId)) {
    throw new Error(`review.l9_diagnose: 非法 draftId：${rawDraftId}`)
  }
  if (typeof params.text === "string" && params.text.trim()) {
    if (params.text.length > MAX_MECHANICAL_GATE_TEXT_CHARS) {
      throw new Error(`review.l9_diagnose: 文本长度超过上限 ${MAX_MECHANICAL_GATE_TEXT_CHARS}`)
    }
    let chapterNumber: number | undefined
    let draftChapterName: string | undefined
    if (rawDraftId) {
      try {
        const draft = await resolveDraftById(projectPath, rawDraftId, deps)
        if (draft) {
          draftChapterName = draft.chapterName
          chapterNumber = readDraftChapterNumber(draft.chapterName)
        }
      } catch (err) {
        logger.warn("mcp:l9-diagnose", "resolveDraftById for chapterNumber fallback failed", {
          draftId: rawDraftId,
          error: toErrorMessage(err),
        })
      }
    }
    return {
      text: params.text,
      ...(chapterNumber !== undefined ? { chapterNumber } : {}),
      target: rawDraftId
        ? { kind: "draft", draftId: rawDraftId, ...(draftChapterName ? { chapterName: draftChapterName } : {}) }
        : { kind: "text", chars: params.text.length },
    }
  }
  if (rawDraftId) {
    const draft = await resolveDraftById(projectPath, rawDraftId, deps)
    if (!draft) throw new Error(`review.l9_diagnose: 找不到草稿 ${rawDraftId}`)
    return {
      text: draft.content,
      chapterNumber: readDraftChapterNumber(draft.chapterName),
      target: { kind: "draft", draftId: draft.id, chapterName: draft.chapterName },
    }
  }
  if (typeof params.chapter === "string" && params.chapter.trim()) {
    const chapters = await deps.listChapters(projectPath)
    if (chapters.length === 0) throw new Error("review.l9_diagnose: 项目下没有正式章节")
    const selected = selectChapter(chapters, params.chapter.trim())
    const text = await deps.readFileText(selected.path)
    return {
      text,
      chapterNumber: selected.number,
      target: { kind: "chapter", name: selected.name, number: selected.number, path: selected.path },
    }
  }
  throw new Error("review.l9_diagnose: 必须提供 draftId / chapter / text 之一")
}

/**
 * 零 LLM Track L9 诊断：结构信号（轮唱/角色静默段/重复开头）+ 六维标尺快照 + 定向抬分指令。
 */
export async function runReviewL9Diagnose(
  projectPath: string,
  params: Record<string, unknown>,
  deps: L9ToolDeps,
): Promise<Record<string, unknown>> {
  const { text, target, chapterNumber } = await resolveTargetProse(projectPath, params, deps)
  const targetOverall =
    typeof params.targetOverall === "number" && Number.isFinite(params.targetOverall)
      ? Math.max(6.0, Math.min(10.0, params.targetOverall))
      : 9.0
  const round =
    typeof params.round === "number" && Number.isInteger(params.round)
      ? Math.max(1, Math.min(5, params.round))
      : 1

  const { names: characterNames, source: characterNamesSource } = await resolveProjectCastNames(
    projectPath,
    params.characterNames,
    deps,
  )

  const structuralDiagnosis = detectL9StructuralSignals(text, characterNames)
  let dimensionResults = parseDimensionResults(params.dimensionScores)
  let dimensionScoresSource: "caller" | "persisted_review" | "none" = dimensionResults ? "caller" : "none"
  const draftIdForLookup =
    typeof params.draftId === "string" && params.draftId.trim() ? params.draftId.trim() : undefined
  if (!dimensionResults && draftIdForLookup) {
    const persisted = extractPersistedScoresFromStatus(
      await safeLoadStatusForL9(projectPath, deps),
      draftIdForLookup,
    )
    if (persisted) {
      dimensionResults = parseDimensionResults(persisted)
      if (dimensionResults) dimensionScoresSource = "persisted_review"
    }
  }

  const snapshot = computeSixDimL9Snapshot(dimensionResults, targetOverall)
  const policy = createDefaultTrackBMultiObjectivePolicy()
  const useStructureSurgery = structuralDiagnosis.flags.length > 0
  const directive = buildL9DebtTargetedDirective({
    snapshot,
    targetOverall,
    round,
    maxRounds: 5,
    dimensionResults,
    policy,
    structuralDiagnosis,
    useStructureSurgery,
  })

  return {
    projectPath,
    target,
    ...(chapterNumber !== undefined ? { chapterNumber } : {}),
    targetOverall,
    round,
    characterNamesCount: characterNames.length,
    characterNamesSource,
    dimensionScoresSource,
    structuralDiagnosis,
    snapshot,
    directive,
    zeroLlm: true,
    trackPriority: "Consistency(P0) > Anti-AI(P1) > Quality(P2)",
  }
}

function mechanicalVerdictRank(verdict: string): number {
  if (verdict === "pass") return 2
  if (verdict === "warning") return 1
  return 0
}

function evaluateRollbackRegressionReasons(input: {
  baselineContent: string
  candidateContent: string
  beforeGate: MechanicalGateAnyReport
  afterGate: MechanicalGateAnyReport
  beforeScores: unknown
  afterScores: unknown
  knownProperNouns: string[]
}): { reasons: string[]; pendingSemanticReview: boolean } {
  const {
    baselineContent,
    candidateContent,
    beforeGate,
    afterGate,
    beforeScores,
    afterScores,
    knownProperNouns,
  } = input
  const reasons: string[] = []
  let pendingSemanticReview = false
  if (mechanicalVerdictRank(afterGate.verdict) < mechanicalVerdictRank(beforeGate.verdict)) {
    reasons.push(`机械门控退化（${beforeGate.verdict} -> ${afterGate.verdict}）`)
  }
  if (afterGate.summary.p0ErrorCount > beforeGate.summary.p0ErrorCount) {
    reasons.push(`P0 阻断错误增加（${beforeGate.summary.p0ErrorCount} -> ${afterGate.summary.p0ErrorCount}）`)
  }
  if (afterGate.summary.p1ErrorCount > beforeGate.summary.p1ErrorCount) {
    reasons.push(`P1 Anti-AI 错误增加（${beforeGate.summary.p1ErrorCount} -> ${afterGate.summary.p1ErrorCount}）`)
  }
  const beforeDim = parseDimensionResults(beforeScores)
  const afterDim = parseDimensionResults(afterScores)
  const prePolishSemanticallyReviewed = Boolean(beforeDim)
  const postPolishSemanticCompleted = Boolean(
    afterDim && (!beforeDim || Object.keys(afterDim).length >= Object.keys(beforeDim).length),
  )
  if (beforeDim || afterDim) {
    const decision = evaluateL9CandidateAcceptance({
      beforeText: baselineContent,
      afterText: candidateContent,
      beforeSnapshot: computeSixDimL9Snapshot(beforeDim, 9.0),
      afterSnapshot: computeSixDimL9Snapshot(afterDim, 9.0),
      beforeSlop: extractSlopPenalty(beforeGate),
      afterSlop: extractSlopPenalty(afterGate),
      policy: createDefaultTrackBMultiObjectivePolicy(),
      knownProperNouns,
      blockingCount: afterGate.summary.p0ErrorCount + afterGate.summary.p1ErrorCount,
      reviewParseFailed: false,
      prePolishSemanticallyReviewed,
      postPolishSemanticCompleted,
      requireMonotonicGain: true,
      allowPendingSemanticReview: true,
    })
    if (!decision.accept) {
      reasons.push(decision.reason)
    } else if (decision.pendingSemanticReview) {
      pendingSemanticReview = true
    }
  }
  return { reasons, pendingSemanticReview }
}

async function resolveValidatedRollbackPair(
  projectPath: string,
  params: Record<string, unknown>,
  deps: L9ToolDeps,
): Promise<{ candidate: ChapterDraft; baseline: ChapterDraft }> {
  const draftId = typeof params.draftId === "string" ? params.draftId.trim() : ""
  const expectedSha256 =
    typeof params.expectedSha256 === "string" ? params.expectedSha256.trim().toLowerCase() : ""
  if (!DRAFT_ID_PATTERN.test(draftId)) {
    throw new Error(`draft.rollback_if_regressed: 非法 draftId：${draftId}`)
  }
  const candidate = await resolveDraftById(projectPath, draftId, deps)
  if (!candidate) throw new Error(`draft.rollback_if_regressed: 找不到草稿 ${draftId}`)
  if (candidate.status !== "draft") {
    throw new Error(
      `DRAFT_NOT_MUTABLE: 草稿 ${draftId} 当前状态为 "${candidate.status}"（仅允许对 status === "draft" 的待审草稿执行回滚）`,
    )
  }
  const actualSha = (await computeCheckpointDigest(candidate.content)).toLowerCase()
  if (actualSha !== expectedSha256) {
    throw new Error(
      `DRAFT_SHA256_MISMATCH: 草稿 ${draftId} 内容已变更（期望 ${expectedSha256.slice(0, 12)}…，实际 ${actualSha.slice(0, 12)}…），请重新调用 draft.read 后再试`,
    )
  }
  const baselineId =
    typeof params.baselineDraftId === "string" && params.baselineDraftId.trim()
      ? params.baselineDraftId.trim()
      : (candidate.parentDraftId ?? "")
  if (!baselineId) {
    throw new Error(`draft.rollback_if_regressed: 草稿 ${draftId} 缺少 parentDraftId，请显式传入 baselineDraftId`)
  }
  const baseline = await resolveDraftById(projectPath, baselineId, deps)
  if (!baseline) throw new Error(`draft.rollback_if_regressed: 找不到基线草稿 ${baselineId}`)
  if (baseline.chapterName.trim() !== candidate.chapterName.trim()) {
    throw new Error(
      `ROLLBACK_CHAPTER_MISMATCH: 基线草稿 ${baseline.id}（「${baseline.chapterName}」）与候选草稿 ${candidate.id}（「${candidate.chapterName}」）章节不一致，拒绝跨章回滚`,
    )
  }
  return { candidate, baseline }
}

/**
 * 乐观锁守护的单调草稿回滚：对比候选稿与基线稿，若 P0/P1 或六维护栏退化（或 `force=true`），
 * 将基线正文以新草稿修订回写到 `.qm-drafts/`（Draft-first，绝不触碰正式章节）。
 */
export async function runDraftRollbackIfRegressed(
  projectPath: string,
  params: Record<string, unknown>,
  deps: L9ToolDeps,
): Promise<Record<string, unknown>> {
  const { candidate, baseline } = await resolveValidatedRollbackPair(projectPath, params, deps)
  const gateRunner =
    deps.runMechanicalGate
    ?? (async (input: MechanicalGateInput) => {
      const { runMechanicalGateForMcp } = await import("./mechanical-gate")
      return runMechanicalGateForMcp(input, { readFileText: deps.readFileText })
    })
  const chapterNumber = readDraftChapterNumber(candidate.chapterName)
  const [beforeGate, afterGate, castInfo, status] = await Promise.all([
    gateRunner({ projectPath, text: baseline.content, chapterNumber, detailLevel: "compact" }),
    gateRunner({ projectPath, text: candidate.content, chapterNumber, detailLevel: "compact" }),
    resolveProjectCastNames(projectPath, params.characterNames, deps),
    params.beforeScores === undefined || params.afterScores === undefined
      ? safeLoadStatusForL9(projectPath, deps)
      : Promise.resolve(null),
  ])
  const beforeScores =
    params.beforeScores ?? extractPersistedScoresFromStatus(status, baseline.id)
  const afterScores =
    params.afterScores ?? extractPersistedScoresFromStatus(status, candidate.id)
  const { reasons, pendingSemanticReview } = evaluateRollbackRegressionReasons({
    baselineContent: baseline.content,
    candidateContent: candidate.content,
    beforeGate,
    afterGate,
    beforeScores,
    afterScores,
    knownProperNouns: castInfo.names,
  })
  const force = params.force === true
  const regressed = reasons.length > 0
  if (!regressed && !force) {
    return {
      rolledBack: false,
      regressed: false,
      ...(pendingSemanticReview ? { pendingSemanticReview: true } : {}),
      candidateDraftId: candidate.id,
      baselineDraftId: baseline.id,
      beforeVerdict: beforeGate.verdict,
      afterVerdict: afterGate.verdict,
      reason: pendingSemanticReview
        ? "基线草稿已有六维审分，但候选草稿尚未完成语义复审且未检测到机械门控/专名退化，已保留候选草稿；请先完成语义复审并记录评分，或显式传 force=true 强制回滚。"
        : "未检测到门控或质量退化，保留当前候选草稿。",
    }
  }
  const written = deps.writeRollbackDraft
    ? await deps.writeRollbackDraft(projectPath, {
        chapterName: candidate.chapterName,
        content: baseline.content,
        parentDraftId: baseline.id,
      })
    : deps.writeChapterDraft
      ? await deps.writeChapterDraft(projectPath, {
          chapterName: candidate.chapterName,
          content: baseline.content,
          parentDraftId: baseline.id,
          source: "mcp_monotonic_rollback",
        })
      : (() => {
          throw new Error("draft.rollback_if_regressed: 缺少草稿写入依赖")
        })()
  return {
    rolledBack: true,
    regressed,
    forced: force && !regressed,
    candidateDraftId: candidate.id,
    baselineDraftId: baseline.id,
    beforeVerdict: beforeGate.verdict,
    afterVerdict: afterGate.verdict,
    reasons: regressed ? reasons : ["调用方显式指定 force=true 回滚至基线草稿"],
    restoredDraft: written,
    draftFirstNotice: "已将基线正文作为新待审修订写入 .qm-drafts/，绝不修改正式章节。",
  }
}
