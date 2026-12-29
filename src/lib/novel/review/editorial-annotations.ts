// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * 人类主编沉浸式终审批注存储、draft.patch 确定性施工单编译与零 LLM TTS 声学预检（Issue #119）。
 *
 * 纪律：
 * - 单写者原子存储：`.novel/editorial-annotations.json`，走 `withProjectLock` + `writeFileAtomic`；
 * - Fail-closed：非 ENOENT 读取失败或损坏 JSON 显式抛错，绝不静默清空既有批注；
 * - 严格唯一锚点：`compileEditorialPatchPlan` 仅当 `quote` 在 `draftContent` 中精确出现 1 次且不重叠时生成
 *   与 `draft.patch` 严格协议对齐的 `{ find, replace }` 编辑项（并附带 `editOrigins` 追踪来源批注）。
 */

import { createDirectory, readFile, writeFileAtomic } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import { withProjectLock } from "../novel-locks"
import { isDefaultMissingFileError } from "../projection-store"

export const EDITORIAL_ANNOTATIONS_SCHEMA_VERSION = 1 as const
export const EDITORIAL_ANNOTATIONS_FILE = ".novel/editorial-annotations.json"
/** 与 `draft.patch` 的 `MAX_DRAFT_PATCH_EDITS`（25）保持严格对齐。 */
export const MAX_EDITORIAL_PATCH_EDITS = 25

export const EDITORIAL_ANNOTATION_CATEGORIES = [
  "logic",
  "wording",
  "pacing",
  "tone",
  "continuity",
] as const
export type EditorialAnnotationCategory = (typeof EDITORIAL_ANNOTATION_CATEGORIES)[number]

export const EDITORIAL_ANNOTATION_SEVERITIES = ["p0", "p1", "p2"] as const
export type EditorialAnnotationSeverity = (typeof EDITORIAL_ANNOTATION_SEVERITIES)[number]

export const EDITORIAL_ANNOTATION_STATUSES = ["open", "compiled", "resolved"] as const
export type EditorialAnnotationStatus = (typeof EDITORIAL_ANNOTATION_STATUSES)[number]

export interface EditorialAnnotation {
  id: string
  chapterNumber: number
  targetFile?: string
  lineStart: number
  lineEnd: number
  quote: string
  category: EditorialAnnotationCategory
  severity: EditorialAnnotationSeverity
  comment: string
  suggestedReplacement?: string
  status: EditorialAnnotationStatus
  createdAt: string
  updatedAt: string
}

export interface EditorialAnnotationsStore {
  schemaVersion: 1
  annotations: EditorialAnnotation[]
  updatedAt: string
}

export interface EditorialAnnotationFilter {
  chapterNumber?: number
  status?: string
  severity?: string
}

export interface UpsertEditorialAnnotationInput {
  id?: string
  chapterNumber: number
  targetFile?: string
  lineStart: number
  lineEnd: number
  quote: string
  category: EditorialAnnotationCategory
  severity: EditorialAnnotationSeverity
  comment: string
  suggestedReplacement?: string
  status?: EditorialAnnotationStatus
}

export interface CompileEditorialPatchPlanOptions {
  chapterNumber: number
  draftContent: string
  draftSha256: string
  annotationIds?: string[]
  includeUnreplacedAsGuidance?: boolean
}

export interface CompiledEditorialPatchEdit {
  find: string
  replace: string
}

export interface CompiledEditorialPatchOrigin {
  annotationId: string
  lineStart: number
  lineEnd: number
  severity: EditorialAnnotationSeverity
}

export interface EditorialManualGuidanceItem {
  annotationId: string
  lineStart: number
  lineEnd: number
  quote: string
  comment: string
  severity: EditorialAnnotationSeverity
}

export interface CompiledEditorialPatchPlan {
  chapterNumber: number
  expectedSha256: string
  edits: CompiledEditorialPatchEdit[]
  editOrigins: CompiledEditorialPatchOrigin[]
  manualGuidance: EditorialManualGuidanceItem[]
  unmatchedAnnotations: string[]
  readyForDraftPatch: boolean
}

