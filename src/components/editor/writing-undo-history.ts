import { useCallback, useEffect, useRef, type KeyboardEvent as ReactKeyboardEvent, type MutableRefObject, type RefObject } from "react"
import { isImeComposing } from "@/lib/keyboard-utils"
import { normalizePath } from "@/lib/path-utils"
import { registerProjectResetCallback } from "@/lib/project-reset-registry"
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
  /** 刚被磁盘重载/采纳刷新/项目切换清空时置位，防止紧随其后的受控内容同步把旧正文压回撤销栈。 */
  justCleared: boolean
}

interface RecordedBurstState {
  value: string
  start: number
  end: number
  timestamp: number
}

const MAX_WRITING_UNDO_ENTRIES = 500
const MAX_CACHED_UNDO_CHAPTERS = 16
const MAX_TOTAL_UNDO_CHARS = 8_000_000
const COALESCE_WINDOW_MS = 500
const COALESCE_MAX_DELTA = 12
const BOUNDARY_CHAR_RE = /[\n。！？!?]/

const chapterUndoCache = new Map<string, ChapterUndoStacks>()

function countStacksChars(stacks: ChapterUndoStacks): number {
  let chars = 0
  for (const entry of stacks.undo) chars += entry.value.length
  for (const entry of stacks.redo) chars += entry.value.length
  return chars
}

function pruneUndoCacheByCharBudget(activeStacks: ChapterUndoStacks | null): void {
  let totalChars = 0
  for (const stacks of chapterUndoCache.values()) {
    totalChars += countStacksChars(stacks)
  }
  if (totalChars <= MAX_TOTAL_UNDO_CHARS) return

  // 1. 优先淘汰最旧的非当前章节撤销缓存
  for (const [key, stacks] of [...chapterUndoCache.entries()]) {
    if (totalChars <= MAX_TOTAL_UNDO_CHARS) break
    if (stacks === activeStacks) continue
    totalChars -= countStacksChars(stacks)
    chapterUndoCache.delete(key)
  }

  // 2. 若当前章节自身仍超总字符预算，优先裁最旧 redo 再裁最旧 undo（至少保留最新 1 条）
  if (activeStacks && totalChars > MAX_TOTAL_UNDO_CHARS) {
    while (totalChars > MAX_TOTAL_UNDO_CHARS && activeStacks.redo.length > 0) {
      const removed = activeStacks.redo.shift()
      if (removed) totalChars -= removed.value.length
    }
    while (totalChars > MAX_TOTAL_UNDO_CHARS && activeStacks.undo.length > 1) {
      const removed = activeStacks.undo.shift()
      if (removed) totalChars -= removed.value.length
    }
  }
}

function matchesUndoCacheKey(cacheKey: string, targetPath: string, normalizedTarget: string): boolean {
  if (cacheKey === targetPath || normalizePath(cacheKey) === normalizedTarget) return true
  const sepIndex = cacheKey.indexOf("::")
  if (sepIndex >= 0) {
    const suffix = cacheKey.slice(sepIndex + 2)
    if (suffix === targetPath || normalizePath(suffix) === normalizedTarget) return true
  }
  return false
}

/**
 * 清空指定章节或全量章节的撤销/重做栈（供磁盘重载、采纳刷新与项目切换调用）：
 * 同步原地清空数组以立即失效已挂载编辑器的引用，并置位 `justCleared` 阻断重载回写污染。
 */
export function clearChapterUndoHistory(filePath?: string): void {
  if (!filePath) {
    for (const stacks of chapterUndoCache.values()) {
      stacks.undo.length = 0
      stacks.redo.length = 0
      stacks.justCleared = true
    }
    chapterUndoCache.clear()
    return
  }
  const normalizedTarget = normalizePath(filePath)
  for (const [key, stacks] of [...chapterUndoCache.entries()]) {
    if (matchesUndoCacheKey(key, filePath, normalizedTarget)) {
      stacks.undo.length = 0
      stacks.redo.length = 0
      stacks.justCleared = true
      chapterUndoCache.delete(key)
    }
  }
}

