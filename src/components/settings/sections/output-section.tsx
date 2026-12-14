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
}

/**
 * Output preferences section: AI response language.
 */
export function OutputSection({ draft, setDraft }: Props) {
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

      <div className="space-y-4">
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
      </div>
    </div>
  )
}
