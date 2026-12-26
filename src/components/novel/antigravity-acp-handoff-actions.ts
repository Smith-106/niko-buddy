// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

/**
 * Multi-role ACP slot handoff actions (`Writer <-> Reviewer [RO]`, `Architect -> Writer`).
 *
 * Google Antigravity ToS compliance boundary:
 * - Every handoff action strictly pre-fills the target slot's composer (`autoSend: false`)
 *   and focuses the input for explicit human inspection and manual submission.
 * - Prefers lossless `session/load` refresh when refreshing a stale MCP session, falling
 *   back cleanly to `session/new`.
 */

import type { Dispatch, RefObject, SetStateAction } from "react"
import type { TFunction } from "i18next"
import { useAntigravityAcpStore } from "@/stores/antigravity-acp-store"
import { logger, toErrorMessage } from "@/lib/utils"
import { listChapterDrafts } from "@/lib/novel/chapter"
import {
  createAntigravityAcpSession,
  isAcpAuthRequiredError,
  loadAntigravityAcpSession,
  switchAntigravityAcpSlot,
  type AcpExtraMcpServerSpec,
  type AcpRoleSlotId,
  type AcpSessionResult,
  type AcpStatusSnapshot,
} from "@/lib/antigravity-acp-client"
import {
  buildColdBlindReviewPackage,
  loadColdBlindReviewContext,
} from "@/lib/antigravity-acp-blind-handoff"
import {
  buildArchitectParallelAuditPrompt,
  buildArchitectToWriterHandoffPrompt,
  buildReviewerComposerHandoffText,
  buildReviewerHandoffContextFromDrafts,
  buildWriterRevisionHandoffPrompt,
  extractLatestAssistantSummary,
  extractLatestPrepareId,
  resolveEffectiveSlotProfileArg,
  summarizeDraftGateStatus,
} from "./antigravity-acp-handoff-helpers"
import { reapplyPersistedSlotModelPrefs } from "./antigravity-acp-slot-pref-helpers"
import type { LocalMcpStatus } from "./antigravity-acp-view-helpers"

async function refreshOrCreateReviewerSession(params: {
  reviewerSlot: ReturnType<typeof useAntigravityAcpStore.getState>["slots"]["reviewer"]
  cwd: string
  attachLocalMcp: boolean
  supportsLoadSession?: boolean
  extraMcpServers?: AcpExtraMcpServerSpec[]
}): Promise<{ res: AcpSessionResult; preserved: boolean }> {
  const { reviewerSlot, cwd, attachLocalMcp, supportsLoadSession, extraMcpServers } = params
  const hasExtraMcp = Boolean(extraMcpServers && extraMcpServers.length > 0)
  let res: AcpSessionResult | null = null
  let preserved = false
  if (reviewerSlot.sessionId && reviewerSlot.localMcpStale && supportsLoadSession === true) {
    try {
      res = hasExtraMcp
        ? await loadAntigravityAcpSession(reviewerSlot.sessionId, cwd, attachLocalMcp, "reviewer", "reviewer", undefined, extraMcpServers)
        : await loadAntigravityAcpSession(reviewerSlot.sessionId, cwd, attachLocalMcp, "reviewer", "reviewer")
      preserved = true
    } catch (loadErr) {
      logger.warn("antigravity-acp", "lossless reviewer load_session failed; creating new session", {
        error: toErrorMessage(loadErr),
      })
    }
  }
  if (!res) {
    res = hasExtraMcp
      ? await createAntigravityAcpSession(cwd, attachLocalMcp, "reviewer", "reviewer", undefined, extraMcpServers)
      : await createAntigravityAcpSession(cwd, attachLocalMcp, "reviewer", "reviewer")
  }
  return { res, preserved }
}

