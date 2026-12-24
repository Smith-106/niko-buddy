// SPDX-License-Identifier: GPL-3.0-only
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MutableRefObject,
  type RefObject,
} from "react"
import { useTranslation } from "react-i18next"
import { Sparkles, X } from "lucide-react"
import type { ChapterBodySelection, ChapterSelectionAction } from "@/lib/chapter-selection"
import { isImeComposing } from "@/lib/keyboard-utils"
import type { FloatingToolbarPosition } from "./selection-toolbar-position"

export interface SelectionTransformOptions {
  customInstruction?: string
}

export interface UseEditorInlineAiParams {
  textareaRef: RefObject<HTMLTextAreaElement | null>
  valueRef: MutableRefObject<string>
  selection: ChapterBodySelection | null
  toolbarPosition: FloatingToolbarPosition | null
  selectionActionDisabled: boolean
  onSelectionAction?: (
    action: ChapterSelectionAction,
    selection: ChapterBodySelection,
    options?: SelectionTransformOptions,
  ) => void
  computeSelectionPosition: (
    textarea: HTMLTextAreaElement,
    start: number,
    end: number,
  ) => FloatingToolbarPosition | null
}

export function useEditorInlineAi(params: UseEditorInlineAiParams) {
  const {
    textareaRef,
    valueRef,
    selection,
    toolbarPosition,
    selectionActionDisabled,
    onSelectionAction,
    computeSelectionPosition,
  } = params

  const [isOpen, setIsOpen] = useState(false)
  const [activeSelection, setActiveSelection] = useState<ChapterBodySelection | null>(null)
  const [anchorPosition, setAnchorPosition] = useState<FloatingToolbarPosition | null>(null)
  const [instruction, setInstruction] = useState("")

  const close = useCallback(
    (restoreFocus = false) => {
      setIsOpen(false)
      setActiveSelection(null)
      setAnchorPosition(null)
      setInstruction("")
      if (restoreFocus) {
        textareaRef.current?.focus({ preventScroll: true })
      }
    },
    [textareaRef],
  )

  const openForSelection = useCallback(
    (targetSelection: ChapterBodySelection, position: FloatingToolbarPosition | null) => {
      if (!onSelectionAction || selectionActionDisabled || !targetSelection.text.trim()) return
      setActiveSelection(targetSelection)
      setAnchorPosition(position)
      setInstruction("")
      setIsOpen(true)
    },
    [onSelectionAction, selectionActionDisabled],
  )

  const handleTextareaKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLTextAreaElement>): boolean => {
      if (
        isImeComposing(event) ||
        event.altKey ||
        !event.shiftKey ||
        !(event.ctrlKey || event.metaKey) ||
        event.key.toLowerCase() !== "k"
      ) {
        return false
      }
      if (!onSelectionAction || selectionActionDisabled) return false
      const textarea = event.currentTarget
      const start = textarea.selectionStart
      const end = textarea.selectionEnd
      const currentBody = valueRef.current
      const liveText = start !== end ? currentBody.slice(start, end) : ""
      const resolvedSelection: ChapterBodySelection | null = liveText.trim()
        ? { start, end, text: liveText, bodySnapshot: currentBody }
        : selection
      if (!resolvedSelection || !resolvedSelection.text.trim()) return false

      event.preventDefault()
      const pos =
        toolbarPosition ??
        computeSelectionPosition(textarea, resolvedSelection.start, resolvedSelection.end)
      openForSelection(resolvedSelection, pos)
      return true
    },
    [computeSelectionPosition, onSelectionAction, openForSelection, selection, selectionActionDisabled, toolbarPosition, valueRef],
  )

  const submit = useCallback(
    (rawInstruction?: string) => {
      const text = (rawInstruction ?? instruction).trim()
      if (!text || !activeSelection || !onSelectionAction || selectionActionDisabled) return
      const target = activeSelection
      close(false)
      onSelectionAction("polish", target, { customInstruction: text })
    },
    [activeSelection, close, instruction, onSelectionAction, selectionActionDisabled],
  )

  return {
    isOpen,
    activeSelection,
    anchorPosition,
    instruction,
    setInstruction,
    openForSelection,
    close,
    submit,
    handleTextareaKeyDown,
  }
}

