/**
 * `context.prepare_write` 写作前零 LLM 只读准备门面（从 `context-inspection.ts` 拆分）。
 *
 * 支持 0 章新书首章准备、第 N+1 章续写上下文、以及待审草稿 `draftId` 审读（含 5 分钟短期内存批次复用）。
 */

import {
  listChapterDrafts,
  listSnapshots,
  readChapterDraftById,
  readDraftChapterNumber,
  resolveReviewChapterMaxChars,
} from "@/lib/novel/chapter"
import {
  buildChapterPlan as buildChapterPlanProduction,
  contextPackToPrompt,
  getDerivedStoreGapRepairHint,
  loadContextBudgetConfig,
  parseContextBudgetOverrideParams,
  pruneContextPackByBudget,
  type BuildContextOptions,
  type ChapterPlanView,
  type ContextBudgetOverrideParams,
  type ContextBudgetPruneReport,
  type ContextPack,
} from "@/lib/novel/context"
import { readFile } from "@/commands/fs"
import { queryCanonBatch } from "@/lib/novel/canon"
import { logger, toErrorMessage } from "@/lib/utils"
import type { ChapterDraft } from "@/lib/novel/control-plane"
import { assessGoldScaleReadiness } from "@/lib/novel/de-ai"
import { computeCheckpointDigest, stableCheckpointStringify } from "@/lib/novel/pipeline"
import {
  SIX_REVIEW_DIMENSIONS,
  buildDimensionReviewPrompt,
  type SixReviewDimensionKey,
} from "@/lib/novel/review"
import { listScopeFiles } from "@/lib/novel/tools"

import {
  DISCARD_TELEMETRY_SINK,
  buildPackMetadata,
  cloneSnapshotValue,
  copySerializable,
  defaultInspectionRuntimeDeps,
  loadInspectionGold,
  projectEffectiveConfig,
  type ContextRuntimeConfig,
  type FrozenDimensionPrompt,
  type InspectionGoldSnapshot,
} from "./context-inspection-projection"
import {
  MAX_PREPARE_CACHE_ENTRIES,
  PREPARE_CACHE_TTL_MS,
  PREPARE_DISK_FINGERPRINT_FILES,
  PREPARE_RETRIEVAL_MODES,
  buildPrepareWriteWorkflowHint,
  createPrepareWriteCache,
  normalizePrepareWriteContextParams as baseNormalizePrepareWriteContextParams,
  resolveChapterFileNumber,
  runWithLocalOnlyRetrieval,
  slicePaginatedText,
  stripSpoilerFieldsForBlindReview,
  type NormalizedPrepareWriteContextParams as BaseNormalizedPrepareWriteContextParams,
  type PrepareRetrievalMode,
  type PrepareWriteCache,
  type PrepareWriteContextDeps,
  type PrepareWriteContextParams as BasePrepareWriteContextParams,
  type PrepareWriteContextResult as BasePrepareWriteContextResult,
  type PrepareWriteSnapshot,
} from "./context-inspection-prepare-params"

export type PrepareWriteContextParams = BasePrepareWriteContextParams & ContextBudgetOverrideParams
export type NormalizedPrepareWriteContextParams = BaseNormalizedPrepareWriteContextParams & ContextBudgetOverrideParams

export type PrepareWriteContextResult = BasePrepareWriteContextResult & {
  /** Issue #97：从上下文包透出的段摘要文本（存在时返回），便于外部 Agent 校验跨卷/弧压缩记忆。 */
  segmentSummaries?: string
  /** Issue #156.2：写前 L0/L1/L2 上下文分层预算裁剪报告与 Token 分账单。 */
  budgetPruneReport?: ContextBudgetPruneReport
}

export function normalizePrepareWriteContextParams(
  params: Record<string, unknown>,
): NormalizedPrepareWriteContextParams {
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    throw new Error("context.prepare_write 的 params 必须是对象")
  }
  const { overrides, restParams } = parseContextBudgetOverrideParams(params)
  const base = baseNormalizePrepareWriteContextParams(restParams)
  return { ...base, ...overrides }
}

interface SnapshotBudgetMeta {
  report: ContextBudgetPruneReport
  budgetKey: string
}

const snapshotBudgetMetaMap = new WeakMap<PrepareWriteSnapshot, SnapshotBudgetMeta>()
const snapshotDiskFingerprintMap = new WeakMap<PrepareWriteSnapshot, string>()
const PREPARE_CACHE_ABSOLUTE_TTL_MS = PREPARE_CACHE_TTL_MS * 4
const MAX_DIMENSION_PROMPTS_PER_SNAPSHOT = 32

async function computePrepareDiskFingerprint(
  projectPath: string,
  deps: PrepareWriteContextDeps,
): Promise<string> {
  const parts: string[] = []
  try {
    const chapters = await deps.listChapters(projectPath)
    parts.push(`ch:${chapters.length}:${chapters.map((c) => c.name).sort().join(",")}`)
  } catch (err) {
    logger.warn("context-prepare", "listChapters for disk fingerprint failed", { error: toErrorMessage(err) })
  }
  const inTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window
  const reader = deps.readFileText ?? (inTauri ? readFile : undefined)
  const root = projectPath.replace(/\\/g, "/").replace(/\/+$/, "")
  if (reader) {
    const hashes = await Promise.all(
      PREPARE_DISK_FINGERPRINT_FILES.map((rel) =>
        reader(`${root}/.novel/${rel}`)
          .then((raw) => computeCheckpointDigest(raw).then((h) => `${rel}:${h}`))
          .catch((err) => {
            logger.warn("context-prepare", "read file for disk fingerprint failed", { rel, error: toErrorMessage(err) })
            return `${rel}:missing`
          }),
      ),
    )
    parts.push(...hashes)
  }
  if (inTauri) {
    const [snaps, canonRes] = await Promise.all([
      listSnapshots(projectPath).catch((err) => { logger.warn("context-prepare", "listSnapshots for fingerprint failed", { error: toErrorMessage(err) }); return null }),
      queryCanonBatch(projectPath, []).catch((err) => { logger.warn("context-prepare", "queryCanonBatch for fingerprint failed", { error: toErrorMessage(err) }); return null }),
    ])
    if (snaps) parts.push(`snap:${snaps.length}:${snaps[snaps.length - 1] ?? 0}`)
    if (canonRes) parts.push(`canon:${canonRes.max_revision ?? 0}`)
  }
  return parts.join("|")
}

