// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * state-ledger-view.tsx — 「状态 · 物品 · 修炼进度」统一可视化台账工作室。
 *
 * 严格遵守 QMAI 单写手与零第二真源边界：
 * - 角色状态与修炼进度：复用 `.novel/character-states.json`（`loadCharacterStates` / `saveCharacterStates`）
 * - 物品归属与数量流水：复用 `.novel/resource-ledger.json`（`loadResourceLedger` / `saveResourceLedger` + 跨章硬对账）
 * - 修炼进度轨道按题材（`novelConfig.genre` / `book-rules.genreLock` / 已有修炼数据）自动显隐，支持作者一键手动开关
 */

import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from "react"
import { useTranslation } from "react-i18next"
import { AlertTriangle, Backpack, Package, RefreshCw, Search, Sparkles, Users } from "lucide-react"
import { useStudioTabs, type StudioTabsController } from "@/components/ui/studio-tabs"
import { EditorialEmptyState } from "@/components/ui/editorial-empty-state"
import { listDirectory, readFile } from "@/commands/fs"
import { useWikiStore } from "@/stores/wiki-store"
import { isTauri } from "@/lib/platform"
import { logger, todayStamp, toErrorMessage } from "@/lib/utils"
import { loadBookRulesReadOnly, loadWorldBlueprintReadOnly } from "@/lib/novel/canon"
import { extractChapterNumber, findChapterFileByNumber, flattenMdFiles, isDraftChapterFile } from "@/lib/novel/chapter"
import { createEmptyCharacterStateStore, isCultivationGenre, loadCharacterStates, saveCharacterStates } from "@/lib/novel/character"
import { createEmptyResourceLedgerStore, loadResourceLedger, reconcileResourceLedgerAcrossChapters, saveResourceLedger } from "@/lib/novel/memory"
import type { WorldPowerSystemSpec } from "@/lib/novel/canon"
import type { CharacterState, CharacterStateStore, CultivationMilestone } from "@/lib/novel/character"
import type {
  ChapterResourceDraftInput,
  ResourceEntry,
  ResourceLedgerReconcileResult,
  ResourceLedgerStore,
} from "@/lib/novel/memory"
import {
  applyBreakthroughInStore,
  buildCharacterLedgerRows,
  buildRealmDistribution,
  computeStateLedgerKpis,
  filterCharacterLedgerRows,
  filterResourceEntries,
  normalizeCharacterStateStore,
  normalizeResourceLedgerStore,
  recordResourceEventInStore,
  upsertCharacterInStore,
  type CharacterEditPayload,
  type CharacterVitalFilter,
  type NewResourceTransferPayload,
  type StateLedgerKpis,
  type StateLedgerTab,
} from "./state-ledger-model"
import { StateLedgerCharacterPane } from "./state-ledger-character-pane"
import { StateLedgerResourcePane } from "./state-ledger-resource-pane"
import { StateLedgerCultivationPane } from "./state-ledger-cultivation-pane"
import type { WorldSnapshotAsOf } from "@/lib/novel/world-replay"

const StoryClockStrip = lazy(() =>
  import("./story-clock-strip").then((m) => ({ default: m.StoryClockStrip })),
)
const StateLedgerTimeSlider = lazy(() =>
  import("./state-ledger-time-slider").then((m) => ({ default: m.StateLedgerTimeSlider })),
)

export interface StateLedgerViewProps {
  readonly characterLoader?: (projectPath: string) => Promise<CharacterStateStore>
  readonly characterSaver?: (projectPath: string, store: CharacterStateStore) => Promise<void>
  readonly resourceLoader?: (projectPath: string) => Promise<ResourceLedgerStore>
  readonly resourceSaver?: (projectPath: string, store: ResourceLedgerStore) => Promise<void>
  readonly chapterScanner?: (projectPath: string) => Promise<ChapterResourceDraftInput[]>
  readonly genreLockLoader?: (projectPath: string) => Promise<string | undefined>
  readonly powerSystemsLoader?: (projectPath: string) => Promise<readonly WorldPowerSystemSpec[]>
}

const RECONCILE_READ_CONCURRENCY = 10

async function scanProjectChaptersForReconcile(projectPath: string): Promise<ChapterResourceDraftInput[]> {
  const tree = await listDirectory(`${projectPath}/wiki/chapters`)
  const candidates = flattenMdFiles(tree)
    .filter((file) => !isDraftChapterFile(file.name))
    .map((file) => ({ file, chNum: extractChapterNumber(file.name) }))
    .filter((item): item is { file: (typeof tree)[number]; chNum: number } => Boolean(item.chNum && item.chNum > 0))
  if (candidates.length === 0) return []

  const results: ChapterResourceDraftInput[] = []
  let cursor = 0
  const workerCount = Math.min(RECONCILE_READ_CONCURRENCY, candidates.length)
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < candidates.length) {
        const index = cursor
        cursor += 1
        const { file, chNum } = candidates[index]!
        try {
          const text = await readFile(file.path)
          if (text.trim()) results.push({ chapter: chNum, text })
        } catch (err) {
          logger.warn("StateLedgerView", "read chapter failed during resource reconcile", {
            path: file.path,
            error: toErrorMessage(err),
          })
        }
      }
    }),
  )
  return results.sort((a, b) => a.chapter - b.chapter)
}

