// MIT License - Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

import { useEffect, useRef, useState } from "react"
import { ChevronDown, ChevronRight } from "lucide-react"
import { useTranslation } from "react-i18next"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  useWikiStore,
  type SearchApiConfig,
  type SearchProvider,
  type SearchProviderOverride,
} from "@/stores/wiki-store"
import { selectSearchSlice } from "@/stores/store-config-slices"
import { SettingsSwitch } from "../settings-widgets"
import { saveSearchApiConfig } from "@/lib/project-store"
import { SEARXNG_CATEGORY_OPTIONS, SERPAPI_ENGINE_OPTIONS, resolveSearchConfig } from "@/lib/web-search"
import { logger, toErrorMessage } from "@/lib/utils"
import { useDebouncedPersist } from "@/hooks/use-debounced-persist"

/** Supported search provider definitions. */
const SEARCH_PROVIDERS = [
  {
    id: "tavily",
    label: "Tavily",
    hint: "General web search for Deep Research",
    keyPlaceholder: "Enter your Tavily API key (tavily.com)",
    needsApiKey: true,
  },
  {
    id: "serpapi",
    label: "SerpApi",
    hint: "Google, Bing, DuckDuckGo, Scholar, News, Images, Videos, YouTube",
    keyPlaceholder: "Enter your SerpApi API key (serpapi.com)",
    needsApiKey: true,
  },
  {
    id: "searxng",
    label: "SearXNG",
    hint: "Self-hosted metasearch via the SearXNG JSON API",
    urlPlaceholder: "https://search.example.com",
    needsApiKey: false,
  },
] as const

function useWebSearchPersistence(
  resolvedConfig: SearchApiConfig,
  setSearchApiConfig: (next: SearchApiConfig) => void,
) {
  const [savedId, setSavedId] = useState<string | null>(null)
  const mountedRef = useRef(true)
  const savedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const persistQueueRef = useRef<Promise<void>>(Promise.resolve())
  const configRef = useRef(resolvedConfig)
  configRef.current = resolvedConfig

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (savedTimerRef.current) {
        clearTimeout(savedTimerRef.current)
        savedTimerRef.current = null
      }
    }
  }, [])

  function enqueueDiskSave(next: SearchApiConfig) {
    persistQueueRef.current = persistQueueRef.current
      .then(() => saveSearchApiConfig(next))
      .catch((err) => {
        logger.warn("WebSearchSection", "saveSearchApiConfig failed", { error: toErrorMessage(err) })
      })
  }

  const debouncedDiskSave = useDebouncedPersist<SearchApiConfig>(enqueueDiskSave, 150)

  function persist(next: SearchApiConfig, debounced = false) {
    configRef.current = next
    setSearchApiConfig(next)
    if (debounced) {
      debouncedDiskSave.schedule(next)
      return
    }
    debouncedDiskSave.cancel()
    enqueueDiskSave(next)
  }

  function updateProvider(id: Exclude<SearchProvider, "none">, patch: SearchProviderOverride) {
    const base = configRef.current
    /* v8 ignore next */
    const currentConfigs = base.providerConfigs ?? {}
    const merged = { ...(currentConfigs[id] ?? {}), ...patch }
    const next = resolveSearchConfig({ ...base, providerConfigs: { ...currentConfigs, [id]: merged } })
    persist(next, true)
    setSavedId(id)
    if (savedTimerRef.current) clearTimeout(savedTimerRef.current)
    savedTimerRef.current = setTimeout(() => {
      savedTimerRef.current = null
      if (mountedRef.current) setSavedId(null)
    }, 1500)
  }

  function toggleActive(id: Exclude<SearchProvider, "none">) {
    const base = configRef.current
    const nextProvider = base.provider === id ? "none" : id
    persist(resolveSearchConfig({ ...base, provider: nextProvider }))
  }

  return { savedId, updateProvider, toggleActive }
}

/**
 * Web search provider configuration section for Deep Research.
 * Supports Tavily, SerpApi, and self-hosted SearXNG instances.
 */
