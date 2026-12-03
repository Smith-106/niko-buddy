/**
 * llm-schema-adapter.ts — 多厂商结构化 JSON Schema 适配与容错解析层（MOD-15）。
 *
 * 职责：
 *   1. 将统一的 `RequestOverrides.jsonSchema` 映射为各家上游 wire 格式：
 *      - OpenAI / OpenAI-compatible：`response_format: { type: "json_schema", json_schema: { name, strict: true, schema } }`
 *      - OpenAI Responses API：`text: { format: { type: "json_schema", name, strict: true, schema } }`
 *      - Ollama：`format: normalizedSchema`
 *      - Google Gemini：`generationConfig.responseMimeType = "application/json"` + `generationConfig.responseSchema = toGeminiResponseSchema(schema)`
 *   2. 容错解析模型结构化 JSON 输出：剥离代码围栏、抽取平衡 JSON 对象/数组、`jsonrepair` 修复脏 JSON，
 *      并支持可选校验函数 `validateFn`。
 */
import { jsonrepair } from "jsonrepair"

export type JsonSchemaProviderKind =
  | "openai"
  | "openai_compatible"
  | "responses"
  | "ollama"
  | "google"

export interface JsonSchemaOverrideOptions {
  name?: string
  strict?: boolean
}

const GEMINI_DROPPED_SCHEMA_KEYS = new Set([
  "$schema",
  "additionalProperties",
  "$id",
  "$ref",
  "definitions",
  "$defs",
  "default",
  "examples",
  "$comment",
])

const STANDARD_DROPPED_ROOT_KEYS = new Set(["$schema", "$id"])

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function cloneJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(cloneJsonValue)
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) {
      if (item !== undefined) out[key] = cloneJsonValue(item)
    }
    return out
  }
  return value
}

/** 归一化常规 JSON Schema（深拷贝并剔除根级元字段，保留 properties/required/type 等约束）。 */
export function normalizeStandardJsonSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const cloned = cloneJsonValue(schema) as Record<string, unknown>
  for (const key of STANDARD_DROPPED_ROOT_KEYS) {
    delete cloned[key]
  }
  return cloned
}

/** 将 JSON Schema 转为 Google Gemini `generationConfig.responseSchema` 兼容子集。 */
export function toGeminiResponseSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk)
    if (!isPlainObject(node)) return node

    const out: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(node)) {
      if (GEMINI_DROPPED_SCHEMA_KEYS.has(key) || value === undefined) continue
      if (key === "type" && Array.isArray(value)) {
        const nonNullTypes = value.filter((item): item is string => typeof item === "string" && item !== "null")
        if (value.includes("null")) out.nullable = true
        if (nonNullTypes.length > 0) out.type = nonNullTypes[0]
        continue
      }
      out[key] = walk(value)
    }
    return out
  }
  return walk(schema) as Record<string, unknown>
}

function resolveSchemaName(schema: Record<string, unknown>, explicitName?: string): string {
  const candidate =
    typeof explicitName === "string" && explicitName.trim()
      ? explicitName.trim()
      : typeof schema.title === "string" && schema.title.trim()
        ? schema.title.trim()
        : "structured_output"
  const sanitized = candidate.replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 64)
  return sanitized || "structured_output"
}

/**
 * 按目标 provider wire 协议向请求体注入结构化 JSON Schema 约束（幂等不覆盖已有显式字段）。
 */
export function applyJsonSchemaOverride(
  providerKind: JsonSchemaProviderKind,
  body: Record<string, unknown>,
  jsonSchema?: Record<string, unknown>,
  options?: JsonSchemaOverrideOptions,
): Record<string, unknown> {
  if (!isPlainObject(jsonSchema)) return body

  if (providerKind === "openai" || providerKind === "openai_compatible") {
    if (body.response_format === undefined) {
      body.response_format = {
        type: "json_schema",
        json_schema: {
          name: resolveSchemaName(jsonSchema, options?.name),
          strict: options?.strict ?? true,
          schema: normalizeStandardJsonSchema(jsonSchema),
        },
      }
    }
    return body
  }

  if (providerKind === "responses") {
    const existingText = isPlainObject(body.text) ? { ...body.text } : {}
    if (existingText.format === undefined) {
      body.text = {
        ...existingText,
        format: {
          type: "json_schema",
          name: resolveSchemaName(jsonSchema, options?.name),
          strict: options?.strict ?? true,
          schema: normalizeStandardJsonSchema(jsonSchema),
        },
      }
    }
    return body
  }

  if (providerKind === "ollama") {
    if (body.format === undefined) {
      body.format = normalizeStandardJsonSchema(jsonSchema)
    }
    return body
  }

  const existingGenConfig = isPlainObject(body.generationConfig) ? { ...body.generationConfig } : {}
  if (existingGenConfig.responseMimeType === undefined) {
    existingGenConfig.responseMimeType = "application/json"
  }
  if (existingGenConfig.responseSchema === undefined) {
    existingGenConfig.responseSchema = toGeminiResponseSchema(jsonSchema)
  }
  body.generationConfig = existingGenConfig
  return body
}

function isJsonLikeSpanBalanced(text: string): boolean {
  const objStart = text.indexOf("{")
  const arrStart = text.indexOf("[")
  let start = -1
  if (objStart >= 0 && arrStart >= 0) start = Math.min(objStart, arrStart)
  else start = Math.max(objStart, arrStart)
  if (start < 0) return false

  const stack: string[] = []
  let stringQuote: "\"" | "'" | null = null
  let escape = false

  for (let i = start; i < text.length; i += 1) {
    const ch = text[i]
    if (stringQuote !== null) {
      if (escape) {
        escape = false
        continue
      }
      if (ch === "\\") {
        escape = true
        continue
      }
      if (ch === stringQuote) {
        stringQuote = null
      }
      continue
    }
    if (ch === "\"" || ch === "'") {
      stringQuote = ch
      continue
    }
    if (ch === "{" || ch === "[") {
      stack.push(ch === "{" ? "}" : "]")
    } else if (ch === "}" || ch === "]") {
      if (stack.length === 0 || stack[stack.length - 1] !== ch) return false
      stack.pop()
      if (stack.length === 0) return true
    }
  }
  return false
}

