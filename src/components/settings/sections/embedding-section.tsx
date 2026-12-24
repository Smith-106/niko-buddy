// SPDX-License-Identifier: GPL-3.0-only

import { useCallback, useEffect, useId, useRef, useState } from "react"
import { ChevronDown, ChevronRight, Loader2 } from "lucide-react"
import { useTranslation } from "react-i18next"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { useWikiStore } from "@/stores/wiki-store"
import {
  embedAllPages,
  getEmbeddingCount,
  getLastEmbeddingError,
  getLastReconcileOutcome,
  legacyVectorRowCount,
  type EmbeddingReconcileOutcome,
} from "@/lib/embedding"
import { fetchEmbeddingModelList } from "@/lib/settings-model-list"
import { testSettingsEmbeddingModel } from "@/lib/settings-model-test"
import { ModelSelectInput } from "../model-select-input"
import { ResourceLink } from "../resource-link"
import { SettingsSwitch } from "../settings-widgets"
import type { SettingsDraft, DraftSetter } from "../settings-types"
import { isCloudAiEndpointUrl } from "@/lib/privacy-consent"
import { toErrorMessage } from "@/lib/utils"

const SILICONFLOW_RESOURCE_URL = "https://cloud.siliconflow.cn/i/1lKTd7hi"

interface Props {
  draft: SettingsDraft
  setDraft: DraftSetter
}

type ReindexState =
  | { kind: "idle" }
  | { kind: "running"; done: number; total: number }
  | { kind: "done"; count: number }

type ProbeStatus = {
  loading: boolean
  success: boolean
  message: string
} | null

function useReindexAbortController(): () => AbortSignal {
  const ref = useRef<AbortController | null>(null)
  useEffect(() => () => { ref.current?.abort() }, [])
  return useCallback(() => {
    ref.current?.abort()
    const next = new AbortController()
    ref.current = next
    return next.signal
  }, [])
}

function parsePositiveInteger(value: string): number | undefined {
  const trimmed = value.trim()
  if (trimmed === "") return undefined
  const n = Number(trimmed)
  if (!Number.isFinite(n) || n <= 0) return undefined
  return Math.floor(n)
}

type WikiProject = ReturnType<typeof useWikiStore.getState>["project"]
type WikiEmbeddingConfig = ReturnType<typeof useWikiStore.getState>["embeddingConfig"]

function buildEmbeddingDraftConfig(draft: SettingsDraft) {
  return {
    enabled: true,
    endpoint: draft.embeddingEndpoint,
    apiKey: draft.embeddingApiKey,
    model: draft.embeddingModel,
    outputDimensionality: draft.embeddingOutputDimensionality,
    maxChunkChars: draft.embeddingMaxChunkChars,
    overlapChunkChars: draft.embeddingOverlapChunkChars,
  }
}

function useEmbeddingModelProbe(draft: SettingsDraft) {
  const { t } = useTranslation()
  const [testState, setTestState] = useState<ProbeStatus>(null)
  const [modelOptions, setModelOptions] = useState<string[]>([])
  const [modelListState, setModelListState] = useState<ProbeStatus>(null)

  useEffect(() => {
    setModelOptions([])
    setModelListState(null)
  }, [draft.embeddingEndpoint, draft.embeddingApiKey])

  const handleTestModel = useCallback(async () => {
    const config = buildEmbeddingDraftConfig(draft)
    if (draft.embeddingModel.trim().length > 0) {
      setTestState({ loading: true, success: false, message: t("settings.sections.shared.testing") })
      try {
        const result = await testSettingsEmbeddingModel(config)
        setTestState({
          loading: false,
          success: true,
          message: t("settings.sections.embedding.testSuccessWithDimensions", {
            model: result.model,
            dimensions: result.dimensions,
          }),
        })
      } catch (error) {
        setTestState({
          loading: false,
          success: false,
          message: t("settings.sections.shared.testFailed", { message: toErrorMessage(error) }),
        })
        return
      }
    } else {
      setTestState(null)
    }

    setModelListState({ loading: true, success: false, message: t("settings.sections.shared.loadingModels") })
    try {
      const modelList = await fetchEmbeddingModelList(config)
      setModelOptions(modelList.models)
      setModelListState({
        loading: false,
        success: true,
        message: t("settings.sections.shared.modelListSuccess", { count: modelList.models.length }),
      })
    } catch (error) {
      setModelListState({
        loading: false,
        success: false,
        message: t("settings.sections.shared.modelListFailed", { message: toErrorMessage(error) }),
      })
    }
  }, [draft, t])

  return { testState, modelOptions, modelListState, isBusy: Boolean(testState?.loading || modelListState?.loading), handleTestModel }
}

