// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * llm-strict-schema-downgrade.ts — Strict Schema 会话粘性降级、隐式思考模型判定与多块结构化文本提取（W0-4）。
 *
 * 职责：
 *  1. `StrictToolDowngradeRegistry`（按会话/作用域粘性记忆，上限 10,000 + TTL）：
 *     捕获 `schema_enforcement_failed` 或 400 strict schema 拒绝后固定降级为 non-strict，保护 Prompt Cache 不反复击穿；
 *  2. `isImplicitReasoningModel(model)`：识别 `reasoning.mode === "auto"` 下仍隐式产出思考 token 的模型（R1/o3/o4/Gemini 2.5 Pro/Claude Thinking 等）；
 *  3. `extractPreferredJsonText`：多块响应中优先提取末个非空 `text` 块供结构化 JSON 解析（不削弱 P0/P1 `assertSalvageAllowedForGate` 红线）。
 */

import { logger, toErrorMessage } from "./utils"

const DEFAULT_STRICT_DOWNGRADE_MAX_ENTRIES = 10_000
const DEFAULT_STRICT_DOWNGRADE_TTL_MS = 60 * 60 * 1000

interface StrictDowngradeEntry {
  scopeKey: string
  reason: string
  recordedAt: number
  expiresAt: number
}

interface StrictToolDowngradeRegistryOptions {
  maxEntries?: number
  ttlMs?: number
}

/** 按会话/模型端点作用域粘性记忆 strict schema 降级状态，避免每轮重试击穿 Prompt Cache。 */
class StrictToolDowngradeRegistry {
  private readonly maxEntries: number
  private readonly ttlMs: number
  private readonly entries = new Map<string, StrictDowngradeEntry>()

  constructor(options: StrictToolDowngradeRegistryOptions = {}) {
    this.maxEntries =
      typeof options.maxEntries === "number" && Number.isFinite(options.maxEntries) && options.maxEntries > 0
        ? Math.floor(options.maxEntries)
        : DEFAULT_STRICT_DOWNGRADE_MAX_ENTRIES
    this.ttlMs =
      typeof options.ttlMs === "number" && Number.isFinite(options.ttlMs) && options.ttlMs > 0
        ? Math.floor(options.ttlMs)
        : DEFAULT_STRICT_DOWNGRADE_TTL_MS
  }

  private pruneExpired(now: number): void {
    for (const [key, entry] of this.entries) {
      if (now >= entry.expiresAt) this.entries.delete(key)
    }
  }

  isDowngraded(scopeKey: string, now: number = Date.now()): boolean {
    if (!scopeKey) return false
    const entry = this.entries.get(scopeKey)
    if (!entry) return false
    if (now >= entry.expiresAt) {
      this.entries.delete(scopeKey)
      return false
    }
    return true
  }

  recordDowngrade(scopeKey: string, reason: string, now: number = Date.now()): StrictDowngradeEntry | null {
    const normalized = scopeKey.trim()
    if (!normalized) return null
    this.pruneExpired(now)
    if (this.entries.has(normalized)) {
      this.entries.delete(normalized)
    } else if (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value
      if (oldestKey !== undefined) this.entries.delete(oldestKey)
    }
    const entry: StrictDowngradeEntry = {
      scopeKey: normalized,
      reason: reason.slice(0, 240),
      recordedAt: now,
      expiresAt: now + this.ttlMs,
    }
    this.entries.set(normalized, entry)
    return { ...entry }
  }

  size(now: number = Date.now()): number {
    this.pruneExpired(now)
    return this.entries.size
  }

  clear(scopeKey?: string): void {
    if (scopeKey !== undefined) {
      this.entries.delete(scopeKey)
      return
    }
    this.entries.clear()
  }
}

export const defaultStrictToolDowngradeRegistry = new StrictToolDowngradeRegistry()

export function buildStrictDowngradeScopeKey(
  config: { provider?: string; model?: string; customEndpoint?: string },
  sessionId?: string,
): string {
  const provider = (config.provider ?? "").trim().toLowerCase()
  const model = (config.model ?? "").trim().toLowerCase()
  const session = (sessionId ?? "").trim()
  if (session) return `session::${session}::${provider}::${model}`
  const endpoint = (config.customEndpoint ?? "").trim().toLowerCase()
  return `endpoint::${provider}::${model}::${endpoint}`
}

const STRICT_SCHEMA_ERROR_RE =
  /schema_enforcement_failed|output_config[^.\n]{0,60}(?:not supported|invalid|unsupported|unknown)|strict[^.\n]{0,40}(?:schema|tool|grammar)[^.\n]{0,40}(?:not supported|unsupported|failed|invalid|too complex)|json_schema[^.\n]{0,40}(?:not supported|unsupported|grammar)|structured outputs?[^.\n]{0,40}(?:not supported|unsupported)/i

