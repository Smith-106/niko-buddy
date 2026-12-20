// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * skill-md-exporter.ts — Niko Buddy 写作技能模板与标准 `SKILL.md` 双向无损互转。
 *
 * - 顶层 YAML Frontmatter（`--- ... ---`）：`name`、`description`、可选 `license`/`compatibility`，
 *   以及 `metadata.nikoBuddy`（保存 `schema`、`id`、`kind`、`stages`、`modes`、`priority`、`tags`、`categoryId`、`source`、`createdAt`、`updatedAt`）。
 * - 安全与严格校验：使用 `js-yaml` 解析与转义；拒绝 NUL/控制字符、原型链污染键及 `hooks`/`exec`/`command`/`scripts`。
 */

import { dump as dumpYaml, load as loadYaml } from "js-yaml"
import {
  DEFAULT_SKILL_PRIORITY,
  normalizeUserSkill,
  type SkillKind,
  type SkillMode,
  type SkillStage,
  type UserSkill,
} from "./skill-library"

export const SKILL_MD_SCHEMA_ID = "niko-buddy-skill-md/1"

const NUL_BYTE_RE = /\0/
const SINGLE_LINE_CTRL_RE = /[\x00-\x1f\x7f\u2028\u2029]/
const DESC_CTRL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype", "hooks", "exec", "command", "scripts"])
const VALID_KINDS = new Set<SkillKind>(["style", "structure", "planning", "review", "rewrite", "output", "knowledge"])
const VALID_STAGES = new Set<SkillStage>(["planning", "drafting", "review", "rewrite", "output"])
const VALID_MODES = new Set<SkillMode>(["fast", "standard", "strict"])

export interface SkillMdNikoBuddyMetadata {
  schema: string
  id?: string
  kind?: SkillKind[]
  stages?: SkillStage[]
  modes?: SkillMode[]
  priority?: number
  tags?: string[]
  categoryId?: string
  source?: UserSkill["source"]
  createdAt?: number
  updatedAt?: number
}

export interface SkillMdFrontmatter {
  name: string
  description: string
  license?: string
  compatibility?: string
  metadata?: { nikoBuddy?: SkillMdNikoBuddyMetadata; [key: string]: unknown }
  [key: string]: unknown
}

export interface SkillMdExportOptions {
  preserveId?: boolean
  license?: string
  compatibility?: string
  includeTimestamps?: boolean
}

export interface SkillMdImportOptions {
  categoryId?: string
  preserveId?: boolean
  preserveSource?: boolean
  strict?: boolean
  requireDescription?: boolean
  now?: number
}

export type SkillMdParseResult =
  | { ok: true; skill: UserSkill; frontmatter: SkillMdFrontmatter; body: string }
  | { ok: false; error: string }

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function assertCleanSingleLine(value: string, fieldName: string): string {
  if (SINGLE_LINE_CTRL_RE.test(value)) {
    throw new Error(`SKILL_MD_INVALID_FIELD: ${fieldName} must not contain control characters or newlines`)
  }
  const trimmed = value.trim()
  if (!trimmed) throw new Error(`SKILL_MD_INVALID_FIELD: ${fieldName} must not be empty`)
  return trimmed
}

function validateObjectKeysSafe(node: unknown, strict: boolean): string | null {
  if (Array.isArray(node)) {
    for (const item of node) {
      const err = validateObjectKeysSafe(item, strict)
      if (err) return err
    }
    return null
  }
  if (!node || typeof node !== "object") return null
  for (const key of Object.keys(node as Record<string, unknown>)) {
    const lower = key.trim().toLowerCase()
    if (lower === "__proto__" || lower === "constructor" || lower === "prototype") {
      return `forbidden prototype key in YAML frontmatter: ${key}`
    }
    if (strict && FORBIDDEN_KEYS.has(lower)) {
      return `forbidden executable/hook key in strict SKILL.md frontmatter: ${key}`
    }
    const childErr = validateObjectKeysSafe((node as Record<string, unknown>)[key], strict)
    if (childErr) return childErr
  }
  return null
}

function splitFrontmatterAndBody(rawMarkdown: string): { yamlText: string; body: string } | { error: string } {
  if (typeof rawMarkdown !== "string") return { error: "SKILL.md input must be a string" }
  if (NUL_BYTE_RE.test(rawMarkdown)) return { error: "SKILL.md must not contain NUL bytes" }
  const lines = rawMarkdown.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n")
  if (lines.length < 3 || lines[0].trim() !== "---") {
    return { error: "SKILL.md must start with YAML frontmatter delimiter '---'" }
  }
  const closeIndex = lines.findIndex((line, idx) => idx > 0 && (line.trim() === "---" || line.trim() === "..."))
  if (closeIndex < 0) return { error: "SKILL.md frontmatter is missing closing delimiter '---'" }
  const yamlText = lines.slice(1, closeIndex).join("\n")
  if (!yamlText.trim()) return { error: "SKILL.md YAML frontmatter must not be empty" }
  const body = lines.slice(closeIndex + 1).join("\n").trim()
  if (!body) return { error: "SKILL.md Markdown body must not be empty" }
  return { yamlText, body }
}

