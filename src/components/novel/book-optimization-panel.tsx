// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 整书质量门优化主工作台（审查中心子视图，Paper Ink Studio 书卷二栏布局）。
 *
 * 同时承接：
 * 1. 导入旧书后的全书质量抛光与一致性修复；
 * 2. 现有连载按自定义质量门门槛逐章返修。
 * 严格 Draft-first：所有优化结果先落草稿区，经作者对照 Diff 确认后才回填正式正文并按章序同步记忆。
 */

import { useCallback, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { BookOpenCheck, Loader2, Play, RotateCcw, ScanSearch, ShieldCheck, Square } from "lucide-react"
import { Button } from "@/components/ui/button"
import { EditorialRailCard, EditorialStudioShell } from "@/components/ui/editorial-studio-shell"
import { useStudioTabs } from "@/components/ui/studio-tabs"
import {
  BookOptimizationDraftList,
  type BookOptimizationStageFilter,
} from "./book-optimization-draft-list"
import { BookOptimizationPolicyCard } from "./book-optimization-policy-card"
import { BookQualityCharts } from "./book-quality-charts"
import { useBookOptimization, type UseBookOptimizationResult } from "./use-book-optimization"

const STAGE_FILTER_IDS: readonly BookOptimizationStageFilter[] = [
  "all",
  "policy",
  "ready",
  "manual",
  "conflicts",
]

function BookOptimizationActionRail({
  model,
  busy,
}: {
  model: UseBookOptimizationResult
  busy: boolean
}) {
  const { t } = useTranslation()
  const activePresetLabel =
    model.policy.preset === "legacy_polish"
      ? t("reviewCenter.bookOptimization.presetLegacyTitle")
      : t("reviewCenter.bookOptimization.presetSerialTitle")

  return (
    <>
      <EditorialRailCard
        testId="book-opt-action-rail"
        title={activePresetLabel}
        icon={<BookOpenCheck className="h-4 w-4" />}
        description={t("reviewCenter.bookOptimization.draftFirstNotice")}
      >
        <div className="flex flex-col gap-2">
          {model.busyAction === "run" ? (
            <Button
              type="button"
              size="sm"
              variant="destructive"
              className="w-full rounded-full"
              onClick={model.handleAbortBatch}
            >
              <Square className="mr-1.5 h-3.5 w-3.5" />
              {t("reviewCenter.bookOptimization.abortBatch")}
            </Button>
          ) : model.hasResumableBatch ? (
            <>
              <Button
                type="button"
                size="sm"
                disabled={busy}
                className="w-full rounded-full"
                data-testid="book-opt-resume-btn"
                onClick={() => void model.handleStartBatch(false)}
              >
                <Play className="mr-1.5 h-3.5 w-3.5" />
                {t("reviewCenter.bookOptimization.resumeBatch", { count: model.remainingCount })}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                disabled={busy}
                className="w-full rounded-full"
                onClick={() => void model.handleStartBatch(true)}
              >
                <RotateCcw className="mr-1.5 h-3.5 w-3.5" />
                {t("reviewCenter.bookOptimization.startFresh")}
              </Button>
            </>
          ) : (
            <Button
              type="button"
              size="sm"
              disabled={busy}
              className="w-full rounded-full"
              data-testid="book-opt-start-btn"
              onClick={() => void model.handleStartBatch(true)}
            >
              <Play className="mr-1.5 h-3.5 w-3.5" />
              {t("reviewCenter.bookOptimization.startBatch")}
            </Button>
          )}

          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busy}
            className="w-full rounded-full"
            data-testid="book-opt-preflight-btn"
            onClick={() => void model.handlePreflight()}
          >
            {model.busyAction === "preflight" ? (
              <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
            ) : (
              <ScanSearch className="mr-1.5 h-3.5 w-3.5" />
            )}
            {t("reviewCenter.bookOptimization.runPreflight")}
          </Button>
        </div>

        {model.progress && model.busyAction === "run" && (
          <div className="space-y-1.5 border-t border-border/65 pt-3" role="status" aria-live="polite">
            <div className="flex items-center justify-between text-xs tabular-nums text-muted-foreground">
              <span className="truncate">
                {model.progress.current?.message
                  ?? t("reviewCenter.bookOptimization.progressLabel", {
                    done: model.progress.done,
                    total: model.progress.total,
                  })}
              </span>
              <span className="shrink-0">{model.progress.done}/{model.progress.total}</span>
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-secondary">
              <div
                className="h-full bg-primary transition-all"
                style={{
                  width: `${model.progress.total > 0 ? Math.min(100, Math.round((model.progress.done / model.progress.total) * 100)) : 0}%`,
                }}
              />
            </div>
          </div>
        )}

        {model.statusMessage ? (
          <p role="status" aria-atomic="true" className="border-t border-border/65 pt-2.5 text-xs text-muted-foreground">
            {model.statusMessage}
          </p>
        ) : null}
        {model.errorMessage ? (
          <p role="alert" className="text-xs text-destructive">
            {model.errorMessage}
          </p>
        ) : null}
      </EditorialRailCard>

      <EditorialRailCard
        title={t("reviewCenter.bookOptimization.policyTitle")}
        icon={<ShieldCheck className="h-4 w-4 text-primary" />}
      >
        <dl className="divide-y divide-border/60 text-xs">
          <div className="flex items-center justify-between py-1.5">
            <dt className="text-muted-foreground">{t("reviewCenter.bookOptimization.budgetCap")}</dt>
            <dd className="font-medium tabular-nums text-foreground">{model.policy.maxChaptersPerRun}</dd>
          </div>
          <div className="flex items-center justify-between py-1.5">
            <dt className="text-muted-foreground">{t("reviewCenter.bookOptimization.maxRetries")}</dt>
            <dd className="font-medium tabular-nums text-foreground">{model.policy.maxRetriesPerChapter}</dd>
          </div>
          <div className="flex items-center justify-between py-1.5">
            <dt className="text-muted-foreground">{t("reviewCenter.bookOptimization.targetMedian")}</dt>
            <dd className="font-medium tabular-nums text-foreground">
              {model.policy.p2.enabled ? model.policy.p2.targetMedianScore.toFixed(1) : "—"}
            </dd>
          </div>
        </dl>
      </EditorialRailCard>
    </>
  )
}

