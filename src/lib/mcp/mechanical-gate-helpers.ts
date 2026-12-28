// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * mechanical-gate-helpers.ts — `gate.check_mechanical` 纯位置/排序辅助、sha256 计算与叹号拆分评估。
 */

import {
  evaluateDeclarativeInvariants,
  INVARIANTS_FILE,
  normalizeDeclarativeInvariantsConfig,
  type BookRules,
} from "@/lib/novel/canon"
import { normalizePath } from "@/lib/path-utils"
import { isFileNotFoundError, toErrorMessage } from "@/lib/utils"
import {
  analyzeExclamationSplit,
  analyzeParagraphRhythm,
  analyzeTextHygieneAndMarkdownLeak,
  type ExclamationSplitAnalysis,
  type ParagraphRhythmReport,
  type TextHygieneReport,
} from "@/lib/novel/de-ai"
import { computeCheckpointDigest } from "@/lib/novel/pipeline"
import type { NovelReviewResult } from "@/lib/novel/review"
import type { MechanicalPinpointHit } from "./mechanical-gate"

/** 构造行起始偏移索引，供 O(log L) 计算 1-based 行列号。 */
export function buildLineStartOffsets(text: string): number[] {
  const starts: number[] = [0]
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10 /* \n */) {
      starts.push(i + 1)
    }
  }
  return starts
}

/** 根据字符偏移查 1-based 行列号。 */
export function offsetToLineColumn(lineStarts: readonly number[], offset: number): { line: number; column: number } {
  let lo = 0
  let hi = lineStarts.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (lineStarts[mid]! <= offset) lo = mid
    else hi = mid - 1
  }
  return {
    line: lo + 1,
    column: offset - lineStarts[lo]! + 1,
  }
}

export function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

export function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}

/** 零分配统计非空白 Unicode 码点数（与 `[...text.replace(/\s+/g, "")].length` 逐码点等价）。 */
export function countNonWhitespaceCodePoints(text: string): number {
  let count = 0
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i)
    if (
      c === 32 || (c >= 9 && c <= 13) || c === 0x00a0 || c === 0x1680 || c === 0x3000 || c === 0xfeff
      || (c >= 0x2000 && c <= 0x200a) || c === 0x2028 || c === 0x2029 || c === 0x202f || c === 0x205f
    ) {
      continue
    }
    if (isHighSurrogate(c) && i + 1 < text.length && isLowSurrogate(text.charCodeAt(i + 1))) i += 1
    count += 1
  }
  return count
}

export function countLiteralOccurrences(text: string, term: string): number {
  if (!term) return 0
  let count = 0
  let pos = 0
  while (pos <= text.length) {
    const idx = text.indexOf(term, pos)
    if (idx === -1) break
    count += 1
    pos = idx + term.length
  }
  return count
}

export function severityRank(severity: "error" | "warning" | "info"): number {
  if (severity === "error") return 0
  if (severity === "warning") return 1
  return 2
}

export function priorityRank(priority: "P0" | "P1"): number {
  return priority === "P0" ? 0 : 1
}

export function pinpointTierRank(tier: MechanicalPinpointHit["tier"]): number {
  if (tier === "1A") return 0
  if (tier === "slop") return 1
  if (tier === "1B") return 2
  return 3
}

/** 计算与 `draft.read` / `draft.patch` / `draft.record_review` 一致的原文 SHA-256 摘要。 */
export async function computeMechanicalGateBodySha256(content: string): Promise<string> {
  return computeCheckpointDigest(content)
}

/** 评估引号内对话与引号外纯叙述叹号拆分，仅在超限时追加 P1 warning。 */
export function evaluateMechanicalExclamationSplit(
  body: string,
  bookRules: BookRules,
  p1ReviewResults: NovelReviewResult[],
): ExclamationSplitAnalysis {
  const result = analyzeExclamationSplit(body, bookRules.punctuationPolicy)
  if (result.warnings.length > 0) {
    p1ReviewResults.push({
      severity: "warning",
      type: "anti_ai",
      message: `叹号拆分警告: ${result.warnings.join("；")}`,
      evidence: `narration=${result.narrationExclamations}(${result.narrationPerK}/k), dialogue=${result.dialogueExclamations}(${result.dialoguePerK}/k)`,
      relatedMemory: ".novel/book-rules.json",
      suggestion: "仅保留有情绪依据的对话感叹号；纯叙述张力靠动词、短句与动作细节表达",
    })
  }
  return result
}

