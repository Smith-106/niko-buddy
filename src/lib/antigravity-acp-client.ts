/**
 * Official Google Antigravity Agent Client Protocol (ACP v1) frontend client.
 *
 * Talks strictly to Rust `commands/antigravity_acp.rs`, which spawns unmodified
 * `agy acp` over stdio JSON-RPC with honest clientInfo (`niko-buddy`), manual
 * user permission approval, and zero OAuth extraction.
 *
 * @license MIT © Niko Buddy
 */

import {
  invokeTyped,
  type AcpPendingPermission as GeneratedAcpPendingPermission,
  type AcpPromptResult as GeneratedAcpPromptResult,
  type AcpSessionResult as GeneratedAcpSessionResult,
  type AcpSlotStatusSnapshot as GeneratedAcpSlotStatusSnapshot,
  type AcpStatusSnapshot as GeneratedAcpStatusSnapshot,
  type WriterPluginStatus as GeneratedWriterPluginStatus,
  type WriterPluginSyncResult as GeneratedWriterPluginSyncResult,
} from "@/lib/tauri-ipc-contracts.generated"
import { listen, type UnlistenFn } from "@tauri-apps/api/event"
import {
  ensureCloudAiConsentForProvider,
  needsCloudAiConsentCheckForProvider,
} from "@/lib/privacy-consent"
import { logger, toErrorMessage } from "@/lib/utils"
import type { AcpExtensionNotificationEvent } from "./antigravity-acp-extension-events"
import {
  extractToolCallDiff,
  parseAcpUsageUpdate,
  type AcpPromptFileContext,
  type AcpPromptImageAttachment,
  type AcpToolCallDiff,
} from "./antigravity-acp-allround-client"
export type {
  AcpNativeEcosystemInfo,
  AcpNativeMcpServer,
  AcpNativePlugin,
  AcpPromptFileContext,
  AcpPromptImageAttachment,
  AcpRemoteSessionSummary,
  AcpToolCallDiff,
} from "./antigravity-acp-allround-client"
export {
  BUNDLED_WRITER_PLUGIN_VERSION,
  detectWriterPluginVersionDrift,
  type WriterPluginVersionDriftReport,
} from "./workspace-health-probes"

export const ANTIGRAVITY_ACP_EVENT_TOPIC = "antigravity-acp:event"

export const MCP_TOOL_PROFILES = [
  "writer-sub",
  "reviewer",
  "architect",
  "full-legacy",
] as const
export type McpToolProfile = (typeof MCP_TOOL_PROFILES)[number]

export const ACP_ROLE_SLOTS = ["writer", "reviewer", "architect"] as const
export type AcpRoleSlotId = (typeof ACP_ROLE_SLOTS)[number]

export function isAcpRoleSlotId(value: unknown): value is AcpRoleSlotId {
  return typeof value === "string" && (ACP_ROLE_SLOTS as readonly string[]).includes(value)
}

export type WriterPluginProjectState = "synced" | "needs_update" | "not_synced"

export interface WriterPluginStatus {
  pluginName: string
  pluginVersion: string
  declarativeOnly: boolean
  skillCount: number
  agentCount: number
  isolatedPluginPath: string
  isolatedPluginUpToDate: boolean
  projectPath: string | null
  projectState: WriterPluginProjectState
  projectVersion: string | null
  projectHasClaudeMd: boolean
  globalInstalled: boolean
  globalEnabled: boolean
  globalUpToDate: boolean
  globalPath: string | null
  parentCodeRepoWarning: string | null
}

export interface WriterPluginSyncResult {
  ok: boolean
  pluginName: string
  pluginVersion: string
  projectPath: string
  includeClaudeMd: boolean
  writtenFiles: string[]
  unchangedFiles: string[]
  agentsMdPreservedUserContent: boolean
  parentCodeRepoWarning: string | null
  status: WriterPluginStatus
}

export interface WriterPluginGlobalResult {
  ok: boolean
  pluginName: string
  pluginVersion: string
  installPath: string
  enabled: boolean
  disabled: boolean
  writtenFiles: string[]
  unchangedFiles: string[]
  enableCommand: string
  disableCommand: string
}

export interface AcpAuthMethod {
  id: string
  name: string
  description?: string | null
}

export interface AcpPermissionOption {
  optionId: string
  name: string
  kind?: string | null
}

export interface AcpPendingPermission {
  requestId: string
  sessionId: string
  slot?: AcpRoleSlotId | null
  title: string
  options: AcpPermissionOption[]
  rawParams?: unknown
  toolKind?: string | null
  locations?: string[]
  rawInputSummary?: string | null
}

export type LocalMcpStaleReason =
  | "mcp_server_stopped"
  | "token_rotated"
  | "port_changed"
  | "scope_changed"
  | "server_restarted"

export interface AcpSlotStatusSnapshot {
  slot: AcpRoleSlotId
  sessionId: string
  cwd: string
  configOptions: unknown[]
  pendingPermissions: AcpPendingPermission[]
  attachedLocalMcp: boolean
  localMcpScope?: string | null
  effectiveMcpScope?: string | null
  localMcpProfile?: McpToolProfile | null
  readOnly: boolean
  inFlightPrompt: boolean
  localMcpStale?: boolean
  localMcpStaleReason?: LocalMcpStaleReason | null
  parentCodeRepoWarning?: string | null
  currentMode?: string | null
  additionalDirs?: string[]
}

