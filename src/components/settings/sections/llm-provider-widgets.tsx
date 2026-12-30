import { Suspense, lazy, useEffect, useId, useMemo, useState, useRef } from "react"
import { DEFAULT_MAX_CONTEXT_TOKENS } from "@/lib/llm-context-limits"
import { ChevronDown, ChevronRight, AlertCircle, CheckCircle2 } from "lucide-react"
import { useTranslation } from "react-i18next"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  useWikiStore,
  type PromptCacheTtl,
  type ProviderOverride,
  type ReasoningConfig,
  type ReasoningMode,
  type SavedModel,
} from "@/stores/wiki-store"
import { selectLlmSlice } from "@/stores/store-config-slices"
import { type LlmPreset } from "@/lib/llm-config/llm-presets"
import { ContextSizeSelector } from "../context-size-selector"
import { clampHttpTimeoutMs, resolveConfig } from "@/lib/llm-config/preset-resolver"
import { normalizeEndpoint } from "@/lib/endpoint-normalizer"
import { AZURE_OPENAI_API_VERSION } from "@/lib/azure-openai"
import { fetchLlmModelList } from "@/lib/settings-model-list"
import { useBatchModelTest } from "../hooks/use-batch-model-test"
import { ModelSelectInput } from "../model-select-input"
import { SavedModelsManager } from "./saved-models-manager"
import { CommitNumberInput, SettingsSwitch } from "../settings-widgets"
import { toErrorMessage } from "@/lib/utils"
import { toast } from "@/lib/toast"
import {
  ClaudeCliStatusPill,
  CodexCliStatusPill,
  CursorProxyStatusBadge,
} from "./llm-provider-cli-pills"

export type { CursorProxyStatusPayload, DetectResult } from "./llm-provider-cli-pills"

export interface PresetRowProps {
  preset: LlmPreset
  override: ProviderOverride | undefined
  isActive: boolean
  isEnabled: boolean
  isExpanded: boolean
  savedHere: boolean
  onToggleActive: () => void
  onToggleEnabled: () => void
  onToggleExpand: () => void
  onChange: (patch: ProviderOverride) => void
}

export type ModelActionState =
  | { loading: boolean; success: boolean; message: string }
  | null

type ApiWireMode = "chat_completions" | "responses" | "anthropic_messages"
type AzureModelFamily = NonNullable<ProviderOverride["azureModelFamily"]>
type ResolvedLlmConfig = ReturnType<typeof resolveConfig>
type BatchModelTestState = ReturnType<typeof useBatchModelTest>["modelTestState"]

const CUSTOM_WIRE_MODES: ReadonlyArray<{ value: ApiWireMode; labelKey: string }> = [
  { value: "chat_completions", labelKey: "settings.sections.llm.wireOpenAi" },
  { value: "responses", labelKey: "settings.sections.llm.wireResponses" },
  { value: "anthropic_messages", labelKey: "settings.sections.llm.wireAnthropic" },
]

interface UsePresetRowModelActionsArgs {
  preset: LlmPreset
  savedModels: SavedModel[]
  apiKey: string
  apiMode: ApiWireMode
  baseUrl: string
  model: string
  explicitOverrideModel?: string
  resolvedConfig: ResolvedLlmConfig
  onChange: (patch: ProviderOverride) => void
}

