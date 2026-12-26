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
  type AcpAvailableCommand,
  type AcpConfigOption,
  type AcpContextAttachMode,
  type AcpEventPayload,
  type AcpPendingPermission,
  type AcpPlanEntry,
  type AcpResumableSlotInfo,
  type AcpRoleSlotId,
  type AcpSessionResult,
  type AcpSlotStatusSnapshot,
  type AcpStatusSnapshot,
  type AcpToolCallDiff,
  type AcpUsageStats,
  type LocalMcpStaleReason,
  type McpToolProfile,
  type ParsedSessionUpdate,
} from "@/lib/antigravity-acp-client"
import {
  checkTosTriggers,
  GOOGLE_ANTIGRAVITY_TOS_POLICY,
  type GoogleAntigravityTosPolicy,
  type TosReassessmentIssue,
  type TosTriggerCondition,
  type TosTriggerMonitorResult,
} from "@/lib/tos-trigger-monitor"
import type {
  AcpEffortLevel,
  HydratedWorkspaceAcpSessions,
  PersistedWorkspaceSlotModelPrefs,
} from "./antigravity-acp-session-persistence"

export type AcpResumableSource = "disconnect" | "persisted"

export const STDERR_LOG_LIMIT = 100
const SESSION_HISTORY_LIMIT = 12

export interface AcpSessionHistoryEntry {
  sessionId: string
  cwd: string
  attachedLocalMcp: boolean
  mcpProfile: McpToolProfile | null
  createdAt: number
}

export interface AcpTranscriptTool {
  id: string
  title: string
  status: string
  kind?: string | null
  rawInput?: string | null
  rawOutput?: string | null
  locations?: string[]
  diff?: AcpToolCallDiff | null
}

export interface AcpTranscriptAttachments {
  imageNames?: string[]
  fileNames?: string[]
}

