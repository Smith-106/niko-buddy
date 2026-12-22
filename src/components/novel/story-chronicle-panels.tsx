// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * story-chronicle-panels.tsx — 双轨故事年表子面板（世界纪年轨、自定义历法配置、正文事件轨；零硬编码 CJK）。
 */

import { useState } from "react"
import { useTranslation } from "react-i18next"
import {
  Calendar,
  ExternalLink,
  Flame,
  Globe2,
  Plus,
  ScrollText,
  Sparkles,
  Trash2,
} from "lucide-react"
import { EditorialEmptyState } from "@/components/ui/editorial-empty-state"
import type { EraConstraints } from "@/lib/novel/canon"
import type { StoryCalendarAnchor, StoryCalendarConfig, TimelineEntry, TimelineEventImportance } from "@/lib/novel/memory"
import type { WorldTimelineEvent } from "./world-history-timeline"
import {
  createDefaultCalendarConfig,
  removeCalendarAnchor,
  upsertCalendarAnchor,
  type ChronicleKpis,
  type ChronicleStoryEvent,
} from "./story-chronicle-model"

const IMPORTANCE_BADGE_STYLE: Record<TimelineEventImportance, string> = {
  turning_point: "border-destructive/45 bg-destructive/12 text-destructive",
  major: "border-warning/45 bg-warning/15 text-warning-foreground",
  minor: "border-border bg-secondary text-muted-foreground",
}

export function ChronicleKpiBar({ kpis }: { readonly kpis: ChronicleKpis }) {
  const { t } = useTranslation()
  return (
    <div data-testid="chronicle-kpis" className="grid grid-cols-2 gap-2.5 @[640px]/studio:grid-cols-3 @[1024px]/studio:grid-cols-5">
      <div className="editorial-paper-sheet px-3 py-2.5">
        <span className="text-[11px] text-muted-foreground">{t("visualStudio.chronicle.kpiWorld")}</span>
        <p className="mt-0.5 text-lg font-semibold tabular-nums text-foreground">{kpis.worldEventsCount}</p>
      </div>
      <div className="editorial-paper-sheet px-3 py-2.5">
        <span className="text-[11px] text-muted-foreground">{t("visualStudio.chronicle.kpiStory")}</span>
        <p className="mt-0.5 text-lg font-semibold tabular-nums text-foreground">{kpis.storyEventsCount}</p>
      </div>
      <div className="editorial-paper-sheet px-3 py-2.5">
        <span className="text-[11px] text-muted-foreground">{t("visualStudio.chronicle.kpiTurningPoints")}</span>
        <p className="mt-0.5 text-lg font-semibold tabular-nums text-primary">{kpis.turningPointCount}</p>
      </div>
      <div className="editorial-paper-sheet px-3 py-2.5">
        <span className="text-[11px] text-muted-foreground">{t("visualStudio.chronicle.kpiAnchors")}</span>
        <p className="mt-0.5 text-lg font-semibold tabular-nums text-foreground">{kpis.anchorCount}</p>
      </div>
      <div className="editorial-paper-sheet px-3 py-2.5">
        <span className="text-[11px] text-muted-foreground">{t("visualStudio.chronicle.kpiChapters")}</span>
        <p className="mt-0.5 text-lg font-semibold tabular-nums text-foreground">{kpis.coveredChapters}</p>
      </div>
    </div>
  )
}

function ChronicleAnchorList({
  anchors,
  onRemove,
}: {
  readonly anchors: readonly StoryCalendarAnchor[]
  readonly onRemove: (chapterNumber: number) => void
}) {
  const { t } = useTranslation()
  if (anchors.length === 0) return null
  return (
    <ul className="flex flex-wrap gap-1.5">
      {anchors.map((a) => (
        <li
          key={a.chapterNumber}
          className="inline-flex items-center gap-1.5 rounded-full border border-border/80 bg-background px-2.5 py-0.5 text-[11px]"
        >
          <span className="font-semibold tabular-nums text-primary">Ch.{a.chapterNumber}</span>
          <span>{a.calendarDate}</span>
          {a.era ? <span className="text-muted-foreground">({a.era})</span> : null}
          <button
            type="button"
            aria-label={t("visualStudio.chronicle.removeAnchorAria", { num: a.chapterNumber })}
            onClick={() => onRemove(a.chapterNumber)}
            className="text-muted-foreground hover:text-destructive"
          >
            <Trash2 className="h-3 w-3" aria-hidden="true" />
          </button>
        </li>
      ))}
    </ul>
  )
}

