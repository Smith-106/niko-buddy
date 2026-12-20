// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * revision-impact-panels.tsx — 改稿影响推演看板子面板组件（零硬编码 CJK）。
 */

import { useTranslation } from "react-i18next"
import {
  AlertTriangle,
  Backpack,
  CheckCircle2,
  ClipboardCheck,
  Copy,
  ExternalLink,
  GitFork,
  ListTree,
  ScrollText,
  Sparkles,
} from "lucide-react"
import { EditorialEmptyState } from "@/components/ui/editorial-empty-state"
import type { RawCanonEdge } from "@/lib/novel/canon"
import type { ResourceEntry } from "@/lib/novel/memory"
import type { EditRiskLevel } from "@/lib/novel/review"
import type {
  RevisionImpactReport,
  RippleChapterItem,
  RippleChapterSignalKind,
} from "./revision-impact-model"

const RISK_STYLE: Record<EditRiskLevel, string> = {
  high: "border-destructive/40 bg-destructive/10 text-destructive",
  medium: "border-warning/45 bg-warning/15 text-warning-foreground",
  low: "border-success/40 bg-success/10 text-success-foreground",
}

const SIGNAL_LABEL_KEYS: Record<RippleChapterSignalKind, string> = {
  prose: "visualStudio.revisionImpact.signalProse",
  outline: "visualStudio.revisionImpact.signalOutline",
  foreshadowing: "visualStudio.revisionImpact.signalForeshadowing",
  subplot: "visualStudio.revisionImpact.signalSubplot",
  resource: "visualStudio.revisionImpact.signalResource",
}

export function RevisionImpactKpiBar({
  report,
  reviewedCount,
}: {
  readonly report: RevisionImpactReport
  readonly reviewedCount: number
}) {
  const { t } = useTranslation()
  const riskKey = `visualStudio.revisionImpact.risk_${report.riskLevel}`
  return (
    <div
      data-testid="revision-impact-kpis"
      className="grid grid-cols-2 gap-2.5 @[640px]/studio:grid-cols-3 @[1120px]/studio:grid-cols-5"
    >
      <div className={`rounded-xl border px-3 py-2.5 ${RISK_STYLE[report.riskLevel]}`}>
        <span className="text-[11px] opacity-85">{t("visualStudio.revisionImpact.kpiRisk")}</span>
        <p className="mt-0.5 flex items-center gap-1.5 text-base font-semibold">
          <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{t(riskKey)}</span>
        </p>
      </div>
      <div className="editorial-paper-sheet px-3 py-2.5">
        <span className="text-[11px] text-muted-foreground">
          {t("visualStudio.revisionImpact.kpiChapters")}
        </span>
        <p className="mt-0.5 text-lg font-semibold tabular-nums text-foreground">
          {report.rippleChapters.length}
          <span className="ml-1 text-xs font-normal text-muted-foreground">
            /{report.totalChaptersAfterSource}
          </span>
        </p>
      </div>
      <div className="editorial-paper-sheet px-3 py-2.5">
        <span className="text-[11px] text-muted-foreground">
          {t("visualStudio.revisionImpact.kpiThreads")}
        </span>
        <p className="mt-0.5 text-lg font-semibold tabular-nums text-foreground">
          {report.impactedForeshadows.length + report.impactedSubplots.length}
        </p>
      </div>
      <div className="editorial-paper-sheet px-3 py-2.5">
        <span className="text-[11px] text-muted-foreground">
          {t("visualStudio.revisionImpact.kpiCanon")}
        </span>
        <p className="mt-0.5 text-lg font-semibold tabular-nums text-foreground">
          {report.impact.affectedEdges.length + report.impactedResources.length}
        </p>
      </div>
      <div className="editorial-paper-sheet px-3 py-2.5">
        <span className="text-[11px] text-muted-foreground">
          {t("visualStudio.revisionImpact.kpiReviewed")}
        </span>
        <p className="mt-0.5 text-lg font-semibold tabular-nums text-primary">
          {reviewedCount}
          <span className="ml-1 text-xs font-normal text-muted-foreground">
            /{report.rippleChapters.length}
          </span>
        </p>
      </div>
    </div>
  )
}

