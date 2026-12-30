import { createDirectory, fileExists, listDirectory, readFile } from "@/commands/fs"
import {
  appendOutlineTaskExtraPrompt,
  resolveOutlinePlannerLlmConfig,
  syncOutlineModelAfterWrite,
  writeOutlineFileAtomic,
} from "./outline-generation-sync"
import { combineAbortSignals, DEFAULT_LLM_REQUEST_TIMEOUT_MS } from "@/lib/llm-client"
import { streamChatManaged } from "@/lib/llm-stream"
import { getOutputLanguage, buildLanguageDirective } from "@/lib/output-language"
import { getFileName, normalizePath } from "@/lib/path-utils"
import { getUniqueOutlinePath } from "./outline-path"
import { buildPromptCacheKey } from "@/lib/prompt-cache-key"
import { refreshProjectState } from "@/lib/project-refresh"
import i18n from "@/i18n"
import type { ChatMessage } from "@/lib/llm-providers"
import { PROMPTS } from "@/lib/novel/skills/prompt-templates"
import type { LlmConfig, NovelConfig } from "@/types/app-config"
import { getImportProgressStorePort, getOutlineGenerationStorePort, getWikiStorePort, type NovelWikiStatePort } from "../host-port"

import { ingestOutline } from "../chapter/chapter-ingest"
import { formatOutlineQualityReport } from "./outline-quality-check"
import { buildThrillChapterOutlinePromptBlock } from "./outline-thrill-checkpoints"
import { normalizeMarkdownBody } from "../kernel/normalize-markdown-body"
import { buildContextPack, type ContextPack } from "../context/context-engine"
import { loadWorkflowConfig, type WorkflowTemplateOverrides } from "../control-plane/workflow-config-store"
import {
  loadPromptOverridesStore,
  renderPromptWithVariables,
  type PromptOverridesStore,
} from "../skills/prompt-overrides-store"
import { toErrorMessage, logger } from "@/lib/utils"

export type OutlineSectionGenerationKey =
  | "chapterOutlines"
  | "characterBriefs"
  | "organizationsOutline"
  | "powerSystem"
  | "foreshadowingPlan"
  | "locationsOutline"

export interface OutlineSectionGenerationConfig {
  key: OutlineSectionGenerationKey
  title: string
  englishTitle: string
  englishFileName: string
  requestHint: string
}

export interface OutlineRefinementResult {
  primaryPath: string | null
  sections: Partial<Record<OutlineSectionGenerationKey, string>>
  writtenPaths: string[]
}

export type OutlineRefinementWriteMode =
  | "replaceDefault"
  | "appendCurrent"
  | "newFileAndAddToList"

export interface OutlineRefinementWriteOptions {
  mode?: OutlineRefinementWriteMode
  targetPath?: string | null
}

export const OUTLINE_SECTION_GENERATION_CONFIGS: OutlineSectionGenerationConfig[] = [
  {
    key: "chapterOutlines",
    title: "章节细纲",
    englishTitle: "Chapter Outlines",
    englishFileName: "chapter-outlines.md",
    requestHint: "按章纲审核表逐章写。每一章都要有这些标题：基础信息、上层依据、本章目标、核心事件、场景顺序、结构节点、章首钩子、爽点设计、章尾钩子、执行约束、人物状态、伏笔与追踪、待写回设定、写作约束、AI写作提示。基础信息要写时间锚点、章内时间跨度、与上章时间差。核心事件至少 6 条，每条写事件内容、事件作用、涉及人物、因果关系、必须写出的细节。场景顺序写 2 到 4 个场景，每个场景写场景地点、出场人物、场景目标、冲突点、关键动作、关键对白、情绪变化、必须出现的信息、禁止偏离。结构节点写 CBN、CPNs、CEN。人物状态写主角状态、关键配角状态、反派/阻力方状态、人物关系变化、本章后人物认知变化。伏笔与追踪写本章投放伏笔、本章回收伏笔、本章延后处理；没有新伏笔就写本章无新增伏笔。写作约束写必须遵守、不允许改变、不允许出现。AI写作提示写严格遵循本章章纲，不得自行改写。",
  },
  {
    key: "characterBriefs",
    title: "人物小传",
    englishTitle: "Character Briefs",
    englishFileName: "character-briefs.md",
    requestHint: "根据已有大纲和项目记忆，整理主要人物的小传、动机、弧线、关系网络与当前状态。",
  },
  {
    key: "organizationsOutline",
    title: "组织势力设定",
    englishTitle: "Faction Notes",
    englishFileName: "organizations.md",
    requestHint: "根据已有大纲和项目记忆，补完组织、势力、阵营目标、关系、冲突与剧情作用。",
  },
  {
    key: "powerSystem",
    title: "金手指与能力体系",
    englishTitle: "Power System",
    englishFileName: "power-system.md",
    requestHint: "根据已有大纲和项目记忆，整理金手指、能力体系、规则、限制、代价与剧情作用。",
  },
  {
    key: "foreshadowingPlan",
    title: "伏笔计划",
    englishTitle: "Foreshadowing Plan",
    englishFileName: "foreshadowing-plan.md",
    requestHint: "根据已有大纲和项目记忆，整理伏笔的埋设、推进、回收节奏与对应章节节点。用表格：| ID | 内容 | 优先级 | 预计回收时机 |，预计回收时机必须是具体章节。",
  },
  {
    key: "locationsOutline",
    title: "地点设定",
    englishTitle: "Location Notes",
    englishFileName: "locations.md",
    requestHint: "根据已有大纲和项目记忆，整理重要地点、地点规则、所属势力与剧情作用。",
  },
]

function shouldUseEnglishOutlineNames(): boolean {
  return getOutputLanguage() === "English"
}

