// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * state-ledger-cultivation-pane.tsx — 修炼进度与战力境界阶梯看板（按题材自动显隐，零硬编码 CJK）。
 */

import { useEffect, useId, useState } from "react"
import { useTranslation } from "react-i18next"
import { ArrowRight, Check, Flame, Loader2, Plus, Save, Sparkles, X } from "lucide-react"
import type { WorldPowerSystemSpec } from "@/lib/novel/canon"
import type { CharacterState, CultivationMilestone } from "@/lib/novel/character"
import type { RealmBucket } from "./state-ledger-model"

export interface StateLedgerCultivationPaneProps {
  readonly characters: readonly CharacterState[]
  readonly realmBuckets: readonly RealmBucket[]
  readonly powerSystems?: readonly WorldPowerSystemSpec[]
  readonly saving: boolean
  readonly readOnly?: boolean
  readonly saveError?: string | null
  readonly onRecordBreakthrough: (
    characterName: string,
    milestone: CultivationMilestone,
    system: string,
    bottleneck: string,
    powerNote: string,
  ) => Promise<boolean>
  readonly onJumpChapter: (chapter: number) => void
}

interface BreakthroughDraft {
  characterName: string
  system: string
  realm: string
  stage: string
  chapter: string
  bottleneck: string
  powerNote: string
  note: string
}

function createDraftForCharacter(c: CharacterState): BreakthroughDraft {
  return {
    characterName: c.characterName,
    system: c.cultivation?.system ?? "",
    realm: c.cultivation?.realm ?? "",
    stage: c.cultivation?.stage ?? "",
    chapter: String(Math.max(1, c.lastUpdatedChapter || 1)),
    bottleneck: c.cultivation?.bottleneck ?? "",
    powerNote: c.cultivation?.powerNote ?? "",
    note: "",
  }
}

function RealmDistributionStrip({ buckets }: { readonly buckets: readonly RealmBucket[] }) {
  const { t } = useTranslation()
  if (buckets.length === 0) return null
  const maxCount = Math.max(1, ...buckets.map((b) => b.count))

  return (
    <section
      data-testid="cultivation-realm-distribution"
      className="editorial-paper-sheet flex flex-col gap-3 p-4"
    >
      <h3 className="text-[15px] font-semibold text-foreground">
        {t("visualStudio.stateLedger.realmDistributionTitle")}
      </h3>
      <div className="grid grid-cols-1 gap-2.5 @md/main:grid-cols-2 @3xl/main:grid-cols-3">
        {buckets.map((bucket) => {
          const pct = Math.max(14, Math.round((bucket.count / maxCount) * 100))
          return (
            <div key={bucket.realm} className="flex flex-col gap-1.5 rounded-lg bg-secondary/35 px-3 py-2.5">
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="truncate font-semibold text-foreground" title={bucket.realm}>{bucket.realm}</span>
                <span className="shrink-0 tabular-nums text-muted-foreground">
                  {t("visualStudio.stateLedger.realmMemberCount", { count: bucket.count })}
                </span>
              </div>
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-secondary">
                <div className="h-full rounded-full bg-primary transition-[width] duration-300 ease-out" style={{ width: `${pct}%` }} />
              </div>
              <p className="truncate text-xs text-muted-foreground" title={bucket.characters.join(" · ")}>{bucket.characters.join(" · ")}</p>
            </div>
          )
        })}
      </div>
    </section>
  )
}

