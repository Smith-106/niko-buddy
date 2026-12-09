import { useState, useEffect, useMemo, useRef } from "react"
import { useTranslation } from "react-i18next"
import ReactMarkdown from "react-markdown"
import "katex/dist/katex.min.css"
import {
  FileText,
  Image as ImageIcon,
  Film,
  Music,
  FileSpreadsheet,
  FileQuestion,
} from "lucide-react"
import { getFileCategory, getCodeLanguage } from "@/lib/file-types"
import type { FileCategory } from "@/lib/file-types"
import { getFileName } from "@/lib/path-utils"
import { resolveMarkdownImageSrc, sharedRehypePlugins, sharedRemarkPlugins } from "@/lib/markdown-image-resolver"
import { detectLanguage } from "@/lib/detect-language"
import { getHtmlLang, getTextDirection } from "@/lib/language-metadata"
import { parseFrontmatter } from "@/lib/frontmatter"
import { FrontmatterPanel } from "@/components/editor/frontmatter-panel"
import { useWikiStore } from "@/stores/wiki-store"
import { MermaidDiagram } from "@/components/mermaid-diagram"
import { isTauri } from "@/lib/platform"
import { isSafeExternalUrl, openExternalUrl } from "@/lib/open-external-url"
import { preferredScrollBehavior } from "@/hooks/use-prefers-reduced-motion"
import { logger, toErrorMessage } from "@/lib/utils"

interface FilePreviewProps {
  filePath: string
  textContent: string
}

export function FilePreview({ filePath, textContent }: FilePreviewProps) {
  const category = getFileCategory(filePath)
  const fileName = getFileName(filePath)

  switch (category) {
    case "image":
      return <ImagePreview filePath={filePath} fileName={fileName} />
    case "video":
      return <VideoPreview filePath={filePath} fileName={fileName} />
    case "audio":
      return <AudioPreview filePath={filePath} fileName={fileName} />
    case "pdf":
      return <TextPreview filePath={filePath} content={textContent} label="PDF (extracted text)" />
    case "code":
      return <CodePreview filePath={filePath} content={textContent} />
    case "data":
      return <CodePreview filePath={filePath} content={textContent} />
    case "text":
      return <TextPreview filePath={filePath} content={textContent} label="Text" />
    case "document":
      return <BinaryPlaceholder filePath={filePath} fileName={fileName} category={category} />
    default:
      return <BinaryPlaceholder filePath={filePath} fileName={fileName} category={category} />
  }
}

function ImagePreview({ filePath, fileName }: { filePath: string; fileName: string }) {
  const [src, setSrc] = useState<string>("")

  useEffect(() => {
    // DEBUG#11 修复：filePath 快速切换时晚到的 import 回调可能写入过期 src（竞态）。
    // 加 cancelled 标志，保证只对当前 filePath 生效。
    let cancelled = false
    if (isTauri()) {
      import("@tauri-apps/api/core").then(({ convertFileSrc }) => {
        if (!cancelled) setSrc(convertFileSrc(filePath))
      }).catch((err) => { logger.warn("file-preview", "convertFileSrc image failed", { error: toErrorMessage(err) }) })
    } else {
      setSrc(filePath)
    }
    return () => { cancelled = true }
  }, [filePath])

  if (!src) return null
  return (
    <div className="flex h-full flex-col p-6">
      <div className="mb-4 text-xs text-muted-foreground">{filePath}</div>
      <div className="flex flex-1 items-center justify-center overflow-auto rounded-lg bg-muted/30">
        <img
          src={src}
          alt={fileName}
          className="max-h-full max-w-full object-contain"
        />
      </div>
    </div>
  )
}

