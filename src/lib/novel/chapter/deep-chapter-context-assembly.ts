/**
 * deep-chapter-context-assembly.ts — 深章阶段1-3 上下文装配与生成（纯搬迁，零逻辑变更）
 *
 * 从 deep-chapter-generation.ts 抽出（P1 巨文件拆分，swarm ts-bloat-20261017 裁决）。
 * 含：contextPack 装配（失败降级空 pack）、场景拆解/任务书/初稿生成阶段、
 * 智能 skill、大纲注入、社区摘要注入、Track B pre_write hooks、cachePrefix。
 */
import {
  readFile,
} from "@/commands/fs"
import {
  normalizePath,
} from "@/lib/path-utils"
import { buildPoolBCacheKey } from "@/lib/prompt-cache-key"
import {
  formatStageThinking,
} from "./chapter-utils"
import {
  computeCheckpointDigestOf,
} from "../pipeline/checkpoint-digest"
import { renderCanonRulesBaseForStablePrefix, type ContextPack } from "../context/context-engine"
import { formatPrepareWriteSidecarsPrompt, runPrepareWriteSidecars } from "../context/prepare-write-sidecar-runner"
import {
  buildDeepChapterBriefPrompt,
  buildDeepChapterDraftPrompt,
  buildDeepChapterExpansionPrompt,
  buildStableContextPrefix,
  fitStagePromptToWindow,
} from "./deep-chapter-prompts"
import type {
  ChapterLengthSpec,
} from "./deep-chapter-prompts"
import {
  appendPlanningBlockToTaskBrief,
  appendStructurePlanToTaskBrief,
  buildDraftRecoveryPrompt,
  buildFallbackTaskBrief,
  buildTaskBriefRepairPrompt,
  isMetaDraftContent,
  shouldRepairTaskBrief,
  shouldUseDeterministicTaskBriefFallback,
  taskBriefHasLiteraryContract,
  taskBriefHasPlanningBlock,
  taskBriefHasStructurePlan,
  appendLiteraryContractToTaskBrief,
  validateLiteraryContract,
} from "./deep-chapter-task-brief"
import { extractLiteraryContractFromOutlineChapter } from "../de-ai/literary-contract"
import { flattenOutlineChapters } from "../planning/outline-model"
import {
  assertNotAborted,
  countChapterChars,
  formatContextThinking,
} from "./deep-chapter-utils"
import {
  appendStageMetric,
} from "../novel-session-status"
import {
  runNovelSkillHooks,
} from "../skills/novel-skill-hooks"
import {
  persistSceneBreakdownDraft,
  runSceneBreakdown,
} from "./scene-breakdown"
import type {
  Scene,
  SceneBreakdownResult,
} from "./scene-breakdown"
// ISS-20260713-009：resume 重试语义（仅已完成才跳过，否则重试失败 scene）。
import { checkpointStageAtLeast } from "./deep-chapter-runtime-support"
import {
  computeInstructionDigest,
  resolveStageOutput,
} from "../pipeline/stage-output-journal"
import {
  resolveTaskExtraPrompt,
} from "../pipeline/task-customization"
import { getNovelRoleTemperature } from "../tools/model-resolver"
import type {
  WatchdogState,
} from "../kernel/watchdog"
import {
  loadUserMemoryForProject,
} from "@/lib/user-memory/session"
import {
  UserMemoryStore,
} from "@/lib/user-memory/types"
import { loadPromptOverridesStore } from "../skills/prompt-overrides-store"
import { logger, toErrorMessage } from "@/lib/utils"
import type { LlmConfig, NovelConfig } from "@/types/app-config"
import type {
  DeepChapterGenerationCallbacks,
  DeepChapterGenerationDeps,
  DeepChapterGenerationInput,
  DeepChapterGenerationResumeCheckpoint,
} from "./deep-chapter-generation"
import {
  MAX_TASK_BRIEF_REPAIR_ATTEMPTS,
  USER_ABORT_MESSAGE,
  collectModelText,
  createResumeCheckpoint,
  hasCheckpointDraft,
  hasCheckpointTaskBrief,
  resolveStructurePlanForResidual,
  safeBuildChapterContextPack,
} from "./deep-chapter-runtime-support"

/** #204.10：深章两级 Prompt Cache 断点契约（BP1 跨章稳定大纲/正典/风格，BP2 单章动态上下文）。 */
export interface LayeredChapterCacheBreakpoints {
  /** BP1：跨章稳定前缀（作品总纲 + 正典规则基线 + 运行时稳定技能），跨章高命中。 */
  readonly bp1StablePrefix: string
  /** BP2：单章动态前缀（BP1 + 前情分析/ContextPack/社区摘要），单章多阶段复用。 */
  readonly bp2DynamicPrefix: string
}

/** #204.10：构造深章分层缓存断点（BP1 稳定大纲/正典 vs BP2 当章动态上下文）。 */
function buildLayeredChapterCacheBreakpoints(
  outlinePrompt: string,
  contextPrompt: string,
): LayeredChapterCacheBreakpoints {
  const bp1StablePrefix = outlinePrompt.trim() ? buildStableContextPrefix(outlinePrompt, "") : ""
  const bp2DynamicPrefix = buildStableContextPrefix(outlinePrompt, contextPrompt)
  return { bp1StablePrefix, bp2DynamicPrefix }
}

// 阶段1：上下文装配（contextPack + 智能skill + 大纲提取 + 社区摘要 + 分层 cachePrefix）
// 返回阶段产出的全部上下文对象；customDeAiSkill 经返回值回传给编排器。
interface AssembledContext {
  contextPack: ContextPack
  customDeAiSkill: string | null
  userMemoryStore: UserMemoryStore | null
  outlinePrompt: string
  communitySummaryInjection: string
  contextPrompt: string
  cachePrefix: string
  /** #204.10：显式区分 BP1 跨章稳定前缀与 BP2 当章动态前缀，供缓存命中率优化与审计。 */
  cacheBreakpoints: LayeredChapterCacheBreakpoints
  canonPoolText: string
}

/**
 * 阶段2（任务书）的输出预留 token：任务书是短工件（几百到一两千字），
 * 按 4k 预留已足够，且不超过单章输出上限（取二者较小值）。
 */
const TASK_BRIEF_RESERVED_OUTPUT_TOKENS = 4096

