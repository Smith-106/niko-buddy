import { createContext, memo, useCallback, useContext, useEffect, useImperativeHandle, useMemo, useRef, useState, type AnchorHTMLAttributes, type ImgHTMLAttributes, type RefObject } from "react"
import ReactMarkdown, { type Components } from "react-markdown"
import { transformWikilinks } from "@/lib/wikilink-transform"
import { loadPageHoverPreview } from "@/lib/wikilink-index"
import { createDirectory, fileExists, listDirectory, writeFileAtomic } from "@/commands/fs"
import { WikilinkHoverCard, type WikilinkHoverState } from "@/components/editor/wikilink-hover-card"
import {
  hasMarkdownMathSyntax,
  loadSharedMarkdownMathPlugins,
  resolveMarkdownImageSrc,
  sharedRehypePlugins,
  sharedRemarkPlugins,
} from "@/lib/markdown-image-resolver"
import { normalizePath } from "@/lib/path-utils"
import { detectLanguage } from "@/lib/detect-language"
import { getHtmlLang, getTextDirection } from "@/lib/language-metadata"
import { useWikiStore } from "@/stores/wiki-store"
import type { FileNode } from "@/types/wiki"
import { MermaidDiagram } from "@/components/mermaid-diagram"
import { isSafeExternalUrl, openExternalUrl } from "@/lib/open-external-url"
import { logger, toErrorMessage } from "@/lib/utils"

interface WikiReaderProps {
  body: string
}

type AnchorClickHandler = (e: React.MouseEvent<HTMLAnchorElement>, href: string) => void
type AnchorHoverHandler = (e: React.MouseEvent<HTMLAnchorElement>, href: string, label: string) => void

interface WikiReaderHoverController {
  triggerHover: AnchorHoverHandler
  scheduleHide: () => void
  dismiss: () => void
}

interface WikiReaderRenderContextValue {
  projectPath: string | null
  wikiRoot: string | null
  wikiSlugIndex: ReadonlyMap<string, string>
  onAnchorClickRef: RefObject<AnchorClickHandler>
  onAnchorHoverRef: RefObject<AnchorHoverHandler>
  onAnchorLeaveRef: RefObject<() => void>
}

const EMPTY_WIKI_SLUG_INDEX: ReadonlyMap<string, string> = new Map()

const DEFAULT_ANCHOR_CLICK_REF: RefObject<AnchorClickHandler> = {
  current: () => {},
}
const DEFAULT_ANCHOR_HOVER_REF: RefObject<AnchorHoverHandler> = {
  current: () => {},
}
const DEFAULT_ANCHOR_LEAVE_REF: RefObject<() => void> = {
  current: () => {},
}

const WikiReaderRenderContext = createContext<WikiReaderRenderContextValue>({
  projectPath: null,
  wikiRoot: null,
  wikiSlugIndex: EMPTY_WIKI_SLUG_INDEX,
  onAnchorClickRef: DEFAULT_ANCHOR_CLICK_REF,
  onAnchorHoverRef: DEFAULT_ANCHOR_HOVER_REF,
  onAnchorLeaveRef: DEFAULT_ANCHOR_LEAVE_REF,
})

/**
 * 将文件树一次性预索引为 O(1) 查找表，语义与 resolveRelatedSlug / findInTreeByName /
 * findInTreeByPath 保持一致（DFS 先序首次命中优先，严格限定在 `${wikiRoot}/` 子树内）。
 */
function buildWikiSlugIndex(
  fileTree: readonly FileNode[] | null | undefined,
  wikiRoot: string | null,
): Map<string, string> {
  const index = new Map<string, string>()
  if (!wikiRoot || !Array.isArray(fileTree) || fileTree.length === 0) return index
  const normalizedWikiRoot = normalizePath(wikiRoot)
  const wikiPrefix = `${normalizedWikiRoot}/`
  const projectRootPrefix = `${normalizedWikiRoot.replace(/\/wiki$/, "")}/`

  const walk = (nodes: readonly FileNode[] | null | undefined) => {
    if (!Array.isArray(nodes)) return
    for (const node of nodes) {
      const normalizedNodePath = normalizePath(node.path)
      const inWiki = normalizedNodePath.includes(wikiPrefix)
      if (inWiki) {
        if (!index.has(normalizedNodePath)) {
          index.set(normalizedNodePath, node.path)
        }
        if (normalizedNodePath.startsWith(projectRootPrefix)) {
          const relPath = normalizedNodePath.slice(projectRootPrefix.length)
          if (relPath.includes("/") && !index.has(relPath)) {
            index.set(relPath, node.path)
          }
        }
      }
      if (node.is_dir) {
        if (node.children) walk(node.children)
        continue
      }
      if (inWiki) {
        if (!index.has(node.name)) {
          index.set(node.name, node.path)
        }
        if (node.name.endsWith(".md")) {
          const bareSlug = node.name.slice(0, -3)
          if (bareSlug && !index.has(bareSlug)) {
            index.set(bareSlug, node.path)
          }
        }
      }
    }
  }
  walk(fileTree)
  return index
}

function resolveWikiSlugFromIndex(
  index: ReadonlyMap<string, string>,
  ref: string,
  wikiRoot: string,
): string | null {
  if (ref.includes("/")) {
    const projectRoot = normalizePath(wikiRoot).replace(/\/wiki$/, "")
    const target = normalizePath(`${projectRoot}/${ref}`)
    return index.get(target) ?? index.get(normalizePath(ref)) ?? null
  }
  const filename = ref.endsWith(".md") ? ref : `${ref}.md`
  return index.get(filename) ?? null
}

