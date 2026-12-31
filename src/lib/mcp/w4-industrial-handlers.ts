// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * W4 工业化长篇写作 MCP 桥接处理器（Issue #212 Remaster Campaign & Title Sync + Issue #214 Commercial-Scale 5-Pack）。
 *
 * 严格遵循领域边界：仅经 `@/lib/novel/<domain>` 域 barrel 导入，禁止深路径导入与静默 catch。
 */

import { isTauri } from "@tauri-apps/api/core"
import { readFile } from "@/commands/fs"
import { createEmptyEntityAliasStore, loadBookRulesReadOnly, loadEntityAliases, type BookRules, type EntityAliasStore } from "@/lib/novel/canon"
import {
  applyChapterTitleSync,
  auditBookChapterTitles,
  auditChapterTitle,
  extractChapterNumber,
  previewChapterTitleSync,
  readFrontmatterTitle,
  type ApplyChapterTitleSyncInput,
  type ChapterTitleAuditInput,
  type ChapterTitleAuditOptions,
  type ChapterTitleAuditResult,
  type PreviewChapterTitleSyncInput,
} from "@/lib/novel/chapter"
import { loadCharacterStates, type CharacterStateStore } from "@/lib/novel/character"
import {
  advanceRemasterChapterStatus,
  loadRemasterCampaign,
  loadRemasterCampaignStore,
  queryRemasterQueue,
  upsertRemasterCampaign,
  type AdvanceRemasterChapterInput,
  type QueryRemasterQueueOptions,
  type RemasterChapterStatus,
  type UpsertRemasterCampaignInput,
} from "@/lib/novel/control-plane"
import { loadOutlineModel, type OutlineModel } from "@/lib/novel/director"
import {
  compileRetconPatchDispatchPlan,
  createRetconPlan,
  expandRetconTermsWithAliases,
  loadRetconPlans,
  resolveRetconTicket,
  type CreateRetconPlanInput,
  type ResolveRetconTicketInput,
  type RetconTicketStatus,
} from "@/lib/novel/governance"
import {
  linkGlobalAssetToProject,
  loadResourceLedger,
  promoteProjectAssetToGlobal,
  type AuthorGlobalAssetPayload,
  type ResourceLedgerStore,
} from "@/lib/novel/memory"
import {
  analyzePlatformTelemetryAttribution,
  auditMacroScaleInflation,
  importPlatformMetrics,
  loadPlatformMetrics,
  parsePlatformMetrics,
  type ImportPlatformMetricsOptions,
  type MacroScaleInflationInput,
  type MacroScaleInflationOptions,
  type PlatformAttributionOptions,
  type PlatformMetricsFormat,
  type PlatformTelemetrySource,
} from "@/lib/novel/review"
import { listScopeFiles } from "@/lib/novel/tools"
import { logger, toErrorMessage } from "@/lib/utils"

type LockedFactItem = NonNullable<UpsertRemasterCampaignInput["lockedDownstreamFacts"]>[number]
type LockedForeshadowingItem = NonNullable<UpsertRemasterCampaignInput["lockedResolvedForeshadowings"]>[number]
type AttributionFeature = NonNullable<Parameters<typeof analyzePlatformTelemetryAttribution>[1]>[number]
type AttributionTitleType = NonNullable<AttributionFeature["titleType"]>
type RetconChapterInput = NonNullable<CreateRetconPlanInput["chapters"]>[number]
type RetconCanonMeta = NonNullable<CreateRetconPlanInput["canonSupersedeMeta"]>
type RetconNewEdge = NonNullable<RetconCanonMeta["newEdges"]>[number]
type AuthorityTermEntry = Extract<AuthorGlobalAssetPayload, { category: "authority_dictionary" }>["data"]["terms"][number]
type WorldBibleEntry = Extract<AuthorGlobalAssetPayload, { category: "shared_world_bible" }>["data"]["entries"][number]

// ── 通用参数校验辅助 ────────────────────────────────────────────────────────

const isPlainRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v)

function optStr(payload: Record<string, unknown>, field: string, tool: string): string | undefined {
  const raw = payload[field]
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== "string" || !raw.trim()) throw new Error(`${tool}: \`${field}\` 必须是非空字符串`)
  return raw.trim()
}

function reqStr(payload: Record<string, unknown>, field: string, tool: string): string {
  const v = optStr(payload, field, tool)
  if (v === undefined) throw new Error(`${tool}: 缺少必填非空字符串参数 \`${field}\``)
  return v
}

function optBool(payload: Record<string, unknown>, field: string, tool: string): boolean | undefined {
  const raw = payload[field]
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== "boolean") throw new Error(`${tool}: \`${field}\` 必须是布尔值`)
  return raw
}

function optInt(payload: Record<string, unknown>, field: string, tool: string, min: number, max = 1_000_000): number | undefined {
  const raw = payload[field]
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < min || raw > max) {
    throw new Error(`${tool}: \`${field}\` 必须是 [${min}, ${max}] 内的整数`)
  }
  return raw
}

function optNum(payload: Record<string, unknown>, field: string, tool: string, min: number, max: number): number | undefined {
  const raw = payload[field]
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < min || raw > max) {
    throw new Error(`${tool}: \`${field}\` 必须是 [${min}, ${max}] 内的有限数字`)
  }
  return raw
}

function optStrArr(payload: Record<string, unknown>, field: string, tool: string): string[] | undefined {
  const raw = payload[field]
  if (raw === undefined || raw === null) return undefined
  if (!Array.isArray(raw)) throw new Error(`${tool}: \`${field}\` 必须是字符串数组`)
  return raw.map((item, i) => {
    if (typeof item !== "string" || !item.trim()) throw new Error(`${tool}: \`${field}[${i}]\` 必须是非空字符串`)
    return item.trim()
  })
}

