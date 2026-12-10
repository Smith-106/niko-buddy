/**
 * Utilities for managing LLM chat message size against token budgets.
 * Implements character-based trimming strategies to keep conversation history
 * within configurable limits while preserving user intent.
 * MIT licensed implementation.
 */

import type { ChatMessage, ContentBlock } from "./llm-providers"
import {
  estimateMessagesTokens,
  estimateScaffoldTokens,
  tokensToCharBudget,
} from "./token-estimator"

/** Marker string inserted when history is truncated due to budget constraints */
const HISTORY_TRUNCATED_MARKER = "[history truncated]\n" as const

/**
 * Calculates character count for a single content value.
 * Handles both string and array of content blocks.
 */
function contentLength(content: ChatMessage["content"]): number {
  if (typeof content === "string") return content.length
  return content.reduce((sum, block) => {
    if (block.type === "text") return sum + block.text.length
    return sum + block.dataBase64.length
  }, 0)
}

/**
 * Calculates total characters in a chat message.
 */
function messageLength(message: ChatMessage): number {
  return contentLength(message.content)
}

/**
 * Truncates text to fit within maxChars, preserving the tail.
 * Inserts truncation marker when necessary.
 */
function clampTail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  if (maxChars <= HISTORY_TRUNCATED_MARKER.length) {
    return HISTORY_TRUNCATED_MARKER.slice(0, maxChars)
  }
  return (
    HISTORY_TRUNCATED_MARKER +
    text.slice(-(maxChars - HISTORY_TRUNCATED_MARKER.length))
  )
}

/**
 * Trims content (string or blocks) to fit within character budget.
 * Preserves most recent content by trimming from the beginning.
 */
function trimContent(
  content: ChatMessage["content"],
  maxChars: number,
): ChatMessage["content"] {
  if (typeof content === "string") return clampTail(content, maxChars)

  let remaining = maxChars
  const reversed: ContentBlock[] = []
  for (let i = content.length - 1; i >= 0; i -= 1) {
    const block = content[i]
    if (!block) continue
    if (block.type !== "text") {
      const len = block.dataBase64.length
      if (len <= remaining) {
        reversed.push(block)
        remaining -= len
      }
      continue
    }

    const text = clampTail(block.text, remaining)
    if (text.length > 0) {
      reversed.push({ ...block, text })
      remaining -= text.length
    }
    if (remaining <= 0) break
  }

  return reversed.reverse()
}

/**
 * Creates a copy of a message with trimmed content.
 */
function trimMessage(message: ChatMessage, maxChars: number): ChatMessage {
  return {
    ...message,
    content: trimContent(message.content, Math.max(0, maxChars)),
  }
}

/**
 * G7：裁剪 system 消息时**保留带 cacheControl 的缓存块**（稳定前缀，G6 之后
 * 其中包含世界规则 base），只压非缓存块（每次请求都变的检索/资料段）。
 *
 * G6 后的边界变化（勿再照旧读「canonRules 零截断」）：
 *  - `canonRules` 已被拆成 base（进缓存块）与 temporal 增量（落**可变动态块**）；
 *  - 因此 base（项目级硬规则）仍受零截断保护，而**随章变化的时效增量可被裁剪**；
 *  - 这是有意取舍：增量本就是「本章附加」，而 base 才是不可挤掉的硬规则。
 *
 * 为什么需要单独的裁剪器：通用 `trimContent` 对块数组是**从尾部往前**分配预算
 * （保留最新内容），而 system 消息的块顺序恰好是 [缓存稳定段, 动态段]——通用
 * 逻辑会把承载硬性世界规则的稳定段先丢掉。这里改成「缓存块零截断 + 剩余额度
 * 全给动态块」。
 *
 * 返回值语义：无法再压缩时返回 null（调用方据此跳过该消息，把超额交给上游/runner
 * 报可读错误，而不是静默丢掉规则）。
 */