function VideoPreview({ filePath, fileName }: { filePath: string; fileName: string }) {
  const [src, setSrc] = useState<string>("")

  useEffect(() => {
    // DEBUG#11 修复：filePath 快速切换时晚到的 import 回调可能写入过期 src（竞态）。
    // 加 cancelled 标志，保证只对当前 filePath 生效。
    let cancelled = false
    if (isTauri()) {
      import("@tauri-apps/api/core").then(({ convertFileSrc }) => {
        if (!cancelled) setSrc(convertFileSrc(filePath))
      }).catch((err) => { logger.warn("file-preview", "convertFileSrc video failed", { error: toErrorMessage(err) }) })
    } else {
      setSrc(filePath)
    }
    return () => { cancelled = true }
  }, [filePath])

  if (!src) return null
  return (
    <div className="flex h-full flex-col p-6">
      <div className="mb-4 text-xs text-muted-foreground">{filePath}</div>
      <div className="flex flex-1 items-center justify-center overflow-auto rounded-lg bg-black">
        <video
          src={src}
          controls
          className="max-h-full max-w-full"
        >
          <track kind="captions" label={fileName} />
        </video>
      </div>
    </div>
  )
}

function AudioPreview({ filePath, fileName }: { filePath: string; fileName: string }) {
  const [src, setSrc] = useState<string>("")

  useEffect(() => {
    // DEBUG#11 修复：filePath 快速切换时晚到的 import 回调可能写入过期 src（竞态）。
    // 加 cancelled 标志，保证只对当前 filePath 生效。
    let cancelled = false
    if (isTauri()) {
      import("@tauri-apps/api/core").then(({ convertFileSrc }) => {
        if (!cancelled) setSrc(convertFileSrc(filePath))
      }).catch((err) => { logger.warn("file-preview", "convertFileSrc audio failed", { error: toErrorMessage(err) }) })
    } else {
      setSrc(filePath)
    }
    return () => { cancelled = true }
  }, [filePath])

  if (!src) return null
  return (
    <div className="flex h-full flex-col items-center justify-center gap-4 p-6">
      <div className="text-xs text-muted-foreground">{filePath}</div>
      <Music className="h-16 w-16 text-muted-foreground" />
      <p className="text-sm font-medium">{fileName}</p>
      <audio src={src} controls className="w-full max-w-md">
        <track kind="captions" label={fileName} />
      </audio>
    </div>
  )
}

function CodePreview({ filePath, content }: { filePath: string; content: string }) {
  const lang = getCodeLanguage(filePath)
  return (
    <div className="h-full overflow-auto p-6">
      <div className="mb-2 flex items-center gap-2 text-xs text-muted-foreground">
        <span>{filePath}</span>
        <span className="rounded bg-muted px-1.5 py-0.5 text-xs uppercase">{lang}</span>
      </div>
      <pre className="whitespace-pre-wrap rounded-lg bg-muted/30 p-4 font-mono text-sm">
        {content}
      </pre>
    </div>
  )
}

