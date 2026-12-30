// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

/**
 * Interactive `/` slash command & skill autocomplete palette and `@` workspace
 * file mention palette for the Antigravity ACP composer.
 *
 * Strictly client-side UI assistance — selecting an item only edits the draft
 * composer text or pending attachment chips and never auto-sends prompts.
 */

import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useState,
  type KeyboardEvent,
  type RefObject,
} from "react"
import type { TFunction } from "i18next"
import { FileCode2, Sparkles, Terminal } from "lucide-react"
import type {
  AcpAvailableCommand,
  AcpPromptImageAttachment,
} from "@/lib/antigravity-acp-client"
import {
  useAcpComposerAttachments,
  type PendingAttachedFile,
} from "./antigravity-acp-composer-attachments"
import {
  detectActiveComposerTrigger,
  filterSlashCommands,
  filterWorkspaceFiles,
  replaceComposerTriggerSlice,
  type WorkspaceFileEntry,
} from "./antigravity-acp-context-helpers"

export interface AcpSlashCommandPaletteProps {
  commands: readonly AcpAvailableCommand[]
  selectedIndex: number
  onSelect: (commandName: string) => void
  t: TFunction
}

export const AcpSlashCommandPalette = memo(function AcpSlashCommandPalette({
  commands,
  selectedIndex,
  onSelect,
  t,
}: AcpSlashCommandPaletteProps) {
  if (commands.length === 0) return null
  return (
    <div
      role="listbox"
      aria-label={t("antigravityAcp.palette.slashTitle")}
      data-testid="acp-slash-palette"
      className="max-h-52 overflow-y-auto rounded-md border border-border bg-popover p-1 text-xs shadow-md"
    >
      <div className="flex items-center gap-1.5 px-2 py-1 text-[0.625rem] font-medium text-muted-foreground">
        <Terminal className="h-3 w-3 text-primary" aria-hidden="true" />
        <span>{t("antigravityAcp.palette.slashTitle")}</span>
        <span className="ml-auto font-normal opacity-80">
          {t("antigravityAcp.palette.keyboardHint")}
        </span>
      </div>
      {commands.map((cmd, idx) => {
        const active = idx === selectedIndex
        return (
          <button
            key={cmd.name}
            type="button"
            role="option"
            aria-selected={active}
            data-testid={`acp-slash-item-${cmd.name.toLowerCase()}`}
            onMouseDown={(e) => {
              e.preventDefault()
              onSelect(cmd.name)
            }}
            className={`flex w-full items-center justify-between gap-2 rounded px-2 py-1.5 text-left transition-colors ${
              active
                ? "bg-primary/15 text-foreground"
                : "text-foreground/90 hover:bg-muted/70"
            }`}
          >
            <span className="inline-flex shrink-0 items-center gap-1 font-mono font-medium text-primary">
              <Sparkles className="h-3 w-3 shrink-0" aria-hidden="true" />
              /{cmd.name}
            </span>
            {cmd.description && (
              <span className="min-w-0 truncate text-[0.6875rem] text-muted-foreground">
                {cmd.description}
              </span>
            )}
          </button>
        )
      })}
    </div>
  )
})

export interface AcpFileMentionPaletteProps {
  files: readonly WorkspaceFileEntry[]
  selectedIndex: number
  onSelect: (entry: WorkspaceFileEntry) => void
  t: TFunction
}

export const AcpFileMentionPalette = memo(function AcpFileMentionPalette({
  files,
  selectedIndex,
  onSelect,
  t,
}: AcpFileMentionPaletteProps) {
  if (files.length === 0) return null
  return (
    <div
      role="listbox"
      aria-label={t("antigravityAcp.palette.mentionTitle")}
      data-testid="acp-mention-palette"
      className="max-h-52 overflow-y-auto rounded-md border border-border bg-popover p-1 text-xs shadow-md"
    >
      <div className="flex items-center gap-1.5 px-2 py-1 text-[0.625rem] font-medium text-muted-foreground">
        <FileCode2 className="h-3 w-3 text-primary" aria-hidden="true" />
        <span>{t("antigravityAcp.palette.mentionTitle")}</span>
        <span className="ml-auto font-normal opacity-80">
          {t("antigravityAcp.palette.keyboardHint")}
        </span>
      </div>
      {files.map((entry, idx) => {
        const active = idx === selectedIndex
        return (
          <button
            key={entry.path}
            type="button"
            role="option"
            aria-selected={active}
            data-testid={`acp-mention-item-${idx}`}
            onMouseDown={(e) => {
              e.preventDefault()
              onSelect(entry)
            }}
            className={`flex w-full items-center justify-between gap-2 rounded px-2 py-1.5 text-left transition-colors ${
              active
                ? "bg-primary/15 text-foreground"
                : "text-foreground/90 hover:bg-muted/70"
            }`}
          >
            <span className="shrink-0 font-medium text-foreground">{entry.name}</span>
            <span className="min-w-0 truncate font-mono text-[0.625rem] text-muted-foreground">
              {entry.relativePath}
            </span>
          </button>
        )
      })}
    </div>
  )
})