export type TtsReadabilityIssueKind =
  | "tongue_twister"
  | "stutter_repeat"
  | "long_breath_clause"
  | "homophone_confusion"

export interface TtsReadabilityIssue {
  kind: TtsReadabilityIssueKind
  severity: "p1" | "p2"
  lineNumber: number
  excerpt: string
  detail: string
  suggestion: string
}

export interface TtsReadabilityReport {
  score: number
  passed: boolean
  totalChars: number
  estimatedReadSeconds: number
  issueCounts: Record<TtsReadabilityIssueKind, number>
  issues: TtsReadabilityIssue[]
}

const CATEGORY_SET = new Set<string>(EDITORIAL_ANNOTATION_CATEGORIES)
const SEVERITY_SET = new Set<string>(EDITORIAL_ANNOTATION_SEVERITIES)
const STATUS_SET = new Set<string>(EDITORIAL_ANNOTATION_STATUSES)
const SEVERITY_ORDER: Record<EditorialAnnotationSeverity, number> = { p0: 0, p1: 1, p2: 2 }
const NON_MISSING_IO_RE = /\b(EACCES|EPERM|EBUSY|EMFILE|ENFILE|EIO|EISDIR|ENOSPC|EROFS|INVALID_UTF8)\b/i

let idSequence = 0

function normalizeRoot(projectPath: string): string {
  const trimmed = projectPath.trim()
  if (!trimmed) {
    throw new Error("editorial-annotations: projectPath 不能为空")
  }
  return normalizePath(trimmed).replace(/\/+$/, "")
}

function storeFilePath(projectPath: string): string {
  return `${normalizeRoot(projectPath)}/${EDITORIAL_ANNOTATIONS_FILE}`
}

function storeLockKey(projectPath: string): string {
  return `editorial-annotations:${normalizeRoot(projectPath)}`
}

function createEmptyStore(now?: string): EditorialAnnotationsStore {
  return {
    schemaVersion: EDITORIAL_ANNOTATIONS_SCHEMA_VERSION,
    annotations: [],
    updatedAt: now ?? new Date().toISOString(),
  }
}

function isMissingStoreFileError(err: unknown): boolean {
  if (isDefaultMissingFileError(err)) return true
  if (err instanceof SyntaxError) return false
  const msg = toErrorMessage(err)
  return /\bNotFound\b/.test(msg) && !NON_MISSING_IO_RE.test(msg)
}

function isValidCategory(value: unknown): value is EditorialAnnotationCategory {
  return typeof value === "string" && CATEGORY_SET.has(value)
}

function isValidSeverity(value: unknown): value is EditorialAnnotationSeverity {
  return typeof value === "string" && SEVERITY_SET.has(value)
}

function isValidStatus(value: unknown): value is EditorialAnnotationStatus {
  return typeof value === "string" && STATUS_SET.has(value)
}

function assertPositiveIntField(value: unknown, index: number, field: string, min = 1): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min) {
    const bound = min === 1 ? ">= 1" : `>= ${min}`
    throw new Error(`Corrupt ${EDITORIAL_ANNOTATIONS_FILE}: annotations[${index}].${field} must be ${bound}`)
  }
  return value
}

function parseAnnotationCoreFields(rec: Record<string, unknown>, index: number) {
  const id = typeof rec.id === "string" ? rec.id.trim() : ""
  const quote = typeof rec.quote === "string" ? rec.quote : ""
  const comment = typeof rec.comment === "string" ? rec.comment.trim() : ""
  if (!id) throw new Error(`Corrupt ${EDITORIAL_ANNOTATIONS_FILE}: annotations[${index}].id is required`)
  const chapterNumber = assertPositiveIntField(rec.chapterNumber, index, "chapterNumber")
  const lineStart = assertPositiveIntField(rec.lineStart, index, "lineStart")
  if (typeof rec.lineEnd !== "number" || !Number.isInteger(rec.lineEnd) || rec.lineEnd < lineStart) {
    throw new Error(`Corrupt ${EDITORIAL_ANNOTATIONS_FILE}: annotations[${index}].lineEnd must be >= lineStart`)
  }
  if (!quote) throw new Error(`Corrupt ${EDITORIAL_ANNOTATIONS_FILE}: annotations[${index}].quote is required`)
  if (!comment) throw new Error(`Corrupt ${EDITORIAL_ANNOTATIONS_FILE}: annotations[${index}].comment is required`)
  return { id, chapterNumber, lineStart, lineEnd: rec.lineEnd, quote, comment }
}

