// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 世界蓝图交叉引用原位 CRUD 与通用行内两步删除确认徽章（InlineDeleteConfirmChip）。
 */

import { useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import { ArrowUpRight, Check, Pencil, Plus, Trash2, X } from "lucide-react"
import {
  WORLD_LAYERS,
  type WorldBlueprint,
  type WorldLayer,
} from "@/lib/novel/canon"
import {
  validateCrossRefInput,
  type WorldCrossRef,
} from "./world-library-helpers"

export function InlineDeleteConfirmChip({
  ariaLabel,
  confirmTestId,
  saving,
  onConfirm,
  onCancel,
}: {
  readonly ariaLabel: string
  readonly confirmTestId: string
  readonly saving: boolean
  readonly onConfirm: () => void
  readonly onCancel: () => void
}) {
  const { t } = useTranslation()
  return (
    <span
      role="alertdialog"
      aria-label={ariaLabel}
      onKeyDown={(e) => {
        if (e.key === "Escape" && !saving) {
          e.stopPropagation()
          onCancel()
        }
      }}
      className="inline-flex shrink-0 items-center gap-1 rounded-full bg-destructive/10 px-2 py-0.5 text-xs"
    >
      <span className="text-destructive">{t("novel.worldLibrary.confirmDeletePrompt")}</span>
      <button
        type="button"
        disabled={saving}
        data-testid={confirmTestId}
        onClick={onConfirm}
        className="editorial-press rounded-full bg-destructive px-2 py-0.5 text-xs font-semibold text-destructive-foreground disabled:opacity-50"
      >
        {t("novel.worldLibrary.delete")}
      </button>
      <button
        type="button"
        disabled={saving}
        onClick={onCancel}
        className="editorial-press rounded-full border border-border bg-background px-2 py-0.5 text-xs text-foreground"
      >
        {t("novel.worldLibrary.cancel")}
      </button>
    </span>
  )
}

export interface WorldCrossRefsSectionProps {
  blueprint: WorldBlueprint
  saving: boolean
  resetKey: string | null
  onAddCrossRef: (ref: WorldCrossRef) => Promise<boolean>
  onUpdateCrossRef: (index: number, ref: WorldCrossRef) => Promise<boolean>
  onDeleteCrossRef: (index: number) => Promise<boolean>
  /** 点击跨层引用时跳转至对应设定层分组（双向跳转）。 */
  onJumpToLayer?: (layer: WorldLayer) => void
}

function WorldCrossRefRow({
  crossRef,
  index,
  saving,
  confirmingDelete,
  onEdit,
  onRequestDelete,
  onCancelDelete,
  onConfirmDelete,
  onJumpToLayer,
}: {
  crossRef: WorldCrossRef
  index: number
  saving: boolean
  confirmingDelete: boolean
  onEdit: () => void
  onRequestDelete: () => void
  onCancelDelete: () => void
  onConfirmDelete: () => void
  onJumpToLayer?: (layer: WorldLayer) => void
}) {
  const { t } = useTranslation()
  const fromLabel = t(`novel.worldLibrary.layer.${crossRef.from}`, { defaultValue: crossRef.from })
  const toLabel = t(`novel.worldLibrary.layer.${crossRef.to}`, { defaultValue: crossRef.to })
  return (
    <li className="flex flex-wrap items-center gap-1.5 py-1">
      <span className="min-w-0 break-words" data-testid={`world-library-crossref-${index}`}>
        {`${crossRef.from} → ${crossRef.to}: ${crossRef.term}`}
      </span>
      {onJumpToLayer ? (
        <span className="inline-flex items-center gap-1">
          <button
            type="button"
            data-testid={`world-library-crossref-jump-from-${index}`}
            onClick={() => onJumpToLayer(crossRef.from)}
            title={t("novel.worldLibrary.jumpToLayer", { layer: fromLabel })}
            className="editorial-press inline-flex items-center gap-0.5 rounded-full border border-border/75 bg-card px-2 py-0.5 text-xs text-muted-foreground transition-colors hover:border-primary/45 hover:text-primary"
          >
            <span>{fromLabel}</span>
            <ArrowUpRight className="h-3 w-3" aria-hidden="true" />
          </button>
          <button
            type="button"
            data-testid={`world-library-crossref-jump-to-${index}`}
            onClick={() => onJumpToLayer(crossRef.to)}
            title={t("novel.worldLibrary.jumpToLayer", { layer: toLabel })}
            className="editorial-press inline-flex items-center gap-0.5 rounded-full border border-border/75 bg-card px-2 py-0.5 text-xs text-muted-foreground transition-colors hover:border-primary/45 hover:text-primary"
          >
            <span>{toLabel}</span>
            <ArrowUpRight className="h-3 w-3" aria-hidden="true" />
          </button>
        </span>
      ) : null}
      {confirmingDelete ? (
        <InlineDeleteConfirmChip
          ariaLabel={t("novel.worldLibrary.deleteCrossRef", { term: crossRef.term })}
          confirmTestId={`world-library-confirm-delete-crossref-${index}`}
          saving={saving}
          onConfirm={onConfirmDelete}
          onCancel={onCancelDelete}
        />
      ) : (
        <span className="inline-flex shrink-0 items-center gap-0.5 whitespace-nowrap">
          <button
            type="button"
            disabled={saving}
            onClick={onEdit}
            aria-label={t("novel.worldLibrary.editCrossRef", { term: crossRef.term })}
            title={t("novel.worldLibrary.editCrossRef", { term: crossRef.term })}
            data-testid={`world-library-edit-crossref-${index}`}
            className="editorial-press inline-flex min-h-6 min-w-6 items-center justify-center rounded-full text-muted-foreground hover:text-foreground disabled:opacity-50"
          >
            <Pencil className="h-3 w-3" aria-hidden="true" />
          </button>
          <button
            type="button"
            disabled={saving}
            onClick={onRequestDelete}
            aria-label={t("novel.worldLibrary.deleteCrossRef", { term: crossRef.term })}
            title={t("novel.worldLibrary.deleteCrossRef", { term: crossRef.term })}
            data-testid={`world-library-delete-crossref-${index}`}
            className="editorial-press inline-flex min-h-6 min-w-6 items-center justify-center rounded-full text-muted-foreground hover:text-destructive disabled:opacity-50"
          >
            <Trash2 className="h-3 w-3" aria-hidden="true" />
          </button>
        </span>
      )}
    </li>
  )
}

function WorldCrossRefForm({
  fromLayer,
  toLayer,
  term,
  saving,
  formError,
  onFromChange,
  onToChange,
  onTermChange,
  onSubmit,
  onCancel,
}: {
  readonly fromLayer: WorldLayer
  readonly toLayer: WorldLayer
  readonly term: string
  readonly saving: boolean
  readonly formError: string | null
  readonly onFromChange: (v: WorldLayer) => void
  readonly onToChange: (v: WorldLayer) => void
  readonly onTermChange: (v: string) => void
  readonly onSubmit: () => void
  readonly onCancel: () => void
}) {
  const { t } = useTranslation()
  const layerOptions = WORLD_LAYERS.length > 0 ? WORLD_LAYERS : []
  return (
    <div
      className="flex flex-wrap items-center gap-1.5 rounded-lg bg-secondary/50 p-2.5"
      data-testid="world-library-crossref-form"
      onKeyDown={(e) => {
        if (e.key === "Escape" && !saving) {
          e.stopPropagation()
          onCancel()
        }
      }}
    >
      <select
        value={fromLayer}
        onChange={(e) => onFromChange(e.target.value as WorldLayer)}
        aria-label={t("novel.worldLibrary.crossRefFrom")}
        disabled={saving}
        data-testid="world-library-crossref-from-select"
        className="rounded border border-border bg-background px-1.5 py-0.5 text-xs"
      >
        {layerOptions.map((layer) => (
          <option key={`from-${layer}`} value={layer}>
            {t(`novel.worldLibrary.layer.${layer}`, { defaultValue: layer })}
          </option>
        ))}
      </select>
      <span aria-hidden="true">→</span>
      <select
        value={toLayer}
        onChange={(e) => onToChange(e.target.value as WorldLayer)}
        aria-label={t("novel.worldLibrary.crossRefTo")}
        disabled={saving}
        data-testid="world-library-crossref-to-select"
        className="rounded border border-border bg-background px-1.5 py-0.5 text-xs"
      >
        {layerOptions.map((layer) => (
          <option key={`to-${layer}`} value={layer}>
            {t(`novel.worldLibrary.layer.${layer}`, { defaultValue: layer })}
          </option>
        ))}
      </select>
      <input
        type="text"
        value={term}
        onChange={(e) => onTermChange(e.target.value)}
        aria-label={t("novel.worldLibrary.crossRefTerm")}
        placeholder={t("novel.worldLibrary.crossRefTermPlaceholder")}
        disabled={saving}
        data-testid="world-library-crossref-term-input"
        className="min-w-36 rounded border border-border bg-background px-2 py-0.5 text-xs"
      />
      <button
        type="button"
        disabled={saving}
        onClick={onSubmit}
        aria-label={t("novel.worldLibrary.save")}
        data-testid="world-library-crossref-save-btn"
        className="editorial-press inline-flex items-center gap-0.5 rounded bg-primary px-2 py-0.5 text-xs font-semibold text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
      >
        <Check className="h-3 w-3" aria-hidden="true" />
        <span>{t("novel.worldLibrary.save")}</span>
      </button>
      <button
        type="button"
        disabled={saving}
        onClick={onCancel}
        aria-label={t("novel.worldLibrary.cancel")}
        data-testid="world-library-crossref-cancel-btn"
        className="editorial-press inline-flex items-center gap-0.5 rounded border border-border bg-background px-2 py-0.5 text-xs hover:bg-accent/50 disabled:opacity-50"
      >
        <X className="h-3 w-3" aria-hidden="true" />
        <span>{t("novel.worldLibrary.cancel")}</span>
      </button>
      {formError ? (
        <span role="alert" className="w-full text-xs text-destructive" data-testid="world-library-crossref-error">
          {formError}
        </span>
      ) : null}
    </div>
  )
}

/** 交叉引用原位 CRUD 区块（保持 world-library-crossref-${index} 文本纯净）。 */
export function WorldCrossRefsSection({
  blueprint,
  saving,
  resetKey,
  onAddCrossRef,
  onUpdateCrossRef,
  onDeleteCrossRef,
  onJumpToLayer,
}: WorldCrossRefsSectionProps) {
  const { t } = useTranslation()
  const [adding, setAdding] = useState(false)
  const [editingIndex, setEditingIndex] = useState<number | null>(null)
  const [confirmDeleteIndex, setConfirmDeleteIndex] = useState<number | null>(null)
  const [fromLayer, setFromLayer] = useState<WorldLayer>("magicSystem")
  const [toLayer, setToLayer] = useState<WorldLayer>("geography")
  const [term, setTerm] = useState("")
  const [formError, setFormError] = useState<string | null>(null)

  useEffect(() => {
    setAdding(false)
    setEditingIndex(null)
    setConfirmDeleteIndex(null)
    setFromLayer("magicSystem")
    setToLayer("geography")
    setTerm("")
    setFormError(null)
  }, [resetKey])

  const crossRefs = blueprint.crossRefs ?? []

  const submitForm = async () => {
    const check = validateCrossRefInput(
      blueprint,
      { from: fromLayer, to: toLayer, term },
      editingIndex ?? undefined,
    )
    if (!check.ok) {
      setFormError(t(`novel.worldLibrary.validation.${check.code}`))
      return
    }
    setFormError(null)
    const ok =
      editingIndex !== null
        ? await onUpdateCrossRef(editingIndex, check.value)
        : await onAddCrossRef(check.value)
    if (ok) {
      setAdding(false)
      setEditingIndex(null)
      setTerm("")
    }
  }

  return (
    <div className="flex flex-col gap-2 text-xs" data-testid="world-library-crossrefs">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-foreground">{t("novel.worldLibrary.crossRefsTitle")}</h3>
        <button
          type="button"
          disabled={saving}
          onClick={() => {
            setEditingIndex(null)
            setConfirmDeleteIndex(null)
            setFromLayer("magicSystem")
            setToLayer("geography")
            setTerm("")
            setFormError(null)
            setAdding(true)
          }}
          aria-label={t("novel.worldLibrary.addCrossRef")}
          data-testid="world-library-add-crossref-btn"
          className="editorial-press inline-flex items-center gap-1 rounded-full border border-border bg-card px-3 py-1 text-xs font-semibold text-foreground transition-colors duration-150 hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
        >
          <Plus className="h-3 w-3" aria-hidden="true" />
          <span>{t("novel.worldLibrary.addCrossRef")}</span>
        </button>
      </div>

      {adding || editingIndex !== null ? (
        <WorldCrossRefForm
          fromLayer={fromLayer}
          toLayer={toLayer}
          term={term}
          saving={saving}
          formError={formError}
          onFromChange={setFromLayer}
          onToChange={setToLayer}
          onTermChange={(val) => {
            setTerm(val)
            if (formError) setFormError(null)
          }}
          onSubmit={() => void submitForm()}
          onCancel={() => {
            setAdding(false)
            setEditingIndex(null)
            setTerm("")
            setFormError(null)
          }}
        />
      ) : null}

      {crossRefs.length > 0 ? (
        <ul className="flex flex-col gap-0.5">
          {crossRefs.map((ref, index) => (
            <WorldCrossRefRow
              key={`${ref.from}-${ref.to}-${ref.term}-${index}`}
              crossRef={ref}
              index={index}
              saving={saving}
              confirmingDelete={confirmDeleteIndex === index}
              onJumpToLayer={onJumpToLayer}
              onEdit={() => {
                setAdding(false)
                setConfirmDeleteIndex(null)
                setEditingIndex(index)
                setFromLayer(ref.from)
                setToLayer(ref.to)
                setTerm(ref.term)
                setFormError(null)
              }}
              onRequestDelete={() => setConfirmDeleteIndex(index)}
              onCancelDelete={() => setConfirmDeleteIndex(null)}
              onConfirmDelete={() => {
                setAdding(false)
                setEditingIndex(null)
                setTerm("")
                setFormError(null)
                void onDeleteCrossRef(index).then((ok) => { if (ok) setConfirmDeleteIndex(null) })
              }}
            />
          ))}
        </ul>
      ) : (
        <p className="text-muted-foreground" data-testid="world-library-crossrefs-empty">
          {t("novel.worldLibrary.crossRefsEmpty")}
        </p>
      )}
    </div>
  )
}