export interface AcpResumableSlotInfo {
  slot: AcpRoleSlotId
  sessionId: string
  cwd: string
  attachLocalMcp: boolean
  mcpProfile?: McpToolProfile | null
}

export interface AcpStatusSnapshot {
  connected: boolean
  binaryPath: string | null
  agentName: string | null
  agentVersion: string | null
  protocolVersion: number | null
  authMethods: AcpAuthMethod[]
  activeSlot?: AcpRoleSlotId
  slots?: Partial<Record<AcpRoleSlotId, AcpSlotStatusSnapshot>>
  resumableSlots?: Partial<Record<AcpRoleSlotId, AcpResumableSlotInfo>>
  activeSessionId: string | null
  cwd: string | null
  configOptions: unknown[]
  pendingPermissions: AcpPendingPermission[]
  httpMcpEnabled: boolean
  attachedLocalMcp?: boolean
  localMcpScope?: string | null
  localMcpProfile?: McpToolProfile | null
  inFlightPrompt?: boolean
  supportsHttpMcp?: boolean
  supportsLoadSession?: boolean
  supportsImagePrompt?: boolean
  supportsListSessions?: boolean
  supportsForkSession?: boolean
  supportsAdditionalDirectories?: boolean
  additionalDirs?: string[]
  selectedAgent?: string | null
  sandbox?: boolean
  currentMode?: string | null
  localMcpStale?: boolean
  localMcpStaleReason?: LocalMcpStaleReason | null
  parentCodeRepoWarning?: string | null
}

export interface AcpExtraMcpServerSpec {
  name: string
  /** 对应「设置 → MCP」中的原始服务 ID，用于 Rust 侧安全检索 OS 凭据库 Bearer Token。 */
  serverId?: string
  transport: "http" | "sse" | "stdio"
  url?: string
  command?: string
  args?: string[]
  env?: Record<string, string>
  readOnly?: boolean
}

export interface AcpSessionResult {
  slot?: AcpRoleSlotId
  sessionId: string
  cwd: string
  configOptions: unknown[]
  attachedLocalMcp: boolean
  rawResult: unknown
  localMcpScope?: string | null
  effectiveMcpScope?: string | null
  localMcpProfile?: McpToolProfile | null
  localMcpSkipReason?: "http_mcp_disabled" | "agent_unsupported" | "mcp_server_not_running" | null
  readOnly?: boolean
  parentCodeRepoWarning?: string | null
  attachedExtraMcpNames?: string[]
  currentMode?: string | null
  additionalDirs?: string[]
}

export interface AcpPromptResult {
  stopReason?: string | null
  usage?: Record<string, unknown> | null
  rawResult?: unknown
}

export interface AcpUsageStats {
  inputTokens: number
  outputTokens: number
  cachedTokens?: number
  thoughtTokens?: number
  totalTokens: number
}

export interface AcpPlanEntry {
  content: string
  status: string
  priority?: string | null
}

export interface AcpAvailableCommand {
  name: string
  description?: string | null
}

export type AcpContextAttachMode = "none" | "selected_file" | "latest_draft"

export interface AcpConfigChoice {
  value: string
  name: string
  description?: string
}

export interface AcpConfigOption {
  id: string
  name: string
  category?: string
  currentValue: string
  options: AcpConfigChoice[]
}

export type AcpEventPayload =
  | { kind: "session_update"; params: Record<string, unknown>; slot?: AcpRoleSlotId | null }
  | { kind: "permission_request"; permission: AcpPendingPermission; slot?: AcpRoleSlotId | null }
  | {
      kind: "permission_resolved"
      requestId: string
      optionId: string | null
      sessionId?: string | null
      slot?: AcpRoleSlotId | null
      timedOut?: boolean
      reason?: string | null
    }
  | AcpExtensionNotificationEvent
  | { kind: "stderr"; message: string; slot?: AcpRoleSlotId | null }
  | {
      kind: "disconnected"
      reason: string
      slot?: AcpRoleSlotId | null
      resumableSessionId?: string | null
      cwd?: string | null
    }
  | {
      kind: "local_mcp_stale"
      slot?: AcpRoleSlotId | null
      sessionId?: string | null
      reason: LocalMcpStaleReason | string
      message?: string
    }
  | {
      kind: "protocol_warning"
      code: "oversized_stdout_line" | string
      bytes: number
      limitBytes: number
      preview: string
      message: string
    }

export type ParsedSessionUpdate =
  | { type: "agent_message_chunk"; text: string }
  | { type: "agent_thought_chunk"; text: string }
  | {
      type: "tool_call"
      toolCallId: string
      title: string | null
      status: string
      kind?: string | null
      rawInput?: string | null
      rawOutput?: string | null
      locations?: string[]
      diff?: AcpToolCallDiff
    }
  | { type: "config_option_update"; configOptions: AcpConfigOption[] }
  | { type: "plan"; entries: AcpPlanEntry[] }
  | { type: "current_mode_update"; modeId: string }
  | { type: "available_commands_update"; commands: AcpAvailableCommand[] }
  | { type: "usage_update"; used: number; size: number }
  | { type: "other"; sessionUpdate: string }

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string"
}

