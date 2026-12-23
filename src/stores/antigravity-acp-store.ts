// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

/**
 * Memory-only Zustand store for the official Google Antigravity ACP v1 panel.
 *
 * Keeps live ACP transcript, permissions, model/thinking config options, and
 * redacted stderr diagnostics alive across view switches without writing any
 * sensitive session transcript or token data to localStorage/disk.
 */


import { create } from "zustand"
import type { UnlistenFn } from "@tauri-apps/api/event"
import { safeUnlisten } from "@/lib/safe-unlisten"
import { isTauri } from "@/lib/platform"
import {
  ACP_ROLE_SLOTS,
  isAcpRoleSlotId,
  listenAntigravityAcpEvents,
  parseAcpConfigOptions,
  parseAcpSessionUpdate,
  type AcpEventPayload,
  type AcpRoleSlotId,
  type AcpStatusSnapshot,
  type LocalMcpStaleReason,
  type McpToolProfile,
} from "@/lib/antigravity-acp-client"
import {
  formatDiagnosticAcpEvent,
  isPermissionTimeoutResolved,
  type FormattedDiagnosticAcpEvent,
} from "@/lib/antigravity-acp-extension-events"
import {
  buildReassessmentIssue,
  checkTosTriggers,
} from "@/lib/tos-trigger-monitor"
import { savePersistedExtraMcpNames } from "./antigravity-acp-session-persistence"
import {
  accumulateUsage,
  appendStderrLine,
  applyPendingTextDeltasToState,
  buildUnexpectedDisconnectResumable,
  clearSlotConnectionState,
  createEmptyUsage,
  createInitialDataState,
  dismissAllSlotsDraftWriteState,
  hasAnyLiveSlotSession,
  hydrateSlotsWithPersistedSessions,
  isDraftChapterWriteTool,
  isStoreDisconnected,
  makeItemId,
  mergeServerSlotSnapshot,
  projectActiveSlot,
  recordSessionHistory,
  resolveEventTargetSlot,
  resolveSnapshotResumableOverride,
  upsertTranscriptItem,
  type AcpResumableSource,
  type AcpRoleSlotState,
  type AcpTranscriptTool,
  type AntigravityAcpStoreState,
  type PendingSlotTextDelta,
} from "./antigravity-acp-store-helpers"

export { isDraftChapterWriteTool, STDERR_LOG_LIMIT, type AcpResumableSource, type AcpRoleSlotState, type AcpSessionHistoryEntry, type AcpTranscriptItem, type AcpTranscriptTool, type AntigravityAcpStoreState } from "./antigravity-acp-store-helpers"

const ACP_STREAM_BATCH_MS = 24

let pendingTextDeltas: Partial<Record<AcpRoleSlotId, PendingSlotTextDelta>> = {}
let hasPendingTextDeltas = false
let lastDeltaFlushedAt: number | null = null
let deltaFlushTimer: ReturnType<typeof setTimeout> | null = null
let deltaFlushRafId: number | null = null

function cancelScheduledDeltaFlush(): void {
  if (deltaFlushTimer !== null) {
    clearTimeout(deltaFlushTimer)
    deltaFlushTimer = null
  }
  if (deltaFlushRafId !== null && typeof cancelAnimationFrame === "function") {
    cancelAnimationFrame(deltaFlushRafId)
    deltaFlushRafId = null
  }
}

function clearPendingTextDeltas(): void {
  cancelScheduledDeltaFlush()
  pendingTextDeltas = {}
  hasPendingTextDeltas = false
  lastDeltaFlushedAt = null
}

/** 立即将已缓冲的流式文本 delta 合并写入 store（供控制事件、状态切换及测试调用）。 */
export function flushAcpPendingTextDeltas(): void {
  cancelScheduledDeltaFlush()
  if (!hasPendingTextDeltas) return
  const batch = pendingTextDeltas
  pendingTextDeltas = {}
  hasPendingTextDeltas = false
  lastDeltaFlushedAt = Date.now()
  useAntigravityAcpStore.setState((state) => applyPendingTextDeltasToState(state, batch))
}

function scheduleDeltaFlush(delayMs: number): void {
  if (deltaFlushTimer !== null || deltaFlushRafId !== null) return
  if (delayMs <= 16 && typeof requestAnimationFrame === "function") {
    deltaFlushRafId = requestAnimationFrame(() => {
      deltaFlushRafId = null
      flushAcpPendingTextDeltas()
    })
    return
  }
  deltaFlushTimer = setTimeout(() => {
    deltaFlushTimer = null
    flushAcpPendingTextDeltas()
  }, Math.max(0, delayMs))
}

function applyDiagnosticAcpEvent(
  state: AntigravityAcpStoreState,
  formatted: FormattedDiagnosticAcpEvent,
): Partial<AntigravityAcpStoreState> | AntigravityAcpStoreState {
  let targetSlot: AcpRoleSlotId | null
  if (formatted.isExtension) {
    if (isStoreDisconnected(state)) return state
    targetSlot = resolveEventTargetSlot(state, formatted.hintSlot, formatted.sessionId)
    if (!targetSlot) return state
  } else {
    targetSlot = formatted.hintSlot ?? state.activeSlot
  }
  const prevSlot = state.slots[targetSlot]
  const nextSlots: Record<AcpRoleSlotId, AcpRoleSlotState> = {
    ...state.slots,
    [targetSlot]: {
      ...prevSlot,
      stderrLogs: appendStderrLine(prevSlot.stderrLogs, formatted.line),
    },
  }
  return projectActiveSlot(nextSlots, state.activeSlot, state.status, false)
}