/** 阶段入口预算预估的结果：直接可喂给 prompt builder 与 collectModelText。 */
interface StagePromptBudget {
  contextPrompt: string
  planBlueprint?: string
  planMaxChars: number
  cachePrefix: string | undefined
}

/**
 * RV-04：阶段入口前置预算预估（阶段2 / 阶段3 共用）。
 *
 * 为什么必须在阶段入口做：`llm-client` 的 input-limit 重试对深章**无效** ——
 * 每阶段是单条 user 消息，`trimChatMessagesToBudget` 的 Pass1/2/3 全部跳过
 * 最后一条（`canDrop` 排除 last）→ 裁剪是 no-op → body 相同 → `onError`；
 * 而阶段2/3 无 try/catch → 整次生成硬失败、无 partial 降级。
 * 所以只能在这里先把输入压到窗口内，顺序固定：先 contextPrompt、再计划。
 *
 * 未超窗时 `outcome.contextPrompt` / `planBlueprint` 与入参逐字节相同，
 * `planMaxChars` 仍为 20000 上限（零行为变更）。
 */
function applyStagePromptBudget(params: {
  stageLabel: string
  llmConfig: LlmConfig
  outlinePrompt: string
  contextPrompt: string
  planBlueprint?: string
  taskBrief?: string
  reservedOutputTokens?: number
  cachePrefix: string | undefined
  callbacks: DeepChapterGenerationCallbacks
}): StagePromptBudget {
  const windowTokens =
    typeof params.llmConfig?.maxContextSize === "number"
    && Number.isFinite(params.llmConfig.maxContextSize)
    && params.llmConfig.maxContextSize > 0
      ? params.llmConfig.maxContextSize
      : 0
  const outcome = fitStagePromptToWindow({
    windowTokens,
    reservedOutputTokens: params.reservedOutputTokens,
    outlinePrompt: params.outlinePrompt,
    contextPrompt: params.contextPrompt,
    planBlueprint: params.planBlueprint,
    taskBrief: params.taskBrief,
  })
  // 被压掉了什么必须让人看得见（onThinking 即活动事件）：不能默默降级。
  if (outcome.notes.length > 0) {
    params.callbacks.onThinking?.(formatStageThinking(params.stageLabel, outcome.notes.join("\n")))
  }
  // #204.10：压缩后动态上下文已发生抖动，若存在跨章稳定 BP1（outlinePrompt），
  // 优先将缓存断点锚定在 BP1 避免为一次性压缩块支付 1.25× 缓存写入溢价；
  // 若无 BP1 再回退按压缩后文本重建 BP2；未压缩时保持原 cachePrefix。
  const layered = buildLayeredChapterCacheBreakpoints(params.outlinePrompt, outcome.contextPrompt)
  const cachePrefix = outcome.contextCompressed
    ? (layered.bp1StablePrefix || layered.bp2DynamicPrefix)
    : params.cachePrefix
  return {
    contextPrompt: outcome.contextPrompt,
    planBlueprint: outcome.planBlueprint,
    planMaxChars: outcome.planMaxChars,
    cachePrefix,
  }
}

async function buildOutlinePromptPrefix(
  input: DeepChapterGenerationInput,
  contextPack: ContextPack,
  stableCanonPrefix: string,
): Promise<{
  outlinePrompt: string
  effectiveContextBudget: number
  tierBudgets: Record<string, number>
}> {
  const baseOutlinePrompt = contextPack.outline
    ? [
        "# ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━",
        "# 【强制遵守】作品完整大纲",
        "# ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━",
        "",
        "**重要：以下是本作品的完整大纲，这是强制性要求。**",
        "你必须严格遵守大纲中的情节发展、角色行为、关键事件、故事走向。",
        "大纲内容必须完整体现在生成的章节中，不可偏离。",
        "",
        contextPack.outline,
        "",
        "# ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━",
        "",
      ].join("\n")
    : ""

  const {
    resolveRuntimeSkillsForStage,
    computeEffectiveContextTokenBudget,
    DEFAULT_TIERED_SECTION_CHAR_BUDGETS,
  } = await import("../skills/runtime-skill-resolver")
  const resolvedWritingSkills = await resolveRuntimeSkillsForStage({
    projectPath: input.projectPath,
    stage: "writing",
    novelConfig: input.novelConfig,
    requestText: input.userRequest,
    windowTokens: input.llmConfig.maxContextSize,
    pack: contextPack,
  })
  contextPack.runtimeDiagnostics = {
    ...(input.novelConfig.activeCraftPresetId ? { activeCraftPresetId: input.novelConfig.activeCraftPresetId } : {}),
    bookRulesActive: Boolean(
      contextPack.canonRulesBase?.includes("## 书籍治理规则")
      || contextPack.canonRulesBase?.includes("【书籍治理规则】")
      || contextPack.canonRules?.includes("## 书籍治理规则")
      || contextPack.canonRules?.includes("【书籍治理规则】"),
    ),
    runtimeSkills: {
      loadedNames: resolvedWritingSkills.skills.map((s) => s.name),
      missingNames: resolvedWritingSkills.missingNames,
      truncatedNames: resolvedWritingSkills.truncatedNames,
      droppedNames: resolvedWritingSkills.droppedNames,
      usedTokens: resolvedWritingSkills.usedTokens,
      budgetTokens: resolvedWritingSkills.budgetTokens,
    },
  }
  const resolvedSkillsText = resolvedWritingSkills.renderedText.trim()
  const callerSkillsPrompt = input.skillsPrompt?.trim() || ""
  const extraSkillsPrompt =
    callerSkillsPrompt && !resolvedSkillsText.includes(callerSkillsPrompt)
      ? callerSkillsPrompt
      : ""
  const outlinePrompt = [
    baseOutlinePrompt,
    stableCanonPrefix,
    resolvedWritingSkills.renderedText,
    extraSkillsPrompt,
  ].filter(Boolean).join("\n\n")
  const effectiveContextBudget = computeEffectiveContextTokenBudget(
    input.novelConfig,
    input.llmConfig,
    resolvedWritingSkills.usedTokens,
    32000,
  )
  return {
    outlinePrompt,
    effectiveContextBudget,
    tierBudgets: DEFAULT_TIERED_SECTION_CHAR_BUDGETS,
  }
}

