// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

/**
 * pipeline-recipe.ts — 声明式题材写作管线配方 (#169 Phase A)
 *
 * 定位：在 GenreProfile 单一真源之上声明各体裁在评审、检索上下文、开书/阶段门与
 * 只读采纳后挂点上的差异化策略，并支持按卷覆盖（volumeOverrides）。
 *
 * 铁律（#206.1 / #206.8）：
 * - 任何配方或按卷覆盖均不得关闭 `SAFETY_INVARIANTS` 或将 `consistencyHardGateLocked` 置为 false；
 * - 任何配方均不得将 P0 门控 error 扣分削弱至下限（20）以下；
 * - `postAccept` 挂点强制只读（`allowMutation: true` 立即 fail-loud 抛错）。
 */

import { assertInvariantsNotDisabled, pickInvariantOverrides } from "../config-invariants"
import {
  GENRE_PROFILE_BY_ID,
  resolveGenreProfile,
  type GenreProfile,
  type GenreProfileId,
} from "../genre-profile"

const PIPELINE_RECIPE_SCHEMA_VERSION = 1 as const

const RETRIEVAL_SOURCE_KEYS = [
  "keyword",
  "vector",
  "graph",
  "canon",
  "recent_chapter",
] as const

export type RetrievalSourceKey = (typeof RETRIEVAL_SOURCE_KEYS)[number]

export type RetrievalSourceWeights = Readonly<Partial<Record<RetrievalSourceKey, number>>>

export type ThrillPullPolicy =
  | "commercial"
  | "mystery"
  | "slice_of_life"
  | "hard_scifi"
  | "literary"

export type StyleSidecarTier = "compressible" | "protected"

export type AuthorStyle = "plotter" | "hybrid" | "discovery"

export const MIN_P0_ERROR_DEDUCTION = 20 as const
const DEFAULT_PREVIOUS_CHAPTERS_LOOKBACK = 3 as const
const MIN_PREVIOUS_CHAPTERS_LOOKBACK = 1 as const
const MAX_PREVIOUS_CHAPTERS_LOOKBACK = 8 as const

export interface PipelineRecipeReviewSlot {
  readonly thrillPullPolicy?: ThrillPullPolicy
  readonly genreContextHint?: string
  readonly dimensionWeights?: Readonly<Partial<Record<string, number>>>
  readonly severityDeductions?: Readonly<Partial<Record<"error" | "warning" | "info", number>>>
}

export interface PipelineRecipeContextSlot {
  readonly sourceWeights?: RetrievalSourceWeights
  readonly previousChaptersLookback?: number
  readonly styleSidecarTier?: StyleSidecarTier
}

export interface PipelineRecipeStageSlot {
  readonly sceneBreakdownEnabled?: boolean
  readonly outlineThrillSoftGateEnabled?: boolean
  readonly literaryPolishAfterGate?: boolean
  readonly deepPreviousChaptersAnalysis?: boolean
  readonly authorStyle?: AuthorStyle
  readonly requireAntagonistOnInit?: boolean
  readonly requireVolumesOnInit?: boolean
}

export interface PipelineRecipePostAcceptSlot {
  readonly enabled?: boolean
  readonly readOnlyHookIds?: readonly string[]
  /** 强锁为 false；传入 true 立即 fail-loud 抛错。 */
  readonly allowMutation?: false
}

export interface PipelineRecipeVolumeOverride {
  readonly genreProfileId?: GenreProfileId
  readonly review?: PipelineRecipeReviewSlot
  readonly context?: PipelineRecipeContextSlot
  readonly stages?: PipelineRecipeStageSlot
  readonly postAccept?: PipelineRecipePostAcceptSlot
  readonly consistencyHardGateLocked?: true
}

export interface PipelineRecipeV1 {
  readonly schemaVersion: typeof PIPELINE_RECIPE_SCHEMA_VERSION
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly genreProfileId: GenreProfileId
  readonly review?: PipelineRecipeReviewSlot
  readonly context?: PipelineRecipeContextSlot
  readonly stages?: PipelineRecipeStageSlot
  readonly postAccept?: PipelineRecipePostAcceptSlot
  readonly volumeOverrides?: Readonly<Record<string, PipelineRecipeVolumeOverride>>
  readonly consistencyHardGateLocked: true
  readonly source?: "builtin" | "book_analysis" | "custom"
  readonly sourceBookTitle?: string
}

