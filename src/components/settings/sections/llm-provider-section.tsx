import { useEffect, useState, useRef } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "@/lib/toast"
import { useWikiStore, type ProviderOverride } from "@/stores/wiki-store"
import { selectLlmSlice } from "@/stores/store-config-slices"
import { LLM_PRESETS, type LlmPreset } from "@/lib/llm-config/llm-presets"
import { resolveConfig } from "@/lib/llm-config/preset-resolver"
import { hasUsableLlm } from "@/lib/has-usable-llm"
import { CliProbeStrip } from "./cli-probe-strip"
import { ClaudeCliFailoverCard, PresetRow } from "./llm-provider-widgets"
import { CustomProviderCards } from "./custom-provider-cards"
import { LlmCacheStatsCard } from "../llm-cache-stats-card"
import { VaultStatusBanner } from "./vault-status-banner"
import { migrateAllSecretsToVault } from "@/lib/project-store"
import { toErrorMessage } from "@/lib/utils"
import { useDebouncedPersist } from "@/hooks/use-debounced-persist"

function resolveNextActivePresetId(params: {
  preset: LlmPreset
  override: ProviderOverride
  activePresetId: string | null
  providerConfigs: ReturnType<typeof useWikiStore.getState>["providerConfigs"]
  llmConfig: ReturnType<typeof selectLlmSlice>
}): string | null {
  const { preset, override, activePresetId, providerConfigs, llmConfig } = params
  if (override.enabled === false) {
    if (activePresetId !== preset.id) return activePresetId
    const fallback = LLM_PRESETS.find((candidate) => {
      if (candidate.id === preset.id || candidate.id === "custom") return false
      const cfg = providerConfigs[candidate.id]
      return cfg?.enabled === true && hasUsableLlm(resolveConfig(candidate, cfg, llmConfig))
    })
    return fallback ? fallback.id : null
  }
  const canAutoPromote =
    !activePresetId ||
    (activePresetId !== preset.id &&
      Boolean(providerConfigs[activePresetId]) &&
      !hasUsableLlm(llmConfig))
  if (!canAutoPromote) return activePresetId
  const resolved = resolveConfig(preset, override, llmConfig)
  return hasUsableLlm(resolved) ? preset.id : activePresetId
}

function buildLegacyAntigravityClearPlan(params: {
  providerConfigs: ReturnType<typeof useWikiStore.getState>["providerConfigs"]
  activePresetId: string | null
  llmConfig: ReturnType<typeof selectLlmSlice>
  aiChatModel: string
  defaultLlmModel: string
}) {
  const nextConfigs = { ...params.providerConfigs }
  delete nextConfigs["antigravity-cli"]
  const nextActive = params.activePresetId === "antigravity-cli" ? null : params.activePresetId
  const hasValidActivePreset = nextActive !== null && LLM_PRESETS.some((preset) => preset.id === nextActive)
  const shouldClearLlmConfig = params.llmConfig.provider === "antigravity-cli" && !hasValidActivePreset
  return {
    nextConfigs,
    nextActive,
    clearedLlm: shouldClearLlmConfig ? { ...params.llmConfig, provider: "openai" as const, apiKey: "", model: "" } : null,
    shouldClearChatModel: typeof params.aiChatModel === "string" && params.aiChatModel.startsWith("antigravity-cli/"),
    shouldClearDefaultModel: typeof params.defaultLlmModel === "string" && params.defaultLlmModel.startsWith("antigravity-cli/"),
  }
}

