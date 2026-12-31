// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * w4-exposure-helpers.ts — `w4-exposure-handlers.ts` 的参数校验、待检正文解析、
 * 产能驾驶舱数据采集与章号重构操作解析辅助（Issue #213 / Batch D1-D2）。
 *
 * 严格经 `@/lib/novel/<domain>` 领域 barrel 导入；零 silent catch；单函数 <= 120 行。
 */

import { getFileModifiedTime, listDirectory, readFile } from "@/commands/fs"
import { parseFrontmatter } from "@/lib/frontmatter"
import {
  extractChapterNumber,
  findChapterFileByNumber,
  getDraftGateStatus,
  listChapterDrafts,
  readChapterDraftById,
  readDraftChapterNumber,
  type ChapterRefactorOperation,
} from "@/lib/novel/chapter"
import { loadOutlineModel, type OutlineModel } from "@/lib/novel/director"
import {
  CANONICAL_TERM_CATEGORIES,
  type CanonicalTermCategory,
  type CanonicalTermEntry,
  type DraftArtifactEntry,
  type ProductionChapterRecord,
  type ProductionVolumeTarget,
} from "@/lib/novel/planning"
import type { EraPackId, ProofreadRuleCategory, SocialAddressRule } from "@/lib/novel/review"
import { normalizePath } from "@/lib/path-utils"
import { isFileNotFoundError, logger, toErrorMessage } from "@/lib/utils"
import type { FileNode } from "@/types/wiki"
import { selectChapter } from "./state-bridge-ops"
import {
  DRAFT_ID_PATTERN,
  MAX_MECHANICAL_GATE_TEXT_CHARS,
  type StateBridgeDeps,
} from "./state-bridge-types"
import { readOptionalIntParam, readOptionalNonEmptyTextParam } from "./workflow-draft-shared"

const CANONICAL_CATEGORY_SET: ReadonlySet<string> = new Set(CANONICAL_TERM_CATEGORIES)
export const ERA_PACK_IDS: readonly EraPackId[] = ["none", "gufeng", "xianxia", "minguo"]
const ERA_PACK_SET: ReadonlySet<string> = new Set(ERA_PACK_IDS)
export const PROOFREAD_CATEGORIES: readonly ProofreadRuleCategory[] = [
  "punctuation",
  "de_di_de",
  "repeated_char",
  "era_forbidden",
  "homophone_canon",
  "placeholder",
]
const PROOFREAD_CATEGORY_SET: ReadonlySet<string> = new Set(PROOFREAD_CATEGORIES)
const CHAPTER_ROOT_CANDIDATES = ["QM/chapters", "wiki/chapters", "chapters"] as const
const DRAFT_FILENAME_RE = /(?:^|[-_.])draft\.md$|\.tmp$/i

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function isCanonicalTermCategory(value: unknown): value is CanonicalTermCategory {
  return typeof value === "string" && CANONICAL_CATEGORY_SET.has(value)
}

export function isEraPackId(value: unknown): value is EraPackId {
  return typeof value === "string" && ERA_PACK_SET.has(value)
}

export function isProofreadRuleCategory(value: unknown): value is ProofreadRuleCategory {
  return typeof value === "string" && PROOFREAD_CATEGORY_SET.has(value)
}

export function isSocialAddressRuleLike(raw: unknown): raw is SocialAddressRule {
  return (
    isPlainObject(raw)
    && typeof raw.speaker === "string"
    && typeof raw.addressee === "string"
    && Array.isArray(raw.forbiddenTerms)
  )
}

export function readOptionalFiniteNumber(
  payload: Record<string, unknown>,
  field: string,
  min: number,
  max: number,
  toolName: string,
): number | undefined {
  const raw = payload[field]
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < min || raw > max) {
    throw new Error(`${toolName}: \`${field}\` 必须是 [${min}, ${max}] 区间内的有限数字`)
  }
  return raw
}

export function readOptionalStringArray(
  payload: Record<string, unknown>,
  field: string,
  toolName: string,
  maxItems = 500,
): string[] | undefined {
  const raw = payload[field]
  if (raw === undefined || raw === null) return undefined
  if (!Array.isArray(raw) || raw.length > maxItems) {
    throw new Error(`${toolName}: \`${field}\` 必须是长度 <= ${maxItems} 的字符串数组`)
  }
  const out: string[] = []
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i]
    if (typeof item !== "string" || !item.trim()) {
      throw new Error(`${toolName}: \`${field}[${i}]\` 必须是非空字符串`)
    }
    out.push(item.trim())
  }
  return out
}

