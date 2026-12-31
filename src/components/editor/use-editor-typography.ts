// SPDX-License-Identifier: GPL-3.0-only
// 外抽编辑器排版 CSS 变量、IME 安全打字机居中滚屏与手打净增采集 Hook，
// 供 TASK-040 经 wiki-editor-stage-d1-extensions.tsx 以极简方式接入 wiki-editor.tsx。

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import type { CSSProperties, CompositionEvent, KeyboardEvent, RefObject } from "react"
import { preferredScrollBehavior } from "@/hooks/use-prefers-reduced-motion"
import { isImeComposing } from "@/lib/keyboard-utils"
import {
  computeChapterGoalProgress,
  getDailyNetWords,
  recordTypingDelta,
  type ChapterGoalProgress,
  type DailyNetWordRecord,
} from "@/lib/writing-net-words"
import {
  typographyToCssVars,
  useEditorTypographyStore,
  type EditorTypographyConfig,
} from "@/stores/editor-typography-store"

export interface UseEditorTypographyOptions {
  projectPath?: string | null
  filePath?: string | null
  text: string
  textareaRef?: RefObject<HTMLTextAreaElement | null>
  scrollContainerRef?: RefObject<HTMLElement | null>
  targetChars?: number | null
  /** 外部已有 IME 组合态 ref（如 WritingTextarea 内部 composingRef），与内部标记取并集。 */
  isComposingRef?: RefObject<boolean>
}

export interface EditorTypographyController {
  typography: EditorTypographyConfig
  paperCssVars: CSSProperties
  paperSheetStyle: CSSProperties
  paperTextareaStyle: CSSProperties
  dailyNetWords: DailyNetWordRecord
  chapterGoal: ChapterGoalProgress
  isImePaused: boolean
  centerCaret: (event?: KeyboardEvent<HTMLTextAreaElement> | globalThis.KeyboardEvent) => boolean
  editorEventHandlers: {
    onCompositionStart: (event: CompositionEvent<HTMLTextAreaElement>) => void
    onCompositionEnd: (event: CompositionEvent<HTMLTextAreaElement>) => void
    onKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => void
    onKeyUp: (event: KeyboardEvent<HTMLTextAreaElement>) => void
    onPaste: () => void
  }
}

const PASTE_WINDOW_MS = 350
const ASYNC_CHAPTER_HYDRATION_WINDOW_MS = 500

const CARET_MIRROR_STYLE_KEYS = [
  "boxSizing",
  "width",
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
  "overflowWrap",
] as const

interface CaretMeasureMirror {
  doc: Document
  mirror: HTMLDivElement
  prefixNode: Text
  marker: HTMLSpanElement
  styleCache: Record<string, string>
}

let cachedCaretMirror: CaretMeasureMirror | null = null

function getCaretMeasureMirror(doc: Document): CaretMeasureMirror {
  if (cachedCaretMirror && cachedCaretMirror.doc === doc && cachedCaretMirror.mirror.isConnected) {
    return cachedCaretMirror
  }
  const mirror = doc.createElement("div")
  mirror.setAttribute("aria-hidden", "true")
  mirror.setAttribute("data-qmai-caret-mirror", "true")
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
  cachedCaretMirror = {
    doc,
    mirror,
    prefixNode,
    marker,
    styleCache: {},
  }
  return cachedCaretMirror
}

function countNonWhitespaceChars(text: string): number {
  if (!text) return 0
  return text.replace(/[\s\u3000]+/g, "").length
}

function countLinesBeforeCaret(text: string, caretOffset: number): number {
  const limit = Math.max(0, Math.min(caretOffset, text.length))
  let lines = 0
  for (let i = 0; i < limit; i += 1) {
    if (text.charCodeAt(i) === 10) lines += 1
  }
  return lines
}

