import { useState, useMemo, useEffect, useId, useRef } from "react"
import { DEFAULT_MAX_CONTEXT_TOKENS } from "@/lib/llm-context-limits"
import { Plus, Trash2, ChevronDown, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  useWikiStore,
  type PromptCacheTtl,
  type ProviderOverride,
  type SavedModel,
  type ReasoningConfig,
} from "@/stores/wiki-store"
import { ContextSizeSelector } from "../context-size-selector"
import { resolveConfig } from "@/lib/llm-config/preset-resolver"
import { fetchLlmModelList } from "@/lib/settings-model-list"
import { useBatchModelTest } from "../hooks/use-batch-model-test"
import { useTranslation } from "react-i18next"
import { HttpTimeoutControls, PromptCacheTtlControl, ReasoningControls } from "./llm-provider-widgets"
import { saveActivePresetId, saveLlmConfig, saveProviderConfigs } from "@/lib/project-store"
import { hasUsableLlm } from "@/lib/has-usable-llm"
import { logger, toErrorMessage } from "@/lib/utils"
import { SettingsSwitch } from "../settings-widgets"
import { requestConfirm } from "@/lib/confirm-dialog"
import { useDebouncedPersist } from "@/hooks/use-debounced-persist"

interface CustomProviderCard {
  id: string
  label: string
  apiMode: "chat_completions" | "responses" | "anthropic_messages"
  baseUrl: string
  apiKey: string
  model: string
  maxContextSize?: number
  reasoning?: ReasoningConfig
  promptCacheTtl?: PromptCacheTtl
  /** HTTP 三档超时 (毫秒, 可选)。undefined = 沿用各档硬编码默认。 */
  httpConnectTimeoutMs?: number
  httpHeaderTimeoutMs?: number
  httpStreamIdleMs?: number
  enabled: boolean
  savedModels: SavedModel[]
}

const API_MODE_OPTIONS: { value: CustomProviderCard["apiMode"]; labelKey: string }[] = [
  { value: "chat_completions", labelKey: "settings.sections.llm.wireOpenAi" },
  { value: "responses", labelKey: "settings.sections.llm.wireResponses" },
  { value: "anthropic_messages", labelKey: "settings.sections.llm.wireAnthropic" },
]

function syncCustomCardActivation(
  id: string,
  updatedConfig: ProviderOverride,
  enqueuePersist: (task: () => Promise<void>, label: string) => void,
) {
  if (updatedConfig.enabled === false) return
  const state = useWikiStore.getState()
  const effectiveModel = updatedConfig.savedModels?.[0]?.model || updatedConfig.model || ""
  const resolved = resolveConfig(
    {
      id,
      label: updatedConfig.label || id,
      provider: "custom",
      baseUrl: updatedConfig.baseUrl || "",
      apiMode: updatedConfig.apiMode || "chat_completions",
      defaultModel: effectiveModel,
    },
    { ...updatedConfig, model: effectiveModel },
    state.llmConfig,
  )
  const isAlreadyActive = state.activePresetId === id
  const shouldAutoPromote =
    !state.activePresetId ||
    (state.activePresetId !== id &&
      Boolean(state.providerConfigs[state.activePresetId]) &&
      !hasUsableLlm(state.llmConfig))
  if (isAlreadyActive || (shouldAutoPromote && hasUsableLlm(resolved))) {
    if (!isAlreadyActive) {
      state.setActivePresetId?.(id)
      if (typeof saveActivePresetId === "function") {
        enqueuePersist(() => saveActivePresetId(id), "saveActivePresetId")
      }
    }
    state.setLlmConfig?.(resolved)
    if (typeof saveLlmConfig === "function") {
      enqueuePersist(() => saveLlmConfig(resolved), "saveLlmConfig")
    }
  }
}

function toCustomProviderCard(
  key: string,
  config: ProviderOverride,
  defaultLabel: string,
): CustomProviderCard {
  return {
    id: key,
    label: config.label || defaultLabel,
    apiMode: config.apiMode || "chat_completions",
    baseUrl: config.baseUrl || "",
    apiKey: config.apiKey || "",
    model: config.model || "",
    maxContextSize: config.maxContextSize,
    reasoning: config.reasoning,
    promptCacheTtl: config.promptCacheTtl,
    httpConnectTimeoutMs: config.httpConnectTimeoutMs,
    httpHeaderTimeoutMs: config.httpHeaderTimeoutMs,
    httpStreamIdleMs: config.httpStreamIdleMs,
    enabled: config.enabled ?? true,
    savedModels: config.savedModels || [],
  }
}

