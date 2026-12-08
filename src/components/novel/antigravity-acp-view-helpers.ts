// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

import i18n from "@/i18n"
import type { AcpPendingPermission, LocalMcpStaleReason } from "@/lib/antigravity-acp-client"
import { parseChapterOrdinal } from "@/lib/novel"

export const ACP_CONTEXT_MAX_CHARS = 16000
export const NEAR_BOTTOM_THRESHOLD_PX = 48
export const RAW_INPUT_PREVIEW_MAX_CHARS = 1000

export interface DetectResult {
  installed: boolean
  version: string | null
  path: string | null
  error: string | null
  acp_supported?: boolean
}

export interface LocalMcpStatus {
  running: boolean
  port: number | null
  tool_count: number
  scope: "read" | "settings" | "project"
  endpoint: string
}

/**
 * Truncate text to at most `maxChars` UTF-16 code units without ever splitting
 * a surrogate pair (e.g. emoji or CJK Extension B characters).
 */
export function truncateSurrogateSafe(
  text: string,
  maxChars = ACP_CONTEXT_MAX_CHARS,
): { text: string; truncated: boolean } {
  if (maxChars <= 0) {
    return { text: "", truncated: text.length > 0 }
  }
  if (text.length <= maxChars) {
    return { text, truncated: false }
  }
  let cut = maxChars
  const lastCodeUnit = text.charCodeAt(cut - 1)
  if (lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff) {
    const nextCodeUnit = text.charCodeAt(cut)
    if (nextCodeUnit >= 0xdc00 && nextCodeUnit <= 0xdfff) {
      cut -= 1
    }
  }
  return { text: text.slice(0, cut), truncated: true }
}

export function isValidLocalMcpStatus(raw: unknown): raw is LocalMcpStatus {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false
  const rec = raw as Record<string, unknown>
  return (
    typeof rec.running === "boolean" &&
    typeof rec.tool_count === "number" &&
    (rec.scope === "read" || rec.scope === "settings" || rec.scope === "project")
  )
}

export function redactBearerInPreview(text: string): string {
  return text.replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [REDACTED]")
}

export function extractPermissionRawInput(perm: AcpPendingPermission): string | null {
  if (typeof perm.rawInputSummary === "string" && perm.rawInputSummary.trim()) {
    return redactBearerInPreview(perm.rawInputSummary.trim())
  }
  if (!perm.rawParams || typeof perm.rawParams !== "object" || Array.isArray(perm.rawParams)) {
    return null
  }
  const params = perm.rawParams as Record<string, unknown>
  const toolCall =
    params.toolCall && typeof params.toolCall === "object" && !Array.isArray(params.toolCall)
      ? (params.toolCall as Record<string, unknown>)
      : null
  const candidate =
    toolCall?.rawInput ??
    params.rawInput ??
    params.input ??
    params.arguments ??
    null
  if (candidate === null || candidate === undefined) return null
  try {
    const serialized =
      typeof candidate === "string" ? candidate : JSON.stringify(candidate, null, 2)
    if (!serialized.trim()) return null
    const redacted = redactBearerInPreview(serialized)
    const { text, truncated } = truncateSurrogateSafe(redacted, RAW_INPUT_PREVIEW_MAX_CHARS)
    return truncated ? `${text}…` : text
  } catch {
    return null
  }
}

export function inferDraftChapterName(
  text: string,
  fallbackNextChapter: number,
  formatDefaultChapter: (chapter: number) => string = (chapter) =>
    i18n.t("dashboard.section.chapterOrdinal", { chapter }),
): string {
  const firstLines = text.split(/\r?\n/).slice(0, 8)
  for (const rawLine of firstLines) {
    const line = rawLine.replace(/^#+\s*/, "").trim()
    if (!line) continue
    const zhOrdinal = parseChapterOrdinal(line)
    if (zhOrdinal !== null && zhOrdinal > 0) {
      return formatDefaultChapter(zhOrdinal)
    }
    const enMatch = line.match(/^chapter\s+0*(\d+)\b/i)
    if (enMatch?.[1]) {
      const enOrdinal = Number.parseInt(enMatch[1], 10)
      if (Number.isSafeInteger(enOrdinal) && enOrdinal > 0) {
        return formatDefaultChapter(enOrdinal)
      }
    }
  }
  return formatDefaultChapter(fallbackNextChapter)
}

export const CANONICAL_STALE_REASONS: ReadonlySet<LocalMcpStaleReason> = new Set([
  "mcp_server_stopped",
  "token_rotated",
  "port_changed",
  "scope_changed",
  "server_restarted",
])

export function resolveStaleReasonI18nKey(reason: LocalMcpStaleReason | null | undefined): string {
  if (reason && CANONICAL_STALE_REASONS.has(reason)) {
    return `antigravityAcp.mcpStrip.staleReasons.${reason}`
  }
  return "antigravityAcp.mcpStrip.staleReasons.unknown"
}