/** Runtime type guard for `WriterPluginStatus` (defends UI against legacy/partial mocks). */
export function isWriterPluginStatus(raw: unknown): raw is WriterPluginStatus {
  const rec = asRecord(raw)
  if (!rec) return false
  return (
    typeof rec.pluginName === "string" &&
    typeof rec.pluginVersion === "string" &&
    typeof rec.declarativeOnly === "boolean" &&
    typeof rec.skillCount === "number" &&
    Number.isFinite(rec.skillCount) &&
    typeof rec.agentCount === "number" &&
    Number.isFinite(rec.agentCount) &&
    typeof rec.isolatedPluginPath === "string" &&
    typeof rec.isolatedPluginUpToDate === "boolean" &&
    isNullableString(rec.projectPath) &&
    (rec.projectState === "synced" ||
      rec.projectState === "needs_update" ||
      rec.projectState === "not_synced") &&
    isNullableString(rec.projectVersion) &&
    typeof rec.projectHasClaudeMd === "boolean" &&
    typeof rec.globalInstalled === "boolean" &&
    typeof rec.globalEnabled === "boolean" &&
    typeof rec.globalUpToDate === "boolean" &&
    isNullableString(rec.globalPath) &&
    isNullableString(rec.parentCodeRepoWarning)
  )
}

function flattenConfigChoices(rawOptions: unknown): AcpConfigChoice[] {
  if (!Array.isArray(rawOptions)) return []
  const out: AcpConfigChoice[] = []
  for (const item of rawOptions) {
    const rec = asRecord(item)
    if (!rec) continue
    if (Array.isArray(rec.options)) {
      out.push(...flattenConfigChoices(rec.options))
      continue
    }
    const value = typeof rec.value === "string" ? rec.value : typeof rec.id === "string" ? rec.id : ""
    if (!value) continue
    const name = typeof rec.name === "string" && rec.name.trim() ? rec.name : value
    const description = typeof rec.description === "string" ? rec.description : undefined
    out.push({ value, name, description })
  }
  return out
}

/** Normalize ACP `configOptions` (model / thinking level selectors advertised by `agy acp`). */
export function parseAcpConfigOptions(raw: unknown[]): AcpConfigOption[] {
  const result: AcpConfigOption[] = []
  for (const item of raw) {
    const rec = asRecord(item)
    if (!rec) continue
    const id = typeof rec.id === "string" ? rec.id.trim() : ""
    if (!id) continue
    const name = typeof rec.name === "string" && rec.name.trim() ? rec.name : id
    const category = typeof rec.category === "string" ? rec.category : undefined
    const currentValue = typeof rec.currentValue === "string" ? rec.currentValue : ""
    const options = flattenConfigChoices(rec.options)
    if (options.length === 0) continue
    result.push({ id, name, category, currentValue, options })
  }
  return result
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") return content
  const rec = asRecord(content)
  if (rec) {
    if (typeof rec.text === "string") return rec.text
    if (typeof rec.content === "string") return rec.content
  }
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        const p = asRecord(part)
        return typeof p?.text === "string" ? p.text : ""
      })
      .join("")
  }
  return ""
}

const TOOL_PREVIEW_MAX_CHARS = 1200
const TOOL_LOCATIONS_MAX = 8
const PLAN_ENTRIES_MAX = 30
const AVAILABLE_COMMANDS_MAX = 40
const SECRET_BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{6,}\b/gi
const SECRET_KEY_RE = /\b(?:sk-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,})\b/g

function redactToolPreview(raw: string, maxChars = TOOL_PREVIEW_MAX_CHARS): string {
  const redacted = raw
    .replace(SECRET_BEARER_RE, "Bearer [REDACTED]")
    .replace(SECRET_KEY_RE, "[REDACTED]")
    .trim()
  if (redacted.length <= maxChars) return redacted
  return `${redacted.slice(0, maxChars)}…`
}

function summarizeToolPayload(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (typeof value === "string") {
    const cleaned = redactToolPreview(value)
    return cleaned || null
  }
  const textFromContent = extractTextFromContent(value)
  if (textFromContent.trim()) {
    return redactToolPreview(textFromContent)
  }
  try {
    const serialized = JSON.stringify(value)
    if (!serialized || serialized === "{}" || serialized === "[]") return null
    return redactToolPreview(serialized)
  } catch (err) {
    logger.warn("antigravity-acp", "summarizeToolPayload serialization failed", {
      error: toErrorMessage(err),
    })
    return null
  }
}

function extractToolLocations(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: string[] = []
  for (const item of raw) {
    if (out.length >= TOOL_LOCATIONS_MAX) break
    if (typeof item === "string" && item.trim()) {
      out.push(item.trim())
      continue
    }
    const rec = asRecord(item)
    if (!rec) continue
    const path =
      typeof rec.path === "string"
        ? rec.path.trim()
        : typeof rec.uri === "string"
          ? rec.uri.trim()
          : ""
    if (!path) continue
    const line =
      typeof rec.line === "number" && Number.isFinite(rec.line) && rec.line > 0
        ? `:${Math.floor(rec.line)}`
        : ""
    out.push(`${path}${line}`)
  }
  return out.length > 0 ? out : undefined
}