function applyPermissionResolvedEvent(
  state: AntigravityAcpStoreState,
  evt: Extract<AcpEventPayload, { kind: "permission_resolved" }>,
): Partial<AntigravityAcpStoreState> | AntigravityAcpStoreState {
  if (isStoreDisconnected(state)) return state
  let changed = false
  const timedOut = isPermissionTimeoutResolved(evt)
  const nextSlots: Record<AcpRoleSlotId, AcpRoleSlotState> = { ...state.slots }
  for (const slot of ACP_ROLE_SLOTS) {
    const prevSlot = state.slots[slot]
    if (prevSlot.pendingPermissions.some((p) => p.requestId === evt.requestId)) {
      nextSlots[slot] = {
        ...prevSlot,
        pendingPermissions: prevSlot.pendingPermissions.filter(
          (p) => p.requestId !== evt.requestId,
        ),
        ...(timedOut
          ? {
              stderrLogs: appendStderrLine(
                prevSlot.stderrLogs,
                `[permission_timeout] 权限确认超时，已按 Fail-Closed 自动取消 (${evt.requestId})`,
              ),
            }
          : {}),
      }
      changed = true
    }
  }
  if (!changed) return state
  return projectActiveSlot(nextSlots, state.activeSlot, state.status, true)
}

export const useAntigravityAcpStore = create<AntigravityAcpStoreState>((set, get) => ({
  ...createInitialDataState(),

  handleAcpEvent: (evt) => {
    if (evt.kind === "disconnected") {
      flushAcpPendingTextDeltas()
      set((state) => {
        const isExplicitClose = evt.reason === "closed" || evt.reason === "user_disconnect"

        if (isAcpRoleSlotId(evt.slot)) {
          const targetSlot = evt.slot
          const prevSlot = state.slots[targetSlot]
          const slotResumable = isExplicitClose
            ? null
            : buildUnexpectedDisconnectResumable(prevSlot, evt.resumableSessionId, evt.cwd)
          const nextSlots: Record<AcpRoleSlotId, AcpRoleSlotState> = {
            ...state.slots,
            [targetSlot]: clearSlotConnectionState(prevSlot, true, slotResumable),
          }
          const anyOtherLive = hasAnyLiveSlotSession(nextSlots)

          let nextStatus = state.status
          if (state.status) {
            const nextStatusSlots = { ...(state.status.slots ?? {}) }
            delete nextStatusSlots[targetSlot]
            const nextResumableSlots = { ...(state.status.resumableSlots ?? {}) }
            if (slotResumable?.sessionId && slotResumable.cwd) {
              nextResumableSlots[targetSlot] = {
                slot: targetSlot,
                sessionId: slotResumable.sessionId,
                cwd: slotResumable.cwd,
                attachLocalMcp: slotResumable.attachLocalMcp,
                mcpProfile: slotResumable.mcpProfile,
              }
            } else {
              delete nextResumableSlots[targetSlot]
            }
            nextStatus = {
              ...state.status,
              connected: anyOtherLive,
              slots: nextStatusSlots,
              resumableSlots: nextResumableSlots,
              ...(anyOtherLive
                ? {}
                : {
                    activeSessionId: null,
                    configOptions: [],
                    pendingPermissions: [],
                    inFlightPrompt: false,
                    attachedLocalMcp: false,
                    localMcpScope: null,
                    localMcpProfile: null,
                    localMcpStale: false,
                    localMcpStaleReason: null,
                    supportsHttpMcp: undefined,
                    supportsLoadSession: undefined,
                    parentCodeRepoWarning: null,
                  }),
            }
          }

          return {
            ...projectActiveSlot(nextSlots, state.activeSlot, nextStatus, true),
            ...(anyOtherLive ? {} : { authRequired: false }),
            ...(targetSlot === "writer" ? { allowWriterFullLegacy: false } : {}),
          }
        }

        const nextSlots: Record<AcpRoleSlotId, AcpRoleSlotState> = {
          writer: clearSlotConnectionState(
            state.slots.writer,
            true,
            isExplicitClose ? null : buildUnexpectedDisconnectResumable(state.slots.writer),
          ),
          reviewer: clearSlotConnectionState(
            state.slots.reviewer,
            true,
            isExplicitClose ? null : buildUnexpectedDisconnectResumable(state.slots.reviewer),
          ),
          architect: clearSlotConnectionState(
            state.slots.architect,
            true,
            isExplicitClose ? null : buildUnexpectedDisconnectResumable(state.slots.architect),
          ),
        }
        const nextStatus: AcpStatusSnapshot | null = state.status
          ? {
              ...state.status,
              connected: false,
              activeSlot: "writer",
              slots: {},
              activeSessionId: null,
              configOptions: [],
              pendingPermissions: [],
              inFlightPrompt: false,
              attachedLocalMcp: false,
              localMcpScope: null,
              localMcpProfile: null,
              localMcpStale: false,
              localMcpStaleReason: null,
              supportsHttpMcp: undefined,
              supportsLoadSession: undefined,
              parentCodeRepoWarning: null,
            }
          : state.status

        return {
          ...projectActiveSlot(nextSlots, "writer", nextStatus, false),
          authRequired: false,
          allowWriterFullLegacy: false,
        }
      })
      return
    }

    if (evt.kind === "local_mcp_stale") {
      flushAcpPendingTextDeltas()
      set((state) => {
        if (isStoreDisconnected(state)) return state
        const hintSlot = isAcpRoleSlotId(evt.slot) ? evt.slot : null
        const sid = evt.sessionId?.trim() || null
        const targetSlot = resolveEventTargetSlot(state, hintSlot, sid)
        if (!targetSlot) return state
        const prevSlot = state.slots[targetSlot]
        const nextSlots: Record<AcpRoleSlotId, AcpRoleSlotState> = {
          ...state.slots,
          [targetSlot]: {
            ...prevSlot,
            localMcpStale: true,
            localMcpStaleReason: evt.reason as LocalMcpStaleReason,
          },
        }
        return {
          ...projectActiveSlot(nextSlots, state.activeSlot, state.status, true),
          ...(evt.message ? { error: evt.message } : {}),
        }
      })
      return
    }

    if (
      evt.kind === "stderr" ||
      evt.kind === "protocol_warning" ||
      evt.kind === "extension_notification"
    ) {
      flushAcpPendingTextDeltas()
      const formatted = formatDiagnosticAcpEvent(evt)
      if (!formatted) return
      set((state) => applyDiagnosticAcpEvent(state, formatted))
      return
    }

    if (evt.kind === "permission_request") {
      flushAcpPendingTextDeltas()
      set((state) => {
        if (isStoreDisconnected(state)) return state
        const permSid = evt.permission.sessionId?.trim() || null
        const hintSlot = isAcpRoleSlotId(evt.slot)
          ? evt.slot
          : isAcpRoleSlotId(evt.permission.slot)
            ? evt.permission.slot
            : null
        const targetSlot = resolveEventTargetSlot(state, hintSlot, permSid)
        if (!targetSlot) return state

        const prevSlot = state.slots[targetSlot]
        const nextSlot: AcpRoleSlotState = {
          ...prevSlot,
          pendingPermissions: [
            ...prevSlot.pendingPermissions.filter((p) => p.requestId !== evt.permission.requestId),
            evt.permission,
          ],
        }
        const nextSlots = { ...state.slots, [targetSlot]: nextSlot }
        return projectActiveSlot(nextSlots, state.activeSlot, state.status, true)
      })
      return
    }

    if (evt.kind === "permission_resolved") {
      flushAcpPendingTextDeltas()
      set((state) => applyPermissionResolvedEvent(state, evt))
      return
    }

    if (evt.kind === "session_update") {
      const currentState = get()
      if (isStoreDisconnected(currentState)) return
      const rawSid = evt.params.sessionId
      const evtSid = typeof rawSid === "string" && rawSid.trim() ? rawSid.trim() : null
      const hintSlot = isAcpRoleSlotId(evt.slot) ? evt.slot : null
      const targetSlot = resolveEventTargetSlot(currentState, hintSlot, evtSid)
      if (!targetSlot) return

      const parsed = parseAcpSessionUpdate(evt.params)
      if (!parsed || parsed.type === "other") return

      if (parsed.type === "agent_message_chunk" || parsed.type === "agent_thought_chunk") {
        const bucket = pendingTextDeltas[targetSlot] ?? { text: "", thought: "" }
        if (parsed.type === "agent_message_chunk") bucket.text += parsed.text
        else bucket.thought += parsed.text
        pendingTextDeltas[targetSlot] = bucket
        hasPendingTextDeltas = true

        const now = Date.now()
        const isFirstAssistantChunk = currentState.slots[targetSlot].activeAssistantId === null
        if (
          isFirstAssistantChunk ||
          lastDeltaFlushedAt === null ||
          now - lastDeltaFlushedAt >= ACP_STREAM_BATCH_MS
        ) {
          flushAcpPendingTextDeltas()
        } else {
          scheduleDeltaFlush(ACP_STREAM_BATCH_MS - (now - lastDeltaFlushedAt))
        }
        return
      }

      // 非文本控制事件（config_option_update / tool_call）立即 flush 已缓冲文本以保持严格时序。
      flushAcpPendingTextDeltas()
      set((state) => {
        if (isStoreDisconnected(state)) return state
        const resolvedSlot = resolveEventTargetSlot(state, hintSlot, evtSid)
        if (!resolvedSlot) return state
        const prevSlot = state.slots[resolvedSlot]

        if (parsed.type === "config_option_update") {
          const nextSlots = {
            ...state.slots,
            [resolvedSlot]: {
              ...prevSlot,
              configOptions: parsed.configOptions,
            },
          }
          return projectActiveSlot(nextSlots, state.activeSlot, state.status, false)
        }

        if (parsed.type === "plan") {
          const nextSlots = {
            ...state.slots,
            [resolvedSlot]: {
              ...prevSlot,
              planEntries: parsed.entries,
            },
          }
          return projectActiveSlot(nextSlots, state.activeSlot, state.status, false)
        }

        if (parsed.type === "current_mode_update") {
          const nextSlots = {
            ...state.slots,
            [resolvedSlot]: {
              ...prevSlot,
              currentMode: parsed.modeId,
            },
          }
          return projectActiveSlot(nextSlots, state.activeSlot, state.status, false)
        }

        if (parsed.type === "available_commands_update") {
          const nextSlots = {
            ...state.slots,
            [resolvedSlot]: {
              ...prevSlot,
              availableCommands: parsed.commands,
            },
          }
          return projectActiveSlot(nextSlots, state.activeSlot, state.status, false)
        }

        const targetId = prevSlot.activeAssistantId ?? makeItemId("asst")
        let nextHasRecentDraftWrite = prevSlot.hasRecentDraftWrite
        let nextRecentDraftWriteSummary = prevSlot.recentDraftWriteSummary
        const nextTranscript = upsertTranscriptItem(prevSlot.transcript, targetId, (base) => {
          const tools = [...(base.tools ?? [])]
          const tIdx = tools.findIndex((item) => item.id === parsed.toolCallId)
          // Merge existing tool metadata BEFORE inspecting completion, since ACP
          // `tool_call_update` frames with `status: "completed"` frequently omit `title` or `rawInput`.
          const existing = tIdx >= 0 ? tools[tIdx]! : null
          const resolvedTitle = parsed.title ?? existing?.title ?? parsed.toolCallId
          const mergedKind = parsed.kind ?? existing?.kind
          const mergedRawInput = parsed.rawInput ?? existing?.rawInput
          const mergedRawOutput = parsed.rawOutput ?? existing?.rawOutput
          const mergedLocations = parsed.locations ?? existing?.locations
          const entry: AcpTranscriptTool = {
            id: parsed.toolCallId,
            title: resolvedTitle,
            status: parsed.status,
            ...(mergedKind !== undefined ? { kind: mergedKind } : {}),
            ...(mergedRawInput !== undefined ? { rawInput: mergedRawInput } : {}),
            ...(mergedRawOutput !== undefined ? { rawOutput: mergedRawOutput } : {}),
            ...(mergedLocations !== undefined ? { locations: mergedLocations } : {}),
          }
          if (tIdx >= 0) tools[tIdx] = entry
          else tools.push(entry)
          if (
            parsed.status.toLowerCase() === "completed" &&
            isDraftChapterWriteTool(resolvedTitle)
          ) {
            nextHasRecentDraftWrite = true
            nextRecentDraftWriteSummary = null
          }
          return { ...base, tools }
        })

        const nextSlots = {
          ...state.slots,
          [resolvedSlot]: {
            ...prevSlot,
            activeAssistantId: targetId,
            transcript: nextTranscript,
            hasRecentDraftWrite: nextHasRecentDraftWrite,
            recentDraftWriteSummary: nextRecentDraftWriteSummary,
          },
        }
        return projectActiveSlot(nextSlots, state.activeSlot, state.status, false)
      })
    }
  },

  applyStatusSnapshot: (st) => {
    flushAcpPendingTextDeltas()
    set((state) => {
      const nextActiveSlot: AcpRoleSlotId = isAcpRoleSlotId(st.activeSlot)
        ? st.activeSlot
        : state.activeSlot

      const hasResumableField = "resumableSlots" in st
      if (!st.connected) {
        const nextSlots: Record<AcpRoleSlotId, AcpRoleSlotState> = {
          writer: clearSlotConnectionState(
            state.slots.writer,
            false,
            resolveSnapshotResumableOverride(state.slots.writer, st.resumableSlots?.writer, hasResumableField),
          ),
          reviewer: clearSlotConnectionState(
            state.slots.reviewer,
            false,
            resolveSnapshotResumableOverride(state.slots.reviewer, st.resumableSlots?.reviewer, hasResumableField),
          ),
          architect: clearSlotConnectionState(
            state.slots.architect,
            false,
            resolveSnapshotResumableOverride(state.slots.architect, st.resumableSlots?.architect, hasResumableField),
          ),
        }
        return projectActiveSlot(nextSlots, nextActiveSlot, st, false)
      }

      if (st.slots !== undefined) {
        const nextSlots: Record<AcpRoleSlotId, AcpRoleSlotState> = { ...state.slots }
        for (const slot of ACP_ROLE_SLOTS) {
          const srv = st.slots[slot]
          const prev = state.slots[slot]
          if (srv) {
            nextSlots[slot] = mergeServerSlotSnapshot(prev, srv)
          } else {
            const resumableOverride = resolveSnapshotResumableOverride(
              prev,
              st.resumableSlots?.[slot],
              hasResumableField,
            )
            const cleared = clearSlotConnectionState(prev, false, resumableOverride)
            nextSlots[slot] = {
              ...cleared,
              cwd: slot === nextActiveSlot ? (st.cwd ?? null) : null,
              parentCodeRepoWarning:
                slot === nextActiveSlot && "parentCodeRepoWarning" in st
                  ? (st.parentCodeRepoWarning ?? null)
                  : null,
            }
          }
        }
        return {
          ...projectActiveSlot(nextSlots, nextActiveSlot, st, false),
          ...(nextSlots.writer.localMcpProfile === "full-legacy"
            ? { allowWriterFullLegacy: true }
            : {}),
        }
      }

      // Legacy single-slot snapshot mode (when `st.slots` is omitted)
      const prev = state.slots[nextActiveSlot]
      const nextLocalMcpProfile = st.localMcpProfile ?? null
      const nextParentWarning =
        "parentCodeRepoWarning" in st
          ? (st.parentCodeRepoWarning ?? null)
          : prev.parentCodeRepoWarning
      // Never overwrite user's chosen mcpProfile while disconnected (or when
      // refreshing an already-known active session mid-flight). Only adopt the
      // server's active profile when attaching to a newly discovered session.
      const nextMcpProfile: McpToolProfile =
        nextActiveSlot === "reviewer"
          ? "reviewer"
          : nextLocalMcpProfile &&
              st.activeSessionId &&
              st.activeSessionId !== prev.sessionId
            ? nextLocalMcpProfile
            : prev.mcpProfile

      const legacyResumable = st.activeSessionId
        ? null
        : resolveSnapshotResumableOverride(prev, st.resumableSlots?.[nextActiveSlot], hasResumableField)
      const nextResumable =
        legacyResumable === null
          ? {
              resumableSessionId: null,
              resumableCwd: null,
              resumableAttachLocalMcp: false,
              resumableMcpProfile: null,
              resumableSource: null as AcpResumableSource | null,
            }
          : legacyResumable !== undefined
            ? {
                resumableSessionId: legacyResumable.sessionId,
                resumableCwd: legacyResumable.cwd,
                resumableAttachLocalMcp: legacyResumable.attachLocalMcp,
                resumableMcpProfile: legacyResumable.mcpProfile,
                resumableSource: (legacyResumable.source ?? "disconnect") as AcpResumableSource | null,
              }
            : {
                resumableSessionId: prev.resumableSessionId,
                resumableCwd: prev.resumableCwd,
                resumableAttachLocalMcp: prev.resumableAttachLocalMcp,
                resumableMcpProfile: prev.resumableMcpProfile,
                resumableSource: prev.resumableSource,
              }

      const nextSlots: Record<AcpRoleSlotId, AcpRoleSlotState> = {
        ...state.slots,
        [nextActiveSlot]: {
          ...prev,
          sessionId: st.activeSessionId ?? null,
          cwd: st.cwd ?? prev.cwd,
          activeAssistantId: prev.activeAssistantId,
          pendingPermissions: st.pendingPermissions ?? [],
          configOptions: parseAcpConfigOptions(st.configOptions ?? []),
          prompting:
            typeof st.inFlightPrompt === "boolean" ? st.inFlightPrompt : prev.prompting,
          mcpProfile: nextMcpProfile,
          localMcpProfile: nextLocalMcpProfile,
          attachedLocalMcp: Boolean(st.attachedLocalMcp),
          localMcpScope: st.localMcpScope ?? null,
          readOnly: nextActiveSlot === "reviewer",
          localMcpStale: Boolean(st.localMcpStale),
          localMcpStaleReason: st.localMcpStaleReason ?? null,
          parentCodeRepoWarning: nextParentWarning,
          ...nextResumable,
        },
      }
      return {
        ...projectActiveSlot(nextSlots, nextActiveSlot, st, false),
        ...(nextSlots.writer.localMcpProfile === "full-legacy"
          ? { allowWriterFullLegacy: true }
          : {}),
      }
    })
  },

  applySessionCreated: (res, systemMessage, slotOverride, options) => {
    flushAcpPendingTextDeltas()
    set((state) => {
      const targetSlot: AcpRoleSlotId =
        slotOverride ?? (isAcpRoleSlotId(res.slot) ? res.slot : state.activeSlot)
      const prev = state.slots[targetSlot]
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
      const nextTranscript = options?.preserveTranscript
        ? systemMessage
          ? [...prev.transcript, { id: makeItemId("sys"), role: "system" as const, text: systemMessage }]
          : prev.transcript
        : systemMessage
          ? [{ id: makeItemId("sys"), role: "system" as const, text: systemMessage }]
          : []

      const nextHistory = recordSessionHistory(prev.sessionHistory, {
        sessionId: res.sessionId,
        cwd: res.cwd,
        attachedLocalMcp: res.attachedLocalMcp,
        mcpProfile: nextLocalMcpProfile,
        createdAt: Date.now(),
      })

      const nextSlotState: AcpRoleSlotState = {
        ...prev,
        sessionId: res.sessionId,
        cwd: res.cwd,
        activeAssistantId: null,
        prompting: false,
        lastStopReason: null,
        hasRecentDraftWrite: false,
        recentDraftWriteSummary: null,
        lastLocalMcpSkipReason: res.localMcpSkipReason ?? null,
        mcpProfile:
          targetSlot === "reviewer" ? "reviewer" : (nextLocalMcpProfile ?? prev.mcpProfile),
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
        configOptions: parseAcpConfigOptions(res.configOptions ?? []),
        transcript: nextTranscript,
        sessionHistory: nextHistory,
        ...(options?.preserveTranscript
          ? {}
          : {
              planEntries: [],
              savedDraftMsgMap: {},
              lastUsage: null,
              cumulativeUsage: createEmptyUsage(),
            }),
      }

      const nextSlots: Record<AcpRoleSlotId, AcpRoleSlotState> = {
        ...state.slots,
        [targetSlot]: nextSlotState,
      }

      const nextStatus: AcpStatusSnapshot | null = state.status
        ? {
            ...state.status,
            activeSlot: targetSlot,
            activeSessionId: res.sessionId,
            cwd: res.cwd,
            configOptions: res.configOptions,
            pendingPermissions: nextPendingPermissions,
            attachedLocalMcp: res.attachedLocalMcp,
            localMcpScope: res.localMcpScope ?? null,
            localMcpProfile: nextLocalMcpProfile,
            inFlightPrompt: false,
            localMcpStale: false,
            localMcpStaleReason: null,
            parentCodeRepoWarning: nextParentWarning,
            ...(state.status.slots
              ? {
                  slots: {
                    ...state.status.slots,
                    [targetSlot]: {
                      slot: targetSlot,
                      sessionId: res.sessionId,
                      cwd: res.cwd,
                      configOptions: res.configOptions,
                      pendingPermissions: nextPendingPermissions,
                      attachedLocalMcp: res.attachedLocalMcp,
                      localMcpScope: res.localMcpScope ?? null,
                      effectiveMcpScope: nextEffectiveScope,
                      localMcpProfile: nextLocalMcpProfile,
                      readOnly: nextReadOnly,
                      inFlightPrompt: false,
                      localMcpStale: false,
                      localMcpStaleReason: null,
                      parentCodeRepoWarning: nextParentWarning,
                    },
                  },
                }
              : {}),
          }
        : state.status

      return {
        ...projectActiveSlot(nextSlots, targetSlot, nextStatus, false),
        authRequired: false,
        ...(targetSlot === "writer" && nextLocalMcpProfile === "full-legacy"
          ? { allowWriterFullLegacy: true }
          : {}),
      }
    })
  },

  beginPromptTurn: (userText, slotOverride) => {
    flushAcpPendingTextDeltas()
    set((state) => {
      const targetSlot = slotOverride ?? state.activeSlot
      const prev = state.slots[targetSlot]
      const nextSlots: Record<AcpRoleSlotId, AcpRoleSlotState> = {
        ...state.slots,
        [targetSlot]: {
          ...prev,
          prompting: true,
          activeAssistantId: null,
          lastStopReason: null,
          transcript: [
            ...prev.transcript,
            { id: makeItemId("usr"), role: "user", text: userText },
          ],
        },
      }
      return {
        ...projectActiveSlot(nextSlots, state.activeSlot, state.status, true),
        error: null,
      }
    })
  },

  finishPromptTurn: (stopReason, slotOverride, usage) => {
    flushAcpPendingTextDeltas()
    set((state) => {
      const targetSlot = slotOverride ?? state.activeSlot
      const prev = state.slots[targetSlot]
      const resolvedStopReason = stopReason !== undefined ? stopReason : prev.lastStopReason
      let nextTranscript = prev.transcript
      if (usage || resolvedStopReason) {
        const targetAssistantId =
          prev.activeAssistantId ??
          (prev.transcript.length > 0 && prev.transcript[prev.transcript.length - 1]!.role === "assistant"
            ? prev.transcript[prev.transcript.length - 1]!.id
            : null)
        if (targetAssistantId) {
          nextTranscript = upsertTranscriptItem(prev.transcript, targetAssistantId, (base) => ({
            ...base,
            ...(usage ? { usage } : {}),
            ...(resolvedStopReason ? { stopReason: resolvedStopReason } : {}),
          }))
        }
      }
      const nextSlots: Record<AcpRoleSlotId, AcpRoleSlotState> = {
        ...state.slots,
        [targetSlot]: {
          ...prev,
          prompting: false,
          activeAssistantId: null,
          lastStopReason: resolvedStopReason,
          transcript: nextTranscript,
          ...(usage
            ? {
                lastUsage: usage,
                cumulativeUsage: accumulateUsage(prev.cumulativeUsage, usage),
              }
            : {}),
        },
      }
      return projectActiveSlot(nextSlots, state.activeSlot, state.status, true)
    })
  },

  setActiveSlot: (slot) => {
    flushAcpPendingTextDeltas()
    set((state) => ({
      ...projectActiveSlot(state.slots, slot, state.status, true),
      pendingSlotHandoff: null,
    }))
  },

  requestSlotHandoff: (slot) => {
    flushAcpPendingTextDeltas()
    set((state) => ({
      ...projectActiveSlot(state.slots, slot, state.status, true),
      pendingSlotHandoff: slot,
    }))
  },

  consumeSlotHandoff: () => {
    const slot = get().pendingSlotHandoff
    if (slot !== null) {
      set({ pendingSlotHandoff: null })
    }
    return slot
  },

  setSlotComposerText: (slot, text) => {
    set((state) => {
      const prev = state.slots[slot]
      if (prev.composerText === text) return state
      const nextSlots: Record<AcpRoleSlotId, AcpRoleSlotState> = {
        ...state.slots,
        [slot]: { ...prev, composerText: text },
      }
      return projectActiveSlot(nextSlots, state.activeSlot, state.status, false)
    })
  },

  setComposerText: (text) => {
    set((state) => {
      const prev = state.slots[state.activeSlot]
      if (prev.composerText === text) return state
      const nextSlots: Record<AcpRoleSlotId, AcpRoleSlotState> = {
        ...state.slots,
        [state.activeSlot]: { ...prev, composerText: text },
      }
      return projectActiveSlot(nextSlots, state.activeSlot, state.status, false)
    })
  },

  setConfigOptions: (options, slotOverride) => {
    set((state) => {
      const targetSlot = slotOverride ?? state.activeSlot
      const prev = state.slots[targetSlot]
      const nextOptions = typeof options === "function" ? options(prev.configOptions) : options
      const nextSlots: Record<AcpRoleSlotId, AcpRoleSlotState> = {
        ...state.slots,
        [targetSlot]: { ...prev, configOptions: nextOptions },
      }
      return projectActiveSlot(nextSlots, state.activeSlot, state.status, false)
    })
  },

  setMcpProfile: (profile, slotOverride) => {
    set((state) => {
      const targetSlot = slotOverride ?? state.activeSlot
      const enforcedProfile: McpToolProfile = targetSlot === "reviewer" ? "reviewer" : profile
      const prev = state.slots[targetSlot]
      const nextSlots: Record<AcpRoleSlotId, AcpRoleSlotState> = {
        ...state.slots,
        [targetSlot]: { ...prev, mcpProfile: enforcedProfile },
      }
      return projectActiveSlot(nextSlots, state.activeSlot, state.status, false)
    })
  },

  setAllowWriterFullLegacy: (allow) => {
    set({ allowWriterFullLegacy: allow })
  },

  toggleEnabledExtraMcpName: (name, enabled) => {
    set((state) => {
      const next = enabled
        ? state.enabledExtraMcpNames.includes(name)
          ? state.enabledExtraMcpNames
          : [...state.enabledExtraMcpNames, name]
        : state.enabledExtraMcpNames.filter((item) => item !== name)
      savePersistedExtraMcpNames(next)
      return { enabledExtraMcpNames: next }
    })
  },

  hydrateEnabledExtraMcpNames: (names) => {
    set({ enabledExtraMcpNames: [...names] })
  },

  setDraftDrawerOpen: (open) => {
    set((state) => ({
      draftDrawerOpen: open,
      contextSidebarOpen: open ? false : state.contextSidebarOpen,
    }))
  },

  setContextSidebarOpen: (open) => {
    set((state) => ({
      contextSidebarOpen: open,
      draftDrawerOpen: open ? false : state.draftDrawerOpen,
    }))
  },

  setAttachContextMode: (mode, slotOverride) => {
    set((state) => {
      const targetSlot = slotOverride ?? state.activeSlot
      const prev = state.slots[targetSlot]
      if (prev.attachContextMode === mode) return state
      const nextSlots: Record<AcpRoleSlotId, AcpRoleSlotState> = {
        ...state.slots,
        [targetSlot]: { ...prev, attachContextMode: mode },
      }
      return projectActiveSlot(nextSlots, state.activeSlot, state.status, false)
    })
  },

  recordSavedDraftForMessage: (messageId, summary, slotOverride) => {
    set((state) => {
      const targetSlot = slotOverride ?? state.activeSlot
      const prev = state.slots[targetSlot]
      const nextSlots: Record<AcpRoleSlotId, AcpRoleSlotState> = {
        ...state.slots,
        [targetSlot]: {
          ...prev,
          savedDraftMsgMap: {
            ...prev.savedDraftMsgMap,
            [messageId]: summary,
          },
        },
      }
      return projectActiveSlot(nextSlots, state.activeSlot, state.status, false)
    })
  },

  setAuthRequired: (required) => {
    set({ authRequired: required })
  },

  setError: (error) => {
    set({ error })
  },

  setPrompting: (prompting, slotOverride) => {
    set((state) => {
      const targetSlot = slotOverride ?? state.activeSlot
      const prev = state.slots[targetSlot]
      const nextSlots: Record<AcpRoleSlotId, AcpRoleSlotState> = {
        ...state.slots,
        [targetSlot]: { ...prev, prompting },
      }
      return projectActiveSlot(nextSlots, state.activeSlot, state.status, true)
    })
  },

  clearTranscript: (slotOverride) => {
    flushAcpPendingTextDeltas()
    set((state) => {
      const targetSlot = slotOverride ?? state.activeSlot
      const prev = state.slots[targetSlot]
      const nextSlots: Record<AcpRoleSlotId, AcpRoleSlotState> = {
        ...state.slots,
        [targetSlot]: {
          ...prev,
          transcript: [],
          activeAssistantId: null,
          lastStopReason: null,
          hasRecentDraftWrite: false,
          recentDraftWriteSummary: null,
          planEntries: [],
          savedDraftMsgMap: {},
        },
      }
      return projectActiveSlot(nextSlots, state.activeSlot, state.status, false)
    })
  },

  clearStderr: (slotOverride) => {
    set((state) => {
      const targetSlot = slotOverride ?? state.activeSlot
      const prev = state.slots[targetSlot]
      if (prev.stderrLogs.length === 0) return state
      const nextSlots: Record<AcpRoleSlotId, AcpRoleSlotState> = {
        ...state.slots,
        [targetSlot]: {
          ...prev,
          stderrLogs: [],
        },
      }
      return projectActiveSlot(nextSlots, state.activeSlot, state.status, false)
    })
  },

  dismissDraftWriteBanner: (slotOverride) => {
    set((state) => {
      const targetSlot = slotOverride ?? state.activeSlot
      const prev = state.slots[targetSlot]
      const nextSlots: Record<AcpRoleSlotId, AcpRoleSlotState> = {
        ...state.slots,
        [targetSlot]: {
          ...prev,
          hasRecentDraftWrite: false,
          recentDraftWriteSummary: null,
        },
      }
      return projectActiveSlot(nextSlots, state.activeSlot, state.status, false)
    })
  },

  dismissAllDraftWriteBanners: () => {
    set((state) =>
      projectActiveSlot(dismissAllSlotsDraftWriteState(state.slots), state.activeSlot, state.status, false),
    )
  },

  markRecentDraftWrite: (summary, slotOverride) => {
    set((state) => {
      const targetSlot = slotOverride ?? state.activeSlot
      const prev = state.slots[targetSlot]
      const nextSlots: Record<AcpRoleSlotId, AcpRoleSlotState> = {
        ...state.slots,
        [targetSlot]: {
          ...prev,
          hasRecentDraftWrite: true,
          recentDraftWriteSummary: summary?.trim() ? summary.trim() : null,
        },
      }
      return projectActiveSlot(nextSlots, state.activeSlot, state.status, false)
    })
  },

  appendSystemMessage: (text, slotOverride) => {
    flushAcpPendingTextDeltas()
    set((state) => {
      const targetSlot = slotOverride ?? state.activeSlot
      const prev = state.slots[targetSlot]
      const nextSlots: Record<AcpRoleSlotId, AcpRoleSlotState> = {
        ...state.slots,
        [targetSlot]: {
          ...prev,
          transcript: [...prev.transcript, { id: makeItemId("sys"), role: "system", text }],
        },
      }
      return projectActiveSlot(nextSlots, state.activeSlot, state.status, false)
    })
  },

  hydratePersistedSlotSessions: (records) => {
    set((state) => {
      const nextSlots = hydrateSlotsWithPersistedSessions(state.slots, records)
      return projectActiveSlot(nextSlots, state.activeSlot, state.status, false)
    })
  },

  clearPersistedSlotResume: (slotOverride) => {
    set((state) => {
      const targetSlot = slotOverride ?? state.activeSlot
      const prev = state.slots[targetSlot]
      if (!prev.resumableSessionId) return state
      const nextSlots: Record<AcpRoleSlotId, AcpRoleSlotState> = {
        ...state.slots,
        [targetSlot]: {
          ...prev,
          resumableSessionId: null,
          resumableCwd: null,
          resumableAttachLocalMcp: false,
          resumableMcpProfile: null,
          resumableSource: null,
        },
      }
      return projectActiveSlot(nextSlots, state.activeSlot, state.status, false)
    })
  },

  evaluateTosTriggers: (conditions) => {
    const result = checkTosTriggers(conditions)
    const issues = result.hasTrigger
      ? result.triggers.map((trigger) => buildReassessmentIssue(trigger))
      : []
    set({
      tosCompliance: result,
      tosReassessmentIssues: issues,
    })
    return issues
  },

  reset: () => {
    clearPendingTextDeltas()
    set(createInitialDataState())
  },
}))

