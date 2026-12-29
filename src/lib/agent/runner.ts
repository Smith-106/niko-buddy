import { isOutputTruncatedError } from "../llm-client"
import { streamChatManaged } from "../llm-stream"
import type { StreamCallbacks } from "../llm-client"
import type { AnthropicThinkingBlock } from "../llm-stream-parsers"
import { isFunctionCallingEnabled, providerUsesTextToolCalls } from "./config"
import { accumulateToolCalls, parseTextToolCalls } from "./tool-call-parser"
import { toOpenAITools, toOpenAIToolsWithDeferred, type OpenAIFunctionDef } from "./tools-schema"
import {
  DEFAULT_DEFER_TOOL_THRESHOLD,
  applyDeferredToolPolicy,
} from "./tool-defer-search"
import type { ToolRegistry } from "./registry"
import type { AgentConfig, AgentMessage, AgentRunCallbacks, AgentRunRecord, Tool, ToolCall, ToolCallDelta } from "./types"
import { DEFAULT_MAX_ROUNDS } from "./types"
import type { TaskBreakpoint } from "./task-breakpoint"
import {
  clearTaskBreakpoint,
  createTaskBreakpoint,
  saveTaskBreakpoint,
  updateBreakpointStage,
} from "./task-breakpoint"
import { getEffectiveMaxContextSize, type ChatMessage, type ToolCall as LlmToolCall } from "../llm-providers"
import { isReasoningDisabled, isReasoningOnlyResponseError, withReasoningDisabled } from "../reasoning-retry"
import { addLlmUsage, mergeLlmUsageSnapshot, type LlmUsage } from "../llm-usage"
import {
  estimateChatMessagesTokens,
  estimateRequestScaffoldTokens,
  resolveHysteresisCompactionPlan,
  trimChatMessagesToTokenBudget,
} from "../chat-request-budget"
import { logReasoningReplay, shouldLogReasoningReplay } from "../reasoning-replay-debug"
import { normalizePath } from "@/lib/path-utils"
import { ToolEvidenceLedger } from "./tool-evidence-ledger"
import { DEFAULT_TOOL_RESULT_CONTEXT_LIMIT } from "./tool-result"
import {
  RequiredToolsNotCalledError,
  buildRequiredToolNudgeMessage,
  missingRequiredToolsOnce,
} from "./required-tools-gate"
import { executeAgentTool, rejectAgentToolCall } from "./tool-executor"
import {
  executeRequiredToolFallback,
  isRequiredToolExecutionFulfilled,
} from "./required-tool-fallback"
import { withWritingWakeLock } from "../writing-wake-lock"
import { isFetchNetworkError } from "../tauri-fetch"
import { logger, toErrorMessage } from "@/lib/utils"
import { BreakpointCircuitBreaker, dedupeRoundToolCalls } from "./breakpoint-circuit-breaker"

export class ModelDoesNotSupportToolsError extends Error {
  constructor() {
    super("当前模型不支持工具调用")
    this.name = "ModelDoesNotSupportToolsError"
  }
}

const MAX_READ_TOOL_CONCURRENCY = 4

function injectTaskContractIntoFirstUser(messages: AgentMessage[], taskContract: string): void {
  const firstUserIndex = messages.findIndex((message) => message.role === "user")
  if (firstUserIndex < 0) {
    messages.push({ role: "user", content: taskContract })
    return
  }
  const firstUser = messages[firstUserIndex]!
  const prefixText = `${taskContract}\n\n`
  if (typeof firstUser.content === "string") {
    messages[firstUserIndex] = {
      ...firstUser,
      content: firstUser.content ? `${prefixText}${firstUser.content}` : taskContract,
    }
    return
  }
  messages[firstUserIndex] = {
    ...firstUser,
    content: [{ type: "text", text: prefixText }, ...firstUser.content],
  }
}

function attachTailBreakpoint(message: AgentMessage): AgentMessage | null {
  // #204.10：移除硬编码 cacheTtl: "5m"，让滚动断点默认继承频道 TTL（1h 频道不再被静默降级为 5m）
  if (typeof message.content === "string") {
    if (!message.content && message.role !== "tool") return null
    return {
      ...message,
      content: [{ type: "text", text: message.content, cacheControl: true }],
    }
  }
  const lastTextIndex = (() => {
    for (let i = message.content.length - 1; i >= 0; i -= 1) {
      if (message.content[i]?.type === "text") return i
    }
    return -1
  })()
  if (lastTextIndex < 0) return null
  const block = message.content[lastTextIndex]
  if (!block || block.type !== "text") return null
  const cloned = message.content.slice()
  cloned[lastTextIndex] = { ...block, cacheControl: true }
  return { ...message, content: cloned }
}

function applyRollingTailCacheBreakpoint(messages: AgentMessage[], round: number): ChatMessage[] {
  if (round < 1) return messages as ChatMessage[]
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const candidate = messages[i]
    if (!candidate || candidate.role === "system") continue
    const patched = attachTailBreakpoint(candidate)
    if (!patched) continue
    const copy = messages.slice()
    copy[i] = patched
    return copy as ChatMessage[]
  }
  return messages as ChatMessage[]
}

async function runWithConcurrencyLimit<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let nextIndex = 0
  const workerCount = Math.min(Math.max(1, limit), items.length)
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < items.length) {
        const current = nextIndex
        nextIndex += 1
        results[current] = await worker(items[current]!, current)
      }
    }),
  )
  return results
}

