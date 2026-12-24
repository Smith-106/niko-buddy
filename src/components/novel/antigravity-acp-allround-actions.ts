// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

/**
 * All-round ACP action runners: reading attached `@file` contexts, forking live
 * sessions (`session/fork`), switching modes (`session/set_mode`), and browsing
 * native `agy` sessions (`session/list`).
 */

import type { Dispatch, RefObject, SetStateAction } from "react"
import type { TFunction } from "i18next"
import { invokeTyped } from "@/lib/tauri-ipc-contracts.generated"
import { isTauri } from "@/lib/platform"
import { logger, toErrorMessage } from "@/lib/utils"
import { listChapterDrafts } from "@/lib/novel/chapter"
import type { AcpTranscriptAttachments } from "@/stores/antigravity-acp-store-helpers"
import {
  isAcpAuthRequiredError,
  type AcpConfigOption,
  type AcpContextAttachMode,
  type AcpEventPayload,
  type AcpExtraMcpServerSpec,
  type AcpPromptImageAttachment,
  type AcpRoleSlotId,
  type AcpSessionResult,
  type McpToolProfile,
} from "@/lib/antigravity-acp-client"
import {
  forkAntigravityAcpSession,
  isReviewerForbiddenMode,
  listAntigravityAcpSessions,
  setAntigravityAcpMode,
  type AcpPromptFileContext,
  type AcpRemoteSessionSummary,
} from "@/lib/antigravity-acp-allround-client"
import {
  resolveEffectiveSlotProfileArg,
  resolveSessionSlotArg,
} from "./antigravity-acp-handoff-helpers"
import { ACP_CONTEXT_MAX_CHARS, truncateSurrogateSafe } from "./antigravity-acp-view-helpers"
import type { PendingAttachedFile } from "./antigravity-acp-composer-attachments"

const MAX_EXTRA_FILE_CHARS = 60_000
const MAX_TOTAL_EXTRA_FILE_CHARS = 240_000

/** Read user-attached `@file` references via Tauri `read_file` with strict char budgets. */
export async function readAttachedFilesAsContexts(
  files: readonly PendingAttachedFile[],
): Promise<AcpPromptFileContext[]> {
  if (!files.length || !isTauri()) return []
  const contexts: AcpPromptFileContext[] = []
  let totalChars = 0
  for (const file of files) {
    if (totalChars >= MAX_TOTAL_EXTRA_FILE_CHARS) break
    const remaining = MAX_TOTAL_EXTRA_FILE_CHARS - totalChars
    try {
      const content = await invokeTyped("read_file", { path: file.path })
      if (!content || !content.trim()) continue
      const limit = Math.min(MAX_EXTRA_FILE_CHARS, remaining)
      const clipped = truncateSurrogateSafe(content, limit).text
      if (!clipped) continue
      totalChars += clipped.length
      contexts.push({
        title: file.relativePath || file.name || file.path,
        text: clipped,
      })
    } catch (err) {
      logger.warn("antigravity-acp", "readAttachedFilesAsContexts failed", {
        path: file.path,
        error: toErrorMessage(err),
      })
    }
  }
  return contexts
}

export async function runForkSessionAction(params: {
  activeSessionId: string | null
  activeSlot: AcpRoleSlotId
  statusActiveSlot: AcpRoleSlotId | undefined
  workspacePath: string
  enableHttpMcp: boolean
  mcpProfile: McpToolProfile
  allowFullLegacy?: boolean
  extraMcpServers?: AcpExtraMcpServerSpec[]
  additionalDirs?: string[]
  busy: boolean
  prompting: boolean
  mountedRef: RefObject<boolean>
  applySessionCreated: (
    res: AcpSessionResult,
    systemMessage?: string,
    slot?: AcpRoleSlotId,
    options?: { preserveTranscript?: boolean },
  ) => void
  setAuthRequired: (required: boolean) => void
  setBusy: Dispatch<SetStateAction<boolean>>
  setError: (error: string | null) => void
  t: TFunction
}): Promise<AcpSessionResult | null> {
  const {
    activeSessionId,
    activeSlot,
    statusActiveSlot,
    workspacePath,
    enableHttpMcp,
    mcpProfile,
    allowFullLegacy,
    extraMcpServers,
    additionalDirs,
    busy,
    prompting,
    mountedRef,
    applySessionCreated,
    setAuthRequired,
    setBusy,
    setError,
    t,
  } = params
  if (!activeSessionId || busy || prompting) return null
  const cwd = workspacePath.trim()
  if (!cwd) {
    setError(t("antigravityAcp.workspaceRequired"))
    return null
  }
  const slotArg = resolveSessionSlotArg(activeSlot, statusActiveSlot)
  const effectiveAllowFullLegacy =
    activeSlot === "writer" && Boolean(allowFullLegacy) && mcpProfile === "full-legacy"
  const profileArg = resolveEffectiveSlotProfileArg(activeSlot, mcpProfile, effectiveAllowFullLegacy)

  setBusy(true)
  setError(null)
  try {
    const res = await forkAntigravityAcpSession({
      sessionId: activeSessionId,
      cwd,
      attachLocalMcp: enableHttpMcp,
      mcpProfile: profileArg,
      slot: slotArg,
      allowFullLegacy: effectiveAllowFullLegacy,
      extraMcpServers: extraMcpServers?.length ? extraMcpServers : undefined,
      additionalDirs: additionalDirs?.length ? additionalDirs : undefined,
    })
    if (!mountedRef.current) return res
    const sysMsg = t("antigravityAcp.allround.sessionForked", {
      sessionId: res.sessionId.slice(0, 8),
      sourceId: activeSessionId.slice(0, 8),
    })
    applySessionCreated(res, sysMsg, activeSlot, { preserveTranscript: true })
    return res
  } catch (e) {
    const msg = toErrorMessage(e)
    if (isAcpAuthRequiredError(msg)) setAuthRequired(true)
    if (mountedRef.current) setError(msg)
    return null
  } finally {
    if (mountedRef.current) setBusy(false)
  }
}