export function ChronicleCalendarEditor({
  calendar,
  saving,
  writeDisabled = false,
  onSaveCalendar,
  onClose,
}: {
  readonly calendar?: StoryCalendarConfig
  readonly saving: boolean
  readonly writeDisabled?: boolean
  readonly onSaveCalendar: (next: StoryCalendarConfig) => Promise<boolean> | boolean
  readonly onClose: () => void
}) {
  const { t } = useTranslation()
  const [draft, setDraft] = useState<StoryCalendarConfig>(
    () => calendar ?? createDefaultCalendarConfig(),
  )
  const [anchorChapter, setAnchorChapter] = useState("1")
  const [anchorDate, setAnchorDate] = useState("")
  const [anchorEra, setAnchorEra] = useState("")

  const handleAddAnchor = () => {
    const ch = Math.trunc(Number(anchorChapter))
    if (!Number.isSafeInteger(ch) || ch <= 0 || !anchorDate.trim()) return
    const nextAnchor: StoryCalendarAnchor = {
      chapterNumber: ch,
      calendarDate: anchorDate.trim(),
      ...(anchorEra.trim() ? { era: anchorEra.trim() } : {}),
    }
    setDraft((prev) => upsertCalendarAnchor(prev, nextAnchor))
    setAnchorDate("")
    setAnchorEra("")
  }

  return (
    <section
      data-testid="chronicle-calendar-editor"
      className="editorial-paper-sheet flex flex-col gap-3 p-4 text-xs"
    >
      <div className="flex items-center justify-between border-b border-border/70 pb-2">
        <div className="flex items-center gap-1.5 font-semibold text-foreground">
          <Calendar className="h-4 w-4 text-primary" aria-hidden="true" />
          <span>{t("visualStudio.chronicle.calendarEditorTitle")}</span>
        </div>
        <button type="button" onClick={onClose} className="text-muted-foreground hover:text-foreground">
          {t("visualStudio.chronicle.closePanel")}
        </button>
      </div>
      <p className="text-[11px] text-muted-foreground">
        {t("visualStudio.chronicle.calendarHonestyHint")}
      </p>

      <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
        <input
          type="text"
          aria-label={t("visualStudio.chronicle.calNameAria")}
          data-testid="chronicle-cal-name"
          value={draft.calendarName}
          onChange={(e) => setDraft((p) => ({ ...p, calendarName: e.target.value }))}
          placeholder={t("visualStudio.chronicle.calendarNamePlaceholder")}
          className="rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs"
        />
        <input
          type="text"
          aria-label={t("visualStudio.chronicle.calEpochAria")}
          data-testid="chronicle-cal-epoch"
          value={draft.epochLabel}
          onChange={(e) => setDraft((p) => ({ ...p, epochLabel: e.target.value }))}
          placeholder={t("visualStudio.chronicle.epochPlaceholder")}
          className="rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs"
        />
        <input
          type="text"
          aria-label={t("visualStudio.chronicle.calUnitAria")}
          data-testid="chronicle-cal-unit"
          value={draft.chapterUnitLabel}
          onChange={(e) => setDraft((p) => ({ ...p, chapterUnitLabel: e.target.value }))}
          placeholder={t("visualStudio.chronicle.unitPlaceholder")}
          className="rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs"
        />
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <input
          type="number"
          min={1}
          aria-label={t("visualStudio.chronicle.anchorChapterAria")}
          data-testid="chronicle-anchor-chapter"
          value={anchorChapter}
          onChange={(e) => setAnchorChapter(e.target.value)}
          className="w-20 rounded-lg border border-border bg-background px-2 py-1 text-xs"
        />
        <input
          type="text"
          aria-label={t("visualStudio.chronicle.anchorDateAria")}
          data-testid="chronicle-anchor-date"
          value={anchorDate}
          onChange={(e) => setAnchorDate(e.target.value)}
          placeholder={t("visualStudio.chronicle.anchorDatePlaceholder")}
          className="min-w-[160px] flex-1 rounded-lg border border-border bg-background px-2.5 py-1 text-xs"
        />
        <input
          type="text"
          aria-label={t("visualStudio.chronicle.anchorEraAria")}
          data-testid="chronicle-anchor-era"
          value={anchorEra}
          onChange={(e) => setAnchorEra(e.target.value)}
          placeholder={t("visualStudio.chronicle.anchorEraPlaceholder")}
          className="w-36 rounded-lg border border-border bg-background px-2.5 py-1 text-xs"
        />
        <button
          type="button"
          data-testid="chronicle-anchor-add"
          onClick={handleAddAnchor}
          className="inline-flex items-center gap-1 rounded-full border border-border bg-card px-3 py-1 font-medium text-foreground hover:bg-accent"
        >
          <Plus className="h-3 w-3" aria-hidden="true" />
          <span>{t("visualStudio.chronicle.addAnchor")}</span>
        </button>
      </div>

      <ChronicleAnchorList
        anchors={draft.anchors}
        onRemove={(ch) => setDraft((p) => removeCalendarAnchor(p, ch))}
      />

      <div className="flex justify-end">
        <button
          type="button"
          data-testid="chronicle-calendar-save"
          disabled={saving || writeDisabled}
          onClick={() => void onSaveCalendar(draft)}
          className="rounded-full bg-primary px-4 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
        >
          {t("visualStudio.chronicle.saveCalendar")}
        </button>
      </div>
    </section>
  )
}

