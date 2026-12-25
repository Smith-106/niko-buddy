// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 写作编辑器（WritingTextarea）的 `/` Slash Command 状态与键盘控制 Hook。
 */

import { useCallback, useMemo, useState, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from "react"
import type { ChapterBodySelection, ChapterSelectionAction } from "@/lib/chapter-selection"
import { isImeComposing } from "@/lib/keyboard-utils"
import {
  computeWikilinkPopoverPosition,
  type WikilinkPopoverPosition,
} from "./wikilink-autocomplete"
import {
  applySlashCommandInsert,
  buildParagraphSelectionAfterSlashStrip,
  detectActiveSlashTrigger,
  filterSlashCommands,
  type ActiveSlashTrigger,
  type EditorSlashCommand,
} from "./editor-slash-commands"
import { useWritingWikilinkAutocomplete } from "./use-writing-wikilink-autocomplete"
import type { RecordSnapshotOptions, WritingUndoSnapshot } from "./writing-undo-history"

export interface UseEditorSlashCommandsParams {
  readonly value: string
  readonly heading: string
  readonly textareaRef: RefObject<HTMLTextAreaElement | null>
  readonly setValue: (next: string) => void
  readonly markDirty: () => void
  readonly rebuild: (heading: string, body: string) => void
  readonly recordSnapshot?: (snapshot: WritingUndoSnapshot, options?: RecordSnapshotOptions) => void
  readonly scheduleRaf: (key: "enter", fn: () => void) => void
  readonly resize: () => void
  readonly onSelectionAction?: (action: ChapterSelectionAction, selection: ChapterBodySelection) => void
  readonly selectionActionDisabled?: boolean
}

export function useEditorSlashCommands(params: UseEditorSlashCommandsParams) {
  const {
    value,
    heading,
    textareaRef,
    setValue,
    markDirty,
    rebuild,
    recordSnapshot,
    scheduleRaf,
    resize,
    onSelectionAction,
    selectionActionDisabled = false,
  } = params

  const [trigger, setTrigger] = useState<ActiveSlashTrigger | null>(null)
  const [position, setPosition] = useState<WikilinkPopoverPosition | null>(null)
  const [activeIndex, setActiveIndex] = useState(0)

  const allowAiActions = Boolean(onSelectionAction && !selectionActionDisabled)

  const commands = useMemo(
    () => (trigger ? filterSlashCommands(trigger.query, { allowAiActions }) : []),
    [allowAiActions, trigger],
  )

  const dismiss = useCallback(() => {
    setTrigger(null)
    setPosition(null)
    setActiveIndex(0)
  }, [])

  const syncFromTextarea = useCallback((nextText: string, el: HTMLTextAreaElement | null) => {
    if (!el) {
      dismiss()
      return
    }
    const cursor = el.selectionStart ?? nextText.length
    const detected = detectActiveSlashTrigger(nextText, cursor)
    if (!detected) {
      dismiss()
      return
    }
    setTrigger(detected)
    setActiveIndex(0)
    setPosition(computeWikilinkPopoverPosition(el, detected.start))
  }, [dismiss])

  const executeCommand = useCallback((command: EditorSlashCommand) => {
    if (!trigger) return
    const el = textareaRef.current

    if (command.category === "ai" && command.aiAction) {
      if (!onSelectionAction || selectionActionDisabled) {
        dismiss()
        return
      }
      recordSnapshot?.({ value, start: trigger.start, end: trigger.end }, { forceCommit: true })
      const { strippedText, selection } = buildParagraphSelectionAfterSlashStrip(value, trigger)
      setValue(strippedText)
      markDirty()
      rebuild(heading, strippedText)
      dismiss()
      scheduleRaf("enter", () => {
        if (el) {
          el.focus()
          const caret = Math.min(trigger.start, strippedText.length)
          el.setSelectionRange(caret, caret)
        }
        resize()
      })
      if (selection) {
        onSelectionAction(command.aiAction, selection)
      }
      return
    }

    recordSnapshot?.({ value, start: trigger.start, end: trigger.end }, { forceCommit: true })
    const { nextText, nextCaret } = applySlashCommandInsert(value, trigger, command)
    setValue(nextText)
    markDirty()
    rebuild(heading, nextText)
    dismiss()
    scheduleRaf("enter", () => {
      if (el) {
        el.focus()
        el.setSelectionRange(nextCaret, nextCaret)
      }
      resize()
    })
  }, [
    dismiss,
    heading,
    markDirty,
    onSelectionAction,
    rebuild,
    recordSnapshot,
    resize,
    scheduleRaf,
    selectionActionDisabled,
    setValue,
    textareaRef,
    trigger,
    value,
  ])

  const handleKeyDown = useCallback((event: ReactKeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (!trigger || isImeComposing(event)) return false
    if (event.key === "Escape") {
      event.preventDefault()
      dismiss()
      return true
    }
    if (commands.length === 0) return false
    if (event.key === "ArrowDown") {
      event.preventDefault()
      setActiveIndex((prev) => (prev + 1) % commands.length)
      return true
    }
    if (event.key === "ArrowUp") {
      event.preventDefault()
      setActiveIndex((prev) => (prev - 1 + commands.length) % commands.length)
      return true
    }
    if (event.key === "Enter" || event.key === "Tab") {
      const chosen = commands[Math.min(activeIndex, commands.length - 1)]
      if (!chosen) return false
      event.preventDefault()
      executeCommand(chosen)
      return true
    }
    return false
  }, [activeIndex, commands, dismiss, executeCommand, trigger])

  return {
    isOpen: Boolean(trigger && position),
    query: trigger?.query ?? "",
    position,
    commands,
    activeIndex: Math.min(activeIndex, Math.max(0, commands.length - 1)),
    setActiveIndex,
    syncFromTextarea,
    executeCommand,
    dismiss,
    handleKeyDown,
  }
}

/**
 * 组合 `[[` 双链补全与 `/` Slash 命令，避免 `WritingTextarea` 膨胀。
 */
export function useWritingAutocompleteOverlays(params: UseEditorSlashCommandsParams) {
  const wikilink = useWritingWikilinkAutocomplete(params)
  const slash = useEditorSlashCommands(params)

  const syncFromTextarea = useCallback((nextText: string, el: HTMLTextAreaElement | null) => {
    wikilink.syncFromTextarea(nextText, el)
    slash.syncFromTextarea(nextText, el)
  }, [slash, wikilink])

  const dismissAll = useCallback(() => {
    wikilink.dismiss()
    slash.dismiss()
  }, [slash, wikilink])

  const handleKeyDown = useCallback((event: ReactKeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (wikilink.handleKeyDown(event)) return true
    return slash.handleKeyDown(event)
  }, [slash, wikilink])

  return {
    wikilink,
    slash,
    syncFromTextarea,
    dismissAll,
    handleKeyDown,
  }
}