/**
 * 必调工具 nudge 的预算上限（RVF-02）。
 *
 * 「先 nudge」必须保留 —— 模型要有机会看到 nudge 后自己补上必调工具，否则退回
 * 「静默代跑」。但 nudge 的代价是一整轮完整生成：章节写作的 run_chapter_workflow 是
 * `executeTimeoutMs: 0`（无轮内截止），每轮都是整章级正文。不设上限时，弱模型或走
 * 文本式 tool_call 的模型会连打 maxRounds 次全量正文（chat 默认 15 轮、main-control
 * 默认 8 轮），把「必调工具永不调用」的失败成本从「1 轮 + 兜底」放大到
 * 「maxRounds 轮 + 兜底」。
 *
 * 取 2 的理由：一次 nudge 足以纠正「忘了调」，第二次覆盖「格式抖动 / tool_call 解析
 * 失败 / 上下文被裁剪后重来」这类一次性的非确定性失败；再往上第三、第四次对确定性
 * 失败模式的边际收益接近 0，而每次仍然是整章级开销。因此预算用尽仍未调工具就立刻
 * 交给确定性兜底，让最坏情况固定为 1 + 2 = 3 次模型调用，与 maxRounds 无关。
 *
 * 注意：`nudgesUsed` 诊断字段需要扩展 types.ts 的 `RequiredToolRunDiagnostics`，本轮
 * 文件所有权只覆盖 runner.ts / runner.spec.ts，故留待后续单独补。
 */
export const REQUIRED_TOOL_NUDGE_MAX = 2

function messageContentText(content: AgentMessage["content"]): string {
  if (typeof content === "string") return content
  return content
    .map((block) => (block.type === "text" ? block.text : ""))
    .join("")
}

/**
 * 取出本轮可回放的思考块（按 index 顺序，滤掉稀疏空洞与不完整的块）。
 *
 * 两条丢弃规则：
 *  - `roundThinkingBlocks` 按 content block 的 index 存放，中间夹着 text /
 *    tool_use 块，所以一定有空洞。
 *  - `thinking` 块没有 `signature` 就不能回放：signature 是服务端签发的凭证，
 *    缺了它回传反而会被拒。`redacted_thinking` 靠 `data` 回放。
 */
function collectThinkingBlocks(blocks: AnthropicThinkingBlock[]): AnthropicThinkingBlock[] {
  const result: AnthropicThinkingBlock[] = []
  for (const block of blocks) {
    if (!block) continue
    if (block.type === "redacted_thinking") {
      if (block.data) result.push({ type: "redacted_thinking", data: block.data })
      continue
    }
    if (!block.signature) continue
    result.push({ type: "thinking", thinking: block.thinking ?? "", signature: block.signature })
  }
  return result
}

interface AgentRunContext {
  config: AgentConfig
  registry: ToolRegistry
  callbacks: AgentRunCallbacks
  signal?: AbortSignal
  record: AgentRunRecord
  workingMessages: AgentMessage[]
  finalText: string
  maxRounds: number
  projectPath?: string
  taskGoal: string
  requiredTools: string[]
  satisfiedRequiredTools: Set<string>
  fallbackConvergenceChecked: boolean
  requiredToolNudgesUsed: number
  evidenceLedger: ToolEvidenceLedger
  taskBreakpoint: TaskBreakpoint | null
  breakpointBreaker: BreakpointCircuitBreaker
  wireTools: OpenAIFunctionDef[]
  pinnedTools: Tool[]
  deferredTools: Tool[]
  availableNonVirtualToolNames: ReadonlySet<string>
}

interface RoundStreamState {
  toolCallDeltas: ToolCallDelta[]
  roundThinkingBlocks: AnthropicThinkingBlock[]
  roundText: string
  roundReasoningContent: string
  roundFinished: boolean
  streamError?: Error
  roundUsage?: LlmUsage
}

interface PendingBreakpointSave {
  snapshot: TaskBreakpoint
  breaker: BreakpointCircuitBreaker
  onDegraded: (errorMessage: string, consecutiveFailures: number) => void
}

interface BreakpointWriterState {
  inFlight: Promise<void> | null
  pendingSave: PendingBreakpointSave | null
  pendingClear: boolean
  clearWaiters: Array<() => void>
}

const breakpointWriters = new Map<string, BreakpointWriterState>()

function getOrCreateBreakpointWriter(key: string): BreakpointWriterState {
  let writer = breakpointWriters.get(key)
  if (!writer) {
    writer = {
      inFlight: null,
      pendingSave: null,
      pendingClear: false,
      clearWaiters: [],
    }
    breakpointWriters.set(key, writer)
  }
  return writer
}

function clearPendingSaveForBreaker(
  writer: BreakpointWriterState,
  breaker: BreakpointCircuitBreaker,
): void {
  if (writer.pendingSave?.breaker === breaker) {
    writer.pendingSave = null
  }
}

function drainBreakpointWriter(
  key: string,
  projectPath: string,
  scope: string | undefined,
  writer: BreakpointWriterState,
): void {
  if (writer.inFlight) return
  const loop = async () => {
    try {
      while (writer.pendingClear || writer.pendingSave) {
        if (writer.pendingClear) {
          writer.pendingClear = false
          const waiters = writer.clearWaiters.splice(0, writer.clearWaiters.length)
          try {
            await clearTaskBreakpoint(projectPath, scope)
          } catch (err) {
            // clearTaskBreakpoint 内部已吞掉错误，这里保持双保险
            logger.warn("agent-runner", "failed to clear persisted task breakpoint (non-fatal)", {
              error: toErrorMessage(err),
            })
          }
          for (const resolve of waiters) resolve()
          continue
        }
        const entry = writer.pendingSave
        writer.pendingSave = null
        if (!entry || entry.breaker.isTripped()) continue
        try {
          await saveTaskBreakpoint(projectPath, entry.snapshot, scope)
          entry.breaker.recordSuccess()
        } catch (err) {
          // 断点保存失败不应中断当前 AI 会话；连续失败达到阈值时熔断并一次性向宿主发射降级事件
          const errMessage = toErrorMessage(err)
          const outcome = entry.breaker.recordFailure(errMessage)
          if (outcome.shouldNotify) {
            clearPendingSaveForBreaker(writer, entry.breaker)
            logger.error(
              "agent-runner",
              "task breakpoint persistence tripped circuit breaker; degraded for current run",
              { consecutiveFailures: outcome.consecutiveFailures, error: outcome.lastError },
            )
            entry.onDegraded(outcome.lastError ?? errMessage, outcome.consecutiveFailures)
          } else {
            logger.warn("agent-runner", "failed to persist task breakpoint (non-fatal)", {
              error: errMessage,
            })
          }
        }
      }
    } finally {
      writer.inFlight = null
      if (!writer.pendingClear && !writer.pendingSave && writer.clearWaiters.length === 0) {
        breakpointWriters.delete(key)
      } else {
        drainBreakpointWriter(key, projectPath, scope, writer)
      }
    }
  }
  writer.inFlight = loop()
}

