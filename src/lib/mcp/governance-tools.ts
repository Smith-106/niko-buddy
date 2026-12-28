// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

/**
 * governance-tools.ts — Issues #63 / #64 / #65 新增 MCP 治理闭环工具处理器。
 *
 * 严格依赖与安全边界：
 * 1. 所有 novel 域导入仅通过 `@/lib/novel/<domain>` 顶层 barrel（ESLint `boundaries/dependencies` 强制）；
 * 2. `draft.archive`：严格零 LLM、零物理文件删除（原位标废 `status: "failed"` + `.qm-drafts/archive-audit.jsonl`），
 *    默认保护 `passed` (ready) 终稿不被误归档；
 * 3. `projection.rebuild_community_summary`：复用 `resolveNovelModel` 三层回退与 `generateCommunitySummaries`，
 *    并将结果原子落账 `.novel/projection-status.json` 清除 `community_summary` 失败告警；
 * 4. `proposals.list` / `proposals.resolve`：只通过 `accept-draft-with-ingest.ts` 单写手接口读写
 *    `.novel/post-accept-proposals.json`（保留已采纳训练规则）。
 */

import { fileExists, readFile, writeFileAtomic } from "@/commands/fs"
import { hasUsableLlm } from "@/lib/has-usable-llm"
import { loadGlobalNovelConfig, loadNovelConfig } from "@/lib/project-store"
import { mergeEntityAliases } from "@/lib/novel/canon"
import {
  appendStaleDraftArchiveAuditLog,
  archiveStaleChapterDrafts,
  discardChapterDraft,
  externalDraftTargetKey,
  getDraftGateStatus,
  listChapterDrafts,
  listPostAcceptProposals,
  listSnapshots,
  readChapterDraftById,
  readDraftChapterNumber,
  resolvePostAcceptProposals,
  retryFailedProjections,
  type ArchiveStaleDraftAuditRecord,
  type RetryFailedProjectionsDeps,
} from "@/lib/novel/chapter"
import type { ChapterDraft } from "@/lib/novel/control-plane"
import { getWikiStorePort } from "@/lib/novel/host-port"
import {
  emptyLedger,
  generateCommunitySummaries,
  loadProjectionStatusLedger,
  mergeProjectionLedgerDelta,
  recordProjectionStatus,
  type ProjectionAuditEntry,
  type ProjectionStatusLedger,
} from "@/lib/novel/memory"
import { listScopeFiles, resolveNovelModel } from "@/lib/novel/tools"
import { logger, toErrorMessage } from "@/lib/utils"
import type { EmbeddingConfig, LlmConfig, NovelConfig, ProviderConfigs } from "@/types/app-config"

export interface DraftArchiveDeps {
  listDrafts?: (projectPath: string) => Promise<ChapterDraft[]>
  readDraft?: (projectPath: string, draftId: string) => Promise<ChapterDraft | null>
  listChapters?: (projectPath: string) => Promise<Array<{ name: string; path: string }>>
  discardDraft?: typeof discardChapterDraft
  archiveStaleDrafts?: typeof archiveStaleChapterDrafts
  appendAuditLog?: typeof appendStaleDraftArchiveAuditLog
}

export interface RebuildConfigBundle {
  projectId?: string
  llmConfig: LlmConfig
  novelConfig: NovelConfig
  embeddingConfig?: EmbeddingConfig
  providerConfigs?: ProviderConfigs
  aiChatModel?: string
  defaultLlmModel?: string
}

export interface ProjectionRebuildDeps {
  getConfigs?: () => RebuildConfigBundle
  loadProjectNovelConfig?: typeof loadNovelConfig
  loadGlobalConfig?: typeof loadGlobalNovelConfig
  listSnapshots?: typeof listSnapshots
  generateCommunitySummaries?: typeof generateCommunitySummaries
  loadProjectionLedger?: typeof loadProjectionStatusLedger
  mergeProjectionDelta?: typeof mergeProjectionLedgerDelta
  clearUiError?: () => void
  setUiError?: (message: string) => void
}

const EMPTY_LLM_CONFIG: LlmConfig = {
  provider: "openai",
  apiKey: "",
  model: "",
  ollamaUrl: "",
  customEndpoint: "",
  maxContextSize: 32000,
}

