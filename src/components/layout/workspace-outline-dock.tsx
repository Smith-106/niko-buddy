// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { useEffect, useMemo, useState } from "react"
import { useTranslation } from "react-i18next"
import { BookOpen, ExternalLink, FileText, X } from "lucide-react"
import { readFile } from "@/commands/fs"
import { parseFrontmatter } from "@/lib/frontmatter"
import { getFileName, normalizePath } from "@/lib/path-utils"
import { useWikiStore } from "@/stores/wiki-store"
import type { FileNode } from "@/types/wiki"
import { logger, toErrorMessage } from "@/lib/utils"
import { WikiReader } from "@/components/editor/wiki-reader"
import { isOutlinePath } from "./preview-panel-helpers"

interface OutlineEntry {
  path: string
  name: string
}

function collectOutlineFiles(nodes: FileNode[]): OutlineEntry[] {
  const out: OutlineEntry[] = []
  const walk = (list: FileNode[]) => {
    for (const node of list) {
      if (node.is_dir && node.children) {
        walk(node.children)
      } else if (!node.is_dir && node.path.toLowerCase().endsWith(".md") && isOutlinePath(node.path)) {
        out.push({ path: node.path, name: node.name || getFileName(node.path) })
      }
    }
  }
  walk(nodes)
  return out.sort((a, b) => a.name.localeCompare(b.name, "zh-CN"))
}

export interface WorkspaceOutlineDockProps {
  onOpenSourcesView: () => void
  onClose: () => void
}

/**
 * 轻量只读大纲速查侧柜（H-09）：
 * 不挂载第二个绑定全局 selectedFile 的 PreviewPanel，避免与主编辑区互相覆盖或抢焦点。
 */
export function WorkspaceOutlineDock({ onOpenSourcesView, onClose }: WorkspaceOutlineDockProps) {
  const { t } = useTranslation()
  const fileTree = useWikiStore((s) => s.fileTree ?? [])
  const outlineFiles = useMemo(() => collectOutlineFiles(fileTree), [fileTree])
  const [activePath, setActivePath] = useState<string | null>(() => outlineFiles[0]?.path ?? null)
  const [content, setContent] = useState<string>("")
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (outlineFiles.length === 0) {
      setActivePath(null)
      return
    }
    setActivePath((curr) => (curr && outlineFiles.some((f) => normalizePath(f.path) === normalizePath(curr)) ? curr : outlineFiles[0]!.path))
  }, [outlineFiles])

  useEffect(() => {
    if (!activePath) {
      setContent("")
      setError(null)
      return
    }
    let cancelled = false
    setLoading(true)
    setError(null)
    void readFile(activePath).then(
      (raw) => {
        if (!cancelled) {
          setContent(parseFrontmatter(raw).body)
          setLoading(false)
        }
      },
      (err) => {
        logger.warn("workspace-outline-dock", "readFile failed", { error: toErrorMessage(err) })
        if (!cancelled) {
          setContent("")
          setError(t("workspace.outlineDock.loadFailed"))
          setLoading(false)
        }
      },
    )
    return () => {
      cancelled = true
    }
  }, [activePath, t])

  return (
    <div data-testid="workspace-outline-dock" className="flex h-full min-h-0 flex-col bg-background">
      <div className="flex shrink-0 items-center justify-between gap-2 border-b px-3 py-2">
        <div className="flex min-w-0 items-center gap-1.5 text-xs font-semibold text-foreground">
          <BookOpen className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
          <span className="truncate">{t("workspace.outlineDock.title")}</span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            data-testid="workspace-outline-open-full"
            onClick={onOpenSourcesView}
            className="inline-flex items-center gap-1 rounded border border-border px-2 py-0.5 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            title={t("workspace.outlineDock.openFull")}
          >
            <ExternalLink className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span>{t("workspace.outlineDock.openFullShort")}</span>
          </button>
          <button
            type="button"
            onClick={onClose}
            aria-label={t("common.close")}
            className="inline-flex h-6 w-6 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            <X className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          </button>
        </div>
      </div>

      {outlineFiles.length === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 p-4 text-center text-xs text-muted-foreground">
          <FileText className="h-6 w-6 opacity-50" aria-hidden="true" />
          <p>{t("workspace.outlineDock.empty")}</p>
          <button
            type="button"
            onClick={onOpenSourcesView}
            className="rounded-md border border-primary/40 bg-primary/10 px-3 py-1 text-xs font-medium text-primary transition-colors hover:bg-primary/20"
          >
            {t("workspace.outlineDock.goCreate")}
          </button>
        </div>
      ) : (
        <>
          {outlineFiles.length > 1 ? (
            <div className="flex shrink-0 flex-wrap gap-1 border-b bg-muted/20 px-2 py-1.5">
              {outlineFiles.map((file) => {
                const selected = activePath !== null && normalizePath(file.path) === normalizePath(activePath)
                return (
                  <button
                    key={file.path}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => setActivePath(file.path)}
                    className={`max-w-full truncate rounded px-2 py-0.5 text-xs transition-colors ${
                      selected
                        ? "bg-accent font-medium text-foreground"
                        : "text-muted-foreground hover:bg-accent/60 hover:text-foreground"
                    }`}
                  >
                    {file.name.replace(/\.md$/i, "")}
                  </button>
                )
              })}
            </div>
          ) : null}
          <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3 text-xs subtle-scroll">
            {loading ? (
              <div className="text-muted-foreground">{t("common.loading")}</div>
            ) : error ? (
              <p role="alert" className="text-destructive">{error}</p>
            ) : (
              <WikiReader body={content} />
            )}
          </div>
        </>
      )}
    </div>
  )
}
