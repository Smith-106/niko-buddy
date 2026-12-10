import { clsx, type ClassValue } from "clsx"
import { twMerge } from "tailwind-merge"

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}

/**
 * 数字补零到两位（如 1 → "01"）。通用格式化 helper。
 * 局部 padStart(2,"0") 同形变体（chapter-backup/trash 局部 const arrow）未合并——作用域不同。
 */
export function pad(value: number): string {
  return String(value).padStart(2, "0")
}

/**
 * 错误对象 → message 字符串安全归一（PAT-DC1 脱敏核心实现，非 LLM 路径同形）。
 * error instanceof Error ? error.message : String(error)
 */
export function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

const FILE_NOT_FOUND_ERROR_RE =
  /\b(ENOENT|os error 2|os error 3)\b|no such file|no file|does not exist|cannot find the (file|path)|file not found|not found|不存在|找不到/i

/** Returns true when a filesystem error indicates the target file/path does not exist. */
export function isFileNotFoundError(err: unknown): boolean {
  if (err && typeof err === "object" && "code" in err && (err as { code?: unknown }).code === "ENOENT") {
    return true
  }
  return FILE_NOT_FOUND_ERROR_RE.test(toErrorMessage(err))
}

/**
 * 今日戳 YYYY-MM-DD（UTC）。收敛散落的 new Date().toISOString().slice(0, 10)。
 */
export function todayStamp(d: Date = new Date()): string {
  return d.toISOString().slice(0, 10)
}

/**
 * 字节数组 → 小写 hex（SHA-256 digest 等同形收敛）。
 */
export function bytesToHex(bytes: ArrayLike<number>): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")
}

/**
 * FNV-1a 32 位字符串摘要（十六进制 8 位）。确定性，同内容同值。
 */
export function fnv1aHex(input: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h.toString(16).padStart(8, "0")
}

/**
 * SSR/隐私模式安全的 localStorage 读取（不可用返回 null，不抛错）。
 */
export function safeStorageGet(key: string): string | null {
  try {
    // W2-8：回退 e65a2243 收窄——旧契约读全局 localStorage（jsdom/单测 mock
    // globalThis.localStorage）；window 优先，缺失时回落 globalThis，保证两环境一致。
    const scoped = typeof window !== "undefined" ? window.localStorage : undefined
    const store =
      scoped ?? (globalThis as { localStorage?: Storage }).localStorage ?? undefined
    if (!store) return null
    return store.getItem(key)
  } catch {
    return null
  }
}

/**
 * 字符串数组去重 + trim + 过滤空值。
 */
export function uniqueNonEmpty(values: string[]): string[] {
  return Array.from(new Set(values.map((value) => value.trim()).filter(Boolean)))
}

/**
 * 严重度枚举校验：合法值与高危同义词（critical/blocking/blocker/fatal/p0）收敛至规范枚举，
 * 避免 LLM 报告 critical/blocking 硬伤时被静默降级为 warning（DEF-033）；其余非法值保守回退 "warning"。
 * 含 lint 域 validateLintSeverity 同形（已合并）。
 */
export function validateSeverity(value: unknown): "error" | "warning" | "info" {
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase()
    if (
      normalized === "error"
      || normalized === "critical"
      || normalized === "blocking"
      || normalized === "blocker"
      || normalized === "fatal"
      || normalized === "p0"
    ) {
      return "error"
    }
    if (normalized === "warning" || normalized === "warn") return "warning"
    if (normalized === "info") return "info"
  }
  return "warning"
}

/**
 * ISS-20260709-019: lightweight structured logger.
 *
 * Replaces scattered `console.error("[Module] msg:", err.message)` calls with
 * a uniform shape that carries level + scope + trace-id + optional context.
 * Single-user desktop app ⇒ no concurrent traces, so a module-level traceId
 * is safe (set once per session/run, threaded implicitly — NOT passed as a
 * param across 63 sites, which would violate minimize-changes).
 *
 * Output: human-readable console line by default (`[scope] message context`);
 * when NOVEL_LOG_JSON=1, emits one JSON line per call to stderr instead
 * ({ts, level, scope, traceId, message, context}) for machine consumption.
 *
 * PAT-DC1 (CWE-532): callers MUST pass already-sanitized `message` strings
 * and a `context` map with no provider credentials — this logger does NOT
 * introspect Error objects (unlike the prior `console.error(..., err)` shape
 * that could dump request URLs/headers). Use `toErrorMessage(err)` upstream.
 *
 * NOT a second truth source — status.json remains the only runtime session
 * truth. Logs are derived observability; metrics (ISS-20260709-020) live in
 * llm-client.ts.
 */
export type LogLevel = "error" | "warn" | "info"

export interface LogEntry {
  ts: string
  level: LogLevel
  scope: string
  traceId: string
  message: string
  context?: Record<string, unknown>
}

const MAX_LOG_ENTRIES = 200
const recentLogs: LogEntry[] = []

let logTraceId = ""

