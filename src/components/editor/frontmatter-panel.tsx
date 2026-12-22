import { useMemo } from "react"
import { useTranslation } from "react-i18next"
import {
  FileText as FileTextIcon,
  FileSpreadsheet,
  FileJson,
  FileCode,
  FileImage,
  Film,
  Music,
  File as FileIcon,
  ArrowUpRight,
  AlertTriangle,
  Layers,
  Calendar,
  Tag as TagIcon,
} from "lucide-react"
import type { FrontmatterValue } from "@/lib/frontmatter"
import { getWikiTypeStyle } from "@/lib/wiki-type-style"
import {
  resolveRelatedSlug,
  resolveSourceName,
  unwrapWikilink,
} from "@/lib/wiki-page-resolver"
import { useWikiStore } from "@/stores/wiki-store"
import { normalizePath } from "@/lib/path-utils"

interface FrontmatterPanelProps {
  data: Record<string, FrontmatterValue>
}

const TOP_LEVEL_KEYS = new Set([
  "title",
  "type",
  "tags",
  "created",
  "description",
  "sources",
  "related",
  "origin",
  "chapter_number",
  "chapter_status",
  "outline_type",
])

export function FrontmatterPanel({ data }: FrontmatterPanelProps) {
  const { t } = useTranslation()
  const project = useWikiStore((s) => s.project)
  const fileTree = useWikiStore((s) => s.fileTree)
  const setSelectedFile = useWikiStore((s) => s.setSelectedFile)

  const title = stringValue(data.title)
  const type = stringValue(data.type)
  const created = stringValue(data.created)
  const description = stringValue(data.description)
  const origin = stringValue(data.origin)
  const tags = arrayValue(data.tags)
  const sources = arrayValue(data.sources)
  const related = arrayValue(data.related)

  const extras = useMemo(
    () =>
      Object.entries(data).filter(([k, v]) => {
        if (TOP_LEVEL_KEYS.has(k)) return false
        if (Array.isArray(v) && v.length === 0) return false
        if (v === "") return false
        return true
      }),
    [data],
  )

  const projectPath = project ? normalizePath(project.path) : null
  const wikiRoot = projectPath ? `${projectPath}/wiki` : null
  const sourcesRoot = projectPath ? `${projectPath}/raw/sources` : null

  const typeStyle = getWikiTypeStyle(type)
  const TypeIcon = typeStyle.icon

  const hasIdentity = title || type || tags.length > 0 || created
  const hasRelations = sources.length > 0 || related.length > 0
  const hasContent =
    hasIdentity || description || origin || hasRelations || extras.length > 0
  if (!hasContent) return null

  function handleNavigate(path: string | null) {
    /* v8 ignore next -- defensive guard: wikilink without resolved path */
    if (!path) return
    setSelectedFile(path)
  }

  return (
    <div className="not-prose mb-5 overflow-hidden rounded-xl border border-border/60 bg-gradient-to-br from-muted/40 to-muted/10 elevation-1">
      {/* Identity strip ─────────────────────────────────────────── */}
      <div className="flex items-start gap-3 px-4 pt-4">
        <div
          className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg ${typeStyle.chipClass}`}
          title={typeStyle.label}
        >
          <TypeIcon className="h-5 w-5" />
        </div>
        <div className="min-w-0 flex-1">
          {title && (
            <div className="truncate text-base font-semibold leading-tight text-foreground">
              {title}
            </div>
          )}
          <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs">
            {type && (
              <span
                className={`rounded px-1.5 py-0.5 font-medium uppercase tracking-wide ${typeStyle.chipClass}`}
              >
                {typeStyle.label}
              </span>
            )}
            {created && (
              <span className="inline-flex items-center gap-1 text-muted-foreground">
                <Calendar className="h-3 w-3" />
                {created}
              </span>
            )}
            {tags.map((tag) => (
              <span
                key={tag}
                className="inline-flex items-center gap-0.5 rounded bg-muted px-1.5 py-0.5 text-muted-foreground"
              >
                <TagIcon className="h-3 w-3" />
                {tag}
              </span>
            ))}
          </div>
        </div>
      </div>

      {description && (
        <div className="px-4 pt-2 text-sm italic leading-relaxed text-muted-foreground">
          {description}
        </div>
      )}

      {origin && (
        <div className="mx-4 mt-3 rounded-md border border-border/70 bg-muted/40 px-3 py-1.5 text-xs text-foreground">
          <span className="font-medium text-muted-foreground">{t("components.editor.frontmatterPanel.originPrefix")}</span>
          {origin}
        </div>
      )}

      {/* Sources card row ───────────────────────────────────────── */}
      {sources.length > 0 && (
        <div className="px-4 pt-4">
          <div className="mb-2 flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
            <Layers className="h-3.5 w-3.5" />
            {t("components.editor.frontmatterPanel.sourcesHeading")}
            <span className="text-muted-foreground">({sources.length})</span>
          </div>
          <div className="flex flex-wrap gap-2">
            {sources.map((source) => {
              const { slug, label } = unwrapWikilink(source)
              const path = sourcesRoot
                ? resolveSourceName(fileTree, slug, sourcesRoot)
                : null
              return (
                <SourceCard
                  key={source}
                  name={label}
                  resolved={!!path}
                  onClick={() => handleNavigate(path)}
                />
              )
            })}
          </div>
        </div>
      )}

      {/* Related chips ──────────────────────────────────────────── */}
      {related.length > 0 && (
        <div className="px-4 pt-4">
          <div className="mb-2 flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
            <ArrowUpRight className="h-3.5 w-3.5" />
            {t("components.editor.frontmatterPanel.relatedHeading")}
            <span className="text-muted-foreground">({related.length})</span>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {related.map((entry) => {
              const { slug, label } = unwrapWikilink(entry)
              const path = wikiRoot
                ? resolveRelatedSlug(fileTree, slug, wikiRoot)
                : null
              return (
                <RelatedChip
                  key={entry}
                  slug={label}
                  resolved={!!path}
                  onClick={() => handleNavigate(path)}
                />
              )
            })}
          </div>
        </div>
      )}

      {/* Extras (any other key/values we didn't surface above) ──── */}
      {extras.length > 0 && (
        <div className="mx-4 mt-4 rounded border border-border/40 bg-background/50 px-3 py-2 text-xs">
          <div className="mb-1 font-medium text-muted-foreground">{t("wiki.more")}</div>
          <div className="space-y-0.5">
            {extras.map(([k, v]) => (
              <div key={k} className="flex gap-2">
                <span className="shrink-0 font-mono text-muted-foreground">
                  {k}:
                </span>
                <span className="text-foreground">
                  {Array.isArray(v) ? v.join(", ") : v}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Bottom padding — done via wrapper not last child to keep
          per-section spacing consistent regardless of which sections
          are present. */}
      <div className="h-4" />
    </div>
  )
}

function SourceCard({
  name,
  resolved,
  onClick,
}: {
  name: string
  resolved: boolean
  onClick: () => void
}) {
  const { t } = useTranslation()
  const Icon = iconForSource(name)
  const label = resolved
    ? t("components.editor.frontmatterPanel.openTarget", { name })
    : t("components.editor.frontmatterPanel.sourceNotFound", { name })
  return (
    <button
      type="button"
      onClick={resolved ? onClick : undefined}
      title={label}
      aria-label={label}
      className={`group flex min-w-0 max-w-[200px] items-center gap-2 rounded-md border px-2.5 py-1.5 text-left text-xs transition-colors ${
        resolved
          ? "border-border/60 bg-background hover:border-primary/40 hover:bg-primary/5 cursor-pointer"
          : "border-dashed border-border/50 bg-muted/20 text-muted-foreground cursor-default"
      }`}
    >
      <Icon className={`h-4 w-4 shrink-0 ${resolved ? "text-foreground" : "text-muted-foreground"}`} />
      <span className="min-w-0 truncate">{name}</span>
      {!resolved && <AlertTriangle className="h-3 w-3 shrink-0 text-warning/70" />}
    </button>
  )
}

function RelatedChip({
  slug,
  resolved,
  onClick,
}: {
  slug: string
  resolved: boolean
  onClick: () => void
}) {
  const { t } = useTranslation()
  const label = resolved
    ? t("components.editor.frontmatterPanel.openTarget", { name: slug })
    : t("components.editor.frontmatterPanel.relatedNotFound", { slug })
  return (
    <button
      type="button"
      onClick={resolved ? onClick : undefined}
      title={label}
      aria-label={label}
      className={`group inline-flex min-w-0 max-w-[260px] items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs transition-colors ${
        resolved
          ? "border-border/60 bg-background hover:border-primary/50 hover:bg-primary/10 cursor-pointer"
          : "border-dashed border-border/50 bg-muted/20 text-muted-foreground cursor-default"
      }`}
    >
      <span className="min-w-0 truncate">{slug}</span>
      {resolved ? (
        <ArrowUpRight className="h-3 w-3 shrink-0 opacity-60 group-hover:opacity-100" />
      ) : (
        <AlertTriangle className="h-3 w-3 shrink-0 text-warning/70" />
      )}
    </button>
  )
}

const SOURCE_EXTENSION_ICONS: Record<string, typeof FileIcon> = {
  pdf: FileTextIcon,
  xlsx: FileSpreadsheet,
  xls: FileSpreadsheet,
  csv: FileSpreadsheet,
  tsv: FileSpreadsheet,
  ods: FileSpreadsheet,
  json: FileJson,
  jsonl: FileJson,
  yaml: FileJson,
  yml: FileJson,
  ndjson: FileJson,
  py: FileCode,
  js: FileCode,
  ts: FileCode,
  tsx: FileCode,
  jsx: FileCode,
  rs: FileCode,
  go: FileCode,
  java: FileCode,
  c: FileCode,
  cpp: FileCode,
  rb: FileCode,
  php: FileCode,
  png: FileImage,
  jpg: FileImage,
  jpeg: FileImage,
  gif: FileImage,
  webp: FileImage,
  bmp: FileImage,
  svg: FileImage,
  mp4: Film,
  webm: Film,
  mov: Film,
  avi: Film,
  mkv: Film,
  mp3: Music,
  wav: Music,
  ogg: Music,
  flac: Music,
  m4a: Music,
  md: FileTextIcon,
  mdx: FileTextIcon,
  txt: FileTextIcon,
  rtf: FileTextIcon,
  html: FileTextIcon,
  htm: FileTextIcon,
  xml: FileTextIcon,
  docx: FileTextIcon,
  doc: FileTextIcon,
  pptx: FileTextIcon,
  ppt: FileTextIcon,
}

function iconForSource(name: string) {
  const ext = name.split(".").pop()?.toLowerCase() ?? ""
  return SOURCE_EXTENSION_ICONS[ext] ?? FileIcon
}

function stringValue(v: FrontmatterValue | undefined): string | null {
  return typeof v === "string" && v.trim() !== "" ? v : null
}

function arrayValue(v: FrontmatterValue | undefined): string[] {
  if (!Array.isArray(v)) return []
  return v.filter((x): x is string => typeof x === "string" && x.trim() !== "")
}
