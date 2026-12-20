// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 主控总管家后台长作业进度条（纯内存订阅 `main-control-job-hub`）。
 *
 * 无作业时返回 null，零布局占位；有进行中或近期完成作业时展示进度、
 * 跳转目标专项视图与一键取消按钮。
 */

import { useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import { ArrowUpRight, CheckCircle2, CircleAlert, Loader2, Square } from "lucide-react"
import { cancelStewardJob, listStewardJobs, subscribeStewardJobs } from "@/lib/novel/control-plane"
import type { StewardJobRecord } from "@/lib/novel/control-plane"
import type { AppActiveView } from "@/types/app-config"

export interface MainControlJobsStripProps {
  projectPath: string
  onOpenView?: (view: AppActiveView) => void
}

export function MainControlJobsStrip({ projectPath, onOpenView }: MainControlJobsStripProps) {
  const { t } = useTranslation()
  const [jobs, setJobs] = useState<StewardJobRecord[]>(() =>
    projectPath ? listStewardJobs(projectPath) : [],
  )

  useEffect(() => {
    if (!projectPath) {
      setJobs([])
      return
    }
    const sync = () => setJobs(listStewardJobs(projectPath))
    sync()
    return subscribeStewardJobs(sync)
  }, [projectPath])

  if (jobs.length === 0) return null

  const visible = jobs.slice(0, 4)

  return (
    <div
      className="flex flex-col gap-1.5 rounded-lg border bg-card/60 p-2"
      data-testid="main-control-jobs-strip"
    >
      <div className="flex items-center justify-between text-xs font-semibold">
        <span>{t("mainControl.stewardJobsTitle", { count: jobs.length })}</span>
      </div>
      <div className="flex flex-col gap-1.5">
        {visible.map((job) => {
          const progressPct =
            job.progressTotal > 0
              ? Math.min(100, Math.round((job.progressCurrent / job.progressTotal) * 100))
              : job.status === "done"
                ? 100
                : 0
          return (
            <div
              key={job.id}
              data-testid={`main-control-job-${job.id}`}
              className="flex flex-wrap items-center gap-2 rounded-md border border-border/70 bg-background/70 px-2 py-1.5 text-xs"
            >
              {job.status === "running" ? (
                <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-primary" aria-hidden="true" />
              ) : job.status === "done" ? (
                <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-success" aria-hidden="true" />
              ) : (
                <CircleAlert className="h-3.5 w-3.5 shrink-0 text-warning-foreground" aria-hidden="true" />
              )}
              <span className="font-medium">{job.title}</span>
              <span className="text-muted-foreground tabular-nums">{progressPct}%</span>
              {job.progressLabel ? (
                <span className="truncate text-muted-foreground">{job.progressLabel}</span>
              ) : null}
              {job.error ? (
                <span className="truncate text-destructive">{job.error}</span>
              ) : null}
              <div className="ml-auto flex items-center gap-1.5">
                {job.targetView && onOpenView ? (
                  <button
                    type="button"
                    onClick={() => onOpenView(job.targetView!)}
                    data-testid={`main-control-job-open-${job.id}`}
                    className="flex h-6 items-center gap-1 rounded border px-1.5 text-xs hover:bg-accent"
                  >
                    <ArrowUpRight className="h-3 w-3" aria-hidden="true" />
                    <span>{t("mainControl.stewardJobOpenView")}</span>
                  </button>
                ) : null}
                {job.status === "running" ? (
                  <button
                    type="button"
                    onClick={() => cancelStewardJob(job.id)}
                    data-testid={`main-control-job-cancel-${job.id}`}
                    className="flex h-6 items-center gap-1 rounded border px-1.5 text-xs text-muted-foreground hover:bg-accent"
                  >
                    <Square className="h-3 w-3" aria-hidden="true" />
                    <span>{t("mainControl.stewardJobCancel")}</span>
                  </button>
                ) : null}
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}
