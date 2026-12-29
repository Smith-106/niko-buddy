/**
 * 作品级写作文风提取引擎（feature/book-style-extraction）
 *
 * 一次性成本：在拆书时对抽样章节跑一次 LLM，产出 BookStyleProfile，
 * 落盘到 <bookPath>/style-profile.json + style.md。
 * 生成端只消费蒸馏后的 constitution + samples（见 writing-style-store），
 * 绝不在生成时加载整本原文。
 */
import type { LlmConfig } from "@/types/app-config"
import { readFile, writeFile } from "@/commands/fs"
import { joinPath } from "@/lib/path-utils"
import { combineAbortSignals, DEFAULT_LLM_REQUEST_TIMEOUT_MS, type ChatMessage } from "@/lib/llm-client"
import { streamChatManaged } from "@/lib/llm-stream"
import type { BookStyleProfile } from "./types"
import { loadChapterList, loadMetadata } from "./analysis-engine"
import {
  STYLE_DIMENSIONS,
  buildStyleExtractionPrompt,
  parseStyleProfileResult,
} from "./style-prompts"
import {
  evaluateStyleDimensions24,
  extractDualModeSamples,
  type DualModeExemplarPair,
  type StyleDimensions24Report,
} from "../de-ai/style-dual-mode"
export { type DualModeExemplarPair, type StyleDimensions24Report } from "../de-ai/style-dual-mode"

export interface BookStyleProfileWithDualMode extends BookStyleProfile {
  dualModeSamples?: DualModeExemplarPair
  dimensions24?: StyleDimensions24Report
}

const MAX_SAMPLE_CHAPTERS = 8
const STYLE_SAMPLE_TOTAL_BUDGET = 48000
const PER_CHAPTER_CHAR_LIMIT = 6000
/** 跳过过短的纯过渡章，避免样本不具代表性。 */
const MIN_SAMPLE_WORD_COUNT = 800

