// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { useEffect, useMemo, useState } from "react"
import { BookOpen, Check, ChevronDown, ChevronRight, Clock, Loader2, MinusCircle, X } from "lucide-react"
import { useTranslation } from "react-i18next"
import type { TFunction } from "i18next"
import { Button } from "@/components/ui/button"
import { normalizePath } from "@/lib/path-utils"
import { useWikiStore } from "@/stores/wiki-store"
import { useImportProgressStore, type ImportProgressTask } from "@/stores/import-progress-store"

function resolveTaskKindLabel(task: ImportProgressTask, batchLabel: string, t: TFunction): string {
  if (task.kind === "batch_extraction") return batchLabel
  if (task.kind === "outline") return t("components.layout.rawSourcesSection.kindOutline")
  if (task.kind === "outline_generation") return t("components.layout.rawSourcesSection.kindOutlineGeneration")
  if (task.kind === "outline_refinement") return t("components.layout.rawSourcesSection.kindOutlineRefinement")
  return t("components.layout.rawSourcesSection.kindChapter")
}

function resolveTaskStatusText(task: ImportProgressTask, kindLabel: string, t: TFunction): string {
  if (task.status === "running") {
    return task.cancelling
      ? t("components.layout.rawSourcesSection.statusCancelling", { kind: kindLabel })
      : task.currentTitle || t("components.layout.rawSourcesSection.statusRunning", { kind: kindLabel })
  }
  if (task.status === "done") return t("components.layout.rawSourcesSection.statusDone", { kind: kindLabel })
  if (task.status === "error") return task.message || t("components.layout.rawSourcesSection.statusError", { kind: kindLabel })
  if (task.status === "cancelled") return t("components.layout.rawSourcesSection.statusCancelled", { kind: kindLabel })
  if (task.status === "pending") return task.message || t("components.layout.rawSourcesSection.statusPending", { kind: kindLabel })
  if (task.status === "skipped") return task.message || t("components.layout.rawSourcesSection.statusSkipped", { kind: kindLabel })
  return task.message ?? ""
}

function renderTaskStatusIcon(task: ImportProgressTask) {
  if (task.status === "running") return <Loader2 className="h-3 w-3 shrink-0 animate-spin text-primary" />
  if (task.status === "done") return <Check className="h-3 w-3 shrink-0 text-success" />
  if (task.status === "error") return <X className="h-3 w-3 shrink-0 text-destructive" />
  if (task.status === "cancelled") return <X className="h-3 w-3 shrink-0 text-muted-foreground" />
  if (task.status === "pending") return <Clock className="h-3 w-3 shrink-0 text-warning" />
  if (task.status === "skipped") return <MinusCircle className="h-3 w-3 shrink-0 text-muted-foreground" />
  return null
}

interface RawSourceTaskItemProps {
  task: ImportProgressTask
  batchLabel: string
}

function RawSourceTaskItem({ task, batchLabel }: RawSourceTaskItemProps) {
  const { t } = useTranslation()
  const kindLabel = resolveTaskKindLabel(task, batchLabel, t)
  const progressPercent = task.total > 0 ? Math.round((task.completed / task.total) * 100) : 0
  const isRunning = task.status === "running"
  const statusText = resolveTaskStatusText(task, kindLabel, t)

  return (
    <div className="space-y-1 rounded-md bg-muted/30 px-2 py-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className="min-w-0 truncate flex items-center gap-1" title={statusText}>
          {renderTaskStatusIcon(task)}
          <span className={isRunning ? "text-foreground font-medium" : ""}>
            {statusText}
          </span>
        </span>
        <span className="flex items-center gap-1.5 shrink-0">
          {isRunning && (
            <>
              <span className="text-muted-foreground">{progressPercent}%</span>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-5 px-1.5 text-xs text-destructive border-destructive/30 hover:bg-destructive/10"
                onClick={() => {
                  useImportProgressStore.getState().cancelTask(task.id)
                }}
                disabled={task.cancelling}
              >
                {t("components.layout.rawSourcesSection.stop")}
              </Button>
            </>
          )}
        </span>
      </div>
      {isRunning && (
        <div className="h-1 overflow-hidden rounded-full bg-border">
          <div
            className="h-full rounded-full bg-primary transition-[width]"
            style={{ width: `${progressPercent}%` }}
          />
        </div>
      )}
      {isRunning && task.completed > 0 && (
        <span className="text-muted-foreground">
          {task.completed}/{task.total} · {kindLabel}
        </span>
      )}
    </div>
  )
}

export function RawSourcesSection() {
  const { t } = useTranslation()
  const project = useWikiStore((s) => s.project)
  const tasks = useImportProgressStore((s) => s.tasks)
  const [expanded, setExpanded] = useState(false)

  const projectTasks = useMemo(() => {
    if (!project) return []
    const projectPath = normalizePath(project.path)
    return tasks
      .filter((task) => task.projectPath === projectPath)
      .sort((a, b) => b.updatedAt - a.updatedAt)
  }, [project, tasks])

  const runningTasks = projectTasks.filter((task) => task.status === "running")
  const hasRunning = runningTasks.length > 0
  const hasAnyTask = projectTasks.length > 0
  const batchLabel = t("extract.batchProgressLabel")

  useEffect(() => {
    if (hasRunning) setExpanded(true)
  }, [hasRunning])

  return (
    <div className="shrink-0 border-t bg-background/95 p-2 backdrop-blur">
      <button
        type="button"
        onClick={() => setExpanded((previous) => !previous)}
        className="flex w-full items-center gap-1.5 rounded-md px-2 py-1.5 text-sm qm-hover"
      >
        {expanded ? (
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        )}
        <BookOpen className="h-3.5 w-3.5 shrink-0 text-warning" />
        <span className="flex-1 text-left font-medium text-muted-foreground">{t("knowledgeTree.extracting")}</span>
        {hasRunning ? (
          <span className="text-xs text-primary">{t("components.layout.rawSourcesSection.runningCount", { count: runningTasks.length })}</span>
        ) : null}
      </button>
      {expanded && (
        <div className="ml-3 space-y-2 pr-1 text-xs text-muted-foreground">
          {hasAnyTask ? (
            projectTasks.slice(0, 20).map((task) => (
              <RawSourceTaskItem key={task.id} task={task} batchLabel={batchLabel} />
            ))
          ) : (
            <div className="rounded-md bg-muted/40 px-2 py-2">{t("knowledgeTree.noTasks")}</div>
          )}
        </div>
      )}
    </div>
  )
}