async function resolveReviewerSessionForHandoff(params: {
  cwd: string
  statusHttpMcpEnabled: boolean | undefined
  supportsLoadSession?: boolean
  enableHttpMcp: boolean
  extraMcpServers?: AcpExtraMcpServerSpec[]
  mountedRef: RefObject<boolean>
  fetchMcpStatus: () => Promise<LocalMcpStatus | null>
  clearSavedDraftsForSlot: (slotTranscript: readonly { id: string }[]) => void
  applyStatusSnapshot: (st: AcpStatusSnapshot) => void
  applySessionCreated: (
    res: AcpSessionResult,
    systemMessage?: string,
    slot?: AcpRoleSlotId,
    options?: { preserveTranscript?: boolean },
  ) => void
  appendSystemMessage: (text: string, slot?: AcpRoleSlotId) => void
  setActiveSlot: (slot: AcpRoleSlotId) => void
  setMcpStatus: Dispatch<SetStateAction<LocalMcpStatus | null>>
  t: TFunction
}): Promise<{ attachedLocalMcp: boolean; reviewerReused: boolean; aborted: boolean }> {
  const {
    cwd, statusHttpMcpEnabled, supportsLoadSession, enableHttpMcp, extraMcpServers,
    mountedRef, fetchMcpStatus, clearSavedDraftsForSlot, applyStatusSnapshot,
    applySessionCreated, appendSystemMessage, setActiveSlot, setMcpStatus, t,
  } = params
  const reviewerSlot = useAntigravityAcpStore.getState().slots.reviewer

  if (reviewerSlot.sessionId && !reviewerSlot.localMcpStale) {
    const switched = await switchAntigravityAcpSlot("reviewer")
    if (!mountedRef.current) return { attachedLocalMcp: false, reviewerReused: false, aborted: true }
    if (switched && typeof switched === "object" && "connected" in switched) {
      applyStatusSnapshot(switched)
    }
    if (useAntigravityAcpStore.getState().activeSlot !== "reviewer") {
      setActiveSlot("reviewer")
    }
    appendSystemMessage(
      t("antigravityAcp.handoff.reviewerReused", { sessionId: reviewerSlot.sessionId.slice(0, 8) }),
      "reviewer",
    )
    return {
      attachedLocalMcp: useAntigravityAcpStore.getState().slots.reviewer.attachedLocalMcp,
      reviewerReused: true,
      aborted: false,
    }
  }

  const { res, preserved } = await refreshOrCreateReviewerSession({
    reviewerSlot,
    cwd,
    attachLocalMcp: statusHttpMcpEnabled ?? enableHttpMcp,
    supportsLoadSession,
    extraMcpServers,
  })
  const latestMcp = await fetchMcpStatus()
  if (mountedRef.current) {
    if (latestMcp) setMcpStatus(latestMcp)
    if (!preserved) clearSavedDraftsForSlot(reviewerSlot.transcript)
  }
  const sysMsg = preserved
    ? t("antigravityAcp.sessionRefreshedLossless", { sessionId: res.sessionId.slice(0, 8) })
    : res.attachedLocalMcp
      ? t("antigravityAcp.handoff.reviewerStarted", { sessionId: res.sessionId.slice(0, 8) })
      : t("antigravityAcp.handoff.reviewerStartedNoMcp", { sessionId: res.sessionId.slice(0, 8) })
  applySessionCreated(res, sysMsg, "reviewer", preserved ? { preserveTranscript: true } : undefined)
  return { attachedLocalMcp: res.attachedLocalMcp, reviewerReused: false, aborted: false }
}

async function buildOptionalBlindReviewPackageForDraft(
  trimmedProjectPath: string | undefined,
  drafts: Awaited<ReturnType<typeof listChapterDrafts>>,
  language: string,
) {
  const latestPendingDraft = drafts
    .filter((d) => d.status !== "saved" && d.status !== "failed")
    .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))[0]
  if (!latestPendingDraft) return null
  const blindCtx = await loadColdBlindReviewContext(
    trimmedProjectPath,
    latestPendingDraft.chapterName,
  )
  return buildColdBlindReviewPackage({
    chapterName: latestPendingDraft.chapterName,
    draftId: latestPendingDraft.id,
    draftBody: latestPendingDraft.content,
    previousChapterTailAnchor: blindCtx.previousChapterTailAnchor,
    bookRulesSummary: blindCtx.bookRulesSummary,
    lang: language,
  })
}