function computeBudgetOverrideKey(overrides: ContextBudgetOverrideParams): string {
  return JSON.stringify({
    budgetTokens: overrides.budgetTokens ?? null,
    pinnedKeys: overrides.pinnedKeys ?? null,
    mutedKeys: overrides.mutedKeys ?? null,
  })
}

export {
  MAX_PREPARE_CACHE_ENTRIES,
  PREPARE_CACHE_TTL_MS,
  PREPARE_RETRIEVAL_MODES,
  createPrepareWriteCache,
  runWithLocalOnlyRetrieval,
  type PrepareRetrievalMode,
  type PrepareWriteCache,
  type PrepareWriteContextDeps,
}

const defaultPrepareCache = createPrepareWriteCache()

const defaultPrepareDeps: PrepareWriteContextDeps = {
  readProjectPath: defaultInspectionRuntimeDeps.readProjectPath,
  readRuntimeConfig: defaultInspectionRuntimeDeps.readRuntimeConfig,
  listChapters: (projectPath) => listScopeFiles(projectPath, "chapters"),
  listDrafts: (projectPath) => listChapterDrafts(projectPath),
  readDraft: (projectPath, draftId) => readChapterDraftById(projectPath, draftId),
  buildContextPack: defaultInspectionRuntimeDeps.buildContextPack,
  buildChapterPlan: (projectPath, chapterNumber, options) =>
    buildChapterPlanProduction(projectPath, chapterNumber, options),
  loadGoldMaterials: defaultInspectionRuntimeDeps.loadGoldMaterials,
  assessGoldReadiness: assessGoldScaleReadiness,
  runWithLocalOnlyRetrieval,
}

async function readPrepareDraftById(
  projectPath: string,
  draftId: string,
  deps: PrepareWriteContextDeps,
): Promise<ChapterDraft | undefined> {
  if (deps.readDraft) {
    return (await deps.readDraft(projectPath, draftId)) ?? undefined
  }
  const drafts = await deps.listDrafts(projectPath)
  return drafts.find((d) => d.id === draftId)
}

function getFrozenPrepareDimensionPrompt(
  snapshot: PrepareWriteSnapshot,
  draft: ChapterDraft,
  draftSha256: string,
  dimension: SixReviewDimensionKey,
  gold: InspectionGoldSnapshot,
): Promise<FrozenDimensionPrompt> {
  const cacheKey = `${draft.id}:${dimension}:${draftSha256}`
  const existing = snapshot.dimensionPrompts.get(cacheKey)
  if (existing) return existing
  const definition = SIX_REVIEW_DIMENSIONS[dimension]
  if (!definition) throw new Error(`context.prepare_write 缺少六维定义：${dimension}`)
  const blindPack = stripSpoilerFieldsForBlindReview(snapshot.pack)
  const prompt = buildDimensionReviewPrompt(blindPack, draft.content, definition, {
    goldAnchors: gold.materials.merged,
    goldReadinessHint: gold.promptHint,
    hardInjectEnabled: snapshot.hardInjectEnabled,
  })
  const pending = computeCheckpointDigest(prompt)
    .then((promptSha256) => ({ prompt, promptSha256 }))
    .catch((err) => {
      // 失败立即清理，避免 rejected Promise 永久驻留缓存 (#127.7)
      snapshot.dimensionPrompts.delete(cacheKey)
      throw err
    })
  while (snapshot.dimensionPrompts.size >= MAX_DIMENSION_PROMPTS_PER_SNAPSHOT) {
    const oldestKey = snapshot.dimensionPrompts.keys().next().value
    if (oldestKey === undefined) break
    snapshot.dimensionPrompts.delete(oldestKey)
  }
  snapshot.dimensionPrompts.set(cacheKey, pending)
  return pending
}

function assertPrepareCacheUnchanged(
  cached: PrepareWriteSnapshot,
  projectPath: string,
  privateConfigFingerprint: string,
  normalized: NormalizedPrepareWriteContextParams,
  rejectPrepareDrift: (what: string) => never,
): void {
  if (cached.projectPath !== projectPath) rejectPrepareDrift("prepareId 的项目")
  if (cached.privateConfigFingerprint !== privateConfigFingerprint) {
    rejectPrepareDrift("prepareId 的生效配置")
  }
  if (normalized.targetChapter !== undefined && normalized.targetChapter !== cached.targetChapter) {
    rejectPrepareDrift("prepareId 的 targetChapter")
  }
  if (normalized.asOfChapter !== undefined && normalized.asOfChapter !== cached.asOfChapter) {
    rejectPrepareDrift("prepareId 的 asOfChapter")
  }
  if (normalized.povCharacter !== undefined && normalized.povCharacter !== cached.povCharacter) {
    rejectPrepareDrift("prepareId 的 povCharacter")
  }
  if (normalized.task !== undefined && normalized.task !== cached.task) {
    rejectPrepareDrift("prepareId 的冻结 task")
  }
  if (normalized.retrievalMode !== undefined && normalized.retrievalMode !== cached.retrievalMode) {
    rejectPrepareDrift("prepareId 的 retrievalMode")
  }
  if (normalized.allowRetrievalNetworkExplicit && normalized.allowRetrievalNetwork !== cached.allowRetrievalNetwork) {
    rejectPrepareDrift("prepareId 的 allowRetrievalNetwork")
  }
  const hasRequestBudgetOverride =
    normalized.budgetTokens !== undefined
    || normalized.pinnedKeys !== undefined
    || normalized.mutedKeys !== undefined
  const cachedMeta = snapshotBudgetMetaMap.get(cached)
  if (hasRequestBudgetOverride && cachedMeta && computeBudgetOverrideKey(normalized) !== cachedMeta.budgetKey) {
    rejectPrepareDrift("prepareId 的预算裁剪参数")
  }
}

