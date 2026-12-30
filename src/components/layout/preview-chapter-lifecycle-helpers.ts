import { useCallback, useEffect, type Dispatch, type RefObject, type SetStateAction } from "react"
import type { TFunction } from "i18next"
import { useWikiStore, type WikiState } from "@/stores/wiki-store"
import { deleteFile, listDirectory, readFile, writeFileAtomic } from "@/commands/fs"
import { buildChapterEditorHeader } from "@/lib/chapter-editor-header"
import { getFileCategory, isBinary } from "@/lib/file-types"
import { formatOperationError } from "@/lib/format-operation-error"
import { parseFrontmatter } from "@/lib/frontmatter"
import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import { syncWikiFtsAfterDelete, syncWikiFtsAfterWrite } from "@/lib/wiki-fts-sync"
import { clearChapterUndoHistory } from "@/components/editor/writing-undo-history"
import {
  ChapterAdoptionUnavailableError,
  extractChapterNumberFromMarkdown,
  getChapterWriteCoordinator,
  isChapterPath,
  normalizeChapterWriting,
  settleChapterAdoptionRecoveryAfterRead,
  settleChapterRecoveryBodyWrite,
  type ChapterAdoptionLease,
  type ChapterWriteIntent,
  type ChapterWriteRecovery,
} from "./preview-panel-helpers"
import type {
  PreviewPanelWriteGate,
  PreviewPanelWriteGateSnapshot,
  UsePreviewChapterLifecycleParams,
} from "./use-preview-chapter-lifecycle"

export interface ChapterLifecycleMessages {
  adoptionCommittedFallback: string
  adoptionUnconfirmedFallback: string
  chapterTreeRefreshFailedPrefix: string
  leaveFlushFailedPrefix: string
  pendingTitleRetained: string
  readErrorRetainedSuffix: string
}

export interface ChapterLocalRefs {
  lastLoadedRef: RefObject<string>
  fileContentRef: RefObject<string>
  selectedFileRef: RefObject<string | null>
  flushChapterRef: RefObject<(path: string | null, markdown: string) => Promise<void>>
}

type WriteCoordinator = ReturnType<typeof getChapterWriteCoordinator>

const CHAPTER_TEXT_CACHE_LIMIT = 32
const frontmatterCache = new Map<string, ReturnType<typeof parseFrontmatter>>()
const chapterHeaderCache = new Map<string, ReturnType<typeof buildChapterEditorHeader>>()
const normalizedWritingCache = new Map<string, string>()
const chapterNumberCache = new Map<string, number | null>()

function getOrComputeBounded<V>(cache: Map<string, V>, key: string, compute: () => V): V {
  const hit = cache.get(key)
  if (hit !== undefined) {
    cache.delete(key)
    cache.set(key, hit)
    return hit
  }
  const value = compute()
  if (cache.size >= CHAPTER_TEXT_CACHE_LIMIT) {
    const oldestKey = cache.keys().next().value
    if (oldestKey !== undefined) cache.delete(oldestKey)
  }
  cache.set(key, value)
  return value
}

/** 复用同一章节文本的 frontmatter 解析结果（有界 LRU，避免编辑/头部/保存多路重复解析）。 */
export function getCachedFrontmatter(content: string): ReturnType<typeof parseFrontmatter> {
  return getOrComputeBounded(frontmatterCache, content, () => parseFrontmatter(content))
}

/** 按文本与当前界面语言缓存章节头部元信息，消除 render 与恢复路径重复解析。 */
export function getCachedChapterEditorHeader(
  content: string,
  language: string,
): ReturnType<typeof buildChapterEditorHeader> {
  return getOrComputeBounded(chapterHeaderCache, `${language}\0${content}`, () => buildChapterEditorHeader(content))
}

/** 复用同一章节文本的排版归一化产物，避免 handleSave / recovery 比对 / commitChapter 重复格式化。 */
export function getCachedNormalizedChapterWriting(content: string): string {
  return getOrComputeBounded(normalizedWritingCache, content, () => normalizeChapterWriting(content))
}

/** 复用归一化后正文的章节号提取结果。 */
export function getCachedChapterNumberFromMarkdown(content: string): number | null {
  return getOrComputeBounded(chapterNumberCache, content, () => extractChapterNumberFromMarkdown(content))
}

