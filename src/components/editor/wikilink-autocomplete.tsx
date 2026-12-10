// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 写作编辑器内 `[[` 实时双链联想补全弹窗（Paper Ink Studio 浮层）。
 */

import { useEffect } from "react"
import { useTranslation } from "react-i18next"
import { BookOpen, FileText, Globe2, Link2, ScrollText, UserRound } from "lucide-react"
import type { WikilinkCandidate, WikilinkCategory } from "@/lib/wikilink-index"

export interface WikilinkPopoverPosition {
  readonly top: number
  readonly left: number
  readonly placement: "below" | "above"
}

export interface WikilinkAutocompletePopoverProps {
  readonly candidates: readonly WikilinkCandidate[]
  readonly activeIndex: number
  readonly query: string
  readonly position: WikilinkPopoverPosition
  readonly onSelect: (candidate: WikilinkCandidate) => void
  readonly onHoverIndex: (index: number) => void
  readonly onDismiss: () => void
}

const POPOVER_WIDTH = 300
const POPOVER_MAX_HEIGHT = 264

function renderCategoryIcon(category: WikilinkCategory) {
  switch (category) {
    case "character":
      return <UserRound className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
    case "chapter":
      return <BookOpen className="h-3.5 w-3.5 shrink-0 text-success-foreground" aria-hidden="true" />
    case "outline":
      return <ScrollText className="h-3.5 w-3.5 shrink-0 text-warning-foreground" aria-hidden="true" />
    case "world":
      return <Globe2 className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
    default:
      return <FileText className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
  }
}

const MIRRORED_WIKILINK_TEXTAREA_STYLES = [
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
  "fontWeight",
  "fontSize",
  "fontFamily",
  "lineHeight",
  "letterSpacing",
  "whiteSpace",
  "wordBreak",
] as const

interface WikilinkMeasureMirror {
  doc: Document
  mirror: HTMLDivElement
  prefixNode: Text
  marker: HTMLSpanElement
  lastTextarea: HTMLTextAreaElement | null
  lastWidth: number
  lastFontKey: string
  lastLineHeight: number
  styleCache: Record<string, string>
}

let cachedWikilinkMeasureMirror: WikilinkMeasureMirror | null = null

function getWikilinkMeasureMirror(doc: Document): WikilinkMeasureMirror {
  if (
    cachedWikilinkMeasureMirror
    && cachedWikilinkMeasureMirror.doc === doc
    && cachedWikilinkMeasureMirror.mirror.isConnected
  ) {
    return cachedWikilinkMeasureMirror
  }
  const mirror = doc.createElement("div")
  mirror.setAttribute("aria-hidden", "true")
  mirror.setAttribute("data-qmai-wikilink-measure-mirror", "true")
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
  cachedWikilinkMeasureMirror = {
    doc,
    mirror,
    prefixNode,
    marker,
    lastTextarea: null,
    lastWidth: -1,
    lastFontKey: "",
    lastLineHeight: 26,
    styleCache: {},
  }
  return cachedWikilinkMeasureMirror
}

/** 测量 textarea 指定字符位置的视口坐标，并钳制在视口安全区内。 */
export function computeWikilinkPopoverPosition(
  textarea: HTMLTextAreaElement,
  offset: number,
): WikilinkPopoverPosition {
  const style = window.getComputedStyle(textarea)
  const rect = textarea.getBoundingClientRect()
  const measure = getWikilinkMeasureMirror(textarea.ownerDocument ?? document)
  const width = rect.width || textarea.clientWidth
  const fontKey = `${style.font}|${style.fontSize}|${style.fontFamily}|${style.fontWeight}|${style.lineHeight}|${style.width}`

  if (
    measure.lastTextarea !== textarea
    || measure.lastWidth !== width
    || measure.lastFontKey !== fontKey
  ) {
    for (const prop of MIRRORED_WIKILINK_TEXTAREA_STYLES) {
      const nextValue = prop === "whiteSpace" && !style[prop] ? "pre-wrap" : style[prop]
      if (measure.styleCache[prop] !== nextValue) {
        measure.mirror.style[prop] = nextValue
        measure.styleCache[prop] = nextValue
      }
    }
    measure.lastTextarea = textarea
    measure.lastWidth = width
    measure.lastFontKey = fontKey
    measure.lastLineHeight = Number.parseFloat(style.lineHeight) || 26
  }

  measure.prefixNode.data = textarea.value.slice(0, Math.max(0, offset))
  measure.marker.textContent = "[["
  let mirrorRect: DOMRect
  let markerRect: DOMRect
  try {
    mirrorRect = measure.mirror.getBoundingClientRect()
    markerRect = measure.marker.getBoundingClientRect()
  } finally {
    // 测量完毕立即清空隐藏节点，避免大文本常驻内存或干扰无障碍/DOM 查询
    measure.prefixNode.data = ""
    measure.marker.textContent = ""
  }
  const lineHeight = measure.lastLineHeight
  const rawLeft = rect.left + (markerRect.left - mirrorRect.left) - textarea.scrollLeft
  const rawTop = rect.top + (markerRect.top - mirrorRect.top) - textarea.scrollTop

  const viewportW = typeof window !== "undefined" ? window.innerWidth : 1280
  const viewportH = typeof window !== "undefined" ? window.innerHeight : 800
  const left = Math.max(12, Math.min(rawLeft, viewportW - POPOVER_WIDTH - 12))
  const belowTop = rawTop + Math.max(markerRect.height, lineHeight) + 6
  const fitsBelow = belowTop + POPOVER_MAX_HEIGHT <= viewportH - 12
  return {
    left,
    top: fitsBelow ? belowTop : Math.max(12, rawTop - 6),
    placement: fitsBelow ? "below" : "above",
  }
}

