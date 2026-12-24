// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * J15 诊断中心 — 统一健康视图 + J14 反查用户入口 + 安全恢复 + 脱敏诊断包。
 *
 * 用户旅程：异常 → 打开诊断中心 → 看健康项（影响+建议+恢复按钮）→
 * 执行安全恢复 → 重新检测看更新 → 展开 J14 导出历史反查上下文 →
 * 预览脱敏诊断包 → 确认后导出。
 *
 * 纪律（J15 硬门禁）：
 * - 只读聚合展示：健康判定来自 collectHealthReport（读真源），本组件不判态。
 * - 恢复按钮只执行 `run != null` 的动作；confirm 级由容器弹确认；
 *   forbidden 级动作无 run，本组件不渲染按钮（只渲染为"需手动处理"文字）。
 * - 诊断包导出前必须先展示 preview（包含/排除/脱敏/保存位置），用户确认后
 *   才写盘（门禁 11）；包内容默认脱敏（门禁 10/12）。
 * - 中文标签直书（与 kb-health-view 同款约定），零新增 i18n 键。
 */

import { useCallback, useEffect, useId, useRef, useState } from "react"
import { AgentStudioPanelMounted } from "./agent-studio-panel"
import { ClosurePanel } from "./closure-panel"
import { MethodologyPanel } from "./methodology-panel"
import { PromptRegistryPanel } from "./prompt-registry-panel"
import { SkillPromptCoveragePanel } from "./skill-prompt-coverage-panel"
import { WorkflowTemplatePanel } from "./workflow-template-panel"
import { useTranslation } from "react-i18next"
import { AlertTriangle, ChevronRight, Download, Eye, FileSearch, RefreshCw, Wrench } from "lucide-react"
import { requestConfirm } from "@/lib/confirm-dialog"
import { EditorialEmptyState } from "@/components/ui/editorial-empty-state"
import { pickSave, writeFileAtomic } from "@/commands/fs"
import { useWikiStore } from "@/stores/wiki-store"
import {
  collectHealthReport,
  type HealthItem,
  type HealthReport,
  type HealthStatus,
} from "@/lib/diagnostics/health-check"
import {
  buildDiagnosticBundle,
  previewDiagnosticBundle,
  sanitizeForBundle,
  serializeDiagnosticBundle,
  type DiagnosticBundle,
  type DiagnosticBundlePreview,
} from "@/lib/diagnostics/diagnostic-bundle"
import { collectUserAuthorizedDiagnosticBundle } from "@/lib/doctor-extras"
import { loadExportHistoryView, type ExportHistoryViewEntry } from "@/lib/export/export-history-view"
import { loadNovelSessionStatus } from "@/lib/novel/control-plane"
import { KbHealthView } from "./kb-health-view"
import { collectKbMetricsLive } from "@/lib/novel/governance"
import type { KbMetrics } from "@/lib/novel/governance"
import type { RunEventLedger } from "@/lib/novel/pipeline"
import { DiagnosticsVisualCockpit } from "./diagnostics-visual-cockpit"
import {
  collectDiagnosticsRuntimeContext,
  GlobalDiagnosticsBundleGate,
} from "./diagnostics-global-bundle"
import type { RedactedDiagnosticBundle } from "@/lib/novel/tools"
import { toErrorMessage } from "@/lib/utils"
import { normalizePath } from "@/lib/path-utils"

// ── 展示文案辅助 ──────────────────────────────────────────────────────────────

function formatLocalTimestamp(iso: string): string {
  const parsed = Date.parse(iso)
  if (Number.isNaN(parsed)) return iso
  const d = new Date(parsed)
  const pad2 = (n: number) => String(n).padStart(2, "0")
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
}

function statusBadgeClass(status: HealthStatus): string {
  switch (status) {
    case "healthy":
      return "bg-success/10 text-success-foreground"
    case "degraded":
      return "bg-warning/10 text-warning-foreground"
    case "attention_required":
      return "bg-destructive/10 text-destructive"
    case "unavailable":
      return "bg-muted text-muted-foreground"
    case "unknown":
      return "bg-muted text-muted-foreground"
  }
}

// ── 展示组件（props 驱动，可单测） ───────────────────────────────────────────

export interface DiagnosticsCenterProps {
  report: HealthReport
  /** J14 反查入口数据（loadExportHistoryView 结果）。 */
  historyView: ExportHistoryViewEntry[]
  bundlePreview: DiagnosticBundlePreview | null
  loading: boolean
  /** 正在执行的恢复动作 "itemId:actionId"，无则 null。 */
  recovering: string | null
  recoverNote: string | null
  bundleNote: string | null
  /** 已有报告状态下重新检测失败的错误文案（U4-08）。 */
  recheckError?: string | null
  onRecheck: () => void
  onRecover: (itemId: string, actionId: string) => void
  onPreviewBundle: () => void
  onExportBundle: () => void
  /** KB/记忆健康 6 指标快照（缺源项 value=null 显式 N/A）；缺省不渲染该面板。 */
  kbMetrics?: KbMetrics | null
  /** 可选运行事件账本（缺省由 DiagnosticsVisualCockpit 在 Tauri 环境只读加载 .novel/run-events.jsonl）。 */
  ledger?: RunEventLedger | null
}