async function loadOptionalPromptEnrichments(
  input: DeepChapterGenerationInput,
  signal: AbortSignal | undefined,
  traceRunId?: string,
): Promise<{
  communitySummaryInjection: string
  skillHookFragments: string
  dismantlingDirectives: string[]
}> {
  let communitySummaryInjection = ""
  try {
    const { generateCommunitySummariesForChapter } = await import("../memory/community-summary")
    communitySummaryInjection = await generateCommunitySummariesForChapter(
      input.projectPath,
      input.userRequest,
      input.chapterNumber,
      input.llmConfig,
      3,
      input.novelConfig,
      { signal, traceRunId },
    )
  } catch (err) {
    logger.warn("Deep Chapter", "社区摘要生成失败（非阻断）", { error: toErrorMessage(err) })
  }

  let skillHookFragments = ""
  try {
    const hookCtx = await runNovelSkillHooks("pre_write_prompt", {
      projectPath: input.projectPath,
      chapterNumber: input.chapterNumber,
      ...(input.workflowConfig !== undefined ? { workflowConfig: input.workflowConfig } : {}),
    })
    if (hookCtx.bag.promptFragments.length > 0) {
      skillHookFragments = ["## Track B skill hooks (pre_write_prompt · soft)", ...hookCtx.bag.promptFragments].join("\n")
    }
  } catch (err) {
    logger.warn("Deep Chapter", "pre_write skill hooks soft-failed", {
      error: toErrorMessage(err),
    })
  }

  let sidecarRadarFragments = ""
  try {
    const sidecarRes = await runPrepareWriteSidecars(input.projectPath, input.chapterNumber ?? 1)
    sidecarRadarFragments = formatPrepareWriteSidecarsPrompt(sidecarRes)
  } catch (err) {
    logger.warn("Deep Chapter", "prepare-write sidecars soft-failed", { error: toErrorMessage(err) })
  }
  const mergedHooks = [skillHookFragments, sidecarRadarFragments].filter(Boolean).join("\n\n")

  const dismantlingDirectives: string[] = []
  for (const candidate of [input.dismantlingStructureDirective, input.dismantlingReferenceDirective]) {
    const trimmed = candidate ? candidate.trim() : ""
    if (trimmed && !dismantlingDirectives.includes(trimmed)) {
      dismantlingDirectives.push(trimmed)
    }
  }
  return { communitySummaryInjection, skillHookFragments: mergedHooks, dismantlingDirectives }
}

export async function assembleContext(
  deps: DeepChapterGenerationDeps,
  input: DeepChapterGenerationInput,
  callbacks: DeepChapterGenerationCallbacks,
  resumeCheckpoint: DeepChapterGenerationResumeCheckpoint | undefined,
  signal: AbortSignal | undefined,
  previousChaptersAnalysis: string,
  loadSmartDeAiSkill: (projectPath: string, userRequest: string, contextPack: ContextPack) => Promise<string | null>,
  traceRunId?: string,
): Promise<AssembledContext> {
  const contextPack = await safeBuildChapterContextPack(
    deps,
    input.projectPath,
    input.userRequest,
    input.chapterNumber,
    {
      buildOptions: {
        novelConfig: input.novelConfig,
        llmConfig: input.llmConfig,
        novelMode: true,
      },
      onThinking: (msg) => callbacks.onThinking?.(formatStageThinking("阶段1：上下文装配降级告警", msg)),
    },
  )
  assertNotAborted(signal, USER_ABORT_MESSAGE)

  const customDeAiSkill = await loadSmartDeAiSkill(input.projectPath, input.userRequest, contextPack)
  const userMemoryStore = await loadUserMemoryForProject(input.projectPath)
  const stableCanonPrefix = renderCanonRulesBaseForStablePrefix(contextPack)

  const { outlinePrompt, effectiveContextBudget, tierBudgets } = await buildOutlinePromptPrefix(
    input,
    contextPack,
    stableCanonPrefix,
  )
  const { communitySummaryInjection, skillHookFragments, dismantlingDirectives } =
    await loadOptionalPromptEnrichments(input, signal, traceRunId)

  const contextPrompt = [
    previousChaptersAnalysis ? `## 前情分析\n\n${previousChaptersAnalysis}` : "",
    deps.contextPackToPrompt(contextPack, effectiveContextBudget, {
      excludeOutline: true,
      ...(stableCanonPrefix ? { excludeCanonRulesBase: true } : {}),
      layeredRecall: "default",
      sectionCharBudget: 4000,
      sectionCharBudgets: tierBudgets,
      hardInjectEnabled: input.novelConfig.hardInjectEnabled ?? input.novelConfig.retrieval?.hardInjectEnabled,
      temporalFactsEnabled: input.novelConfig.temporalFactsEnabled ?? input.novelConfig.retrieval?.temporalFactsEnabled,
    }),
    communitySummaryInjection ? `## 相关社区摘要\n\n${communitySummaryInjection}` : "",
    skillHookFragments,
    ...dismantlingDirectives,
  ].filter(Boolean).join("\n\n")

  const cacheBreakpoints = buildLayeredChapterCacheBreakpoints(outlinePrompt, contextPrompt)
  const cachePrefix = cacheBreakpoints.bp2DynamicPrefix

  if (!resumeCheckpoint) {
    callbacks.onThinking?.(formatContextThinking(input, contextPack))
    await callbacks.onCheckpoint?.(createResumeCheckpoint(input, "after_context"))
  }
  assertNotAborted(signal, USER_ABORT_MESSAGE)

  return { contextPack, customDeAiSkill, userMemoryStore, outlinePrompt, communitySummaryInjection, contextPrompt, cachePrefix, cacheBreakpoints, canonPoolText: stableCanonPrefix }
}

// 阶段1.5：Scene Breakdown（ADR-30 / EPIC-002 / TASK-012）。
/** 场景拆解重试上限（含首次）：失败 scene 最多补试一次，非阻断。 */
export const SCENE_BREAKDOWN_MAX_ATTEMPTS = 2

/** resume 已完成判定：checkpoint 阶段已达 after_scene_breakdown 即视为已拆解。 */
export function isSceneBreakdownCheckpointComplete(
  checkpoint: DeepChapterGenerationResumeCheckpoint | undefined,
): boolean {
  return checkpointStageAtLeast(checkpoint, "after_scene_breakdown")
}

