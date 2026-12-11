// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * state-ledger-cultivation-pane.tsx — 修炼进度与战力境界阶梯看板（按题材自动显隐，零硬编码 CJK）。
 */

import { useState } from "react"
import { useTranslation } from "react-i18next"
import { ArrowRight, Flame, Plus, Save, Sparkles, X } from "lucide-react"
import type { CharacterState, CultivationMilestone } from "@/lib/novel/character"
import type { RealmBucket } from "./state-ledger-model"

export interface StateLedgerCultivationPaneProps {
  readonly characters: readonly CharacterState[]
  readonly realmBuckets: readonly RealmBucket[]
  readonly saving: boolean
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
      className="editorial-paper-sheet flex flex-col gap-2.5 p-3.5"
    >
      <h3 className="text-xs font-semibold text-foreground">
        {t("visualStudio.stateLedger.realmDistributionTitle")}
      </h3>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
        {buckets.map((bucket) => {
          const pct = Math.max(14, Math.round((bucket.count / maxCount) * 100))
          return (
            <div key={bucket.realm} className="flex flex-col gap-1 rounded-lg border border-border/65 bg-background/60 p-2.5">
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="truncate font-medium text-foreground">{bucket.realm}</span>
                <span className="shrink-0 tabular-nums text-muted-foreground">
                  {t("visualStudio.stateLedger.realmMemberCount", { count: bucket.count })}
                </span>
              </div>
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-secondary">
                <div className="h-full rounded-full bg-primary" style={{ width: `${pct}%` }} />
              </div>
              <p className="truncate text-[11px] text-muted-foreground">{bucket.characters.join(" · ")}</p>
            </div>
          )
        })}
      </div>
    </section>
  )
}