function parseAnnotationMetaFields(rec: Record<string, unknown>, index: number) {
  if (!isValidCategory(rec.category)) {
    throw new Error(`Corrupt ${EDITORIAL_ANNOTATIONS_FILE}: annotations[${index}].category is invalid`)
  }
  if (!isValidSeverity(rec.severity)) {
    throw new Error(`Corrupt ${EDITORIAL_ANNOTATIONS_FILE}: annotations[${index}].severity is invalid`)
  }
  if (!isValidStatus(rec.status)) {
    throw new Error(`Corrupt ${EDITORIAL_ANNOTATIONS_FILE}: annotations[${index}].status is invalid`)
  }
  const now = new Date().toISOString()
  const createdAt = typeof rec.createdAt === "string" && rec.createdAt.trim() ? rec.createdAt.trim() : now
  const updatedAt = typeof rec.updatedAt === "string" && rec.updatedAt.trim() ? rec.updatedAt.trim() : createdAt
  const targetFile = typeof rec.targetFile === "string" && rec.targetFile.trim() ? rec.targetFile.trim() : undefined
  const suggestedReplacement = typeof rec.suggestedReplacement === "string" ? rec.suggestedReplacement : undefined
  return {
    category: rec.category,
    severity: rec.severity,
    status: rec.status,
    createdAt,
    updatedAt,
    targetFile,
    suggestedReplacement,
  }
}

function normalizeAnnotationRecord(raw: unknown, index: number): EditorialAnnotation {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`Corrupt ${EDITORIAL_ANNOTATIONS_FILE}: annotations[${index}] must be an object`)
  }
  const rec = raw as Record<string, unknown>
  const core = parseAnnotationCoreFields(rec, index)
  const meta = parseAnnotationMetaFields(rec, index)
  return {
    id: core.id,
    chapterNumber: core.chapterNumber,
    ...(meta.targetFile !== undefined ? { targetFile: meta.targetFile } : {}),
    lineStart: core.lineStart,
    lineEnd: core.lineEnd,
    quote: core.quote,
    category: meta.category,
    severity: meta.severity,
    comment: core.comment,
    ...(meta.suggestedReplacement !== undefined ? { suggestedReplacement: meta.suggestedReplacement } : {}),
    status: meta.status,
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
  }
}

function normalizeStore(raw: unknown): EditorialAnnotationsStore {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`Corrupt ${EDITORIAL_ANNOTATIONS_FILE}: root must be a JSON object`)
  }
  const obj = raw as Record<string, unknown>
  if (!Array.isArray(obj.annotations)) {
    throw new Error(`Corrupt ${EDITORIAL_ANNOTATIONS_FILE}: annotations must be an array`)
  }
  const annotations = obj.annotations.map((item, idx) => normalizeAnnotationRecord(item, idx))
  const updatedAt = typeof obj.updatedAt === "string" && obj.updatedAt.trim()
    ? obj.updatedAt.trim()
    : new Date().toISOString()
  return {
    schemaVersion: EDITORIAL_ANNOTATIONS_SCHEMA_VERSION,
    annotations,
    updatedAt,
  }
}

async function readStoreUnlocked(projectPath: string): Promise<EditorialAnnotationsStore> {
  let raw: string
  try {
    raw = await readFile(storeFilePath(projectPath))
  } catch (err) {
    if (isMissingStoreFileError(err)) {
      logger.info("editorial-annotations", "editorial-annotations.json missing, returning empty store", { projectPath })
      return createEmptyStore()
    }
    const detail = toErrorMessage(err)
    logger.warn("editorial-annotations", "Failed to read editorial-annotations.json (fail-closed)", {
      projectPath,
      error: detail,
    })
    throw new Error(`Failed to read ${EDITORIAL_ANNOTATIONS_FILE}: ${detail}`)
  }
  if (!raw || !raw.trim()) {
    throw new Error(`Corrupt ${EDITORIAL_ANNOTATIONS_FILE}: file is empty`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, "")) as unknown
  } catch (err) {
    const detail = toErrorMessage(err)
    logger.warn("editorial-annotations", "Corrupt editorial-annotations.json (fail-closed)", {
      projectPath,
      error: detail,
    })
    throw new Error(`Corrupt ${EDITORIAL_ANNOTATIONS_FILE}: ${detail}`)
  }
  return normalizeStore(parsed)
}