function readFiniteNonNegativeNumber(rec: Record<string, unknown>, keys: readonly string[]): number | null {
  for (const key of keys) {
    const val = rec[key]
    if (typeof val === "number" && Number.isFinite(val) && val >= 0) {
      return Math.floor(val)
    }
  }
  return null
}

/** Normalize ACP `session/prompt` `usage` telemetry across camelCase and snake_case variants. */
export function parseAcpUsage(raw: unknown): AcpUsageStats | null {
  const rec = asRecord(raw)
  if (!rec) return null
  const input = readFiniteNonNegativeNumber(rec, ["inputTokens", "input_tokens", "promptTokens", "prompt_tokens"])
  const output = readFiniteNonNegativeNumber(rec, [
    "outputTokens",
    "output_tokens",
    "completionTokens",
    "completion_tokens",
  ])
  const cached = readFiniteNonNegativeNumber(rec, [
    "cachedTokens",
    "cached_tokens",
    "cachedInputTokens",
    "cached_input_tokens",
    "cachedReadTokens",
    "cacheReadTokens",
    "cache_read_tokens",
    "cache_read_input_tokens",
  ])
  const thought = readFiniteNonNegativeNumber(rec, [
    "thoughtTokens",
    "thought_tokens",
    "thinkingTokens",
    "thinking_tokens",
  ])
  const total = readFiniteNonNegativeNumber(rec, ["totalTokens", "total_tokens"])
  if (input === null && output === null && total === null && cached === null && thought === null) {
    return null
  }
  const inputTokens = input ?? 0
  const outputTokens = output ?? 0
  const totalTokens = total ?? inputTokens + outputTokens
  return {
    inputTokens,
    outputTokens,
    ...(cached !== null && cached > 0 ? { cachedTokens: cached } : {}),
    ...(thought !== null && thought > 0 ? { thoughtTokens: thought } : {}),
    totalTokens,
  }
}

function parseAcpToolCallUpdate(update: Record<string, unknown>): ParsedSessionUpdate {
  const toolCallId =
    typeof update.toolCallId === "string" && update.toolCallId
      ? update.toolCallId
      : typeof update.id === "string"
        ? update.id
        : "tool"
  const title =
    typeof update.title === "string" && update.title.trim()
      ? update.title
      : typeof update.name === "string" && update.name.trim()
        ? update.name
        : null
  const status = typeof update.status === "string" ? update.status : "in_progress"
  const toolKind =
    typeof update.kind === "string" && update.kind.trim() ? update.kind.trim() : undefined
  const rawInput = summarizeToolPayload(update.rawInput) ?? undefined
  const rawOutput = summarizeToolPayload(update.rawOutput ?? update.content) ?? undefined
  const locations = extractToolLocations(update.locations)
  const diff = extractToolCallDiff(update)
  return {
    type: "tool_call",
    toolCallId,
    title,
    status,
    ...(toolKind !== undefined ? { kind: toolKind } : {}),
    ...(rawInput !== undefined ? { rawInput } : {}),
    ...(rawOutput !== undefined ? { rawOutput } : {}),
    ...(locations !== undefined ? { locations } : {}),
    ...(diff !== undefined ? { diff } : {}),
  }
}

function parseAcpPlanEntries(rawEntries: unknown[]): AcpPlanEntry[] {
  const entries: AcpPlanEntry[] = []
  for (const rawEntry of rawEntries) {
    if (entries.length >= PLAN_ENTRIES_MAX) break
    const rec = asRecord(rawEntry)
    const content = typeof rec?.content === "string" ? rec.content.trim() : ""
    if (!rec || !content) continue
    const status = typeof rec.status === "string" && rec.status.trim() ? rec.status.trim() : "pending"
    const priority = typeof rec.priority === "string" && rec.priority.trim() ? rec.priority.trim() : null
    entries.push({ content, status, priority })
  }
  return entries
}

function parseAcpAvailableCommands(rawCommands: unknown[]): AcpAvailableCommand[] {
  const commands: AcpAvailableCommand[] = []
  for (const rawCmd of rawCommands) {
    if (commands.length >= AVAILABLE_COMMANDS_MAX) break
    const rec = asRecord(rawCmd)
    const name = typeof rec?.name === "string" ? rec.name.trim() : ""
    if (!rec || !name) continue
    const description =
      typeof rec.description === "string" && rec.description.trim() ? rec.description.trim() : null
    commands.push({ name, description })
  }
  return commands
}

function parseAcpCurrentModeUpdate(update: Record<string, unknown>): ParsedSessionUpdate | null {
  const rawMode =
    typeof update.currentModeId === "string" && update.currentModeId.trim()
      ? update.currentModeId
      : typeof update.modeId === "string"
        ? update.modeId
        : ""
  const modeId = rawMode.trim()
  return modeId ? { type: "current_mode_update", modeId } : null
}

