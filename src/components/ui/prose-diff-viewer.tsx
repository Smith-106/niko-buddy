// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { useCallback, useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { cn } from "@/lib/utils"
import {
  computeProseDiff,
  type InlineDiffSegment,
  type ProseDiffRow,
} from "./prose-diff-engine"
import {
  ProseDiffStats,
  type ProseDiffLayout,
  type ProseDiffMetaBadge,
} from "./prose-diff-stats"

export interface ProseDiffViewerProps {
  original: string
  modified: string
  defaultLayout?: ProseDiffLayout
  metaBadges?: readonly ProseDiffMetaBadge[]
  itemTestIdPrefix?: string
  emptyMessage?: string
  className?: string
}

function renderSegments(segments: readonly InlineDiffSegment[] | undefined, side: "before" | "after", fallback: string) {
  if (!segments || segments.length === 0) return fallback
  return segments.map((seg, idx) => {
    if (seg.type === "equal") return <span key={idx}>{seg.text}</span>
    if (side === "before" && seg.type === "delete") {
      return (
        <del key={idx} className="rounded-sm bg-destructive/20 px-0.5 text-destructive line-through">
          {seg.text}
        </del>
      )
    }
    if (side === "after" && seg.type === "insert") {
      return (
        <ins key={idx} className="rounded-sm bg-success/25 px-0.5 text-success-foreground no-underline">
          {seg.text}
        </ins>
      )
    }
    return null
  })
}

