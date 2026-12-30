// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * state-ledger-time-slider.tsx — 「截止第 N 章」世界状态时间轴滑块与 Ch.A -> Ch.B Diff 抽屉组件（#144 能力一）。
 *
 * 独立 React.lazy 只读组件，挂载于 `state-ledger-view.tsx` 的 `StateLedgerToolbar` 下方（由 TASK-050 接线）：
 * - 通过 `@/lib/novel/world-replay` 单向消费只读切片，严禁导入 `src/lib/novel/canon/**`；
 * - 非 head 历史回放态暴露 `isReadOnlyReplay = true` 并通过 `onReadOnlyReplayChange` 通知宿主锁定编辑/保存按钮；
 * - 显式展示 `truncatedCharacters` 裁剪警示，绝不伪造早期历史；
 * - 零硬编码 CJK、零 `text-[9px|10px|11px]`、纯具名导出。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import {
  AlertTriangle,
  ArrowLeftRight,
  ArrowRight,
  ChevronLeft,
  ChevronRight,
  GitCompare,
  History,
  Lock,
  Pause,
  Play,
  RotateCcw,
} from "lucide-react"

import type { CharacterStateStore } from "@/lib/novel/character"
import type { ForeshadowingStore, ResourceLedgerStore } from "@/lib/novel/memory"
import {
  buildWorldSnapshotAsOf,
  deriveWorldChapterRange,
  diffWorldSnapshots,
  type CharacterSnapshotDiffEntry,
  type ForeshadowingSnapshotDiffEntry,
  type ResourceSnapshotDiffEntry,
  type WorldDiffChangeKind,
  type WorldFieldChange,
  type WorldSnapshotAsOf,
  type WorldSnapshotDiff,
} from "@/lib/novel/world-replay"

export interface StateLedgerTimeSliderProps {
  /** 主线完整角色状态库（只读入参）。 */
  readonly characterStore: CharacterStateStore
  /** 主线完整资源账本库（只读入参）。 */
  readonly resourceStore: ResourceLedgerStore
  /** 可选主线完整伏笔库（只读入参）。 */
  readonly foreshadowingStore?: ForeshadowingStore | null
  /** 可选显式主线最新章号（缺省时自动从数据推导）。 */
  readonly headChapter?: number
  /** 受控当前回放章号（缺省时使用内部非受控状态）。 */
  readonly asOfChapter?: number
  /** 非受控初始章号（缺省为主线最新章）。 */
  readonly defaultAsOfChapter?: number
  /** 选中章号变化回调，附带最新只读世界快照。 */
  readonly onChapterChange?: (chapter: number, snapshot: WorldSnapshotAsOf) => void
  /** 只读回放锁状态变化回调，供宿主禁用编辑与保存按钮防止历史切片覆写 head。 */
  readonly onReadOnlyReplayChange?: (isReadOnlyReplay: boolean, snapshot: WorldSnapshotAsOf) => void
  /** 自动步进播放间隔毫秒数（默认 1200ms）。 */
  readonly playbackIntervalMs?: number
  /** 是否默认展开 Ch.A -> Ch.B Diff 抽屉（默认 false）。 */
  readonly defaultDiffOpen?: boolean
  /** 默认 Diff 起始章号（Ch.A）。 */
  readonly defaultDiffFromChapter?: number
  /** 默认 Diff 目标章号（Ch.B）。 */
  readonly defaultDiffToChapter?: number
}

const DEFAULT_PLAYBACK_INTERVAL_MS = 1200

function clampChapter(value: number, min: number, max: number): number {
  const safe = Number.isFinite(value) ? Math.floor(value) : max
  return Math.min(Math.max(safe, min), max)
}

function buildChapterOptions(minChapter: number, headChapter: number): number[] {
  const span = headChapter - minChapter + 1
  if (span <= 0) return [1]
  return Array.from({ length: span }, (_, idx) => minChapter + idx)
}

function changeKindBadgeClass(kind: WorldDiffChangeKind): string {
  if (kind === "added") return "border-success/35 bg-success/10 text-success-foreground"
  if (kind === "removed") return "border-destructive/35 bg-destructive/10 text-destructive"
  return "border-primary/35 bg-primary/10 text-primary"
}

