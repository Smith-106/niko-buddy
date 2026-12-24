import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { preferredScrollBehavior } from "@/hooks/use-prefers-reduced-motion"
import { Pencil, Eye } from "lucide-react"
import { formatChapterWriting } from "@/lib/chapter-formatting"
import { parseFrontmatter } from "@/lib/frontmatter"
import { FrontmatterPanel } from "@/components/editor/frontmatter-panel"
import { WikiReader } from "@/components/editor/wiki-reader"
import { BacklinksPanel } from "@/components/editor/backlinks-panel"
import { WikilinkAutocompletePopover } from "@/components/editor/wikilink-autocomplete"
import { SlashCommandMenu } from "@/components/editor/slash-command-menu"
import { useWritingAutocompleteOverlays } from "@/components/editor/use-editor-slash-commands"
import { normalizePath } from "@/lib/path-utils"
import { ChapterGatingProgress } from "./wiki-gating-progress"
import { useWikiStore } from "@/stores/wiki-store"
import { useEditorUnsavedSignal } from "@/components/layout/use-unsaved-close-guard"
import { WikiEditorInlineHints, type InlineSuggestionNote } from "./wiki-editor-inline-hints"
import type { InlineHintDiagnostic } from "./wiki-editor-gutter-helpers"
import { useWritingUndoHistory, type WritingRafKey } from "./writing-undo-history"
import { EditorFindReplaceBar, useEditorFindReplace } from "./editor-find-replace-bar"
import { EditorInlineAiBar, useEditorInlineAi, type SelectionTransformOptions } from "./editor-inline-ai-bar"
import { handleMarkdownFormatKeyDown } from "./editor-markdown-hotkeys"
import {
  rebuildChapterBody,
  splitChapterHeading,
  type ChapterBodySelection,
  type ChapterSelectionAction,
} from "@/lib/chapter-selection"
import type { PendingEditorHighlight } from "@/stores/wiki-store"
import {
  clampSelectionToolbarPosition,
  type FloatingToolbarPosition,
} from "./selection-toolbar-position"

const MilkdownWysiwygEditor = lazy(() => import("./milkdown-wysiwyg-editor"))

interface WritingTextareaProps {
  content: string
  filePath?: string | null
  onSave: (markdown: string) => void
  autoFocus?: boolean
  onSelectionAction?: (
    action: ChapterSelectionAction,
    selection: ChapterBodySelection,
    options?: SelectionTransformOptions,
  ) => void
  selectionActionDisabled?: boolean
  highlightRequest?: PendingEditorHighlight | null
  onHighlightHandled?: () => void
  onAdoptHintNote?: (note: InlineSuggestionNote) => void
}

interface TextareaResizeState {
  scrollContainer: HTMLElement | null
  scrollContainerResolved: boolean
  length: number
  lineCount: number
  heightPx: number
}

function countTextLines(text: string): number {
  let lines = 1
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) lines += 1
  }
  return lines
}

function resolveScrollContainer(
  el: HTMLTextAreaElement,
  state?: TextareaResizeState,
): HTMLElement | null {
  if (state?.scrollContainerResolved) {
    if (!state.scrollContainer || state.scrollContainer.isConnected) {
      return state.scrollContainer
    }
  }
  let scrollContainer: HTMLElement | null = null
  let parent: HTMLElement | null = el.parentElement
  while (parent) {
    const overflowY = window.getComputedStyle(parent).overflowY
    if (overflowY === "auto" || overflowY === "scroll") {
      scrollContainer = parent
      break
    }
    parent = parent.parentElement
  }
  if (state) {
    state.scrollContainer = scrollContainer
    state.scrollContainerResolved = true
  }
  return scrollContainer
}

function autoResizeTextarea(
  el: HTMLTextAreaElement | null,
  state?: TextareaResizeState,
  forceFullReflow = true,
): void {
  if (!el) return
  const nextText = el.value
  const nextLength = nextText.length
  const nextLineCount = countTextLines(nextText)

  // Fast path: growing on the same line count cannot shrink the textarea.
  // Avoid the destructive `height = "auto"` collapse when content still fits
  // or can expand directly to `scrollHeight`.
  if (
    !forceFullReflow
    && state
    && state.heightPx > 0
    && nextLength >= state.length
    && nextLineCount === state.lineCount
  ) {
    const currentScrollHeight = el.scrollHeight
    if (currentScrollHeight <= el.clientHeight) {
      state.length = nextLength
      return
    }
    el.style.height = `${currentScrollHeight}px`
    state.length = nextLength
    state.heightPx = currentScrollHeight
    return
  }

  const scrollContainer = resolveScrollContainer(el, state)
  const savedScrollTop = scrollContainer ? scrollContainer.scrollTop : 0
  const savedScrollLeft = scrollContainer ? scrollContainer.scrollLeft : 0

  el.style.height = "auto"
  const measuredHeight = el.scrollHeight
  el.style.height = `${measuredHeight}px`
  if (scrollContainer) {
    scrollContainer.scrollTop = savedScrollTop
    scrollContainer.scrollLeft = savedScrollLeft
  }
  if (state) {
    state.length = nextLength
    state.lineCount = nextLineCount
    state.heightPx = measuredHeight
  }
}

