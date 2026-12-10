import { useEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { X, Loader2, Trash2, History } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Pagination, PAGINATION_PAGE_SIZE } from "@/components/ui/pagination"
import { loadSimulationResults, deleteSimulationResult } from "@/lib/novel"
import type { SimulationResultStatus } from "@/lib/novel/director"
import { formatOperationError } from "@/lib/format-operation-error"
import { requestConfirm } from "@/lib/confirm-dialog"
import { useFocusTrap } from "@/hooks/use-focus-trap"

interface HistoryResultsModalProps {
  open: boolean
  projectPath: string | undefined
  frameworkId: string | undefined
  onSelectResult: (resultId: string) => void
  onContinueResult?: (resultId: string) => void
  onClose: () => void
}

interface ResultItem {
  id: string
  createdAt: string
  summary: string
  hasDraft: boolean
  status: SimulationResultStatus
}

export function HistoryResultsModal({
  open,
  projectPath,
  frameworkId,
  onSelectResult,
  onContinueResult,
  onClose,
}: HistoryResultsModalProps) {
  const { t } = useTranslation()
  const tRef = useRef(t)
  tRef.current = t
  const [results, setResults] = useState<ResultItem[]>([])
  const [page, setPage] = useState(0)
  const STORY_PAGE_SIZE = PAGINATION_PAGE_SIZE
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [deletingId, setDeletingId] = useState<string | null>(null)

  useEffect(() => {
    if (!open || !projectPath || !frameworkId) return
    // DEBUG#3：frameworkId / projectPath 快速切换时，晚到的 load 会把上一请求的
    // 结果和 loading=false 写到当前视图。忽略已失效的请求。
    let cancelled = false
    setLoading(true)
    setError(null)

    loadSimulationResults(projectPath, frameworkId)
      .then((data) => {
        if (cancelled) return
        setResults(
          data.map((r) => ({
            id: r.id,
            createdAt: r.report.createdAt,
            summary: r.report.recommendation || tRef.current("storySimulation.viewResultFallback"),
            hasDraft: !!r.draft,
            status: r.status,
          })),
        )
        setPage(0)
      })
      .catch((err) => {
        if (cancelled) return
        setError(formatOperationError(tRef.current, err))
        setResults([])
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => { cancelled = true }
  }, [open, projectPath, frameworkId])

  const handleDelete = async (e: React.MouseEvent, resultId: string) => {
    e.stopPropagation()
    if (!projectPath) return
    if (!(await requestConfirm(t("storySimulation.deleteResultConfirm")))) return

    setDeletingId(resultId)
    try {
      await deleteSimulationResult(projectPath, frameworkId!, resultId)
      setResults((prev) => prev.filter((r) => r.id !== resultId))
    } catch {
      // 删除失败，忽略
    } finally {
      setDeletingId(null)
    }
  }

  useEffect(() => {
    if (!open) return
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return
      if (e.key === "Escape") {
        e.preventDefault()
        e.stopPropagation()
        onClose()
      }
    }
    window.addEventListener("keydown", handleKeyDown)
    return () => window.removeEventListener("keydown", handleKeyDown)
  }, [open, onClose])

  const dialogRef = useRef<HTMLDivElement | null>(null)
  useFocusTrap(dialogRef, { active: open, autoFocus: true })

  if (!open) return null

  return (
    <div
      ref={dialogRef} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="sim-history-modal-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/30"
      onClick={(e) => { if (e.target === e.currentTarget) onClose() }}
    >
      <div className="mx-4 flex max-h-[70vh] w-full max-w-md flex-col rounded-lg bg-background elevation-3">
        {/* 头部 */}
        <div className="flex items-center justify-between border-b px-4 py-3">
          <div className="flex items-center gap-2">
            <History className="h-4 w-4 text-muted-foreground" />
            <h2 id="sim-history-modal-title" className="font-semibold">{t("storySimulation.historyTitle")}</h2>
            {results.length > 0 && (
              <span className="text-xs text-muted-foreground">
                ({results.length})
              </span>
            )}
          </div>
          <Button
            size="sm"
            variant="ghost"
            className="h-7 w-7 p-0"
            aria-label={t("common.close")}
            onClick={onClose}
          >
            <X className="h-4 w-4" />
          </Button>
        </div>

        {/* 内容 */}
        <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
          {loading ? (
            <div className="flex items-center justify-center py-12">
              <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
            </div>
          ) : error ? (
            <div className="px-2 py-8 text-center text-sm text-destructive">
              {error}
            </div>
          ) : results.length === 0 ? (
            <div className="px-2 py-8 text-center text-sm text-muted-foreground">
              {t("storySimulation.noHistoryResults")}
            </div>
          ) : (
            <div className="space-y-1">
              {results
                .slice(page * STORY_PAGE_SIZE, (page + 1) * STORY_PAGE_SIZE)
                .map((result) => (
                <div
                  key={result.id}
                  className="group flex w-full items-center gap-2 rounded px-3 py-2.5 text-left text-sm transition-colors hover:bg-accent"
                >
                  <button
                    type="button"
                    className="flex-1 min-w-0 text-left"
                    onClick={() => onSelectResult(result.id)}
                    aria-label={result.summary}
                  >
                    <div className="flex items-center gap-1.5">
                      <span className="truncate font-medium text-foreground">
                        {new Date(result.createdAt).toLocaleString("zh-CN", {
                          month: "2-digit",
                          day: "2-digit",
                          hour: "2-digit",
                          minute: "2-digit",
                        })}
                      </span>
                      {result.hasDraft && (
                        <span className="shrink-0 rounded bg-primary/10 px-1.5 py-0.5 text-xs text-primary">
                          {t("storySimulation.badgeDraft")}
                        </span>
                      )}
                      {result.status === "degraded" && (
                        <span className="shrink-0 rounded bg-destructive/10 px-1.5 py-0.5 text-xs text-destructive">
                          {t("storySimulation.badgeDegraded")}
                        </span>
                      )}
                      {(result.status === "partial" || result.status === "cancelled") && (
                        <span className="shrink-0 rounded bg-warning/10 px-1.5 py-0.5 text-xs text-warning-foreground">
                          {t("storySimulation.badgePartial")}
                        </span>
                      )}
                    </div>
                    <span className="block truncate text-xs text-muted-foreground">
                      {result.summary.slice(0, 40)}
                    </span>
                  </button>
                  {(result.status === "partial" || result.status === "cancelled") && onContinueResult && (
                    <button
                      type="button"
                      className="shrink-0 rounded px-2 py-1 text-xs text-primary opacity-0 transition-opacity hover:bg-primary/10 group-hover:opacity-100 focus-visible:opacity-100"
                      onClick={() => onContinueResult(result.id)}
                    >
                      {t("storySimulation.continueSimulation")}
                    </button>
                  )}
                  <button
                    type="button"
                    className="shrink-0 rounded p-1.5 text-muted-foreground opacity-0 transition-opacity hover:bg-destructive/10 hover:text-destructive group-hover:opacity-100 focus-visible:opacity-100"
                    onClick={(e) => void handleDelete(e, result.id)}
                    disabled={deletingId === result.id}
                    title={t("storySimulation.deleteResult")}
                    aria-label={t("storySimulation.deleteResult")}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              ))}
            </div>
          )}
          <Pagination
            page={page + 1}
            pageCount={Math.max(1, Math.ceil(results.length / STORY_PAGE_SIZE))}
            total={results.length}
            onPrev={() => setPage((p) => Math.max(0, p - 1))}
            onNext={() => setPage((p) => Math.min(Math.ceil(results.length / STORY_PAGE_SIZE) - 1, p + 1))}
          />
        </div>
      </div>
    </div>
  )
}
