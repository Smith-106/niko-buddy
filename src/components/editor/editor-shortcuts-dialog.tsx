// SPDX-License-Identifier: GPL-3.0-only
import { useEffect } from "react"
import { useTranslation } from "react-i18next"
import { Keyboard } from "lucide-react"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"

function isEditableEventTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  const tag = target.tagName
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true
  if (target.isContentEditable || target.getAttribute("contenteditable") === "true") return true
  return Boolean(target.closest("[contenteditable='true']"))
}

function hasBlockingModalOrLock(): boolean {
  if (document.querySelector('[data-testid="app-lock-overlay"]')) return true
  const dialogs = document.querySelectorAll('[role="dialog"], [role="alertdialog"]')
  for (const dialog of dialogs) {
    if (dialog.getAttribute("data-testid") === "editor-shortcuts-dialog") continue
    if (dialog.closest('[aria-hidden="true"]')) continue
    return true
  }
  return false
}

/**
 * 全局快捷键速查弹窗触发钩子：
 * - 非输入态按 `Shift+?` 打开/关闭；
 * - 任意位置（含编辑器内部）按 `Ctrl+/` 或 `Cmd+/` 打开/关闭；
 * - 严格忽略 IME 组合态按键，且在应用锁屏或其它模态对话框打开时静默让位。
 */
export function useEditorShortcutsHotkey(params: { onToggle: () => void }): void {
  const { onToggle } = params

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return
      if (hasBlockingModalOrLock()) return

      const isCtrlSlash =
        (event.ctrlKey || event.metaKey) &&
        !event.altKey &&
        !event.shiftKey &&
        event.key === "/"
      if (isCtrlSlash) {
        event.preventDefault()
        onToggle()
        return
      }

      const isShiftQuestion =
        event.key === "?" &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey
      if (isShiftQuestion && !isEditableEventTarget(event.target)) {
        event.preventDefault()
        onToggle()
      }
    }

    window.addEventListener("keydown", handleKeyDown)
    return () => window.removeEventListener("keydown", handleKeyDown)
  }, [onToggle])
}

interface ShortcutRow {
  keys: string[]
  altKeys?: string[]
  description: string
}

interface ShortcutGroup {
  title: string
  rows: ShortcutRow[]
}

export interface EditorShortcutsDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
}

export function EditorShortcutsDialog({ open, onOpenChange }: EditorShortcutsDialogProps) {
  const { t } = useTranslation()

  const groups: ShortcutGroup[] = [
    {
      title: t("editor.shortcuts.groupEditing"),
      rows: [
        {
          keys: ["Ctrl", "Z"],
          description: t("editor.shortcuts.undo"),
        },
        {
          keys: ["Ctrl", "Shift", "Z"],
          description: t("editor.shortcuts.redo"),
        },
        {
          keys: ["Ctrl", "F"],
          description: t("editor.shortcuts.find"),
        },
        {
          keys: ["Ctrl", "H"],
          description: t("editor.shortcuts.replace"),
        },
      ],
    },
    {
      title: t("editor.shortcuts.groupFormatting"),
      rows: [
        {
          keys: ["Ctrl", "B"],
          description: t("editor.shortcuts.bold"),
        },
        {
          keys: ["Ctrl", "I"],
          description: t("editor.shortcuts.italic"),
        },
      ],
    },
    {
      title: t("editor.shortcuts.groupAiCommands"),
      rows: [
        {
          keys: ["Ctrl", "Shift", "K"],
          description: t("editor.shortcuts.inlineAi"),
        },
        {
          keys: ["/"],
          description: t("editor.shortcuts.slashCommands"),
        },
        {
          keys: ["[["],
          description: t("editor.shortcuts.wikilink"),
        },
      ],
    },
    {
      title: t("editor.shortcuts.groupView"),
      rows: [
        {
          keys: ["Split"],
          description: t("editor.shortcuts.splitReference"),
        },
        {
          keys: ["Ctrl", "\\"],
          description: t("editor.shortcuts.focusMode"),
        },
        {
          keys: ["Shift", "?"],
          altKeys: ["Ctrl", "/"],
          description: t("editor.shortcuts.cheatsheet"),
        },
      ],
    },
  ]

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        data-testid="editor-shortcuts-dialog"
        className="sm:max-w-xl"
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Keyboard className="h-4 w-4 text-primary" aria-hidden="true" />
            {t("editor.shortcuts.dialogTitle")}
          </DialogTitle>
          <DialogDescription>
            {t("editor.shortcuts.dialogDescription")}
          </DialogDescription>
        </DialogHeader>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          {groups.map((group) => (
            <section key={group.title} className="flex flex-col gap-2">
              <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                {group.title}
              </h3>
              <ul className="flex flex-col gap-1.5">
                {group.rows.map((row) => (
                  <li
                    key={row.description}
                    className="flex items-center justify-between gap-2 rounded-md border border-border/60 bg-muted/20 px-2.5 py-1.5 text-xs"
                  >
                    <span className="min-w-0 text-foreground">{row.description}</span>
                    <span className="flex shrink-0 items-center gap-0.5">
                      {row.keys.map((key, idx) => (
                        <kbd
                          key={`${key}-${idx}`}
                          className="rounded border border-border bg-background px-1.5 py-0.5 font-mono text-[0.6875rem] font-medium text-foreground shadow-xs"
                        >
                          {key}
                        </kbd>
                      ))}
                      {row.altKeys ? (
                        <>
                          <span className="px-0.5 text-[0.625rem] text-muted-foreground">/</span>
                          {row.altKeys.map((key, idx) => (
                            <kbd
                              key={`alt-${key}-${idx}`}
                              className="rounded border border-border bg-background px-1.5 py-0.5 font-mono text-[0.6875rem] font-medium text-foreground shadow-xs"
                            >
                              {key}
                            </kbd>
                          ))}
                        </>
                      ) : null}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      </DialogContent>
    </Dialog>
  )
}