export interface AcpTranscriptItem {
  id: string
  role: "user" | "assistant" | "system"
  text: string
  thought?: string
  tools?: AcpTranscriptTool[]
  attachments?: AcpTranscriptAttachments
  usage?: AcpUsageStats | null
  stopReason?: string | null
  createdAt?: number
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
  resumableSource: AcpResumableSource | null
  stderrLogs: string[]
  planEntries: AcpPlanEntry[]
  currentMode: string | null
  availableCommands: AcpAvailableCommand[]
  contextWindowUsed: number | null
  contextWindowSize: number | null
  lastUsage: AcpUsageStats | null
  cumulativeUsage: AcpUsageStats
  sessionHistory: AcpSessionHistoryEntry[]
  attachContextMode: AcpContextAttachMode
  savedDraftMsgMap: Record<string, string>
  preferredModel: string | null
  preferredEffort: AcpEffortLevel | null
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
  resumableSource: AcpResumableSource | null
  planEntries: AcpPlanEntry[]
  currentMode: string | null
  availableCommands: AcpAvailableCommand[]
  contextWindowUsed: number | null
  contextWindowSize: number | null
  lastUsage: AcpUsageStats | null
  cumulativeUsage: AcpUsageStats
  sessionHistory: AcpSessionHistoryEntry[]
  attachContextMode: AcpContextAttachMode
  savedDraftMsgMap: Record<string, string>
  allowWriterFullLegacy: boolean
  blindReviewHandoffMode: boolean
  enabledExtraMcpNames: string[]
  draftDrawerOpen: boolean
  contextSidebarOpen: boolean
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
  beginPromptTurn: (
    userText: string,
    slot?: AcpRoleSlotId,
    attachments?: AcpTranscriptAttachments,
  ) => void
  finishPromptTurn: (
    stopReason?: string | null,
    slot?: AcpRoleSlotId,
    usage?: AcpUsageStats | null,
  ) => void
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
  setAllowWriterFullLegacy: (allow: boolean) => void
  setBlindReviewHandoffMode: (enabled: boolean) => void
  setSlotModelPref: (
    slot: AcpRoleSlotId,
    pref: { model?: string | null; effort?: AcpEffortLevel | null },
  ) => void
  hydratePersistedSlotModelPrefs: (prefs: PersistedWorkspaceSlotModelPrefs) => void
  toggleEnabledExtraMcpName: (name: string, enabled: boolean) => void
  hydrateEnabledExtraMcpNames: (names: string[]) => void
  setDraftDrawerOpen: (open: boolean) => void
  setContextSidebarOpen: (open: boolean) => void
  setAttachContextMode: (mode: AcpContextAttachMode, slot?: AcpRoleSlotId) => void
  recordSavedDraftForMessage: (
    messageId: string,
    summary: string,
    slot?: AcpRoleSlotId,
  ) => void
  setAuthRequired: (required: boolean) => void
  setError: (error: string | null) => void
  setPrompting: (prompting: boolean, slot?: AcpRoleSlotId) => void
  clearTranscript: (slot?: AcpRoleSlotId) => void
  clearStderr: (slot?: AcpRoleSlotId) => void
  dismissDraftWriteBanner: (slot?: AcpRoleSlotId) => void
  dismissAllDraftWriteBanners: () => void
  markRecentDraftWrite: (summary?: string, slot?: AcpRoleSlotId) => void
  appendSystemMessage: (text: string, slot?: AcpRoleSlotId) => void
  hydratePersistedSlotSessions: (records: HydratedWorkspaceAcpSessions) => void
  clearPersistedSlotResume: (slot?: AcpRoleSlotId) => void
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
  | "resumableSource"
  | "planEntries"
  | "currentMode"
  | "availableCommands"
  | "contextWindowUsed"
  | "contextWindowSize"
  | "lastUsage"
  | "cumulativeUsage"
  | "sessionHistory"
  | "attachContextMode"
  | "savedDraftMsgMap"
  | "allowWriterFullLegacy"
  | "blindReviewHandoffMode"
  | "enabledExtraMcpNames"
  | "draftDrawerOpen"
  | "contextSidebarOpen"
  | "tosCompliance"
  | "tosReassessmentIssues"
  | "googleAntigravityPolicy"
>

function createEmptyUsage(): AcpUsageStats {
  return { inputTokens: 0, outputTokens: 0, cachedTokens: 0, totalTokens: 0 }
}

export function accumulateUsage(base: AcpUsageStats, delta: AcpUsageStats): AcpUsageStats {
  const cached = (base.cachedTokens ?? 0) + (delta.cachedTokens ?? 0)
  const thought = (base.thoughtTokens ?? 0) + (delta.thoughtTokens ?? 0)
  return {
    inputTokens: base.inputTokens + delta.inputTokens,
    outputTokens: base.outputTokens + delta.outputTokens,
    ...(cached > 0 ? { cachedTokens: cached } : {}),
    ...(thought > 0 ? { thoughtTokens: thought } : {}),
    totalTokens: base.totalTokens + delta.totalTokens,
  }
}

export function recordSessionHistory(
  history: AcpSessionHistoryEntry[],
  entry: AcpSessionHistoryEntry,
): AcpSessionHistoryEntry[] {
  const filtered = history.filter((item) => item.sessionId !== entry.sessionId)
  const next = [entry, ...filtered]
  return next.length > SESSION_HISTORY_LIMIT ? next.slice(0, SESSION_HISTORY_LIMIT) : next
}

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
    resumableSource: null,
    stderrLogs: [],
    planEntries: [],
    currentMode: null,
    availableCommands: [],
    contextWindowUsed: null,
    contextWindowSize: null,
    lastUsage: null,
    cumulativeUsage: createEmptyUsage(),
    sessionHistory: [],
    attachContextMode: "none",
    savedDraftMsgMap: {},
    preferredModel: null,
    preferredEffort: null,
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
  | "stderrLogs"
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
  | "resumableSource"
  | "planEntries"
  | "currentMode"
  | "availableCommands"
  | "contextWindowUsed"
  | "contextWindowSize"
  | "lastUsage"
  | "cumulativeUsage"
  | "sessionHistory"
  | "attachContextMode"
  | "savedDraftMsgMap"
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
    stderrLogs: active.stderrLogs,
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
    resumableSource: active.resumableSource,
    planEntries: active.planEntries,
    currentMode: active.currentMode,
    availableCommands: active.availableCommands,
    contextWindowUsed: active.contextWindowUsed,
    contextWindowSize: active.contextWindowSize,
    lastUsage: active.lastUsage,
    cumulativeUsage: active.cumulativeUsage,
    sessionHistory: active.sessionHistory,
    attachContextMode: active.attachContextMode,
    savedDraftMsgMap: active.savedDraftMsgMap,
  }
}

