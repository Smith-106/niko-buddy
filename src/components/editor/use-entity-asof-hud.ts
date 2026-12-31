// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * use-entity-asof-hud.ts — 编辑器 Alt+Hover / F12 实体截止态只读 HUD 交互状态 Hook（Issue #143.1）。
 *
 * 边界纪律：
 * - 外抽状态、事件处理与按需词表索引加载，避免膨胀 `wiki-editor.tsx` 与 `WritingTextarea`；
 * - 零静态导入 `src/lib/novel/**`；仅在用户实际触发且未传 `entries` 时通过 `novel-barrel`
 *   （`@/lib/novel/character`、`@/lib/novel/memory`、`@/lib/novel/canon`）按需动态 `import()`；
 * - 严守 0 静默捕获（所有 `catch` 均输出 `logger.warn`）。
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type RefObject,
} from "react"
import {
  buildEntityMatcherIndex,
  findEntityMatchAtOffset,
  type EntityKind,
  type EntityMatchHit,
  type EntityMatcherEntry,
  type EntityMatcherIndex,
} from "@/lib/editor-entity-matcher"
import { isImeComposing } from "@/lib/keyboard-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import { getTextareaSelectionToolbarPosition } from "./textarea-measure-mirror"

export type EntityAsofHudTrigger = "hover" | "f12"

export interface EntityAsofHudState {
  readonly open: boolean
  readonly hit: EntityMatchHit | null
  readonly trigger: EntityAsofHudTrigger | null
  readonly asOfChapter: number | null
  readonly left: number
  readonly top: number
}

export interface UseEntityAsofHudParams {
  readonly projectPath: string
  readonly text: string
  readonly filePath?: string | null
  readonly asOfChapter?: number | null
  readonly textareaRef?: RefObject<HTMLTextAreaElement | null>
  /** 可选预注入实体词表（传入时优先直接使用，不触发项目词表磁盘懒加载） */
  readonly entries?: readonly EntityMatcherEntry[]
  readonly enabled?: boolean
  readonly dataVersion?: number
}

export interface UseEntityAsofHudReturn {
  readonly hudState: EntityAsofHudState
  readonly resolvedAsOfChapter: number | null
  readonly closeHud: () => void
  readonly handleKeyDown: (event: ReactKeyboardEvent<HTMLTextAreaElement>) => boolean
  readonly handleMouseMove: (event: ReactMouseEvent<HTMLTextAreaElement>) => void
  readonly handleMouseLeave: () => void
  readonly handleCardMouseEnter: () => void
  readonly handleCardMouseLeave: () => void
  readonly inspectOffset: (
    offset: number,
    options: { trigger: EntityAsofHudTrigger; left: number; top: number },
  ) => Promise<EntityMatchHit | null>
}

const CLOSED_HUD_STATE: EntityAsofHudState = {
  open: false,
  hit: null,
  trigger: null,
  asOfChapter: null,
  left: 0,
  top: 0,
}

const HOVER_DEBOUNCE_MS = 120
const HOVER_CLOSE_DELAY_MS = 180

const CN_DIGITS: Readonly<Record<string, number>> = {
  零: 0,
  〇: 0,
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
}

const CN_UNITS: Readonly<Record<string, number>> = {
  十: 10,
  百: 100,
  千: 1000,
}

function parseChineseChapterNumber(raw: string): number | null {
  let total = 0
  let current = 0
  let sawToken = false

  for (const ch of raw) {
    const digit = CN_DIGITS[ch]
    if (digit !== undefined) {
      current = digit
      sawToken = true
      continue
    }
    const unit = CN_UNITS[ch]
    if (unit !== undefined) {
      total += (current === 0 ? 1 : current) * unit
      current = 0
      sawToken = true
      continue
    }
    return null
  }
  const value = total + current
  return sawToken && value > 0 ? value : null
}