/** Parse one ACP `session/update` notification payload into a normalized UI event. */
export function parseAcpSessionUpdate(params: Record<string, unknown>): ParsedSessionUpdate | null {
  const update = asRecord(params.update)
  if (!update) return null
  const kind =
    typeof update.sessionUpdate === "string"
      ? update.sessionUpdate
      : typeof update.type === "string"
        ? update.type
        : ""
  if (!kind) return null

  if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
    const text = extractTextFromContent(update.content ?? update.text)
    return text ? { type: kind, text } : null
  }
  if (kind === "tool_call" || kind === "tool_call_update") {
    return parseAcpToolCallUpdate(update)
  }
  if (kind === "config_option_update" && Array.isArray(update.configOptions)) {
    return { type: "config_option_update", configOptions: parseAcpConfigOptions(update.configOptions) }
  }
  if (kind === "plan" && Array.isArray(update.entries)) {
    return { type: "plan", entries: parseAcpPlanEntries(update.entries) }
  }
  if (kind === "current_mode_update") {
    return parseAcpCurrentModeUpdate(update)
  }
  if (kind === "available_commands_update" && Array.isArray(update.availableCommands)) {
    return { type: "available_commands_update", commands: parseAcpAvailableCommands(update.availableCommands) }
  }
  if (kind === "usage_update") {
    return parseAcpUsageUpdate(update)
  }
  return { type: "other", sessionUpdate: kind }
}

const EXPLICIT_AUTH_REQUIRED_RE =
  /\b(?:authentication\s+required|auth\s+required|unauthenticated|not\s+authenticated|login\s+required|sign\s+in\s+required|please\s+authenticate)\b/i

const NON_AUTH_ACP_ERROR_CODE_RE = /(?:^|[^\d-])(?:-3209[6-9]|-3260[12]|-320001)(?!\d)/

const ACP_32000_ERROR_CODE_RE = /(?:^|[^\d-])-32000(?!\d)/

const EXPLICIT_NON_AUTH_CAUSE_RE =
  /\b(?:rate\s*limit(?:ed)?|too\s+many\s+requests|quota\s+exceeded|invalid\s+workspace|workspace\s+(?:not\s+found|invalid)|timed?\s*out|timeout|cancell?ed|busy|in[- ]?flight|already\s+running|invalid\s+params?|method\s+not\s+found|session\s+not\s+found|permission\s+(?:denied|rejected)|disconnected|connection\s+refused|network\s+error|context\s+length|model\s+(?:not\s+found|unavailable))\b/i

/**
 * Detect standard ACP `-32000 Authentication required` errors while rejecting
 * non-auth error codes (`-32096`..`-32099`, `-32601`, `-32602`, `-320001`) and
 * `-32000` errors with explicit non-auth causes (e.g. rate limit, timeout, busy).
 */
export function isAcpAuthRequiredError(message: string): boolean {
  const trimmed = message.trim()
  if (!trimmed) return false
  if (NON_AUTH_ACP_ERROR_CODE_RE.test(trimmed)) return false
  if (EXPLICIT_AUTH_REQUIRED_RE.test(trimmed)) return true
  if (ACP_32000_ERROR_CODE_RE.test(trimmed)) {
    return !EXPLICIT_NON_AUTH_CAUSE_RE.test(trimmed)
  }
  return false
}

function normalizeAcpSlotId(value: string | null | undefined): AcpRoleSlotId | undefined {
  return isAcpRoleSlotId(value) ? value : undefined
}

function normalizeMcpProfile(value: string | null | undefined): McpToolProfile | null {
  return typeof value === "string" && (MCP_TOOL_PROFILES as readonly string[]).includes(value)
    ? (value as McpToolProfile)
    : null
}

function normalizeLocalMcpStaleReason(value: string | null | undefined): LocalMcpStaleReason | null {
  switch (value) {
    case "mcp_server_stopped":
    case "token_rotated":
    case "port_changed":
    case "scope_changed":
    case "server_restarted":
      return value
    default:
      return null
  }
}

function normalizeLocalMcpSkipReason(
  value: string | null | undefined,
): AcpSessionResult["localMcpSkipReason"] {
  switch (value) {
    case "http_mcp_disabled":
    case "agent_unsupported":
    case "mcp_server_not_running":
      return value
    default:
      return null
  }
}

function normalizePendingPermission(raw: GeneratedAcpPendingPermission): AcpPendingPermission {
  const { slot, ...rest } = raw
  return {
    ...rest,
    ...(slot !== undefined ? { slot: normalizeAcpSlotId(slot) ?? null } : {}),
  }
}

type GeneratedResumableSlotEntry = NonNullable<
  GeneratedAcpStatusSnapshot["resumableSlots"]
>[string]

function normalizeSlotSnapshot(raw: GeneratedAcpSlotStatusSnapshot): AcpSlotStatusSnapshot {
  return {
    ...raw,
    slot: normalizeAcpSlotId(raw.slot) ?? "writer",
    pendingPermissions: (raw.pendingPermissions ?? []).map(normalizePendingPermission),
    localMcpProfile: normalizeMcpProfile(raw.localMcpProfile),
    localMcpStaleReason: normalizeLocalMcpStaleReason(raw.localMcpStaleReason),
  }
}

function normalizeResumableSlot(raw: GeneratedResumableSlotEntry): AcpResumableSlotInfo {
  return {
    ...raw,
    slot: normalizeAcpSlotId(raw.slot) ?? "writer",
    mcpProfile: normalizeMcpProfile(raw.mcpProfile),
  }
}

