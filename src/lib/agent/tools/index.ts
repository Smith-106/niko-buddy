import type { ToolRegistry } from "../registry"
import type { AgentActivityEvent, AgentToolEvent, Tool } from "../types"
import type { AiWorkflowMode } from "@/lib/agent/workflow-mode"
import { readFile } from "@/commands/fs"
import {
  attachRunDirectoryCache,
  createRunDirectoryCache,
  type RunDirectoryCache,
} from "./read-markdown-resource"
import { createReadChapterTool } from "./read-chapter"
import { createReadOutlineTool } from "./read-outline"
import { createReadMemoryTool } from "./read-memory"
import { createReadDeductionTool } from "./read-deduction"
import { createReadChatHistoryTool } from "./read-chat-history"
import { createReadOutlineHistoryTool } from "./read-outline-history"
import { createSearchChaptersTool } from "./search-chapters"
import { createListChaptersTool } from "./list-chapters"
import { createListOutlinesTool } from "./list-outlines"
import { createListMemoriesTool } from "./list-memories"
import { createListDeductionsTool } from "./list-deductions"
import { createWriteChapterTool } from "./write-chapter"
import { createWriteOutlineNodeTool } from "./write-outline-node"
import { createWriteMemoryTool } from "./write-memory"
import { createApplySkillTool } from "./apply-skill"
  import { createWebSearchTool } from "./web-search"
  import { createReadWebPageTool } from "./read-web-page"
  import { createSummarizeSearchResultsTool } from "./summarize-search-results"
import { createRouteTaskTool } from "./route-task"
import { createLoadContextTool, type LoadContextToolOptions } from "./load-context"
import { createTrimContextTool } from "./trim-context"
import { createRunChapterWorkflowTool, type RunDeepChapterGeneration, type RunChapterWorkflowFallbackContext } from "./run-chapter-workflow"
import { createReviseChapterTool, createScoreChapterTool, type QualityToolDeps } from "./score-chapter"
import type { writeDraft } from "@/lib/novel/chapter"
import type { BuildContextOptions, ContextPack } from "@/lib/novel/context"
import type { DeAiSkillConfig } from "@/lib/novel/de-ai"
import type { TaskRouteResult, StageJournalRuntime } from "@/lib/novel/pipeline"
import type { UserSkill } from "@/lib/novel/skills"
import type { LlmConfig, NovelConfig, SearchApiConfig } from "@/stores/wiki-store"
import { resolveContextPackTokenBudget } from "@/lib/context-budget"

export interface VirtualToolContext {
  userMessage: string
  projectPath: string
  taskRoute?: TaskRouteResult
  contextPack?: ContextPack
  /** ContextPack token budget; resolved from model window when omitted. */
  tokenBudget?: number
  /** Session model context window in tokens. */
  maxContextSize?: number
  /** NEW-3：显式透传给 buildContextPack 的上下文选项。 */
  buildContextOptions?: BuildContextOptions
  /** NEW-3：显式透传给 load_context（contextPackToPrompt + buildContextPack）的小说配置。 */
  novelConfig?: NovelConfig
  /** W2-2：显式透传给 load_context / buildContextPack 的小说模式标记。 */
  novelMode?: boolean
}

export interface ToolFactoryOptions {
  wikiPath: string
  getSkillConfig: () => DeAiSkillConfig | null
  getUserSkills?: () => UserSkill[] | null
  getSearchApiConfig?: () => SearchApiConfig | null
  getChatConversations: () => { id: string; title: string; messages: { role: string; content: string }[] }[]
  getOutlineConversations: () => { id: string; title: string; messages: { role: string; content: string }[] }[]
  virtualToolContext?: VirtualToolContext
  buildContextOptions?: BuildContextOptions
  novelConfig?: NovelConfig
  novelMode?: boolean
  mcpTools?: Tool[]
  draftMode?: boolean
  projectPath?: string
  /** Session model context window in tokens (for trim_context defaults). */
  maxContextSize?: number
  sourceConversationId?: string
  sourceMessageId?: string
  writeDraft?: typeof writeDraft
  enabledToolNames?: string[]
  disabledTools?: string[]
  llmConfig?: LlmConfig
  /** 章节正文专用模型。Agent 调度可使用默认模型，但正文仍必须使用聊天框模型。快速模式主 Agent 直接出稿，会话模型与此相同。 */
  chapterWritingLlmConfig?: LlmConfig
  aiWorkflowMode?: AiWorkflowMode
  runDeepChapterGeneration?: RunDeepChapterGeneration
  /** K-04: 主控场景传 "receipt_only"，草稿回执附带 sha256 供 score_chapter/revise_chapter 按 draftId 读盘。 */
  chapterWorkflowReturnMode?: "full" | "receipt_only"
  /** 质量闭环注入：提供后注册 score_chapter / revise_chapter（否则不注册）。 */
  qualityIteration?: QualityToolDeps
  onToolEvent?: (event: AgentToolEvent) => void
  /** 阶段过程事件（D5=A 通道）：透传给 run_chapter_workflow，缺省不产生任何事件。 */
  onActivityEvent?: (event: AgentActivityEvent) => void
  /** 阶段工件缓存运行时（G3）：缺省 undefined 时不写缓存，chat 路径行为逐字节不变。 */
  stageJournal?: StageJournalRuntime
  getPlanBlueprint?: () => string | undefined
  /**
   * RVF-03：必调兜底与**计划落盘键**的结构化来源。
   *
   * 为什么不只用模型参数：模型 tool_call 的 `chapterNumber` 允许省略，而回读键来自
   * UI 的 `currentChapterNumber`（selectedFile 文件名优先）。两者不一致时
   * `chapter-12.md` 与 `chapter-3.md` 分叉，回读恒 miss 且用户无法诊断。
   */
  getFallbackParams?: () => RunChapterWorkflowFallbackContext
  getSelectedSkillsPrompt?: () => string | undefined
  readTextFile?: (path: string) => Promise<string>
}

