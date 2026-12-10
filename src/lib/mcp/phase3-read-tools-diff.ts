// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * phase3-read-tools-diff.ts — `draft.diff`（零 LLM / 零写盘行级差异比对）实现。
 */

import { readFile } from "@/commands/fs"
import { parseFrontmatter } from "@/lib/frontmatter"
import {
  formalChapterPathForDraft,
  isDraftChapterFile,
  listChapterDrafts,
  readChapterDraftById,
  readDraftChapterNumber,
} from "@/lib/novel/chapter"
import { DRAFTS_DIR, type ChapterDraft } from "@/lib/novel/control-plane"
import { computeCheckpointDigest } from "@/lib/novel/pipeline"
import { diffLines } from "@/lib/novel/review"
import { computeMyersDiff, listScopeFiles, type DiffChange } from "@/lib/novel/tools"
import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import {
  assertObjectParams,
  assertProjectPath,
  MAX_CHAPTER_NUMBER,
  READ_ONLY_META,
  readOptionalBoolean,
  readOptionalDraftId,
  readOptionalIntInRange,
  resolveChapterFileNumber,
} from "./phase3-read-tools-shared"

const DRAFT_DIFF_DEFAULT_CONTEXT_LINES = 2
const DRAFT_DIFF_MAX_CONTEXT_LINES = 10
const DRAFT_DIFF_DEFAULT_MAX_HUNKS = 50
const DRAFT_DIFF_MAX_HUNKS = 200
const DRAFT_DIFF_MIN_MAX_CHARS = 500
const DRAFT_DIFF_DEFAULT_MAX_CHARS = 16_000
const DRAFT_DIFF_MAX_MAX_CHARS = 50_000
/** Myers 矩阵预算上限（remOld * remNew <= 2,500,000 走 Myers，超限平滑回退行索引 diffLines）。 */
export const DRAFT_DIFF_MYERS_CELL_LIMIT = 2_500_000

const DRAFT_DIFF_KEYS = new Set([
  "baseDraftId",
  "targetDraftId",
  "draftId",
  "chapterNumber",
  "compareToFormal",
  "contextLines",
  "maxHunks",
  "maxChars",
])

export type DraftDiffMode = "draft_vs_draft" | "draft_vs_formal"
export type DraftDiffAlgorithm = "myers" | "line_index_fallback"
export type DraftDiffTruncatedReason = "max_hunks_exceeded" | "max_chars_exceeded" | null

export interface DraftDiffSideMeta {
  kind: "draft" | "formal"
  exists: boolean
  draftId?: string
  chapterName?: string
  chapterNumber: number | null
  status?: ChapterDraft["status"]
  revisionRound?: number
  path: string
  sha256: string
  lineCount: number
  charCount: number
}

export interface DraftDiffHunk {
  baseStart: number
  baseCount: number
  targetStart: number
  targetCount: number
  header: string
  lines: string[]
}

export interface DraftDiffStats {
  addedLines: number
  removedLines: number
  unchangedLines: number
  baseLineCount: number
  targetLineCount: number
  baseCharCount: number
  targetCharCount: number
  charDelta: number
  totalHunks: number
  returnedHunks: number
}

export interface DraftDiffResult {
  projectPath: string
  mode: DraftDiffMode
  algorithm: DraftDiffAlgorithm
  identical: boolean
  base: DraftDiffSideMeta
  target: DraftDiffSideMeta
  baseSha256: string
  targetSha256: string
  stats: DraftDiffStats
  hunks: DraftDiffHunk[]
  unifiedDiff: string
  truncated: boolean
  truncatedReason: DraftDiffTruncatedReason
  contextLines: number
  maxHunks: number
  maxChars: number
  meta: typeof READ_ONLY_META
}

export interface DraftDiffDeps {
  listDrafts: (projectPath: string) => Promise<ChapterDraft[]>
  readDraft?: (projectPath: string, draftId: string) => Promise<ChapterDraft | null>
  listChapters: (projectPath: string) => Promise<Array<{ name: string; path: string }>>
  readFileText: (path: string) => Promise<string>
  /** 可选注入矩阵单元格阈值（单测验证 fallback 路径用，默认 2,500,000）。 */
  myersCellLimit?: number
}

