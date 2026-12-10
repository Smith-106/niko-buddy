import { createContext, memo, useCallback, useContext, useEffect, useMemo, useRef, useState, type AnchorHTMLAttributes, type ImgHTMLAttributes, type RefObject } from "react"
import ReactMarkdown, { type Components } from "react-markdown"
import "katex/dist/katex.min.css"
import { transformWikilinks } from "@/lib/wikilink-transform"
import { resolveRelatedSlug } from "@/lib/wiki-page-resolver"
import { loadPageHoverPreview } from "@/lib/wikilink-index"
import { createDirectory, fileExists, listDirectory, writeFileAtomic } from "@/commands/fs"
import { WikilinkHoverCard, type WikilinkHoverState } from "@/components/editor/wikilink-hover-card"
import { resolveMarkdownImageSrc, sharedRehypePlugins, sharedRemarkPlugins } from "@/lib/markdown-image-resolver"
import { normalizePath } from "@/lib/path-utils"
import { detectLanguage } from "@/lib/detect-language"
import { getHtmlLang, getTextDirection } from "@/lib/language-metadata"
import { useWikiStore } from "@/stores/wiki-store"
import { MermaidDiagram } from "@/components/mermaid-diagram"
import { isSafeExternalUrl, openExternalUrl } from "@/lib/open-external-url"
import { logger, toErrorMessage } from "@/lib/utils"

interface WikiReaderProps {
  body: string
}

type AnchorClickHandler = (e: React.MouseEvent<HTMLAnchorElement>, href: string) => void
type AnchorHoverHandler = (e: React.MouseEvent<HTMLAnchorElement>, href: string, label: string) => void
type AnchorResolver = (href: string) => boolean

interface WikiReaderRenderContextValue {
  projectPath: string | null
  onAnchorClickRef: RefObject<AnchorClickHandler>
  onAnchorHoverRef: RefObject<AnchorHoverHandler>
  onAnchorLeaveRef: RefObject<() => void>
  isResolvedWikilinkRef: RefObject<AnchorResolver>
}

const DEFAULT_ANCHOR_CLICK_REF: RefObject<AnchorClickHandler> = {
  current: () => {},
}
const DEFAULT_ANCHOR_HOVER_REF: RefObject<AnchorHoverHandler> = {
  current: () => {},
}
const DEFAULT_ANCHOR_LEAVE_REF: RefObject<() => void> = {
  current: () => {},
}
const DEFAULT_RESOLVED_REF: RefObject<AnchorResolver> = {
  current: () => true,
}

const WikiReaderRenderContext = createContext<WikiReaderRenderContextValue>({
  projectPath: null,
  onAnchorClickRef: DEFAULT_ANCHOR_CLICK_REF,
  onAnchorHoverRef: DEFAULT_ANCHOR_HOVER_REF,
  onAnchorLeaveRef: DEFAULT_ANCHOR_LEAVE_REF,
  isResolvedWikilinkRef: DEFAULT_RESOLVED_REF,
})

function WikiMarkdownLink({ href, children, ...props }: AnchorHTMLAttributes<HTMLAnchorElement>) {
  const { onAnchorClickRef, onAnchorHoverRef, onAnchorLeaveRef, isResolvedWikilinkRef } = useContext(WikiReaderRenderContext)
  /* v8 ignore next -- ReactMarkdown supplies link href values as strings. */
  const h = typeof href === "string" ? href.trim() : ""
  const isWikilink = h.startsWith("#")
  const safeExternal = !isWikilink && isSafeExternalUrl(h)
  const resolved = !isWikilink || isResolvedWikilinkRef.current(h)
  const labelText = typeof children === "string" ? children : Array.isArray(children) ? children.join("") : ""
  return (
    <a
      href={isWikilink || safeExternal ? h : undefined}
      target={safeExternal ? "_blank" : undefined}
      rel={safeExternal ? "noopener noreferrer" : undefined}
      data-wikilink-resolved={isWikilink ? String(resolved) : undefined}
      onMouseEnter={(e) => {
        if (isWikilink) onAnchorHoverRef.current(e, h, labelText)
      }}
      onMouseLeave={() => {
        if (isWikilink) onAnchorLeaveRef.current()
      }}
      onClick={(e) => {
        if (isWikilink) {
          onAnchorClickRef.current(e, h)
          return
        }
        e.preventDefault()
        if (safeExternal) {
          void openExternalUrl(h).catch((err) => {
            logger.warn("wiki-reader", "failed to open external URL", {
              error: toErrorMessage(err),
            })
          })
        }
      }}
      className={
        isWikilink
          ? resolved
            ? "cursor-pointer text-primary underline decoration-primary/40 underline-offset-2 hover:decoration-primary"
            : "cursor-pointer text-destructive/80 underline decoration-destructive/45 decoration-dashed underline-offset-2 hover:decoration-destructive"
          : "text-primary underline underline-offset-2"
      }
      {...props}
    >
      {children}
    </a>
  )
}