function resolveChapterNumberFromPath(filePath?: string | null): number | null {
  if (!filePath) return null
  const normalized = filePath.replace(/\\/g, "/")
  const baseName = normalized.slice(normalized.lastIndexOf("/") + 1).replace(/\.md$/i, "")
  if (!baseName) return null

  const stripped = baseName.replace(/^(?:第[0-9一二三四五六七八九十百千]+卷|v\d+)[-_.\s]+/i, "")
  const explicitArabic = stripped.match(/(?:第\s*(\d{1,5})\s*[章回节]|(?:chapter|ch)[\s_-]*(\d{1,5}))/i)
  if (explicitArabic) {
    const num = Number.parseInt(explicitArabic[1] ?? explicitArabic[2] ?? "", 10)
    return Number.isInteger(num) && num > 0 ? num : null
  }

  const explicitChinese = stripped.match(/第([零〇一二两三四五六七八九十百千]+)[章回节]/)
  if (explicitChinese?.[1]) {
    return parseChineseChapterNumber(explicitChinese[1])
  }

  const leadingDigits = stripped.match(/^(\d{1,4})(?:[-_\s.]|$)/)
  if (leadingDigits?.[1]) {
    const num = Number.parseInt(leadingDigits[1], 10)
    if (num >= 1900 && num <= 2100) return null
    return num > 0 ? num : null
  }
  return null
}

const HOVER_MIRROR_STYLE_KEYS = [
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

interface HoverMeasureMirror {
  doc: Document
  mirror: HTMLDivElement
  styleCache: Record<string, string>
}

let cachedHoverMirror: HoverMeasureMirror | null = null

function getHoverMeasureMirror(doc: Document): HoverMeasureMirror {
  if (cachedHoverMirror && cachedHoverMirror.doc === doc && cachedHoverMirror.mirror.isConnected) {
    return cachedHoverMirror
  }
  const mirror = doc.createElement("div")
  mirror.setAttribute("aria-hidden", "true")
  mirror.setAttribute("data-qmai-asof-measure-mirror", "true")
  mirror.style.position = "absolute"
  mirror.style.visibility = "hidden"
  mirror.style.pointerEvents = "none"
  mirror.style.top = "0"
  mirror.style.left = "-9999px"
  mirror.style.whiteSpace = "pre-wrap"
  mirror.style.wordWrap = "break-word"
  mirror.style.overflowWrap = "break-word"
  doc.body.appendChild(mirror)
  cachedHoverMirror = { doc, mirror, styleCache: {} }
  return cachedHoverMirror
}

function measureCharRectInMirror(
  range: Range,
  textNode: Text,
  index: number,
  mirrorRect: DOMRect,
): { top: number; bottom: number; left: number; right: number; width: number; height: number } {
  range.setStart(textNode, index)
  range.setEnd(textNode, index + 1)
  const r = range.getBoundingClientRect()
  return {
    top: r.top - mirrorRect.top,
    bottom: r.bottom - mirrorRect.top,
    left: r.left - mirrorRect.left,
    right: r.right - mirrorRect.left,
    width: r.width,
    height: r.height,
  }
}

function findMeasurableIndexNear(
  range: Range,
  textNode: Text,
  text: string,
  index: number,
  lo: number,
  hi: number,
  mirrorRect: DOMRect,
): { index: number; rect: ReturnType<typeof measureCharRectInMirror> } | null {
  const tryAt = (idx: number) => {
    if (idx < lo || idx > hi || text.charCodeAt(idx) === 10) return null
    const rect = measureCharRectInMirror(range, textNode, idx, mirrorRect)
    if (rect.height > 0 || rect.width > 0) return { index: idx, rect }
    return null
  }
  const direct = tryAt(index)
  if (direct) return direct
  const maxStep = Math.max(index - lo, hi - index)
  for (let step = 1; step <= maxStep; step += 1) {
    const leftHit = tryAt(index - step)
    if (leftHit) return leftHit
    const rightHit = tryAt(index + step)
    if (rightHit) return rightHit
  }
  return null
}

function distanceToCharRect(
  rect: { top: number; bottom: number; left: number; right: number },
  targetX: number,
  targetY: number,
): { dy: number; dx: number } {
  const dy = targetY < rect.top ? rect.top - targetY : targetY > rect.bottom ? targetY - rect.bottom : 0
  const dx = targetX < rect.left ? rect.left - targetX : targetX > rect.right ? targetX - rect.right : 0
  return { dy, dx }
}

function syncHoverMirrorStyles(
  mirrorState: HoverMeasureMirror,
  style: CSSStyleDeclaration,
  textareaRect: DOMRect,
): void {
  const { mirror, styleCache } = mirrorState
  for (const key of HOVER_MIRROR_STYLE_KEYS) {
    let nextValue = style[key]
    if (key === "width" && (!nextValue || nextValue === "auto") && textareaRect.width > 0) {
      nextValue = `${textareaRect.width}px`
    }
    if (styleCache[key] !== nextValue) {
      mirror.style[key] = nextValue
      styleCache[key] = nextValue
    }
  }
}

function compareCharRectToPoint(
  rect: { top: number; bottom: number; left: number; right: number },
  targetX: number,
  targetY: number,
): -1 | 0 | 1 {
  if (rect.bottom <= targetY) return -1
  if (rect.top > targetY) return 1
  if (rect.right <= targetX) return -1
  if (rect.left > targetX) return 1
  return 0
}

function isCloserCharDistance(
  candidate: { dy: number; dx: number },
  currentBest: { dy: number; dx: number },
): boolean {
  return candidate.dy < currentBest.dy || (candidate.dy === currentBest.dy && candidate.dx < currentBest.dx)
}

function measureTextareaOffsetAtPointViaMirror(
  textarea: HTMLTextAreaElement,
  text: string,
  clientX: number,
  clientY: number,
  textareaRect: DOMRect,
  style: CSSStyleDeclaration,
): number | null {
  if (text.length === 0) return 0
  const doc = textarea.ownerDocument
  if (!doc?.body || typeof doc.createRange !== "function") return null

  const mirrorState = getHoverMeasureMirror(doc)
  const { mirror } = mirrorState
  syncHoverMirrorStyles(mirrorState, style, textareaRect)

  try {
    const textNode = doc.createTextNode(text)
    mirror.textContent = ""
    mirror.appendChild(textNode)
    const mirrorRect = mirror.getBoundingClientRect()
    const range = doc.createRange()
    if (typeof range.getBoundingClientRect !== "function") return null

    // 探针检测当前运行环境是否具备真实布局几何（jsdom 默认返回全 0，优雅回退）
    const probe = findMeasurableIndexNear(range, textNode, text, 0, 0, text.length - 1, mirrorRect)
    if (!probe) return null

    const targetX = clientX - textareaRect.left + textarea.scrollLeft
    const targetY = clientY - textareaRect.top + textarea.scrollTop

    let lo = 0
    let hi = text.length - 1
    let bestIndex = probe.index
    let bestDist = distanceToCharRect(probe.rect, targetX, targetY)

    const consider = (idx: number, rect: ReturnType<typeof measureCharRectInMirror>) => {
      const dist = distanceToCharRect(rect, targetX, targetY)
      if (isCloserCharDistance(dist, bestDist)) {
        bestDist = dist
        bestIndex = idx
      }
    }

    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      const measured = findMeasurableIndexNear(range, textNode, text, mid, lo, hi, mirrorRect)
      if (!measured) break
      const { index: cur, rect } = measured
      consider(cur, rect)

      const cmp = compareCharRectToPoint(rect, targetX, targetY)
      if (cmp < 0) lo = cur + 1
      else if (cmp > 0) hi = cur - 1
      else return cur
    }

    for (const candidate of [hi, lo]) {
      if (candidate >= 0 && candidate < text.length) {
        const measured = findMeasurableIndexNear(range, textNode, text, candidate, 0, text.length - 1, mirrorRect)
        if (measured) consider(measured.index, measured.rect)
      }
    }
    return bestIndex
  } finally {
    mirror.textContent = ""
  }
}

