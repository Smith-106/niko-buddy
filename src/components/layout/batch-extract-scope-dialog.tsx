// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import type { Dispatch, SetStateAction } from "react"
import type { TFunction } from "i18next"
import { Loader2 } from "lucide-react"
import { useTranslation } from "react-i18next"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import type {
  BatchAcceptOutcome,
  BatchExtractQueueState,
  BatchExtractScopeMode,
  SnapshotScanResult,
} from "@/lib/novel/snapshot-scanner"
import { useImportProgressStore, type ImportProgressTask } from "@/stores/import-progress-store"
import { BatchDuplicateConflictCard } from "./knowledge-tree-menus"
import type {
  BatchExtractPreviewData,
  BatchPendingConfirm,
  BatchRunningAction,
} from "./use-batch-extract-dialog"

export interface BatchExtractScopeDialogProps {
  open: boolean
  projectPath: string
  /** 右键命中的章号（仅作提示，不改变范围语义）。 */
  seedChapter?: number | null
  onClose: () => void
}

/** 解析可选章号边界输入，非正数或空白返回 null。 */
export function parseOptionalChapterBound(raw: string): number | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const parsed = Number(trimmed)
  if (!Number.isFinite(parsed) || parsed < 1) return null
  return Math.floor(parsed)
}

export function formatBatchOutcomeText(outcome: BatchAcceptOutcome, t: TFunction): string {
  if (outcome.status === "uncertain") {
    return t("extract.batchReceiptUncertain", { chapter: outcome.chapterNumber, reason: outcome.reason })
  }
  if (outcome.status === "verified") {
    return t("extract.batchReceiptVerified", { chapter: outcome.chapterNumber })
  }
  if ("receipt" in outcome && outcome.receipt) {
    return t("extract.batchReceiptPartial", { chapter: outcome.chapterNumber })
  }
  const base = t("extract.batchReceiptFailed", { chapter: outcome.chapterNumber })
  return "reason" in outcome && outcome.reason ? `${base}（${outcome.reason}）` : base
}

interface BatchScopeConfigFieldsProps {
  scan: SnapshotScanResult | null
  preview: BatchExtractPreviewData
  seedChapter?: number | null
  mode: BatchExtractScopeMode | null
  setMode: Dispatch<SetStateAction<BatchExtractScopeMode | null>>
  skipExisting: boolean
  setSkipExisting: Dispatch<SetStateAction<boolean>>
  force: boolean
  setForce: Dispatch<SetStateAction<boolean>>
  startChapterInput: string
  setStartChapterInput: Dispatch<SetStateAction<string>>
  endChapterInput: string
  setEndChapterInput: Dispatch<SetStateAction<string>>
  rangeInvalid: boolean
  budget: number
  budgetMax: number
  setBudget: Dispatch<SetStateAction<number>>
  busy: boolean
}

interface BatchScopeRangeFieldsProps {
  startChapterInput: string
  setStartChapterInput: Dispatch<SetStateAction<string>>
  endChapterInput: string
  setEndChapterInput: Dispatch<SetStateAction<string>>
  rangeInvalid: boolean
  busy: boolean
}

function BatchScopeRangeFields({
  startChapterInput, setStartChapterInput, endChapterInput, setEndChapterInput, rangeInvalid, busy,
}: BatchScopeRangeFieldsProps) {
  const { t } = useTranslation()
  return (
    <div className="space-y-1.5">
      <div className="text-xs font-medium text-foreground">
        {t("extract.batchRangeLabel", { defaultValue: "章节范围（可选，留空表示不限）" })}
      </div>
      <div className="flex items-center gap-2">
        <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <span>{t("extract.batchRangeStart", { defaultValue: "起始章" })}</span>
          <input
            type="number" data-testid="batch-range-start" min={1} disabled={busy}
            aria-label={t("extract.batchRangeStart", { defaultValue: "起始章" })}
            placeholder={t("extract.batchRangePlaceholder", { defaultValue: "不限" })}
            className="w-20 rounded border bg-background px-2 py-1 text-xs text-foreground"
            value={startChapterInput} onChange={(event) => setStartChapterInput(event.target.value)}
          />
        </label>
        <span className="text-xs text-muted-foreground">—</span>
        <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <span>{t("extract.batchRangeEnd", { defaultValue: "结束章" })}</span>
          <input
            type="number" data-testid="batch-range-end" min={1} disabled={busy}
            aria-label={t("extract.batchRangeEnd", { defaultValue: "结束章" })}
            placeholder={t("extract.batchRangePlaceholder", { defaultValue: "不限" })}
            className="w-20 rounded border bg-background px-2 py-1 text-xs text-foreground"
            value={endChapterInput} onChange={(event) => setEndChapterInput(event.target.value)}
          />
        </label>
      </div>
      {rangeInvalid ? (
        <p role="alert" className="text-xs text-destructive">
          {t("extract.batchRangeInvalid", { defaultValue: "起始章号不能大于结束章号" })}
        </p>
      ) : null}
    </div>
  )
}