function AntigravityMigrationCard(props: {
  hasLegacyConfig: boolean
  hasProject: boolean
  onOpenAcp: () => void
  onOpenMcp: () => void
  onClearLegacy: () => void
}) {
  const { t } = useTranslation()
  const { hasLegacyConfig, hasProject, onOpenAcp, onOpenMcp, onClearLegacy } = props
  const reqTitle = !hasProject ? t("settings.sections.llm.antigravityGuide.requiresProject") : undefined
  if (hasLegacyConfig) {
    return (
      <div role="status" data-testid="antigravity-legacy-migration-banner" className="rounded-lg border border-warning/50 bg-warning/10 p-4 space-y-2">
        <div className="text-sm font-semibold">{t("settings.sections.llm.antigravityMigration.title")}</div>
        <p className="text-xs text-muted-foreground">{t("settings.sections.llm.antigravityMigration.description")}</p>
        <div className="flex flex-wrap gap-2 pt-1">
          <button type="button" disabled={!hasProject} title={reqTitle} data-testid="antigravity-migration-open-acp" onClick={onOpenAcp} className="rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50">
            {t("settings.sections.llm.antigravityMigration.openAcp")}
          </button>
          <button type="button" disabled={!hasProject} title={reqTitle} data-testid="antigravity-migration-open-mcp" onClick={onOpenMcp} className="rounded-md border border-border bg-background px-3 py-1.5 text-xs font-medium hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50">
            {t("settings.sections.llm.antigravityMigration.openMcp")}
          </button>
          <button type="button" data-testid="antigravity-migration-clear" onClick={onClearLegacy} className="rounded-md border border-border px-3 py-1.5 text-xs text-muted-foreground hover:bg-accent">
            {t("settings.sections.llm.antigravityMigration.clearLegacy")}
          </button>
        </div>
        {!hasProject && <p data-testid="antigravity-migration-requires-project-hint" className="text-xs text-muted-foreground">{t("settings.sections.llm.antigravityGuide.requiresProject")}</p>}
      </div>
    )
  }
  return (
    <div role="region" aria-label={t("settings.sections.llm.antigravityGuide.title")} data-testid="antigravity-subscription-info-card" className="rounded-lg border border-border/60 bg-muted/20 p-4 space-y-2">
      <div className="text-sm font-semibold">{t("settings.sections.llm.antigravityGuide.title")}</div>
      <p className="text-xs text-muted-foreground">{t("settings.sections.llm.antigravityGuide.description")}</p>
      <div className="flex flex-wrap gap-2 pt-1">
        <button type="button" disabled={!hasProject} title={reqTitle} data-testid="antigravity-guide-open-acp" onClick={onOpenAcp} className="rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50">
          {t("settings.sections.llm.antigravityGuide.openAcp")}
        </button>
        <button type="button" disabled={!hasProject} title={reqTitle} data-testid="antigravity-guide-open-mcp" onClick={onOpenMcp} className="rounded-md border border-border bg-background px-3 py-1.5 text-xs font-medium hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50">
          {t("settings.sections.llm.antigravityGuide.openMcp")}
        </button>
      </div>
      {!hasProject && <p data-testid="antigravity-guide-requires-project-hint" className="text-xs text-muted-foreground">{t("settings.sections.llm.antigravityGuide.requiresProject")}</p>}
    </div>
  )
}

