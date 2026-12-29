import type { ToolRegistry } from "./registry"
import type { AgentRunCallbacks, AgentRunRecord, ToolCall } from "./types"
import { TOOL_EXECUTE_TIMEOUT_MS } from "./types"
import { isToolErrorResult } from "./tool-result"
import { logger, toErrorMessage } from "@/lib/utils"
import { recordModuleHit } from "@/lib/novel/kernel"
import { registerProjectResetCallback } from "@/lib/project-reset-registry"

function withToolTimeout<T>(operation: Promise<T>, timeoutMs: number | undefined): Promise<T> {
  const resolvedTimeoutMs = timeoutMs ?? TOOL_EXECUTE_TIMEOUT_MS
  if (resolvedTimeoutMs <= 0) return operation
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("工具执行超时")), resolvedTimeoutMs)
    operation.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

export interface ExecuteAgentToolResult {
  record: AgentRunRecord["toolCalls"][number]
  responseText: string
  success: boolean
  /** finalizesRun 工具通过 onFinalContent 交付的终稿，取最后一次交付。 */
  finalContent?: string
}

function finalizeExecutedToolOutcome(
  call: ToolCall,
  record: AgentRunRecord["toolCalls"][number],
  callbacks: AgentRunCallbacks,
  startedAt: number,
  ok: boolean,
  responseText: string,
  finalContent?: string,
): ExecuteAgentToolResult {
  if (ok) {
    record.status = "done"
    callbacks.onToolResult(call.id, responseText)
  } else {
    record.status = "error"
    callbacks.onToolError(call.id, responseText)
  }
  callbacks.onToolEvent?.({
    type: ok ? "result" : "error",
    callId: call.id,
    name: call.name,
    params: call.arguments,
    result: responseText,
    timestamp: record.finishedAt,
  })
  recordModuleHit({
    path: "src/lib/agent/tool-executor.ts",
    at: record.finishedAt,
    ok,
    ms: Math.max(0, record.finishedAt - startedAt),
    detail: call.name,
  })
  return {
    record,
    responseText,
    success: ok,
    ...(finalContent ? { finalContent } : {}),
  }
}

export function rejectAgentToolCall(
  call: Pick<ToolCall, "id" | "name">,
  message: string,
  callbacks: AgentRunCallbacks,
): ExecuteAgentToolResult {
  const timestamp = Date.now()
  const params: Record<string, unknown> = {}
  const record: AgentRunRecord["toolCalls"][number] = {
    id: call.id,
    name: call.name,
    params,
    result: message,
    status: "error",
    startedAt: timestamp,
    finishedAt: timestamp,
  }
  callbacks.onToolCall({ id: call.id, name: call.name, arguments: params })
  callbacks.onToolEvent?.({
    type: "call_started",
    callId: call.id,
    name: call.name,
    params,
    timestamp,
  })
  callbacks.onToolError(call.id, message)
  callbacks.onToolEvent?.({
    type: "error",
    callId: call.id,
    name: call.name,
    params,
    result: message,
    timestamp,
  })
  return { record, responseText: message, success: false }
}