function BatchScopeConfigFields(props: BatchScopeConfigFieldsProps) {
  const { t } = useTranslation()
  const {
    scan, preview, seedChapter, mode, setMode, skipExisting, setSkipExisting,
    force, setForce, startChapterInput, setStartChapterInput, endChapterInput,
    setEndChapterInput, rangeInvalid, budget, budgetMax, setBudget, busy,
  } = props

  return (
    <>
      <div className="text-xs text-muted-foreground">
        {t("extract.batchPendingCount", { count: scan?.pending.length ?? 0 })}
        {scan?.excluded && (scan.excluded.invalid + scan.excluded.nonFinal + scan.excluded.unreadable + scan.excluded.duplicateChapters.length > 0)
          ? ` · ${t("extract.batchScanExcluded", {
              invalid: scan.excluded.invalid,
              nonFinal: scan.excluded.nonFinal,
              unreadable: scan.excluded.unreadable,
              duplicates: scan.excluded.duplicateChapters.length,
            })}`
          : null}
        {typeof seedChapter === "number" && preview.chapters.includes(seedChapter) ? ` · ${t("extract.batchSeedHint", { chapter: seedChapter })}` : null}
      </div>

      <label className="flex items-center gap-2">
        <input
          type="radio"
          name="batch-extract-scope"
          checked={mode === "missing"}
          onChange={() => setMode("missing")}
        />
        {t("extract.batchScopeMissing")}
      </label>
      <label className="flex items-center gap-2">
        <input
          type="radio"
          name="batch-extract-scope"
          checked={mode === "all"}
          onChange={() => setMode("all")}
        />
        {t("extract.batchScopeAll")}
      </label>

      <label className={`flex items-center gap-2 ${mode === "missing" ? "opacity-50" : ""}`}>
        <input
          type="checkbox"
          checked={skipExisting}
          disabled={mode === "missing"}
          onChange={(event) => setSkipExisting(event.target.checked)}
        />
        {t("extract.batchSkipExisting")}
      </label>
      <label className={`flex items-center gap-2 ${mode === "missing" ? "opacity-50" : ""}`}>
        <input
          type="checkbox"
          checked={force}
          disabled={mode === "missing"}
          onChange={(event) => setForce(event.target.checked)}
        />
        {t("extract.batchForce")}
      </label>

      <BatchScopeRangeFields
        startChapterInput={startChapterInput}
        setStartChapterInput={setStartChapterInput}
        endChapterInput={endChapterInput}
        setEndChapterInput={setEndChapterInput}
        rangeInvalid={rangeInvalid}
        busy={busy}
      />

      <label className="flex items-center gap-2">
        {t("extract.batchBudget")}
        <input
          type="number"
          data-testid="batch-budget-input"
          aria-label={t("extract.batchBudget")}
          className="w-20 rounded border bg-background px-2 py-1 text-xs"
          min={1}
          max={Math.max(1, budgetMax)}
          value={budget}
          onChange={(event) => {
            const raw = event.target.value.trim() === "" ? Number.NaN : Number(event.target.value)
            if (!Number.isFinite(raw)) return
            const maxBudget = Math.max(1, budgetMax)
            setBudget(Math.min(maxBudget, Math.max(1, Math.trunc(raw))))
          }}
        />
      </label>

      <div className="rounded bg-muted/40 px-2 py-1.5 text-xs text-muted-foreground">
        {t("extract.batchSummary", {
          count: preview.plan.admitted.length,
          skipped: preview.ledger.skipped,
        })}
        {preview.ledger.exhausted ? ` · ${t("extract.batchBudgetExceeded", { budget: preview.ledger.budget })}` : null}
      </div>
    </>
  )
}

