import { describe, expect, it } from "vitest"
import type { ChatMessage } from "./llm-client"
import type { ContentBlock } from "./llm-providers"
import {
  COMPACT_HIGH_WATERMARK_RATIO,
  COMPACT_LOW_WATERMARK_RATIO,
  compactMessagesWithHysteresis,
  estimateChatMessagesTokens,
  estimateRequestScaffoldTokens,
  resolveHysteresisCompactionPlan,
  selectLaggedHistoryWindow,
  trimChatMessagesToBudget,
  trimChatMessagesToTokenBudget,
} from "./chat-request-budget"
import { estimateMessagesTokens, estimateScaffoldTokens } from "./token-estimator"

function text(length: number, char = "x"): string {
  return char.repeat(length)
}

function totalTextLength(messages: ChatMessage[]): number {
  return messages.reduce((sum, message) => {
    if (typeof message.content === "string") return sum + message.content.length
    return sum + message.content.reduce((inner, block) => inner + (block.type === "text" ? block.text.length : 0), 0)
  }, 0)
}

describe("trimChatMessagesToBudget", () => {
  it("keeps the system prompt and latest user request while dropping oldest long history first", () => {
    const messages: ChatMessage[] = [
      { role: "system", content: text(1_000, "s") },
      { role: "user", content: "write chapter 39" },
      { role: "assistant", content: text(5_000, "a") },
      { role: "user", content: "write chapter 40" },
      { role: "assistant", content: text(5_000, "b") },
      { role: "user", content: "continue next chapter" },
    ]

    const trimmed = trimChatMessagesToBudget(messages, 6_200)

    expect(trimmed[0]).toBe(messages[0])
    expect(trimmed[trimmed.length - 1]).toBe(messages[messages.length - 1])
    expect(totalTextLength(trimmed)).toBeLessThanOrEqual(6_200)
    expect(trimmed).not.toContain(messages[1])
    expect(trimmed).not.toContain(messages[2])
    expect(trimmed).toContain(messages[4])
  })

  it("truncates oversized assistant history instead of dropping the current request", () => {
    const messages: ChatMessage[] = [
      { role: "system", content: text(500, "s") },
      { role: "assistant", content: text(10_000, "a") },
      { role: "user", content: "continue next chapter" },
    ]

    const trimmed = trimChatMessagesToBudget(messages, 2_000)

    expect(trimmed[0]).toBe(messages[0])
    expect(trimmed[trimmed.length - 1]).toBe(messages[messages.length - 1])
    expect(totalTextLength(trimmed)).toBeLessThanOrEqual(2_000)
    expect(String(trimmed[1]?.content)).toContain("[history truncated]")
  })
})