function estimateCharOffsetInLine(line: string, relX: number, fontSize: number): number {
  if (relX <= 0 || line.length === 0) return 0
  let cursorX = 0
  for (let i = 0; i < line.length; i += 1) {
    const code = line.charCodeAt(i)
    const charWidth = code <= 0x7f ? fontSize * 0.56 : fontSize
    if (relX < cursorX + charWidth) return i
    cursorX += charWidth
  }
  return Math.max(0, line.length - 1)
}

function estimateTextareaOffsetFallback(
  textarea: HTMLTextAreaElement,
  text: string,
  clientX: number,
  clientY: number,
  rect: DOMRect,
  style: CSSStyleDeclaration,
): number {
  const paddingLeft = Number.parseFloat(style.paddingLeft) || 0
  const paddingTop = Number.parseFloat(style.paddingTop) || 0
  const fontSize = Number.parseFloat(style.fontSize) || 17
  const lineHeight = Number.parseFloat(style.lineHeight) || fontSize * 1.9

  const relX = clientX - rect.left - paddingLeft + textarea.scrollLeft
  const relY = clientY - rect.top - paddingTop + textarea.scrollTop
  const lines = text.split("\n")
  const lineIndex = Math.max(0, Math.min(lines.length - 1, Math.floor(Math.max(0, relY) / lineHeight)))

  let offset = 0
  for (let i = 0; i < lineIndex; i += 1) {
    offset += lines[i]!.length + 1
  }
  const col = estimateCharOffsetInLine(lines[lineIndex] ?? "", relX, fontSize)
  return Math.max(0, Math.min(text.length, offset + col))
}