interface BatchScopeDraftBannersProps {
  readyCount: number
  uncertainCount: number
  activeConfirm: BatchPendingConfirm
  activeConfirmText: string
  busy: boolean
  scanning: boolean
  running: BatchRunningAction
  setPendingConfirm: Dispatch<SetStateAction<BatchPendingConfirm>>
  onAccept: () => void
  onDiscard: () => void
  onResetCorrupt: () => void
  onSetAside: () => void
}

function BatchScopeDraftBanners(props: BatchScopeDraftBannersProps) {
  const { t } = useTranslation()
  const {
    readyCount, uncertainCount, activeConfirm, activeConfirmText, busy, scanning, running,
    setPendingConfirm, onAccept, onDiscard, onResetCorrupt, onSetAside,
  } = props

  return (
    <>
      {readyCount > 0 ? (
        <div className="flex flex-wrap items-center gap-2 rounded border border-dashed px-2 py-1.5 text-xs">
          <span>{t("extract.batchDraftPending", { count: readyCount })}</span>
          <span className="text-muted-foreground">{t("extract.batchReadyBlock")}</span>
          <Button type="button" size="sm" variant="outline" className="h-6 px-2 text-xs" disabled={busy || scanning} onClick={onAccept}>
            {running === "accept" ? t("extract.batchAcceptWorking") : t("extract.batchAccept")}
          </Button>
          <Button type="button" size="sm" variant="ghost" className="h-6 px-2 text-xs" disabled={busy || scanning} onClick={() => setPendingConfirm("discard")}>
            {t("extract.batchDiscard")}
          </Button>
        </div>
      ) : null}

      {uncertainCount > 0 ? (
        <div className="flex flex-wrap items-center gap-2 rounded border border-dashed px-2 py-1.5 text-xs">
          <span>{t("extract.batchReviewInterrupted", { count: uncertainCount })}</span>
          <Button type="button" size="sm" variant="outline" className="h-6 px-2 text-xs" disabled={busy || scanning} onClick={() => setPendingConfirm("setAside")}>
            {t("extract.batchSetAside")}
          </Button>
        </div>
      ) : null}

      {activeConfirm ? (
        <div
          data-testid="batch-extract-inline-confirm"
          role="alertdialog"
          data-inline-alert="true"
          aria-label={activeConfirmText}
          onKeyDown={(event) => {
            if (event.key === "Escape" && !busy) {
              event.preventDefault()
              event.stopPropagation()
              setPendingConfirm(null)
            }
          }}
          className="space-y-2 rounded border border-destructive/40 bg-destructive/5 px-2.5 py-2 text-xs"
        >
          <p className="text-foreground">{activeConfirmText}</p>
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-6 px-2 text-xs"
              disabled={busy}
              onClick={() => setPendingConfirm(null)}
            >
              {t("common.cancel")}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="destructive"
              className="h-6 px-2 text-xs"
              disabled={busy || scanning}
              onClick={() => {
                if (activeConfirm === "discard") onDiscard()
                else if (activeConfirm === "resetCorrupt") onResetCorrupt()
                else onSetAside()
              }}
            >
              {t("common.confirm")}
            </Button>
          </div>
        </div>
      ) : null}
    </>
  )
}

interface BatchExtractProgressBarProps {
  batchTask: ImportProgressTask | undefined
  preview: BatchExtractPreviewData | null
  queue: BatchExtractQueueState | null
  running: BatchRunningAction
}