function mergeExternalCustomCards(
  prev: CustomProviderCard[],
  providerConfigs: Record<string, ProviderOverride>,
  defaultLabel: string,
): CustomProviderCard[] {
  const customKeys = Object.keys(providerConfigs).filter((k) => k.startsWith("custom-"))
  const existingIds = new Set(prev.map((c) => c.id))
  const added = customKeys
    .filter((key) => !existingIds.has(key))
    .map((key) => toCustomProviderCard(key, providerConfigs[key], defaultLabel))
  return added.length === 0 ? prev : [...prev, ...added]
}

export function CustomProviderCards() {
  const { t } = useTranslation()
  const providerConfigs = useWikiStore((s) => s.providerConfigs)
  const setProviderConfigs = useWikiStore((s) => s.setProviderConfigs)
  const activePresetId = useWikiStore((s) => s.activePresetId)
  const setActivePresetId = useWikiStore((s) => s.setActivePresetId)
  const defaultLabel = t("settings.sections.shared.defaultCustomLabel")

  const [cards, setCards] = useState<CustomProviderCard[]>(() =>
    mergeExternalCustomCards([], providerConfigs, defaultLabel),
  )

  const persistQueueRef = useRef<Promise<void>>(Promise.resolve())
  const lastCardIdRef = useRef(0)

  useEffect(() => {
    setCards((prev) => mergeExternalCustomCards(prev, providerConfigs, defaultLabel))
  }, [providerConfigs, defaultLabel])

  function enqueuePersist(task: () => Promise<void>, label: string) {
    persistQueueRef.current = persistQueueRef.current
      .then(task)
      .catch((err) => {
        logger.warn("CustomProviderCards", `${label} failed`, { error: toErrorMessage(err) })
      })
  }

  function addCard() {
    const seq = Math.max(Date.now(), lastCardIdRef.current + 1)
    lastCardIdRef.current = seq
    const newId = `custom-${seq}`
    const newCard: CustomProviderCard = {
      id: newId,
      label: t("settings.sections.shared.defaultCustomLabel"),
      apiMode: "chat_completions",
      baseUrl: "",
      apiKey: "",
      model: "",
      enabled: true,
      savedModels: [],
    }
    setCards((prev) => [...prev, newCard])

    // Also add to store (read latest store state to avoid stale closure overwrites)
    const latestConfigs = useWikiStore.getState().providerConfigs
    const newConfigs = {
      ...latestConfigs,
      [newId]: {
        label: newCard.label,
        apiMode: newCard.apiMode,
        baseUrl: newCard.baseUrl,
        apiKey: newCard.apiKey,
        model: newCard.model,
        enabled: true,
        savedModels: newCard.savedModels,
      },
    }
    setProviderConfigs(newConfigs)
    debouncedCardPersist.cancel()
    enqueuePersist(() => saveProviderConfigs(newConfigs), "saveProviderConfigs")
  }

  const debouncedCardPersist = useDebouncedPersist<{
    id: string
    newConfigs: Record<string, ProviderOverride>
    updatedConfig: ProviderOverride
  }>(({ id, newConfigs, updatedConfig }) => {
    enqueuePersist(() => saveProviderConfigs(newConfigs), "saveProviderConfigs")
    syncCustomCardActivation(id, updatedConfig, enqueuePersist)
  }, 150)

  function updateCard(id: string, updates: Partial<CustomProviderCard>, immediate = false) {
    setCards((prev) => prev.map((c) => (c.id === id ? { ...c, ...updates } : c)))

    // Update store — 用 ?? 回退到 store 已有值，避免 updates 中未指定的字段被 undefined 覆盖
    const latestConfigs = useWikiStore.getState().providerConfigs
    const prev = latestConfigs[id] ?? {}
    const updatedConfig = buildUpdatedCustomProviderOverride(prev, updates)
    const newConfigs = {
      ...latestConfigs,
      [id]: updatedConfig,
    }
    setProviderConfigs(newConfigs)
    if (immediate) {
      debouncedCardPersist.cancel()
      enqueuePersist(() => saveProviderConfigs(newConfigs), "saveProviderConfigs")
      syncCustomCardActivation(id, updatedConfig, enqueuePersist)
      return
    }
    debouncedCardPersist.schedule({ id, newConfigs, updatedConfig })
  }

  async function deleteCard(id: string) {
    if (!(await requestConfirm(t("settings.sections.shared.confirmDeleteConfig")))) return

    setCards((prev) => prev.filter((c) => c.id !== id))

    // Remove from store
    const latestState = useWikiStore.getState()
    const newConfigs = { ...latestState.providerConfigs }
    delete newConfigs[id]
    setProviderConfigs(newConfigs)
    debouncedCardPersist.cancel()

    // If this was active, deactivate
    if ((latestState.activePresetId ?? activePresetId) === id) {
      setActivePresetId(null)
      enqueuePersist(() => saveActivePresetId(null), "saveActivePresetId")
    }

    enqueuePersist(() => saveProviderConfigs(newConfigs), "saveProviderConfigs")
  }

  function toggleEnabled(id: string) {
    const latestConfig = useWikiStore.getState().providerConfigs[id]
    const card = cards.find((c) => c.id === id)
    const currentEnabled = (latestConfig?.enabled ?? card?.enabled)!
    updateCard(id, { enabled: !currentEnabled }, true)
  }

  return (
    <CustomProviderCardsBody
      cards={cards}
      title={t("settings.sections.shared.customModel")}
      addLabel={t("settings.sections.llm.savedModels.addModel")}
      emptyLabel={t("settings.sections.shared.emptyCustomConfigs")}
      onAdd={addCard}
      onUpdate={updateCard}
      onDelete={(id) => void deleteCard(id)}
      onToggleEnabled={toggleEnabled}
    />
  )
}