/** R2-W06：把阶段1.5场景拆解结果格式化为可注入任务书与初稿阶段的结构化提示片段。 */
export function formatSceneBreakdownForPrompt(result: SceneBreakdownResult | null | undefined): string {
  if (!result || !Array.isArray(result.scenes) || result.scenes.length === 0) {
    return ""
  }
  const lines: string[] = [
    "## 阶段1.5：场景拆解蓝图",
    "请严格按以下连续场景推进本章叙事与张力变化：",
  ]
  for (const [index, scene] of result.scenes.entries()) {
    lines.push("", `### 场景 ${index + 1}：${scene.sceneTitle || scene.sceneId}`)
    if (scene.location) lines.push(`- 地点：${scene.location}`)
    if (scene.characters.length > 0) lines.push(`- 出场角色：${scene.characters.join("、")}`)
    if (scene.goal) lines.push(`- 场景目标：${scene.goal}`)
    if (scene.tension) lines.push(`- 冲突张力：${scene.tension}`)
    if (scene.beat) lines.push(`- 叙事节拍：${scene.beat}`)
  }
  return lines.join("\n")
}

async function readPendingSceneBreakdown(
  projectPath: string,
  chapterId: string,
): Promise<SceneBreakdownResult | null> {
  const safeChapterId = chapterId.replace(/[^a-zA-Z0-9_-]/g, "-")
  const pendingPath = `${normalizePath(projectPath)}/.novel/chapters/${safeChapterId}/scenes.pending.json`
  try {
    const raw = await readFile(pendingPath)
    const parsed = JSON.parse(raw) as {
      scenes?: unknown
      partial?: unknown
      partial_reason?: unknown
      token_cost?: unknown
      latency_ms?: unknown
    }
    if (!Array.isArray(parsed.scenes) || parsed.scenes.length === 0) return null
    return {
      scenes: parsed.scenes as Scene[],
      partial: typeof parsed.partial === "boolean" ? parsed.partial : undefined,
      partialReason: typeof parsed.partial_reason === "string" ? parsed.partial_reason : undefined,
      tokenCost: typeof parsed.token_cost === "number" ? parsed.token_cost : undefined,
      latencyMs: typeof parsed.latency_ms === "number" ? parsed.latency_ms : undefined,
    }
  } catch (err) {
    logger.warn("DeepChapterContext", "parseSceneBreakdown failed (fallback null)", { error: toErrorMessage(err) })
    return null
  }
}

export async function runSceneBreakdownStage(
  input: DeepChapterGenerationInput,
  novelConfig: NovelConfig,
  resumeCheckpoint: DeepChapterGenerationResumeCheckpoint | undefined,
  contextPack: ContextPack,
  callbacks: DeepChapterGenerationCallbacks,
  signal: AbortSignal | undefined,
  notePartial: (reason: string) => void,
  traceRunId?: string,
): Promise<SceneBreakdownResult | null> {
  if (!novelConfig.sceneBreakdownEnabled) {
    return null
  }
  const hasOutlineOrGoal = Boolean(
    contextPack.outline?.trim() || contextPack.chapterGoal?.trim(),
  )
  if (!hasOutlineOrGoal && !isSceneBreakdownCheckpointComplete(resumeCheckpoint)) {
    callbacks.onThinking?.(formatStageThinking("阶段1.5：场景拆解", "大纲与章节目标为空，自动轻量化跳过场景拆解"))
    await callbacks.onCheckpoint?.(createResumeCheckpoint(input, "after_scene_breakdown"))
    return null
  }
  const chapterId = String(input.chapterNumber ?? "")
  // ISS-20260713-009 + R2-W06：已完成检查点跳过 LLM，优雅回读 pending 场景供下游消费。
  if (isSceneBreakdownCheckpointComplete(resumeCheckpoint)) {
    return await readPendingSceneBreakdown(input.projectPath, chapterId)
  }
  callbacks.onThinking?.(formatStageThinking("阶段1.5：场景拆解", "正在根据章节蓝图拆解连续场景..."))
  const normalizedTraceRunId = traceRunId?.trim() || undefined
  let sceneResult: SceneBreakdownResult | null = null
  let lastError: unknown = null
  for (let attempt = 1; attempt <= SCENE_BREAKDOWN_MAX_ATTEMPTS; attempt += 1) {
    try {
      // R2-W06：补全 injectedStore DI，避免回退全局 useWikiStore.getState()
      const attemptResult = await runSceneBreakdown(
        input.userRequest,
        contextPack,
        signal,
        {
          llmConfig: input.llmConfig,
          novelConfig,
          ...(normalizedTraceRunId ? { traceRunId: normalizedTraceRunId } : {}),
        },
      )
      if (attemptResult && attemptResult.scenes.length > 0) {
        sceneResult = attemptResult
        lastError = null
        break
      }
      // 空结果视为失败 scene：继续补试（最后一次则落到非阻断降级）。
      lastError = new Error("scene breakdown returned no scenes")
    } catch (error) {
      lastError = error
      logger.error("deep-chapter-generation", `场景拆解失败（非阻断，尝试 ${attempt}/${SCENE_BREAKDOWN_MAX_ATTEMPTS}）`, { error: toErrorMessage(error) })
      if (attempt >= SCENE_BREAKDOWN_MAX_ATTEMPTS) break
    }
  }
  if (!sceneResult && lastError) {
    logger.error("deep-chapter-generation", "场景拆解失败（非阻断，跳过阶段1.5）", { error: toErrorMessage(lastError) })
  }
  assertNotAborted(signal, USER_ABORT_MESSAGE)
  if (sceneResult && sceneResult.scenes.length > 0) {
    try {
      await persistSceneBreakdownDraft(input.projectPath, chapterId, sceneResult)
    } catch (error) {
      logger.error("deep-chapter-generation", "场景拆解持久化失败（非阻断）", { error: toErrorMessage(error) })
    }
    await appendStageMetric(input.projectPath, {
      stage: "scene_breakdown",
      tokenCost: sceneResult.tokenCost,
      latencyMs: sceneResult.latencyMs,
      partial: sceneResult.partial,
      chapterId,
      timestamp: new Date().toISOString(),
    })
    if (sceneResult.partial && sceneResult.partialReason) {
      notePartial(`scene-breakdown: ${sceneResult.partialReason}`)
    }
    callbacks.onThinking?.(formatStageThinking(
      "阶段1.5：场景拆解",
      `已完成场景拆解（${sceneResult.scenes.length}个场景${sceneResult.partial ? "，部分保留" : ""}）`,
    ))
  }
  await callbacks.onCheckpoint?.(createResumeCheckpoint(input, "after_scene_breakdown"))
  return sceneResult
}

