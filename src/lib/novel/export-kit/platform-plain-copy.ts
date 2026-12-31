// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * platform-plain-copy.ts — 单章一键复制平台直发纯文本转换器（#173.2 MVP）。
 *
 * 纯函数只读转换，严守 Draft-first 与零改写正式章不变量：
 * 剥离 BOM、YAML Frontmatter、全部 HTML 注释（/foreshadow、/beat、/sensory）、
 * [[wikilink|别名]] 与 Markdown 语法，规范中文标点，按平台预设输出缩进与空行，
 * 并复用 `analyzeTextHygieneAndMarkdownLeak` 校验零标记泄漏。
 * 严禁静态导入 `src/lib/novel/canon/**`，逻辑自动落入既有 `novel-export-kit` 分组。
 */

import { parseFrontmatter } from "@/lib/frontmatter"
import {
  analyzeTextHygieneAndMarkdownLeak,
  type MarkdownLeakHit,
} from "../de-ai/paragraph-rhythm-gate"

export type PlatformCopyPresetId = "fanqie" | "qidian" | "zongheng" | "plain"

export interface PlatformCopyPreset {
  readonly id: PlatformCopyPresetId
  readonly labelKey: string
  readonly fallbackLabel: string
  readonly descriptionKey: string
  readonly fallbackDescription: string
  readonly firstLineIndent: boolean
  readonly blankLinesBetweenParagraphs: 0 | 1
  readonly normalizeChinesePunctuation: boolean
  readonly includeTitleByDefault: boolean
}

export const PLATFORM_COPY_PRESETS: Readonly<Record<PlatformCopyPresetId, PlatformCopyPreset>> =
  Object.freeze({
    fanqie: {
      id: "fanqie",
      labelKey: "editor.platformCopy.presets.fanqie",
      fallbackLabel: "番茄小说",
      descriptionKey: "editor.platformCopy.presets.fanqieDesc",
      fallbackDescription: "无首行缩进 · 段间单空行 · 中文标点规范",
      firstLineIndent: false,
      blankLinesBetweenParagraphs: 1,
      normalizeChinesePunctuation: true,
      includeTitleByDefault: false,
    },
    qidian: {
      id: "qidian",
      labelKey: "editor.platformCopy.presets.qidian",
      fallbackLabel: "起点中文网",
      descriptionKey: "editor.platformCopy.presets.qidianDesc",
      fallbackDescription: "无首行缩进 · 段间单空行 · 中文标点规范",
      firstLineIndent: false,
      blankLinesBetweenParagraphs: 1,
      normalizeChinesePunctuation: true,
      includeTitleByDefault: false,
    },
    zongheng: {
      id: "zongheng",
      labelKey: "editor.platformCopy.presets.zongheng",
      fallbackLabel: "纵横中文网",
      descriptionKey: "editor.platformCopy.presets.zonghengDesc",
      fallbackDescription: "首行全角缩进 · 段间单空行 · 中文标点规范",
      firstLineIndent: true,
      blankLinesBetweenParagraphs: 1,
      normalizeChinesePunctuation: true,
      includeTitleByDefault: false,
    },
    plain: {
      id: "plain",
      labelKey: "editor.platformCopy.presets.plain",
      fallbackLabel: "通用纯文本",
      descriptionKey: "editor.platformCopy.presets.plainDesc",
      fallbackDescription: "无首行缩进 · 紧凑段间单换行 · 保留原标点",
      firstLineIndent: false,
      blankLinesBetweenParagraphs: 0,
      normalizeChinesePunctuation: false,
      includeTitleByDefault: true,
    },
  })

export interface PlatformCopyOptions {
  readonly preset?: PlatformCopyPresetId
  readonly chapterTitle?: string
  readonly includeTitle?: boolean
  readonly firstLineIndent?: boolean
  readonly blankLinesBetweenParagraphs?: 0 | 1
  readonly normalizeChinesePunctuation?: boolean
}

export interface PlatformCopyStrippedStats {
  readonly frontmatter: number
  readonly htmlComments: number
  readonly unclosedHtmlComments?: number
  readonly wikilinks: number
  readonly markdownMarkers: number
  readonly zeroWidthChars: number
  readonly punctuationNormalized: number
  readonly totalStripped: number
}