async function warnFallback<T>(
  scope: string,
  label: string,
  promise: Promise<T>,
  fallback: T,
): Promise<T> {
  try {
    return await promise
  } catch (err) {
    logger.warn(scope, label, { error: toErrorMessage(err) })
    return fallback
  }
}

function parseIntInRange(raw: unknown, min: number, max: number): number | undefined {
  if (typeof raw !== "number" || !Number.isInteger(raw)) return undefined
  if (raw < min) return min
  if (raw > max) return max
  return raw
}

function parseOptionalChapterNumber(raw: unknown): number | undefined {
  return typeof raw === "number" && Number.isInteger(raw) && raw >= 1 ? raw : undefined
}

function parseExplicitDraftIds(params: Record<string, unknown>): string[] {
  const ids: string[] = []
  if (typeof params.draftId === "string" && params.draftId.trim()) {
    ids.push(params.draftId.trim())
  }
  if (Array.isArray(params.draftIds)) {
    for (const raw of params.draftIds) {
      if (typeof raw === "string" && raw.trim()) {
        ids.push(raw.trim())
      }
    }
  }
  return Array.from(new Set(ids))
}

function isProtectedReadyDraft(draft: ChapterDraft): boolean {
  if (draft.status !== "draft" || draft.partial === true) return false
  if (draft.adoptionGate?.status === "passed") return true
  if (draft.adoptionGate == null && draft.sourceConversationId === "manual") return true
  return getDraftGateStatus(draft) === "passed"
}

function extractFormalChapterNumbers(chapters: ReadonlyArray<{ name: string; path: string }>): Set<number> {
  const nums = new Set<number>()
  for (const ch of chapters) {
    const n = readDraftChapterNumber(ch.name) ?? readDraftChapterNumber(ch.path)
    if (n !== undefined && Number.isInteger(n) && n >= 1) {
      nums.add(n)
    }
  }
  return nums
}

function resolveTargetKeySafe(projectPath: string, chapterName: string): string {
  try {
    return externalDraftTargetKey(projectPath, chapterName)
  } catch (err) {
    logger.warn("mcp:draft.archive", "externalDraftTargetKey fallback", {
      chapterName,
      error: toErrorMessage(err),
    })
    return chapterName
  }
}

async function archiveExplicitDraftIds(
  projectPath: string,
  draftIds: readonly string[],
  force: boolean,
  readDraftFn: (projectPath: string, draftId: string) => Promise<ChapterDraft | null>,
  discardDraftFn: typeof discardChapterDraft,
): Promise<{
  archivedIds: string[]
  skipped: Array<{ draftId: string; reason: string }>
  auditRecords: ArchiveStaleDraftAuditRecord[]
}> {
  const archivedIds: string[] = []
  const skipped: Array<{ draftId: string; reason: string }> = []
  const auditRecords: ArchiveStaleDraftAuditRecord[] = []
  const nowIso = new Date().toISOString()

  for (const draftId of draftIds) {
    const draft = await readDraftFn(projectPath, draftId)
    if (!draft) {
      skipped.push({ draftId, reason: "not_found" })
      continue
    }
    if (draft.status !== "draft") {
      skipped.push({ draftId, reason: `already_${draft.status}` })
      continue
    }
    if (isProtectedReadyDraft(draft) && !force) {
      skipped.push({ draftId, reason: "protected_ready_draft (pass force=true to override)" })
      continue
    }
    await discardDraftFn(projectPath, draftId)
    archivedIds.push(draftId)
    auditRecords.push({
      timestamp: nowIso,
      draftId,
      chapterName: draft.chapterName,
      targetKey: resolveTargetKeySafe(projectPath, draft.chapterName),
      previousGateStatus: getDraftGateStatus(draft),
      reason: "manual_archive",
      actor: "mcp:draft.archive",
    })
  }
  return { archivedIds, skipped, auditRecords }
}

/**
 * `draft.archive`（Issue #63）：安全归档过期/废弃草稿（原位标记 `failed` + 审计日志，绝不物理删除文件）。
 */