function StateLedgerKpiStrip({
  kpis,
  showCultivation,
}: {
  readonly kpis: StateLedgerKpis
  readonly showCultivation: boolean
}) {
  const { t } = useTranslation()
  return (
    <div
      data-testid="state-ledger-kpis"
      className={`grid grid-cols-2 gap-2.5 ${showCultivation ? "@lg/main:grid-cols-5" : "@md/main:grid-cols-4"}`}
    >
      <div className="editorial-paper-sheet px-3 py-2.5">
        <span className="text-xs text-muted-foreground">{t("visualStudio.stateLedger.kpiCharacters")}</span>
        <p className="mt-0.5 text-lg font-semibold tabular-nums text-foreground">
          {kpis.aliveCharacters}
          <span className="ml-1 text-xs font-normal text-muted-foreground">/{kpis.totalCharacters}</span>
        </p>
      </div>
      <div className="editorial-paper-sheet px-3 py-2.5">
        <span className="text-xs text-muted-foreground">{t("visualStudio.stateLedger.kpiItems")}</span>
        <p className="mt-0.5 text-lg font-semibold tabular-nums text-foreground">{kpis.totalItems}</p>
      </div>
      <div className="editorial-paper-sheet px-3 py-2.5">
        <span className="text-xs text-muted-foreground">{t("visualStudio.stateLedger.kpiTransfers")}</span>
        <p className="mt-0.5 text-lg font-semibold tabular-nums text-foreground">{kpis.totalTransfers}</p>
      </div>
      {showCultivation && (
        <div className="editorial-paper-sheet px-3 py-2.5">
          <span className="text-xs text-muted-foreground">{t("visualStudio.stateLedger.kpiCultivators")}</span>
          <p className="mt-0.5 text-lg font-semibold tabular-nums text-primary">{kpis.trackedCultivators}</p>
        </div>
      )}
      <div className="editorial-paper-sheet px-3 py-2.5">
        <span className="text-xs text-muted-foreground">{t("visualStudio.stateLedger.kpiDiscrepancies")}</span>
        <p
          className={`mt-0.5 text-lg font-semibold tabular-nums ${
            kpis.discrepancyCount > 0 ? "text-warning-foreground" : "text-success-foreground"
          }`}
        >
          {kpis.discrepancyCount}
        </p>
      </div>
    </div>
  )
}

function StateLedgerToolbar({
  activeTab,
  showCultivation,
  searchQuery,
  tabsController,
  onSearchChange,
}: {
  readonly activeTab: StateLedgerTab
  readonly showCultivation: boolean
  readonly searchQuery: string
  readonly tabsController: StudioTabsController<StateLedgerTab>
  readonly onSearchChange: (q: string) => void
}) {
  const { t } = useTranslation()
  const tabs: ReadonlyArray<{ id: StateLedgerTab; icon: typeof Users; labelKey: string }> = [
    { id: "characters", icon: Users, labelKey: "visualStudio.stateLedger.tabCharacters" },
    { id: "resources", icon: Package, labelKey: "visualStudio.stateLedger.tabResources" },
    ...(showCultivation
      ? [{ id: "cultivation" as const, icon: Sparkles, labelKey: "visualStudio.stateLedger.tabCultivation" }]
      : []),
  ]

  return (
    <div className="editorial-paper-sheet flex flex-wrap items-center justify-between gap-2.5 p-3">
      <div
        {...tabsController.getTabListProps(t("visualStudio.stateLedger.tabsAria"))}
        className="inline-flex flex-wrap items-center gap-1 rounded-full border border-border/75 bg-muted/35 p-0.5 text-xs"
      >
        {tabs.map((tab) => {
          const Icon = tab.icon
          const selected = activeTab === tab.id
          return (
            <button
              key={tab.id}
              {...tabsController.getTabProps(tab.id)}
              data-testid={`state-ledger-tab-${tab.id}`}
              className={`editorial-press inline-flex items-center gap-1.5 rounded-full px-3 py-1 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                selected
                  ? "bg-primary font-semibold text-primary-foreground"
                  : "text-muted-foreground hover:bg-accent/60 hover:text-foreground"
              }`}
            >
              <Icon className="h-3.5 w-3.5 shrink-0" />
              <span>{t(tab.labelKey)}</span>
            </button>
          )
        })}
      </div>

      <label className="relative flex min-w-[12rem] flex-1 items-center sm:max-w-xs">
        <Search aria-hidden="true" className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-muted-foreground" />
        <input
          type="search"
          data-testid="state-ledger-search"
          aria-label={t("visualStudio.stateLedger.searchPlaceholder")}
          value={searchQuery}
          onChange={(e) => onSearchChange(e.target.value)}
          placeholder={t("visualStudio.stateLedger.searchPlaceholder")}
          className="w-full rounded-full border border-border/80 bg-background py-1.5 pl-8 pr-3 text-xs text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none"
        />
      </label>
    </div>
  )
}