function measureCaretRelativeVerticalMetrics(
  textarea: HTMLTextAreaElement,
  caretOffset: number,
  fallbackLineHeightPx: number,
): { caretTop: number; lineHeight: number } {
  const style = window.getComputedStyle(textarea)
  const parsedLineHeight = Number.parseFloat(style.lineHeight || "")
  const resolvedLineHeight = Number.isFinite(parsedLineHeight) && parsedLineHeight > 0
    ? parsedLineHeight
    : fallbackLineHeightPx
  const clampedOffset = Math.max(0, Math.min(caretOffset, textarea.value.length))
  const doc = textarea.ownerDocument

  if (doc?.body) {
    const mirrorState = getCaretMeasureMirror(doc)
    const { mirror, prefixNode, marker, styleCache } = mirrorState
    const textareaRect = textarea.getBoundingClientRect()
    for (const key of CARET_MIRROR_STYLE_KEYS) {
      let nextValue = style[key]
      if (key === "width" && (!nextValue || nextValue === "auto") && textareaRect.width > 0) {
        nextValue = `${textareaRect.width}px`
      }
      if (styleCache[key] !== nextValue) {
        mirror.style[key] = nextValue
        styleCache[key] = nextValue
      }
    }
    try {
      prefixNode.data = textarea.value.slice(0, clampedOffset)
      marker.textContent = "\u200b"
      const mirrorRect = mirror.getBoundingClientRect()
      const markerRect = marker.getBoundingClientRect()
      const hasMeasuredLayout =
        markerRect.height > 0 || Math.abs(markerRect.top - mirrorRect.top) > 0.5
      if (hasMeasuredLayout) {
        return {
          caretTop: Math.max(0, markerRect.top - mirrorRect.top),
          lineHeight: markerRect.height > 0 ? markerRect.height : resolvedLineHeight,
        }
      }
    } finally {
      prefixNode.data = ""
      marker.textContent = ""
    }
  }

  // jsdom 或无真实布局环境优雅回退
  const paddingTop = Number.parseFloat(style.paddingTop || "") || 0
  const lineIndex = countLinesBeforeCaret(textarea.value, clampedOffset)
  return {
    caretTop: paddingTop + lineIndex * resolvedLineHeight,
    lineHeight: resolvedLineHeight,
  }
}

function findScrollContainer(textarea: HTMLTextAreaElement): HTMLElement | null {
  let parent = textarea.parentElement
  while (parent) {
    const overflowY = window.getComputedStyle(parent).overflowY
    if (overflowY === "auto" || overflowY === "scroll") {
      return parent
    }
    parent = parent.parentElement
  }
  return null
}

function applyScrollTop(target: HTMLElement, nextTop: number): boolean {
  if (Math.abs(target.scrollTop - nextTop) < 2) {
    return false
  }
  if (typeof target.scrollTo === "function") {
    target.scrollTo({ top: nextTop, behavior: preferredScrollBehavior() })
  } else {
    target.scrollTop = nextTop
  }
  return true
}

function scrollCaretToViewportCenter(
  textarea: HTMLTextAreaElement,
  explicitContainer: HTMLElement | null,
  fallbackLineHeightPx: number,
): boolean {
  const caretOffset = textarea.selectionStart ?? textarea.value.length
  const { caretTop, lineHeight } = measureCaretRelativeVerticalMetrics(
    textarea,
    caretOffset,
    fallbackLineHeightPx,
  )
  const scrollContainer = explicitContainer ?? findScrollContainer(textarea)

  if (scrollContainer) {
    const textareaTopInContainer =
      textarea.getBoundingClientRect().top
      - scrollContainer.getBoundingClientRect().top
      + scrollContainer.scrollTop
    const targetTop = Math.max(
      0,
      Math.round(textareaTopInContainer + caretTop - scrollContainer.clientHeight / 2 + lineHeight / 2),
    )
    return applyScrollTop(scrollContainer, targetTop)
  }

  const targetTop = Math.max(
    0,
    Math.round(caretTop - textarea.clientHeight / 2 + lineHeight / 2),
  )
  return applyScrollTop(textarea, targetTop)
}