export async function runHandOffToReviewerAction(params: {
  connected: boolean
  busy: boolean
  reviewerPrompting: boolean
  workspacePath: string
  projectPath: string | undefined
  statusHttpMcpEnabled: boolean | undefined
  supportsLoadSession?: boolean
  enableHttpMcp: boolean
  extraMcpServers?: AcpExtraMcpServerSpec[]
  language: string
  mountedRef: RefObject<boolean>
  promptInputRef: RefObject<HTMLTextAreaElement | null>
  fetchMcpStatus: () => Promise<LocalMcpStatus | null>
  clearSavedDraftsForSlot: (slotTranscript: readonly { id: string }[]) => void
  applyStatusSnapshot: (st: AcpStatusSnapshot) => void
  applySessionCreated: (
    res: AcpSessionResult,
    systemMessage?: string,
    slot?: AcpRoleSlotId,
    options?: { preserveTranscript?: boolean },
  ) => void
  appendSystemMessage: (text: string, slot?: AcpRoleSlotId) => void
  setActiveSlot: (slot: AcpRoleSlotId) => void
  setAuthRequired: (required: boolean) => void
  setBusy: Dispatch<SetStateAction<boolean>>
  setError: (error: string | null) => void
  setMcpStatus: Dispatch<SetStateAction<LocalMcpStatus | null>>
  setSlotComposerText: (slot: AcpRoleSlotId, text: string) => void
  t: TFunction
}): Promise<boolean> {
  const {
    connected, busy, reviewerPrompting, workspacePath, projectPath,
    statusHttpMcpEnabled, supportsLoadSession, enableHttpMcp, extraMcpServers, language, mountedRef, promptInputRef,
    fetchMcpStatus, clearSavedDraftsForSlot, applyStatusSnapshot, applySessionCreated,
    appendSystemMessage, setActiveSlot, setAuthRequired, setBusy, setError,
    setMcpStatus, setSlotComposerText, t,
  } = params
  if (!connected || busy || reviewerPrompting) return false
  const cwd = workspacePath.trim()
  if (!cwd) {
    setError(t("antigravityAcp.workspaceRequired"))
    return false
  }
  setBusy(true)
  setError(null)
  try {
    const trimmedProjectPath = projectPath?.trim()
    const drafts = trimmedProjectPath
      ? await listChapterDrafts(trimmedProjectPath).catch((err: unknown) => {
          logger.warn("antigravity-acp", "listChapterDrafts failed during reviewer handoff", {
            error: toErrorMessage(err),
          })
          return []
        })
      : []
    const sessionState = await resolveReviewerSessionForHandoff({
      cwd,
      statusHttpMcpEnabled,
      supportsLoadSession,
      enableHttpMcp,
      extraMcpServers,
      mountedRef,
      fetchMcpStatus,
      clearSavedDraftsForSlot,
      applyStatusSnapshot,
      applySessionCreated,
      appendSystemMessage,
      setActiveSlot,
      setMcpStatus,
      t,
    })
    if (sessionState.aborted) return false

    const acpState = useAntigravityAcpStore.getState()
    const revSlotAfter = acpState.slots.reviewer
    if (!sessionState.reviewerReused && revSlotAfter.sessionId) {
      await reapplyPersistedSlotModelPrefs({
        sessionId: revSlotAfter.sessionId,
        slot: "reviewer",
        slotArg: "reviewer",
        configOptions: revSlotAfter.configOptions,
        preferredModel: revSlotAfter.preferredModel,
        preferredEffort: revSlotAfter.preferredEffort,
        setConfigOptions: acpState.setConfigOptions,
      })
    }

    const handoffCtx = buildReviewerHandoffContextFromDrafts(
      drafts,
      acpState.slots.writer.transcript,
      sessionState.attachedLocalMcp,
      language,
    )
    const blindPackage = acpState.blindReviewHandoffMode
      ? await buildOptionalBlindReviewPackageForDraft(trimmedProjectPath, drafts, language)
      : null
    setSlotComposerText(
      "reviewer",
      buildReviewerComposerHandoffText({
        ctx: handoffCtx,
        lang: language,
        blindReviewMode: acpState.blindReviewHandoffMode,
        blindPackage,
      }),
    )
    if (mountedRef.current) promptInputRef.current?.focus()
    return true
  } catch (e) {
    const msg = toErrorMessage(e)
    if (isAcpAuthRequiredError(msg)) setAuthRequired(true)
    if (mountedRef.current) setError(msg)
    return false
  } finally {
    if (mountedRef.current) setBusy(false)
  }
}