function optStrMap(payload: Record<string, unknown>, field: string, tool: string): Record<string, string> | undefined {
  const raw = payload[field]
  if (raw === undefined || raw === null) return undefined
  if (!isPlainRecord(raw)) throw new Error(`${tool}: \`${field}\` 必须是字符串键值映射对象`)
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v !== "string" || !v.trim()) throw new Error(`${tool}: \`${field}.${k}\` 必须是非空字符串`)
    out[k] = v.trim()
  }
  return out
}

function parsePosIntArray(raw: unknown, field: string, tool: string): number[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new Error(`${tool}: \`${field}\` 必须是非空正整数数组`)
  return raw.map((item, i) => {
    if (typeof item !== "number" || !Number.isSafeInteger(item) || item < 1) {
      throw new Error(`${tool}: \`${field}[${i}]\` 必须是正整数`)
    }
    return item
  })
}

function parseChapterRecord<T>(
  raw: unknown,
  field: string,
  tool: string,
  parseVal: (v: unknown, key: string) => T,
): Record<number, T> | undefined {
  if (raw === undefined || raw === null) return undefined
  if (!isPlainRecord(raw)) throw new Error(`${tool}: \`${field}\` 必须是按章号索引的对象`)
  const out: Record<number, T> = {}
  for (const [key, val] of Object.entries(raw)) {
    const trimmedKey = key.trim()
    const ch = /^\d+$/.test(trimmedKey) ? Number(trimmedKey) : Number.NaN
    if (!Number.isSafeInteger(ch) || ch < 1) throw new Error(`${tool}: \`${field}\` 的键 "${key}" 必须是正整数章号`)
    out[ch] = parseVal(val, key)
  }
  return out
}

function mapMetricsSourceToPlatform(raw: unknown, field: string, tool: string): PlatformTelemetrySource | undefined {
  if (raw === undefined || raw === null) return undefined
  if (raw === "fanqie") return "tomato"
  if (raw === "qidian") return "qidian"
  if (raw === "jinjiang" || raw === "other") return "general"
  throw new Error(`${tool}: \`${field}\` 非法（允许值：fanqie | qidian | jinjiang | other）`)
}

function parseOptionalCanonSupersedeMeta(raw: unknown, tool: string): RetconCanonMeta | undefined {
  if (raw === undefined || raw === null) return undefined
  if (!isPlainRecord(raw)) throw new Error(`${tool}: \`canonSupersedeMeta\` 必须是对象`)
  const oldEdgeIds = optStrArr(raw, "oldEdgeIds", `${tool}.canonSupersedeMeta`)
  if (!oldEdgeIds || oldEdgeIds.length === 0) {
    throw new Error(`${tool}: \`canonSupersedeMeta.oldEdgeIds\` 必须是非空字符串数组`)
  }
  const capChapter = optInt(raw, "capChapter", `${tool}.canonSupersedeMeta`, 1)
  if (capChapter === undefined) {
    throw new Error(`${tool}: \`canonSupersedeMeta.capChapter\` 必须是正整数`)
  }
  const causedBy = optStr(raw, "causedBy", `${tool}.canonSupersedeMeta`)
  let newEdges: RetconNewEdge[] | undefined
  if (raw.newEdges !== undefined && raw.newEdges !== null) {
    if (!Array.isArray(raw.newEdges)) throw new Error(`${tool}: \`canonSupersedeMeta.newEdges\` 必须是数组`)
    newEdges = raw.newEdges.map((item, i) => {
      const scope = `${tool}.canonSupersedeMeta.newEdges[${i}]`
      if (!isPlainRecord(item)) throw new Error(`${scope} 必须是对象`)
      const edgeKind = optStr(item, "edge_kind", scope)
      const validAt = optNum(item, "valid_at", scope, -Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER)
      const invalidAt = optNum(item, "invalid_at", scope, -Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER)
      return {
        id: reqStr(item, "id", scope),
        source_id: reqStr(item, "source_id", scope),
        target_id: reqStr(item, "target_id", scope),
        predicate: reqStr(item, "predicate", scope),
        ...(edgeKind !== undefined ? { edge_kind: edgeKind } : {}),
        ...(validAt !== undefined ? { valid_at: validAt } : {}),
        ...(invalidAt !== undefined ? { invalid_at: invalidAt } : {}),
      }
    })
  }
  return {
    oldEdgeIds,
    capChapter,
    ...(causedBy ? { causedBy } : {}),
    ...(newEdges ? { newEdges } : {}),
  }
}

function parseRemasterStatus(raw: unknown, field: string, tool: string): RemasterChapterStatus {
  if (raw === "pending" || raw === "in_progress" || raw === "verified" || raw === "completed" || raw === "blocked") return raw
  throw new Error(`${tool}: \`${field}\` 非法（允许值：pending | in_progress | verified | completed | blocked）`)
}

function parseLockedFacts(raw: unknown, tool: string): LockedFactItem[] | undefined {
  if (raw === undefined || raw === null) return undefined
  if (!Array.isArray(raw)) throw new Error(`${tool}: \`lockedDownstreamFacts\` 必须是数组`)
  return raw.map((entry, i) => {
    const scope = `${tool}.lockedDownstreamFacts[${i}]`
    if (!isPlainRecord(entry)) throw new Error(`${scope} 必须是对象`)
    const sourceChapter = optInt(entry, "sourceChapter", scope, 1)
    const subject = optStr(entry, "subject", scope)
    const predicate = optStr(entry, "predicate", scope)
    return {
      factId: reqStr(entry, "factId", scope),
      anchorText: reqStr(entry, "anchorText", scope),
      referencedByChapters: parsePosIntArray(entry.referencedByChapters, `lockedDownstreamFacts[${i}].referencedByChapters`, tool),
      ...(sourceChapter !== undefined ? { sourceChapter } : {}),
      ...(subject ? { subject } : {}),
      ...(predicate ? { predicate } : {}),
    }
  })
}

