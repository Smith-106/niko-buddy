// SPDX-License-Identifier: GPL-3.0-only

import type { RequestOverrides } from "./llm-providers"
import { isImplicitReasoningModel } from "./llm-strict-schema-downgrade"
import { logger, toErrorMessage } from "./utils"

/** 非正文工具调用的分类输出 token 上限，防止摘要/抽取/门控等辅助请求长尾成本失控。 */
export const UTILITY_TOKEN_BUDGET = {
  extraction: 4096, continuity: 2048, critique: 2048, summary: 1024, rerank: 512, classification: 256, utility: 2048,
} as const

export type UtilityBudgetCategory = keyof typeof UTILITY_TOKEN_BUDGET
export type UtilityCallRole = UtilityBudgetCategory | "prose"

export interface ResilientRequestOverrides extends RequestOverrides {
  /** 可选调用角色/阶段（非正文工具调用触发 UTILITY_TOKEN_BUDGET 封顶，不进入 wire body） */
  utilityRole?: UtilityCallRole | string
  /** 可选输入上下文 token 上限（用于 OOM / prompt_limit_tokens 退避起点，不进入 wire body） */
  promptLimitTokens?: number
  /** 可选候选回退模型列表（供 ModelHealthRegistry 端点级健康选路，不进入 wire body） */
  fallbackModels?: string[]
}

const UTILITY_ROLE_ALIASES: Record<string, UtilityBudgetCategory> = {
  extraction: "extraction", extract: "extraction", ingest_extract: "extraction",
  continuity: "continuity", continuity_check: "continuity", consistency: "continuity", consistency_check: "continuity",
  critique: "critique", gate: "critique", review: "critique", audit: "critique", score: "critique",
  summary: "summary", summarize: "summary", compression: "summary",
  rerank: "rerank", reranking: "rerank",
  classification: "classification", classify: "classification", intent: "classification", route: "classification",
  utility: "utility",
}

const PROSE_ROLES = new Set(["prose", "writing", "chapter", "draft", "polish", "generation"])

const UTILITY_REASONING_HEADROOM: Readonly<Record<string, number>> = {
  low: 2048,
  medium: 6144,
  high: 10240,
}

const IMPLICIT_REASONING_AUTO_MIN_BUDGET = 8192

/** 按思考档位（及 `auto` 下的已知隐式思考模型）计算工具调用额外思考余量，防止 CoT 吃满导致 JSON 截断。 */
export function resolveUtilityReasoningHeadroom(
  reasoning?: { mode?: string; budgetTokens?: number },
  model?: string,
  utilityRole?: string,
): number {
  const mode = reasoning?.mode
  if (mode === "off") return 0
  if (!mode || mode === "auto") {
    if (!isImplicitReasoningModel(model)) return 0
    const normalizedRole = typeof utilityRole === "string" ? utilityRole.trim().toLowerCase() : ""
    const category = UTILITY_ROLE_ALIASES[normalizedRole] ?? "utility"
    if (category === "critique" || category === "extraction" || category === "continuity" || category === "utility") {
      return Math.max(6144, IMPLICIT_REASONING_AUTO_MIN_BUDGET - UTILITY_TOKEN_BUDGET[category])
    }
    return 0
  }
  if (mode === "custom") {
    const budget = reasoning.budgetTokens
    if (typeof budget === "number" && Number.isFinite(budget) && budget > 0) {
      return Math.min(8192, Math.max(1024, Math.floor(budget)))
    }
    return 4096
  }
  return UTILITY_REASONING_HEADROOM[mode] ?? 0
}

/** 按角色解析输出 token 上限：正文角色不受工具上限裁剪；非正文工具按档位封顶（显式开启思考时叠加思考余量防 JSON 截断）。 */
export function resolveUtilityTokenBudget(
  role?: string,
  maxTokens?: number,
  reasoningHeadroom = 0,
): number | undefined {
  const normalizedMax = typeof maxTokens === "number" && Number.isFinite(maxTokens) && maxTokens > 0
    ? Math.floor(maxTokens)
    : undefined
  const normalizedRole = typeof role === "string" ? role.trim().toLowerCase() : ""
  if (!normalizedRole || PROSE_ROLES.has(normalizedRole)) return normalizedMax
  const category = UTILITY_ROLE_ALIASES[normalizedRole] ?? "utility"
  const extra = Number.isFinite(reasoningHeadroom) && reasoningHeadroom > 0 ? Math.floor(reasoningHeadroom) : 0
  const cap = UTILITY_TOKEN_BUDGET[category] + extra
  return normalizedMax !== undefined ? Math.min(normalizedMax, cap) : cap
}