export async function runDraftArchive(
  projectPath: string,
  params: Record<string, unknown>,
  depsOverrides?: DraftArchiveDeps,
): Promise<Record<string, unknown>> {
  const listDraftsFn = depsOverrides?.listDrafts ?? listChapterDrafts
  const readDraftFn = depsOverrides?.readDraft ?? readChapterDraftById
  const listChaptersFn = depsOverrides?.listChapters ?? ((pp) => listScopeFiles(pp, "chapters"))
  const discardDraftFn = depsOverrides?.discardDraft ?? discardChapterDraft
  const archiveStaleFn = depsOverrides?.archiveStaleDrafts ?? archiveStaleChapterDrafts
  const appendAuditFn = depsOverrides?.appendAuditLog ?? appendStaleDraftArchiveAuditLog

  const uniqueExplicitIds = parseExplicitDraftIds(params)
  const archiveStale = params.archiveStale === true
  if (uniqueExplicitIds.length === 0 && !archiveStale) {
    throw new Error("draft.archive 需要提供 draftId / draftIds，或传入 archiveStale: true 以批量归档陈旧草稿")
  }

  const explicitRes = await archiveExplicitDraftIds(
    projectPath,
    uniqueExplicitIds,
    params.force === true,
    readDraftFn,
    discardDraftFn,
  )
  const archivedIds = [...explicitRes.archivedIds]
  let auditLogPath =
    explicitRes.auditRecords.length > 0
      ? await appendAuditFn(projectPath, explicitRes.auditRecords, {
          fileExists,
          readFile,
          writeFileAtomic,
        })
      : undefined

  let staleReport: Record<string, unknown> | null = null
  if (archiveStale) {
    const chapters = await warnFallback(
      "mcp:draft.archive",
      "listChapters fallback",
      listChaptersFn(projectPath),
      [],
    )
    const report = await archiveStaleFn(projectPath, {
      keepLatestPerChapter: parseIntInRange(params.keepLatestPerChapter, 1, 5) ?? 1,
      formalChapterNumbers: extractFormalChapterNumbers(chapters),
      archiveUnreviewedForFormalChapters: params.archiveObsoleteForFormalChapters !== false,
      actor: "mcp:draft.archive",
    })
    for (const id of report.archivedIds) {
      if (!archivedIds.includes(id)) archivedIds.push(id)
    }
    auditLogPath ??= report.auditLogPath
    staleReport = {
      archivedCount: report.archivedIds.length,
      keptCount: report.keptIds.length,
      protectedReadyIds: report.protectedReadyIds,
      skippedCount: report.skippedIds.length,
    }
  }

  const remainingDrafts = await warnFallback(
    "mcp:draft.archive",
    "listDrafts fallback",
    listDraftsFn(projectPath),
    [],
  )
  return {
    ok: true,
    archivedCount: archivedIds.length,
    archivedIds,
    skipped: explicitRes.skipped,
    staleReport,
    remainingActiveDraftCount: remainingDrafts.filter((d) => d.status === "draft").length,
    totalDraftCount: remainingDrafts.length,
    auditLogPath: auditLogPath ?? null,
    physicalFilesDeleted: 0,
  }
}

function defaultRebuildConfigs(): RebuildConfigBundle {
  const s = getWikiStorePort().getState()
  return {
    projectId: s?.project?.id,
    llmConfig: s?.llmConfig ?? EMPTY_LLM_CONFIG,
    novelConfig: s?.novelConfig ?? ({} as NovelConfig),
    embeddingConfig: s?.embeddingConfig,
    providerConfigs: s?.providerConfigs,
    aiChatModel: s?.aiChatModel,
    defaultLlmModel: s?.defaultLlmModel,
  }
}

