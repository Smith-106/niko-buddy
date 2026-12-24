// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

"use client"

import { AlertTriangle, CheckCircle2, Filter } from "lucide-react"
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

const LOSS_STAGE_META: Record<EvidenceLossStage, { key: string; defaultLabel: string }> = {
  not_retrieved: { key: "novel.replay.funnel.stageNotRetrieved", defaultLabel: "召回未命中" },
  dedup: { key: "novel.replay.funnel.stageDedup", defaultLabel: "去重阶段" },
  filter: { key: "novel.replay.funnel.stageFilter", defaultLabel: "过滤阶段" },
  rerank: { key: "novel.replay.funnel.stageRerank", defaultLabel: "重排阶段" },
  budget: { key: "novel.replay.funnel.stageBudget", defaultLabel: "预算裁剪" },
  retained: { key: "novel.replay.funnel.stageRetained", defaultLabel: "完整保留" },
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
      className="rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-2 text-[11px] text-destructive"
    >
      <div className="font-medium">
        {t("novel.replay.funnel.monotonicViolationHeading", {
          defaultValue: "检测到漏斗单调性异常（后续阶段凭空出现上游不存在的证据）：",
        })}
      </div>
      <ul className="mt-1 list-disc space-y-0.5 pl-4">
        {violations.map((v) => (
          <li key={`${v.previousStage}->${v.stage}`} className="break-words">
            {t("novel.replay.funnel.monotonicViolationItem", {
              defaultValue: "{{prev}} → {{stage}} 新增未召回 ID：{{ids}}",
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
            defaultValue: "全部 {{total}} 条预期证据均完整留存至最终上下文。",
            total: report.totalGold,
          })}
        </span>
      </div>
    )
  }

  const primaryMeta = LOSS_STAGE_META[primaryStage]
  const primaryLabel = t(primaryMeta.key, { defaultValue: primaryMeta.defaultLabel })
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
            defaultValue: "首失主因：{{stage}}（共流失 {{lost}}/{{total}} 条预期证据）",
            stage: primaryLabel,
            lost: report.lostCount,
            total: report.totalGold,
          })}
        </span>
      </div>
      <div className="flex flex-wrap gap-1.5 text-[11px]">
        {LOSS_STAGE_ORDER.filter((stage) => report.byStage[stage] > 0).map((stage) => {
          const meta = LOSS_STAGE_META[stage]
          return (
            <span
              key={stage}
              data-testid={`retrieval-funnel-loss-chip-${stage}`}
              className="rounded bg-background/70 px-1.5 py-0.5 tabular-nums"
            >
              {t(meta.key, { defaultValue: meta.defaultLabel })}: {report.byStage[stage]}
            </span>
          )
        })}
      </div>
      <p className="break-words text-[11px] text-muted-foreground">
        {t("novel.replay.funnel.lostIdsPreview", {
          defaultValue: "受影响证据：{{ids}}",
          ids: previewIds.join(", "),
        })}
        {lostItems.length > MAX_PREVIEW_IDS ? ` (+${lostItems.length - MAX_PREVIEW_IDS})` : ""}
      </p>
    </div>
  )
}

export function RetrievalFunnelCard({
  stages,
  expectedEvidenceIds,
  title,
}: RetrievalFunnelCardProps) {
  const { t } = useTranslation()
  const resolvedTitle = title ?? t("novel.replay.funnel.title", { defaultValue: "检索漏斗与证据流失诊断" })

  if (stages.length === 0) {
    return (
      <div
        data-testid="retrieval-funnel-card"
        className="space-y-2 rounded-lg border border-border/60 bg-muted/20 p-3 text-xs"
      >
        <div className="flex items-center gap-1.5 font-semibold text-muted-foreground">
          <Filter className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
          <span>{resolvedTitle}</span>
        </div>
        <p data-testid="retrieval-funnel-empty" className="text-muted-foreground">
          {t("novel.replay.funnel.empty", { defaultValue: "当前上下文包暂无可分析的检索漏斗阶段记录。" })}
        </p>
      </div>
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
    <div
      data-testid="retrieval-funnel-card"
      className="space-y-2.5 rounded-lg border border-border/60 bg-muted/20 p-3 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 font-semibold text-foreground">
          <Filter className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
          <span>{resolvedTitle}</span>
        </div>
        <span
          data-testid="retrieval-funnel-monotonic-badge"
          className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ${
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
            ? t("novel.replay.funnel.monotonicPass", { defaultValue: "漏斗单调性健康" })
            : t("novel.replay.funnel.monotonicFail", {
                defaultValue: "发现 {{count}} 处单调性异常",
                count: report.monotonicViolations.length,
              })}
        </span>
      </div>

      <div className="space-y-1.5">
        {stages.map((st, idx) => {
          const pct = Math.min(100, Math.round((st.keptIds.length / baselineCount) * 100))
          return (
            <div key={`${st.stage}-${idx}`} data-testid={`retrieval-funnel-stage-${idx}`} className="space-y-1">
              <div className="flex items-center justify-between gap-2 text-[11px]">
                <span className="font-medium text-foreground">{st.stage}</span>
                <span className="tabular-nums text-muted-foreground">
                  {t("novel.replay.funnel.stageCounts", {
                    defaultValue: "保留 {{kept}} · 折损 {{dropped}} ({{pct}}%)",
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

      {!report.monotonicValid ? (
        <FunnelMonotonicViolationsBox violations={report.monotonicViolations} />
      ) : null}

      {report.totalGold > 0 ? <FunnelLossCallout report={report} /> : null}
    </div>
  )
}
