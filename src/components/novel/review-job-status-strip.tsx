/**
 * U1 — review_job status strip (presentation only; never blocks write).
 */
import { useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import { loadNovelSessionStatus } from "@/lib/novel/control-plane"
import { formatReviewJobStatusLine, getReviewJobUiModel } from "@/lib/novel/review"
import type { ReviewJobUiModel } from "@/lib/novel/review"
import { useWikiStore } from "@/stores/wiki-store"
import { cn } from "@/lib/utils"

const PHASE_PLAIN_KEY: Record<string, string> = {
  idle: "components.novelD.reviewJobStatusStrip.phaseIdle",
  queued: "components.novelD.reviewJobStatusStrip.phaseQueued",
  running: "components.novelD.reviewJobStatusStrip.phaseRunning",
  done: "components.novelD.reviewJobStatusStrip.phaseDone",
  failed: "components.novelD.reviewJobStatusStrip.phaseFailed",
}

export function ReviewJobStatusStrip({

  className,
  refreshKey,
}: {
  className?: string
  /** Bump to re-read status.json */
  refreshKey?: string | number
}) {
  const { t } = useTranslation()
  const projectPath = useWikiStore((s) => s.project?.path)
  const [model, setModel] = useState<ReviewJobUiModel | null>(null)

  useEffect(() => {
    let cancelled = false
    ;(async () => {
      if (!projectPath) {
        /* v8 ignore next -- async effect unmount cancellation guard */
        if (!cancelled) setModel(null)
        return
      }
      try {
        const status = await loadNovelSessionStatus(projectPath)
        if (cancelled) return
        setModel(getReviewJobUiModel(status?.review_job))
      } catch {
        if (!cancelled) setModel(null)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [projectPath, refreshKey])

  // ③-9：任务运行中轮询 status.json（仅 running 时启动，卸载/停止清理），
  // 消除 refreshKey 不变时状态条停滞。已 grep 确认无跨进程 review 事件可订阅。
  const shouldPoll = Boolean(projectPath) && model?.phase === "running"
  useEffect(() => {
    if (!shouldPoll || !projectPath) return
    let cancelled = false
    const id = setInterval(() => {
      void (async () => {
        try {
          const status = await loadNovelSessionStatus(projectPath)
          if (cancelled) return
          setModel(getReviewJobUiModel(status?.review_job))
        } catch {
          /* 轮询失败不阻断：下次继续 */
        }
      })()
    }, 2000)
    return () => {
      cancelled = true
      clearInterval(id)
    }
  }, [projectPath, shouldPoll])

  if (!model) return null

  return (
    <div
      className={cn(
        "rounded-md border border-border/60 bg-muted/30 px-2 py-1.5 text-xs text-muted-foreground",
        className,
      )}
      data-testid="review-job-status-strip"
      title={t("components.novelD.reviewJobStatusStrip.titleTooltip")}
    >
      <span className="font-medium text-foreground">
        {t(PHASE_PLAIN_KEY[model.phase] ?? "components.novelD.reviewJobStatusStrip.phaseFallback")}
        <span className="sr-only">{model.phaseLabel}</span>
      </span>
      {model.chapterNumber != null && (
        <span className="ml-1.5">
          {t("components.novelD.reviewJobStatusStrip.chapterBadge", { chapter: model.chapterNumber })}
          <span className="sr-only">ch={model.chapterNumber}</span>
        </span>
      )}
      <span className="ml-1.5 opacity-80">
        {t("components.novelD.reviewJobStatusStrip.writeUnblocked")}
        <span className="sr-only">write unblocked</span>
      </span>
      <div className="sr-only">
        {formatReviewJobStatusLine(
          // reconstruct minimal for line — model already has statusLine
          {
            schemaVersion: "write-review-split/1.0",
            phase: model.phase,
            chapterNumber: model.chapterNumber,
            writeReadyAt: model.writeReadyAt,
            reviewQueuedAt: model.reviewQueuedAt,
            reviewStartedAt: model.reviewStartedAt,
            reviewFinishedAt: model.reviewFinishedAt,
            note: model.note,
            blocksWrite: false,
            productHardGate: false,
          },
        )}
      </div>
    </div>
  )
}