export interface ZeroMarkupLeakReport {
  readonly clean: boolean
  readonly hasBom: boolean
  readonly hasCr: boolean
  readonly residualHtmlComments: number
  readonly residualWikilinks: number
  readonly residualFrontmatter: boolean
  readonly markdownLeaks: readonly MarkdownLeakHit[]
  readonly issues: readonly string[]
}

export interface PlatformCopyResult {
  readonly presetId: PlatformCopyPresetId
  readonly plainText: string
  readonly wordCount: number
  readonly paragraphCount: number
  readonly stripped: PlatformCopyStrippedStats
  readonly leakReport: ZeroMarkupLeakReport
  readonly warnings?: readonly string[]
}

const HTML_COMMENT_RE = /<!--[\s\S]*?-->/g
// 未闭合 HTML 注释仅按当前行行内安全剥离，绝不跨行吞噬后续整章正文
const UNCLOSED_HTML_COMMENT_RE = /<!--[^\n]*$/gm
const WIKILINK_RE = /!?\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g
const ZERO_WIDTH_RE = /[\u200B-\u200D\u2060\uFEFF]/g
const CONTROL_CHAR_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g
const RESIDUAL_HTML_COMMENT_RE = /<!--|-->/g
const RESIDUAL_WIKILINK_RE = /\[\[|\]\]/g
const RESIDUAL_FRONTMATTER_RE = /^\uFEFF?---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/