function PowerSystemQuickPick({
  powerSystems,
  draft,
  saving,
  systemListId,
  realmListId,
  onPickRealm,
}: {
  readonly powerSystems: readonly WorldPowerSystemSpec[]
  readonly draft: BreakthroughDraft
  readonly saving: boolean
  readonly systemListId: string
  readonly realmListId: string
  readonly onPickRealm: (systemName: string, realmName: string) => void
}) {
  const { t } = useTranslation()
  if (powerSystems.length === 0) return null
  const activeSpec =
    powerSystems.find((s) => s.name === draft.system.trim()) ?? powerSystems[0]
  const orderedRanks = [...(Array.isArray(activeSpec?.ranks) ? activeSpec.ranks : [])].sort((a, b) =>
    activeSpec?.direction === "descending" ? b.order - a.order : a.order - b.order,
  )
  const allRankNames = Array.from(
    new Set(powerSystems.flatMap((s) => (Array.isArray(s.ranks) ? s.ranks : []).map((r) => r.name))),
  )

  return (
    <>
      <datalist id={systemListId}>
        {powerSystems.map((s) => (
          <option key={s.id} value={s.name} />
        ))}
      </datalist>
      <datalist id={realmListId}>
        {allRankNames.map((name) => (
          <option key={name} value={name} />
        ))}
      </datalist>
      {activeSpec && orderedRanks.length > 0 ? (
        <div
          data-testid="cultivation-power-quickpick"
          className="subtle-scroll flex max-h-32 flex-wrap items-center gap-1.5 overflow-y-auto rounded-lg bg-secondary/45 px-3 py-2 text-xs"
        >
          <span className="text-muted-foreground">
            {t("visualStudio.stateLedger.powerLadderQuickPick", { name: activeSpec.name })}
          </span>
          {orderedRanks.map((rank, idx) => {
            const selected = draft.realm === rank.name
            return (
              <button
                key={`${activeSpec.id}-${rank.id || idx}`}
                type="button"
                disabled={saving}
                aria-pressed={selected}
                data-testid={`cultivation-quickpick-${rank.name}`}
                onClick={() => onPickRealm(activeSpec.name, rank.name)}
                className={`editorial-press inline-flex max-w-full items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs transition-colors ${
                  selected
                    ? "border-primary bg-primary/15 font-semibold text-primary"
                    : "border-border/75 bg-background text-foreground hover:border-primary/45 hover:bg-accent"
                }`}
              >
                {selected ? <Check className="h-3 w-3 shrink-0" aria-hidden="true" /> : null}
                <span className="truncate">{rank.name}</span>
              </button>
            )
          })}
        </div>
      ) : null}
    </>
  )
}

function BreakthroughEditorFields({
  draft,
  characterNames,
  hasPowerSystems,
  saving,
  systemListId,
  realmListId,
  onSelectCharacter,
  onChange,
}: {
  readonly draft: BreakthroughDraft
  readonly characterNames: readonly string[]
  readonly hasPowerSystems: boolean
  readonly saving: boolean
  readonly systemListId: string
  readonly realmListId: string
  readonly onSelectCharacter: (name: string) => void
  readonly onChange: (next: BreakthroughDraft) => void
}) {
  const { t } = useTranslation()
  const inputCls = "rounded-md border border-border bg-background px-2.5 py-1.5 text-xs text-foreground"
  return (
    <div className="grid grid-cols-1 gap-2.5 @md/main:grid-cols-3">
      <label className="flex flex-col gap-1 text-xs">
        <span className="text-muted-foreground">{t("visualStudio.stateLedger.fieldName")}</span>
        <select
          data-testid="breakthrough-character"
          disabled={saving}
          value={draft.characterName}
          onChange={(e) => onSelectCharacter(e.target.value)}
          className={inputCls}
        >
          {characterNames.map((name) => (
            <option key={name} value={name}>{name}</option>
          ))}
        </select>
      </label>
      <label className="flex flex-col gap-1 text-xs">
        <span className="text-muted-foreground">{t("visualStudio.stateLedger.fieldRealm")}</span>
        <input
          type="text"
          disabled={saving}
          list={hasPowerSystems ? realmListId : undefined}
          data-testid="breakthrough-realm"
          value={draft.realm}
          onChange={(e) => onChange({ ...draft, realm: e.target.value })}
          placeholder={t("visualStudio.stateLedger.fieldRealmPlaceholder")}
          className={inputCls}
        />
      </label>
      <label className="flex flex-col gap-1 text-xs">
        <span className="text-muted-foreground">{t("visualStudio.stateLedger.fieldStage")}</span>
        <input
          type="text"
          disabled={saving}
          data-testid="breakthrough-stage"
          value={draft.stage}
          onChange={(e) => onChange({ ...draft, stage: e.target.value })}
          placeholder={t("visualStudio.stateLedger.fieldStagePlaceholder")}
          className={inputCls}
        />
      </label>
      <label className="flex flex-col gap-1 text-xs">
        <span className="text-muted-foreground">{t("visualStudio.stateLedger.fieldChapter")}</span>
        <input
          type="number"
          min={1}
          disabled={saving}
          data-testid="breakthrough-chapter"
          value={draft.chapter}
          onChange={(e) => onChange({ ...draft, chapter: e.target.value })}
          className={`${inputCls} tabular-nums`}
        />
      </label>
      <label className="flex flex-col gap-1 text-xs">
        <span className="text-muted-foreground">{t("visualStudio.stateLedger.fieldSystem")}</span>
        <input
          type="text"
          disabled={saving}
          list={hasPowerSystems ? systemListId : undefined}
          data-testid="breakthrough-system"
          value={draft.system}
          onChange={(e) => onChange({ ...draft, system: e.target.value })}
          placeholder={t("visualStudio.stateLedger.fieldSystemPlaceholder")}
          className={inputCls}
        />
      </label>
      <label className="flex flex-col gap-1 text-xs">
        <span className="text-muted-foreground">{t("visualStudio.stateLedger.fieldBottleneck")}</span>
        <input
          type="text"
          disabled={saving}
          value={draft.bottleneck}
          onChange={(e) => onChange({ ...draft, bottleneck: e.target.value })}
          placeholder={t("visualStudio.stateLedger.fieldBottleneckPlaceholder")}
          className={inputCls}
        />
      </label>
      <label className="flex flex-col gap-1 text-xs @md/main:col-span-2">
        <span className="text-muted-foreground">{t("visualStudio.stateLedger.fieldPowerNote")}</span>
        <input
          type="text"
          disabled={saving}
          value={draft.powerNote}
          onChange={(e) => onChange({ ...draft, powerNote: e.target.value })}
          placeholder={t("visualStudio.stateLedger.fieldPowerNotePlaceholder")}
          className={inputCls}
        />
      </label>
      <label className="flex flex-col gap-1 text-xs">
        <span className="text-muted-foreground">{t("visualStudio.stateLedger.fieldBreakthroughNote")}</span>
        <input
          type="text"
          disabled={saving}
          data-testid="breakthrough-note"
          value={draft.note}
          onChange={(e) => onChange({ ...draft, note: e.target.value })}
          placeholder={t("visualStudio.stateLedger.fieldBreakthroughNotePlaceholder")}
          className={inputCls}
        />
      </label>
    </div>
  )
}