function getOutlineSectionTitle(config: OutlineSectionGenerationConfig): string {
  return shouldUseEnglishOutlineNames() ? config.englishTitle : config.title
}

function getOutlineSectionFileName(config: OutlineSectionGenerationConfig): string {
  return shouldUseEnglishOutlineNames() ? config.englishFileName : `${config.title}.md`
}

function getStoryOutlineFileName(): string {
  return shouldUseEnglishOutlineNames() ? "story-outline.md" : "总大纲.md"
}

function outlinePageMarkdown(title: string, content: string, genre?: string): string {
  // 55 号设计 W1-1: genre frontmatter 为展示性派生写入 (非运行时真源, 真源 = NovelConfig)。
  // 缺省 undefined → 不写行, 与现状逐字节一致。
  const genreLine = genre && genre.trim() ? `genre: "${genre.trim().replace(/"/g, '\\"')}"` : null
  return [
    "---",
    "type: outline",
    `title: "${title.replace(/"/g, '\\"')}"`,
    ...(genreLine ? [genreLine] : []),
    "---",
    "",
    `# ${title}`,
    "",
    content.trim(),
    "",
  ].join("\n")
}

function appendContextSection(sections: string[], title: string, content: string | string[]) {
  const text = Array.isArray(content) ? content.filter(Boolean).join("\n") : content.trim()
  if (!text) return
  sections.push(`## ${title}\n${text}`)
}

function formatOutlineRefinementContext(pack: ContextPack): string {
  const sections: string[] = []
  appendContextSection(sections, "已有大纲", pack.outline)
  appendContextSection(sections, "最近剧情摘要", pack.recentSummaries)
  appendContextSection(sections, "人物状态变化", pack.characterStates)
  appendContextSection(sections, "角色认知", pack.cognitionStates)
  appendContextSection(sections, "伏笔状态", pack.foreshadowingStates)
  appendContextSection(sections, "时间线", pack.timeline)
  appendContextSection(sections, "相关设定", pack.relatedSettings)
  appendContextSection(sections, "正史规则", pack.canonRules)
  appendContextSection(sections, "关联检索", pack.searchResults)
  appendContextSection(sections, "图谱关联检索", pack.graphSearchResults)
  return sections.join("\n\n").slice(0, 20000)
}

function formatOutlineGenerationContext(pack: ContextPack): string {
  const sections: string[] = []
  appendContextSection(sections, "已有故事记忆与项目资料", pack.soulDoc)
  appendContextSection(sections, "已有大纲与故事骨架", pack.outline)
  appendContextSection(sections, "最近剧情记忆", pack.recentSummaries)
  appendContextSection(sections, "人物状态与关系", pack.characterStates)
  appendContextSection(sections, "角色认知与信息差", pack.cognitionStates)
  appendContextSection(sections, "伏笔与未回收线索", pack.foreshadowingStates)
  appendContextSection(sections, "时间线与剧情节点", pack.timeline)
  appendContextSection(sections, "设定与地点组织", pack.relatedSettings)
  appendContextSection(sections, "正史规则", pack.canonRules)
  appendContextSection(sections, "剧情记忆与卡片故事", pack.searchResults)
  appendContextSection(sections, "图谱关联", pack.graphSearchResults)
  return sections.join("\n\n").slice(0, 20000)
}

function appendWorkflowTemplateOverridesToPrompt(
  basePrompt: string,
  overrides: WorkflowTemplateOverrides,
): string {
  const parts: string[] = []
  if (overrides.volumeExtraInstructions) {
    parts.push(`- 卷纲附加规则：${overrides.volumeExtraInstructions}`)
  }
  if (overrides.chapterExtraInstructions) {
    parts.push(`- 章纲附加规则：${overrides.chapterExtraInstructions}`)
  }
  if (overrides.customVolumeSections && overrides.customVolumeSections.length > 0) {
    parts.push(`- 卷纲自定义字段：${overrides.customVolumeSections.join("、")}`)
  }
  if (overrides.customChapterSections && overrides.customChapterSections.length > 0) {
    parts.push(`- 章纲自定义章节：${overrides.customChapterSections.join("、")}`)
  }
  if (parts.length === 0) return basePrompt
  return `${basePrompt}\n\n## 工作流大纲模板定制要求\n${parts.join("\n")}`
}

export async function buildOutlineGenerationPrompt(
  projectPath: string,
  genre: string,
  scale: string,
  premise: string,
): Promise<string> {
  const [pack, workflowConfig, promptOverrides] = await Promise.all([
    safeBuildOutlineContextPack(projectPath, `生成大纲 ${premise || genre}`),
    loadWorkflowConfig(projectPath),
    loadPromptOverridesStore(projectPath),
  ])
  const formattedContext = formatOutlineGenerationContext(pack)
  const outlineOverride = promptOverrides.overrides.outlineGeneration
  const basePrompt = outlineOverride
    ? renderPromptWithVariables(outlineOverride.template, {
        genre,
        scale,
        premise,
        context:
          formattedContext ||
          "暂无可用的剧情记忆、卡片故事或设定，请基于本次大纲提示词先生成初始版大纲。",
        languageDirective: buildLanguageDirective(premise),
      })
    : PROMPTS.outlineGeneration(
        genre,
        scale,
        premise,
        formattedContext,
      )
  const promptWithWorkflow = appendWorkflowTemplateOverridesToPrompt(basePrompt, workflowConfig.templateOverrides)
  return appendOutlineTaskExtraPrompt(promptWithWorkflow)
}

