// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

/**
 * Wave C Cold Blind-Review Sanitized Handoff Package builder for Reviewer [RO].
 *
 * Strictly strips Writer chain-of-thought, scratchpads, self-praise summaries,
 * revision excuses, task briefs, and plan blueprints so the independent Reviewer
 * [RO] slot evaluates ONLY:
 * 1) Pure draft body
 * 2) Previous chapter tail hard anchor
 * 3) Book rules & scoring redlines
 *
 * Always pre-fill only (`autoSend: false`), never invokes write tools or leaks
 * writer `prepareId`.
 */

import { readFile } from "@/commands/fs"
import { bookRulesToPromptFragment, loadBookRulesReadOnly } from "@/lib/novel/canon"
import {
  findChapterFileByNumber,
  parseChapterOrdinal,
  readDraftChapterNumber,
} from "@/lib/novel/chapter"
import { logger, toErrorMessage } from "@/lib/utils"

const MAX_BLIND_PROMPT_BYTES_WITH_MCP = 4096
const MAX_TAIL_ANCHOR_CHARS = 320
const MAX_RULES_CHARS = 480

const STRIP_BLOCK_PATTERNS: readonly RegExp[] = [
  /<thinking\b[^>]*>[\s\S]*?<\/thinking>/gi,
  /<thought\b[^>]*>[\s\S]*?<\/thought>/gi,
  /<scratchpad\b[^>]*>[\s\S]*?<\/scratchpad>/gi,
  /<analysis\b[^>]*>[\s\S]*?<\/analysis>/gi,
  /<!--[\s\S]*?-->/g,
]