function BatchExtractProgressBar({ batchTask, preview, queue, running }: BatchExtractProgressBarProps) {
  const { t } = useTranslation()
  const showBatchProgress = batchTask?.status === "running" || running === "extract"
  if (!showBatchProgress) return null

  const progressTotal = batchTask?.total ?? preview?.plan.admitted.length ?? 0
  const progressCompleted = batchTask?.completed ?? 0
  const progressFailed = queue?.failed ?? 0
  const progressPercent = progressTotal > 0 ? Math.min(100, Math.round((progressCompleted / progressTotal) * 100)) : 0
  const cancelling = Boolean(batchTask?.cancelling)

  return (
    <div
      data-testid="batch-extract-progress"
      className="space-y-1.5 rounded border bg-muted/40 px-2.5 py-2 text-xs"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="truncate text-foreground">
          {t("extract.batchProgressStatus", {
            completed: progressCompleted,
            total: progressTotal,
            failed: progressFailed,
            defaultValue: `正在提取 ${progressCompleted}/${progressTotal}（失败 ${progressFailed}）`,
          })}
          {batchTask?.currentTitle ? ` · ${batchTask.currentTitle}` : ""}
        </span>
        {batchTask?.status === "running" ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-testid="batch-extract-cancel"
            className="h-6 shrink-0 px-2 text-xs"
            disabled={cancelling}
            onClick={() => useImportProgressStore.getState().cancelTask(batchTask.id)}
          >
            {cancelling
              ? t("extract.batchCancelling", { defaultValue: "正在取消…" })
              : t("extract.batchCancel", { defaultValue: "取消" })}
          </Button>
        ) : null}
      </div>
      <div
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={Math.max(1, progressTotal)}
        aria-valuenow={progressCompleted}
        className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
      >
        <div
          className="h-full bg-primary transition-[width]"
          style={{ width: `${progressPercent}%` }}
        />
      </div>
    </div>
  )
}

interface BatchExtractReceiptSectionProps {
  outcomes: BatchAcceptOutcome[]
  onCopyReceipts: () => void
}

function BatchExtractReceiptSection({ outcomes, onCopyReceipts }: BatchExtractReceiptSectionProps) {
  const { t } = useTranslation()
  if (outcomes.length === 0) return null
  const outcomeKeyCounts = new Map<string, number>()

  return (
    <div className="space-y-1">
      <ul className="max-h-28 space-y-0.5 overflow-y-auto text-xs">
        {outcomes.map((outcome) => {
          const identity = JSON.stringify([outcome.path, outcome.chapterNumber, outcome.status, outcome.projectionReceipt?.extractionHistoryPath, "reason" in outcome ? outcome.reason : undefined])
          const occurrence = outcomeKeyCounts.get(identity) ?? 0
          outcomeKeyCounts.set(identity, occurrence + 1)
          return <li key={JSON.stringify([identity, occurrence])}>{formatBatchOutcomeText(outcome, t)}</li>
        })}
      </ul>
      <Button type="button" size="sm" variant="ghost" className="h-6 px-2 text-xs" onClick={onCopyReceipts}>
        {t("extract.batchCopyReceipts")}
      </Button>
    </div>
  )
}

export interface BatchExtractDialogBodyProps {
  open: boolean
  seedChapter?: number | null
  scanError: string | null
  corruptFingerprint: string | null
  scanning: boolean
  busy: boolean
  running: BatchRunningAction
  relocatingPath: string | null
  scan: SnapshotScanResult | null
  preview: BatchExtractPreviewData | null
  mode: BatchExtractScopeMode | null
  setMode: Dispatch<SetStateAction<BatchExtractScopeMode | null>>
  skipExisting: boolean
  setSkipExisting: Dispatch<SetStateAction<boolean>>
  force: boolean
  setForce: Dispatch<SetStateAction<boolean>>
  startChapterInput: string
  setStartChapterInput: Dispatch<SetStateAction<string>>
  endChapterInput: string
  setEndChapterInput: Dispatch<SetStateAction<string>>
  rangeInvalid: boolean
  budget: number
  budgetMax: number
  setBudget: Dispatch<SetStateAction<number>>
  readyCount: number
  uncertainCount: number
  activeConfirm: BatchPendingConfirm
  activeConfirmText: string
  setPendingConfirm: Dispatch<SetStateAction<BatchPendingConfirm>>
  outcomes: BatchAcceptOutcome[]
  batchTask: ImportProgressTask | undefined
  queue: BatchExtractQueueState | null
  statusMessage: string
  onClose: () => void
  onLocateDuplicate: (filePath: string) => void
  onRelocateDuplicate: (filePath: string, chapterNumber: number) => void
  onAccept: () => void
  onDiscard: () => void
  onResetCorrupt: () => void
  onSetAside: () => void
  onCopyReceipts: () => void
  onStart: () => void
  onOpenBookOptimization?: () => void
}

