// SPDX-License-Identifier: GPL-3.0-only

import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type MutableRefObject, type RefObject, type SetStateAction } from "react"
import { useTranslation } from "react-i18next"
import { ScrollArea } from "@/components/ui/scroll-area"
import { useWikiStore } from "@/stores/wiki-store"
import { openFileLocation } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { updateFrontmatterFields } from "@/lib/frontmatter"
import { toErrorMessage } from "@/lib/utils"
import { syncWikiFtsAfterWrite } from "@/lib/wiki-fts-sync"
import {
  extractPageOrderFromTitle,
  type WikiPageInfo,
  type KnowledgeTreeProps,
  type CreateMenuState,
} from "./knowledge-tree-helpers"
import { KnowledgeTreeNodes } from "./knowledge-tree-nodes"
import { SidebarChapterFilterBar, useSidebarChapterTreeFilter } from "./sidebar-panel-sections"
import { CreateContextMenu, PageContextMenu } from "./knowledge-tree-menus"
import { useImportProgressStore } from "@/stores/import-progress-store"
import { toast } from "@/lib/toast"
import { getBatchExtractQueue, restoreBatchExtractQueue } from "./sidebar-panel-import"
import type {
  BatchExtractQueueState,
  BatchExtractScopeMode,
  SnapshotScanResult,
} from "@/lib/novel/memory"
import {
  commitRenamePageCore,
  deleteFolderCore,
  deletePageCore,
  executeChapterReorderCore,
  loadWikiTreePages,
  movePageToVolumeCore,
  refreshKnowledgeTreeSubtree,
  useKnowledgeTreeDerived,
  validateAndPrepareRename,
} from "./knowledge-tree-actions"
import {
  BatchExtractDialogBody,
  parseOptionalChapterBound,
  type BatchExtractScopeDialogProps,
} from "./batch-extract-scope-dialog"
import {
  useBatchExtractActions,
  type BatchExtractPreviewData,
  type BatchExtractScanScope,
  type BatchPendingConfirm,
  type BatchRunningAction,
  type SnapshotScannerModule,
} from "./use-batch-extract-dialog"

const EMPTY_PENDING_PAGES: NonNullable<KnowledgeTreeProps["pendingPages"]> = []

export interface KnowledgeCreateRequest {
  kind: "chapter" | "outline" | "volume" | "folder"
  parentDir?: string
}

export type { BatchExtractScopeDialogProps } from "./batch-extract-scope-dialog"
export { RawSourcesSection } from "./raw-sources-section"

function updateChapterNumberContent(content: string, newChapterNumber: number): string {
  return updateFrontmatterFields(
    content,
    { chapter_number: String(newChapterNumber) },
    { createIfMissing: true },
  )
}

type NonNullWikiProject = NonNullable<ReturnType<typeof useWikiStore.getState>["project"]>

interface UseKnowledgeTreeFileOpsParams {
  project: NonNullWikiProject
  filterType: "chapter" | "outline"
  sectionNodes: ReturnType<typeof useWikiStore.getState>["fileTree"]
  armedPath: string | null
  selectedFile: string | null
  setArmedPath: Dispatch<SetStateAction<string | null>>
  setDeletingPath: Dispatch<SetStateAction<string | null>>
  setMoveMenuTarget: Dispatch<SetStateAction<string | null>>
  setPageMenu: Dispatch<SetStateAction<{ path: string; x: number; y: number } | null>>
  setSelectedFile: (path: string | null) => void
  onRemovePendingPage?: (pagePath: string) => void
  loadPages: () => Promise<void>
  setFileTree: ReturnType<typeof useWikiStore.getState>["setFileTree"]
  bumpDataVersion: () => void
}

function useKnowledgeTreeFileOps(params: UseKnowledgeTreeFileOpsParams) {
  const { t } = useTranslation()
  const {
    project, filterType, sectionNodes, armedPath, selectedFile,
    setArmedPath, setDeletingPath, setMoveMenuTarget, setPageMenu,
    setSelectedFile, onRemovePendingPage, loadPages, setFileTree, bumpDataVersion,
  } = params

  const handleMoveToVolume = useCallback(async (sourcePath: string, targetVolumePath: string) => {
    const normalizedSource = normalizePath(sourcePath)
    const fileName = normalizedSource.slice(normalizedSource.lastIndexOf("/") + 1)
    const destPath = normalizePath(`${normalizePath(targetVolumePath)}/${fileName}`)
    /* v8 ignore next -- drag-drop no-op guard when source equals destination path */
    if (normalizedSource === destPath) return

    await movePageToVolumeCore({
      project, normalizedSource, destPath, t, loadPages,
      setFileTree, bumpDataVersion, setSelectedFile, setMoveMenuTarget, setPageMenu,
    })
  }, [project, t, loadPages, setFileTree, bumpDataVersion, setSelectedFile, setMoveMenuTarget, setPageMenu])

  const handleDeleteClick = useCallback(async (pagePath: string) => {
    await deletePageCore({
      project, pagePath, armedPath, filterType, selectedFile,
      setArmedPath, setDeletingPath, setSelectedFile, onRemovePendingPage,
      loadPages, setFileTree, bumpDataVersion,
    })
  }, [project, armedPath, filterType, loadPages, onRemovePendingPage, setFileTree, bumpDataVersion, selectedFile, setSelectedFile, setArmedPath, setDeletingPath])

  const handleDeleteFolder = useCallback(async (folderPath: string) => {
    await deleteFolderCore({
      project, folderPath, filterType, sectionNodes, selectedFile, t,
      setArmedPath, setDeletingPath, setSelectedFile, onRemovePendingPage,
      loadPages, setFileTree, bumpDataVersion,
    })
  }, [project, filterType, sectionNodes, t, loadPages, setFileTree, bumpDataVersion, selectedFile, setSelectedFile, onRemovePendingPage, setArmedPath, setDeletingPath])

  return { handleMoveToVolume, handleDeleteClick, handleDeleteFolder }
}

