// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { useState } from "react"
import { ChevronRight } from "lucide-react"
import { useTranslation } from "react-i18next"
import {
  NAV_ITEMS,
  WRITER_STUDIO_VIEWS,
  isWriterStudioView,
  readWriterStudiosOpen,
  writeWriterStudiosOpen,
  type NavView,
} from "./nav-items"

export interface WriterStudiosDrawerProps {
  activeView: NavView
  onSelectView: (view: NavView) => void
}

/**
 * 作家模式下的「创作工作室（7）」折叠抽屉（P1-1）：
 * 展开后列出 7 项独立创作工作台与工作室（与 WRITER_STUDIO_VIEWS.length 一致），满足默认导航下 <= 2 步直达。
 */
export function WriterStudiosDrawer({ activeView, onSelectView }: WriterStudiosDrawerProps) {
  const { t } = useTranslation()
  const [open, setOpen] = useState<boolean>(() => readWriterStudiosOpen())
  const expanded = open || isWriterStudioView(activeView)

  return (
    <div className="mt-1 border-t pt-1" data-testid="writer-studios-drawer-section">
      <button
        type="button"
        onClick={() => setOpen((prev) => writeWriterStudiosOpen(!prev))}
        data-testid="writer-studios-drawer-toggle"
        aria-expanded={expanded}
        aria-controls="writer-studios-drawer"
        title={t("novel.nav.writerStudiosHint")}
        className="flex h-7 w-full items-center gap-1.5 rounded-lg px-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground"
      >
        <ChevronRight
          className={`h-3 w-3 shrink-0 transition-transform ${expanded ? "rotate-90" : ""}`}
        />
        <span className="min-w-0 flex-1 truncate text-left">
          {t("novel.nav.writerStudiosDrawer")}
        </span>
        <span className="shrink-0 tabular-nums text-[0.6875rem] text-muted-foreground">{WRITER_STUDIO_VIEWS.length}</span>
      </button>
      {expanded && (
        <div
          id="writer-studios-drawer"
          role="region"
          aria-label={t("novel.nav.writerStudiosDrawer")}
          className="mt-0.5 flex flex-col gap-0.5"
        >
          {WRITER_STUDIO_VIEWS.map((view) => {
            const item = NAV_ITEMS.find((entry) => entry.view === view)
            if (!item) return null
            const StudioIcon = item.icon
            return (
              <button
                key={item.view}
                type="button"
                onClick={() => onSelectView(item.view)}
                data-view={item.view}
                data-writer-studio="true"
                title={t(item.labelKey)}
                aria-current={activeView === item.view ? "page" : undefined}
                className={`soft-button flex h-8 w-full items-center gap-2.5 rounded-xl px-2.5 text-left ${
                  activeView === item.view
                    ? "qm-selected"
                    : "text-muted-foreground qm-hover"
                }`}
              >
                <StudioIcon className="h-[1.05rem] w-[1.05rem] shrink-0" />
                <span className="min-w-0 flex-1 truncate text-sm">{t(item.labelKey)}</span>
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}