function HealthItemRow({
  item,
  recovering,
  onRecover,
}: {
  item: HealthItem
  recovering: string | null
  onRecover: (itemId: string, actionId: string) => void
}) {
  const { t } = useTranslation()
  const [expanded, setExpanded] = useState(false)
  const panelId = useId()
  const runnable = item.recoveries.filter((a) => a.level !== "forbidden" && a.run !== null)
  const manual = item.recoveries.filter((a) => a.level === "forbidden" || a.run === null)
  const displayObjectName = item.objectNameKey ? t(item.objectNameKey) : item.objectName
  const displayUserImpact = item.userImpactKey
    ? t(item.userImpactKey, item.userImpactParams)
    : item.userImpact
  const displaySuggestedAction = item.suggestedActionKey
    ? t(item.suggestedActionKey)
    : item.suggestedAction
  return (
    <div
      data-testid={`health-item-${item.id}`}
      className="rounded-md border border-border bg-background px-3 py-2"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span
            data-testid={`health-status-${item.id}`}
            className={`shrink-0 rounded px-1.5 py-0.5 text-xs font-medium ${statusBadgeClass(item.status)}`}
          >
            {t(`components.novelFinal.diagnosticsCenter.healthStatus.${item.status}`)}
          </span>
          <span className="truncate text-sm text-foreground">{displayObjectName}</span>
        </div>
        <button
          type="button"
          data-testid={`health-expand-${item.id}`}
          onClick={() => setExpanded((v) => !v)}
          aria-expanded={expanded}
          aria-controls={panelId}
          className="shrink-0 rounded border border-border px-2 py-1 text-xs text-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {expanded
            ? t("components.novelFinal.diagnosticsCenter.collapse")
            : t("components.novelFinal.diagnosticsCenter.details")}
        </button>
      </div>
      <p data-testid={`health-impact-${item.id}`} className="mt-1 text-sm text-foreground">
        {displayUserImpact}
      </p>
      <p className="mt-0.5 text-xs text-muted-foreground">
        {t("components.novelFinal.diagnosticsCenter.suggestedAction", { action: displaySuggestedAction })}
      </p>
      {expanded ? (
        <div
          id={panelId}
          role="region"
          aria-label={t("components.novelFinal.diagnosticsCenter.detailsRegionAria", { name: displayObjectName })}
          className="mt-1 space-y-0.5 text-xs text-muted-foreground"
        >
          <p data-testid={`health-evidence-${item.id}`}>
            {t("components.novelFinal.diagnosticsCenter.evidenceSource", { source: item.evidenceSource })}
          </p>
          <p className="tabular-nums">
            {t("components.novelFinal.diagnosticsCenter.checkedAtLabel")}
            <time dateTime={item.checkedAt} title={item.checkedAt}>{formatLocalTimestamp(item.checkedAt)}</time>
          </p>
          {item.errorCode ? (
            <p data-testid={`health-error-${item.id}`}>
              {t("components.novelFinal.diagnosticsCenter.errorCode", { code: item.errorCode })}
            </p>
          ) : null}
          {item.technicalDetail ? (
            <p>{t("components.novelFinal.diagnosticsCenter.technicalDetail", { detail: item.technicalDetail })}</p>
          ) : null}
          {item.autoRecoverable ? (
            <p>{t("components.novelFinal.diagnosticsCenter.autoRecoverableYes")}</p>
          ) : null}
        </div>
      ) : null}
      {runnable.length > 0 ? (
        <div className="mt-1.5 flex flex-wrap gap-2">
          {runnable.map((a) => {
            const key = `${item.id}:${a.id}`
            const busy = recovering === key
            const actionLabel = a.labelKey ? t(a.labelKey) : a.label
            return (
              <button
                key={a.id}
                type="button"
                data-testid={`recover-${item.id}-${a.id}`}
                disabled={recovering !== null}
                onClick={() => onRecover(item.id, a.id)}
                title={
                  a.level === "confirm"
                    ? t("components.novelFinal.diagnosticsCenter.recoverConfirmTitle")
                    : t("components.novelFinal.diagnosticsCenter.recoverAutoTitle")
                }
                className="flex shrink-0 items-center gap-1 rounded border border-border px-2 py-1 text-xs text-foreground hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Wrench className="h-3 w-3" />
                {busy ? t("components.novelFinal.diagnosticsCenter.running") : actionLabel}
                {a.level === "confirm" ? t("components.novelFinal.diagnosticsCenter.confirmSuffix") : ""}
              </button>
            )
          })}
        </div>
      ) : null}
      {manual.length > 0 ? (
        <p className="mt-1 text-xs text-muted-foreground">
          {t("components.novelFinal.diagnosticsCenter.manualActionLabel")}
          <span className="inline-flex flex-wrap items-center gap-1">
            {manual?.map((a) => (
              <span
                key={a.id}
                className="inline-flex items-center rounded-full border border-border/60 bg-muted/40 px-2 py-0.5 text-xs text-foreground"
              >
                {a.labelKey ? t(a.labelKey) : a.label}
              </span>
            ))}
          </span>
        </p>
      ) : null}
    </div>
  )
}