function usePaperTypographyStyles(): {
  typography: EditorTypographyConfig
  paperCssVars: CSSProperties
  paperSheetStyle: CSSProperties
  paperTextareaStyle: CSSProperties
} {
  const fontFamily = useEditorTypographyStore((s) => s.fontFamily)
  const fontSizePx = useEditorTypographyStore((s) => s.fontSizePx)
  const lineHeight = useEditorTypographyStore((s) => s.lineHeight)
  const paragraphSpacingEm = useEditorTypographyStore((s) => s.paragraphSpacingEm)
  const firstLineIndentEm = useEditorTypographyStore((s) => s.firstLineIndentEm)
  const maxWidthPx = useEditorTypographyStore((s) => s.maxWidthPx)
  const typewriterMode = useEditorTypographyStore((s) => s.typewriterMode)
  const presetId = useEditorTypographyStore((s) => s.presetId)

  const typography: EditorTypographyConfig = useMemo(
    () => ({
      fontFamily,
      fontSizePx,
      lineHeight,
      paragraphSpacingEm,
      firstLineIndentEm,
      maxWidthPx,
      typewriterMode,
      presetId,
    }),
    [fontFamily, fontSizePx, lineHeight, paragraphSpacingEm, firstLineIndentEm, maxWidthPx, typewriterMode, presetId],
  )

  const paperCssVars = useMemo(
    () => typographyToCssVars(typography) as CSSProperties,
    [typography],
  )

  const paperSheetStyle = useMemo<CSSProperties>(
    () => ({
      ...paperCssVars,
      maxWidth: "var(--paper-max-width)",
    }),
    [paperCssVars],
  )

  const paperTextareaStyle = useMemo<CSSProperties>(
    () => ({
      fontFamily: "var(--paper-font-family)",
      fontSize: "var(--paper-font-size)",
      lineHeight: "var(--paper-line-height)",
      textIndent: "var(--paper-first-line-indent)",
    }),
    [],
  )

  return { typography, paperCssVars, paperSheetStyle, paperTextareaStyle }
}

function useDailyNetWordsTracker(params: {
  projectPath: string
  filePath: string
  text: string
  internalComposingRef: RefObject<boolean>
  isComposingRef?: RefObject<boolean>
}) {
  const { projectPath, filePath, text, internalComposingRef, isComposingRef } = params
  const recentPasteAtRef = useRef<number>(0)
  const scopeKey = `${projectPath}::${filePath}`
  const prevScopeKeyRef = useRef(scopeKey)
  const prevTextRef = useRef(text)
  const pendingCompositionTextRef = useRef<string | null>(null)
  const awaitingFreshChapterTextRef = useRef(false)
  const scopeSwitchedAtRef = useRef(0)
  const [dailyNetWords, setDailyNetWords] = useState<DailyNetWordRecord>(() =>
    getDailyNetWords(projectPath),
  )

  // 切书或切章时重置文本基线并刷新当日统计，杜绝跨书/跨章全文替换及异步帧差误计为手打净增/删改
  useEffect(() => {
    if (prevScopeKeyRef.current !== scopeKey) {
      const carriedStaleText = text.length > 0 && text === prevTextRef.current
      prevScopeKeyRef.current = scopeKey
      prevTextRef.current = text
      pendingCompositionTextRef.current = null
      awaitingFreshChapterTextRef.current = carriedStaleText
      scopeSwitchedAtRef.current = carriedStaleText ? Date.now() : 0
      setDailyNetWords(getDailyNetWords(projectPath))
      return
    }
    if (text === prevTextRef.current) return
    if (awaitingFreshChapterTextRef.current) {
      awaitingFreshChapterTextRef.current = false
      if (Date.now() - scopeSwitchedAtRef.current <= ASYNC_CHAPTER_HYDRATION_WINDOW_MS) {
        prevTextRef.current = text
        return
      }
    }
    if (internalComposingRef.current || isComposingRef?.current === true) {
      pendingCompositionTextRef.current = text
      return
    }
    const isPaste = Date.now() - recentPasteAtRef.current <= PASTE_WINDOW_MS
    recentPasteAtRef.current = 0
    const updated = recordTypingDelta({
      projectPath,
      previousText: prevTextRef.current,
      nextText: text,
      isPaste,
    })
    prevTextRef.current = text
    setDailyNetWords(updated)
  }, [internalComposingRef, isComposingRef, projectPath, scopeKey, text])

  const commitCompositionText = useCallback(
    (fallbackText: string) => {
      awaitingFreshChapterTextRef.current = false
      const committedText = pendingCompositionTextRef.current ?? fallbackText
      pendingCompositionTextRef.current = null
      if (committedText === prevTextRef.current) return
      const updated = recordTypingDelta({
        projectPath,
        previousText: prevTextRef.current,
        nextText: committedText,
        isPaste: false,
      })
      prevTextRef.current = committedText
      setDailyNetWords(updated)
    },
    [projectPath],
  )

  const markUserInput = useCallback(() => {
    awaitingFreshChapterTextRef.current = false
  }, [])

  const markPaste = useCallback(() => {
    awaitingFreshChapterTextRef.current = false
    recentPasteAtRef.current = Date.now()
  }, [])

  return { dailyNetWords, commitCompositionText, markPaste, markUserInput }
}

