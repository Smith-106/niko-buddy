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

/**
 * 全局快捷键速查弹窗触发钩子：
 * - 非输入态按 `Shift+?` 打开/关闭；
 * - 任意位置（含编辑器内部）按 `Ctrl+/` 或 `Cmd+/` 打开/关闭；
 * - 严格忽略 IME 组合态按键。
 */
export function useEditorShortcutsHotkey(params: { onToggle: () => void }): void {
  const { onToggle } = params

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return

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
      title: t("editor.shortcuts.groupEditing", { defaultValue: "编辑与查找" }),
      rows: [
        {
          keys: ["Ctrl", "Z"],
          description: t("editor.shortcuts.undo", { defaultValue: "撤销（支持按停顿合并，最多 500 步）" }),
        },
        {
          keys: ["Ctrl", "Shift", "Z"],
          description: t("editor.shortcuts.redo", { defaultValue: "重做" }),
        },
        {
          keys: ["Ctrl", "F"],
          description: t("editor.shortcuts.find", { defaultValue: "章节内查找" }),
        },
        {
          keys: ["Ctrl", "H"],
          description: t("editor.shortcuts.replace", { defaultValue: "章节内查找并替换" }),
        },
      ],
    },
    {
      title: t("editor.shortcuts.groupFormatting", { defaultValue: "Markdown 格式" }),
      rows: [
        {
          keys: ["Ctrl", "B"],
          description: t("editor.shortcuts.bold", { defaultValue: "加粗选区 (**text**)" }),
        },
        {
          keys: ["Ctrl", "I"],
          description: t("editor.shortcuts.italic", { defaultValue: "斜体选区 (*text*)" }),
        },
      ],
    },
    {
      title: t("editor.shortcuts.groupAiCommands", { defaultValue: "AI 与快捷命令" }),
      rows: [
        {
          keys: ["Ctrl", "Shift", "K"],
          description: t("editor.shortcuts.inlineAi", { defaultValue: "选中正文自由指令 AI 改写 (Draft-first)" }),
        },
        {
          keys: ["/"],
          description: t("editor.shortcuts.slashCommands", { defaultValue: "呼出斜杠写作命令菜单" }),
        },
        {
          keys: ["[["],
          description: t("editor.shortcuts.wikilink", { defaultValue: "呼出双链百科联想补全" }),
        },
      ],
    },
    {
      title: t("editor.shortcuts.groupView", { defaultValue: "视图与导航" }),
      rows: [
        {
          keys: ["Split"],
          description: t("editor.shortcuts.splitReference", { defaultValue: "分屏对照（工具栏开关）" }),
        },
        {
          keys: ["Focus"],
          description: t("editor.shortcuts.focusMode", { defaultValue: "专注模式（工具栏/标题栏开关）" }),
        },
        {
          keys: ["Shift", "?"],
          description: t("editor.shortcuts.cheatsheet", { defaultValue: "打开快捷键说明" }),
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
            {t("editor.shortcuts.dialogTitle", { defaultValue: "编辑器与写作快捷键" })}
          </DialogTitle>
          <DialogDescription>
            {t("editor.shortcuts.dialogDescription", {
              defaultValue: "在 macOS 上可使用 ⌘ 替代 Ctrl。在非输入状态下按 Shift+? 或在编辑区按 Ctrl+/ 可随时呼出。",
            })}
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
                      {row.keys.map((key) => (
                        <kbd
                          key={key}
                          className="rounded border border-border bg-background px-1.5 py-0.5 font-mono text-[11px] font-medium text-foreground shadow-xs"
                        >
                          {key}
                        </kbd>
                      ))}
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