/** J14 反查用户入口（消化 J14-UI-001）：导出历史列表 + provenance 展开，只读。 */
function HistoryViewSection({ historyView }: { historyView: ExportHistoryViewEntry[] }) {
  const { t } = useTranslation()
  const [openId, setOpenId] = useState<string | null>(null)
  if (historyView.length === 0) {
    return (
      <p data-testid="history-view-empty" className="text-xs text-muted-foreground">
        {t("components.novelFinal.diagnosticsCenter.historyEmpty")}
      </p>
    )
  }
  const noneLabel = t("components.novelFinal.diagnosticsCenter.noneParenthesized")
  return (
    <div data-testid="history-view-list" className="space-y-1.5">
      {historyView.map((v) => {
        const p = v.provenance
        const open = openId === v.entry.id
        return (
          <div
            key={v.entry.id}
            data-testid={`export-entry-${v.entry.id}`}
            className="rounded-md border border-border bg-background px-3 py-2"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                <span
                  data-testid={`export-status-${v.entry.id}`}
                  className={`shrink-0 rounded px-1.5 py-0.5 text-xs font-medium ${statusBadgeClass(
                    v.status === "available" ? "healthy" : v.status === "invalid" ? "attention_required" : "degraded",
                  )}`}
                >
                  {t(`components.novelFinal.diagnosticsCenter.historyStatus.${v.status}`)}
                </span>
                <span className="truncate text-sm text-foreground">{v.entry.chapterTitle}</span>
              </div>
              <button
                type="button"
                data-testid={`export-open-${v.entry.id}`}
                onClick={() => setOpenId(open ? null : v.entry.id)}
                aria-expanded={open}
                aria-controls={`history-provenance-${v.entry.id}`}
                className="shrink-0 rounded border border-border px-2 py-1 text-xs text-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {open
                  ? t("components.novelFinal.diagnosticsCenter.collapse")
                  : t("components.novelFinal.diagnosticsCenter.provenance")}
              </button>
            </div>
            <p className="mt-0.5 text-xs tabular-nums text-muted-foreground">
              {t("components.novelFinal.diagnosticsCenter.exportedAtPrefix")}
              <time dateTime={v.entry.exportedAt} title={v.entry.exportedAt}>{formatLocalTimestamp(v.entry.exportedAt)}</time> ·{" "}
              {t("components.novelFinal.diagnosticsCenter.pagesCount", { count: v.entry.pages })}
            </p>
            {open ? (
              <div
                id={`history-provenance-${v.entry.id}`}
                role="region"
                aria-label={t("components.novelFinal.diagnosticsCenter.provenanceRegionAria", { title: v.entry.chapterTitle })}
                data-testid={`export-provenance-${v.entry.id}`}
                className="mt-1 space-y-0.5 text-xs text-muted-foreground"
              >
                <p>
                  {t("components.novelFinal.diagnosticsCenter.confirmedVersion", {
                    digest: p.confirmedVersion.confirmedDigest || noneLabel,
                  })}
                </p>
                <p>
                  {t("components.novelFinal.diagnosticsCenter.writingSessionLabel")}
                  {p.run.sessionId || t("components.novelFinal.diagnosticsCenter.noSession")}
                  {p.run.conversationId ? ` / ${p.run.conversationId}` : ""}
                  {!p.run.resolvable ? t("components.novelFinal.diagnosticsCenter.unresolvable") : ""}
                </p>
                <p>
                  {t("components.novelFinal.diagnosticsCenter.sourceChapterLabel")}
                  {p.sourceAsset.chapterPath || noneLabel}
                  {p.sourceAsset.reachable
                    ? p.sourceAsset.resolvedPath && !p.sourceAsset.existsAtRecordedPath
                      ? t("components.novelFinal.diagnosticsCenter.renamedTo", { path: p.sourceAsset.resolvedPath })
                      : t("components.novelFinal.diagnosticsCenter.reachable")
                    : t("components.novelFinal.diagnosticsCenter.missing")}
                </p>
                <p>
                  {t("components.novelFinal.diagnosticsCenter.exportOutputLabel")}
                  {p.output.target || noneLabel}
                  {p.output.exists
                    ? t("components.novelFinal.diagnosticsCenter.outputExists", { bytes: p.output.bytesWritten })
                    : t("components.novelFinal.diagnosticsCenter.missing")}
                </p>
              </div>
            ) : null}
          </div>
        )
      })}
    </div>
  )
}