/** 判断路径是否为离开/关闭时需要刷盘的可编辑 Markdown 文件（章节或普通设定/大纲文档）。 */
export function isFlushableMarkdownPath(path: string | null | undefined): path is string {
  return Boolean(path && (isChapterPath(path) || getFileCategory(path) === "markdown"))
}

/** 清理待派发的防抖写盘定时器。 */
export function clearPendingSaveTimer(saveTimerRef: RefObject<ReturnType<typeof setTimeout> | null>) {
  if (saveTimerRef.current) {
    clearTimeout(saveTimerRef.current)
    saveTimerRef.current = null
  }
}

/** 标题用户输入发生变更时，同步在途采纳快照与恢复记录。 */
export function syncTitleInputWithRecovery(params: {
  path: string | null
  draft: string
  editing: boolean
  adoptionStartsRef: UsePreviewChapterLifecycleParams["adoptionStartsRef"]
  recoveredInputRef: RefObject<ChapterWriteRecovery | null>
  writeCoordinator: WriteCoordinator
}) {
  const { path, draft, editing, adoptionStartsRef, recoveredInputRef, writeCoordinator } = params
  for (const record of adoptionStartsRef.current.values()) {
    if (record.snapshot?.path === path && !record.handedOff) {
      record.snapshot.titleDraft = draft
      record.snapshot.titleEditing = editing
      const lease = writeCoordinator.leaseOf(path)
      const recovery = lease ? writeCoordinator.recoveryForAdoption(lease) : null
      if (recovery) writeCoordinator.retainRecovery({ ...recovery, titleDraft: draft, titleEditing: editing })
    }
  }
  const recovery = path ? writeCoordinator.peekRecovery(path) : null
  if (path && recovery && !writeCoordinator.isFenced(path)) {
    if (!editing && recovery.buffer === undefined) {
      writeCoordinator.dropRecovery(path)
      recoveredInputRef.current = null
    } else {
      writeCoordinator.retainRecovery({ ...recovery, titleDraft: draft, titleEditing: editing })
    }
  }
}

/** 执行章节迁移时的旧文件删除、选中路径重指与目录树刷新。 */
export async function executeChapterRelocation(params: {
  intent: ChapterWriteIntent
  path: string
  targetPath: string
  normalized: string
  project: WikiState["project"]
  writeCoordinator: WriteCoordinator
  localRefs: Pick<ChapterLocalRefs, "selectedFileRef" | "lastLoadedRef" | "fileContentRef">
  chapterTitleInputRef: UsePreviewChapterLifecycleParams["chapterTitleInputRef"]
  loadedPathSeqRef: UsePreviewChapterLifecycleParams["loadedPathSeqRef"]
  committedInputPathRef: RefObject<string | null>
  setLoadedFilePath: (path: string | null) => void
  setFileContent: (content: string, path?: string | null) => void
  setFileTree: WikiState["setFileTree"]
  treeRefreshWarnPrefix: string
  onDeleteIssued: () => void
}) {
  const {
    intent,
    path,
    targetPath,
    normalized,
    project,
    writeCoordinator,
    localRefs,
    chapterTitleInputRef,
    loadedPathSeqRef,
    committedInputPathRef,
    setLoadedFilePath,
    setFileContent,
    setFileTree,
    treeRefreshWarnPrefix,
    onDeleteIssued,
  } = params
  const deletion = deleteFile(path)
  onDeleteIssued()
  await deletion
  void syncWikiFtsAfterDelete(project?.path, [path])
  writeCoordinator.noteRelocation(intent, path, targetPath)
  const currentSelected = useWikiStore.getState().selectedFile
  if (currentSelected !== null && normalizePath(currentSelected) === normalizePath(path)) {
    localRefs.selectedFileRef.current = targetPath
    localRefs.lastLoadedRef.current = normalized
    localRefs.fileContentRef.current = normalized
    chapterTitleInputRef.current = { ...chapterTitleInputRef.current, path: targetPath }
    loadedPathSeqRef.current = { path: targetPath, seq: writeCoordinator.currentSequence() }
    if (!writeCoordinator.isFenced(path) && !writeCoordinator.isFenced(targetPath)) {
      committedInputPathRef.current = targetPath
      setLoadedFilePath(targetPath)
    }
    setFileContent(normalized, targetPath)
    useWikiStore.getState().setSelectedFile(targetPath)
  }
  if (project) {
    try {
      const tree = await listDirectory(normalizePath(project.path))
      setFileTree(tree)
    } catch (error) {
      console.warn(treeRefreshWarnPrefix, toErrorMessage(error))
    }
  }
}

