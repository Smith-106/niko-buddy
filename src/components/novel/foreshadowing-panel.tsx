import { useCallback, useMemo, useState } from "react"
import { useTranslation } from "react-i18next"
import { useWikiStore } from "@/stores/wiki-store"
import { normalizePath } from "@/lib/path-utils"
import {
  findChapterFileByNumber,
  getForeshadowingWatermark,
  loadForeshadowingTracker,
  saveForeshadowingTracker,
} from "@/lib/novel"
import type { CleanupIssue, Foreshadowing, ForeshadowingStore } from "@/lib/novel/memory"
import {
  bucketForeshadowings,
  createEmptyFormDraft,
  filterForeshadowings,
  filterForeshadowingsByChapterRange,
  isForeshadowingAtCapacity,
  safeArray,
  type ForeshadowingFilterBucket,
} from "./foreshadowing-helpers"
import { ForeshadowingEditorForm } from "./foreshadowing-widgets"
import {
  createForeshadowingCleanupActions,
  createForeshadowingCrudActions,
  useForeshadowingStoreSync,
  type ForeshadowingFormMode,
} from "./use-foreshadowing-panel-state"
import {
  ForeshadowingAlerts,
  ForeshadowingCleanupSection,
  ForeshadowingContentBody,
  ForeshadowingLoadErrorState,
  ForeshadowingPanelHeader,
  type ForeshadowingSectionMeta,
} from "./foreshadowing-panel-sections"

export {
  getForeshadowingGanttBar,
  getForeshadowingGanttWindow,
  type ForeshadowingGanttBar,
  type ForeshadowingGanttLevel,
} from "./foreshadowing-helpers"

export interface ForeshadowingPanelProps {
  /** 测试注入（缺省走 `@/lib/novel` 的 `loadForeshadowingTracker`）。 */
  loader?: (projectPath: string) => Promise<ForeshadowingStore>
  /** 测试注入（缺省走 `@/lib/novel` 的 `saveForeshadowingTracker` —— Check #15 单写手入口）。 */
  saver?: (projectPath: string, store: ForeshadowingStore) => Promise<void>
}

const FORESHADOWING_SECTION_META: ReadonlyArray<ForeshadowingSectionMeta> = [
  {
    bucket: "unresolved",
    titleKey: "novel.foreshadowing.unresolved",
    headingClassName: "text-warning-foreground",
    chapterLabelKey: "novel.foreshadowing.plantedAt",
    openChapterKey: "novel.foreshadowing.openPlanted",
    getChapter: (item) => item.plantedChapter,
  },
  {
    bucket: "resolved",
    titleKey: "novel.foreshadowing.resolved",
    headingClassName: "text-success-foreground",
    chapterLabelKey: "novel.foreshadowing.resolvedAt",
    openChapterKey: "novel.foreshadowing.openResolved",
    getChapter: (item) => item.resolvedChapter,
  },
  {
    bucket: "abandoned",
    titleKey: "novel.foreshadowing.abandoned",
    headingClassName: "text-muted-foreground",
    chapterLabelKey: "novel.foreshadowing.plantedAt",
    openChapterKey: "novel.foreshadowing.openPlanted",
    getChapter: (item) => item.plantedChapter,
    sectionTestId: "foreshadowing-abandoned-section",
  },
]

/** 计算伏笔列表的区间过滤、分桶、默认草稿与清理名称映射。 */
function useForeshadowingDerivedData(
  rawItems: Foreshadowing[] | undefined,
  rangeFrom: string,
  rangeTo: string,
  filterBucket: ForeshadowingFilterBucket,
) {
  const allItems = useMemo(() => [...safeArray(rawItems)], [rawItems])
  const atCapacity = isForeshadowingAtCapacity(allItems)
  const visibleItems = useMemo(() => filterForeshadowingsByChapterRange(allItems, rangeFrom, rangeTo), [allItems, rangeFrom, rangeTo])
  const visibleBuckets = useMemo(() => bucketForeshadowings(visibleItems), [visibleItems])
  const filteredItems = useMemo(() => filterForeshadowings(visibleItems, filterBucket), [visibleItems, filterBucket])
  const createDefaultDraft = useMemo(() => createEmptyFormDraft(getForeshadowingWatermark(allItems)), [allItems])
  const cleanupItemNames = useMemo(() => new Map(allItems.map((item) => [item.id, item.name])), [allItems])
  return { allItems, atCapacity, visibleBuckets, filteredItems, createDefaultDraft, cleanupItemNames }
}

function ForeshadowingLoadingSkeleton({ label }: { label: string }) {
  return (
    <div className="space-y-2" role="status" aria-label={label}>
      <div className="skeleton-bar h-16 w-full rounded-md" />
      <div className="skeleton-bar h-16 w-full rounded-md" />
      <div className="skeleton-bar h-16 w-3/4 rounded-md" />
    </div>
  )
}

