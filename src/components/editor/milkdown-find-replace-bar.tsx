// SPDX-License-Identifier: GPL-3.0-only

import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react"
import { useTranslation } from "react-i18next"
import { ChevronDown, ChevronRight, ChevronUp, Replace, ReplaceAll, X } from "lucide-react"
import { isImeComposing } from "@/lib/keyboard-utils"

interface MilkdownMatchSpan {
  readonly start: number
  readonly end: number
  readonly text: string
}

export interface UseMilkdownFindReplaceParams {
  containerRef: RefObject<HTMLDivElement | null>
  textareaRef: RefObject<HTMLTextAreaElement | null>
  content: string
  readOnly: boolean
  surfaceMode: "source" | "wysiwyg" | "preview"
  onApplyContent: (next: string) => void
}

const MAX_MATCHES = 5_000

function findLiteralMatches(text: string, query: string, caseSensitive: boolean): MilkdownMatchSpan[] {
  if (!query) return []
  const haystack = caseSensitive ? text : text.toLowerCase()
  const needle = caseSensitive ? query : query.toLowerCase()
  const out: MilkdownMatchSpan[] = []
  let fromIndex = 0
  while (fromIndex <= haystack.length && out.length < MAX_MATCHES) {
    const idx = haystack.indexOf(needle, fromIndex)
    if (idx < 0) break
    out.push({ start: idx, end: idx + query.length, text: text.slice(idx, idx + query.length) })
    fromIndex = idx + Math.max(1, query.length)
  }
  return out
}

function buildSnippetContext(content: string, match: MilkdownMatchSpan): {
  before: string
  matched: string
  after: string
} {
  const start = Math.max(0, match.start - 20)
  const end = Math.min(content.length, match.end + 20)
  return {
    before: `${start > 0 ? "…" : ""}${content.slice(start, match.start).replace(/\n/g, " ")}`,
    matched: match.text.replace(/\n/g, " "),
    after: `${content.slice(match.end, end).replace(/\n/g, " ")}${end < content.length ? "…" : ""}`,
  }
}