function buildUpdatedCustomProviderOverride(
  prev: ProviderOverride,
  updates: Partial<CustomProviderCard>,
): ProviderOverride {
  return {
    ...prev,
    label: updates.label ?? prev.label,
    apiMode: updates.apiMode ?? prev.apiMode,
    baseUrl: updates.baseUrl ?? prev.baseUrl,
    apiKey: updates.apiKey ?? prev.apiKey,
    model: updates.model ?? prev.model,
    maxContextSize: updates.maxContextSize ?? prev.maxContextSize,
    // HTTP 三档超时可清空回默认: 显式传入 undefined 时落盘 undefined (|| 沿用默认),
    // 不能用 ?? (会把“清空”误判成“未指定”而回退旧值)。
    httpConnectTimeoutMs: "httpConnectTimeoutMs" in updates ? updates.httpConnectTimeoutMs : prev.httpConnectTimeoutMs,
    httpHeaderTimeoutMs: "httpHeaderTimeoutMs" in updates ? updates.httpHeaderTimeoutMs : prev.httpHeaderTimeoutMs,
    httpStreamIdleMs: "httpStreamIdleMs" in updates ? updates.httpStreamIdleMs : prev.httpStreamIdleMs,
    reasoning: updates.reasoning ?? prev.reasoning,
    promptCacheTtl: "promptCacheTtl" in updates ? updates.promptCacheTtl : prev.promptCacheTtl,
    enabled: updates.enabled ?? prev.enabled ?? true,
    savedModels: updates.savedModels ?? prev.savedModels,
  }
}

function CustomProviderCardsBody({
  cards,
  title,
  addLabel,
  emptyLabel,
  onAdd,
  onUpdate,
  onDelete,
  onToggleEnabled,
}: {
  cards: CustomProviderCard[]
  title: string
  addLabel: string
  emptyLabel: string
  onAdd: () => void
  onUpdate: (id: string, updates: Partial<CustomProviderCard>) => void
  onDelete: (id: string) => void
  onToggleEnabled: (id: string) => void
}) {
  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <h3 className="text-base font-medium">{title}</h3>
        <Button type="button" variant="outline" size="sm" onClick={onAdd}>
          <Plus className="mr-1.5 h-4 w-4" aria-hidden="true" />
          {addLabel}
        </Button>
      </div>

      {cards.length === 0 ? (
        <div className="rounded-lg border border-dashed p-8 text-center text-sm text-muted-foreground">
          {emptyLabel}
        </div>
      ) : (
        <div className="space-y-2">
          {cards.map((card) => (
            <CustomProviderCardItem
              key={card.id}
              card={card}
              isEnabled={card.enabled}
              onUpdate={(updates) => onUpdate(card.id, updates)}
              onDelete={() => onDelete(card.id)}
              onToggleEnabled={() => onToggleEnabled(card.id)}
            />
          ))}
        </div>
      )}
    </div>
  )
}

interface CustomProviderCardItemProps {
  card: CustomProviderCard
  isEnabled: boolean
  onUpdate: (updates: Partial<CustomProviderCard>) => void
  onDelete: () => void
  onToggleEnabled: () => void
}