async function ensureWriterSlotReadyForHandoff(params: {
  cwd: string
  statusHttpMcpEnabled: boolean | undefined
  supportsLoadSession?: boolean
  enableHttpMcp: boolean
  allowFullLegacy?: boolean
  extraMcpServers?: AcpExtraMcpServerSpec[]
  mountedRef: RefObject<boolean>
  fetchMcpStatus: () => Promise<LocalMcpStatus | null>
  clearSavedDraftsForSlot: (slotTranscript: readonly { id: string }[]) => void
  applyStatusSnapshot: (st: AcpStatusSnapshot) => void
  applySessionCreated: (
    res: AcpSessionResult,
    systemMessage?: string,
    slot?: AcpRoleSlotId,
    options?: { preserveTranscript?: boolean },
  ) => void
  appendSystemMessage: (text: string, slot?: AcpRoleSlotId) => void
  setActiveSlot: (slot: AcpRoleSlotId) => void
  setMcpStatus: Dispatch<SetStateAction<LocalMcpStatus | null>>
  t: TFunction
}): Promise<{ attachedLocalMcp: boolean; aborted: boolean }> {
  const {
    cwd, statusHttpMcpEnabled, supportsLoadSession, enableHttpMcp, allowFullLegacy, extraMcpServers,
    mountedRef, fetchMcpStatus, clearSavedDraftsForSlot, applyStatusSnapshot,
    applySessionCreated, appendSystemMessage, setActiveSlot, setMcpStatus, t,
  } = params
  const hasExtraMcp = Boolean(extraMcpServers && extraMcpServers.length > 0)
  const writerSlot = useAntigravityAcpStore.getState().slots.writer
  if (writerSlot.sessionId && !writerSlot.localMcpStale) {
    const switched = await switchAntigravityAcpSlot("writer")
    if (!mountedRef.current) return { attachedLocalMcp: false, aborted: true }
    if (switched && typeof switched === "object" && "connected" in switched) {
      applyStatusSnapshot(switched)
    }
    if (useAntigravityAcpStore.getState().activeSlot !== "writer") {
      setActiveSlot("writer")
    }
    const latestWriter = useAntigravityAcpStore.getState().slots.writer
    appendSystemMessage(
      t("antigravityAcp.handoff.writerReused", {
        sessionId: writerSlot.sessionId.slice(0, 8),
      }),
      "writer",
    )
    return { attachedLocalMcp: latestWriter.attachedLocalMcp, aborted: false }
  }

  const attachLocalMcp = statusHttpMcpEnabled ?? enableHttpMcp
  const effectiveAllowFullLegacy = Boolean(allowFullLegacy) && writerSlot.mcpProfile === "full-legacy"
  const profileArg = resolveEffectiveSlotProfileArg("writer", writerSlot.mcpProfile, effectiveAllowFullLegacy)
  let res: AcpSessionResult | null = null
  let preserved = false
  if (writerSlot.sessionId && writerSlot.localMcpStale && supportsLoadSession === true) {
    try {
      res = hasExtraMcp
        ? await loadAntigravityAcpSession(
            writerSlot.sessionId,
            cwd,
            attachLocalMcp,
            profileArg,
            "writer",
            effectiveAllowFullLegacy ? true : undefined,
            extraMcpServers,
          )
        : effectiveAllowFullLegacy
          ? await loadAntigravityAcpSession(writerSlot.sessionId, cwd, attachLocalMcp, profileArg, "writer", true)
          : await loadAntigravityAcpSession(writerSlot.sessionId, cwd, attachLocalMcp, profileArg, "writer")
      preserved = true
    } catch (loadErr) {
      logger.warn("antigravity-acp", "lossless writer load_session failed; creating new session", {
        error: toErrorMessage(loadErr),
      })
    }
  }
  if (!res) {
    res = hasExtraMcp
      ? await createAntigravityAcpSession(
          cwd,
          attachLocalMcp,
          profileArg,
          "writer",
          effectiveAllowFullLegacy ? true : undefined,
          extraMcpServers,
        )
      : effectiveAllowFullLegacy
        ? await createAntigravityAcpSession(cwd, attachLocalMcp, profileArg, "writer", true)
        : await createAntigravityAcpSession(cwd, attachLocalMcp, profileArg, "writer")
  }
  const latestMcp = await fetchMcpStatus()
  if (mountedRef.current) {
    if (latestMcp) setMcpStatus(latestMcp)
    if (!preserved) clearSavedDraftsForSlot(writerSlot.transcript)
  }
  const sysMsg = preserved
    ? t("antigravityAcp.sessionRefreshedLossless", { sessionId: res.sessionId.slice(0, 8) })
    : res.attachedLocalMcp
      ? t("antigravityAcp.sessionStartedWithMcp", { sessionId: res.sessionId.slice(0, 8) })
      : t("antigravityAcp.sessionStarted", { sessionId: res.sessionId.slice(0, 8) })
  if (preserved) {
    applySessionCreated(res, sysMsg, "writer", { preserveTranscript: true })
  } else {
    applySessionCreated(res, sysMsg, "writer")
  }
  return { attachedLocalMcp: res.attachedLocalMcp, aborted: false }
}