function normalizeAcpStatusSnapshot(raw: GeneratedAcpStatusSnapshot): AcpStatusSnapshot {
  if (!raw || typeof raw !== "object") {
    return raw as unknown as AcpStatusSnapshot
  }
  const {
    activeSlot,
    slots,
    resumableSlots,
    localMcpProfile,
    localMcpStaleReason,
    pendingPermissions,
    ...rest
  } = raw
  const out: AcpStatusSnapshot = {
    ...rest,
    pendingPermissions: (pendingPermissions ?? []).map(normalizePendingPermission),
  }
  if (activeSlot !== undefined) {
    out.activeSlot = normalizeAcpSlotId(activeSlot)
  }
  if (slots !== undefined) {
    const normalizedSlots: Partial<Record<AcpRoleSlotId, AcpSlotStatusSnapshot>> = {}
    for (const [k, v] of Object.entries(slots)) {
      const slotKey = normalizeAcpSlotId(k)
      if (slotKey && v) normalizedSlots[slotKey] = normalizeSlotSnapshot(v)
    }
    out.slots = normalizedSlots
  }
  if (resumableSlots !== undefined) {
    const normalizedResumable: Partial<Record<AcpRoleSlotId, AcpResumableSlotInfo>> = {}
    for (const [k, v] of Object.entries(resumableSlots)) {
      const slotKey = normalizeAcpSlotId(k)
      if (slotKey && v) normalizedResumable[slotKey] = normalizeResumableSlot(v)
    }
    out.resumableSlots = normalizedResumable
  }
  if (localMcpProfile !== undefined) {
    out.localMcpProfile = normalizeMcpProfile(localMcpProfile)
  }
  if (localMcpStaleReason !== undefined) {
    out.localMcpStaleReason = normalizeLocalMcpStaleReason(localMcpStaleReason)
  }
  return out
}

function normalizeAcpSessionResult(raw: GeneratedAcpSessionResult): AcpSessionResult {
  if (!raw || typeof raw !== "object") {
    return raw as unknown as AcpSessionResult
  }
  const { slot, localMcpProfile, localMcpSkipReason, ...rest } = raw
  const out: AcpSessionResult = {
    ...rest,
  }
  if (slot !== undefined) {
    out.slot = normalizeAcpSlotId(slot)
  }
  if (localMcpProfile !== undefined) {
    out.localMcpProfile = normalizeMcpProfile(localMcpProfile)
  }
  if (localMcpSkipReason !== undefined) {
    out.localMcpSkipReason = normalizeLocalMcpSkipReason(localMcpSkipReason)
  }
  return out
}

function normalizeWriterPluginProjectState(value: string): WriterPluginProjectState {
  if (value === "synced" || value === "needs_update" || value === "not_synced") {
    return value
  }
  return "not_synced"
}

function normalizeWriterPluginStatus(raw: GeneratedWriterPluginStatus): WriterPluginStatus {
  if (!raw || typeof raw !== "object") {
    return raw as unknown as WriterPluginStatus
  }
  return {
    ...raw,
    projectState: normalizeWriterPluginProjectState(raw.projectState),
  }
}

function normalizeWriterPluginSyncResult(
  raw: GeneratedWriterPluginSyncResult,
): WriterPluginSyncResult {
  if (!raw || typeof raw !== "object") {
    return raw as unknown as WriterPluginSyncResult
  }
  return {
    ...raw,
    status: normalizeWriterPluginStatus(raw.status),
  }
}

function normalizeAcpPromptResult(raw: GeneratedAcpPromptResult): AcpPromptResult {
  if (!raw || typeof raw !== "object") {
    return raw as unknown as AcpPromptResult
  }
  const usage =
    raw.usage && typeof raw.usage === "object" && !Array.isArray(raw.usage)
      ? (raw.usage as Record<string, unknown>)
      : null
  return {
    ...raw,
    usage,
  }
}

export async function getAntigravityAcpStatus(): Promise<AcpStatusSnapshot> {
  return normalizeAcpStatusSnapshot(await invokeTyped("antigravity_acp_status"))
}

export async function connectAntigravityAcp(options?: {
  cwd?: string | null
  enableHttpMcp?: boolean
  slot?: AcpRoleSlotId
  additionalDirs?: string[]
  agent?: string | null
  sandbox?: boolean
}): Promise<AcpStatusSnapshot> {
  await ensureCloudAiConsentForProvider("antigravity-acp")
  const payload = {
    cwd: options?.cwd ?? null,
    enableHttpMcp: options?.enableHttpMcp ?? false,
    ...(options?.slot !== undefined ? { slot: options.slot } : {}),
    ...(options?.additionalDirs?.length ? { additionalDirs: options.additionalDirs } : {}),
    ...(options?.agent?.trim() ? { agent: options.agent.trim() } : {}),
    ...(options?.sandbox ? { sandbox: true } : {}),
  }
  return normalizeAcpStatusSnapshot(await invokeTyped("antigravity_acp_connect", payload))
}