function ChangeKindBadge({ kind }: { readonly kind: WorldDiffChangeKind }) {
  const { t } = useTranslation()
  return (
    <span
      className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[0.625rem] font-medium ${changeKindBadgeClass(kind)}`}
    >
      {t(`stateLedger.timeReplay.changeKind.${kind}`)}
    </span>
  )
}

function FieldChangeList({ changes }: { readonly changes: readonly WorldFieldChange[] }) {
  const { t } = useTranslation()
  if (changes.length === 0) return null
  const emptyText = t("stateLedger.timeReplay.emptyValue")

  return (
    <ul className="mt-1.5 space-y-1 text-[0.6875rem] text-muted-foreground">
      {changes.map((item) => (
        <li key={item.field} className="flex flex-wrap items-center gap-1.5">
          <span className="font-medium text-foreground">
            {t(`stateLedger.timeReplay.field.${item.field}`)}
          </span>
          <span className="rounded bg-muted/60 px-1.5 py-0.5 text-muted-foreground">
            {item.before || emptyText}
          </span>
          <ArrowRight className="h-3 w-3 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="rounded bg-primary/10 px-1.5 py-0.5 font-medium text-foreground">
            {item.after || emptyText}
          </span>
        </li>
      ))}
    </ul>
  )
}

function CharacterDiffSection({ entries }: { readonly entries: readonly CharacterSnapshotDiffEntry[] }) {
  const { t } = useTranslation()
  if (entries.length === 0) return null
  return (
    <div data-testid="time-replay-diff-characters" className="space-y-1.5">
      <h4 className="text-[0.6875rem] font-semibold text-muted-foreground">
        {t("stateLedger.timeReplay.diffGroupCharacters", { count: entries.length })}
      </h4>
      <ul className="space-y-1.5">
        {entries.map((entry) => (
          <li
            key={entry.characterName}
            data-testid={`time-replay-diff-char-${entry.characterName}`}
            className="rounded-md border border-border/60 bg-background/80 px-2.5 py-2"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-semibold text-foreground">{entry.characterName}</span>
              <ChangeKindBadge kind={entry.kind} />
            </div>
            <FieldChangeList changes={entry.changes} />
          </li>
        ))}
      </ul>
    </div>
  )
}

function ResourceDiffSection({ entries }: { readonly entries: readonly ResourceSnapshotDiffEntry[] }) {
  const { t } = useTranslation()
  if (entries.length === 0) return null
  return (
    <div data-testid="time-replay-diff-resources" className="space-y-1.5">
      <h4 className="text-[0.6875rem] font-semibold text-muted-foreground">
        {t("stateLedger.timeReplay.diffGroupResources", { count: entries.length })}
      </h4>
      <ul className="space-y-1.5">
        {entries.map((entry) => (
          <li
            key={entry.canonicalKey}
            data-testid={`time-replay-diff-res-${entry.canonicalKey}`}
            className="rounded-md border border-border/60 bg-background/80 px-2.5 py-2"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-semibold text-foreground">{entry.item}</span>
              <ChangeKindBadge kind={entry.kind} />
            </div>
            <FieldChangeList changes={entry.changes} />
          </li>
        ))}
      </ul>
    </div>
  )
}

function ForeshadowingDiffSection({
  entries,
}: {
  readonly entries: readonly ForeshadowingSnapshotDiffEntry[]
}) {
  const { t } = useTranslation()
  if (entries.length === 0) return null
  return (
    <div data-testid="time-replay-diff-foreshadowings" className="space-y-1.5">
      <h4 className="text-[0.6875rem] font-semibold text-muted-foreground">
        {t("stateLedger.timeReplay.diffGroupForeshadowings", { count: entries.length })}
      </h4>
      <ul className="space-y-1.5">
        {entries.map((entry) => (
          <li
            key={entry.id}
            data-testid={`time-replay-diff-fs-${entry.id}`}
            className="rounded-md border border-border/60 bg-background/80 px-2.5 py-2"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-semibold text-foreground">{entry.name}</span>
              <div className="flex items-center gap-1.5">
                {entry.statusBefore && entry.statusAfter && entry.statusBefore !== entry.statusAfter && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-muted/70 px-2 py-0.5 text-[0.625rem] text-muted-foreground">
                    <span>{t(`stateLedger.timeReplay.foreshadowingStatus.${entry.statusBefore}`)}</span>
                    <ArrowRight className="h-2.5 w-2.5" aria-hidden="true" />
                    <span className="font-medium text-foreground">
                      {t(`stateLedger.timeReplay.foreshadowingStatus.${entry.statusAfter}`)}
                    </span>
                  </span>
                )}
                <ChangeKindBadge kind={entry.kind} />
              </div>
            </div>
            <FieldChangeList changes={entry.changes} />
          </li>
        ))}
      </ul>
    </div>
  )
}

function WorldSnapshotDiffDrawer({
  chapterOptions,
  fromChapter,
  toChapter,
  diff,
  onFromChange,
  onToChange,
  onSwap,
}: {
  readonly chapterOptions: readonly number[]
  readonly fromChapter: number
  readonly toChapter: number
  readonly diff: WorldSnapshotDiff
  readonly onFromChange: (chapter: number) => void
  readonly onToChange: (chapter: number) => void
  readonly onSwap: () => void
}) {
  const { t } = useTranslation()

  return (
    <div
      data-testid="time-replay-diff-drawer"
      className="mt-3 space-y-3 border-t border-border/65 pt-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
          <GitCompare className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
          <span>{t("stateLedger.timeReplay.diffTitle")}</span>
          <span
            data-testid="time-replay-diff-total"
            className="rounded-full bg-muted px-2 py-0.5 text-[0.625rem] font-medium tabular-nums text-muted-foreground"
          >
            {t("stateLedger.timeReplay.diffSummaryBadge", { count: diff.summary.totalChanges })}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          <label className="inline-flex items-center gap-1 text-[0.6875rem] text-muted-foreground">
            <span>{t("stateLedger.timeReplay.diffFromLabel")}</span>
            <select
              data-testid="time-replay-diff-from"
              aria-label={t("stateLedger.timeReplay.diffFromLabel")}
              value={fromChapter}
              onChange={(e) => onFromChange(Number(e.target.value))}
              className="rounded-md border border-border bg-background px-2 py-1 text-xs tabular-nums text-foreground focus:border-primary focus:outline-none"
            >
              {chapterOptions.map((ch) => (
                <option key={`from-${ch}`} value={ch}>
                  {t("stateLedger.timeReplay.chapterShort", { chapter: ch })}
                </option>
              ))}
            </select>
          </label>

          <button
            type="button"
            data-testid="time-replay-diff-swap"
            aria-label={t("stateLedger.timeReplay.diffSwapAria")}
            onClick={onSwap}
            className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-border bg-card text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            <ArrowLeftRight className="h-3.5 w-3.5" aria-hidden="true" />
          </button>

          <label className="inline-flex items-center gap-1 text-[0.6875rem] text-muted-foreground">
            <span>{t("stateLedger.timeReplay.diffToLabel")}</span>
            <select
              data-testid="time-replay-diff-to"
              aria-label={t("stateLedger.timeReplay.diffToLabel")}
              value={toChapter}
              onChange={(e) => onToChange(Number(e.target.value))}
              className="rounded-md border border-border bg-background px-2 py-1 text-xs tabular-nums text-foreground focus:border-primary focus:outline-none"
            >
              {chapterOptions.map((ch) => (
                <option key={`to-${ch}`} value={ch}>
                  {t("stateLedger.timeReplay.chapterShort", { chapter: ch })}
                </option>
              ))}
            </select>
          </label>
        </div>
      </div>

      {diff.truncatedCharactersUnion.length > 0 && (
        <div
          role="alert"
          data-testid="time-replay-diff-truncated-warning"
          className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 px-2.5 py-2 text-[0.6875rem] text-warning-foreground"
        >
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>
            {t("stateLedger.timeReplay.diffTruncatedNotice", {
              characters: diff.truncatedCharactersUnion.join(", "),
            })}
          </span>
        </div>
      )}

      {diff.summary.totalChanges === 0 ? (
        <p
          data-testid="time-replay-diff-empty"
          className="rounded-md border border-dashed border-border/70 bg-muted/20 px-3 py-2.5 text-xs text-muted-foreground"
        >
          {t("stateLedger.timeReplay.diffEmpty", {
            from: diff.fromChapter,
            to: diff.toChapter,
          })}
        </p>
      ) : (
        <div className="space-y-3">
          <CharacterDiffSection entries={diff.characters} />
          <ResourceDiffSection entries={diff.resources} />
          <ForeshadowingDiffSection entries={diff.foreshadowings} />
        </div>
      )}
    </div>
  )
}

function ReplayControlHeader({
  effectiveChapter,
  minChapter,
  headChapter,
  isReadOnlyReplay,
  playing,
  diffOpen,
  onStepPrev,
  onStepNext,
  onTogglePlay,
  onResetToHead,
  onToggleDiff,
}: {
  readonly effectiveChapter: number
  readonly minChapter: number
  readonly headChapter: number
  readonly isReadOnlyReplay: boolean
  readonly playing: boolean
  readonly diffOpen: boolean
  readonly onStepPrev: () => void
  readonly onStepNext: () => void
  readonly onTogglePlay: () => void
  readonly onResetToHead: () => void
  readonly onToggleDiff: () => void
}) {
  const { t } = useTranslation()
  const canStep = headChapter > minChapter

  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <History className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
        <span className="text-xs font-semibold text-foreground">
          {t("stateLedger.timeReplay.title")}
        </span>
        <span
          data-testid="time-replay-chapter-badge"
          className="rounded-full bg-primary/10 px-2.5 py-0.5 text-xs font-semibold tabular-nums text-primary"
        >
          {t("stateLedger.timeReplay.chapterBadge", { chapter: effectiveChapter })}
        </span>
        {isReadOnlyReplay ? (
          <span
            data-testid="time-replay-readonly-badge"
            className="inline-flex items-center gap-1 rounded-full border border-warning/40 bg-warning/15 px-2 py-0.5 text-[0.6875rem] font-medium text-warning-foreground"
          >
            <Lock className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span>{t("stateLedger.timeReplay.readOnlyBadge")}</span>
          </span>
        ) : (
          <span
            data-testid="time-replay-head-badge"
            className="inline-flex items-center rounded-full border border-border/70 bg-muted/60 px-2 py-0.5 text-[0.6875rem] font-medium text-muted-foreground"
          >
            {t("stateLedger.timeReplay.liveHeadBadge")}
          </span>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          data-testid="time-replay-prev"
          aria-label={t("stateLedger.timeReplay.prevChapter")}
          disabled={effectiveChapter <= minChapter}
          onClick={onStepPrev}
          className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-border bg-card text-foreground transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-45"
        >
          <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
        </button>

        <button
          type="button"
          data-testid="time-replay-play"
          aria-label={
            playing ? t("stateLedger.timeReplay.pause") : t("stateLedger.timeReplay.play")
          }
          aria-pressed={playing}
          disabled={!canStep}
          onClick={onTogglePlay}
          className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-border bg-card text-foreground transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-45"
        >
          {playing ? (
            <Pause className="h-3.5 w-3.5" aria-hidden="true" />
          ) : (
            <Play className="h-3.5 w-3.5" aria-hidden="true" />
          )}
        </button>

        <button
          type="button"
          data-testid="time-replay-next"
          aria-label={t("stateLedger.timeReplay.nextChapter")}
          disabled={effectiveChapter >= headChapter}
          onClick={onStepNext}
          className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-border bg-card text-foreground transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-45"
        >
          <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
        </button>

        {isReadOnlyReplay && (
          <button
            type="button"
            data-testid="time-replay-reset-head"
            onClick={onResetToHead}
            className="inline-flex items-center gap-1 rounded-full border border-border bg-card px-2.5 py-1 text-[0.6875rem] font-medium text-foreground transition-colors hover:bg-accent"
          >
            <RotateCcw className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span>{t("stateLedger.timeReplay.resetToHead")}</span>
          </button>
        )}

        <button
          type="button"
          data-testid="time-replay-diff-toggle"
          aria-expanded={diffOpen}
          onClick={onToggleDiff}
          className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-[0.6875rem] font-medium transition-colors ${
            diffOpen
              ? "border-primary/45 bg-primary/10 text-primary"
              : "border-border bg-card text-muted-foreground hover:bg-accent hover:text-foreground"
          }`}
        >
          <GitCompare className="h-3 w-3 shrink-0" aria-hidden="true" />
          <span>{t("stateLedger.timeReplay.diffToggle")}</span>
        </button>
      </div>
    </div>
  )
}

