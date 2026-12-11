// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * world-geography-planes-panel.tsx — Wave P1 地点树（父子归属/派系继承/路程预设/未登记角色地名一键收录）
 * 与默认折叠的「位面 / 秘境规则」增量模块（零新真源，挂在 `.novel/world-blueprint.json`）。
 */

import { useEffect, useId, useMemo, useState } from "react"
import { useTranslation } from "react-i18next"
import {
  ChevronRight,
  Compass,
  Flag,
  Layers,
  Loader2,
  MapPin,
  Pencil,
  Plus,
  Route,
  Sparkles,
  Trash2,
} from "lucide-react"
import type {
  WorldBlueprint,
  WorldLocationNode,
  WorldLocationRegionType,
  WorldPlaneRule,
} from "@/lib/novel/canon"
import {
  collectUnlistedCastLocations,
  wouldCreateLocationCycle,
} from "./world-library-helpers"

export interface WorldGeographyPlanesPanelProps {
  readonly blueprint: WorldBlueprint
  readonly castLocations?: readonly { location?: string | null }[]
  readonly projectPath: string | null
  readonly saving: boolean
  readonly onUpsertLocation: (node: WorldLocationNode) => Promise<boolean>
  readonly onRemoveLocation: (id: string) => Promise<boolean>
  readonly onUpsertPlane: (plane: WorldPlaneRule) => Promise<boolean>
  readonly onRemovePlane: (id: string) => Promise<boolean>
}

interface LocationDraft {
  id: string
  name: string
  parentId: string
  regionType: WorldLocationRegionType
  faction: string
  travelNote: string
  climateOrFeature: string
}

interface PlaneDraft {
  id: string
  name: string
  entryCondition: string
  ruleOverride: string
  timeRatio: string
  riskNote: string
}

const REGION_TYPES: readonly WorldLocationRegionType[] = [
  "realm",
  "continent",
  "region",
  "city",
  "sect",
  "landmark",
  "secret",
]

const TRAVEL_PRESET_KEYS = [
  "novel.worldLibrary.geography.travelPresetHalfDay",
  "novel.worldLibrary.geography.travelPresetThreeDays",
  "novel.worldLibrary.geography.travelPresetSevenDays",
  "novel.worldLibrary.geography.travelPresetPortal",
] as const

const INPUT_CLS =
  "w-full min-w-0 rounded-md border border-border bg-background px-2.5 py-1.5 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"

function createLocationDraft(parentId = "", seed?: WorldLocationNode): LocationDraft {
  return {
    id: seed?.id ?? `loc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    name: seed?.name ?? "",
    parentId: seed?.parentId ?? parentId,
    regionType: seed?.regionType ?? "region",
    faction: seed?.faction ?? "",
    travelNote: seed?.travelNote ?? "",
    climateOrFeature: seed?.climateOrFeature ?? "",
  }
}

function createPlaneDraft(seed?: WorldPlaneRule): PlaneDraft {
  return {
    id: seed?.id ?? `plane-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    name: seed?.name ?? "",
    entryCondition: seed?.entryCondition ?? "",
    ruleOverride: seed?.ruleOverride ?? "",
    timeRatio: seed?.timeRatio ?? "",
    riskNote: seed?.riskNote ?? "",
  }
}

function resolveInheritedFaction(
  node: WorldLocationNode,
  byId: ReadonlyMap<string, WorldLocationNode>,
): { faction: string; inherited: boolean } | null {
  if (node.faction?.trim()) return { faction: node.faction.trim(), inherited: false }
  const visited = new Set<string>([node.id])
  let cur = node.parentId
  while (cur && !visited.has(cur)) {
    visited.add(cur)
    const parent = byId.get(cur)
    if (!parent) break
    if (parent.faction?.trim()) return { faction: parent.faction.trim(), inherited: true }
    cur = parent.parentId
  }
  return null
}

function InlineConfirmDelete({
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
    <div
      role="alertdialog"
      aria-label={ariaLabel}
      onKeyDown={(e) => {
        if (e.key === "Escape" && !saving) {
          e.stopPropagation()
          onCancel()
        }
      }}
      className="flex items-center gap-1.5 rounded-full bg-destructive/10 px-2.5 py-1 text-xs"
    >
      <span className="text-destructive">{t("novel.worldLibrary.confirmDeletePrompt")}</span>
      <button
        type="button"
        disabled={saving}
        data-testid={confirmTestId}
        onClick={onConfirm}
        className="editorial-press rounded-full bg-destructive px-2 py-0.5 text-xs font-semibold text-destructive-foreground"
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
    </div>
  )
}