async function loadCachedDraftPair(
  projectPath: string,
  initialDraftId: string | undefined,
  effectiveDraftId: string | undefined,
  deps: PrepareWriteContextDeps,
): Promise<{ initialDraft?: ChapterDraft; requestedDraft?: ChapterDraft }> {
  if (deps.readDraft) {
    const needDistinct = effectiveDraftId !== undefined && effectiveDraftId !== initialDraftId
    const [loadedInitial, loadedRequested] = await Promise.all([
      initialDraftId !== undefined ? deps.readDraft(projectPath, initialDraftId) : Promise.resolve(null),
      needDistinct ? deps.readDraft(projectPath, effectiveDraftId) : Promise.resolve(null),
    ])
    const initialDraft = loadedInitial ?? undefined
    return { initialDraft, requestedDraft: needDistinct ? (loadedRequested ?? undefined) : initialDraft }
  }
  const drafts = await deps.listDrafts(projectPath)
  const initialDraft = initialDraftId !== undefined ? drafts.find((d) => d.id === initialDraftId) : undefined
  const requestedDraft =
    effectiveDraftId === undefined
      ? undefined
      : effectiveDraftId === initialDraftId
        ? initialDraft
        : drafts.find((d) => d.id === effectiveDraftId)
  return { initialDraft, requestedDraft }
}

async function resolvePrepareCachedHit(input: {
  prepareId: string
  projectPath: string
  privateConfigFingerprint: string
  normalized: NormalizedPrepareWriteContextParams
  cache: PrepareWriteCache
  now: () => number
  deps: PrepareWriteContextDeps
}): Promise<{
  snapshot: PrepareWriteSnapshot
  matchedDraft?: ChapterDraft
  matchedDraftSha256?: string
}> {
  const { prepareId, projectPath, privateConfigFingerprint, normalized, cache, now, deps } = input
  const cached = cache.get(prepareId)
  if (!cached) {
    throw new Error("context.prepare_write 拒绝：prepareId 未知或已失效；请新建 prepare 批次，不会静默重建")
  }
  const currentTime = now()
  if (cached.expiresAt <= currentTime || currentTime - cached.createdAt >= PREPARE_CACHE_ABSOLUTE_TTL_MS) {
    cache.delete(prepareId)
    throw new Error("context.prepare_write 拒绝：prepareId 已过期；请新建 prepare 批次，不会静默重建")
  }
  const rejectPrepareDrift: (what: string) => never = (what: string): never => {
    cache.delete(prepareId)
    throw new Error(
      `context.prepare_write 拒绝：${what}在 prepareId 缓存期间发生变化；请新建 prepare 批次，不会静默重建`,
    )
  }

  assertPrepareCacheUnchanged(cached, projectPath, privateConfigFingerprint, normalized, rejectPrepareDrift)
  const expectedDiskFp = snapshotDiskFingerprintMap.get(cached)
  if (expectedDiskFp !== undefined && (await computePrepareDiskFingerprint(projectPath, deps)) !== expectedDiskFp) {
    rejectPrepareDrift("prepareId 的磁盘快照/书规/正典状态")
  }

  let matchedDraft: ChapterDraft | undefined
  let matchedDraftSha256: string | undefined
  const effectiveDraftId = normalized.draftId ?? cached.initialDraftId
  if (cached.initialDraftId !== undefined || effectiveDraftId !== undefined) {
    const { initialDraft, requestedDraft } = await loadCachedDraftPair(
      projectPath,
      cached.initialDraftId,
      effectiveDraftId,
      deps,
    )
    if (cached.initialDraftId !== undefined) {
      if (!initialDraft) rejectPrepareDrift("prepareId 绑定的初始草稿")
      const initialSha = await computeCheckpointDigest(initialDraft.content)
      if (initialSha !== cached.initialDraftSha256) rejectPrepareDrift("prepareId 绑定的草稿正文")
      if (effectiveDraftId === cached.initialDraftId) {
        matchedDraft = initialDraft
        matchedDraftSha256 = initialSha
      }
    }
    if (effectiveDraftId !== undefined && !matchedDraft) {
      if (!requestedDraft) throw new Error(`找不到草稿：${effectiveDraftId}`)
      const requestedChapter = readDraftChapterNumber(requestedDraft.chapterName)
      if (requestedChapter !== undefined && requestedChapter !== cached.targetChapter) {
        rejectPrepareDrift("prepareId 跨章草稿")
      }
      matchedDraft = requestedDraft
      matchedDraftSha256 = await computeCheckpointDigest(requestedDraft.content)
    }
  }

  return { snapshot: cached, matchedDraft, matchedDraftSha256 }
}

async function resolveCachedPlanningView(input: {
  snapshot: PrepareWriteSnapshot
  projectPath: string
  deps: PrepareWriteContextDeps
  localOnlyRunner: <T>(fn: () => Promise<T>) => Promise<T>
  warnings: string[]
}): Promise<ChapterPlanView | null> {
  const { snapshot, projectPath, deps, localOnlyRunner, warnings } = input
  if (snapshot.planningViewLoaded) {
    if (snapshot.planningViewWarning) warnings.push(snapshot.planningViewWarning)
    return snapshot.planningView ? cloneSnapshotValue(snapshot.planningView) : null
  }
  const loadPlan = async (): Promise<ChapterPlanView | null> => {
    try {
      const planOptions = snapshot.povCharacter ? { povCharacter: snapshot.povCharacter } : undefined
      return copySerializable(await deps.buildChapterPlan(projectPath, snapshot.targetChapter, planOptions))
    } catch {
      snapshot.planningViewWarning = "规划视图装载失败，已优雅降级为 null。"
      warnings.push(snapshot.planningViewWarning)
      return null
    }
  }
  const builtPlan =
    snapshot.retrievalMode === "local_only"
      ? await localOnlyRunner(loadPlan)
      : await loadPlan()
  snapshot.planningView = builtPlan
  snapshot.planningViewLoaded = true
  return builtPlan ? cloneSnapshotValue(builtPlan) : null
}

const REMOTE_RETRIEVAL_ERROR_RE =
  /fetch\s+failed|econnrefused|etimedout|enotfound|enetunreach|network|unreachable|socket|timeout|embedding|rerank|502|503|504/i