function BreakthroughEditorSheet({
  draft,
  characterNames,
  saving,
  onSelectCharacter,
  onChange,
  onSubmit,
  onCancel,
}: {
  readonly draft: BreakthroughDraft
  readonly characterNames: readonly string[]
  readonly saving: boolean
  readonly onSelectCharacter: (name: string) => void
  readonly onChange: (next: BreakthroughDraft) => void
  readonly onSubmit: () => void
  readonly onCancel: () => void
}) {
  const { t } = useTranslation()
  return (
    <div data-testid="cultivation-breakthrough-form" className="editorial-paper-sheet flex flex-col gap-3 p-4">
      <div className="flex items-center justify-between border-b border-border/60 pb-2">
        <h3 className="text-sm font-semibold text-foreground">
          {t("visualStudio.stateLedger.recordBreakthroughTitle")}
        </h3>
        <button
          type="button"
          onClick={onCancel}
          aria-label={t("common.cancel")}
          className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
        <label className="flex flex-col gap-1 text-xs">
          <span className="font-medium text-muted-foreground">{t("visualStudio.stateLedger.fieldName")}</span>
          <select
            data-testid="breakthrough-character"
            value={draft.characterName}
            onChange={(e) => onSelectCharacter(e.target.value)}
            className="rounded-md border border-border bg-background px-2.5 py-1.5 text-xs text-foreground"
          >
            {characterNames.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-xs">
          <span className="font-medium text-muted-foreground">{t("visualStudio.stateLedger.fieldRealm")}</span>
          <input
            type="text"
            data-testid="breakthrough-realm"
            value={draft.realm}
            onChange={(e) => onChange({ ...draft, realm: e.target.value })}
            placeholder={t("visualStudio.stateLedger.fieldRealmPlaceholder")}
            className="rounded-md border border-border bg-background px-2.5 py-1.5 text-xs text-foreground"
          />
        </label>
        <label className="flex flex-col gap-1 text-xs">
          <span className="font-medium text-muted-foreground">{t("visualStudio.stateLedger.fieldStage")}</span>
          <input
            type="text"
            data-testid="breakthrough-stage"
            value={draft.stage}
            onChange={(e) => onChange({ ...draft, stage: e.target.value })}
            placeholder={t("visualStudio.stateLedger.fieldStagePlaceholder")}
            className="rounded-md border border-border bg-background px-2.5 py-1.5 text-xs text-foreground"
          />
        </label>
        <label className="flex flex-col gap-1 text-xs">
          <span className="font-medium text-muted-foreground">{t("visualStudio.stateLedger.fieldChapter")}</span>
          <input
            type="number"
            min={1}
            data-testid="breakthrough-chapter"
            value={draft.chapter}
            onChange={(e) => onChange({ ...draft, chapter: e.target.value })}
            className="rounded-md border border-border bg-background px-2.5 py-1.5 text-xs tabular-nums text-foreground"
          />
        </label>
        <label className="flex flex-col gap-1 text-xs">
          <span className="font-medium text-muted-foreground">{t("visualStudio.stateLedger.fieldSystem")}</span>
          <input
            type="text"
            value={draft.system}
            onChange={(e) => onChange({ ...draft, system: e.target.value })}
            placeholder={t("visualStudio.stateLedger.fieldSystemPlaceholder")}
            className="rounded-md border border-border bg-background px-2.5 py-1.5 text-xs text-foreground"
          />
        </label>
        <label className="flex flex-col gap-1 text-xs">
          <span className="font-medium text-muted-foreground">{t("visualStudio.stateLedger.fieldBottleneck")}</span>
          <input
            type="text"
            value={draft.bottleneck}
            onChange={(e) => onChange({ ...draft, bottleneck: e.target.value })}
            placeholder={t("visualStudio.stateLedger.fieldBottleneckPlaceholder")}
            className="rounded-md border border-border bg-background px-2.5 py-1.5 text-xs text-foreground"
          />
        </label>
        <label className="flex flex-col gap-1 text-xs sm:col-span-2">
          <span className="font-medium text-muted-foreground">{t("visualStudio.stateLedger.fieldPowerNote")}</span>
          <input
            type="text"
            value={draft.powerNote}
            onChange={(e) => onChange({ ...draft, powerNote: e.target.value })}
            placeholder={t("visualStudio.stateLedger.fieldPowerNotePlaceholder")}
            className="rounded-md border border-border bg-background px-2.5 py-1.5 text-xs text-foreground"
          />
        </label>
        <label className="flex flex-col gap-1 text-xs">
          <span className="font-medium text-muted-foreground">{t("visualStudio.stateLedger.fieldBreakthroughNote")}</span>
          <input
            type="text"
            data-testid="breakthrough-note"
            value={draft.note}
            onChange={(e) => onChange({ ...draft, note: e.target.value })}
            placeholder={t("visualStudio.stateLedger.fieldBreakthroughNotePlaceholder")}
            className="rounded-md border border-border bg-background px-2.5 py-1.5 text-xs text-foreground"
          />
        </label>
      </div>

      <div className="flex justify-end gap-2">
        <button
          type="button"
          onClick={onCancel}
          className="rounded-md border border-border px-3 py-1.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          {t("common.cancel")}
        </button>
        <button
          type="button"
          data-testid="breakthrough-submit"
          disabled={saving || !draft.characterName || !draft.realm.trim()}
          onClick={onSubmit}
          className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
        >
          <Save className="h-3.5 w-3.5" />
          <span>{t("common.save")}</span>
        </button>
      </div>
    </div>
  )
}

function CultivationCharacterCard({
  character,
  onOpenRecord,
  onJumpChapter,
}: {
  readonly character: CharacterState
  readonly onOpenRecord: (c: CharacterState) => void
  readonly onJumpChapter: (chapter: number) => void
}) {
  const { t } = useTranslation()
  const cult = character.cultivation
  const milestones = cult?.milestones ?? []

  return (
    <article
      data-testid={`cultivation-card-${character.characterName}`}
      className="editorial-paper-sheet flex flex-col gap-2.5 p-3.5"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="truncate text-sm font-semibold text-foreground">{character.characterName}</h3>
            {cult?.system && (
              <span className="rounded-full bg-secondary px-2 py-0.5 text-[10px] text-muted-foreground">
                {cult.system}
              </span>
            )}
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-2 text-xs">
            {cult?.realm ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-primary/10 px-2.5 py-0.5 font-semibold text-primary">
                <Sparkles className="h-3 w-3" />
                <span>
                  {cult.realm}
                  {cult.stage ? ` · ${cult.stage}` : ""}
                </span>
              </span>
            ) : (
              <span className="text-muted-foreground">{t("visualStudio.stateLedger.realmUnrecorded")}</span>
            )}
            {cult?.bottleneck && (
              <span className="inline-flex items-center gap-1 rounded-full bg-warning/15 px-2 py-0.5 text-[11px] text-warning-foreground">
                <Flame className="h-3 w-3" />
                <span>{cult.bottleneck}</span>
              </span>
            )}
          </div>
        </div>
        <button
          type="button"
          data-testid={`record-breakthrough-${character.characterName}`}
          onClick={() => onOpenRecord(character)}
          className="shrink-0 inline-flex items-center gap-1 rounded-full border border-border/80 px-2.5 py-1 text-[11px] font-medium text-foreground hover:border-primary/50 hover:text-primary"
        >
          <Plus className="h-3 w-3" />
          <span>{t("visualStudio.stateLedger.recordBreakthrough")}</span>
        </button>
      </div>

      {cult?.powerNote && (
        <p className="rounded-md bg-muted/40 px-2.5 py-1.5 text-xs text-foreground">{cult.powerNote}</p>
      )}

      {milestones.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 border-t border-border/60 pt-2 text-xs">
          {milestones.map((m, idx) => (
            <div key={`${character.characterName}-${m.chapter}-${idx}`} className="inline-flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => onJumpChapter(m.chapter)}
                title={m.note ?? undefined}
                className="inline-flex items-center gap-1 rounded-md border border-border/75 bg-background px-2 py-1 text-[11px] hover:border-primary/50"
              >
                <span className="font-mono text-[10px] text-muted-foreground">Ch.{m.chapter}</span>
                <span className="font-medium text-foreground">
                  {m.realm}
                  {m.stage ? `·${m.stage}` : ""}
                </span>
              </button>
              {idx < milestones.length - 1 && <ArrowRight className="h-3 w-3 text-muted-foreground" />}
            </div>
          ))}
        </div>
      )}
    </article>
  )
}