/** 判定错误是否由服务端拒绝 strict schema / `output_config` / `schema_enforcement_failed` 引发。 */
export function isStrictSchemaRejectionError(status: number | undefined, detail: string): boolean {
  if (!detail) return false
  if (/schema_enforcement_failed/i.test(detail)) return true
  if (status !== undefined && status !== 400 && status !== 422) return false
  return STRICT_SCHEMA_ERROR_RE.test(detail)
}

function stripStrictFromToolsArray(tools: unknown): boolean {
  if (!Array.isArray(tools)) return false
  let stripped = false
  for (const tool of tools) {
    if (!tool || typeof tool !== "object") continue
    const t = tool as Record<string, unknown>
    if (t.strict === true) {
      delete t.strict
      stripped = true
    }
    const fn = t.function && typeof t.function === "object" ? (t.function as Record<string, unknown>) : null
    if (fn && fn.strict === true) {
      delete fn.strict
      stripped = true
    }
  }
  return stripped
}

function stripStrictFromResponseFormat(respFmt: unknown): boolean {
  if (!respFmt || typeof respFmt !== "object") return false
  const jsonSchema = (respFmt as Record<string, unknown>).json_schema
  if (!jsonSchema || typeof jsonSchema !== "object") return false
  const schemaObj = jsonSchema as Record<string, unknown>
  if (schemaObj.strict !== true) return false
  schemaObj.strict = false
  return true
}

function stripStrictFromResponsesTextFormat(text: unknown): boolean {
  if (!text || typeof text !== "object") return false
  const format = (text as Record<string, unknown>).format
  if (!format || typeof format !== "object") return false
  const formatObj = format as Record<string, unknown>
  if (formatObj.strict !== true) return false
  formatObj.strict = false
  return true
}

/** 从已序列化 HTTP 请求体中剥离 strict schema 约束（`output_config` / `strict: true`），用于安全降级重试。 */
export function tryStripStrictSchemaFromBody(
  body: BodyInit | null | undefined,
): { nextBody: string; stripped: boolean } | null {
  if (typeof body !== "string" || !body.trim().startsWith("{")) return null
  let parsed: Record<string, unknown>
  try {
    const raw: unknown = JSON.parse(body)
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
    parsed = raw as Record<string, unknown>
  } catch (err) {
    logger.warn("llm-strict-schema-downgrade", "failed to parse request body JSON for strict schema strip", {
      error: toErrorMessage(err),
    })
    return null
  }
  let stripped = false
  if ("output_config" in parsed) {
    delete parsed.output_config
    stripped = true
  }
  if (stripStrictFromToolsArray(parsed.tools)) stripped = true
  if (stripStrictFromResponseFormat(parsed.response_format)) stripped = true
  if (stripStrictFromResponsesTextFormat(parsed.text)) stripped = true
  return stripped ? { nextBody: JSON.stringify(parsed), stripped: true } : null
}

const IMPLICIT_REASONING_MODEL_PATTERNS: readonly RegExp[] = [
  /(?:^|[/:-])deepseek[-_]?r1\b/i,
  /(?:^|[/:-])deepseek[-_]?reasoner\b/i,
  /(?:^|[/:-])o[134](?:[-_]|$)/i,
  /gemini[-_]?2\.5[-_]?pro/i,
  /gemini[-_]?.*thinking/i,
  /(?:^|[/:-])qwq(?:[-_]|$)/i,
  /qwen3.*thinking/i,
  /claude[-_]?.*thinking/i,
]

/** 识别在 `reasoning.mode === "auto"` 下依然会隐式产出思考 token 的模型家族。 */
export function isImplicitReasoningModel(model: string | undefined): boolean {
  if (!model) return false
  const normalized = model.trim()
  if (!normalized) return false
  return IMPLICIT_REASONING_MODEL_PATTERNS.some((re) => re.test(normalized))
}

export interface TextContentBlockLike {
  readonly type?: string
  readonly text?: string
}

/**
 * 多块响应（如前置说明/思考块 + 末尾 JSON 块）中优先返回最后一个非空 `text` 块，
 * 避免前导解释文字干扰结构化 JSON 解析；纯字符串原样返回。
 */
export function extractPreferredJsonText(
  rawOrBlocks: string | ReadonlyArray<TextContentBlockLike>,
): string {
  if (typeof rawOrBlocks === "string") return rawOrBlocks
  for (let i = rawOrBlocks.length - 1; i >= 0; i -= 1) {
    const block = rawOrBlocks[i]
    if (block?.type === "text" && typeof block.text === "string" && block.text.trim().length > 0) {
      return block.text
    }
  }
  return rawOrBlocks
    .map((b) => (typeof b?.text === "string" ? b.text : ""))
    .join("")
}