export function ForeshadowingPanel({
  loader = loadForeshadowingTracker,
  saver = saveForeshadowingTracker,
}: ForeshadowingPanelProps = {}) {
  const { t } = useTranslation()
  const project = useWikiStore((s) => s.project)
  const dataVersion = useWikiStore((s) => s.dataVersion)
  const setSelectedFile = useWikiStore((s) => s.setSelectedFile)
  const bumpDataVersion = useWikiStore((s) => s.bumpDataVersion)
  const [rangeFrom, setRangeFrom] = useState("")
  const [rangeTo, setRangeTo] = useState("")
  const [filterBucket, setFilterBucket] = useState<ForeshadowingFilterBucket>("all")
  const [formMode, setFormMode] = useState<ForeshadowingFormMode>(null)
  const [cleanupOpen, setCleanupOpen] = useState(false)
  const [cleanupIssues, setCleanupIssues] = useState<CleanupIssue[]>([])
  const [cleanupNotice, setCleanupNotice] = useState<string | null>(null)
  const projectPath = project ? normalizePath(project.path) : null

  const sync = useForeshadowingStoreSync({
    projectPath, dataVersion, loader, saver, bumpDataVersion,
    onResetUi: () => {
      setFormMode(null); setFilterBucket("all"); setCleanupOpen(false); setCleanupIssues([]); setCleanupNotice(null)
    },
  })
  const { mountedRef, activeProjectPathRef, setSaveError } = sync

  const handleOpenChapter = useCallback(async (chapterNumber: number) => {
    /* v8 ignore next -- 台账 foreshadowing-panel.tsx：组件在 `if (!project)` 走空态，章节行不存在即不可点 */
    if (!projectPath) return
    const path = await findChapterFileByNumber(projectPath, chapterNumber)
    if (path && mountedRef.current && activeProjectPathRef.current === projectPath) {
      setSelectedFile(path)
    }
  }, [activeProjectPathRef, mountedRef, projectPath, setSelectedFile])

  const handleStartEdit = useCallback((item: Foreshadowing) => {
    setSaveError(null)
    setFormMode({ kind: "edit", itemId: item.id })
  }, [setSaveError])

  const { allItems, atCapacity, visibleBuckets, filteredItems, createDefaultDraft, cleanupItemNames } =
    useForeshadowingDerivedData(sync.store?.items, rangeFrom, rangeTo, filterBucket)

  const cleanup = createForeshadowingCleanupActions({
    allItems, cleanupIssues, t, persistItems: sync.persistItems, setCleanupOpen, setCleanupIssues, setCleanupNotice,
  })
  const crud = createForeshadowingCrudActions({
    allItems, atCapacity, saving: sync.saving, loadError: sync.loadError, hasStore: Boolean(sync.store),
    formMode, t, persistItems: sync.persistItems, setSaveError: sync.setSaveError,
    setCapacityBlocked: sync.setCapacityBlocked, setFormMode,
  })

  if (!projectPath) {
    return (
      <div className="flex items-start p-3" data-testid="foreshadowing-panel-no-project">
        <p className="text-xs text-muted-foreground">{t("novel.foreshadowing.empty")}</p>
      </div>
    )
  }

  return (
    <div className="flex flex-col" data-testid="foreshadowing-panel">
      <ForeshadowingPanelHeader
        hasUnresolved={visibleBuckets.unresolved.length > 0}
        disabled={sync.saving || Boolean(sync.loadError) || !sync.store}
        atCapacity={atCapacity} rangeFrom={rangeFrom} rangeTo={rangeTo}
        rangeFromLabel={t("novel.range.from", { defaultValue: "起" })}
        rangeToLabel={t("novel.range.to", { defaultValue: "止" })}
        t={t} onRunCleanupScan={cleanup.handleRunCleanupScan} onClickAdd={crud.handleClickAdd}
        onChangeRangeFrom={setRangeFrom} onChangeRangeTo={setRangeTo}
      />
      <div className="space-y-2.5 p-3">
        {sync.loading ? (
          <ForeshadowingLoadingSkeleton label={t("novel.foreshadowing.loading")} />
        ) : sync.loadError || !sync.store ? (
          <ForeshadowingLoadErrorState loadError={sync.loadError} t={t} onRetry={sync.retryLoad} />
        ) : (
          <>
            <ForeshadowingAlerts
              atCapacity={atCapacity} itemCount={allItems.length}
              capacityBlocked={sync.capacityBlocked} saveError={sync.saveError} t={t}
            />
            {cleanupOpen ? (
              <ForeshadowingCleanupSection
                cleanupIssues={cleanupIssues}
                cleanupNoiseCount={cleanupIssues.filter((issue) => issue.kind === "noise").length}
                cleanupStaleCount={cleanupIssues.filter((issue) => issue.kind === "stale").length}
                cleanupNotice={cleanupNotice} cleanupItemNames={cleanupItemNames} saving={sync.saving} t={t}
                onBulkCleanup={() => void cleanup.handleBulkCleanup()}
                onClose={() => { setCleanupOpen(false); setCleanupNotice(null) }}
                onApplyIssue={(issue) => void cleanup.handleApplyCleanupIssue(issue)}
              />
            ) : null}
            {formMode?.kind === "create" ? (
              <ForeshadowingEditorForm
                mode="create" initialDraft={createDefaultDraft} resetKey={`create-${projectPath}`}
                existingItems={allItems} saving={sync.saving}
                onSubmit={crud.handleCreateSubmit} onCancel={crud.handleCancelForm}
              />
            ) : null}
            <ForeshadowingContentBody
              allItems={allItems} visibleBuckets={visibleBuckets} filteredItems={filteredItems}
              filterBucket={filterBucket} sectionMeta={FORESHADOWING_SECTION_META} saving={sync.saving}
              editingItemId={formMode?.kind === "edit" ? formMode.itemId : null} t={t}
              onSelectFilter={setFilterBucket} onOpenChapter={(chapter) => void handleOpenChapter(chapter)}
              onStartEdit={handleStartEdit} onCancelEdit={crud.handleCancelForm} onSubmitEdit={crud.handleEditSubmit}
              onResolve={crud.handleResolveItem} onAbandon={crud.handleAbandonItem} onDelete={crud.handleDeleteItem}
            />
          </>
        )}
      </div>
    </div>
  )
}
