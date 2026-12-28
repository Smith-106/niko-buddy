// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * planning-write-parsers.ts — 规划/治理写工具纯同步参数解析与白名单校验叶子模块。
 *
 * 严格依赖与边界约束（STD-W25-01）：
 * 1. 对 `@/lib/novel` 严格仅允许 `import type`，零运行时 `@/lib/novel` barrel 依赖；
 * 2. 无任何磁盘 I/O、锁或 Tauri IPC 导入，供 `main-control-mcp-tools.ts` 的 `generatePreview`
 *    按需懒加载而不拉起 `@/lib/novel` 全量模块图；
 * 3. 与 `planning-write-tools.ts` 共享同一组白名单常量与校验逻辑，保证预览与执行同源（STD-W2-06）。
 */

import type { FanficMode, SubplotStatus, WorldLayer } from "@/lib/novel/canon"
import type { CompassUpdate, DirectorIdeaInput, DirectorPhase } from "@/lib/novel/director"
import {
  WAVE_A_UPSERT_BOOK_RULES_KEYS,
  parseWaveABookRulesParams,
  type ParsedWaveABookRulesPatch,
} from "./planning-write-book-rules-wave-a"
import {
  WAVE_C_UPSERT_BOOK_RULES_KEYS,
  parseWaveCBookRulesParams,
  type ParsedWaveCBookRulesPatch,
} from "./planning-write-book-rules-wave-c"
import type { ForeshadowingHorizon, ForeshadowingStatus } from "@/lib/novel/memory"
import { parseForeshadowingScheduleFields } from "./planning-write-foreshadowing-schedule"

const ASCII_ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/

// 用 Record<Union, true> 在编译期强制与 @/lib/novel 领域枚举穷尽对齐，同时保持运行时零 barrel 导入。
const WORLD_LAYER_EXHAUSTIVE: Record<WorldLayer, true> = {
  axioms: true,
  background: true,
  geography: true,
  cultures: true,
  races: true,
  magicSystem: true,
  politics: true,
  technology: true,
  economy: true,
  religions: true,
  history: true,
  conflicts: true,
  factions: true,
}

const DIRECTOR_PHASE_EXHAUSTIVE: Record<DirectorPhase, true> = {
  idea: true,
  world: true,
  character: true,
  outline: true,
  chapters: true,
}

const FANFIC_MODE_EXHAUSTIVE: Record<FanficMode, true> = {
  canon: true,
  au: true,
  ooc: true,
  cp: true,
}

const FORESHADOWING_STATUS_EXHAUSTIVE: Record<ForeshadowingStatus, true> = {
  planted: true,
  advanced: true,
  resolved: true,
  abandoned: true,
}

const SUBPLOT_STATUS_EXHAUSTIVE: Record<SubplotStatus, true> = {
  proposed: true,
  active: true,
  paused: true,
  resolved: true,
}

export const PLANNING_DIRECTOR_PHASES: readonly DirectorPhase[] = [
  "idea",
  "world",
  "character",
  "outline",
  "chapters",
]

export const WORLD_LAYER_SET: ReadonlySet<string> = new Set(Object.keys(WORLD_LAYER_EXHAUSTIVE))
export const DIRECTOR_PHASE_SET: ReadonlySet<string> = new Set(Object.keys(DIRECTOR_PHASE_EXHAUSTIVE))
export const FANFIC_MODE_SET: ReadonlySet<string> = new Set(Object.keys(FANFIC_MODE_EXHAUSTIVE))
export const FORESHADOWING_STATUS_SET: ReadonlySet<string> = new Set(
  Object.keys(FORESHADOWING_STATUS_EXHAUSTIVE),
)
export const SUBPLOT_STATUS_SET: ReadonlySet<string> = new Set(Object.keys(SUBPLOT_STATUS_EXHAUSTIVE))

export const UPSERT_WORLD_KEYS: ReadonlySet<string> = new Set([
  "worldType",
  "mode",
  "layers",
  "crossRefs",
  "deriveFromEntities",
  "fillMissingRequired",
])
export const CROSS_REF_KEYS: ReadonlySet<string> = new Set(["from", "to", "term"])

export const COMMIT_PHASE_KEYS: ReadonlySet<string> = new Set([
  "idea",
  "expectedPhase",
  "retryIfFailed",
  "persistOnBlocked",
])
export const IDEA_KEYS: ReadonlySet<string> = new Set(["title", "genre", "coreConflict"])

export const UPSERT_BOOK_RULES_KEYS: ReadonlySet<string> = new Set([
  "mode",
  "version",
  "prohibitions",
  "allowedDeviations",
  "protagonist",
  "genreLock",
  "eraConstraints",
  "fanficMode",
  ...WAVE_A_UPSERT_BOOK_RULES_KEYS,
  ...WAVE_C_UPSERT_BOOK_RULES_KEYS,
])
export const PROTAGONIST_KEYS: ReadonlySet<string> = new Set([
  "name",
  "personalityLock",
  "behavioralConstraints",
])
export const GENRE_LOCK_KEYS: ReadonlySet<string> = new Set(["primary", "forbidden"])
export const ERA_CONSTRAINTS_KEYS: ReadonlySet<string> = new Set([
  "enabled",
  "anachronismTerms",
  "period",
  "region",
  "severity",
  "exemptContexts",
])