function StateLedgerLoadErrorState({
  loadError,
  onRetry,
}: {
  readonly loadError: string
  readonly onRetry: () => void
}) {
  const { t } = useTranslation()
  return (
    <div
      role="alert"
      data-testid="state-ledger-load-error"
      className="editorial-paper-sheet flex flex-col items-center justify-center gap-3 border border-destructive/40 bg-destructive/5 p-8 text-center"
    >
      <AlertTriangle className="h-6 w-6 text-destructive" />
      <p className="text-sm font-semibold text-destructive">{t("visualStudio.stateLedger.loadErrorTitle")}</p>
      <p className="max-w-lg text-xs text-muted-foreground">{loadError}</p>
      <button
        type="button"
        data-testid="state-ledger-retry-load"
        onClick={onRetry}
        className="editorial-press inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-3.5 py-1.5 text-xs font-semibold text-foreground hover:bg-accent"
      >
        <RefreshCw className="h-3.5 w-3.5" />
        <span>{t("visualStudio.stateLedger.retryLoad")}</span>
      </button>
    </div>
  )
}

function useStateLedgerLoader(
  projectPath: string,
  dataVersion: number,
  characterLoader: (projectPath: string) => Promise<CharacterStateStore>,
  resourceLoader: (projectPath: string) => Promise<ResourceLedgerStore>,
  genreLockLoader: ((projectPath: string) => Promise<string | undefined>) | undefined,
  powerSystemsLoader: ((projectPath: string) => Promise<readonly WorldPowerSystemSpec[]>) | undefined,
  onResetProjectUi: () => void,
) {
  const [charStore, setCharStore] = useState<CharacterStateStore>(createEmptyCharacterStateStore)
  const [resourceStore, setResourceStore] = useState<ResourceLedgerStore>(createEmptyResourceLedgerStore)
  const [genreLockPrimary, setGenreLockPrimary] = useState<string>("")
  const [powerSystems, setPowerSystems] = useState<readonly WorldPowerSystemSpec[]>([])
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [reconcilePreview, setReconcilePreview] = useState<ResourceLedgerReconcileResult | null>(null)
  const [cultivationOverride, setCultivationOverride] = useState<boolean | null>(null)
  const [holderFilter, setHolderFilter] = useState<string | null>(null)
  const [reloadNonce, setReloadNonce] = useState(0)

  const mountedRef = useRef(true)
  const activeProjectPathRef = useRef(projectPath)
  const contextEpochRef = useRef(0)
  const loadedPathRef = useRef<string | null>(null)
  const onResetRef = useRef(onResetProjectUi)
  activeProjectPathRef.current = projectPath
  onResetRef.current = onResetProjectUi

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      contextEpochRef.current += 1
    }
  }, [])

  // 仅在切换项目时重置 UI 与筛选态，避免 dataVersion 刷新打断用户的修炼轨开关或筛选
  useEffect(() => {
    loadedPathRef.current = null
    setCharStore(createEmptyCharacterStateStore())
    setResourceStore(createEmptyResourceLedgerStore())
    setGenreLockPrimary("")
    setPowerSystems([])
    setReconcilePreview(null)
    setCultivationOverride(null)
    setHolderFilter(null)
    setLoadError(null)
    onResetRef.current()
    return () => {
      contextEpochRef.current += 1
    }
  }, [projectPath])

  useEffect(() => {
    if (!projectPath) {
      loadedPathRef.current = null
      setLoading(false)
      return
    }

    let cancelled = false
    const startEpoch = contextEpochRef.current
    const isInitialForProject = loadedPathRef.current !== projectPath
    if (isInitialForProject) setLoading(true)

    const loadGenreLock = genreLockLoader
      ? genreLockLoader(projectPath)
      : isTauri()
        ? loadBookRulesReadOnly(projectPath)
            .then((res) => res.rules?.genreLock?.primary)
            .catch((err) => {
              logger.warn("StateLedgerView", "loadBookRulesReadOnly fallback empty", {
                error: toErrorMessage(err),
              })
              return undefined
            })
        : Promise.resolve(undefined)

    const loadPowerSystems = powerSystemsLoader
      ? powerSystemsLoader(projectPath)
      : isTauri()
        ? loadWorldBlueprintReadOnly(projectPath)
            .then((res) => res.blueprint?.powerSystems ?? [])
            .catch((err) => {
              logger.warn("StateLedgerView", "loadWorldBlueprintReadOnly powerSystems fallback empty", {
                error: toErrorMessage(err),
              })
              return []
            })
        : Promise.resolve([])

    Promise.all([characterLoader(projectPath), resourceLoader(projectPath), loadGenreLock, loadPowerSystems])
      .then(([chars, resources, lockPrimary, loadedSystems]) => {
        if (cancelled || !mountedRef.current || contextEpochRef.current !== startEpoch) return
        loadedPathRef.current = projectPath
        setCharStore(normalizeCharacterStateStore(chars))
        setResourceStore(normalizeResourceLedgerStore(resources))
        setGenreLockPrimary(typeof lockPrimary === "string" ? lockPrimary : "")
        setPowerSystems(Array.isArray(loadedSystems) ? loadedSystems : [])
        setLoadError(null)
      })
      .catch((err) => {
        if (cancelled || !mountedRef.current || contextEpochRef.current !== startEpoch) return
        const msg = toErrorMessage(err)
        logger.warn("StateLedgerView", "failed to load state ledger stores", { error: msg })
        loadedPathRef.current = null
        setCharStore(createEmptyCharacterStateStore())
        setResourceStore(createEmptyResourceLedgerStore())
        setPowerSystems([])
        setLoadError(msg)
      })
      .finally(() => {
        if (!cancelled && mountedRef.current && contextEpochRef.current === startEpoch) {
          setLoading(false)
        }
      })

    return () => {
      cancelled = true
    }
  }, [projectPath, dataVersion, reloadNonce, characterLoader, resourceLoader, genreLockLoader, powerSystemsLoader])

  const retryLoad = useCallback(() => {
    loadedPathRef.current = null
    setLoadError(null)
    setLoading(true)
    setReloadNonce((n) => n + 1)
  }, [])

  return {
    charStore,
    setCharStore,
    resourceStore,
    setResourceStore,
    genreLockPrimary,
    powerSystems,
    loading,
    loadError,
    retryLoad,
    reconcilePreview,
    setReconcilePreview,
    cultivationOverride,
    setCultivationOverride,
    holderFilter,
    setHolderFilter,
    mountedRef,
    activeProjectPathRef,
    contextEpochRef,
  }
}

