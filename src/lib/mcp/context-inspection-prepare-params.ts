/**
 * `context.prepare_write` 参数校验、类型契约、缓存类型与文本分页辅助（从 `context-inspection-prepare.ts` 拆分）。
 */

import { parseChapterOrdinal, readDraftChapterNumber } from "@/lib/novel/chapter"
import type { BuildContextOptions, ChapterPlanView, ContextPack } from "@/lib/novel/context"
import type { ChapterDraft } from "@/lib/novel/control-plane"
import { assessGoldScaleReadiness } from "@/lib/novel/de-ai"
import { computeCheckpointDigest } from "@/lib/novel/pipeline"
import { SIX_REVIEW_DIMENSION_ORDER, type SixReviewDimensionKey } from "@/lib/novel/review"

import {
  DEFAULT_PROMPT_PAGE_CHARS,
  MAX_PROMPT_PAGE_CHARS,
  isSixReviewDimensionKey,
  type ContextRuntimeConfig,
  type FrozenDimensionPrompt,
  type GoldMaterials,
  type InspectionGoldSnapshot,
  type PackMetadata,
} from "./context-inspection-projection"

const PREPARE_DRAFT_ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/

export const PREPARE_DISK_FINGERPRINT_FILES = [
  "book-rules.md",
  "secrecy-locks.json",
  "characters-store.json",
  "plot-store.json",
  "outline-model.json",
  "writing-style.md",
] as const

/** 冷盲审态剥离写作态剧透与前审反馈段，避免污染独立六维审查。 */
export function stripSpoilerFieldsForBlindReview(pack: ContextPack): ContextPack {
  return {
    ...pack,
    revisionDirectives: "",
    outline: "",
    nextChapterAdvice: "",
    foreshadowingStates: "",
  }
}

export const PREPARE_RETRIEVAL_MODES = ["local_only", "configured_network"] as const
export type PrepareRetrievalMode = (typeof PREPARE_RETRIEVAL_MODES)[number]

/** `context.prepare_write` 短期内存批次缓存 TTL（5 分钟）与最大条目数。 */
export const PREPARE_CACHE_TTL_MS = 5 * 60_000
export const MAX_PREPARE_CACHE_ENTRIES = 8

export interface PrepareWriteSnapshot {
  prepareId: string
  projectPath: string
  targetChapter: number
  asOfChapter: number
  povCharacter?: string
  existingChapterCount: number
  isNewBook: boolean
  task: string
  retrievalMode: PrepareRetrievalMode
  allowRetrievalNetwork: boolean
  effectiveNetworkEnabled: boolean
  privateConfigFingerprint: string
  hardInjectEnabled: boolean
  pack: ContextPack
  packMetadata: PackMetadata
  fullWritingPrompt: string
  fullWritingPromptSha256: string
  effectiveConfig: Record<string, unknown>
  planningView?: ChapterPlanView | null
  planningViewLoaded: boolean
  planningViewWarning: string | null
  gold?: InspectionGoldSnapshot
  initialDraftId?: string
  initialDraftSha256?: string
  dimensionPrompts: Map<string, Promise<FrozenDimensionPrompt>>
  createdAt: number
  expiresAt: number
}

export type PrepareWriteCache = Map<string, PrepareWriteSnapshot>

/** 测试可隔离 prepare 缓存容器；生产只使用模块级 5 分钟内存缓存，不落盘。 */
export function createPrepareWriteCache(): PrepareWriteCache {
  return new Map()
}

const CONTEXT_PREPARE_PARAM_KEYS = new Set([
  "prepareId",
  "page",
  "targetChapter",
  "asOfChapter",
  "povCharacter",
  "draftId",
  "task",
  "includePack",
  "includeDraft",
  "includePlanningView",
  "dimension",
  "retrievalMode",
  "allowRetrievalNetwork",
  "offset",
  "limit",
])

/**
 * `local_only` 检索透传包装（历史全局 store 守卫已移除；实际离线语义经 DI `options.offlineMode: true` 逐层透传）。
 */
export async function runWithLocalOnlyRetrieval<T>(fn: () => Promise<T>): Promise<T> {
  return await fn()
}

export interface PrepareWriteContextParams {
  prepareId?: string
  page?: number
  targetChapter?: number
  asOfChapter?: number
  povCharacter?: string
  draftId?: string
  task?: string
  includePack?: boolean
  includeDraft?: boolean
  includePlanningView?: boolean
  dimension?: string
  retrievalMode?: PrepareRetrievalMode
  allowRetrievalNetwork?: boolean
  offset?: number
  limit?: number
}

