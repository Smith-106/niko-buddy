// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 世界设定库子组件（F1-F15 拆分）：
 * - 空态 Seed 初始化卡片（WorldLibraryEmptySeedCard）
 * - 读取失败与损坏 JSON 两步重置确认面板（WorldLibraryErrorPanel）
 * - 世界类型 / 13 层条目 / 交叉引用原位编辑器（WorldTypeSummaryEditor / WorldLayersEditorTable / WorldCrossRefsSection）
 * 所有按钮均具备明确 `type` 与可访问标签，所有 `.map()` 均带空值守卫。
 */

import { useEffect, useId, useState } from "react"
import { useTranslation } from "react-i18next"
import {
  Check,
  CircleAlert,
  Loader2,
  Pencil,
  Plus,
  RotateCcw,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  X,
} from "lucide-react"
import {
  WORLD_LAYERS,
  type WorldBlueprint,
  type WorldEntryMeta,
  type WorldEntryTier,
  type WorldLayer,
} from "@/lib/novel/canon"
import {
  getEntryMetaFromBlueprint,
  isRequiredWorldLayer,
  validateLayerEntryInput,
  validateWorldTypeInput,
} from "./world-library-helpers"
import { InlineDeleteConfirmChip } from "./world-cross-refs-section"
export { WorldCrossRefsSection, type WorldCrossRefsSectionProps } from "./world-cross-refs-section"

export interface WorldLibraryEmptySeedCardProps {
  saving: boolean
  saveError: string | null
  onCreateSeed: (worldType: string, mode: "seed" | "empty") => Promise<void>
}

/** 空态引导与一键 Seed 初始化卡片。 */
export function WorldLibraryEmptySeedCard({
  saving,
  saveError,
  onCreateSeed,
}: WorldLibraryEmptySeedCardProps) {
  const { t } = useTranslation()
  const worldTypeInputId = useId()
  const [seedWorldType, setSeedWorldType] = useState("")
  const [pendingMode, setPendingMode] = useState<"seed" | "empty" | null>(null)

  useEffect(() => {
    if (!saving) setPendingMode(null)
  }, [saving])

  const triggerCreate = (mode: "seed" | "empty") => {
    setPendingMode(mode)
    void onCreateSeed(seedWorldType, mode)
  }

  return (
    <div
      className="flex flex-col gap-3 text-xs"
      data-testid="world-library-empty"
    >
      <div className="space-y-1">
        <h2 className="text-lg font-semibold tracking-tight text-foreground">
          {t("novel.worldLibrary.editorial.heroTitle")}
        </h2>
        <p className="text-sm leading-relaxed text-muted-foreground">{t("novel.worldLibrary.empty")}</p>
        <p className="text-xs leading-relaxed text-muted-foreground">{t("novel.worldLibrary.emptyHint")}</p>
      </div>
      <div className="flex flex-wrap items-center gap-2.5 pt-1">
        <label htmlFor={worldTypeInputId} className="text-xs font-semibold text-foreground">
          {t("novel.worldLibrary.worldTypeLabel")}
        </label>
        <input
          id={worldTypeInputId}
          type="text"
          value={seedWorldType}
          onChange={(e) => setSeedWorldType(e.target.value)}
          placeholder={t("novel.worldLibrary.worldTypePlaceholder")}
          aria-label={t("novel.worldLibrary.worldTypeLabel")}
          disabled={saving}
          data-testid="world-library-seed-world-type-input"
          className="min-w-48 rounded-lg border border-border bg-background px-3 py-1.5 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
        />
        <button
          type="button"
          disabled={saving}
          onClick={() => triggerCreate("seed")}
          aria-label={t("novel.worldLibrary.createWithSeed")}
          data-testid="world-library-seed-create-btn"
          className="editorial-press inline-flex items-center gap-1.5 rounded-full bg-primary px-4 py-1.5 text-xs font-semibold text-primary-foreground transition-colors duration-150 hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
        >
          {saving && pendingMode !== "empty" ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
          ) : (
            <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
          )}
          <span>{saving && pendingMode !== "empty" ? t("novel.worldLibrary.saving") : t("novel.worldLibrary.createWithSeed")}</span>
        </button>
        <button
          type="button"
          disabled={saving}
          onClick={() => triggerCreate("empty")}
          aria-label={t("novel.worldLibrary.createEmpty")}
          data-testid="world-library-empty-create-btn"
          className="editorial-press inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-4 py-1.5 text-xs font-semibold text-foreground transition-colors duration-150 hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
        >
          {saving && pendingMode === "empty" ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
          ) : (
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
          )}
          <span>{saving && pendingMode === "empty" ? t("novel.worldLibrary.saving") : t("novel.worldLibrary.createEmpty")}</span>
        </button>
      </div>
      {saveError ? (
        <p role="alert" className="text-xs text-destructive" data-testid="world-library-save-error">
          {t("novel.worldLibrary.saveFailed", { error: saveError })}
        </p>
      ) : null}
    </div>
  )
}

export interface WorldLibraryErrorPanelProps {
  error: string
  isCorrupt: boolean
  saving: boolean
  saveError: string | null
  resetConfirmPending: boolean
  onRequestCorruptReset: () => void
  onCancelCorruptReset: () => void
  onConfirmCorruptReset: () => Promise<void>
  onRetry: () => void
}

