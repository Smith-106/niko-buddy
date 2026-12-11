// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * 主题目录与切换提交单一真源（SSOT）：
 * - 色票 OKLCH 令牌严格对齐 `src/index.css` 中各主题语义变量；
 * - 统一承载标题栏/侧栏选色弹层、设置面板色票卡与命令面板的元数据与 i18n 键；
 * - 独立于 `theme-utils.ts` 存放目录与持久化日志封装，避免循环依赖并兼容仅 mock `applyTheme` 的外围布局单测。
 */

import { saveTheme } from "@/lib/project-store"
import { logger, toErrorMessage } from "@/lib/utils"

export type ThemeMode = "light" | "dark" | "deep-blue" | "eye-care" | "paper-ink" | "system"
export type AppTheme = ThemeMode
export type EffectiveThemeMode = Exclude<ThemeMode, "system">

export interface ThemeCatalogEntry {
  readonly id: ThemeMode
  /** 标题栏/侧栏选色弹层短标签键（`theme.option.*`） */
  readonly pickerLabelKey: string
  /** 设置面板界面主题卡标题与说明键（`settings.sections.interface.themes.*`） */
  readonly settingsLabelKey: string
  readonly settingsDescKey: string
  readonly defaultLabel: string
  readonly defaultDesc: string
  /** 命令面板条目键、兜底文案与检索别名 */
  readonly paletteLabelKey: string
  readonly paletteFallback: string
  readonly paletteAliases: string
  /** 与 `src/index.css` 对齐的 OKLCH 色票预览（背景、卡片、强调色） */
  readonly canvas: string
  readonly card: string
  readonly accent: string
}

/** 规范 6 主题目录（与 `src/index.css` 中 `.paper-ink` / `:root` / `.eye-care` / `.dark` / `.deep-blue` 令牌对齐）。 */
export const THEME_CATALOG: readonly ThemeCatalogEntry[] = [
  {
    id: "paper-ink",
    pickerLabelKey: "theme.option.paperInk",
    settingsLabelKey: "settings.sections.interface.themes.paperInk",
    settingsDescKey: "settings.sections.interface.themes.paperInkDesc",
    defaultLabel: "书卷宣纸",
    defaultDesc: "宣纸暖白 + 枯墨 + 印泥朱砂",
    paletteLabelKey: "commandPalette.themePaperInk",
    paletteFallback: "主题：书卷宣纸",
    paletteAliases: "theme paper ink editorial scroll cinnabar 书卷 宣纸 水墨 印泥",
    canvas: "oklch(0.942 0.015 84)",
    card: "oklch(0.980 0.008 86)",
    accent: "oklch(0.465 0.108 32)",
  },
  {
    id: "light",
    pickerLabelKey: "theme.option.light",
    settingsLabelKey: "settings.sections.interface.themes.light",
    settingsDescKey: "settings.sections.interface.themes.lightDesc",
    defaultLabel: "明净浅色",
    defaultDesc: "高对比纯白经典界面",
    paletteLabelKey: "commandPalette.themeLight",
    paletteFallback: "主题：浅色模式",
    paletteAliases: "theme light day 浅色 明亮 白色",
    canvas: "oklch(0.97 0 0)",
    card: "oklch(1 0 0)",
    accent: "oklch(0.205 0 0)",
  },
  {
    id: "eye-care",
    pickerLabelKey: "theme.option.eyeCare",
    settingsLabelKey: "settings.sections.interface.themes.eyeCare",
    settingsDescKey: "settings.sections.interface.themes.eyeCareDesc",
    defaultLabel: "暖纸护眼",
    defaultDesc: "低蓝光米黄日间护眼",
    paletteLabelKey: "commandPalette.themeEyeCare",
    paletteFallback: "主题：暖纸护眼",
    paletteAliases: "theme eye care warm paper sepia 暖纸 护眼",
    canvas: "oklch(0.945 0.024 85)",
    card: "oklch(0.96 0.02 85)",
    accent: "oklch(0.45 0.06 75)",
  },
  {
    id: "dark",
    pickerLabelKey: "theme.option.dark",
    settingsLabelKey: "settings.sections.interface.themes.dark",
    settingsDescKey: "settings.sections.interface.themes.darkDesc",
    defaultLabel: "静夜深色",
    defaultDesc: "柔和炭黑夜间写作",
    paletteLabelKey: "commandPalette.themeDark",
    paletteFallback: "主题：深色模式",
    paletteAliases: "theme dark night 深色 暗色 夜间",
    canvas: "oklch(0.145 0 0)",
    card: "oklch(0.205 0 0)",
    accent: "oklch(0.922 0 0)",
  },
  {
    id: "deep-blue",
    pickerLabelKey: "theme.option.deepBlue",
    settingsLabelKey: "settings.sections.interface.themes.deepBlue",
    settingsDescKey: "settings.sections.interface.themes.deepBlueDesc",
    defaultLabel: "深蓝护眼",
    defaultDesc: "低眩光深海蓝夜读",
    paletteLabelKey: "commandPalette.themeDeepBlue",
    paletteFallback: "主题：深蓝护眼",
    paletteAliases: "theme deep blue eye 深蓝 护眼",
    canvas: "oklch(0.18 0.05 240)",
    card: "oklch(0.22 0.06 238)",
    accent: "oklch(0.65 0.15 240)",
  },
  {
    id: "system",
    pickerLabelKey: "theme.option.system",
    settingsLabelKey: "settings.sections.interface.themes.system",
    settingsDescKey: "settings.sections.interface.themes.systemDesc",
    defaultLabel: "跟随系统",
    defaultDesc: "自动匹配系统明暗外观",
    paletteLabelKey: "commandPalette.themeSystem",
    paletteFallback: "主题：跟随系统",
    paletteAliases: "theme system auto 跟随系统 自动主题",
    canvas: "oklch(0.92 0 0)",
    card: "oklch(0.22 0 0)",
    accent: "oklch(0.55 0 0)",
  },
]

export interface CommitThemeChangeDeps {
  readonly setTheme?: (theme: ThemeMode) => void
  readonly applyTheme?: (theme: ThemeMode) => void
  readonly saveTheme?: (theme: ThemeMode) => Promise<void> | void
  readonly source?: string
}

/**
 * 统一提交主题切换：更新 store → 立即应用 DOM 样式 → 异步持久化并在失败时通过 `logger.warn` 记录告警。
 */
export function commitThemeChange(theme: ThemeMode, deps: CommitThemeChangeDeps = {}): void {
  deps.setTheme?.(theme)
  deps.applyTheme?.(theme)
  const persist = deps.saveTheme ?? saveTheme
  const source = deps.source ?? "theme"
  try {
    void Promise.resolve(persist(theme)).catch((error: unknown) => {
      logger.warn(source, "saveTheme failed", {
        theme,
        error: toErrorMessage(error),
      })
    })
  } catch (error: unknown) {
    logger.warn(source, "saveTheme failed", {
      theme,
      error: toErrorMessage(error),
    })
  }
}