export function ChronicleWorldTrackSection({
  events,
  eraConstraints,
  onOpenWorldLibrary,
}: {
  readonly events: readonly WorldTimelineEvent[]
  readonly eraConstraints?: EraConstraints
  readonly onOpenWorldLibrary: () => void
}) {
  const { t } = useTranslation()
  return (
    <section
      data-testid="chronicle-world-track"
      className="editorial-paper-sheet flex min-w-0 flex-col gap-3 p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
          <Globe2 className="h-4 w-4 text-primary" aria-hidden="true" />
          <span>{t("visualStudio.chronicle.worldTrackTitle")}</span>
          {eraConstraints?.period ? (
            <span className="rounded-full bg-secondary px-2 py-0.5 text-[11px] font-normal text-muted-foreground">
              {eraConstraints.period}
              {eraConstraints.region ? ` · ${eraConstraints.region}` : ""}
            </span>
          ) : null}
        </div>
        <button
          type="button"
          onClick={onOpenWorldLibrary}
          className="inline-flex min-h-6 items-center gap-1 py-1 text-xs font-medium text-primary hover:underline"
        >
          <ExternalLink className="h-3 w-3" aria-hidden="true" />
          <span>{t("visualStudio.chronicle.openWorldLibrary")}</span>
        </button>
      </div>

      {events.length === 0 ? (
        <EditorialEmptyState
          surface="plain"
          className="min-h-[220px] p-4 sm:p-4"
          icon={<Globe2 className="h-5 w-5" />}
          description={t("visualStudio.chronicle.worldTrackEmpty")}
        />
      ) : (
        <div className="subtle-scroll relative overflow-x-auto pb-2">
          <div className="relative flex min-w-max items-stretch gap-3 pt-4">
            <div className="pointer-events-none absolute left-4 right-4 top-2 h-px bg-border" />
            {events.map((ev) => (
              <article
                key={ev.id}
                data-testid={`chronicle-world-event-${ev.id}`}
                className="relative flex w-56 shrink-0 flex-col rounded-xl border border-border/75 bg-background/75 p-3"
              >
                <span
                  aria-hidden="true"
                  className={`absolute -top-3 left-4 h-3 w-3 rounded-full border-2 border-card ${
                    ev.kind === "conflict" ? "bg-destructive" : "bg-primary"
                  }`}
                />
                <span
                  className={`inline-flex w-fit items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium ${
                    ev.kind === "conflict"
                      ? "bg-destructive/10 text-destructive"
                      : "bg-primary/10 text-primary"
                  }`}
                >
                  {ev.kind === "conflict" ? (
                    <Flame className="h-2.5 w-2.5" aria-hidden="true" />
                  ) : (
                    <ScrollText className="h-2.5 w-2.5" aria-hidden="true" />
                  )}
                  <span className="max-w-[9rem] truncate">{ev.era}</span>
                </span>
                <p className="mt-1.5 line-clamp-3 text-xs leading-relaxed text-foreground">
                  {ev.detail}
                </p>
              </article>
            ))}
          </div>
        </div>
      )}
    </section>
  )
}

