/**
 * `context.inspect` 的只读门面（native-context-readback 计划 C2）。
 *
 * 拆分架构：
 * - `context-inspection-projection.ts`：六维真源、公开配置白名单投影与 Pack 元数据。
 * - `context-inspection-prepare.ts`：`context.prepare_write` 写作前零 LLM 准备门面。
 * - 本文件：`context.inspect` 入口及其对外公共 API（显式具名重导出）。
 */

import { resolveReviewChapterMaxChars } from "@/lib/novel/chapter"
import { type BuildContextOptions, type ContextPack } from "@/lib/novel/context"
import { assessGoldScaleReadiness } from "@/lib/novel/de-ai"
import { computeCheckpointDigest, stableCheckpointStringify } from "@/lib/novel/pipeline"
import {
  SIX_REVIEW_DIMENSION_ORDER,
  SIX_REVIEW_DIMENSIONS,
  buildDimensionReviewPrompt,
  type SixReviewDimensionKey,
} from "@/lib/novel/review"

import {
  DEFAULT_PROMPT_PAGE_CHARS,
  DISCARD_TELEMETRY_SINK,
  MAX_PROMPT_PAGE_CHARS,
  SIX_DIMENSION_KEYS,
  buildPackMetadata,
  cloneSnapshotValue,
  copySerializable,
  defaultInspectionRuntimeDeps,
  isSixReviewDimensionKey,
  loadInspectionGold,
  projectEffectiveConfig,
  type ContextRuntimeConfig,
  type FrozenDimensionPrompt,
  type GoldMaterials,
  type InspectionGoldSnapshot,
  type PackMetadata,
} from "./context-inspection-projection"
import {
  MAX_PREPARE_CACHE_ENTRIES,
  PREPARE_CACHE_TTL_MS,
  PREPARE_RETRIEVAL_MODES,
  createPrepareWriteCache,
  normalizePrepareWriteContextParams,
  runPrepareWriteContext,
  runWithLocalOnlyRetrieval,
  type NormalizedPrepareWriteContextParams,
  type PrepareRetrievalMode,
  type PrepareWriteCache,
  type PrepareWriteContextDeps,
  type PrepareWriteContextParams,
  type PrepareWriteContextResult,
} from "./context-inspection-prepare"

export {
  DEFAULT_PROMPT_PAGE_CHARS,
  MAX_PROMPT_PAGE_CHARS,
  SIX_DIMENSION_KEYS,
  isSixReviewDimensionKey,
  type ContextRuntimeConfig,
}
export {
  MAX_PREPARE_CACHE_ENTRIES,
  PREPARE_CACHE_TTL_MS,
  PREPARE_RETRIEVAL_MODES,
  createPrepareWriteCache,
  normalizePrepareWriteContextParams,
  runPrepareWriteContext,
  runWithLocalOnlyRetrieval,
  type NormalizedPrepareWriteContextParams,
  type PrepareRetrievalMode,
  type PrepareWriteCache,
  type PrepareWriteContextDeps,
  type PrepareWriteContextParams,
  type PrepareWriteContextResult,
}

// ── 缓存与任务常量 ──────────────────────────────────────────────────────────

/** 回读批次只存本模块内存；TTL 是快照寿命，不是请求超时。 */
export const INSPECTION_CACHE_TTL_MS = 5 * 60_000
export const MAX_INSPECTION_CACHE_ENTRIES = 8

/** 默认 `task`（与深章六维审查的调用形态一致；调用方也可显式传入冻结任务）。 */
export function defaultInspectionTask(chapterNumber: number): string {
  return `六维审查第${chapterNumber}章`
}

// ── 请求与依赖接口 ──────────────────────────────────────────────────────────

/** 选定的章节条目（由状态桥用既有 `chapter-list` 解析逻辑给出，不接受任意路径）。 */
export interface InspectedChapter {
  /** 1 起序号（按既有章节排序）。 */
  index: number
  /** 文件名中的章号（`chapter-003.md` / `第170章-*.md` → 3 / 170）。 */
  number: number
  name: string
  path: string
}

