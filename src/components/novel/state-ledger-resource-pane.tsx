// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * state-ledger-resource-pane.tsx — 物品归属与数量流水台账 + 跨章硬对账预览（Candidate-first，零硬编码 CJK）。
 */

import { useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  PackagePlus,
  RefreshCw,
  Save,
  X,
} from "lucide-react"
import type {
  ResourceEntry,
  ResourceLedgerReconcileResult,
} from "@/lib/novel/memory"
import type {
  NewResourceTransferPayload,
  ResourceTransferKind,
} from "./state-ledger-model"

export interface StateLedgerResourcePaneProps {
  readonly entries: readonly ResourceEntry[]
  readonly holderFilter: string | null
  readonly availableHolders: readonly string[]
  readonly onHolderFilterChange: (holder: string | null) => void
  readonly saving: boolean
  readonly readOnly?: boolean
  readonly reconciling: boolean
  readonly reconcilePreview: ResourceLedgerReconcileResult | null
  readonly onRecordEvent: (payload: NewResourceTransferPayload) => Promise<boolean>
  readonly onRunReconcile: () => Promise<void>
  readonly onApplyReconcile: () => Promise<void>
  readonly onDismissReconcile: () => void
  readonly onJumpChapter: (chapter: number) => void
}

interface ResourceFormDraft {
  item: string
  chapter: string
  fromHolder: string
  toHolder: string
  kind: ResourceTransferKind
  delta: string
  unit: string
  evidence: string
}

function emptyResourceDraft(defaultHolder?: string): ResourceFormDraft {
  return {
    item: "",
    chapter: "1",
    fromHolder: "",
    toHolder: defaultHolder ?? "",
    kind: "gain",
    delta: "1",
    unit: "",
    evidence: "",
  }
}

