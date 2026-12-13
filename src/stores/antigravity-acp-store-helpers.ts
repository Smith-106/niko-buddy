// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

/**
 * Pure state types, initializers, slot projection, and snapshot helpers for
 * `antigravity-acp-store.ts`.
 */

import {
  ACP_ROLE_SLOTS,
  isAcpRoleSlotId,
  parseAcpConfigOptions,
  type AcpConfigOption,
  type AcpEventPayload,
  type AcpPendingPermission,
  type AcpRoleSlotId,
  type AcpSessionResult,
  type AcpSlotStatusSnapshot,
  type AcpStatusSnapshot,
  type LocalMcpStaleReason,
  type McpToolProfile,
} from "@/lib/antigravity-acp-client"
import {
  checkTosTriggers,
  GOOGLE_ANTIGRAVITY_TOS_POLICY,
  type GoogleAntigravityTosPolicy,
  type TosReassessmentIssue,
  type TosTriggerCondition,
  type TosTriggerMonitorResult,
} from "@/lib/tos-trigger-monitor"

export const STDERR_LOG_LIMIT = 100

export interface AcpTranscriptTool {
  id: string
  title: string
  status: string
}

export interface AcpTranscriptItem {
  id: string
  role: "user" | "assistant" | "system"
  text: string
  thought?: string
  tools?: AcpTranscriptTool[]
}