function trimSystemMessagePreservingCachedBlocks(
  message: ChatMessage,
  excess: number,
): ChatMessage | null {
  const content = message.content
  // 字符串形态没有 cacheControl 标记 → 不承载受保护的缓存前缀（稳定段 + canonRules
  // 一律以块数组投递，见 composeStableSystemBlocks），因此沿用通用裁剪，保住超窗重试路径。
  if (!Array.isArray(content)) {
    return trimMessage(message, Math.max(0, messageLength(message) - excess))
  }

  const cached = content.filter((b) => b.type === "text" && b.cacheControl === true)
  const mutable = content.filter((b) => !(b.type === "text" && b.cacheControl === true))
  if (mutable.length === 0) return null // 全是缓存块 → 无可压缩空间

  const mutableChars = mutable.reduce(
    (sum, b) => sum + (b.type === "text" ? b.text.length : b.dataBase64.length),
    0,
  )
  if (mutableChars <= 0) return null

  // 只压到「刚好消掉超额」为止，多余额度留给动态内容
  const target = Math.max(0, mutableChars - excess)
  /* v8 ignore next -- 台账 chat-request-budget.ts L157：唯一调用点（L289）传入的 excess = totalLength(next) - maxChars，而循环条件 L274 保证 totalLength(next) > maxChars，故 excess >= 1，target = mutableChars - excess 恒 < mutableChars */
  if (target >= mutableChars) return null

  // 动态块内部沿用「保留尾部」语义（最新检索结果更相关）
  const trimmedMutable = trimContent(mutable as ContentBlock[], target) as ContentBlock[]
  // 缓存块恒在最前，动态块在后 —— 与 composeStableSystemBlocks 的顺序一致
  const next = [...cached, ...trimmedMutable] as ContentBlock[]
  return { ...message, content: next }
}

/**
 * Trims chat messages to fit within a **token** budget before sending to LLM.
 * Preserves the most recent user message (carrying latest intent) by trimming
 * older messages first. Uses a multi-pass strategy: drop old messages, then
 * truncate remaining content as needed.
 *
 * 参数是 token 预算，不是字符预算。调用方（runner）传的是
 * `maxContextSize × 0.75`，那是 token 数；旧实现把 token 数当字符数比较，
 * 中文场景因 1 字符 ≈ 1 token 碰巧接近，英文场景则浪费约 4 倍上下文。
 *
 * 实现方式：先用校准估算器算出真实 token 量，超预算时按本文本的实际
 * tokens/char 比率折算成字符预算，再复用既有的字符裁剪机制（它已经处理了
 * 「保留最新用户消息」「插截断标记」「块数组裁剪」等细节）。折算后复检，
 * 仍未达标就按实际超限比例再压一次。
 *
 * G4b (TASK-006): 预算边界（空预算 / 恰好满 / 超一 token）已有回归网
 * （context-budget.spec.ts 的「trim 预算边界回归」），实现语义未动。
 *
 * @param messages - Array of chat messages in conversation order
 * @param maxTokens - Maximum total token budget allowed
 * @returns Trimmed message array that fits within budget
 */
export function trimChatMessagesToTokenBudget(
  messages: import("@/lib/llm-providers").ChatMessage[],
  maxTokens: number,
): import("@/lib/llm-providers").ChatMessage[] {
  if (messages.length === 0) return messages
  if (!Number.isFinite(maxTokens) || maxTokens <= 0) return messages

  const currentTokens = estimateMessagesTokens(messages)
  if (currentTokens <= maxTokens) return messages

  // 第一轮：按实际 tokens/char 比率折算字符预算
  let charBudget = tokensToCharBudget(messages, maxTokens)
  let next = trimChatMessagesToBudget(messages, charBudget)

  // 第二轮：字符裁剪的粒度不完全对齐 token 估算（例如截断标记本身也占 token），
  // 复检一次，仍未达标就按剩余比例继续压。最多两轮，避免无限循环。
  let remainingTokens = estimateMessagesTokens(next)
  if (remainingTokens > maxTokens) {
    charBudget = Math.max(1, Math.floor(charBudget * (maxTokens / remainingTokens)))
    next = trimChatMessagesToBudget(next, charBudget)
    remainingTokens = estimateMessagesTokens(next)
  }

  return next
}

/**
 * Trims messages to fit within a **character** budget.
 *
 * 三 pass 语义（丢最旧的非 system 消息 → 逐条裁旧消息内容 → 末轮兜底裁剩余超额）
 * 与调用侧参数均为 G4b 冻结项：
 * context-budget.spec.ts 的「trim 预算边界回归」只加断言（空预算 / 恰好满 /
 * 超一 token 三档），不改实现。
 */
