// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * storyline-studio-panels.tsx — 故事线工作室多线泳道图、阶段看板与详情编辑器（零硬编码 CJK）。
 */

import { useState } from "react"
import { useTranslation } from "react-i18next"
import {
  AlertTriangle,
  CheckCircle2,
  ExternalLink,
  GitBranch,
  Plus,
  Trash2,
  Users,
} from "lucide-react"
import { EditorialEmptyState } from "@/components/ui/editorial-empty-state"
import type { SubplotStatus } from "@/lib/novel/canon"
import {
  computeSwimlaneSpan,
  splitStorylineCharacters,
  type StorylineHealth,
  type StorylineKpis,
  type StorylineTrackItem,
  type SubplotEditorPayload,
} from "./storyline-studio-model"

const HEALTH_BADGE_STYLE: Record<StorylineHealth, string> = {
  healthy: "border-primary/35 bg-primary/10 text-primary",
  dormant: "border-warning/45 bg-warning/15 text-warning-foreground",
  overdue: "border-destructive/40 bg-destructive/10 text-destructive",
  resolved: "border-success/40 bg-success/15 text-success-foreground",
  abandoned: "border-border bg-muted text-muted-foreground",
}

const TRACK_BAR_STYLE: Record<StorylineHealth, string> = {
  healthy: "bg-primary/70",
  dormant: "bg-warning/75",
  overdue: "bg-destructive/75",
  resolved: "bg-success/75",
  abandoned: "bg-muted-foreground/40",
}

const STATUS_COLUMNS: readonly SubplotStatus[] = ["proposed", "active", "paused", "resolved"]

export function StorylineKpiBar({ kpis }: { readonly kpis: StorylineKpis }) {
  const { t } = useTranslation()
  return (
    <div data-testid="storyline-kpis" className="grid grid-cols-2 gap-2.5 @[640px]/studio:grid-cols-4">
      <div className="editorial-paper-sheet px-3 py-2.5">
        <span className="text-[11px] text-muted-foreground">{t("visualStudio.storyline.kpiTotal")}</span>
        <p className="mt-0.5 text-lg font-semibold tabular-nums text-foreground">
          {kpis.totalTracks}
          <span className="ml-1.5 text-xs font-normal text-muted-foreground">
            ({kpis.mainArcCount} + {kpis.subplotCount})
          </span>
        </p>
      </div>
      <div className="editorial-paper-sheet px-3 py-2.5">
        <span className="text-[11px] text-muted-foreground">{t("visualStudio.storyline.kpiActive")}</span>
        <p className="mt-0.5 text-lg font-semibold tabular-nums text-primary">{kpis.activeCount}</p>
      </div>
      <div className="editorial-paper-sheet px-3 py-2.5">
        <span className="text-[11px] text-muted-foreground">{t("visualStudio.storyline.kpiAlerts")}</span>
        <p
          className={`mt-0.5 text-lg font-semibold tabular-nums ${
            kpis.alertCount > 0 ? "text-destructive" : "text-success-foreground"
          }`}
        >
          {kpis.alertCount}
        </p>
      </div>
      <div className="editorial-paper-sheet px-3 py-2.5">
        <span className="text-[11px] text-muted-foreground">{t("visualStudio.storyline.kpiResolved")}</span>
        <p className="mt-0.5 text-lg font-semibold tabular-nums text-foreground">
          {kpis.resolvedCount}
          <span className="ml-1 text-xs font-normal text-muted-foreground">({kpis.completionPct}%)</span>
        </p>
      </div>
    </div>
  )
}