export interface EditorInlineAiBarProps {
  controller: ReturnType<typeof useEditorInlineAi>
  disabled: boolean
}

export function EditorInlineAiBar({ controller, disabled }: EditorInlineAiBarProps) {
  const { t } = useTranslation()
  const inputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    if (!controller.isOpen) return
    inputRef.current?.focus()
  }, [controller.isOpen])

  if (!controller.isOpen || !controller.activeSelection) return null

  const presets = [
    t("editor.inlineAi.presetTension", { defaultValue: "增强压迫感" }),
    t("editor.inlineAi.presetDialogue", { defaultValue: "改成对话驱动" }),
    t("editor.inlineAi.presetConcise", { defaultValue: "精简节奏" }),
  ]

  const pos = controller.anchorPosition
  const style = pos
    ? {
        top: pos.top,
        left: pos.left,
        transform: pos.placement === "below" ? "translate(-50%, 0)" : "translate(-50%, -100%)",
      }
    : undefined

  return (
    <div
      role="dialog"
      data-inline-ai-bar="true"
      data-testid="editor-inline-ai-bar"
      aria-label={t("editor.inlineAi.dialogAria", { defaultValue: "AI 自由改写指令栏" })}
      className={
        pos
          ? "fixed z-30 flex w-[min(28rem,calc(100vw-2rem))] flex-col gap-1.5 rounded-xl border border-border/80 bg-popover/95 p-2.5 text-xs text-popover-foreground elevation-3 backdrop-blur"
          : "sticky top-2 z-30 mb-3 flex w-full max-w-lg flex-col gap-1.5 rounded-xl border border-border/80 bg-popover/95 p-2.5 text-xs text-popover-foreground elevation-3 backdrop-blur"
      }
      style={style}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault()
          e.stopPropagation()
          controller.close(true)
        }
      }}
    >
      <div className="flex items-center gap-1.5">
        <Sparkles className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
        <input
          ref={inputRef}
          type="text"
          data-testid="inline-ai-instruction-input"
          disabled={disabled}
          value={controller.instruction}
          onChange={(e) => controller.setInstruction(e.target.value)}
          onKeyDown={(e) => {
            if (isImeComposing(e)) return
            if (e.key === "Enter") {
              e.preventDefault()
              controller.submit()
            }
          }}
          placeholder={t("editor.inlineAi.placeholder", {
            defaultValue: "输入改写指令，如：增强压迫感、改成对话驱动…",
          })}
          className="min-w-0 flex-1 rounded-md border border-input bg-background px-2.5 py-1.5 text-xs text-foreground outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50"
        />
        <button
          type="button"
          data-testid="inline-ai-submit-btn"
          disabled={disabled || !controller.instruction.trim()}
          onClick={() => controller.submit()}
          className="shrink-0 rounded-md bg-primary px-2.5 py-1.5 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {t("editor.inlineAi.submit", { defaultValue: "生成改写" })}
        </button>
        <button
          type="button"
          data-testid="inline-ai-cancel-btn"
          aria-label={t("editor.inlineAi.cancel", { defaultValue: "取消" })}
          onClick={() => controller.close(true)}
          className="shrink-0 rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <X className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex flex-wrap items-center gap-1">
          {presets.map((preset) => (
            <button
              key={preset}
              type="button"
              disabled={disabled}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => controller.submit(preset)}
              className="rounded-full border border-border/70 bg-muted/50 px-2 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
            >
              {preset}
            </button>
          ))}
        </div>
        <span className="text-[10px] text-muted-foreground">
          {t("editor.inlineAi.draftFirstBadge", { defaultValue: "Draft-first 预览后采纳" })}
        </span>
      </div>
    </div>
  )
}