export async function disconnectAntigravityAcp(slot?: AcpRoleSlotId): Promise<void> {
  if (slot !== undefined) {
    await invokeTyped("antigravity_acp_disconnect", { slot })
    return
  }
  await invokeTyped("antigravity_acp_disconnect")
}

export async function authenticateAntigravityAcp(
  methodId: string,
  slot?: AcpRoleSlotId,
): Promise<unknown> {
  if (slot !== undefined) {
    return invokeTyped("antigravity_acp_authenticate", { methodId, slot })
  }
  return invokeTyped("antigravity_acp_authenticate", { methodId })
}

export async function createAntigravityAcpSession(
  cwd: string,
  attachLocalMcp = false,
  mcpProfile?: McpToolProfile | null,
  slot?: AcpRoleSlotId,
  allowFullLegacy?: boolean,
  extraMcpServers?: AcpExtraMcpServerSpec[],
  additionalDirs?: string[],
): Promise<AcpSessionResult> {
  await ensureCloudAiConsentForProvider("antigravity-acp")
  const payload = {
    cwd,
    attachLocalMcp,
    ...(mcpProfile !== undefined ? { mcpProfile } : {}),
    ...(slot !== undefined ? { slot } : {}),
    ...(allowFullLegacy === true ? { allowFullLegacy: true } : {}),
    ...(extraMcpServers?.length ? { extraMcpServers } : {}),
    ...(additionalDirs?.length ? { additionalDirs } : {}),
  }
  return normalizeAcpSessionResult(await invokeTyped("antigravity_acp_new_session", payload))
}

export async function loadAntigravityAcpSession(
  sessionId: string,
  cwd: string,
  attachLocalMcp = false,
  mcpProfile?: McpToolProfile | null,
  slot?: AcpRoleSlotId,
  allowFullLegacy?: boolean,
  extraMcpServers?: AcpExtraMcpServerSpec[],
  additionalDirs?: string[],
): Promise<AcpSessionResult> {
  await ensureCloudAiConsentForProvider("antigravity-acp")
  const payload = {
    sessionId,
    cwd,
    attachLocalMcp,
    ...(mcpProfile !== undefined ? { mcpProfile } : {}),
    ...(slot !== undefined ? { slot } : {}),
    ...(allowFullLegacy === true ? { allowFullLegacy: true } : {}),
    ...(extraMcpServers?.length ? { extraMcpServers } : {}),
    ...(additionalDirs?.length ? { additionalDirs } : {}),
  }
  return normalizeAcpSessionResult(await invokeTyped("antigravity_acp_load_session", payload))
}

export async function switchAntigravityAcpSlot(
  slot: AcpRoleSlotId,
): Promise<AcpStatusSnapshot> {
  return normalizeAcpStatusSnapshot(await invokeTyped("antigravity_acp_switch_slot", { slot }))
}

export async function getWriterPluginStatus(projectPath?: string | null): Promise<WriterPluginStatus> {
  return normalizeWriterPluginStatus(await invokeTyped("writer_plugin_status", { projectPath: projectPath ?? null }))
}

export async function syncProjectWriterPlugin(projectPath: string, includeClaudeMd?: boolean): Promise<WriterPluginSyncResult> {
  return normalizeWriterPluginSyncResult(
    await invokeTyped("writer_plugin_sync_project", { projectPath, includeClaudeMd: includeClaudeMd ?? null }),
  )
}

export async function installGlobalWriterPlugin(enable?: boolean): Promise<WriterPluginGlobalResult> {
  return invokeTyped("writer_plugin_install_global", { enable: enable ?? null })
}

export async function sendAntigravityAcpPrompt(params: {
  sessionId: string
  text: string
  contextTitle?: string | null
  contextText?: string | null
  extraContexts?: AcpPromptFileContext[]
  images?: AcpPromptImageAttachment[]
  slot?: AcpRoleSlotId
  permissionTimeoutSecs?: number | null
}): Promise<AcpPromptResult> {
  await ensureCloudAiConsentForProvider("antigravity-acp")
  const payload = {
    sessionId: params.sessionId,
    text: params.text,
    contextTitle: params.contextTitle ?? null,
    contextText: params.contextText ?? null,
    ...(params.extraContexts?.length ? { extraContexts: params.extraContexts } : {}),
    ...(params.images?.length ? { images: params.images } : {}),
    ...(params.slot !== undefined ? { slot: params.slot } : {}),
    ...(params.permissionTimeoutSecs !== undefined
      ? { permissionTimeoutSecs: params.permissionTimeoutSecs }
      : {}),
  }
  return normalizeAcpPromptResult(await invokeTyped("antigravity_acp_prompt", payload))
}

export async function cancelAntigravityAcpTurn(sessionId: string, slot?: AcpRoleSlotId): Promise<void> {
  await invokeTyped("antigravity_acp_cancel", slot !== undefined ? { sessionId, slot } : { sessionId })
}

export async function setAntigravityAcpConfigOption(
  sessionId: string,
  configId: string,
  value: string,
  slot?: AcpRoleSlotId,
): Promise<unknown> {
  return invokeTyped(
    "antigravity_acp_set_config_option",
    slot !== undefined ? { sessionId, configId, value, slot } : { sessionId, configId, value },
  )
}

