import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { CircleAlert, Lightbulb, Plus, RotateCcw } from "lucide-react"
import { useWikiStore } from "@/stores/wiki-store"
import { normalizePath } from "@/lib/path-utils"
import { toErrorMessage } from "@/lib/utils"
import {
  findChapterFileByNumber,
  getForeshadowingWatermark,
  loadForeshadowingTracker,
  saveForeshadowingTracker,
  type Foreshadowing,
  type ForeshadowingStore,
} from "@/lib/novel"
import {
  FORESHADOWING_MAX_ITEMS,
  abandonForeshadowingInItems,
  addForeshadowingToItems,
  bucketForeshadowings,
  buildForeshadowingStore,
  createEmptyFormDraft,
  deleteForeshadowingFromItems,
  filterForeshadowings,
  filterForeshadowingsByChapterRange,
  foreshadowingToFormDraft,
  groupForeshadowingsByChapter,
  isForeshadowingAtCapacity,
  resolveForeshadowingInItems,
  safeArray,
  updateForeshadowingInItems,
  type ForeshadowingFilterBucket,
  type ForeshadowingFormDraft,
} from "./foreshadowing-helpers"
import {
  ForeshadowingCard,
  ForeshadowingEditorForm,
  ForeshadowingFilterBar,
  ForeshadowingGanttChart,
} from "./foreshadowing-widgets"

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

type FormMode =
  | { kind: "create" }
  | { kind: "edit"; itemId: string }
  | null

