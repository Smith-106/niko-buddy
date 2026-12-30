// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

"use client"

import { useState } from "react"
import { AlertTriangle, CheckCircle2, ChevronRight, Filter } from "lucide-react"
import { useTranslation } from "react-i18next"
import {
  diagnoseFirstEvidenceLoss,
  type ContextPack,
  type EvidenceLossStage,
  type FirstEvidenceLossReport,
  type FunnelMonotonicViolation,
  type RetrievalFunnelStageSnapshot,
} from "@/lib/novel/context"

export interface DerivedFunnelData {
  readonly stages: readonly RetrievalFunnelStageSnapshot[]
  readonly expectedIds: readonly string[]
}

export interface RetrievalFunnelCardProps {
  readonly stages: readonly RetrievalFunnelStageSnapshot[]
  readonly expectedEvidenceIds?: readonly string[]
  readonly title?: string
  readonly defaultExpanded?: boolean
}

const CONTEXT_SOURCE_KEYS = [
  "searchResults",
  "graphSearchResults",
  "relatedChapters",
  "references",
  "communitySummaries",
  "recentSummaries",
  "recentChapterContents",
] as const

const LOSS_STAGE_ORDER: readonly Exclude<EvidenceLossStage, "retained">[] = [
  "not_retrieved",
  "dedup",
  "filter",
  "rerank",
  "budget",
]

const LOSS_STAGE_KEYS: Record<EvidenceLossStage, string> = {
  not_retrieved: "novel.replay.funnel.stageNotRetrieved",
  dedup: "novel.replay.funnel.stageDedup",
  filter: "novel.replay.funnel.stageFilter",
  rerank: "novel.replay.funnel.stageRerank",
  budget: "novel.replay.funnel.stageBudget",
  retained: "novel.replay.funnel.stageRetained",
}

const MAX_PREVIEW_IDS = 6

function hasPackSourceContent(pack: ContextPack, key: (typeof CONTEXT_SOURCE_KEYS)[number]): boolean {
  const raw = (pack as unknown as Record<string, unknown>)[key]
  if (Array.isArray(raw)) {
    return raw.some((item) => typeof item === "string" && item.trim().length > 0)
  }
  if (typeof raw === "string") return raw.trim().length > 0
  return raw !== null && raw !== undefined && String(raw).trim().length > 0
}

function collectPackSkillSignals(
  pack: ContextPack,
  recallSet: Set<string>,
  filterSet: Set<string>,
  budgetSet: Set<string>,
  expectedSet: Set<string>,
): void {
  const skills = pack.runtimeDiagnostics?.runtimeSkills
  if (!skills) return

  for (const name of [...skills.loadedNames, ...skills.truncatedNames]) {
    const id = `skill:${name}`
    recallSet.add(id)
    filterSet.add(id)
    budgetSet.add(id)
    expectedSet.add(id)
  }
  for (const name of skills.droppedNames) {
    const id = `skill:${name}`
    recallSet.add(id)
    filterSet.add(id)
    expectedSet.add(id)
  }
  for (const name of skills.missingNames) {
    expectedSet.add(`skill:${name}`)
  }
}

function collectPackGapSignals(
  pack: ContextPack,
  recallSet: Set<string>,
  filterSet: Set<string>,
  expectedSet: Set<string>,
): void {
  for (const gap of pack.gaps ?? []) {
    const id = `gap:${gap.ref}`
    expectedSet.add(id)
    if (gap.type !== "truncated") continue
    recallSet.add(id)
    if (!/filter|trust|taint|pov|bitemporal/i.test(gap.reason)) {
      filterSet.add(id)
    }
  }
}

/**
 * 从 ContextPack 现有信号派生可观测三段检索漏斗（recall -> filter -> budget），
 * 严格满足单调子集约束（budget ⊆ filter ⊆ recall）；空包返回空阶段触发空态。
 */
export function deriveContextPackFunnelStages(
  pack: ContextPack | null | undefined,
): DerivedFunnelData {
  if (!pack) return { stages: [], expectedIds: [] }

  const recallSet = new Set<string>()
  const filterSet = new Set<string>()
  const budgetSet = new Set<string>()
  const expectedSet = new Set<string>()

  for (const key of CONTEXT_SOURCE_KEYS) {
    if (!hasPackSourceContent(pack, key)) continue
    const id = `source:${key}`
    recallSet.add(id)
    filterSet.add(id)
    budgetSet.add(id)
    expectedSet.add(id)
  }

  for (const entity of pack.activeEntities ?? []) {
    const rawId = (entity.entityId || entity.name || "").trim()
    if (!rawId) continue
    const id = `entity:${rawId}`
    recallSet.add(id)
    filterSet.add(id)
    budgetSet.add(id)
    expectedSet.add(id)
  }

  collectPackSkillSignals(pack, recallSet, filterSet, budgetSet, expectedSet)
  collectPackGapSignals(pack, recallSet, filterSet, expectedSet)

  if (recallSet.size === 0 && expectedSet.size === 0) {
    return { stages: [], expectedIds: [] }
  }

  const recallIds = [...recallSet]
  const filterIds = [...filterSet]
  const budgetIds = [...budgetSet]
  const stages: RetrievalFunnelStageSnapshot[] = [
    { stage: "recall", keptIds: recallIds, droppedCount: Math.max(0, expectedSet.size - recallIds.length) },
    { stage: "filter", keptIds: filterIds, droppedCount: Math.max(0, recallIds.length - filterIds.length) },
    { stage: "budget", keptIds: budgetIds, droppedCount: Math.max(0, filterIds.length - budgetIds.length) },
  ]
  return { stages, expectedIds: [...expectedSet] }
}