function ReplayMetricsRow({ snapshot }: { readonly snapshot: WorldSnapshotAsOf }) {
  const { t } = useTranslation()
  const { metrics } = snapshot
  const filteredTotal =
    metrics.filteredFutureCharacters +
    metrics.filteredFutureResources +
    metrics.filteredFutureForeshadowings

  return (
    <div
      data-testid="time-replay-metrics"
      className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[0.6875rem] text-muted-foreground"
    >
      <span className="tabular-nums">
        {t("stateLedger.timeReplay.metricCharacters", {
          alive: metrics.aliveCharacters,
          total: metrics.totalCharacters,
        })}
      </span>
      <span className="tabular-nums">
        {t("stateLedger.timeReplay.metricResources", {
          count: metrics.totalResources,
        })}
      </span>
      <span className="tabular-nums">
        {t("stateLedger.timeReplay.metricForeshadowings", {
          active: metrics.activeForeshadowings,
          total: metrics.totalForeshadowings,
        })}
      </span>
      {filteredTotal > 0 && (
        <span data-testid="time-replay-filtered-future" className="tabular-nums text-primary">
          {t("stateLedger.timeReplay.filteredFutureHint", { count: filteredTotal })}
        </span>
      )}
    </div>
  )
}

function ReplayRangeSliderBar({
  minChapter,
  headChapter,
  effectiveChapter,
  onSelectChapter,
}: {
  readonly minChapter: number
  readonly headChapter: number
  readonly effectiveChapter: number
  readonly onSelectChapter: (chapter: number) => void
}) {
  const { t } = useTranslation()
  return (
    <div className="mt-2.5 flex items-center gap-2.5">
      <span className="shrink-0 text-[0.6875rem] tabular-nums text-muted-foreground">
        {t("stateLedger.timeReplay.chapterShort", { chapter: minChapter })}
      </span>
      <input
        type="range"
        data-testid="time-replay-slider"
        aria-label={t("stateLedger.timeReplay.sliderAria")}
        min={minChapter}
        max={headChapter}
        step={1}
        value={effectiveChapter}
        onChange={(e) => onSelectChapter(Number(e.target.value))}
        className="h-1.5 flex-1 cursor-pointer accent-primary"
      />
      <span className="shrink-0 text-[0.6875rem] tabular-nums text-muted-foreground">
        {t("stateLedger.timeReplay.chapterShort", { chapter: headChapter })}
      </span>
    </div>
  )
}

