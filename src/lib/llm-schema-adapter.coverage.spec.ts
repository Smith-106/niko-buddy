import { afterEach, describe, expect, it, vi } from "vitest"
import {
  applyJsonSchemaOverride,
  normalizeStandardJsonSchema,
  parseStructuredJsonOutput,
  toGeminiResponseSchema,
} from "./llm-schema-adapter"

afterEach(() => {
  vi.restoreAllMocks()
})

describe("llm-schema-adapter branch coverage", () => {
  it("normalizeStandardJsonSchema drops undefined fields and root meta keys", () => {
    const out = normalizeStandardJsonSchema({
      $schema: "https://json-schema.org/draft/2020-12/schema",
      $id: "root-id",
      type: "object",
      omitted: undefined,
      nested: [{ keep: 1, drop: undefined }],
    })
    expect(out).toEqual({
      type: "object",
      nested: [{ keep: 1 }],
    })
    expect("omitted" in out).toBe(false)
  })

  it("toGeminiResponseSchema handles union types without null and null-only union types", () => {
    const out = toGeminiResponseSchema({
      type: "object",
      properties: {
        multiNoNull: { type: ["string", "number"] },
        onlyNull: { type: ["null"] },
        dropped: undefined,
      },
    })
    const props = out.properties as Record<string, Record<string, unknown>>
    expect(props.multiNoNull).toEqual({ type: "string" })
    expect(props.onlyNull).toEqual({ nullable: true })
    expect("dropped" in props).toBe(false)
  })

  it("applyJsonSchemaOverride covers explicit name, fallback sanitized name, and existing google generationConfig", () => {
    const openaiExplicit = applyJsonSchemaOverride(
      "openai",
      {},
      { type: "object", title: "Ignored" },
      { name: "  Custom Schema! v2  ", strict: false },
    )
    expect(openaiExplicit.response_format).toMatchObject({
      type: "json_schema",
      json_schema: { name: "Custom_Schema_v2", strict: false },
    })

    const openaiPunctOnly = applyJsonSchemaOverride(
      "openai",
      {},
      { type: "object", title: "!!!###" },
    )
    expect(openaiPunctOnly.response_format).toMatchObject({
      json_schema: { name: "structured_output", strict: true },
    })

    const existingSchema = { type: "STRING" }
    const googleExisting = applyJsonSchemaOverride(
      "google",
      {
        generationConfig: {
          temperature: 0.3,
          responseMimeType: "application/json",
          responseSchema: existingSchema,
        },
      },
      { type: "object" },
    )
    expect(googleExisting.generationConfig).toEqual({
      temperature: 0.3,
      responseMimeType: "application/json",
      responseSchema: existingSchema,
    })
  })

  it("parseStructuredJsonOutput covers non-string input, empty fence, unbalanced spans, escapes, nested braces, and inline fences", () => {
    expect(() => parseStructuredJsonOutput(42 as unknown as string)).toThrow(SyntaxError)
    expect(() => parseStructuredJsonOutput("```json\n```")).toThrow(SyntaxError)

    // 单引号 + 转义反斜杠与引号：绕过 JSON.parse 进入 isJsonLikeSpanBalanced 的 escape 分支
    const escaped = parseStructuredJsonOutput<{ a: string }>("```json\n{'a': 'x\\\\\\'y',}\n```")
    expect(escaped.a).toBe("x\\'y")

    // 无括号围栏内容 -> isJsonLikeSpanBalanced start < 0 -> extractFirstBalancedJsonSpan start < 0
    const noBraces = parseStructuredJsonOutput("```json\nplain words only\n```")
    expect(noBraces).toBe("plain words only")

    // 错配括号触发 isJsonLikeSpanBalanced 栈失配，回退到 fullTrimmed 判断为 false 并抛 SyntaxError
    expect(() => parseStructuredJsonOutput("```json\n{[}]\n```\n{\"ok\": 1}\n```")).toThrow(SyntaxError)

    // JSON 字符串内嵌三反引号：首个内联 fence 截断无效，fullTrimmed 整体 JSON.parse 成功
    const inlineFenceInsideJson = parseStructuredJsonOutput<{ a: string }>(
      "```json\n{\"a\":\"hello```world\"}",
    )
    expect(inlineFenceInsideJson).toEqual({ a: "hello```world" })

    // 嵌套对象触发 extractFirstBalancedJsonSpan 中 depth > 0 的闭括号路径
    const nested = parseStructuredJsonOutput<{ outer: { inner: number } }>(
      "前导说明 {\"outer\":{\"inner\":7}} 尾随说明",
    )
    expect(nested).toEqual({ outer: { inner: 7 } })
  })

  it("parseStructuredJsonOutput rethrows non-SyntaxError from JSON.parse and formats non-Error repair failure", () => {
    const realParse = JSON.parse
    vi.spyOn(JSON, "parse").mockImplementationOnce(() => {
      throw new TypeError("unexpected parse trap")
    })
    expect(() => parseStructuredJsonOutput("{}")).toThrow(TypeError)

    // 前几次 tryJsonParseOnly 抛 SyntaxError，最后 jsonrepair 后的 JSON.parse 抛非 Error 字符串
    let calls = 0
    vi.spyOn(JSON, "parse").mockImplementation((text: string) => {
      calls += 1
      if (calls <= 2) {
        return realParse(text)
      }
      throw "string-parse-failure"
    })
    expect(() => parseStructuredJsonOutput("{broken: 1}")).toThrow("string-parse-failure")
  })
})