async function writeStoreUnlocked(projectPath: string, store: EditorialAnnotationsStore): Promise<void> {
  const root = normalizeRoot(projectPath)
  await createDirectory(`${root}/.novel`)
  const normalized = normalizeStore(store)
  const payload: EditorialAnnotationsStore = {
    schemaVersion: EDITORIAL_ANNOTATIONS_SCHEMA_VERSION,
    annotations: normalized.annotations,
    updatedAt: normalized.updatedAt || new Date().toISOString(),
  }
  await writeFileAtomic(storeFilePath(projectPath), `${JSON.stringify(payload, null, 2)}\n`)
}

export async function loadEditorialAnnotations(projectPath: string): Promise<EditorialAnnotationsStore> {
  return readStoreUnlocked(projectPath)
}

export async function saveEditorialAnnotations(
  projectPath: string,
  store: EditorialAnnotationsStore,
): Promise<void> {
  await withProjectLock(storeLockKey(projectPath), async () => {
    await writeStoreUnlocked(projectPath, store)
  })
}

function compareAnnotations(a: EditorialAnnotation, b: EditorialAnnotation): number {
  return (
    a.chapterNumber - b.chapterNumber
    || a.lineStart - b.lineStart
    || SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]
    || a.id.localeCompare(b.id)
  )
}

export async function listEditorialAnnotations(
  projectPath: string,
  filter?: EditorialAnnotationFilter,
): Promise<EditorialAnnotation[]> {
  const store = await readStoreUnlocked(projectPath)
  const filtered = store.annotations.filter((ann) => {
    if (filter?.chapterNumber !== undefined && ann.chapterNumber !== filter.chapterNumber) return false
    if (filter?.status !== undefined && ann.status !== filter.status) return false
    if (filter?.severity !== undefined && ann.severity !== filter.severity) return false
    return true
  })
  return filtered.sort(compareAnnotations)
}

function generateAnnotationId(chapterNumber: number): string {
  idSequence += 1
  return `ann-ch${chapterNumber}-${Date.now().toString(36)}-${idSequence.toString(36)}`
}

function validateUpsertInput(input: UpsertEditorialAnnotationInput): void {
  if (!Number.isInteger(input.chapterNumber) || input.chapterNumber < 1) {
    throw new Error("editorial-annotations: chapterNumber 必须是 >= 1 的整数")
  }
  if (!Number.isInteger(input.lineStart) || input.lineStart < 1) {
    throw new Error("editorial-annotations: lineStart 必须是 >= 1 的整数")
  }
  if (!Number.isInteger(input.lineEnd) || input.lineEnd < input.lineStart) {
    throw new Error("editorial-annotations: lineEnd 必须是 >= lineStart 的整数")
  }
  if (typeof input.quote !== "string" || input.quote.length === 0) {
    throw new Error("editorial-annotations: quote 不能为空")
  }
  if (typeof input.comment !== "string" || input.comment.trim().length === 0) {
    throw new Error("editorial-annotations: comment 不能为空")
  }
  if (!isValidCategory(input.category)) {
    throw new Error(`editorial-annotations: 无效 category：${String(input.category)}`)
  }
  if (!isValidSeverity(input.severity)) {
    throw new Error(`editorial-annotations: 无效 severity：${String(input.severity)}`)
  }
  if (input.status !== undefined && !isValidStatus(input.status)) {
    throw new Error(`editorial-annotations: 无效 status：${String(input.status)}`)
  }
}

