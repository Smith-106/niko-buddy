// MIT License - Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

/** Single source of truth for live application keyboard shortcuts. */
export interface KeyboardShortcutEntry {
  readonly id: string
  readonly keys: string
  readonly labelKey: string
  readonly zhLabel: string
}

/** All 7 live global/workspace shortcuts displayed in UsageGuideSection and HelpView. */
export const KEYBOARD_SHORTCUTS: readonly KeyboardShortcutEntry[] = [
  {
    id: "commandPalette",
    keys: "Ctrl/⌘ + K",
    labelKey: "settings.sections.usageGuide.shortcuts.commandPalette",
    zhLabel: "打开命令面板（搜章节、视图、设置与主题）",
  },
  {
    id: "focusMode",
    keys: "Ctrl/⌘ + \\",
    labelKey: "settings.sections.usageGuide.shortcuts.focusMode",
    zhLabel: "切换专注写作模式",
  },
  {
    id: "aiChat",
    keys: "Ctrl/⌘ + J",
    labelKey: "settings.sections.usageGuide.shortcuts.aiChat",
    zhLabel: "展开 / 收起 AI 对话栏",
  },
  {
    id: "peekDrawer",
    keys: "Ctrl/⌘ + Shift + B",
    labelKey: "settings.sections.usageGuide.shortcuts.peekDrawer",
    zhLabel: "专注模式下切换设定与上下文速览抽屉",
  },
  {
    id: "settings",
    keys: "Ctrl/⌘ + ,",
    labelKey: "settings.sections.usageGuide.shortcuts.settings",
    zhLabel: "打开设置中心",
  },
  {
    id: "save",
    keys: "Ctrl/⌘ + S",
    labelKey: "settings.sections.usageGuide.shortcuts.save",
    zhLabel: "保存当前章节",
  },
  {
    id: "escape",
    keys: "Esc",
    labelKey: "settings.sections.usageGuide.shortcuts.escape",
    zhLabel: "关闭当前弹窗或抽屉",
  },
]

/** Format the shared shortcuts list into a Chinese summary fragment for HelpView. */
export function formatShortcutsSummaryZh(
  shortcuts: readonly KeyboardShortcutEntry[] = KEYBOARD_SHORTCUTS,
): string {
  return shortcuts.map((item) => `${item.keys} ${item.zhLabel}`).join("、")
}