interface LineDiffOp {
  type: "equal" | "delete" | "insert"
  text: string
  baseLine: number | null
  targetLine: number | null
}

function splitNormalizedLines(text: string): string[] {
  if (text === "") return []
  return text.replace(/\r\n/g, "\n").split("\n")
}

function expandDiffChanges(changes: readonly DiffChange[]): Array<{ type: "equal" | "delete" | "insert"; text: string }> {
  const ops: Array<{ type: "equal" | "delete" | "insert"; text: string }> = []
  for (const change of changes) {
    const lines = change.text.split("\n")
    for (const line of lines) {
      ops.push({ type: change.type, text: line })
    }
  }
  return ops
}

function computeMiddleOps(
  remBase: string[],
  remTarget: string[],
  myersCellLimit: number,
): { algorithm: DraftDiffAlgorithm; ops: Array<{ type: "equal" | "delete" | "insert"; text: string }> } {
  if (remBase.length === 0 && remTarget.length === 0) {
    return { algorithm: "myers", ops: [] }
  }
  if (remBase.length === 0) {
    return {
      algorithm: "myers",
      ops: remTarget.map((text) => ({ type: "insert", text })),
    }
  }
  if (remTarget.length === 0) {
    return {
      algorithm: "myers",
      ops: remBase.map((text) => ({ type: "delete", text })),
    }
  }

  // 防御 diff.ts 对单空行 `[""]` join 后变 `""` 被视作 0 行的边界
  if (remBase.length === 1 && remBase[0] === "") {
    const matchIdx = remTarget.indexOf("")
    if (matchIdx >= 0) {
      return {
        algorithm: "myers",
        ops: [
          ...remTarget.slice(0, matchIdx).map((text) => ({ type: "insert" as const, text })),
          { type: "equal" as const, text: "" },
          ...remTarget.slice(matchIdx + 1).map((text) => ({ type: "insert" as const, text })),
        ],
      }
    }
    return {
      algorithm: "myers",
      ops: [
        { type: "delete", text: "" },
        ...remTarget.map((text) => ({ type: "insert" as const, text })),
      ],
    }
  }
  if (remTarget.length === 1 && remTarget[0] === "") {
    const matchIdx = remBase.indexOf("")
    if (matchIdx >= 0) {
      return {
        algorithm: "myers",
        ops: [
          ...remBase.slice(0, matchIdx).map((text) => ({ type: "delete" as const, text })),
          { type: "equal" as const, text: "" },
          ...remBase.slice(matchIdx + 1).map((text) => ({ type: "delete" as const, text })),
        ],
      }
    }
    return {
      algorithm: "myers",
      ops: [
        ...remBase.map((text) => ({ type: "delete" as const, text })),
        { type: "insert", text: "" },
      ],
    }
  }

  if (remBase.length * remTarget.length <= myersCellLimit) {
    const changes = computeMyersDiff(remBase.join("\n"), remTarget.join("\n"))
    return { algorithm: "myers", ops: expandDiffChanges(changes) }
  }

  // 超限回退：利用 barrel 导出的 diffLines 做 O(N) 按行索引对比，杜绝 O(NM) 内存爆涨。
  const changed = diffLines(remBase.join("\n"), remTarget.join("\n"))
  const changedLines = new Set<number>(changed.map((entry) => entry.line))
  const ops: Array<{ type: "equal" | "delete" | "insert"; text: string }> = []
  const maxLen = Math.max(remBase.length, remTarget.length)
  for (let i = 0; i < maxLen; i += 1) {
    if (!changedLines.has(i + 1) && i < remBase.length && i < remTarget.length) {
      ops.push({ type: "equal", text: remBase[i]! })
    } else {
      if (i < remBase.length) ops.push({ type: "delete", text: remBase[i]! })
      if (i < remTarget.length) ops.push({ type: "insert", text: remTarget[i]! })
    }
  }
  return { algorithm: "line_index_fallback", ops }
}

