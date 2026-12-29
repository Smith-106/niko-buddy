// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 主控总管家 Wave 2 · 审改、影响面与整书批处理域总管（`review_impact_studio`）。
 *
 * 接管视图：
 * - `reviewCenter`（整书质量门预检 / 逐章批处理返修草稿，严格 Draft-first，永不自动采纳正文）
 * - `revisionImpact`（改稿波及面预测 + 受影响下游章节标脏与有界重规划草稿）
 * - `followUpCenter`（门控阻塞队列、最近门控证据与未闭环草稿返修队列）
 * - `lint`（记忆中心快照完整度扫库、正式章欠提检测与后台扫库作业）
 * - `antiAiRules`（去 AI 味技能库规则列表、编辑、默认设置、启停与确认式删除）
 *
 * 硬边界（永不突破）：
 * 1. Draft-first：绝不暴露或自动调用 `acceptBookOptimizationDrafts` / `acceptBatchDraft`；
 * 2. 门控优先级固定：`Consistency(P0) > Anti-AI(P1) > Quality(P2)`；
 * 3. `forceFresh: true`（清空既有续跑批次）与 `delete_anti_ai_rule` 永久走 `hard_confirm`。
 */

import { listDirectory, readFile } from "@/commands/fs"
import type { Tool } from "@/lib/agent/types"
import { normalizePath } from "@/lib/path-utils"
import { toErrorMessage } from "@/lib/utils"
import type { LlmConfig, MainControlAutonomyMode, NovelConfig } from "@/types/app-config"
import {
  createBookOptimizationPresetPolicy,
  listBookOptimizationDrafts,
  loadBookOptimizationState,
  normalizeBookOptimizationPolicy,
  runBookOptimization,
  runBookOptimizationPreflight,
  type BookOptimizationPolicy,
  type BookOptimizationPreset,
} from "../book-optimization"
import { queryCanonEdges, type CanonFact } from "../canon/canon-graph-client"
import type { RawCanonEdge } from "../canon/canon-wire-types"
import { loadCharacterStates } from "../character/character-state"
import { loadChapterSummaries } from "../chapter/chapter-summaries"
import { findChapterFileByNumber } from "../chapter/chapter-utils"
import { listSnapshots } from "../chapter/chapter-ingest-snapshot-io"
import { WEB_NOVEL_GENRES } from "../de-ai/de-ai-rules"
import {
  createBlankProjectDeAiSkill,
  deleteProjectDeAiSkill,
  getAllDeAiSkills,
  loadDeAiSkillConfig,
  resetBuiltInDeAiSkill,
  resolveAvailableDeAiSkills,
  saveDeAiSkillConfig,
  setDefaultDeAiSkill,
  setDeAiSkillEnabled,
  updateDeAiSkill,
} from "../de-ai/de-ai-skill-library"
import { readLatestGateRunGroup } from "../chapter/deep-chapter-gate-evidence"
import { listChapterDrafts } from "../chapter/draft-manager"
import { analyzeEditImpact, buildBoundedReplanDraft } from "../review/edit-impact-analyzer"
import { loadForeshadowingTracker } from "../planning/foreshadowing-tracker"
import { getOptionalWikiState } from "../host-port"
import {
  cancelStewardJob,
  getStewardJob,
  listStewardJobs,
  startStewardJob,
} from "./main-control-job-hub"
import { formatMainControlMcpOutput } from "./main-control-mcp-tools-shared"
import {
  DRAFT_STATUS_FILTER_VALUES,
  handleSurgicalDiffDraft,
  handleSurgicalListDrafts,
  handleSurgicalPatchDraft,
  handleSurgicalReadDraft,
  type SurgicalDraftDeps,
} from "./main-control-draft-surgical"
import {
  resolveStewardActionPermission,
  stewardCatchFallback,
  tryStewardBumpDataVersion,
  type StewardRiskTier,
} from "./main-control-steward-policy"
import { withProjectLock } from "../novel-locks"
import { loadNovelSessionStatus } from "../novel-session-status"
import { createFsRunEventLedgerStoreDeps, loadRunEventLedgerStore } from "../pipeline/run-event-ledger-store"
import {
  CorruptBatchDraftArtifactError,
  loadBatchDraftArtifact,
  scanFinalChapterBackfill,
  scanSnapshotBackfill,
} from "../memory/snapshot-scanner"
import { loadSubplotBoard } from "../planning/subplot-board"

export const REVIEW_IMPACT_STUDIO_ACTION_TIERS: Readonly<Record<string, StewardRiskTier>> =
  Object.freeze({
    analyze_revision_impact: "read",
    inspect_follow_up_queue: "read",
    inspect_memory_lint: "read",
    book_optimization_preflight: "read",
    list_book_optimization_drafts: "read",
    start_book_optimization_job: "routine_write",
    start_snapshot_scan_job: "routine_write",
    get_job_status: "read",
    cancel_job: "routine_write",
    list_anti_ai_rules: "read",
    update_anti_ai_rule: "routine_write",
    delete_anti_ai_rule: "hard_confirm",
    list_drafts: "read",
    read_draft: "read",
    diff_draft: "read",
    patch_draft: "routine_write",
  })

