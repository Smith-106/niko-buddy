// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * story-chronicle-view.tsx — 「故事年表」双轨纪年与自定义历法工作室。
 *
 * 单写手复用既有真源（零新存储文件）：
 * - 上轨世界纪年：只读读取 `.novel/world-blueprint.json` 与 `.novel/book-rules.json`；
 * - 下轨正文事件与自定义历法：读写 `.novel/timeline.json`（`loadTimeline` / `saveTimelineCalendar` / `upsertTimelineEntry` / `deleteTimelineEntry`）。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { Calendar, Clock, RefreshCw, Search } from "lucide-react"
import { EditorialEmptyState } from "@/components/ui/editorial-empty-state"
import { EditorialStudioBody } from "@/components/ui/editorial-studio-shell"
import { useWikiStore } from "@/stores/wiki-store"
import { logger, toErrorMessage } from "@/lib/utils"
import { loadBookRulesReadOnly, loadWorldBlueprint, type BookRules, type WorldBlueprint } from "@/lib/novel/canon"
import { findChapterFileByNumber } from "@/lib/novel/chapter"
import { deleteTimelineEntry, loadTimeline, saveTimelineCalendar, upsertTimelineEntry, type StoryCalendarConfig, type TimelineEntry, type TimelineFile } from "@/lib/novel/memory"
import { parseWorldTimelineEvents } from "./world-history-timeline"
import {
  buildChronicleKpis,
  buildChronicleStoryEvents,
  collectDistinctEras,
  filterChronicleStoryEvents,
  filterChronicleWorldEvents,
  type ChronicleImportanceFilter,
  type ChronicleTrackFilter,
} from "./story-chronicle-model"
import {
  ChronicleCalendarEditor,
  ChronicleKpiBar,
  ChronicleStoryTrackSection,
  ChronicleWorldTrackSection,
} from "./story-chronicle-panels"

export interface StoryChronicleViewProps {
  readonly timelineLoader?: (projectPath: string) => Promise<TimelineFile>
  readonly calendarSaver?: (projectPath: string, calendar: StoryCalendarConfig | null) => Promise<TimelineFile>
  readonly entryUpserter?: (projectPath: string, entry: TimelineEntry) => Promise<TimelineFile>
  readonly entryDeleter?: (projectPath: string, chapterNumber: number, event: string) => Promise<boolean>
  readonly worldLoader?: (projectPath: string) => Promise<WorldBlueprint | null>
  readonly rulesLoader?: (projectPath: string) => Promise<BookRules | null>
}

const EMPTY_TIMELINE: TimelineFile = { version: 1, entries: [], serial: 0, updatedAt: "" }

interface ChronicleMutationCtx {
  readonly project: ReturnType<typeof useWikiStore.getState>["project"]
  readonly writeDisabled: boolean
  readonly props: StoryChronicleViewProps
  readonly mountedRef: React.RefObject<boolean>
  readonly activeProjectPathRef: React.RefObject<string | null>
  readonly projectEpochRef: React.RefObject<number>
  readonly setTimeline: React.Dispatch<React.SetStateAction<TimelineFile>>
  readonly setShowCalendarEditor: React.Dispatch<React.SetStateAction<boolean>>
  readonly setSaveErrorMsg: React.Dispatch<React.SetStateAction<string | null>>
  readonly bumpDataVersion: () => void
}