/** 订阅写入协调器的 relocation / lease / release 事件并驱动恢复或重载。 */
export function useChapterCoordinatorSubscription(
  params: Pick<
    UsePreviewChapterLifecycleParams,
    | "adoptionLeaseRef"
    | "adoptionStartsRef"
    | "committedInputPathRef"
    | "loadGenerationRef"
    | "loadedFilePathRef"
    | "mountedRef"
    | "saveTimerRef"
    | "selectedFile"
    | "setLoadedFilePath"
    | "setRecoveryReloadToken"
    | "writeCoordinator"
  >,
  selectedFileRef: RefObject<string | null>,
  restoreRecovery: (entry: ChapterWriteRecovery) => void,
) {
  const {
    adoptionLeaseRef,
    adoptionStartsRef,
    committedInputPathRef,
    loadGenerationRef,
    loadedFilePathRef,
    mountedRef,
    saveTimerRef,
    selectedFile,
    setLoadedFilePath,
    setRecoveryReloadToken,
    writeCoordinator,
  } = params

  useEffect(() => {
    if (!selectedFile) return
    return writeCoordinator.subscribe(selectedFile, (event) => {
      if (event === "relocation") {
        if (selectedFileRef.current !== null && normalizePath(selectedFileRef.current) === normalizePath(selectedFile)) {
          clearPendingSaveTimer(saveTimerRef)
        }
        return
      }
      if (!mountedRef.current || useWikiStore.getState().selectedFile !== selectedFile) return
      if (event === "lease") {
        loadGenerationRef.current += 1
        setLoadedFilePath(null)
        return
      }
      if (event === "release") {
        for (const lease of adoptionStartsRef.current.keys()) {
          if (lease.path === normalizePath(selectedFile) && writeCoordinator.leaseOf(selectedFile) !== lease) {
            adoptionStartsRef.current.delete(lease)
            if (adoptionLeaseRef.current === lease) adoptionLeaseRef.current = null
          }
        }
      }
      const recovery = writeCoordinator.peekRecovery(selectedFile)
      if (recovery && !writeCoordinator.isFenced(selectedFile)
        && (event === "release" || committedInputPathRef.current === selectedFile)) {
        if (event === "release" && recovery.adoptionCommitted && loadedFilePathRef.current !== selectedFile) {
          setRecoveryReloadToken((token) => token + 1)
        } else {
          restoreRecovery(recovery)
        }
      } else if (event === "release" && !recovery && loadedFilePathRef.current !== selectedFile) {
        setRecoveryReloadToken((token) => token + 1)
      }
    })
  }, [adoptionLeaseRef, adoptionStartsRef, committedInputPathRef, loadGenerationRef, loadedFilePathRef, mountedRef, restoreRecovery, saveTimerRef, selectedFile, selectedFileRef, setLoadedFilePath, setRecoveryReloadToken, writeCoordinator])
}