/** Reviewer [RO] -> Writer revision handoff (strictly pre-fill only, never auto-sent). */
export async function runHandOffReviewerToWriterAction(params: {
  connected: boolean
  busy: boolean
  writerPrompting: boolean
  workspacePath: string
  projectPath: string | undefined
  statusHttpMcpEnabled: boolean | undefined
  supportsLoadSession?: boolean
  enableHttpMcp: boolean
  allowFullLegacy?: boolean
  extraMcpServers?: AcpExtraMcpServerSpec[]
  language: string
  mountedRef: RefObject<boolean>
  promptInputRef: RefObject<HTMLTextAreaElement | null>
  fetchMcpStatus: () => Promise<LocalMcpStatus | null>
  clearSavedDraftsForSlot: (slotTranscript: readonly { id: string }[]) => void
  applyStatusSnapshot: (st: AcpStatusSnapshot) => void
  applySessionCreated: (
    res: AcpSessionResult,
    systemMessage?: string,
    slot?: AcpRoleSlotId,
    options?: { preserveTranscript?: boolean },
  ) => void
  appendSystemMessage: (text: string, slot?: AcpRoleSlotId) => void
  setActiveSlot: (slot: AcpRoleSlotId) => void
  setAuthRequired: (required: boolean) => void
  setBusy: Dispatch<SetStateAction<boolean>>
  setError: (error: string | null) => void
  setMcpStatus: Dispatch<SetStateAction<LocalMcpStatus | null>>
  setSlotComposerText: (slot: AcpRoleSlotId, text: string) => void
  t: TFunction
}) {
  const {
    connected, busy, writerPrompting, workspacePath, projectPath,
    statusHttpMcpEnabled, supportsLoadSession, enableHttpMcp, allowFullLegacy, extraMcpServers,
    language, mountedRef, promptInputRef, fetchMcpStatus, clearSavedDraftsForSlot,
    applyStatusSnapshot, applySessionCreated, appendSystemMessage, setActiveSlot,
    setAuthRequired, setBusy, setError, setMcpStatus, setSlotComposerText, t,
  } = params
  if (!connected || busy || writerPrompting) return
  const cwd = workspacePath.trim()
  if (!cwd) {
    setError(t("antigravityAcp.workspaceRequired"))
    return
  }
  setBusy(true)
  setError(null)
  try {
    const trimmedProjectPath = projectPath?.trim()
    const drafts = trimmedProjectPath
      ? await listChapterDrafts(trimmedProjectPath).catch((err: unknown) => {
          logger.warn("antigravity-acp", "listChapterDrafts failed during reviewer-to-writer handoff", {
            error: toErrorMessage(err),
          })
          return []
        })
      : []
    const latestPending = drafts
      .filter((d) => d.status !== "saved" && d.status !== "failed")
      .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))[0]
    const storeSnapshot = useAntigravityAcpStore.getState()
    const reviewerVerdict = extractLatestAssistantSummary(storeSnapshot.slots.reviewer.transcript)
    const architectAudit = extractLatestAssistantSummary(storeSnapshot.slots.architect.transcript)
    const prepareId = extractLatestPrepareId(storeSnapshot.slots.writer.transcript)

    const { attachedLocalMcp, aborted } = await ensureWriterSlotReadyForHandoff({
      cwd,
      statusHttpMcpEnabled,
      supportsLoadSession,
      enableHttpMcp,
      allowFullLegacy,
      extraMcpServers,
      mountedRef,
      fetchMcpStatus,
      clearSavedDraftsForSlot,
      applyStatusSnapshot,
      applySessionCreated,
      appendSystemMessage,
      setActiveSlot,
      setMcpStatus,
      t,
    })
    if (aborted) return

    const prompt = buildWriterRevisionHandoffPrompt(
      {
        draftId: latestPending?.id ?? null,
        chapterName: latestPending?.chapterName ?? null,
        prepareId,
        reviewerVerdict,
        architectAudit,
        mechanicalGateSummary: summarizeDraftGateStatus(latestPending, language),
        attachedLocalMcp,
      },
      language,
    )
    setSlotComposerText("writer", prompt)
    if (mountedRef.current) promptInputRef.current?.focus()
  } catch (e) {
    const msg = toErrorMessage(e)
    if (isAcpAuthRequiredError(msg)) setAuthRequired(true)
    if (mountedRef.current) setError(msg)
  } finally {
    if (mountedRef.current) setBusy(false)
  }
}