function TextPreview({ filePath, content, label }: { filePath: string; content: string; label: string }) {
  const projectPath = useWikiStore((s) => s.project?.path ?? null)
  const pendingScrollImageSrc = useWikiStore((s) => s.pendingScrollImageSrc)
  const setPendingScrollImageSrc = useWikiStore((s) => s.setPendingScrollImageSrc)
  const scrollRootRef = useRef<HTMLDivElement | null>(null)

  const { frontmatter, body } = useMemo(() => parseFrontmatter(content), [content])
  const renderLanguage = useMemo(() => detectLanguage(body), [body])
  const direction = getTextDirection(renderLanguage)
  const htmlLang = getHtmlLang(renderLanguage)

  useEffect(() => {
    if (!pendingScrollImageSrc) return
    const root = scrollRootRef.current
    /* v8 ignore next -- the mounted preview always owns its scroll root. */
    if (!root) return
    const escapedSrc = pendingScrollImageSrc
      .replace(/\\/g, "\\\\")
      .replace(/"/g, '\\"')
    const target = root.querySelector<HTMLImageElement>(
      `img[data-mdsrc="${escapedSrc}"]`,
    )
    if (!target) {
      setPendingScrollImageSrc(null)
      return
    }
    target.scrollIntoView({ behavior: "auto", block: "center" })
    if (!target.complete) {
      const onLoad = () => {
        target.scrollIntoView({ behavior: preferredScrollBehavior(), block: "center" })
        target.removeEventListener("load", onLoad)
      }
      target.addEventListener("load", onLoad)
    }
    target.classList.add("ring-2", "ring-primary", "ring-offset-2")
    const tHighlight = setTimeout(() => {
      target.classList.remove("ring-2", "ring-primary", "ring-offset-2")
    }, 1800)
    setPendingScrollImageSrc(null)
    return () => clearTimeout(tHighlight)
  }, [pendingScrollImageSrc, content, setPendingScrollImageSrc])

  return (
    <div ref={scrollRootRef} className="h-full overflow-auto p-6">
      <div className="mb-2 flex items-center gap-2 text-xs text-muted-foreground">
        <span>{filePath}</span>
        <span className="rounded bg-muted px-1.5 py-0.5 text-xs uppercase">{label}</span>
      </div>
      {frontmatter && <FrontmatterPanel data={frontmatter} />}
      <div
        className="prose prose-sm max-w-none dark:prose-invert"
        dir={direction}
        lang={htmlLang}
        style={{ textAlign: "start" }}
      >
        <ReactMarkdown
          remarkPlugins={sharedRemarkPlugins}
          rehypePlugins={sharedRehypePlugins}
          components={{
            a: ({ href, children, ...props }) => {
              /* v8 ignore next -- ReactMarkdown supplies link href values as strings. */
              const h = typeof href === "string" ? href.trim() : ""
              const isFragment = h.startsWith("#")
              const safeExternal = !isFragment && isSafeExternalUrl(h)
              return (
                <a
                  href={isFragment || safeExternal ? h : undefined}
                  target={safeExternal ? "_blank" : undefined}
                  rel={safeExternal ? "noopener noreferrer" : undefined}
                  onClick={(e) => {
                    if (isFragment) return
                    e.preventDefault()
                    if (safeExternal) {
                      void openExternalUrl(h).catch((err) => {
                        logger.warn("file-preview", "failed to open external URL", {
                          error: toErrorMessage(err),
                        })
                      })
                    }
                  }}
                  {...props}
                >
                  {children}
                </a>
              )
            },
            img: ({ src, alt, ...props }) => {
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
                  className="max-w-full rounded border border-border/40 transition-opacity"
                  loading="lazy"
                  {...props}
                />
              )
            },
            table: ({ children, ...props }) => (
              <div className="my-2 overflow-x-auto rounded border border-border">
                <table className="w-full border-collapse text-xs" {...props}>{children}</table>
              </div>
            ),
            thead: ({ children, ...props }) => (
              <thead className="bg-muted" {...props}>{children}</thead>
            ),
            th: ({ children, ...props }) => (
              <th className="border border-border/80 px-3 py-1.5 text-start font-semibold bg-muted" {...props}>{children}</th>
            ),
            td: ({ children, ...props }) => (
              <td className="border border-border/60 px-3 py-1.5" {...props}>{children}</td>
            ),
            pre: ({ children, ...props }) => (
              <pre dir="ltr" style={{ textAlign: "left" }} {...props}>{children}</pre>
            ),
            code: ({ className, children, ...props }) => {
              const lang = className?.replace("language-", "")
              const codeText = String(children).replace(/\n$/, "")
              if (lang === "mermaid") return <MermaidDiagram code={codeText} />
              return <code dir="ltr" className={className} {...props}>{children}</code>
            },
          }}
        >
          {body}
        </ReactMarkdown>
      </div>
    </div>
  )
}

function BinaryPlaceholder({
  filePath,
  fileName,
  category,
}: {
  filePath: string
  fileName: string
  category: FileCategory
}) {
  const { t } = useTranslation()
  const iconMap: Record<string, typeof FileText> = {
    document: FileSpreadsheet,
    unknown: FileQuestion,
    image: ImageIcon,
    video: Film,
  }
  const Icon = iconMap[category] ?? FileQuestion

  return (
    <div className="flex h-full flex-col items-center justify-center gap-4 p-6 text-center">
      <Icon className="h-16 w-16 text-muted-foreground" />
      <div>
        <p className="text-sm font-medium">{fileName}</p>
        <p className="mt-1 text-xs text-muted-foreground">{filePath}</p>
      </div>
      <p className="text-sm text-muted-foreground">
        {t("preview.unsupportedFileType")}
      </p>
    </div>
  )
}
