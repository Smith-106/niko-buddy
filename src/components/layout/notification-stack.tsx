// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { useTranslation } from "react-i18next"
import { X } from "lucide-react"
import { isRestartInterruptedError } from "@/stores/book-analysis-store"

export interface AppLayoutFloatingNotificationsProps {
  latestOutlineTask: {
    id: string
    status: string
    kind: string
    displayTitle?: string | null
    message?: string | null
    outlinePath?: string | null
  } | null
  latestBookAnalysisTask: {
    id: string
    status: string
    error?: string | null
    progress: { percentage?: number; currentItem?: string }
  } | null
  bookAnalysisTitle: string
  bookAnalysisDescription: string
  bookAnalysisDismissLabel: string
  onOpenOutline: (id: string) => Promise<void>
  onRunOutlineIngest: (id: string) => Promise<unknown>
  onRemoveOutline: (id: string) => void
  onDismissRunningBookAnalysis: (id: string) => void
  onRemoveBookAnalysis: (id: string) => void
  onRetryBookAnalysis: (id: string) => void
  onOpenBookAnalysisView: () => void
}

type OutlineToastTask = NonNullable<AppLayoutFloatingNotificationsProps["latestOutlineTask"]>
type BookAnalysisToastTask = NonNullable<AppLayoutFloatingNotificationsProps["latestBookAnalysisTask"]>

function OutlineNotificationCard({
  task,
  onOpenOutline,
  onRunOutlineIngest,
  onRemoveOutline,
}: {
  task: OutlineToastTask
  onOpenOutline: (taskId: string) => Promise<void>
  onRunOutlineIngest: (taskId: string) => Promise<unknown>
  onRemoveOutline: (taskId: string) => void
}) {
  const { t } = useTranslation()
  const isError = task.status === "error"
  return (
    <div
      role={isError ? "alert" : "status"}
      aria-live={isError ? "assertive" : "polite"}
      className="pointer-events-auto relative w-80 max-w-[calc(100vw-1.5rem)] rounded-xl border border-border/80 bg-card p-3 elevation-2"
    >
      <div className="text-sm font-semibold">
        {task.status === "generating"
          ? task.kind === "refine"
            ? (task.displayTitle && task.displayTitle !== t("novel.outlineGenerator.refineTitle")
              ? t("novel.outlineGenerator.sectionGenerating", { title: task.displayTitle })
              : t("novel.outlineGenerator.refining"))
            : t("novel.outlineGenerator.generatingTitle")
          : task.status === "error"
            ? t("novel.outlineGenerator.error")
            : task.kind === "refine"
              ? t("novel.outlineGenerator.refineTitle")
              : t("novel.outlineGenerator.generatedTitle")}
      </div>
      <div className="mt-1 text-xs text-muted-foreground">
        {task.status === "generating"
          ? t("novel.outlineGenerator.generationMayTakeLong")
          : task.status === "error"
            ? task.message
            : task.kind === "refine"
              ? task.message
              : t("novel.outlineGenerator.generatedDescription")}
      </div>
      <div className="mt-3 flex gap-2">
        {task.outlinePath ? (
          <>
            <button
              type="button"
              className="rounded-md border px-3 py-1.5 text-xs transition-colors hover:bg-accent"
              onClick={async () => {
                await onOpenOutline(task.id)
              }}
            >
              {t("novel.outlineGenerator.openOutline")}
            </button>
            {task.kind === "outline" ? (
              <button
                type="button"
                className="rounded-md bg-primary px-3 py-1.5 text-xs text-primary-foreground transition-colors hover:bg-primary/90"
                onClick={async () => {
                  await onRunOutlineIngest(task.id)
                }}
              >
                {t("novel.outlineGenerator.ingestNow")}
              </button>
            ) : null}
          </>
        ) : null}
        <button
          type="button"
          className="rounded-md px-3 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          onClick={() => onRemoveOutline(task.id)}
        >
          {t("novel.outlineGenerator.handleLater")}
        </button>
      </div>
    </div>
  )
}

