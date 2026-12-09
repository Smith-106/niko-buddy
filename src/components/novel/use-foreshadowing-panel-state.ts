import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react"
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

/** 管理伏笔数据的异步加载、项目切换重置、epoch 并发守卫与单写手落盘。 */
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

  const mountedRef = useRef(true)
  const activeProjectPathRef = useRef<string | null>(projectPath)
  const contextEpochRef = useRef(0)
  const savingRef = useRef(false)
  const loadedPathRef = useRef<string | null>(null)
  const onResetUiRef = useRef(onResetUi)

  useEffect(() => {
    activeProjectPathRef.current = projectPath
    onResetUiRef.current = onResetUi
  }, [projectPath, onResetUi])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      contextEpochRef.current += 1
    }
  }, [])

  useEffect(() => {
    savingRef.current = false
    setSaving(false)
    setSaveError(null)
    setCapacityBlocked(false)
    onResetUiRef.current()
    return () => {
      contextEpochRef.current += 1
    }
  }, [projectPath])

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
    if (loadedPathRef.current !== projectPath) {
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
        logger.warn("ForeshadowingPanel", "Failed to load foreshadowing tracker", {
          projectPath,
          error: toErrorMessage(err),
        })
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

  const persistItems = useCallback(async (nextItems: Foreshadowing[]): Promise<boolean> => {
    const targetPath = activeProjectPathRef.current
    if (!targetPath || savingRef.current) return false
    const startEpoch = contextEpochRef.current
    const nextStore = buildForeshadowingStore(nextItems)
    savingRef.current = true
    setSaving(true)
    setSaveError(null)
    try {
      await saver(targetPath, nextStore)
      if (!mountedRef.current || contextEpochRef.current !== startEpoch || activeProjectPathRef.current !== targetPath) {
        return false
      }
      setStore(nextStore)
      setCapacityBlocked(false)
      bumpDataVersion?.()
      return true
    } catch (err: unknown) {
      if (!mountedRef.current || contextEpochRef.current !== startEpoch || activeProjectPathRef.current !== targetPath) {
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
  }, [saver, bumpDataVersion])

  return {
    store,
    loading,
    loadError,
    saving,
    saveError,
    capacityBlocked,
    mountedRef,
    activeProjectPathRef,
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
  persistItems: (nextItems: Foreshadowing[]) => Promise<boolean>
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
    const working = cloneStoreForCleanup(allItems)
    applyCleanupIssue(working, issue, { chapter: getForeshadowingWatermark(allItems) })
    const ok = await persistItems(working.items)
    if (!ok) return
    const nextWatermark = getForeshadowingWatermark(working.items)
    setCleanupIssues(ruleBasedCleanupIssues(working.items.map(toForeshadowingSummary), nextWatermark))
    setCleanupNotice(null)
  }

  const handleBulkCleanup = async (): Promise<void> => {
    const deleteIds = cleanupIssues.filter((issue) => issue.kind === "noise").flatMap((issue) => issue.ids)
    const abandonIds = cleanupIssues.filter((issue) => issue.kind === "stale").flatMap((issue) => issue.ids)
    const working = cloneStoreForCleanup(allItems)
    const summary = applyBulkDeleteAndAbandon(working, {
      deleteIds,
      abandonIds,
      chapter: getForeshadowingWatermark(allItems),
    })
    const ok = await persistItems(working.items)
    if (!ok) return
    const nextWatermark = getForeshadowingWatermark(working.items)
    setCleanupIssues(ruleBasedCleanupIssues(working.items.map(toForeshadowingSummary), nextWatermark))
    setCleanupNotice(
      t("novel.foreshadowing.cleanup.bulkDone", {
        deleted: summary.deleted,
        abandoned: summary.abandoned,
      }),
    )
  }

  return { handleRunCleanupScan, handleApplyCleanupIssue, handleBulkCleanup }
}

/** 构造伏笔新增、编辑、回收、废弃与删除动作。 */
export function createForeshadowingCrudActions(params: {
  allItems: Foreshadowing[]
  atCapacity: boolean
  saving: boolean
  loadError: string | null
  hasStore: boolean
  formMode: ForeshadowingFormMode
  t: TFunction
  persistItems: (nextItems: Foreshadowing[]) => Promise<boolean>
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
    const result = addForeshadowingToItems(allItems, draft)
    if (!result.ok) {
      if (result.code === "capacityExceeded") {
        setSaveError(null)
        setCapacityBlocked(true)
      } else {
        setSaveError(t(`novel.foreshadowing.validation.${result.code}`))
      }
      return false
    }
    const ok = await persistItems(result.value.items)
    if (ok) setFormMode(null)
    return ok
  }

  const handleEditSubmit = async (id: string, draft: ForeshadowingFormDraft): Promise<boolean> => {
    const result = updateForeshadowingInItems(allItems, id, draft)
    if (!result.ok) {
      setSaveError(t(`novel.foreshadowing.validation.${result.code}`))
      return false
    }
    const ok = await persistItems(result.value.items)
    if (ok) setFormMode(null)
    return ok
  }

  const runItemMutation = async (
    id: string,
    mutate: (
      items: Foreshadowing[],
      targetId: string,
    ) => ReturnType<typeof resolveForeshadowingInItems> | ReturnType<typeof deleteForeshadowingFromItems>,
  ): Promise<void> => {
    const result = mutate(allItems, id)
    if (!result.ok) {
      setSaveError(t(`novel.foreshadowing.validation.${result.code}`))
      return
    }
    const ok = await persistItems(result.value.items)
    if (ok && formMode?.kind === "edit" && formMode.itemId === id) {
      setFormMode(null)
    }
  }

  return {
    handleClickAdd,
    handleCancelForm,
    handleCreateSubmit,
    handleEditSubmit,
    handleResolveItem: (id: string) => runItemMutation(id, resolveForeshadowingInItems),
    handleAbandonItem: (id: string) => runItemMutation(id, abandonForeshadowingInItems),
    handleDeleteItem: (id: string) => runItemMutation(id, deleteForeshadowingFromItems),
  }
}