export interface ResolvedPipelineRecipe {
  readonly recipe: PipelineRecipeV1
  readonly genreProfile: GenreProfile
  readonly volumeId?: string
  readonly review: PipelineRecipeReviewSlot
  readonly context: PipelineRecipeContextSlot & {
    readonly previousChaptersLookback: number
    readonly styleSidecarTier: StyleSidecarTier
  }
  readonly stages: PipelineRecipeStageSlot
  readonly postAccept: PipelineRecipePostAcceptSlot & {
    readonly enabled: boolean
    readonly allowMutation: false
  }
  readonly consistencyHardGateLocked: true
}

export interface RecipeBearingWorkflowConfig {
  readonly recipe?: PipelineRecipeV1
  readonly volumeOverrides?: Readonly<Record<string, PipelineRecipeVolumeOverride>>
}

const VALID_THRILL_POLICIES: ReadonlySet<string> = new Set<ThrillPullPolicy>([
  "commercial",
  "mystery",
  "slice_of_life",
  "hard_scifi",
  "literary",
])

const VALID_SIDECAR_TIERS: ReadonlySet<string> = new Set<StyleSidecarTier>([
  "compressible",
  "protected",
])

const VALID_AUTHOR_STYLES: ReadonlySet<string> = new Set<AuthorStyle>([
  "plotter",
  "hybrid",
  "discovery",
])

const VALID_SOURCE_KEYS: ReadonlySet<string> = new Set<RetrievalSourceKey>(RETRIEVAL_SOURCE_KEYS)

