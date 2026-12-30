// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 伏笔管理面板子组件（F1-F15 拆分）：
 * - 适配窄侧栏（w-80）的筛选标签条（ForeshadowingFilterBar）
 * - 原位新增/编辑表单（ForeshadowingEditorForm）
 * - 甘特时间条视图（ForeshadowingGanttChart）
 * - 伏笔卡片与操作条（ForeshadowingCard，支持编辑、快速回收、废弃与删除）
 *
 * 契约：所有 `<button>` 具备明确 `type` 与可访问名称，所有 `.map()` 均带数组守卫。
 */

import { useEffect, useId, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import i18n from "@/i18n"
import { Ban, Check, CheckCircle2, Lightbulb, Pencil, Trash2, X } from "lucide-react"
import { ABANDONABLE_STATUSES } from "@/lib/novel/memory"
import type { Foreshadowing, ForeshadowingStatus } from "@/lib/novel/memory"
import {
  FORESHADOWING_GANTT_MAX_ROWS,
  computeForeshadowingGanttStats,
  foreshadowingToFormDraft,
  getForeshadowingGanttBar,
  safeArray,
  validateAndNormalizeForeshadowingDraft,
  type ForeshadowingBuckets,
  type ForeshadowingFilterBucket,
  type ForeshadowingFormDraft,
} from "./foreshadowing-helpers"

const STATUS_LABEL_KEY: Record<string, string> = {
  planted: "novel.foreshadowing.planted",
  advanced: "novel.foreshadowing.advanced",
  resolved: "novel.foreshadowing.resolved",
  abandoned: "novel.foreshadowing.abandoned",
}

// PAT-U4: 状态语义色走 oklch token (planted=warning, advanced=accent, resolved=success, abandoned=muted)
const STATUS_BADGE: Record<string, string> = {
  planted: "bg-warning/15 text-warning-foreground",
  advanced: "bg-accent text-accent-foreground",
  resolved: "bg-success/15 text-success-foreground",
  abandoned: "bg-muted text-muted-foreground",
}

const STATUS_BULB_CLASS: Record<string, string> = {
  planted: "text-warning/40",
  advanced: "text-warning/70 fill-warning/30",
  resolved: "text-success fill-success/40",
  abandoned: "text-muted-foreground",
}

export interface ForeshadowingFilterBarProps {
  activeFilter: ForeshadowingFilterBucket
  buckets: ForeshadowingBuckets
  onSelectFilter: (next: ForeshadowingFilterBucket) => void
}

/** 状态筛选标签条（支持 all / unresolved / resolved / abandoned 四档分桶切换）。 */
export function ForeshadowingFilterBar({
  activeFilter,
  buckets,
  onSelectFilter,
}: ForeshadowingFilterBarProps) {
  const { t } = useTranslation()
  const tabs: ReadonlyArray<{
    key: ForeshadowingFilterBucket
    labelKey: string
    count: number
    testId: string
  }> = [
    { key: "all", labelKey: "novel.foreshadowing.filterAll", count: buckets.all.length, testId: "foreshadowing-filter-all" },
    { key: "unresolved", labelKey: "novel.foreshadowing.filterUnresolved", count: buckets.unresolved.length, testId: "foreshadowing-filter-unresolved" },
    { key: "resolved", labelKey: "novel.foreshadowing.filterResolved", count: buckets.resolved.length, testId: "foreshadowing-filter-resolved" },
    { key: "abandoned", labelKey: "novel.foreshadowing.filterAbandoned", count: buckets.abandoned.length, testId: "foreshadowing-filter-abandoned" },
  ]
  const safeTabs = Array.isArray(tabs) ? tabs : undefined

  return (
    <div
      className="flex flex-wrap items-center gap-1"
      role="group"
      aria-label={t("novel.foreshadowing.fieldStatus")}
      data-testid="foreshadowing-filter-bar"
    >
      {safeTabs?.map((tab) => {
        const active = activeFilter === tab.key
        const label = t(tab.labelKey)
        return (
          <button
            key={tab.key}
            type="button"
            aria-pressed={active}
            aria-label={`${label} (${tab.count})`}
            data-testid={tab.testId}
            onClick={() => onSelectFilter(tab.key)}
            className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-xs transition-colors ${
              active
                ? "border-primary bg-primary/10 font-medium text-foreground"
                : "border-border bg-background text-muted-foreground hover:bg-muted/40"
            }`}
          >
            <span>{label}</span>
            <span className="tabular-nums text-[0.6875rem] opacity-80">({tab.count})</span>
          </button>
        )
      })}
    </div>
  )
}

export interface ForeshadowingEditorFormProps {
  mode: "create" | "edit"
  initialDraft: ForeshadowingFormDraft
  resetKey: string
  existingItems: readonly Foreshadowing[]
  editingId?: string
  currentStatus?: ForeshadowingStatus
  saving: boolean
  onSubmit: (draft: ForeshadowingFormDraft) => Promise<boolean>
  onCancel: () => void
}

/** 窄侧栏友好的原位创建/编辑表单（保存失败时保持输入草稿不清空）。 */
export function ForeshadowingEditorForm({
  mode,
  initialDraft,
  resetKey,
  existingItems,
  editingId,
  currentStatus,
  saving,
  onSubmit,
  onCancel,
}: ForeshadowingEditorFormProps) {
  const { t } = useTranslation()
  const nameId = useId()
  const statusId = useId()
  const plantedId = useId()
  const resolvedId = useId()
  const advancedId = useId()
  const charsId = useId()
  const eventsId = useId()
  const descId = useId()
  const notesId = useId()

  const [draft, setDraft] = useState<ForeshadowingFormDraft>(initialDraft)
  const [formError, setFormError] = useState<string | null>(null)
  const latestInitialDraftRef = useRef(initialDraft)
  latestInitialDraftRef.current = initialDraft

  useEffect(() => {
    setDraft(latestInitialDraftRef.current)
    setFormError(null)
  }, [resetKey])

  const statusLockedToAbandoned = mode === "edit" && currentStatus === "abandoned"
  const statusOptions: ForeshadowingStatus[] = statusLockedToAbandoned
    ? ["abandoned"]
    : ["planted", "advanced", "resolved"]
  const safeStatusOptions = Array.isArray(statusOptions) ? statusOptions : undefined

  const handleSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    const check = validateAndNormalizeForeshadowingDraft(draft, existingItems, {
      editingId,
      currentStatus,
    })
    if (!check.ok) {
      setFormError(t(`novel.foreshadowing.validation.${check.code}`))
      return
    }
    setFormError(null)
    await onSubmit(draft)
  }

  return (
    <form
      noValidate
      onSubmit={(e) => void handleSubmit(e)}
      data-testid="foreshadowing-editor-form"
      className="flex flex-col gap-2 rounded-md border border-border bg-card/50 p-2.5 text-xs"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="font-semibold text-foreground">
          {mode === "create"
            ? t("novel.foreshadowing.createTitle")
            : t("novel.foreshadowing.editTitle")}
        </span>
      </div>

      <div className="flex flex-col gap-1">
        <label htmlFor={nameId} className="font-medium text-foreground">
          {t("novel.foreshadowing.fieldName")}
        </label>
        <input
          id={nameId}
          type="text"
          value={draft.name}
          onChange={(e) => {
            setDraft((prev) => ({ ...prev, name: e.target.value }))
            if (formError) setFormError(null)
          }}
          placeholder={t("novel.foreshadowing.fieldNamePlaceholder")}
          aria-label={t("novel.foreshadowing.fieldName")}
          disabled={saving}
          data-testid="foreshadowing-form-name"
          className="w-full min-w-0 rounded border border-border bg-background px-2 py-1 text-xs"
        />
      </div>

      <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
        <div className="flex flex-col gap-1">
          <label htmlFor={statusId} className="font-medium text-foreground">
            {t("novel.foreshadowing.fieldStatus")}
          </label>
          <select
            id={statusId}
            value={draft.status}
            onChange={(e) => {
              const nextStatus = e.target.value as ForeshadowingStatus
              setDraft((prev) => ({
                ...prev,
                status: nextStatus,
                resolvedChapter: nextStatus === "resolved" ? prev.resolvedChapter : "",
              }))
              if (formError) setFormError(null)
            }}
            aria-label={t("novel.foreshadowing.fieldStatus")}
            disabled={saving || statusLockedToAbandoned}
            data-testid="foreshadowing-form-status"
            className="w-full min-w-0 rounded border border-border bg-background px-1.5 py-1 text-xs disabled:opacity-60"
          >
            {safeStatusOptions?.map((statusOption) => (
              <option key={statusOption} value={statusOption}>
                {t(STATUS_LABEL_KEY[statusOption] ?? "novel.foreshadowing.unresolved")}
              </option>
            ))}
          </select>
        </div>

        <div className="flex flex-col gap-1">
          <label htmlFor={plantedId} className="font-medium text-foreground">
            {t("novel.foreshadowing.fieldPlantedChapter")}
          </label>
          <input
            id={plantedId}
            type="number"
            min={1}
            value={draft.plantedChapter}
            onChange={(e) => {
              setDraft((prev) => ({ ...prev, plantedChapter: e.target.value }))
              if (formError) setFormError(null)
            }}
            aria-label={t("novel.foreshadowing.fieldPlantedChapter")}
            disabled={saving}
            data-testid="foreshadowing-form-planted-chapter"
            className="w-full min-w-0 rounded border border-border bg-background px-2 py-1 text-xs"
          />
        </div>

        <div className="flex flex-col gap-1">
          <label htmlFor={resolvedId} className="font-medium text-foreground">
            {t("novel.foreshadowing.fieldResolvedChapter")}
          </label>
          <input
            id={resolvedId}
            type="number"
            min={1}
            value={draft.resolvedChapter}
            onChange={(e) => {
              setDraft((prev) => ({ ...prev, resolvedChapter: e.target.value }))
              if (formError) setFormError(null)
            }}
            aria-label={t("novel.foreshadowing.fieldResolvedChapter")}
            disabled={saving || draft.status !== "resolved"}
            data-testid="foreshadowing-form-resolved-chapter"
            className="w-full min-w-0 rounded border border-border bg-background px-2 py-1 text-xs disabled:opacity-50"
          />
        </div>
      </div>

      <div className="flex flex-col gap-1">
        <label htmlFor={advancedId} className="font-medium text-foreground">
          {t("novel.foreshadowing.fieldAdvancedChapters")}
        </label>
        <input
          id={advancedId}
          type="text"
          value={draft.advancedChaptersText}
          onChange={(e) => {
            setDraft((prev) => ({ ...prev, advancedChaptersText: e.target.value }))
            if (formError) setFormError(null)
          }}
          placeholder={t("novel.foreshadowing.fieldAdvancedChaptersPlaceholder")}
          aria-label={t("novel.foreshadowing.fieldAdvancedChapters")}
          disabled={saving}
          data-testid="foreshadowing-form-advanced-chapters"
          className="w-full min-w-0 rounded border border-border bg-background px-2 py-1 text-xs"
        />
      </div>

      <div className="flex flex-col gap-1">
        <label htmlFor={charsId} className="font-medium text-foreground">
          {t("novel.foreshadowing.fieldRelatedCharacters")}
        </label>
        <input
          id={charsId}
          type="text"
          value={draft.relatedCharactersText}
          onChange={(e) => setDraft((prev) => ({ ...prev, relatedCharactersText: e.target.value }))}
          placeholder={t("novel.foreshadowing.fieldRelatedCharactersPlaceholder")}
          aria-label={t("novel.foreshadowing.fieldRelatedCharacters")}
          disabled={saving}
          data-testid="foreshadowing-form-related-characters"
          className="w-full min-w-0 rounded border border-border bg-background px-2 py-1 text-xs"
        />
      </div>

      <div className="flex flex-col gap-1">
        <label htmlFor={eventsId} className="font-medium text-foreground">
          {t("novel.foreshadowing.fieldRelatedEvents")}
        </label>
        <input
          id={eventsId}
          type="text"
          value={draft.relatedEventsText}
          onChange={(e) => setDraft((prev) => ({ ...prev, relatedEventsText: e.target.value }))}
          placeholder={t("novel.foreshadowing.fieldRelatedEventsPlaceholder")}
          aria-label={t("novel.foreshadowing.fieldRelatedEvents")}
          disabled={saving}
          data-testid="foreshadowing-form-related-events"
          className="w-full min-w-0 rounded border border-border bg-background px-2 py-1 text-xs"
        />
      </div>

      <div className="flex flex-col gap-1">
        <label htmlFor={descId} className="font-medium text-foreground">
          {t("novel.foreshadowing.fieldDescription")}
        </label>
        <textarea
          id={descId}
          rows={2}
          value={draft.description}
          onChange={(e) => {
            setDraft((prev) => ({ ...prev, description: e.target.value }))
            if (formError) setFormError(null)
          }}
          placeholder={t("novel.foreshadowing.fieldDescriptionPlaceholder")}
          aria-label={t("novel.foreshadowing.fieldDescription")}
          disabled={saving}
          data-testid="foreshadowing-form-description"
          className="w-full min-w-0 rounded border border-border bg-background px-2 py-1 text-xs"
        />
      </div>

      <div className="flex flex-col gap-1">
        <label htmlFor={notesId} className="font-medium text-foreground">
          {t("novel.foreshadowing.fieldNotes")}
        </label>
        <textarea
          id={notesId}
          rows={2}
          value={draft.notes}
          onChange={(e) => {
            setDraft((prev) => ({ ...prev, notes: e.target.value }))
            if (formError) setFormError(null)
          }}
          placeholder={t("novel.foreshadowing.fieldNotesPlaceholder")}
          aria-label={t("novel.foreshadowing.fieldNotes")}
          disabled={saving}
          data-testid="foreshadowing-form-notes"
          className="w-full min-w-0 rounded border border-border bg-background px-2 py-1 text-xs"
        />
      </div>

      {formError ? (
        <p role="alert" className="text-xs text-destructive" data-testid="foreshadowing-form-error">
          {formError}
        </p>
      ) : null}

      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="submit"
          disabled={saving}
          aria-label={saving ? t("novel.foreshadowing.saving") : t("novel.foreshadowing.save")}
          data-testid="foreshadowing-form-submit"
          className="inline-flex items-center gap-1 rounded bg-primary px-2 py-1 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
        >
          <Check className="h-3 w-3" aria-hidden="true" />
          <span>{saving ? t("novel.foreshadowing.saving") : t("novel.foreshadowing.save")}</span>
        </button>
        <button
          type="button"
          disabled={saving}
          onClick={onCancel}
          aria-label={t("novel.foreshadowing.cancel")}
          data-testid="foreshadowing-form-cancel"
          className="inline-flex items-center gap-1 rounded border border-border bg-background px-2 py-1 text-xs hover:bg-muted/40 disabled:opacity-50"
        >
          <X className="h-3 w-3" aria-hidden="true" />
          <span>{t("novel.foreshadowing.cancel")}</span>
        </button>
      </div>
    </form>
  )
}

export interface ForeshadowingGanttChartProps {
  items: readonly Foreshadowing[]
}

/** 伏笔埋设→回收甘特进度视图（保留 60 行截断与超期标记）。 */
export function ForeshadowingGanttChart({ items }: ForeshadowingGanttChartProps) {
  const { t } = useTranslation()
  const list = safeArray(items)
  const { win, span, rows, current } = computeForeshadowingGanttStats(list)
  const safeRows = Array.isArray(rows) ? rows : undefined

  return (
    <div data-testid="foreshadowing-gantt" className="rounded-md border bg-muted/20 p-2">
      <div className="mb-1 flex items-center justify-between gap-2 text-xs text-muted-foreground">
        <span className="truncate">{t("novel.foreshadowing.gantt")}</span>
        <span className="shrink-0 tabular-nums">
          {t("components.novelC.foreshadowingWidgets.chapterRange", { min: win.min, max: win.max })}
        </span>
      </div>
      <div className="space-y-1">
        {safeRows?.map((f) => {
          const bar = getForeshadowingGanttBar(f, current)
          const left = ((bar.start - win.min) / span) * 100
          const width = Math.max(((bar.end - bar.start) / span) * 100, 2)
          const color =
            bar.level === "critical"
              ? "bg-destructive/80"
              : bar.level === "warning"
                ? "bg-warning/80"
                : f.status === "resolved"
                  ? "bg-success/70"
                  : f.status === "abandoned"
                    ? "bg-muted-foreground/40"
                    : f.status === "advanced"
                      ? "bg-accent"
                      : "bg-warning/60"
          const adv = Array.isArray(f.advancedChapters) ? f.advancedChapters : undefined
          return (
            <div
              key={f.id}
              data-testid={`foreshadowing-gantt-row-${f.id}`}
              data-overdue={bar.level}
              className="flex items-center gap-1.5"
            >
              <span className="w-20 shrink-0 truncate text-xs" title={f.name}>
                {f.name}·{bar.start}
              </span>
              <div className="relative h-2 min-w-0 flex-1 rounded bg-muted">
                <div
                  className={`absolute top-0 h-2 rounded ${color}`}
                  style={{ left: `${left}%`, width: `${width}%` }}
                />
                {adv?.map((a) => (
                  <span
                    key={a}
                    className="absolute top-1/2 h-1.5 w-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-foreground"
                    style={{ left: `${((a - win.min) / span) * 100}%` }}
                  />
                ))}
              </div>
              <span className="w-14 shrink-0 text-right text-xs text-muted-foreground tabular-nums">
                {bar.start}→{bar.end}
              </span>
            </div>
          )
        })}
      </div>
      {list.length > FORESHADOWING_GANTT_MAX_ROWS && (
        <p className="mt-1 text-xs text-muted-foreground">
          {i18n.t("components.novelC.foreshadowingWidgets.moreItems", {
            count: list.length - FORESHADOWING_GANTT_MAX_ROWS,
          })}
        </p>
      )}
    </div>
  )
}

export interface ForeshadowingCardProps {
  item: Foreshadowing
  saving: boolean
  isEditing: boolean
  existingItems: readonly Foreshadowing[]
  onStartEdit: (item: Foreshadowing) => void
  onCancelEdit: () => void
  onSubmitEdit: (id: string, draft: ForeshadowingFormDraft) => Promise<boolean>
  onResolve: (id: string) => Promise<void>
  onAbandon: (id: string) => Promise<void>
  onDelete: (id: string) => Promise<void>
  initialEditDraft: ForeshadowingFormDraft
}

/** 单条伏笔紧凑卡片：兼容 w-80 窄侧栏排版与原位编辑/回收/废弃/删除操作。 */
export function ForeshadowingCard({
  item: f,
  saving,
  isEditing,
  existingItems,
  onStartEdit,
  onCancelEdit,
  onSubmitEdit,
  onResolve,
  onAbandon,
  onDelete,
  initialEditDraft,
}: ForeshadowingCardProps) {
  const { t } = useTranslation()
  const canAbandon = ABANDONABLE_STATUSES.includes(f.status)
  const canResolve = f.status !== "resolved" && f.status !== "abandoned"
  const relatedCharacters = Array.isArray(f.relatedCharacters) ? f.relatedCharacters : undefined
  const relatedEvents = Array.isArray(f.relatedEvents) ? f.relatedEvents : undefined
  const adv = Array.isArray(f.advancedChapters) ? f.advancedChapters : undefined

  const cardSurface =
    f.status === "resolved"
      ? "rounded-lg border bg-success/5 px-2.5 py-2 text-sm"
      : f.status === "abandoned"
        ? "rounded-lg border border-dashed bg-muted/20 px-2.5 py-2 text-sm opacity-85"
        : "rounded-lg border px-2.5 py-2 text-sm"

  const titleClass =
    f.status === "resolved"
      ? "min-w-0 font-medium line-through break-words"
      : f.status === "abandoned"
        ? "min-w-0 font-medium line-through text-muted-foreground break-words"
        : "min-w-0 font-medium break-words"

  return (
    <div className={cardSurface} data-testid={`foreshadowing-card-${f.id}`}>
      <div className="flex flex-wrap items-center gap-1.5">
        <Lightbulb
          className={`h-3.5 w-3.5 shrink-0 ${STATUS_BULB_CLASS[f.status] ?? ""}`}
          aria-hidden="true"
        />
        <span className={titleClass}>{f.name}</span>
        <span className={`shrink-0 rounded px-1.5 py-0.5 text-xs ${STATUS_BADGE[f.status] ?? ""}`}>
          {t(STATUS_LABEL_KEY[f.status] ?? "novel.foreshadowing.unresolved")}
        </span>
      </div>

      {relatedCharacters && relatedCharacters.length > 0 ? (
        <div
          className="mt-1 flex flex-wrap items-center gap-1"
          data-testid={`foreshadow-related-${f.id}`}
        >
          {relatedCharacters?.map((name) => (
            <span key={name} className="rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
              {name}
            </span>
          ))}
        </div>
      ) : null}

      {relatedEvents && relatedEvents.length > 0 ? (
        <div className="mt-1 flex flex-wrap items-center gap-1">
          {relatedEvents?.map((ev) => (
            <span
              key={ev}
              className="rounded border border-border/60 px-1.5 py-0.5 text-[0.6875rem] text-muted-foreground"
            >
              {ev}
            </span>
          ))}
        </div>
      ) : null}

      {adv && adv.length > 0 ? (
        <p className="mt-1 text-[0.6875rem] text-muted-foreground">
          {t("novel.foreshadowing.advancedAt", { chapters: adv.join(", ") })}
        </p>
      ) : null}

      {f.description ? (
        <p className="mt-1 text-xs text-muted-foreground break-words">{f.description}</p>
      ) : null}

      {f.notes ? (
        <p className="mt-1 text-[0.6875rem] italic text-muted-foreground break-words">{f.notes}</p>
      ) : null}

      <ForeshadowingCardActions
        item={f}
        saving={saving}
        canResolve={canResolve}
        canAbandon={canAbandon}
        onStartEdit={onStartEdit}
        onResolve={onResolve}
        onAbandon={onAbandon}
        onDelete={onDelete}
      />

      {isEditing ? (
        <div className="mt-2">
          <ForeshadowingEditorForm
            mode="edit"
            initialDraft={initialEditDraft}
            resetKey={`edit-${f.id}`}
            existingItems={existingItems}
            editingId={f.id}
            currentStatus={f.status}
            saving={saving}
            onSubmit={(draft) => onSubmitEdit(f.id, draft)}
            onCancel={onCancelEdit}
          />
        </div>
      ) : null}
    </div>
  )
}

function ForeshadowingCardActions({
  item: f,
  saving,
  canResolve,
  canAbandon,
  onStartEdit,
  onResolve,
  onAbandon,
  onDelete,
}: {
  item: Foreshadowing
  saving: boolean
  canResolve: boolean
  canAbandon: boolean
  onStartEdit: (item: Foreshadowing) => void
  onResolve: (id: string) => Promise<void>
  onAbandon: (id: string) => Promise<void>
  onDelete: (id: string) => Promise<void>
}) {
  const { t } = useTranslation()
  return (
    <div className="mt-1.5 flex flex-wrap items-center gap-1">
      <button
        type="button"
        disabled={saving}
        onClick={() => onStartEdit(f)}
        aria-label={t("novel.foreshadowing.editItem", { name: f.name })}
        title={t("novel.foreshadowing.editItem", { name: f.name })}
        data-testid={`foreshadowing-edit-${f.id}`}
        className="inline-flex items-center gap-0.5 rounded border border-border bg-background px-1.5 py-0.5 text-[0.6875rem] hover:bg-muted/40 disabled:opacity-50"
      >
        <Pencil className="h-3 w-3" aria-hidden="true" />
        <span>{t("novel.foreshadowing.edit")}</span>
      </button>

      {canResolve ? (
        <button
          type="button"
          disabled={saving}
          onClick={() => void onResolve(f.id)}
          aria-label={t("novel.foreshadowing.resolveItem", { name: f.name })}
          title={t("novel.foreshadowing.resolveItem", { name: f.name })}
          data-testid={`foreshadowing-resolve-${f.id}`}
          className="inline-flex items-center gap-0.5 rounded border border-border bg-background px-1.5 py-0.5 text-[0.6875rem] text-success-foreground hover:bg-success/10 disabled:opacity-50"
        >
          <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
          <span>{t("novel.foreshadowing.resolveAction")}</span>
        </button>
      ) : null}

      {canAbandon ? (
        <button
          type="button"
          disabled={saving}
          onClick={() => void onAbandon(f.id)}
          aria-label={t("novel.foreshadowing.abandonItem", { name: f.name })}
          title={t("novel.foreshadowing.abandonItem", { name: f.name })}
          data-testid={`foreshadowing-abandon-${f.id}`}
          className="inline-flex items-center gap-0.5 rounded border border-border bg-background px-1.5 py-0.5 text-[0.6875rem] text-muted-foreground hover:bg-muted/60 disabled:opacity-50"
        >
          <Ban className="h-3 w-3" aria-hidden="true" />
          <span>{t("novel.foreshadowing.abandonAction")}</span>
        </button>
      ) : null}

      <button
        type="button"
        disabled={saving}
        onClick={() => void onDelete(f.id)}
        aria-label={t("novel.foreshadowing.deleteItem", { name: f.name })}
        title={t("novel.foreshadowing.deleteItem", { name: f.name })}
        data-testid={`foreshadowing-delete-${f.id}`}
        className="inline-flex items-center gap-0.5 rounded border border-border bg-background px-1.5 py-0.5 text-[0.6875rem] text-muted-foreground hover:text-destructive disabled:opacity-50"
      >
        <Trash2 className="h-3 w-3" aria-hidden="true" />
        <span>{t("novel.foreshadowing.delete")}</span>
      </button>
    </div>
  )
}

export interface ForeshadowingChapterGroup {
  chapter: number | undefined
  items: Foreshadowing[]
}

export interface ForeshadowingStatusSectionProps {
  title: string
  headingClassName: string
  count: number
  groups: readonly ForeshadowingChapterGroup[] | undefined
  chapterLabelKey: string
  openChapterKey: string
  sectionTestId?: string
  saving: boolean
  editingItemId: string | null
  existingItems: Foreshadowing[]
  onOpenChapter: (chapter: number) => void
  onStartEdit: (item: Foreshadowing) => void
  onCancelEdit: () => void
  onSubmitEdit: (id: string, draft: ForeshadowingFormDraft) => Promise<boolean>
  onResolve: (id: string) => Promise<void>
  onAbandon: (id: string) => Promise<void>
  onDelete: (id: string) => Promise<void>
}

export function ForeshadowingStatusSection({
  title,
  headingClassName,
  count,
  groups,
  chapterLabelKey,
  openChapterKey,
  sectionTestId,
  saving,
  editingItemId,
  existingItems,
  onOpenChapter,
  onStartEdit,
  onCancelEdit,
  onSubmitEdit,
  onResolve,
  onAbandon,
  onDelete,
}: ForeshadowingStatusSectionProps) {
  const { t } = useTranslation()
  return (
    <div data-testid={sectionTestId}>
      <h3 className={`mb-2 text-xs font-semibold ${headingClassName}`}>
        {title} ({count})
      </h3>
      <div className="space-y-3">
        {groups?.map((group) => {
          const groupItems = Array.isArray(group.items) ? group.items : undefined
          return (
            <div key={group.chapter ?? "?"} className="space-y-2">
              <button
                type="button"
                onClick={() => {
                  if (typeof group.chapter === "number") {
                    onOpenChapter(group.chapter)
                  }
                }}
                aria-label={t(chapterLabelKey, {
                  chapter: group.chapter ?? "?",
                })}
                title={
                  typeof group.chapter === "number"
                    ? t(openChapterKey, {
                        num: group.chapter,
                        defaultValue: t("components.novelC.foreshadowingWidgets.openChapterFallback", {
                          num: group.chapter,
                        }),
                      })
                    : undefined
                }
                className="border-0 bg-transparent p-0 text-left text-xs text-muted-foreground hover:underline"
              >
                {t(chapterLabelKey, {
                  chapter: group.chapter ?? "?",
                })}
              </button>
              {groupItems?.map((f) => (
                <ForeshadowingCard
                  key={f.id}
                  item={f}
                  saving={saving}
                  isEditing={editingItemId === f.id}
                  existingItems={existingItems}
                  initialEditDraft={foreshadowingToFormDraft(f)}
                  onStartEdit={onStartEdit}
                  onCancelEdit={onCancelEdit}
                  onSubmitEdit={onSubmitEdit}
                  onResolve={onResolve}
                  onAbandon={onAbandon}
                  onDelete={onDelete}
                />
              ))}
            </div>
          )
        })}
      </div>
    </div>
  )
}
