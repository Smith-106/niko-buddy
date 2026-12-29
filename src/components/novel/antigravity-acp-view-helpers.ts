// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

import i18n from "@/i18n"
import type { McpScope, McpSession } from "@/commands/mcp-server"
import type { AcpPendingPermission, LocalMcpStaleReason } from "@/lib/antigravity-acp-client"
import { parseChapterOrdinal } from "@/lib/novel/chapter"
import { resolveCanonicalView } from "@/lib/canonical-view"
import { isValidStewardView } from "@/lib/novel/control-plane"
import { logger, toErrorMessage } from "@/lib/utils"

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
  scope: McpScope
  endpoint: string
  sessions?: McpSession[]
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

const VALID_LOCAL_MCP_SCOPES: ReadonlySet<string> = new Set([
  "read",
  "settings",
  "project",
  "auto",
  "full",
])

export function isValidLocalMcpStatus(raw: unknown): raw is LocalMcpStatus {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false
  const rec = raw as Record<string, unknown>
  return (
    typeof rec.running === "boolean" &&
    typeof rec.tool_count === "number" &&
    typeof rec.scope === "string" &&
    VALID_LOCAL_MCP_SCOPES.has(rec.scope)
  )
}

export function redactBearerInPreview(text: string): string {
  return text
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [REDACTED]")
    .replace(/\b((?:Proxy-)?Authorization["']?\s*[:=]\s*["']?)Basic\s+[A-Za-z0-9._~+/=-]{6,}/gi, "$1Basic [REDACTED]")
    .replace(/\b(x-api-key["']?\s*[:=]\s*["']?)[A-Za-z0-9._~+/=-]{6,}/gi, "$1[REDACTED]")
    .replace(/\b(?:sk-ant-[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9_-]{8,}|AIza[0-9A-Za-z_-]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|ya29\.[A-Za-z0-9._-]{12,})\b/g, "[REDACTED]")
    .replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s@"'`]+)@/gi, "$1***@")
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
  } catch (err) {
    logger.warn("AntigravityAcpViewHelpers", "extractPermissionRawInput serialization failed", {
      error: toErrorMessage(err),
    })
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

const CANONICAL_STALE_REASONS: ReadonlySet<LocalMcpStaleReason> = new Set([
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

export type StewardToolDomain =
  | "planning"
  | "world"
  | "character"
  | "review"
  | "creative"
  | "ops"
  | "ui"

export interface StewardToolClassification {
  domain: StewardToolDomain
  canonicalName: string
  isWrite: boolean
  isNavigate: boolean
  isExport: boolean
}

export interface StewardReceiptItem {
  id: string
  source: "navigate" | "tool"
  domain: StewardToolDomain
  toolName: string
  action?: "open_view" | "open_file"
  view?: string
  filePath?: string
  timestamp: number
}

const STEWARD_TOOL_CATALOG: Readonly<
  Record<string, { domain: StewardToolDomain; isWrite: boolean }>
> = {
  // Phase 3 域参数化规范工具
  "planning.read": { domain: "planning", isWrite: false },
  "planning.upsert": { domain: "planning", isWrite: true },
  "world.read": { domain: "world", isWrite: false },
  "world.upsert": { domain: "world", isWrite: true },
  "character.read": { domain: "character", isWrite: false },
  "character.upsert": { domain: "character", isWrite: true },
  "review.audit_bundle": { domain: "review", isWrite: false },
  "review.analyze": { domain: "review", isWrite: false },
  "review.update_anti_ai_rule": { domain: "review", isWrite: true },
  "audit.read": { domain: "review", isWrite: false },
  "audit.resolve": { domain: "review", isWrite: true },
  "creative.book_analysis_read": { domain: "creative", isWrite: false },
  "creative.book_analysis_write": { domain: "creative", isWrite: true },
  "ops.read": { domain: "ops", isWrite: false },
  "ops.create_backup": { domain: "ops", isWrite: true },
  "ops.export_book": { domain: "ops", isWrite: true },
  "ui.navigate": { domain: "ui", isWrite: true },
  // 合并后旧名兼容识别（已物理删除的 20 幽灵工具已彻底剔除）
  "planning.list_scene_beats": { domain: "planning", isWrite: false },
  "planning.upsert_scene_beat": { domain: "planning", isWrite: true },
  "planning.list_storylines": { domain: "planning", isWrite: false },
  "planning.upsert_storyline": { domain: "planning", isWrite: true },
  "planning.list_chronicle": { domain: "planning", isWrite: false },
  "planning.upsert_chronicle": { domain: "planning", isWrite: true },
  "planning.inspect_state_ledger": { domain: "planning", isWrite: false },
  "planning.upsert_character_state": { domain: "planning", isWrite: true },
  "world.inspect": { domain: "world", isWrite: false },
  "world.upsert_section": { domain: "world", isWrite: true },
  "world.list_assets": { domain: "world", isWrite: false },
  "world.list_sources": { domain: "world", isWrite: false },
  "world.read_source": { domain: "world", isWrite: false },
  "character.list_auras": { domain: "character", isWrite: false },
  "character.get_aura": { domain: "character", isWrite: false },
  "character.inspect_states": { domain: "character", isWrite: false },
  "character.upsert_aura": { domain: "character", isWrite: true },
  "character.set_aura_binding": { domain: "character", isWrite: true },
  "review.analyze_impact": { domain: "review", isWrite: false },
  "review.follow_up_queue": { domain: "review", isWrite: false },
  "review.memory_lint": { domain: "review", isWrite: false },
  "review.list_anti_ai_rules": { domain: "review", isWrite: false },
  "creative.list_book_analyses": { domain: "creative", isWrite: false },
  "creative.inspect_book_analysis": { domain: "creative", isWrite: false },
  "ops.workbench_overview": { domain: "ops", isWrite: false },
  "ops.export_readiness": { domain: "ops", isWrite: false },
  "ops.diagnostics": { domain: "ops", isWrite: false },
  "ops.list_backups": { domain: "ops", isWrite: false },
  "ui.list_views": { domain: "ui", isWrite: false },
}

const STEWARD_TOOL_NAME_RE =
  /(?:^|[\s/:([「"'`-])(?:mcp__[a-z0-9_-]+?__|mcp_[a-z0-9_-]+?_)?((?:planning|world|character|review|audit|creative|ops|ui)[._][a-z][a-z0-9_]*)(?=$|[\s,:;)）\]」"'`！。；])/i

/**
 * 识别 ACP 工具调用标题（及可选 rawInput 兜底）是否对应 7 大工作室总管家 MCP 工具，并返回规范域与读写分类。
 */
export function classifyStewardToolCall(
  title: string,
  rawInput?: string | null,
): StewardToolClassification | null {
  const candidates = [title, rawInput ?? ""]
  for (const candidate of candidates) {
    const trimmed = candidate.trim()
    if (!trimmed) continue
    const match = trimmed.match(STEWARD_TOOL_NAME_RE)
    if (!match?.[1]) continue
    const rawName = match[1].toLowerCase()
    const dotIdx = rawName.indexOf(".")
    const canonicalName = dotIdx >= 0 ? rawName : rawName.replace("_", ".")
    const entry = STEWARD_TOOL_CATALOG[canonicalName]
    if (!entry) continue
    return {
      domain: entry.domain,
      canonicalName,
      isWrite: entry.isWrite,
      isNavigate: canonicalName === "ui.navigate",
      isExport: canonicalName === "ops.export_book",
    }
  }
  return null
}

export function resolveStewardDomainI18nKey(domain: StewardToolDomain): string {
  return `antigravityAcp.steward.domains.${domain}`
}

function normalizeSafeStewardRelativePath(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) return null
  const normalized = trimmed.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "")
  if (
    !normalized ||
    normalized.startsWith("/") ||
    normalized.endsWith("/") ||
    normalized.includes(":")
  ) {
    return null
  }
  const segments = normalized.split("/")
  if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) {
    return null
  }
  return normalized
}

function resolveStewardNavigateView(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  if (isValidStewardView(trimmed)) return trimmed
  return resolveCanonicalView(trimmed)?.view
}

/**
 * 严格校验 `niko-buddy:steward-navigate` 自定义事件载荷，拒绝伪造或非法字段。
 */
export function parseStewardNavigateEventDetail(detail: unknown): StewardReceiptItem | null {
  if (!detail || typeof detail !== "object" || Array.isArray(detail)) return null
  const rec = detail as Record<string, unknown>
  const action = rec.action
  if (action !== "open_view" && action !== "open_file") return null
  const timestamp =
    typeof rec.timestamp === "number" && Number.isFinite(rec.timestamp)
      ? rec.timestamp
      : Date.now()
  if (action === "open_view") {
    const resolvedView = resolveStewardNavigateView(rec.view)
    if (!resolvedView) return null
    return {
      id: `nav-open_view-${resolvedView}-${timestamp}`,
      source: "navigate",
      domain: "ui",
      toolName: "ui.navigate",
      action,
      view: resolvedView,
      timestamp,
    }
  }
  const safeFilePath =
    typeof rec.filePath === "string" ? normalizeSafeStewardRelativePath(rec.filePath) : null
  if (!safeFilePath) return null
  return {
    id: `nav-open_file-${safeFilePath}-${timestamp}`,
    source: "navigate",
    domain: "ui",
    toolName: "ui.navigate",
    action,
    filePath: safeFilePath,
    timestamp,
  }
}

/**
 * 从 ACP transcript 中提取最近 N 条已完成的总管家写/导出/导航工具调用（同时匹配 title 与 rawInput），供多条回执队列展示。
 */
export function extractRecentCompletedStewardActions(
  transcript: ReadonlyArray<{
    id: string
    tools?: ReadonlyArray<{ id: string; title: string; status: string; rawInput?: string | null }>
  }>,
  limit = 6,
): StewardReceiptItem[] {
  const results: StewardReceiptItem[] = []
  const seenIds = new Set<string>()
  for (let i = transcript.length - 1; i >= 0 && results.length < limit; i -= 1) {
    const tools = transcript[i]?.tools
    if (!tools || tools.length === 0) continue
    for (let j = tools.length - 1; j >= 0 && results.length < limit; j -= 1) {
      const tool = tools[j]!
      if (tool.status.toLowerCase() !== "completed") continue
      const cls = classifyStewardToolCall(tool.title, tool.rawInput)
      if (!cls || !cls.isWrite) continue
      const id = `tool-${transcript[i]!.id}-${tool.id}-${cls.canonicalName}`
      if (seenIds.has(id)) continue
      seenIds.add(id)
      results.push({
        id,
        source: "tool",
        domain: cls.domain,
        toolName: cls.canonicalName,
        timestamp: 0,
      })
    }
  }
  return results
}

/**
 * 从 ACP transcript 中提取最近一次已完成的总管家写/导出/导航工具调用，供回执条展示。
 */
export function extractLatestCompletedStewardAction(
  transcript: ReadonlyArray<{
    id: string
    tools?: ReadonlyArray<{ id: string; title: string; status: string; rawInput?: string | null }>
  }>,
): StewardReceiptItem | null {
  return extractRecentCompletedStewardActions(transcript, 1)[0] ?? null
}
