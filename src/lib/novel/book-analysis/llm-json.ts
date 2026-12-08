/**
 * 四-8：LLM extract 边界集中断言。类型谓词代替 `as`——调用方先收窄再读字段，
 * 脏条目在 normalize 层被丢弃/回退，不再把断言错位埋进下游。
 */
export function isLlmRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** 读 record 的 string 字段：非 string 一律 undefined（缺字段/类型错都走回退）。 */
export function llmStringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  return typeof value === "string" ? value : undefined
}

/**
 * 解析 LLM 返回的 JSON object：剥 fence / 定位 `{...}`，再用 jsonrepair 修复脏输出。
 */

import { jsonrepair } from "jsonrepair"
import { logger, toErrorMessage } from "@/lib/utils"

function stripMarkdownFence(raw: string): string {
  const trimmed = raw.trim()
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fenced) return fenced[1].trim()
  return trimmed.replace(/^```(?:json)?\s*/i, "").replace(/\s*```\s*$/i, "").trim()
}

/** 提取第一个配平的 `{...}`（尊重字符串转义）；截断时返回从 `{` 到末尾。 */
export function extractJsonObjectCandidate(raw: string): string | null {
  const text = stripMarkdownFence(raw)
  const start = text.indexOf("{")
  if (start < 0) return null

  let depth = 0
  let inString = false
  let escape = false
  for (let i = start; i < text.length; i++) {
    const ch = text[i]
    if (escape) {
      escape = false
      continue
    }
    if (ch === "\\" && inString) {
      escape = true
      continue
    }
    if (ch === '"') {
      inString = !inString
      continue
    }
    if (inString) continue
    if (ch === "{") depth += 1
    else if (ch === "}") {
      depth -= 1
      if (depth === 0) return text.slice(start, i + 1)
    }
  }
  return text.slice(start)
}

function tryParseObject(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text) as unknown
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch (err) {
    // fall through
    logger.warn("book-analysis-llm-json", "direct JSON object parse failed", {
      error: toErrorMessage(err),
    })
  }
  return null
}

export function parseLlmJsonObject(raw: string): Record<string, unknown> | null {
  const candidate = extractJsonObjectCandidate(raw)
  if (!candidate) return null

  const direct = tryParseObject(candidate)
  if (direct) return direct

  try {
    return tryParseObject(jsonrepair(candidate))
  } catch (err) {
    logger.warn("book-analysis-llm-json", "jsonrepair object parse failed", {
      error: toErrorMessage(err),
    })
    return null
  }
}

/** 提取第一个配平的 `[...]`（尊重字符串转义）；截断时返回从 `[` 到末尾。 */
export function extractJsonArrayCandidate(raw: string): string | null {
  const text = stripMarkdownFence(raw)
  const start = text.indexOf("[")
  if (start < 0) return null

  let depth = 0
  let inString = false
  let escape = false
  for (let i = start; i < text.length; i++) {
    const ch = text[i]
    if (escape) {
      escape = false
      continue
    }
    if (ch === "\\" && inString) {
      escape = true
      continue
    }
    if (ch === '"') {
      inString = !inString
      continue
    }
    if (inString) continue
    if (ch === "[") depth += 1
    else if (ch === "]") {
      depth -= 1
      if (depth === 0) return text.slice(start, i + 1)
    }
  }
  return text.slice(start)
}

function tryParseArray(text: string): unknown[] | null {
  try {
    const parsed = JSON.parse(text) as unknown
    if (Array.isArray(parsed)) return parsed
  } catch (err) {
    // fall through
    logger.warn("book-analysis-llm-json", "direct JSON array parse failed", {
      error: toErrorMessage(err),
    })
  }
  return null
}

export function parseLlmJsonArray(raw: string): unknown[] | null {
  const candidate = extractJsonArrayCandidate(raw)
  if (!candidate) return null

  const direct = tryParseArray(candidate)
  if (direct) return direct

  try {
    return tryParseArray(jsonrepair(candidate))
  } catch (err) {
    logger.warn("book-analysis-llm-json", "jsonrepair array parse failed", {
      error: toErrorMessage(err),
    })
    return null
  }
}