/** 剥离仅用于网关弹性层的本地元数据，防止随 RequestOverrides 泄漏到 wire payload。 */
export function stripResilienceOverrides(overrides?: ResilientRequestOverrides): RequestOverrides | undefined {
  if (!overrides) return undefined
  if (
    overrides.utilityRole === undefined &&
    overrides.promptLimitTokens === undefined &&
    overrides.fallbackModels === undefined
  ) {
    return overrides
  }
  const { utilityRole: _role, promptLimitTokens: _limit, fallbackModels: _fallback, ...wireOverrides } = overrides
  return wireOverrides
}

export function isOutputTruncatedError(error: unknown): boolean {
  return error instanceof Error && /truncated|max_tokens|output token limit/i.test(error.message)
}

export function stripCodeFence(text: string): string {
  const fenceMatch = text.trim().match(/```(?:json)?\s*([\s\S]*?)```/)
  return fenceMatch ? fenceMatch[1].trim() : text.trim()
}

/** 从上游 400 的报错正文解析「本次输入长度 / 上限」，兼容多厂商格式。 */
export function parseInputLengthLimit(errorDetail: string): { inputLength: number; maxLength: number } | null {
  const patterns = [
    /input length\s*([\d,]+)\s*exceeds(?:\s+the)?\s+maximum length\s*([\d,]+)/i,
    /input length\s*([\d,]+)\s*exceeds(?:\s+the)?\s+max(?:imum)?\s*([\d,]+)/i,
    /maximum context length is\s*([\d,]+)\s*tokens?[\s\S]*?resulted in\s*([\d,]+)\s*tokens?/i,
    /prompt is too long:\s*([\d,]+)\s*tokens?\s*>\s*([\d,]+)/i,
    /token count\s*([\d,]+)\s*exceeds[\s\S]{0,80}?(\d[\d,]*)/i,
    /(?:input\s+)?token count\s*([\d,]+)\s*exceeds(?:\s+the)?\s*(?:maximum|max)?\s*([\d,]+)/i,
    /([\d,]+)\s*tokens?\s*(?:>|exceeds?)\s*(?:the\s+)?(?:maximum\s+|max\s+|limit\s+)?([\d,]+)\s*tokens?/i,
  ]
  for (const pattern of patterns) {
    const match = pattern.exec(errorDetail)
    if (!match) continue
    let inputLength = Number(match[1]?.replace(/,/g, ""))
    let maxLength = Number(match[2]?.replace(/,/g, ""))
    if (Number.isFinite(inputLength) && Number.isFinite(maxLength) && inputLength < maxLength) {
      ;[inputLength, maxLength] = [maxLength, inputLength]
    }
    if (!Number.isFinite(inputLength) || !Number.isFinite(maxLength) || maxLength <= 0) continue
    return { inputLength, maxLength }
  }
  return null
}

export function inputLengthLimitMessage(limit: { inputLength: number; maxLength: number }): string {
  return `输入内容过长：本次请求约 ${limit.inputLength} tokens，接口最大允许 ${limit.maxLength} tokens。请减少历史上下文、缩短章节正文，或确认当前接口是否真的支持所选模型的上下文长度。`
}

function extractErrorStatusAndText(error: unknown): { status?: number; text: string } {
  if (typeof error === "string") return { text: error }
  if (error instanceof Error) {
    const rawStatus = (error as Error & { status?: unknown }).status
    return { status: typeof rawStatus === "number" ? rawStatus : undefined, text: error.message }
  }
  if (error && typeof error === "object") {
    const rec = error as Record<string, unknown>
    const status = typeof rec.status === "number" ? rec.status : undefined
    const text = [rec.message, rec.detail, rec.error].filter((v): v is string => typeof v === "string" && v.length > 0).join(" ")
    return { status, text }
  }
  return { text: "" }
}