function focusWritingTextareaAtEnd(
  el: HTMLTextAreaElement | null,
  previousBodyLength: number,
  nextBodyLength: number,
): void {
  if (!el) return
  const shouldMoveCaretToEnd =
    document.activeElement !== el || (previousBodyLength === 0 && nextBodyLength > 0)
  el.focus()
  if (shouldMoveCaretToEnd) {
    const caret = el.value.length
    el.setSelectionRange(caret, caret)
  }
}

function scrollWritingTextareaToLine(
  textarea: HTMLTextAreaElement,
  start: number,
  end: number,
  zeroBasedLine: number,
  refreshSelection: () => void,
  onHighlightHandled?: () => void,
): void {
  textarea.focus({ preventScroll: true })
  textarea.setSelectionRange(start, end)
  const lineHeight = Number.parseFloat(window.getComputedStyle(textarea).lineHeight || "32") || 32
  const scrollContainer = resolveScrollContainer(textarea)
  if (scrollContainer) {
    const textareaTopInContainer =
      textarea.getBoundingClientRect().top
      - scrollContainer.getBoundingClientRect().top
      + scrollContainer.scrollTop
    const targetTop = Math.max(
      0,
      textareaTopInContainer + zeroBasedLine * lineHeight - scrollContainer.clientHeight / 3,
    )
    if (typeof scrollContainer.scrollTo === "function") {
      scrollContainer.scrollTo({ top: targetTop, behavior: preferredScrollBehavior() })
    } else {
      scrollContainer.scrollTop = targetTop
    }
  } else {
    textarea.scrollTop = Math.max(0, zeroBasedLine * lineHeight - textarea.clientHeight / 3)
  }
  refreshSelection()
  onHighlightHandled?.()
}

function scrollWritingTextareaToRange(
  textarea: HTMLTextAreaElement,
  value: string,
  start: number,
  end: number,
  refreshSelection: () => void,
  onHighlightHandled?: () => void,
): void {
  const lineIndex = Math.max(0, value.slice(0, start).split("\n").length - 1)
  scrollWritingTextareaToLine(textarea, start, end, lineIndex, refreshSelection, onHighlightHandled)
}

function useWritingTextareaDeferredTasks() {
  const rafs = useRef<Record<WritingRafKey, number | null>>({
    autoFocus: null,
    highlight: null,
    enter: null,
    valueResize: null,
  })
  const blurTimerRef = useRef<number | null>(null)

  const cancelRafKey = useCallback((key: WritingRafKey) => {
    const id = rafs.current[key]
    if (id !== null) {
      cancelAnimationFrame(id)
      rafs.current[key] = null
    }
  }, [])

  const scheduleRaf = useCallback(
    (key: WritingRafKey, task: () => void) => {
      cancelRafKey(key)
      rafs.current[key] = requestAnimationFrame(() => {
        rafs.current[key] = null
        task()
      })
      return () => cancelRafKey(key)
    },
    [cancelRafKey],
  )

  const scheduleBlurClear = useCallback((task: () => void) => {
    if (blurTimerRef.current !== null) {
      window.clearTimeout(blurTimerRef.current)
      blurTimerRef.current = null
    }
    blurTimerRef.current = window.setTimeout(() => {
      blurTimerRef.current = null
      task()
    }, 0)
  }, [])

  useEffect(() => {
    return () => {
      cancelRafKey("autoFocus")
      cancelRafKey("highlight")
      cancelRafKey("enter")
      cancelRafKey("valueResize")
      if (blurTimerRef.current !== null) {
        window.clearTimeout(blurTimerRef.current)
        blurTimerRef.current = null
      }
    }
  }, [cancelRafKey])

  return { cancelRafKey, scheduleRaf, scheduleBlurClear }
}

function useAutoResizeTextarea(
  textareaRef: React.RefObject<HTMLTextAreaElement | null>,
  value: string,
  scheduleRaf: (key: WritingRafKey, fn: () => void) => () => void,
): (forceFullReflow?: boolean) => void {
  const resizeStateRef = useRef<TextareaResizeState>({
    scrollContainer: null,
    scrollContainerResolved: false,
    length: -1,
    lineCount: -1,
    heightPx: -1,
  })

  const resize = useCallback((forceFullReflow = true) => {
    autoResizeTextarea(textareaRef.current, resizeStateRef.current, forceFullReflow)
  }, [textareaRef])

  useEffect(() => {
    if (resizeStateRef.current.length < 0) {
      resize(true)
      return
    }
    return scheduleRaf("valueResize", () => {
      resize(false)
    })
  }, [value, resize, scheduleRaf])

  useEffect(() => {
    const el = textareaRef.current!
    const resizeTarget = el.parentElement!
    let frame: number | null = null
    let lastObservedWidth = Math.round(resizeTarget.getBoundingClientRect().width)

    const scheduleResize = () => {
      if (frame !== null) cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        frame = null
        resize(true)
      })
    }

    scheduleResize()
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", scheduleResize)
      return () => {
        if (frame !== null) cancelAnimationFrame(frame)
        window.removeEventListener("resize", scheduleResize)
      }
    }

    const handleObservedResize: ResizeObserverCallback = (entries) => {
      // 忽略正文增删行引起的高方向自反馈，仅在容器宽度变化（或测试无 entries 触发）时重算高度
      const firstEntry = entries?.[0]
      if (firstEntry?.contentRect) {
        const nextWidth = Math.round(firstEntry.contentRect.width)
        if (nextWidth === lastObservedWidth) return
        lastObservedWidth = nextWidth
      }
      scheduleResize()
    }

    const observer = new ResizeObserver(handleObservedResize)
    observer.observe(resizeTarget)
    return () => {
      if (frame !== null) cancelAnimationFrame(frame)
      observer.disconnect()
    }
  }, [textareaRef, resize])

  return resize
}

