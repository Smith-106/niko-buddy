/**
 * Official Google Antigravity Agent Client Protocol (ACP v1) frontend client.
 *
 * Talks strictly to Rust `commands/antigravity_acp.rs`, which spawns unmodified
 * `agy acp` over stdio JSON-RPC with honest clientInfo (`niko-buddy`), manual
 * user permission approval, and zero OAuth extraction.
 *
 * @license MIT © Niko Buddy
 */

import { invoke } from "@tauri-apps/api/core"
import { listen, type UnlistenFn } from "@tauri-apps/api/event"
import { logger, toErrorMessage } from "@/lib/utils"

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
  localMcpStale?: boolean
  localMcpStaleReason?: LocalMcpStaleReason | null
  parentCodeRepoWarning?: string | null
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
}

export interface AcpPromptResult {
  stopReason?: string | null
  usage?: Record<string, unknown> | null
  rawResult?: unknown
}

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
    }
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
  | { type: "tool_call"; toolCallId: string; title: string | null; status: string }
  | { type: "config_option_update"; configOptions: AcpConfigOption[] }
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

  if (kind === "agent_message_chunk") {
    const text = extractTextFromContent(update.content ?? update.text)
    return text ? { type: "agent_message_chunk", text } : null
  }
  if (kind === "agent_thought_chunk") {
    const text = extractTextFromContent(update.content ?? update.text)
    return text ? { type: "agent_thought_chunk", text } : null
  }
  if (kind === "tool_call" || kind === "tool_call_update") {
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
    return { type: "tool_call", toolCallId, title, status }
  }
  if (kind === "config_option_update" && Array.isArray(update.configOptions)) {
    return {
      type: "config_option_update",
      configOptions: parseAcpConfigOptions(update.configOptions),
    }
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

export async function getAntigravityAcpStatus(): Promise<AcpStatusSnapshot> {
  return invoke<AcpStatusSnapshot>("antigravity_acp_status")
}

export async function connectAntigravityAcp(options?: {
  cwd?: string | null
  enableHttpMcp?: boolean
  slot?: AcpRoleSlotId
}): Promise<AcpStatusSnapshot> {
  const payload: {
    cwd: string | null
    enableHttpMcp: boolean
    slot?: AcpRoleSlotId
  } = {
    cwd: options?.cwd ?? null,
    enableHttpMcp: options?.enableHttpMcp ?? false,
  }
  if (options?.slot !== undefined) {
    payload.slot = options.slot
  }
  return invoke<AcpStatusSnapshot>("antigravity_acp_connect", payload)
}

export async function disconnectAntigravityAcp(slot?: AcpRoleSlotId): Promise<void> {
  if (slot !== undefined) {
    await invoke("antigravity_acp_disconnect", { slot })
    return
  }
  await invoke("antigravity_acp_disconnect")
}

export async function authenticateAntigravityAcp(
  methodId: string,
  slot?: AcpRoleSlotId,
): Promise<unknown> {
  if (slot !== undefined) {
    return invoke("antigravity_acp_authenticate", { methodId, slot })
  }
  return invoke("antigravity_acp_authenticate", { methodId })
}

export async function createAntigravityAcpSession(
  cwd: string,
  attachLocalMcp = false,
  mcpProfile?: McpToolProfile | null,
  slot?: AcpRoleSlotId,
  allowFullLegacy?: boolean,
): Promise<AcpSessionResult> {
  const payload: {
    cwd: string
    attachLocalMcp: boolean
    mcpProfile?: McpToolProfile | null
    slot?: AcpRoleSlotId
    allowFullLegacy?: boolean
  } = { cwd, attachLocalMcp }
  if (mcpProfile !== undefined) {
    payload.mcpProfile = mcpProfile
  }
  if (slot !== undefined) {
    payload.slot = slot
  }
  if (allowFullLegacy === true) {
    payload.allowFullLegacy = true
  }
  return invoke<AcpSessionResult>("antigravity_acp_new_session", payload)
}

export async function loadAntigravityAcpSession(
  sessionId: string,
  cwd: string,
  attachLocalMcp = false,
  mcpProfile?: McpToolProfile | null,
  slot?: AcpRoleSlotId,
  allowFullLegacy?: boolean,
): Promise<AcpSessionResult> {
  const payload: {
    sessionId: string
    cwd: string
    attachLocalMcp: boolean
    mcpProfile?: McpToolProfile | null
    slot?: AcpRoleSlotId
    allowFullLegacy?: boolean
  } = { sessionId, cwd, attachLocalMcp }
  if (mcpProfile !== undefined) {
    payload.mcpProfile = mcpProfile
  }
  if (slot !== undefined) {
    payload.slot = slot
  }
  if (allowFullLegacy === true) {
    payload.allowFullLegacy = true
  }
  return invoke<AcpSessionResult>("antigravity_acp_load_session", payload)
}

export async function switchAntigravityAcpSlot(
  slot: AcpRoleSlotId,
): Promise<AcpStatusSnapshot> {
  return invoke<AcpStatusSnapshot>("antigravity_acp_switch_slot", { slot })
}

export async function getWriterPluginStatus(
  projectPath?: string | null,
): Promise<WriterPluginStatus> {
  return invoke<WriterPluginStatus>("writer_plugin_status", {
    projectPath: projectPath ?? null,
  })
}

export async function syncProjectWriterPlugin(
  projectPath: string,
  includeClaudeMd?: boolean,
): Promise<WriterPluginSyncResult> {
  return invoke<WriterPluginSyncResult>("writer_plugin_sync_project", {
    projectPath,
    includeClaudeMd: includeClaudeMd ?? null,
  })
}

export async function installGlobalWriterPlugin(
  enable?: boolean,
): Promise<WriterPluginGlobalResult> {
  return invoke<WriterPluginGlobalResult>("writer_plugin_install_global", {
    enable: enable ?? null,
  })
}

export async function sendAntigravityAcpPrompt(params: {
  sessionId: string
  text: string
  contextTitle?: string | null
  contextText?: string | null
  slot?: AcpRoleSlotId
}): Promise<AcpPromptResult> {
  const payload: {
    sessionId: string
    text: string
    contextTitle: string | null
    contextText: string | null
    slot?: AcpRoleSlotId
  } = {
    sessionId: params.sessionId,
    text: params.text,
    contextTitle: params.contextTitle ?? null,
    contextText: params.contextText ?? null,
  }
  if (params.slot !== undefined) {
    payload.slot = params.slot
  }
  return invoke<AcpPromptResult>("antigravity_acp_prompt", payload)
}

export async function cancelAntigravityAcpTurn(
  sessionId: string,
  slot?: AcpRoleSlotId,
): Promise<void> {
  if (slot !== undefined) {
    await invoke("antigravity_acp_cancel", { sessionId, slot })
    return
  }
  await invoke("antigravity_acp_cancel", { sessionId })
}

export async function setAntigravityAcpConfigOption(
  sessionId: string,
  configId: string,
  value: string,
  slot?: AcpRoleSlotId,
): Promise<unknown> {
  if (slot !== undefined) {
    return invoke("antigravity_acp_set_config_option", {
      sessionId,
      configId,
      value,
      slot,
    })
  }
  return invoke("antigravity_acp_set_config_option", {
    sessionId,
    configId,
    value,
  })
}

export async function respondAntigravityAcpPermission(
  requestId: string,
  optionId: string | null,
): Promise<void> {
  await invoke("antigravity_acp_respond_permission", {
    requestId,
    optionId,
  })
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
 * Cancel an active controlled `agy -p` subagent run by `runId`.
 */
export async function cancelAntigravitySubagent(runId: string): Promise<boolean> {
  const normalizedRunId = runId.trim()
  if (!normalizedRunId) return false
  return invoke<boolean>("antigravity_subagent_cancel", { runId: normalizedRunId })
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
  const explicitRunId = request.runId?.trim() || null
  const effectiveRunId = explicitRunId ?? (signal ? createSubagentRunId() : null)

  let onAbort: (() => void) | undefined
  const abortPromise =
    signal && effectiveRunId
      ? new Promise<never>((_resolve, reject) => {
          onAbort = () => {
            void cancelAntigravitySubagent(effectiveRunId).catch((err) => { logger.warn("antigravity-acp", "cancelAntigravitySubagent failed on abort", { runId: effectiveRunId, error: toErrorMessage(err) }); return false })
            reject(new Error("操作已取消"))
          }
          signal.addEventListener("abort", onAbort, { once: true })
        })
      : null

  const invokePromise = invoke<AntigravitySubagentResult>("antigravity_subagent_run", {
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
    void invokePromise.catch((err) => { logger.warn("antigravity-acp", "subagent invoke rejected after abort race", { runId: effectiveRunId, error: toErrorMessage(err) }) })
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
    if (signal && onAbort) {
      signal.removeEventListener("abort", onAbort)
    }
  }
}