function resolvePrepareRetrievalMode(
  normalized: NormalizedPrepareWriteContextParams,
  configAtStart: ContextRuntimeConfig,
  effectiveNetworkEnabled: boolean,
): {
  resolvedRetrievalMode: PrepareRetrievalMode
  retrievalNetworkAllowed: boolean
  degradeWarning?: string
} {
  // Issue #97：当生效配置启用了 embedding/rerank 但调用方未显式授权联网时，
  // 优雅降级为 local_only 并附带结构化警告，而非抛硬错误阻断写作准备。
  if (
    normalized.retrievalMode === undefined
    && !normalized.allowRetrievalNetwork
    && configAtStart.novelMode
    && effectiveNetworkEnabled
  ) {
    return {
      resolvedRetrievalMode: "local_only",
      retrievalNetworkAllowed: false,
      degradeWarning:
        "当前生效配置启用了 embedding/rerank 检索网络，但调用方未显式传入 allowRetrievalNetwork=true；已自动降级为 local_only 本地检索并跳过远程向量/重排调用。",
    }
  }
  const resolvedRetrievalMode: PrepareRetrievalMode =
    normalized.retrievalMode !== undefined
      ? normalized.retrievalMode
      : normalized.allowRetrievalNetworkExplicit && normalized.allowRetrievalNetwork
        ? "configured_network"
        : "local_only"
  return {
    resolvedRetrievalMode,
    retrievalNetworkAllowed: resolvedRetrievalMode === "configured_network",
  }
}

async function resolveFreshPrepareTargets(input: {
  projectPath: string
  normalized: NormalizedPrepareWriteContextParams
  configAtStart: ContextRuntimeConfig
  effectiveNetworkEnabled: boolean
  deps: PrepareWriteContextDeps
  warnings: string[]
}): Promise<{
  resolvedRetrievalMode: PrepareRetrievalMode
  retrievalNetworkAllowed: boolean
  existingChapterCount: number
  isNewBook: boolean
  targetChapter: number
  asOfChapter: number
  task: string
  matchedDraft?: ChapterDraft
  matchedDraftSha256?: string
}> {
  const { projectPath, normalized, configAtStart, effectiveNetworkEnabled, deps, warnings } = input
  const { resolvedRetrievalMode, retrievalNetworkAllowed, degradeWarning } = resolvePrepareRetrievalMode(
    normalized,
    configAtStart,
    effectiveNetworkEnabled,
  )
  if (degradeWarning) warnings.push(degradeWarning)

  const [chapters, loadedDraft] = await Promise.all([
    deps.listChapters(projectPath),
    normalized.draftId !== undefined
      ? readPrepareDraftById(projectPath, normalized.draftId, deps)
      : Promise.resolve(undefined),
  ])
  const existingChapterCount = chapters.length
  const isNewBook = existingChapterCount === 0
  let maxChapterNumber = 0
  for (const ch of chapters) {
    const n = resolveChapterFileNumber(ch.name)
    if (n !== undefined && n > maxChapterNumber) maxChapterNumber = n
  }
  const defaultNextChapter = Math.max(maxChapterNumber, existingChapterCount) + 1

  let matchedDraft: ChapterDraft | undefined
  let matchedDraftSha256: string | undefined
  if (normalized.draftId !== undefined) {
    matchedDraft = loadedDraft
    if (!matchedDraft) {
      throw new Error(`找不到草稿：${normalized.draftId}`)
    }
    matchedDraftSha256 = await computeCheckpointDigest(matchedDraft.content)
  }

  const draftChapterNumber = matchedDraft ? readDraftChapterNumber(matchedDraft.chapterName) : undefined
  const targetChapter = normalized.targetChapter ?? draftChapterNumber ?? defaultNextChapter
  if (normalized.asOfChapter !== undefined && normalized.asOfChapter >= targetChapter) {
    throw new Error(
      `context.prepare_write 参数冲突：asOfChapter (${normalized.asOfChapter}) 必须严格小于 targetChapter (${targetChapter})，禁止读取当前章或未来章状态`,
    )
  }
  const asOfChapter = normalized.asOfChapter ?? Math.max(0, targetChapter - 1)
  const task =
    normalized.task
    ?? (matchedDraft
      ? normalized.dimension
        ? `六维审查第${targetChapter}章（草稿 ${matchedDraft.id}）`
        : `审阅草稿第${targetChapter}章（${matchedDraft.id}）`
      : `准备写作第${targetChapter}章`)

  return {
    resolvedRetrievalMode,
    retrievalNetworkAllowed,
    existingChapterCount,
    isNewBook,
    targetChapter,
    asOfChapter,
    task,
    matchedDraft,
    matchedDraftSha256,
  }
}

function makePrepareBuildOptions(
  configAtStart: ContextRuntimeConfig,
  mode: PrepareRetrievalMode,
): BuildContextOptions {
  const isLocalOnly = mode === "local_only"
  return {
    llmConfig: configAtStart.llmConfig,
    novelConfig: configAtStart.novelConfig,
    novelMode: configAtStart.novelMode,
    ...(isLocalOnly ? { offlineMode: true } : {}),
    embeddingConfig: isLocalOnly
      ? { ...configAtStart.embeddingConfig, enabled: false }
      : configAtStart.embeddingConfig,
    rerankConfig: isLocalOnly
      ? { ...configAtStart.rerankConfig, enabled: false }
      : configAtStart.rerankConfig,
    revisionFeedbackWindowConfig: configAtStart.revisionFeedbackWindowConfig,
    telemetrySink: DISCARD_TELEMETRY_SINK,
  }
}