interface UseKnowledgeTreeRenameParams {
  project: NonNullWikiProject
  effectivePages: WikiPageInfo[]
  resetDragForRename: () => void
  setPageMenu: Dispatch<SetStateAction<{ path: string; x: number; y: number } | null>>
  setMoveMenuTarget: Dispatch<SetStateAction<string | null>>
  setSelectedFile: (path: string | null) => void
  onRemovePendingPage?: (pagePath: string) => void
  loadPages: () => Promise<void>
  setFileTree: ReturnType<typeof useWikiStore.getState>["setFileTree"]
  bumpDataVersion: () => void
}

function useKnowledgeTreeRename(params: UseKnowledgeTreeRenameParams) {
  const { t } = useTranslation()
  const {
    project, effectivePages, resetDragForRename, setPageMenu, setMoveMenuTarget,
    setSelectedFile, onRemovePendingPage, loadPages, setFileTree, bumpDataVersion,
  } = params

  const [renamingPath, setRenamingPath] = useState<string | null>(null)
  const [renameValue, setRenameValue] = useState("")
  const [renameError, setRenameError] = useState<string | null>(null)
  const [renamingBusy, setRenamingBusy] = useState(false)

  const startRenamePage = useCallback((page: WikiPageInfo) => {
    setPageMenu(null)
    setMoveMenuTarget(null)
    resetDragForRename()
    setRenamingPath(page.path)
    setRenameValue(page.title)
    setRenameError(null)
  }, [resetDragForRename, setMoveMenuTarget, setPageMenu])

  const handleRenameValueChange = useCallback((value: string) => {
    setRenameValue(value)
    setRenameError(null)
  }, [])

  const submitRenamePage = useCallback(async () => {
    if (!renamingPath || renamingBusy) return
    const newTitle = renameValue.trim()
    if (!newTitle) {
      setRenamingPath(null)
      setRenameValue("")
      setRenameError(null)
      return
    }

    const current = effectivePages.find((page) => page.path === renamingPath)
    if (!current || current.title === newTitle) {
      setRenamingPath(null)
      setRenameValue("")
      setRenameError(null)
      return
    }

    let keepOpenOnError = false
    setRenameError(null)
    setRenamingBusy(true)
    try {
      const prepared = await validateAndPrepareRename(renamingPath, current, newTitle, effectivePages, t)
      if (prepared.status === "error") {
        keepOpenOnError = true
        setRenameError(prepared.message)
        toast.error(prepared.message)
        return
      }
      const committed = await commitRenamePageCore({
        renamingPath, project, prepared, setSelectedFile, onRemovePendingPage,
      })
      if (!committed) return

      await loadPages()
      await refreshKnowledgeTreeSubtree(project.path, setFileTree)
      bumpDataVersion()
    } catch (error) {
      console.error("[KnowledgeTree] rename failed:", error)
      const msg = t("knowledgeTree.renameFailed", { message: toErrorMessage(error) })
      keepOpenOnError = true
      setRenameError(msg)
      toast.error(msg)
    } finally {
      setRenamingBusy(false)
      if (!keepOpenOnError) {
        setRenamingPath(null)
        setRenameValue("")
        setRenameError(null)
      }
    }
  }, [renamingPath, renamingBusy, renameValue, effectivePages, t, setSelectedFile, onRemovePendingPage, loadPages, project, setFileTree, bumpDataVersion])

  const cancelRenamePage = useCallback(() => {
    if (renamingBusy) return
    setRenamingPath(null)
    setRenameValue("")
    setRenameError(null)
  }, [renamingBusy])

  return {
    renamingPath, renameValue, renameError, renamingBusy,
    startRenamePage, handleRenameValueChange, submitRenamePage, cancelRenamePage,
  }
}

function findDragInsertIndexFromPoint(
  clientX: number,
  clientY: number,
  sortedChapterPages: WikiPageInfo[],
): number | null {
  const target = document.elementFromPoint(clientX, clientY)
  const row = target instanceof HTMLElement ? target.closest<HTMLElement>("[data-page-path]") : null
  const pagePath = row?.dataset.pagePath
  if (!row || !pagePath) return null
  const rowIndex = sortedChapterPages.findIndex((page) => page.path === pagePath)
  if (rowIndex < 0) return null
  const rect = row.getBoundingClientRect()
  return (clientY - rect.top) >= rect.height / 2 ? rowIndex + 1 : rowIndex
}

function attachWindowDragListeners(
  activePointerIdRef: MutableRefObject<number | null>,
  pendingPointerPositionRef: MutableRefObject<{ x: number; y: number }>,
  dragSourceRef: MutableRefObject<string | null>,
  onFinishDrag: () => void,
  onUpdateInsert: (clientX: number, clientY: number) => void,
): () => void {
  const handlePointerFinish = (pointerEvent: PointerEvent) => {
    if (activePointerIdRef.current !== pointerEvent.pointerId) return
    pendingPointerPositionRef.current = { x: pointerEvent.clientX, y: pointerEvent.clientY }
    onFinishDrag()
  }
  const handleGlobalPointerMove = (pointerEvent: PointerEvent) => {
    if (activePointerIdRef.current !== pointerEvent.pointerId) return
    pendingPointerPositionRef.current = { x: pointerEvent.clientX, y: pointerEvent.clientY }
    if (!dragSourceRef.current) return
    onUpdateInsert(pointerEvent.clientX, pointerEvent.clientY)
    pointerEvent.preventDefault()
  }
  window.addEventListener("pointerup", handlePointerFinish)
  window.addEventListener("pointercancel", handlePointerFinish)
  window.addEventListener("pointermove", handleGlobalPointerMove)
  return () => {
    window.removeEventListener("pointerup", handlePointerFinish)
    window.removeEventListener("pointercancel", handlePointerFinish)
    window.removeEventListener("pointermove", handleGlobalPointerMove)
  }
}

interface UseKnowledgeTreeReorderParams {
  project: NonNullWikiProject
  sortedChapterPages: (WikiPageInfo & { type: "chapter" })[]
  loadPages: () => Promise<void>
  setFileTree: ReturnType<typeof useWikiStore.getState>["setFileTree"]
  bumpDataVersion: () => void
}

