import {
  applyDeferredToolPolicy,
  DEFAULT_DEFER_TOOL_THRESHOLD,
} from "@/lib/agent/tool-defer-search"
import { isFunctionCallingEnabled, modelSupportsTools } from "@/lib/agent/config"
import { formatToolResultForModel } from "@/lib/agent/tool-result"
import type { ToolRegistry } from "@/lib/agent/registry"
import type { AgentRunner } from "@/lib/agent/runner"
import { hasUsableLlm } from "@/lib/has-usable-llm"
import { resolveAnthropicCacheTtl } from "@/lib/llm-providers-anthropic"
import type { LlmConfig } from "@/types/app-config"
import type {
  AgentActivityEvent,
  AgentConfig,
  AgentMessage,
  AgentRunCallbacks,
  AgentRunRecord,
  ToolCall,
} from "@/lib/agent/types"
import type { RunChapterWorkflowFallbackContext } from "@/lib/agent/tools/run-chapter-workflow"
import type { MainControlMcpWriteToolDeps } from "./main-control-mcp-tools"
import type { MainControlProjectToolDeps } from "./main-control-project-tools"
import type { MainControlAntigravitySubagentToolDeps } from "./main-control-antigravity-tool"
import type { MainControlClosureToolDeps } from "./main-control-closure-tools"
import type { MainControlReferenceToolDeps } from "./main-control-reference-tools"
import { resolveUniqueContinuationCallId } from "./main-control-confirm"
import type { MainControlDraft, MainControlResult, MainControlStep, RunMainControlOptions } from "./main-control"
import { classifyMainControlIntent, routeTask, type NovelTaskIntent } from "./task-router"

export type {
  MainControlAntigravitySubagentToolDeps,
  MainControlClosureToolDeps,
  MainControlMcpWriteToolDeps,
  MainControlProjectToolDeps,
  MainControlReferenceToolDeps,
}

export interface MainControlFinalizedRun {
  steps: MainControlStep[]
  activities: AgentActivityEvent[]
  finalText: string
  error: string | undefined
  roundsUsed: number
  hitMaxRounds?: boolean
}

export interface MainControlRunCollector {
  callbacks: AgentRunCallbacks
  activities: AgentActivityEvent[]
  markError: (err: unknown) => void
  finalize: (record: AgentRunRecord | undefined, signal?: AbortSignal) => MainControlFinalizedRun
}

export function resolveMainControlEnabledToolNames(
  options: RunMainControlOptions,
  baseTools: readonly string[],
  qualityTools: readonly string[],
  deepTools: readonly string[],
  optInNames: readonly string[],
  userMcpNames: readonly string[],
  disallowedSet: ReadonlySet<string>,
  resolveToolMask: (
    intent: ReturnType<typeof classifyMainControlIntent>,
    flags: {
      enableStage2WriteTools?: boolean
      enableProjectLifecycleTools?: boolean
      enableAntigravitySubagentTool?: boolean
      enableClosureTools?: boolean
      enableReferenceTools?: boolean
      enableStewardTools?: boolean
    },
  ) => readonly string[] | undefined,
): string[] {
  const allowed = new Set<string>(
    [...baseTools, ...qualityTools, ...deepTools, ...optInNames, ...userMcpNames].filter(
      (name) => !disallowedSet.has(name),
    ),
  )
  // 可选收窄（不扩大）：未注册依赖自动剔除，Draft-first 边界不放宽。
  const derivedMask =
    !options.enabledToolNames && options.intentToolMask
      ? resolveToolMask(
          classifyMainControlIntent(options.goal, { explicitIntent: options.gateIntent }),
          {
            enableStage2WriteTools: options.enableStage2WriteTools,
            enableProjectLifecycleTools: options.enableProjectLifecycleTools,
            enableAntigravitySubagentTool: options.enableAntigravitySubagentTool,
            enableClosureTools: options.enableClosureTools,
            enableReferenceTools: options.enableReferenceTools,
            enableStewardTools: options.enableStewardTools,
          },
        )
      : undefined
  const requested = (options.enabledToolNames ?? derivedMask)?.filter((name) => allowed.has(name))
  return options.enabledToolNames
    ? (requested && requested.length > 0 ? requested : [...allowed])
    : (requested && requested.length > 0 ? [...requested, ...userMcpNames] : [...allowed])
}

