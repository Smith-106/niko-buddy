import { describe, expect, it } from "vitest"
import type { ChatMessage } from "@/lib/llm-client"
import { buildCanonPoolSystemBlock, buildProjectCanonPool } from "@/lib/stable-prefix"
import { assertBlindReviewIsolation } from "./blind-review-isolation"

describe("assertBlindReviewIsolation", () => {
  const pool = buildProjectCanonPool({ canonRulesBase: "## 世界规则基线\n灵气枯竭不可违背" })
  const canonBlock = buildCanonPoolSystemBlock(pool)!

  it("合法盲审消息（system 含 ProjectCanonPool + user 缓存正文块 + 非缓存维度后缀）通过校验", () => {
    const messages: ChatMessage[] = [
      {
        role: "system",
        content: [canonBlock, { type: "text", text: "你是专业网文审稿编辑。" }],
      },
      {
        role: "user",
        content: [
          { type: "text", text: "章节正文：雨夜祠堂。", cacheControl: true, cacheTtl: "5m" },
          { type: "text", text: "请按设定自治维度审查。" },
        ],
      },
    ]
    expect(() => assertBlindReviewIsolation(messages, { canonPoolText: pool.text })).not.toThrow()
  })

  it("存在 assistant 或 tool 回合时同步抛错", () => {
    const withAssistant: ChatMessage[] = [
      { role: "system", content: "审稿人" },
      { role: "assistant", content: "写手历史草稿" },
      { role: "user", content: "审查" },
    ]
    expect(() => assertBlindReviewIsolation(withAssistant)).toThrow(/blind review isolation violated.*assistant/)

    const withTool: ChatMessage[] = [
      { role: "system", content: "审稿人" },
      { role: "tool", tool_call_id: "tc_1", name: "read_chapter", content: "ok" },
      { role: "user", content: "审查" },
    ]
    expect(() => assertBlindReviewIsolation(withTool)).toThrow(/blind review isolation violated.*tool/)
  })

  it("提供 canonPoolText 时，system[0] 缺失或不以其开头立即抛错", () => {
    const noSystem: ChatMessage[] = [{ role: "user", content: "审查" }]
    expect(() => assertBlindReviewIsolation(noSystem, { canonPoolText: pool.text })).toThrow(
      /blind review isolation violated.*messages\[0\]/,
    )

    const mismatchSystem: ChatMessage[] = [
      { role: "system", content: [{ type: "text", text: "其他前缀" }] },
      { role: "user", content: "审查" },
    ]
    expect(() => assertBlindReviewIsolation(mismatchSystem, { canonPoolText: pool.text })).toThrow(
      /blind review isolation violated.*ProjectCanonPool/,
    )
  })

  it("在 system 或 user 非缓存后缀中检出 taskBrief / planBlueprint / <think> / 写手思考 时抛错", () => {
    for (const marker of ["taskBrief", "planBlueprint", "<think>", "写手思考"]) {
      const inSystem: ChatMessage[] = [
        { role: "system", content: `审稿说明 ${marker}` },
        { role: "user", content: "正文" },
      ]
      expect(() => assertBlindReviewIsolation(inSystem)).toThrow(/blind review isolation violated/)

      const inUserSuffix: ChatMessage[] = [
        { role: "system", content: "审稿说明" },
        {
          role: "user",
          content: [
            { type: "text", text: "冻结正文", cacheControl: true },
            { type: "text", text: `维度要求 ${marker}` },
          ],
        },
      ]
      expect(() => assertBlindReviewIsolation(inUserSuffix)).toThrow(/blind review isolation violated/)

      const inStringUser: ChatMessage[] = [
        { role: "system", content: "审稿说明" },
        { role: "user", content: `直接拼接 ${marker}` },
      ]
      expect(() => assertBlindReviewIsolation(inStringUser)).toThrow(/blind review isolation violated/)
    }
  })

  it("豁免 user 中 cacheControl=true 的冻结待审正文块（正文自身含 <think> 属草稿缺陷而非隔离违规）", () => {
    const messages: ChatMessage[] = [
      {
        role: "system",
        content: [canonBlock, { type: "text", text: "你是审稿人。" }],
      },
      {
        role: "user",
        content: [
          {
            type: "text",
            text: "章节正文：\n他停下脚步。<think>这段泄露的思考文本属于待检草稿缺陷</think>",
            cacheControl: true,
            cacheTtl: "5m",
          },
          { type: "text", text: "请按文本完整性审查并报告泄露标记。" },
        ],
      },
    ]
    expect(() => assertBlindReviewIsolation(messages, { canonPoolText: pool.text })).not.toThrow()
  })

  it("覆盖字符串 system、无 text 块（纯图片/非数组）与 user 非 text 块跳过分支", () => {
    // 字符串 system 匹配 canonPoolText
    const stringSystemOk: ChatMessage[] = [
      { role: "system", content: `${pool.text}\n审稿规则` },
      {
        role: "user",
        content: [
          { type: "image", mediaType: "image/png", dataBase64: "AAAA" },
          { type: "text", text: "正常正文" },
        ],
      },
    ]
    expect(() => assertBlindReviewIsolation(stringSystemOk, { canonPoolText: pool.text })).not.toThrow()

    // system 数组不含 text 块 → extractFirstTextFromContent 返回 "" → 触发 ProjectCanonPool 校验失败
    const imageOnlySystem: ChatMessage[] = [
      { role: "system", content: [{ type: "image", mediaType: "image/png", dataBase64: "AAAA" }] },
      { role: "user", content: "正文" },
    ]
    expect(() => assertBlindReviewIsolation(imageOnlySystem, { canonPoolText: pool.text })).toThrow(
      /ProjectCanonPool/,
    )

    // 非字符串非数组 content（极端防御分支）
    const weirdContent: ChatMessage[] = [
      { role: "system", content: null as unknown as string },
      { role: "user", content: null as unknown as string },
    ]
    expect(() => assertBlindReviewIsolation(weirdContent, { canonPoolText: pool.text })).toThrow(
      /ProjectCanonPool/,
    )
    expect(() => assertBlindReviewIsolation(weirdContent)).not.toThrow()
  })
})