function SelectionFloatingToolbar({
  selection,
  toolbarPosition,
  selectionActionDisabled,
  onTriggerAction,
  onOpenInlineAi,
}: {
  selection: ChapterBodySelection
  toolbarPosition: FloatingToolbarPosition
  selectionActionDisabled: boolean
  onTriggerAction: (action: ChapterSelectionAction, activeSelection: ChapterBodySelection) => void
  onOpenInlineAi: (activeSelection: ChapterBodySelection) => void
}) {
  const { t } = useTranslation()
  return (
    <div
      data-selection-toolbar="true"
      data-placement={toolbarPosition.placement}
      className="fixed z-20 flex items-center gap-1 rounded-full border border-border/80 bg-popover/95 px-2 py-1 text-popover-foreground elevation-3 backdrop-blur"
      style={{
        top: toolbarPosition.top,
        left: toolbarPosition.left,
        transform: toolbarPosition.placement === "below" ? "translate(-50%, 0)" : "translate(-50%, -100%)",
      }}
    >
      <button
        type="button"
        disabled={selectionActionDisabled}
        className="rounded-full px-2 py-1 text-xs font-medium text-foreground transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => onTriggerAction("polish", selection)}
      >{t("editor.selectionToolbar.polish")}</button>
      <button
        type="button"
        disabled={selectionActionDisabled}
        className="rounded-full px-2 py-1 text-xs font-medium text-foreground transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => onTriggerAction("de-ai", selection)}
        aria-label={t("editor.selectionToolbar.deAi")}
      >
        {t("editor.selectionToolbar.deAi")}
      </button>
      <button
        type="button"
        data-testid="selection-toolbar-custom-rewrite"
        disabled={selectionActionDisabled}
        className="rounded-full px-2 py-1 text-xs font-medium text-primary transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => onOpenInlineAi(selection)}
        title={t("editor.selectionToolbar.customRewriteTitle")}
      >
        {t("editor.selectionToolbar.customRewrite")}
      </button>
    </div>
  )
}

function WritingTextareaOverlays({
  selection,
  toolbarPosition,
  selectionActionDisabled,
  onSelectionAction,
  onTriggerSelectionAction,
  inlineAi,
  overlays,
}: {
  selection: ChapterBodySelection | null
  toolbarPosition: FloatingToolbarPosition | null
  selectionActionDisabled: boolean
  onSelectionAction?: (
    action: ChapterSelectionAction,
    selection: ChapterBodySelection,
    options?: SelectionTransformOptions,
  ) => void
  onTriggerSelectionAction: (
    action: ChapterSelectionAction,
    activeSelection: ChapterBodySelection,
    handler: (
      action: ChapterSelectionAction,
      selection: ChapterBodySelection,
      options?: SelectionTransformOptions,
    ) => void,
  ) => void
  inlineAi: ReturnType<typeof useEditorInlineAi>
  overlays: ReturnType<typeof useWritingAutocompleteOverlays>
}) {
  const { wikilink, slash } = overlays
  return (
    <>
      {selection && toolbarPosition && onSelectionAction && !inlineAi.isOpen ? (
        <SelectionFloatingToolbar
          selection={selection}
          toolbarPosition={toolbarPosition}
          selectionActionDisabled={selectionActionDisabled}
          onTriggerAction={(action, activeSelection) =>
            onTriggerSelectionAction(action, activeSelection, onSelectionAction)
          }
          onOpenInlineAi={(activeSelection) => inlineAi.openForSelection(activeSelection, toolbarPosition)}
        />
      ) : null}
      <EditorInlineAiBar controller={inlineAi} disabled={selectionActionDisabled} />
      {wikilink.isOpen && wikilink.position ? (
        <WikilinkAutocompletePopover
          candidates={wikilink.candidates}
          activeIndex={wikilink.activeIndex}
          query={wikilink.query}
          position={wikilink.position}
          onSelect={wikilink.insertCandidate}
          onHoverIndex={wikilink.setActiveIndex}
          onDismiss={wikilink.dismiss}
        />
      ) : null}
      {!wikilink.isOpen && slash.isOpen && slash.position ? (
        <SlashCommandMenu
          commands={slash.commands}
          activeIndex={slash.activeIndex}
          query={slash.query}
          position={slash.position}
          onSelect={slash.executeCommand}
          onHoverIndex={slash.setActiveIndex}
          onDismiss={slash.dismiss}
        />
      ) : null}
    </>
  )
}