registerProjectResetCallback("writing-undo-history", () => {
  clearChapterUndoHistory()
})

function getOrCreateChapterStacks(filePath: string | null | undefined): ChapterUndoStacks {
  if (!filePath) return { undo: [], redo: [], justCleared: false }
  const existing = chapterUndoCache.get(filePath)
  if (existing) {
    chapterUndoCache.delete(filePath)
    chapterUndoCache.set(filePath, existing)
    return existing
  }
  const created: ChapterUndoStacks = { undo: [], redo: [], justCleared: false }
  chapterUndoCache.set(filePath, created)
  while (chapterUndoCache.size > MAX_CACHED_UNDO_CHAPTERS) {
    const oldestKey = chapterUndoCache.keys().next().value
    if (oldestKey === undefined) break
    chapterUndoCache.delete(oldestKey)
  }
  return created
}

function touchChapterCache(
  filePath: string | null | undefined,
  stacks: ChapterUndoStacks | null,
): void {
  if (!filePath || !stacks) return
  chapterUndoCache.delete(filePath)
  chapterUndoCache.set(filePath, stacks)
  while (chapterUndoCache.size > MAX_CACHED_UNDO_CHAPTERS) {
    const oldestKey = chapterUndoCache.keys().next().value
    if (oldestKey === undefined) break
    chapterUndoCache.delete(oldestKey)
  }
  pruneUndoCacheByCharBudget(stacks)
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

function insertIndentedParagraphBreak(params: {
  target: HTMLTextAreaElement
  currentValue: string
  start: number
  end: number
  suppressNextChangeRef: MutableRefObject<boolean>
  valueRef: MutableRefObject<string>
  headingRef: MutableRefObject<string>
  textareaRef: RefObject<HTMLTextAreaElement | null>
  setValue: (next: string) => void
  markDirty: () => void
  rebuild: (h: string, b: string) => void
  scheduleRaf: (key: WritingRafKey, task: () => void) => () => void
  resize: (forceFullReflow?: boolean) => void
}): void {
  const {
    target, currentValue, start, end, suppressNextChangeRef,
    valueRef, headingRef, textareaRef, setValue, markDirty, rebuild, scheduleRaf, resize,
  } = params
  const replaced = applyProgrammaticTextareaReplace(target, "\n　　", start, end, "insertText", suppressNextChangeRef)
  const next = replaced.applied ? replaced.nextValue : `${currentValue.slice(0, start)}\n　　${currentValue.slice(end)}`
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
    const stacks = activeStacksRef.current
    if (stacks) stacks.justCleared = false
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
      touchChapterCache(activeFilePathRef.current, stacks)
      return
    }
    stack.push(snapshot)
    if (stack.length > MAX_WRITING_UNDO_ENTRIES) stack.shift()
    redoStackRef.current.length = 0
    lastRecordedRef.current = { ...snapshot, timestamp: now }
    touchChapterCache(activeFilePathRef.current, stacks)
  }, [])

  /** 同文件非重载外部替换（如采纳内联 AI 选区改写）前留存快照，使 Ctrl+Z 可直接撤回。 */
  const recordExternalReplacement = useCallback(
    (snapshot: WritingUndoSnapshot) => {
      const stacks = activeStacksRef.current
      if (stacks?.justCleared) {
        stacks.justCleared = false
        lastRecordedRef.current = null
        return
      }
      recordSnapshot(snapshot, { forceCommit: true })
    },
    [recordSnapshot],
  )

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
      touchChapterCache(activeFilePathRef.current, activeStacksRef.current)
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
      insertIndentedParagraphBreak({
        target, currentValue, start, end, suppressNextChangeRef,
        valueRef, headingRef, textareaRef, setValue, markDirty, rebuild, scheduleRaf, resize,
      })
    },
    [headingRef, markDirty, rebuild, recordSnapshot, resize, scheduleRaf, setValue, textareaRef, valueRef],
  )

  return { recordSnapshot, recordExternalReplacement, handleUndoRedoKeyDown, handleEnterKeyDown, suppressNextChangeRef }
}