function ReconcilePreviewBanner({
  preview,
  saving,
  onApply,
  onDismiss,
  onJumpChapter,
}: {
  readonly preview: ResourceLedgerReconcileResult
  readonly saving: boolean
  readonly onApply: () => void
  readonly onDismiss: () => void
  readonly onJumpChapter: (chapter: number) => void
}) {
  const { t } = useTranslation()
  return (
    <section
      data-testid="resource-reconcile-preview"
      className={`editorial-paper-sheet flex flex-col gap-2.5 border p-3.5 ${
        preview.ok ? "border-success/45 bg-success/5" : "border-warning/55 bg-warning/5"
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
          {preview.ok ? (
            <CheckCircle2 className="h-4 w-4 text-success-foreground" />
          ) : (
            <AlertTriangle className="h-4 w-4 text-warning-foreground" />
          )}
          <span>
            {preview.ok
              ? t("visualStudio.stateLedger.reconcilePassed", {
                  checked: preview.checkedPairs,
                  entries: preview.updatedStore.entries.length,
                })
              : t("visualStudio.stateLedger.reconcileFoundIssues", {
                  count: preview.discrepancies.length,
                  checked: preview.checkedPairs,
                })}
          </span>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            data-testid="resource-reconcile-apply"
            disabled={saving}
            onClick={onApply}
            className="inline-flex items-center gap-1 rounded-full bg-primary px-3 py-1 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
          >
            <Save className="h-3 w-3" />
            <span>{t("visualStudio.stateLedger.applyReconcile")}</span>
          </button>
          <button
            type="button"
            onClick={onDismiss}
            className="rounded-full border border-border px-2.5 py-1 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            {t("common.close")}
          </button>
        </div>
      </div>

      {preview.discrepancies.length > 0 && (
        <ul className="space-y-1.5 text-xs">
          {preview.discrepancies.slice(0, 8).map((d) => (
            <li
              key={d.ref}
              className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-warning/35 bg-background/80 px-2.5 py-1.5"
            >
              <span className="min-w-0 flex-1 text-foreground">
                <strong>{d.subject}</strong> · {d.resource}: {d.message}
              </span>
              <button
                type="button"
                onClick={() => onJumpChapter(d.chapter)}
                className="shrink-0 text-[0.6875rem] font-medium text-primary hover:underline"
              >
                {t("visualStudio.stateLedger.chapterStamp", { chapter: d.chapter })}
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

function ResourceEventForm({
  draft,
  saving,
  onChange,
  onSubmit,
  onCancel,
}: {
  readonly draft: ResourceFormDraft
  readonly saving: boolean
  readonly onChange: (next: ResourceFormDraft) => void
  readonly onSubmit: () => void
  readonly onCancel: () => void
}) {
  const { t } = useTranslation()
  const kinds: readonly ResourceTransferKind[] = ["gain", "loss", "transfer", "stock"]
  const inputCls = "rounded-md border border-border bg-background px-2.5 py-1.5 text-xs text-foreground"

  return (
    <div data-testid="resource-event-form" className="editorial-paper-sheet flex flex-col gap-3 p-4">
      <div className="flex items-center justify-between border-b border-border/60 pb-2">
        <h3 className="text-sm font-semibold text-foreground">{t("visualStudio.stateLedger.recordItemEventTitle")}</h3>
        <button type="button" onClick={onCancel} aria-label={t("common.cancel")} className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground">
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
        <label className="flex flex-col gap-1 text-xs">
          <span className="font-medium text-muted-foreground">{t("visualStudio.stateLedger.fieldItemName")}</span>
          <input type="text" data-testid="resource-form-item" value={draft.item} onChange={(e) => onChange({ ...draft, item: e.target.value })} placeholder={t("visualStudio.stateLedger.fieldItemPlaceholder")} className={inputCls} />
        </label>
        <label className="flex flex-col gap-1 text-xs">
          <span className="font-medium text-muted-foreground">{t("visualStudio.stateLedger.fieldEventKind")}</span>
          <select data-testid="resource-form-kind" value={draft.kind} onChange={(e) => onChange({ ...draft, kind: e.target.value as ResourceTransferKind })} className={inputCls}>
            {kinds.map((k) => (
              <option key={k} value={k}>{t(`visualStudio.stateLedger.eventKind.${k}`)}</option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-xs">
          <span className="font-medium text-muted-foreground">{t("visualStudio.stateLedger.fieldChapter")}</span>
          <input type="number" min={1} data-testid="resource-form-chapter" value={draft.chapter} onChange={(e) => onChange({ ...draft, chapter: e.target.value })} className={`${inputCls} tabular-nums`} />
        </label>
        <label className="flex flex-col gap-1 text-xs">
          <span className="font-medium text-muted-foreground">{t("visualStudio.stateLedger.fieldFromHolder")}</span>
          <input type="text" data-testid="resource-form-from" value={draft.fromHolder} onChange={(e) => onChange({ ...draft, fromHolder: e.target.value })} className={inputCls} />
        </label>
        <label className="flex flex-col gap-1 text-xs">
          <span className="font-medium text-muted-foreground">{t("visualStudio.stateLedger.fieldToHolder")}</span>
          <input type="text" data-testid="resource-form-to" value={draft.toHolder} onChange={(e) => onChange({ ...draft, toHolder: e.target.value })} className={inputCls} />
        </label>
        <div className="grid grid-cols-2 gap-2">
          <label className="flex flex-col gap-1 text-xs">
            <span className="font-medium text-muted-foreground">
              {draft.kind === "stock" ? t("visualStudio.stateLedger.fieldStockBalance") : t("visualStudio.stateLedger.fieldAmount")}
            </span>
            <input
              type="number"
              data-testid="resource-form-delta"
              disabled={draft.kind === "transfer"}
              value={draft.kind === "transfer" ? "" : draft.delta}
              onChange={(e) => onChange({ ...draft, delta: e.target.value })}
              className={`${inputCls} tabular-nums disabled:opacity-50`}
            />
          </label>
          <label className="flex flex-col gap-1 text-xs">
            <span className="font-medium text-muted-foreground">{t("visualStudio.stateLedger.fieldUnit")}</span>
            <input type="text" data-testid="resource-form-unit" value={draft.unit} onChange={(e) => onChange({ ...draft, unit: e.target.value })} placeholder={t("visualStudio.stateLedger.fieldUnitPlaceholder")} className={inputCls} />
          </label>
        </div>
        <label className="flex flex-col gap-1 text-xs sm:col-span-3">
          <span className="font-medium text-muted-foreground">{t("visualStudio.stateLedger.fieldEvidence")}</span>
          <input type="text" value={draft.evidence} onChange={(e) => onChange({ ...draft, evidence: e.target.value })} placeholder={t("visualStudio.stateLedger.fieldEvidencePlaceholder")} className={inputCls} />
        </label>
      </div>

      <div className="flex justify-end gap-2">
        <button type="button" onClick={onCancel} className="rounded-md border border-border px-3 py-1.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground">
          {t("common.cancel")}
        </button>
        <button type="button" data-testid="resource-form-submit" disabled={saving || !draft.item.trim()} onClick={onSubmit} className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50">
          <Save className="h-3.5 w-3.5" />
          <span>{t("common.save")}</span>
        </button>
      </div>
    </div>
  )
}

function ResourceEntryCard({
  entry,
  readOnly,
  onAddTransfer,
  onJumpChapter,
}: {
  readonly entry: ResourceEntry
  readonly readOnly?: boolean
  readonly onAddTransfer: () => void
  readonly onJumpChapter: (chapter: number) => void
}) {
  const { t } = useTranslation()
  return (
    <article data-testid={`resource-card-${entry.item}`} className="editorial-paper-sheet flex flex-col gap-2.5 p-3.5">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="truncate text-sm font-semibold text-foreground">{entry.item}</h3>
            {entry.currentBalance !== undefined && (
              <span className="rounded-full bg-primary/10 px-2 py-0.5 text-[0.6875rem] font-semibold tabular-nums text-primary">
                {entry.currentBalance}{entry.unit ?? ""}
              </span>
            )}
          </div>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {entry.currentHolder
              ? t("visualStudio.stateLedger.currentHolderLabel", { holder: entry.currentHolder })
              : t("visualStudio.stateLedger.unownedLabel")}
          </p>
        </div>
        <button
          type="button"
          disabled={readOnly}
          onClick={onAddTransfer}
          className="shrink-0 rounded-full border border-border/80 px-2.5 py-0.5 text-[0.6875rem] text-muted-foreground hover:border-primary/40 hover:text-primary disabled:cursor-not-allowed disabled:opacity-40"
        >
          {t("visualStudio.stateLedger.addTransfer")}
        </button>
      </div>

      <ol className="space-y-1.5 border-l-2 border-border/75 pl-3 text-xs">
        {entry.transferHistory.length === 0 ? (
          <li className="text-muted-foreground">
            {t("visualStudio.stateLedger.acquiredAt", { chapter: entry.acquiredChapter })}
          </li>
        ) : (
          entry.transferHistory.slice(-6).map((tr, idx) => (
            <li key={`${entry.item}-${tr.fromChapter}-${idx}`} className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5 text-foreground">
                <button
                  type="button"
                  onClick={() => onJumpChapter(tr.fromChapter)}
                  className="rounded bg-secondary px-1.5 py-0.5 text-[0.625rem] font-medium tabular-nums text-foreground hover:bg-primary/15 hover:text-primary"
                >
                  Ch.{tr.fromChapter}
                </button>
                {tr.kind && (
                  <span className="rounded border border-border/70 px-1.5 py-0.5 text-[0.625rem] text-muted-foreground">
                    {t(`visualStudio.stateLedger.eventKind.${tr.kind}`)}
                  </span>
                )}
                {tr.fromHolder && <span>{tr.fromHolder}</span>}
                {tr.fromHolder && tr.toHolder && <ArrowRight className="h-3 w-3 text-muted-foreground" />}
                {tr.toHolder && <span className="font-medium">{tr.toHolder}</span>}
                {tr.delta !== undefined && tr.delta !== 0 && (
                  <span className={`tabular-nums font-medium ${tr.delta > 0 ? "text-success-foreground" : "text-destructive"}`}>
                    {tr.delta > 0 ? `+${tr.delta}` : tr.delta}{tr.unit ?? entry.unit ?? ""}
                  </span>
                )}
                {tr.kind === "stock" && tr.stockBalance !== undefined && (
                  <span className="tabular-nums font-medium text-primary">
                    ={tr.stockBalance}{tr.unit ?? entry.unit ?? ""}
                  </span>
                )}
              </div>
              {tr.evidence && <span className="truncate text-[0.6875rem] text-muted-foreground">{tr.evidence}</span>}
            </li>
          ))
        )}
      </ol>
    </article>
  )
}

function ResourcePaneToolbar({
  holderFilter,
  availableHolders,
  onHolderFilterChange,
  reconciling,
  readOnly,
  onRunReconcile,
  onOpenNewEvent,
}: {
  readonly holderFilter: string | null
  readonly availableHolders: readonly string[]
  readonly onHolderFilterChange: (holder: string | null) => void
  readonly reconciling: boolean
  readonly readOnly: boolean
  readonly onRunReconcile: () => void
  readonly onOpenNewEvent: () => void
}) {
  const { t } = useTranslation()
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          onClick={() => onHolderFilterChange(null)}
          className={`rounded-full border px-2.5 py-1 text-xs ${
            holderFilter === null
              ? "border-primary/50 bg-primary/10 font-medium text-primary"
              : "border-border/70 bg-background/60 text-muted-foreground hover:bg-accent/50"
          }`}
        >
          {t("visualStudio.stateLedger.allHolders")}
        </button>
        {availableHolders.slice(0, 8).map((holder) => (
          <button
            key={holder}
            type="button"
            onClick={() => onHolderFilterChange(holderFilter === holder ? null : holder)}
            className={`rounded-full border px-2.5 py-1 text-xs ${
              holderFilter === holder
                ? "border-primary/50 bg-primary/10 font-medium text-primary"
                : "border-border/70 bg-background/60 text-muted-foreground hover:bg-accent/50"
            }`}
          >
            {holder}
          </button>
        ))}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          data-testid="resource-run-reconcile"
          disabled={reconciling || readOnly}
          onClick={onRunReconcile}
          className="inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-3 py-1.5 text-xs font-medium text-foreground hover:bg-accent/60 disabled:opacity-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${reconciling ? "animate-spin" : ""}`} />
          <span>{t("visualStudio.stateLedger.scanReconcile")}</span>
        </button>
        <button
          type="button"
          data-testid="resource-add-event"
          disabled={readOnly}
          onClick={onOpenNewEvent}
          className="inline-flex items-center gap-1.5 rounded-full bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-45"
        >
          <PackagePlus className="h-3.5 w-3.5" />
          <span>{t("visualStudio.stateLedger.recordItemEvent")}</span>
        </button>
      </div>
    </div>
  )
}