export interface ContextInspectionRequest {
  projectPath: string
  chapter: InspectedChapter
  /** 状态桥透传的原始参数对象（本模块自行校验，桥不解释）。 */
  params: Record<string, unknown>
  /**
   * 桥独占的最终目录/章身份复查。仅内部 TS 接线，不是 MCP 参数或响应。
   * 必须在正文/完整配置终检前完成，以免最外层目录 await 越过终检。
   */
  recheckChapter?: () => Promise<void>
}

interface ContextInspectionSnapshot {
  projectPath: string
  chapter: InspectedChapter
  chapterText: string
  textSha256: string
  privateConfigFingerprint: string
  task: string
  allowRetrievalNetwork: boolean
  hardInjectEnabled: boolean
  pack: ContextPack
  packMetadata: PackMetadata
  effectiveConfig: Record<string, unknown>
  gold: InspectionGoldSnapshot
  prompts: Map<SixReviewDimensionKey, Promise<FrozenDimensionPrompt>>
  createdAt: number
  expiresAt: number
}

export type ContextInspectionCache = Map<string, ContextInspectionSnapshot>

/** 测试可隔离缓存容器；生产只使用下面的模块级短期缓存，不落盘。 */
export function createContextInspectionCache(): ContextInspectionCache {
  return new Map()
}

const defaultInspectionCache = createContextInspectionCache()

export interface ContextInspectionDeps {
  /** 当前打开的项目路径（用于「项目在回读期间被切换」的显式拒绝）。 */
  readProjectPath: () => string
  /** 读文件（生产是 Tauri `readFile`）。 */
  readFileText: (path: string) => Promise<string>
  /** 读实际生效配置（生产是 `useWikiStore.getState()`）。 */
  readRuntimeConfig: () => ContextRuntimeConfig
  /** 生产 `buildContextPack`（测试可注入探针，断言调用次数与 DI 参数）。 */
  buildContextPack: (
    projectPath: string,
    task: string,
    chapterNumber: number | undefined,
    options: BuildContextOptions,
  ) => Promise<ContextPack>
  /** 生产 gold-scale 只读材料加载（不造 human gold）。 */
  loadGoldMaterials: (projectPath: string) => Promise<GoldMaterials>
  /** 生产 readiness 纯函数；测试可注入意外异常。 */
  assessGoldReadiness?: typeof assessGoldScaleReadiness
  /** 测试可注入独立容器和时钟；都不改变生产 TTL / 容量。 */
  inspectionCache?: ContextInspectionCache
  now?: () => number
}

const defaultDeps: ContextInspectionDeps = {
  ...defaultInspectionRuntimeDeps,
}

// ── 参数校验 ────────────────────────────────────────────────────────────────

interface NormalizedParams {
  inspectionId?: string
  task: string
  includePack: boolean
  dimension?: SixReviewDimensionKey
  includeChapter: boolean
  allowRetrievalNetwork: boolean
  promptOffset: number
  promptLimit: number
}

const CONTEXT_INSPECT_PARAM_KEYS = new Set([
  "chapter", "task", "inspectionId", "includePack", "dimension", "includeChapter",
  "allowRetrievalNetwork", "promptOffset", "promptLimit",
])

function optionalBoolean(
  params: Record<string, unknown>,
  field: string,
  fallback: boolean,
): boolean {
  const raw = params[field]
  if (raw === undefined) return fallback
  if (typeof raw !== "boolean") {
    throw new Error(`context.inspect 的 ${field} 必须是 boolean，收到 ${typeof raw}`)
  }
  return raw
}

function optionalNonNegativeInt(
  params: Record<string, unknown>,
  field: string,
  fallback: number,
): number {
  const raw = params[field]
  if (raw === undefined) return fallback
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0) {
    throw new Error(`context.inspect 的 ${field} 必须是 >=0 的整数`)
  }
  return raw
}