/** 确定性判定错误是否为「上下文超窗 / HTTP 413 / GPU-VRAM-KV Cache OOM」，不误伤普通 400。 */
export function isPromptOverflowOrOomError(error: unknown): boolean {
  const { status, text } = extractErrorStatusAndText(error)
  if (status === 413) return true
  if (!text) return false
  if (/\bHTTP\s*413\b|\b413\s+payload too large\b/i.test(text) || parseInputLengthLimit(text) !== null) return true
  if (/\bcontext_length_exceeded\b|\bprompt_too_long\b|prompt is too long|prompt too long|maximum context length|context window(?:\s+size)?\s+exceeded|\bprompt_limit_tokens\b|\bpayload too large\b|\brequest entity too large\b/i.test(text)) {
    return true
  }
  return /\b(?:cuda|gpu)\b[\s\S]{0,40}\b(?:oom|out of memory|out_of_memory|memory|exhausted|overflow|error)\b|\bvram\b|\b(?:oom|out_of_memory|gpu_oom|cuda_oom)\b|\bout of memory\b|\bkv[-_\s]?cache\b/i.test(text)
}

export const DEFAULT_PROMPT_LIMIT_FLOOR_TOKENS = 1024
const DEFAULT_PROMPT_BACKOFF_FACTOR = 0.75
export const DEFAULT_MAX_PROMPT_BACKOFF_ATTEMPTS = 3

export interface PromptLimitBackoffResult {
  prompt_limit_tokens: number
  previousLimitTokens: number
  attempt: number
  scaleFactor: number
  reachedFloor: boolean
  schedule: number[]
}

/** 按 0.75^attempt 计算输入上下文退避上限，受安全下限约束且绝不反向放大。 */
export function computePromptLimitBackoff(
  currentMaxInputTokens: number,
  attempt: number,
  minFloor: number = DEFAULT_PROMPT_LIMIT_FLOOR_TOKENS,
): PromptLimitBackoffResult {
  const baseTokens = Number.isFinite(currentMaxInputTokens) && currentMaxInputTokens > 0
    ? Math.floor(currentMaxInputTokens) : DEFAULT_PROMPT_LIMIT_FLOOR_TOKENS
  const requestedFloor = Number.isFinite(minFloor) && minFloor > 0 ? Math.floor(minFloor) : DEFAULT_PROMPT_LIMIT_FLOOR_TOKENS
  const effectiveFloor = Math.min(baseTokens, requestedFloor)
  const safeAttempt = Number.isFinite(attempt) && attempt >= 0 ? Math.floor(attempt) : 1
  const budgetAt = (step: number): number =>
    Math.max(effectiveFloor, Math.floor(baseTokens * Math.pow(DEFAULT_PROMPT_BACKOFF_FACTOR, step)))
  const promptLimitTokens = budgetAt(safeAttempt)
  const scheduleLength = Math.max(DEFAULT_MAX_PROMPT_BACKOFF_ATTEMPTS, safeAttempt)
  return {
    prompt_limit_tokens: promptLimitTokens,
    previousLimitTokens: baseTokens,
    attempt: safeAttempt,
    scaleFactor: Math.pow(DEFAULT_PROMPT_BACKOFF_FACTOR, safeAttempt),
    reachedFloor: promptLimitTokens <= effectiveFloor,
    schedule: Array.from({ length: scheduleLength }, (_, idx) => budgetAt(idx + 1)),
  }
}

export type JsonSalvageResult<T = unknown> =
  | { ok: true; value: T; salvaged: boolean; repairedClosures: string[]; repairedText?: string }
  | { ok: false; salvaged: false; reason: string }

interface ScanState { stack: Array<"}" | "]">; inString: boolean; escape: boolean; balancedEndIndex: number; mismatch: boolean }

function scanJsonContainer(text: string): ScanState {
  const stack: Array<"}" | "]"> = []
  let inString = false
  let escape = false
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (escape) { escape = false; continue }
    if (inString) {
      if (ch === "\\") escape = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') inString = true
    else if (ch === "{") stack.push("}")
    else if (ch === "[") stack.push("]")
    else if (ch === "}" || ch === "]") {
      if (stack.length > 0 && stack[stack.length - 1] === ch) {
        stack.pop()
        if (stack.length === 0) return { stack, inString, escape, balancedEndIndex: i, mismatch: false }
      } else {
        return { stack, inString, escape, balancedEndIndex: -1, mismatch: true }
      }
    }
  }
  return { stack, inString, escape, balancedEndIndex: -1, mismatch: false }
}