function estimateTextareaOffsetAtPoint(
  textarea: HTMLTextAreaElement,
  text: string,
  clientX: number,
  clientY: number,
): number {
  const rect = textarea.getBoundingClientRect()
  if (rect.width <= 0 || rect.height <= 0) {
    return Math.max(0, Math.min(text.length, textarea.selectionStart ?? 0))
  }
  const style = window.getComputedStyle(textarea)
  const measured = measureTextareaOffsetAtPointViaMirror(textarea, text, clientX, clientY, rect, style)
  if (measured !== null) {
    return Math.max(0, Math.min(text.length, measured))
  }
  return estimateTextareaOffsetFallback(textarea, text, clientX, clientY, rect, style)
}

function computeHudAnchorFromTextarea(
  textarea: HTMLTextAreaElement | null | undefined,
  start: number,
  end: number,
): { left: number; top: number } {
  if (!textarea) return { left: 48, top: 80 }
  const rect = textarea.getBoundingClientRect()
  if (rect.width <= 0 || rect.height <= 0) {
    return { left: 48, top: 80 }
  }
  const measured = getTextareaSelectionToolbarPosition(textarea, start, end)
  if (measured) {
    return {
      left: Math.max(12, Math.round(measured.left - 150)),
      top: Math.max(12, Math.round(measured.top + 36)),
    }
  }
  return {
    left: Math.max(12, Math.round(rect.left + 24)),
    top: Math.max(12, Math.round(rect.top + 36)),
  }
}

function mergeAliasesForName(
  baseAliases: readonly string[] | undefined,
  projectAliases: readonly string[] | undefined,
): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const list of [baseAliases, projectAliases]) {
    if (!list) continue
    for (const raw of list) {
      const trimmed = raw.trim()
      if (trimmed && !seen.has(trimmed)) {
        seen.add(trimmed)
        out.push(trimmed)
      }
    }
  }
  return out
}

function collectMatcherEntriesFromStores(
  characterNames: readonly string[],
  resourceItems: readonly { item: string; aliases?: readonly string[] }[],
  aliasMap: Readonly<Record<string, readonly string[]>>,
): EntityMatcherEntry[] {
  const entries: EntityMatcherEntry[] = []
  const registeredNames = new Set<string>()

  const pushEntry = (canonicalName: string, kind: EntityKind, extraAliases?: readonly string[]) => {
    const trimmed = canonicalName.trim()
    if (!trimmed) return
    registeredNames.add(trimmed)
    entries.push({
      canonicalName: trimmed,
      kind,
      aliases: mergeAliasesForName(extraAliases, aliasMap[trimmed]),
    })
  }

  for (const name of characterNames) pushEntry(name, "character")
  for (const resource of resourceItems) pushEntry(resource.item, "item", resource.aliases)
  for (const [canonical, aliases] of Object.entries(aliasMap)) {
    const trimmed = canonical.trim()
    if (!trimmed || registeredNames.has(trimmed)) continue
    entries.push({ canonicalName: trimmed, kind: "character", aliases })
  }
  return entries
}

