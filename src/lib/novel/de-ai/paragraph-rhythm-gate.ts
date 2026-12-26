// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * paragraph-rhythm-gate.ts — Wave C 段落级韵律门、严格 H11 段首前 3 汉字去重与文本卫生/Markdown 泄露检测。
 *
 * 零 LLM 纯函数：
 * - `analyzeParagraphRhythm(body, policy?)`:
 *   - ParaSD < 30 → error（阻断豆腐块），< 35 → warning（仅当段数 >= 4 且总非空白字数 >= 400）
 *   - MinParaAvg < 45 → warning（仅当段数 >= 4 且总非空白字数 >= 400）
 *   - MaxNonDialogue > 350 → warning（按对话占比 < 50% 识别非对话长段）
 *   - 连续短段（< 20 字）>= 3 → warning
 *   - H11 严格段首前 3 汉字（`[\u4e00-\u9fff]`）重复 > 2 → warning
 * - `analyzeTextHygieneAndMarkdownLeak(rawText, body)`:
 *   - rawText 上检 UTF-8 BOM (`\uFEFF`) → error 与非 LF (`\r`) → warning
 *   - stripped body 上检代码围栏、标题、粗斜体、列表、引用、表格、内联链接等 Markdown 泄露 → error
 */

import type { ParagraphRhythmPolicy } from "../planning/book-rules-wave-c"

export interface H11HanziOpeningHit {
  opening: string
  count: number
  paragraphs: number[]
}

export interface ConsecutiveShortRun {
  fromPara: number
  length: number
}

export interface ParagraphRhythmFinding {
  code:
    | "para_sd_tofu_block"
    | "para_sd_low"
    | "min_para_avg_low"
    | "max_non_dialogue_exceeded"
    | "consecutive_short_paras"
    | "h11_opening_repeat"
  severity: "error" | "warning"
  message: string
  evidence: string
}

export interface ParagraphRhythmReport {
  enabled: boolean
  paragraphCount: number
  totalNonWhitespaceChars: number
  meanParaChars: number
  paraSd: number
  minParaChars: number
  maxNonDialogueParaChars: number
  consecutiveShortRuns: ConsecutiveShortRun[]
  h11Violations: H11HanziOpeningHit[]
  findings: ParagraphRhythmFinding[]
}

export interface MarkdownLeakHit {
  kind: "code_fence" | "heading" | "emphasis" | "list" | "blockquote" | "table" | "link"
  line: number
  sample: string
}

export interface TextHygieneFinding {
  code: "utf8_bom" | "non_lf_newline" | "markdown_leak"
  severity: "error" | "warning"
  message: string
  evidence: string
}

export interface TextHygieneReport {
  hasBom: boolean
  hasCr: boolean
  markdownLeaks: MarkdownLeakHit[]
  findings: TextHygieneFinding[]
}

const DEFAULT_MIN_PARA_SD_ERROR = 30
const DEFAULT_MIN_PARA_SD_WARN = 35
const DEFAULT_MIN_PARA_AVG_CHARS = 45
const DEFAULT_MAX_NON_DIALOGUE_CHARS = 350
const DEFAULT_MAX_CONSECUTIVE_SHORT_PARAS = 3
const DEFAULT_SHORT_PARA_THRESHOLD_CHARS = 20
const DEFAULT_MAX_OPENING_REPEAT = 2
const STATISTICAL_MIN_PARAS = 4
const STATISTICAL_MIN_CHARS = 400

const DIALOGUE_SEGMENT_RE = /“[^”]*”|「[^」]*」|『[^』]*』|"[^"]*"/g
const HANZI_ONLY_RE = /[\u4e00-\u9fff]/g

function countNonWs(text: string): number {
  return text.replace(/\s+/g, "").length
}

function isDialogueHeavy(paragraph: string, totalLen: number): boolean {
  if (totalLen === 0) return false
  const matches = paragraph.match(DIALOGUE_SEGMENT_RE)
  if (!matches) return false
  const dialogueChars = matches.reduce((sum, seg) => sum + countNonWs(seg), 0)
  return dialogueChars / totalLen >= 0.5
}

function extractFirstThreeHanzi(paragraph: string): string | null {
  const matches = paragraph.match(HANZI_ONLY_RE)
  if (!matches || matches.length < 3) return null
  return `${matches[0]!}${matches[1]!}${matches[2]!}`
}

function collectConsecutiveShortRuns(
  lengths: readonly number[],
  shortThreshold: number,
  minRun: number,
): ConsecutiveShortRun[] {
  const runs: ConsecutiveShortRun[] = []
  let start = -1
  let runLen = 0
  for (let i = 0; i < lengths.length; i += 1) {
    if (lengths[i]! < shortThreshold) {
      if (start === -1) start = i + 1
      runLen += 1
    } else {
      if (runLen >= minRun) runs.push({ fromPara: start, length: runLen })
      start = -1
      runLen = 0
    }
  }
  if (runLen >= minRun) runs.push({ fromPara: start, length: runLen })
  return runs
}