export function useEditorTypography(options: UseEditorTypographyOptions): EditorTypographyController {
  const {
    projectPath = "",
    filePath = "",
    text,
    textareaRef,
    scrollContainerRef,
    targetChars,
    isComposingRef,
  } = options

  const { typography, paperCssVars, paperSheetStyle, paperTextareaStyle } = usePaperTypographyStyles()
  const { fontSizePx, lineHeight, typewriterMode } = typography

  const internalComposingRef = useRef(false)
  const [isImePaused, setIsImePaused] = useState(false)
  const { dailyNetWords, commitCompositionText, markPaste, markUserInput } = useDailyNetWordsTracker({
    projectPath: projectPath ?? "",
    filePath: filePath ?? "",
    text,
    internalComposingRef,
    isComposingRef,
  })

  const isCurrentlyComposing = useCallback(
    (event?: KeyboardEvent<HTMLTextAreaElement> | globalThis.KeyboardEvent): boolean => {
      if (internalComposingRef.current || isComposingRef?.current === true) return true
      return event ? isImeComposing(event) : false
    },
    [isComposingRef],
  )

  const centerCaret = useCallback(
    (event?: KeyboardEvent<HTMLTextAreaElement> | globalThis.KeyboardEvent): boolean => {
      if (!typewriterMode) return false
      if (isCurrentlyComposing(event)) {
        setIsImePaused(true)
        return false
      }
      setIsImePaused(false)
      const textarea = textareaRef?.current
      if (!textarea) return false
      return scrollCaretToViewportCenter(textarea, scrollContainerRef?.current ?? null, fontSizePx * lineHeight)
    },
    [fontSizePx, isCurrentlyComposing, lineHeight, scrollContainerRef, textareaRef, typewriterMode],
  )

  // 打字机模式下正文变化时在下一帧居中光标，IME 组合态期间严格暂停
  useEffect(() => {
    if (!typewriterMode) return
    if (internalComposingRef.current || isComposingRef?.current === true) {
      setIsImePaused(true)
      return
    }
    const rafId = requestAnimationFrame(() => {
      centerCaret()
    })
    return () => cancelAnimationFrame(rafId)
  }, [centerCaret, isComposingRef, text, typewriterMode])

  const onCompositionStart = useCallback(() => {
    markUserInput()
    internalComposingRef.current = true
    if (typewriterMode) setIsImePaused(true)
  }, [markUserInput, typewriterMode])

  const onCompositionEnd = useCallback(
    (event: CompositionEvent<HTMLTextAreaElement>) => {
      internalComposingRef.current = false
      setIsImePaused(false)
      commitCompositionText(event.currentTarget.value)
      if (typewriterMode) centerCaret()
    },
    [centerCaret, commitCompositionText, typewriterMode],
  )

  const onKeyDown = useCallback(
    (event: KeyboardEvent<HTMLTextAreaElement>) => {
      markUserInput()
      if (isImeComposing(event) && typewriterMode) {
        setIsImePaused(true)
      }
    },
    [markUserInput, typewriterMode],
  )

  const onKeyUp = useCallback(
    (event: KeyboardEvent<HTMLTextAreaElement>) => {
      markUserInput()
      centerCaret(event)
    },
    [centerCaret, markUserInput],
  )

  const chapterGoal = useMemo(
    () => computeChapterGoalProgress(countNonWhitespaceChars(text), targetChars),
    [targetChars, text],
  )

  const editorEventHandlers = useMemo(
    () => ({ onCompositionStart, onCompositionEnd, onKeyDown, onKeyUp, onPaste: markPaste }),
    [markPaste, onCompositionEnd, onCompositionStart, onKeyDown, onKeyUp],
  )

  return {
    typography,
    paperCssVars,
    paperSheetStyle,
    paperTextareaStyle,
    dailyNetWords,
    chapterGoal,
    isImePaused,
    centerCaret,
    editorEventHandlers,
  }
}