interface StateLedgerMutationParams {
  projectPath: string
  loadError: string | null
  isReadOnlyReplay: boolean
  charStore: CharacterStateStore
  setCharStore: (next: CharacterStateStore) => void
  resourceStore: ResourceLedgerStore
  setResourceStore: (next: ResourceLedgerStore) => void
  reconcilePreview: ResourceLedgerReconcileResult | null
  setReconcilePreview: (next: ResourceLedgerReconcileResult | null) => void
  setSaveError: (err: string | null) => void
  mountedRef: MutableRefObject<boolean>
  activeProjectPathRef: MutableRefObject<string>
  contextEpochRef: MutableRefObject<number>
  characterSaver: (projectPath: string, store: CharacterStateStore) => Promise<void>
  resourceSaver: (projectPath: string, store: ResourceLedgerStore) => Promise<void>
  chapterScanner: (projectPath: string) => Promise<ChapterResourceDraftInput[]>
  bumpDataVersion: () => void
}

function useStateLedgerMutations(params: StateLedgerMutationParams) {
  const {
    projectPath, loadError, isReadOnlyReplay, charStore, setCharStore, resourceStore, setResourceStore,
    reconcilePreview, setReconcilePreview, setSaveError, mountedRef, activeProjectPathRef,
    contextEpochRef, characterSaver, resourceSaver, chapterScanner, bumpDataVersion,
  } = params
  const [saving, setSaving] = useState(false)
  const [reconciling, setReconciling] = useState(false)
  const busyRef = useRef(false)

  useEffect(() => {
    busyRef.current = false
    setSaving(false)
    setReconciling(false)
  }, [projectPath])

  const runGuarded = useCallback(
    async (
      setBusy: (busy: boolean) => void,
      logLabel: string,
      task: (targetPath: string, isActive: () => boolean) => Promise<void>,
    ): Promise<boolean> => {
      if (!projectPath || loadError || isReadOnlyReplay || busyRef.current) return false
      const startEpoch = contextEpochRef.current
      const targetPath = projectPath
      const isActive = () =>
        mountedRef.current && contextEpochRef.current === startEpoch && activeProjectPathRef.current === targetPath
      busyRef.current = true
      setSaveError(null)
      setBusy(true)
      try {
        await task(targetPath, isActive)
        return isActive()
      } catch (err) {
        logger.warn("StateLedgerView", logLabel, { error: toErrorMessage(err) })
        if (isActive()) setSaveError(toErrorMessage(err))
        return false
      } finally {
        if (contextEpochRef.current === startEpoch) {
          busyRef.current = false
        }
        if (isActive()) setBusy(false)
      }
    },
    [projectPath, loadError, isReadOnlyReplay, setSaveError, mountedRef, contextEpochRef, activeProjectPathRef],
  )

  const handleSaveCharacter = useCallback(
    (payload: CharacterEditPayload) =>
      runGuarded(setSaving, "saveCharacterStates failed", async (targetPath, isActive) => {
        const next = upsertCharacterInStore(charStore, payload, todayStamp())
        await characterSaver(targetPath, next)
        if (!isActive()) return
        setCharStore(next)
        bumpDataVersion()
      }),
    [runGuarded, charStore, characterSaver, setCharStore, bumpDataVersion],
  )

  const handleRecordBreakthrough = useCallback(
    (name: string, milestone: CultivationMilestone, system: string, bottleneck: string, powerNote: string) =>
      runGuarded(setSaving, "record breakthrough save failed", async (targetPath, isActive) => {
        const next = applyBreakthroughInStore(charStore, name, milestone, system, bottleneck, powerNote, todayStamp())
        await characterSaver(targetPath, next)
        if (!isActive()) return
        setCharStore(next)
        bumpDataVersion()
      }),
    [runGuarded, charStore, characterSaver, setCharStore, bumpDataVersion],
  )

  const handleRecordResource = useCallback(
    (payload: NewResourceTransferPayload) =>
      runGuarded(setSaving, "saveResourceLedger failed", async (targetPath, isActive) => {
        const next = recordResourceEventInStore(resourceStore, payload, todayStamp())
        await resourceSaver(targetPath, next)
        if (!isActive()) return
        setResourceStore(next)
        setReconcilePreview(null)
        bumpDataVersion()
      }),
    [runGuarded, resourceStore, resourceSaver, setResourceStore, setReconcilePreview, bumpDataVersion],
  )

  const handleRunReconcile = useCallback(async () => {
    await runGuarded(setReconciling, "reconcileResourceLedgerAcrossChapters failed", async (targetPath, isActive) => {
      const chapters = await chapterScanner(targetPath)
      if (!isActive()) return
      const knownSubjects = charStore.characters.map((c) => c.characterName)
      setReconcilePreview(reconcileResourceLedgerAcrossChapters({ store: resourceStore, chapters, knownSubjects }))
    })
  }, [runGuarded, chapterScanner, charStore.characters, resourceStore, setReconcilePreview])

  const handleApplyReconcile = useCallback(async () => {
    if (!reconcilePreview) return
    const nextStore = reconcilePreview.updatedStore
    await runGuarded(setSaving, "apply reconciled resource ledger failed", async (targetPath, isActive) => {
      await resourceSaver(targetPath, nextStore)
      if (!isActive()) return
      setResourceStore(nextStore)
      setReconcilePreview(null)
      bumpDataVersion()
    })
  }, [runGuarded, reconcilePreview, resourceSaver, setResourceStore, setReconcilePreview, bumpDataVersion])

  return {
    saving,
    reconciling,
    handleSaveCharacter,
    handleRecordBreakthrough,
    handleRecordResource,
    handleRunReconcile,
    handleApplyReconcile,
  }
}