function normalizeParams(params: Record<string, unknown>, chapterNumber: number): NormalizedParams {
  for (const key of Object.keys(params)) {
    if (!CONTEXT_INSPECT_PARAM_KEYS.has(key)) {
      throw new Error(`context.inspect 的参数未知：${key}`)
    }
  }
  if (params.chapter !== undefined &&
      (typeof params.chapter !== "string" || params.chapter.trim() === "")) {
    throw new Error("context.inspect 的 chapter 必须是非空字符串")
  }
  const inspectionId = params.inspectionId
  if (inspectionId !== undefined &&
      (typeof inspectionId !== "string" || inspectionId.trim() === "")) {
    throw new Error("context.inspect 的 inspectionId 必须是非空字符串")
  }
  const rawTask = params.task
  let task: string
  if (rawTask === undefined) {
    task = defaultInspectionTask(chapterNumber)
  } else if (typeof rawTask !== "string" || rawTask.trim() === "") {
    throw new Error("context.inspect 的 task 必须是非空字符串")
  } else {
    task = rawTask
  }

  let dimension: SixReviewDimensionKey | undefined
  const rawDimension = params.dimension
  if (rawDimension !== undefined) {
    if (!isSixReviewDimensionKey(rawDimension)) {
      throw new Error(
        `context.inspect 的 dimension 非法：${String(rawDimension)}。` +
          `合法值只能来自生产常量 SIX_REVIEW_DIMENSION_ORDER：${SIX_REVIEW_DIMENSION_ORDER.join(", ")}`,
      )
    }
    dimension = rawDimension
  }

  const promptLimit = optionalNonNegativeInt(params, "promptLimit", DEFAULT_PROMPT_PAGE_CHARS)
  if (promptLimit < 1 || promptLimit > MAX_PROMPT_PAGE_CHARS) {
    throw new Error(
      `context.inspect 的 promptLimit 必须在 1..${MAX_PROMPT_PAGE_CHARS}，收到 ${promptLimit}`,
    )
  }

  return {
    inspectionId,
    task,
    includePack: optionalBoolean(params, "includePack", false),
    dimension,
    includeChapter: optionalBoolean(params, "includeChapter", false),
    allowRetrievalNetwork: optionalBoolean(params, "allowRetrievalNetwork", false),
    promptOffset: optionalNonNegativeInt(params, "promptOffset", 0),
    promptLimit,
  }
}

// ── 主入口与辅助 ────────────────────────────────────────────────────────────

export interface ContextInspectionResult {
  projectPath: string
  inspectionId?: string
  inspection?: {
    createdAt: number
    expiresAt: number
    cacheHit: boolean
    snapshotScope: "one-production-build-with-frozen-pack-and-gold"
    externalSourcesRevalidated: false
    acceptOrIngestRequiresNewInspection: true
    goldMaterialsSoftFailed: boolean
    goldMaterialsDiagnostic: InspectionGoldSnapshot["diagnostic"]
  }
  chapter: {
    index: number
    number: number
    name: string
    path: string
    chars: number
    charsDomain: "utf16-code-units"
    textSha256: string
    textHashDomain: string
  }
  effectiveConfig: Record<string, unknown>
  reviewWindow: { maxChars: number; chapterWindowOmitted: boolean }
  contextPackBuilt: boolean
  packMetadata?: PackMetadata
  buildPolicy?: {
    telemetryDiscarded: boolean
    retrievalNetworkAllowed: boolean
    effectiveNetworkEnabled: boolean
    zeroIoClaimed: false
    buildTriggered: boolean
  }
  /** 显式 `includePack=true` 时的**实际完整** ContextPack（生产 renderer 字段全在）。 */
  contextPack?: ContextPack
  /** 显式 `includeChapter=true` 时经既有 Tauri FS 读到的完整原文。 */
  chapterText?: string
  /** 显式 `dimension` 时的生产 user 分析 prompt 分页视图。 */
  dimension?: {
    key: SixReviewDimensionKey
    promptKind: "production-user-analysis-prompt"
    promptScope: "base-production-user-analysis-prompt"
    runtimeSkillHookFragmentsApplied: false
    goldReadinessHintSource: "assessGoldScaleReadiness.promptHint"
    systemPromptIncluded: false
    hardInjectEnabled: boolean
    goldAnchorCount: number
    goldMaterialsSoftFailed: boolean
    goldMaterialsDiagnostic: InspectionGoldSnapshot["diagnostic"]
    prompt: string
    pageOffset: number
    pageChars: number
    totalChars: number
    nextOffset: number | null
    responseTruncated: boolean
    chapterWindowOmitted: boolean
    promptSha256: string
    pageSha256: string
    algorithms: { promptSha256: string; pageSha256: string }
    offsetDomain: "utf16-code-units"
  }
}

