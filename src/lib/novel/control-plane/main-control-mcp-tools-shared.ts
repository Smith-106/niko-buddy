// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import type { CharacterReadResult, ForeshadowingListResult } from "@/lib/mcp/atomic-read-tools"
import type { MechanicalGateAnyReport, MechanicalGateInput } from "@/lib/mcp/mechanical-gate"
import type { AuditLongformHealthResult } from "@/lib/mcp/phase3-read-tools"
import type {
  CompassUpdateResult,
  DirectorCommitPhaseResult,
  DirectorUpsertWorldResult,
  ForeshadowingUpsertResult,
  RulesUpsertBookRulesResult,
  SubplotUpsertResult,
} from "@/lib/mcp/planning-write-tools"
import type { SkillsGetResult, SkillsListResult } from "@/lib/mcp/skills-read-tools"
import type { WorkflowNextResult } from "@/lib/mcp/workflow-draft-tools"
import type { CanonEdgeFilter, CanonEdgeKind, CanonFact } from "../canon/canon-graph-client"
import type { ChapterSnapshot } from "../chapter/chapter-ingest"
import type { ProjectionStatusLedger } from "../projection-status-ledger"
import {
  arePathsEqual,
  validateLexicalAbsoluteNonRootDirPath,
} from "@/lib/path-utils"

export const MAIN_CONTROL_MCP_TOOL_NAMES = [
  "gate_check_mechanical",
  "audit_longform_health",
  "canon_query",
  "foreshadowing_list",
  "character_read",
  "workflow_next",
  "skills_list",
  "skills_get",
] as const

export type MainControlMcpToolName = (typeof MAIN_CONTROL_MCP_TOOL_NAMES)[number]

/** MainControl 阶段 2 opt-in 确认式规划/设定写门面工具名（严禁暴露 draft.accept）。 */
export const MAIN_CONTROL_MCP_WRITE_TOOL_NAMES = [
  "director_upsert_world",
  "character_upsert",
  "foreshadowing_upsert",
  "rules_upsert_book_rules",
  "director_commit_phase",
  "compass_update",
  "subplot_upsert",
] as const

export type MainControlMcpWriteToolName = (typeof MAIN_CONTROL_MCP_WRITE_TOOL_NAMES)[number]

/** 单次只读门面返回文本上限（字符），对齐 Runner 10,000 上限并预留证据 ID 头，避免二次截断。 */
export const MAX_MAIN_CONTROL_MCP_OUTPUT_CHARS = 9_600


export const READ_ONLY_META = {
  readOnly: true as const,
  llmCalls: 0 as const,
  diskWrites: 0 as const,
}

const VALID_CANON_EDGE_KINDS = new Set<string>([
  "world_fact",
  "motivation",
  "arc",
  "foreshadow",
  "hook",
  "attribute",
])

export const AUDIT_LONGFORM_ALLOWED_KEYS = [
  "currentChapter",
  "chapterStart",
  "chapterEnd",
  "volume",
  "sections",
  "topK",
  "includeDetails",
  "emotionBreakerThreshold",
] as const

export const FORESHADOWING_LIST_ALLOWED_KEYS = [
  "status",
  "character",
  "currentChapter",
  "includeDebt",
  "debtLevel",
  "offset",
  "limit",
] as const

export const CHARACTER_READ_ALLOWED_KEYS = [
  "name",
  "query",
  "aliveOnly",
  "includeAura",
  "includeState",
  "includeRelationships",
  "offset",
  "limit",
] as const

export const WORKFLOW_NEXT_ALLOWED_KEYS = [
  "targetChapter",
  "draftId",
] as const

export const SKILLS_LIST_ALLOWED_KEYS = [
  "stage",
  "kind",
  "includeDeAi",
  "includeBuiltin",
  "enabledOnly",
  "query",
  "offset",
  "limit",
] as const

export const SKILLS_GET_ALLOWED_KEYS = [
  "ids",
  "names",
  "stage",
  "includeDeAi",
  "includeDisabled",
  "stripFrontmatter",
  "maxCharsPerSkill",
  "maxTotalChars",
] as const

