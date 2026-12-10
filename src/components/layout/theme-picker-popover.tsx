// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 统一 6 主题选色弹层（供 TitleBar 与 IconSidebar 共用，消除“当前/下一主题图标”分歧）。
 */

import { useState } from "react"
import { useTranslation } from "react-i18next"
import { Popover } from "@base-ui/react/popover"
import { Check, Eye, Feather, Monitor, Moon, Palette, Sun } from "lucide-react"
import { useWikiStore } from "@/stores/wiki-store"
import { saveTheme } from "@/lib/project-store"
import { applyTheme, type ThemeMode } from "@/lib/theme-utils"

interface ThemeOptionSpec {
  readonly id: ThemeMode
  readonly labelKey: string
  readonly swatchBg: string
  readonly swatchAccent: string
}

export const THEME_OPTIONS: readonly ThemeOptionSpec[] = [
  { id: "system", labelKey: "theme.option.system", swatchBg: "oklch(0.955 0.014 78)", swatchAccent: "oklch(0.26 0.012 65)" },
  { id: "paper-ink", labelKey: "theme.option.paperInk", swatchBg: "oklch(0.955 0.014 78)", swatchAccent: "oklch(0.49 0.125 27)" },
  { id: "light", labelKey: "theme.option.light", swatchBg: "oklch(0.99 0.002 90)", swatchAccent: "oklch(0.28 0.015 250)" },
  { id: "dark", labelKey: "theme.option.dark", swatchBg: "oklch(0.18 0.008 260)", swatchAccent: "oklch(0.68 0.14 250)" },
  { id: "deep-blue", labelKey: "theme.option.deepBlue", swatchBg: "oklch(0.20 0.032 250)", swatchAccent: "oklch(0.72 0.12 220)" },
  { id: "eye-care", labelKey: "theme.option.eyeCare", swatchBg: "oklch(0.94 0.025 92)", swatchAccent: "oklch(0.48 0.09 145)" },
]

export function renderThemeGlyph(theme: string, sizeClass = "h-4 w-4") {
  switch (theme) {
    case "paper-ink": return <Feather className={sizeClass} aria-hidden="true" />
    case "light": return <Sun className={sizeClass} aria-hidden="true" />
    case "dark": return <Moon className={sizeClass} aria-hidden="true" />
    case "deep-blue": return <Palette className={sizeClass} aria-hidden="true" />
    case "eye-care": return <Eye className={sizeClass} aria-hidden="true" />
    default: return <Monitor className={sizeClass} aria-hidden="true" />
  }
}

export interface ThemePickerPopoverProps {
  variant: "icon" | "sidebar"
  align?: "start" | "center" | "end"
  side?: "top" | "bottom" | "left" | "right"
}

export function ThemePickerPopover({
  variant,
  align = "end",
  side = "bottom",
}: ThemePickerPopoverProps) {
  const { t } = useTranslation()
  const theme = useWikiStore((s) => s.theme)
  const setTheme = useWikiStore((s) => s.setTheme)
  const [open, setOpen] = useState(false)

  const currentSpec = THEME_OPTIONS.find((item) => item.id === theme) ?? THEME_OPTIONS[0]

  const handleSelect = (next: ThemeMode) => {
    setTheme(next)
    void saveTheme(next)
    applyTheme(next)
    setOpen(false)
  }

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger
        type="button"
        data-testid={variant === "icon" ? "titlebar-theme-picker" : "sidebar-theme-picker"}
        title={t("theme.switch")}
        aria-label={t("theme.switch")}
        className={
          variant === "icon"
            ? "soft-button flex h-7 shrink-0 items-center justify-center gap-1.5 rounded-xl px-2 text-muted-foreground hover:bg-accent/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            : "soft-button flex h-8 w-full items-center gap-2 rounded-xl px-2.5 text-left text-muted-foreground hover:bg-accent/50 hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        }
      >
        {renderThemeGlyph(theme, variant === "icon" ? "h-4 w-4 shrink-0" : "h-[1.125rem] w-[1.125rem] shrink-0")}
        {variant === "icon" && (
          <span className="hidden whitespace-nowrap text-xs lg:inline">
            {t(currentSpec.labelKey)}
          </span>
        )}
        {variant === "sidebar" && (
          <>
            <span className="shrink-0 whitespace-nowrap text-sm">{t("theme.shortLabel")}</span>
            <span className="ml-auto truncate text-xs text-muted-foreground/80">
              {t(currentSpec.labelKey)}
            </span>
          </>
        )}
      </Popover.Trigger>

      <Popover.Portal>
        <Popover.Positioner side={side} align={align} sideOffset={6} className="z-50">
          <Popover.Popup
            role="menu"
            aria-label={t("theme.pickerAria")}
            data-testid="theme-picker-menu"
            className="w-48 rounded-xl border border-border/80 bg-popover p-1.5 text-popover-foreground elevation-3 outline-none data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95"
          >
            {THEME_OPTIONS.map((option) => {
              const selected = theme === option.id
              return (
                <button
                  key={option.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={selected}
                  data-testid={`theme-option-${option.id}`}
                  onClick={() => handleSelect(option.id)}
                  className={`flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                    selected
                      ? "bg-accent font-semibold text-foreground"
                      : "text-muted-foreground hover:bg-accent/55 hover:text-foreground"
                  }`}
                >
                  <span
                    aria-hidden="true"
                    className="relative inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full border border-border/70"
                    style={{ backgroundColor: option.swatchBg }}
                  >
                    <span
                      className="h-1.5 w-1.5 rounded-full"
                      style={{ backgroundColor: option.swatchAccent }}
                    />
                  </span>
                  <span className="min-w-0 flex-1 truncate">{t(option.labelKey)}</span>
                  {selected && <Check className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />}
                </button>
              )
            })}
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  )
}
