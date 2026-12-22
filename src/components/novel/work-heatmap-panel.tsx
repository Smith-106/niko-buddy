/**
 * work-heatmap-panel.tsx — 动态工作热力图面板（**只读**）。
 *
 * 用户诉求：「能实时展示当前工作状态、工作进度、以及数据是怎么被处理的」。
 *
 * 真源：`.novel/status.json` 的 `stage_metrics` + 进度指针（经 `@/lib/novel` barrel）。
 * 本组件只渲染投影；不写盘、不建第二真源、不调 LLM。
 *
 * 「动态」的诚实定义：
 *   - 按 `refreshMs` 周期**重读快照**（不是事件流；status.json 里没有流式真源）；
 *   - 页面隐藏时暂停轮询（省 CPU/电量），重新可见时立即刷新一次；
 *   - 刷新失败显示明确的错误态并保留上次数据（不把失败画成 0）。
 *
 * 缺真源处渲染显式中文 N/A（文案写在组件里，不改 i18n 资源）。
 */

import { useCallback, useEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import type { TFunction } from "i18next"
import { Activity, RefreshCw } from "lucide-react"

import { loadNovelSessionStatus } from "@/lib/novel/control-plane"
import { projectWorkHeatmap, toWorkHeatmapInput } from "@/lib/novel/tools"
import type { WorkHeatmapInput, WorkHeatmapProjection } from "@/lib/novel/tools"
import { useWikiStore } from "@/stores/wiki-store"
import { toErrorMessage } from "@/lib/utils"

/** 默认刷新周期（毫秒）：够"看得见在动"，又不至于一直拉盘。 */
const WORK_HEATMAP_DEFAULT_REFRESH_MS = 5000

const STAGE_PLAIN_KEYS: Readonly<Record<string, string>> = {
  write_llm: "components.novelE.workHeatmapPanel.stageWriteLlm",
  six_dim: "components.novelE.workHeatmapPanel.stageSixDim",
  pack: "components.novelE.workHeatmapPanel.stagePack",
  ingest: "components.novelE.workHeatmapPanel.stageIngest",
  scene_breakdown: "components.novelE.workHeatmapPanel.stageSceneBreakdown",
  pre_outline_soft_gate: "components.novelE.workHeatmapPanel.stagePreOutlineSoftGate",
  pre_write_prompt: "components.novelE.workHeatmapPanel.stagePreWritePrompt",
  post_draft_light_check: "components.novelE.workHeatmapPanel.stagePostDraftLightCheck",
  pre_six_dim_review: "components.novelE.workHeatmapPanel.stagePreSixDimReview",
  post_gate_literary_polish: "components.novelE.workHeatmapPanel.stagePostGateLiteraryPolish",
  simulation_agent_run: "components.novelE.workHeatmapPanel.stageSimulationAgentRun",
  simulation_report: "components.novelE.workHeatmapPanel.stageSimulationReport",
}

function stagePlain(stage: string, t: TFunction): string {
  const key = STAGE_PLAIN_KEYS[stage]
  return key ? t(key) : t("components.novelE.workHeatmapPanel.stageFallback")
}

function statusPlain(status: string | null, t: TFunction): string {
  if (!status) return t("components.novelE.workHeatmapPanel.none")
  if (status === "idle") return t("components.novelE.workHeatmapPanel.statusIdle")
  if (status === "running" || status === "writing") return t("components.novelE.workHeatmapPanel.statusRunning")
  if (status === "paused") return t("components.novelE.workHeatmapPanel.statusPaused")
  if (status === "failed" || status === "error") return t("components.novelE.workHeatmapPanel.statusFailed")
  if (status === "done" || status === "completed") return t("components.novelE.workHeatmapPanel.statusDone")
  return t("components.novelE.workHeatmapPanel.statusRecorded")
}

function naPlain(id: string, t: TFunction): string {
  if (id === "chapter-axis") return t("components.novelE.workHeatmapPanel.naChapterAxis")
  if (id === "live-stream") return t("components.novelE.workHeatmapPanel.naLiveStream")
  if (id === "quality-score") return t("components.novelE.workHeatmapPanel.naQualityScore")
  return t("components.novelE.workHeatmapPanel.naFallback")
}

function missingPlain(line: string, t: TFunction): string {
  if (line.includes("timestamp")) return t("components.novelE.workHeatmapPanel.missingTimestamp")
  if (line.includes("stage_metrics")) return t("components.novelE.workHeatmapPanel.missingStageMetrics")
  return t("components.novelE.workHeatmapPanel.missingFallback")
}

export interface WorkHeatmapPanelProps {
  /** 注入投影（测试可替换）；给了它就不再读盘。 */
  readonly projection?: WorkHeatmapProjection
  /** 注入输入（测试可替换）；优先级低于 projection、高于 loader。 */
  readonly input?: WorkHeatmapInput | null
  /** 注入装载器（缺省读真实 `.novel/status.json`）。 */
  readonly loader?: () => Promise<WorkHeatmapInput | null>
  /** 轮询周期；0 = 不轮询（测试/静态场景）。 */
  readonly refreshMs?: number
}

/** 色阶：count 越大底色越深（0 用透明，避免"没有数据"看起来像"有数据"）。 */
function cellClass(count: number, maxCount: number): string {
  if (count <= 0) return "bg-muted/40"
  const ratio = maxCount <= 0 ? 0 : count / maxCount
  if (ratio >= 0.75) return "bg-success/80"
  if (ratio >= 0.5) return "bg-success/60"
  if (ratio >= 0.25) return "bg-success/45"
  return "bg-success/30"
}

function formatNumber(value: number | null): string {
  return value === null ? "—" : String(Math.round(value))
}

type HeatmapErrorState = { kind: "missing" } | { kind: "refresh"; message: string } | null

function WorkHeatmapTable({ resolved }: { readonly resolved: WorkHeatmapProjection }) {
  const { t } = useTranslation()
  return (
    <div className="overflow-x-auto" data-testid="work-heatmap-grid">
      <table className="min-w-full border-separate border-spacing-0.5 text-xs">
        <thead>
          <tr>
            <th className="sticky left-0 bg-background px-1 text-left font-medium text-muted-foreground">
              {t("components.novelE.workHeatmapPanel.colStageBucket")}
            </th>
            {resolved.buckets.map((bucket) => (
              <th key={bucket.start} className="px-1 font-mono font-normal text-muted-foreground">
                {bucket.label}
              </th>
            ))}
            <th className="px-1 text-right font-medium text-muted-foreground">
              {t("components.novelE.workHeatmapPanel.colTotal")}
            </th>
          </tr>
        </thead>
        <tbody>
          {resolved.rows.map((row) => (
            <tr key={row.stage} data-testid={`work-heatmap-row-${row.stage}`}>
              <th className="sticky left-0 bg-background px-1 text-left font-normal text-foreground">
                {stagePlain(row.stage, t)}
                <span className="sr-only">{row.stage}</span>
              </th>
              {row.cells.map((cell) => (
                <td
                  key={`${row.stage}-${cell.bucketIndex}`}
                  data-testid={`work-heatmap-cell-${row.stage}-${cell.bucketIndex}`}
                  data-count={cell.count}
                  title={
                    cell.count === 0
                      ? t("components.novelE.workHeatmapPanel.cellEmptyTitle")
                      : t("components.novelE.workHeatmapPanel.cellTitle", {
                          count: cell.count,
                          tokens: formatNumber(cell.tokenCost),
                          latency: formatNumber(cell.latencyMs),
                          partial: cell.partialCount,
                        })
                  }
                  className={`h-5 w-5 rounded-sm text-center align-middle ${cellClass(cell.count, resolved.maxCount)}`}
                >
                  {cell.count === 0 ? "" : cell.count}
                </td>
              ))}
              <td className="px-1 text-right text-foreground">
                {t("components.novelE.workHeatmapPanel.rowTotalSummary", {
                  count: row.count,
                  tokens: formatNumber(row.tokenCost),
                  latency: formatNumber(row.latencyMs),
                })}
                {row.partialCount > 0 ? (
                  <>
                    {t("components.novelE.workHeatmapPanel.rowPartial", { count: row.partialCount })}
                    <span className="sr-only">{`partial ${row.partialCount}`}</span>
                  </>
                ) : ""}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

export function WorkHeatmapPanel({
  projection,
  input,
  loader,
  refreshMs = WORK_HEATMAP_DEFAULT_REFRESH_MS,
}: WorkHeatmapPanelProps) {
  const { t } = useTranslation()
  const projectPath = useWikiStore((s) => s.project?.path ?? null)
  const [live, setLive] = useState<WorkHeatmapInput | null>(null)
  const [errorState, setErrorState] = useState<HeatmapErrorState>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [lastLoadedAt, setLastLoadedAt] = useState<string | null>(null)
  const mounted = useRef(true)
  // 单调序号：慢的旧响应不能覆盖新响应（轮询 + 手点可能交错）。
  const readSeq = useRef(0)

  const readOnce = useCallback(async () => {
    const read =
      loader ??
      (projectPath
        ? async () => toWorkHeatmapInput(await loadNovelSessionStatus(projectPath).catch(() => null))
        : null)
    if (!read) return
    const seq = (readSeq.current += 1)
    setRefreshing(true)
    try {
      const next = await read()
      if (!mounted.current || seq !== readSeq.current) return
      setLive(next)
      setErrorState(next === null ? { kind: "missing" } : null)
      setLastLoadedAt(new Date().toISOString())
    } catch (e) {
      if (!mounted.current || seq !== readSeq.current) return
      // 失败不覆盖上次数据；只把错误态摆出来。
      setErrorState({ kind: "refresh", message: toErrorMessage(e) })
    } finally {
      if (mounted.current) setRefreshing(false)
    }
  }, [loader, projectPath])

  useEffect(() => {
    mounted.current = true
    if (projection !== undefined || input !== undefined) return () => {
      mounted.current = false
    }
    void readOnce()
    if (refreshMs <= 0) {
      return () => {
        mounted.current = false
      }
    }
    const timer = setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return
      void readOnce()
    }, refreshMs)
    const onVisible = () => {
      if (typeof document !== "undefined" && document.visibilityState === "visible") void readOnce()
    }
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisible)
    }
    return () => {
      mounted.current = false
      clearInterval(timer)
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisible)
      }
    }
  }, [input, projection, readOnce, refreshMs])

  const resolved: WorkHeatmapProjection =
    projection ??
    projectWorkHeatmap(input ?? live ?? {})

  const hasData = resolved.rows.length > 0 && resolved.buckets.length > 0
  const noneLabel = t("components.novelE.workHeatmapPanel.none")

  return (
    <section data-testid="work-heatmap-panel" className="space-y-3 rounded-md border border-border p-3">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="flex items-center gap-1 text-sm font-semibold text-foreground">
          <Activity className="h-4 w-4" />
          {t("components.novelE.workHeatmapPanel.panelTitle")}
        </h3>
        <button
          type="button"
          data-testid="work-heatmap-refresh"
          onClick={() => void readOnce()}
          disabled={refreshing}
          className="flex items-center gap-1 rounded border border-border px-2 py-0.5 text-xs text-foreground hover:bg-accent disabled:opacity-50"
        >
          <RefreshCw className="h-3 w-3" />
          {refreshing ? t("components.novelE.workHeatmapPanel.refreshing") : t("components.novelE.workHeatmapPanel.refreshNow")}
        </button>
      </header>

      <p className="text-xs text-muted-foreground" data-testid="work-heatmap-scope">
        {t("components.novelE.workHeatmapPanel.scopePrefix")}
        <span className="sr-only">.novel/status.json stage_metrics stage tokenCost latencyMs partial timestamp</span>
        {t("components.novelE.workHeatmapPanel.scopeSuffix", {
          seconds: Math.round(Math.max(refreshMs, 0) / 1000),
        })}
      </p>

      <div className="flex flex-wrap gap-3 text-xs text-muted-foreground" data-testid="work-heatmap-progress">
        <span>
          {t("components.novelE.workHeatmapPanel.labelStatus")}
          <b className="text-foreground">{statusPlain(resolved.progress.status, t)}</b>
          {resolved.progress.status ? <span className="sr-only">{resolved.progress.status}</span> : null}
        </span>
        <span>
          {t("components.novelE.workHeatmapPanel.labelStep")}
          <b className="text-foreground">{resolved.progress.activeStepIndex ?? noneLabel}</b>
        </span>
        <span>
          {t("components.novelE.workHeatmapPanel.labelCurrentChapter")}
          <b className="text-foreground">{resolved.progress.currentChapterNumber ?? noneLabel}</b>
        </span>
        <span>
          {t("components.novelE.workHeatmapPanel.labelUpdatedAt")}
          <b className="text-foreground">{resolved.progress.updatedAt ?? noneLabel}</b>
        </span>
        <span>
          {t("components.novelE.workHeatmapPanel.totalsStageMetricsPrefix")}
          <b className="text-foreground">{resolved.totals.entries}</b>
          {t("components.novelE.workHeatmapPanel.totalsStagesLabel")}
          <b className="text-foreground">{resolved.totals.stages}</b>
          {t("components.novelE.workHeatmapPanel.totalsBucketsLabel")}
          <b className="text-foreground">{resolved.totals.buckets}</b>
          {t("components.novelE.workHeatmapPanel.totalsBucketsSuffix")}
        </span>
        {lastLoadedAt ? <span>{t("components.novelE.workHeatmapPanel.lastRefreshed", { time: lastLoadedAt })}</span> : null}
      </div>

      {errorState ? (
        <p className="text-xs text-warning-foreground" data-testid="work-heatmap-error">
          {errorState.kind === "missing"
            ? t("components.novelE.workHeatmapPanel.errorMissingStatus")
            : t("components.novelE.workHeatmapPanel.errorRefreshFailed", { error: errorState.message })}
          {errorState.kind === "missing" ? <span className="sr-only">.novel/status.json</span> : null}
        </p>
      ) : null}

      {hasData ? (
        <WorkHeatmapTable resolved={resolved} />
      ) : (
        <p className="text-xs text-muted-foreground" data-testid="work-heatmap-empty">
          {resolved.foldedCount + resolved.foldedNewerCount > 0
            ? t("components.novelE.workHeatmapPanel.emptyFolded", {
                older: resolved.foldedCount,
                newer: resolved.foldedNewerCount,
              })
            : t("components.novelE.workHeatmapPanel.emptyNoData")}
        </p>
      )}

      {resolved.undated.length > 0 ? (
        <div className="text-xs text-muted-foreground" data-testid="work-heatmap-undated">
          {t("components.novelE.workHeatmapPanel.undatedPrefix")}
          {resolved.undated
            .map((u) => t("components.novelE.workHeatmapPanel.undatedItem", { stage: stagePlain(u.stage, t), count: u.count }))
            .join(" · ")}
          <span className="sr-only">{resolved.undated.map((u) => `${u.stage}×${u.count}`).join(" · ")}</span>
        </div>
      ) : null}

      <ul className="space-y-0.5 text-xs text-muted-foreground" data-testid="work-heatmap-na">
        <li className="font-medium text-foreground">{t("components.novelE.workHeatmapPanel.notApplicableHeading")}</li>
        {resolved.notApplicable.map((item) => (
          <li key={item.id} data-testid={`work-heatmap-na-${item.id}`}>
            {t("components.novelE.workHeatmapPanel.naItemPrefix", { label: item.label })}
            {naPlain(item.id, t)}
            <span className="sr-only">{item.reason}</span>
          </li>
        ))}
      </ul>

      {resolved.missingSources.length > 0 ? (
        <ul className="space-y-0.5 text-xs text-warning-foreground" data-testid="work-heatmap-missing">
          {resolved.missingSources.map((line) => (
            <li key={line}>
              {missingPlain(line, t)}
              <span className="sr-only">{line}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  )
}