export function RippleChaptersPanel({
  chapters,
  reviewedChapters,
  onToggleReviewed,
  onOpenChapter,
}: {
  readonly chapters: readonly RippleChapterItem[]
  readonly reviewedChapters: ReadonlySet<number>
  readonly onToggleReviewed: (chapterNumber: number) => void
  readonly onOpenChapter: (chapterNumber: number) => void
}) {
  const { t } = useTranslation()

  if (chapters.length === 0) {
    return (
      <div className="editorial-paper-sheet flex min-h-[320px] flex-1 flex-col">
        <EditorialEmptyState
          testId="revision-impact-chapters-empty"
          surface="plain"
          className="flex-1"
          icon={<CheckCircle2 className="h-5 w-5 text-success-foreground" />}
          title={t("visualStudio.revisionImpact.noDownstreamImpact")}
          description={t("visualStudio.revisionImpact.noDownstreamImpactHint")}
        />
      </div>
    )
  }

  return (
    <div
      data-testid="revision-impact-chapters-list"
      className="grid grid-cols-1 gap-3 @[1280px]/studio:grid-cols-2"
    >
      {chapters.map((item) => {
        const checked = reviewedChapters.has(item.chapterNumber)
        return (
          <article
            key={item.chapterNumber}
            data-testid={`ripple-chapter-card-${item.chapterNumber}`}
            className={`editorial-paper-sheet flex flex-col gap-2.5 p-3.5 transition-opacity ${
              checked ? "opacity-65" : ""
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2.5">
                <button
                  type="button"
                  role="checkbox"
                  aria-checked={checked}
                  data-testid={`ripple-chapter-check-${item.chapterNumber}`}
                  onClick={() => onToggleReviewed(item.chapterNumber)}
                  className={`flex h-5 w-5 shrink-0 items-center justify-center rounded border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                    checked
                      ? "border-primary bg-primary text-primary-foreground"
                      : "border-border bg-background hover:border-primary/60"
                  }`}
                  aria-label={t("visualStudio.revisionImpact.markReviewedAria", {
                    num: item.chapterNumber,
                  })}
                >
                  {checked ? <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" /> : null}
                </button>
                <span className="rounded-md bg-secondary px-2 py-0.5 text-xs font-semibold tabular-nums text-foreground">
                  {t("visualStudio.revisionImpact.chapterBadge", { num: item.chapterNumber })}
                </span>
                <h3 className="truncate text-sm font-semibold text-foreground">{item.title}</h3>
                <span
                  className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${RISK_STYLE[item.riskLevel]}`}
                >
                  {t(`visualStudio.revisionImpact.risk_${item.riskLevel}`)}
                </span>
              </div>
              <button
                type="button"
                data-testid={`ripple-chapter-open-${item.chapterNumber}`}
                onClick={() => onOpenChapter(item.chapterNumber)}
                className="inline-flex items-center gap-1 rounded-full border border-border bg-card px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <ExternalLink className="h-3 w-3" aria-hidden="true" />
                <span>{t("visualStudio.revisionImpact.openChapter")}</span>
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              {item.signalKinds.map((kind) => (
                <span
                  key={kind}
                  className="rounded-full bg-primary/10 px-2 py-0.5 text-[11px] font-medium text-primary"
                >
                  {t(SIGNAL_LABEL_KEYS[kind])}
                </span>
              ))}
              {item.affectedEntities.map((entity) => (
                <span
                  key={entity}
                  className="rounded-md border border-border/75 bg-background px-2 py-0.5 text-[11px] text-foreground"
                >
                  {entity}
                </span>
              ))}
            </div>
          </article>
        )
      })}
    </div>
  )
}