function LocationQuickPickBars({
  draft,
  factionSuggestions,
  saving,
  onChange,
}: {
  readonly draft: LocationDraft
  readonly factionSuggestions: readonly string[]
  readonly saving: boolean
  readonly onChange: (next: LocationDraft) => void
}) {
  const { t } = useTranslation()
  return (
    <>
      {factionSuggestions.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          <span className="text-muted-foreground">{t("novel.worldLibrary.geography.factionQuickPick")}</span>
          {factionSuggestions.slice(0, 8).map((fac) => (
            <button
              key={fac}
              type="button"
              disabled={saving}
              onClick={() => onChange({ ...draft, faction: fac })}
              className={`editorial-press rounded-full border px-2.5 py-0.5 text-xs transition-colors ${
                draft.faction.trim() === fac
                  ? "border-primary bg-primary/15 font-semibold text-primary"
                  : "border-border/75 bg-background text-foreground hover:border-primary/45 hover:bg-accent"
              }`}
            >
              {fac}
            </button>
          ))}
        </div>
      ) : null}

      <div className="flex flex-wrap items-center gap-1.5 text-xs">
        <span className="text-muted-foreground">{t("novel.worldLibrary.geography.travelPresetsLabel")}</span>
        {TRAVEL_PRESET_KEYS.map((key) => {
          const preset = t(key)
          return (
            <button
              key={key}
              type="button"
              disabled={saving}
              onClick={() => onChange({ ...draft, travelNote: preset })}
              className={`editorial-press rounded-full border px-2.5 py-0.5 text-xs tabular-nums transition-colors ${
                draft.travelNote.trim() === preset
                  ? "border-primary bg-primary/15 font-semibold text-primary"
                  : "border-border/75 bg-background text-muted-foreground hover:bg-accent hover:text-foreground"
              }`}
            >
              {preset}
            </button>
          )
        })}
      </div>
    </>
  )
}

