import { describe, expect, it } from "vitest"
import {
  applyJsonSchemaOverride,
  parseStructuredJsonOutput,
  toGeminiResponseSchema,
} from "./llm-schema-adapter"

describe("llm-schema-adapter", () => {
  const sampleSchema: Record<string, unknown> = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    title: "Chapter Snapshot",
    type: "object",
    additionalProperties: false,
    properties: {
      summary: { type: "string" },
      characters: { type: "array", items: { type: "string" } },
      mood: { type: ["string", "null"] },
    },
    required: ["summary", "characters"],
  }

  it("applies OpenAI response_format without mutating existing response_format", () => {
    const body: Record<string, unknown> = { model: "gpt-4o", messages: [] }
    applyJsonSchemaOverride("openai", body, sampleSchema)
    expect(body.response_format).toEqual({
      type: "json_schema",
      json_schema: {
        name: "Chapter_Snapshot",
        strict: true,
        schema: {
          title: "Chapter Snapshot",
          type: "object",
          additionalProperties: false,
          properties: {
            summary: { type: "string" },
            characters: { type: "array", items: { type: "string" } },
            mood: { type: ["string", "null"] },
          },
          required: ["summary", "characters"],
        },
      },
    })

    const preset = { type: "json_object" }
    const withExisting: Record<string, unknown> = { response_format: preset }
    applyJsonSchemaOverride("openai_compatible", withExisting, sampleSchema)
    expect(withExisting.response_format).toBe(preset)
  })

  it("applies Responses API text.format cleanly", () => {
    const body: Record<string, unknown> = { model: "gpt-5.4", input: [] }
    applyJsonSchemaOverride("responses", body, sampleSchema)
    expect(body.text).toEqual({
      format: {
        type: "json_schema",
        name: "Chapter_Snapshot",
        strict: true,
        schema: expect.objectContaining({
          type: "object",
          required: ["summary", "characters"],
        }),
      },
    })
  })

  it("applies Ollama format schema cleanly", () => {
    const body: Record<string, unknown> = { model: "qwen2.5", messages: [] }
    applyJsonSchemaOverride("ollama", body, sampleSchema)
    expect(body.format).toEqual(
      expect.objectContaining({
        type: "object",
        required: ["summary", "characters"],
      }),
    )
    expect((body.format as Record<string, unknown>).$schema).toBeUndefined()
  })

  it("applies Google Gemini generationConfig.responseMimeType and sanitized responseSchema", () => {
    const body: Record<string, unknown> = { contents: [] }
    applyJsonSchemaOverride("google", body, sampleSchema)
    expect(body.generationConfig).toEqual({
      responseMimeType: "application/json",
      responseSchema: {
        title: "Chapter Snapshot",
        type: "object",
        properties: {
          summary: { type: "string" },
          characters: { type: "array", items: { type: "string" } },
          mood: { type: "string", nullable: true },
        },
        required: ["summary", "characters"],
      },
    })
    expect(toGeminiResponseSchema(sampleSchema)).not.toHaveProperty("additionalProperties")
    expect(toGeminiResponseSchema(sampleSchema)).not.toHaveProperty("$schema")
  })

  it("parses fenced, trailing-comma, and single-quoted JSON via jsonrepair fallback", () => {
    const dirty = [
      "下面是结果：",
      "```json",
      "{",
      "  'summary': '夜雨入城',",
      "  'characters': ['林澈',],",
      "}",
      "```",
    ].join("\n")

    const parsed = parseStructuredJsonOutput<{ summary: string; characters: string[] }>(
      dirty,
      (v): v is { summary: string; characters: string[] } =>
        Boolean(v && typeof v === "object" && "summary" in v && Array.isArray((v as { characters?: unknown }).characters)),
    )
    expect(parsed).toEqual({ summary: "夜雨入城", characters: ["林澈"] })
  })

  it("parses JSON arrays and supports transformer validators; throws SyntaxError on empty or failing validation", () => {
    expect(parseStructuredJsonOutput<number[]>("```json\n[1, 2, 3,]\n```")).toEqual([1, 2, 3])
    expect(() => parseStructuredJsonOutput("   ")).toThrow(SyntaxError)
    expect(() =>
      parseStructuredJsonOutput('{"ok": true}', (v): v is { missing: string } =>
        Boolean(v && typeof v === "object" && "missing" in v),
      ),
    ).toThrow(SyntaxError)
  })

  it("STD-12: preserves JSON fields after embedded triple-backticks inside fenced valid and dirty outputs", () => {
    const fencedWithEmbedded = [
      "输出如下：",
      "```json",
      "{",
      '  "summary": "示例：\\n```ts\\nconst x = 1\\n```\\n完毕",',
      '  "characters": ["林澈", "苏未晞"],',
      '  "extra": "after-fence"',
      "}",
      "```",
      "附加说明：```txt\nignored\n```",
    ].join("\n")

    expect(parseStructuredJsonOutput(fencedWithEmbedded)).toEqual({
      summary: "示例：\n```ts\nconst x = 1\n```\n完毕",
      characters: ["林澈", "苏未晞"],
      extra: "after-fence",
    })

    const dirtyWithEmbedded = [
      "说明：",
      "```txt",
      "无关示例",
      "```",
      "```json",
      "{",
      "  'summary': '片段：",
      "```ts",
      "const y = 2",
      "```",
      "结束',",
      "  'characters': ['沈舟',],",
      "}",
      "```",
    ].join("\n")

    const parsedDirty = parseStructuredJsonOutput<{ summary: string; characters: string[] }>(dirtyWithEmbedded)
    expect(parsedDirty.characters).toEqual(["沈舟"])
    expect(parsedDirty.summary).toContain("const y = 2")

    const noSchemaBody: Record<string, unknown> = { model: "gpt-4o" }
    expect(applyJsonSchemaOverride("openai", noSchemaBody, undefined)).toBe(noSchemaBody)
    const unnamedBody: Record<string, unknown> = {}
    applyJsonSchemaOverride("openai", unnamedBody, { type: "object" }, { name: "   " })
    expect((unnamedBody.response_format as { json_schema: { name: string } }).json_schema.name).toBe("structured_output")
    const existingRespBody: Record<string, unknown> = { text: { format: { type: "text" } } }
    applyJsonSchemaOverride("responses", existingRespBody, sampleSchema)
    expect((existingRespBody.text as { format: { type: string } }).format.type).toBe("text")
    const existingOllama: Record<string, unknown> = { format: "json" }
    applyJsonSchemaOverride("ollama", existingOllama, sampleSchema)
    expect(existingOllama.format).toBe("json")

    expect(parseStructuredJsonOutput('前言 {"a": "x\\"y", "b": [1,2]} 尾声')).toEqual({ a: 'x"y', b: [1, 2] })
    expect(parseStructuredJsonOutput("inline ```json {\"k\":1} ``` end")).toEqual({ k: 1 })
    expect(parseStructuredJsonOutput("```json\n{\"k\":2}\n", (v) => v as { k: number })).toEqual({ k: 2 })
    expect(() => parseStructuredJsonOutput("{\\}")).toThrow(SyntaxError)
    expect(() => parseStructuredJsonOutput('{"a":1}', () => false)).toThrow(SyntaxError)
  })
})