/** Architect -> Writer drafting handoff (strictly pre-fill only, never auto-sent). */
export async function runHandOffArchitectToWriterAction(params: {
  connected: boolean
  busy: boolean
  writerPrompting: boolean
  workspacePath: string
  chapterNextChapter: number
  statusHttpMcpEnabled: boolean | undefined
  supportsLoadSession?: boolean
  enableHttpMcp: boolean
  allowFullLegacy?: boolean
  extraMcpServers?: AcpExtraMcpServerSpec[]
  language: string
  mountedRef: RefObject<boolean>
  promptInputRef: RefObject<HTMLTextAreaElement | null>
  fetchMcpStatus: () => Promise<LocalMcpStatus | null>
  clearSavedDraftsForSlot: (slotTranscript: readonly { id: string }[]) => void
  applyStatusSnapshot: (st: AcpStatusSnapshot) => void
  applySessionCreated: (
    res: AcpSessionResult,
    systemMessage?: string,
    slot?: AcpRoleSlotId,
    options?: { preserveTranscript?: boolean },
  ) => void
  appendSystemMessage: (text: string, slot?: AcpRoleSlotId) => void
  setActiveSlot: (slot: AcpRoleSlotId) => void
  setAuthRequired: (required: boolean) => void
  setBusy: Dispatch<SetStateAction<boolean>>
  setError: (error: string | null) => void
  setMcpStatus: Dispatch<SetStateAction<LocalMcpStatus | null>>
  setSlotComposerText: (slot: AcpRoleSlotId, text: string) => void
  t: TFunction
}) {
  const {
    connected, busy, writerPrompting, workspacePath, chapterNextChapter,
    statusHttpMcpEnabled, supportsLoadSession, enableHttpMcp, allowFullLegacy, extraMcpServers,
    language, mountedRef, promptInputRef, fetchMcpStatus, clearSavedDraftsForSlot,
    applyStatusSnapshot, applySessionCreated, appendSystemMessage, setActiveSlot,
    setAuthRequired, setBusy, setError, setMcpStatus, setSlotComposerText, t,
  } = params
  if (!connected || busy || writerPrompting) return
  const cwd = workspacePath.trim()
  if (!cwd) {
    setError(t("antigravityAcp.workspaceRequired"))
    return
  }
  setBusy(true)
  setError(null)
  try {
    const architectBrief = extractLatestAssistantSummary(
      useAntigravityAcpStore.getState().slots.architect.transcript,
    )
    const { attachedLocalMcp, aborted } = await ensureWriterSlotReadyForHandoff({
      cwd,
      statusHttpMcpEnabled,
      supportsLoadSession,
      enableHttpMcp,
      allowFullLegacy,
      extraMcpServers,
      mountedRef,
      fetchMcpStatus,
      clearSavedDraftsForSlot,
      applyStatusSnapshot,
      applySessionCreated,
      appendSystemMessage,
      setActiveSlot,
      setMcpStatus,
      t,
    })
    if (aborted) return

    const prompt = buildArchitectToWriterHandoffPrompt(
      {
        chapterNumber: chapterNextChapter,
        architectBrief,
        attachedLocalMcp,
      },
      language,
    )
    setSlotComposerText("writer", prompt)
    if (mountedRef.current) promptInputRef.current?.focus()
  } catch (e) {
    const msg = toErrorMessage(e)
    if (isAcpAuthRequiredError(msg)) setAuthRequired(true)
    if (mountedRef.current) setError(msg)
  } finally {
    if (mountedRef.current) setBusy(false)
  }
}