function parseLockedForeshadowings(raw: unknown, tool: string): LockedForeshadowingItem[] | undefined {
  if (raw === undefined || raw === null) return undefined
  if (!Array.isArray(raw)) throw new Error(`${tool}: \`lockedResolvedForeshadowings\` 必须是数组`)
  return raw.map((entry, i) => {
    const scope = `${tool}.lockedResolvedForeshadowings[${i}]`
    if (!isPlainRecord(entry)) throw new Error(`${scope} 必须是对象`)
    const resolvedChapter = optInt(entry, "resolvedChapter", scope, 1)
    if (resolvedChapter === undefined) throw new Error(`${scope}.resolvedChapter 必须是正整数`)
    return { foreshadowingId: reqStr(entry, "foreshadowingId", scope), name: reqStr(entry, "name", scope), resolvedChapter }
  })
}

// ── 1. workflow.remaster_campaign ───────────────────────────────────────────

/** 处理 `workflow.remaster_campaign`：管理全书精修战役（upsert / advance / list / get）。 */
export async function handleWorkflowRemasterCampaign(
  payload: Record<string, unknown>,
  projectPath: string,
): Promise<Record<string, unknown>> {
  const tool = "workflow.remaster_campaign"
  const operation = reqStr(payload, "operation", tool)

  if (operation === "list") {
    const store = await loadRemasterCampaignStore(projectPath)
    const campaigns = Object.values(store.campaigns).sort((a, b) => a.campaignId.localeCompare(b.campaignId))
    return { ok: true, operation, schemaVersion: store.schemaVersion, count: campaigns.length, campaigns }
  }
  if (operation === "get") {
    const campaign = await loadRemasterCampaign(projectPath, reqStr(payload, "campaignId", tool))
    return { ok: true, operation, found: campaign !== null, campaign }
  }
  if (operation === "upsert") {
    const baselineSha256ByChapter = parseChapterRecord(payload.baselineSha256ByChapter, "baselineSha256ByChapter", tool, (v, k) => {
      if (typeof v !== "string" || !v.trim()) throw new Error(`${tool}: baselineSha256ByChapter.${k} 必须是非空字符串`)
      return v.trim()
    })
    const statusByChapter = parseChapterRecord(payload.statusByChapter, "statusByChapter", tool, (v, k) =>
      parseRemasterStatus(v, `statusByChapter.${k}`, tool),
    )
    const name = optStr(payload, "name", tool)
    const quotaPerChapter = optInt(payload, "quotaPerChapter", tool, 1, 50)
    const lockedDownstreamFacts = parseLockedFacts(payload.lockedDownstreamFacts, tool)
    const lockedResolvedForeshadowings = parseLockedForeshadowings(payload.lockedResolvedForeshadowings, tool)
    const input: UpsertRemasterCampaignInput = {
      campaignId: reqStr(payload, "campaignId", tool),
      targetChapters: parsePosIntArray(payload.targetChapters, "targetChapters", tool),
      ...(name ? { name } : {}),
      ...(quotaPerChapter !== undefined ? { quotaPerChapter } : {}),
      ...(baselineSha256ByChapter ? { baselineSha256ByChapter } : {}),
      ...(statusByChapter ? { statusByChapter } : {}),
      ...(lockedDownstreamFacts ? { lockedDownstreamFacts } : {}),
      ...(lockedResolvedForeshadowings ? { lockedResolvedForeshadowings } : {}),
    }
    return { ok: true, operation, campaign: await upsertRemasterCampaign(projectPath, input) }
  }
  if (operation === "advance") {
    const chapterNumber = optInt(payload, "chapterNumber", tool, 1)
    if (chapterNumber === undefined) throw new Error(`${tool}: operation="advance" 缺少正整数 \`chapterNumber\``)
    const baselineSha256 = optStr(payload, "baselineSha256", tool)
    const input: AdvanceRemasterChapterInput = {
      campaignId: reqStr(payload, "campaignId", tool),
      chapterNumber,
      status: parseRemasterStatus(payload.status, "status", tool),
      ...(baselineSha256 ? { baselineSha256 } : {}),
    }
    return { ok: true, operation, campaign: await advanceRemasterChapterStatus(projectPath, input) }
  }
  throw new Error(`${tool}: 不支持的 operation "${operation}"（允许值：upsert | advance | list | get）`)
}

// ── 2. audit.remaster_queue ─────────────────────────────────────────────────

/** 处理 `audit.remaster_queue`：按待修优先与低分优先查询精修队列，支持按 `status` 过滤及 `offset`/`limit` 分页。 */
export async function handleAuditRemasterQueue(
  payload: Record<string, unknown>,
  projectPath: string,
): Promise<Record<string, unknown>> {
  const tool = "audit.remaster_queue"
  const campaignId = optStr(payload, "campaignId", tool)
  const status =
    payload.status !== undefined && payload.status !== null
      ? parseRemasterStatus(payload.status, "status", tool)
      : undefined
  const includeCompleted = optBool(payload, "includeCompleted", tool)
  const limit = optInt(payload, "limit", tool, 0)
  const offset = optInt(payload, "offset", tool, 0, 100_000) ?? 0
  const scoresByChapter = parseChapterRecord(payload.scoresByChapter, "scoresByChapter", tool, (v, k) => {
    if (typeof v !== "number" || !Number.isFinite(v)) throw new Error(`${tool}: scoresByChapter.${k} 必须是有限数字`)
    return v
  })
  const effectiveIncludeCompleted = status === "completed" ? true : includeCompleted
  const options: QueryRemasterQueueOptions = {
    ...(campaignId ? { campaignId } : {}),
    ...(scoresByChapter ? { scoresByChapter } : {}),
    ...(effectiveIncludeCompleted !== undefined ? { includeCompleted: effectiveIncludeCompleted } : {}),
  }
  const result = await queryRemasterQueue(projectPath, options)
  const filteredItems = status ? result.items.filter((item) => item.status === status) : result.items
  const pagedItems =
    limit !== undefined ? filteredItems.slice(offset, offset + limit) : filteredItems.slice(offset)
  return {
    ok: true,
    ...result,
    items: pagedItems,
    totalMatched: filteredItems.length,
    offset,
  }
}