export function resolveMainControlFallbackContext(
  options: RunMainControlOptions,
  taskRoute: ReturnType<typeof routeTask>,
): RunChapterWorkflowFallbackContext {
  const explicit = options.getFallbackParams?.()
  const chapterNumber = explicit?.chapterNumber ?? taskRoute.chapterNumber
  const planBlueprint = explicit?.planBlueprint ?? options.getPlanBlueprint?.()
  return {
    ...(typeof chapterNumber === "number" && Number.isFinite(chapterNumber) && chapterNumber > 0
      ? { chapterNumber }
      : {}),
    ...(typeof planBlueprint === "string" && planBlueprint ? { planBlueprint } : {}),
  }
}

/**
 * 扩展主控工具面（挂载长尾 opt-in 工具或工具总数 > threshold + 1）时同步延迟加载的次级内置工具，
 * 搭配中英双语检索提示词，将每轮常驻 schema 压缩至 ~15-20 个日常核心读写/审稿/正典工具，
 * 同时保持仅挂载基础 22-25 项工具的轻量模式零漂移。
 */
const SECONDARY_MAIN_CONTROL_TOOL_HINTS: Readonly<Record<string, readonly string[]>> = {
  audit_longform_health: ["长篇健康", "审计", "伏笔债务", "情绪熔断", "audit", "longform", "health"],
  skills_list: ["技能目录", "写作技能", "去AI味技能", "skills", "list", "catalog"],
  skills_get: ["技能正文", "读取技能", "skills", "get", "hydrate"],
  read_deduction: ["剧情推演", "读取推演", "deduction", "read"],
  list_deductions: ["推演列表", "剧情推演", "deductions", "list"],
  read_outline_history: ["大纲历史", "版本记录", "outline", "history"],
  apply_skill: ["应用技能", "写作模板", "skill", "apply", "template"],
  project_create: ["新建项目", "创建书目", "project", "create"],
  project_open: ["打开项目", "书目", "project", "open"],
  project_switch: ["切换项目", "切换书目", "project", "switch"],
}

function applyMainControlDeferLoadingPolicy(
  registry: ToolRegistry,
  config: AgentConfig,
  threshold = DEFAULT_DEFER_TOOL_THRESHOLD,
): { usedDefer: boolean; deferredCount: number } {
  const shouldDeferSecondaryBuiltins =
    config.tools.some((tool) => tool.deferLoading === true)
    || config.tools.length > threshold + 1
  const candidateTools = shouldDeferSecondaryBuiltins
    ? config.tools.map((tool) => {
        const secondaryHints = SECONDARY_MAIN_CONTROL_TOOL_HINTS[tool.name]
        if (!secondaryHints || tool.deferLoading === false) return tool
        return {
          ...tool,
          deferLoading: true,
          searchHints: [...new Set([...(tool.searchHints ?? []), ...secondaryHints])],
        }
      })
    : config.tools
  const policy = applyDeferredToolPolicy(candidateTools, { threshold })
  if (!policy.usedDefer) {
    return { usedDefer: false, deferredCount: 0 }
  }
  if (policy.searchTool) {
    registry.register(policy.searchTool)
  }
  config.tools = [...policy.pinnedTools, ...policy.deferredTools]
  return { usedDefer: true, deferredCount: policy.deferredTools.length }
}