async function buildDeterministicTaskBriefFallback(
  contextPack: ContextPack,
  input: DeepChapterGenerationInput,
  lengthSpec: ChapterLengthSpec,
  callbacks: DeepChapterGenerationCallbacks,
  thinkingLines: string[],
): Promise<string> {
  const taskBrief = buildFallbackTaskBrief(
    contextPack,
    input.userRequest,
    input.chapterNumber,
    lengthSpec,
    await computeCheckpointDigestOf(contextPack.canonRules),
  )
  callbacks.onThinking?.(formatStageThinking("阶段2.5：任务书纠偏", [...thinkingLines, "", taskBrief].join("\n")))
  await callbacks.onCheckpoint?.(createResumeCheckpoint(input, "after_task_brief", { taskBrief }))
  return taskBrief
}

async function resolveInitialTaskBrief(params: {
  input: DeepChapterGenerationInput
  writingConfig: LlmConfig
  deps: DeepChapterGenerationDeps
  signal: AbortSignal | undefined
  callbacks: DeepChapterGenerationCallbacks
  outlinePrompt: string
  stageContextPrompt: string
  stagePlanBlueprint: string | undefined
  stageBudget: StagePromptBudget
  lengthSpec: ChapterLengthSpec
  writingTaskExtra: string
  briefTemplateOverride: string | undefined
  watchdog?: WatchdogState
  canonPoolText?: string
}): Promise<string> {
  const {
    input,
    writingConfig,
    deps,
    signal,
    callbacks,
    outlinePrompt,
    stageContextPrompt,
    stagePlanBlueprint,
    stageBudget,
    lengthSpec,
    writingTaskExtra,
    briefTemplateOverride,
    watchdog,
    canonPoolText,
  } = params
  const briefMessages = [{
    role: "user" as const,
    content: buildDeepChapterBriefPrompt(
      outlinePrompt,
      stageContextPrompt,
      input.userRequest,
      input.chapterNumber,
      input.goldenThreeChapter,
      lengthSpec,
      writingTaskExtra,
      // F07: 用户确认的章节计划原文（缺省 undefined → prompt 逐字节不变）。
      stagePlanBlueprint,
      // RV-04: 超窗时计划可能被二次压缩（标记口径与实际保留量一致）。
      stageBudget.planMaxChars,
      undefined,
      briefTemplateOverride,
    ),
  }]
  const generateBrief = () => collectModelText(
    writingConfig,
    briefMessages,
    deps,
    signal,
    (partial) => callbacks.onThinking?.(formatStageThinking("阶段2：写作任务书", partial)),
    {
      temperature: getNovelRoleTemperature("planner"),
      promptCacheKey: buildPoolBCacheKey(input.projectPath), workspaceRole: "writing",
    },
    stageBudget.cachePrefix,
    undefined,
    undefined,
    watchdog,
    canonPoolText,
  )

  let taskBrief: string
  const stageJournal = input.stageJournal
  if (!stageJournal) {
    taskBrief = await generateBrief()
  } else {
    const journalNow = stageJournal.now?.() ?? Date.now()
    // F10-1（Round-10 写作维度整改）：digest 必须与 briefMessages 实际语义输入对齐——
    // briefMessages 经 buildDeepChapterBriefPrompt 消费 input.goldenThreeChapter（金三章指令段），
    // 故 digest 补 goldenThreeChapter（undefined 缺席=稳定 null 语义；stableStringify 键序无关）。
    // F07: briefMessages 同样消费 input.planBlueprint，故 digest 必须包含它；
    // 否则“带计划的旧行”会被“不带计划的同章请求”命中，形成新的静默丢弃。
    //
    // RV-05：planBlueprint 必须**条件展开**。`computeCheckpointDigestOf` 对
    // `stableStringify` 整体哈希，而键集是全量参与哈希的——写死一个恒为 null 的键
    // 会让**所有既有** task_brief journal 行的 digest 全部变更 → 全量失效重建
    // （重建成本 = 每章一次 LLM 调用）。条件展开后：空值 → 键集与既有行完全一致
    // → 既有行 digest 不变；带计划 → 自然分离为不同 digest。
    const digest = await computeInstructionDigest({
      stage: "task_brief",
      outlinePrompt,
      // 与 briefMessages 实际消费的上下文一致（超窗压缩后的文本）。
      contextPrompt: stageContextPrompt,
      userRequest: input.userRequest,
      chapterNumber: input.chapterNumber,
      goldenThreeChapter: input.goldenThreeChapter ?? null,
      ...(stagePlanBlueprint ? { planBlueprint: stagePlanBlueprint } : {}),
      ...(briefTemplateOverride ? { promptOverride: briefTemplateOverride } : {}),
      ...(writingConfig.provider ? { provider: writingConfig.provider } : {}),
      ...(writingConfig.model ? { model: writingConfig.model } : {}),
      ...(writingConfig.reasoning?.mode ? { reasoningMode: writingConfig.reasoning.mode } : {}),
      ...(input.draftId ? { draftId: input.draftId } : {}),
      lengthSpec,
      writingTaskExtra,
    })
    const lookup = await resolveStageOutput(
      stageJournal.deps,
      stageJournal.projectId,
      digest,
      "task_brief",
      generateBrief,
      journalNow,
      stageJournal.ttlMs,
    )
    taskBrief = String(lookup.record?.payload ?? "")
    if (lookup.hit) {
      callbacks.onThinking?.(formatStageThinking("阶段2：写作任务书（缓存命中）", taskBrief))
    }
  }
  assertNotAborted(signal, USER_ABORT_MESSAGE)
  callbacks.onThinking?.(formatStageThinking("阶段2：写作任务书", taskBrief))
  await callbacks.onCheckpoint?.(createResumeCheckpoint(input, "after_task_brief", { taskBrief }))
  return taskBrief
}