export async function hasOutlineForRefinement(projectPath: string): Promise<boolean> {
  try {
    const pp = normalizePath(projectPath)
    const tree = await listDirectory(`${pp}/wiki/outlines`)
    const flattenFiles = (nodes: typeof tree): typeof tree => {
      const files: typeof tree = []
      for (const node of nodes) {
        if (node.is_dir && node.children) files.push(...flattenFiles(node.children))
        else if (!node.is_dir && node.name.endsWith(".md")) files.push(node)
      }
      return files
    }
    return flattenFiles(tree).length > 0
  } catch (err) {
    // ISS-20260709-025 PAT-IM2: 记诊断，控制流不变（判空失败按无大纲处理）。
    logger.warn("Outline Generation", "check outlines existence failed, degrade to false (non-fatal)", { error: toErrorMessage(err) })
    return false
  }
}

export async function buildOutlineRefinementContext(
  projectPath: string,
  userRequest: string,
): Promise<{ context: string; hasOutline: boolean }> {
  const pack = await safeBuildOutlineContextPack(projectPath, userRequest)
  return {
    context: formatOutlineRefinementContext(pack),
    hasOutline: Boolean(pack.outline.trim()),
  }
}

function emptyOutlineContextPack(task: string): ContextPack {
  return {
    task,
    chapterGoal: "",
    outline: "",
    recentSummaries: [],
    previousChapterEnding: "",
    characterStates: "",
    soulDoc: "",
    characterAuras: "",
    cognitionStates: "",
    foreshadowingStates: "",
    timeline: "",
    relatedSettings: "",
    canonRules: "",
    writingStyle: "",
    searchResults: "",
    graphSearchResults: "",
    mustDo: "",
    mustAvoid: "",
    nextChapterAdvice: "",
    revisionDirectives: "",
  }
}

async function safeBuildOutlineContextPack(projectPath: string, task: string): Promise<ContextPack> {
  try {
    return await buildContextPack(projectPath, task)
  } catch (err) {
    // ISS-20260709-025 PAT-IM2: 记诊断，控制流不变（降级空包）。
    logger.warn("Outline Generation", "build context pack failed, degrade to empty (non-fatal)", { error: toErrorMessage(err) })
    return emptyOutlineContextPack(task)
  }
}

function buildSectionRefinementPrompt(
  context: string,
  config: OutlineSectionGenerationConfig,
  userRequest: string,
  promptOverrides?: PromptOverridesStore,
): string {
  const sectionTitle = getOutlineSectionTitle(config)
  const sectionHints = [
    `本次只生成：${sectionTitle}`,
    config.requestHint,
    // 大纲层 thril 改造：章节细纲额外要求爽点节拍/能动/章尾钩，与软门检查点同口径。
    ...(config.key === "chapterOutlines" ? ["", buildThrillChapterOutlinePromptBlock()] : []),
  ].join("\n")
  const normalizedContext =
    context || "当前暂无可读取的项目记忆，请仅基于已有大纲与本次要求进行细化。"
  const normalizedRequest =
    userRequest.trim() || "未额外指定，请基于已有大纲与项目记忆完成细化。"
  const refinementOverride = promptOverrides?.overrides.outlineRefinementGeneration
  if (refinementOverride) {
    return appendOutlineTaskExtraPrompt(
      renderPromptWithVariables(refinementOverride.template, {
        outlineContext: normalizedContext,
        sectionHints,
        userRequest: normalizedRequest,
        sectionTitle,
        sectionKey: config.key,
        languageDirective: buildLanguageDirective(userRequest || context),
      }),
    )
  }
  return appendOutlineTaskExtraPrompt(
    [
      "请基于已有大纲和项目记忆，生成指定类型的小说设定文件。",
      "",
      "硬性约束：",
      "1. 已有大纲、人物状态、角色认知、伏笔状态、时间线、正史规则和项目记忆都是最高优先级，不得推翻。",
      "2. 本次用户要求只能用于补充、聚焦和完善，不得改写既定主线和核心设定。",
      "3. 如果信息不足，只能做最小必要补完，且必须与现有设定兼容。",
      "4. 只输出正文 Markdown，不要输出 JSON、代码块、解释、前言或额外说明。",
      "",
      "已有大纲与项目记忆：",
      normalizedContext,
      "",
      "本次细化重点：",
      normalizedRequest,
      "",
      sectionHints,
    ].join("\n"),
  )
}

async function streamOutlineSectionContent(
  llmConfig: LlmConfig,
  context: string,
  config: OutlineSectionGenerationConfig,
  userRequest: string,
  signal?: AbortSignal,
  promptCacheKey?: string,
  promptOverrides?: PromptOverridesStore,
): Promise<string> {
  let content = ""
  let streamError: Error | null = null

  const plannerConfig = resolveOutlinePlannerLlmConfig(llmConfig)
  await streamChatManaged(
    plannerConfig,
    [{ role: "user", content: buildSectionRefinementPrompt(context, config, userRequest, promptOverrides) }],
    {
      onToken: (token) => {
        content += token
      },
      onDone: () => {},
      onError: (err) => {
        streamError = err
      },
    },
    combineAbortSignals(signal, AbortSignal.timeout(DEFAULT_LLM_REQUEST_TIMEOUT_MS)),
    promptCacheKey ? { promptCacheKey } : undefined,
    { source: "OutlineGeneration" },
  )

  if (streamError) throw streamError
  return content.trim()
}