function useEmbeddingIndexStats(project: WikiProject, embeddingConfig: WikiEmbeddingConfig) {
  const [chunkCount, setChunkCount] = useState<number | null>(null)
  const [legacyCount, setLegacyCount] = useState<number>(0)
  const [lastError, setLastError] = useState<string | null>(null)
  const [reindex, setReindex] = useState<ReindexState>({ kind: "idle" })
  /** 重索引尾部的对账结果（B4）；失败/跳过都要可见，不得静默。 */
  const [reconcileOutcome, setReconcileOutcome] = useState<EmbeddingReconcileOutcome | null>(null)
  const reindexingRef = useRef(false)
  const nextReindexSignal = useReindexAbortController()

  const refreshStats = useCallback(async () => {
    if (!project) return
    try {
      const [chunks, legacy] = await Promise.all([
        getEmbeddingCount(project.path),
        legacyVectorRowCount(project.path),
      ])
      setChunkCount(chunks)
      setLegacyCount(legacy)
    } catch {
      setChunkCount(null)
    }
    setLastError(getLastEmbeddingError())
  }, [project])

  useEffect(() => {
    void refreshStats()
  }, [refreshStats])

  const handleReindex = useCallback(async () => {
    reindexingRef.current = true
    const signal = nextReindexSignal()
    setReindex({ kind: "running", done: 0, total: 0 })
    setReconcileOutcome(null)
    try {
      const count = await embedAllPages(
        project!.path,
        embeddingConfig,
        (done, total) => setReindex({ kind: "running", done, total }),
        { signal },
      )
      if (signal.aborted) return
      setReindex({ kind: "done", count })
      setReconcileOutcome(getLastReconcileOutcome())
      await refreshStats()
    } catch (err) {
      if (!signal.aborted) {
        setLastError(toErrorMessage(err))
        setReindex({ kind: "idle" })
      }
    } finally {
      reindexingRef.current = false
    }
  }, [project, embeddingConfig, nextReindexSignal, refreshStats])

  return { chunkCount, legacyCount, lastError, reindex, reconcileOutcome, handleReindex }
}

interface EmbeddingSectionHeaderProps {
  panelId: string
  expanded: boolean
  enabled: boolean
  hasConfig: boolean
  onToggleExpand: () => void
  onToggleEnabled: (next: boolean) => void
}

