// SPDX-License-Identifier: GPL-3.0-only
import {
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MutableRefObject,
  type RefObject,
} from "react"
import { useTranslation } from "react-i18next"
import { ChevronDown, ChevronRight, ChevronUp, Replace, ReplaceAll, X } from "lucide-react"
import { isImeComposing } from "@/lib/keyboard-utils"
import { toErrorMessage } from "@/lib/utils"
import {
  applyProgrammaticTextareaReplace,
  type RecordSnapshotOptions,
  type WritingRafKey,
  type WritingUndoSnapshot,
} from "./writing-undo-history"

interface FindMatchRange {
  start: number
  end: number
  text: string
  groups?: readonly (string | undefined)[]
  namedGroups?: Record<string, string>
}

interface FindMatchesComputation {
  matches: FindMatchRange[]
  error: string | null
  truncated: boolean
}

const MAX_FIND_MATCHES = 10_000

function escapeRegexLiteral(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function collectFindMatches(
  text: string,
  query: string,
  caseSensitive: boolean,
  useRegex: boolean,
): FindMatchesComputation {
  if (!query) return { matches: [], error: null, truncated: false }
  const flags = caseSensitive ? "gm" : "gim"
  let regex: RegExp
  try {
    regex = new RegExp(useRegex ? query : escapeRegexLiteral(query), flags)
  } catch (err) {
    const detail = toErrorMessage(err)
    console.warn("[editor-find-replace] invalid regex pattern:", query, detail)
    return { matches: [], error: detail, truncated: false }
  }

  const matches: FindMatchRange[] = []
  let truncated = false
  let execResult: RegExpExecArray | null = regex.exec(text)
  while (execResult !== null) {
    if (matches.length >= MAX_FIND_MATCHES) {
      truncated = true
      break
    }
    const matchedText = execResult[0] ?? ""
    matches.push({
      start: execResult.index,
      end: execResult.index + matchedText.length,
      text: matchedText,
      groups: useRegex ? execResult.slice(1) : undefined,
      namedGroups: useRegex && execResult.groups ? { ...execResult.groups } : undefined,
    })
    if (matchedText.length === 0) {
      regex.lastIndex = execResult.index + 1
      if (regex.lastIndex > text.length) break
    }
    execResult = regex.exec(text)
  }
  return { matches, error: null, truncated }
}

/**
 * 基于完整匹配上下文展开正则替换模板（$$ / $& / $` / $' / $1..$99 / $<name>），
 * 避免对子串重跑正则导致 lookbehind / lookahead / 行锚点失效。
 */
function expandRegexReplacement(
  replaceText: string,
  fullText: string,
  match: FindMatchRange,
): string {
  const groups = match.groups ?? []
  const namedGroups = match.namedGroups
  return replaceText.replace(
    /\$(?:\$|&|`|'|<([^>]+)>|(\d{1,2}))/g,
    (token, groupName: string | undefined, digits: string | undefined) => {
      if (token === "$$") return "$"
      if (token === "$&") return match.text
      if (token === "$`") return fullText.slice(0, match.start)
      if (token === "$'") return fullText.slice(match.end)
      if (groupName !== undefined) {
        return namedGroups && Object.prototype.hasOwnProperty.call(namedGroups, groupName)
          ? (namedGroups[groupName] ?? "")
          : token
      }
      if (digits !== undefined) {
        const idx = Number.parseInt(digits, 10)
        if (idx >= 1 && idx <= groups.length) return groups[idx - 1] ?? ""
        if (digits.length === 2) {
          const singleIdx = Number.parseInt(digits[0]!, 10)
          if (singleIdx >= 1 && singleIdx <= groups.length) {
            return `${groups[singleIdx - 1] ?? ""}${digits[1]}`
          }
        }
        return token
      }
      return token
    },
  )
}

function computeReplacementText(
  match: FindMatchRange,
  fullText: string,
  replaceText: string,
  useRegex: boolean,
): string {
  if (!useRegex) return replaceText
  return expandRegexReplacement(replaceText, fullText, match)
}

export interface UseEditorFindReplaceParams {
  value: string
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
  scrollToRange: (textarea: HTMLTextAreaElement, text: string, start: number, end: number) => void
}

function commitTextareaBodyChange(
  params: Pick<
    UseEditorFindReplaceParams,
    | "textareaRef"
    | "headingRef"
    | "valueRef"
    | "setValue"
    | "markDirty"
    | "rebuild"
    | "recordSnapshot"
    | "suppressNextChangeRef"
    | "scheduleRaf"
    | "resize"
  >,
  nextBody: string,
  caretStart: number,
  caretEnd: number,
): void {
  const currentValue = params.valueRef.current
  const textarea = params.textareaRef.current
  const snapStart = textarea?.selectionStart ?? currentValue.length
  const snapEnd = textarea?.selectionEnd ?? currentValue.length
  params.recordSnapshot({ value: currentValue, start: snapStart, end: snapEnd }, { forceCommit: true })
  if (textarea) {
    applyProgrammaticTextareaReplace(
      textarea,
      nextBody,
      0,
      textarea.value.length,
      "insertText",
      params.suppressNextChangeRef,
    )
  }
  params.valueRef.current = nextBody
  params.setValue(nextBody)
  params.markDirty()
  params.rebuild(params.headingRef.current, nextBody)
  params.scheduleRaf("enter", () => {
    const el = params.textareaRef.current
    if (!el) return
    if (el.value === nextBody) {
      el.setSelectionRange(caretStart, caretEnd)
    }
    params.resize()
  })
}

export function useEditorFindReplace(params: UseEditorFindReplaceParams) {
  const {
    value,
    textareaRef,
    headingRef,
    valueRef,
    setValue,
    markDirty,
    rebuild,
    recordSnapshot,
    suppressNextChangeRef,
    scheduleRaf,
    resize,
    scrollToRange,
  } = params

  const [isOpen, setIsOpen] = useState(false)
  const [showReplace, setShowReplace] = useState(false)
  const [query, setQuery] = useState("")
  const [replaceText, setReplaceText] = useState("")
  const [caseSensitive, setCaseSensitive] = useState(false)
  const [useRegex, setUseRegex] = useState(false)
  const [activeIndex, setActiveIndex] = useState(0)
  const [focusNonce, setFocusNonce] = useState(0)

  const deferredValue = useDeferredValue(value)
  const deferredQuery = useDeferredValue(query)

  const { matches, error: regexError, truncated } = useMemo(
    () => (isOpen
      ? collectFindMatches(deferredValue, deferredQuery, caseSensitive, useRegex)
      : { matches: [], error: null, truncated: false }),
    [caseSensitive, deferredQuery, deferredValue, isOpen, useRegex],
  )

  const clampedIndex = matches.length === 0 ? 0 : Math.min(activeIndex, matches.length - 1)

  const openPanel = useCallback((withReplace: boolean) => {
    const textarea = textareaRef.current
    if (textarea && textarea.selectionStart !== textarea.selectionEnd) {
      const selected = valueRef.current.slice(textarea.selectionStart, textarea.selectionEnd)
      if (selected && !selected.includes("\n") && selected.length <= 200) {
        setQuery(selected)
      }
    }
    setIsOpen(true)
    if (withReplace) setShowReplace(true)
    setActiveIndex(0)
    setFocusNonce((n) => n + 1)
  }, [textareaRef, valueRef])

  const close = useCallback(() => {
    setIsOpen(false)
    textareaRef.current?.focus({ preventScroll: true })
  }, [textareaRef])

  const navigate = useCallback(
    (direction: 1 | -1, keepElementFocused?: HTMLElement | null) => {
      if (matches.length === 0) return
      const nextIndex = (clampedIndex + direction + matches.length) % matches.length
      setActiveIndex(nextIndex)
      const target = matches[nextIndex]
      const textarea = textareaRef.current
      if (!target || !textarea) return
      scrollToRange(textarea, valueRef.current, target.start, target.end)
      if (keepElementFocused && keepElementFocused !== textarea && keepElementFocused.isConnected) {
        keepElementFocused.focus({ preventScroll: true })
      }
    },
    [clampedIndex, matches, scrollToRange, textareaRef, valueRef],
  )

  const commitChange = useCallback(
    (nextBody: string, caretStart: number, caretEnd: number) => {
      commitTextareaBodyChange(
        { textareaRef, headingRef, valueRef, setValue, markDirty, rebuild, recordSnapshot, suppressNextChangeRef, scheduleRaf, resize },
        nextBody,
        caretStart,
        caretEnd,
      )
    },
    [headingRef, markDirty, rebuild, recordSnapshot, resize, scheduleRaf, setValue, suppressNextChangeRef, textareaRef, valueRef],
  )

  const resolveLiveMatches = useCallback((): FindMatchRange[] => {
    const currentValue = valueRef.current
    if (currentValue === deferredValue && query === deferredQuery) return matches
    return collectFindMatches(currentValue, query, caseSensitive, useRegex).matches
  }, [caseSensitive, deferredQuery, deferredValue, matches, query, useRegex, valueRef])

  const replaceCurrent = useCallback(() => {
    const currentValue = valueRef.current
    const liveMatches = resolveLiveMatches()
    if (liveMatches.length === 0) return
    const activeMatch = liveMatches[Math.min(clampedIndex, liveMatches.length - 1)]
    if (!activeMatch) return
    const replacedSegment = computeReplacementText(activeMatch, currentValue, replaceText, useRegex)
    const nextBody = `${currentValue.slice(0, activeMatch.start)}${replacedSegment}${currentValue.slice(activeMatch.end)}`
    commitChange(nextBody, activeMatch.start, activeMatch.start + replacedSegment.length)
  }, [clampedIndex, commitChange, replaceText, resolveLiveMatches, useRegex, valueRef])

  const replaceAll = useCallback(() => {
    const currentValue = valueRef.current
    const liveMatches = resolveLiveMatches()
    if (liveMatches.length === 0) return
    const parts: string[] = []
    let cursor = 0
    for (const match of liveMatches) {
      if (match.start < cursor) continue
      parts.push(currentValue.slice(cursor, match.start))
      parts.push(computeReplacementText(match, currentValue, replaceText, useRegex))
      cursor = match.end
    }
    parts.push(currentValue.slice(cursor))
    const nextBody = parts.join("")
    commitChange(nextBody, nextBody.length, nextBody.length)
    setActiveIndex(0)
  }, [commitChange, replaceText, resolveLiveMatches, useRegex, valueRef])

  const handleTextareaKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLTextAreaElement>): boolean => {
      if (isImeComposing(event) || event.altKey || event.shiftKey || !(event.ctrlKey || event.metaKey)) {
        return false
      }
      const key = event.key.toLowerCase()
      if (key === "f" || key === "h") {
        event.preventDefault()
        openPanel(key === "h")
        return true
      }
      return false
    },
    [openPanel],
  )

  return {
    isOpen, showReplace, setShowReplace, query,
    setQuery: (next: string) => { setQuery(next); setActiveIndex(0) },
    replaceText, setReplaceText, caseSensitive,
    toggleCaseSensitive: () => setCaseSensitive((v) => !v),
    useRegex, toggleUseRegex: () => setUseRegex((v) => !v),
    matches, activeIndex: clampedIndex, regexError, truncated, focusNonce,
    close, navigate, replaceCurrent, replaceAll, handleTextareaKeyDown,
  }
}

