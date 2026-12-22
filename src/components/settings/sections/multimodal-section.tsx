// SPDX-License-Identifier: GPL-3.0-only

import { useId } from "react"
import { useTranslation } from "react-i18next"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { DEFAULT_OLLAMA_URL } from "@/lib/novel-config-defaults"
import type { SettingsDraft, DraftSetter } from "../settings-types"

interface Props {
  draft: SettingsDraft
  setDraft: DraftSetter
}

const PROVIDER_OPTIONS: Array<{ value: SettingsDraft["multimodalProvider"]; label: string }> = [
  { value: "custom", label: "Custom (OpenAI-compat)" },
  { value: "openai", label: "OpenAI" },
  { value: "anthropic", label: "Anthropic" },
  { value: "google", label: "Google (Gemini)" },
  { value: "ollama", label: "Ollama" },
]

/** Pill toggle switch used by multimodal settings rows. */
function PillSwitch({
  checked,
  onChange,
  label,
  showTextState,
}: {
  checked: boolean
  onChange: () => void
  label: string
  showTextState?: boolean
}) {
  const { t } = useTranslation()
  return (
    <button
      type="button"
      onClick={onChange}
      role="switch"
      aria-checked={checked}
      aria-label={label}
      className="ml-3 flex min-h-6 shrink-0 items-center gap-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
    >
      {showTextState && (
        <span
          className={`text-xs font-semibold ${
            checked ? "text-primary" : "text-muted-foreground"
          }`}
        >
          {checked
            ? t("settings.sections.multimodal.stateOn", "ON")
            : t("settings.sections.multimodal.stateOff", "OFF")}
        </span>
      )}
      <span
        className={`relative inline-flex h-6 w-11 items-center rounded-full border-2 border-transparent transition-colors ${
          checked ? "bg-primary" : "bg-muted"
        }`}
      >
        <span
          className={`inline-block h-5 w-5 rounded-full bg-background transition-transform ${
            checked ? "translate-x-5" : "translate-x-0"
          }`}
        />
      </span>
    </button>
  )
}