/** 评估 Wave C 段落级韵律门（含 H11 段首前 3 汉字重复）与文本卫生/Markdown 泄露。 */
export function evaluateMechanicalWaveCGates(
  rawText: string,
  body: string,
  bookRules: BookRules,
  p1ReviewResults: NovelReviewResult[],
): { paragraphRhythm: ParagraphRhythmReport; textHygiene: TextHygieneReport } {
  const paragraphRhythm = analyzeParagraphRhythm(body, bookRules.paragraphRhythmPolicy)
  for (const finding of paragraphRhythm.findings) {
    p1ReviewResults.push({
      severity: finding.severity,
      type: finding.code === "h11_opening_repeat" ? "anti_ai" : "style",
      message: finding.message,
      evidence: finding.evidence,
      relatedMemory: ".novel/book-rules.json",
      suggestion:
        finding.code === "para_sd_tofu_block"
          ? "拉长短段差距并打破等长豆腐块排版，保证叙述起伏"
          : finding.code === "h11_opening_repeat"
            ? "改写重复段首前 3 汉字，避免连续或跨段相同起手"
            : "调整段落长度分布，避免碎段堆叠或超长非对话段",
    })
  }
  const textHygiene = analyzeTextHygieneAndMarkdownLeak(rawText, body)
  for (const finding of textHygiene.findings) {
    p1ReviewResults.push({
      severity: finding.severity,
      type: "anti_ai",
      message: finding.message,
      evidence: finding.evidence,
      relatedMemory: "",
      suggestion:
        finding.code === "utf8_bom"
          ? "以 UTF-8 无 BOM 格式重新保存草稿"
          : finding.code === "non_lf_newline"
            ? "将换行符统一为纯 LF（\\n）"
            : "清除正文残留的 Markdown 代码块/标题/加粗/列表/表格/链接标记",
    })
  }
  return { paragraphRhythm, textHygiene }
}

/** 严格只读加载并评估 `.novel/invariants.json` 声明式数值/边界/冷却/禁词不变量（Issue #101）。 */
export async function loadAndEvaluateDeclarativeInvariants(
  projectPath: string,
  body: string,
  chapterNumber: number | undefined,
  readFileText: (path: string) => Promise<string>,
): Promise<{ reviewResults: NovelReviewResult[]; loadError?: string }> {
  const filePath = `${normalizePath(projectPath)}/${INVARIANTS_FILE}`
  let raw: string
  try {
    raw = await readFileText(filePath)
  } catch (err) {
    if (isFileNotFoundError(err)) return { reviewResults: [] }
    return { reviewResults: [], loadError: toErrorMessage(err) }
  }
  try {
    const parsed = JSON.parse(raw) as unknown
    const config = normalizeDeclarativeInvariantsConfig(parsed)
    const report = evaluateDeclarativeInvariants({
      chapterNumber: chapterNumber ?? 1,
      text: body,
      config,
    })
    return {
      reviewResults: report.findings.map((finding) => ({
        severity: finding.severity === "P0" ? "error" : "warning",
        type: "consistency_mechanical",
        message: `[不变量 ${finding.ruleId}] ${finding.message}`,
        evidence: finding.evidence ?? finding.ruleId,
        relatedMemory: INVARIANTS_FILE,
        suggestion:
          finding.severity === "P0"
            ? "违反项目声明式硬不变量（守恒/单调/冷却/章节区间禁词），请修正正文或显式记录变更"
            : "触发声明式不变量提示，请核对章节设定与数值一致性",
      })),
    }
  } catch (err) {
    return { reviewResults: [], loadError: toErrorMessage(err) }
  }
}