const STRIP_LINE_PATTERNS: readonly RegExp[] = [
  /^\s*(?:【(?:写手思考|思维链|自评|自夸|改稿说明|改稿辩解|创作思路|创作说明)】|\[(?:思维链|思考|自评|改稿说明|CoT|thinking|scratchpad)\]).*$/i,
  /^\s*(?:self[- ]?praise|writer(?:'s)?\s+(?:note|excuse|thinking|rationale)|chain[- ]?of[- ]?thought|revision\s+excuse)\s*[:：].*$/i,
  /^\s*(?:我觉得这段写得|本章亮点在于|我特意保留了|我之所以这样写|之所以没改|自我感觉|自评\s*[:：]).*$/,
  /^\s*(?:taskBrief|planBlueprint|prepareId)\s*[:：=].*$/i,
]

const FORBIDDEN_BLIND_PATTERNS: ReadonlyArray<{ label: string; re: RegExp }> = [
  { label: "thinking_tag", re: /<\/?(?:thinking|thought|scratchpad|analysis)\b/i },
  { label: "writer_cot_marker", re: /【(?:写手思考|思维链|改稿辩解|自评|自夸)】|\[(?:思维链|CoT|scratchpad)\]/i },
  { label: "self_praise_marker", re: /我觉得这段写得|本章亮点在于|之所以没改|self[- ]?praise|revision\s+excuse/i },
  { label: "blueprint_or_brief", re: /\b(?:taskBrief|planBlueprint|prepareId)\b/i },
  { label: "write_tool_reference", re: /\b(?:chapter\.write|draft\.patch|draft\.accept|canon\.write)\b/i },
]

export interface ColdBlindReviewPackage {
  chapterName: string
  draftId?: string
  pureDraftBody: string
  previousChapterTailAnchor: string
  bookRulesSummary: string
  scoringRedlines: string[]
  strippedSignalsCount: number
}

export interface SanitizedBlindBodyResult {
  text: string
  strippedSignalsCount: number
}

/** 剥离草稿中混入的思维链标签、注释、自夸与改稿辩解行，仅保留纯正文。 */
function sanitizeDraftBodyForBlindReview(rawBody: string): SanitizedBlindBodyResult {
  let working = rawBody.replace(/\r\n?/g, "\n")
  let strippedSignalsCount = 0

  for (const re of STRIP_BLOCK_PATTERNS) {
    working = working.replace(re, () => {
      strippedSignalsCount += 1
      return ""
    })
  }

  const keptLines: string[] = []
  for (const line of working.split("\n")) {
    if (STRIP_LINE_PATTERNS.some((re) => re.test(line))) {
      strippedSignalsCount += 1
      continue
    }
    keptLines.push(line)
  }

  const text = keptLines
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()

  return { text, strippedSignalsCount }
}

const DEFAULT_REDLINES_ZH = [
  "Consistency(P0) > Anti-AI(P1) > Quality(P2)",
  "STYLE-07 读者沉浸三问核查（画面感/情绪连贯/追读驱动力）",
  "严禁采用主笔自评或辩解，仅据纯正文与前章尾帧硬锚独立判分",
]

const DEFAULT_REDLINES_EN = [
  "Consistency(P0) > Anti-AI(P1) > Quality(P2)",
  "STYLE-07 reader immersion 3-question check",
  "Evaluate strictly from pure prose and prior tail anchor; zero reliance on writer notes",
]

function sanitizeMetaSnippet(raw: string | undefined, maxChars: number): string {
  if (!raw) return ""
  const cleaned = sanitizeDraftBodyForBlindReview(raw).text
  if (cleaned.length <= maxChars) return cleaned
  return cleaned.slice(0, maxChars).trimEnd()
}

/** 构造冷盲审净化包（显式忽略 taskBrief/planBlueprint/主笔思维链与对话摘要）。 */
export function buildColdBlindReviewPackage(input: {
  chapterName: string
  draftId?: string | null
  draftBody: string
  previousChapterTailAnchor?: string | null
  bookRulesSummary?: string | null
  scoringRedlines?: readonly string[]
  lang?: string
}): ColdBlindReviewPackage {
  const isEn = input.lang?.toLowerCase().startsWith("en")
  const sanitized = sanitizeDraftBodyForBlindReview(input.draftBody)
  const tail = sanitizeMetaSnippet(input.previousChapterTailAnchor ?? undefined, MAX_TAIL_ANCHOR_CHARS)
  const rules = sanitizeMetaSnippet(input.bookRulesSummary ?? undefined, MAX_RULES_CHARS)
  const redlines =
    input.scoringRedlines && input.scoringRedlines.length > 0
      ? input.scoringRedlines.map((r) => sanitizeMetaSnippet(r, 120)).filter(Boolean)
      : [...(isEn ? DEFAULT_REDLINES_EN : DEFAULT_REDLINES_ZH)]

  return {
    chapterName: input.chapterName.trim() || (isEn ? "Unnamed Draft" : "未命名草稿"),
    ...(input.draftId?.trim() ? { draftId: input.draftId.trim() } : {}),
    pureDraftBody: sanitized.text,
    previousChapterTailAnchor: tail,
    bookRulesSummary: rules,
    scoringRedlines: redlines,
    strippedSignalsCount: sanitized.strippedSignalsCount,
  }
}

/** 校验冷盲审提示词不含思维链、自夸、任务书/蓝图、prepareId 或写工具名。 */
function assertColdBlindPromptClean(prompt: string): { clean: boolean; violations: string[] } {
  const violations: string[] = []
  for (const check of FORBIDDEN_BLIND_PATTERNS) {
    if (check.re.test(prompt)) {
      violations.push(check.label)
    }
  }
  return { clean: violations.length === 0, violations }
}

/**
 * 只读装载冷盲审净化包所需的前章尾帧硬锚与书规要点（零写入、零异常抛出）。
 */
export async function loadColdBlindReviewContext(
  projectPath: string | undefined,
  draftChapterName: string,
): Promise<{ previousChapterTailAnchor: string; bookRulesSummary: string }> {
  const trimmed = projectPath?.trim()
  if (!trimmed) {
    return { previousChapterTailAnchor: "", bookRulesSummary: "" }
  }
  const targetChapter =
    readDraftChapterNumber(draftChapterName) ?? parseChapterOrdinal(draftChapterName)
  const [bookRulesSummary, previousChapterTailAnchor] = await Promise.all([
    loadBookRulesReadOnly(trimmed)
      .then((res) =>
        res.loaded && res.rules
          ? sanitizeMetaSnippet(
              bookRulesToPromptFragment(res.rules, targetChapter ?? undefined),
              MAX_RULES_CHARS,
            )
          : "",
      )
      .catch((err) => {
        logger.warn("acp-blind-handoff", "loadBookRulesReadOnly failed", {
          error: toErrorMessage(err),
        })
        return ""
      }),
    targetChapter !== null && targetChapter > 1
      ? findChapterFileByNumber(trimmed, targetChapter - 1)
          .then(async (prevPath) => {
            if (!prevPath) return ""
            const content = await readFile(prevPath)
            const cleaned = sanitizeDraftBodyForBlindReview(content).text
            return cleaned.length <= MAX_TAIL_ANCHOR_CHARS
              ? cleaned
              : cleaned.slice(-MAX_TAIL_ANCHOR_CHARS).trimStart()
          })
          .catch((err) => {
            logger.warn("acp-blind-handoff", "load previous chapter tail anchor failed", {
              targetChapter,
              error: toErrorMessage(err),
            })
            return ""
          })
      : Promise.resolve(""),
  ])
  return { previousChapterTailAnchor, bookRulesSummary }
}

function truncateToUtf8Bytes(text: string, maxBytes: number): string {
  const encoder = new TextEncoder()
  if (encoder.encode(text).byteLength <= maxBytes) return text
  const chars = Array.from(text)
  let lo = 0
  let hi = chars.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (encoder.encode(chars.slice(0, mid).join("")).byteLength <= maxBytes) {
      lo = mid
    } else {
      hi = mid - 1
    }
  }
  return chars.slice(0, lo).join("")
}

/** 生成仅供 Reviewer [RO] 预填的冷盲审净化包提示词（严格零自动发送）。 */
export function buildColdBlindReviewerHandoffPrompt(
  pkg: ColdBlindReviewPackage,
  lang: string,
  options?: { attachedLocalMcp?: boolean },
): string {
  const isEn = lang.toLowerCase().startsWith("en")
  const attachedMcp = Boolean(options?.attachedLocalMcp)

  const headerLines = isEn
    ? [
        "[Cold Blind-Review Package | Read-Only Reviewer]",
        `- Chapter: ${pkg.chapterName}`,
        ...(pkg.draftId ? [`- Draft ID: ${pkg.draftId}`] : []),
        "- Scoring Redlines:",
        ...pkg.scoringRedlines.map((r) => `  * ${r}`),
        ...(pkg.bookRulesSummary ? [`- Book Rules: ${pkg.bookRulesSummary}`] : []),
        ...(pkg.previousChapterTailAnchor ? [`- Previous Tail Anchor:\n${pkg.previousChapterTailAnchor}`] : []),
        attachedMcp
          ? "- Action: Inspect read-only via draft.read and record findings via draft.record_review. Do not alter formal chapters."
          : "- Action: Evaluate the pure prose below independently with concrete line citations.",
      ]
    : [
        "【冷盲审净化包 · 独立只读审校】",
        `- 章节：${pkg.chapterName}`,
        ...(pkg.draftId ? [`- 草稿 ID：${pkg.draftId}`] : []),
        "- 评分红线：",
        ...pkg.scoringRedlines.map((r) => `  * ${r}`),
        ...(pkg.bookRulesSummary ? [`- 书规要点：${pkg.bookRulesSummary}`] : []),
        ...(pkg.previousChapterTailAnchor ? [`- 前章尾帧硬锚：\n${pkg.previousChapterTailAnchor}`] : []),
        attachedMcp
          ? "- 执行要求：仅使用只读审稿工具核对并提交结构化评审意见，禁止改动正式章节。"
          : "- 执行要求：仅依据下方纯正文与前章尾帧硬锚独立盲审并给出逐条证据。",
      ]

  const header = headerLines.join("\n")
  const bodyLabel = isEn ? "\n\n--- Pure Draft Body ---\n" : "\n\n--- 纯正文 ---\n"
  const bodyFooter = isEn ? "\n--- End Pure Draft Body ---" : "\n--- 正文结束 ---"
  const full = `${header}${bodyLabel}${pkg.pureDraftBody}${bodyFooter}`

  let result = full
  if (attachedMcp) {
    const encoder = new TextEncoder()
    if (encoder.encode(full).byteLength > MAX_BLIND_PROMPT_BYTES_WITH_MCP) {
      const shellBytes = encoder.encode(`${header}${bodyLabel}...${bodyFooter}`).byteLength
      const budgetForBody = Math.max(64, MAX_BLIND_PROMPT_BYTES_WITH_MCP - shellBytes)
      const clippedBody = truncateToUtf8Bytes(pkg.pureDraftBody, budgetForBody)
      result = `${header}${bodyLabel}${clippedBody}...${bodyFooter}`
    }
  }
  const audit = assertColdBlindPromptClean(result)
  if (!audit.clean) {
    logger.warn("acp-blind-handoff", "cold blind-review prompt failed cleanliness check", {
      violations: audit.violations,
    })
  }
  return result
}
