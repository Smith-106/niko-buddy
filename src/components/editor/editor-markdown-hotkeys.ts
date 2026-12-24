// SPDX-License-Identifier: GPL-3.0-only
import type { KeyboardEvent as ReactKeyboardEvent, MutableRefObject, RefObject } from "react"
import { isImeComposing } from "@/lib/keyboard-utils"
import {
  applyProgrammaticTextareaReplace,
  type RecordSnapshotOptions,
  type WritingRafKey,
  type WritingUndoSnapshot,
} from "./writing-undo-history"

type MarkdownInlineMarker = "**" | "*"

interface ToggleWrapResult {
  nextText: string
  selectionStart: number
  selectionEnd: number
}

function isWrappedWithItalicInside(selected: string): boolean {
  if (selected.length < 3 || !selected.startsWith("*") || !selected.endsWith("*")) return false
  // `**bold**` 仅是加粗，不是斜体；`***bold+italic***` 同时含斜体
  if (selected.startsWith("**") && selected.endsWith("**")) {
    return selected.length >= 7 && selected.startsWith("***") && selected.endsWith("***")
  }
  return true
}

function isWrappedWithItalicOutside(text: string, start: number, end: number): boolean {
  if (start < 1 || end + 1 > text.length) return false
  if (text[start - 1] !== "*" || text[end] !== "*") return false
  const prevIsDouble = start >= 2 && text[start - 2] === "*"
  const nextIsDouble = end + 1 < text.length && text[end + 1] === "*"
  if (prevIsDouble && nextIsDouble) {
    const prevIsTriple = start >= 3 && text[start - 3] === "*"
    const nextIsTriple = end + 2 < text.length && text[end + 2] === "*"
    return prevIsTriple && nextIsTriple
  }
  return true
}

function toggleMarkdownWrap(
  text: string,
  rawStart: number,
  rawEnd: number,
  marker: MarkdownInlineMarker,
): ToggleWrapResult {
  const start = Math.max(0, Math.min(rawStart, text.length))
  const end = Math.max(start, Math.min(rawEnd, text.length))
  const mLen = marker.length
  const selected = text.slice(start, end)

  // 1. 折叠光标：若处于空配对标记内（如 `**|**`），则移除空标记；否则插入配对标记并居中光标
  if (start === end) {
    const hasEmptyPair =
      start >= mLen &&
      end + mLen <= text.length &&
      text.slice(start - mLen, start) === marker &&
      text.slice(end, end + mLen) === marker &&
      (marker === "**" || isWrappedWithItalicOutside(text, start, end))
    if (hasEmptyPair) {
      return {
        nextText: `${text.slice(0, start - mLen)}${text.slice(end + mLen)}`,
        selectionStart: start - mLen,
        selectionEnd: start - mLen,
      }
    }
    return {
      nextText: `${text.slice(0, start)}${marker}${marker}${text.slice(end)}`,
      selectionStart: start + mLen,
      selectionEnd: start + mLen,
    }
  }

  // 2. 选区外部紧邻已包裹标记 → 取消包裹
  const wrappedOutside =
    marker === "**"
      ? start >= 2 && end + 2 <= text.length && text.slice(start - 2, start) === "**" && text.slice(end, end + 2) === "**"
      : isWrappedWithItalicOutside(text, start, end)
  if (wrappedOutside) {
    return {
      nextText: `${text.slice(0, start - mLen)}${selected}${text.slice(end + mLen)}`,
      selectionStart: start - mLen,
      selectionEnd: end - mLen,
    }
  }

  // 3. 选区内部自带首尾包裹标记 → 取消包裹
  const wrappedInside =
    marker === "**"
      ? selected.length >= 4 && selected.startsWith("**") && selected.endsWith("**")
      : isWrappedWithItalicInside(selected)
  if (wrappedInside) {
    const unwrapped = selected.slice(mLen, selected.length - mLen)
    return {
      nextText: `${text.slice(0, start)}${unwrapped}${text.slice(end)}`,
      selectionStart: start,
      selectionEnd: start + unwrapped.length,
    }
  }

  // 4. 默认包裹选区，并保留核心文本选中以便连续按快捷键即时反转
  return {
    nextText: `${text.slice(0, start)}${marker}${selected}${marker}${text.slice(end)}`,
    selectionStart: start + mLen,
    selectionEnd: end + mLen,
  }
}

export interface MarkdownFormatHotkeyParams {
  textareaRef: RefObject<HTMLTextAreaElement | null>
  headingRef: MutableRefObject<string>
  valueRef: MutableRefObject<string>
  setValue: (next: string) => void
  markDirty: () => void
  rebuild: (heading: string, body: string) => void
  recordSnapshot: (snapshot: WritingUndoSnapshot, options?: RecordSnapshotOptions) => void
  suppressNextChangeRef: MutableRefObject<boolean>
  scheduleRaf: (key: WritingRafKey, task: () => void) => () => void
  resize: (forceFullReflow?: boolean) => void
}

/**
 * 处理沉浸式写作区的 Markdown 内联格式快捷键：`Ctrl/Cmd+B`（加粗）与 `Ctrl/Cmd+I`（斜体）。
 * 严格遵守 IME 组合态护栏，并在每次变更前提交强制撤销点。
 */
export function handleMarkdownFormatKeyDown(
  event: ReactKeyboardEvent<HTMLTextAreaElement>,
  params: MarkdownFormatHotkeyParams,
): boolean {
  if (isImeComposing(event) || event.altKey || event.shiftKey || !(event.ctrlKey || event.metaKey)) {
    return false
  }
  const key = event.key.toLowerCase()
  const marker: MarkdownInlineMarker | null = key === "b" ? "**" : key === "i" ? "*" : null
  if (!marker) return false

  event.preventDefault()
  const target = event.currentTarget
  const currentValue = params.valueRef.current
  const start = target.selectionStart ?? currentValue.length
  const end = target.selectionEnd ?? currentValue.length
  const result = toggleMarkdownWrap(currentValue, start, end, marker)

  params.recordSnapshot({ value: currentValue, start, end }, { forceCommit: true })
  applyProgrammaticTextareaReplace(
    target,
    result.nextText,
    0,
    target.value.length,
    "insertText",
    params.suppressNextChangeRef,
  )
  params.valueRef.current = result.nextText
  params.setValue(result.nextText)
  params.markDirty()
  params.rebuild(params.headingRef.current, result.nextText)
  params.scheduleRaf("enter", () => {
    const el = params.textareaRef.current
    if (!el) return
    if (el.value === result.nextText) {
      el.setSelectionRange(result.selectionStart, result.selectionEnd)
    }
    params.resize()
  })
  return true
}