function LocationEditorForm({
  draft,
  allLocations,
  factionSuggestions,
  saving,
  errorText,
  onChange,
  onSubmit,
  onCancel,
}: {
  readonly draft: LocationDraft
  readonly allLocations: readonly WorldLocationNode[]
  readonly factionSuggestions: readonly string[]
  readonly saving: boolean
  readonly errorText: string | null
  readonly onChange: (next: LocationDraft) => void
  readonly onSubmit: () => void
  readonly onCancel: () => void
}) {
  const { t } = useTranslation()
  const byId = useMemo(() => new Map(allLocations.map((l) => [l.id, l])), [allLocations])
  const parentOptions = allLocations.filter(
    (item) => item.id !== draft.id && !wouldCreateLocationCycle(allLocations, draft.id, item.id),
  )
  const inheritedFromParent = draft.parentId
    ? resolveInheritedFaction({ id: draft.id, name: draft.name, parentId: draft.parentId }, byId)
    : null

  return (
    <div
      data-testid="world-location-form"
      onKeyDown={(e) => {
        if (e.key === "Escape" && !saving) {
          e.stopPropagation()
          onCancel()
        }
      }}
      className="flex flex-col gap-3 rounded-xl bg-secondary/35 p-4"
    >
      <div className="grid grid-cols-1 gap-2.5 @md/main:grid-cols-3">
        <label className="flex flex-col gap-1 text-xs">
          <span className="text-muted-foreground">{t("novel.worldLibrary.geography.fieldName")}</span>
          <input type="text" data-testid="world-location-name-input" disabled={saving} value={draft.name} onChange={(e) => onChange({ ...draft, name: e.target.value })} placeholder={t("novel.worldLibrary.geography.fieldNamePlaceholder")} className={INPUT_CLS} />
        </label>
        <label className="flex flex-col gap-1 text-xs">
          <span className="text-muted-foreground">{t("novel.worldLibrary.geography.fieldParent")}</span>
          <select data-testid="world-location-parent-select" disabled={saving} value={draft.parentId} onChange={(e) => onChange({ ...draft, parentId: e.target.value })} className={INPUT_CLS}>
            <option value="">{t("novel.worldLibrary.geography.parentNone")}</option>
            {parentOptions.map((loc) => <option key={loc.id} value={loc.id}>{loc.name}</option>)}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-xs">
          <span className="text-muted-foreground">{t("novel.worldLibrary.geography.fieldRegionType")}</span>
          <select data-testid="world-location-type-select" disabled={saving} value={draft.regionType} onChange={(e) => onChange({ ...draft, regionType: e.target.value as WorldLocationRegionType })} className={INPUT_CLS}>
            {REGION_TYPES.map((rt) => <option key={rt} value={rt}>{t(`novel.worldLibrary.geography.regionType.${rt}`)}</option>)}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-xs">
          <span className="text-muted-foreground">{t("novel.worldLibrary.geography.fieldFaction")}</span>
          <input
            type="text"
            data-testid="world-location-faction-input"
            disabled={saving}
            value={draft.faction}
            onChange={(e) => onChange({ ...draft, faction: e.target.value })}
            placeholder={
              inheritedFromParent
                ? t("novel.worldLibrary.geography.factionInheritedPlaceholder", { faction: inheritedFromParent.faction })
                : t("novel.worldLibrary.geography.fieldFactionPlaceholder")
            }
            className={INPUT_CLS}
          />
        </label>
        <label className="flex flex-col gap-1 text-xs">
          <span className="text-muted-foreground">{t("novel.worldLibrary.geography.fieldTravel")}</span>
          <input type="text" data-testid="world-location-travel-input" disabled={saving} value={draft.travelNote} onChange={(e) => onChange({ ...draft, travelNote: e.target.value })} placeholder={t("novel.worldLibrary.geography.fieldTravelPlaceholder")} className={INPUT_CLS} />
        </label>
        <label className="flex flex-col gap-1 text-xs">
          <span className="text-muted-foreground">{t("novel.worldLibrary.geography.fieldClimate")}</span>
          <input type="text" data-testid="world-location-climate-input" disabled={saving} value={draft.climateOrFeature} onChange={(e) => onChange({ ...draft, climateOrFeature: e.target.value })} placeholder={t("novel.worldLibrary.geography.fieldClimatePlaceholder")} className={INPUT_CLS} />
        </label>
      </div>

      <LocationQuickPickBars draft={draft} factionSuggestions={factionSuggestions} saving={saving} onChange={onChange} />

      {errorText ? <p role="alert" className="text-xs text-destructive">{errorText}</p> : null}

      <div className="flex justify-end gap-2">
        <button type="button" disabled={saving} onClick={onCancel} className="editorial-press rounded-full border border-border px-3.5 py-1.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground">
          {t("novel.worldLibrary.cancel")}
        </button>
        <button type="button" data-testid="world-location-save-btn" disabled={saving || !draft.name.trim()} onClick={onSubmit} className="editorial-press inline-flex items-center gap-1.5 rounded-full bg-primary px-3.5 py-1.5 text-xs font-semibold text-primary-foreground hover:bg-primary/90 disabled:opacity-50">
          {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : null}
          <span>{saving ? t("novel.worldLibrary.saving") : t("novel.worldLibrary.save")}</span>
        </button>
      </div>
    </div>
  )
}