function findPrimaryLossStage(report: FirstEvidenceLossReport): Exclude<EvidenceLossStage, "retained"> | null {
  let bestStage: Exclude<EvidenceLossStage, "retained"> | null = null
  let bestCount = 0
  for (const stage of LOSS_STAGE_ORDER) {
    const count = report.byStage[stage]
    if (count > bestCount) {
      bestCount = count
      bestStage = stage
    }
  }
  return bestStage
}

function FunnelMonotonicViolationsBox({
  violations,
}: {
  readonly violations: readonly FunnelMonotonicViolation[]
}) {
  const { t } = useTranslation()
  return (
    <div
      role="alert"
      data-testid="retrieval-funnel-violations"
      className="rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-2 text-[0.6875rem] text-destructive"
    >
      <div className="font-medium">
        {t("novel.replay.funnel.monotonicViolationHeading")}
      </div>
      <ul className="mt-1 list-disc space-y-0.5 pl-4">
        {violations.map((v) => (
          <li key={`${v.previousStage}->${v.stage}`} className="break-words">
            {t("novel.replay.funnel.monotonicViolationItem", {
              prev: v.previousStage,
              stage: v.stage,
              ids: v.unexpectedIds.slice(0, MAX_PREVIEW_IDS).join(", "),
            })}
          </li>
        ))}
      </ul>
    </div>
  )
}

function FunnelLossCallout({ report }: { readonly report: FirstEvidenceLossReport }) {
  const { t } = useTranslation()
  const primaryStage = findPrimaryLossStage(report)

  if (!primaryStage) {
    return (
      <div
        data-testid="retrieval-funnel-loss-callout"
        className="flex items-center gap-1.5 rounded-md border border-success/35 bg-success/10 px-2.5 py-2 text-xs text-success-foreground"
      >
        <CheckCircle2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span>
          {t("novel.replay.funnel.allRetained", {
            total: report.totalGold,
          })}
        </span>
      </div>
    )
  }

  const primaryLabel = t(LOSS_STAGE_KEYS[primaryStage])
  const lostItems = report.items.filter((item) => item.stage !== "retained")
  const previewIds = lostItems.slice(0, MAX_PREVIEW_IDS).map((item) => item.goldId)

  return (
    <div
      data-testid="retrieval-funnel-loss-callout"
      className="space-y-1.5 rounded-md border border-warning/40 bg-warning/10 px-2.5 py-2 text-xs text-warning-foreground"
    >
      <div className="flex items-start gap-1.5 font-medium">
        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span>
          {t("novel.replay.funnel.primaryLossCallout", {
            stage: primaryLabel,
            lost: report.lostCount,
            total: report.totalGold,
          })}
        </span>
      </div>
      <div className="flex flex-wrap gap-1.5 text-[0.6875rem]">
        {LOSS_STAGE_ORDER.filter((stage) => report.byStage[stage] > 0).map((stage) => (
          <span
            key={stage}
            data-testid={`retrieval-funnel-loss-chip-${stage}`}
            className="rounded bg-background/70 px-1.5 py-0.5 tabular-nums"
          >
            {t(LOSS_STAGE_KEYS[stage])}: {report.byStage[stage]}
          </span>
        ))}
      </div>
      <p className="break-words text-[0.6875rem] text-muted-foreground">
        {t("novel.replay.funnel.lostIdsPreview", {
          ids: previewIds.join(", "),
        })}
        {lostItems.length > MAX_PREVIEW_IDS ? ` (+${lostItems.length - MAX_PREVIEW_IDS})` : ""}
      </p>
    </div>
  )
}