export function WebSearchSection() {
  const { t } = useTranslation()
  const searchApiConfig = useWikiStore(selectSearchSlice)
  const setSearchApiConfig = useWikiStore((s) => s.setSearchApiConfig)
  const resolvedConfig = resolveSearchConfig(searchApiConfig)
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const { savedId, updateProvider, toggleActive } = useWebSearchPersistence(resolvedConfig, setSearchApiConfig)

  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-xl font-semibold">{t("settings.sections.webSearch.title")} (Deep Research)</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          {t("settings.sections.webSearch.description")}
        </p>
      </div>

      <div className="space-y-2">
        {SEARCH_PROVIDERS.map((provider) => {
          const override = resolvedConfig.providerConfigs?.[provider.id]
          const isActive = resolvedConfig.provider === provider.id
          const hasConfig = provider.id === "searxng"
            ? !!override?.searXngUrl
            : !!override?.apiKey
          const isExpanded = !!expanded[provider.id]
          return (
            <div
              key={provider.id}
              className={`rounded-lg border transition-colors ${
                isActive ? "border-primary/60 bg-primary/5" : "border-border"
              }`}
            >
              {/* Provider header row */}
              <div className="flex items-center gap-3 px-3 py-2.5">
                <button
                  type="button"
                  onClick={() => setExpanded((prev) => ({ ...prev, [provider.id]: !prev[provider.id] }))}
                  className="flex min-w-0 flex-1 items-start gap-3 rounded-md text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  aria-expanded={isExpanded}
                  title={isExpanded ? t("settings.sections.webSearch.collapse") : t("settings.sections.webSearch.expand")}
                >
                  <span className="mt-0.5 shrink-0 rounded p-0.5 text-muted-foreground" aria-hidden="true">
                    {isExpanded ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
                  </span>
                  <span className="block min-w-0 flex-1">
                    <span className="flex items-center gap-2">
                      <span className="truncate text-sm font-medium">{provider.label}</span>
                      {hasConfig && !isActive && (
                        <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
                          {t("settings.sections.webSearch.configuredBadge")}
                        </span>
                      )}
                      {isActive && (
                        <span className="shrink-0 rounded-full bg-primary/20 px-1.5 py-0.5 text-xs font-medium text-primary">
                          {t("settings.sections.webSearch.activeBadge")}
                        </span>
                      )}
                      {savedId === provider.id && (
                        <span className="shrink-0 text-xs text-success-foreground">
                          {t("settings.sections.webSearch.savedBadge")}
                        </span>
                      )}
                    </span>
                    <span className="mt-0.5 block truncate text-xs text-muted-foreground">
                      {provider.hint}
                    </span>
                  </span>
                </button>

                {/* Toggle switch */}
                <SettingsSwitch
                  checked={isActive}
                  onCheckedChange={() => toggleActive(provider.id)}
                  label={isActive ? t("settings.sections.webSearch.deactivate") : t("settings.sections.webSearch.activate")}
                />
              </div>

              {/* Expanded config panel */}
              {isExpanded && (
                <div className="space-y-4 border-t bg-background/50 px-4 py-3">
                  {provider.needsApiKey ? (
                    <div className="space-y-2">
                      <Label>{t("settings.apiKey")}</Label>
                      <Input
                        type="password"
                        value={override?.apiKey ?? ""}
                        onChange={(e) => updateProvider(provider.id, { apiKey: e.target.value })}
                        placeholder={provider.keyPlaceholder}
                      />
                    </div>
                  ) : (() => {
                    /* v8 ignore next -- resolvedConfig 恒有兜底值，末段不可达 */
                    const searXngUrl = override?.searXngUrl ?? resolvedConfig.searXngUrl ?? ""
                    return (
                      <div className="space-y-2">
                        <Label>{t("settings.sections.webSearch.instanceUrl")}</Label>
                        <Input
                          value={searXngUrl}
                          onChange={(e) => updateProvider("searxng", { searXngUrl: e.target.value })}
                          placeholder={provider.urlPlaceholder}
                        />
                        <p className="text-xs text-muted-foreground">
                          {t("settings.sections.webSearch.searxngJsonHint")}
                        </p>
                      </div>
                    )
                  })()}

                  {provider.id === "serpapi" && (
                    /* v8 ignore next -- resolvedConfig 恒有兜底值，末段不可达 */
                    <SerpApiEnginePicker
                      value={override?.serpApiEngine ?? resolvedConfig.serpApiEngine ?? "google"}
                      onChange={(serpApiEngine) => updateProvider("serpapi", { serpApiEngine })}
                    />
                  )}

                  {provider.id === "searxng" && (
                    /* v8 ignore next -- resolvedConfig 恒有兜底值，末段不可达 */
                    <SearXngCategoryPicker
                      value={override?.searXngCategories ?? resolvedConfig.searXngCategories ?? ["general"]}
                      onChange={(searXngCategories) => updateProvider("searxng", { searXngCategories })}
                    />
                  )}
                </div>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}

/** SearXNG category multi-select picker. */
function SearXngCategoryPicker({
  value,
  onChange,
}: {
  value: string[]
  onChange: (value: string[]) => void
}) {
  const { t } = useTranslation()
  const selected = value.length > 0 ? value : ["general"]

  function toggle(category: string) {
    const next = selected.includes(category)
      ? selected.filter((item) => item !== category)
      : [...selected, category]
    onChange(next.length > 0 ? next : ["general"])
  }

  return (
    <div className="space-y-2">
      <Label>{t("settings.sections.webSearch.searchCategories")}</Label>
      <div className="flex flex-wrap gap-1.5">
        {SEARXNG_CATEGORY_OPTIONS.map((category) => (
          <button
            key={category.value}
            type="button"
            onClick={() => toggle(category.value)}
            className={`rounded-md border px-2.5 py-1 text-xs transition-colors ${
              selected.includes(category.value)
                ? "border-primary bg-primary text-primary-foreground"
                : "border-border hover:bg-accent"
            }`}
            title={category.hint}
          >
            {category.label}
          </button>
        ))}
      </div>
      <p className="text-xs text-muted-foreground">
        {t("settings.sections.webSearch.searxngCategoriesHint")}
      </p>
    </div>
  )
}

/** SerpApi search engine picker with custom URL support. */
function SerpApiEnginePicker({
  value,
  onChange,
}: {
  value: string
  onChange: (value: string) => void
}) {
  const { t } = useTranslation()
  const isCustom = value.length > 0 && !SERPAPI_ENGINE_OPTIONS.some((e) => e.value === value)

  return (
    <div className="space-y-2">
      <Label>{t("settings.sections.webSearch.searchEngine")}</Label>
      <div className="flex flex-wrap gap-1.5">
        {SERPAPI_ENGINE_OPTIONS.map((engine) => (
          <button
            key={engine.value}
            type="button"
            onClick={() => onChange(engine.value)}
            className={`rounded-md border px-2.5 py-1 text-xs transition-colors ${
              value === engine.value
                ? "border-primary bg-primary text-primary-foreground"
                : "border-border hover:bg-accent"
            }`}
            title={engine.hint}
          >
            {engine.label}
          </button>
        ))}
      </div>
      <Input
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={t("settings.sections.webSearch.customSerpApiPlaceholder")}
      />
      {isCustom && (
        <p className="text-xs text-muted-foreground">
          {t("settings.sections.webSearch.customSerpApiHint")}
        </p>
      )}
    </div>
  )
}