function createSavedModelEntry(modelId: string, apiKey: string, baseUrl: string): SavedModel {
  return {
    id: `model-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
    name: modelId,
    model: modelId,
    apiKey,
    customEndpoint: baseUrl,
    createdAt: Date.now(),
  }
}

function parseManualModelIds(raw: string): string[] {
  return raw
    .split(/[,，\n]+/)
    .map((m) => m.trim())
    .filter(Boolean)
}

// 从 baseUrl 中提取 host 用于 hint 提示，例如 "https://api.openai.com/v1" → "api.openai.com"
function extractBaseUrlHost(baseUrl: string, notConfiguredLabel: string): string {
  if (!baseUrl) return notConfiguredLabel
  try {
    return new URL(baseUrl).host || baseUrl
  } catch (err) {
    logger.warn("CustomProviderCards", "baseUrl parse fallback to raw value", { error: toErrorMessage(err) })
    return baseUrl
  }
}

function resolveCustomCardConfig(
  card: CustomProviderCard,
  llmConfig: ReturnType<typeof useWikiStore.getState>["llmConfig"],
) {
  const effectiveModel = card.savedModels[0]?.model || card.model
  return resolveConfig(
    {
      id: card.id,
      label: card.label,
      provider: "custom" as const,
      baseUrl: card.baseUrl,
      apiMode: card.apiMode,
      defaultModel: effectiveModel,
    },
    {
      apiKey: card.apiKey,
      model: effectiveModel,
      baseUrl: card.baseUrl,
      apiMode: card.apiMode,
      maxContextSize: card.maxContextSize,
      promptCacheTtl: card.promptCacheTtl,
      httpConnectTimeoutMs: card.httpConnectTimeoutMs,
      httpHeaderTimeoutMs: card.httpHeaderTimeoutMs,
      httpStreamIdleMs: card.httpStreamIdleMs,
    },
    llmConfig,
  )
}

interface ModelListState {
  loading: boolean
  success: boolean
  message: string
}

function CustomProviderCardItem({
  card,
  isEnabled,
  onUpdate,
  onDelete,
  onToggleEnabled,
}: CustomProviderCardItemProps) {
  const { t } = useTranslation()
  const ids = useId()
  const panelId = `${ids}-panel`
  const fetchedPanelId = `${ids}-fetched`
  const [modelOptions, setModelOptions] = useState<string[]>([])
  const [isExpanded, setIsExpanded] = useState(false)
  const [isCardExpanded, setIsCardExpanded] = useState(false)
  const [isEditingLabel, setIsEditingLabel] = useState(false)
  const [modelListState, setModelListState] = useState<ModelListState | null>(null)
  const { modelTestState, runBatchTest, retryFailed, removeFailedModel } = useBatchModelTest(t)
  const [manualModelInput, setManualModelInput] = useState(
    card.savedModels.length === 0 ? card.model : "",
  )

  const llmConfig = useWikiStore((s) => s.llmConfig)
  const prevSavedModelsLength = useRef(card.savedModels.length)
  const mountedRef = useRef(true)
  const fetchSeqRef = useRef(0)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  // 当已选模型从有到无时，将输入框回退到单模型模式（显示 card.model）
  useEffect(() => {
    const currentLength = card.savedModels.length
    if (currentLength === 0 && prevSavedModelsLength.current > 0) {
      setManualModelInput(card.model)
    }
    prevSavedModelsLength.current = currentLength
  }, [card.savedModels.length, card.model])

  const resolvedConfig = useMemo(() => resolveCustomCardConfig(card, llmConfig), [card, llmConfig])
  const baseUrlHint = useMemo(
    () => extractBaseUrlHost(card.baseUrl, t("settings.sections.shared.notConfigured")),
    [card.baseUrl, t],
  )

  async function loadModelOptions() {
    const seq = ++fetchSeqRef.current
    setModelListState({ loading: true, success: false, message: t("settings.sections.shared.loadingModels") })
    try {
      const result = await fetchLlmModelList(resolvedConfig)
      if (!mountedRef.current || fetchSeqRef.current !== seq) return
      setModelOptions(result.models)
      // 保留已选模型，拉取成功后自动展开模型选择区域
      setIsExpanded(true)
      setModelListState({
        loading: false,
        success: true,
        message: t("settings.sections.llm.fetchedModelsCount", { count: result.models.length }),
      })
    } catch (error) {
      if (!mountedRef.current || fetchSeqRef.current !== seq) return
      setModelListState({
        loading: false,
        success: false,
        message: t("settings.sections.shared.modelListFailed", { message: toErrorMessage(error) }),
      })
    }
  }

  async function testCurrentModel() {
    const modelsToTest = card.savedModels.length > 0
      ? card.savedModels.map((m) => m.model)
      : [manualModelInput.trim()]
    await runBatchTest(modelsToTest, (modelId) => ({ ...resolvedConfig, model: modelId }))
  }

  function addManualModelToSaved() {
    const raw = manualModelInput.trim()
    if (!raw) return
    const existingModels = new Set(card.savedModels.map((m) => m.model))
    const newModels = parseManualModelIds(raw)
      .filter((modelId) => !existingModels.has(modelId))
      .map((modelId) => createSavedModelEntry(modelId, card.apiKey, card.baseUrl))
    if (newModels.length === 0) return
    const updatedModels = [...card.savedModels, ...newModels]
    onUpdate({ savedModels: updatedModels, model: updatedModels[0].model })
    setManualModelInput("")
  }

  function toggleModelSelection(modelId: string) {
    const isSelected = card.savedModels.some((m) => m.model === modelId)
    const updatedModels = isSelected
      ? card.savedModels.filter((m) => m.model !== modelId)
      : [...card.savedModels, createSavedModelEntry(modelId, card.apiKey, card.baseUrl)]
    onUpdate({ savedModels: updatedModels, model: updatedModels[0]?.model || card.model })
  }

  function removeSavedModel(modelId: string) {
    const updatedModels = card.savedModels.filter((m) => m.model !== modelId)
    removeFailedModel(modelId)
    onUpdate({ savedModels: updatedModels, model: updatedModels[0]?.model || card.model })
  }

  return (
    <div className={`rounded-lg border transition-colors ${isEnabled ? "border-primary/60 bg-primary/5" : "border-border"}`}>
      <CustomProviderCardHeader
        card={card}
        isEnabled={isEnabled}
        isCardExpanded={isCardExpanded}
        isEditingLabel={isEditingLabel}
        panelId={panelId}
        baseUrlHint={baseUrlHint}
        onToggleCardExpand={() => setIsCardExpanded(!isCardExpanded)}
        onSetEditingLabel={setIsEditingLabel}
        onUpdateLabel={(label) => onUpdate({ label })}
        onToggleEnabled={onToggleEnabled}
      />
      {isCardExpanded && (
        <CustomProviderCardBody
          ids={ids}
          panelId={panelId}
          fetchedPanelId={fetchedPanelId}
          card={card}
          modelOptions={modelOptions}
          isExpanded={isExpanded}
          onToggleExpanded={() => setIsExpanded(!isExpanded)}
          manualModelInput={manualModelInput}
          onManualModelInputChange={(value) => {
            setManualModelInput(value)
            if (card.savedModels.length === 0) onUpdate({ model: value })
          }}
          modelListState={modelListState}
          modelTestState={modelTestState}
          onUpdate={onUpdate}
          onDelete={onDelete}
          onToggleModelSelection={toggleModelSelection}
          onRemoveSavedModel={removeSavedModel}
          onAddManualModel={addManualModelToSaved}
          onLoadModelOptions={() => void loadModelOptions()}
          onTestCurrentModel={() => void testCurrentModel()}
          onRetryFailed={() => void retryFailed((modelId) => ({ ...resolvedConfig, model: modelId }))}
        />
      )}
    </div>
  )
}

function CustomProviderCardHeader(props: {
  card: CustomProviderCard
  isEnabled: boolean
  isCardExpanded: boolean
  isEditingLabel: boolean
  panelId: string
  baseUrlHint: string
  onToggleCardExpand: () => void
  onSetEditingLabel: (editing: boolean) => void
  onUpdateLabel: (label: string) => void
  onToggleEnabled: () => void
}) {
  const { t } = useTranslation()
  const { card, isEnabled, isCardExpanded, isEditingLabel, panelId, baseUrlHint } = props
  const { onToggleCardExpand, onSetEditingLabel, onUpdateLabel, onToggleEnabled } = props
  const displayName = card.label || t("settings.sections.shared.configName")
  return (
    <div className="flex items-center gap-3 px-3 py-2.5">
      {/* 名称区是"点击编辑名称"按钮，因此展开控件必须独立可聚焦（不能并入名称按钮） */}
      <button
        type="button"
        onClick={onToggleCardExpand}
        aria-expanded={isCardExpanded}
        aria-controls={panelId}
        aria-label={`${isCardExpanded ? t("settings.sections.llm.collapse") : t("settings.sections.llm.expand")} ${displayName}`}
        className="inline-flex size-6 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        title={isCardExpanded ? t("settings.sections.llm.collapse") : t("settings.sections.llm.expand")}
      >
        <ChevronDown
          aria-hidden="true"
          className={`h-4 w-4 transition-transform ${isCardExpanded ? "" : "-rotate-90"}`}
        />
      </button>
      <div className="min-w-0 flex-1 text-left">
        {isEditingLabel ? (
          <div className="flex items-center gap-2">
            <Input
              autoFocus
              value={card.label}
              onChange={(e) => onUpdateLabel(e.target.value)}
              onBlur={() => onSetEditingLabel(false)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === "Escape") onSetEditingLabel(false)
              }}
              aria-label={t("settings.sections.shared.configName")}
              className="min-w-0 flex-1 border-0 shadow-none focus-visible:ring-2 focus-visible:ring-ring text-sm h-auto px-1 py-0"
              placeholder={t("settings.sections.shared.configName")}
            />
          </div>
        ) : (
          <button
            type="button"
            onClick={() => onSetEditingLabel(true)}
            className="block w-full rounded text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <div className="flex items-center gap-2">
              <span className="truncate text-sm font-medium hover:text-primary">{displayName}</span>
            </div>
          </button>
        )}
        <div className="mt-0.5 truncate text-xs text-muted-foreground">{baseUrlHint}</div>
      </div>
      <div className="flex items-center gap-3 shrink-0">
        <SettingsSwitch
          checked={isEnabled}
          onCheckedChange={() => onToggleEnabled()}
          label={t("settings.sections.llm.enableProvider", { name: displayName })}
          title={isEnabled ? t("settings.sections.llm.deactivate") : t("settings.sections.llm.activate")}
        />
      </div>
    </div>
  )
}

function CustomProviderFetchedModels(props: {
  fetchedPanelId: string
  card: CustomProviderCard
  modelOptions: string[]
  isExpanded: boolean
  onToggleExpanded: () => void
  onToggleModelSelection: (modelId: string) => void
  onUpdate: (updates: Partial<CustomProviderCard>) => void
}) {
  const { t } = useTranslation()
  const { fetchedPanelId, card, modelOptions, isExpanded, onToggleExpanded, onToggleModelSelection, onUpdate } = props
  return (
    <div className="space-y-2 border-t pt-4">
      <div className="flex items-center justify-between">
        <button
          type="button"
          onClick={onToggleExpanded}
          aria-expanded={isExpanded}
          aria-controls={fetchedPanelId}
          className="flex min-h-6 items-center gap-2 rounded text-xs font-medium hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span>{t("settings.sections.llm.fetchedModelsCount", { count: modelOptions.length })}</span>
          <span className="text-muted-foreground">{t("settings.sections.llm.selectedModelsCount", { count: card.savedModels.length })}</span>
        </button>
      </div>

      {isExpanded && (
        <div id={fetchedPanelId} className="space-y-2">
          <div className="flex items-center justify-between">
            <div className="text-xs text-muted-foreground">{t("settings.sections.shared.modelChipHint")}</div>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => {
                  const allSelected = modelOptions.every((id) => card.savedModels.some((m) => m.model === id))
                  if (allSelected) return
                  const newModels = modelOptions.map((id) => createSavedModelEntry(id, card.apiKey, card.baseUrl))
                  onUpdate({ savedModels: newModels, model: newModels[0].model })
                }}
                className="min-h-6 rounded-md border px-2 py-0.5 text-xs hover:bg-accent"
              >
                {t("settings.sections.shared.selectAll")}
              </button>
              <button
                type="button"
                onClick={() => {
                  if (card.savedModels.length === 0) return
                  onUpdate({ savedModels: [], model: "" })
                }}
                className="min-h-6 rounded-md border px-2 py-0.5 text-xs hover:bg-accent"
              >
                {t("common.clear")}
              </button>
            </div>
          </div>

          <div className="flex flex-wrap gap-2">
            {modelOptions.map((modelId) => {
              const isSelected = card.savedModels.some((m) => m.model === modelId)
              return (
                <button
                  key={modelId}
                  type="button"
                  onClick={() => onToggleModelSelection(modelId)}
                  aria-pressed={isSelected}
                  className={`min-h-6 rounded-md border px-2 py-1 text-xs transition-colors ${
                    isSelected
                      ? "border-primary bg-primary text-primary-foreground"
                      : "border-border bg-background hover:bg-accent"
                  }`}
                >
                  {modelId}
                </button>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}

function CustomProviderModelTagInput(props: {
  card: CustomProviderCard
  manualModelInput: string
  failedModels?: string[]
  onManualModelInputChange: (value: string) => void
  onAddManualModel: () => void
  onRemoveSavedModel: (modelId: string) => void
}) {
  const { t } = useTranslation()
  const { card, manualModelInput, failedModels, onManualModelInputChange, onAddManualModel, onRemoveSavedModel } = props
  const addDisabled =
    !manualModelInput.trim() ||
    parseManualModelIds(manualModelInput).every((m) => card.savedModels.some((saved) => saved.model === m))

  return (
    <div className="space-y-2">
      <Label htmlFor={`${card.id}-model`} className="text-xs">
        {t("settings.sections.llm.model")}
      </Label>
      <div className="flex gap-2">
        <div className="flex min-h-[2.25rem] flex-1 flex-wrap items-center gap-1.5 rounded-md border border-input bg-background px-2 py-1.5 focus-within:ring-2 focus-within:ring-ring">
          {card.savedModels.map((savedModel) => {
            const isFailed = failedModels?.includes(savedModel.model)
            return (
              <span
                key={savedModel.id}
                className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs ${
                  isFailed ? "bg-destructive/15 text-destructive ring-1 ring-destructive/40" : "bg-primary/10 text-primary"
                }`}
              >
                {savedModel.model}
                <button
                  type="button"
                  onClick={() => onRemoveSavedModel(savedModel.model)}
                  aria-label={t("settings.sections.shared.removeModel", { name: savedModel.model })}
                  className={`inline-flex size-6 items-center justify-center rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${isFailed ? "hover:bg-destructive/20" : "hover:bg-primary/20"}`}
                  title={t("settings.sections.shared.removeModel", { name: savedModel.model })}
                >
                  <X className="h-3 w-3" aria-hidden="true" />
                </button>
              </span>
            )
          })}
          <input
            id={`${card.id}-model`}
            value={manualModelInput}
            onChange={(e) => onManualModelInputChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault()
                onAddManualModel()
              }
            }}
            placeholder={
              card.savedModels.length > 0
                ? t("settings.sections.shared.modelInputAddPlaceholder")
                : t("settings.sections.shared.modelInputPlaceholder")
            }
            // 焦点指示由外层容器 focus-within:ring-2 承担（chip + 输入框是一个复合输入框）
            className="min-w-[8rem] flex-1 bg-transparent text-sm focus-visible:outline-none placeholder:text-muted-foreground"
          />
        </div>
        <button
          type="button"
          onClick={onAddManualModel}
          disabled={addDisabled}
          className="min-h-6 shrink-0 rounded-md border px-2 py-1 text-xs hover:bg-accent disabled:cursor-not-allowed disabled:opacity-60"
          title={t("settings.sections.shared.addModelHint")}
        >
          {t("settings.sections.shared.add")}
        </button>
      </div>
    </div>
  )
}