// ── 3 & 4. snapshot.rename_titles_preview / apply ───────────────────────────

/** 处理 `snapshot.rename_titles_preview`：零写盘预览全书章名同步计划，并按需附加新标题吸引力诊断。 */
export async function handleSnapshotRenameTitlesPreview(
  payload: Record<string, unknown>,
  projectPath: string,
): Promise<Record<string, unknown>> {
  const tool = "snapshot.rename_titles_preview"
  const titleMap = parseChapterRecord(payload.renames, "renames", tool, (v, k) => {
    if (typeof v !== "string" || !v.trim()) throw new Error(`${tool}: renames.${k} 必须是非空字符串`)
    return v.trim()
  })
  if (!titleMap || Object.keys(titleMap).length === 0) throw new Error(`${tool}: 缺少非空 \`renames\`（章号 -> 新标题）`)
  const input: PreviewChapterTitleSyncInput = {
    titleMap,
    updateH1: optBool(payload, "updateH1", tool),
    syncOutlines: optBool(payload, "syncOutlines", tool),
    syncLog: optBool(payload, "syncLog", tool),
    tokenTtlMs: optInt(payload, "tokenTtlMs", tool, 1_000, 86_400_000),
  }
  const preview = await previewChapterTitleSync(projectPath, input)
  if (optBool(payload, "auditTitles", tool) === false) return { ...preview }

  const pathByChapter = new Map<number, string>()
  if (preview.ok) {
    for (const change of preview.titleChanges) pathByChapter.set(change.chapterNumber, change.chapterPath)
  }
  const auditInputs: ChapterTitleAuditInput[] = Object.entries(titleMap).map(([chKey, title]) => {
    const chapterNumber = Number(chKey)
    const filePath = pathByChapter.get(chapterNumber)
    return { chapterNumber, title, ...(filePath ? { filePath } : {}) }
  })
  const auditOptions: ChapterTitleAuditOptions = {
    minOptimalLength: optInt(payload, "minOptimalLength", tool, 4, 60),
    maxOptimalLength: optInt(payload, "maxOptimalLength", tool, 4, 80),
    topLimit: optInt(payload, "topLimit", tool, 0, 10_000),
  }
  return { ...preview, titleAudit: auditBookChapterTitles(auditInputs, auditOptions) }
}

/** 处理 `snapshot.rename_titles_apply`：校验一次性 `confirmToken` 并原子执行全书章名同步。 */
export async function handleSnapshotRenameTitlesApply(
  payload: Record<string, unknown>,
  projectPath: string,
): Promise<Record<string, unknown>> {
  const tool = "snapshot.rename_titles_apply"
  const expectedFileSha256 = optStrMap(payload, "expectedFileSha256", tool)
  const input: ApplyChapterTitleSyncInput = {
    confirmToken: reqStr(payload, "confirmToken", tool),
    ...(expectedFileSha256 ? { expectedFileSha256 } : {}),
  }
  return { ...(await applyChapterTitleSync(projectPath, input)) }
}

// ── 5 & 6. audit.platform_attribution / planning.import_platform_metrics ────

function parseTitleType(raw: unknown, field: string, tool: string): AttributionTitleType | undefined {
  if (raw === undefined || raw === null) return undefined
  if (
    raw === "generic_number" || raw === "plain_summary" || raw === "suspense_hook"
    || raw === "conflict_punch" || raw === "emotion_hook" || raw === "other"
  ) return raw
  throw new Error(`${tool}: \`${field}\` 非法 titleType`)
}

function classifyTitleTypeFromAudit(audit: ChapterTitleAuditResult): AttributionTitleType {
  if (audit.issues.some((i) => i.code === "GENERIC_PLACEHOLDER_TITLE" || i.code === "TITLE_EMPTY")) return "generic_number"
  if (audit.matchedHooks.conflict.length > 0 || audit.matchedHooks.action.length > 0) return "conflict_punch"
  if (audit.matchedHooks.suspense.length > 0) return "suspense_hook"
  if (audit.matchedHooks.rhetorical.length > 0) return "emotion_hook"
  return audit.totalHookHits === 0 ? "plain_summary" : "other"
}

async function discoverMissingChapterTitles(
  projectPath: string,
  neededChapters: ReadonlySet<number>,
): Promise<Map<number, { title: string; filePath: string }>> {
  const discovered = new Map<number, { title: string; filePath: string }>()
  if (neededChapters.size === 0) return discovered
  let files: Array<{ name: string; path: string }>
  try {
    files = await listScopeFiles(projectPath, "chapters")
  } catch (err) {
    logger.warn("mcp:w4-industrial", "listScopeFiles(chapters) skipped during platform attribution", { error: toErrorMessage(err) })
    return discovered
  }
  for (const file of files) {
    const ch = extractChapterNumber(file.name) ?? extractChapterNumber(file.path)
    if (ch === null || !neededChapters.has(ch) || discovered.has(ch)) continue
    let title = file.name.replace(/\.md$/i, "")
    try {
      const fmTitle = readFrontmatterTitle(await readFile(file.path))
      if (fmTitle?.trim()) title = fmTitle.trim()
    } catch (err) {
      logger.warn("mcp:w4-industrial", "readFile skipped for chapter title enrichment", { path: file.path, error: toErrorMessage(err) })
    }
    discovered.set(ch, { title, filePath: file.path })
  }
  return discovered
}