function persistTaskBreakpointSafely(ctx: AgentRunContext): void {
  if (!ctx.projectPath || !ctx.taskBreakpoint || ctx.breakpointBreaker.isTripped()) return
  const scope = ctx.config.breakpointScope
  const key = `${normalizePath(ctx.projectPath)}::${scope ?? ""}`
  const writer = getOrCreateBreakpointWriter(key)
  writer.pendingSave = {
    snapshot: ctx.taskBreakpoint,
    breaker: ctx.breakpointBreaker,
    onDegraded: (errorMessage, consecutiveFailures) => {
      ctx.callbacks.onActivityEvent?.({
        id: `bp_degraded_${Date.now()}`,
        stageId: "breakpoint",
        kind: "breakpoint_persistence_degraded",
        title: "断点持久化已降级",
        content: `任务断点连续 ${consecutiveFailures} 次落盘失败，本次运行暂停后续断点写入：${errorMessage}`,
        timestamp: Date.now(),
      })
    },
  }
  drainBreakpointWriter(key, ctx.projectPath, scope, writer)
}

async function clearPersistedBreakpointSafely(
  projectPath: string | undefined,
  scope?: string,
): Promise<void> {
  if (!projectPath) return
  const key = `${normalizePath(projectPath)}::${scope ?? ""}`
  const writer = getOrCreateBreakpointWriter(key)
  // 取消队列中尚未落盘的陈旧快照，并保证在途保存结束后再执行清理
  writer.pendingSave = null
  writer.pendingClear = true
  await new Promise<void>((resolve) => {
    writer.clearWaiters.push(resolve)
    drainBreakpointWriter(key, projectPath, scope, writer)
  })
}

function refreshRequiredToolDiagnostics(ctx: AgentRunContext): void {
  const diagnostics = ctx.record.requiredToolDiagnostics
  if (!diagnostics) return
  diagnostics.satisfiedTools = [...ctx.satisfiedRequiredTools]
  diagnostics.missingTools = ctx.requiredTools.filter(
    (name) => !ctx.satisfiedRequiredTools.has(name),
  )
}

function missingRequiredToolsForContext(ctx: AgentRunContext, toolsEnabled: boolean): string[] {
  return missingRequiredToolsOnce({
    requiredToolsOnce: ctx.requiredTools,
    availableToolNames: ctx.availableNonVirtualToolNames,
    calledToolNames: ctx.satisfiedRequiredTools,
    toolsEnabled,
  })
}

function cancelAbortedAgentRun(record: AgentRunRecord, callbacks: AgentRunCallbacks): AgentRunRecord {
  for (const tc of record.toolCalls) {
    if (tc.status === "running") {
      tc.status = "cancelled"
      tc.finishedAt = Date.now()
      callbacks.onToolEvent?.({
        type: "cancelled",
        callId: tc.id,
        name: tc.name,
        params: tc.params,
        timestamp: tc.finishedAt,
      })
    }
  }
  const abortError =
    typeof DOMException !== "undefined"
      ? new DOMException("操作已取消", "AbortError")
      : Object.assign(new Error("操作已取消"), { name: "AbortError" })
  callbacks.onError(abortError)
  return record
}

async function attemptRequiredToolFallbackForRun(
  ctx: AgentRunContext,
): Promise<"success" | "error" | "unavailable"> {
  if (ctx.fallbackConvergenceChecked) return "unavailable"
  ctx.fallbackConvergenceChecked = true
  const toolsEnabled = ctx.availableNonVirtualToolNames.size > 0
  const missing = missingRequiredToolsForContext(ctx, toolsEnabled)
  refreshRequiredToolDiagnostics(ctx)
  if (missing.length === 0) return "success"

  const fallback = await executeRequiredToolFallback({
    missingTools: missing,
    taskGoal: ctx.taskGoal,
    registry: ctx.registry,
    callbacks: { ...ctx.callbacks },
    record: ctx.record,
    signal: ctx.signal,
  })
  const diagnostics = ctx.record.requiredToolDiagnostics
  if (!fallback.attempted) {
    if (diagnostics) diagnostics.fallbackStatus = "unavailable"
    return "unavailable"
  }
  if (diagnostics) {
    diagnostics.fallbackAttempted = true
    diagnostics.fallbackTool = fallback.toolName
  }
  if (fallback.error) {
    if (diagnostics) {
      diagnostics.fallbackStatus = "error"
      diagnostics.fallbackError = fallback.error.message
    }
    refreshRequiredToolDiagnostics(ctx)
    await clearPersistedBreakpointSafely(ctx.projectPath, ctx.config.breakpointScope)
    ctx.callbacks.onError(fallback.error)
    return "error"
  }

  fallback.satisfiedTools.forEach((name) => ctx.satisfiedRequiredTools.add(name))
  refreshRequiredToolDiagnostics(ctx)
  if (diagnostics) diagnostics.fallbackStatus = "success"
  if (fallback.finalContent) {
    ctx.finalText = fallback.finalContent
    ctx.record.finalText = ctx.finalText
    await clearPersistedBreakpointSafely(ctx.projectPath, ctx.config.breakpointScope)
    ctx.callbacks.onDone()
    return "success"
  }
  return missingRequiredToolsForContext(ctx, toolsEnabled).length === 0 ? "success" : "unavailable"
}