function BookAnalysisNotificationCard({
  task,
  title,
  description,
  dismissLabel,
  onDismissRunning,
  onRemove,
  onRetry,
  onOpenView,
}: {
  task: BookAnalysisToastTask
  title: string
  description: string
  dismissLabel: string
  onDismissRunning: (taskId: string) => void
  onRemove: (taskId: string) => void
  onRetry: (taskId: string) => void
  onOpenView: () => void
}) {
  const { t } = useTranslation()
  const isError = task.status === "error"
  const handleDismiss = () => {
    if (task.status === "running") onDismissRunning(task.id)
    else onRemove(task.id)
  }
  return (
    <div
      role={isError ? "alert" : "status"}
      aria-live={isError ? "assertive" : "polite"}
      className="pointer-events-auto relative w-80 max-w-[calc(100vw-1.5rem)] rounded-xl border border-border/80 bg-card p-3 elevation-2"
    >
      <button
        type="button"
        onClick={handleDismiss}
        className="absolute right-1.5 top-1.5 inline-flex min-h-6 min-w-6 items-center justify-center rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
        title={t("common.close")}
        aria-label={t("appLayout.bookAnalysis.closeNotification")}
      >
        <X className="h-3.5 w-3.5" />
      </button>
      <div className="pr-5 text-sm font-semibold">{title}</div>
      <div className="mt-1 text-xs text-muted-foreground">{description}</div>
      {task.status === "running" && (
        <div className="mt-2">
          <div className="h-1.5 overflow-hidden rounded-full bg-secondary">
            <div
              className="h-full bg-primary transition-[width] duration-300"
              style={{ width: `${task.progress.percentage ?? 0}%` }}
            />
          </div>
          {task.progress.currentItem && (
            <div className="mt-1 truncate text-xs text-muted-foreground">
              {task.progress.currentItem}
            </div>
          )}
        </div>
      )}
      <div className="mt-3 flex gap-2">
        {task.status === "error" && isRestartInterruptedError(task.error) && (
          <button
            type="button"
            className="rounded-md bg-primary px-3 py-1.5 text-xs text-primary-foreground transition-colors hover:bg-primary/90"
            onClick={() => onRetry(task.id)}
          >
            {t("appLayout.bookAnalysis.retry")}
          </button>
        )}
        {task.status === "completed" && (
          <button
            type="button"
            className="rounded-md bg-primary px-3 py-1.5 text-xs text-primary-foreground transition-colors hover:bg-primary/90"
            onClick={() => {
              onOpenView()
              onRemove(task.id)
            }}
          >
            {t("appLayout.bookAnalysis.viewResult")}
          </button>
        )}
        <button
          type="button"
          className="rounded-md px-3 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          onClick={handleDismiss}
        >
          {dismissLabel}
        </button>
      </div>
    </div>
  )
}

export function AppLayoutFloatingNotifications({
  latestOutlineTask,
  latestBookAnalysisTask,
  bookAnalysisTitle,
  bookAnalysisDescription,
  bookAnalysisDismissLabel,
  onOpenOutline,
  onRunOutlineIngest,
  onRemoveOutline,
  onDismissRunningBookAnalysis,
  onRemoveBookAnalysis,
  onRetryBookAnalysis,
  onOpenBookAnalysisView,
}: AppLayoutFloatingNotificationsProps) {
  if (!latestOutlineTask && !latestBookAnalysisTask) {
    return null
  }
  return (
    <div
      data-testid="notification-stack"
      className="pointer-events-none fixed bottom-3 right-3 z-[45] flex flex-col-reverse gap-2"
    >
      {latestOutlineTask && (
        <OutlineNotificationCard
          task={latestOutlineTask}
          onOpenOutline={onOpenOutline}
          onRunOutlineIngest={onRunOutlineIngest}
          onRemoveOutline={onRemoveOutline}
        />
      )}
      {latestBookAnalysisTask && (
        <BookAnalysisNotificationCard
          task={latestBookAnalysisTask}
          title={bookAnalysisTitle}
          description={bookAnalysisDescription}
          dismissLabel={bookAnalysisDismissLabel}
          onDismissRunning={onDismissRunningBookAnalysis}
          onRemove={onRemoveBookAnalysis}
          onRetry={onRetryBookAnalysis}
          onOpenView={onOpenBookAnalysisView}
        />
      )}
    </div>
  )
}
