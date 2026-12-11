import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from "react"
import type { TFunction } from "i18next"
import { logger, toErrorMessage } from "@/lib/utils"
import {
  applyBulkDeleteAndAbandon,
  applyCleanupIssue,
  getForeshadowingWatermark,
  ruleBasedCleanupIssues,
  toForeshadowingSummary,
} from "@/lib/novel"
import type { CleanupIssue, Foreshadowing, ForeshadowingStore } from "@/lib/novel/memory"
import {
  abandonForeshadowingInItems,
  addForeshadowingToItems,
  advanceForeshadowingInItems,
  buildForeshadowingStore,
  deleteForeshadowingFromItems,
  isForeshadowingAtCapacity,
  resolveForeshadowingInItems,
  safeArray,
  updateForeshadowingInItems,
  type ForeshadowingFilterBucket,
  type ForeshadowingFormDraft,
} from "./foreshadowing-helpers"

export type ForeshadowingFormMode =
  | { kind: "create" }
  | { kind: "edit"; itemId: string }
  | null

export type ForeshadowingPersistInput =
  | Foreshadowing[]
  | ((latestItems: Foreshadowing[]) => Foreshadowing[] | null)

function cloneStoreForCleanup(items: readonly Foreshadowing[]): ForeshadowingStore {
  return {
    items: items.map((item) => ({
      ...item,
      advancedChapters: [...safeArray(item.advancedChapters)],
      relatedCharacters: [...safeArray(item.relatedCharacters)],
      relatedEvents: [...safeArray(item.relatedEvents)],
    })),
    lastUpdated: "",
  }
}

function resolvePersistTargetItems(
  nextItemsOrUpdater: ForeshadowingPersistInput,
  latestStore: ForeshadowingStore | null,
  currentRev: number,
  expectedRev: number,
): Foreshadowing[] | null {
  if (typeof nextItemsOrUpdater === "function") {
    const latestItems = [...safeArray(latestStore?.items)]
    return nextItemsOrUpdater(latestItems)
  }
  if (currentRev !== expectedRev) {
    return null
  }
  return nextItemsOrUpdater
}

interface StoreSyncRefs {
  readonly mountedRef: MutableRefObject<boolean>
  readonly activeProjectPathRef: MutableRefObject<string | null>
  readonly contextEpochRef: MutableRefObject<number>
  readonly savingRef: MutableRefObject<boolean>
  readonly writingRef: MutableRefObject<boolean>
  readonly loadedPathRef: MutableRefObject<string | null>
  readonly latestStoreRef: MutableRefObject<ForeshadowingStore | null>
  readonly storeRevRef: MutableRefObject<number>
  readonly mutationRevRef: MutableRefObject<number>
  readonly inFlightLoadRef: MutableRefObject<Promise<void> | null>
}

function useStoreSyncRefs(projectPath: string | null): StoreSyncRefs {
  const mountedRef = useRef(true)
  const activeProjectPathRef = useRef<string | null>(projectPath)
  const contextEpochRef = useRef(0)
  const savingRef = useRef(false)
  const writingRef = useRef(false)
  const loadedPathRef = useRef<string | null>(null)
  const latestStoreRef = useRef<ForeshadowingStore | null>(null)
  const storeRevRef = useRef(0)
  const mutationRevRef = useRef(0)
  const inFlightLoadRef = useRef<Promise<void> | null>(null)
  return useRef<StoreSyncRefs>({
    mountedRef,
    activeProjectPathRef,
    contextEpochRef,
    savingRef,
    writingRef,
    loadedPathRef,
    latestStoreRef,
    storeRevRef,
    mutationRevRef,
    inFlightLoadRef,
  }).current
}