export function createInitialDataState(): AntigravityAcpDataState {
  const slots = createInitialSlots()
  const projected = projectActiveSlot(slots, "writer", null, false)
  return {
    ...projected,
    pendingSlotHandoff: null,
    authRequired: false,
    error: null,
    allowWriterFullLegacy: false,
    blindReviewHandoffMode: false,
    enabledExtraMcpNames: [],
    draftDrawerOpen: false,
    contextSidebarOpen: false,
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
  source?: AcpResumableSource | null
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
          source: null,
        }
      : resumableOverride !== undefined
        ? resumableOverride
        : {
            sessionId: prev.resumableSessionId,
            cwd: prev.resumableCwd,
            attachLocalMcp: prev.resumableAttachLocalMcp,
            mcpProfile: prev.resumableMcpProfile,
            source: prev.resumableSource,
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
    resumableSource: nextResumable.sessionId ? (nextResumable.source ?? "disconnect") : null,
    planEntries: [],
    currentMode: null,
    availableCommands: [],
    contextWindowUsed: null,
    contextWindowSize: null,
  }
}

export function resolveSnapshotResumableOverride(
  prev: AcpRoleSlotState,
  srvResumable: AcpResumableSlotInfo | undefined,
  hasResumableSlotsField: boolean,
): SlotResumableDraft | null | undefined {
  if (srvResumable) {
    return {
      sessionId: srvResumable.sessionId,
      cwd: srvResumable.cwd,
      attachLocalMcp: srvResumable.attachLocalMcp,
      mcpProfile: srvResumable.mcpProfile ?? null,
      source: "disconnect",
    }
  }
  if (hasResumableSlotsField) {
    // 保留冷启动期间由客户端持久化恢复的槽位指针，避免空服务端快照覆盖。
    if (prev.resumableSource === "persisted" && prev.resumableSessionId) {
      return undefined
    }
    return null
  }
  return undefined
}

export function hydrateSlotsWithPersistedSessions(
  slots: Record<AcpRoleSlotId, AcpRoleSlotState>,
  records: HydratedWorkspaceAcpSessions,
): Record<AcpRoleSlotId, AcpRoleSlotState> {
  const nextSlots: Record<AcpRoleSlotId, AcpRoleSlotState> = { ...slots }
  for (const slot of ACP_ROLE_SLOTS) {
    const prev = slots[slot]
    const persisted = records.slots[slot]
    const persistedHistory = records.history[slot] ?? []

    let nextHistory = prev.sessionHistory
    if (persistedHistory.length > 0) {
      const seen = new Set(prev.sessionHistory.map((item) => item.sessionId))
      const merged = [...prev.sessionHistory]
      for (const item of persistedHistory) {
        if (seen.has(item.sessionId)) continue
        seen.add(item.sessionId)
        merged.push({
          sessionId: item.sessionId,
          cwd: item.cwd,
          attachedLocalMcp: item.attachLocalMcp,
          mcpProfile: item.mcpProfile,
          createdAt: item.updatedAt,
        })
      }
      nextHistory = merged
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, SESSION_HISTORY_LIMIT)
    }

    const canHydrateResumable =
      Boolean(persisted) &&
      !prev.sessionId &&
      prev.resumableSource !== "disconnect"

    nextSlots[slot] = {
      ...prev,
      sessionHistory: nextHistory,
      ...(canHydrateResumable && persisted
        ? {
            resumableSessionId: persisted.sessionId,
            resumableCwd: persisted.cwd,
            resumableAttachLocalMcp: persisted.attachLocalMcp,
            resumableMcpProfile: persisted.mcpProfile,
            resumableSource: "persisted" as const,
          }
        : {}),
    }
  }
  return nextSlots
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
    source: "disconnect",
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
    currentMode: srv.currentMode ?? prev.currentMode,
    resumableSessionId: null,
    resumableCwd: null,
    resumableAttachLocalMcp: false,
    resumableMcpProfile: null,
    resumableSource: null,
  }
}

export function appendStderrLine(logs: string[], line: string): string[] {
  const next = [...logs, line]
  return next.length > STDERR_LOG_LIMIT ? next.slice(-STDERR_LOG_LIMIT) : next
}