function useChronicleMutations(ctx: ChronicleMutationCtx) {
  const [saving, setSaving] = useState(false)
  const {
    project, writeDisabled, props, mountedRef, activeProjectPathRef, projectEpochRef,
    setTimeline, setShowCalendarEditor, setSaveErrorMsg, bumpDataVersion,
  } = ctx

  const handleSaveCalendar = useCallback(
    async (next: StoryCalendarConfig): Promise<boolean> => {
      if (!project || writeDisabled) return false
      const reqPath = project.path
      const reqEpoch = projectEpochRef.current
      setSaving(true)
      setSaveErrorMsg(null)
      try {
        const saver = props.calendarSaver ?? saveTimelineCalendar
        const updated = await saver(reqPath, next)
        if (!mountedRef.current || activeProjectPathRef.current !== reqPath || projectEpochRef.current !== reqEpoch) {
          return false
        }
        setTimeline(updated)
        bumpDataVersion()
        setShowCalendarEditor(false)
        return true
      } catch (err) {
        const msg = toErrorMessage(err)
        logger.warn("StoryChronicleView", "save calendar failed", { error: msg })
        if (mountedRef.current && activeProjectPathRef.current === reqPath && projectEpochRef.current === reqEpoch) {
          setSaveErrorMsg(msg)
        }
        return false
      } finally {
        if (mountedRef.current && projectEpochRef.current === reqEpoch) setSaving(false)
      }
    },
    [activeProjectPathRef, bumpDataVersion, mountedRef, project, projectEpochRef, props.calendarSaver, setSaveErrorMsg, setShowCalendarEditor, setTimeline, writeDisabled],
  )

  const handleAddEvent = useCallback(
    async (entry: TimelineEntry): Promise<boolean> => {
      if (!project || writeDisabled) return false
      const reqPath = project.path
      const reqEpoch = projectEpochRef.current
      setSaving(true)
      setSaveErrorMsg(null)
      try {
        const upserter = props.entryUpserter ?? upsertTimelineEntry
        const updated = await upserter(reqPath, entry)
        if (!mountedRef.current || activeProjectPathRef.current !== reqPath || projectEpochRef.current !== reqEpoch) {
          return false
        }
        setTimeline(updated)
        bumpDataVersion()
        return true
      } catch (err) {
        const msg = toErrorMessage(err)
        logger.warn("StoryChronicleView", "upsert timeline entry failed", { error: msg })
        if (mountedRef.current && activeProjectPathRef.current === reqPath && projectEpochRef.current === reqEpoch) {
          setSaveErrorMsg(msg)
        }
        return false
      } finally {
        if (mountedRef.current && projectEpochRef.current === reqEpoch) setSaving(false)
      }
    },
    [activeProjectPathRef, bumpDataVersion, mountedRef, project, projectEpochRef, props.entryUpserter, setSaveErrorMsg, setTimeline, writeDisabled],
  )

  const handleDeleteEvent = useCallback(
    async (chapterNumber: number, event: string): Promise<boolean> => {
      if (!project || writeDisabled) return false
      const reqPath = project.path
      const reqEpoch = projectEpochRef.current
      setSaving(true)
      setSaveErrorMsg(null)
      try {
        const deleter = props.entryDeleter ?? deleteTimelineEntry
        const removed = await deleter(reqPath, chapterNumber, event)
        if (!mountedRef.current || activeProjectPathRef.current !== reqPath || projectEpochRef.current !== reqEpoch) {
          return false
        }
        if (removed) {
          setTimeline((prev) => ({
            ...prev,
            entries: prev.entries.filter(
              (item) => !(item.chapterNumber === chapterNumber && item.event === event),
            ),
          }))
          bumpDataVersion()
        }
        return removed
      } catch (err) {
        const msg = toErrorMessage(err)
        logger.warn("StoryChronicleView", "delete timeline entry failed", { error: msg })
        if (mountedRef.current && activeProjectPathRef.current === reqPath && projectEpochRef.current === reqEpoch) {
          setSaveErrorMsg(msg)
        }
        return false
      } finally {
        if (mountedRef.current && projectEpochRef.current === reqEpoch) setSaving(false)
      }
    },
    [activeProjectPathRef, bumpDataVersion, mountedRef, project, projectEpochRef, props.entryDeleter, setSaveErrorMsg, setTimeline, writeDisabled],
  )

  return { saving, handleSaveCalendar, handleAddEvent, handleDeleteEvent }
}

