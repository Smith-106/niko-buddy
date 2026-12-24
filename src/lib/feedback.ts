import { isTauri } from "@/lib/platform"
import { getRecentLogs, toErrorMessage, type LogEntry } from "@/lib/utils"
import { getGuardedBrowserFetch, getHttpFetch, getTauriPluginFetch } from "@/lib/tauri-fetch"
import {
  collectRecentRustDiagnosticLogs,
  sanitizeForBundle,
} from "@/lib/diagnostics/diagnostic-bundle"

import { resolveAnalyticsBaseUrl } from "@/lib/analytics"

const FEEDBACK_URL = `${resolveAnalyticsBaseUrl()}/feedback`
const MAX_MESSAGE_LENGTH = 3000
const MAX_CONTACT_LENGTH = 200

export type FeedbackType = "bug" | "suggestion" | "other"

/** 用户主动勾选后附带的最简脱敏诊断摘要（仅版本、平台与计数，不含正文/路径/凭据）。 */
export interface FeedbackDiagnosticSummary {
  appVersion: string
  platform: string
  recentPanicCount: number
  recentErrorCount: number
  errorCategories: Record<string, number>
  hasOpenProject: boolean
}

export interface FeedbackInput {
  type: FeedbackType
  message: string
  contact?: string
  diagnosticSummary?: FeedbackDiagnosticSummary | null
}

const ERROR_CATEGORY_RULES: ReadonlyArray<{
  category: string
  scopeRe: RegExp
  messageRe?: RegExp
}> = [
  { category: "uncaught", scopeRe: /^global\.|uncaught/i },
  {
    category: "llm",
    scopeRe: /llm|provider|agent/i,
    messageRe: /\b(429|rate[_ -]?limit|timeout|overloaded)\b/i,
  },
  { category: "integration", scopeRe: /mcp|acp|cli/i },
  { category: "storage", scopeRe: /fs|backup|export|import|fts|vector|canon/i },
  {
    category: "auth",
    scopeRe: /auth|vault|lock|crypto/i,
    messageRe: /\b(401|403|unauthorized)\b/i,
  },
  { category: "updater", scopeRe: /updater|update/i },
  { category: "network", scopeRe: /network|fetch|http|proxy|sync/i },
]

function classifyLogErrorCategory(entry: LogEntry): string {
  for (const rule of ERROR_CATEGORY_RULES) {
    if (rule.scopeRe.test(entry.scope) || (rule.messageRe && rule.messageRe.test(entry.message))) {
      return rule.category
    }
  }
  return "other"
}

function toNonNegativeInt(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : 0
}

function resolveCoarsePlatform(): string {
  if (typeof navigator === "undefined") return "unknown"
  const ua = `${navigator.platform} ${navigator.userAgent}`.toLowerCase()
  if (ua.includes("win")) return "windows"
  if (ua.includes("mac")) return "macos"
  if (ua.includes("linux")) return "linux"
  return "unknown"
}

function sanitizeFeedbackDiagnosticSummary(
  summary: FeedbackDiagnosticSummary,
): FeedbackDiagnosticSummary {
  const errorCategories: Record<string, number> = {}
  for (const [rawKey, rawCount] of Object.entries(summary.errorCategories)) {
    const safeKey = sanitizeForBundle(rawKey)
      .replace(/[^a-zA-Z0-9._-]/g, "_")
      .slice(0, 40)
    const count = toNonNegativeInt(rawCount)
    if (safeKey && count > 0) {
      errorCategories[safeKey] = (errorCategories[safeKey] ?? 0) + count
    }
  }
  return {
    appVersion: sanitizeForBundle(summary.appVersion).slice(0, 64),
    platform: sanitizeForBundle(summary.platform).slice(0, 64),
    recentPanicCount: toNonNegativeInt(summary.recentPanicCount),
    recentErrorCount: toNonNegativeInt(summary.recentErrorCount),
    errorCategories,
    hasOpenProject: Boolean(summary.hasOpenProject),
  }
}