/** 诊断包导出预览（门禁 11：用户确认后才写盘）。 */
function BundleSection({
  preview,
  bundleNote,
  onPreviewBundle,
  onExportBundle,
}: {
  preview: DiagnosticBundlePreview | null
  bundleNote: string | null
  onPreviewBundle: () => void
  onExportBundle: () => void
}) {
  const { t } = useTranslation()
  const authorizedHealth = (preview?.bundle as EnrichedDiagnosticBundle | undefined)?.authorizedHealthBundle
  return (
    <div className="rounded-md border border-border bg-background px-3 py-2">
      <div className="mb-1 flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-foreground">
          {t("components.novelFinal.diagnosticsCenter.bundleCardTitle")}
        </h3>
        <button
          type="button"
          data-testid="bundle-preview-btn"
          onClick={onPreviewBundle}
          className="shrink-0 rounded border border-border px-2 py-1 text-xs text-foreground hover:bg-accent"
        >
          {t("components.novelFinal.diagnosticsCenter.generatePreview")}
        </button>
      </div>
      {!preview ? (
        <p className="text-xs text-muted-foreground">
          {t("components.novelFinal.diagnosticsCenter.bundleEmptyHint")}
        </p>
      ) : (
        <div data-testid="bundle-preview" className="mt-1 space-y-0.5 text-xs text-muted-foreground">
          <p>
            {t("components.novelFinal.diagnosticsCenter.bundleIncludedLabel")}
            <span className="inline-flex flex-wrap items-center gap-1">
              {preview.included?.map((s, i) => (
                <span
                  key={`${s}-${i}`}
                  className="inline-flex items-center rounded-full border border-border/60 bg-muted/40 px-2 py-0.5 text-xs text-foreground"
                >
                  {s}
                </span>
              ))}
            </span>
          </p>
          <p>
            {t("components.novelFinal.diagnosticsCenter.bundleExcludedLabel")}
            <span className="inline-flex flex-wrap items-center gap-1">
              {preview.excluded?.map((s, i) => (
                <span
                  key={`${s}-${i}`}
                  className="inline-flex items-center rounded-full border border-border/60 bg-muted/40 px-2 py-0.5 text-xs text-foreground"
                >
                  {s}
                </span>
              ))}
            </span>
          </p>
          <p>
            {t("components.novelFinal.diagnosticsCenter.bundleSanitizedLabel")}
            <span className="inline-flex flex-wrap items-center gap-1">
              {preview.sanitizedFields?.map((s, i) => (
                <span
                  key={`${s}-${i}`}
                  className="inline-flex items-center rounded-full border border-border/60 bg-muted/40 px-2 py-0.5 text-xs text-foreground"
                >
                  {s}
                </span>
              ))}
            </span>
          </p>
          <p>
            {t("components.novelFinal.diagnosticsCenter.bundleTargetPath", {
              path: preview.targetPath,
              bytes: preview.approxBytes,
            })}
          </p>
          {authorizedHealth ? (
            <p data-testid="bundle-authorized-health">
              {t("components.novelFinal.diagnosticsCenter.authorizedHealthSummary", {
                version: authorizedHealth.schemaVersion,
                sha: authorizedHealth.payloadSha256.slice(0, 12),
              })}
            </p>
          ) : null}
          <button
            type="button"
            data-testid="bundle-export-btn"
            onClick={onExportBundle}
            className="mt-1 flex items-center gap-1 rounded border border-border px-2 py-1 text-xs text-foreground hover:bg-accent"
          >
            <Download className="h-3 w-3" />
            {t("components.novelFinal.diagnosticsCenter.confirmExportBundle")}
          </button>
        </div>
      )}
      {bundleNote ? (
        <p data-testid="bundle-note" role="status" className="mt-1 text-xs text-foreground">
          {bundleNote}
        </p>
      ) : null}
    </div>
  )
}