function LocationTreeNodeRow({
  node,
  childrenByParent,
  byId,
  ancestors,
  depth,
  saving,
  confirmDeleteId,
  onRequestDelete,
  onCancelDelete,
  onConfirmDelete,
  onAddChild,
  onEdit,
}: {
  readonly node: WorldLocationNode
  readonly childrenByParent: ReadonlyMap<string, readonly WorldLocationNode[]>
  readonly byId: ReadonlyMap<string, WorldLocationNode>
  readonly ancestors: ReadonlySet<string>
  readonly depth: number
  readonly saving: boolean
  readonly confirmDeleteId: string | null
  readonly onRequestDelete: (id: string) => void
  readonly onCancelDelete: () => void
  readonly onConfirmDelete: (id: string) => void
  readonly onAddChild: (parentId: string) => void
  readonly onEdit: (node: WorldLocationNode) => void
}) {
  const { t } = useTranslation()
  const nextAncestors = new Set(ancestors)
  nextAncestors.add(node.id)
  const children = (childrenByParent.get(node.id) ?? []).filter((c) => !nextAncestors.has(c.id))
  const factionInfo = resolveInheritedFaction(node, byId)

  return (
    <div className={depth > 0 ? "border-l border-border/65 pl-3.5" : undefined}>
      <div data-testid={`world-location-node-${node.id}`} className="flex flex-wrap items-start justify-between gap-2 py-2.5">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <MapPin className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
            <span className="break-words text-sm font-semibold text-foreground">{node.name}</span>
            {node.regionType ? (
              <span className="rounded-full bg-secondary px-2 py-0.5 text-xs text-muted-foreground">
                {t(`novel.worldLibrary.geography.regionType.${node.regionType}`)}
              </span>
            ) : null}
            {factionInfo ? (
              <span
                data-testid={`world-location-faction-${node.id}`}
                title={factionInfo.inherited ? t("novel.worldLibrary.geography.factionInheritedHint", { faction: factionInfo.faction }) : factionInfo.faction}
                className={`inline-flex max-w-full items-center gap-1 rounded-full px-2 py-0.5 text-xs ${factionInfo.inherited ? "bg-secondary/75 text-muted-foreground" : "bg-primary/10 font-semibold text-primary"}`}
              >
                <Flag className="h-3 w-3 shrink-0" aria-hidden="true" />
                <span className="truncate">
                  {factionInfo.inherited ? t("novel.worldLibrary.geography.factionInheritedBadge", { faction: factionInfo.faction }) : factionInfo.faction}
                </span>
              </span>
            ) : null}
            {node.travelNote ? (
              <span className="inline-flex max-w-full items-center gap-1 rounded-full bg-muted/65 px-2 py-0.5 text-xs tabular-nums text-muted-foreground">
                <Route className="h-3 w-3 shrink-0" aria-hidden="true" />
                <span className="truncate">{node.travelNote}</span>
              </span>
            ) : null}
          </div>
          {node.climateOrFeature ? <p className="break-words text-xs leading-relaxed text-muted-foreground">{node.climateOrFeature}</p> : null}
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-1">
          {confirmDeleteId === node.id ? (
            <InlineConfirmDelete
              ariaLabel={t("novel.worldLibrary.geography.confirmDeleteLocation", { name: node.name })}
              confirmTestId={`world-location-confirm-delete-${node.id}`}
              saving={saving}
              onConfirm={() => onConfirmDelete(node.id)}
              onCancel={onCancelDelete}
            />
          ) : (
            <>
              <button type="button" disabled={saving} data-testid={`world-location-add-child-${node.id}`} aria-label={t("novel.worldLibrary.geography.addChildAria", { name: node.name })} onClick={() => onAddChild(node.id)} className="editorial-press inline-flex min-h-8 items-center gap-1 rounded-full px-2 py-1 text-xs text-muted-foreground hover:bg-accent hover:text-foreground">
                <Plus className="h-3 w-3" aria-hidden="true" />
                <span>{t("novel.worldLibrary.geography.addChild")}</span>
              </button>
              <button type="button" disabled={saving} data-testid={`world-location-edit-${node.id}`} aria-label={t("novel.worldLibrary.geography.editLocationAria", { name: node.name })} onClick={() => onEdit(node)} className="editorial-press inline-flex min-h-8 min-w-8 items-center justify-center rounded-full text-muted-foreground hover:bg-accent hover:text-foreground">
                <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
              <button type="button" disabled={saving} data-testid={`world-location-delete-${node.id}`} aria-label={t("novel.worldLibrary.geography.deleteLocationAria", { name: node.name })} onClick={() => onRequestDelete(node.id)} className="editorial-press inline-flex min-h-8 min-w-8 items-center justify-center rounded-full text-muted-foreground hover:bg-destructive/10 hover:text-destructive">
                <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </>
          )}
        </div>
      </div>

      {children.length > 0 ? (
        <div className="divide-y divide-border/50">
          {children.map((child) => (
            <LocationTreeNodeRow
              key={child.id}
              node={child}
              childrenByParent={childrenByParent}
              byId={byId}
              ancestors={nextAncestors}
              depth={depth + 1}
              saving={saving}
              confirmDeleteId={confirmDeleteId}
              onRequestDelete={onRequestDelete}
              onCancelDelete={onCancelDelete}
              onConfirmDelete={onConfirmDelete}
              onAddChild={onAddChild}
              onEdit={onEdit}
            />
          ))}
        </div>
      ) : null}
    </div>
  )
}