function parseAttributionFeatures(
  payload: Record<string, unknown>,
  tool: string,
): { featureByChapter: Map<number, AttributionFeature>; titleByChapter: Map<number, string> } {
  const featureByChapter = new Map<number, AttributionFeature>()
  const titleByChapter = new Map<number, string>()
  const explicitTitles = parseChapterRecord(payload.chapterTitles, "chapterTitles", tool, (v, k) => {
    if (typeof v !== "string" || !v.trim()) throw new Error(`${tool}: chapterTitles.${k} 必须是非空字符串`)
    return v.trim()
  })
  if (explicitTitles) {
    for (const [k, v] of Object.entries(explicitTitles)) titleByChapter.set(Number(k), v)
  }
  if (payload.chapterFeatures !== undefined && payload.chapterFeatures !== null) {
    if (!Array.isArray(payload.chapterFeatures)) throw new Error(`${tool}: \`chapterFeatures\` 必须是数组`)
    for (let i = 0; i < payload.chapterFeatures.length; i += 1) {
      const item = payload.chapterFeatures[i]
      const scope = `${tool}.chapterFeatures[${i}]`
      if (!isPlainRecord(item)) throw new Error(`${scope} 必须是对象`)
      const ch = optInt(item, "chapterNumber", scope, 1)
      if (ch === undefined) throw new Error(`${scope}.chapterNumber 必须是正整数`)
      const hookScore = optNum(item, "hookScore", scope, 0, 100)
      const aiPenaltyScore = optNum(item, "aiPenaltyScore", scope, 0, 100)
      const wordCount = optInt(item, "wordCount", scope, 0, 500_000)
      const titleType = parseTitleType(item.titleType, `chapterFeatures[${i}].titleType`, tool)
      const title = optStr(item, "title", scope)
      if (title) titleByChapter.set(ch, title)
      featureByChapter.set(ch, {
        chapterNumber: ch,
        ...(hookScore !== undefined ? { hookScore } : {}),
        ...(aiPenaltyScore !== undefined ? { aiPenaltyScore } : {}),
        ...(wordCount !== undefined ? { wordCount } : {}),
        ...(titleType ? { titleType } : {}),
      })
    }
  }
  return { featureByChapter, titleByChapter }
}

/** 处理 `audit.platform_attribution`：加载平台完读率并结合章节标题吸引力审计做留存断崖归因。 */
export async function handleAuditPlatformAttribution(
  payload: Record<string, unknown>,
  projectPath: string,
): Promise<Record<string, unknown>> {
  const tool = "audit.platform_attribution"
  const rawStore = await loadPlatformMetrics(projectPath)
  const requestedPlatform = mapMetricsSourceToPlatform(payload.source, "source", tool)
  const sourceMatched = requestedPlatform === undefined || rawStore.platform === requestedPlatform
  const store = sourceMatched
    ? rawStore
    : { ...rawStore, platform: requestedPlatform, metrics: [] }
  const { featureByChapter, titleByChapter } = parseAttributionFeatures(payload, tool)

  const needed = new Set<number>()
  for (const m of store.metrics) {
    if (!titleByChapter.has(m.chapterNumber) && !featureByChapter.get(m.chapterNumber)?.titleType) needed.add(m.chapterNumber)
  }
  const discoveredTitles = await discoverMissingChapterTitles(projectPath, needed)
  const titleAudits: ChapterTitleAuditResult[] = []
  const chapters = new Set<number>([...store.metrics.map((m) => m.chapterNumber), ...featureByChapter.keys(), ...titleByChapter.keys()])
  for (const ch of [...chapters].sort((a, b) => a - b)) {
    const discovered = discoveredTitles.get(ch)
    const title = titleByChapter.get(ch) ?? discovered?.title
    if (!title) continue
    const audit = auditChapterTitle({ chapterNumber: ch, title, ...(discovered?.filePath ? { filePath: discovered.filePath } : {}) })
    titleAudits.push(audit)
    const existing = featureByChapter.get(ch)
    if (!existing?.titleType) {
      featureByChapter.set(ch, { ...(existing ?? { chapterNumber: ch }), titleType: classifyTitleTypeFromAudit(audit) })
    }
  }
  const cliffDropThreshold = optNum(payload, "cliffDropThreshold", tool, 0, 100)
  const topCount = optInt(payload, "topCount", tool, 1, 200)
  const options: PlatformAttributionOptions = {
    ...(cliffDropThreshold !== undefined ? { singleDropThreshold: cliffDropThreshold / 100 } : {}),
    consecutiveDropChapters: optInt(payload, "consecutiveDropChapters", tool, 2, 100),
    weakHookThreshold: optNum(payload, "weakHookThreshold", tool, 0, 100),
    highAiPenaltyThreshold: optNum(payload, "highAiPenaltyThreshold", tool, 0, 100),
    minWordCount: optInt(payload, "minWordCount", tool, 1, 100_000),
    maxWordCount: optInt(payload, "maxWordCount", tool, 100, 500_000),
  }
  const report = analyzePlatformTelemetryAttribution(store, [...featureByChapter.values()], options)
  const retentionCliffs =
    topCount !== undefined ? report.retentionCliffs.slice(0, topCount) : report.retentionCliffs
  const remasterSuggestions =
    topCount !== undefined ? report.remasterSuggestions.slice(0, topCount) : report.remasterSuggestions
  return {
    ok: true,
    storeUpdatedAt: store.updatedAt,
    sourceMatched,
    totalRetentionCliffs: report.retentionCliffs.length,
    titleAudits,
    ...report,
    retentionCliffs,
    remasterSuggestions,
  }
}

/** 处理 `planning.import_platform_metrics`：解析校验并落盘 `.novel/platform-metrics.json`。 */
export async function handlePlanningImportPlatformMetrics(
  payload: Record<string, unknown>,
  projectPath: string,
): Promise<Record<string, unknown>> {
  const tool = "planning.import_platform_metrics"
  const rawText = reqStr(payload, "content", tool)

  let format: PlatformMetricsFormat | undefined
  if (payload.format !== undefined && payload.format !== null) {
    if (payload.format !== "csv" && payload.format !== "tsv" && payload.format !== "json") {
      throw new Error(`${tool}: \`format\` 非法（允许值：csv | tsv | json）`)
    }
    format = payload.format
  }
  const platform = mapMetricsSourceToPlatform(payload.source, "source", tool)
  let mode: ImportPlatformMetricsOptions["mode"]
  if (payload.mode !== undefined && payload.mode !== null) {
    if (payload.mode !== "merge" && payload.mode !== "replace") throw new Error(`${tool}: \`mode\` 非法（允许值：merge | replace）`)
    mode = payload.mode
  }

  const parsed = parsePlatformMetrics(rawText, format)
  const imported = await importPlatformMetrics(projectPath, rawText, {
    format: parsed.format,
    ...(platform ? { platform } : {}),
    ...(mode ? { mode } : {}),
  })
  return { ok: true, parsedCount: parsed.metrics.length, ...imported }
}

