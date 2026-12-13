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
  type AcpRoleSlotId,
  type AcpStatusSnapshot,
  type LocalMcpStaleReason,
  type McpToolProfile,
} from "@/lib/antigravity-acp-client"
import {
  buildReassessmentIssue,
  checkTosTriggers,
} from "@/lib/tos-trigger-monitor"
import {
  appendStderrLine,
  buildUnexpectedDisconnectResumable,
  clearSlotConnectionState,
  createInitialDataState,
  hasAnyLiveSlotSession,
  isDraftChapterWriteTool,
  isStoreDisconnected,
  makeItemId,
  mergeServerSlotSnapshot,
  projectActiveSlot,
  resolveEventTargetSlot,
  type AcpRoleSlotState,
  type AcpTranscriptItem,
  type AcpTranscriptTool,
  type AntigravityAcpStoreState,
} from "./antigravity-acp-store-helpers"

export {
  isDraftChapterWriteTool,
  STDERR_LOG_LIMIT,
  type AcpRoleSlotState,
  type AcpTranscriptItem,
  type AcpTranscriptTool,
  type AntigravityAcpStoreState,
} from "./antigravity-acp-store-helpers"

const ACP_STREAM_BATCH_MS = 24

interface PendingSlotTextDelta {
  text: string
  thought: string
}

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