function PlaneRuleEditorForm({
  draft,
  saving,
  errorText,
  onChange,
  onSubmit,
  onCancel,
}: {
  readonly draft: PlaneDraft
  readonly saving: boolean
  readonly errorText: string | null
  readonly onChange: (next: PlaneDraft) => void
  readonly onSubmit: () => void
  readonly onCancel: () => void
}) {
  const { t } = useTranslation()
  return (
    <div
      data-testid="world-plane-form"
      onKeyDown={(e) => {
        if (e.key === "Escape" && !saving) {
          e.stopPropagation()
          onCancel()
        }
      }}
      className="flex flex-col gap-3 rounded-xl bg-secondary/35 p-4"
    >
      <div className="grid grid-cols-1 gap-2.5 @md/main:grid-cols-3">
        <label className="flex flex-col gap-1 text-xs">
          <span className="text-muted-foreground">{t("novel.worldLibrary.planes.fieldName")}</span>
          <input type="text" data-testid="world-plane-name-input" disabled={saving} value={draft.name} onChange={(e) => onChange({ ...draft, name: e.target.value })} placeholder={t("novel.worldLibrary.planes.fieldNamePlaceholder")} className={INPUT_CLS} />
        </label>
        <label className="flex flex-col gap-1 text-xs">
          <span className="text-muted-foreground">{t("novel.worldLibrary.planes.fieldEntry")}</span>
          <input type="text" data-testid="world-plane-entry-input" disabled={saving} value={draft.entryCondition} onChange={(e) => onChange({ ...draft, entryCondition: e.target.value })} placeholder={t("novel.worldLibrary.planes.fieldEntryPlaceholder")} className={INPUT_CLS} />
        </label>
        <label className="flex flex-col gap-1 text-xs">
          <span className="text-muted-foreground">{t("novel.worldLibrary.planes.fieldTimeRatio")}</span>
          <input type="text" data-testid="world-plane-time-input" disabled={saving} value={draft.timeRatio} onChange={(e) => onChange({ ...draft, timeRatio: e.target.value })} placeholder={t("novel.worldLibrary.planes.fieldTimeRatioPlaceholder")} className={INPUT_CLS} />
        </label>
        <label className="flex flex-col gap-1 text-xs @md/main:col-span-2">
          <span className="text-muted-foreground">{t("novel.worldLibrary.planes.fieldRuleOverride")}</span>
          <input type="text" data-testid="world-plane-rule-input" disabled={saving} value={draft.ruleOverride} onChange={(e) => onChange({ ...draft, ruleOverride: e.target.value })} placeholder={t("novel.worldLibrary.planes.fieldRuleOverridePlaceholder")} className={INPUT_CLS} />
        </label>
        <label className="flex flex-col gap-1 text-xs">
          <span className="text-muted-foreground">{t("novel.worldLibrary.planes.fieldRisk")}</span>
          <input type="text" data-testid="world-plane-risk-input" disabled={saving} value={draft.riskNote} onChange={(e) => onChange({ ...draft, riskNote: e.target.value })} placeholder={t("novel.worldLibrary.planes.fieldRiskPlaceholder")} className={INPUT_CLS} />
        </label>
      </div>
      {errorText ? <p role="alert" className="text-xs text-destructive">{errorText}</p> : null}
      <div className="flex justify-end gap-2">
        <button type="button" disabled={saving} onClick={onCancel} className="editorial-press rounded-full border border-border px-3.5 py-1.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground">
          {t("novel.worldLibrary.cancel")}
        </button>
        <button type="button" data-testid="world-plane-save-btn" disabled={saving || !draft.name.trim() || !draft.ruleOverride.trim()} onClick={onSubmit} className="editorial-press inline-flex items-center gap-1.5 rounded-full bg-primary px-3.5 py-1.5 text-xs font-semibold text-primary-foreground hover:bg-primary/90 disabled:opacity-50">
          {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : null}
          <span>{saving ? t("novel.worldLibrary.saving") : t("novel.worldLibrary.save")}</span>
        </button>
      </div>
    </div>
  )
}

function PlaneRuleRow({
  plane,
  saving,
  confirming,
  onEdit,
  onRequestDelete,
  onCancelDelete,
  onConfirmDelete,
}: {
  readonly plane: WorldPlaneRule
  readonly saving: boolean
  readonly confirming: boolean
  readonly onEdit: () => void
  readonly onRequestDelete: () => void
  readonly onCancelDelete: () => void
  readonly onConfirmDelete: () => void
}) {
  const { t } = useTranslation()
  return (
    <div data-testid={`world-plane-row-${plane.id}`} className="flex flex-wrap items-start justify-between gap-2 py-2.5">
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="break-words text-sm font-semibold text-foreground">{plane.name}</span>
          {plane.timeRatio ? (
            <span className="rounded-full bg-secondary px-2 py-0.5 text-xs tabular-nums text-muted-foreground">
              {plane.timeRatio}
            </span>
          ) : null}
          {plane.entryCondition ? (
            <span className="rounded-full bg-primary/10 px-2 py-0.5 text-xs text-primary">
              {plane.entryCondition}
            </span>
          ) : null}
        </div>
        <p className="break-words text-xs leading-relaxed text-foreground">{plane.ruleOverride}</p>
        {plane.riskNote ? <p className="break-words text-xs text-warning-foreground">{plane.riskNote}</p> : null}
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {confirming ? (
          <InlineConfirmDelete
            ariaLabel={t("novel.worldLibrary.planes.confirmDeletePlane", { name: plane.name })}
            confirmTestId={`world-plane-confirm-delete-${plane.id}`}
            saving={saving}
            onConfirm={onConfirmDelete}
            onCancel={onCancelDelete}
          />
        ) : (
          <>
            <button type="button" disabled={saving} aria-label={t("novel.worldLibrary.planes.editPlaneAria", { name: plane.name })} onClick={onEdit} className="editorial-press inline-flex min-h-8 min-w-8 items-center justify-center rounded-full text-muted-foreground hover:bg-accent hover:text-foreground">
              <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
            <button type="button" disabled={saving} data-testid={`world-plane-delete-${plane.id}`} aria-label={t("novel.worldLibrary.planes.deletePlaneAria", { name: plane.name })} onClick={onRequestDelete} className="editorial-press inline-flex min-h-8 min-w-8 items-center justify-center rounded-full text-muted-foreground hover:bg-destructive/10 hover:text-destructive">
              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </>
        )}
      </div>
    </div>
  )
}