function useSyncWritingDraft(params: {
  content: string
  filePath?: string | null
  parsedContent: { heading: string; body: string }
  autoFocus: boolean
  textareaRef: React.RefObject<HTMLTextAreaElement | null>
  headingRef: React.MutableRefObject<string>
  valueRef: React.MutableRefObject<string>
  previousBodyRef: React.MutableRefObject<string>
  lastEmittedContentRef: React.MutableRefObject<string | null>
  recordExternalReplacement: (snapshot: { value: string; start: number; end: number }) => void
  setHeading: (next: string) => void
  setValue: (next: string) => void
  setSelection: (next: ChapterBodySelection | null) => void
  setToolbarPosition: (next: FloatingToolbarPosition | null) => void
  scheduleRaf: (key: WritingRafKey, task: () => void) => () => void
}) {
  const {
    content,
    filePath,
    parsedContent,
    autoFocus,
    textareaRef,
    headingRef,
    valueRef,
    previousBodyRef,
    lastEmittedContentRef,
    recordExternalReplacement,
    setHeading,
    setValue,
    setSelection,
    setToolbarPosition,
    scheduleRaf,
  } = params
  const didInitialSyncRef = useRef(false)
  const lastSyncedFilePathRef = useRef<string | null | undefined>(filePath)
  const cachedNormalizedRef = useRef<{ source: string; heading: string; body: string } | null>(null)

  useEffect(() => {
    const { heading: h, body: b } = parsedContent
    const isInitialSync = !didInitialSyncRef.current
    const isSameFile = lastSyncedFilePathRef.current === filePath
    didInitialSyncRef.current = true
    lastSyncedFilePathRef.current = filePath

    const currentValue = valueRef.current
    if (!isInitialSync) {
      const currentHeading = headingRef.current
      // 自触发回环短路：本地输入经 onSave 传回同构 content 时跳过 setState、格式重算与 autoFocus 调度
      if (
        (lastEmittedContentRef.current === content && currentHeading === h && currentValue === b)
        || (document.activeElement === textareaRef.current && currentHeading === h && currentValue === b)
      ) {
        previousBodyRef.current = currentValue
        return
      }
      if (document.activeElement === textareaRef.current) {
        const rawDraft = rebuildChapterBody(currentHeading, currentValue)
        let normalizedDraft = cachedNormalizedRef.current
        if (!normalizedDraft || normalizedDraft.source !== rawDraft) {
          const parsed = splitChapterHeading(formatChapterWriting(rawDraft))
          normalizedDraft = { source: rawDraft, heading: parsed.heading, body: parsed.body }
          cachedNormalizedRef.current = normalizedDraft
        }
        if (normalizedDraft.heading === h && normalizedDraft.body === b) {
          previousBodyRef.current = currentValue
          return
        }
      }
      if (isSameFile && b !== currentValue) {
        const ta = textareaRef.current
        const start = ta?.selectionStart ?? currentValue.length
        const end = ta?.selectionEnd ?? currentValue.length
        recordExternalReplacement({ value: currentValue, start, end })
      }
    }

    lastEmittedContentRef.current = null
    const previousBody = previousBodyRef.current
    previousBodyRef.current = b
    setHeading(h)
    setValue(b)
    setSelection(null)
    setToolbarPosition(null)
    /* v8 ignore next -- effect early return when autoFocus prop is false */
    if (!autoFocus) return
    return scheduleRaf("autoFocus", () => {
      focusWritingTextareaAtEnd(textareaRef.current, previousBody.length, b.length)
    })
  }, [
    parsedContent,
    content,
    filePath,
    autoFocus,
    textareaRef,
    headingRef,
    valueRef,
    previousBodyRef,
    lastEmittedContentRef,
    recordExternalReplacement,
    setHeading,
    setValue,
    setSelection,
    setToolbarPosition,
    scheduleRaf,
  ])
}

function resolveHighlightRange(
  value: string,
  highlightRequest: PendingEditorHighlight,
): { start: number; end: number } | null {
  const { charStart, charEnd } = highlightRequest
  const target = highlightRequest.text.trim()
  if (
    Number.isInteger(charStart) &&
    Number.isInteger(charEnd) &&
    (charStart as number) >= 0 &&
    (charEnd as number) > (charStart as number) &&
    (charEnd as number) <= value.length
  ) {
    const start = charStart as number
    const end = charEnd as number
    if (!target || value.slice(start, end).trim() === target) {
      return { start, end }
    }
  }
  if (!target) return null
  const start = value.indexOf(target)
  if (start < 0) return null
  return { start, end: start + target.length }
}