async function writeOutlineSectionFile(
  projectPath: string,
  outlinesDir: string,
  config: OutlineSectionGenerationConfig,
  sectionContent: string,
  options: OutlineRefinementWriteOptions = {},
): Promise<string | null> {
  if (!sectionContent.trim()) return null
  const sectionTitle = getOutlineSectionTitle(config)
  const fileName = getOutlineSectionFileName(config)

  if (options.mode === "appendCurrent" && options.targetPath) {
    const targetPath = normalizePath(options.targetPath)
    let existing = ""
    try {
      existing = await readFile(targetPath)
    } catch (err) {
      // ISS-20260709-025 PAT-IM2: append 读取已有大纲失败记诊断，控制流不变（降级空串后写入）。
      logger.warn("Outline Generation", "read target outline before append failed, degrade to empty (non-fatal)", {
        path: targetPath,
        error: toErrorMessage(err),
      })
    }
    // 55 号设计 W2-1: append 模式追加的分节内容同样过 body-only 规范化
    const normalizedSection = normalizeMarkdownBody(sectionContent)
    const appended = [
      existing.trimEnd(),
      "",
      "---",
      "",
      `## ${sectionTitle}`,
      "",
      normalizedSection.trim(),
      "",
    ].filter((part, index) => index > 0 || part).join("\n")
    await writeOutlineFileAtomic(targetPath, appended)
    return targetPath
  }

  const outlinePath = options.mode === "newFileAndAddToList"
    ? await getUniqueOutlinePath(outlinesDir, fileName)
    : `${outlinesDir}/${fileName}`
  // 55 号设计 W2-1 (54② 收尾): 大纲线写盘前 body-only 规范化 (frontmatter 原样保留)。
  const normalized = normalizeMarkdownBody(sectionContent)
  await writeOutlineFileAtomic(outlinePath, outlinePageMarkdown(sectionTitle, normalized))
  if (options.mode === "newFileAndAddToList") {
    await addOutlineFileToSourceList(projectPath, outlinePath)
  }
  return outlinePath
}

export async function generateOutlineRefinementSectionFile(
  projectPath: string,
  llmConfig: LlmConfig,
  userRequest: string,
  sectionKey: OutlineSectionGenerationKey,
  writeOptions: OutlineRefinementWriteOptions = {},
  signal?: AbortSignal,
): Promise<string> {
  const pp = normalizePath(projectPath)
  const config = OUTLINE_SECTION_GENERATION_CONFIGS.find((item) => item.key === sectionKey)
  if (!config) {
    throw new Error("未知的大纲生成类型")
  }

  const [{ context, hasOutline }, promptOverrides] = await Promise.all([
    buildOutlineRefinementContext(pp, userRequest),
    loadPromptOverridesStore(pp),
  ])
  if (!hasOutline) {
    throw new Error(i18n.t("novel.outlineGenerator.refineMissingOutline"))
  }

  const outlinesDir = `${pp}/wiki/outlines`
  await createDirectory(outlinesDir)
  const sectionContent = await streamOutlineSectionContent(
    llmConfig,
    context,
    config,
    userRequest,
    signal,
    buildPromptCacheKey({ projectPath: pp, scope: "outline_refine" }),
    promptOverrides,
  )
  const outlinePath = await writeOutlineSectionFile(pp, outlinesDir, config, sectionContent, writeOptions)
  if (!outlinePath) {
    throw new Error(i18n.t("novel.outlineGenerator.refineEmpty"))
  }
  return outlinePath
}

export async function generateOutlineRefinementFiles(
  projectPath: string,
  llmConfig: LlmConfig,
  userRequest: string,
  writeOptions: OutlineRefinementWriteOptions = {},
  signal?: AbortSignal,
): Promise<OutlineRefinementResult> {
  const pp = normalizePath(projectPath)
  const [{ context, hasOutline }, promptOverrides] = await Promise.all([
    buildOutlineRefinementContext(pp, userRequest),
    loadPromptOverridesStore(pp),
  ])
  if (!hasOutline) {
    throw new Error(i18n.t("novel.outlineGenerator.refineMissingOutline"))
  }

  const outlinesDir = `${pp}/wiki/outlines`
  await createDirectory(outlinesDir)

  const sections: Partial<Record<OutlineSectionGenerationKey, string>> = {}
  const writtenPaths: string[] = []
  let primaryPath: string | null = null

  for (const config of OUTLINE_SECTION_GENERATION_CONFIGS) {
    if (signal?.aborted) {
      throw new Error("细化生成已取消")
    }
    const sectionContent = await streamOutlineSectionContent(
      llmConfig,
      context,
      config,
      userRequest,
      signal,
      buildPromptCacheKey({ projectPath: pp, scope: "outline_refine" }),
      promptOverrides,
    )
    sections[config.key] = sectionContent
    const outlinePath = await writeOutlineSectionFile(pp, outlinesDir, config, sectionContent, writeOptions)
    if (!outlinePath) continue
    writtenPaths.push(outlinePath)

    if (config.key === "chapterOutlines") {
      primaryPath = outlinePath
    } else if (!primaryPath) {
      primaryPath = outlinePath
    }
  }

  if (writtenPaths.length === 0) {
    throw new Error(i18n.t("novel.outlineGenerator.refineEmpty"))
  }

  return {
    primaryPath,
    sections,
    writtenPaths,
  }
}

export async function generateOutlineFile(
  projectPath: string,
  llmConfig: LlmConfig,
  prompt: string,
  signal?: AbortSignal,
): Promise<{ outlinePath: string; content: string }> {
  let content = ""
  let streamError: Error | null = null

  const messages: ChatMessage[] = [{ role: "user", content: prompt }]

  const pp = normalizePath(projectPath)
  const plannerConfig = resolveOutlinePlannerLlmConfig(llmConfig)
  await streamChatManaged(plannerConfig, messages, {
    onToken: (token) => {
      content += token
    },
    onDone: () => {},
    onError: (err) => {
      streamError = err
    },
  }, combineAbortSignals(signal, AbortSignal.timeout(DEFAULT_LLM_REQUEST_TIMEOUT_MS)), {
    promptCacheKey: buildPromptCacheKey({ projectPath: pp, scope: "outline_generate" }),
  }, { source: "OutlineGeneration" })

  if (streamError) {
    throw streamError
  }
  if (!content.trim()) {
    throw new Error("大纲生成未返回有效内容，已中止写盘以避免覆盖正式大纲。")
  }
  const outlinesDir = `${pp}/wiki/outlines`
  await createDirectory(outlinesDir)
  const outlineTitle = shouldUseEnglishOutlineNames() ? "Story Outline" : "总大纲"
  // 55 号设计 W2-1: 总大纲主路径同样过 body-only 规范化 (frontmatter 逐字节保留)
  const fullContent = normalizeMarkdownBody(outlinePageMarkdown(outlineTitle, content))
  const outlinePath = `${outlinesDir}/${getStoryOutlineFileName()}`
  await writeOutlineFileAtomic(outlinePath, fullContent)
  await syncOutlineModelAfterWrite(pp, fullContent)
  return { outlinePath, content }
}