export function useMilkdownFindReplace(params: UseMilkdownFindReplaceParams) {
  const { containerRef, textareaRef, content, readOnly, surfaceMode, onApplyContent } = params
  const [isOpen, setIsOpen] = useState(false)
  const [showReplace, setShowReplace] = useState(false)
  const [query, setQuery] = useState("")
  const [replaceText, setReplaceText] = useState("")
  const [caseSensitive, setCaseSensitive] = useState(false)
  const [activeIndex, setActiveIndex] = useState(0)
  const [focusNonce, setFocusNonce] = useState(0)

  const contentRef = useRef(content)
  contentRef.current = content

  const matches = useMemo(
    () => (isOpen ? findLiteralMatches(content, query, caseSensitive) : []),
    [caseSensitive, content, isOpen, query],
  )
  const clampedIndex = matches.length === 0 ? 0 : Math.min(activeIndex, matches.length - 1)
  const activeMatch = matches[clampedIndex] ?? null

  const openBar = useCallback((withReplace: boolean) => {
    setIsOpen(true)
    if (withReplace && !readOnly) setShowReplace(true)
    setActiveIndex(0)
    setFocusNonce((n) => n + 1)
  }, [readOnly])

  const closeBar = useCallback(() => {
    setIsOpen(false)
  }, [])

  const toggleBar = useCallback(() => {
    setIsOpen((prev) => {
      if (!prev) {
        setFocusNonce((n) => n + 1)
      }
      return !prev
    })
  }, [])

  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (isImeComposing(event) || event.altKey || event.shiftKey || !(event.ctrlKey || event.metaKey)) {
        return
      }
      const key = event.key.toLowerCase()
      if (key === "f" || key === "h") {
        event.preventDefault()
        event.stopPropagation()
        openBar(key === "h")
      }
    }
    el.addEventListener("keydown", handleKeyDown, true)
    return () => el.removeEventListener("keydown", handleKeyDown, true)
  }, [containerRef, openBar])

  const syncTextareaSelection = useCallback((match: MilkdownMatchSpan | null) => {
    if (!match || surfaceMode !== "source") return
    const textarea = textareaRef.current
    if (!textarea) return
    textarea.setSelectionRange(match.start, match.end)
  }, [surfaceMode, textareaRef])

  const navigate = useCallback((direction: 1 | -1) => {
    if (matches.length === 0) return
    const nextIndex = (clampedIndex + direction + matches.length) % matches.length
    setActiveIndex(nextIndex)
    syncTextareaSelection(matches[nextIndex] ?? null)
  }, [clampedIndex, matches, syncTextareaSelection])

  const replaceCurrent = useCallback(() => {
    if (readOnly || !activeMatch) return
    const current = contentRef.current
    const next = `${current.slice(0, activeMatch.start)}${replaceText}${current.slice(activeMatch.end)}`
    onApplyContent(next)
  }, [activeMatch, onApplyContent, readOnly, replaceText])

  const replaceAll = useCallback(() => {
    if (readOnly || matches.length === 0) return
    const current = contentRef.current
    const parts: string[] = []
    let cursor = 0
    for (const match of matches) {
      if (match.start < cursor) continue
      parts.push(current.slice(cursor, match.start))
      parts.push(replaceText)
      cursor = match.end
    }
    parts.push(current.slice(cursor))
    onApplyContent(parts.join(""))
    setActiveIndex(0)
  }, [matches, onApplyContent, readOnly, replaceText])

  const activeSnippet = useMemo(
    () => (activeMatch ? buildSnippetContext(content, activeMatch) : null),
    [activeMatch, content],
  )

  return {
    isOpen,
    showReplace: readOnly ? false : showReplace,
    setShowReplace,
    query,
    setQuery: (next: string) => {
      setQuery(next)
      setActiveIndex(0)
    },
    replaceText,
    setReplaceText,
    caseSensitive,
    toggleCaseSensitive: () => setCaseSensitive((v) => !v),
    matches,
    activeIndex: clampedIndex,
    activeSnippet,
    focusNonce,
    openBar,
    closeBar,
    toggleBar,
    navigate,
    replaceCurrent,
    replaceAll,
  }
}

export interface MilkdownFindReplaceBarProps {
  controller: ReturnType<typeof useMilkdownFindReplace>
  readOnly: boolean
}

function MilkdownReplaceRow({
  controller,
  total,
}: {
  controller: ReturnType<typeof useMilkdownFindReplace>
  total: number
}) {
  const { t } = useTranslation()
  return (
    <div className="flex items-center gap-1.5 pl-6">
      <input
        type="text"
        data-testid="milkdown-replace-input"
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
        className="min-w-0 flex-1 rounded border border-input bg-background px-2 py-1 text-xs outline-none focus-visible:ring-1 focus-visible:ring-ring"
      />
      <button
        type="button"
        data-testid="milkdown-replace-one-btn"
        disabled={total === 0}
        onClick={controller.replaceCurrent}
        className="inline-flex shrink-0 items-center gap-1 rounded border border-border px-2 py-1 text-xs hover:bg-accent disabled:opacity-40"
      >
        <Replace className="h-3 w-3" aria-hidden="true" />
        {t("editor.findReplace.replaceCurrent")}
      </button>
      <button
        type="button"
        data-testid="milkdown-replace-all-btn"
        disabled={total === 0}
        onClick={controller.replaceAll}
        className="inline-flex shrink-0 items-center gap-1 rounded border border-border px-2 py-1 text-xs hover:bg-accent disabled:opacity-40"
      >
        <ReplaceAll className="h-3 w-3" aria-hidden="true" />
        {t("editor.findReplace.replaceAll")}
      </button>
    </div>
  )
}