export interface AcpPromptAttachmentsPayload {
  images?: AcpPromptImageAttachment[]
  extraFiles?: PendingAttachedFile[]
}

function useAcpComposerPaletteState(params: {
  availableCommands: readonly AcpAvailableCommand[]
  composerText: string
  workspaceFiles: readonly WorkspaceFileEntry[]
}) {
  const { availableCommands, composerText, workspaceFiles } = params
  const [caretPos, setCaretPos] = useState(0)
  const [paletteIndex, setPaletteIndex] = useState(0)
  const [paletteDismissed, setPaletteDismissed] = useState(false)

  useEffect(() => {
    setPaletteDismissed(false)
    setPaletteIndex(0)
  }, [composerText])

  const activeTrigger = useMemo(
    () => (paletteDismissed ? null : detectActiveComposerTrigger(composerText, caretPos)),
    [caretPos, composerText, paletteDismissed],
  )
  const matchedCommands = useMemo(
    () =>
      activeTrigger?.kind === "slash"
        ? filterSlashCommands(availableCommands, activeTrigger.query)
        : [],
    [activeTrigger, availableCommands],
  )
  const matchedFiles = useMemo(
    () =>
      activeTrigger?.kind === "mention"
        ? filterWorkspaceFiles(workspaceFiles, activeTrigger.query)
        : [],
    [activeTrigger, workspaceFiles],
  )
  const paletteCount =
    activeTrigger?.kind === "slash"
      ? matchedCommands.length
      : activeTrigger?.kind === "mention"
        ? matchedFiles.length
        : 0
  const safePaletteIndex = paletteCount > 0 ? Math.min(paletteIndex, paletteCount - 1) : 0

  return {
    activeTrigger,
    matchedCommands,
    matchedFiles,
    paletteCount,
    safePaletteIndex,
    setCaretPos,
    setPaletteDismissed,
    setPaletteIndex,
  }
}

function dispatchPaletteKeyDown(params: {
  e: KeyboardEvent<HTMLTextAreaElement>
  activeKind: "slash" | "mention" | undefined
  matchedCommands: readonly AcpAvailableCommand[]
  matchedFiles: readonly WorkspaceFileEntry[]
  paletteCount: number
  safePaletteIndex: number
  setPaletteIndex: (updater: (prev: number) => number) => void
  setPaletteDismissed: (v: boolean) => void
  handleSelectSlashCommand: (cmd: string) => void
  handleSelectMentionFile: (entry: WorkspaceFileEntry) => void
  submitWithAttachments: () => void
}) {
  const {
    e, activeKind, matchedCommands, matchedFiles, paletteCount, safePaletteIndex,
    setPaletteIndex, setPaletteDismissed, handleSelectSlashCommand, handleSelectMentionFile,
    submitWithAttachments,
  } = params
  if (paletteCount > 0) {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault()
      const delta = e.key === "ArrowDown" ? 1 : -1
      setPaletteIndex((prev) => (prev + delta + paletteCount) % paletteCount)
      return
    }
    if (e.key === "Escape") {
      e.preventDefault()
      setPaletteDismissed(true)
      return
    }
    if ((e.key === "Enter" && !e.ctrlKey && !e.metaKey) || e.key === "Tab") {
      e.preventDefault()
      if (activeKind === "slash" && matchedCommands[safePaletteIndex]) {
        handleSelectSlashCommand(matchedCommands[safePaletteIndex]!.name)
      } else if (activeKind === "mention" && matchedFiles[safePaletteIndex]) {
        handleSelectMentionFile(matchedFiles[safePaletteIndex]!)
      }
      return
    }
  }
  if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
    e.preventDefault()
    submitWithAttachments()
  }
}