function buildHunkFromOpSlice(
  numbered: readonly LineDiffOp[],
  startIdx: number,
  endIdx: number,
): DraftDiffHunk {
  const slice = numbered.slice(startIdx, endIdx)
  let firstBase: number | null = null
  let firstTarget: number | null = null
  let baseCount = 0
  let targetCount = 0
  const lines: string[] = []
  for (const op of slice) {
    if (op.type === "equal") {
      if (firstBase === null) firstBase = op.baseLine
      if (firstTarget === null) firstTarget = op.targetLine
      baseCount += 1
      targetCount += 1
      lines.push(` ${op.text}`)
    } else if (op.type === "delete") {
      if (firstBase === null) firstBase = op.baseLine
      baseCount += 1
      lines.push(`-${op.text}`)
    } else {
      if (firstTarget === null) firstTarget = op.targetLine
      targetCount += 1
      lines.push(`+${op.text}`)
    }
  }
  // 纯插入或纯删除且 contextLines=0 时推算邻接 1-based 行起点
  const findPrevLine = (pick: (op: LineDiffOp) => number | null): number => {
    for (let k = startIdx - 1; k >= 0; k -= 1) {
      const value = pick(numbered[k]!)
      if (value !== null) return value
    }
    return 0
  }
  const baseStart = firstBase ?? findPrevLine((op) => op.baseLine)
  const targetStart = firstTarget ?? findPrevLine((op) => op.targetLine)
  const header = `@@ -${baseStart},${baseCount} +${targetStart},${targetCount} @@`
  return { baseStart, baseCount, targetStart, targetCount, header, lines }
}

function buildLineDiffHunks(
  baseLines: string[],
  targetLines: string[],
  contextLines: number,
  myersCellLimit: number,
): {
  algorithm: DraftDiffAlgorithm
  hunks: DraftDiffHunk[]
  addedLines: number
  removedLines: number
  unchangedLines: number
} {
  let prefixLen = 0
  const minLen = Math.min(baseLines.length, targetLines.length)
  while (prefixLen < minLen && baseLines[prefixLen] === targetLines[prefixLen]) {
    prefixLen += 1
  }
  let suffixLen = 0
  while (
    suffixLen < minLen - prefixLen
    && baseLines[baseLines.length - 1 - suffixLen] === targetLines[targetLines.length - 1 - suffixLen]
  ) {
    suffixLen += 1
  }

  const remBase = baseLines.slice(prefixLen, baseLines.length - suffixLen)
  const remTarget = targetLines.slice(prefixLen, targetLines.length - suffixLen)
  const middle = computeMiddleOps(remBase, remTarget, myersCellLimit)

  const numbered: LineDiffOp[] = []
  let baseLine = 1
  let targetLine = 1
  let addedLines = 0
  let removedLines = 0
  let unchangedLines = 0

  for (let i = 0; i < prefixLen; i += 1) {
    numbered.push({ type: "equal", text: baseLines[i]!, baseLine, targetLine })
    baseLine += 1
    targetLine += 1
    unchangedLines += 1
  }
  for (const op of middle.ops) {
    if (op.type === "equal") {
      numbered.push({ type: "equal", text: op.text, baseLine, targetLine })
      baseLine += 1
      targetLine += 1
      unchangedLines += 1
    } else if (op.type === "delete") {
      numbered.push({ type: "delete", text: op.text, baseLine, targetLine: null })
      baseLine += 1
      removedLines += 1
    } else {
      numbered.push({ type: "insert", text: op.text, baseLine: null, targetLine })
      targetLine += 1
      addedLines += 1
    }
  }
  const suffixStart = baseLines.length - suffixLen
  for (let i = 0; i < suffixLen; i += 1) {
    numbered.push({ type: "equal", text: baseLines[suffixStart + i]!, baseLine, targetLine })
    baseLine += 1
    targetLine += 1
    unchangedLines += 1
  }

  // 收集变化区段并按 contextLines 扩展合并
  const ranges: Array<{ start: number; end: number }> = []
  for (let i = 0; i < numbered.length; i += 1) {
    if (numbered[i]!.type === "equal") continue
    const start = Math.max(0, i - contextLines)
    const end = Math.min(numbered.length, i + contextLines + 1)
    const last = ranges[ranges.length - 1]
    if (last && start <= last.end) {
      last.end = Math.max(last.end, end)
    } else {
      ranges.push({ start, end })
    }
  }

  const hunks = ranges.map((range) => buildHunkFromOpSlice(numbered, range.start, range.end))
  return { algorithm: middle.algorithm, hunks, addedLines, removedLines, unchangedLines }
}

