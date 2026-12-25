// MIT License - Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

import {
  clampSelectionToolbarPosition,
  type FloatingToolbarPosition,
} from "./selection-toolbar-position"

const MIRRORED_TEXTAREA_STYLES = [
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

interface CachedRelativeSelectionMeasure {
  value: string
  start: number
  end: number
  styleFingerprint: string
  relLeft: number
  relTop: number
  markerWidth: number
  markerHeight: number
  lineHeightPx: number
}

interface TextareaMeasureMirror {
  doc: Document
  mirror: HTMLDivElement
  prefixNode: Text
  marker: HTMLSpanElement
  styleCache: Record<string, string>
  lastMeasures: WeakMap<HTMLTextAreaElement, CachedRelativeSelectionMeasure>
}

let cachedMeasureMirror: TextareaMeasureMirror | null = null

function computeTextareaStyleFingerprint(style: CSSStyleDeclaration): string {
  let out = ""
  for (let i = 0; i < MIRRORED_TEXTAREA_STYLES.length; i += 1) {
    if (i > 0) out += "|"
    out += style[MIRRORED_TEXTAREA_STYLES[i]!]
  }
  return out
}

function getTextareaMeasureMirror(doc: Document): TextareaMeasureMirror {
  if (
    cachedMeasureMirror
    && cachedMeasureMirror.doc === doc
    && cachedMeasureMirror.mirror.isConnected
  ) {
    return cachedMeasureMirror
  }
  const mirror = doc.createElement("div")
  mirror.setAttribute("aria-hidden", "true")
  mirror.setAttribute("data-qmai-measure-mirror", "true")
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
  cachedMeasureMirror = {
    doc,
    mirror,
    prefixNode,
    marker,
    styleCache: {},
    lastMeasures: new WeakMap(),
  }
  return cachedMeasureMirror
}

export function getTextareaSelectionToolbarPosition(
  textarea: HTMLTextAreaElement,
  start: number,
  end: number,
): FloatingToolbarPosition | null {
  const style = window.getComputedStyle(textarea)
  const textareaRect = textarea.getBoundingClientRect()
  const mirrorState = getTextareaMeasureMirror(textarea.ownerDocument)
  const styleFingerprint = computeTextareaStyleFingerprint(style)
  const cached = mirrorState.lastMeasures.get(textarea)
  let relLeft: number
  let relTop: number
  let markerWidth: number
  let markerHeight: number
  let lineHeightPx: number

  if (
    cached
    && cached.value === textarea.value
    && cached.start === start
    && cached.end === end
    && cached.styleFingerprint === styleFingerprint
  ) {
    ({ relLeft, relTop, markerWidth, markerHeight, lineHeightPx } = cached)
  } else {
    const text = textarea.value.slice(start, end) || "\u200b"
    const { mirror, prefixNode, marker, styleCache } = mirrorState
    for (const key of MIRRORED_TEXTAREA_STYLES) {
      const nextValue = style[key]
      if (styleCache[key] !== nextValue) {
        mirror.style[key] = nextValue
        styleCache[key] = nextValue
      }
    }
    prefixNode.data = textarea.value.slice(0, start)
    marker.textContent = text
    const mirrorRect = mirror.getBoundingClientRect()
    const markerRect = marker.getBoundingClientRect()
    relLeft = markerRect.left - mirrorRect.left
    relTop = markerRect.top - mirrorRect.top
    markerWidth = markerRect.width
    markerHeight = markerRect.height
    lineHeightPx = Number.parseFloat(style.lineHeight) || 24
    // 测量完毕立即清空隐藏节点，避免大文本常驻内存或干扰无障碍/DOM 查询
    prefixNode.data = ""
    marker.textContent = ""
    mirrorState.lastMeasures.set(textarea, {
      value: textarea.value,
      start,
      end,
      styleFingerprint,
      relLeft,
      relTop,
      markerWidth,
      markerHeight,
      lineHeightPx,
    })
  }

  const anchorLeft = textareaRect.left + relLeft - textarea.scrollLeft + markerWidth / 2
  const anchorTop = textareaRect.top + relTop - textarea.scrollTop
  const anchorBottom = anchorTop + Math.max(markerHeight, lineHeightPx)

  return clampSelectionToolbarPosition({
    anchorLeft,
    anchorTop,
    anchorBottom,
    viewportWidth: window.innerWidth,
  })
}
