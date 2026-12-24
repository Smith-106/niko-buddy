// SPDX-License-Identifier: GPL-3.0-only
import { useEffect, useMemo, useState } from "react"
import { useTranslation } from "react-i18next"
import { AlertTriangle, BookOpen, Search, X } from "lucide-react"
import { readFile } from "@/commands/fs"
import { parseFrontmatter } from "@/lib/frontmatter"
import { normalizePath } from "@/lib/path-utils"
import { toErrorMessage } from "@/lib/utils"
import { useWikiStore } from "@/stores/wiki-store"
import type { FileNode } from "@/types/wiki"
import { WikiReader } from "./wiki-reader"

interface ReferenceDocOption {
  path: string
  label: string
  name: string
}

function collectMarkdownReferenceDocs(
  nodes: readonly FileNode[] | null | undefined,
  projectPath: string,
): ReferenceDocOption[] {
  if (!Array.isArray(nodes) || nodes.length === 0) return []
  const normalizedProject = projectPath ? `${normalizePath(projectPath)}/` : ""
  const docs: ReferenceDocOption[] = []

  const walk = (items: readonly FileNode[]) => {
    for (const node of items) {
      if (node.is_dir) {
        if (node.name === ".novel" || node.name === ".git" || node.name === "node_modules") continue
        if (node.children) walk(node.children)
        continue
      }
      if (!node.name.toLowerCase().endsWith(".md")) continue
      const norm = normalizePath(node.path)
      const label = normalizedProject && norm.startsWith(normalizedProject)
        ? norm.slice(normalizedProject.length)
        : node.name
      docs.push({ path: node.path, label, name: node.name })
    }
  }

  walk(nodes)
  return docs.sort((a, b) => a.label.localeCompare(b.label, "zh-CN"))
}

function SplitReferenceHeader({
  filterText,
  onFilterChange,
  selectedRefPath,
  onSelectRefPath,
  filteredDocs,
  onClose,
}: {
  filterText: string
  onFilterChange: (next: string) => void
  selectedRefPath: string
  onSelectRefPath: (next: string) => void
  filteredDocs: ReferenceDocOption[]
  onClose: () => void
}) {
  const { t } = useTranslation()
  return (
    <div className="flex flex-col gap-1.5 border-b border-border bg-background/80 px-3 py-2">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5 text-xs font-medium text-foreground">
          <BookOpen className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="truncate">
            {t("editor.splitReference.toggleLabel", { defaultValue: "分屏对照" })}
          </span>
          <span className="shrink-0 rounded-full border border-border/70 bg-muted/60 px-1.5 py-0.5 text-[10px] font-normal text-muted-foreground">
            {t("editor.splitReference.readOnlyBadge", { defaultValue: "只读" })}
          </span>
        </div>
        <button
          type="button"
          data-testid="split-reference-close-btn"
          aria-label={t("editor.splitReference.close", { defaultValue: "关闭分屏对照" })}
          title={t("editor.splitReference.close", { defaultValue: "关闭分屏对照" })}
          onClick={onClose}
          className="shrink-0 rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <X className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </div>

      <div className="flex items-center gap-1.5">
        <div className="relative flex min-w-0 flex-1 items-center">
          <Search
            className="pointer-events-none absolute left-2 h-3 w-3 text-muted-foreground"
            aria-hidden="true"
          />
          <input
            type="text"
            data-testid="split-reference-filter-input"
            value={filterText}
            onChange={(e) => onFilterChange(e.target.value)}
            placeholder={t("editor.splitReference.filterPlaceholder", { defaultValue: "筛选文档名…" })}
            aria-label={t("editor.splitReference.filterPlaceholder", { defaultValue: "筛选文档名…" })}
            className="w-full rounded border border-input bg-background py-1 pl-6 pr-2 text-xs text-foreground outline-none focus-visible:ring-1 focus-visible:ring-ring"
          />
        </div>
        <select
          data-testid="split-reference-select"
          aria-label={t("editor.splitReference.selectAria", { defaultValue: "选择对照文档" })}
          value={selectedRefPath}
          onChange={(e) => onSelectRefPath(e.target.value)}
          disabled={filteredDocs.length === 0}
          className="max-w-[60%] min-w-0 flex-1 truncate rounded border border-input bg-background px-2 py-1 text-xs text-foreground outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50"
        >
          {filteredDocs.length === 0 ? (
            <option value="">
              {t("editor.splitReference.noDocs", { defaultValue: "当前工作区暂无可对照的 Markdown 文档" })}
            </option>
          ) : (
            filteredDocs.map((doc) => (
              <option key={doc.path} value={doc.path}>
                {doc.label}
              </option>
            ))
          )}
        </select>
      </div>
    </div>
  )
}

