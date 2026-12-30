/**
 * File Edit Preview - 显示 AI 建议的文件修改
 * 每条修改可单独：应用 / 忽略 / 编辑
 * 应用后可展开查看修改前后对比
 */

import { memo, useState, useCallback, useEffect, useMemo, useRef } from "react"
import { useTranslation } from "react-i18next"
import { Check, X, FileText, AlertCircle, Pencil, ChevronDown, ChevronRight, Loader2, RotateCcw, Undo2 } from "lucide-react"
import type { FileEditAction, FileEditResult } from "@/lib/novel/tools"
import { logger, toErrorMessage } from "@/lib/utils"

interface FileEditPreviewProps {
  edits: FileEditAction[]
  onApply: (edits: FileEditAction[]) => Promise<FileEditResult[]>
  onDismiss: () => void
  onUndo?: (result: FileEditResult) => Promise<boolean>
  applied?: boolean
  results?: FileEditResult[]
}

type EditItemStatus = "pending" | "applying" | "applied" | "failed" | "dismissed" | "editing"

interface EditItemState {
  status: EditItemStatus
  editedReplace?: string
  result?: FileEditResult
  undone?: boolean
  undoing?: boolean
}

const DEFAULT_PENDING_STATE: EditItemState = Object.freeze({ status: "pending" })
const DEFAULT_APPLIED_STATE: EditItemState = Object.freeze({ status: "applied" })

const EditDiffView = memo(function EditDiffView({ search, replace }: { search: string; replace: string }) {
  const searchLines = useMemo(() => search.split("\n"), [search])
  const replaceLines = useMemo(() => replace.split("\n"), [replace])
  return (
    <div className="space-y-1 text-xs font-mono">
      <div className="rounded border border-destructive/35 bg-destructive/12 px-2 py-1.5">
        {searchLines.map((line, i) => (
          <div key={`search-${i}-${line.slice(0, 24)}`} className="text-foreground">
            <span className="mr-1 select-none font-semibold text-destructive">-</span>{line}
          </div>
        ))}
      </div>
      <div className="rounded border border-success/35 bg-success/12 px-2 py-1.5">
        {replaceLines.map((line, i) => (
          <div key={`replace-${i}-${line.slice(0, 24)}`} className="text-success-foreground">
            <span className="mr-1 select-none font-semibold text-success-foreground">+</span>{line}
          </div>
        ))}
      </div>
    </div>
  )
})