function serializeBoundedHunks(
  allHunks: readonly DraftDiffHunk[],
  maxHunks: number,
  maxChars: number,
): {
  hunks: DraftDiffHunk[]
  unifiedDiff: string
  truncated: boolean
  truncatedReason: DraftDiffTruncatedReason
} {
  const included: DraftDiffHunk[] = []
  const chunks: string[] = []
  let usedChars = 0
  let truncated = false
  let truncatedReason: DraftDiffTruncatedReason = null

  for (let i = 0; i < allHunks.length; i += 1) {
    if (i >= maxHunks) {
      truncated = true
      truncatedReason = "max_hunks_exceeded"
      break
    }
    const hunk = allHunks[i]!
    const text = [hunk.header, ...hunk.lines].join("\n")
    const sepLen = chunks.length > 0 ? 1 : 0
    if (usedChars + sepLen + text.length > maxChars) {
      truncated = true
      truncatedReason = "max_chars_exceeded"
      if (chunks.length === 0) {
        // 首个 hunk 本身即超过 maxChars：按行预算截断并保证总长度 <= maxChars
        const partialLines: string[] = []
        let budget = maxChars - hunk.header.length
        if (budget > 1) {
          for (const line of hunk.lines) {
            if (budget < line.length + 1) break
            partialLines.push(line)
            budget -= line.length + 1
          }
          const clippedText = [hunk.header, ...partialLines].join("\n")
          chunks.push(clippedText.slice(0, maxChars))
          included.push({ ...hunk, lines: partialLines })
        } else {
          chunks.push(hunk.header.slice(0, maxChars))
          included.push({ ...hunk, lines: [] })
        }
      }
      break
    }
    included.push(hunk)
    chunks.push(text)
    usedChars += sepLen + text.length
  }

  return {
    hunks: included,
    unifiedDiff: chunks.join("\n"),
    truncated,
    truncatedReason,
  }
}

function parseDraftDiffParams(params: Record<string, unknown>, toolName: string) {
  assertObjectParams(params, DRAFT_DIFF_KEYS, toolName)

  const baseDraftId = readOptionalDraftId(params, "baseDraftId", toolName)
  const targetDraftId = readOptionalDraftId(params, "targetDraftId", toolName)
  const draftId = readOptionalDraftId(params, "draftId", toolName)
  const chapterNumber = readOptionalIntInRange(params, "chapterNumber", 1, MAX_CHAPTER_NUMBER, toolName)
  const compareToFormal = readOptionalBoolean(params, "compareToFormal", toolName)
  const contextLines =
    readOptionalIntInRange(params, "contextLines", 0, DRAFT_DIFF_MAX_CONTEXT_LINES, toolName)
    ?? DRAFT_DIFF_DEFAULT_CONTEXT_LINES
  const maxHunks =
    readOptionalIntInRange(params, "maxHunks", 1, DRAFT_DIFF_MAX_HUNKS, toolName)
    ?? DRAFT_DIFF_DEFAULT_MAX_HUNKS
  const maxChars =
    readOptionalIntInRange(params, "maxChars", DRAFT_DIFF_MIN_MAX_CHARS, DRAFT_DIFF_MAX_MAX_CHARS, toolName)
    ?? DRAFT_DIFF_DEFAULT_MAX_CHARS

  let mode: DraftDiffMode
  if (baseDraftId !== undefined || targetDraftId !== undefined) {
    if (baseDraftId === undefined || targetDraftId === undefined) {
      throw new Error(`${toolName}: 草稿对比模式必须同时提供 baseDraftId 与 targetDraftId`)
    }
    if (draftId !== undefined) {
      throw new Error(`${toolName}: baseDraftId/targetDraftId 与 draftId 互斥`)
    }
    if (chapterNumber !== undefined) {
      throw new Error(`${toolName}: baseDraftId/targetDraftId 模式下不得传入 chapterNumber`)
    }
    if (compareToFormal === true) {
      throw new Error(`${toolName}: baseDraftId/targetDraftId 模式下不得设置 compareToFormal: true`)
    }
    mode = "draft_vs_draft"
  } else if (draftId !== undefined) {
    if (compareToFormal === false) {
      throw new Error(`${toolName}: draftId 与正式章对比模式下不得设置 compareToFormal: false`)
    }
    mode = "draft_vs_formal"
  } else {
    throw new Error(`${toolName}: 必须提供 baseDraftId+targetDraftId（双草稿对比）或 draftId（草稿与正式章对比）`)
  }

  return {
    mode,
    baseDraftId,
    targetDraftId,
    draftId,
    chapterNumber,
    contextLines,
    maxHunks,
    maxChars,
  }
}