export function readOptionalAliasMap(
  payload: Record<string, unknown>,
  field: string,
  toolName: string,
): Record<string, string[]> | undefined {
  const raw = payload[field]
  if (raw === undefined || raw === null) return undefined
  if (!isPlainObject(raw)) {
    throw new Error(`${toolName}: \`${field}\` 必须是对象映射（角色名 -> 别名数组）`)
  }
  const out: Record<string, string[]> = {}
  for (const [name, aliases] of Object.entries(raw)) {
    if (!name.trim() || !Array.isArray(aliases)) {
      throw new Error(`${toolName}: \`${field}.${name}\` 必须是字符串数组`)
    }
    const cleaned: string[] = []
    for (const alias of aliases) {
      if (typeof alias !== "string" || !alias.trim()) {
        throw new Error(`${toolName}: \`${field}.${name}\` 包含非法别名`)
      }
      cleaned.push(alias.trim())
    }
    out[name.trim()] = cleaned
  }
  return out
}

interface ResolvedGateTargetText {
  text: string
  source: "text" | "draft" | "chapter"
  chapterNumber?: number
  draftId?: string
}

function resolveDirectGateText(
  rawText: unknown,
  explicitChapter: number | undefined,
  toolName: string,
): ResolvedGateTargetText {
  if (typeof rawText !== "string" || !rawText.trim()) {
    throw new Error(`${toolName}: \`text\` 必须是非空字符串`)
  }
  if (rawText.length > MAX_MECHANICAL_GATE_TEXT_CHARS) {
    throw new Error(`${toolName}: \`text\` 超过 ${MAX_MECHANICAL_GATE_TEXT_CHARS} 字符上限`)
  }
  return {
    text: rawText,
    source: "text",
    ...(explicitChapter !== undefined ? { chapterNumber: explicitChapter } : {}),
  }
}

async function resolveDraftGateText(
  draftId: string,
  explicitChapter: number | undefined,
  root: string,
  toolName: string,
  deps?: Partial<StateBridgeDeps>,
): Promise<ResolvedGateTargetText> {
  if (!DRAFT_ID_PATTERN.test(draftId)) {
    throw new Error(`${toolName}: 非法 draftId：${draftId}`)
  }
  let draft = null
  if (deps?.readDraft) {
    draft = await deps.readDraft(root, draftId)
  } else if (deps?.listDrafts) {
    draft = (await deps.listDrafts(root)).find((d) => d.id === draftId) ?? null
  } else {
    draft = await readChapterDraftById(root, draftId)
  }
  if (!draft) {
    throw new Error(`DRAFT_NOT_FOUND: ${toolName} 找不到草稿 ${draftId}`)
  }
  const ch = explicitChapter ?? readDraftChapterNumber(draft.chapterName)
  return {
    text: draft.content,
    source: "draft",
    draftId,
    ...(ch !== undefined ? { chapterNumber: ch } : {}),
  }
}

async function resolveChapterGateText(
  explicitChapter: number,
  root: string,
  toolName: string,
  deps?: Partial<StateBridgeDeps>,
): Promise<ResolvedGateTargetText> {
  const readTextFn = deps?.readFileText ?? readFile
  if (deps?.listChapters) {
    const chapters = await deps.listChapters(root)
    if (chapters.length === 0) {
      throw new Error(`${toolName}: 项目下没有正式章节`)
    }
    const selected = selectChapter(chapters, String(explicitChapter))
    const text = await readTextFn(selected.path)
    return { text, source: "chapter", chapterNumber: selected.number ?? explicitChapter }
  }
  const chapterFile = await findChapterFileByNumber(root, explicitChapter)
  if (!chapterFile) {
    throw new Error(`CHAPTER_NOT_FOUND: ${toolName} 找不到第 ${explicitChapter} 章正文`)
  }
  const text = await readTextFn(chapterFile)
  return { text, source: "chapter", chapterNumber: explicitChapter }
}