function useKnowledgeTreeReorder(params: UseKnowledgeTreeReorderParams) {
  const { project, sortedChapterPages, loadPages, setFileTree, bumpDataVersion } = params
  return useCallback(async (sourcePath: string, targetIndex: number) => {
    const sourceIndex = sortedChapterPages.findIndex((page) => page.path === sourcePath)
    if (sourceIndex < 0) return

    const effectiveTarget = sourceIndex < targetIndex ? targetIndex - 1 : targetIndex
    if (sourceIndex === effectiveTarget) return

    const reordered = [...sortedChapterPages]
    const [moved] = reordered.splice(sourceIndex, 1)
    reordered.splice(effectiveTarget, 0, moved)

    try {
      const affectedItems: { path: string; nextNumber: number }[] = []
      for (let i = 0; i < reordered.length; i += 1) {
        const page = reordered[i]
        const nextNumber = i + 1
        const currentNumber = page.chapterNumber ?? extractPageOrderFromTitle(page.title)
        if (currentNumber === nextNumber) continue
        affectedItems.push({ path: page.path, nextNumber })
      }

      /* v8 ignore next -- batch action no-op guard when no items are affected */
      if (affectedItems.length === 0) return

      const committed = await executeChapterReorderCore({
        projectPath: project.path,
        affectedItems,
        updateChapterNumberContent,
      })
      if (!committed) return

      void syncWikiFtsAfterWrite(project.path, affectedItems.map((item) => item.path))
      await loadPages()
      await refreshKnowledgeTreeSubtree(project.path, setFileTree)
      bumpDataVersion()
    } catch (error) {
      console.error("[KnowledgeTree] chapter reorder failed:", error)
    }
  }, [project, sortedChapterPages, loadPages, setFileTree, bumpDataVersion])
}

function useKnowledgeTreeDragEffects(
  filterType: "chapter" | "outline",
  containerRef: RefObject<HTMLDivElement | null>,
  dragTimerRef: MutableRefObject<ReturnType<typeof setTimeout> | null>,
  moveRafRef: MutableRefObject<number | null>,
  hasPendingMoveRef: MutableRefObject<boolean>,
  removeGlobalPointerListenersRef: MutableRefObject<(() => void) | null>,
  activePointerIdRef: MutableRefObject<number | null>,
  pendingPointerPositionRef: MutableRefObject<{ x: number; y: number }>,
) {
  useEffect(() => {
    const container = containerRef.current
    if (!container || filterType !== "chapter") return

    const handleSelectStart = (event: Event) => {
      const target = event.target
      if (!(target instanceof HTMLElement)) return
      if (!target.closest("[data-page-path]")) return
      event.preventDefault()
    }

    container.addEventListener("selectstart", handleSelectStart)
    return () => {
      container.removeEventListener("selectstart", handleSelectStart)
    }
  }, [containerRef, filterType])

  useEffect(() => {
    return () => {
      if (dragTimerRef.current) {
        clearTimeout(dragTimerRef.current)
        dragTimerRef.current = null
      }
      if (moveRafRef.current !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(moveRafRef.current)
        moveRafRef.current = null
      }
      hasPendingMoveRef.current = false
      removeGlobalPointerListenersRef.current?.()
      removeGlobalPointerListenersRef.current = null
      activePointerIdRef.current = null
      pendingPointerPositionRef.current = { x: 0, y: 0 }
    }
  }, [activePointerIdRef, dragTimerRef, hasPendingMoveRef, moveRafRef, pendingPointerPositionRef, removeGlobalPointerListenersRef])
}

interface UseKnowledgeTreeDragParams {
  filterType: "chapter" | "outline"
  selectedFile: string | null
  renamingPathRef: MutableRefObject<string | null>
  sortedChapterPages: (WikiPageInfo & { type: "chapter" })[]
  containerRef: RefObject<HTMLDivElement | null>
  executeChapterReorder: (sourcePath: string, targetIndex: number) => Promise<void>
}