async function ensureArchitectSlotReadyForParallelAudit(params: {
  cwd: string
  statusHttpMcpEnabled: boolean | undefined
  supportsLoadSession?: boolean
  enableHttpMcp: boolean
  extraMcpServers?: AcpExtraMcpServerSpec[]
  mountedRef: RefObject<boolean>
  fetchMcpStatus: () => Promise<LocalMcpStatus | null>
  clearSavedDraftsForSlot: (slotTranscript: readonly { id: string }[]) => void
  applyStatusSnapshot: (st: AcpStatusSnapshot) => void
  applySessionCreated: (
    res: AcpSessionResult,
    systemMessage?: string,
    slot?: AcpRoleSlotId,
    options?: { preserveTranscript?: boolean },
  ) => void
  setActiveSlot: (slot: AcpRoleSlotId) => void
  setMcpStatus: Dispatch<SetStateAction<LocalMcpStatus | null>>
  t: TFunction
}): Promise<boolean> {
  const {
    cwd, statusHttpMcpEnabled, supportsLoadSession, enableHttpMcp, extraMcpServers,
    mountedRef, fetchMcpStatus, clearSavedDraftsForSlot, applyStatusSnapshot,
    applySessionCreated, setActiveSlot, setMcpStatus, t,
  } = params
  const architectSlot = useAntigravityAcpStore.getState().slots.architect
  if (architectSlot.sessionId && !architectSlot.localMcpStale) {
    return true
  }
  const hasExtraMcp = Boolean(extraMcpServers && extraMcpServers.length > 0)
  const attachLocalMcp = statusHttpMcpEnabled ?? enableHttpMcp
  let res: AcpSessionResult | null = null
  let preserved = false
  if (architectSlot.sessionId && architectSlot.localMcpStale && supportsLoadSession === true) {
    try {
      res = hasExtraMcp
        ? await loadAntigravityAcpSession(
            architectSlot.sessionId,
            cwd,
            attachLocalMcp,
            "architect",
            "architect",
            undefined,
            extraMcpServers,
          )
        : await loadAntigravityAcpSession(
            architectSlot.sessionId,
            cwd,
            attachLocalMcp,
            "architect",
            "architect",
          )
      preserved = true
    } catch (loadErr) {
      logger.warn("antigravity-acp", "lossless architect load_session failed; creating new session", {
        error: toErrorMessage(loadErr),
      })
    }
  }
  if (!res) {
    res = hasExtraMcp
      ? await createAntigravityAcpSession(cwd, attachLocalMcp, "architect", "architect", undefined, extraMcpServers)
      : await createAntigravityAcpSession(cwd, attachLocalMcp, "architect", "architect")
  }
  if (!mountedRef.current) return false
  const latestMcp = await fetchMcpStatus()
  if (mountedRef.current) {
    if (latestMcp) setMcpStatus(latestMcp)
    if (!preserved) clearSavedDraftsForSlot(architectSlot.transcript)
  }
  const sysMsg = preserved
    ? t("antigravityAcp.sessionRefreshedLossless", { sessionId: res.sessionId.slice(0, 8) })
    : res.attachedLocalMcp
      ? t("antigravityAcp.sessionStartedWithMcp", { sessionId: res.sessionId.slice(0, 8) })
      : t("antigravityAcp.sessionStarted", { sessionId: res.sessionId.slice(0, 8) })
  if (preserved) {
    applySessionCreated(res, sysMsg, "architect", { preserveTranscript: true })
  } else {
    applySessionCreated(res, sysMsg, "architect")
  }
  const switchedBack = await switchAntigravityAcpSlot("reviewer")
  if (!mountedRef.current) return false
  if (switchedBack && typeof switchedBack === "object" && "connected" in switchedBack) {
    applyStatusSnapshot(switchedBack)
  }
  if (useAntigravityAcpStore.getState().activeSlot !== "reviewer") {
    setActiveSlot("reviewer")
  }
  return true
}

