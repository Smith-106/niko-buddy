// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * storyline-studio-view.tsx — 「故事线」多线泳道与阶段看板工作室。
 *
 * 严格遵循 QMAI 单写手与零第二真源约束：
 * - 主线/卷弧：从 `.novel/outline-model.json` 只读派生；
 * - 支线故事线：单写手复用 `.novel/subplot-board.json`（`loadSubplotBoard` / `saveSubplotBoard`）；
 * - 伏笔与章节水位线：只读关联 `foreshadowing-tracker.json` 与 `listSnapshots`。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { AlertTriangle, GitBranch, Columns3, Plus, RefreshCw, Search } from "lucide-react"
import { EditorialEmptyState } from "@/components/ui/editorial-empty-state"
import { EditorialStudioBody } from "@/components/ui/editorial-studio-shell"
import { useWikiStore } from "@/stores/wiki-store"
import { logger, todayStamp, toErrorMessage } from "@/lib/utils"
import { createEmptySubplotBoardStore, loadSubplotBoard, saveSubplotBoard, type SubplotBoardStore, type SubplotStatus } from "@/lib/novel/canon"
import { findChapterFileByNumber, listSnapshots } from "@/lib/novel/chapter"
import { loadOutlineModel, type OutlineModel } from "@/lib/novel/director"
import { loadForeshadowingTracker, type Foreshadowing } from "@/lib/novel/memory"
import {
  appendSubplotProgressInStore,
  buildStorylineKpis,
  deleteSubplotFromStore,
  deriveMainArcTracks,
  deriveSubplotTracks,
  filterStorylineTracks,
  updateSubplotStatusInStore,
  upsertSubplotInStore,
  type StorylineKindFilter,
  type StorylineViewMode,
  type SubplotEditorPayload,
} from "./storyline-studio-model"
import {
  StorylineInspectorDrawer,
  StorylineKpiBar,
  StorylineStageBoard,
  StorylineSwimlaneBoard,
} from "./storyline-studio-panels"
import { BookPeakMapChart } from "./book-peak-map-chart"

export interface StorylineStudioViewProps {
  readonly subplotLoader?: (projectPath: string) => Promise<SubplotBoardStore>
  readonly subplotSaver?: (projectPath: string, store: SubplotBoardStore) => Promise<void>
  readonly outlineLoader?: (projectPath: string) => Promise<OutlineModel | null>
  readonly foreshadowLoader?: (projectPath: string) => Promise<Foreshadowing[]>
  readonly snapshotLoader?: (projectPath: string) => Promise<number[]>
}

interface StorylineMutationCtx {
  readonly project: ReturnType<typeof useWikiStore.getState>["project"]
  readonly store: SubplotBoardStore
  readonly watermark: number
  readonly writeDisabled: boolean
  readonly subplotSaver: StorylineStudioViewProps["subplotSaver"]
  readonly mountedRef: React.RefObject<boolean>
  readonly activeProjectPathRef: React.RefObject<string | null>
  readonly projectEpochRef: React.RefObject<number>
  readonly setStore: React.Dispatch<React.SetStateAction<SubplotBoardStore>>
  readonly setCreatingNew: React.Dispatch<React.SetStateAction<boolean>>
  readonly setSelectedId: React.Dispatch<React.SetStateAction<string | null>>
  readonly setSaveErrorMsg: React.Dispatch<React.SetStateAction<string | null>>
  readonly bumpDataVersion: () => void
}