/** Set the trace-id for the current run (e.g. a chapter-generation run id). */
export function setLogTraceId(id: string): void {
  logTraceId = id
}

/** Current trace-id (empty string when unset). */
export function getLogTraceId(): string {
  return logTraceId
}

/** Returns a snapshot of recent in-memory structured logs (bounded ring buffer). */
export function getRecentLogs(): readonly LogEntry[] {
  return recentLogs.slice()
}

/** Clears the in-memory diagnostic log buffer (useful in tests / diagnostics reset). */
export function clearRecentLogs(): void {
  recentLogs.length = 0
}

const SENSITIVE_CONTEXT_KEY_RE = /(api[_-]?key|secret|password|passphrase|authorization|bearer|cookie|credential)/i
const NON_SECRET_TOKEN_COUNTER_RE =
  /^(?:max|min|total|prompt|completion|input|output|cached|estimated|budget|used|limit|window|context|remaining|target)+tokens?(?:count|limit|used|budget|cap|size)?$|^tokens?(?:count|limit|used|budget|cap|size)$/i

/**
 * Redacts credentials, Bearer tokens, provider API keys, URL userinfo, and
 * sensitive query parameters from diagnostic strings before logging or display.
 */
export function redactLogText(raw: string): string {
  if (!raw) return raw
  return raw
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1***")
    .replace(/\b(sk-ant-[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{16,}|AIza[A-Za-z0-9_-]{16,})/g, "***")
    .replace(/(https?:\/\/)([^/\s@]+)@/gi, "$1***@")
    .replace(/([?&](?:api_?key|key|token|access_token|secret|password|auth)=)[^&#\s]+/gi, "$1***")
    .replace(/((?:x-api-key|authorization)\s*:\s*(?:Bearer\s+)?)[^\r\n\s,;]+/gi, "$1***")
}

function isSensitiveContextKey(key: string): boolean {
  if (SENSITIVE_CONTEXT_KEY_RE.test(key)) return true
  const normalized = key.replace(/[^a-zA-Z0-9]/g, "")
  if (/token/i.test(normalized) && !NON_SECRET_TOKEN_COUNTER_RE.test(normalized)) {
    return true
  }
  return false
}

function sanitizeLogValue(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return redactLogText(value)
  if (depth >= 4 || value === null || typeof value !== "object") return value
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeLogValue(item, depth + 1))
  }
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = isSensitiveContextKey(k) ? "***" : sanitizeLogValue(v, depth + 1)
  }
  return out
}

function sanitizeLogContext(context?: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!context || Object.keys(context).length === 0) return undefined
  return sanitizeLogValue(context, 0) as Record<string, unknown>
}

let rustDiagnosticBridgeWarned = false

function bridgeDiagnosticLogToRust(level: LogLevel, line: string): void {
  if (level === "info") return
  if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) return
  void import("@tauri-apps/api/core")
    .then(({ invoke }) => invoke("log_diagnostic", { message: line, level }))
    .catch((err) => {
      // Best-effort bridge; never throw from logger.
      if (!rustDiagnosticBridgeWarned) {
        rustDiagnosticBridgeWarned = true
        console.warn("[logger] Rust log_diagnostic bridge failed:", toErrorMessage(err))
      }
    })
}

function isLogJson(): boolean {
  return typeof process !== "undefined" && !!process.env && !!process.env.NOVEL_LOG_JSON
}

function emitLog(level: LogLevel, scope: string, message: string, context?: Record<string, unknown>): void {
  const traceId = logTraceId
  const safeMessage = redactLogText(message)
  const safeContext = sanitizeLogContext(context)
  const ts = new Date().toISOString()

  const entry: LogEntry = {
    ts,
    level,
    scope,
    traceId,
    message: safeMessage,
    ...(safeContext ? { context: safeContext } : {}),
  }
  recentLogs.push(entry)
  if (recentLogs.length > MAX_LOG_ENTRIES) {
    recentLogs.splice(0, recentLogs.length - MAX_LOG_ENTRIES)
  }

  if (isLogJson()) {
    // JSON line to stderr — machine-consumable, one object per call.
    const line = JSON.stringify({
      ts,
      level,
      scope,
      traceId,
      message: safeMessage,
      context: safeContext ?? {},
    })

    console.error(line)
    bridgeDiagnosticLogToRust(level, line)
    return
  }
  const ctx = safeContext ? " " + JSON.stringify(safeContext) : ""
  const formatted = `[${scope}]${traceId ? ` [${traceId}]` : ""} ${safeMessage}${ctx}`

  const fn = level === "error" ? console.error : level === "warn" ? console.warn : console.info
  fn(formatted)
  bridgeDiagnosticLogToRust(level, formatted)
}

export const logger = {
  error(scope: string, message: string, context?: Record<string, unknown>): void {
    emitLog("error", scope, message, context)
  },
  warn(scope: string, message: string, context?: Record<string, unknown>): void {
    emitLog("warn", scope, message, context)
  },
  info(scope: string, message: string, context?: Record<string, unknown>): void {
    emitLog("info", scope, message, context)
  },
}
