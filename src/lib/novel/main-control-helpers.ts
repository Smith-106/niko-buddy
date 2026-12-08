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

export function buildMainControlFinalResult(params: {
  finalized: MainControlFinalizedRun
  drafts: MainControlDraft[]
  signal?: AbortSignal
  confirmController: {
    approveToolCall: MainControlResult["approveToolCall"]
    rejectToolCall: MainControlResult["rejectToolCall"]
  }
}): MainControlResult {
  const { finalized, drafts, signal, confirmController } = params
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
    error: runError,
    approveToolCall: confirmController.approveToolCall,
    rejectToolCall: confirmController.rejectToolCall,
    ...(finalized.activities.length > 0 ? { activities: finalized.activities } : {}),
  }
}