function stripTrailingCommasOutsideStrings(text: string): { result: string; changed: boolean } {
  let current = text
  while (true) {
    const next = current.replace(/("(?:[^"\\]|\\.)*")|,\s*([}\]])/g, (m, str: string | undefined, closer: string | undefined) => str ?? closer ?? m)
    if (next === current) return { result: current, changed: current !== text }
    current = next
  }
}

function stripIncompleteJsonTail(text: string, topCloser: "}" | "]" | undefined, repairedClosures: string[]): string {
  let next = text.trimEnd()
  if (/,\s*$/.test(next)) { next = next.replace(/,\s*$/, "").trimEnd(); repairedClosures.push("trailing_comma") }
  if (topCloser === "}") {
    const colonCut = /(?:,\s*)?"(?:[^"\\]|\\.)*"\s*:\s*$/
    const danglingKey = /(?:,\s*|(\{)\s*)"(?:[^"\\]|\\.)*"\s*$/
    if (colonCut.test(next)) { next = next.replace(colonCut, "").trimEnd(); repairedClosures.push("incomplete_property") }
    else if (danglingKey.test(next)) { next = next.replace(danglingKey, "$1").trimEnd(); repairedClosures.push("incomplete_key") }
  }
  if (/,\s*$/.test(next)) {
    next = next.replace(/,\s*$/, "").trimEnd()
    if (!repairedClosures.includes("trailing_comma")) repairedClosures.push("trailing_comma")
  }
  return next
}

function tryParseJson<T>(text: string): { ok: true; value: T } | { ok: false } {
  try { return { ok: true, value: JSON.parse(text) as T } } catch { return { ok: false } }
}

function repairUnclosedJson<T>(candidate: string, scan: ScanState): JsonSalvageResult<T> {
  const repairedClosures: string[] = []
  let work = candidate
  if (scan.inString) {
    if (scan.escape) work = work.slice(0, -1)
    const unicodeTail = /(\\*)\\u[0-9a-fA-F]{0,3}$/.exec(work)
    if (unicodeTail && unicodeTail[1].length % 2 === 0) work = work.slice(0, unicodeTail.index + unicodeTail[1].length)
    work += '"'
    repairedClosures.push('"')
  }
  const commaCleaned = stripTrailingCommasOutsideStrings(work)
  if (commaCleaned.changed) { work = commaCleaned.result; repairedClosures.push("trailing_comma") }

  const closingSuffix: string[] = []
  for (let i = scan.stack.length - 1; i >= 0; i -= 1) closingSuffix.push(scan.stack[i])
  const suffix = closingSuffix.join("")

  const makeSalvaged = (value: T, repairedText: string): JsonSalvageResult<T> => ({
    ok: true, value, salvaged: true, repairedClosures: [...repairedClosures, ...closingSuffix], repairedText,
  })
  const directAttempt = work + suffix
  const directParse = tryParseJson<T>(directAttempt)
  if (directParse.ok && repairedClosures.length + closingSuffix.length > 0) return makeSalvaged(directParse.value, directAttempt)

  const tailCleaned = stripIncompleteJsonTail(work, scan.stack[scan.stack.length - 1], repairedClosures)
  const tailAttempt = tailCleaned + suffix
  const tailParse = tryParseJson<T>(tailAttempt)
  if (tailParse.ok) return makeSalvaged(tailParse.value, tailAttempt)

  // 半截字面量（true/false/null/不完整小数）在尾部剥离后重试闭合
  const tokenRe = scan.stack[scan.stack.length - 1] === "}"
    ? /(?:,\s*)?"(?:[^"\\]|\\.)*"\s*:\s*(?:[+-]?\d+(?:\.\d*)?[eE][+-]?|[+-]?\d+\.|[+-]|t|tr|tru|f|fa|fal|fals|n|nu|nul)$/
    : /(?:,\s*)?(?:[+-]?\d+(?:\.\d*)?[eE][+-]?|[+-]?\d+\.|[+-]|t|tr|tru|f|fa|fal|fals|n|nu|nul)$/
  if (tokenRe.test(tailCleaned)) {
    const tokenAttempt = tailCleaned.replace(tokenRe, "").replace(/,\s*$/, "").trimEnd() + suffix
    repairedClosures.push("incomplete_token")
    const tokenParse = tryParseJson<T>(tokenAttempt)
    if (tokenParse.ok) return makeSalvaged(tokenParse.value, tokenAttempt)
  }
  return { ok: false, salvaged: false, reason: "unrepairable_json" }
}

