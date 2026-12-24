import { useCallback, useEffect, useRef, type KeyboardEvent as ReactKeyboardEvent, type MutableRefObject, type RefObject } from "react"
import { isImeComposing } from "@/lib/keyboard-utils"
import { logger, toErrorMessage } from "@/lib/utils"

export type WritingRafKey = "autoFocus" | "highlight" | "enter" | "valueResize"

export interface WritingUndoSnapshot {
  value: string
  start: number
  end: number
}

export interface RecordSnapshotOptions {
  forceCommit?: boolean
  nextValue?: string
}

interface ChapterUndoStacks {
  undo: WritingUndoSnapshot[]
  redo: WritingUndoSnapshot[]
}

interface RecordedBurstState {
  value: string
  start: number
  end: number
  timestamp: number
}

const MAX_WRITING_UNDO_ENTRIES = 500
const MAX_CACHED_UNDO_CHAPTERS = 16
const COALESCE_WINDOW_MS = 500
const COALESCE_MAX_DELTA = 12
const BOUNDARY_CHAR_RE = /[\n。！？!?]/

const chapterUndoCache = new Map<string, ChapterUndoStacks>()

function getOrCreateChapterStacks(filePath: string | null | undefined): ChapterUndoStacks {
  if (!filePath) return { undo: [], redo: [] }
  const existing = chapterUndoCache.get(filePath)
  if (existing) {
    chapterUndoCache.delete(filePath)
    chapterUndoCache.set(filePath, existing)
    return existing
  }
  const created: ChapterUndoStacks = { undo: [], redo: [] }
  chapterUndoCache.set(filePath, created)
  while (chapterUndoCache.size > MAX_CACHED_UNDO_CHAPTERS) {
    const oldestKey = chapterUndoCache.keys().next().value
    if (oldestKey === undefined) break
    chapterUndoCache.delete(oldestKey)
  }
  return created
}

function touchChapterCache(filePath: string | null | undefined): void {
  if (!filePath) return
  const existing = chapterUndoCache.get(filePath)
  if (!existing) return
  chapterUndoCache.delete(filePath)
  chapterUndoCache.set(filePath, existing)
}

function measureTextDelta(prev: string, next: string): { changedChars: number; hasBoundary: boolean } {
  let prefix = 0
  const minLen = Math.min(prev.length, next.length)
  while (prefix < minLen && prev.charCodeAt(prefix) === next.charCodeAt(prefix)) {
    prefix += 1
  }
  let suffix = 0
  while (
    suffix < minLen - prefix &&
    prev.charCodeAt(prev.length - 1 - suffix) === next.charCodeAt(next.length - 1 - suffix)
  ) {
    suffix += 1
  }
  const removed = prev.slice(prefix, prev.length - suffix)
  const inserted = next.slice(prefix, next.length - suffix)
  return {
    changedChars: Math.max(removed.length, inserted.length),
    hasBoundary: BOUNDARY_CHAR_RE.test(removed) || BOUNDARY_CHAR_RE.test(inserted),
  }
}

function shouldCoalesceSnapshot(
  lastRecorded: RecordedBurstState | null,
  snapshot: WritingUndoSnapshot,
  now: number,
  options?: RecordSnapshotOptions,
): boolean {
  if (!lastRecorded || options?.forceCommit) return false
  if (snapshot.start !== snapshot.end || lastRecorded.start !== lastRecorded.end) return false
  if (now - lastRecorded.timestamp > COALESCE_WINDOW_MS) return false
  if (Math.abs(snapshot.start - lastRecorded.start) > COALESCE_MAX_DELTA) return false
  const delta = measureTextDelta(lastRecorded.value, snapshot.value)
  if (delta.changedChars > COALESCE_MAX_DELTA || delta.hasBoundary) return false
  if (options?.nextValue !== undefined) {
    const upcoming = measureTextDelta(snapshot.value, options.nextValue)
    if (upcoming.changedChars > COALESCE_MAX_DELTA) return false
  }
  return true
}

function dispatchProgrammaticInputEvent(
  target: HTMLTextAreaElement,
  inputType: string,
  data: string | null,
  suppressNextChangeRef: MutableRefObject<boolean>,
): void {
  suppressNextChangeRef.current = true
  try {
    const evt =
      typeof InputEvent === "function"
        ? new InputEvent("input", { bubbles: true, inputType, data })
        : new Event("input", { bubbles: true })
    target.dispatchEvent(evt)
  } finally {
    suppressNextChangeRef.current = false
  }
}

export function applyProgrammaticTextareaReplace(
  target: HTMLTextAreaElement,
  replacement: string,
  rangeStart: number,
  rangeEnd: number,
  inputType: string,
  suppressNextChangeRef: MutableRefObject<boolean>,
): { applied: boolean; nextValue: string } {
  try {
    if (typeof target.setRangeText === "function") {
      target.setRangeText(replacement, rangeStart, rangeEnd, "end")
      dispatchProgrammaticInputEvent(target, inputType, replacement, suppressNextChangeRef)
      return { applied: true, nextValue: target.value }
    }
  } catch (err) {
    logger.warn("wiki-editor", "setRangeText insertText failed", { error: toErrorMessage(err) })
  }
  return {
    applied: false,
    nextValue: `${target.value.slice(0, rangeStart)}${replacement}${target.value.slice(rangeEnd)}`,
  }
}