// ── 7. audit.scale_inflation ────────────────────────────────────────────────

/** 处理 `audit.scale_inflation`：只读加载四库并执行长篇货币通胀 / 无代价跨阶 / 沉睡资产审计。 */
export async function handleAuditScaleInflation(
  payload: Record<string, unknown>,
  projectPath: string,
): Promise<Record<string, unknown>> {
  const tool = "audit.scale_inflation"
  const [resourceLedger, characterStates, bookRules, outlineModel] = await Promise.all([
    loadResourceLedger(projectPath).catch((err): ResourceLedgerStore | null => {
      logger.warn("mcp:w4-industrial", "audit.scale_inflation resource-ledger fallback", { error: toErrorMessage(err) })
      return null
    }),
    loadCharacterStates(projectPath).catch((err): CharacterStateStore | null => {
      logger.warn("mcp:w4-industrial", "audit.scale_inflation character-states fallback", { error: toErrorMessage(err) })
      return null
    }),
    loadBookRulesReadOnly(projectPath)
      .then((res): BookRules | null => (res.loaded ? res.rules : null))
      .catch((err): BookRules | null => {
        logger.warn("mcp:w4-industrial", "audit.scale_inflation book-rules fallback", { error: toErrorMessage(err) })
        return null
      }),
    loadOutlineModel(projectPath)
      .then((res): OutlineModel | null => res.model)
      .catch((err): OutlineModel | null => {
        logger.warn("mcp:w4-industrial", "audit.scale_inflation outline-model fallback", { error: toErrorMessage(err) })
        return null
      }),
  ])

  const realmLadder = optStrArr(payload, "realmLadder", tool)
  const currentChapter = optInt(payload, "currentChapter", tool, 1)
  const input: MacroScaleInflationInput = {
    resourceLedger,
    characterStates,
    bookRules,
    outlineModel,
    ...(realmLadder ? { realmLadder } : {}),
    ...(currentChapter !== undefined ? { currentChapter } : {}),
  }
  const options: MacroScaleInflationOptions = {
    windowSize: optInt(payload, "windowChapters", tool, 1, 500),
    windowStep: optInt(payload, "windowStep", tool, 1, 500),
    inflationAlertMultiplier: optNum(payload, "alertMultiplier", tool, 1, 10_000),
    dormantThresholdChapters: optInt(payload, "dormantThresholdChapters", tool, 1, 1000),
    minTransitionChapters: optInt(payload, "minTransitionChapters", tool, 1, 200),
    currencyKeywords: optStrArr(payload, "currencyKeywords", tool),
  }
  const report = auditMacroScaleInflation(input, options)
  return {
    ok: true,
    loadedSources: {
      resourceLedger: resourceLedger !== null,
      characterStates: characterStates !== null,
      bookRules: bookRules !== null,
      outlineModel: outlineModel !== null,
    },
    ...report,
  }
}

// ── 8 & 9. review.retcon_plan / audit.resolve_retcon_ticket ─────────────────

async function loadAliasesBestEffort(projectPath: string): Promise<EntityAliasStore> {
  try {
    return await loadEntityAliases(projectPath)
  } catch (err) {
    logger.warn("mcp:w4-industrial", "loadEntityAliases fallback to empty store", { error: toErrorMessage(err) })
    return createEmptyEntityAliasStore()
  }
}

function parseOptionalRetconChapters(raw: unknown, tool: string): RetconChapterInput[] | undefined {
  if (raw === undefined || raw === null) return undefined
  if (!Array.isArray(raw)) throw new Error(`${tool}: \`chapters\` 必须是数组`)
  return raw.map((item, i) => {
    const scope = `${tool}.chapters[${i}]`
    if (!isPlainRecord(item)) throw new Error(`${scope} 必须是对象`)
    const chapterNumber = optInt(item, "chapterNumber", scope, 1)
    if (chapterNumber === undefined) throw new Error(`${scope}.chapterNumber 必须是正整数`)
    if (typeof item.content !== "string") throw new Error(`${scope}.content 必须是字符串`)
    return { chapterNumber, filePath: reqStr(item, "filePath", scope), content: item.content }
  })
}

async function handleRetconList(payload: Record<string, unknown>, projectPath: string, tool: string): Promise<Record<string, unknown>> {
  const store = await loadRetconPlans(projectPath)
  const planId = optStr(payload, "planId", tool)
  const plans = planId ? store.plans.filter((p) => p.planId === planId) : store.plans
  let expandedTermsPreview: string[] | undefined
  const targetEntity = optStr(payload, "targetEntity", tool)
  const extraTerms = optStrArr(payload, "extraTerms", tool)
  if (targetEntity) {
    expandedTermsPreview = expandRetconTermsWithAliases(targetEntity, await loadAliasesBestEffort(projectPath), extraTerms)
  } else if (extraTerms && extraTerms.length > 0) {
    expandedTermsPreview = expandRetconTermsWithAliases(extraTerms[0]!, await loadAliasesBestEffort(projectPath), extraTerms.slice(1))
  }
  return {
    ok: true,
    operation: "list",
    schemaVersion: store.schemaVersion,
    updatedAt: store.updatedAt,
    count: plans.length,
    plans,
    ...(expandedTermsPreview ? { expandedTermsPreview } : {}),
  }
}