/** 对截断的 LLM JSON 做结构闭合与尾逗号修复；凡执行修补必标记 `salvaged: true`。 */
export function salvageTruncatedJson<T = unknown>(rawText: string): JsonSalvageResult<T> {
  if (typeof rawText !== "string") return { ok: false, salvaged: false, reason: "non_string_input" }
  const trimmed = rawText.trim()
  if (!trimmed) return { ok: false, salvaged: false, reason: "empty_input" }
  const direct = tryParseJson<T>(trimmed)
  if (direct.ok) return { ok: true, value: direct.value, salvaged: false, repairedClosures: [] }

  let unwrapped = stripCodeFence(trimmed)
  if (unwrapped !== trimmed) {
    const fenced = tryParseJson<T>(unwrapped)
    if (fenced.ok) return { ok: true, value: fenced.value, salvaged: false, repairedClosures: [] }
  }
  unwrapped = unwrapped.replace(/^```(?:json)?\s*/i, "").trim()
  const startIdx = unwrapped.search(/[{[]/)
  if (startIdx < 0) return { ok: false, salvaged: false, reason: "no_json_container" }

  const candidate = unwrapped.slice(startIdx)
  const scan = scanJsonContainer(candidate)
  if (scan.mismatch) return { ok: false, salvaged: false, reason: "mismatched_brackets" }
  if (scan.balancedEndIndex >= 0) {
    const balancedSlice = candidate.slice(0, scan.balancedEndIndex + 1)
    const balancedParse = tryParseJson<T>(balancedSlice)
    if (balancedParse.ok) return { ok: true, value: balancedParse.value, salvaged: false, repairedClosures: [] }
    const commaStripped = stripTrailingCommasOutsideStrings(balancedSlice)
    if (commaStripped.changed) {
      const repairedParse = tryParseJson<T>(commaStripped.result)
      if (repairedParse.ok) {
        return { ok: true, value: repairedParse.value, salvaged: true, repairedClosures: ["trailing_comma"], repairedText: commaStripped.result }
      }
    }
    return { ok: false, salvaged: false, reason: "unrepairable_json" }
  }
  return repairUnclosedJson<T>(candidate, scan)
}

export type HardGateLevel = "P0" | "P1" | "consistency" | "anti_ai" | "hard_gate"
export type AdvisoryGateLevel = "P2" | "quality" | "advisory"
export type GateLevel = HardGateLevel | AdvisoryGateLevel

export interface GateValidatedPayload<T> {
  value: T
  tainted: boolean
  salvaged: boolean
  gateLevel: GateLevel
  repairedClosures: string[]
  context?: string
}

export class SalvageGateError extends Error {
  constructor(
    readonly code: "salvage_failed_gate" | "salvage_parse_failed",
    readonly gateLevel: GateLevel,
    message: string,
    readonly salvaged: boolean,
    readonly repairedClosures: string[] = [],
  ) { super(message); this.name = "SalvageGateError" }
}

const ADVISORY_GATE_LEVELS = new Set(["p2", "advisory", "quality"])

/**
 * 架构红线守卫（Fail-Closed）：P0 / P1 / consistency / anti_ai / hard_gate 及未知等级严禁放行
 * salvaged=true 或失败产物（抛 salvage_failed_gate）；仅 P2 / quality / advisory 非阻断路径
 * 可读取修补结果，并显式传播 tainted=true 污染标记。
 */
export function assertSalvageAllowedForGate<T>(
  gateLevel: GateLevel,
  salvageResult: JsonSalvageResult<T>,
  context?: string,
): GateValidatedPayload<T> {
  const isAdvisory = ADVISORY_GATE_LEVELS.has(String(gateLevel).trim().toLowerCase())
  const scopeTag = context ? ` (${context})` : ""
  if (!salvageResult.ok) {
    const code = isAdvisory ? "salvage_parse_failed" : "salvage_failed_gate"
    throw new SalvageGateError(code, gateLevel, `[${code}] JSON parse failed on ${gateLevel}${scopeTag}: ${salvageResult.reason}`, false, [])
  }
  if (salvageResult.salvaged && !isAdvisory) {
    const msg = `[salvage_failed_gate] Refusing truncated/salvaged JSON on ${gateLevel}${scopeTag}: repaired [${salvageResult.repairedClosures.join(", ")}]`
    throw new SalvageGateError("salvage_failed_gate", gateLevel, msg, true, [...salvageResult.repairedClosures])
  }
  return {
    value: salvageResult.value, tainted: salvageResult.salvaged, salvaged: salvageResult.salvaged,
    gateLevel, repairedClosures: [...salvageResult.repairedClosures], ...(context ? { context } : {}),
  }
}

export const DEFAULT_MODEL_HEALTH_TTL_MS = 30 * 60 * 1000
export const DEFAULT_KEEPALIVE_COOLDOWN_MS = 5 * 60 * 1000

export type ModelHealthState = "healthy" | "degraded" | "unhealthy"

export interface ModelHealthRecord {
  key: string
  provider: string
  model: string
  /** 可选归一化自定义网关端点（隔离跨网关同名模型的健康状态与 OOM 学习上限）。 */
  customEndpoint?: string
  promptLimitTokens: number
  oomCount: number
  lastOomAt: number
  keepaliveCooldownMs: number
  keepaliveCooldownUntil: number
  expiresAt: number
  /** W2-6 运行期三态健康标记（探测超时仅降权为 degraded，绝不跳过末候选）。 */
  state?: ModelHealthState
  probeTimeoutCount?: number
  hardFailureCount?: number
  lastProbeAt?: number
}

export interface ModelHealthRegistryOptions {
  ttlMs?: number
  keepaliveCooldownMs?: number
}

export interface RecordOomOptions {
  now?: number
  keepaliveCooldownMs?: number
  customEndpoint?: string
}

/** 归一化可选自定义网关端点（剥离凭据/查询串与尾斜杠），空值返回 undefined 保持向后兼容键形。 */
function normalizeHealthEndpoint(customEndpoint?: string): string | undefined {
  if (typeof customEndpoint !== "string") return undefined
  const trimmed = customEndpoint.trim()
  if (!trimmed) return undefined
  try {
    const parsed = new URL(trimmed)
    const pathname = parsed.pathname.replace(/\/+$/, "")
    return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${pathname}`
  } catch (err) {
    logger.warn("LlmResilience", "failed to parse custom endpoint URL, falling back to raw key", {
      error: toErrorMessage(err),
    })
    return trimmed.replace(/\/+$/, "").toLowerCase()
  }
}