async function repairOrFallbackTaskBrief(params: {
  initialTaskBrief: string
  input: DeepChapterGenerationInput
  writingConfig: LlmConfig
  deps: DeepChapterGenerationDeps
  signal: AbortSignal | undefined
  callbacks: DeepChapterGenerationCallbacks
  outlinePrompt: string
  stageContextPrompt: string
  stageCachePrefix: string | undefined
  lengthSpec: ChapterLengthSpec
  resumeCheckpoint: DeepChapterGenerationResumeCheckpoint | undefined
  contextPack: ContextPack
  watchdog?: WatchdogState
  canonPoolText?: string
}): Promise<string> {
  const {
    initialTaskBrief,
    input,
    writingConfig,
    deps,
    signal,
    callbacks,
    outlinePrompt,
    stageContextPrompt,
    stageCachePrefix,
    lengthSpec,
    resumeCheckpoint,
    contextPack,
    watchdog,
    canonPoolText,
  } = params
  let taskBrief = initialTaskBrief
  const needsDeterministicFallback =
    shouldUseDeterministicTaskBriefFallback(taskBrief)
    || (Boolean(resumeCheckpoint) && shouldRepairTaskBrief(taskBrief))

  if (needsDeterministicFallback) {
    return buildDeterministicTaskBriefFallback(contextPack, input, lengthSpec, callbacks, [
      resumeCheckpoint
        ? "检测到恢复检查点里的任务书已经漂移成正文或元说明。"
        : "检测到任务书已经膨胀成超长章节化说明，继续追加一次模型纠偏只会放大不稳定性。",
      resumeCheckpoint
        ? "为避免恢复链再次卡在一次额外的模型纠偏调用，这次直接切换到本地结构化 fallback 任务书。"
        : "这次直接切换到本地结构化 fallback 任务书，绕过额外的阶段2.5 模型调用。",
    ])
  }

  if (!shouldRepairTaskBrief(taskBrief)) return taskBrief

  let repairAttempt = 0
  while (shouldRepairTaskBrief(taskBrief) && repairAttempt < MAX_TASK_BRIEF_REPAIR_ATTEMPTS) {
    repairAttempt += 1
    callbacks.onThinking?.(formatStageThinking(
      "阶段2.5：任务书纠偏",
      repairAttempt === 1
        ? "检测到任务书不可直接执行，或已经漂移成正文片段，正在改写为可直接开写的结构化任务书。"
        : `上一次纠偏仍未产出可执行任务书，正在进行第 ${repairAttempt} 次重试。`,
    ))
    taskBrief = await collectModelText(
      writingConfig,
      [{
        role: "user",
        content: buildTaskBriefRepairPrompt(
          outlinePrompt,
          stageContextPrompt,
          taskBrief,
          input.userRequest,
          input.chapterNumber,
          lengthSpec,
        ),
      }],
      deps,
      signal,
      (partial) => callbacks.onThinking?.(formatStageThinking("阶段2.5：任务书纠偏", partial)),
      {
        temperature: getNovelRoleTemperature("planner"),
        promptCacheKey: buildPoolBCacheKey(input.projectPath), workspaceRole: "writing",
      },
      stageCachePrefix,
      undefined,
      undefined,
      watchdog,
      canonPoolText,
    )
    assertNotAborted(signal, USER_ABORT_MESSAGE)
    callbacks.onThinking?.(formatStageThinking("阶段2.5：任务书纠偏", taskBrief))
    await callbacks.onCheckpoint?.(createResumeCheckpoint(input, "after_task_brief", { taskBrief }))
  }

  if (shouldRepairTaskBrief(taskBrief)) {
    return buildDeterministicTaskBriefFallback(contextPack, input, lengthSpec, callbacks, [
      `模型连续 ${MAX_TASK_BRIEF_REPAIR_ATTEMPTS} 次仍输出正文型任务书，已切换到本地结构化 fallback，避免阶段3继续使用坏 taskBrief。`,
    ])
  }
  return taskBrief
}

async function enrichTaskBriefWithPlansAndContract(
  initialTaskBrief: string,
  input: DeepChapterGenerationInput,
  resumeCheckpoint: DeepChapterGenerationResumeCheckpoint | undefined,
  callbacks: DeepChapterGenerationCallbacks,
): Promise<string> {
  let taskBrief = initialTaskBrief
  // Medium-deepen E2: optional structure plan inject (fail-open when residual fields omitted).
  const residualPlan = resolveStructurePlanForResidual(input)
  if (residualPlan && !taskBriefHasStructurePlan(taskBrief)) {
    taskBrief = appendStructurePlanToTaskBrief(taskBrief, residualPlan)
    await callbacks.onCheckpoint?.(createResumeCheckpoint(input, "after_task_brief", { taskBrief }))
  }

  // Wave 3 (v2.5.0): 计划模式预填注入（fail-open：planningPlan 缺省时根据 autoPlanningEnabled 隐式自动聚合）。
  // marker 守卫防重复（resume 检查点已含预填块时不二次注入）。
  let effectivePlan = input.planningPlan
  if (!effectivePlan && (input.novelConfig?.autoPlanningEnabled ?? true) && input.chapterNumber != null && input.projectPath) {
    try {
      const { buildChapterPlan } = await import("../planning")
      effectivePlan = await buildChapterPlan(input.projectPath, input.chapterNumber)
    } catch (err) {
      logger.warn("DeepChapterContext", "auto buildChapterPlan failed (non-fatal)", { error: toErrorMessage(err) })
    }
  }
  if (effectivePlan && !taskBriefHasPlanningBlock(taskBrief)) {
    taskBrief = appendPlanningBlockToTaskBrief(taskBrief, effectivePlan)
    await callbacks.onCheckpoint?.(createResumeCheckpoint(input, "after_task_brief", { taskBrief }))
  }

  // G4：从结构化大纲提取本章冲突/钩子契约，经机械校验后注入任务书（fail-open，不阻断旧项目）。
  if (input.projectPath && input.chapterNumber != null && !taskBriefHasLiteraryContract(taskBrief)) {
    try {
      const { loadOutlineModel } = await import("../planning/outline-model-store")
      const loadedOutline = await loadOutlineModel(input.projectPath)
      if (loadedOutline.error) {
        logger.warn("DeepChapterContext", `load outline-model failed for literary contract (non-fatal): ${loadedOutline.error}`)
        if (loadedOutline.error.includes("literaryContract")) {
          callbacks.onThinking?.(formatStageThinking(
            "阶段2：文学契约校验提示",
            `第 ${input.chapterNumber} 章大纲侧车文学契约校验未通过，已跳过注入以避免空壳误导：${loadedOutline.error}`,
          ))
        }
      } else if (loadedOutline.model) {
        const outlineChapter = flattenOutlineChapters(loadedOutline.model).find(
          (ch) => ch.chapter === input.chapterNumber,
        )
        const contract = extractLiteraryContractFromOutlineChapter(outlineChapter)
        if (contract) {
          const check = validateLiteraryContract(contract)
          if (check.valid) {
            taskBrief = appendLiteraryContractToTaskBrief(taskBrief, check.normalized)
            if (!checkpointStageAtLeast(resumeCheckpoint, "after_draft")) {
              await callbacks.onCheckpoint?.(createResumeCheckpoint(input, "after_task_brief", { taskBrief }))
            }
          } else {
            callbacks.onThinking?.(formatStageThinking(
              "阶段2：文学契约校验提示",
              [
                `第 ${input.chapterNumber} 章大纲文学契约未通过机械校验，已跳过注入以避免空壳误导：`,
                ...check.issues.map((issue) => `- [${issue.field}/${issue.code}] ${issue.message}`),
              ].join("\n"),
            ))
          }
        }
      }
    } catch (err: unknown) {
      logger.warn("DeepChapterContext", `literary contract inject degraded (non-fatal): ${toErrorMessage(err)}`)
    }
  }
  return taskBrief
}