export function useWritingUndoHistory(params: {
  filePath?: string | null
  textareaRef: RefObject<HTMLTextAreaElement | null>
  headingRef: MutableRefObject<string>
  valueRef: MutableRefObject<string>
  setValue: (next: string) => void
  markDirty: () => void
  rebuild: (h: string, b: string) => void
  scheduleRaf: (key: WritingRafKey, task: () => void) => () => void
  resize: (forceFullReflow?: boolean) => void
}) {
  const { filePath, textareaRef, headingRef, valueRef, setValue, markDirty, rebuild, scheduleRaf, resize } = params
  const activeStacksRef = useRef<ChapterUndoStacks | null>(null)
  if (activeStacksRef.current === null) {
    activeStacksRef.current = getOrCreateChapterStacks(filePath)
  }
  const activeFilePathRef = useRef<string | null | undefined>(filePath)
  const undoStackRef = useRef<WritingUndoSnapshot[]>(activeStacksRef.current.undo)
  const redoStackRef = useRef<WritingUndoSnapshot[]>(activeStacksRef.current.redo)
  const lastRecordedRef = useRef<RecordedBurstState | null>(null)
  const suppressNextChangeRef = useRef(false)

  useEffect(() => {
    if (activeFilePathRef.current === filePath) return
    activeFilePathRef.current = filePath
    const stacks = getOrCreateChapterStacks(filePath)
    activeStacksRef.current = stacks
    undoStackRef.current = stacks.undo
    redoStackRef.current = stacks.redo
    lastRecordedRef.current = null
  }, [filePath])

  const recordSnapshot = useCallback((snapshot: WritingUndoSnapshot, options?: RecordSnapshotOptions) => {
    const stack = undoStackRef.current
    const now = Date.now()
    const top = stack[stack.length - 1]
    if (top && top.value === snapshot.value && top.start === snapshot.start && top.end === snapshot.end) {
      lastRecordedRef.current = { ...snapshot, timestamp: now }
      return
    }
    if (stack.length > 0 && shouldCoalesceSnapshot(lastRecordedRef.current, snapshot, now, options)) {
      lastRecordedRef.current = { ...snapshot, timestamp: now }
      redoStackRef.current.length = 0
      touchChapterCache(activeFilePathRef.current)
      return
    }
    stack.push(snapshot)
    if (stack.length > MAX_WRITING_UNDO_ENTRIES) stack.shift()
    redoStackRef.current.length = 0
    lastRecordedRef.current = { ...snapshot, timestamp: now }
    touchChapterCache(activeFilePathRef.current)
  }, [])

  const applySnapshot = useCallback(
    (target: HTMLTextAreaElement, snap: WritingUndoSnapshot, inputType: "historyUndo" | "historyRedo") => {
      applyProgrammaticTextareaReplace(
        target,
        snap.value,
        0,
        target.value.length,
        inputType,
        suppressNextChangeRef,
      )
      valueRef.current = snap.value
      setValue(snap.value)
      markDirty()
      rebuild(headingRef.current, snap.value)
      scheduleRaf("enter", () => {
        if (!textareaRef.current) return
        if (target.value === snap.value) {
          target.selectionStart = snap.start
          target.selectionEnd = snap.end
        }
        resize()
      })
    },
    [headingRef, markDirty, rebuild, resize, scheduleRaf, setValue, textareaRef, valueRef],
  )

  const handleUndoRedoKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLTextAreaElement>): boolean => {
      if (isImeComposing(event) || event.altKey || !(event.ctrlKey || event.metaKey)) return false
      const key = event.key.toLowerCase()
      const isUndo = key === "z" && !event.shiftKey
      const isRedo = key === "y" || (key === "z" && event.shiftKey)
      if (!isUndo && !isRedo) return false
      const sourceStack = isUndo ? undoStackRef.current : redoStackRef.current
      if (sourceStack.length === 0) return false
      event.preventDefault()
      const target = event.currentTarget
      const snap = sourceStack.pop()!
      const destStack = isUndo ? redoStackRef.current : undoStackRef.current
      destStack.push({
        value: valueRef.current,
        start: target.selectionStart ?? valueRef.current.length,
        end: target.selectionEnd ?? valueRef.current.length,
      })
      if (destStack.length > MAX_WRITING_UNDO_ENTRIES) destStack.shift()
      lastRecordedRef.current = null
      touchChapterCache(activeFilePathRef.current)
      applySnapshot(target, snap, isUndo ? "historyUndo" : "historyRedo")
      return true
    },
    [applySnapshot, valueRef],
  )

  const handleEnterKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLTextAreaElement>): void => {
      // 组合态（中文/日文/韩文 IME）下的 Enter 用于确认候选词，避免误插入首行缩进换行
      if (isImeComposing(event)) return
      if (event.key !== "Enter" || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return
      event.preventDefault()
      const target = event.currentTarget
      const start = target.selectionStart
      const end = target.selectionEnd
      const currentValue = valueRef.current
      recordSnapshot({ value: currentValue, start, end }, { forceCommit: true })
      const replaced = applyProgrammaticTextareaReplace(
        target,
        "\n　　",
        start,
        end,
        "insertText",
        suppressNextChangeRef,
      )
      const next = replaced.applied
        ? replaced.nextValue
        : `${currentValue.slice(0, start)}\n　　${currentValue.slice(end)}`
      valueRef.current = next
      setValue(next)
      markDirty()
      rebuild(headingRef.current, next)
      scheduleRaf("enter", () => {
        if (!textareaRef.current) return
        if (target.value === next) {
          const caret = start + 3
          target.selectionStart = caret
          target.selectionEnd = caret
        }
        resize()
      })
    },
    [headingRef, markDirty, rebuild, recordSnapshot, resize, scheduleRaf, setValue, textareaRef, valueRef],
  )

  return { recordSnapshot, handleUndoRedoKeyDown, handleEnterKeyDown, suppressNextChangeRef }
}
