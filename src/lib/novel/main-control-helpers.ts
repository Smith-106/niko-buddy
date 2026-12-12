import type { ToolRegistry } from "@/lib/agent/registry"
import type { AgentRunner } from "@/lib/agent/runner"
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
import { classifyMainControlIntent, routeTask } from "./task-router"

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

export function buildMainControlContinuationHandler(deps: {
  registry: ToolRegistry
  runner: { run: AgentRunner["run"] }
  now: () => number
  options: RunMainControlOptions
  parseDraftReceipts: (texts: readonly string[]) => MainControlDraft[]
  onApprovalRequired: (pendingCall: ToolCall) => void
  getExecutionContext: () => { runConfig?: AgentConfig; runMessages: AgentMessage[] }
  createRunCollector: (opts: {
    now: () => number
    onStep?: (step: MainControlStep) => void
    onApprovalRequired?: (call: ToolCall) => void
  }) => MainControlRunCollector
}) {
  const { registry, runner, now, options, parseDraftReceipts, onApprovalRequired, getExecutionContext, createRunCollector } = deps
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
    const priorToolSummaries = input.steps
      .filter((s) => s.callId !== input.executedStep.callId && (s.status === "done" || s.status === "error"))
      .slice(-8)
      .map((s) => `- ${s.name} (${s.status}): ${(s.result ?? s.error ?? "").slice(0, 600)}`)
      .join("\n")
    const continuationMessages: AgentMessage[] = [
      ...runMessages,
      {
        role: "user",
        content: [
          `用户已批准执行工具 \`${input.call.name}\`（callId: ${input.call.id}），以下是执行结果：`,
          "",
          input.executedStep.result ?? "(无输出)",
          ...(priorToolSummaries ? ["", "此前已完成工具调用上下文：", priorToolSummaries] : []),
          "",
          "请基于上述批准执行结果向用户合成清晰的最终分析/答复；如需写入草稿或发起进一步确认操作，仍必须经 confirm 工具发起并遵守 Draft-first，严禁假设自动批准或直写正式章节/正式记忆。",
        ].join("\n"),
      },
    ]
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
4. 可先调用 skills_list 按阶段/关键词检索可用写作与去 AI 味技能目录，再用 skills_get 按需读取指定技能正文，或调用 apply_skill 加载规范模板；规划或补全大纲节点时可调用 write_outline_node（不静默覆盖既有章纲）。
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
    .map((s) => `- ${s.name}: ${(s.result ?? "").slice(0, 220)}`)
    .join("\n")
  return [
    "请继续推进以下未完成的主控任务（上次因达到调用轮次上限提前结束）：",
    `原始目标：${baseGoal}`,
    ...(completedSummary ? ["", "此前已完成的工具步骤摘要（勿重复执行已完成步骤）：", completedSummary] : []),
    "",
    "请从断点继续推进剩余步骤，严格遵守 Draft-first 与 4 条硬红线，并在完成后汇总最终进展。",
  ].join("\n")
}

export function buildMainControlFinalResult(params: {
  finalized: MainControlFinalizedRun
  drafts: MainControlDraft[]
  maxRounds?: number
  signal?: AbortSignal
  confirmController: {
    approveToolCall: MainControlResult["approveToolCall"]
    rejectToolCall: MainControlResult["rejectToolCall"]
  }
}): MainControlResult {
  const { finalized, drafts, maxRounds, signal, confirmController } = params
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
    error: runError,
    approveToolCall: confirmController.approveToolCall,
    rejectToolCall: confirmController.rejectToolCall,
    ...(finalized.activities.length > 0 ? { activities: finalized.activities } : {}),
  }
}