export function useAcpComposerAllround(params: {
  activeSessionId: string | null
  availableCommands: readonly AcpAvailableCommand[]
  composerText: string
  handleSend: (textOverride?: string, attachments?: AcpPromptAttachmentsPayload) => Promise<void>
  onAttachmentError?: (msg: string) => void
  promptInputRef: RefObject<HTMLTextAreaElement | null>
  prompting: boolean
  setComposerText: (text: string) => void
  supportsImagePrompt?: boolean
  workspaceFiles: readonly WorkspaceFileEntry[]
}) {
  const {
    activeSessionId,
    availableCommands,
    composerText,
    handleSend,
    onAttachmentError,
    promptInputRef,
    prompting,
    setComposerText,
    supportsImagePrompt,
    workspaceFiles,
  } = params

  const attachments = useAcpComposerAttachments({ supportsImagePrompt, onAttachmentError })
  const {
    activeTrigger,
    matchedCommands,
    matchedFiles,
    paletteCount,
    safePaletteIndex,
    setCaretPos,
    setPaletteDismissed,
    setPaletteIndex,
  } = useAcpComposerPaletteState({ availableCommands, composerText, workspaceFiles })

  const applyTriggerCompletion = useCallback(
    (replacement: string) => {
      const nextText = activeTrigger
        ? replaceComposerTriggerSlice(composerText, activeTrigger, replacement)
        : `${composerText}${replacement}`
      const nextCaret = activeTrigger ? activeTrigger.start + replacement.length : nextText.length
      setComposerText(nextText)
      setCaretPos(nextCaret)
      setPaletteDismissed(true)
      setPaletteIndex(0)
      promptInputRef.current?.focus()
    },
    [activeTrigger, composerText, promptInputRef, setCaretPos, setComposerText, setPaletteDismissed, setPaletteIndex],
  )

  const handleSelectSlashCommand = useCallback(
    (cmdName: string) => applyTriggerCompletion(`/${cmdName} `),
    [applyTriggerCompletion],
  )

  const handleSelectMentionFile = useCallback(
    (entry: WorkspaceFileEntry) => {
      attachments.addAttachedFile({
        path: entry.path,
        name: entry.name,
        relativePath: entry.relativePath,
      })
      applyTriggerCompletion(`@${entry.name} `)
    },
    [applyTriggerCompletion, attachments],
  )

  const handleInsertMentionTrigger = useCallback(() => {
    const needsSpace = composerText.length > 0 && !/\s$/.test(composerText)
    const nextText = `${composerText}${needsSpace ? " " : ""}@`
    setComposerText(nextText)
    setCaretPos(nextText.length)
    setPaletteDismissed(false)
    setPaletteIndex(0)
    promptInputRef.current?.focus()
  }, [composerText, promptInputRef, setCaretPos, setComposerText, setPaletteDismissed, setPaletteIndex])

  const submitWithAttachments = useCallback(() => {
    const hasImages = attachments.pendingImages.length > 0
    const hasFiles = attachments.pendingFiles.length > 0
    if (!hasImages && !hasFiles) {
      void handleSend(composerText)
      return
    }
    const payload: AcpPromptAttachmentsPayload = {
      ...(hasImages ? { images: attachments.pendingImages } : {}),
      ...(hasFiles ? { extraFiles: attachments.pendingFiles } : {}),
    }
    attachments.clearAttachments()
    void handleSend(composerText, payload)
  }, [attachments, composerText, handleSend])

  const handleKeyDown = useCallback(
    (e: KeyboardEvent<HTMLTextAreaElement>) =>
      dispatchPaletteKeyDown({
        e,
        activeKind: activeTrigger?.kind,
        matchedCommands,
        matchedFiles,
        paletteCount,
        safePaletteIndex,
        setPaletteIndex,
        setPaletteDismissed,
        handleSelectSlashCommand,
        handleSelectMentionFile,
        submitWithAttachments,
      }),
    [
      activeTrigger?.kind,
      handleSelectMentionFile,
      handleSelectSlashCommand,
      matchedCommands,
      matchedFiles,
      paletteCount,
      safePaletteIndex,
      setPaletteDismissed,
      setPaletteIndex,
      submitWithAttachments,
    ],
  )

  const canSend =
    Boolean(activeSessionId) &&
    !prompting &&
    (Boolean(composerText.trim()) || attachments.pendingImages.length > 0)

  return {
    activeTrigger,
    canSend,
    handleAddImageFiles: attachments.handleAddImageFiles,
    handleDrop: attachments.handleDrop,
    handleInsertMentionTrigger,
    handleKeyDown,
    handlePaste: attachments.handlePaste,
    handleRemoveFile: attachments.handleRemoveFile,
    handleRemoveImage: attachments.handleRemoveImage,
    handleSelectMentionFile,
    handleSelectSlashCommand,
    matchedCommands,
    matchedFiles,
    pendingFiles: attachments.pendingFiles,
    pendingImages: attachments.pendingImages,
    safePaletteIndex,
    setCaretPos,
    submitWithAttachments,
  }
}
