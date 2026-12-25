// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 写作编辑器（WritingTextarea）的 `[[` 实时联想补全与 `Ctrl/Cmd+点击` 双链跳转 Hook。
 */

import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type RefObject } from "react"
import { useWikiStore } from "@/stores/wiki-store"
import type { FileNode } from "@/types/wiki"
import { normalizePath } from "@/lib/path-utils"
import { resolveRelatedSlug } from "@/lib/wiki-page-resolver"
import { isImeComposing } from "@/lib/keyboard-utils"
import {
  detectActiveWikilinkTrigger,
  extractWikilinkCandidates,
  filterWikilinkCandidates,
  findWikilinkAtOffset,
  formatInsertedWikilink,
  type ActiveWikilinkTrigger,
  type WikilinkCandidate,
} from "@/lib/wikilink-index"
import {
  clearWikilinkMeasureCache,
  computeWikilinkPopoverPosition,
  type WikilinkPopoverPosition,
} from "./wikilink-autocomplete"
import type { RecordSnapshotOptions, WritingUndoSnapshot } from "./writing-undo-history"

export interface UseWritingWikilinkAutocompleteParams {
  readonly value: string
  readonly heading: string
  readonly filePath?: string | null
  readonly textareaRef: RefObject<HTMLTextAreaElement | null>
  readonly setValue: (next: string) => void
  readonly markDirty: () => void
  readonly rebuild: (heading: string, body: string) => void
  readonly recordSnapshot?: (snapshot: WritingUndoSnapshot, options?: RecordSnapshotOptions) => void
  readonly scheduleRaf: (key: "enter", fn: () => void) => void
  readonly resize: () => void
}

const EMPTY_FILE_TREE: readonly FileNode[] = []

interface MeasuredWikilinkAnchor {
  readonly el: HTMLTextAreaElement
  readonly start: number
  readonly scrollTop: number
  readonly scrollLeft: number
}

function attachWikilinkRepositionListeners(
  el: HTMLTextAreaElement,
  onReposition: () => void,
): () => void {
  const handleTextareaScroll = () => {
    onReposition()
  }
  const handleDocumentScroll = (event: Event) => {
    const target = event.target
    if (target === el) return
    if (target === document || (target instanceof Node && target.contains(el))) {
      onReposition()
    }
  }
  const handleWindowResize = () => {
    onReposition()
  }

  el.addEventListener("scroll", handleTextareaScroll, { passive: true })
  document.addEventListener("scroll", handleDocumentScroll, { capture: true, passive: true })
  window.addEventListener("resize", handleWindowResize)

  let resizeObserver: ResizeObserver | null = null
  if (typeof ResizeObserver !== "undefined") {
    let initialized = false
    let prevW = Math.round(el.clientWidth)
    let prevH = Math.round(el.clientHeight)
    resizeObserver = new ResizeObserver((entries) => {
      const entry = entries[0]
      const nextW = Math.round(entry?.contentRect?.width ?? el.clientWidth)
      const nextH = Math.round(entry?.contentRect?.height ?? el.clientHeight)
      if (!initialized) {
        initialized = true
        prevW = nextW
        prevH = nextH
        return
      }
      if (nextW === prevW && nextH === prevH) return
      prevW = nextW
      prevH = nextH
      onReposition()
    })
    resizeObserver.observe(el)
  }

  return () => {
    el.removeEventListener("scroll", handleTextareaScroll)
    document.removeEventListener("scroll", handleDocumentScroll, { capture: true })
    window.removeEventListener("resize", handleWindowResize)
    resizeObserver?.disconnect()
  }
}

function isSameMeasuredAnchor(
  last: MeasuredWikilinkAnchor | null,
  el: HTMLTextAreaElement,
  start: number,
): boolean {
  return (
    last !== null
    && last.el === el
    && last.start === start
    && last.scrollTop === el.scrollTop
    && last.scrollLeft === el.scrollLeft
  )
}

function createRafCoalescer(fn: () => void): {
  schedule: () => void
  cancel: () => void
} {
  let rafId: number | null = null
  let usesTimeout = false
  const cancel = () => {
    if (rafId === null) return
    if (!usesTimeout && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafId)
    } else {
      clearTimeout(rafId)
    }
    rafId = null
  }
  const schedule = () => {
    if (rafId !== null) return
    if (typeof requestAnimationFrame === "function") {
      usesTimeout = false
      rafId = requestAnimationFrame(() => {
        rafId = null
        fn()
      })
    } else {
      usesTimeout = true
      rafId = setTimeout(() => {
        rafId = null
        fn()
      }, 16) as unknown as number
    }
  }
  return { schedule, cancel }
}