function ReplayReadOnlyBanner({
  effectiveChapter,
  headChapter,
  onResetToHead,
}: {
  readonly effectiveChapter: number
  readonly headChapter: number
  readonly onResetToHead: () => void
}) {
  const { t } = useTranslation()
  return (
    <div
      role="status"
      data-testid="time-replay-readonly-banner"
      className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-md border border-warning/35 bg-warning/10 px-2.5 py-2 text-xs text-warning-foreground"
    >
      <div className="flex items-start gap-2">
        <Lock className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span>
          {t("stateLedger.timeReplay.readOnlyNotice", {
            chapter: effectiveChapter,
            headChapter,
          })}
        </span>
      </div>
      <button
        type="button"
        onClick={onResetToHead}
        className="rounded-full border border-warning/40 bg-background/80 px-2.5 py-0.5 text-[0.6875rem] font-medium text-warning-foreground hover:bg-background"
      >
        {t("stateLedger.timeReplay.resetToHead")}
      </button>
    </div>
  )
}

function ReplayTruncatedWarning({
  truncatedCharacters,
  effectiveChapter,
}: {
  readonly truncatedCharacters: readonly string[]
  readonly effectiveChapter: number
}) {
  const { t } = useTranslation()
  if (truncatedCharacters.length === 0) return null
  return (
    <div
      role="alert"
      data-testid="time-replay-truncated-warning"
      className="mt-2.5 flex items-start gap-2 rounded-md border border-destructive/35 bg-destructive/10 px-2.5 py-2 text-xs text-destructive"
    >
      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <div className="space-y-1">
        <p className="font-semibold">
          {t("stateLedger.timeReplay.truncatedWarningTitle", {
            count: truncatedCharacters.length,
          })}
        </p>
        <p className="text-[0.6875rem]">
          {t("stateLedger.timeReplay.truncatedWarningBody", {
            characters: truncatedCharacters.join(", "),
            chapter: effectiveChapter,
          })}
        </p>
      </div>
    </div>
  )
}