/**
 * 采集反馈专用脱敏诊断摘要：仅含应用版本、粗粒度平台、近期崩溃计数与错误分类计数，
 * 不含任何章节正文、文件路径、用户名或凭据。
 */
export async function collectFeedbackDiagnosticSummary(options: {
  hasOpenProject: boolean
}): Promise<FeedbackDiagnosticSummary> {
  const rustLogs = await collectRecentRustDiagnosticLogs(20)
  const errorEntries = getRecentLogs().filter((entry) => entry.level === "error")
  const errorCategories: Record<string, number> = {}
  for (const entry of errorEntries) {
    const category = classifyLogErrorCategory(entry)
    errorCategories[category] = (errorCategories[category] ?? 0) + 1
  }
  const platform = rustLogs
    ? `${rustLogs.os}/${rustLogs.arch}`
    : resolveCoarsePlatform()

  return sanitizeFeedbackDiagnosticSummary({
    appVersion: __APP_VERSION__,
    platform,
    recentPanicCount: rustLogs ? rustLogs.recentPanics.length : 0,
    recentErrorCount: errorEntries.length,
    errorCategories,
    hasOpenProject: Boolean(options.hasOpenProject),
  })
}

export async function submitFeedback(input: FeedbackInput): Promise<void> {
  const message = input.message.trim()
  const contact = input.contact?.trim() ?? ""

  if (!message) throw new Error("\u8bf7\u8f93\u5165\u53cd\u9988\u5185\u5bb9")
  if (message.length > MAX_MESSAGE_LENGTH) throw new Error(`\u53cd\u9988\u5185\u5bb9\u4e0d\u80fd\u8d85\u8fc7 ${MAX_MESSAGE_LENGTH} \u5b57`)
  if (contact.length > MAX_CONTACT_LENGTH) throw new Error(`\u8054\u7cfb\u65b9\u5f0f\u4e0d\u80fd\u8d85\u8fc7 ${MAX_CONTACT_LENGTH} \u5b57`)

  const payload: Record<string, unknown> = {
    type: input.type,
    message,
    contact,
    appVersion: __APP_VERSION__,
    userAgent: typeof navigator === "undefined" ? "" : navigator.userAgent,
  }
  if (input.diagnosticSummary) {
    payload.diagnosticSummary = sanitizeFeedbackDiagnosticSummary(input.diagnosticSummary)
  }
  const body = JSON.stringify(payload)

  const request = {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  }

  const response = await sendFeedbackRequest(request)

  if (!response.ok) {
    throw new Error("\u53cd\u9988\u63d0\u4ea4\u5931\u8d25\uff0c\u8bf7\u7a0d\u540e\u518d\u8bd5")
  }
}

async function sendFeedbackRequest(request: RequestInit): Promise<Response> {
  if (!isTauri()) {
    const httpFetch = await getHttpFetch()
    return httpFetch(FEEDBACK_URL, request)
  }

  try {
    return await sendWithTauri(request)
  } catch (tauriError) {
    const message = toErrorMessage(tauriError)
    if (message.includes("[SEC-02]") || message.includes("[SEC-AIRGAP]")) {
      throw tauriError
    }
    try {
      const guardedFallback = getGuardedBrowserFetch()
      if (!guardedFallback) {
        throw new Error("globalThis.fetch is unavailable")
      }
      return await guardedFallback(FEEDBACK_URL, request)
    } catch {
      throw new Error(`\u53cd\u9988\u63d0\u4ea4\u5931\u8d25\uff0c\u8bf7\u68c0\u67e5\u7f51\u7edc\u540e\u91cd\u8bd5\uff1a${message}`)
    }
  }
}

async function sendWithTauri(request: RequestInit): Promise<Response> {
  const guardedFetch = await getTauriPluginFetch()
  return guardedFetch(FEEDBACK_URL, request)
}