async function loadProjectEntityMatcherIndex(projectPath: string): Promise<EntityMatcherIndex> {
  let characterNames: string[] = []
  let resourceItems: { item: string; aliases?: readonly string[] }[] = []
  let aliasMap: Record<string, string[]> = {}

  const [characterOutcome, memoryOutcome, canonOutcome] = await Promise.allSettled([
    import("@/lib/novel/character").then((mod) => mod.loadCharacterStates(projectPath)),
    import("@/lib/novel/memory").then((mod) => mod.loadResourceLedger(projectPath)),
    import("@/lib/novel/canon").then((mod) => mod.loadEntityAliases(projectPath)),
  ])

  if (characterOutcome.status === "fulfilled") {
    characterNames = characterOutcome.value.characters.map((c) => c.characterName)
  } else {
    logger.warn("[entity-asof-hud] loadCharacterStates failed", toErrorMessage(characterOutcome.reason))
  }

  if (memoryOutcome.status === "fulfilled") {
    resourceItems = memoryOutcome.value.entries.map((e) => ({ item: e.item, aliases: e.aliases }))
  } else {
    logger.warn("[entity-asof-hud] loadResourceLedger failed", toErrorMessage(memoryOutcome.reason))
  }

  if (canonOutcome.status === "fulfilled") {
    aliasMap = canonOutcome.value.aliases
  } else {
    logger.warn("[entity-asof-hud] loadEntityAliases failed", toErrorMessage(canonOutcome.reason))
  }

  return buildEntityMatcherIndex(
    collectMatcherEntriesFromStores(characterNames, resourceItems, aliasMap),
  )
}

function useEntityMatcherCache(
  projectPath: string,
  entries: readonly EntityMatcherEntry[] | undefined,
  dataVersion: number,
): () => Promise<EntityMatcherIndex | null> {
  const cachedIndexRef = useRef<{ cacheKey: string; index: EntityMatcherIndex } | null>(null)
  const inflightIndexRef = useRef<{ cacheKey: string; promise: Promise<EntityMatcherIndex> } | null>(null)

  const externalIndex = useMemo(
    () => (entries ? buildEntityMatcherIndex(entries) : null),
    [entries],
  )

  return useCallback(async (): Promise<EntityMatcherIndex | null> => {
    if (externalIndex) return externalIndex
    if (!projectPath) return null

    const cacheKey = `${projectPath}::${dataVersion}`
    if (cachedIndexRef.current?.cacheKey === cacheKey) {
      return cachedIndexRef.current.index
    }
    if (inflightIndexRef.current?.cacheKey === cacheKey) {
      return inflightIndexRef.current.promise
    }

    const promise = loadProjectEntityMatcherIndex(projectPath)
      .then((index) => {
        cachedIndexRef.current = { cacheKey, index }
        return index
      })
      .finally(() => {
        if (inflightIndexRef.current?.cacheKey === cacheKey) {
          inflightIndexRef.current = null
        }
      })
    inflightIndexRef.current = { cacheKey, promise }
    return promise
  }, [externalIndex, projectPath, dataVersion])
}

function useHudHoverTimers(
  onHoverClose: () => void,
) {
  const hoverTimerRef = useRef<number | null>(null)
  const closeTimerRef = useRef<number | null>(null)

  const clearTimers = useCallback(() => {
    if (hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current)
      hoverTimerRef.current = null
    }
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current)
      closeTimerRef.current = null
    }
  }, [])

  const cancelCloseTimer = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current)
      closeTimerRef.current = null
    }
  }, [])

  const scheduleHoverOpen = useCallback((task: () => void) => {
    cancelCloseTimer()
    if (hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current)
    }
    hoverTimerRef.current = window.setTimeout(() => {
      hoverTimerRef.current = null
      task()
    }, HOVER_DEBOUNCE_MS)
  }, [cancelCloseTimer])

  const scheduleHoverClose = useCallback(() => {
    if (hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current)
      hoverTimerRef.current = null
    }
    cancelCloseTimer()
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null
      onHoverClose()
    }, HOVER_CLOSE_DELAY_MS)
  }, [cancelCloseTimer, onHoverClose])

  useEffect(() => () => clearTimers(), [clearTimers])

  return { clearTimers, cancelCloseTimer, scheduleHoverOpen, scheduleHoverClose }
}

/**
 * 编辑器 Alt+Hover / F12 实体截止态只读 HUD 交互状态 Hook。
 */