export function ForeshadowingPanel({
  loader = loadForeshadowingTracker,
  saver = saveForeshadowingTracker,
}: ForeshadowingPanelProps = {}) {
  const { t } = useTranslation()
  const project = useWikiStore((s) => s.project)
  const dataVersion = useWikiStore((s) => s.dataVersion)
  const setSelectedFile = useWikiStore((s) => s.setSelectedFile)
  const bumpDataVersion = useWikiStore((s) => s.bumpDataVersion)

  const [store, setStore] = useState<ForeshadowingStore | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [reloadNonce, setReloadNonce] = useState(0)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [capacityBlocked, setCapacityBlocked] = useState(false)
  const [rangeFrom, setRangeFrom] = useState("")
  const [rangeTo, setRangeTo] = useState("")
  const [filterBucket, setFilterBucket] = useState<ForeshadowingFilterBucket>("all")
  const [formMode, setFormMode] = useState<FormMode>(null)

  const projectPath = project ? normalizePath(project.path) : null

  // Check #15 异步安全守卫：防止卸载后写状态、切换项目后旧写回污染新项目、或连点并发写盘
  const mountedRef = useRef(true)
  const activeProjectPathRef = useRef<string | null>(projectPath)
  activeProjectPathRef.current = projectPath
  const contextEpochRef = useRef(0)
  const savingRef = useRef(false)
  const loadedPathRef = useRef<string | null>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      contextEpochRef.current += 1
    }
  }, [])

  // 项目切换时强制重置编辑表单、错误态与并发锁，防止跨项目串态
  useEffect(() => {
    savingRef.current = false
    setSaving(false)
    setSaveError(null)
    setCapacityBlocked(false)
    setFormMode(null)
    setFilterBucket("all")
    return () => {
      contextEpochRef.current += 1
    }
  }, [projectPath])

  // dataVersion 监听: chapter-ingest / panel 保存后 bumpDataVersion 自动刷新；
  // cancelled + epoch 双重守卫避免旧项目或卸载后请求覆写新状态。
  useEffect(() => {
    if (!projectPath) {
      loadedPathRef.current = null
      setStore(null)
      setLoadError(null)
      setLoading(false)
      return
    }
    let cancelled = false
    const startEpoch = contextEpochRef.current
    const isProjectSwitch = loadedPathRef.current !== projectPath
    if (isProjectSwitch) {
      setStore(null)
      setLoading(true)
    }
    setLoadError(null)

    void loader(projectPath)
      .then((s) => {
        if (!cancelled && mountedRef.current && contextEpochRef.current === startEpoch) {
          loadedPathRef.current = projectPath
          setStore(s)
          setLoadError(null)
        }
      })
      .catch((err: unknown) => {
        if (!cancelled && mountedRef.current && contextEpochRef.current === startEpoch) {
          loadedPathRef.current = projectPath
          setStore(null)
          setLoadError(toErrorMessage(err))
        }
      })
      .finally(() => {
        if (!cancelled && mountedRef.current && contextEpochRef.current === startEpoch) {
          setLoading(false)
        }
      })

    return () => {
      cancelled = true
    }
  }, [loader, projectPath, dataVersion, reloadNonce])

  const persistItems = useCallback(
    async (nextItems: Foreshadowing[]): Promise<boolean> => {
      const targetPath = activeProjectPathRef.current
      if (!targetPath || savingRef.current) return false
      const startEpoch = contextEpochRef.current
      const nextStore = buildForeshadowingStore(nextItems)
      savingRef.current = true
      setSaving(true)
      setSaveError(null)
      try {
        await saver(targetPath, nextStore)
        if (
          !mountedRef.current ||
          contextEpochRef.current !== startEpoch ||
          activeProjectPathRef.current !== targetPath
        ) {
          return false
        }
        setStore(nextStore)
        setCapacityBlocked(false)
        bumpDataVersion?.()
        return true
      } catch (err: unknown) {
        if (
          !mountedRef.current ||
          contextEpochRef.current !== startEpoch ||
          activeProjectPathRef.current !== targetPath
        ) {
          return false
        }
        setSaveError(toErrorMessage(err))
        return false
      } finally {
        if (mountedRef.current && contextEpochRef.current === startEpoch) {
          savingRef.current = false
          setSaving(false)
        }
      }
    },
    [saver, bumpDataVersion],
  )

  const handleOpenChapter = useCallback(
    async (chapterNumber: number) => {
      /* v8 ignore next -- 台账 foreshadowing-panel.tsx：组件在 `if (!project)` 走空态，章节行不存在即不可点 */
      if (!projectPath) return
      const path = await findChapterFileByNumber(projectPath, chapterNumber)
      if (path && mountedRef.current && activeProjectPathRef.current === projectPath) {
        setSelectedFile(path)
      }
    },
    [projectPath, setSelectedFile],
  )

  const allItems = useMemo(() => [...safeArray(store?.items)], [store?.items])
  const atCapacity = isForeshadowingAtCapacity(allItems)
  const visibleItems = useMemo(
    () => filterForeshadowingsByChapterRange(allItems, rangeFrom, rangeTo),
    [allItems, rangeFrom, rangeTo],
  )
  const visibleBuckets = useMemo(() => bucketForeshadowings(visibleItems), [visibleItems])
  const filteredItems = useMemo(
    () => filterForeshadowings(visibleItems, filterBucket),
    [visibleItems, filterBucket],
  )
  const createDefaultDraft = useMemo(
    () => createEmptyFormDraft(getForeshadowingWatermark(allItems)),
    [allItems],
  )

  const handleClickAdd = () => {
    if (saving || loadError || !store) return
    if (atCapacity) {
      setCapacityBlocked(true)
      setFormMode(null)
      return
    }
    setCapacityBlocked(false)
    setSaveError(null)
    setFormMode({ kind: "create" })
  }

  const handleCreateSubmit = async (draft: ForeshadowingFormDraft): Promise<boolean> => {
    if (isForeshadowingAtCapacity(allItems)) {
      setCapacityBlocked(true)
      return false
    }
    const result = addForeshadowingToItems(allItems, draft)
    if (!result.ok) {
      if (result.code === "capacityExceeded") setCapacityBlocked(true)
      return false
    }
    const ok = await persistItems(result.value.items)
    if (ok) {
      setFormMode(null)
    }
    return ok
  }

  const handleEditSubmit = async (id: string, draft: ForeshadowingFormDraft): Promise<boolean> => {
    const result = updateForeshadowingInItems(allItems, id, draft)
    if (!result.ok) {
      setSaveError(t(`novel.foreshadowing.validation.${result.code}`))
      return false
    }
    const ok = await persistItems(result.value.items)
    if (ok) {
      setFormMode(null)
    }
    return ok
  }

  const handleResolveItem = async (id: string): Promise<void> => {
    const result = resolveForeshadowingInItems(allItems, id)
    if (!result.ok) {
      setSaveError(t(`novel.foreshadowing.validation.${result.code}`))
      return
    }
    const ok = await persistItems(result.value.items)
    if (ok && formMode?.kind === "edit" && formMode.itemId === id) {
      setFormMode(null)
    }
  }

  const handleAbandonItem = async (id: string): Promise<void> => {
    const result = abandonForeshadowingInItems(allItems, id)
    if (!result.ok) {
      setSaveError(t(`novel.foreshadowing.validation.${result.code}`))
      return
    }
    const ok = await persistItems(result.value.items)
    if (ok && formMode?.kind === "edit" && formMode.itemId === id) {
      setFormMode(null)
    }
  }

  const handleDeleteItem = async (id: string): Promise<void> => {
    const result = deleteForeshadowingFromItems(allItems, id)
    if (!result.ok) {
      setSaveError(t(`novel.foreshadowing.validation.${result.code}`))
      return
    }
    const ok = await persistItems(result.value.items)
    if (ok && formMode?.kind === "edit" && formMode.itemId === id) {
      setFormMode(null)
    }
  }

  // 无项目不再静默消失（显式空态）
  if (!projectPath) {
    return (
      <div className="flex items-start p-3" data-testid="foreshadowing-panel-no-project">
        <p className="text-xs text-muted-foreground">{t("novel.foreshadowing.empty")}</p>
      </div>
    )
  }

  const unresolved = visibleBuckets.unresolved
  const resolved = visibleBuckets.resolved
  const abandoned = visibleBuckets.abandoned

  const showUnresolved = filterBucket === "all" || filterBucket === "unresolved"
  const showResolved = filterBucket === "all" || filterBucket === "resolved"
  const showAbandoned = filterBucket === "all" || filterBucket === "abandoned"

  const unresolvedGroups = groupForeshadowingsByChapter(unresolved, (item) => item.plantedChapter)
  const resolvedGroups = groupForeshadowingsByChapter(resolved, (item) => item.resolvedChapter)
  const abandonedGroups = groupForeshadowingsByChapter(abandoned, (item) => item.plantedChapter)

  const safeUnresolvedGroups = Array.isArray(unresolvedGroups) ? unresolvedGroups : undefined
  const safeResolvedGroups = Array.isArray(resolvedGroups) ? resolvedGroups : undefined
  const safeAbandonedGroups = Array.isArray(abandonedGroups) ? abandonedGroups : undefined

  return (
    <div className="flex flex-col" data-testid="foreshadowing-panel">
      <div className="border-b px-3 py-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <Lightbulb
              className={`h-4 w-4 shrink-0 ${
                unresolved.length > 0 ? "text-warning fill-warning/30" : "text-muted-foreground"
              }`}
              aria-hidden="true"
            />
            <h2 className="truncate text-sm font-semibold">{t("novel.foreshadowing.title")}</h2>
          </div>
          <button
            type="button"
            disabled={saving || Boolean(loadError) || !store}
            aria-disabled={atCapacity}
            aria-label={t("novel.foreshadowing.add")}
            data-testid="foreshadowing-add-btn"
            onClick={handleClickAdd}
            className={`inline-flex shrink-0 items-center gap-1 rounded border border-border bg-background px-2 py-1 text-xs font-medium hover:bg-muted/40 disabled:opacity-50 ${
              atCapacity ? "cursor-not-allowed opacity-50" : ""
            }`}
          >
            <Plus className="h-3 w-3" aria-hidden="true" />
            <span>{t("novel.foreshadowing.add")}</span>
          </button>
        </div>

        <div className="mt-2 flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
          <span>{t("novel.range.from", { defaultValue: "起" })}</span>
          <input
            type="number"
            value={rangeFrom}
            onChange={(e) => setRangeFrom(e.target.value)}
            placeholder="1"
            aria-label={t("novel.range.from", { defaultValue: "起" })}
            className="w-14 rounded border bg-background px-1 py-0.5"
          />
          <span>{t("novel.range.to", { defaultValue: "止" })}</span>
          <input
            type="number"
            value={rangeTo}
            onChange={(e) => setRangeTo(e.target.value)}
            placeholder="∞"
            aria-label={t("novel.range.to", { defaultValue: "止" })}
            className="w-14 rounded border bg-background px-1 py-0.5"
          />
        </div>
      </div>

      <div className="space-y-2.5 p-3">
        {loading ? (
          <div className="space-y-2" role="status" aria-label={t("novel.foreshadowing.loading")}>
            <div className="skeleton-bar h-16 w-full rounded-md" />
            <div className="skeleton-bar h-16 w-full rounded-md" />
            <div className="skeleton-bar h-16 w-3/4 rounded-md" />
          </div>
        ) : loadError || !store ? (
          <div className="flex flex-col items-center justify-center gap-2 py-8 text-center text-sm text-muted-foreground">
            <Lightbulb className="h-8 w-8 shrink-0 text-warning/40" aria-hidden="true" />
            <p>{t("novel.foreshadowing.noData")}</p>
            {loadError ? (
              <p className="flex items-center gap-1 text-xs text-destructive" data-testid="foreshadowing-load-error">
                <CircleAlert className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>{t("novel.foreshadowing.loadFailed", { error: loadError })}</span>
              </p>
            ) : null}
            {loadError ? (
              <button
                type="button"
                aria-label={t("novel.foreshadowing.retry")}
                data-testid="foreshadowing-retry-btn"
                onClick={() => setReloadNonce((n) => n + 1)}
                className="inline-flex items-center gap-1 rounded border border-border bg-background px-2 py-1 text-xs hover:bg-muted/40"
              >
                <RotateCcw className="h-3 w-3" aria-hidden="true" />
                <span>{t("novel.foreshadowing.retry")}</span>
              </button>
            ) : null}
          </div>
        ) : (
          <>
            {atCapacity ? (
              <div
                role="alert"
                data-testid="foreshadowing-capacity-limit"
                className="rounded-md border border-warning/50 bg-warning/10 px-2.5 py-1.5 text-xs text-warning-foreground"
              >
                {t("novel.foreshadowing.capacityLimitReached", {
                  count: allItems.length,
                  max: FORESHADOWING_MAX_ITEMS,
                })}
              </div>
            ) : null}

            {capacityBlocked ? (
              <p
                role="alert"
                data-testid="foreshadowing-capacity-error"
                className="rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive"
              >
                {t("novel.foreshadowing.validation.capacityExceeded")}
              </p>
            ) : null}

            {saveError ? (
              <p
                role="alert"
                data-testid="foreshadowing-save-error"
                className="rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive"
              >
                {t("novel.foreshadowing.saveFailed", { error: saveError })}
              </p>
            ) : null}

            {formMode?.kind === "create" ? (
              <ForeshadowingEditorForm
                mode="create"
                initialDraft={createDefaultDraft}
                resetKey={`create-${projectPath}`}
                existingItems={allItems}
                saving={saving}
                onSubmit={handleCreateSubmit}
                onCancel={() => setFormMode(null)}
              />
            ) : null}

            {allItems.length === 0 ? (
              <div className="flex flex-col items-center justify-center gap-2 py-6 text-center text-sm text-muted-foreground">
                <Lightbulb className="h-8 w-8 shrink-0 text-warning/40" aria-hidden="true" />
                <p>{t("novel.foreshadowing.noData")}</p>
                <p className="text-xs italic">{t("novel.foreshadowing.noDataHint")}</p>
              </div>
            ) : (
              <div className="space-y-3">
                <div className="text-xs text-muted-foreground">
                  {t("novel.foreshadowing.summary", {
                    total: allItems.length,
                    unresolved: unresolved.length,
                    resolved: resolved.length,
                  })}
                </div>

                <ForeshadowingFilterBar
                  activeFilter={filterBucket}
                  buckets={visibleBuckets}
                  onSelectFilter={setFilterBucket}
                />

                {filteredItems.length === 0 ? (
                  <p
                    className="rounded-md border border-dashed px-2.5 py-3 text-center text-xs text-muted-foreground"
                    data-testid="foreshadowing-filtered-empty"
                  >
                    {t("novel.foreshadowing.filteredEmpty")}
                  </p>
                ) : (
                  <>
                    <ForeshadowingGanttChart items={filteredItems} />

                    {showUnresolved && unresolved.length > 0 && (
                      <div>
                        <h3 className="mb-2 text-xs font-semibold text-warning-foreground">
                          {t("novel.foreshadowing.unresolved")} ({unresolved.length})
                        </h3>
                        <div className="space-y-3">
                          {safeUnresolvedGroups?.map((group) => {
                            const groupItems = Array.isArray(group.items) ? group.items : undefined
                            return (
                              <div key={group.chapter ?? "?"} className="space-y-2">
                                <button
                                  type="button"
                                  onClick={() => {
                                    if (typeof group.chapter === "number") {
                                      void handleOpenChapter(group.chapter)
                                    }
                                  }}
                                  aria-label={t("novel.foreshadowing.plantedAt", {
                                    chapter: group.chapter ?? "?",
                                  })}
                                  title={
                                    typeof group.chapter === "number"
                                      ? t("novel.foreshadowing.openPlanted", {
                                          num: group.chapter,
                                          defaultValue: `打开第${group.chapter}章`,
                                        })
                                      : undefined
                                  }
                                  className="border-0 bg-transparent p-0 text-left text-xs text-muted-foreground hover:underline"
                                >
                                  {t("novel.foreshadowing.plantedAt", {
                                    chapter: group.chapter ?? "?",
                                  })}
                                </button>
                                {groupItems?.map((f) => (
                                  <ForeshadowingCard
                                    key={f.id}
                                    item={f}
                                    saving={saving}
                                    isEditing={formMode?.kind === "edit" && formMode.itemId === f.id}
                                    existingItems={allItems}
                                    initialEditDraft={foreshadowingToFormDraft(f)}
                                    onStartEdit={(item) => {
                                      setSaveError(null)
                                      setFormMode({ kind: "edit", itemId: item.id })
                                    }}
                                    onCancelEdit={() => setFormMode(null)}
                                    onSubmitEdit={handleEditSubmit}
                                    onResolve={handleResolveItem}
                                    onAbandon={handleAbandonItem}
                                    onDelete={handleDeleteItem}
                                  />
                                ))}
                              </div>
                            )
                          })}
                        </div>
                      </div>
                    )}

                    {showResolved && resolved.length > 0 && (
                      <div>
                        <h3 className="mb-2 text-xs font-semibold text-success-foreground">
                          {t("novel.foreshadowing.resolved")} ({resolved.length})
                        </h3>
                        <div className="space-y-3">
                          {safeResolvedGroups?.map((group) => {
                            const groupItems = Array.isArray(group.items) ? group.items : undefined
                            return (
                              <div key={group.chapter ?? "?"} className="space-y-2">
                                <button
                                  type="button"
                                  onClick={() => {
                                    if (typeof group.chapter === "number") {
                                      void handleOpenChapter(group.chapter)
                                    }
                                  }}
                                  aria-label={t("novel.foreshadowing.resolvedAt", {
                                    chapter: group.chapter ?? "?",
                                  })}
                                  title={
                                    typeof group.chapter === "number"
                                      ? t("novel.foreshadowing.openResolved", {
                                          num: group.chapter,
                                          defaultValue: `打开第${group.chapter}章`,
                                        })
                                      : undefined
                                  }
                                  className="border-0 bg-transparent p-0 text-left text-xs text-muted-foreground hover:underline"
                                >
                                  {t("novel.foreshadowing.resolvedAt", {
                                    chapter: group.chapter ?? "?",
                                  })}
                                </button>
                                {groupItems?.map((f) => (
                                  <ForeshadowingCard
                                    key={f.id}
                                    item={f}
                                    saving={saving}
                                    isEditing={formMode?.kind === "edit" && formMode.itemId === f.id}
                                    existingItems={allItems}
                                    initialEditDraft={foreshadowingToFormDraft(f)}
                                    onStartEdit={(item) => {
                                      setSaveError(null)
                                      setFormMode({ kind: "edit", itemId: item.id })
                                    }}
                                    onCancelEdit={() => setFormMode(null)}
                                    onSubmitEdit={handleEditSubmit}
                                    onResolve={handleResolveItem}
                                    onAbandon={handleAbandonItem}
                                    onDelete={handleDeleteItem}
                                  />
                                ))}
                              </div>
                            )
                          })}
                        </div>
                      </div>
                    )}

                    {showAbandoned && abandoned.length > 0 && (
                      <div data-testid="foreshadowing-abandoned-section">
                        <h3 className="mb-2 text-xs font-semibold text-muted-foreground">
                          {t("novel.foreshadowing.abandoned")} ({abandoned.length})
                        </h3>
                        <div className="space-y-3">
                          {safeAbandonedGroups?.map((group) => {
                            const groupItems = Array.isArray(group.items) ? group.items : undefined
                            return (
                              <div key={group.chapter ?? "?"} className="space-y-2">
                                <button
                                  type="button"
                                  onClick={() => {
                                    if (typeof group.chapter === "number") {
                                      void handleOpenChapter(group.chapter)
                                    }
                                  }}
                                  aria-label={t("novel.foreshadowing.plantedAt", {
                                    chapter: group.chapter ?? "?",
                                  })}
                                  title={
                                    typeof group.chapter === "number"
                                      ? t("novel.foreshadowing.openPlanted", {
                                          num: group.chapter,
                                          defaultValue: `打开第${group.chapter}章`,
                                        })
                                      : undefined
                                  }
                                  className="border-0 bg-transparent p-0 text-left text-xs text-muted-foreground hover:underline"
                                >
                                  {t("novel.foreshadowing.plantedAt", {
                                    chapter: group.chapter ?? "?",
                                  })}
                                </button>
                                {groupItems?.map((f) => (
                                  <ForeshadowingCard
                                    key={f.id}
                                    item={f}
                                    saving={saving}
                                    isEditing={formMode?.kind === "edit" && formMode.itemId === f.id}
                                    existingItems={allItems}
                                    initialEditDraft={foreshadowingToFormDraft(f)}
                                    onStartEdit={(item) => {
                                      setSaveError(null)
                                      setFormMode({ kind: "edit", itemId: item.id })
                                    }}
                                    onCancelEdit={() => setFormMode(null)}
                                    onSubmitEdit={handleEditSubmit}
                                    onResolve={handleResolveItem}
                                    onAbandon={handleAbandonItem}
                                    onDelete={handleDeleteItem}
                                  />
                                ))}
                              </div>
                            )
                          })}
                        </div>
                      </div>
                    )}
                  </>
                )}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  )
}