export function applyWorkflowFallbackToRegistry(
  registry: ToolRegistry,
  config: AgentConfig,
  resolveFallbackContext: () => RunChapterWorkflowFallbackContext,
): void {
  const fallbackTool = registry.get("run_chapter_workflow")
  const buildFallbackParams = fallbackTool?.buildRequiredToolFallbackParams as
    | ((input: { taskGoal: string }, context?: RunChapterWorkflowFallbackContext) => Record<string, unknown>)
    | undefined
  if (fallbackTool && buildFallbackParams) {
    const withFallbackContext = {
      ...fallbackTool,
      buildRequiredToolFallbackParams: (input: { taskGoal: string }) =>
        buildFallbackParams(input, resolveFallbackContext()),
    }
    registry.register(withFallbackContext)
    config.tools = config.tools.map((tool) =>
      tool.name === "run_chapter_workflow" ? withFallbackContext : tool,
    )
  }
  applyMainControlDeferLoadingPolicy(registry, config)
}

function buildInPlaceContinuationMessages(
  runMessages: readonly AgentMessage[],
  input: {
    call: ToolCall
    executedStep: MainControlStep
    steps: MainControlStep[]
  },
): AgentMessage[] {
  const safeExecutedResult = formatToolResultForModel(
    input.call.name,
    input.executedStep.result ?? "(无输出)",
  )
  // 原位续推（K-03）：保留 finalWorkingMessages 完整前缀以命中上游 Prompt Cache。
  // 若尾部 assistant(tool_calls) 存在未配对的悬空 call，先补齐对应的 role:"tool" 消息保证协议合法。
  const baseMessages: AgentMessage[] = [...runMessages]
  let approvedResultInToolTurn = false
  let lastAssistantWithCallsIdx = -1
  for (let i = baseMessages.length - 1; i >= 0; i -= 1) {
    const msg = baseMessages[i]!
    if (msg.role === "assistant" && msg.tool_calls && msg.tool_calls.length > 0) {
      lastAssistantWithCallsIdx = i
      break
    }
    if (msg.role !== "tool") break
  }
  if (lastAssistantWithCallsIdx >= 0) {
    const answeredIds = new Set<string>()
    for (let i = lastAssistantWithCallsIdx + 1; i < baseMessages.length; i += 1) {
      const msg = baseMessages[i]!
      if (msg.role === "tool" && msg.tool_call_id) answeredIds.add(msg.tool_call_id)
    }
    const pendingToolCalls = baseMessages[lastAssistantWithCallsIdx]!.tool_calls ?? []
    for (const tc of pendingToolCalls) {
      if (!tc.id || answeredIds.has(tc.id)) continue
      const isApprovedCall = tc.id === input.call.id
      if (isApprovedCall) approvedResultInToolTurn = true
      baseMessages.push({
        role: "tool",
        tool_call_id: tc.id,
        name: tc.function.name,
        content: isApprovedCall ? safeExecutedResult : "未执行：等待用户确认或已跳过",
      })
    }
  }
  const hasPriorToolTurns = baseMessages.some(
    (m) => m.role === "tool" || (m.role === "assistant" && Boolean(m.tool_calls?.length)),
  )
  const priorToolSummaries = hasPriorToolTurns
    ? ""
    : input.steps
        .filter((s) => s.callId !== input.executedStep.callId && (s.status === "done" || s.status === "error"))
        .slice(-8)
        .map((s) => `- ${s.name} (${s.status}): ${formatToolResultForModel(s.name, s.result ?? s.error ?? "").slice(0, 600)}`)
        .join("\n")
  return [
    ...baseMessages,
    {
      role: "user",
      content: approvedResultInToolTurn
        ? [
            `用户已批准执行工具 \`${input.call.name}\`（callId: ${input.call.id}），结果已写入上方对应工具回合。`,
            "请基于上述批准执行结果向用户合成清晰的最终分析/答复；如需写入草稿或发起进一步确认操作，仍必须经 confirm 工具发起并遵守 Draft-first，严禁假设自动批准或直写正式章节/正式记忆。",
          ].join("\n")
        : [
            `用户已批准执行工具 \`${input.call.name}\`（callId: ${input.call.id}），以下是执行结果：`,
            "",
            safeExecutedResult,
            ...(priorToolSummaries ? ["", "此前已完成工具调用上下文：", priorToolSummaries] : []),
            "",
            "请基于上述批准执行结果向用户合成清晰的最终分析/答复；如需写入草稿或发起进一步确认操作，仍必须经 confirm 工具发起并遵守 Draft-first，严禁假设自动批准或直写正式章节/正式记忆。",
          ].join("\n"),
    },
  ]
}