export interface OutlineGenerationTaskOptions {
  multiAgent?: boolean
}

function appendOutlineQuality(message: string, content: string, kind: "volume" | "chapter"): string {
  if (!content.trim()) return message
  return `${message}\n${formatOutlineQualityReport(content, kind)}`
}

async function readWrittenOutline(outlinePath: string): Promise<string> {
  try {
    const written = await readFile(outlinePath)
    return typeof written === "string" ? written : ""
  } catch (err) {
    // ISS-20260709-025 PAT-IM2: 记诊断，控制流不变。
    logger.warn("Outline Generation", "read written outline failed, degrade to empty (non-fatal)", { path: outlinePath, error: toErrorMessage(err) })
    return ""
  }
}

export async function runOutlineGenerationTask(
  taskId: string,
  llmConfig: LlmConfig,
  options?: OutlineGenerationTaskOptions,
): Promise<void> {
  const task = getOutlineGenerationStorePort().getState().tasks.find((item) => item.id === taskId)
  if (!task) return

  const abortController = new AbortController()
  const progressTaskId = getImportProgressStorePort().getState().startTask({
    projectPath: task.projectPath,
    kind: "outline_generation",
    total: 100,
    currentTitle: "生成大纲",
    message: "正在生成大纲",
    abortController,
  })

  try {
    const generated = options?.multiAgent
      ? await generateOutlineFileMultiAgent(task.projectPath, llmConfig, task.prompt, abortController.signal)
      : await generateOutlineFile(task.projectPath, llmConfig, task.prompt, abortController.signal)
    await refreshProjectState(task.projectPath)
    getOutlineGenerationStorePort().getState().updateTask(taskId, {
      status: "generated",
      outlinePath: generated.outlinePath,
      message: appendOutlineQuality(i18n.t("novel.outlineGenerator.generatedNotification"), generated.content, "volume"),
      error: null,
    })
    getImportProgressStorePort().getState().finishTask(progressTaskId, "done", {
      completed: 100,
      total: 100,
      currentTitle: "",
      message: "大纲生成完成",
    })
  } catch (err) {
    const cancelled = abortController.signal.aborted
    const message = cancelled ? "已取消大纲生成" : toErrorMessage(err)
    getOutlineGenerationStorePort().getState().updateTask(taskId, {
      status: "error",
      error: cancelled ? null : message,
      message,
    })
    getImportProgressStorePort().getState().finishTask(progressTaskId, cancelled ? "cancelled" : "error", {
      completed: 0,
      total: 100,
      currentTitle: "",
      message: cancelled ? "已取消大纲生成" : `大纲生成失败: ${message}`,
    })
  }
}

export async function runOutlineRefinementTask(taskId: string, llmConfig: LlmConfig): Promise<void> {
  const task = getOutlineGenerationStorePort().getState().tasks.find((item) => item.id === taskId)
  if (!task) return

  const abortController = new AbortController()
  const progressTaskId = getImportProgressStorePort().getState().startTask({
    projectPath: task.projectPath,
    kind: "outline_refinement",
    total: 100,
    currentTitle: task.displayTitle || "细化生成",
    message: "正在细化生成大纲",
    abortController,
  })

  try {
    let outlinePath: string
    if (task.selectedSectionKey) {
      outlinePath = await generateOutlineRefinementSectionFile(
        task.projectPath,
        llmConfig,
        task.userRequest,
        task.selectedSectionKey as OutlineSectionGenerationKey,
        {
          mode: (task.writeMode as OutlineRefinementWriteMode | null) ?? undefined,
          targetPath: task.targetPath,
        },
        abortController.signal,
      )
    } else {
      const result = await generateOutlineRefinementFiles(
        task.projectPath,
        llmConfig,
        task.userRequest,
        {
          mode: (task.writeMode as OutlineRefinementWriteMode | null) ?? undefined,
          targetPath: task.targetPath,
        },
        abortController.signal,
      )
      /* v8 ignore next -- defensive guard: refine pipeline without primary outline path */
      if (!result.primaryPath) {
        throw new Error(i18n.t("novel.outlineGenerator.refineEmpty"))
      }
      outlinePath = result.primaryPath
    }

    await refreshProjectState(task.projectPath)
    const baseMessage = task.selectedSectionKey && task.displayTitle
      ? i18n.t("novel.outlineGenerator.sectionGenerated", { title: task.displayTitle })
      : i18n.t("novel.outlineGenerator.refineGenerated")
    const qualityKind = task.selectedSectionKey === "chapterOutlines" || !task.selectedSectionKey
      ? "chapter" as const
      : null
    getOutlineGenerationStorePort().getState().updateTask(taskId, {
      status: "generated",
      outlinePath,
      message: qualityKind ? appendOutlineQuality(baseMessage, await readWrittenOutline(outlinePath), qualityKind) : baseMessage,
      error: null,
    })
    getImportProgressStorePort().getState().finishTask(progressTaskId, "done", {
      completed: 100,
      total: 100,
      currentTitle: "",
      message: task.displayTitle ? `${task.displayTitle} 细化完成` : "细化生成完成",
    })
  } catch (err) {
    const cancelled = abortController.signal.aborted
    const message = cancelled ? "已取消细化生成" : toErrorMessage(err)
    getOutlineGenerationStorePort().getState().updateTask(taskId, {
      status: "error",
      error: cancelled ? null : message,
      message,
    })
    getImportProgressStorePort().getState().finishTask(progressTaskId, cancelled ? "cancelled" : "error", {
      completed: 0,
      total: 100,
      currentTitle: "",
      message: cancelled ? "已取消细化生成" : `细化生成失败: ${message}`,
    })
  }
}