export interface ReviewImpactStudioOptions {
  autonomyMode?: MainControlAutonomyMode
  llmConfig?: LlmConfig
  novelConfig?: NovelConfig
  bumpDataVersion?: () => void
  runOptimization?: typeof runBookOptimization
  runPreflight?: typeof runBookOptimizationPreflight
  surgicalDraftDeps?: SurgicalDraftDeps
}

const LOG_SCOPE = "steward-review"

function asString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed ? trimmed : undefined
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value
  return undefined
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

function canonFactToRawEdge(fact: CanonFact): RawCanonEdge {
  return {
    id: fact.id,
    source_id: fact.sourceId,
    target_id: fact.targetId,
    predicate: fact.predicate,
    edge_kind: fact.edgeKind,
    valid_at: fact.validAt ?? null,
    invalid_at: fact.invalidAt ?? null,
    reference_time: fact.referenceTime ?? null,
    revealed_at: fact.revealedAt ?? null,
    confidence: fact.confidence ?? null,
    source_chapter: fact.sourceChapter ?? null,
    beat_label: fact.beatLabel ?? null,
    beat_hit: fact.beatHit ?? null,
    foreshadow_planted_at: fact.foreshadowPlantedAt ?? null,
    hook_type: fact.hookType ?? null,
    payoff_chapter: fact.payoffChapter ?? null,
    archived: fact.archived,
    modality: fact.modality ?? null,
    recorded_revision: fact.recordedRevision ?? null,
  }
}

function resolveBookOptimizationPolicyInput(params: Record<string, unknown>): BookOptimizationPolicy {
  const presetRaw = asString(params.preset)
  const basePreset: BookOptimizationPreset =
    presetRaw === "legacy_polish" || presetRaw === "serial_threshold_repair"
      ? presetRaw
      : "serial_threshold_repair"
  const presetPolicy = createBookOptimizationPresetPolicy(basePreset)
  const policyOverride = asRecord(params.policy) ?? {}
  return normalizeBookOptimizationPolicy({
    ...presetPolicy,
    ...policyOverride,
  } as Partial<BookOptimizationPolicy>)
}

function resolveRuntimeLlmConfig(options?: ReviewImpactStudioOptions): LlmConfig | null {
  if (options?.llmConfig) return options.llmConfig
  return getOptionalWikiState()?.llmConfig ?? null
}

function resolveRuntimeNovelConfig(options?: ReviewImpactStudioOptions): NovelConfig | undefined {
  if (options?.novelConfig) return options.novelConfig
  return getOptionalWikiState()?.novelConfig
}

function buildDownstreamChapterRefs(
  chapterSummariesStore: Awaited<ReturnType<typeof loadChapterSummaries>> | null,
  editedCh: number,
) {
  return (chapterSummariesStore?.entries ?? [])
    .filter((entry) => entry.chapter > editedCh)
    .map((entry) => ({
      chapterNumber: entry.chapter,
      summary: [entry.happened, ...entry.keyReveals, entry.endingHook].filter(Boolean).join("\n"),
      entities: [
        ...new Set(
          entry.stateChanges
            .map((sc) => sc.entity.trim())
            .filter((name) => name.length > 0 && name !== "?"),
        ),
      ],
    }))
}

function buildImpactEntityDisplayNames(
  characterStates: Awaited<ReturnType<typeof loadCharacterStates>> | null,
  foreshadowStore: Awaited<ReturnType<typeof loadForeshadowingTracker>> | null,
  subplotBoard: Awaited<ReturnType<typeof loadSubplotBoard>> | null,
): Record<string, string> {
  const entityDisplayNames: Record<string, string> = {}
  for (const c of characterStates?.characters ?? []) {
    entityDisplayNames[c.characterName] = c.characterName
    entityDisplayNames[`character:${c.characterName}`] = c.characterName
  }
  for (const f of foreshadowStore?.items ?? []) {
    entityDisplayNames[f.id] = f.name
    entityDisplayNames[`foreshadowing:${f.id}`] = f.name
  }
  for (const s of subplotBoard?.items ?? []) {
    entityDisplayNames[s.id] = s.title
    entityDisplayNames[`subplot:${s.id}`] = s.title
  }
  return entityDisplayNames
}