export async function runSetModeAction(params: {
  activeSessionId: string | null
  activeSlot: AcpRoleSlotId
  statusActiveSlot: AcpRoleSlotId | undefined
  modeId: string
  prompting: boolean
  handleAcpEvent: (evt: AcpEventPayload) => void
  setConfigOptions: (
    options: AcpConfigOption[] | ((prev: AcpConfigOption[]) => AcpConfigOption[]),
    slot?: AcpRoleSlotId,
  ) => void
  setError: (error: string | null) => void
  t: TFunction
}): Promise<boolean> {
  const {
    activeSessionId,
    activeSlot,
    statusActiveSlot,
    modeId,
    prompting,
    handleAcpEvent,
    setConfigOptions,
    setError,
    t,
  } = params
  const trimmed = modeId.trim()
  if (!activeSessionId || !trimmed || prompting) return false
  if (activeSlot === "reviewer" && isReviewerForbiddenMode(trimmed)) {
    setError(t("antigravityAcp.allround.reviewerModeLocked", { mode: trimmed }))
    return false
  }
  const slotArg = resolveSessionSlotArg(activeSlot, statusActiveSlot)
  setError(null)
  try {
    await setAntigravityAcpMode(activeSessionId, trimmed, slotArg)
    handleAcpEvent({
      kind: "session_update",
      slot: activeSlot,
      params: {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: "current_mode_update",
          currentModeId: trimmed,
        },
      },
    })
    setConfigOptions(
      (prev) => prev.map((opt) => (opt.id === "mode" ? { ...opt, currentValue: trimmed } : opt)),
      activeSlot,
    )
    return true
  } catch (e) {
    setError(toErrorMessage(e))
    return false
  }
}

export function buildPromptUserAttachments(
  images?: readonly AcpPromptImageAttachment[],
  extraFiles?: readonly PendingAttachedFile[],
): AcpTranscriptAttachments | undefined {
  const imageNames = images?.length
    ? images.map((img, i) => img.name || `image-${i + 1}`)
    : undefined
  const fileNames = extraFiles?.length ? extraFiles.map((f) => f.name) : undefined
  if (!imageNames && !fileNames) return undefined
  return {
    ...(imageNames ? { imageNames } : {}),
    ...(fileNames ? { fileNames } : {}),
  }
}

export async function resolvePromptContextSnippet(params: {
  mode: AcpContextAttachMode
  projectPath?: string
  selectedFile: string | null
  fileContent: string
}): Promise<{ contextTitle: string | null; contextText: string | null }> {
  const { mode, projectPath, selectedFile, fileContent } = params
  if (mode === "selected_file" && selectedFile && fileContent) {
    return {
      contextTitle: selectedFile,
      contextText: truncateSurrogateSafe(fileContent, ACP_CONTEXT_MAX_CHARS).text,
    }
  }
  const trimmedProject = projectPath?.trim()
  if (mode !== "latest_draft" || !trimmedProject) {
    return { contextTitle: null, contextText: null }
  }
  const drafts = await listChapterDrafts(trimmedProject).catch((err: unknown) => {
    logger.warn("antigravity-acp", "listChapterDrafts failed while attaching latest draft", {
      error: toErrorMessage(err),
    })
    return []
  })
  const latestPending = drafts
    .filter((d) => d.status !== "saved" && d.status !== "failed" && d.content?.trim())
    .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))[0]
  if (!latestPending) return { contextTitle: null, contextText: null }
  return {
    contextTitle: `[Draft] ${latestPending.chapterName}`,
    contextText: truncateSurrogateSafe(latestPending.content, ACP_CONTEXT_MAX_CHARS).text,
  }
}

export async function runListRemoteSessionsAction(
  cwd: string,
  slot?: AcpRoleSlotId,
): Promise<AcpRemoteSessionSummary[]> {
  const trimmed = cwd.trim()
  if (!trimmed || !isTauri()) return []
  return listAntigravityAcpSessions(trimmed, slot)
}
