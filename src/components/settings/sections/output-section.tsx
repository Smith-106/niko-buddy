// MIT License - Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

import { useTranslation } from "react-i18next"
import { Label } from "@/components/ui/label"
import type { SettingsDraft, DraftSetter } from "../settings-types"
import type { OutputLanguage } from "@/stores/wiki-store"
import { OUTPUT_LANGUAGE_OPTIONS as LANGUAGE_OPTIONS } from "@/lib/output-language-options"

interface Props {
  draft: SettingsDraft
  setDraft: DraftSetter
  /** 是否显示历史消息数选择器；设置页挂载时传 false（该项已在小说页编辑）。默认 true。 */
  showHistory?: boolean
}

/** Available history message count presets. */
const HISTORY_OPTIONS = [2, 4, 6, 8, 10, 20]

/**
 * Output preferences section: AI response language and conversation history length.
 */
export function OutputSection({ draft, setDraft, showHistory = true }: Props) {
  const { t } = useTranslation()

  return (
    <div className="@container space-y-6">
      {/* Section header */}
      <div>
        <h2 className="text-xl font-semibold">{t("settings.sections.output.title")}</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          {t("settings.sections.output.description")}
        </p>
      </div>

      <div className={showHistory ? "grid grid-cols-1 gap-4 @[720px]:grid-cols-2" : "space-y-4"}>
        {/* AI output language selector */}
        <div className="space-y-2 rounded-lg border border-border/80 bg-card p-4">
          <Label htmlFor="output-language-select">{t("settings.sections.output.aiLanguage")}</Label>
          <p className="text-xs text-muted-foreground">
            {t("settings.sections.output.aiLanguageHint")}
          </p>
          <select
            id="output-language-select"
            value={draft.outputLanguage}
            onChange={(e) => setDraft("outputLanguage", e.target.value as OutputLanguage)}
            className="w-full max-w-md rounded-md border border-input bg-background px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {LANGUAGE_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>

        {/* History message count picker */}
        {showHistory ? (
          <div className="space-y-2 rounded-lg border border-border/80 bg-card p-4">
            <Label>{t("settings.sections.output.historyLength")}</Label>
            <p className="text-xs text-muted-foreground">
              {t("settings.sections.output.historyHint")}
            </p>
            <div className="flex flex-wrap gap-2">
              {HISTORY_OPTIONS.map((n) => {
                const isActive = draft.maxHistoryMessages === n
                return (
                  <button
                    key={n}
                    type="button"
                    onClick={() => setDraft("maxHistoryMessages", n)}
                    className={`rounded-md border px-3 py-1.5 text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                      isActive
                        ? "border-primary bg-primary text-primary-foreground"
                        : "border-border hover:bg-accent"
                    }`}
                  >
                    {n}
                  </button>
                )
              })}
            </div>
            <p className="text-xs text-muted-foreground">
              {t("settings.sections.output.historyCurrent", {
                count: draft.maxHistoryMessages,
                turns: draft.maxHistoryMessages / 2,
              })}
            </p>
          </div>
        ) : null}
      </div>
    </div>
  )
}