function collectH11Violations(
  paragraphs: readonly string[],
  maxRepeat: number,
): H11HanziOpeningHit[] {
  const buckets = new Map<string, number[]>()
  paragraphs.forEach((p, idx) => {
    const opening = extractFirstThreeHanzi(p)
    if (!opening) return
    const list = buckets.get(opening) ?? []
    list.push(idx + 1)
    buckets.set(opening, list)
  })
  const hits: H11HanziOpeningHit[] = []
  for (const [opening, paraIndices] of buckets) {
    if (paraIndices.length > maxRepeat) {
      hits.push({ opening, count: paraIndices.length, paragraphs: paraIndices })
    }
  }
  hits.sort((a, b) => b.count - a.count || a.opening.localeCompare(b.opening))
  return hits
}

function resolveRhythmThresholds(policy?: ParagraphRhythmPolicy) {
  return {
    enabled: policy?.enabled !== false,
    minParaSdError: policy?.minParaSdError ?? DEFAULT_MIN_PARA_SD_ERROR,
    minParaSdWarn: policy?.minParaSdWarn ?? DEFAULT_MIN_PARA_SD_WARN,
    minParaAvgChars: policy?.minParaAvgChars ?? DEFAULT_MIN_PARA_AVG_CHARS,
    maxNonDialogueChars: policy?.maxNonDialogueParaChars ?? DEFAULT_MAX_NON_DIALOGUE_CHARS,
    maxConsecutiveShort: policy?.maxConsecutiveShortParas ?? DEFAULT_MAX_CONSECUTIVE_SHORT_PARAS,
    shortThreshold: policy?.shortParaThresholdChars ?? DEFAULT_SHORT_PARA_THRESHOLD_CHARS,
    maxOpeningRepeat: policy?.maxOpeningRepeatCount ?? DEFAULT_MAX_OPENING_REPEAT,
  }
}

