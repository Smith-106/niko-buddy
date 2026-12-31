// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT
// M11-1 增量切片：从 knowledge-tree.tsx 剥离树节点渲染层（纯组件）。
// knowledge-tree.tsx 保留数据 hook / 变异回调 / 菜单浮层，仅透传 props。

import { memo, useCallback, useId, useMemo, useRef, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from "react"
import { useVirtualizer } from "@tanstack/react-virtual"
import { ChevronDown, ChevronRight, FileText, Folder, Globe } from "lucide-react"
import { useTranslation } from "react-i18next"
import type { FileNode } from "@/types/wiki"
import { normalizePath } from "@/lib/path-utils"
import { buildChapterWordCountLabel } from "@/lib/chapter-display"
import { isImeComposing } from "@/lib/keyboard-utils"
import {
  chapterStatusDotClass,
  countMarkdownDescendants,
  sortFileNodes,
  DeleteButton,
  type WikiPageInfo,
} from "./knowledge-tree-helpers"
import { isAutoExpandedFilteredFolder, isFilteredChapterTree } from "./chapter-tree-filter"

export interface KnowledgeTreeNodesProps {
  nodes: FileNode[]
  depth?: number
  filterType: "chapter" | "outline"
  pageInfoByPath: Map<string, WikiPageInfo>
  folderWordTotals?: ReadonlyMap<string, number>
  sortedChapterPages: WikiPageInfo[]
  collapsedFolders: Record<string, boolean>
  /** 可选：显式强制展开所有可见分卷（激活章节筛选时也会自动识别筛选结果并展开匹配分卷）。 */
  forceExpandFolders?: boolean
  selectedFile: string | null
  armedPath: string | null
  deletingPath: string | null
  renamingPath: string | null
  renameValue: string
  renameError?: string | null
  renamingBusy: boolean
  dragSource: string | null
  dragInsertIndex: number | null
  isDragging: boolean
  onToggleFolder: (folderPath: string) => void
  onOpenCreateMenu: (event: ReactMouseEvent, parentDir?: string, targetFolderName?: string) => void
  onPageClick: (pagePath: string) => void
  onPageContextMenu: (event: ReactMouseEvent, pagePath: string) => void
  onItemPointerDown: (event: ReactPointerEvent, pagePath: string) => void
  onDeleteClick: (pagePath: string) => void
  onRenameValueChange: (value: string) => void
  onSubmitRename: () => void
  onCancelRename: () => void
}

interface FolderRowProps {
  node: FileNode
  normalizedPath: string
  depth: number
  isCollapsed: boolean
  totalWords?: number
  onToggleFolder: (folderPath: string) => void
  onOpenCreateMenu: (event: ReactMouseEvent, parentDir?: string, targetFolderName?: string) => void
}

const FolderRow = memo(function FolderRow({
  node,
  normalizedPath,
  depth,
  isCollapsed,
  totalWords,
  onToggleFolder,
  onOpenCreateMenu,
}: FolderRowProps) {
  const descendantCount = useMemo(() => countMarkdownDescendants(node), [node])
  return (
    <div
      data-knowledge-interactive="true"
      className="group flex items-center gap-1 rounded-md px-2 py-1.5 text-sm text-muted-foreground qm-hover"
      style={{ paddingLeft: `${depth * 16 + 8}px` }}
      onContextMenu={(event) => onOpenCreateMenu(event, normalizedPath, node.name)}
    >
      <button
        type="button"
        aria-expanded={!isCollapsed}
        onClick={() => onToggleFolder(normalizedPath)}
        className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
      >
        {isCollapsed ? (
          <ChevronRight className="h-3.5 w-3.5 shrink-0" />
        ) : (
          <ChevronDown className="h-3.5 w-3.5 shrink-0" />
        )}
        <Folder className="h-4 w-4 shrink-0 text-warning" />
        <span className="truncate font-medium">{node.name}</span>
        {typeof totalWords === "number" && totalWords > 0 ? (
          <span
            data-testid="folder-word-total"
            className="ml-auto shrink-0 tabular-nums text-[0.6875rem] text-muted-foreground"
          >
            {buildChapterWordCountLabel(totalWords)}
          </span>
        ) : null}
        <span className={`${typeof totalWords === "number" && totalWords > 0 ? "ml-1.5" : "ml-auto"} shrink-0 tabular-nums text-xs text-muted-foreground`}>
          {descendantCount}
        </span>
      </button>
    </div>
  )
})

interface PageRowProps {
  normalizedPath: string
  page: WikiPageInfo
  depth: number
  filterType: "chapter" | "outline"
  isSelected: boolean
  isArmed: boolean
  isDeleting: boolean
  isDragSource: boolean
  isInsertTarget: boolean
  isRenaming: boolean
  renameValue: string
  renameError?: string | null
  renamingBusy: boolean
  onPageClick: (pagePath: string) => void
  onPageContextMenu: (event: ReactMouseEvent, pagePath: string) => void
  onItemPointerDown: (event: ReactPointerEvent, pagePath: string) => void
  onDeleteClick: (pagePath: string) => void
  onRenameValueChange: (value: string) => void
  onSubmitRename: () => void
  onCancelRename: () => void
}

const PageRow = memo(function PageRow({
  normalizedPath,
  page,
  depth,
  filterType,
  isSelected,
  isArmed,
  isDeleting,
  isDragSource,
  isInsertTarget,
  isRenaming,
  renameValue,
  renameError,
  renamingBusy,
  onPageClick,
  onPageContextMenu,
  onItemPointerDown,
  onDeleteClick,
  onRenameValueChange,
  onSubmitRename,
  onCancelRename,
}: PageRowProps) {
  const { t } = useTranslation()
  const renameErrorId = useId()
  const icon = page.origin === "web-clip"
    ? <Globe className="h-3 w-3 shrink-0 text-info" />
    : <FileText className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />

  return (
    <div
      data-knowledge-interactive="true"
      data-page-path={normalizedPath}
      role="treeitem"
      aria-level={depth + 1}
      aria-selected={isSelected}
      className={`group relative flex items-center gap-1 rounded-md ${isSelected ? "qm-selected" : "qm-hover"} ${isDragSource ? "ring-2 ring-primary/50" : ""} ${isInsertTarget ? "border-t-[3px] border-primary/70" : ""}`}
      onContextMenu={(event) => onPageContextMenu(event, normalizedPath)}
      onPointerDown={(event) => onItemPointerDown(event, normalizedPath)}
      style={{
        marginLeft: `${depth * 16}px`,
        userSelect: filterType === "chapter" ? "none" : undefined,
        WebkitUserSelect: filterType === "chapter" ? "none" : undefined,
        WebkitTouchCallout: filterType === "chapter" ? "none" : undefined,
      }}
    >
      {isRenaming ? (
        <div
          role="group"
          aria-label={t("knowledgeTree.rename")}
          className="flex min-w-0 flex-1 flex-col gap-0.5 px-2 py-1"
          onClick={(event) => event.stopPropagation()}
        >
          <div className="flex min-w-0 items-center gap-2">
            {icon}
            <input
              type="text"
              aria-label={t("knowledgeTree.rename")}
              aria-invalid={Boolean(renameError)}
              aria-describedby={renameError ? renameErrorId : undefined}
              value={renameValue}
              onChange={(event) => onRenameValueChange(event.target.value)}
              onMouseDown={(event) => event.stopPropagation()}
              onClick={(event) => event.stopPropagation()}
              onFocus={(event) => event.stopPropagation()}
              onBlur={() => {
                if (!renameError) onSubmitRename()
              }}
              onKeyDown={(event) => {
                event.stopPropagation()
                if (isImeComposing(event)) return
                if (event.key === "Enter") {
                  event.preventDefault()
                  onSubmitRename()
                } else if (event.key === "Escape") {
                  event.preventDefault()
                  onCancelRename()
                }
              }}
              className={`w-full rounded border bg-background px-1.5 py-0.5 text-xs outline-none focus:ring-1 ${
                renameError ? "border-destructive focus:ring-destructive" : "focus:ring-ring"
              }`}
              autoFocus
              disabled={renamingBusy}
            />
          </div>
          {renameError ? (
            <p id={renameErrorId} role="alert" className="pl-5 text-xs leading-tight text-destructive">
              {renameError}
            </p>
          ) : null}
        </div>
      ) : (
        <button
          type="button"
          onClick={() => onPageClick(normalizedPath)}
          className={`flex min-w-0 flex-1 items-center justify-between gap-2 px-2 py-1 text-left text-sm ${
            isSelected ? "qm-selected-muted" : "text-muted-foreground group-hover:text-foreground"
          }`}
          title={normalizedPath}
        >
          {icon}
          <span className="min-w-0 flex-1 truncate">{page.title}</span>
          {page.type === "chapter" && page.statusLabel && (
            <span
              data-chapter-status={page.status}
              title={page.statusLabel}
              aria-label={page.statusLabel}
              className={`h-1.5 w-1.5 shrink-0 rounded-full ${chapterStatusDotClass(page.status)}`}
            />
          )}
          {page.type === "chapter" && page.wordCountLabel && (
            <span className={`shrink-0 text-right text-xs tabular-nums transition-opacity group-hover:opacity-0 group-focus-within:opacity-0 ${isSelected ? "qm-selected-muted" : "text-muted-foreground"}`}>
              {page.wordCountLabel}
            </span>
          )}
        </button>
      )}
      <DeleteButton
        armed={isArmed}
        deleting={isDeleting}
        className={
          isArmed || isDeleting
            ? "mr-1 opacity-100"
            : "absolute right-1 top-1/2 -translate-y-1/2 bg-background/95 opacity-0 transition-opacity group-hover:bg-accent/95 group-hover:opacity-100 focus-visible:opacity-100 focus:opacity-100"
        }
        onClick={() => onDeleteClick(normalizedPath)}
        name={page.title}
      />
    </div>
  )
})

type FlatTreeRow =
  | {
      kind: "folder"
      key: string
      node: FileNode
      normalizedPath: string
      depth: number
      isCollapsed: boolean
      totalWords?: number
    }
  | {
      kind: "page"
      key: string
      normalizedPath: string
      page: WikiPageInfo
      depth: number
    }

const KNOWLEDGE_TREE_VIRTUALIZE_THRESHOLD = 60
const KNOWLEDGE_TREE_ESTIMATED_ROW_PX = 30

function flattenVisibleTreeRows(
  nodes: readonly FileNode[],
  pageInfoByPath: Map<string, WikiPageInfo>,
  filterType: "chapter" | "outline",
  collapsedFolders: Record<string, boolean>,
  baseDepth: number,
  folderWordTotals?: ReadonlyMap<string, number>,
  forceExpandFolders = false,
): FlatTreeRow[] {
  const rows: FlatTreeRow[] = []
  const autoExpandAll = forceExpandFolders || isFilteredChapterTree(nodes)
  const visit = (list: readonly FileNode[], depth: number) => {
    const sorted = sortFileNodes([...list], pageInfoByPath, filterType)
    for (const node of sorted) {
      const normalizedPath = normalizePath(node.path)
      if (node.is_dir) {
        const autoExpanded = autoExpandAll || isAutoExpandedFilteredFolder(node)
        const isCollapsed = autoExpanded ? false : (collapsedFolders[normalizedPath] ?? false)
        rows.push({
          kind: "folder",
          key: normalizedPath,
          node,
          normalizedPath,
          depth,
          isCollapsed,
          totalWords: folderWordTotals?.get(normalizedPath),
        })
        if (!isCollapsed && Array.isArray(node.children) && node.children.length > 0) {
          visit(node.children, depth + 1)
        }
        continue
      }
      if (!node.name.endsWith(".md")) continue
      const page = pageInfoByPath.get(normalizedPath) ?? {
        path: normalizedPath,
        title: node.name.replace(/\.md$/, "").replace(/-/g, " "),
        type: filterType,
        tags: [],
      }
      rows.push({
        kind: "page",
        key: normalizedPath,
        normalizedPath,
        page,
        depth,
      })
    }
  }
  visit(nodes, baseDepth)
  return rows
}

interface KnowledgeTreeRowRenderContext {
  filterType: "chapter" | "outline"
  selectedFile: string | null
  armedPath: string | null
  deletingPath: string | null
  renamingPath: string | null
  renameValue: string
  renameError?: string | null
  renamingBusy: boolean
  dragSource: string | null
  dragInsertIndex: number | null
  isDragging: boolean
  chapterIndexMap: Map<string, number>
  onToggleFolder: KnowledgeTreeNodesProps["onToggleFolder"]
  onOpenCreateMenu: KnowledgeTreeNodesProps["onOpenCreateMenu"]
  onPageClick: KnowledgeTreeNodesProps["onPageClick"]
  onPageContextMenu: KnowledgeTreeNodesProps["onPageContextMenu"]
  onItemPointerDown: KnowledgeTreeNodesProps["onItemPointerDown"]
  onDeleteClick: KnowledgeTreeNodesProps["onDeleteClick"]
  onRenameValueChange: KnowledgeTreeNodesProps["onRenameValueChange"]
  onSubmitRename: KnowledgeTreeNodesProps["onSubmitRename"]
  onCancelRename: KnowledgeTreeNodesProps["onCancelRename"]
}

function renderKnowledgeTreeFlatRow(row: FlatTreeRow, ctx: KnowledgeTreeRowRenderContext) {
  if (row.kind === "folder") {
    return (
      <div
        key={row.key}
        role="treeitem"
        aria-level={row.depth + 1}
        aria-expanded={!row.isCollapsed}
      >
        <FolderRow
          node={row.node}
          normalizedPath={row.normalizedPath}
          depth={row.depth}
          isCollapsed={row.isCollapsed} totalWords={row.totalWords}
          onToggleFolder={ctx.onToggleFolder}
          onOpenCreateMenu={ctx.onOpenCreateMenu}
        />
      </div>
    )
  }
  const isSelected = ctx.selectedFile === row.normalizedPath
  const isArmed = ctx.armedPath === row.normalizedPath
  const isDeleting = ctx.deletingPath === row.normalizedPath
  const isDragSource = ctx.dragSource === row.normalizedPath
  const isRenaming = ctx.renamingPath === row.normalizedPath
  const chapterIndex = ctx.chapterIndexMap.get(row.normalizedPath)
  const isInsertTarget =
    ctx.isDragging
    && ctx.dragInsertIndex !== null
    && chapterIndex !== undefined
    && chapterIndex === ctx.dragInsertIndex
    && !isDragSource
  return (
    <PageRow
      key={row.key}
      normalizedPath={row.normalizedPath}
      page={row.page}
      depth={row.depth}
      filterType={ctx.filterType}
      isSelected={isSelected}
      isArmed={isArmed}
      isDeleting={isDeleting}
      isDragSource={isDragSource}
      isInsertTarget={isInsertTarget}
      isRenaming={isRenaming}
      renameValue={isRenaming ? ctx.renameValue : ""}
      renameError={isRenaming ? ctx.renameError : null}
      renamingBusy={isRenaming ? ctx.renamingBusy : false}
      onPageClick={ctx.onPageClick}
      onPageContextMenu={ctx.onPageContextMenu}
      onItemPointerDown={ctx.onItemPointerDown}
      onDeleteClick={ctx.onDeleteClick}
      onRenameValueChange={ctx.onRenameValueChange}
      onSubmitRename={ctx.onSubmitRename}
      onCancelRename={ctx.onCancelRename}
    />
  )
}

/**
 * 知识树节点渲染层（纯组件，无 store / FS 副作用）。
 * #204.6：将可见节点拍平为单层数组并接入 `@tanstack/react-virtual` 虚拟滚动；
 * 拍平结果仅依赖目录结构与折叠态，解耦高频 renameValue/selectedFile/armedPath/dragInsertIndex 更新，
 * 避免长篇 300-1000+ 章在重命名/拖拽时触发全树递归重遍历。
 */
export const KnowledgeTreeNodes = memo(function KnowledgeTreeNodes({
  nodes,
  depth = 0,
  filterType,
  pageInfoByPath, folderWordTotals,
  sortedChapterPages,
  collapsedFolders,
  forceExpandFolders = false,
  selectedFile,
  armedPath,
  deletingPath,
  renamingPath,
  renameValue,
  renameError,
  renamingBusy,
  dragSource,
  dragInsertIndex,
  isDragging,
  onToggleFolder,
  onOpenCreateMenu,
  onPageClick,
  onPageContextMenu,
  onItemPointerDown,
  onDeleteClick,
  onRenameValueChange,
  onSubmitRename,
  onCancelRename,
}: KnowledgeTreeNodesProps) {
  const listRootRef = useRef<HTMLDivElement | null>(null)
  const chapterIndexMap = useMemo(() => {
    const map = new Map<string, number>()
    sortedChapterPages.forEach((page, index) => map.set(page.path, index))
    return map
  }, [sortedChapterPages])

  const flatRows = useMemo(
    () =>
      flattenVisibleTreeRows(
        nodes,
        pageInfoByPath,
        filterType,
        collapsedFolders,
        depth,
        folderWordTotals,
        forceExpandFolders,
      ),
    [nodes, pageInfoByPath, filterType, collapsedFolders, depth, folderWordTotals, forceExpandFolders],
  )
  const getScrollElement = useCallback(() => {
    const el = listRootRef.current
    if (!el) return null
    return (
      el.closest<HTMLElement>("[data-radix-scroll-area-viewport], [data-slot='scroll-area-viewport']")
      ?? el.parentElement
    )
  }, [])
  const shouldVirtualize = flatRows.length >= KNOWLEDGE_TREE_VIRTUALIZE_THRESHOLD
  const virtualizer = useVirtualizer({
    count: shouldVirtualize ? flatRows.length : 0,
    getScrollElement,
    estimateSize: () => KNOWLEDGE_TREE_ESTIMATED_ROW_PX,
    overscan: 12,
    initialRect: { width: 260, height: 600 },
    getItemKey: (index) => flatRows[index]?.key ?? `row-${index}`,
  })

  const rowRenderCtx: KnowledgeTreeRowRenderContext = {
    filterType, selectedFile, armedPath, deletingPath, renamingPath, renameValue, renameError,
    renamingBusy, dragSource, dragInsertIndex, isDragging, chapterIndexMap, onToggleFolder,
    onOpenCreateMenu, onPageClick, onPageContextMenu, onItemPointerDown, onDeleteClick,
    onRenameValueChange, onSubmitRename, onCancelRename,
  }
  const renderFlatRow = (row: FlatTreeRow) => renderKnowledgeTreeFlatRow(row, rowRenderCtx)

  const virtualItems = shouldVirtualize ? virtualizer.getVirtualItems() : []
  if (shouldVirtualize && virtualItems.length > 0) {
    return (
      <div
        ref={listRootRef}
        style={{ height: `${virtualizer.getTotalSize()}px`, position: "relative", width: "100%" }}
      >
        {virtualItems.map((vItem) => {
          const row = flatRows[vItem.index]
          if (!row) return null
          return (
            <div
              key={row.key}
              data-index={vItem.index}
              ref={virtualizer.measureElement}
              style={{
                position: "absolute",
                top: 0,
                left: 0,
                width: "100%",
                transform: `translateY(${vItem.start}px)`,
              }}
            >
              {renderFlatRow(row)}
            </div>
          )
        })}
      </div>
    )
  }

  return (
    <div ref={listRootRef}>
      {flatRows.map(renderFlatRow)}
    </div>
  )
})