/** 从磁盘读回当前选中文件并同步 refs、恢复快照与采纳 lease 状态。 */
async function readAndInstallChapterFile(params: {
  selectedFile: string
  adoptionSameFileRefresh: boolean
  reloadLease: ChapterAdoptionLease | null
  isCurrentRead: () => boolean
  localRefs: Pick<ChapterLocalRefs, "fileContentRef" | "lastLoadedRef">
  loadedPathSeqRef: UsePreviewChapterLifecycleParams["loadedPathSeqRef"]
  recoveredInputRef: RefObject<ChapterWriteRecovery | null>
  tRef: RefObject<TFunction>
  writeCoordinator: WriteCoordinator
  writeOwnerRef: RefObject<object>
  readErrorRetainedSuffix: string
  setFileContent: (content: string, path?: string | null) => void
  setSaveStatus: Dispatch<SetStateAction<string>>
  setLoadedFilePath: (path: string | null) => void
  restoreRecovery: (entry: ChapterWriteRecovery) => void
  releaseOwnAdoption: (expectedPath?: string, expectedLease?: ChapterAdoptionLease | null) => boolean
}) {
  const {
    selectedFile,
    adoptionSameFileRefresh,
    reloadLease,
    isCurrentRead,
    localRefs,
    loadedPathSeqRef,
    recoveredInputRef,
    tRef,
    writeCoordinator,
    writeOwnerRef,
    readErrorRetainedSuffix,
    setFileContent,
    setSaveStatus,
    setLoadedFilePath,
    restoreRecovery,
    releaseOwnAdoption,
  } = params
  const readSeq = writeCoordinator.currentSequence()
  let content = ""
  let errorMessage = ""
  try {
    content = await readFile(selectedFile)
  } catch (error) {
    errorMessage = formatOperationError(tRef.current, error)
  }
  if (!isCurrentRead()) return
  if (adoptionSameFileRefresh && !errorMessage) {
    clearChapterUndoHistory(selectedFile)
  }
  localRefs.fileContentRef.current = content
  localRefs.lastLoadedRef.current = content
  loadedPathSeqRef.current = { path: selectedFile, seq: readSeq }
  setFileContent(content, selectedFile)
  setSaveStatus(errorMessage)
  setLoadedFilePath(selectedFile)
  if (adoptionSameFileRefresh && reloadLease?.owner === writeOwnerRef.current) {
    writeCoordinator.markAdoptionCommitted(reloadLease)
  }
  if (!errorMessage) {
    settleChapterAdoptionRecoveryAfterRead(writeCoordinator, selectedFile)
    recoveredInputRef.current = null
  }
  const recovery = writeCoordinator.peekRecovery(selectedFile)
  if (recovery) {
    const pending = errorMessage
      ? { ...recovery, message: `${errorMessage}${readErrorRetainedSuffix}` }
      : recovery
    if (errorMessage) writeCoordinator.retainRecovery(pending)
    restoreRecovery(pending)
  }
  if (reloadLease) releaseOwnAdoption(selectedFile, reloadLease)
}

/** 切章 / 同路径采纳刷新时的同步前处理（刷盘、保留未提交标题、中止在途去 AI 流）。 */
function prepareFileLoadTransition(
  params: Pick<
    UsePreviewChapterLifecycleParams,
    | "adoptionRefreshPath"
    | "adoptionRefreshToken"
    | "adoptionRefreshTokenRef"
    | "chapterTitleInputRef"
    | "deAiAbortRef"
    | "deAiGenerationRef"
    | "observedSeqFor"
    | "recoveredInputRef"
    | "saveTimerRef"
    | "selectedFile"
    | "setDeAiPreviewOpen"
    | "setDeAiProcessing"
    | "setLoadedFilePath"
    | "setSelectionTransformOpen"
    | "writeCoordinator"
  >,
  localRefs: ChapterLocalRefs,
  pendingTitleRetained: string,
  setTitleInput: (draft: string, editing: boolean, userIntent?: boolean, nextDirty?: boolean) => void,
  releaseOwnAdoption: (expectedPath?: string, expectedLease?: ChapterAdoptionLease | null) => boolean,
): { skipLoad: boolean; adoptionSameFileRefresh: boolean } {
  const previousFile = localRefs.selectedFileRef.current
  const previousContent = localRefs.fileContentRef.current
  const prevObserved = previousFile ? params.observedSeqFor(previousFile) : undefined
  const adoptionRefreshRequested = params.adoptionRefreshToken !== params.adoptionRefreshTokenRef.current
  params.adoptionRefreshTokenRef.current = params.adoptionRefreshToken
  const adoptionSameFileRefresh = adoptionRefreshRequested
    && previousFile !== null
    && previousFile === params.selectedFile
    && normalizePath(params.adoptionRefreshPath) === normalizePath(params.selectedFile)
  if (adoptionRefreshRequested && !adoptionSameFileRefresh) {
    releaseOwnAdoption(params.adoptionRefreshPath)
    if (previousFile === params.selectedFile) return { skipLoad: true, adoptionSameFileRefresh: false }
  }
  const previousRelocated = Boolean(
    previousFile && isChapterPath(previousFile) && params.writeCoordinator.wasRelocatedSince(previousFile, prevObserved),
  )
  if (adoptionSameFileRefresh) {
    clearPendingSaveTimer(params.saveTimerRef)
    params.setLoadedFilePath(null)
  } else if (previousFile && previousFile !== params.selectedFile && isFlushableMarkdownPath(previousFile)) {
    if (previousRelocated) clearPendingSaveTimer(params.saveTimerRef)
    else void localRefs.flushChapterRef.current(previousFile, previousContent)
  }
  localRefs.selectedFileRef.current = params.selectedFile
  if (previousFile !== params.selectedFile) {
    const pendingTitle = params.chapterTitleInputRef.current
    if (previousFile && isChapterPath(previousFile) && pendingTitle.path === previousFile
      && pendingTitle.editing && pendingTitle.dirty && !previousRelocated
      && !params.writeCoordinator.peekRecovery(previousFile)) {
      params.writeCoordinator.retainRecovery({
        path: previousFile,
        buffer: previousContent !== localRefs.lastLoadedRef.current ? previousContent : undefined,
        titleDraft: pendingTitle.draft,
        titleEditing: true,
        message: pendingTitleRetained,
      })
    }
    params.recoveredInputRef.current = null
    setTitleInput("", false, false, false)
  }
  params.setSelectionTransformOpen(false)
  params.setDeAiPreviewOpen(false)
  params.deAiGenerationRef.current += 1
  params.deAiAbortRef.current?.abort()
  params.deAiAbortRef.current = null
  params.setDeAiProcessing(false)
  if (!adoptionSameFileRefresh) params.setLoadedFilePath(null)
  return { skipLoad: false, adoptionSameFileRefresh }
}