function StateLedgerHeader({
  showCultivation,
  statusNotice,
  onToggleCultivation,
}: {
  readonly showCultivation: boolean
  readonly statusNotice: string | null
  readonly onToggleCultivation: () => void
}) {
  const { t } = useTranslation()
  return (
    <header className="flex flex-wrap items-start justify-between gap-3 border-b border-border/65 pb-3">
      <div className="min-w-0">
        <div className="flex items-center gap-2">
          <Backpack className="h-5 w-5 shrink-0 text-primary" />
          <h1 className="text-lg font-semibold tracking-tight text-foreground">{t("visualStudio.stateLedger.title")}</h1>
        </div>
        <p className="mt-1 text-xs text-muted-foreground">{t("visualStudio.stateLedger.subtitle")}</p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {statusNotice && (
          <span role="status" className="rounded-full border border-primary/35 bg-primary/10 px-3 py-1 text-xs text-primary">
            {statusNotice}
          </span>
        )}
        <button
          type="button"
          data-testid="toggle-cultivation-track"
          aria-pressed={showCultivation}
          onClick={onToggleCultivation}
          className={`editorial-press inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs transition-colors ${
            showCultivation
              ? "border-primary/45 bg-primary/10 font-semibold text-primary"
              : "border-border bg-card text-muted-foreground hover:text-foreground"
          }`}
        >
          <Sparkles className="h-3.5 w-3.5" />
          <span>
            {showCultivation
              ? t("visualStudio.stateLedger.cultivationTrackOn")
              : t("visualStudio.stateLedger.cultivationTrackOff")}
          </span>
        </button>
      </div>
    </header>
  )
}

function StateLedgerNoProject() {
  const { t } = useTranslation()
  return (
    <EditorialEmptyState
      testId="state-ledger-no-project"
      className="h-full"
      icon={<Backpack className="h-5 w-5" />}
      title={t("visualStudio.stateLedger.title")}
      titleAs="h1"
      description={t("visualStudio.stateLedger.noProject")}
    />
  )
}

function StateLedgerLoadingSkeleton() {
  const { t } = useTranslation()
  return (
    <div role="status" className="flex flex-col gap-3 py-2">
      <span className="sr-only">{t("common.loading")}</span>
      <div className="grid grid-cols-2 gap-2.5 @md/main:grid-cols-4">
        {[0, 1, 2, 3].map((slot) => (
          <div key={`sk-kpi-${slot}`} className="editorial-paper-sheet flex flex-col gap-2 p-3">
            <div className="skeleton-bar h-3 w-20" />
            <div className="skeleton-bar h-5 w-12" />
          </div>
        ))}
      </div>
      <div className="editorial-paper-sheet flex flex-col gap-2.5 p-4">
        <div className="skeleton-bar h-4 w-40" />
        <div className="skeleton-bar h-16 w-full" />
      </div>
    </div>
  )
}