const FORBIDDEN_STAGE_DISABLES: Readonly<Record<string, (v: unknown) => boolean>> = {
  deepChapterReview: (v) => v === false,
  preWriteGateMode: (v) => v === "off",
  p0ConsistencyGate: (v) => v === false,
  consistencyHardGateLocked: (v) => v === false,
  draftFirst: (v) => v === false,
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function assertObjectSafeInvariants(rec: Record<string, unknown>, scope: string): void {
  assertInvariantsNotDisabled(pickInvariantOverrides(rec))
  if (rec.consistencyHardGateLocked === false) {
    throw new Error(
      `PipelineRecipe invariant violation (${scope}): consistencyHardGateLocked cannot be disabled (must remain true)`,
    )
  }
  const invariantsRec = asRecord(rec.invariants)
  if (invariantsRec) {
    assertInvariantsNotDisabled(invariantsRec)
  }
}

function assertStageSlotSafe(stagesRec: Record<string, unknown>, scope: string): void {
  assertObjectSafeInvariants(stagesRec, `${scope}.stages`)
  for (const [key, isForbidden] of Object.entries(FORBIDDEN_STAGE_DISABLES)) {
    if (Object.prototype.hasOwnProperty.call(stagesRec, key) && isForbidden(stagesRec[key])) {
      throw new Error(
        `PipelineRecipe invariant violation (${scope}.stages): cannot disable protected gate '${key}'`,
      )
    }
  }
}

function assertReviewSlotSafe(reviewRec: Record<string, unknown>, scope: string): void {
  assertObjectSafeInvariants(reviewRec, `${scope}.review`)
  const deductions = asRecord(reviewRec.severityDeductions)
  if (deductions && deductions.error !== undefined) {
    if (typeof deductions.error !== "number" || !Number.isFinite(deductions.error) || deductions.error < MIN_P0_ERROR_DEDUCTION) {
      throw new Error(
        `PipelineRecipe invariant violation (${scope}.review.severityDeductions): error deduction cannot be weakened below ${MIN_P0_ERROR_DEDUCTION}`,
      )
    }
  }
}

function assertPostAcceptSlotSafe(postAcceptRec: Record<string, unknown>, scope: string): void {
  assertObjectSafeInvariants(postAcceptRec, `${scope}.postAccept`)
  if (postAcceptRec.allowMutation === true) {
    throw new Error(
      `PipelineRecipe invariant violation (${scope}.postAccept): post_accept_ingest is strictly read-only (allowMutation cannot be true)`,
    )
  }
}

/**
 * 校验任意配方或按卷覆盖输入未突破安全不变量（fail-loud）。
 */
function assertPipelineRecipeInvariants(raw: unknown, scope = "recipe"): void {
  const rec = asRecord(raw)
  if (!rec) {
    throw new Error(`Invalid PipelineRecipe (${scope}): expected object`)
  }
  assertObjectSafeInvariants(rec, scope)
  const reviewRec = asRecord(rec.review)
  if (reviewRec) assertReviewSlotSafe(reviewRec, scope)
  const contextRec = asRecord(rec.context)
  if (contextRec) assertObjectSafeInvariants(contextRec, `${scope}.context`)
  const stagesRec = asRecord(rec.stages)
  if (stagesRec) assertStageSlotSafe(stagesRec, scope)
  const postAcceptRec = asRecord(rec.postAccept)
  if (postAcceptRec) assertPostAcceptSlotSafe(postAcceptRec, scope)

  const volOverrides = asRecord(rec.volumeOverrides)
  if (volOverrides) {
    for (const [volKey, overrideVal] of Object.entries(volOverrides)) {
      const overrideRec = asRecord(overrideVal)
      if (!overrideRec) continue
      assertPipelineRecipeInvariants(overrideRec, `${scope}.volumeOverrides.${volKey}`)
    }
  }
}

function normalizePositiveNumberMap(
  raw: unknown,
  allowedKeys?: ReadonlySet<string>,
): Record<string, number> | undefined {
  const rec = asRecord(raw)
  if (!rec) return undefined
  const out: Record<string, number> = {}
  for (const [k, v] of Object.entries(rec)) {
    if (allowedKeys && !allowedKeys.has(k)) continue
    if (typeof v === "number" && Number.isFinite(v) && v > 0) {
      out[k] = Math.round(v * 1000) / 1000
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function normalizeReviewSlot(raw: unknown): PipelineRecipeReviewSlot | undefined {
  const rec = asRecord(raw)
  if (!rec) return undefined
  const thrillPullPolicy =
    typeof rec.thrillPullPolicy === "string" && VALID_THRILL_POLICIES.has(rec.thrillPullPolicy)
      ? (rec.thrillPullPolicy as ThrillPullPolicy)
      : undefined
  const genreContextHint =
    typeof rec.genreContextHint === "string" && rec.genreContextHint.trim()
      ? rec.genreContextHint.trim()
      : undefined
  const dimensionWeights = normalizePositiveNumberMap(rec.dimensionWeights)
  const rawDeductions = normalizePositiveNumberMap(rec.severityDeductions, new Set(["error", "warning", "info"]))
  const severityDeductions = rawDeductions
    ? ({
        ...(rawDeductions.error !== undefined ? { error: Math.max(MIN_P0_ERROR_DEDUCTION, rawDeductions.error) } : {}),
        ...(rawDeductions.warning !== undefined ? { warning: rawDeductions.warning } : {}),
        ...(rawDeductions.info !== undefined ? { info: rawDeductions.info } : {}),
      } as Readonly<Partial<Record<"error" | "warning" | "info", number>>>)
    : undefined
  const slot: PipelineRecipeReviewSlot = {
    ...(thrillPullPolicy ? { thrillPullPolicy } : {}),
    ...(genreContextHint ? { genreContextHint } : {}),
    ...(dimensionWeights ? { dimensionWeights } : {}),
    ...(severityDeductions && Object.keys(severityDeductions).length > 0 ? { severityDeductions } : {}),
  }
  return Object.keys(slot).length > 0 ? slot : undefined
}

export function clampPreviousChaptersLookback(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_PREVIOUS_CHAPTERS_LOOKBACK
  }
  return Math.min(
    MAX_PREVIOUS_CHAPTERS_LOOKBACK,
    Math.max(MIN_PREVIOUS_CHAPTERS_LOOKBACK, Math.round(value)),
  )
}

function normalizeContextSlot(raw: unknown): PipelineRecipeContextSlot | undefined {
  const rec = asRecord(raw)
  if (!rec) return undefined
  const sourceWeights = normalizePositiveNumberMap(rec.sourceWeights, VALID_SOURCE_KEYS) as
    | RetrievalSourceWeights
    | undefined
  const previousChaptersLookback =
    typeof rec.previousChaptersLookback === "number" && Number.isFinite(rec.previousChaptersLookback)
      ? clampPreviousChaptersLookback(rec.previousChaptersLookback)
      : undefined
  const styleSidecarTier =
    typeof rec.styleSidecarTier === "string" && VALID_SIDECAR_TIERS.has(rec.styleSidecarTier)
      ? (rec.styleSidecarTier as StyleSidecarTier)
      : undefined
  const slot: PipelineRecipeContextSlot = {
    ...(sourceWeights ? { sourceWeights } : {}),
    ...(previousChaptersLookback !== undefined ? { previousChaptersLookback } : {}),
    ...(styleSidecarTier ? { styleSidecarTier } : {}),
  }
  return Object.keys(slot).length > 0 ? slot : undefined
}

function normalizeStageSlot(raw: unknown): PipelineRecipeStageSlot | undefined {
  const rec = asRecord(raw)
  if (!rec) return undefined
  const authorStyle =
    typeof rec.authorStyle === "string" && VALID_AUTHOR_STYLES.has(rec.authorStyle)
      ? (rec.authorStyle as AuthorStyle)
      : undefined
  const slot: PipelineRecipeStageSlot = {
    ...(typeof rec.sceneBreakdownEnabled === "boolean" ? { sceneBreakdownEnabled: rec.sceneBreakdownEnabled } : {}),
    ...(typeof rec.outlineThrillSoftGateEnabled === "boolean"
      ? { outlineThrillSoftGateEnabled: rec.outlineThrillSoftGateEnabled }
      : {}),
    ...(typeof rec.literaryPolishAfterGate === "boolean" ? { literaryPolishAfterGate: rec.literaryPolishAfterGate } : {}),
    ...(typeof rec.deepPreviousChaptersAnalysis === "boolean"
      ? { deepPreviousChaptersAnalysis: rec.deepPreviousChaptersAnalysis }
      : {}),
    ...(authorStyle ? { authorStyle } : {}),
    ...(typeof rec.requireAntagonistOnInit === "boolean" ? { requireAntagonistOnInit: rec.requireAntagonistOnInit } : {}),
    ...(typeof rec.requireVolumesOnInit === "boolean" ? { requireVolumesOnInit: rec.requireVolumesOnInit } : {}),
  }
  return Object.keys(slot).length > 0 ? slot : undefined
}

function normalizePostAcceptSlot(raw: unknown): PipelineRecipePostAcceptSlot | undefined {
  const rec = asRecord(raw)
  if (!rec) return undefined
  const readOnlyHookIds = Array.isArray(rec.readOnlyHookIds)
    ? Array.from(
        new Set(
          rec.readOnlyHookIds
            .filter((x): x is string => typeof x === "string")
            .map((x) => x.trim())
            .filter(Boolean),
        ),
      )
    : undefined
  const slot: PipelineRecipePostAcceptSlot = {
    ...(typeof rec.enabled === "boolean" ? { enabled: rec.enabled } : {}),
    ...(readOnlyHookIds && readOnlyHookIds.length > 0 ? { readOnlyHookIds } : {}),
    allowMutation: false,
  }
  return slot
}

function normalizeGenreProfileId(raw: unknown, fallback: GenreProfileId = "general"): GenreProfileId {
  if (typeof raw !== "string" || !raw.trim()) return fallback
  const resolved = resolveGenreProfile(raw)
  if (!resolved) {
    throw new Error(`Invalid PipelineRecipe genreProfileId: '${raw}' is not registered in GENRE_PROFILES`)
  }
  return resolved.id
}

export function normalizePipelineRecipeVolumeOverrides(
  raw: unknown,
): Readonly<Record<string, PipelineRecipeVolumeOverride>> | undefined {
  const rec = asRecord(raw)
  if (!rec) return undefined
  const out: Record<string, PipelineRecipeVolumeOverride> = {}
  for (const [volKey, val] of Object.entries(rec)) {
    const trimmedKey = volKey.trim()
    const item = asRecord(val)
    if (!trimmedKey || !item) continue
    assertPipelineRecipeInvariants(item, `volumeOverrides.${trimmedKey}`)
    const review = normalizeReviewSlot(item.review)
    const context = normalizeContextSlot(item.context)
    const stages = normalizeStageSlot(item.stages)
    const postAccept = normalizePostAcceptSlot(item.postAccept)
    const genreProfileId =
      item.genreProfileId !== undefined ? normalizeGenreProfileId(item.genreProfileId) : undefined
    out[trimmedKey] = {
      ...(genreProfileId ? { genreProfileId } : {}),
      ...(review ? { review } : {}),
      ...(context ? { context } : {}),
      ...(stages ? { stages } : {}),
      ...(postAccept ? { postAccept } : {}),
      consistencyHardGateLocked: true,
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function readOptionalNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined
}

function readOptionalRecipeSource(value: unknown): PipelineRecipeV1["source"] {
  if (value === "builtin" || value === "book_analysis" || value === "custom") return value
  return undefined
}

/**
 * 校验并规范化外部/磁盘/反推生成的 `PipelineRecipeV1`。
 * 任何不变量破坏或未知体裁键均 fail-loud 抛错。
 */
export function validateAndNormalizePipelineRecipe(raw: unknown): PipelineRecipeV1 {
  assertPipelineRecipeInvariants(raw, "recipe")
  const rec = raw as Record<string, unknown>
  const id = readOptionalNonEmptyString(rec.id)
  if (!id) {
    throw new Error("Invalid PipelineRecipe: 'id' must be a non-empty string")
  }
  const optionalSlots: Partial<PipelineRecipeV1> = {
    ...(readOptionalNonEmptyString(rec.description) ? { description: readOptionalNonEmptyString(rec.description) } : {}),
    ...(normalizeReviewSlot(rec.review) ? { review: normalizeReviewSlot(rec.review) } : {}),
    ...(normalizeContextSlot(rec.context) ? { context: normalizeContextSlot(rec.context) } : {}),
    ...(normalizeStageSlot(rec.stages) ? { stages: normalizeStageSlot(rec.stages) } : {}),
    ...(normalizePostAcceptSlot(rec.postAccept) ? { postAccept: normalizePostAcceptSlot(rec.postAccept) } : {}),
    ...(normalizePipelineRecipeVolumeOverrides(rec.volumeOverrides)
      ? { volumeOverrides: normalizePipelineRecipeVolumeOverrides(rec.volumeOverrides) }
      : {}),
    ...(readOptionalRecipeSource(rec.source) ? { source: readOptionalRecipeSource(rec.source) } : {}),
    ...(readOptionalNonEmptyString(rec.sourceBookTitle)
      ? { sourceBookTitle: readOptionalNonEmptyString(rec.sourceBookTitle) }
      : {}),
  }

  return {
    schemaVersion: PIPELINE_RECIPE_SCHEMA_VERSION,
    id,
    name: readOptionalNonEmptyString(rec.name) ?? id,
    genreProfileId: normalizeGenreProfileId(rec.genreProfileId),
    ...optionalSlots,
    consistencyHardGateLocked: true,
  }
}

// ============================================================================
// 5 套内置题材配方（关联 GenreProfile 单一真源）
// ============================================================================

const BUILTIN_RECIPES: readonly PipelineRecipeV1[] = [
  {
    schemaVersion: 1,
    id: "commercial-web-serial",
    name: "商业网文爽文连载",
    description: "强冲突节奏、爽点兑现与强章末钩子，适合玄幻/仙侠/都市商业连载。",
    genreProfileId: "xuanhuan",
    review: {
      thrillPullPolicy: "commercial",
      genreContextHint: "商业连载标准：关注核心冲突推进、爽点铺垫与兑现链、主角能动性以及章末追读钩子。",
      dimensionWeights: {
        plot: 0.22,
        character: 0.14,
        world: 0.10,
        pacing: 0.18,
        facts: 0.24,
        compliance: 0.12,
      },
      severityDeductions: { error: 22, warning: 10, info: 5 },
    },
    context: {
      sourceWeights: {
        keyword: 1.0,
        vector: 0.95,
        graph: 0.9,
        canon: 0.95,
        recent_chapter: 1.0,
      },
      previousChaptersLookback: 3,
      styleSidecarTier: "compressible",
    },
    stages: {
      authorStyle: "plotter",
      requireAntagonistOnInit: true,
      requireVolumesOnInit: true,
      outlineThrillSoftGateEnabled: true,
      sceneBreakdownEnabled: true,
      literaryPolishAfterGate: false,
    },
    postAccept: { enabled: true, allowMutation: false },
    consistencyHardGateLocked: true,
    source: "builtin",
  },
  {
    schemaVersion: 1,
    id: "mystery-detective",
    name: "悬疑推理本格",
    description: "高权重事实与图谱回溯、公平线索核验，以推理突破与疑点翻转度量阅读张力。",
    genreProfileId: "mystery",
    review: {
      thrillPullPolicy: "mystery",
      genreContextHint: "推理/悬疑评审语境：以线索公平投放、逻辑闭环、误导与反转成立度替代打脸爽感；追读引力重点核查疑点升级与新证抛出。",
      dimensionWeights: {
        plot: 0.16,
        character: 0.14,
        world: 0.08,
        pacing: 0.14,
        facts: 0.38,
        compliance: 0.10,
      },
      severityDeductions: { error: 26, warning: 12, info: 5 },
    },
    context: {
      sourceWeights: {
        keyword: 1.15,
        vector: 0.85,
        graph: 1.25,
        canon: 1.2,
        recent_chapter: 0.9,
      },
      previousChaptersLookback: 5,
      styleSidecarTier: "compressible",
    },
    stages: {
      authorStyle: "plotter",
      requireAntagonistOnInit: true,
      requireVolumesOnInit: true,
      outlineThrillSoftGateEnabled: false,
      sceneBreakdownEnabled: true,
      deepPreviousChaptersAnalysis: true,
    },
    postAccept: { enabled: true, allowMutation: false },
    consistencyHardGateLocked: true,
    source: "builtin",
  },
  {
    schemaVersion: 1,
    id: "slice-of-life-romance",
    name: "日常种田 / 情感轻喜",
    description: "无强制反派与分卷枷锁，保护文风侧车，注重人物关系化学反应与生活质感。",
    genreProfileId: "farming",
    review: {
      thrillPullPolicy: "slice_of_life",
      genreContextHint: "日常/情感评审语境：不强求打脸反杀或生死危机钩子；以人物互动温度、关系推进、生活细节满足感与情感期待度量愉悦度与追读动力。",
      dimensionWeights: {
        plot: 0.12,
        character: 0.28,
        world: 0.10,
        pacing: 0.18,
        facts: 0.22,
        compliance: 0.10,
      },
      severityDeductions: { error: 20, warning: 9, info: 4 },
    },
    context: {
      sourceWeights: {
        keyword: 0.9,
        vector: 1.1,
        graph: 0.85,
        canon: 0.95,
        recent_chapter: 1.15,
      },
      previousChaptersLookback: 4,
      styleSidecarTier: "protected",
    },
    stages: {
      authorStyle: "discovery",
      requireAntagonistOnInit: false,
      requireVolumesOnInit: false,
      outlineThrillSoftGateEnabled: false,
      sceneBreakdownEnabled: false,
      literaryPolishAfterGate: true,
    },
    postAccept: { enabled: true, allowMutation: false },
    consistencyHardGateLocked: true,
    source: "builtin",
  },
  {
    schemaVersion: 1,
    id: "hard-scifi-worldbuilding",
    name: "硬科幻世界推演",
    description: "强设定正典检索权重与技术因果边界核验，支持无单一反派的探索型结构。",
    genreProfileId: "scifi",
    review: {
      thrillPullPolicy: "hard_scifi",
      genreContextHint: "硬科幻评审语境：以技术推演自洽、边界代价、世界奇观揭示与思想实验张力替代网文打脸；追读引力聚焦未知现象与推演后果。",
      dimensionWeights: {
        plot: 0.14,
        character: 0.12,
        world: 0.24,
        pacing: 0.12,
        facts: 0.28,
        compliance: 0.10,
      },
      severityDeductions: { error: 25, warning: 12, info: 5 },
    },
    context: {
      sourceWeights: {
        keyword: 1.1,
        vector: 0.95,
        graph: 1.2,
        canon: 1.35,
        recent_chapter: 0.7,
      },
      previousChaptersLookback: 4,
      styleSidecarTier: "compressible",
    },
    stages: {
      authorStyle: "hybrid",
      requireAntagonistOnInit: false,
      requireVolumesOnInit: true,
      outlineThrillSoftGateEnabled: false,
      sceneBreakdownEnabled: true,
      deepPreviousChaptersAnalysis: true,
    },
    postAccept: { enabled: true, allowMutation: false },
    consistencyHardGateLocked: true,
    source: "builtin",
  },
  {
    schemaVersion: 1,
    id: "literary-character-study",
    name: "严肃文学 / 深度群像",
    description: "长回看窗口、文风侧车受保护、发现派零阻断开书，聚焦人物内在弧线与叙事余韵。",
    genreProfileId: "literary",
    review: {
      thrillPullPolicy: "literary",
      genreContextHint: "严肃文学评审语境：禁止套用打脸/金手指爽点公式；重点评判人物内在张力、叙事留白、语言质感、意象呼应与情绪余韵。",
      dimensionWeights: {
        plot: 0.12,
        character: 0.30,
        world: 0.10,
        pacing: 0.18,
        facts: 0.20,
        compliance: 0.10,
      },
      severityDeductions: { error: 20, warning: 9, info: 4 },
    },
    context: {
      sourceWeights: {
        keyword: 0.85,
        vector: 1.25,
        graph: 0.9,
        canon: 1.0,
        recent_chapter: 1.1,
      },
      previousChaptersLookback: 6,
      styleSidecarTier: "protected",
    },
    stages: {
      authorStyle: "discovery",
      requireAntagonistOnInit: false,
      requireVolumesOnInit: false,
      outlineThrillSoftGateEnabled: false,
      sceneBreakdownEnabled: false,
      literaryPolishAfterGate: true,
      deepPreviousChaptersAnalysis: true,
    },
    postAccept: { enabled: true, allowMutation: false },
    consistencyHardGateLocked: true,
    source: "builtin",
  },
] as const

export const BUILTIN_RECIPE_BY_ID: ReadonlyMap<string, PipelineRecipeV1> = new Map(
  BUILTIN_RECIPES.map((r) => [r.id, r]),
)

/** 按配方 ID 或 GenreProfile 别名检索内置配方。 */
function getBuiltinPipelineRecipe(idOrGenre: string): PipelineRecipeV1 | undefined {
  const key = idOrGenre.trim()
  if (!key) return undefined
  const byId = BUILTIN_RECIPE_BY_ID.get(key)
  if (byId) return byId
  const profile = resolveGenreProfile(key)
  if (!profile) return undefined
  return BUILTIN_RECIPES.find((r) => r.genreProfileId === profile.id)
}

function findVolumeOverride(
  overrides: Readonly<Record<string, PipelineRecipeVolumeOverride>> | undefined,
  volumeId: string | number | undefined,
): PipelineRecipeVolumeOverride | undefined {
  if (!overrides || volumeId === undefined || volumeId === null) return undefined
  const rawKey = String(volumeId).trim()
  if (!rawKey) return undefined
  if (overrides[rawKey]) return overrides[rawKey]
  const digits = rawKey.replace(/^vol(?:ume)?[-_:]?/i, "")
  if (digits && overrides[digits]) return overrides[digits]
  if (digits && overrides[`vol-${digits}`]) return overrides[`vol-${digits}`]
  if (digits && overrides[`volume-${digits}`]) return overrides[`volume-${digits}`]
  return undefined
}

function mergeReviewSlot(
  base: PipelineRecipeReviewSlot | undefined,
  override: PipelineRecipeReviewSlot | undefined,
): PipelineRecipeReviewSlot {
  if (!override) return base ? { ...base } : {}
  const dimensionWeights =
    base?.dimensionWeights || override.dimensionWeights
      ? { ...(base?.dimensionWeights ?? {}), ...(override.dimensionWeights ?? {}) }
      : undefined
  const severityDeductions =
    base?.severityDeductions || override.severityDeductions
      ? { ...(base?.severityDeductions ?? {}), ...(override.severityDeductions ?? {}) }
      : undefined
  return {
    ...(base ?? {}),
    ...override,
    ...(dimensionWeights ? { dimensionWeights } : {}),
    ...(severityDeductions ? { severityDeductions } : {}),
  }
}

function mergeContextSlot(
  base: PipelineRecipeContextSlot | undefined,
  override: PipelineRecipeContextSlot | undefined,
): PipelineRecipeContextSlot {
  if (!override) return base ? { ...base } : {}
  const sourceWeights =
    base?.sourceWeights || override.sourceWeights
      ? { ...(base?.sourceWeights ?? {}), ...(override.sourceWeights ?? {}) }
      : undefined
  return {
    ...(base ?? {}),
    ...override,
    ...(sourceWeights ? { sourceWeights } : {}),
  }
}

function mergePostAcceptSlot(
  base: PipelineRecipePostAcceptSlot | undefined,
  override: PipelineRecipePostAcceptSlot | undefined,
): PipelineRecipePostAcceptSlot {
  const merged = { ...(base ?? {}), ...(override ?? {}), allowMutation: false as const }
  return merged
}

function isRecipeDirect(input: unknown): input is PipelineRecipeV1 {
  const rec = asRecord(input)
  return Boolean(rec && typeof rec.id === "string" && typeof rec.genreProfileId === "string")
}

function applyVolumeOverridesToRecipe(
  baseRecipe: PipelineRecipeV1,
  overrides: ReadonlyArray<PipelineRecipeVolumeOverride | undefined>,
  volumeLabel: string,
): PipelineRecipeV1 {
  let effectiveGenreId: GenreProfileId = baseRecipe.genreProfileId
  let review: PipelineRecipeReviewSlot = { ...(baseRecipe.review ?? {}) }
  let context: PipelineRecipeContextSlot = { ...(baseRecipe.context ?? {}) }
  let stages: PipelineRecipeStageSlot = { ...(baseRecipe.stages ?? {}) }
  let postAccept: PipelineRecipePostAcceptSlot = { ...(baseRecipe.postAccept ?? {}), allowMutation: false }

  for (const ov of overrides) {
    if (!ov) continue
    assertPipelineRecipeInvariants(ov, `volumeOverride(${volumeLabel})`)
    if (ov.genreProfileId) effectiveGenreId = ov.genreProfileId
    review = mergeReviewSlot(review, ov.review)
    context = mergeContextSlot(context, ov.context)
    stages = { ...stages, ...(ov.stages ?? {}) }
    postAccept = mergePostAcceptSlot(postAccept, ov.postAccept)
  }

  return validateAndNormalizePipelineRecipe({
    ...baseRecipe,
    genreProfileId: effectiveGenreId,
    review,
    context,
    stages,
    postAccept,
    consistencyHardGateLocked: true,
  })
}

function isResolvedPipelineRecipe(input: unknown): input is ResolvedPipelineRecipe {
  const rec = asRecord(input)
  return Boolean(rec && rec.recipe && rec.genreProfile)
}

/**
 * 解析当前生效的 `ResolvedPipelineRecipe`（含按卷覆盖合并与不变量强校验）。
 *
 * 缺省未配置 `recipe` 时返回 `undefined`，确保无配方项目保持零行为变更。
 */
export function resolveEffectivePipelineRecipe(
  configOrRecipe: string | RecipeBearingWorkflowConfig | PipelineRecipeV1 | ResolvedPipelineRecipe | null | undefined,
  volumeId?: string | number,
): ResolvedPipelineRecipe | undefined {
  if (!configOrRecipe) return undefined
  if (typeof configOrRecipe === "string") {
    const builtin = getBuiltinPipelineRecipe(configOrRecipe)
    return builtin ? resolveEffectivePipelineRecipe(builtin, volumeId) : undefined
  }
  if (isResolvedPipelineRecipe(configOrRecipe)) {
    return volumeId === undefined ? configOrRecipe : resolveEffectivePipelineRecipe(configOrRecipe.recipe, volumeId)
  }

  const direct = isRecipeDirect(configOrRecipe)
  const rawRecipe = direct ? configOrRecipe : configOrRecipe.recipe
  if (!rawRecipe) return undefined

  const baseRecipe = validateAndNormalizePipelineRecipe(rawRecipe)
  const cfgOverrides = direct ? undefined : normalizePipelineRecipeVolumeOverrides(configOrRecipe.volumeOverrides)
  const volumeLabel = volumeId !== undefined ? String(volumeId).trim() : ""
  const mergedRecipe = applyVolumeOverridesToRecipe(
    baseRecipe,
    [findVolumeOverride(baseRecipe.volumeOverrides, volumeId), findVolumeOverride(cfgOverrides, volumeId)],
    volumeLabel,
  )
  const genreProfile = GENRE_PROFILE_BY_ID.get(mergedRecipe.genreProfileId) ?? resolveGenreProfile("general")!

  return {
    recipe: mergedRecipe,
    genreProfile,
    ...(volumeLabel ? { volumeId: volumeLabel } : {}),
    review: mergedRecipe.review ?? {},
    context: {
      ...(mergedRecipe.context ?? {}),
      previousChaptersLookback: clampPreviousChaptersLookback(mergedRecipe.context?.previousChaptersLookback),
      styleSidecarTier: mergedRecipe.context?.styleSidecarTier ?? "compressible",
    },
    stages: mergedRecipe.stages ?? {},
    postAccept: {
      ...(mergedRecipe.postAccept ?? {}),
      enabled: mergedRecipe.postAccept?.enabled !== false,
      allowMutation: false,
    },
    consistencyHardGateLocked: true,
  }
}