function initAgentRunContext(
  config: AgentConfig,
  registry: ToolRegistry,
  messages: AgentMessage[],
  callbacks: AgentRunCallbacks,
  signal?: AbortSignal,
): AgentRunContext {
  const record: AgentRunRecord = { toolCalls: [], roundsUsed: 0, finalText: "" }
  const workingMessages = [...messages]
  const maxRounds = config.maxRounds || DEFAULT_MAX_ROUNDS
  const projectPath = config.projectPath
  const taskGoal =
    config.taskGoal ||
    messageContentText([...messages].reverse().find((m) => m.role === "user")?.content ?? "") ||
    "未命名任务"
  const taskContract = `## 任务契约\n初始任务目标：${taskGoal.slice(0, 1800)}\n执行过程中不得因历史裁剪丢失该目标；当前用户新要求优先。`
  const requiredTools = [...new Set((config.requiredToolsOnce ?? []).filter((name) => name.trim()))]
  if (requiredTools.length > 0) {
    record.requiredToolDiagnostics = {
      requiredTools,
      satisfiedTools: [],
      missingTools: [...requiredTools],
      fallbackAttempted: false,
      provider: config.llmConfig.provider,
      model: config.modelId?.trim() || config.llmConfig.model,
      reasoningMode: config.requestOverrides?.reasoning?.mode ?? config.llmConfig.reasoning?.mode ?? "auto",
      roundsUsed: 0,
      finishReasons: [],
      observedToolCalls: [],
    }
  }
  // Wave 1.2: 任务契约下沉到首条 user 消息，保持 static system 前缀逐字节稳定。
  injectTaskContractIntoFirstUser(workingMessages, taskContract)
  const evidenceLedger = new ToolEvidenceLedger(config.toolResultContextLimit ?? DEFAULT_TOOL_RESULT_CONTEXT_LIMIT)
  const taskBreakpoint: TaskBreakpoint | null = projectPath
    ? createTaskBreakpoint({ taskGoal, currentStage: "agent_round_1" })
    : null
  const toolsAllowed = isFunctionCallingEnabled(config.llmConfig) && config.tools.length > 0
  const hasExplicitDeferred = config.tools.some((tool) => tool.deferLoading === true)
  const deferPolicy =
    toolsAllowed && (hasExplicitDeferred || config.tools.length > DEFAULT_DEFER_TOOL_THRESHOLD)
      ? applyDeferredToolPolicy(config.tools)
      : { pinnedTools: config.tools, deferredTools: [] as Tool[], searchTool: null, usedDefer: false }
  // #140.1: 复用 ToolRegistry 时强制覆盖 tool_search，避免保留旧项目/旧轮次的 deferredTools 闭包
  if (deferPolicy.searchTool) {
    registry.register(deferPolicy.searchTool)
  }
  const wireTools = toolsAllowed
    ? (deferPolicy.usedDefer
        ? toOpenAIToolsWithDeferred(deferPolicy.pinnedTools, deferPolicy.deferredTools, workingMessages)
        : toOpenAITools(config.tools))
    : []
  const availableNonVirtualToolNames = new Set(
    config.tools.filter((tool) => tool.category !== "virtual").map((tool) => tool.name),
  )

  return {
    config,
    registry,
    callbacks,
    signal,
    record,
    workingMessages,
    finalText: "",
    maxRounds,
    projectPath,
    taskGoal,
    requiredTools,
    satisfiedRequiredTools: new Set<string>(),
    fallbackConvergenceChecked: false,
    requiredToolNudgesUsed: 0,
    evidenceLedger,
    taskBreakpoint,
    breakpointBreaker: new BreakpointCircuitBreaker(),
    wireTools,
    pinnedTools: deferPolicy.pinnedTools,
    deferredTools: deferPolicy.deferredTools,
    availableNonVirtualToolNames,
  }
}

function buildRoundStreamCallbacks(
  round: number,
  ctx: AgentRunContext,
): { state: RoundStreamState; streamCallbacks: StreamCallbacks } {
  const state: RoundStreamState = {
    toolCallDeltas: [],
    roundThinkingBlocks: [],
    roundText: "",
    roundReasoningContent: "",
    roundFinished: false,
  }
  const observedByIndex = new Map<number, { round: number; index: number; name?: string }>()
  const streamCallbacks: StreamCallbacks = {
    onToken: (t: string) => {
      state.roundText += t
    },
    onReasoningToken: (t: string) => {
      state.roundReasoningContent += t
      ctx.callbacks.onReasoningToken?.(t)
    },
    onToolCallDelta: (delta: ToolCallDelta) => {
      if (state.roundFinished) return
      state.toolCallDeltas.push(delta)
      const diagnostics = ctx.record.requiredToolDiagnostics
      if (!diagnostics) return
      const existing = observedByIndex.get(delta.index)
      if (existing) {
        if (delta.name) existing.name = delta.name
      } else {
        const entry: { round: number; index: number; name?: string } = {
          round: round + 1,
          index: delta.index,
          ...(delta.name ? { name: delta.name } : {}),
        }
        observedByIndex.set(delta.index, entry)
        diagnostics.observedToolCalls.push(entry)
      }
    },
    // 思考块按 content block 的 index 累积：start 建块，text/signature 追加。
    // signature 可能分多片到达，必须拼完整才能回放。
    onThinkingDelta: (delta) => {
      const existing = state.roundThinkingBlocks[delta.index]
      if (delta.kind === "block_start") {
        state.roundThinkingBlocks[delta.index] = { ...delta.block }
        return
      }
      if (!existing) return
      if (delta.kind === "text") {
        existing.thinking = (existing.thinking ?? "") + delta.text
        return
      }
      existing.signature = (existing.signature ?? "") + delta.signature
    },
    onFinishReason: (reason: string) => {
      const finishReasons = ctx.record.requiredToolDiagnostics?.finishReasons
      if (finishReasons && finishReasons[finishReasons.length - 1] !== reason) {
        finishReasons.push(reason)
      }
    },
    onUsage: (usage) => {
      const snapshot: LlmUsage = {
        inputTokens: usage.input,
        outputTokens: usage.output,
        totalTokens: usage.input + usage.output,
        ...(typeof usage.cachedInput === "number" && Number.isFinite(usage.cachedInput) && usage.cachedInput >= 0
          ? { cachedInputTokens: usage.cachedInput }
          : {}),
        ...(usage.cacheWriteInput !== undefined && usage.cacheWriteInput > 0
          ? { cacheWriteInputTokens: usage.cacheWriteInput }
          : {}),
      }
      state.roundUsage = mergeLlmUsageSnapshot(state.roundUsage, snapshot)
    },
    onUserMemoryDecision: (decision: { memoryKey: string; action: "accept" | "reject" }) => {
      if (ctx.record.userMemoryDecision === undefined) {
        ctx.record.userMemoryDecision = decision as never
        ctx.callbacks.onUserMemoryDecision?.(decision as never)
      }
    },
    onDone: () => {
      if (state.roundFinished) return
      state.roundFinished = true
    },
    onError: (err: Error) => {
      state.streamError = err
    },
  }
  return { state, streamCallbacks }
}

