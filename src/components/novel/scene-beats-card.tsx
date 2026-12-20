// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * scene-beats-card.tsx — 单个 6 要素场景节拍卡组件（零硬编码 CJK）。
 */

import { useEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { ArrowDown, ArrowUp, ChevronDown, ChevronRight, Copy, Trash2 } from "lucide-react"
import { SCENE_BEAT_FUNCTIONS, type OutlineSceneBeat, type SceneBeatFunction } from "@/lib/novel/director"
import { splitCharacterNames } from "./scene-beats-model"

export interface SceneBeatCardProps {
  readonly beat: OutlineSceneBeat
  readonly index: number
  readonly total: number
  readonly onChange: (patch: Partial<OutlineSceneBeat>) => void
  readonly onMoveUp: () => void
  readonly onMoveDown: () => void
  readonly onDuplicate: () => void
  readonly onRemove: () => void
}

const FUNCTION_BADGE_CLASS: Record<SceneBeatFunction, string> = {
  hook: "border-primary/40 bg-primary/10 text-primary",
  escalation: "border-warning/45 bg-warning/15 text-warning-foreground",
  turning: "border-accent-foreground/25 bg-accent text-accent-foreground",
  payoff: "border-success/45 bg-success/15 text-success-foreground",
  foreshadow: "border-border bg-secondary text-secondary-foreground",
  transition: "border-border/80 bg-muted/60 text-muted-foreground",
  cliffhanger: "border-destructive/40 bg-destructive/10 text-destructive",
}

function countFilledCoreElements(beat: OutlineSceneBeat): number {
  let count = 0
  if (beat.entryState.trim()) count += 1
  if (beat.goal.trim()) count += 1
  if (beat.keyChoice.trim()) count += 1
  if (beat.consequence.trim()) count += 1
  if (beat.exitState.trim()) count += 1
  return count
}

function BeatCardHeader({
  beat,
  index,
  total,
  expanded,
  filledCount,
  onToggleExpand,
  onChange,
  onMoveUp,
  onMoveDown,
  onDuplicate,
  onRemove,
}: {
  readonly beat: OutlineSceneBeat
  readonly index: number
  readonly total: number
  readonly expanded: boolean
  readonly filledCount: number
  readonly onToggleExpand: () => void
  readonly onChange: (patch: Partial<OutlineSceneBeat>) => void
  readonly onMoveUp: () => void
  readonly onMoveDown: () => void
  readonly onDuplicate: () => void
  readonly onRemove: () => void
}) {
  const { t } = useTranslation()
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 px-3.5 py-2.5">
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={onToggleExpand}
          aria-expanded={expanded}
          aria-label={t("visualStudio.sceneBeats.toggleExpand")}
          className="rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          {expanded ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
        </button>
        <span className="rounded bg-secondary px-1.5 py-0.5 text-[11px] font-semibold tabular-nums text-foreground">
          #{index + 1}
        </span>
        <select
          data-testid={`beat-function-${index}`}
          value={beat.sceneFunction}
          onChange={(e) => onChange({ sceneFunction: e.target.value as SceneBeatFunction })}
          aria-label={t("visualStudio.sceneBeats.fieldFunction")}
          className={`rounded-full border px-2 py-0.5 text-[11px] font-medium focus:outline-none ${FUNCTION_BADGE_CLASS[beat.sceneFunction]}`}
        >
          {SCENE_BEAT_FUNCTIONS.map((fn) => (
            <option key={fn} value={fn}>
              {t(`visualStudio.sceneBeats.fn.${fn}`)}
            </option>
          ))}
        </select>
        <input
          type="text"
          data-testid={`beat-title-${index}`}
          value={beat.title}
          onChange={(e) => onChange({ title: e.target.value })}
          placeholder={t("visualStudio.sceneBeats.fieldTitlePlaceholder", { index: index + 1 })}
          className="min-w-[8rem] flex-1 rounded-md border border-transparent bg-transparent px-1.5 py-0.5 text-sm font-medium text-foreground placeholder:text-muted-foreground hover:border-border/70 focus:border-primary focus:bg-background focus:outline-none"
        />
      </div>

      <div className="flex items-center gap-1">
        <span
          className={`mr-1 rounded-full px-2 py-0.5 text-[10px] font-medium tabular-nums ${
            filledCount === 5
              ? "bg-success/15 text-success-foreground"
              : "bg-muted text-muted-foreground"
          }`}
        >
          {filledCount}/5
        </span>
        <button
          type="button"
          data-testid={`beat-move-up-${index}`}
          disabled={index === 0}
          onClick={onMoveUp}
          aria-label={t("visualStudio.sceneBeats.moveUp")}
          className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-35"
        >
          <ArrowUp className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          data-testid={`beat-move-down-${index}`}
          disabled={index === total - 1}
          onClick={onMoveDown}
          aria-label={t("visualStudio.sceneBeats.moveDown")}
          className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-35"
        >
          <ArrowDown className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          data-testid={`beat-duplicate-${index}`}
          onClick={onDuplicate}
          aria-label={t("visualStudio.sceneBeats.duplicate")}
          className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <Copy className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          data-testid={`beat-remove-${index}`}
          onClick={onRemove}
          aria-label={t("visualStudio.sceneBeats.remove")}
          className="rounded p-1 text-muted-foreground hover:bg-destructive/15 hover:text-destructive"
        >
          <Trash2 className="h-3.5 w-3.5" />
        </button>
      </div>
    </div>
  )
}