const CHAPTER_WRITE_RE =
  /(?:^|[\s/:_([「"'`-])chapter[._-]write(?=$|[\s,:;)）\]」"'`！。；]|\.(?=$|\s))/i
const CHAPTER_WRITE_EXCLUDED_RE =
  /chapter[._-]write(?:[._-](?:direct|preview)|direct|preview)/i

/**
 * Detect whether a completed ACP tool call refers to Niko Buddy's Draft-first
 * `chapter.write` MCP tool (including `mcp__*__chapter.write` prefixes) while
 * strictly excluding `chapter.write.preview` and `chapter.write_direct`.
 */
export function isDraftChapterWriteTool(title: string): boolean {
  const trimmed = title.trim()
  if (!trimmed) return false
  if (CHAPTER_WRITE_EXCLUDED_RE.test(trimmed)) return false
  return CHAPTER_WRITE_RE.test(trimmed)
}

export interface AcpRoleSlotState {
  slot: AcpRoleSlotId
  sessionId: string | null
  cwd: string | null
  transcript: AcpTranscriptItem[]
  composerText: string
  prompting: boolean
  pendingPermissions: AcpPendingPermission[]
  configOptions: AcpConfigOption[]
  lastStopReason: string | null
  hasRecentDraftWrite: boolean
  recentDraftWriteSummary: string | null
  lastLocalMcpSkipReason: string | null
  activeAssistantId: string | null
  mcpProfile: McpToolProfile
  localMcpProfile: McpToolProfile | null
  attachedLocalMcp: boolean
  localMcpScope: string | null
  effectiveMcpScope: string | null
  readOnly: boolean
  localMcpStale: boolean
  localMcpStaleReason: LocalMcpStaleReason | null
  parentCodeRepoWarning: string | null
  resumableSessionId: string | null
  resumableCwd: string | null
  resumableAttachLocalMcp: boolean
  resumableMcpProfile: McpToolProfile | null
}

export interface AntigravityAcpStoreState {
  status: AcpStatusSnapshot | null
  activeSlot: AcpRoleSlotId
  /** 一次性跨视图槽位交接意图（供外部入口切入 `reviewer` 等槽位，避免被首次 status 刷新覆盖）。 */
  pendingSlotHandoff: AcpRoleSlotId | null
  slots: Record<AcpRoleSlotId, AcpRoleSlotState>
  transcript: AcpTranscriptItem[]
  composerText: string
  prompting: boolean
  stderrLogs: string[]
  pendingPermissions: AcpPendingPermission[]
  configOptions: AcpConfigOption[]
  lastStopReason: string | null
  hasRecentDraftWrite: boolean
  recentDraftWriteSummary: string | null
  lastLocalMcpSkipReason: string | null
  activeSessionId: string | null
  activeAssistantId: string | null
  authRequired: boolean
  error: string | null
  mcpProfile: McpToolProfile
  localMcpProfile: McpToolProfile | null
  parentCodeRepoWarning: string | null
  resumableSessionId: string | null
  resumableCwd: string | null
  tosCompliance: TosTriggerMonitorResult
  tosReassessmentIssues: TosReassessmentIssue[]
  googleAntigravityPolicy: GoogleAntigravityTosPolicy

  handleAcpEvent: (evt: AcpEventPayload) => void
  applyStatusSnapshot: (st: AcpStatusSnapshot) => void
  applySessionCreated: (
    res: AcpSessionResult,
    systemMessage?: string,
    slot?: AcpRoleSlotId,
    options?: { preserveTranscript?: boolean },
  ) => void
  beginPromptTurn: (userText: string, slot?: AcpRoleSlotId) => void
  finishPromptTurn: (stopReason?: string | null, slot?: AcpRoleSlotId) => void
  setActiveSlot: (slot: AcpRoleSlotId) => void
  requestSlotHandoff: (slot: AcpRoleSlotId) => void
  consumeSlotHandoff: () => AcpRoleSlotId | null
  setSlotComposerText: (slot: AcpRoleSlotId, text: string) => void
  setComposerText: (text: string) => void
  setConfigOptions: (
    options: AcpConfigOption[] | ((prev: AcpConfigOption[]) => AcpConfigOption[]),
    slot?: AcpRoleSlotId,
  ) => void
  setMcpProfile: (profile: McpToolProfile, slot?: AcpRoleSlotId) => void
  setAuthRequired: (required: boolean) => void
  setError: (error: string | null) => void
  setPrompting: (prompting: boolean, slot?: AcpRoleSlotId) => void
  clearTranscript: (slot?: AcpRoleSlotId) => void
  clearStderr: () => void
  dismissDraftWriteBanner: (slot?: AcpRoleSlotId) => void
  markRecentDraftWrite: (summary?: string, slot?: AcpRoleSlotId) => void
  appendSystemMessage: (text: string, slot?: AcpRoleSlotId) => void
  evaluateTosTriggers: (conditions?: TosTriggerCondition[]) => TosReassessmentIssue[]
  reset: () => void
}

export type AntigravityAcpDataState = Pick<
  AntigravityAcpStoreState,
  | "status"
  | "activeSlot"
  | "pendingSlotHandoff"
  | "slots"
  | "transcript"
  | "composerText"
  | "prompting"
  | "stderrLogs"
  | "pendingPermissions"
  | "configOptions"
  | "lastStopReason"
  | "hasRecentDraftWrite"
  | "recentDraftWriteSummary"
  | "lastLocalMcpSkipReason"
  | "activeSessionId"
  | "activeAssistantId"
  | "authRequired"
  | "error"
  | "mcpProfile"
  | "localMcpProfile"
  | "parentCodeRepoWarning"
  | "resumableSessionId"
  | "resumableCwd"
  | "tosCompliance"
  | "tosReassessmentIssues"
  | "googleAntigravityPolicy"
>

function defaultSlotProfile(slot: AcpRoleSlotId): McpToolProfile {
  if (slot === "reviewer") return "reviewer"
  if (slot === "architect") return "architect"
  return "writer-sub"
}

function createInitialSlotState(slot: AcpRoleSlotId): AcpRoleSlotState {
  return {
    slot,
    sessionId: null,
    cwd: null,
    transcript: [],
    composerText: "",
    prompting: false,
    pendingPermissions: [],
    configOptions: [],
    lastStopReason: null,
    hasRecentDraftWrite: false,
    recentDraftWriteSummary: null,
    lastLocalMcpSkipReason: null,
    activeAssistantId: null,
    mcpProfile: defaultSlotProfile(slot),
    localMcpProfile: null,
    attachedLocalMcp: false,
    localMcpScope: null,
    effectiveMcpScope: null,
    readOnly: slot === "reviewer",
    localMcpStale: false,
    localMcpStaleReason: null,
    parentCodeRepoWarning: null,
    resumableSessionId: null,
    resumableCwd: null,
    resumableAttachLocalMcp: false,
    resumableMcpProfile: null,
  }
}

function createInitialSlots(): Record<AcpRoleSlotId, AcpRoleSlotState> {
  return {
    writer: createInitialSlotState("writer"),
    reviewer: createInitialSlotState("reviewer"),
    architect: createInitialSlotState("architect"),
  }
}

export function projectActiveSlot(
  slots: Record<AcpRoleSlotId, AcpRoleSlotState>,
  activeSlot: AcpRoleSlotId,
  status: AcpStatusSnapshot | null,
  syncStatusMirrors = true,
): Pick<
  AntigravityAcpDataState,
  | "activeSlot"
  | "slots"
  | "status"
  | "activeSessionId"
  | "transcript"
  | "composerText"
  | "prompting"
  | "pendingPermissions"
  | "configOptions"
  | "lastStopReason"
  | "hasRecentDraftWrite"
  | "recentDraftWriteSummary"
  | "lastLocalMcpSkipReason"
  | "activeAssistantId"
  | "mcpProfile"
  | "localMcpProfile"
  | "parentCodeRepoWarning"
  | "resumableSessionId"
  | "resumableCwd"
> {
  const active = slots[activeSlot]
  let nextStatus = status
  if (syncStatusMirrors && status) {
    nextStatus = {
      ...status,
      activeSlot,
      activeSessionId: active.sessionId,
      cwd: active.cwd ?? status.cwd,
      pendingPermissions: active.pendingPermissions,
      attachedLocalMcp: active.attachedLocalMcp,
      localMcpScope: active.localMcpScope,
      localMcpProfile: active.localMcpProfile,
      inFlightPrompt: active.prompting,
      localMcpStale: active.localMcpStale,
      localMcpStaleReason: active.localMcpStaleReason,
      parentCodeRepoWarning: active.parentCodeRepoWarning,
    }
  }
  return {
    activeSlot,
    slots,
    status: nextStatus,
    activeSessionId: active.sessionId,
    transcript: active.transcript,
    composerText: active.composerText,
    prompting: active.prompting,
    pendingPermissions: active.pendingPermissions,
    configOptions: active.configOptions,
    lastStopReason: active.lastStopReason,
    hasRecentDraftWrite: active.hasRecentDraftWrite,
    recentDraftWriteSummary: active.recentDraftWriteSummary,
    lastLocalMcpSkipReason: active.lastLocalMcpSkipReason,
    activeAssistantId: active.activeAssistantId,
    mcpProfile: active.mcpProfile,
    localMcpProfile: active.localMcpProfile,
    parentCodeRepoWarning: active.parentCodeRepoWarning,
    resumableSessionId: active.resumableSessionId,
    resumableCwd: active.resumableCwd,
  }
}

export function createInitialDataState(): AntigravityAcpDataState {
  const slots = createInitialSlots()
  const projected = projectActiveSlot(slots, "writer", null, false)
  return {
    ...projected,
    pendingSlotHandoff: null,
    stderrLogs: [],
    authRequired: false,
    error: null,
    tosCompliance: checkTosTriggers(),
    tosReassessmentIssues: [],
    googleAntigravityPolicy: GOOGLE_ANTIGRAVITY_TOS_POLICY,
  }
}

export function hasAnyLiveSlotSession(slots: Record<AcpRoleSlotId, AcpRoleSlotState>): boolean {
  return ACP_ROLE_SLOTS.some((slot) => slots[slot].sessionId !== null)
}

export function isStoreDisconnected(state: AntigravityAcpDataState): boolean {
  if (state.status !== null) return !state.status.connected
  return !hasAnyLiveSlotSession(state.slots)
}

/**
 * Strictly resolve the owning role slot for an incoming ACP event.
 *
 * When a non-empty `sessionId` is present, ONLY the slot whose `sessionId`
 * matches verbatim receives the event; if unmatched while any slot has a live
 * session, return `null` to drop the event and prevent cross-slot leakage.
 */
export function resolveEventTargetSlot(
  state: AntigravityAcpDataState,
  evtSlot: AcpRoleSlotId | null | undefined,
  evtSessionId: string | null,
): AcpRoleSlotId | null {
  const trimmedSid = evtSessionId?.trim() || null
  if (trimmedSid) {
    for (const slot of ACP_ROLE_SLOTS) {
      if (state.slots[slot].sessionId === trimmedSid) {
        return slot
      }
    }
    if (hasAnyLiveSlotSession(state.slots)) {
      return null
    }
    return isAcpRoleSlotId(evtSlot) ? evtSlot : state.activeSlot
  }
  if (isAcpRoleSlotId(evtSlot)) {
    return evtSlot
  }
  return state.activeSlot
}

export interface SlotResumableDraft {
  sessionId: string | null
  cwd: string | null
  attachLocalMcp: boolean
  mcpProfile: McpToolProfile | null
}

export function clearSlotConnectionState(
  prev: AcpRoleSlotState,
  resetProfileToDefault: boolean,
  resumableOverride?: SlotResumableDraft | null,
): AcpRoleSlotState {
  const nextResumable: SlotResumableDraft =
    resumableOverride === null
      ? {
          sessionId: null,
          cwd: null,
          attachLocalMcp: false,
          mcpProfile: null,
        }
      : resumableOverride !== undefined
        ? resumableOverride
        : {
            sessionId: prev.resumableSessionId,
            cwd: prev.resumableCwd,
            attachLocalMcp: prev.resumableAttachLocalMcp,
            mcpProfile: prev.resumableMcpProfile,
          }

  return {
    ...prev,
    sessionId: null,
    cwd: null,
    pendingPermissions: [],
    configOptions: [],
    prompting: false,
    activeAssistantId: null,
    lastLocalMcpSkipReason: null,
    mcpProfile: resetProfileToDefault
      ? defaultSlotProfile(prev.slot)
      : prev.slot === "reviewer"
        ? "reviewer"
        : prev.mcpProfile,
    localMcpProfile: null,
    attachedLocalMcp: false,
    localMcpScope: null,
    effectiveMcpScope: null,
    readOnly: prev.slot === "reviewer",
    localMcpStale: false,
    localMcpStaleReason: null,
    parentCodeRepoWarning: null,
    resumableSessionId: nextResumable.sessionId,
    resumableCwd: nextResumable.cwd,
    resumableAttachLocalMcp: nextResumable.attachLocalMcp,
    resumableMcpProfile: nextResumable.mcpProfile,
  }
}

export function buildUnexpectedDisconnectResumable(
  prev: AcpRoleSlotState,
  overrideSid?: string | null,
  overrideCwd?: string | null,
): SlotResumableDraft | null {
  const sid = overrideSid?.trim() || prev.sessionId || prev.resumableSessionId
  if (!sid) return null
  return {
    sessionId: sid,
    cwd: overrideCwd?.trim() || prev.cwd || prev.resumableCwd || null,
    attachLocalMcp: prev.attachedLocalMcp || prev.resumableAttachLocalMcp,
    mcpProfile: prev.localMcpProfile ?? prev.resumableMcpProfile ?? prev.mcpProfile,
  }
}

export function mergeServerSlotSnapshot(
  prev: AcpRoleSlotState,
  srv: AcpSlotStatusSnapshot,
): AcpRoleSlotState {
  const nextLocalProfile = srv.localMcpProfile ?? null
  const nextMcpProfile: McpToolProfile =
    prev.slot === "reviewer"
      ? "reviewer"
      : nextLocalProfile && srv.sessionId !== prev.sessionId
        ? nextLocalProfile
        : prev.mcpProfile
  const nextParentWarning =
    "parentCodeRepoWarning" in srv
      ? (srv.parentCodeRepoWarning ?? null)
      : prev.parentCodeRepoWarning

  return {
    ...prev,
    sessionId: srv.sessionId,
    cwd: srv.cwd,
    configOptions: parseAcpConfigOptions(srv.configOptions ?? []),
    pendingPermissions: srv.pendingPermissions ?? [],
    attachedLocalMcp: srv.attachedLocalMcp,
    localMcpScope: srv.localMcpScope ?? null,
    effectiveMcpScope: srv.effectiveMcpScope ?? null,
    localMcpProfile: nextLocalProfile,
    mcpProfile: nextMcpProfile,
    readOnly: prev.slot === "reviewer" ? true : Boolean(srv.readOnly),
    prompting: typeof srv.inFlightPrompt === "boolean" ? srv.inFlightPrompt : prev.prompting,
    localMcpStale: Boolean(srv.localMcpStale),
    localMcpStaleReason: srv.localMcpStaleReason ?? null,
    parentCodeRepoWarning: nextParentWarning,
    resumableSessionId: null,
    resumableCwd: null,
    resumableAttachLocalMcp: false,
    resumableMcpProfile: null,
  }
}

export function appendStderrLine(logs: string[], line: string): string[] {
  const next = [...logs, line]
  return next.length > STDERR_LOG_LIMIT ? next.slice(-STDERR_LOG_LIMIT) : next
}

export function makeItemId(prefix: "usr" | "asst" | "sys"): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
}