function useLlmProviderPersistence() {
  const { t } = useTranslation()
  const providerConfigs = useWikiStore((s) => s.providerConfigs)
  const activePresetId = useWikiStore((s) => s.activePresetId)
  const llmConfig = useWikiStore(selectLlmSlice)
  const aiChatModel = useWikiStore((s) => s.aiChatModel)
  const defaultLlmModel = useWikiStore((s) => s.defaultLlmModel)

  const [savedId, setSavedId] = useState<string | null>(null)
  const savedIdTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => { if (savedIdTimer.current !== null) clearTimeout(savedIdTimer.current) }, [])

  const persistQueueRef = useRef<Promise<void>>(Promise.resolve())

  async function persist(newConfigs: typeof providerConfigs, newActive: string | null) {
    const { saveProviderConfigs, saveActivePresetId, saveLlmConfig } = await import(
      "@/lib/project-store"
    )
    await saveProviderConfigs(newConfigs)
    await saveActivePresetId(newActive)
    if (newActive) {
      const preset = LLM_PRESETS.find((p) => p.id === newActive)
      if (preset) {
        const latestState = useWikiStore.getState()
        const resolved = resolveConfig(preset, newConfigs[newActive], selectLlmSlice(latestState))
        latestState.setLlmConfig(resolved)
        await saveLlmConfig(resolved)
      }
    }
  }

  function enqueuePersist(newConfigs: typeof providerConfigs, newActive: string | null) {
    persistQueueRef.current = persistQueueRef.current
      .then(() => persist(newConfigs, newActive))
      .catch((err) => {
        toast.error(t("settings.sections.llm.saveFailed", { message: toErrorMessage(err) }))
      })
  }

  const debouncedPersist = useDebouncedPersist<null>(() => {
    const latestState = useWikiStore.getState()
    enqueuePersist(latestState.providerConfigs, latestState.activePresetId)
  }, 150)

  function updateOverride(preset: LlmPreset, patch: ProviderOverride) {
    const id = preset.id
    const latestState = useWikiStore.getState()
    const latestLlmConfig = selectLlmSlice(latestState)
    const merged: ProviderOverride = { ...(latestState.providerConfigs[id] ?? {}), ...patch }
    const next = { ...latestState.providerConfigs, [id]: merged }
    const nextActive = resolveNextActivePresetId({
      preset,
      override: merged,
      activePresetId: latestState.activePresetId,
      providerConfigs: next,
      llmConfig: latestLlmConfig,
    })
    latestState.setProviderConfigs(next)
    if (nextActive !== latestState.activePresetId) latestState.setActivePresetId(nextActive)
    debouncedPersist.schedule(null)
    if (id === nextActive) {
      latestState.setLlmConfig(resolveConfig(preset, merged, latestLlmConfig))
    }
    setSavedId(id)
    if (savedIdTimer.current !== null) clearTimeout(savedIdTimer.current)
    savedIdTimer.current = setTimeout(() => setSavedId((cur) => (cur === id ? null : cur)), 1500)
  }

  function toggleEnabled(id: string) {
    const latestState = useWikiStore.getState()
    const prevActivePresetId = latestState.activePresetId
    const latestLlmConfig = selectLlmSlice(latestState)
    const current = latestState.providerConfigs[id]
    const currentEnabled = current?.enabled === true
    const merged: ProviderOverride = { ...(current ?? {}), enabled: !currentEnabled }
    const next = { ...latestState.providerConfigs, [id]: merged }
    const preset = LLM_PRESETS.find((p) => p.id === id)
    const nextActive = preset
      ? resolveNextActivePresetId({
          preset,
          override: merged,
          activePresetId: prevActivePresetId,
          providerConfigs: next,
          llmConfig: latestLlmConfig,
        })
      : prevActivePresetId
    latestState.setProviderConfigs(next)
    if (nextActive !== prevActivePresetId) latestState.setActivePresetId(nextActive)
    if (nextActive) {
      const nextPreset = LLM_PRESETS.find((p) => p.id === nextActive)
      if (nextPreset && (nextActive !== prevActivePresetId || (preset && id === nextActive && !currentEnabled))) {
        latestState.setLlmConfig(resolveConfig(nextPreset, next[nextActive], latestLlmConfig))
      }
    }
    debouncedPersist.cancel()
    enqueuePersist(next, nextActive)
  }

  function dismissLegacyAntigravityConfig() {
    debouncedPersist.cancel()
    const latestState = useWikiStore.getState()
    const plan = buildLegacyAntigravityClearPlan({
      providerConfigs: latestState.providerConfigs,
      activePresetId: latestState.activePresetId,
      llmConfig: selectLlmSlice(latestState),
      aiChatModel: latestState.aiChatModel,
      defaultLlmModel: latestState.defaultLlmModel,
    })
    latestState.setProviderConfigs(plan.nextConfigs)
    latestState.setActivePresetId(plan.nextActive)
    if (plan.clearedLlm) latestState.setLlmConfig(plan.clearedLlm)
    if (plan.shouldClearChatModel) latestState.setAiChatModel("")
    if (plan.shouldClearDefaultModel) latestState.setDefaultLlmModel("")
    persistQueueRef.current = persistQueueRef.current
      .then(async () => {
        await persist(plan.nextConfigs, plan.nextActive)
        if (plan.clearedLlm || plan.shouldClearChatModel || plan.shouldClearDefaultModel) {
          const { saveLlmConfig, saveAiChatModel, saveDefaultLlmModel } = await import("@/lib/project-store")
          if (plan.clearedLlm) await saveLlmConfig(plan.clearedLlm)
          if (plan.shouldClearChatModel) await saveAiChatModel("")
          if (plan.shouldClearDefaultModel) await saveDefaultLlmModel("")
        }
      })
      .catch((err) => {
        toast.error(t("settings.sections.llm.saveFailed", { message: toErrorMessage(err) }))
      })
  }

  const legacyAntigravityOverride = providerConfigs["antigravity-cli"]
  const hasLegacyAntigravityConfig =
    llmConfig.provider === "antigravity-cli" ||
    activePresetId === "antigravity-cli" ||
    legacyAntigravityOverride?.enabled === true ||
    (legacyAntigravityOverride?.savedModels?.length ?? 0) > 0 ||
    (typeof aiChatModel === "string" && aiChatModel.startsWith("antigravity-cli/")) ||
    (typeof defaultLlmModel === "string" && defaultLlmModel.startsWith("antigravity-cli/"))

  return {
    providerConfigs,
    activePresetId,
    savedId,
    hasLegacyAntigravityConfig,
    persist,
    updateOverride,
    toggleEnabled,
    dismissLegacyAntigravityConfig,
  }
}