export function trimChatMessagesToBudget(
  messages: ChatMessage[],
  maxChars: number,
): ChatMessage[] {
  if (messages.length === 0) return messages
  if (!Number.isFinite(maxChars) || maxChars <= 0) return messages

  const lengths = new Array<number>(messages.length)
  let remainingChars = 0
  for (let i = 0; i < messages.length; i += 1) {
    const len = messageLength(messages[i]!)
    lengths[i] = len
    remainingChars += len
  }
  if (remainingChars <= maxChars) return messages

  // Pass 1 (O(M)): Drop oldest non-system, non-essential messages (always preserve last message and >= 1 droppable)
  const droppableIndices: number[] = []
  for (let i = 0; i < messages.length - 1; i += 1) {
    if (messages[i]?.role !== "system") {
      droppableIndices.push(i)
    }
  }

  let dropCount = 0
  while (remainingChars > maxChars && droppableIndices.length - dropCount > 1) {
    const dropIndex = droppableIndices[dropCount]!
    remainingChars -= lengths[dropIndex]!
    dropCount += 1
  }

  const next: ChatMessage[] = []
  const nextLengths: number[] = []
  let dropPtr = 0
  for (let i = 0; i < messages.length; i += 1) {
    if (dropPtr < dropCount && droppableIndices[dropPtr] === i) {
      dropPtr += 1
      continue
    }
    next.push(messages[i]!)
    nextLengths.push(lengths[i]!)
  }

  if (remainingChars <= maxChars) return next

  let leadingSystemEnd = 0
  while (leadingSystemEnd < next.length && next[leadingSystemEnd]?.role === "system") {
    leadingSystemEnd += 1
  }

  // Pass 2 (O(M)): Trim content of older non-system messages
  for (let i = leadingSystemEnd; i < next.length - 1 && remainingChars > maxChars; i += 1) {
    const current = next[i]
    if (!current || current.role === "system") continue
    const excess = remainingChars - maxChars
    const prevLen = nextLengths[i]!
    const targetLength = Math.max(0, prevLen - excess)
    const trimmed = trimMessage(current, targetLength)
    const newLen = messageLength(trimmed)
    next[i] = trimmed
    nextLengths[i] = newLen
    remainingChars += newLen - prevLen
  }

  if (remainingChars <= maxChars) return next

  // Pass 3 (O(M)): Final pass for any remaining excess
  for (let i = 0; i < next.length - 1 && remainingChars > maxChars; i += 1) {
    const current = next[i]
    if (!current) continue
    const excess = remainingChars - maxChars
    const prevLen = nextLengths[i]!
    // G7（世界规则零截断）：缓存块（稳定前缀，含世界规则 base）零截断，只压非缓存动态块；
    // 连动态块都没有时跳过该消息，把超额交给上游/runner 报可读错误，绝不静默丢规则。
    if (current.role === "system") {
      const shrunk = trimSystemMessagePreservingCachedBlocks(current, excess)
      if (shrunk) {
        const newLen = messageLength(shrunk)
        next[i] = shrunk
        nextLengths[i] = newLen
        remainingChars += newLen - prevLen
      }
      continue
    }
    const targetLength = Math.max(0, prevLen - excess)
    const trimmed = trimMessage(current, targetLength)
    const newLen = messageLength(trimmed)
    next[i] = trimmed
    nextLengths[i] = newLen
    remainingChars += newLen - prevLen
  }

  return next
}

/**
 * v3 agent 兼容：估算消息 token 总量。
 *
 * 口径已从「字符数 / 3」改为按字符脚本分类校准（见 token-estimator.ts）。
 * 旧口径对中文低估约 2.6 倍，导致预算按低估值放行而实际发送量翻倍。
 */
export function estimateChatMessagesTokens(messages: import("@/lib/llm-providers").ChatMessage[]): number {
  return estimateMessagesTokens(messages)
}

export function estimateRequestScaffoldTokens(tools: unknown): number {
  return estimateScaffoldTokens(tools)
}