/** 跨请求模型健康度 TTL 注册表：按 `${provider}::[${customEndpoint}::]${model}` 记忆 OOM 上限、冷却期与端点健康态。 */
export class ModelHealthRegistry {
  private readonly ttlMs: number
  private readonly keepaliveCooldownMs: number
  private readonly entries = new Map<string, ModelHealthRecord>()

  constructor(options: ModelHealthRegistryOptions = {}) {
    this.ttlMs = typeof options.ttlMs === "number" && Number.isFinite(options.ttlMs) && options.ttlMs > 0
      ? Math.floor(options.ttlMs)
      : DEFAULT_MODEL_HEALTH_TTL_MS
    this.keepaliveCooldownMs = typeof options.keepaliveCooldownMs === "number" && Number.isFinite(options.keepaliveCooldownMs) && options.keepaliveCooldownMs >= 0
      ? Math.floor(options.keepaliveCooldownMs)
      : DEFAULT_KEEPALIVE_COOLDOWN_MS
  }

  static keyFor(provider: string, model: string, customEndpoint?: string): string {
    const normProvider = String(provider).trim()
    const normModel = String(model).trim()
    const normEndpoint = normalizeHealthEndpoint(customEndpoint)
    return normEndpoint ? `${normProvider}::${normEndpoint}::${normModel}` : `${normProvider}::${normModel}`
  }

  private pruneExpired(now: number): void {
    for (const [key, entry] of this.entries) {
      if (now >= entry.expiresAt) this.entries.delete(key)
    }
  }