export function LlmProviderSection({ hideHeader = false }: { hideHeader?: boolean } = {}) {
  const { t } = useTranslation()
  const project = useWikiStore((s) => s.project)
  const setActiveView = useWikiStore((s) => s.setActiveView)
  const setActiveSettingsCategory = useWikiStore((s) => s.setActiveSettingsCategory)
  const {
    providerConfigs,
    activePresetId,
    savedId,
    hasLegacyAntigravityConfig,
    persist,
    updateOverride,
    toggleEnabled,
    dismissLegacyAntigravityConfig,
  } = useLlmProviderPersistence()
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})

  function toggleExpand(id: string) {
    setExpanded((prev) => ({ ...prev, [id]: !prev[id] }))
  }

  return (
    <div className="w-full min-w-0 space-y-6">
      {!hideHeader && (
        <div>
          <h2 className="text-xl font-semibold">{t("settings.sections.llm.title")}</h2>
          <p className="mt-1 text-sm text-muted-foreground">
            {t("settings.sections.llm.description")}
          </p>
        </div>
      )}

      <VaultStatusBanner
        onRetryMigrate={async () => {
          const latestState = useWikiStore.getState()
          await persist(latestState.providerConfigs, latestState.activePresetId)
          const report = await migrateAllSecretsToVault()
          if (report.failedCount > 0) {
            throw new Error(`vault migration incomplete (${report.failedCount} key(s) failed)`)
          }
        }}
      />

      {!project && (
        <div
          role="status"
          data-testid="llm-global-config-banner"
          className="rounded-lg border border-border bg-muted/40 px-4 py-3 text-xs text-muted-foreground"
        >
          <div className="font-medium text-foreground">
            {t("settings.sections.llm.noProjectGlobalTitle")}
          </div>
          <p className="mt-1">
            {t("settings.sections.llm.noProjectGlobalDesc")}
          </p>
        </div>
      )}

      {/* 合规迁移引导：检测到旧版 antigravity-cli 配置时显式提示，不静默失败 */}
      <AntigravityMigrationCard
        hasLegacyConfig={hasLegacyAntigravityConfig}
        hasProject={Boolean(project)}
        onOpenAcp={() => setActiveView("antigravityAcp")}
        onOpenMcp={() => setActiveSettingsCategory("external-control")}
        onClearLegacy={dismissLegacyAntigravityConfig}
      />

      {/* Custom Provider Cards - 放在顶部 */}
      <CustomProviderCards />

      {/* 本地 CLI 四探针统一状态条（第二波范围A，只读诊断） */}
      <CliProbeStrip />

      {/* Built-in Presets - 内置预设，过滤掉通用的"自定义模型"预设 */}
      <div className="space-y-2">
        {LLM_PRESETS.filter((p) => p.id !== "custom").map((preset) => {
          const ov = providerConfigs[preset.id]
          /* v8 ignore next -- PresetRow intentionally drops this unused callback. */
          const onToggleActive = () => {}
          return (
            <PresetRow
              key={preset.id}
              preset={preset}
              override={ov}
              isActive={activePresetId === preset.id}
              isEnabled={ov?.enabled === true}
              isExpanded={!!expanded[preset.id]}
              savedHere={savedId === preset.id}
              onToggleActive={onToggleActive}
              onToggleEnabled={() => toggleEnabled(preset.id)}
              onToggleExpand={() => toggleExpand(preset.id)}
              onChange={(patch) => updateOverride(preset, patch)}
            />
          )
        })}
      </div>

      {/* 会话内 Prompt 缓存命中诊断 */}
      <div className="space-y-3"><ClaudeCliFailoverCard /><LlmCacheStatsCard /></div>
    </div>
  )
}