function UnifiedDiffRowView({
  row,
  isActiveHunk,
  itemTestIdPrefix,
}: {
  row: ProseDiffRow
  isActiveHunk: boolean
  itemTestIdPrefix?: string
}) {
  const testId = itemTestIdPrefix && row.type !== "equal" ? `${itemTestIdPrefix}-${row.displayLine}` : undefined
  if (row.type === "equal") {
    return (
      <div className="grid grid-cols-[2.5rem_1.25rem_1fr] gap-2 px-3 py-1.5 text-muted-foreground">
        <span className="select-none text-right text-xs tabular-nums">{row.modifiedLine}</span>
        <span className="select-none text-center text-xs" aria-hidden="true" />
        <p className="whitespace-pre-wrap break-words font-sans text-sm leading-[1.8]">{row.modifiedText}</p>
      </div>
    )
  }
  return (
    <div
      data-testid={testId}
      data-hunk-row={row.id}
      className={cn(
        "divide-y divide-border/40",
        isActiveHunk && "ring-1 ring-inset ring-ring/50",
      )}
    >
      {(row.type === "delete" || row.type === "modify") && (
        <div className="grid grid-cols-[2.5rem_1.25rem_1fr] gap-2 bg-destructive/10 px-3 py-1.5 text-destructive">
          <span className="select-none text-right text-xs tabular-nums opacity-75">{row.originalLine}</span>
          <span className="select-none text-center font-semibold">- </span>
          <div className="whitespace-pre-wrap break-words font-sans text-sm leading-[1.8]">
            {row.type === "modify" ? (
              renderSegments(row.inlineSegments, "before", row.originalText)
            ) : (
              <del className="line-through">{row.originalText}</del>
            )}
          </div>
        </div>
      )}
      {(row.type === "insert" || row.type === "modify") && (
        <div className="grid grid-cols-[2.5rem_1.25rem_1fr] gap-2 bg-success/12 px-3 py-1.5 text-success-foreground">
          <span className="select-none text-right text-xs tabular-nums opacity-75">{row.modifiedLine}</span>
          <span className="select-none text-center font-semibold">+ </span>
          <div className="whitespace-pre-wrap break-words font-sans text-sm leading-[1.8]">
            {row.type === "modify" ? (
              renderSegments(row.inlineSegments, "after", row.modifiedText)
            ) : (
              <ins className="no-underline">{row.modifiedText}</ins>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

function SplitDiffRowView({
  row,
  isActiveHunk,
  itemTestIdPrefix,
}: {
  row: ProseDiffRow
  isActiveHunk: boolean
  itemTestIdPrefix?: string
}) {
  const testId = itemTestIdPrefix && row.type !== "equal" ? `${itemTestIdPrefix}-${row.displayLine}` : undefined
  const leftChanged = row.type === "delete" || row.type === "modify"
  const rightChanged = row.type === "insert" || row.type === "modify"
  return (
    <div
      data-testid={testId}
      data-hunk-row={row.id}
      className={cn(
        "grid grid-cols-2 divide-x divide-border/60",
        isActiveHunk && "ring-1 ring-inset ring-ring/50",
      )}
    >
      <div className={cn("grid grid-cols-[2.25rem_1fr] gap-2 px-3 py-1.5", leftChanged ? "bg-destructive/10 text-destructive" : "text-muted-foreground")}>
        <span className="select-none text-right text-xs tabular-nums opacity-75">{row.originalLine ?? ""}</span>
        <div className="whitespace-pre-wrap break-words font-sans text-sm leading-[1.8]">
          {row.type === "modify"
            ? renderSegments(row.inlineSegments, "before", row.originalText)
            : row.type === "delete"
              ? <del className="line-through">{row.originalText}</del>
              : row.originalText}
        </div>
      </div>
      <div className={cn("grid grid-cols-[2.25rem_1fr] gap-2 px-3 py-1.5", rightChanged ? "bg-success/12 text-success-foreground" : "text-muted-foreground")}>
        <span className="select-none text-right text-xs tabular-nums opacity-75">{row.modifiedLine ?? ""}</span>
        <div className="whitespace-pre-wrap break-words font-sans text-sm leading-[1.8]">
          {row.type === "modify"
            ? renderSegments(row.inlineSegments, "after", row.modifiedText)
            : row.type === "insert"
              ? <ins className="no-underline">{row.modifiedText}</ins>
              : row.modifiedText}
        </div>
      </div>
    </div>
  )
}

export function ProseDiffViewer({
  original,
  modified,
  defaultLayout,
  metaBadges,
  itemTestIdPrefix,
  emptyMessage,
  className,
}: ProseDiffViewerProps) {
  const { t } = useTranslation()
  const [layout, setLayout] = useState<ProseDiffLayout>(() => {
    if (defaultLayout) return defaultLayout
    if (typeof window !== "undefined" && window.innerWidth >= 900) return "split"
    return "unified"
  })
  const [prevSource, setPrevSource] = useState(() => ({ original, modified }))
  const [expandedBlockIds, setExpandedBlockIds] = useState<ReadonlySet<string>>(() => new Set())
  const [activeHunkIndex, setActiveHunkIndex] = useState(0)
  const containerRef = useRef<HTMLDivElement | null>(null)

  if (prevSource.original !== original || prevSource.modified !== modified) {
    setPrevSource({ original, modified })
    setExpandedBlockIds(new Set())
    setActiveHunkIndex(0)
  }

  const diff = useMemo(() => computeProseDiff(original, modified), [original, modified])
  const clampedHunk = diff.hunkRowIds.length > 0 ? Math.min(activeHunkIndex, diff.hunkRowIds.length - 1) : 0
  const activeRowId = diff.hunkRowIds[clampedHunk] ?? null

  const stepHunk = useCallback((delta: -1 | 1) => {
    if (diff.hunkRowIds.length === 0) return
    const nextIdx = (clampedHunk + delta + diff.hunkRowIds.length) % diff.hunkRowIds.length
    setActiveHunkIndex(nextIdx)
    const targetId = diff.hunkRowIds[nextIdx]
    const el = containerRef.current?.querySelector<HTMLElement>(`[data-hunk-row="${targetId}"]`)
    el?.scrollIntoView?.({ block: "nearest" })
  }, [clampedHunk, diff.hunkRowIds])

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "[") {
      event.preventDefault()
      stepHunk(-1)
    } else if (event.key === "]") {
      event.preventDefault()
      stepHunk(1)
    }
  }

  return (
    <div
      ref={containerRef}
      tabIndex={0}
      onKeyDown={handleKeyDown}
      data-testid="prose-diff-viewer"
      className={cn(
        "flex min-h-0 flex-col overflow-hidden rounded-xl border border-border/75 bg-card focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        className,
      )}
    >
      <ProseDiffStats
        stats={diff.stats}
        layout={layout}
        activeHunkIndex={clampedHunk}
        modifiedText={modified}
        metaBadges={metaBadges}
        onLayoutChange={setLayout}
        onStepHunk={stepHunk}
      />

      {!diff.stats.hasChanges ? (
        <div
          data-testid="prose-diff-empty"
          className="px-4 py-8 text-center text-sm text-muted-foreground"
        >
          {emptyMessage ?? t("proseDiff.noChanges")}
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto divide-y divide-border/50">
          {layout === "split" && (
            <div className="sticky top-0 z-10 grid grid-cols-2 divide-x divide-border/60 border-b border-border/60 bg-muted/50 text-xs font-semibold text-muted-foreground">
              <div className="px-3 py-1.5">{t("proseDiff.originalHeading")}</div>
              <div className="px-3 py-1.5">{t("proseDiff.modifiedHeading")}</div>
            </div>
          )}
          {diff.blocks.map((block) => {
            if (block.kind === "collapsed" && !expandedBlockIds.has(block.id)) {
              return (
                <div key={block.id} className="bg-muted/25 px-3 py-1.5 text-center">
                  <button
                    type="button"
                    data-testid={`prose-diff-expand-${block.id}`}
                    onClick={() =>
                      setExpandedBlockIds((prev) => {
                        const next = new Set(prev)
                        next.add(block.id)
                        return next
                      })
                    }
                    className="rounded-md px-2.5 py-0.5 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {t("proseDiff.expandContext", { count: block.rows.length })}
                  </button>
                </div>
              )
            }
            const blockRows = block.kind === "collapsed" ? block.rows : [block.row]
            return blockRows.map((row) =>
              layout === "split" ? (
                <SplitDiffRowView
                  key={row.id}
                  row={row}
                  isActiveHunk={row.id === activeRowId}
                  itemTestIdPrefix={itemTestIdPrefix}
                />
              ) : (
                <UnifiedDiffRowView
                  key={row.id}
                  row={row}
                  isActiveHunk={row.id === activeRowId}
                  itemTestIdPrefix={itemTestIdPrefix}
                />
              ),
            )
          })}
        </div>
      )}
    </div>
  )
}