/** 评估正文段落级韵律指标与 H11 段首前 3 汉字重复。 */
export function analyzeParagraphRhythm(
  body: string,
  policy?: ParagraphRhythmPolicy,
): ParagraphRhythmReport {
  const cfg = resolveRhythmThresholds(policy)
  const paragraphs = body
    .split(/\r?\n+/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  const lengths = paragraphs.map((p) => countNonWs(p))
  const paragraphCount = paragraphs.length
  const totalNonWhitespaceChars = lengths.reduce((sum, n) => sum + n, 0)
  const meanRaw = paragraphCount > 0 ? totalNonWhitespaceChars / paragraphCount : 0
  const variance = paragraphCount > 0
    ? lengths.reduce((sum, n) => sum + (n - meanRaw) ** 2, 0) / paragraphCount
    : 0
  const paraSd = Math.round(Math.sqrt(variance) * 100) / 100
  const meanParaChars = Math.round(meanRaw * 100) / 100
  const minParaChars = lengths.length > 0 ? Math.min(...lengths) : 0
  let maxNonDialogueParaChars = 0
  paragraphs.forEach((p, idx) => {
    const len = lengths[idx]!
    if (!isDialogueHeavy(p, len) && len > maxNonDialogueParaChars) {
      maxNonDialogueParaChars = len
    }
  })

  if (!cfg.enabled || paragraphCount === 0) {
    return {
      enabled: cfg.enabled,
      paragraphCount,
      totalNonWhitespaceChars,
      meanParaChars,
      paraSd,
      minParaChars,
      maxNonDialogueParaChars,
      consecutiveShortRuns: [],
      h11Violations: [],
      findings: [],
    }
  }

  const findings: ParagraphRhythmFinding[] = []
  const hasStatsSample = paragraphCount >= STATISTICAL_MIN_PARAS && totalNonWhitespaceChars >= STATISTICAL_MIN_CHARS
  if (hasStatsSample) {
    if (paraSd < cfg.minParaSdError) {
      findings.push({
        code: "para_sd_tofu_block",
        severity: "error",
        message: `段落字数标准差过低（ParaSD=${paraSd} < ${cfg.minParaSdError}），触发豆腐块排版阻断`,
        evidence: `paraSd=${paraSd}, paragraphs=${paragraphCount}, chars=${totalNonWhitespaceChars}`,
      })
    } else if (paraSd < cfg.minParaSdWarn) {
      findings.push({
        code: "para_sd_low",
        severity: "warning",
        message: `段落字数起伏偏平（ParaSD=${paraSd} < ${cfg.minParaSdWarn}），建议拉长短段差距`,
        evidence: `paraSd=${paraSd}, paragraphs=${paragraphCount}`,
      })
    }
    if (meanParaChars < cfg.minParaAvgChars) {
      findings.push({
        code: "min_para_avg_low",
        severity: "warning",
        message: `平均段长偏碎（MinParaAvg=${meanParaChars} < ${cfg.minParaAvgChars}），建议适度合并碎段`,
        evidence: `meanParaChars=${meanParaChars}, paragraphs=${paragraphCount}`,
      })
    }
  }

  if (maxNonDialogueParaChars > cfg.maxNonDialogueChars) {
    findings.push({
      code: "max_non_dialogue_exceeded",
      severity: "warning",
      message: `存在超长非对话段落（${maxNonDialogueParaChars} 字 > ${cfg.maxNonDialogueChars} 字），建议按动作/视点拆段`,
      evidence: `maxNonDialogueParaChars=${maxNonDialogueParaChars}`,
    })
  }

  const consecutiveShortRuns = collectConsecutiveShortRuns(
    lengths,
    cfg.shortThreshold,
    cfg.maxConsecutiveShort,
  )
  if (consecutiveShortRuns.length > 0) {
    findings.push({
      code: "consecutive_short_paras",
      severity: "warning",
      message: `检测到连续短段（<${cfg.shortThreshold} 字且连续 >=${cfg.maxConsecutiveShort} 段）：${consecutiveShortRuns.map((r) => `第${r.fromPara}段起连${r.length}段`).join("；")}`,
      evidence: JSON.stringify(consecutiveShortRuns),
    })
  }

  const h11Violations = collectH11Violations(paragraphs, cfg.maxOpeningRepeat)
  if (h11Violations.length > 0) {
    const top = h11Violations.slice(0, 3)
    findings.push({
      code: "h11_opening_repeat",
      severity: "warning",
      message: `H11 段首前 3 汉字重复超限（>${cfg.maxOpeningRepeat}）：${top.map((h) => `「${h.opening}」×${h.count}（第${h.paragraphs.join("、")}段）`).join("；")}`,
      evidence: JSON.stringify(top),
    })
  }

  return {
    enabled: cfg.enabled,
    paragraphCount,
    totalNonWhitespaceChars,
    meanParaChars,
    paraSd,
    minParaChars,
    maxNonDialogueParaChars,
    consecutiveShortRuns,
    h11Violations,
    findings,
  }
}

const MD_LEAK_PATTERNS: ReadonlyArray<{ kind: MarkdownLeakHit["kind"]; re: RegExp }> = [
  { kind: "code_fence", re: /^\s*```/ },
  { kind: "heading", re: /^\s*#{1,6}\s+\S/ },
  { kind: "list", re: /^\s*(?:[-*+]|\d+\.)\s+\S/ },
  { kind: "blockquote", re: /^\s*>\s+\S/ },
  { kind: "table", re: /^\s*\|.+\|\s*$/ },
  { kind: "emphasis", re: /\*\*[^*\n]+\*\*|__[^_\n]+__|(?<!\*)\*[^*\s][^*\n]*\*(?!\*)/ },
  { kind: "link", re: /\[[^\]\n]+\]\([^)\n]+\)/ },
]

/** 检测原始文本编码卫生（BOM / 非 LF）与剥离后正文的 Markdown 语法泄露。 */
export function analyzeTextHygieneAndMarkdownLeak(
  rawText: string,
  body: string,
): TextHygieneReport {
  const hasBom = rawText.length > 0 && rawText.charCodeAt(0) === 0xfeff
  const hasCr = rawText.includes("\r")
  const markdownLeaks: MarkdownLeakHit[] = []
  const findings: TextHygieneFinding[] = []

  if (hasBom) {
    findings.push({
      code: "utf8_bom",
      severity: "error",
      message: "检测到 UTF-8 BOM（\\uFEFF），请保存为无 BOM 的 UTF-8 编码",
      evidence: "bom=true",
    })
  }
  if (hasCr) {
    findings.push({
      code: "non_lf_newline",
      severity: "warning",
      message: "检测到 CRLF/CR 换行符（\\r），建议统一为纯 LF（\\n）",
      evidence: "hasCr=true",
    })
  }

  const lines = body.split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!
    for (const rule of MD_LEAK_PATTERNS) {
      if (rule.re.test(line)) {
        markdownLeaks.push({
          kind: rule.kind,
          line: i + 1,
          sample: line.trim().slice(0, 60),
        })
        break
      }
    }
  }

  if (markdownLeaks.length > 0) {
    const sample = markdownLeaks.slice(0, 3).map((h) => `L${h.line}:${h.kind}`).join(", ")
    findings.push({
      code: "markdown_leak",
      severity: "error",
      message: `正文检测到 ${markdownLeaks.length} 处 Markdown 语法泄露（${sample}），严禁将排版标记混入正式章节`,
      evidence: sample,
    })
  }

  return { hasBom, hasCr, markdownLeaks, findings }
}