function useKnowledgeTreeDrag(params: UseKnowledgeTreeDragParams) {
  const { filterType, selectedFile, renamingPathRef, sortedChapterPages, containerRef, executeChapterReorder } = params
  const [dragSource, setDragSource] = useState<string | null>(null)
  const [dragInsertIndex, setDragInsertIndex] = useState<number | null>(null)
  const [isDragging, setIsDragging] = useState(false)
  const dragSourceRef = useRef<string | null>(null)
  const dragInsertIndexRef = useRef<number | null>(null)
  const dragTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const moveRafRef = useRef<number | null>(null)
  const hasPendingMoveRef = useRef(false)
  const activePointerIdRef = useRef<number | null>(null)
  const pendingPointerPositionRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 })
  const lastPointerTypeRef = useRef<string>("mouse")
  const removeGlobalPointerListenersRef = useRef<(() => void) | null>(null)

  useEffect(() => { dragSourceRef.current = dragSource }, [dragSource])
  useEffect(() => { dragInsertIndexRef.current = dragInsertIndex }, [dragInsertIndex])
  useKnowledgeTreeDragEffects(
    filterType, containerRef, dragTimerRef, moveRafRef, hasPendingMoveRef,
    removeGlobalPointerListenersRef, activePointerIdRef, pendingPointerPositionRef,
  )

  const cancelScheduledDragMove = useCallback(() => {
    if (moveRafRef.current !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(moveRafRef.current)
      moveRafRef.current = null
    }
    hasPendingMoveRef.current = false
  }, [])

  const resetDragForRename = useCallback(() => {
    setIsDragging(false); setDragSource(null); setDragInsertIndex(null)
    dragSourceRef.current = null; dragInsertIndexRef.current = null
    if (dragTimerRef.current) { clearTimeout(dragTimerRef.current); dragTimerRef.current = null }
    cancelScheduledDragMove()
    removeGlobalPointerListenersRef.current?.(); removeGlobalPointerListenersRef.current = null
    activePointerIdRef.current = null; pendingPointerPositionRef.current = { x: 0, y: 0 }
  }, [cancelScheduledDragMove])

  const updateDragInsertFromPoint = useCallback((clientX: number, clientY: number) => {
    const insertIndex = findDragInsertIndexFromPoint(clientX, clientY, sortedChapterPages)
    if (insertIndex === null || dragInsertIndexRef.current === insertIndex) return
    dragInsertIndexRef.current = insertIndex
    setDragInsertIndex(insertIndex)
  }, [sortedChapterPages])

  // 拖拽 pointermove 按帧 rAF 节流，避免高频移动重复触发 elementFromPoint 与布局重排。
  const scheduleDragInsertUpdate = useCallback((clientX: number, clientY: number) => {
    pendingPointerPositionRef.current = { x: clientX, y: clientY }
    hasPendingMoveRef.current = true
    if (typeof requestAnimationFrame !== "function") {
      hasPendingMoveRef.current = false
      updateDragInsertFromPoint(clientX, clientY)
      return
    }
    if (moveRafRef.current !== null) return
    moveRafRef.current = requestAnimationFrame(() => {
      moveRafRef.current = null
      if (!dragSourceRef.current || !hasPendingMoveRef.current) return
      hasPendingMoveRef.current = false
      const pos = pendingPointerPositionRef.current
      updateDragInsertFromPoint(pos.x, pos.y)
    })
  }, [updateDragInsertFromPoint])

  const finishDragInteraction = useCallback(() => {
    const sourcePath = dragSourceRef.current
    // 落点松手时若尚有未执行的 rAF 移动，立刻以最新指针坐标同步校准插入索引。
    if (sourcePath && hasPendingMoveRef.current) {
      cancelScheduledDragMove()
      const pos = pendingPointerPositionRef.current
      updateDragInsertFromPoint(pos.x, pos.y)
    }
    const targetIndex = dragInsertIndexRef.current
    resetDragForRename()
    if (sourcePath && targetIndex !== null) void executeChapterReorder(sourcePath, targetIndex)
  }, [cancelScheduledDragMove, executeChapterReorder, resetDragForRename, updateDragInsertFromPoint])

  const handleContainerPointerMove = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    if (activePointerIdRef.current !== event.pointerId) return
    pendingPointerPositionRef.current = { x: event.clientX, y: event.clientY }
    if (!dragSourceRef.current) return
    scheduleDragInsertUpdate(event.clientX, event.clientY)
  }, [scheduleDragInsertUpdate])

  const handleItemPointerDown = useCallback((event: React.PointerEvent, pagePath: string) => {
    if (filterType !== "chapter" || renamingPathRef.current) return
    lastPointerTypeRef.current = event.pointerType || "mouse"
    if (event.pointerType !== "mouse") { event.preventDefault(); return }
    if (event.button !== 0 || selectedFile !== pagePath || isDragging) return

    event.preventDefault()
    if (dragTimerRef.current) clearTimeout(dragTimerRef.current)
    activePointerIdRef.current = event.pointerId
    pendingPointerPositionRef.current = { x: event.clientX, y: event.clientY }

    removeGlobalPointerListenersRef.current?.()
    removeGlobalPointerListenersRef.current = attachWindowDragListeners(
      activePointerIdRef, pendingPointerPositionRef, dragSourceRef, finishDragInteraction, scheduleDragInsertUpdate,
    )

    dragTimerRef.current = setTimeout(() => {
      dragTimerRef.current = null
      dragSourceRef.current = pagePath; setDragSource(pagePath); setIsDragging(true)
      const pointerPosition = pendingPointerPositionRef.current
      updateDragInsertFromPoint(pointerPosition.x, pointerPosition.y)
    }, 300)
  }, [filterType, renamingPathRef, selectedFile, isDragging, finishDragInteraction, scheduleDragInsertUpdate, updateDragInsertFromPoint])

  return { dragSource, dragInsertIndex, isDragging, lastPointerTypeRef, resetDragForRename, handleContainerPointerMove, handleItemPointerDown }
}

interface UseKnowledgeTreeMenusParams {
  filterType: "chapter" | "outline"
  containerRef: RefObject<HTMLDivElement | null>
  menuTriggerRef: MutableRefObject<HTMLElement | null>
  lastPointerTypeRef: MutableRefObject<string>
  setArmedPath: Dispatch<SetStateAction<string | null>>
  setSelectedFile: (path: string | null) => void
  setCreateMenu: Dispatch<SetStateAction<CreateMenuState | null>>
  setPageMenu: Dispatch<SetStateAction<{ path: string; x: number; y: number } | null>>
  setMoveMenuTarget: Dispatch<SetStateAction<string | null>>
}