// 阶段2 + 2.5：任务书生成 + 纠偏（含 repair while 循环）。
// resume 时若检查点已有 taskBrief 则短路；否则模型生成，再按需 deterministic
// fallback 或循环纠偏，最终产出可执行 taskBrief。
export async function generateTaskBrief(
  input: DeepChapterGenerationInput,
  writingConfig: LlmConfig,
  deps: DeepChapterGenerationDeps,
  signal: AbortSignal | undefined,
  callbacks: DeepChapterGenerationCallbacks,
  outlinePrompt: string,
  contextPrompt: string,
  lengthSpec: ChapterLengthSpec,
  resumeCheckpoint: DeepChapterGenerationResumeCheckpoint | undefined,
  contextPack: ContextPack,
  cachePrefix: string | undefined,
  watchdog?: WatchdogState,
  canonPoolText?: string,
): Promise<string> {
  const writingTaskExtra = resolveTaskExtraPrompt(input.novelConfig, "writing")
  const promptOverrides = await loadPromptOverridesStore(input.projectPath)
  const briefTemplateOverride = promptOverrides.overrides.deepChapterBrief?.template
  let taskBrief = hasCheckpointTaskBrief(resumeCheckpoint) ? resumeCheckpoint.taskBrief.trim() : ""
  // RV-04：阶段入口前置预估（先压 contextPrompt、再压计划）。未超窗时
  // contextPrompt / planBlueprint 与入参逐字节相同，行为零变更。
  const stageBudget = applyStagePromptBudget({
    stageLabel: "阶段2：写作任务书",
    llmConfig: writingConfig,
    outlinePrompt,
    contextPrompt,
    planBlueprint: input.planBlueprint,
    // 阶段2 的任务书是产出（尚不存在）：按输出预留估算，不当作输入。
    reservedOutputTokens: Math.min(TASK_BRIEF_RESERVED_OUTPUT_TOKENS, lengthSpec.maxOutputTokens),
    cachePrefix,
    callbacks,
  })
  const stageContextPrompt = stageBudget.contextPrompt
  const stagePlanBlueprint = stageBudget.planBlueprint
  // F8 journal 接线（默认关闭 → 与改前字节级一致）：stageJournal 缺席时走直调；
  // 传入时经 digest-keyed 缓存：同 digest 崩溃重入即命中跳过 LLM。digest 输入与 briefMessages
  // 实际语义输入对齐（含 goldenThreeChapter；prompt 文本 + 章号 + 长度规格 + 写作附加），
  // 不含 request 覆盖/缓存前缀等传输层字段；checkpoint 短路优先（已有 taskBrief 不查缓存）。
  if (!taskBrief) {
    taskBrief = await resolveInitialTaskBrief({
      input,
      writingConfig,
      deps,
      signal,
      callbacks,
      outlinePrompt,
      stageContextPrompt,
      stagePlanBlueprint,
      stageBudget,
      lengthSpec,
      writingTaskExtra,
      briefTemplateOverride,
      watchdog,
      canonPoolText,
    })
  }
  taskBrief = await repairOrFallbackTaskBrief({
    initialTaskBrief: taskBrief,
    input,
    writingConfig,
    deps,
    signal,
    callbacks,
    outlinePrompt,
    stageContextPrompt,
    stageCachePrefix: stageBudget.cachePrefix,
    lengthSpec,
    resumeCheckpoint,
    contextPack,
    watchdog,
    canonPoolText,
  })
  return enrichTaskBriefWithPlansAndContract(taskBrief, input, resumeCheckpoint, callbacks)
}