/**
 * Prepare BOTH Reviewer [RO] and Architect slots concurrently for parallel
 * audit fan-out (strictly pre-fill only, `autoSend: false`).
 */
export async function runPrepareParallelAuditAction(params: {
  connected: boolean
  busy: boolean
  reviewerPrompting: boolean
  workspacePath: string
  projectPath: string | undefined
  chapterNextChapter: number
  statusHttpMcpEnabled: boolean | undefined
  supportsLoadSession?: boolean
  enableHttpMcp: boolean
  extraMcpServers?: AcpExtraMcpServerSpec[]
  language: string
  mountedRef: RefObject<boolean>
  promptInputRef: RefObject<HTMLTextAreaElement | null>
  fetchMcpStatus: () => Promise<LocalMcpStatus | null>
  clearSavedDraftsForSlot: (slotTranscript: readonly { id: string }[]) => void
  applyStatusSnapshot: (st: AcpStatusSnapshot) => void
  applySessionCreated: (
    res: AcpSessionResult,
    systemMessage?: string,
    slot?: AcpRoleSlotId,
    options?: { preserveTranscript?: boolean },
  ) => void
  appendSystemMessage: (text: string, slot?: AcpRoleSlotId) => void
  setActiveSlot: (slot: AcpRoleSlotId) => void
  setAuthRequired: (required: boolean) => void
  setBusy: Dispatch<SetStateAction<boolean>>
  setError: (error: string | null) => void
  setMcpStatus: Dispatch<SetStateAction<LocalMcpStatus | null>>
  setSlotComposerText: (slot: AcpRoleSlotId, text: string) => void
  t: TFunction
}) {
  const {
    workspacePath, projectPath, chapterNextChapter, statusHttpMcpEnabled, supportsLoadSession,
    enableHttpMcp, extraMcpServers, language, mountedRef, promptInputRef, fetchMcpStatus,
    clearSavedDraftsForSlot, applyStatusSnapshot, applySessionCreated, setActiveSlot,
    setAuthRequired, setBusy, setError, setMcpStatus, setSlotComposerText, appendSystemMessage, t,
  } = params
  const reviewerReady = await runHandOffToReviewerAction(params)
  if (!reviewerReady || !mountedRef.current) return
  const cwd = workspacePath.trim()
  setBusy(true)
  try {
    const architectReady = await ensureArchitectSlotReadyForParallelAudit({
      cwd,
      statusHttpMcpEnabled,
      supportsLoadSession,
      enableHttpMcp,
      extraMcpServers,
      mountedRef,
      fetchMcpStatus,
      clearSavedDraftsForSlot,
      applyStatusSnapshot,
      applySessionCreated,
      setActiveSlot,
      setMcpStatus,
      t,
    })
    if (!architectReady || !mountedRef.current) return
    const trimmedProjectPath = projectPath?.trim()
    const drafts = trimmedProjectPath
      ? await listChapterDrafts(trimmedProjectPath).catch((err: unknown) => {
          logger.warn("antigravity-acp", "listChapterDrafts failed during parallel audit prep", {
            error: toErrorMessage(err),
          })
          return []
        })
      : []
    const latestPending = drafts
      .filter((d) => d.status !== "saved" && d.status !== "failed")
      .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))[0]
    setSlotComposerText(
      "architect",
      buildArchitectParallelAuditPrompt(
        {
          draftId: latestPending?.id ?? null,
          chapterName: latestPending?.chapterName ?? null,
          chapterNumber: chapterNextChapter,
        },
        language,
      ),
    )
    appendSystemMessage(t("antigravityAcp.handoff.parallelAuditPrepared"), "reviewer")
    if (mountedRef.current) promptInputRef.current?.focus()
  } catch (e) {
    const msg = toErrorMessage(e)
    if (isAcpAuthRequiredError(msg)) setAuthRequired(true)
    if (mountedRef.current) setError(msg)
  } finally {
    if (mountedRef.current) setBusy(false)
  }
}
