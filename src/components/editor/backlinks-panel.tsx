// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 双向链接面板（反向链接 Backlinks + 出站链接 Outlinks）。
 *
 * 支持两种密度形态：
 * - `inline`：嵌入 Wiki / 设定页底部，带折叠开关；
 * - `drawer`：嵌入专注写作上下文抽屉或写作台侧坞，常驻展开并紧凑呈现。
 */

import { useEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { ArrowDownLeft, ArrowUpRight, ChevronDown, ChevronRight, Link2 } from "lucide-react"
import { findRelatedWikiPages } from "@/commands/fs"
import { useWikiStore } from "@/stores/wiki-store"
import { loadBacklinksForPage, type PageBacklinksResult } from "@/lib/wikilink-index"
import { logger, toErrorMessage } from "@/lib/utils"

export interface BacklinksPanelProps {
  readonly projectPath: string
  readonly filePath: string | null
  readonly variant?: "inline" | "drawer"
  readonly defaultExpanded?: boolean
  readonly onNavigate?: (path: string) => void
}

const BACKLINKS_REFRESH_DEBOUNCE_MS = 300

function extractPageStem(filePath: string): string {
  const normalized = filePath.replace(/\\/g, "/")
  const name = normalized.slice(normalized.lastIndexOf("/") + 1)
  return name.replace(/\.[^.]+$/, "")
}

function usePageBacklinks(projectPath: string, filePath: string | null, enabled: boolean) {
  // 折叠态不订阅 dataVersion，避免每次正文保存引发面板重渲染或图谱扫描。
  const dataVersion = useWikiStore((s) => (enabled ? (s?.dataVersion ?? 0) : 0))
  const [result, setResult] = useState<PageBacklinksResult | null>(null)
  const [relatedPages, setRelatedPages] = useState<string[]>([])
  const [loading, setLoading] = useState(false)
  const lastLoadedTargetRef = useRef<string | null>(null)

  useEffect(() => {
    const targetKey = projectPath && filePath ? `${projectPath}::${filePath}` : null
    if (!enabled || !targetKey || !projectPath || !filePath) {
      setLoading(false)
      if (!targetKey || lastLoadedTargetRef.current !== targetKey) {
        lastLoadedTargetRef.current = null
        setResult(null)
        setRelatedPages([])
      }
      return
    }
    let cancelled = false
    const isSameTargetRefresh = lastLoadedTargetRef.current === targetKey
    const runFetch = () => {
      lastLoadedTargetRef.current = targetKey
      setLoading(true)
      const stem = extractPageStem(filePath)
      const relatedPromise = stem
        ? Promise.resolve()
            .then(() => findRelatedWikiPages(projectPath, stem))
            .catch((err: unknown) => {
              logger.warn("BacklinksPanel", "failed to query related wiki pages", {
                stem,
                error: toErrorMessage(err),
              })
              return [] as string[]
            })
        : Promise.resolve([] as string[])
      void Promise.all([
        loadBacklinksForPage(projectPath, filePath, dataVersion).catch((err: unknown) => {
          logger.warn("BacklinksPanel", "failed to load backlinks", {
            filePath,
            error: toErrorMessage(err),
          })
          return { currentId: null, outLinks: [], inLinks: [] } as PageBacklinksResult
        }),
        relatedPromise,
      ])
        .then(([next, related]) => {
          if (cancelled) return
          setResult(next)
          const knownPaths = new Set([
            filePath,
            ...next.inLinks.map((item) => item.path),
            ...next.outLinks.map((item) => item.path),
          ])
          const deduped = (Array.isArray(related) ? related : []).filter(
            (p) => typeof p === "string" && p.length > 0 && !knownPaths.has(p),
          )
          setRelatedPages(deduped.slice(0, 8))
        })
        .finally(() => {
          if (!cancelled) setLoading(false)
        })
    }

    if (isSameTargetRefresh) {
      const timer = setTimeout(runFetch, BACKLINKS_REFRESH_DEBOUNCE_MS)
      return () => {
        cancelled = true
        clearTimeout(timer)
      }
    }

    runFetch()
    return () => {
      cancelled = true
    }
  }, [enabled, projectPath, filePath, dataVersion])

  return { result, relatedPages, loading }
}

function BacklinksBody({
  result,
  relatedPages,
  loading,
  onOpenPath,
}: {
  readonly result: PageBacklinksResult | null
  readonly relatedPages: readonly string[]
  readonly loading: boolean
  readonly onOpenPath: (path: string) => void
}) {
  const { t } = useTranslation()
  if (loading) {
    return (
      <p className="py-2 text-xs text-muted-foreground">
        {t("common.loading")}
      </p>
    )
  }

  const inLinks = result?.inLinks ?? []
  const outLinks = result?.outLinks ?? []
  if (inLinks.length === 0 && outLinks.length === 0 && relatedPages.length === 0) {
    return (
      <p data-testid="backlinks-empty" className="py-2 text-xs leading-relaxed text-muted-foreground">
        {t("editor.wikilink.backlinksEmpty")}
      </p>
    )
  }

  return (
    <div className="space-y-3">
      {inLinks.length > 0 ? (
        <div className="space-y-1.5" data-testid="backlinks-incoming-section">
          <div className="flex items-center gap-1.5 text-[0.6875rem] font-medium text-muted-foreground">
            <ArrowDownLeft className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
            <span>{t("editor.wikilink.incomingHeading")}</span>
            <span className="tabular-nums">({inLinks.length})</span>
          </div>
          <ul className="space-y-1.5">
            {inLinks.map((item) => (
              <li key={`in-${item.path}`}>
                <button
                  type="button"
                  data-testid={`backlink-in-${item.id}`}
                  onClick={() => onOpenPath(item.path)}
                  className="group w-full rounded-lg border border-border/70 bg-background/70 px-2.5 py-2 text-left transition-colors hover:border-primary/45 hover:bg-accent/55 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-xs font-medium text-foreground group-hover:text-primary">
                      {item.title}
                    </span>
                    <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[0.625rem] text-muted-foreground">
                      {item.type}
                    </span>
                  </div>
                  {item.snippet ? (
                    <p className="mt-1 line-clamp-2 text-[0.6875rem] leading-relaxed text-muted-foreground">
                      {item.snippet}
                    </p>
                  ) : null}
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {outLinks.length > 0 ? (
        <div className="space-y-1.5" data-testid="backlinks-outgoing-section">
          <div className="flex items-center gap-1.5 text-[0.6875rem] font-medium text-muted-foreground">
            <ArrowUpRight className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
            <span>{t("editor.wikilink.outgoingHeading")}</span>
            <span className="tabular-nums">({outLinks.length})</span>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {outLinks.map((item) => (
              <button
                key={`out-${item.path}`}
                type="button"
                data-testid={`backlink-out-${item.id}`}
                onClick={() => onOpenPath(item.path)}
                className="inline-flex items-center gap-1 rounded-full border border-border/75 bg-background/80 px-2.5 py-1 text-xs text-foreground transition-colors hover:border-primary/50 hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span className="max-w-[11rem] truncate">{item.title}</span>
                <ArrowUpRight className="h-3 w-3 shrink-0 text-muted-foreground" aria-hidden="true" />
              </button>
            ))}
          </div>
        </div>
      ) : null}
      {relatedPages.length > 0 ? (
        <div className="space-y-1.5" data-testid="backlinks-related-section">
          <div className="flex items-center gap-1.5 text-[0.6875rem] font-medium text-muted-foreground">
            <Link2 className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
            <span>{t("editor.wikilink.relatedHeading")}</span>
            <span className="tabular-nums">({relatedPages.length})</span>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {relatedPages.map((relPath) => (
              <button
                key={`rel-${relPath}`}
                type="button"
                data-testid={`backlink-related-${extractPageStem(relPath)}`}
                onClick={() => onOpenPath(relPath)}
                className="inline-flex items-center gap-1 rounded-full border border-border/75 bg-background/80 px-2.5 py-1 text-xs text-foreground transition-colors hover:border-primary/50 hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span className="max-w-[11rem] truncate">{extractPageStem(relPath)}</span>
              </button>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  )
}

export function BacklinksPanel({
  projectPath,
  filePath,
  variant = "inline",
  defaultExpanded,
  onNavigate,
}: BacklinksPanelProps) {
  const { t } = useTranslation()
  const setSelectedFile = useWikiStore((s) => s?.setSelectedFile)
  const setActiveView = useWikiStore((s) => s?.setActiveView)
  const [expanded, setExpanded] = useState(defaultExpanded ?? variant !== "inline")
  const isExpanded = variant === "drawer" || expanded
  const { result, relatedPages, loading } = usePageBacklinks(projectPath, filePath, isExpanded)

  const handleOpenPath = (targetPath: string) => {
    if (onNavigate) {
      onNavigate(targetPath)
      return
    }
    setSelectedFile?.(targetPath)
    setActiveView?.("wiki")
  }

  if (!projectPath || !filePath) {
    if (variant === "inline") return null
    return (
      <div data-testid="backlinks-panel-drawer" className="py-4 text-center text-xs text-muted-foreground">
        {t("editor.wikilink.selectPageFirst")}
      </div>
    )
  }

  const inCount = result?.inLinks.length ?? 0
  const outCount = result?.outLinks.length ?? 0

  if (variant === "drawer") {
    return (
      <section
        aria-label={t("editor.wikilink.panelTitle")}
        data-testid="backlinks-panel-drawer"
        className="space-y-3"
      >
        <div className="flex items-center justify-between border-b border-border/65 pb-2">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
            <Link2 className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
            <span>{t("editor.wikilink.panelTitle")}</span>
          </div>
          <span className="text-[0.6875rem] tabular-nums text-muted-foreground">
            {t("editor.wikilink.countSummary", { incoming: inCount, outgoing: outCount })}
          </span>
        </div>
        <BacklinksBody result={result} relatedPages={relatedPages} loading={loading} onOpenPath={handleOpenPath} />
      </section>
    )
  }

  return (
    <section
      aria-label={t("editor.wikilink.panelTitle")}
      data-testid="backlinks-panel-inline"
      className="not-prose mt-6 rounded-xl border border-border/70 bg-muted/20 px-4 py-3"
    >
      <button
        type="button"
        data-testid="backlinks-panel-toggle"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
        className="flex w-full items-center justify-between gap-2 text-left text-xs font-semibold text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span className="inline-flex items-center gap-1.5">
          {expanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
          <Link2 className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
          <span>{t("editor.wikilink.panelTitle")}</span>
        </span>
        <span className="text-[0.6875rem] font-normal tabular-nums text-muted-foreground">
          {result
            ? t("editor.wikilink.countSummary", { incoming: inCount, outgoing: outCount })
            : t("editor.wikilink.expandHint")}
        </span>
      </button>
      {expanded ? (
        <div className="mt-3 border-t border-border/60 pt-3">
          <BacklinksBody result={result} relatedPages={relatedPages} loading={loading} onOpenPath={handleOpenPath} />
        </div>
      ) : null}
    </section>
  )
}