/** 驱动选中文件装载与同路径采纳重载的 effect。 */
export function useChapterFileLoader(
  params: UsePreviewChapterLifecycleParams,
  localRefs: ChapterLocalRefs,
  messages: ChapterLifecycleMessages,
  setTitleInput: (draft: string, editing: boolean, userIntent?: boolean, nextDirty?: boolean) => void,
  restoreRecovery: (entry: ChapterWriteRecovery) => void,
  releaseOwnAdoption: (expectedPath?: string, expectedLease?: ChapterAdoptionLease | null) => boolean,
) {
  const {
    adoptionRefreshPath,
    adoptionRefreshToken,
    adoptionRefreshTokenRef,
    chapterTitleInputRef,
    deAiAbortRef,
    deAiGenerationRef,
    loadGenerationRef,
    loadedPathSeqRef,
    mountedRef,
    observedSeqFor,
    recoveredInputRef,
    recoveryReloadToken,
    saveTimerRef,
    selectedFile,
    setDeAiPreviewOpen,
    setDeAiProcessing,
    setFileContent,
    setLoadedFilePath,
    setSaveStatus,
    setSelectionTransformOpen,
    tRef,
    writeCoordinator,
    writeOwnerRef,
  } = params
  const { fileContentRef, flushChapterRef, lastLoadedRef, selectedFileRef } = localRefs
  const { pendingTitleRetained, readErrorRetainedSuffix } = messages

  useEffect(() => {
    let cancelled = false
    let reloadLease: ChapterAdoptionLease | null = null
    const generation = ++loadGenerationRef.current
    const isCurrentRead = () => !cancelled && mountedRef.current && loadGenerationRef.current === generation
      && useWikiStore.getState().selectedFile === selectedFile
    const cancelRead = () => {
      cancelled = true
      if (reloadLease) writeCoordinator.releaseAdoption(reloadLease)
    }

    const { skipLoad, adoptionSameFileRefresh } = prepareFileLoadTransition(
      {
        adoptionRefreshPath,
        adoptionRefreshToken,
        adoptionRefreshTokenRef,
        chapterTitleInputRef,
        deAiAbortRef,
        deAiGenerationRef,
        observedSeqFor,
        recoveredInputRef,
        saveTimerRef,
        selectedFile,
        setDeAiPreviewOpen,
        setDeAiProcessing,
        setLoadedFilePath,
        setSelectionTransformOpen,
        writeCoordinator,
      },
      { fileContentRef, flushChapterRef, lastLoadedRef, selectedFileRef },
      pendingTitleRetained,
      setTitleInput,
      releaseOwnAdoption,
    )
    if (skipLoad) return cancelRead

    const resetEmptyBuffer = () => {
      setFileContent("", null)
      fileContentRef.current = ""
      lastLoadedRef.current = ""
      setSaveStatus("")
    }

    if (!selectedFile) {
      loadedPathSeqRef.current = null
      resetEmptyBuffer()
      return () => { cancelled = true }
    }
    if (isBinary(getFileCategory(selectedFile))) {
      loadedPathSeqRef.current = { path: selectedFile, seq: writeCoordinator.currentSequence() }
      resetEmptyBuffer()
      setLoadedFilePath(selectedFile)
      return () => { cancelled = true }
    }
    if (!adoptionSameFileRefresh) resetEmptyBuffer()

    const load = async () => {
      const observedLease = writeCoordinator.leaseOf(selectedFile)
      if (observedLease && !adoptionSameFileRefresh) await writeCoordinator.adoptionSettled(observedLease)
      await writeCoordinator.tailOf(selectedFile)
      if (!isCurrentRead()) return
      reloadLease = writeCoordinator.leaseOf(selectedFile)
      const install = () => readAndInstallChapterFile({
        selectedFile,
        adoptionSameFileRefresh,
        reloadLease,
        isCurrentRead,
        localRefs: { fileContentRef, lastLoadedRef },
        loadedPathSeqRef,
        recoveredInputRef,
        tRef,
        writeCoordinator,
        writeOwnerRef,
        readErrorRetainedSuffix,
        setFileContent,
        setSaveStatus,
        setLoadedFilePath,
        restoreRecovery,
        releaseOwnAdoption,
      })
      if (reloadLease) await writeCoordinator.runAdoptionReload(reloadLease, install)
      else await install()
    }
    void load().catch((error: unknown) => {
      logger.warn("PreviewChapterLifecycle", "Failed to load selected chapter file", {
        path: selectedFile,
        error: toErrorMessage(error),
      })
      if (isCurrentRead()) setSaveStatus(formatOperationError(tRef.current, error))
    })
    return cancelRead
  }, [adoptionRefreshPath, adoptionRefreshToken, adoptionRefreshTokenRef, chapterTitleInputRef, deAiAbortRef, deAiGenerationRef, fileContentRef, flushChapterRef, lastLoadedRef, loadGenerationRef, loadedPathSeqRef, mountedRef, observedSeqFor, pendingTitleRetained, readErrorRetainedSuffix, recoveredInputRef, releaseOwnAdoption, recoveryReloadToken, restoreRecovery, saveTimerRef, selectedFile, selectedFileRef, setDeAiPreviewOpen, setDeAiProcessing, setFileContent, setLoadedFilePath, setSaveStatus, setSelectionTransformOpen, setTitleInput, tRef, writeCoordinator, writeOwnerRef])
}