  recordOomPromptLimit(
    provider: string,
    model: string,
    promptLimitTokens: number,
    nowOrOptions?: number | RecordOomOptions,
    customEndpoint?: string,
  ): ModelHealthRecord | undefined {
    if (typeof promptLimitTokens !== "number" || !Number.isFinite(promptLimitTokens) || promptLimitTokens <= 0) {
      return undefined
    }
    const opts = typeof nowOrOptions === "number" ? { now: nowOrOptions } : (nowOrOptions ?? {})
    const now = typeof opts.now === "number" && Number.isFinite(opts.now) ? opts.now : Date.now()
    const normEndpoint = normalizeHealthEndpoint(opts.customEndpoint ?? customEndpoint)
    this.pruneExpired(now)

    const normProvider = String(provider).trim()
    const normModel = String(model).trim()
    const key = ModelHealthRegistry.keyFor(normProvider, normModel, normEndpoint)
    const safeLimit = Math.max(1, Math.floor(promptLimitTokens))
    const prev = this.entries.get(key)
    const learnedLimit = prev && prev.promptLimitTokens > 0
      ? Math.min(prev.promptLimitTokens, safeLimit)
      : safeLimit
    const rawCooldown = opts.keepaliveCooldownMs
    const cooldownMs = typeof rawCooldown === "number" && Number.isFinite(rawCooldown) && rawCooldown >= 0
      ? Math.min(this.ttlMs, Math.floor(rawCooldown))
      : Math.min(this.ttlMs, this.keepaliveCooldownMs)

    const record: ModelHealthRecord = {
      key,
      provider: normProvider,
      model: normModel,
      ...(normEndpoint ? { customEndpoint: normEndpoint } : {}),
      promptLimitTokens: learnedLimit,
      oomCount: (prev?.oomCount ?? 0) + 1,
      lastOomAt: now,
      keepaliveCooldownMs: cooldownMs,
      keepaliveCooldownUntil: now + cooldownMs,
      expiresAt: now + this.ttlMs,
      state: prev?.state ?? "healthy",
      probeTimeoutCount: prev?.probeTimeoutCount ?? 0,
      hardFailureCount: prev?.hardFailureCount ?? 0,
      lastProbeAt: prev?.lastProbeAt,
    }
    this.entries.set(key, record)
    return { ...record }
  }

  private upsertHealthState(
    provider: string,
    model: string,
    nextState: ModelHealthState,
    kind: "timeout" | "hard_failure" | "healthy",
    now: number = Date.now(),
    customEndpoint?: string,
  ): ModelHealthRecord {
    const safeNow = Number.isFinite(now) ? now : Date.now()
    this.pruneExpired(safeNow)
    const normProvider = String(provider).trim()
    const normModel = String(model).trim()
    const normEndpoint = normalizeHealthEndpoint(customEndpoint)
    const key = ModelHealthRegistry.keyFor(normProvider, normModel, normEndpoint)
    const prev = this.entries.get(key)
    const record: ModelHealthRecord = {
      key,
      provider: normProvider,
      model: normModel,
      ...(normEndpoint ? { customEndpoint: normEndpoint } : {}),
      promptLimitTokens: prev?.promptLimitTokens ?? 0,
      oomCount: prev?.oomCount ?? 0,
      lastOomAt: prev?.lastOomAt ?? 0,
      keepaliveCooldownMs: prev?.keepaliveCooldownMs ?? 0,
      keepaliveCooldownUntil: prev?.keepaliveCooldownUntil ?? 0,
      expiresAt: safeNow + this.ttlMs,
      state: nextState,
      probeTimeoutCount: (prev?.probeTimeoutCount ?? 0) + (kind === "timeout" ? 1 : 0),
      hardFailureCount: (prev?.hardFailureCount ?? 0) + (kind === "hard_failure" ? 1 : 0),
      lastProbeAt: safeNow,
    }
    this.entries.set(key, record)
    return { ...record }
  }

  /** 预调用探测超时仅降权为 degraded（不升级为 unhealthy，避免慢首字模型被误杀）。 */
  recordProbeTimeout(
    provider: string,
    model: string,
    now: number = Date.now(),
    customEndpoint?: string,
  ): ModelHealthRecord {
    return this.upsertHealthState(provider, model, "degraded", "timeout", now, customEndpoint)
  }

  /** 记录硬失败（如 401/404/持续 5xx），将模型置为 unhealthy。 */
  recordHardFailure(
    provider: string,
    model: string,
    now: number = Date.now(),
    customEndpoint?: string,
  ): ModelHealthRecord {
    return this.upsertHealthState(provider, model, "unhealthy", "hard_failure", now, customEndpoint)
  }