export const COMPASS_UPDATE_KEYS: ReadonlySet<string> = new Set([
  "endingDirection",
  "newThreads",
  "resolvedThreads",
  "estimatedScale",
  "declareFinalVolume",
])

export const FORESHADOWING_UPSERT_KEYS: ReadonlySet<string> = new Set([
  "id",
  "name",
  "description",
  "status",
  "plantedChapter",
  "advancedChapters",
  "resolvedChapter",
  "relatedCharacters",
  "relatedEvents",
  "notes",
  "horizon",
  "targetVolume",
  "targetPayoffRange",
  "nextTouchChapter",
])

export const SUBPLOT_UPSERT_KEYS: ReadonlySet<string> = new Set([
  "id",
  "title",
  "status",
  "startChapter",
  "resolvedChapter",
  "lastSeenChapter",
  "targetResolutionChapter",
  "abandoned",
  "relatedCharacters",
  "summary",
  "progressEntry",
  "progress",
  "notes",
])

export const MAX_CHAPTER_NUMBER = 100_000
export const MAX_VOLUME_NUMBER = 1_000

export interface PlanningWriteParseOptions {
  toolName?: string
  stripUnknownKeys?: boolean
}

// ──────────────────────────────────────────────────────────────────────────
// 共享参数校验原语（与 Rust 侧 normalize_strict_object_args 1:1 对齐）
// ──────────────────────────────────────────────────────────────────────────

/**
 * 严格校验对象入参：
 * - 必须是普通 object；
 * - 默认拒绝任何未知键（即使值为 null/undefined）；`stripUnknownKeys` 为 true 时剥离顶层未知键；
 * - 必填键拒绝 null/undefined；
 * - 可选键的显式 null/undefined 自动剥离（兼容部分 JSON Schema 客户端）。
 */
export function normalizeStrictObject(
  raw: unknown,
  allowedKeys: ReadonlySet<string>,
  requiredKeys: ReadonlySet<string>,
  toolName: string,
  contextLabel = "params",
  options?: { stripUnknownKeys?: boolean },
): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`${toolName}: ${contextLabel} 必须是对象`)
  }
  const src = raw as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(src)) {
    if (!allowedKeys.has(key)) {
      if (options?.stripUnknownKeys) continue
      throw new Error(`${toolName}: 未知参数 \`${key}\``)
    }
    const val = src[key]
    if (val === null || val === undefined) {
      if (requiredKeys.has(key)) {
        throw new Error(`${toolName}: 必填参数 \`${key}\` 不接受 null 或缺失`)
      }
      continue
    }
    out[key] = val
  }
  for (const reqKey of requiredKeys) {
    if (!(reqKey in out)) {
      throw new Error(`${toolName}: 缺少必填参数 \`${reqKey}\``)
    }
  }
  return out
}

export function validateSingleLineString(
  raw: unknown,
  toolName: string,
  field: string,
  minChars: number,
  maxChars: number,
): string {
  if (typeof raw !== "string") {
    throw new Error(`${toolName}: \`${field}\` 必须是字符串`)
  }
  const trimmed = raw.trim()
  if (trimmed.length < minChars || raw.length > maxChars || CONTROL_CHAR_RE.test(raw)) {
    throw new Error(
      `${toolName}: \`${field}\` 须为 ${minChars}..=${maxChars} 字符且不含控制字符的单行文本`,
    )
  }
  return trimmed
}

export function validateMultilineString(
  raw: unknown,
  toolName: string,
  field: string,
  minChars: number,
  maxChars: number,
): string {
  if (typeof raw !== "string") {
    throw new Error(`${toolName}: \`${field}\` 必须是字符串`)
  }
  const trimmed = raw.trim()
  if (trimmed.length < minChars || raw.length > maxChars) {
    throw new Error(`${toolName}: \`${field}\` 长度须在 ${minChars}..=${maxChars} 字符之间`)
  }
  return trimmed
}

export function validateAsciiId(raw: unknown, toolName: string, field: string): string {
  if (typeof raw !== "string") {
    throw new Error(`${toolName}: \`${field}\` 必须是 1..=128 个 ASCII [a-zA-Z0-9_-] 字符`)
  }
  const trimmed = raw.trim()
  if (!ASCII_ID_PATTERN.test(trimmed)) {
    throw new Error(`${toolName}: \`${field}\` 必须是 1..=128 个 ASCII [a-zA-Z0-9_-] 字符`)
  }
  return trimmed
}

export function parseUpsertMode(
  clean: Record<string, unknown>,
  toolName: string,
): { mode: "merge" | "replace"; explicitMode?: "merge" | "replace" } {
  if (!("mode" in clean)) {
    return { mode: "merge" }
  }
  if (clean.mode !== "merge" && clean.mode !== "replace") {
    throw new Error(`${toolName}: \`mode\` 仅支持 merge | replace`)
  }
  return { mode: clean.mode, explicitMode: clean.mode }
}

export function validatePositiveInt(
  raw: unknown,
  toolName: string,
  field: string,
  min: number,
  max: number,
): number {
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < min || raw > max) {
    throw new Error(`${toolName}: \`${field}\` 必须是 ${min}..=${max} 的整数`)
  }
  return raw
}