export function ChronicleEventQuickAddForm({
  saving,
  writeDisabled = false,
  onAddEvent,
}: {
  readonly saving: boolean
  readonly writeDisabled?: boolean
  readonly onAddEvent: (entry: TimelineEntry) => Promise<boolean> | boolean
}) {
  const { t } = useTranslation()
  const [chapter, setChapter] = useState("1")
  const [eventText, setEventText] = useState("")
  const [calendarLabel, setCalendarLabel] = useState("")
  const [importance, setImportance] = useState<TimelineEventImportance>("major")

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    if (saving || writeDisabled) return
    const ch = Math.trunc(Number(chapter))
    if (!Number.isSafeInteger(ch) || ch <= 0 || !eventText.trim()) return
    void Promise.resolve(
      onAddEvent({
        chapterNumber: ch,
        event: eventText.trim(),
        ...(calendarLabel.trim() ? { calendarLabel: calendarLabel.trim() } : {}),
        importance,
      }),
    ).then((ok) => {
      if (ok) {
        setEventText("")
        setCalendarLabel("")
      }
    })
  }

  return (
    <form
      onSubmit={handleSubmit}
      data-testid="chronicle-add-event-form"
      className="flex flex-col gap-2 rounded-xl border border-border/75 bg-background/70 p-2.5 text-xs"
    >
      <div className="flex items-center gap-2">
        <input
          type="number"
          min={1}
          aria-label={t("visualStudio.chronicle.eventChapterAria")}
          data-testid="chronicle-event-chapter"
          value={chapter}
          onChange={(e) => setChapter(e.target.value)}
          className="w-16 shrink-0 rounded-lg border border-border bg-background px-2 py-1 text-xs"
        />
        <input
          type="text"
          required
          aria-label={t("visualStudio.chronicle.eventTextAria")}
          data-testid="chronicle-event-text"
          value={eventText}
          onChange={(e) => setEventText(e.target.value)}
          placeholder={t("visualStudio.chronicle.eventTextPlaceholder")}
          className="min-w-0 flex-1 rounded-lg border border-border bg-background px-2.5 py-1 text-xs"
        />
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <input
          type="text"
          aria-label={t("visualStudio.chronicle.eventDateAria")}
          data-testid="chronicle-event-date"
          value={calendarLabel}
          onChange={(e) => setCalendarLabel(e.target.value)}
          placeholder={t("visualStudio.chronicle.eventDatePlaceholder")}
          className="min-w-[140px] flex-1 rounded-lg border border-border bg-background px-2.5 py-1 text-xs"
        />
        <select
          aria-label={t("visualStudio.chronicle.eventImportanceAria")}
          data-testid="chronicle-event-importance"
          value={importance}
          onChange={(e) => setImportance(e.target.value as TimelineEventImportance)}
          className="shrink-0 rounded-lg border border-border bg-background px-2 py-1 text-xs"
        >
          <option value="minor">{t("visualStudio.chronicle.importance_minor")}</option>
          <option value="major">{t("visualStudio.chronicle.importance_major")}</option>
          <option value="turning_point">{t("visualStudio.chronicle.importance_turning_point")}</option>
        </select>
        <button
          type="submit"
          data-testid="chronicle-event-submit"
          disabled={saving || writeDisabled || !eventText.trim()}
          className="inline-flex shrink-0 items-center gap-1 rounded-full bg-primary px-3 py-1 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
        >
          <Plus className="h-3 w-3" aria-hidden="true" />
          <span>{t("visualStudio.chronicle.addEventAction")}</span>
        </button>
      </div>
    </form>
  )
}