function BreakthroughEditorSheet({
  draft,
  characterNames,
  powerSystems = [],
  saving,
  saveError,
  onSelectCharacter,
  onChange,
  onSubmit,
  onCancel,
}: {
  readonly draft: BreakthroughDraft
  readonly characterNames: readonly string[]
  readonly powerSystems?: readonly WorldPowerSystemSpec[]
  readonly saving: boolean
  readonly saveError?: string | null
  readonly onSelectCharacter: (name: string) => void
  readonly onChange: (next: BreakthroughDraft) => void
  readonly onSubmit: () => void
  readonly onCancel: () => void
}) {
  const { t } = useTranslation()
  const systemListId = useId()
  const realmListId = useId()
  return (
    <div
      data-testid="cultivation-breakthrough-form"
      onKeyDown={(e) => {
        if (e.key === "Escape" && !saving) {
          e.stopPropagation()
          onCancel()
        }
      }}
      className="editorial-paper-sheet flex flex-col gap-3 p-4"
    >
      <div className="flex items-center justify-between border-b border-border/60 pb-2">
        <h3 className="text-[15px] font-semibold text-foreground">{t("visualStudio.stateLedger.recordBreakthroughTitle")}</h3>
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

      <PowerSystemQuickPick
        powerSystems={powerSystems}
        draft={draft}
        saving={saving}
        systemListId={systemListId}
        realmListId={realmListId}
        onPickRealm={(systemName, realmName) =>
          onChange({ ...draft, system: systemName, realm: realmName })
        }
      />

      <BreakthroughEditorFields
        draft={draft}
        characterNames={characterNames}
        hasPowerSystems={powerSystems.length > 0}
        saving={saving}
        systemListId={systemListId}
        realmListId={realmListId}
        onSelectCharacter={onSelectCharacter}
        onChange={onChange}
      />

      {saveError ? (
        <p role="alert" className="text-xs text-destructive">
          {saveError}
        </p>
      ) : null}

      <div className="flex justify-end gap-2">
        <button
          type="button"
          disabled={saving}
          onClick={onCancel}
          className="editorial-press rounded-full border border-border px-3.5 py-1.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          {t("common.cancel")}
        </button>
        <button
          type="button"
          data-testid="breakthrough-submit"
          disabled={saving || !draft.characterName || !draft.realm.trim()}
          onClick={onSubmit}
          className="editorial-press inline-flex items-center gap-1.5 rounded-full bg-primary px-3.5 py-1.5 text-xs font-semibold text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
        >
          {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : <Save className="h-3.5 w-3.5" aria-hidden="true" />}
          <span>{saving ? t("visualStudio.stateLedger.saving") : t("common.save")}</span>
        </button>
      </div>
    </div>
  )
}