export function StateLedgerResourcePane({
  entries,
  holderFilter,
  availableHolders,
  onHolderFilterChange,
  saving,
  readOnly = false,
  reconciling,
  reconcilePreview,
  onRecordEvent,
  onRunReconcile,
  onApplyReconcile,
  onDismissReconcile,
  onJumpChapter,
}: StateLedgerResourcePaneProps) {
  const { t } = useTranslation()
  const [formDraft, setFormDraft] = useState<ResourceFormDraft | null>(null)

  useEffect(() => {
    if (readOnly) setFormDraft(null)
  }, [readOnly])

  const handleSubmit = async () => {
    if (!formDraft || !formDraft.item.trim()) return
    const chapter = Number.parseInt(formDraft.chapter, 10)
    const parsedNum = Number.parseFloat(formDraft.delta)
    const numericVal = Number.isFinite(parsedNum) ? parsedNum : undefined
    const ok = await onRecordEvent({
      item: formDraft.item.trim(),
      chapter: Number.isFinite(chapter) && chapter > 0 ? chapter : 1,
      fromHolder: formDraft.fromHolder,
      toHolder: formDraft.toHolder,
      kind: formDraft.kind,
      ...(formDraft.kind === "stock"
        ? { stockBalance: numericVal }
        : formDraft.kind === "transfer"
          ? {}
          : { delta: numericVal }),
      unit: formDraft.unit,
      evidence: formDraft.evidence,
    })
    if (ok) setFormDraft(null)
  }

  return (
    <div className="flex flex-col gap-3" data-testid="state-ledger-resources-pane">
      <ResourcePaneToolbar
        holderFilter={holderFilter}
        availableHolders={availableHolders}
        onHolderFilterChange={onHolderFilterChange}
        reconciling={reconciling}
        readOnly={readOnly}
        onRunReconcile={() => {
          void onRunReconcile()
        }}
        onOpenNewEvent={() => setFormDraft(emptyResourceDraft(holderFilter ?? undefined))}
      />

      {reconcilePreview && (
        <ReconcilePreviewBanner
          preview={reconcilePreview}
          saving={saving || readOnly}
          onApply={() => {
            void onApplyReconcile()
          }}
          onDismiss={onDismissReconcile}
          onJumpChapter={onJumpChapter}
        />
      )}

      {formDraft && (
        <ResourceEventForm
          draft={formDraft}
          saving={saving}
          onChange={setFormDraft}
          onSubmit={() => {
            void handleSubmit()
          }}
          onCancel={() => setFormDraft(null)}
        />
      )}

      {entries.length === 0 ? (
        <div className="editorial-paper-sheet flex flex-col items-center justify-center gap-2 p-8 text-center">
          <p className="text-sm font-medium text-foreground">{t("visualStudio.stateLedger.emptyItemsTitle")}</p>
          <p className="max-w-md text-xs text-muted-foreground">{t("visualStudio.stateLedger.emptyItemsDesc")}</p>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3 @xl/main:grid-cols-2">
          {entries.map((entry, idx) => (
            <ResourceEntryCard
              key={`${entry.currentHolder}|${entry.item}|${entry.acquiredChapter}|${idx}`}
              entry={entry}
              readOnly={readOnly}
              onJumpChapter={onJumpChapter}
              onAddTransfer={() =>
                setFormDraft({
                  item: entry.item,
                  chapter: String(Math.max(1, entry.lastAuditedChapter ?? entry.acquiredChapter)),
                  fromHolder: entry.currentHolder,
                  toHolder: entry.currentHolder,
                  kind: "transfer",
                  delta: "",
                  unit: entry.unit ?? "",
                  evidence: "",
                })
              }
            />
          ))}
        </div>
      )}
    </div>
  )
}