function isToolUnsupportedError(err: unknown): boolean {
  if (err instanceof Error && err.name === "AbortError") return false
  if (isFetchNetworkError(err)) return false
  const msg = toErrorMessage(err)
  if (/\b(?:401|403|429)\b|unauthorized|forbidden|rate[\s_-]*limit|too many requests|quota|aborted|cancelled|canceled/i.test(msg)) {
    return false
  }
  return /function[\s_.-]*call|tool_choice|tools?\s+(?:is|are)\s+not\s+supported|does\s+not\s+support\s+(?:function|tools?)|unsupported\s+(?:function|tools?|tool_choice)|不支持\s*(?:工具|function\s*call|FunctionCall)/i.test(msg)
}

async function invokeStreamRoundOnce(
  ctx: AgentRunContext,
  round: number,
  streamCallbacks: StreamCallbacks,
  requestOverrides: AgentConfig["requestOverrides"],
): Promise<void> {
  // P1 缓存×压缩协同：82%→55% 双水位滞后压缩（含工具脚手架预算）。
  // 未触及 82% 高水位时保持消息前缀原样不动（零截断，护住前缀缓存）；
  // 超过 82% 时一次性压回 55% 低水位，为后续多轮工具循环留出稳定追加缓冲带。
  const effectiveContext = getEffectiveMaxContextSize(ctx.config.llmConfig)
  const scaffoldTokens = estimateRequestScaffoldTokens(requestOverrides?.tools)
  const hysteresisPlan = resolveHysteresisCompactionPlan(
    ctx.workingMessages as ChatMessage[],
    {
      maxContextTokens: effectiveContext,
      scaffoldTokens,
    },
  )
  let compacted: AgentMessage[]
  try {
    compacted = trimChatMessagesToTokenBudget(
      ctx.workingMessages as ChatMessage[],
      hysteresisPlan.effectiveMessageBudget,
    ) as AgentMessage[]
  } catch {
    // streamChat retries with a 512-token output floor before giving up;
    // surface a readable reason instead of the bare budget error.
    throw new Error(
      "模型上下文不足：当前对话即使压缩后仍放不下系统提示与最新请求。请缩短输入，或在设置中调高该模型的上下文窗口。",
    )
  }
  if (hysteresisPlan.shouldCompact) {
    logger.info("AgentRunner", "Hysteresis compaction triggered (82% -> 55%)", {
      round,
      tokensBefore: hysteresisPlan.totalEstimatedTokens,
      tokensAfter: estimateChatMessagesTokens(compacted as ChatMessage[]) + hysteresisPlan.scaffoldTokens,
      triggerTokens: hysteresisPlan.triggerTokens,
      targetTokens: hysteresisPlan.targetTokens,
    })
  }
  if (compacted !== ctx.workingMessages) {
    ctx.workingMessages.splice(0, ctx.workingMessages.length, ...compacted)
  }
  // Wave 1.2: 多轮工具调用在发送副本上挂滚动尾断点（BP4），不污染 workingMessages 历史状态。
  const messagesForWire = applyRollingTailCacheBreakpoint(ctx.workingMessages, round)
  await streamChatManaged(
    ctx.config.llmConfig,
    messagesForWire,
    streamCallbacks,
    ctx.signal,
    requestOverrides,
    { source: "AgentRunner" },
  )
}