function parseValidatedList<T extends string>(
  raw: unknown,
  fieldName: string,
  strict: boolean,
  allowed?: Set<T>,
): { ok: true; value: T[] | undefined } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, value: undefined }
  if (!Array.isArray(raw)) {
    return strict ? { ok: false, error: `${fieldName} must be an array of strings` } : { ok: true, value: undefined }
  }
  const out: T[] = []
  for (const item of raw) {
    if (typeof item !== "string") {
      if (strict) return { ok: false, error: `${fieldName} elements must be strings` }
      continue
    }
    if (SINGLE_LINE_CTRL_RE.test(item)) {
      return { ok: false, error: `${fieldName} elements must not contain control characters or newlines` }
    }
    const clean = item.trim() as T
    if (!clean) continue
    if (allowed && !allowed.has(clean)) {
      if (strict) return { ok: false, error: `${fieldName} contains unsupported value '${item}'` }
      continue
    }
    if (!out.includes(clean)) out.push(clean)
  }
  return { ok: true, value: allowed ? (out.length > 0 ? out : undefined) : out }
}

function parseOptionalSingleLine(
  raw: unknown,
  fieldName: string,
  allowEmpty: boolean,
  strict: boolean,
): { ok: true; value: string | undefined } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, value: undefined }
  if (typeof raw !== "string" || SINGLE_LINE_CTRL_RE.test(raw)) {
    return strict
      ? { ok: false, error: `Frontmatter '${fieldName}' must be a valid single-line string` }
      : { ok: true, value: undefined }
  }
  const trimmed = raw.trim()
  if (!allowEmpty && !trimmed) {
    return strict
      ? { ok: false, error: `Frontmatter '${fieldName}' must be a non-empty string` }
      : { ok: true, value: undefined }
  }
  return { ok: true, value: trimmed }
}

/** 将 Niko Buddy `UserSkill` 无损导出为标准 `SKILL.md`（YAML frontmatter + Markdown 正文）。 */
export function exportSkillToSkillMd(skill: UserSkill, options: SkillMdExportOptions = {}): string {
  const name = assertCleanSingleLine(skill.name ?? "", "name")
  const rawBody = (skill.content || skill.contentCache || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim()
  if (!rawBody) throw new Error("SKILL_MD_EMPTY_BODY: skill content must not be empty")
  if (NUL_BYTE_RE.test(rawBody)) throw new Error("SKILL_MD_INVALID_BODY: skill content must not contain NUL bytes")

  const rawDesc = (skill.description ?? "").replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim()
  if (DESC_CTRL_RE.test(rawDesc)) {
    throw new Error("SKILL_MD_INVALID_FIELD: description contains disallowed control characters")
  }

  const normalized = normalizeUserSkill({ ...skill, name, description: rawDesc, content: rawBody })
  for (const tag of normalized.tags) assertCleanSingleLine(tag, "tags[]")
  if (normalized.categoryId && SINGLE_LINE_CTRL_RE.test(normalized.categoryId)) {
    throw new Error("SKILL_MD_INVALID_FIELD: categoryId contains control characters")
  }

  const nikoMeta: SkillMdNikoBuddyMetadata = {
    schema: SKILL_MD_SCHEMA_ID,
    ...(options.preserveId !== false ? { id: normalized.id } : {}),
    kind: [...normalized.kind],
    stages: [...normalized.stages],
    modes: [...normalized.modes],
    priority: normalized.priority,
    tags: [...normalized.tags],
    categoryId: normalized.categoryId,
    source: normalized.source,
    ...(options.includeTimestamps !== false && typeof normalized.createdAt === "number"
      ? { createdAt: normalized.createdAt }
      : {}),
    ...(options.includeTimestamps !== false && typeof normalized.updatedAt === "number"
      ? { updatedAt: normalized.updatedAt }
      : {}),
  }

  const frontmatter: Record<string, unknown> = {
    name: normalized.name,
    description: normalized.description,
    ...(options.license?.trim() ? { license: assertCleanSingleLine(options.license, "license") } : {}),
    ...(options.compatibility?.trim()
      ? { compatibility: assertCleanSingleLine(options.compatibility, "compatibility") }
      : {}),
    metadata: { nikoBuddy: nikoMeta },
  }

  const yamlText = dumpYaml(frontmatter, { lineWidth: -1, noRefs: true, sortKeys: false, quotingType: '"' }).trimEnd()
  return `---\n${yamlText}\n---\n\n${normalized.content}\n`
}

function parseSkillDescriptionField(
  raw: unknown,
  requireDescription: boolean | undefined,
): { ok: true; value: string } | { ok: false; error: string } {
  if (raw === undefined) {
    return requireDescription ? { ok: false, error: "Frontmatter 'description' is required" } : { ok: true, value: "" }
  }
  if (typeof raw !== "string" || DESC_CTRL_RE.test(raw)) {
    return { ok: false, error: "Frontmatter 'description' must be a valid string" }
  }
  return { ok: true, value: raw.trim() }
}

function parseSkillPriorityField(
  raw: unknown,
  strict: boolean,
): { ok: true; value: number } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, value: DEFAULT_SKILL_PRIORITY }
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return strict ? { ok: false, error: "Frontmatter 'priority' must be a finite number" } : { ok: true, value: DEFAULT_SKILL_PRIORITY }
  }
  return { ok: true, value: raw }
}