function CustomProviderTestActions(props: {
  modelListState: ModelListState | null
  modelTestState: ReturnType<typeof useBatchModelTest>["modelTestState"]
  canTest: boolean
  onLoadModelOptions: () => void
  onTestCurrentModel: () => void
  onRetryFailed: () => void
}) {
  const { t } = useTranslation()
  const { modelListState, modelTestState, canTest, onLoadModelOptions, onTestCurrentModel, onRetryFailed } = props
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          onClick={onLoadModelOptions}
          disabled={modelListState?.loading || modelTestState?.loading}
          aria-label={modelListState?.loading ? t("settings.sections.llm.loadingModels") : t("settings.sections.llm.fetchModels")}
          className="rounded-md border px-3 py-1.5 text-xs hover:bg-accent disabled:cursor-not-allowed disabled:opacity-60"
        >
          {modelListState?.loading ? t("settings.sections.llm.loadingModels") : t("settings.sections.llm.fetchModels")}
        </button>
        <button
          type="button"
          onClick={onTestCurrentModel}
          disabled={modelListState?.loading || modelTestState?.loading || !canTest}
          aria-label={modelTestState?.loading ? t("settings.sections.shared.testing") : t("settings.sections.shared.testModel")}
          className="rounded-md border px-3 py-1.5 text-xs hover:bg-accent disabled:cursor-not-allowed disabled:opacity-60"
        >
          {modelTestState?.loading ? t("settings.sections.shared.testing") : t("settings.sections.shared.testModel")}
        </button>
      </div>
      {modelListState?.message ? (
        <p className={`text-xs ${modelListState.success ? "text-success-foreground" : "text-destructive"}`}>
          {modelListState.message}
        </p>
      ) : null}
      {modelTestState?.message ? (
        <div className="space-y-1.5">
          <p className={`text-xs ${modelTestState.success ? "text-success-foreground" : "text-destructive"}`}>
            {modelTestState.message}
          </p>
          {modelTestState.failedModels && modelTestState.failedModels.length > 0 && (
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs text-muted-foreground">{t("settings.sections.shared.failedModel")}</span>
              {modelTestState.failedModels.map((failedModel) => (
                <span
                  key={failedModel}
                  className="inline-flex items-center gap-1 rounded-md bg-destructive/10 px-1.5 py-0.5 text-xs text-destructive"
                >
                  {failedModel}
                </span>
              ))}
              <button
                type="button"
                onClick={onRetryFailed}
                disabled={modelTestState.loading}
                className="min-h-6 rounded-md border border-destructive/30 px-2 py-0.5 text-xs text-destructive hover:bg-destructive/10 disabled:cursor-not-allowed disabled:opacity-60"
              >
                {t("settings.sections.shared.retryFailedModels")}
              </button>
            </div>
          )}
        </div>
      ) : null}
    </div>
  )
}