/** 结构化漂移错误：调用方必须重跑，不能拿两份不一致的快照当一次回读。 */
function driftError(what: string): Error {
  return new Error(
    `context.inspect 拒绝：${what}在回读期间发生变化。` +
      `回读要求项目/配置/正文稳定；请重跑一次并把两次结果分开使用。`,
  )
}

/** 序号也是身份的一部分：前面插入章节时，路径不变也必须拒绝旧定位。 */
export function sameInspectedChapter(a: InspectedChapter, b: InspectedChapter): boolean {
  return a.path === b.path && a.name === b.name && a.index === b.index && a.number === b.number
}

function getFrozenDimensionPrompt(
  snapshot: ContextInspectionSnapshot,
  dimension: SixReviewDimensionKey,
): Promise<FrozenDimensionPrompt> {
  const cached = snapshot.prompts.get(dimension)
  if (cached) return cached
  const definition = SIX_REVIEW_DIMENSIONS[dimension]
  if (!definition) throw new Error(`context.inspect 缺少六维定义：${dimension}`)
  // 只复用生产基座，不注册 runtime hooks，也不宣称完整 live wire parity。
  const prompt = buildDimensionReviewPrompt(snapshot.pack, snapshot.chapterText, definition, {
    goldAnchors: snapshot.gold.materials.merged,
    goldReadinessHint: snapshot.gold.promptHint,
    hardInjectEnabled: snapshot.hardInjectEnabled,
  })
  const pending = computeCheckpointDigest(prompt).then((promptSha256) => ({ prompt, promptSha256 }))
  snapshot.prompts.set(dimension, pending)
  return pending
}

async function buildDimensionPage(input: {
  snapshot: ContextInspectionSnapshot
  dimension: SixReviewDimensionKey
  promptOffset: number
  promptLimit: number
  chapterWindowOmitted: boolean
}): Promise<NonNullable<ContextInspectionResult["dimension"]>> {
  const { prompt, promptSha256 } = await getFrozenDimensionPrompt(input.snapshot, input.dimension)

  const totalChars = prompt.length
  if (input.promptOffset > totalChars) {
    throw new Error(
      `context.inspect 的 promptOffset 超出 prompt 长度（offset=${input.promptOffset}, totalChars=${totalChars}）`,
    )
  }
  const page = prompt.slice(input.promptOffset, input.promptOffset + input.promptLimit)
  const consumed = input.promptOffset + page.length
  const nextOffset = consumed < totalChars ? consumed : null

  return {
    key: input.dimension,
    promptKind: "production-user-analysis-prompt",
    promptScope: "base-production-user-analysis-prompt",
    runtimeSkillHookFragmentsApplied: false,
    goldReadinessHintSource: "assessGoldScaleReadiness.promptHint",
    systemPromptIncluded: false,
    hardInjectEnabled: input.snapshot.hardInjectEnabled,
    goldAnchorCount: input.snapshot.gold.materials.merged.length,
    goldMaterialsSoftFailed: input.snapshot.gold.softFailed,
    goldMaterialsDiagnostic: input.snapshot.gold.diagnostic,
    prompt: page,
    pageOffset: input.promptOffset,
    pageChars: page.length,
    totalChars,
    nextOffset,
    responseTruncated: nextOffset !== null,
    chapterWindowOmitted: input.chapterWindowOmitted,
    promptSha256,
    pageSha256:
      input.promptOffset === 0 && page.length === totalChars
        ? promptSha256
        : await computeCheckpointDigest(page),
    algorithms: {
      promptSha256: "sha256-utf8 of full base production user analysis prompt",
      pageSha256: "sha256-utf8 of this page",
    },
    offsetDomain: "utf16-code-units",
  }
}

