// SPDX-License-Identifier: GPL-3.0-only

/**
 * hot-fix-paragraph-patch.ts — Stage 5 `hot_fix` 真实段落级结构化补丁协议与应用器。
 *
 * 解决痛点：此前 `hot_fix` 仅在提示词末尾附带"尽量只改局部"建议，模型仍全量流式重写 3000 字整章。
 * 本模块提供：
 *   1. `HOT_FIX_PATCH_PROTOCOL_DIRECTIVE`：指导模型仅输出涉事段落的 JSON 补丁数组；
 *   2. `parseHotFixParagraphPatches`：严格解析并校验补丁数组（若模型返回普通正文则返回 `null`，
 *      便于调用方无缝回退全稿路径）；
 *   3. `applyHotFixParagraphPatches`：保留原始分隔符逐段定位并原子拼接补丁，未涉事段落逐字节不变，
 *      任何片段缺失/歧义即整批拒绝以杜绝半截损坏。
 */

import { logger, toErrorMessage } from "@/lib/utils"

export interface ParagraphPatchOp {
  paragraph_index?: number
  original_excerpt: string
  replacement: string
  reason?: string
}

export interface ParagraphPatchApplyResult {
  applied: boolean
  content: string
  appliedCount: number
  rejectedCount: number
  reason?: string
}

export const HOT_FIX_PATCH_PROTOCOL_DIRECTIVE = [
  "【段落级结构化补丁输出协议（hot_fix 专用）】",
  "请仅针对涉事段落输出严格 JSON 数组，不要重写或重复输出未涉事段落：",
  "```json",
  '[{"paragraph_index": 3, "original_excerpt": "原段落中需修改的原文片段", "replacement": "修改后的替换文本", "reason": "简短修改原因"}]',
  "```",
  "规则：",
  "1. `paragraph_index` 为 1-based 段落序号（按正文非空段落计数，可选但强烈建议提供）。",
  "2. `original_excerpt` 必须是当前正文中原样出现的连续文本片段，以便精准替换。",
  "3. 未涉事段落严禁包含在补丁数组中；仅修改真正存在问题的局部片段。",
].join("\n")