/** 挂载 Esc 关闭遮罩、卸载清理、saveTimer 清理与 pagehide/visibilitychange 刷盘监听。 */
export function useChapterLifecycleGuards(
  params: Pick<
    UsePreviewChapterLifecycleParams,
    | "adoptionStartsRef"
    | "loadingGuardWaitersRef"
    | "saveTimerRef"
    | "setShowCognition"
    | "showCognition"
    | "writeOwnerRef"
  >,
  localRefs: Pick<ChapterLocalRefs, "selectedFileRef" | "fileContentRef" | "flushChapterRef">,
  releaseOwnAdoption: (expectedPath?: string, expectedLease?: ChapterAdoptionLease | null) => boolean,
) {
  const {
    adoptionStartsRef,
    loadingGuardWaitersRef,
    saveTimerRef,
    setShowCognition,
    showCognition,
    writeOwnerRef,
  } = params

  useEffect(() => {
    if (!showCognition) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return
      event.stopPropagation()
      setShowCognition(false)
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [setShowCognition, showCognition])

  useEffect(() => {
    const adoptionStarts = adoptionStartsRef.current
    const writeOwner = writeOwnerRef.current
    return () => {
      const currentFile = localRefs.selectedFileRef.current
      if (isFlushableMarkdownPath(currentFile)) {
        void localRefs.flushChapterRef.current(currentFile, localRefs.fileContentRef.current)
      }
      const waiters = loadingGuardWaitersRef.current
      loadingGuardWaitersRef.current = []
      for (const waiter of waiters) waiter.resolve()
      for (const [lease, record] of adoptionStarts) {
        record.handedOff = true
        if (lease.owner === writeOwner) {
          void record.admittedTail.then(() => releaseOwnAdoption(undefined, lease))
        }
      }
    }
  }, [adoptionStartsRef, loadingGuardWaitersRef, localRefs.fileContentRef, localRefs.flushChapterRef, localRefs.selectedFileRef, releaseOwnAdoption, writeOwnerRef])

  useEffect(() => () => {
    clearPendingSaveTimer(saveTimerRef)
  }, [saveTimerRef])

  useEffect(() => {
    const flush = () => {
      const currentFile = localRefs.selectedFileRef.current
      if (isFlushableMarkdownPath(currentFile)) {
        void localRefs.flushChapterRef.current(currentFile, localRefs.fileContentRef.current)
      }
    }
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") flush()
    }
    window.addEventListener("pagehide", flush)
    document.addEventListener("visibilitychange", onVisibilityChange)
    return () => {
      window.removeEventListener("pagehide", flush)
      document.removeEventListener("visibilitychange", onVisibilityChange)
    }
  }, [localRefs.fileContentRef, localRefs.flushChapterRef, localRefs.selectedFileRef])
}

