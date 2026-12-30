// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * state-ledger-character-pane.tsx — 角色状态卡网格与原位详情编辑器（零硬编码 CJK）。
 */

import { useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import {
  MapPin,
  Package,
  Pencil,
  Plus,
  Save,
  Shield,
  Skull,
  Sparkles,
  UserCheck,
  X,
} from "lucide-react"
import {
  splitCsvTokens,
  type CharacterEditPayload,
  type CharacterLedgerRow,
  type CharacterVitalFilter,
} from "./state-ledger-model"

export interface StateLedgerCharacterPaneProps {
  readonly rows: readonly CharacterLedgerRow[]
  readonly existingNames?: readonly string[]
  readonly vitalFilter: CharacterVitalFilter
  readonly onVitalFilterChange: (next: CharacterVitalFilter) => void
  readonly saving: boolean
  readonly readOnly?: boolean
  readonly onSaveCharacter: (payload: CharacterEditPayload) => Promise<boolean>
  readonly onJumpChapter: (chapter: number) => void
  readonly onInspectHolderItems: (holder: string) => void
}

interface CharacterDraftForm {
  characterName: string
  currentLocation: string
  status: string
  equipmentText: string
  abilitiesText: string
  isAlive: boolean
  deathChapter: string
  lastUpdatedChapter: string
  isNew: boolean
}

function rowToDraft(row: CharacterLedgerRow): CharacterDraftForm {
  const c = row.character
  return {
    characterName: c.characterName,
    currentLocation: c.currentLocation,
    status: c.status,
    equipmentText: c.equipment.join(", "),
    abilitiesText: c.abilities.join(", "),
    isAlive: row.isAlive,
    deathChapter: c.deathChapter ? String(c.deathChapter) : "",
    lastUpdatedChapter: String(Math.max(1, c.lastUpdatedChapter || 1)),
    isNew: false,
  }
}

function emptyCharacterDraft(): CharacterDraftForm {
  return {
    characterName: "",
    currentLocation: "",
    status: "",
    equipmentText: "",
    abilitiesText: "",
    isAlive: true,
    deathChapter: "",
    lastUpdatedChapter: "1",
    isNew: true,
  }
}

function CharacterEditSheet({
  draft,
  isDuplicateName,
  saving,
  onChange,
  onSubmit,
  onCancel,
}: {
  readonly draft: CharacterDraftForm
  readonly isDuplicateName: boolean
  readonly saving: boolean
  readonly onChange: (next: CharacterDraftForm) => void
  readonly onSubmit: () => void
  readonly onCancel: () => void
}) {
  const { t } = useTranslation()
  const inputCls = "rounded-md border border-border bg-background px-2.5 py-1.5 text-xs text-foreground"
  return (
    <div
      data-testid="state-ledger-character-editor"
      onKeyDown={(e) => {
        if (e.key === "Escape" && !saving) {
          e.stopPropagation()
          onCancel()
        }
      }}
      className="editorial-paper-sheet flex flex-col gap-3 p-4"
    >
      <div className="flex items-center justify-between gap-2 border-b border-border/60 pb-2">
        <h3 className="text-[15px] font-semibold text-foreground">
          {draft.isNew
            ? t("visualStudio.stateLedger.addCharacterTitle")
            : t("visualStudio.stateLedger.editCharacterTitle", { name: draft.characterName })}
        </h3>
        <button
          type="button"
          disabled={saving}
          onClick={onCancel}
          aria-label={t("common.cancel")}
          className="editorial-press rounded-full p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="grid grid-cols-1 gap-2.5 @md/main:grid-cols-2">
        <label className="flex flex-col gap-1 text-xs">
          <span className="text-muted-foreground">{t("visualStudio.stateLedger.fieldName")}</span>
          <input type="text" data-testid="character-form-name" disabled={saving || !draft.isNew} value={draft.characterName} onChange={(e) => onChange({ ...draft, characterName: e.target.value })} placeholder={t("visualStudio.stateLedger.fieldNamePlaceholder")} className={`${inputCls} disabled:opacity-65`} />
        </label>
        <label className="flex flex-col gap-1 text-xs">
          <span className="text-muted-foreground">{t("visualStudio.stateLedger.fieldLocation")}</span>
          <input type="text" data-testid="character-form-location" disabled={saving} value={draft.currentLocation} onChange={(e) => onChange({ ...draft, currentLocation: e.target.value })} placeholder={t("visualStudio.stateLedger.fieldLocationPlaceholder")} className={inputCls} />
        </label>
        <label className="flex flex-col gap-1 text-xs @md/main:col-span-2">
          <span className="text-muted-foreground">{t("visualStudio.stateLedger.fieldStatus")}</span>
          <input type="text" data-testid="character-form-status" disabled={saving} value={draft.status} onChange={(e) => onChange({ ...draft, status: e.target.value })} placeholder={t("visualStudio.stateLedger.fieldStatusPlaceholder")} className={inputCls} />
        </label>
        <label className="flex flex-col gap-1 text-xs">
          <span className="text-muted-foreground">{t("visualStudio.stateLedger.fieldEquipment")}</span>
          <input type="text" data-testid="character-form-equipment" disabled={saving} value={draft.equipmentText} onChange={(e) => onChange({ ...draft, equipmentText: e.target.value })} placeholder={t("visualStudio.stateLedger.fieldCsvPlaceholder")} className={inputCls} />
        </label>
        <label className="flex flex-col gap-1 text-xs">
          <span className="text-muted-foreground">{t("visualStudio.stateLedger.fieldAbilities")}</span>
          <input type="text" data-testid="character-form-abilities" disabled={saving} value={draft.abilitiesText} onChange={(e) => onChange({ ...draft, abilitiesText: e.target.value })} placeholder={t("visualStudio.stateLedger.fieldCsvPlaceholder")} className={inputCls} />
        </label>
        <label className="flex flex-col gap-1 text-xs">
          <span className="text-muted-foreground">{t("visualStudio.stateLedger.fieldUpdatedChapter")}</span>
          <input type="number" min={1} data-testid="character-form-chapter" disabled={saving} value={draft.lastUpdatedChapter} onChange={(e) => onChange({ ...draft, lastUpdatedChapter: e.target.value })} className={`${inputCls} tabular-nums`} />
        </label>
        <div className="flex items-end gap-3 text-xs">
          <label className="inline-flex cursor-pointer items-center gap-1.5 py-1.5">
            <input type="checkbox" data-testid="character-form-alive" disabled={saving} checked={draft.isAlive} onChange={(e) => onChange({ ...draft, isAlive: e.target.checked })} />
            <span className="text-foreground">{t("visualStudio.stateLedger.vitalAlive")}</span>
          </label>
          {!draft.isAlive && (
            <label className="flex flex-1 flex-col gap-1">
              <span className="text-muted-foreground">{t("visualStudio.stateLedger.fieldDeathChapter")}</span>
              <input type="number" min={1} disabled={saving} value={draft.deathChapter} onChange={(e) => onChange({ ...draft, deathChapter: e.target.value })} className="rounded-md border border-border bg-background px-2 py-1 text-xs tabular-nums text-foreground" />
            </label>
          )}
        </div>
      </div>

      {isDuplicateName ? (
        <p role="alert" data-testid="character-duplicate-alert" className="text-xs text-destructive">
          {t("visualStudio.stateLedger.duplicateCharacterError", { name: draft.characterName.trim() })}
        </p>
      ) : null}

      <div className="flex justify-end gap-2 pt-1">
        <button type="button" disabled={saving} onClick={onCancel} className="editorial-press rounded-full border border-border px-3.5 py-1.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground">
          {t("common.cancel")}
        </button>
        <button type="button" data-testid="character-form-submit" disabled={saving || isDuplicateName || !draft.characterName.trim()} onClick={onSubmit} className="editorial-press inline-flex items-center gap-1.5 rounded-full bg-primary px-3.5 py-1.5 text-xs font-semibold text-primary-foreground hover:bg-primary/90 disabled:opacity-50">
          <Save className="h-3.5 w-3.5" />
          <span>{saving ? t("visualStudio.stateLedger.saving") : t("common.save")}</span>
        </button>
      </div>
    </div>
  )
}

function CharacterLedgerCard({
  row,
  readOnly,
  onEdit,
  onJumpChapter,
  onInspectHolderItems,
}: {
  readonly row: CharacterLedgerRow
  readonly readOnly?: boolean
  readonly onEdit: () => void
  readonly onJumpChapter: (chapter: number) => void
  readonly onInspectHolderItems: (holder: string) => void
}) {
  const { t } = useTranslation()
  const c = row.character
  return (
    <article
      data-testid={`character-card-${c.characterName}`}
      className="editorial-paper-sheet flex flex-col justify-between gap-2.5 p-3.5"
    >
      <div className="flex flex-col gap-2">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <h3 className="truncate text-sm font-semibold text-foreground">{c.characterName}</h3>
              <span
                className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-semibold ${
                  row.isAlive ? "bg-success/15 text-success-foreground" : "bg-destructive/15 text-destructive"
                }`}
              >
                {row.isAlive ? <UserCheck className="h-3 w-3" /> : <Skull className="h-3 w-3" />}
                <span>{row.isAlive ? t("visualStudio.stateLedger.vitalAlive") : t("visualStudio.stateLedger.vitalDeceased")}</span>
              </span>
              {c.cultivation?.realm && (
                <span className="inline-flex max-w-full items-center gap-1 rounded-full bg-primary/10 px-2 py-0.5 text-xs font-semibold text-primary">
                  <Sparkles className="h-3 w-3 shrink-0" />
                  <span className="truncate">{c.cultivation.realm}{c.cultivation.stage ? `·${c.cultivation.stage}` : ""}</span>
                </span>
              )}
            </div>
            {c.currentLocation && (
              <p className="mt-1 flex items-center gap-1 text-xs text-muted-foreground">
                <MapPin className="h-3 w-3 shrink-0" />
                <span className="truncate">{c.currentLocation}</span>
              </p>
            )}
          </div>
          <button
            type="button"
            data-testid={`edit-character-${c.characterName}`}
            disabled={readOnly}
            onClick={onEdit}
            aria-label={t("visualStudio.stateLedger.editAction")}
            className="rounded-md p-1 text-muted-foreground hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Pencil className="h-3.5 w-3.5" />
          </button>
        </div>

        {c.status && (
          <p className="rounded-md bg-muted/40 px-2.5 py-1.5 text-xs leading-relaxed text-foreground">{c.status}</p>
        )}

        {(c.equipment.length > 0 || c.abilities.length > 0) && (
          <div className="flex flex-wrap gap-1.5">
            {c.equipment.slice(0, 4).map((eq) => (
              <span key={`eq-${eq}`} className="inline-flex max-w-full items-center gap-1 rounded-full bg-secondary/65 px-2 py-0.5 text-xs text-foreground">
                <Shield className="h-3 w-3 shrink-0 text-muted-foreground" />
                <span className="truncate">{eq}</span>
              </span>
            ))}
            {c.abilities.slice(0, 4).map((ab) => (
              <span key={`ab-${ab}`} className="max-w-full truncate rounded-full bg-primary/10 px-2 py-0.5 text-xs text-primary">
                {ab}
              </span>
            ))}
          </div>
        )}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-2 text-xs text-muted-foreground">
        <button type="button" onClick={() => onJumpChapter(Math.max(1, row.latestChapter))} className="tabular-nums hover:text-primary hover:underline">
          {t("visualStudio.stateLedger.chapterStamp", { chapter: Math.max(1, row.latestChapter) })}
        </button>
        {row.heldItems.length > 0 && (
          <button
            type="button"
            onClick={() => onInspectHolderItems(c.characterName)}
            className="editorial-press inline-flex items-center gap-1 rounded-full bg-secondary px-2.5 py-0.5 text-xs font-semibold text-foreground hover:bg-primary/15 hover:text-primary"
          >
            <Package className="h-3 w-3" />
            <span>{t("visualStudio.stateLedger.heldItemsBadge", { count: row.heldItems.length })}</span>
          </button>
        )}
      </div>
    </article>
  )
}

export function StateLedgerCharacterPane({
  rows,
  existingNames,
  vitalFilter,
  onVitalFilterChange,
  saving,
  readOnly = false,
  onSaveCharacter,
  onJumpChapter,
  onInspectHolderItems,
}: StateLedgerCharacterPaneProps) {
  const { t } = useTranslation()
  const [editing, setEditing] = useState<CharacterDraftForm | null>(null)
  const knownNames = existingNames ?? rows.map((r) => r.character.characterName)
  const isDuplicateName = Boolean(
    editing?.isNew && editing.characterName.trim() && knownNames.includes(editing.characterName.trim()),
  )

  useEffect(() => {
    if (readOnly) setEditing(null)
  }, [readOnly])

  useEffect(() => {
    setEditing((prev) => {
      if (!prev || prev.isNew) return prev
      return rows.some((r) => r.character.characterName === prev.characterName) ? prev : null
    })
  }, [rows])

  const handleSubmit = async () => {
    if (!editing || !editing.characterName.trim() || isDuplicateName) return
    const chapterNum = Number.parseInt(editing.lastUpdatedChapter, 10)
    const deathNum = Number.parseInt(editing.deathChapter, 10)
    const ok = await onSaveCharacter({
      characterName: editing.characterName.trim(),
      currentLocation: editing.currentLocation,
      status: editing.status,
      equipment: splitCsvTokens(editing.equipmentText),
      abilities: splitCsvTokens(editing.abilitiesText),
      isAlive: editing.isAlive,
      ...(!editing.isAlive && Number.isFinite(deathNum) && deathNum > 0 ? { deathChapter: deathNum } : {}),
      lastUpdatedChapter: Number.isFinite(chapterNum) && chapterNum > 0 ? chapterNum : 1,
    })
    if (ok) setEditing(null)
  }

  const vitalOptions: readonly CharacterVitalFilter[] = ["all", "alive", "deceased"]

  return (
    <div className="flex flex-col gap-3" data-testid="state-ledger-characters-pane">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          {vitalOptions.map((opt) => (
            <button
              key={opt}
              type="button"
              data-testid={`vital-filter-${opt}`}
              aria-pressed={vitalFilter === opt}
              onClick={() => onVitalFilterChange(opt)}
              className={`editorial-press rounded-full border px-2.5 py-1 text-xs transition-colors ${
                vitalFilter === opt
                  ? "border-primary/50 bg-primary/10 font-semibold text-primary"
                  : "border-border/70 bg-background/60 text-muted-foreground hover:bg-accent/50 hover:text-foreground"
              }`}
            >
              {t(`visualStudio.stateLedger.vitalFilter.${opt}`)}
            </button>
          ))}
        </div>
        <button
          type="button"
          data-testid="state-ledger-add-character"
          disabled={readOnly}
          onClick={() => setEditing(emptyCharacterDraft())}
          className="editorial-press inline-flex items-center gap-1.5 rounded-full bg-primary px-3 py-1.5 text-xs font-semibold text-primary-foreground hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-45"
        >
          <Plus className="h-3.5 w-3.5" />
          <span>{t("visualStudio.stateLedger.addCharacter")}</span>
        </button>
      </div>

      {editing && (
        <CharacterEditSheet
          draft={editing}
          isDuplicateName={isDuplicateName}
          saving={saving}
          onChange={setEditing}
          onSubmit={() => {
            void handleSubmit()
          }}
          onCancel={() => setEditing(null)}
        />
      )}

      {rows.length === 0 ? (
        <div className="editorial-paper-sheet flex flex-col items-center justify-center gap-2 p-8 text-center">
          <p className="text-sm font-semibold text-foreground">{t("visualStudio.stateLedger.emptyCharactersTitle")}</p>
          <p className="max-w-md text-xs text-muted-foreground">{t("visualStudio.stateLedger.emptyCharactersDesc")}</p>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3 @lg/main:grid-cols-2 @3xl/main:grid-cols-3">
          {rows.map((row) => (
            <CharacterLedgerCard
              key={row.character.characterName}
              row={row}
              readOnly={readOnly}
              onEdit={() => setEditing(rowToDraft(row))}
              onJumpChapter={onJumpChapter}
              onInspectHolderItems={onInspectHolderItems}
            />
          ))}
        </div>
      )}
    </div>
  )
}