function useWikilinkRepositionEffect(
  textareaRef: RefObject<HTMLTextAreaElement | null>,
  triggerStart: number | null,
  lastMeasuredAnchorRef: { current: MeasuredWikilinkAnchor | null },
  cancelPendingRef: { current: (() => void) | null },
  setPosition: (pos: WikilinkPopoverPosition | null) => void,
) {
  useEffect(() => {
    if (triggerStart === null) return
    const el = textareaRef.current
    if (!el) return
    let disposed = false
    const coalescer = createRafCoalescer(() => {
      if (disposed || !lastMeasuredAnchorRef.current) return
      const currentEl = textareaRef.current
      if (!currentEl) return
      lastMeasuredAnchorRef.current = {
        el: currentEl,
        start: triggerStart,
        scrollTop: currentEl.scrollTop,
        scrollLeft: currentEl.scrollLeft,
      }
      setPosition(computeWikilinkPopoverPosition(currentEl, triggerStart))
    })
    cancelPendingRef.current = coalescer.cancel
    const detach = attachWikilinkRepositionListeners(el, coalescer.schedule)
    return () => {
      disposed = true
      if (cancelPendingRef.current === coalescer.cancel) {
        cancelPendingRef.current = null
      }
      coalescer.cancel()
      detach()
    }
  }, [cancelPendingRef, lastMeasuredAnchorRef, setPosition, textareaRef, triggerStart])
}

interface ScopedWikilinkTrigger {
  readonly contextKey: string
  readonly trigger: ActiveWikilinkTrigger
}

function dispatchWikilinkKeyDown(args: {
  event: ReactKeyboardEvent<HTMLTextAreaElement>
  trigger: ActiveWikilinkTrigger | null
  candidates: readonly WikilinkCandidate[]
  activeIndex: number
  dismiss: () => void
  setActiveIndex: (updater: (prev: number) => number) => void
  insertCandidate: (candidate: WikilinkCandidate) => void
}): boolean {
  const { event, trigger, candidates, activeIndex, dismiss, setActiveIndex, insertCandidate } = args
  if (!trigger || isImeComposing(event)) return false
  if (event.key === "Escape") {
    event.preventDefault()
    dismiss()
    return true
  }
  if (candidates.length === 0) return false
  if (event.key === "ArrowDown") {
    event.preventDefault()
    setActiveIndex((prev) => (prev + 1) % candidates.length)
    return true
  }
  if (event.key === "ArrowUp") {
    event.preventDefault()
    setActiveIndex((prev) => (prev - 1 + candidates.length) % candidates.length)
    return true
  }
  if (event.key === "Enter" || event.key === "Tab") {
    const target = candidates[Math.min(activeIndex, candidates.length - 1)]
    if (!target) return false
    event.preventDefault()
    insertCandidate(target)
    return true
  }
  return false
}