function useKnowledgeTreeMenus(params: UseKnowledgeTreeMenusParams) {
  const {
    filterType, containerRef, menuTriggerRef, lastPointerTypeRef,
    setArmedPath, setSelectedFile, setCreateMenu, setPageMenu, setMoveMenuTarget,
  } = params

  const closeMenus = useCallback((restoreFocus = false) => {
    setCreateMenu(null)
    setPageMenu(null)
    setMoveMenuTarget(null)
    if (restoreFocus) {
      menuTriggerRef.current?.focus()
      menuTriggerRef.current = null
    }
  }, [menuTriggerRef, setCreateMenu, setMoveMenuTarget, setPageMenu])

  useEffect(() => {
    const handleMouseDown = () => {
      closeMenus(false)
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeMenus(true)
    }
    document.addEventListener("mousedown", handleMouseDown)
    document.addEventListener("keydown", handleKeyDown)
    return () => {
      document.removeEventListener("mousedown", handleMouseDown)
      document.removeEventListener("keydown", handleKeyDown)
    }
  }, [closeMenus])

  const handlePageClick = useCallback((pagePath: string) => {
    setArmedPath(null)
    setSelectedFile(pagePath)
  }, [setArmedPath, setSelectedFile])

  const openCreateMenu = useCallback((event: React.MouseEvent, parentDir?: string, targetFolderName?: string) => {
    event.preventDefault()
    event.stopPropagation()
    const target = event.target instanceof HTMLElement ? event.target : null
    menuTriggerRef.current = target?.closest<HTMLElement>("button, [tabindex]") ?? (event.currentTarget instanceof HTMLElement ? event.currentTarget : null)
    const rect = containerRef.current?.getBoundingClientRect()
    setCreateMenu({
      parentDir,
      targetFolderName,
      targetFolderPath: parentDir,
      x: rect ? event.clientX - rect.left : event.clientX,
      y: rect ? event.clientY - rect.top : event.clientY,
    })
    setPageMenu(null)
    setMoveMenuTarget(null)
  }, [containerRef, menuTriggerRef, setCreateMenu, setMoveMenuTarget, setPageMenu])

  const openPageMenu = useCallback((event: React.MouseEvent, pagePath: string) => {
    event.preventDefault()
    event.stopPropagation()
    const target = event.target instanceof HTMLElement ? event.target : null
    menuTriggerRef.current = target?.closest<HTMLElement>("button, [tabindex]") ?? (event.currentTarget instanceof HTMLElement ? event.currentTarget : null)
    const rect = containerRef.current?.getBoundingClientRect()
    setPageMenu({
      path: pagePath,
      x: rect ? event.clientX - rect.left : event.clientX,
      y: rect ? event.clientY - rect.top : event.clientY,
    })
    setCreateMenu(null)
    setMoveMenuTarget(null)
  }, [containerRef, menuTriggerRef, setCreateMenu, setMoveMenuTarget, setPageMenu])

  const handlePageContextMenu = useCallback((event: React.MouseEvent, pagePath: string) => {
    if (filterType === "chapter" && lastPointerTypeRef.current !== "mouse") {
      event.preventDefault()
      event.stopPropagation()
      return
    }
    openPageMenu(event, pagePath)
  }, [filterType, lastPointerTypeRef, openPageMenu])

  const handleBlankContextMenu = useCallback((event: React.MouseEvent<HTMLDivElement>) => {
    const target = event.target
    /* v8 ignore next -- DOM event target guard: ignore non-HTMLElement or interactive child clicks */
    if (!(target instanceof HTMLElement) || target.closest("[data-knowledge-interactive='true']")) return
    openCreateMenu(event)
  }, [openCreateMenu])

  return { closeMenus, handlePageClick, openCreateMenu, handlePageContextMenu, handleBlankContextMenu }
}

function useKnowledgeTreeArmedDismiss(
  armedPath: string | null,
  containerRef: RefObject<HTMLDivElement | null>,
  setArmedPath: Dispatch<SetStateAction<string | null>>,
) {
  useEffect(() => {
    if (!armedPath) return

    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target
      if (!(target instanceof Node)) return
      if (containerRef.current?.contains(target)) return
      setArmedPath(null)
    }

    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setArmedPath(null)
    }

    document.addEventListener("mousedown", handlePointerDown)
    document.addEventListener("keydown", handleEscape)
    return () => {
      document.removeEventListener("mousedown", handlePointerDown)
      document.removeEventListener("keydown", handleEscape)
    }
  }, [armedPath, containerRef, setArmedPath])
}

function useKnowledgeTreeState(
  refreshKey: number | undefined,
  batchExtractTrigger: KnowledgeTreeProps["batchExtractTrigger"],
) {
  const project = useWikiStore((s) => s.project)
  const selectedFile = useWikiStore((s) => s.selectedFile)
  const setSelectedFile = useWikiStore((s) => s.setSelectedFile)
  const fileTree = useWikiStore((s) => s.fileTree)
  const setFileTree = useWikiStore((s) => s.setFileTree)
  const bumpDataVersion = useWikiStore((s) => s.bumpDataVersion)
  const dataVersion = useWikiStore((s) => s.dataVersion)

  const [pages, setPages] = useState<WikiPageInfo[]>([])
  const [collapsedFolders, setCollapsedFolders] = useState<Record<string, boolean>>({})
  const [armedPath, setArmedPath] = useState<string | null>(null)
  const [deletingPath, setDeletingPath] = useState<string | null>(null)
  const [createMenu, setCreateMenu] = useState<CreateMenuState | null>(null)
  const [pageMenu, setPageMenu] = useState<{ path: string; x: number; y: number } | null>(null)
  const [moveMenuTarget, setMoveMenuTarget] = useState<string | null>(null)
  // G3（TASK-004 D3）：知识树右键或工具栏「批量提取记忆」→ 先弹范围选择（D2）再进队列。
  const [batchScope, setBatchScope] = useState<{ chapter: number | null } | null>(null)
  const lastBatchTriggerKeyRef = useRef<number | null>(null)
  const menuTriggerRef = useRef<HTMLElement | null>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const renamingPathRef = useRef<string | null>(null)

  useEffect(() => {
    if (!batchExtractTrigger) return
    if (lastBatchTriggerKeyRef.current === batchExtractTrigger.key) return
    lastBatchTriggerKeyRef.current = batchExtractTrigger.key
    setBatchScope({ chapter: batchExtractTrigger.seedChapter })
  }, [batchExtractTrigger])

  const loadPages = useCallback(async () => {
    if (!project) return
    setPages(await loadWikiTreePages(project.path))
  }, [project])

  useEffect(() => { void loadPages() }, [loadPages, fileTree, dataVersion, refreshKey])
  useKnowledgeTreeArmedDismiss(armedPath, containerRef, setArmedPath)

  const toggleFolder = useCallback((folderPath: string) => {
    setCollapsedFolders((previous) => ({ ...previous, [folderPath]: !previous[folderPath] }))
  }, [])

  return {
    project, selectedFile, setSelectedFile, fileTree, setFileTree, bumpDataVersion,
    pages, collapsedFolders, toggleFolder, armedPath, setArmedPath, deletingPath, setDeletingPath,
    createMenu, setCreateMenu, pageMenu, setPageMenu, moveMenuTarget, setMoveMenuTarget,
    batchScope, setBatchScope, menuTriggerRef, containerRef, renamingPathRef, loadPages,
  }
}

export function KnowledgeTree({
  filterType,
  refreshKey,
  pendingPages = EMPTY_PENDING_PAGES,
  onRemovePendingPage,
  onRequestCreate,
  batchExtractTrigger,
}: KnowledgeTreeProps) {
  const { t } = useTranslation()
  const state = useKnowledgeTreeState(refreshKey, batchExtractTrigger)
  if (!state.project) {
    return <div className="flex h-full items-center justify-center p-4 text-sm text-muted-foreground">{t("knowledgeTree.noProject")}</div>
  }
  return (
    <KnowledgeTreeLoaded
      filterType={filterType}
      pendingPages={pendingPages}
      onRemovePendingPage={onRemovePendingPage}
      onRequestCreate={onRequestCreate}
      project={state.project}
      state={state}
    />
  )
}