export async function resolveGateTargetText(
  payload: Record<string, unknown>,
  root: string,
  toolName: string,
  deps?: Partial<StateBridgeDeps>,
): Promise<ResolvedGateTargetText> {
  const explicitChapter = readOptionalIntParam(payload, "chapterNumber", 1, 100_000, toolName)
  if (payload.text !== undefined && payload.text !== null) {
    return resolveDirectGateText(payload.text, explicitChapter, toolName)
  }

  const draftId = readOptionalNonEmptyTextParam(payload, "draftId", 128, true, toolName)
  if (draftId !== undefined) {
    return resolveDraftGateText(draftId, explicitChapter, root, toolName, deps)
  }

  if (explicitChapter !== undefined) {
    return resolveChapterGateText(explicitChapter, root, toolName, deps)
  }

  throw new Error(`${toolName}: 必须提供 \`text\`、\`draftId\` 或 \`chapterNumber\` 之一`)
}

export function parseIncomingCanonicalTerm(
  raw: unknown,
  index: number,
  toolName: string,
): CanonicalTermEntry {
  if (!isPlainObject(raw)) {
    throw new Error(`${toolName}: \`terms[${index}]\` 必须是对象`)
  }
  const canonical = readOptionalNonEmptyTextParam(raw, "canonical", 256, true, toolName)
  if (!canonical) {
    throw new Error(`${toolName}: \`terms[${index}].canonical\` 不能为空`)
  }
  const id = readOptionalNonEmptyTextParam(raw, "id", 128, true, toolName) ?? `term_${index + 1}`
  let category: CanonicalTermCategory = "proper_noun"
  if (raw.category !== undefined && raw.category !== null) {
    if (!isCanonicalTermCategory(raw.category)) {
      throw new Error(
        `${toolName}: \`terms[${index}].category\` 必须是 ${CANONICAL_TERM_CATEGORIES.join(" | ")}`,
      )
    }
    category = raw.category
  }
  const forbiddenVariants = readOptionalStringArray(raw, "forbiddenVariants", toolName, 200) ?? []
  const exemptContexts = readOptionalStringArray(raw, "exemptContexts", toolName, 100)
  const verbatimPhrase = readOptionalNonEmptyTextParam(raw, "verbatimPhrase", 500, false, toolName)
  const note = readOptionalNonEmptyTextParam(raw, "note", 500, false, toolName)
  return {
    id,
    category,
    canonical,
    forbiddenVariants: forbiddenVariants.filter((v) => v !== canonical),
    ...(verbatimPhrase !== undefined ? { verbatimPhrase } : {}),
    ...(exemptContexts !== undefined && exemptContexts.length > 0 ? { exemptContexts } : {}),
    ...(note !== undefined ? { note } : {}),
  }
}

function parseInsertRefactorOp(
  source: Record<string, unknown>,
  toolName: string,
): ChapterRefactorOperation {
  const atChapter = readOptionalIntParam(source, "atChapter", 1, 100_000, toolName)
  if (atChapter === undefined) {
    throw new Error(`${toolName}: insert 操作缺少正整数 \`atChapter\``)
  }
  const count = readOptionalIntParam(source, "count", 1, 500, toolName)
  return { kind: "insert", atChapter, ...(count !== undefined ? { count } : {}) }
}

function parseSplitRefactorOp(
  source: Record<string, unknown>,
  toolName: string,
): ChapterRefactorOperation {
  const targetChapter = readOptionalIntParam(source, "targetChapter", 1, 100_000, toolName)
  if (targetChapter === undefined) {
    throw new Error(`${toolName}: split 操作缺少正整数 \`targetChapter\``)
  }
  const parts = readOptionalIntParam(source, "parts", 2, 20, toolName)
  return { kind: "split", targetChapter, ...(parts !== undefined ? { parts } : {}) }
}

function parseMergeRefactorOp(
  source: Record<string, unknown>,
  toolName: string,
): ChapterRefactorOperation {
  const rawSources = source.sourceChapters
  if (!Array.isArray(rawSources) || rawSources.length < 2) {
    throw new Error(`${toolName}: merge 操作需要至少 2 个正整数的 \`sourceChapters\``)
  }
  const sourceChapters: number[] = []
  for (let i = 0; i < rawSources.length; i += 1) {
    const val = rawSources[i]
    if (typeof val !== "number" || !Number.isInteger(val) || val < 1 || val > 100_000) {
      throw new Error(`${toolName}: \`sourceChapters[${i}]\` 必须是正整数`)
    }
    sourceChapters.push(val)
  }
  const targetChapter = readOptionalIntParam(source, "targetChapter", 1, 100_000, toolName)
  return { kind: "merge", sourceChapters, ...(targetChapter !== undefined ? { targetChapter } : {}) }
}

