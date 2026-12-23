// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

import type { AcpEventPayload, AcpRoleSlotId } from "./antigravity-acp-client"
import { logger, toErrorMessage } from "./utils"

export interface AcpExtensionNotificationEvent {
  kind: "extension_notification"
  method: string
  params: Record<string, unknown>
  slot?: AcpRoleSlotId | null
}

export interface FormattedDiagnosticAcpEvent {
  line: string
  hintSlot: AcpRoleSlotId | null
  sessionId: string | null
  isExtension: boolean
}

interface ParsedAcpExtensionNotification {
  method: string
  namespace: string
  action: string
  sessionId: string | null
  summary: string
  params: Record<string, unknown>
}

function toAcpSlotId(value?: string | null): AcpRoleSlotId | null {
  return value === "writer" || value === "reviewer" || value === "architect" ? value : null
}

const MAX_EXTENSION_SUMMARY_CHARS = 240

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function truncateSummary(raw: string): string {
  const cleaned = raw.replace(/\s+/g, " ").trim()
  if (cleaned.length <= MAX_EXTENSION_SUMMARY_CHARS) return cleaned
  return `${cleaned.slice(0, MAX_EXTENSION_SUMMARY_CHARS)}…`
}

function summarizeExtensionParams(params: Record<string, unknown>): string {
  for (const key of ["message", "detail", "status", "phase", "step"]) {
    const val = params[key]
    if (typeof val === "string" && val.trim()) {
      return truncateSummary(val)
    }
    if (typeof val === "number" || typeof val === "boolean") {
      return `${key}=${String(val)}`
    }
  }
  const restEntries = Object.entries(params).filter(([k]) => k !== "sessionId")
  if (restEntries.length === 0) return ""
  try {
    return truncateSummary(JSON.stringify(Object.fromEntries(restEntries)))
  } catch (err) {
    logger.warn("antigravity-acp", "extension notification params serialization failed", {
      error: toErrorMessage(err),
    })
    return ""
  }
}

/**
 * 解析 ACP `session/*` 扩展通知事件（排除标准 `session/update`）。
 */
function parseAcpExtensionNotification(evt: {
  method: string
  params?: unknown
}): ParsedAcpExtensionNotification | null {
  const method = typeof evt.method === "string" ? evt.method.trim() : ""
  if (!method.startsWith("session/") || method === "session/update") {
    return null
  }
  const action = method.slice("session/".length).trim()
  if (!action) return null
  const params = asRecord(evt.params) ?? {}
  const sessionId =
    typeof params.sessionId === "string" && params.sessionId.trim()
      ? params.sessionId.trim()
      : null
  return {
    method,
    namespace: "session",
    action,
    sessionId,
    summary: summarizeExtensionParams(params),
    params,
  }
}

/**
 * 判断 `permission_resolved` 事件是否由 Fail-Closed 权限超时触发。
 */
export function isPermissionTimeoutResolved(evt: {
  kind: string
  timedOut?: boolean
  reason?: string | null
}): boolean {
  return (
    evt.kind === "permission_resolved" &&
    (evt.timedOut === true || evt.reason === "permission_timeout")
  )
}

/**
 * 将已解析的 ACP 扩展通知格式化为单行诊断日志。
 */
function formatAcpExtensionNotificationLog(
  parsed: ParsedAcpExtensionNotification,
): string {
  return parsed.summary
    ? `[extension:${parsed.method}] ${parsed.summary}`
    : `[extension:${parsed.method}]`
}

/**
 * 将 `stderr` / `protocol_warning` / `extension_notification` 格式化为带路由元数据的诊断事件。
 */
export function formatDiagnosticAcpEvent(
  evt: Extract<
    AcpEventPayload,
    { kind: "stderr" | "protocol_warning" | "extension_notification" }
  >,
): FormattedDiagnosticAcpEvent | null {
  if (evt.kind === "stderr") {
    const cleaned = evt.message.replace(/\r?\n$/, "")
    if (!cleaned.trim()) return null
    return {
      line: cleaned,
      hintSlot: toAcpSlotId(evt.slot),
      sessionId: null,
      isExtension: false,
    }
  }
  if (evt.kind === "protocol_warning") {
    const preview = evt.preview?.trim()
    const previewSuffix = preview ? ` | preview: ${preview}` : ""
    return {
      line: `[protocol_warning:${evt.code}] ${evt.message} (${evt.bytes}/${evt.limitBytes} bytes)${previewSuffix}`,
      hintSlot: null,
      sessionId: null,
      isExtension: false,
    }
  }
  const parsed = parseAcpExtensionNotification(evt)
  if (!parsed) return null
  return {
    line: formatAcpExtensionNotificationLog(parsed),
    hintSlot: toAcpSlotId(evt.slot),
    sessionId: parsed.sessionId,
    isExtension: true,
  }
}