async function streamRoundWithFallbacks(
  ctx: AgentRunContext,
  round: number,
  state: RoundStreamState,
  streamCallbacks: StreamCallbacks,
): Promise<{ terminatedRecord?: AgentRunRecord; hasOpenaiTools: boolean }> {
  let openaiTools = ctx.wireTools.length > 0 ? ctx.wireTools : undefined
  let attemptedToolsFallback = false
  const buildRequestOverrides = (baseOverrides = ctx.config.requestOverrides) =>
    openaiTools
      ? { ...baseOverrides, tools: openaiTools, toolChoice: "auto" as const }
      : baseOverrides
  let requestOverrides = buildRequestOverrides()

  const failToolsUnsupported = () => {
    ctx.callbacks.onError(new ModelDoesNotSupportToolsError())
    return { terminatedRecord: ctx.record, hasOpenaiTools: Boolean(openaiTools) }
  }
  const failAfterToolsFallback = (err: unknown) => {
    // DEF-050: 去工具重试本身失败时，仅在重试错误仍属于“模型不支持工具”且未取消时才上报 ModelDoesNotSupportToolsError；
    // AbortError / 401 / 403 / 429 / 网络断连 / 下游故障一律原样透传，避免错误语义塌缩。
    if (!ctx.signal?.aborted && isToolUnsupportedError(err)) {
      return failToolsUnsupported()
    }
    ctx.callbacks.onError(err instanceof Error ? err : new Error(String(err)))
    return { terminatedRecord: ctx.record, hasOpenaiTools: Boolean(openaiTools) }
  }
  const resetRoundBuffer = () => {
    // #140.1: 重试清空缓冲前先累加首轮已计费 Token，防止丢失计费统计
    if (state.roundUsage) {
      ctx.record.lastRequestUsage = { ...state.roundUsage }
      ctx.record.usage = addLlmUsage(ctx.record.usage, state.roundUsage)
    }
    state.roundText = ""
    state.roundReasoningContent = ""
    state.roundThinkingBlocks.length = 0
    state.toolCallDeltas.splice(0, state.toolCallDeltas.length)
    state.roundFinished = false
    state.streamError = undefined
    state.roundUsage = undefined
  }
  const retryWithoutTools = async () => {
    attemptedToolsFallback = true
    openaiTools = undefined
    // #140.1: 同步清空 ctx.wireTools 与 deferredTools，避免后续 nudge 轮次继续附带工具重复触发 400
    ctx.wireTools = []
    ctx.deferredTools = []
    resetRoundBuffer()
    requestOverrides = buildRequestOverrides(ctx.config.requestOverrides)
    await invokeStreamRoundOnce(ctx, round, streamCallbacks, requestOverrides)
  }

  try {
    await invokeStreamRoundOnce(ctx, round, streamCallbacks, requestOverrides)
  } catch (err) {
    if (openaiTools && isToolUnsupportedError(err)) {
      try {
        await retryWithoutTools()
      } catch (retryErr) {
        logger.warn("agent-runner", "retry without tools failed after unsupported-tools error", {
          error: toErrorMessage(retryErr),
        })
        return failAfterToolsFallback(retryErr)
      }
    } else {
      ctx.callbacks.onError(err instanceof Error ? err : new Error(String(err)))
      return { terminatedRecord: ctx.record, hasOpenaiTools: Boolean(openaiTools) }
    }
  }

  if (state.streamError && openaiTools && isToolUnsupportedError(state.streamError)) {
    try {
      await retryWithoutTools()
    } catch (retryErr) {
      logger.warn("agent-runner", "retry without tools failed after streamError", {
        error: toErrorMessage(retryErr),
      })
      return failAfterToolsFallback(retryErr)
    }
  }

  if (
    state.streamError &&
    isReasoningOnlyResponseError(state.streamError) &&
    !isReasoningDisabled(ctx.config.llmConfig, requestOverrides)
  ) {
    resetRoundBuffer()
    requestOverrides = buildRequestOverrides(withReasoningDisabled(ctx.config.requestOverrides))
    try {
      await invokeStreamRoundOnce(ctx, round, streamCallbacks, requestOverrides)
    } catch (err) {
      ctx.callbacks.onError(err instanceof Error ? err : new Error(String(err)))
      return { terminatedRecord: ctx.record, hasOpenaiTools: Boolean(openaiTools) }
    }
  }

  if (state.roundUsage) {
    ctx.record.lastRequestUsage = { ...state.roundUsage }
    ctx.record.usage = addLlmUsage(ctx.record.usage, state.roundUsage)
  }

  if (state.streamError) {
    if (attemptedToolsFallback) {
      return failAfterToolsFallback(state.streamError)
    }
    // Token-limit truncation: keep the partial round text so callers
    // can show it and offer continuation, instead of dropping the
    // whole round on the floor.
    if (
      isOutputTruncatedError(state.streamError) &&
      state.toolCallDeltas.length === 0 &&
      state.roundText.trim()
    ) {
      ctx.finalText = state.roundText
      ctx.record.finalText = ctx.finalText
      ctx.callbacks.onText(state.roundText)
    }
    ctx.callbacks.onError(state.streamError)
    return { terminatedRecord: ctx.record, hasOpenaiTools: Boolean(openaiTools) }
  }

  return { hasOpenaiTools: Boolean(openaiTools) }
}

function parseRoundToolCalls(
  ctx: AgentRunContext,
  state: RoundStreamState,
  hasOpenaiTools: boolean,
): LlmToolCall[] {
  // Check for tool calls (native deltas, or text JSON for cursor-cli bridge).
  // 原子排空本轮 delta 队列，并对重复 toolCallId 去重（防御重复 finish/重复派发）。
  const drainedDeltas = state.toolCallDeltas.splice(0, state.toolCallDeltas.length)
  let toolCalls = accumulateToolCalls(drainedDeltas)
  if (
    toolCalls.length === 0 &&
    hasOpenaiTools &&
    providerUsesTextToolCalls(ctx.config.llmConfig.provider)
  ) {
    const parsed = parseTextToolCalls(
      state.roundText,
      ctx.availableNonVirtualToolNames,
    )
    if (parsed.toolCalls.length > 0) {
      toolCalls = parsed.toolCalls
      state.roundText = parsed.residualText
    }
  }
  const { unique, droppedIds } = dedupeRoundToolCalls(toolCalls)
  if (droppedIds.length > 0) {
    logger.warn("agent-runner", "deduplicated duplicate tool_call ids in single round", {
      droppedIds,
    })
  }
  return unique
}

async function handleNoToolCallsRound(
  ctx: AgentRunContext,
  state: RoundStreamState,
  round: number,
  hasOpenaiTools: boolean,
): Promise<AgentRunRecord | null> {
  const missingRequired = missingRequiredToolsForContext(ctx, hasOpenaiTools)
  refreshRequiredToolDiagnostics(ctx)
  if (missingRequired.length > 0) {
    // DEC-R1=A + RVF-02：nudge 先、兜底后，但 nudge 有预算上限。
    const isLastRound = round >= ctx.maxRounds - 1
    const nudgeBudgetExhausted = ctx.requiredToolNudgesUsed >= REQUIRED_TOOL_NUDGE_MAX
    if (isLastRound || nudgeBudgetExhausted) {
      const fallbackOutcome = await attemptRequiredToolFallbackForRun(ctx)
      if (fallbackOutcome === "success" || fallbackOutcome === "error") return ctx.record
      await clearPersistedBreakpointSafely(ctx.projectPath, ctx.config.breakpointScope)
      ctx.callbacks.onError(new RequiredToolsNotCalledError(missingRequired))
      return ctx.record
    }
    const nudgeThinking = collectThinkingBlocks(state.roundThinkingBlocks)
    if (state.roundText.trim() || state.roundReasoningContent.trim() || nudgeThinking.length > 0) {
      ctx.workingMessages.push({
        role: "assistant",
        content: state.roundText || "",
        ...(state.roundReasoningContent.trim() ? { reasoning_content: state.roundReasoningContent } : {}),
        ...(nudgeThinking.length > 0 ? { thinking_blocks: nudgeThinking } : {}),
      })
    }
    // nudge 尽量并入尾部已有的 system，保证协议级不变量「system 不紧跟 system」。
    // 使用浅拷贝替换元素而非就地改写，确保 WeakMap token 估算缓存 100% 健全。
    const nudgeContent = buildRequiredToolNudgeMessage(missingRequired)
    const lastIdx = ctx.workingMessages.length - 1
    const lastMessage = lastIdx >= 0 ? ctx.workingMessages[lastIdx] : undefined
    if (lastMessage && lastMessage.role === "system" && typeof lastMessage.content === "string") {
      ctx.workingMessages[lastIdx] = {
        ...lastMessage,
        content: `${lastMessage.content}\n\n${nudgeContent}`,
      }
    } else {
      ctx.workingMessages.push({ role: "system", content: nudgeContent })
    }
    ctx.requiredToolNudgesUsed += 1
    return null
  }

  ctx.finalText = state.roundText
  ctx.record.finalText = ctx.finalText
  if (state.roundText) ctx.callbacks.onText(state.roundText)
  await clearPersistedBreakpointSafely(ctx.projectPath, ctx.config.breakpointScope)
  ctx.callbacks.onDone()
  return ctx.record
}