function CustomProviderCardBody(props: {
  ids: string
  panelId: string
  fetchedPanelId: string
  card: CustomProviderCard
  modelOptions: string[]
  isExpanded: boolean
  manualModelInput: string
  modelListState: ModelListState | null
  modelTestState: ReturnType<typeof useBatchModelTest>["modelTestState"]
  onToggleExpanded: () => void
  onManualModelInputChange: (value: string) => void
  onUpdate: (updates: Partial<CustomProviderCard>) => void
  onDelete: () => void
  onToggleModelSelection: (modelId: string) => void
  onRemoveSavedModel: (modelId: string) => void
  onAddManualModel: () => void
  onLoadModelOptions: () => void
  onTestCurrentModel: () => void
  onRetryFailed: () => void
}) {
  const { t } = useTranslation()
  const { ids, panelId, fetchedPanelId, card, modelOptions, isExpanded, manualModelInput } = props
  const { modelListState, modelTestState, onUpdate, onDelete } = props
  return (
    <div id={panelId} className="space-y-4 border-t bg-background/50 px-4 py-3">
      <div className="space-y-2">
        <span id={`${card.id}-api-mode-label`} className="block text-xs font-medium leading-none">{t("settings.sections.llm.apiMode")}</span>
        <div role="group" aria-labelledby={`${card.id}-api-mode-label`} className="flex flex-wrap gap-2">
          {API_MODE_OPTIONS.map((mode) => (
            <button
              key={mode.value}
              type="button"
              onClick={() => onUpdate({ apiMode: mode.value })}
              aria-pressed={card.apiMode === mode.value}
              className={`rounded-md border px-3 py-1.5 text-xs transition-colors ${
                card.apiMode === mode.value
                  ? "border-primary bg-primary text-primary-foreground"
                  : "border-border bg-background hover:bg-accent"
              }`}
            >
              {t(mode.labelKey)}
            </button>
          ))}
        </div>
      </div>

      <div className="space-y-2">
        <Label htmlFor={`${card.id}-url`} className="text-xs">{t("settings.sections.llm.endpoint")}</Label>
        <Input
          id={`${card.id}-url`}
          value={card.baseUrl}
          onChange={(e) => onUpdate({ baseUrl: e.target.value })}
          placeholder="https://api.example.com/v1"
          className="text-sm"
        />
      </div>

      <div className="space-y-2">
        <Label htmlFor={`${card.id}-key`} className="text-xs">{t("settings.sections.llm.apiKey")}</Label>
        <Input
          id={`${card.id}-key`}
          type="password"
          value={card.apiKey}
          onChange={(e) => onUpdate({ apiKey: e.target.value })}
          placeholder="sk-..."
          className="text-sm"
        />
      </div>

      {modelOptions.length > 0 && (
        <CustomProviderFetchedModels
          fetchedPanelId={fetchedPanelId}
          card={card}
          modelOptions={modelOptions}
          isExpanded={isExpanded}
          onToggleExpanded={props.onToggleExpanded}
          onToggleModelSelection={props.onToggleModelSelection}
          onUpdate={onUpdate}
        />
      )}

      <CustomProviderModelTagInput
        card={card}
        manualModelInput={manualModelInput}
        failedModels={modelTestState.failedModels}
        onManualModelInputChange={props.onManualModelInputChange}
        onAddManualModel={props.onAddManualModel}
        onRemoveSavedModel={props.onRemoveSavedModel}
      />

      <CustomProviderTestActions
        modelListState={modelListState}
        modelTestState={modelTestState}
        canTest={card.savedModels.length > 0 || Boolean(manualModelInput.trim())}
        onLoadModelOptions={props.onLoadModelOptions}
        onTestCurrentModel={props.onTestCurrentModel}
        onRetryFailed={props.onRetryFailed}
      />

      <div className="space-y-2">
        <Label htmlFor={`${ids}-context`} className="text-xs">{t("settings.sections.llm.contextWindow")}</Label>
        <ContextSizeSelector
          id={`${ids}-context`}
          value={card.maxContextSize ?? DEFAULT_MAX_CONTEXT_TOKENS}
          onChange={(v) => onUpdate({ maxContextSize: v })}
        />
      </div>

      <ReasoningControls value={card.reasoning ?? { mode: "auto" }} onChange={(reasoning) => onUpdate({ reasoning })} />
      {(card.apiMode === "anthropic_messages" || card.apiMode === "chat_completions" || card.apiMode === "responses") && (
        <PromptCacheTtlControl value={card.promptCacheTtl} onChange={(promptCacheTtl) => onUpdate({ promptCacheTtl })} />
      )}

      {/* HTTP transport timeouts (UI 可调秒数, 存毫秒)。留空 = 默认。 */}
      <HttpTimeoutControls
        value={{
          httpConnectTimeoutMs: card.httpConnectTimeoutMs,
          httpHeaderTimeoutMs: card.httpHeaderTimeoutMs,
          httpStreamIdleMs: card.httpStreamIdleMs,
        }}
        onChange={(patch) => onUpdate(patch)}
      />

      <div className="flex justify-end border-t pt-3">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={onDelete}
          className="text-destructive hover:bg-destructive/10 hover:text-destructive"
        >
          <Trash2 className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
          {t("settings.sections.shared.deleteConfig")}
        </Button>
      </div>
    </div>
  )
}