export function ChronicleStoryTrackSection({
  events,
  calendarName,
  saving,
  writeDisabled = false,
  onAddEvent,
  onDeleteEvent,
  onOpenChapter,
}: {
  readonly events: readonly ChronicleStoryEvent[]
  readonly calendarName?: string
  readonly saving: boolean
  readonly writeDisabled?: boolean
  readonly onAddEvent: (entry: TimelineEntry) => Promise<boolean> | boolean
  readonly onDeleteEvent: (chapterNumber: number, event: string) => Promise<boolean> | boolean
  readonly onOpenChapter: (chapterNumber: number) => void
}) {
  const { t } = useTranslation()
  return (
    <section
      data-testid="chronicle-story-track"
      className="editorial-paper-sheet flex min-w-0 flex-col gap-3 p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
          <Sparkles className="h-4 w-4 text-primary" aria-hidden="true" />
          <span>{t("visualStudio.chronicle.storyTrackTitle")}</span>
          {calendarName ? (
            <span className="rounded-full bg-primary/10 px-2 py-0.5 text-[11px] font-medium text-primary">
              {calendarName}
            </span>
          ) : null}
        </div>
      </div>

      <ChronicleEventQuickAddForm saving={saving} writeDisabled={writeDisabled} onAddEvent={onAddEvent} />

      {events.length === 0 ? (
        <EditorialEmptyState
          testId="chronicle-story-empty"
          surface="plain"
          className="min-h-[220px] p-4 sm:p-4"
          icon={<Sparkles className="h-5 w-5" />}
          description={t("visualStudio.chronicle.storyTrackEmpty")}
        />
      ) : (
        <ol className="relative flex flex-col gap-2 pl-5">
          <div className="pointer-events-none absolute bottom-2 left-2 top-2 w-px bg-border" />
          {events.map((item) => (
            <li
              key={item.id}
              data-testid={`chronicle-story-item-${item.chapterNumber}`}
              className="relative flex flex-wrap items-start justify-between gap-2 rounded-xl border border-border/75 bg-background/75 p-3"
            >
              <span
                aria-hidden="true"
                className={`absolute -left-[18px] top-4 h-3 w-3 rounded-full border-2 border-card ${
                  item.importance === "turning_point"
                    ? "bg-destructive"
                    : item.importance === "major"
                      ? "bg-primary"
                      : "bg-muted-foreground/60"
                }`}
              />
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                  <button
                    type="button"
                    data-testid={`chronicle-jump-ch-${item.chapterNumber}`}
                    onClick={() => onOpenChapter(item.chapterNumber)}
                    className="inline-flex items-center gap-1 rounded-md bg-secondary px-2 py-0.5 font-semibold tabular-nums text-primary hover:bg-accent"
                  >
                    <span>{t("visualStudio.chronicle.chapterBadge", { num: item.chapterNumber })}</span>
                    <ExternalLink className="h-3 w-3" aria-hidden="true" />
                  </button>
                  <span
                    className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${IMPORTANCE_BADGE_STYLE[item.importance]}`}
                  >
                    {t(`visualStudio.chronicle.importance_${item.importance}`)}
                  </span>
                  {item.calendar ? (
                    <span className="rounded-full bg-primary/10 px-2 py-0.5 text-[10px] text-primary">
                      {item.calendar.exact
                        ? item.calendar.label
                        : t("visualStudio.chronicle.inheritedCalendar", {
                            chapter: item.calendar.anchorChapter,
                            label: item.calendar.label,
                          })}
                      {item.calendar.era ? ` · ${item.calendar.era}` : ""}
                    </span>
                  ) : null}
                </div>
                <p className="text-xs leading-relaxed text-foreground">{item.event}</p>
              </div>
              <button
                type="button"
                data-testid={`chronicle-delete-${item.chapterNumber}`}
                aria-label={t("visualStudio.chronicle.deleteEventAria")}
                disabled={saving || writeDisabled}
                onClick={() => void onDeleteEvent(item.chapterNumber, item.event)}
                className="shrink-0 rounded-md p-1 text-muted-foreground hover:bg-destructive/10 hover:text-destructive disabled:opacity-50"
              >
                <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </li>
          ))}
        </ol>
      )}
    </section>
  )
}