function useReplayPlayback({
  minChapter,
  headChapter,
  effectiveChapter,
  playbackIntervalMs,
  onSelectChapter,
}: {
  readonly minChapter: number
  readonly headChapter: number
  readonly effectiveChapter: number
  readonly playbackIntervalMs: number
  readonly onSelectChapter: (chapter: number) => void
}) {
  const [playing, setPlaying] = useState(false)

  useEffect(() => {
    if (!playing) return
    if (minChapter >= headChapter || effectiveChapter >= headChapter) {
      setPlaying(false)
      return
    }
    const delay = Math.max(100, Math.floor(playbackIntervalMs))
    const timer = window.setTimeout(() => {
      const next = effectiveChapter + 1
      onSelectChapter(next)
      if (next >= headChapter) setPlaying(false)
    }, delay)
    return () => window.clearTimeout(timer)
  }, [playing, effectiveChapter, minChapter, headChapter, playbackIntervalMs, onSelectChapter])

  const togglePlay = useCallback(() => {
    if (playing) {
      setPlaying(false)
      return
    }
    if (effectiveChapter >= headChapter && minChapter < headChapter) {
      onSelectChapter(minChapter)
    }
    setPlaying(true)
  }, [effectiveChapter, headChapter, minChapter, onSelectChapter, playing])

  const stopPlayback = useCallback(() => {
    setPlaying(false)
  }, [])

  return { playing, togglePlay, stopPlayback }
}