describe("trimChatMessagesToBudget — full-coverage extensions", () => {
  it("returns empty messages unchanged", () => {
    expect(trimChatMessagesToBudget([], 1_000)).toEqual([])
  })

  it("returns messages unchanged for a non-finite budget", () => {
    const messages: ChatMessage[] = [{ role: "user", content: "hi" }]
    expect(trimChatMessagesToBudget(messages, NaN)).toBe(messages)
    expect(trimChatMessagesToBudget(messages, Infinity)).toBe(messages)
  })

  it("returns messages unchanged for a non-positive budget", () => {
    const messages: ChatMessage[] = [{ role: "user", content: "hi" }]
    expect(trimChatMessagesToBudget(messages, 0)).toBe(messages)
    expect(trimChatMessagesToBudget(messages, -5)).toBe(messages)
  })

  it("returns messages unchanged when they fit the budget", () => {
    const messages: ChatMessage[] = [{ role: "user", content: "hi" }]
    expect(trimChatMessagesToBudget(messages, 1_000)).toBe(messages)
  })

  it("trims array content blocks from the tail, keeping small images and dropping oversized ones", () => {
    const messages: ChatMessage[] = [
      { role: "system", content: text(100, "s") },
      {
        role: "user",
        content: [
          { type: "text", text: text(500) },
          { type: "image", mediaType: "image/png", dataBase64: text(40, "i") },
          { type: "image", mediaType: "image/png", dataBase64: text(100_000, "I") },
          { type: "text", text: text(30) },
        ],
      },
      { role: "user", content: "last" },
    ]

    const trimmed = trimChatMessagesToBudget(messages, 400)

    expect(totalTextLength(trimmed)).toBeLessThanOrEqual(400)
    const blocks = trimmed[1]?.content as ContentBlock[]
    expect(Array.isArray(blocks)).toBe(true)
    const imageBlocks = blocks.filter((block) => block.type !== "text")
    expect(imageBlocks).toHaveLength(1)
    expect(imageBlocks[0]?.dataBase64).toBe(text(40, "i"))
    expect(blocks[blocks.length - 1]?.type).toBe("text")
  })

  it("skips holes in block arrays while trimming", () => {
    const sparse = [
      { type: "text", text: text(500) },
       
      ,
      { type: "text", text: text(20) },
    ] as ContentBlock[]
    const messages: ChatMessage[] = [
      { role: "system", content: text(100, "s") },
      { role: "user", content: sparse },
      { role: "user", content: "last" },
    ]

    const trimmed = trimChatMessagesToBudget(messages, 300)

    expect(Array.isArray(trimmed[1]?.content)).toBe(true)
    expect(totalTextLength(trimmed)).toBeLessThanOrEqual(300)
  })

  it("preserves consecutive leading system messages while trimming history", () => {
    const messages: ChatMessage[] = [
      { role: "system", content: text(1_000, "s") },
      { role: "system", content: text(1_000, "s") },
      { role: "user", content: text(5_000) },
      { role: "user", content: "last" },
    ]

    const trimmed = trimChatMessagesToBudget(messages, 3_000)

    expect(trimmed[0]).toBe(messages[0])
    expect(trimmed[1]).toBe(messages[1])
    expect(trimmed[trimmed.length - 1]).toBe(messages[messages.length - 1])
    expect(totalTextLength(trimmed)).toBeLessThanOrEqual(3_000)
  })

  it("never trims the cacheControl-bearing system block (G7 world-rules zero-truncation)", () => {
    // 生产形态：稳定前缀（含 canonRules）以 cacheControl 块投递，动态段是第二个块。
    const stable = text(5_000, "s")
    const messages: ChatMessage[] = [
      {
        role: "system",
        content: [
          { type: "text", text: stable, cacheControl: true },
          { type: "text", text: text(4_000, "d") },
        ],
      },
      { role: "user", content: text(10_000) },
    ]

    const trimmed = trimChatMessagesToBudget(messages, 3_000)

    // G7：缓存块（稳定前缀 + canonRules）逐字保留；可压缩的是非缓存动态块。
    // 历史行为是 Pass 3 整体裁掉 system（等价于规则被静默丢弃），已废弃。
    const blocks = trimmed[0]?.content as { text: string; cacheControl?: boolean }[]
    expect(blocks[0]?.text).toBe(stable)
    expect(blocks[0]?.cacheControl).toBe(true)
    // 动态块可被压到空（超额 11000 > 其自身 4000），但绝不反过来动缓存块。
    expect(blocks.length === 1 || (blocks[1]!.text.length ?? 0) < 4_000).toBe(true)
    expect(String(trimmed[1]?.content)).toHaveLength(10_000)
  })

  it("trims a text block to empty when the target length is zero", () => {
    const messages: ChatMessage[] = [
      { role: "system", content: text(100, "s") },
      { role: "user", content: [{ type: "text", text: text(100) }] },
      { role: "user", content: "last" },
    ]

    const trimmed = trimChatMessagesToBudget(messages, 50)

    // 字符串形态 system 无 cacheControl 标记 → 不承载受保护缓存前缀，沿用通用裁剪。
    expect(trimmed[1]?.content).toEqual([])
    expect(String(trimmed[0]?.content)).toHaveLength(46)
  })

  it("system 动态块字符总数为 0 时跳过该消息（无可压缩空间 → 原样保留）", () => {
    // 可压缩集合非空（有一个动态块）但其字符数为 0 → 不能再压；该消息必须原样保留，
    // 超额交给上游报错，而不是把承载规则的缓存块丢掉。
    const stable = text(100, "s")
    const messages: ChatMessage[] = [
      {
        role: "system",
        content: [
          { type: "text", text: stable, cacheControl: true },
          { type: "text", text: "" },
        ],
      },
      { role: "user", content: text(1_000, "u") },
    ]

    const trimmed = trimChatMessagesToBudget(messages, 200)

    expect(trimmed[0]).toBe(messages[0])
    const blocks = trimmed[0]?.content as ContentBlock[]
    expect(blocks).toHaveLength(2)
    expect(blocks[0]).toMatchObject({ text: stable, cacheControl: true })
    // 超额无法消除 → 绝不静默丢掉规则
    expect(totalTextLength(trimmed)).toBe(1_100)
  })

  it("system 动态块为图片时按 dataBase64 计长度并整块丢弃（不按文本长度）", () => {
    const stable = text(100, "s")
    const messages: ChatMessage[] = [
      {
        role: "system",
        content: [
          { type: "text", text: stable, cacheControl: true },
          { type: "image", mediaType: "image/png", dataBase64: text(500, "i") },
        ],
      },
      { role: "user", content: text(1_000, "u") },
    ]

    const trimmed = trimChatMessagesToBudget(messages, 200)

    const blocks = trimmed[0]?.content as ContentBlock[]
    expect(blocks).toHaveLength(1)
    expect(blocks[0]).toMatchObject({ text: stable, cacheControl: true })
    expect(blocks.some((block) => block.type !== "text")).toBe(false)
  })

  it("Pass 3 兜底续压：缓存块不可压时仍会清空后续普通历史消息", () => {
    const stable = text(2_000, "s")
    const messages: ChatMessage[] = [
      { role: "system", content: [{ type: "text", text: stable, cacheControl: true }] },
      { role: "assistant", content: text(500, "a") },
      { role: "user", content: "继续" },
    ]

    const trimmed = trimChatMessagesToBudget(messages, 100)

    // 缓存块（世界规则）零截断；可压的只有普通历史消息
    const systemBlocks = trimmed[0]?.content as ContentBlock[]
    expect(systemBlocks).toHaveLength(1)
    expect(systemBlocks[0]).toMatchObject({ text: stable, cacheControl: true })
    expect(trimmed[1]?.content).toBe("")
    // 最后一条永不裁剪（保住当前意图）
    expect(String(trimmed[trimmed.length - 1]?.content)).toBe("继续")
  })
})