function detectQuoteConvention(text: string): string {
  const corner = (text.match(/[「」『』]/g) ?? []).length
  const curly = (text.match(/[“”‘’]/g) ?? []).length
  const straight = (text.match(/"/g) ?? []).length
  if (corner >= curly && corner >= straight && corner > 0) return "直角引号「」为主"
  if (curly >= straight && curly > 0) return "全角弯引号“”为主"
  if (straight > 0) return "直引号\"\"为主"
  return "中文常规标点为主"
}

/**
 * 零 LLM 确定性声线指南统计（Issue #55）：
 * 依据样本原文自动统计引号标点、段落均长/短段比与对话归属标签频次，作为 LLM 输出的兜底与补全。
 */
export function deriveDeterministicVoiceStyleGuide(
  sampleText: string,
): NonNullable<BookStyleProfile["voiceStyleGuide"]> {
  const cleaned = sampleText.trim()
  const quoteStyle = detectQuoteConvention(cleaned)
  const dashes = (cleaned.match(/——/g) ?? []).length
  const ellipses = (cleaned.match(/……|\.{3}/g) ?? []).length
  const punctuationNotes: string[] = [quoteStyle]
  if (dashes > 0) punctuationNotes.push(`破折号出现 ${dashes} 次`)
  if (ellipses > 0) punctuationNotes.push(`省略号出现 ${ellipses} 次`)

  const paragraphs = cleaned
    .split(/\r?\n+/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0 && !p.startsWith("【") && !p.startsWith("———"))
  const avgParaChars = paragraphs.length > 0
    ? Math.round(paragraphs.reduce((sum, p) => sum + p.length, 0) / paragraphs.length)
    : 0
  const shortParaPct = paragraphs.length > 0
    ? Math.round((paragraphs.filter((p) => p.length <= 60).length / paragraphs.length) * 100)
    : 0
  const paraSummary = avgParaChars <= 70
    ? `短段快节奏排版（均长约 ${avgParaChars} 字，≤60 字短段占比 ${shortParaPct}%）`
    : `中长段推进排版（均长约 ${avgParaChars} 字，≤60 字短段占比 ${shortParaPct}%）`

  const dialogueCount = (cleaned.match(/(?:“[^”]+”|"[^"]+"|「[^」]+」)/g) ?? []).length
  const explicitTagCount = (cleaned.match(/(?:说道|冷声道|轻声道|沉声道|笑道|问道|怒道|淡淡道|开口道|回答道|道：|说：)/g) ?? []).length
  const tagRatio = dialogueCount > 0 ? explicitTagCount / dialogueCount : 0
  const dialogueTagStyle = dialogueCount === 0
    ? "以叙述推进为主，少量直接引语"
    : tagRatio < 0.25
      ? `极简对话标签风格（约 ${Math.round(tagRatio * 100)}% 显式“道/说”标签，优先以动作神态带出说话人）`
      : `显式归属标签与动作穿插（约 ${Math.round(tagRatio * 100)}% 对白带显式说话标签）`

  return {
    punctuationStyle: punctuationNotes.join("；"),
    paragraphStyle: paraSummary,
    dialogueTagStyle,
  }
}

function mergeVoiceStyleGuideWithFallback(
  parsed: BookStyleProfile["voiceStyleGuide"],
  fallback: NonNullable<BookStyleProfile["voiceStyleGuide"]>,
): NonNullable<BookStyleProfile["voiceStyleGuide"]> {
  return {
    punctuationStyle: parsed?.punctuationStyle?.trim() || fallback.punctuationStyle,
    paragraphStyle: parsed?.paragraphStyle?.trim() || fallback.paragraphStyle,
    dialogueTagStyle: parsed?.dialogueTagStyle?.trim() || fallback.dialogueTagStyle,
  }
}

export interface AnalyzeWritingStyleOptions {
  onProgress?: (message: string) => void
  signal?: AbortSignal
}

function stripFrontmatter(content: string): string {
  return content
    .replace(/^\uFEFF/, "")
    .replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, "")
    .trim()
}

/** 在候选下标里均匀取最多 count 个（首/中/尾铺开）。 */
function pickEvenlySpread<T>(items: T[], count: number): T[] {
  if (items.length <= count) return items
  const picked: T[] = []
  for (let i = 0; i < count; i += 1) {
    const idx = Math.round((i * (items.length - 1)) / (count - 1))
    picked.push(items[idx])
  }
  // 去重（极端情况下 round 可能撞下标）
  return Array.from(new Set(picked))
}

/**
 * 提取一本拆书作品的写作文风。
 * @param bookPath  <projectPath>/book-analysis/<bookId>
 */
export async function analyzeWritingStyle(
  bookPath: string,
  llmConfig: LlmConfig,
  options: AnalyzeWritingStyleOptions = {},
): Promise<BookStyleProfileWithDualMode> {
  const { onProgress, signal } = options
  if (signal?.aborted) throw new Error("用户取消提取")

  onProgress?.("读取章节列表…")
  const chapters = await loadChapterList(bookPath)
  if (chapters.length === 0) throw new Error("没有可用于分析的章节，请先完成拆书章节拆分")

  const metadata = await loadMetadata(bookPath)
  const bookTitle = metadata?.title || "未命名作品"

  // 优先取有一定篇幅的章节，再在其中首/中/尾均匀抽样
  const meaningful = chapters.filter((c) => c.wordCount >= MIN_SAMPLE_WORD_COUNT)
  const pool = meaningful.length >= 3 ? meaningful : chapters
  const sampled = pickEvenlySpread(pool, MAX_SAMPLE_CHAPTERS)

  onProgress?.(`读取 ${sampled.length} 章样本正文…`)
  // PAT-IM1（ISS-20260709-024）：样本章节彼此独立，并行读取后按抽样顺序回填。
  // 取消信号在派发前与汇总后各查一次，语义与逐章检查等价（无中途副作用）。
  if (signal?.aborted) throw new Error("用户取消提取")
  const sampleRaw = await Promise.all(
    sampled.map((chapter) =>
      readFile(joinPath(bookPath, "chapters", `${chapter.chapterId}.md`)).catch(() => null),
    ),
  )
  if (signal?.aborted) throw new Error("用户取消提取")
  const perChapterLimit = Math.min(
    PER_CHAPTER_CHAR_LIMIT,
    Math.max(1500, Math.floor(STYLE_SAMPLE_TOTAL_BUDGET / Math.max(sampled.length, 1))),
  )
  const sampleBlocks: string[] = []
  for (const [index, chapter] of sampled.entries()) {
    const raw = sampleRaw[index]
    if (raw === null) continue
    const body = stripFrontmatter(raw).slice(0, perChapterLimit)
    if (body) sampleBlocks.push(`【${chapter.title}】\n${body}`)
  }
  if (sampleBlocks.length === 0) throw new Error("样本章节正文为空，无法分析文风")

  onProgress?.("正在分析作品文风…")
  const messages: ChatMessage[] = [
    {
      role: "system",
      content: "你是专业的小说文风分析助手。只输出用户要求的 JSON，不要解释，不要代码围栏。",
    },
    {
      role: "user",
      content: buildStyleExtractionPrompt(sampleBlocks.join("\n\n———\n\n"), bookTitle),
    },
  ]

  let result = ""
  let streamError: Error | null = null
  await streamChatManaged(
    llmConfig,
    messages,
    {
      onToken: (token) => { result += token },
      onDone: () => {},
      onError: (err) => { streamError = err },
    },
    combineAbortSignals(signal, AbortSignal.timeout(DEFAULT_LLM_REQUEST_TIMEOUT_MS)),
    { reasoning: llmConfig.reasoning },
    { source: "StyleExtractionEngine" },
  )
  if (signal?.aborted) throw new Error("用户取消提取")
  if (streamError) throw streamError

  const parsedProfile = parseStyleProfileResult(result, sampled.map((c) => c.chapterId))
  const combinedRawSample = sampleBlocks.join("\n\n")
  const dualModeSamples = extractDualModeSamples(combinedRawSample, { perModeCount: 2 })
  const dimensions24 = evaluateStyleDimensions24(combinedRawSample)
  const deterministicVoiceGuide = deriveDeterministicVoiceStyleGuide(combinedRawSample)
  const voiceStyleGuide = mergeVoiceStyleGuideWithFallback(
    parsedProfile.voiceStyleGuide,
    deterministicVoiceGuide,
  )
  const profile: BookStyleProfileWithDualMode = {
    ...parsedProfile,
    generatedAt: Date.now(),
    voiceStyleGuide,
    dualModeSamples,
    dimensions24,
  }

  onProgress?.("保存文风画像…")
  await writeFile(joinPath(bookPath, "style-profile.json"), JSON.stringify(profile, null, 2))
  await writeFile(joinPath(bookPath, "style.md"), styleProfileToMarkdown(profile, bookTitle))

  return profile
}

/** 把 profile 渲染成人类可读的 markdown（下一期编辑器会用到）。 */
export function styleProfileToMarkdown(profile: BookStyleProfileWithDualMode, bookTitle: string): string {
  const lines: string[] = [
    `# 《${bookTitle}》作品文风画像`,
    "",
    `> 由拆书文风提取生成 · ${(profile.sampledChapterIds ?? []).length} 章样本`,
    "",
    "## 风格维度",
    "",
  ]
  for (const dim of STYLE_DIMENSIONS) {
    const value = (profile[dim.key] as string) || "（未提取）"
    lines.push(`- **${dim.label}**：${value}`)
  }
  lines.push("", "## 风格宪法（注入生成）", "", profile.constitution, "")
  lines.push("## 代表原文样本", "")
  if (profile.samples.length === 0) {
    lines.push("（无）")
  } else {
    profile.samples.forEach((sample, i) => lines.push(`${i + 1}. ${sample}`, ""))
  }
  if (profile.voiceStyleGuide) {
    lines.push("", "## 声线与排版指南", "")
    lines.push(`- 标点与引号规范：${profile.voiceStyleGuide.punctuationStyle}`)
    lines.push(`- 段落与排版风格：${profile.voiceStyleGuide.paragraphStyle}`)
    lines.push(`- 对话标签风格：${profile.voiceStyleGuide.dialogueTagStyle}`)
  }
  if (profile.dualModeSamples) {
    lines.push("", "## 双态原文样本", "")
    lines.push(`- 口语短节拍样本：${profile.dualModeSamples.colloquialShortBeat.length} 条`)
    lines.push(`- 叙述长句样本：${profile.dualModeSamples.narrativeLongSentence.length} 条`)
  }
  if (profile.dimensions24) {
    lines.push("", "## 24 维风格指标摘要", "", profile.dimensions24.summary)
  }
  return lines.join("\n")
}