const FENCED_JSON_BLOCK_RE = /```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```/gi
const NEWLINE_SEP_RE = /^\r?\n+$/
const MALFORMED_PATCH_KEY_RE = /"(?:original_excerpt|paragraph_index)"\s*:|\b(?:original_excerpt|paragraph_index)\b/i
const MALFORMED_PATCH_FENCE_RE = /```json\b|```[\s\S]*[\[{]/i
const LEADING_JSON_ENVELOPE_RE = /^\s*[\[{]/

function extractBalancedJsonArray(text: string): string | null {
  const trimmed = text.trim()
  if (!trimmed) return null
  if (/^\[\s*\]$/.test(trimmed)) {
    return trimmed
  }
  for (let start = 0; start < trimmed.length; start += 1) {
    if (trimmed[start] !== "[") continue
    let probe = start + 1
    while (probe < trimmed.length && /\s/.test(trimmed[probe]!)) probe += 1
    if (trimmed[probe] !== "{") continue
    let depth = 0
    let inString = false
    let escaped = false
    for (let i = start; i < trimmed.length; i += 1) {
      const ch = trimmed[i]!
      if (inString) {
        if (escaped) {
          escaped = false
        } else if (ch === "\\") {
          escaped = true
        } else if (ch === '"') {
          inString = false
        }
        continue
      }
      if (ch === '"') {
        inString = true
      } else if (ch === "[") {
        depth += 1
      } else if (ch === "]") {
        depth -= 1
        if (depth === 0) {
          return trimmed.slice(start, i + 1)
        }
      }
    }
    // BZ-03：当前 '[' 未闭合时继续扫描后续候选，避免前文杂字符阻断合法 JSON 数组。
    continue
  }
  return null
}

function extractCandidateJsonArray(rawOutput: string): string | null {
  const trimmed = rawOutput.trim()
  if (!trimmed) return null
  const fenceRe = new RegExp(FENCED_JSON_BLOCK_RE.source, FENCED_JSON_BLOCK_RE.flags)
  let match: RegExpExecArray | null
  while ((match = fenceRe.exec(trimmed)) !== null) {
    const inner = (match[1] ?? "").trim()
    const extracted = extractBalancedJsonArray(inner)
    if (extracted) return extracted
  }
  return extractBalancedJsonArray(trimmed)
}

/**
 * 判断 Stage 5 `hot_fix` 模型输出是否疑似被截断或格式损坏的结构化补丁协议文本，
 * 避免解析失败后把半截 JSON 片段误当作全章正文覆盖原文。
 */
export function looksLikeMalformedHotFixPatch(raw: string): boolean {
  const trimmed = raw.trim()
  if (!trimmed) return false
  return (
    MALFORMED_PATCH_KEY_RE.test(trimmed)
    || MALFORMED_PATCH_FENCE_RE.test(trimmed)
    || LEADING_JSON_ENVELOPE_RE.test(trimmed)
  )
}

function isValidParagraphPatchOp(item: unknown): item is ParagraphPatchOp {
  if (typeof item !== "object" || item === null || Array.isArray(item)) return false
  const record = item as Record<string, unknown>
  if (typeof record.original_excerpt !== "string" || record.original_excerpt.trim().length === 0) {
    return false
  }
  if (typeof record.replacement !== "string") {
    return false
  }
  if (
    record.paragraph_index !== undefined
    && (typeof record.paragraph_index !== "number"
      || !Number.isInteger(record.paragraph_index)
      || record.paragraph_index < 0)
  ) {
    return false
  }
  if (record.reason !== undefined && typeof record.reason !== "string") {
    return false
  }
  return true
}

/**
 * 严格解析 Stage 5 `hot_fix` 模型输出中的 JSON 段落补丁数组。
 * 若输出为普通正文（非 JSON 数组）或结构不合法，则返回 `null` 以回退常规全文路径。
 */
export function parseHotFixParagraphPatches(rawOutput: string): ParagraphPatchOp[] | null {
  const jsonText = extractCandidateJsonArray(rawOutput)
  if (!jsonText) return null

  let parsed: unknown
  try {
    parsed = JSON.parse(jsonText)
  } catch (err) {
    logger.warn("HotFixParagraphPatch", "failed to parse hot_fix JSON patch payload; falling back to prose", {
      error: toErrorMessage(err),
    })
    return null
  }

  if (!Array.isArray(parsed) || parsed.length === 0) return null
  const validated: ParagraphPatchOp[] = []
  for (const entry of parsed) {
    if (!isValidParagraphPatchOp(entry)) return null
    validated.push({
      ...(entry.paragraph_index !== undefined ? { paragraph_index: entry.paragraph_index } : {}),
      original_excerpt: entry.original_excerpt,
      replacement: entry.replacement,
      ...(entry.reason !== undefined ? { reason: entry.reason } : {}),
    })
  }
  return validated
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0
  let count = 0
  let offset = 0
  while (offset <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, offset)
    if (idx === -1) break
    count += 1
    offset = idx + Math.max(1, needle.length)
  }
  return count
}

function locateTargetTokenIndex(
  tokens: readonly string[],
  paraTokenIndices: readonly number[],
  patch: ParagraphPatchOp,
  isZeroBasedBatch: boolean,
): { tokenIdx: number } | { error: string } {
  const excerpt = patch.original_excerpt
  if (typeof excerpt !== "string" || excerpt.length === 0) {
    return { error: "empty_original_excerpt" }
  }

  if (typeof patch.paragraph_index === "number" && Number.isInteger(patch.paragraph_index)) {
    // BZ-03：若本批存在 paragraph_index===0 则整批优先按 0-based 匹配，避免 index=1 误改第 0 段。
    const candidateParaIndices = isZeroBasedBatch
      ? [patch.paragraph_index, patch.paragraph_index - 1]
      : [patch.paragraph_index - 1, patch.paragraph_index]
    for (const paraIdx of candidateParaIndices) {
      if (paraIdx < 0 || paraIdx >= paraTokenIndices.length) continue
      const tokenIdx = paraTokenIndices[paraIdx]!
      const occurrences = countOccurrences(tokens[tokenIdx]!, excerpt)
      if (occurrences === 1) {
        return { tokenIdx }
      }
      if (occurrences > 1) {
        return { error: `ambiguous_excerpt_in_paragraph_${patch.paragraph_index}` }
      }
    }
  }

  // 回退全文唯一子串匹配（仅当全章恰好命中 1 次且位于唯一段落时放行）
  let matchedTokenIdx = -1
  let totalMatches = 0
  for (const tokenIdx of paraTokenIndices) {
    const occurrences = countOccurrences(tokens[tokenIdx]!, excerpt)
    if (occurrences > 0) {
      totalMatches += occurrences
      matchedTokenIdx = tokenIdx
    }
  }
  if (totalMatches === 1 && matchedTokenIdx >= 0) {
    return { tokenIdx: matchedTokenIdx }
  }
  if (totalMatches > 1) {
    return { error: `ambiguous_excerpt_matches_${totalMatches}` }
  }
  return { error: "excerpt_not_found" }
}

/**
 * 原子应用段落级补丁：
 * - 完整保留原文换行分隔符与未涉事段落（逐字节一致）；
 * - 若全部补丁均唯一命中并成功替换（`appliedCount > 0 && rejectedCount === 0`），返回拼接后文本；
 * - 若存在任何缺失/歧义/无效补丁，整批回退原文（`applied: false`），杜绝半截损坏。
 */
export function applyHotFixParagraphPatches(
  originalContent: string,
  patches: readonly ParagraphPatchOp[],
): ParagraphPatchApplyResult {
  if (!originalContent || patches.length === 0) {
    return {
      applied: false,
      content: originalContent,
      appliedCount: 0,
      rejectedCount: patches.length,
      reason: patches.length === 0 ? "empty_patch_list" : "empty_original_content",
    }
  }

  const tokens = originalContent.split(/(\r?\n+)/)
  const paraTokenIndices: number[] = []
  for (let i = 0; i < tokens.length; i += 1) {
    const seg = tokens[i]!
    if (seg.trim().length > 0 && !NEWLINE_SEP_RE.test(seg)) {
      paraTokenIndices.push(i)
    }
  }

  const workingTokens = [...tokens]
  const isZeroBasedBatch = patches.some((p) => p.paragraph_index === 0)
  let appliedCount = 0
  let rejectedCount = 0
  const rejectionReasons: string[] = []

  for (let i = 0; i < patches.length; i += 1) {
    const patch = patches[i]!
    if (typeof patch.original_excerpt !== "string" || typeof patch.replacement !== "string") {
      rejectedCount += 1
      rejectionReasons.push(`patch[${i}]:invalid_shape`)
      continue
    }
    const located = locateTargetTokenIndex(workingTokens, paraTokenIndices, patch, isZeroBasedBatch)
    if ("error" in located) {
      rejectedCount += 1
      rejectionReasons.push(`patch[${i}]:${located.error}`)
      continue
    }
    const paraText = workingTokens[located.tokenIdx]!
    const pos = paraText.indexOf(patch.original_excerpt)
    if (pos < 0) {
      rejectedCount += 1
      rejectionReasons.push(`patch[${i}]:excerpt_not_found`)
      continue
    }
    workingTokens[located.tokenIdx] =
      paraText.slice(0, pos) + patch.replacement + paraText.slice(pos + patch.original_excerpt.length)
    appliedCount += 1
  }

  if (appliedCount > 0 && rejectedCount === 0) {
    return {
      applied: true,
      content: workingTokens.join(""),
      appliedCount,
      rejectedCount: 0,
    }
  }

  return {
    applied: false,
    content: originalContent,
    appliedCount: 0,
    rejectedCount,
    reason: rejectionReasons.join("; ") || "no_patches_applied",
  }
}