export function MultimodalSection({ draft, setDraft }: Props) {
  const { t } = useTranslation()
  const baseId = useId()

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-xl font-semibold">{t("settings.sections.multimodal.title", "Image captioning")}</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          {t(
            "settings.sections.multimodal.description",
            "Generate factual captions for images extracted from PDFs / DOCX / PPTX during ingest. Captions are inserted as alt text inside the source markdown — they're what semantic search matches when you search for image content. Cached by image hash so duplicate logos / charts only call the LLM once.",
          )}
        </p>
      </div>

      {/* Master enable toggle — captioning costs one VLM call per image,
          so off by default to avoid surprising token spend. The row uses
          a prominent border + textual ON/OFF indicator alongside the pill
          switch for clarity. */}
      <div
        className={`flex items-center justify-between rounded-md border-2 p-3 transition-colors ${
          draft.multimodalEnabled
            ? "border-primary/40 bg-primary/5"
            : "border-border bg-background"
        }`}
      >
        <div className="min-w-0 flex-1">
          <div className="text-sm font-medium">
            {t("settings.sections.multimodal.enableLabel", "Enable captioning at ingest")}
          </div>
          <div className="text-xs text-muted-foreground">
            {t(
              "settings.sections.multimodal.enableHint",
              "Off: images still get extracted, just no captions. Search won't find them by visual content. On: each new image triggers one vision-LLM call (cached by hash).",
            )}
          </div>
        </div>
        <PillSwitch
          checked={draft.multimodalEnabled}
          onChange={() => setDraft("multimodalEnabled", !draft.multimodalEnabled)}
          label={t("settings.sections.multimodal.enableLabel", "Enable captioning at ingest")}
          showTextState
        />
      </div>

      {draft.multimodalEnabled && (
        <>
          {/* "Use main LLM" shortcut — saves duplicating config when the
              primary model already supports vision input. */}
          <div className="flex items-center justify-between gap-3 rounded-md border p-3">
            <div className="min-w-0 flex-1">
              <div className="text-sm font-medium">
                {t("settings.sections.multimodal.useMainLabel", "Use main LLM for captions")}
              </div>
              <div className="text-xs text-muted-foreground">
                {t(
                  "settings.sections.multimodal.useMainHint",
                  "Reuse the model picked under Settings → LLM provider. Only enable this if that model accepts image input — text-only models will return a 400.",
                )}
              </div>
            </div>
            <PillSwitch
              checked={draft.multimodalUseMainLlm}
              onChange={() => setDraft("multimodalUseMainLlm", !draft.multimodalUseMainLlm)}
              label={t(
                "settings.sections.multimodal.useMainLabel",
                "Use main LLM for captions",
              )}
            />
          </div>

          {!draft.multimodalUseMainLlm && (
            <div className="space-y-4 rounded-md border p-3">
              <div className="text-sm font-medium">
                {t("settings.sections.multimodal.dedicatedHeading", "Dedicated vision endpoint")}
              </div>

              <div className="space-y-2">
                <Label htmlFor={`${baseId}-provider`}>{t("settings.sections.multimodal.provider", "Provider")}</Label>
                <select id={`${baseId}-provider`} className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" value={draft.multimodalProvider} onChange={(e) => setDraft("multimodalProvider", e.target.value as SettingsDraft["multimodalProvider"])}>
                  {PROVIDER_OPTIONS.map((p) => (
                    <option key={p.value} value={p.value}>
                      {p.label}
                    </option>
                  ))}
                </select>
              </div>

              {draft.multimodalProvider === "ollama" && (
                <div className="space-y-2">
                  <Label htmlFor={`${baseId}-ollama-url`}>{t("settings.sections.multimodal.ollamaUrl", "Ollama URL")}</Label>
                  <Input id={`${baseId}-ollama-url`} value={draft.multimodalOllamaUrl} onChange={(e) => setDraft("multimodalOllamaUrl", e.target.value)} placeholder={DEFAULT_OLLAMA_URL} />
                </div>
              )}

              {draft.multimodalProvider === "custom" && (
                <div className="space-y-2">
                  <Label htmlFor={`${baseId}-custom-endpoint`}>{t("settings.sections.multimodal.customEndpoint", "Endpoint URL")}</Label>
                  <Input id={`${baseId}-custom-endpoint`} value={draft.multimodalCustomEndpoint} onChange={(e) => setDraft("multimodalCustomEndpoint", e.target.value)} placeholder="http://localhost:1234/v1" />
                  <p className="text-xs text-muted-foreground">
                    {t(
                      "settings.sections.multimodal.customEndpointHint",
                      "OpenAI-compatible /v1 base. LM Studio, llama.cpp server, vLLM, LocalAI all work.",
                    )}
                  </p>
                </div>
              )}

              <div className="space-y-2">
                <Label htmlFor={`${baseId}-api-key`}>{t("settings.sections.multimodal.apiKey", "API key")}</Label>
                <Input id={`${baseId}-api-key`} type="password" value={draft.multimodalApiKey} onChange={(e) => setDraft("multimodalApiKey", e.target.value)} placeholder={t("settings.sections.multimodal.apiKeyPlaceholder", "Leave blank for local / no-auth endpoints")} />
              </div>

              <div className="space-y-2">
                <Label htmlFor={`${baseId}-model`}>{t("settings.sections.multimodal.model", "Model")}</Label>
                <Input id={`${baseId}-model`} value={draft.multimodalModel} onChange={(e) => setDraft("multimodalModel", e.target.value)} placeholder="e.g. Qwen2.5-VL-7B-Instruct, claude-3-5-sonnet-latest, gemini-2.5-flash" />
                <p className="text-xs text-muted-foreground">
                  {t(
                    "settings.sections.multimodal.modelHint",
                    "Must be a vision-capable model. Text-only models will fail with a 400 / image-not-supported error at first ingest.",
                  )}
                </p>
              </div>
            </div>
          )}

          {/* Concurrency limiter — too many parallel VLM calls on a
              single-GPU server just causes queuing; 4 is a sensible
              default, 8+ only for beefy or hosted endpoints. */}
          <div className="space-y-2 rounded-md border p-3">
            <Label htmlFor={`${baseId}-concurrency`}>{t("settings.sections.multimodal.concurrency", "Concurrent caption requests")}</Label>
            <Input id={`${baseId}-concurrency`}
              type="number"
              min={1}
              max={16}
              step={1}
              value={draft.multimodalConcurrency}
              onChange={(e) => {
                const n = Number(e.target.value)
                /* v8 ignore next -- defensive NaN fallback to default concurrency 4 on number input */
                setDraft("multimodalConcurrency", Number.isFinite(n) ? n : 4)
              }}
            />
            <p className="text-xs text-muted-foreground">
              {t(
                "settings.sections.multimodal.concurrencyHint",
                "How many caption requests run in parallel. 1 = strictly sequential. 4 is a good default for most setups; raise to 8+ only on a beefy GPU or hosted endpoint.",
              )}
            </p>
          </div>

          {/* Cost guardrails — informational panel. */}
          <div className="space-y-1 rounded-md border border-warning/40 bg-warning/5 p-3">
            <div className="text-sm font-medium text-warning-foreground">
              {t("settings.sections.multimodal.costHeading", "Cost guardrails")}
            </div>
            <ul className="ml-4 list-disc space-y-1 text-xs text-muted-foreground">
              <li>
                {t(
                  "settings.sections.multimodal.costPoint1",
                  "Each new image triggers one vision-LLM call (~500-2000 tokens depending on model + thinking mode).",
                )}
              </li>
              <li>
                {t(
                  "settings.sections.multimodal.costPoint2",
                  "Captions are cached by SHA-256 of image bytes. Duplicate logos / shared chart templates across documents only ever incur ONE call.",
                )}
              </li>
              <li>
                {t(
                  "settings.sections.multimodal.costPoint3",
                  "Rust-side filter drops images smaller than 100×100 px and caps at 500 images per source — pathological PDFs can't blow up the bill.",
                )}
              </li>
              <li>
                {t(
                  "settings.sections.multimodal.costPoint4",
                  "Prefer a local vision model (Qwen2.5-VL via LM Studio / Ollama) for bulk ingestion; reserve hosted vision APIs for one-off high-stakes documents.",
                )}
              </li>
            </ul>
          </div>
        </>
      )}
    </div>
  )
}