  /** 记录成功响应或探测恢复，重置运行期状态为 healthy。 */
  recordHealthy(
    provider: string,
    model: string,
    now: number = Date.now(),
    customEndpoint?: string,
  ): ModelHealthRecord {
    return this.upsertHealthState(provider, model, "healthy", "healthy", now, customEndpoint)
  }

  /** 获取模型当前运行期三态（未记录或已过期默认 healthy）。 */
  getModelHealthState(
    provider: string,
    model: string,
    now: number = Date.now(),
    customEndpoint?: string,
  ): ModelHealthState {
    this.pruneExpired(now)
    return this.entries.get(ModelHealthRegistry.keyFor(provider, model, customEndpoint))?.state ?? "healthy"
  }

  /**
   * 按运行期三态重排候选模型：healthy > degraded > unhealthy。
   * 仅当存在 healthy/degraded 候选时才跳过 unhealthy；探测超时导致的 degraded 永远保留，
   * 且无论何种状态绝不返回空候选列表（末候选永不跳过）。
   */
  selectCandidateModels(
    provider: string,
    candidates: readonly string[],
    now: number = Date.now(),
    customEndpoint?: string,
  ): string[] {
    this.pruneExpired(now)
    const unique: string[] = []
    const seen = new Set<string>()
    for (const raw of candidates) {
      const m = String(raw).trim()
      if (!m || seen.has(m)) continue
      seen.add(m)
      unique.push(m)
    }
    if (unique.length <= 1) return unique

    const healthy: string[] = []
    const degraded: string[] = []
    const unhealthy: string[] = []
    for (const model of unique) {
      const state = this.getModelHealthState(provider, model, now, customEndpoint)
      if (state === "unhealthy") unhealthy.push(model)
      else if (state === "degraded") degraded.push(model)
      else healthy.push(model)
    }
    const viable = [...healthy, ...degraded]
    return viable.length > 0 ? viable : unhealthy
  }

  getLearnedPromptLimit(
    provider: string,
    model: string,
    now: number = Date.now(),
    customEndpoint?: string,
  ): number | undefined {
    this.pruneExpired(now)
    const limit = this.entries.get(ModelHealthRegistry.keyFor(provider, model, customEndpoint))?.promptLimitTokens
    return typeof limit === "number" && limit > 0 ? limit : undefined
  }

  shouldThrottleKeepalive(
    provider: string,
    model: string,
    now: number = Date.now(),
    customEndpoint?: string,
  ): boolean {
    this.pruneExpired(now)
    const entry = this.entries.get(ModelHealthRegistry.keyFor(provider, model, customEndpoint))
    return entry ? now < entry.keepaliveCooldownUntil : false
  }

  getModelHealthSnapshot(now: number = Date.now()): Record<string, ModelHealthRecord> {
    this.pruneExpired(now)
    const snapshot: Record<string, ModelHealthRecord> = {}
    for (const [key, entry] of this.entries) snapshot[key] = { ...entry }
    return snapshot
  }

  reset(): void {
    this.entries.clear()
  }
}

export const defaultModelHealthRegistry = new ModelHealthRegistry()

export function resetModelHealthRegistry(): void {
  defaultModelHealthRegistry.reset()
}

export function getModelHealthSnapshot(now?: number): Record<string, ModelHealthRecord> {
  return defaultModelHealthRegistry.getModelHealthSnapshot(now)
}

/** 结合跨请求学习到的 OOM 上限与显式请求级 promptLimitTokens 覆写，取更严者。 */
export function resolveEffectivePromptLimit(
  provider: string,
  model: string,
  explicitPromptLimitTokens?: number,
  registry: ModelHealthRegistry = defaultModelHealthRegistry,
  customEndpoint?: string,
): number | undefined {
  const learned = registry.getLearnedPromptLimit(provider, model, Date.now(), customEndpoint)
  const explicit = typeof explicitPromptLimitTokens === "number" && Number.isFinite(explicitPromptLimitTokens) && explicitPromptLimitTokens > 0
    ? Math.floor(explicitPromptLimitTokens)
    : undefined
  if (learned !== undefined && explicit !== undefined) return Math.min(learned, explicit)
  return learned ?? explicit
}