/** 读取失败面板：损坏 JSON 强制两步显式确认重置保护，避免单次点击误覆盖原文。 */
export function WorldLibraryErrorPanel({
  error,
  isCorrupt,
  saving,
  saveError,
  resetConfirmPending,
  onRequestCorruptReset,
  onCancelCorruptReset,
  onConfirmCorruptReset,
  onRetry,
}: WorldLibraryErrorPanelProps) {
  const { t } = useTranslation()

  return (
    <div className="flex flex-col gap-2 text-xs" data-testid="world-library-error-panel">
      <p role="alert" className="flex items-center gap-1 text-xs text-destructive" data-testid="world-library-error">
        <CircleAlert className="h-3 w-3 shrink-0" aria-hidden="true" />
        {t("novel.worldLibrary.loadFailed")}: {error}
        {isCorrupt ? <span className="sr-only">world-blueprint.json</span> : null}
      </p>

      {isCorrupt ? (
        <div
          className="flex flex-col gap-2.5 rounded-lg bg-destructive/5 p-3.5"
          data-testid="world-library-corrupt-panel"
        >
          <p className="text-muted-foreground">{t("novel.worldLibrary.corruptHint")}</p>
          {!resetConfirmPending ? (
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={saving}
                onClick={onRequestCorruptReset}
                aria-label={t("novel.worldLibrary.corruptResetTrigger")}
                data-testid="world-library-corrupt-reset-btn"
                className="inline-flex items-center gap-1 rounded border border-destructive/50 bg-background px-2.5 py-1 text-xs text-destructive hover:bg-destructive/10 disabled:opacity-50"
              >
                <RotateCcw className="h-3 w-3" aria-hidden="true" />
                <span>{t("novel.worldLibrary.corruptResetTrigger")}</span>
              </button>
            </div>
          ) : (
            <div
              role="alertdialog"
              data-inline-alert="true"
              aria-label={t("novel.worldLibrary.corruptResetConfirmTitle")}
              data-testid="world-library-corrupt-reset-confirm-box"
              onKeyDown={(event) => {
                if (event.key === "Escape" && !saving) {
                  event.preventDefault()
                  event.stopPropagation()
                  onCancelCorruptReset()
                }
              }}
              className="flex flex-col gap-2 rounded border border-destructive bg-background p-2.5"
            >
              <p className="font-semibold text-destructive">{t("novel.worldLibrary.corruptResetConfirmTitle")}</p>
              <p className="text-muted-foreground">{t("novel.worldLibrary.corruptResetConfirmDesc")}</p>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={saving}
                  onClick={onCancelCorruptReset}
                  aria-label={t("novel.worldLibrary.cancel")}
                  data-testid="world-library-corrupt-reset-cancel-btn"
                  className="inline-flex items-center gap-1 rounded border border-border bg-background px-2.5 py-1 text-xs hover:bg-accent/50 disabled:opacity-50"
                >
                  <span>{t("novel.worldLibrary.cancel")}</span>
                </button>
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void onConfirmCorruptReset()}
                  aria-label={t("novel.worldLibrary.corruptResetConfirmAction")}
                  data-testid="world-library-corrupt-reset-confirm-btn"
                  className="editorial-press inline-flex items-center gap-1 rounded-full bg-destructive px-3 py-1 text-xs font-semibold text-destructive-foreground hover:bg-destructive/90 disabled:opacity-50"
                >
                  <span>{saving ? t("novel.worldLibrary.saving") : t("novel.worldLibrary.corruptResetConfirmAction")}</span>
                </button>
              </div>
            </div>
          )}
        </div>
      ) : (
        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={saving}
            onClick={onRetry}
            aria-label={t("novel.worldLibrary.retry")}
            data-testid="world-library-retry-btn"
            className="editorial-press inline-flex items-center gap-1 rounded-full border border-border bg-background px-3 py-1 text-xs font-semibold hover:bg-accent/50 disabled:opacity-50"
          >
            <RotateCcw className="h-3 w-3" aria-hidden="true" />
            <span>{t("novel.worldLibrary.retry")}</span>
          </button>
        </div>
      )}

      {saveError ? (
        <p role="alert" className="text-xs text-destructive" data-testid="world-library-save-error">
          {t("novel.worldLibrary.saveFailed", { error: saveError })}
        </p>
      ) : null}
    </div>
  )
}

export interface WorldTypeSummaryEditorProps {
  worldType: string
  saving: boolean
  resetKey: string | null
  onSaveWorldType: (nextWorldType: string) => Promise<boolean>
}