export function DiagnosticsCenter(props: DiagnosticsCenterProps) {
  const { t } = useTranslation()
  const { report } = props
  const groups: Array<{ status: HealthStatus; items: HealthItem[] }> = (
    ["attention_required", "unavailable", "degraded", "unknown", "healthy"] as HealthStatus[]
  ).map((status) => ({ status, items: report.items.filter((i) => i.status === status) }))

  return (
    <section data-testid="diagnostics-center" className="subtle-scroll flex h-full min-h-0 flex-col gap-3 overflow-y-auto p-4">
      <div className="flex items-center justify-between gap-2">
        <h1 className="text-lg font-semibold text-foreground">
          {t("components.novelFinal.diagnosticsCenter.title")}
        </h1>
        <button
          type="button"
          data-testid="diagnostics-recheck"
          disabled={props.loading}
          onClick={props.onRecheck}
          className="flex shrink-0 items-center gap-1 rounded border border-border px-2 py-1 text-xs text-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
        >
          <RefreshCw className={`h-3 w-3 ${props.loading ? "animate-spin" : ""}`} />
          {props.loading
            ? t("components.novelFinal.diagnosticsCenter.checking")
            : t("components.novelFinal.diagnosticsCenter.recheck")}
        </button>
      </div>
      <p
        data-testid="diagnostics-overall"
        className={`rounded-md px-3 py-2 text-sm font-medium tabular-nums ${statusBadgeClass(report.overall)}`}
      >
        {t("components.novelFinal.diagnosticsCenter.overallPrefix", {
          status: t(`components.novelFinal.diagnosticsCenter.healthStatus.${report.overall}`),
          count: report.items.length,
        })}{" "}
        · <time dateTime={report.checkedAt} title={report.checkedAt}>{formatLocalTimestamp(report.checkedAt)}</time>
      </p>
      <DiagnosticsVisualCockpit report={report} ledger={props.ledger} />
      {props.recheckError ? (
        <div
          role="alert"
          data-testid="diagnostics-center-recheck-error"
          className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
        >
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>{t("components.novelFinal.diagnosticsCenter.recheckFailed", { error: props.recheckError })}</span>
        </div>
      ) : null}
      {/* KB/记忆健康 6 指标（GOV-OBS-01）：数据源 collectKbMetricsLive，缺源显式 N/A，
          绝不伪造数值。metrics 缺省（未拿到项目路径/未装载）→ 不渲染，避免假面板。 */}
      {props.kbMetrics ? <KbHealthView metrics={props.kbMetrics} /> : null}
      {props.recoverNote ? (
        <p data-testid="recover-note" role="status" className="flex items-center gap-1 text-xs text-foreground">
          {props.recoverNote}
        </p>
      ) : null}
      {groups.map((g) =>
        g.items.length === 0 ? null : (
          <div key={g.status} className="flex flex-col gap-2">
            <h3 className="text-sm font-semibold text-foreground">
              {t("components.novelFinal.diagnosticsCenter.groupHeading", {
                status: t(`components.novelFinal.diagnosticsCenter.healthStatus.${g.status}`),
                count: g.items.length,
              })}
            </h3>
            <div className="grid grid-cols-1 gap-2 lg:grid-cols-2">
              {g.items.map((item) => (
                <HealthItemRow
                  key={item.id}
                  item={item}
                  recovering={props.recovering}
                  onRecover={props.onRecover}
                />
              ))}
            </div>
          </div>
        ),
      )}
      <div className="grid grid-cols-1 items-start gap-4 xl:grid-cols-2">
        <div className="flex min-w-0 flex-col gap-2">
          <h3 className="flex items-center gap-1 text-sm font-semibold text-foreground">
            <FileSearch className="h-4 w-4" />
            {t("components.novelFinal.diagnosticsCenter.historyHeading")}
          </h3>
          <HistoryViewSection historyView={props.historyView} />
        </div>
        <div className="flex min-w-0 flex-col gap-2">
          <h3 className="flex items-center gap-1 text-sm font-semibold text-foreground">
            <Eye className="h-4 w-4" />
            {t("components.novelFinal.diagnosticsCenter.bundleHeading")}
          </h3>
          <BundleSection
            preview={props.bundlePreview}
            bundleNote={props.bundleNote}
            onPreviewBundle={props.onPreviewBundle}
            onExportBundle={props.onExportBundle}
          />
        </div>
      </div>
      <p className="flex items-center gap-1 text-xs text-muted-foreground">
        <AlertTriangle className="h-3 w-3" />
        {t("components.novelFinal.diagnosticsCenter.localOnlyNotice")}
      </p>
      {/* 只读审计区（默认折叠）：健康/恢复/导出仍是首屏主角，审计不抢首屏。 */}
      <details
        data-testid="diagnostics-audit-section"
        className="group/audit rounded-md border border-border px-3 py-2"
      >
        <summary className="flex cursor-pointer list-none items-center gap-1.5 text-xs font-medium text-foreground [&::-webkit-details-marker]:hidden">
          <ChevronRight
            className="h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform duration-150 group-open/audit:rotate-90 motion-reduce:transition-none"
            aria-hidden="true"
          />
          <span>{t("components.novelFinal.diagnosticsCenter.auditSummary")}</span>
        </summary>
        <div className="mt-3 grid grid-cols-1 items-start gap-4 xl:grid-cols-2">
          <PromptRegistryPanel projectPath={report.projectPath} />
          <MethodologyPanel />
          <WorkflowTemplatePanel />
          <SkillPromptCoveragePanel />
          <ClosurePanel />
          <AgentStudioPanelMounted />
        </div>
      </details>
    </section>
  )
}

// ── 宿主容器（接 store + IO，逻辑薄层） ──────────────────────────────────────

const BUNDLE_PROJECT_MARKERS = [".niko-buddy/", "QM/", ".novel/"]

export interface AuthorizedHealthBundleAttachment {
  schemaVersion: RedactedDiagnosticBundle["schemaVersion"]
  generatedAt: string
  authorizedByUser: true
  redactedFieldsCount: number
  payloadSha256: string
  payloadBytes: number
  excludedCategories: string[]
  doctorExtras?: Record<string, unknown>
}