function useTimeSliderState(props: StateLedgerTimeSliderProps) {
  const {
    characterStore,
    resourceStore,
    foreshadowingStore = null,
    headChapter,
    asOfChapter,
    defaultAsOfChapter,
    onChapterChange,
    onReadOnlyReplayChange,
    playbackIntervalMs = DEFAULT_PLAYBACK_INTERVAL_MS,
    defaultDiffOpen = false,
    defaultDiffFromChapter,
    defaultDiffToChapter,
  } = props

  const range = useMemo(
    () =>
      deriveWorldChapterRange({
        characterStore,
        resourceStore,
        foreshadowingStore,
        headChapter,
      }),
    [characterStore, resourceStore, foreshadowingStore, headChapter],
  )

  const isControlled = asOfChapter !== undefined
  // null 表示跟随最新实时 Head；仅当用户主动停留在历史章（< headChapter）时才钉选回放章号
  const [pinnedReplayChapter, setPinnedReplayChapter] = useState<number | null>(() => {
    if (defaultAsOfChapter === undefined) return null
    const clamped = clampChapter(defaultAsOfChapter, range.minChapter, range.headChapter)
    return clamped < range.headChapter ? clamped : null
  })
  const [diffOpen, setDiffOpen] = useState(defaultDiffOpen)
  const [diffFromChapter, setDiffFromChapter] = useState<number>(() =>
    clampChapter(
      defaultDiffFromChapter ?? Math.max(range.minChapter, range.headChapter - 1),
      range.minChapter,
      range.headChapter,
    ),
  )
  const [diffToChapter, setDiffToChapter] = useState<number>(() =>
    clampChapter(defaultDiffToChapter ?? range.headChapter, range.minChapter, range.headChapter),
  )

  const effectiveChapter = isControlled
    ? clampChapter(asOfChapter, range.minChapter, range.headChapter)
    : pinnedReplayChapter === null
      ? range.headChapter
      : clampChapter(pinnedReplayChapter, range.minChapter, range.headChapter)
  const safeDiffFrom = clampChapter(diffFromChapter, range.minChapter, range.headChapter)
  const safeDiffTo = clampChapter(diffToChapter, range.minChapter, range.headChapter)

  const buildSnapshotFor = useCallback(
    (targetChapter: number): WorldSnapshotAsOf =>
      buildWorldSnapshotAsOf({
        characterStore,
        resourceStore,
        foreshadowingStore,
        headChapter: range.headChapter,
        asOfChapter: targetChapter,
      }),
    [characterStore, resourceStore, foreshadowingStore, range.headChapter],
  )

  const snapshot = useMemo(
    () => buildSnapshotFor(effectiveChapter),
    [buildSnapshotFor, effectiveChapter],
  )

  const onReadOnlyReplayChangeRef = useRef(onReadOnlyReplayChange)
  onReadOnlyReplayChangeRef.current = onReadOnlyReplayChange
  useEffect(() => {
    onReadOnlyReplayChangeRef.current?.(snapshot.isReadOnlyReplay, snapshot)
  }, [snapshot])

  const selectChapter = useCallback(
    (targetChapter: number) => {
      const clamped = clampChapter(targetChapter, range.minChapter, range.headChapter)
      if (!isControlled) {
        setPinnedReplayChapter(clamped >= range.headChapter ? null : clamped)
      }
      onChapterChange?.(clamped, buildSnapshotFor(clamped))
    },
    [buildSnapshotFor, isControlled, onChapterChange, range.headChapter, range.minChapter],
  )

  const { playing, togglePlay, stopPlayback } = useReplayPlayback({
    minChapter: range.minChapter,
    headChapter: range.headChapter,
    effectiveChapter,
    playbackIntervalMs,
    onSelectChapter: selectChapter,
  })

  const selectManualChapter = useCallback(
    (targetChapter: number) => {
      stopPlayback()
      selectChapter(targetChapter)
    },
    [selectChapter, stopPlayback],
  )

  const chapterOptions = useMemo(
    () => buildChapterOptions(range.minChapter, range.headChapter),
    [range.minChapter, range.headChapter],
  )

  const diff = useMemo<WorldSnapshotDiff | null>(() => {
    if (!diffOpen) return null
    return diffWorldSnapshots(buildSnapshotFor(safeDiffFrom), buildSnapshotFor(safeDiffTo))
  }, [buildSnapshotFor, diffOpen, safeDiffFrom, safeDiffTo])

  return {
    range,
    effectiveChapter,
    snapshot,
    playing,
    togglePlay,
    selectManualChapter,
    diffOpen,
    setDiffOpen,
    safeDiffFrom,
    safeDiffTo,
    setDiffFromChapter,
    setDiffToChapter,
    chapterOptions,
    diff,
  }
}