function withWriteDirectoryCacheInvalidation(tool: Tool, dirCache: RunDirectoryCache): Tool {
  return {
    ...tool,
    execute: async (params, signal, context) => {
      dirCache.invalidate()
      try {
        return await tool.execute(params, signal, context)
      } finally {
        dirCache.invalidate()
      }
    },
  }
}

function registerVirtualContextTools(
  registry: ToolRegistry,
  options: ToolFactoryOptions,
  shouldRegister: (name: string) => boolean,
): void {
  const vtc = options.virtualToolContext
  if (!vtc) return
  if (shouldRegister("route_task")) registry.register(createRouteTaskTool(vtc.userMessage))
  if (vtc.taskRoute && shouldRegister("load_context")) {
    const explicitMaxContextSize =
      vtc.maxContextSize
      ?? options.maxContextSize
      ?? options.llmConfig?.maxContextSize
    const rawBudget = vtc.tokenBudget
      ?? (explicitMaxContextSize !== undefined
        ? resolveContextPackTokenBudget({ maxContextSize: explicitMaxContextSize })
        : 6000)
    const tokenBudget = Number.isFinite(rawBudget) && rawBudget > 0
      ? Math.min(rawBudget, 8000)
      : 6000
    const resolvedNovelConfig = vtc.novelConfig ?? options.novelConfig
    const resolvedNovelMode = vtc.novelMode ?? options.novelMode
    const explicitBuildContextOptions = vtc.buildContextOptions ?? options.buildContextOptions
    const mergedBuildContextOptions: BuildContextOptions | undefined =
      explicitBuildContextOptions || resolvedNovelConfig || resolvedNovelMode !== undefined
        ? {
            ...(options.llmConfig ? { llmConfig: options.llmConfig } : {}),
            ...(resolvedNovelConfig ? { novelConfig: resolvedNovelConfig } : {}),
            ...(resolvedNovelMode !== undefined ? { novelMode: resolvedNovelMode } : {}),
            ...explicitBuildContextOptions,
          }
        : undefined
    const loadContextOptions: LoadContextToolOptions = {
      tokenBudget,
      ...(mergedBuildContextOptions ? { buildContextOptions: mergedBuildContextOptions } : {}),
      ...(resolvedNovelConfig ? { novelConfig: resolvedNovelConfig } : {}),
    }
    registry.register(
      createLoadContextTool(vtc.projectPath, vtc.userMessage, vtc.taskRoute, loadContextOptions),
    )
  }
  if (vtc.contextPack && shouldRegister("trim_context")) {
    const tokenBudget = vtc.tokenBudget
      ?? resolveContextPackTokenBudget({
        maxContextSize: vtc.maxContextSize
          ?? options.maxContextSize
          ?? options.llmConfig?.maxContextSize,
      })
    registry.register(createTrimContextTool(vtc.contextPack, tokenBudget))
  }
}