async function handleAnalyzeRevisionImpact(pp: string, params: Record<string, unknown>): Promise<string> {
  const after = typeof params.after === "string" ? params.after : undefined
  if (after === undefined) {
    return "错误：analyze_revision_impact 必须提供 after 候选文本。"
  }
  const chapterNumber = asNumber(params.chapterNumber)
  let before = typeof params.before === "string" ? params.before : undefined
  if (before === undefined) {
    if (chapterNumber === undefined || chapterNumber < 1) {
      return "错误：analyze_revision_impact 需提供 before 文本或有效 chapterNumber 以读取现有正文。"
    }
    const foundPath = await findChapterFileByNumber(pp, chapterNumber)
    if (!foundPath) {
      return `错误：未找到第 ${chapterNumber} 章正文文件。`
    }
    before = await readFile(foundPath)
  }

  const [canonFacts, foreshadowStore, subplotBoard, characterStates, chapterSummariesStore] = await Promise.all([
    stewardCatchFallback(LOG_SCOPE, "查询正典关系边", queryCanonEdges(pp, { archived: false }), [] as CanonFact[]),
    stewardCatchFallback(LOG_SCOPE, "读取伏笔账本", loadForeshadowingTracker(pp), null),
    stewardCatchFallback(LOG_SCOPE, "读取支线看板", loadSubplotBoard(pp), null),
    stewardCatchFallback(LOG_SCOPE, "读取角色状态", loadCharacterStates(pp), null),
    stewardCatchFallback(LOG_SCOPE, "读取章节摘要", loadChapterSummaries(pp), null),
  ])
  const changedTerms = Array.isArray(params.changedTerms)
    ? params.changedTerms.filter((t): t is string => typeof t === "string" && t.trim().length > 0)
    : undefined

  const downstreamChapters = buildDownstreamChapterRefs(chapterSummariesStore, chapterNumber ?? 0)
  const entityDisplayNames = buildImpactEntityDisplayNames(characterStates, foreshadowStore, subplotBoard)

  const impact = analyzeEditImpact(
    {
      before,
      after,
      ...(chapterNumber !== undefined ? { editedChapterNumber: chapterNumber } : {}),
    },
    {
      canonEdges: canonFacts.map(canonFactToRawEdge),
      foreshadows: foreshadowStore?.items ?? [],
      subplots: subplotBoard?.items.map((s) => ({ id: s.id, title: s.title })) ?? [],
      characters:
        characterStates?.characters.map((c) => ({
          id: c.characterName,
          characterName: c.characterName,
        })) ?? [],
      entityDisplayNames,
      downstreamChapters,
      ...(chapterNumber !== undefined ? { editedChapterNumber: chapterNumber } : {}),
      ...(changedTerms ? { changedTerms } : {}),
    },
  )
  const replanDraft = buildBoundedReplanDraft(impact)
  return formatMainControlMcpOutput({
    ok: true,
    action: "analyze_revision_impact",
    chapterNumber: chapterNumber ?? null,
    riskLevel: impact.riskLevel,
    affectedCount: impact.affectedEntities.length,
    affectedEntities: impact.affectedEntities.slice(0, 30),
    affectedForeshadowCount: impact.affectedForeshadows.length,
    affectedSubplotCount: impact.affectedSubplots.length,
    affectedCharacterCount: impact.affectedCharacters.length,
    staleChapters: impact.staleChapters.slice(0, 20),
    rationale: impact.rationale,
    replanDraft,
  })
}

async function handleInspectFollowUpQueue(pp: string): Promise<string> {
  const [status, drafts, optState, latestGate] = await Promise.all([
    stewardCatchFallback(LOG_SCOPE, "读取会话状态", loadNovelSessionStatus(pp), null),
    stewardCatchFallback(LOG_SCOPE, "列出章节草稿", listChapterDrafts(pp), []),
    stewardCatchFallback(LOG_SCOPE, "读取整书优化状态", loadBookOptimizationState(pp), null),
    stewardCatchFallback(
      LOG_SCOPE,
      "读取最近门控运行证据",
      loadRunEventLedgerStore(createFsRunEventLedgerStoreDeps(), pp).then((ledger) =>
        readLatestGateRunGroup(ledger),
      ),
      null,
    ),
  ])
  const blockingGates = (latestGate?.rows ?? []).filter((r) => r.status === "fail")
  const optSummary = optState
    ? {
        batchId: optState.batchId,
        phase: optState.phase,
        totalChapters: optState.queue.length,
        manualReviewChapters: Object.entries(optState.perChapter)
          .filter(([, c]) => c.status === "manual_review" || c.status === "failed")
          .map(([chKey, c]) => ({ chapterNumber: Number(chKey), status: c.status })),
        readyDraftChapters: Object.entries(optState.perChapter)
          .filter(([, c]) => c.status === "ready")
          .map(([chKey]) => Number(chKey)),
      }
    : null

  const activeDrafts = drafts.filter((d) => d.status !== "saved" && d.status !== "failed")
  return formatMainControlMcpOutput({
    ok: true,
    action: "inspect_follow_up_queue",
    gatePriorityRule: "Consistency(P0) > Anti-AI(P1) > Quality(P2)",
    lifecycleStatus: status?.status ?? null,
    checkpointStage: status?.current_task?.checkpoint_stage ?? null,
    latestGateRun: latestGate,
    blockingGateCount: blockingGates.length,
    blockingGates,
    pendingDraftCount: activeDrafts.length,
    totalDraftCount: drafts.length,
    pendingDrafts: activeDrafts.slice(0, 20).map((d) => ({
      id: d.id,
      chapterName: d.chapterName,
      status: d.status,
      createdAt: d.createdAt,
    })),
    bookOptimization: optSummary,
  })
}