function useForeshadowingLoadEffect(params: {
  projectPath: string | null
  dataVersion: number
  reloadNonce: number
  loader: (projectPath: string) => Promise<ForeshadowingStore>
  refs: StoreSyncRefs
  setStore: (next: ForeshadowingStore | null) => void
  setLoadError: (err: string | null) => void
  setLoading: (loading: boolean) => void
}) {
  const { projectPath, dataVersion, reloadNonce, loader, refs, setStore, setLoadError, setLoading } =
    params

  useEffect(() => {
    if (!projectPath) {
      refs.loadedPathRef.current = null
      refs.latestStoreRef.current = null
      refs.inFlightLoadRef.current = null
      setStore(null)
      setLoadError(null)
      setLoading(false)
      return
    }
    let cancelled = false
    const startEpoch = refs.contextEpochRef.current
    const startMutationRev = refs.mutationRevRef.current
    if (refs.loadedPathRef.current !== projectPath) {
      refs.latestStoreRef.current = null
      setStore(null)
      setLoading(true)
    }
    setLoadError(null)
    const canApplyLoad = () =>
      !cancelled &&
      refs.mountedRef.current &&
      refs.contextEpochRef.current === startEpoch &&
      !refs.writingRef.current &&
      refs.mutationRevRef.current === startMutationRev

    const loadPromise = loader(projectPath)
      .then((s) => {
        if (!canApplyLoad()) return
        refs.loadedPathRef.current = projectPath
        refs.latestStoreRef.current = s
        refs.storeRevRef.current += 1
        setStore(s)
        setLoadError(null)
      })
      .catch((err: unknown) => {
        logger.warn("ForeshadowingPanel", "Failed to load foreshadowing tracker", {
          projectPath,
          error: toErrorMessage(err),
        })
        if (!canApplyLoad()) return
        refs.loadedPathRef.current = projectPath
        refs.latestStoreRef.current = null
        refs.storeRevRef.current += 1
        setStore(null)
        setLoadError(toErrorMessage(err))
      })
      .finally(() => {
        if (refs.inFlightLoadRef.current === loadPromise) refs.inFlightLoadRef.current = null
        if (!cancelled && refs.mountedRef.current && refs.contextEpochRef.current === startEpoch) {
          setLoading(false)
        }
      })
    refs.inFlightLoadRef.current = loadPromise
    return () => {
      cancelled = true
      if (refs.inFlightLoadRef.current === loadPromise) refs.inFlightLoadRef.current = null
    }
  }, [loader, projectPath, dataVersion, reloadNonce, refs, setLoadError, setLoading, setStore])
}

/** 管理伏笔数据的异步加载、项目切换重置、epoch/revision 并发守卫与单写手落盘。 */
export function useForeshadowingStoreSync(params: {
  projectPath: string | null
  dataVersion: number
  loader: (projectPath: string) => Promise<ForeshadowingStore>
  saver: (projectPath: string, store: ForeshadowingStore) => Promise<void>
  bumpDataVersion?: () => void
  onResetUi: () => void
}) {
  const { projectPath, dataVersion, loader, saver, bumpDataVersion, onResetUi } = params
  const [store, setStore] = useState<ForeshadowingStore | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [reloadNonce, setReloadNonce] = useState(0)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [capacityBlocked, setCapacityBlocked] = useState(false)

  const refs = useStoreSyncRefs(projectPath)
  const onResetUiRef = useRef(onResetUi)

  useEffect(() => {
    refs.activeProjectPathRef.current = projectPath
    onResetUiRef.current = onResetUi
  }, [projectPath, onResetUi, refs])

  useEffect(() => {
    refs.mountedRef.current = true
    return () => {
      refs.mountedRef.current = false
      refs.contextEpochRef.current += 1
      refs.mutationRevRef.current += 1
      refs.inFlightLoadRef.current = null
    }
  }, [refs])

  useEffect(() => {
    refs.savingRef.current = false
    refs.writingRef.current = false
    refs.latestStoreRef.current = null
    refs.inFlightLoadRef.current = null
    refs.storeRevRef.current += 1
    refs.mutationRevRef.current += 1
    setSaving(false)
    setSaveError(null)
    setCapacityBlocked(false)
    onResetUiRef.current()
    return () => {
      refs.contextEpochRef.current += 1
    }
  }, [projectPath, refs])

  useForeshadowingLoadEffect({
    projectPath,
    dataVersion,
    reloadNonce,
    loader,
    refs,
    setStore,
    setLoadError,
    setLoading,
  })

  const persistItems = useCallback(
    async (
      nextItemsOrUpdater: ForeshadowingPersistInput,
      expectedRevision?: number,
    ): Promise<boolean> => {
      const targetPath = refs.activeProjectPathRef.current
      if (!targetPath || refs.savingRef.current) return false
      const startEpoch = refs.contextEpochRef.current
      const startStoreRev = expectedRevision ?? refs.storeRevRef.current
      const isCurrentContext = () =>
        refs.mountedRef.current &&
        refs.contextEpochRef.current === startEpoch &&
        refs.activeProjectPathRef.current === targetPath

      refs.savingRef.current = true
      setSaving(true)
      setSaveError(null)
      try {
        // 若存在在途后台重载，先等待重载落地，再基于最新快照重算或拦截陈旧数组写入
        const pendingLoad = refs.inFlightLoadRef.current
        if (pendingLoad) {
          await pendingLoad
          if (!isCurrentContext() || !refs.latestStoreRef.current) return false
        }
        const resolvedItems = resolvePersistTargetItems(
          nextItemsOrUpdater,
          refs.latestStoreRef.current,
          refs.storeRevRef.current,
          startStoreRev,
        )
        if (!resolvedItems) return false

        const nextStore = buildForeshadowingStore(resolvedItems)
        refs.writingRef.current = true
        refs.mutationRevRef.current += 1
        await saver(targetPath, nextStore)
        if (!isCurrentContext()) return false

        refs.mutationRevRef.current += 1
        refs.storeRevRef.current += 1
        refs.latestStoreRef.current = nextStore
        setStore(nextStore)
        setCapacityBlocked(false)
        bumpDataVersion?.()
        return true
      } catch (err: unknown) {
        if (!isCurrentContext()) return false
        setSaveError(toErrorMessage(err))
        return false
      } finally {
        if (refs.contextEpochRef.current === startEpoch) {
          refs.writingRef.current = false
          refs.savingRef.current = false
        }
        if (refs.mountedRef.current && refs.contextEpochRef.current === startEpoch) setSaving(false)
      }
    },
    [saver, bumpDataVersion, refs],
  )

  return {
    store,
    loading,
    loadError,
    saving,
    saveError,
    capacityBlocked,
    mountedRef: refs.mountedRef,
    activeProjectPathRef: refs.activeProjectPathRef,
    setSaveError,
    setCapacityBlocked,
    retryLoad: () => setReloadNonce((n) => n + 1),
    persistItems,
  }
}