export async function upsertEditorialAnnotation(
  projectPath: string,
  input: UpsertEditorialAnnotationInput,
): Promise<EditorialAnnotation> {
  validateUpsertInput(input)
  return withProjectLock(storeLockKey(projectPath), async () => {
    const store = await readStoreUnlocked(projectPath)
    const now = new Date().toISOString()
    const id = input.id?.trim() ? input.id.trim() : generateAnnotationId(input.chapterNumber)
    const existingIndex = store.annotations.findIndex((item) => item.id === id)
    const existing = existingIndex >= 0 ? store.annotations[existingIndex] : undefined

    const record: EditorialAnnotation = {
      id,
      chapterNumber: input.chapterNumber,
      ...(input.targetFile?.trim() ? { targetFile: input.targetFile.trim() } : {}),
      lineStart: input.lineStart,
      lineEnd: input.lineEnd,
      quote: input.quote,
      category: input.category,
      severity: input.severity,
      comment: input.comment.trim(),
      ...(input.suggestedReplacement !== undefined ? { suggestedReplacement: input.suggestedReplacement } : {}),
      status: input.status ?? existing?.status ?? "open",
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    }

    const nextAnnotations = [...store.annotations]
    if (existingIndex >= 0) {
      nextAnnotations[existingIndex] = record
    } else {
      nextAnnotations.push(record)
    }

    await writeStoreUnlocked(projectPath, {
      schemaVersion: EDITORIAL_ANNOTATIONS_SCHEMA_VERSION,
      annotations: nextAnnotations,
      updatedAt: now,
    })
    return record
  })
}

export async function resolveEditorialAnnotation(
  projectPath: string,
  id: string,
  status: EditorialAnnotationStatus,
): Promise<EditorialAnnotation> {
  const trimmedId = id.trim()
  if (!trimmedId) {
    throw new Error("editorial-annotations: id 不能为空")
  }
  if (!isValidStatus(status)) {
    throw new Error(`editorial-annotations: 无效状态 ${String(status)}`)
  }
  return withProjectLock(storeLockKey(projectPath), async () => {
    const store = await readStoreUnlocked(projectPath)
    const idx = store.annotations.findIndex((item) => item.id === trimmedId)
    if (idx < 0) {
      throw new Error(`editorial-annotations: 找不到批注 ${trimmedId}`)
    }
    const now = new Date().toISOString()
    const updated: EditorialAnnotation = {
      ...store.annotations[idx]!,
      status,
      updatedAt: now,
    }
    const nextAnnotations = [...store.annotations]
    nextAnnotations[idx] = updated
    await writeStoreUnlocked(projectPath, {
      schemaVersion: EDITORIAL_ANNOTATIONS_SCHEMA_VERSION,
      annotations: nextAnnotations,
      updatedAt: now,
    })
    return updated
  })
}

interface NormalizedCrlfText {
  raw: string
  normalized: string
  indexMap: number[] | null
}

function prepareCrlfNormalizedText(text: string): NormalizedCrlfText {
  if (!text.includes("\r")) {
    return { raw: text, normalized: text, indexMap: null }
  }
  let normalized = ""
  const indexMap: number[] = []
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === "\r" && text[i + 1] === "\n") {
      indexMap.push(i)
      normalized += "\n"
      i += 1
      continue
    }
    indexMap.push(i)
    normalized += text[i]
  }
  indexMap.push(text.length)
  return { raw: text, normalized, indexMap }
}

function findQuoteOccurrences(
  haystack: NormalizedCrlfText,
  needle: string,
): { count: number; firstIndex: number; endIndex: number; matchedRaw: string } {
  const normalizedNeedle = needle.replace(/\r\n/g, "\n")
  if (!normalizedNeedle) return { count: 0, firstIndex: -1, endIndex: -1, matchedRaw: "" }
  const firstIndex = haystack.normalized.indexOf(normalizedNeedle)
  if (firstIndex < 0) return { count: 0, firstIndex: -1, endIndex: -1, matchedRaw: "" }
  const secondIndex = haystack.normalized.indexOf(normalizedNeedle, firstIndex + 1)
  const endIndex = firstIndex + normalizedNeedle.length
  const matchedRaw = haystack.indexMap
    ? haystack.raw.slice(haystack.indexMap[firstIndex]!, haystack.indexMap[endIndex]!)
    : normalizedNeedle
  return { count: secondIndex < 0 ? 1 : 2, firstIndex, endIndex, matchedRaw }
}