type EnrichedDiagnosticBundle = DiagnosticBundle & {
  authorizedHealthBundle?: AuthorizedHealthBundleAttachment
}

async function collectAuthorizedHealthAttachment(
  projectPath: string,
  report: HealthReport,
  exportEntryCount: number,
  hasSession: boolean,
): Promise<AuthorizedHealthBundleAttachment | undefined> {
  if (typeof collectUserAuthorizedDiagnosticBundle !== "function") return undefined
  try {
    const authorized = await collectUserAuthorizedDiagnosticBundle(projectPath, {
      userAuthorized: true,
      configSummary: {
        reportOverall: report.overall,
        healthItemCount: report.items.length,
      },
      snapshotSummary: {
        exportEntryCount,
        hasSession,
      },
    })
    if (!authorized?.payload?.metadata?.payloadSha256) return undefined
    return {
      schemaVersion: authorized.schemaVersion,
      generatedAt: authorized.generatedAt,
      authorizedByUser: authorized.authorizedByUser,
      redactedFieldsCount: authorized.redactedFieldsCount,
      payloadSha256: authorized.payload.metadata.payloadSha256,
      payloadBytes: authorized.payload.metadata.payloadBytes,
      excludedCategories: authorized.payload.metadata.excludedCategories,
      ...(authorized.payload.doctorExtras ? { doctorExtras: authorized.payload.doctorExtras } : {}),
    }
  } catch (err) {
    console.warn(
      "[diagnostics-center] collectUserAuthorizedDiagnosticBundle failed:",
      toErrorMessage(err),
    )
    return undefined
  }
}

async function createAuthorizedBundlePreview(params: {
  projectPath: string
  report: HealthReport
  sessionStatus: Awaited<ReturnType<typeof loadNovelSessionStatus>>
  exportEntryCount: number
  pendingTargetPath: string
}): Promise<DiagnosticBundlePreview> {
  const { projectPath, report, sessionStatus, exportEntryCount, pendingTargetPath } = params
  const [authorizedHealthBundle, runtimeCtx] = await Promise.all([
    collectAuthorizedHealthAttachment(
      projectPath,
      report,
      exportEntryCount,
      Boolean(sessionStatus),
    ),
    collectDiagnosticsRuntimeContext(),
  ])
  const baseBundle = buildDiagnosticBundle({
    report,
    appVersion: typeof __APP_VERSION__ !== "undefined" ? __APP_VERSION__ : "unknown",
    platform: typeof navigator !== "undefined" ? sanitizeForBundle(navigator.userAgent || "unknown") : "unknown",
    projectMarkers: BUNDLE_PROJECT_MARKERS,
    run: sessionStatus
      ? { status: sessionStatus.status, sessionId: sessionStatus.session_id, hasCurrentTask: sessionStatus.current_task != null }
      : null,
    exportEntryCount,
    rustDiagnostics: runtimeCtx.rustDiagnostics,
    updaterStatus: runtimeCtx.updaterStatus,
    llmErrorSummary: runtimeCtx.llmErrorSummary,
  })
  const bundle: EnrichedDiagnosticBundle = authorizedHealthBundle
    ? { ...baseBundle, authorizedHealthBundle }
    : baseBundle
  return previewDiagnosticBundle({
    bundle,
    targetPath: pendingTargetPath,
  })
}

function DiagnosticsCenterStateGate({
  hasProject,
  loading,
  loadError,
  noProjectText,
  onRetry,
}: {
  hasProject: boolean
  loading: boolean
  loadError: string | null
  noProjectText: string
  onRetry: () => void
}) {
  const { t } = useTranslation()
  if (!hasProject) {
    return <GlobalDiagnosticsBundleGate noProjectText={noProjectText} />
  }
  if (loadError) {
    return (
      <section data-testid="diagnostics-center-error" role="alert" className="flex h-full w-full flex-col">
        <EditorialEmptyState
          className="flex-1"
          icon={<AlertTriangle className="h-5 w-5 text-destructive" />}
          title={t("components.novelFinal.diagnosticsCenter.checkFailedTitle")}
          description={loadError}
          primaryAction={{
            label: t("components.novelFinal.diagnosticsCenter.retry"),
            onClick: onRetry,
            testId: "diagnostics-retry",
            disabled: loading,
            icon: <RefreshCw className="h-3.5 w-3.5" />,
          }}
        />
      </section>
    )
  }
  return (
    <section data-testid="diagnostics-center-loading" className="flex h-full w-full flex-col">
      <EditorialEmptyState
        className="flex-1"
        icon={<RefreshCw className="h-5 w-5 animate-spin" />}
        title={t("components.novelFinal.diagnosticsCenter.checkingTitle")}
        description={t("components.novelFinal.diagnosticsCenter.checkingDesc")}
      />
    </section>
  )
}