export interface NormalizedPrepareWriteContextParams {
  prepareId?: string
  page?: number
  targetChapter?: number
  asOfChapter?: number
  povCharacter?: string
  draftId?: string
  task?: string
  includePack: boolean
  includeDraft: boolean
  includePlanningView: boolean
  dimension?: SixReviewDimensionKey
  retrievalMode?: PrepareRetrievalMode
  allowRetrievalNetwork: boolean
  allowRetrievalNetworkExplicit: boolean
  offset: number
  limit: number
}

export interface PrepareWriteContextDeps {
  readProjectPath: () => string
  readRuntimeConfig: () => ContextRuntimeConfig
  listChapters: (projectPath: string) => Promise<Array<{ name: string; path: string }>>
  listDrafts: (projectPath: string) => Promise<ChapterDraft[]>
  /** 可选 O(1) 单草稿直读（缺省时若未覆盖 `listDrafts` 则默认 `readChapterDraftById`，否则回退 `listDrafts`）。 */
  readDraft?: (projectPath: string, draftId: string) => Promise<ChapterDraft | null>
  /** 可选只读文件读取器（供磁盘指纹整文件哈希校验复用与测试注入）。 */
  readFileText?: (path: string) => Promise<string>
  buildContextPack: (
    projectPath: string,
    task: string,
    chapterNumber: number | undefined,
    options: BuildContextOptions,
  ) => Promise<ContextPack>
  buildChapterPlan: (
    projectPath: string,
    chapterNumber: number,
    options?: { povCharacter?: string },
  ) => Promise<ChapterPlanView>
  loadGoldMaterials: (projectPath: string) => Promise<GoldMaterials>
  assessGoldReadiness?: typeof assessGoldScaleReadiness
  /** 纯内存本地只读检索守卫（默认使用模块级引用计数 `runWithLocalOnlyRetrieval`）。 */
  runWithLocalOnlyRetrieval?: <T>(fn: () => Promise<T>) => Promise<T>
  /** 测试可注入独立 prepare 缓存容器与时钟（生产固定 5 分钟 TTL / 8 条容量）。 */
  prepareCache?: PrepareWriteCache
  now?: () => number
}

export interface PrepareWriteContextResult {
  projectPath: string
  /** 批次缓存键（5 分钟内存 TTL，跨分页/跨六维复用同一 ContextPack 与 gold）。 */
  prepareId: string
  prepareCache: {
    hit: boolean
    createdAt: number
    expiresAt: number
    ttlMs: number
  }
  mode: "new_book_chapter_1" | "next_chapter" | "draft_review"
  targetChapter: number
  /** Wave A additive: 严格只读状态切片截止章（<= targetChapter - 1）。 */
  stateLedgerSlice?: {
    targetChapter: number
    asOfChapter: number
    strictBeforeTarget: true
  }
  existingChapterCount: number
  isNewBook: boolean
  task: string
  novelMode: boolean
  /** 显式告警摘要（如 `novelMode=false` 或规划视图降级）；无告警时为 null。 */
  warning: string | null
  warnings: string[]
  effectiveConfig: Record<string, unknown>
  buildPolicy: {
    telemetryDiscarded: true
    retrievalMode: PrepareRetrievalMode
    retrievalNetworkAllowed: boolean
    effectiveNetworkEnabled: boolean
    networkRetrievalSkipped: boolean
    zeroIoClaimed: false
    llmCalls: 0
    diskWrites: 0
  }
  contextPackBuilt: boolean
  packMetadata: PackMetadata
  /** 仅 `includePack === true` 时返回完整独立副本。 */
  contextPack?: ContextPack
  /** Wave C additive: 命中近 3-5 章原型去重指纹时附带（缺省不出现，保持旧结果形状）。 */
  archetypeFingerprints?: NonNullable<ContextPack["archetypeFingerprintsData"]>
  /** 仅 `includePlanningView !== false` 时返回零 LLM 规划视图（降级安全）。 */
  planningView?: ChapterPlanView | null
  /** 字符分页的写作上下文提示词切片。 */
  prompt: {
    text: string
    offset: number
    limit: number
    pageChars: number
    totalChars: number
    hasMore: boolean
    nextOffset: number | null
    promptSha256: string
    pageSha256: string
    offsetDomain: "utf16-code-units"
  }
  /** 传入 `draftId` 时的待审草稿元信息。 */
  draft?: {
    draftId: string
    chapterName: string
    chapterNumber: number | null
    status: ChapterDraft["status"]
    createdAt: number
    chars: number
    partial: boolean
    textSha256: string
  }
  /** 仅传入 `draftId` 且 `includeDraft === true` 时返回完整草稿正文。 */
  draftText?: string
  /** 仅传入 `dimension` 时返回六维评审标准（若同时传 `draftId` 则含生产六维分页审查 prompt）。 */
  dimension?: {
    key: SixReviewDimensionKey
    label: string
    objective: string
    stages: string[]
    checks: string[]
    reviewPromptBuilt: boolean
    note?: string
    promptKind?: "production-user-analysis-prompt"
    prompt?: string
    offset?: number
    limit?: number
    pageChars?: number
    totalChars?: number
    hasMore?: boolean
    nextOffset?: number | null
    chapterWindowOmitted?: boolean
    goldAnchorCount?: number
    goldMaterialsSoftFailed?: boolean
    goldMaterialsDiagnostic?: InspectionGoldSnapshot["diagnostic"]
    promptSha256?: string
    pageSha256?: string
    offsetDomain?: "utf16-code-units"
  }
  /** 面向调用方的精简下一步流程指引（直接由准备门面生成，桥不改写）。 */
  workflowHint: string
  meta: {
    llmCalls: 0
    diskWrites: 0
  }
}

