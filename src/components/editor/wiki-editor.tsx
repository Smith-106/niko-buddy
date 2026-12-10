import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react"
import { useTranslation } from "react-i18next"
import { preferredScrollBehavior } from "@/hooks/use-prefers-reduced-motion"
import { Editor, rootCtx, defaultValueCtx } from "@milkdown/kit/core"
import { commonmark } from "@milkdown/kit/preset/commonmark"
import { gfm } from "@milkdown/kit/preset/gfm"
import { history } from "@milkdown/kit/plugin/history"
import { listener, listenerCtx } from "@milkdown/kit/plugin/listener"
import { math } from "@milkdown/plugin-math"
import { nord } from "@milkdown/theme-nord"
import { Milkdown, MilkdownProvider, useEditor } from "@milkdown/react"
import "katex/dist/katex.min.css"
import { Pencil, Eye } from "lucide-react"
import { formatChapterWriting } from "@/lib/chapter-formatting"
import { parseFrontmatter } from "@/lib/frontmatter"
import { isImeComposing } from "@/lib/keyboard-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import { FrontmatterPanel } from "@/components/editor/frontmatter-panel"
import { WikiReader } from "@/components/editor/wiki-reader"
import { ChapterGatingProgress } from "./wiki-gating-progress"
import { useWikiStore } from "@/stores/wiki-store"
import { useEditorUnsavedSignal } from "@/components/layout/use-unsaved-close-guard"
import { WikiEditorInlineHints, type InlineSuggestionNote } from "./wiki-editor-inline-hints"
import type { InlineHintDiagnostic } from "./wiki-editor-gutter-helpers"
import {
  rebuildChapterBody,
  splitChapterHeading,
  type ChapterBodySelection,
  type ChapterSelectionAction,
} from "@/lib/chapter-selection"
import type { PendingEditorHighlight } from "@/stores/wiki-store"

interface WikiEditorInnerProps {
  content: string
  onSave: (markdown: string) => void
}

interface WritingTextareaProps {
  content: string
  onSave: (markdown: string) => void
  autoFocus?: boolean
  onSelectionAction?: (action: ChapterSelectionAction, selection: ChapterBodySelection) => void
  selectionActionDisabled?: boolean
  highlightRequest?: PendingEditorHighlight | null
  onHighlightHandled?: () => void
  onAdoptHintNote?: (note: InlineSuggestionNote) => void
}

interface FloatingToolbarPosition {
  top: number
  left: number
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

function insertIndentedNewlineOnEnter(params: {
  event: ReactKeyboardEvent<HTMLTextAreaElement>
  value: string
  heading: string
  textareaRef: React.RefObject<HTMLTextAreaElement | null>
  setValue: (next: string) => void
  markDirty: () => void
  rebuild: (h: string, b: string) => void
  scheduleRaf: (key: WritingRafKey, task: () => void) => () => void
  resize: (forceFullReflow?: boolean) => void
}): void {
  const { event, value, heading, textareaRef, setValue, markDirty, rebuild, scheduleRaf, resize } = params
  // Don't treat the Enter that commits an IME candidate as a newline —
  // the user is still mid-composition (Chinese / Japanese / Korean)
  // and would get a spurious "\n　　" inserted into the body.
  if (isImeComposing(event)) return
  if (event.key !== "Enter" || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return
  event.preventDefault()
  const target = event.currentTarget
  const start = target.selectionStart
  const end = target.selectionEnd
  const before = target.value
  let insertedByExecCommand = false
  try {
    insertedByExecCommand =
      typeof document.execCommand === "function"
      && document.execCommand("insertText", false, "\n　　")
      && target.value !== before
  } catch (err) {
    logger.warn("wiki-editor", "execCommand insertText failed", { error: toErrorMessage(err) })
    insertedByExecCommand = false
  }
  if (insertedByExecCommand) {
    const next = target.value
    setValue(next)
    markDirty()
    rebuild(heading, next)
    scheduleRaf("enter", () => {
      resize()
    })
    return
  }
  const next = `${value.slice(0, start)}\n　　${value.slice(end)}`
  setValue(next)
  markDirty()
  rebuild(heading, next)
  scheduleRaf("enter", () => {
    if (!textareaRef.current) return
    const caret = start + 3
    target.selectionStart = caret
    target.selectionEnd = caret
    resize()
  })
}

type WritingRafKey = "autoFocus" | "highlight" | "enter" | "valueResize"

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

  return { scheduleRaf, scheduleBlurClear }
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
    const el = textareaRef.current
    /* v8 ignore next */
    if (!el) return
    /* v8 ignore next */
    const resizeTarget = el.parentElement ?? el
    let frame: number | null = null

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

    const observer = new ResizeObserver(scheduleResize)
    observer.observe(resizeTarget)
    return () => {
      if (frame !== null) cancelAnimationFrame(frame)
      observer.disconnect()
    }
  }, [textareaRef, resize])

  return resize
}