function alignReplacementLineEndings(replacement: string, matchedRaw: string): string {
  if (!matchedRaw.includes("\r\n")) return replacement
  return replacement.replace(/\r\n/g, "\n").replace(/\n/g, "\r\n")
}

function hasSpanOverlap(
  occupied: ReadonlyArray<{ start: number; end: number }>,
  start: number,
  end: number,
): boolean {
  return occupied.some((span) => start < span.end && end > span.start)
}

export async function compileEditorialPatchPlan(
  projectPath: string,
  options: CompileEditorialPatchPlanOptions,
): Promise<CompiledEditorialPatchPlan> {
  if (!Number.isInteger(options.chapterNumber) || options.chapterNumber < 1) {
    throw new Error("compileEditorialPatchPlan: chapterNumber 必须是 >= 1 的整数")
  }
  if (typeof options.draftContent !== "string") {
    throw new Error("compileEditorialPatchPlan: draftContent 必须是字符串")
  }
  const expectedSha256 = options.draftSha256.trim().toLowerCase()
  if (!expectedSha256) {
    throw new Error("compileEditorialPatchPlan: draftSha256 不能为空")
  }

  const store = await readStoreUnlocked(projectPath)
  const includeGuidance = options.includeUnreplacedAsGuidance !== false
  const unmatchedAnnotations: string[] = []
  let candidates: EditorialAnnotation[]

  if (options.annotationIds && options.annotationIds.length > 0) {
    const byId = new Map(store.annotations.map((ann) => [ann.id, ann]))
    candidates = []
    for (const reqId of options.annotationIds) {
      const found = byId.get(reqId)
      if (!found || found.chapterNumber !== options.chapterNumber) {
        unmatchedAnnotations.push(reqId)
        continue
      }
      candidates.push(found)
    }
  } else {
    candidates = store.annotations.filter(
      (ann) => ann.chapterNumber === options.chapterNumber && ann.status === "open",
    )
  }

  candidates.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || a.lineStart - b.lineStart || a.id.localeCompare(b.id))

  const edits: CompiledEditorialPatchEdit[] = []
  const editOrigins: CompiledEditorialPatchOrigin[] = []
  const manualGuidance: EditorialManualGuidanceItem[] = []
  const occupiedSpans: Array<{ start: number; end: number }> = []
  const normalizedDraft = prepareCrlfNormalizedText(options.draftContent)

  for (const ann of candidates) {
    const match = findQuoteOccurrences(normalizedDraft, ann.quote)
    if (ann.suggestedReplacement !== undefined) {
      if (match.count !== 1 || hasSpanOverlap(occupiedSpans, match.firstIndex, match.endIndex)) {
        unmatchedAnnotations.push(ann.id)
        continue
      }
      occupiedSpans.push({ start: match.firstIndex, end: match.endIndex })
      edits.push({
        find: match.matchedRaw,
        replace: alignReplacementLineEndings(ann.suggestedReplacement, match.matchedRaw),
      })
      editOrigins.push({
        annotationId: ann.id,
        lineStart: ann.lineStart,
        lineEnd: ann.lineEnd,
        severity: ann.severity,
      })
      continue
    }

    if (match.count === 0) {
      unmatchedAnnotations.push(ann.id)
      continue
    }
    if (includeGuidance) {
      manualGuidance.push({
        annotationId: ann.id,
        lineStart: ann.lineStart,
        lineEnd: ann.lineEnd,
        quote: ann.quote,
        comment: ann.comment,
        severity: ann.severity,
      })
    }
  }

  return {
    chapterNumber: options.chapterNumber,
    expectedSha256,
    edits,
    editOrigins,
    manualGuidance,
    unmatchedAnnotations,
    readyForDraftPatch:
      edits.length > 0
      && edits.length <= MAX_EDITORIAL_PATCH_EDITS
      && unmatchedAnnotations.length === 0,
  }
}

// ── 零 LLM TTS 声学预检（拗口群 / 结巴叠词 / 断气长句 / 同音易混字） ──────────────

