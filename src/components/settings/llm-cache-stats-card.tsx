// MIT License - Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

import { useCallback, useMemo, useState } from "react"
import { RefreshCw } from "lucide-react"
import { useTranslation } from "react-i18next"
import { Button } from "@/components/ui/button"
import { getLlmRequestTraceSnapshot, type LlmRequestTraceSnapshot } from "@/lib/llm-client"
import {
  summarizeLlmCacheHits,
  summarizeLlmCacheHitsByProvider,
  type LlmCacheHitStats,
  type LlmPrefixDriftReason,
} from "@/lib/llm-request-trace"
import {
  getEndpointSlotDiagnostics,
  type EndpointSlotDiagnosticsSnapshot,
} from "@/lib/llm-endpoint-slot"
import {
  summarizeCacheByWorkspace,
  type CacheHealthLevel,
  type WorkspaceCacheDiagnostics,
} from "@/lib/llm-cache-workspace-diagnostics"

const HEALTH_BADGE_CLASS: Record<CacheHealthLevel, string> = {
  healthy: "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
  warn: "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300",
  critical: "border-destructive/50 bg-destructive/10 text-destructive",
  no_data: "border-border/60 bg-muted/40 text-muted-foreground",
}

const HEALTH_DEFAULT_LABEL: Record<CacheHealthLevel, string> = {
  healthy: "健康",
  warn: "预警",
  critical: "告警",
  no_data: "无数据",
}

const DRIFT_REASONS: readonly LlmPrefixDriftReason[] = [
  "dynamic_leak",
  "tools_changed",
  "key_collision",
  "compaction_reset",
  "ttl_expired",
  "cold_start",
]

function WorkspaceDiagnosticsRow({
  role,
  diag,
  t,
}: {
  role: string
  diag: WorkspaceCacheDiagnostics
  t: (key: string, opts?: Record<string, unknown>) => string
}) {
  const health = diag.health.overall
  const nonZeroDrifts = DRIFT_REASONS.filter((reason) => diag.driftCounts[reason] > 0)
  return (
    <li
      className="flex flex-col gap-1 rounded border border-border/40 bg-background/50 px-2.5 py-1.5 text-xs"
      data-testid={`llm-cache-workspace-${role}`}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="flex items-center gap-1.5 font-medium">
          <span>{role}</span>
          {diag.poolId && (
            <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-normal text-muted-foreground">
              {t("settings.llmCacheStats.poolLabel", {
                defaultValue: diag.poolId,
                pool: diag.poolId,
              })}
            </span>
          )}
        </span>
        <span
          className={`rounded border px-1.5 py-0.5 text-[10px] font-medium ${HEALTH_BADGE_CLASS[health]}`}
          data-testid={`llm-cache-workspace-health-${role}`}
        >
          {t(`settings.llmCacheStats.health.${health}`, {
            defaultValue: HEALTH_DEFAULT_LABEL[health],
          })}
        </span>
      </div>
      <div className="tabular-nums text-muted-foreground">
        {t("settings.llmCacheStats.workspaceSummary", {
          defaultValue: "命中 {{hitRate}}% · 写浪费 {{wasteRate}}% · 非预期漂移 {{drift}} 次",
          hitRate: diag.cacheHitRate.toFixed(1),
          wasteRate: diag.cacheWriteWasteRate.toFixed(1),
          drift: diag.unexpectedDriftCount,
        })}
      </div>
      {nonZeroDrifts.length > 0 && (
        <div className="flex flex-wrap gap-1.5 text-[11px] text-muted-foreground">
          {nonZeroDrifts.map((reason) => (
            <span key={reason} className="tabular-nums">
              {t(`settings.llmCacheStats.drift.${reason}`, { defaultValue: reason })}: {diag.driftCounts[reason]}
            </span>
          ))}
        </div>
      )}
    </li>
  )
}

function ProviderStatsList({
  entries,
  t,
}: {
  entries: Array<[string, LlmCacheHitStats]>
  t: (key: string, opts?: Record<string, unknown>) => string
}) {
  if (entries.length === 0) return null
  return (
    <div className="space-y-1.5">
      <div className="text-xs font-medium text-muted-foreground">
        {t("settings.llmCacheStats.byProvider", { defaultValue: "按通道明细" })}
      </div>
      <ul className="space-y-1">
        {entries.map(([provider, stats]) => (
          <li
            key={provider}
            className="flex items-center justify-between gap-2 rounded border border-border/40 bg-background/50 px-2.5 py-1 text-xs"
            data-testid={`llm-cache-provider-${provider}`}
          >
            <span className="font-medium">{provider}</span>
            <span className="tabular-nums text-muted-foreground">
              {t("settings.llmCacheStats.providerSummary", {
                defaultValue: "{{hits}}/{{requests}} 命中 · {{hitRate}}% · 省 {{saved}} tokens",
                hits: stats.hits,
                requests: stats.requests,
                hitRate: stats.hitRatePct.toFixed(1),
                saved: stats.savedTokens.toLocaleString(),
              })}
            </span>
          </li>
        ))}
      </ul>
    </div>
  )
}