// StrictMode-safe singleton Tauri event subscription
let activeUnlisten: UnlistenFn | null = null
let listenerPromise: Promise<void> | null = null
let listenerGeneration = 0

/**
 * Subscribe to `antigravity-acp:event` once for the lifetime of the app window.
 * Concurrent calls deduplicate onto the in-flight Promise; failures clear the
 * Promise so subsequent retries succeed.
 */
export function ensureAcpEventListener(): Promise<void> {
  if (!isTauri()) return Promise.resolve()
  if (activeUnlisten) return Promise.resolve()
  if (listenerPromise) return listenerPromise

  const gen = ++listenerGeneration
  const promise = listenAntigravityAcpEvents((evt) => {
    if (gen !== listenerGeneration) return
    useAntigravityAcpStore.getState().handleAcpEvent(evt)
  })
    .then((unlisten) => {
      if (gen !== listenerGeneration) {
        safeUnlisten(unlisten)
        return
      }
      activeUnlisten = unlisten
    })
    .catch((err) => {
      if (gen === listenerGeneration) {
        listenerPromise = null
      }
      throw err
    })

  listenerPromise = promise
  return promise
}

/** Tear down the singleton listener (intended for unit tests and clean resets). */
export function disposeAcpEventListener(): void {
  clearPendingTextDeltas()
  listenerGeneration += 1
  listenerPromise = null
  const fn = activeUnlisten
  activeUnlisten = null
  safeUnlisten(fn)
}