export function registerAllBuiltInTools(registry: ToolRegistry, options: ToolFactoryOptions): void {
  const chaptersDir = `${options.wikiPath}/chapters`
  const memoryDir = `${options.wikiPath}/memory`
  const outlinesDir = `${options.wikiPath}/outlines`
  const simDir = `${options.wikiPath}/../.niko-buddy/simulations`
  const disabledTools = new Set(options.disabledTools ?? [])
  const enabledToolNames = options.enabledToolNames ? new Set(options.enabledToolNames) : null
  const shouldRegister = (name: string) =>
    !disabledTools.has(name) && (!enabledToolNames || enabledToolNames.has(name))

  // 单次运行级目录缓存：跨 read_* / list_* / search_chapters 共享，任意写入工具触发后立即失效。
  const dirCache = createRunDirectoryCache()
  const runReadTextFile = attachRunDirectoryCache(
    options.readTextFile ?? readFile,
    dirCache,
    options.readTextFile === undefined,
  )

  if (shouldRegister("read_chapter")) registry.register(createReadChapterTool(chaptersDir, runReadTextFile))
  if (shouldRegister("read_outline")) registry.register(createReadOutlineTool(outlinesDir, runReadTextFile))
  if (shouldRegister("read_memory")) registry.register(createReadMemoryTool(memoryDir, runReadTextFile))
  if (shouldRegister("read_deduction")) registry.register(createReadDeductionTool(simDir, runReadTextFile))
  if (shouldRegister("read_chat_history")) registry.register(createReadChatHistoryTool(options.getChatConversations()))
  if (shouldRegister("read_outline_history")) registry.register(createReadOutlineHistoryTool(options.getOutlineConversations()))
  if (shouldRegister("search_chapters")) registry.register(createSearchChaptersTool(chaptersDir, runReadTextFile))
  if (shouldRegister("list_chapters")) registry.register(createListChaptersTool(chaptersDir, dirCache.listDirectory))
  if (shouldRegister("list_outlines")) {
    registry.register(
      createListOutlinesTool(outlinesDir, {
        readTextFile: runReadTextFile,
        getDefaultChapterNumber: () => options.virtualToolContext?.taskRoute?.chapterNumber,
      }),
    )
  }
  if (shouldRegister("list_memories")) registry.register(createListMemoriesTool(memoryDir, dirCache.listDirectory))
  if (shouldRegister("list_deductions")) registry.register(createListDeductionsTool(simDir, dirCache.listDirectory))
  if (shouldRegister("write_chapter")) {
    registry.register(
      withWriteDirectoryCacheInvalidation(
        createWriteChapterTool(chaptersDir, {
          draftMode: options.draftMode,
          projectPath: options.projectPath,
          sourceConversationId: options.sourceConversationId,
          sourceMessageId: options.sourceMessageId,
        }),
        dirCache,
      ),
    )
  }
  if (shouldRegister("write_outline_node")) {
    registry.register(
      withWriteDirectoryCacheInvalidation(
        createWriteOutlineNodeTool(outlinesDir, { projectPath: options.projectPath }),
        dirCache,
      ),
    )
  }
  if (shouldRegister("write_memory")) {
    registry.register(
      withWriteDirectoryCacheInvalidation(
        createWriteMemoryTool(memoryDir, { projectPath: options.projectPath }),
        dirCache,
      ),
    )
  }
  if (shouldRegister("apply_skill")) registry.register(createApplySkillTool(options.getSkillConfig, options.getUserSkills))
  if (shouldRegister("web_search")) registry.register(createWebSearchTool(options.getSearchApiConfig))
  if (shouldRegister("read_web_page")) registry.register(createReadWebPageTool())
  if (shouldRegister("summarize_search_results")) registry.register(createSummarizeSearchResultsTool())
  if (
    shouldRegister("run_chapter_workflow") &&
    options.projectPath &&
    (options.chapterWritingLlmConfig || options.llmConfig) &&
    options.aiWorkflowMode &&
    options.runDeepChapterGeneration
  ) {
    registry.register(
      withWriteDirectoryCacheInvalidation(
        createRunChapterWorkflowTool({
          projectPath: options.projectPath,
          llmConfig: options.chapterWritingLlmConfig || options.llmConfig!,
          aiWorkflowMode: options.aiWorkflowMode,
          runDeepChapterGeneration: options.runDeepChapterGeneration,
          draftMode: options.draftMode,
          ...(options.chapterWorkflowReturnMode ? { returnMode: options.chapterWorkflowReturnMode } : {}),
          sourceConversationId:
            !options.sourceConversationId || options.sourceConversationId === "main-control:write_chapter"
              ? "main-control:run_chapter_workflow"
              : options.sourceConversationId,
          sourceMessageId: options.sourceMessageId,
          writeDraft: options.writeDraft,
          onToolEvent: options.onToolEvent,
          onActivityEvent: options.onActivityEvent,
          stageJournal: options.stageJournal,
          getPlanBlueprint: options.getPlanBlueprint,
          getFallbackParams: options.getFallbackParams,
          getSelectedSkillsPrompt: options.getSelectedSkillsPrompt,
          ...(options.novelConfig ? { getNovelConfig: () => options.novelConfig! } : {}),
        }),
        dirCache,
      ),
    )
  }

  if (options.qualityIteration) {
    if (shouldRegister("score_chapter")) {
      registry.register(createScoreChapterTool(options.qualityIteration))
    }
    if (shouldRegister("revise_chapter")) {
      registry.register(createReviseChapterTool(options.qualityIteration))
    }
  }
  for (const tool of options.mcpTools ?? []) {
    if (!shouldRegister(tool.name)) continue
    registry.register(
      tool.category === "write" || tool.name.startsWith("write_")
        ? withWriteDirectoryCacheInvalidation(tool, dirCache)
        : tool,
    )
  }

  registerVirtualContextTools(registry, options, shouldRegister)
}