export function useEntityAsofHud({
  projectPath,
  text,
  filePath,
  asOfChapter,
  textareaRef,
  entries,
  enabled = true,
  dataVersion = 0,
}: UseEntityAsofHudParams): UseEntityAsofHudReturn {
  const [hudState, setHudState] = useState<EntityAsofHudState>(CLOSED_HUD_STATE)
  const textRef = useRef(text)
  textRef.current = text
  const requestSeqRef = useRef(0)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      requestSeqRef.current += 1
    }
  }, [])

  const resolvedAsOfChapter = useMemo(() => {
    if (typeof asOfChapter === "number" && Number.isFinite(asOfChapter) && asOfChapter > 0) {
      return Math.floor(asOfChapter)
    }
    return resolveChapterNumberFromPath(filePath)
  }, [asOfChapter, filePath])

  const ensureMatcherIndex = useEntityMatcherCache(projectPath, entries, dataVersion)
  const closeHoverOnly = useCallback(() => {
    setHudState((prev) => (prev.trigger === "hover" ? CLOSED_HUD_STATE : prev))
  }, [])
  const { clearTimers, cancelCloseTimer, scheduleHoverOpen, scheduleHoverClose } =
    useHudHoverTimers(closeHoverOnly)

  const closeHud = useCallback(() => {
    requestSeqRef.current += 1
    clearTimers()
    setHudState(CLOSED_HUD_STATE)
  }, [clearTimers])

  useEffect(() => {
    closeHud()
  }, [filePath, projectPath, enabled, closeHud])

  useEffect(() => {
    if (!hudState.open) return
    const onWindowKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return
      event.preventDefault()
      closeHud()
    }
    window.addEventListener("keydown", onWindowKeyDown)
    return () => window.removeEventListener("keydown", onWindowKeyDown)
  }, [hudState.open, closeHud])

  const inspectOffset = useCallback(
    async (
      offset: number,
      options: { trigger: EntityAsofHudTrigger; left: number; top: number },
    ): Promise<EntityMatchHit | null> => {
      if (!enabled) return null
      const seq = ++requestSeqRef.current
      const index = await ensureMatcherIndex()
      if (!mountedRef.current || seq !== requestSeqRef.current) return null
      if (!index || index.size === 0) return null

      const hit = findEntityMatchAtOffset(index, textRef.current, offset, {
        includeTrailingBoundary: options.trigger === "f12",
      })
      if (!hit) {
        if (options.trigger === "hover") closeHoverOnly()
        return null
      }
      setHudState({
        open: true,
        hit,
        trigger: options.trigger,
        asOfChapter: resolvedAsOfChapter,
        left: options.left,
        top: options.top,
      })
      return hit
    },
    [enabled, ensureMatcherIndex, resolvedAsOfChapter, closeHoverOnly],
  )

  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLTextAreaElement>): boolean => {
      if (!enabled || isImeComposing(event)) return false
      if (event.key === "Escape" && hudState.open) {
        event.preventDefault()
        closeHud()
        return true
      }
      if (event.key !== "F12") return false
      event.preventDefault()
      clearTimers()
      const textarea = textareaRef?.current ?? event.currentTarget
      const caretOffset = textarea.selectionStart ?? 0
      const anchor = computeHudAnchorFromTextarea(textarea, caretOffset, caretOffset)
      void inspectOffset(caretOffset, {
        trigger: "f12",
        left: anchor.left,
        top: anchor.top,
      }).catch((error: unknown) => {
        logger.warn("[entity-asof-hud] F12 inspectOffset failed", toErrorMessage(error))
      })
      return true
    },
    [enabled, hudState.open, closeHud, clearTimers, textareaRef, inspectOffset],
  )

  const handleMouseMove = useCallback(
    (event: ReactMouseEvent<HTMLTextAreaElement>) => {
      if (!enabled || !event.altKey) return
      const textarea = textareaRef?.current ?? event.currentTarget
      const clientX = event.clientX
      const clientY = event.clientY
      const offset = estimateTextareaOffsetAtPoint(textarea, textRef.current, clientX, clientY)

      scheduleHoverOpen(() => {
        void inspectOffset(offset, {
          trigger: "hover",
          left: Math.max(12, Math.round(clientX + 12)),
          top: Math.max(12, Math.round(clientY + 18)),
        }).catch((error: unknown) => {
          logger.warn("[entity-asof-hud] Alt+Hover inspectOffset failed", toErrorMessage(error))
        })
      })
    },
    [enabled, textareaRef, scheduleHoverOpen, inspectOffset],
  )

  return {
    hudState,
    resolvedAsOfChapter,
    closeHud,
    handleKeyDown,
    handleMouseMove,
    handleMouseLeave: scheduleHoverClose,
    handleCardMouseEnter: cancelCloseTimer,
    handleCardMouseLeave: scheduleHoverClose,
    inspectOffset,
  }
}
