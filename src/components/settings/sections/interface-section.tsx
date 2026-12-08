// MIT License - Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

import { useEffect, useId, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { Label } from "@/components/ui/label"
import { isAnalyticsEnabled, setAnalyticsEnabled } from "@/lib/analytics"
import { toErrorMessage } from "@/lib/utils"
import { SettingsSwitch } from "../settings-widgets"
import type { SettingsDraft, DraftSetter } from "../settings-types"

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
  const [analyticsEnabled, setAnalyticsEnabledState] = useState(false)
  const [analyticsError, setAnalyticsError] = useState<string | null>(null)
  const hasInteractedAnalyticsRef = useRef(false)
  const mountedRef = useRef(true)
  const toggleEpochRef = useRef(0)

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