describe("estimate 转发器（v3 agent 兼容口径）", () => {
  it("estimateChatMessagesTokens 与估算器同值", () => {
    const messages: ChatMessage[] = [
      { role: "system", content: "你是写作助手。" },
      { role: "user", content: [
        { type: "text", text: "请续写第三章" },
        { type: "image", mediaType: "image/png", dataBase64: text(64, "i") },
      ] },
    ]

    const viaWrapper = estimateChatMessagesTokens(messages)

    expect(viaWrapper).toBe(estimateMessagesTokens(messages))
    expect(viaWrapper).toBeGreaterThan(0)
  })

  it("estimateRequestScaffoldTokens 与估算器同值（含 0 / 空入参）", () => {
    const tools = [{ type: "function", function: { name: "read_file", description: "读取文件", parameters: { type: "object" } } }]

    const viaWrapper = estimateRequestScaffoldTokens(tools)

    expect(viaWrapper).toBe(estimateScaffoldTokens(tools))
    expect(viaWrapper).toBeGreaterThan(0)
    expect(estimateRequestScaffoldTokens(undefined)).toBe(0)
  })
})

/**
 * P0 回归（2026-10-29）：trimChatMessagesToTokenBudget 的参数是 **token** 预算，
 * 但旧实现直接把它当 **字符** 预算传给字符裁剪器。
 *
 * runner.ts 传的是 `effectiveContext × 0.75`（token 数）。中文因 1 字符 ≈ 1 token
 * 碰巧接近；英文 4 字符/token，于是预算被用掉 1/4 就停手，**浪费约 4 倍上下文**。
 *
 * 注意：这组测试之前完全不存在——既有 11 例全部针对字符版 trimChatMessagesToBudget，
 * 真正被 runner 调用的 token 版零覆盖。这正是该 bug 能长期存在的原因。
 */