async function handleRetconCompilePatch(payload: Record<string, unknown>, projectPath: string, tool: string): Promise<Record<string, unknown>> {
  const planId = reqStr(payload, "planId", tool)
  const plan = (await loadRetconPlans(projectPath)).plans.find((p) => p.planId === planId)
  if (!plan) throw new Error(`RETCON_PLAN_NOT_FOUND: 未找到 Retcon 计划 "${planId}"`)
  const contentsByPath: Record<string, string> = {}
  if (payload.chapterContentsByPath !== undefined && payload.chapterContentsByPath !== null) {
    if (!isPlainRecord(payload.chapterContentsByPath)) throw new Error(`${tool}: \`chapterContentsByPath\` 必须是映射对象`)
    for (const [p, text] of Object.entries(payload.chapterContentsByPath)) {
      if (typeof text !== "string") throw new Error(`${tool}: chapterContentsByPath.${p} 必须是字符串`)
      contentsByPath[p] = text
    }
  }
  for (const ticket of plan.tickets) {
    if (ticket.status === "verified" || ticket.status === "dismissed" || contentsByPath[ticket.filePath] !== undefined) continue
    try {
      contentsByPath[ticket.filePath] = await readFile(ticket.filePath)
    } catch (err) {
      logger.warn("mcp:w4-industrial", "compile_patch_plan failed to read ticket chapter", {
        ticketId: ticket.ticketId,
        filePath: ticket.filePath,
        error: toErrorMessage(err),
      })
    }
  }
  const maxEditsPerChunk = optInt(payload, "maxEditsPerChunk", tool, 1, 25)
  const dispatchPlan = await compileRetconPatchDispatchPlan(plan, contentsByPath, {
    ...(maxEditsPerChunk !== undefined ? { maxEditsPerChunk } : {}),
  })
  return { ok: true, operation: "compile_patch_plan", ...dispatchPlan }
}

/** 处理 `review.retcon_plan` / `review.retcon_plan_create`：查询、编译分片补丁计划或在写权限下新建 Retcon 工单。 */
export async function handleReviewRetconPlan(
  payload: Record<string, unknown>,
  projectPath: string,
  options?: { allowCreate?: boolean },
): Promise<Record<string, unknown>> {
  const tool = "review.retcon_plan"
  const operation = optStr(payload, "operation", tool) ?? "list"
  if (operation === "list") return handleRetconList(payload, projectPath, tool)
  if (operation === "compile_patch_plan") return handleRetconCompilePatch(payload, projectPath, tool)
  if (operation === "create") {
    if (options?.allowCreate !== true) {
      throw new Error(`PERMISSION_DENIED: ${tool} 的 operation="create" 仅允许经写权限入口 review.retcon_plan_create 调用`)
    }
    const targetEntity = reqStr(payload, "targetEntity", tool)
    const extraTerms = optStrArr(payload, "extraTerms", tool)
    const aliasStore = await loadAliasesBestEffort(projectPath)
    const expandedTerms = expandRetconTermsWithAliases(targetEntity, aliasStore, extraTerms)
    const planId = optStr(payload, "planId", tool)
    const replacementMap = optStrMap(payload, "replacementMap", tool)
    const canonSupersedeMeta = parseOptionalCanonSupersedeMeta(payload.canonSupersedeMeta, tool)
    const contextRadiusLines = optInt(payload, "contextRadiusLines", tool, 0, 20)
    const chapters = parseOptionalRetconChapters(payload.chapters, tool)
    const input: CreateRetconPlanInput = {
      title: reqStr(payload, "title", tool),
      targetEntity,
      oldFact: reqStr(payload, "oldFact", tool),
      newFact: reqStr(payload, "newFact", tool),
      aliasStore,
      ...(planId ? { planId } : {}),
      ...(extraTerms ? { extraTerms } : {}),
      ...(replacementMap ? { replacementMap } : {}),
      ...(canonSupersedeMeta ? { canonSupersedeMeta } : {}),
      ...(contextRadiusLines !== undefined ? { contextRadiusLines } : {}),
      ...(chapters ? { chapters } : {}),
    }
    return { ok: true, operation, expandedTerms, plan: await createRetconPlan(projectPath, input) }
  }
  throw new Error(`${tool}: 不支持的 operation "${operation}"（允许值：list | create | compile_patch_plan）`)
}

/** 处理 `audit.resolve_retcon_ticket`：原子推进单张 Retcon 工单状态并在全部 verified 时产出 Canon 待提交载荷。 */
export async function handleAuditResolveRetconTicket(
  payload: Record<string, unknown>,
  projectPath: string,
): Promise<Record<string, unknown>> {
  const tool = "audit.resolve_retcon_ticket"
  const rawStatus = payload.status
  if (rawStatus !== "pending" && rawStatus !== "patched" && rawStatus !== "verified" && rawStatus !== "dismissed") {
    throw new Error(`${tool}: \`status\` 非法（允许值：pending | patched | verified | dismissed）`)
  }
  const status: RetconTicketStatus = rawStatus
  let resolutionNote: string | undefined
  if (payload.notes !== undefined && payload.notes !== null) {
    if (typeof payload.notes !== "string") throw new Error(`${tool}: \`notes\` 必须是字符串`)
    const trimmed = payload.notes.trim()
    if (trimmed) resolutionNote = trimmed
  }
  const updatedSha256 = optStr(payload, "verifiedSha256", tool)
  const input: ResolveRetconTicketInput = {
    planId: reqStr(payload, "planId", tool),
    ticketId: reqStr(payload, "ticketId", tool),
    status,
    ...(resolutionNote ? { resolutionNote } : {}),
    ...(updatedSha256 ? { updatedSha256 } : {}),
  }
  return { ok: true, ...(await resolveRetconTicket(projectPath, input)) }
}

// ── 10. rules.manage_global_assets ──────────────────────────────────────────

function parseCanonicalTermCategory(raw: unknown, field: string, tool: string): AuthorityTermEntry["category"] {
  if (raw === "proper_noun" || raw === "official_title" || raw === "law_decree" || raw === "martial_skill" || raw === "oath_contract") {
    return raw
  }
  throw new Error(`${tool}: \`${field}\` 不是合法的权威词条类别`)
}