export interface MainControlMcpToolDeps {
  runMechanicalGateForMcp: (input: MechanicalGateInput) => Promise<MechanicalGateAnyReport>
  runAuditLongformHealth: (
    projectPath: string,
    params?: Record<string, unknown>,
  ) => Promise<AuditLongformHealthResult>
  runForeshadowingList: (
    projectPath: string,
    params?: Record<string, unknown>,
  ) => Promise<ForeshadowingListResult>
  runCharacterRead: (
    projectPath: string,
    params?: Record<string, unknown>,
  ) => Promise<CharacterReadResult>
  runWorkflowNext: (
    projectPath: string,
    params?: Record<string, unknown>,
  ) => Promise<WorkflowNextResult>
  runSkillsList: (
    projectPath: string,
    params?: Record<string, unknown>,
  ) => Promise<SkillsListResult>
  runSkillsGet: (
    projectPath: string,
    params?: Record<string, unknown>,
  ) => Promise<SkillsGetResult>
  queryCanonEdges: (projectId: string, filter: CanonEdgeFilter) => Promise<CanonFact[]>
  loadAllSnapshots: (projectPath: string) => Promise<ChapterSnapshot[]>
  loadProjectionStatusLedger: (projectPath: string) => Promise<ProjectionStatusLedger | undefined>
  /** 测试覆写：序列化输出字符上限（默认 9600，且始终不超过 9600）。 */
  maxOutputChars?: number
  /** W2-3: 启用 Steward 只读工具 `_freshness` 时效元数据自动注入。 */
  injectFreshnessMeta?: boolean
  /** W2-3: 可选自定义时效元数据解析器（注入后自动启用 `_freshness` 包装）。 */
  resolveFreshnessMeta?: (
    toolName: string,
    params: Record<string, unknown>,
    parsedResult: unknown,
  ) => Promise<import("./steward-freshness-meta").StewardFreshnessMeta | null>
    | import("./steward-freshness-meta").StewardFreshnessMeta
    | null
}

export function resolveOutputCap(raw?: number): number {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return Math.min(Math.floor(raw), MAX_MAIN_CONTROL_MCP_OUTPUT_CHARS)
  }
  return MAX_MAIN_CONTROL_MCP_OUTPUT_CHARS
}

/** 安全序列化只读门面结果（紧凑 JSON 缩减 token 膨胀），超过上限时截断并附显式说明。 */
export function formatMainControlMcpOutput(
  value: unknown,
  maxChars = MAX_MAIN_CONTROL_MCP_OUTPUT_CHARS,
): string {
  const cap = resolveOutputCap(maxChars)
  const serialized = JSON.stringify(value) ?? String(value)
  if (serialized.length <= cap) {
    return serialized
  }
  const note = `\n...[输出已截断：原始 ${serialized.length} 字符，上限 ${cap} 字符；请缩小过滤条件或分页重试]`
  if (note.length >= cap) {
    return note.slice(0, cap)
  }
  const keep = cap - note.length
  return `${serialized.slice(0, keep)}${note}`
}

export function pickDefinedParams(
  params: Record<string, unknown>,
  allowedKeys: readonly string[],
): Record<string, unknown> {
  const picked: Record<string, unknown> = {}
  for (const key of allowedKeys) {
    if (key in params && params[key] !== undefined && params[key] !== null) {
      picked[key] = params[key]
    }
  }
  return picked
}

export function asOptionalNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

export function asOptionalPositiveInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) return undefined
  return value
}

export function asOptionalNonNegativeInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) return undefined
  return value
}

export function asOptionalStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const items = value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
  return items.length > 0 ? items : undefined
}

export interface ParsedCanonQueryParams {
  subject?: string
  entityIds?: string[]
  predicates?: string[]
  knownBy?: string
  edgeKinds?: CanonEdgeKind[]
  validAtChapter?: number
  includeInvalidated?: boolean
  archived?: boolean
  limit: number
  offset: number
}