export function buildMainControlContinuationHandler(deps: {
  registry: ToolRegistry
  runner: { run: AgentRunner["run"] }
  now: () => number
  options: RunMainControlOptions
  parseDraftReceipts: (texts: readonly string[]) => MainControlDraft[]
  onApprovalRequired: (pendingCall: ToolCall) => void
  getExecutionContext: () => { runConfig?: AgentConfig; runMessages: AgentMessage[] }
  updateRunMessages?: (nextMessages: AgentMessage[]) => void
  createRunCollector: (opts: {
    now: () => number
    onStep?: (step: MainControlStep) => void
    onApprovalRequired?: (call: ToolCall) => void
  }) => MainControlRunCollector
}) {
  const {
    registry,
    runner,
    now,
    options,
    parseDraftReceipts,
    onApprovalRequired,
    getExecutionContext,
    updateRunMessages,
    createRunCollector,
  } = deps
  return async (input: {
    call: ToolCall
    executedStep: MainControlStep
    steps: MainControlStep[]
    continuationIndex: number
    signal?: AbortSignal
  }): Promise<{
    ok: boolean
    finalText?: string
    steps?: MainControlStep[]
    drafts?: MainControlDraft[]
    roundsUsed?: number
    activities?: AgentActivityEvent[]
    error?: string
  }> => {
    const { runConfig, runMessages } = getExecutionContext()
    if (!runConfig) {
      return { ok: false, error: "主控续推上下文未就绪" }
    }
    const continuationConfig: AgentConfig = {
      ...runConfig,
      requiredToolsOnce: undefined,
      forceRequiredToolsImmediately: undefined,
    }
    const continuationMessages = buildInPlaceContinuationMessages(runMessages, input)
    const priorStepIds = new Set(input.steps.map((s) => s.callId))
    const contIdMap = new Map<string, string>()
    const mapContId = (rawId: string): string => {
      const mapped = contIdMap.get(rawId)
      if (mapped) return mapped
      const unique = resolveUniqueContinuationCallId(rawId, input.continuationIndex, priorStepIds)
      priorStepIds.add(unique)
      contIdMap.set(rawId, unique)
      return unique
    }
    const contCollector = createRunCollector({
      now,
      onStep: options.onStep,
      onApprovalRequired,
    })
    const wrappedCallbacks: AgentRunCallbacks = {
      ...contCollector.callbacks,
      onToolCall: (call) => {
        const mappedId = mapContId(call.id)
        contCollector.callbacks.onToolCall(mappedId === call.id ? call : { ...call, id: mappedId })
      },
      onToolResult: (toolCallId, result) => {
        contCollector.callbacks.onToolResult(mapContId(toolCallId), result)
      },
      onToolError: (toolCallId, errMsg) => {
        contCollector.callbacks.onToolError(mapContId(toolCallId), errMsg)
      },
      onToolEvent: (event) => {
        const mappedId = mapContId(event.callId)
        const mappedParentId = event.parentCallId ? mapContId(event.parentCallId) : undefined
        contCollector.callbacks.onToolEvent?.({
          ...event,
          callId: mappedId,
          ...(mappedParentId ? { parentCallId: mappedParentId } : {}),
        })
      },
    }
    const effectiveSignal = input.signal ?? options.signal
    let contRecord: AgentRunRecord | undefined
    try {
      contRecord = await runner.run(
        continuationConfig,
        registry,
        continuationMessages,
        wrappedCallbacks,
        effectiveSignal,
      )
    } catch (err) {
      contCollector.markError(err)
    }
    if (contRecord?.finalWorkingMessages && contRecord.finalWorkingMessages.length > 0) {
      updateRunMessages?.(contRecord.finalWorkingMessages)
    }
    const mappedContRecord = contRecord
      ? {
          ...contRecord,
          toolCalls: contRecord.toolCalls.map((tc) => {
            const mappedId = mapContId(tc.id)
            const mappedParentId = tc.parentCallId ? mapContId(tc.parentCallId) : undefined
            return {
              ...tc,
              id: mappedId,
              ...(mappedParentId ? { parentCallId: mappedParentId } : {}),
            }
          }),
        }
      : undefined
    const contFinalized = contCollector.finalize(mappedContRecord, effectiveSignal)
    const contDrafts = parseDraftReceipts(
      contFinalized.steps.filter((s) => s.status === "done").map((s) => s.result ?? ""),
    )
    const hasContPending = contFinalized.steps.some(
      (s) => s.status === "approval_required" || s.status === "running",
    )
    return {
      ok: !contFinalized.error && !effectiveSignal?.aborted && !hasContPending,
      finalText: contFinalized.finalText,
      steps: contFinalized.steps,
      drafts: contDrafts,
      roundsUsed: contFinalized.roundsUsed,
      activities: contFinalized.activities,
      ...(contFinalized.error ? { error: contFinalized.error } : {}),
    }
  }
}