function useStorylineMutations(ctx: StorylineMutationCtx) {
  const [saving, setSaving] = useState(false)
  const {
    project, store, watermark, writeDisabled, subplotSaver,
    mountedRef, activeProjectPathRef, projectEpochRef,
    setStore, setCreatingNew, setSelectedId, setSaveErrorMsg, bumpDataVersion,
  } = ctx

  const persistStore = useCallback(
    async (nextStore: SubplotBoardStore): Promise<boolean> => {
      if (!project || writeDisabled) return false
      const reqPath = project.path
      const reqEpoch = projectEpochRef.current
      setSaving(true)
      setSaveErrorMsg(null)
      try {
        const saver = subplotSaver ?? saveSubplotBoard
        await saver(reqPath, nextStore)
        if (!mountedRef.current || activeProjectPathRef.current !== reqPath || projectEpochRef.current !== reqEpoch) {
          return false
        }
        setStore(nextStore)
        bumpDataVersion()
        return true
      } catch (err) {
        const msg = toErrorMessage(err)
        logger.warn("StorylineStudioView", "save subplot board failed", { error: msg })
        if (mountedRef.current && activeProjectPathRef.current === reqPath && projectEpochRef.current === reqEpoch) {
          setSaveErrorMsg(msg)
        }
        return false
      } finally {
        if (mountedRef.current && projectEpochRef.current === reqEpoch) setSaving(false)
      }
    },
    [activeProjectPathRef, bumpDataVersion, mountedRef, project, projectEpochRef, setSaveErrorMsg, setStore, subplotSaver, writeDisabled],
  )

  const handleSaveSubplot = useCallback(
    async (payload: SubplotEditorPayload): Promise<boolean> => {
      const { nextStore, savedId } = upsertSubplotInStore(store, payload, todayStamp())
      const ok = await persistStore(nextStore)
      if (ok) {
        setCreatingNew(false)
        setSelectedId(savedId)
      }
      return ok
    },
    [persistStore, setCreatingNew, setSelectedId, store],
  )

  const handleAppendProgress = useCallback(
    async (id: string, text: string, chapter?: number): Promise<boolean> => {
      const nextStore = appendSubplotProgressInStore(store, id, text, chapter, todayStamp())
      if (nextStore === store) return false
      return persistStore(nextStore)
    },
    [persistStore, store],
  )

  const handleQuickStatus = useCallback(
    async (id: string, status: SubplotStatus): Promise<boolean> => {
      const nextStore = updateSubplotStatusInStore(store, id, status, watermark || 1, todayStamp())
      return persistStore(nextStore)
    },
    [persistStore, store, watermark],
  )

  const handleDeleteSubplot = useCallback(
    async (id: string): Promise<boolean> => {
      const nextStore = deleteSubplotFromStore(store, id, todayStamp())
      const ok = await persistStore(nextStore)
      if (ok) setSelectedId(null)
      return ok
    },
    [persistStore, setSelectedId, store],
  )

  return {
    saving,
    handleSaveSubplot,
    handleAppendProgress,
    handleQuickStatus,
    handleDeleteSubplot,
  }
}