function StateLedgerTabContent({
  activeTab,
  projectPath,
  filteredRows,
  existingNames,
  vitalFilter,
  onVitalFilterChange,
  filteredResources,
  holderFilter,
  availableHolders,
  onHolderFilterChange,
  reconcilePreview,
  onDismissReconcile,
  cultivationCharacters,
  realmBuckets,
  powerSystems,
  saveError,
  readOnlyReplay,
  mutations,
  onJumpChapter,
  onInspectHolderItems,
}: {
  readonly activeTab: StateLedgerTab
  readonly projectPath: string
  readonly filteredRows: ReturnType<typeof buildCharacterLedgerRows>
  readonly existingNames: readonly string[]
  readonly vitalFilter: CharacterVitalFilter
  readonly onVitalFilterChange: (next: CharacterVitalFilter) => void
  readonly filteredResources: readonly ResourceEntry[]
  readonly holderFilter: string | null
  readonly availableHolders: readonly string[]
  readonly onHolderFilterChange: (holder: string | null) => void
  readonly reconcilePreview: ResourceLedgerReconcileResult | null
  readonly onDismissReconcile: () => void
  readonly cultivationCharacters: readonly CharacterState[]
  readonly realmBuckets: ReturnType<typeof buildRealmDistribution>
  readonly powerSystems: readonly WorldPowerSystemSpec[]
  readonly saveError: string | null
  readonly readOnlyReplay: boolean
  readonly mutations: ReturnType<typeof useStateLedgerMutations>
  readonly onJumpChapter: (chapter: number) => void
  readonly onInspectHolderItems: (holder: string) => void
}) {
  if (activeTab === "characters") {
    return (
      <StateLedgerCharacterPane
        key={`chars:${projectPath}`}
        rows={filteredRows}
        existingNames={existingNames}
        vitalFilter={vitalFilter}
        onVitalFilterChange={onVitalFilterChange}
        saving={mutations.saving}
        readOnly={readOnlyReplay}
        onSaveCharacter={mutations.handleSaveCharacter}
        onJumpChapter={onJumpChapter}
        onInspectHolderItems={onInspectHolderItems}
      />
    )
  }
  if (activeTab === "resources") {
    return (
      <StateLedgerResourcePane
        key={`res:${projectPath}`}
        entries={filteredResources}
        holderFilter={holderFilter}
        availableHolders={availableHolders}
        onHolderFilterChange={onHolderFilterChange}
        saving={mutations.saving}
        readOnly={readOnlyReplay}
        reconciling={mutations.reconciling}
        reconcilePreview={reconcilePreview}
        onRecordEvent={mutations.handleRecordResource}
        onRunReconcile={mutations.handleRunReconcile}
        onApplyReconcile={mutations.handleApplyReconcile}
        onDismissReconcile={onDismissReconcile}
        onJumpChapter={onJumpChapter}
      />
    )
  }
  return (
    <StateLedgerCultivationPane
      key={`cult:${projectPath}`}
      characters={cultivationCharacters}
      realmBuckets={realmBuckets}
      powerSystems={powerSystems}
      saving={mutations.saving}
      readOnly={readOnlyReplay}
      saveError={saveError}
      onRecordBreakthrough={mutations.handleRecordBreakthrough}
      onJumpChapter={onJumpChapter}
    />
  )
}

function useStateLedgerDerivedView(params: {
  charStore: CharacterStateStore
  resourceStore: ResourceLedgerStore
  replaySnapshot: WorldSnapshotAsOf | null
  vitalFilter: CharacterVitalFilter
  searchQuery: string
  holderFilter: string | null
  reconcilePreview: ResourceLedgerReconcileResult | null
}) {
  const { charStore, resourceStore, replaySnapshot, vitalFilter, searchQuery, holderFilter, reconcilePreview } = params
  const effectiveCharacters = replaySnapshot ? replaySnapshot.characterStore.characters : charStore.characters
  const effectiveResources = replaySnapshot ? replaySnapshot.resourceStore.entries : resourceStore.entries
  const allRows = useMemo(() => buildCharacterLedgerRows(effectiveCharacters, effectiveResources), [effectiveCharacters, effectiveResources])
  const filteredRows = useMemo(() => filterCharacterLedgerRows(allRows, vitalFilter, searchQuery), [allRows, vitalFilter, searchQuery])
  const cultivationCharacters = useMemo(() => filterCharacterLedgerRows(allRows, "all", searchQuery).map((r) => r.character), [allRows, searchQuery])
  const realmBuckets = useMemo(() => buildRealmDistribution(cultivationCharacters), [cultivationCharacters])
  const filteredResources = useMemo(() => filterResourceEntries(effectiveResources, holderFilter, searchQuery), [effectiveResources, holderFilter, searchQuery])
  const availableHolders = useMemo(() => Array.from(new Set(effectiveResources.map((e) => e.currentHolder.trim()).filter(Boolean))), [effectiveResources])
  const kpis = useMemo(() => computeStateLedgerKpis(effectiveCharacters, effectiveResources, reconcilePreview?.discrepancies.length ?? 0), [effectiveCharacters, effectiveResources, reconcilePreview])
  const latestLedgerChapter = useMemo(() => charStore.characters.reduce((max, c) => Math.max(max, c.lastUpdatedChapter ?? 1), 1), [charStore.characters])
  return { filteredRows, cultivationCharacters, realmBuckets, filteredResources, availableHolders, kpis, latestLedgerChapter }
}