export interface EditorFindReplaceBarProps {
  controller: ReturnType<typeof useEditorFindReplace>
}

function FindReplaceQueryRow({
  controller,
  queryInputRef,
  totalMatches,
}: {
  controller: ReturnType<typeof useEditorFindReplace>
  queryInputRef: RefObject<HTMLInputElement | null>
  totalMatches: number
}) {
  const { t } = useTranslation()
  const totalDisplay = controller.truncated ? `${totalMatches}+` : totalMatches
  const matchCountText =
    totalMatches > 0
      ? t("editor.findReplace.matchCount", {
          defaultValue: "{{current}} / {{total}}",
          current: controller.activeIndex + 1,
          total: totalDisplay,
        })
      : t("editor.findReplace.noMatches", { defaultValue: "0 / 0" })

  return (
    <div className="flex items-center gap-1">
      <button
        type="button"
        data-testid="find-replace-toggle-replace"
        aria-label={t("editor.findReplace.toggleReplace")}
        aria-expanded={controller.showReplace}
        onClick={() => controller.setShowReplace((prev) => !prev)}
        className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
      >
        {controller.showReplace ? (
          <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
        )}
      </button>
      <input
        ref={queryInputRef}
        type="text"
        data-testid="find-replace-query-input"
        aria-label={t("editor.findReplace.findAria")}
        placeholder={t("editor.findReplace.findPlaceholder")}
        value={controller.query}
        onChange={(e) => controller.setQuery(e.target.value)}
        onKeyDown={(e) => {
          if (isImeComposing(e)) return
          if (e.key === "Enter") {
            e.preventDefault()
            controller.navigate(e.shiftKey ? -1 : 1, e.currentTarget)
          }
        }}
        className="min-w-0 flex-1 rounded border border-input bg-background px-2 py-1 text-xs text-foreground outline-none focus-visible:ring-1 focus-visible:ring-ring"
      />
      <button
        type="button"
        data-testid="find-replace-case-btn"
        aria-pressed={controller.caseSensitive}
        aria-label={t("editor.findReplace.caseSensitive")}
        title={t("editor.findReplace.caseSensitive")}
        onClick={controller.toggleCaseSensitive}
        className={`rounded border px-1.5 py-0.5 font-mono text-[0.6875rem] transition-colors ${
          controller.caseSensitive
            ? "border-primary bg-primary/15 text-primary font-semibold"
            : "border-transparent text-muted-foreground hover:bg-accent hover:text-foreground"
        }`}
      >
        Aa
      </button>
      <button
        type="button"
        data-testid="find-replace-regex-btn"
        aria-pressed={controller.useRegex}
        aria-label={t("editor.findReplace.useRegex")}
        title={t("editor.findReplace.useRegex")}
        onClick={controller.toggleUseRegex}
        className={`rounded border px-1.5 py-0.5 font-mono text-[0.6875rem] transition-colors ${
          controller.useRegex
            ? "border-primary bg-primary/15 text-primary font-semibold"
            : "border-transparent text-muted-foreground hover:bg-accent hover:text-foreground"
        }`}
      >
        .*
      </button>
      <span
        data-testid="find-replace-count"
        className="min-w-[3.2rem] text-center font-mono text-[0.6875rem] text-muted-foreground"
      >
        {matchCountText}
      </span>
      <button
        type="button"
        data-testid="find-replace-prev-btn"
        disabled={totalMatches === 0}
        aria-label={t("editor.findReplace.prevMatch")}
        title={t("editor.findReplace.prevMatch")}
        onClick={() => controller.navigate(-1, queryInputRef.current)}
        className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
      >
        <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
      </button>
      <button
        type="button"
        data-testid="find-replace-next-btn"
        disabled={totalMatches === 0}
        aria-label={t("editor.findReplace.nextMatch")}
        title={t("editor.findReplace.nextMatch")}
        onClick={() => controller.navigate(1, queryInputRef.current)}
        className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
      >
        <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
      </button>
      <button
        type="button"
        data-testid="find-replace-close-btn"
        aria-label={t("editor.findReplace.close")}
        title={t("editor.findReplace.close")}
        onClick={controller.close}
        className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
      >
        <X className="h-3.5 w-3.5" aria-hidden="true" />
      </button>
    </div>
  )
}