async function executeFreshPrepareBuildWithFallback(input: {
  projectPath: string
  normalized: NormalizedPrepareWriteContextParams
  configAtStart: ContextRuntimeConfig
  targetChapter: number
  task: string
  resolvedRetrievalMode: PrepareRetrievalMode
  retrievalNetworkAllowed: boolean
  deps: PrepareWriteContextDeps
  localOnlyRunner: <T>(fn: () => Promise<T>) => Promise<T>
  warnings: string[]
}): Promise<{
  pack: ContextPack
  planningView: ChapterPlanView | null | undefined
  effectiveRetrievalMode: PrepareRetrievalMode
  effectiveRetrievalNetworkAllowed: boolean
  planningViewWarning: string | null
}> {
  const {
    projectPath,
    normalized,
    configAtStart,
    targetChapter,
    task,
    deps,
    localOnlyRunner,
    warnings,
  } = input
  let effectiveRetrievalMode = input.resolvedRetrievalMode
  let effectiveRetrievalNetworkAllowed = input.retrievalNetworkAllowed
  let planningViewWarning: string | null = null
  const contextChapterCutoff = normalized.asOfChapter !== undefined ? normalized.asOfChapter + 1 : targetChapter

  const executeBuilds = async (mode: PrepareRetrievalMode): Promise<{
    pack: ContextPack
    planningView: ChapterPlanView | null | undefined
  }> => {
    const [rawPack, builtPlanningView] = await Promise.all([
      deps.buildContextPack(projectPath, task, contextChapterCutoff, makePrepareBuildOptions(configAtStart, mode)),
      normalized.includePlanningView
        ? deps.buildChapterPlan(
            projectPath,
            targetChapter,
            normalized.povCharacter ? { povCharacter: normalized.povCharacter } : undefined,
          )
            .then((plan) => copySerializable(plan))
            .catch(() => {
              planningViewWarning = "规划视图装载失败，已优雅降级为 null。"
              warnings.push(planningViewWarning)
              return null
            })
        : Promise.resolve(undefined),
    ])
    return { pack: copySerializable(rawPack), planningView: builtPlanningView }
  }

  let built: { pack: ContextPack; planningView: ChapterPlanView | null | undefined }
  if (effectiveRetrievalMode === "local_only") {
    built = await localOnlyRunner(() => executeBuilds("local_only"))
  } else {
    try {
      built = await executeBuilds("configured_network")
    } catch (err) {
      const msg = toErrorMessage(err)
      if (!REMOTE_RETRIEVAL_ERROR_RE.test(msg)) throw err
      effectiveRetrievalMode = "local_only"
      effectiveRetrievalNetworkAllowed = false
      warnings.push(
        `远程检索不可达（${msg}），已自动降级为 local_only 本地检索并继续完成上下文构建。`,
      )
      built = await localOnlyRunner(() => executeBuilds("local_only"))
    }
  }

  return {
    pack: built.pack,
    planningView: built.planningView,
    effectiveRetrievalMode,
    effectiveRetrievalNetworkAllowed,
    planningViewWarning,
  }
}

async function buildFreshPrepareSnapshot(input: {
  projectPath: string
  normalized: NormalizedPrepareWriteContextParams
  configAtStart: ContextRuntimeConfig
  privateConfigFingerprint: string
  effectiveNetworkEnabled: boolean
  deps: PrepareWriteContextDeps
  localOnlyRunner: <T>(fn: () => Promise<T>) => Promise<T>
  now: () => number
  warnings: string[]
}): Promise<{
  snapshot: PrepareWriteSnapshot
  planningView: ChapterPlanView | null | undefined
  matchedDraft?: ChapterDraft
  matchedDraftSha256?: string
}> {
  const {
    projectPath,
    normalized,
    configAtStart,
    privateConfigFingerprint,
    effectiveNetworkEnabled,
    deps,
    localOnlyRunner,
    now,
    warnings,
  } = input
  const targets = await resolveFreshPrepareTargets({
    projectPath,
    normalized,
    configAtStart,
    effectiveNetworkEnabled,
    deps,
    warnings,
  })
  const { resolvedRetrievalMode, retrievalNetworkAllowed, targetChapter, task, matchedDraft, matchedDraftSha256 } = targets
  const built = await executeFreshPrepareBuildWithFallback({
    projectPath,
    normalized,
    configAtStart,
    targetChapter,
    task,
    resolvedRetrievalMode,
    retrievalNetworkAllowed,
    deps,
    localOnlyRunner,
    warnings,
  })

  const retrievalAtStart = {
    temporalFactsEnabled:
      configAtStart.novelConfig.temporalFactsEnabled !== undefined
        ? configAtStart.novelConfig.temporalFactsEnabled === true
        : configAtStart.novelConfig.retrieval?.temporalFactsEnabled === true,
    hardInjectEnabled:
      configAtStart.novelConfig.hardInjectEnabled !== undefined
        ? configAtStart.novelConfig.hardInjectEnabled === true
        : configAtStart.novelConfig.retrieval?.hardInjectEnabled === true,
  }

  const fileBudgetConfig = await loadContextBudgetConfig(projectPath)
  const pruned = pruneContextPackByBudget(built.pack, {
    budgetTokens: normalized.budgetTokens,
    defaultBudgetTokens: configAtStart.novelConfig.contextTokenBudget,
    pinnedKeys: normalized.pinnedKeys,
    mutedKeys: normalized.mutedKeys,
    fileConfig: fileBudgetConfig,
    povCharacter: normalized.povCharacter,
    layeredRecall: "default",
  })
  if (pruned.report.l0Overflow) {
    for (const w of pruned.report.warnings) {
      if (!warnings.includes(w)) warnings.push(w)
    }
  }
  const usePrunedPack = pruned.report.excludedSlices.length > 0
  const effectivePack = usePrunedPack ? pruned.pack : built.pack
  const effectivePromptBudget = usePrunedPack
    ? Math.max(pruned.report.totalBudgetTokens, pruned.report.usedTokens)
    : configAtStart.novelConfig.contextTokenBudget

  const fullWritingPrompt = contextPackToPrompt(
    effectivePack,
    effectivePromptBudget,
    {
      temporalFactsEnabled: retrievalAtStart.temporalFactsEnabled,
      hardInjectEnabled: retrievalAtStart.hardInjectEnabled,
    },
  )
  const shouldPreloadGold =
    normalized.dimension !== undefined && matchedDraft !== undefined && matchedDraftSha256 !== undefined
  const [packMetadata, fullWritingPromptSha256, effectiveConfig, preloadedGold] = await Promise.all([
    buildPackMetadata(effectivePack, {
      maxContextSize: configAtStart.llmConfig.maxContextSize,
      contextTokenBudget: configAtStart.novelConfig.contextTokenBudget,
      chapterNumber: targetChapter,
    }),
    computeCheckpointDigest(fullWritingPrompt),
    projectEffectiveConfig(configAtStart),
    shouldPreloadGold
      ? loadInspectionGold(projectPath, {
          loadGoldMaterials: deps.loadGoldMaterials,
          assessGoldReadiness: deps.assessGoldReadiness ?? assessGoldScaleReadiness,
        })
      : Promise.resolve(undefined),
  ])

  const createdAt = now()
  const prepareId = `prep_${crypto.randomUUID().replace(/-/g, "")}`
  const snapshot: PrepareWriteSnapshot = {
    prepareId,
    projectPath,
    targetChapter,
    asOfChapter: targets.asOfChapter,
    ...(normalized.povCharacter ? { povCharacter: normalized.povCharacter } : {}),
    existingChapterCount: targets.existingChapterCount,
    isNewBook: targets.isNewBook,
    task,
    retrievalMode: built.effectiveRetrievalMode,
    allowRetrievalNetwork: built.effectiveRetrievalNetworkAllowed,
    effectiveNetworkEnabled,
    privateConfigFingerprint,
    hardInjectEnabled: retrievalAtStart.hardInjectEnabled,
    pack: effectivePack,
    packMetadata,
    fullWritingPrompt,
    fullWritingPromptSha256,
    effectiveConfig,
    planningView: built.planningView,
    planningViewLoaded: normalized.includePlanningView,
    planningViewWarning: built.planningViewWarning,
    ...(preloadedGold ? { gold: preloadedGold } : {}),
    initialDraftId: matchedDraft?.id,
    initialDraftSha256: matchedDraftSha256,
    dimensionPrompts: new Map(),
    createdAt,
    expiresAt: createdAt + PREPARE_CACHE_TTL_MS,
  }
  snapshotBudgetMetaMap.set(snapshot, {
    report: pruned.report,
    budgetKey: computeBudgetOverrideKey(normalized),
  })
  snapshotDiskFingerprintMap.set(snapshot, await computePrepareDiskFingerprint(projectPath, deps))
  const planningView = built.planningView ? cloneSnapshotValue(built.planningView) : built.planningView
  return { snapshot, planningView, matchedDraft, matchedDraftSha256 }
}