const DEFAULT_VISIBLE_MILESTONES = 6

function CultivationCharacterCard({
  character,
  readOnly,
  onOpenRecord,
  onJumpChapter,
}: {
  readonly character: CharacterState
  readonly readOnly?: boolean
  readonly onOpenRecord: (c: CharacterState) => void
  readonly onJumpChapter: (chapter: number) => void
}) {
  const { t } = useTranslation()
  const [showAllMilestones, setShowAllMilestones] = useState(false)
  const cult = character.cultivation
  const milestones = Array.isArray(cult?.milestones) ? cult.milestones : []
  const hiddenCount = Math.max(0, milestones.length - DEFAULT_VISIBLE_MILESTONES)
  const visibleMilestones = showAllMilestones || hiddenCount === 0
    ? milestones
    : milestones.slice(milestones.length - DEFAULT_VISIBLE_MILESTONES)

  return (
    <article
      data-testid={`cultivation-card-${character.characterName}`}
      className="editorial-paper-sheet flex flex-col gap-2.5 p-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="truncate text-[15px] font-semibold text-foreground">{character.characterName}</h3>
            {cult?.system && (
              <span className="max-w-full truncate rounded-full bg-secondary px-2.5 py-0.5 text-xs text-muted-foreground" title={cult.system}>
                {cult.system}
              </span>
            )}
          </div>
          <div className="mt-1.5 flex flex-wrap items-center gap-2 text-xs">
            {cult?.realm ? (
              <span
                title={`${cult.realm}${cult.stage ? ` · ${cult.stage}` : ""}`}
                className="inline-flex max-w-full items-center gap-1 rounded-full bg-primary/10 px-2.5 py-0.5 font-semibold text-primary"
              >
                <Sparkles className="h-3 w-3 shrink-0" aria-hidden="true" />
                <span className="truncate">
                  {cult.realm}
                  {cult.stage ? ` · ${cult.stage}` : ""}
                </span>
              </span>
            ) : (
              <span className="text-muted-foreground">{t("visualStudio.stateLedger.realmUnrecorded")}</span>
            )}
            {cult?.bottleneck && (
              <span
                title={cult.bottleneck}
                className="inline-flex max-w-full items-center gap-1 rounded-full bg-warning/15 px-2.5 py-0.5 text-xs text-warning-foreground"
              >
                <Flame className="h-3 w-3 shrink-0" aria-hidden="true" />
                <span className="truncate">{cult.bottleneck}</span>
              </span>
            )}
          </div>
        </div>
        <button
          type="button"
          data-testid={`record-breakthrough-${character.characterName}`}
          disabled={readOnly}
          onClick={() => onOpenRecord(character)}
          className="editorial-press inline-flex shrink-0 items-center gap-1 rounded-full border border-border/80 px-2.5 py-1 text-xs font-semibold text-foreground hover:border-primary/50 hover:text-primary disabled:cursor-not-allowed disabled:opacity-40"
        >
          <Plus className="h-3 w-3" aria-hidden="true" />
          <span>{t("visualStudio.stateLedger.recordBreakthrough")}</span>
        </button>
      </div>

      {cult?.powerNote && (
        <p className="rounded-md bg-muted/40 px-2.5 py-1.5 text-xs leading-relaxed text-foreground">{cult.powerNote}</p>
      )}

      {milestones.length > 0 && (
        <div className="flex flex-col gap-1.5 border-t border-border/60 pt-2.5 text-xs">
          {hiddenCount > 0 ? (
            <button
              type="button"
              onClick={() => setShowAllMilestones((v) => !v)}
              className="self-start text-xs text-primary hover:underline"
            >
              {showAllMilestones
                ? t("visualStudio.stateLedger.collapseMilestones")
                : t("visualStudio.stateLedger.showAllMilestones", { count: milestones.length })}
            </button>
          ) : null}
          <div className="flex flex-wrap items-center gap-1.5">
            {visibleMilestones.map((m, idx) => (
              <div key={`${character.characterName}-${m.chapter}-${m.realm}-${idx}`} className="inline-flex max-w-full items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => onJumpChapter(m.chapter)}
                  title={m.note ?? undefined}
                  className="editorial-press inline-flex max-w-full items-center gap-1.5 rounded-full bg-secondary/55 px-2.5 py-1 text-xs hover:bg-accent"
                >
                  <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">Ch.{m.chapter}</span>
                  <span className="truncate font-semibold text-foreground">
                    {m.realm}
                    {m.stage ? `·${m.stage}` : ""}
                  </span>
                </button>
                {idx < visibleMilestones.length - 1 && <ArrowRight className="h-3 w-3 shrink-0 text-muted-foreground" aria-hidden="true" />}
              </div>
            ))}
          </div>
        </div>
      )}
    </article>
  )
}