function EmbeddingSectionHeader({
  panelId, expanded, enabled, hasConfig, onToggleExpand, onToggleEnabled,
}: EmbeddingSectionHeaderProps) {
  const { t } = useTranslation()
  return (
    <div className="flex items-center gap-3 px-3 py-2.5">
      {/* 单一展开按钮：chevron 只是装饰图标，不再单独占一个 Tab 停靠点 */}
      <button
        type="button"
        onClick={onToggleExpand}
        aria-expanded={expanded}
        aria-controls={panelId}
        title={expanded ? t("settings.sections.llm.collapse") : t("settings.sections.llm.expand")}
        className="flex min-w-0 flex-1 items-start gap-3 rounded-md text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span className="mt-0.5 shrink-0 rounded p-0.5 text-muted-foreground" aria-hidden="true">
          {expanded ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
        </span>
        <span className="block min-w-0 flex-1">
          <span className="flex items-center gap-2">
            <span className="truncate text-sm font-medium">{t("settings.sections.embedding.enableLabel")}</span>
            {hasConfig && !enabled && (
              <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
                {t("settings.sections.llm.configuredBadge")}
              </span>
            )}
            {enabled && (
              <span className="shrink-0 rounded-full bg-primary/20 px-1.5 py-0.5 text-xs font-medium text-primary">
                {t("settings.sections.llm.activeBadge")}
              </span>
            )}
          </span>
          <span className="mt-0.5 block truncate text-xs text-muted-foreground">
            {t("settings.sections.embedding.enableHint")}
          </span>
        </span>
      </button>
      <SettingsSwitch checked={enabled} onCheckedChange={onToggleEnabled} label={t("settings.sections.embedding.enableLabel")} />
    </div>
  )
}

interface EmbeddingEndpointFieldsProps {
  ids: string
  draft: SettingsDraft
  setDraft: DraftSetter
  modelOptions: string[]
  testState: ProbeStatus
  modelListState: ProbeStatus
  isBusy: boolean
  onTestModel: () => void
}

function EmbeddingEndpointFields({
  ids, draft, setDraft, modelOptions, testState, modelListState, isBusy, onTestModel,
}: EmbeddingEndpointFieldsProps) {
  const { t } = useTranslation()
  return (
    <>
      <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <Label htmlFor={`${ids}-endpoint`}>{t("settings.sections.embedding.endpoint")}</Label>
          <ResourceLink href={SILICONFLOW_RESOURCE_URL} title={t("settings.sections.embedding.siliconHint")}>
            {t("settings.sections.embedding.siliconLink")}
          </ResourceLink>
        </div>
        <Input
          id={`${ids}-endpoint`}
          aria-describedby={`${ids}-endpoint-hint`}
          value={draft.embeddingEndpoint}
          onChange={(e) => setDraft("embeddingEndpoint", e.target.value)}
          placeholder="http://127.0.0.1:1234/v1/embeddings"
        />
        <p id={`${ids}-endpoint-hint`} className="text-xs text-muted-foreground">
          {t("settings.sections.embedding.endpointHint")}
        </p>
      </div>

      <div className="space-y-2">
        <Label htmlFor={`${ids}-key`}>{t("settings.sections.embedding.apiKey")}</Label>
        <Input
          id={`${ids}-key`}
          type="password"
          value={draft.embeddingApiKey}
          onChange={(e) => setDraft("embeddingApiKey", e.target.value)}
          placeholder={t("settings.sections.embedding.apiKeyPlaceholder")}
        />
      </div>

      <div className="space-y-2">
        <Button type="button" size="sm" variant="outline" onClick={onTestModel} disabled={isBusy} aria-busy={isBusy || undefined}>
          {isBusy ? <Loader2 aria-hidden="true" className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : null}
          {isBusy ? t("settings.sections.shared.testing") : t("settings.sections.shared.testModel")}
        </Button>
        {testState?.message ? (
          <p className={`text-xs ${testState.success ? "text-success-foreground" : "text-destructive"}`}>
            {testState.message}
          </p>
        ) : null}
        {modelListState?.message ? (
          <p className={`text-xs ${modelListState.success ? "text-success-foreground" : "text-destructive"}`}>
            {modelListState.message}
          </p>
        ) : null}
      </div>

      <div className="space-y-2">
        <Label htmlFor={`${ids}-model`}>{t("settings.sections.embedding.model")}</Label>
        <ModelSelectInput
          id={`${ids}-model`}
          value={draft.embeddingModel}
          options={modelOptions}
          onChange={(value) => setDraft("embeddingModel", value)}
          selectPlaceholder={t("settings.sections.shared.modelSelectPlaceholder")}
          inputPlaceholder={t("settings.sections.shared.modelManualPlaceholder")}
        />
      </div>

      <div className="space-y-2">
        <Label htmlFor={`${ids}-dims`}>{t("settings.sections.embedding.outputDimensionality")}</Label>
        <Input
          id={`${ids}-dims`}
          aria-describedby={`${ids}-dims-hint`}
          type="number"
          min={1}
          step={1}
          value={draft.embeddingOutputDimensionality ?? ""}
          onChange={(e) => setDraft("embeddingOutputDimensionality", parsePositiveInteger(e.target.value))}
          placeholder="768"
        />
        <p id={`${ids}-dims-hint`} className="text-xs text-muted-foreground">
          {t("settings.sections.embedding.outputDimensionalityHint")}
        </p>
      </div>
    </>
  )
}

function EmbeddingChunkingFields({ ids, draft, setDraft }: { ids: string; draft: SettingsDraft; setDraft: DraftSetter }) {
  const { t } = useTranslation()
  return (
    <div className="space-y-3 rounded-md border p-3">
      <div className="text-sm font-medium">{t("settings.sections.embedding.chunking")}</div>
      <div className="space-y-2">
        <Label htmlFor={`${ids}-chunk`}>{t("settings.sections.embedding.maxChunkChars")}</Label>
        <Input
          id={`${ids}-chunk`}
          aria-describedby={`${ids}-chunk-hint`}
          type="number"
          min={200}
          step={100}
          value={draft.embeddingMaxChunkChars ?? ""}
          onChange={(e) => {
            const v = e.target.value.trim()
            setDraft("embeddingMaxChunkChars", v === "" ? undefined : Number(v))
          }}
          placeholder="1000"
        />
        <p id={`${ids}-chunk-hint`} className="text-xs text-muted-foreground">
          {t("settings.sections.embedding.maxChunkCharsHint")}
        </p>
      </div>
      <div className="space-y-2">
        <Label htmlFor={`${ids}-overlap`}>{t("settings.sections.embedding.overlapChunkChars")}</Label>
        <Input
          id={`${ids}-overlap`}
          aria-describedby={`${ids}-overlap-hint`}
          type="number"
          min={0}
          step={50}
          value={draft.embeddingOverlapChunkChars ?? ""}
          onChange={(e) => {
            const v = e.target.value.trim()
            setDraft("embeddingOverlapChunkChars", v === "" ? undefined : Number(v))
          }}
          placeholder="200"
        />
        <p id={`${ids}-overlap-hint`} className="text-xs text-muted-foreground">
          {t("settings.sections.embedding.overlapChunkCharsHint")}
        </p>
      </div>
    </div>
  )
}

function EmbeddingReconcileStatus({ outcome }: { outcome: EmbeddingReconcileOutcome | null }) {
  const { t } = useTranslation()
  const report = outcome?.status === "ran" ? outcome.report : null
  return (
    <>
      {report !== null &&
        (report.skipped ? (
          <p className="text-xs text-muted-foreground">{t("settings.sections.embedding.reconcileSkippedEmpty")}</p>
        ) : report.failed_pages.length > 0 ? (
          <p className="text-xs text-destructive">
            {t("settings.sections.embedding.reconcileFailedPages", {
              deleted: report.deleted_pages.length,
              failed: report.failed_pages.length,
              drifted: report.drifted,
            })}
          </p>
        ) : (
          <p className="text-xs text-muted-foreground">
            {t("settings.sections.embedding.reconcileDone", {
              deleted: report.deleted_pages.length,
              upserted: report.upserted_pages.length,
              unchanged: report.unchanged_pages.length,
              drifted: report.drifted,
            })}
          </p>
        ))}
      {outcome?.status === "skipped" && (
        <p className="text-xs text-muted-foreground">
          {t("settings.sections.embedding.reconcileSkipped", { count: outcome.failedPageIds.length })}
        </p>
      )}
      {outcome?.status === "failed" && (
        <p className="text-xs text-destructive">
          {t("settings.sections.embedding.reconcileFailed", { message: outcome.error })}
        </p>
      )}
    </>
  )
}

interface EmbeddingStatsCardProps {
  hasProject: boolean
  chunkCount: number | null
  legacyCount: number
  lastError: string | null
  reindex: ReindexState
  reconcileOutcome: EmbeddingReconcileOutcome | null
  onReindex: () => void
  onOpenMaintenance: () => void
}

function EmbeddingStatsCard({
  hasProject, chunkCount, legacyCount, lastError, reindex, reconcileOutcome, onReindex, onOpenMaintenance,
}: EmbeddingStatsCardProps) {
  const { t } = useTranslation()
  const showLegacyMigration = legacyCount > 0 && (chunkCount === null || chunkCount === 0)
  return (
    <>
      {showLegacyMigration && (
        <div className="space-y-2 rounded-md border border-destructive/40 bg-destructive/5 p-3">
          <div className="text-sm font-medium text-destructive">{t("settings.sections.embedding.legacyPromptTitle")}</div>
          <p className="text-xs text-muted-foreground">
            {t("settings.sections.embedding.legacyPromptBody", { count: legacyCount })}
          </p>
        </div>
      )}
      <div className="space-y-3 rounded-md border p-3">
        <div className="text-sm font-medium">{t("settings.sections.embedding.statsHeading")}</div>
        <p className="text-xs text-muted-foreground">
          {t("settings.sections.embedding.chunkCount", { count: chunkCount ?? 0 })}
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" variant="outline" size="sm" onClick={onReindex} disabled={reindex.kind === "running" || !hasProject} aria-busy={reindex.kind === "running" || undefined}>
            {reindex.kind === "running" ? <Loader2 aria-hidden="true" className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : null}
            {reindex.kind === "running"
              ? t("settings.sections.embedding.reindexing", { done: reindex.done, total: reindex.total })
              : t("settings.sections.embedding.reindexAll")}
          </Button>
          {legacyCount > 0 && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="embedding-open-maintenance"
              onClick={onOpenMaintenance}
            >
              {t("settings.sections.embedding.openMaintenance", { defaultValue: "Clean in Maintenance" })}
            </Button>
          )}
        </div>
        {reindex.kind === "done" && (
          <p className={`text-xs ${lastError && (chunkCount === null || chunkCount === 0) ? "text-destructive" : "text-muted-foreground"}`}>
            {t("settings.sections.embedding.reindexDone", { count: reindex.count })}
          </p>
        )}
        <EmbeddingReconcileStatus outcome={reconcileOutcome} />
        {legacyCount > 0 && (
          <p className="text-xs text-muted-foreground" data-testid="embedding-legacy-status">
            {t("settings.sections.embedding.legacyStatusNote", {
              count: legacyCount,
              defaultValue: "Detected {{count}} legacy vector row(s). Go to Maintenance -> Vector Health for confirmed cleanup.",
            })}
          </p>
        )}
        {lastError && (
          <div className="space-y-1">
            <div className="text-xs font-medium">{t("settings.sections.embedding.lastErrorHeading")}</div>
            <pre className="max-h-32 overflow-auto rounded bg-muted/50 p-2 text-xs leading-snug text-muted-foreground">
              {lastError}
            </pre>
          </div>
        )}
      </div>
    </>
  )
}

