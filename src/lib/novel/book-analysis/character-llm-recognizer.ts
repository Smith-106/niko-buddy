/**
 * LLM 角色识别（feature/llm-character-recognizer）
 *
 * 替代启发式正则：直接让 LLM 从章节内容中识别所有重要角色。
 * 优点：不受正则模式限制，能识别罕见人名、过滤代词/副词/对话内容。
 * 缺点：依赖真实 LLM endpoint（失败时回退到 heuristicRecognizeCharacters）。
 */

import { combineAbortSignals, DEFAULT_LLM_REQUEST_TIMEOUT_MS } from "@/lib/llm-client"
import { streamChatManaged } from "@/lib/llm-stream"
import type { ChatMessage } from "@/lib/llm-client"
import type { LlmConfig } from "@/types/app-config"
import { parseLlmJsonArray } from "./llm-json"
import { classifyByScore, heuristicRecognizeCharacters, stableCharacterId } from "./character-recognition-engine"
import type { RecognizedCharacter, CharacterCategory } from "./types"

// ============================================================
// 入口类型
// ============================================================
/** 单次识别默认最多送入 LLM 的代表章节数，防代理超时（HTTP 524）；全书仍由零 LLM 预扫描全量覆盖。 */
export const MAX_RECOGNITION_CHAPTERS = 12
const MAX_CUSTOM_RECOGNITION_CHAPTERS = 36
const TOTAL_RECOGNITION_SNIPPET_BUDGET = 24000

/** 章节过多时首/中/尾均匀抽样，覆盖全书又不撑爆 prompt。 */
function sampleChaptersForRecognition<T>(items: T[], max: number): T[] {
  if (items.length <= max) return items
  const picked: T[] = []
  for (let i = 0; i < max; i += 1) {
    picked.push(items[Math.round((i * (items.length - 1)) / (max - 1))])
  }
  return Array.from(new Set(picked))
}

/**
 * 单章早/中/尾均衡节选（Issue #57）：突破原 800 字头部硬截断，捕获中后段登场人物。
 */
export function extractChapterSnippet(content: string, charLimit: number): string {
  const trimmed = content.trim()
  if (trimmed.length <= charLimit) return trimmed
  const headLen = Math.floor(charLimit * 0.45)
  const midLen = Math.floor(charLimit * 0.3)
  const tailLen = Math.max(120, charLimit - headLen - midLen)
  const midStart = Math.max(headLen, Math.floor((trimmed.length - midLen) / 2))
  const head = trimmed.slice(0, headLen)
  const mid = trimmed.slice(midStart, midStart + midLen)
  const tail = trimmed.slice(-tailLen)
  return `${head}\n…(中段节选)…\n${mid}\n…(尾段节选)…\n${tail}`
}

/**
 * 零 LLM 全书轻量预扫描（Issue #57）：
 * 无论 50 章还是 1000 章，都在送入 LLM 前先扫完 100% 章节，把中后期高频登场人物与章节分布汇总给 LLM 做别名归并。
 */
export function buildLongformCandidateSummary(
  chapters: ReadonlyArray<{ index: number; content: string }>,
  maxCandidates = 40,
): string {
  if (chapters.length === 0) return ""
  const minCh = chapters.length >= 20 ? 2 : 1
  const raw = heuristicRecognizeCharacters({
    chapters: [...chapters],
    minChapters: minCh,
    sourceBook: "",
  })
  const filtered = raw
    .filter((c) => /^[\u4e00-\u9fa5]{2,4}$/.test(c.name))
    .slice(0, maxCandidates)
  if (filtered.length === 0) return ""
  return filtered
    .map((c) => {
      const firstCh = (c.chapterIndices[0] ?? 0) + 1
      const lastCh = (c.chapterIndices[c.chapterIndices.length - 1] ?? 0) + 1
      return `- ${c.name}（约 ${c.appearances} 章，跨度 第${firstCh}–${lastCh}章）`
    })
    .join("\n")
}

export interface LlmRecognizeInput {
  chapters: { index: number; content: string }[]
  llmConfig: LlmConfig
  /** 失败兜底时会用此源书名生成稳定 id */
  sourceBook?: string
  /** 可选章节范围过滤（1-based 闭区间），支持长篇按卷分批精拆 */
  chapterRange?: { start?: number; end?: number }
  /** 可选抽样章数上限（默认 12，最高 36） */
  maxSampleChapters?: number
  signal?: AbortSignal
  /** 测试注入点：跳过真实 HTTP 调用，直接返回字符串。生产环境不传 */
  _llmCall?: (prompt: string) => Promise<string>
}