function prepareOptionalBoolean(
  params: Record<string, unknown>,
  field: string,
  fallback: boolean,
): boolean {
  const raw = params[field]
  if (raw === undefined) return fallback
  if (typeof raw !== "boolean") {
    throw new Error(`context.prepare_write 的 ${field} 必须是 boolean，收到 ${typeof raw}`)
  }
  return raw
}

function prepareOptionalNonNegativeInt(
  params: Record<string, unknown>,
  field: string,
  fallback: number,
): number {
  const raw = params[field]
  if (raw === undefined) return fallback
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0) {
    throw new Error(`context.prepare_write 的 ${field} 必须是 >= 0 的整数`)
  }
  return raw
}

function parseOptionalPrepareId(raw: unknown, field: "prepareId" | "draftId"): string | undefined {
  if (raw === undefined) return undefined
  if (typeof raw !== "string" || !PREPARE_DRAFT_ID_PATTERN.test(raw)) {
    throw new Error(`context.prepare_write 的 ${field} 非法（仅允许 1-128 位字母、数字、下划线或连字符）`)
  }
  return raw
}

function parseOptionalPrepareChapter(raw: unknown, field: "targetChapter" | "asOfChapter", min: number): number | undefined {
  if (raw === undefined) return undefined
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < min) {
    throw new Error(`context.prepare_write 的 ${field} 必须是 >= ${min} 的整数`)
  }
  return raw
}

function parsePrepareCoreFields(params: Record<string, unknown>): {
  prepareId?: string
  targetChapter?: number
  asOfChapter?: number
  povCharacter?: string
  draftId?: string
  task?: string
  dimension?: SixReviewDimensionKey
  retrievalMode?: PrepareRetrievalMode
} {
  const prepareId = parseOptionalPrepareId(params.prepareId, "prepareId")
  const targetChapter = parseOptionalPrepareChapter(params.targetChapter, "targetChapter", 1)
  const asOfChapter = parseOptionalPrepareChapter(params.asOfChapter, "asOfChapter", 0)
  if (asOfChapter !== undefined && targetChapter !== undefined && asOfChapter >= targetChapter) {
    throw new Error(
      `context.prepare_write 参数冲突：asOfChapter (${asOfChapter}) 必须严格小于 targetChapter (${targetChapter})，禁止读取当前章或未来章状态`,
    )
  }
  let povCharacter: string | undefined
  if (params.povCharacter !== undefined) {
    if (typeof params.povCharacter !== "string" || params.povCharacter.trim() === "" || params.povCharacter.trim().length > 80) {
      throw new Error("context.prepare_write 的 povCharacter 必须是 1..=80 字符的非空字符串")
    }
    povCharacter = params.povCharacter.trim()
  }
  const draftId = parseOptionalPrepareId(params.draftId, "draftId")

  let task: string | undefined
  if (params.task !== undefined) {
    if (typeof params.task !== "string" || params.task.trim() === "") {
      throw new Error("context.prepare_write 的 task 必须是非空字符串")
    }
    task = params.task
  }

  let dimension: SixReviewDimensionKey | undefined
  if (params.dimension !== undefined) {
    if (!isSixReviewDimensionKey(params.dimension)) {
      throw new Error(
        `context.prepare_write 的 dimension 非法：${String(params.dimension)}。` +
          `合法值只能来自生产常量 SIX_REVIEW_DIMENSION_ORDER：${SIX_REVIEW_DIMENSION_ORDER.join(", ")}`,
      )
    }
    dimension = params.dimension
  }

  let retrievalMode: PrepareRetrievalMode | undefined
  if (params.retrievalMode !== undefined) {
    if (params.retrievalMode !== "local_only" && params.retrievalMode !== "configured_network") {
      throw new Error(
        `context.prepare_write 的 retrievalMode 非法：${String(params.retrievalMode)}。` +
          `合法值：${PREPARE_RETRIEVAL_MODES.join(", ")}`,
      )
    }
    retrievalMode = params.retrievalMode
  }

  return { prepareId, targetChapter, asOfChapter, povCharacter, draftId, task, dimension, retrievalMode }
}