async function resolveDraftDiffSides(
  projectPath: string,
  root: string,
  parsed: ReturnType<typeof parseDraftDiffParams>,
  deps: DraftDiffDeps,
  toolName: string,
): Promise<{
  baseText: string
  targetText: string
  baseMetaInput: Omit<DraftDiffSideMeta, "sha256" | "lineCount" | "charCount">
  targetMetaInput: Omit<DraftDiffSideMeta, "sha256" | "lineCount" | "charCount">
}> {
  const buildDraftSideMeta = (draft: ChapterDraft): Omit<DraftDiffSideMeta, "sha256" | "lineCount" | "charCount"> => ({
    kind: "draft",
    exists: true,
    draftId: draft.id,
    chapterName: draft.chapterName,
    chapterNumber: readDraftChapterNumber(draft.chapterName) ?? null,
    status: draft.status,
    revisionRound: draft.revisionRound ?? 0,
    path: `${root}/${DRAFTS_DIR}/${draft.id}.md`,
  })

  if (parsed.mode === "draft_vs_draft") {
    let baseDraft: ChapterDraft | null
    let targetDraft: ChapterDraft | null
    if (deps.readDraft) {
      ;[baseDraft, targetDraft] = await Promise.all([
        deps.readDraft(projectPath, parsed.baseDraftId!),
        deps.readDraft(projectPath, parsed.targetDraftId!),
      ])
    } else {
      const drafts = await deps.listDrafts(projectPath)
      baseDraft = drafts.find((d) => d.id === parsed.baseDraftId) ?? null
      targetDraft = drafts.find((d) => d.id === parsed.targetDraftId) ?? null
    }
    if (!baseDraft) throw new Error(`找不到基准草稿：${parsed.baseDraftId}`)
    if (!targetDraft) throw new Error(`找不到目标草稿：${parsed.targetDraftId}`)
    return {
      baseText: baseDraft.content,
      targetText: targetDraft.content,
      baseMetaInput: buildDraftSideMeta(baseDraft),
      targetMetaInput: buildDraftSideMeta(targetDraft),
    }
  }

  const targetDraft = deps.readDraft
    ? await deps.readDraft(projectPath, parsed.draftId!)
    : (await deps.listDrafts(projectPath)).find((d) => d.id === parsed.draftId) ?? null
  if (!targetDraft) throw new Error(`找不到草稿：${parsed.draftId}`)
  const inferredChapter = readDraftChapterNumber(targetDraft.chapterName)
  const formalChapterNumber = parsed.chapterNumber ?? inferredChapter
  if (formalChapterNumber === undefined) {
    throw new Error(`${toolName}: 无法从草稿 "${targetDraft.chapterName}" 推断正式章号，请显式传入 chapterNumber`)
  }

  const chapters = await deps.listChapters(projectPath).catch((err) => {
    logger.warn("mcp:draft.diff", "listChapters fallback to empty", {
      error: toErrorMessage(err),
    })
    return [] as Array<{ name: string; path: string }>
  })
  const matchedFormal = chapters
    .filter((ch) => !isDraftChapterFile(ch.name))
    .find((ch) => resolveChapterFileNumber(ch.name) === formalChapterNumber)
  const fallbackFormalPath =
    parsed.chapterNumber === undefined
      ? normalizePath(formalChapterPathForDraft(projectPath, targetDraft.chapterName, null, true))
      : `${root}/wiki/chapters/chapter-${String(formalChapterNumber).padStart(3, "0")}.md`
  const candidateFormalPath = matchedFormal ? normalizePath(matchedFormal.path) : fallbackFormalPath

  let formalExists = false
  let formalBody = ""
  try {
    const rawFormal = await deps.readFileText(candidateFormalPath)
    formalBody = parseFrontmatter(rawFormal).body
    formalExists = true
  } catch (err) {
    // 正式章尚未落盘时按不存在处理，与空串 "" 比对，不抛错。
    logger.warn("mcp:draft.diff", "formal chapter unreadable, comparing against empty string", {
      path: candidateFormalPath,
      error: toErrorMessage(err),
    })
    formalExists = false
    formalBody = ""
  }

  return {
    baseText: formalBody,
    targetText: targetDraft.content,
    baseMetaInput: {
      kind: "formal",
      exists: formalExists,
      chapterNumber: formalChapterNumber,
      path: candidateFormalPath,
    },
    targetMetaInput: {
      ...buildDraftSideMeta(targetDraft),
      chapterNumber: inferredChapter ?? formalChapterNumber,
    },
  }
}

