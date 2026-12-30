// SPDX-License-Identifier: MIT
// Slash command palette popover for Milkdown editor.

import type { FC } from "react"
import { Command, Sparkles } from "lucide-react"
import { useTranslation } from "react-i18next"
import i18n from "@/i18n"
import { cn } from "@/lib/utils"
import {
  SLASH_CATEGORY_ORDER,
  type ResolvedSlashCommand,
  type SlashCommandCategory,
} from "@/lib/milkdown-slash-menu"

export interface MilkdownSlashPopoverProps {
  readonly open: boolean
  readonly query: string
  readonly items: readonly ResolvedSlashCommand[]
  readonly activeIndex: number
  readonly activeCategory: SlashCommandCategory | "all"
  readonly onSelect: (command: ResolvedSlashCommand) => void
  readonly onHoverIndex: (index: number) => void
  readonly onCategoryChange: (category: SlashCommandCategory | "all") => void
  readonly onDismiss: () => void
  readonly className?: string
}

const CATEGORY_META: Readonly<
  Record<SlashCommandCategory | "all", { key: string; fallback: string }>
> = {
  all: { key: "editor.slashPalette.catAll", fallback: "All" },
  structure: { key: "editor.slashPalette.catStructure", fallback: "Structure" },
  narrative: { key: "editor.slashPalette.catNarrative", fallback: "Narrative" },
  worldbuilding: { key: "editor.slashPalette.catWorldbuilding", fallback: "Canon" },
  formatting: { key: "editor.slashPalette.catFormatting", fallback: "Format / Math" },
  review: { key: "editor.slashPalette.catReview", fallback: "Review" },
}

export const MilkdownSlashPopover: FC<MilkdownSlashPopoverProps> = ({
  open,
  query,
  items,
  activeIndex,
  activeCategory,
  onSelect,
  onHoverIndex,
  onCategoryChange,
  onDismiss,
  className,
}) => {
  useTranslation()
  if (!open) return null

  const categories: ReadonlyArray<SlashCommandCategory | "all"> = [
    "all",
    ...SLASH_CATEGORY_ORDER,
  ]

  return (
    <div
      role="listbox"
      aria-label={i18n.t("editor.slashPalette.paletteLabel", {
        defaultValue: "Slash command palette",
      })}
      data-testid="milkdown-slash-menu"
      className={cn(
        "z-40 mt-1 flex max-h-80 w-full max-w-md flex-col overflow-hidden rounded-lg border border-border bg-popover text-popover-foreground shadow-lg",
        className,
      )}
    >
      <div className="flex items-center justify-between gap-2 border-b border-border/70 bg-muted/30 px-2.5 py-1.5 text-[0.6875rem]">
        <span className="inline-flex items-center gap-1 font-medium text-foreground">
          <Command className="h-3 w-3 text-primary" aria-hidden="true" />
          <span>
            {i18n.t("editor.slashPalette.headerTitle", {
              defaultValue: "Slash Writing Commands",
            })}
          </span>
          {query ? (
            <span className="rounded bg-primary/15 px-1.5 py-0.5 font-mono text-[0.625rem] text-primary">
              /{query}
            </span>
          ) : null}
        </span>
        <button
          type="button"
          onClick={onDismiss}
          className="rounded px-1.5 py-0.5 text-[0.625rem] text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          Esc
        </button>
      </div>

      <div className="flex flex-wrap items-center gap-1 border-b border-border/60 px-2 py-1">
        {categories.map((cat) => {
          const active = activeCategory === cat
          const meta = CATEGORY_META[cat]
          return (
            <button
              key={cat}
              type="button"
              data-testid={`slash-cat-${cat}`}
              aria-pressed={active}
              onMouseDown={(e) => {
                e.preventDefault()
                onCategoryChange(cat)
              }}
              className={cn(
                "rounded px-1.5 py-0.5 text-[0.625rem] transition-colors",
                active
                  ? "bg-primary font-medium text-primary-foreground"
                  : "text-muted-foreground hover:bg-accent hover:text-foreground",
              )}
            >
              {i18n.t(meta.key, { defaultValue: meta.fallback })}
            </button>
          )
        })}
      </div>

      {items.length === 0 ? (
        <div
          data-testid="milkdown-slash-empty"
          className="px-3 py-4 text-center text-xs text-muted-foreground"
        >
          {i18n.t("editor.slashPalette.noMatch", {
            defaultValue: "No matching slash commands found. Try keywords or pinyin.",
          })}
        </div>
      ) : (
        <ul role="presentation" className="flex-1 space-y-0.5 overflow-y-auto p-1.5">
          {items.map((item, idx) => {
            const active = idx === activeIndex
            return (
              <li key={item.id} role="presentation">
                <button
                  type="button"
                  role="option"
                  aria-selected={active}
                  data-testid={`slash-item-${item.id}`}
                  onMouseEnter={() => onHoverIndex(idx)}
                  onMouseDown={(e) => {
                    e.preventDefault()
                    onSelect(item)
                  }}
                  className={cn(
                    "flex w-full items-start justify-between gap-2 rounded-md px-2 py-1.5 text-left transition-colors",
                    active
                      ? "bg-primary/15 text-foreground"
                      : "text-foreground hover:bg-muted/60",
                  )}
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 text-xs font-medium">
                      <Sparkles className="h-3 w-3 shrink-0 text-primary" aria-hidden="true" />
                      <span className="truncate">{item.label}</span>
                    </div>
                    <p className="mt-0.5 truncate text-[0.6875rem] text-muted-foreground">
                      {item.description}
                    </p>
                  </div>
                  <span className="shrink-0 rounded border border-border/70 bg-muted/40 px-1.5 py-0.5 font-mono text-[0.625rem] text-muted-foreground">
                    {item.shortcutHint}
                  </span>
                </button>
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}