function useWritingHighlightRequest(params: {
  textareaRef: React.RefObject<HTMLTextAreaElement | null>
  value: string
  highlightRequest: PendingEditorHighlight | null | undefined
  onHighlightHandled: (() => void) | undefined
  refreshSelection: () => void
  scheduleRaf: (key: WritingRafKey, task: () => void) => () => void
  cancelRafKey: (key: WritingRafKey) => void
}): () => void {
  const { textareaRef, value, highlightRequest, onHighlightHandled, refreshSelection, scheduleRaf, cancelRafKey } = params

  const releaseHighlightFocusLock = useCallback(() => {
    cancelRafKey("highlight")
    if (highlightRequest) {
      onHighlightHandled?.()
    }
  }, [cancelRafKey, highlightRequest, onHighlightHandled])

  useEffect(() => {
    if (!highlightRequest) return
    const textarea = textareaRef.current
    if (!textarea) {
      onHighlightHandled?.()
      return
    }
    const range = resolveHighlightRange(value, highlightRequest)
    if (!range) {
      onHighlightHandled?.()
      return
    }
    return scheduleRaf("highlight", () => {
      scrollWritingTextareaToRange(textarea, value, range.start, range.end, refreshSelection, onHighlightHandled)
    })
  }, [highlightRequest, onHighlightHandled, refreshSelection, scheduleRaf, textareaRef, value])

  return releaseHighlightFocusLock
}

function useSelectionWindowListeners(
  active: boolean,
  refreshSelection: () => void,
  onEscape: () => void,
) {
  useEffect(() => {
    if (!active) return
    let rafId: number | null = null
    const handleWindowChange = () => {
      if (rafId !== null) return
      rafId = requestAnimationFrame(() => {
        rafId = null
        refreshSelection()
      })
    }
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return
      onEscape()
    }
    document.addEventListener("scroll", handleWindowChange, { capture: true, passive: true })
    window.addEventListener("resize", handleWindowChange, { passive: true })
    window.addEventListener("keydown", handleEscape)
    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId)
      document.removeEventListener("scroll", handleWindowChange, true)
      window.removeEventListener("resize", handleWindowChange)
      window.removeEventListener("keydown", handleEscape)
    }
  }, [active, onEscape, refreshSelection])
}