export function parseCanonQueryParams(params: Record<string, unknown>): ParsedCanonQueryParams {
  const nestedFilter =
    params.filter && typeof params.filter === "object" && !Array.isArray(params.filter)
      ? (params.filter as Record<string, unknown>)
      : {}

  const subject = asOptionalNonEmptyString(params.subject)
  const rawEntityIds = asOptionalStringArray(nestedFilter.entityIds ?? params.entityIds)
  const entityIds = rawEntityIds ?? (subject ? [subject] : undefined)

  const singlePredicate = asOptionalNonEmptyString(params.predicate)
  const rawPredicates = asOptionalStringArray(nestedFilter.predicates ?? params.predicates)
  const predicates = rawPredicates ?? (singlePredicate ? [singlePredicate] : undefined)

  const knownBy = asOptionalNonEmptyString(nestedFilter.knownBy ?? params.knownBy)

  const rawEdgeKinds = asOptionalStringArray(nestedFilter.edgeKinds ?? params.edgeKinds)
  const edgeKinds = rawEdgeKinds
    ?.filter((k): k is CanonEdgeKind => VALID_CANON_EDGE_KINDS.has(k))

  const validAtChapter = asOptionalPositiveInt(
    nestedFilter.validAtChapter ?? params.validAtChapter ?? params.chapterNumber,
  )

  const includeInvalidatedVal = nestedFilter.includeInvalidated ?? params.includeInvalidated
  const includeInvalidated = typeof includeInvalidatedVal === "boolean" ? includeInvalidatedVal : undefined

  const archivedVal = nestedFilter.archived ?? params.archived
  const archived = typeof archivedVal === "boolean" ? archivedVal : undefined

  const rawLimit = asOptionalPositiveInt(nestedFilter.limit ?? params.limit) ?? 50
  const limit = Math.min(rawLimit, 200)
  const offset = asOptionalNonNegativeInt(nestedFilter.offset ?? params.offset) ?? 0

  return {
    subject,
    entityIds,
    predicates,
    knownBy,
    edgeKinds: edgeKinds && edgeKinds.length > 0 ? edgeKinds : undefined,
    validAtChapter,
    includeInvalidated,
    archived,
    limit,
    offset,
  }
}

const CHARACTER_UPSERT_ALLOWED_KEYS = [
  "name",
  "role",
  "desire",
  "flaw",
] as const

const VALID_CHARACTER_ROLES = new Set<string>(["protagonist", "antagonist", "supporting"])
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/

export interface CharacterUpsertResult {
  name: string
  role: "protagonist" | "antagonist" | "supporting"
  path: string
  meta: {
    llmCalls: 0
    draftFirst: true
    formalChaptersMutated: false
  }
}

export interface MainControlMcpWriteToolDeps {
  runDirectorUpsertWorld: (
    projectPath: string,
    params: Record<string, unknown>,
  ) => Promise<DirectorUpsertWorldResult>
  upsertCharacterEntity: (
    projectPath: string,
    entry: { name: string; role: string; desire: string; flaw: string },
  ) => Promise<string>
  runForeshadowingUpsert: (
    projectPath: string,
    params: Record<string, unknown>,
  ) => Promise<ForeshadowingUpsertResult>
  runRulesUpsertBookRules: (
    projectPath: string,
    params: Record<string, unknown>,
  ) => Promise<RulesUpsertBookRulesResult>
  runDirectorCommitPhase: (
    projectPath: string,
    params: Record<string, unknown>,
  ) => Promise<DirectorCommitPhaseResult>
  runCompassUpdate: (
    projectPath: string,
    params: Record<string, unknown>,
  ) => Promise<CompassUpdateResult>
  runSubplotUpsert: (
    projectPath: string,
    params: Record<string, unknown>,
  ) => Promise<SubplotUpsertResult>
  /** 可选期望项目根路径（用于 Stage 2 路径边界守卫）。 */
  expectedProjectPath?: string
  /** 测试覆写：序列化输出字符上限（默认 9600，且始终不超过 9600）。 */
  maxOutputChars?: number
}