function WikiMarkdownImage({ src, alt, ...props }: ImgHTMLAttributes<HTMLImageElement>) {
  const { projectPath } = useContext(WikiReaderRenderContext)
  /* v8 ignore next -- ReactMarkdown supplies image sources as strings. */
  const resolvedSrc = typeof src === "string" ? resolveMarkdownImageSrc(src, projectPath) : undefined
  /* v8 ignore next -- ReactMarkdown supplies image sources as strings. */
  const rawSrc = typeof src === "string" ? src : undefined
  /* v8 ignore next -- ReactMarkdown normalizes missing alt to an empty string. */
  const altText = alt ?? ""
  return (
    <img
      src={resolvedSrc}
      data-mdsrc={rawSrc}
      alt={altText}
      className="max-w-full rounded border border-border/40"
      loading="lazy"
      {...props}
    />
  )
}

/**
 * 模块级静态稳定引用，避免父组件重渲染时 ReactMarkdown 卸载重挂整棵 Markdown DOM 树。
 */
const WIKI_MARKDOWN_COMPONENTS: Components = {
  h1: ({ children, ...props }) => (
    <h1 className="mb-5 mt-1 border-b border-border pb-3 text-3xl font-bold leading-tight tracking-tight text-foreground" {...props}>
      {children}
    </h1>
  ),
  h2: ({ children, ...props }) => (
    <h2 className="mb-4 mt-8 text-2xl font-bold leading-snug tracking-tight text-foreground" {...props}>
      {children}
    </h2>
  ),
  h3: ({ children, ...props }) => (
    <h3 className="mb-3 mt-6 text-xl font-semibold leading-snug text-foreground" {...props}>
      {children}
    </h3>
  ),
  h4: ({ children, ...props }) => (
    <h4 className="mb-2 mt-4 text-base font-semibold leading-snug text-foreground" {...props}>
      {children}
    </h4>
  ),
  p: ({ children, ...props }) => (
    <p className="my-3 leading-7 text-foreground" {...props}>
      {children}
    </p>
  ),
  ul: ({ children, ...props }) => (
    <ul className="my-3 list-disc space-y-1 pl-6" {...props}>
      {children}
    </ul>
  ),
  ol: ({ children, ...props }) => (
    <ol className="my-3 list-decimal space-y-1 pl-6" {...props}>
      {children}
    </ol>
  ),
  li: ({ children, ...props }) => (
    <li className="pl-1 leading-7" {...props}>
      {children}
    </li>
  ),
  blockquote: ({ children, ...props }) => (
    <blockquote className="my-4 border-l-4 border-primary/50 bg-muted/40 px-4 py-2 text-muted-foreground" {...props}>
      {children}
    </blockquote>
  ),
  a: WikiMarkdownLink,
  img: WikiMarkdownImage,
  table: ({ children, ...props }) => (
    <div className="my-4 overflow-x-auto rounded-lg border border-border">
      <table className="w-full border-collapse text-sm" {...props}>
        {children}
      </table>
    </div>
  ),
  thead: ({ children, ...props }) => (
    <thead className="bg-muted" {...props}>
      {children}
    </thead>
  ),
  th: ({ children, ...props }) => (
    <th
      className="border border-border/80 bg-muted px-3 py-1.5 text-start font-semibold"
      {...props}
    >
      {children}
    </th>
  ),
  td: ({ children, ...props }) => (
    <td className="border border-border/60 px-3 py-1.5" {...props}>
      {children}
    </td>
  ),
  pre: ({ children, ...props }) => (
    <pre className="my-4 overflow-x-auto rounded-lg border bg-muted p-4 text-sm" dir="ltr" style={{ textAlign: "left" }} {...props}>{children}</pre>
  ),
  code: ({ className, children, ...props }) => {
    const lang = className?.replace("language-", "")
    const codeText = String(children).replace(/\n$/, "")
    if (lang === "mermaid") return <MermaidDiagram code={codeText} />
    return <code dir="ltr" className={className ?? "rounded bg-muted px-1.5 py-0.5 text-sm"} {...props}>{children}</code>
  },
}