function KnowledgeTreeLoaded({
  filterType,
  pendingPages,
  onRemovePendingPage,
  onRequestCreate,
  project,
  state,
}: {
  filterType: KnowledgeTreeProps["filterType"]
  pendingPages: NonNullable<KnowledgeTreeProps["pendingPages"]>
  onRemovePendingPage: KnowledgeTreeProps["onRemovePendingPage"]
  onRequestCreate: KnowledgeTreeProps["onRequestCreate"]
  project: NonNullWikiProject
  state: ReturnType<typeof useKnowledgeTreeState>
}) {
  const { t } = useTranslation()
  const {
    selectedFile, setSelectedFile, fileTree, setFileTree, bumpDataVersion,
    pages, collapsedFolders, toggleFolder, armedPath, setArmedPath, deletingPath, setDeletingPath,
    createMenu, setCreateMenu, pageMenu, setPageMenu, moveMenuTarget, setMoveMenuTarget,
    batchScope, setBatchScope, menuTriggerRef, containerRef, renamingPathRef, loadPages,
  } = state

  const derived = useKnowledgeTreeDerived({ projectPath: project.path, filterType, pages, pendingPages, fileTree })
  const chapterFilter = useSidebarChapterTreeFilter({
    enabled: filterType === "chapter",
    nodes: derived.sectionNodes,
    pageInfoByPath: derived.pageInfoByPath,
    projectPath: project.path,
  })
  const visibleNodes = filterType === "chapter" ? chapterFilter.filteredNodes : derived.sectionNodes
  const executeChapterReorder = useKnowledgeTreeReorder({
    project, sortedChapterPages: derived.sortedChapterPages, loadPages, setFileTree, bumpDataVersion,
  })
  const drag = useKnowledgeTreeDrag({
    filterType, selectedFile, renamingPathRef, sortedChapterPages: derived.sortedChapterPages,
    containerRef, executeChapterReorder,
  })
  const rename = useKnowledgeTreeRename({
    project, effectivePages: derived.effectivePages, resetDragForRename: drag.resetDragForRename,
    setPageMenu, setMoveMenuTarget, setSelectedFile, onRemovePendingPage,
    loadPages, setFileTree, bumpDataVersion,
  })
  renamingPathRef.current = rename.renamingPath

  const fileOps = useKnowledgeTreeFileOps({
    project, filterType, sectionNodes: derived.sectionNodes, armedPath, selectedFile,
    setArmedPath, setDeletingPath, setMoveMenuTarget, setPageMenu,
    setSelectedFile, onRemovePendingPage, loadPages, setFileTree, bumpDataVersion,
  })
  const menus = useKnowledgeTreeMenus({
    filterType, containerRef, menuTriggerRef,
    lastPointerTypeRef: drag.lastPointerTypeRef, setArmedPath, setSelectedFile,
    setCreateMenu, setPageMenu, setMoveMenuTarget,
  })

  const rootLabel = filterType === "chapter" ? t("sidebar.knowledge") : t("sidebar.files")
  const emptyLabel = filterType === "chapter"
    ? t("knowledgeTree.emptyFiltered", { label: t("trash.kindChapter") })
    : t("knowledgeTree.emptyFiltered", { label: t("trash.kindOutline") })

  // M11-1: 节点渲染已剥离至 ./knowledge-tree-nodes (KnowledgeTreeNodes 纯组件)
  return (
    <ScrollArea className="h-full">
      <div
        ref={containerRef}
        className="relative flex min-h-full flex-col p-2 select-none"
        style={{
          userSelect: filterType === "chapter" ? "none" : undefined,
          WebkitUserSelect: filterType === "chapter" ? "none" : undefined,
          WebkitTouchCallout: filterType === "chapter" ? "none" : undefined,
        }}
        onClick={() => { setCreateMenu(null); setPageMenu(null) }}
        onContextMenu={menus.handleBlankContextMenu}
        onPointerMove={drag.handleContainerPointerMove}
      >
        <div className="mb-2 px-2 text-xs font-semibold uppercase text-muted-foreground">{rootLabel}</div>
        {filterType === "chapter" && derived.sectionNodes.length > 0 ? (
          <div className="mb-2">
            <SidebarChapterFilterBar
              keyword={chapterFilter.keyword}
              status={chapterFilter.status}
              matchCount={chapterFilter.matchCount}
              totalCount={chapterFilter.totalCount}
              onKeywordChange={chapterFilter.setKeyword}
              onStatusChange={chapterFilter.setStatus}
              onClear={chapterFilter.clear}
            />
          </div>
        ) : null}
        {visibleNodes.length === 0 && pendingPages.length === 0 ? (
          <div className="px-2 py-4 text-center text-xs text-muted-foreground">{emptyLabel}</div>
        ) : (
          <div role="tree" aria-label={rootLabel}><KnowledgeTreeNodes
            nodes={visibleNodes} filterType={filterType} pageInfoByPath={derived.pageInfoByPath}
            folderWordTotals={chapterFilter.folderWordTotals}
            sortedChapterPages={derived.sortedChapterPages} collapsedFolders={collapsedFolders}
            selectedFile={selectedFile} armedPath={armedPath} deletingPath={deletingPath}
            renamingPath={rename.renamingPath} renameValue={rename.renameValue} renameError={rename.renameError}
            renamingBusy={rename.renamingBusy} dragSource={drag.dragSource} dragInsertIndex={drag.dragInsertIndex}
            isDragging={drag.isDragging} onToggleFolder={toggleFolder} onOpenCreateMenu={menus.openCreateMenu}
            onPageClick={menus.handlePageClick} onPageContextMenu={menus.handlePageContextMenu}
            onItemPointerDown={drag.handleItemPointerDown} onDeleteClick={(pagePath) => void fileOps.handleDeleteClick(pagePath)}
            onRenameValueChange={rename.handleRenameValueChange} onSubmitRename={() => void rename.submitRenamePage()}
            onCancelRename={rename.cancelRenamePage}
          /></div>
        )}
        {createMenu && (
          <CreateContextMenu
            menu={createMenu} filterType={filterType} onRequestCreate={onRequestCreate}
            onDeleteFolder={(targetFolderPath) => void fileOps.handleDeleteFolder(targetFolderPath)}
            onOpenBatchExtract={() => setBatchScope({ chapter: null })} onClose={menus.closeMenus}
          />
        )}
        {pageMenu && (
          <PageContextMenu
            menu={pageMenu} filterType={filterType} targetPage={derived.pageInfoByPath.get(pageMenu.path)}
            volumeFolders={derived.volumeFolders} moveMenuOpen={moveMenuTarget === pageMenu.path}
            onToggleMoveMenu={() => setMoveMenuTarget(moveMenuTarget === pageMenu.path ? null : pageMenu.path)}
            onRequestCreate={onRequestCreate} onStartRename={rename.startRenamePage}
            onOpenBatchExtract={(chapter) => setBatchScope({ chapter })}
            onMoveToVolume={(pagePath, volumePath) => void fileOps.handleMoveToVolume(pagePath, volumePath)}
            onOpenFileLocation={(pagePath) => { openFileLocation(pagePath).catch((err) => console.error("[KnowledgeTree] openFileLocation failed:", err)) }}
            onClose={menus.closeMenus}
          />
        )}
        {/* G3（TASK-004 D2/D3）：右键 → 先弹范围选择，确认后才进批量队列。 */}
        {batchScope && (
          <BatchExtractScopeDialog
            key={normalizePath(project.path)} open projectPath={normalizePath(project.path)}
            seedChapter={batchScope.chapter} onClose={() => setBatchScope(null)}
          />
        )}
      </div>
    </ScrollArea>
  )
}

