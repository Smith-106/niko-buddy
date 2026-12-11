// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 力量与境界阶梯编辑器面板（挂载于 WorldLibraryView「规则与起源」分组）。
 *
 * 写入 `.novel/world-blueprint.json` 的 `powerSystems`，同时向：
 * 1) `numeric-fact-checker` 提供权威升/降序境界映射与跨大境界防误报；
 * 2) `StateLedgerCultivationPane` 提供角色突破时的只读境界建议。
 * 零硬编码 CJK。
 */

import { useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import { ArrowDown, ArrowRight, ArrowUp, Check, Flame, Loader2, Pencil, Plus, Trash2, X } from "lucide-react"
import type { WorldBlueprint, WorldPowerSystemSpec } from "@/lib/novel/canon"
import { splitCsvTerms } from "./world-library-helpers"

export interface WorldPowerLadderPanelProps {
  readonly blueprint: WorldBlueprint
  readonly projectPath: string | null
  readonly saving: boolean
  readonly onUpsertPowerSystem: (spec: WorldPowerSystemSpec) => Promise<boolean>
  readonly onRemovePowerSystem: (id: string) => Promise<boolean>
}

interface RankDraft {
  key: string
  name: string
  subLevelsRaw: string
  aliasesRaw: string
  ceiling: string
  forbidAbilitiesRaw: string
}

interface PowerSystemDraft {
  id: string
  name: string
  direction: "ascending" | "descending"
  costOrTaboo: string
  allowRegressionRaw: string
  ranks: RankDraft[]
}

let powerDraftSeq = 0

function nextPowerLocalId(prefix: string): string {
  powerDraftSeq += 1
  const uid =
    typeof globalThis.crypto?.randomUUID === "function"
      ? globalThis.crypto.randomUUID().slice(0, 8)
      : `${Date.now().toString(36)}-${powerDraftSeq}`
  return `${prefix}-${uid}`
}

function makeEmptyRankDraft(idx: number): RankDraft {
  return {
    key: nextPowerLocalId(`rank-${idx}`),
    name: "",
    subLevelsRaw: "",
    aliasesRaw: "",
    ceiling: "",
    forbidAbilitiesRaw: "",
  }
}

function createEmptyPowerDraft(): PowerSystemDraft {
  return {
    id: nextPowerLocalId("ps"),
    name: "",
    direction: "ascending",
    costOrTaboo: "",
    allowRegressionRaw: "",
    ranks: [makeEmptyRankDraft(0), makeEmptyRankDraft(1)],
  }
}

function powerSystemToDraft(sys: WorldPowerSystemSpec): PowerSystemDraft {
  const safeRanks = Array.isArray(sys.ranks) ? sys.ranks : []
  const ordered = [...safeRanks].sort((a, b) =>
    sys.direction === "descending" ? b.order - a.order : a.order - b.order,
  )
  return {
    id: sys.id,
    name: sys.name,
    direction: sys.direction,
    costOrTaboo: sys.costOrTaboo ?? "",
    allowRegressionRaw: (Array.isArray(sys.allowRegressionPhrases) ? sys.allowRegressionPhrases : []).join(", "),
    ranks: ordered.map((r, idx) => ({
      key: r.id || `${sys.id}-r-${idx}`,
      name: r.name,
      subLevelsRaw: r.subLevels ? String(r.subLevels) : "",
      aliasesRaw: (Array.isArray(r.aliases) ? r.aliases : []).join(", "),
      ceiling: r.ceiling ?? "",
      forbidAbilitiesRaw: (Array.isArray(r.forbidAbilityTerms) ? r.forbidAbilityTerms : []).join(", "),
    })),
  }
}

const POWER_INPUT_CLS =
  "w-full min-w-0 rounded-md border border-border bg-background px-2.5 py-1.5 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"

function PowerRankEditorRow({
  rank,
  idx,
  total,
  saving,
  onUpdate,
  onMove,
  onRemove,
}: {
  readonly rank: RankDraft
  readonly idx: number
  readonly total: number
  readonly saving: boolean
  readonly onUpdate: (patch: Partial<RankDraft>) => void
  readonly onMove: (delta: -1 | 1) => void
  readonly onRemove: () => void
}) {
  const { t } = useTranslation()
  return (
    <div className="grid grid-cols-1 gap-1.5 rounded-lg bg-background/80 p-2 @md/main:grid-cols-12">
      <input
        type="text"
        disabled={saving}
        data-testid={`world-power-rank-name-${idx}`}
        aria-label={t("novel.worldLibrary.powerLadder.rankNamePlaceholder", { index: idx + 1 })}
        value={rank.name}
        onChange={(e) => onUpdate({ name: e.target.value })}
        placeholder={t("novel.worldLibrary.powerLadder.rankNamePlaceholder", { index: idx + 1 })}
        className={`${POWER_INPUT_CLS} @md/main:col-span-3`}
      />
      <input
        type="number"
        min={2}
        disabled={saving}
        aria-label={t("novel.worldLibrary.powerLadder.subLevelsPlaceholder")}
        value={rank.subLevelsRaw}
        onChange={(e) => onUpdate({ subLevelsRaw: e.target.value })}
        placeholder={t("novel.worldLibrary.powerLadder.subLevelsPlaceholder")}
        className={`${POWER_INPUT_CLS} tabular-nums @md/main:col-span-2`}
      />
      <input
        type="text"
        disabled={saving}
        aria-label={t("novel.worldLibrary.powerLadder.aliasesPlaceholder")}
        value={rank.aliasesRaw}
        onChange={(e) => onUpdate({ aliasesRaw: e.target.value })}
        placeholder={t("novel.worldLibrary.powerLadder.aliasesPlaceholder")}
        className={`${POWER_INPUT_CLS} @md/main:col-span-2`}
      />
      <input
        type="text"
        disabled={saving}
        aria-label={t("novel.worldLibrary.powerLadder.forbidAbilitiesPlaceholder")}
        value={rank.forbidAbilitiesRaw}
        onChange={(e) => onUpdate({ forbidAbilitiesRaw: e.target.value })}
        placeholder={t("novel.worldLibrary.powerLadder.forbidAbilitiesPlaceholder")}
        className={`${POWER_INPUT_CLS} @md/main:col-span-3`}
      />
      <div className="flex items-center justify-end gap-0.5 @md/main:col-span-2">
        <button
          type="button"
          disabled={saving || idx === 0}
          aria-label={t("novel.worldLibrary.powerLadder.moveUp")}
          onClick={() => onMove(-1)}
          className="editorial-press inline-flex min-h-7 min-w-7 items-center justify-center rounded-full text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-35"
        >
          <ArrowUp className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
        <button
          type="button"
          disabled={saving || idx === total - 1}
          aria-label={t("novel.worldLibrary.powerLadder.moveDown")}
          onClick={() => onMove(1)}
          className="editorial-press inline-flex min-h-7 min-w-7 items-center justify-center rounded-full text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-35"
        >
          <ArrowDown className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
        <button
          type="button"
          disabled={saving || total <= 1}
          aria-label={t("novel.worldLibrary.delete")}
          onClick={onRemove}
          className="editorial-press inline-flex min-h-7 min-w-7 items-center justify-center rounded-full text-muted-foreground hover:bg-destructive/10 hover:text-destructive disabled:opacity-35"
        >
          <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </div>
    </div>
  )
}

function PowerSystemEditorForm({
  draft,
  saving,
  errorCode,
  onChange,
  onSubmit,
  onCancel,
}: {
  readonly draft: PowerSystemDraft
  readonly saving: boolean
  readonly errorCode: string | null
  readonly onChange: (next: PowerSystemDraft) => void
  readonly onSubmit: () => void
  readonly onCancel: () => void
}) {
  const { t } = useTranslation()

  const updateRank = (idx: number, patch: Partial<RankDraft>) => {
    const nextRanks = draft.ranks.map((r, i) => (i === idx ? { ...r, ...patch } : r))
    onChange({ ...draft, ranks: nextRanks })
  }

  const moveRank = (idx: number, delta: -1 | 1) => {
    const target = idx + delta
    if (target < 0 || target >= draft.ranks.length) return
    const nextRanks = [...draft.ranks]
    const [moved] = nextRanks.splice(idx, 1)
    if (moved) nextRanks.splice(target, 0, moved)
    onChange({ ...draft, ranks: nextRanks })
  }

  return (
    <div
      data-testid="world-power-editor-form"
      onKeyDown={(e) => {
        if (e.key === "Escape" && !saving) {
          e.stopPropagation()
          onCancel()
        }
      }}
      className="flex flex-col gap-3 rounded-xl bg-secondary/40 p-4 text-xs"
    >
      <div className="grid grid-cols-1 gap-2 @md/main:grid-cols-3">
        <label className="flex flex-col gap-1 text-xs">
          <span className="text-muted-foreground">{t("novel.worldLibrary.powerLadder.nameLabel")}</span>
          <input
            type="text"
            disabled={saving}
            data-testid="world-power-name-input"
            value={draft.name}
            onChange={(e) => onChange({ ...draft, name: e.target.value })}
            placeholder={t("novel.worldLibrary.powerLadder.namePlaceholder")}
            className={POWER_INPUT_CLS}
          />
        </label>
        <label className="flex flex-col gap-1 text-xs">
          <span className="text-muted-foreground">{t("novel.worldLibrary.powerLadder.directionLabel")}</span>
          <select
            disabled={saving}
            data-testid="world-power-direction-select"
            value={draft.direction}
            onChange={(e) => onChange({ ...draft, direction: e.target.value as "ascending" | "descending" })}
            className={POWER_INPUT_CLS}
          >
            <option value="ascending">{t("novel.worldLibrary.powerLadder.dirAscending")}</option>
            <option value="descending">{t("novel.worldLibrary.powerLadder.dirDescending")}</option>
          </select>
        </label>
        <label className="flex flex-col gap-1 text-xs">
          <span className="text-muted-foreground">{t("novel.worldLibrary.powerLadder.costLabel")}</span>
          <input
            type="text"
            disabled={saving}
            value={draft.costOrTaboo}
            onChange={(e) => onChange({ ...draft, costOrTaboo: e.target.value })}
            placeholder={t("novel.worldLibrary.powerLadder.costPlaceholder")}
            className={POWER_INPUT_CLS}
          />
        </label>
      </div>

      <label className="flex flex-col gap-1 text-xs">
        <span className="text-muted-foreground">{t("novel.worldLibrary.powerLadder.regressionPhrasesLabel")}</span>
        <input
          type="text"
          disabled={saving}
          value={draft.allowRegressionRaw}
          onChange={(e) => onChange({ ...draft, allowRegressionRaw: e.target.value })}
          placeholder={t("novel.worldLibrary.powerLadder.regressionPhrasesPlaceholder")}
          className={POWER_INPUT_CLS}
        />
      </label>

      <div className="flex flex-col gap-2">
        <div className="flex items-center justify-between">
          <span className="text-xs font-semibold text-foreground">{t("novel.worldLibrary.powerLadder.ranksTitle")}</span>
          <button
            type="button"
            disabled={saving}
            data-testid="world-power-add-rank-btn"
            onClick={() => onChange({ ...draft, ranks: [...draft.ranks, makeEmptyRankDraft(draft.ranks.length)] })}
            className="editorial-press inline-flex items-center gap-1 rounded-full border border-border bg-background px-2.5 py-1 text-xs font-semibold hover:bg-accent"
          >
            <Plus className="h-3 w-3" aria-hidden="true" />
            <span>{t("novel.worldLibrary.powerLadder.addRank")}</span>
          </button>
        </div>

        <div className={`flex flex-col gap-1.5 ${draft.ranks.length > 10 ? "max-h-80 overflow-y-auto subtle-scroll pr-1" : ""}`}>
          {draft.ranks.map((rank, idx) => (
            <PowerRankEditorRow
              key={rank.key}
              rank={rank}
              idx={idx}
              total={draft.ranks.length}
              saving={saving}
              onUpdate={(patch) => updateRank(idx, patch)}
              onMove={(delta) => moveRank(idx, delta)}
              onRemove={() => onChange({ ...draft, ranks: draft.ranks.filter((_, i) => i !== idx) })}
            />
          ))}
        </div>
      </div>

      {errorCode ? <p role="alert" className="text-xs text-destructive" data-testid="world-power-form-error">{t(errorCode)}</p> : null}

      <div className="flex justify-end gap-2">
        <button
          type="button"
          disabled={saving}
          onClick={onCancel}
          className="editorial-press inline-flex items-center gap-1 rounded-full border border-border bg-background px-3.5 py-1.5 text-xs hover:bg-accent"
        >
          <X className="h-3 w-3" aria-hidden="true" />
          <span>{t("novel.worldLibrary.cancel")}</span>
        </button>
        <button
          type="button"
          disabled={saving}
          data-testid="world-power-save-btn"
          onClick={onSubmit}
          className="editorial-press inline-flex items-center gap-1 rounded-full bg-primary px-3.5 py-1.5 text-xs font-semibold text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
        >
          {saving ? <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" /> : <Check className="h-3 w-3" aria-hidden="true" />}
          <span>{saving ? t("novel.worldLibrary.saving") : t("novel.worldLibrary.save")}</span>
        </button>
      </div>
    </div>
  )
}

function PowerSystemCard({
  spec,
  saving,
  confirmingDelete,
  onEdit,
  onRequestRemove,
  onCancelRemove,
  onConfirmRemove,
}: {
  readonly spec: WorldPowerSystemSpec
  readonly saving: boolean
  readonly confirmingDelete: boolean
  readonly onEdit: (spec: WorldPowerSystemSpec) => void
  readonly onRequestRemove: (id: string) => void
  readonly onCancelRemove: () => void
  readonly onConfirmRemove: (id: string) => void
}) {
  const { t } = useTranslation()
  const safeRanks = Array.isArray(spec.ranks) ? spec.ranks : []
  const ordered = [...safeRanks].sort((a, b) =>
    spec.direction === "descending" ? b.order - a.order : a.order - b.order,
  )
  return (
    <article
      data-testid={`world-power-item-${spec.id}`}
      className="flex flex-col gap-2 py-3 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span className="break-words text-sm font-semibold text-foreground">{spec.name}</span>
          <span className="rounded-full bg-secondary px-2 py-0.5 text-xs text-muted-foreground">
            {spec.direction === "descending"
              ? t("novel.worldLibrary.powerLadder.dirDescending")
              : t("novel.worldLibrary.powerLadder.dirAscending")}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {confirmingDelete ? (
            <div
              role="alertdialog"
              aria-label={t("novel.worldLibrary.powerLadder.deleteSystemAria", { name: spec.name })}
              onKeyDown={(e) => {
                if (e.key === "Escape" && !saving) {
                  e.stopPropagation()
                  onCancelRemove()
                }
              }}
              className="flex items-center gap-1.5 rounded-full bg-destructive/10 px-2.5 py-1 text-xs"
            >
              <span className="text-destructive">{t("novel.worldLibrary.confirmDeletePrompt")}</span>
              <button
                type="button"
                disabled={saving}
                data-testid={`world-power-confirm-delete-${spec.id}`}
                onClick={() => onConfirmRemove(spec.id)}
                className="editorial-press rounded-full bg-destructive px-2 py-0.5 text-xs font-semibold text-destructive-foreground disabled:opacity-50"
              >
                {t("novel.worldLibrary.delete")}
              </button>
              <button
                type="button"
                disabled={saving}
                onClick={onCancelRemove}
                className="editorial-press rounded-full border border-border bg-background px-2 py-0.5 text-xs text-foreground"
              >
                {t("novel.worldLibrary.cancel")}
              </button>
            </div>
          ) : (
            <>
              <button
                type="button"
                disabled={saving}
                aria-label={t("novel.worldLibrary.powerLadder.editSystemAria", { name: spec.name })}
                data-testid={`world-power-edit-${spec.id}`}
                onClick={() => onEdit(spec)}
                className="editorial-press inline-flex min-h-8 min-w-8 items-center justify-center rounded-full text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50"
              >
                <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
              <button
                type="button"
                disabled={saving}
                aria-label={t("novel.worldLibrary.powerLadder.deleteSystemAria", { name: spec.name })}
                data-testid={`world-power-delete-${spec.id}`}
                onClick={() => onRequestRemove(spec.id)}
                className="editorial-press inline-flex min-h-8 min-w-8 items-center justify-center rounded-full text-muted-foreground hover:bg-destructive/10 hover:text-destructive disabled:opacity-50"
              >
                <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </>
          )}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        {ordered.map((rank, idx) => {
          const label = `${rank.name}${rank.subLevels && rank.subLevels > 1 ? ` (1-${rank.subLevels})` : ""}`
          return (
            <span key={`${spec.id}-${rank.name}-${idx}`} className="inline-flex max-w-full items-center gap-1">
              <span title={label} className="max-w-44 truncate rounded-full bg-primary/10 px-2.5 py-0.5 text-xs font-semibold text-foreground">
                {label}
              </span>
              {idx < ordered.length - 1 ? <ArrowRight className="h-3 w-3 shrink-0 text-muted-foreground" aria-hidden="true" /> : null}
            </span>
          )
        })}
      </div>
      {spec.costOrTaboo ? <p className="break-words text-xs leading-relaxed text-muted-foreground">{spec.costOrTaboo}</p> : null}
    </article>
  )
}

function validateAndBuildPowerSpec(
  draft: PowerSystemDraft,
): { ok: true; spec: WorldPowerSystemSpec } | { ok: false; errorCode: string } {
  if (!draft.name.trim()) return { ok: false, errorCode: "novel.worldLibrary.powerLadder.nameRequired" }
  const partialUnnamed = draft.ranks.some(
    (r) => !r.name.trim() && (r.subLevelsRaw.trim() || r.aliasesRaw.trim() || r.forbidAbilitiesRaw.trim()),
  )
  if (partialUnnamed) return { ok: false, errorCode: "novel.worldLibrary.powerLadder.blankRankName" }
  const namedRanks = draft.ranks.filter((r) => r.name.trim().length > 0)
  if (namedRanks.length === 0) return { ok: false, errorCode: "novel.worldLibrary.powerLadder.ranksRequired" }
  const cleanRanks: Array<{
    id: string
    name: string
    subLevels?: number
    aliases: string[]
    ceiling: string
    forbidAbilityTerms: string[]
  }> = []
  for (const r of namedRanks) {
    const subRaw = r.subLevelsRaw.trim()
    if (subRaw && !/^\d+$/.test(subRaw)) {
      return { ok: false, errorCode: "novel.worldLibrary.powerLadder.invalidSubLevels" }
    }
    const parsedSub = subRaw ? Number.parseInt(subRaw, 10) : undefined
    if (parsedSub !== undefined && parsedSub < 2) {
      return { ok: false, errorCode: "novel.worldLibrary.powerLadder.invalidSubLevels" }
    }
    cleanRanks.push({
      id: r.key,
      name: r.name.trim(),
      ...(parsedSub !== undefined ? { subLevels: parsedSub } : {}),
      aliases: splitCsvTerms(r.aliasesRaw),
      ceiling: r.ceiling.trim(),
      forbidAbilityTerms: splitCsvTerms(r.forbidAbilitiesRaw),
    })
  }
  const allowRegressionPhrases = splitCsvTerms(draft.allowRegressionRaw)
  return {
    ok: true,
    spec: {
      id: draft.id,
      name: draft.name.trim(),
      direction: draft.direction,
      ranks: cleanRanks.map((r, idx) => ({
        id: r.id || `rank-${idx + 1}`,
        name: r.name,
        order: draft.direction === "descending" ? cleanRanks.length - idx : idx + 1,
        ...(r.subLevels !== undefined ? { subLevels: r.subLevels } : {}),
        ...(r.aliases.length > 0 ? { aliases: r.aliases } : {}),
        ...(r.ceiling ? { ceiling: r.ceiling } : {}),
        ...(r.forbidAbilityTerms.length > 0 ? { forbidAbilityTerms: r.forbidAbilityTerms } : {}),
      })),
      ...(draft.costOrTaboo.trim() ? { costOrTaboo: draft.costOrTaboo.trim() } : {}),
      ...(allowRegressionPhrases.length > 0 ? { allowRegressionPhrases } : {}),
    },
  }
}

export function WorldPowerLadderPanel({
  blueprint,
  projectPath,
  saving,
  onUpsertPowerSystem,
  onRemovePowerSystem,
}: WorldPowerLadderPanelProps) {
  const { t } = useTranslation()
  const [draft, setDraft] = useState<PowerSystemDraft | null>(null)
  const [errorCode, setErrorCode] = useState<string | null>(null)
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)
  const systems = Array.isArray(blueprint.powerSystems) ? blueprint.powerSystems : []

  useEffect(() => {
    setDraft(null)
    setErrorCode(null)
    setConfirmDeleteId(null)
  }, [projectPath])

  const handleSubmit = async () => {
    if (!draft) return
    const result = validateAndBuildPowerSpec(draft)
    if (!result.ok) {
      setErrorCode(result.errorCode)
      return
    }
    setErrorCode(null)
    const ok = await onUpsertPowerSystem(result.spec)
    if (ok) setDraft(null)
  }

  return (
    <div
      data-testid="world-power-ladder-panel"
      className="flex flex-col gap-3.5 border-b border-border/65 pb-5"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <Flame className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
            <h3 className="text-[15px] font-semibold text-foreground">{t("novel.worldLibrary.powerLadder.title")}</h3>
          </div>
          <p className="text-xs leading-relaxed text-muted-foreground">{t("novel.worldLibrary.powerLadder.subtitle")}</p>
        </div>
        <button
          type="button"
          disabled={saving}
          data-testid="world-power-add-btn"
          onClick={() => {
            setErrorCode(null)
            setDraft(createEmptyPowerDraft())
          }}
          className="editorial-press inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-3.5 py-1.5 text-xs font-semibold text-foreground hover:bg-accent/60 disabled:opacity-50"
        >
          <Plus className="h-3.5 w-3.5" aria-hidden="true" />
          <span>{t("novel.worldLibrary.powerLadder.addSystem")}</span>
        </button>
      </div>

      {draft ? (
        <PowerSystemEditorForm
          draft={draft}
          saving={saving}
          errorCode={errorCode}
          onChange={setDraft}
          onSubmit={() => void handleSubmit()}
          onCancel={() => {
            setDraft(null)
            setErrorCode(null)
          }}
        />
      ) : null}

      {systems.length === 0 ? (
        <p className="text-xs text-muted-foreground" data-testid="world-power-empty">
          {t("novel.worldLibrary.powerLadder.empty")}
        </p>
      ) : (
        <div className="divide-y divide-border/55" data-testid="world-power-list">
          {systems.map((sys) => (
            <PowerSystemCard
              key={sys.id}
              spec={sys}
              saving={saving}
              confirmingDelete={confirmDeleteId === sys.id}
              onEdit={(item) => {
                setErrorCode(null)
                setConfirmDeleteId(null)
                setDraft(powerSystemToDraft(item))
              }}
              onRequestRemove={setConfirmDeleteId}
              onCancelRemove={() => setConfirmDeleteId(null)}
              onConfirmRemove={(id) => void onRemovePowerSystem(id).then((ok) => { if (ok) setConfirmDeleteId(null) })}
            />
          ))}
        </div>
      )}
    </div>
  )
}