function FindReplaceActionRow({
  controller,
  totalMatches,
}: {
  controller: ReturnType<typeof useEditorFindReplace>
  totalMatches: number
}) {
  const { t } = useTranslation()
  return (
    <div className="flex items-center gap-1 pl-6">
      <input
        type="text"
        data-testid="find-replace-replacement-input"
        aria-label={t("editor.findReplace.replaceAria")}
        placeholder={t("editor.findReplace.replacePlaceholder")}
        value={controller.replaceText}
        onChange={(e) => controller.setReplaceText(e.target.value)}
        onKeyDown={(e) => {
          if (isImeComposing(e)) return
          if (e.key === "Enter") {
            e.preventDefault()
            controller.replaceCurrent()
          }
        }}
        className="min-w-0 flex-1 rounded border border-input bg-background px-2 py-1 text-xs text-foreground outline-none focus-visible:ring-1 focus-visible:ring-ring"
      />
      <button
        type="button"
        data-testid="find-replace-one-btn"
        disabled={totalMatches === 0}
        onClick={controller.replaceCurrent}
        title={t("editor.findReplace.replaceCurrent")}
        className="inline-flex shrink-0 items-center gap-1 rounded border border-border px-2 py-1 text-xs text-foreground hover:bg-accent disabled:cursor-not-allowed disabled:opacity-40"
      >
        <Replace className="h-3 w-3" aria-hidden="true" />
        {t("editor.findReplace.replaceCurrent")}
      </button>
      <button
        type="button"
        data-testid="find-replace-all-btn"
        disabled={totalMatches === 0}
        onClick={controller.replaceAll}
        title={t("editor.findReplace.replaceAll")}
        className="inline-flex shrink-0 items-center gap-1 rounded border border-border px-2 py-1 text-xs text-foreground hover:bg-accent disabled:cursor-not-allowed disabled:opacity-40"
      >
        <ReplaceAll className="h-3 w-3" aria-hidden="true" />
        {t("editor.findReplace.replaceAll")}
      </button>
    </div>
  )
}