interface UseBatchExtractScanEffectParams {
  open: boolean
  projectPath: string
  scanGeneration: number
  scannerRef: MutableRefObject<SnapshotScannerModule | null>
  scanScope: MutableRefObject<BatchExtractScanScope>
  setStartChapterInput: Dispatch<SetStateAction<string>>
  setEndChapterInput: Dispatch<SetStateAction<string>>
  setRunning: Dispatch<SetStateAction<BatchRunningAction>>
  setPendingConfirm: Dispatch<SetStateAction<BatchPendingConfirm>>
  setQueue: Dispatch<SetStateAction<BatchExtractQueueState | null>>
  setScanning: Dispatch<SetStateAction<boolean>>
  setStatusMessage: Dispatch<SetStateAction<string>>
  setScanError: Dispatch<SetStateAction<string | null>>
  setScan: Dispatch<SetStateAction<SnapshotScanResult | null>>
  setCorruptFingerprint: Dispatch<SetStateAction<string | null>>
  setMode: Dispatch<SetStateAction<BatchExtractScopeMode | null>>
  setSkipExisting: Dispatch<SetStateAction<boolean>>
  setForce: Dispatch<SetStateAction<boolean>>
  setBudget: Dispatch<SetStateAction<number>>
  setBudgetMax: Dispatch<SetStateAction<number>>
}

function useBatchExtractScanEffect(params: UseBatchExtractScanEffectParams) {
  const {
    open, projectPath, scanGeneration, scannerRef, scanScope,
    setStartChapterInput, setEndChapterInput, setRunning, setPendingConfirm,
    setQueue, setScanning, setStatusMessage, setScanError, setScan,
    setCorruptFingerprint, setMode, setSkipExisting, setForce, setBudget, setBudgetMax,
  } = params

  useEffect(() => {
    scanScope.current = { open, projectPath }
    return () => { scanScope.current = { open: false, projectPath } }
  }, [open, projectPath, scanScope])

  useEffect(() => {
    if (!open) return
    setStartChapterInput("")
    setEndChapterInput("")
  }, [open, projectPath, setStartChapterInput, setEndChapterInput])

  useEffect(() => {
    if (!open) return
    let cancelled = false
    setRunning(null)
    setPendingConfirm(null)
    setQueue(null)
    setScanning(true)
    setStatusMessage("")
    setScanError(null)
    setScan(null)
    setCorruptFingerprint(null)
    void (async () => {
      let scanner: SnapshotScannerModule | undefined
      try {
        scanner = await import("@/lib/novel/memory")
        const restored = await restoreBatchExtractQueue(projectPath)
        if (cancelled) return
        setQueue(restored)
        scannerRef.current = scanner
        setMode(scanner.DEFAULT_BATCH_EXTRACT_SCOPE)
        setSkipExisting(scanner.DEFAULT_BATCH_SKIP_EXISTING)
        setForce(scanner.DEFAULT_BATCH_FORCE)
        setBudget(scanner.BATCH_EXTRACT_BUDGET_DEFAULT)
        setBudgetMax(scanner.BATCH_EXTRACT_BUDGET_MAX)
        const result = await scanner.scanFinalChapterBackfill(projectPath)
        if (cancelled) return
        setScan(result)
      } catch (err) {
        if (!cancelled) {
          setScanError(toErrorMessage(err))
          if (scanner && err instanceof scanner.CorruptBatchDraftArtifactError) setCorruptFingerprint(err.fingerprint)
        }
      } finally {
        if (!cancelled) setScanning(false)
      }
    })()
    return () => { cancelled = true }
  }, [
    open, projectPath, scanGeneration, scannerRef, setBudget, setBudgetMax,
    setCorruptFingerprint, setForce, setMode, setPendingConfirm, setQueue,
    setRunning, setScan, setScanError, setScanning, setSkipExisting, setStatusMessage,
  ])
}

/**
 * 范围选择弹层（默认「仅未提取」）：全部 vs 仅未提取 + skipExisting/force 开关
 * + LLM 预算上限（默认值取自 snapshot-scanner 常量，与 G4 harness 同口径）。
 *
 * Draft-first：本弹层只建队列、显示 pending/ready 草稿与 accept 入口；
 * 正式记忆回填只能经 accept（acceptBatchExtractionDrafts → syncSnapshotToMemory）。
 */