export function makeItemId(prefix: "usr" | "asst" | "sys"): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
}

export interface PendingSlotTextDelta {
  text: string
  thought: string
}

/** O(1) 尾部优先定位并浅拷单条 transcript，避免每 token 全量 findIndex + .map。 */
export function upsertTranscriptItem(
  transcript: AcpTranscriptItem[],
  targetId: string,
  updater: (base: AcpTranscriptItem) => AcpTranscriptItem,
): AcpTranscriptItem[] {
  const lastIdx = transcript.length - 1
  const idx =
    lastIdx >= 0 && transcript[lastIdx]!.id === targetId
      ? lastIdx
      : transcript.findIndex((item) => item.id === targetId)
  const base: AcpTranscriptItem =
    idx >= 0 ? transcript[idx]! : { id: targetId, role: "assistant", text: "" }
  const nextItem = updater(base)
  if (idx >= 0) {
    const nextTranscript = transcript.slice()
    nextTranscript[idx] = nextItem
    return nextTranscript
  }
  return [...transcript, nextItem]
}

export function applyPendingTextDeltasToState(
  state: AntigravityAcpStoreState,
  batch: Partial<Record<AcpRoleSlotId, PendingSlotTextDelta>>,
): Partial<AntigravityAcpStoreState> | AntigravityAcpStoreState {
  if (isStoreDisconnected(state)) return state
  let changed = false
  const nextSlots: Record<AcpRoleSlotId, AcpRoleSlotState> = { ...state.slots }
  for (const slot of ACP_ROLE_SLOTS) {
    const delta = batch[slot]
    if (!delta || (!delta.text && !delta.thought)) continue
    const prevSlot = state.slots[slot]
    const targetId = prevSlot.activeAssistantId ?? makeItemId("asst")
    const nextTranscript = upsertTranscriptItem(prevSlot.transcript, targetId, (base) => ({
      ...base,
      text: delta.text ? base.text + delta.text : base.text,
      ...(delta.thought ? { thought: (base.thought ?? "") + delta.thought } : {}),
    }))
    nextSlots[slot] = {
      ...prevSlot,
      activeAssistantId: targetId,
      transcript: nextTranscript,
    }
    changed = true
  }
  if (!changed) return state
  return projectActiveSlot(nextSlots, state.activeSlot, state.status, false)
}

export function applySlotSessionMetaUpdate(
  prevSlot: AcpRoleSlotState,
  parsed: Extract<
    ParsedSessionUpdate,
    {
      type:
        | "config_option_update"
        | "plan"
        | "current_mode_update"
        | "available_commands_update"
        | "usage_update"
    }
  >,
): AcpRoleSlotState {
  if (parsed.type === "config_option_update") {
    return { ...prevSlot, configOptions: parsed.configOptions }
  }
  if (parsed.type === "plan") {
    return { ...prevSlot, planEntries: parsed.entries }
  }
  if (parsed.type === "current_mode_update") {
    return { ...prevSlot, currentMode: parsed.modeId }
  }
  if (parsed.type === "available_commands_update") {
    return { ...prevSlot, availableCommands: parsed.commands }
  }
  return {
    ...prevSlot,
    contextWindowUsed: parsed.used,
    contextWindowSize: parsed.size,
  }
}

export function dismissAllSlotsDraftWriteState(
  slots: Record<AcpRoleSlotId, AcpRoleSlotState>,
): Record<AcpRoleSlotId, AcpRoleSlotState> {
  return {
    writer: { ...slots.writer, hasRecentDraftWrite: false, recentDraftWriteSummary: null },
    reviewer: { ...slots.reviewer, hasRecentDraftWrite: false, recentDraftWriteSummary: null },
    architect: { ...slots.architect, hasRecentDraftWrite: false, recentDraftWriteSummary: null },
  }
}