function StateLedgerTimeSliderSlot({
  projectPath,
  charStore,
  resourceStore,
  headChapter,
  onSnapshotUpdate,
}: {
  readonly projectPath: string
  readonly charStore: CharacterStateStore
  readonly resourceStore: ResourceLedgerStore
  readonly headChapter: number
  readonly onSnapshotUpdate: (_arg: boolean | number, snapshot: WorldSnapshotAsOf) => void
}) {
  return (
    <Suspense fallback={null}>
      <StateLedgerTimeSlider
        key={`replay:${projectPath}`}
        characterStore={charStore}
        resourceStore={resourceStore}
        headChapter={headChapter}
        onChapterChange={onSnapshotUpdate}
        onReadOnlyReplayChange={onSnapshotUpdate}
      />
    </Suspense>
  )
}

function useCurrentChapterFrontmatter(
  projectPath: string,
  latestLedgerChapter: number,
  contextEpochRef: MutableRefObject<number>,
  mountedRef: MutableRefObject<boolean>,
  activeProjectPathRef: MutableRefObject<string>,
): string | null {
  // #208.2：只读加载当前章原文，将 frontmatter（timelineMode/storyDayOffset/storyDateLabel）透传给 StoryClockStrip。
  const [currentChapterFrontmatter, setCurrentChapterFrontmatter] = useState<string | null>(null)
  useEffect(() => {
    if (!projectPath || !Number.isInteger(latestLedgerChapter) || latestLedgerChapter < 1) {
      setCurrentChapterFrontmatter(null)
      return
    }
    let cancelled = false
    const startEpoch = contextEpochRef.current
    const targetPath = projectPath
    void findChapterFileByNumber(targetPath, latestLedgerChapter)
      .then((filePath) => (filePath ? readFile(filePath) : null))
      .then((content) => {
        if (cancelled || !mountedRef.current || contextEpochRef.current !== startEpoch || activeProjectPathRef.current !== targetPath) return
        setCurrentChapterFrontmatter(content)
      })
      .catch((err) => {
        logger.warn("StateLedgerView", "load current chapter frontmatter failed", {
          chapter: latestLedgerChapter,
          error: toErrorMessage(err),
        })
        if (cancelled || !mountedRef.current || contextEpochRef.current !== startEpoch || activeProjectPathRef.current !== targetPath) return
        setCurrentChapterFrontmatter(null)
      })
    return () => { cancelled = true }
  }, [projectPath, latestLedgerChapter, contextEpochRef, mountedRef, activeProjectPathRef])
  return currentChapterFrontmatter
}

function useStateLedgerChapterJump(params: {
  projectPath: string
  contextEpochRef: MutableRefObject<number>
  mountedRef: MutableRefObject<boolean>
  activeProjectPathRef: MutableRefObject<string>
  setStatusNotice: (notice: string | null) => void
  setSelectedFile: (path: string) => void
  setActiveView: (view: "wiki") => void
  t: ReturnType<typeof useTranslation>["t"]
}): (chapter: number) => void {
  const {
    projectPath, contextEpochRef, mountedRef, activeProjectPathRef,
    setStatusNotice, setSelectedFile, setActiveView, t,
  } = params
  return useCallback(
    (chapter: number) => {
      if (!projectPath) return
      const startEpoch = contextEpochRef.current
      const targetPath = projectPath
      void findChapterFileByNumber(targetPath, chapter)
        .then((filePath) => {
          if (!mountedRef.current || contextEpochRef.current !== startEpoch || activeProjectPathRef.current !== targetPath) return
          if (!filePath) { setStatusNotice(t("visualStudio.stateLedger.chapterFileNotFound", { chapter })); return }
          setStatusNotice(null)
          setSelectedFile(filePath)
          setActiveView("wiki")
        })
        .catch((err) => { logger.warn("StateLedgerView", "jump to chapter failed", { chapter, error: toErrorMessage(err) }) })
    },
    [projectPath, contextEpochRef, mountedRef, activeProjectPathRef, setStatusNotice, setSelectedFile, setActiveView, t],
  )
}

