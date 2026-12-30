// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { useTranslation } from "react-i18next"
import { Search, X } from "lucide-react"
import { isImeComposing } from "@/lib/keyboard-utils"
import {
  CHAPTER_FILTER_STATUSES,
  hasActiveChapterFilter,
  type ChapterFilterStatus,
} from "./chapter-tree-filter"

export interface ChapterTreeFilterBarProps {
  keyword: string
  status: ChapterFilterStatus
  onKeywordChange: (keyword: string) => void
  onStatusChange: (status: ChapterFilterStatus) => void
  onClear?: () => void
  matchCount?: number
  totalCount?: number
  disabled?: boolean
}

const STATUS_CHIP_I18N: Record<ChapterFilterStatus, { key: string; fallback: string }> = {
  all: { key: "sidebar.chapterFilter.statusAll", fallback: "All" },
  draft: { key: "sidebar.chapterFilter.statusDraft", fallback: "Draft" },
  revised: { key: "sidebar.chapterFilter.statusRevised", fallback: "In Review" },
  final: { key: "sidebar.chapterFilter.statusFinal", fallback: "Final" },
}

/** 轻量化章节树顶部筛选条：单行关键词搜索框 + 状态筛选芯片 + 一键清空。 */
export function ChapterTreeFilterBar({
  keyword,
  status,
  onKeywordChange,
  onStatusChange,
  onClear,
  matchCount,
  totalCount,
  disabled = false,
}: ChapterTreeFilterBarProps) {
  const { t } = useTranslation()
  const active = hasActiveChapterFilter({ keyword, status })

  const handleClear = () => {
    if (onClear) {
      onClear()
      return
    }
    onKeywordChange("")
    onStatusChange("all")
  }

  return (
    <div
      role="search"
      aria-label={t("sidebar.chapterFilter.regionAria", { defaultValue: "Chapter tree filter" })}
      data-testid="chapter-tree-filter-bar"
      className="flex shrink-0 flex-col gap-1.5 border-b border-border/60 bg-background/80 px-2 py-1.5"
    >
      <div className="flex items-center gap-1">
        <div className="relative flex min-w-0 flex-1 items-center">
          <Search
            className="pointer-events-none absolute left-2 h-3.5 w-3.5 text-muted-foreground"
            aria-hidden="true"
          />
          <input
            type="text"
            data-testid="chapter-tree-filter-input"
            value={keyword}
            disabled={disabled}
            onChange={(event) => onKeywordChange(event.target.value)}
            onKeyDown={(event) => {
              if (isImeComposing(event)) return
              if (event.key === "Escape" && active) {
                event.preventDefault()
                handleClear()
              }
            }}
            placeholder={t("sidebar.chapterFilter.searchPlaceholder", {
              defaultValue: "Filter chapters...",
            })}
            aria-label={t("sidebar.chapterFilter.searchAria", {
              defaultValue: "Filter chapters by keyword",
            })}
            className="h-7 w-full rounded-md border border-input bg-background pl-7 pr-2 text-xs text-foreground outline-none transition-colors placeholder:text-muted-foreground focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50"
          />
        </div>
        {active ? (
          <button
            type="button"
            data-testid="chapter-tree-filter-clear"
            disabled={disabled}
            onClick={handleClear}
            title={t("sidebar.chapterFilter.clearAria", {
              defaultValue: "Clear chapter filters",
            })}
            aria-label={t("sidebar.chapterFilter.clearAria", {
              defaultValue: "Clear chapter filters",
            })}
            className="inline-flex h-7 shrink-0 items-center gap-0.5 rounded-md border border-border/70 bg-muted/40 px-1.5 text-[0.6875rem] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50"
          >
            <X className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span>{t("sidebar.chapterFilter.clearLabel", { defaultValue: "Clear" })}</span>
          </button>
        ) : null}
      </div>

      <div
        role="group"
        aria-label={t("sidebar.chapterFilter.statusGroupAria", {
          defaultValue: "Filter by chapter status",
        })}
        className="flex flex-wrap items-center gap-1"
      >
        {CHAPTER_FILTER_STATUSES.map((chipStatus) => {
          const isSelected = status === chipStatus
          const meta = STATUS_CHIP_I18N[chipStatus]
          return (
            <button
              key={chipStatus}
              type="button"
              data-testid={`chapter-tree-filter-chip-${chipStatus}`}
              aria-pressed={isSelected}
              disabled={disabled}
              onClick={() => onStatusChange(chipStatus)}
              className={`inline-flex min-h-6 items-center rounded-full border px-2 py-0.5 text-[0.6875rem] transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50 ${
                isSelected
                  ? "border-primary/60 bg-primary/15 font-medium text-foreground"
                  : "border-border/60 bg-muted/30 text-muted-foreground hover:bg-accent hover:text-foreground"
              }`}
            >
              {t(meta.key, { defaultValue: meta.fallback })}
            </button>
          )
        })}
        {active && typeof matchCount === "number" && typeof totalCount === "number" ? (
          <span
            data-testid="chapter-tree-filter-match-count"
            aria-live="polite"
            className="ml-auto shrink-0 tabular-nums text-[0.6875rem] text-muted-foreground"
          >
            {t("sidebar.chapterFilter.matchSummary", {
              matched: matchCount,
              total: totalCount,
              defaultValue: "{{matched}} / {{total}} chapters",
            })}
          </span>
        ) : null}
      </div>
    </div>
  )
}