function resolveInspectionCacheHit(input: {
  inspectionId: string
  projectPath: string
  chapter: InspectedChapter
  params: NormalizedParams
  cache: ContextInspectionCache
  now: () => number
  rejectDrift: (what: string) => never
}): ContextInspectionSnapshot {
  const { inspectionId, projectPath, chapter, params, cache, now, rejectDrift } = input
  const snapshot = cache.get(inspectionId)
  if (!snapshot) {
    throw new Error("context.inspect 拒绝：inspectionId 未知或已失效；请新建 inspection，不会静默重建")
  }
  if (snapshot.expiresAt <= now()) {
    cache.delete(inspectionId)
    throw new Error("context.inspect 拒绝：inspectionId 已过期；请新建 inspection，不会静默重建")
  }
  if (snapshot.projectPath !== projectPath) rejectDrift("inspectionId 的项目")
  if (!sameInspectedChapter(snapshot.chapter, chapter)) rejectDrift("inspectionId 的章节定位")
  if (snapshot.task !== params.task) rejectDrift("inspectionId 的冻结 task")
  if (snapshot.allowRetrievalNetwork !== params.allowRetrievalNetwork) {
    rejectDrift("inspectionId 的检索网络策略")
  }
  return snapshot
}

async function buildFreshInspectionSnapshot(input: {
  projectPath: string
  chapter: InspectedChapter
  chapterText: string
  textSha256: string
  privateConfigFingerprint: string
  params: NormalizedParams
  configAtStart: ContextRuntimeConfig
  deps: ContextInspectionDeps
  now: () => number
}): Promise<{ inspectionId: string; snapshot: ContextInspectionSnapshot }> {
  const {
    projectPath,
    chapter,
    chapterText,
    textSha256,
    privateConfigFingerprint,
    params,
    configAtStart,
    deps,
    now,
  } = input
  const options: BuildContextOptions = {
    llmConfig: configAtStart.llmConfig,
    novelConfig: configAtStart.novelConfig,
    novelMode: configAtStart.novelMode,
    embeddingConfig: configAtStart.embeddingConfig,
    rerankConfig: configAtStart.rerankConfig,
    revisionFeedbackWindowConfig: configAtStart.revisionFeedbackWindowConfig,
    telemetrySink: DISCARD_TELEMETRY_SINK,
  }
  const [rawPack, gold, effectiveConfig] = await Promise.all([
    deps.buildContextPack(projectPath, params.task, chapter.number, options),
    loadInspectionGold(projectPath, deps),
    projectEffectiveConfig(configAtStart),
  ])
  const pack = copySerializable(rawPack)
  const packMetadata = await buildPackMetadata(pack, {
    maxContextSize: configAtStart.llmConfig.maxContextSize,
    contextTokenBudget: configAtStart.novelConfig.contextTokenBudget,
    chapterNumber: chapter.number,
  })
  const createdAt = now()
  const inspectionId = crypto.randomUUID()
  return {
    inspectionId,
    snapshot: {
      projectPath,
      chapter,
      chapterText,
      textSha256,
      privateConfigFingerprint,
      task: params.task,
      allowRetrievalNetwork: params.allowRetrievalNetwork,
      hardInjectEnabled:
        configAtStart.novelConfig.hardInjectEnabled !== undefined
          ? configAtStart.novelConfig.hardInjectEnabled === true
          : configAtStart.novelConfig.retrieval?.hardInjectEnabled === true,
      pack,
      packMetadata,
      effectiveConfig,
      gold,
      prompts: new Map(),
      createdAt,
      expiresAt: createdAt + INSPECTION_CACHE_TTL_MS,
    },
  }
}