describe("trimChatMessagesToTokenBudget：token 语义（P0 回归）", () => {
  it("中文消息按 token 预算裁剪，不再被当作字符预算", async () => {
    const { estimateMessagesTokens } = await import("./token-estimator")
    const zh = "身体都是租的，你让我修仙？"
    const messages: ChatMessage[] = Array.from({ length: 40 }, (_, i) => ({
      role: "user" as const,
      content: `第${i}章：${zh.repeat(3)}`,
    }))

    const budget = 500
    const trimmed = trimChatMessagesToTokenBudget(messages, budget)
    const tokens = estimateMessagesTokens(trimmed)

    // 核心断言：裁剪后真的落在 token 预算内
    expect(tokens).toBeLessThanOrEqual(budget)
    // 且没有过度裁剪（旧实现会砍到远低于预算）
    expect(tokens).toBeGreaterThan(budget * 0.5)
    expect(trimmed.length).toBeLessThan(messages.length)
  })

  it("英文场景能用满预算（旧实现只用到约 1/4）", async () => {
    const { estimateMessagesTokens } = await import("./token-estimator")
    const messages: ChatMessage[] = Array.from({ length: 40 }, (_, i) => ({
      role: "user" as const,
      content: `Chapter ${i}: the body is rented and you want me to cultivate immortality.`,
    }))

    const budget = 400
    const trimmed = trimChatMessagesToTokenBudget(messages, budget)
    const tokens = estimateMessagesTokens(trimmed)

    expect(tokens).toBeLessThanOrEqual(budget)
    // 英文 4 字符/token，若能正确按 token 计，应能用掉预算的大部分
    expect(tokens).toBeGreaterThan(budget * 0.4)
  })

  it("未超预算时原样返回（不触发任何裁剪）", async () => {
    const { estimateMessagesTokens } = await import("./token-estimator")
    const messages: ChatMessage[] = [
      { role: "user", content: "你好" },
      { role: "assistant", content: "在的" },
    ]
    const budget = estimateMessagesTokens(messages) + 100
    expect(trimChatMessagesToTokenBudget(messages, budget)).toEqual(messages)
  })

  it("保留最新用户请求（裁剪不能丢掉当前意图）", async () => {
    const zh = "测".repeat(200)
    const messages: ChatMessage[] = [
      { role: "user", content: zh },
      { role: "assistant", content: zh },
      { role: "user", content: "最新问题：请回答这个" },
    ]
    const trimmed = trimChatMessagesToTokenBudget(messages, 300)
    const last = trimmed[trimmed.length - 1]
    expect(typeof last.content === "string" ? last.content : "").toContain("最新问题")
  })

  it("空数组与非正预算原样返回", () => {
    expect(trimChatMessagesToTokenBudget([], 100)).toEqual([])
    const messages: ChatMessage[] = [{ role: "user", content: "x".repeat(100) }]
    expect(trimChatMessagesToTokenBudget(messages, 0)).toEqual(messages)
    expect(trimChatMessagesToTokenBudget(messages, -5)).toEqual(messages)
    expect(trimChatMessagesToTokenBudget(messages, Number.NaN)).toEqual(messages)
  })

  it("纯 ASCII 多消息场景按 token 预算裁剪（不再 1:1 等同字符）", async () => {
    const { estimateMessagesTokens } = await import("./token-estimator")
    // 4000 字符英文 ≈ 1000 token；多消息才能触发裁剪（最后一条永不裁，见下例）
    const messages: ChatMessage[] = Array.from({ length: 20 }, (_, i) => ({
      role: i % 2 === 0 ? ("user" as const) : ("assistant" as const),
      content: `a`.repeat(200),
    }))
    const trimmed = trimChatMessagesToTokenBudget(messages, 500)
    expect(estimateMessagesTokens(trimmed)).toBeLessThanOrEqual(500)
    // 旧实现把 500 当字符预算（约 125 token），新实现应用满预算
    expect(estimateMessagesTokens(trimmed)).toBeGreaterThan(200)
  })

  it("【G7 零截断】超额只能由 system 段承担时，system 内容也绝不被 Pass 3 兜底裁剪", () => {
    // 构造：system 段承载 canonRules 远超预算，其余消息全可丢。
    // 旧实现 Pass 3 无 system 守卫 → 会把 canonRules 裁成空串；
    // 修复后 system 段逐字保留，超额交给上游/runner 报错。
    const canonRules = ["## 硬性世界规则", "规则条目：不可违背的世界设定。".repeat(50)].join(String.fromCharCode(10))
    const messages: ChatMessage[] = [
      {
        role: "system",
        content: [{ type: "text", text: canonRules, cacheControl: true }],
      },
      { role: "user", content: "写第三章" },
    ]
    const trimmed = trimChatMessagesToBudget(messages, 200)
    const sys = trimmed.find((m) => m.role === "system")
    const blocks = sys?.content as { text: string; cacheControl?: boolean }[]
    // 缓存块零截断：规则一字不少（超额交给上游/runner 报可读错误）。
    expect(blocks[0]?.text).toBe(canonRules)
  })

  it("【设计约束】最后一条消息永不裁剪——保住用户当前意图，超限由 runner 报可读错误", async () => {
    const { estimateMessagesTokens } = await import("./token-estimator")
    // 字符裁剪器的三处循环都是 `i < next.length - 1`，刻意不碰最后一条。
    // 单条超大消息因此无法被裁剪，这是既有设计而非缺陷：
    // runner.ts 会抛「模型上下文不足……请缩短输入」而不是默默截断用户问题。
    const messages: ChatMessage[] = [{ role: "user", content: "a".repeat(4000) }]
    const trimmed = trimChatMessagesToTokenBudget(messages, 500)
    expect(trimmed).toEqual(messages)
    expect(estimateMessagesTokens(trimmed)).toBeGreaterThan(500)
  })

  it("TC-003：O(M) 裁剪器在长对话历史（200 条）下保留前置 system 与末尾 user 并精准收敛至预算内", () => {
    const messages: ChatMessage[] = [
      { role: "system", content: text(500, "s") },
      { role: "system", content: text(300, "r") },
      ...Array.from({ length: 197 }, (_, idx) => ({
        role: (idx % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
        content: text(200, idx % 2 === 0 ? "u" : "a"),
      })),
      { role: "user", content: "最终请求" },
    ]
    const trimmed = trimChatMessagesToBudget(messages, 1_500)
    expect(trimmed[0]).toBe(messages[0])
    expect(trimmed[1]).toBe(messages[1])
    expect(trimmed[trimmed.length - 1]).toBe(messages[messages.length - 1])
    expect(totalTextLength(trimmed)).toBeLessThanOrEqual(1_500)
    expect(trimmed.length).toBeLessThan(messages.length)
  })
})

describe("P1 82%→55% 双水位滞后压缩协同（Hysteresis Compaction）", () => {
  it("默认水位常量为 82% 高水位 / 55% 低水位，未超 82% 时原样返回同一引用（零前缀改动）", () => {
    expect(COMPACT_HIGH_WATERMARK_RATIO).toBe(0.82)
    expect(COMPACT_LOW_WATERMARK_RATIO).toBe(0.55)

    // maxContextTokens = 1000 → trigger = 820, target = 550
    const messages: ChatMessage[] = [
      { role: "system", content: [{ type: "text", text: "规".repeat(100), cacheControl: true }] },
      { role: "user", content: "问".repeat(250) },
      { role: "assistant", content: "答".repeat(250) },
      { role: "user", content: "续".repeat(120) },
    ]
    const tokens = estimateChatMessagesTokens(messages)
    expect(tokens).toBeGreaterThan(550)
    expect(tokens).toBeLessThanOrEqual(820)

    const result = compactMessagesWithHysteresis(messages, { maxContextTokens: 1000 })
    expect(result.compacted).toBe(false)
    expect(result.messages).toBe(messages)
    expect(result.triggerTokens).toBe(820)
    expect(result.targetTokens).toBe(550)
  })

  it("超过 82% 高水位时一次性压缩至 <= 55% 低水位，后续多轮追加落在 55%–82% 缓冲带内不再改动前缀", () => {
    const systemMsg: ChatMessage = {
      role: "system",
      content: [{ type: "text", text: "正史规则：不可违背。".repeat(8), cacheControl: true }],
    }
    const messages: ChatMessage[] = [
      systemMsg,
      ...Array.from({ length: 10 }, (_, idx) => ({
        role: (idx % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
        content: `第${idx}轮记录：${"甲".repeat(85)}`,
      })),
      { role: "user", content: "当前指令：推进主线" },
    ]
    const beforeTokens = estimateChatMessagesTokens(messages)
    expect(beforeTokens).toBeGreaterThan(820)

    const compacted = compactMessagesWithHysteresis(messages, { maxContextTokens: 1000 })
    expect(compacted.compacted).toBe(true)
    expect(compacted.tokensAfter).toBeLessThanOrEqual(550)
    // 稳定前缀 system 缓存块原样保留
    expect(compacted.messages[0]).toBe(systemMsg)

    // 后续追加新一轮（落入 55%–82% 缓冲带）→ 不触发压缩，前缀字节级稳定
    const roundNext: ChatMessage[] = [
      ...compacted.messages,
      { role: "assistant", content: "乙".repeat(80) },
      { role: "user", content: "丙".repeat(80) },
    ]
    const nextTokens = estimateChatMessagesTokens(roundNext)
    expect(nextTokens).toBeGreaterThan(550)
    expect(nextTokens).toBeLessThanOrEqual(820)
    const afterNext = compactMessagesWithHysteresis(roundNext, { maxContextTokens: 1000 })
    expect(afterNext.compacted).toBe(false)
    expect(afterNext.messages).toBe(roundNext)
  })

  it("计入工具脚手架 token 并在超大脚手架下安全兜底（不归零也不死循环）", () => {
    const messages: ChatMessage[] = [
      { role: "system", content: "sys" },
      { role: "user", content: "甲".repeat(500) },
      { role: "user", content: "当前请求" },
    ]
    // maxContext=1000, scaffold=400 → trigger=820 (msgBudget=420), target=550 (msgBudget=150)
    const plan = resolveHysteresisCompactionPlan(messages, {
      maxContextTokens: 1000,
      scaffoldTokens: 400,
    })
    expect(plan.shouldCompact).toBe(true)
    expect(plan.messageTriggerBudget).toBe(420)
    expect(plan.messageTargetBudget).toBe(150)

    // 极端脚手架 >= targetTokens(550) 时按比例兜底为正数
    const extremePlan = resolveHysteresisCompactionPlan(messages, {
      maxContextTokens: 1000,
      scaffoldTokens: 700,
    })
    expect(extremePlan.messageTriggerBudget).toBe(120)
    expect(extremePlan.messageTargetBudget).toBeGreaterThan(0)
    expect(extremePlan.messageTargetBudget).toBeLessThanOrEqual(extremePlan.messageTriggerBudget)

    // 非法 maxContextTokens → 安全不触发
    const zeroPlan = resolveHysteresisCompactionPlan(messages, { maxContextTokens: 0 })
    expect(zeroPlan.shouldCompact).toBe(false)
    expect(zeroPlan.effectiveMessageBudget).toBe(0)
  })

  it("工具调用对原子保护：丢弃旧 assistant(tool_calls) 时同步清理其孤儿 tool 结果，且保护尾部活跃工具轮次", () => {
    const messages: ChatMessage[] = [
      { role: "system", content: "sys" },
      { role: "user", content: "开始任务" },
      {
        role: "assistant",
        content: "",
        tool_calls: [{ id: "tc-old", type: "function", function: { name: "read_file", arguments: "{\"p\":\"a\"}" } }],
      },
      { role: "tool", tool_call_id: "tc-old", content: "旧工具结果".repeat(120) },
      {
        role: "assistant",
        content: "",
        tool_calls: [
          { id: "tc-cur-1", type: "function", function: { name: "read_file", arguments: "{\"p\":\"b\"}" } },
          { id: "tc-cur-2", type: "function", function: { name: "read_file", arguments: "{\"p\":\"c\"}" } },
        ],
      },
      { role: "tool", tool_call_id: "tc-cur-1", content: "最新结果一" },
      { role: "tool", tool_call_id: "tc-cur-2", content: "最新结果二" },
    ]

    const trimmed = trimChatMessagesToTokenBudget(messages, 160)
    // 不得出现无前驱 assistant(tool_calls) 的孤儿 tool（旧 tc-old 必须成对移除）
    expect(trimmed.some((m) => m.tool_call_id === "tc-old")).toBe(false)
    // 尾部活跃工具轮次（assistant + tc-cur-1 + tc-cur-2）完整成对保留
    const assistantIdx = trimmed.findIndex((m) => m.role === "assistant" && m.tool_calls?.some((c) => c.id === "tc-cur-1"))
    expect(assistantIdx).toBeGreaterThan(0)
    expect(trimmed[assistantIdx + 1]?.tool_call_id).toBe("tc-cur-1")
    expect(trimmed[assistantIdx + 2]?.tool_call_id).toBe("tc-cur-2")
  })

  it("K-03: Pass 1/2 完整保护非 system 消息中的 cacheControl 块（如 user[0] BP3），仅压动态块", () => {
    const bp3Static = "只读章节快照锚点BP3_".repeat(12)
    const messages: ChatMessage[] = [
      { role: "system", content: [{ type: "text", text: "系统稳定段", cacheControl: true }] },
      {
        role: "user",
        content: [
          { type: "text", text: bp3Static, cacheControl: true },
          { type: "text", text: "动态可压增量".repeat(80) },
        ],
      },
      { role: "assistant", content: "中间闲聊".repeat(60) },
      { role: "user", content: "最新用户指令" },
    ]

    const trimmed = trimChatMessagesToBudget(messages, 450)
    const user0 = trimmed.find((m) => m.role === "user" && Array.isArray(m.content))
    expect(user0).toBeDefined()
    const blocks = user0!.content as Array<{ type: string; text?: string; cacheControl?: boolean }>
    expect(blocks[0]).toEqual({ type: "text", text: bp3Static, cacheControl: true })
  })

  it("K-05: selectLaggedHistoryWindow 结果长度 <= max、起点仅按 step 跳变、max <= 0 返回空", () => {
    expect(selectLaggedHistoryWindow([1, 2, 3], 0)).toEqual([])
    expect(selectLaggedHistoryWindow([1, 2, 3], -5)).toEqual([])
    expect(selectLaggedHistoryWindow([1, 2, 3], 4)).toEqual([1, 2, 3])

    // max=6, 默认 step=3：len=7..9 时 drop=3（起点恒为索引 3）；len=10 时 drop=6（起点前移 step=3）
    const starts: number[] = []
    for (let len = 7; len <= 12; len += 1) {
      const history = Array.from({ length: len }, (_, i) => i)
      const win = selectLaggedHistoryWindow(history, 6)
      expect(win.length).toBeLessThanOrEqual(6)
      expect(win[win.length - 1]).toBe(len - 1)
      starts.push(win[0]!)
    }
    expect(starts).toEqual([3, 3, 3, 6, 6, 6])
  })

  it("W2-6: 压缩触发后在动态尾部追加指令重述锚点且 100% 保持 BP1 前缀引用不变", () => {
    const systemMsg: ChatMessage = {
      role: "system",
      content: [{ type: "text", text: "正史规则：严禁违背。", cacheControl: true }],
    }
    const baseHistory: ChatMessage[] = [
      systemMsg,
      ...Array.from({ length: 10 }, (_, idx) => ({
        role: (idx % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
        content: `第${idx}轮记录：${"甲".repeat(85)}`,
      })),
      { role: "user", content: "当前指令：续写主线" },
    ]

    // 默认启用尾部锚点，BP1 system 引用严格不变
    const withDefault = compactMessagesWithHysteresis(baseHistory, { maxContextTokens: 1000 })
    expect(withDefault.compacted).toBe(true)
    expect(withDefault.tailAnchorApplied).toBe(true)
    expect(withDefault.messages[0]).toBe(systemMsg)
    expect(withDefault.tokensAfter).toBeLessThanOrEqual(550)
    expect(String(withDefault.messages[withDefault.messages.length - 1]?.content)).toContain("[Compaction Anchor]")

    // 自定义锚点 + 幂等（已包含时不重复追加）
    const customAnchor = "[重述] 严格按大纲推进"
    const withCustom = compactMessagesWithHysteresis(baseHistory, {
      maxContextTokens: 1000,
      tailAnchorInstruction: customAnchor,
    })
    expect(withCustom.tailAnchorApplied).toBe(true)
    expect(String(withCustom.messages[withCustom.messages.length - 1]?.content)).toContain(customAnchor)

    // 末条消息已含相同锚点时不重复追加（字符串 & 内容块）
    const alreadyAnchored: ChatMessage[] = [
      ...baseHistory.slice(0, -1),
      { role: "user", content: `续写主线\n\n${customAnchor}` },
    ]
    const idempotentStr = compactMessagesWithHysteresis(alreadyAnchored, {
      maxContextTokens: 1000,
      tailAnchorInstruction: customAnchor,
    })
    expect(idempotentStr.tailAnchorApplied).toBe(false)

    const alreadyAnchoredBlocks: ChatMessage[] = [
      ...baseHistory.slice(0, -1),
      { role: "user", content: [{ type: "text", text: `多块\n\n${customAnchor}` }] },
    ]
    const idempotentBlocks = compactMessagesWithHysteresis(alreadyAnchoredBlocks, {
      maxContextTokens: 1000,
      tailAnchorInstruction: customAnchor,
    })
    expect(idempotentBlocks.tailAnchorApplied).toBe(false)

    // 数组内容块 user 尾部追加
    const blockHistory: ChatMessage[] = [
      systemMsg,
      ...Array.from({ length: 10 }, (_, idx) => ({
        role: (idx % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
        content: `记录${idx}：${"乙".repeat(85)}`,
      })),
      { role: "user", content: [{ type: "text", text: "多块用户指令" }] },
    ]
    const withBlocks = compactMessagesWithHysteresis(blockHistory, {
      maxContextTokens: 1000,
      tailAnchorInstruction: customAnchor,
    })
    expect(withBlocks.tailAnchorApplied).toBe(true)
    const lastBlocks = withBlocks.messages[withBlocks.messages.length - 1]?.content as ContentBlock[]
    expect(lastBlocks[lastBlocks.length - 1]).toEqual({ type: "text", text: `\n\n${customAnchor}` })

    // 末尾非 user 消息时在尾部新增 user 锚点消息
    const trailingAssistant: ChatMessage[] = [
      systemMsg,
      ...Array.from({ length: 10 }, (_, idx) => ({
        role: (idx % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
        content: `记录${idx}：${"丙".repeat(85)}`,
      })),
      { role: "assistant", content: "工具调用完成" },
    ]
    const withAssistantTail = compactMessagesWithHysteresis(trailingAssistant, {
      maxContextTokens: 1000,
      tailAnchorInstruction: customAnchor,
    })
    expect(withAssistantTail.tailAnchorApplied).toBe(true)
    expect(withAssistantTail.messages[withAssistantTail.messages.length - 1]).toEqual({
      role: "user",
      content: customAnchor,
    })

    // 传 false 或空白字符串时禁用锚点
    const disabled = compactMessagesWithHysteresis(baseHistory, {
      maxContextTokens: 1000,
      tailAnchorInstruction: false,
    })
    expect(disabled.tailAnchorApplied).toBe(false)
    expect(String(disabled.messages[disabled.messages.length - 1]?.content)).not.toContain("[Compaction Anchor]")

    const blankDisabled = compactMessagesWithHysteresis(baseHistory, {
      maxContextTokens: 1000,
      tailAnchorInstruction: "   ",
    })
    expect(blankDisabled.tailAnchorApplied).toBe(false)

    // 极小目标预算不足以容纳尾部锚点时自动跳过锚点（不突破目标水位）
    const tightAnchor = compactMessagesWithHysteresis(baseHistory, {
      maxContextTokens: 1000,
      scaffoldTokens: 540,
      tailAnchorInstruction: "超长锚点".repeat(30),
    })
    expect(tightAnchor.compacted).toBe(true)
    expect(tightAnchor.tailAnchorApplied).toBe(false)
  })

  it("#196.8: trimChatMessagesToTokenBudget 启用 hysteresis 后在 <=82% 保持原引用护住前缀缓存，超 82% 一次性压至 55%", () => {
    const systemMsg: ChatMessage = {
      role: "system",
      content: [{ type: "text", text: "系统规则稳定前缀", cacheControl: true }],
    }
    const underHighWatermark: ChatMessage[] = [
      systemMsg,
      { role: "user", content: "甲".repeat(300) },
      { role: "assistant", content: "乙".repeat(300) },
      { role: "user", content: "继续推进剧情" },
    ]
    // 估算低于 820 tokens（82% of 1000）→ 原数组引用不变，零前缀改动
    const preserved = trimChatMessagesToTokenBudget(underHighWatermark, 1000, { hysteresis: true })
    expect(preserved).toBe(underHighWatermark)

    // 超过 82% 高水位 → 触发迟滞压缩一次性回落至 <= 550 tokens，且 BP1 system 前缀引用严格保留
    const overHighWatermark: ChatMessage[] = [
      systemMsg,
      ...Array.from({ length: 10 }, (_, idx) => ({
        role: (idx % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
        content: `第${idx}轮历史：${"丙".repeat(85)}`,
      })),
      { role: "user", content: "当前写作指令" },
    ]
    const compacted = trimChatMessagesToTokenBudget(overHighWatermark, 1000, { hysteresis: true })
    expect(compacted).not.toBe(overHighWatermark)
    expect(compacted[0]).toBe(systemMsg)
    expect(estimateChatMessagesTokens(compacted)).toBeLessThanOrEqual(550)
    expect(String(compacted[compacted.length - 1]?.content)).toContain("[Compaction Anchor]")

    // 压回低水位后追加新一轮仍 <= 82% → 再次返回原引用（多轮连续命中前缀缓存）
    const nextRound: ChatMessage[] = [...compacted, { role: "assistant", content: "收到，继续。" }]
    const afterNext = trimChatMessagesToTokenBudget(nextRound, 1000, { hysteresis: true })
    expect(afterNext).toBe(nextRound)
  })
})