export interface DebouncedSaveDiskGuard {
  verifyBeforeWrite: (path: string, localContent: string, forceOverwrite?: boolean) => Promise<boolean>
  recordBaseline: (path: string, content: string) => void
  clearDiskConflictForPath: (path: string) => void
}

export interface InFlightSaveRecord {
  path: string
  markdown: string
}

/** 创建 1s 防抖写盘回调（准入协调层并在失败时记录告警与提示用户）。 */
export function useChapterDebouncedSave(
  params: Pick<
    UsePreviewChapterLifecycleParams,
    | "bumpDataVersion"
    | "clearFinalChapterSaveForPath"
    | "mountedRef"
    | "observedSeqFor"
    | "project"
    | "saveTimerRef"
    | "setSaveStatus"
    | "t"
    | "writeCoordinator"
  >,
  lastLoadedRef: RefObject<string>,
  selectedFileRef: RefObject<string | null>,
  diskGuard?: DebouncedSaveDiskGuard,
  inFlightSaveRef?: RefObject<InFlightSaveRecord | null>,
  onBackgroundSaveFailed?: (path: string, markdown: string, isDiskConflict: boolean) => void,
) {
  const {
    bumpDataVersion,
    clearFinalChapterSaveForPath,
    mountedRef,
    observedSeqFor,
    project,
    saveTimerRef,
    setSaveStatus,
    t,
    writeCoordinator,
  } = params

  return useCallback((path: string, persistedMarkdown: string, observedSeq?: number, immediate = false) => {
    clearPendingSaveTimer(saveTimerRef)
    const effectiveObservedSeq = observedSeq ?? observedSeqFor(path)
    if (writeCoordinator.wasRelocatedSince(path, effectiveObservedSeq)) return
    const intent = writeCoordinator.captureIntent("debounce-save", path, effectiveObservedSeq)
    const isStillSelected = () =>
      mountedRef.current
      && selectedFileRef.current !== null
      && normalizePath(selectedFileRef.current) === normalizePath(path)
    const executeWrite = () => {
      saveTimerRef.current = null
      if (writeCoordinator.wasRelocatedSince(path, effectiveObservedSeq)) return
      const admission = writeCoordinator.admitMutation(intent, [path], async () => {
        if (diskGuard) {
          const safe = await diskGuard.verifyBeforeWrite(path, persistedMarkdown, false)
          if (!safe) {
            if (!isStillSelected()) onBackgroundSaveFailed?.(path, persistedMarkdown, true)
            return
          }
        }
        const contentChanged = persistedMarkdown !== lastLoadedRef.current
        await writeFileAtomic(path, persistedMarkdown)
        if (diskGuard) {
          diskGuard.recordBaseline(path, persistedMarkdown)
          diskGuard.clearDiskConflictForPath(path)
        }
        void syncWikiFtsAfterWrite(project?.path, [path])
        clearFinalChapterSaveForPath?.(path)
        if (isStillSelected()) {
          lastLoadedRef.current = persistedMarkdown
          setSaveStatus("")
        }
        settleChapterRecoveryBodyWrite(writeCoordinator, intent, path, persistedMarkdown)
        if (contentChanged) bumpDataVersion()
      })
      if (admission.kind === "fenced") return
      const inFlightToken: InFlightSaveRecord = { path: normalizePath(path), markdown: persistedMarkdown }
      if (inFlightSaveRef) inFlightSaveRef.current = inFlightToken
      void admission.result
        .catch((err: unknown) => {
          if (err instanceof ChapterAdoptionUnavailableError && err.reason === "relocated") return
          logger.warn("PreviewChapterLifecycle", "Debounced chapter save failed", {
            path,
            error: toErrorMessage(err),
          })
          if (!isStillSelected()) {
            onBackgroundSaveFailed?.(path, persistedMarkdown, false)
            return
          }
          setSaveStatus(formatOperationError(t, err))
        })
        .finally(() => {
          if (inFlightSaveRef?.current === inFlightToken) {
            inFlightSaveRef.current = null
          }
        })
    }
    if (immediate) {
      executeWrite()
      return
    }
    saveTimerRef.current = setTimeout(executeWrite, 1000)
  }, [bumpDataVersion, clearFinalChapterSaveForPath, diskGuard, inFlightSaveRef, lastLoadedRef, mountedRef, observedSeqFor, onBackgroundSaveFailed, project, saveTimerRef, selectedFileRef, setSaveStatus, t, writeCoordinator])
}