async function scanOrphanStagedSnapshotsForLint(
  pp: string,
): Promise<Array<{ chapterNumber: number; path: string }>> {
  const root = normalizePath(pp).replace(/\/+$/, "")
  const stagingDir = `${root}/.novel/staging/snapshots`
  const [stagedEntries, committedChapters] = await Promise.all([
    stewardCatchFallback(LOG_SCOPE, "扫描暂存快照目录", listDirectory(stagingDir), []),
    stewardCatchFallback(LOG_SCOPE, "读取已提交快照章号", listSnapshots(pp), [] as number[]),
  ])
  if (stagedEntries.length === 0 || committedChapters.length === 0) return []
  const committedSet = new Set(committedChapters)
  const orphans: Array<{ chapterNumber: number; path: string }> = []
  for (const entry of stagedEntries) {
    if (entry.is_dir) continue
    const match = /^ch-(\d+)\.json$/.exec(entry.name)
    if (!match) continue
    const chapterNumber = Number.parseInt(match[1]!, 10)
    if (committedSet.has(chapterNumber)) {
      orphans.push({ chapterNumber, path: normalizePath(entry.path) })
    }
  }
  return orphans.sort((a, b) => a.chapterNumber - b.chapterNumber)
}

async function handleInspectMemoryLint(pp: string, params: Record<string, unknown>): Promise<string> {
  const chaptersFilter = Array.isArray(params.chapters)
    ? params.chapters.filter((n): n is number => typeof n === "number" && Number.isFinite(n))
    : undefined
  const [snapshotScan, finalChapterScan, characterStates, orphanStagedSnapshots] = await Promise.all([
    scanSnapshotBackfill(pp, chaptersFilter ? { chapters: chaptersFilter } : {}),
    scanFinalChapterBackfill(pp),
    stewardCatchFallback(LOG_SCOPE, "读取角色状态", loadCharacterStates(pp), null),
    scanOrphanStagedSnapshotsForLint(pp),
  ])
  const ghostDeathChapterWarnings = (characterStates?.characters ?? [])
    .filter((c) => c.isAlive === true && c.deathChapter != null)
    .map((c) => ({
      characterName: c.characterName,
      isAlive: c.isAlive,
      deathChapter: c.deathChapter,
      reason: "ghost_death_chapter",
      message: `角色「${c.characterName}」当前标记为存活（isAlive=true），但仍残留 deathChapter=${c.deathChapter}，建议保存刷新或重新提交快照以清除幽灵死亡标记。`,
    }))
  let batchDraftSummary: Record<string, unknown> | null = null
  try {
    const artifact = await loadBatchDraftArtifact(pp)
    if (artifact) {
      batchDraftSummary = {
        corrupt: false,
        totalQueued: artifact.queue.drafts.length,
        readyCount: artifact.queue.drafts.filter((i) => i.status === "ready").length,
        failedCount: artifact.queue.drafts.filter((i) => i.status === "failed").length,
      }
    }
  } catch (err) {
    if (err instanceof CorruptBatchDraftArtifactError) {
      batchDraftSummary = {
        corrupt: true,
        fingerprint: err.fingerprint,
        message: err.message,
      }
    } else {
      batchDraftSummary = { error: toErrorMessage(err) }
    }
  }

  const OPTIONAL_MODALITY_ONLY_FIELDS = new Set(["beliefFacts", "hypothesisFacts"])
  const extractMissingFields = (rec: { missingFields?: unknown; detail?: unknown } | null): string[] => {
    if (Array.isArray(rec?.missingFields)) {
      return rec.missingFields.filter((f): f is string => typeof f === "string" && f.trim().length > 0)
    }
    const detail = typeof rec?.detail === "string" ? rec.detail : ""
    const fieldMatch = /^missing:\s*(.+)$/.exec(detail.trim())
    return fieldMatch ? fieldMatch[1]!.split(",").map((s) => s.trim()).filter(Boolean) : []
  }
  const splitLintEntries = <T>(entries: readonly T[]) => {
    const blocking: T[] = []
    const advisories: T[] = []
    let optionalModalityOmittedCount = 0
    for (const item of entries) {
      const rec =
        item && typeof item === "object"
          ? (item as { reason?: unknown; missingFields?: unknown; detail?: unknown })
          : null
      if (rec?.reason !== "missing_optional_field") {
        blocking.push(item)
        continue
      }
      // Issue #81：若快照仅缺少可选模态三元组 beliefFacts / hypothesisFacts（本章无误信/假设时本就可省略），
      // 归入低噪计数 optionalModalityOmittedCount，不再刷屏污染 snapshotAdvisories。
      const missingList = extractMissingFields(rec)
      if (missingList.length > 0 && missingList.every((field) => OPTIONAL_MODALITY_ONLY_FIELDS.has(field))) {
        optionalModalityOmittedCount += 1
        continue
      }
      advisories.push(item)
    }
    return { blocking, advisories, optionalModalityOmittedCount }
  }
  const snapshotSplit = splitLintEntries(snapshotScan.pending)
  const finalChapterSplit = splitLintEntries(finalChapterScan.pending)

  return formatMainControlMcpOutput({
    ok: true,
    action: "inspect_memory_lint",
    snapshotTotal: snapshotScan.total,
    snapshotPendingCount: snapshotSplit.blocking.length,
    snapshotPending: snapshotSplit.blocking.slice(0, 30),
    snapshotAdvisoryCount: snapshotSplit.advisories.length,
    snapshotAdvisories: snapshotSplit.advisories.slice(0, 30),
    snapshotOptionalModalityOmittedCount: snapshotSplit.optionalModalityOmittedCount,
    snapshotErrors: snapshotScan.errors.slice(0, 10),
    finalChaptersTotal: finalChapterScan.total,
    finalChaptersPendingCount: finalChapterSplit.blocking.length,
    finalChaptersPending: finalChapterSplit.blocking.slice(0, 30),
    finalChaptersAdvisoryCount: finalChapterSplit.advisories.length,
    finalChaptersAdvisories: finalChapterSplit.advisories.slice(0, 30),
    finalChaptersOptionalModalityOmittedCount: finalChapterSplit.optionalModalityOmittedCount,
    ghostDeathChapterWarningCount: ghostDeathChapterWarnings.length,
    ghostDeathChapterWarnings: ghostDeathChapterWarnings.slice(0, 30),
    orphanStagedSnapshotCount: orphanStagedSnapshots.length,
    orphanStagedSnapshots: orphanStagedSnapshots.slice(0, 30),
    batchDraftArtifact: batchDraftSummary,
  })
}