async function collectKbMetricsSafe(projectPath: string): Promise<KbMetrics | null> {
  return collectKbMetricsLive({ projectPath }).catch((err) => {
    console.warn("[diagnostics-center] collectKbMetricsLive failed:", toErrorMessage(err))
    return null
  })
}

async function loadSessionStatusSafe(
  projectPath: string,
): Promise<Awaited<ReturnType<typeof loadNovelSessionStatus>>> {
  return loadNovelSessionStatus(projectPath).catch((err) => {
    console.warn("[diagnostics-center] loadNovelSessionStatus failed:", toErrorMessage(err))
    return null
  })
}

async function saveProjectDiagnosticBundle(params: {
  bundle: DiagnosticBundle
  isSameProject: () => boolean
  t: (key: string, opts?: Record<string, unknown>) => string
  onSaved: (path: string) => void
  onNote: (note: string) => void
}): Promise<void> {
  const { bundle, isSameProject, t, onSaved, onNote } = params
  const out = await pickSave({
    defaultPath: "diagnostic-bundle.json",
    filters: [{ name: "JSON", extensions: ["json"] }],
  })
  if (!isSameProject()) return
  if (!out) {
    onNote(t("components.novelFinal.diagnosticsCenter.bundleExportCancelled"))
    return
  }
  const confirmed = await requestConfirm({
    title: t("components.novelFinal.diagnosticsCenter.bundleExportConfirmTitle"),
    message: t("components.novelFinal.diagnosticsCenter.bundleExportConfirmMessage"),
  })
  if (!isSameProject()) return
  if (!confirmed) {
    onNote(t("components.novelFinal.diagnosticsCenter.bundleExportCancelled"))
    return
  }
  await writeFileAtomic(out, serializeDiagnosticBundle(bundle))
  if (!isSameProject()) return
  onSaved(out)
  onNote(t("components.novelFinal.diagnosticsCenter.bundleExportSuccess", { path: out }))
}

