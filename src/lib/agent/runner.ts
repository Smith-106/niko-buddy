import { isOutputTruncatedError } from "../llm-client"
import { streamChatManaged } from "../llm-stream"
import type { StreamCallbacks } from "../llm-client"
import type { AnthropicThinkingBlock } from "../llm-stream-parsers"
import { isFunctionCallingEnabled, providerUsesTextToolCalls } from "./config"
import { accumulateToolCalls, parseTextToolCalls } from "./tool-call-parser"
import { toOpenAITools } from "./tools-schema"
import type { ToolRegistry } from "./registry"
import type { AgentConfig, AgentMessage, AgentRunCallbacks, AgentRunRecord, ToolCall, ToolCallDelta } from "./types"
import { DEFAULT_MAX_ROUNDS } from "./types"
import type { TaskBreakpoint } from "./task-breakpoint"
import {
  clearTaskBreakpoint,
  createTaskBreakpoint,
  saveTaskBreakpoint,
  updateBreakpointStage,
} from "./task-breakpoint"
import { getEffectiveMaxContextSize, type ChatMessage } from "../llm-providers"
import { isReasoningDisabled, isReasoningOnlyResponseError, withReasoningDisabled } from "../reasoning-retry"
import { addLlmUsage, mergeLlmUsageSnapshot, type LlmUsage } from "../llm-usage"
import { trimChatMessagesToTokenBudget } from "../chat-request-budget"
import { logReasoningReplay } from "../reasoning-replay-debug"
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
import { toErrorMessage } from "@/lib/utils"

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
    const record: AgentRunRecord = { toolCalls: [], roundsUsed: 0, finalText: "" }
    const workingMessages = [...messages]
    let finalText = ""
    const maxRounds = config.maxRounds || DEFAULT_MAX_ROUNDS
    const projectPath = config.projectPath
    const taskGoal =
      config.taskGoal ||
      messageContentText([...messages].reverse().find((m) => m.role === "user")?.content ?? "") ||
      "未命名任务"
    const taskContract = `## 任务契约\n初始任务目标：${taskGoal.slice(0, 1800)}\n执行过程中不得因历史裁剪丢失该目标；当前用户新要求优先。`
    const requiredTools = [...new Set((config.requiredToolsOnce ?? []).filter((name) => name.trim()))]
    const satisfiedRequiredTools = new Set<string>()
    let fallbackConvergenceChecked = false
    /** 已注入的必调工具 nudge 次数；受 REQUIRED_TOOL_NUDGE_MAX 约束。 */
    let requiredToolNudgesUsed = 0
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
    let taskBreakpoint: TaskBreakpoint | null = projectPath
      ? createTaskBreakpoint({
          taskGoal,
          currentStage: "agent_round_1",
        })
      : null

    const persistTaskBreakpoint = async () => {
      /* v8 ignore next -- 台账 runner.ts L155：唯一调用点在 L234 的 `if (taskBreakpoint)` 内，而 taskBreakpoint 仅由 projectPath 为真时创建（L147），故两个操作数在调用时恒为真 */
      if (!projectPath || !taskBreakpoint) return
      try {
        await saveTaskBreakpoint(projectPath, taskBreakpoint)
      } catch {
        // 断点保存失败不应中断当前 AI 会话
      }
    }

    const clearPersistedBreakpoint = async () => {
      if (!projectPath) return
      try {
        await clearTaskBreakpoint(projectPath)
      } catch {
        // clearTaskBreakpoint 内部已吞掉错误，这里保持双保险
      }
    }

    const refreshRequiredToolDiagnostics = () => {
      const diagnostics = record.requiredToolDiagnostics
      if (!diagnostics) return
      diagnostics.satisfiedTools = [...satisfiedRequiredTools]
      diagnostics.missingTools = requiredTools.filter((name) => !satisfiedRequiredTools.has(name))
    }

    const missingRequiredTools = () => missingRequiredToolsOnce({
      requiredToolsOnce: requiredTools,
      availableToolNames: config.tools
        .filter((tool) => tool.category !== "virtual")
        .map((tool) => tool.name),
      calledToolNames: satisfiedRequiredTools,
      toolsEnabled: config.tools.some((tool) => tool.category !== "virtual"),
    })

    const attemptRequiredToolFallback = async (): Promise<"success" | "error" | "unavailable"> => {
      if (fallbackConvergenceChecked) return "unavailable"
      fallbackConvergenceChecked = true
      const missing = missingRequiredTools()
      refreshRequiredToolDiagnostics()
      if (missing.length === 0) return "success"

      const fallback = await executeRequiredToolFallback({
        missingTools: missing,
        taskGoal,
        registry,
        callbacks: { ...callbacks },
        record,
        signal,
      })
      const diagnostics = record.requiredToolDiagnostics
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
        refreshRequiredToolDiagnostics()
        await clearPersistedBreakpoint()
        callbacks.onError(fallback.error)
        return "error"
      }

      fallback.satisfiedTools.forEach((name) => satisfiedRequiredTools.add(name))
      refreshRequiredToolDiagnostics()
      if (diagnostics) diagnostics.fallbackStatus = "success"
      if (fallback.finalContent) {
        finalText = fallback.finalContent
        record.finalText = finalText
        await clearPersistedBreakpoint()
        callbacks.onDone()
        return "success"
      }
      return missingRequiredTools().length === 0 ? "success" : "unavailable"
    }

    if (taskBreakpoint) {
      await persistTaskBreakpoint()
    }

    if (config.forceRequiredToolsImmediately && requiredTools.length > 0) {
      const outcome = await attemptRequiredToolFallback()
      if (outcome === "success" || outcome === "error") return record
    }

    for (let round = 0; round < maxRounds; round++) {
      record.roundsUsed = round + 1
      if (record.requiredToolDiagnostics) {
        record.requiredToolDiagnostics.roundsUsed = record.roundsUsed
      }

      if (signal?.aborted) {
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
        callbacks.onError(new Error("操作已取消"))
        return record
      }

      const toolCallDeltas: ToolCallDelta[] = []
      const roundThinkingBlocks: AnthropicThinkingBlock[] = []
      let roundText = ""
      let roundReasoningContent = ""
      let streamError: Error | undefined
      let roundUsage: LlmUsage | undefined

      const streamCallbacks: StreamCallbacks = {
        onToken: (t: string) => {
          roundText += t
        },
        onReasoningToken: (t: string) => {
          roundReasoningContent += t
          callbacks.onReasoningToken?.(t)
        },
        onToolCallDelta: (delta: ToolCallDelta) => {
          toolCallDeltas.push(delta)
          const diagnostics = record.requiredToolDiagnostics
          if (diagnostics) {
            const existing = diagnostics.observedToolCalls.find(
              (item) => item.round === round + 1 && item.index === delta.index,
            )
            if (existing) {
              if (delta.name) existing.name = delta.name
            } else {
              diagnostics.observedToolCalls.push({
                round: round + 1,
                index: delta.index,
                ...(delta.name ? { name: delta.name } : {}),
              })
            }
          }
        },
        // 思考块按 content block 的 index 累积：start 建块，text/signature 追加。
        // signature 可能分多片到达，必须拼完整才能回放。
        onThinkingDelta: (delta) => {
          const existing = roundThinkingBlocks[delta.index]
          if (delta.kind === "block_start") {
            roundThinkingBlocks[delta.index] = { ...delta.block }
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
          const finishReasons = record.requiredToolDiagnostics?.finishReasons
          if (finishReasons && finishReasons[finishReasons.length - 1] !== reason) {
            finishReasons.push(reason)
          }
        },
        onUsage: (usage) => {
          const snapshot: import("../llm-usage").LlmUsage = {
            inputTokens: usage.input,
            outputTokens: usage.output,
            totalTokens: usage.input + usage.output,
            ...(usage.cachedInput !== undefined && usage.cachedInput > 0
              ? { cachedInputTokens: usage.cachedInput }
              : {}),
            ...(usage.cacheWriteInput !== undefined && usage.cacheWriteInput > 0
              ? { cacheWriteInputTokens: usage.cacheWriteInput }
              : {}),
          }
          roundUsage = mergeLlmUsageSnapshot(roundUsage, snapshot)
        },
        onUserMemoryDecision: (decision: { memoryKey: string; action: "accept" | "reject" }) => {
          if (record.userMemoryDecision === undefined) {
            record.userMemoryDecision = decision as never
            callbacks.onUserMemoryDecision?.(decision as never)
          }
        },
        onDone: () => {
          // stream finished
        },
        onError: (err: Error) => {
          streamError = err
        },
      }

      const toolsAllowed = isFunctionCallingEnabled(config.llmConfig) && config.tools.length > 0
      const wireTools = toolsAllowed ? toOpenAITools(config.tools) : []
      let openaiTools = wireTools.length > 0 ? wireTools : undefined
      let attemptedToolsFallback = false
      const buildRequestOverrides = (baseOverrides = config.requestOverrides) =>
        openaiTools
          ? { ...baseOverrides, tools: openaiTools, toolChoice: "auto" as const }
          : baseOverrides
      let requestOverrides = buildRequestOverrides()
      const isToolUnsupportedError = (err: unknown) => {
        const msg = toErrorMessage(err)
        return /function[\s_.-]*call|tool_choice|tools?\s+(?:is|are)\s+not\s+supported|does\s+not\s+support\s+(?:function|tools?)|unsupported\s+(?:function|tools?|tool_choice)|不支持\s*(?:工具|function\s*call|FunctionCall)/i.test(msg)
      }
      const failToolsUnsupported = () => {
        callbacks.onError(new ModelDoesNotSupportToolsError())
        return record
      }
      const streamRound = async () => {
        // maxContextSize is already a token count; the remaining quarter of the
        // window covers the response and prompt scaffolding.
        const effectiveContext = getEffectiveMaxContextSize(config.llmConfig)
        const internalBudget = Math.max(1, Math.floor(effectiveContext * 0.75))
        let compacted: AgentMessage[]
        try {
          compacted = trimChatMessagesToTokenBudget(
            workingMessages as ChatMessage[],
            internalBudget,
          ) as AgentMessage[]
        } catch {
          // streamChat retries with a 512-token output floor before giving up;
          // surface a readable reason instead of the bare budget error.
          throw new Error(
            "模型上下文不足：当前对话即使压缩后仍放不下系统提示与最新请求。请缩短输入，或在设置中调高该模型的上下文窗口。",
          )
        }
        workingMessages.splice(0, workingMessages.length, ...compacted)
        // Wave 1.2: 多轮工具调用在发送副本上挂滚动尾断点（BP4），不污染 workingMessages 历史状态。
        const messagesForWire = applyRollingTailCacheBreakpoint(workingMessages, round)
        await streamChatManaged(config.llmConfig, messagesForWire, streamCallbacks, signal, requestOverrides, { source: "AgentRunner" })
      }
      const retryWithoutTools = async () => {
        attemptedToolsFallback = true
        openaiTools = undefined
        roundText = ""
        roundReasoningContent = ""
        roundThinkingBlocks.length = 0
        toolCallDeltas.length = 0
        streamError = undefined
        roundUsage = undefined
        requestOverrides = buildRequestOverrides(config.requestOverrides)
        await streamRound()
      }
      try {
        await streamRound()
      } catch (err) {
        if (openaiTools && isToolUnsupportedError(err)) {
          try {
            await retryWithoutTools()
          } catch {
            return failToolsUnsupported()
          }
        } else {
          callbacks.onError(err instanceof Error ? err : new Error(String(err)))
          return record
        }
      }

      if (
        streamError &&
        openaiTools &&
        isToolUnsupportedError(streamError)
      ) {
        try {
          await retryWithoutTools()
        } catch {
          return failToolsUnsupported()
        }
      }

      if (
        streamError &&
        isReasoningOnlyResponseError(streamError) &&
        !isReasoningDisabled(config.llmConfig, requestOverrides)
      ) {
        roundText = ""
        roundReasoningContent = ""
        toolCallDeltas.length = 0
        streamError = undefined
        roundUsage = undefined
        requestOverrides = buildRequestOverrides(withReasoningDisabled(config.requestOverrides))
        try {
          await streamRound()
        } catch (err) {
          callbacks.onError(err instanceof Error ? err : new Error(String(err)))
          return record
        }
      }

      if (roundUsage) {
        record.lastRequestUsage = { ...roundUsage }
        record.usage = addLlmUsage(record.usage, roundUsage)
      }

      if (streamError) {
        if (attemptedToolsFallback) {
          return failToolsUnsupported()
        }
        // Token-limit truncation: keep the partial round text so callers
        // can show it and offer continuation, instead of dropping the
        // whole round on the floor.
        if (
          isOutputTruncatedError(streamError) &&
          toolCallDeltas.length === 0 &&
          roundText.trim()
        ) {
          finalText = roundText
          record.finalText = finalText
          callbacks.onText(roundText)
        }
        callbacks.onError(streamError)
        return record
      }

      // Check for tool calls (native deltas, or text JSON for cursor-cli bridge)
      let toolCalls = accumulateToolCalls(toolCallDeltas)
      if (
        toolCalls.length === 0 &&
        openaiTools &&
        providerUsesTextToolCalls(config.llmConfig.provider)
      ) {
        const parsed = parseTextToolCalls(
          roundText,
          new Set(
            config.tools
              .filter((tool) => tool.category !== "virtual")
              .map((tool) => tool.name),
          ),
        )
        if (parsed.toolCalls.length > 0) {
          toolCalls = parsed.toolCalls
          roundText = parsed.residualText
        }
      }

      if (toolCalls.length === 0) {
        const missingRequired = missingRequiredToolsOnce({
          requiredToolsOnce: requiredTools,
          availableToolNames: config.tools
            .filter((tool) => tool.category !== "virtual")
            .map((tool) => tool.name),
          calledToolNames: satisfiedRequiredTools,
          toolsEnabled: Boolean(openaiTools),
        })
        refreshRequiredToolDiagnostics()
        if (missingRequired.length > 0) {
          // DEC-R1=A + RVF-02：nudge 先、兜底后，但 nudge 有预算上限。
          //
          // 还有 nudge 预算、且还有下一轮可用时，先把模型这一轮的散文交回对话并注入
          // nudge，让它在下一轮自己补上必调工具；确定性兜底不在这一轮抢先执行 —— 否则
          // 模型那句散文只进 workingMessages、从不 onText，用户看到的就是「静默代跑」。
          //
          // 预算用尽（requiredToolNudgesUsed >= REQUIRED_TOOL_NUDGE_MAX）或确实没有
          // 下一轮可用（isLastRound）时，才把终稿交给确定性兜底：兜底路径一条都没删，
          // 只是从「每轮零调用都先兜底」收紧到「预算内先 nudge、预算用尽 / 末轮兜底」。
          //
          // 为什么必须封顶：nudge 的下一轮是整章级生成（run_chapter_workflow 的
          // executeTimeoutMs: 0，无轮内截止）。不封顶时，一个始终零工具调用的模型会白跑
          // maxRounds 次全量正文（chat 15 轮 / main-control 8 轮），把失败成本从
          // 「1 轮 + 兜底」放大到「maxRounds 轮 + 兜底」。
          //
          // 轮数语义不变：nudge 走的是 continue，仍受 maxRounds 约束，不会多跑一轮；
          // 兜底也仍然存在，只是提前发生。
          const isLastRound = round >= maxRounds - 1
          const nudgeBudgetExhausted = requiredToolNudgesUsed >= REQUIRED_TOOL_NUDGE_MAX
          if (isLastRound || nudgeBudgetExhausted) {
            const fallbackOutcome = await attemptRequiredToolFallback()
            if (fallbackOutcome === "success" || fallbackOutcome === "error") return record
            await clearPersistedBreakpoint()
            callbacks.onError(new RequiredToolsNotCalledError(missingRequired))
            return record
          }
          const nudgeThinking = collectThinkingBlocks(roundThinkingBlocks)
          if (roundText.trim() || roundReasoningContent.trim() || nudgeThinking.length > 0) {
            workingMessages.push({
              role: "assistant",
              content: roundText || "",
              ...(roundReasoningContent.trim() ? { reasoning_content: roundReasoningContent } : {}),
              ...(nudgeThinking.length > 0 ? { thinking_blocks: nudgeThinking } : {}),
            })
          }
          // nudge 尽量**并入**尾部已有的 system，而不是无条件再 push 一条。
          //
          // 必要性：上面的 assistant push 是有条件的（本轮有文本 / 推理 / 思考块才 push），
          // 但 nudge 原本无条件 push。模型连续两轮返回空文本且零工具调用时，就会产生
          // 「…, system, system」。真实 provider 目前不会因此报错（适配层会上提/合并 system），
          // 但我们保证的协议级不变量「system 不紧跟 system」必须真的成立——
          // 断言一条会被自己实现打破的不变量，比不写更糟。
          const nudgeContent = buildRequiredToolNudgeMessage(missingRequired)
          const lastMessage = workingMessages[workingMessages.length - 1]
          if (lastMessage && lastMessage.role === "system" && typeof lastMessage.content === "string") {
            lastMessage.content = `${lastMessage.content}\n\n${nudgeContent}`
          } else {
            workingMessages.push({ role: "system", content: nudgeContent })
          }
          requiredToolNudgesUsed += 1
          continue
        }

        finalText = roundText
        record.finalText = finalText
        if (roundText) callbacks.onText(roundText)
        await clearPersistedBreakpoint()
        callbacks.onDone()
        return record
      }

      // Add assistant message with tool calls.
      // 只回传非空思考：DeepSeek thinking 把空串当成没传，会 400。
      const assistantMsg: AgentMessage = {
        role: "assistant",
        content: roundText || "",
        tool_calls: toolCalls.map((c) => ({ id: c.id ?? `tc-${Date.now()}-${c.function.name}`, type: "function" as const, function: c.function })),
        ...(roundReasoningContent.trim() ? { reasoning_content: roundReasoningContent } : {}),
        ...(collectThinkingBlocks(roundThinkingBlocks).length > 0
          ? { thinking_blocks: collectThinkingBlocks(roundThinkingBlocks) }
          : {}),
      }
      logReasoningReplay("agent.round.tool_assistant", {
        round: round + 1,
        contentLen: (roundText || "").length,
        reasoningLen: roundReasoningContent.length,
        toolNames: toolCalls.map((call) => call.function.name),
        workingMessageCount: workingMessages.length + 1,
      })
      workingMessages.push(assistantMsg)

      // Execute tool calls: 连续只读且免确认非终结工具并发调度（并发度 <= 4），
      // 其余工具与边界保持严格串行 barrier，结果按原始调用顺序提交。
      const saveToolProgress = async (toolName: string) => {
        if (!taskBreakpoint) return
        const usedTools = taskBreakpoint.usedTools.includes(toolName)
          ? taskBreakpoint.usedTools
          : [...taskBreakpoint.usedTools, toolName]
        taskBreakpoint = updateBreakpointStage(
          { ...taskBreakpoint, usedTools },
          `agent_round_${round + 1}`,
          `tool:${toolName}`,
        )
        await persistTaskBreakpoint()
      }

      const preparedCalls = toolCalls.map((tc) => {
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
        const parallelSafeRead = Boolean(
          !argumentError
          && registeredTool
          && registeredTool.category === "read"
          && registeredTool.permission !== "confirm"
          && !registeredTool.finalizesRun,
        )
        return { tc, toolName, params, argumentError, registeredTool, parallelSafeRead }
      })

      let deliveredFinalContent = ""
      const commitExecuted = async (
        item: (typeof preparedCalls)[number],
        executed: Awaited<ReturnType<typeof executeAgentTool>>,
      ) => {
        record.toolCalls.push(executed.record)
        await saveToolProgress(item.toolName)
        if (isRequiredToolExecutionFulfilled(item.registeredTool, executed)) {
          satisfiedRequiredTools.add(item.toolName)
          refreshRequiredToolDiagnostics()
        }
        if (
          executed.record.status === "done"
          && executed.finalContent?.trim()
          && item.registeredTool?.finalizesRun
        ) {
          deliveredFinalContent = executed.finalContent.trim()
        }
        workingMessages.push({
          role: "tool",
          content: evidenceLedger.format(item.toolName, item.params, executed.responseText),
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
                callbacks,
              )
            : await executeAgentTool(
                { id: head.tc.id ?? "", name: head.toolName, arguments: head.params } satisfies ToolCall,
                registry,
                { ...callbacks },
                signal,
              )
          await commitExecuted(head, executed)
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
                registry,
                { ...callbacks },
                signal,
              ),
            ]
          : await runWithConcurrencyLimit(batch, MAX_READ_TOOL_CONCURRENCY, (item) =>
              executeAgentTool(
                { id: item.tc.id ?? "", name: item.toolName, arguments: item.params } satisfies ToolCall,
                registry,
                { ...callbacks },
                signal,
              ),
            )
        for (let k = 0; k < batch.length; k += 1) {
          await commitExecuted(batch[k]!, executedBatch[k]!)
        }
        i = end
      }

      // 优先检查取消信号：即使用户中止前工具已产出终稿事件，仍须严格返回中止态，不得伪装为完成态。
      if (signal?.aborted) {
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
        callbacks.onError(new Error("操作已取消"))
        return record
      }

      // 终结型工具已把终稿交付给用户，再让模型复述一遍只会拖时间并可能改坏正文。
      if (deliveredFinalContent) {
        finalText = deliveredFinalContent
        record.finalText = finalText
        await clearPersistedBreakpoint()
        callbacks.onDone()
        return record
      }

      // Continue loop
    }

    // Exceeded max rounds
    const missingAtLimit = missingRequiredTools()
    refreshRequiredToolDiagnostics()
    if (missingAtLimit.length > 0) {
      const fallbackOutcome = await attemptRequiredToolFallback()
      if (fallbackOutcome === "success" || fallbackOutcome === "error") return record
      await clearPersistedBreakpoint()
      callbacks.onError(new RequiredToolsNotCalledError(missingAtLimit))
      return record
    }
    callbacks.onError(new Error(`Agent 已达到最大调用轮次（${maxRounds}），请尝试减少引用内容或拆分任务`))
    return record
  }
}