async function populateSnapshotInspectionResult(input: {
  result: ContextInspectionResult
  inspectionId: string | undefined
  snapshot: ContextInspectionSnapshot
  params: NormalizedParams
  cacheHit: boolean
  needsBuild: boolean
  effectiveNetworkEnabled: boolean
  chapterWindowOmitted: boolean
}): Promise<void> {
  const {
    result,
    inspectionId,
    snapshot,
    params,
    cacheHit,
    needsBuild,
    effectiveNetworkEnabled,
    chapterWindowOmitted,
  } = input
  result.inspectionId = inspectionId
  result.inspection = {
    createdAt: snapshot.createdAt,
    expiresAt: snapshot.expiresAt,
    cacheHit,
    snapshotScope: "one-production-build-with-frozen-pack-and-gold",
    // Canon / 其他外部文件没有全面复核；accept / ingest 后应显式新建批次。
    externalSourcesRevalidated: false,
    acceptOrIngestRequiresNewInspection: true,
    goldMaterialsSoftFailed: snapshot.gold.softFailed,
    goldMaterialsDiagnostic: snapshot.gold.diagnostic,
  }
  result.packMetadata = cloneSnapshotValue(snapshot.packMetadata)
  result.buildPolicy = {
    telemetryDiscarded: true,
    retrievalNetworkAllowed: params.allowRetrievalNetwork,
    effectiveNetworkEnabled,
    zeroIoClaimed: false,
    buildTriggered: needsBuild,
  }
  if (params.includePack) {
    result.contextPack = cloneSnapshotValue(snapshot.pack)
  }
  if (params.dimension !== undefined) {
    result.dimension = await buildDimensionPage({
      snapshot,
      dimension: params.dimension,
      promptOffset: params.promptOffset,
      promptLimit: params.promptLimit,
      chapterWindowOmitted,
    })
  }
}

async function assertInspectEndIntegrityAndUpdateCache(input: {
  request: ContextInspectionRequest
  projectPath: string
  readChapterText: () => Promise<string>
  textSha256: string
  configBaseline: string
  deps: ContextInspectionDeps
  rejectDrift: (what: string) => never
  snapshot: ContextInspectionSnapshot | undefined
  inspectionId: string | undefined
  needsBuild: boolean
  cache: ContextInspectionCache
  now: () => number
}): Promise<void> {
  const {
    request,
    projectPath,
    readChapterText,
    textSha256,
    configBaseline,
    deps,
    rejectDrift,
    snapshot,
    inspectionId,
    needsBuild,
    cache,
    now,
  } = input
  // 桥独占的最终目录 / 章身份复查必须在正文与完整配置终检前完成。
  if (request.recheckChapter) {
    try {
      await request.recheckChapter()
    } catch (error) {
      if (inspectionId !== undefined) cache.delete(inspectionId)
      throw error
    }
  }

  const textAtEnd = await readChapterText()
  if ((await computeCheckpointDigest(textAtEnd)) !== textSha256) rejectDrift("章节正文")
  if (stableCheckpointStringify(deps.readRuntimeConfig()) !== configBaseline) rejectDrift("生效配置")
  if (deps.readProjectPath() !== projectPath) rejectDrift("项目")
  if (snapshot && snapshot.expiresAt <= now()) {
    if (inspectionId !== undefined) cache.delete(inspectionId)
    throw new Error("context.inspect 拒绝：inspectionId 在回读期间已过期；请新建 inspection，不会静默重建")
  }
  if (needsBuild && snapshot && inspectionId !== undefined) {
    const currentTime = now()
    for (const [id, entry] of cache) {
      if (entry.expiresAt <= currentTime) cache.delete(id)
    }
    while (cache.size >= MAX_INSPECTION_CACHE_ENTRIES) {
      const oldestId = cache.keys().next().value
      if (oldestId === undefined) break
      cache.delete(oldestId)
    }
    cache.set(inspectionId, snapshot)
  }
}

/**
 * 执行一次只读回读。
 *
 * @throws Error（由状态桥转成 `{ok:false,error}`）——参数非法、网络未授权、
 *   或项目/配置/正文漂移一律显式失败，绝不返回「看起来成功」的部分结果。
 */