function usePresetRowModelActions({
  preset,
  savedModels,
  apiKey,
  apiMode,
  baseUrl,
  model,
  explicitOverrideModel,
  resolvedConfig,
  onChange,
}: UsePresetRowModelActionsArgs) {
  const { t } = useTranslation()
  const [modelOptions, setModelOptions] = useState<string[]>([])
  const [modelListState, setModelListState] = useState<ModelActionState>(null)
  const [isModelSelectionExpanded, setIsModelSelectionExpanded] = useState(false)
  const { modelTestState, runBatchTest, retryFailed } = useBatchModelTest(t)

  useEffect(() => {
    setModelOptions([])
    setModelListState(null)
  }, [apiKey, apiMode, baseUrl, preset.id, preset.provider])

  async function loadModelOptions() {
    setModelListState({ loading: true, success: false, message: t("settings.sections.shared.loadingModels") })
    try {
      const result = await fetchLlmModelList(resolvedConfig)
      setModelOptions(result.models)
      // 拉取成功后自动展开模型选择区域
      setIsModelSelectionExpanded(true)
      setModelListState({
        loading: false,
        success: true,
        message: t("settings.sections.shared.modelListSuccess", { count: result.models.length }),
      })
    } catch (error) {
      setModelListState({
        loading: false,
        success: false,
        message: t("settings.sections.shared.modelListFailed", { message: toErrorMessage(error) }),
      })
    }
  }

  function toggleModelSelection(modelId: string) {
    const isSelected = savedModels.some((m) => m.model === modelId)
    const updatedModels = isSelected
      ? savedModels.filter((m) => m.model !== modelId)
      : [
          ...savedModels,
          {
            id: `model-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
            name: modelId,
            model: modelId,
            apiKey,
            customEndpoint: baseUrl,
            createdAt: Date.now(),
          },
        ]
    onChange({ savedModels: updatedModels })
  }

  async function runSelectedModelTest() {
    const savedIds = savedModels.map((m) => m.model)
    const trimmedOverride = explicitOverrideModel?.trim() || ""
    const modelsToTest =
      savedIds.length > 0
        ? trimmedOverride && !savedIds.includes(trimmedOverride)
          ? [trimmedOverride, ...savedIds]
          : savedIds
        : [model]
    await runBatchTest(modelsToTest, (modelId) => ({ ...resolvedConfig, model: modelId }))
  }

  async function retryFailedModels() {
    await retryFailed((modelId) => ({ ...resolvedConfig, model: modelId }))
  }

  return {
    modelOptions,
    modelListState,
    modelTestState,
    isModelSelectionExpanded,
    setIsModelSelectionExpanded,
    loadModelOptions,
    toggleModelSelection,
    runSelectedModelTest,
    retryFailedModels,
  }
}

interface PresetRowSummaryProps {
  preset: LlmPreset
  panelId: string
  isEnabled: boolean
  isExpanded: boolean
  hasConfig: boolean
  savedModelsCount: number
  savedHere: boolean
  onToggleExpand: () => void
  onToggleEnabled: () => void
}

const LOCALIZED_PRESET_LABEL_KEYS: Readonly<Record<string, string>> = {
  custom: "components.novelFinal.runtimeLabels.llmPresets.custom",
  "kimi-cn": "components.novelFinal.runtimeLabels.llmPresets.kimi-cn",
  zhipu: "components.novelFinal.runtimeLabels.llmPresets.zhipu",
  "minimax-cn": "components.novelFinal.runtimeLabels.llmPresets.minimax-cn",
  "bailian-coding": "components.novelFinal.runtimeLabels.llmPresets.bailian-coding",
  "xiaomi-mimo": "components.novelFinal.runtimeLabels.llmPresets.xiaomi-mimo",
  "volcengine-ark": "components.novelFinal.runtimeLabels.llmPresets.volcengine-ark",
}

function PresetRowSummary({
  preset, panelId, isEnabled, isExpanded, hasConfig, savedModelsCount, savedHere, onToggleExpand, onToggleEnabled,
}: PresetRowSummaryProps) {
  const { t } = useTranslation()
  const labelKey = LOCALIZED_PRESET_LABEL_KEYS[preset.id]
  const displayLabel = labelKey ? t(labelKey) : preset.label
  const displayHint =
    preset.id === "custom"
      ? t("components.novelFinal.runtimeLabels.llmPresets.customHint")
      : preset.hint
  return (
    <div className="flex items-center gap-3 px-3 py-2.5">
      {/* 单一展开按钮：chevron 只是装饰图标，不再单独占一个 Tab 停靠点 */}
      <button
        type="button"
        onClick={onToggleExpand}
        aria-expanded={isExpanded}
        aria-controls={panelId}
        title={isExpanded ? t("settings.sections.llm.collapse") : t("settings.sections.llm.expand")}
        className="flex min-w-0 flex-1 items-start gap-3 rounded-md text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span className="mt-0.5 shrink-0 rounded p-0.5 text-muted-foreground" aria-hidden="true">
          {isExpanded ? <ChevronDown className="h-4 w-4 shrink-0" /> : <ChevronRight className="h-4 w-4 shrink-0" />}
        </span>
        <span className="block min-w-0 flex-1">
          <span className="flex items-center gap-2 min-w-0">
            <span className="truncate text-sm font-medium min-w-0">{displayLabel}</span>
            {hasConfig && !isEnabled && (
              <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
                {t("settings.sections.llm.configuredBadge")}
              </span>
            )}
            {isEnabled && savedModelsCount > 0 && (
              <span className="shrink-0 rounded-full bg-primary/20 px-1.5 py-0.5 text-xs font-medium text-primary">
                { /* v8 ignore start -- enabled saved-models count badge JSX */ }
                {t("settings.sections.llm.enabledBadge", { count: savedModelsCount })}
                { /* v8 ignore stop */ }
              </span>
            )}
            {savedHere && (
              <span className="shrink-0 text-xs text-success-foreground">{t("settings.sections.llm.savedBadge")}</span>
            )}
          </span>
          {displayHint && (
            <span className="mt-0.5 block truncate text-xs text-muted-foreground min-w-0">
              {displayHint}
            </span>
          )}
        </span>
      </button>

      {/* 启用/停用：可访问名固定（"启用 {provider}"），状态由 aria-checked 表达；title 仅作悬停提示 */}
      <SettingsSwitch
        checked={isEnabled}
        onCheckedChange={() => onToggleEnabled()}
        label={t("settings.sections.llm.enableProvider", { name: displayLabel })}
        title={isEnabled ? t("settings.sections.llm.toggleOff") : t("settings.sections.llm.toggleOn")}
      />
    </div>
  )
}

interface PresetWireAndEndpointFieldsProps {
  ids: string
  preset: LlmPreset
  apiMode: ApiWireMode
  baseUrl: string
  azureApiVersion: string
  azureModelFamily: AzureModelFamily
  onChange: (patch: ProviderOverride) => void
}

function PresetWireAndEndpointFields({
  ids, preset, apiMode, baseUrl, azureApiVersion, azureModelFamily, onChange,
}: PresetWireAndEndpointFieldsProps) {
  const { t } = useTranslation()
  const showEndpoint = preset.provider === "custom" || preset.provider === "ollama" || preset.provider === "azure"
  return (
    <>
      {preset.provider === "custom" && (
        <div className="space-y-2">
          <Label>{t("settings.sections.llm.apiMode")}</Label>
          <div className="flex flex-wrap gap-2">
            {CUSTOM_WIRE_MODES.map((m) => {
              const active = apiMode === m.value
              return (
                <button
                  key={m.value}
                  type="button"
                  onClick={() => {
                    // Preset 声明了按 wire 区分的 base URL（如 Bailian Coding Plan）时，切换 mode 同步切换 URL
                    const patch: ProviderOverride = { apiMode: m.value }
                    const nextBaseUrl = preset.baseUrlByMode?.[m.value]
                    if (nextBaseUrl) patch.baseUrl = nextBaseUrl
                    onChange(patch)
                  }}
                  aria-label={t(m.labelKey)}
                  aria-pressed={active}
                  className={`rounded-md border px-3 py-1.5 text-sm transition-colors ${
                    active ? "border-primary bg-primary text-primary-foreground" : "border-border hover:bg-accent"
                  }`}
                >
                  {t(m.labelKey)}
                </button>
              )
            })}
          </div>
        </div>
      )}

      {showEndpoint && (
        <EndpointField
          value={baseUrl}
          mode={preset.provider === "azure" ? "azure" : apiMode}
          placeholder={preset.baseUrl ?? "https://your-api.example.com/v1"}
          onChange={(v) => onChange({ baseUrl: v })}
        />
      )}

      {preset.provider === "azure" && (
        <div className="grid gap-4 md:grid-cols-2">
          <div className="space-y-2">
            <Label htmlFor={`${ids}-azure-version`}>{t("settings.sections.llm.azureApiVersion")}</Label>
            <Input
              id={`${ids}-azure-version`}
              aria-describedby={`${ids}-azure-version-hint`}
              value={azureApiVersion}
              onChange={(e) => onChange({ azureApiVersion: e.target.value })}
              placeholder="2024-10-21"
            />
            <p id={`${ids}-azure-version-hint`} className="text-xs text-muted-foreground">
              {t("settings.sections.llm.azureApiVersionHint")}
            </p>
          </div>
          <div className="space-y-2">
            <Label htmlFor={`${ids}-azure-family`}>{t("settings.sections.llm.azureModelFamily")}</Label>
            <select
              id={`${ids}-azure-family`}
              aria-describedby={`${ids}-azure-family-hint`}
              className="w-full rounded-md border bg-background px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              value={azureModelFamily}
              onChange={(e) => onChange({ azureModelFamily: e.target.value as AzureModelFamily })}
            >
              <option value="auto">{t("settings.sections.llm.azureModelFamilyAuto")}</option>
              <option value="gpt5">{t("settings.sections.llm.azureModelFamilyGpt5")}</option>
            </select>
            <p id={`${ids}-azure-family-hint`} className="text-xs text-muted-foreground">
              {t("settings.sections.llm.azureModelFamilyHint")}
            </p>
          </div>
        </div>
      )}
    </>
  )
}

interface PresetCliAndKeyFieldsProps {
  ids: string
  provider: LlmPreset["provider"]
  supportsLocalCliIsolation: boolean
  localCliIsolation: boolean
  codexCliTimeoutMinutes: number
  needsApiKey: boolean
  apiKey: string
  onChange: (patch: ProviderOverride) => void
}

function PresetCliAndKeyFields({
  ids, provider, supportsLocalCliIsolation, localCliIsolation, codexCliTimeoutMinutes, needsApiKey, apiKey, onChange,
}: PresetCliAndKeyFieldsProps) {
  const { t } = useTranslation()
  return (
    <>
      {provider === "claude-code" && <ClaudeCliStatusPill />}
      {provider === "codex-cli" && <CodexCliStatusPill />}
      {provider === "cursor-cli" && <CursorProxyStatusBadge />}

      {supportsLocalCliIsolation && (
        <div className="space-y-2 rounded-md border p-3">
          <div className="flex items-start justify-between gap-3">
            <div>
              <div className="text-sm font-medium">{t("settings.sections.llm.localCliIsolation")}</div>
              <p id={`${ids}-isolation-hint`} className="mt-1 text-xs text-muted-foreground">
                {t("settings.sections.llm.localCliIsolationHint")}
              </p>
            </div>
            <SettingsSwitch
              checked={localCliIsolation}
              onCheckedChange={(next) => onChange({ localCliIsolation: next })}
              label={t("settings.sections.llm.localCliIsolation")}
              describedBy={`${ids}-isolation-hint`}
              title={
                localCliIsolation
                  ? t("settings.sections.llm.localCliIsolationOn")
                  : t("settings.sections.llm.localCliIsolationOff")
              }
            />
          </div>
          <div className="rounded-md bg-muted/50 px-2 py-1.5 text-xs text-muted-foreground">
            {localCliIsolation
              ? t("settings.sections.llm.localCliIsolationOn")
              : t("settings.sections.llm.localCliIsolationOff")}
          </div>
        </div>
      )}

      {provider === "codex-cli" && (
        <div className="space-y-2 rounded-md border p-3">
          <Label htmlFor={`${ids}-codex-timeout`}>{t("settings.sections.llm.codexCliTimeout")}</Label>
          <div className="flex items-center gap-2">
            <CommitNumberInput
              id={`${ids}-codex-timeout`}
              describedBy={`${ids}-codex-timeout-hint`}
              min={1}
              max={240}
              className="w-28"
              value={codexCliTimeoutMinutes}
              onCommit={(nextMinutes) => onChange({ codexCliTimeoutMinutes: nextMinutes })}
            />
            <span className="text-xs text-muted-foreground">{t("settings.sections.llm.codexCliTimeoutUnit")}</span>
          </div>
          <p id={`${ids}-codex-timeout-hint`} className="text-xs text-muted-foreground">
            {t("settings.sections.llm.codexCliTimeoutHint")}
          </p>
        </div>
      )}

      {needsApiKey && (
        <div className="space-y-2">
          <Label htmlFor={`${ids}-key`}>{t("settings.sections.llm.apiKey")}</Label>
          <Input
            id={`${ids}-key`}
            type="password"
            value={apiKey}
            onChange={(e) => onChange({ apiKey: e.target.value })}
            placeholder={
              provider === "custom"
                ? t("settings.sections.llm.apiKeyPlaceholderCustom")
                : t("settings.sections.llm.apiKeyPlaceholder")
            }
          />
        </div>
      )}
    </>
  )
}

interface PresetFetchedModelsPanelProps {
  fetchedPanelId: string
  modelOptions: string[]
  savedModels: SavedModel[]
  isExpanded: boolean
  onToggleExpand: () => void
  onToggleModel: (modelId: string) => void
}

function PresetFetchedModelsPanel({
  fetchedPanelId, modelOptions, savedModels, isExpanded, onToggleExpand, onToggleModel,
}: PresetFetchedModelsPanelProps) {
  const { t } = useTranslation()
  const savedModelsTextareaRef = useRef<HTMLTextAreaElement>(null)
  return (
    <>
      {modelOptions.length > 0 && (
        <div className="space-y-2 border-t pt-4">
          <div className="flex items-center justify-between">
            <button
              type="button"
              onClick={onToggleExpand}
              aria-expanded={isExpanded}
              aria-controls={fetchedPanelId}
              aria-label={`${t("settings.sections.llm.fetchedModelsCount", { count: modelOptions.length })} ${t("settings.sections.llm.selectedModelsCount", { count: savedModels.length })}`}
              className="flex min-h-6 items-center gap-2 rounded text-xs font-medium hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <span>{t("settings.sections.llm.fetchedModelsCount", { count: modelOptions.length })}</span>
              <span className="text-muted-foreground">
                {t("settings.sections.llm.selectedModelsCount", { count: savedModels.length })}
              </span>
            </button>
          </div>
          {isExpanded && (
            <div id={fetchedPanelId} className="space-y-2">
              <div className="text-xs text-muted-foreground">{t("settings.sections.llm.toggleModelHint")}</div>
              <div className="flex flex-wrap gap-2">
                {modelOptions.map((modelId) => {
                  const isSelected = savedModels.some((m) => m.model === modelId)
                  return (
                    <button
                      key={modelId}
                      type="button"
                      onClick={() => onToggleModel(modelId)}
                      aria-pressed={isSelected}
                      className={`min-h-6 rounded-md border px-2 py-1 text-xs transition-colors ${
                        isSelected ? "border-primary bg-primary text-primary-foreground" : "border-border bg-background hover:bg-accent"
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
      )}

      {savedModels.length > 0 && (
        <div className="space-y-2">
          <Label className="text-xs">{t("settings.sections.llm.selectedModels")}</Label>
          <textarea
            ref={savedModelsTextareaRef}
            value={savedModels.map((m) => m.model).join(", ")}
            readOnly
            placeholder={t("settings.sections.llm.pleaseFetchModels")}
            className="flex min-h-[40px] w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50 resize-none"
            rows={1}
          />
        </div>
      )}
    </>
  )
}

interface PresetModelActionsBarProps {
  modelListState: ModelActionState
  modelTestState: BatchModelTestState
  onFetchModels: () => void
  onTestModels: () => void
  onRetryFailed: () => void
}

function PresetModelActionsBar({
  modelListState, modelTestState, onFetchModels, onTestModels, onRetryFailed,
}: PresetModelActionsBarProps) {
  const { t } = useTranslation()
  const disabled = modelListState?.loading || modelTestState?.loading
  const fetchLabel = modelListState?.loading ? t("settings.sections.llm.loadingModels") : t("settings.sections.llm.fetchModels")
  const testLabel = modelTestState?.loading ? t("settings.sections.shared.testing") : t("settings.sections.shared.testModel")
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          onClick={onFetchModels}
          disabled={disabled}
          aria-label={fetchLabel}
          className="rounded-md border px-3 py-1.5 text-xs hover:bg-accent disabled:cursor-not-allowed disabled:opacity-60"
        >
          {fetchLabel}
        </button>
        <button
          type="button"
          onClick={onTestModels}
          disabled={disabled}
          aria-label={testLabel}
          className="rounded-md border px-3 py-1.5 text-xs hover:bg-accent disabled:cursor-not-allowed disabled:opacity-60"
        >
          {testLabel}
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

const LOCAL_CLI_PROVIDERS = new Set<LlmPreset["provider"]>(["claude-code", "codex-cli", "antigravity-cli"])
const LocalOllamaHealthCard = lazy(() =>
  import("./local-ollama-health-card").then((m) => ({ default: m.LocalOllamaHealthCard })),
)
const ISOLATION_CLI_PROVIDERS = new Set<LlmPreset["provider"]>(["claude-code", "codex-cli"])
const NO_API_KEY_PROVIDERS = new Set<LlmPreset["provider"]>(["claude-code", "codex-cli", "antigravity-cli", "ollama", "cursor-cli"])
const PROMPT_CACHE_WIRE_MODES = new Set<ApiWireMode>(["anthropic_messages", "chat_completions", "responses"])
const pickPresetField = <T,>(overrideVal: T | undefined, presetVal: T | undefined, fallback: T): T => overrideVal ?? presetVal ?? fallback
const supportsPromptCacheTtl = (provider: LlmPreset["provider"], apiMode: ApiWireMode): boolean =>
  provider === "anthropic" || provider === "openai" || (provider === "custom" && PROMPT_CACHE_WIRE_MODES.has(apiMode))

export function PresetRow({
  preset, override, isEnabled, isExpanded, savedHere, onToggleEnabled, onToggleExpand, onChange,
}: PresetRowProps) {
  const { t } = useTranslation()
  const ids = useId()
  const panelId = `${ids}-panel`
  const ov = useMemo(() => override ?? {}, [override])
  const savedModels = ov.savedModels ?? []
  const model = ov.model?.trim() || preset.defaultModel || ""
  const apiKey = ov.apiKey ?? ""
  const apiMode = pickPresetField<ApiWireMode>(ov.apiMode, preset.apiMode, "chat_completions")
  const baseUrl = pickPresetField(ov.baseUrl, preset.baseUrl, "")
  const azureApiVersion = pickPresetField(ov.azureApiVersion, preset.azureApiVersion, AZURE_OPENAI_API_VERSION)
  const azureModelFamily = pickPresetField<AzureModelFamily>(ov.azureModelFamily, preset.azureModelFamily, "auto")
  const context = pickPresetField(ov.maxContextSize, preset.suggestedContextSize, DEFAULT_MAX_CONTEXT_TOKENS)
  const reasoning = ov.reasoning ?? { mode: "auto" as const }
  const localCliIsolation = ov.localCliIsolation === true
  const codexCliTimeoutMinutes = Math.max(1, Math.min(240, ov.codexCliTimeoutMinutes ?? 10))
  const isLocalCliProvider = LOCAL_CLI_PROVIDERS.has(preset.provider)
  // 仅 Claude Code 与 Codex CLI 支持隔离参数；本地 CLI / Ollama / Cursor 复用本地环境无需 API Key
  const supportsLocalCliIsolation = ISOLATION_CLI_PROVIDERS.has(preset.provider)
  const hasConfig = [apiKey, ov.baseUrl, ov.model, ov.azureApiVersion, ov.azureModelFamily].some(Boolean)
  const needsApiKey = !NO_API_KEY_PROVIDERS.has(preset.provider)

  const resolvedConfig = useMemo(
    () => resolveConfig(preset, ov, useWikiStore.getState().llmConfig),
    [ov, preset],
  )
  const actions = usePresetRowModelActions({
    preset, savedModels, apiKey, apiMode, baseUrl, model, explicitOverrideModel: ov.model, resolvedConfig, onChange,
  })

  return (
    <div className={`rounded-lg border transition-colors ${isEnabled ? "border-primary/60 bg-primary/5" : "border-border"}`}>
      <PresetRowSummary
        preset={preset}
        panelId={panelId}
        isEnabled={isEnabled}
        isExpanded={isExpanded}
        hasConfig={hasConfig}
        savedModelsCount={savedModels.length}
        savedHere={savedHere}
        onToggleExpand={onToggleExpand}
        onToggleEnabled={onToggleEnabled}
      />
      {isExpanded && (
        <div id={panelId} className="space-y-4 border-t bg-background/50 px-4 py-3">
          <PresetWireAndEndpointFields
            ids={ids}
            preset={preset}
            apiMode={apiMode}
            baseUrl={baseUrl}
            azureApiVersion={azureApiVersion}
            azureModelFamily={azureModelFamily}
            onChange={onChange}
          />
          <PresetCliAndKeyFields
            ids={ids}
            provider={preset.provider}
            supportsLocalCliIsolation={supportsLocalCliIsolation}
            localCliIsolation={localCliIsolation}
            codexCliTimeoutMinutes={codexCliTimeoutMinutes}
            needsApiKey={needsApiKey}
            apiKey={apiKey}
            onChange={onChange}
          />
          {preset.provider === "ollama" && (
            <Suspense fallback={null}>
              <LocalOllamaHealthCard baseUrl={baseUrl || undefined} onSelectModel={(nextModel) => onChange({ model: nextModel })} />
            </Suspense>
          )}
          <div className="space-y-2">
            <Label htmlFor={`${ids}-model`}>
              {preset.provider === "azure" ? t("settings.sections.llm.deploymentName") : t("settings.sections.llm.model")}
            </Label>
            <ModelPicker
              id={`${ids}-model`}
              value={model}
              suggestions={preset.suggestedModels ?? []}
              fetchedModels={actions.modelOptions}
              placeholder={preset.defaultModel ?? "e.g. gpt-4o"}
              selectPlaceholder={t("settings.sections.shared.modelSelectPlaceholder")}
              inputPlaceholder={t("settings.sections.shared.modelManualPlaceholder")}
              onChange={(v) => onChange({ model: v })}
            />
          </div>
          <PresetFetchedModelsPanel
            fetchedPanelId={`${ids}-fetched`}
            modelOptions={actions.modelOptions}
            savedModels={savedModels}
            isExpanded={actions.isModelSelectionExpanded}
            onToggleExpand={() => actions.setIsModelSelectionExpanded(!actions.isModelSelectionExpanded)}
            onToggleModel={actions.toggleModelSelection}
          />
          <SavedModelsManager savedModels={savedModels} onChange={(models) => onChange({ savedModels: models })} />
          <PresetModelActionsBar
            modelListState={actions.modelListState}
            modelTestState={actions.modelTestState}
            onFetchModels={() => void actions.loadModelOptions()}
            onTestModels={() => void actions.runSelectedModelTest()}
            onRetryFailed={() => void actions.retryFailedModels()}
          />
          <div className="space-y-2">
            <Label htmlFor={`${ids}-context`}>{t("settings.sections.llm.contextWindow")}</Label>
            <ContextSizeSelector id={`${ids}-context`} value={context} onChange={(v) => onChange({ maxContextSize: v })} />
          </div>
          <div className="space-y-2">
            <Label htmlFor={`${ids}-max-output`}>{t("settings.sections.llm.maxOutputTokens")}</Label>
            <CommitNumberInput
              id={`${ids}-max-output`}
              describedBy={`${ids}-max-output-hint`}
              min={256}
              max={Number.MAX_SAFE_INTEGER}
              step={256}
              placeholder="4096"
              value={ov.maxOutputTokens}
              onCommit={(maxOutputTokens) => onChange({ maxOutputTokens })}
              onClear={() => onChange({ maxOutputTokens: undefined })}
            />
            <p id={`${ids}-max-output-hint`} className="text-xs text-muted-foreground">
              {t("settings.sections.llm.maxOutputTokensHint")}
            </p>
          </div>
          {!isLocalCliProvider && (
            <HttpTimeoutControls
              value={{
                httpConnectTimeoutMs: ov.httpConnectTimeoutMs,
                httpHeaderTimeoutMs: ov.httpHeaderTimeoutMs,
                httpStreamIdleMs: ov.httpStreamIdleMs,
              }}
              onChange={(patch) => onChange(patch)}
            />
          )}
          <ReasoningControls value={reasoning} onChange={(next) => onChange({ reasoning: next })} />
          {supportsPromptCacheTtl(preset.provider, apiMode) && (
            <PromptCacheTtlControl value={ov.promptCacheTtl} onChange={(promptCacheTtl) => onChange({ promptCacheTtl })} />
          )}
        </div>
      )}
    </div>
  )
}

/**
 * HTTP 三档超时输入 (单位: 秒, 存毫秒)。留空 = undefined = 沿用各档硬编码默认。
 * PresetRow 与 CustomProviderCard 共用, 与 ReasoningControls 同级的纯展示组件。
 */

export interface EndpointFieldProps {
  value: string
  mode: "chat_completions" | "responses" | "anthropic_messages" | "azure"
  placeholder: string
  onChange: (value: string) => void
}

/**
 * Endpoint input with live feedback + auto-fix on blur. The hint line
 * below the field tells the user what we'd normalize to (and why) while
 * they're typing; the input doesn't nag — it just shows the preview. On
 * blur, if normalization would change the value, we apply it.
 */
function EndpointField({ value, mode, placeholder, onChange }: EndpointFieldProps) {
  const { t } = useTranslation()
  const inputId = useId()
  const preview = useMemo(() => normalizeEndpoint(value, mode), [value, mode])

  function handleBlur() {
    if (preview.changed && preview.normalized !== value.trim()) {
      onChange(preview.normalized)
    }
  }

  const showHint = value.trim().length > 0 && (preview.changed || preview.warning)

  return (
    <div className="space-y-1.5">
      <Label htmlFor={inputId}>{t("settings.sections.llm.endpoint")}</Label>
      <Input
        id={inputId}
        aria-describedby={showHint ? `${inputId}-hint` : undefined}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onBlur={handleBlur}
        placeholder={placeholder}
      />
      {showHint && (
        <div
          id={`${inputId}-hint`}
          className={`flex items-start gap-1.5 rounded-md border px-2 py-1.5 text-xs ${
            preview.changed
              ? "border-warning/40 bg-warning/5 text-warning-foreground"
              : "border-info/40 bg-info/5 text-info"
          }`}
        >
          {preview.changed ? (
            <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          ) : (
            <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          )}
          <div className="min-w-0 flex-1 space-y-0.5">
            {preview.changed && (
              <div>
                {t("settings.sections.llm.endpointPreviewWillUse")}{" "}
                <code className="break-all rounded bg-background/60 px-1 py-0.5 font-mono">
                  {preview.normalized || t("settings.sections.llm.emptyValue")}
                </code>
                <span className="ml-1 text-muted-foreground">
                  {t("settings.sections.llm.endpointPreviewAutoApply")}
                </span>
              </div>
            )}
            {preview.warning && <div>{preview.warning}</div>}
          </div>
        </div>
      )}
    </div>
  )
}

export interface ModelPickerProps {
  value: string
  suggestions: string[]
  fetchedModels: string[]
  placeholder: string
  selectPlaceholder: string
  inputPlaceholder: string
  onChange: (value: string) => void
  /** 手动输入框 id，供外部 <Label htmlFor> 关联。 */
  id?: string
}

/**
 * Model input with a chip-based suggestion row above it. The input stays
 * free-text so users can always type unlisted models (fine-tunes, preview
 * IDs, local Ollama tags, etc.). Clicking a chip just fills the input.
 *
 * The currently-selected chip (if the value matches one of the suggestions)
 * gets the accent highlight so users can see at a glance which preset
 * model is active without reading the text field. Presets with no
 * `suggestedModels` render the input alone.
 */
function ModelPicker({
  value,
  suggestions,
  fetchedModels,
  placeholder,
  selectPlaceholder,
  inputPlaceholder,
  onChange,
  id,
}: ModelPickerProps) {
  const { t } = useTranslation()
  const hasSuggestions = suggestions.length > 0
  const isCustom = hasSuggestions && value.length > 0 && !suggestions.includes(value)
  const mergedOptions = useMemo(
    () => Array.from(new Set([...fetchedModels, value].map((item) => item.trim()).filter(Boolean))),
    [fetchedModels, value],
  )

  return (
    <div className="space-y-2">
      {hasSuggestions && (
        <div className="flex flex-wrap gap-1.5">
          {suggestions.map((m) => {
            const active = m === value
            return (
              <button
                key={m}
                type="button"
                onClick={() => onChange(m)}
                aria-pressed={active}
                className={`min-h-6 rounded-md border px-2 py-0.5 text-xs font-mono transition-colors ${
                  active
                    ? "border-primary bg-primary text-primary-foreground"
                    : "border-border bg-background hover:bg-accent hover:text-accent-foreground"
                }`}
                title={t("settings.sections.llm.useModel", { model: m })}
              >
                {m}
              </button>
            )
          })}
          <button
            type="button"
            onClick={() => onChange("")}
            aria-pressed={isCustom}
            className={`min-h-6 rounded-md border px-2 py-0.5 text-xs transition-colors ${
              isCustom
                ? "border-primary/60 bg-primary/10 text-primary"
                : "border-dashed border-muted-foreground/40 text-muted-foreground hover:bg-accent hover:text-accent-foreground"
            }`}
            title={t("settings.sections.llm.typeCustomModel")}
          >
            {isCustom
              ? t("settings.sections.llm.customModelBadge", { model: value })
              : t("settings.sections.llm.customModel")}
          </button>
        </div>
      )}
      <ModelSelectInput
        id={id}
        value={value}
        options={mergedOptions}
        onChange={onChange}
        selectPlaceholder={selectPlaceholder}
        inputPlaceholder={inputPlaceholder || placeholder}
      />
    </div>
  )
}

export function HttpTimeoutControls({
  value,
  onChange,
}: {
  value: {
    httpConnectTimeoutMs?: number
    httpHeaderTimeoutMs?: number
    httpStreamIdleMs?: number
  }
  onChange: (patch: {
    httpConnectTimeoutMs?: number
    httpHeaderTimeoutMs?: number
    httpStreamIdleMs?: number
  }) => void
}) {
  const { t } = useTranslation()
  const ids = useId()
  const editTimeout = (
    key: "httpConnectTimeoutMs" | "httpHeaderTimeoutMs" | "httpStreamIdleMs",
    raw: string,
  ) => {
    const ms = raw.trim() === "" ? undefined : clampHttpTimeoutMs(Number(raw.trim()) * 1000, key)
    if (key === "httpConnectTimeoutMs") onChange({ httpConnectTimeoutMs: ms })
    else if (key === "httpHeaderTimeoutMs") onChange({ httpHeaderTimeoutMs: ms })
    else onChange({ httpStreamIdleMs: ms })
  }
  const row = (
    key: "httpConnectTimeoutMs" | "httpHeaderTimeoutMs" | "httpStreamIdleMs",
    label: string,
    min: number,
    max: number,
    ms: number | undefined,
  ) => (
    <div key={key} className="flex items-center gap-2">
      <label htmlFor={`${ids}-${key}`} className="w-16 text-xs text-muted-foreground">{label}</label>
      <Input
        id={`${ids}-${key}`}
        aria-describedby={`${ids}-hint`}
        type="number"
        min={min}
        max={max}
        className="w-28"
        placeholder={t("settings.sections.llm.httpTimeoutDefault")}
        value={ms == null ? "" : Math.round(ms / 1000)}
        onChange={(e) => editTimeout(key, e.target.value)}
      />
      <span className="text-xs text-muted-foreground">{t("settings.sections.llm.httpTimeoutUnit")}</span>
    </div>
  )
  return (
    <div className="space-y-2 rounded-md border p-3">
      <Label>{t("settings.sections.llm.httpTimeouts")}</Label>
      {row("httpConnectTimeoutMs", t("settings.sections.llm.httpConnectTimeout"), 5, 300, value.httpConnectTimeoutMs)}
      {row("httpHeaderTimeoutMs", t("settings.sections.llm.httpHeaderTimeout"), 5, 300, value.httpHeaderTimeoutMs)}
      {row("httpStreamIdleMs", t("settings.sections.llm.httpStreamIdleMs"), 30, 600, value.httpStreamIdleMs)}
      <p id={`${ids}-hint`} className="text-xs text-muted-foreground">
        {t("settings.sections.llm.httpTimeoutsHint")}
      </p>
    </div>
  )
}

export function ReasoningControls({
  value,
  onChange,
}: {
  value: ReasoningConfig
  onChange: (value: ReasoningConfig) => void
}) {
  const { t } = useTranslation()
  const budgetId = useId()
  const modes: { value: ReasoningMode; label: string }[] = [
    { value: "auto", label: t("settings.sections.llm.reasoning.auto") },
    { value: "off", label: t("settings.sections.llm.reasoning.off") },
    { value: "low", label: t("settings.sections.llm.reasoning.low") },
    { value: "medium", label: t("settings.sections.llm.reasoning.medium") },
    { value: "high", label: t("settings.sections.llm.reasoning.high") },
    { value: "max", label: t("settings.sections.llm.reasoning.max") },
    { value: "custom", label: t("settings.sections.llm.reasoning.custom") },
  ]

  return (
    <div className="space-y-2">
      <Label>{t("settings.sections.llm.reasoning.title")}</Label>
      <div className="flex flex-wrap gap-1.5">
        {modes.map((m) => {
          const active = value.mode === m.value
          return (
            <button
              key={m.value}
              type="button"
              onClick={() => onChange({ ...value, mode: m.value })}
              aria-pressed={active}
              className={`min-h-6 rounded-md border px-2.5 py-1 text-xs transition-colors ${
                active
                  ? "border-primary bg-primary text-primary-foreground"
                  : "border-border hover:bg-accent"
              }`}
            >
              {m.label}
            </button>
          )
        })}
      </div>
      {value.mode === "custom" && (
        <div className="flex items-center gap-2">
          <Input
            id={budgetId}
            type="number"
            min={0}
            className="w-28"
            value={value.budgetTokens ?? ""}
            onChange={(e) => {
              const raw = e.target.value.trim()
              const n = Number(raw)
              onChange({
                ...value,
                budgetTokens: raw === "" || !Number.isFinite(n) ? undefined : Math.max(0, n),
              })
            }}
            placeholder="1024"
          />
          <label htmlFor={budgetId} className="text-xs text-muted-foreground">
            {t("settings.sections.llm.reasoning.budgetTokens")}
          </label>
        </div>
      )}
      <p className="text-xs text-muted-foreground">
        {t("settings.sections.llm.reasoning.hint")}
      </p>
    </div>
  )
}

/**
 * Anthropic Prompt Caching TTL 切换（5m 默认 / 1h 扩展）。
 * PresetRow（Anthropic / custom+anthropic_messages）与 CustomProviderCard 共用。
 */
export function PromptCacheTtlControl({
  value,
  onChange,
}: {
  value: PromptCacheTtl | undefined
  onChange: (next: PromptCacheTtl) => void
}) {
  const { t } = useTranslation()
  const labelId = useId()
  const current: PromptCacheTtl = value === "1h" ? "1h" : "5m"
  const options: { value: PromptCacheTtl; label: string }[] = [
    { value: "5m", label: t("settings.sections.llm.promptCacheTtl5m") },
    { value: "1h", label: t("settings.sections.llm.promptCacheTtl1h") },
  ]
  return (
    <div className="space-y-1.5" data-testid="prompt-cache-ttl-control">
      <span id={labelId} className="block text-sm font-medium leading-none">
        {t("settings.sections.llm.promptCacheTtl")}
      </span>
      <div role="group" aria-labelledby={labelId} className="flex flex-wrap gap-1.5">
        {options.map((option) => {
          const active = current === option.value
          return (
            <button
              key={option.value}
              type="button"
              data-testid={`prompt-cache-ttl-${option.value}`}
              onClick={() => onChange(option.value)}
              aria-pressed={active}
              className={`rounded-md border px-2.5 py-1 text-xs transition-colors ${
                active
                  ? "border-primary bg-primary text-primary-foreground"
                  : "border-border bg-background hover:bg-accent"
              }`}
            >
              {option.label}
            </button>
          )
        })}
      </div>
      <p className="text-xs text-muted-foreground">{t("settings.sections.llm.promptCacheTtlHint")}</p>
    </div>
  )
}

/** Standard chat opt-in switch: single-shot failover to local Claude Code CLI on unreachable HTTP endpoints. */
export function ClaudeCliFailoverCard() {
  const { t } = useTranslation()
  const llmConfig = useWikiStore(selectLlmSlice)
  const setLlmConfig = useWikiStore((s) => s.setLlmConfig)
  const enabled = llmConfig.claudeCliFailoverEnabled === true
  const labelId = useId()
  const hintId = useId()
  const handleToggle = (next: boolean) => {
    const updated = { ...llmConfig, claudeCliFailoverEnabled: next }
    setLlmConfig(updated)
    void import("@/lib/project-store")
      .then(({ saveLlmConfig }) => saveLlmConfig(updated))
      .catch((err) => {
        const message = toErrorMessage(err)
        console.warn("[settings] saveLlmConfig failed:", err)
        toast.error(t("settings.sections.llm.saveFailed", { message }))
      })
  }
  return (
    <div
      className="flex items-start justify-between gap-4 rounded-lg border border-border/60 bg-muted/20 p-4"
      data-testid="claude-cli-failover-card"
    >
      <div className="space-y-1">
        <Label id={labelId}>{t("settings.sections.llm.claudeCliFailoverEnabled")}</Label>
        <p id={hintId} className="text-xs text-muted-foreground leading-5">
          {t("settings.sections.llm.claudeCliFailoverEnabledHint")}
        </p>
        <p className="text-xs text-muted-foreground">
          {enabled ? t("settings.sections.llm.claudeCliFailoverOn") : t("settings.sections.llm.claudeCliFailoverOff")}
        </p>
      </div>
      <SettingsSwitch
        checked={enabled}
        onCheckedChange={handleToggle}
        labelledBy={labelId}
        describedBy={hintId}
        data-testid="claude-cli-failover-switch"
      />
    </div>
  )
}