function WritingTextarea({
  content,
  filePath,
  onSave,
  autoFocus = false,
  onSelectionAction,
  selectionActionDisabled = false,
  highlightRequest,
  onHighlightHandled,
  onAdoptHintNote,
}: WritingTextareaProps) {
  const { t } = useTranslation()
  const dataVersion = useWikiStore((s) => s?.dataVersion ?? 0)
  const { markDirty } = useEditorUnsavedSignal(dataVersion)
  const parsedContent = useMemo(() => splitChapterHeading(content), [content])
  const [heading, setHeading] = useState(parsedContent.heading)
  const [value, setValue] = useState(parsedContent.body)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const previousBodyRef = useRef(parsedContent.body)
  const lastEmittedContentRef = useRef<string | null>(null)
  const headingRef = useRef(heading)
  headingRef.current = heading
  const valueRef = useRef(value)
  valueRef.current = value
  const [selection, setSelection] = useState<ChapterBodySelection | null>(null)
  const [toolbarPosition, setToolbarPosition] = useState<FloatingToolbarPosition | null>(null)
  const { cancelRafKey, scheduleRaf, scheduleBlurClear } = useWritingTextareaDeferredTasks()

  const rebuild = useCallback((h: string, b: string) => {
    const nextMarkdown = h ? `# ${h}\n\n${b}` : b
    lastEmittedContentRef.current = nextMarkdown
    onSave(nextMarkdown)
  }, [onSave])

  const resize = useAutoResizeTextarea(textareaRef, value, scheduleRaf)
  const { recordSnapshot, recordExternalReplacement, handleUndoRedoKeyDown, handleEnterKeyDown, suppressNextChangeRef } =
    useWritingUndoHistory({ filePath, textareaRef, headingRef, valueRef, setValue, markDirty, rebuild, scheduleRaf, resize })

  useSyncWritingDraft({
    content,
    filePath,
    parsedContent,
    autoFocus,
    textareaRef,
    headingRef,
    valueRef,
    previousBodyRef,
    lastEmittedContentRef,
    recordExternalReplacement,
    setHeading,
    setValue,
    setSelection,
    setToolbarPosition,
    scheduleRaf,
  })

  const refreshSelection = useCallback(() => {
    const el = textareaRef.current
    if (!el || !onSelectionAction) {
      setSelection(null)
      setToolbarPosition(null)
      return
    }

    const start = el.selectionStart
    const end = el.selectionEnd
    if (start === end) {
      setSelection(null)
      setToolbarPosition(null)
      return
    }

    const text = value.slice(start, end)
    if (!text.trim()) {
      setSelection(null)
      setToolbarPosition(null)
      return
    }

    const nextPosition = getTextareaSelectionToolbarPosition(el, start, end)
    setSelection({
      start,
      end,
      text,
      bodySnapshot: value,
    })
    setToolbarPosition(nextPosition)
  }, [onSelectionAction, value])

  const releaseHighlightFocusLock = useWritingHighlightRequest({
    textareaRef,
    value,
    highlightRequest,
    onHighlightHandled,
    refreshSelection,
    scheduleRaf,
    cancelRafKey,
  })

  const dismissSelection = useCallback(() => {
    setSelection(null)
    setToolbarPosition(null)
  }, [])
  useSelectionWindowListeners(Boolean(selection && onSelectionAction), refreshSelection, dismissSelection)

  const triggerSelectionAction = useCallback((
    action: ChapterSelectionAction,
    activeSelection: ChapterBodySelection,
    handler: (
      action: ChapterSelectionAction,
      selection: ChapterBodySelection,
      options?: SelectionTransformOptions,
    ) => void,
  ) => {
    handler(action, activeSelection)
    setToolbarPosition(null)
  }, [])

  const locateHint = useCallback((hint: InlineHintDiagnostic) => {
    const textarea = textareaRef.current
    if (!textarea) return
    const start = Math.max(0, Math.min(hint.startOffset, textarea.value.length))
    const end = Math.max(start, Math.min(hint.endOffset, textarea.value.length))
    scrollWritingTextareaToLine(textarea, start, end, Math.max(0, hint.line - 1), refreshSelection)
  }, [refreshSelection])

  const scrollToMatchRange = useCallback(
    (textarea: HTMLTextAreaElement, text: string, start: number, end: number) => {
      scrollWritingTextareaToRange(textarea, text, start, end, refreshSelection)
    },
    [refreshSelection],
  )

  const findReplace = useEditorFindReplace({
    value, textareaRef, headingRef, valueRef, setValue, markDirty, rebuild,
    recordSnapshot, suppressNextChangeRef, scheduleRaf, resize, scrollToRange: scrollToMatchRange,
  })
  const inlineAi = useEditorInlineAi({
    textareaRef, valueRef, selection, toolbarPosition, selectionActionDisabled,
    onSelectionAction, computeSelectionPosition: getTextareaSelectionToolbarPosition,
  })
  const overlays = useWritingAutocompleteOverlays({
    value, heading, textareaRef, setValue, markDirty, rebuild,
    scheduleRaf, resize, onSelectionAction, selectionActionDisabled,
  })

  return (
    <div className="relative flex w-full flex-col">
      <WikiEditorInlineHints key={filePath ?? "inline-hints"} filePath={filePath} text={value} onLocateHint={locateHint} onAdoptHintNote={onAdoptHintNote} showWavyGutter />
      <EditorFindReplaceBar controller={findReplace} />
      <WritingTextareaOverlays
        selection={selection}
        toolbarPosition={toolbarPosition}
        selectionActionDisabled={selectionActionDisabled}
        onSelectionAction={onSelectionAction}
        onTriggerSelectionAction={triggerSelectionAction}
        inlineAi={inlineAi}
        overlays={overlays}
      />
      <textarea
        ref={textareaRef}
        aria-label={t("editor.writingBodyAria")}
        value={value}
        onChange={(e) => {
          if (suppressNextChangeRef.current) return
          const next = e.target.value
          const cursor = e.currentTarget.selectionStart ?? valueRef.current.length
          recordSnapshot(
            { value: valueRef.current, start: Math.min(cursor, valueRef.current.length), end: Math.min(cursor, valueRef.current.length) },
            { nextValue: next },
          )
          setValue(next)
          setSelection(null)
          setToolbarPosition(null)
          markDirty()
          rebuild(heading, next)
          overlays.syncFromTextarea(next, e.currentTarget)
        }}
        onMouseDown={releaseHighlightFocusLock}
        onSelect={refreshSelection}
        onMouseUp={(e) => {
          releaseHighlightFocusLock()
          refreshSelection()
          overlays.wikilink.handleCtrlClick(e)
        }}
        onKeyUp={refreshSelection}
        onBlur={() => {
          scheduleBlurClear(() => {
            const active = document.activeElement
            if (active instanceof HTMLElement && active.closest("[data-selection-toolbar='true'], [data-inline-ai-bar='true'], [data-find-replace-bar='true'], [data-wikilink-autocomplete='true'], [data-slash-command-menu='true']")) {
              return
            }
            setSelection(null)
            setToolbarPosition(null)
            overlays.dismissAll()
          })
        }}
        onKeyDown={(event) => {
          releaseHighlightFocusLock()
          if (
            overlays.handleKeyDown(event) ||
            findReplace.handleTextareaKeyDown(event) ||
            inlineAi.handleTextareaKeyDown(event) ||
            handleMarkdownFormatKeyDown(event, { textareaRef, headingRef, valueRef, setValue, markDirty, rebuild, recordSnapshot, suppressNextChangeRef, scheduleRaf, resize }) ||
            handleUndoRedoKeyDown(event)
          ) return
          handleEnterKeyDown(event)
        }}
        className="w-full resize-none overflow-hidden border-0 bg-transparent p-0 text-[1.0625rem] leading-[1.95] tracking-[0.015em] text-foreground outline-none focus-visible:shadow-none"
        style={{ fontFamily: "inherit", minHeight: "100%", height: "auto" }}
        spellCheck={false}
      />
    </div>
  )
}