function parsePreparePagination(params: Record<string, unknown>): {
  page?: number
  offset: number
  limit: number
} {
  const hasExplicitOffset = params.offset !== undefined
  const hasExplicitPage = params.page !== undefined
  if (hasExplicitPage && hasExplicitOffset) {
    throw new Error("context.prepare_write 参数冲突：page 与 offset 不能同时传入")
  }

  let page: number | undefined
  if (hasExplicitPage) {
    if (typeof params.page !== "number" || !Number.isSafeInteger(params.page) || params.page < 1) {
      throw new Error("context.prepare_write 的 page 必须是 >= 1 的整数")
    }
    page = params.page
  }

  const limit = prepareOptionalNonNegativeInt(params, "limit", DEFAULT_PROMPT_PAGE_CHARS)
  if (limit < 1 || limit > MAX_PROMPT_PAGE_CHARS) {
    throw new Error(
      `context.prepare_write 的 limit 必须在 1..${MAX_PROMPT_PAGE_CHARS}，收到 ${limit}`,
    )
  }
  let offset: number
  if (page !== undefined) {
    const computedOffset = (page - 1) * limit
    if (!Number.isSafeInteger(computedOffset)) {
      throw new Error("context.prepare_write 的 page 与 limit 乘积超出安全整数范围")
    }
    offset = computedOffset
  } else {
    offset = prepareOptionalNonNegativeInt(params, "offset", 0)
  }

  return { page, offset, limit }
}

/** 校验并归一化 `context.prepare_write` 参数（可供状态桥在异步启动前做同步 fast-fail 校验）。 */
export function normalizePrepareWriteContextParams(
  params: Record<string, unknown>,
): NormalizedPrepareWriteContextParams {
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    throw new Error("context.prepare_write 的 params 必须是对象")
  }
  for (const key of Object.keys(params)) {
    if (!CONTEXT_PREPARE_PARAM_KEYS.has(key)) {
      throw new Error(`context.prepare_write 的参数未知：${key}`)
    }
  }

  const core = parsePrepareCoreFields(params)
  const allowRetrievalNetworkExplicit = params.allowRetrievalNetwork !== undefined
  const allowRetrievalNetwork = prepareOptionalBoolean(params, "allowRetrievalNetwork", false)

  if (core.retrievalMode === "local_only" && allowRetrievalNetworkExplicit && allowRetrievalNetwork) {
    throw new Error(
      "context.prepare_write 参数冲突：retrievalMode=local_only 与 allowRetrievalNetwork=true 不能同时传入",
    )
  }
  if (core.retrievalMode === "configured_network" && allowRetrievalNetworkExplicit && !allowRetrievalNetwork) {
    throw new Error(
      "context.prepare_write 参数冲突：retrievalMode=configured_network 与 allowRetrievalNetwork=false 不能同时传入",
    )
  }

  const pagination = parsePreparePagination(params)
  return {
    ...core,
    ...pagination,
    includePack: prepareOptionalBoolean(params, "includePack", false),
    includeDraft: prepareOptionalBoolean(params, "includeDraft", false),
    includePlanningView: prepareOptionalBoolean(params, "includePlanningView", true),
    allowRetrievalNetwork,
    allowRetrievalNetworkExplicit,
  }
}