export function EmbeddingSection({ draft, setDraft }: Props) {
  const { t } = useTranslation()
  const ids = useId()
  const panelId = `${ids}-panel`
  const project = useWikiStore((s) => s.project)
  const embeddingConfig = useWikiStore((s) => s.embeddingConfig)
  const offlineMode = useWikiStore((s) => s.offlineMode)
  const setOfflineMode = useWikiStore((s) => s.setOfflineMode)
  const setActiveSettingsCategory = useWikiStore((s) => s.setActiveSettingsCategory)
  const [expanded, setExpanded] = useState(false)
  const probe = useEmbeddingModelProbe(draft)
  const stats = useEmbeddingIndexStats(project, embeddingConfig)
  const hasConfig = Boolean(draft.embeddingEndpoint || draft.embeddingModel)
  const handleOpenPanel = useCallback(() => setExpanded((prev) => !prev), [])
  const handleOpenMaintenance = useCallback(() => {
    setActiveSettingsCategory?.("maintenance")
  }, [setActiveSettingsCategory])

  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-xl font-semibold">{t("settings.sections.embedding.title")}</h2>
      </div>

      {/* G10 (39 号修复) + Wave 2 Air-Gap: 统一离线模式开关 — 同步 Rust 底层物理断网（仅放行本机回环） */}
      <div className="space-y-2 rounded-lg border px-3 py-2.5">
        <div className="flex items-center justify-between gap-3">
          <div className="flex flex-col gap-0.5">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-medium">{t("settings.sections.embedding.offlineMode")}</span>
              <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
                {t("settings.sections.embedding.instantBadge")}
              </span>
              {offlineMode ? (
                <span
                  data-testid="embedding-air-gap-active-badge"
                  className="rounded-full border border-emerald-500/40 bg-emerald-500/10 px-2 py-0.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-300"
                >
                  {t("settings.sections.privacy.embeddingAirGapActiveBadge", {
                    defaultValue: "Rust 物理断网已生效",
                  })}
                </span>
              ) : null}
            </div>
            <span id={`${ids}-offline-hint`} className="text-xs text-muted-foreground">
              {offlineMode
                ? t("settings.sections.privacy.embeddingAirGapActiveHint", {
                    defaultValue:
                      "物理断网已生效：Rust 传输层正在阻断一切非本机回环的出站连接，仅放行本机回环 Ollama / LM Studio，语义检索自动降级为本地关键词匹配。",
                  })
                : t("settings.sections.privacy.embeddingAirGapHint", {
                    defaultValue:
                      "开启后不仅短路语义检索/重排等可选网络调用，Rust 底层网络层也将物理阻断公网与局域网外联，仅放行本机回环服务（Ollama / LM Studio）。",
                  })}
            </span>
          </div>
          <SettingsSwitch
            checked={offlineMode}
            onCheckedChange={(next) => setOfflineMode(next)}
            label={t("settings.sections.embedding.offlineMode")}
            describedBy={`${ids}-offline-hint`}
          />
        </div>
        {offlineMode && isCloudAiEndpointUrl(draft.embeddingEndpoint) ? (
          <p
            data-testid="embedding-air-gap-cloud-warning"
            className="rounded-md border border-warning/50 bg-warning/10 px-2.5 py-1.5 text-xs text-warning-foreground"
          >
            {t("settings.sections.privacy.embeddingAirGapCloudWarning", {
              defaultValue:
                "当前 Embedding 端点为公网地址；物理断网开启期间，向该端点的请求将被 Rust 传输层物理阻断，请改用本机回环端点或关闭离线模式。",
            })}
          </p>
        ) : null}
      </div>

      <div className={`rounded-lg border transition-colors ${draft.embeddingEnabled ? "border-primary/60 bg-primary/5" : "border-border"}`}>
        <EmbeddingSectionHeader
          panelId={panelId}
          expanded={expanded}
          enabled={draft.embeddingEnabled}
          hasConfig={hasConfig}
          onToggleExpand={handleOpenPanel}
          onToggleEnabled={(next) => {
            setDraft("embeddingEnabled", next)
            if (next) setExpanded(true)
          }}
        />
        {expanded && (
          <div id={panelId} className="space-y-4 border-t bg-background/50 px-4 py-3">
            <EmbeddingEndpointFields
              ids={ids}
              draft={draft}
              setDraft={setDraft}
              modelOptions={probe.modelOptions}
              testState={probe.testState}
              modelListState={probe.modelListState}
              isBusy={probe.isBusy}
              onTestModel={() => void probe.handleTestModel()}
            />
            <EmbeddingChunkingFields ids={ids} draft={draft} setDraft={setDraft} />
            <EmbeddingStatsCard
              hasProject={Boolean(project)}
              chunkCount={stats.chunkCount}
              legacyCount={stats.legacyCount}
              lastError={stats.lastError}
              reindex={stats.reindex}
              reconcileOutcome={stats.reconcileOutcome}
              onReindex={stats.handleReindex}
              onOpenMaintenance={handleOpenMaintenance}
            />
          </div>
        )}
      </div>
    </div>
  )
}