export async function openGeneratedOutline(
  taskId: string,
  /**
   * ISS-20260709-023 (DC-7) 渐进式 DI: UI navigation action 注入。缺省回退
   * useWikiStore.getState() 保持向后兼容。逐步消除 lib 层对 useWikiStore
   * 的直接耦合。
   */
  navActions?: {
    setActiveView: NovelWikiStatePort["setActiveView"]
    setSelectedFile: NovelWikiStatePort["setSelectedFile"]
    setFileContent: NovelWikiStatePort["setFileContent"]
  },
): Promise<void> {
  const task = getOutlineGenerationStorePort().getState().tasks.find((item) => item.id === taskId)
  if (!task?.outlinePath) return
  const content = await readFile(task.outlinePath)
  const setActiveView = navActions?.setActiveView ?? ((v) => getWikiStorePort().getState().setActiveView(v))
  const setSelectedFile = navActions?.setSelectedFile ?? ((p) => getWikiStorePort().getState().setSelectedFile(p))
  const setFileContent = navActions?.setFileContent ?? ((c) => getWikiStorePort().getState().setFileContent(c))
  setActiveView("sources")
  setSelectedFile(task.outlinePath)
  setFileContent(content)
  getOutlineGenerationStorePort().getState().updateTask(taskId, {
    status: "generated",
    message: i18n.t("novel.outlineGenerator.openedNotification"),
  })
}

async function getUniqueSourceListPath(projectPath: string, fileName: string): Promise<string> {
  const sourcesDir = `${normalizePath(projectPath)}/raw/sources`
  const firstPath = `${sourcesDir}/${fileName}`
  if (!(await fileExists(firstPath))) return firstPath

  const extensionIndex = fileName.lastIndexOf(".")
  const stem = extensionIndex > 0 ? fileName.slice(0, extensionIndex) : fileName
  const extension = extensionIndex > 0 ? fileName.slice(extensionIndex) : ""
  for (let index = 2; index <= 99; index += 1) {
    const candidate = `${sourcesDir}/${stem}-${index}${extension}`
    if (!(await fileExists(candidate))) return candidate
  }
  return `${sourcesDir}/${stem}-${Date.now()}${extension}`
}

export async function addOutlineFileToSourceList(projectPath: string, outlinePath: string): Promise<string> {
  const pp = normalizePath(projectPath)
  const normalizedOutlinePath = normalizePath(outlinePath)
  const sourcesDir = `${pp}/raw/sources`
  await createDirectory(sourcesDir)

  const content = await readFile(normalizedOutlinePath)
  const targetPath = await getUniqueSourceListPath(pp, getFileName(normalizedOutlinePath))
  await writeOutlineFileAtomic(targetPath, content)

  await refreshProjectState(projectPath)
  return targetPath
}

export async function addOutlineTaskToSourceList(taskId: string): Promise<string | null> {
  const task = getOutlineGenerationStorePort().getState().tasks.find((item) => item.id === taskId)
  if (!task?.outlinePath) return null
  return addOutlineFileToSourceList(task.projectPath, task.outlinePath)
}

export function createOutlineIngestTask(projectPath: string, outlinePath: string): string {
  return getOutlineGenerationStorePort().getState().createTask({
    projectPath: normalizePath(projectPath),
    kind: "ingest",
    outlinePath: normalizePath(outlinePath),
    status: "ingesting",
    message: i18n.t("novel.outlineGenerator.ingestingNotification"),
    error: null,
  })
}

export function startOutlineIngestTask(projectPath: string, outlinePath: string): string {
  const taskId = createOutlineIngestTask(projectPath, outlinePath)
  void runOutlineIngestTask(taskId)
  return taskId
}

function collectOutlineMarkdownPaths(
  nodes: Array<{ path: string; name: string; is_dir: boolean; children?: Array<{ path: string; name: string; is_dir: boolean; children?: unknown[] }> }>,
): string[] {
  const paths: string[] = []
  for (const node of nodes) {
    if (node.is_dir && node.children) {
      paths.push(...collectOutlineMarkdownPaths(node.children as Array<{ path: string; name: string; is_dir: boolean; children?: Array<{ path: string; name: string; is_dir: boolean; children?: unknown[] }> }>))
      continue
    }
    if (!node.is_dir && node.name.endsWith(".md")) {
      paths.push(normalizePath(node.path))
    }
  }
  return paths
}