export async function inspectContext(
  request: ContextInspectionRequest,
  deps: ContextInspectionDeps = defaultDeps,
): Promise<ContextInspectionResult> {
  const { projectPath, chapter: chapterRequest } = request
  if (!projectPath || projectPath.trim() === "") {
    throw new Error("context.inspect 需要已打开的项目")
  }
  if (!chapterRequest || typeof chapterRequest.path !== "string" || chapterRequest.path.trim() === "") {
    throw new Error("context.inspect 需要已解析的章节条目")
  }
  if (!request.params || typeof request.params !== "object" || Array.isArray(request.params)) {
    throw new Error("context.inspect 的 params 必须是对象")
  }

  const chapter = { ...chapterRequest }
  const params = normalizeParams(request.params, chapter.number)
  const cache = deps.inspectionCache ?? defaultInspectionCache
  const now = deps.now ?? Date.now
  let inspectionId = params.inspectionId
  let snapshot: ContextInspectionSnapshot | undefined
  const rejectDrift = (what: string): never => {
    if (inspectionId !== undefined) cache.delete(inspectionId)
    throw driftError(what)
  }

  if (inspectionId !== undefined) {
    snapshot = resolveInspectionCacheHit({
      inspectionId,
      projectPath,
      chapter,
      params,
      cache,
      now,
      rejectDrift,
    })
  }
  const cacheHit = snapshot !== undefined

  if (deps.readProjectPath() !== projectPath) {
    rejectDrift("项目")
  }

  const configAtStart = deps.readRuntimeConfig()
  const configBaseline = stableCheckpointStringify(configAtStart)
  const needsPack = params.includePack || params.dimension !== undefined || inspectionId !== undefined
  const privateConfigFingerprint = needsPack ? await computeCheckpointDigest(configBaseline) : ""
  if (snapshot && snapshot.privateConfigFingerprint !== privateConfigFingerprint) {
    rejectDrift("inspectionId 的生效配置")
  }

  const readChapterText = async (): Promise<string> => {
    try {
      return await deps.readFileText(chapter.path)
    } catch (error) {
      if (inspectionId !== undefined) cache.delete(inspectionId)
      throw error
    }
  }
  const chapterText = await readChapterText()
  const textSha256 = await computeCheckpointDigest(chapterText)
  if (snapshot && snapshot.textSha256 !== textSha256) rejectDrift("inspectionId 的章节正文")
  const maxChars = resolveReviewChapterMaxChars()
  const chapterWindowOmitted = chapterText.length > maxChars

  const needsBuild = needsPack && snapshot === undefined
  const effectiveNetworkEnabled = configAtStart.embeddingConfig.enabled || configAtStart.rerankConfig.enabled
  if (needsBuild && effectiveNetworkEnabled && !params.allowRetrievalNetwork) {
    throw new Error(
      "context.inspect 拒绝构建：当前生效配置启用了 embedding/rerank 检索网络，" +
        "但调用方未显式传 allowRetrievalNetwork=true。" +
        "回读不会为了「看起来只读」而把配置改成 disabled（那会伪造生产 parity）。",
    )
  }

  if (needsBuild) {
    const fresh = await buildFreshInspectionSnapshot({
      projectPath,
      chapter,
      chapterText,
      textSha256,
      privateConfigFingerprint,
      params,
      configAtStart,
      deps,
      now,
    })
    inspectionId = fresh.inspectionId
    snapshot = fresh.snapshot
  }

  const effectiveConfig =
    snapshot !== undefined
      ? cloneSnapshotValue(snapshot.effectiveConfig)
      : await projectEffectiveConfig(configAtStart)
  const result: ContextInspectionResult = {
    projectPath,
    chapter: {
      index: chapter.index,
      number: chapter.number,
      name: chapter.name,
      path: chapter.path,
      chars: chapterText.length,
      charsDomain: "utf16-code-units",
      textSha256,
      textHashDomain: "sha256-utf8-of-exact-file-text (no BOM/newline/frontmatter normalization)",
    },
    effectiveConfig,
    reviewWindow: { maxChars, chapterWindowOmitted },
    contextPackBuilt: snapshot !== undefined,
  }
  if (params.includeChapter) result.chapterText = chapterText
  if (snapshot !== undefined) {
    await populateSnapshotInspectionResult({
      result,
      inspectionId,
      snapshot,
      params,
      cacheHit,
      needsBuild,
      effectiveNetworkEnabled,
      chapterWindowOmitted,
    })
  }

  await assertInspectEndIntegrityAndUpdateCache({
    request,
    projectPath,
    readChapterText,
    textSha256,
    configBaseline,
    deps,
    rejectDrift,
    snapshot,
    inspectionId,
    needsBuild,
    cache,
    now,
  })
  return result
}
