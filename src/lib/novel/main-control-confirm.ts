/**
 * 主控 Agent 待确认写入步骤（confirm 权限）控制器。
 *
 * 将「预览态（approval_required）→ 人工批准/拒绝 → 真实执行/取消」从 main-control 装配函数拆出：
 * - approveToolCall 底层复用 approveConfirmedToolCall（forceExecute: true + callId 幂等）；
 * - rejectToolCall 与 cancelPendingSteps 保留真实 "cancelled" 状态，绝不伪装为 "done"。
 */
import type { ToolRegistry } from "@/lib/agent/registry"
import { approveConfirmedToolCall, isToolCallApproved } from "@/lib/agent/tool-executor"
import type { AgentActivityEvent, AgentRunCallbacks, ToolCall } from "@/lib/agent/types"
import type { MainControlDraft, MainControlStep } from "./main-control"

/** 允许在人工批准后自动触发有界续推的工具白名单（仅限受控分析委派，严禁纳入写工具）。 */
export const POST_APPROVAL_CONTINUATION_TOOLS: ReadonlySet<string> = new Set([
  "delegate_antigravity_subagent",
])

/** 判定某次工具调用在人工批准后是否属于白名单有界分析续推（覆盖顶层与运维总管桥接调用）。 */
export function isPostApprovalContinuationEligible(
  call: Pick<ToolCall, "name" | "arguments">,
): boolean {
  if (POST_APPROVAL_CONTINUATION_TOOLS.has(call.name)) return true
  if (call.name === "maintenance_ops_studio") {
    const action = typeof call.arguments?.action === "string" ? call.arguments.action.trim() : ""
    return POST_APPROVAL_CONTINUATION_TOOLS.has(action)
  }
  return false
}

/** 单个主控会话内批准后自动续推的默认次数上限。 */
export const DEFAULT_MAX_POST_APPROVAL_CONTINUATIONS = 2

/**
 * 为批准后续推轮次分配不与已有步骤或已批准 callId 集合碰撞的唯一 callId。
 * 未发生碰撞时原样返回，保证既有无冲突链路向后兼容。
 */
export function resolveUniqueContinuationCallId(
  rawCallId: string,
  round: number,
  existingIds: ReadonlySet<string>,
): string {
  if (!existingIds.has(rawCallId) && !isToolCallApproved(rawCallId)) {
    return rawCallId
  }
  const safeRound = Number.isFinite(round) && round > 0 ? Math.floor(round) : 1
  const baseCandidate = `${rawCallId}#cont-${safeRound}`
  if (!existingIds.has(baseCandidate) && !isToolCallApproved(baseCandidate)) {
    return baseCandidate
  }
  let suffix = 2
  while (
    existingIds.has(`${baseCandidate}-${suffix}`) ||
    isToolCallApproved(`${baseCandidate}-${suffix}`)
  ) {
    suffix += 1
  }
  return `${baseCandidate}-${suffix}`
}

export interface MainControlPostApprovalContinuationInput {
  call: ToolCall
  executedStep: MainControlStep
  steps: MainControlStep[]
  drafts: MainControlDraft[]
  continuationIndex: number
  signal?: AbortSignal
}

export interface MainControlPostApprovalContinuationResult {
  ok: boolean
  finalText?: string
  steps?: MainControlStep[]
  drafts?: MainControlDraft[]
  roundsUsed?: number
  activities?: AgentActivityEvent[]
  error?: string
}

export interface MainControlConfirmOutcome {
  ok: boolean
  approved: boolean
  step?: MainControlStep
  drafts: MainControlDraft[]
  activities?: AgentActivityEvent[]
  error?: string
  continuationFinalText?: string
  continuationSteps?: MainControlStep[]
  continuationRoundsUsed?: number
  continuationActivities?: AgentActivityEvent[]
  continuationError?: string
}