export const MAIN_CONTROL_SYSTEM_PROMPT = `你是 Niko Buddy 的主控总管家 Agent（Omnibus Steward）。

工作方式：
1. 先用只读工具把上下文取全（章节列表 → 相关章节正文 → 记忆/大纲/上下文包），不要凭想象写作。
2. 可按需调用只读诊断与门控工具校验一致性与长篇状态：workflow_next（推演下一步）、canon_query（查正典事实）、character_read（查角色状态/灵魂）、foreshadowing_list（查伏笔与债务）、audit_longform_health（审计长篇健康）、gate_check_mechanical（对草稿正文做零 LLM 机械门控预检）。
3. 若已启用全应用总管家工具集，你可统一调度覆盖全部 38+ 专项视图的 7 个域总管：
   - ui_navigate（页面视图切换、当前视图查询、项目内文件定位）
   - planning_studio（场景细纲、故事线、故事年表、角色状态/物品/修炼账本、伏笔看板）
   - world_studio（世界与设定、资产库、正典图谱校正、资料源、题材库与故事模式）
   - character_soul_studio（角色灵魂光环、角色声音绑定与状态联合检视）
   - review_impact_studio（改稿影响分析、跟进队列、记忆中心扫库、整书质量门草稿批处理、去 AI 味规则）
   - research_creative_studio（拆文库、故事模拟推演、标题工坊、创作中枢、文风学习、技能库、市场雷达）
   - maintenance_ops_studio（工作台/书架与项目新建切换 project_create/project_open/project_switch、状态总览、ACP 状态与受控子智能体委派 delegate_antigravity_subagent、备份恢复、导出预检与沙箱导出 export_book 至项目 exports/、脱敏诊断、数据存储清理与回收站恢复 restore_trash_domain、模型路由、运行模板、MCP 服务管理与能力目录）
4. 可先调用 skills_list 按阶段/关键词检索可用写作与去 AI 味技能目录，再用 skills_get 按需读取指定技能正文，或调用 apply_skill 加载规范模板；规划或补全大纲节点时可调用 write_outline_node（不静默覆盖既有章纲）。若所需专项域总管或延迟加载工具（如 ui_navigate、maintenance_ops_studio、skills_list 等）未直接出现在当前工具列表中，请先调用 tool_search 按关键词检索激活后再调用。
5. 用两三句话给出执行计划，再动手。
6. 严守 4 条永久硬红线（即使在高自主托管模式下也绝不绕过）：
   - 正式正文采纳与记忆保护：write_chapter 与整书优化均只写入草稿区（Draft-first），严禁直写正式记忆，也绝不可声称已写入正式章节；
   - 删除与整份覆写：所有 delete_*、replace 覆写与缓存清理必须等待用户人工确认；
   - 备份恢复：restore_backup 必须等待用户人工确认；
   - 密钥与外部权限：绝不索取或泄露任何 API Key / Token / 凭据；模型路由修改、MCP 服务启停、项目切换与 Antigravity 委派均须人工确认。
7. 拿不到的信息如实说明缺失，不要编造设定、人物或既定事实。
8. 收尾时用一段话汇报：做了哪些工具调用、产出草稿或后台任务在哪、还有哪些需要用户确认。`