interface WikiEditorProps {
  content: string
  onSave: (markdown: string) => void
  defaultMode?: "read" | "edit"
  immersiveWriting?: boolean
  onSelectionAction?: (
    action: ChapterSelectionAction,
    selection: ChapterBodySelection,
    options?: SelectionTransformOptions,
  ) => void
  selectionActionDisabled?: boolean
  highlightRequest?: PendingEditorHighlight | null
  onHighlightHandled?: () => void
  onAdoptHintNote?: (note: InlineSuggestionNote) => void
}

function wrapBareMathBlocks(text: string): string {
  return text.replace(
    /(?<!\$\$\s*)(\\begin\{[^}]+\}[\s\S]*?\\end\{[^}]+\})(?!\s*\$\$)/g,
    (_match, block: string) => `$$\n${block}\n$$`,
  )
}

export function WikiEditor({
  content,
  onSave,
  defaultMode = "edit",
  immersiveWriting = false,
  onSelectionAction,
  selectionActionDisabled = false,
  highlightRequest,
  onHighlightHandled,
  onAdoptHintNote,
}: WikiEditorProps) {
  // 默认直接进入可编辑模式（Milkdown WYSIWYG / Source 切换）：
  // `encodeWikilinksForMilkdown` / `decodeWikilinksFromMilkdown` 已对 `[[target]]` 与
  // `[[target|alias]]` 提供 100% 无损编解码保护，设定页不再因怕破坏双链被迫锁定只读。
  // 仍保留右上角切换按钮供作者按需切回纯阅读态（WikiReader）。
  const { t } = useTranslation()
  const [mode, setMode] = useState<"read" | "edit">(defaultMode)
  const focusMode = useWikiStore((s) => Boolean(s?.focusMode))
  const projectPath = useWikiStore((s) => (s?.project?.path ? normalizePath(s.project.path) : ""))
  const selectedFile = useWikiStore((s) => s?.selectedFile ?? null)
  const inlineHintsKey = selectedFile ? (projectPath ? `${projectPath}::${selectedFile}` : selectedFile) : (projectPath ? `${projectPath}::inline-hints` : "inline-hints")

  // Split frontmatter from body. Both modes consume `body`;
  // Milkdown additionally rebuilds the full file via `rawBlock`
  // on save so user-managed YAML survives untouched.
  const { frontmatter, body, rawBlock } = useMemo(
    () => parseFrontmatter(content),
    [content],
  )

  const effectiveMode = immersiveWriting ? "edit" : mode

  const processedBody = useMemo(
    () => (effectiveMode === "edit" && !immersiveWriting ? wrapBareMathBlocks(body) : body),
    [body, effectiveMode, immersiveWriting],
  )

  const handleSave = useMemo(
    () => (markdown: string) => onSave(rawBlock + markdown),
    [onSave, rawBlock],
  )

  useEffect(() => {
    setMode(defaultMode)
  }, [defaultMode])

  return (
    <div className={immersiveWriting ? "relative flex h-full min-h-0 flex-col overflow-hidden" : "relative flex h-full min-h-0 flex-col overflow-auto"}>
      {!focusMode && <ChapterGatingProgress />}
      {!immersiveWriting && (
        <button
          type="button"
          onClick={() => setMode((m) => (m === "read" ? "edit" : "read"))}
          title={mode === "read" ? t("editor.mode.editRawTitle") : t("editor.mode.doneEditingTitle")}
          className="absolute right-3 top-3 z-10 inline-flex items-center gap-1 rounded-md border border-border/60 bg-background/90 px-2 py-1 text-xs text-muted-foreground elevation-1 transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {mode === "read" ? <Pencil className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
          {mode === "read" ? t("editor.mode.editLabel") : t("editor.mode.doneLabel")}
        </button>
      )}

      {effectiveMode === "read" ? (
        <div className="min-h-0 flex-1 overflow-auto px-6 py-6">
          {!immersiveWriting && frontmatter && <FrontmatterPanel data={frontmatter} />}
          <WikiReader body={body} />
          {!immersiveWriting && projectPath && selectedFile ? (
            <BacklinksPanel
              key={selectedFile}
              projectPath={projectPath}
              filePath={selectedFile}
              variant="inline"
            />
          ) : null}
        </div>
      ) : (
        immersiveWriting ? (
          <div className="immersive-scroll-container subtle-scroll editorial-studio-canvas flex min-h-0 w-full flex-1 flex-col overflow-auto">
            <div className={focusMode ? "mx-auto w-full min-w-0 max-w-[52rem] px-5 py-4 sm:px-8 xl:max-w-[58rem] 2xl:max-w-[64rem]" : "mx-auto w-full min-w-0 max-w-[56rem] px-6 py-5 sm:px-8 xl:max-w-[64rem] 2xl:max-w-[72rem]"}>
              <div className="editorial-paper-sheet rounded-2xl border border-border/70 bg-card px-7 py-6 pb-[24vh] transition-colors focus-within:border-border">
                <WritingTextarea
                  content={body}
                  filePath={inlineHintsKey}
                  onSave={handleSave}
                  autoFocus={immersiveWriting}
                  onSelectionAction={onSelectionAction}
                  selectionActionDisabled={selectionActionDisabled}
                  highlightRequest={highlightRequest}
                  onHighlightHandled={onHighlightHandled}
                  onAdoptHintNote={onAdoptHintNote}
                />
              </div>
            </div>
          </div>
        ) : (
          <div className="editorial-prose min-h-0 min-w-0 flex-1 max-w-none overflow-auto p-6">
            {!immersiveWriting && frontmatter && <FrontmatterPanel data={frontmatter} />}
            <WikiEditorInlineHints key={inlineHintsKey} filePath={inlineHintsKey} text={body} onAdoptHintNote={onAdoptHintNote} />
            <Suspense fallback={<div className="py-4 text-xs text-muted-foreground">{t("common.loading")}</div>}>
              <MilkdownWysiwygEditor
                key={selectedFile ?? "milkdown"}
                content={processedBody}
                onSave={handleSave}
              />
            </Suspense>
            {!immersiveWriting && projectPath && selectedFile ? (
              <BacklinksPanel
                key={selectedFile}
                projectPath={projectPath}
                filePath={selectedFile}
                variant="inline"
              />
            ) : null}
          </div>
        )
      )}
    </div>
  )
}