export function StateLedgerCultivationPane({
  characters,
  realmBuckets,
  powerSystems = [],
  saving,
  readOnly = false,
  saveError,
  onRecordBreakthrough,
  onJumpChapter,
}: StateLedgerCultivationPaneProps) {
  const { t } = useTranslation()
  const [draft, setDraft] = useState<BreakthroughDraft | null>(null)
  const characterNames = characters.map((c) => c.characterName)

  useEffect(() => {
    if (readOnly) setDraft(null)
  }, [readOnly])

  useEffect(() => {
    if (draft && !characters.some((c) => c.characterName === draft.characterName)) {
      setDraft(null)
    }
  }, [characters, draft])

  const handleSubmit = async () => {
    if (!draft || !draft.characterName || !draft.realm.trim()) return
    const chapter = Number.parseInt(draft.chapter, 10)
    const ok = await onRecordBreakthrough(
      draft.characterName,
      {
        chapter: Number.isFinite(chapter) && chapter > 0 ? chapter : 1,
        realm: draft.realm.trim(),
        ...(draft.stage.trim() ? { stage: draft.stage.trim() } : {}),
        ...(draft.note.trim() ? { note: draft.note.trim() } : {}),
      },
      draft.system,
      draft.bottleneck,
      draft.powerNote,
    )
    if (ok) setDraft(null)
  }

  return (
    <div className="flex flex-col gap-3" data-testid="state-ledger-cultivation-pane">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-muted-foreground">{t("visualStudio.stateLedger.cultivationHint")}</p>
        {characters.length > 0 && (
          <button
            type="button"
            data-testid="cultivation-add-breakthrough"
            disabled={readOnly}
            onClick={() => setDraft(createDraftForCharacter(characters[0]))}
            className="editorial-press inline-flex items-center gap-1.5 rounded-full bg-primary px-3.5 py-1.5 text-xs font-semibold text-primary-foreground hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-45"
          >
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{t("visualStudio.stateLedger.recordBreakthrough")}</span>
          </button>
        )}
      </div>

      <RealmDistributionStrip buckets={realmBuckets} />

      {draft && (
        <BreakthroughEditorSheet
          draft={draft}
          characterNames={characterNames}
          powerSystems={powerSystems}
          saving={saving}
          saveError={saveError}
          onSelectCharacter={(name) => {
            const target = characters.find((c) => c.characterName === name)
            if (target) setDraft(createDraftForCharacter(target))
          }}
          onChange={setDraft}
          onSubmit={() => {
            void handleSubmit()
          }}
          onCancel={() => setDraft(null)}
        />
      )}

      {characters.length === 0 ? (
        <div className="editorial-paper-sheet flex flex-col items-center justify-center gap-2.5 p-8 text-center">
          <span aria-hidden="true" className="flex h-10 w-10 items-center justify-center rounded-full bg-secondary/85 text-foreground">
            <Sparkles className="h-5 w-5" />
          </span>
          <p className="text-sm font-semibold text-foreground">{t("visualStudio.stateLedger.emptyCultivationTitle")}</p>
          <p className="max-w-md text-xs text-muted-foreground">{t("visualStudio.stateLedger.emptyCultivationDesc")}</p>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3 @xl/main:grid-cols-2">
          {characters.map((c) => (
            <CultivationCharacterCard
              key={c.characterName}
              character={c}
              readOnly={readOnly}
              onOpenRecord={(target) => setDraft(createDraftForCharacter(target))}
              onJumpChapter={onJumpChapter}
            />
          ))}
        </div>
      )}
    </div>
  )
}