export function StateLedgerTimeSlider(props: StateLedgerTimeSliderProps) {
  const { t } = useTranslation()
  const {
    range,
    effectiveChapter,
    snapshot,
    playing,
    togglePlay,
    selectManualChapter,
    diffOpen,
    setDiffOpen,
    safeDiffFrom,
    safeDiffTo,
    setDiffFromChapter,
    setDiffToChapter,
    chapterOptions,
    diff,
  } = useTimeSliderState(props)

  return (
    <section
      data-testid="state-ledger-time-slider"
      aria-label={t("stateLedger.timeReplay.sectionAria")}
      className="editorial-paper-sheet px-3 py-2.5"
    >
      <ReplayControlHeader
        effectiveChapter={effectiveChapter}
        minChapter={range.minChapter}
        headChapter={range.headChapter}
        isReadOnlyReplay={snapshot.isReadOnlyReplay}
        playing={playing}
        diffOpen={diffOpen}
        onStepPrev={() => selectManualChapter(effectiveChapter - 1)}
        onStepNext={() => selectManualChapter(effectiveChapter + 1)}
        onTogglePlay={togglePlay}
        onResetToHead={() => selectManualChapter(range.headChapter)}
        onToggleDiff={() => setDiffOpen((prev) => !prev)}
      />

      <ReplayRangeSliderBar
        minChapter={range.minChapter}
        headChapter={range.headChapter}
        effectiveChapter={effectiveChapter}
        onSelectChapter={selectManualChapter}
      />

      <ReplayMetricsRow snapshot={snapshot} />

      {snapshot.isReadOnlyReplay && (
        <ReplayReadOnlyBanner
          effectiveChapter={effectiveChapter}
          headChapter={range.headChapter}
          onResetToHead={() => selectManualChapter(range.headChapter)}
        />
      )}

      <ReplayTruncatedWarning
        truncatedCharacters={snapshot.truncatedCharacters}
        effectiveChapter={effectiveChapter}
      />

      {diffOpen && diff && (
        <WorldSnapshotDiffDrawer
          chapterOptions={chapterOptions}
          fromChapter={safeDiffFrom}
          toChapter={safeDiffTo}
          diff={diff}
          onFromChange={setDiffFromChapter}
          onToChange={setDiffToChapter}
          onSwap={() => {
            setDiffFromChapter(safeDiffTo)
            setDiffToChapter(safeDiffFrom)
          }}
        />
      )}
    </section>
  )
}