async function resolvePreparePromptAndDimension(input: {
  snapshot: PrepareWriteSnapshot
  projectPath: string
  normalized: NormalizedPrepareWriteContextParams
  deps: PrepareWriteContextDeps
  matchedDraft?: ChapterDraft
  matchedDraftSha256?: string
}): Promise<{
  dimensionSection?: PrepareWriteContextResult["dimension"]
  promptSlice: Awaited<ReturnType<typeof slicePaginatedText>>
}> {
  const { snapshot, projectPath, normalized, deps, matchedDraft, matchedDraftSha256 } = input
  if (normalized.dimension === undefined) {
    const promptSlice = await slicePaginatedText(
      snapshot.fullWritingPrompt,
      normalized.offset,
      normalized.limit,
      "context.prepare_write",
      snapshot.fullWritingPromptSha256,
    )
    return { promptSlice }
  }

  const definition = SIX_REVIEW_DIMENSIONS[normalized.dimension]
  if (matchedDraft && matchedDraftSha256 !== undefined) {
    if (!snapshot.gold) {
      snapshot.gold = await loadInspectionGold(projectPath, {
        loadGoldMaterials: deps.loadGoldMaterials,
        assessGoldReadiness: deps.assessGoldReadiness ?? assessGoldScaleReadiness,
      })
    }
    const gold = snapshot.gold
    const frozenPrompt = await getFrozenPrepareDimensionPrompt(
      snapshot,
      matchedDraft,
      matchedDraftSha256,
      normalized.dimension,
      gold,
    )
    const blindContextPrompt = contextPackToPrompt(
      stripSpoilerFieldsForBlindReview(snapshot.pack),
      undefined,
      { hardInjectEnabled: snapshot.hardInjectEnabled },
    )
    const [reviewPage, promptSlice] = await Promise.all([
      slicePaginatedText(
        frozenPrompt.prompt,
        normalized.offset,
        normalized.limit,
        "context.prepare_write(dimension)",
        frozenPrompt.promptSha256,
      ),
      // 盲审态剥离 revisionDirectives/outline/nextChapterAdvice/foreshadowingStates 防剧透与前审污染。
      slicePaginatedText(blindContextPrompt, 0, normalized.limit, "context.prepare_write"),
    ])
    const maxChars = resolveReviewChapterMaxChars()
    const dimensionSection: PrepareWriteContextResult["dimension"] = {
      key: definition.key,
      label: definition.label,
      objective: definition.objective,
      stages: [...definition.stages],
      checks: [...definition.checks],
      reviewPromptBuilt: true,
      promptKind: "production-user-analysis-prompt",
      prompt: reviewPage.text,
      offset: reviewPage.offset,
      limit: reviewPage.limit,
      pageChars: reviewPage.pageChars,
      totalChars: reviewPage.totalChars,
      hasMore: reviewPage.hasMore,
      nextOffset: reviewPage.nextOffset,
      chapterWindowOmitted: matchedDraft.content.length > maxChars,
      goldAnchorCount: gold.materials.merged.length,
      goldMaterialsSoftFailed: gold.softFailed,
      goldMaterialsDiagnostic: gold.diagnostic,
      promptSha256: frozenPrompt.promptSha256,
      pageSha256: reviewPage.pageSha256,
      offsetDomain: "utf16-code-units",
    }
    return { dimensionSection, promptSlice }
  }

  const dimensionSection: PrepareWriteContextResult["dimension"] = {
    key: definition.key,
    label: definition.label,
    objective: definition.objective,
    stages: [...definition.stages],
    checks: [...definition.checks],
    reviewPromptBuilt: false,
    note: "未指定 draftId，仅返回维度评审标准；传入 draftId 可生成针对草稿正文的六维审查 prompt。",
  }
  const promptSlice = await slicePaginatedText(
    snapshot.fullWritingPrompt,
    normalized.offset,
    normalized.limit,
    "context.prepare_write",
    snapshot.fullWritingPromptSha256,
  )
  return { dimensionSection, promptSlice }
}

