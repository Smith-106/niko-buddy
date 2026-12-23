// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

import { toErrorMessage } from "@/lib/utils"
import type { McpToolOperation } from "./types"

export interface McpToolRetryHints {
  readOnlyHint?: boolean
  idempotentHint?: boolean
  destructiveHint?: boolean
  operation?: McpToolOperation
}

const DEFAULT_AMBIGUOUS_REPLAY_WINDOW_MS = 15_000
const MAX_TRACKED_AMBIGUOUS_ENTRIES = 128

const REQUEST_NOT_SENT_PATTERNS: readonly RegExp[] = [
  /ECONNREFUSED/i,
  /ENOTFOUND/i,
  /EAI_AGAIN/i,
  /EHOSTUNREACH/i,
  /ENETUNREACH/i,
  /\bnot connected\b/i,
  /未找到\s*MCP\s*服务/,
  /未配置启动命令/,
  /需要有效的\s*projectPath/,
  /连接已在握手期间关闭/,
  /连接已取消/,
]

const REPEATABLE_OPERATIONS = new Set<McpToolOperation>(["read", "analysis", "suggestion"])

/**
 * 判断 MCP 工具是否允许安全重放/重试（Fail-Closed：未声明只读或非破坏性幂等一律视为不可重放写工具）。
 */
export function isRepeatableMcpTool(hints?: McpToolRetryHints | null): boolean {
  if (!hints) return false
  if (hints.destructiveHint === true) return false
  if (hints.readOnlyHint === true) return true
  if (hints.idempotentHint === true) return true
  if (hints.operation && REPEATABLE_OPERATIONS.has(hints.operation)) return true
  return false
}

/**
 * 判断错误是否发生在请求字节发送至远端之前（RequestNotSent）。
 * 仅此类错误或明确的 JSON-RPC 服务端错误才允许非幂等写工具立即重试。
 */
export function isRequestNotSentError(err: unknown): boolean {
  if (err instanceof Error && err.name === "AbortError") return false
  const message = toErrorMessage(err)
  return REQUEST_NOT_SENT_PATTERNS.some((pattern) => pattern.test(message))
}

function canonicalizeValue(value: unknown, seen = new WeakSet<object>()): unknown {
  if (value === null || typeof value !== "object") return value
  if (seen.has(value)) return "[Circular]"
  seen.add(value)
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeValue(item, seen))
  }
  const sorted: Record<string, unknown> = {}
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    sorted[key] = canonicalizeValue((value as Record<string, unknown>)[key], seen)
  }
  return sorted
}

/**
 * 为 MCP 工具调用生成键序无关的稳定指纹。
 */
function buildMcpCallFingerprint(
  serverId: string,
  toolName: string,
  params: Record<string, unknown>,
): string {
  const serialized = JSON.stringify(canonicalizeValue(params))
  return `${serverId}::${toolName}::${serialized}`
}

export interface McpCallGuardHandle {
  allowed: boolean
  reason?: string
  markSuccess: () => void
  markFailure: (opts: { requestConfirmedNotSent: boolean }) => void
}

const NOOP_HANDLE: McpCallGuardHandle = {
  allowed: true,
  markSuccess: () => {},
  markFailure: () => {},
}

/**
 * 非幂等 MCP 写工具防重放守卫：
 * 1. 拦截同一指纹的非幂等写工具并发重入；
 * 2. 若上次调用发生已发送未确认（ambiguous）传输故障，在冷却窗口内阻止盲目自动重放，避免双写。
 */
export class McpNonIdempotentCallGuard {
  private readonly inFlight = new Set<string>()
  private readonly ambiguousFailures = new Map<string, number>()
  private readonly ambiguousWindowMs: number
  private readonly now: () => number

  constructor(options?: { ambiguousWindowMs?: number; now?: () => number }) {
    this.ambiguousWindowMs = options?.ambiguousWindowMs ?? DEFAULT_AMBIGUOUS_REPLAY_WINDOW_MS
    this.now = options?.now ?? (() => Date.now())
  }

  private pruneExpired(currentMs: number): void {
    for (const [key, recordedAt] of this.ambiguousFailures.entries()) {
      if (currentMs - recordedAt >= this.ambiguousWindowMs) {
        this.ambiguousFailures.delete(key)
      }
    }
  }

  private recordAmbiguousFailure(fingerprint: string): void {
    const currentMs = this.now()
    this.pruneExpired(currentMs)
    if (this.ambiguousFailures.size >= MAX_TRACKED_AMBIGUOUS_ENTRIES) {
      const oldestKey = this.ambiguousFailures.keys().next().value
      if (oldestKey !== undefined) {
        this.ambiguousFailures.delete(oldestKey)
      }
    }
    this.ambiguousFailures.set(fingerprint, currentMs)
  }

  beginCall(
    serverId: string,
    toolName: string,
    params: Record<string, unknown>,
    repeatable: boolean,
  ): McpCallGuardHandle {
    if (repeatable) return NOOP_HANDLE

    const fingerprint = buildMcpCallFingerprint(serverId, toolName, params)
    const currentMs = this.now()
    this.pruneExpired(currentMs)

    if (this.inFlight.has(fingerprint)) {
      return {
        allowed: false,
        reason: `检测到非幂等 MCP 写工具“${toolName}”的并发重复调用，已阻止重放`,
        markSuccess: () => {},
        markFailure: () => {},
      }
    }

    const ambiguousAt = this.ambiguousFailures.get(fingerprint)
    if (ambiguousAt !== undefined && currentMs - ambiguousAt < this.ambiguousWindowMs) {
      return {
        allowed: false,
        reason: `非幂等 MCP 写工具“${toolName}”上次调用处于已发送未确认状态，已阻止自动重放以防重复写入`,
        markSuccess: () => {},
        markFailure: () => {},
      }
    }

    this.inFlight.add(fingerprint)
    let settled = false
    return {
      allowed: true,
      markSuccess: () => {
        if (settled) return
        settled = true
        this.inFlight.delete(fingerprint)
        this.ambiguousFailures.delete(fingerprint)
      },
      markFailure: ({ requestConfirmedNotSent }) => {
        if (settled) return
        settled = true
        this.inFlight.delete(fingerprint)
        if (!requestConfirmedNotSent) {
          this.recordAmbiguousFailure(fingerprint)
        }
      },
    }
  }
}