/**
 * Read-only render of a wiki page body. Distinct from WikiEditor
 * (Milkdown WYSIWYG) because Milkdown round-trips the markdown
 * through prosemirror — applying our wikilink → markdown-link
 * pre-processing there would mean the user's saves overwrite the
 * original `[[…]]` source with `[label](#slug)`. Here, since we
 * never serialize back to disk, transforming for display is safe.
 *
 * Wikilink anchor clicks are intercepted: `#slug` is resolved
 * against the project's wiki tree and routed to setSelectedFile,
 * giving the user single-click navigation between pages.
 */
const WINDOWS_RESERVED_BASENAME = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i

function sanitizeEntityFilename(rawSlug: string): string | null {
  const withoutMd = rawSlug.trim().replace(/\.md$/i, "")
  const cleaned = withoutMd
    .replace(/[\x00-\x1f\\/:*?"<>|]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[\s.]+|[\s.]+$/g, "")
    .slice(0, 80)
    .replace(/[\s.]+$/g, "")
  if (!cleaned || WINDOWS_RESERVED_BASENAME.test(cleaned)) return null
  return cleaned
}

function decodeWikilinkHref(href: string): string {
  try {
    return decodeURIComponent(href.slice(1))
  } catch (err) {
    logger.warn("wiki-reader", "decode wikilink href fallback", { href, error: toErrorMessage(err) })
    return href.slice(1)
  }
}

function useWikiReaderHoverPreview(wikiRoot: string | null) {
  const project = useWikiStore((s) => s.project)
  const fileTree = useWikiStore((s) => s.fileTree)
  const dataVersion = useWikiStore((s) => s?.dataVersion ?? 0)
  const setSelectedFile = useWikiStore((s) => s.setSelectedFile)
  const setFileTree = useWikiStore((s) => s?.setFileTree)
  const bumpDataVersion = useWikiStore((s) => s?.bumpDataVersion)
  const [hoverState, setHoverState] = useState<WikilinkHoverState | null>(null)
  const showTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const hideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const reqSeqRef = useRef(0)

  const clearTimers = useCallback(() => {
    if (showTimerRef.current) {
      clearTimeout(showTimerRef.current)
      showTimerRef.current = null
    }
    if (hideTimerRef.current) {
      clearTimeout(hideTimerRef.current)
      hideTimerRef.current = null
    }
  }, [])

  useEffect(() => {
    return () => {
      reqSeqRef.current += 1
      clearTimers()
    }
  }, [clearTimers])

  const scheduleHide = useCallback(() => {
    if (showTimerRef.current) {
      clearTimeout(showTimerRef.current)
      showTimerRef.current = null
    }
    if (hideTimerRef.current) clearTimeout(hideTimerRef.current)
    hideTimerRef.current = setTimeout(() => setHoverState(null), 180)
  }, [])

  const keepOpen = useCallback(() => {
    if (hideTimerRef.current) {
      clearTimeout(hideTimerRef.current)
      hideTimerRef.current = null
    }
  }, [])

  const triggerHover = useCallback((e: React.MouseEvent<HTMLAnchorElement>, href: string, label: string) => {
    if (!wikiRoot) return
    clearTimers()
    const slug = decodeWikilinkHref(href)
    const rect = e.currentTarget.getBoundingClientRect()
    const resolvedPath = resolveRelatedSlug(fileTree, slug, wikiRoot)
    const left = rect.left
    const top = Math.min(rect.bottom + 8, (typeof window !== "undefined" ? window.innerHeight : 800) - 180)
    showTimerRef.current = setTimeout(() => {
      const seq = ++reqSeqRef.current
      setHoverState({
        slug,
        label: label || slug,
        resolvedPath,
        left,
        top: Math.max(12, top),
        loading: Boolean(resolvedPath),
        preview: null,
      })
      if (!resolvedPath) return
      void loadPageHoverPreview(resolvedPath, dataVersion).then((preview) => {
        if (reqSeqRef.current !== seq) return
        setHoverState((prev) => (prev && prev.resolvedPath === resolvedPath ? { ...prev, loading: false, preview } : prev))
      })
    }, 220)
  }, [clearTimers, dataVersion, fileTree, wikiRoot])

  const handleCreateMissing = useCallback(async (slug: string, label: string) => {
    if (!wikiRoot) return
    const safeName = sanitizeEntityFilename(slug)
    if (!safeName) return
    const entitiesDir = `${normalizePath(wikiRoot)}/entities`
    const targetPath = normalizePath(`${entitiesDir}/${safeName}.md`)
    if (!targetPath.startsWith(`${entitiesDir}/`)) return
    try {
      const alreadyExists = await fileExists(targetPath)
      if (!alreadyExists) {
        await createDirectory(entitiesDir)
        const cleanTitle = (label || safeName).replace(/[\r\n]+/g, " ").trim() || safeName
        const content = `---\ntitle: ${JSON.stringify(cleanTitle)}\ntype: entity\n---\n\n# ${cleanTitle}\n\n`
        await writeFileAtomic(targetPath, content)
      }
      setHoverState(null)
      if (project?.path && setFileTree) {
        const refreshed = await listDirectory(project.path)
        setFileTree(refreshed)
      }
      bumpDataVersion?.()
      setSelectedFile(targetPath)
    } catch (err) {
      logger.warn("wiki-reader", "failed to create missing wikilink page", {
        targetPath,
        error: toErrorMessage(err),
      })
    }
  }, [bumpDataVersion, project?.path, setFileTree, setSelectedFile, wikiRoot])

  return {
    hoverState,
    setHoverState,
    triggerHover,
    scheduleHide,
    keepOpen,
    handleCreateMissing,
  }
}

export const WikiReader = memo(function WikiReader({ body }: WikiReaderProps) {
  const project = useWikiStore((s) => s.project)
  const fileTree = useWikiStore((s) => s.fileTree)
  const setSelectedFile = useWikiStore((s) => s.setSelectedFile)

  const transformed = useMemo(() => transformWikilinks(body), [body])
  const { direction, htmlLang } = useMemo(() => {
    const renderLanguage = detectLanguage(body)
    return {
      direction: getTextDirection(renderLanguage),
      htmlLang: getHtmlLang(renderLanguage),
    }
  }, [body])
  const projectPath = project ? normalizePath(project.path) : null
  const wikiRoot = projectPath ? `${projectPath}/wiki` : null
  const hover = useWikiReaderHoverPreview(wikiRoot)

  const onAnchorClickRef = useRef<AnchorClickHandler>(() => {})
  onAnchorClickRef.current = (e, href) => {
    /* v8 ignore next -- ReactMarkdown invokes this only for internal wikilinks. */
    if (!href.startsWith("#")) return
    e.preventDefault()
    if (!wikiRoot) return
    const slug = decodeWikilinkHref(href)
    const path = resolveRelatedSlug(fileTree, slug, wikiRoot)
    if (path) {
      hover.setHoverState(null)
      setSelectedFile(path)
    }
  }

  const onAnchorHoverRef = useRef<AnchorHoverHandler>(() => {})
  onAnchorHoverRef.current = hover.triggerHover

  const onAnchorLeaveRef = useRef<() => void>(() => {})
  onAnchorLeaveRef.current = hover.scheduleHide

  const isResolvedWikilinkRef = useRef<AnchorResolver>(() => true)
  isResolvedWikilinkRef.current = (href: string) => {
    if (!wikiRoot) return true
    const slug = decodeWikilinkHref(href)
    return Boolean(resolveRelatedSlug(fileTree, slug, wikiRoot))
  }

  const renderContextValue = useMemo<WikiReaderRenderContextValue>(
    () => ({ projectPath, onAnchorClickRef, onAnchorHoverRef, onAnchorLeaveRef, isResolvedWikilinkRef }),
    [projectPath],
  )

  return (
    <WikiReaderRenderContext.Provider value={renderContextValue}>
      <div
        className="min-w-0 max-w-none text-base leading-7 text-foreground"
        dir={direction}
        lang={htmlLang}
        style={{ textAlign: "start" }}
      >
        <ReactMarkdown
          remarkPlugins={sharedRemarkPlugins}
          rehypePlugins={sharedRehypePlugins}
          components={WIKI_MARKDOWN_COMPONENTS}
        >
          {transformed}
        </ReactMarkdown>
      </div>
      {hover.hoverState ? (
        <WikilinkHoverCard
          state={hover.hoverState}
          onMouseEnter={hover.keepOpen}
          onMouseLeave={hover.scheduleHide}
          onNavigate={(targetPath) => {
            hover.setHoverState(null)
            setSelectedFile(targetPath)
          }}
          onCreateMissing={(slug, label) => void hover.handleCreateMissing(slug, label)}
        />
      ) : null}
    </WikiReaderRenderContext.Provider>
  )
})