export function StateLedgerCultivationPane({
  characters,
  realmBuckets,
  saving,
  onRecordBreakthrough,
  onJumpChapter,
}: StateLedgerCultivationPaneProps) {
  const { t } = useTranslation()
  const [draft, setDraft] = useState<BreakthroughDraft | null>(null)
  const characterNames = characters.map((c) => c.characterName)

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
            onClick={() => setDraft(createDraftForCharacter(characters[0]))}
            className="inline-flex items-center gap-1.5 rounded-full bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>{t("visualStudio.stateLedger.recordBreakthrough")}</span>
          </button>
        )}
      </div>

      <RealmDistributionStrip buckets={realmBuckets} />

      {draft && (
        <BreakthroughEditorSheet
          draft={draft}
          characterNames={characterNames}
          saving={saving}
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
        <div className="editorial-paper-sheet flex flex-col items-center justify-center gap-2 p-8 text-center">
          <p className="text-sm font-medium text-foreground">{t("visualStudio.stateLedger.emptyCultivationTitle")}</p>
          <p className="max-w-md text-xs text-muted-foreground">{t("visualStudio.stateLedger.emptyCultivationDesc")}</p>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3 @xl/main:grid-cols-2">
          {characters.map((c) => (
            <CultivationCharacterCard
              key={c.characterName}
              character={c}
              onOpenRecord={(target) => setDraft(createDraftForCharacter(target))}
              onJumpChapter={onJumpChapter}
            />
          ))}
        </div>
      )}
    </div>
  )
}