export function buildCreatedSlotState(
  prev: AcpRoleSlotState,
  res: AcpSessionResult,
  targetSlot: AcpRoleSlotId,
  sessionHistory: AcpSessionHistoryEntry[],
  systemMessage?: string,
  preserveTranscript = false,
): AcpRoleSlotState {
  const nextLocalMcpProfile = res.localMcpProfile ?? null
  const nextParentWarning =
    "parentCodeRepoWarning" in res
      ? (res.parentCodeRepoWarning ?? null)
      : prev.parentCodeRepoWarning
  const nextReadOnly = targetSlot === "reviewer" ? true : Boolean(res.readOnly)
  const nextEffectiveScope =
    res.effectiveMcpScope ?? (nextReadOnly ? "read" : (res.localMcpScope ?? null))
  const nextPendingPermissions = prev.pendingPermissions.filter(
    (p) => p.sessionId === res.sessionId,
  )
  const sysEntry = systemMessage
    ? [{ id: makeItemId("sys"), role: "system" as const, text: systemMessage }]
    : []
  const nextTranscript = preserveTranscript ? [...prev.transcript, ...sysEntry] : sysEntry
  const parsedConfigs = parseAcpConfigOptions(res.configOptions ?? [])
  const configMode = parsedConfigs.find((opt) => opt.id === "mode")?.currentValue ?? null
  const nextCurrentMode =
    res.currentMode ?? configMode ?? (preserveTranscript ? prev.currentMode : null)

  return {
    ...prev,
    sessionId: res.sessionId,
    cwd: res.cwd,
    activeAssistantId: null,
    prompting: false,
    lastStopReason: null,
    hasRecentDraftWrite: false,
    recentDraftWriteSummary: null,
    lastLocalMcpSkipReason: res.localMcpSkipReason ?? null,
    mcpProfile: targetSlot === "reviewer" ? "reviewer" : (nextLocalMcpProfile ?? prev.mcpProfile),
    localMcpProfile: nextLocalMcpProfile,
    attachedLocalMcp: res.attachedLocalMcp,
    localMcpScope: res.localMcpScope ?? null,
    effectiveMcpScope: nextEffectiveScope,
    readOnly: nextReadOnly,
    localMcpStale: false,
    localMcpStaleReason: null,
    parentCodeRepoWarning: nextParentWarning,
    resumableSessionId: null,
    resumableCwd: null,
    resumableAttachLocalMcp: false,
    resumableMcpProfile: null,
    resumableSource: null,
    pendingPermissions: nextPendingPermissions,
    configOptions: parsedConfigs,
    currentMode: nextCurrentMode,
    transcript: nextTranscript,
    sessionHistory,
    ...(preserveTranscript
      ? {}
      : {
          planEntries: [],
          savedDraftMsgMap: {},
          contextWindowUsed: null,
          contextWindowSize: null,
          lastUsage: null,
          cumulativeUsage: createEmptyUsage(),
        }),
  }
}

export function buildCreatedStatusSnapshot(
  prevStatus: AcpStatusSnapshot | null,
  res: AcpSessionResult,
  targetSlot: AcpRoleSlotId,
  nextSlot: AcpRoleSlotState,
): AcpStatusSnapshot | null {
  if (!prevStatus) return prevStatus
  const slotEntry = {
    slot: targetSlot,
    sessionId: res.sessionId,
    cwd: res.cwd,
    configOptions: res.configOptions,
    pendingPermissions: nextSlot.pendingPermissions,
    attachedLocalMcp: res.attachedLocalMcp,
    localMcpScope: nextSlot.localMcpScope,
    effectiveMcpScope: nextSlot.effectiveMcpScope,
    localMcpProfile: nextSlot.localMcpProfile,
    readOnly: nextSlot.readOnly,
    inFlightPrompt: false,
    localMcpStale: false,
    localMcpStaleReason: null,
    parentCodeRepoWarning: nextSlot.parentCodeRepoWarning,
  }
  return {
    ...prevStatus,
    activeSlot: targetSlot,
    activeSessionId: res.sessionId,
    cwd: res.cwd,
    configOptions: res.configOptions,
    pendingPermissions: nextSlot.pendingPermissions,
    attachedLocalMcp: res.attachedLocalMcp,
    localMcpScope: nextSlot.localMcpScope,
    localMcpProfile: nextSlot.localMcpProfile,
    inFlightPrompt: false,
    localMcpStale: false,
    localMcpStaleReason: null,
    parentCodeRepoWarning: nextSlot.parentCodeRepoWarning,
    ...(prevStatus.slots ? { slots: { ...prevStatus.slots, [targetSlot]: slotEntry } } : {}),
  }
}
