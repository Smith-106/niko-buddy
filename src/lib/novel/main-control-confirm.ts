/**
 * 主控 Agent 待确认写入步骤（confirm 权限）控制器。
 *
 * 将「预览态（approval_required）→ 人工批准/拒绝 → 真实执行/取消」从 main-control 装配函数拆出：
 * - approveToolCall 底层复用 approveConfirmedToolCall（forceExecute: true + callId 幂等）；
 * - rejectToolCall 与 cancelPendingSteps 保留真实 "cancelled" 状态，绝不伪装为 "done"。
 */
import type { ToolRegistry } from "@/lib/agent/registry"
import { approveConfirmedToolCall } from "@/lib/agent/tool-executor"
import type { AgentActivityEvent, AgentRunCallbacks, ToolCall } from "@/lib/agent/types"
import type { MainControlDraft, MainControlStep } from "./main-control"

export interface MainControlConfirmOutcome {
  ok: boolean
  approved: boolean
  step?: MainControlStep
  drafts: MainControlDraft[]
  error?: string
}

export interface MainControlConfirmControllerOptions {
  registry: ToolRegistry
  steps: MainControlStep[]
  drafts: MainControlDraft[]
  now: () => number
  onStep?: (step: MainControlStep) => void
  onActivityEvent?: (event: AgentActivityEvent) => void
  extractDrafts: (texts: readonly string[]) => MainControlDraft[]
}

export interface MainControlConfirmController {
  registerPendingCall: (call: ToolCall) => void
  syncStepsAndDrafts: (steps: MainControlStep[], drafts: MainControlDraft[]) => void
  approveToolCall: (callId: string, signal?: AbortSignal) => Promise<MainControlConfirmOutcome>
  rejectToolCall: (callId: string, reason?: string) => boolean
  cancelPendingSteps: (reason?: string) => MainControlStep[]
}

export function createMainControlConfirmController(
  options: MainControlConfirmControllerOptions,
): MainControlConfirmController {
  const pendingCalls = new Map<string, ToolCall>()
  let currentSteps = options.steps
  let currentDrafts = options.drafts

  const emitStep = (step: MainControlStep) => {
    options.onStep?.({ ...step })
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
        return {
          ok: false,
          approved: false,
          step: { ...step },
          drafts: [...currentDrafts],
          error: step.error,
        }
      }

      const call = pendingCalls.get(callId) ?? {
        id: step.callId,
        name: step.name,
        arguments: step.params ?? {},
      }
      step.status = "running"
      emitStep(step)

      const confirmCallbacks: AgentRunCallbacks = {
        onText: () => {},
        onToolCall: () => {},
        onToolResult: (_id, result) => {
          step.result = result
        },
        onToolError: (_id, err) => {
          step.error = err
        },
        onActivityEvent: (event) => options.onActivityEvent?.(event),
        onDone: () => {},
        onError: (err) => {
          step.error = err.message
        },
      }

      const executed = await approveConfirmedToolCall(
        call,
        options.registry,
        confirmCallbacks,
        signal,
      )
      pendingCalls.delete(callId)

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
          error: step.error,
        }
      }

      step.result = executed.record.result
      step.finishedAt = executed.record.finishedAt ?? options.now()

      if (executed.record.status === "done") {
        step.status = "done"
        delete step.error
        const newlyParsed = options.extractDrafts([executed.record.result])
        for (const item of newlyParsed) {
          if (!currentDrafts.some((existing) => existing.id === item.id)) {
            currentDrafts.push(item)
          }
        }
        emitStep(step)
        return {
          ok: true,
          approved: true,
          step: { ...step },
          drafts: [...currentDrafts],
        }
      }

      if (executed.record.status === "cancelled" || signal?.aborted) {
        step.status = "cancelled"
        step.error = executed.record.result || "操作已取消"
        emitStep(step)
        return {
          ok: false,
          approved: false,
          step: { ...step },
          drafts: [...currentDrafts],
          error: step.error,
        }
      }

      step.status = "error"
      step.error = executed.record.result
      emitStep(step)
      return {
        ok: false,
        approved: false,
        step: { ...step },
        drafts: [...currentDrafts],
        error: step.error,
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
      return currentSteps
    },
  }
}
