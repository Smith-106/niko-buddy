import { Children, createElement, isValidElement, memo, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react"
import { useTranslation } from "react-i18next"
import { X, ZoomIn } from "lucide-react"
import { formatOperationError } from "@/lib/format-operation-error"
import { Dialog, DialogContent } from "@/components/ui/dialog"
import { useFocusTrap } from "@/hooks/use-focus-trap"

interface MermaidDiagramProps {
  code: string
}

const SVG_NAMESPACE = "http://www.w3.org/2000/svg"
const XLINK_NAMESPACE = "http://www.w3.org/1999/xlink"

const ALLOWED_SVG_TAGS = new Set([
  "svg",
  "g",
  "path",
  "rect",
  "circle",
  "ellipse",
  "line",
  "polyline",
  "polygon",
  "text",
  "tspan",
  "defs",
  "marker",
  "clippath",
  "mask",
  "pattern",
  "lineargradient",
  "radialgradient",
  "stop",
  "title",
  "desc",
  "symbol",
  "use",
  "style",
])

const ALLOWED_SVG_ATTRS = new Set([
  "id",
  "class",
  "viewbox",
  "width",
  "height",
  "x",
  "y",
  "x1",
  "y1",
  "x2",
  "y2",
  "cx",
  "cy",
  "r",
  "rx",
  "ry",
  "d",
  "points",
  "transform",
  "fill",
  "fill-opacity",
  "fill-rule",
  "stroke",
  "stroke-width",
  "stroke-opacity",
  "stroke-dasharray",
  "stroke-dashoffset",
  "stroke-linecap",
  "stroke-linejoin",
  "stroke-miterlimit",
  "opacity",
  "style",
  "font-family",
  "font-size",
  "font-weight",
  "font-style",
  "text-anchor",
  "dominant-baseline",
  "alignment-baseline",
  "dy",
  "dx",
  "marker-start",
  "marker-mid",
  "marker-end",
  "clip-path",
  "mask",
  "refx",
  "refy",
  "markerwidth",
  "markerheight",
  "markerunits",
  "orient",
  "preserveaspectratio",
  "offset",
  "stop-color",
  "stop-opacity",
  "gradientunits",
  "gradienttransform",
  "spreadmethod",
  "role",
  "aria-label",
  "aria-roledescription",
  "aria-labelledby",
  "aria-describedby",
  "aria-hidden",
  "focusable",
  "data-id",
  "data-node",
  "data-edge",
])

const FRAGMENT_HREF_RE = /^#[a-zA-Z0-9_.:-]+$/
const SAFE_SVG_ID_RE = /^[a-zA-Z][a-zA-Z0-9_-]*$/
const CSS_DANGEROUS_RE =
  /(?:<|\\|\/\*|\*\/|@import|@charset|image-set\s*\(|javascript\s*:|vbscript\s*:|expression\s*\(|behavior\s*:|-moz-binding)/i
const CSS_URL_OPEN_RE = /url\s*\(/gi
const CSS_URL_RE = /url\s*\(\s*([^)]*?)\s*\)/gi
const SAFE_URL_FRAGMENT_RE = /^['"]?#[a-zA-Z0-9_.:-]+['"]?$/
const ALLOWED_NESTED_AT_RULES = new Set(["media", "supports"])
const ALLOWED_RAW_AT_RULES = new Set(["keyframes", "-webkit-keyframes"])

function hashSvgScope(input: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return `mermaid-svg-${(h >>> 0).toString(36)}`
}

function ensureSafeSvgScopeId(root: Element, rawSvg: string): string {
  const existing = root.getAttribute("id")?.trim() ?? ""
  if (SAFE_SVG_ID_RE.test(existing)) {
    return existing
  }
  const generated = hashSvgScope(rawSvg)
  root.setAttribute("id", generated)
  return generated
}

function splitCssSelectorList(selectorList: string): string[] | null {
  const parts: string[] = []
  let start = 0
  let parenDepth = 0
  let bracketDepth = 0
  let quote: string | null = null
  for (let i = 0; i < selectorList.length; i += 1) {
    const ch = selectorList[i]
    if (quote) {
      if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
    } else if (ch === "(") {
      parenDepth += 1
    } else if (ch === ")") {
      if (parenDepth === 0) return null
      parenDepth -= 1
    } else if (ch === "[") {
      bracketDepth += 1
    } else if (ch === "]") {
      if (bracketDepth === 0) return null
      bracketDepth -= 1
    } else if (ch === "," && parenDepth === 0 && bracketDepth === 0) {
      parts.push(selectorList.slice(start, i).trim())
      start = i + 1
    }
  }
  if (quote || parenDepth !== 0 || bracketDepth !== 0) return null
  parts.push(selectorList.slice(start).trim())
  return parts.filter(Boolean)
}

function scopeSingleSelector(selector: string, scopeId: string): string | null {
  if (!selector || /[;@{}]/.test(selector)) return null
  const scopePrefix = `#${scopeId}`
  if (selector.startsWith(scopePrefix)) {
    const next = selector[scopePrefix.length]
    if (!next || /[\s.:[>+~]/.test(next)) {
      return selector
    }
  }
  if (/^svg$/i.test(selector)) {
    return scopePrefix
  }
  if (/^svg(?=[\s.:[>+~])/i.test(selector)) {
    return `${scopePrefix}${selector.slice(3)}`
  }
  return `${scopePrefix} ${selector}`
}

function findMatchingBrace(css: string, openIndex: number): number {
  let depth = 0
  let quote: string | null = null
  for (let i = openIndex; i < css.length; i += 1) {
    const ch = css[i]
    if (quote) {
      if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
    } else if (ch === "{") {
      depth += 1
    } else if (ch === "}") {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return -1
}

function scopeCssRules(css: string, scopeId: string, depth = 0): string | null {
  if (depth > 4) return null
  const scopedChunks: string[] = []
  let i = 0
  const len = css.length

  while (i < len) {
    while (i < len && /\s/.test(css[i])) i += 1
    if (i >= len) break
    if (css[i] === "}") return null

    let quote: string | null = null
    let cursor = i
    while (cursor < len) {
      const ch = css[cursor]
      if (quote) {
        if (ch === quote) quote = null
      } else if (ch === "'" || ch === '"') {
        quote = ch
      } else if (ch === "{" || ch === ";" || ch === "}") {
        break
      }
      cursor += 1
    }
    if (quote || cursor >= len || css[cursor] === "}") return null

    const prelude = css.slice(i, cursor).trim()
    if (css[cursor] === ";") {
      // 仅允许丢弃非块级未知 @ 规则（如 @namespace），拒绝裸声明或非法语法
      if (!prelude.startsWith("@")) return null
      i = cursor + 1
      continue
    }

    const closeIndex = findMatchingBrace(css, cursor)
    if (closeIndex < 0) return null
    const body = css.slice(cursor + 1, closeIndex)
    i = closeIndex + 1

    if (!prelude) return null
    if (prelude.startsWith("@")) {
      const atName = prelude.slice(1).match(/^[a-zA-Z-]+/)?.[0]?.toLowerCase() ?? ""
      if (ALLOWED_NESTED_AT_RULES.has(atName)) {
        const inner = scopeCssRules(body, scopeId, depth + 1)
        if (inner === null) return null
        if (inner) scopedChunks.push(`${prelude} { ${inner} }`)
      } else if (ALLOWED_RAW_AT_RULES.has(atName)) {
        scopedChunks.push(`${prelude} {${body}}`)
      }
      continue
    }

    // 普通规则体内不允许嵌套花括号，防止非标准 CSS 嵌套逃逸作用域
    if (/[{}]/.test(body)) return null
    const selectors = splitCssSelectorList(prelude)
    if (!selectors || selectors.length === 0) return null
    const scopedSelectors: string[] = []
    for (const sel of selectors) {
      const scoped = scopeSingleSelector(sel, scopeId)
      if (!scoped) return null
      scopedSelectors.push(scoped)
    }
    scopedChunks.push(`${scopedSelectors.join(", ")} {${body}}`)
  }

  return scopedChunks.join(" ")
}

function hasSafeCssUrls(value: string): boolean {
  if (CSS_DANGEROUS_RE.test(value)) return false
  const openCount = (value.match(CSS_URL_OPEN_RE) ?? []).length
  CSS_URL_RE.lastIndex = 0
  let matchedCount = 0
  let match: RegExpExecArray | null
  while ((match = CSS_URL_RE.exec(value)) !== null) {
    matchedCount += 1
    const target = (match[1] ?? "").trim()
    if (!SAFE_URL_FRAGMENT_RE.test(target)) {
      return false
    }
  }
  return matchedCount === openCount
}

function sanitizeStyleElement(parent: Element, el: Element, scopeId: string): void {
  const childNodes = Array.from(el.childNodes)
  const textParts: string[] = []
  for (const child of childNodes) {
    // 拒绝含任意子元素的 <style>（防 <style><img onerror> / <style><script> mXSS）
    if (child.nodeType === 1) {
      parent.removeChild(el)
      return
    }
    if (child.nodeType === 3) {
      textParts.push(child.nodeValue ?? "")
    } else {
      // 移除 CDATA / PI / Comment 等非纯文本节点
      el.removeChild(child)
    }
  }
  const css = textParts.join("")
  if (!hasSafeCssUrls(css)) {
    parent.removeChild(el)
    return
  }
  const scopedCss = scopeCssRules(css, scopeId)
  if (scopedCss === null) {
    parent.removeChild(el)
    return
  }
  for (const attr of Array.from(el.attributes)) {
    const attrName = attr.name.toLowerCase()
    if (attrName !== "id" && attrName !== "class") {
      el.removeAttribute(attr.name)
    }
  }
  // 展平为单一纯文本节点并限定全部选择器作用域到当前根 SVG，防止样式泄漏到宿主 DOM
  el.textContent = scopedCss
}

function sanitizeElementTree(node: Element, scopeId: string): void {
  const children = Array.from(node.childNodes)
  for (const child of children) {
    // 仅允许元素节点（1）与纯文本节点（3）；一律移除 CDATA（4）、PI（7）、Comment（8）及其他节点
    if (child.nodeType === 3) continue
    if (child.nodeType !== 1) {
      node.removeChild(child)
      continue
    }
    const el = child as Element
    // 严格命名空间与无前缀校验：阻断 XHTML/MathML 等外来命名空间与带前缀元素（防止序列化重造 xmlns:*）
    if (el.namespaceURI !== SVG_NAMESPACE || el.prefix) {
      node.removeChild(el)
      continue
    }
    const tag = el.localName.toLowerCase()
    if (!ALLOWED_SVG_TAGS.has(tag)) {
      node.removeChild(el)
      continue
    }
    if (tag === "style") {
      sanitizeStyleElement(node, el, scopeId)
      continue
    }
    sanitizeElementAttributes(el, tag, false)
    sanitizeElementTree(el, scopeId)
  }
}

function sanitizeElementAttributes(el: Element, tag: string, isRoot: boolean): void {
  for (const attr of Array.from(el.attributes)) {
    const name = attr.name.toLowerCase()
    const value = attr.value.trim()
    if (name.startsWith("on")) {
      el.removeAttribute(attr.name)
      continue
    }
    if (name === "xmlns" || name.startsWith("xmlns:")) {
      // 仅根 <svg> 允许受控标准 SVG/XLink 命名空间声明；子元素一律剥离 xmlns
      const allowedRootNs =
        isRoot &&
        ((name === "xmlns" && value === SVG_NAMESPACE) ||
          (name === "xmlns:xlink" && value === XLINK_NAMESPACE))
      if (!allowedRootNs) {
        el.removeAttribute(attr.name)
      }
      continue
    }
    if (name === "href" || name === "xlink:href") {
      if (tag === "use" && FRAGMENT_HREF_RE.test(value)) {
        continue
      }
      el.removeAttribute(attr.name)
      continue
    }
    if (!ALLOWED_SVG_ATTRS.has(name)) {
      el.removeAttribute(attr.name)
      continue
    }
    if (
      name === "style" ||
      name === "fill" ||
      name === "stroke" ||
      name === "clip-path" ||
      name === "mask" ||
      name === "marker-start" ||
      name === "marker-mid" ||
      name === "marker-end"
    ) {
      if (!hasSafeCssUrls(value)) {
        el.removeAttribute(attr.name)
      }
    }
  }
}

/**
 * 原生 DOMParser 严格白名单净化 Mermaid 输出的 SVG，不依赖第三方包。
 * 阻断非 SVG 命名空间、CDATA/PI/注释 mXSS、script/foreignObject/iframe/a/image/animate*、
 * 事件处理器、非片段 href 与危险 CSS（含转义/注释绕过）。
 */
export function sanitizeMermaidSvg(rawSvg: string): string {
  if (!rawSvg || typeof rawSvg !== "string") return ""
  const parser = new DOMParser()
  const doc = parser.parseFromString(rawSvg, "image/svg+xml")
  if (doc.querySelector("parsererror")) return ""
  const root = doc.documentElement
  if (
    !root ||
    root.prefix ||
    root.localName.toLowerCase() !== "svg" ||
    root.namespaceURI !== SVG_NAMESPACE
  ) {
    return ""
  }

  sanitizeElementAttributes(root, "svg", true)
  const scopeId = ensureSafeSvgScopeId(root, rawSvg)
  sanitizeElementTree(root, scopeId)
  return new XMLSerializer().serializeToString(root)
}

const SVG_TAG_CASE_MAP: Record<string, string> = {
  clippath: "clipPath",
  lineargradient: "linearGradient",
  radialgradient: "radialGradient",
}

const SVG_ATTR_TO_REACT_PROP: Record<string, string> = {
  class: "className",
  viewbox: "viewBox",
  preserveaspectratio: "preserveAspectRatio",
  "fill-opacity": "fillOpacity",
  "fill-rule": "fillRule",
  "stroke-width": "strokeWidth",
  "stroke-opacity": "strokeOpacity",
  "stroke-dasharray": "strokeDasharray",
  "stroke-dashoffset": "strokeDashoffset",
  "stroke-linecap": "strokeLinecap",
  "stroke-linejoin": "strokeLinejoin",
  "stroke-miterlimit": "strokeMiterlimit",
  "font-size": "fontSize",
  "font-family": "fontFamily",
  "font-weight": "fontWeight",
  "font-style": "fontStyle",
  "text-anchor": "textAnchor",
  "dominant-baseline": "dominantBaseline",
  "alignment-baseline": "alignmentBaseline",
  "marker-start": "markerStart",
  "marker-mid": "markerMid",
  "marker-end": "markerEnd",
  markerwidth: "markerWidth",
  markerheight: "markerHeight",
  markerunits: "markerUnits",
  refx: "refX",
  refy: "refY",
  "clip-path": "clipPath",
  "stop-color": "stopColor",
  "stop-opacity": "stopOpacity",
  gradientunits: "gradientUnits",
  gradienttransform: "gradientTransform",
  spreadmethod: "spreadMethod",
  "xlink:href": "xlinkHref",
}

function parseSafeSvgStyleObject(styleText: string): CSSProperties {
  const style: Record<string, string> = {}
  for (const decl of styleText.split(";")) {
    const colon = decl.indexOf(":")
    if (colon <= 0) continue
    const rawProp = decl.slice(0, colon).trim().toLowerCase()
    const rawVal = decl.slice(colon + 1).trim()
    if (!rawProp || !rawVal || rawProp.startsWith("-")) continue
    const camelProp = rawProp.replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase())
    style[camelProp] = rawVal
  }
  return style as CSSProperties
}

function buildSafeSvgReactProps(el: Element, lowerTag: string, key: string): Record<string, unknown> {
  const props: Record<string, unknown> = { key }
  for (const attr of Array.from(el.attributes)) {
    const lowerAttr = attr.name.toLowerCase()
    if (lowerAttr === "href" || lowerAttr === "xlink:href") {
      if (lowerTag === "use" && FRAGMENT_HREF_RE.test(attr.value.trim())) {
        props[SVG_ATTR_TO_REACT_PROP[lowerAttr] ?? lowerAttr] = attr.value.trim()
      }
      continue
    }
    if (!ALLOWED_SVG_ATTRS.has(lowerAttr)) continue
    if (lowerAttr === "style") {
      props.style = parseSafeSvgStyleObject(attr.value)
      continue
    }
    props[SVG_ATTR_TO_REACT_PROP[lowerAttr] ?? lowerAttr] = attr.value
  }
  return props
}

function domNodeToSafeSvgReact(node: ChildNode, key: string): ReactNode {
  if (node.nodeType === 3) {
    return node.textContent
  }
  if (node.nodeType !== 1) {
    return null
  }
  const el = node as Element
  const lowerTag = el.localName.toLowerCase()
  if (el.namespaceURI !== SVG_NAMESPACE || el.prefix || !ALLOWED_SVG_TAGS.has(lowerTag)) {
    return null
  }
  const reactTag = SVG_TAG_CASE_MAP[lowerTag] ?? lowerTag
  const props = buildSafeSvgReactProps(el, lowerTag, key)
  if (lowerTag === "style") {
    return createElement("style", props, el.textContent ?? "")
  }
  const children: ReactNode[] = []
  for (let i = 0; i < el.childNodes.length; i += 1) {
    const child = domNodeToSafeSvgReact(el.childNodes[i], `${key}-${i}`)
    if (child !== null && child !== "") {
      children.push(child)
    }
  }
  return createElement(reactTag, props, ...children)
}

function renderSanitizedSvgReactNode(safeSvg: string): ReactNode {
  if (typeof DOMParser === "undefined") return null
  const doc = new DOMParser().parseFromString(safeSvg, "image/svg+xml")
  if (doc.querySelector("parsererror")) return null
  const root = doc.documentElement
  if (!root || root.prefix || root.localName.toLowerCase() !== "svg" || root.namespaceURI !== SVG_NAMESPACE) {
    return null
  }
  return domNodeToSafeSvgReact(root, "mermaid-svg-root")
}

const MERMAID_STREAM_DEBOUNCE_MS = 260

function detectMermaidTheme(): "dark" | "default" {
  if (typeof document === "undefined") return "default"
  const { classList } = document.documentElement
  return classList.contains("dark") || classList.contains("deep-blue") ? "dark" : "default"
}

function useMermaidTheme(): "dark" | "default" {
  const [mermaidTheme, setMermaidTheme] = useState<"dark" | "default">(() => detectMermaidTheme())
  useEffect(() => {
    if (typeof document === "undefined" || typeof MutationObserver === "undefined") return
    const syncTheme = () => {
      const next = detectMermaidTheme()
      setMermaidTheme((prev) => (prev === next ? prev : next))
    }
    syncTheme()
    const observer = new MutationObserver(syncTheme)
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] })
    return () => observer.disconnect()
  }, [])
  return mermaidTheme
}

function useMermaidSvgRender(
  visible: boolean,
  code: string,
  mermaidTheme: "dark" | "default",
  tRef: { current: ReturnType<typeof useTranslation>["t"] },
) {
  const [error, setError] = useState<string | null>(null)
  const [svg, setSvg] = useState<string | null>(null)
  const hasRenderedOnceRef = useRef(false)
  const lastRenderedKeyRef = useRef<string | null>(null)

  useEffect(() => {
    if (!visible) return
    const renderKey = `${mermaidTheme}\0${code}`
    if (lastRenderedKeyRef.current === renderKey) return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | null = null

    async function render() {
      try {
        const mermaid = (await import("mermaid")).default
        mermaid.initialize({
          startOnLoad: false,
          theme: mermaidTheme,
          securityLevel: "strict",
          htmlLabels: false,
        })

        const id = `mermaid-${Math.random().toString(36).slice(2, 10)}`
        const { svg: rendered } = await mermaid.render(id, code)
        const sanitized = sanitizeMermaidSvg(rendered)
        if (!cancelled) {
          lastRenderedKeyRef.current = renderKey
          if (!sanitized) {
            setError(formatOperationError(tRef.current, new Error("Invalid Mermaid SVG output")))
            setSvg(null)
          } else {
            setSvg(sanitized)
            setError(null)
          }
        }
      } catch (err) {
        if (!cancelled) {
          lastRenderedKeyRef.current = renderKey
          setError(formatOperationError(tRef.current, err))
          setSvg(null)
        }
      }
    }

    if (!hasRenderedOnceRef.current) {
      hasRenderedOnceRef.current = true
      void render()
    } else {
      timer = setTimeout(() => {
        timer = null
        if (!cancelled) void render()
      }, MERMAID_STREAM_DEBOUNCE_MS)
    }
    return () => {
      cancelled = true
      if (timer !== null) clearTimeout(timer)
    }
  }, [visible, code, mermaidTheme, tRef])

  return { svg, error }
}

export const MermaidDiagram = memo(function MermaidDiagram({ code }: MermaidDiagramProps) {
  const { t } = useTranslation()
  const tRef = useRef(t)
  tRef.current = t
  const containerRef = useRef<HTMLDivElement>(null)
  const [visible, setVisible] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const mermaidTheme = useMermaidTheme()
  const { svg, error } = useMermaidSvgRender(visible, code, mermaidTheme, tRef)
  const lastFocusedRef = useRef<HTMLElement | null>(null)
  const overlayRef = useRef<HTMLDivElement | null>(null)
  const hasError = error !== null
  useFocusTrap(overlayRef, {
    active: Boolean(expanded && svg),
    autoFocus: true,
    restoreFocus: false,
    onEscape: () => { setExpanded(false); setScale(1) },
  })
  useEffect(() => {
    // 灯箱关闭后焦点回移到展开触发点（对话框焦点管理惯例）
    if (expanded) {
      lastFocusedRef.current = document.activeElement as HTMLElement | null
    } else if (lastFocusedRef.current) {
      lastFocusedRef.current.focus()
      lastFocusedRef.current = null
    }
  }, [expanded])
  const [scale, setScale] = useState(1)

  // Only render when the diagram scrolls into view; decoupled from streaming `code` updates
  useEffect(() => {
    if (visible || hasError) return
    const el = containerRef.current
    if (!el) return

    const observer = new IntersectionObserver(
      ([entry]) => { if (entry.isIntersecting) { setVisible(true); observer.disconnect() } },
      { rootMargin: "200px" },
    )
    observer.observe(el)
    return () => observer.disconnect()
  }, [visible, hasError])

  // Prevent layout shift: compute a stable min-height from code line count
  const estimatedHeight = useMemo(() => Math.max(80, code.split("\n").length * 20), [code])
  const sanitizedSvgNode = useMemo(() => (svg ? renderSanitizedSvgReactNode(svg) : null), [svg])

  if (error) {
    return (
      <div
        role="alert"
        className="my-2 rounded border border-destructive/40 bg-destructive/10 p-2 text-xs text-destructive"
      >
        <p className="font-medium mb-1">{t("mermaid.syntaxError")}</p>
        <pre className="whitespace-pre-wrap text-xs text-destructive">{error}</pre>
      </div>
    )
  }

  return (
    <>
      <div
        ref={containerRef}
        className="group/diagram relative my-2 overflow-x-auto rounded border border-border/40 bg-muted/20 [&>svg]:mx-auto [&>svg]:max-w-full [&>svg]:h-auto"
        style={{ minHeight: svg ? undefined : estimatedHeight }}
      >
        {svg ? (
          <>
            <button
              type="button"
              onClick={() => setExpanded(true)}
              aria-label={t("mermaid.zoomIn")}
              className="absolute top-2 right-2 z-10 rounded-md bg-background/80 px-1.5 py-1 text-muted-foreground opacity-0 transition-opacity hover:bg-accent hover:text-foreground group-hover/diagram:opacity-100 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              title={t("mermaid.zoomIn")}
            >
              <ZoomIn className="h-4 w-4" />
            </button>
            <div
              className="cursor-zoom-in p-3"
              onClick={() => setExpanded(true)}
            >
              {sanitizedSvgNode}
            </div>
          </>
        ) : visible ? (
          <div className="flex items-center justify-center h-full p-4">
            <span className="text-xs text-muted-foreground animate-pulse">
              {t("mermaid.rendering")}
            </span>
          </div>
        ) : (
          <div className="flex items-center justify-center h-full p-4">
            <span className="text-xs text-muted-foreground">
              {t("mermaid.placeholder")}
            </span>
          </div>
        )}
      </div>

      {/* Fullscreen overlay */}
      {expanded && svg && (
        <Dialog open onOpenChange={(next) => { if (!next) { setExpanded(false); setScale(1) } }}>
          <DialogContent
            ref={overlayRef}
            showCloseButton={false}
            aria-label={t("mermaid.zoomIn")}
            tabIndex={-1}
            className="h-[90vh] w-[90vw] max-w-[90vw] sm:max-w-[90vw] overflow-auto gap-0 p-6"
            onClick={(e) => { if (e.target === e.currentTarget) { setExpanded(false); setScale(1) } }}
          >
            <div className="relative h-[90vh] w-full" onClick={(e) => e.stopPropagation()}>
            <div className="absolute top-3 right-3 z-10 flex items-center gap-1">
              <button
                type="button"
                onClick={() => setScale((s) => Math.min(s + 0.3, 5))}
                aria-label={t("mermaid.zoomInLarge")}
                className="rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-accent hover:text-foreground transition-colors"
              >
                +
              </button>
              <span className="text-xs text-muted-foreground tabular-nums min-w-[3rem] text-center">{Math.round(scale * 100)}%</span>
              <button
                type="button"
                onClick={() => setScale((s) => Math.max(s - 0.3, 0.3))}
                aria-label={t("mermaid.zoomOut")}
                className="rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-accent hover:text-foreground transition-colors"
              >
                −
              </button>
              <button
                type="button"
                onClick={() => { setExpanded(false); setScale(1) }}
                aria-label={t("mermaid.close")}
                className="rounded-md p-1 text-muted-foreground hover:bg-accent hover:text-foreground transition-colors"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div
              className="origin-top-left transition-transform duration-150"
              style={{ transform: `scale(${scale})` }}
            >
              {sanitizedSvgNode}
            </div>
            </div>
          </DialogContent>
        </Dialog>
      )}
    </>
  )
})

export function unwrapMermaidPre(children: ReactNode): ReactNode | null {
  const childNodes = Children.toArray(children)
  if (childNodes.length !== 1) return null
  const child = childNodes[0]
  if (!isValidElement(child)) return null
  return child.type === MermaidDiagram ? child : null
}