async function handleBookOptPreflight(
  pp: string,
  params: Record<string, unknown>,
  options: ReviewImpactStudioOptions,
): Promise<string> {
  const policy = resolveBookOptimizationPolicyInput(params)
  const preflightFn = options.runPreflight ?? runBookOptimizationPreflight
  const report = await preflightFn(pp, policy)
  return formatMainControlMcpOutput({
    ok: true,
    action: "book_optimization_preflight",
    policy,
    totalChapters: report.totalChapters,
    flaggedChapters: report.flaggedChapters,
    missingSnapshotChapters: report.missingSnapshotChapters,
    openKbErrorCount: report.openKbErrorCount,
    openKbWarnCount: report.openKbWarnCount,
    longformHealthWarnings: report.longformHealthWarnings,
    candidates: report.items.slice(0, 30),
    draftOnly: true,
    manualAdoptRequired: true,
  })
}

async function handleListBookOptDrafts(pp: string): Promise<string> {
  const [state, drafts] = await Promise.all([
    stewardCatchFallback(LOG_SCOPE, "读取整书优化状态", loadBookOptimizationState(pp), null),
    stewardCatchFallback(LOG_SCOPE, "列出整书优化草稿", listBookOptimizationDrafts(pp), []),
  ])
  return formatMainControlMcpOutput({
    ok: true,
    action: "list_book_optimization_drafts",
    draftOnly: true,
    manualAdoptRequired: true,
    note: "草稿区候选稿须由作者在审查中心（reviewCenter）手动核对采纳，主控绝不自动回填正式正文。",
    state: state
      ? {
          batchId: state.batchId,
          phase: state.phase,
          updatedAt: state.updatedAt,
          queueLength: state.queue.length,
        }
      : null,
    draftCount: drafts.length,
    drafts: drafts.slice(0, 40).map((d) => ({
      chapterNumber: d.chapterNumber,
      title: d.title,
      batchId: d.batchId,
      status: d.status,
      retriesUsed: d.retriesUsed,
      beforeMedian: d.before.sixDimMedian ?? null,
      afterMedian: d.after.sixDimMedian ?? null,
      passed: d.after.overallPassed,
      createdAt: d.createdAt,
    })),
  })
}

