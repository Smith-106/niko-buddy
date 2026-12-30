// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 阅读态 `[[wikilink]]` 悬浮预览卡片（含断链一键建卡动作）。
 */

import { useTranslation } from "react-i18next"
import { ArrowUpRight, FilePlus2, FileText, Tag } from "lucide-react"
import type { PageHoverPreview } from "@/lib/wikilink-index"

export interface WikilinkHoverState {
  readonly slug: string
  readonly label: string
  readonly resolvedPath: string | null
  readonly left: number
  readonly top: number
  readonly loading: boolean
  readonly preview: PageHoverPreview | null
}

export interface WikilinkHoverCardProps {
  readonly state: WikilinkHoverState
  readonly onMouseEnter: () => void
  readonly onMouseLeave: () => void
  readonly onNavigate: (path: string) => void
  readonly onCreateMissing?: (slug: string, label: string) => void
}

export function WikilinkHoverCard({
  state,
  onMouseEnter,
  onMouseLeave,
  onNavigate,
  onCreateMissing,
}: WikilinkHoverCardProps) {
  const { t } = useTranslation()
  const viewportW = typeof window !== "undefined" ? window.innerWidth : 1280
  const clampedLeft = Math.max(12, Math.min(state.left, viewportW - 316))

  return (
    <div
      role="dialog"
      aria-label={t("editor.wikilink.hoverPreviewAria")}
      data-testid="wikilink-hover-card"
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
      className="fixed z-40 w-[300px] max-w-[calc(100vw-24px)] rounded-xl border border-border/85 bg-popover p-3 text-xs text-popover-foreground elevation-3"
      style={{ left: clampedLeft, top: state.top }}
    >
      {state.resolvedPath ? (
        <div className="space-y-2">
          <div className="flex items-start justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1.5">
              <FileText className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
              <span className="truncate font-semibold text-foreground">
                {state.preview?.title || state.label}
              </span>
            </div>
            {state.preview?.type ? (
              <span className="shrink-0 rounded bg-secondary px-1.5 py-0.5 text-[0.625rem] font-medium text-muted-foreground">
                {state.preview.type}
              </span>
            ) : null}
          </div>

          {state.loading ? (
            <p className="text-[0.6875rem] text-muted-foreground">
              {t("common.loading")}
            </p>
          ) : state.preview?.summary ? (
            <p className="line-clamp-3 leading-relaxed text-muted-foreground">
              {state.preview.summary}
            </p>
          ) : (
            <p className="italic text-muted-foreground">
              {t("editor.wikilink.emptyPreview")}
            </p>
          )}

          {state.preview && state.preview.tags.length > 0 ? (
            <div className="flex flex-wrap gap-1">
              {state.preview.tags.map((tag) => (
                <span
                  key={tag}
                  className="inline-flex items-center gap-0.5 rounded bg-muted px-1.5 py-0.5 text-[0.625rem] text-muted-foreground"
                >
                  <Tag className="h-2.5 w-2.5" aria-hidden="true" />
                  {tag}
                </span>
              ))}
            </div>
          ) : null}

          <div className="flex justify-end border-t border-border/60 pt-2">
            <button
              type="button"
              data-testid="wikilink-hover-open-btn"
              onClick={() => onNavigate(state.resolvedPath!)}
              className="inline-flex items-center gap-1 rounded-full bg-secondary px-2.5 py-1 text-[0.6875rem] font-medium text-foreground transition-colors hover:bg-accent"
            >
              <span>{t("editor.wikilink.openPage")}</span>
              <ArrowUpRight className="h-3 w-3" aria-hidden="true" />
            </button>
          </div>
        </div>
      ) : (
        <div className="space-y-2.5">
          <div className="font-semibold text-foreground">{state.label}</div>
          <p className="leading-relaxed text-muted-foreground">
            {t("editor.wikilink.missingTargetHint", { slug: state.slug })}
          </p>
          {onCreateMissing ? (
            <button
              type="button"
              data-testid="wikilink-hover-create-btn"
              onClick={() => onCreateMissing(state.slug, state.label)}
              className="inline-flex items-center gap-1.5 rounded-full bg-primary px-3 py-1 text-[0.6875rem] font-medium text-primary-foreground transition-colors hover:bg-primary/90"
            >
              <FilePlus2 className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{t("editor.wikilink.createMissingPage")}</span>
            </button>
          ) : null}
        </div>
      )}
    </div>
  )
}