function useChronicleDataLoader(
  projectPath: string | null,
  dataVersion: number,
  reloadNonce: number,
  props: StoryChronicleViewProps,
  onProjectReset: () => void,
) {
  const [timeline, setTimeline] = useState<TimelineFile>(EMPTY_TIMELINE)
  const [blueprint, setBlueprint] = useState<WorldBlueprint | null>(null)
  const [bookRules, setBookRules] = useState<BookRules | null>(null)
  const [loading, setLoading] = useState(false)
  const [loadErrorMsg, setLoadErrorMsg] = useState<string | null>(null)

  const mountedRef = useRef(true)
  const activeProjectPathRef = useRef<string | null>(projectPath)
  const lastProjectPathRef = useRef<string | null>(projectPath)
  const projectEpochRef = useRef(0)
  const loadSeqRef = useRef(0)
  const onResetRef = useRef(onProjectReset)
  onResetRef.current = onProjectReset

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    const projectChanged = lastProjectPathRef.current !== projectPath
    activeProjectPathRef.current = projectPath
    loadSeqRef.current += 1
    const reqSeq = loadSeqRef.current

    if (projectChanged) {
      lastProjectPathRef.current = projectPath
      projectEpochRef.current += 1
      setTimeline(EMPTY_TIMELINE)
      setBlueprint(null)
      setBookRules(null)
      setLoadErrorMsg(null)
      onResetRef.current()
    }
    if (!projectPath) {
      setLoading(false)
      return
    }
    let cancelled = false
    setLoading(true)
    setLoadErrorMsg(null)
    const loadTl = props.timelineLoader ?? loadTimeline
    const loadWorld = props.worldLoader ?? loadWorldBlueprint
    const loadRules =
      props.rulesLoader ??
      (async (p: string) => {
        const res = await loadBookRulesReadOnly(p)
        return res.loaded ? res.rules : null
      })

    void Promise.allSettled([loadTl(projectPath), loadWorld(projectPath), loadRules(projectPath)])
      .then(([tlRes, wRes, rRes]) => {
        if (cancelled || !mountedRef.current || loadSeqRef.current !== reqSeq || activeProjectPathRef.current !== projectPath) return
        if (tlRes.status === "fulfilled") {
          setTimeline(tlRes.value)
        } else {
          const msg = toErrorMessage(tlRes.reason)
          logger.warn("StoryChronicleView", "load timeline failed", { error: msg })
          setLoadErrorMsg(msg)
        }
        if (wRes.status === "fulfilled") setBlueprint(wRes.value)
        if (rRes.status === "fulfilled") setBookRules(rRes.value)
      })
      .finally(() => {
        if (!cancelled && mountedRef.current && loadSeqRef.current === reqSeq) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [dataVersion, projectPath, props.rulesLoader, props.timelineLoader, props.worldLoader, reloadNonce])

  return {
    timeline, setTimeline, blueprint, bookRules, loading, loadErrorMsg,
    mountedRef, activeProjectPathRef, projectEpochRef,
  }
}

function useChronicleController(props: StoryChronicleViewProps) {
  const project = useWikiStore((s) => s.project)
  const dataVersion = useWikiStore((s) => s.dataVersion)
  const bumpDataVersion = useWikiStore((s) => s.bumpDataVersion)
  const setSelectedFile = useWikiStore((s) => s.setSelectedFile)
  const setActiveView = useWikiStore((s) => s.setActiveView)

  const [saveErrorMsg, setSaveErrorMsg] = useState<string | null>(null)
  const [missingChapterNum, setMissingChapterNum] = useState<number | null>(null)
  const [trackFilter, setTrackFilter] = useState<ChronicleTrackFilter>("dual")
  const [importance, setImportance] = useState<ChronicleImportanceFilter>("all")
  const [search, setSearch] = useState("")
  const [eraFilter, setEraFilter] = useState("")
  const [rangeFrom, setRangeFrom] = useState("")
  const [rangeTo, setRangeTo] = useState("")
  const [showCalendarEditor, setShowCalendarEditor] = useState(false)
  const [reloadNonce, setReloadNonce] = useState(0)

  const {
    timeline, setTimeline, blueprint, bookRules, loading, loadErrorMsg,
    mountedRef, activeProjectPathRef, projectEpochRef,
  } = useChronicleDataLoader(project?.path ?? null, dataVersion, reloadNonce, props, () => {
    setSearch("")
    setEraFilter("")
    setRangeFrom("")
    setRangeTo("")
    setImportance("all")
    setShowCalendarEditor(false)
    setSaveErrorMsg(null)
    setMissingChapterNum(null)
  })

  const mutations = useChronicleMutations({
    project, writeDisabled: Boolean(loadErrorMsg), props,
    mountedRef, activeProjectPathRef, projectEpochRef,
    setTimeline, setShowCalendarEditor, setSaveErrorMsg, bumpDataVersion,
  })
  const worldEvents = useMemo(() => (blueprint ? parseWorldTimelineEvents(blueprint) : []), [blueprint])
  const storyEvents = useMemo(
    () => buildChronicleStoryEvents(timeline.entries, timeline.calendar),
    [timeline.calendar, timeline.entries],
  )
  const eras = useMemo(
    () => collectDistinctEras(worldEvents, storyEvents, timeline.calendar),
    [storyEvents, timeline.calendar, worldEvents],
  )
  const filteredWorld = useMemo(
    () => filterChronicleWorldEvents(worldEvents, search, eraFilter),
    [eraFilter, search, worldEvents],
  )
  const filteredStory = useMemo(
    () => filterChronicleStoryEvents(storyEvents, { search, importance, rangeFrom, rangeTo, era: eraFilter }),
    [eraFilter, importance, rangeFrom, rangeTo, search, storyEvents],
  )
  const kpis = useMemo(
    () => buildChronicleKpis(worldEvents, storyEvents, timeline.calendar),
    [storyEvents, timeline.calendar, worldEvents],
  )
  const handleOpenChapter = useCallback(
    async (chapterNumber: number) => {
      if (!project) return
      const reqPath = project.path
      const reqEpoch = projectEpochRef.current
      setMissingChapterNum(null)
      try {
        const path = await findChapterFileByNumber(reqPath, chapterNumber)
        if (!mountedRef.current || activeProjectPathRef.current !== reqPath || projectEpochRef.current !== reqEpoch) return
        if (path) {
          setSelectedFile(path)
          setActiveView("wiki")
        } else {
          setMissingChapterNum(chapterNumber)
        }
      } catch (err: unknown) {
        logger.warn("StoryChronicleView", "open chapter failed", { chapterNumber, error: toErrorMessage(err) })
        if (mountedRef.current && activeProjectPathRef.current === reqPath) {
          setMissingChapterNum(chapterNumber)
        }
      }
    },
    [activeProjectPathRef, mountedRef, project, projectEpochRef, setActiveView, setSelectedFile],
  )

  return {
    project, timeline, bookRules, loading, loadErrorMsg, saveErrorMsg, missingChapterNum, ...mutations,
    trackFilter, setTrackFilter, importance, setImportance, search, setSearch,
    eraFilter, setEraFilter, rangeFrom, setRangeFrom, rangeTo, setRangeTo,
    showCalendarEditor, setShowCalendarEditor, eras, filteredWorld, filteredStory, kpis,
    setActiveView, reload: () => setReloadNonce((n) => n + 1), handleOpenChapter,
  }
}

function ChronicleFilterToolbar({
  trackFilter,
  importance,
  search,
  eraFilter,
  eras,
  rangeFrom,
  rangeTo,
  onTrackFilterChange,
  onImportanceChange,
  onSearchChange,
  onEraChange,
  onRangeFromChange,
  onRangeToChange,
}: {
  readonly trackFilter: ChronicleTrackFilter
  readonly importance: ChronicleImportanceFilter
  readonly search: string
  readonly eraFilter: string
  readonly eras: readonly string[]
  readonly rangeFrom: string
  readonly rangeTo: string
  readonly onTrackFilterChange: (v: ChronicleTrackFilter) => void
  readonly onImportanceChange: (v: ChronicleImportanceFilter) => void
  readonly onSearchChange: (v: string) => void
  readonly onEraChange: (v: string) => void
  readonly onRangeFromChange: (v: string) => void
  readonly onRangeToChange: (v: string) => void
}) {
  const { t } = useTranslation()
  const trackModes: readonly ChronicleTrackFilter[] = ["dual", "world", "story"]

  return (
    <div className="editorial-paper-sheet flex flex-wrap items-center justify-between gap-2.5 p-3 text-xs">
      <div className="inline-flex rounded-full border border-border/80 bg-secondary/60 p-0.5">
        {trackModes.map((mode) => (
          <button
            key={mode}
            type="button"
            data-testid={`chronicle-track-${mode}`}
            onClick={() => onTrackFilterChange(mode)}
            className={`rounded-full px-3 py-1 font-medium transition-colors ${
              trackFilter === mode
                ? "bg-primary text-primary-foreground"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            {t(`visualStudio.chronicle.track_${mode}`)}
          </button>
        ))}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
          <input
            type="text"
            aria-label={t("visualStudio.chronicle.searchAria")}
            data-testid="chronicle-search"
            value={search}
            onChange={(e) => onSearchChange(e.target.value)}
            placeholder={t("visualStudio.chronicle.searchPlaceholder")}
            className="rounded-full border border-border bg-background py-1 pl-8 pr-3 text-xs"
          />
        </div>
        <select
          aria-label={t("visualStudio.chronicle.importanceFilterAria")}
          data-testid="chronicle-importance-filter"
          value={importance}
          onChange={(e) => onImportanceChange(e.target.value as ChronicleImportanceFilter)}
          className="rounded-full border border-border bg-background px-2.5 py-1 text-xs"
        >
          <option value="all">{t("visualStudio.chronicle.filterAllLevels")}</option>
          <option value="major_plus">{t("visualStudio.chronicle.filterMajorPlus")}</option>
          <option value="turning_point">{t("visualStudio.chronicle.importance_turning_point")}</option>
        </select>
        {eras.length > 0 ? (
          <select
            aria-label={t("visualStudio.chronicle.eraFilterAria")}
            data-testid="chronicle-era-filter"
            value={eraFilter}
            onChange={(e) => onEraChange(e.target.value)}
            className="rounded-full border border-border bg-background px-2.5 py-1 text-xs"
          >
            <option value="">{t("visualStudio.chronicle.filterAllEras")}</option>
            {eras.map((era) => (
              <option key={era} value={era}>
                {era}
              </option>
            ))}
          </select>
        ) : null}
        <div className="flex items-center gap-1 text-muted-foreground">
          <input
            type="number"
            min={1}
            aria-label={t("visualStudio.chronicle.rangeFromAria")}
            data-testid="chronicle-range-from"
            value={rangeFrom}
            onChange={(e) => onRangeFromChange(e.target.value)}
            placeholder="1"
            className="min-h-6 w-14 rounded-md border border-border bg-background px-1.5 py-1 text-xs text-foreground"
          />
          <span>-</span>
          <input
            type="number"
            min={1}
            aria-label={t("visualStudio.chronicle.rangeToAria")}
            data-testid="chronicle-range-to"
            value={rangeTo}
            onChange={(e) => onRangeToChange(e.target.value)}
            placeholder="∞"
            className="min-h-6 w-14 rounded-md border border-border bg-background px-1.5 py-1 text-xs text-foreground"
          />
        </div>
      </div>
    </div>
  )
}

export function StoryChronicleView(props: StoryChronicleViewProps = {}) {
  const { t } = useTranslation()
  const ctrl = useChronicleController(props)

  if (!ctrl.project) {
    return (
      <EditorialEmptyState
        testId="chronicle-no-project"
        className="editorial-studio-canvas h-full"
        icon={<Clock className="h-5 w-5" />}
        title={t("visualStudio.chronicle.noProject")}
        description={t("visualStudio.chronicle.noProjectHint")}
      />
    )
  }

  return (
    <div
      data-testid="story-chronicle-view"
      className="editorial-studio-canvas flex h-full min-h-0 flex-col overflow-hidden"
    >
      <header className="flex shrink-0 items-center justify-between gap-3 border-b border-border/75 bg-card/90 px-4 py-3 sm:px-6">
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <Clock className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
          <div className="min-w-0">
            <h1 className="truncate text-sm font-semibold tracking-tight text-foreground">
              {t("visualStudio.chronicle.title")}
            </h1>
            <p className="truncate text-xs text-muted-foreground">
              {t("visualStudio.chronicle.subtitle")}
            </p>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <button
            type="button"
            data-testid="chronicle-calendar-toggle"
            onClick={() => ctrl.setShowCalendarEditor((v) => !v)}
            className="inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-3 py-1 text-xs font-medium text-foreground hover:bg-accent"
          >
            <Calendar className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
            <span>{t("visualStudio.chronicle.configureCalendar")}</span>
          </button>
          <button
            type="button"
            data-testid="chronicle-refresh"
            onClick={ctrl.reload}
            disabled={ctrl.loading}
            className="inline-flex items-center gap-1 rounded-full border border-border bg-card px-3 py-1 text-xs font-medium text-foreground hover:bg-accent"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${ctrl.loading ? "animate-spin" : ""}`} aria-hidden="true" />
            <span>{t("visualStudio.chronicle.refresh")}</span>
          </button>
        </div>
      </header>

      <EditorialStudioBody>
        {ctrl.loadErrorMsg || ctrl.saveErrorMsg ? (
          <div
            role="alert"
            data-testid="chronicle-error-alert"
            className="rounded-xl border border-destructive/40 bg-destructive/10 px-3.5 py-2.5 text-xs text-destructive"
          >
            {ctrl.loadErrorMsg
              ? t("visualStudio.chronicle.loadError", { error: ctrl.loadErrorMsg })
              : t("visualStudio.chronicle.saveError", { error: ctrl.saveErrorMsg ?? "" })}
          </div>
        ) : null}
        {ctrl.missingChapterNum !== null ? (
          <div
            role="status"
            data-testid="chronicle-status-notice"
            className="rounded-xl border border-warning/45 bg-warning/15 px-3.5 py-2 text-xs text-warning-foreground"
          >
            {t("visualStudio.chronicle.chapterFileNotFound", { num: ctrl.missingChapterNum })}
          </div>
        ) : null}
        <ChronicleKpiBar kpis={ctrl.kpis} />

        {ctrl.showCalendarEditor ? (
          <ChronicleCalendarEditor
            key={`${ctrl.project.path}:${ctrl.timeline.serial}`}
            calendar={ctrl.timeline.calendar}
            saving={ctrl.saving}
            writeDisabled={Boolean(ctrl.loadErrorMsg)}
            onSaveCalendar={(next) => ctrl.handleSaveCalendar(next)}
            onClose={() => ctrl.setShowCalendarEditor(false)}
          />
        ) : null}

        <ChronicleFilterToolbar
          trackFilter={ctrl.trackFilter}
          importance={ctrl.importance}
          search={ctrl.search}
          eraFilter={ctrl.eraFilter}
          eras={ctrl.eras}
          rangeFrom={ctrl.rangeFrom}
          rangeTo={ctrl.rangeTo}
          onTrackFilterChange={ctrl.setTrackFilter}
          onImportanceChange={ctrl.setImportance}
          onSearchChange={ctrl.setSearch}
          onEraChange={ctrl.setEraFilter}
          onRangeFromChange={ctrl.setRangeFrom}
          onRangeToChange={ctrl.setRangeTo}
        />

        <div
          className={
            ctrl.trackFilter === "dual"
              ? "grid flex-1 grid-cols-1 items-start gap-4 @[1120px]/studio:grid-cols-2"
              : "flex flex-1 flex-col gap-4"
          }
        >
          {ctrl.trackFilter !== "story" ? (
            <ChronicleWorldTrackSection
              events={ctrl.filteredWorld}
              eraConstraints={ctrl.bookRules?.eraConstraints}
              onOpenWorldLibrary={() => ctrl.setActiveView("worldLibrary")}
            />
          ) : null}

          {ctrl.trackFilter !== "world" ? (
            <ChronicleStoryTrackSection
              events={ctrl.filteredStory}
              calendarName={ctrl.timeline.calendar?.calendarName}
              saving={ctrl.saving}
              writeDisabled={Boolean(ctrl.loadErrorMsg)}
              onAddEvent={(entry) => ctrl.handleAddEvent(entry)}
              onDeleteEvent={(ch, ev) => ctrl.handleDeleteEvent(ch, ev)}
              onOpenChapter={(ch) => void ctrl.handleOpenChapter(ch)}
            />
          ) : null}
        </div>
      </EditorialStudioBody>
    </div>
  )
}