export function SceneBeatCard({
  beat,
  index,
  total,
  onChange,
  onMoveUp,
  onMoveDown,
  onDuplicate,
  onRemove,
}: SceneBeatCardProps) {
  const { t } = useTranslation()
  const [expanded, setExpanded] = useState(true)
  const serializedCharacters = (beat.characters ?? []).join(", ")
  const [charactersDraft, setCharactersDraft] = useState(serializedCharacters)
  const [charactersFocused, setCharactersFocused] = useState(false)
  const lastBeatIdRef = useRef(beat.id)

  useEffect(() => {
    if (lastBeatIdRef.current !== beat.id) {
      lastBeatIdRef.current = beat.id
      setCharactersFocused(false)
      setCharactersDraft(serializedCharacters)
    } else if (!charactersFocused) {
      setCharactersDraft(serializedCharacters)
    }
  }, [beat.id, serializedCharacters, charactersFocused])

  const filledCount = countFilledCoreElements(beat)
  const textareaCls =
    "min-h-[3.25rem] w-full resize-y rounded-md border border-border/80 bg-background px-2.5 py-1.5 text-xs leading-relaxed text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none"
  const inputCls =
    "w-full rounded-md border border-border/80 bg-background px-2.5 py-1 text-xs text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none"

  const coreFields: ReadonlyArray<{
    key: "entryState" | "goal" | "keyChoice" | "consequence" | "exitState"
    labelKey: string
    placeholderKey: string
    wide?: boolean
  }> = [
    { key: "entryState", labelKey: "visualStudio.sceneBeats.fieldEntryState", placeholderKey: "visualStudio.sceneBeats.placeholderEntryState" },
    { key: "goal", labelKey: "visualStudio.sceneBeats.fieldGoal", placeholderKey: "visualStudio.sceneBeats.placeholderGoal" },
    { key: "keyChoice", labelKey: "visualStudio.sceneBeats.fieldKeyChoice", placeholderKey: "visualStudio.sceneBeats.placeholderKeyChoice" },
    { key: "consequence", labelKey: "visualStudio.sceneBeats.fieldConsequence", placeholderKey: "visualStudio.sceneBeats.placeholderConsequence" },
    { key: "exitState", labelKey: "visualStudio.sceneBeats.fieldExitState", placeholderKey: "visualStudio.sceneBeats.placeholderExitState", wide: true },
  ]

  return (
    <article data-testid={`scene-beat-card-${index}`} className="editorial-paper-sheet overflow-hidden">
      <BeatCardHeader
        beat={beat}
        index={index}
        total={total}
        expanded={expanded}
        filledCount={filledCount}
        onToggleExpand={() => setExpanded((prev) => !prev)}
        onChange={onChange}
        onMoveUp={onMoveUp}
        onMoveDown={onMoveDown}
        onDuplicate={onDuplicate}
        onRemove={onRemove}
      />

      {expanded && (
        <div className="flex flex-col gap-3 p-3.5">
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            <label className="flex flex-col gap-1 text-[11px]">
              <span className="font-medium text-muted-foreground">{t("visualStudio.sceneBeats.fieldPov")}</span>
              <input
                type="text"
                value={beat.pov ?? ""}
                onChange={(e) => onChange({ pov: e.target.value })}
                placeholder={t("visualStudio.sceneBeats.placeholderPov")}
                className={inputCls}
              />
            </label>
            <label className="flex flex-col gap-1 text-[11px]">
              <span className="font-medium text-muted-foreground">{t("visualStudio.sceneBeats.fieldCharacters")}</span>
              <input
                type="text"
                data-testid={`beat-characters-${index}`}
                value={charactersDraft}
                onFocus={() => setCharactersFocused(true)}
                onChange={(e) => {
                  const raw = e.target.value
                  setCharactersDraft(raw)
                  onChange({ characters: splitCharacterNames(raw) })
                }}
                onBlur={() => {
                  setCharactersFocused(false)
                  setCharactersDraft(splitCharacterNames(charactersDraft).join(", "))
                }}
                placeholder={t("visualStudio.sceneBeats.placeholderCharacters")}
                className={inputCls}
              />
            </label>
            <label className="flex flex-col gap-1 text-[11px]">
              <span className="font-medium text-muted-foreground">{t("visualStudio.sceneBeats.fieldTargetWords")}</span>
              <input
                type="number"
                min={100}
                step={100}
                value={beat.targetWords ?? ""}
                onChange={(e) => {
                  const n = Number.parseInt(e.target.value, 10)
                  onChange({ targetWords: Number.isFinite(n) && n > 0 ? n : undefined })
                }}
                placeholder="800"
                className={`${inputCls} tabular-nums`}
              />
            </label>
          </div>

          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            {coreFields.map((field) => (
              <label key={field.key} className={`flex flex-col gap-1 text-xs ${field.wide ? "sm:col-span-2" : ""}`}>
                <span className="font-medium text-muted-foreground">{t(field.labelKey)}</span>
                <textarea
                  data-testid={`beat-${field.key}-${index}`}
                  value={beat[field.key]}
                  onChange={(e) => onChange({ [field.key]: e.target.value })}
                  placeholder={t(field.placeholderKey)}
                  rows={2}
                  className={textareaCls}
                />
              </label>
            ))}
          </div>
        </div>
      )}
    </article>
  )
}