function PoolBCrossModelBanner({
  models,
  t,
}: {
  models: string[]
  t: (key: string, opts?: Record<string, unknown>) => string
}) {
  return (
    <div
      className="rounded-md border border-amber-500/40 bg-amber-500/10 px-2.5 py-2 text-xs text-amber-800 dark:text-amber-200"
      data-testid="llm-cache-pool-b-cross-model-warning"
    >
      <div className="font-medium">
        {t("settings.llmCacheStats.poolBCrossModelTitle", {
          defaultValue: "热池 B 跨模型分裂：正典共享缓存与六维 1+5 预热将失效",
        })}
      </div>
      <div className="mt-0.5 text-[11px] opacity-90">
        {t("settings.llmCacheStats.poolBCrossModelDetail", {
          defaultValue: "检测到写作/审校/改稿使用了多个模型（{{models}}）；若希望最大化跨区复用并降本，可在模型路由中统一热池 B 模型。",
          models: models.join(" / "),
        })}
      </div>
    </div>
  )
}

function CacheSummaryGrid({
  summary,
  t,
}: {
  summary: LlmCacheHitStats
  t: (key: string, opts?: Record<string, unknown>) => string
}) {
  return (
    <div className="grid grid-cols-1 gap-2 @sm:grid-cols-3">
      <div className="rounded-md border border-border/50 bg-background/70 px-3 py-2">
        <div className="text-xs text-muted-foreground">
          {t("settings.llmCacheStats.hitRate", { defaultValue: "命中率" })}
        </div>
        <div className="text-base font-semibold tabular-nums" data-testid="llm-cache-hit-rate">
          {summary.hitRatePct.toFixed(1)}%
        </div>
        <div className="text-xs text-muted-foreground">
          {t("settings.llmCacheStats.hitsRatio", {
            defaultValue: "{{hits}} / {{requests}} 次命中",
            hits: summary.hits,
            requests: summary.requests,
          })}
        </div>
      </div>

      <div className="rounded-md border border-border/50 bg-background/70 px-3 py-2">
        <div className="text-xs text-muted-foreground">
          {t("settings.llmCacheStats.savedTokens", { defaultValue: "节省输入" })}
        </div>
        <div className="text-base font-semibold tabular-nums" data-testid="llm-cache-saved-tokens">
          {summary.savedTokens.toLocaleString()}
        </div>
        <div className="text-xs text-muted-foreground">
          {t("settings.llmCacheStats.savedPct", {
            defaultValue: "占总输入 {{pct}}%",
            pct: summary.savedInputPct.toFixed(1),
          })}
        </div>
      </div>

      <div className="rounded-md border border-border/50 bg-background/70 px-3 py-2">
        <div className="text-xs text-muted-foreground">
          {t("settings.llmCacheStats.totalInput", { defaultValue: "累计输入" })}
        </div>
        <div className="text-base font-semibold tabular-nums" data-testid="llm-cache-total-input">
          {summary.inputTokens.toLocaleString()}
        </div>
      </div>
    </div>
  )
}