export function DiagnosticsCenterView() {
  const { t } = useTranslation()
  const project = useWikiStore((s) => s.project)
  const projectPath = project?.path ?? ""
  const [report, setReport] = useState<HealthReport | null>(null)
  const [historyView, setHistoryView] = useState<ExportHistoryViewEntry[]>([])
  const [bundlePreview, setBundlePreview] = useState<DiagnosticBundlePreview | null>(null)
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [recovering, setRecovering] = useState<string | null>(null)
  const [recoverNote, setRecoverNote] = useState<string | null>(null)
  const [bundleNote, setBundleNote] = useState<string | null>(null)
  const mountedRef = useRef(true)
  const projectGenRef = useRef(0)
  const refreshRequestIdRef = useRef(0)
  const previewRequestIdRef = useRef(0)
  const recoveryInFlight = useRef(false)
  const bundleExportInFlight = useRef(false)
  // KB/记忆健康 6 指标：真实采集（promotion 重放率走 promotion-bridge 凭证层），
  // 失败/缺源 → collectKbMetrics 显式 N/A（诚实降级，不造数）。
  const [kbMetrics, setKbMetrics] = useState<KbMetrics | null>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  // 项目切换/关闭时作废在途请求并清空旧项目的报告与提示状态，避免跨项目或 ABA 串写。
  useEffect(() => {
    projectGenRef.current += 1
    refreshRequestIdRef.current += 1
    previewRequestIdRef.current += 1
    setReport(null)
    setHistoryView([])
    setKbMetrics(null)
    setBundlePreview(null)
    setBundleNote(null)
    setRecovering(null)
    setRecoverNote(null)
    setLoadError(null)
  }, [projectPath])

  const refresh = useCallback(async () => {
    if (!projectPath) return
    const gen = projectGenRef.current
    const requestId = ++refreshRequestIdRef.current
    const startedProject = normalizePath(projectPath)
    const isCurrent = () =>
      mountedRef.current &&
      projectGenRef.current === gen &&
      refreshRequestIdRef.current === requestId &&
      normalizePath(useWikiStore.getState().project?.path ?? "") === startedProject

    setLoading(true)
    setLoadError(null)
    try {
      const llmCfg = useWikiStore.getState().llmConfig
      const r = await collectHealthReport({ projectPath, llmCfg })
      if (!isCurrent()) return
      const metrics = await collectKbMetricsSafe(projectPath)
      if (!isCurrent()) return
      const history = await loadExportHistoryView(projectPath)
      if (!isCurrent()) return
      setReport(r)
      setKbMetrics(metrics)
      setHistoryView(history)
      setBundlePreview(null)
      setBundleNote(null)
      setLoadError(null)
    } catch (e) {
      if (!isCurrent()) return
      setLoadError(toErrorMessage(e))
    } finally {
      if (mountedRef.current && projectGenRef.current === gen && refreshRequestIdRef.current === requestId) {
        setLoading(false)
      }
    }
  }, [projectPath])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const handleRecover = useCallback(
    async (itemId: string, actionId: string) => {
      const activeReport = report!
      const action = activeReport.items.find((i) => i.id === itemId)?.recoveries.find((a) => a.id === actionId)
      if (!action?.run || action.level === "forbidden") return
      if (recoveryInFlight.current) return
      const gen = projectGenRef.current
      const startedProject = normalizePath(useWikiStore.getState().project?.path ?? "")
      if (startedProject !== normalizePath(projectPath) || startedProject !== normalizePath(activeReport.projectPath)) return
      const isCurrent = () =>
        mountedRef.current &&
        projectGenRef.current === gen &&
        normalizePath(useWikiStore.getState().project?.path ?? "") === startedProject
      recoveryInFlight.current = true
      let didExecute = false
      try {
        if (action.level === "confirm") {
          const ok = await requestConfirm({
            title: t("diagnostics.confirmActionTitle"),
            message: t("diagnostics.confirmActionPrompt", { label: action.label }),
            variant: "destructive",
          })
          if (!ok || !isCurrent()) return
        }
        setRecovering(`${itemId}:${actionId}`)
        setRecoverNote(null)
        didExecute = true
        const res = await action.run()
        if (!isCurrent()) return
        setRecoverNote(
          res.ok
            ? t("components.novelFinal.diagnosticsCenter.recoverSuccess", { detail: res.detail })
            : t("components.novelFinal.diagnosticsCenter.recoverIncomplete", { detail: res.detail }),
        )
      } catch (e) {
        if (!isCurrent()) return
        setRecoverNote(t("components.novelFinal.diagnosticsCenter.recoverFailed", { error: toErrorMessage(e) }))
      } finally {
        recoveryInFlight.current = false
        if (mountedRef.current && projectGenRef.current === gen) setRecovering(null)
        if (didExecute && isCurrent()) {
          await refresh()
        }
      }
    },
    [report, projectPath, refresh, t],
  )

  const handlePreviewBundle = useCallback(async () => {
    const activeReport = report!
    const requestId = ++previewRequestIdRef.current
    const startedProject = normalizePath(projectPath)
    const isCurrent = () =>
      mountedRef.current &&
      previewRequestIdRef.current === requestId &&
      normalizePath(useWikiStore.getState().project?.path ?? "") === startedProject
    try {
      const st = await loadSessionStatusSafe(projectPath)
      if (!isCurrent()) return
      const preview = await createAuthorizedBundlePreview({
        projectPath,
        report: activeReport,
        sessionStatus: st,
        exportEntryCount: historyView.length,
        pendingTargetPath: t("components.novelFinal.diagnosticsCenter.bundlePendingTargetPath"),
      })
      if (!isCurrent()) return
      setBundlePreview(preview)
      setBundleNote(null)
    } catch (e) {
      if (!isCurrent()) return
      setBundleNote(t("components.novelFinal.diagnosticsCenter.bundlePreviewFailed", { error: toErrorMessage(e) }))
    }
  }, [report, projectPath, historyView.length, t])

  const handleExportBundle = useCallback(async () => {
    const activePreview = bundlePreview!
    if (bundleExportInFlight.current) return
    const startedProject = normalizePath(useWikiStore.getState().project?.path ?? "")
    if (startedProject !== normalizePath(report?.projectPath ?? "")) return
    const isSameProject = () =>
      mountedRef.current && normalizePath(useWikiStore.getState().project?.path ?? "") === startedProject
    bundleExportInFlight.current = true
    try {
      await saveProjectDiagnosticBundle({
        bundle: activePreview.bundle,
        isSameProject,
        t: (key, opts) => t(key, opts),
        onSaved: (out) => setBundlePreview((p) => (p ? { ...p, targetPath: out } : p)),
        onNote: setBundleNote,
      })
    } catch (e) {
      if (isSameProject()) {
        setBundleNote(t("components.novelFinal.diagnosticsCenter.bundleExportFailed", { error: toErrorMessage(e) }))
      }
    } finally {
      bundleExportInFlight.current = false
    }
  }, [bundlePreview, report, t])

  if (!projectPath || !report) {
    return (
      <DiagnosticsCenterStateGate
        hasProject={Boolean(projectPath)}
        loading={loading}
        loadError={loadError}
        noProjectText={t("components.novelFinal.diagnosticsCenter.noProject")}
        onRetry={() => void refresh()}
      />
    )
  }
  return (
    <DiagnosticsCenter
      report={report}
      historyView={historyView}
      bundlePreview={bundlePreview}
      loading={loading}
      recovering={recovering}
      recoverNote={recoverNote}
      bundleNote={bundleNote}
      recheckError={loadError}
      kbMetrics={kbMetrics}
      onRecheck={() => void refresh()}
      onRecover={(itemId, actionId) => void handleRecover(itemId, actionId)}
      onPreviewBundle={() => void handlePreviewBundle()}
      onExportBundle={() => void handleExportBundle()}
    />
  )
}

export default DiagnosticsCenterView