export async function runDraftDiff(
  projectPath: string,
  params: Record<string, unknown> = {},
  depsOverrides?: Partial<DraftDiffDeps>,
): Promise<DraftDiffResult> {
  const toolName = "draft.diff"
  const root = assertProjectPath(projectPath, toolName)
  const parsed = parseDraftDiffParams(params, toolName)

  const resolvedReadDraft =
    depsOverrides?.readDraft
    ?? (depsOverrides?.listDrafts === undefined ? readChapterDraftById : undefined)
  const deps: DraftDiffDeps = {
    listDrafts: listChapterDrafts,
    listChapters: (pp) => listScopeFiles(pp, "chapters"),
    readFileText: readFile,
    ...depsOverrides,
    ...(resolvedReadDraft ? { readDraft: resolvedReadDraft } : {}),
  }
  const myersCellLimit = deps.myersCellLimit ?? DRAFT_DIFF_MYERS_CELL_LIMIT
  const { baseText, targetText, baseMetaInput, targetMetaInput } =
    await resolveDraftDiffSides(projectPath, root, parsed, deps, toolName)

  const [baseSha256, targetSha256] = await Promise.all([
    computeCheckpointDigest(baseText),
    computeCheckpointDigest(targetText),
  ])
  const baseLines = splitNormalizedLines(baseText)
  const targetLines = splitNormalizedLines(targetText)

  const diffComputed = buildLineDiffHunks(baseLines, targetLines, parsed.contextLines, myersCellLimit)
  const bounded = serializeBoundedHunks(diffComputed.hunks, parsed.maxHunks, parsed.maxChars)
  const identical = baseText === targetText || diffComputed.hunks.length === 0

  return {
    projectPath,
    mode: parsed.mode,
    algorithm: diffComputed.algorithm,
    identical,
    base: {
      ...baseMetaInput,
      sha256: baseSha256,
      lineCount: baseLines.length,
      charCount: baseText.length,
    },
    target: {
      ...targetMetaInput,
      sha256: targetSha256,
      lineCount: targetLines.length,
      charCount: targetText.length,
    },
    baseSha256,
    targetSha256,
    stats: {
      addedLines: diffComputed.addedLines,
      removedLines: diffComputed.removedLines,
      unchangedLines: diffComputed.unchangedLines,
      baseLineCount: baseLines.length,
      targetLineCount: targetLines.length,
      baseCharCount: baseText.length,
      targetCharCount: targetText.length,
      charDelta: targetText.length - baseText.length,
      totalHunks: diffComputed.hunks.length,
      returnedHunks: bounded.hunks.length,
    },
    hunks: bounded.hunks,
    unifiedDiff: bounded.unifiedDiff,
    truncated: bounded.truncated,
    truncatedReason: bounded.truncatedReason,
    contextLines: parsed.contextLines,
    maxHunks: parsed.maxHunks,
    maxChars: parsed.maxChars,
    meta: READ_ONLY_META,
  }
}