export interface MainControlConfirmControllerOptions {
  registry: ToolRegistry
  steps: MainControlStep[]
  drafts: MainControlDraft[]
  now: () => number
  onStep?: (step: MainControlStep) => void
  onActivityEvent?: (event: AgentActivityEvent) => void
  extractDrafts: (texts: readonly string[]) => MainControlDraft[]
  continueAfterApproval?: boolean
  maxPostApprovalContinuations?: number
  onContinueAfterApproval?: (
    input: MainControlPostApprovalContinuationInput,
  ) => Promise<MainControlPostApprovalContinuationResult>
  /** 当所有待确认步骤均已落定（批准/拒绝/取消）后触发一次资源清理（释放租约与 MCP runtime）。 */
  onSettled?: () => Promise<void> | void
}

export interface MainControlConfirmController {
  registerPendingCall: (call: ToolCall) => void
  syncStepsAndDrafts: (steps: MainControlStep[], drafts: MainControlDraft[]) => void
  approveToolCall: (callId: string, signal?: AbortSignal) => Promise<MainControlConfirmOutcome>
  rejectToolCall: (callId: string, reason?: string) => boolean
  cancelPendingSteps: (reason?: string) => MainControlStep[]
}

function mergeUniqueDrafts(
  currentDrafts: MainControlDraft[],
  incoming: readonly MainControlDraft[],
): void {
  for (const item of incoming) {
    if (!currentDrafts.some((existing) => existing.id === item.id)) {
      currentDrafts.push(item)
    }
  }
}

function createConfirmRunCallbacks(
  step: MainControlStep,
  approvalActivities: AgentActivityEvent[],
  onActivityEvent?: (event: AgentActivityEvent) => void,
): AgentRunCallbacks {
  return {
    onText: () => {},
    onToolCall: () => {},
    onToolResult: (_id, result) => {
      step.result = result
    },
    onToolError: (_id, err) => {
      step.error = err
    },
    onActivityEvent: (event) => {
      approvalActivities.push(event)
      onActivityEvent?.(event)
    },
    onDone: () => {},
    onError: (err) => {
      step.error = err.message
    },
  }
}

function mergeContinuationSteps(
  continuationSteps: MainControlStep[],
  currentSteps: MainControlStep[],
  pendingCalls: Map<string, ToolCall>,
  continuationRound: number,
): MainControlStep[] {
  const existingIds = new Set(currentSteps.map((item) => item.callId))
  const contIdMap = new Map<string, string>()
  const normalizedContSteps: MainControlStep[] = []
  for (const contStep of continuationSteps) {
    let mappedId = contIdMap.get(contStep.callId)
    if (!mappedId) {
      mappedId = resolveUniqueContinuationCallId(contStep.callId, continuationRound, existingIds)
      contIdMap.set(contStep.callId, mappedId)
      existingIds.add(mappedId)
    }
    const normalizedStep: MainControlStep =
      mappedId === contStep.callId ? contStep : { ...contStep, callId: mappedId }
    normalizedContSteps.push(normalizedStep)
    const existingIndex = currentSteps.findIndex((item) => item.callId === normalizedStep.callId)
    if (existingIndex >= 0) {
      currentSteps[existingIndex] = normalizedStep
    } else {
      currentSteps.push(normalizedStep)
    }
    // 续推阶段产生的新 confirm 步骤必须留在 pendingCalls，绝不自动批准执行
    if (normalizedStep.status === "approval_required") {
      pendingCalls.set(normalizedStep.callId, {
        id: normalizedStep.callId,
        name: normalizedStep.name,
        arguments: normalizedStep.params ?? {},
      })
    }
  }
  return normalizedContSteps
}

