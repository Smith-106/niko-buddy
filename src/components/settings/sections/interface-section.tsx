// MIT License - Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

import { useEffect, useId, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { Label } from "@/components/ui/label"
import { isAnalyticsEnabled, setAnalyticsEnabled } from "@/lib/analytics"
import { saveTheme } from "@/lib/project-store"
import { applyTheme, type ThemeMode } from "@/lib/theme-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import { useWikiStore } from "@/stores/wiki-store"
import { SettingsSwitch } from "../settings-widgets"
import type { SettingsDraft, DraftSetter } from "../settings-types"

const THEME_SWATCHES: ReadonlyArray<{
  mode: ThemeMode
  labelKey: string
  descKey: string
  defaultLabel: string
  defaultDesc: string
  canvas: string
  card: string
  accent: string
}> = [
  {
    mode: "paper-ink",
    labelKey: "paperInk",
    descKey: "paperInkDesc",
    defaultLabel: "书卷宣纸",
    defaultDesc: "宣纸暖白 + 枯墨 + 印泥朱砂",
    canvas: "oklch(0.942 0.015 84)",
    card: "oklch(0.980 0.008 86)",
    accent: "oklch(0.465 0.108 32)",
  },
  {
    mode: "light",
    labelKey: "light",
    descKey: "lightDesc",
    defaultLabel: "明净浅色",
    defaultDesc: "高对比纯白经典界面",
    canvas: "oklch(0.97 0 0)",
    card: "oklch(1 0 0)",
    accent: "oklch(0.205 0 0)",
  },
  {
    mode: "eye-care",
    labelKey: "eyeCare",
    descKey: "eyeCareDesc",
    defaultLabel: "暖纸护眼",
    defaultDesc: "低蓝光米黄日间护眼",
    canvas: "oklch(0.945 0.024 85)",
    card: "oklch(0.96 0.02 85)",
    accent: "oklch(0.45 0.06 75)",
  },
  {
    mode: "dark",
    labelKey: "dark",
    descKey: "darkDesc",
    defaultLabel: "静夜深色",
    defaultDesc: "柔和炭黑夜间写作",
    canvas: "oklch(0.145 0 0)",
    card: "oklch(0.205 0 0)",
    accent: "oklch(0.922 0 0)",
  },
  {
    mode: "deep-blue",
    labelKey: "deepBlue",
    descKey: "deepBlueDesc",
    defaultLabel: "深蓝护眼",
    defaultDesc: "低眩光深海蓝夜读",
    canvas: "oklch(0.18 0.05 240)",
    card: "oklch(0.22 0.06 238)",
    accent: "oklch(0.65 0.15 240)",
  },
  {
    mode: "system",
    labelKey: "system",
    descKey: "systemDesc",
    defaultLabel: "跟随系统",
    defaultDesc: "自动匹配系统明暗外观",
    canvas: "oklch(0.92 0 0)",
    card: "oklch(0.22 0 0)",
    accent: "oklch(0.55 0 0)",
  },
]

interface Props {
  draft: SettingsDraft
  setDraft: DraftSetter
}

/** Supported UI language options（语言名用各自母语书写，不随界面语言翻译）。 */
const UI_LANGUAGES = [
  { value: "en", label: "English" },
  { value: "zh", label: "中文" },
]

/** Font size scale presets（labelKey 走 i18n，defaultLabel 为中文兜底）。 */
const FONT_SIZE_PRESETS = [
  { labelKey: "small", defaultLabel: "小", value: 0.9 },
  { labelKey: "default", defaultLabel: "默认", value: 1 },
  { labelKey: "large", defaultLabel: "大", value: 1.15 },
  { labelKey: "extraLarge", defaultLabel: "特大", value: 1.3 },
]

const CHOICE_FOCUS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"

type TranslateFn = ReturnType<typeof useTranslation>["t"]

function ThemeAppearanceSection({
  theme,
  onSelectTheme,
  t,
}: {
  theme: ThemeMode
  onSelectTheme: (next: ThemeMode) => void
  t: TranslateFn
}) {
  const themeLabelId = `${useId()}-theme`
  return (
    <div className="space-y-3 rounded-xl border border-border/80 bg-card p-4 elevation-1">
      <div className="space-y-1">
        <span id={themeLabelId} className="block text-sm leading-none font-semibold text-foreground">
          {t("settings.sections.interface.themeLabel", { defaultValue: "书房外观主题" })}
        </span>
        <p className="text-xs text-muted-foreground">
          {t("settings.sections.interface.themeHint", { defaultValue: "切换后立即生效并持久保存。推荐「书卷宣纸」体验温润长篇写作台。" })}
        </p>
      </div>
      <div
        role="group"
        aria-labelledby={themeLabelId}
        className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3"
      >
        {THEME_SWATCHES.map((item) => {
          const isActive = theme === item.mode
          return (
            <button
              key={item.mode}
              type="button"
              data-testid={`theme-swatch-${item.mode}`}
              aria-pressed={isActive}
              onClick={() => onSelectTheme(item.mode)}
              className={`flex items-center gap-3 rounded-xl border p-3 text-left transition-colors ${CHOICE_FOCUS} ${
                isActive
                  ? "border-primary bg-accent/60 text-foreground"
                  : "border-border/80 bg-background/60 hover:bg-accent/40"
              }`}
            >
              <span
                aria-hidden="true"
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-border/70"
                style={{ backgroundColor: item.canvas }}
              >
                <span
                  className="flex h-5 w-5 items-center justify-center rounded-full border border-border/50"
                  style={{ backgroundColor: item.card }}
                >
                  <span
                    className="h-2.5 w-2.5 rounded-full"
                    style={{ backgroundColor: item.accent }}
                  />
                </span>
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-semibold text-foreground">
                  {t(`settings.sections.interface.themes.${item.labelKey}`, { defaultValue: item.defaultLabel })}
                </span>
                <span className="mt-0.5 block truncate text-xs text-muted-foreground">
                  {t(`settings.sections.interface.themes.${item.descKey}`, { defaultValue: item.defaultDesc })}
                </span>
              </span>
            </button>
          )
        })}
      </div>
    </div>
  )
}

function LanguageSelectorSection({
  uiLanguage,
  onSelectLanguage,
  t,
}: {
  uiLanguage: SettingsDraft["uiLanguage"]
  onSelectLanguage: (lang: string) => void
  t: TranslateFn
}) {
  const languageLabelId = `${useId()}-language`
  return (
    <div className="space-y-2">
      <span id={languageLabelId} className="block text-sm leading-none font-medium">
        {t("settings.sections.interface.uiLanguage")}
      </span>
      <div role="group" aria-labelledby={languageLabelId} className="flex flex-wrap gap-2">
        {UI_LANGUAGES.map((lang) => {
          const isActive = uiLanguage === lang.value
          return (
            <button
              key={lang.value}
              type="button"
              lang={lang.value}
              aria-pressed={isActive}
              onClick={() => onSelectLanguage(lang.value)}
              className={`rounded-md border px-3 py-1.5 text-sm transition-colors ${CHOICE_FOCUS} ${
                isActive
                  ? "border-primary bg-primary text-primary-foreground"
                  : "border-border hover:bg-accent"
              }`}
            >
              {lang.label}
            </button>
          )
        })}
      </div>
      <p className="text-xs text-muted-foreground">
        {t("settings.sections.interface.uiLanguageHint")}
      </p>
    </div>
  )
}

function FontSizeSection({
  uiFontSizeScale,
  onChangeScale,
  t,
}: {
  uiFontSizeScale: number
  onChangeScale: (scale: number) => void
  t: TranslateFn
}) {
  const ids = useId()
  const fontSliderId = `${ids}-font-size`
  const fontHintId = `${ids}-font-hint`
  const scalePercent = Math.round(uiFontSizeScale * 100)

  return (
    <div className="space-y-3 rounded-lg border p-4">
      <div className="flex items-center justify-between">
        <Label htmlFor={fontSliderId}>{t("settings.sections.interface.fontSize")}</Label>
        <span className="text-xs text-muted-foreground">{scalePercent}%</span>
      </div>
      <input
        id={fontSliderId}
        type="range"
        min={85}
        max={130}
        step={5}
        value={scalePercent}
        onChange={(e) => onChangeScale(Number(e.target.value) / 100)}
        className="h-6 w-full cursor-pointer accent-primary"
        aria-describedby={fontHintId}
      />
      <div
        role="group"
        aria-label={t("settings.sections.interface.fontSizePresets", { defaultValue: "字号预设" })}
        className="flex flex-wrap gap-2"
      >
        {FONT_SIZE_PRESETS.map((preset) => {
          const isActive = Math.abs(uiFontSizeScale - preset.value) < 0.001
          return (
            <button
              key={preset.value}
              type="button"
              aria-pressed={isActive}
              onClick={() => onChangeScale(preset.value)}
              className={`rounded-md border px-3 py-1.5 text-sm transition-colors ${CHOICE_FOCUS} ${
                isActive
                  ? "border-primary bg-primary text-primary-foreground"
                  : "border-border hover:bg-accent"
              }`}
            >
              {t(`settings.sections.interface.fontPresets.${preset.labelKey}`, { defaultValue: preset.defaultLabel })}
            </button>
          )
        })}
      </div>
      <p id={fontHintId} className="text-xs text-muted-foreground">
        {t("settings.sections.interface.fontSizeHint", { defaultValue: "调整整个应用的字号，保存后立即生效。" })}
      </p>
    </div>
  )
}

function AnalyticsOptInSection({
  analyticsEnabled,
  analyticsError,
  onToggleAnalytics,
  t,
}: {
  analyticsEnabled: boolean
  analyticsError: string | null
  onToggleAnalytics: (next: boolean) => void
  t: TranslateFn
}) {
  const ids = useId()
  const analyticsSwitchId = `${ids}-analytics`
  const analyticsLabelId = `${ids}-analytics-label`
  const analyticsHintId = `${ids}-analytics-hint`

  return (
    <div className="space-y-2 rounded-lg border p-4">
      <div className="flex items-center justify-between gap-4">
        <div className="space-y-1">
          <Label id={analyticsLabelId} htmlFor={analyticsSwitchId}>
            {t("settings.sections.interface.analyticsLabel", {
              defaultValue: "匿名产品遥测",
            })}
          </Label>
          <p id={analyticsHintId} className="text-xs text-muted-foreground">
            {t("settings.sections.interface.analyticsHint", {
              defaultValue:
                "默认关闭；手动开启后仅发送匿名随机设备标识与启动/在线心跳，用于统计活跃规模；不包含任何写作内容、文件名或 API 密钥。开启或关闭均立即生效，无需重启。",
            })}
          </p>
        </div>
        <SettingsSwitch
          id={analyticsSwitchId}
          checked={analyticsEnabled}
          onCheckedChange={onToggleAnalytics}
          labelledBy={analyticsLabelId}
          describedBy={analyticsHintId}
        />
      </div>
      {analyticsError ? (
        <p className="text-xs text-destructive" role="alert">
          {t("settings.sections.interface.analyticsError", {
            message: analyticsError,
            defaultValue: `保存匿名遥测设置失败：${analyticsError}`,
          })}
        </p>
      ) : null}
    </div>
  )
}

/**
 * Interface settings section: UI language and font size configuration.
 */
export function InterfaceSection({ draft, setDraft }: Props) {
  const { t } = useTranslation()
  const theme = useWikiStore((s) => s.theme)
  const setTheme = useWikiStore((s) => s.setTheme)
  const [analyticsEnabled, setAnalyticsEnabledState] = useState(false)
  const [analyticsError, setAnalyticsError] = useState<string | null>(null)
  const hasInteractedAnalyticsRef = useRef(false)
  const mountedRef = useRef(true)
  const toggleEpochRef = useRef(0)

  const handleSelectTheme = (next: ThemeMode) => {
    setTheme(next)
    applyTheme(next)
    void saveTheme(next).catch((error) => {
      logger.warn("InterfaceSection", "saveTheme failed", { theme: next, error: toErrorMessage(error) })
    })
  }

  useEffect(() => {
    mountedRef.current = true
    let cancelled = false
    void isAnalyticsEnabled().then((enabled) => {
      if (!cancelled && !hasInteractedAnalyticsRef.current) {
        setAnalyticsEnabledState(enabled)
      }
    })
    return () => {
      cancelled = true
      mountedRef.current = false
    }
  }, [])

  const handleToggleAnalytics = async (next: boolean) => {
    hasInteractedAnalyticsRef.current = true
    const op = ++toggleEpochRef.current
    const prev = analyticsEnabled
    setAnalyticsEnabledState(next)
    setAnalyticsError(null)
    try {
      await setAnalyticsEnabled(next)
    } catch (error) {
      if (!mountedRef.current || op !== toggleEpochRef.current) return
      setAnalyticsEnabledState(prev)
      setAnalyticsError(toErrorMessage(error))
    }
  }

  return (
    <div className="space-y-6">
      {/* Section header */}
      <div>
        <h2 className="text-xl font-semibold">{t("settings.sections.interface.title")}</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          {t("settings.sections.interface.description")}
        </p>
      </div>

      {/* Appearance theme swatches */}
      <ThemeAppearanceSection
        theme={theme}
        onSelectTheme={handleSelectTheme}
        t={t}
      />

      {/* UI language selector */}
      <LanguageSelectorSection
        uiLanguage={draft.uiLanguage}
        onSelectLanguage={(lang) => setDraft("uiLanguage", lang)}
        t={t}
      />

      {/* Font size slider + presets */}
      <FontSizeSection
        uiFontSizeScale={draft.uiFontSizeScale}
        onChangeScale={(scale) => setDraft("uiFontSizeScale", scale)}
        t={t}
      />

      {/* Anonymous product telemetry opt-in switch (persists & takes effect immediately) */}
      <AnalyticsOptInSection
        analyticsEnabled={analyticsEnabled}
        analyticsError={analyticsError}
        onToggleAnalytics={(next) => {
          void handleToggleAnalytics(next)
        }}
        t={t}
      />
    </div>
  )
}
