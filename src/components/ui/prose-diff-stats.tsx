// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { useEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { Check, ChevronDown, ChevronUp, Columns2, Copy, Rows3 } from "lucide-react"
import { cn, logger, toErrorMessage } from "@/lib/utils"
import type { ProseDiffStatsData } from "./prose-diff-engine"

export type ProseDiffLayout = "split" | "unified"

export interface ProseDiffMetaBadge {
  label: string
  tone?: "neutral" | "success" | "warning" | "destructive"
}

export interface ProseDiffStatsProps {
  stats: ProseDiffStatsData
  layout: ProseDiffLayout
  activeHunkIndex: number
  modifiedText: string
  metaBadges?: readonly ProseDiffMetaBadge[]
  onLayoutChange: (layout: ProseDiffLayout) => void
  onStepHunk: (delta: -1 | 1) => void
}

const BADGE_TONE_CLASS: Record<NonNullable<ProseDiffMetaBadge["tone"]>, string> = {
  neutral: "border-border/70 bg-muted/60 text-muted-foreground",
  success: "border-success/35 bg-success/10 text-success-foreground",
  warning: "border-warning/35 bg-warning/10 text-warning-foreground",
  destructive: "border-destructive/35 bg-destructive/10 text-destructive",
}

function useClipboardCopyFeedback(
  text: string,
  resetDelayMs = 1600,
): { copied: boolean; handleCopy: () => void } {
  const [copied, setCopied] = useState(false)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const mountedRef = useRef(true)

  const clearPendingTimer = () => {
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current)
      copyTimerRef.current = null
    }
  }

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      clearPendingTimer()
    }
  }, [])

  const handleCopy = () => {
    if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) return
    let copyPromise: Promise<void>
    try {
      copyPromise = Promise.resolve(navigator.clipboard.writeText(text))
    } catch (err: unknown) {
      logger.warn("ProseDiffStats", "Failed to copy modified text to clipboard", {
        error: toErrorMessage(err),
      })
      clearPendingTimer()
      if (mountedRef.current) setCopied(false)
      return
    }
    void copyPromise
      .then(() => {
        if (!mountedRef.current) return
        setCopied(true)
        clearPendingTimer()
        copyTimerRef.current = setTimeout(() => {
          copyTimerRef.current = null
          if (mountedRef.current) setCopied(false)
        }, resetDelayMs)
      })
      .catch((err: unknown) => {
        logger.warn("ProseDiffStats", "Failed to copy modified text to clipboard", {
          error: toErrorMessage(err),
        })
        clearPendingTimer()
        if (mountedRef.current) setCopied(false)
      })
  }

  return { copied, handleCopy }
}

export function ProseDiffStats({
  stats,
  layout,
  activeHunkIndex,
  modifiedText,
  metaBadges,
  onLayoutChange,
  onStepHunk,
}: ProseDiffStatsProps) {
  const { t } = useTranslation()
  const { copied, handleCopy } = useClipboardCopyFeedback(modifiedText)

  return (
    <div
      data-testid="prose-diff-stats"
      className="flex flex-wrap items-center justify-between gap-2 border-b border-border/65 bg-muted/35 px-3 py-2 text-xs"
    >
      <div className="flex flex-wrap items-center gap-2 tabular-nums">
        <span className="rounded border border-success/35 bg-success/10 px-1.5 py-0.5 font-semibold text-success-foreground">
          {t("proseDiff.addedChars", { count: stats.addedChars })}
        </span>
        <span className="rounded border border-destructive/35 bg-destructive/10 px-1.5 py-0.5 font-semibold text-destructive">
          {t("proseDiff.deletedChars", { count: stats.deletedChars })}
        </span>
        <span className="text-muted-foreground">
          {t("proseDiff.changedParagraphs", { count: stats.changedParagraphs })}
        </span>
        {metaBadges?.map((badge) => (
          <span
            key={badge.label}
            className={cn(
              "rounded border px-1.5 py-0.5 text-xs tabular-nums",
              BADGE_TONE_CLASS[badge.tone ?? "neutral"],
            )}
          >
            {badge.label}
          </span>
        ))}
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        {stats.totalHunks > 0 && (
          <div className="inline-flex items-center gap-1 rounded-md border border-border/70 bg-card px-1.5 py-0.5 tabular-nums">
            <button
              type="button"
              data-testid="prose-diff-prev-hunk"
              onClick={() => onStepHunk(-1)}
              aria-label={t("proseDiff.prevHunk")}
              title={t("proseDiff.prevHunk")}
              className="rounded p-0.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
            <span className="px-1 text-xs text-muted-foreground">
              {t("proseDiff.hunkPosition", {
                current: activeHunkIndex + 1,
                total: stats.totalHunks,
              })}
            </span>
            <button
              type="button"
              data-testid="prose-diff-next-hunk"
              onClick={() => onStepHunk(1)}
              aria-label={t("proseDiff.nextHunk")}
              title={t("proseDiff.nextHunk")}
              className="rounded p-0.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>
        )}

        <div className="inline-flex rounded-md border border-border/70 bg-card p-0.5">
          <button
            type="button"
            data-testid="prose-diff-layout-split"
            aria-pressed={layout === "split"}
            onClick={() => onLayoutChange("split")}
            className={cn(
              "inline-flex items-center gap-1 rounded px-2 py-0.5 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              layout === "split"
                ? "bg-accent font-semibold text-foreground"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            <Columns2 className="h-3 w-3" aria-hidden="true" />
            {t("proseDiff.splitMode")}
          </button>
          <button
            type="button"
            data-testid="prose-diff-layout-unified"
            aria-pressed={layout === "unified"}
            onClick={() => onLayoutChange("unified")}
            className={cn(
              "inline-flex items-center gap-1 rounded px-2 py-0.5 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              layout === "unified"
                ? "bg-accent font-semibold text-foreground"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            <Rows3 className="h-3 w-3" aria-hidden="true" />
            {t("proseDiff.unifiedMode")}
          </button>
        </div>

        <button
          type="button"
          data-testid="prose-diff-copy"
          onClick={handleCopy}
          className="inline-flex items-center gap-1 rounded-md border border-border/70 bg-card px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {copied ? <Check className="h-3 w-3 text-success-foreground" aria-hidden="true" /> : <Copy className="h-3 w-3" aria-hidden="true" />}
          {copied ? t("proseDiff.copied") : t("proseDiff.copyModified")}
        </button>
      </div>
    </div>
  )
}