function selectSummaryRebuildModel(
  cfg: RebuildConfigBundle,
  diskNovelCfg: NovelConfig | null,
  globalNovelCfg: NovelConfig | null,
  modelOverride: string | undefined,
):
  | {
      ok: true
      selectedLlm: LlmConfig
      selectedSlot: "override" | "summary" | "extract"
      effectiveNovelConfig: NovelConfig
    }
  | { ok: false; payload: Record<string, unknown> } {
  const baseNovelConfig: NovelConfig = {
    ...(diskNovelCfg ?? cfg.novelConfig),
    ...(modelOverride ? { summaryModel: modelOverride } : {}),
  }
  const snapshotStore = {
    ...(cfg.providerConfigs ? { providerConfigs: cfg.providerConfigs } : {}),
    ...(cfg.aiChatModel !== undefined ? { aiChatModel: cfg.aiChatModel } : {}),
    ...(cfg.defaultLlmModel !== undefined ? { defaultLlmModel: cfg.defaultLlmModel } : {}),
    ...(globalNovelCfg ? { globalNovelConfig: globalNovelCfg } : {}),
  }
  const summaryLlm = resolveNovelModel(cfg.llmConfig, baseNovelConfig, "summary", snapshotStore)
  if (hasUsableLlm(summaryLlm)) {
    const effectiveNovelConfig =
      !baseNovelConfig.summaryModel?.trim() && summaryLlm.model
        ? { ...baseNovelConfig, summaryModel: summaryLlm.model }
        : baseNovelConfig
    return {
      ok: true,
      selectedLlm: summaryLlm,
      selectedSlot: modelOverride ? "override" : "summary",
      effectiveNovelConfig,
    }
  }

  const extractLlm = resolveNovelModel(cfg.llmConfig, baseNovelConfig, "extract", snapshotStore)
  if (hasUsableLlm(extractLlm)) {
    return {
      ok: true,
      selectedLlm: extractLlm,
      selectedSlot: "extract",
      effectiveNovelConfig: {
        ...baseNovelConfig,
        summaryModel: baseNovelConfig.extractModel?.trim() || globalNovelCfg?.extractModel?.trim() || extractLlm.model,
      },
    }
  }

  return {
    ok: false,
    payload: {
      ok: false,
      rebuilt: false,
      errorCode: "NO_USABLE_SUMMARY_MODEL",
      message:
        "未检测到可用的摘要或提取模型（已按项目配置 → 全局 novelConfig → AI 会话模型 → 默认模型回退检查），请先配置有效 Provider/API Key 或通过参数 model 指定有效模型。",
      resolvedSummaryModel: summaryLlm.model || null,
      resolvedExtractModel: extractLlm.model || null,
    },
  }
}

function collectFailedCommunitySummaryChapters(
  existingLedger: ProjectionStatusLedger,
  targetChapter: number,
): number[] {
  const chapters = new Set<number>([targetChapter])
  for (const [chKey, cellMap] of Object.entries(existingLedger.chapters ?? {})) {
    const chNum = Number(chKey)
    if (Number.isInteger(chNum) && chNum >= 1 && cellMap?.community_summary?.status === "failed") {
      chapters.add(chNum)
    }
  }
  return Array.from(chapters).sort((a, b) => a - b)
}

/**
 * `projection.rebuild_community_summary`（Issue #64）：使用三层模型回退重建社区摘要并回写投影账本。
 */