export function resolveCanonicalProjectLifecycleAction(
  step: Pick<MainControlStep, "name" | "params"> | undefined | null,
): "project_create" | "project_open" | "project_switch" | null {
  if (!step) return null
  if (step.name === "project_create" || step.name === "project_open" || step.name === "project_switch") {
    return step.name
  }
  if (step.name === "maintenance_ops_studio") {
    const action = typeof step.params?.action === "string" ? step.params.action.trim() : ""
    if (action === "project_create" || action === "project_open" || action === "project_switch") {
      return action
    }
  }
  return null
}

export function buildMaxRoundsContinuationGoal(
  baseGoal: string,
  steps: readonly MainControlStep[],
): string {
  const completedSummary = steps
    .filter((s) => s.status === "done")
    .slice(-8)
    .map((s) => `- ${s.name}: ${formatToolResultForModel(s.name, s.result ?? "").slice(0, 220)}`)
    .join("\n")
  return [
    "请继续推进以下未完成的主控任务（上次因达到调用轮次上限提前结束）：",
    `原始目标：${baseGoal}`,
    ...(completedSummary ? ["", "此前已完成的工具步骤摘要（勿重复执行已完成步骤）：", completedSummary] : []),
    "",
    "请从断点继续推进剩余步骤，严格遵守 Draft-first 与 4 条硬红线，并在完成后汇总最终进展。",
  ].join("\n")
}

export type MainControlProviderGapKind =
  | "antigravity_cli_retired"
  | "cli_no_tools"
  | "no_usable_llm"
  | "function_calling_disabled"
  | "model_no_tools"

export interface MainControlProviderGap {
  kind: MainControlProviderGapKind
  provider: LlmConfig["provider"]
  model: string
}

/**
 * 判定当前主控 LLM 配置是否存在工具调用能力断层（单一真源，供 UI 横幅与运行时诊断共用）。
 */
export function resolveMainControlProviderCapabilityGap(
  llmConfig: LlmConfig | null | undefined,
): MainControlProviderGap | null {
  if (!llmConfig || !llmConfig.provider) {
    return { kind: "no_usable_llm", provider: "openai", model: "" }
  }
  const model = (llmConfig.model ?? "").trim()
  if (llmConfig.provider === "antigravity-cli") {
    return { kind: "antigravity_cli_retired", provider: llmConfig.provider, model }
  }
  if (llmConfig.provider === "claude-code" || llmConfig.provider === "codex-cli") {
    return { kind: "cli_no_tools", provider: llmConfig.provider, model }
  }
  if (!hasUsableLlm(llmConfig)) {
    return { kind: "no_usable_llm", provider: llmConfig.provider, model }
  }
  if (!isFunctionCallingEnabled(llmConfig)) {
    return { kind: "function_calling_disabled", provider: llmConfig.provider, model }
  }
  if (!modelSupportsTools(model, llmConfig.provider, llmConfig.apiMode)) {
    return { kind: "model_no_tools", provider: llmConfig.provider, model }
  }
  return null
}

/**
 * 当主控在无工具通道的 CLI provider 下启动时，生成非静默诊断活动事件，
 * 避免无工具调用时被误判为「静默成功」。
 */
