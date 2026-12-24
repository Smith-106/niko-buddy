// SPDX-License-Identifier: GPL-3.0-only

import type { ChatMessage } from "@/lib/llm-providers"

const CUSTOM_REWRITE_SYSTEM_PROMPT = [
  "你是长篇小说写作编辑助手。请严格遵循作者给出的自由改写指令改写选中的小说正文片段。",
  "除非指令明确要求调整，否则请保留既有剧情事实、人物设定与时间线一致性。",
  "输出仅返回改写后的正文片段，不要添加任何解释、前缀或 Markdown 围栏。",
].join("\n")

/** 构造编辑器选区自由指令 AI 改写提示词消息（置于 src/lib 以避免组件层硬编码中文模板）。 */
export function buildCustomInstructionMessages(text: string, instruction: string): ChatMessage[] {
  return [
    { role: "system", content: CUSTOM_REWRITE_SYSTEM_PROMPT },
    {
      role: "user",
      content: `改写指令：${instruction}\n\n请仅返回改写后的正文片段，不要解释。\n\n待改写正文：\n\n${text}`,
    },
  ]
}