export function StorylineSwimlaneBoard({
  tracks,
  watermark,
  selectedId,
  onSelectTrack,
  onOpenChapter,
}: {
  readonly tracks: readonly StorylineTrackItem[]
  readonly watermark: number
  readonly selectedId: string | null
  readonly onSelectTrack: (id: string) => void
  readonly onOpenChapter: (chapterNumber: number) => void
}) {
  const { t } = useTranslation()
  if (tracks.length === 0) {
    return (
      <div className="editorial-paper-sheet flex min-h-[340px] flex-1 flex-col">
        <EditorialEmptyState
          testId="storyline-swimlane-empty"
          surface="plain"
          className="flex-1"
          icon={<GitBranch className="h-5 w-5" />}
          title={t("visualStudio.storyline.empty")}
          description={t("visualStudio.storyline.emptyHint")}
        />
      </div>
    )
  }

  const { minChapter, maxChapter } = computeSwimlaneSpan(tracks, watermark)
  const span = Math.max(1, maxChapter - minChapter)
  const pctOf = (ch: number) => Math.max(0, Math.min(100, ((ch - minChapter) / span) * 100))
  const rulerMarks = [
    minChapter,
    Math.round(minChapter + span * 0.25),
    Math.round(minChapter + span * 0.5),
    Math.round(minChapter + span * 0.75),
    maxChapter,
  ]

  return (
    <div data-testid="storyline-swimlane-board" className="editorial-paper-sheet min-w-0 overflow-x-auto p-4">
      <div className="flex min-w-[560px] flex-col gap-3">
        <div className="grid grid-cols-[minmax(180px,240px)_1fr] items-center gap-4 border-b border-border/70 pb-2 text-[11px] text-muted-foreground">
          <span className="font-medium">{t("visualStudio.storyline.trackColumnLabel")}</span>
          <div className="relative flex items-center justify-between tabular-nums">
            {rulerMarks.map((mark, idx) => (
              <span key={`${mark}-${idx}`}>Ch.{mark}</span>
            ))}
          </div>
        </div>

        <div className="flex flex-col gap-2">
          {tracks.map((track) => {
            const leftPct = pctOf(track.startChapter)
            const endAnchor = Math.max(
              track.lastChapter,
              track.targetResolutionChapter ?? track.lastChapter,
            )
            const widthPct = Math.max(4, pctOf(endAnchor) - leftPct)
            const active = selectedId === track.id

            return (
              <div
                key={track.id}
                data-testid={`storyline-lane-${track.id}`}
                className={`grid grid-cols-[minmax(180px,240px)_1fr] items-center gap-4 rounded-xl border p-2.5 transition-colors ${
                  active
                    ? "border-primary/60 bg-primary/5"
                    : "border-border/70 bg-background/60 hover:border-border"
                }`}
              >
                <button
                  type="button"
                  data-testid={`storyline-select-${track.id}`}
                  onClick={() => onSelectTrack(track.id)}
                  className="flex min-w-0 flex-col gap-1 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <div className="flex items-center gap-1.5">
                    <span className="rounded bg-secondary px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                      {track.kind === "main_arc"
                        ? t("visualStudio.storyline.kindMainArc")
                        : t("visualStudio.storyline.kindSubplot")}
                    </span>
                    <span
                      className={`rounded-full border px-1.5 py-0.5 text-[10px] font-medium ${HEALTH_BADGE_STYLE[track.health]}`}
                    >
                      {t(`visualStudio.storyline.health_${track.health}`)}
                    </span>
                  </div>
                  <span className="truncate text-xs font-semibold text-foreground">{track.title}</span>
                  <span className="text-[11px] tabular-nums text-muted-foreground">
                    Ch.{track.startChapter} → Ch.{endAnchor} · {track.progressPct}%
                  </span>
                </button>

                <div className="relative h-9 w-full">
                  <div className="absolute left-0 right-0 top-1/2 h-px -translate-y-1/2 bg-border/80" />
                  <div
                    className={`absolute top-1/2 h-2.5 -translate-y-1/2 rounded-full ${TRACK_BAR_STYLE[track.health]}`}
                    style={{ left: `${leftPct}%`, width: `${Math.min(100 - leftPct, widthPct)}%` }}
                  />
                  {track.chapterPoints.map((ch) => (
                    <button
                      key={ch}
                      type="button"
                      data-testid={`storyline-dot-${track.id}-${ch}`}
                      onClick={() => onOpenChapter(ch)}
                      aria-label={t("visualStudio.storyline.jumpToChapter", { num: ch })}
                      title={t("visualStudio.storyline.jumpToChapter", { num: ch })}
                      style={{ left: `${pctOf(ch)}%` }}
                      className="absolute top-1/2 h-3.5 w-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-card bg-primary transition-transform hover:scale-125 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    />
                  ))}
                </div>
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
}

export function StorylineStageBoard({
  tracks,
  selectedId,
  saving,
  writeDisabled = false,
  onSelectTrack,
  onQuickStatus,
}: {
  readonly tracks: readonly StorylineTrackItem[]
  readonly selectedId: string | null
  readonly saving: boolean
  readonly writeDisabled?: boolean
  readonly onSelectTrack: (id: string) => void
  readonly onQuickStatus: (id: string, status: SubplotStatus) => void
}) {
  const { t } = useTranslation()
  return (
    <div data-testid="storyline-stage-board" className="grid flex-1 grid-cols-1 gap-3 @[640px]/board:grid-cols-2 @[1024px]/board:grid-cols-4">
      {STATUS_COLUMNS.map((colStatus) => {
        const items = tracks.filter((tr) => tr.status === colStatus)
        return (
          <section
            key={colStatus}
            data-testid={`storyline-col-${colStatus}`}
            className="editorial-paper-sheet flex min-h-[260px] flex-col gap-2.5 p-3"
          >
            <div className="flex items-center justify-between border-b border-border/65 pb-2">
              <h3 className="text-xs font-semibold text-foreground">
                {t(`visualStudio.storyline.status_${colStatus}`)}
              </h3>
              <span className="rounded-full bg-secondary px-2 py-0.5 text-[10px] tabular-nums text-muted-foreground">
                {items.length}
              </span>
            </div>
            {items.length === 0 ? (
              <p className="flex flex-1 items-center justify-center py-4 text-center text-[11px] text-muted-foreground">
                {t("visualStudio.storyline.columnEmpty")}
              </p>
            ) : (
              <div className="flex flex-col gap-2">
                {items.map((item) => (
                  <article
                    key={item.id}
                    className={`rounded-lg border p-2.5 transition-colors ${
                      selectedId === item.id
                        ? "border-primary bg-primary/5"
                        : "border-border/75 bg-background/70"
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => onSelectTrack(item.id)}
                      className="flex w-full flex-col gap-1 text-left"
                    >
                      <div className="flex items-center justify-between gap-1.5">
                        <span className="truncate text-xs font-semibold text-foreground">
                          {item.title}
                        </span>
                        <span
                          className={`shrink-0 rounded-full border px-1.5 py-0.5 text-[10px] ${HEALTH_BADGE_STYLE[item.health]}`}
                        >
                          {item.progressPct}%
                        </span>
                      </div>
                      {item.summary ? (
                        <p className="line-clamp-2 text-[11px] text-muted-foreground">{item.summary}</p>
                      ) : null}
                    </button>
                    {item.editable && colStatus !== "resolved" ? (
                      <div className="mt-2 flex justify-end">
                        <button
                          type="button"
                          data-testid={`storyline-resolve-${item.id}`}
                          disabled={saving || writeDisabled}
                          onClick={() =>
                            onQuickStatus(item.id, colStatus === "proposed" ? "active" : "resolved")
                          }
                          className="inline-flex items-center gap-1 rounded-full border border-border bg-card px-2 py-0.5 text-[10px] font-medium text-foreground hover:bg-accent disabled:opacity-50"
                        >
                          <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
                          <span>
                            {colStatus === "proposed"
                              ? t("visualStudio.storyline.activateAction")
                              : t("visualStudio.storyline.resolveAction")}
                          </span>
                        </button>
                      </div>
                    ) : null}
                  </article>
                ))}
              </div>
            )}
          </section>
        )
      })}
    </div>
  )
}

function SubplotMilestoneSection({
  track,
  watermark,
  saving,
  writeDisabled = false,
  onAppendProgress,
}: {
  readonly track: StorylineTrackItem
  readonly watermark: number
  readonly saving: boolean
  readonly writeDisabled?: boolean
  readonly onAppendProgress: (id: string, text: string, chapter?: number) => Promise<boolean> | boolean
}) {
  const { t } = useTranslation()
  const [milestoneText, setMilestoneText] = useState("")
  const [milestoneChapter, setMilestoneChapter] = useState(String(Math.max(1, watermark)))

  return (
    <div className="flex flex-col gap-2 border-t border-border/70 pt-3 text-xs">
      <div className="flex items-center justify-between">
        <span className="font-semibold text-foreground">
          {t("visualStudio.storyline.progressLogHeading", {
            count: track.rawSubplot?.progress.length ?? 0,
          })}
        </span>
        {track.health === "dormant" || track.health === "overdue" ? (
          <span className="inline-flex items-center gap-1 text-[11px] text-destructive">
            <AlertTriangle className="h-3 w-3" aria-hidden="true" />
            {t(`visualStudio.storyline.health_${track.health}`)}
          </span>
        ) : null}
      </div>
      <div className="flex items-center gap-1.5">
        <input
          type="number"
          min={1}
          aria-label={t("visualStudio.storyline.milestoneChapterAria")}
          data-testid="storyline-milestone-chapter"
          value={milestoneChapter}
          onChange={(e) => setMilestoneChapter(e.target.value)}
          className="w-16 rounded-lg border border-border bg-background px-2 py-1 text-xs"
        />
        <input
          type="text"
          aria-label={t("visualStudio.storyline.milestoneInputAria")}
          data-testid="storyline-milestone-input"
          value={milestoneText}
          onChange={(e) => setMilestoneText(e.target.value)}
          placeholder={t("visualStudio.storyline.milestonePlaceholder")}
          className="min-w-0 flex-1 rounded-lg border border-border bg-background px-2.5 py-1 text-xs"
        />
        <button
          type="button"
          data-testid="storyline-milestone-add"
          disabled={!milestoneText.trim() || saving || writeDisabled}
          onClick={() => {
            const parsed = Math.trunc(Number(milestoneChapter))
            const ch = Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined
            void Promise.resolve(onAppendProgress(track.id, milestoneText, ch)).then((ok) => {
              if (ok) setMilestoneText("")
            })
          }}
          className="inline-flex items-center gap-1 rounded-lg bg-secondary px-2.5 py-1 text-xs font-medium text-foreground hover:bg-accent disabled:opacity-50"
        >
          <Plus className="h-3 w-3" aria-hidden="true" />
          <span>{t("visualStudio.storyline.addMilestone")}</span>
        </button>
      </div>
      {(track.rawSubplot?.progress ?? []).length > 0 ? (
        <ul className="flex flex-col gap-1">
          {(track.rawSubplot?.progress ?? []).map((line, idx) => (
            <li
              key={`${idx}-${line.slice(0, 16)}`}
              className="rounded-md bg-background/70 px-2 py-1 text-[11px] text-foreground"
            >
              {line}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}

function SubplotMetaFieldsRow({
  status,
  startChapter,
  targetChapter,
  onStatusChange,
  onStartChange,
  onTargetChange,
}: {
  readonly status: SubplotStatus
  readonly startChapter: string
  readonly targetChapter: string
  readonly onStatusChange: (v: SubplotStatus) => void
  readonly onStartChange: (v: string) => void
  readonly onTargetChange: (v: string) => void
}) {
  const { t } = useTranslation()
  return (
    <div className="grid grid-cols-3 gap-2">
      <label className="flex flex-col gap-1">
        <span className="font-medium text-foreground">{t("visualStudio.storyline.fieldStatus")}</span>
        <select
          data-testid="storyline-input-status"
          value={status}
          onChange={(e) => onStatusChange(e.target.value as SubplotStatus)}
          className="rounded-lg border border-border bg-background px-2 py-1.5 text-xs"
        >
          {STATUS_COLUMNS.map((st) => (
            <option key={st} value={st}>
              {t(`visualStudio.storyline.status_${st}`)}
            </option>
          ))}
        </select>
      </label>
      <label className="flex flex-col gap-1">
        <span className="font-medium text-foreground">{t("visualStudio.storyline.fieldStartChapter")}</span>
        <input
          type="number"
          min={1}
          data-testid="storyline-input-start"
          value={startChapter}
          onChange={(e) => onStartChange(e.target.value)}
          className="rounded-lg border border-border bg-background px-2 py-1.5 text-xs"
        />
      </label>
      <label className="flex flex-col gap-1">
        <span className="font-medium text-foreground">{t("visualStudio.storyline.fieldTargetChapter")}</span>
        <input
          type="number"
          min={1}
          data-testid="storyline-input-target"
          value={targetChapter}
          onChange={(e) => onTargetChange(e.target.value)}
          className="rounded-lg border border-border bg-background px-2 py-1.5 text-xs"
        />
      </label>
    </div>
  )
}

function SubplotEditorForm({
  track,
  watermark,
  saving,
  writeDisabled = false,
  onSaveSubplot,
  onDeleteSubplot,
}: {
  readonly track: StorylineTrackItem | null
  readonly watermark: number
  readonly saving: boolean
  readonly writeDisabled?: boolean
  readonly onSaveSubplot: (payload: SubplotEditorPayload) => Promise<boolean> | boolean
  readonly onDeleteSubplot: (id: string) => Promise<boolean> | boolean
}) {
  const { t } = useTranslation()
  const [title, setTitle] = useState(track?.title ?? "")
  const [status, setStatus] = useState<SubplotStatus>(track?.status ?? "active")
  const [startChapter, setStartChapter] = useState(String(track?.startChapter ?? Math.max(1, watermark)))
  const [targetChapter, setTargetChapter] = useState(
    track?.targetResolutionChapter ? String(track.targetResolutionChapter) : "",
  )
  const [charactersRaw, setCharactersRaw] = useState((track?.relatedCharacters ?? []).join(", "))
  const [summary, setSummary] = useState(track?.summary ?? "")
  const [notes, setNotes] = useState(track?.notes ?? "")

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    if (!title.trim() || saving || writeDisabled) return
    const parsedStart = Math.trunc(Number(startChapter))
    const safeStart = Number.isSafeInteger(parsedStart) && parsedStart > 0 ? parsedStart : (track?.startChapter ?? 1)
    const parsedTarget = targetChapter.trim() ? Math.trunc(Number(targetChapter)) : undefined
    const safeTarget =
      parsedTarget !== undefined && Number.isSafeInteger(parsedTarget) && parsedTarget > 0
        ? parsedTarget
        : undefined
    void onSaveSubplot({
      id: track?.id,
      title: title.trim(),
      status,
      startChapter: safeStart,
      targetResolutionChapter: safeTarget,
      resolvedChapter:
        status === "resolved" ? (track?.resolvedChapter ?? Math.max(1, watermark)) : undefined,
      abandoned: track?.abandoned,
      relatedCharacters: splitStorylineCharacters(charactersRaw),
      summary,
      notes,
    })
  }

  return (
    <form onSubmit={handleSubmit} className="flex flex-col gap-2.5 text-xs">
      <label className="flex flex-col gap-1">
        <span className="font-medium text-foreground">{t("visualStudio.storyline.fieldTitle")}</span>
        <input
          type="text"
          required
          data-testid="storyline-input-title"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          className="rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs"
        />
      </label>
      <SubplotMetaFieldsRow
        status={status}
        startChapter={startChapter}
        targetChapter={targetChapter}
        onStatusChange={setStatus}
        onStartChange={setStartChapter}
        onTargetChange={setTargetChapter}
      />
      <label className="flex flex-col gap-1">
        <span className="inline-flex items-center gap-1 font-medium text-foreground">
          <Users className="h-3 w-3" aria-hidden="true" />
          {t("visualStudio.storyline.fieldCharacters")}
        </span>
        <input
          type="text"
          data-testid="storyline-input-characters"
          value={charactersRaw}
          onChange={(e) => setCharactersRaw(e.target.value)}
          className="rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs"
        />
      </label>
      <label className="flex flex-col gap-1">
        <span className="font-medium text-foreground">{t("visualStudio.storyline.fieldSummary")}</span>
        <textarea
          rows={2}
          data-testid="storyline-input-summary"
          value={summary}
          onChange={(e) => setSummary(e.target.value)}
          className="rounded-lg border border-border bg-background p-2 text-xs"
        />
      </label>
      <label className="flex flex-col gap-1">
        <span className="font-medium text-foreground">{t("visualStudio.storyline.fieldNotes")}</span>
        <textarea
          rows={2}
          value={notes}
          onChange={(e) => setNotes(e.target.value)}
          className="rounded-lg border border-border bg-background p-2 text-xs"
        />
      </label>
      <div className="flex items-center justify-between gap-2 pt-1">
        {track ? (
          <button
            type="button"
            data-testid="storyline-delete-btn"
            disabled={saving || writeDisabled}
            onClick={() => void onDeleteSubplot(track.id)}
            className="inline-flex items-center gap-1 rounded-full border border-destructive/40 px-2.5 py-1 text-xs text-destructive hover:bg-destructive/10 disabled:opacity-50"
          >
            <Trash2 className="h-3 w-3" aria-hidden="true" />
            <span>{t("visualStudio.storyline.deleteAction")}</span>
          </button>
        ) : <span />}
        <button
          type="submit"
          data-testid="storyline-save-btn"
          disabled={saving || writeDisabled || !title.trim()}
          className="rounded-full bg-primary px-4 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
        >
          {t("visualStudio.storyline.saveAction")}
        </button>
      </div>
    </form>
  )
}

export function StorylineInspectorDrawer({
  track,
  watermark,
  saving,
  writeDisabled = false,
  onSaveSubplot,
  onAppendProgress,
  onDeleteSubplot,
  onOpenChapter,
  onClose,
}: {
  readonly track: StorylineTrackItem | null
  readonly watermark: number
  readonly saving: boolean
  readonly writeDisabled?: boolean
  readonly onSaveSubplot: (payload: SubplotEditorPayload) => Promise<boolean> | boolean
  readonly onAppendProgress: (id: string, text: string, chapter?: number) => Promise<boolean> | boolean
  readonly onDeleteSubplot: (id: string) => Promise<boolean> | boolean
  readonly onOpenChapter: (chapterNumber: number) => void
  readonly onClose: () => void
}) {
  const { t } = useTranslation()
  const isNew = track === null
  const editable = isNew || track.editable

  return (
    <aside
      data-testid="storyline-inspector"
      className="editorial-paper-sheet flex flex-col gap-3 p-4 @[1024px]/studio:sticky @[1024px]/studio:top-0"
    >
      <div className="flex items-center justify-between gap-2 border-b border-border/70 pb-2.5">
        <h2 className="text-sm font-semibold text-foreground">
          {isNew
            ? t("visualStudio.storyline.createTitle")
            : track.editable
              ? t("visualStudio.storyline.editTitle")
              : t("visualStudio.storyline.mainArcTitle")}
        </h2>
        <button
          type="button"
          onClick={onClose}
          className="text-xs text-muted-foreground hover:text-foreground"
        >
          {t("visualStudio.storyline.closeInspector")}
        </button>
      </div>

      {!editable && track ? (
        <div className="flex flex-col gap-2.5 text-xs">
          <p className="font-semibold text-foreground">{track.title}</p>
          <p className="text-muted-foreground">{track.summary}</p>
          <p className="text-[11px] text-muted-foreground">
            {t("visualStudio.storyline.mainArcReadonlyHint")}
          </p>
          <div className="flex flex-wrap gap-1.5">
            {track.chapterPoints.map((ch) => (
              <button
                key={ch}
                type="button"
                onClick={() => onOpenChapter(ch)}
                className="inline-flex items-center gap-1 rounded-full border border-border bg-card px-2 py-0.5 text-[11px] hover:bg-accent"
              >
                <ExternalLink className="h-3 w-3" aria-hidden="true" />
                <span>Ch.{ch}</span>
              </button>
            ))}
          </div>
        </div>
      ) : (
        <SubplotEditorForm
          track={track}
          watermark={watermark}
          saving={saving}
          writeDisabled={writeDisabled}
          onSaveSubplot={onSaveSubplot}
          onDeleteSubplot={onDeleteSubplot}
        />
      )}

      {track && track.editable ? (
        <SubplotMilestoneSection
          track={track}
          watermark={watermark}
          saving={saving}
          writeDisabled={writeDisabled}
          onAppendProgress={onAppendProgress}
        />
      ) : null}
    </aside>
  )
}