function useStorylineController(props: StorylineStudioViewProps) {
  const project = useWikiStore((s) => s.project)
  const dataVersion = useWikiStore((s) => s.dataVersion)
  const bumpDataVersion = useWikiStore((s) => s.bumpDataVersion)
  const setSelectedFile = useWikiStore((s) => s.setSelectedFile)
  const setActiveView = useWikiStore((s) => s.setActiveView)

  const [store, setStore] = useState<SubplotBoardStore>(() => createEmptySubplotBoardStore())
  const [outline, setOutline] = useState<OutlineModel | null>(null)
  const [foreshadows, setForeshadows] = useState<Foreshadowing[]>([])
  const [watermark, setWatermark] = useState(0)
  const [loading, setLoading] = useState(false)
  const [loadErrorMsg, setLoadErrorMsg] = useState<string | null>(null)
  const [saveErrorMsg, setSaveErrorMsg] = useState<string | null>(null)
  const [missingChapterNum, setMissingChapterNum] = useState<number | null>(null)
  const [viewMode, setViewMode] = useState<StorylineViewMode>("swimlane")
  const [search, setSearch] = useState("")
  const [kindFilter, setKindFilter] = useState<StorylineKindFilter>("all")
  const [onlyAlerts, setOnlyAlerts] = useState(false)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [creatingNew, setCreatingNew] = useState(false)
  const [reloadNonce, setReloadNonce] = useState(0)

  const mountedRef = useRef(true)
  const activeProjectPathRef = useRef<string | null>(project?.path ?? null)
  const lastProjectPathRef = useRef<string | null>(project?.path ?? null)
  const projectEpochRef = useRef(0)
  const loadSeqRef = useRef(0)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    const nextPath = project?.path ?? null
    const projectChanged = lastProjectPathRef.current !== nextPath
    activeProjectPathRef.current = nextPath
    loadSeqRef.current += 1
    const reqSeq = loadSeqRef.current

    if (projectChanged) {
      lastProjectPathRef.current = nextPath
      projectEpochRef.current += 1
      setStore(createEmptySubplotBoardStore())
      setOutline(null)
      setForeshadows([])
      setWatermark(0)
      setSelectedId(null)
      setCreatingNew(false)
      setLoadErrorMsg(null)
      setSaveErrorMsg(null)
      setMissingChapterNum(null)
    }
    if (!nextPath) {
      setLoading(false)
      return
    }
    let cancelled = false
    setLoading(true)
    setLoadErrorMsg(null)
    const loadSub = props.subplotLoader ?? loadSubplotBoard
    const loadOut = props.outlineLoader ?? (async (p: string) => (await loadOutlineModel(p)).model)
    const loadFs = props.foreshadowLoader ?? (async (p: string) => (await loadForeshadowingTracker(p)).items)
    const loadSnaps = props.snapshotLoader ?? listSnapshots

    void Promise.allSettled([loadSub(nextPath), loadOut(nextPath), loadFs(nextPath), loadSnaps(nextPath)])
      .then(([subRes, outRes, fsRes, snapRes]) => {
        if (cancelled || !mountedRef.current || loadSeqRef.current !== reqSeq || activeProjectPathRef.current !== nextPath) return
        if (subRes.status === "fulfilled") {
          setStore(subRes.value)
        } else {
          const msg = toErrorMessage(subRes.reason)
          logger.warn("StorylineStudioView", "load subplot board failed", { error: msg })
          setLoadErrorMsg(msg)
        }
        if (outRes.status === "fulfilled") setOutline(outRes.value)
        if (fsRes.status === "fulfilled") setForeshadows(fsRes.value)
        if (snapRes.status === "fulfilled") {
          setWatermark(snapRes.value.reduce((acc, n) => (n > acc ? n : acc), 0))
        }
      })
      .finally(() => {
        if (!cancelled && mountedRef.current && loadSeqRef.current === reqSeq) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [dataVersion, project?.path, props.foreshadowLoader, props.outlineLoader, props.snapshotLoader, props.subplotLoader, reloadNonce])

  const allTracks = useMemo(
    () => [...deriveMainArcTracks(outline, foreshadows, watermark), ...deriveSubplotTracks(store, foreshadows, watermark)],
    [foreshadows, outline, store, watermark],
  )
  const filteredTracks = useMemo(
    () => filterStorylineTracks(allTracks, { search, kindFilter, statusFilter: "all", characterFilter: "", onlyAlerts }),
    [allTracks, kindFilter, onlyAlerts, search],
  )
  const kpis = useMemo(() => buildStorylineKpis(allTracks), [allTracks])
  const selectedTrack = useMemo(() => allTracks.find((t) => t.id === selectedId) ?? null, [allTracks, selectedId])
  const mutations = useStorylineMutations({
    project, store, watermark, writeDisabled: Boolean(loadErrorMsg),
    subplotSaver: props.subplotSaver, mountedRef, activeProjectPathRef, projectEpochRef,
    setStore, setCreatingNew, setSelectedId, setSaveErrorMsg, bumpDataVersion,
  })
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
        logger.warn("StorylineStudioView", "open chapter failed", { chapterNumber, error: toErrorMessage(err) })
        if (mountedRef.current && activeProjectPathRef.current === reqPath) {
          setMissingChapterNum(chapterNumber)
        }
      }
    },
    [project, setActiveView, setSelectedFile],
  )

  return {
    project, outline, loading, loadErrorMsg, saveErrorMsg, missingChapterNum, ...mutations,
    watermark, viewMode, setViewMode, search, setSearch, kindFilter, setKindFilter,
    onlyAlerts, setOnlyAlerts, selectedId, setSelectedId, creatingNew, setCreatingNew,
    filteredTracks, kpis, selectedTrack, reload: () => setReloadNonce((n) => n + 1), handleOpenChapter,
  }
}