export function MilkdownFindReplaceBar({ controller, readOnly }: MilkdownFindReplaceBarProps) {
  const { t } = useTranslation()
  const inputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    if (!controller.isOpen) return
    inputRef.current?.focus()
    inputRef.current?.select()
  }, [controller.focusNonce, controller.isOpen])

  if (!controller.isOpen) return null
  const total = controller.matches.length
  const countLabel =
    total > 0
      ? t("editor.findReplace.matchCount", { current: controller.activeIndex + 1, total })
      : t("editor.findReplace.noMatches")

  return (
    <div
      role="search"
      data-testid="milkdown-find-replace-bar"
      aria-label={t("editor.milkdownFindReplace.regionAria")}
      onKeyDown={(e) => {
        if (isImeComposing(e)) return
        if (e.key === "Escape") {
          e.preventDefault()
          e.stopPropagation()
          controller.closeBar()
        }
      }}
      className="flex flex-col gap-1.5 border-b border-border bg-muted/40 px-3 py-2 text-xs"
    >
      <div className="flex flex-wrap items-center gap-1.5">
        {!readOnly ? (
          <button
            type="button"
            data-testid="milkdown-find-toggle-replace"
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
        ) : null}
        <input
          ref={inputRef}
          type="text"
          data-testid="milkdown-find-input"
          aria-label={t("editor.findReplace.findAria")}
          placeholder={t("editor.findReplace.findPlaceholder")}
          value={controller.query}
          onChange={(e) => controller.setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (isImeComposing(e)) return
            if (e.key === "Enter") {
              e.preventDefault()
              controller.navigate(e.shiftKey ? -1 : 1)
            }
          }}
          className="min-w-[10rem] flex-1 rounded border border-input bg-background px-2 py-1 text-xs outline-none focus-visible:ring-1 focus-visible:ring-ring"
        />
        <button
          type="button"
          data-testid="milkdown-find-case-btn"
          aria-pressed={controller.caseSensitive}
          aria-label={t("editor.findReplace.caseSensitive")}
          onClick={controller.toggleCaseSensitive}
          className={`rounded border px-1.5 py-0.5 font-mono text-[0.6875rem] ${
            controller.caseSensitive
              ? "border-primary bg-primary/15 font-semibold text-primary"
              : "border-transparent text-muted-foreground hover:bg-accent"
          }`}
        >
          Aa
        </button>
        <span data-testid="milkdown-find-count" className="min-w-[3rem] text-center font-mono text-[0.6875rem] text-muted-foreground">
          {countLabel}
        </span>
        <button
          type="button"
          data-testid="milkdown-find-prev-btn"
          disabled={total === 0}
          aria-label={t("editor.findReplace.prevMatch")}
          onClick={() => controller.navigate(-1)}
          className="rounded p-1 text-muted-foreground hover:bg-accent disabled:opacity-40"
        >
          <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
        <button
          type="button"
          data-testid="milkdown-find-next-btn"
          disabled={total === 0}
          aria-label={t("editor.findReplace.nextMatch")}
          onClick={() => controller.navigate(1)}
          className="rounded p-1 text-muted-foreground hover:bg-accent disabled:opacity-40"
        >
          <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
        <button
          type="button"
          data-testid="milkdown-find-close-btn"
          aria-label={t("editor.findReplace.close")}
          onClick={controller.closeBar}
          className="rounded p-1 text-muted-foreground hover:bg-accent"
        >
          <X className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </div>
      {controller.activeSnippet ? (
        <div className="truncate rounded bg-background/70 px-2 py-1 font-mono text-[0.6875rem] text-muted-foreground">
          <span>{controller.activeSnippet.before}</span>
          <mark data-testid="milkdown-find-highlight" className="rounded bg-warning/35 px-0.5 text-foreground">
            {controller.activeSnippet.matched}
          </mark>
          <span>{controller.activeSnippet.after}</span>
        </div>
      ) : null}
      {!readOnly && controller.showReplace ? (
        <MilkdownReplaceRow controller={controller} total={total} />
      ) : null}
    </div>
  )
}