function parseRenumberExplicitMapping(
  raw: unknown,
  toolName: string,
): Record<number, number> | undefined {
  if (raw === undefined || raw === null) return undefined
  if (!isPlainObject(raw)) {
    throw new Error(`${toolName}: \`explicitMapping\` 必须是章号映射对象`)
  }
  const explicitMapping: Record<number, number> = {}
  for (const [k, v] of Object.entries(raw)) {
    const from = Number.parseInt(k, 10)
    if (!Number.isInteger(from) || from < 1 || String(from) !== k.trim()) {
      throw new Error(`${toolName}: \`explicitMapping\` 键 "${k}" 必须是正整数`)
    }
    if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > 100_000) {
      throw new Error(`${toolName}: \`explicitMapping[${k}]\` 必须是正整数`)
    }
    explicitMapping[from] = v
  }
  return explicitMapping
}

function parseRenumberRefactorOp(
  source: Record<string, unknown>,
  toolName: string,
): ChapterRefactorOperation {
  const startChapter = readOptionalIntParam(source, "startChapter", 1, 100_000, toolName)
  const explicitMapping = parseRenumberExplicitMapping(source.explicitMapping, toolName)
  return {
    kind: "renumber",
    ...(startChapter !== undefined ? { startChapter } : {}),
    ...(explicitMapping !== undefined ? { explicitMapping } : {}),
  }
}

export function parseRefactorOperation(
  payload: Record<string, unknown>,
  toolName: string,
): ChapterRefactorOperation {
  const source = isPlainObject(payload.operation) ? payload.operation : payload
  const kind = source.kind
  if (kind === "insert") return parseInsertRefactorOp(source, toolName)
  if (kind === "split") return parseSplitRefactorOp(source, toolName)
  if (kind === "merge") return parseMergeRefactorOp(source, toolName)
  if (kind === "renumber") return parseRenumberRefactorOp(source, toolName)
  throw new Error(`${toolName}: \`operation.kind\` 必须是 insert | split | merge | renumber`)
}

function collectChapterMarkdownNodes(nodes: readonly FileNode[]): FileNode[] {
  const out: FileNode[] = []
  const stack: FileNode[] = [...nodes].reverse()
  while (stack.length > 0) {
    const node = stack.pop()!
    if (node.is_dir) {
      const children = node.children ?? []
      for (let i = children.length - 1; i >= 0; i -= 1) stack.push(children[i]!)
      continue
    }
    const lower = node.name.toLowerCase()
    if (!lower.endsWith(".md") || DRAFT_FILENAME_RE.test(lower)) continue
    out.push(node)
  }
  return out
}

function buildVolumeLookupFromOutline(
  model: OutlineModel | null,
  chapterTargetWords: number,
): { volumes: ProductionVolumeTarget[]; chapterToVolume: Map<number, number> } {
  const volumes: ProductionVolumeTarget[] = []
  const chapterToVolume = new Map<number, number>()
  if (!model) return { volumes, chapterToVolume }
  for (const vol of model.volumes) {
    const chNums = vol.chapters
      .map((c) => c.chapter)
      .filter((n) => Number.isInteger(n) && n > 0)
      .sort((a, b) => a - b)
    for (const n of chNums) chapterToVolume.set(n, vol.number)
    const plannedChapters = Math.max(1, chNums.length)
    volumes.push({
      volumeNumber: vol.number,
      title: vol.title || `第${vol.number}卷`,
      targetWords: plannedChapters * chapterTargetWords,
      plannedChapters,
      ...(chNums.length > 0 ? { startChapter: chNums[0], endChapter: chNums[chNums.length - 1] } : {}),
    })
  }
  return { volumes, chapterToVolume }
}