export function RippleThreadsPanel({
  report,
  onOpenForeshadowing,
  onOpenStorylines,
}: {
  readonly report: RevisionImpactReport
  readonly onOpenForeshadowing: () => void
  readonly onOpenStorylines: () => void
}) {
  const { t } = useTranslation()
  return (
    <div data-testid="revision-impact-threads-panel" className="grid flex-1 grid-cols-1 gap-3 @[1280px]/studio:grid-cols-2">
      <section className="editorial-paper-sheet flex min-w-0 flex-col gap-2.5 p-4">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-sm font-semibold text-foreground">
            <GitFork className="h-4 w-4 text-primary" aria-hidden="true" />
            <span>
              {t("visualStudio.revisionImpact.foreshadowsHeading", {
                count: report.impactedForeshadows.length,
              })}
            </span>
          </div>
          <button
            type="button"
            onClick={onOpenForeshadowing}
            className="text-xs font-medium text-primary hover:underline"
          >
            {t("visualStudio.revisionImpact.openForeshadowingStudio")}
          </button>
        </div>
        {report.impactedForeshadows.length === 0 ? (
          <EditorialEmptyState
            surface="plain"
            className="min-h-[180px] flex-1 p-4 sm:p-4"
            description={t("visualStudio.revisionImpact.noForeshadows")}
          />
        ) : (
          <ul className="flex flex-col gap-2">
            {report.impactedForeshadows.map((f) => (
              <li
                key={f.id}
                className="rounded-lg border border-border/75 bg-background/70 p-2.5 text-xs"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-foreground">{f.name}</span>
                  <span className="rounded bg-secondary px-1.5 py-0.5 text-[10px] text-muted-foreground">
                    Ch.{f.plantedChapter}
                    {f.resolvedChapter ? ` -> Ch.${f.resolvedChapter}` : ""}
                  </span>
                </div>
                {f.description ? (
                  <p className="mt-1 line-clamp-2 text-muted-foreground">{f.description}</p>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="editorial-paper-sheet flex min-w-0 flex-col gap-2.5 p-4">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-sm font-semibold text-foreground">
            <Sparkles className="h-4 w-4 text-primary" aria-hidden="true" />
            <span>
              {t("visualStudio.revisionImpact.subplotsHeading", {
                count: report.impactedSubplots.length,
              })}
            </span>
          </div>
          <button
            type="button"
            onClick={onOpenStorylines}
            className="text-xs font-medium text-primary hover:underline"
          >
            {t("visualStudio.revisionImpact.openStorylineStudio")}
          </button>
        </div>
        {report.impactedSubplots.length === 0 ? (
          <EditorialEmptyState
            surface="plain"
            className="min-h-[180px] flex-1 p-4 sm:p-4"
            description={t("visualStudio.revisionImpact.noSubplots")}
          />
        ) : (
          <ul className="flex flex-col gap-2">
            {report.impactedSubplots.map((s) => (
              <li
                key={s.id}
                className="rounded-lg border border-border/75 bg-background/70 p-2.5 text-xs"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-foreground">{s.title}</span>
                  <span className="rounded bg-secondary px-1.5 py-0.5 text-[10px] text-muted-foreground">
                    {t(`visualStudio.storyline.status_${s.status}`, { defaultValue: s.status })}
                  </span>
                </div>
                {s.summary ? (
                  <p className="mt-1 line-clamp-2 text-muted-foreground">{s.summary}</p>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  )
}

export function RippleCanonPanel({
  edges,
  resources,
  onOpenCanon,
  onOpenStateLedger,
}: {
  readonly edges: readonly RawCanonEdge[]
  readonly resources: readonly ResourceEntry[]
  readonly onOpenCanon: () => void
  readonly onOpenStateLedger: () => void
}) {
  const { t } = useTranslation()
  return (
    <div data-testid="revision-impact-canon-panel" className="grid flex-1 grid-cols-1 gap-3 @[1280px]/studio:grid-cols-2">
      <section className="editorial-paper-sheet flex min-w-0 flex-col gap-2.5 p-4">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-sm font-semibold text-foreground">
            <ScrollText className="h-4 w-4 text-primary" aria-hidden="true" />
            <span>{t("visualStudio.revisionImpact.canonEdgesHeading", { count: edges.length })}</span>
          </div>
          <button
            type="button"
            onClick={onOpenCanon}
            className="text-xs font-medium text-primary hover:underline"
          >
            {t("visualStudio.revisionImpact.openCanonEditor")}
          </button>
        </div>
        {edges.length === 0 ? (
          <EditorialEmptyState
            surface="plain"
            className="min-h-[180px] flex-1 p-4 sm:p-4"
            description={t("visualStudio.revisionImpact.noCanonEdges")}
          />
        ) : (
          <ul className="flex flex-col gap-2">
            {edges.map((edge) => (
              <li
                key={edge.id}
                className="rounded-lg border border-border/75 bg-background/70 p-2.5 text-xs"
              >
                <span className="font-semibold text-foreground">{edge.source_id}</span>
                <span className="mx-1.5 rounded bg-primary/10 px-1.5 py-0.5 text-[10px] text-primary">
                  {edge.predicate}
                </span>
                <span className="font-semibold text-foreground">{edge.target_id}</span>
                <span className="ml-2 text-[10px] text-muted-foreground">
                  {t(`visualStudio.revisionImpact.edgeKind_${edge.edge_kind}`, {
                    defaultValue: edge.edge_kind,
                  })}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="editorial-paper-sheet flex min-w-0 flex-col gap-2.5 p-4">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-sm font-semibold text-foreground">
            <Backpack className="h-4 w-4 text-primary" aria-hidden="true" />
            <span>
              {t("visualStudio.revisionImpact.resourcesHeading", { count: resources.length })}
            </span>
          </div>
          <button
            type="button"
            onClick={onOpenStateLedger}
            className="text-xs font-medium text-primary hover:underline"
          >
            {t("visualStudio.revisionImpact.openStateLedger")}
          </button>
        </div>
        {resources.length === 0 ? (
          <EditorialEmptyState
            surface="plain"
            className="min-h-[180px] flex-1 p-4 sm:p-4"
            description={t("visualStudio.revisionImpact.noResources")}
          />
        ) : (
          <ul className="flex flex-col gap-2">
            {resources.map((res, idx) => (
              <li
                key={`${res.item}-${res.currentHolder}-${res.acquiredChapter}-${idx}`}
                className="rounded-lg border border-border/75 bg-background/70 p-2.5 text-xs"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-foreground">{res.item}</span>
                  <span className="text-[11px] text-muted-foreground">
                    {res.currentHolder || "-"}
                    {res.currentBalance !== undefined ? ` · ${res.currentBalance}${res.unit ?? ""}` : ""}
                  </span>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  )
}

export function BoundedReplanDraftPanel({
  report,
  maxChapters,
  copied,
  onMaxChaptersChange,
  onCopyChecklist,
  onOpenSceneBeats,
  onOpenFollowUp,
  onOpenChapter,
}: {
  readonly report: RevisionImpactReport
  readonly maxChapters: number
  readonly copied: boolean
  readonly onMaxChaptersChange: (n: number) => void
  readonly onCopyChecklist: () => void
  readonly onOpenSceneBeats: () => void
  readonly onOpenFollowUp: () => void
  readonly onOpenChapter: (chapterNumber: number) => void
}) {
  const { t } = useTranslation()
  const { replanDraft } = report
  return (
    <section
      data-testid="revision-impact-replan-panel"
      className="editorial-paper-sheet flex flex-1 flex-col gap-3 p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/70 pb-3">
        <div className="space-y-0.5">
          <div className="flex items-center gap-2">
            <span className="rounded-full border border-info/45 bg-info/15 px-2 py-0.5 text-[10px] font-semibold text-info-foreground">
              {t("visualStudio.revisionImpact.draftOnlyBadge")}
            </span>
            <h3 className="text-sm font-semibold text-foreground">
              {t("visualStudio.revisionImpact.replanHeading", {
                bounded: replanDraft.boundedCount,
                total: replanDraft.totalStaleChapters,
              })}
            </h3>
          </div>
          <p className="text-xs text-muted-foreground">
            {t("visualStudio.revisionImpact.draftOnlyNotice")}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <span>{t("visualStudio.revisionImpact.replanBoundLabel")}</span>
            <select
              data-testid="revision-impact-max-replan"
              value={maxChapters}
              onChange={(e) => onMaxChaptersChange(Number(e.target.value))}
              className="rounded-md border border-border bg-background px-2 py-1 text-xs text-foreground"
            >
              {[3, 5, 10, 20].map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            data-testid="revision-impact-copy-checklist"
            disabled={replanDraft.items.length === 0}
            onClick={onCopyChecklist}
            className="inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-3 py-1 text-xs font-medium text-foreground transition-colors hover:bg-accent disabled:opacity-50"
          >
            {copied ? (
              <ClipboardCheck className="h-3.5 w-3.5 text-success-foreground" aria-hidden="true" />
            ) : (
              <Copy className="h-3.5 w-3.5" aria-hidden="true" />
            )}
            <span>
              {copied
                ? t("visualStudio.revisionImpact.copiedChecklist")
                : t("visualStudio.revisionImpact.copyChecklist")}
            </span>
          </button>
          <button
            type="button"
            onClick={onOpenSceneBeats}
            className="inline-flex items-center gap-1 rounded-full border border-border bg-card px-2.5 py-1 text-xs font-medium text-foreground hover:bg-accent"
          >
            <ListTree className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{t("visualStudio.revisionImpact.openSceneBeats")}</span>
          </button>
          <button
            type="button"
            onClick={onOpenFollowUp}
            className="inline-flex items-center gap-1 rounded-full border border-border bg-card px-2.5 py-1 text-xs font-medium text-foreground hover:bg-accent"
          >
            <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{t("visualStudio.revisionImpact.openFollowUp")}</span>
          </button>
        </div>
      </div>

      {replanDraft.items.length === 0 ? (
        <EditorialEmptyState surface="plain" className="min-h-[200px] flex-1 p-4 sm:p-4" description={t("visualStudio.revisionImpact.noReplanNeeded")} />
      ) : (
        <ul className="flex flex-col gap-2.5">
          {replanDraft.items.map((item) => (
            <li
              key={item.chapterNumber}
              data-testid={`replan-draft-item-${item.chapterNumber}`}
              className="rounded-lg border border-border/75 bg-background/70 p-3"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="rounded bg-secondary px-2 py-0.5 text-xs font-semibold tabular-nums text-foreground">
                    Ch.{item.chapterNumber}
                  </span>
                  <span className="text-xs font-semibold text-foreground">{item.title}</span>
                  <span className="rounded-full bg-primary/10 px-2 py-0.5 text-[10px] font-medium text-primary">
                    {item.action === "replan_outline"
                      ? t("visualStudio.revisionImpact.actionReplanOutline")
                      : t("visualStudio.revisionImpact.actionRecheckContinuity")}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => onOpenChapter(item.chapterNumber)}
                  className="text-xs font-medium text-primary hover:underline"
                >
                  {t("visualStudio.revisionImpact.openChapter")}
                </button>
              </div>
              <div className="mt-2 flex flex-wrap gap-1">
                {item.affectedEntities.map((entity) => (
                  <span
                    key={entity}
                    className="rounded border border-border/70 bg-card px-1.5 py-0.5 text-[11px] text-foreground"
                  >
                    {entity}
                  </span>
                ))}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