const DROP_LINE_PATTERNS: readonly RegExp[] = [
  /^[ \t]*```[^\n]*$/,
  /^[ \t]*(?:[-*_][ \t]*){3,}$/,
  /^[ \t]{0,3}#{1,6}[ \t]*$/,
  /^[ \t]*\|?(?:[ \t]*:?-{2,}:?[ \t]*\|)+[ \t]*:?-{2,}:?[ \t]*\|?[ \t]*$/,
]
const LINE_TABLE_ROW_RE = /^[ \t]*\|(.+)\|[ \t]*$/
const LINE_PREFIX_PATTERNS: readonly RegExp[] = [
  /^[ \t]*(?:>[ \t]?)+/,
  /^[ \t]{0,3}#{1,6}[ \t]+/,
  /^[ \t]*(?:[-*+]|\d+\.)[ \t]+/,
]

const INLINE_MD_STEPS: ReadonlyArray<{ readonly re: RegExp; readonly repl: string }> = [
  { re: /!\[([^\]]*)\]\([^)\n]*\)/g, repl: "$1" },
  { re: /\[([^\]\n]+)\]\([^)\n]*\)/g, repl: "$1" },
  { re: /`([^`\n]+)`/g, repl: "$1" },
  { re: /\*\*\*([^*\n]+)\*\*\*/g, repl: "$1" },
  { re: /\*\*([^*\n]+)\*\*/g, repl: "$1" },
  { re: /___([^_\n]+)___/g, repl: "$1" },
  { re: /__([^_\n]+)__/g, repl: "$1" },
  { re: /~~([^~\n]+)~~/g, repl: "$1" },
  { re: /(?<!\*)\*([^*\s][^*\n]*?)\*(?!\*)/g, repl: "$1" },
  { re: /(^|[\s（(【\[「『“‘])_([^_\n]+)_(?=$|[\s，。！？；：、）)】\]」』”’.,!?;:])/g, repl: "$1$2" },
]

const ZH_PUNCT_STEPS: ReadonlyArray<{ readonly re: RegExp; readonly repl: string }> = [
  { re: /(?<=[\u4e00-\u9fff]),|,(?=[\u4e00-\u9fff])/g, repl: "，" },
  { re: /(?<=[\u4e00-\u9fff])!/g, repl: "！" },
  { re: /(?<=[\u4e00-\u9fff])\?/g, repl: "？" },
  { re: /(?<=[\u4e00-\u9fff]);/g, repl: "；" },
  { re: /(?<=[\u4e00-\u9fff]):/g, repl: "：" },
  { re: /\((?=[^()\n]*[\u4e00-\u9fff])([^()\n]*)\)/g, repl: "（$1）" },
  { re: /"(?=[^"\n]*[\u4e00-\u9fff])([^"\n]+)"/g, repl: "“$1”" },
  { re: /(?<=[\u4e00-\u9fff，。！？；：、”’」』）])[ \t]*\.{3,}/g, repl: "……" },
  { re: /。{3,}/g, repl: "……" },
  { re: /(?<=[\u4e00-\u9fff])--+(?=[\u4e00-\u9fff])/g, repl: "——" },
  { re: /(?<=[\u4e00-\u9fff])[ \t]{2,}(?=[\u4e00-\u9fff])/g, repl: "" },
]

function countRegexMatches(text: string, regex: RegExp): number {
  const clone = new RegExp(regex.source, regex.flags)
  let count = 0
  while (clone.exec(text) !== null) {
    count += 1
    if (!clone.global) break
  }
  return count
}

function applySteps(
  text: string,
  steps: ReadonlyArray<{ readonly re: RegExp; readonly repl: string }>,
): { readonly text: string; readonly count: number } {
  let current = text
  let count = 0
  for (const step of steps) {
    const hits = countRegexMatches(current, step.re)
    if (hits > 0) {
      current = current.replace(step.re, step.repl)
      count += hits
    }
  }
  return { text: current, count }
}

function stripPreParagraphArtifacts(raw: string) {
  let text = raw
  const closed = countRegexMatches(text, HTML_COMMENT_RE)
  if (closed > 0) text = text.replace(HTML_COMMENT_RE, "")
  const unclosed = countRegexMatches(text, UNCLOSED_HTML_COMMENT_RE)
  if (unclosed > 0) text = text.replace(UNCLOSED_HTML_COMMENT_RE, "")

  const wikilinks = countRegexMatches(text, WIKILINK_RE)
  if (wikilinks > 0) {
    text = text.replace(WIKILINK_RE, (_m, target: string, alias?: string) => {
      if (alias && alias.trim().length > 0) return alias.trim()
      const base = target.split("#")[0]?.trim()
      return base && base.length > 0 ? base : target.trim()
    })
  }

  const zeroWidthChars = countRegexMatches(text, ZERO_WIDTH_RE) + countRegexMatches(text, CONTROL_CHAR_RE)
  if (zeroWidthChars > 0) {
    text = text.replace(ZERO_WIDTH_RE, "").replace(CONTROL_CHAR_RE, "")
  }
  return { text, htmlComments: closed + unclosed, unclosedHtmlComments: unclosed, wikilinks, zeroWidthChars }
}

function stripLineMarkdown(rawLine: string): { readonly line: string | null; readonly stripped: number } {
  if (DROP_LINE_PATTERNS.some((re) => re.test(rawLine))) {
    return { line: null, stripped: 1 }
  }
  let line = rawLine
  let stripped = 0
  const tableMatch = line.match(LINE_TABLE_ROW_RE)
  if (tableMatch) {
    line = tableMatch[1]!.split("|").map((c) => c.trim()).filter(Boolean).join(" ")
    stripped += 1
  }
  for (const rule of LINE_PREFIX_PATTERNS) {
    if (rule.test(line)) {
      line = line.replace(rule, "")
      stripped += 1
    }
  }
  for (let pass = 0; pass < 3; pass += 1) {
    const inline = applySteps(line, INLINE_MD_STEPS)
    line = inline.text
    stripped += inline.count
    if (inline.count === 0) break
  }
  return { line, stripped }
}

/** 复核直发纯文本零标记泄漏（复用 `analyzeTextHygieneAndMarkdownLeak` 并加检注释、维基链与 Frontmatter）。 */
export function verifyZeroMarkupLeak(plainText: string): ZeroMarkupLeakReport {
  const hygiene = analyzeTextHygieneAndMarkdownLeak(plainText, plainText)
  const residualHtmlComments = countRegexMatches(plainText, RESIDUAL_HTML_COMMENT_RE)
  const residualWikilinks = countRegexMatches(plainText, RESIDUAL_WIKILINK_RE)
  const residualFrontmatter = RESIDUAL_FRONTMATTER_RE.test(plainText)

  const issues: string[] = []
  if (hygiene.hasBom) issues.push("检测到 UTF-8 BOM 字符")
  if (hygiene.hasCr) issues.push("检测到非 LF 换行符 (\\r)")
  if (residualFrontmatter) issues.push("检测到残余 YAML Frontmatter 块")
  if (residualHtmlComments > 0) issues.push(`检测到 ${residualHtmlComments} 处残余 HTML 注释标记`)
  if (residualWikilinks > 0) issues.push(`检测到 ${residualWikilinks} 处残余 [[wikilink]] 标记`)
  if (hygiene.markdownLeaks.length > 0) {
    const sample = hygiene.markdownLeaks.slice(0, 3).map((h) => `L${h.line}:${h.kind}`).join(", ")
    issues.push(`检测到 ${hygiene.markdownLeaks.length} 处残余 Markdown 标记（${sample}）`)
  }

  return {
    clean: issues.length === 0,
    hasBom: hygiene.hasBom,
    hasCr: hygiene.hasCr,
    residualHtmlComments,
    residualWikilinks,
    residualFrontmatter,
    markdownLeaks: hygiene.markdownLeaks,
    issues,
  }
}

/** 将单章 Markdown 转换为目标平台直发纯文本副本（纯函数，零写盘、绝不改写正式正文）。 */
export function formatChapterForPlatformCopy(
  rawMarkdown: string,
  options?: PlatformCopyOptions,
): PlatformCopyResult {
  const presetId: PlatformCopyPresetId = options?.preset ?? "fanqie"
  const preset = PLATFORM_COPY_PRESETS[presetId]
  const firstLineIndent = options?.firstLineIndent ?? preset.firstLineIndent
  const blankLines = options?.blankLinesBetweenParagraphs ?? preset.blankLinesBetweenParagraphs
  const normalizePunctuation =
    options?.normalizeChinesePunctuation ?? preset.normalizeChinesePunctuation
  const includeTitle = options?.includeTitle ?? preset.includeTitleByDefault

  const parsed = parseFrontmatter(rawMarkdown.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n"))
  const frontmatterCount = parsed.rawBlock.length > 0 ? 1 : 0
  const frontmatterTitle =
    typeof parsed.frontmatter?.title === "string" ? parsed.frontmatter.title.trim() : ""

  const pre = stripPreParagraphArtifacts(parsed.body)
  let markdownMarkers = 0
  let punctuationNormalized = 0
  const paragraphs: string[] = []

  for (const rawLine of pre.text.split("\n")) {
    const res = stripLineMarkdown(rawLine)
    markdownMarkers += res.stripped
    if (res.line === null) continue
    let cleaned = res.line.replace(/^[ \t\u3000]+/, "").trimEnd()
    if (!cleaned) continue
    if (normalizePunctuation) {
      const punct = applySteps(cleaned, ZH_PUNCT_STEPS)
      cleaned = punct.text
      punctuationNormalized += punct.count
    }
    paragraphs.push(firstLineIndent ? `\u3000\u3000${cleaned}` : cleaned)
  }

  const resolvedTitle = (options?.chapterTitle ?? frontmatterTitle).trim()
  if (includeTitle && resolvedTitle.length > 0) {
    const firstPlain = paragraphs[0]?.replace(/^\u3000+/, "") ?? ""
    if (firstPlain !== resolvedTitle) paragraphs.unshift(resolvedTitle)
  }

  const plainText = paragraphs.join("\n".repeat(1 + blankLines))
  const leakReport = verifyZeroMarkupLeak(plainText)
  const stripped: PlatformCopyStrippedStats = {
    frontmatter: frontmatterCount,
    htmlComments: pre.htmlComments,
    unclosedHtmlComments: pre.unclosedHtmlComments,
    wikilinks: pre.wikilinks,
    markdownMarkers,
    zeroWidthChars: pre.zeroWidthChars,
    punctuationNormalized,
    totalStripped:
      frontmatterCount + pre.htmlComments + pre.wikilinks + markdownMarkers + pre.zeroWidthChars,
  }
  const warnings: string[] = []
  if (pre.unclosedHtmlComments > 0) {
    warnings.push(
      `检测到 ${pre.unclosedHtmlComments} 处未闭合 HTML 注释（<!--），已仅按单行安全剥离并保留后续正文，请复核原文注释闭合。`,
    )
  }

  return {
    presetId,
    plainText,
    wordCount: plainText.replace(/[\s\u3000]+/g, "").length,
    paragraphCount: paragraphs.length,
    stripped,
    leakReport,
    ...(warnings.length > 0 ? { warnings } : {}),
  }
}