/** 构造规则清理扫描、单项应用与批量清理动作。 */
export function createForeshadowingCleanupActions(params: {
  allItems: Foreshadowing[]
  cleanupIssues: CleanupIssue[]
  t: TFunction
  persistItems: (nextItems: ForeshadowingPersistInput, expectedRevision?: number) => Promise<boolean>
  setCleanupOpen: Dispatch<SetStateAction<boolean>>
  setCleanupIssues: Dispatch<SetStateAction<CleanupIssue[]>>
  setCleanupNotice: Dispatch<SetStateAction<string | null>>
}) {
  const { allItems, cleanupIssues, t, persistItems, setCleanupOpen, setCleanupIssues, setCleanupNotice } = params

  const handleRunCleanupScan = () => {
    const watermark = getForeshadowingWatermark(allItems)
    const scanned = ruleBasedCleanupIssues(allItems.map(toForeshadowingSummary), watermark)
    setCleanupIssues(scanned)
    setCleanupNotice(null)
    setCleanupOpen(true)
  }

  const handleApplyCleanupIssue = async (issue: CleanupIssue): Promise<void> => {
    let persistedItems: Foreshadowing[] = []
    const ok = await persistItems((latestItems) => {
      const working = cloneStoreForCleanup(latestItems)
      applyCleanupIssue(working, issue, { chapter: getForeshadowingWatermark(latestItems) })
      persistedItems = working.items
      return working.items
    })
    if (!ok) return
    const nextWatermark = getForeshadowingWatermark(persistedItems)
    setCleanupIssues(ruleBasedCleanupIssues(persistedItems.map(toForeshadowingSummary), nextWatermark))
    setCleanupNotice(null)
  }

  const handleBulkCleanup = async (): Promise<void> => {
    const deleteIds = cleanupIssues.filter((issue) => issue.kind === "noise").flatMap((issue) => issue.ids)
    const abandonIds = cleanupIssues.filter((issue) => issue.kind === "stale").flatMap((issue) => issue.ids)
    let persistedItems: Foreshadowing[] = []
    let summary = { deleted: 0, abandoned: 0 }
    const ok = await persistItems((latestItems) => {
      const working = cloneStoreForCleanup(latestItems)
      summary = applyBulkDeleteAndAbandon(working, {
        deleteIds,
        abandonIds,
        chapter: getForeshadowingWatermark(latestItems),
      })
      persistedItems = working.items
      return working.items
    })
    if (!ok) return
    const nextWatermark = getForeshadowingWatermark(persistedItems)
    setCleanupIssues(ruleBasedCleanupIssues(persistedItems.map(toForeshadowingSummary), nextWatermark))
    setCleanupNotice(
      t("novel.foreshadowing.cleanup.bulkDone", {
        deleted: summary.deleted,
        abandoned: summary.abandoned,
      }),
    )
  }

  return { handleRunCleanupScan, handleApplyCleanupIssue, handleBulkCleanup }
}