function WorldPlanesAccordionSection({
  planes,
  projectPath,
  saving,
  onUpsertPlane,
  onRemovePlane,
}: {
  readonly planes: readonly WorldPlaneRule[]
  readonly projectPath: string | null
  readonly saving: boolean
  readonly onUpsertPlane: (plane: WorldPlaneRule) => Promise<boolean>
  readonly onRemovePlane: (id: string) => Promise<boolean>
}) {
  const { t } = useTranslation()
  const panelId = useId()
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState<PlaneDraft | null>(null)
  const [errorText, setErrorText] = useState<string | null>(null)
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)

  useEffect(() => {
    setOpen(false)
    setDraft(null)
    setErrorText(null)
    setConfirmDeleteId(null)
  }, [projectPath])

  const handleSave = async () => {
    if (!draft) return
    if (!draft.name.trim() || !draft.ruleOverride.trim()) {
      setErrorText(t("novel.worldLibrary.planes.requiredError"))
      return
    }
    setErrorText(null)
    const ok = await onUpsertPlane({
      id: draft.id,
      name: draft.name.trim(),
      ruleOverride: draft.ruleOverride.trim(),
      ...(draft.entryCondition.trim() ? { entryCondition: draft.entryCondition.trim() } : {}),
      ...(draft.timeRatio.trim() ? { timeRatio: draft.timeRatio.trim() } : {}),
      ...(draft.riskNote.trim() ? { riskNote: draft.riskNote.trim() } : {}),
    })
    if (ok) setDraft(null)
  }

  return (
    <section data-testid="world-planes-section" className="flex flex-col gap-2 border-t border-border/65 pt-4">
      <button
        type="button"
        data-testid="world-planes-toggle"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((prev) => !prev)}
        className="editorial-press flex w-full items-center justify-between gap-3 rounded-lg py-1.5 text-left hover:bg-accent/35"
      >
        <span className="flex min-w-0 items-center gap-2">
          <ChevronRight aria-hidden="true" className={`h-4 w-4 shrink-0 text-muted-foreground transition-transform duration-200 ${open ? "rotate-90" : ""}`} />
          <Layers className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
          <span className="truncate text-[15px] font-semibold text-foreground">{t("novel.worldLibrary.planes.title")}</span>
          <span className="rounded-full bg-secondary px-2 py-0.5 text-xs tabular-nums text-muted-foreground">{planes.length}</span>
        </span>
        <span className="shrink-0 text-xs text-muted-foreground">
          {open ? t("novel.worldLibrary.planes.collapseHint") : t("novel.worldLibrary.planes.expandHint")}
        </span>
      </button>

      <div id={panelId} className="collapsible-panel" data-open={open ? "true" : "false"}>
        <div className="min-h-0">
          <div className="flex flex-col gap-3 pt-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs leading-relaxed text-muted-foreground">{t("novel.worldLibrary.planes.subtitle")}</p>
              <button
                type="button"
                disabled={saving}
                data-testid="world-plane-add-btn"
                aria-label={t("novel.worldLibrary.planes.addPlane")}
                onClick={() => {
                  setDraft(createPlaneDraft())
                  setErrorText(null)
                }}
                className="editorial-press inline-flex shrink-0 items-center gap-1 rounded-full border border-border bg-card px-3 py-1 text-xs font-semibold text-foreground hover:bg-accent/60"
              >
                <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{t("novel.worldLibrary.planes.addPlane")}</span>
              </button>
            </div>

            {draft ? (
              <PlaneRuleEditorForm
                draft={draft}
                saving={saving}
                errorText={errorText}
                onChange={setDraft}
                onSubmit={() => { void handleSave() }}
                onCancel={() => { setDraft(null); setErrorText(null) }}
              />
            ) : null}

            {planes.length === 0 ? (
              <p className="py-2 text-xs text-muted-foreground">{t("novel.worldLibrary.planes.empty")}</p>
            ) : (
              <div className="divide-y divide-border/55">
                {planes.map((plane) => (
                  <PlaneRuleRow
                    key={plane.id}
                    plane={plane}
                    saving={saving}
                    confirming={confirmDeleteId === plane.id}
                    onEdit={() => { setDraft(createPlaneDraft(plane)); setErrorText(null) }}
                    onRequestDelete={() => setConfirmDeleteId(plane.id)}
                    onCancelDelete={() => setConfirmDeleteId(null)}
                    onConfirmDelete={() => {
                      void onRemovePlane(plane.id).then((ok) => { if (ok) setConfirmDeleteId(null) })
                    }}
                  />
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </section>
  )
}

function UnlistedCastLocationsStrip({
  unlistedCastLocations,
  saving,
  onCapture,
}: {
  readonly unlistedCastLocations: readonly string[]
  readonly saving: boolean
  readonly onCapture: (name: string) => void
}) {
  const { t } = useTranslation()
  if (unlistedCastLocations.length === 0) return null
  return (
    <div data-testid="world-location-unlisted-strip" className="flex flex-wrap items-center gap-2 rounded-lg bg-secondary/45 px-3 py-2 text-xs">
      <span className="inline-flex items-center gap-1 text-muted-foreground">
        <Sparkles className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
        <span>{t("novel.worldLibrary.geography.unlistedCastHint")}</span>
      </span>
      {unlistedCastLocations.map((locName) => (
        <button
          key={locName}
          type="button"
          disabled={saving}
          data-testid={`world-location-capture-${locName}`}
          onClick={() => onCapture(locName)}
          className="editorial-press inline-flex items-center gap-1 rounded-full border border-primary/35 bg-background px-2.5 py-0.5 text-xs font-semibold text-primary hover:bg-primary/10"
        >
          <Plus className="h-3 w-3" aria-hidden="true" />
          <span>{t("novel.worldLibrary.geography.captureLocation", { name: locName })}</span>
        </button>
      ))}
    </div>
  )
}

function buildLocationTree(locations: readonly WorldLocationNode[]) {
  const byId = new Map(locations.map((loc) => [loc.id, loc]))
  const childrenByParent = new Map<string, WorldLocationNode[]>()
  const roots: WorldLocationNode[] = []
  for (const loc of locations) {
    if (loc.parentId && byId.has(loc.parentId) && loc.parentId !== loc.id) {
      const list = childrenByParent.get(loc.parentId)
      if (list) list.push(loc)
      else childrenByParent.set(loc.parentId, [loc])
    } else {
      roots.push(loc)
    }
  }
  const reachable = new Set<string>()
  const visit = (node: WorldLocationNode) => {
    if (reachable.has(node.id)) return
    reachable.add(node.id)
    for (const child of childrenByParent.get(node.id) ?? []) visit(child)
  }
  for (const r of roots) visit(r)
  // 环分量兜底：若存在孤立父子环，将其首节点并入根集合确保全部节点可见且不误报空态
  for (const loc of locations) {
    if (!reachable.has(loc.id)) {
      roots.push(loc)
      visit(loc)
    }
  }
  return { byId, roots, childrenByParent }
}

function LocationTreeEmptyState() {
  const { t } = useTranslation()
  return (
    <div className="flex flex-col items-center justify-center gap-2 rounded-xl bg-secondary/25 px-4 py-6 text-center">
      <span aria-hidden="true" className="flex h-10 w-10 items-center justify-center rounded-full bg-secondary/85 text-foreground">
        <MapPin className="h-4 w-4" />
      </span>
      <p className="text-sm font-semibold text-foreground">{t("novel.worldLibrary.geography.emptyTitle")}</p>
      <p className="max-w-md text-xs text-muted-foreground">{t("novel.worldLibrary.geography.emptyDesc")}</p>
    </div>
  )
}

export function WorldGeographyPlanesPanel({
  blueprint,
  castLocations = [],
  projectPath,
  saving,
  onUpsertLocation,
  onRemoveLocation,
  onUpsertPlane,
  onRemovePlane,
}: WorldGeographyPlanesPanelProps) {
  const { t } = useTranslation()
  const locations = useMemo(() => (Array.isArray(blueprint.locations) ? blueprint.locations : []), [blueprint.locations])
  const planes = useMemo(() => (Array.isArray(blueprint.planes) ? blueprint.planes : []), [blueprint.planes])
  const factionSuggestions = useMemo(() => (Array.isArray(blueprint.layers?.factions) ? blueprint.layers.factions : []), [blueprint.layers?.factions])
  const unlistedCastLocations = useMemo(() => collectUnlistedCastLocations(blueprint, castLocations), [blueprint, castLocations])

  const [draft, setDraft] = useState<LocationDraft | null>(null)
  const [errorText, setErrorText] = useState<string | null>(null)
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)

  useEffect(() => {
    setDraft(null)
    setErrorText(null)
    setConfirmDeleteId(null)
  }, [projectPath])

  const { byId, roots, childrenByParent } = useMemo(() => buildLocationTree(locations), [locations])

  const handleSaveLocation = async () => {
    if (!draft) return
    if (!draft.name.trim()) {
      setErrorText(t("novel.worldLibrary.geography.nameRequired"))
      return
    }
    setErrorText(null)
    const ok = await onUpsertLocation({
      id: draft.id,
      name: draft.name.trim(),
      ...(draft.parentId ? { parentId: draft.parentId } : {}),
      regionType: draft.regionType,
      ...(draft.faction.trim() ? { faction: draft.faction.trim() } : {}),
      ...(draft.travelNote.trim() ? { travelNote: draft.travelNote.trim() } : {}),
      ...(draft.climateOrFeature.trim() ? { climateOrFeature: draft.climateOrFeature.trim() } : {}),
    })
    if (ok) setDraft(null)
  }

  return (
    <div data-testid="world-geography-planes-panel" className="flex flex-col gap-5">
      <section data-testid="world-geography-locations-section" className="flex flex-col gap-3">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 space-y-1">
            <div className="flex items-center gap-2">
              <Compass className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
              <h3 className="text-[15px] font-semibold text-foreground">{t("novel.worldLibrary.geography.title")}</h3>
              <span className="rounded-full bg-secondary px-2 py-0.5 text-xs tabular-nums text-muted-foreground">{locations.length}</span>
            </div>
            <p className="text-xs leading-relaxed text-muted-foreground">{t("novel.worldLibrary.geography.subtitle")}</p>
          </div>
          <button
            type="button"
            disabled={saving}
            data-testid="world-location-add-btn"
            onClick={() => { setDraft(createLocationDraft()); setErrorText(null) }}
            className="editorial-press inline-flex shrink-0 items-center gap-1.5 rounded-full border border-border bg-card px-3.5 py-1.5 text-xs font-semibold text-foreground hover:bg-accent/60"
          >
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{t("novel.worldLibrary.geography.addLocation")}</span>
          </button>
        </div>

        <UnlistedCastLocationsStrip
          unlistedCastLocations={unlistedCastLocations}
          saving={saving}
          onCapture={(locName) => {
            void onUpsertLocation({
              id: `loc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
              name: locName,
              regionType: "landmark",
            })
          }}
        />

        {draft ? (
          <LocationEditorForm
            draft={draft}
            allLocations={locations}
            factionSuggestions={factionSuggestions}
            saving={saving}
            errorText={errorText}
            onChange={setDraft}
            onSubmit={() => { void handleSaveLocation() }}
            onCancel={() => { setDraft(null); setErrorText(null) }}
          />
        ) : null}

        {roots.length === 0 ? (
          <LocationTreeEmptyState />
        ) : (
          <div className="divide-y divide-border/55">
            {roots.map((root) => (
              <LocationTreeNodeRow
                key={root.id}
                node={root}
                childrenByParent={childrenByParent}
                byId={byId}
                ancestors={new Set()}
                depth={0}
                saving={saving}
                confirmDeleteId={confirmDeleteId}
                onRequestDelete={setConfirmDeleteId}
                onCancelDelete={() => setConfirmDeleteId(null)}
                onConfirmDelete={(id) => {
                  void onRemoveLocation(id).then((ok) => { if (ok) setConfirmDeleteId(null) })
                }}
                onAddChild={(parentId) => { setDraft(createLocationDraft(parentId)); setErrorText(null) }}
                onEdit={(node) => { setDraft(createLocationDraft("", node)); setErrorText(null) }}
              />
            ))}
          </div>
        )}
      </section>

      <WorldPlanesAccordionSection
        planes={planes}
        projectPath={projectPath}
        saving={saving}
        onUpsertPlane={onUpsertPlane}
        onRemovePlane={onRemovePlane}
      />
    </div>
  )
}