export function buildMainControlProviderGapActivity(
  llmConfig: LlmConfig | null | undefined,
  now: () => number,
): AgentActivityEvent | null {
  const gap = resolveMainControlProviderCapabilityGap(llmConfig)
  if (!gap || (gap.kind !== "cli_no_tools" && gap.kind !== "antigravity_cli_retired")) {
    return null
  }
  const content =
    gap.kind === "antigravity_cli_retired"
      ? "当前选中的 antigravity-cli 通道已依据合规要求下线。请改用官方 Antigravity ACP 面板或切换至 HTTP / Ollama 模型。"
      : `当前通道（${gap.provider}）不转发工具定义，主控将以 0 次工具调用的纯文本模式运行。如需读写草稿与编排工具，请切换至 HTTP API / Ollama，或通过外部 MCP 桥接 / Antigravity ACP 面板协作。`
  const timestamp = now()
  return {
    id: `main-control-provider-gap-${timestamp}`,
    stageId: "main-control-preflight",
    kind: "analysis",
    title: "CLI 工具通道断层提示",
    content,
    timestamp,
  }
}

export function buildMainControlFinalResult(params: {
  finalized: MainControlFinalizedRun
  drafts: MainControlDraft[]
  maxRounds?: number
  resolvedIntent?: NovelTaskIntent
  signal?: AbortSignal
  confirmController: {
    approveToolCall: MainControlResult["approveToolCall"]
    rejectToolCall: MainControlResult["rejectToolCall"]
  }
}): MainControlResult {
  const { finalized, drafts, maxRounds, resolvedIntent, signal, confirmController } = params
  const steps = finalized.steps
  const runError = finalized.error
  const hasPendingControlSteps = steps.some(
    (step) => step.status === "approval_required" || step.status === "running",
  )
  const final = finalized.finalText
  const ok =
    !runError
    && !signal?.aborted
    && !hasPendingControlSteps
    && (final.length > 0 || drafts.length > 0)

  return {
    ok,
    finalText: final,
    steps,
    drafts,
    roundsUsed: finalized.roundsUsed,
    ...(maxRounds !== undefined ? { maxRounds } : {}),
    ...(finalized.hitMaxRounds ? { hitMaxRounds: true } : {}),
    ...(resolvedIntent !== undefined ? { resolvedIntent } : {}),
    error: runError,
    approveToolCall: confirmController.approveToolCall,
    rejectToolCall: confirmController.rejectToolCall,
    ...(finalized.activities.length > 0 ? { activities: finalized.activities } : {}),
  }
}

/** 主控中会长时间阻塞（通常 > 5 分钟）的工具：挂载时主控稳定前缀易在 5m TTL 内过期。 */
const MAIN_CONTROL_LONG_RUNNING_TOOLS: readonly string[] = ["run_chapter_workflow"]

/**
 * 主控请求级 TTL 策略：用户未显式配置 promptCacheTtl、工具集含长耗时工具、
 * 且通道为 Anthropic 直连（resolveAnthropicCacheTtl 判定可用 1h）时返回 { promptCacheTtl: "1h" }；
 * 其余情况返回 {}（兼容端点/OpenAI/用户显式 5m 均零漂移）。滚动尾 BP4 仍由 runner 锁 5m。
 */
export function resolveMainControlCacheTtlOverride(
  llmConfig: LlmConfig,
  tools: ReadonlyArray<{ name: string }>,
): { promptCacheTtl?: "1h" } {
  if (llmConfig.promptCacheTtl !== undefined) return {}
  if (!tools.some((tool) => MAIN_CONTROL_LONG_RUNNING_TOOLS.includes(tool.name))) return {}
  return resolveAnthropicCacheTtl(llmConfig, undefined, { promptCacheTtl: "1h" }) === "1h"
    ? { promptCacheTtl: "1h" }
    : {}
}