const MIRRORED_TEXTAREA_STYLES = [
  "boxSizing",
  "width",
  "height",
  "overflowX",
  "overflowY",
  "borderTopWidth",
  "borderRightWidth",
  "borderBottomWidth",
  "borderLeftWidth",
  "paddingTop",
  "paddingRight",
  "paddingBottom",
  "paddingLeft",
  "fontStyle",
  "fontVariant",
  "fontWeight",
  "fontStretch",
  "fontSize",
  "fontFamily",
  "lineHeight",
  "letterSpacing",
  "textTransform",
  "textIndent",
  "whiteSpace",
  "wordSpacing",
  "wordBreak",
] as const

interface TextareaMeasureMirror {
  doc: Document
  mirror: HTMLDivElement
  prefixNode: Text
  marker: HTMLSpanElement
  styleCache: Record<string, string>
}

let cachedMeasureMirror: TextareaMeasureMirror | null = null

function getTextareaMeasureMirror(doc: Document): TextareaMeasureMirror {
  if (
    cachedMeasureMirror
    && cachedMeasureMirror.doc === doc
    && cachedMeasureMirror.mirror.isConnected
  ) {
    return cachedMeasureMirror
  }
  const mirror = doc.createElement("div")
  mirror.setAttribute("aria-hidden", "true")
  mirror.setAttribute("data-qmai-measure-mirror", "true")
  mirror.style.position = "absolute"
  mirror.style.visibility = "hidden"
  mirror.style.pointerEvents = "none"
  mirror.style.top = "0"
  mirror.style.left = "-9999px"
  mirror.style.whiteSpace = "pre-wrap"
  mirror.style.wordWrap = "break-word"
  mirror.style.overflowWrap = "break-word"
  const prefixNode = doc.createTextNode("")
  const marker = doc.createElement("span")
  mirror.appendChild(prefixNode)
  mirror.appendChild(marker)
  doc.body.appendChild(mirror)
  cachedMeasureMirror = { doc, mirror, prefixNode, marker, styleCache: {} }
  return cachedMeasureMirror
}

function getTextareaSelectionToolbarPosition(
  textarea: HTMLTextAreaElement,
  start: number,
  end: number,
): FloatingToolbarPosition | null {
  const text = textarea.value.slice(start, end) || "\u200b"

  const style = window.getComputedStyle(textarea)
  const textareaRect = textarea.getBoundingClientRect()
  const { mirror, prefixNode, marker, styleCache } = getTextareaMeasureMirror(textarea.ownerDocument)

  for (const key of MIRRORED_TEXTAREA_STYLES) {
    const nextValue = style[key]
    if (styleCache[key] !== nextValue) {
      mirror.style[key] = nextValue
      styleCache[key] = nextValue
    }
  }

  prefixNode.data = textarea.value.slice(0, start)
  marker.textContent = text

  const mirrorRect = mirror.getBoundingClientRect()
  const markerRect = marker.getBoundingClientRect()
  const anchorLeft = textareaRect.left + (markerRect.left - mirrorRect.left) - textarea.scrollLeft + markerRect.width / 2
  const anchorTop = textareaRect.top + (markerRect.top - mirrorRect.top) - textarea.scrollTop
  const lineHeightPx = Number.parseFloat(style.lineHeight) || 24
  const anchorBottom = anchorTop + Math.max(markerRect.height, lineHeightPx)

  // 测量完毕立即清空隐藏节点，避免大文本常驻内存或干扰无障碍/DOM 查询
  prefixNode.data = ""
  marker.textContent = ""

  return clampSelectionToolbarPosition({
    anchorLeft,
    anchorTop,
    anchorBottom,
    viewportWidth: window.innerWidth,
  })
}