export function buildPrepareWriteWorkflowHint(input: {
  prepareId: string
  mode: PrepareWriteContextResult["mode"]
  targetChapter: number
  matchedDraft?: ChapterDraft
  promptHasMore: boolean
  promptNextOffset: number | null
  dimensionSection?: PrepareWriteContextResult["dimension"]
}): string {
  if (input.mode === "draft_review" && input.matchedDraft) {
    const draftId = input.matchedDraft.id
    if (input.dimensionSection?.reviewPromptBuilt) {
      if (input.dimensionSection.hasMore) {
        return `草稿 ${draftId} 的「${input.dimensionSection.label}」审查 prompt 已分页返回，可传 prepareId="${input.prepareId}" 与 offset=${input.dimensionSection.nextOffset} 续读；完成后结合 gate.check_mechanical（detailLevel="compact"）输出修改建议，切勿直接改写正式章节。`
      }
      return `草稿 ${draftId} 的「${input.dimensionSection.label}」审查 prompt 已就绪（prepareId="${input.prepareId}"）；请先核对 gate.check_mechanical（detailLevel="compact"）结果（P0 > P1 > P2），再决定修订或通知用户在应用内审阅采纳。`
    }
    if (input.promptHasMore) {
      return `草稿 ${draftId} 审读上下文已分页返回，可传 prepareId="${input.prepareId}" 与 offset=${input.promptNextOffset} 续读；随后调用 gate.check_mechanical（draftId="${draftId}", detailLevel="compact"）完成零 LLM 机械预检。`
    }
    return `草稿 ${draftId} 审读上下文已就绪（prepareId="${input.prepareId}"）；下一步调用 gate.check_mechanical（draftId="${draftId}", detailLevel="compact"）完成零 LLM 机械预检，必要时传 prepareId 与 dimension 执行分维语义审查。`
  }

  if (input.promptHasMore) {
    return `第 ${input.targetChapter} 章写作上下文已分页返回，可传 prepareId="${input.prepareId}" 与 offset=${input.promptNextOffset} 续读；无需重复拉取 rules.get 完整 soulDoc，成稿后调用 chapter.write 落草稿再跑 gate.check_mechanical（detailLevel="compact"）。`
  }
  return `第 ${input.targetChapter} 章写作上下文已就绪（prepareId="${input.prepareId}"，已含灵魂/前情/章纲）；如需补充约束可调用 rules.get（compact=true），写完后调用 chapter.write 落草稿再运行 gate.check_mechanical（detailLevel="compact"）。`
}

export function resolveChapterFileNumber(name: string): number | undefined {
  const stem = name.replace(/\.md$/i, "")
  const ordinal = parseChapterOrdinal(stem)
  if (ordinal !== null && Number.isSafeInteger(ordinal) && ordinal > 0) return ordinal
  const fromDraftHelper = readDraftChapterNumber(stem)
  if (fromDraftHelper !== undefined) return fromDraftHelper
  const digits = /(\d+)/.exec(stem)
  if (!digits) return undefined
  const num = Number(digits[1])
  return Number.isSafeInteger(num) && num > 0 ? num : undefined
}

export async function slicePaginatedText(
  fullText: string,
  offset: number,
  limit: number,
  label: string,
  precomputedFullSha256?: string,
): Promise<{
  text: string
  offset: number
  limit: number
  pageChars: number
  totalChars: number
  hasMore: boolean
  nextOffset: number | null
  promptSha256: string
  pageSha256: string
}> {
  const totalChars = fullText.length
  if (offset > totalChars) {
    throw new Error(`${label} 的 offset 超出长度（offset=${offset}, totalChars=${totalChars}）`)
  }
  const text = fullText.slice(offset, offset + limit)
  const consumed = offset + text.length
  const hasMore = consumed < totalChars
  const nextOffset = hasMore ? consumed : null
  const isFullPage = offset === 0 && text.length === totalChars
  let promptSha256: string
  let pageSha256: string
  if (precomputedFullSha256 !== undefined) {
    promptSha256 = precomputedFullSha256
    pageSha256 = isFullPage ? precomputedFullSha256 : await computeCheckpointDigest(text)
  } else if (isFullPage) {
    promptSha256 = await computeCheckpointDigest(fullText)
    pageSha256 = promptSha256
  } else {
    ;[promptSha256, pageSha256] = await Promise.all([
      computeCheckpointDigest(fullText),
      computeCheckpointDigest(text),
    ])
  }
  return {
    text,
    offset,
    limit,
    pageChars: text.length,
    totalChars,
    hasMore,
    nextOffset,
    promptSha256,
    pageSha256,
  }
}