function parseAuthorGlobalAssetPayload(raw: unknown, tool: string): AuthorGlobalAssetPayload {
  if (!isPlainRecord(raw) || !isPlainRecord(raw.data)) throw new Error(`${tool}: \`asset\` 必须是包含 category 与 data 的对象`)
  const data = raw.data
  if (raw.category === "anti_ai_lexicon") {
    const preferredSubstitutions = optStrMap(data, "preferredSubstitutions", `${tool}.asset.data`)
    return {
      category: "anti_ai_lexicon",
      data: {
        slopWords: optStrArr(data, "slopWords", `${tool}.asset.data`) ?? [],
        avoidPatterns: optStrArr(data, "avoidPatterns", `${tool}.asset.data`) ?? [],
        ...(preferredSubstitutions ? { preferredSubstitutions } : {}),
      },
    }
  }
  if (raw.category === "authority_dictionary") {
    if (!Array.isArray(data.terms)) throw new Error(`${tool}: \`asset.data.terms\` 必须是数组`)
    const terms: AuthorityTermEntry[] = data.terms.map((item, i) => {
      const scope = `${tool}.asset.data.terms[${i}]`
      if (!isPlainRecord(item)) throw new Error(`${scope} 必须是对象`)
      const verbatimPhrase = optStr(item, "verbatimPhrase", scope)
      const exemptContexts = optStrArr(item, "exemptContexts", scope)
      const note = optStr(item, "note", scope)
      return {
        id: reqStr(item, "id", scope),
        category: parseCanonicalTermCategory(item.category, `${scope}.category`, tool),
        canonical: reqStr(item, "canonical", scope),
        forbiddenVariants: optStrArr(item, "forbiddenVariants", scope) ?? [],
        ...(verbatimPhrase ? { verbatimPhrase } : {}),
        ...(exemptContexts ? { exemptContexts } : {}),
        ...(note ? { note } : {}),
      }
    })
    return { category: "authority_dictionary", data: { terms } }
  }
  if (raw.category === "shared_world_bible") {
    if (!Array.isArray(data.entries)) throw new Error(`${tool}: \`asset.data.entries\` 必须是数组`)
    const entries: WorldBibleEntry[] = data.entries.map((item, i) => {
      const scope = `${tool}.asset.data.entries[${i}]`
      if (!isPlainRecord(item)) throw new Error(`${scope} 必须是对象`)
      const tags = optStrArr(item, "tags", scope)
      return {
        id: reqStr(item, "id", scope),
        key: reqStr(item, "key", scope),
        category: reqStr(item, "category", scope),
        title: reqStr(item, "title", scope),
        content: reqStr(item, "content", scope),
        ...(tags ? { tags } : {}),
      }
    })
    return { category: "shared_world_bible", data: { entries } }
  }
  throw new Error(`${tool}: \`asset.category\` 非法（允许值：anti_ai_lexicon | authority_dictionary | shared_world_bible）`)
}

async function resolveGlobalBaseDir(payload: Record<string, unknown>, tool: string): Promise<string> {
  const explicit = optStr(payload, "globalBaseDir", tool)
  if (explicit) return explicit
  if (typeof process !== "undefined" && process.env) {
    const envDir = process.env.NIKO_BUDDY_GLOBAL_ASSETS_DIR || process.env.USERPROFILE || process.env.HOME
    if (envDir?.trim()) return envDir.trim()
  }
  if (isTauri()) {
    try {
      const resolved = await (await import("@tauri-apps/api/path")).appDataDir()
      if (resolved?.trim()) return resolved.trim()
    } catch (err) {
      logger.warn("mcp:w4-industrial", "appDataDir resolution failed for globalBaseDir", { error: toErrorMessage(err) })
    }
  }
  throw new Error(`${tool}: 缺少必填参数 \`globalBaseDir\` 且无法自动解析用户全局目录`)
}

/** 处理 `rules.manage_global_assets`：跨书作者级全局资产晋升（promote）与只读引用链接（link）。 */
export async function handleRulesManageGlobalAssets(
  payload: Record<string, unknown>,
  projectPath: string,
): Promise<Record<string, unknown>> {
  const tool = "rules.manage_global_assets"
  const operation = reqStr(payload, "operation", tool)
  const globalBaseDir = await resolveGlobalBaseDir(payload, tool)
  let trustLevel: "untrusted" | "reviewed" | undefined
  if (payload.trustLevel !== undefined && payload.trustLevel !== null) {
    if (payload.trustLevel !== "untrusted" && payload.trustLevel !== "reviewed") {
      throw new Error(`${tool}: \`trustLevel\` 非法（允许值：untrusted | reviewed）`)
    }
    trustLevel = payload.trustLevel
  }
  const origin = optStr(payload, "origin", tool)

  if (operation === "promote") {
    const sourceFileNames = optStrArr(payload, "sourceFileNames", tool)
    const alsoLinkToProject = optBool(payload, "alsoLinkToProject", tool)
    const category = reqStr(payload, "category", tool)
    const assembledAsset = parseAuthorGlobalAssetPayload({ category, data: payload.payload }, tool)
    const result = await promoteProjectAssetToGlobal({
      projectPath,
      globalBaseDir,
      assetId: reqStr(payload, "assetId", tool),
      name: reqStr(payload, "title", tool),
      asset: assembledAsset,
      ...(sourceFileNames ? { sourceFileNames } : {}),
      ...(trustLevel ? { trustLevel } : {}),
      ...(origin ? { origin } : {}),
      ...(alsoLinkToProject !== undefined ? { alsoLinkToProject } : {}),
    })
    return { ok: true, operation, ...result }
  }
  if (operation === "link") {
    const result = await linkGlobalAssetToProject({
      projectPath,
      globalBaseDir,
      assetPath: reqStr(payload, "assetPath", tool),
      ...(trustLevel ? { trustLevel } : {}),
      ...(origin ? { origin } : {}),
    })
    return { ok: true, operation, ...result }
  }
  throw new Error(`${tool}: 不支持的 operation "${operation}"（允许值：promote | link）`)
}