function normalizeAndValidateStage2Root(
  rawPath: string,
  toolName: string,
  roleLabel: "projectPath" | "期望项目根路径",
): string {
  const result = validateLexicalAbsoluteNonRootDirPath(rawPath, {
    allowOuterWhitespace: true,
    checkAbsoluteFirst: false,
  })
  if (result.ok) {
    return result.normalizedPath
  }
  switch (result.code) {
    case "empty":
    case "whitespace_padding":
      throw new Error(`${toolName}: ${roleLabel} 不能为空`)
    case "control_char":
    case "encoded_traversal":
      throw new Error(`${toolName}: ${roleLabel}包含非法控制字符或编码路径穿越`)
    case "relative_segment":
      throw new Error(`${toolName}: ${roleLabel}不允许包含相对路径跃迁（. 或 ..）`)
    case "invalid_format":
      throw new Error(`${toolName}: ${roleLabel}路径格式非法`)
    case "not_absolute":
      throw new Error(`${toolName}: ${roleLabel}必须是绝对路径`)
    case "filesystem_root":
      throw new Error(
        `${toolName}: ${roleLabel}不能指向磁盘根目录或文件系统根目录：${result.normalizedPath ?? rawPath.trim()}`,
      )
  }
}

/**
 * 规范化并校验 Stage 2 写工具项目根路径（STD-W25-04 / STD-W3-05）：
 * - 统一正斜杠并裁剪首尾空白与尾部斜杠；
 * - 拦截空路径、控制字符、编码路径穿越、`.`/`..` 相对路径跃迁及非绝对路径；
 * - 当传入 `expectedProjectPath` 时，通过 `arePathsEqual` 执行 OS 感知精确路径等价校验
 *   （Windows 盘符与 UNC 大小写无关，POSIX 大小写敏感，拒绝越权子路径与兄弟目录）。
 */
export function assertStage2ProjectPath(
  projectPath: string,
  toolName: string,
  expectedProjectPath?: string,
): string {
  const cleanRoot = normalizeAndValidateStage2Root(projectPath, toolName, "projectPath")
  if (expectedProjectPath !== undefined) {
    const cleanExpected = normalizeAndValidateStage2Root(
      expectedProjectPath,
      toolName,
      "期望项目根路径",
    )
    if (!arePathsEqual(cleanRoot, cleanExpected)) {
      throw new Error(`${toolName}: projectPath 超出受信任项目根目录范围`)
    }
  }
  return cleanRoot
}

export interface ParsedCharacterUpsertParams {
  name: string
  role: "protagonist" | "antagonist" | "supporting"
  desire: string
  flaw: string
  previewPath: string
}

export function parseCharacterUpsertParams(
  projectRoot: string,
  params: Record<string, unknown>,
): ParsedCharacterUpsertParams {
  const clean = pickDefinedParams(params, CHARACTER_UPSERT_ALLOWED_KEYS)
  const readText = (field: "name" | "desire" | "flaw"): string => {
    const raw = clean[field]
    if (typeof raw !== "string" || raw.trim() === "") {
      throw new Error(`character_upsert 需要非空字符串参数 ${field}`)
    }
    if (CONTROL_CHAR_RE.test(raw)) {
      throw new Error(`character_upsert 的参数 ${field} 不能包含控制字符`)
    }
    return raw.trim()
  }
  const name = readText("name")
  if (name === "." || name === ".." || /(?:^|[\\/])\.\.(?:$|[\\/])/.test(name)) {
    throw new Error("character_upsert 的角色名不能包含路径穿越段")
  }
  const rawRole = typeof clean.role === "string" ? clean.role.trim() : ""
  if (!VALID_CHARACTER_ROLES.has(rawRole)) {
    throw new Error(
      `character_upsert 的 role 仅支持 protagonist / antagonist / supporting，收到 ${String(clean.role ?? "")}`,
    )
  }
  const desire = readText("desire")
  const flaw = readText("flaw")
  const safeName = name.replace(/[\\/:*?"<>|]/g, "_")
  return {
    name,
    role: rawRole as ParsedCharacterUpsertParams["role"],
    desire,
    flaw,
    previewPath: `${projectRoot}/wiki/entities/characters/${safeName}.md`,
  }
}