function assertPrepareEndIntegrityAndUpdateCache(input: {
  projectPath: string
  deps: PrepareWriteContextDeps
  cache: PrepareWriteCache
  now: () => number
  configBaseline: string
  snapshot: PrepareWriteSnapshot
  cacheHit: boolean
}): void {
  const { projectPath, deps, cache, now, configBaseline, snapshot, cacheHit } = input

  // 终检：若准备期间切换项目、修改配置或批次过期，显式拒绝，不返回混合快照。
  if (stableCheckpointStringify(deps.readRuntimeConfig()) !== configBaseline) {
    if (cacheHit) cache.delete(snapshot.prepareId)
    throw new Error("context.prepare_write 拒绝：生效配置在准备期间发生变化，请重跑")
  }
  if (deps.readProjectPath() !== projectPath) {
    if (cacheHit) cache.delete(snapshot.prepareId)
    throw new Error("context.prepare_write 拒绝：项目在准备期间发生变化，请重跑")
  }
  const endNow = now()
  if (cacheHit && (snapshot.expiresAt <= endNow || endNow - snapshot.createdAt >= PREPARE_CACHE_ABSOLUTE_TTL_MS)) {
    cache.delete(snapshot.prepareId)
    throw new Error("context.prepare_write 拒绝：prepareId 在准备期间已过期；请新建 prepare 批次，不会静默重建")
  }

  if (!cacheHit) {
    const currentTime = now()
    for (const [id, entry] of cache) {
      if (entry.expiresAt <= currentTime || currentTime - entry.createdAt >= PREPARE_CACHE_ABSOLUTE_TTL_MS) {
        cache.delete(id)
      }
    }
    while (cache.size >= MAX_PREPARE_CACHE_ENTRIES) {
      const oldestId = cache.keys().next().value
      if (oldestId === undefined) break
      cache.delete(oldestId)
    }
    cache.set(snapshot.prepareId, snapshot)
  } else {
    // 命中且通过终检时刷新滑动 TTL，但绝不超过 createdAt + PREPARE_CACHE_ABSOLUTE_TTL_MS 绝对上限 (#127.7)
    const hardDeadline = snapshot.createdAt + PREPARE_CACHE_ABSOLUTE_TTL_MS
    snapshot.expiresAt = Math.min(now() + PREPARE_CACHE_TTL_MS, hardDeadline)
    cache.delete(snapshot.prepareId)
    cache.set(snapshot.prepareId, snapshot)
  }
}

function collectEffectivePrepareWarnings(
  warnings: readonly string[],
  gaps: ContextPack["gaps"],
): string[] {
  const effectiveWarnings = [...warnings]
  for (const gap of gaps ?? []) {
    const repairHint = getDerivedStoreGapRepairHint(gap.ref, gap.reason)
    if (repairHint && !effectiveWarnings.includes(repairHint)) {
      effectiveWarnings.push(repairHint)
    }
  }
  return effectiveWarnings
}

function attachOptionalPrepareResultFields(
  result: PrepareWriteContextResult,
  input: {
    normalized: NormalizedPrepareWriteContextParams
    snapshot: PrepareWriteSnapshot
    planningView: ChapterPlanView | null | undefined
    matchedDraft?: ChapterDraft
    matchedDraftSha256?: string
    draftChapterNumber?: number
    dimensionSection?: PrepareWriteContextResult["dimension"]
  },
): void {
  const { normalized, snapshot, planningView, matchedDraft, matchedDraftSha256, draftChapterNumber, dimensionSection } = input
  const isBlindReview = matchedDraft !== undefined && normalized.dimension !== undefined
  if (normalized.includePack) {
    result.contextPack = cloneSnapshotValue(isBlindReview ? stripSpoilerFieldsForBlindReview(snapshot.pack) : snapshot.pack)
  }
  if (typeof snapshot.pack.segmentSummaries === "string" && snapshot.pack.segmentSummaries.trim()) {
    result.segmentSummaries = snapshot.pack.segmentSummaries
  }
  if (snapshot.pack.archetypeFingerprintsData) result.archetypeFingerprints = cloneSnapshotValue(snapshot.pack.archetypeFingerprintsData)
  if (normalized.includePlanningView) result.planningView = planningView ?? null
  if (matchedDraft && matchedDraftSha256 !== undefined) {
    result.draft = {
      draftId: matchedDraft.id,
      chapterName: matchedDraft.chapterName,
      chapterNumber: draftChapterNumber ?? null,
      status: matchedDraft.status,
      createdAt: matchedDraft.createdAt,
      chars: matchedDraft.content.length,
      partial: matchedDraft.partial === true,
      textSha256: matchedDraftSha256,
    }
  }
  if (matchedDraft && normalized.includeDraft) result.draftText = matchedDraft.content
  if (dimensionSection) result.dimension = dimensionSection
  const budgetMeta = snapshotBudgetMetaMap.get(snapshot)
  if (budgetMeta) result.budgetPruneReport = cloneSnapshotValue(budgetMeta.report)
}