// ============================================================
// Prompt 模板
// ============================================================
const RECOGNITION_PROMPT = `你是一个中文长篇小说角色分析助手。下面提供：
1) 覆盖目标区间全部章节的零成本启发式候选统计（可能含噪声词，仅供查漏补缺与捕捉中后期反派/核心配角）；
2) 均匀抽样的代表章节早/中/尾三段节选。

# 任务
结合候选统计与章节节选，识别文中**所有重要角色**（主角 + 核心配角 + 中后期关键反派），并把同一角色的简称/绰号/尊称归并到 aliases 中。只输出有具体姓名的人物。**严格忽略**：
- 代词（"他/她/我/我们/他们/你"）
- 副词 / 方位词（"这时/那时/这里/那里/突然/于是"）
- 泛称呼（"皇上/陛下/大人/公子/小姐/姑娘"，没有具体姓名的）
- 描述性短语（"那位老者/街上的路人/某个男子"）
- 对话内容本身（引号里的句子）

# 输出格式
严格返回 JSON 数组，每个角色：
- "name": 角色**全名**（**不要简称**，统一为最完整名。例：输出 "许七安" 而非 "许七"）
- "importanceScore": 0-100 重要度（剧情参与度、戏份跨度与冲突权重）
- "category": "主角" / "配角" / "次要"
- "chapterIndices": 出现的章节索引（0-based 数组）
- "aliases": 别名 / 简称列表（数组，可空）

{{candidateSummary}}# 章节代表节选
{{chapters}}

# 输出
**只返回 JSON 数组**，不要任何其他文字、解释或代码块标记。`

/**
 * 调 LLM 识别角色（主入口）
 * 失败（网络/超时/解析错）时抛 Error，调用方需自行回退到启发式
 */
export async function llmRecognizeCharacters(
  input: LlmRecognizeInput
): Promise<RecognizedCharacter[]> {
  const { chapters, llmConfig, sourceBook = "", chapterRange, maxSampleChapters, signal, _llmCall } = input

  if (chapters.length === 0) return []

  const scopedChapters = chapterRange
    ? chapters.filter((ch) => {
        const chNum = ch.index + 1
        if (chapterRange.start !== undefined && chNum < chapterRange.start) return false
        if (chapterRange.end !== undefined && chNum > chapterRange.end) return false
        return true
      })
    : chapters
  if (scopedChapters.length === 0) return []

  // 1. 构造 prompt：全书零 LLM 候选预扫 + 动态单章早/中/尾三段抽样（防 HTTP 524 同时消除 12×800 盲区）
  const sampleCap = Math.max(
    1,
    Math.min(MAX_CUSTOM_RECOGNITION_CHAPTERS, maxSampleChapters ?? MAX_RECOGNITION_CHAPTERS),
  )
  const sampledChapters = sampleChaptersForRecognition(scopedChapters, sampleCap)
  const perChapterChars = Math.max(800, Math.min(2000, Math.floor(TOTAL_RECOGNITION_SNIPPET_BUDGET / sampledChapters.length)))
  const candidateSummaryRaw = buildLongformCandidateSummary(scopedChapters)
  const candidateSummaryBlock = candidateSummaryRaw
    ? `# 全书预扫描候选人名统计（已覆盖全部 ${scopedChapters.length} 章，含噪声请剔除）\n${candidateSummaryRaw}\n\n`
    : ""
  const chapterText = sampledChapters
    .map((c) => `【第 ${c.index + 1} 章】\n${extractChapterSnippet(c.content, perChapterChars)}`)
    .join("\n\n")
  const prompt = RECOGNITION_PROMPT
    .replace("{{candidateSummary}}", candidateSummaryBlock)
    .replace("{{chapters}}", chapterText)

  // 2. 调 LLM（生产：streamChat 累积 token；测试：注入 _llmCall 直接返回字符串）
  let raw: string
  if (_llmCall) {
    raw = await _llmCall(prompt)
  } else {
    raw = await callLlmForRecognition(llmConfig, prompt, signal)
  }

  // 3. 解析 JSON
  const parsed = parseRecognitionResponse(raw)

  // 4. 转换为 RecognizedCharacter 格式 + 应用识别规则
  const results: RecognizedCharacter[] = []
  for (const p of parsed) {
    const item = p as Record<string, unknown>
    const name = firstString(item, ["name", "characterName", "角色名", "姓名"])
    if (!name) continue
    const trimmed = name.trim()
    if (!trimmed) continue
    const rawChapterIndices = firstArray(item, ["chapterIndices", "chapters", "章节索引", "出现章节"])
    const chapterIndices = rawChapterIndices
      ? rawChapterIndices.filter((i): i is number => typeof i === "number" && Number.isInteger(i) && i >= 0 && i < chapters.length)
      : []
    const rawAliases = firstArray(item, ["aliases", "alias", "别名", "称谓"])
    const importanceScore = firstNumber(item, ["importanceScore", "importance", "score", "重要度", "重要性", "分数"])
    const category = firstValue(item, ["category", "类别", "分类"])
    // 不因缺少 chapterIndices 就丢弃角色：部分模型不会稳定回传章节索引，
    // 但只要给出了角色名就应保留（否则会出现“识别成功却 0 个角色、弹窗不出现”）。
    results.push({
      id: stableCharacterId(trimmed, sourceBook),
      name: trimmed,
      aliases: rawAliases ? rawAliases.filter((a): a is string => typeof a === "string") : [],
      appearances: chapterIndices.length > 0 ? chapterIndices.length : 1,
      chapterIndices: chapterIndices.sort((a, b) => a - b),
      importanceScore: clampScore(importanceScore),
      category: normalizeCategory(category, typeof importanceScore === "number" ? importanceScore : 50),
      sourceBook,
    })
  }

  // 5. 按重要度降序
  return results.sort((a, b) => b.importanceScore - a.importanceScore)
}

