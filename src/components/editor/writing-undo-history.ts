import { useCallback, useEffect, useRef, type KeyboardEvent as ReactKeyboardEvent, type MutableRefObject, type RefObject } from "react"
import { isImeComposing } from "@/lib/keyboard-utils"
import { logger, toErrorMessage } from "@/lib/utils"

export type WritingRafKey = "autoFocus" | "highlight" | "enter" | "valueResize"

export interface WritingUndoSnapshot {
  value: string
  start: number
  end: number
}

const MAX_WRITING_UNDO_ENTRIES = 100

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

function applyProgrammaticTextareaReplace(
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
  const undoStackRef = useRef<WritingUndoSnapshot[]>([])
  const redoStackRef = useRef<WritingUndoSnapshot[]>([])
  const suppressNextChangeRef = useRef(false)

  useEffect(() => {
    undoStackRef.current = []
    redoStackRef.current = []
  }, [filePath])

  const recordSnapshot = useCallback((snapshot: WritingUndoSnapshot) => {
    const stack = undoStackRef.current
    const top = stack[stack.length - 1]
    if (top && top.value === snapshot.value && top.start === snapshot.start && top.end === snapshot.end) {
      return
    }
    stack.push(snapshot)
    if (stack.length > MAX_WRITING_UNDO_ENTRIES) stack.shift()
    redoStackRef.current = []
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
      recordSnapshot({ value: currentValue, start, end })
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