function WritingTextarea({
  content,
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
  const initial = useMemo(() => splitChapterHeading(content), [content])
  const [heading, setHeading] = useState(initial.heading)
  const [value, setValue] = useState(initial.body)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const previousBodyRef = useRef(initial.body)
  const headingRef = useRef(heading)
  headingRef.current = heading
  const valueRef = useRef(value)
  valueRef.current = value
  const [selection, setSelection] = useState<ChapterBodySelection | null>(null)
  const [toolbarPosition, setToolbarPosition] = useState<FloatingToolbarPosition | null>(null)
  const { scheduleRaf, scheduleBlurClear } = useWritingTextareaDeferredTasks()

  useEffect(() => {
    const { heading: h, body: b } = splitChapterHeading(content)
    if (document.activeElement === textareaRef.current) {
      const currentHeading = headingRef.current
      const currentValue = valueRef.current
      const normalizedDraft = splitChapterHeading(formatChapterWriting(rebuildChapterBody(currentHeading, currentValue)))
      if (normalizedDraft.heading === h && normalizedDraft.body === b && (currentHeading !== h || currentValue !== b)) {
        previousBodyRef.current = currentValue
        return
      }
    }
    const previousBody = previousBodyRef.current
    previousBodyRef.current = b
    setHeading(h)
    setValue(b)
    setSelection(null)
    setToolbarPosition(null)
    /* v8 ignore next */
    if (!autoFocus) return
    return scheduleRaf("autoFocus", () => {
      focusWritingTextareaAtEnd(textareaRef.current, previousBody.length, b.length)
    })
  }, [content, autoFocus, scheduleRaf])

  const rebuild = useCallback((h: string, b: string) => {
    onSave(h ? `# ${h}\n\n${b}` : b)
  }, [onSave])

  const resize = useAutoResizeTextarea(textareaRef, value, scheduleRaf)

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

  useEffect(() => {
    if (!highlightRequest) return
    const target = highlightRequest.text.trim()
    const textarea = textareaRef.current
    if (!textarea || !target) {
      onHighlightHandled?.()
      return
    }
    const start = value.indexOf(target)
    if (start < 0) {
      onHighlightHandled?.()
      return
    }
    const end = start + target.length
    return scheduleRaf("highlight", () => {
      scrollWritingTextareaToRange(textarea, value, start, end, refreshSelection, onHighlightHandled)
    })
  }, [highlightRequest, onHighlightHandled, refreshSelection, scheduleRaf, value])

  useEffect(() => {
    if (!selection || !onSelectionAction) return
    const handleWindowChange = () => refreshSelection()
    document.addEventListener("scroll", handleWindowChange, true)
    window.addEventListener("resize", handleWindowChange)
    return () => {
      document.removeEventListener("scroll", handleWindowChange, true)
      window.removeEventListener("resize", handleWindowChange)
    }
  }, [selection, onSelectionAction, refreshSelection])

  const triggerSelectionAction = useCallback((
    action: ChapterSelectionAction,
    activeSelection: ChapterBodySelection,
    handler: (action: ChapterSelectionAction, selection: ChapterBodySelection) => void,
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

  return (
    <div className="relative flex w-full flex-col">
      <WikiEditorInlineHints
        text={value}
        onLocateHint={locateHint}
        onAdoptHintNote={onAdoptHintNote}
        showWavyGutter
      />
      {selection && toolbarPosition && onSelectionAction ? (
        <div
          data-selection-toolbar="true"
          className="fixed z-30 flex items-center gap-1 rounded-full border border-border/80 bg-background/95 px-2 py-1 elevation-3 backdrop-blur"
          style={{ top: toolbarPosition.top, left: toolbarPosition.left, transform: "translate(-50%, -100%)" }}
        >
          <button
            type="button"
            disabled={selectionActionDisabled}
            className="rounded-full px-2 py-1 text-xs font-medium text-foreground transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => triggerSelectionAction("polish", selection, onSelectionAction)}
          >{t("editor.selectionToolbar.polish")}</button>
          <button
            type="button"
            disabled={selectionActionDisabled}
            className="rounded-full px-2 py-1 text-xs font-medium text-foreground transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => triggerSelectionAction("de-ai", selection, onSelectionAction)}
            aria-label={t("editor.selectionToolbar.deAi")}
          >
            {t("editor.selectionToolbar.deAi")}
          </button>
        </div>
      ) : null}
      <textarea
        ref={textareaRef}
        aria-label={t("editor.writingBodyAria")}
        value={value}
        onChange={(e) => {
          const next = e.target.value
          setValue(next)
          setSelection(null)
          setToolbarPosition(null)
          markDirty()
          rebuild(heading, next)
        }}
        onSelect={refreshSelection}
        onMouseUp={refreshSelection}
        onKeyUp={refreshSelection}
        onBlur={() => {
          scheduleBlurClear(() => {
            const active = document.activeElement
            if (active instanceof HTMLElement && active.closest("[data-selection-toolbar='true']")) {
              return
            }
            setSelection(null)
            setToolbarPosition(null)
          })
        }}
        onKeyDown={(event) => {
          insertIndentedNewlineOnEnter({
            event,
            value,
            heading,
            textareaRef,
            setValue,
            markDirty,
            rebuild,
            scheduleRaf,
            resize,
          })
        }}
        className="w-full resize-none overflow-hidden border-0 bg-transparent p-0 text-[1.0625rem] leading-[1.95] tracking-[0.015em] text-foreground outline-none focus-visible:shadow-none"
        style={{ 
          fontFamily: "inherit",
          minHeight: "100%",
          height: "auto"
        }}
        spellCheck={false}
      />
    </div>
  )
}

function WikiEditorInner({ content, onSave }: WikiEditorInnerProps) {
  const dataVersion = useWikiStore((s) => s?.dataVersion ?? 0)
  const { markDirty } = useEditorUnsavedSignal(dataVersion)

  useEditor(
    (root) =>
      Editor.make()
        .config(nord)
        .config((ctx) => {
          ctx.set(rootCtx, root)
          ctx.set(defaultValueCtx, content)
          ctx.get(listenerCtx).markdownUpdated((_ctx, markdown) => {
            markDirty()
            onSave(markdown)
          })
        })
        .use(commonmark)
        .use(gfm)
        .use(math)
        .use(history)
        .use(listener),
    [],
  )

  return <Milkdown />
}

interface WikiEditorProps {
  content: string
  onSave: (markdown: string) => void
  defaultMode?: "read" | "edit"
  immersiveWriting?: boolean
  onSelectionAction?: (action: ChapterSelectionAction, selection: ChapterBodySelection) => void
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
  defaultMode = "read",
  immersiveWriting = false,
  onSelectionAction,
  selectionActionDisabled = false,
  highlightRequest,
  onHighlightHandled,
  onAdoptHintNote,
}: WikiEditorProps) {
  // Default to read mode (ReactMarkdown render). Edit mode swaps
  // in Milkdown WYSIWYG. We default to read because:
  //   1. Milkdown's commonmark/gfm preset has no wikilink schema,
  //      so `[[…]]` shows up as raw text — exactly what users
  //      called out as "looking like raw code".
  //   2. We can pre-process wikilinks for the read view safely
  //      (the rendered output is throwaway). Doing the same in
  //      Milkdown would be a save-corruption hazard because
  //      Milkdown serializes its current state on save — the
  //      transformed `[label](#slug)` would overwrite the
  //      original `[[…]]` source.
  //   3. Users read wiki pages far more often than they edit
  //      them; the toggle makes editing a deliberate action
  //      rather than the default state.
  const [mode, setMode] = useState<"read" | "edit">(defaultMode)
  const focusMode = useWikiStore((s) => Boolean(s?.focusMode))

  // Split frontmatter from body. Both modes consume `body`;
  // Milkdown additionally rebuilds the full file via `rawBlock`
  // on save so user-managed YAML survives untouched.
  const { frontmatter, body, rawBlock } = useMemo(
    () => parseFrontmatter(content),
    [content],
  )

  const processedBody = useMemo(() => wrapBareMathBlocks(body), [body])

  const handleSave = useMemo(
    () => (markdown: string) => onSave(rawBlock + markdown),
    [onSave, rawBlock],
  )

  useEffect(() => {
    setMode(defaultMode)
  }, [defaultMode])

  const effectiveMode = immersiveWriting ? "edit" : mode

  return (
    <div className={immersiveWriting ? "relative flex h-full min-h-0 flex-col overflow-hidden" : "relative flex h-full min-h-0 flex-col overflow-auto"}>
      {!focusMode && <ChapterGatingProgress />}
      {!immersiveWriting && (
        <button
          type="button"
          onClick={() => setMode((m) => (m === "read" ? "edit" : "read"))}
          title={mode === "read" ? "Edit (raw markdown)" : "Done editing"}
          className="absolute right-3 top-3 z-10 inline-flex items-center gap-1 rounded-md border border-border/60 bg-background/90 px-2 py-1 text-xs text-muted-foreground elevation-1 transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {mode === "read" ? <Pencil className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
          {mode === "read" ? "Edit" : "Done"}
        </button>
      )}

      {effectiveMode === "read" ? (
        <div className="min-h-0 flex-1 overflow-auto px-6 py-6">
          {!immersiveWriting && frontmatter && <FrontmatterPanel data={frontmatter} />}
          <WikiReader body={body} />
        </div>
      ) : (
        immersiveWriting ? (
          <div className="immersive-scroll-container subtle-scroll flex min-h-0 w-full flex-1 flex-col overflow-auto bg-muted/20">
            <div className={focusMode ? "mx-auto w-full min-w-0 max-w-[42rem] px-5 py-3 sm:px-8" : "mx-auto w-full min-w-0 max-w-[44rem] px-6 py-5 sm:px-8"}>
              <div className="soft-card rounded-2xl border border-border/70 bg-background px-7 py-6 pb-[24vh] transition-colors focus-within:border-border">
                <WritingTextarea
                  content={body}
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
          <MilkdownProvider>
            <div className="prose prose-invert min-h-0 min-w-0 flex-1 max-w-none overflow-auto p-6">
              {!immersiveWriting && frontmatter && <FrontmatterPanel data={frontmatter} />}
              <WikiEditorInlineHints text={body} onAdoptHintNote={onAdoptHintNote} />
              <WikiEditorInner content={processedBody} onSave={handleSave} />
            </div>
          </MilkdownProvider>
        )
      )}
    </div>
  )
}

function getTextareaSelectionToolbarPosition(
  textarea: HTMLTextAreaElement,
  start: number,
  end: number,
): FloatingToolbarPosition | null {
  const text = textarea.value.slice(start, end) || "\u200b"

  const style = window.getComputedStyle(textarea)
  const mirror = document.createElement("div")
  const marker = document.createElement("span")
  const textareaRect = textarea.getBoundingClientRect()

  const mirroredStyles = [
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

  mirror.style.position = "absolute"
  mirror.style.visibility = "hidden"
  mirror.style.top = "0"
  mirror.style.left = "-9999px"
  mirror.style.whiteSpace = "pre-wrap"
  mirror.style.wordWrap = "break-word"
  mirror.style.overflowWrap = "break-word"

  for (const key of mirroredStyles) {
    mirror.style[key] = style[key]
  }

  mirror.textContent = textarea.value.slice(0, start)
  marker.textContent = text
  mirror.appendChild(marker)
  document.body.appendChild(mirror)

  const mirrorRect = mirror.getBoundingClientRect()
  const markerRect = marker.getBoundingClientRect()
  const left = textareaRect.left + (markerRect.left - mirrorRect.left) - textarea.scrollLeft + markerRect.width / 2
  const top = textareaRect.top + (markerRect.top - mirrorRect.top) - textarea.scrollTop - 8

  document.body.removeChild(mirror)

  return { top, left }
}