export async function runBulkOutlineIngest(projectPath: string): Promise<{
  total: number
  succeeded: number
  failed: number
}> {
  const pp = normalizePath(projectPath)
  let outlinePaths: string[] = []

  try {
    const tree = await listDirectory(`${pp}/wiki/outlines`)
    outlinePaths = collectOutlineMarkdownPaths(tree as Array<{ path: string; name: string; is_dir: boolean; children?: Array<{ path: string; name: string; is_dir: boolean; children?: unknown[] }> }>)
      .sort((a, b) => a.localeCompare(b, "zh-CN"))
  } catch (err) {
    // ISS-20260709-025 PAT-IM2: 记诊断，控制流不变（列目录失败按空批量处理）。
    logger.warn("Outline Generation", "bulk ingest list failed, degrade to empty batch (non-fatal)", { error: toErrorMessage(err) })
    return { total: 0, succeeded: 0, failed: 0 }
  }

  let succeeded = 0
  let failed = 0

  for (const outlinePath of outlinePaths) {
    const taskId = createOutlineIngestTask(pp, outlinePath)
    const outcome = await runOutlineIngestTask(taskId)
    if (outcome.ok) succeeded += 1
    else failed += 1
  }

  // ISS-20260712-REL-1: outline-import 失败汇总收敛 — 批量结果统一记一行（脱敏计数，不含原文）。
  logger.warn("Outline Generation", "bulk outline ingest summary", { total: outlinePaths.length, succeeded, failed })

  return {
    total: outlinePaths.length,
    succeeded,
    failed,
  }
}

export interface RunOutlineIngestTaskOptions {
  signal?: AbortSignal
  reuseParentTask?: boolean
}

export interface RunOutlineIngestTaskResult {
  ok: boolean
  cancelled: boolean
}

export async function runOutlineIngestTask(
  taskId: string,
  options?: RunOutlineIngestTaskOptions,
): Promise<RunOutlineIngestTaskResult> {
  const task = getOutlineGenerationStorePort().getState().tasks.find((item) => item.id === taskId)
  if (!task?.outlinePath) {
    return { ok: false, cancelled: Boolean(options?.signal?.aborted) }
  }

  const outlineFileName = task.outlinePath.split("/").pop()?.replace(".md", "") || "大纲"
  const abortController = new AbortController()
  const externalSignal = options?.signal
  const onExternalAbort = () => abortController.abort()
  if (externalSignal) {
    if (externalSignal.aborted) abortController.abort()
    else externalSignal.addEventListener("abort", onExternalAbort, { once: true })
  }
  const reuseParentTask = Boolean(options?.reuseParentTask)
  const progressTaskId = reuseParentTask
    ? null
    : getImportProgressStorePort().getState().startTask({
      projectPath: task.projectPath,
      kind: "outline",
      total: 1,
      currentTitle: outlineFileName,
      message: "正在提取大纲记忆",
      abortController,
    })

  const isAborted = () => abortController.signal.aborted || Boolean(externalSignal?.aborted)
  const finishAsCancelled = (): RunOutlineIngestTaskResult => {
    getOutlineGenerationStorePort().getState().updateTask(taskId, {
      status: "error",
      message: "已取消大纲记忆提取",
      error: null,
    })
    if (progressTaskId) {
      getImportProgressStorePort().getState().finishTask(progressTaskId, "cancelled", {
        completed: 0,
        total: 1,
        currentTitle: "",
        message: `${outlineFileName} 已取消`,
      })
    }
    return { ok: false, cancelled: true }
  }

  try {
    if (isAborted()) {
      return finishAsCancelled()
    }
    getOutlineGenerationStorePort().getState().updateTask(taskId, {
      status: "ingesting",
      message: i18n.t("novel.outlineGenerator.ingestingNotification"),
      error: null,
    })
    const snapshot = await ingestOutline(task.projectPath, task.outlinePath, abortController.signal)
    if (isAborted()) {
      return finishAsCancelled()
    }
    if (snapshot) {
      await refreshProjectState(task.projectPath)
    }
    getOutlineGenerationStorePort().getState().updateTask(taskId, {
      status: snapshot ? "done" : "error",
      message: snapshot
        ? i18n.t("novel.outlineGenerator.ingestSuccessNotification")
        : i18n.t("novel.outlineGenerator.ingestFailedNotification"),
      error: snapshot ? null : i18n.t("novel.outlineGenerator.ingestFailedNotification"),
    })
    if (progressTaskId) {
      getImportProgressStorePort().getState().finishTask(progressTaskId, snapshot ? "done" : "error", {
        completed: snapshot ? 1 : 0,
        total: 1,
        currentTitle: "",
        message: snapshot ? `${outlineFileName} 提取完成` : `${outlineFileName} 提取失败`,
      })
    }
    return { ok: Boolean(snapshot), cancelled: false }
  } catch (err) {
    if (isAborted()) {
      return finishAsCancelled()
    }
    const message = toErrorMessage(err)
    getOutlineGenerationStorePort().getState().updateTask(taskId, {
      status: "error",
      message,
      error: message,
    })
    if (progressTaskId) {
      getImportProgressStorePort().getState().finishTask(progressTaskId, "error", {
        completed: 0,
        total: 1,
        currentTitle: "",
        message: `${outlineFileName} 提取失败`,
      })
    }
    return { ok: false, cancelled: false }
  } finally {
    externalSignal?.removeEventListener("abort", onExternalAbort)
  }
}

function createEmptyOutlineContextPack(task: string): ContextPack {
  return {
    ...emptyOutlineContextPack(task),
    recentChapterContents: [],
  }
}

/**
 * 多智能体协作生成大纲文件：规划子智能体 → 并行执行 → 合并 → 写盘。
 * 规划失败或子智能体全部失败时自动回退单智能体（fallback 语义）。
 */
export interface GenerateOutlineMultiAgentOptions {
  /** 上游显式传入的小说配置；未提供时回退读取 wikiStore.novelConfig */
  novelConfig?: NovelConfig
  /** 是否跳过落盘（供 autonomous-incubator 校验后统一原子写盘，避免双写冲突）；默认 false */
  skipWrite?: boolean
}