export function EditorFindReplaceBar({ controller }: EditorFindReplaceBarProps) {
  const { t } = useTranslation()
  const queryInputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    if (!controller.isOpen) return
    queryInputRef.current?.focus()
    queryInputRef.current?.select()
  }, [controller.focusNonce, controller.isOpen])

  if (!controller.isOpen) return null
  const totalMatches = controller.matches.length

  return (
    <div
      role="search"
      data-find-replace-bar="true"
      data-testid="editor-find-replace-bar"
      aria-label={t("editor.findReplace.regionAria")}
      onKeyDown={(event) => {
        if (isImeComposing(event)) return
        if (event.key === "Escape") {
          event.preventDefault()
          event.stopPropagation()
          controller.close()
        }
      }}
      className="sticky top-2 z-20 mb-3 ml-auto flex w-full max-w-md flex-col gap-1.5 rounded-lg border border-border bg-popover/95 p-2 text-xs text-popover-foreground elevation-3 backdrop-blur"
    >
      <FindReplaceQueryRow controller={controller} queryInputRef={queryInputRef} totalMatches={totalMatches} />
      {controller.showReplace ? (
        <FindReplaceActionRow controller={controller} totalMatches={totalMatches} />
      ) : null}
      {controller.regexError ? (
        <div role="alert" data-testid="find-replace-regex-error" className="pl-6 text-[0.6875rem] text-destructive">
          {t("editor.findReplace.invalidRegex", {
            detail: controller.regexError,
          })}
        </div>
      ) : null}
    </div>
  )
}