const ProcessedEditsSummary = memo(function ProcessedEditsSummary({
  edits,
  states,
  expandedItems,
  onToggleExpand,
  onRetry,
  onUndo,
}: {
  edits: FileEditAction[]
  states: EditItemState[]
  expandedItems: Set<number>
  onToggleExpand: (index: number) => void
  onRetry: (index: number) => void
  onUndo?: (index: number, result: FileEditResult) => void
}) {
  const { t } = useTranslation()
  const appliedCount = states.filter((s) => s.status === "applied").length
  const failedCount = states.filter((s) => s.status === "failed").length
  const allFailed = failedCount > 0 && appliedCount === 0
  const hasFailures = failedCount > 0

  const containerTone = allFailed
    ? "border-destructive/40 bg-destructive/10"
    : hasFailures
      ? "border-warning/40 bg-warning/10"
      : "border-success/40 bg-success/12"
  const headingTone = allFailed
    ? "text-destructive"
    : hasFailures
      ? "text-warning-foreground"
      : "text-success-foreground"
  const headingText = allFailed
    ? t("components.chat.fileEditPreview.allFailedHeading", { count: failedCount })
    : hasFailures
      ? t("components.chat.fileEditPreview.partialFailedHeading", { applied: appliedCount, failed: failedCount })
      : t("components.chat.fileEditPreview.processedHeading", { count: appliedCount })

  return (
    <div className={`mt-2 rounded-md border p-3 ${containerTone}`}>
      <div className={`flex items-center gap-2 text-sm font-medium ${headingTone}`}>
        {hasFailures ? <AlertCircle className="h-4 w-4 shrink-0" /> : <Check className="h-4 w-4 shrink-0" />}
        <span>{headingText}</span>
      </div>
      <div className="mt-2 space-y-1">
        {edits.map((edit, i) => {
          const state = states[i]
          const expanded = expandedItems.has(i)
          const isFailed = state.status === "failed"
          const isApplied = state.status === "applied"
          const canUndo = Boolean(
            isApplied && !state.undone && onUndo && state.result
            && (state.result.originalContent || state.result.routedToDraft),
          )
          return (
            <div key={`${edit.filePath}-${edit.search.slice(0, 24)}-${i}`} className="rounded border bg-background">
              <div className="flex items-center justify-between gap-2 px-2 py-1.5">
                <button
                  type="button"
                  onClick={() => onToggleExpand(i)}
                  className="flex min-w-0 flex-1 items-center gap-2 text-left text-xs hover:text-foreground"
                >
                  {expanded ? <ChevronDown className="h-3 w-3 shrink-0" /> : <ChevronRight className="h-3 w-3 shrink-0" />}
                  <span className={`min-w-0 truncate ${isFailed ? "text-destructive" : isApplied && !state.undone ? "text-success-foreground" : "text-muted-foreground line-through"}`}>
                    {isFailed ? "!" : isApplied ? "✓" : "✗"} {edit.filePath}
                  </span>
                  {state.result?.routedToDraft ? (
                    <span className="shrink-0 rounded border border-info/40 bg-info/10 px-1.5 py-0.5 text-[0.6875rem] text-info">{t("components.chat.fileEditPreview.routedToDraft")}</span>
                  ) : null}
                  {state.undone ? (
                    <span className="shrink-0 text-xs text-muted-foreground">{t("components.chat.fileEditPreview.undoneBadge")}</span>
                  ) : null}
                  {state.result && !state.result.success && (
                    <span className="shrink-0 text-xs text-destructive">({state.result.error})</span>
                  )}
                </button>
                {isFailed ? (
                  <button
                    type="button"
                    onClick={() => onRetry(i)}
                    className="inline-flex min-h-6 shrink-0 items-center gap-1 rounded border border-border px-2 py-0.5 text-xs text-foreground hover:bg-accent"
                  >
                    <RotateCcw className="h-3 w-3 shrink-0" aria-hidden="true" />
                    {t("components.chat.fileEditPreview.retry")}
                  </button>
                ) : null}
                {canUndo && state.result ? (
                  <button
                    type="button"
                    disabled={state.undoing}
                    aria-busy={Boolean(state.undoing)}
                    onClick={() => onUndo?.(i, state.result!)}
                    className="inline-flex min-h-6 shrink-0 items-center gap-1 rounded border border-border px-2 py-0.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50"
                  >
                    {state.undoing ? <Loader2 className="h-3 w-3 animate-spin shrink-0" /> : <Undo2 className="h-3 w-3 shrink-0" aria-hidden="true" />}
                    {t("components.chat.fileEditPreview.undo")}
                  </button>
                ) : null}
              </div>
              {expanded && (
                <div className="border-t px-2 py-2">
                  <EditDiffView search={edit.search} replace={state.editedReplace ?? edit.replace} />
                </div>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
})

const EditItemCardRow = memo(function EditItemCardRow({
  edit,
  index,
  state,
  expanded,
  anyBusy,
  originalTextLabel,
  onToggleExpand,
  onApply,
  onEdit,
  onDismiss,
  onEditDraftChange,
  onSaveEdit,
  onCancelEdit,
}: {
  edit: FileEditAction
  index: number
  state: EditItemState
  expanded: boolean
  anyBusy: boolean
  originalTextLabel: string
  onToggleExpand: (index: number) => void
  onApply: (index: number) => void
  onEdit: (index: number) => void
  onDismiss: (index: number) => void
  onEditDraftChange: (index: number, value: string) => void
  onSaveEdit: (index: number, value: string) => void
  onCancelEdit: (index: number) => void
}) {
  const { t } = useTranslation()
  if (state.status === "dismissed") {
    return (
      <div className="rounded border bg-muted/30 px-2 py-1.5 text-xs text-muted-foreground line-through">
        {edit.filePath} {t("components.chat.fileEditPreview.dismissedBadge")}
      </div>
    )
  }
  if (state.status === "applied" || state.status === "failed") {
    const isFailed = state.status === "failed"
    return (
      <div className={`rounded border px-2 py-1.5 ${isFailed ? "border-destructive/40 bg-destructive/10" : "border-success/40 bg-success/12"}`}>
        <div className="flex items-center justify-between gap-2">
          <button type="button" onClick={() => onToggleExpand(index)} className={`flex min-w-0 flex-1 items-center gap-1 text-left text-xs ${isFailed ? "text-destructive" : "text-success-foreground"}`}>
            {expanded ? <ChevronDown className="h-3 w-3 shrink-0" /> : <ChevronRight className="h-3 w-3 shrink-0" />}
            <span className="min-w-0 truncate">{isFailed ? "!" : "✓"} {edit.filePath}</span>
            {state.result?.routedToDraft ? <span className="shrink-0 rounded border border-info/40 bg-info/10 px-1.5 py-0.5 text-[0.6875rem] text-info">{t("components.chat.fileEditPreview.routedToDraft")}</span> : null}
            {state.result && !state.result.success ? <span className="shrink-0 text-destructive">({state.result.error})</span> : null}
          </button>
          {isFailed ? (
            <button type="button" onClick={() => onApply(index)} className="inline-flex min-h-6 shrink-0 items-center gap-1 rounded border border-border bg-background px-2 py-0.5 text-xs text-foreground hover:bg-accent">
              <RotateCcw className="h-3 w-3 shrink-0" />
              {t("components.chat.fileEditPreview.retry")}
            </button>
          ) : null}
        </div>
        {expanded && (
          <div className="mt-1 border-t pt-1">
            <EditDiffView search={edit.search} replace={state.editedReplace ?? edit.replace} />
          </div>
        )}
      </div>
    )
  }
  if (state.status === "editing") {
    return (
      <div className="rounded border bg-background p-2">
        <div className="mb-1 text-xs font-medium text-muted-foreground truncate">{t("components.chat.fileEditPreview.editReplacementHeading", { filePath: edit.filePath })}</div>
        <div className="mb-2 rounded border border-destructive/35 bg-destructive/12 px-2 py-1 text-xs">
          <div className="mb-1 text-xs font-medium text-destructive">{originalTextLabel}</div>
          <pre className="whitespace-pre-wrap text-foreground">{edit.search}</pre>
        </div>
        <textarea
          value={state.editedReplace ?? edit.replace}
          onChange={(e) => onEditDraftChange(index, e.target.value)}
          className="w-full min-h-[80px] rounded border bg-background px-2 py-1.5 text-xs font-mono outline-none focus:border-ring"
        />
        <div className="mt-1 flex gap-1">
          <button
            type="button"
            onClick={() => onSaveEdit(index, state.editedReplace ?? edit.replace)}
            className="min-h-6 rounded bg-primary px-2.5 py-0.5 text-xs text-primary-foreground hover:bg-primary/90"
          >
            {t("components.chat.fileEditPreview.confirm")}
          </button>
          <button
            type="button"
            onClick={() => onCancelEdit(index)}
            className="min-h-6 rounded border px-2.5 py-0.5 text-xs text-muted-foreground hover:bg-accent"
          >
            {t("components.chat.fileEditPreview.cancel")}
          </button>
        </div>
      </div>
    )
  }
  const isApplying = state.status === "applying"
  return (
    <div data-edit-index={index} className="rounded border bg-background p-2">
      <div className="flex items-center justify-between gap-2">
        <button type="button" onClick={() => onToggleExpand(index)} className="flex items-center gap-1 min-w-0 text-xs font-medium text-muted-foreground hover:text-foreground text-left">
          {expanded ? <ChevronDown className="h-3 w-3 shrink-0" /> : <ChevronRight className="h-3 w-3 shrink-0" />}
          <span className="min-w-0 truncate">{edit.filePath}</span>
        </button>
        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            disabled={anyBusy}
            aria-busy={isApplying}
            onClick={() => onApply(index)}
            className="inline-flex min-h-6 items-center gap-1 rounded border border-success/40 bg-success/15 px-2 py-0.5 text-xs font-medium text-success-foreground transition-colors duration-150 hover:bg-success/25 disabled:cursor-not-allowed disabled:opacity-50 shrink-0"
          >
            {isApplying ? <Loader2 className="h-3 w-3 animate-spin shrink-0" /> : null}
            {isApplying ? t("components.chat.fileEditPreview.applying") : t("components.chat.fileEditPreview.apply")}
          </button>
          <button
            type="button"
            disabled={anyBusy}
            onClick={() => onEdit(index)}
            aria-label={t("components.chat.fileEditPreview.edit")}
            className="inline-flex min-h-6 min-w-6 items-center justify-center rounded border text-xs text-muted-foreground hover:bg-accent disabled:opacity-50 shrink-0"
          >
            <Pencil className="h-3 w-3 shrink-0" />
          </button>
          <button
            type="button"
            disabled={anyBusy}
            onClick={() => onDismiss(index)}
            aria-label={t("components.chat.fileEditPreview.dismiss")}
            className="inline-flex min-h-6 min-w-6 items-center justify-center rounded border text-xs text-muted-foreground hover:text-destructive hover:bg-accent disabled:opacity-50 shrink-0"
          >
            <X className="h-3 w-3 shrink-0" />
          </button>
        </div>
      </div>
      {expanded && (
        <div className="mt-2">
          <EditDiffView search={edit.search} replace={state.editedReplace ?? edit.replace} />
        </div>
      )}
    </div>
  )
})

export const FileEditPreview = memo(function FileEditPreview({ edits, onApply, onDismiss, onUndo, applied }: FileEditPreviewProps) {
  const { t } = useTranslation()
  const [itemStates, setItemStates] = useState<EditItemState[]>(
    () => edits.map(() => ({ status: applied ? "applied" : "pending" })),
  )
  const [expandedItems, setExpandedItems] = useState<Set<number>>(new Set())
  const applyingRef = useRef(false)
  const fallbackItemState = applied ? DEFAULT_APPLIED_STATE : DEFAULT_PENDING_STATE
  // 按每次渲染的实时 edits 派生状态（兼容调用方原地修改/稀疏数组），并用稳定常量维持子行 memo 命中。
  const effectiveItemStates = edits.map((_, index) => itemStates[index] ?? fallbackItemState)
  const effectiveItemStatesRef = useRef(effectiveItemStates)
  effectiveItemStatesRef.current = effectiveItemStates

  useEffect(() => {
    setItemStates((prev) => {
      if (prev.length === edits.length) return prev
      return edits.map((_, index) => prev[index] ?? { status: applied ? "applied" : "pending" })
    })
    setExpandedItems((prev) => {
      const next = new Set(Array.from(prev).filter((index) => index < edits.length))
      return next.size === prev.size ? prev : next
    })
  }, [edits, applied])

  const toggleExpand = useCallback((index: number) => {
    setExpandedItems((prev) => {
      const next = new Set(prev)
      if (next.has(index)) next.delete(index)
      else next.add(index)
      return next
    })
  }, [])

  const handleApplyOne = useCallback(async (index: number) => {
    if (applyingRef.current) return
    const state = effectiveItemStatesRef.current[index]
    if (!state || state.status === "applying") return
    const edit = { ...edits[index] }
    if (state.editedReplace !== undefined) edit.replace = state.editedReplace
    applyingRef.current = true
    setItemStates((prev) => {
      const next = [...prev]
      next[index] = { ...(next[index] ?? state), status: "applying" }
      return next
    })
    try {
      const editResults = await onApply([edit])
      const result = editResults[0]
      const failed = result ? !result.success : false
      setItemStates((prev) => {
        const next = [...prev]
        next[index] = { ...(next[index] ?? state), status: failed ? "failed" : "applied", result }
        return next
      })
    } catch (err) {
      setItemStates((prev) => {
        const next = [...prev]
        next[index] = {
          ...(next[index] ?? state),
          status: "failed",
          result: { filePath: edit.filePath, success: false, error: toErrorMessage(err) },
        }
        return next
      })
    } finally {
      applyingRef.current = false
    }
  }, [edits, onApply])

  const handleApplyOneClick = useCallback((index: number) => {
    void handleApplyOne(index)
  }, [handleApplyOne])

  const handleDismissOne = useCallback((index: number) => {
    setItemStates((prev) => {
      const next = [...prev]
      next[index] = { ...next[index], status: "dismissed" }
      return next
    })
  }, [])

  const handleEditOne = useCallback((index: number) => {
    setItemStates((prev) => {
      const next = [...prev]
      const current = next[index] ?? { status: applied ? "applied" : "pending" }
      next[index] = { ...current, status: "editing", editedReplace: current.editedReplace ?? edits[index].replace }
      return next
    })
  }, [applied, edits])

  const handleEditDraftChange = useCallback((index: number, value: string) => {
    setItemStates((prev) => {
      const next = [...prev]
      next[index] = { ...next[index], editedReplace: value }
      return next
    })
  }, [])

  const handleSaveEdit = useCallback((index: number, newReplace: string) => {
    setItemStates((prev) => {
      const next = [...prev]
      next[index] = { ...next[index], status: "pending", editedReplace: newReplace }
      return next
    })
  }, [])

  const handleCancelEdit = useCallback((index: number) => {
    setItemStates((prev) => {
      const next = [...prev]
      next[index] = { ...next[index], status: "pending" }
      return next
    })
  }, [])

  const handleApplyAll = useCallback(async () => {
    if (applyingRef.current) return
    const latestStates = effectiveItemStatesRef.current
    const pendingEdits: { edit: FileEditAction; index: number }[] = []
    for (let i = 0; i < edits.length; i++) {
      const state = latestStates[i]
      if (state?.status === "pending") {
        const edit = { ...edits[i] }
        if (state.editedReplace !== undefined) edit.replace = state.editedReplace
        pendingEdits.push({ edit, index: i })
      }
    }
    applyingRef.current = true
    setItemStates((prev) => {
      const next = [...prev]
      pendingEdits.forEach((p) => {
        next[p.index] = { ...(next[p.index] ?? latestStates[p.index]), status: "applying" }
      })
      return next
    })
    try {
      const editResults = await onApply(pendingEdits.map((p) => p.edit))
      setItemStates((prev) => {
        const next = [...prev]
        pendingEdits.forEach((p, ri) => {
          const result = editResults[ri]
          const failed = result ? !result.success : false
          next[p.index] = { ...(next[p.index] ?? latestStates[p.index]), status: failed ? "failed" : "applied", result }
        })
        return next
      })
    } catch (err) {
      const message = toErrorMessage(err)
      setItemStates((prev) => {
        const next = [...prev]
        pendingEdits.forEach((p) => {
          next[p.index] = {
            ...(next[p.index] ?? latestStates[p.index]),
            status: "failed",
            result: { filePath: p.edit.filePath, success: false, error: message },
          }
        })
        return next
      })
    } finally {
      applyingRef.current = false
    }
  }, [edits, onApply])

  const handleUndoOne = useCallback(async (index: number, result: FileEditResult) => {
    if (!onUndo) return
    setItemStates((prev) => {
      const next = [...prev]
      next[index] = { ...next[index], undoing: true }
      return next
    })
    try {
      const ok = await onUndo(result)
      setItemStates((prev) => {
        const next = [...prev]
        next[index] = { ...next[index], undoing: false, undone: ok ? true : next[index]?.undone }
        return next
      })
    } catch (err) {
      logger.warn("file-edit-preview", "undo failed", { error: toErrorMessage(err) })
      setItemStates((prev) => {
        const next = [...prev]
        next[index] = { ...next[index], undoing: false }
        return next
      })
    }
  }, [onUndo])

  const handleUndoOneClick = useCallback((index: number, result: FileEditResult) => {
    void handleUndoOne(index, result)
  }, [handleUndoOne])

  const pendingCount = effectiveItemStates.filter((s) => s.status === "pending").length
  const anyBusy = effectiveItemStates.some((s) => s.status === "applying")

  if (pendingCount === 0 && !anyBusy && effectiveItemStates.every((s) => s.status !== "editing")) {
    return (
      <ProcessedEditsSummary
        edits={edits}
        states={effectiveItemStates}
        expandedItems={expandedItems}
        onToggleExpand={toggleExpand}
        onRetry={handleApplyOneClick}
        onUndo={onUndo ? handleUndoOneClick : undefined}
      />
    )
  }

  const originalTextLabel = t("chat.originalText")

  return (
    <div className="mt-2 rounded-md border border-warning/40 bg-warning/12 p-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0 text-sm font-medium text-warning-foreground">
          <FileText className="h-4 w-4 shrink-0" />
          <span className="truncate">{t("components.chat.fileEditPreview.suggestedEditsCount", { count: edits.length })}</span>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          {pendingCount > 1 && (
            <button
              type="button"
              disabled={anyBusy}
              aria-busy={anyBusy}
              onClick={() => void handleApplyAll()}
              className="inline-flex min-h-6 items-center gap-1 rounded-md border border-success/40 bg-success/15 px-2.5 py-1 text-xs font-medium text-success-foreground transition-colors duration-150 hover:bg-success/25 disabled:cursor-not-allowed disabled:opacity-50 shrink-0"
            >
              {anyBusy ? <Loader2 className="h-3 w-3 animate-spin shrink-0" /> : <Check className="h-3 w-3 shrink-0" />}
              {t("components.chat.fileEditPreview.applyAllCount", { count: pendingCount })}
            </button>
          )}
          <button
            type="button"
            disabled={anyBusy}
            onClick={onDismiss}
            className="inline-flex min-h-6 items-center gap-1 rounded-md border px-2.5 py-1 text-xs text-muted-foreground hover:bg-accent disabled:opacity-50 shrink-0"
          >
            <X className="h-3 w-3 shrink-0" />
            {t("components.chat.fileEditPreview.dismissAll")}
          </button>
        </div>
      </div>

      <div className="mt-2 space-y-2">
        {edits.map((edit, i) => (
          <EditItemCardRow
            key={`${edit.filePath}-${edit.search.slice(0, 16)}-${i}`}
            edit={edit}
            index={i}
            state={effectiveItemStates[i]}
            expanded={expandedItems.has(i)}
            anyBusy={anyBusy}
            originalTextLabel={originalTextLabel}
            onToggleExpand={toggleExpand}
            onApply={handleApplyOneClick}
            onEdit={handleEditOne}
            onDismiss={handleDismissOne}
            onEditDraftChange={handleEditDraftChange}
            onSaveEdit={handleSaveEdit}
            onCancelEdit={handleCancelEdit}
          />
        ))}
      </div>

      <div className="mt-2 flex items-center gap-1 text-xs text-warning-foreground">
        <AlertCircle className="h-3 w-3 shrink-0" />
        {t("components.chat.fileEditPreview.footerHint")}
      </div>
    </div>
  )
})