export function validateBoolean(raw: unknown, toolName: string, field: string): boolean {
  if (typeof raw !== "boolean") {
    throw new Error(`${toolName}: \`${field}\` 必须是 boolean`)
  }
  return raw
}

export function validateStringArray(
  raw: unknown,
  toolName: string,
  field: string,
  options: { maxItems: number; maxItemChars: number; singleLine?: boolean },
): string[] {
  if (!Array.isArray(raw)) {
    throw new Error(`${toolName}: \`${field}\` 必须是字符串数组`)
  }
  if (raw.length > options.maxItems) {
    throw new Error(`${toolName}: \`${field}\` 最多 ${options.maxItems} 项（收到 ${raw.length}）`)
  }
  const seen = new Set<string>()
  const out: string[] = []
  for (let i = 0; i < raw.length; i += 1) {
    const item = options.singleLine
      ? validateSingleLineString(raw[i], toolName, `${field}[${i}]`, 1, options.maxItemChars)
      : validateMultilineString(raw[i], toolName, `${field}[${i}]`, 1, options.maxItemChars)
    if (!seen.has(item)) {
      seen.add(item)
      out.push(item)
    }
  }
  return out
}

export function validatePositiveIntArray(
  raw: unknown,
  toolName: string,
  field: string,
  maxItems: number,
  maxVal: number,
): number[] {
  if (!Array.isArray(raw)) {
    throw new Error(`${toolName}: \`${field}\` 必须是整数数组`)
  }
  if (raw.length > maxItems) {
    throw new Error(`${toolName}: \`${field}\` 最多 ${maxItems} 项（收到 ${raw.length}）`)
  }
  const set = new Set<number>()
  for (let i = 0; i < raw.length; i += 1) {
    set.add(validatePositiveInt(raw[i], toolName, `${field}[${i}]`, 1, maxVal))
  }
  return [...set].sort((a, b) => a - b)
}