export async function runProjectionRebuildCommunitySummary(
  projectPath: string,
  params: Record<string, unknown>,
  depsOverrides?: ProjectionRebuildDeps,
): Promise<Record<string, unknown>> {
  const cfg = (depsOverrides?.getConfigs ?? defaultRebuildConfigs)()
  const loadProjectCfgFn = depsOverrides?.loadProjectNovelConfig ?? loadNovelConfig
  const loadGlobalCfgFn = depsOverrides?.loadGlobalConfig ?? loadGlobalNovelConfig
  const listSnapshotsFn = depsOverrides?.listSnapshots ?? listSnapshots
  const generateFn = depsOverrides?.generateCommunitySummaries ?? generateCommunitySummaries
  const loadLedgerFn = depsOverrides?.loadProjectionLedger ?? loadProjectionStatusLedger
  const mergeDeltaFn = depsOverrides?.mergeProjectionDelta ?? mergeProjectionLedgerDelta

  const [diskNovelCfg, globalNovelCfg, snapshots, existingLedger] = await Promise.all([
    warnFallback("mcp:projection.rebuild", "loadProjectNovelConfig fallback", loadProjectCfgFn(cfg.projectId, projectPath), null),
    warnFallback("mcp:projection.rebuild", "loadGlobalConfig fallback", loadGlobalCfgFn(), null),
    warnFallback("mcp:projection.rebuild", "listSnapshots fallback", listSnapshotsFn(projectPath), []),
    warnFallback("mcp:projection.rebuild", "loadProjectionLedger fallback", loadLedgerFn(projectPath), emptyLedger()),
  ])

  const modelOverride = typeof params.model === "string" && params.model.trim() ? params.model.trim() : undefined
  const modelSelection = selectSummaryRebuildModel(cfg, diskNovelCfg, globalNovelCfg, modelOverride)
  if (!modelSelection.ok) return modelSelection.payload

  const maxSnapshotChapter = snapshots.reduce((max, ch) => (ch > max ? ch : max), 0)
  const targetChapter = parseOptionalChapterNumber(params.chapterNumber) ?? Math.max(1, maxSnapshotChapter)
  const clearedChapters = collectFailedCommunitySummaryChapters(existingLedger, targetChapter)
  const startedAt = Date.now()

  try {
    let failureCause: unknown
    await generateFn(
      projectPath,
      modelSelection.selectedLlm,
      modelSelection.effectiveNovelConfig,
      cfg.embeddingConfig,
      (cause) => {
        failureCause ??= cause
      },
    )
    if (failureCause !== undefined) throw failureCause
  } catch (err) {
    const message = toErrorMessage(err)
    const durationMs = Date.now() - startedAt
    logger.warn("mcp:projection.rebuild_community_summary", "community summary rebuild failed", {
      projectPath,
      error: message,
    })
    const delta = recordProjectionStatus(emptyLedger(), targetChapter, "community_summary", "failed", message)
    const audit: ProjectionAuditEntry = {
      projection: "community_summary",
      chapter: targetChapter,
      status: "failed",
      durationMs,
      error: message,
      timestamp: new Date().toISOString(),
    }
    await warnFallback(
      "mcp:projection.rebuild",
      "mergeProjectionDelta failure record skipped",
      mergeDeltaFn(projectPath, { chapters: delta.chapters, auditTrail: [audit] }),
      new Set(),
    )
    depsOverrides?.setUiError?.(message)
    return {
      ok: false,
      rebuilt: false,
      targetChapter,
      selectedSlot: modelSelection.selectedSlot,
      resolvedModel: modelSelection.selectedLlm.model,
      durationMs,
      error: message,
    }
  }

  const durationMs = Date.now() - startedAt
  let delta = emptyLedger()
  for (const ch of clearedChapters) {
    delta = recordProjectionStatus(delta, ch, "community_summary", "committed")
  }
  const audit: ProjectionAuditEntry = {
    projection: "community_summary",
    chapter: targetChapter,
    status: "rebuild",
    durationMs,
    timestamp: new Date().toISOString(),
  }
  await mergeDeltaFn(projectPath, { chapters: delta.chapters, auditTrail: [audit] })
  if (depsOverrides?.clearUiError) {
    depsOverrides.clearUiError()
  } else {
    getWikiStorePort().getState()?.setCommunitySummaryError?.(null)
  }

  return {
    ok: true,
    rebuilt: true,
    targetChapter,
    clearedChapters,
    selectedSlot: modelSelection.selectedSlot,
    resolvedModel: modelSelection.selectedLlm.model,
    durationMs,
  }
}

/**
 * `proposals.list`（Issue #65）：零 LLM 只读列出 `.novel/post-accept-proposals.json` 积压提案。
 */
export async function runProposalsList(
  projectPath: string,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const statusRaw = typeof params.status === "string" ? params.status.trim() : "all"
  const status: "pending_review" | "reviewed" | "all" =
    statusRaw === "pending_review" || statusRaw === "reviewed" ? statusRaw : "all"
  const chapterNumber = parseOptionalChapterNumber(params.chapterNumber)
  const limit = parseIntInRange(params.limit, 1, 200) ?? 50

  const result = await listPostAcceptProposals(projectPath, {
    status,
    ...(chapterNumber !== undefined ? { chapterNumber } : {}),
    limit,
  })
  return { ok: true, ...result }
}

/**
 * `proposals.resolve`（Issue #65）：原子采纳 / 驳回 / 清理 `.novel/post-accept-proposals.json` 提案（单写手）。
 */