function parseFiniteTimestamp(raw: unknown, fallback: number): number {
  return typeof raw === "number" && Number.isFinite(raw) ? raw : fallback
}

function parseSkillMetadataFields(
  loaded: Record<string, unknown>,
  nikoMeta: Record<string, unknown> | undefined,
  strict: boolean,
) {
  const kindsRes = parseValidatedList(nikoMeta?.kind ?? loaded.kind, "kind", strict, VALID_KINDS)
  if (!kindsRes.ok) return kindsRes
  const stagesRes = parseValidatedList(nikoMeta?.stages ?? loaded.stages, "stages", strict, VALID_STAGES)
  if (!stagesRes.ok) return stagesRes
  const modesRes = parseValidatedList(nikoMeta?.modes ?? loaded.modes, "modes", strict, VALID_MODES)
  if (!modesRes.ok) return modesRes
  const tagsRes = parseValidatedList<string>(nikoMeta?.tags ?? loaded.tags, "tags", strict)
  if (!tagsRes.ok) return tagsRes
  const priorityRes = parseSkillPriorityField(nikoMeta?.priority ?? loaded.priority, strict)
  if (!priorityRes.ok) return priorityRes
  const catRes = parseOptionalSingleLine(nikoMeta?.categoryId ?? loaded.categoryId, "categoryId", true, strict)
  if (!catRes.ok) return catRes
  const idRes = parseOptionalSingleLine(nikoMeta?.id ?? loaded.id, "id", false, strict)
  if (!idRes.ok) return idRes
  return {
    ok: true as const,
    kind: kindsRes.value,
    stages: stagesRes.value,
    modes: modesRes.value,
    tags: tagsRes.value,
    priority: priorityRes.value,
    categoryId: catRes.value,
    id: idRes.value,
  }
}

/** 严格解析 `SKILL.md` 并返回结构化成功/错误结果（零异常）。 */
export function parseSkillMdDocument(
  rawMarkdown: string,
  options: SkillMdImportOptions = {},
): SkillMdParseResult {
  const strict = options.strict !== false
  const split = splitFrontmatterAndBody(rawMarkdown)
  if ("error" in split) return { ok: false, error: split.error }

  let loaded: unknown
  try {
    loaded = loadYaml(split.yamlText)
  } catch (err) {
    return { ok: false, error: `Invalid YAML frontmatter: ${err instanceof Error ? err.message : String(err)}` }
  }
  if (!isPlainRecord(loaded)) return { ok: false, error: "YAML frontmatter must be a mapping object" }

  const safetyErr = validateObjectKeysSafe(loaded, strict)
  if (safetyErr) return { ok: false, error: safetyErr }

  const nameRes = parseOptionalSingleLine(loaded.name, "name", false, true)
  if (!nameRes.ok || !nameRes.value) {
    return { ok: false, error: !nameRes.ok ? nameRes.error : "Frontmatter 'name' is required" }
  }

  const descRes = parseSkillDescriptionField(loaded.description, options.requireDescription)
  if (!descRes.ok) return descRes

  const metadataBlock = isPlainRecord(loaded.metadata) ? loaded.metadata : undefined
  const nikoMeta = metadataBlock && isPlainRecord(metadataBlock.nikoBuddy) ? metadataBlock.nikoBuddy : metadataBlock
  const fields = parseSkillMetadataFields(loaded, nikoMeta, strict)
  if (!fields.ok) return fields

  const now = options.now ?? Date.now()
  const rawSource = nikoMeta?.source
  const source: UserSkill["source"] =
    options.preserveSource === true && (rawSource === "project" || rawSource === "uploaded") ? rawSource : "uploaded"

  const skill = normalizeUserSkill({
    id: options.preserveId !== false && fields.id ? fields.id : `skill:${now}`,
    name: nameRes.value,
    description: descRes.value,
    kind: fields.kind,
    stages: fields.stages,
    modes: fields.modes,
    content: split.body,
    source,
    priority: fields.priority,
    tags: fields.tags,
    categoryId: options.categoryId ?? fields.categoryId ?? "",
    createdAt: parseFiniteTimestamp(nikoMeta?.createdAt, now),
    updatedAt: parseFiniteTimestamp(nikoMeta?.updatedAt, now),
  })

  return {
    ok: true,
    skill,
    frontmatter: { ...(loaded as Record<string, unknown>), name: nameRes.value, description: descRes.value },
    body: split.body,
  }
}

/** 导入标准 `SKILL.md` 为 `UserSkill`；校验失败返回 `null`（对齐 `importSkillFromJson` 契约）。 */
export function importSkillFromSkillMd(
  rawMarkdown: string,
  options: SkillMdImportOptions = {},
): UserSkill | null {
  const parsed = parseSkillMdDocument(rawMarkdown, options)
  return parsed.ok ? parsed.skill : null
}
