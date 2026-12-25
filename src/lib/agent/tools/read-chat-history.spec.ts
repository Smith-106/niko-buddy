/** read-chat-history.ts 完整分支单测 */
import { describe, expect, it } from "vitest"
import { createReadChatHistoryTool } from "./read-chat-history"

describe("createReadChatHistoryTool", () => {
  const sampleConversations = [
    {
      id: "conv-1",
      title: "第一章大纲讨论",
      messages: [
        { role: "user", content: "主角开篇应该在哪里？" },
        { role: "assistant", content: "建议从雨夜废墟切入。" },
      ],
    },
    {
      id: "conv-2",
      title: "世界观设定复核",
      messages: [{ role: "user", content: "核对货币体系" }],
    },
  ]

  it("finds conversations by conversationId and formats user/assistant roles", async () => {
    const tool = createReadChatHistoryTool(sampleConversations)
    const result = await tool.execute({ conversationId: "conv-1" }, {} as never)
    expect(result).toBe("[用户]: 主角开篇应该在哪里？\n\n[AI]: 建议从雨夜废墟切入。")
  })

  it("finds conversations by fuzzy conversationTitle", async () => {
    const tool = createReadChatHistoryTool(sampleConversations)
    const result = await tool.execute({ conversationTitle: "世界观" }, {} as never)
    expect(result).toBe("[用户]: 核对货币体系")
  })

  it("returns contextual error when neither conversationId nor conversationTitle matches", async () => {
    const tool = createReadChatHistoryTool(sampleConversations)
    expect(await tool.execute({ conversationId: "missing-id" }, {} as never)).toBe(
      "错误：未找到会话「missing-id」",
    )
    expect(await tool.execute({ conversationTitle: "不存在的会话" }, {} as never)).toBe(
      "错误：未找到会话「不存在的会话」",
    )
  })
})