function RetrievalFunnelStageBars({
  stages,
  baselineCount,
}: {
  readonly stages: readonly RetrievalFunnelStageSnapshot[]
  readonly baselineCount: number
}) {
  const { t } = useTranslation()
  return (
    <div className="space-y-1.5">
      {stages.map((st, idx) => {
        const pct = Math.min(100, Math.round((st.keptIds.length / baselineCount) * 100))
        return (
          <div key={`${st.stage}-${idx}`} data-testid={`retrieval-funnel-stage-${idx}`} className="space-y-1">
            <div className="flex items-center justify-between gap-2 text-[0.6875rem]">
              <span className="font-medium text-foreground">{st.stage}</span>
              <span className="tabular-nums text-muted-foreground">
                {t("novel.replay.funnel.stageCounts", {
                  kept: st.keptIds.length,
                  dropped: st.droppedCount,
                  pct,
                })}
              </span>
            </div>
            <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
              <div
                className="h-full rounded-full bg-primary/80 transition-all"
                style={{ width: `${pct}%` }}
              />
            </div>
          </div>
        )
      })}
    </div>
  )
}

export function RetrievalFunnelCard({
  stages,
  expectedEvidenceIds,
  title,
  defaultExpanded = false,
}: RetrievalFunnelCardProps) {
  const { t } = useTranslation()
  const [expanded, setExpanded] = useState(defaultExpanded)
  const resolvedTitle = title ?? t("novel.replay.funnel.title")

  if (stages.length === 0) {
    return (
      <details
        open={expanded}
        data-testid="retrieval-funnel-card"
        className="group rounded-lg border border-border/60 bg-muted/20 text-xs"
      >
        <summary
          data-testid="retrieval-funnel-toggle"
          aria-expanded={expanded}
          onClick={(e) => {
            e.preventDefault()
            setExpanded((prev) => !prev)
          }}
          className="flex cursor-pointer list-none items-center justify-between gap-2 rounded-lg p-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden"
        >
          <span className="flex items-center gap-1.5 font-semibold text-muted-foreground">
            <ChevronRight
              className={`h-3.5 w-3.5 shrink-0 transition-transform motion-reduce:transition-none ${expanded ? "rotate-90" : ""}`}
              aria-hidden="true"
            />
            <Filter className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
            <span>{resolvedTitle}</span>
          </span>
          <span className="rounded-full bg-muted px-2 py-0.5 text-[0.6875rem] font-medium text-muted-foreground">
            {t("novel.replay.funnel.emptyBadge")}
          </span>
        </summary>
        <div data-testid="retrieval-funnel-body" className="border-t border-border/50 px-3 pb-3 pt-2">
          <p data-testid="retrieval-funnel-empty" className="text-muted-foreground">
            {t("novel.replay.funnel.empty")}
          </p>
        </div>
      </details>
    )
  }

  const effectiveExpectedIds = expectedEvidenceIds && expectedEvidenceIds.length > 0
    ? expectedEvidenceIds
    : stages[0]!.keptIds
  const report = diagnoseFirstEvidenceLoss(effectiveExpectedIds, stages)
  const baselineCount = Math.max(
    1,
    effectiveExpectedIds.length,
    ...stages.map((st) => st.keptIds.length),
  )

  return (
    <details
      open={expanded}
      data-testid="retrieval-funnel-card"
      className="group rounded-lg border border-border/60 bg-muted/20 text-xs"
    >
      <summary
        data-testid="retrieval-funnel-toggle"
        aria-expanded={expanded}
        onClick={(e) => {
          e.preventDefault()
          setExpanded((prev) => !prev)
        }}
        className="flex cursor-pointer list-none flex-wrap items-center justify-between gap-2 rounded-lg p-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden"
      >
        <div className="flex items-center gap-1.5 font-semibold text-foreground">
          <ChevronRight
            className={`h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none ${expanded ? "rotate-90" : ""}`}
            aria-hidden="true"
          />
          <Filter className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
          <span>{resolvedTitle}</span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="rounded-full bg-muted px-2 py-0.5 text-[0.6875rem] tabular-nums text-muted-foreground">
            {t("novel.replay.funnel.stageSummary", { count: stages.length })}
          </span>
          <span
            data-testid="retrieval-funnel-monotonic-badge"
            className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[0.6875rem] font-medium ${
              report.monotonicValid
                ? "bg-success/15 text-success-foreground"
                : "bg-destructive/15 text-destructive"
            }`}
          >
            {report.monotonicValid ? (
              <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
            ) : (
              <AlertTriangle className="h-3 w-3" aria-hidden="true" />
            )}
            {report.monotonicValid
              ? t("novel.replay.funnel.monotonicPass")
              : t("novel.replay.funnel.monotonicFail", {
                  count: report.monotonicViolations.length,
                })}
          </span>
        </div>
      </summary>

      <div data-testid="retrieval-funnel-body" className="space-y-2.5 border-t border-border/50 px-3 pb-3 pt-2.5">
        <RetrievalFunnelStageBars stages={stages} baselineCount={baselineCount} />
        {!report.monotonicValid ? (
          <FunnelMonotonicViolationsBox violations={report.monotonicViolations} />
        ) : null}
        {report.totalGold > 0 ? <FunnelLossCallout report={report} /> : null}
      </div>
    </details>
  )
}