function handleStartBookOptJob(
  pp: string,
  params: Record<string, unknown>,
  options: ReviewImpactStudioOptions,
): string {
  const llmConfig = resolveRuntimeLlmConfig(options)
  if (!llmConfig) {
    return "错误：未检测到可用模型配置（llmConfig），无法启动整书质量门优化后台作业。"
  }
  const policy = resolveBookOptimizationPolicyInput(params)
  const forceFresh = asBoolean(params.forceFresh) ?? false
  const novelConfig = resolveRuntimeNovelConfig(options)
  const runOptFn = options.runOptimization ?? runBookOptimization
  const job = startStewardJob({
    kind: "book_optimization",
    title: `整书质量门优化（${policy.preset === "legacy_polish" ? "旧书抛光" : "阈值返修"}）`,
    projectPath: pp,
    targetView: "reviewCenter",
    progressTotal: 100,
    progressLabel: "正在执行整书预检与排队…",
    run: async ({ signal, updateProgress }) => {
      const summary = await runOptFn(pp, {
        policy,
        llmConfig,
        novelConfig,
        forceFresh,
        signal,
        onProgress: (progress) => {
          updateProgress({
            progressCurrent: progress.done,
            progressTotal: Math.max(1, progress.total),
            progressLabel: progress.current
              ? `第 ${progress.current.chapterNumber} 章：${progress.current.message ?? progress.current.status}`
              : `已完成 ${progress.done}/${progress.total}`,
          })
        },
      })
      tryStewardBumpDataVersion(LOG_SCOPE, options.bumpDataVersion)
      return {
        summary: `批次 ${summary.batchId} 完成：通过 ${summary.passed}、待采纳草稿 ${summary.ready}、人工复核 ${summary.manualReview}、失败 ${summary.failed.length}`,
        result: {
          batchId: summary.batchId,
          phase: summary.phase,
          total: summary.total,
          passed: summary.passed,
          ready: summary.ready,
          manualReview: summary.manualReview,
          failedCount: summary.failed.length,
          skipped: summary.skipped,
          draftOnly: true,
          manualAdoptRequired: true,
        },
      }
    },
  })
  return formatMainControlMcpOutput({
    ok: true,
    action: "start_book_optimization_job",
    started: true,
    job,
    draftOnly: true,
    manualAdoptRequired: true,
    tip: "可使用 review_impact_studio(action='get_job_status', jobId) 轮询进度，或在主控页后台作业栏查看与取消。",
  })
}

function handleStartSnapshotScanJob(pp: string, params: Record<string, unknown>): string {
  const chaptersFilter = Array.isArray(params.chapters)
    ? params.chapters.filter((n): n is number => typeof n === "number" && Number.isFinite(n))
    : undefined
  const job = startStewardJob({
    kind: "snapshot_scan",
    title: "记忆中心快照与欠提全库扫描",
    projectPath: pp,
    targetView: "reviewCenter",
    progressTotal: 100,
    progressLabel: "正在扫描快照字段完整度…",
    run: async ({ signal, updateProgress }) => {
      if (signal.aborted) throw new Error("用户取消扫描")
      updateProgress({ progressCurrent: 20, progressTotal: 100, progressLabel: "正在扫描快照字段完整度…" })
      const snapshotScan = await scanSnapshotBackfill(
        pp,
        chaptersFilter ? { chapters: chaptersFilter } : {},
      )
      if (signal.aborted) throw new Error("用户取消扫描")
      updateProgress({ progressCurrent: 70, progressTotal: 100, progressLabel: "正在扫描正式章节欠提缺口…" })
      const finalScan = await scanFinalChapterBackfill(pp)
      updateProgress({ progressCurrent: 100, progressTotal: 100, progressLabel: "扫描完成" })
      return {
        summary: `快照待补全 ${snapshotScan.pending.length}/${snapshotScan.total}，正式章欠提 ${finalScan.pending.length}/${finalScan.total}`,
        result: {
          snapshotTotal: snapshotScan.total,
          snapshotPendingCount: snapshotScan.pending.length,
          finalChaptersTotal: finalScan.total,
          finalChaptersPendingCount: finalScan.pending.length,
          errors: [...snapshotScan.errors, ...finalScan.errors].slice(0, 10),
        },
      }
    },
  })
  return formatMainControlMcpOutput({ ok: true, action: "start_snapshot_scan_job", started: true, job })
}

async function handleListAntiAiRules(pp: string): Promise<string> {
  const config = await loadDeAiSkillConfig(pp)
  const allSkills = getAllDeAiSkills(config)
  const available = resolveAvailableDeAiSkills(config)
  return formatMainControlMcpOutput({
    ok: true,
    action: "list_anti_ai_rules",
    defaultSkillId: config.defaultSkillId,
    disabledSkillIds: config.disabledSkillIds,
    availableCount: available.length,
    skills: allSkills.map((s) => ({
      id: s.id,
      name: s.name,
      source: s.source,
      enabled: !config.disabledSkillIds.includes(s.id),
      description: s.description,
      contentLength: s.content.length,
    })),
    builtInGenreBaselines: [...WEB_NOVEL_GENRES],
  })
}