function WikiMarkdownLink({ href, children, ...props }: AnchorHTMLAttributes<HTMLAnchorElement>) {
  const { wikiRoot, wikiSlugIndex, onAnchorClickRef, onAnchorHoverRef, onAnchorLeaveRef } = useContext(WikiReaderRenderContext)
  const h = (href as string).trim()
  const isWikilink = h.startsWith("#")
  const safeExternal = !isWikilink && isSafeExternalUrl(h)
  const resolved = !isWikilink || !wikiRoot || Boolean(resolveWikiSlugFromIndex(wikiSlugIndex, decodeWikilinkHref(h), wikiRoot))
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
  const rawSrc = src as string
  const resolvedSrc = resolveMarkdownImageSrc(rawSrc, projectPath)
  const altText = alt as string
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

function useWikiReaderHoverPreview(
  wikiRoot: string | null,
  wikiSlugIndex: ReadonlyMap<string, string>,
) {
  const project = useWikiStore((s) => s.project)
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

  const dismiss = useCallback(() => {
    reqSeqRef.current += 1
    clearTimers()
    setHoverState(null)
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
    const resolvedPath = resolveWikiSlugFromIndex(wikiSlugIndex, slug, wikiRoot)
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
  }, [clearTimers, dataVersion, wikiRoot, wikiSlugIndex])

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
    dismiss,
    triggerHover,
    scheduleHide,
    keepOpen,
    handleCreateMissing,
    setSelectedFile,
  }
}

interface WikiReaderHoverLayerProps {
  readonly wikiRoot: string | null
  readonly wikiSlugIndex: ReadonlyMap<string, string>
  readonly controllerRef: RefObject<WikiReaderHoverController | null>
}

/**
 * 隔离悬浮预览状态与卡片渲染，确保鼠标划过双链时仅局部更新浮层而不触发
 * WikiReader 与 ReactMarkdown 整篇正文重渲染。
 */
const WikiReaderHoverLayer = memo(function WikiReaderHoverLayer({
  wikiRoot,
  wikiSlugIndex,
  controllerRef,
}: WikiReaderHoverLayerProps) {
  const {
    hoverState,
    dismiss,
    triggerHover,
    scheduleHide,
    keepOpen,
    handleCreateMissing,
    setSelectedFile,
  } = useWikiReaderHoverPreview(wikiRoot, wikiSlugIndex)

  useImperativeHandle(
    controllerRef,
    () => ({
      triggerHover,
      scheduleHide,
      dismiss,
    }),
    [dismiss, scheduleHide, triggerHover],
  )

  if (!hoverState) return null
  return (
    <WikilinkHoverCard
      state={hoverState}
      onMouseEnter={keepOpen}
      onMouseLeave={scheduleHide}
      onNavigate={(targetPath) => {
        dismiss()
        setSelectedFile(targetPath)
      }}
      onCreateMissing={(slug, label) => void handleCreateMissing(slug, label)}
    />
  )
})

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
  const wikiSlugIndex = useMemo(
    () => buildWikiSlugIndex(fileTree, wikiRoot),
    [fileTree, wikiRoot],
  )
  const hoverControllerRef = useRef<WikiReaderHoverController | null>(null)

  const onAnchorClickRef = useRef<AnchorClickHandler>(() => {})
  onAnchorClickRef.current = (e, href) => {
    e.preventDefault()
    if (!wikiRoot) return
    const slug = decodeWikilinkHref(href)
    const path = resolveWikiSlugFromIndex(wikiSlugIndex, slug, wikiRoot)
    if (path) {
      hoverControllerRef.current?.dismiss()
      setSelectedFile(path)
    }
  }

  const onAnchorHoverRef = useRef<AnchorHoverHandler>((e, href, label) => {
    hoverControllerRef.current?.triggerHover(e, href, label)
  })

  const onAnchorLeaveRef = useRef<() => void>(() => {
    hoverControllerRef.current?.scheduleHide()
  })

  const renderContextValue = useMemo<WikiReaderRenderContextValue>(
    () => ({
      projectPath,
      wikiRoot,
      wikiSlugIndex,
      onAnchorClickRef,
      onAnchorHoverRef,
      onAnchorLeaveRef,
    }),
    [projectPath, wikiRoot, wikiSlugIndex],
  )

  const [mathPlugins, setMathPlugins] = useState<Awaited<ReturnType<typeof loadSharedMarkdownMathPlugins>> | null>(null)
  const needsMath = useMemo(() => hasMarkdownMathSyntax(transformed), [transformed])

  useEffect(() => {
    if (!needsMath || mathPlugins) return
    let cancelled = false
    void loadSharedMarkdownMathPlugins()
      .then((loaded) => {
        if (!cancelled) setMathPlugins(loaded)
      })
      .catch((err) => {
        logger.warn("wiki-reader", "loadSharedMarkdownMathPlugins failed (fallback to base GFM)", {
          error: toErrorMessage(err),
        })
      })
    return () => {
      cancelled = true
    }
  }, [needsMath, mathPlugins])

  return (
    <WikiReaderRenderContext.Provider value={renderContextValue}>
      <div
        className="min-w-0 max-w-none text-base leading-7 text-foreground"
        dir={direction}
        lang={htmlLang}
        style={{ textAlign: "start" }}
      >
        <ReactMarkdown
          remarkPlugins={mathPlugins?.remarkPlugins ?? sharedRemarkPlugins}
          rehypePlugins={mathPlugins?.rehypePlugins ?? sharedRehypePlugins}
          components={WIKI_MARKDOWN_COMPONENTS}
        >
          {transformed}
        </ReactMarkdown>
      </div>
      <WikiReaderHoverLayer
        wikiRoot={wikiRoot}
        wikiSlugIndex={wikiSlugIndex}
        controllerRef={hoverControllerRef}
      />
    </WikiReaderRenderContext.Provider>
  )
})