const LONG_BREATH_CLAUSE_LIMIT = 45
const CLAUSE_SPLIT_RE = /[，。！？；：、…—\n,.;:!?()（）「」『』“”"']/
const STUTTER_PHRASE_RE = /([\u4e00-\u9fa5]{2,4})\1/g
const FUNCTION_STUTTER_RE = /(的的|了了|着着|过过|吗吗|呢呢|吧吧|在在|是是|不不不)/g
const TONGUE_TWISTER_LITERAL_RE = /(四是四|十是十|十四是十四|四十是四十|黑化肥|化肥会挥发|灰化肥|吃葡萄不吐葡萄皮|八百标兵奔北坡)/g
const SIBILANT_GROUPS: ReadonlyArray<{ label: string; chars: string }> = [
  { label: "shi-cluster", chars: "是十事师势实识市石时世试室释施失湿狮" },
  { label: "si-cluster", chars: "四思司斯死私丝寺似肆祀" },
  { label: "zhi-cluster", chars: "之知直执值职旨止志制治质智滞" },
]

interface HomophoneRule {
  wrong: string
  right: string
  hint: string
}

const HOMOPHONE_CONFUSION_RULES: ReadonlyArray<HomophoneRule> = [
  { wrong: "以经", right: "已经", hint: "同音错字：『以经』应作『已经』" },
  { wrong: "因该", right: "应该", hint: "同音错字：『因该』应作『应该』" },
  { wrong: "毕竞", right: "毕竟", hint: "同音错字：『毕竞』应作『毕竟』" },
  { wrong: "究竞", right: "究竟", hint: "同音错字：『究竞』应作『究竟』" },
  { wrong: "即然", right: "既然", hint: "同音错字：『即然』应作『既然』" },
  { wrong: "既使", right: "即使", hint: "同音错字：『既使』应作『即使』" },
  { wrong: "决对", right: "绝对", hint: "同音错字：『决对』应作『绝对』" },
  { wrong: "绝定", right: "决定", hint: "同音错字：『绝定』应作『决定』" },
  { wrong: "再接再励", right: "再接再厉", hint: "同音成语误用：应作『再接再厉』" },
  { wrong: "急燥", right: "急躁", hint: "同音错字：『急燥』应作『急躁』" },
  { wrong: "松驰", right: "松弛", hint: "同音错字：『松驰』应作『松弛』" },
  { wrong: "坐位", right: "座位", hint: "同音错字：『坐位』应作『座位』" },
  { wrong: "好象", right: "好像", hint: "同音错字：『好象』应作『好像』" },
  { wrong: "不在犹豫", right: "不再犹豫", hint: "同音虚词误用：『不在犹豫』应作『不再犹豫』" },
  { wrong: "不在理会", right: "不再理会", hint: "同音虚词误用：『不在理会』应作『不再理会』" },
  { wrong: "做为", right: "作为", hint: "同音错字：『做为』应作『作为』" },
]

function stripFrontmatterKeepingLineCount(text: string): { lines: string[]; startLineOffset: number } {
  const normalized = text.replace(/\r\n/g, "\n")
  const allLines = normalized.split("\n")
  if (allLines[0]?.trim() !== "---") {
    return { lines: allLines, startLineOffset: 0 }
  }
  for (let i = 1; i < allLines.length; i += 1) {
    if (allLines[i]?.trim() === "---") {
      return { lines: allLines.slice(i + 1), startLineOffset: i + 1 }
    }
  }
  return { lines: allLines, startLineOffset: 0 }
}

function scanLineTongueTwisters(line: string, lineNumber: number, issues: TtsReadabilityIssue[]): void {
  for (const match of line.matchAll(TONGUE_TWISTER_LITERAL_RE)) {
    issues.push({
      kind: "tongue_twister",
      severity: "p1",
      lineNumber,
      excerpt: match[0],
      detail: `检测到高频绕口令式拗口组合『${match[0]}』`,
      suggestion: "拆换同义词或错开相邻平翘舌音节，改善朗读顺滑度",
    })
  }
  for (const group of SIBILANT_GROUPS) {
    let runStart = -1
    let runLen = 0
    for (let i = 0; i <= line.length; i += 1) {
      const ch = line[i]
      if (ch && group.chars.includes(ch)) {
        if (runStart < 0) runStart = i
        runLen += 1
        continue
      }
      if (runLen >= 4 && runStart >= 0) {
        const excerpt = line.slice(runStart, runStart + runLen)
        issues.push({
          kind: "tongue_twister",
          severity: "p2",
          lineNumber,
          excerpt,
          detail: `连续 ${runLen} 字同音组（${group.label}）密集堆叠，听书易糊音`,
          suggestion: "替换其中 1–2 字为不同声母韵母的同义表达",
        })
      }
      runStart = -1
      runLen = 0
    }
  }
}

function scanLineStuttersAndBreath(line: string, lineNumber: number, issues: TtsReadabilityIssue[]): void {
  for (const match of line.matchAll(STUTTER_PHRASE_RE)) {
    issues.push({
      kind: "stutter_repeat",
      severity: "p1",
      lineNumber,
      excerpt: match[0],
      detail: `疑似连续重复短语『${match[0]}』，朗读会出现结巴感`,
      suggestion: "删去重复片段或改用递进表达",
    })
  }
  for (const match of line.matchAll(FUNCTION_STUTTER_RE)) {
    issues.push({
      kind: "stutter_repeat",
      severity: "p1",
      lineNumber,
      excerpt: match[0],
      detail: `疑似虚词重字『${match[0]}』`,
      suggestion: "删除多余虚词",
    })
  }
  const clauses = line.split(CLAUSE_SPLIT_RE)
  for (const rawClause of clauses) {
    const clause = rawClause.trim()
    const effectiveLen = clause.replace(/\s+/g, "").length
    if (effectiveLen > LONG_BREATH_CLAUSE_LIMIT) {
      issues.push({
        kind: "long_breath_clause",
        severity: "p2",
        lineNumber,
        excerpt: `${clause.slice(0, 28)}…（共 ${effectiveLen} 字）`,
        detail: `无停顿长分句达 ${effectiveLen} 字（超过 ${LONG_BREATH_CLAUSE_LIMIT} 字换气阈值）`,
        suggestion: "在主谓或状语处补加逗号/句号，给朗读留出呼吸气口",
      })
    }
  }
}

function scanLineHomophones(line: string, lineNumber: number, issues: TtsReadabilityIssue[]): void {
  for (const rule of HOMOPHONE_CONFUSION_RULES) {
    if (!line.includes(rule.wrong)) continue
    issues.push({
      kind: "homophone_confusion",
      severity: "p1",
      lineNumber,
      excerpt: rule.wrong,
      detail: rule.hint,
      suggestion: `建议将『${rule.wrong}』修订为『${rule.right}』`,
    })
  }
}

export function analyzeTtsReadability(text: string): TtsReadabilityReport {
  const { lines, startLineOffset } = stripFrontmatterKeepingLineCount(text)
  const issues: TtsReadabilityIssue[] = []
  let totalChars = 0

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? ""
    const trimmed = line.trim()
    if (!trimmed) continue
    totalChars += trimmed.replace(/\s+/g, "").length
    const lineNumber = startLineOffset + i + 1
    scanLineTongueTwisters(trimmed, lineNumber, issues)
    scanLineStuttersAndBreath(trimmed, lineNumber, issues)
    scanLineHomophones(trimmed, lineNumber, issues)
  }

  const issueCounts: Record<TtsReadabilityIssueKind, number> = {
    tongue_twister: 0,
    stutter_repeat: 0,
    long_breath_clause: 0,
    homophone_confusion: 0,
  }
  let p1Count = 0
  let penalty = 0
  for (const item of issues) {
    issueCounts[item.kind] += 1
    if (item.severity === "p1") {
      p1Count += 1
      penalty += 12
    } else {
      penalty += 5
    }
  }

  const score = Math.max(0, Math.min(100, 100 - penalty))
  const estimatedReadSeconds = totalChars === 0 ? 0 : Math.max(1, Math.round(totalChars / 4.5))
  return {
    score,
    passed: score >= 75 && p1Count === 0,
    totalChars,
    estimatedReadSeconds,
    issueCounts,
    issues,
  }
}