async function handleUpdateAntiAiRule(
  pp: string,
  params: Record<string, unknown>,
  options: ReviewImpactStudioOptions,
): Promise<string> {
  const operation = asString(params.operation) ?? "update"
  const skillId = asString(params.skillId)
  const name = asString(params.name)
  const description = typeof params.description === "string" ? params.description : undefined
  const content = typeof params.content === "string" ? params.content : undefined
  const enabled = asBoolean(params.enabled)

  const updated = await withProjectLock(`de-ai-skills:${pp}`, async () => {
    const current = await loadDeAiSkillConfig(pp)
    let next = current
    let targetId = skillId ?? ""
    if (operation === "create") {
      const withBlank = createBlankProjectDeAiSkill(current)
      targetId = withBlank.projectSkills[0].id
      next = updateDeAiSkill(withBlank, targetId, {
        ...(name ? { name } : {}),
        ...(description !== undefined ? { description } : {}),
        ...(content !== undefined ? { content } : {}),
      })
    } else if (operation === "toggle") {
      if (!skillId || enabled === undefined) throw new Error("toggle 操作必须提供 skillId 和 boolean 类型的 enabled。")
      next = setDeAiSkillEnabled(current, skillId, enabled)
    } else if (operation === "set_default") {
      if (!skillId) throw new Error("set_default 操作必须提供 skillId。")
      next = setDefaultDeAiSkill(current, skillId)
    } else if (operation === "reset_builtin") {
      if (!skillId) throw new Error("reset_builtin 操作必须提供 skillId。")
      next = resetBuiltInDeAiSkill(current, skillId)
    } else if (operation === "delete") {
      if (!skillId) throw new Error("delete 操作必须提供 skillId。")
      next = deleteProjectDeAiSkill(current, skillId)
    } else {
      if (!skillId) throw new Error("update 操作必须提供 skillId。")
      next = updateDeAiSkill(current, skillId, {
        ...(name ? { name } : {}),
        ...(description !== undefined ? { description } : {}),
        ...(content !== undefined ? { content } : {}),
      })
    }
    await saveDeAiSkillConfig(pp, next)
    return { targetId: targetId || skillId || next.defaultSkillId, config: next }
  })
  tryStewardBumpDataVersion(LOG_SCOPE, options.bumpDataVersion)
  return formatMainControlMcpOutput({
    ok: true,
    action: "update_anti_ai_rule",
    operation,
    targetId: updated.targetId,
    defaultSkillId: updated.config.defaultSkillId,
    totalSkills: getAllDeAiSkills(updated.config).length,
  })
}

async function handleDeleteAntiAiRule(
  pp: string,
  params: Record<string, unknown>,
  options: ReviewImpactStudioOptions,
): Promise<string> {
  const skillId = asString(params.skillId)
  if (!skillId) return "错误：delete_anti_ai_rule 必须提供 skillId。"
  if (!skillId.startsWith("project:")) {
    return "错误：仅支持删除项目自定义去 AI 味技能（project:*）；内置技能请使用 update_anti_ai_rule(operation='reset_builtin')。"
  }
  const next = await withProjectLock(`de-ai-skills:${pp}`, async () => {
    const current = await loadDeAiSkillConfig(pp)
    const updated = deleteProjectDeAiSkill(current, skillId)
    await saveDeAiSkillConfig(pp, updated)
    return updated
  })
  tryStewardBumpDataVersion(LOG_SCOPE, options.bumpDataVersion)
  return formatMainControlMcpOutput({
    ok: true,
    action: "delete_anti_ai_rule",
    deletedSkillId: skillId,
    defaultSkillId: next.defaultSkillId,
    remainingProjectSkills: next.projectSkills.length,
  })
}

async function dispatchReviewImpactAction(
  pp: string,
  action: string,
  params: Record<string, unknown>,
  options: ReviewImpactStudioOptions,
): Promise<string> {
  switch (action) {
    case "analyze_revision_impact":
      return handleAnalyzeRevisionImpact(pp, params)
    case "inspect_follow_up_queue":
      return handleInspectFollowUpQueue(pp)
    case "inspect_memory_lint":
      return handleInspectMemoryLint(pp, params)
    case "book_optimization_preflight":
      return handleBookOptPreflight(pp, params, options)
    case "list_book_optimization_drafts":
      return handleListBookOptDrafts(pp)
    case "start_book_optimization_job":
      return handleStartBookOptJob(pp, params, options)
    case "start_snapshot_scan_job":
      return handleStartSnapshotScanJob(pp, params)
    case "get_job_status": {
      const jobId = asString(params.jobId)
      if (jobId) {
        const job = getStewardJob(jobId)
        return job ? formatMainControlMcpOutput({ ok: true, action, job }) : `错误：未找到后台作业 ${jobId}。`
      }
      const jobs = listStewardJobs(pp)
      return formatMainControlMcpOutput({ ok: true, action, total: jobs.length, jobs })
    }
    case "cancel_job": {
      const jobId = asString(params.jobId)
      if (!jobId) return "错误：cancel_job 必须提供 jobId。"
      const job = cancelStewardJob(jobId)
      return job ? formatMainControlMcpOutput({ ok: true, action, job }) : `错误：未找到后台作业 ${jobId}。`
    }
    case "list_anti_ai_rules":
      return handleListAntiAiRules(pp)
    case "update_anti_ai_rule":
      return handleUpdateAntiAiRule(pp, params, options)
    case "delete_anti_ai_rule":
      return handleDeleteAntiAiRule(pp, params, options)
    case "list_drafts":
      return handleSurgicalListDrafts(pp, params, options.surgicalDraftDeps)
    case "read_draft":
      return handleSurgicalReadDraft(pp, params, options.surgicalDraftDeps)
    case "diff_draft":
      return handleSurgicalDiffDraft(pp, params, options.surgicalDraftDeps)
    case "patch_draft": {
      const output = await handleSurgicalPatchDraft(pp, params, options.surgicalDraftDeps)
      tryStewardBumpDataVersion(LOG_SCOPE, options.bumpDataVersion)
      return output
    }
    default:
      return `错误：review_impact_studio 不支持的 action「${action || "(空)"}」。`
  }
}