/** 构造同文件采纳写入静默门（G2 统一写入协议）。 */
export function buildPreviewPanelWriteGate(params: {
  adoptionLeaseRef: RefObject<ChapterAdoptionLease | null>
  adoptionStartsRef: UsePreviewChapterLifecycleParams["adoptionStartsRef"]
  awaitLoadingGuardCommit: (expectedPath: string) => Promise<void>
  chapterTitleInputRef: UsePreviewChapterLifecycleParams["chapterTitleInputRef"]
  committedInputPathRef: RefObject<string | null>
  fileContentRef: RefObject<string>
  handleSave: (markdown: string, explicitSave?: boolean, options?: { immediate?: boolean }) => void
  mountedRef: RefObject<boolean>
  releaseOwnAdoption: (expectedPath?: string, expectedLease?: ChapterAdoptionLease | null) => boolean
  restoreRecovery: (entry: ChapterWriteRecovery) => void
  saveTimerRef: RefObject<ReturnType<typeof setTimeout> | null>
  selectedFileRef: RefObject<string | null>
  setLoadedFilePath: (path: string | null) => void
  writeCoordinator: WriteCoordinator
  writeOwnerRef: RefObject<object>
}): PreviewPanelWriteGate {
  const {
    adoptionLeaseRef,
    adoptionStartsRef,
    awaitLoadingGuardCommit,
    chapterTitleInputRef,
    committedInputPathRef,
    fileContentRef,
    handleSave,
    mountedRef,
    releaseOwnAdoption,
    restoreRecovery,
    saveTimerRef,
    selectedFileRef,
    setLoadedFilePath,
    writeCoordinator,
    writeOwnerRef,
  } = params
  return {
    async begin(targetPath, owner = writeOwnerRef.current) {
      const current = selectedFileRef.current
      const isCurrentTarget = current !== null && normalizePath(current) === normalizePath(targetPath)
      const title = chapterTitleInputRef.current
      const snapshot: PreviewPanelWriteGateSnapshot | null = isCurrentTarget && committedInputPathRef.current === current
        ? { path: current, buffer: fileContentRef.current, titleDraft: title.draft, titleEditing: title.editing }
        : null
      const begin = writeCoordinator.beginAdoption(targetPath, owner)
      if (!begin.ok) return { status: "blocked", reason: "busy" }
      const lease = begin.lease!
      const record = { snapshot, admittedTail: begin.admittedTail, handedOff: false }
      adoptionLeaseRef.current = lease
      adoptionStartsRef.current.set(lease, record)
      if (snapshot) writeCoordinator.retainRecovery({ ...snapshot, adoptionId: lease.id })
      if (isCurrentTarget) {
        clearPendingSaveTimer(saveTimerRef)
        setLoadedFilePath(null)
        await awaitLoadingGuardCommit(current)
      }
      record.handedOff = true
      await begin.admittedTail
      if (writeCoordinator.leaseOf(targetPath) !== lease
        || (owner === writeOwnerRef.current && !mountedRef.current)) {
        return { status: "blocked", reason: "cancelled" }
      }
      return snapshot ? { status: "ready", lease, snapshot } : { status: "idle", lease }
    },
    abort(start) {
      if (start.status === "blocked") return
      const lease = start.lease
      const recovery = lease ? writeCoordinator.recoveryForAdoption(lease) : start.status === "ready" ? start.snapshot : null
      if (lease) releaseOwnAdoption(undefined, lease)
      if (recovery) restoreRecovery(recovery)
    },
    applyEditorContent(targetPath, markdown) {
      const current = selectedFileRef.current
      if (!mountedRef.current || current === null) return false
      if (normalizePath(current) !== normalizePath(targetPath)) return false
      if (writeCoordinator.isFenced(current)) return false
      handleSave(markdown)
      return true
    },
  }
}