function recordAssistantToolCallMessage(
  ctx: AgentRunContext,
  state: RoundStreamState,
  toolCalls: LlmToolCall[],
  round: number,
): void {
  // Add assistant message with tool calls.
  // 只回传非空思考：DeepSeek thinking 把空串当成没传，会 400。
  const thinkingBlocks = collectThinkingBlocks(state.roundThinkingBlocks)
  const assistantMsg: AgentMessage = {
    role: "assistant",
    content: state.roundText || "",
    tool_calls: toolCalls.map((c) => ({
      id: c.id ?? `tc-${Date.now()}-${c.function.name}`,
      type: "function" as const,
      function: c.function,
    })),
    ...(state.roundReasoningContent.trim() ? { reasoning_content: state.roundReasoningContent } : {}),
    ...(thinkingBlocks.length > 0 ? { thinking_blocks: thinkingBlocks } : {}),
  }
  const reasoningMode = ctx.config.requestOverrides?.reasoning?.mode ?? ctx.config.llmConfig.reasoning?.mode ?? "auto"
  const reasoningAnomaly =
    reasoningMode !== "off"
    && reasoningMode !== "auto"
    && state.roundReasoningContent.trim().length === 0
    && thinkingBlocks.length === 0
  if (shouldLogReasoningReplay("agent.round.tool_assistant", reasoningAnomaly)) {
    logReasoningReplay(
      "agent.round.tool_assistant",
      {
        round: round + 1,
        contentLen: (state.roundText || "").length,
        reasoningLen: state.roundReasoningContent.length,
        toolNames: toolCalls.map((call) => call.function.name),
        workingMessageCount: ctx.workingMessages.length + 1,
        ...(reasoningAnomaly ? { anomaly: true } : {}),
      },
      { anomaly: reasoningAnomaly },
    )
  }
  ctx.workingMessages.push(assistantMsg)
}

function canRunConcurrently(tool: Tool | undefined, params: Record<string, unknown>): boolean {
  if (!tool) return false
  if (tool.category === "write") return false
  let effectivePermission = tool.permission
  if (tool.resolvePermission) {
    try {
      effectivePermission = tool.resolvePermission(params) ?? tool.permission
    } catch (err) {
      logger.warn("agent-runner", "resolvePermission threw during concurrency check; falling back to serial", {
        tool: tool.name,
        error: toErrorMessage(err),
      })
      return false
    }
  }
  if (effectivePermission === "confirm" || tool.finalizesRun) return false
  if (tool.resolvePermission) {
    return tool.parallelSafe === true
  }
  return tool.category === "read" || tool.parallelSafe === true
}

function prepareRoundToolCalls(toolCalls: LlmToolCall[], registry: ToolRegistry) {
  return toolCalls.map((tc) => {
    const toolName = tc.function.name
    let params: Record<string, unknown> = {}
    let argumentError = ""
    try {
      const parsed = JSON.parse(tc.function.arguments || "{}")
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        argumentError = "工具参数必须是 JSON 对象"
      } else {
        params = parsed as Record<string, unknown>
      }
    } catch (error) {
      argumentError = `工具参数不是合法 JSON：${toErrorMessage(error)}`
    }
    const registeredTool = registry.get(toolName)
    const parallelSafeRead = !argumentError && canRunConcurrently(registeredTool, params)
    return { tc, toolName, params, argumentError, registeredTool, parallelSafeRead }
  })
}

async function executePreparedToolCalls(
  ctx: AgentRunContext,
  toolCalls: LlmToolCall[],
  round: number,
): Promise<string> {
  // Execute tool calls: 连续只读或显式 parallelSafe 且免确认非终结工具并发调度（并发度 <= 4），
  // 其余工具（写入/需确认/终结型/坏参数）保持严格串行 barrier，结果按原始调用顺序提交。
  const preparedCalls = prepareRoundToolCalls(toolCalls, ctx.registry)
  let deliveredFinalContent = ""
  let breakpointDirty = false

  const commitExecuted = (
    item: (typeof preparedCalls)[number],
    executed: Awaited<ReturnType<typeof executeAgentTool>>,
  ) => {
    ctx.record.toolCalls.push(executed.record)
    if (ctx.taskBreakpoint) {
      const usedTools = ctx.taskBreakpoint.usedTools.includes(item.toolName)
        ? ctx.taskBreakpoint.usedTools
        : [...ctx.taskBreakpoint.usedTools, item.toolName]
      ctx.taskBreakpoint = updateBreakpointStage(
        { ...ctx.taskBreakpoint, usedTools },
        `agent_round_${round + 1}`,
        `tool:${item.toolName}`,
      )
      breakpointDirty = true
    }
    if (isRequiredToolExecutionFulfilled(item.registeredTool, executed)) {
      ctx.satisfiedRequiredTools.add(item.toolName)
      refreshRequiredToolDiagnostics(ctx)
    }
    if (
      executed.record.status === "done"
      && executed.finalContent?.trim()
      && item.registeredTool?.finalizesRun
    ) {
      deliveredFinalContent = executed.finalContent.trim()
    }
    ctx.workingMessages.push({
      role: "tool",
      content: ctx.evidenceLedger.format(item.toolName, item.params, executed.responseText),
      tool_call_id: item.tc.id,
      name: item.toolName,
    })
  }

  for (let i = 0; i < preparedCalls.length;) {
    const head = preparedCalls[i]!
    if (!head.parallelSafeRead) {
      const executed = head.argumentError
        ? rejectAgentToolCall(
            { id: head.tc.id ?? "", name: head.toolName },
            `错误: ${head.argumentError}`,
            ctx.callbacks,
          )
        : await executeAgentTool(
            { id: head.tc.id ?? "", name: head.toolName, arguments: head.params } satisfies ToolCall,
            ctx.registry,
            { ...ctx.callbacks },
            ctx.signal,
          )
      commitExecuted(head, executed)
      i += 1
      continue
    }

    let end = i + 1
    while (end < preparedCalls.length && preparedCalls[end]!.parallelSafeRead) {
      end += 1
    }
    const batch = preparedCalls.slice(i, end)
    const executedBatch = batch.length === 1
      ? [
          await executeAgentTool(
            { id: batch[0]!.tc.id ?? "", name: batch[0]!.toolName, arguments: batch[0]!.params } satisfies ToolCall,
            ctx.registry,
            { ...ctx.callbacks },
            ctx.signal,
          ),
        ]
      : await runWithConcurrencyLimit(batch, MAX_READ_TOOL_CONCURRENCY, (item) =>
          executeAgentTool(
            { id: item.tc.id ?? "", name: item.toolName, arguments: item.params } satisfies ToolCall,
            ctx.registry,
            { ...ctx.callbacks },
            ctx.signal,
          ),
        )
    for (let k = 0; k < batch.length; k += 1) {
      commitExecuted(batch[k]!, executedBatch[k]!)
    }
    i = end
  }

  // 每轮最多异步落盘一次（single-flight 合并，不阻塞下一轮 LLM 请求发起）
  if (breakpointDirty && ctx.taskBreakpoint) {
    persistTaskBreakpointSafely(ctx)
  }

  return deliveredFinalContent
}