export interface EditorSplitReferencePaneProps {
  currentFilePath?: string | null
  onClose: () => void
}

export function EditorSplitReferencePane({
  currentFilePath,
  onClose,
}: EditorSplitReferencePaneProps) {
  const { t } = useTranslation()
  const fileTree = useWikiStore((s) => s?.fileTree)
  const projectPath = useWikiStore((s) => s?.project?.path ?? "")
  const [filterText, setFilterText] = useState("")
  const [selectedRefPath, setSelectedRefPath] = useState<string>("")
  const [loading, setLoading] = useState(false)
  const [rawContent, setRawContent] = useState<string>("")
  const [readError, setReadError] = useState<string | null>(null)

  const allDocs = useMemo(
    () => collectMarkdownReferenceDocs(fileTree, projectPath),
    [fileTree, projectPath],
  )

  const filteredDocs = useMemo(() => {
    const q = filterText.trim().toLowerCase()
    if (!q) return allDocs
    return allDocs.filter(
      (doc) => doc.label.toLowerCase().includes(q) || doc.name.toLowerCase().includes(q),
    )
  }, [allDocs, filterText])

  // 初次打开时自动选择一篇非当前编辑文件的参考文档，减少点击成本
  useEffect(() => {
    if (selectedRefPath && allDocs.some((d) => d.path === selectedRefPath)) return
    if (allDocs.length === 0) {
      setSelectedRefPath("")
      return
    }
    const normalizedCurrent = currentFilePath ? normalizePath(currentFilePath) : ""
    const preferred =
      allDocs.find((d) => normalizePath(d.path) !== normalizedCurrent) ?? allDocs[0]
    setSelectedRefPath(preferred?.path ?? "")
  }, [allDocs, currentFilePath, selectedRefPath])

  useEffect(() => {
    if (!selectedRefPath) {
      setRawContent("")
      setReadError(null)
      setLoading(false)
      return
    }
    let cancelled = false
    setLoading(true)
    setReadError(null)
    void readFile(selectedRefPath)
      .then((content) => {
        if (cancelled) return
        setRawContent(content)
        setLoading(false)
      })
      .catch((err: unknown) => {
        const detail = toErrorMessage(err)
        console.warn("[editor-split-reference] failed to read reference file:", selectedRefPath, detail)
        if (cancelled) return
        setRawContent("")
        setReadError(detail)
        setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [selectedRefPath])

  const parsedBody = useMemo(() => parseFrontmatter(rawContent).body, [rawContent])

  return (
    <aside
      data-testid="editor-split-reference-pane"
      aria-label={t("editor.splitReference.paneAria", { defaultValue: "只读分屏对照视图" })}
      className="flex h-full min-h-0 flex-col bg-muted/15"
    >
      <SplitReferenceHeader
        filterText={filterText}
        onFilterChange={setFilterText}
        selectedRefPath={selectedRefPath}
        onSelectRefPath={setSelectedRefPath}
        filteredDocs={filteredDocs}
        onClose={onClose}
      />

      <div className="subtle-scroll min-h-0 flex-1 overflow-auto px-5 py-4">
        {loading ? (
          <div data-testid="split-reference-loading" className="py-8 text-center text-xs text-muted-foreground">
            {t("editor.splitReference.loading", { defaultValue: "正在加载对照文档…" })}
          </div>
        ) : readError ? (
          <div
            role="alert"
            data-testid="split-reference-error"
            className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2.5 text-xs text-destructive"
          >
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>
              {t("editor.splitReference.readError", {
                defaultValue: "无法读取对照文档：{{detail}}",
                detail: readError,
              })}
            </span>
          </div>
        ) : !selectedRefPath ? (
          <div data-testid="split-reference-empty" className="py-8 text-center text-xs text-muted-foreground">
            {t("editor.splitReference.emptyHint", {
              defaultValue: "请从上方下拉列表选择前章、大纲或人物/世界观设定作为只读对照。",
            })}
          </div>
        ) : (
          <WikiReader body={parsedBody} />
        )}
      </div>
    </aside>
  )
}