export function WikilinkAutocompletePopover({
  candidates,
  activeIndex,
  query,
  position,
  onSelect,
  onHoverIndex,
  onDismiss,
}: WikilinkAutocompletePopoverProps) {
  const { t } = useTranslation()

  useEffect(() => {
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null
      if (target?.closest("[data-wikilink-autocomplete='true']")) return
      onDismiss()
    }
    window.addEventListener("mousedown", handlePointerDown)
    return () => window.removeEventListener("mousedown", handlePointerDown)
  }, [onDismiss])

  return (
    <div
      role="listbox"
      aria-label={t("editor.wikilink.autocompleteLabel")}
      data-wikilink-autocomplete="true"
      data-testid="wikilink-autocomplete-popover"
      className="fixed z-40 flex w-[300px] max-w-[calc(100vw-24px)] flex-col overflow-hidden rounded-xl border border-border/85 bg-popover text-popover-foreground elevation-3"
      style={{
        left: position.left,
        top: position.top,
        transform: position.placement === "above" ? "translateY(-100%)" : undefined,
      }}
    >
      <div className="flex items-center justify-between gap-2 border-b border-border/70 bg-muted/35 px-3 py-1.5 text-[11px] text-muted-foreground">
        <span className="inline-flex items-center gap-1 font-medium text-foreground">
          <Link2 className="h-3 w-3 text-primary" aria-hidden="true" />
          {t("editor.wikilink.autocompleteHeading")}
        </span>
        <span className="truncate font-mono text-[10px]">
          {query ? `[[${query}` : "[[..."}
        </span>
      </div>

      {candidates.length === 0 ? (
        <div
          data-testid="wikilink-autocomplete-empty"
          className="px-3 py-4 text-center text-xs text-muted-foreground"
        >
          {t("editor.wikilink.noMatches")}
        </div>
      ) : (
        <ul className="subtle-scroll max-h-56 overflow-y-auto py-1">
          {candidates.map((candidate, index) => {
            const active = index === activeIndex
            return (
              <li key={candidate.path} role="option" aria-selected={active}>
                <button
                  type="button"
                  data-testid={`wikilink-candidate-${candidate.slug}`}
                  onMouseDown={(event) => event.preventDefault()}
                  onMouseEnter={() => onHoverIndex(index)}
                  onClick={() => onSelect(candidate)}
                  className={`flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs transition-colors ${
                    active
                      ? "bg-accent font-medium text-foreground"
                      : "text-foreground/90 hover:bg-accent/60"
                  }`}
                >
                  {renderCategoryIcon(candidate.category)}
                  <span className="min-w-0 flex-1">
                    <span className="block truncate">{candidate.label}</span>
                    <span className="block truncate text-[10px] text-muted-foreground">
                      {candidate.relativePath}
                    </span>
                  </span>
                  <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                    {t(`editor.wikilink.category.${candidate.category}`, {
                      defaultValue: candidate.category,
                    })}
                  </span>
                </button>
              </li>
            )
          })}
        </ul>
      )}

      <div className="flex items-center justify-between border-t border-border/65 bg-muted/25 px-3 py-1 text-[10px] text-muted-foreground">
        <span>{t("editor.wikilink.keyboardHint")}</span>
        <span>{t("editor.wikilink.ctrlClickHint")}</span>
      </div>
    </div>
  )
}
