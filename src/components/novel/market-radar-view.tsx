/**
 * market-radar-view.tsx — 市场雷达工作台视图（真实持久化与合规采集）
 *
 * - 读写 `<projectPath>/.novel/market-radar.json`（经 `@/lib/novel` 单一公开入口）；
 * - 零 LLM / 零 API Key / 零凭证：仅支持公开 Feed 抓取与确定性本地文本导入；
 * - 变更后统一 `bumpDataVersion?.()` 通知工作台数据新鲜度，严格无 `as any` / 无死分支。
 */
import { useEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import {
  AlertTriangle,
  CheckCircle2,
  Globe,
  RefreshCw,
  Trash2,
  Upload,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import { EditorialEmptyState } from "@/components/ui/editorial-empty-state"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { toErrorMessage } from "@/lib/utils"
import { useWikiStore } from "@/stores/wiki-store"
import { clearMarketRadarSignals, fetchPublicMarketFeed, getMarketRadarHealth, importLocalMarketSignals, loadMarketRadarStore, removeMarketRadarSignal, setMarketRadarUseInContext } from "@/lib/novel/export-kit"
import type { LocalMarketFormat, MarketRadarMergeMode, MarketRadarMutateOptions, MarketRadarStore, TrendRadarHealth } from "@/lib/novel/export-kit"
import { ReportCallout, ReportPage, ReportSection } from "./report-page"

export interface MarketRadarSignalItem {
  id: string
  rank: number
  title: string
  heat: number
  source: string
  origin: "local" | "feed"
  note?: string
}

export interface MarketRadarSnapshot {
  connected: boolean
  updatedAt: string
  sourceUrl?: string
  useInContext: boolean
  reason?: string
  signals: MarketRadarSignalItem[]
  health: TrendRadarHealth | null
}

export interface MarketRadarViewProps {
  projectPath?: string | null
}

function createEmptySnapshot(reason?: string): MarketRadarSnapshot {
  return {
    connected: false,
    updatedAt: "",
    useInContext: false,
    reason,
    signals: [],
    health: null,
  }
}

export function storeToMarketRadarSnapshot(store: MarketRadarStore): MarketRadarSnapshot {
  const sorted = [...store.signals].sort((a, b) => b.heat - a.heat)
  const signals: MarketRadarSignalItem[] = sorted.map((entry, idx) => ({
    id: entry.signalId,
    rank: idx + 1,
    title: entry.topic,
    heat: entry.heat,
    source: entry.sourceRef,
    origin: entry.origin,
    ...(entry.note ? { note: entry.note } : {}),
  }))
  return {
    connected: signals.length > 0,
    updatedAt: store.updatedAt,
    sourceUrl: store.sourceUrl,
    useInContext: store.useInContext,
    reason: signals.length > 0 ? undefined : "empty",
    signals,
    health: getMarketRadarHealth(store),
  }
}

/** 加载项目级市场雷达快照（缺失 projectPath 时显式返回 `reason: "no_project"` 空快照）。 */
export async function loadMarketRadarSnapshot(projectPath?: string): Promise<MarketRadarSnapshot> {
  const trimmed = projectPath?.trim() ?? ""
  if (!trimmed) {
    return createEmptySnapshot("no_project")
  }
  const store = await loadMarketRadarStore(trimmed)
  return storeToMarketRadarSnapshot(store)
}

type MarketRadarTranslate = ReturnType<typeof useTranslation>["t"]

function MarketRadarFeedAndImport({
  t,
  feedUrl,
  onFeedUrlChange,
  onFetchFeed,
  importFormat,
  onImportFormatChange,
  sourceRefInput,
  onSourceRefChange,
  importText,
  onImportTextChange,
  onImport,
  busyMode,
  controlsDisabled,
}: {
  t: MarketRadarTranslate
  feedUrl: string
  onFeedUrlChange: (value: string) => void
  onFetchFeed: () => void
  importFormat: LocalMarketFormat
  onImportFormatChange: (format: LocalMarketFormat) => void
  sourceRefInput: string
  onSourceRefChange: (value: string) => void
  importText: string
  onImportTextChange: (value: string) => void
  onImport: (mode: MarketRadarMergeMode) => void
  busyMode: "idle" | "fetch" | "import" | "mutate"
  controlsDisabled: boolean
}) {
  return (
    <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
      <ReportSection title={t("novel.marketRadar.feedTitle")} className="h-full">
        <p className="text-xs text-muted-foreground">{t("novel.marketRadar.feedDesc")}</p>
        <div className="flex flex-col gap-2 sm:flex-row">
          <Input
            aria-label={t("novel.marketRadar.feedTitle")}
            data-testid="market-radar-feed-url"
            value={feedUrl}
            onChange={(e) => onFeedUrlChange(e.target.value)}
            placeholder={t("novel.marketRadar.feedPlaceholder")}
            disabled={controlsDisabled}
          />
          <Button
            type="button"
            data-testid="market-radar-fetch-btn"
            onClick={onFetchFeed}
            disabled={controlsDisabled}
            className="shrink-0"
          >
            <Globe className="size-4" />
            {busyMode === "fetch" ? t("novel.marketRadar.fetching") : t("novel.marketRadar.feedButton")}
          </Button>
        </div>
      </ReportSection>

      <ReportSection title={t("novel.marketRadar.importTitle")} className="h-full">
        <p className="text-xs text-muted-foreground">{t("novel.marketRadar.importDesc")}</p>
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <Label htmlFor="market-radar-format">{t("novel.marketRadar.formatLabel")}</Label>
            <select
              id="market-radar-format"
              data-testid="market-radar-format"
              value={importFormat}
              onChange={(e) => onImportFormatChange(e.target.value as LocalMarketFormat)}
              disabled={controlsDisabled}
              className="h-8 rounded-md border border-input bg-background px-2.5 text-sm"
            >
              <option value="markdown">{t("novel.marketRadar.formatMarkdown")}</option>
              <option value="json">{t("novel.marketRadar.formatJson")}</option>
              <option value="csv">{t("novel.marketRadar.formatCsv")}</option>
              <option value="tsv">{t("novel.marketRadar.formatTsv")}</option>
            </select>
            <Label htmlFor="market-radar-source-ref">
              {t("novel.marketRadar.sourceRefLabel")}
            </Label>
            <Input
              id="market-radar-source-ref"
              data-testid="market-radar-source-ref"
              value={sourceRefInput}
              onChange={(e) => onSourceRefChange(e.target.value)}
              placeholder={t("novel.marketRadar.sourceRefPlaceholder")}
              disabled={controlsDisabled}
              className="h-8 min-w-[120px] flex-1"
            />
          </div>
          <Textarea
            aria-label={t("novel.marketRadar.importTitle")}
            data-testid="market-radar-import-text"
            value={importText}
            onChange={(e) => onImportTextChange(e.target.value)}
            placeholder={t("novel.marketRadar.importPlaceholder")}
            rows={2}
            className="min-h-14"
            disabled={controlsDisabled}
          />
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              data-testid="market-radar-import-merge"
              onClick={() => onImport("merge")}
              disabled={controlsDisabled}
            >
              <Upload className="size-4" />
              {busyMode === "import" ? t("novel.marketRadar.importing") : t("novel.marketRadar.importMerge")}
            </Button>
            <Button
              type="button"
              variant="outline"
              data-testid="market-radar-import-replace"
              onClick={() => onImport("replace")}
              disabled={controlsDisabled}
            >
              <RefreshCw className="size-4" />
              {t("novel.marketRadar.importReplace")}
            </Button>
          </div>
        </div>
      </ReportSection>
    </div>
  )
}

function MarketRadarSignalsSection({
  t,
  snapshot,
  loading,
  controlsDisabled,
  onToggleContext,
  onClearSignals,
  onRemoveSignal,
}: {
  t: MarketRadarTranslate
  snapshot: MarketRadarSnapshot
  loading: boolean
  controlsDisabled: boolean
  onToggleContext: () => void
  onClearSignals: () => void
  onRemoveSignal: (signalId: string) => void
}) {
  return (
    <ReportSection title={t("novel.marketRadar.signalsTitle")} className="flex flex-1 flex-col" bodyClassName="flex min-h-0 flex-1 flex-col gap-2 space-y-0">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label className="flex min-h-6 cursor-pointer items-center gap-2 text-xs text-foreground">
          <input
            type="checkbox"
            data-testid="market-radar-use-in-context"
            checked={snapshot.useInContext}
            onChange={onToggleContext}
            disabled={controlsDisabled}
          />
          <span>{t("novel.marketRadar.useInContextLabel")}</span>
        </label>
        {snapshot.signals.length > 0 ? (
          <Button
            type="button"
            variant="outline"
            size="xs"
            data-testid="market-radar-clear-btn"
            onClick={onClearSignals}
            disabled={controlsDisabled}
          >
            <Trash2 className="size-3.5" />
            {t("novel.marketRadar.clearAll")}
          </Button>
        ) : null}
      </div>
      <p className="text-xs text-muted-foreground">{t("novel.marketRadar.useInContextDesc")}</p>

      {snapshot.health ? (
        <div
          data-testid="market-radar-health"
          className="flex w-full items-center gap-2 rounded-md border border-border/70 bg-muted/30 px-3 py-2 text-xs"
        >
          {snapshot.health.conserved ? (
            <>
              <CheckCircle2 className="size-4 shrink-0 text-success-foreground" />
              <span>{t("novel.marketRadar.healthOk", { count: snapshot.health.totalSignals })}</span>
            </>
          ) : (
            <>
              <AlertTriangle className="size-4 shrink-0 text-warning-foreground" />
              <span>
                {t("novel.marketRadar.healthViolation", {
                  missing: snapshot.health.missingProvenance.length,
                  duplicates: snapshot.health.duplicates.length,
                })}
              </span>
            </>
          )}
        </div>
      ) : null}

      {loading ? (
        <div className="h-24 rounded-md bg-muted/30" data-testid="market-radar-skeleton" />
      ) : snapshot.signals.length > 0 ? (
        <ul className="grid grid-cols-1 gap-2 lg:grid-cols-2" data-testid="market-radar-list">
          {snapshot.signals.map((signal) => (
            <li
              key={signal.id}
              data-testid={`market-radar-signal-${signal.id}`}
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-secondary/45 px-3 py-2 text-sm"
            >
              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                <span className="font-medium text-foreground">#{signal.rank}</span>
                <span className="font-medium text-foreground">{signal.title}</span>
                <span className="rounded bg-card px-1.5 py-0.5 text-xs text-muted-foreground">
                  {t("novel.marketRadar.heatLabel", { heat: signal.heat })}
                </span>
                <span className="rounded bg-card/70 px-1.5 py-0.5 text-xs text-muted-foreground">
                  {signal.origin === "feed" ? t("novel.marketRadar.originFeed") : t("novel.marketRadar.originLocal")}
                </span>
                <span className="truncate text-xs text-muted-foreground">{signal.source}</span>
                {signal.note ? <span className="text-xs text-muted-foreground">— {signal.note}</span> : null}
              </div>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                data-testid={`market-radar-remove-${signal.id}`}
                onClick={() => onRemoveSignal(signal.id)}
                disabled={controlsDisabled}
              >
                {t("novel.marketRadar.removeSignal")}
              </Button>
            </li>
          ))}
        </ul>
      ) : (
        <EditorialEmptyState
          surface="plain"
          testId="market-radar-empty"
          className="min-h-0 flex-1 p-0 sm:p-0"
          icon={<Globe className="h-5 w-5" />}
          title={t("novel.marketRadar.emptyTitle")}
          description={t("novel.marketRadar.emptyDesc")}
        />
      )}
    </ReportSection>
  )
}

export function MarketRadarView({ projectPath }: MarketRadarViewProps) {
  const { t } = useTranslation()
  const storeProject = useWikiStore((s) => s.project)
  const dataVersion = useWikiStore((s) => s.dataVersion)
  const bumpDataVersion = useWikiStore((s) => s.bumpDataVersion)
  const activeProjectPath = (projectPath ?? storeProject?.path ?? "").trim()

  const [snapshot, setSnapshot] = useState<MarketRadarSnapshot>(() => createEmptySnapshot())
  const [loading, setLoading] = useState(true)
  const [busyMode, setBusyMode] = useState<"idle" | "fetch" | "import" | "mutate">("idle")
  const [loadError, setLoadError] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [feedUrl, setFeedUrl] = useState("")
  const [importFormat, setImportFormat] = useState<LocalMarketFormat>("markdown")
  const [sourceRefInput, setSourceRefInput] = useState("")
  const [importText, setImportText] = useState("")

  const mountedRef = useRef(true)
  const activeProjectPathRef = useRef(activeProjectPath)
  activeProjectPathRef.current = activeProjectPath
  const requestEpochRef = useRef(0)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      requestEpochRef.current += 1
    }
  }, [])

  useEffect(() => {
    requestEpochRef.current += 1
    setSnapshot(createEmptySnapshot())
    setFeedUrl("")
    setImportText("")
    setSourceRefInput("")
    setActionError(null)
    setBusyMode("idle")
  }, [activeProjectPath])

  useEffect(() => {
    let cancelled = false
    const targetPath = activeProjectPath
    const startEpoch = requestEpochRef.current
    const isCurrent = () =>
      !cancelled &&
      mountedRef.current &&
      activeProjectPathRef.current === targetPath &&
      requestEpochRef.current === startEpoch

    setLoading(true)
    setLoadError(null)
    loadMarketRadarSnapshot(targetPath)
      .then((result) => {
        if (!isCurrent()) return
        setSnapshot(result)
        setFeedUrl(result.sourceUrl ?? "")
      })
      .catch((err) => {
        if (!isCurrent()) return
        setSnapshot(createEmptySnapshot("error"))
        setFeedUrl("")
        setLoadError(t("novel.marketRadar.errorLoad", { message: toErrorMessage(err) }))
      })
      .finally(() => {
        if (isCurrent()) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [activeProjectPath, dataVersion, t])

  const busy = busyMode !== "idle"
  const controlsDisabled = !activeProjectPath || loading || busy

  async function runMutation(
    mode: "fetch" | "import" | "mutate",
    action: (targetPath: string) => Promise<MarketRadarStore>,
    onSuccess?: () => void,
  ): Promise<void> {
    const targetPath = activeProjectPathRef.current
    if (!targetPath) return
    const startEpoch = requestEpochRef.current
    const isCurrent = () =>
      mountedRef.current &&
      activeProjectPathRef.current === targetPath &&
      requestEpochRef.current === startEpoch

    setBusyMode(mode)
    setActionError(null)
    try {
      const nextStore = await action(targetPath)
      if (!isCurrent()) return
      setSnapshot(storeToMarketRadarSnapshot(nextStore))
      onSuccess?.()
      bumpDataVersion()
    } catch (err) {
      if (!isCurrent()) return
      setActionError(t("novel.marketRadar.errorAction", { message: toErrorMessage(err) }))
    } finally {
      if (isCurrent()) {
        setBusyMode("idle")
      }
    }
  }

  function handleFetchFeed(): void {
    void runMutation("fetch", (targetPath) => fetchPublicMarketFeed(targetPath, feedUrl))
  }

  function handleImport(mergeMode: MarketRadarMergeMode): void {
    const trimmedSourceRef = sourceRefInput.trim()
    const options: MarketRadarMutateOptions = trimmedSourceRef
      ? { mode: mergeMode, defaultSourceRef: trimmedSourceRef }
      : { mode: mergeMode }
    void runMutation(
      "import",
      (targetPath) => importLocalMarketSignals(targetPath, importText, importFormat, options),
      () => setImportText(""),
    )
  }

  function handleToggleContext(): void {
    const nextEnabled = !snapshot.useInContext
    void runMutation("mutate", (targetPath) => setMarketRadarUseInContext(targetPath, nextEnabled))
  }

  function handleRemoveSignal(signalId: string): void {
    void runMutation("mutate", (targetPath) => removeMarketRadarSignal(targetPath, signalId))
  }

  function handleClearSignals(): void {
    void runMutation("mutate", (targetPath) => clearMarketRadarSignals(targetPath))
  }

  const displayedError = actionError ?? loadError

  return (
    <ReportPage
      testId="market-radar-view"
      title={t("novel.marketRadar.title")}
      description={t("novel.marketRadar.subtitle")}
      actions={
        snapshot.updatedAt ? (
          <span className="text-xs text-muted-foreground" data-testid="market-radar-updated-at">
            {t("novel.marketRadar.updatedAt", { time: snapshot.updatedAt })}
          </span>
        ) : null
      }
    >
      {!activeProjectPath ? (
        <ReportCallout tone="warn" testId="market-radar-no-project">
          {t("novel.marketRadar.noProject")}
        </ReportCallout>
      ) : null}

      {displayedError ? (
        <div role="alert">
          <ReportCallout tone="error" testId="market-radar-error">
            {displayedError}
          </ReportCallout>
        </div>
      ) : null}

      <MarketRadarFeedAndImport
        t={t}
        feedUrl={feedUrl}
        onFeedUrlChange={setFeedUrl}
        onFetchFeed={handleFetchFeed}
        importFormat={importFormat}
        onImportFormatChange={setImportFormat}
        sourceRefInput={sourceRefInput}
        onSourceRefChange={setSourceRefInput}
        importText={importText}
        onImportTextChange={setImportText}
        onImport={handleImport}
        busyMode={busyMode}
        controlsDisabled={controlsDisabled}
      />

      <MarketRadarSignalsSection
        t={t}
        snapshot={snapshot}
        loading={loading}
        controlsDisabled={controlsDisabled}
        onToggleContext={handleToggleContext}
        onClearSignals={handleClearSignals}
        onRemoveSignal={handleRemoveSignal}
      />
    </ReportPage>
  )
}