/** 构造伏笔新增、编辑、推进、回收、废弃与删除动作。 */
export function createForeshadowingCrudActions(params: {
  allItems: Foreshadowing[]
  atCapacity: boolean
  saving: boolean
  loadError: string | null
  hasStore: boolean
  formMode: ForeshadowingFormMode
  t: TFunction
  persistItems: (nextItems: ForeshadowingPersistInput, expectedRevision?: number) => Promise<boolean>
  setSaveError: Dispatch<SetStateAction<string | null>>
  setCapacityBlocked: Dispatch<SetStateAction<boolean>>
  setFormMode: Dispatch<SetStateAction<ForeshadowingFormMode>>
  setFilterBucket?: Dispatch<SetStateAction<ForeshadowingFilterBucket>>
}) {
  const { allItems, atCapacity, saving, loadError, hasStore, formMode, t, persistItems, setSaveError, setCapacityBlocked, setFormMode } = params

  const handleClickAdd = () => {
    if (saving || loadError || !hasStore) return
    if (atCapacity) {
      setSaveError(null)
      setCapacityBlocked(true)
      setFormMode(null)
      return
    }
    setCapacityBlocked(false)
    setSaveError(null)
    setFormMode({ kind: "create" })
  }

  const handleCancelForm = () => {
    setSaveError(null)
    setFormMode(null)
  }

  const handleCreateSubmit = async (draft: ForeshadowingFormDraft): Promise<boolean> => {
    if (isForeshadowingAtCapacity(allItems)) {
      setSaveError(null)
      setCapacityBlocked(true)
      return false
    }
    const ok = await persistItems((latestItems) => {
      if (isForeshadowingAtCapacity(latestItems)) {
        setSaveError(null)
        setCapacityBlocked(true)
        return null
      }
      const result = addForeshadowingToItems(latestItems, draft)
      if (!result.ok) {
        if (result.code === "capacityExceeded") {
          setSaveError(null)
          setCapacityBlocked(true)
        } else {
          setSaveError(t(`novel.foreshadowing.validation.${result.code}`))
        }
        return null
      }
      return result.value.items
    })
    if (ok) setFormMode(null)
    return ok
  }

  const handleEditSubmit = async (id: string, draft: ForeshadowingFormDraft): Promise<boolean> => {
    const ok = await persistItems((latestItems) => {
      const result = updateForeshadowingInItems(latestItems, id, draft)
      if (!result.ok) {
        setSaveError(t(`novel.foreshadowing.validation.${result.code}`))
        return null
      }
      return result.value.items
    })
    if (ok) setFormMode(null)
    return ok
  }

  const runItemMutation = async (
    id: string,
    mutate: (
      items: Foreshadowing[],
      targetId: string,
    ) =>
      | ReturnType<typeof resolveForeshadowingInItems>
      | ReturnType<typeof deleteForeshadowingFromItems>,
  ): Promise<boolean> => {
    const ok = await persistItems((latestItems) => {
      const result = mutate(latestItems, id)
      if (!result.ok) {
        setSaveError(t(`novel.foreshadowing.validation.${result.code}`))
        return null
      }
      return result.value.items
    })
    if (ok && formMode?.kind === "edit" && formMode.itemId === id) {
      setFormMode(null)
    }
    return ok
  }

  return {
    handleClickAdd,
    handleCancelForm,
    handleCreateSubmit,
    handleEditSubmit,
    handleAdvanceItem: (id: string, chapter?: number) =>
      runItemMutation(id, (items, targetId) => advanceForeshadowingInItems(items, targetId, chapter)),
    handleResolveItem: async (id: string): Promise<void> => {
      await runItemMutation(id, resolveForeshadowingInItems)
    },
    handleAbandonItem: async (id: string): Promise<void> => {
      await runItemMutation(id, abandonForeshadowingInItems)
    },
    handleDeleteItem: async (id: string, onSuccess?: () => void): Promise<void> => {
      const ok = await runItemMutation(id, deleteForeshadowingFromItems)
      if (ok) onSuccess?.()
    },
  }
}