export function BookOptimizationPanel() {
  const { t } = useTranslation()
  const model = useBookOptimization()
  const busy = model.busyAction !== null
  const [stage, setStage] = useState<BookOptimizationStageFilter>("all")
  const stageTabs = useStudioTabs({
    ids: STAGE_FILTER_IDS,
    activeId: stage,
    onSelect: setStage,
  })
  const {
    drafts,
    setPreviewDraft,
    handleAcceptChapters: acceptChapters,
    handleRejectChapter: rejectChapter,
    handleDiscardBatch: discardBatch,
  } = model
  const draftsRef = useRef(drafts)
  draftsRef.current = drafts
  const handleSelectChapter = useCallback(
    (chapterNumber: number) => {
      const found = draftsRef.current.find((item) => item.chapterNumber === chapterNumber)
      if (found) setPreviewDraft(found)
    },
    [setPreviewDraft],
  )
  const handleAcceptChapters = useCallback(
    (chs?: number[], allowManual?: boolean) => {
      void acceptChapters(chs, allowManual)
    },
    [acceptChapters],
  )
  const handleRejectChapter = useCallback(
    (ch: number) => {
      void rejectChapter(ch)
    },
    [rejectChapter],
  )
  const handleDiscardBatch = useCallback(() => {
    void discardBatch()
  }, [discardBatch])
  const conflictCount =
    (model.lastAcceptResult?.conflicts.length ?? 0) +
    Object.values(model.state?.perChapter ?? {}).filter((entry) => entry.status === "failed").length

  if (!model.projectPath) {
    return (
      <div className="editorial-studio-canvas flex h-full items-center justify-center p-6 text-sm text-muted-foreground">
        {t("reviewCenter.bookOptimization.noProject")}
      </div>
    )
  }

  const stageItems: Array<{ id: BookOptimizationStageFilter; label: string }> = [
    { id: "all", label: t("reviewCenter.bookOptimization.stageAll") },
    { id: "policy", label: t("reviewCenter.bookOptimization.stagePolicy") },
    { id: "ready", label: t("reviewCenter.bookOptimization.stageReady", { count: model.readyCount }) },
    { id: "manual", label: t("reviewCenter.bookOptimization.stageManual", { count: model.manualReviewCount }) },
    { id: "conflicts", label: t("reviewCenter.bookOptimization.stageConflicts", { count: conflictCount }) },
  ]

  return (
    <EditorialStudioShell
      testId="book-optimization-panel"
      header={
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="space-y-0.5">
            <h2 className="text-base font-semibold tracking-tight text-foreground">
              {t("reviewCenter.bookOptimization.title")}
            </h2>
            <p className="text-xs text-muted-foreground">
              {t("reviewCenter.bookOptimization.subtitle")}
            </p>
          </div>
          <div
            data-testid="book-opt-stage-pills"
            {...stageTabs.getTabListProps(t("reviewCenter.bookOptimization.title"))}
            className="flex flex-wrap items-center gap-1 rounded-lg border border-border/70 bg-muted/35 p-0.5 text-xs"
          >
            {stageItems.map((item) => {
              const active = stage === item.id
              return (
                <button
                  key={item.id}
                  {...stageTabs.getTabProps(item.id)}
                  data-testid={`book-opt-stage-${item.id}`}
                  className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                    active
                      ? "bg-card font-semibold text-foreground shadow-xs"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  <span>{item.label}</span>
                </button>
              )
            })}
          </div>
        </div>
      }
      main={
        <div {...stageTabs.getTabPanelProps(stage)} className="space-y-5 pb-8">
          {(stage === "all" || stage === "policy") && (
            <BookOptimizationPolicyCard
              policy={model.policy}
              disabled={busy}
              onApplyPreset={model.applyPreset}
              onUpdatePolicy={model.updatePolicy}
            />
          )}

          {stage !== "policy" && (
            <>
              <BookQualityCharts
                preflight={model.preflight}
                state={model.state}
                drafts={model.drafts}
                policy={model.policy}
                onSelectChapter={handleSelectChapter}
              />
              <BookOptimizationDraftList
                preflight={model.preflight}
                state={model.state}
                drafts={model.drafts}
                lastAcceptResult={model.lastAcceptResult}
                busy={busy}
                readyCount={model.readyCount}
                manualReviewCount={model.manualReviewCount}
                previewDraft={model.previewDraft}
                pendingConfirm={model.pendingConfirm}
                stageFilter={stage}
                onPreviewDraft={model.setPreviewDraft}
                onRequestConfirm={model.setPendingConfirm}
                onAcceptChapters={handleAcceptChapters}
                onRejectChapter={handleRejectChapter}
                onDiscardBatch={handleDiscardBatch}
              />
            </>
          )}
        </div>
      }
      rightRail={<BookOptimizationActionRail model={model} busy={busy} />}
    />
  )
}