// ============================================================
// 内部 helper
// ============================================================
async function callLlmForRecognition(
  llmConfig: LlmConfig,
  prompt: string,
  signal?: AbortSignal
): Promise<string> {
  const messages: ChatMessage[] = [{ role: "user", content: prompt }]
  let response = ""
  let streamError: Error | null = null
  await streamChatManaged(
    llmConfig,
    messages,
    {
      onToken: (text) => {
        response += text
      },
      onDone: () => {},
      onError: (err) => {
        // 不能吞掉错误：否则 429 / 网络失败会被当成“没识别出角色”，
        // 让用户以为是章节没人物，而不是模型调用失败。
        streamError = err
      },
    },
    combineAbortSignals(signal, AbortSignal.timeout(DEFAULT_LLM_REQUEST_TIMEOUT_MS)),
    undefined,
    { source: "CharacterLlmRecognizer" },
  )
  if (streamError) throw streamError
  return response.trim()
}

/**
 * 解析 LLM 返回的 JSON 响应
 * 兼容：纯 JSON 数组 / JSON 数组被包在 markdown ```json ... ``` 中 / 前后有解释文字
 */
function parseRecognitionResponse(raw: string): Array<Record<string, unknown>> {
  if (!raw) return []
  // 尝试提取 JSON 数组 span（PAT-G2 dedup: 共享 @/lib/llm-client
  // extractJsonArraySpan，含 stripCodeFence + 配平提取，比原 indexOf+slice 更稳健）。
  const parsed = parseLlmJsonArray(raw) as Array<Record<string, unknown>> | null
  if (!parsed) {
    throw new Error("LLM 响应中未找到 JSON 数组（jsonrepair 容错后仍失败）")
  }
  // 宽松透传原始字段（含中文别名键），由调用处 firstValue/firstString 等做别名解析
  return parsed.filter((item): item is Record<string, unknown> => item !== null && typeof item === "object")
}

function clampScore(score: unknown): number {
  if (typeof score !== "number" || !Number.isFinite(score)) return 50
  return Math.max(0, Math.min(100, Math.round(score)))
}

function firstValue(item: Record<string, unknown>, keys: string[]): unknown {
  for (const key of keys) {
    if (item[key] !== undefined) return item[key]
  }
  return undefined
}

function firstString(item: Record<string, unknown>, keys: string[]): string | undefined {
  const value = firstValue(item, keys)
  return typeof value === "string" ? value : undefined
}

function firstNumber(item: Record<string, unknown>, keys: string[]): number | undefined {
  const value = firstValue(item, keys)
  if (typeof value === "number") return value
  if (typeof value === "string") {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}

function firstArray(item: Record<string, unknown>, keys: string[]): unknown[] | undefined {
  const value = firstValue(item, keys)
  return Array.isArray(value) ? value : undefined
}

function normalizeCategory(
  category: unknown,
  score: number
): CharacterCategory {
  if (category === "主角" || category === "配角" || category === "次要") {
    return category
  }
  // DEF-063: 类别无效时复用权威 importanceScore 分档阈值（>=70 主角 / >=40 配角 / 其余次要）
  return classifyByScore(score)
}