export function BatchExtractScopeDialog({
  open,
  projectPath,
  seedChapter,
  onClose,
}: BatchExtractScopeDialogProps) {
  const { t } = useTranslation()
  const scannerRef = useRef<SnapshotScannerModule | null>(null)
  const scanScope = useRef<BatchExtractScanScope>({ open, projectPath })
  const [scan, setScan] = useState<SnapshotScanResult | null>(null)
  const [mode, setMode] = useState<BatchExtractScopeMode | null>(null)
  const [skipExisting, setSkipExisting] = useState(true)
  const [force, setForce] = useState(false)
  const [startChapterInput, setStartChapterInput] = useState("")
  const [endChapterInput, setEndChapterInput] = useState("")
  const [budget, setBudget] = useState(0)
  const [budgetMax, setBudgetMax] = useState(0)
  const [scanning, setScanning] = useState(false)
  const [relocatingPath, setRelocatingPath] = useState<string | null>(null)
  const [running, setRunning] = useState<BatchRunningAction>(null)
  const [pendingConfirm, setPendingConfirm] = useState<BatchPendingConfirm>(null)
  const [corruptFingerprint, setCorruptFingerprint] = useState<string | null>(null)
  const [scanGeneration, setScanGeneration] = useState(0)
  const [queue, setQueue] = useState<BatchExtractQueueState | null>(null)
  const [statusMessage, setStatusMessage] = useState("")
  const [scanError, setScanError] = useState<string | null>(null)

  useBatchExtractScanEffect({
    open, projectPath, scanGeneration, scannerRef, scanScope,
    setStartChapterInput, setEndChapterInput, setRunning, setPendingConfirm,
    setQueue, setScanning, setStatusMessage, setScanError, setScan,
    setCorruptFingerprint, setMode, setSkipExisting, setForce, setBudget, setBudgetMax,
  })

  const batchTask = useImportProgressStore((s) => s.tasks.find((task) => task.kind === "batch_extraction" && task.projectPath === projectPath))
  useEffect(() => {
    if (open && batchTask) setQueue(getBatchExtractQueue(projectPath))
  }, [open, projectPath, batchTask])

  const startChapter = parseOptionalChapterBound(startChapterInput)
  const endChapter = parseOptionalChapterBound(endChapterInput)
  const rangeInvalid = startChapter !== null && endChapter !== null && startChapter > endChapter
  const preview = useMemo<BatchExtractPreviewData | null>(() => {
    const scanner = scannerRef.current
    if (!scanner || !scan || mode === null) return null
    const selection = scanner.resolveBatchExtractScope(scan, { mode, skipExisting, force, startChapter, endChapter })
    const plan = scanner.applyDesktopBatchExtractBudget(selection.chapters, budget)
    return { plan, ledger: scanner.buildBatchBudgetLedger(plan), chapters: selection.chapters }
  }, [scan, mode, skipExisting, force, startChapter, endChapter, budget])

  const drafts = queue?.drafts ?? []
  const readyCount = drafts.filter((draft) => draft.status === "ready").length
  const uncertainCount = drafts.filter((draft) => draft.status === "uncertain").length
  const outcomes = [...(queue?.previousOutcomes ?? []), ...drafts.flatMap((draft) => (draft.outcome ? [draft.outcome] : []))]
  const busy = running !== null || relocatingPath !== null || batchTask?.status === "running"
  const actions = useBatchExtractActions({
    projectPath, onClose, scan, preview, queue, budget, busy, scanning, readyCount, uncertainCount,
    corruptFingerprint, outcomes, scannerRef, scanScopeRef: scanScope, setScan, setScanError, setScanning,
    setRelocatingPath, setRunning, setPendingConfirm, setScanGeneration, setQueue, setStatusMessage, t,
  })

  const activeConfirm =
    pendingConfirm === "discard" && readyCount > 0 ? "discard"
      : pendingConfirm === "resetCorrupt" && Boolean(corruptFingerprint) ? "resetCorrupt"
        : pendingConfirm === "setAside" && uncertainCount > 0 ? "setAside" : null
  const activeConfirmText =
    activeConfirm === "discard" ? t("extract.batchDiscardConfirm")
      : activeConfirm === "resetCorrupt" ? t("extract.batchResetCorruptConfirm")
        : activeConfirm === "setAside" ? t("extract.batchSetAsideConfirm") : ""

  return (
    <BatchExtractDialogBody
      open={open} seedChapter={seedChapter} scanError={scanError} corruptFingerprint={corruptFingerprint}
      scanning={scanning} busy={busy} running={running} relocatingPath={relocatingPath} scan={scan}
      preview={preview} mode={mode} setMode={setMode} skipExisting={skipExisting} setSkipExisting={setSkipExisting}
      force={force} setForce={setForce} startChapterInput={startChapterInput} setStartChapterInput={setStartChapterInput}
      endChapterInput={endChapterInput} setEndChapterInput={setEndChapterInput} rangeInvalid={rangeInvalid}
      budget={budget} budgetMax={budgetMax} setBudget={setBudget} readyCount={readyCount}
      uncertainCount={uncertainCount} activeConfirm={activeConfirm} activeConfirmText={activeConfirmText}
      setPendingConfirm={setPendingConfirm} outcomes={outcomes} batchTask={batchTask} queue={queue}
      statusMessage={statusMessage} onClose={onClose} onLocateDuplicate={actions.handleLocateDuplicate}
      onRelocateDuplicate={(filePath, ch) => void actions.handleRelocateDuplicate(filePath, ch)}
      onAccept={() => void actions.handleAccept()} onDiscard={() => void actions.handleDiscard()}
      onResetCorrupt={() => void actions.handleResetCorruptArtifact()} onSetAside={() => void actions.handleSetAside()}
      onCopyReceipts={() => void actions.handleCopyReceipts()} onStart={() => void actions.handleStart()}
      onOpenBookOptimization={() => {
        onClose()
        useWikiStore.getState().openBookOptimization("legacy_polish")
      }}
    />
  )
}