async function runBoundedPostApprovalContinuation(params: {
  options: MainControlConfirmControllerOptions
  call: ToolCall
  step: MainControlStep
  currentSteps: MainControlStep[]
  currentDrafts: MainControlDraft[]
  pendingCalls: Map<string, ToolCall>
  continuationIndex: number
  activitiesPatch: { activities?: AgentActivityEvent[] }
  signal?: AbortSignal
}): Promise<MainControlConfirmOutcome> {
  const { options, call, step, currentSteps, currentDrafts, pendingCalls, continuationIndex, activitiesPatch, signal } =
    params
  try {
    const continuation = await options.onContinueAfterApproval!({
      call,
      executedStep: { ...step },
      steps: currentSteps.map((item) => ({ ...item })),
      drafts: [...currentDrafts],
      continuationIndex,
      signal,
    })
    const normalizedContSteps = mergeContinuationSteps(
      continuation.steps ?? [],
      currentSteps,
      pendingCalls,
      continuationIndex,
    )
    const newlyContinuationDrafts = options.extractDrafts(
      normalizedContSteps.filter((s) => s.status === "done").map((s) => s.result ?? ""),
    )
    mergeUniqueDrafts(currentDrafts, [...(continuation.drafts ?? []), ...newlyContinuationDrafts])
    const continuationFinalText = continuation.finalText?.trim()
    const continuationError = continuation.error?.trim() || undefined
    return {
      ok: true,
      approved: true,
      step: { ...step },
      drafts: [...currentDrafts],
      ...activitiesPatch,
      ...(continuationFinalText ? { continuationFinalText } : {}),
      ...(normalizedContSteps.length > 0 ? { continuationSteps: normalizedContSteps } : {}),
      ...(continuation.roundsUsed !== undefined ? { continuationRoundsUsed: continuation.roundsUsed } : {}),
      ...(continuation.activities?.length ? { continuationActivities: continuation.activities } : {}),
      ...(continuationError ? { continuationError } : {}),
    }
  } catch (err) {
    return {
      ok: true,
      approved: true,
      step: { ...step },
      drafts: [...currentDrafts],
      ...activitiesPatch,
      continuationError: err instanceof Error ? err.message : String(err),
    }
  }
}

async function executeApprovedConfirmStep(params: {
  callId: string
  step: MainControlStep
  options: MainControlConfirmControllerOptions
  currentSteps: MainControlStep[]
  currentDrafts: MainControlDraft[]
  pendingCalls: Map<string, ToolCall>
  emitStep: (step: MainControlStep) => void
  canContinueAfterApproval: (call: ToolCall) => boolean
  claimContinuationIndex: () => number
  signal?: AbortSignal
}): Promise<MainControlConfirmOutcome> {
  const {
    callId,
    step,
    options,
    currentSteps,
    currentDrafts,
    pendingCalls,
    emitStep,
    canContinueAfterApproval,
    claimContinuationIndex,
    signal,
  } = params
  const call = pendingCalls.get(callId) ?? {
    id: step.callId,
    name: step.name,
    arguments: step.params ?? {},
  }
  step.status = "running"
  emitStep(step)

  const approvalActivities: AgentActivityEvent[] = []
  const confirmCallbacks = createConfirmRunCallbacks(step, approvalActivities, options.onActivityEvent)
  const executed = await approveConfirmedToolCall(call, options.registry, confirmCallbacks, signal)
  pendingCalls.delete(callId)
  const activitiesPatch = approvalActivities.length > 0 ? { activities: approvalActivities } : {}

  if (!executed) {
    step.status = "error"
    step.error = "该步骤已确认或无需再次执行"
    step.finishedAt = options.now()
    emitStep(step)
    return {
      ok: false,
      approved: false,
      step: { ...step },
      drafts: [...currentDrafts],
      ...activitiesPatch,
      error: step.error,
    }
  }

  step.result = executed.record.result
  step.finishedAt = executed.record.finishedAt ?? options.now()

  if (executed.record.status === "done") {
    step.status = "done"
    delete step.error
    mergeUniqueDrafts(currentDrafts, options.extractDrafts([executed.record.result]))
    emitStep(step)
    if (!canContinueAfterApproval(call)) {
      return {
        ok: true,
        approved: true,
        step: { ...step },
        drafts: [...currentDrafts],
        ...activitiesPatch,
      }
    }
    return runBoundedPostApprovalContinuation({
      options,
      call,
      step,
      currentSteps,
      currentDrafts,
      pendingCalls,
      continuationIndex: claimContinuationIndex(),
      activitiesPatch,
      signal,
    })
  }

  if (executed.record.status === "cancelled" || signal?.aborted) {
    step.status = "cancelled"
    step.error = executed.record.result || "操作已取消"
  } else {
    step.status = "error"
    step.error = executed.record.result
  }
  emitStep(step)
  return {
    ok: false,
    approved: false,
    step: { ...step },
    drafts: [...currentDrafts],
    ...activitiesPatch,
    error: step.error,
  }
}

