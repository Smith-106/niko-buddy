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
import { ArrowUpRight, Check, CircleAlert, Pencil, Plus, RotateCcw, Sparkles, Trash2, X } from "lucide-react"
import { WORLD_LAYERS } from "@/lib/novel"
import type { WorldBlueprint, WorldLayer } from "@/lib/novel/canon"
import {
  isRequiredWorldLayer,
  validateCrossRefInput,
  validateLayerEntryInput,
  validateWorldTypeInput,
  type WorldCrossRef,
} from "./world-library-helpers"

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
        <label htmlFor={worldTypeInputId} className="text-xs font-medium text-foreground">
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
          onClick={() => void onCreateSeed(seedWorldType, "seed")}
          aria-label={t("novel.worldLibrary.createWithSeed")}
          data-testid="world-library-seed-create-btn"
          className="inline-flex items-center gap-1.5 rounded-full bg-primary px-4 py-1.5 text-xs font-medium text-primary-foreground transition-colors duration-150 hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
        >
          <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
          <span>{saving ? t("novel.worldLibrary.saving") : t("novel.worldLibrary.createWithSeed")}</span>
        </button>
        <button
          type="button"
          disabled={saving}
          onClick={() => void onCreateSeed(seedWorldType, "empty")}
          aria-label={t("novel.worldLibrary.createEmpty")}
          data-testid="world-library-empty-create-btn"
          className="inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-4 py-1.5 text-xs font-medium text-foreground transition-colors duration-150 hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
        >
          <Plus className="h-3.5 w-3.5" aria-hidden="true" />
          <span>{t("novel.worldLibrary.createEmpty")}</span>
        </button>
      </div>
      {saveError ? (
        <p className="text-xs text-destructive" data-testid="world-library-save-error">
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
      <p className="flex items-center gap-1 text-xs text-destructive" data-testid="world-library-error">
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
                  className="inline-flex items-center gap-1 rounded bg-destructive px-2.5 py-1 text-xs font-medium text-destructive-foreground hover:bg-destructive/90 disabled:opacity-50"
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
            className="inline-flex items-center gap-1 rounded border border-border bg-background px-2 py-1 text-xs hover:bg-accent/50 disabled:opacity-50"
          >
            <RotateCcw className="h-3 w-3" aria-hidden="true" />
            <span>{t("novel.worldLibrary.retry")}</span>
          </button>
        </div>
      )}

      {saveError ? (
        <p className="text-xs text-destructive" data-testid="world-library-save-error">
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
        <div className="flex flex-wrap items-center gap-1">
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
            className="inline-flex items-center gap-0.5 rounded bg-primary px-1.5 py-0.5 text-xs text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
          >
            <Check className="h-3 w-3" aria-hidden="true" />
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
            className="inline-flex items-center gap-0.5 rounded border border-border bg-background px-1.5 py-0.5 text-xs hover:bg-accent/50 disabled:opacity-50"
          >
            <X className="h-3 w-3" aria-hidden="true" />
            <span>{t("novel.worldLibrary.cancel")}</span>
          </button>
          {validationError ? (
            <span className="text-xs text-destructive" data-testid="world-library-world-type-error">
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
    <div className="flex flex-wrap items-center gap-1" data-testid={`world-library-add-row-${layer}`}>
      <input
        type="text"
        value={addDraft}
        onChange={(e) => onChangeDraft(e.target.value)}
        aria-label={t("novel.worldLibrary.addEntryToLayer", { layer: layerLabel })}
        placeholder={t("novel.worldLibrary.entryPlaceholder")}
        disabled={saving}
        data-testid={`world-library-add-entry-input-${layer}`}
        className="w-40 rounded border border-border bg-background px-1.5 py-0.5 text-xs"
      />
      <button
        type="button"
        disabled={saving}
        onClick={onSubmitAdd}
        aria-label={t("novel.worldLibrary.save")}
        data-testid={`world-library-add-entry-submit-${layer}`}
        className="inline-flex items-center gap-0.5 rounded bg-primary px-1.5 py-0.5 text-xs text-primary-foreground hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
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
        className="inline-flex items-center gap-0.5 rounded border border-border bg-background px-1.5 py-0.5 text-xs hover:bg-accent/50 disabled:cursor-not-allowed disabled:opacity-50"
      >
        <X className="h-3 w-3" aria-hidden="true" />
        <span>{t("novel.worldLibrary.cancel")}</span>
      </button>
    </div>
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
}: WorldLayersEditorTableProps) {
  const { t } = useTranslation()
  const [addingLayer, setAddingLayer] = useState<WorldLayer | null>(null)
  const [addDraft, setAddDraft] = useState("")
  const [editingTarget, setEditingTarget] = useState<{ layer: WorldLayer; index: number } | null>(null)
  const [editDraft, setEditDraft] = useState("")
  const [formError, setFormError] = useState<string | null>(null)

  useEffect(() => {
    setAddingLayer(null)
    setAddDraft("")
    setEditingTarget(null)
    setEditDraft("")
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
    const ok = await onAddEntry(layer, check.value)
    if (ok) {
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
    const ok = await onUpdateEntry(layer, index, check.value)
    if (ok) {
      setEditingTarget(null)
      setEditDraft("")
    }
  }

  return (
    <div className="flex flex-col gap-1">
      {formError ? (
        <p className="text-xs text-destructive" data-testid="world-library-entry-form-error">
          {formError}
        </p>
      ) : null}
      <table className="w-full text-left text-xs" data-testid="world-library-layers">
        <thead className="text-muted-foreground">
          <tr>
            <th className="whitespace-nowrap py-2 pr-3 font-medium">{t("novel.worldLibrary.colLayer")}</th>
            <th className="whitespace-nowrap py-2 pr-3 font-medium">{t("novel.worldLibrary.colItems")}</th>
            <th className="whitespace-nowrap py-2 pr-3 font-medium">{t("novel.worldLibrary.colEntries")}</th>
            <th className="whitespace-nowrap py-2 pr-2 font-medium">{t("novel.worldLibrary.colActions")}</th>
          </tr>
        </thead>
        <tbody>
          {layerList.map((layer) => {
            const entries = blueprint.layers[layer] ?? []
            const layerLabel = t(`novel.worldLibrary.layer.${layer}`, { defaultValue: layer })
            const isAddingHere = addingLayer === layer
            return (
              <tr
                key={layer}
                className={entries.length === 0 ? "border-t border-border/60 opacity-80" : "border-t border-border/60"}
                data-testid={`world-library-layer-${layer}`}
              >
                <td className="whitespace-nowrap py-2.5 pr-3 align-top">
                  <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
                    <span className="font-medium text-foreground">{layerLabel}</span>
                    {isRequiredWorldLayer(layer) ? (
                      <span className="shrink-0 whitespace-nowrap rounded-full bg-secondary px-1.5 py-0.5 text-xs text-muted-foreground">
                        {t("novel.worldLibrary.requiredBadge")}
                      </span>
                    ) : null}
                  </span>
                </td>
                <td className="py-2.5 pr-3 align-top tabular-nums" data-testid={`world-library-layer-count-${layer}`}>
                  {entries.length === 0 ? t("novel.worldLibrary.na") : entries.length}
                </td>
                <td className="py-2.5 pr-3 align-top" data-testid={`world-library-layer-entries-${layer}`}>
                  {entries.length === 0 ? (
                    t("novel.worldLibrary.layerEmpty")
                  ) : (
                    <span className="flex flex-wrap gap-1">
                      {entries.map((entry, idx) => {
                        const isEditingThis =
                          editingTarget?.layer === layer && editingTarget.index === idx
                        if (isEditingThis) {
                          return (
                            <span key={`${layer}-edit-${idx}`} className="inline-flex flex-wrap items-center gap-1">
                              <input
                                type="text"
                                value={editDraft}
                                onChange={(e) => {
                                  setEditDraft(e.target.value)
                                  if (formError) setFormError(null)
                                }}
                                aria-label={t("novel.worldLibrary.entryLabel")}
                                disabled={saving}
                                data-testid={`world-library-entry-input-${layer}-${idx}`}
                                className="w-40 rounded border border-border bg-background px-1.5 py-0.5 text-xs"
                              />
                              <button
                                type="button"
                                disabled={saving}
                                onClick={() => void submitEdit(layer, idx)}
                                aria-label={t("novel.worldLibrary.save")}
                                data-testid={`world-library-entry-save-${layer}-${idx}`}
                                className="inline-flex items-center gap-0.5 rounded bg-primary px-1.5 py-0.5 text-xs text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
                              >
                                <Check className="h-3 w-3" aria-hidden="true" />
                                <span>{t("novel.worldLibrary.save")}</span>
                              </button>
                              <button
                                type="button"
                                disabled={saving}
                                onClick={() => {
                                  setEditingTarget(null)
                                  setEditDraft("")
                                  setFormError(null)
                                }}
                                aria-label={t("novel.worldLibrary.cancel")}
                                data-testid={`world-library-entry-cancel-${layer}-${idx}`}
                                className="inline-flex items-center gap-0.5 rounded border border-border bg-background px-1.5 py-0.5 text-xs hover:bg-accent/50 disabled:opacity-50"
                              >
                                <X className="h-3 w-3" aria-hidden="true" />
                                <span>{t("novel.worldLibrary.cancel")}</span>
                              </button>
                            </span>
                          )
                        }
                        return (
                          <span
                            key={`${layer}-${idx}`}
                            className="inline-flex items-center gap-1 rounded bg-accent/15 px-1.5 py-0.5 text-xs"
                          >
                            <span data-testid={`world-library-entry-${layer}-${idx}`}>{entry}</span>
                            <button
                              type="button"
                              disabled={saving}
                              onClick={() => {
                                setAddingLayer(null)
                                setEditingTarget({ layer, index: idx })
                                setEditDraft(entry)
                                setFormError(null)
                              }}
                              aria-label={t("novel.worldLibrary.editEntry", { entry })}
                              title={t("novel.worldLibrary.editEntry", { entry })}
                              data-testid={`world-library-edit-entry-${layer}-${idx}`}
                              className="rounded p-0.5 text-muted-foreground hover:text-foreground disabled:opacity-50"
                            >
                              <Pencil className="h-3 w-3" aria-hidden="true" />
                            </button>
                            <button
                              type="button"
                              disabled={saving}
                              onClick={() => void onDeleteEntry(layer, idx)}
                              aria-label={t("novel.worldLibrary.deleteEntry", { entry })}
                              title={t("novel.worldLibrary.deleteEntry", { entry })}
                              data-testid={`world-library-delete-entry-${layer}-${idx}`}
                              className="rounded p-0.5 text-muted-foreground hover:text-destructive disabled:opacity-50"
                            >
                              <Trash2 className="h-3 w-3" aria-hidden="true" />
                            </button>
                          </span>
                        )
                      })}
                    </span>
                  )}
                </td>
                <td className="py-2.5 pr-2 align-top">
                  <WorldLayerAddCell
                    layer={layer}
                    layerLabel={layerLabel}
                    isAdding={isAddingHere}
                    saving={saving}
                    addDraft={addDraft}
                    onStartAdd={() => {
                      setEditingTarget(null)
                      setAddingLayer(layer)
                      setAddDraft("")
                      setFormError(null)
                    }}
                    onChangeDraft={(val) => {
                      setAddDraft(val)
                      if (formError) setFormError(null)
                    }}
                    onSubmitAdd={() => void submitAdd(layer)}
                    onCancelAdd={() => {
                      setAddingLayer(null)
                      setAddDraft("")
                      setFormError(null)
                    }}
                  />
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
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
  onEdit,
  onDelete,
  onJumpToLayer,
}: {
  crossRef: WorldCrossRef
  index: number
  saving: boolean
  onEdit: () => void
  onDelete: () => void
  onJumpToLayer?: (layer: WorldLayer) => void
}) {
  const { t } = useTranslation()
  const fromLabel = t(`novel.worldLibrary.layer.${crossRef.from}`, { defaultValue: crossRef.from })
  const toLabel = t(`novel.worldLibrary.layer.${crossRef.to}`, { defaultValue: crossRef.to })
  return (
    <li className="flex flex-wrap items-center gap-1.5 py-0.5">
      <span data-testid={`world-library-crossref-${index}`}>
        {`${crossRef.from} → ${crossRef.to}: ${crossRef.term}`}
      </span>
      {onJumpToLayer ? (
        <span className="inline-flex items-center gap-1">
          <button
            type="button"
            data-testid={`world-library-crossref-jump-from-${index}`}
            onClick={() => onJumpToLayer(crossRef.from)}
            title={t("novel.worldLibrary.jumpToLayer", { layer: fromLabel, defaultValue: `跳转至 ${fromLabel}` })}
            className="inline-flex items-center gap-0.5 rounded-full border border-border/75 bg-card px-1.5 py-0.5 text-[10px] text-muted-foreground transition-colors hover:border-primary/45 hover:text-primary"
          >
            <span>{fromLabel}</span>
            <ArrowUpRight className="h-2.5 w-2.5" aria-hidden="true" />
          </button>
          <button
            type="button"
            data-testid={`world-library-crossref-jump-to-${index}`}
            onClick={() => onJumpToLayer(crossRef.to)}
            title={t("novel.worldLibrary.jumpToLayer", { layer: toLabel, defaultValue: `跳转至 ${toLabel}` })}
            className="inline-flex items-center gap-0.5 rounded-full border border-border/75 bg-card px-1.5 py-0.5 text-[10px] text-muted-foreground transition-colors hover:border-primary/45 hover:text-primary"
          >
            <span>{toLabel}</span>
            <ArrowUpRight className="h-2.5 w-2.5" aria-hidden="true" />
          </button>
        </span>
      ) : null}
      <button
        type="button"
        disabled={saving}
        onClick={onEdit}
        aria-label={t("novel.worldLibrary.editCrossRef", { term: crossRef.term })}
        title={t("novel.worldLibrary.editCrossRef", { term: crossRef.term })}
        data-testid={`world-library-edit-crossref-${index}`}
        className="rounded p-0.5 text-muted-foreground hover:text-foreground disabled:opacity-50"
      >
        <Pencil className="h-3 w-3" aria-hidden="true" />
      </button>
      <button
        type="button"
        disabled={saving}
        onClick={onDelete}
        aria-label={t("novel.worldLibrary.deleteCrossRef", { term: crossRef.term })}
        title={t("novel.worldLibrary.deleteCrossRef", { term: crossRef.term })}
        data-testid={`world-library-delete-crossref-${index}`}
        className="rounded p-0.5 text-muted-foreground hover:text-destructive disabled:opacity-50"
      >
        <Trash2 className="h-3 w-3" aria-hidden="true" />
      </button>
    </li>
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
  const [fromLayer, setFromLayer] = useState<WorldLayer>("magicSystem")
  const [toLayer, setToLayer] = useState<WorldLayer>("geography")
  const [term, setTerm] = useState("")
  const [formError, setFormError] = useState<string | null>(null)

  useEffect(() => {
    setAdding(false)
    setEditingIndex(null)
    setFromLayer("magicSystem")
    setToLayer("geography")
    setTerm("")
    setFormError(null)
  }, [resetKey])

  const crossRefs = blueprint.crossRefs ?? []
  const layerOptions = WORLD_LAYERS.length > 0 ? WORLD_LAYERS : []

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
            setFromLayer("magicSystem")
            setToLayer("geography")
            setTerm("")
            setFormError(null)
            setAdding(true)
          }}
          aria-label={t("novel.worldLibrary.addCrossRef")}
          data-testid="world-library-add-crossref-btn"
          className="inline-flex items-center gap-1 rounded-full border border-border bg-card px-2.5 py-1 text-xs font-medium text-foreground transition-colors duration-150 hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
        >
          <Plus className="h-3 w-3" aria-hidden="true" />
          <span>{t("novel.worldLibrary.addCrossRef")}</span>
        </button>
      </div>

      {adding || editingIndex !== null ? (
        <div
          className="flex flex-wrap items-center gap-1.5 rounded-lg bg-secondary/50 p-2.5"
          data-testid="world-library-crossref-form"
        >
          <select
            value={fromLayer}
            onChange={(e) => setFromLayer(e.target.value as WorldLayer)}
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
            onChange={(e) => setToLayer(e.target.value as WorldLayer)}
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
            onChange={(e) => {
              setTerm(e.target.value)
              if (formError) setFormError(null)
            }}
            aria-label={t("novel.worldLibrary.crossRefTerm")}
            placeholder={t("novel.worldLibrary.crossRefTermPlaceholder")}
            disabled={saving}
            data-testid="world-library-crossref-term-input"
            className="min-w-36 rounded border border-border bg-background px-1.5 py-0.5 text-xs"
          />
          <button
            type="button"
            disabled={saving}
            onClick={() => void submitForm()}
            aria-label={t("novel.worldLibrary.save")}
            data-testid="world-library-crossref-save-btn"
            className="inline-flex items-center gap-0.5 rounded bg-primary px-1.5 py-0.5 text-xs text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
          >
            <Check className="h-3 w-3" aria-hidden="true" />
            <span>{t("novel.worldLibrary.save")}</span>
          </button>
          <button
            type="button"
            disabled={saving}
            onClick={() => {
              setAdding(false)
              setEditingIndex(null)
              setTerm("")
              setFormError(null)
            }}
            aria-label={t("novel.worldLibrary.cancel")}
            data-testid="world-library-crossref-cancel-btn"
            className="inline-flex items-center gap-0.5 rounded border border-border bg-background px-1.5 py-0.5 text-xs hover:bg-accent/50 disabled:opacity-50"
          >
            <X className="h-3 w-3" aria-hidden="true" />
            <span>{t("novel.worldLibrary.cancel")}</span>
          </button>
          {formError ? (
            <span className="w-full text-xs text-destructive" data-testid="world-library-crossref-error">
              {formError}
            </span>
          ) : null}
        </div>
      ) : null}

      {crossRefs.length > 0 ? (
        <ul className="flex flex-col gap-0.5">
          {crossRefs.map((ref, index) => (
            <WorldCrossRefRow
              key={`${ref.from}-${ref.to}-${ref.term}-${index}`}
              crossRef={ref}
              index={index}
              saving={saving}
              onJumpToLayer={onJumpToLayer}
              onEdit={() => {
                setAdding(false)
                setEditingIndex(index)
                setFromLayer(ref.from)
                setToLayer(ref.to)
                setTerm(ref.term)
                setFormError(null)
              }}
              onDelete={() => void onDeleteCrossRef(index)}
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