export async function runProposalsResolve(
  projectPath: string,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const actionRaw = typeof params.action === "string" ? params.action.trim() : ""
  if (actionRaw !== "accept" && actionRaw !== "reject" && actionRaw !== "prune") {
    throw new Error("proposals.resolve 的 action 必须为 accept、reject 或 prune")
  }
  const ids = Array.isArray(params.ids)
    ? params.ids.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    : undefined
  const acceptAllPending = params.acceptAllPending === true
  const rejectAllPending = params.rejectAllPending === true
  const keepLatestReviewed = parseIntInRange(params.keepLatestReviewed, 0, 200)
  const rejectionReason =
    typeof params.rejectionReason === "string" && params.rejectionReason.trim()
      ? params.rejectionReason.trim()
      : undefined

  const hasTargets = Boolean(ids && ids.length > 0) || acceptAllPending || rejectAllPending
  if (actionRaw !== "prune" && !hasTargets) {
    const bulkFlag = actionRaw === "accept" ? "acceptAllPending" : "rejectAllPending"
    throw new Error(`proposals.resolve(action="${actionRaw}") 需要提供 ids 数组，或显式设置 ${bulkFlag}: true`)
  }

  const result = await resolvePostAcceptProposals(projectPath, {
    action: actionRaw,
    ...(ids ? { ids } : {}),
    ...(acceptAllPending ? { acceptAllPending } : {}),
    ...(rejectAllPending ? { rejectAllPending } : {}),
    ...(keepLatestReviewed !== undefined ? { keepLatestReviewed } : {}),
    ...(rejectionReason ? { rejectionReason } : {}),
  })
  return { ok: true, ...result }
}

/**
 * `projection.retry_failed`（Issue #70）：按章号/投影类型精准重试 `.novel/projection-status.json` 中的失败投影单元。
 */
export async function runProjectionRetryFailed(
  projectPath: string,
  params: Record<string, unknown>,
  depsOverrides?: RetryFailedProjectionsDeps & {
    communitySummaryDeps?: ProjectionRebuildDeps
  },
): Promise<Record<string, unknown>> {
  const chapterNumber = parseOptionalChapterNumber(params.chapterNumber)
  const projection =
    typeof params.projection === "string" && params.projection.trim()
      ? params.projection.trim()
      : undefined
  const dryRun = params.dryRun === true

  const result = await retryFailedProjections(
    projectPath,
    {
      ...(chapterNumber !== undefined ? { chapterNumber } : {}),
      ...(projection ? { projection } : {}),
      dryRun,
      rebuildCommunitySummary: async (ch) => {
        const res = await runProjectionRebuildCommunitySummary(
          projectPath,
          { chapterNumber: ch },
          depsOverrides?.communitySummaryDeps,
        )
        return {
          ok: res.ok === true,
          rebuilt: res.rebuilt === true,
          ...(typeof res.error === "string" ? { error: res.error } : {}),
          ...(typeof res.errorCode === "string" ? { errorCode: res.errorCode } : {}),
          ...(typeof res.message === "string" ? { message: res.message } : {}),
        }
      },
    },
    depsOverrides,
  )
  return result as unknown as Record<string, unknown>
}

/**
 * `entity.merge_aliases`（Issue #72）：合并称谓分裂的同名实体页、登记项目级别称映射并自动同步 `wiki/index.md`。
 */
export async function runEntityMergeAliases(
  projectPath: string,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const canonicalName =
    typeof params.canonicalName === "string" ? params.canonicalName.trim() : ""
  const aliasNames = Array.isArray(params.aliasNames)
    ? params.aliasNames
        .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
        .map((v) => v.trim())
    : []
  const entityType =
    typeof params.entityType === "string" && params.entityType.trim()
      ? params.entityType.trim()
      : undefined
  const archiveAliasPages = params.archiveAliasPages !== false

  const res = await mergeEntityAliases(projectPath, {
    canonicalName,
    aliasNames,
    ...(entityType ? { entityType } : {}),
    archiveAliasPages,
  })
  getWikiStorePort().getState()?.bumpDataVersion?.()
  return res as unknown as Record<string, unknown>
}