export function BatchExtractDialogBody(props: BatchExtractDialogBodyProps) {
  const { t } = useTranslation()
  const {
    open, seedChapter, scanError, corruptFingerprint, scanning, busy, running, relocatingPath,
    scan, preview, mode, setMode, skipExisting, setSkipExisting, force, setForce,
    startChapterInput, setStartChapterInput, endChapterInput, setEndChapterInput, rangeInvalid,
    budget, budgetMax, setBudget, readyCount, uncertainCount, activeConfirm, activeConfirmText,
    setPendingConfirm, outcomes, batchTask, queue, statusMessage, onClose, onLocateDuplicate,
    onRelocateDuplicate, onAccept, onDiscard, onResetCorrupt, onSetAside, onCopyReceipts, onStart,
    onOpenBookOptimization,
  } = props

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next && !busy) onClose() }}>
      <DialogContent
        data-testid="batch-extract-scope-dialog"
        className="max-h-[85vh] w-[calc(100%-2rem)] max-w-[26rem] overflow-y-auto p-4 text-sm sm:max-w-[26rem]"
        closeLabel={t("common.close")}
        showCloseButton={!busy}
      >
        <DialogTitle className="pr-7 text-sm">{t("extract.batchTitle")}</DialogTitle>
        <DialogDescription>{t("extract.batchDraftFirst")}</DialogDescription>

        {scanError ? <p role="alert" className="text-xs text-destructive">{scanError}</p> : null}
        {corruptFingerprint ? (
          <Button type="button" size="sm" variant="outline" disabled={busy || scanning} onClick={() => setPendingConfirm("resetCorrupt")}>
            {t("extract.batchResetCorrupt")}
          </Button>
        ) : null}

        {scanning ? (
          <div className="flex items-center gap-2 py-6 text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" />
            {t("extract.batchScanning")}
          </div>
        ) : preview ? (
          <div className="space-y-3">
            <BatchScopeConfigFields
              scan={scan} preview={preview} seedChapter={seedChapter} mode={mode} setMode={setMode}
              skipExisting={skipExisting} setSkipExisting={setSkipExisting} force={force} setForce={setForce}
              startChapterInput={startChapterInput} setStartChapterInput={setStartChapterInput}
              endChapterInput={endChapterInput} setEndChapterInput={setEndChapterInput}
              rangeInvalid={rangeInvalid} budget={budget} budgetMax={budgetMax} setBudget={setBudget} busy={busy}
            />

            {scan?.excluded && scan.excluded.duplicateChapters.length > 0 ? (
              <BatchDuplicateConflictCard
                duplicateChapters={scan.excluded.duplicateChapters}
                duplicateChapterPaths={scan.excluded.duplicateChapterPaths}
                busy={busy || scanning}
                relocatingPath={relocatingPath}
                onLocateFile={onLocateDuplicate}
                onRelocateDuplicate={onRelocateDuplicate}
              />
            ) : null}

            {scan && scan.errors.length > 0 ? (
              <ul className="max-h-20 space-y-0.5 overflow-y-auto text-xs text-destructive">
                {[...new Set(scan.errors)].map((error) => <li key={error}>{error}</li>)}
              </ul>
            ) : null}
          </div>
        ) : null}

        <BatchScopeDraftBanners
          readyCount={readyCount} uncertainCount={uncertainCount} activeConfirm={activeConfirm}
          activeConfirmText={activeConfirmText} busy={busy} scanning={scanning} running={running}
          setPendingConfirm={setPendingConfirm} onAccept={onAccept} onDiscard={onDiscard}
          onResetCorrupt={onResetCorrupt} onSetAside={onSetAside}
        />

        <BatchExtractReceiptSection outcomes={outcomes} onCopyReceipts={onCopyReceipts} />
        <BatchExtractProgressBar batchTask={batchTask} preview={preview} queue={queue} running={running} />

        <p role="status" aria-atomic="true" className="min-h-4 text-xs text-muted-foreground">{statusMessage}</p>

        <div className="mt-2 flex flex-wrap items-center justify-end gap-2">
          {onOpenBookOptimization ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy}
              data-testid="batch-extract-open-book-optimization"
              onClick={onOpenBookOptimization}
              className="mr-auto"
            >
              {t("extract.batchGoBookOptimization")}
            </Button>
          ) : null}
          <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={onClose}>
            {t("common.close")}
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={busy || readyCount > 0 || uncertainCount > 0 || scanning || !preview || preview.plan.admitted.length === 0}
            onClick={onStart}
          >
            {running === "extract" ? t("extract.batchRunningShort") : t("extract.batchStart")}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