export async function respondAntigravityAcpPermission(
  requestId: string,
  optionId: string | null,
  confirmHighRiskOverride?: boolean,
): Promise<void> {
  await invokeTyped(
    "antigravity_acp_respond_permission",
    confirmHighRiskOverride ? { requestId, optionId, confirmHighRiskOverride: true } : { requestId, optionId },
  )
}

export async function listenAntigravityAcpEvents(
  handler: (payload: AcpEventPayload) => void,
): Promise<UnlistenFn> {
  return listen<AcpEventPayload>("antigravity-acp:event", (event) => {
    if (event.payload) handler(event.payload)
  })
}

export const ANTIGRAVITY_SUBAGENT_ROLES = [
  "reviewer",
  "researcher",
  "architect",
  "brainstorm",
] as const
export type AntigravitySubagentRole = (typeof ANTIGRAVITY_SUBAGENT_ROLES)[number]

export const ANTIGRAVITY_SUBAGENT_EFFORTS = [
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const
export type AntigravitySubagentEffort = (typeof ANTIGRAVITY_SUBAGENT_EFFORTS)[number]

export interface AntigravitySubagentRunRequest {
  task: string
  role?: AntigravitySubagentRole | null
  workspacePath?: string | null
  contextExcerpt?: string | null
  model?: string | null
  effort?: AntigravitySubagentEffort | null
  sandbox?: boolean | null
  timeoutSecs?: number | null
  runId?: string | null
}

export interface AntigravitySubagentUsage {
  inputTokens: number | null
  outputTokens: number | null
  thinkingTokens: number | null
  cacheReadTokens: number | null
  totalTokens: number | null
}

export interface AntigravitySubagentResult {
  ok: boolean
  role: string
  sandbox: boolean
  workspacePath: string
  binaryPath: string
  status: string
  conversationId: string | null
  response: string
  error: string | null
  stderrSummary: string | null
  durationSeconds: number | null
  numTurns: number | null
  usage: AntigravitySubagentUsage | null
  exitCode: number | null
}

function createSubagentRunId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `subagent-${crypto.randomUUID()}`
  }
  return `subagent-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

/**
 * Cancel an active controlled `agy -p` subagent run by `runId` (internal abort helper).
 */
async function cancelAntigravitySubagent(runId: string): Promise<boolean> {
  const normalizedRunId = runId.trim()
  if (!normalizedRunId) return false
  return invokeTyped("antigravity_subagent_cancel", { runId: normalizedRunId })
}

function createSubagentAbortRace(
  signal: AbortSignal | undefined,
  effectiveRunId: string | null,
): { abortPromise: Promise<never> | null; cleanup: () => void } {
  if (!signal || !effectiveRunId) {
    return { abortPromise: null, cleanup: () => {} }
  }
  let onAbort: (() => void) | undefined
  const abortPromise = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      void cancelAntigravitySubagent(effectiveRunId).catch((err) => {
        logger.warn("antigravity-acp", "cancelAntigravitySubagent failed on abort", {
          runId: effectiveRunId,
          error: toErrorMessage(err),
        })
        return false
      })
      reject(new Error("操作已取消"))
    }
    signal.addEventListener("abort", onAbort, { once: true })
  })
  return {
    abortPromise,
    cleanup: () => {
      if (onAbort) signal.removeEventListener("abort", onAbort)
    },
  }
}

/**
 * Invoke the unmodified official `agy -p` harness as a bounded, sandboxed
 * tool/subagent under Google Antigravity Additional Terms §6 (2026-11-30).
 */
export async function runAntigravitySubagent(
  request: AntigravitySubagentRunRequest,
  options?: { signal?: AbortSignal },
): Promise<AntigravitySubagentResult> {
  const signal = options?.signal
  if (signal?.aborted) {
    throw new Error("操作已取消")
  }
  if (needsCloudAiConsentCheckForProvider("antigravity-subagent")) {
    await ensureCloudAiConsentForProvider("antigravity-subagent")
    if (signal?.aborted) {
      throw new Error("操作已取消")
    }
  }
  const explicitRunId = request.runId?.trim() || null
  const effectiveRunId = explicitRunId ?? (signal ? createSubagentRunId() : null)
  const { abortPromise, cleanup } = createSubagentAbortRace(signal, effectiveRunId)

  const invokePromise = invokeTyped("antigravity_subagent_run", {
    task: request.task,
    role: request.role ?? null,
    workspacePath: request.workspacePath ?? null,
    contextExcerpt: request.contextExcerpt ?? null,
    model: request.model ?? null,
    effort: request.effort ?? null,
    sandbox: request.sandbox ?? null,
    timeoutSecs: request.timeoutSecs ?? null,
    runId: effectiveRunId,
  })
  if (abortPromise) {
    // 防止中止先返回后底层 invoke 再 reject 时触发未捕获异常
    void invokePromise.catch((err) => {
      logger.warn("antigravity-acp", "subagent invoke rejected after abort race", {
        runId: effectiveRunId,
        error: toErrorMessage(err),
      })
    })
  }

  try {
    const result = abortPromise
      ? await Promise.race([invokePromise, abortPromise])
      : await invokePromise
    if (signal?.aborted) {
      throw new Error("操作已取消")
    }
    return result
  } finally {
    cleanup()
  }
}