// 阶段3 + 3.5：正文初稿（+ 长度不足时扩写补足）+ 草稿纠偏（meta 漂移时重写）。
// resume 时若检查点已有 draftContent 则短路。notePartial/clearPartial 闭包由
// 编排器传入，partial 状态机语义不变（first-partial-wins + 成功 clear）。
export async function generateDraft(
  input: DeepChapterGenerationInput,
  writingConfig: LlmConfig,
  deps: DeepChapterGenerationDeps,
  signal: AbortSignal | undefined,
  callbacks: DeepChapterGenerationCallbacks,
  outlinePrompt: string,
  contextPrompt: string,
  taskBrief: string,
  lengthSpec: ChapterLengthSpec,
  resumeCheckpoint: DeepChapterGenerationResumeCheckpoint | undefined,
  cachePrefix: string | undefined,
  notePartial: (reason: string) => void,
  clearPartial: () => void,
  watchdog?: WatchdogState,
  /**
   * F07: 用户确认的章节计划原文（可选，additive；由编排层从 input.planBlueprint 显式传入，
   * 与 watchdog 同构：input 已有该字段，显式参数让数据流可读可测）。
   * 缺省 undefined → 阶段3提示词逐字节不变。
   */
  planBlueprint?: string, canonPoolText?: string,
): Promise<string> {
  const writingTaskExtra = resolveTaskExtraPrompt(input.novelConfig, "writing")
  const promptOverrides = await loadPromptOverridesStore(input.projectPath)
  const draftTemplateOverride = promptOverrides.overrides.deepChapterDraft?.template
  const expansionTemplateOverride = promptOverrides.overrides.deepChapterExpansion?.template
  // RV-04：阶段3 入口前置预估（先压 contextPrompt、再压计划）。未超窗时
  // contextPrompt / planBlueprint 与入参逐字节相同，行为零变更。
  // 输出预留取本阶段的 max_tokens（正文是本次请求里最贵的输出）。
  const stageBudget = applyStagePromptBudget({
    stageLabel: "阶段3：正文初稿",
    llmConfig: writingConfig,
    outlinePrompt,
    contextPrompt,
    planBlueprint,
    taskBrief,
    reservedOutputTokens: lengthSpec.maxOutputTokens,
    cachePrefix,
    callbacks,
  })
  const stageContextPrompt = stageBudget.contextPrompt
  const stageCachePrefix = stageBudget.cachePrefix
  let draftContent = hasCheckpointDraft(resumeCheckpoint) ? resumeCheckpoint.draftContent.trim() : ""
  if (!draftContent) {
    draftContent = await collectModelText(
      writingConfig,
      [{
        role: "user",
        content: buildDeepChapterDraftPrompt(
          outlinePrompt,
          stageContextPrompt,
          taskBrief,
          input.userRequest,
          input.chapterNumber,
          input.goldenThreeChapter,
          lengthSpec,
          writingTaskExtra,
          input.novelConfig.autoGenerateChapterTitle,
          // F07: 计划原文进入阶段3提示词（拼在稳定上下文前缀之后、写作任务书之前）。
          stageBudget.planBlueprint,
          // RV-04: 超窗时计划可能被二次压缩（标记口径与实际保留量一致）。
          stageBudget.planMaxChars,
          undefined,
          draftTemplateOverride,
        ),
      }],
      deps,
      signal,
      (partial) => callbacks.onThinking?.(formatStageThinking("阶段3：正文初稿", partial)),
      {
        max_tokens: lengthSpec.maxOutputTokens,
        temperature: getNovelRoleTemperature("writing"),
        promptCacheKey: buildPoolBCacheKey(input.projectPath), workspaceRole: "writing",
      },
      stageCachePrefix,
      notePartial,
      // CORR-107: 初稿完整成功（无 partial-preserve）时清除早期 partial（first-wins + 成功清除；
      // 仅完整成功清，降级/兜底不在此；partial-preserve 时 collectModelText 内部 tookPartialPreserve 守卫不调 clear）。
      clearPartial,
      watchdog, canonPoolText,
    )
    assertNotAborted(signal, USER_ABORT_MESSAGE)
    if (countChapterChars(draftContent) < lengthSpec.minChars) {
      draftContent = await collectModelText(
        writingConfig,
        [{
          role: "user",
          content: buildDeepChapterExpansionPrompt(
            outlinePrompt,
            stageContextPrompt,
            taskBrief,
            draftContent,
            input.userRequest,
            input.chapterNumber,
            input.goldenThreeChapter,
            lengthSpec,
            writingTaskExtra,
            input.novelConfig.autoGenerateChapterTitle,
            expansionTemplateOverride,
          ),
        }],
        deps,
        signal,
        (partial) => callbacks.onThinking?.(formatStageThinking("阶段3：正文扩写补足", partial)),
        {
          max_tokens: lengthSpec.maxOutputTokens,
          temperature: getNovelRoleTemperature("writing"),
          promptCacheKey: buildPoolBCacheKey(input.projectPath), workspaceRole: "writing",
        },
        stageCachePrefix,
        notePartial,
        clearPartial,
        watchdog, canonPoolText,
      )
      assertNotAborted(signal, USER_ABORT_MESSAGE)
    }
    callbacks.onThinking?.(formatStageThinking("阶段3：正文初稿", [
      draftContent,
      "",
      `初稿生成完成，约 ${countChapterChars(draftContent)} 字。`,
    ].join("\n")))
    await callbacks.onCheckpoint?.(createResumeCheckpoint(input, "after_draft", { taskBrief, draftContent }))
  }

  if (isMetaDraftContent(draftContent)) {
    callbacks.onThinking?.(formatStageThinking(
      "阶段3.5：草稿纠偏",
      "检测到模型输出了任务说明或追问用户，正在重写为可直接审查的章节正文。",
    ))
    draftContent = await collectModelText(
      writingConfig,
      [{
        role: "user",
        content: buildDraftRecoveryPrompt(
          outlinePrompt,
          stageContextPrompt,
          taskBrief,
          draftContent,
          input.userRequest,
          input.chapterNumber,
          lengthSpec,
        ),
      }],
      deps,
      signal,
      (partial) => callbacks.onThinking?.(formatStageThinking("阶段3.5：草稿纠偏", partial)),
      {
        max_tokens: lengthSpec.maxOutputTokens,
        temperature: getNovelRoleTemperature("writing"),
        promptCacheKey: buildPoolBCacheKey(input.projectPath), workspaceRole: "writing",
      },
      stageCachePrefix,
      notePartial,
      // CORR-107: 纠偏重写完整成功时清除早期 partial（同上；兜底 fallback/空回退不调 clear）。
      clearPartial,
      watchdog, canonPoolText,
    )
    assertNotAborted(signal, USER_ABORT_MESSAGE)
    if (countChapterChars(draftContent) < lengthSpec.minChars) {
      draftContent = await collectModelText(
        writingConfig,
        [{
          role: "user",
          content: buildDeepChapterExpansionPrompt(
            outlinePrompt,
            stageContextPrompt,
            taskBrief,
            draftContent,
            input.userRequest,
            input.chapterNumber,
            input.goldenThreeChapter,
            lengthSpec,
            writingTaskExtra,
            input.novelConfig.autoGenerateChapterTitle,
            expansionTemplateOverride,
          ),
        }],
        deps,
        signal,
        (partial) => callbacks.onThinking?.(formatStageThinking("阶段3：正文扩写补足", partial)),
        {
          max_tokens: lengthSpec.maxOutputTokens,
          temperature: getNovelRoleTemperature("writing"),
          promptCacheKey: buildPoolBCacheKey(input.projectPath), workspaceRole: "writing",
        },
        stageCachePrefix,
        notePartial,
        clearPartial,
        watchdog, canonPoolText,
      )
      assertNotAborted(signal, USER_ABORT_MESSAGE)
    }
    callbacks.onThinking?.(formatStageThinking("阶段3.5：草稿纠偏", [
      draftContent,
      "",
      `纠偏后正文约 ${countChapterChars(draftContent)} 字。`,
    ].join("\n")))
    await callbacks.onCheckpoint?.(createResumeCheckpoint(input, "after_draft", { taskBrief, draftContent }))
  }
  return draftContent
}