/** O(1) 尾部优先定位并浅拷单条 transcript，避免每 token 全量 findIndex + .map。 */
function upsertTranscriptItem(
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

function applyPendingTextDeltasToState(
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

    if (evt.kind === "stderr") {
      flushAcpPendingTextDeltas()
      const cleaned = evt.message.replace(/\r?\n$/, "")
      if (!cleaned.trim()) return
      set((state) => ({
        stderrLogs: appendStderrLine(state.stderrLogs, cleaned),
      }))
      return
    }

    if (evt.kind === "protocol_warning") {
      flushAcpPendingTextDeltas()
      const preview = evt.preview?.trim()
      const previewSuffix = preview ? ` | preview: ${preview}` : ""
      const formatted = `[protocol_warning:${evt.code}] ${evt.message} (${evt.bytes}/${evt.limitBytes} bytes)${previewSuffix}`
      set((state) => ({
        stderrLogs: appendStderrLine(state.stderrLogs, formatted),
      }))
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
      set((state) => {
        if (isStoreDisconnected(state)) return state
        let changed = false
        const nextSlots: Record<AcpRoleSlotId, AcpRoleSlotState> = { ...state.slots }
        for (const slot of ACP_ROLE_SLOTS) {
          const prevSlot = state.slots[slot]
          if (prevSlot.pendingPermissions.some((p) => p.requestId === evt.requestId)) {
            nextSlots[slot] = {
              ...prevSlot,
              pendingPermissions: prevSlot.pendingPermissions.filter(
                (p) => p.requestId !== evt.requestId,
              ),
            }
            changed = true
          }
        }
        if (!changed) return state
        return projectActiveSlot(nextSlots, state.activeSlot, state.status, true)
      })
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

        const targetId = prevSlot.activeAssistantId ?? makeItemId("asst")
        let nextHasRecentDraftWrite = prevSlot.hasRecentDraftWrite
        let nextRecentDraftWriteSummary = prevSlot.recentDraftWriteSummary
        const nextTranscript = upsertTranscriptItem(prevSlot.transcript, targetId, (base) => {
          const tools = [...(base.tools ?? [])]
          const tIdx = tools.findIndex((item) => item.id === parsed.toolCallId)
          // Merge existing tool title BEFORE inspecting completion, since ACP
          // `tool_call_update` frames with `status: "completed"` frequently omit `title`.
          const existingTitle = tIdx >= 0 ? tools[tIdx]!.title : null
          const resolvedTitle = parsed.title ?? existingTitle ?? parsed.toolCallId
          const entry: AcpTranscriptTool = {
            id: parsed.toolCallId,
            title: resolvedTitle,
            status: parsed.status,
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

      if (!st.connected) {
        const nextSlots: Record<AcpRoleSlotId, AcpRoleSlotState> = {
          writer: clearSlotConnectionState(
            state.slots.writer,
            false,
            st.resumableSlots?.writer
              ? {
                  sessionId: st.resumableSlots.writer.sessionId,
                  cwd: st.resumableSlots.writer.cwd,
                  attachLocalMcp: st.resumableSlots.writer.attachLocalMcp,
                  mcpProfile: st.resumableSlots.writer.mcpProfile ?? null,
                }
              : "resumableSlots" in st
                ? null
                : undefined,
          ),
          reviewer: clearSlotConnectionState(
            state.slots.reviewer,
            false,
            st.resumableSlots?.reviewer
              ? {
                  sessionId: st.resumableSlots.reviewer.sessionId,
                  cwd: st.resumableSlots.reviewer.cwd,
                  attachLocalMcp: st.resumableSlots.reviewer.attachLocalMcp,
                  mcpProfile: st.resumableSlots.reviewer.mcpProfile ?? null,
                }
              : "resumableSlots" in st
                ? null
                : undefined,
          ),
          architect: clearSlotConnectionState(
            state.slots.architect,
            false,
            st.resumableSlots?.architect
              ? {
                  sessionId: st.resumableSlots.architect.sessionId,
                  cwd: st.resumableSlots.architect.cwd,
                  attachLocalMcp: st.resumableSlots.architect.attachLocalMcp,
                  mcpProfile: st.resumableSlots.architect.mcpProfile ?? null,
                }
              : "resumableSlots" in st
                ? null
                : undefined,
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
            const srvResumable = st.resumableSlots?.[slot]
            const resumableOverride = srvResumable
              ? {
                  sessionId: srvResumable.sessionId,
                  cwd: srvResumable.cwd,
                  attachLocalMcp: srvResumable.attachLocalMcp,
                  mcpProfile: srvResumable.mcpProfile ?? null,
                }
              : "resumableSlots" in st
                ? null
                : undefined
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
        return projectActiveSlot(nextSlots, nextActiveSlot, st, false)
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

      const srvResumable = st.resumableSlots?.[nextActiveSlot]
      const nextResumable = st.activeSessionId
        ? {
            resumableSessionId: null,
            resumableCwd: null,
            resumableAttachLocalMcp: false,
            resumableMcpProfile: null,
          }
        : srvResumable
          ? {
              resumableSessionId: srvResumable.sessionId,
              resumableCwd: srvResumable.cwd,
              resumableAttachLocalMcp: srvResumable.attachLocalMcp,
              resumableMcpProfile: srvResumable.mcpProfile ?? null,
            }
          : "resumableSlots" in st
            ? {
                resumableSessionId: null,
                resumableCwd: null,
                resumableAttachLocalMcp: false,
                resumableMcpProfile: null,
              }
            : {
                resumableSessionId: prev.resumableSessionId,
                resumableCwd: prev.resumableCwd,
                resumableAttachLocalMcp: prev.resumableAttachLocalMcp,
                resumableMcpProfile: prev.resumableMcpProfile,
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
      return projectActiveSlot(nextSlots, nextActiveSlot, st, false)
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
        pendingPermissions: nextPendingPermissions,
        configOptions: parseAcpConfigOptions(res.configOptions ?? []),
        transcript: nextTranscript,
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

  finishPromptTurn: (stopReason, slotOverride) => {
    flushAcpPendingTextDeltas()
    set((state) => {
      const targetSlot = slotOverride ?? state.activeSlot
      const prev = state.slots[targetSlot]
      const nextSlots: Record<AcpRoleSlotId, AcpRoleSlotState> = {
        ...state.slots,
        [targetSlot]: {
          ...prev,
          prompting: false,
          activeAssistantId: null,
          lastStopReason: stopReason !== undefined ? stopReason : prev.lastStopReason,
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
        },
      }
      return projectActiveSlot(nextSlots, state.activeSlot, state.status, false)
    })
  },

  clearStderr: () => {
    set({ stderrLogs: [] })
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
