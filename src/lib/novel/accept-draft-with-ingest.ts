// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 采纳 + 记忆回填组合（chat 面板与主控草稿面板共用）
 *
 * 只负责「顺序 + 降级分类」，不复制任何判定：
 * 1. 先 accept（采纳是唯一不可逆门，失败直接抛，绝不降级成摄取失败）；
 * 2. autoIngestOnSave 未开 → skipped-config（不提示）；
 * 3. 提取模型不可用 → skipped-no-model；
 * 4. 正文落盘后，只有回填链完整才是 ok；部分完成或推迟的步骤单列原因。
 *
 * 采纳实现由调用方以 `accept` seam 注入——chat 用 commitAcceptedDeepChapterDraft
 * （含 emotion-ledger / promotion / 覆盖回滚），主控 drafts 页签经
 * `main-control-draft-actions.ts` 注入 `acceptChapterDraft`（与 ChapterDraftDock 同一实现）；
 * 本模块因此不会改写任何一条路径已验证的采纳语义。
 *
 * 跨入口共用同一份状态文案；各调用方决定如何显示正文采纳结果。
 */

import { verifyRebuildOutcome } from "./rebuild"
import type { LlmConfig, NovelConfig } from "@/types/app-config"
import type { AgentActivityEvent, AgentActivityKind } from "@/lib/agent/types"
import type { TFunction } from "i18next"
import i18n from "@/i18n"
import { createDirectory, readFile, writeFileAtomic } from "@/commands/fs"
import { getFileStem, normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import { recordModuleHit } from "./module-heat"
import { recordPipelineRunEvents, resolvePositiveChapterNumber } from "./pipeline-event-recorder"
import { withProjectLock } from "./novel-locks"
import type { Foreshadowing } from "./foreshadowing-tracker"
import type { IngestFailReason, IngestResult } from "./chapter-ingest"
import { ingestChapter, type IngestProjectionReceipt } from "./chapter-ingest"
import type {
  CanonDualWriteOutcome,
  IngestCommitReceipt,
  IngestSourceBinding,
} from "./chapter-ingest-commit"
import { defaultCanonDualWriteDeps } from "./canon-dual-write"
import { externalDraftTargetKey, readDraftChapterNumber } from "./draft-manager"
import { finalizeAcceptedChapter } from "./formal-writeback"
import { markExternalDraftAcceptedInStatus } from "./novel-session-status"
import { resolveNovelModel } from "./model-resolver"
import { resolveReviewModel } from "./review-model"
import { hasUsableLlm } from "@/lib/has-usable-llm"
import {
  analyzeEditImpact,
  buildBoundedReplanDraft,
  type BoundedReplanDraft,
  type EditImpactStores,
} from "./edit-impact-analyzer"
import {
  acceptPendingTrainingRule,
  assertSafeTrainingRulePayload,
  rejectPendingTrainingRule,
  runBlindContinuationTraining,
  type AcceptedLearnedTrainingRule,
  type BlindContinuationTrainingInput,
  type PendingTrainingRuleCandidate,
  type RejectedTrainingRuleCandidate,
} from "./continuation-training"
import { createLearnedTrainingRulePack, type RulePackDefinition } from "./rule-stack"

export type AcceptDraftIngestStatus = "ok" | "skipped-config" | "skipped-no-model" | "skipped-not-final" | "pending" | "partial" | "failed"
type MemoryIngestReason = IngestFailReason | "memory_incomplete" | "memory_pending" | "ingest_error"

interface MemoryIngestOutcome {
  ingest: AcceptDraftIngestStatus
  failReason?: MemoryIngestReason
  ledgerSaveFailed?: boolean
  factsStoreFailed?: boolean
  failedProjections?: readonly string[]
  committedProjections?: readonly string[]
  pendingProjections?: readonly string[]
  canonOutcome?: CanonDualWriteOutcome
}

export interface AcceptDraftAndIngestInput {
  projectPath: string
  /** 采纳后的正式章路径（ingest 读它，所以 accept 必须先完成落盘）。 */
  formalChapterPath: string
  /** 采纳实现（由调用方注入：chat = commitAcceptedDeepChapterDraft，主控 = main-control-draft-actions.ts 装配的 acceptChapterDraft seam）。 */
  accept: (formalChapterPath: string) => Promise<void>
  novelConfig: NovelConfig
  llmConfig: LlmConfig
  signal?: AbortSignal
  /** 外部草稿（`.qm-drafts/`）ID；提供时采纳后同步 `.novel/status.json` 并执行共享 `finalizeAcceptedChapter` 后处理。 */
  draftId?: string
  /** 目标章号（未传时从 `chapterName` 或正式章文件名推导）。 */
  chapterNumber?: number
  /** 草稿章节名（用于计算持久熔断键与状态描述）。 */
  chapterName?: string
  /** 调用方若已在 `accept` seam 内执行过 `finalizeAcceptedChapter`（如 `commitAcceptedDeepChapterDraft`）可置 true 跳过重复后处理。 */
  skipFinalize?: boolean
  /** MOD-03 可选：采纳前旧版或初稿正文（用于计算有界重规划草案与判官-人改吻合率）。 */
  previousContent?: string
  /** MOD-03 可选：本次审稿判官 findings（存在时在采纳后计算吻合率与 pending 候选规则草案）。 */
  reviewFindings?: readonly AgreementFindingInput[]
  /** MOD-03 可选：编辑影响图谱与下游章节清单（存在时经 buildBoundedReplanDraft 生成待审草案）。 */
  editImpactStores?: EditImpactStores
  /** MOD-03 可选：下游 stale 章节有界重规划上限（默认 5，范围 1–20）。 */
  maxReplanChapters?: number
  /** P1-1 可选：10 章盲续写训练输入（采纳后仅生成 pending 候选规则草案）。 */
  continuationTraining?: BlindContinuationTrainingInput
}

export interface AcceptDraftAndIngestResult extends MemoryIngestOutcome {
  formalChapterPath: string
  selfHeal?: IngestResult["selfHeal"]
  /**
   * 提取提交后的无正文源绑定；投影失败不抹去提交点证据。
   * 缺失 = 未绑定，不能读作 bound。
   */
  sourceBinding?: IngestSourceBinding
  /** 提取提交点的瞬时 receipt，不证明投影已完成。 */
  receipt?: IngestCommitReceipt
  projectionReceipt?: IngestProjectionReceipt
  /** MOD-03 Draft-first 下游有界重规划待审草案（仅当提供对比上下文时产出）。 */
  replanDraft?: BoundedReplanDraft
  /** MOD-03 判官与人改吻合率报告（仅当提供 reviewFindings 时产出）。 */
  judgeAgreement?: JudgeHumanAgreementReport
  /** MOD-03 Draft-first 待审写作规则草案（基于吻合率与未告警删改提炼，永不直写正式库）。 */
  candidateWritingRules?: CandidateWritingRulesDraft
  /** P1-1 Draft-first 盲续写训练待审规则候选（status === "pending"，人工确认前绝不激活）。 */
  continuationTrainingRules?: readonly PendingTrainingRuleCandidate[]
  /** MOD-16 / SPEC-A3 经 queryCanonFactsByEvidenceSpan 回读确认的原文溯源条数。 */
  evidenceReadBackCount?: number
}

/** 摄取状态 → 事件文案键（固定映射，不用模板字面量拼 key）。 */
const INGEST_ACTIVITY_STATUS_KEYS: Record<AcceptDraftIngestStatus, string> = {
  ok: "mainControl.draftIngestOk",
  "skipped-config": "mainControl.draftIngestSkippedConfig",
  "skipped-no-model": "mainControl.draftIngestSkippedNoModel",
  "skipped-not-final": "mainControl.draftIngestSkippedNotFinal",
  pending: "mainControl.draftIngestPending",
  partial: "mainControl.draftIngestIncomplete",
  failed: "mainControl.draftIngestFailed",
}

/** 摄取状态 → 事件类别（ok 是抽取结果；failed 是错误；两种 skip 是说明）。 */
const INGEST_ACTIVITY_KINDS: Record<AcceptDraftIngestStatus, AgentActivityKind> = {
  ok: "extract_result",
  "skipped-config": "analysis",
  "skipped-no-model": "analysis",
  "skipped-not-final": "analysis",
  pending: "analysis",
  partial: "analysis",
  failed: "error",
}

/** 普通回填按本次实际结果分类；这里不执行重建级的独立磁盘回读。 */
export function classifyMemoryIngest(result: IngestResult): MemoryIngestOutcome {
  const { ledgerSaveFailed, factsStoreFailed, failedProjections, committedProjections, pendingProjections, canonOutcome, receipt, projectionReceipt } = result
  const details = {
    ...(ledgerSaveFailed !== undefined && { ledgerSaveFailed }),
    ...(factsStoreFailed !== undefined && { factsStoreFailed }),
    ...(failedProjections !== undefined && { failedProjections }),
    ...(committedProjections !== undefined && { committedProjections }),
    ...(pendingProjections !== undefined && { pendingProjections }),
    ...(canonOutcome !== undefined && { canonOutcome }),
  }
  if (result.projectionError) return { ingest: "failed", failReason: "memory_incomplete", ...details }
  if (!result.snapshot) {
    return {
      ingest: result.failReason === "no_llm" ? "skipped-no-model" : result.failReason === "not_final" ? "skipped-not-final" : "failed",
      failReason: result.failReason,
    }
  }

  const hasProjectionReceipt = !!receipt && !!projectionReceipt
    && receipt.chapterNumber === result.snapshot.chapterNumber
    && receipt.snapshotRevisionAtExtractionCommit !== null
    && projectionReceipt.revision === receipt.snapshotRevisionAtExtractionCommit + 1
  const canonComplete = canonOutcome?.status === "completed"
    ? canonOutcome.report.queued === 0 && canonOutcome.report.reconcile.consistent
    : canonOutcome?.status === "skipped" && canonOutcome.reason === "no_facts"
  const incomplete = ledgerSaveFailed !== false
    || factsStoreFailed !== false
    || failedProjections?.length !== 0
    || pendingProjections === undefined
    || !committedProjections?.includes("sync_snapshot_to_memory")
    || !canonComplete
    || !hasProjectionReceipt
  if (incomplete) return { ingest: hasProjectionReceipt && committedProjections?.length ? "partial" : "failed", failReason: "memory_incomplete", ...details }
  if (pendingProjections?.length) return { ingest: "pending", failReason: "memory_pending", ...details }
  return { ingest: "ok", ...details }
}

/** Preserve pending and failed outcomes; a reported success requires independent receipt readback. */
export async function readBackMemoryIngest(
  projectPath: string,
  formalChapterPath: string,
  result: IngestResult,
): Promise<MemoryIngestOutcome> {
  const outcome = classifyMemoryIngest(result)
  if (outcome.ingest !== "ok" || !result.snapshot) return outcome
  try {
    await verifyRebuildOutcome(normalizePath(projectPath), {
      path: formalChapterPath,
      chapterNumber: result.snapshot.chapterNumber,
    }, result)
    return outcome
  } catch (error) {
    logger.warn("Chapter Ingest", "Memory receipt readback failed", { error: toErrorMessage(error) })
    return { ...outcome, ingest: "partial", failReason: "memory_incomplete" }
  }
}

export function formatMemoryIngest(t: TFunction, result: MemoryIngestOutcome): string {
  if (result.failReason === "not_final") return t("mainControl.draftIngestSkippedNotFinal")
  const pending = result.pendingProjections?.length
    ? t("mainControl.draftIngestPending", { projections: result.pendingProjections.join(", ") })
    : ""
  if (result.failReason === "memory_pending") return pending
  if (result.failReason === "memory_incomplete") {
    const canon = result.canonOutcome
    const reasons = [
      result.failedProjections?.length
        ? t("mainControl.draftIngestProjectionFailures", { projections: result.failedProjections.join(", ") })
        : "",
      pending,
      result.ledgerSaveFailed ? t("mainControl.draftIngestLedgerFailed") : "",
      result.factsStoreFailed ? t("mainControl.draftIngestFactsFailed") : "",
      canon?.status === "failed" ? t("mainControl.draftIngestCanonFailed") : "",
      canon?.status === "completed" && (canon.report.queued > 0 || !canon.report.reconcile.consistent)
        ? t("mainControl.draftIngestCanonUnreconciled", { queued: canon.report.queued })
        : "",
    ].filter(Boolean)
    return t("mainControl.draftIngestIncomplete", {
      reason: reasons.join(" · ") || t("mainControl.draftIngestMissingEvidence"),
    })
  }
  if (result.failReason === "ingest_error") return t("mainControl.draftIngestUnexpectedError")
  return t(INGEST_ACTIVITY_STATUS_KEYS[result.ingest], { reason: result.failReason ?? "" })
}

/** 格式化采纳后分析与原文溯源摘要段（无数据时返回空串）。 */
export function formatPostAcceptAnalysisSummary(
  t: TFunction,
  result: AcceptDraftAndIngestResult,
): string {
  const segments: string[] = []
  const replanCount = result.replanDraft?.items.length ?? 0
  if (replanCount > 0) {
    segments.push(
      t("mainControl.postAcceptReplanDraft", {
        count: replanCount,
        defaultValue: `已生成 ${replanCount} 章重规划草案（待审）`,
      }),
    )
  }
  const ruleCount = result.candidateWritingRules?.rules.length ?? 0
  if (ruleCount > 0) {
    segments.push(
      t("mainControl.postAcceptCandidateRules", {
        count: ruleCount,
        defaultValue: `已提炼 ${ruleCount} 条候选写作规则（待审）`,
      }),
    )
  }
  const trainingCount = result.continuationTrainingRules?.length ?? 0
  if (trainingCount > 0) {
    segments.push(
      t("mainControl.postAcceptTrainingRules", {
        count: trainingCount,
        defaultValue: `已提炼 ${trainingCount} 条续写训练规则（待审）`,
      }),
    )
  }
  if (typeof result.evidenceReadBackCount === "number" && result.evidenceReadBackCount > 0) {
    segments.push(
      t("mainControl.postAcceptEvidenceReadBack", {
        count: result.evidenceReadBackCount,
        defaultValue: `已回读确认 ${result.evidenceReadBackCount} 条正史原文溯源`,
      }),
    )
  }
  return segments.join(" · ")
}

/** 格式化「采纳正式章 + 记忆回填 + 采纳后分析」共享状态提示。 */
export function formatDraftAdoptNote(
  t: TFunction,
  result: AcceptDraftAndIngestResult,
  formalChapterPath?: string,
): string {
  const base = `${t("mainControl.draftAcceptDone", { path: formalChapterPath ?? result.formalChapterPath })} · ${formatMemoryIngest(t, result)}`
  const postSummary = formatPostAcceptAnalysisSummary(t, result)
  return postSummary ? `${base} · ${postSummary}` : base
}

/**
 * 摄取结果 → 阶段事件（RV-002 ②，与深章阶段产出走同一条 activities 通道）。
 *
 * 纯映射：不改 ingest 语义（顺序/降级分类仍由 acceptDraftAndIngest 决定），只把已有结果
 * 转成一条可展示事件。标题与状态文案全部走 i18n 键，不硬编码中文。
 */
export function buildIngestActivity(
  result: AcceptDraftAndIngestResult,
  timestamp: number = Date.now(),
): AgentActivityEvent {
  const t = i18n.t.bind(i18n)
  const status = formatMemoryIngest(t, result)
  const postSummary = formatPostAcceptAnalysisSummary(t, result)
  return {
    id: `memory_ingest:${timestamp}`,
    stageId: "memory_ingest",
    kind: INGEST_ACTIVITY_KINDS[result.ingest],
    title: t("mainControl.activityIngestTitle"),
    content: postSummary
      ? `${status} · ${result.formalChapterPath} · ${postSummary}`
      : `${status} · ${result.formalChapterPath}`,
    timestamp,
  }
}

async function safeReadJson<T>(filePath: string): Promise<T | null> {
  try {
    const raw = await readFile(filePath)
    return JSON.parse(raw.replace(/^\uFEFF/, "")) as T
  } catch (err) {
    logger.warn("accept-draft-with-ingest", "safeReadJson failed (fallback null)", { filePath, error: toErrorMessage(err) })
    return null
  }
}

async function hydrateEditImpactStores(
  projectPath: string,
  provided?: EditImpactStores,
): Promise<EditImpactStores> {
  if (provided !== undefined) return provided
  const pp = normalizePath(projectPath)
  const [charData, fsData, subData, factsData, summaryData] = await Promise.all([
    safeReadJson<{ characters?: Array<{ id?: unknown; characterName?: unknown }> }>(`${pp}/.novel/character-states.json`),
    safeReadJson<{ items?: unknown[] }>(`${pp}/.novel/foreshadowing-tracker.json`),
    safeReadJson<{ items?: Array<{ id?: unknown; title?: unknown }> }>(`${pp}/.novel/subplot-board.json`),
    safeReadJson<{ facts?: Array<{ id?: unknown; subject?: unknown; predicate?: unknown; object?: unknown; valid_at?: unknown; invalid_at?: unknown }> }>(`${pp}/.novel/facts.json`),
    safeReadJson<{ entries?: Array<{ chapter?: unknown; happened?: unknown; keyReveals?: unknown[]; stateChanges?: Array<{ entity?: unknown; change?: unknown }> }> }>(`${pp}/.novel/chapter-summaries.json`),
  ])
  const characters = Array.isArray(charData?.characters)
    ? charData.characters
        .filter((c) => c && typeof c.characterName === "string" && c.characterName.trim().length > 0)
        .map((c) => ({
          id: typeof c.id === "string" && c.id.trim().length > 0 ? c.id : (c.characterName as string),
          characterName: c.characterName as string,
        }))
    : undefined
  const foreshadows = Array.isArray(fsData?.items)
    ? fsData.items.filter((x): x is Foreshadowing => !!x && typeof (x as { name?: unknown }).name === "string")
    : undefined
  const subplots = Array.isArray(subData?.items)
    ? subData.items
        .filter((s) => s && typeof s.id === "string" && typeof s.title === "string")
        .map((s) => ({ id: s.id as string, title: s.title as string }))
    : undefined
  const canonEdges = Array.isArray(factsData?.facts)
    ? factsData.facts
        .filter((f) => f && typeof f.id === "string" && typeof f.subject === "string" && typeof f.predicate === "string" && typeof f.object === "string")
        .map((f) => ({
          id: f.id as string,
          source_id: f.subject as string,
          target_id: f.object as string,
          predicate: f.predicate as string,
          edge_kind: "world_fact" as const,
          ...(typeof f.valid_at === "number" ? { valid_at: f.valid_at } : {}),
          ...(typeof f.invalid_at === "number" ? { invalid_at: f.invalid_at } : {}),
        }))
    : undefined
  const downstreamChapters = Array.isArray(summaryData?.entries)
    ? summaryData.entries
        .filter((e) => e && typeof e.chapter === "number" && Number.isFinite(e.chapter))
        .map((e) => ({
          chapterNumber: e.chapter as number,
          title: `第${e.chapter}章`,
          summary: [
            typeof e.happened === "string" ? e.happened : "",
            ...(Array.isArray(e.keyReveals) ? e.keyReveals.filter((x): x is string => typeof x === "string") : []),
            ...(Array.isArray(e.stateChanges)
              ? e.stateChanges
                  .map((s) => (s && typeof s.entity === "string" && typeof s.change === "string" ? `${s.entity}:${s.change}` : ""))
                  .filter(Boolean)
              : []),
          ].filter(Boolean).join("\n"),
          entities: Array.isArray(e.stateChanges)
            ? e.stateChanges.map((s) => (s && typeof s.entity === "string" ? s.entity : "")).filter(Boolean)
            : [],
        }))
    : undefined
  return {
    ...(characters ? { characters } : {}),
    ...(foreshadows ? { foreshadows } : {}),
    ...(subplots ? { subplots } : {}),
    ...(canonEdges ? { canonEdges } : {}),
    ...(downstreamChapters ? { downstreamChapters } : {}),
  }
}

function toAgreementFindingInput(raw: unknown): AgreementFindingInput | null {
  if (!raw || typeof raw !== "object") return null
  const r = raw as Record<string, unknown>
  if (typeof r.message !== "string" || !r.message.trim()) return null
  return {
    message: r.message,
    ...(typeof r.severity === "string" ? { severity: r.severity } : {}),
    ...(typeof r.type === "string" ? { type: r.type } : {}),
    ...(typeof r.evidence === "string" ? { evidence: r.evidence } : {}),
    ...(typeof r.suggestion === "string" ? { suggestion: r.suggestion } : {}),
  }
}

async function hydrateReviewFindings(
  projectPath: string,
  provided?: readonly AgreementFindingInput[],
): Promise<readonly AgreementFindingInput[]> {
  if (provided !== undefined) return provided
  const pp = normalizePath(projectPath)
  const status = await safeReadJson<{
    review_results?: unknown[]
    decision_gates?: Record<string, { findings?: unknown[] } | undefined>
  }>(`${pp}/.novel/status.json`)
  if (!status || typeof status !== "object") return []
  const rawList: unknown[] = []
  if (Array.isArray(status.review_results)) rawList.push(...status.review_results)
  if (status.decision_gates && typeof status.decision_gates === "object") {
    for (const key of ["consistency", "anti_ai", "quality"]) {
      const gate = status.decision_gates[key]
      if (Array.isArray(gate?.findings)) rawList.push(...gate.findings)
    }
  }
  const seen = new Set<string>()
  const out: AgreementFindingInput[] = []
  for (const item of rawList) {
    const f = toAgreementFindingInput(item)
    if (!f) continue
    const sig = `${f.severity ?? ""}|${f.type ?? ""}|${f.message}|${f.evidence ?? ""}`
    if (seen.has(sig)) continue
    seen.add(sig)
    out.push(f)
  }
  return out
}

const POST_ACCEPT_PROPOSALS_CAP = 50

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

type PostAcceptAnalysisPayload = Pick<
  AcceptDraftAndIngestResult,
  "replanDraft" | "judgeAgreement" | "candidateWritingRules" | "continuationTrainingRules"
>

function hasExplicitPostAcceptInput(input: AcceptDraftAndIngestInput): boolean {
  return (
    input.previousContent !== undefined
    || input.editImpactStores !== undefined
    || (input.reviewFindings?.length ?? 0) > 0
    || (input.continuationTraining?.chapters.length ?? 0) > 0
  )
}

async function mutatePostAcceptProposals<T>(
  projectPath: string,
  mutator: (prevEntries: PostAcceptProposalEntry[]) => { nextEntries?: PostAcceptProposalEntry[]; result: T },
): Promise<T> {
  const pp = normalizePath(projectPath)
  const proposalsPath = `${pp}/.novel/post-accept-proposals.json`
  return withProjectLock(`post-accept-proposals:${pp}`, async () => {
    const existing = await safeReadJson<{ entries?: unknown[] }>(proposalsPath)
    const prevEntries = Array.isArray(existing?.entries) ? (existing.entries as PostAcceptProposalEntry[]) : []
    const { nextEntries, result } = mutator(prevEntries)
    if (nextEntries !== undefined) {
      await createDirectory(`${pp}/.novel`)
      await writeFileAtomic(
        proposalsPath,
        JSON.stringify({ schemaVersion: "post-accept-proposals/1.0", entries: nextEntries.slice(-POST_ACCEPT_PROPOSALS_CAP) }, null, 2),
      )
    }
    return result
  })
}

function computePostAcceptProposalSignature(raw: unknown): string | null {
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

async function persistPostAcceptProposals(
  input: AcceptDraftAndIngestInput,
  analysis: PostAcceptAnalysisPayload,
  chapterNumber?: number,
): Promise<void> {
  const hasReplan = (analysis.replanDraft?.items.length ?? 0) > 0
  const hasRules = (analysis.candidateWritingRules?.rules.length ?? 0) > 0
  const hasTrainingRules = (analysis.continuationTrainingRules?.length ?? 0) > 0
  if (!hasReplan && !hasRules && !hasTrainingRules) return
  try {
    await mutatePostAcceptProposals(input.projectPath, (prevEntries) => {
      const entry: PostAcceptProposalEntry = {
        id: `proposal:${Date.now()}:${chapterNumber ?? "ch"}`,
        status: "pending_review",
        draftOnly: true,
        createdAt: new Date().toISOString(),
        formalChapterPath: input.formalChapterPath,
        ...(chapterNumber !== undefined ? { chapterNumber } : {}),
        ...(hasTrainingRules
          ? {
              kind: hasReplan || hasRules ? "mixed_post_accept" : "continuation_training_rules",
              continuationTrainingRules: [...analysis.continuationTrainingRules!],
            }
          : {}),
        ...(analysis.replanDraft ? { replanDraft: analysis.replanDraft } : {}),
        ...(analysis.judgeAgreement ? { judgeAgreement: analysis.judgeAgreement } : {}),
        ...(analysis.candidateWritingRules ? { candidateWritingRules: analysis.candidateWritingRules } : {}),
      }
      const entrySig = computePostAcceptProposalSignature(entry)
      const dedupedPrev: PostAcceptProposalEntry[] = []
      const seenPrev = new Set<string>()
      for (let i = prevEntries.length - 1; i >= 0; i -= 1) {
        const prev = prevEntries[i]
        const sig = computePostAcceptProposalSignature(prev)
        if (sig !== null) {
          if (sig === entrySig || seenPrev.has(sig)) continue
          seenPrev.add(sig)
        }
        dedupedPrev.push(prev)
      }
      dedupedPrev.reverse()
      return { nextEntries: [...dedupedPrev, entry], result: undefined }
    })
  } catch (err) {
    logger.warn("Chapter Ingest", "Persist post-accept proposals failed (non-fatal)", {
      error: toErrorMessage(err),
    })
  }
}

async function runPostAcceptAnalysis(
  input: AcceptDraftAndIngestInput,
  effectivePrev: string | undefined,
  acceptedContent: string,
  contentReadFailed: boolean,
  chapterNumber?: number,
): Promise<PostAcceptAnalysisPayload> {
  const hasObservedRewrite = effectivePrev !== undefined && !contentReadFailed && effectivePrev !== acceptedContent
  if (contentReadFailed || (!hasExplicitPostAcceptInput(input) && !hasObservedRewrite)) return {}

  const [hydratedStores, hydratedFindings] = await Promise.all([
    hydrateEditImpactStores(input.projectPath, input.editImpactStores),
    hydrateReviewFindings(input.projectPath, input.reviewFindings),
  ])
  const analysis: PostAcceptAnalysisPayload = buildPostAcceptDraftAnalysis(
    {
      ...input,
      ...(effectivePrev !== undefined ? { previousContent: effectivePrev } : {}),
      editImpactStores: hydratedStores,
      reviewFindings: hydratedFindings,
    },
    acceptedContent,
    chapterNumber,
    input.previousContent !== undefined || input.editImpactStores !== undefined || hasObservedRewrite,
  )
  if (input.continuationTraining && input.continuationTraining.chapters.length > 0) {
    try {
      const trained = await runBlindContinuationTraining(input.continuationTraining)
      if (trained.candidates.length > 0) {
        analysis.continuationTrainingRules = trained.candidates
      }
    } catch (err) {
      logger.warn("Chapter Ingest", "Post-accept continuation training failed (non-fatal)", {
        error: toErrorMessage(err),
      })
    }
  }
  await persistPostAcceptProposals(input, analysis, chapterNumber)
  return analysis
}

/**
 * 采纳草稿并（按设置）回填记忆。
 *
 * 顺序不可交换：ingest 读的是正式章文件，accept 未落盘就摄取会读到旧内容。
 * accept 抛错原样上抛（调用方按「采纳失败」处理，而不是「摄取失败」）。
 */
async function emitAcceptIngestTelemetry(
  input: AcceptDraftAndIngestInput,
  startedAt: number,
  ingestStatus: AcceptDraftAndIngestResult["ingest"],
  chapterNum?: number,
): Promise<void> {
  const now = Date.now()
  const ms = Math.max(0, now - startedAt)
  const ok = ingestStatus !== "failed"
  const chapterNumber = chapterNum ?? resolvePositiveChapterNumber(input.formalChapterPath)
  recordModuleHit({ path: "src/lib/novel/accept-draft-with-ingest.ts", at: now, ok, ms, detail: `采纳正文 (${ingestStatus})` })
  const ranIngest = ingestStatus === "ok" || ingestStatus === "partial" || ingestStatus === "failed"
  if (ranIngest) {
    recordModuleHit({ path: "src/lib/novel/chapter-ingest.ts", at: now, ok, ms, detail: `摄取与回流 (${ingestStatus})` })
  }
  const ts = new Date(now).toISOString()
  const chapterField = chapterNumber !== undefined ? { chapterId: chapterNumber } : {}
  const formalRef = input.formalChapterPath.trim().slice(0, 256)
  const events = [
    { ts, kind: "accept" as const, actor: "user" as const, ...chapterField, evidenceRefs: formalRef ? [formalRef] : [], payload: { ingest: ingestStatus } },
    ...(ranIngest ? [{ ts, kind: "kb-rebuild" as const, actor: "system" as const, ...chapterField, payload: { stage: "reflow", ingest: ingestStatus } }] : []),
  ]
  await recordPipelineRunEvents(input.projectPath, events)
}

export async function acceptDraftAndIngest(
  input: AcceptDraftAndIngestInput,
): Promise<AcceptDraftAndIngestResult> {
  const startedAt = Date.now()
  let preAcceptContent: string | undefined
  if (input.previousContent === undefined) {
    try {
      preAcceptContent = await readFile(input.formalChapterPath)
    } catch (err) {
      logger.warn("accept-draft-with-ingest", "pre-accept readFile skipped (non-fatal)", { error: toErrorMessage(err) })
    }
  }
  await input.accept(input.formalChapterPath)

  const shouldSyncExternal = Boolean(input.draftId)
  const shouldFinalizeExternal = Boolean(input.draftId) && input.skipFinalize !== true
  const hasExplicitAnalysisInput = hasExplicitPostAcceptInput(input)
  let acceptedContent = ""
  let contentReadFailed = false
  if (shouldSyncExternal || shouldFinalizeExternal || hasExplicitAnalysisInput || preAcceptContent !== undefined) {
    try {
      acceptedContent = await readFile(input.formalChapterPath)
    } catch (readError) {
      contentReadFailed = true
      logger.warn("Chapter Ingest", "Failed to read accepted formal chapter content for post-accept sync", {
        formalChapterPath: input.formalChapterPath,
        error: toErrorMessage(readError),
      })
    }
  }
  const stem = getFileStem(normalizePath(input.formalChapterPath))
  const resolvedChapterNumber =
    input.chapterNumber
    ?? (input.chapterName ? readDraftChapterNumber(input.chapterName) : undefined)
    ?? readDraftChapterNumber(stem)
  const targetKey =
    input.chapterName
      ? externalDraftTargetKey(input.projectPath, input.chapterName)
      : resolvedChapterNumber !== undefined
        ? `chapter:${resolvedChapterNumber}`
        : undefined

  if (shouldSyncExternal) {
    try {
      await markExternalDraftAcceptedInStatus({
        projectPath: input.projectPath,
        draftId: input.draftId,
        formalChapterPath: input.formalChapterPath,
        chapterNumber: resolvedChapterNumber,
        chapterName: input.chapterName,
        targetKey,
        ...(contentReadFailed ? {} : { finalChapterContent: acceptedContent }),
      })
    } catch (statusError) {
      logger.warn("Novel Session", "External draft accept status sync failed (non-fatal)", {
        error: toErrorMessage(statusError),
      })
    }
  }

  const runFinalizeAfterAccept = async (fallbackChapterNumber?: number): Promise<void> => {
    if (!shouldFinalizeExternal || contentReadFailed) return
    const chapterNum = resolvedChapterNumber ?? fallbackChapterNumber
    if (chapterNum === undefined || !Number.isInteger(chapterNum) || chapterNum < 1) return
    await finalizeAcceptedChapter({
      projectPath: input.projectPath,
      chapterNumber: chapterNum,
      formalChapterPath: input.formalChapterPath,
      finalChapterContent: acceptedContent,
    })
  }

  const effectivePrev = input.previousContent ?? preAcceptContent
  const postAcceptAnalysis = await runPostAcceptAnalysis(
    input,
    effectivePrev,
    acceptedContent,
    contentReadFailed,
    resolvedChapterNumber,
  )

  if (input.novelConfig.autoIngestOnSave !== true) {
    await runFinalizeAfterAccept()
    await emitAcceptIngestTelemetry(input, startedAt, "skipped-config", resolvedChapterNumber)
    return { formalChapterPath: input.formalChapterPath, ingest: "skipped-config", ...postAcceptAnalysis }
  }

  try {
    const extract = resolveNovelModel(input.llmConfig, input.novelConfig, "extract")
    if (!hasUsableLlm(extract)) {
      await runFinalizeAfterAccept()
      await emitAcceptIngestTelemetry(input, startedAt, "skipped-no-model", resolvedChapterNumber)
      return { formalChapterPath: input.formalChapterPath, ingest: "skipped-no-model", ...postAcceptAnalysis }
    }
    const result = await ingestChapter(input.projectPath, input.formalChapterPath, resolveReviewModel(), input.signal, {
      canonDualWriteDeps: defaultCanonDualWriteDeps(),
      novelConfig: input.novelConfig,
      llmConfig: input.llmConfig,
    })
    const memory = await readBackMemoryIngest(input.projectPath, input.formalChapterPath, result)
    await runFinalizeAfterAccept(result.snapshot?.chapterNumber)
    await emitAcceptIngestTelemetry(input, startedAt, memory.ingest, resolvedChapterNumber ?? result.snapshot?.chapterNumber)
    return {
      formalChapterPath: input.formalChapterPath,
      ...memory,
      ...(result.selfHeal ? { selfHeal: result.selfHeal } : {}),
      ...(result.sourceBinding ? { sourceBinding: result.sourceBinding } : {}),
      ...(result.receipt ? { receipt: result.receipt } : {}),
      ...(result.projectionReceipt ? { projectionReceipt: result.projectionReceipt } : {}),
      ...(result.evidenceReadBackCount !== undefined ? { evidenceReadBackCount: result.evidenceReadBackCount } : {}),
      ...postAcceptAnalysis,
    }
  } catch (error) {
    logger.warn("Chapter Ingest", "Automatic memory ingest failed after adoption", { error: toErrorMessage(error) })
    await runFinalizeAfterAccept()
    await emitAcceptIngestTelemetry(input, startedAt, "failed", resolvedChapterNumber)
    return { formalChapterPath: input.formalChapterPath, ingest: "failed", failReason: "ingest_error", ...postAcceptAnalysis }
  }
}

function buildPostAcceptDraftAnalysis(
  input: AcceptDraftAndIngestInput,
  acceptedContent: string,
  chapterNumber?: number,
  runImpact = true,
): Pick<AcceptDraftAndIngestResult, "replanDraft" | "judgeAgreement" | "candidateWritingRules"> {
  try {
    const before = input.previousContent ?? acceptedContent
    const out: Pick<AcceptDraftAndIngestResult, "replanDraft" | "judgeAgreement" | "candidateWritingRules"> = {}
    if (runImpact && (input.previousContent !== undefined || input.editImpactStores !== undefined)) {
      const impact = analyzeEditImpact(
        {
          before,
          after: acceptedContent,
          ...(chapterNumber !== undefined ? { editedChapterNumber: chapterNumber } : {}),
        },
        input.editImpactStores ?? {},
      )
      out.replanDraft = buildBoundedReplanDraft(impact, {
        ...(input.maxReplanChapters !== undefined ? { maxChapters: input.maxReplanChapters } : {}),
      })
    }
    if (input.reviewFindings && input.reviewFindings.length > 0) {
      const judgeAgreement = computeJudgeHumanAgreement(input.reviewFindings, {
        before,
        after: acceptedContent,
        ...(chapterNumber !== undefined ? { chapterNumber } : {}),
      })
      out.judgeAgreement = judgeAgreement
      out.candidateWritingRules = extractCandidateWritingRulesFromAgreement(judgeAgreement, {
        ...(chapterNumber !== undefined ? { sourceChapter: chapterNumber } : {}),
      })
    }
    return out
  } catch (err) {
    logger.warn("Chapter Ingest", "Post-accept edit analysis failed (non-fatal)", { error: toErrorMessage(err) })
    return {}
  }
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

/**
 * 将盲续写训练提取的 `pending` 候选规则暂存至 `.novel/post-accept-proposals.json`（Draft-first 单写入口）。
 * 严禁直接写入正式规则库或注入未确认规则。
 */
export async function stagePendingTrainingRulesToProposals(
  projectPath: string,
  candidates: readonly PendingTrainingRuleCandidate[],
  meta?: { readonly formalChapterPath?: string; readonly chapterNumber?: number },
): Promise<number> {
  const staged: PendingTrainingRuleCandidate[] = candidates.map((candidate) => {
    if (candidate.status !== "pending") {
      throw new Error(`仅允许暂存 status="pending" 的训练规则（收到 ${String(candidate.status)}）`)
    }
    const clean = assertSafeTrainingRulePayload(candidate)
    return { ...candidate, pattern: clean.pattern, directive: clean.directive, status: "pending" }
  })
  if (staged.length === 0) return 0
  await mutatePostAcceptProposals(projectPath, (prevEntries) => ({
    nextEntries: [
      ...prevEntries,
      {
        id: `proposal:training:${Date.now()}:${meta?.chapterNumber ?? "batch"}`,
        status: "pending_review",
        draftOnly: true,
        createdAt: new Date().toISOString(),
        kind: "continuation_training_rules",
        ...(meta?.formalChapterPath ? { formalChapterPath: meta.formalChapterPath } : {}),
        ...(meta?.chapterNumber !== undefined ? { chapterNumber: meta.chapterNumber } : {}),
        continuationTrainingRules: staged,
      },
    ],
    result: staged.length,
  }))
  return staged.length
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

/**
 * 人工审阅 `.novel/post-accept-proposals.json` 中的待审训练规则并转换已采纳项为 `RulePackDefinition`。
 */
export async function reviewTrainingRulesInProposals(
  projectPath: string,
  decisions: { readonly acceptIds?: readonly string[]; readonly rejectIds?: readonly string[]; readonly rejectionReason?: string },
): Promise<{
  readonly acceptedRules: readonly AcceptedLearnedTrainingRule[]
  readonly rejectedIds: readonly string[]
  readonly pendingCount: number
  readonly rulePack: RulePackDefinition
}> {
  const acceptSet = new Set(decisions.acceptIds ?? [])
  const rejectSet = new Set(decisions.rejectIds ?? [])
  return mutatePostAcceptProposals(projectPath, (prevEntries) => {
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
  })
}

/**
 * 从 `.novel/post-accept-proposals.json` 加载全部人工已采纳（status === "accepted"）的学习规则为 `RulePackDefinition`。
 * 严禁将 pending/rejected 或越级篡改条目放行进入活跃 RuleStack。
 */
export async function loadAcceptedTrainingRulePackFromProposals(projectPath: string): Promise<RulePackDefinition> {
  const pp = normalizePath(projectPath)
  const stored = await safeReadJson<{ entries?: PostAcceptProposalEntry[] }>(`${pp}/.novel/post-accept-proposals.json`)
  const entries = Array.isArray(stored?.entries) ? stored.entries : []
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