export function mergeUniqueStrings(base: readonly string[], incoming: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const s of [...base, ...incoming]) {
    const trimmed = s.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

// ============================================================================
// 1. director.upsert_world
// ============================================================================

export interface ParsedDirectorUpsertWorldParams {
  worldType?: string
  mode: "merge" | "replace"
  layers?: Partial<Record<WorldLayer, string[]>>
  crossRefs?: Array<{ from: WorldLayer; to: WorldLayer; term: string }>
  deriveFromEntities: boolean
  fillMissingRequired: boolean
  /** 仅包含调用方显式传入的已规范化字段（不合成 mode/deriveFromEntities 等默认值） */
  cleanParams: Record<string, unknown>
}

/**
 * 同步校验并规范化 `director.upsert_world` / Stage 2 `director_upsert_world` 参数，
 * 供预览、执行与门面工具共享。
 */
export function parseDirectorUpsertWorldParams(
  params: unknown,
  options?: PlanningWriteParseOptions,
): ParsedDirectorUpsertWorldParams {
  const toolName = options?.toolName ?? "director.upsert_world"
  const clean = normalizeStrictObject(params, UPSERT_WORLD_KEYS, new Set(), toolName, "params", options)

  const worldType =
    "worldType" in clean
      ? validateSingleLineString(clean.worldType, toolName, "worldType", 1, 128)
      : undefined
  const { mode, explicitMode } = parseUpsertMode(clean, toolName)

  let layers: Partial<Record<WorldLayer, string[]>> | undefined
  if ("layers" in clean) {
    if (!clean.layers || typeof clean.layers !== "object" || Array.isArray(clean.layers)) {
      throw new Error(`${toolName}: \`layers\` 必须是对象`)
    }
    const rawLayers = clean.layers as Record<string, unknown>
    const parsedLayers: Partial<Record<WorldLayer, string[]>> = {}
    for (const [key, val] of Object.entries(rawLayers)) {
      if (!WORLD_LAYER_SET.has(key)) {
        throw new Error(`${toolName}: \`layers\` 包含未知世界层 \`${key}\``)
      }
      if (val === null || val === undefined) continue
      parsedLayers[key as WorldLayer] = validateStringArray(val, toolName, `layers.${key}`, {
        maxItems: 100,
        maxItemChars: 2_000,
      })
    }
    if (Object.keys(parsedLayers).length > 0) {
      layers = parsedLayers
    }
  }

  let crossRefs: Array<{ from: WorldLayer; to: WorldLayer; term: string }> | undefined
  if ("crossRefs" in clean) {
    if (!Array.isArray(clean.crossRefs)) {
      throw new Error(`${toolName}: \`crossRefs\` 必须是数组`)
    }
    if (clean.crossRefs.length > 200) {
      throw new Error(`${toolName}: \`crossRefs\` 最多 200 项`)
    }
    crossRefs = clean.crossRefs.map((entry, idx) => {
      const obj = normalizeStrictObject(
        entry,
        CROSS_REF_KEYS,
        CROSS_REF_KEYS,
        toolName,
        `crossRefs[${idx}]`,
      )
      if (typeof obj.from !== "string" || !WORLD_LAYER_SET.has(obj.from)) {
        throw new Error(`${toolName}: crossRefs[${idx}].from 必须是合法世界层`)
      }
      if (typeof obj.to !== "string" || !WORLD_LAYER_SET.has(obj.to)) {
        throw new Error(`${toolName}: crossRefs[${idx}].to 必须是合法世界层`)
      }
      const term = validateSingleLineString(obj.term, toolName, `crossRefs[${idx}].term`, 1, 256)
      return { from: obj.from as WorldLayer, to: obj.to as WorldLayer, term }
    })
  }

  const explicitDeriveFromEntities =
    "deriveFromEntities" in clean
      ? validateBoolean(clean.deriveFromEntities, toolName, "deriveFromEntities")
      : undefined
  const explicitFillMissingRequired =
    "fillMissingRequired" in clean
      ? validateBoolean(clean.fillMissingRequired, toolName, "fillMissingRequired")
      : undefined
  const deriveFromEntities = explicitDeriveFromEntities ?? false
  const fillMissingRequired = explicitFillMissingRequired ?? false

  if (
    worldType === undefined
    && layers === undefined
    && crossRefs === undefined
    && !deriveFromEntities
    && !fillMissingRequired
  ) {
    throw new Error(
      `${toolName}: 至少需提供 worldType / layers / crossRefs / deriveFromEntities / fillMissingRequired 之一`,
    )
  }

  const cleanParams: Record<string, unknown> = {
    ...(worldType !== undefined ? { worldType } : {}),
    ...(explicitMode !== undefined ? { mode: explicitMode } : {}),
    ...(layers !== undefined ? { layers } : {}),
    ...(crossRefs !== undefined ? { crossRefs } : {}),
    ...(explicitDeriveFromEntities !== undefined ? { deriveFromEntities: explicitDeriveFromEntities } : {}),
    ...(explicitFillMissingRequired !== undefined ? { fillMissingRequired: explicitFillMissingRequired } : {}),
  }

  return {
    worldType,
    mode,
    layers,
    crossRefs,
    deriveFromEntities,
    fillMissingRequired,
    cleanParams,
  }
}

// ============================================================================
// 2. director.commit_phase
// ============================================================================

export interface ParsedDirectorCommitPhaseParams {
  ideaPatch?: Partial<DirectorIdeaInput>
  expectedPhase?: DirectorPhase
  retryIfFailed: boolean
  persistOnBlocked: boolean
  /** 仅包含调用方显式传入的已规范化字段（不合成 retryIfFailed/persistOnBlocked 默认值） */
  cleanParams: Record<string, unknown>
}

/**
 * 同步校验并规范化 `director.commit_phase` / Stage 2 `director_commit_phase` 参数，
 * 供预览、执行与门面工具共享。
 */
export function parseDirectorCommitPhaseParams(
  params: unknown,
  options?: PlanningWriteParseOptions,
): ParsedDirectorCommitPhaseParams {
  const toolName = options?.toolName ?? "director.commit_phase"
  const clean = normalizeStrictObject(params, COMMIT_PHASE_KEYS, new Set(), toolName, "params", options)

  let ideaPatch: Partial<DirectorIdeaInput> | undefined
  if ("idea" in clean) {
    const cleanIdea = normalizeStrictObject(clean.idea, IDEA_KEYS, new Set(), toolName, "idea")
    const nextPatch: Partial<DirectorIdeaInput> = {}
    if ("title" in cleanIdea) {
      nextPatch.title = validateSingleLineString(cleanIdea.title, toolName, "idea.title", 1, 200)
    }
    if ("genre" in cleanIdea) {
      nextPatch.genre = validateSingleLineString(cleanIdea.genre, toolName, "idea.genre", 1, 128)
    }
    if ("coreConflict" in cleanIdea) {
      nextPatch.coreConflict = validateMultilineString(
        cleanIdea.coreConflict,
        toolName,
        "idea.coreConflict",
        1,
        2_000,
      )
    }
    if (Object.keys(nextPatch).length > 0) {
      ideaPatch = nextPatch
    }
  }

  let expectedPhase: DirectorPhase | undefined
  if ("expectedPhase" in clean) {
    if (typeof clean.expectedPhase !== "string" || !DIRECTOR_PHASE_SET.has(clean.expectedPhase)) {
      throw new Error(
        `${toolName}: \`expectedPhase\` 必须是 ${PLANNING_DIRECTOR_PHASES.join(" | ")} 之一`,
      )
    }
    expectedPhase = clean.expectedPhase as DirectorPhase
  }

  const explicitRetryIfFailed =
    "retryIfFailed" in clean
      ? validateBoolean(clean.retryIfFailed, toolName, "retryIfFailed")
      : undefined
  const explicitPersistOnBlocked =
    "persistOnBlocked" in clean
      ? validateBoolean(clean.persistOnBlocked, toolName, "persistOnBlocked")
      : undefined

  const retryIfFailed = explicitRetryIfFailed ?? true
  const persistOnBlocked = explicitPersistOnBlocked ?? false

  const cleanParams: Record<string, unknown> = {
    ...(ideaPatch !== undefined ? { idea: ideaPatch } : {}),
    ...(expectedPhase !== undefined ? { expectedPhase } : {}),
    ...(explicitRetryIfFailed !== undefined ? { retryIfFailed: explicitRetryIfFailed } : {}),
    ...(explicitPersistOnBlocked !== undefined ? { persistOnBlocked: explicitPersistOnBlocked } : {}),
  }

  return {
    ideaPatch,
    expectedPhase,
    retryIfFailed,
    persistOnBlocked,
    cleanParams,
  }
}

// ============================================================================
// 3. rules.upsert_book_rules
// ============================================================================

export interface ParsedRulesUpsertBookRulesParams {
  mode: "merge" | "replace"
  version?: string
  prohibitions?: string[]
  allowedDeviations?: string[]
  protagonistPatch?: {
    name: string
    personalityLock?: string[]
    behavioralConstraints?: string[]
  }
  genreLockPatch?: {
    primary: string
    forbidden?: string[]
  }
  eraConstraintsPatch?: {
    enabled: boolean
    anachronismTerms?: string[]
    period?: string
    region?: string
    severity?: "error" | "warn"
    exemptContexts?: string[]
  }
  fanficMode?: FanficMode
  waveAPatch?: ParsedWaveABookRulesPatch
  waveCPatch?: ParsedWaveCBookRulesPatch
  /** 仅包含调用方显式传入的已规范化字段（不合成 mode 等默认值） */
  cleanParams: Record<string, unknown>
}

/**
 * 同步校验并规范化 `rules.upsert_book_rules` / Stage 2 `rules_upsert_book_rules` 参数，
 * 供预览、执行与门面工具共享。
 */
function parseBookRulesProtagonistPatch(
  raw: unknown,
  toolName: string,
): NonNullable<ParsedRulesUpsertBookRulesParams["protagonistPatch"]> {
  const p = normalizeStrictObject(raw, PROTAGONIST_KEYS, new Set(["name"]), toolName, "protagonist")
  return {
    name: validateSingleLineString(p.name, toolName, "protagonist.name", 1, 128),
    ...("personalityLock" in p
      ? {
          personalityLock: validateStringArray(
            p.personalityLock,
            toolName,
            "protagonist.personalityLock",
            { maxItems: 100, maxItemChars: 200, singleLine: true },
          ),
        }
      : {}),
    ...("behavioralConstraints" in p
      ? {
          behavioralConstraints: validateStringArray(
            p.behavioralConstraints,
            toolName,
            "protagonist.behavioralConstraints",
            { maxItems: 100, maxItemChars: 200, singleLine: true },
          ),
        }
      : {}),
  }
}

function parseBookRulesGenreLockPatch(
  raw: unknown,
  toolName: string,
): NonNullable<ParsedRulesUpsertBookRulesParams["genreLockPatch"]> {
  const g = normalizeStrictObject(raw, GENRE_LOCK_KEYS, new Set(["primary"]), toolName, "genreLock")
  return {
    primary: validateSingleLineString(g.primary, toolName, "genreLock.primary", 1, 128),
    ...("forbidden" in g
      ? {
          forbidden: validateStringArray(g.forbidden, toolName, "genreLock.forbidden", {
            maxItems: 100,
            maxItemChars: 200,
            singleLine: true,
          }),
        }
      : {}),
  }
}

function parseBookRulesEraConstraintsPatch(
  raw: unknown,
  toolName: string,
): NonNullable<ParsedRulesUpsertBookRulesParams["eraConstraintsPatch"]> {
  const e = normalizeStrictObject(raw, ERA_CONSTRAINTS_KEYS, new Set(["enabled"]), toolName, "eraConstraints")
  return {
    enabled: validateBoolean(e.enabled, toolName, "eraConstraints.enabled"),
    ...("anachronismTerms" in e
      ? {
          anachronismTerms: validateStringArray(
            e.anachronismTerms,
            toolName,
            "eraConstraints.anachronismTerms",
            { maxItems: 200, maxItemChars: 200, singleLine: true },
          ),
        }
      : {}),
    ...("period" in e
      ? { period: validateSingleLineString(e.period, toolName, "eraConstraints.period", 1, 128) }
      : {}),
    ...("region" in e
      ? { region: validateSingleLineString(e.region, toolName, "eraConstraints.region", 1, 128) }
      : {}),
    ...("severity" in e
      ? (() => {
          if (e.severity !== "error" && e.severity !== "warn") {
            throw new Error(`${toolName}: \`eraConstraints.severity\` 必须为 "error" 或 "warn"`)
          }
          return { severity: e.severity }
        })()
      : {}),
    ...("exemptContexts" in e
      ? {
          exemptContexts: validateStringArray(
            e.exemptContexts,
            toolName,
            "eraConstraints.exemptContexts",
            { maxItems: 100, maxItemChars: 200, singleLine: true },
          ),
        }
      : {}),
  }
}

function hasAnyBookRulesField(values: readonly unknown[]): boolean {
  return values.some((v) => v !== undefined)
}

export function parseRulesUpsertBookRulesParams(
  params: unknown,
  options?: PlanningWriteParseOptions,
): ParsedRulesUpsertBookRulesParams {
  const toolName = options?.toolName ?? "rules.upsert_book_rules"
  const clean = normalizeStrictObject(params, UPSERT_BOOK_RULES_KEYS, new Set(), toolName, "params", options)

  const { mode, explicitMode } = parseUpsertMode(clean, toolName)
  const version =
    "version" in clean
      ? validateSingleLineString(clean.version, toolName, "version", 1, 32)
      : undefined
  const prohibitions =
    "prohibitions" in clean
      ? validateStringArray(clean.prohibitions, toolName, "prohibitions", {
          maxItems: 200,
          maxItemChars: 200,
          singleLine: true,
        })
      : undefined
  const allowedDeviations =
    "allowedDeviations" in clean
      ? validateStringArray(clean.allowedDeviations, toolName, "allowedDeviations", {
          maxItems: 200,
          maxItemChars: 200,
          singleLine: true,
        })
      : undefined

  const protagonistPatch = "protagonist" in clean
    ? parseBookRulesProtagonistPatch(clean.protagonist, toolName)
    : undefined
  const genreLockPatch = "genreLock" in clean
    ? parseBookRulesGenreLockPatch(clean.genreLock, toolName)
    : undefined
  const eraConstraintsPatch = "eraConstraints" in clean
    ? parseBookRulesEraConstraintsPatch(clean.eraConstraints, toolName)
    : undefined

  let fanficMode: FanficMode | undefined
  if ("fanficMode" in clean) {
    if (typeof clean.fanficMode !== "string" || !FANFIC_MODE_SET.has(clean.fanficMode)) {
      throw new Error(`${toolName}: \`fanficMode\` 仅支持 canon | au | ooc | cp`)
    }
    fanficMode = clean.fanficMode as FanficMode
  }

  const waveAPatch = parseWaveABookRulesParams(clean, toolName)
  const waveCPatch = parseWaveCBookRulesParams(clean, toolName)
  const hasRuleField =
    waveAPatch.hasAny
    || waveCPatch.hasAny
    || hasAnyBookRulesField([
      version,
      prohibitions,
      allowedDeviations,
      protagonistPatch,
      genreLockPatch,
      eraConstraintsPatch,
      fanficMode,
    ])

  if (mode === "merge" && !hasRuleField) {
    throw new Error(`${toolName}: merge 模式下至少需提供一个规则字段`)
  }

  const cleanParams: Record<string, unknown> = {
    ...(explicitMode !== undefined ? { mode: explicitMode } : {}),
    ...(version !== undefined ? { version } : {}),
    ...(prohibitions !== undefined ? { prohibitions } : {}),
    ...(allowedDeviations !== undefined ? { allowedDeviations } : {}),
    ...(protagonistPatch !== undefined ? { protagonist: protagonistPatch } : {}),
    ...(genreLockPatch !== undefined ? { genreLock: genreLockPatch } : {}),
    ...(eraConstraintsPatch !== undefined ? { eraConstraints: eraConstraintsPatch } : {}),
    ...(fanficMode !== undefined ? { fanficMode } : {}),
    ...waveAPatch.cleanParams,
    ...waveCPatch.cleanParams,
  }

  return {
    mode,
    version,
    prohibitions,
    allowedDeviations,
    protagonistPatch,
    genreLockPatch,
    eraConstraintsPatch,
    fanficMode,
    waveAPatch,
    waveCPatch,
    cleanParams,
  }
}

// ============================================================================
// 4. compass.update
// ============================================================================

export interface ParsedCompassUpdateParams {
  patch: CompassUpdate
  endingDirection?: string
  newThreads?: string[]
  resolvedThreads?: string[]
  estimatedScale?: string
  declareFinalVolume?: number
  /** 仅包含调用方显式传入的已规范化字段 */
  cleanParams: Record<string, unknown>
}

/**
 * 同步校验并规范化 `compass.update` / Stage 2 `compass_update` 参数，
 * 供预览、执行与门面工具共享。
 */
export function parseCompassUpdateParams(
  params: unknown,
  options?: PlanningWriteParseOptions,
): ParsedCompassUpdateParams {
  const toolName = options?.toolName ?? "compass.update"
  const clean = normalizeStrictObject(params, COMPASS_UPDATE_KEYS, new Set(), toolName, "params", options)

  const patch: CompassUpdate = {}
  if ("endingDirection" in clean) {
    patch.endingDirection = validateMultilineString(
      clean.endingDirection,
      toolName,
      "endingDirection",
      0,
      2_000,
    )
  }
  if ("newThreads" in clean) {
    patch.newThreads = validateStringArray(clean.newThreads, toolName, "newThreads", {
      maxItems: 100,
      maxItemChars: 300,
      singleLine: true,
    })
  }
  if ("resolvedThreads" in clean) {
    patch.resolvedThreads = validateStringArray(
      clean.resolvedThreads,
      toolName,
      "resolvedThreads",
      {
        maxItems: 100,
        maxItemChars: 300,
        singleLine: true,
      },
    )
  }
  if ("estimatedScale" in clean) {
    patch.estimatedScale = validateSingleLineString(
      clean.estimatedScale,
      toolName,
      "estimatedScale",
      0,
      200,
    )
  }
  if ("declareFinalVolume" in clean) {
    patch.declareFinalVolume = validatePositiveInt(
      clean.declareFinalVolume,
      toolName,
      "declareFinalVolume",
      1,
      MAX_VOLUME_NUMBER,
    )
  }

  if (Object.keys(patch).length === 0) {
    throw new Error(
      `${toolName}: 至少需提供 endingDirection / newThreads / resolvedThreads / estimatedScale / declareFinalVolume 之一`,
    )
  }

  const cleanParams: Record<string, unknown> = {
    ...(patch.endingDirection !== undefined ? { endingDirection: patch.endingDirection } : {}),
    ...(patch.newThreads !== undefined ? { newThreads: patch.newThreads } : {}),
    ...(patch.resolvedThreads !== undefined ? { resolvedThreads: patch.resolvedThreads } : {}),
    ...(patch.estimatedScale !== undefined ? { estimatedScale: patch.estimatedScale } : {}),
    ...(patch.declareFinalVolume !== undefined ? { declareFinalVolume: patch.declareFinalVolume } : {}),
  }

  return {
    patch,
    endingDirection: patch.endingDirection,
    newThreads: patch.newThreads,
    resolvedThreads: patch.resolvedThreads,
    estimatedScale: patch.estimatedScale,
    declareFinalVolume: patch.declareFinalVolume,
    cleanParams,
  }
}

// ============================================================================
// 5. foreshadowing.upsert
// ============================================================================

export interface ParsedForeshadowingUpsertParams {
  id?: string
  name?: string
  description?: string
  status?: ForeshadowingStatus
  plantedChapter?: number
  advancedChapters?: number[]
  resolvedChapter?: number
  relatedCharacters?: string[]
  relatedEvents?: string[]
  notes?: string
  horizon?: ForeshadowingHorizon
  targetVolume?: number
  targetPayoffRange?: [number, number]
  nextTouchChapter?: number
  /** 仅包含调用方显式传入的已规范化字段 */
  cleanParams: Record<string, unknown>
}

/**
 * 同步校验并规范化 `foreshadowing.upsert` / Stage 2 `foreshadowing_upsert` 参数，
 * 供预览、执行与门面工具共享。
 */
export function parseForeshadowingUpsertParams(
  params: unknown,
  options?: PlanningWriteParseOptions,
): ParsedForeshadowingUpsertParams {
  const toolName = options?.toolName ?? "foreshadowing.upsert"
  const clean = normalizeStrictObject(params, FORESHADOWING_UPSERT_KEYS, new Set(), toolName, "params", options)

  const id = "id" in clean ? validateAsciiId(clean.id, toolName, "id") : undefined
  const name =
    "name" in clean ? validateSingleLineString(clean.name, toolName, "name", 1, 200) : undefined
  if (id === undefined && name === undefined) {
    throw new Error(`${toolName}: 至少需提供 \`id\` 或 \`name\``)
  }

  const description =
    "description" in clean
      ? validateMultilineString(clean.description, toolName, "description", 0, 2_000)
      : undefined
  let status: ForeshadowingStatus | undefined
  if ("status" in clean) {
    if (typeof clean.status !== "string" || !FORESHADOWING_STATUS_SET.has(clean.status)) {
      throw new Error(`${toolName}: \`status\` 仅支持 planted | advanced | resolved | abandoned`)
    }
    status = clean.status as ForeshadowingStatus
  }
  const plantedChapter =
    "plantedChapter" in clean
      ? validatePositiveInt(clean.plantedChapter, toolName, "plantedChapter", 1, MAX_CHAPTER_NUMBER)
      : undefined
  const advancedChapters =
    "advancedChapters" in clean
      ? validatePositiveIntArray(
          clean.advancedChapters,
          toolName,
          "advancedChapters",
          200,
          MAX_CHAPTER_NUMBER,
        )
      : undefined
  const resolvedChapter =
    "resolvedChapter" in clean
      ? validatePositiveInt(
          clean.resolvedChapter,
          toolName,
          "resolvedChapter",
          1,
          MAX_CHAPTER_NUMBER,
        )
      : undefined
  const relatedCharacters =
    "relatedCharacters" in clean
      ? validateStringArray(clean.relatedCharacters, toolName, "relatedCharacters", {
          maxItems: 100,
          maxItemChars: 128,
          singleLine: true,
        })
      : undefined
  const relatedEvents =
    "relatedEvents" in clean
      ? validateStringArray(clean.relatedEvents, toolName, "relatedEvents", {
          maxItems: 100,
          maxItemChars: 200,
          singleLine: true,
        })
      : undefined
  const notes =
    "notes" in clean ? validateMultilineString(clean.notes, toolName, "notes", 0, 2_000) : undefined
  const schedule = parseForeshadowingScheduleFields(clean, toolName, {
    validatePositiveInt,
    validatePositiveIntArray,
    maxChapterNumber: MAX_CHAPTER_NUMBER,
  })

  const cleanParams: Record<string, unknown> = {
    ...(id !== undefined ? { id } : {}),
    ...(name !== undefined ? { name } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(plantedChapter !== undefined ? { plantedChapter } : {}),
    ...(advancedChapters !== undefined ? { advancedChapters } : {}),
    ...(resolvedChapter !== undefined ? { resolvedChapter } : {}),
    ...(relatedCharacters !== undefined ? { relatedCharacters } : {}),
    ...(relatedEvents !== undefined ? { relatedEvents } : {}),
    ...(notes !== undefined ? { notes } : {}),
    ...schedule,
  }

  return {
    id,
    name,
    description,
    status,
    plantedChapter,
    advancedChapters,
    resolvedChapter,
    relatedCharacters,
    relatedEvents,
    notes,
    ...schedule,
    cleanParams,
  }
}

// ============================================================================
// 6. subplot.upsert
// ============================================================================

export interface ParsedSubplotUpsertParams {
  id?: string
  title?: string
  status?: SubplotStatus
  startChapter?: number
  resolvedChapter?: number
  lastSeenChapter?: number
  targetResolutionChapter?: number
  abandoned?: boolean
  relatedCharacters?: string[]
  summary?: string
  progressEntry?: string
  progress?: string[]
  notes?: string
  /** 仅包含调用方显式传入的已规范化字段 */
  cleanParams: Record<string, unknown>
}

/**
 * 同步校验并规范化 `subplot.upsert` / Stage 2 `subplot_upsert` 参数，
 * 供预览、执行与门面工具共享。
 */
export function parseSubplotUpsertParams(
  params: unknown,
  options?: PlanningWriteParseOptions,
): ParsedSubplotUpsertParams {
  const toolName = options?.toolName ?? "subplot.upsert"
  const clean = normalizeStrictObject(params, SUBPLOT_UPSERT_KEYS, new Set(), toolName, "params", options)

  const id = "id" in clean ? validateAsciiId(clean.id, toolName, "id") : undefined
  const title =
    "title" in clean ? validateSingleLineString(clean.title, toolName, "title", 1, 200) : undefined
  if (id === undefined && title === undefined) {
    throw new Error(`${toolName}: 至少需提供 \`id\` 或 \`title\``)
  }

  let status: SubplotStatus | undefined
  if ("status" in clean) {
    if (typeof clean.status !== "string" || !SUBPLOT_STATUS_SET.has(clean.status)) {
      throw new Error(`${toolName}: \`status\` 仅支持 proposed | active | paused | resolved`)
    }
    status = clean.status as SubplotStatus
  }
  const startChapter =
    "startChapter" in clean
      ? validatePositiveInt(clean.startChapter, toolName, "startChapter", 1, MAX_CHAPTER_NUMBER)
      : undefined
  const resolvedChapter =
    "resolvedChapter" in clean
      ? validatePositiveInt(
          clean.resolvedChapter,
          toolName,
          "resolvedChapter",
          1,
          MAX_CHAPTER_NUMBER,
        )
      : undefined
  const lastSeenChapter =
    "lastSeenChapter" in clean
      ? validatePositiveInt(
          clean.lastSeenChapter,
          toolName,
          "lastSeenChapter",
          1,
          MAX_CHAPTER_NUMBER,
        )
      : undefined
  const targetResolutionChapter =
    "targetResolutionChapter" in clean
      ? validatePositiveInt(
          clean.targetResolutionChapter,
          toolName,
          "targetResolutionChapter",
          1,
          MAX_CHAPTER_NUMBER,
        )
      : undefined
  const abandoned =
    "abandoned" in clean ? validateBoolean(clean.abandoned, toolName, "abandoned") : undefined
  const relatedCharacters =
    "relatedCharacters" in clean
      ? validateStringArray(clean.relatedCharacters, toolName, "relatedCharacters", {
          maxItems: 100,
          maxItemChars: 128,
          singleLine: true,
        })
      : undefined
  const summary =
    "summary" in clean
      ? validateMultilineString(clean.summary, toolName, "summary", 0, 2_000)
      : undefined
  const progressEntry =
    "progressEntry" in clean
      ? validateMultilineString(clean.progressEntry, toolName, "progressEntry", 1, 1_000)
      : undefined
  const progress =
    "progress" in clean
      ? validateStringArray(clean.progress, toolName, "progress", {
          maxItems: 200,
          maxItemChars: 1_000,
        })
      : undefined
  const notes =
    "notes" in clean ? validateMultilineString(clean.notes, toolName, "notes", 0, 2_000) : undefined

  const cleanParams: Record<string, unknown> = {
    ...(id !== undefined ? { id } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(startChapter !== undefined ? { startChapter } : {}),
    ...(resolvedChapter !== undefined ? { resolvedChapter } : {}),
    ...(lastSeenChapter !== undefined ? { lastSeenChapter } : {}),
    ...(targetResolutionChapter !== undefined ? { targetResolutionChapter } : {}),
    ...(abandoned !== undefined ? { abandoned } : {}),
    ...(relatedCharacters !== undefined ? { relatedCharacters } : {}),
    ...(summary !== undefined ? { summary } : {}),
    ...(progressEntry !== undefined ? { progressEntry } : {}),
    ...(progress !== undefined ? { progress } : {}),
    ...(notes !== undefined ? { notes } : {}),
  }

  return {
    id,
    title,
    status,
    startChapter,
    resolvedChapter,
    lastSeenChapter,
    targetResolutionChapter,
    abandoned,
    relatedCharacters,
    summary,
    progressEntry,
    progress,
    notes,
    cleanParams,
  }
}