export function createMainControlConfirmController(
  options: MainControlConfirmControllerOptions,
): MainControlConfirmController {
  const pendingCalls = new Map<string, ToolCall>()
  let currentSteps = options.steps
  let currentDrafts = options.drafts
  let continuationsUsed = 0
  const maxContinuations =
    typeof options.maxPostApprovalContinuations === "number" &&
    Number.isFinite(options.maxPostApprovalContinuations)
      ? Math.max(0, Math.floor(options.maxPostApprovalContinuations))
      : DEFAULT_MAX_POST_APPROVAL_CONTINUATIONS

  const emitStep = (step: MainControlStep) => {
    options.onStep?.({ ...step })
  }

  let settledNotified = false
  const hasPendingSteps = () =>
    currentSteps.some((item) => item.status === "approval_required" || item.status === "running")
  const notifySettledIfDone = async (): Promise<void> => {
    if (settledNotified || hasPendingSteps()) return
    settledNotified = true
    await options.onSettled?.()
  }

  return {
    registerPendingCall(call: ToolCall) {
      pendingCalls.set(call.id, call)
    },

    syncStepsAndDrafts(steps: MainControlStep[], drafts: MainControlDraft[]) {
      currentSteps = steps
      currentDrafts = drafts
      for (const step of currentSteps) {
        if (step.status === "approval_required" && !pendingCalls.has(step.callId)) {
          pendingCalls.set(step.callId, {
            id: step.callId,
            name: step.name,
            arguments: step.params ?? {},
          })
        }
      }
    },

    async approveToolCall(callId: string, signal?: AbortSignal): Promise<MainControlConfirmOutcome> {
      const step = currentSteps.find((item) => item.callId === callId)
      if (!step) {
        return {
          ok: false,
          approved: false,
          drafts: [...currentDrafts],
          error: `未找到待确认步骤 ${callId}`,
        }
      }
      if (step.status !== "approval_required") {
        return {
          ok: false,
          approved: false,
          step: { ...step },
          drafts: [...currentDrafts],
          error: `步骤 ${step.name} 当前状态为 ${step.status}，无法重复确认`,
        }
      }
      if (signal?.aborted) {
        step.status = "cancelled"
        step.error = "操作已取消"
        step.finishedAt = options.now()
        pendingCalls.delete(callId)
        emitStep(step)
        await notifySettledIfDone()
        return {
          ok: false,
          approved: false,
          step: { ...step },
          drafts: [...currentDrafts],
          error: step.error,
        }
      }
      try {
        return await executeApprovedConfirmStep({
          callId,
          step,
          options,
          currentSteps,
          currentDrafts,
          pendingCalls,
          emitStep,
          canContinueAfterApproval: (approvedCall) =>
            options.continueAfterApproval === true &&
            typeof options.onContinueAfterApproval === "function" &&
            isPostApprovalContinuationEligible(approvedCall) &&
            continuationsUsed < maxContinuations &&
            !signal?.aborted,
          claimContinuationIndex: () => {
            continuationsUsed += 1
            return continuationsUsed
          },
          signal,
        })
      } finally {
        await notifySettledIfDone()
      }
    },

    rejectToolCall(callId: string, reason = "用户已拒绝执行"): boolean {
      const step = currentSteps.find((item) => item.callId === callId)
      if (!step || (step.status !== "approval_required" && step.status !== "running")) {
        return false
      }
      pendingCalls.delete(callId)
      step.status = "cancelled"
      step.error = reason
      step.finishedAt = options.now()
      emitStep(step)
      void notifySettledIfDone()
      return true
    },

    cancelPendingSteps(reason = "操作已取消"): MainControlStep[] {
      const finishedAt = options.now()
      for (const step of currentSteps) {
        if (step.status === "running" || step.status === "approval_required") {
          step.status = "cancelled"
          if (!step.error) step.error = reason
          step.finishedAt = finishedAt
          pendingCalls.delete(step.callId)
          emitStep(step)
        }
      }
      void notifySettledIfDone()
      return currentSteps
    },
  }
}
