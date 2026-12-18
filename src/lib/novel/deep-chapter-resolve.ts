/**
 * deep-chapter-resolve — 解析/缓存辅助子模块（arch-risk W4 god-object 拆分）。
 *
 * 从 deep-chapter-generation.ts 抽出的纯解析函数：resolveCurrentChapterLengthSpec/
 * resolveWritingConfig/applyCachePrefix。主文件只做编排。
 */

import type { LlmConfig, NovelConfig } from "@/types/app-config"
import type { ChatMessage } from "@/lib/llm-client"
import { buildCanonPoolSystemBlock } from "@/lib/stable-prefix"

import { resolveChapterLengthSpec, type ChapterLengthSpec } from "./deep-chapter-prompts"

export function resolveCurrentChapterLengthSpec(novelConfig: NovelConfig): ChapterLengthSpec {
  return resolveChapterLengthSpec(novelConfig?.chapterTargetChars)
}

export function resolveWritingConfig(llmConfig: LlmConfig): LlmConfig {
  // 写作模型已移除，始终使用 AI 会话当前模型。
  // llmConfig 已在 chat-panel.tsx 中通过 effectiveChatLlmConfig 正确解析，
  // 不再通过 resolveNovelModel 重新解析，避免二次解析使用不同 API 端点/密钥
  return llmConfig
}

/**
 * 把以 cachePrefix 开头的 user 字符串消息拆成 [前缀块(cacheControl), 余下块]，
 * 让 provider 在稳定上下文前缀上打缓存断点。其余消息原样返回。
 * 注：Anthropic/MiniMax 会据此发出 cache_control；OpenAI/DeepSeek 端纯文本块会被
 * 折叠回与原字符串逐字节一致的内容，不影响其自动前缀缓存。
 */
export function applyCachePrefix(messages: ChatMessage[], cachePrefix?: string): ChatMessage[] {
  /* v8 ignore next */
  if (!cachePrefix) return messages
  return messages.map((message) => {
    /* v8 ignore next */
    if (
      message.role === "user" &&
      typeof message.content === "string" &&
      message.content.startsWith(cachePrefix)
    ) {
      const rest = message.content.slice(cachePrefix.length)
      return {
        role: message.role,
        content: [
          { type: "text" as const, text: cachePrefix, cacheControl: true },
          ...(rest ? [{ type: "text" as const, text: rest }] : []),
        ],
      }
    }
    return message
  })
}

function removeCanonOnce(text: string, canon: string): { text: string; removed: boolean } {
  const candidates = [`\n\n${canon}`, `${canon}\n\n`, canon]
  for (const needle of candidates) {
    const idx = text.indexOf(needle)
    if (idx >= 0) {
      return {
        text: text.slice(0, idx) + text.slice(idx + needle.length),
        removed: true,
      }
    }
  }
  return { text, removed: false }
}

/**
 * 热池 B（写手搬迁，不复制）：
 * 将首个字符串 user 消息及对应 cachePrefix 中的 `canonPoolText` 搬迁至 `system[0]` 共享 BP1 块，
 * 保证与审校 / 改稿共享同一份 ProjectCanonPool 前缀且绝不重复注入。
 * 若 user 或 cachePrefix 中未命中 `canonPoolText`，或删除后 user 不再以新 cachePrefix 开头，
 * 则原样返回不做搬迁。
 */
export function relocateCanonPoolToSystem(
  messages: ChatMessage[],
  cachePrefix: string | undefined,
  canonPoolText: string | undefined,
): { messages: ChatMessage[]; cachePrefix: string | undefined } {
  if (!canonPoolText || !cachePrefix) {
    return { messages, cachePrefix }
  }
  const canonBlock = buildCanonPoolSystemBlock(canonPoolText)
  if (!canonBlock) {
    return { messages, cachePrefix }
  }
  const userIdx = messages.findIndex((m) => m.role === "user" && typeof m.content === "string")
  if (userIdx < 0) {
    return { messages, cachePrefix }
  }
  const userText = messages[userIdx]!.content as string
  const strippedUser = removeCanonOnce(userText, canonPoolText)
  const strippedPrefix = removeCanonOnce(cachePrefix, canonPoolText)
  if (!strippedUser.removed || !strippedPrefix.removed) {
    return { messages, cachePrefix }
  }
  if (strippedPrefix.text && !strippedUser.text.startsWith(strippedPrefix.text)) {
    return { messages, cachePrefix }
  }

  const nextMessages: ChatMessage[] = messages.map((m, idx) =>
    idx === userIdx ? { ...m, content: strippedUser.text } : m,
  )
  const sysIdx = nextMessages.findIndex((m) => m.role === "system")
  if (sysIdx >= 0) {
    const existing = nextMessages[sysIdx]!
    const existingBlocks = typeof existing.content === "string"
      ? [{ type: "text" as const, text: existing.content }]
      : [...existing.content]
    nextMessages[sysIdx] = { ...existing, content: [canonBlock, ...existingBlocks] }
  } else {
    nextMessages.unshift({ role: "system", content: [canonBlock] })
  }
  return {
    messages: nextMessages,
    cachePrefix: strippedPrefix.text || undefined,
  }
}