export async function generateOutlineFileMultiAgent(
  projectPath: string,
  llmConfig: LlmConfig,
  prompt: string,
  signal?: AbortSignal,
  options?: GenerateOutlineMultiAgentOptions,
): Promise<{ outlinePath: string; content: string }> {
  const { planOutlineSubAgents } = await import("./outline-multi-agent-orchestrator")
  const { runOutlineMultiAgentGeneration } = await import("./outline-multi-agent-adapter")
  const wikiState = getWikiStorePort().getState()
  const effectiveNovelConfig = options?.novelConfig ?? wikiState.novelConfig

  // MCP 会话消费：仅在显式开启 enableUserMcpTools 时加载并构建工具，并在完成后统一 dispose 关闭子进程
  let mcpTools = undefined as import("@/lib/mcp/agent-consumer").McpToolLike[] | undefined
  let disposeMcp: (() => Promise<void>) | undefined
  if (effectiveNovelConfig?.enableUserMcpTools === true) {
    const { buildMcpAgentTools, loadEffectiveMcpConfig, resolveDiscoveredMcpTools } = await import("@/lib/mcp/agent-consumer")
    try {
      const effectiveMcpConfig = await loadEffectiveMcpConfig(wikiState.mcpConfig, projectPath)
      const built = buildMcpAgentTools(effectiveMcpConfig, { projectPath })
      disposeMcp = built.dispose
      const resolvedTools = await resolveDiscoveredMcpTools(built)
      if (resolvedTools.length > 0) mcpTools = resolvedTools
    } catch (err) {
      // ISS-20260709-025 PAT-IM2: 记诊断，控制流不变（无 MCP 工具继续生成）。
      logger.warn("Outline Generation", "mcp tools build failed, continue without tools (non-fatal)", { error: toErrorMessage(err) })
      mcpTools = undefined
    }
  }

  try {
    // SkillHub：仅装载已启用技能（严格过滤 disabledSkillIds），并优先响应 novelConfig.taskSkillNames.outline
    const { loadUserSkillConfig, resolveEnabledWritingSkills } = await import("../skills/user-skill-store")
    const { resolveTaskSkillNames } = await import("../pipeline/task-customization")
    const { resolveSkillReference } = await import("../skills/skill-route-registry")
    const skillNames: string[] = []
    let resolvedSkills: import("../skills/skill-library").UserSkill[] = []
    try {
      const userSkills = await loadUserSkillConfig(projectPath)
      const enabledSkills = resolveEnabledWritingSkills(userSkills)
      const configuredOutlineSkills = resolveTaskSkillNames(
        effectiveNovelConfig,
        "outline",
      )
      if (configuredOutlineSkills.length > 0) {
        const matchedConfigured: import("../skills/skill-library").UserSkill[] = []
        const seenIds = new Set<string>()
        for (const ref of configuredOutlineSkills) {
          const matched =
            enabledSkills.find((skill) => skill.id === ref || skill.name === ref)
            ?? resolveSkillReference(enabledSkills, { id: ref })
            ?? resolveSkillReference(enabledSkills, { name: ref })
          if (matched && !seenIds.has(matched.id)) {
            seenIds.add(matched.id)
            matchedConfigured.push(matched)
          }
        }
        resolvedSkills = matchedConfigured.length > 0 ? matchedConfigured : enabledSkills
      } else {
        resolvedSkills = enabledSkills
      }
      skillNames.push(...resolvedSkills.map((skill) => skill.id))
    } catch (err) {
      // 技能装载失败不阻断大纲生成
      // ISS-20260709-025 PAT-IM2: 记诊断，控制流不变。
      logger.warn("Outline Generation", "skill load failed, continue without skills (non-fatal)", { error: toErrorMessage(err) })
    }
    const plan = planOutlineSubAgents({ taskPrompt: prompt, preferredSkillNames: skillNames })

    let contextPack: ContextPack
    if (projectPath.trim()) {
      try {
        contextPack = await buildContextPack(projectPath, prompt, undefined, {
          llmConfig,
          novelMode: true,
        })
      } catch (err) {
        logger.warn(
          "Outline Generation",
          "multi-agent buildContextPack failed, fallback to empty pack (non-fatal)",
          { error: toErrorMessage(err) },
        )
        contextPack = createEmptyOutlineContextPack(prompt)
      }
    } else {
      logger.warn(
        "Outline Generation",
        "multi-agent projectPath is empty, fallback to empty contextPack (non-fatal)",
      )
      contextPack = createEmptyOutlineContextPack(prompt)
    }

    const plannerLlmConfig = resolveOutlinePlannerLlmConfig(llmConfig, effectiveNovelConfig)
    const effectivePrompt = appendOutlineTaskExtraPrompt(prompt, effectiveNovelConfig)
    const result = await runOutlineMultiAgentGeneration({
      llmConfig: plannerLlmConfig,
      userRequest: effectivePrompt,
      contextPack,
      plan,
      signal,
      mcpTools,
      resolvedSkills,
    })
    const content = result.finalText.trim()
    const pp = normalizePath(projectPath)
    const outlinesDir = `${pp}/wiki/outlines`
    const outlinePath = `${outlinesDir}/${getStoryOutlineFileName()}`
    if (!content) {
      throw new Error("多智能体大纲未返回有效内容，已中止写盘以避免覆盖正式大纲。")
    }

    if (!options?.skipWrite) {
      await createDirectory(outlinesDir)
      const outlineTitle = shouldUseEnglishOutlineNames() ? "Story Outline" : "总大纲"
      // 55 号设计 W2-1: 多智能体总大纲路径同样过 body-only 规范化
      const fullContent = normalizeMarkdownBody(outlinePageMarkdown(outlineTitle, content))
      await writeOutlineFileAtomic(outlinePath, fullContent)
      await syncOutlineModelAfterWrite(pp, fullContent)
    }
    return { outlinePath, content }
  } finally {
    if (disposeMcp) {
      try {
        await disposeMcp()
      } catch (err) {
        logger.warn("OutlineGeneration", "dispose MCP consumer failed", { error: toErrorMessage(err) })
      }
    }
  }
}
