// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 写作编辑器 `/` Slash Command 浮层菜单（Paper Ink Studio 视觉语言）。
 */

import { useEffect } from "react"
import { useTranslation } from "react-i18next"
import { Sparkles, Terminal } from "lucide-react"
import type { EditorSlashCommand } from "./editor-slash-commands"
import type { WikilinkPopoverPosition } from "./wikilink-autocomplete"

export interface SlashCommandMenuProps {
  readonly commands: readonly EditorSlashCommand[]
  readonly activeIndex: number
  readonly query: string
  readonly position: WikilinkPopoverPosition
  readonly onSelect: (command: EditorSlashCommand) => void
  readonly onHoverIndex: (index: number) => void
  readonly onDismiss: () => void
}

export function SlashCommandMenu({
  commands,
  activeIndex,
  query,
  position,
  onSelect,
  onHoverIndex,
  onDismiss,
}: SlashCommandMenuProps) {
  const { t } = useTranslation()

  useEffect(() => {
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null
      if (target?.closest("[data-slash-command-menu='true']")) return
      onDismiss()
    }
    window.addEventListener("mousedown", handlePointerDown)
    return () => window.removeEventListener("mousedown", handlePointerDown)
  }, [onDismiss])

  return (
    <div
      role="listbox"
      aria-label={t("editor.slash.menuAriaLabel")}
      data-slash-command-menu="true"
      data-testid="slash-command-menu"
      className="fixed z-40 flex w-[300px] max-w-[calc(100vw-24px)] max-h-[calc(100vh-24px)] flex-col overflow-hidden rounded-xl border border-border/85 bg-popover text-popover-foreground elevation-3"
      style={{
        left: position.left,
        top: position.top,
        transform: position.placement === "above" ? "translateY(-100%)" : undefined,
      }}
    >
      <div className="flex items-center justify-between gap-2 border-b border-border/70 bg-muted/35 px-3 py-1.5 text-[0.6875rem] text-muted-foreground">
        <span className="inline-flex items-center gap-1 font-medium text-foreground">
          <Terminal className="h-3 w-3 text-primary" aria-hidden="true" />
          {t("editor.slash.heading")}
        </span>
        <span className="truncate font-mono text-[0.625rem]">
          {query ? `/${query}` : "/..."}
        </span>
      </div>

      {commands.length === 0 ? (
        <div
          data-testid="slash-command-empty"
          className="px-3 py-4 text-center text-xs text-muted-foreground"
        >
          {t("editor.slash.noMatches")}
        </div>
      ) : (
        <ul role="presentation" className="subtle-scroll max-h-56 overflow-y-auto py-1">
          {commands.map((cmd, index) => {
            const active = index === activeIndex
            return (
              <li key={cmd.id} role="presentation">
                <button
                  type="button"
                  role="option"
                  aria-selected={active}
                  data-testid={`slash-command-item-${cmd.id}`}
                  onMouseDown={(event) => event.preventDefault()}
                  onMouseEnter={() => onHoverIndex(index)}
                  onClick={() => onSelect(cmd)}
                  className={`flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs transition-colors ${
                    active
                      ? "bg-accent font-medium text-foreground"
                      : "text-foreground/90 hover:bg-accent/60"
                  }`}
                >
                  {cmd.category === "ai" ? (
                    <Sparkles className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
                  ) : (
                    <Terminal className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                  )}
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-1.5">
                      <span className="truncate">{t(cmd.labelKey)}</span>
                      <code className="shrink-0 font-mono text-[0.625rem] text-muted-foreground">{cmd.command}</code>
                    </span>
                    <span className="block truncate text-[0.625rem] text-muted-foreground">
                      {t(cmd.descriptionKey)}
                    </span>
                  </span>
                </button>
              </li>
            )
          })}
        </ul>
      )}

      <div className="flex items-center justify-between border-t border-border/65 bg-muted/25 px-3 py-1 text-[0.625rem] text-muted-foreground">
        <span>{t("editor.slash.keyboardHint")}</span>
        <span>{t("editor.slash.draftFirstHint")}</span>
      </div>
    </div>
  )
}
