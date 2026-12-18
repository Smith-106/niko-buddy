import type { ChatMessage } from "@/lib/llm-client"

/**
 * 盲审隔离禁止在系统段与非缓存提示段出现的写手过程标记。
 * 注：user 消息中带 `cacheControl: true` 的块承载冻结待审正文/快照，
 * 正文本身偶发文本缺陷不应阻断审校执行，因此扫描时跳过该块。
 */
export const BLIND_REVIEW_FORBIDDEN_MARKERS = [
  "taskBrief",
  "planBlueprint",
  "<think>",
  "写手思考",
] as const

function extractFirstTextFromContent(content: ChatMessage["content"]): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  for (const block of content) {
    if (block.type === "text") return block.text
  }
  return ""
}

function collectScannableTexts(message: ChatMessage): string[] {
  const { role, content } = message
  if (typeof content === "string") return [content]
  if (!Array.isArray(content)) return []
  const texts: string[] = []
  for (const block of content) {
    if (block.type !== "text") continue
    if (role === "user" && block.cacheControl === true) continue
    texts.push(block.text)
  }
  return texts
}

/**
 * 同步盲审隔离运行时守卫（`writerHistoryIncluded: false`）。
 *
 * 违规即同步抛出 `Error("blind review isolation violated: <原因>")`：
 * 1. 存在 `assistant` 或 `tool` 回合；
 * 2. 提供非空 `canonPoolText` 时，`messages[0]` 须为 `system` 且其首个 text 块必须以 `canonPoolText` 开头；
 * 3. `system` 全部文本或 `user` 非 `cacheControl` 块（及字符串形态 `user`）中出现写手过程标记。
 */
export function assertBlindReviewIsolation(
  messages: readonly ChatMessage[],
  opts?: { canonPoolText?: string },
): void {
  for (const message of messages) {
    if (message.role === "assistant" || message.role === "tool") {
      throw new Error(`blind review isolation violated: forbidden ${message.role} turn present`)
    }
  }

  const canonPoolText = opts?.canonPoolText
  if (canonPoolText && canonPoolText.length > 0) {
    const first = messages[0]
    if (!first || first.role !== "system") {
      throw new Error("blind review isolation violated: messages[0] must be system when canonPoolText is provided")
    }
    const firstText = extractFirstTextFromContent(first.content)
    if (!firstText.startsWith(canonPoolText)) {
      throw new Error("blind review isolation violated: system[0] does not start with ProjectCanonPool")
    }
  }

  for (const message of messages) {
    const texts = collectScannableTexts(message)
    for (const text of texts) {
      for (const marker of BLIND_REVIEW_FORBIDDEN_MARKERS) {
        if (text.includes(marker)) {
          throw new Error(`blind review isolation violated: forbidden marker "${marker}" found in ${message.role} message`)
        }
      }
    }
  }
}