function EndpointSlotDiagnosticsSection({
  slotDiagnostics,
  t,
}: {
  slotDiagnostics: EndpointSlotDiagnosticsSnapshot
  t: (key: string, opts?: Record<string, unknown>) => string
}) {
  if (slotDiagnostics.totalAcquired === 0 && slotDiagnostics.endpoints.length === 0) return null
  return (
    <div
      className="space-y-1.5 border-t border-border/40 pt-2.5"
      data-testid="llm-endpoint-slot-diagnostics"
    >
      <div className="flex items-center justify-between gap-2 text-xs">
        <span className="font-medium text-muted-foreground">
          {t("settings.llmCacheStats.endpointSlotsTitle")}
        </span>
        <span className="tabular-nums text-muted-foreground">
          {t("settings.llmCacheStats.endpointSlotsSummary", {
            acquired: slotDiagnostics.totalAcquired,
            aborted: slotDiagnostics.totalAborted,
          })}
        </span>
      </div>
      {slotDiagnostics.endpoints.length > 0 && (
        <ul className="space-y-1">
          {slotDiagnostics.endpoints.map((entry) => (
            <li
              key={entry.endpoint}
              className="flex items-center justify-between gap-2 rounded border border-border/40 bg-background/50 px-2.5 py-1 text-xs"
            >
              <span className="truncate font-mono text-[11px]">{entry.endpoint}</span>
              <span className="shrink-0 tabular-nums text-muted-foreground">
                {t("settings.llmCacheStats.endpointSlotRow", {
                  inFlight: entry.inFlight,
                  queued: entry.queued,
                  peak: entry.peakQueued,
                })}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

export interface LlmCacheStatsCardProps {
  /** 测试或外部面板可直接注入只读快照；未传时从会话 trace 缓冲读取。 */
  snapshot?: LlmRequestTraceSnapshot
}

export function LlmCacheStatsCard({ snapshot: controlledSnapshot }: LlmCacheStatsCardProps) {
  const { t } = useTranslation()
  const [localSnapshot, setLocalSnapshot] = useState<LlmRequestTraceSnapshot>(() =>
    getLlmRequestTraceSnapshot(),
  )
  const [slotDiagnostics, setSlotDiagnostics] = useState<EndpointSlotDiagnosticsSnapshot>(() =>
    getEndpointSlotDiagnostics(),
  )

  const snapshot = controlledSnapshot ?? localSnapshot

  const handleRefresh = useCallback(() => {
    setLocalSnapshot(getLlmRequestTraceSnapshot())
    setSlotDiagnostics(getEndpointSlotDiagnostics())
  }, [])

  const summary = useMemo(
    () => summarizeLlmCacheHits(snapshot.requests),
    [snapshot.requests],
  )
  const byProvider = useMemo(
    () => summarizeLlmCacheHitsByProvider(snapshot.requests),
    [snapshot.requests],
  )
  const providerEntries = useMemo(
    () => Object.entries(byProvider).sort(([a], [b]) => a.localeCompare(b)),
    [byProvider],
  )
  const workspaceSummary = useMemo(
    () => summarizeCacheByWorkspace(snapshot.requests),
    [snapshot.requests],
  )
  const workspaceEntries = useMemo(
    () => Object.entries(workspaceSummary.byWorkspace).sort(([a], [b]) => a.localeCompare(b)),
    [workspaceSummary.byWorkspace],
  )

  return (
    <div
      className="@container space-y-3 rounded-lg border border-border/60 bg-muted/20 p-4"
      data-testid="llm-cache-stats-card"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="space-y-0.5">
          <h3 className="text-sm font-semibold">
            {t("settings.llmCacheStats.title", { defaultValue: "Prompt 缓存命中诊断" })}
          </h3>
          <p className="text-xs text-muted-foreground">
            {t("settings.llmCacheStats.description", {
              defaultValue: "统计当前会话内已收到用量回传的 LLM 请求前缀缓存命中情况。",
            })}
          </p>
        </div>
        {!controlledSnapshot && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={handleRefresh}
            data-testid="llm-cache-stats-refresh"
          >
            <RefreshCw aria-hidden="true" className="mr-1.5 h-3.5 w-3.5" />
            {t("settings.llmCacheStats.refresh", { defaultValue: "刷新" })}
          </Button>
        )}
      </div>

      {snapshot.requests.length === 0 ? (
        <p className="text-xs text-muted-foreground" data-testid="llm-cache-stats-empty">
          {t("settings.llmCacheStats.empty", {
            defaultValue: "暂无缓存命中采样数据，发送对话或写作请求后将在此显示。",
          })}
        </p>
      ) : (
        <div className="space-y-3">
          <CacheSummaryGrid summary={summary} t={t} />

          <ProviderStatsList entries={providerEntries} t={t} />

          {workspaceSummary.poolBCrossModel.detected && (
            <PoolBCrossModelBanner models={workspaceSummary.poolBCrossModel.models} t={t} />
          )}

          {workspaceEntries.length > 0 && (
            <div className="space-y-1.5">
              <div className="text-xs font-medium text-muted-foreground">
                {t("settings.llmCacheStats.byWorkspace", { defaultValue: "按工作区诊断" })}
              </div>
              <ul className="space-y-1">
                {workspaceEntries.map(([role, diag]) => (
                  <WorkspaceDiagnosticsRow key={role} role={role} diag={diag} t={t} />
                ))}
              </ul>
            </div>
          )}

          {snapshot.omittedRequestCount > 0 && (
            <p className="text-[11px] text-muted-foreground" data-testid="llm-cache-omitted-note">
              {t("settings.llmCacheStats.omitted", {
                defaultValue: "缓冲上限 128 条，已滚动淘汰 {{count}} 条较早记录。",
                count: snapshot.omittedRequestCount,
              })}
            </p>
          )}
        </div>
      )}

      <EndpointSlotDiagnosticsSection slotDiagnostics={slotDiagnostics} t={t} />
    </div>
  )
}