function collectClosingFenceOffsets(text: string): number[] {
  const lineAnchored: number[] = []
  const lineRe = /^[ \t]*```[ \t]*$/gm
  let lm: RegExpExecArray | null
  while ((lm = lineRe.exec(text)) !== null) {
    lineAnchored.push(lm.index)
  }
  if (lineAnchored.length > 0) return lineAnchored

  const inlineOffsets: number[] = []
  let pos = text.indexOf("```")
  while (pos >= 0) {
    inlineOffsets.push(pos)
    pos = text.indexOf("```", pos + 3)
  }
  return inlineOffsets
}

function stripMarkdownJsonFence(rawText: string): string {
  const openMatch = rawText.match(/```(?:json)?(?=[ \t]*(?:\r?\n|$)|[ \t]*[{[])\s*/i)
  if (!openMatch || openMatch.index === undefined) return rawText.trim()

  const afterOpen = rawText.slice(openMatch.index + openMatch[0].length)
  const closingOffsets = collectClosingFenceOffsets(afterOpen)
  if (closingOffsets.length === 0) return afterOpen.trim()

  for (const offset of closingOffsets) {
    const candidate = afterOpen.slice(0, offset).trim()
    if (candidate && tryJsonParseOnly(candidate).ok) return candidate
  }
  for (const offset of closingOffsets) {
    const candidate = afterOpen.slice(0, offset).trim()
    if (candidate && isJsonLikeSpanBalanced(candidate)) return candidate
  }
  const fullTrimmed = afterOpen.trim()
  if (fullTrimmed && tryJsonParseOnly(fullTrimmed).ok) return fullTrimmed
  return afterOpen.slice(0, closingOffsets[closingOffsets.length - 1]!).trim()
}

function extractFirstBalancedJsonSpan(text: string): string | null {
  const objStart = text.indexOf("{")
  const arrStart = text.indexOf("[")
  let start = -1
  if (objStart >= 0 && arrStart >= 0) start = Math.min(objStart, arrStart)
  else start = Math.max(objStart, arrStart)
  if (start < 0) return null

  const openCh = text[start]
  const closeCh = openCh === "{" ? "}" : "]"
  let depth = 0
  let inString = false
  let escape = false

  for (let i = start; i < text.length; i += 1) {
    const ch = text[i]
    if (escape) {
      escape = false
      continue
    }
    if (ch === "\\") {
      escape = true
      continue
    }
    if (ch === "\"") {
      inString = !inString
      continue
    }
    if (inString) continue
    if (ch === openCh) {
      depth += 1
    } else if (ch === closeCh) {
      depth -= 1
      if (depth === 0) return text.slice(start, i + 1)
    }
  }
  return text.slice(start)
}

function tryJsonParseOnly(text: string): { ok: true; value: unknown } | { ok: false; error: SyntaxError } {
  try {
    return { ok: true, value: JSON.parse(text) }
  } catch (err) {
    if (err instanceof SyntaxError) return { ok: false, error: err }
    throw err
  }
}

function parseJsonWithRepairFallback(rawText: string): unknown {
  const trimmed = rawText.trim()
  if (!trimmed) {
    throw new SyntaxError("Empty structured JSON output")
  }

  const direct = tryJsonParseOnly(trimmed)
  if (direct.ok) return direct.value

  const stripped = stripMarkdownJsonFence(trimmed)
  if (stripped && stripped !== trimmed) {
    const fencedDirect = tryJsonParseOnly(stripped)
    if (fencedDirect.ok) return fencedDirect.value
  }

  const extracted = extractFirstBalancedJsonSpan(stripped)
  if (extracted) {
    const spanDirect = tryJsonParseOnly(extracted)
    if (spanDirect.ok) return spanDirect.value
  }

  const candidates = extracted && extracted !== stripped ? [extracted, stripped] : [stripped]
  let lastMessage = direct.error.message
  for (const candidate of candidates) {
    if (!candidate) continue
    try {
      const repaired = jsonrepair(candidate)
      return JSON.parse(repaired)
    } catch (err) {
      lastMessage = err instanceof Error ? err.message : String(err)
    }
  }
  throw new SyntaxError(`Unable to parse structured JSON output: ${lastMessage}`)
}

export type StructuredJsonValidator<T> =
  | ((value: unknown) => value is T)
  | ((value: unknown) => T | boolean)

/**
 * 容错解析结构化 JSON 输出（去围栏 / 提取首个 JSON 块 / jsonrepair 兜底），
 * 并运行可选校验/变换函数。无法修复或校验不通过时抛出 `SyntaxError`。
 */
export function parseStructuredJsonOutput<T = unknown>(
  rawText: string,
  validateFn?: StructuredJsonValidator<T>,
): T {
  if (typeof rawText !== "string") {
    throw new SyntaxError("Structured JSON output must be a string")
  }
  const parsed = parseJsonWithRepairFallback(rawText)
  if (!validateFn) return parsed as T

  const verdict = validateFn(parsed)
  if (typeof verdict === "boolean") {
    if (!verdict) {
      throw new SyntaxError("Structured JSON output failed validation")
    }
    return parsed as T
  }
  return verdict as T
}