async function loadFormalChaptersForCockpit(
  root: string,
  chapterToVolume: ReadonlyMap<number, number>,
): Promise<Map<number, ProductionChapterRecord>> {
  const formalByNumber = new Map<number, ProductionChapterRecord>()
  for (const relDir of CHAPTER_ROOT_CANDIDATES) {
    let nodes: FileNode[]
    try {
      nodes = await listDirectory(`${root}/${relDir}`)
    } catch (err) {
      if (!isFileNotFoundError(err) && !/ENOENT|not found|no such file|os error 2/i.test(toErrorMessage(err))) {
        logger.warn("mcp:w4-exposure", "listDirectory failed in ops.production_cockpit", {
          dir: `${root}/${relDir}`,
          error: toErrorMessage(err),
        })
      }
      continue
    }
    for (const file of collectChapterMarkdownNodes(nodes)) {
      const normalizedFilePath = normalizePath(file.path)
      try {
        const [raw, mtimeMs] = await Promise.all([
          readFile(normalizedFilePath),
          getFileModifiedTime(normalizedFilePath).catch((err: unknown) => {
            logger.warn("mcp:w4-exposure", "getFileModifiedTime skipped", {
              path: normalizedFilePath,
              error: toErrorMessage(err),
            })
            return undefined
          }),
        ])
        const { frontmatter, body } = parseFrontmatter(raw.replace(/^\uFEFF/, ""))
        const fmCh =
          typeof frontmatter?.chapter_number === "string"
            ? Number.parseInt(frontmatter.chapter_number, 10)
            : Number.NaN
        const chapterNumber =
          (Number.isInteger(fmCh) && fmCh > 0 ? fmCh : null) ?? extractChapterNumber(file.name)
        if (!chapterNumber || formalByNumber.has(chapterNumber)) continue
        const title =
          typeof frontmatter?.title === "string" && frontmatter.title.trim()
            ? frontmatter.title.trim()
            : file.name.replace(/\.md$/i, "")
        formalByNumber.set(chapterNumber, {
          chapterNumber,
          title,
          volumeNumber: chapterToVolume.get(chapterNumber) ?? 1,
          words: body.replace(/\s+/g, "").length,
          ...(typeof mtimeMs === "number" && Number.isFinite(mtimeMs) && mtimeMs > 0 ? { mtimeMs } : {}),
          status: "published",
        })
      } catch (err) {
        logger.warn("mcp:w4-exposure", "Skip unreadable formal chapter in ops.production_cockpit", {
          path: normalizedFilePath,
          error: toErrorMessage(err),
        })
      }
    }
  }
  return formalByNumber
}

export async function loadCockpitProjectInputs(
  root: string,
  chapterTargetWords: number,
): Promise<{
  chapters: ProductionChapterRecord[]
  volumes: ProductionVolumeTarget[]
  drafts: DraftArtifactEntry[]
}> {
  const [outlineRes, rawDrafts] = await Promise.all([
    loadOutlineModel(root).catch((err: unknown) => {
      logger.warn("mcp:w4-exposure", "loadOutlineModel failed in ops.production_cockpit", {
        projectPath: root,
        error: toErrorMessage(err),
      })
      return { model: null, migratedFrom: null }
    }),
    listChapterDrafts(root).catch((err: unknown) => {
      logger.warn("mcp:w4-exposure", "listChapterDrafts failed in ops.production_cockpit", {
        projectPath: root,
        error: toErrorMessage(err),
      })
      return []
    }),
  ])
  const { volumes, chapterToVolume } = buildVolumeLookupFromOutline(
    outlineRes.model,
    chapterTargetWords,
  )
  const formalByNumber = await loadFormalChaptersForCockpit(root, chapterToVolume)

  const drafts: DraftArtifactEntry[] = []
  const unpromoted = new Map<number, { createdAt: number; record: ProductionChapterRecord }>()
  for (const draft of rawDrafts) {
    const words = draft.content.replace(/\s+/g, "").length
    const chapterNumber = readDraftChapterNumber(draft.chapterName)
    drafts.push({
      id: draft.id,
      filePath: `.qm-drafts/${draft.id}.md`,
      fileName: `${draft.id}.md`,
      ...(chapterNumber !== undefined ? { chapterNumber } : {}),
      chapterName: draft.chapterName,
      words,
      mtimeMs: draft.createdAt,
      status: draft.status,
    })
    if (
      chapterNumber === undefined
      || formalByNumber.has(chapterNumber)
      || (draft.status !== "draft" && draft.status !== "confirming" && draft.status !== "saving")
    ) {
      continue
    }
    const gateStatus = getDraftGateStatus(draft)
    const existing = unpromoted.get(chapterNumber)
    if (!existing || draft.createdAt >= existing.createdAt) {
      unpromoted.set(chapterNumber, {
        createdAt: draft.createdAt,
        record: {
          chapterNumber,
          title: draft.chapterName,
          volumeNumber: chapterToVolume.get(chapterNumber) ?? 1,
          words,
          mtimeMs: draft.createdAt,
          status: gateStatus === "passed" ? "buffered" : "draft",
        },
      })
    }
  }

  const chapters = [
    ...formalByNumber.values(),
    ...[...unpromoted.values()].map((item) => item.record),
  ].sort((a, b) => a.chapterNumber - b.chapterNumber)

  return { chapters, volumes, drafts }
}