function buildPrepareWriteContextResult(input: {
  projectPath: string
  normalized: NormalizedPrepareWriteContextParams
  configAtStart: ContextRuntimeConfig
  effectiveNetworkEnabled: boolean
  effectiveConfig: Record<string, unknown>
  warnings: string[]
  snapshot: PrepareWriteSnapshot
  cacheHit: boolean
  planningView: ChapterPlanView | null | undefined
  matchedDraft?: ChapterDraft
  matchedDraftSha256?: string
  dimensionSection?: PrepareWriteContextResult["dimension"]
  promptSlice: Awaited<ReturnType<typeof slicePaginatedText>>
}): PrepareWriteContextResult {
  const {
    projectPath,
    normalized,
    configAtStart,
    effectiveNetworkEnabled,
    effectiveConfig,
    warnings,
    snapshot,
    cacheHit,
    planningView,
    matchedDraft,
    matchedDraftSha256,
    dimensionSection,
    promptSlice,
  } = input

  const resolvedRetrievalMode = snapshot.retrievalMode
  const retrievalNetworkAllowed = snapshot.allowRetrievalNetwork
  const networkRetrievalSkipped = resolvedRetrievalMode === "local_only" && effectiveNetworkEnabled
  const draftChapterNumber = matchedDraft ? readDraftChapterNumber(matchedDraft.chapterName) : undefined
  const mode: PrepareWriteContextResult["mode"] = matchedDraft
    ? "draft_review"
    : snapshot.isNewBook && snapshot.targetChapter === 1
      ? "new_book_chapter_1"
      : "next_chapter"

  const workflowHint = buildPrepareWriteWorkflowHint({
    prepareId: snapshot.prepareId,
    mode,
    targetChapter: snapshot.targetChapter,
    matchedDraft,
    promptHasMore: promptSlice.hasMore,
    promptNextOffset: promptSlice.nextOffset,
    dimensionSection,
  })

  const effectiveWarnings = collectEffectivePrepareWarnings(warnings, snapshot.pack.gaps)

  const result: PrepareWriteContextResult = {
    projectPath,
    prepareId: snapshot.prepareId,
    prepareCache: {
      hit: cacheHit,
      createdAt: snapshot.createdAt,
      expiresAt: snapshot.expiresAt,
      ttlMs: PREPARE_CACHE_TTL_MS,
    },
    mode,
    targetChapter: snapshot.targetChapter,
    stateLedgerSlice: {
      targetChapter: snapshot.targetChapter,
      asOfChapter: snapshot.asOfChapter,
      strictBeforeTarget: true,
    },
    existingChapterCount: snapshot.existingChapterCount,
    isNewBook: snapshot.isNewBook,
    task: snapshot.task,
    novelMode: configAtStart.novelMode,
    warning: effectiveWarnings.length > 0 ? effectiveWarnings.join("；") : null,
    warnings: effectiveWarnings,
    effectiveConfig,
    buildPolicy: {
      telemetryDiscarded: true,
      retrievalMode: resolvedRetrievalMode,
      retrievalNetworkAllowed,
      effectiveNetworkEnabled,
      networkRetrievalSkipped,
      zeroIoClaimed: false,
      llmCalls: 0,
      diskWrites: 0,
    },
    contextPackBuilt: true,
    packMetadata: cloneSnapshotValue(snapshot.packMetadata),
    prompt: {
      ...promptSlice,
      offsetDomain: "utf16-code-units",
    },
    workflowHint,
    meta: {
      llmCalls: 0,
      diskWrites: 0,
    },
  }

  attachOptionalPrepareResultFields(result, {
    normalized,
    snapshot,
    planningView,
    matchedDraft,
    matchedDraftSha256,
    draftChapterNumber,
    dimensionSection,
  })

  return result
}

/**
 * 零 LLM、零写盘的写作/审稿上下文准备入口（供 MCP `context.prepare_write` 消费）。
 */
export async function runPrepareWriteContext(
  projectPath: string,
  params: Record<string, unknown> = {},
  depsOverrides?: Partial<PrepareWriteContextDeps>,
): Promise<PrepareWriteContextResult> {
  if (!projectPath || projectPath.trim() === "") {
    throw new Error("context.prepare_write 需要已打开的项目")
  }
  const normalized = normalizePrepareWriteContextParams(params)
  const deps: PrepareWriteContextDeps = {
    ...defaultPrepareDeps,
    ...(depsOverrides?.listDrafts !== undefined && depsOverrides?.readDraft === undefined
      ? { readDraft: undefined }
      : {}),
    ...depsOverrides,
  }
  const cache = deps.prepareCache ?? defaultPrepareCache
  const now = deps.now ?? Date.now
  const localOnlyRunner = deps.runWithLocalOnlyRetrieval ?? runWithLocalOnlyRetrieval

  if (deps.readProjectPath() !== projectPath) {
    throw new Error("context.prepare_write 拒绝：当前打开的项目与请求项目不一致")
  }

  const configAtStart = deps.readRuntimeConfig()
  const configBaseline = stableCheckpointStringify(configAtStart)
  const privateConfigFingerprint = await computeCheckpointDigest(configBaseline)
  const effectiveNetworkEnabled = configAtStart.embeddingConfig.enabled || configAtStart.rerankConfig.enabled
  const warnings: string[] = []

  if (!configAtStart.novelMode) {
    warnings.push(
      "当前项目未启用小说模式（novelMode=false），上下文包仅返回空壳；请在项目设置中开启小说模式后重试。",
    )
  }

  let snapshot: PrepareWriteSnapshot
  let cacheHit = false
  let matchedDraft: ChapterDraft | undefined
  let matchedDraftSha256: string | undefined
  let planningView: ChapterPlanView | null | undefined

  if (normalized.prepareId !== undefined) {
    const hit = await resolvePrepareCachedHit({
      prepareId: normalized.prepareId,
      projectPath,
      privateConfigFingerprint,
      normalized,
      cache,
      now,
      deps,
    })
    snapshot = hit.snapshot
    cacheHit = true
    matchedDraft = hit.matchedDraft
    matchedDraftSha256 = hit.matchedDraftSha256
    if (normalized.includePlanningView) {
      planningView = await resolveCachedPlanningView({
        snapshot,
        projectPath,
        deps,
        localOnlyRunner,
        warnings,
      })
    }
  } else {
    const fresh = await buildFreshPrepareSnapshot({
      projectPath,
      normalized,
      configAtStart,
      privateConfigFingerprint,
      effectiveNetworkEnabled,
      deps,
      localOnlyRunner,
      now,
      warnings,
    })
    snapshot = fresh.snapshot
    planningView = fresh.planningView
    matchedDraft = fresh.matchedDraft
    matchedDraftSha256 = fresh.matchedDraftSha256
  }

  const { dimensionSection, promptSlice } = await resolvePreparePromptAndDimension({
    snapshot,
    projectPath,
    normalized,
    deps,
    matchedDraft,
    matchedDraftSha256,
  })
  const effectiveConfig = cloneSnapshotValue(snapshot.effectiveConfig)

  assertPrepareEndIntegrityAndUpdateCache({
    projectPath,
    deps,
    cache,
    now,
    configBaseline,
    snapshot,
    cacheHit,
  })

  return buildPrepareWriteContextResult({
    projectPath,
    normalized,
    configAtStart,
    effectiveNetworkEnabled,
    effectiveConfig,
    warnings,
    snapshot,
    cacheHit,
    planningView,
    matchedDraft,
    matchedDraftSha256,
    dimensionSection,
    promptSlice,
  })
}