export function createReviewImpactStudioTool(
  projectPath: string,
  options: ReviewImpactStudioOptions = {},
): Tool {
  const autonomyMode: MainControlAutonomyMode = options.autonomyMode ?? "standard"

  const resolveToolPermission = (params: Record<string, unknown>): "auto" | "confirm" => {
    const action = asString(params.action) ?? ""
    const operation = asString(params.operation)?.toLowerCase() ?? ""
    if (action === "start_book_optimization_job" && params.forceFresh === true) return "confirm"
    if (action === "update_anti_ai_rule" && operation === "delete") return "confirm"
    return resolveStewardActionPermission(REVIEW_IMPACT_STUDIO_ACTION_TIERS, params, autonomyMode)
  }

  return {
    name: "review_impact_studio",
    category: "action",
    permission: "confirm",
    resolvePermission: resolveToolPermission,
    description:
      "审改、改稿影响面、跟进队列、记忆中心扫库、整书质量门批处理（严格 Draft-first）与去 AI 味规则总管。覆盖 reviewCenter / revisionImpact / followUpCenter / lint / antiAiRules。永不自动采纳正式正文，所有整书返修结果仅落草稿区等待作者人工采纳。",
    parameters: {
      action: {
        type: "string",
        enum: Object.keys(REVIEW_IMPACT_STUDIO_ACTION_TIERS),
        description: "要执行的审改与批处理操作",
        required: true,
      },
      chapterNumber: { type: "integer", description: "章节号（改稿影响分析可选）" },
      before: {
        type: "string",
        description: "改稿前文本（analyze_revision_impact，可省略并用 chapterNumber 自动读取）",
      },
      after: { type: "string", description: "改稿后候选文本（analyze_revision_impact 必填）" },
      changedTerms: { type: "array", description: "额外关注的变更专有名词/设定词字符串数组" },
      preset: {
        type: "string",
        enum: ["legacy_polish", "serial_threshold_repair"],
        description: "整书质量门预设策略",
      },
      policy: {
        type: "object",
        description: "整书质量门自定义策略补丁（如 targetSixDimMedian、minDimScore、chapterScope 等）",
      },
      forceFresh: {
        type: "boolean",
        description: "整书优化是否忽略既有断点强开新批次（true 时强制人工确认）",
      },
      jobId: { type: "string", description: "后台作业 ID（get_job_status / cancel_job）" },
      chapters: { type: "array", description: "快照扫库限定章号数组" },
      skillId: { type: "string", description: "去 AI 味技能 ID" },
      operation: {
        type: "string",
        enum: ["create", "update", "toggle", "set_default", "reset_builtin", "delete"],
        description: "update_anti_ai_rule 子操作类型",
      },
      name: { type: "string", description: "去 AI 味技能名称" },
      description: { type: "string", description: "去 AI 味技能描述" },
      content: { type: "string", description: "去 AI 味技能规则正文" },
      enabled: { type: "boolean", description: "启用/停用标志" },
      draftId: { type: "string", description: "草稿 ID（read_draft / diff_draft / patch_draft 必填）" },
      againstDraftId: { type: "string", description: "可选对照草稿 ID（diff_draft，省略时与正式章比对）" },
      expectedSha256: { type: "string", description: "64 位草稿正文 SHA-256（patch_draft 并发校验必填）" },
      edits: { type: "array", description: "局部修订数组（patch_draft，每项为 find/replace 或 startLine/endLine/replacement）" },
      note: { type: "string", description: "可选修订备注（patch_draft）" },
      status: {
        type: "string",
        enum: [...DRAFT_STATUS_FILTER_VALUES],
        description: `草稿状态筛选（list_drafts：${DRAFT_STATUS_FILTER_VALUES.join(" / ")}）`,
      },
      offset: { type: "integer", description: "分页或起始行偏移（list_drafts / read_draft）" },
      limit: { type: "integer", description: "返回条数或行数上限（list_drafts / read_draft）" },
    },
    generatePreview: async (params) => {
      const action = typeof params.action === "string" ? params.action : "unknown"
      const target =
        asString(params.draftId) ??
        asString(params.skillId) ??
        asString(params.jobId) ??
        (asNumber(params.chapterNumber) !== undefined
          ? `第${params.chapterNumber}章`
          : asString(params.preset) ?? "")
      const perm = resolveToolPermission(params)
      return `【审改与批处理总管 · ${perm === "confirm" ? "需确认" : "自动执行"}】review_impact_studio.${action}${target ? ` (${target})` : ""}`
    },
    execute: async (params) => {
      const action = asString(params.action) ?? ""
      const pp = projectPath.trim()
      if (!pp) return "错误：缺少项目路径（projectPath）。"
      try {
        return await dispatchReviewImpactAction(pp, action, params, options)
      } catch (err) {
        return `错误：review_impact_studio(${action}) 执行失败 - ${toErrorMessage(err)}`
      }
    },
  }
}