export async function executeAgentTool(
  call: ToolCall,
  registry: ToolRegistry,
  callbacks: AgentRunCallbacks,
  signal?: AbortSignal,
  opts?: { forceExecute?: boolean },
): Promise<ExecuteAgentToolResult> {
  const startedAt = Date.now()
  const record: AgentRunRecord["toolCalls"][number] = {
    id: call.id,
    name: call.name,
    params: call.arguments,
    result: "",
    status: "running",
    startedAt,
    finishedAt: startedAt,
  }
  callbacks.onToolCall(call)
  callbacks.onToolEvent?.({
    type: "call_started",
    callId: call.id,
    name: call.name,
    params: call.arguments,
    timestamp: startedAt,
  })

  const tool = registry.get(call.name)
  if (!tool) {
    const result = `错误: 未知工具 ${call.name}`
    record.result = result
    record.finishedAt = Date.now()
    return finalizeExecutedToolOutcome(call, record, callbacks, startedAt, false, result)
  }

  let deliveredFinalContent = ""
  let acceptFinalContent = true
  const executionContext = {
    callId: call.id,
    toolName: call.name,
    onToolEvent: callbacks.onToolEvent,
    onActivityEvent: callbacks.onActivityEvent,
    onRequestTrace: callbacks.onRequestTrace,
    onFinalContent: (content: string) => {
      if (!acceptFinalContent) return
      deliveredFinalContent = content
      callbacks.onFinalContent?.(content)
    },
  }
  let permission: "auto" | "confirm"
  try {
    permission =
      tool.resolvePermission?.(call.arguments)
      ?? tool.permission
      ?? (tool.category === "write" ? "confirm" : "auto")
  } catch (error) {
    // #140.2: 权限判定异常时收敛为失败态，避免工具永久卡在 running
    const errMsg = toErrorMessage(error)
    logger.warn("tool-executor", "resolvePermission threw", { tool: call.name, error: errMsg })
    const result = `权限校验失败：${errMsg}`
    record.result = result
    record.finishedAt = Date.now()
    return finalizeExecutedToolOutcome(call, record, callbacks, startedAt, false, result)
  }
  // J09 F-J09-01: opts.forceExecute 跳过 confirm 预览门——用于用户批准后的真实执行。
  if (permission === "confirm" && !opts?.forceExecute) {
    // 预览阶段绝不执行 tool.execute（防止未批准前产生磁盘/状态副作用），仅调用只读 generatePreview 或返回安全元数据摘要。
    acceptFinalContent = false
    try {
      const argsSummary = JSON.stringify(call.arguments ?? {}).slice(0, 240)
      const preview = tool.generatePreview
        ? await withToolTimeout(
            tool.generatePreview(call.arguments, signal, executionContext),
            tool.executeTimeoutMs,
          )
        : `即将执行需确认操作「${call.name}」（未提供预览生成器，尚未产生实际写入）。参数摘要：${argsSummary}`
      record.status = "approval_required"
      record.preview = preview
      record.result = preview
      record.finishedAt = Date.now()
      callbacks.onToolEvent?.({
        type: "approval_required",
        callId: call.id,
        name: call.name,
        params: call.arguments,
        result: preview,
        preview,
        timestamp: record.finishedAt,
      })
      return {
        record,
        responseText: `尚未执行：该操作需要用户确认。\n\n${preview}`,
        success: true,
      }
    } catch (error) {
      const result = `预览生成失败：${toErrorMessage(error)}`
      record.result = result
      record.finishedAt = Date.now()
      return finalizeExecutedToolOutcome(call, record, callbacks, startedAt, false, result)
    }
  }

  try {
    const result = await withToolTimeout(
      tool.execute(call.arguments, signal, executionContext),
      tool.executeTimeoutMs,
    )
    record.result = result
    record.finishedAt = Date.now()
    if (isToolErrorResult(result)) {
      return finalizeExecutedToolOutcome(call, record, callbacks, startedAt, false, result)
    }
    return finalizeExecutedToolOutcome(call, record, callbacks, startedAt, true, result, deliveredFinalContent)
  } catch (error) {
    const result = `错误: ${toErrorMessage(error)}`
    record.result = result
    record.finishedAt = Date.now()
    if (signal?.aborted) {
      record.status = "cancelled"
      callbacks.onToolEvent?.({ type: "cancelled", callId: call.id, name: call.name, params: call.arguments, timestamp: record.finishedAt })
      recordModuleHit({ path: "src/lib/agent/tool-executor.ts", at: record.finishedAt, ok: false, ms: Math.max(0, record.finishedAt - startedAt), detail: `${call.name} (cancelled)` })
      return { record, responseText: result, success: false }
    }
    return finalizeExecutedToolOutcome(call, record, callbacks, startedAt, false, result)
  }
}

// ─── J09 F-J09-01: confirm 工具批准执行通道 ───
// approval_required 是预览态(未执行)。本模块提供批准→真实执行的最小闭环,
// 供 UI 层在用户确认后调用,补齐「预览→批准→执行」门控链路。

/** 已批准并执行过的 callId——按会话/项目隔离并防重复批准导致重复执行(幂等,绑定 callId)。 */
const approvedCallIds = new Set<string>()

registerProjectResetCallback("agent:approved-tool-calls", () => {
  approvedCallIds.clear()
})

function buildApprovedCallKey(callId: string, scopeKey?: string): string {
  return scopeKey ? `${scopeKey}::${callId}` : callId
}

export function isToolCallApproved(callId: string, scopeKey?: string): boolean {
  return approvedCallIds.has(buildApprovedCallKey(callId, scopeKey))
}

/** 测试/会话重置时清空批准记录（可按 scopeKey 局部清理）。 */
export function resetApprovedToolCalls(scopeKey?: string): void {
  if (!scopeKey) {
    approvedCallIds.clear()
    return
  }
  const prefix = `${scopeKey}::`
  for (const key of approvedCallIds) {
    if (key.startsWith(prefix)) approvedCallIds.delete(key)
  }
}

/**
 * 批准并真实执行一个处于 approval_required 的 confirm 工具调用。
 * 幂等:同一 callId 已批准过则不再执行,返回 null。
 * 批准后走 executeAgentTool 的 forceExecute 路径(跳过 preview 直跑 execute)。
 */
export async function approveConfirmedToolCall(
  call: ToolCall,
  registry: ToolRegistry,
  callbacks: AgentRunCallbacks,
  signal?: AbortSignal,
  opts?: { scopeKey?: string },
): Promise<ExecuteAgentToolResult | null> {
  const key = buildApprovedCallKey(call.id, opts?.scopeKey)
  if (approvedCallIds.has(key)) return null
  approvedCallIds.add(key)
  return executeAgentTool(call, registry, callbacks, signal, { forceExecute: true })
}