/** 世界类型徽标与原位编辑器（保持 world-library-world-type 文本节点纯净）。 */
export function WorldTypeSummaryEditor({
  worldType,
  saving,
  resetKey,
  onSaveWorldType,
}: WorldTypeSummaryEditorProps) {
  const { t } = useTranslation()
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(worldType)
  const [validationError, setValidationError] = useState<string | null>(null)

  useEffect(() => {
    setEditing(false)
    setDraft(worldType)
    setValidationError(null)
  }, [resetKey, worldType])

  const handleSave = async () => {
    const check = validateWorldTypeInput(draft)
    if (!check.ok) {
      setValidationError(t(`novel.worldLibrary.validation.${check.code}`))
      return
    }
    setValidationError(null)
    const ok = await onSaveWorldType(check.value)
    if (ok) {
      setEditing(false)
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <span className="rounded bg-accent/15 px-1.5 py-0.5" data-testid="world-library-world-type">
        {t("novel.worldLibrary.worldType", { type: worldType || t("novel.worldLibrary.na") })}
      </span>
      {!editing ? (
        <button
          type="button"
          disabled={saving}
          onClick={() => {
            setDraft(worldType)
            setValidationError(null)
            setEditing(true)
          }}
          aria-label={t("novel.worldLibrary.editWorldType")}
          title={t("novel.worldLibrary.editWorldType")}
          data-testid="world-library-edit-world-type-btn"
          className="inline-flex items-center gap-1 rounded border border-border bg-background px-1.5 py-0.5 text-xs hover:bg-accent/50 disabled:opacity-50"
        >
          <Pencil className="h-3 w-3" aria-hidden="true" />
          <span>{t("novel.worldLibrary.edit")}</span>
        </button>
      ) : (
        <div
          className="flex flex-wrap items-center gap-1"
          onKeyDown={(e) => {
            if (e.key === "Escape" && !saving) {
              e.stopPropagation()
              setEditing(false)
              setValidationError(null)
            }
          }}
        >
          <input
            type="text"
            value={draft}
            onChange={(e) => {
              setDraft(e.target.value)
              if (validationError) setValidationError(null)
            }}
            aria-label={t("novel.worldLibrary.worldTypeLabel")}
            placeholder={t("novel.worldLibrary.worldTypePlaceholder")}
            disabled={saving}
            data-testid="world-library-world-type-input"
            className="w-36 rounded border border-border bg-background px-1.5 py-0.5 text-xs"
          />
          <button
            type="button"
            disabled={saving}
            onClick={() => void handleSave()}
            aria-label={t("novel.worldLibrary.save")}
            data-testid="world-library-world-type-save-btn"
            className="editorial-press inline-flex items-center gap-0.5 rounded bg-primary px-2 py-0.5 text-xs font-semibold text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
          >
            {saving ? <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" /> : <Check className="h-3 w-3" aria-hidden="true" />}
            <span>{t("novel.worldLibrary.save")}</span>
          </button>
          <button
            type="button"
            disabled={saving}
            onClick={() => {
              setEditing(false)
              setValidationError(null)
            }}
            aria-label={t("novel.worldLibrary.cancel")}
            data-testid="world-library-world-type-cancel-btn"
            className="editorial-press inline-flex items-center gap-0.5 rounded border border-border bg-background px-2 py-0.5 text-xs hover:bg-accent/50 disabled:opacity-50"
          >
            <X className="h-3 w-3" aria-hidden="true" />
            <span>{t("novel.worldLibrary.cancel")}</span>
          </button>
          {validationError ? (
            <span role="alert" className="text-xs text-destructive" data-testid="world-library-world-type-error">
              {validationError}
            </span>
          ) : null}
        </div>
      )}
    </div>
  )
}

interface WorldLayerAddCellProps {
  layer: WorldLayer
  layerLabel: string
  isAdding: boolean
  saving: boolean
  addDraft: string
  onStartAdd: () => void
  onChangeDraft: (val: string) => void
  onSubmitAdd: () => void
  onCancelAdd: () => void
}

function WorldLayerAddCell({
  layer,
  layerLabel,
  isAdding,
  saving,
  addDraft,
  onStartAdd,
  onChangeDraft,
  onSubmitAdd,
  onCancelAdd,
}: WorldLayerAddCellProps) {
  const { t } = useTranslation()
  if (!isAdding) {
    return (
      <button
        type="button"
        disabled={saving}
        onClick={onStartAdd}
        aria-label={t("novel.worldLibrary.addEntryToLayer", { layer: layerLabel })}
        data-testid={`world-library-add-entry-btn-${layer}`}
        className="inline-flex shrink-0 whitespace-nowrap items-center gap-0.5 rounded-full border border-border bg-card px-2.5 py-0.5 text-xs hover:bg-accent/50 disabled:cursor-not-allowed disabled:opacity-50"
      >
        <Plus className="h-3 w-3" aria-hidden="true" />
        <span>{t("novel.worldLibrary.add")}</span>
      </button>
    )
  }
  return (
    <div
      className="flex flex-wrap items-center gap-1"
      data-testid={`world-library-add-row-${layer}`}
      onKeyDown={(e) => {
        if (e.key === "Escape" && !saving) {
          e.stopPropagation()
          onCancelAdd()
        }
      }}
    >
      <input
        type="text"
        value={addDraft}
        onChange={(e) => onChangeDraft(e.target.value)}
        aria-label={t("novel.worldLibrary.addEntryToLayer", { layer: layerLabel })}
        placeholder={t("novel.worldLibrary.entryPlaceholder")}
        disabled={saving}
        data-testid={`world-library-add-entry-input-${layer}`}
        className="w-40 rounded border border-border bg-background px-2 py-0.5 text-xs"
      />
      <button
        type="button"
        disabled={saving}
        onClick={onSubmitAdd}
        aria-label={t("novel.worldLibrary.save")}
        data-testid={`world-library-add-entry-submit-${layer}`}
        className="editorial-press inline-flex items-center gap-0.5 rounded bg-primary px-2 py-0.5 text-xs font-semibold text-primary-foreground hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
      >
        <Check className="h-3 w-3" aria-hidden="true" />
        <span>{t("novel.worldLibrary.save")}</span>
      </button>
      <button
        type="button"
        disabled={saving}
        onClick={onCancelAdd}
        aria-label={t("novel.worldLibrary.cancel")}
        data-testid={`world-library-add-entry-cancel-${layer}`}
        className="editorial-press inline-flex items-center gap-0.5 rounded border border-border bg-background px-2 py-0.5 text-xs hover:bg-accent/50 disabled:cursor-not-allowed disabled:opacity-50"
      >
        <X className="h-3 w-3" aria-hidden="true" />
        <span>{t("novel.worldLibrary.cancel")}</span>
      </button>
    </div>
  )
}

interface EntryMetaDraft {
  tier: WorldEntryTier
  summary: string
  sourceChapterRaw: string
  quote?: string
}

function WorldEntryMetaInlineEditor({
  layer,
  idx,
  draft,
  saving,
  onChange,
  onSave,
  onCancel,
}: {
  readonly layer: WorldLayer
  readonly idx: number
  readonly draft: EntryMetaDraft
  readonly saving: boolean
  readonly onChange: (next: EntryMetaDraft) => void
  readonly onSave: () => void
  readonly onCancel: () => void
}) {
  const { t } = useTranslation()
  return (
    <span
      data-testid={`world-library-entry-meta-form-${layer}-${idx}`}
      onKeyDown={(e) => {
        if (e.key === "Escape" && !saving) {
          e.stopPropagation()
          onCancel()
        }
      }}
      className="inline-flex flex-wrap items-center gap-1 rounded-md bg-secondary/50 px-2 py-1 text-xs"
    >
      <select
        disabled={saving}
        data-testid={`world-library-entry-meta-tier-${layer}-${idx}`}
        aria-label={t("novel.worldLibrary.entryMeta.tierLabel")}
        value={draft.tier}
        onChange={(e) => onChange({ ...draft, tier: e.target.value as WorldEntryTier })}
        className="rounded border border-border bg-background px-1.5 py-0.5 text-xs"
      >
        <option value="core">{t("novel.worldLibrary.entryMeta.tierCore")}</option>
        <option value="common">{t("novel.worldLibrary.entryMeta.tierCommon")}</option>
        <option value="background">{t("novel.worldLibrary.entryMeta.tierBackground")}</option>
      </select>
      <input
        type="text"
        disabled={saving}
        data-testid={`world-library-entry-meta-summary-${layer}-${idx}`}
        aria-label={t("novel.worldLibrary.entryMeta.summaryPlaceholder")}
        value={draft.summary}
        onChange={(e) => onChange({ ...draft, summary: e.target.value })}
        placeholder={t("novel.worldLibrary.entryMeta.summaryPlaceholder")}
        className="w-36 rounded border border-border bg-background px-1.5 py-0.5 text-xs"
      />
      <input
        type="number"
        min={1}
        disabled={saving}
        data-testid={`world-library-entry-meta-chapter-${layer}-${idx}`}
        aria-label={t("novel.worldLibrary.entryMeta.chapterPlaceholder")}
        value={draft.sourceChapterRaw}
        onChange={(e) => onChange({ ...draft, sourceChapterRaw: e.target.value })}
        placeholder={t("novel.worldLibrary.entryMeta.chapterPlaceholder")}
        className="w-16 rounded border border-border bg-background px-1.5 py-0.5 text-xs tabular-nums"
      />
      <button
        type="button"
        disabled={saving}
        data-testid={`world-library-entry-meta-save-${layer}-${idx}`}
        aria-label={t("novel.worldLibrary.save")}
        onClick={onSave}
        className="editorial-press inline-flex items-center gap-0.5 rounded bg-primary px-2 py-0.5 text-xs font-semibold text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
      >
        <Check className="h-3 w-3" aria-hidden="true" />
        <span>{t("novel.worldLibrary.save")}</span>
      </button>
      <button
        type="button"
        disabled={saving}
        data-testid={`world-library-entry-meta-cancel-${layer}-${idx}`}
        aria-label={t("novel.worldLibrary.cancel")}
        onClick={onCancel}
        className="editorial-press inline-flex items-center gap-0.5 rounded border border-border bg-background px-2 py-0.5 text-xs hover:bg-accent/50 disabled:opacity-50"
      >
        <X className="h-3 w-3" aria-hidden="true" />
        <span>{t("novel.worldLibrary.cancel")}</span>
      </button>
    </span>
  )
}

function WorldLayerEntryTextEditor({
  layer,
  idx,
  editDraft,
  saving,
  onChange,
  onSubmit,
  onCancel,
}: {
  readonly layer: WorldLayer
  readonly idx: number
  readonly editDraft: string
  readonly saving: boolean
  readonly onChange: (val: string) => void
  readonly onSubmit: () => void
  readonly onCancel: () => void
}) {
  const { t } = useTranslation()
  return (
    <span
      className="inline-flex flex-wrap items-center gap-1"
      onKeyDown={(e) => {
        if (e.key === "Escape" && !saving) {
          e.stopPropagation()
          onCancel()
        }
      }}
    >
      <input
        type="text"
        value={editDraft}
        onChange={(e) => onChange(e.target.value)}
        aria-label={t("novel.worldLibrary.entryLabel")}
        disabled={saving}
        data-testid={`world-library-entry-input-${layer}-${idx}`}
        className="w-40 rounded border border-border bg-background px-2 py-0.5 text-xs"
      />
      <button
        type="button"
        disabled={saving}
        onClick={onSubmit}
        aria-label={t("novel.worldLibrary.save")}
        data-testid={`world-library-entry-save-${layer}-${idx}`}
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
        data-testid={`world-library-entry-cancel-${layer}-${idx}`}
        className="editorial-press inline-flex items-center gap-0.5 rounded border border-border bg-background px-2 py-0.5 text-xs hover:bg-accent/50 disabled:opacity-50"
      >
        <X className="h-3 w-3" aria-hidden="true" />
        <span>{t("novel.worldLibrary.cancel")}</span>
      </button>
    </span>
  )
}

function WorldLayerEntryChip({
  layer, idx, entry, meta, saving, isEditingText, editDraft, isEditingMeta, metaDraft, canEditMeta,
  confirmingDelete, onChangeEditDraft, onSubmitEdit, onCancelEdit, onStartEditText, onStartEditMeta,
  onChangeMetaDraft, onSubmitMeta, onCancelMeta, onRequestDelete, onCancelDelete, onConfirmDelete,
}: {
  readonly layer: WorldLayer
  readonly idx: number
  readonly entry: string
  readonly meta: WorldEntryMeta | undefined
  readonly saving: boolean
  readonly isEditingText: boolean
  readonly editDraft: string
  readonly isEditingMeta: boolean
  readonly metaDraft: EntryMetaDraft | null
  readonly canEditMeta: boolean
  readonly confirmingDelete: boolean
  readonly onChangeEditDraft: (val: string) => void
  readonly onSubmitEdit: () => void
  readonly onCancelEdit: () => void
  readonly onStartEditText: () => void
  readonly onStartEditMeta: () => void
  readonly onChangeMetaDraft: (next: EntryMetaDraft) => void
  readonly onSubmitMeta: () => void
  readonly onCancelMeta: () => void
  readonly onRequestDelete: () => void
  readonly onCancelDelete: () => void
  readonly onConfirmDelete: () => void
}) {
  const { t } = useTranslation()
  if (isEditingText) {
    return (
      <WorldLayerEntryTextEditor
        layer={layer}
        idx={idx}
        editDraft={editDraft}
        saving={saving}
        onChange={onChangeEditDraft}
        onSubmit={onSubmitEdit}
        onCancel={onCancelEdit}
      />
    )
  }

  return (
    <span className="inline-flex max-w-full flex-wrap items-center gap-1">
      <span title={meta?.summary} className="inline-flex max-w-full flex-wrap items-center gap-1 rounded-md bg-accent/15 px-2 py-0.5 text-xs">
        <span className="break-words" data-testid={`world-library-entry-${layer}-${idx}`}>{entry}</span>
        {meta?.tier === "core" ? (
          <span
            data-testid={`world-library-entry-tier-${layer}-${idx}`}
            className="rounded-full bg-primary/15 px-2 py-0.5 text-xs font-semibold text-primary"
          >
            {t("novel.worldLibrary.entryMeta.tierCore")}
          </span>
        ) : meta?.tier === "background" ? (
          <span
            data-testid={`world-library-entry-tier-${layer}-${idx}`}
            className="rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground"
          >
            {t("novel.worldLibrary.entryMeta.tierBackground")}
          </span>
        ) : null}
        {meta?.sourceChapter !== undefined ? (
          <span className="rounded-full bg-secondary px-1.5 py-0.5 text-xs tabular-nums text-muted-foreground">
            {t("novel.worldLibrary.entryMeta.chapterBadge", { chapter: meta.sourceChapter })}
          </span>
        ) : null}
        {meta?.summary ? (
          <span data-testid={`world-library-entry-summary-${layer}-${idx}`} className="max-w-[12rem] truncate text-xs text-muted-foreground">
            {meta.summary}
          </span>
        ) : null}
        {confirmingDelete ? (
          <InlineDeleteConfirmChip
            ariaLabel={t("novel.worldLibrary.deleteEntry", { entry })}
            confirmTestId={`world-library-confirm-delete-entry-${layer}-${idx}`}
            saving={saving}
            onConfirm={onConfirmDelete}
            onCancel={onCancelDelete}
          />
        ) : (
          <span className="inline-flex shrink-0 items-center gap-0.5 whitespace-nowrap">
            {canEditMeta ? (
              <button
                type="button"
                disabled={saving}
                onClick={onStartEditMeta}
                aria-label={t("novel.worldLibrary.entryMeta.editMetaAria", { entry })}
                title={t("novel.worldLibrary.entryMeta.editMetaAria", { entry })}
                data-testid={`world-library-entry-meta-btn-${layer}-${idx}`}
                className="editorial-press inline-flex min-h-6 min-w-6 items-center justify-center rounded-full text-muted-foreground hover:text-primary disabled:opacity-50"
              >
                <SlidersHorizontal className="h-3 w-3" aria-hidden="true" />
              </button>
            ) : null}
            <button
              type="button"
              disabled={saving}
              onClick={onStartEditText}
              aria-label={t("novel.worldLibrary.editEntry", { entry })}
              title={t("novel.worldLibrary.editEntry", { entry })}
              data-testid={`world-library-edit-entry-${layer}-${idx}`}
              className="editorial-press inline-flex min-h-6 min-w-6 items-center justify-center rounded-full text-muted-foreground hover:text-foreground disabled:opacity-50"
            >
              <Pencil className="h-3 w-3" aria-hidden="true" />
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={onRequestDelete}
              aria-label={t("novel.worldLibrary.deleteEntry", { entry })}
              title={t("novel.worldLibrary.deleteEntry", { entry })}
              data-testid={`world-library-delete-entry-${layer}-${idx}`}
              className="editorial-press inline-flex min-h-6 min-w-6 items-center justify-center rounded-full text-muted-foreground hover:text-destructive disabled:opacity-50"
            >
              <Trash2 className="h-3 w-3" aria-hidden="true" />
            </button>
          </span>
        )}
      </span>
      {isEditingMeta && metaDraft ? (
        <WorldEntryMetaInlineEditor
          layer={layer}
          idx={idx}
          draft={metaDraft}
          saving={saving}
          onChange={onChangeMetaDraft}
          onSave={onSubmitMeta}
          onCancel={onCancelMeta}
        />
      ) : null}
    </span>
  )
}

export interface WorldLayersEditorTableProps {
  blueprint: WorldBlueprint
  saving: boolean
  resetKey: string | null
  visibleLayers?: readonly WorldLayer[]
  onAddEntry: (layer: WorldLayer, entry: string) => Promise<boolean>
  onUpdateEntry: (layer: WorldLayer, index: number, nextEntry: string) => Promise<boolean>
  onDeleteEntry: (layer: WorldLayer, index: number) => Promise<boolean>
  onUpdateEntryMeta?: (layer: WorldLayer, entry: string, meta: WorldEntryMeta | null) => Promise<boolean>
}

const MAX_COLLAPSED_LAYER_ENTRIES = 12

interface WorldLayerRowProps {
  readonly blueprint: WorldBlueprint
  readonly layer: WorldLayer
  readonly saving: boolean
  readonly expanded: boolean
  readonly addingLayer: WorldLayer | null
  readonly addDraft: string
  readonly editingTarget: { layer: WorldLayer; index: number } | null
  readonly editDraft: string
  readonly metaTarget: { layer: WorldLayer; index: number; entry: string } | null
  readonly metaDraft: EntryMetaDraft | null
  readonly confirmDeleteTarget: { layer: WorldLayer; index: number } | null
  readonly canEditMeta: boolean
  readonly onToggleExpand: () => void
  readonly onStartAdd: () => void
  readonly onChangeAddDraft: (val: string) => void
  readonly onSubmitAdd: () => void
  readonly onCancelAdd: () => void
  readonly onChangeEditDraft: (val: string) => void
  readonly onSubmitEdit: (index: number) => void
  readonly onCancelEdit: () => void
  readonly onStartEditText: (index: number, entry: string) => void
  readonly onStartEditMeta: (index: number, entry: string, meta: WorldEntryMeta | undefined) => void
  readonly onChangeMetaDraft: (next: EntryMetaDraft) => void
  readonly onSubmitMeta: () => void
  readonly onCancelMeta: () => void
  readonly onRequestDelete: (index: number) => void
  readonly onCancelDelete: () => void
  readonly onConfirmDelete: (index: number) => void
}

function WorldLayerRow(props: WorldLayerRowProps) {
  const { t } = useTranslation()
  const { blueprint, layer, saving, expanded } = props
  const entries = blueprint.layers[layer] ?? []
  const layerLabel = t(`novel.worldLibrary.layer.${layer}`, { defaultValue: layer })
  const hasMore = entries.length > MAX_COLLAPSED_LAYER_ENTRIES
  const visibleEntries = hasMore && !expanded ? entries.slice(0, MAX_COLLAPSED_LAYER_ENTRIES) : entries

  return (
    <tr className="border-t border-border/60" data-testid={`world-library-layer-${layer}`}>
      <td className="whitespace-nowrap py-2.5 pr-3 align-top">
        <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
          <span className={`font-semibold ${entries.length === 0 ? "text-muted-foreground" : "text-foreground"}`}>
            {layerLabel}
          </span>
          {isRequiredWorldLayer(layer) ? (
            <span className="shrink-0 whitespace-nowrap rounded-full bg-secondary px-1.5 py-0.5 text-xs text-muted-foreground">
              {t("novel.worldLibrary.requiredBadge")}
            </span>
          ) : null}
        </span>
      </td>
      <td className="py-2.5 pr-3 align-top tabular-nums text-muted-foreground" data-testid={`world-library-layer-count-${layer}`}>
        {entries.length === 0 ? t("novel.worldLibrary.na") : entries.length}
      </td>
      <td className="py-2.5 pr-3 align-top" data-testid={`world-library-layer-entries-${layer}`}>
        {entries.length === 0 ? (
          <span className="text-muted-foreground">{t("novel.worldLibrary.layerEmpty")}</span>
        ) : (
          <span className="flex flex-wrap items-center gap-1.5">
            {visibleEntries.map((entry, idx) => {
              const meta = getEntryMetaFromBlueprint(blueprint, layer, entry)
              return (
                <WorldLayerEntryChip
                  key={`${layer}-${idx}`}
                  layer={layer}
                  idx={idx}
                  entry={entry}
                  meta={meta}
                  saving={saving}
                  isEditingText={props.editingTarget?.layer === layer && props.editingTarget.index === idx}
                  editDraft={props.editDraft}
                  isEditingMeta={props.metaTarget?.layer === layer && props.metaTarget.index === idx}
                  metaDraft={props.metaDraft}
                  canEditMeta={props.canEditMeta}
                  confirmingDelete={props.confirmDeleteTarget?.layer === layer && props.confirmDeleteTarget.index === idx}
                  onChangeEditDraft={props.onChangeEditDraft}
                  onSubmitEdit={() => props.onSubmitEdit(idx)}
                  onCancelEdit={props.onCancelEdit}
                  onStartEditText={() => props.onStartEditText(idx, entry)}
                  onStartEditMeta={() => props.onStartEditMeta(idx, entry, meta)}
                  onChangeMetaDraft={props.onChangeMetaDraft}
                  onSubmitMeta={props.onSubmitMeta}
                  onCancelMeta={props.onCancelMeta}
                  onRequestDelete={() => props.onRequestDelete(idx)}
                  onCancelDelete={props.onCancelDelete}
                  onConfirmDelete={() => props.onConfirmDelete(idx)}
                />
              )
            })}
            {hasMore ? (
              <button
                type="button"
                onClick={props.onToggleExpand}
                className="editorial-press rounded-full border border-border px-2 py-0.5 text-xs font-semibold text-primary hover:bg-accent"
              >
                {expanded
                  ? t("novel.worldLibrary.collapseEntries")
                  : t("novel.worldLibrary.showAllEntries", { count: entries.length })}
              </button>
            ) : null}
          </span>
        )}
      </td>
      <td className="py-2.5 pr-2 align-top">
        <WorldLayerAddCell
          layer={layer}
          layerLabel={layerLabel}
          isAdding={props.addingLayer === layer}
          saving={saving}
          addDraft={props.addDraft}
          onStartAdd={props.onStartAdd}
          onChangeDraft={props.onChangeAddDraft}
          onSubmitAdd={props.onSubmitAdd}
          onCancelAdd={props.onCancelAdd}
        />
      </td>
    </tr>
  )
}

/** 世界观 13 层条目原位 CRUD 表格（支持按分类子集过滤，保持既有 count/entries testid 文本纯净）。 */
export function WorldLayersEditorTable({
  blueprint,
  saving,
  resetKey,
  visibleLayers,
  onAddEntry,
  onUpdateEntry,
  onDeleteEntry,
  onUpdateEntryMeta,
}: WorldLayersEditorTableProps) {
  const { t } = useTranslation()
  const [addingLayer, setAddingLayer] = useState<WorldLayer | null>(null)
  const [addDraft, setAddDraft] = useState("")
  const [editingTarget, setEditingTarget] = useState<{ layer: WorldLayer; index: number } | null>(null)
  const [editDraft, setEditDraft] = useState("")
  const [metaTarget, setMetaTarget] = useState<{ layer: WorldLayer; index: number; entry: string } | null>(null)
  const [metaDraft, setMetaDraft] = useState<EntryMetaDraft | null>(null)
  const [confirmDeleteTarget, setConfirmDeleteTarget] = useState<{ layer: WorldLayer; index: number } | null>(null)
  const [expandedLayers, setExpandedLayers] = useState<Record<string, boolean>>({})
  const [formError, setFormError] = useState<string | null>(null)

  useEffect(() => {
    setAddingLayer(null)
    setAddDraft("")
    setEditingTarget(null)
    setEditDraft("")
    setMetaTarget(null)
    setMetaDraft(null)
    setConfirmDeleteTarget(null)
    setExpandedLayers({})
    setFormError(null)
  }, [resetKey])

  const layerList = visibleLayers ?? (WORLD_LAYERS.length > 0 ? WORLD_LAYERS : [])

  const submitAdd = async (layer: WorldLayer) => {
    const check = validateLayerEntryInput(blueprint, layer, addDraft)
    if (!check.ok) {
      setFormError(t(`novel.worldLibrary.validation.${check.code}`))
      return
    }
    setFormError(null)
    if (await onAddEntry(layer, check.value)) {
      setAddingLayer(null)
      setAddDraft("")
    }
  }

  const submitEdit = async (layer: WorldLayer, index: number) => {
    const check = validateLayerEntryInput(blueprint, layer, editDraft, index)
    if (!check.ok) {
      setFormError(t(`novel.worldLibrary.validation.${check.code}`))
      return
    }
    setFormError(null)
    if (await onUpdateEntry(layer, index, check.value)) {
      setEditingTarget(null)
      setEditDraft("")
    }
  }

  const submitMeta = async () => {
    if (!metaTarget || !metaDraft || !onUpdateEntryMeta) return
    const chapter = metaDraft.sourceChapterRaw.trim()
      ? Number.parseInt(metaDraft.sourceChapterRaw.trim(), 10)
      : undefined
    const ok = await onUpdateEntryMeta(metaTarget.layer, metaTarget.entry, {
      tier: metaDraft.tier,
      ...(metaDraft.summary.trim() ? { summary: metaDraft.summary.trim() } : {}),
      ...(chapter !== undefined && Number.isInteger(chapter) && chapter >= 1 ? { sourceChapter: chapter } : {}),
      ...(metaDraft.quote?.trim() ? { quote: metaDraft.quote.trim() } : {}),
    })
    if (ok) {
      setMetaTarget(null)
      setMetaDraft(null)
    }
  }

  return (
    <div className="flex flex-col gap-1.5">
      {formError ? (
        <p role="alert" className="text-xs text-destructive" data-testid="world-library-entry-form-error">
          {formError}
        </p>
      ) : null}
      <div className="overflow-x-auto subtle-scroll">
        <table className="w-full text-left text-xs" data-testid="world-library-layers">
          <thead className="text-muted-foreground">
            <tr>
              <th className="whitespace-nowrap py-2 pr-3 font-semibold">{t("novel.worldLibrary.colLayer")}</th>
              <th className="whitespace-nowrap py-2 pr-3 font-semibold">{t("novel.worldLibrary.colItems")}</th>
              <th className="whitespace-nowrap py-2 pr-3 font-semibold">{t("novel.worldLibrary.colEntries")}</th>
              <th className="whitespace-nowrap py-2 pr-2 font-semibold">{t("novel.worldLibrary.colActions")}</th>
            </tr>
          </thead>
          <tbody>
            {layerList.map((layer) => (
              <WorldLayerRow
                key={layer}
                blueprint={blueprint}
                layer={layer}
                saving={saving}
                expanded={Boolean(expandedLayers[layer])}
                addingLayer={addingLayer}
                addDraft={addDraft}
                editingTarget={editingTarget}
                editDraft={editDraft}
                metaTarget={metaTarget}
                metaDraft={metaDraft}
                confirmDeleteTarget={confirmDeleteTarget}
                canEditMeta={Boolean(onUpdateEntryMeta)}
                onToggleExpand={() => setExpandedLayers((prev) => ({ ...prev, [layer]: !prev[layer] }))}
                onStartAdd={() => {
                  setEditingTarget(null); setMetaTarget(null); setConfirmDeleteTarget(null)
                  setAddingLayer(layer); setAddDraft(""); setFormError(null)
                }}
                onChangeAddDraft={(val) => { setAddDraft(val); if (formError) setFormError(null) }}
                onSubmitAdd={() => void submitAdd(layer)}
                onCancelAdd={() => { setAddingLayer(null); setAddDraft(""); setFormError(null) }}
                onChangeEditDraft={(val) => { setEditDraft(val); if (formError) setFormError(null) }}
                onSubmitEdit={(idx) => void submitEdit(layer, idx)}
                onCancelEdit={() => { setEditingTarget(null); setEditDraft(""); setFormError(null) }}
                onStartEditText={(idx, entry) => {
                  setAddingLayer(null); setMetaTarget(null); setConfirmDeleteTarget(null)
                  setEditingTarget({ layer, index: idx }); setEditDraft(entry); setFormError(null)
                }}
                onStartEditMeta={(idx, entry, meta) => {
                  setAddingLayer(null); setEditingTarget(null); setConfirmDeleteTarget(null)
                  setMetaTarget({ layer, index: idx, entry })
                  setMetaDraft({
                    tier: meta?.tier ?? "common",
                    summary: meta?.summary ?? "",
                    sourceChapterRaw: meta?.sourceChapter !== undefined ? String(meta.sourceChapter) : "",
                    ...(meta?.quote ? { quote: meta.quote } : {}),
                  })
                }}
                onChangeMetaDraft={setMetaDraft}
                onSubmitMeta={() => void submitMeta()}
                onCancelMeta={() => { setMetaTarget(null); setMetaDraft(null) }}
                onRequestDelete={(idx) => setConfirmDeleteTarget({ layer, index: idx })}
                onCancelDelete={() => setConfirmDeleteTarget(null)}
                onConfirmDelete={(idx) => {
                  if (metaTarget?.layer === layer) { setMetaTarget(null); setMetaDraft(null) }
                  if (editingTarget?.layer === layer) { setEditingTarget(null); setEditDraft("") }
                  void onDeleteEntry(layer, idx).then((ok) => { if (ok) setConfirmDeleteTarget(null) })
                }}
              />
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}