export function StateLedgerView({
  characterLoader = loadCharacterStates,
  characterSaver = saveCharacterStates,
  resourceLoader = loadResourceLedger,
  resourceSaver = saveResourceLedger,
  chapterScanner = scanProjectChaptersForReconcile,
  genreLockLoader,
  powerSystemsLoader,
}: StateLedgerViewProps = {}) {
  const { t } = useTranslation()
  const project = useWikiStore((s) => s.project)
  const novelGenre = useWikiStore((s) => s.novelConfig?.genre ?? "")
  const dataVersion = useWikiStore((s) => s.dataVersion)
  const bumpDataVersion = useWikiStore((s) => s.bumpDataVersion)
  const setActiveView = useWikiStore((s) => s.setActiveView)
  const setSelectedFile = useWikiStore((s) => s.setSelectedFile)

  const projectPath = project?.path ?? ""
  const [activeTab, setActiveTab] = useState<StateLedgerTab>("characters")
  const [searchQuery, setSearchQuery] = useState("")
  const [vitalFilter, setVitalFilter] = useState<CharacterVitalFilter>("all")
  const [saveError, setSaveError] = useState<string | null>(null)
  const [statusNotice, setStatusNotice] = useState<string | null>(null)
  const [replaySnapshot, setReplaySnapshot] = useState<WorldSnapshotAsOf | null>(null)
  const isReadOnlyReplay = Boolean(replaySnapshot?.isReadOnlyReplay)

  const handleResetProjectUi = useCallback(() => {
    setActiveTab("characters")
    setSearchQuery("")
    setVitalFilter("all")
    setSaveError(null)
    setStatusNotice(null)
    setReplaySnapshot(null)
  }, [])

  const handleReplaySnapshotUpdate = useCallback((_arg: boolean | number, snapshot: WorldSnapshotAsOf) => {
    setReplaySnapshot(snapshot.isReadOnlyReplay ? snapshot : null)
  }, [])

  const loaderState = useStateLedgerLoader(
    projectPath, dataVersion, characterLoader, resourceLoader, genreLockLoader, powerSystemsLoader, handleResetProjectUi,
  )
  const {
    charStore, resourceStore, genreLockPrimary, powerSystems, loading, loadError, retryLoad,
    reconcilePreview, setReconcilePreview, cultivationOverride, setCultivationOverride,
    holderFilter, setHolderFilter, mountedRef, activeProjectPathRef, contextEpochRef,
  } = loaderState

  const showCultivation =
    cultivationOverride ?? (powerSystems.length > 0 || isCultivationGenre(novelGenre, charStore.characters, genreLockPrimary))
  useEffect(() => {
    if (!showCultivation && activeTab === "cultivation") setActiveTab("characters")
  }, [showCultivation, activeTab])

  const visibleTabIds = useMemo<readonly StateLedgerTab[]>(
    () => (showCultivation ? ["characters", "resources", "cultivation"] : ["characters", "resources"]),
    [showCultivation],
  )
  const ledgerTabs = useStudioTabs<StateLedgerTab>({
    ids: visibleTabIds,
    activeId: activeTab,
    onSelect: setActiveTab,
    panelMounted: !loading && !loadError,
  })

  const mutations = useStateLedgerMutations({
    ...loaderState, projectPath, isReadOnlyReplay, setSaveError, characterSaver, resourceSaver, chapterScanner, bumpDataVersion,
  })

  const {
    filteredRows, cultivationCharacters, realmBuckets, filteredResources, availableHolders, kpis, latestLedgerChapter,
  } = useStateLedgerDerivedView({
    charStore, resourceStore, replaySnapshot, vitalFilter, searchQuery, holderFilter, reconcilePreview,
  })

  const currentChapterFrontmatter = useCurrentChapterFrontmatter(
    projectPath, latestLedgerChapter, contextEpochRef, mountedRef, activeProjectPathRef,
  )

  const handleJumpChapter = useStateLedgerChapterJump({
    projectPath, contextEpochRef, mountedRef, activeProjectPathRef, setStatusNotice, setSelectedFile, setActiveView, t,
  })

  if (!project) return <StateLedgerNoProject />

  return (
    <div data-testid="state-ledger-view" className="@container/main subtle-scroll flex h-full flex-col overflow-y-auto p-4 sm:p-6">
      <div className="mx-auto flex w-full max-w-[1600px] flex-col gap-4">
      <StateLedgerHeader showCultivation={showCultivation} statusNotice={statusNotice} onToggleCultivation={() => setCultivationOverride(!showCultivation)} />
      {saveError && (
        <div role="alert" data-testid="state-ledger-save-error" className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">{saveError}</div>
      )}
      {loading ? (
        <StateLedgerLoadingSkeleton />
      ) : loadError ? (
        <StateLedgerLoadErrorState loadError={loadError} onRetry={retryLoad} />
      ) : (
        <>
          <Suspense fallback={null}>
            <StoryClockStrip projectPath={projectPath} currentChapter={latestLedgerChapter} chapterFrontmatter={currentChapterFrontmatter} />
          </Suspense>
          <StateLedgerKpiStrip kpis={kpis} showCultivation={showCultivation} />
          <StateLedgerToolbar activeTab={activeTab} showCultivation={showCultivation} searchQuery={searchQuery} tabsController={ledgerTabs} onSearchChange={setSearchQuery} />
          <StateLedgerTimeSliderSlot projectPath={projectPath} charStore={charStore} resourceStore={resourceStore} headChapter={latestLedgerChapter} onSnapshotUpdate={handleReplaySnapshotUpdate} />
          <div {...ledgerTabs.getTabPanelProps(activeTab)}>
            <StateLedgerTabContent
              activeTab={activeTab}
              projectPath={projectPath}
              filteredRows={filteredRows}
              existingNames={charStore.characters.map((c) => c.characterName)}
              vitalFilter={vitalFilter}
              onVitalFilterChange={setVitalFilter}
              filteredResources={filteredResources}
              holderFilter={holderFilter}
              availableHolders={availableHolders}
              onHolderFilterChange={setHolderFilter}
              reconcilePreview={reconcilePreview}
              onDismissReconcile={() => setReconcilePreview(null)}
              cultivationCharacters={cultivationCharacters}
              realmBuckets={realmBuckets}
              powerSystems={powerSystems}
              saveError={saveError}
              readOnlyReplay={isReadOnlyReplay}
              mutations={mutations}
              onJumpChapter={handleJumpChapter}
              onInspectHolderItems={(holder) => { setHolderFilter(holder); setActiveTab("resources") }}
            />
          </div>
        </>
      )}
      </div>
    </div>
  )
}