function StorylineFilterToolbar({
  viewMode,
  search,
  kindFilter,
  onlyAlerts,
  onViewModeChange,
  onSearchChange,
  onKindFilterChange,
  onToggleAlerts,
}: {
  readonly viewMode: StorylineViewMode
  readonly search: string
  readonly kindFilter: StorylineKindFilter
  readonly onlyAlerts: boolean
  readonly onViewModeChange: (m: StorylineViewMode) => void
  readonly onSearchChange: (q: string) => void
  readonly onKindFilterChange: (k: StorylineKindFilter) => void
  readonly onToggleAlerts: () => void
}) {
  const { t } = useTranslation()
  return (
    <div className="editorial-paper-sheet flex flex-wrap items-center justify-between gap-2.5 p-3">
      <div className="inline-flex rounded-full border border-border/80 bg-secondary/60 p-0.5 text-xs">
        <button
          type="button"
          data-testid="storyline-mode-swimlane"
          onClick={() => onViewModeChange("swimlane")}
          className={`inline-flex items-center gap-1 rounded-full px-3 py-1 font-medium ${
            viewMode === "swimlane"
              ? "bg-primary text-primary-foreground"
              : "text-muted-foreground hover:text-foreground"
          }`}
        >
          <GitBranch className="h-3.5 w-3.5" aria-hidden="true" />
          <span>{t("visualStudio.storyline.modeSwimlane")}</span>
        </button>
        <button
          type="button"
          data-testid="storyline-mode-board"
          onClick={() => onViewModeChange("board")}
          className={`inline-flex items-center gap-1 rounded-full px-3 py-1 font-medium ${
            viewMode === "board"
              ? "bg-primary text-primary-foreground"
              : "text-muted-foreground hover:text-foreground"
          }`}
        >
          <Columns3 className="h-3.5 w-3.5" aria-hidden="true" />
          <span>{t("visualStudio.storyline.modeBoard")}</span>
        </button>
      </div>

      <div className="flex flex-wrap items-center gap-2 text-xs">
        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
          <input
            type="text"
            aria-label={t("visualStudio.storyline.searchAria")}
            data-testid="storyline-search"
            value={search}
            onChange={(e) => onSearchChange(e.target.value)}
            placeholder={t("visualStudio.storyline.searchPlaceholder")}
            className="rounded-full border border-border bg-background py-1 pl-8 pr-3 text-xs"
          />
        </div>
        <select
          aria-label={t("visualStudio.storyline.kindFilterAria")}
          data-testid="storyline-kind-filter"
          value={kindFilter}
          onChange={(e) => onKindFilterChange(e.target.value as StorylineKindFilter)}
          className="rounded-full border border-border bg-background px-2.5 py-1 text-xs"
        >
          <option value="all">{t("visualStudio.storyline.filterAllKinds")}</option>
          <option value="main_arc">{t("visualStudio.storyline.kindMainArc")}</option>
          <option value="subplot">{t("visualStudio.storyline.kindSubplot")}</option>
        </select>
        <button
          type="button"
          aria-pressed={onlyAlerts}
          data-testid="storyline-alert-toggle"
          onClick={onToggleAlerts}
          className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-xs font-medium ${
            onlyAlerts
              ? "border-destructive bg-destructive/10 text-destructive"
              : "border-border bg-background text-muted-foreground hover:text-foreground"
          }`}
        >
          <AlertTriangle className="h-3 w-3" aria-hidden="true" />
          <span>{t("visualStudio.storyline.onlyAlerts")}</span>
        </button>
      </div>
    </div>
  )
}

function StorylineStudioHeader({
  loading,
  writeDisabled,
  onCreateNew,
  onReload,
}: {
  readonly loading: boolean
  readonly writeDisabled: boolean
  readonly onCreateNew: () => void
  readonly onReload: () => void
}) {
  const { t } = useTranslation()
  return (
    <header className="flex shrink-0 items-center justify-between gap-3 border-b border-border/75 bg-card/90 px-4 py-3 sm:px-6">
      <div className="flex min-w-0 flex-1 items-center gap-2.5">
        <GitBranch className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
        <div className="min-w-0">
          <h1 className="truncate text-sm font-semibold tracking-tight text-foreground">
            {t("visualStudio.storyline.title")}
          </h1>
          <p className="truncate text-xs text-muted-foreground">
            {t("visualStudio.storyline.subtitle")}
          </p>
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <button
          type="button"
          data-testid="storyline-new-btn"
          disabled={writeDisabled}
          onClick={onCreateNew}
          className="inline-flex items-center gap-1.5 rounded-full bg-primary px-3 py-1 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
        >
          <Plus className="h-3.5 w-3.5" aria-hidden="true" />
          <span>{t("visualStudio.storyline.newSubplot")}</span>
        </button>
        <button
          type="button"
          data-testid="storyline-refresh-btn"
          onClick={onReload}
          disabled={loading}
          className="inline-flex items-center gap-1 rounded-full border border-border bg-card px-3 py-1 text-xs font-medium text-foreground hover:bg-accent"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} aria-hidden="true" />
          <span>{t("visualStudio.storyline.refresh")}</span>
        </button>
      </div>
    </header>
  )
}

export function StorylineStudioView(props: StorylineStudioViewProps = {}) {
  const { t } = useTranslation()
  const ctrl = useStorylineController(props)

  if (!ctrl.project) {
    return (
      <EditorialEmptyState
        testId="storyline-no-project"
        className="editorial-studio-canvas h-full"
        icon={<GitBranch className="h-5 w-5" />}
        title={t("visualStudio.storyline.noProject")}
        description={t("visualStudio.storyline.noProjectHint")}
      />
    )
  }

  const showInspector = ctrl.creatingNew || ctrl.selectedTrack !== null

  return (
    <div
      data-testid="storyline-studio-view"
      className="editorial-studio-canvas flex h-full min-h-0 flex-col overflow-hidden"
    >
      <StorylineStudioHeader
        loading={ctrl.loading}
        writeDisabled={Boolean(ctrl.loadErrorMsg)}
        onCreateNew={() => {
          ctrl.setSelectedId(null)
          ctrl.setCreatingNew(true)
        }}
        onReload={ctrl.reload}
      />

      <EditorialStudioBody>
        {ctrl.loadErrorMsg || ctrl.saveErrorMsg ? (
          <div
            role="alert"
            data-testid="storyline-error-alert"
            className="rounded-xl border border-destructive/40 bg-destructive/10 px-3.5 py-2.5 text-xs text-destructive"
          >
            {ctrl.loadErrorMsg
              ? t("visualStudio.storyline.loadError", { error: ctrl.loadErrorMsg })
              : t("visualStudio.storyline.saveError", { error: ctrl.saveErrorMsg ?? "" })}
          </div>
        ) : null}
        {ctrl.missingChapterNum !== null ? (
          <div
            role="status"
            data-testid="storyline-status-notice"
            className="rounded-xl border border-warning/45 bg-warning/15 px-3.5 py-2 text-xs text-warning-foreground"
          >
            {t("visualStudio.storyline.chapterFileNotFound", { num: ctrl.missingChapterNum })}
          </div>
        ) : null}
        <StorylineKpiBar kpis={ctrl.kpis} />
        <BookPeakMapChart outline={ctrl.outline} />
        <StorylineFilterToolbar
          viewMode={ctrl.viewMode}
          search={ctrl.search}
          kindFilter={ctrl.kindFilter}
          onlyAlerts={ctrl.onlyAlerts}
          onViewModeChange={ctrl.setViewMode}
          onSearchChange={ctrl.setSearch}
          onKindFilterChange={ctrl.setKindFilter}
          onToggleAlerts={() => ctrl.setOnlyAlerts((v) => !v)}
        />

        <div
          className={`grid flex-1 grid-cols-1 items-start gap-4 ${
            showInspector
              ? "@[1024px]/studio:grid-cols-[minmax(0,1fr)_340px] @[1440px]/studio:grid-cols-[minmax(0,1fr)_380px]"
              : ""
          }`}
        >
          <div className="@container/board flex min-h-full min-w-0 flex-col self-stretch">
            {ctrl.viewMode === "swimlane" ? (
              <StorylineSwimlaneBoard
                tracks={ctrl.filteredTracks}
                watermark={ctrl.watermark}
                selectedId={ctrl.selectedId}
                onSelectTrack={(id) => {
                  ctrl.setCreatingNew(false)
                  ctrl.setSelectedId(id)
                }}
                onOpenChapter={(ch) => void ctrl.handleOpenChapter(ch)}
              />
            ) : (
              <StorylineStageBoard
                tracks={ctrl.filteredTracks}
                selectedId={ctrl.selectedId}
                saving={ctrl.saving}
                writeDisabled={Boolean(ctrl.loadErrorMsg)}
                onSelectTrack={(id) => {
                  ctrl.setCreatingNew(false)
                  ctrl.setSelectedId(id)
                }}
                onQuickStatus={(id, st) => void ctrl.handleQuickStatus(id, st)}
              />
            )}
          </div>

          {showInspector ? (
            <StorylineInspectorDrawer
              key={`${ctrl.project.path}:${ctrl.creatingNew ? "new" : ctrl.selectedTrack?.id ?? "none"}`}
              track={ctrl.creatingNew ? null : ctrl.selectedTrack}
              watermark={ctrl.watermark}
              saving={ctrl.saving}
              writeDisabled={Boolean(ctrl.loadErrorMsg)}
              onSaveSubplot={(p) => ctrl.handleSaveSubplot(p)}
              onAppendProgress={(id, txt, ch) => ctrl.handleAppendProgress(id, txt, ch)}
              onDeleteSubplot={(id) => ctrl.handleDeleteSubplot(id)}
              onOpenChapter={(ch) => void ctrl.handleOpenChapter(ch)}
              onClose={() => {
                ctrl.setCreatingNew(false)
                ctrl.setSelectedId(null)
              }}
            />
          ) : null}
        </div>
      </EditorialStudioBody>
    </div>
  )
}
