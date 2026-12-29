import type { LlmConfig } from "@/types/app-config"
import { readFile } from "@/commands/fs"
import { combineAbortSignals, DEFAULT_LLM_REQUEST_TIMEOUT_MS } from "@/lib/llm-client"
import { streamChatManaged } from "@/lib/llm-stream"
import { logger, toErrorMessage } from "@/lib/utils"
import { getNovelRoleTemperature } from "../tools/model-resolver"

export interface PreviousChapterAnalysis {
  chapterNumber: number
  summary: string
  keyPoints: string[]
  ending: string
  characterStates: string[]
  plotProgress: string
}

const LEADING_FRONTMATTER_RE = /^---\s*\r?\n[\s\S]*?\r?\n---\s*(?:\r?\n|$)/

/** 仅当正文以 YAML frontmatter 开头时剥离头部元数据，避免误切无 frontmatter 章节内的 `---` 场景分隔符。 */
function stripLeadingFrontmatter(content: string): string {
  const normalized = content.replace(/^\uFEFF/, "")
  if (!normalized.startsWith("---")) return content.trim()
  const match = normalized.match(LEADING_FRONTMATTER_RE)
  return match ? normalized.slice(match[0].length).trim() : content.trim()
}

/** 优先读取 `QM/chapters`，不存在时回退读取旧版 `wiki/chapters`。 */
async function readPreviousChapterFile(projectRoot: string, chapterNumber: number): Promise<string | null> {
  const fileName = `chapter-${String(chapterNumber).padStart(3, "0")}.md`
  for (const dir of ["QM/chapters", "wiki/chapters"] as const) {
    try {
      return await readFile(`${projectRoot}/${dir}/${fileName}`)
    } catch {
      // 目标目录缺少该章时继续尝试回退目录
    }
  }
  return null
}

/**
 * 读取并分析前几章的完整内容
 */
export async function analyzePreviousChapters(
  projectPath: string,
  currentChapterNumber: number,
  llmConfig: LlmConfig,
  analysisCount: number = 3,
  signal?: AbortSignal,
  traceRunId?: string,
): Promise<string> {
  if (currentChapterNumber <= 1) return ""

  // 读取前N章的完整内容
  // 各章独立，并行读取正式章节文件。逐章失败不打断其余章节，结果按下标保序。
  const startChapter = Math.max(1, currentChapterNumber - analysisCount)
  const projectRoot = projectPath.replace(/\\/g, "/").replace(/\/+$/, "")
  const chapters = await Promise.all(
    Array.from({ length: currentChapterNumber - startChapter }, async (_, offset) => {
      const i = startChapter + offset
      // 直接读正式章节文件。用 searchWiki("chapter_number:N") 会把查询
      // 切成通用词“chapter”，排序后总是命中第 1 章，前情分析会把旧章当成第 1 章。
      const content = await readPreviousChapterFile(projectRoot, i)
      if (content === null) return null
      return { number: i, content: stripLeadingFrontmatter(content) }
    }),
  )
  const previousChapters = chapters.filter((c): c is { number: number; content: string } => c !== null)

  if (previousChapters.length === 0) return ""

  // 构建分析prompt
  const analysisPrompt = buildPreviousChaptersAnalysisPrompt(previousChapters, currentChapterNumber)

  // 调用LLM分析
  let analysis = ""
  const normalizedTraceRunId = traceRunId?.trim() || undefined

  await streamChatManaged(
    llmConfig,
    [{ role: "user", content: analysisPrompt }],
    {
      onToken: (token) => { analysis += token },
      onDone: () => {},
      onError: (err) => { logger.error("Previous Chapters", "LLM error", { error: toErrorMessage(err) }) },
    },
    combineAbortSignals(signal, AbortSignal.timeout(DEFAULT_LLM_REQUEST_TIMEOUT_MS)),
    {
      temperature: getNovelRoleTemperature("planner"),
      ...(normalizedTraceRunId ? { traceRunId: normalizedTraceRunId } : {}),
    },
    { source: "PreviousChaptersAnalysis" },
  )

  return analysis.trim()
}

function buildPreviousChaptersAnalysisPrompt(
  chapters: Array<{ number: number; content: string }>,
  currentChapterNumber: number,
): string {
  const chaptersText = chapters.map(ch =>
    `## 第${ch.number}章完整正文\n\n${ch.content}`
  ).join("\n\n---\n\n")

  return `你是小说前情分析专家。请仔细阅读并分析以下章节的完整正文，为第${currentChapterNumber}章的写作提供准确的前情上下文。

**分析要求**：
1. **逐章摘要**：用2-3句话总结每一章的核心剧情和关键事件
2. **关键节点提取**：列出重要的剧情转折、冲突、决策和伏笔
3. **最近一章详细分析**（第${currentChapterNumber - 1}章）：
   - 章节结尾：最后发生了什么？人物在做什么？场景在哪里？
   - 人物状态：每个出场人物的当前状态、情绪、处境
   - 剧情推进：本章推进了什么主线/支线？
   - 未解伏笔：有哪些伏笔被提及但未回收？
4. **连贯性要点**：第${currentChapterNumber}章开头必须衔接什么？

**注意**：
- 必须基于实际正文内容，不要脑补
- 保留细节（人物对话、动作、场景描述）
- 关注逻辑链条：因果关系、时间顺序、空间位置

---

${chaptersText}

---

请按照上述4点要求输出分析结果。`
}