export class AgentRunner {
  async run(
    config: AgentConfig,
    registry: ToolRegistry,
    messages: AgentMessage[],
    callbacks: AgentRunCallbacks,
    signal?: AbortSignal,
  ): Promise<AgentRunRecord> {
    return withWritingWakeLock(true, () => this.runHeld(config, registry, messages, callbacks, signal))
  }

  private async runHeld(
    config: AgentConfig,
    registry: ToolRegistry,
    messages: AgentMessage[],
    callbacks: AgentRunCallbacks,
    signal?: AbortSignal,
  ): Promise<AgentRunRecord> {
    const ctx = initAgentRunContext(config, registry, messages, callbacks, signal)
    let returnedRecord: AgentRunRecord = ctx.record
    try {
      returnedRecord = await this.executeRunHeld(ctx)
      return returnedRecord
    } finally {
      const snapshot = ctx.workingMessages.slice()
      ctx.record.finalWorkingMessages = snapshot
      if (returnedRecord !== ctx.record) {
        returnedRecord.finalWorkingMessages = snapshot
      }
    }
  }

  private async executeRunHeld(ctx: AgentRunContext): Promise<AgentRunRecord> {
    if (ctx.taskBreakpoint) {
      persistTaskBreakpointSafely(ctx)
    }

    if (ctx.config.forceRequiredToolsImmediately && ctx.requiredTools.length > 0) {
      const outcome = await attemptRequiredToolFallbackForRun(ctx)
      if (outcome === "success" || outcome === "error") return ctx.record
    }

    for (let round = 0; round < ctx.maxRounds; round++) {
      ctx.record.roundsUsed = round + 1
      if (ctx.record.requiredToolDiagnostics) {
        ctx.record.requiredToolDiagnostics.roundsUsed = ctx.record.roundsUsed
      }

      if (ctx.signal?.aborted) {
        return cancelAbortedAgentRun(ctx.record, ctx.callbacks)
      }

      const { state, streamCallbacks } = buildRoundStreamCallbacks(round, ctx)
      const streamResult = await streamRoundWithFallbacks(ctx, round, state, streamCallbacks)
      if (streamResult.terminatedRecord) {
        return streamResult.terminatedRecord
      }

      const toolCalls = parseRoundToolCalls(ctx, state, streamResult.hasOpenaiTools)
      if (toolCalls.length === 0) {
        const doneRecord = await handleNoToolCallsRound(ctx, state, round, streamResult.hasOpenaiTools)
        if (doneRecord) return doneRecord
        continue
      }

      recordAssistantToolCallMessage(ctx, state, toolCalls, round)
      const deliveredFinalContent = await executePreparedToolCalls(ctx, toolCalls, round)
      if (ctx.deferredTools.length > 0) {
        ctx.wireTools = toOpenAIToolsWithDeferred(
          ctx.pinnedTools,
          ctx.deferredTools,
          ctx.workingMessages,
        )
      }

      // 优先检查取消信号：即使用户中止前工具已产出终稿事件，仍须严格返回中止态，不得伪装为完成态。
      if (ctx.signal?.aborted) {
        return cancelAbortedAgentRun(ctx.record, ctx.callbacks)
      }

      // 终结型工具已把终稿交付给用户，再让模型复述一遍只会拖时间并可能改坏正文。
      if (deliveredFinalContent) {
        ctx.finalText = deliveredFinalContent
        ctx.record.finalText = ctx.finalText
        await clearPersistedBreakpointSafely(ctx.projectPath, ctx.config.breakpointScope)
        ctx.callbacks.onDone()
        return ctx.record
      }
    }

    // Exceeded max rounds
    const toolsEnabled = ctx.availableNonVirtualToolNames.size > 0
    const missingAtLimit = missingRequiredToolsForContext(ctx, toolsEnabled)
    refreshRequiredToolDiagnostics(ctx)
    if (missingAtLimit.length > 0) {
      const fallbackOutcome = await attemptRequiredToolFallbackForRun(ctx)
      if (fallbackOutcome === "success" || fallbackOutcome === "error") return ctx.record
      await clearPersistedBreakpointSafely(ctx.projectPath, ctx.config.breakpointScope)
      ctx.callbacks.onError(new RequiredToolsNotCalledError(missingAtLimit))
      return ctx.record
    }
    ctx.record.hitMaxRounds = true
    ctx.callbacks.onError(new Error(`Agent 已达到最大调用轮次（${ctx.maxRounds}），请尝试减少引用内容或拆分任务`))
    return ctx.record
  }
}