export function useWritingWikilinkAutocomplete(params: UseWritingWikilinkAutocompleteParams) {
  const { value, heading, filePath, textareaRef, setValue, markDirty, rebuild, recordSnapshot, scheduleRaf, resize } = params
  const project = useWikiStore((s) => s?.project ?? null)
  const selectedFile = useWikiStore((s) => s?.selectedFile ?? null)
  const fileTree = useWikiStore((s) => s?.fileTree ?? EMPTY_FILE_TREE)
  const setSelectedFile = useWikiStore((s) => s?.setSelectedFile)
  const setActiveView = useWikiStore((s) => s?.setActiveView)

  const activeFilePath = filePath !== undefined ? filePath : selectedFile
  const contextKey = `${project?.path ?? ""}\0${activeFilePath ?? ""}`

  const wikiRoot = useMemo(() => {
    if (!project?.path) return null
    return `${normalizePath(project.path)}/wiki`
  }, [project?.path])

  const allCandidates = useMemo(
    () => (wikiRoot ? extractWikilinkCandidates(fileTree, wikiRoot) : []),
    [fileTree, wikiRoot],
  )

  const [triggerState, setTriggerState] = useState<ScopedWikilinkTrigger | null>(null)
  const [position, setPosition] = useState<WikilinkPopoverPosition | null>(null)
  const [activeIndex, setActiveIndex] = useState(0)
  const lastMeasuredAnchorRef = useRef<MeasuredWikilinkAnchor | null>(null)
  const cancelPendingRepositionRef = useRef<(() => void) | null>(null)
  const prevContextKeyRef = useRef(contextKey)

  const trigger = triggerState && triggerState.contextKey === contextKey ? triggerState.trigger : null
  const effectivePosition = trigger ? position : null
  const triggerStart = trigger?.start ?? null

  const filteredCandidates = useMemo(
    () => (trigger ? filterWikilinkCandidates(allCandidates, trigger.query, 10) : []),
    [allCandidates, trigger],
  )

  const dismiss = useCallback(() => {
    cancelPendingRepositionRef.current?.()
    lastMeasuredAnchorRef.current = null
    clearWikilinkMeasureCache()
    setTriggerState(null)
    setPosition(null)
    setActiveIndex(0)
  }, [])

  useEffect(() => {
    if (prevContextKeyRef.current === contextKey) return
    prevContextKeyRef.current = contextKey
    dismiss()
  }, [contextKey, dismiss])

  useWikilinkRepositionEffect(
    textareaRef,
    triggerStart,
    lastMeasuredAnchorRef,
    cancelPendingRepositionRef,
    setPosition,
  )

  const syncFromTextarea = useCallback((nextText: string, el: HTMLTextAreaElement | null) => {
    if (!el || !wikiRoot) {
      dismiss()
      return
    }
    const cursor = el.selectionStart ?? nextText.length
    const detected = detectActiveWikilinkTrigger(nextText, cursor)
    if (!detected) {
      dismiss()
      return
    }
    setTriggerState({ contextKey, trigger: detected })
    setActiveIndex(0)
    if (isSameMeasuredAnchor(lastMeasuredAnchorRef.current, el, detected.start)) {
      return
    }
    lastMeasuredAnchorRef.current = {
      el,
      start: detected.start,
      scrollTop: el.scrollTop,
      scrollLeft: el.scrollLeft,
    }
    setPosition(computeWikilinkPopoverPosition(el, detected.start))
  }, [contextKey, dismiss, wikiRoot])

  const insertCandidate = useCallback((candidate: WikilinkCandidate) => {
    const el = textareaRef.current
    if (!trigger) return
    recordSnapshot?.({ value, start: trigger.start, end: trigger.end }, { forceCommit: true })
    const inserted = formatInsertedWikilink(candidate)
    const nextValue = `${value.slice(0, trigger.start)}${inserted}${value.slice(trigger.end)}`
    const nextCaret = trigger.start + inserted.length
    setValue(nextValue)
    markDirty()
    rebuild(heading, nextValue)
    dismiss()
    scheduleRaf("enter", () => {
      if (el) {
        el.focus()
        el.setSelectionRange(nextCaret, nextCaret)
      }
      resize()
    })
  }, [dismiss, heading, markDirty, rebuild, recordSnapshot, resize, scheduleRaf, setValue, textareaRef, trigger, value])

  const handleKeyDown = useCallback((event: ReactKeyboardEvent<HTMLTextAreaElement>): boolean => (
    dispatchWikilinkKeyDown({
      event,
      trigger,
      candidates: filteredCandidates,
      activeIndex,
      dismiss,
      setActiveIndex,
      insertCandidate,
    })
  ), [activeIndex, dismiss, filteredCandidates, insertCandidate, trigger])

  const handleCtrlClick = useCallback((event: ReactMouseEvent<HTMLTextAreaElement>) => {
    if (!(event.ctrlKey || event.metaKey) || !wikiRoot || !setSelectedFile) return
    const el = textareaRef.current
    if (!el) return
    const offset = el.selectionStart
    const span = findWikilinkAtOffset(value, offset)
    if (!span) return
    const resolved = resolveRelatedSlug(fileTree, span.target, wikiRoot)
    if (!resolved) return
    event.preventDefault()
    dismiss()
    setSelectedFile(resolved)
    setActiveView?.("wiki")
  }, [dismiss, fileTree, setActiveView, setSelectedFile, textareaRef, value, wikiRoot])

  return {
    isOpen: Boolean(trigger && effectivePosition),
    query: trigger?.query ?? "",
    position: effectivePosition,
    candidates: filteredCandidates,
    activeIndex: Math.min(activeIndex, Math.max(0, filteredCandidates.length - 1)),
    setActiveIndex,
    syncFromTextarea,
    insertCandidate,
    dismiss,
    handleKeyDown,
    handleCtrlClick,
  }
}
